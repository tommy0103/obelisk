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

test('createProviderIndexPlan and codex.discover() bound index_state SQL queries and avoid redundant cursor JSON decodes', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { installSchema } = await import('../packages/core/src/db.ts');
  const {
    createProviderIndexPlan,
    indexProviderPlan,
    writeProviderIndexMarkers,
  } = await import('../packages/core/src/provider-indexing.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');
  const { nodeSqliteTransactionAdapter, runWriteTransaction } = await import('../packages/core/src/tx.ts');

  const home = makeTempDir('obelisk-codex-memo-');
  const rootDir = join(home, '.codex');
  const dayDir = join(rootDir, 'sessions', '2026', '12', '30');
  mkdirSync(dayDir, { recursive: true });

  const rootPaths = [];
  for (let r = 0; r < 6; r++) {
    const rootId = `01a29000-0000-7000-8000-${String(r).padStart(12, '0')}`;
    const rootPath = join(dayDir, `rollout-2026-12-30T10-00-${String(r).padStart(2, '0')}-${rootId}.jsonl`);
    rootPaths.push(rootPath);
    writeFileSync(rootPath, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-30T10:00:00.000Z', payload: { id: rootId, timestamp: '2026-12-30T10:00:00.000Z', cwd: '/work/repo' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-30T10:00:01.000Z', payload: { type: 'user_message', message: `Root ${r}` } }),
      '',
    ].join('\n'));
    for (let c = 0; c < 4; c++) {
      const childId = `01a29001-${String(r).padStart(4, '0')}-7000-8000-${String(c).padStart(12, '0')}`;
      const childPath = join(dayDir, `rollout-2026-12-30T10-01-${String(c).padStart(2, '0')}-${childId}.jsonl`);
      writeFileSync(childPath, [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-30T10:00:01.000Z',
          payload: { id: childId, timestamp: '2026-12-30T10:00:01.000Z', cwd: '/work/repo', source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1 } } } },
        }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-30T10:00:02.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: `Child ${r}-${c}` }] } }),
        '',
      ].join('\n'));
    }
  }

  const db = new DatabaseSync(':memory:');
  installSchema(db);
  const provider = createCodexProvider({ rootDir, homeDir: home });
  const registry = createProviderRegistry([provider]);
  const txDb = nodeSqliteTransactionAdapter(db);
  const initPlan = createProviderIndexPlan(db, registry, { force: false });
  const initRes = indexProviderPlan({
    db,
    plan: initPlan,
    runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
    onError: (err) => { throw err; },
  });
  assert.equal(initRes.complete, true);
  writeProviderIndexMarkers(db, initPlan, initRes);

  // Append to 1 root so target-family collection also runs during full discovery.
  writeFileSync(
    rootPaths[0],
    `${JSON.stringify({ type: 'response_item', timestamp: '2026-12-30T10:05:00.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Appended turn' }] } })}\n`,
    { flag: 'a' },
  );

  const countPlan = (planOpts) => {
    let pointQueries = 0;
    let bulkLoads = 0;
    let jsonParses = 0;
    const origParse = JSON.parse;
    JSON.parse = function countedParse(text, reviver) {
      jsonParses++;
      return origParse.call(this, text, reviver);
    };
    const trackedDb = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql) => {
            const stmt = target.prepare(sql);
            if (!sql.includes('index_state')) return stmt;
            const isBulk = /SELECT \* FROM main\.index_state\b/.test(sql);
            return new Proxy(stmt, {
              get(st, sp) {
                if (sp === 'get' || sp === 'all') {
                  return (...args) => {
                    if (isBulk) bulkLoads++;
                    else if (sql.includes('WHERE jsonl_path = ?')) pointQueries++;
                    return st[sp](...args);
                  };
                }
                const v = Reflect.get(st, sp, st);
                return typeof v === 'function' ? v.bind(st) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    try {
      const plan = createProviderIndexPlan(trackedDb, registry, planOpts);
      return { plan, pointQueries, bulkLoads, jsonParses };
    } finally {
      JSON.parse = origParse;
    }
  };

  // 1. Full inventory scan loads index_state once (0 point queries) and decodes each unique cursor at most once.
  const full = countPlan({ force: false });
  assert.deepEqual(full.plan.items.map((item) => item.unit.key), [rootPaths[0]]);
  assert.equal(full.bulkLoads, 1, 'full inventory plan should load index_state in a single bulk query');
  assert.equal(full.pointQueries, 0, 'full inventory plan should not issue per-file index_state point queries');
  // 6 roots + 24 children = 30 files + 1 shared store suffix + 1 changed-file header = ~32 parses
  // (before memoization this exact fixture performed >350 JSON.parse calls).
  assert.ok(full.jsonParses <= 45, `expected bounded cursor JSON parses (<=45), got ${full.jsonParses}`);

  // 2. Incremental changedPaths scan skips the bulk table load and memoizes point lookups per distinct key.
  const inc = countPlan({ force: false, changedPaths: [rootPaths[0]] });
  assert.deepEqual(inc.plan.items.map((item) => item.unit.key), [rootPaths[0]]);
  assert.equal(inc.bulkLoads, 0, 'incremental changedPaths plan must not scan the full index_state table');
  assert.ok(inc.pointQueries <= 35, `expected memoized point queries (<=35), got ${inc.pointQueries}`);
  db.close();
});

test('codex multi-subagent root cursors unwrap and deflate treeMembers with z. prefix, preserve backward compatibility, and fail closed on tampered payloads', async () => {
  const { appendFileSync, readFileSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { deflateSync, inflateSync } = await import('node:zlib');
  const { createProviderIndexPlan, indexProviderPlanStrict } = await import('../packages/core/src/provider-indexing.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');

  const home = makeTempDir('obelisk-codex-compact-tree-');
  const rootDir = join(home, '.codex');
  const sessionsDir = join(rootDir, 'sessions', '2026', '12', '30');
  mkdirSync(sessionsDir, { recursive: true });
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec(schema);

  const rootId = '019f0000-0000-7000-8000-000000000001';
  const rootPath = join(sessionsDir, `rollout-2026-12-30T10-00-00-${rootId}.jsonl`);
  writeFileSync(rootPath, [
    { timestamp: '2026-12-30T10:00:00Z', type: 'session_meta', payload: { id: rootId, cwd: '/repo/compact-tree', timestamp: '2026-12-30T10:00:00Z' } },
    { timestamp: '2026-12-30T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'coordinate 16 subagents' } },
    { timestamp: '2026-12-30T10:00:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'spawning subagents' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  const childPaths = [];
  const childIds = [];
  for (let c = 0; c < 16; c++) {
    const cid = `019f0000-0000-7000-8001-${String(c).padStart(12, '0')}`;
    childIds.push(cid);
    const cPath = join(sessionsDir, `rollout-2026-12-30T10-01-${String(c).padStart(2, '0')}-${cid}.jsonl`);
    childPaths.push(cPath);
    const body = `subagent ${c} detailed findings: ` + 'verified invariant alpha beta gamma delta '.repeat(20);
    writeFileSync(cPath, [
      {
        timestamp: '2026-12-30T10:01:00Z',
        type: 'session_meta',
        payload: {
          id: cid,
          cwd: '/repo/compact-tree',
          timestamp: '2026-12-30T10:01:00Z',
          source: { subagent: { thread_spawn: { parent_thread_id: rootId, depth: 1, agent_role: 'worker', agent_nickname: `w${c}` } } },
        },
      },
      { timestamp: '2026-12-30T10:01:01Z', type: 'event_msg', payload: { type: 'user_message', message: `task ${c}` } },
      { timestamp: '2026-12-30T10:01:02Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: body }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  }

  const provider = createCodexProvider({ roots: [rootDir], homeDir: home });
  const registry = createProviderRegistry([provider]);
  const initialPlan = createProviderIndexPlan(db, registry, { force: true });
  assert.equal(indexProviderPlanStrict({ db, plan: initialPlan }).complete, true);

  const storedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(rootPath).cursor;
  const storeIdx = storedCursor.indexOf(':codex-store-v1:');
  const base = storeIdx >= 0 ? storedCursor.slice(0, storeIdx) : storedCursor;
  const parts = base.split(':');
  assert.equal(parts.length, 6, 'compact z. cursor payload must keep exact 6-part colon framing');
  assert.ok(parts[5].startsWith('z.'), `expected z. compressed root payload, got prefix ${parts[5].slice(0, 12)}`);

  // Verify wire unwrapping & substantial size reduction vs uncompressed double-base64url layout.
  const wireJson = JSON.parse(inflateSync(Buffer.from(parts[5].slice(2), 'base64url')).toString('utf8'));
  assert.equal(Object.keys(wireJson.treeMembers).length, 16);
  assert.ok(
    Object.values(wireJson.treeMembers).every((entry) => Array.isArray(entry) && entry[0] === 0),
    'plain child cursors should unwrap into [0, prefix5, stateObj] tuples before deflate',
  );
  // Reconstruct the uncompressed legacy double-base64url payload for size & compatibility checks.
  const legacyMembers = Object.fromEntries(
    Object.entries(wireJson.treeMembers).map(([k, [, prefix5, stateObj]]) => [
      k,
      `${prefix5}:${Buffer.from(JSON.stringify(stateObj)).toString('base64url')}`,
    ]),
  );
  const legacyB64 = Buffer.from(JSON.stringify({ ...wireJson, treeMembers: legacyMembers })).toString('base64url');
  assert.ok(
    parts[5].length * 3 < legacyB64.length,
    `expected >=3x shrink vs double-base64url (compact=${parts[5].length}, legacy=${legacyB64.length})`,
  );

  // Steady-state discovery skips unchanged compact z. root tree cleanly.
  assert.equal(createProviderIndexPlan(db, registry, { force: false }).items.length, 0);

  // raw() resolves a child message through the z.-compressed root cursor.
  const rawChild = provider.raw({
    messageUuid: `codex:${childIds[0]}:000003`,
    agentId: `codex:${childIds[0]}`,
    session: { id: `codex:${rootId}`, jsonl_path: rootPath },
    cursor: storedCursor,
    cursorForPath: (p) => db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(p)?.cursor ?? null,
  });
  assert.match(rawChild?.messageText ?? '', /subagent 0 detailed findings/);

  // Appending to one subagent re-plans the tree and converges cleanly.
  appendFileSync(
    childPaths[0],
    JSON.stringify({ timestamp: '2026-12-30T10:05:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'appended child reply' }] } }) + '\n',
  );
  const incPlan = createProviderIndexPlan(db, registry, { force: false });
  assert.equal(incPlan.items.length, 1);
  assert.equal(indexProviderPlanStrict({ db, plan: incPlan }).complete, true);
  assert.equal(createProviderIndexPlan(db, registry, { force: false }).items.length, 0);
  const updatedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(rootPath).cursor;

  // Backward compatibility: an equivalent legacy uncompressed double-base64url cursor skips re-indexing.
  const updatedStoreTail = updatedCursor.includes(':codex-store-v1:')
    ? updatedCursor.slice(updatedCursor.indexOf(':codex-store-v1:'))
    : '';
  const updatedParts = updatedCursor.split(':codex-store-v1:')[0].split(':');
  const updatedWire = JSON.parse(inflateSync(Buffer.from(updatedParts[5].slice(2), 'base64url')).toString('utf8'));
  const updatedLegacyMembers = Object.fromEntries(
    Object.entries(updatedWire.treeMembers).map(([k, entry]) => [
      k,
      Array.isArray(entry) ? `${entry[1]}:${Buffer.from(JSON.stringify(entry[2])).toString('base64url')}` : entry,
    ]),
  );
  const legacyCursor = `${updatedParts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify({ ...updatedWire, treeMembers: updatedLegacyMembers })).toString('base64url')}${updatedStoreTail}`;
  db.prepare('UPDATE index_state SET cursor = ? WHERE jsonl_path = ?').run(legacyCursor, rootPath);
  assert.equal(createProviderIndexPlan(db, registry, { force: false }).items.length, 0);

  // Fail-closed security checks: every tampered/malformed z. payload must force re-planning.
  const validZlibBytes = Buffer.from(updatedParts[5].slice(2), 'base64url');
  const trailingGarbage = `z.${Buffer.concat([validZlibBytes, Buffer.from([0x00])]).toString('base64url')}`;
  const badTupleTag = `z.${deflateSync(Buffer.from(JSON.stringify({ ...updatedWire, treeMembers: { [childPaths[0]]: [99, '1:2:3:4:5', {}] } }))).toString('base64url')}`;
  const nestedTag2 = `z.${deflateSync(Buffer.from(JSON.stringify({ ...updatedWire, treeMembers: { [childPaths[0]]: [2, '1:2:3:4:5', { treeMembers: {} }] } }))).toString('base64url')}`;
  const rawSmuggledTuple = Buffer.from(JSON.stringify({ ...updatedWire, treeMembers: { [childPaths[0]]: [0, '1:2:3:4:5', {}] } })).toString('base64url');
  const zipBomb = `z.${deflateSync(Buffer.alloc(17 * 1024 * 1024, 0x41)).toString('base64url')}`;
  for (const [caseName, badPayload] of [
    ['non-canonical padding', `${updatedParts[5]}=`],
    ['trailing bytes after zlib stream', trailingGarbage],
    ['unknown treeMembers tuple tag', badTupleTag],
    ['recursive treeMembers in tag 2', nestedTag2],
    ['smuggled tuple in uncompressed payload', rawSmuggledTuple],
    ['>16MiB inflated zip bomb', zipBomb],
  ]) {
    const tampered = `${updatedParts.slice(0, 5).join(':')}:${badPayload}${updatedStoreTail}`;
    db.prepare('UPDATE index_state SET cursor = ? WHERE jsonl_path = ?').run(tampered, rootPath);
    assert.equal(
      createProviderIndexPlan(db, registry, { force: false }).items.length,
      1,
      `tampered z. cursor must fail closed and re-plan: ${caseName}`,
    );
  }
  db.close();
});
