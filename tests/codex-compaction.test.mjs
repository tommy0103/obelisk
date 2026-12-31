// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { installSchema } from '../packages/core/src/db.ts';
import { codexDbId, codexLineUuid } from '../packages/core/src/parsing.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createProviderIndexPlan, indexProviderPlan, writeProviderIndexMarkers } from '../packages/core/src/provider-indexing.ts';
import { projectUsfRecords } from '../packages/core/src/persist-usf.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { configureConnection, nodeSqliteTransactionAdapter, runWriteTransaction } from '../packages/core/src/tx.ts';
import { assembleUsf, publishedUsf, validateUsf } from '../packages/core/src/usf.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const ROOT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_ID = '22222222-2222-4222-8222-222222222222';
const NO_LEAK = ['OPAQUE_CIPHERTEXT_MUST_NOT_LEAK', 'RETAINED_PREVIOUS_PROMPT_MUST_NOT_REPLAY', 'PREFIX_HISTORY_REPLACEMENT_TEXT', 'CHILD_ENCRYPTED_PAYLOAD_NOT_FOR_USF', 'CHILD_RETAINED_ORIGINAL_PROMPT', 'CHILD_RETAINED_ASSISTANT_TEXT'];
function drain(gen) {
  const values = []; let step = gen.next();
  while (!step.done) { values.push(step.value); step = gen.next(); }
  return { values, cursor: step.value };
}
function ts(sec) { return `2026-01-01T00:00:${String(sec).padStart(2, '0')}.000Z`; }
function encodeLines(path, lines) {
  const text = lines.map(l => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n';
  return path.endsWith('.zst') ? zstdCompressSync(Buffer.from(text)) : text;
}
function writeRollout(path, lines) {
  writeFileSync(path, encodeLines(path, lines));
}
function appendRolloutFrame(path, lines) {
  appendFileSync(path, encodeLines(path, lines));
}
function allSummaries(records) { return records.filter((r) => r.kind === 'summary'); }
function rootSummariesOf(session) { return session.turns.flatMap((t) => t.items.filter((it) => it.type === 'summary')); }
function findRunInItems(items, runId) {
  return items.find(item => item.type === 'run' && item.run.id === runId)?.run;
}
function openIndexDb() {
  const db = new DatabaseSync(join(makeTempDir('codex-compact-db-'), 'obelisk.sqlite'));
  configureConnection(db, { busyTimeoutMs: 250 }); installSchema(db);
  return db;
}
function applyPlan(db, registry, sessionStorageMode, force = false) {
  const tx = nodeSqliteTransactionAdapter(db); const plan = createProviderIndexPlan(db, registry, { sessionStorageMode, force });
  const res = indexProviderPlan({ db, plan, runTransaction: (label, work) => runWriteTransaction(tx, work, { label }), onError: (err) => { throw err; } });
  assert.equal(res.complete, true); writeProviderIndexMarkers(db, plan, res);
  return plan;
}
function exportRootEnvelope(db, registry, rootSessionId) {
  return exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: [rootSessionId] }), { providerRegistry: registry })[0];
}
function compacted(message, timestamp, replacement = []) { return { timestamp, type: 'compacted', payload: { message, replacement_history: replacement } }; }
function checkpointFixtureLines() {
  return [
    { timestamp: ts(0), type: 'session_meta', payload: { id: ROOT_ID, cwd: '/workspace', source: 'cli' } },
    { timestamp: ts(1), type: 'event_msg', payload: { type: 'user_message', message: 'before' } },
    compacted('summary A', ts(2), [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'RETAINED_PREVIOUS_PROMPT_MUST_NOT_REPLAY' }] }]),
    compacted('', ts(3), [{ type: 'compaction', encrypted_content: 'OPAQUE_CIPHERTEXT_MUST_NOT_LEAK' }]),
    { timestamp: ts(3), type: 'event_msg', payload: { type: 'context_compacted' } },
    compacted('', ts(31), [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'PREFIX_HISTORY_REPLACEMENT_TEXT' }] }]),
    compacted('', ts(32), []),
    compacted('', undefined, [{ type: 'compaction', encrypted_content: 'OPAQUE_CIPHERTEXT_MUST_NOT_LEAK' }]),
    { timestamp: ts(5), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'after' }] } },
  ];
}

test('Codex checkpoints keep source-line IDs and plaintext without leaking retained history in plain, zst, and CLI USF', () => {
  const ids = [3, 4, 6, 7, 8].map((n) => codexLineUuid(ROOT_ID, n, null));
  const times = [ts(2), ts(3), ts(31), ts(32), null];
  for (const ext of ['.jsonl', '.jsonl.zst']) {
    const dir = makeTempDir('codex-compact-'); const file = join(dir, `rollout${ext}`);
    writeRollout(file, checkpointFixtureLines());
    const provider = createCodexProvider({ rootDir: dir, homeDir: dir });
    const { values } = drain(provider.parse({ key: file, sessionId: '' }, null));
    const sums = allSummaries(values);
    assert.deepEqual(sums.map((s) => [s.id, s.timestamp, s.content]), ids.map((id, i) => [id, times[i], i === 0 ? 'summary A' : '']));
    assert.deepEqual(values.filter((r) => r.kind === 'message' && r.role === 'user').map((r) => r.text), ['before']);
    assertHarnessConformance(values);
    for (const s of sums) {
      assert.equal(JSON.parse(provider.raw({ source: 'codex', messageUuid: s.id, session: { id: s.session_id, jsonl_path: file }, agentId: null }).text).type, 'compacted');
    }
    const assembled = assembleUsf(values).sessions[0].session;
    for (const profile of ['local', 'published']) {
      const session = profile === 'local' ? assembled : publishedUsf(assembled);
      assert.deepEqual(validateUsf(session, { profile, verifyTurnIds: true }), []);
      assert.deepEqual(rootSummariesOf(session).map((it) => [it.id, it.at ?? null]), ids.map((id, i) => [id, times[i]]));
      for (const bad of NO_LEAK) assert.ok(!JSON.stringify(session).includes(bad));
    }
    const res = runCli(['trace', 'convert', file, '--from', 'codex', '--to', 'usf', '--profile', 'local'], { home: dir });
    assert.equal(res.status, 0, res.stderr); assert.deepEqual(rootSummariesOf(JSON.parse(res.stdout).session).map((it) => it.id), ids);
  }
});

test('Native-valid empty summary, empty array, missing timestamp, non-string time, and blank lines agree across paths', () => {
  const x = checkpointFixtureLines();
  const base = [x[0], x[1]];
  const cases = [
    ['empty array and summary', compacted('', ts(3), []), 3, ts(3)],
    ['null timestamp', { ...x[3], timestamp: null }, 3, null],
    ['non-string timestamp object', { ...x[2], timestamp: { toString: 'x' } }, 3, null],
    ['blank line before checkpoint', x[2], 3, ts(2)],
  ];
  for (const [label, line, lineNo, expectedTime] of cases) {
    // Line splitter skips blank lines: IDs count non-blank terminated lines on all paths and raw().
    const head = label.startsWith('blank') ? [...base, ''] : base;
    const expected = [[codexLineUuid(ROOT_ID, lineNo, null), expectedTime]];
    for (const ext of ['.jsonl', '.jsonl.zst']) {
      const dir = makeTempDir('codex-compact-edge-'); const file = join(dir, `rollout${ext}`);
      const provider = createCodexProvider({ rootDir: dir, homeDir: dir }); const u = { key: file, sessionId: '' };
      writeRollout(file, head); const first = drain(provider.parse(u, null));
      appendRolloutFrame(file, [line, x.at(-1)]);
      for (const got of [drain(provider.parse(u, null)), drain(provider.parse(u, first.cursor))]) {
        const sums = allSummaries(got.values);
        assert.deepEqual(sums.map((s) => [s.id, s.timestamp]), expected, `${label} (${ext})`);
        const raw = provider.raw({ source: 'codex', messageUuid: expected[0][0], session: { id: sums[0].session_id, jsonl_path: file }, agentId: null });
        assert.equal(JSON.parse(raw.text).type, 'compacted');
      }
    }
  }
  const dir = makeTempDir('codex-compact-nonstring-'); const file = join(dir, 'rollout.jsonl');
  writeRollout(file, [...base, compacted(42, ts(3)), x.at(-1)]);
  assert.equal(allSummaries(drain(createCodexProvider({ rootDir: dir, homeDir: dir }).parse({ key: file, sessionId: '' }, null)).values).length, 0);
});

function seedTree({ childCompressed = false } = {}) {
  const home = makeTempDir('codex-compact-tree-'); const codexRoot = join(home, '.codex');
  const sessDir = join(codexRoot, 'sessions', '2026', '01', '01'); mkdirSync(sessDir, { recursive: true });
  const rootPath = join(sessDir, `rollout-2026-01-01T00-00-00-${ROOT_ID}.jsonl`);
  const childPath = join(sessDir, `rollout-2026-01-01T00-00-10-${CHILD_ID}.jsonl${childCompressed ? '.zst' : ''}`);
  const rootLines = [
    { type: 'session_meta', timestamp: ts(0), payload: { id: ROOT_ID, timestamp: ts(0), cwd: '/workspace', cli_version: '0.178.0' } },
    { type: 'event_msg', timestamp: ts(1), payload: { type: 'user_message', message: 'root human prompt' } },
    { type: 'response_item', timestamp: ts(2), payload: { type: 'function_call', call_id: 'sp_c1', name: 'spawn_agent', arguments: '{"task_name":"worker","agent_type":"worker"}' } },
    { type: 'response_item', timestamp: ts(2), payload: { type: 'function_call_output', call_id: 'sp_c1', output: '{"task_name":"/root/worker"}' } },
    compacted('ROOT_COMPACT_SUMMARY', ts(4), [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'root human prompt' }] }]),
    { type: 'event_msg', timestamp: ts(4), payload: { type: 'context_compacted' } },
    { type: 'response_item', timestamp: ts(5), payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'root answer' }] } },
  ];
  const childLines = [
    { type: 'session_meta', timestamp: ts(10), ordinal: 1, payload: { id: CHILD_ID, timestamp: ts(10), cwd: '/workspace', agent_role: 'worker', subagent_history_start_ordinal: 10, source: { subagent: { thread_spawn: { parent_thread_id: ROOT_ID, depth: 1, agent_role: 'worker' } } } } },
    { ...compacted('INHERITED_PARENT_CHECKPOINT_NOT_CHILD_RESET', ts(3)), ordinal: 2 },
    { type: 'event_msg', timestamp: ts(10), ordinal: 10, payload: { type: 'user_message', message: 'child task prompt' } },
    { ...compacted('CHILD_COMPACT_SUMMARY', ts(11), [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'CHILD_RETAINED_ORIGINAL_PROMPT' }] }]), ordinal: 11 },
    { ...compacted('', ts(12), [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CHILD_RETAINED_ASSISTANT_TEXT' }] }, { type: 'compaction', encrypted_content: 'CHILD_ENCRYPTED_PAYLOAD_NOT_FOR_USF' }]), ordinal: 12 },
    { type: 'event_msg', timestamp: ts(12), payload: { type: 'context_compacted' } },
    { type: 'response_item', timestamp: ts(13), ordinal: 13, payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'child answer' }] } },
  ];
  writeRollout(rootPath, rootLines); writeRollout(childPath, childLines);
  return { home, codexRoot, rootPath, childPath, childLines };
}

test('Child checkpoints exclude inherited prefixes by ordinal across appends and by dynamic_tools.thread_id in legacy children', () => {
  for (const mode of ['external', 'self-contained']) for (const compressed of [false, true]) {
    const { home, codexRoot, childPath, childLines: l } = seedTree({ childCompressed: compressed });
    const provider = createCodexProvider({ rootDir: codexRoot, homeDir: home }); const registry = createProviderRegistry([provider]);
    const u = { key: childPath, sessionId: '' }; const db = openIndexDb();
    try {
      l[0].ordinal = 0; l[1].ordinal = 1;
      Object.assign(l[0].payload, { thread_source: 'subagent', history_mode: 'paginated', subagent_history_start_ordinal: 2 });
      writeRollout(childPath, l.slice(0, 1)); applyPlan(db, registry, mode);
      const a = drain(provider.parse(u, null));
      appendRolloutFrame(childPath, l.slice(1, 2)); applyPlan(db, registry, mode);
      const b = drain(provider.parse(u, a.cursor));
      assert.equal(allSummaries(b.values).length, allSummaries(drain(provider.parse(u, null)).values).length, `${mode} compressed=${compressed}: delta and snapshot summaries agree`);
      assert.equal(allSummaries(b.values).length, 0, 'appended inherited checkpoint excluded via cursor-preserved ordinal boundary');
      assert.equal(db.prepare("SELECT count(*) AS n FROM summaries WHERE content LIKE 'INHERITED%'").get().n, 0);

      const clean = structuredClone(l); delete clean[0].payload.subagent_history_start_ordinal;
      Object.assign(clean[0].payload, { history_mode: 'legacy', forked_from_id: ROOT_ID });
      for (const row of clean) delete row.ordinal;
      for (const i of [1, 3, 4]) clean[i].payload.resume_metadata = { dynamic_tools: { thread_id: i === 1 ? ROOT_ID : CHILD_ID, tools: [] } };
      writeRollout(childPath, clean); applyPlan(db, registry, mode, true);
      const session = exportRootEnvelope(db, registry, codexDbId(ROOT_ID, null)).session;
      assert.deepEqual(rootSummariesOf(session).map((s) => s.content), ['ROOT_COMPACT_SUMMARY']);
      const childRun = findRunInItems(session.turns.flatMap((t) => t.items), codexDbId(CHILD_ID, null));
      assert.deepEqual(childRun.items.filter((it) => it.type === 'summary').map((s) => [s.content, s.at]), [['CHILD_COMPACT_SUMMARY', ts(11)], ['', ts(12)]]);
      for (const bad of NO_LEAK) assert.ok(!JSON.stringify(session).includes(bad), `exported USF must not contain ${bad}`);
    } finally { db.close(); }
  }
});

test('v8 marker replay and self-contained incremental appends keep child and root summaries in place without duplicates', () => {
  for (const sessionStorageMode of ['external', 'self-contained']) {
    const { home, codexRoot, rootPath, childPath } = seedTree(); const db = openIndexDb();
    try {
      const v9 = createCodexProvider({ rootDir: codexRoot, homeDir: home });
      function* withoutSummaries(gen) {
        let r = gen.next();
        while (!r.done) { if (r.value.kind !== 'summary') yield r.value; r = gen.next(); }
        return r.value;
      }
      const legacyV8 = { ...v9, indexVersionMarker: '__codex_canonical_transcript_v8__', parse: (u, c, m, h) => withoutSummaries(v9.parse(u, c, m, h)) };
      const v9Registry = createProviderRegistry([v9]);
      applyPlan(db, createProviderRegistry([legacyV8]), sessionStorageMode, true); applyPlan(db, v9Registry, sessionStorageMode, false);
      assert.equal(db.prepare('SELECT count(*) AS n FROM summaries').get().n, 3);
      appendRolloutFrame(childPath, [compacted('CHILD_APPENDED_CHECKPOINT', ts(20))]); appendRolloutFrame(rootPath, [compacted('ROOT_APPENDED_CHECKPOINT', ts(21))]);
      applyPlan(db, v9Registry, sessionStorageMode, false);
      const env = exportRootEnvelope(db, v9Registry, codexDbId(ROOT_ID, null));
      assert.deepEqual(rootSummariesOf(env.session).map((s) => s.content), ['ROOT_COMPACT_SUMMARY', 'ROOT_APPENDED_CHECKPOINT']);
      const childRun = findRunInItems(env.session.turns.flatMap((t) => t.items), codexDbId(CHILD_ID, null));
      assert.deepEqual(childRun.items.filter((it) => it.type === 'summary').map((s) => s.content), ['CHILD_COMPACT_SUMMARY', '', 'CHILD_APPENDED_CHECKPOINT']);
      const roundTrip = assembleUsf(projectUsfRecords(env)).sessions.find((s) => s.session.id === env.session.id).session;
      assert.deepEqual(rootSummariesOf(roundTrip).map((s) => s.content), ['ROOT_COMPACT_SUMMARY', 'ROOT_APPENDED_CHECKPOINT']);
    } finally { db.close(); }
  }
});
