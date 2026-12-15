// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, normalize } from 'node:path';

import {
  decodeDimUnitKey,
  defaultDimRoot,
  dimObservationKey,
  dimObservationProofKey,
  dimSessionId,
  dimStoreHash,
  dimUnitKey,
  resolveDimDbPath,
} from '../packages/core/src/providers/dim-identity.ts';
import {
  classifyDimMarkup,
  decodeBranchRecord,
  decodeRowBody,
  decodeSessionConfig,
  decodeUsageTokens,
  extractAgentProfileName,
  extractSkillName,
  foldBranchTimeline,
  resolveActiveBranches,
} from '../packages/core/src/providers/dim-decode.ts';

test('dim identity resolves root, db path, composite session id, and #dim: unit keys safely', () => {
  assert.equal(defaultDimRoot({ homeDir: '/Users/alice', env: {} }), join('/Users/alice', '.dimcode'));
  assert.equal(
    defaultDimRoot({ homeDir: '/Users/alice', env: { DIMCODE_HOME: '  ~/custom-dim  ' } }),
    join('/Users/alice', 'custom-dim'),
  );
  assert.equal(
    resolveDimDbPath('/Users/alice/.dimcode'),
    normalize(join('/Users/alice/.dimcode', 'rust', 'dimcode.sqlite')),
  );
  assert.equal(
    resolveDimDbPath('/data/custom/dimcode.sqlite'),
    normalize('/data/custom/dimcode.sqlite'),
  );

  // Path containing '#dim:' delimiter must decode unambiguously via lastIndexOf.
  const trickyDb = normalize('/workspace/dir#dim:nested/rust/dimcode.sqlite');
  const rawId = 'sess/alpha:1';
  const key = dimUnitKey(trickyDb, rawId);
  assert.deepEqual(decodeDimUnitKey(key), { dbPath: trickyDb, nativeId: rawId });
  assert.equal(decodeDimUnitKey('/no/delimiter/here'), null);
  assert.equal(decodeDimUnitKey('#dim:missing-path'), null);

  const sid = dimSessionId(rawId, trickyDb);
  assert.equal(sid, `dim:${encodeURIComponent(rawId)}:${dimStoreHash(trickyDb)}`);
  assert.equal(dimStoreHash(trickyDb).length, 12);
  assert.ok(dimObservationKey(trickyDb).startsWith('__dim_observation_v1__:'));
  assert.ok(dimObservationProofKey(trickyDb).startsWith('__dim_observation_proof_v1__:'));
});

test('dim decoder unpacks Row::Event and inherits hoisted turn_id/request_id on Row::Output', () => {
  const eventBody = JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'ev-1',
        sequence: 1,
        create_at: 1760000001000,
        type: 'input',
        name: 'message',
        data: { user: { content: [{ type: 'text', text: 'hello' }] } },
      },
      batch_end: 1,
    },
  });
  const evs = decodeRowBody(eventBody);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, 'input/message');
  assert.equal(evs[0].sequence, 1);
  assert.equal(evs[0].parentCallId, null);

  // Real upstream Row::Output hoists turn_id & request_id onto the outer row.
  const outputBody = JSON.stringify({
    encoding: 'output',
    turn_id: 'turn-1',
    request_id: 'req-1',
    started_at: 1760000001300,
    records: [
      {
        event: {
          id: 'ev-6',
          sequence: 6,
          create_at: 1760000001300,
          type: 'step',
          name: 'thinking',
          data: { delta: 'Part A ' },
        },
        batch_end: 6,
      },
      {
        event: {
          id: 'ev-7',
          sequence: 7,
          create_at: 1760000001320,
          type: 'step',
          name: 'thinking',
          data: { delta: 'Part B' },
        },
        batch_end: 7,
      },
    ],
  });
  const outEvs = decodeRowBody(outputBody);
  assert.equal(outEvs.length, 2);
  assert.equal(outEvs[0].kind, 'step/thinking');
  assert.equal(outEvs[0].data.request_id, 'req-1');
  assert.equal(outEvs[0].data.turn_id, 'turn-1');
  assert.equal(outEvs[1].data.delta, 'Part B');
  assert.equal(outEvs[1].data.request_id, 'req-1');

  assert.deepEqual(decodeRowBody('not-json'), []);
  assert.deepEqual(decodeRowBody(JSON.stringify({ encoding: 'future-v9' })), []);
});

test('dim decoder parses SessionConfig, BranchRecord, AgentProfile JSON, and non-additive Usage', () => {
  const cfg = decodeSessionConfig(JSON.stringify({
    cwd: '/workspace/app',
    model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
    collaborationRole: 'member',
    initialTitle: 'Draft title',
  }));
  assert.deepEqual(cfg, {
    cwd: '/workspace/app',
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    collaborationRole: 'member',
    initialTitle: 'Draft title',
  });

  const br = decodeBranchRecord(JSON.stringify({
    id: 'branch-alt',
    parent: 'main',
    branch_point: 15,
    create_anchor: 26,
    title: 'Explore lock-free queue',
  }));
  assert.deepEqual(br, {
    id: 'branch-alt',
    parent: 'main',
    branchPoint: 15,
    createAnchor: 26,
    title: 'Explore lock-free queue',
  });

  assert.equal(extractAgentProfileName(JSON.stringify({ name: 'reviewer', description: 'desc' })), 'reviewer');
  assert.equal(extractAgentProfileName('plain-profile-name'), 'plain-profile-name');
  assert.equal(extractAgentProfileName(null), null);

  // promptTokens and completionTokens ALREADY include cacheRead/cacheWrite/reasoning.
  assert.deepEqual(
    decodeUsageTokens({
      promptTokens: 1200,
      completionTokens: 85,
      totalTokens: 1285,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      reasoningTokens: 30,
    }),
    { input: 1200, output: 85 },
  );
  assert.deepEqual(decodeUsageTokens({ promptTokens: -5, completionTokens: Number.NaN }), {
    input: null,
    output: null,
  });
});

test('dim markup classifies all 24 <dim-*> tags, enforces index===0 exemption, and extracts skill names', () => {
  const cases = [
    ['<dim-skill name="test-triage">steps</dim-skill>', 'skill'],
    ['<dim-summary>\nsum\n</dim-summary>', 'compaction'],
    ['<dim-digest>wrote x</dim-digest>', 'compaction'],
    ['<dim-shell-input kind="command">$ ls</dim-shell-input>', 'command'],
    ['<dim-notification source="exec">done</dim-notification>', 'notification'],
    ['<dim-event source="im">msg</dim-event>', 'notification'],
    ['<dim-event-guide source="im">guide</dim-event-guide>', 'notification'],
    ['<dim-scheduler kind="scheduled-run">run</dim-scheduler>', 'notification'],
    ['<dim-branch-idle from="b1">idle</dim-branch-idle>', 'notification'],
    ['<dim-branch-ended from="b1">ended</dim-branch-ended>', 'notification'],
    ['<dim-agent-report agent="a">ok</dim-agent-report>', 'result'],
    ['<dim-agent-message agent="a">hi</dim-agent-message>', 'result'],
    ['<dim-branch-message from="b1">hi</dim-branch-message>', 'result'],
    ['<dim-hooks kind="prompt-submit">hook</dim-hooks>', 'reminder'],
    ['<dim-rule source="dim/instructions/project">rule</dim-rule>', 'reminder'],
    ['<dim-state source="dim/environment/date">today</dim-state>', 'reminder'],
    ['<dim-goal kind="state">goal</dim-goal>', 'reminder'],
    ['<dim-branch-line branch="b1">purpose</dim-branch-line>', 'reminder'],
    ['<dim-branch-lines branch="main">open</dim-branch-lines>', 'reminder'],
    ['<dim-branch-parent branch="b1">cut</dim-branch-parent>', 'reminder'],
    ['<dim-agent-approval>\n{}</dim-agent-approval>', 'reminder'],
    ['<dim-agent-approval-ended>\n{}</dim-agent-approval-ended>', 'reminder'],
    ['<dim-thread session="s1">ref</dim-thread>', 'attachment'],
    ['<dim-workflow kind="report">wf</dim-workflow>', 'task'],
  ];
  assert.equal(cases.length, 24);
  for (const [text, expectedKind] of cases) {
    assert.equal(classifyDimMarkup(text, 1, false), expectedKind, `index 1 for ${text}`);
    assert.equal(classifyDimMarkup(text, 0, false), null, `index 0 operator speech must stay null for ${text}`);
    assert.equal(classifyDimMarkup(text, 0, true), expectedKind, `raw block at index 0 is always harness for ${text}`);
  }
  // U+FEFF is NOT whitespace (operator payload), while U+0085 IS whitespace (matches Rust markup.rs).
  assert.equal(classifyDimMarkup('<dim-thread\uFEFFsession="s1">x</dim-thread>', 1, false), null);
  assert.equal(classifyDimMarkup('<dim-thread\u0085session="s1">x</dim-thread>', 1, false), 'attachment');
  assert.equal(classifyDimMarkup('<dim-hooksx>not a tag</dim-hooksx>', 1, false), null);
  assert.equal(classifyDimMarkup('plain raw block', 0, true), 'other');
  assert.equal(extractSkillName('<dim-skill name="foo &amp; bar">x</dim-skill>'), 'foo & bar');
  assert.equal(extractSkillName('<dim-skill>x</dim-skill>'), null);
});

test('dim branch resolver honors branch/default, resets on session/forked, and guards parent cycles', () => {
  const branches = new Map([
    ['main', { info: { id: 'main', parent: null, branchPoint: null, createAnchor: null, title: null }, head: 5 }],
    ['b1', { info: { id: 'b1', parent: 'main', branchPoint: 2, createAnchor: 4, title: 'B1' }, head: 3 }],
    ['b2', { info: { id: 'b2', parent: 'b1', branchPoint: 1, createAnchor: 2, title: 'B2' }, head: 2 }],
  ]);
  const mainWithSwitch = [
    { id: 'e4', sequence: 4, createAt: 10, kind: 'branch/create', data: { branch: 'b1' }, parentCallId: null },
    { id: 'e5', sequence: 5, createAt: 11, kind: 'branch/default', data: { branch: 'b2' }, parentCallId: null },
  ];
  const active = resolveActiveBranches(branches, mainWithSwitch);
  assert.equal(active.defaultBranchId, 'b2');
  assert.deepEqual(active.activeSegments, [
    { branchId: 'main', maxSequence: 2 },
    { branchId: 'b1', maxSequence: 1 },
    { branchId: 'b2', maxSequence: 2 },
  ]);

  // session/forked after branch/default resets default branch back to main.
  const mainWithFork = [
    ...mainWithSwitch,
    { id: 'e6', sequence: 6, createAt: 12, kind: 'session/forked', data: {}, parentCallId: null },
  ];
  const forked = resolveActiveBranches(branches, mainWithFork);
  assert.equal(forked.defaultBranchId, 'main');
  assert.deepEqual(forked.activeSegments, [{ branchId: 'main', maxSequence: 5 }]);

  // Corrupt parent cycle must terminate safely without infinite loop.
  const cyclic = new Map([
    ['main', { info: { id: 'main', parent: null, branchPoint: null, createAnchor: null, title: null }, head: 3 }],
    ['ca', { info: { id: 'ca', parent: 'cb', branchPoint: 1, createAnchor: 2, title: null }, head: 2 }],
    ['cb', { info: { id: 'cb', parent: 'ca', branchPoint: 1, createAnchor: 3, title: null }, head: 2 }],
  ]);
  const cycRes = resolveActiveBranches(cyclic, [
    { id: 'd', sequence: 3, createAt: 10, kind: 'branch/default', data: { branch: 'ca' }, parentCallId: null },
  ]);
  assert.ok(cycRes.activeSegments.length <= 2);
});

test('dim branch timeline folding overrides deltas with model-content, retains partial cancelled deltas, overwrites usage, and filters parent_call_id', () => {
  const events = [
    { id: 'u1', sequence: 1, createAt: 1000, kind: 'input/message', data: { user: { content: [{ type: 'text', text: 'hi' }] } }, parentCallId: null },
    { id: 'c1', sequence: 2, createAt: 1010, kind: 'input/consumed', data: { input_id: 'u1' }, parentCallId: null },
    { id: 'm1', sequence: 3, createAt: 1020, kind: 'model/call', data: { turn_id: 't1', request_id: 'r1', request: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } }, parentCallId: null },
    { id: 'th1', sequence: 4, createAt: 1030, kind: 'step/thinking', data: { turn_id: 't1', request_id: 'r1', delta: 'draft think' }, parentCallId: null },
    { id: 'tx1', sequence: 5, createAt: 1040, kind: 'step/text', data: { turn_id: 't1', request_id: 'r1', delta: 'draft text' }, parentCallId: null },
    { id: 'mc1', sequence: 6, createAt: 1050, kind: 'step/model-content', data: { turn_id: 't1', request_id: 'r1', content: [{ type: 'thinking', thinking: 'settled think' }, { type: 'text', text: 'settled text' }] }, parentCallId: null },
    { id: 'us1', sequence: 7, createAt: 1060, kind: 'model/usage', data: { turn_id: 't1', request_id: 'r1', usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 } }, parentCallId: null },
    { id: 'us2', sequence: 8, createAt: 1070, kind: 'model/usage', data: { turn_id: 't1', request_id: 'r1', usage: { promptTokens: 250, completionTokens: 40, totalTokens: 290, cacheReadTokens: 120 } }, parentCallId: null },
    // Nested sub-step event carrying parent_call_id must be ignored.
    { id: 'sub1', sequence: 9, createAt: 1080, kind: 'step/text', data: { turn_id: 't1', request_id: 'r-sub', delta: 'nested' }, parentCallId: 'call_1' },
    // Cancelled partial streaming request (no step/model-content)
    { id: 'tx2a', sequence: 10, createAt: 1090, kind: 'step/text', data: { turn_id: 't2', request_id: 'r2', delta: 'partial ' }, parentCallId: null },
    { id: 'tx2b', sequence: 11, createAt: 1095, kind: 'step/text', data: { turn_id: 't2', request_id: 'r2', delta: 'output' }, parentCallId: null },
    { id: 'me2', sequence: 12, createAt: 1100, kind: 'step/model-output-end', data: { turn_id: 't2', request_id: 'r2', status: 'cancelled', reason: 'stop' }, parentCallId: null },
    // Withdrawn input (never consumed)
    { id: 'u2', sequence: 13, createAt: 1110, kind: 'input/message', data: { user: { content: [{ type: 'text', text: 'withdrawn' }] } }, parentCallId: null },
    { id: 'w2', sequence: 14, createAt: 1120, kind: 'input/withdraw', data: { input_id: 'u2' }, parentCallId: null },
  ];

  const folded = foldBranchTimeline(events);
  const requests = folded.items.filter(item => item.kind === 'model-request');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, 'r1');
  assert.equal(requests[0].model, 'claude-sonnet-4-5');
  assert.deepEqual(requests[0].thinkingParts, ['settled think']);
  assert.deepEqual(requests[0].textParts, ['settled text']);
  assert.deepEqual(requests[0].usage, { input: 250, output: 40 });

  assert.equal(requests[1].requestId, 'r2');
  assert.deepEqual(requests[1].textParts, ['partial output']);
  assert.equal(requests[1].outcome?.status, 'cancelled');

  const inputs = folded.items.filter(item => item.kind === 'input');
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].withdrawnOrDeleted, false);
  assert.equal(inputs[1].withdrawnOrDeleted, true);
});

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { persist } from '../packages/core/src/persist.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { createDimProvider } from '../packages/core/src/providers/dim.ts';
import { RetryableSourceReadError } from '../packages/core/src/providers/source-read-error.ts';
import { makeTempDir } from './temp-dirs.mjs';
import { assertHarnessConformance } from './harness-conformance.mjs';

const DIM_SCHEMA = readFileSync(new URL('./fixtures/dim/upstream-v65-schema.sql', import.meta.url), 'utf8');
const DIM_CAPTURED = readFileSync(new URL('./fixtures/dim/captured-rows.sql', import.meta.url), 'utf8');
const OBELISK_SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function seedCapturedDimStore() {
  const root = makeTempDir('obelisk-dim-store-');
  const rustDir = join(root, 'rust');
  mkdirSync(rustDir, { recursive: true });
  const dbPath = join(rustDir, 'dimcode.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(DIM_SCHEMA);
  db.exec(DIM_CAPTURED);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  return { root, dbPath };
}

function collectRecords(provider, unit, cursor = null) {
  const records = [];
  const gen = provider.parse(unit, cursor);
  let step = gen.next();
  while (!step.done) {
    records.push(step.value);
    step = gen.next();
  }
  return { records, cursor: step.value };
}

function runFullPass(provider, obeliskDb, ctxOverrides = {}) {
  const issues = [];
  const retained = [];
  const lastCursor = (key) => {
    const row = obeliskDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(key);
    return row ? row.cursor : null;
  };
  const indexedSessions = () => obeliskDb.prepare('SELECT id AS sessionId, jsonl_path AS jsonlPath FROM sessions WHERE source = ?')
    .all('dim');
  const units = provider.discover({
    lastCursor,
    indexedSessions,
    retainSession: id => retained.push(id),
    reportIncompleteInventory: issue => issues.push(issue),
    ...ctxOverrides,
  });
  for (const unit of units) {
    for (const req of unit.requiresCursors ?? []) {
      assert.equal(lastCursor(req.key), req.cursor, `prerequisite cursor mismatch for ${req.key}`);
    }
    const { records, cursor } = collectRecords(provider, unit, lastCursor(unit.key));
    if (unit.sessionId === '') {
      obeliskDb.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)')
        .run(unit.key, cursor);
      continue;
    }
    persist(obeliskDb, unit, (function* () { yield* records; return cursor; })());
  }
  return { units, issues, retained };
}

test('dim provider projects real upstream v65 fixtures with full harness conformance and ADR-0007 round-trip parity', () => {
  const { root, dbPath } = seedCapturedDimStore();
  const provider = createDimProvider({ rootDir: root });
  assert.equal(provider.name, 'dim');
  assert.equal(provider.descriptor.id, 'dim');
  assert.equal(provider.descriptor.name, 'Dim');
  assert.equal(provider.descriptor.vendor, 'Arcships');
  assert.deepEqual(provider.watchTargets(root), [
    { kind: 'file', path: dbPath },
    { kind: 'file', path: `${dbPath}-wal` },
  ]);
  assert.deepEqual(provider.watchHints(dimUnitKey(dbPath, 'sess-leader-01')), [dbPath, `${dbPath}-wal`]);
  assert.deepEqual(provider.watchHints('/other/provider#x'), []);

  const obeliskDb = new DatabaseSync(':memory:');
  obeliskDb.exec(OBELISK_SCHEMA);

  const units = provider.discover({ lastCursor: () => null, indexedSessions: () => [] });
  const sessionUnits = units.filter(u => u.sessionId !== '');
  // Leaders must precede member sessions.
  const leaderIdx = sessionUnits.findIndex(u => u.sessionId === dimSessionId('sess-leader-01', dbPath));
  const memberIdx = sessionUnits.findIndex(u => u.sessionId === dimSessionId('sess-member-01', dbPath));
  assert.ok(leaderIdx >= 0 && memberIdx > leaderIdx);

  // Check harness conformance and ADR-0007 direct vs SQLite round-trip parity per unit.
  const directBySession = new Map();
  for (const unit of units) {
    const { records, cursor } = collectRecords(provider, unit, null);
    if (unit.sessionId === '') {
      obeliskDb.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)')
        .run(unit.key, cursor);
      continue;
    }
    assertHarnessConformance(records);
    directBySession.set(unit.sessionId, assembleSessionDetail(records));
    persist(obeliskDb, unit, (function* () { yield* records; return cursor; })());
  }

  for (const rawId of ['sess-leader-01', 'sess-member-01', 'sess-switched-01', 'sess-forked-01']) {
    const sid = dimSessionId(rawId, dbPath);
    const persistedDetail = assembleSessionDetail({
      session: obeliskDb.prepare('SELECT * FROM sessions WHERE id = ?').get(sid),
      messages: obeliskDb.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, uuid').all(sid),
      toolCalls: obeliskDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sid),
      toolResults: obeliskDb.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(sid),
      summaries: obeliskDb.prepare('SELECT * FROM summaries WHERE session_id = ? ORDER BY rowid').all(sid),
    });
    assert.deepEqual(persistedDetail, directBySession.get(sid), `ADR-0007 parity failed for ${rawId}`);
  }

  // Verify rich leader session details
  const leaderId = dimSessionId('sess-leader-01', dbPath);
  const memberId = dimSessionId('sess-member-01', dbPath);
  const leaderSession = obeliskDb.prepare('SELECT * FROM sessions WHERE id = ?').get(leaderId);
  assert.equal(leaderSession.title, 'Audit retry queue');
  assert.equal(leaderSession.started_by, null);

  const leaderMsgs = obeliskDb.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, uuid').all(leaderId);
  // Worktree source_cwd must win over worktree subtree cwd.
  assert.equal(leaderMsgs[0].cwd, '/workspace/acme-app');
  assert.equal(leaderMsgs.some(m => m.text === 'Fix the flaky retry queue test' && m.is_meta === 0 && m.visibility === 'visible'), true);
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'skill' && m.skill === 'test-triage' && m.is_meta === 1), true);
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'reminder' && m.text?.includes('Use strict types') && m.is_meta === 1), true);
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'reminder' && m.text?.includes('2026-12-15') && m.is_meta === 1), true);
  // Settled model-content overrides streaming deltas & preserves thinking sibling + non-additive usage
  const req1Asst = leaderMsgs.find(m => m.text === 'Let me inspect src/retry.ts.');
  assert.ok(req1Asst);
  assert.equal(req1Asst.model, 'claude-sonnet-4-5');
  assert.equal(req1Asst.input_tokens, 1200);
  assert.equal(req1Asst.output_tokens, 85);
  const req1Think = leaderMsgs.find(m => m.uuid === `${req1Asst.uuid}:thinking`);
  assert.equal(req1Think?.content_type, 'thinking');
  assert.equal(req1Think?.text, 'Inspecting retry.ts first (settled).');
  assert.equal(directBySession.get(leaderId).messages.find(m => m.uuid === req1Asst.uuid)?._thinking, 'Inspecting retry.ts first (settled).');
  // Mid-session model switch + FileWritten + contextMessages attachment
  const req2Asst = leaderMsgs.find(m => m.model === 'gpt-5.2' && m.content_type === 'tool_use');
  assert.ok(req2Asst);
  const editCall = obeliskDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? AND name = ?').get(leaderId, 'edit');
  assert.equal(editCall?.file_path, 'src/retry.ts');
  const editRes = obeliskDb.prepare('SELECT * FROM tool_results WHERE tool_use_id = ?').get(editCall.id);
  assert.equal(editRes?.file_path, '/workspace/acme-app/src/retry.ts');
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'attachment' && m.text?.includes('Lint passed')), true);
  // Nested parent_call_id sub-step excluded from top-level messages
  assert.equal(leaderMsgs.some(m => m.text?.includes('inner codemode trace')), false);
  // Compaction summary emitted with explicit tokens while pre-compaction messages stay visible (D3)
  const summaries = obeliskDb.prepare('SELECT * FROM summaries WHERE session_id = ?').all(leaderId);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].source, 'compaction');
  assert.equal(summaries[0].content, 'Fixed retry queue race and verified jitter bounds.');
  assert.equal(summaries[0].input_tokens, 400);
  assert.equal(summaries[0].output_tokens, 50);
  // Cancelled partial streaming turn + interrupt + failed turn + withdrawn input + inactive tool branch
  assert.equal(leaderMsgs.some(m => m.text === 'Partial answer before stop' && m.input_tokens === 900 && m.output_tokens === 15), true);
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'interruption' && m.text === 'User interrupted turn'), true);
  assert.equal(leaderMsgs.some(m => m.harness_kind === 'error' && m.text === 'rate limited by upstream'), true);
  assert.equal(leaderMsgs.some(m => m.text === 'never mind, cancel that' && m.visibility === 'inactive'), true);
  assert.equal(leaderMsgs.some(m => m.text === 'Lock-free queue is unnecessary here.' && m.visibility === 'inactive'), true);

  // Collaborative member session + complete member-owned SubagentRecord linked to leader's delegate call
  const memberSession = obeliskDb.prepare('SELECT * FROM sessions WHERE id = ?').get(memberId);
  assert.equal(memberSession.started_by, 'agent');
  const collabCall = obeliskDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? AND name = ?').get(leaderId, 'delegate');
  const subagent = obeliskDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(memberId);
  assert.ok(subagent);
  assert.equal(subagent.session_id, leaderId);
  assert.equal(subagent.parent_tool_use_id, collabCall.id);
  assert.equal(subagent.agent_type, 'reviewer');
  assert.equal(subagent.description, 'Backoff audit');
  assert.equal(subagent.total_tokens, 340);

  // Switched default branch vs forked session reset
  const switchedId = dimSessionId('sess-switched-01', dbPath);
  const switchedMsgs = obeliskDb.prepare('SELECT text, visibility FROM messages WHERE session_id = ?').all(switchedId);
  assert.equal(switchedMsgs.some(m => m.text === 'Better follow-up on branch' && m.visibility === 'visible'), true);
  assert.equal(switchedMsgs.some(m => m.text === 'Abandoned main follow-up' && m.visibility === 'inactive'), true);

  const forkedId = dimSessionId('sess-forked-01', dbPath);
  const forkedMsgs = obeliskDb.prepare('SELECT text, visibility FROM messages WHERE session_id = ?').all(forkedId);
  assert.equal(forkedMsgs.some(m => m.text === 'Abandoned main follow-up' && m.visibility === 'visible'), true);

  // raw() returns full untruncated text for user, assistant, and :thinking messages
  const rawAsst = provider.raw({ source: 'dim', messageUuid: req1Asst.uuid, session: leaderSession, agentId: null });
  assert.equal(rawAsst?.messageText, 'Let me inspect src/retry.ts.');
  const rawThink = provider.raw({ source: 'dim', messageUuid: req1Think.uuid, session: leaderSession, agentId: null });
  assert.equal(rawThink?.messageText, 'Inspecting retry.ts first (settled).');
  assert.equal(provider.raw({ source: 'dim', messageUuid: `${leaderId}:bad`, session: leaderSession, agentId: null }), null);

  obeliskDb.close();
});

test('dim provider handles store gate settle window, unexplained equal-length rewrites, leader-to-member cascade, and fault safety', () => {
  const { root, dbPath } = seedCapturedDimStore();
  let clock = 1_760_010_000_000;
  const provider = createDimProvider({ rootDir: root, now: () => clock });
  const obeliskDb = new DatabaseSync(':memory:');
  obeliskDb.exec(OBELISK_SCHEMA);

  // Pass 1: initial index
  const pass1 = runFullPass(provider, obeliskDb);
  assert.equal(pass1.issues.length, 0);
  assert.equal(obeliskDb.prepare("SELECT count(*) AS c FROM sessions WHERE source = 'dim'").get().c, 4);

  // Pass 2 (within settle window, +500ms): still checks metadata, yields 0 session units
  clock += 500;
  const pass2 = runFullPass(provider, obeliskDb);
  assert.equal(pass2.units.filter(u => u.sessionId !== '').length, 0);

  // Pass 3 (past 2s settle window): store gate short-circuits completely (zero units!)
  clock += 2500;
  const pass3 = runFullPass(provider, obeliskDb);
  assert.equal(pass3.units.length, 0);

  // Equal-length in-place body mutation (same octet_length!) caught via hinted reconcile
  {
    const src = new DatabaseSync(dbPath);
    const row = src.prepare("SELECT body FROM timeline_events WHERE session_id = 'sess-switched-01' AND branch_id = 'branch-active' AND sequence = 2").get();
    const mutated = row.body.replace('Adopted branch reply', 'Changed branch reply');
    assert.equal(mutated.length, row.body.length);
    src.prepare("UPDATE timeline_events SET body = ? WHERE session_id = 'sess-switched-01' AND branch_id = 'branch-active' AND sequence = 2")
      .run(mutated);
    src.close();
  }
  clock += 3000;
  const pass4 = runFullPass(provider, obeliskDb, { changedPaths: [dbPath] });
  assert.equal(pass4.issues.length, 0);
  const switchedId = dimSessionId('sess-switched-01', dbPath);
  const updatedTexts = obeliskDb.prepare('SELECT text FROM messages WHERE session_id = ?').all(switchedId).map(r => r.text);
  assert.ok(updatedTexts.includes('Changed branch reply'));

  // Leader edit triggers member cascade so subagents link is preserved after leader retraction
  {
    const src = new DatabaseSync(dbPath);
    src.prepare("UPDATE session_metadata SET revision = 2, title = 'Audit retry queue v2' WHERE session_id = 'sess-leader-01'").run();
    src.close();
  }
  clock += 3000;
  runFullPass(provider, obeliskDb);
  const leaderId = dimSessionId('sess-leader-01', dbPath);
  const memberId = dimSessionId('sess-member-01', dbPath);
  assert.equal(obeliskDb.prepare('SELECT title FROM sessions WHERE id = ?').get(leaderId).title, 'Audit retry queue v2');
  const subAfterCascade = obeliskDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(memberId);
  assert.equal(subAfterCascade?.session_id, leaderId);
  assert.equal(subAfterCascade?.agent_type, 'reviewer');

  // Forward schema tolerance: version = 99 + extra columns still indexes cleanly
  {
    const src = new DatabaseSync(dbPath);
    src.exec('DROP TABLE agent_store_format; CREATE TABLE agent_store_format (version INTEGER NOT NULL PRIMARY KEY); INSERT INTO agent_store_format VALUES (99);');
    src.exec("ALTER TABLE agent_sessions ADD COLUMN future_flag TEXT DEFAULT 'ok';");
    src.exec("ALTER TABLE timeline_events ADD COLUMN future_col INTEGER DEFAULT 0;");
    src.close();
  }
  clock += 3000;
  const passFuture = runFullPass(provider, obeliskDb);
  assert.equal(passFuture.issues.length, 0);

  // Offline migration cutover sentinel (.migrate-commit) fails closed without retracting sessions
  writeFileSync(`${dbPath}.migrate-commit`, '{"stage":"cutover"}');
  const cutoverRes = runFullPass(provider, obeliskDb);
  assert.equal(cutoverRes.units.length, 0);
  assert.ok(cutoverRes.issues.length > 0);
  assert.equal(cutoverRes.retained.length, 4);
  assert.throws(
    () => collectRecords(provider, { key: dimUnitKey(dbPath, 'sess-leader-01'), sessionId: leaderId, meta: { kind: 'dim-session', dbPath, rawSessionId: 'sess-leader-01' } }),
    RetryableSourceReadError,
  );
  rmSync(`${dbPath}.migrate-commit`);

  // Verified tombstone when a single session is deleted from an intact database
  {
    const src = new DatabaseSync(dbPath);
    src.exec("DELETE FROM timeline_events WHERE session_id = 'sess-forked-01'; DELETE FROM timeline_branches WHERE session_id = 'sess-forked-01'; DELETE FROM session_catalog WHERE session_id = 'sess-forked-01'; DELETE FROM session_owners WHERE session_id = 'sess-forked-01'; DELETE FROM agent_sessions WHERE session_id = 'sess-forked-01';");
    src.close();
  }
  clock += 3000;
  runFullPass(provider, obeliskDb);
  assert.equal(obeliskDb.prepare("SELECT count(*) AS c FROM sessions WHERE source = 'dim'").get().c, 3);

  // Missing DB file (ENOENT) fails closed when sessions are already indexed: zero tombstones!
  rmSync(dbPath);
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  const missingRes = runFullPass(provider, obeliskDb);
  assert.equal(missingRes.units.length, 0);
  assert.ok(missingRes.issues.length > 0);
  assert.equal(obeliskDb.prepare("SELECT count(*) AS c FROM sessions WHERE source = 'dim'").get().c, 3);

  // EACCES fails closed
  writeFileSync(dbPath, 'denied');
  chmodSync(dbPath, 0o000);
  try {
    const deniedRes = runFullPass(provider, obeliskDb);
    assert.equal(deniedRes.units.length, 0);
    assert.ok(deniedRes.issues.length > 0);
  } finally {
    chmodSync(dbPath, 0o600);
  }

  obeliskDb.close();
});

test('dim provider preserves textless turns, pins first spawn on member reuse, handles busy DBs, and supports #dim: in paths', () => {
  const baseDir = makeTempDir('obelisk-dim-edge-');
  const trickyRoot = join(baseDir, 'dir#dim:nested');
  const rustDir = join(trickyRoot, 'rust');
  mkdirSync(rustDir, { recursive: true });
  const dbPath = join(rustDir, 'dimcode.sqlite');

  const src = new DatabaseSync(dbPath);
  src.exec('PRAGMA journal_mode = WAL;');
  src.exec('PRAGMA foreign_keys = ON;');
  src.exec(DIM_SCHEMA);
  src.exec(DIM_CAPTURED);

  // Add a second collaboration/request reusing sess-member-01 (target.kind = 'member') —
  // parent_tool_use_id must stay pinned to the first spawn (`call_collab_1`).
  const reuseReq = JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'ev-collab-req-2',
        sequence: 35,
        create_at: 1760000003600,
        type: 'collaboration',
        name: 'request',
        data: {
          turn_id: 'turn-4',
          request_id: 'req-5',
          call_id: 'call_collab_2',
          target: { kind: 'member', agent_id: 'agent-reviewer-1', session_id: 'sess-member-01' },
          prompt: 'Follow-up check',
          title: 'Follow-up check',
        },
      },
      batch_end: 35,
    },
  });
  const reuseDeliv = JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'ev-collab-deliv-2',
        sequence: 36,
        create_at: 1760000003610,
        type: 'collaboration',
        name: 'delivered',
        data: {
          op_event_id: 'ev-collab-req-2',
          status: 'ok',
          agent_id: 'agent-reviewer-1',
          session_id: 'sess-member-01',
        },
      },
      batch_end: 36,
    },
  });
  src.prepare("INSERT INTO timeline_events (session_id, branch_id, sequence, last_sequence, batch_end, kind, body, uuid_id) VALUES ('sess-leader-01', 'main', 35, 35, 35, 'collaboration/request', ?, 0)").run(reuseReq);
  src.prepare("INSERT INTO timeline_events (session_id, branch_id, sequence, last_sequence, batch_end, kind, body, uuid_id) VALUES ('sess-leader-01', 'main', 36, 36, 36, 'collaboration/delivered', ?, 0)").run(reuseDeliv);
  src.prepare("UPDATE timeline_branches SET sequence = 36 WHERE session_id = 'sess-leader-01' AND branch_id = 'main'").run();

  // Add a session with image-only user message, thinking-only assistant turn, and textless usage-only cancelled turn.
  src.prepare("INSERT INTO agent_sessions (session_id, config, created_at_ms, leader_session_id, origin) VALUES ('sess-textless', ?, 1760000006000, NULL, 'automation')")
    .run(JSON.stringify({ cwd: '/workspace/edge', model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } }));
  src.prepare("INSERT INTO timeline_branches (session_id, branch_id, info, sequence) VALUES ('sess-textless', 'main', '{\"id\":\"main\"}', 4)").run();
  const insertEv = src.prepare("INSERT INTO timeline_events (session_id, branch_id, sequence, last_sequence, batch_end, kind, body, uuid_id) VALUES ('sess-textless', 'main', ?, ?, ?, ?, ?, 0)");
  insertEv.run(1, 1, 1, 'input/message', JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'tl-1',
        sequence: 1,
        create_at: 1760000006100,
        type: 'input',
        name: 'message',
        data: { user: { content: [{ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } }] } },
      },
      batch_end: 1,
    },
  }));
  insertEv.run(2, 2, 2, 'step/model-content', JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'tl-2',
        sequence: 2,
        create_at: 1760000006200,
        type: 'step',
        name: 'model-content',
        data: { turn_id: 't1', request_id: 'r-think', content: [{ type: 'thinking', thinking: 'Silent deliberation.' }] },
      },
      batch_end: 2,
    },
  }));
  insertEv.run(3, 3, 3, 'model/usage', JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'tl-3',
        sequence: 3,
        create_at: 1760000006250,
        type: 'model',
        name: 'usage',
        data: { turn_id: 't1', request_id: 'r-think', usage: { promptTokens: 111, completionTokens: 22, totalTokens: 133 } },
      },
      batch_end: 3,
    },
  }));
  insertEv.run(4, 4, 4, 'model/usage', JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'tl-4',
        sequence: 4,
        create_at: 1760000006300,
        type: 'model',
        name: 'usage',
        data: { turn_id: 't2', request_id: 'r-empty', usage: { promptTokens: 50, completionTokens: 5, totalTokens: 55 } },
      },
      batch_end: 4,
    },
  }));
  src.close();

  const provider = createDimProvider({ rootDir: trickyRoot });
  const obeliskDb = new DatabaseSync(':memory:');
  obeliskDb.exec(OBELISK_SCHEMA);
  const pass = runFullPass(provider, obeliskDb);
  assert.equal(pass.issues.length, 0);

  const leaderId = dimSessionId('sess-leader-01', dbPath);
  const memberId = dimSessionId('sess-member-01', dbPath);
  const firstCall = obeliskDb.prepare('SELECT id FROM tool_calls WHERE session_id = ? AND name = ?').get(leaderId, 'delegate');
  const sub = obeliskDb.prepare('SELECT parent_tool_use_id, description FROM subagents WHERE agent_id = ?').get(memberId);
  assert.equal(sub.parent_tool_use_id, firstCall.id, 'member reuse must keep first spawn parent_tool_use_id');
  assert.equal(sub.description, 'Backoff audit');

  const textlessId = dimSessionId('sess-textless', dbPath);
  const tlUnits = provider.discover({ lastCursor: () => null, indexedSessions: () => [] });
  const tlUnit = tlUnits.find(u => u.sessionId === textlessId);
  const { records: tlRecords } = collectRecords(provider, tlUnit, null);
  assertHarnessConformance(tlRecords);
  const tlMsgs = obeliskDb.prepare('SELECT role, content_type, text, input_tokens, output_tokens FROM messages WHERE session_id = ? ORDER BY timestamp, uuid').all(textlessId);
  assert.deepEqual(tlMsgs.map(m => [m.role, m.content_type, m.text, m.input_tokens, m.output_tokens]), [
    ['user', 'unknown', null, null, null],
    ['assistant', 'thinking', 'Silent deliberation.', 111, 22],
    ['assistant', 'unknown', null, 50, 5],
  ]);

  // Busy/failing opener fails closed in discover() and throws RetryableSourceReadError in parse().
  const busyProvider = createDimProvider({
    rootDir: trickyRoot,
    openDatabase: () => { throw new Error('SQLITE_BUSY'); },
  });
  const busyRes = runFullPass(busyProvider, obeliskDb);
  assert.equal(busyRes.units.length, 0);
  assert.ok(busyRes.issues.length > 0);
  assert.equal(busyRes.retained.length, 5);
  assert.throws(
    () => collectRecords(busyProvider, tlUnit, null),
    RetryableSourceReadError,
  );

  obeliskDb.close();
});

import { buildIndex } from '../app/src/main/indexer.ts';
import { readRecentTranscriptHints } from '../packages/core/src/provider-indexing.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';

class TestAppDatabase {
  constructor(path) { this.db = new DatabaseSync(path); }
  pragma(statement) { this.db.exec(`PRAGMA ${statement}`); }
  exec(sql) { return this.db.exec(sql); }
  prepare(sql) { return this.db.prepare(sql); }
  close() { return this.db.close(); }
}

test('dim integrates end-to-end through app buildIndex and readRecentTranscriptHints', () => {
  const { root, dbPath } = seedCapturedDimStore();
  const home = makeTempDir('obelisk-dim-app-');
  const obeliskDbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const result = buildIndex({
    claudeDir: join(home, '.claude'),
    providerRoots: { dim: root },
    dbPath: obeliskDbPath,
    DatabaseImpl: TestAppDatabase,
  });
  assert.equal(result.skipped, 0);
  assert.equal(result.deferred, false);

  const db = new DatabaseSync(obeliskDbPath, { readOnly: true });
  try {
    const dimSessions = db.prepare("SELECT id, title, project_path, started_by FROM sessions WHERE source = 'dim' ORDER BY id").all();
    assert.equal(dimSessions.length, 4);
    const leader = dimSessions.find(s => s.id === dimSessionId('sess-leader-01', dbPath));
    assert.equal(leader?.title, 'Audit retry queue');
    assert.equal(leader?.project_path, '/workspace/acme-app');
    const member = dimSessions.find(s => s.id === dimSessionId('sess-member-01', dbPath));
    assert.equal(member?.started_by, 'agent');

    const registry = createBuiltinProviderRegistry({ dim: root });
    const hints = readRecentTranscriptHints(db, undefined, registry);
    assert.ok(hints.includes(dbPath));
    assert.ok(hints.includes(`${dbPath}-wal`));

    // Provider scopes watchHints and raw() strictly to its configured store.
    const dimProvider = registry.get('dim');
    const foreignDbPath = join(home, 'foreign', 'rust', 'dimcode.sqlite');
    assert.deepEqual(dimProvider.watchHints(dimUnitKey(foreignDbPath, 'sess-leader-01')), []);
    assert.equal(
      dimProvider.raw({
        source: 'dim',
        messageUuid: `${dimSessionId('sess-leader-01', foreignDbPath)}:branch-main:1`,
        session: { id: dimSessionId('sess-leader-01', foreignDbPath), jsonl_path: dimUnitKey(foreignDbPath, 'sess-leader-01') },
        agentId: null,
      }),
      null,
    );

    // Relative DIMCODE_HOME falls back to ~/.dimcode instead of depending on process.cwd().
    assert.equal(
      defaultDimRoot({ homeDir: '/Users/alice', env: { DIMCODE_HOME: './relative-dim' } }),
      join('/Users/alice', '.dimcode'),
    );
  } finally {
    db.close();
  }
});
