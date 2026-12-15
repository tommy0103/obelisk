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
import { createProviderIndexPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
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

  // Initial discovery and persistence of parent + child
  const initialUnits = provider.discover({ lastCursor: (k) => cursorMap.get(k) ?? null });
  assert.equal(initialUnits.length, 2);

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
    assert.equal(compressed.items.length, 2);
    assert.ok(compressed.items.every(item => item.unit.atomicGroup === compressed.items[0].unit.atomicGroup));
    assert.deepEqual(projection(), initial, 'a torn line in a child rollout is skipped without blocking archive replacement');
    writeFileSync(child, childBytes);
    run([child]);
    assert.deepEqual(projection(), initial);
    writeFileSync(plain, bytes); // upstream materializes into a new inode
    unlinkSync(archive);
    const resumedPlan = createProviderIndexPlan(db, registry, { changedPaths: [plain, archive], readMode: 'strict' });
    assert.equal(resumedPlan.items.length, 2);
    writeFileSync(child, '');
    db.exec('BEGIN');
    assert.throws(() => indexProviderPlanStrict({ db, plan: resumedPlan }), /complete stable snapshot/);
    db.exec('ROLLBACK');
    assert.deepEqual(projection(), initial, 'identity lost after census cannot commit a partial family');
    writeFileSync(child, childBytes);
    const failing = { ...provider, *parse(unit, cursor) {
      if (unit.key === child) throw new Error('injected child source failure');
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

function indexCodexRoot(root, db) {
  const registry = createProviderRegistry([createCodexProvider({ rootDir: root })]);
  return changedPaths => {
    const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: 'strict' });
    db.exec('BEGIN');
    try { indexProviderPlanStrict({ db, plan }); db.exec('COMMIT'); }
    catch (error) { db.exec('ROLLBACK'); throw error; }
    return plan;
  };
}

function familyProjection(db) {
  return ['messages', 'tool_calls', 'tool_results', 'subagents'].map(table =>
    JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))));
}

test('two compressed rollouts sharing a root ID index the same on an incremental refresh as on a fresh index', () => {
  // Issue #370. Codex names a later rollout of a thread `<thread>_<rollout>`,
  // and its session_meta still names the thread as a parentless root. Here
  // both archives decompress to the same captured bytes, as in the issue's
  // reproduction, so the session's rows must not change at all.
  const root = makeTempDir('obelisk-codex-shared-root-');
  const dir = join(root, 'sessions', '2026', '11', '09');
  mkdirSync(dir, { recursive: true });
  const threadId = '019ed000-0000-7000-8000-000000000370';
  const rolloutId = '019ed000-0000-7000-8000-000000000371';
  const lines = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url))
    .toString().trimEnd().split('\n').map(JSON.parse);
  lines[0].payload.id = threadId;
  const bytes = Buffer.from(lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const sessionId = `codex:${threadId}`;
  const plain = join(dir, `rollout-2026-11-09T10-00-00-${threadId}.jsonl`);
  const archive = `${plain}.zst`;
  const laterArchive = join(dir, `rollout-2026-11-09T10-00-00-${threadId}_${rolloutId}.jsonl.zst`);

  writeFileSync(plain, bytes);
  const db = freshDb();
  const run = indexCodexRoot(root, db);
  const freshDbForPair = freshDb();
  try {
    run();
    const initial = familyProjection(db);
    const userMessage = lines.find(line => line.type === 'event_msg' && line.payload.type === 'user_message').payload.message;
    const userMessageCount = db.prepare('SELECT count(*) n FROM messages WHERE session_id=? AND text=?').get(sessionId, userMessage).n;
    assert.ok(userMessageCount > 0);

    writeFileSync(archive, zstdCompressSync(bytes));
    writeFileSync(laterArchive, zstdCompressSync(bytes));
    unlinkSync(plain);
    const refresh = run([plain, archive, laterArchive]);
    assert.equal(refresh.incompleteProviders.has('codex'), false, 'incremental refresh completes');
    assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n, 1, 'one searchable session');
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE session_id=? AND text=?').get(sessionId, userMessage).n, userMessageCount,
      'the test message appears exactly as often as before the archives replaced the plain rollout');
    assert.deepEqual(familyProjection(db), initial);

    for (let i = 0; i < 2; i++) {
      const again = run();
      assert.equal(again.incompleteProviders.has('codex'), false, `unchanged query ${i + 1} completes`);
      assert.deepEqual(again.inventoryIssues ?? [], [], `unchanged query ${i + 1} reports no inventory issue`);
      assert.equal(again.items.length, 0, `unchanged query ${i + 1} replays nothing`);
    }
    assert.deepEqual(familyProjection(db), initial);

    indexCodexRoot(root, freshDbForPair)();
    assert.equal(freshDbForPair.prepare('SELECT count(*) n FROM sessions').get().n, 1);
    assert.deepEqual(familyProjection(freshDbForPair), initial, 'a fresh index of the same archives agrees');
  } finally { db.close(); freshDbForPair.close(); }
});

test('a genuine child archive still contributes to its root after the plain root is archived', () => {
  // The issue's control case: the second archive keeps the `<thread>_<id>`
  // name but its session_meta names a parent, so it is a child contributor.
  const root = makeTempDir('obelisk-codex-shared-root-child-');
  const dir = join(root, 'sessions', '2026', '11', '09');
  mkdirSync(dir, { recursive: true });
  const threadId = '019ed000-0000-7000-8000-000000000372';
  const childId = '019ed000-0000-7000-8000-000000000373';
  const lines = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url))
    .toString().trimEnd().split('\n').map(JSON.parse);
  lines[0].payload.id = threadId;
  const childLines = structuredClone(lines);
  childLines[0].payload.id = childId;
  childLines[0].payload.source = { subagent: { thread_spawn: { parent_thread_id: threadId, agent_role: 'worker' } } };
  const bytes = Buffer.from(lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const childBytes = Buffer.from(childLines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const sessionId = `codex:${threadId}`;
  const plain = join(dir, `rollout-2026-11-09T10-00-00-${threadId}.jsonl`);
  const archive = `${plain}.zst`;
  const childArchive = join(dir, `rollout-2026-11-09T10-00-00-${threadId}_${childId}.jsonl.zst`);

  writeFileSync(plain, bytes);
  const db = freshDb();
  const run = indexCodexRoot(root, db);
  const freshDbForPair = freshDb();
  try {
    run();
    writeFileSync(archive, zstdCompressSync(bytes));
    writeFileSync(childArchive, zstdCompressSync(childBytes));
    unlinkSync(plain);
    const refresh = run([plain, archive, childArchive]);
    assert.equal(refresh.incompleteProviders.has('codex'), false);
    assert.ok(db.prepare('SELECT count(*) n FROM messages WHERE session_id=? AND agent_id IS NOT NULL').get(sessionId).n > 0,
      'the child contributes its messages to the root session');
    assert.equal(db.prepare('SELECT count(*) n FROM subagents WHERE session_id=?').get(sessionId).n, 1);
    indexCodexRoot(root, freshDbForPair)();
    assert.deepEqual(familyProjection(db), familyProjection(freshDbForPair), 'a fresh index of the same archives agrees');
  } finally { db.close(); freshDbForPair.close(); }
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
      ...fs,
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
    assert.equal(settled.items.length, 2);
    assert.equal(settled.items[0].unit.atomicGroup, settled.items[1].unit.atomicGroup);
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
      ...fs,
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
      planWithChild.items.map(item => item.unit.key).sort(),
      [targetChildZst, targetZst].sort(),
      'transition plans the complete target family',
    );
    assert.equal(planWithChild.items[0].unit.atomicGroup, planWithChild.items[1].unit.atomicGroup);
    assert.equal(opened.includes(otherRootZst), false, 'unrelated root archive is not opened');
    assert.equal(opened.includes(otherChildZst), false, 'unrelated child archive is not opened');
    assert.equal(opened.includes(guardianZst), false, 'unrelated guardian archive is not opened');
    db.exec('BEGIN');
    indexProviderPlanStrict({ db, plan: planWithChild });
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id=?').get(`codex:${targetParentId}`).n, 1);

    // 2. Legacy metadata-less codex-zst-v2 cursors: a childless archive transition
    //    still skips unrelated unchanged legacy archives.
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
    assert.deepEqual(soloPlan.items.map(item => item.unit.key), [soloZst]);
    assert.equal(opened.includes(otherRootZst), false, 'legacy unrelated root archive is not opened');
    assert.equal(opened.includes(otherChildZst), false, 'legacy unrelated child archive is not opened for childless target');
    assert.equal(opened.includes(guardianZst), false, 'legacy unrelated guardian archive is not opened for childless target');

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
      ...fs,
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
      ...fs,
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
      ...fs,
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
