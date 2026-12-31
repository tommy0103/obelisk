// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

import { createCodexParseMetrics, createCodexProvider, parse } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createProviderIndexPlan, indexProviderPlanStrict, readProviderSessionProvenance, writeProviderIndexMarkers } from '../packages/core/src/provider-indexing.ts';
import { persist } from '../packages/core/src/persist.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import {
  discoverCodexJsonlFiles,
  isCodexCompressedPath,
  isCodexTranscriptPath,
  readCodexLines,
  readCodexRolloutInfo,
  readZstdLines,
} from '../packages/core/src/parsing.ts';
import { scanZstdFrames } from '../packages/core/src/vendor/dsh-zstd.ts';
import { makeTempDir } from './temp-dirs.mjs';
import { namedExportsOf } from './module-namespace.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

const META = {
  id: '019e8951-3e7d-7343-a3e3-05bff48a317d',
  cwd: '/proj',
  git: { branch: 'main' },
  cli_version: '1.2',
  timestamp: '2026-06-10T10:00:00Z',
};

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return db;
}

function sampleRolloutLines() {
  return [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'hello codex' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'hi there' } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi there' }] } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'function_call_output', call_id: 'call_1', output: 'file listing' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'task_complete', duration_ms: 1500 } },
  ];
}

function writePlainRollout(filePath, lines = sampleRolloutLines()) {
  const content = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(filePath, content, 'utf8');
  return Buffer.from(content, 'utf8');
}

function writeCompressedRollout(filePath, lines = sampleRolloutLines()) {
  const content = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
  const compressed = zstdCompressSync(Buffer.from(content, 'utf8'));
  writeFileSync(filePath, compressed);
  return compressed;
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) {
    values.push(step.value);
    step = gen.next();
  }
  return { values, ret: step.value };
}

test('predicate functions identify codex paths correctly', () => {
  assert.equal(isCodexCompressedPath('rollout.jsonl.zst'), true);
  assert.equal(isCodexCompressedPath('rollout.jsonl'), false);
  assert.equal(isCodexCompressedPath('rollout.jsonl.zstd'), false);

  assert.equal(isCodexTranscriptPath('rollout.jsonl'), true);
  assert.equal(isCodexTranscriptPath('rollout.jsonl.zst'), true);
  assert.equal(isCodexTranscriptPath('rollout.jsonl.zstd'), false);
  assert.equal(isCodexTranscriptPath('other.txt'), false);
});

test('discoverCodexJsonlFiles discovers both .jsonl and .jsonl.zst and respects sibling precedence', () => {
  const dir = makeTempDir('obelisk-codex-zst-discover-');
  const sessionDir = join(dir, '2026', '06', '10');
  mkdirSync(sessionDir, { recursive: true });

  const plainPath = join(sessionDir, 'rollout-plain.jsonl');
  const zstPath = join(sessionDir, 'rollout-compressed.jsonl.zst');
  const siblingPlain = join(sessionDir, 'rollout-sibling.jsonl');
  const siblingZst = join(sessionDir, 'rollout-sibling.jsonl.zst');

  writePlainRollout(plainPath);
  writeCompressedRollout(zstPath);
  writePlainRollout(siblingPlain);
  writeCompressedRollout(siblingZst);

  const files = discoverCodexJsonlFiles(dir);
  const paths = files.map(f => f.path);

  assert.ok(paths.includes(plainPath), 'discovers plain file');
  assert.ok(paths.includes(zstPath), 'discovers zst file');
  assert.ok(paths.includes(siblingPlain), 'discovers sibling plain file');
  assert.ok(!paths.includes(siblingZst), 'sibling zst file is omitted when plain file exists');
  assert.equal(files.length, 3);
});

test('readCodexLines decompresses single- and multi-frame rollouts with exact lines and offsets', () => {
  const dir = makeTempDir('obelisk-codex-zst-read-');
  const singlePath = join(dir, 'single.jsonl.zst');
  const multiPath = join(dir, 'multi.jsonl.zst');

  const lines = sampleRolloutLines();
  const rawText = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
  const buf = Buffer.from(rawText, 'utf8');

  // Oracle: the same bytes read from an uncompressed file, line by line.
  const plainPath = join(dir, 'oracle.jsonl');
  writeFileSync(plainPath, buf);
  const readAll = (path) => {
    const seen = [];
    readCodexLines(path, (line, terminated, endOffset) => {
      seen.push({ line, terminated, endOffset });
    });
    return seen;
  };
  const oracle = readAll(plainPath);
  assert.equal(oracle.length, lines.length);
  assert.deepEqual(oracle.map(e => e.line), lines.map(l => JSON.stringify(l)));

  writeCompressedRollout(singlePath, lines);
  assert.deepEqual(readAll(singlePath), oracle, 'single frame');

  const half = Math.floor(buf.length / 2);
  const frame1 = zstdCompressSync(buf.subarray(0, half));
  const frame2 = zstdCompressSync(buf.subarray(half));
  writeFileSync(multiPath, Buffer.concat([frame1, frame2]));
  assert.deepEqual(readAll(multiPath), oracle, 'two frames split mid-line');
});

function detailRows(db, sessionId = `codex:${META.id}`) {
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

test('parse() produces identical canonical records for plain and compressed rollouts (deep equality)', () => {
  const dir = makeTempDir('obelisk-codex-zst-parse-');
  const plainPath = join(dir, 'rollout.jsonl');
  const zstPath = join(dir, 'rollout.jsonl.zst');

  writePlainRollout(plainPath);
  writeCompressedRollout(zstPath);

  const plainRes = drain(parse({ key: plainPath, sessionId: '' }, null));
  const zstRes = drain(parse({ key: zstPath, sessionId: '' }, null));

  assert.equal(plainRes.values.length, zstRes.values.length);

  // Deep comparison of every record, normalizing only jsonl_path
  const normalize = (records) => records.map(r => {
    if (r.kind === 'session') {
      const copy = { ...r };
      delete copy.jsonl_path;
      return copy;
    }
    return r;
  });

  assert.deepEqual(normalize(plainRes.values), normalize(zstRes.values));

  // Verify zst cursor format: mtime:lines:size:ctimeMs:ino:codex-zst-v2:dev[:codex-zst-meta-v1:<b64>]
  const [baseCursor, metaEncoded] = zstRes.ret.split(':codex-zst-meta-v1:');
  const parts = baseCursor.split(':');
  assert.equal(parts.length, 7);
  assert.equal(parts[5], 'codex-zst-v2');
  assert.ok(metaEncoded, 'compressed cursor carries compact rollout metadata');
  const zstMeta = JSON.parse(Buffer.from(metaEncoded, 'base64url').toString('utf8'));
  assert.equal(zstMeta.kind, 'root');
  assert.equal(zstMeta.threadRawId, META.id);
  assert.equal(zstMeta.project, '-proj');

  // ADR-0007 verification: direct assembly equals SQLite round-trip
  const db = freshDb();
  persist(db, { key: zstPath, sessionId: `codex:${META.id}` }, zstRes.values[Symbol.iterator]());
  const detailDirect = assembleSessionDetail(zstRes.values);
  const detailDb = assembleSessionDetail(detailRows(db, `codex:${META.id}`));
  assert.deepEqual(detailDirect, detailDb, 'ADR-0007: direct assembly equals SQLite persistence round-trip');
  db.close();
});

test('discovery skips unchanged compressed files with matching cursor', () => {
  const rootDir = makeTempDir('obelisk-codex-zst-skip-');
  const sessDir = join(rootDir, 'sessions', '2026', '06', '10');
  mkdirSync(sessDir, { recursive: true });
  const zstPath = join(sessDir, 'rollout.jsonl.zst');
  writeCompressedRollout(zstPath);

  const provider = createCodexProvider({ rootDir });
  const initialUnits = provider.discover({ lastCursor: () => null });
  assert.equal(initialUnits.length, 1);

  const { ret: cursor } = drain(parse(initialUnits[0], null));
  const cursors = new Map([[zstPath, cursor]]);

  const subsequentUnits = provider.discover({ lastCursor: (key) => cursors.get(key) ?? null });
  assert.deepEqual(subsequentUnits, [], 'unchanged compressed file is skipped');

  // Verify parse() on unchanged compressed source with matching cursor returns noop
  const metrics = createCodexParseMetrics();
  const noopRes = drain(parse(initialUnits[0], cursor, metrics));
  assert.equal(metrics.plan, 'noop');
  assert.equal(noopRes.values.length, 0);
  assert.equal(noopRes.ret, cursor);
});

test('replaying unchanged compressed parent preserves child contributions', () => {
  const root = makeTempDir('obelisk-codex-zst-child-preservation-');
  const dir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(dir, { recursive: true });

  const parentId = '019ed000-0000-7000-8000-000000000301';
  const childId = '019ed000-0000-7000-8000-000000000302';
  const parentSessionId = `codex:${parentId}`;
  const parentPath = join(dir, `rollout-${parentId}.jsonl.zst`);
  const childPath = join(dir, `rollout-${childId}.jsonl.zst`);

  // Write compressed parent and child
  writeCompressedRollout(parentPath, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: parentId, cwd: '/tmp/proj', cli_version: '1.0' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'parent prompt' } },
  ]);

  writeCompressedRollout(childPath, [
    {
      type: 'session_meta',
      timestamp: '2026-06-10T10:00:02Z',
      payload: {
        id: childId,
        cwd: '/tmp/proj',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'user_message', message: 'child prompt' } },
  ]);

  const provider = createCodexProvider({ rootDir: root });
  const db = freshDb();
  const cursorMap = new Map();

  // Initial discovery and persistence of parent + child as one root-tree unit
  const initialUnits = provider.discover({ lastCursor: (k) => cursorMap.get(k) ?? null });
  assert.equal(initialUnits.length, 1);

  for (const unit of initialUnits) {
    cursorMap.set(unit.key, persist(db, unit, provider.parse(unit, null)));
  }

  // Verify child contributions are in DB
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id=?').get(parentSessionId).count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents WHERE session_id=?').get(parentSessionId).count, 1);

  // Now simulate a changedPaths event or explicit re-parse of parent only
  const parentUnit = initialUnits.find(u => u.key === parentPath);
  const parentCursor = cursorMap.get(parentPath);
  cursorMap.set(parentPath, persist(db, parentUnit, provider.parse(parentUnit, parentCursor)));

  // Child contributions must still be intact!
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id=?').get(parentSessionId).count, 2, 'child message preserved');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents WHERE session_id=?').get(parentSessionId).count, 1, 'child subagent preserved');

  const sessionIndexPath = join(root, 'session_index.jsonl');
  writeFileSync(sessionIndexPath, JSON.stringify({
    id: parentId, thread_name: 'Updated compressed title', updated_at: '2026-06-10T12:00:00Z',
  }) + '\n');
  const metadataUnits = provider.discover({
    lastCursor: key => cursorMap.get(key) ?? null,
    changedPaths: [sessionIndexPath],
  });
  const parentMetadata = metadataUnits.find(unit => unit.key === parentPath);
  assert.ok(parentMetadata);
  const metadata = drain(provider.parse(parentMetadata, parentCursor));
  assert.deepEqual(metadata.values.map(record => record.kind), ['session']);
  persist(db, parentMetadata, provider.parse(parentMetadata, parentCursor));
  const session = db.prepare('SELECT title, ended_at, message_count FROM sessions WHERE id=?').get(parentSessionId);
  assert.equal(session.title, 'Updated compressed title');
  assert.equal(session.ended_at, '2026-06-10T12:00:00.000Z');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE session_id=?').get(parentSessionId).count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents WHERE session_id=?').get(parentSessionId).count, 1);
  assert.equal(metadata.ret, parentCursor, 'metadata-only publication does not consume transcript progress');

  db.close();
});

test('malformed completed line in compressed rollout is skipped while indexing surrounding messages', () => {
  const rootDir = makeTempDir('obelisk-codex-zst-malformed-');
  const sessDir = join(rootDir, 'sessions', '2026', '06', '10');
  mkdirSync(sessDir, { recursive: true });
  const zstPath = join(sessDir, `rollout-2026-06-10T10-00-00-${META.id}.jsonl.zst`);

  // Step 1: Initial valid parse
  writeCompressedRollout(zstPath);
  const { ret: cursor } = drain(parse({ key: zstPath, sessionId: '' }, null));
  assert.ok(cursor);

  // Step 2: Replace with valid zstd archive containing a mid-file torn line
  const afterTorn = JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'after zst torn' },
  });
  const content = Buffer.from([
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'before zst torn' } }),
    '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,',
    afterTorn,
    '',
  ].join('\n'), 'utf8');
  writeFileSync(zstPath, zstdCompressSync(content));

  const next = drain(parse({ key: zstPath, sessionId: '' }, cursor));
  const messages = next.values.filter(record => record.kind === 'message');
  assert.deepEqual(messages.map(m => ({ uuid: m.uuid, text: m.text })), [
    { uuid: `codex:${META.id}:000002`, text: 'before zst torn' },
    { uuid: `codex:${META.id}:000004`, text: 'after zst torn' },
  ]);
  assert.equal(next.values.find(record => record.kind === 'session')?.message_count, 2);

  const raw = createCodexProvider({ rootDir }).raw({
    agentId: null,
    messageUuid: `codex:${META.id}:000004`,
    session: { jsonl_path: zstPath },
  });
  assert.equal(raw?.text, afterTorn);
  assert.equal(raw?.messageText, 'after zst torn');
});

test('rawCodex lookup works on compressed rollouts and resolves plain-to-zst transitions', () => {
  const rootDir = makeTempDir('obelisk-codex-zst-raw-');
  const sessDir = join(rootDir, 'sessions', '2026', '06', '10');
  mkdirSync(sessDir, { recursive: true });
  const zstPath = join(sessDir, `rollout-2026-06-10T10-00-00-${META.id}.jsonl.zst`);
  writeCompressedRollout(zstPath);

  const provider = createCodexProvider({ rootDir });
  const rawRecord = provider.raw({
    agentId: null,
    messageUuid: `codex:${META.id}:2`,
    session: { jsonl_path: zstPath },
  });

  assert.ok(rawRecord !== null, 'raw lookup succeeds on .jsonl.zst');
  assert.match(rawRecord.text, /user_message/);
  assert.equal(rawRecord.messageText, 'hello codex');

  // Also test representation transition: session record stored old plaintext path,
  // but now only the .zst exists on disk
  const oldPlainPath = zstPath.slice(0, -'.zst'.length);
  const transitionedRaw = provider.raw({
    agentId: null,
    messageUuid: `codex:${META.id}:2`,
    session: { jsonl_path: oldPlainPath },
  });
  assert.ok(transitionedRaw !== null, 'resolves .zst when old path was .jsonl');
  assert.equal(transitionedRaw.messageText, 'hello codex');
});

test('discoverAt reports incomplete inventory on corrupt compressed file', () => {
  const rootDir = makeTempDir('obelisk-codex-zst-corrupt-');
  const sessDir = join(rootDir, 'sessions', '2026', '06', '10');
  mkdirSync(sessDir, { recursive: true });
  const corruptPath = join(sessDir, 'rollout-corrupt.jsonl.zst');
  writeFileSync(corruptPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00])); // incomplete zstd frame

  const reported = [];
  const provider = createCodexProvider({ rootDir });
  const units = provider.discover({
    lastCursor: () => null,
    reportIncompleteInventory: (issue) => reported.push(issue),
  });

  assert.equal(units.length, 0);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].path, corruptPath);
});

test('duplicate compressed roots reconcile without losing the existing family', () => {
  const root = makeTempDir('obelisk-codex-duplicate-root-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const plain = join(dir, 'a-root.jsonl');
  const first = `${plain}.zst`;
  const second = join(dir, 'b-root.jsonl.zst');
  const child = join(dir, 'c-child.jsonl.zst');
  const bytes = writePlainRollout(plain);
  const childLines = sampleRolloutLines();
  childLines[0] = { ...childLines[0], payload: { ...META, id: 'duplicate-root-child',
    source: { subagent: { thread_spawn: { parent_thread_id: META.id } } } } };
  childLines[1].payload.message = 'unique child archive';
  writeCompressedRollout(child, childLines);
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const db = freshDb();
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    writeFileSync(first, zstdCompressSync(bytes));
    writeFileSync(second, zstdCompressSync(bytes));
    unlinkSync(plain);
    const plan = run([plain, first, second]);
    assert.equal(plan.incompleteProviders.has('codex'), false);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='unique child archive' AND agent_id=?")
      .get('codex:duplicate-root-child').n, 1);
    assert.equal(run().incompleteProviders.has('codex'), false);
  } finally { db.close(); }
});

test('adding a duplicate root retains a missing historical child and its cursor', () => {
  const root = makeTempDir('obelisk-codex-missing-child-alias-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a.jsonl.zst');
  const alias = join(dir, 'b.jsonl.zst');
  const child = join(dir, 'child.jsonl.zst');
  writeCompressedRollout(first);
  const childLines = sampleRolloutLines();
  childLines[0] = { ...childLines[0], payload: { ...META, id: 'missing-child',
    source: { subagent: { thread_spawn: { parent_thread_id: META.id } } } } };
  childLines[1].payload.message = 'unique missing child';
  writeCompressedRollout(child, childLines);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = () => {
    const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const cursor = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(child);
    unlinkSync(child);
    run();
    writeFileSync(alias, readFileSync(first));
    assert.equal(run().incompleteProviders.has('codex'), true);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='unique missing child'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'missing'").get().n, 1);
    assert.deepEqual(db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(child), cursor);
  } finally { db.close(); }
});

test('removing a duplicate retains a missing historical child until it can be replayed', () => {
  const root = makeTempDir('obelisk-codex-missing-child-remove-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a.jsonl.zst');
  const alias = join(dir, 'b.jsonl.zst');
  const child = join(dir, 'child.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  writeCompressedRollout(first);
  writeFileSync(alias, readFileSync(first));
  const childLines = sampleRolloutLines();
  childLines[0] = { ...childLines[0], payload: { ...META, id: 'removed-alias-child',
    source: { subagent: { thread_spawn: { parent_thread_id: META.id } } } } };
  childLines[1].payload.message = 'retained child';
  writeCompressedRollout(child, childLines);
  const childBytes = readFileSync(child);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = () => {
    const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const cursor = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(child);
    unlinkSync(child);
    run();
    unlinkSync(alias);
    const independent = sampleRolloutLines();
    independent[0] = { ...independent[0], payload: { ...META, id: 'remove-independent' } };
    independent[1].payload.message = 'healthy remove';
    writeCompressedRollout(healthy, independent);
    assert.equal(run().incompleteProviders.has('codex'), true);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='retained child'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'retained'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='healthy remove'").get().n, 1);
    assert.deepEqual(db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(child), cursor);
    writeFileSync(child, childBytes);
    assert.equal(run().incompleteProviders.has('codex'), false);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='retained child'").get().n, 1);
  } finally { db.close(); }
});

test('legacy empty archives upgrade while an independent archive is indexed', () => {
  const root = makeTempDir('obelisk-codex-legacy-empty-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const empty = join(dir, 'empty.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  writeFileSync(empty, zstdCompressSync(Buffer.alloc(0)));
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(empty).cursor;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursor.replace(/:codex-zst-meta-v1:[^:]+/, ''), empty);
    writeCompressedRollout(healthy);
    assert.equal(run([healthy]).incompleteProviders.has('codex'), false);
    const upgraded = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(empty).cursor;
    assert.match(upgraded, /:codex-zst-meta-v1:/);
    assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'hello'").get().n, 1);
    assert.equal(run().items.length, 0);
  } finally { db.close(); }
});

test('legacy archive identity upgrade also publishes session index metadata', () => {
  const root = makeTempDir('obelisk-codex-legacy-index-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const archive = join(dir, 'root.jsonl.zst');
  const child = join(dir, 'child.jsonl.zst');
  const sessionIndex = join(root, 'session_index.jsonl');
  writeCompressedRollout(archive);
  const childLines = sampleRolloutLines();
  childLines[0] = { ...childLines[0], payload: { ...META, id: 'index-child',
    source: { subagent: { thread_spawn: { parent_thread_id: META.id } } } } };
  writeCompressedRollout(child, childLines);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const before = db.prepare('SELECT message_count FROM sessions WHERE id=?').get(`codex:${META.id}`).message_count;
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(archive).cursor;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursor.replace(/:codex-zst-meta-v1:[^:]+/, ''), archive);
    writeFileSync(sessionIndex, JSON.stringify({ id: META.id, thread_name: 'Manual title', updated_at: '2026-06-11T12:00:00Z' }) + '\n');
    assert.equal(run([sessionIndex]).incompleteProviders.has('codex'), false);
    const row = db.prepare('SELECT title, ended_at, message_count FROM sessions WHERE id=?').get(`codex:${META.id}`);
    assert.equal(row.title, 'Manual title');
    assert.equal(row.ended_at, '2026-06-11T12:00:00.000Z');
    assert.equal(row.message_count, before);
    assert.equal(db.prepare('SELECT count(*) n FROM subagents WHERE session_id=?').get(`codex:${META.id}`).n, 1);
    assert.match(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(archive).cursor, /:codex-zst-meta-v1:/);
    assert.equal(run().items.length, 0);
  } finally { db.close(); }
});

test('unreadable legacy archive retains history while a notified independent archive advances', t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
  const root = makeTempDir('obelisk-codex-legacy-denied-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a.jsonl.zst');
  const alias = join(dir, 'b.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  const conflict = join(dir, 'conflict.jsonl.zst');
  writeCompressedRollout(first);
  writeFileSync(alias, readFileSync(first));
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(alias).cursor;
    const stripped = cursor.replace(/:codex-zst-meta-v1:[^:]+/, '');
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(stripped, alias);
    fs.chmodSync(alias, 0);
    const lines = sampleRolloutLines();
    lines[0] = { ...lines[0], payload: { ...META, id: 'denied-independent' } };
    lines[1].payload.message = 'independent permission';
    writeCompressedRollout(healthy, lines);
    const plan = run([healthy]);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.ok(plan.inventoryIssues.some(issue => issue.path === alias && /EACCES/.test(issue.error)));
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='independent permission'").get().n, 1);
    assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(alias).cursor, stripped);
    const conflictingLines = sampleRolloutLines();
    conflictingLines[1].payload.message = 'unsafe conflicting root';
    writeCompressedRollout(conflict, conflictingLines);
    assert.equal(run([conflict]).incompleteProviders.has('codex'), true);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='unsafe conflicting root'").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
  } finally { fs.chmodSync(alias, 0o600); db.close(); }
});

test('unreadable legacy archive does not block independent session index metadata', t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
  const root = makeTempDir('obelisk-codex-denied-metadata-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const denied = join(dir, 'denied.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  const native = join(dir, 'native.jsonl.zst');
  const child = join(dir, 'healthy-child.jsonl.zst');
  const sessionIndex = join(root, 'session_index.jsonl');
  writeCompressedRollout(denied);
  const lines = sampleRolloutLines();
  lines[0] = { ...lines[0], payload: { ...META, id: 'healthy-metadata' } };
  lines[1].payload.message = 'healthy metadata';
  writeCompressedRollout(healthy, lines);
  const nativeLines = sampleRolloutLines();
  nativeLines[0] = { ...nativeLines[0], payload: { ...META, id: 'native-metadata' } };
  nativeLines.splice(1, 0, { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z',
    payload: { type: 'thread_name_updated', thread_name: 'Native title' } });
  writeCompressedRollout(native, nativeLines);
  const childLines = structuredClone(lines);
  childLines[0].payload.id = 'healthy-metadata-child';
  childLines[0].payload.source = { subagent: { thread_spawn: { parent_thread_id: 'healthy-metadata' } } };
  childLines[1].payload.message = 'healthy metadata child';
  writeCompressedRollout(child, childLines);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const before = db.prepare('SELECT message_count, jsonl_path FROM sessions WHERE id=?').get('codex:healthy-metadata');
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor;
    const stripped = cursor.replace(/:codex-zst-meta-v1:[^:]+/, '');
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(stripped, denied);
    fs.chmodSync(denied, 0);
    writeFileSync(sessionIndex, [
      JSON.stringify({ id: 'healthy-metadata', thread_name: 'Independent title', updated_at: '2026-06-11T12:00:00Z' }),
      JSON.stringify({ id: 'native-metadata', thread_name: 'Ignored title', updated_at: '2026-06-11T12:00:00Z' }),
      '',
    ].join('\n'));
    const plan = run([sessionIndex]);
    assert.ok(plan.inventoryIssues.some(issue => issue.path === denied && /EACCES/.test(issue.error)));
    const row = db.prepare('SELECT title, ended_at, message_count, jsonl_path FROM sessions WHERE id=?').get('codex:healthy-metadata');
    assert.equal(row.title, 'Independent title');
    assert.equal(row.ended_at, '2026-06-11T12:00:00.000Z');
    assert.equal(row.message_count, before.message_count);
    assert.equal(row.jsonl_path, before.jsonl_path);
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id=?').get('codex:native-metadata').title, 'Native title');
    assert.equal(db.prepare('SELECT count(*) n FROM subagents WHERE session_id=?').get('codex:healthy-metadata').n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'healthy'").get().n, 2);
    assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor, stripped);
    fs.chmodSync(denied, 0o600);
    run();
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id=?').get('codex:healthy-metadata').title, 'Independent title');
  } finally { fs.chmodSync(denied, 0o600); db.close(); }
});

for (const mode of ['normal', 'strict']) for (const format of ['plain', 'compressed']) {
  test(`independent ${format} metadata survives an unreadable archive in ${mode} mode`, t => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
    const root = makeTempDir('obelisk-independent-metadata-');
    const dir = join(root, 'sessions');
    mkdirSync(dir);
    const denied = join(dir, 'denied.jsonl.zst');
    const healthy = join(dir, format === 'plain' ? 'healthy.jsonl' : 'healthy.jsonl.zst');
    const native = join(dir, format === 'plain' ? 'native.jsonl' : 'native.jsonl.zst');
    const index = join(root, 'session_index.jsonl');
    writeCompressedRollout(denied);
    const lines = sampleRolloutLines();
    lines[0] = { ...lines[0], payload: { ...META, id: 'independent-metadata' } };
    lines[1].payload.message = 'independent searchable';
    const nativeLines = structuredClone(lines);
    nativeLines[0].payload.id = 'independent-native';
    nativeLines.splice(1, 0, { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'thread_name_updated', thread_name: 'Native title' } });
    const write = format === 'plain' ? writePlainRollout : writeCompressedRollout;
    write(healthy, lines);
    write(native, nativeLines);
    const db = freshDb();
    const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
    const run = changedPaths => {
      const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: mode });
      db.exec('BEGIN');
      try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
      return plan;
    };
    try {
      run();
      const before = db.prepare('SELECT message_count, jsonl_path FROM sessions WHERE id=?').get('codex:independent-metadata');
      const healthyCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(healthy).cursor;
      const deniedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor.replace(/:codex-zst-meta-v1:[^:]+/, '');
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(deniedCursor, denied);
      const messages = db.prepare('SELECT count(*) n FROM messages').get().n;
      fs.chmodSync(denied, 0);
      writeFileSync(index, [
        JSON.stringify({ id: 'independent-metadata', thread_name: 'Independent title', updated_at: '2026-06-11T12:00:00Z' }),
        JSON.stringify({ id: 'independent-native', thread_name: 'Ignored title', updated_at: '2026-06-11T12:00:00Z' }), '',
      ].join('\n'));
      const plan = run([index]);
      assert.ok(plan.inventoryIssues.some(issue => issue.path === denied && /EACCES/.test(issue.error)));
      const row = db.prepare('SELECT title, ended_at, message_count, jsonl_path FROM sessions WHERE id=?').get('codex:independent-metadata');
      assert.equal(row.title, 'Independent title');
      assert.equal(row.ended_at, '2026-06-11T12:00:00.000Z');
      assert.equal(row.message_count, before.message_count);
      assert.equal(row.jsonl_path, before.jsonl_path);
      assert.equal(db.prepare('SELECT title FROM sessions WHERE id=?').get('codex:independent-native').title, 'Native title');
      assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, messages);
      assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'searchable'").get().n, 2);
      assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'hello'").get().n, 1);
      assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(healthy).cursor, healthyCursor);
      assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor, deniedCursor);
      fs.chmodSync(denied, 0o600);
      run();
      assert.equal(db.prepare('SELECT title FROM sessions WHERE id=?').get('codex:independent-metadata').title, 'Independent title');
    } finally { fs.chmodSync(denied, 0o600); db.close(); }
  });
}

test('metadata-only refresh rejects a source changed after planning', t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
  const root = makeTempDir('obelisk-codex-metadata-race-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const denied = join(dir, 'denied.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  const sessionIndex = join(root, 'session_index.jsonl');
  writeCompressedRollout(denied);
  const lines = sampleRolloutLines();
  lines[0] = { ...lines[0], payload: { ...META, id: 'race-metadata' } };
  lines[1].payload.message = 'before metadata race';
  writeCompressedRollout(healthy, lines);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const apply = plan => {
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  try {
    apply(createProviderIndexPlan(db, registry, { readMode: 'strict' }));
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursor.replace(/:codex-zst-meta-v1:[^:]+/, ''), denied);
    fs.chmodSync(denied, 0);
    writeFileSync(sessionIndex, JSON.stringify({ id: 'race-metadata', thread_name: 'Index title' }) + '\n');
    const plan = createProviderIndexPlan(db, registry, { changedPaths: [sessionIndex], readMode: 'strict' });
    assert.ok(plan.items.some(item => item.unit.key === healthy));
    lines[1].payload.message = 'changed after metadata plan';
    writeCompressedRollout(healthy, lines);
    assert.throws(() => apply(plan), /changed during metadata refresh/);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='before metadata race'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='changed after metadata plan'").get().n, 0);
  } finally { fs.chmodSync(denied, 0o600); db.close(); }
});

for (const mode of ['normal', 'strict']) for (const mutation of ['rewrite', 'remove', 'replace']) {
  test(`plain metadata rejects ${mutation} after planning in ${mode} mode`, t => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
    const root = makeTempDir('obelisk-plain-metadata-race-');
    const dir = join(root, 'sessions');
    mkdirSync(dir);
    const denied = join(dir, 'denied.jsonl.zst');
    const healthy = join(dir, 'healthy.jsonl');
    const index = join(root, 'session_index.jsonl');
    writeCompressedRollout(denied);
    const lines = sampleRolloutLines();
    lines[0] = { ...lines[0], payload: { ...META, id: 'plain-metadata-race' } };
    lines[1].payload.message = 'original plain race';
    writePlainRollout(healthy, lines);
    const db = freshDb();
    const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
    const apply = plan => {
      db.exec('BEGIN');
      try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    };
    try {
      apply(createProviderIndexPlan(db, registry, { readMode: mode }));
      const original = readFileSync(healthy);
      const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(healthy).cursor;
      const deniedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor;
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(deniedCursor.replace(/:codex-zst-meta-v1:[^:]+/, ''), denied);
      fs.chmodSync(denied, 0);
      writeFileSync(index, JSON.stringify({ id: 'plain-metadata-race', thread_name: 'Index title' }) + '\n');
      const plan = createProviderIndexPlan(db, registry, { changedPaths: [index], readMode: mode });
      assert.ok(plan.items.some(item => item.unit.key === healthy));
      if (mutation === 'remove') unlinkSync(healthy);
      if (mutation === 'replace') {
        const replacement = join(dir, 'replacement.tmp');
        writeFileSync(replacement, original);
        fs.renameSync(replacement, healthy);
      }
      if (mutation === 'rewrite') {
        lines[1].payload.message = 'changed plain race';
        writePlainRollout(healthy, lines);
      }
      assert.throws(() => apply(plan), /metadata refresh|ENOENT/);
      assert.equal(db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'original'").get().n, 1);
      assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='changed plain race'").get().n, 0);
      assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(healthy).cursor, cursor);
      fs.chmodSync(denied, 0o600);
      if (mutation === 'remove') writeFileSync(healthy, original);
      apply(createProviderIndexPlan(db, registry, { changedPaths: [healthy, index], readMode: mode }));
      const expected = mutation === 'rewrite' ? 'changed plain race' : 'original plain race';
      assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE text=?').get(expected).n, 1);
    } finally { fs.chmodSync(denied, 0o600); db.close(); }
  });
}

test('plain metadata is not released when its checkpoint identity is inconsistent', t => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('chmod cannot enforce read denial');
  const root = makeTempDir('obelisk-plain-metadata-identity-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const denied = join(dir, 'denied.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl');
  const index = join(root, 'session_index.jsonl');
  writeCompressedRollout(denied);
  const lines = sampleRolloutLines();
  lines[0] = { ...lines[0], payload: { ...META, id: 'inconsistent-identity' } };
  writePlainRollout(healthy, lines);
  const db = freshDb();
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  try {
    const initial = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    indexProviderPlanStrict({ db, plan: initial });
    db.exec('COMMIT');
    const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(healthy).cursor;
    const parts = cursor.split(':');
    const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
    state.sourceInode = (BigInt(state.sourceInode) + 1n).toString();
    parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), healthy);
    const deniedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(denied).cursor;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(deniedCursor.replace(/:codex-zst-meta-v1:[^:]+/, ''), denied);
    fs.chmodSync(denied, 0);
    writeFileSync(index, JSON.stringify({ id: 'inconsistent-identity', thread_name: 'Unsafe title' }) + '\n');
    const plan = createProviderIndexPlan(db, registry, { changedPaths: [index], readMode: 'strict' });
    assert.equal(plan.items.some(item => item.unit.key === healthy), false);
    assert.equal(db.prepare('SELECT title FROM sessions WHERE id=?').get('codex:inconsistent-identity').title, null);
  } finally { fs.chmodSync(denied, 0o600); db.close(); }
});

for (const [phase, code] of [['early', 'ENOENT'], ['final', 'ENOENT'], ['early', 'EACCES'], ['final', 'EACCES']]) test(`a proof ${phase} check reporting ${code} retains history and permits an independent archive`, async t => {
  const root = makeTempDir('obelisk-codex-proof-disappears-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a.jsonl.zst');
  const alias = join(dir, 'b.jsonl.zst');
  const healthy = join(dir, 'healthy.jsonl.zst');
  writeCompressedRollout(first);
  writeFileSync(alias, readFileSync(first));
  let removeAtProof = false;
  const fsMock = t.mock.module('node:fs', { namedExports: { ...namedExportsOf(fs), statSync: (path, options) => {
    const stack = removeAtProof && path === first ? new Error().stack : '';
    if (stack && (phase === 'early' ? stack.includes('codexCursorSignatureDiffers') && stack.includes('Array.map') : stack.includes('Array.every'))) {
      removeAtProof = false;
      if (code === 'EACCES') throw Object.assign(new Error('EACCES: permission denied'), { code });
      unlinkSync(first);
    }
    return statSync(path, options);
  } } });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider } = await import(`../packages/core/src/providers/codex.ts?proof-disappears-${phase}-${code}`);
  const db = freshDb();
  const registry = createProviderRegistry([mockProvider({ rootDir: root })]);
  const run = () => {
    const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const lines = sampleRolloutLines();
    lines[0] = { ...lines[0], payload: { ...META, id: 'proof-independent' } };
    lines[1].payload.message = 'independent proof';
    writeCompressedRollout(healthy, lines);
    removeAtProof = true;
    const plan = run();
    assert.equal(removeAtProof, false);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.ok(plan.inventoryIssues.some(issue => issue.error.includes(code)));
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='independent proof'").get().n, 1);
    assert.equal(run().incompleteProviders.has('codex'), false);
  } finally { db.close(); }
});

test('conflicting compressed roots are not published in a fresh index', () => {
  const root = makeTempDir('obelisk-codex-conflicting-root-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  writeCompressedRollout(join(dir, 'a-root.jsonl.zst'));
  const lines = sampleRolloutLines();
  lines[1].payload.message = 'conflicting root';
  writeCompressedRollout(join(dir, 'b-root.jsonl.zst'), lines);
  const unrelated = sampleRolloutLines();
  unrelated[0] = { ...unrelated[0], payload: { ...META, id: 'unrelated-root' } };
  unrelated[1].payload.message = 'unrelated history';
  writeCompressedRollout(join(dir, 'c-root.jsonl.zst'), unrelated);
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const db = freshDb();
  try {
    const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='unrelated history'").get().n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM sessions WHERE id=?').get(`codex:${META.id}`).n, 0);
  } finally { db.close(); }
});

test('a new conflicting compressed root retains the indexed root in changed-path mode', () => {
  const root = makeTempDir('obelisk-codex-conflicting-increment-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a-root.jsonl.zst');
  const second = join(dir, 'b-root.jsonl.zst');
  writeCompressedRollout(first);
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const db = freshDb();
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const lines = sampleRolloutLines();
    lines[1].payload.message = 'conflicting root';
    writeCompressedRollout(second, lines);
    const plan = run([second]);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='conflicting root'").get().n, 0);
  } finally { db.close(); }
});

test('verified duplicate roots converge, retain history on divergence, and switch representative', () => {
  const root = makeTempDir('obelisk-codex-duplicate-lifecycle-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'a-root.jsonl.zst');
  const second = join(dir, 'b-root.jsonl.zst');
  const bytes = Buffer.from(sampleRolloutLines().map(JSON.stringify).join('\n') + '\n');
  writeFileSync(first, zstdCompressSync(bytes));
  writeFileSync(second, zstdCompressSync(bytes, { params: { [zlibConstants.ZSTD_c_compressionLevel]: 7 } }));
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const db = freshDb();
  const plan = changedPaths => createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
  const apply = value => {
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan: value }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  try {
    apply(plan());
    assert.equal(db.prepare('SELECT jsonl_path FROM sessions').get().jsonl_path, first);
    assert.equal(plan().items.length, 0, 'verified unchanged archives need no replay');
    assert.equal(plan().items.length, 0);
    for (const row of db.prepare('SELECT jsonl_path, cursor FROM index_state').all()) {
      if (row.cursor === null) continue;
      const [base, encoded] = row.cursor.split(':codex-zst-meta-v1:');
      if (!encoded) continue;
      const [metaText, store] = encoded.split(':codex-store-v1:');
      const meta = JSON.parse(Buffer.from(metaText, 'base64url').toString());
      delete meta.duplicateProof;
      const cursor = `${base}:codex-zst-meta-v1:${Buffer.from(JSON.stringify(meta)).toString('base64url')}`
        + (store ? `:codex-store-v1:${store}` : '');
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursor, row.jsonl_path);
    }
    const legacy = plan();
    assert.equal(legacy.items.length, 2, 'legacy checkpoints require one group verification');
    apply(legacy);
    assert.equal(plan().items.length, 0, 'verified legacy group converges');
    for (const row of db.prepare('SELECT jsonl_path, cursor FROM index_state').all()) {
      if (!row.cursor?.includes(':codex-zst-meta-v1:')) continue;
      const [base, rest] = row.cursor.split(':codex-zst-meta-v1:');
      const store = rest.split(':codex-store-v1:')[1];
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(
        base + (store ? `:codex-store-v1:${store}` : ''), row.jsonl_path,
      );
    }
    const opaqueLegacy = plan();
    assert.equal(opaqueLegacy.items.length, 2, 'legacy archives without identity metadata require verification');
    apply(opaqueLegacy);
    assert.equal(plan().items.length, 0, 'opaque legacy group converges after verification');
    const lines = sampleRolloutLines();
    lines[1].payload.message = 'divergent root';
    writeCompressedRollout(second, lines);
    const conflict = plan([second]);
    assert.equal(conflict.incompleteProviders.has('codex'), true);
    apply(conflict);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='divergent root'").get().n, 0);
    writeFileSync(second, zstdCompressSync(bytes));
    const pending = plan([second]);
    writeFileSync(second, zstdCompressSync(Buffer.concat([bytes, Buffer.from(' ')])));
    assert.throws(() => apply(pending), /changed during family publication/);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    writeFileSync(second, zstdCompressSync(bytes));
    apply(plan([second]));
    unlinkSync(first);
    const moved = plan([first]);
    assert.equal(moved.incompleteProviders.has('codex'), false);
    apply(moved);
    assert.equal(db.prepare('SELECT jsonl_path FROM sessions').get().jsonl_path, second);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
  } finally { db.close(); }
});

test('opaque legacy archives are identified once even on a single-path notification', () => {
  const root = makeTempDir('obelisk-codex-opaque-mixed-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const first = join(dir, 'unrelated-name-one.jsonl.zst');
  const second = join(dir, 'unrelated-name-two.jsonl.zst');
  const third = join(dir, 'unrelated-name-three.jsonl.zst');
  writeCompressedRollout(first);
  writeCompressedRollout(second);
  const other = sampleRolloutLines();
  other[0] = { ...other[0], payload: { ...META, id: 'different-session' } };
  other[1].payload.message = 'independent archive';
  writeCompressedRollout(third, other);
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  const db = freshDb();
  const plan = changedPaths => createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
  const apply = value => {
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan: value }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  try {
    apply(plan());
    for (const path of [second, third]) {
      const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor;
      const [base, rest] = cursor.split(':codex-zst-meta-v1:');
      const store = rest.split(':codex-store-v1:')[1];
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(
        base + (store ? `:codex-store-v1:${store}` : ''), path,
      );
    }
    const upgrade = plan([second]);
    assert.equal(upgrade.incompleteProviders.has('codex'), false);
    assert.equal(upgrade.items.length, 3);
    const before = readFileSync(third);
    writeCompressedRollout(third, sampleRolloutLines());
    assert.throws(() => apply(upgrade), /changed during identity verification/);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='independent archive'").get().n, 1);
    writeFileSync(third, before);
    apply(plan([second, third]));
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 2);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='hello codex'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='independent archive'").get().n, 1);
    assert.equal(plan().items.length, 0);
    assert.equal(plan().items.length, 0);
    const lastCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(third).cursor;
    const [base, rest] = lastCursor.split(':codex-zst-meta-v1:');
    const store = rest.split(':codex-store-v1:')[1];
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(
      base + (store ? `:codex-store-v1:${store}` : ''), third,
    );
    writeFileSync(third, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]));
    const unreadable = plan([third]);
    assert.equal(unreadable.incompleteProviders.has('codex'), true);
    assert.equal(unreadable.items.length, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM messages WHERE text='independent archive'").get().n, 1);
  } finally { db.close(); }
});

test('Plain to Compressed to Resumed Plaintext atomically preserves unchanged child contributors', () => {
  const root = makeTempDir('obelisk-codex-archive-family-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const bytes = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url));
  const lines = bytes.toString().trimEnd().split('\n').map(JSON.parse);
  const parentId = lines[0].payload.id;
  const sessionId = `codex:${parentId}`;
  const childLines = structuredClone(lines);
  childLines[0].payload.id = 'archive-child';
  childLines[0].payload.source = { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } };
  const plain = join(dir, 'a-root.jsonl');
  const archive = `${plain}.zst`;
  const child = join(dir, 'z-child.jsonl');
  writeFileSync(plain, bytes);
  writeFileSync(child, childLines.map(JSON.stringify).join('\n') + '\n');
  const provider = createCodexProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const db = freshDb();
  const projection = () => ['messages', 'tool_calls', 'tool_results', 'subagents'].map(table =>
    JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))));
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const initial = projection();
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE session_id=?').get(sessionId).n, 80);
    writeFileSync(archive, zstdCompressSync(bytes));
    unlinkSync(plain);
    const childBytes = readFileSync(child);
    writeFileSync(child, '');
    const incomplete = run([plain, archive, child]);
    assert.ok(incomplete.incompleteProviders.has('codex'));
    assert.equal(incomplete.items.some(item => item.unit.sessionId === sessionId), false);
    assert.deepEqual(projection(), initial, 'unreadable old contributor identity withholds root replacement');
    writeFileSync(plain, bytes);
    unlinkSync(archive);
    const pendingResume = run([plain, archive]);
    assert.ok(pendingResume.incompleteProviders.has('codex'));
    assert.deepEqual(projection(), initial, 'deferred compression followed by plaintext restoration still retains children');
    writeFileSync(archive, zstdCompressSync(bytes));
    unlinkSync(plain);
    writeFileSync(child, childBytes);
    const badChildPlan = createProviderIndexPlan(db, registry, { changedPaths: [plain, archive, child], readMode: 'strict' });
    writeFileSync(child, 'invalid completed line\n');
    db.exec('BEGIN');
    assert.throws(() => indexProviderPlanStrict({ db, plan: badChildPlan }), /complete stable snapshot/);
    db.exec('ROLLBACK');
    assert.deepEqual(projection(), initial, 'unidentifiable child parsing cannot commit a root-only projection');
    writeFileSync(child, Buffer.concat([childBytes, Buffer.from('{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,\n')]));
    const compressed = run([plain, archive, child]);
    assert.equal(compressed.items.length, 1);
    assert.ok(compressed.items[0].unit.atomicGroup);
    assert.deepEqual(projection(), initial, 'a torn line in a child rollout is skipped without blocking archive replacement');
    writeFileSync(child, childBytes);
    run([child]);
    assert.deepEqual(projection(), initial);
    writeFileSync(plain, bytes); // upstream materializes into a new inode
    unlinkSync(archive);
    const resumedPlan = createProviderIndexPlan(db, registry, { changedPaths: [plain, archive], readMode: 'strict' });
    assert.equal(resumedPlan.items.length, 1);
    writeFileSync(child, '');
    db.exec('BEGIN');
    assert.throws(() => indexProviderPlanStrict({ db, plan: resumedPlan }), /complete stable snapshot/);
    db.exec('ROLLBACK');
    assert.deepEqual(projection(), initial, 'identity lost after census cannot commit a partial family');
    writeFileSync(child, childBytes);
    const failing = { ...provider, *parse(unit, cursor) {
      if (unit.key === child || unit.meta?.members?.some(m => m.path === child)) {
        // Yield a root delete-session mid-transaction before throwing to prove transaction rollback preserves both root & child rows!
        yield { kind: 'delete-session', sessionId };
        throw new Error('injected child source failure');
      }
      return yield* provider.parse(unit, cursor);
    } };
    const failingPlan = { ...resumedPlan, items: resumedPlan.items.map(item => ({ ...item, provider: failing })) };
    db.exec('BEGIN');
    assert.throws(() => indexProviderPlanStrict({ db, plan: failingPlan }), /injected child source failure/);
    db.exec('ROLLBACK');
    assert.deepEqual(projection(), initial, 'failed family publication retains root and child tool/message rows');
    run([plain, archive]);
    assert.deepEqual(projection(), initial);
    // Append another captured event shape with distinct text after restoration.
    const appended = structuredClone(lines.find(row => row.type === 'event_msg' && row.payload.type === 'user_message'));
    appended.payload.message = 'archive-resume-append';
    appended.timestamp = '2026-11-09T12:00:00Z';
    writeFileSync(plain, Buffer.concat([bytes, Buffer.from(JSON.stringify(appended) + '\n')]));
    run([plain]);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE session_id=? AND agent_id IS NOT NULL').get(sessionId).n, 40);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE text=?').get('archive-resume-append').n, 1);
    assert.equal(db.prepare('SELECT count(*) n FROM subagents').get().n, 1);
  } finally { db.close(); }
});

test('reused rollout inode with newer birthtime retains family while child is unavailable', async t => {
  const root = makeTempDir('obelisk-codex-reused-root-');
  const dir = join(root, 'sessions');
  mkdirSync(dir);
  const bytes = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url));
  const lines = bytes.toString().trimEnd().split('\n').map(JSON.parse);
  const parentId = lines[0].payload.id;
  const sessionId = `codex:${parentId}`;
  const childLines = structuredClone(lines);
  childLines[0].payload.id = 'reused-inode-child';
  childLines[0].payload.source = { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } };
  const plain = join(dir, 'a-root.jsonl');
  const child = join(dir, 'z-child.jsonl');
  writeFileSync(plain, bytes);
  const childBytes = Buffer.from(childLines.map(JSON.stringify).join('\n') + '\n');
  writeFileSync(child, childBytes);
  let reusedBirthtimeNs = null;
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      ...namedExportsOf(fs),
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (target !== plain || !options?.bigint) return result;
        return Object.assign(result, {
          ino: 777n,
          birthtimeNs: reusedBirthtimeNs ?? result.birthtimeNs,
          birthtimeMs: Number((reusedBirthtimeNs ?? result.birthtimeNs) / 1_000_000n),
        });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider } = await import('../packages/core/src/providers/codex.ts?reused-root-birthtime');
  const db = freshDb();
  const provider = mockProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const projection = () => ['messages', 'tool_calls', 'tool_results', 'subagents'].map(table =>
    JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))));
  const run = changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
  try {
    run();
    const initial = projection();
    const before = statSync(plain, { bigint: true });
    reusedBirthtimeNs = before.birthtimeNs + 1_000_000_000n;
    writeFileSync(plain, bytes);
    writeFileSync(child, '');
    const pending = run([plain]);
    assert.ok(pending.incompleteProviders.has('codex'));
    assert.equal(pending.items.some(item => item.unit.sessionId === sessionId), false);
    assert.deepEqual(projection(), initial, 'root replacement retains the previously indexed family');
    writeFileSync(child, childBytes);
    const settled = run([plain, child]);
    assert.equal(settled.items.length, 1);
    assert.ok(settled.items[0].unit.atomicGroup);
    assert.equal(settled.incompleteProviders.has('codex'), false);
    assert.deepEqual(projection(), initial);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE session_id=?').get(sessionId).n, 80);
  } finally { db.close(); }
});


/** Compress one frame, optionally with a checksum, optionally spoiling that checksum. */
function checksummedFrame(buf, { spoil = false } = {}) {
  const frame = zstdCompressSync(buf, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } });
  if (!spoil) return frame;
  const damaged = Buffer.from(frame);
  damaged[damaged.length - 1] ^= 0xff;
  return damaged;
}

function splitRolloutText(lines, at) {
  const parts = lines.map(l => JSON.stringify(l));
  return {
    head: Buffer.from(parts.slice(0, at).join('\n') + '\n', 'utf8'),
    tail: Buffer.from(parts.slice(at).join('\n') + '\n', 'utf8'),
  };
}

test('a damaged tail fails the read even after the callback stopped delivery', () => {
  const dir = makeTempDir('obelisk-codex-zst-damaged-tail-');
  const path = join(dir, 'rollout.jsonl.zst');
  const { head, tail } = splitRolloutText(sampleRolloutLines(), 3);
  writeFileSync(path, Buffer.concat([zstdCompressSync(head), checksummedFrame(tail, { spoil: true })]));

  const seen = [];
  assert.throws(
    () => readCodexLines(path, (line) => { seen.push(line); return false; }),
    /failed validation/,
  );
  assert.equal(seen.length, 1, 'the callback stops delivery, not validation');
});

test('a torn final frame is reported as incomplete, not as a partial success', () => {
  const dir = makeTempDir('obelisk-codex-zst-torn-tail-');
  const path = join(dir, 'rollout.jsonl.zst');
  const { head, tail } = splitRolloutText(sampleRolloutLines(), 3);
  const torn = checksummedFrame(tail);
  writeFileSync(path, Buffer.concat([zstdCompressSync(head), torn.subarray(0, torn.length - 1)]));

  const seen = [];
  assert.throws(
    () => readCodexLines(path, (line) => { seen.push(line); }),
    /Incomplete Zstandard Codex rollout/,
  );
  assert.deepEqual(seen, [], 'structure is decided before any line is handed out');
});

test('a structural tear is reported ahead of a checksum failure in an earlier frame', () => {
  const dir = makeTempDir('obelisk-codex-zst-double-damage-');
  const path = join(dir, 'rollout.jsonl.zst');
  const { head, tail } = splitRolloutText(sampleRolloutLines(), 3);
  const torn = zstdCompressSync(tail);
  writeFileSync(path, Buffer.concat([
    zstdCompressSync(head),
    checksummedFrame(tail, { spoil: true }),
    torn.subarray(0, torn.length - 1),
  ]));

  assert.throws(() => readCodexLines(path, () => {}), /Incomplete Zstandard Codex rollout/);
});

test('readCodexRolloutInfo keeps the first session identity apart from the guardian meta', () => {
  const dir = makeTempDir('obelisk-codex-rollout-info-');
  const firstId = '019e8951-3e7d-7343-a3e3-05bff48a317d';
  const secondId = '019e8951-3e7d-7343-a3e3-05bff48a9999';
  const subagentMeta = (id) => ({
    type: 'session_meta',
    timestamp: '2026-06-10T10:00:00Z',
    payload: {
      id,
      thread_source: 'subagent',
      source: { subagent: { thread_spawn: { parent_thread_id: '019e8951-3e7d-7343-a3e3-05bff4800000' } } },
    },
  });
  const path = join(dir, 'rollout.jsonl.zst');
  writeCompressedRollout(path, [
    subagentMeta(firstId),
    subagentMeta(secondId),
    { type: 'event_msg', payload: { model: 'codex-auto-review' } },
  ]);

  const info = readCodexRolloutInfo(path);
  assert.equal(info.meta.id, firstId);
  assert.equal(info.guardian.threadRawId, secondId);
  // Classification stops at the auto-review record, not at the meta it keeps.
  assert.equal(info.guardian.lineNum, 3);
});

test('a 64 MiB rollout is read and hashed inside a bounded resident set', { skip: process.platform !== 'linux' }, () => {
  const dir = makeTempDir('obelisk-codex-zst-memory-');
  const line = 'x'.repeat(1023);
  const count = 64 * 1024;
  const text = (line + '\n').repeat(count);
  const expectedHash = createHash('sha256');
  for (let i = 0; i < count; i++) expectedHash.update(line).update('\n');

  // A single frame and the same bytes split into 64 frames: the old reader
  // decoded every frame into an array and concatenated it, so both once grew
  // with the whole artifact.
  const single = join(dir, 'single.jsonl.zst');
  writeFileSync(single, zstdCompressSync(Buffer.from(text, 'utf8')));
  const chunkBytes = 1024 * 1024;
  const chunks = [];
  for (let at = 0; at < text.length; at += chunkBytes) {
    chunks.push(zstdCompressSync(Buffer.from(text.slice(at, at + chunkBytes), 'utf8')));
  }
  const many = join(dir, 'many.jsonl.zst');
  writeFileSync(many, Buffer.concat(chunks));

  const script = join(dir, 'probe.mjs');
  const readerUrl = new URL('../packages/core/src/parsing.ts', import.meta.url).pathname;
  writeFileSync(script, [
    `import { createHash } from 'node:crypto';`,
    `import { readFileSync } from 'node:fs';`,
    `import { readCodexLines } from ${JSON.stringify(readerUrl)};`,
    `let lines = 0;`,
    `const startKB = Number(/VmRSS:\\s+(\\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))[1]);`,
    `const hash = createHash('sha256');`,
    `readCodexLines(process.argv[2], (line) => { lines++; hash.update(line).update('\\n'); });`,
    `const hwmKB = Number(/VmHWM:\\s+(\\d+) kB/.exec(readFileSync('/proc/self/status', 'utf8'))[1]);`,
    `console.log(JSON.stringify({ lines, digest: hash.digest('hex'), hwmKB, startKB }));`,
  ].join('\n'));

  for (const path of [single, many]) {
    const result = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const { lines, digest, hwmKB, startKB } = JSON.parse(result.stdout);
    assert.equal(lines, count);
    assert.equal(digest, expectedHash.copy().digest('hex'), 'delivered lines match the source bytes');
    // Growth during the read rather than an absolute high-water mark: the module
    // graph alone differs between Node builds.
    assert.ok(hwmKB - startKB < 120_000, `the read grew the resident set by ${hwmKB - startKB} kB over a 64 MiB rollout`);
  }
});

test('a read started from inside a callback keeps its own workspace', () => {
  const dir = makeTempDir('obelisk-codex-zst-nested-');
  const outer = join(dir, 'outer.jsonl.zst');
  const inner = join(dir, 'inner.jsonl.zst');
  writeFileSync(outer, zstdCompressSync(Buffer.from('1\nOUTER\n', 'utf8')));
  writeFileSync(inner, zstdCompressSync(Buffer.from('2\nINNER\n', 'utf8')));

  const outerLines = [];
  const innerLines = [];
  readCodexLines(outer, (line) => {
    outerLines.push(line);
    if (outerLines.length === 1) {
      readCodexLines(inner, (nested) => { innerLines.push(nested); });
    }
  });

  assert.deepEqual(outerLines, ['1', 'OUTER']);
  assert.deepEqual(innerLines, ['2', 'INNER']);
});

test('a consumer exception propagates unchanged instead of becoming a validation error', () => {
  const dir = makeTempDir('obelisk-codex-zst-consumer-');
  const path = join(dir, 'rollout.jsonl.zst');
  writeCompressedRollout(path);
  assert.throws(() => readCodexLines(path, () => { throw new Error('consumer'); }), /consumer/);
});

test('a reader rejects a descriptor that is not the artifact it was asked for', () => {
  const dir = makeTempDir('obelisk-codex-zst-identity-');
  const wanted = join(dir, 'wanted.jsonl.zst');
  const other = join(dir, 'other.jsonl.zst');
  writeCompressedRollout(wanted);
  writeCompressedRollout(other, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { ...META, id: '019e8951-3e7d-7343-a3e3-05bff48a0001' } },
  ]);
  const wantedStat = fs.statSync(wanted, { bigint: true });

  const seen = [];
  assert.throws(
    () => readZstdLines(other, (line) => { seen.push(line); }, {
      verifyFd: (identity) => {
        if (identity.ino !== wantedStat.ino || identity.dev !== wantedStat.dev) {
          throw new Error('descriptor is not the artifact under test');
        }
      },
    }),
    /descriptor is not the artifact under test/,
  );
  assert.deepEqual(seen, []);
});

test('every scanned frame decodes to the same bytes with a one-shot decoder', () => {
  const dir = makeTempDir('obelisk-codex-zst-oracle-');
  const parts = [
    '{"type":"session_meta"}\n',
    `second frame, longer: ${'y'.repeat(3000)}\n`,
    'tail-without-newline',
  ];
  const path = join(dir, 'rollout.jsonl.zst');
  writeFileSync(path, Buffer.concat(parts.map((part) => zstdCompressSync(Buffer.from(part, 'utf8')))));
  const source = readFileSync(path);

  // The frames come from the scanner; the bytes they claim to cover are decoded
  // by Node's one-shot decoder, which shares no code with the reader.
  const scan = scanZstdFrames(source);
  assert.equal(scan.frames.length, parts.length);
  const decoded = Buffer.concat(scan.frames.map((frame) => zstdDecompressSync(source.subarray(frame.start, frame.end))));
  assert.equal(decoded.toString('utf8'), parts.join(''));

  const lines = [];
  readCodexLines(path, (line, terminated) => { lines.push([line, terminated]); });
  assert.deepEqual(lines, [
    ['{"type":"session_meta"}', true],
    [`second frame, longer: ${'y'.repeat(3000)}`, true],
    ['tail-without-newline', false],
  ]);
});

test('a decoder is never reused after the file changed under the read', () => {
  const dir = makeTempDir('obelisk-codex-zst-poison-');
  const changed = join(dir, 'changed.jsonl.zst');
  const other = join(dir, 'other.jsonl.zst');
  const firstFrame = zstdCompressSync(Buffer.from('first\n'));
  writeFileSync(changed, Buffer.concat([firstFrame, zstdCompressSync(Buffer.from('second\n'))]));
  // A longer frame: the scanned range now ends mid-frame, so the decoder is left
  // part-way through and must not be handed to the next artifact.
  const longer = Buffer.concat([
    firstFrame,
    zstdCompressSync(Buffer.from('second frame, rewritten while the read was open\n')),
  ]);
  writeFileSync(other, zstdCompressSync(Buffer.from('unchanged\n')));

  const seen = [];
  assert.throws(
    () => readCodexLines(changed, (line) => {
      seen.push(line);
      if (seen.length === 1) writeFileSync(changed, longer);
    }),
    (error) => error.name === 'RetryableSourceReadError'
      && /changed while it was being read/.test(error.message),
  );

  for (let attempt = 0; attempt < 2; attempt++) {
    const lines = [];
    readCodexLines(other, (line) => { lines.push(line); });
    assert.deepEqual(lines, ['unchanged'], `read ${attempt + 1} of an untouched artifact`);
  }
});

test('a same-size rewrite is rejected by the descriptor version fields', () => {
  const dir = makeTempDir('obelisk-codex-zst-version-');
  const changed = join(dir, 'changed.jsonl.zst');
  const firstFrame = zstdCompressSync(Buffer.from(`${'x'.repeat(100)}\n`));
  const original = Buffer.concat([firstFrame, zstdCompressSync(Buffer.from('old\n'))]);
  const rewritten = Buffer.concat([firstFrame, zstdCompressSync(Buffer.from('new\n'))]);
  // Same size and same frame boundaries, so only the version fields differ.
  assert.equal(rewritten.length, original.length);
  writeFileSync(changed, original);

  const seen = [];
  assert.throws(
    () => readCodexLines(changed, (line) => {
      seen.push(line);
      if (seen.length !== 1) return;
      writeFileSync(changed, rewritten);
      // The rewrite keeps the size, so the version fields carry the evidence. A
      // timestamp is set explicitly because a filesystem's own resolution decides
      // whether a same-size write moves it.
      const bumped = new Date(Date.now() + 5000);
      utimesSync(changed, bumped, bumped);
    }),
    (error) => error.name === 'RetryableSourceReadError'
      && /changed while it was being read/.test(error.message),
  );
  assert.ok(seen.length >= 1, 'the callback ran before the version check rejected the read');
});

test('a frame whose output exactly fills the decode block delivers every line once', () => {
  const dir = makeTempDir('obelisk-codex-zst-exact-');
  const line = 'y'.repeat(1023);
  const count = 1024; // 1024 x 1024 bytes: exactly one 1 MiB output block
  const text = (line + '\n').repeat(count);
  const path = join(dir, 'exact.jsonl.zst');
  writeFileSync(path, zstdCompressSync(Buffer.from(text, 'utf8')));

  const lines = [];
  readCodexLines(path, (value) => { lines.push(value); });
  assert.equal(lines.length, count);
  assert.equal(lines[0], line);
  assert.equal(lines[count - 1], line);
});

test('archive transition census skips unrelated unchanged .jsonl.zst archives while preserving target family and incomplete-inventory checks', async t => {
  const root = makeTempDir('obelisk-codex-zst-census-prune-');
  const dir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(dir, { recursive: true });

  const targetParentId = '019ed100-0000-7000-8000-000000000001';
  const targetChildId = '019ed100-0000-7000-8000-000000000002';
  const otherParentId = '019ed100-0000-7000-8000-000000000003';
  const otherChildId = '019ed100-0000-7000-8000-000000000004';
  const guardianId = '019ed100-0000-7000-8000-000000000005';
  const soloId = '019ed100-0000-7000-8000-000000000006';

  const targetPlain = join(dir, `rollout-${targetParentId}.jsonl`);
  const targetZst = `${targetPlain}.zst`;
  const targetChildZst = join(dir, `rollout-${targetChildId}.jsonl.zst`);
  const otherRootZst = join(dir, `rollout-${otherParentId}.jsonl.zst`);
  const otherChildZst = join(dir, `rollout-${otherChildId}.jsonl.zst`);
  const guardianZst = join(dir, `rollout-${guardianId}.jsonl.zst`);
  const soloPlain = join(dir, `rollout-${soloId}.jsonl`);
  const soloZst = `${soloPlain}.zst`;

  const makeLines = (id, extra = {}) => [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id, cwd: '/proj', cli_version: '1.0', ...extra } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: `prompt-${id}` } },
  ];

  const targetBytes = writePlainRollout(targetPlain, makeLines(targetParentId));
  writeCompressedRollout(targetChildZst, makeLines(targetChildId, {
    source: { subagent: { thread_spawn: { parent_thread_id: targetParentId, agent_role: 'worker' } } },
  }));
  writeCompressedRollout(otherRootZst, makeLines(otherParentId));
  writeCompressedRollout(otherChildZst, makeLines(otherChildId, {
    source: { subagent: { thread_spawn: { parent_thread_id: otherParentId, agent_role: 'worker' } } },
  }));
  writeCompressedRollout(guardianZst, makeLines(guardianId, {
    thread_source: 'subagent',
    source: { subagent: { other: 'guardian' } },
  }));
  const soloBytes = writePlainRollout(soloPlain, makeLines(soloId));

  const opened = [];
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      ...namedExportsOf(fs),
      openSync: (filePath, ...rest) => {
        opened.push(String(filePath));
        return fs.openSync(filePath, ...rest);
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider } = await import('../packages/core/src/providers/codex.ts?census-prune');

  const db = freshDb();
  const provider = mockProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const run = (changedPaths) => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };

  try {
    run();
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents').get().n, 2);

    // 1. Archive transition WITH subagents: must include targetChildZst atomically
    //    without opening any unrelated unchanged .jsonl.zst archive.
    writeFileSync(targetZst, zstdCompressSync(targetBytes));
    unlinkSync(targetPlain);
    opened.length = 0;
    const planWithChild = createProviderIndexPlan(db, registry, {
      changedPaths: [targetPlain, targetZst],
      readMode: 'strict',
    });
    assert.equal(planWithChild.incompleteProviders.size, 0);
    assert.deepEqual(
      planWithChild.items.map(item => item.unit.key),
      [targetZst],
      'transition plans the complete target family in one atomic root-tree unit',
    );
    assert.deepEqual(
      planWithChild.items[0].unit.meta.members.map(m => m.path).sort(),
      [targetChildZst, targetZst].sort(),
    );
    assert.ok(planWithChild.items[0].unit.atomicGroup);
    assert.equal(opened.includes(otherRootZst), false, 'unrelated root archive is not opened');
    assert.equal(opened.includes(otherChildZst), false, 'unrelated child archive is not opened');
    assert.equal(opened.includes(guardianZst), false, 'unrelated guardian archive is not opened');
    db.exec('BEGIN');
    indexProviderPlanStrict({ db, plan: planWithChild });
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id=?').get(`codex:${targetParentId}`).n, 1);

    // 2. Metadata-less legacy cursors need one identity pass before they can
    //    be excluded from a duplicate-root family, regardless of filenames.
    const otherRootRow = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(otherRootZst);
    const otherRootMetaB64 = otherRootRow.cursor.split(':codex-store-v1:')[0].split(':codex-zst-meta-v1:')[1];
    const otherChildEmbedded = JSON.parse(Buffer.from(otherRootMetaB64, 'base64url').toString('utf8')).treeMembers[otherChildZst];
    db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)')
      .run(otherChildZst, otherChildEmbedded);
    for (const legacyPath of [otherRootZst, otherChildZst, guardianZst]) {
      const row = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(legacyPath);
      const stripped = row.cursor.replace(/:codex-zst-meta-v1:[^:]+/, '');
      assert.equal(stripped.includes(':codex-zst-meta-v1:'), false);
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(stripped, legacyPath);
    }
    writeFileSync(soloZst, zstdCompressSync(soloBytes));
    unlinkSync(soloPlain);
    opened.length = 0;
    const soloPlan = createProviderIndexPlan(db, registry, {
      changedPaths: [soloPlain, soloZst],
      readMode: 'strict',
    });
    assert.equal(soloPlan.incompleteProviders.size, 0);
    assert.deepEqual(soloPlan.items.map(item => item.unit.key).sort(),
      [soloZst, otherRootZst, guardianZst].sort());
    db.exec('BEGIN');
    indexProviderPlanStrict({ db, plan: soloPlan });
    db.exec('COMMIT');
    db.prepare('DELETE FROM index_state WHERE jsonl_path=?').run(otherChildZst);
    for (const path of [otherRootZst, guardianZst]) {
      assert.match(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor, /:codex-zst-meta-v1:/);
    }
    opened.length = 0;
    const settled = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    assert.equal(settled.incompleteProviders.size, 0);
    assert.ok([otherRootZst, otherChildZst, guardianZst].every(path => !opened.includes(path)));
    writeFileSync(soloPlain, soloBytes);
    unlinkSync(soloZst);
    run([soloPlain, soloZst]);
    writeFileSync(soloZst, zstdCompressSync(soloBytes));
    unlinkSync(soloPlain);

    // 3. Fail-closed safety: a modified/corrupted file outside changedPaths is still
    //    detected during census and withholds root replacement.
    writeFileSync(otherRootZst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]));
    const unsafePlan = createProviderIndexPlan(db, registry, {
      changedPaths: [soloPlain, soloZst],
      readMode: 'strict',
    });
    assert.ok(unsafePlan.incompleteProviders.has('codex'));
    assert.equal(unsafePlan.items.some(item => item.unit.sessionId === `codex:${soloId}`), false);
  } finally {
    db.close();
  }
});

test('session_index.jsonl refresh updates unchanged compressed roots without decompressing archives', async t => {
  const root = makeTempDir('obelisk-codex-zst-session-index-');
  const dir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(dir, { recursive: true });

  const parentId = '019ed200-0000-7000-8000-000000000001';
  const nativeId = '019ed200-0000-7000-8000-000000000002';
  const childId = '019ed200-0000-7000-8000-000000000003';
  const guardianId = '019ed200-0000-7000-8000-000000000004';

  const parentZst = join(dir, `rollout-${parentId}.jsonl.zst`);
  const nativeZst = join(dir, `rollout-${nativeId}.jsonl.zst`);
  const childZst = join(dir, `rollout-${childId}.jsonl.zst`);
  const guardianZst = join(dir, `rollout-${guardianId}.jsonl.zst`);

  writeCompressedRollout(parentZst, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: parentId, cwd: '/proj', cli_version: '1.0' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'user_message', message: 'hello' } },
  ]);
  writeCompressedRollout(nativeZst, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: nativeId, cwd: '/proj', cli_version: '1.0' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'thread_name_updated', thread_name: 'Native Rollout Title' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'user_message', message: 'hi' } },
  ]);
  writeCompressedRollout(childZst, [
    {
      type: 'session_meta',
      timestamp: '2026-06-10T10:00:02Z',
      payload: { id: childId, cwd: '/proj', source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } } },
    },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'user_message', message: 'child' } },
  ]);
  writeCompressedRollout(guardianZst, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: guardianId, thread_source: 'subagent', source: { subagent: { other: 'guardian' } } } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'review' } },
  ]);

  const opened = [];
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      ...namedExportsOf(fs),
      openSync: (filePath, ...rest) => {
        opened.push(String(filePath));
        return fs.openSync(filePath, ...rest);
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider, createCodexParseMetrics: mockMetrics } = await import('../packages/core/src/providers/codex.ts?zst-session-index');

  const provider = mockProvider({ rootDir: root });
  const db = freshDb();
  const cursors = new Map();
  try {
    for (const unit of provider.discover({ lastCursor: () => null })) {
      cursors.set(unit.key, persist(db, unit, provider.parse(unit, null)));
    }

    const sessionIndexPath = join(root, 'session_index.jsonl');
    writeFileSync(sessionIndexPath, [
      JSON.stringify({ id: parentId, thread_name: 'Indexed Title', updated_at: '2026-06-10T12:00:00Z' }),
      JSON.stringify({ id: nativeId, thread_name: 'Ignored Over Native', updated_at: '2026-06-10T13:00:00Z' }),
      '',
    ].join('\n'));

    opened.length = 0;
    const units = provider.discover({
      lastCursor: key => cursors.get(key) ?? null,
      changedPaths: [sessionIndexPath],
    });
    assert.deepEqual(units.map(u => u.key).sort(), [nativeZst, parentZst].sort(), 'child and guardian archives are skipped');
    assert.equal(opened.some(p => p.endsWith('.jsonl.zst')), false, 'discovery opens zero compressed archives');

    for (const unit of units) {
      const metrics = mockMetrics();
      const prevCursor = cursors.get(unit.key);
      const nextCursor = persist(db, unit, provider.parse(unit, prevCursor, metrics));
      assert.equal(nextCursor, prevCursor, 'metadata-only refresh preserves cursor');
      assert.equal(metrics.sourceBytesRead, 0, 'metadata-only refresh reads zero archive bytes');
    }
    assert.equal(opened.some(p => p.endsWith('.jsonl.zst')), false, 'parse opens zero compressed archives');

    const parentRow = db.prepare('SELECT title, ended_at, message_count FROM sessions WHERE id=?').get(`codex:${parentId}`);
    assert.equal(parentRow.title, 'Indexed Title');
    assert.equal(parentRow.ended_at, '2026-06-10T12:00:00.000Z');
    assert.equal(parentRow.message_count, 1);
    const nativeRow = db.prepare('SELECT title, ended_at FROM sessions WHERE id=?').get(`codex:${nativeId}`);
    assert.equal(nativeRow.title, 'Native Rollout Title', 'native thread_name_updated wins over session_index');
    assert.equal(nativeRow.ended_at, '2026-06-10T13:00:00.000Z');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id=?').get(`codex:${parentId}`).n, 1);

    // Malformed, non-canonical base64url, duplicate-tag, and extra-key :codex-zst-meta-v1: suffixes
    // all fail closed in discovery and verified raw lookup.
    const origCursor = cursors.get(parentZst);
    const metaMatch = origCursor.match(/:codex-zst-meta-v1:([^:]+)/);
    assert.ok(metaMatch);
    const validB64 = metaMatch[1];
    const decodedObj = JSON.parse(Buffer.from(validB64, 'base64url').toString('utf8'));
    const extraKeyB64 = Buffer.from(JSON.stringify({ ...decodedObj, extra: true })).toString('base64url');
    // Flip the lowest unused padding bit on a 2-mod-4 base64url payload (non-canonical encoding)
    const emptyB64 = Buffer.from(JSON.stringify({ kind: 'empty' })).toString('base64url');
    const b64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIdx = b64Alphabet.indexOf(emptyB64[emptyB64.length - 1]);
    const nonCanonicalB64 = emptyB64.slice(0, -1) + b64Alphabet[lastIdx ^ 1];
    assert.notEqual(Buffer.from(nonCanonicalB64, 'base64url').toString('base64url'), nonCanonicalB64);

    const invalidCursors = [
      origCursor.replace(/:codex-zst-meta-v1:[^:]+/, ':codex-zst-meta-v1:!!!bad!!!'),
      origCursor.replace(/:codex-zst-meta-v1:[^:]+/, `:codex-zst-meta-v1:${nonCanonicalB64}`),
      origCursor.replace(/:codex-zst-meta-v1:[^:]+/, `:codex-zst-meta-v1:${extraKeyB64}`),
      origCursor.replace(/:codex-zst-meta-v1:[^:]+/, `:codex-zst-meta-v1:${validB64}:codex-zst-meta-v1:${validB64}`),
    ];
    for (const badCursor of invalidCursors) {
      const badUnits = provider.discover({
        lastCursor: key => (key === parentZst ? badCursor : (cursors.get(key) ?? null)),
      });
      assert.deepEqual(badUnits.map(u => u.key), [parentZst], 'invalid zst meta forces re-discovery');
      const badRaw = provider.raw({
        agentId: null,
        messageUuid: `codex:${parentId}:2`,
        session: { id: `codex:${parentId}`, jsonl_path: parentZst },
        cursor: badCursor,
      });
      assert.equal(badRaw, null, 'invalid zst meta fails closed in verified raw lookup');
    }
  } finally {
    db.close();
  }
});

test('device-shifted .jsonl.zst recovery verifies cached :codex-zst-meta-v1: thread identity and fails closed on mismatch', async t => {
  const root = makeTempDir('obelisk-codex-zst-dev-shift-');
  const dir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(dir, { recursive: true });

  const idA = '019ed300-0000-7000-8000-000000000001';
  const idB = '019ed300-0000-7000-8000-000000000002';
  const zstA = join(dir, `rollout-${idA}.jsonl.zst`);
  const zstB = join(dir, `rollout-${idB}.jsonl.zst`);

  writeCompressedRollout(zstA, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: idA, cwd: '/proj', cli_version: '1.0' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'alpha' } },
  ]);
  writeCompressedRollout(zstB, [
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: idB, cwd: '/proj', cli_version: '1.0' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'bravo' } },
  ]);

  let devOffset = 0n;
  const shiftStat = (st) => {
    if (devOffset === 0n) return st;
    if (typeof st.dev === 'bigint') {
      const shifted = Object.create(Object.getPrototypeOf(st));
      Object.defineProperties(shifted, Object.getOwnPropertyDescriptors(st));
      Object.defineProperty(shifted, 'dev', { value: st.dev + devOffset, configurable: true, enumerable: true });
      if (st.birthtimeNs === 0n) {
        Object.defineProperty(shifted, 'birthtimeNs', { value: 1_700_000_000_000_000_000n, configurable: true, enumerable: true });
        Object.defineProperty(shifted, 'birthtimeMs', { value: 1_700_000_000_000, configurable: true, enumerable: true });
      }
      return shifted;
    }
    return st;
  };
  const origStatSync = fs.statSync;
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      ...namedExportsOf(fs),
      statSync: (p, opts) => {
        const st = origStatSync(p, opts);
        if (String(p).startsWith(root) && opts?.bigint) {
          const base = st.birthtimeNs === 0n
            ? (() => {
              const patched = Object.create(Object.getPrototypeOf(st));
              Object.defineProperties(patched, Object.getOwnPropertyDescriptors(st));
              Object.defineProperty(patched, 'birthtimeNs', { value: 1_700_000_000_000_000_000n, configurable: true, enumerable: true });
              Object.defineProperty(patched, 'birthtimeMs', { value: 1_700_000_000_000, configurable: true, enumerable: true });
              return patched;
            })()
            : st;
          return shiftStat(base);
        }
        return st;
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider } = await import('../packages/core/src/providers/codex.ts?zst-dev-shift');

  const db = freshDb();
  const provider = mockProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  try {
    const initPlan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    db.exec('BEGIN');
    indexProviderPlanStrict({ db, plan: initPlan });
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2);

    // Tamper zstB's cached threadRawId in :codex-zst-meta-v1: so it disagrees with the live archive.
    const rowB = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(zstB);
    const metaBMatch = rowB.cursor.match(/:codex-zst-meta-v1:([^:]+)/);
    assert.ok(metaBMatch);
    const fakeMetaB = {
      ...JSON.parse(Buffer.from(metaBMatch[1], 'base64url').toString('utf8')),
      threadRawId: '019ed300-0000-7000-8000-000000000999',
    };
    const fakeCursorB = rowB.cursor.replace(
      /:codex-zst-meta-v1:[^:]+/,
      `:codex-zst-meta-v1:${Buffer.from(JSON.stringify(fakeMetaB)).toString('base64url')}`,
    );
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(fakeCursorB, zstB);

    // Simulate APFS volume device-number shift: zstA recovers cleanly, while mismatched zstB is quarantined.
    devOffset = 77n;
    const shiftPlan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
    assert.ok(shiftPlan.items.some(item => item.unit.key === zstA), 'matching zst archive recovers across device shift');
    assert.equal(shiftPlan.items.some(item => item.unit.key === zstB), false, 'thread-mismatched zst archive is quarantined on device shift');
    assert.ok(shiftPlan.incompleteProviders.has('codex'));
  } finally {
    db.close();
  }
});

// A codex-zst-v1 checkpoint wrote the inode through a JS double, so a file ID
// above 2^53 (NTFS files with a high MFT sequence number) was stored rounded
// and no later stat could equal it. These tests give every archive such an ID.
test('a store-less codex-zst-v1 checkpoint with a rounded inode is verified in place and replayed into an exact cursor', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-');
  const { db, provider, root } = await rounded.load('zst-rounded-ino-heal');
  try {
    const files = [rounded.writeArchive(root, 1, 'alpha'), rounded.writeArchive(root, 2, 'bravo')];
    rounded.index(db, provider);
    const before = rounded.codexRows(db);
    assert.equal(before.sessions.length, 2);
    for (const file of files) {
      assert.equal(rounded.cursorOf(db, file)[5], 'codex-zst-v2');
      rounded.rewriteAsV1(db, file, { rounded: true });
    }

    const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
    assert.equal(plan.incompleteProviders.has('codex'), false, 'rounded checkpoints are not an incomplete inventory');
    assert.deepEqual(plan.inventoryIssues, []);
    assert.equal(plan.retainedSessions.length, 0);
    for (const file of files) {
      assert.ok(plan.items.some(item => item.unit.key === file), 'the unverifiable-by-exact-identity archive is replayed');
    }

    db.exec('BEGIN');
    assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
    db.exec('COMMIT');
    for (const file of files) {
      const cursor = rounded.cursorOf(db, file);
      assert.equal(cursor[5], 'codex-zst-v2', 'the replay rewrites the checkpoint in the exact format');
      assert.equal(cursor[4], String(rounded.inoOf(file)), 'the rewritten checkpoint records the exact inode');
    }
    assert.deepEqual(rounded.codexRows(db), before, 'replaying a verified archive changes no indexed row');

    const settled = files.map(file => rounded.fullCursorOf(db, file));
    const next = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
    assert.equal(next.incompleteProviders.has('codex'), false);
    assert.deepEqual(next.inventoryIssues, []);
    assert.equal(next.items.some(item => files.includes(item.unit.key)), false, 'a healed archive is not replayed again');
    db.exec('BEGIN');
    assert.equal(indexProviderPlanStrict({ db, plan: next }).complete, true);
    db.exec('COMMIT');
    assert.deepEqual(files.map(file => rounded.fullCursorOf(db, file)), settled, 'a second pass leaves the healed checkpoints unchanged');
    assert.deepEqual(rounded.codexRows(db), before);
  } finally {
    db.close();
  }
});

test('a store-less codex-zst-v1 checkpoint with a rounded inode still fails closed when any one recorded field no longer matches the file', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-closed-');
  // One field moves per case, so each condition has to hold on its own.
  const cases = [
    ['an inode outside the recorded rounding', 'ino', 64n],
    ['a different device', 'dev', 1n],
    ['a different size', 'size', 1n],
    ['a different mtime', 'mtimeNs', 1_000_000n],
    ['a different ctime', 'ctimeNs', 1_000_000n],
    ['a second hard link', 'nlink', 1n],
  ];
  for (const [caseIndex, [name, field, delta]] of cases.entries()) {
    const { db, provider, root } = await rounded.load(`zst-rounded-ino-closed-${caseIndex}`);
    try {
      const file = rounded.writeArchive(root, caseIndex + 1, 'alpha');
      rounded.index(db, provider);
      const before = rounded.codexRows(db);
      rounded.rewriteAsV1(db, file, { rounded: true });
      rounded.tamper(file, field, delta);

      const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
      assert.equal(plan.incompleteProviders.has('codex'), true, `${name}: the checkpoint is not accepted`);
      assert.equal(plan.inventoryIssues[0]?.error, 'Codex store no longer matches its historical source', name);
      assert.equal(plan.retainedSessions.length, 1, `${name}: the indexed session is retained, not replaced`);
      assert.equal(plan.items.some(item => item.unit.key === file), false, `${name}: the archive is not replayed`);
      assert.deepEqual(rounded.codexRows(db), before, `${name}: no indexed row changed`);
    } finally {
      db.close();
    }
  }
});

test('a rounded legacy archive in an explicit custom root gets the same session identity as an exact legacy archive', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-custom-');
  const { createProvider, root } = await rounded.load('zst-rounded-ino-custom');
  const home = makeTempDir('obelisk-codex-zst-rounded-ino-home-');
  const outcomes = {};
  for (const variant of ['rounded', 'exact']) {
    const db = freshDb();
    try {
      const file = rounded.writeArchive(root, 1, 'alpha', variant === 'exact' ? { ino: 4242n } : {});
      // An index written before explicit roots existed holds bare session ids.
      rounded.index(db, createProvider({ rootDir: root }));
      const indexedIds = db.prepare("SELECT id FROM sessions WHERE source='codex'").all().map(row => row.id);
      assert.ok(indexedIds.every(id => /^codex:[^:]+$/.test(id)), `${variant}: the legacy index holds bare ids`);
      rounded.rewriteAsV1(db, file, { rounded: variant === 'rounded' });

      const plan = createProviderIndexPlan(
        db,
        createProviderRegistry([createProvider({ roots: [root], homeDir: home })]),
        { readMode: 'strict' },
      );
      outcomes[variant] = summarizePlan(plan);
    } finally {
      db.close();
    }
  }
  assert.equal(outcomes.exact.incomplete, false, 'the exact legacy archive is accepted');
  assert.ok(
    outcomes.exact.units.some(unit => /^codex:[^:]+:[^:]+$/.test(unit.sessionId) && unit.retracts.length > 0),
    'the exact legacy archive moves to a scoped session id and retracts the bare one',
  );
  assert.deepEqual(outcomes.rounded, outcomes.exact, 'a rounded checkpoint is treated exactly like an exact one');
});

// A real checkpoint, so the synthesized ones are checked against what a
// codex-zst-v1 build wrote and not only against this file's reading of the
// format. It is the cursor of an archived rollout on a Windows machine (NTFS
// file ID 23080948090508069, above 2^53), with its path removed and the volume
// serial replaced. The writer stored that ID through a double, which gives ...068.
const REAL_ROUNDED_V1_CURSOR = '1787734324530.6565:14:13123:1794570190440.0688:23080948090508068:codex-zst-v1:1234567890';
// The nanosecond timestamps that codexStatSync turns back into the two
// millisecond values above, and the exact ID the double was rounded from.
const REAL_V1_LIVE_STAT = {
  ino: 23080948090508069n,
  dev: 1234567890n,
  size: 13123n,
  mtimeNs: 1787734324530656373n,
  ctimeNs: 1794570190440068726n,
  nlink: 1n,
};

test('a codex-zst-v1 checkpoint captured from a real index is verified in place', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-real-');
  const { db, provider, root } = await rounded.load('zst-rounded-ino-real');
  try {
    const live = REAL_V1_LIVE_STAT;
    const file = rounded.writeArchive(root, 1, 'alpha', { ino: live.ino });
    rounded.index(db, provider);
    const before = rounded.codexRows(db);

    // The synthesized checkpoint has the layout of the real one: seven fields,
    // the same tag, and an inode that is the live ID passed through a double.
    rounded.rewriteAsV1(db, file, { rounded: true });
    const synthesized = rounded.cursorOf(db, file);
    const real = REAL_ROUNDED_V1_CURSOR.split(':');
    assert.equal(synthesized.length, real.length);
    assert.equal(synthesized[5], real[5]);
    const shapes = [/^\d+(\.\d+)?$/, /^\d+$/, /^\d+$/, /^\d+(\.\d+)?$/, /^\d+$/, /^codex-zst-v1$/, /^\d+$/];
    shapes.forEach((shape, position) => {
      assert.match(real[position], shape, `captured field ${position}`);
      assert.match(synthesized[position], shape, `synthesized field ${position}`);
    });
    assert.equal(real[4], String(Number(live.ino)), 'the captured inode is the live ID rounded to a double');
    assert.notEqual(real[4], String(live.ino));

    // Then the captured checkpoint itself, against a file that reports the stat
    // it was written from. The plan decides from stat alone, so the replay is
    // not run: the stand-in file has a different length than the real one.
    rounded.pinStat(file, live);
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(REAL_ROUNDED_V1_CURSOR, file);
    const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
    assert.deepEqual(summarizePlan(plan).issues, []);
    assert.equal(plan.incompleteProviders.has('codex'), false, 'the captured checkpoint is not an incomplete inventory');
    assert.equal(plan.retainedSessions.length, 0);
    assert.ok(plan.items.some(item => item.unit.key === file), 'the archive is replayed into an exact checkpoint');
    assert.deepEqual(rounded.codexRows(db), before);
  } finally {
    db.close();
  }
});

test('a plain .jsonl checkpoint written before exact identities is only accepted when its inode was not rounded', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-plain-');
  // Only compressed archives are verified in place: a plain rollout can be
  // appended to, so a recorded identity that cannot be compared is no evidence
  // that it is unchanged. The control row has a safe ID and is accepted as before.
  for (const [variant, ino, isRounded] of [['rounded', undefined, true], ['safe', 4242n, false]]) {
    const { db, provider, root } = await rounded.load(`zst-rounded-ino-plain-${variant}`);
    try {
      const file = rounded.writePlain(root, 1, 'alpha', { ino });
      rounded.index(db, provider);
      const before = rounded.codexRows(db);
      rounded.rewriteAsLegacyPlain(db, file, { rounded: isRounded });

      const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
      assert.equal(plan.incompleteProviders.has('codex'), isRounded, variant);
      if (isRounded) {
        assert.equal(plan.inventoryIssues[0]?.error, 'Codex store no longer matches its historical source');
        assert.equal(plan.retainedSessions.length, 1);
        assert.equal(plan.items.some(item => item.unit.key === file), false);
      } else {
        assert.deepEqual(plan.inventoryIssues, []);
      }
      assert.deepEqual(rounded.codexRows(db), before, variant);
    } finally {
      db.close();
    }
  }
});

test('a rounded archive is verified when the refresh names only the changed paths', async t => {
  const rounded = await setupRoundedInodeArchives(t, 'obelisk-codex-zst-rounded-ino-changed-');
  const { db, provider, root } = await rounded.load('zst-rounded-ino-changed');
  try {
    const [touched, untouched] = [rounded.writeArchive(root, 1, 'alpha'), rounded.writeArchive(root, 2, 'bravo')];
    rounded.index(db, provider);
    const before = rounded.codexRows(db);
    for (const file of [touched, untouched]) rounded.rewriteAsV1(db, file, { rounded: true });

    const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), {
      readMode: 'strict',
      changedPaths: [touched],
    });
    assert.equal(plan.incompleteProviders.has('codex'), false);
    assert.deepEqual(plan.inventoryIssues, []);
    assert.equal(plan.retainedSessions.length, 0);
    assert.ok(plan.items.some(item => item.unit.key === touched), 'the changed archive is replayed');
    db.exec('BEGIN');
    assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
    db.exec('COMMIT');
    assert.equal(rounded.cursorOf(db, touched)[5], 'codex-zst-v2');
    assert.deepEqual(rounded.codexRows(db), before);
  } finally {
    db.close();
  }
});

function summarizePlan(plan) {
  return {
    incomplete: plan.incompleteProviders.has('codex'),
    issues: plan.inventoryIssues.map(issue => issue.error),
    retained: plan.retainedSessions.length,
    units: plan.items
      .map(item => ({ sessionId: item.unit.sessionId, retracts: [...(item.unit.retractSessionIds ?? [])].sort() }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
  };
}

async function setupRoundedInodeArchives(t, prefix) {
  const base = 23080948090508068n;
  const inoByPath = new Map();
  const deltasByPath = new Map();
  const absoluteByPath = new Map();
  const assigned = new Set();
  const assignIno = (file, ino) => { inoByPath.set(String(file), ino); assigned.add(ino); };
  const inoOf = file => inoByPath.get(String(file));
  const patchStat = (st, key) => {
    const ino = inoByPath.get(key);
    const deltas = deltasByPath.get(key) ?? {};
    if (key === undefined || !st.isFile() || (ino === undefined && Object.keys(deltas).length === 0 && !absoluteByPath.has(key))) return st;
    const patched = Object.create(Object.getPrototypeOf(st));
    Object.defineProperties(patched, Object.getOwnPropertyDescriptors(st));
    const set = (name, value) => Object.defineProperty(patched, name, { value, configurable: true, enumerable: true });
    const exactStat = typeof st.ino === 'bigint';
    if (ino !== undefined) set('ino', exactStat ? ino : Number(ino));
    if (exactStat) {
      for (const [name, delta] of Object.entries(deltas)) set(name, patched[name] + delta);
      for (const [name, value] of Object.entries(absoluteByPath.get(key) ?? {})) set(name, value);
    }
    return patched;
  };
  // The read path checks the opened descriptor against the planned identity, so
  // fstat must report the same ID as stat for the same path.
  const pathByFd = new Map();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      ...namedExportsOf(fs),
      statSync: (p, opts) => patchStat(fs.statSync(p, opts), String(p)),
      openSync: (p, flags, mode) => {
        const fd = fs.openSync(p, flags, mode);
        pathByFd.set(fd, String(p));
        return fd;
      },
      closeSync: (fd) => {
        pathByFd.delete(fd);
        return fs.closeSync(fd);
      },
      fstatSync: (fd, opts) => patchStat(fs.fstatSync(fd, opts), pathByFd.get(fd)),
    },
  });
  t.after(() => fsMock.restore());
  // parsing.ts opens the archive itself, so it must be loaded under the fs mock
  // too. Each setup needs its own instance: a cached one is bound to the mock
  // (and inode map) of the test that imported it first.
  const mockedParsing = await import(`../packages/core/src/parsing.ts?${prefix}parsing`);
  const parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href, {
    namedExports: { ...mockedParsing },
  });
  t.after(() => parsingMock.restore());
  const codexRows = db => ({
    sessions: db.prepare("SELECT id, title, message_count FROM sessions WHERE source='codex' ORDER BY id").all(),
    messages: db.prepare("SELECT uuid, session_id, role, text FROM messages WHERE source='codex' ORDER BY uuid").all(),
  });
  // Normalize to arrays of plain rows so deepEqual compares values, not prototypes.
  const plainRows = db => JSON.parse(JSON.stringify(codexRows(db)));
  const fullCursorOf = (db, file) => db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor;
  return {
    assignIno,
    inoOf,
    fullCursorOf,
    codexRows: plainRows,
    // Moves one stat field of a file by `delta` without touching the file.
    tamper(file, field, delta) {
      deltasByPath.set(String(file), { [field]: delta });
    },
    // Makes a file report exactly these exact-stat fields (ino, dev, size,
    // mtimeNs, ctimeNs, nlink), whatever is on disk.
    pinStat(file, fields) {
      absoluteByPath.set(String(file), fields);
    },
    async load(tag) {
      const { createCodexProvider: createProvider } = await import(`../packages/core/src/providers/codex.ts?${tag}`);
      const root = makeTempDir(prefix);
      return { db: freshDb(), provider: createProvider({ rootDir: root }), createProvider, root };
    },
    // By default an odd offset from a multiple of 4: above 2^54 a double is a
    // multiple of 4, so every one of these IDs is rounded when written through
    // Number(). Pass `ino` for an ID a double holds exactly.
    writeArchive(root, index, text, { ino } = {}) {
      const dir = join(root, 'sessions', '2026', '06', '10');
      mkdirSync(dir, { recursive: true });
      const id = `019ed400-0000-7000-8000-00000000000${index}`;
      const file = join(dir, `rollout-${id}.jsonl.zst`);
      writeCompressedRollout(file, [
        { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id, cwd: '/proj', cli_version: '1.0' } },
        { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: text } },
      ]);
      assignIno(file, ino ?? base + 8n * BigInt(assigned.size + 1) + 1n);
      return file;
    },
    writePlain(root, index, text, { ino } = {}) {
      const dir = join(root, 'sessions', '2026', '06', '10');
      mkdirSync(dir, { recursive: true });
      const id = `019ed400-0000-7000-8000-00000000010${index}`;
      const file = join(dir, `rollout-${id}.jsonl`);
      writePlainRollout(file, [
        { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id, cwd: '/proj', cli_version: '1.0' } },
        { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: text } },
      ]);
      assignIno(file, ino ?? base + 8n * BigInt(assigned.size + 1) + 1n);
      return file;
    },
    index(db, provider) {
      const plan = createProviderIndexPlan(db, createProviderRegistry([provider]), { readMode: 'strict' });
      db.exec('BEGIN');
      assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
      db.exec('COMMIT');
    },
    cursorOf(db, file) {
      return fullCursorOf(db, file).split(':codex-store-v1:')[0].split(':codex-zst-meta-v1:')[0].split(':');
    },
    // What a pre-codex-zst-v2 build wrote: no meta, no store tag, and the inode
    // through Number() when `rounded`.
    rewriteAsV1(db, file, { rounded: roundedInode }) {
      const parts = this.cursorOf(db, file);
      const exact = String(inoOf(file));
      assert.equal(parts[4], exact, 'the indexed checkpoint holds the exact inode');
      if (roundedInode) {
        parts[4] = String(Number(inoOf(file)));
        assert.notEqual(parts[4], exact, 'the legacy inode is rounded, so it can never equal the live one');
      }
      parts[5] = 'codex-zst-v1';
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), file);
    },
    // What a build before exact identities wrote for a plain rollout: no store
    // tag, no identity encoding, and the inode through Number().
    rewriteAsLegacyPlain(db, file, { rounded: roundedInode = true } = {}) {
      const parts = this.cursorOf(db, file);
      const exact = String(inoOf(file));
      assert.equal(parts[4], exact, 'the indexed checkpoint holds the exact inode');
      const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
      delete state.sourceIdentityEncoding;
      state.sourceInode = roundedInode ? String(Number(inoOf(file))) : exact;
      if (roundedInode) assert.notEqual(state.sourceInode, exact, 'the legacy inode is rounded, so it can never equal the live one');
      parts[4] = state.sourceInode;
      parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), file);
    },
  };
}

// A volume that gets a new device number after Codex has compressed the indexed
// rollouts leaves no file at any recorded path to vouch for the store (#394).
for (const variant of ['unchanged', 'rewritten']) {
  test(`device-shifted root whose indexed rollout was compressed: ${variant} content ${variant === 'unchanged' ? 'still discovers new rollouts' : 'stays blocked'}`, async t => {
    const root = makeTempDir('obelisk-codex-zst-shift-compressed-');
    const dir = join(root, 'sessions', '2026', '06', '10');
    mkdirSync(dir, { recursive: true });
    const idA = '019ed394-0000-7000-8000-00000000000a';
    const idB = '019ed394-0000-7000-8000-00000000000b';
    const plainA = join(dir, `rollout-${idA}.jsonl`);
    const lines = (id, message) => [
      { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id, cwd: '/proj', cli_version: '1.0' } },
      { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message } },
    ];
    writePlainRollout(plainA, lines(idA, 'alpha'));

    // As in the report, the plain rollout is indexed under the other device
    // number and every later pass sees the real one.
    let devOffset = 1n;
    const shift = real => (p, opts) => {
      const st = real(p, opts);
      if (st && devOffset !== 0n && String(p).startsWith(root)) {
        st.dev += typeof st.dev === 'bigint' ? devOffset : Number(devOffset);
      }
      return st;
    };
    const fsMock = t.mock.module('node:fs', {
      namedExports: {
        closeSync: fs.closeSync,
        existsSync: fs.existsSync,
        fstatSync: fs.fstatSync,
        lstatSync: shift(fs.lstatSync),
        openSync: fs.openSync,
        readdirSync: fs.readdirSync,
        readSync: fs.readSync,
        realpathSync: fs.realpathSync,
        statSync: shift(fs.statSync),
      },
    });
    t.after(() => fsMock.restore());
    const { createCodexProvider: mockProvider } = await import(`../packages/core/src/providers/codex.ts?shift-compressed-${variant}`);

    const db = freshDb();
    const registry = createProviderRegistry([mockProvider({ rootDir: root })]);
    const index = () => {
      const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
      db.exec('BEGIN');
      indexProviderPlanStrict({ db, plan });
      db.exec('COMMIT');
      return plan;
    };
    const sessionCount = () => db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE source='codex'").get().n;
    try {
      index();
      assert.equal(sessionCount(), 1);

      devOffset = 0n;
      writeCompressedRollout(`${plainA}.zst`, lines(idA, variant === 'unchanged' ? 'alpha' : 'omega'));
      unlinkSync(plainA);
      writeCompressedRollout(join(dir, `rollout-${idB}.jsonl.zst`), lines(idB, 'bravo'));

      for (const pass of ['first', 'second']) {
        const plan = index();
        if (variant === 'unchanged') {
          assert.deepEqual(plan.inventoryIssues, [], `${pass} pass has no warning`);
          assert.equal(sessionCount(), 2, `${pass} pass finds the new rollout`);
        } else {
          assert.equal(plan.incompleteProviders.has('codex'), true, `${pass} pass reports the mismatch`);
          assert.equal(sessionCount(), 1, `${pass} pass indexes nothing from the root`);
        }
      }
    } finally {
      db.close();
    }
  });
}

// Start with the checked-in Codex recording. Change only the identifiers,
// prompt, timestamps and (for family cases) the parent relationship.
async function deviceShiftIndex(t, tag, rootSet = false) {
  const homeDir = makeTempDir('obelisk-codex-394-');
  const root = join(homeDir, '.codex');
  const dir = join(root, 'sessions', '2026', '12', '01');
  mkdirSync(dir, { recursive: true });
  const fixture = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8')
    .split('\n').slice(0, 10);
  const id = key => `019ed394-0000-7000-8000-00000000000${key}`;
  const write = (key, parent) => {
    const file = join(dir, `rollout-${id(key)}.jsonl`);
    writePlainRollout(file, fixture.map((line, n) => {
      const event = JSON.parse(line.replaceAll('p-0067', `original-${key}`));
      event.timestamp = `2026-12-01T00:00:0${n}.000Z`;
      if (!n) {
        Object.assign(event.payload, { id: id(key), timestamp: event.timestamp, cwd: '/example' });
        if (parent) event.payload.source = { subagent: { thread_spawn: { parent_thread_id: id(parent) } } };
      }
      return event;
    }));
    return file;
  };
  let shifted = true;
  const opened = [];
  const denied = new Set();
  const fsMock = t.mock.module('node:fs', { namedExports: {
    closeSync: fs.closeSync,
    existsSync: fs.existsSync,
    fstatSync: fs.fstatSync,
    lstatSync: fs.lstatSync,
    readdirSync: fs.readdirSync,
    readSync: fs.readSync,
    realpathSync: fs.realpathSync,
    statSync(path, options) {
      const stat = fs.statSync(path, options);
      if (shifted && stat && String(path).startsWith(root)) stat.dev += options?.bigint ? 1n : 1;
      return stat;
    },
    openSync(path, ...args) {
      if (denied.has(path)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      if (String(path).endsWith('.zst')) opened.push(path);
      return fs.openSync(path, ...args);
    },
  } });
  t.after(() => fsMock.restore());
  // Count the actual archive opens in parsing.ts as well as the provider.
  const parsing = await import(`../packages/core/src/parsing.ts?394-${tag}`);
  const parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href,
    { namedExports: { ...parsing } });
  t.after(() => parsingMock.restore());
  const { createCodexProvider: create } = await import(`../packages/core/src/providers/codex.ts?394-${tag}`);
  const registry = createProviderRegistry([create(rootSet ? { homeDir, roots: [root] } : { homeDir, rootDir: root })]);
  const db = freshDb();
  t.after(() => db.close());
  const plan = options => createProviderIndexPlan(db, registry, { readMode: 'strict', ...options });
  const apply = (next = plan()) => {
    db.exec('BEGIN');
    try {
      const result = indexProviderPlanStrict({ db, plan: next });
      writeProviderIndexMarkers(db, next, result);
      db.exec('COMMIT');
      return next;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  return {
    root, write, opened, denied, plan, apply, id,
    owner: key => db.prepare('SELECT session_id FROM subagents WHERE agent_id=?').get(`codex:${id(key)}`)?.session_id,
    spawns: key => db.prepare("SELECT COUNT(*) AS n FROM tool_calls WHERE session_id=? AND name='Agent'").get(`codex:${id(key)}`).n,
    title: key => db.prepare('SELECT title FROM sessions WHERE id=?').get(`codex:${id(key)}`)?.title,
    shift() { assert.deepEqual(apply().inventoryIssues, []); shifted = false; },
    texts: () => db.prepare("SELECT text FROM messages WHERE role='user' AND (text LIKE 'original-%' OR text LIKE 'modified-%') ORDER BY text")
      .all().map(row => row.text),
    cursor: path => {
      const direct = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path)?.cursor;
      if (direct !== undefined) return direct;
      for (const row of db.prepare("SELECT cursor FROM index_state WHERE cursor IS NOT NULL AND jsonl_path NOT LIKE '\\_\\_%' ESCAPE '\\'").all()) {
        const cur = String(row.cursor);
        const storeIdx = cur.indexOf(':codex-store-v1:');
        const storeTail = storeIdx >= 0 ? cur.slice(storeIdx) : '';
        const withoutStore = storeIdx >= 0 ? cur.slice(0, storeIdx) : cur;
        let members;
        if (withoutStore.includes(':codex-zst-meta-v1:')) {
          const metaB64 = withoutStore.split(':codex-zst-meta-v1:')[1];
          try { members = JSON.parse(Buffer.from(metaB64, 'base64url').toString('utf8'))?.treeMembers; } catch { /* ignore */ }
        } else {
          const parts = withoutStore.split(':');
          if (parts.length >= 6) {
            try { members = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'))?.treeMembers; } catch { /* ignore */ }
          }
        }
        if (members && typeof members[path] === 'string') return `${members[path]}${storeTail}`;
      }
      return undefined;
    },
    setCursor: (path, cursor) => db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursor, path),
    path: key => db.prepare('SELECT jsonl_path FROM sessions WHERE id=?').get(`codex:${id(key)}`)?.jsonl_path,
  };
}

function compressAfterShift(file, rewrite = false) {
  const original = readFileSync(file, 'utf8');
  writeFileSync(`${file}.zst`, zstdCompressSync(rewrite ? original.replaceAll('original-', 'modified-') : original));
  unlinkSync(file);
  return () => writeFileSync(`${file}.zst`, zstdCompressSync(original));
}

for (const fault of ['missing', 'unreadable']) {
  test(`a confirmed root keeps discovering new rollouts when its last old witness is ${fault}`, async t => {
    const s = await deviceShiftIndex(t, fault, fault === 'unreadable');
    const a = s.write('a');
    const c = s.write('c');
    s.shift();
    const old = s.cursor(a);
    const witness = s.cursor(c);
    const bytes = readFileSync(a);
    if (fault === 'missing') unlinkSync(a);
    else s.denied.add(a);
    s.apply();
    assert.notEqual(s.cursor(c), witness);
    const b = s.write('b');
    for (const options of [{ changedPaths: [b] }, {}]) {
      const plan = s.apply(s.plan(options));
      assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c']);
      assert.equal(s.path('b'), b, 'the default owner keeps bare IDs');
      assert.equal(plan.incompleteProviders.has('codex'), true);
      assert.equal(s.cursor(a), old);
    }
    assert.equal(s.plan({ force: true }).incompleteProviders.has('codex'), true);
    if (fault === 'unreadable') {
      s.denied.clear();
      unlinkSync(a);
    }
    writeFileSync(`${a}.zst`, zstdCompressSync(bytes));
    assert.deepEqual(s.apply().inventoryIssues, []);
    assert.equal(s.path('a'), `${a}.zst`);
    assert.equal(s.plan().items.length, 0);
  });
}

for (const changed of ['parent', 'child']) {
  test(`one verified archive cannot authorize a rewritten ${changed} in a different Codex family`, async t => {
    const s = await deviceShiftIndex(t, changed);
    const a = s.write('a');
    const child = s.write('d', 'a');
    const c = s.write('c');
    s.shift();
    const old = [s.cursor(a), s.cursor(child)];
    const healParent = compressAfterShift(a, changed === 'parent');
    const healChild = compressAfterShift(child, changed === 'child');
    compressAfterShift(c);
    const b = s.write('b');
    for (const options of [{ changedPaths: [`${a}.zst`, `${c}.zst`, b] }, {}]) {
      const plan = s.apply(s.plan(options));
      assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d']);
      assert.equal(plan.incompleteProviders.has('codex'), true);
      assert.deepEqual([s.cursor(a), s.cursor(child)], old);
      assert.equal(s.path('a'), a);
      assert.equal(s.path('c'), `${c}.zst`);
    }
    if (changed === 'parent') healParent();
    else healChild();
    assert.deepEqual(s.apply().inventoryIssues, []);
    assert.equal(s.path('a'), `${a}.zst`);
    assert.ok(s.cursor(`${child}.zst`));
    assert.equal(s.plan().items.length, 0);
  });
}

test('a shifted archive replaced between discovery and publication cannot rebind the indexed session', async t => {
  const s = await deviceShiftIndex(t, 'race');
  const a = s.write('a');
  s.shift();
  const old = s.cursor(a);
  const bytes = readFileSync(a, 'utf8');
  compressAfterShift(a);
  const plan = s.plan();
  assert.equal(plan.items.length, 1);
  writeFileSync(`${a}.zst`, zstdCompressSync(bytes.replaceAll('original-', 'modified-')));
  assert.throws(() => s.apply(plan), /changed|recovery/i);
  assert.equal(s.cursor(a), old);
  assert.deepEqual(s.texts(), ['original-a']);
});

test('unwitnessed shifted archives are checked once each per discovery and retried next time', async t => {
  const s = await deviceShiftIndex(t, 'opens');
  const files = Array.from('01234567', key => s.write(key));
  s.shift();
  for (const file of files) compressAfterShift(file, true);
  s.write('b');
  for (let i = 0; i < 2; i++) {
    s.opened.length = 0;
    const plan = s.plan();
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(plan.items.length, 0);
    assert.deepEqual(s.opened.sort(), files.map(path => `${path}.zst`).sort());
  }
});

test('a shifted missing session cannot be reclaimed by a different path with the same thread ID', async t => {
  const s = await deviceShiftIndex(t, 'collision');
  const a = s.write('a');
  s.write('c');
  s.shift();
  const old = s.cursor(a);
  const replacement = join(s.root, 'sessions', 'rollout-copy.jsonl');
  writeFileSync(replacement, readFileSync(a, 'utf8').replaceAll('original-', 'modified-'));
  unlinkSync(a);
  s.write('b');
  for (let i = 0; i < 2; i++) {
    assert.equal(s.apply().incompleteProviders.has('codex'), true);
    assert.equal(s.path('a'), a);
    assert.equal(s.cursor(a), old);
    assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c']);
  }
});

test('a new directory with the same path and matching archived bytes still blocks discovery', async t => {
  const s = await deviceShiftIndex(t, 'replacement');
  const a = s.write('a');
  s.shift();
  const bytes = readFileSync(a);
  fs.renameSync(s.root, `${s.root}-old`);
  mkdirSync(join(s.root, 'sessions', '2026', '12', '01'), { recursive: true });
  writeFileSync(`${a}.zst`, zstdCompressSync(bytes));
  s.write('b');
  const plan = s.apply();
  assert.equal(plan.incompleteProviders.has('codex'), true);
  assert.equal(plan.items.length, 0);
  assert.deepEqual(s.texts(), ['original-a']);
});

test('session index title changes still reach a settled sibling during device recovery', async t => {
  const s = await deviceShiftIndex(t, 'title');
  s.write('a');
  const child = s.write('d', 'a');
  s.write('c');
  s.shift();
  unlinkSync(child);
  assert.equal(s.apply().incompleteProviders.has('codex'), true);
  const index = join(s.root, 'session_index.jsonl');
  writeFileSync(index, JSON.stringify({ id: s.id('c'), thread_name: 'Updated title' }) + '\n');
  s.apply(s.plan({ changedPaths: [index] }));
  assert.equal(s.title('c'), 'Updated title');
  assert.deepEqual(s.texts(), ['original-a', 'original-c', 'original-d']);
});

test('a moved child with no proof cannot replace the original family during device recovery', async t => {
  const s = await deviceShiftIndex(t, 'moved-child');
  const a = s.write('a');
  const child = s.write('d', 'a');
  s.write('c');
  s.shift();
  const old = s.cursor(a);
  compressAfterShift(a);
  compressAfterShift(child, true);
  const archiveDir = join(s.root, 'archived_sessions');
  mkdirSync(archiveDir);
  fs.renameSync(`${child}.zst`, join(archiveDir, 'rollout-moved.jsonl.zst'));
  const b = s.write('b');
  for (const options of [{ changedPaths: [b] }, {}]) {
    const plan = s.apply(s.plan(options));
    assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d']);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(s.cursor(a), old);
  }
});

function appendRecordedPrompt(path, prompt) {
  const lines = readFileSync(path, 'utf8').split('\n').slice(5, 7);
  fs.appendFileSync(path, lines.map(line => line.replaceAll(/original-\w/g, prompt)).join('\n') + '\n');
}

for (const mode of ['intact', 'appended']) {
  test(`a partial cooperative-append fingerprint advances a ${mode} compressed rollout after device renumber`, async t => {
    const s = await deviceShiftIndex(t, `tail-${mode}`);
    const a = s.write('a');
    const child = s.write('d', 'a');
    s.apply();
    appendRecordedPrompt(a, 'original-tail');
    appendRecordedPrompt(child, 'original-child-tail');
    s.apply(s.plan({ readMode: 'normal' }));
    s.shift();
    assert.deepEqual(s.texts(), ['original-a', 'original-child-tail', 'original-d', 'original-tail']);
    if (mode === 'appended') {
      appendRecordedPrompt(a, 'original-extra');
    }
    compressAfterShift(a);
    compressAfterShift(child);
    const b = s.write('b');
    const expected = mode === 'appended'
      ? ['original-a', 'original-b', 'original-child-tail', 'original-d', 'original-extra', 'original-tail']
      : ['original-a', 'original-b', 'original-child-tail', 'original-d', 'original-tail'];
    const plan = s.apply(s.plan({ changedPaths: [b] }));
    assert.deepEqual(plan.inventoryIssues, []);
    assert.equal(plan.incompleteProviders.has('codex'), false);
    assert.deepEqual(s.texts(), expected);
    assert.equal(s.path('a'), `${a}.zst`);
    assert.ok(s.cursor(`${a}.zst`));
    assert.ok(s.cursor(`${child}.zst`));
    assert.equal(s.plan().items.length, 0);
  });
}

test('a partial fingerprint witnesses the directory but cannot publish a truncated cooperative tail', async t => {
  const s = await deviceShiftIndex(t, 'tail-truncated');
  const a = s.write('a');
  s.apply();
  const initial = readFileSync(a);
  appendRecordedPrompt(a, 'original-tail');
  s.apply(s.plan({ readMode: 'normal' }));
  s.shift();
  const old = s.cursor(a);
  assert.deepEqual(s.texts(), ['original-a', 'original-tail']);
  writeFileSync(`${a}.zst`, zstdCompressSync(initial));
  unlinkSync(a);
  const b = s.write('b');
  for (const options of [{ changedPaths: [b] }, {}]) {
    const plan = s.apply(s.plan(options));
    assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-tail']);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(s.cursor(a), old);
  }
});

test('a shifted checkpoint whose chunk hashes cannot match skips decompressing its archive', async t => {
  const s = await deviceShiftIndex(t, 'skip-unhashable');
  const a = s.write('a');
  s.shift();
  const old = s.cursor(a);
  const [base, store] = old.split(':codex-store-v1:');
  const parts = base.split(':');
  const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  state.chunkHashes = [];
  parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
  s.setCursor(a, `${parts.join(':')}:codex-store-v1:${store}`);
  compressAfterShift(a);
  s.opened.length = 0;
  const plan = s.plan();
  assert.equal(plan.incompleteProviders.has('codex'), true);
  assert.equal(plan.items.length, 0);
  assert.deepEqual(s.opened, []);
});

test('a settled sibling can still switch to an archive while another family is awaiting recovery', async t => {
  const s = await deviceShiftIndex(t, 'settled-archive');
  s.write('a');
  const child = s.write('d', 'a');
  const c = s.write('c');
  s.shift();
  unlinkSync(child);
  assert.equal(s.apply().incompleteProviders.has('codex'), true);
  appendRecordedPrompt(c, 'original-later');
  compressAfterShift(c);
  const b = s.write('b');
  for (const options of [{ changedPaths: [`${c}.zst`, b] }, {}]) {
    assert.equal(s.apply(s.plan(options)).incompleteProviders.has('codex'), true);
    assert.equal(s.path('c'), `${c}.zst`);
    assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d', 'original-later']);
  }
});

function writeGuardianAtNewPath(s, key) {
  const file = s.write(key);
  const [first, ...rest] = readFileSync(file, 'utf8').trimEnd().split('\n');
  const header = JSON.parse(first);
  header.payload.source = { subagent: { other: 'guardian' } };
  const path = join(s.root, 'sessions', `rollout-guardian-${key}.jsonl`);
  writeFileSync(path, [JSON.stringify(header), ...rest, ''].join('\n'));
  unlinkSync(file);
  return path;
}

for (const target of ['parent', 'child']) {
  test(`a guardian at a different path cannot retract an isolated ${target} while unrelated sessions advance`, async t => {
    const s = await deviceShiftIndex(t, `guardian-${target}`, true);
    const a = s.write('a');
    const d = s.write('d', 'a');
    s.write('c');
    s.shift();
    const cursors = [s.cursor(a), s.cursor(d)];
    unlinkSync(a);
    unlinkSync(d);
    assert.equal(s.apply().incompleteProviders.has('codex'), true);
    const guardian = writeGuardianAtNewPath(s, target === 'parent' ? 'a' : 'd');
    const unrelated = writeGuardianAtNewPath(s, 'e');
    const b = s.write('b');
    for (const options of [{ changedPaths: [guardian, unrelated, b] }, {}]) {
      const plan = s.apply(s.plan(options));
      assert.ok(plan.retainedSessions.some(row => row.sessionId === `codex:${s.id('a')}`));
      assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d']);
      assert.equal(s.path('a'), a);
      assert.deepEqual([s.cursor(a), s.cursor(d)], cursors);
      assert.equal(s.cursor(guardian), undefined);
      assert.ok(s.cursor(unrelated), 'an unrelated guardian remains eligible');
    }
  });
}

test('a guardian cannot switch targets after discovery to retract a retained session', async t => {
  const s = await deviceShiftIndex(t, 'guardian-retarget', true);
  const a = s.write('a');
  s.write('c');
  s.shift();
  unlinkSync(a);
  s.apply();
  const guardian = writeGuardianAtNewPath(s, 'e');
  const plan = s.plan();
  writeFileSync(guardian, readFileSync(guardian, 'utf8').replaceAll(s.id('e'), s.id('a')));
  assert.throws(() => s.apply(plan), /rollout target changed/i);
  s.apply();
  assert.deepEqual(s.texts(), ['original-a', 'original-c']);
  assert.equal(s.cursor(guardian), undefined);
});

// Append the parent-side spawn event from the App indexer fixture. Codex can
// publish it before the child has created a rollout of its own.
function writeParentWithSpawn(s, parent = 'a') {
  const file = s.write(parent);
  fs.appendFileSync(file, JSON.stringify({
    timestamp: '2026-12-01T00:00:10.000Z',
    type: 'event_msg',
    payload: {
      type: 'collab_agent_spawn_end', call_id: 'call_spawn_1',
      sender_thread_id: s.id(parent), new_thread_id: s.id('d'),
      new_agent_nickname: 'Plato', new_agent_role: 'worker',
      prompt: 'inspect app-side codex indexing', status: 'pending_init',
    },
  }) + '\n');
  return file;
}

for (const mode of ['plain', 'compressed', 'pending', 'pending during parent compression']) {
  test(`a spawn link alone permits device recovery (first child rollout: ${mode})`, async t => {
    const s = await deviceShiftIndex(t, `spawn-${mode}`);
    const a = writeParentWithSpawn(s);
    s.shift();
    const old = s.cursor(a);
    const parent = mode === 'pending during parent compression' ? `${a}.zst` : a;
    if (parent !== a) compressAfterShift(a);
    if (mode.startsWith('pending')) {
      assert.deepEqual(s.apply().inventoryIssues, []);
      assert.equal(s.path('a'), parent);
      assert.ok(s.cursor(parent));
      assert.notEqual(s.cursor(parent), old);
    }
    const d = s.write('d', 'a');
    if (mode === 'compressed') compressAfterShift(d);
    const child = mode === 'compressed' ? `${d}.zst` : d;
    for (const options of [{ changedPaths: [child] }, {}]) {
      const plan = s.apply(s.plan(options));
      assert.deepEqual(s.texts(), ['original-a', 'original-d']);
      assert.deepEqual(plan.inventoryIssues, []);
      assert.ok(s.cursor(child));
      assert.notEqual(s.cursor(parent), old);
    }
  });
}

for (const conflict of ['wrong parent', 'previously indexed child']) {
  test(`a spawn link cannot authorize a ${conflict} at a new path during device recovery`, async t => {
    const s = await deviceShiftIndex(t, `spawn-${conflict}`);
    const a = writeParentWithSpawn(s);
    s.write('c');
    const previous = conflict === 'previously indexed child' ? s.write('d', 'a') : null;
    s.shift();
    const old = s.cursor(a);
    const before = s.texts();
    const d = previous ?? s.write('d', 'c');
    const moved = join(s.root, 'sessions', 'rollout-moved.jsonl');
    writeFileSync(moved, readFileSync(d, 'utf8').replaceAll('original-', 'modified-'));
    unlinkSync(d);
    for (const options of [{ changedPaths: [moved] }, {}]) {
      assert.equal(s.apply(s.plan(options)).incompleteProviders.has('codex'), true);
      assert.deepEqual(s.texts(), before);
      assert.equal(s.cursor(a), old);
      assert.equal(s.cursor(moved), undefined);
    }
  });
}

test('attached provenance distinguishes pending links from message-only and metric-only children', t => {
  const db = freshDb();
  t.after(() => db.close());
  db.exec(`
    ATTACH ':memory:' AS previous_obelisk;
    CREATE TABLE previous_obelisk.sessions AS SELECT * FROM sessions;
    CREATE TABLE previous_obelisk.subagents AS SELECT * FROM subagents;
    CREATE TABLE previous_obelisk.messages AS SELECT * FROM messages;
    INSERT INTO previous_obelisk.sessions(id, source, jsonl_path) VALUES ('p', 'codex', '/rollout.jsonl');
    INSERT INTO previous_obelisk.subagents(session_id,agent_id,parent_tool_use_id,duration_ms,total_tokens) VALUES
      ('p','pending','t1',NULL,NULL), ('p','tool','t2',NULL,NULL), ('p','duration','t3',0,NULL),
      ('p','tokens','t4',NULL,1), ('p','unknown',NULL,NULL,NULL);
    INSERT INTO previous_obelisk.messages(session_id,agent_id,content_type) VALUES ('p','tool','tool_use');
  `);
  const [session] = readProviderSessionProvenance(db, 'previous_obelisk');
  assert.deepEqual(session.linkOnlyMemberSessionIds, new Set(['pending']));
  assert.equal(session.memberSessionIds.length, 5);
  db.exec('DROP TABLE previous_obelisk.messages');
  const [legacy] = readProviderSessionProvenance(db, 'previous_obelisk');
  assert.equal(legacy.linkOnlyMemberSessionIds, undefined);
  assert.equal(legacy.memberSessionIds.length, 5);
});

for (const role of ['parent', 'child']) {
  test(`a new path cannot reassign an isolated ${role}'s message IDs`, async t => {
    const s = await deviceShiftIndex(t, `isolated-${role}-reassigned`, true);
    const a = s.write('a');
    const d = s.write('d', 'a');
    s.write('c');
    s.shift();
    const old = [s.cursor(a), s.cursor(d)];
    unlinkSync(a);
    unlinkSync(d);
    s.apply();
    const moved = join(s.root, 'sessions', 'rollout-moved.jsonl');
    const src = role === 'parent' ? s.write('a', 'c') : s.write('d');
    writeFileSync(moved, readFileSync(src, 'utf8').replaceAll('original-', 'modified-'));
    unlinkSync(src);
    const b = s.write('b');
    for (const options of [{ changedPaths: [moved, b] }, {}]) {
      assert.equal(s.apply(s.plan(options)).incompleteProviders.has('codex'), true);
      assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d']);
      assert.deepEqual([s.cursor(a), s.cursor(d)], old);
      assert.equal(s.path('d'), undefined);
      assert.equal(s.cursor(moved), undefined);
    }
  });
}

for (const before of ['guardian', 'ordinary rollout', 'child']) {
  test(`${before} cannot switch to a retained owner between discovery and parsing`, async t => {
    const s = await deviceShiftIndex(t, `retarget-${before}`, true);
    const a = s.write('a');
    s.write('c');
    s.shift();
    unlinkSync(a);
    s.apply();
    const file = before === 'guardian' ? writeGuardianAtNewPath(s, 'e')
      : s.write('e', before === 'child' ? 'c' : undefined);
    const plan = s.plan({ changedPaths: [file] });
    if (before === 'child') {
      writeFileSync(file, readFileSync(file, 'utf8').replaceAll(s.id('c'), s.id('a')));
    } else {
      writeFileSync(file, readFileSync(s.write('a'), 'utf8').replaceAll('original-', 'modified-'));
      unlinkSync(a);
    }
    assert.throws(() => s.apply(plan), /target changed/i);
    s.apply();
    assert.deepEqual(s.texts(), ['original-a', 'original-c']);
    assert.equal(s.path('a'), a);
    assert.equal(s.cursor(file), undefined);
  });
}

test('a conflicting spawn event remains visible without reassigning a retained child', async t => {
  const s = await deviceShiftIndex(t, 'retained-spawn', true);
  const a = writeParentWithSpawn(s);
  const d = s.write('d', 'a');
  s.write('c');
  s.shift();
  unlinkSync(a);
  unlinkSync(d);
  s.apply();
  const b = writeParentWithSpawn(s, 'b');
  s.apply(s.plan({ changedPaths: [b] }));
  assert.equal(s.owner('d'), `codex:${s.id('a')}`);
  assert.equal(s.spawns('b'), 1);
  const guardian = writeGuardianAtNewPath(s, 'd');
  for (const options of [{ changedPaths: [guardian] }, {}]) {
    assert.equal(s.apply(s.plan(options)).incompleteProviders.has('codex'), true);
    assert.deepEqual(s.texts(), ['original-a', 'original-b', 'original-c', 'original-d']);
    assert.equal(s.cursor(guardian), undefined);
    assert.equal(s.owner('d'), `codex:${s.id('a')}`);
  }
});
