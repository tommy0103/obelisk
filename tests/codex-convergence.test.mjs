// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Canonical hard gate: a full Codex snapshot must assemble identically before
// and after persistence, and prefix + normal append must converge to the
// same SQLite projection as parsing the final source from scratch.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { persist } from '../packages/core/src/persist.ts';
import { createProviderIndexPlan, indexProviderPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { createCodexParseMetrics, createCodexProvider, parse } from '../packages/core/src/providers/codex.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const ID = '019ed000-0000-7000-8000-000000000201';
const SESSION_ID = `codex:${ID}`;
const META = { id: ID, cwd: '/tmp/codex-convergence', timestamp: '2026-06-15T10:00:00Z', cli_version: '1.0', git: { branch: 'main' } };

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return db;
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) { values.push(step.value); step = gen.next(); }
  return { values, ret: step.value };
}

function detailRows(db, sessionId = SESSION_ID) {
  return {
    session: db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId),
    messages: db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(sessionId),
    toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id=? ORDER BY id').all(sessionId),
    toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id=? ORDER BY tool_use_id').all(sessionId),
    subagents: db.prepare('SELECT * FROM subagents WHERE session_id=? ORDER BY agent_id').all(sessionId),
    workflows: [],
    summaries: db.prepare('SELECT * FROM summaries WHERE session_id=? ORDER BY id').all(sessionId),
  };
}

function dumpDb(db) {
  const q = (sql) => db.prepare(sql).all();
  return {
    sessions: q('SELECT id, title, project, started_at, ended_at, git_branch, version, message_count, source FROM sessions ORDER BY id'),
    messages: q('SELECT uuid, session_id, type, parent_uuid, timestamp, role, text, content_type, is_meta, visibility, model, is_sidechain, agent_id, input_tokens, output_tokens, turn_duration_ms, cwd, skill, source FROM messages ORDER BY uuid'),
    toolCalls: q('SELECT id, message_uuid, session_id, name, presentation, input_json, file_path FROM tool_calls ORDER BY id'),
    toolResults: q('SELECT tool_use_id, message_uuid, session_id, content, file_path, is_error FROM tool_results ORDER BY tool_use_id'),
    subagents: q('SELECT agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens FROM subagents ORDER BY agent_id'),
    summaries: q('SELECT id, session_id, timestamp, source, content, visibility, input_tokens, output_tokens FROM summaries ORDER BY id'),
  };
}

function unit(path, indexedTitle = 'Indexed title') {
  return {
    key: path,
    sessionId: SESSION_ID,
    meta: { source: 'codex', guardian: false, indexedTitle, indexedUpdatedAt: '2026-06-15T11:00:00Z' },
  };
}

function prefixLines() {
  return [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'inspect this' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'working' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'working' }] } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'function_call', call_id: 'call_boundary', name: 'shell', arguments: '{"cmd":"pwd"}' } },
  ];
}

function suffixLines() {
  return [
    { type: 'response_item', timestamp: '2026-06-15T10:00:04Z', payload: { type: 'function_call_output', call_id: 'call_boundary', output: '/tmp/codex-convergence' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:06Z', payload: { type: 'task_complete', duration_ms: 1500 } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:07Z', payload: { type: 'user_message', message: '<environment_context>hidden</environment_context>' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:08Z', payload: { type: 'user_message', message: 'follow up' } },
  ];
}

function writeJsonl(path, lines) {
  writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);
}

function assertNormalAppendReads(metrics, sourceStat, suffixBytes, expectedPlan) {
  const usableIdentity = typeof sourceStat.ino === 'bigint'
    ? sourceStat.dev > 0n && sourceStat.ino > 0n
    : Number.isSafeInteger(sourceStat.dev) && sourceStat.dev > 0
      && Number.isSafeInteger(sourceStat.ino) && sourceStat.ino > 0;
  const plan = expectedPlan ?? (usableIdentity ? 'cooperative-append' : 'verified-append');
  const cooperative = plan === 'cooperative-append';
  const size = Number(sourceStat.size);
  assert.equal(metrics.plan, plan, `normal append read plan (dev=${sourceStat.dev}, ino=${sourceStat.ino})`);
  assert.equal(metrics.suffixBytesRead, suffixBytes * 2, 'pre-scan and emit each read the suffix once');
  assert.equal(metrics.sourceBytesRead, suffixBytes * 2 + (cooperative ? 0 : size),
    'verified append adds exactly one complete fingerprint pass to the two suffix reads');
}

const REAL_FIXTURE = new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url);
const REAL_PREFIX_FIXTURE = new URL('./fixtures/codex/real-rollout-structural-sanitized-prefix.jsonl', import.meta.url);

for (const refresh of ['first prompt', 'legacy checkpoint', 'multipart prompt']) {
  test(`Codex prompt-label refresh preserves unchanged child contributions (${refresh})`, t => {
    const legacyCheckpoint = refresh === 'legacy checkpoint';
    const multipartPrompt = refresh === 'multipart prompt';
    const root = makeTempDir('obelisk-codex-label-refresh-');
    const sessions = join(root, 'sessions');
    mkdirSync(sessions);
    const parent = join(sessions, 'parent.jsonl');
    const child = join(sessions, 'child.jsonl');
    const childId = `${ID}-child`;
    // Synthetic rollout records using Codex's thread_spawn source shape.
    writeJsonl(parent, [
      { type: 'session_meta', timestamp: META.timestamp, payload: META },
      { type: 'response_item', timestamp: META.timestamp, payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'workspace preamble' }],
      } },
      ...(legacyCheckpoint || multipartPrompt ? [prefixLines()[1]] : []),
      ...(multipartPrompt ? [{ type: 'response_item', timestamp: META.timestamp, payload: {
        type: 'message', role: 'user', content: ['follow', ' up'].map(text => ({ type: 'input_text', text })),
      } }] : []),
    ]);
    writeJsonl(child, [
      { type: 'session_meta', timestamp: META.timestamp, payload: {
        ...META, id: childId, source: { subagent: { thread_spawn: { parent_thread_id: ID } } },
      } },
      ...prefixLines().slice(1),
      ...suffixLines().slice(0, 3),
    ]);
    const db = freshDb();
    t.after(() => db.close());
    const provider = createCodexProvider({ rootDir: root });
    const cursors = new Map();
    for (const key of [parent, child]) cursors.set(key, persist(db, { key, sessionId: SESSION_ID }, parse({ key, sessionId: SESSION_ID }, null)));
    if (legacyCheckpoint) {
      // Pre-label v4 cursors carry no userMessageEvents, even when prompts exist.
      const parts = cursors.get(parent).split(':');
      const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
      delete state.userMessageEvents;
      parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
      cursors.set(parent, parts.join(':'));
      db.prepare('UPDATE messages SET is_meta=0, harness_kind=NULL WHERE agent_id IS NULL').run();
    }
    const childRows = () => ({
      messages: db.prepare('SELECT * FROM messages WHERE agent_id=? ORDER BY uuid').all(`codex:${childId}`),
      tools: db.prepare('SELECT * FROM tool_calls WHERE id LIKE ? ORDER BY id').all(`codex:${childId}:%`),
      results: db.prepare('SELECT * FROM tool_results WHERE tool_use_id LIKE ? ORDER BY tool_use_id').all(`codex:${childId}:%`),
      agents: db.prepare('SELECT * FROM subagents ORDER BY agent_id').all(),
    });
    const before = childRows();
    assert.ok(before.messages.length >= 2 && before.tools.length > 0 && before.results.length > 0);
    appendFileSync(parent, JSON.stringify(suffixLines().at(-1)) + '\n');
    const context = {
      lastCursor: key => cursors.get(key) ?? null,
      indexedSessions: () => [{ sessionId: SESSION_ID, jsonlPath: parent }],
      changedPaths: [parent],
    };
    const units = provider.discover(context);
    assert.deepEqual(units.map(unit => unit.key), [parent], 'unchanged children need no replay for a label refresh');
    for (const next of units) cursors.set(next.key, persist(db, next, provider.parse(next, cursors.get(next.key))));
    assert.deepEqual(childRows(), before, 'child messages, tool evidence and subagent links survive the parent refresh');
    assert.deepEqual({ ...db.prepare("SELECT is_meta, harness_kind FROM messages WHERE text='workspace preamble'").get() },
      { is_meta: 1, harness_kind: 'other' });
    if (multipartPrompt) {
      assert.deepEqual({ ...db.prepare('SELECT is_meta, harness_kind FROM messages WHERE text=?').get('follow\n up') },
        { is_meta: 0, harness_kind: null }, 'a later event repairs an earlier multipart prompt label');
    }
    assert.equal(provider.discover({ ...context, changedPaths: undefined }).length, 0, 'the checkpoint converges');
    const fresh = freshDb();
    t.after(() => fresh.close());
    for (const key of [parent, child]) persist(fresh, { key, sessionId: SESSION_ID }, parse({ key, sessionId: SESSION_ID }, null));
    assert.deepEqual(dumpDb(db), dumpDb(fresh), 'incremental label refresh equals a fresh family parse');
  });
}

test('Codex marker upgrade backfills stale session-index metadata from an unchanged real rollout once', t => {
  const root = makeTempDir('obelisk-codex-metadata-backfill-');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir);
  const path = join(sessionsDir, 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, path);
  const rawId = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]).payload.id;
  const sessionId = `codex:${rawId}`;
  const provider = createCodexProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const db = freshDb();
  t.after(() => db.close());
  // The captured fixture sanitizes timestamps to p-NNNN. These later index
  // timestamps preserve that ordering without changing any rollout records.
  const beforeMeta = { indexedTitle: 'Before', indexedUpdatedAt: 'p-9991' };
  const afterMeta = { indexedTitle: 'After', indexedUpdatedAt: 'p-9992' };
  const beforeUnit = { key: path, sessionId, meta: beforeMeta };
  const cursor = persist(db, beforeUnit, parse(beforeUnit, null));
  // Literal old marker: referring to the current marker would make this test
  // pass even if an upgrade never scheduled a backfill.
  db.prepare('INSERT INTO index_state (jsonl_path,mtime,lines_processed) VALUES (?,0,0)')
    .run('__codex_canonical_transcript_v3__');
  const sourceStat = statSync(path);
  writeFileSync(join(root, 'session_index.jsonl'), `${JSON.stringify({
    id: rawId, thread_name: afterMeta.indexedTitle, updated_at: afterMeta.indexedUpdatedAt,
  })}\n`);
  assert.deepEqual(provider.discover({ lastCursor: () => cursor }), [], 'the unchanged source alone cannot repair stale metadata');

  const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].cursor, null, 'an old-format index forces a snapshot backfill');
  db.exec('BEGIN');
  const result = indexProviderPlanStrict({ db, plan });
  db.exec('COMMIT');
  assert.equal(result.complete, true);
  assert.equal(db.prepare('SELECT title,ended_at FROM sessions WHERE id=?').get(sessionId).title, 'After');
  assert.equal(db.prepare('SELECT ended_at FROM sessions WHERE id=?').get(sessionId).ended_at, 'p-9992');
  assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path=?').get(provider.indexVersionMarker));
  const repairedStat = statSync(path);
  assert.deepEqual(
    [repairedStat.size, repairedStat.mtimeMs, repairedStat.ctimeMs],
    [sourceStat.size, sourceStat.mtimeMs, sourceStat.ctimeMs],
    'the repair does not modify the transcript',
  );

  const finalUnit = { key: path, sessionId, meta: afterMeta };
  const expectedDb = freshDb();
  t.after(() => expectedDb.close());
  persist(expectedDb, finalUnit, parse(finalUnit, null));
  assert.deepEqual(dumpDb(db), dumpDb(expectedDb), 'backfill equals a fresh canonical snapshot, including all message/tool rows');
  assert.deepEqual(assembleSessionDetail(detailRows(db, sessionId)), assembleSessionDetail(drain(parse(finalUnit, null)).values));
  const nextPlan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
  assert.equal(nextPlan.items.length, 0, 'an already-migrated index does not replay again');
  assert.equal(nextPlan.pendingMarkers.size, 0);
});

test('Codex direct canonical assembly equals SQLite round-trip', () => {
  const path = join(makeTempDir('obelisk-codex-roundtrip-'), 'rollout.jsonl');
  writeJsonl(path, [...prefixLines(), ...suffixLines()]);
  const sourceUnit = unit(path);
  const direct = assembleSessionDetail(drain(parse(sourceUnit, null)).values);
  const db = freshDb();
  persist(db, sourceUnit, parse(sourceUnit, null));

  assert.deepEqual(assembleSessionDetail(detailRows(db)), direct);
  const assistant = db.prepare('SELECT input_tokens, output_tokens, turn_duration_ms FROM messages WHERE uuid=?').get(`codex:${ID}:000003`);
  assert.deepEqual({ ...assistant }, { input_tokens: 100, output_tokens: 50, turn_duration_ms: 1500 });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE visibility='hidden'").get().count, 1, 'hidden rows persist even though assembly omits them');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_results WHERE message_uuid=?').get(`codex:${ID}:000005`).count, 1);
  db.close();
});

test('real sanitized Codex output round-trips through SQLite', () => {
  const path = join(makeTempDir('obelisk-codex-real-roundtrip-'), 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, path);
  const sourceUnit = { key: path, sessionId: '', meta: { source: 'codex', guardian: false } };
  const direct = assembleSessionDetail(drain(parse(sourceUnit, null)).values);
  const db = freshDb();
  persist(db, sourceUnit, parse(sourceUnit, null));
  assert.deepEqual(assembleSessionDetail(detailRows(db, direct.session.id)), direct);
  assert.ok(db.prepare('SELECT COUNT(*) AS count FROM tool_calls').get().count > 0, 'fixture retains real tool-call shapes');
  assert.ok(db.prepare('SELECT COUNT(*) AS count FROM tool_results').get().count > 0, 'fixture retains real tool-result shapes');
  db.close();
});

// The sanitized real fixture uses differentiated placeholders (the same
// original string always maps to the same placeholder, a different string to
// a different one), so the duplicate-pair structure survives sanitization.
// Regenerate with scripts/sanitize-codex-fixture.mjs. Line 60 splits no
// duplicate pair, so a usable file identity must engage cooperative append.
// Unsupported identities must verify the prefix instead of selecting snapshot.
test('real sanitized Codex prefix plus append selects the identity-gated read plan and converges', () => {
  const fullPath = join(makeTempDir('obelisk-codex-real-full-'), 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, fullPath);
  const dbFull = freshDb();
  const fullUnit = { key: fullPath, sessionId: '', meta: { source: 'codex', guardian: false } };
  const snapshotMetrics = createCodexParseMetrics();
  const fullCursor = persist(dbFull, fullUnit, parse(fullUnit, null, snapshotMetrics));
  const state = JSON.parse(Buffer.from(fullCursor.split(':')[5], 'base64url').toString('utf8'));
  const expectedHash = createHash('sha256').update(readFileSync(fullPath)).digest('base64url');
  assert.deepEqual(state.chunkHashes, [expectedHash], 'the stored hash retains the existing cursor encoding');
  assert.equal(snapshotMetrics.plan, 'snapshot');
  assert.equal(snapshotMetrics.sourceBytesRead, statSync(fullPath).size,
    'a snapshot within the staging budget projects its records from the pre-scan');
  assert.equal(snapshotMetrics.jsonLinesParsed, readFileSync(fullPath, 'utf8').split('\n').filter(Boolean).length);

  const path = join(makeTempDir('obelisk-codex-real-split-'), 'rollout.jsonl');
  copyFileSync(REAL_PREFIX_FIXTURE, path);
  const dbSplit = freshDb();
  const prefixUnit = { key: path, sessionId: '', meta: { source: 'codex', guardian: false } };
  const cursor = persist(dbSplit, prefixUnit, parse(prefixUnit, null));
  const suffixLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  const suffixBytes = Buffer.byteLength(`${suffixLines.join('\n')}\n`);
  appendFileSync(path, `${suffixLines.join('\n')}\n`);
  const metrics = createCodexParseMetrics();
  persist(dbSplit, { key: path, sessionId: '', meta: { source: 'codex', guardian: false } }, parse({ key: path, sessionId: '', meta: { source: 'codex', guardian: false } }, cursor, metrics));

  assertNormalAppendReads(metrics, statSync(path, { bigint: true }), suffixBytes);
  assert.equal(metrics.jsonLinesParsed, suffixLines.length * 2, 'only suffix records are parsed in pre-scan and emit');
  assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFull));
  dbFull.close();
  dbSplit.close();
});

test('Codex snapshot exceeding the staging budget rereads the source without changing records', () => {
  const path = join(makeTempDir('obelisk-codex-snapshot-budget-'), 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, path);
  const unit = { key: path, sessionId: '' };
  const before = drain(parse(unit, null));

  // Pad a retained record without changing anything it projects.
  appendFileSync(path, JSON.stringify({ type: 'turn_context', payload: {}, padding: 'x'.repeat(13 * 1024 * 1024) }) + '\n');
  const metrics = createCodexParseMetrics();
  const after = drain(parse(unit, null, metrics));

  assert.equal(metrics.plan, 'snapshot');
  assert.equal(metrics.sourceBytesRead, statSync(path).size * 2);
  assert.deepEqual(after.values, before.values);
});

test('Codex snapshot does not stage developer-role response messages', () => {
  const path = join(makeTempDir('obelisk-codex-snapshot-developer-'), 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, path);
  const unit = { key: path, sessionId: '' };
  const before = drain(parse(unit, null));

  appendFileSync(path, JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'x'.repeat(13 * 1024 * 1024) }] },
  }) + '\n');
  const metrics = createCodexParseMetrics();
  const after = drain(parse(unit, null, metrics));

  assert.equal(metrics.plan, 'snapshot');
  assert.equal(metrics.sourceBytesRead, statSync(path).size);
  assert.deepEqual(after.values, before.values);
});

test('Codex staged snapshot rejects a source changed after the pre-scan', () => {
  const path = join(makeTempDir('obelisk-codex-staged-mutation-'), 'rollout.jsonl');
  copyFileSync(REAL_FIXTURE, path);
  const unit = { key: path, sessionId: '' };
  const result = drain(parse(unit, null, undefined, {
    afterScan: () => appendFileSync(path, '\n'),
  }));

  assert.equal(result.ret, null);
  assert.deepEqual(result.values, []);
});

test('Codex snapshot propagates projection errors in staged, overflow, and cross-boundary paths', () => {
  const badCall = {
    type: 'response_item', timestamp: META.timestamp,
    payload: { type: 'function_call', name: 'tool', call_id: { toString: null } },
  };
  for (const overflow of [false, true]) {
    const path = join(makeTempDir('obelisk-codex-projection-error-'), 'rollout.jsonl');
    writeJsonl(path, [
      { type: 'session_meta', timestamp: META.timestamp, payload: META },
      badCall,
      { type: 'event_msg', timestamp: META.timestamp, payload: { type: 'agent_message', message: 'after' } },
      ...(overflow ? [{ type: 'turn_context', padding: 'x'.repeat(13 * 1024 * 1024) }] : []),
    ]);
    const metrics = createCodexParseMetrics();
    assert.throws(() => drain(parse({ key: path, sessionId: '' }, null, metrics)), TypeError);
    assert.equal(metrics.plan, 'snapshot');
  }

  const lines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').filter(Boolean);
  const path = join(makeTempDir('obelisk-codex-fallback-projection-error-'), 'rollout.jsonl');
  writeFileSync(path, `${lines.slice(0, 64).join('\n')}\n`);
  const sourceUnit = { key: path, sessionId: '', meta: { source: 'codex', guardian: false } };
  const cursor = drain(parse(sourceUnit, null)).ret;
  appendFileSync(path, `${lines.slice(64).join('\n')}\n${JSON.stringify(badCall)}\n`);
  const metrics = createCodexParseMetrics();
  assert.throws(() => drain(parse(sourceUnit, cursor, metrics)), TypeError);
  assert.equal(metrics.plan, 'snapshot');
});

// Line 64 splits a real duplicate pair (an assistant message whose two
// representations land on opposite sides of the boundary), so the
// cross-boundary Bloom check must conservatively select the snapshot path —
// and still converge to the same projection.
test('real sanitized Codex split straddling a duplicate pair falls back to snapshot and converges', () => {
  const lines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').filter(Boolean);
  const fullPath = join(makeTempDir('obelisk-codex-real-straddle-full-'), 'rollout.jsonl');
  writeFileSync(fullPath, `${lines.join('\n')}\n`);
  const dbFull = freshDb();
  persist(dbFull, { key: fullPath, sessionId: '', meta: { source: 'codex', guardian: false } }, parse({ key: fullPath, sessionId: '', meta: { source: 'codex', guardian: false } }, null));

  const path = join(makeTempDir('obelisk-codex-real-straddle-split-'), 'rollout.jsonl');
  writeFileSync(path, `${lines.slice(0, 64).join('\n')}\n`);
  const dbSplit = freshDb();
  const prefixUnit = { key: path, sessionId: '', meta: { source: 'codex', guardian: false } };
  const cursor = persist(dbSplit, prefixUnit, parse(prefixUnit, null));
  const prefixBytes = statSync(path).size;
  appendFileSync(path, `${lines.slice(64).join('\n')}\n`);
  const metrics = createCodexParseMetrics();
  persist(dbSplit, { key: path, sessionId: '', meta: { source: 'codex', guardian: false } }, parse({ key: path, sessionId: '', meta: { source: 'codex', guardian: false } }, cursor, metrics));

  assert.equal(metrics.plan, 'snapshot', 'a straddled duplicate pair must fall back to the exact full replay');
  assert.equal(metrics.sourceBytesRead, statSync(path).size * 2 - prefixBytes,
    'a cross-boundary snapshot reads the suffix and one complete source pass');
  assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFull));
  dbFull.close();
  dbSplit.close();
});

test('Codex child rewritten as guardian retracts only its persisted contribution', () => {
  const root = makeTempDir('obelisk-codex-guardian-retract-');
  const path = join(root, 'sessions', '2026', '06', '15', 'child.jsonl');
  mkdirSync(join(root, 'sessions', '2026', '06', '15'), { recursive: true });
  const parentId = '019ed000-0000-7000-8000-000000000202';
  const childId = '019ed000-0000-7000-8000-000000000203';
  const parentSessionId = `codex:${parentId}`;
  const childMeta = {
    id: childId, cwd: '/tmp/codex-guardian-retract', timestamp: '2026-06-15T10:00:00Z',
    source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } },
  };
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: childMeta },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'child contribution' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'function_call', call_id: 'child-call', name: 'shell', arguments: '{}' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'function_call_output', call_id: 'child-call', output: 'child output' } },
  ]);
  const provider = createCodexProvider({ rootDir: root });
  const cursorByPath = new Map();
  const discover = () => provider.discover({ lastCursor: (key) => cursorByPath.get(key) ?? null });
  const db = freshDb();
  const parentUnit = { key: 'parent.jsonl', sessionId: parentSessionId, meta: { source: 'codex', guardian: false } };
  persist(db, parentUnit, (function* () {
    yield { kind: 'session', id: parentSessionId, title: 'parent', project: 'codex-guardian-retract', started_at: '2026-06-15T09:00:00Z', ended_at: '2026-06-15T09:00:00Z', git_branch: null, version: null, message_count: 1, countMode: 'total', jsonl_path: 'parent.jsonl', source: 'codex' };
    yield { kind: 'message', uuid: `codex:${parentId}:000001`, session_id: parentSessionId, type: 'user', parent_uuid: null, timestamp: '2026-06-15T09:00:00Z', role: 'user', text: 'parent contribution', content_type: 'text', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/tmp/codex-guardian-retract', skill: null, source: 'codex' };
    yield { kind: 'message', uuid: `codex:${parentId}:000002`, session_id: parentSessionId, type: 'assistant', parent_uuid: `codex:${parentId}:000001`, timestamp: '2026-06-15T09:00:01Z', role: 'assistant', text: null, content_type: 'tool_use', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/tmp/codex-guardian-retract', skill: null, source: 'codex' };
    yield { kind: 'tool_call', id: `codex:${parentId}:parent-call`, message_uuid: `codex:${parentId}:000002`, session_id: parentSessionId, name: 'shell', presentation: 'default', input_json: '{}', file_path: null };
    yield { kind: 'tool_result', tool_use_id: `codex:${parentId}:parent-call`, message_uuid: `codex:${parentId}:000002`, session_id: parentSessionId, content: 'parent output', file_path: null, is_error: 0 };
  })());

  const [childUnit] = discover();
  assert.equal(childUnit.meta.guardian, false);
  cursorByPath.set(path, persist(db, childUnit, provider.parse(childUnit, null)));
  const childStat = statSync(path);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE agent_id=?').get(`codex:${childId}`).count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents WHERE agent_id=?').get(`codex:${childId}`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE id=?').get(`codex:${childId}:child-call`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_results WHERE tool_use_id=?').get(`codex:${childId}:child-call`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE id=?').get(`codex:${parentId}:parent-call`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_results WHERE tool_use_id=?').get(`codex:${parentId}:parent-call`).count, 1);

  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: { ...childMeta, source: { subagent: { other: 'guardian' } }, padding: 'x'.repeat(10_000) } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'must retract' } },
  ]);
  const guardianStat = statSync(path);
  assert.equal(guardianStat.ino, childStat.ino, 'rewrite retains source identity and would have qualified for the offset path');
  assert.ok(guardianStat.size > childStat.size, 'rewrite grows the source and would have looked like an append');
  const [guardianUnit] = discover();
  assert.equal(guardianUnit.meta.guardian, true);
  const metrics = createCodexParseMetrics();
  cursorByPath.set(path, persist(db, guardianUnit, provider.parse(guardianUnit, cursorByPath.get(path), metrics)));
  assert.equal(metrics.plan, 'snapshot', 'guardian invalidation must bypass cooperative and verified append');

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE agent_id=?').get(`codex:${childId}`).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents WHERE agent_id=?').get(`codex:${childId}`).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE id=?').get(`codex:${childId}:child-call`).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_results WHERE tool_use_id=?').get(`codex:${childId}:child-call`).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_calls WHERE id=?').get(`codex:${parentId}:parent-call`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tool_results WHERE tool_use_id=?').get(`codex:${parentId}:parent-call`).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id=? AND agent_id IS NULL').get(parentSessionId).count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE id=?').get(parentSessionId).count, 1);
  db.close();
});

test('Codex prefix snapshot plus identity-gated append converges SQLite projection', () => {
  const finalPath = join(makeTempDir('obelisk-codex-final-'), 'rollout.jsonl');
  writeJsonl(finalPath, [...prefixLines(), ...suffixLines()]);
  const dbFinal = freshDb();
  persist(dbFinal, unit(finalPath), parse(unit(finalPath), null));

  const path = join(makeTempDir('obelisk-codex-split-'), 'rollout.jsonl');
  writeJsonl(path, prefixLines());
  const dbSplit = freshDb();
  const firstUnit = unit(path);
  const cursor = persist(dbSplit, firstUnit, parse(firstUnit, null));
  const suffixBytes = Buffer.byteLength(`${suffixLines().map(line => JSON.stringify(line)).join('\n')}\n`);
  appendFileSync(path, `${suffixLines().map(line => JSON.stringify(line)).join('\n')}\n`);

  const metrics = createCodexParseMetrics();
  persist(dbSplit, unit(path), parse(unit(path), cursor, metrics));
  assertNormalAppendReads(metrics, statSync(path, { bigint: true }), suffixBytes);
  assertNormalAppendReads(
    { plan: 'cooperative-append', suffixBytesRead: suffixBytes * 2, sourceBytesRead: suffixBytes * 2 },
    { dev: 1_888_613_853n, ino: 9_288_674_232_857_836n, size: BigInt(statSync(path).size) },
    suffixBytes,
  );
  assert.equal(metrics.jsonLinesParsed, suffixLines().length * 2, 'only suffix records are parsed in pre-scan and emit');
  assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFinal));

  dbFinal.close();
  dbSplit.close();
});

test('Codex prefix plus append across a mid-file torn line converges and round-trips canonically', () => {
  const torn = '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,';
  const finalPath = join(makeTempDir('obelisk-codex-torn-final-'), 'rollout.jsonl');
  writeFileSync(finalPath, [
    ...prefixLines().map(line => JSON.stringify(line)),
    torn,
    ...suffixLines().map(line => JSON.stringify(line)),
    '',
  ].join('\n'));
  const finalUnit = unit(finalPath);
  const direct = assembleSessionDetail(drain(parse(finalUnit, null)).values);
  const dbFinal = freshDb();
  persist(dbFinal, finalUnit, parse(finalUnit, null));
  assert.deepEqual(assembleSessionDetail(detailRows(dbFinal)), direct, 'direct assembly equals SQLite round-trip with a mid-file torn line');

  const splitPath = join(makeTempDir('obelisk-codex-torn-split-'), 'rollout.jsonl');
  writeJsonl(splitPath, prefixLines());
  const dbSplit = freshDb();
  const cursor = persist(dbSplit, unit(splitPath), parse(unit(splitPath), null));
  const appended = `${[torn, ...suffixLines().map(line => JSON.stringify(line))].join('\n')}\n`;
  appendFileSync(splitPath, appended);

  const metrics = createCodexParseMetrics();
  persist(dbSplit, unit(splitPath), parse(unit(splitPath), cursor, metrics));
  const splitStat = statSync(splitPath, { bigint: true });
  const expectedPlan = splitStat.dev > 0n && splitStat.ino > 0n ? 'cooperative-append' : 'verified-append';
  assertNormalAppendReads(metrics, statSync(splitPath), Buffer.byteLength(appended), expectedPlan);
  assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFinal));

  dbFinal.close();
  dbSplit.close();
});

test('Codex cross-boundary snapshot fallback succeeds when the prefix contains a historic torn line', () => {
  const torn = '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,';
  const prefix = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META }),
    torn,
    JSON.stringify({
      type: 'response_item', timestamp: '2026-06-15T10:00:01Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'boundary answer' }] },
    }),
  ];
  const suffix = [
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-15T10:00:02Z',
      payload: { type: 'agent_message', message: 'boundary answer' },
    }),
    JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-15T10:00:03Z',
      payload: { type: 'user_message', message: 'after fallback' },
    }),
  ];

  const finalPath = join(makeTempDir('obelisk-codex-torn-fb-final-'), 'rollout.jsonl');
  writeFileSync(finalPath, `${[...prefix, ...suffix].join('\n')}\n`);
  const dbFinal = freshDb();
  persist(dbFinal, unit(finalPath), parse(unit(finalPath), null));

  const splitPath = join(makeTempDir('obelisk-codex-torn-fb-split-'), 'rollout.jsonl');
  writeFileSync(splitPath, `${prefix.join('\n')}\n`);
  const dbSplit = freshDb();
  const cursor = persist(dbSplit, unit(splitPath), parse(unit(splitPath), null));
  appendFileSync(splitPath, `${suffix.join('\n')}\n`);

  const metrics = createCodexParseMetrics();
  persist(dbSplit, unit(splitPath), parse(unit(splitPath), cursor, metrics));
  assert.equal(metrics.plan, 'snapshot', 'cross-boundary duplicate forces full replay across the historic torn line');
  assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFinal));

  dbFinal.close();
  dbSplit.close();
});

// A zero identity still verifies the prefix. Exact identities above Number's
// precision, including the uint64 high bit, can use cooperative append.
for (const [identityName, inode, expectedPlan] of [
  ['zero', 0n, 'verified-append'],
  ['large inode', 9_007_199_254_740_993n, 'cooperative-append'],
  ['high-bit inode', 0x8000_0000_0000_0001n, 'cooperative-append'],
]) {
  test(`Codex append with ${identityName} identity converges`, async t => {
    const exactStat = (...args) => {
      const result = statSync(...args);
      return Object.assign(result, {
        dev: args[1]?.bigint ? 1n : 1,
        ino: args[1]?.bigint ? inode : Number(inode),
      });
    };
    const fsMock = t.mock.module('node:fs', {
      namedExports: { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync: exactStat },
    });
    t.after(() => fsMock.restore());
    const { parse: parseWithoutIdentity } = await import(`../packages/core/src/providers/codex.ts?${identityName}-identity`);
    const finalPath = join(makeTempDir('obelisk-codex-identity-final-'), 'rollout.jsonl');
    copyFileSync(REAL_FIXTURE, finalPath);
    const dbFinal = freshDb();
    t.after(() => dbFinal.close());
    const finalUnit = { key: finalPath, sessionId: '', meta: { source: 'codex', guardian: false } };
    persist(dbFinal, finalUnit, parse(finalUnit, null));

    const path = join(makeTempDir('obelisk-codex-identity-split-'), 'rollout.jsonl');
    copyFileSync(REAL_PREFIX_FIXTURE, path);
    const dbSplit = freshDb();
    t.after(() => dbSplit.close());
    const sourceUnit = { key: path, sessionId: '', meta: { source: 'codex', guardian: false } };
    const cursor = persist(dbSplit, sourceUnit, parseWithoutIdentity(sourceUnit, null));
    const cursorState = JSON.parse(Buffer.from(cursor.split(':', 6)[5], 'base64url').toString('utf8'));
    assert.equal(cursorState.sourceInode, String(inode), 'checkpoint retains the exact BigInt inode');
    const lines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
    const suffix = `${lines.join('\n')}\n`;
    appendFileSync(path, suffix);
    const metrics = createCodexParseMetrics();
    persist(dbSplit, sourceUnit, parseWithoutIdentity(sourceUnit, cursor, metrics));
    assertNormalAppendReads(metrics, statSync(path), Buffer.byteLength(suffix), expectedPlan);
    assert.equal(metrics.jsonLinesParsed, lines.length * 2, 'append parses only the suffix records');
    assert.deepEqual(dumpDb(dbSplit), dumpDb(dbFinal));
  });
}

test('Codex copied rollout with Windows CopyFileExW birthtime newer than preserved ctime backfills, appends, and rejects inode reuse', async t => {
  const birthByPath = new Map();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync,
      existsSync,
      lstatSync,
      openSync,
      readdirSync,
      readSync,
      copyFileSync: (src, dst, ...rest) => {
        copyFileSync(src, dst, ...rest);
        const exact = statSync(dst, { bigint: true });
        birthByPath.set(dst, exact.ctimeNs + 60_000_000_000n);
      },
      statSync: (target, options) => {
        const result = statSync(target, options);
        const customBirthNs = birthByPath.get(target);
        if (customBirthNs === undefined) return result;
        if (options?.bigint) {
          return Object.assign(result, {
            birthtimeNs: customBirthNs,
            birthtimeMs: Number(customBirthNs / 1_000_000_000n) * 1000 + Number(customBirthNs % 1_000_000_000n) / 1_000_000,
          });
        }
        const birthMs = Number(customBirthNs / 1_000_000_000n) * 1000 + Number(customBirthNs % 1_000_000_000n) / 1_000_000;
        return Object.assign(result, { birthtimeMs: birthMs, birthtime: new Date(birthMs) });
      },
    },
  });
  t.after(() => fsMock.restore());
  const {
    createCodexParseMetrics: createMockMetrics,
    createCodexProvider: createMockProvider,
    parse: parseMock,
  } = await import('../packages/core/src/providers/codex.ts?win32-copyfile-birthtime');

  const root = makeTempDir('obelisk-codex-win32-copyfile-');
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir);
  const path = join(sessionsDir, 'rollout.jsonl');
  copyFileSync(REAL_PREFIX_FIXTURE, path);
  const copiedBirthNs = statSync(path, { bigint: true }).ctimeNs + 60_000_000_000n;
  birthByPath.set(path, copiedBirthNs);

  const rawId = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]).payload.id;
  const sessionId = `codex:${rawId}`;
  const provider = createMockProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const db = freshDb();
  t.after(() => db.close());

  const initialUnit = { key: path, sessionId, meta: { indexedTitle: 'Before', indexedUpdatedAt: 'p-9991' } };
  const initialCursor = persist(db, initialUnit, parseMock(initialUnit, null));
  const decodedState = JSON.parse(Buffer.from(initialCursor.split(':', 6)[5], 'base64url').toString('utf8'));
  assert.equal(decodedState.sourceBirthtimeNs, String(copiedBirthNs));

  db.prepare('INSERT INTO index_state (jsonl_path,mtime,lines_processed) VALUES (?,0,0)')
    .run('__codex_canonical_transcript_v3__');
  writeFileSync(join(root, 'session_index.jsonl'), `${JSON.stringify({
    id: rawId, thread_name: 'After', updated_at: 'p-9992',
  })}\n`);

  const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
  assert.equal(plan.items.length, 1, 'unchanged copied rollout with birthtime > ctime is recognized during marker backfill');

  // Legacy cursor without sourceBirthtimeNs also recognizes an unchanged copied rollout.
  delete decodedState.sourceBirthtimeNs;
  const legacyParts = initialCursor.split(':', 6);
  const legacyCursor = `${legacyParts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(decodedState)).toString('base64url')}`;
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(legacyCursor, path);
  const legacyPlan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
  assert.equal(legacyPlan.items.length, 1, 'legacy cursor without sourceBirthtimeNs still matches unchanged copied rollout');

  // Restore full cursor, finish migration, then append lines (ctime advances while birthtime stays > initial ctime).
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(initialCursor, path);
  db.exec('BEGIN');
  assert.equal(indexProviderPlanStrict({ db, plan: createProviderIndexPlan(db, registry, { readMode: 'strict' }) }).complete, true);
  db.exec('COMMIT');

  const migratedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor;
  const restLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(path, `${restLines.join('\n')}\n`);
  const appendMetrics = createMockMetrics();
  const afterAppendCursor = persist(db, { key: path, sessionId, meta: { indexedTitle: 'After', indexedUpdatedAt: 'p-9992' } }, parseMock({ key: path, sessionId, meta: { indexedTitle: 'After', indexedUpdatedAt: 'p-9992' } }, migratedCursor, appendMetrics));
  assert.equal(appendMetrics.plan, 'cooperative-append');

  // Reused inode with a newer creation time must not take noop or cooperative-append.
  birthByPath.set(path, copiedBirthNs + 5_000_000_000n);
  const reusedMetrics = createMockMetrics();
  persist(db, { key: path, sessionId, meta: { indexedTitle: 'After', indexedUpdatedAt: 'p-9992' } }, parseMock({ key: path, sessionId, meta: { indexedTitle: 'After', indexedUpdatedAt: 'p-9992' } }, afterAppendCursor, reusedMetrics));
  assert.equal(reusedMetrics.plan, 'snapshot', 'inode reuse with different birthtime forces a full snapshot');
});

test('legacy cursor without sourceBirthtimeNs or store tag converges after append on CopyFileExW rollout', async t => {
  const birthByPath = new Map();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync,
      existsSync,
      lstatSync,
      openSync,
      readdirSync,
      readSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        const customBirthNs = birthByPath.get(target);
        if (customBirthNs === undefined) return result;
        const birthMs = Number(customBirthNs / 1_000_000_000n) * 1000 + Number(customBirthNs % 1_000_000_000n) / 1_000_000;
        if (options?.bigint) {
          return Object.assign(result, { birthtimeNs: customBirthNs, birthtimeMs: birthMs });
        }
        return Object.assign(result, { birthtimeMs: birthMs, birthtime: new Date(birthMs) });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: createMockProvider, parse: parseMock } = await import('../packages/core/src/providers/codex.ts?win32-legacy-append-converge');

  const home = makeTempDir('obelisk-codex-win32-legacy-append-');
  const root = join(home, '.codex');
  const sessionsDir = join(root, 'sessions', '2026', '06', '15');
  mkdirSync(sessionsDir, { recursive: true });
  const path = join(sessionsDir, 'rollout.jsonl');
  copyFileSync(REAL_PREFIX_FIXTURE, path);
  birthByPath.set(path, statSync(path, { bigint: true }).ctimeNs + 60_000_000_000n);

  const rawId = JSON.parse(readFileSync(path, 'utf8').split('\n')[0]).payload.id;
  const sessionId = `codex:${rawId}`;
  const db = freshDb();
  t.after(() => db.close());

  const initialCursor = persist(db, { key: path, sessionId }, parseMock({ key: path, sessionId }, null));
  const parts = initialCursor.split(':', 6);
  const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  delete state.sourceBirthtimeNs;
  const legacyNoStoreCursor = `${parts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(state)).toString('base64url')}`;
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(legacyNoStoreCursor, path);

  const restLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(path, `${restLines.join('\n')}\n`);

  const provider = createMockProvider({ roots: [root], homeDir: home });
  const plan = createProviderIndexPlan(db, createProviderRegistry([provider]));
  assert.equal(plan.incompleteProviders.has('codex'), false);
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  assert.deepEqual(db.prepare('SELECT id FROM sessions').all().map(row => row.id), [`codex:${rawId}`]);
});

test('Codex direct parse() falls back to snapshot when dev differs without discovery proof and settles dev on verified-append', () => {
  const path = join(makeTempDir('obelisk-codex-parse-dev-guard-'), 'rollout.jsonl');
  writeJsonl(path, prefixLines());
  const db = freshDb();
  const initialCursor = persist(db, unit(path), parse(unit(path), null));
  const parts = initialCursor.split(':');
  const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  const liveDev = state.dev;
  state.dev = String(BigInt(liveDev) + 2n);
  const shiftedCursor = `${parts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(state)).toString('base64url')}`;

  appendFileSync(path, `${JSON.stringify(suffixLines()[0])}\n`);
  const unverifiedMetrics = createCodexParseMetrics();
  const unverifiedRes = drain(parse(unit(path), shiftedCursor, unverifiedMetrics));
  assert.equal(unverifiedMetrics.plan, 'snapshot', 'unproven dev mismatch in direct parse() must fall back to snapshot');
  assert.equal(JSON.parse(Buffer.from(unverifiedRes.ret.split(':')[5], 'base64url').toString('utf8')).dev, liveDev);

  // Reset cursor and exercise discovery-verified dev shift with unchanged size (stat heal).
  const dbVerified = freshDb();
  const path2 = join(makeTempDir('obelisk-codex-parse-dev-heal-'), 'rollout.jsonl');
  writeJsonl(path2, prefixLines());
  const cursor2 = persist(dbVerified, unit(path2), parse(unit(path2), null));
  const parts2 = cursor2.split(':');
  const state2 = JSON.parse(Buffer.from(parts2[5], 'base64url').toString('utf8'));
  const liveDev2 = state2.dev;
  state2.dev = String(BigInt(liveDev2) + 2n);
  const shiftedCursor2 = `${parts2.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(state2)).toString('base64url')}`;

  const verifiedUnit = {
    ...unit(path2),
    meta: { ...unit(path2).meta, verifiedDeviceShift: true },
  };
  const verifiedMetrics = createCodexParseMetrics();
  const verifiedRes = drain(parse(verifiedUnit, shiftedCursor2, verifiedMetrics));
  assert.equal(verifiedMetrics.plan, 'verified-append');
  assert.deepEqual(verifiedRes.values, []);
  const settledState = JSON.parse(Buffer.from(verifiedRes.ret.split(':')[5], 'base64url').toString('utf8'));
  assert.equal(settledState.dev, liveDev2, 'verified-append stat heal updates inner dev leg');
  assert.equal(settledState.completeLineOffset, Number(parts2[2]));
  db.close();
  dbVerified.close();
});

test('Codex direct parse() and discovery reject trailing non-base64url characters in state and store suffix', () => {
  const path = join(makeTempDir('obelisk-codex-strict-b64url-'), '.codex', 'sessions', '2026', '06', '15', 'rollout.jsonl');
  mkdirSync(join(path, '..'), { recursive: true });
  writeJsonl(path, prefixLines());
  const db = freshDb();
  const initialCursor = persist(db, unit(path), parse(unit(path), null));
  const parts = initialCursor.split(':');
  const corruptStateCursor = `${parts.slice(0, 5).join(':')}:${parts[5]}!`;

  appendFileSync(path, `${JSON.stringify(suffixLines()[0])}\n`);
  const metrics = createCodexParseMetrics();
  const res = drain(parse(unit(path), corruptStateCursor, metrics));
  assert.equal(metrics.plan, 'snapshot', 'corrupt base64url in parts[5] must not decode as cooperative/verified append');
  assert.equal(Number(res.ret.split(':')[1]), prefixLines().length + 1);

  const corruptStoreCursor = `${initialCursor}:codex-store-v1:eyJpZGVudGl0eSI6IjE6MToxIiwiYWxpYXNlcyI6W119!`;
  assert.throws(
    () => drain(parse(unit(path), corruptStoreCursor)),
    error => error.name === 'RetryableSourceReadError',
  );
  db.close();
});

test('Codex direct parse() and discovery reject invalid JSON field types, numeric domains, and malformed blooms in state and store suffix', () => {
  const path = join(makeTempDir('obelisk-codex-json-domain-'), '.codex', 'sessions', '2026', '06', '15', 'rollout.jsonl');
  mkdirSync(join(path, '..'), { recursive: true });
  writeJsonl(path, prefixLines());
  const db = freshDb();
  const initialCursor = persist(db, unit(path), parse(unit(path), null));
  const parts = initialCursor.split(':');
  const baseState = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  const encodeState = obj => `${parts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(obj)).toString('base64url')}`;

  appendFileSync(path, `${JSON.stringify(suffixLines()[0])}\n`);

  const invalidStateCursors = [
    encodeState({ ...baseState, dev: -1 }),
    encodeState({ ...baseState, dev: 1.5 }),
    encodeState({ ...baseState, sourceInode: -1 }),
    encodeState({ ...baseState, sourceSize: -5 }),
    encodeState({ ...baseState, completeLineOffset: 1.5 }),
    encodeState({ ...baseState, sourceBirthtimeNs: '-1' }),
    encodeState({ ...baseState, terminated: 'true' }),
    encodeState({ ...baseState, eventMessageBloom: Buffer.alloc(16).toString('base64url') }),
    encodeState({ ...baseState, responseMessageBloom: null }),
  ];

  for (const badStateCursor of invalidStateCursors) {
    const metrics = createCodexParseMetrics();
    const res = drain(parse(unit(path), badStateCursor, metrics));
    assert.equal(metrics.plan, 'snapshot', 'invalid JSON field types/blooms in parts[5] must fall back to snapshot');
    assert.equal(Number(res.ret.split(':')[1]), prefixLines().length + 1);
  }

  for (const badStoreObj of [
    { identity: '-1:2:3', aliases: [], defaultOwner: true },
    { identity: '1:2:3', aliases: [123], defaultOwner: true },
    { identity: '1:2:3', aliases: [], defaultOwner: 'true' },
    { identity: '1:2:3', aliases: [], defaultOwner: true, birthtimeNs: -5 },
  ]) {
    const badStoreCursor = `${initialCursor}:codex-store-v1:${Buffer.from(JSON.stringify(badStoreObj)).toString('base64url')}`;
    assert.throws(
      () => drain(parse(unit(path), badStoreCursor)),
      error => error.name === 'RetryableSourceReadError',
    );
  }
  db.close();
});

test('Codex streaming emit throws RetryableSourceReadError on late-mutation and rolls back prior DB rows and cursor', () => {
  const dir = makeTempDir('obelisk-codex-late-mutation-');
  const rolloutDir = join(dir, 'sessions', '2026', '06', '15');
  mkdirSync(rolloutDir, { recursive: true });
  const path = join(rolloutDir, 'rollout.jsonl');
  writeJsonl(path, prefixLines());

  const db = freshDb();
  const baseProvider = createCodexProvider({ rootDir: dir });
  const runTxn = (_label, work) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  // Initial index establishes persisted rows and cursor.
  const initialRegistry = createProviderRegistry([baseProvider]);
  const initialPlan = createProviderIndexPlan(db, initialRegistry, { readMode: 'strict' });
  assert.equal(indexProviderPlanStrict({ db, plan: initialPlan, runTransaction: runTxn }).complete, true);
  const savedRows = detailRows(db);
  const savedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(path).cursor;

  // Append >250 records so persist() flushes a batch to SQLite mid-stream before the mutation.
  const batchAppends = Array.from({ length: 350 }, (_, index) => ({
    type: 'event_msg', timestamp: '2026-06-15T10:00:10Z', payload: { type: 'user_message', message: `batch-msg-${index}` },
  }));
  appendFileSync(path, `${batchAppends.map(l => JSON.stringify(l)).join('\n')}\n`);

  let observedFlushedRowInTxn = false;
  let mutatedDuringEmit = false;
  let seenMessages = 0;
  const mutatingProvider = {
    ...baseProvider,
    *parse(unitArg, cursorArg) {
      const gen = baseProvider.parse(unitArg, cursorArg);
      let step = gen.next();
      while (!step.done) {
        if (step.value.kind === 'message') {
          seenMessages++;
          if (seenMessages === 300 && !mutatedDuringEmit) {
            const countInTxn = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(SESSION_ID).n;
            observedFlushedRowInTxn = countInTxn > savedRows.messages.length;
            mutatedDuringEmit = true;
            appendFileSync(path, `${JSON.stringify({
              type: 'event_msg', timestamp: '2026-06-15T10:00:20Z', payload: { type: 'agent_message', message: 'late concurrent write' },
            })}\n`);
          }
        }
        yield step.value;
        step = gen.next();
      }
      return step.value;
    },
  };

  const retryPlan = createProviderIndexPlan(db, createProviderRegistry([mutatingProvider]), { readMode: 'strict' });
  const retryResult = indexProviderPlan({
    db,
    plan: retryPlan,
    runTransaction: runTxn,
    onError: () => 'stop',
  });
  assert.equal(retryResult.complete, false);
  assert.equal(retryResult.stopped?.error?.name, 'RetryableSourceReadError');
  assert.equal(observedFlushedRowInTxn, true, 'persist() must have flushed a 250-record batch to SQLite before late mutation');
  assert.equal(mutatedDuringEmit, true);
  assert.deepEqual(detailRows(db), savedRows, 'transaction rollback must preserve prior DB rows');
  assert.equal(
    db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(path).cursor,
    savedCursor,
    'transaction rollback must preserve prior cursor',
  );

  // Subsequent clean run converges to all appended messages.
  const recoverPlan = createProviderIndexPlan(db, initialRegistry, { readMode: 'strict' });
  assert.equal(indexProviderPlan({ db, plan: recoverPlan, runTransaction: runTxn }).complete, true);
  assert.equal(detailRows(db).messages.some(m => m.text === 'late concurrent write'), true);
  db.close();
});

test('Codex verified-prefix rewrite fallback exits fingerprinting early and avoids 3x source reads', () => {
  const path = join(makeTempDir('obelisk-codex-verified-rewrite-'), 'rollout.jsonl');
  const padding = 'p'.repeat(3 * 1024 * 1024);
  const lines = [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'original prompt' } },
    ...Array.from({ length: 3 }, (_, index) => ({
      type: 'turn_context', timestamp: '2026-06-15T10:00:02Z', payload: { index, padding },
    })),
    { type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'agent_message', message: 'original answer' } },
  ];
  writeJsonl(path, lines);

  const db = freshDb();
  const initialCursor = persist(db, unit(path), parse(unit(path), null));
  const initialSize = statSync(path).size;
  assert.ok(initialSize > 8 * 1024 * 1024, 'fixture must span multiple 8 MiB fingerprint chunks');

  // Rewrite chunk 0 so verified-prefix fails on the first 8 MiB chunk.
  const rewrittenLines = [...lines];
  rewrittenLines[1] = { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'rewritten prompt' } };
  writeJsonl(path, rewrittenLines);
  const rewrittenSize = statSync(path).size;

  const metrics = createCodexParseMetrics();
  const strictUnit = { key: path, sessionId: '', meta: { readMode: 'strict' } };
  const res = drain(parse(strictUnit, initialCursor, metrics));

  assert.equal(metrics.plan, 'snapshot');
  assert.ok(
    metrics.sourceBytesRead <= rewrittenSize + 8 * 1024 * 1024,
    `expected early-exit 8 MiB fingerprint + single staged scan (<= ${rewrittenSize + 8 * 1024 * 1024}), got ${metrics.sourceBytesRead}`,
  );
  assert.ok(
    metrics.sourceBytesRead < rewrittenSize * 2,
    `expected sourceBytesRead (${metrics.sourceBytesRead}) well below 2x/3x (${rewrittenSize * 2})`,
  );
  const nextState = JSON.parse(Buffer.from(res.ret.split(':')[5], 'base64url').toString('utf8'));
  assert.equal(nextState.verifiedPrefix, true, 'fallback snapshot must re-establish verifiedPrefix');
  assert.equal(res.values.find(r => r.kind === 'message' && r.role === 'user')?.text, 'rewritten prompt');
  db.close();
});

test('Codex >24 MiB overflow streaming emit converges with raw() and incremental append', () => {
  const dir = makeTempDir('obelisk-codex-overflow-stream-');
  const rolloutDir = join(dir, 'sessions', '2026', '06', '15');
  mkdirSync(rolloutDir, { recursive: true });
  const path = join(rolloutDir, 'rollout.jsonl');
  const padLine = { type: 'turn_context', payload: {}, padding: 'x'.repeat(13 * 1024 * 1024) };
  const lines = [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'before overflow' } },
    padLine,
    padLine,
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'after overflow' } },
  ];
  writeJsonl(path, lines);
  const size = statSync(path).size;
  assert.ok(size > 24 * 1024 * 1024, 'fixture must exceed 24 MiB staging budget');

  const db = freshDb();
  const metrics = createCodexParseMetrics();
  const cursor = persist(db, unit(path), parse(unit(path), null, metrics));
  assert.equal(metrics.plan, 'snapshot');
  assert.equal(metrics.sourceBytesRead, size * 2);

  // ADR-0007 canonical round-trip check.
  const direct = assembleSessionDetail(parse(unit(path), null));
  const persisted = {
    session: db.prepare('SELECT id, title, project, started_at, ended_at, git_branch, version, message_count, jsonl_path, source FROM sessions WHERE id=?').get(SESSION_ID),
    messages: db.prepare('SELECT uuid, type, timestamp, text, content_type, is_meta, session_id, cwd, turn_duration_ms FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(SESSION_ID),
  };
  assert.equal(persisted.session.message_count, direct.session.message_count);
  assert.deepEqual(persisted.messages.map(m => ({ uuid: m.uuid, text: m.text })), direct.messages.map(m => ({ uuid: m.uuid, text: m.text })));

  // raw() line lookup after overflow padding must resolve exact JSONL line 5.
  const provider = createCodexProvider({ rootDir: dir });
  const afterOverflowMsg = persisted.messages.find(m => m.text === 'after overflow');
  const rawResult = provider.raw({
    source: 'codex', messageUuid: afterOverflowMsg.uuid, agentId: null, session: persisted.session, cursor,
  });
  assert.equal(JSON.parse(rawResult.text).payload.message, 'after overflow');

  // Subsequent incremental append converges with a fresh snapshot.
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'user_message', message: 'appended after overflow' },
  })}\n`);
  const nextCursor = persist(db, unit(path), parse(unit(path), cursor));
  assert.equal(Number(nextCursor.split(':')[1]), 6);
  const dbFresh = freshDb();
  persist(dbFresh, unit(path), parse(unit(path), null));
  assert.deepEqual(detailRows(db), detailRows(dbFresh));
  db.close();
  dbFresh.close();
});

test('Codex streaming emit preserves [A, tool, thinking] rowid order and persists token_count across 250-record batch flushes', () => {
  const path = join(makeTempDir('obelisk-codex-token-batch-'), 'rollout.jsonl');
  const lines = [
    { type: 'session_meta', payload: META },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'assistant-A' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call_order', name: 'shell', arguments: '{}' } },
    { type: 'event_msg', payload: { type: 'agent_reasoning', text: 'thinking-after-tool' } },
    ...Array.from({ length: 261 }, (_, index) => ({
      type: 'event_msg', payload: { type: 'user_message', message: `filler-${index}` },
    })),
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 42, output_tokens: 7 } } } },
  ];
  writeJsonl(path, lines);

  const db = freshDb();
  persist(db, unit(path), parse(unit(path), null));

  const assistant = db.prepare("SELECT uuid, input_tokens, output_tokens FROM messages WHERE text = 'assistant-A'").get();
  assert.equal(assistant.input_tokens, 42);
  assert.equal(assistant.output_tokens, 7);

  const firstThree = db.prepare('SELECT content_type, text FROM messages WHERE session_id = ? ORDER BY rowid LIMIT 3').all(SESSION_ID);
  assert.deepEqual(
    firstThree.map(row => ({ content_type: row.content_type, text: row.text })),
    [
      { content_type: 'text', text: 'assistant-A' },
      { content_type: 'tool_use', text: null },
      { content_type: 'thinking', text: 'thinking-after-tool' },
    ],
  );
  db.close();
});

test('persist() closes streaming rollout FD via iterator.return() when SQLite write aborts', () => {
  const path = join(makeTempDir('obelisk-codex-fd-leak-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'seed' } },
  ]);

  const db = freshDb();
  const cursor = persist(db, unit(path), parse(unit(path), null));

  const padLine = { type: 'turn_context', payload: {}, padding: 'x'.repeat(100 * 1024) };
  const appended = [
    ...Array.from({ length: 300 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'user_message', message: `abort-${index}` },
    })),
    padLine,
  ];
  appendFileSync(path, `${appended.map(l => JSON.stringify(l)).join('\n')}\n`);
  db.exec(`
    CREATE TRIGGER abort_mid_batch BEFORE INSERT ON messages
    WHEN NEW.text = 'abort-200'
    BEGIN
      SELECT RAISE(ABORT, 'injected sqlite abort');
    END;
  `);

  const fdDir = existsSync('/proc/self/fd')
    ? '/proc/self/fd'
    : (existsSync('/dev/fd') ? '/dev/fd' : null);
  const baselineFds = fdDir !== null ? readdirSync(fdDir).length : null;
  let activeStreams = 0;
  function* trackedParse(unitArg, cursorArg) {
    activeStreams++;
    try {
      return yield* parse(unitArg, cursorArg);
    } finally {
      activeStreams--;
    }
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    assert.throws(
      () => persist(db, unit(path), trackedParse(unit(path), cursor)),
      /injected sqlite abort/,
    );
    assert.equal(activeStreams, 0, `attempt ${attempt} must unwind streaming iterator via finally`);
  }
  if (fdDir !== null && baselineFds !== null) {
    const afterFds = readdirSync(fdDir).length;
    assert.equal(afterFds <= baselineFds + 1, true, `expected no FD leak across failed persist() calls (before=${baselineFds}, after=${afterFds})`);
  }
  db.close();
});

test('Codex strict append cross-boundary duplicate fallback retains verifiedPrefix=true for next verified-append', () => {
  const path = join(makeTempDir('obelisk-codex-strict-xbound-vp-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'initial prompt' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'cross-boundary duplicate' } },
  ]);

  const db = freshDb();
  const strictUnit = { key: path, sessionId: '', meta: { readMode: 'strict' } };
  const c1 = persist(db, strictUnit, parse(strictUnit, null));

  // Append a matching response_item under strict mode -> cross-boundary duplicate triggers snapshot fallback.
  appendFileSync(path, `${JSON.stringify({
    type: 'response_item', timestamp: '2026-06-15T10:00:01Z',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'cross-boundary duplicate' }] },
  })}\n`);
  const m2 = createCodexParseMetrics();
  const c2 = persist(db, strictUnit, parse(strictUnit, c1, m2));
  assert.equal(m2.plan, 'snapshot');
  assert.equal(JSON.parse(Buffer.from(c2.split(':')[5], 'base64url').toString('utf8')).verifiedPrefix, true);

  // Next strict append must select verified-append rather than falling back to snapshot again.
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'user_message', message: 'after xbound' },
  })}\n`);
  const m3 = createCodexParseMetrics();
  persist(db, strictUnit, parse(strictUnit, c2, m3));
  assert.equal(m3.plan, 'verified-append');
  db.close();
});

test('Codex overflow replay wraps ENOENT during streaming readLinesIter open as RetryableSourceReadError', () => {
  const path = join(makeTempDir('obelisk-codex-overflow-enoent-'), 'rollout.jsonl');
  const padLine = { type: 'turn_context', payload: {}, padding: 'x'.repeat(13 * 1024 * 1024) };
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'dup-before-overflow' } },
    padLine,
    padLine,
  ]);

  const first = drain(parse(unit(path), null));
  // Append a cross-boundary duplicate so the overflow replay emits delete-session before opening readLinesIter.
  appendFileSync(path, `${JSON.stringify({
    type: 'response_item', timestamp: '2026-06-15T10:00:01Z',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'dup-before-overflow' }] },
  })}\n`);
  const gen = parse(unit(path), first.ret);
  const firstRecord = gen.next();
  assert.equal(firstRecord.done, false);
  assert.equal(firstRecord.value.kind, 'delete-session');

  unlinkSync(path);
  assert.throws(
    () => {
      let step = gen.next();
      while (!step.done) step = gen.next();
    },
    error => error.name === 'RetryableSourceReadError',
  );
});

test('Codex snapshot preserves durationMs across multi-token_count and causes zero message UPDATEs on identical replay', () => {
  const path = join(makeTempDir('obelisk-codex-snapshot-zero-update-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'assistant-A' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'task_complete', duration_ms: 1500 } },
    ...Array.from({ length: 261 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'user_message', message: `user-${index}` },
    })),
    { type: 'event_msg', timestamp: '2026-06-15T10:00:04Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 42, output_tokens: 43 } } } },
  ]);

  const direct = assembleSessionDetail(parse(unit(path), null));
  const directA = direct.messages.find(m => m.text === 'assistant-A');
  assert.equal(directA.turn_duration_ms, 1500);

  const db = freshDb();
  db.exec(`
    CREATE TABLE update_log (n INTEGER);
    INSERT INTO update_log VALUES (0);
    CREATE TRIGGER count_msg_updates AFTER UPDATE ON messages BEGIN
      UPDATE update_log SET n = n + 1;
    END;
  `);

  persist(db, unit(path), parse(unit(path), null));
  const persistedA = db.prepare("SELECT input_tokens, output_tokens, turn_duration_ms FROM messages WHERE text = 'assistant-A'").get();
  assert.deepEqual({ ...persistedA }, { input_tokens: 42, output_tokens: 43, turn_duration_ms: 1500 });

  // Second identical fresh snapshot must trigger 0 UPDATEs on messages (zero write amplification).
  db.exec('UPDATE update_log SET n = 0');
  persist(db, unit(path), parse(unit(path), null));
  assert.equal(db.prepare('SELECT n FROM update_log').get().n, 0);

  // Direct session-detail assembly also preserves turn_duration_ms when a token-only upsert message arrives.
  const syntheticWithUpsert = assembleSessionDetail([
    ...parse(unit(path), null),
    {
      kind: 'message', uuid: directA.uuid, session_id: SESSION_ID, type: 'assistant', parent_uuid: null,
      timestamp: '2026-06-15T10:00:01Z', role: 'assistant', text: 'assistant-A', content_type: 'text',
      is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null,
      input_tokens: 42, output_tokens: 43, cwd: '/tmp/codex-convergence', skill: null, source: 'codex',
    },
  ]);
  assert.equal(syntheticWithUpsert.messages.find(m => m.uuid === directA.uuid).turn_duration_ms, 1500);
  db.close();
});

test('Codex snapshot attributes token_count to A on reverse duplicate (A -> response_item B -> token_count -> agent_message B)', () => {
  const path = join(makeTempDir('obelisk-codex-reverse-dup-tokens-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'msg-A' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'msg-B' }] } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:04Z', payload: { type: 'agent_message', message: 'msg-B' } },
  ]);

  const db = freshDb();
  persist(db, unit(path), parse(unit(path), null));
  const rowA = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-A'").get();
  const rowB = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-B'").get();
  assert.deepEqual({ ...rowA }, { input_tokens: 41, output_tokens: 42 });
  assert.deepEqual({ ...rowB }, { input_tokens: null, output_tokens: null });
  db.close();
});

test('Codex snapshot attributes token_count to non-user response_item role=system', () => {
  const path = join(makeTempDir('obelisk-codex-system-role-tokens-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'msg-A' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'message', role: 'system', content: [{ type: 'output_text', text: 'sys-S' }] } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } },
  ]);

  const db = freshDb();
  persist(db, unit(path), parse(unit(path), null));
  const rowA = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-A'").get();
  const rowS = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'sys-S'").get();
  assert.deepEqual({ ...rowA }, { input_tokens: null, output_tokens: null });
  assert.deepEqual({ ...rowS }, { input_tokens: 41, output_tokens: 42 });
  db.close();
});

test('Codex guardian snapshot with malformed role object emits delete-session without throwing TypeError', () => {
  const path = join(makeTempDir('obelisk-codex-guardian-bad-role-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: { ...META, source: { subagent: { other: 'guardian' } } } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'message', role: { toString: null }, content: [{ type: 'output_text', text: 'x' }] } },
  ]);

  const metrics = createCodexParseMetrics();
  const res = drain(parse({ key: path, sessionId: '', meta: { guardian: true } }, null, metrics));
  assert.deepEqual(res.values, [{ kind: 'delete-session', sessionId: SESSION_ID }]);
  assert.equal(metrics.emittedRecords, 1);
});

test('Codex forceSnapshot merges innerMetrics when inner projection throws', () => {
  const path = join(makeTempDir('obelisk-codex-forcesnap-metrics-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'response_item', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'function_call', name: 'tool', call_id: { toString: null } } },
  ]);

  const metrics = createCodexParseMetrics();
  assert.throws(
    () => drain(parse({ key: path, sessionId: SESSION_ID, meta: { forceSnapshot: true, replaceSnapshot: true } }, null, metrics)),
    TypeError,
  );
  assert.equal(metrics.plan, 'snapshot');
  assert.ok(metrics.sourceBytesRead >= statSync(path).size);
  assert.equal(metrics.jsonLinesParsed, 2);
  assert.equal(metrics.emittedRecords, 0);
});

test('Codex snapshot attributes token_count to non-string response_item role=1', () => {
  const path = join(makeTempDir('obelisk-codex-numeric-role-tokens-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'msg-A' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'message', role: 1, content: [{ type: 'output_text', text: 'num-S' }] } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } },
  ]);

  const db = freshDb();
  persist(db, unit(path), parse(unit(path), null));
  const rowA = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-A'").get();
  const rowS = db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'num-S'").get();
  assert.deepEqual({ ...rowA }, { input_tokens: null, output_tokens: null });
  assert.deepEqual({ ...rowS }, { input_tokens: 41, output_tokens: 42 });
  db.close();
});

test('Codex snapshot does not retain 134 MB of repeated response_item text in scan() under 96 MiB heap cap', () => {
  const dir = makeTempDir('obelisk-codex-oom-cap-');
  const rolloutDir = join(dir, 'sessions', '2026', '06', '15');
  mkdirSync(rolloutDir, { recursive: true });
  const path = join(rolloutDir, 'rollout.jsonl');
  const bigText = 'r'.repeat(64 * 1024);
  const metaLine = JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META });
  const respLine = JSON.stringify({
    type: 'response_item', timestamp: '2026-06-15T10:00:01Z',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: bigText }] },
  });
  const evtLine = JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: bigText },
  });
  writeFileSync(path, `${[metaLine, ...Array.from({ length: 2048 }, () => respLine), evtLine].join('\n')}\n`);

  const codexModuleUrl = new URL('../packages/core/src/providers/codex.ts', import.meta.url).href;
  const script = `
    import { parse } from ${JSON.stringify(codexModuleUrl)};
    let count = 0;
    for (const _ of parse({ key: ${JSON.stringify(path)}, sessionId: '' }, null)) count++;
    if (count < 2) throw new Error('expected emitted records');
  `;
  execFileSync(process.execPath, ['--max-old-space-size=96', '--input-type=module', '-e', script], { stdio: 'pipe' });
});

test('Codex snapshot collapses consecutive token_counts and falls back cleanly over timeline budget with reverse duplicate', () => {
  // Part A: consecutive token_counts collapse into 1 entry so zero-UPDATE replay still holds.
  const pathCollapse = join(makeTempDir('obelisk-codex-token-collapse-'), 'rollout.jsonl');
  writeJsonl(pathCollapse, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: 'collapse-A' } },
    ...Array.from({ length: 50 }, (_, index) => ({
      type: 'event_msg',
      timestamp: '2026-06-15T10:00:02Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: index + 50, output_tokens: index + 39 } } },
    })),
  ]);
  const dbCollapse = freshDb();
  dbCollapse.exec(`
    CREATE TABLE update_log (n INTEGER);
    INSERT INTO update_log VALUES (0);
    CREATE TRIGGER count_collapse_updates AFTER UPDATE ON messages BEGIN
      UPDATE update_log SET n = n + 1;
    END;
  `);
  persist(dbCollapse, unit(pathCollapse), parse(unit(pathCollapse), null));
  assert.deepEqual(
    { ...dbCollapse.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'collapse-A'").get() },
    { input_tokens: 99, output_tokens: 88 },
  );
  dbCollapse.exec('UPDATE update_log SET n = 0');
  persist(dbCollapse, unit(pathCollapse), parse(unit(pathCollapse), null));
  assert.equal(dbCollapse.prepare('SELECT n FROM update_log').get().n, 0);
  dbCollapse.close();

  // Part B: exceeding 32,768 timeline entries falls back to streaming re-yield and preserves reverse-dup token attribution.
  const pathOverflow = join(makeTempDir('obelisk-codex-timeline-overflow-'), 'rollout.jsonl');
  writeJsonl(pathOverflow, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    ...Array.from({ length: 32_770 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: `filler-${index}` },
    })),
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'msg-A' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'msg-B' }] } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:04Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'agent_message', message: 'msg-B' } },
  ]);
  const dbOverflow = freshDb();
  persist(dbOverflow, unit(pathOverflow), parse(unit(pathOverflow), null));
  assert.deepEqual(
    { ...dbOverflow.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-A'").get() },
    { input_tokens: 41, output_tokens: 42 },
  );
  assert.deepEqual(
    { ...dbOverflow.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'msg-B'").get() },
    { input_tokens: null, output_tokens: null },
  );
  dbOverflow.close();
});

test('Codex .zst snapshot updates retained assistant tokens in-place without duplicating zstRecords', () => {
  const path = join(makeTempDir('obelisk-codex-zst-token-inplace-'), 'rollout.jsonl.zst');
  const content = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META }) + '\n',
    (JSON.stringify({ type: 'response_item', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'B' }] } }) + '\n').repeat(32_769),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'B' } }) + '\n',
    (JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41, output_tokens: 42 } } } }) + '\n').repeat(10_000),
  ].join('');
  writeFileSync(path, zstdCompressSync(Buffer.from(content, 'utf8')));

  const db = freshDb();
  const metrics = createCodexParseMetrics();
  persist(db, unit(path), parse(unit(path), null, metrics));
  assert.equal(metrics.emittedRecords, 2, 'zst must emit only 1 message + 1 session without duplicating token_count upserts');
  const msgs = db.prepare('SELECT text, input_tokens, output_tokens FROM messages').all();
  assert.equal(msgs.length, 1);
  assert.deepEqual({ ...msgs[0] }, { text: 'B', input_tokens: 41, output_tokens: 42 });
  db.close();
});

test('Codex snapshot collapses 32769 repeated response digests for zero-UPDATE replay and coalesces over-budget token_counts', () => {
  const path = join(makeTempDir('obelisk-codex-digest-collapse-'), 'rollout.jsonl');
  writeJsonl(path, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    ...Array.from({ length: 32_769 }, () => ({
      type: 'response_item', timestamp: '2026-06-15T10:00:01Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'B' }] },
    })),
    { type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: 'assistant-A' } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'task_complete', duration_ms: 1500 } },
    ...Array.from({ length: 4096 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:04Z',
      payload: { type: 'token_count', info: { last_token_usage: index % 2 === 0 ? { input_tokens: 51, output_tokens: 52 } : { input_tokens: 41, output_tokens: 42 } } },
    })),
    { type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'agent_message', message: 'B' } },
    { type: 'response_item', timestamp: '2026-06-15T10:00:06Z', payload: { type: 'message', role: 1, content: [{ type: 'output_text', text: 'num-S' }] } },
    { type: 'event_msg', timestamp: '2026-06-15T10:00:07Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10, output_tokens: 11 } } } },
  ]);

  const db = freshDb();
  db.exec(`
    CREATE TABLE update_log (n INTEGER);
    INSERT INTO update_log VALUES (0);
    CREATE TRIGGER count_collapse_digest_updates AFTER UPDATE ON messages BEGIN
      UPDATE update_log SET n = n + 1;
    END;
  `);

  persist(db, unit(path), parse(unit(path), null));
  assert.deepEqual(
    { ...db.prepare("SELECT input_tokens, output_tokens, turn_duration_ms FROM messages WHERE text = 'assistant-A'").get() },
    { input_tokens: 41, output_tokens: 42, turn_duration_ms: 1500 },
  );
  assert.deepEqual(
    { ...db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'B'").get() },
    { input_tokens: null, output_tokens: null },
  );
  assert.deepEqual(
    { ...db.prepare("SELECT input_tokens, output_tokens FROM messages WHERE text = 'num-S'").get() },
    { input_tokens: 10, output_tokens: 11 },
  );

  // Second identical fresh snapshot must trigger 0 UPDATEs on messages (zero write amplification).
  db.exec('UPDATE update_log SET n = 0');
  persist(db, unit(path), parse(unit(path), null));
  assert.equal(db.prepare('SELECT n FROM update_log').get().n, 0);
  db.close();

  // Over-budget distinct assistants (>32,768) + 4,096 token_counts must coalesce to a single token-update yield.
  const pathCoalesce = join(makeTempDir('obelisk-codex-token-coalesce-'), 'rollout.jsonl');
  writeJsonl(pathCoalesce, [
    { type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: META },
    ...Array.from({ length: 32_770 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'agent_message', message: `distinct-${index}` },
    })),
    ...Array.from({ length: 4096 }, (_, index) => ({
      type: 'event_msg', timestamp: '2026-06-15T10:00:02Z',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: index + 1, output_tokens: index + 2 } } },
    })),
  ]);
  const coalesceMetrics = createCodexParseMetrics();
  drain(parse(unit(pathCoalesce), null, coalesceMetrics));
  // 32,770 messages + 1 coalesced token update + 1 session = 32,772 (not 32,770 + 4,096 + 1).
  assert.equal(coalesceMetrics.emittedRecords, 32_772);
});
