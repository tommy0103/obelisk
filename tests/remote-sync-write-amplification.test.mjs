// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  resolveActiveRemoteTarget,
  writePersistedRemoteConfig,
} from '../packages/core/src/remote-config.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { exactStatSync } from '../packages/core/src/providers/exact-stat.ts';
import { createServeWriterClient } from '../packages/core/src/serve-writer-client.ts';
import { createServeWriterDbManager } from '../packages/core/src/serve-writer-db.ts';
import {
  computeUsfHeadId,
  decodeSyncPushBody,
  encodeSyncPushBody,
} from '../packages/core/src/sync-protocol.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { preferredUsfCodec } from '../packages/core/src/usf-codec.ts';
import { makeTempDir } from './temp-dirs.mjs';

function createIsolatedRegistryForHome(home) {
  return createBuiltinProviderRegistry(
    {
      claude: join(home, '.claude'),
      codex: join(home, '.codex'),
      pi: join(home, '.pi', 'agent', 'sessions'),
      omp: join(home, '.omp', 'agent', 'sessions'),
      deepseek: join(home, '.dsh', 'sessions'),
      dsbot: join(home, '.dsbot', 'sessions'),
      kimi: join(home, '.kimi'),
      antigravity: join(home, '.gemini', 'antigravity'),
      'antigravity-cli': join(home, '.ag-cli'),
      'codexhost-antigravity': join(home, '.codexhost'),
      copilot: join(home, '.copilot'),
      hermes: join(home, '.hermes'),
      opencode: join(home, '.opencode'),
      kiro: join(home, '.kiro'),
      minimax: join(home, '.minimax'),
      devin: join(home, '.devin'),
      zcode: join(home, '.zcode'),
    },
    { homeDir: home, cwd: home },
  );
}

async function startSpySyncServer() {
  const pushRequests = [];
  const serverHeads = new Map();

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (req.url === '/v1/machines/register' && req.method === 'POST') {
        const body = JSON.parse(buf.toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            machine: {
              machine_id: body.machine_id,
              machine_name: body.machine_name,
              role: 'full',
            },
          }),
        );
        return;
      }

      if (req.url === '/v1/sync/push' && req.method === 'POST') {
        const rawEncoding = String(req.headers['content-encoding'] ?? 'identity');
        const encoding =
          rawEncoding === 'zstd' || rawEncoding === 'deflate' ? rawEncoding : 'identity';
        const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        const decoded = decodeSyncPushBody(ab, encoding);
        pushRequests.push(decoded);

        const deleted = [];
        for (const delId of decoded.deletions ?? []) {
          serverHeads.delete(delId);
          deleted.push(delId);
        }

        const results = [];
        for (const patch of decoded.patches ?? []) {
          const prevTurnIds = serverHeads.get(patch.session_id)?.turnIds ?? [];
          const incomingIds = patch.turns.map((t) => ('id' in t ? t.id : t.cas_ref?.turn_id ?? t.ref));
          const nextTurnIds =
            patch.mode === 'envelope'
              ? incomingIds
              : [...prevTurnIds.slice(0, patch.replace_from), ...incomingIds];
          const headId = computeUsfHeadId(nextTurnIds);
          serverHeads.set(patch.session_id, { headId, turnIds: nextTurnIds });
          results.push({
            session_id: patch.session_id,
            ok: true,
            head_id: headId,
            turns_written: incomingIds.length,
            turns_reused: 0,
          });
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ results, deleted }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    pushRequests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function makeOmpSessionLines(cwd, sessionId, extraTurns = []) {
  const lines = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      timestamp: '2026-12-30T10:00:00.000Z',
      cwd,
    }),
    JSON.stringify({
      type: 'message',
      id: 'm-u1',
      parentId: null,
      timestamp: '2026-12-30T10:00:01.000Z',
      message: {
        role: 'user',
        content: [{ type: 'text', text: 'Check omp remote sync dedup' }],
      },
    }),
    JSON.stringify({
      type: 'message',
      id: 'm-a1',
      parentId: 'm-u1',
      timestamp: '2026-12-30T10:00:02.000Z',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Initial omp answer' }],
      },
    }),
  ];
  for (const extra of extraTurns) {
    lines.push(JSON.stringify(extra));
  }
  return lines.join('\n') + '\n';
}

test('remote sync ignores local-replace delete-session prelude for omp/pi so head_id dedup and incremental patches work, while preserving genuine deletions', async () => {
  const spy = await startSpySyncServer();
  const home = makeTempDir('obelisk-omp-dedup-');
  const dataDir = join(home, '.obelisk');
  const projDir = join(home, 'workspace', 'demo');
  mkdirSync(projDir, { recursive: true });

  const ompSessionDir = join(home, '.omp', 'agent', 'sessions', '--workspace-demo--');
  mkdirSync(ompSessionDir, { recursive: true });
  const ompSessionFile = join(ompSessionDir, '2026-12-30T10-00-00_omp-ses-1.jsonl');
  writeFileSync(ompSessionFile, makeOmpSessionLines(projDir, 'omp-ses-1'));

  try {
    writePersistedRemoteConfig(
      {
        url: spy.baseUrl,
        auth_mode: 'private',
        token: 'obk_test_token_12345678901234567890123456789012',
        autostart: false,
      },
      dataDir,
    );
    const target = resolveActiveRemoteTarget({ dataDir, env: {} });
    assert.ok(target);
    await registerRemoteMachine({ target, dataDir, machineName: 'Omp-Client' });

    // 1. Initial sync: uploads the omp session WITHOUT first sending a remote deletion!
    const run1 = await runRemoteSyncOnce({
      target,
      dataDir,
      homeDir: home,
      providerRegistry: createIsolatedRegistryForHome(home),
    });
    assert.equal(run1.deletionsSent, 0, 'initial omp sync must not send a prelude delete-session to remote');
    assert.equal(run1.sessionsSynced, 1);
    assert.equal(spy.pushRequests.length, 1);
    assert.equal(spy.pushRequests[0].deletions?.length ?? 0, 0);
    assert.equal(spy.pushRequests[0].patches.length, 1);

    // 2. Touch mtime with identical content so omp re-parses and emits [delete-session, session, ...]:
    //    must hit prevHeadId === nextHeadId dedup with ZERO remote deletions and ZERO pushes!
    spy.pushRequests.length = 0;
    const futureTime = new Date(Date.now() + 5000);
    utimesSync(ompSessionFile, futureTime, futureTime);

    const run2 = await runRemoteSyncOnce({
      target,
      dataDir,
      homeDir: home,
      providerRegistry: createIsolatedRegistryForHome(home),
    });
    assert.equal(run2.deletionsSent, 0, 'unchanged omp re-parse must not retract remote session');
    assert.equal(run2.sessionsSynced, 0, 'unchanged omp re-parse must be deduped by head_id');
    assert.equal(run2.chunksPushed, 0);
    assert.equal(spy.pushRequests.length, 0, 'unchanged omp re-parse must make zero push requests');

    // 3. Append a second turn: must push ONLY the delta turn (replace_from: 1) with ZERO deletions!
    spy.pushRequests.length = 0;
    writeFileSync(
      ompSessionFile,
      makeOmpSessionLines(projDir, 'omp-ses-1', [
        {
          type: 'message',
          id: 'm-u2',
          parentId: 'm-a1',
          timestamp: '2026-12-30T10:01:00.000Z',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'Follow-up turn' }],
          },
        },
        {
          type: 'message',
          id: 'm-a2',
          parentId: 'm-u2',
          timestamp: '2026-12-30T10:01:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Incremental reply' }],
          },
        },
      ]),
    );
    const futureTime2 = new Date(Date.now() + 10_000);
    utimesSync(ompSessionFile, futureTime2, futureTime2);

    const run3 = await runRemoteSyncOnce({
      target,
      dataDir,
      homeDir: home,
      providerRegistry: createIsolatedRegistryForHome(home),
    });
    assert.equal(run3.deletionsSent, 0, 'incremental omp update must not retract remote session');
    assert.equal(run3.sessionsSynced, 1);
    assert.equal(spy.pushRequests.length, 1);
    assert.equal(spy.pushRequests[0].deletions?.length ?? 0, 0);
    assert.equal(spy.pushRequests[0].patches[0].mode, 'patch');
    assert.equal(spy.pushRequests[0].patches[0].replace_from, 1);
    assert.equal(spy.pushRequests[0].patches[0].turns.length, 1);

    // 4. Genuine deletion (delete-session with no re-emitted session) and sibling retraction
    //    alongside a re-emitted session MUST still propagate deletions to remote!
    spy.pushRequests.length = 0;
    const customRegistry = {
      list() {
        return [
          {
            name: 'synthetic',
            retired: false,
            descriptor: { name: 'synthetic', defaultRoot: null, requiresExplicitRoot: false },
            watchTargets: () => [],
            discover: () => [
              {
                key: 'unit-retract-only',
                sessionId: 'ses-retracted',
                mtime: Date.now() + 20_000,
              },
              {
                key: 'unit-reemit-with-sibling-delete',
                sessionId: 'ses-kept',
                mtime: Date.now() + 20_001,
              },
            ],
            parse(unit) {
              if (unit.key === 'unit-retract-only') {
                return (function* () {
                  yield { kind: 'delete-session', sessionId: 'ses-retracted' };
                  return 'v1';
                })();
              }
              return (function* () {
                yield { kind: 'delete-session', sessionId: 'ses-kept' };
                yield { kind: 'delete-session', sessionId: 'ses-stale-child' };
                yield {
                  kind: 'session',
                  id: 'ses-kept',
                  title: 'Kept',
                  project: '-workspace-demo',
                  started_at: '2026-12-30T10:00:00.000Z',
                  ended_at: '2026-12-30T10:00:01.000Z',
                  git_branch: null,
                  version: 'v1',
                  message_count: 1,
                  countMode: 'total',
                  jsonl_path: 'unit-reemit-with-sibling-delete',
                  source: 'synthetic',
                };
                yield {
                  kind: 'message',
                  session_id: 'ses-kept',
                  uuid: 'syn-u1',
                  parent_uuid: null,
                  role: 'user',
                  content: 'Hello kept session',
                  timestamp: '2026-12-30T10:00:00.000Z',
                  is_sidechain: 0,
                  agent_id: null,
                  tool_calls: null,
                  tool_results: null,
                };
                return 'v1';
              })();
            },
          },
        ];
      },
    };

    const run4 = await runRemoteSyncOnce({
      target,
      dataDir,
      homeDir: home,
      providerRegistry: customRegistry,
    });
    const allDeleted = spy.pushRequests.flatMap((r) => r.deletions ?? []).sort();
    const allPatched = spy.pushRequests.flatMap((r) => (r.patches ?? []).map((p) => p.session_id));
    assert.deepEqual(allDeleted, ['ses-retracted', 'ses-stale-child']);
    assert.deepEqual(allPatched, ['ses-kept']);
    assert.equal(run4.deletionsSent, 2);
    assert.equal(run4.sessionsSynced, 1);
  } finally {
    await spy.close();
  }
});

test('createServeWriterDbManager reuses writer handle across back-to-back pushes on POSIX without per-push WAL TRUNCATE, rotates on (dev, ino), yields to Desktop heartbeat, and releases on Windows idle', async () => {
  const dir = makeTempDir('obelisk-writer-db-mgr-');
  const dbPath = join(dir, 'obelisk.sqlite');

  // 1. POSIX lifecycle: reuses identical handle across sequential commits (no per-push WAL_CHECKPOINT(TRUNCATE)),
  //    closes cleanly on idle grace timer, rotates on (dev, ino) change, and closes immediately on Desktop heartbeat or error.
  let openCount = 0;
  let rotateCount = 0;
  let idleLeaseCount = 0;
  let simulatedIno = null;

  const posixMgr = createServeWriterDbManager({
    dbPath,
    platform: 'linux',
    idleCloseMs: 60,
    onRotate: () => {
      rotateCount++;
    },
    acquireIdleLease: () => {
      idleLeaseCount++;
      return { release() {} };
    },
    statFile: (p) => {
      const st = exactStatSync(p);
      return simulatedIno === null ? st : { ...st, ino: simulatedIno };
    },
    openDb: (p) => {
      openCount++;
      return new DatabaseSync(p);
    },
  });

  try {
    const db1 = posixMgr.acquireUnderLease();
    db1
      .prepare('INSERT INTO sessions (id, title) VALUES (?, ?)')
      .run('s-push-1', 'Push 1');
    posixMgr.releaseAfterUse(db1);

    assert.equal(openCount, 1);
    assert.equal(posixMgr.hasOpenHandle(), true);
    assert.equal(
      existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0,
      true,
      'WAL should remain active between back-to-back pushes rather than TRUNCATE-checkpointing on every push',
    );

    const db2 = posixMgr.acquireUnderLease();
    assert.equal(db2, db1, 'expected consecutive push to reuse the same DatabaseSync handle');
    assert.equal(openCount, 1);
    db2
      .prepare('INSERT INTO sessions (id, title) VALUES (?, ?)')
      .run('s-push-2', 'Push 2');
    posixMgr.releaseAfterUse(db2);
    assert.equal(posixMgr.hasOpenHandle(), true);

    // Simulate (dev, ino) rotation (Desktop atomic DB swap): closes old handle, triggers onRotate, opens fresh handle.
    simulatedIno = `${exactStatSync(dbPath).ino}-swapped`;
    const db3 = posixMgr.acquireUnderLease();
    assert.notEqual(db3, db1, 'expected (dev, ino) change to rotate writer handle');
    assert.equal(rotateCount, 1);
    assert.equal(openCount, 2);
    posixMgr.releaseAfterUse(db3);
    assert.equal(posixMgr.hasOpenHandle(), true);

    // Idle grace period closes handle cleanly under acquireIdleLease.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(posixMgr.hasOpenHandle(), false, 'expected idle timer to close resident writer handle');
    assert.equal(idleLeaseCount, 1);

    // Error during batch closes handle immediately.
    const db4 = posixMgr.acquireUnderLease();
    assert.equal(openCount, 3);
    posixMgr.releaseAfterUse(db4, { hadError: true });
    assert.equal(posixMgr.hasOpenHandle(), false, 'expected error to close resident writer handle immediately');

    // Fresh Desktop __app_heartbeat__ yields immediately on release.
    const db5 = posixMgr.acquireUnderLease();
    db5
      .prepare(
        "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)",
      )
      .run(Date.now());
    posixMgr.releaseAfterUse(db5);
    assert.equal(
      posixMgr.hasOpenHandle(),
      false,
      'expected fresh Desktop __app_heartbeat__ to yield writer handle immediately',
    );
  } finally {
    posixMgr.close();
  }

  // 2. Windows lifecycle: reuses handle while work is queued, releases immediately before going idle
  //    so Win32 !FILE_SHARE_DELETE never blocks replaceDbWithTemp (rmSync -wal/-shm + renameSync).
  const winDir = makeTempDir('obelisk-writer-db-win-');
  const winDbPath = join(winDir, 'obelisk.sqlite');
  let winOpenCount = 0;
  let queued = true;
  const winMgr = createServeWriterDbManager({
    dbPath: winDbPath,
    platform: 'win32',
    idleCloseMs: 60,
    hasQueuedWork: () => queued,
    openDb: (p) => {
      winOpenCount++;
      return new DatabaseSync(p);
    },
  });

  try {
    const w1 = winMgr.acquireUnderLease();
    w1.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('w-1', 'Win 1');
    winMgr.releaseAfterUse(w1);
    assert.equal(winMgr.hasOpenHandle(), true, 'win32 should reuse handle while more work is queued');

    queued = false;
    const w2 = winMgr.acquireUnderLease();
    assert.equal(w2, w1);
    assert.equal(winOpenCount, 1);
    w2.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)').run('w-2', 'Win 2');
    winMgr.releaseAfterUse(w2);
    assert.equal(winMgr.hasOpenHandle(), false, 'win32 must release handle when queue drains to avoid EBUSY on replaceDbWithTemp');

    const replacementPath = join(winDir, 'obelisk.sqlite.next');
    const rep = new DatabaseSync(replacementPath);
    rep.exec('CREATE TABLE t (x INTEGER)');
    rep.close();
    for (const sidecar of [`${winDbPath}-wal`, `${winDbPath}-shm`]) {
      rmSync(sidecar, { force: true });
    }
    renameSync(replacementPath, winDbPath);
  } finally {
    winMgr.close();
  }
});

test('Serve Writer Worker processes sequential pushes cleanly and respects idleCloseMs and shutdown', async () => {
  const dataDir = makeTempDir('obelisk-writer-seq-');
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const writer = createServeWriterClient({
    dataDir,
    dbPath,
    idleCloseMs: 120,
    serverMachine: {
      machineId: 'm_00000000000000000000000000000001',
      machineName: 'Server',
    },
  });
  const codec = preferredUsfCodec();
  const makeTurn = (id, text) => {
    const draft = { items: [{ type: 'user', id, at: '2026-12-30T10:00:00.000Z', content: text }] };
    return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
  };

  try {
    for (let i = 1; i <= 3; i++) {
      const encoded = encodeSyncPushBody(
        {
          patches: [
            {
              mode: 'patch',
              session_id: `seq-ses-${i}`,
              harness: { name: 'omp' },
              previous_head: null,
              replace_from: 0,
              turns: [makeTurn(`u-${i}`, `Sequential push ${i}`)],
            },
          ],
        },
        codec,
      );
      const res = await writer.submitPush({
        payloadBuffer: encoded.buffer,
        encoding: encoded.encoding,
        authenticatedMachineId: 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        authenticatedMachineName: 'Client-A',
      });
      assert.equal(res.results[0].ok, true);
    }

    if (process.platform !== 'win32') {
      assert.equal(
        existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0,
        true,
        'expected resident POSIX writer handle to keep WAL active immediately after sequential pushes',
      );
      await new Promise((r) => setTimeout(r, 260));
    }

    await writer.close();

    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    const count = readDb.prepare('SELECT COUNT(*) AS c FROM sessions').get().c;
    readDb.close();
    assert.equal(count, 3);
  } finally {
    await writer.close();
  }
});
