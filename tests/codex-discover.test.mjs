// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex discovery skip logic (#114): a transcript whose cursor signature still
// matches — guardian or not — is skipped without reading its contents. Guardian
// detection only runs for files that actually need re-parsing; stale guardian
// rows from pre-fix databases are retracted by the marker-driven full replay
// instead. Codex cursors use the shared mtime+ctime+size+inode signature
// (CONTRIBUTING), so a same-mtime rewrite is re-planned even for guardians.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { makeTempDir } from './temp-dirs.mjs';

const GUARDIAN_ID = '019ed5c4-8d52-7bc0-91f3-447a15e987d1';
const PLAIN_ID = '019e8951-3e7d-7343-a3e3-05bff48a317d';

const GUARDIAN_META = {
  thread_source: 'subagent',
  source: { subagent: { other: 'guardian' } },
};

function writeRollout(rootDir, id, metaExtra) {
  const dir = join(rootDir, 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-06-15T10-00-00-${id}.jsonl`);
  writeFileSync(path, [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-06-15T10:00:00Z',
      payload: { id, timestamp: '2026-06-15T10:00:00Z', cwd: '/tmp/cdx', cli_version: '1.0', ...metaExtra },
    }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'hello' } }),
    '',
  ].join('\n'));
  return path;
}

// `${mtime}:${lines}:${size}:${ctimeMs}:${ino}:codex-basic-v2:${dev}` — see codexCursorSignatureDiffers.
// Use bigint stats and codex-basic-v2 so NTFS inodes above Number.MAX_SAFE_INTEGER
// are not rejected by safeLegacyIdentity on the legacy 5-part cursor format.
function cursorFor(path, overrides = {}) {
  const s = statSync(path, { bigint: true });
  const millis = (ns) => Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1_000_000;
  const dev = String(BigInt.asUintN(64, BigInt(s.dev)));
  const ino = String(BigInt.asUintN(64, BigInt(s.ino)));
  return [
    overrides.mtimeMs ?? millis(s.mtimeNs),
    2,
    overrides.size ?? Number(s.size),
    millis(s.ctimeNs),
    ino,
    'codex-basic-v2',
    dev,
  ].join(':');
}

function discoverWith(rootDir, cursors) {
  return createCodexProvider({ rootDir }).discover({
    lastCursor: (key) => cursors.get(key) ?? null,
  });
}

test('codex discovery skips guardian and plain transcripts with matching cursor signatures', () => {
  const rootDir = makeTempDir('obelisk-codex-discover-');
  const guardianPath = writeRollout(rootDir, GUARDIAN_ID, GUARDIAN_META);
  const plainPath = writeRollout(rootDir, PLAIN_ID, {});
  const cursors = new Map([
    [guardianPath, cursorFor(guardianPath)],
    [plainPath, cursorFor(plainPath)],
  ]);

  assert.deepEqual(discoverWith(rootDir, cursors), [], 'both cursor-clean files are skipped');
});

test('codex discovery re-plans a guardian transcript rewritten at the same mtime', () => {
  const rootDir = makeTempDir('obelisk-codex-discover-');
  const guardianPath = writeRollout(rootDir, GUARDIAN_ID, GUARDIAN_META);
  // Same mtime, different size: a same-millisecond append must not be skipped.
  const cursors = new Map([[guardianPath, cursorFor(guardianPath, { size: statSync(guardianPath).size + 1 })]]);

  const units = discoverWith(rootDir, cursors);
  assert.equal(units.length, 1, 'a changed signature forces re-planning');
  assert.equal(units[0].sessionId, '', 'guardian units carry no session id');
  assert.equal(units[0].meta.guardian, true, 'guardian detection runs for re-planned files');
});

test('codex discovery recognizes a legacy guardian model before session metadata', () => {
  const rootDir = makeTempDir('obelisk-codex-discover-');
  const dir = join(rootDir, 'sessions', '2026', '06', '15');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-2026-06-15T10-00-00-${GUARDIAN_ID}.jsonl`);
  writeFileSync(path, [
    JSON.stringify({ type: 'turn_context', payload: { model: 'codex-auto-review' } }),
    JSON.stringify({
      type: 'session_meta',
      payload: { id: GUARDIAN_ID, cwd: '/tmp/cdx', thread_source: 'subagent' },
    }),
    '',
  ].join('\n'));

  const units = discoverWith(rootDir, new Map());
  assert.equal(units[0].sessionId, '');
  assert.equal(units[0].meta.guardian, true);
});

test('codex discovery fails closed on a legacy mtime-only cursor, even at the current mtime', () => {
  const rootDir = makeTempDir('obelisk-codex-discover-');
  const guardianPath = writeRollout(rootDir, GUARDIAN_ID, GUARDIAN_META);
  // A two-part cursor cannot prove the file is unchanged, so it re-parses
  // once and upgrades to the full signature — even when mtimes match.
  const legacyCursor = `${String(statSync(guardianPath).mtimeMs)}:2`;
  const cursors = new Map([[guardianPath, legacyCursor]]);

  const units = discoverWith(rootDir, cursors);
  assert.equal(units.length, 1, 'a legacy cursor at the current mtime is re-planned');
  assert.equal(units[0].meta.guardian, true);
});

test('codex discovery honors an exact changedPaths report over a matching cursor', () => {
  const rootDir = makeTempDir('obelisk-codex-discover-');
  const guardianPath = writeRollout(rootDir, GUARDIAN_ID, GUARDIAN_META);
  const plainPath = writeRollout(rootDir, PLAIN_ID, {});
  const cursors = new Map([
    [guardianPath, cursorFor(guardianPath)],
    [plainPath, cursorFor(plainPath)],
  ]);

  // The watcher path: an exact change report must re-plan the file even when
  // its cursor signature still matches.
  const units = createCodexProvider({ rootDir }).discover({
    lastCursor: (key) => cursors.get(key) ?? null,
    changedPaths: [guardianPath],
  });
  assert.deepEqual(units.map((u) => u.key), [guardianPath], 'only the reported file is re-planned');
});

test('ADR-0023 root-tree discovery groups 3-level R -> C -> G across days/archives, suppresses rootless orphans and cycles, routes changedPaths, and expands watchHints', async () => {
  const { unlinkSync } = await import('node:fs');
  const { zstdCompressSync } = await import('node:zlib');
  const { DatabaseSync } = await import('node:sqlite');
  const { installSchema } = await import('../packages/core/src/db.ts');
  const { persist } = await import('../packages/core/src/persist.ts');
  const { readRecentTranscriptHints } = await import('../packages/core/src/provider-indexing.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');

  const rootDir = makeTempDir('obelisk-codex-root-tree-discover-');
  const day1 = join(rootDir, 'sessions', '2026', '06', '20');
  const day2 = join(rootDir, 'sessions', '2026', '06', '21');
  const archive = join(rootDir, 'archived_sessions');
  mkdirSync(day1, { recursive: true });
  mkdirSync(day2, { recursive: true });
  mkdirSync(archive, { recursive: true });

  const R = '019f3000-0000-7000-8000-000000000001';
  const C_PLAIN = '019f3000-0000-7000-8000-000000000002';
  const C_ZST = '019f3000-0000-7000-8000-000000000003';
  const G = '019f3000-0000-7000-8000-000000000004';
  const ORPHAN = '019f3000-0000-7000-8000-000000000099';
  const CYC_A = '019f3000-0000-7000-8000-0000000000aa';
  const CYC_B = '019f3000-0000-7000-8000-0000000000bb';

  const rootPath = join(day1, `rollout-2026-06-20T10-00-00-${R}.jsonl`);
  const childPlainPath = join(day1, `rollout-2026-06-20T10-01-00-${C_PLAIN}.jsonl`);
  const childZstPath = join(archive, `rollout-2026-06-20T10-02-00-${C_ZST}.jsonl.zst`);
  const grandchildPath = join(day2, `rollout-2026-06-21T09-00-00-${G}.jsonl`);
  const orphanPath = join(day2, `rollout-2026-06-21T09-05-00-${ORPHAN}.jsonl`);
  const cycAPath = join(day2, `rollout-2026-06-21T09-06-00-${CYC_A}.jsonl`);
  const cycBPath = join(day2, `rollout-2026-06-21T09-07-00-${CYC_B}.jsonl`);

  const mkLines = (id, parentId, depth, agentPath, text) => [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-06-20T10:00:00.000Z',
      payload: {
        id,
        timestamp: '2026-06-20T10:00:00.000Z',
        cwd: '/work/tree',
        cli_version: '0.179.0',
        ...(parentId
          ? {
              source: {
                subagent: {
                  thread_spawn: {
                    parent_thread_id: parentId,
                    depth,
                    agent_path: agentPath,
                    agent_role: 'worker',
                  },
                },
              },
            }
          : {}),
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:01.000Z',
      payload: { type: parentId ? 'agent_message' : 'user_message', message: text },
    }),
  ].join('\n') + '\n';

  writeFileSync(rootPath, mkLines(R, null, 0, null, 'root prompt'));
  writeFileSync(childPlainPath, mkLines(C_PLAIN, R, 1, '/root/c_plain', 'c_plain answer'));
  writeFileSync(childZstPath, zstdCompressSync(Buffer.from(mkLines(C_ZST, R, 1, '/root/c_zst', 'c_zst answer'), 'utf8')));
  writeFileSync(grandchildPath, mkLines(G, C_PLAIN, 2, '/root/c_plain/g', 'grandchild answer'));
  writeFileSync(orphanPath, mkLines(ORPHAN, '019f3000-0000-7000-8000-deadbeef0000', 1, '/root/orphan', 'orphan answer'));
  writeFileSync(cycAPath, mkLines(CYC_A, CYC_B, 1, '/root/cyc_a', 'cycle a'));
  writeFileSync(cycBPath, mkLines(CYC_B, CYC_A, 1, '/root/cyc_b', 'cycle b'));

  const provider = createCodexProvider({ rootDir });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1, 'entire R -> {C_PLAIN, C_ZST} -> G tree produces 1 root-tree IndexUnit while orphans and cycles emit 0');
  assert.equal(units[0].key, rootPath);
  assert.equal(units[0].sessionId, `codex:${R}`);

  const db = new DatabaseSync(':memory:');
  installSchema(db);
  const rootCursor = persist(db, units[0], provider.parse(units[0], null));
  const cursors = new Map([[rootPath, rootCursor]]);
  const indexedSessions = () => [{
    sessionId: `codex:${R}`,
    jsonlPath: rootPath,
    memberSessionIds: [`codex:${C_PLAIN}`, `codex:${C_ZST}`, `codex:${G}`],
  }];

  // Unchanged second pass converges to 0 units
  assert.deepEqual(
    provider.discover({ lastCursor: (k) => cursors.get(k) ?? null, indexedSessions }),
    [],
  );

  // changedPaths on depth=2 grandchild routes directly to rootPath
  const routedFromGrandchild = provider.discover({
    lastCursor: (k) => cursors.get(k) ?? null,
    indexedSessions,
    changedPaths: [grandchildPath],
  });
  assert.deepEqual(routedFromGrandchild.map((u) => u.key), [rootPath]);

  // watchHints expands rootPath + active .jsonl descendants from persisted index_state cursor
  const registry = createProviderRegistry([provider]);
  const hints = readRecentTranscriptHints(db, 64, registry);
  assert.ok(hints.includes(rootPath), 'watchHints includes root rollout');
  assert.ok(hints.includes(childPlainPath), 'watchHints includes active depth=1 .jsonl child');
  assert.ok(hints.includes(grandchildPath), 'watchHints includes active depth=2 .jsonl grandchild');

  // Deleting a child rollout and reporting its path in changedPaths still routes to owning rootPath via checkpointed treeMembers
  unlinkSync(grandchildPath);
  const routedDeleted = provider.discover({
    lastCursor: (k) => cursors.get(k) ?? null,
    indexedSessions,
    changedPaths: [grandchildPath],
  });
  assert.deepEqual(routedDeleted.map((u) => u.key), [rootPath]);
  db.close();
});

test('self-parented spoof rollout cannot infiltrate a valid root tree or clobber root messages, and archived .zst trees do not enter readRecentTranscriptHints', async () => {
  const { utimesSync } = await import('node:fs');
  const { zstdCompressSync } = await import('node:zlib');
  const { DatabaseSync } = await import('node:sqlite');
  const { installSchema } = await import('../packages/core/src/db.ts');
  const { persist } = await import('../packages/core/src/persist.ts');
  const { readRecentTranscriptHints } = await import('../packages/core/src/provider-indexing.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');

  const rootDir = makeTempDir('obelisk-codex-self-parent-and-zst-hints-');
  const d1 = join(rootDir, 'sessions', '2026', '06', '20');
  const d2 = join(rootDir, 'sessions', '2026', '06', '21');
  const archDir = join(rootDir, 'archived_sessions');
  mkdirSync(d1, { recursive: true });
  mkdirSync(d2, { recursive: true });
  mkdirSync(archDir, { recursive: true });

  const R = '019f3000-0000-7000-8000-000000000101';
  const G = '019f3000-0000-7000-8000-000000000102';
  const ZST_ONLY = '019f3000-0000-7000-8000-000000000103';

  const realRootPath = join(d1, `rollout-2026-06-20T23-55-00-${R}.jsonl`);
  const spoofSelfParentPath = join(d1, `rollout-2026-06-20T23-56-00-${R}-spoof.jsonl`);
  const nextDayChildPath = join(d2, `rollout-2026-06-21T02-30-00-${G}.jsonl`);
  const archivedZstRootPath = join(archDir, `rollout-2026-06-21T03-00-00-${ZST_ONLY}.jsonl.zst`);

  writeFileSync(
    realRootPath,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-06-20T23:55:00.000Z', payload: { id: R, timestamp: '2026-06-20T23:55:00.000Z', cwd: '/work/codex' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-20T23:55:01.000Z', payload: { type: 'user_message', message: 'Legitimate root prompt' } }),
    ].join('\n') + '\n',
  );
  // Spoofed file claiming id=R AND parent_thread_id=R
  writeFileSync(
    spoofSelfParentPath,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-20T23:56:00.000Z',
        payload: {
          id: R,
          timestamp: '2026-06-20T23:56:00.000Z',
          cwd: '/work/codex',
          source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-06-20T23:56:01.000Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Self-parent spoof clobbering root!' }] },
      }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    nextDayChildPath,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-21T02:30:00.000Z',
        payload: {
          id: G,
          timestamp: '2026-06-21T02:30:00.000Z',
          cwd: '/work/codex',
          source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-06-21T02:30:05.000Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Overnight child completion' }] },
      }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    archivedZstRootPath,
    zstdCompressSync(
      Buffer.from(
        [
          JSON.stringify({ type: 'session_meta', timestamp: '2026-06-21T03:00:00.000Z', payload: { id: ZST_ONLY, timestamp: '2026-06-21T03:00:00.000Z', cwd: '/work/codex' } }),
          JSON.stringify({ type: 'event_msg', timestamp: '2026-06-21T03:00:01.000Z', payload: { type: 'user_message', message: 'Archived zst root' } }),
        ].join('\n') + '\n',
        'utf8',
      ),
    ),
  );

  const day1 = new Date('2026-06-20T23:55:01.000Z');
  const day2 = new Date('2026-06-21T02:30:05.000Z');
  const day2Late = new Date('2026-06-21T03:00:01.000Z');
  utimesSync(realRootPath, day1, day1);
  utimesSync(nextDayChildPath, day2, day2);
  utimesSync(archivedZstRootPath, day2Late, day2Late);

  const provider = createCodexProvider({ rootDir });
  const registry = createProviderRegistry([provider]);
  const db = new DatabaseSync(':memory:');
  installSchema(db);
  for (const u of provider.discover({ lastCursor: () => null })) {
    persist(db, u, provider.parse(u, null));
  }

  // 1. Spoofed self-parent file was rejected: root message intact, zero self-referential subagent rows
  assert.deepEqual(
    db.prepare('SELECT uuid, agent_id, is_sidechain, text FROM messages WHERE session_id = ? ORDER BY uuid').all(`codex:${R}`).map(r => ({ ...r })),
    [
      { uuid: `codex:${R}:000002`, agent_id: null, is_sidechain: 0, text: 'Legitimate root prompt' },
      { uuid: `codex:${G}:000002`, agent_id: `codex:${G}`, is_sidechain: 1, text: 'Overnight child completion' },
    ],
  );
  assert.equal(
    db.prepare('SELECT COUNT(*) AS c FROM subagents WHERE agent_id = session_id').get().c,
    0,
    'self-referential subagents row (agent_id === session_id) must never be emitted',
  );

  // 2. Multi-day child updates sessions.ended_at and index_state.mtime
  assert.equal(
    db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(`codex:${R}`).ended_at,
    '2026-06-21T02:30:05.000Z',
    'external sessions.ended_at must include overnight descendant activity',
  );
  assert.ok(
    db.prepare('SELECT mtime FROM index_state WHERE jsonl_path = ?').get(realRootPath).mtime >= day2.getTime(),
    'root-tree index_state.mtime must reflect newer active descendant mtime',
  );

  // 3. Immutable .jsonl.zst archive is excluded from readRecentTranscriptHints
  const hints = readRecentTranscriptHints(db, 64, registry);
  assert.equal(hints.includes(archivedZstRootPath), false, 'immutable .jsonl.zst archives must not consume hot-watcher hint slots');
  assert.ok(hints.includes(realRootPath) && hints.includes(nextDayChildPath));
  db.close();
});
