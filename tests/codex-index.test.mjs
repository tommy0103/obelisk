// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Phase 5c: exercises the full codex buildIndex path (discover → codex.parse →
// persist) for both a fresh full build and an incremental rebuild after append.
// Codex is full-reparse with countMode 'total', so growth must REPLACE the count
// (not accumulate) and upsert messages (no duplicates).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, appendFileSync, utimesSync, statSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

function runRuntime(args, home) {
  return runCli(args, { home });
}

const ID = '019ed000-0000-7000-8000-000000000001';

function metaLine() {
  return JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: { id: ID, timestamp: '2026-06-15T10:00:00Z', cwd: '/tmp/cdx', cli_version: '1.0' } });
}
function evt(type, message, ts) {
  return JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type, message } });
}

function clearDebounce(home) {
  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
  db.close();
}

function codexCounts(home) {
  writeFileSync(join(home, 'q.mjs'), `return {
    sessions: sql("SELECT COUNT(*) c FROM sessions WHERE source='codex'")[0].c,
    mc: sql("SELECT message_count FROM sessions WHERE source='codex'")[0]?.message_count ?? null,
    msgs: sql("SELECT COUNT(*) c FROM messages WHERE source='codex'")[0].c,
    hits: search('followup', { source: 'codex', limit: 5 }).length,
  };`);
  const r = runRuntime(['--query', join(home, 'q.mjs')], home);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}

test('codex full build then incremental rebuild replaces the total count without duplicates', () => {
  const home = makeTempDir('obelisk-codex-idx-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  // Full build: one user + one agent message.
  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex hello', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);

  let c = codexCounts(home);
  assert.equal(c.sessions, 1, 'one codex session indexed');
  assert.equal(c.mc, 2, 'two messages counted');
  assert.equal(c.msgs, 2);

  // Append a third message; bump mtime; incremental rebuild (full-reparse).
  appendFileSync(jsonl, evt('user_message', 'codex followup', '2026-06-15T10:01:00Z') + '\n');
  const t = statSync(jsonl).mtimeMs / 1000 + 10;
  utimesSync(jsonl, t, t);
  clearDebounce(home);

  c = codexCounts(home);
  // 'total' replace: 3, not 5 (2+3) and not a stale 2.
  assert.equal(c.mc, 3, 'message_count replaced with the new total');
  assert.equal(c.msgs, 3, 'exactly three messages, upserted (no duplicates)');
  assert.equal(c.hits, 1, 'the appended message is searchable');
});

// #104: a real same-mtime append must survive the full discover → parse →
// persist path — the mtime is forced back after appending, so only the
// size/ctime legs of the cursor signature can catch it.
test('codex incremental rebuild detects a real append forced to the same mtime', () => {
  const home = makeTempDir('obelisk-codex-samemtime-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex hello', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);
  assert.equal(codexCounts(home).msgs, 2);

  const orig = statSync(jsonl).mtimeMs / 1000;
  appendFileSync(jsonl, evt('user_message', 'same-mtime followup', '2026-06-15T10:01:00Z') + '\n');
  utimesSync(jsonl, orig, orig); // force the mtime back — same-millisecond append
  clearDebounce(home);

  const c = codexCounts(home);
  assert.equal(c.msgs, 3, 'the same-mtime append is re-parsed');
  assert.equal(c.hits, 1, 'the appended message is searchable');
});

// #104: an in-place rewrite that preserves size AND mtime can only be caught
// by ctime/ino. Node reports ctime as the status-change time on every
// platform (birthtime is the creation time), so this runs everywhere.
test('codex incremental rebuild detects a same-size rewrite forced to the same mtime', () => {
  const home = makeTempDir('obelisk-codex-samemtime-rewrite-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  // 'alpha' and 'omega' are equal length, keeping size identical.
  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex alpha value', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);

  const orig = statSync(jsonl).mtimeMs / 1000;
  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex omega value', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  utimesSync(jsonl, orig, orig);
  clearDebounce(home);

  writeFileSync(join(home, 'q.mjs'), `return {
    alpha: search('alpha', { source: 'codex', limit: 5 }).length,
    omega: search('omega', { source: 'codex', limit: 5 }).length,
  };`);
  const r = runRuntime(['--query', join(home, 'q.mjs')], home);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.deepEqual(JSON.parse(r.stdout), { alpha: 0, omega: 1 }, 'the rewritten content replaces the old text');
});

// #104: a real replacement swaps the file identity itself (write temp +
// rename over). Size and mtime are forced equal, so only the ctime/ino legs
// can catch it.
test('codex incremental rebuild detects a rename replacement forced to the same mtime', () => {
  const home = makeTempDir('obelisk-codex-samemtime-replace-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  // 'alpha' and 'omega' are equal length, keeping size identical.
  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex alpha value', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);

  const orig = statSync(jsonl).mtimeMs / 1000;
  const tmp = join(dir, 'replacement.tmp');
  writeFileSync(tmp, [metaLine(), evt('user_message', 'codex omega value', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  utimesSync(tmp, orig, orig);
  rmSync(jsonl); // Windows cannot rename over an existing path
  renameSync(tmp, jsonl);
  clearDebounce(home);

  writeFileSync(join(home, 'q.mjs'), `return {
    alpha: search('alpha', { source: 'codex', limit: 5 }).length,
    omega: search('omega', { source: 'codex', limit: 5 }).length,
  };`);
  const r = runRuntime(['--query', join(home, 'q.mjs')], home);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.deepEqual(JSON.parse(r.stdout), { alpha: 0, omega: 1 }, 'the replacement content replaces the old text');
});

// A cp -p / rsync -a style touch preserves mtime and size while ctime
// necessarily changes. The build must heal the cursor signature after one
// verified pass instead of re-fingerprinting the whole file on every build
// forever.
test('codex incremental build heals a touched-but-unchanged rollout', () => {
  const home = makeTempDir('obelisk-codex-touch-heal-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex hello', '2026-06-15T10:00:01Z'), evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);
  assert.equal(codexCounts(home).msgs, 2);

  const s = statSync(jsonl);
  utimesSync(jsonl, s.atime, s.mtime); // ctime-only change
  clearDebounce(home);
  let c = codexCounts(home);
  assert.equal(c.sessions, 1, 'the touched rollout keeps its session');
  assert.equal(c.msgs, 2, 'the touched rollout stays correctly indexed');

  // A second touch must heal the same way instead of accumulating damage.
  const s2 = statSync(jsonl);
  utimesSync(jsonl, s2.atime, s2.mtime);
  clearDebounce(home);
  c = codexCounts(home);
  assert.equal(c.sessions, 1);
  assert.equal(c.msgs, 2, 'a second touch converges the same way');
});

const TORN_MID_FILE_LINE = '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,';

// Issue #327 Case A: a newline-terminated torn fragment in the middle of a
// rollout must not drop the session on first sight or during `--build`.
test('codex --build indexes a rollout containing a mid-file torn line without dropping it', () => {
  const home = makeTempDir('obelisk-codex-torn-build-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);
  const followupLine = evt('user_message', 'codex followup after torn', '2026-06-15T10:00:05Z');

  writeFileSync(jsonl, [
    metaLine(),
    evt('user_message', 'codex hello', '2026-06-15T10:00:01Z'),
    evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z'),
    TORN_MID_FILE_LINE,
    evt('user_message', 'codex resumed', '2026-06-15T10:00:03Z'),
    evt('agent_message', 'codex resumed reply', '2026-06-15T10:00:04Z'),
    followupLine,
  ].join('\n') + '\n');

  const build = runRuntime(['--build'], home);
  assert.equal(build.status, 0, build.stderr || build.stdout);
  assert.doesNotMatch(build.stderr, /Malformed JSONL line/);

  const c = codexCounts(home);
  assert.equal(c.sessions, 1, 'the session is indexed on --build instead of silently dropped');
  assert.equal(c.mc, 5, 'all 5 valid messages are counted');
  assert.equal(c.msgs, 5, 'all 5 valid messages are stored');
  assert.equal(c.hits, 1, 'messages after the torn line are searchable');

  writeFileSync(join(home, 'raw.mjs'), `return raw(${JSON.stringify(`codex:${ID}:000007`)});`);
  const rawResult = runRuntime(['--query', join(home, 'raw.mjs')], home);
  assert.equal(rawResult.status, 0, rawResult.stderr || rawResult.stdout);
  assert.equal(JSON.parse(rawResult.stdout)?.text, followupLine, 'raw() resolves the exact line past the torn line');
});

// Issue #327 Case B: appending a newline-terminated torn fragment followed by
// valid records must skip the torn line and continue incremental indexing
// instead of freezing the rollout.
test('codex incremental refresh skips a mid-file torn line and indexes subsequent messages', () => {
  const home = makeTempDir('obelisk-codex-torn-incremental-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);
  const followupLine = evt('user_message', 'followup after torn append', '2026-06-15T10:02:00Z');

  writeFileSync(jsonl, [
    metaLine(),
    evt('user_message', 'codex hello', '2026-06-15T10:00:01Z'),
    evt('agent_message', 'codex reply', '2026-06-15T10:00:02Z'),
  ].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);
  assert.equal(codexCounts(home).msgs, 2);

  appendFileSync(jsonl, [
    TORN_MID_FILE_LINE,
    evt('user_message', 'resumed turn', '2026-06-15T10:01:00Z'),
    evt('agent_message', 'resumed answer', '2026-06-15T10:01:30Z'),
    followupLine,
  ].join('\n') + '\n');
  clearDebounce(home);

  writeFileSync(join(home, 'q.mjs'), `return {
    sessions: sql("SELECT COUNT(*) c FROM sessions WHERE source='codex'")[0].c,
    mc: sql("SELECT message_count FROM sessions WHERE source='codex'")[0]?.message_count ?? null,
    msgs: sql("SELECT COUNT(*) c FROM messages WHERE source='codex'")[0].c,
    hits: search('followup', { source: 'codex', limit: 5 }).length,
    rawText: raw(${JSON.stringify(`codex:${ID}:000007`)})?.text ?? null,
  };`);
  const r = runRuntime(['--query', join(home, 'q.mjs')], home);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.doesNotMatch(r.stderr, /Malformed JSONL line/, 'incremental refresh does not freeze on a torn completed line');
  assert.deepEqual(JSON.parse(r.stdout), {
    sessions: 1,
    mc: 5,
    msgs: 5,
    hits: 1,
    rawText: followupLine,
  });
});

test('codex CLI refresh retains its cursor and rows when staged snapshot projection throws', () => {
  const home = makeTempDir('obelisk-codex-projection-throw-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);
  const initial = [
    metaLine(),
    JSON.stringify({ type: 'response_item', timestamp: '2026-06-15T10:00:01Z', payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }],
    } }),
  ];
  writeFileSync(jsonl, `${initial.join('\n')}\n`);
  assert.equal(runRuntime(['--build'], home).status, 0);

  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  const beforeCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(jsonl).cursor;
  const beforeRows = db.prepare('SELECT uuid, parent_uuid, content_type FROM messages ORDER BY uuid').all();
  appendFileSync(jsonl, [
    TORN_MID_FILE_LINE,
    evt('agent_message', 'answer', '2026-06-15T10:00:02Z'),
    JSON.stringify({ type: 'response_item', timestamp: '2026-06-15T10:00:03Z', payload: {
      type: 'function_call', name: 'tool', call_id: { toString: null },
    } }),
    evt('user_message', 'after', '2026-06-15T10:00:04Z'),
  ].join('\n') + '\n');
  clearDebounce(home);
  writeFileSync(join(home, 'q.mjs'), 'return sql("SELECT count(*) AS count FROM messages")[0].count;');
  const refresh = runRuntime(['--query', join(home, 'q.mjs')], home);
  assert.equal(refresh.status, 0, refresh.stderr || refresh.stdout);
  assert.match(refresh.stderr, /Warning:.*codex/i, 'the failed unit is surfaced to the caller');
  assert.equal(Number(JSON.parse(refresh.stdout)), beforeRows.length);
  assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(jsonl).cursor, beforeCursor);
  assert.deepEqual(db.prepare('SELECT uuid, parent_uuid, content_type FROM messages ORDER BY uuid').all(), beforeRows);
  db.close();
});

// RFC #172: the CLI's pre-query refresh is a full-inventory pass and, for a
// CLI-only user, their reconciliation — there is no watcher to reconcile
// against. It must select strict read mode, so an append is verified rather
// than trusted: a cooperative append would clear verifiedPrefix on the stored
// cursor, a verified append keeps it true.
test('codex CLI query refresh verifies prefixes instead of trusting cooperative appends', () => {
  const home = makeTempDir('obelisk-codex-cli-strict-');
  const dir = join(home, '.codex', 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const jsonl = join(dir, `rollout-2026-06-15T10-00-00-${ID}.jsonl`);

  writeFileSync(jsonl, [metaLine(), evt('user_message', 'codex hello', '2026-06-15T10:00:01Z')].join('\n') + '\n');
  assert.equal(runRuntime(['--build'], home).status, 0);

  const cursorState = () => {
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    try {
      const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(jsonl)?.cursor;
      assert.ok(typeof cursor === 'string' && cursor.length > 0, 'a provider cursor is stored for the rollout');
      return JSON.parse(Buffer.from(cursor.split(':', 6)[5], 'base64url').toString('utf8'));
    } finally {
      db.close();
    }
  };
  assert.equal(cursorState().verifiedPrefix, true, 'the force snapshot establishes a verified cursor');

  appendFileSync(jsonl, evt('user_message', 'codex followup', '2026-06-15T10:01:00Z') + '\n');
  clearDebounce(home);
  const c = codexCounts(home); // --query triggers the pre-query refresh build
  assert.equal(c.msgs, 2, 'the appended message is indexed by the refresh');
  assert.equal(c.hits, 1, 'the appended message is searchable');
  assert.equal(cursorState().verifiedPrefix, true, 'the CLI refresh takes verified append, not cooperative');
});

test('ADR-0023 3-level root-tree indexing: ADR-0007 parity, external & self-contained incremental convergence (late child spawn + zero .zst child decompression), depth=2 raw(), rootless orphan suppression, and v7->v8 marker backfill', async () => {
  const { zstdCompressSync } = await import('node:zlib');
  const { installSchema } = await import('../packages/core/src/db.ts');
  const { persist } = await import('../packages/core/src/persist.ts');
  const {
    createProviderIndexPlan,
    indexProviderPlan,
    indexProviderPlanStrict,
    writeProviderIndexMarkers,
  } = await import('../packages/core/src/provider-indexing.ts');
  const { createCodexParseMetrics, createCodexProvider } = await import('../packages/core/src/providers/codex.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');
  const { createQueryApi } = await import('../packages/core/src/query.ts');
  const { assembleSessionDetail } = await import('../packages/core/src/session-detail.ts');
  const { exportIndexedSessionsAsUsf, selectIndexedSessions } = await import('../packages/core/src/trace-io.ts');
  const { nodeSqliteTransactionAdapter, runWriteTransaction } = await import('../packages/core/src/tx.ts');
  const { assembleUsf, validateUsf } = await import('../packages/core/src/usf.ts');
  const { assertHarnessConformance } = await import('./harness-conformance.mjs');

  const R = '019f4000-0000-7000-8000-000000000001';
  const C = '019f4000-0000-7000-8000-000000000002';
  const C_ZST = '019f4000-0000-7000-8000-000000000003';
  const G = '019f4000-0000-7000-8000-000000000004';
  const C_LATE = '019f4000-0000-7000-8000-000000000005';
  const ORPHAN_ZST = '019f4000-0000-7000-8000-0000000000ee';

  const rootLinesPhase1 = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T10:00:00.000Z',
      payload: { id: R, timestamp: '2026-06-24T10:00:00.000Z', cwd: '/work/codex-3level', cli_version: '0.179.0', git: { branch: 'main' } },
    },
    { type: 'event_msg', timestamp: '2026-06-24T10:00:01.000Z', payload: { type: 'user_message', message: 'Orchestrate multi-level audit' } },
    // 0.171+ task_name spawn for C (present in Phase 1) and C_LATE (arrives on disk in Phase 2!)
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.000Z',
      payload: { type: 'function_call', call_id: 'call_spawn_c', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'coordinator', agent_type: 'worker', message: 'Coordinate' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.200Z',
      payload: { type: 'function_call_output', call_id: 'call_spawn_c', output: JSON.stringify({ task_name: '/root/coordinator' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.400Z',
      payload: { type: 'function_call', call_id: 'call_spawn_zst', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer', message: 'Archive check' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.600Z',
      payload: { type: 'function_call_output', call_id: 'call_spawn_zst', output: JSON.stringify({ agent_id: C_ZST, nickname: 'Archivist' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.800Z',
      payload: { type: 'function_call', call_id: 'call_spawn_late', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'late_helper', agent_type: 'worker', message: 'Late task' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.900Z',
      payload: { type: 'function_call_output', call_id: 'call_spawn_late', output: JSON.stringify({ task_name: '/root/late_helper' }) },
    },
  ];
  const rootLinesPhase2 = [
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:20.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'All three subagents reported back.' }] },
    },
  ];

  const cLinesPhase1 = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T10:00:03.000Z',
      payload: {
        id: C,
        timestamp: '2026-06-24T10:00:03.000Z',
        cwd: '/work/codex-3level',
        agent_nickname: 'Coordinator',
        agent_role: 'worker',
        source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1, agent_path: '/root/coordinator', agent_nickname: 'Coordinator', agent_role: 'worker' } } },
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:03.100Z',
      payload: { type: 'agent_message', content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/coordinator\nSender: /root\nPayload:\nCoordinate grandchild' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:04.000Z',
      payload: { type: 'function_call', call_id: 'call_spawn_g', name: 'spawn_agent', arguments: JSON.stringify({ agent_type: 'explorer', message: 'Deep scan' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:04.200Z',
      payload: { type: 'function_call_output', call_id: 'call_spawn_g', output: JSON.stringify({ agent_id: G, nickname: 'Euler' }) },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:09.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Coordinator turn 1 settled.' }] },
    },
  ];
  const cLinesPhase2 = [
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:12.000Z',
      payload: { type: 'agent_message', content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/coordinator\nSender: /root\nPayload:\nPost-turn follow-up' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:14.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Coordinator turn 2 done.' }] },
    },
  ];

  const cZstLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T10:00:02.700Z',
      payload: {
        id: C_ZST,
        timestamp: '2026-06-24T10:00:02.700Z',
        cwd: '/work/codex-3level',
        agent_nickname: 'Archivist',
        agent_role: 'explorer',
        source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1, agent_path: '/root/archivist', agent_nickname: 'Archivist', agent_role: 'explorer' } } },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-24T10:00:02.750Z', payload: { type: 'user_message', message: 'Check compressed archive' } },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:02.850Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Compressed child finding_' + 'Z'.repeat(4000) }] },
    },
  ];

  const gLinesPhase1 = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T10:00:05.000Z',
      payload: {
        id: G,
        timestamp: '2026-06-24T10:00:05.000Z',
        cwd: '/work/codex-3level',
        agent_nickname: 'Euler',
        agent_role: 'explorer',
        source: { subagent: { thread_spawn: { parent_thread_id: C, depth: 2, agent_path: '/root/coordinator/euler', agent_nickname: 'Euler', agent_role: 'explorer' } } },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-24T10:00:05.100Z', payload: { type: 'user_message', message: 'Grandchild initial task' } },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:06.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Grandchild turn 1 finding.' }] },
    },
  ];
  const gLinesPhase2 = [
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:15.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Grandchild send_input follow-up' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:16.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Grandchild turn 2 finding.' }] },
    },
  ];

  const cLateLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T10:00:11.000Z',
      payload: {
        id: C_LATE,
        timestamp: '2026-06-24T10:00:11.000Z',
        cwd: '/work/codex-3level',
        agent_nickname: 'LateHelper',
        agent_role: 'worker',
        source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1, agent_path: '/root/late_helper', agent_nickname: 'LateHelper', agent_role: 'worker' } } },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-24T10:00:11.100Z', payload: { type: 'user_message', message: 'Late child task' } },
    {
      type: 'response_item',
      timestamp: '2026-06-24T10:00:11.500Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Late child result.' }] },
    },
  ];

  const orphanZstLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-24T09:00:00.000Z',
      payload: {
        id: ORPHAN_ZST,
        timestamp: '2026-06-24T09:00:00.000Z',
        cwd: '/work/orphan',
        source: { subagent: { thread_spawn: { parent_thread_id: '019f4000-0000-7000-8000-missing000000', depth: 1 } } },
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-24T09:00:01.000Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Orphan compressed child must never become source=unknown' }] },
    },
  ];

  for (const storageMode of ['external', 'self-contained']) {
    for (const readMode of ['normal', 'strict']) {
      const incRoot = makeTempDir(`codex-tree-inc-${storageMode}-${readMode}-`);
      const d1 = join(incRoot, 'sessions', '2026', '06', '24');
      const d2 = join(incRoot, 'sessions', '2026', '06', '25');
      const arch = join(incRoot, 'archived_sessions');
      mkdirSync(d1, { recursive: true });
      mkdirSync(d2, { recursive: true });
      mkdirSync(arch, { recursive: true });

      const rPath = join(d1, `rollout-2026-06-24T10-00-00-${R}.jsonl`);
      const cPath = join(d1, `rollout-2026-06-24T10-00-03-${C}.jsonl`);
      const cZstPath = join(arch, `rollout-2026-06-24T10-00-02-${C_ZST}.jsonl.zst`);
      const gPath = join(d2, `rollout-2026-06-25T10-00-05-${G}.jsonl`);
      const cLatePath = join(d2, `rollout-2026-06-25T10-00-11-${C_LATE}.jsonl`);
      const orphanZstPath = join(arch, `rollout-2026-06-24T09-00-00-${ORPHAN_ZST}.jsonl.zst`);

      writeFileSync(rPath, rootLinesPhase1.map(l => JSON.stringify(l)).join('\n') + '\n');
      writeFileSync(cPath, cLinesPhase1.map(l => JSON.stringify(l)).join('\n') + '\n');
      writeFileSync(cZstPath, zstdCompressSync(Buffer.from(cZstLines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')));
      writeFileSync(gPath, gLinesPhase1.map(l => JSON.stringify(l)).join('\n') + '\n');
      writeFileSync(orphanZstPath, zstdCompressSync(Buffer.from(orphanZstLines.map(l => JSON.stringify(l)).join('\n') + '\n', 'utf8')));

      const incProvider = createCodexProvider({ rootDir: incRoot });
      const incReg = createProviderRegistry([incProvider]);
      const incDb = new DatabaseSync(':memory:');
      installSchema(incDb);
      const incTx = nodeSqliteTransactionAdapter(incDb);

      // Phase 1 index
      const p1 = createProviderIndexPlan(incDb, incReg, { sessionStorageMode: storageMode, readMode });
      assert.equal(p1.items.length, 1, 'one root-tree IndexUnit planned');
      indexProviderPlan({
        db: incDb,
        plan: p1,
        runTransaction: (label, work) => runWriteTransaction(incTx, work, { label }),
        onError: (err) => { throw err; },
      });

      // Rootless orphan compressed child emitted zero unknown sessions!
      assert.deepEqual(
        incDb.prepare('SELECT id, source FROM sessions').all().map(r => ({ ...r })),
        [{ id: `codex:${R}`, source: 'codex' }],
      );

      // Phase 2: append to R, C, and G AND spawn late child C_LATE while C_ZST stays unchanged!
      const rSuffix = rootLinesPhase2.map(l => JSON.stringify(l)).join('\n') + '\n';
      const cSuffix = cLinesPhase2.map(l => JSON.stringify(l)).join('\n') + '\n';
      const gSuffix = gLinesPhase2.map(l => JSON.stringify(l)).join('\n') + '\n';
      const lateContent = cLateLines.map(l => JSON.stringify(l)).join('\n') + '\n';
      appendFileSync(rPath, rSuffix);
      appendFileSync(cPath, cSuffix);
      appendFileSync(gPath, gSuffix);
      writeFileSync(cLatePath, lateContent);

      // Probe metrics directly on Phase 2 incremental tree parse before persisting
      const p2 = createProviderIndexPlan(incDb, incReg, { sessionStorageMode: storageMode, readMode });
      assert.equal(p2.items.length, 1);
      if (storageMode === 'external' && readMode === 'normal') {
        const probeMetrics = createCodexParseMetrics();
        const gen = incProvider.parse(p2.items[0].unit, p2.items[0].cursor, probeMetrics);
        const deltaRecs = [];
        let st = gen.next();
        while (!st.done) { deltaRecs.push(st.value); st = gen.next(); }
        assert.equal(probeMetrics.plan, 'cooperative-append');
        const expectedCoopBytes = (Buffer.byteLength(rSuffix) + Buffer.byteLength(cSuffix) + Buffer.byteLength(gSuffix)) * 2 + Buffer.byteLength(lateContent);
        assert.equal(
          probeMetrics.sourceBytesRead,
          expectedCoopBytes,
          'unchanged .jsonl.zst child C_ZST must incur 0 bytes read / 0 Zstd decompressions during incremental tree append',
        );
        const sesRec = deltaRecs.find(r => r.kind === 'session');
        assert.equal(sesRec?.countMode, 'delta');
      }

      indexProviderPlan({
        db: incDb,
        plan: p2,
        runTransaction: (label, work) => runWriteTransaction(incTx, work, { label }),
        onError: (err) => { throw err; },
      });

      // Compare against fresh one-shot cursor=null full parse on identical final files
      const fullDb = new DatabaseSync(':memory:');
      installSchema(fullDb);
      const fullTx = nodeSqliteTransactionAdapter(fullDb);
      const fullPlan = createProviderIndexPlan(fullDb, incReg, { sessionStorageMode: storageMode, readMode });
      indexProviderPlan({
        db: fullDb,
        plan: fullPlan,
        runTransaction: (label, work) => runWriteTransaction(fullTx, work, { label }),
        onError: (err) => { throw err; },
      });

      assert.deepEqual(
        incDb.prepare('SELECT id, message_count, source, started_at, ended_at FROM sessions').all(),
        fullDb.prepare('SELECT id, message_count, source, started_at, ended_at FROM sessions').all(),
      );
      assert.deepEqual(
        incDb.prepare('SELECT agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms FROM subagents ORDER BY agent_id').all(),
        fullDb.prepare('SELECT agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms FROM subagents ORDER BY agent_id').all(),
      );
      assert.deepEqual(
        incDb.prepare('SELECT uuid, session_id, agent_id, role, content_type, is_meta, harness_kind, visibility, text FROM messages ORDER BY uuid').all(),
        fullDb.prepare('SELECT uuid, session_id, agent_id, role, content_type, is_meta, harness_kind, visibility, text FROM messages ORDER BY uuid').all(),
      );

      // Verify all 4 subagents linked their exact parent_tool_use_id (including late child C_LATE and depth=2 grandchild G!)
      const subs = incDb.prepare('SELECT agent_id, parent_tool_use_id FROM subagents ORDER BY agent_id').all().map(r => ({ ...r }));
      assert.deepEqual(subs, [
        { agent_id: `codex:${C}`, parent_tool_use_id: `codex:${R}:call_spawn_c` },
        { agent_id: `codex:${C_ZST}`, parent_tool_use_id: `codex:${R}:call_spawn_zst` },
        { agent_id: `codex:${G}`, parent_tool_use_id: `codex:${C}:call_spawn_g` },
        { agent_id: `codex:${C_LATE}`, parent_tool_use_id: `codex:${R}:call_spawn_late` },
      ]);

      // Compare exported USF v1 & lt1_ turn digests (proves R -> C.runs[] -> G nesting and incremental == full parity!)
      const [incEnv] = exportIndexedSessionsAsUsf(incDb, selectIndexedSessions(incDb, { sessionIds: [`codex:${R}`] }), { providerRegistry: incReg });
      const [fullEnv] = exportIndexedSessionsAsUsf(fullDb, selectIndexedSessions(fullDb, { sessionIds: [`codex:${R}`] }), { providerRegistry: incReg });
      assert.deepEqual(incEnv.session, fullEnv.session, `${storageMode}/${readMode}: incremental tree UsfSession must equal full snapshot`);
      assert.deepEqual(validateUsf(incEnv.session, { verifyTurnIds: true }), []);

      // Verify ADR-0007 direct assembly == SQLite round-trip + assertHarnessConformance + query.raw() at depth 0, 1 (.zst), and 2 (G)
      if (storageMode === 'external' && readMode === 'normal') {
        const [freshUnit] = incProvider.discover({ lastCursor: () => null });
        const directRecords = [...incProvider.parse(freshUnit, null)];
        assertHarnessConformance(directRecords);
        assert.equal(assembleUsf(directRecords).sessions.length, 1);
        assert.deepEqual(
          assembleSessionDetail(directRecords),
          assembleSessionDetail({
            session: fullDb.prepare('SELECT * FROM sessions WHERE id = ?').get(`codex:${R}`),
            messages: fullDb.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(`codex:${R}`),
            toolCalls: fullDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(`codex:${R}`),
            toolResults: fullDb.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(`codex:${R}`),
            subagents: fullDb.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(`codex:${R}`),
            workflows: [],
            summaries: [],
          }),
        );

        const q = createQueryApi(incDb, { providerRegistry: incReg });
        assert.match(q.raw(`codex:${R}:000002`)?.text ?? '', /Orchestrate multi-level audit/);
        assert.match(q.raw(`codex:${C_ZST}:000003`)?.text ?? '', /Compressed child finding_/);
        assert.match(q.raw(`codex:${G}:000004`)?.text ?? '', /Grandchild send_input follow-up/);

        // Simulate literal __codex_canonical_transcript_v7__ DB upgrade -> v8 backfill converges cleanly
        const v7Db = new DatabaseSync(':memory:');
        installSchema(v7Db);
        persist(v7Db, freshUnit, incProvider.parse(freshUnit, null));
        v7Db.prepare('UPDATE subagents SET parent_tool_use_id = NULL').run();
        v7Db.prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__codex_canonical_transcript_v7__', 0, 0)").run();
        const upgradePlan = createProviderIndexPlan(v7Db, incReg);
        assert.equal(upgradePlan.items.length, 1, 'v7 marker schedules v8 root-tree backfill');
        const upgradeRes = indexProviderPlanStrict({ db: v7Db, plan: upgradePlan });
        writeProviderIndexMarkers(v7Db, upgradePlan, upgradeRes);
        assert.deepEqual(
          v7Db.prepare('SELECT agent_id, parent_tool_use_id FROM subagents ORDER BY agent_id').all().map(r => ({ ...r })),
          subs,
          'v7 -> v8 backfill populates all spawn_agent parent_tool_use_id links',
        );
        assert.equal(createProviderIndexPlan(v7Db, incReg).items.length, 0, 'v8 backfill converges to 0 items');
        v7Db.close();
      }

      incDb.close();
      fullDb.close();
    }
  }
});
