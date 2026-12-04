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

  // Verify zst cursor format: mtime:lines:size:ctimeMs:ino:codex-zst-v2:dev
  const parts = zstRes.ret.split(':');
  assert.equal(parts.length, 7);
  assert.equal(parts[5], 'codex-zst-v2');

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
