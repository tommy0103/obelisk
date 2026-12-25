// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Regression tests reproducing all Critical & Important findings from the
// fresh-context whole-branch review of PR 1 (`feat/obelisk-serve`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';

import { buildIndex as buildAppIndex } from '../app/src/main/indexer.ts';
import { createAdaptiveWatcher } from '../packages/adaptive-watcher/src/index.ts';
import {
  buildWindowsSchtasksCommand,
  ensureLazyServeDaemonAlive,
  ensureLazySyncDaemonAlive,
  getAutostartStatus,
  isIsolatedOrCustomEnvironment,
} from '../packages/cli/src/autostart.ts';
import { writeCasBlobFromBuffer } from '../packages/core/src/cas-blobs.ts';
import { openWriterLeaseDb } from '../packages/core/src/db.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import {
  collectClientAttuneFiles,
  registerRemoteMachine,
  remoteSearch,
} from '../packages/core/src/remote-client.ts';
import {
  createRemoteSyncWatchRunner,
  flushFastLaneBeforeQuery,
  runRemoteSyncOnce,
} from '../packages/core/src/remote-sync.ts';
import { readServerAuthConfig } from '../packages/core/src/server-auth.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { encodeSyncPushBody } from '../packages/core/src/sync-protocol.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { acquireWriterLease, writerLockPathFor } from '../packages/core/src/writer-lease.ts';
import { cliEntry, cliEnv, repoRoot, runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

class TestDatabase {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
  }
  get inTransaction() {
    return Boolean(this.db.isTransaction);
  }
  get isTransaction() {
    return Boolean(this.db.isTransaction);
  }
  pragma(statement) {
    this.db.exec(`PRAGMA ${statement}`);
  }
  exec(sql) {
    return this.db.exec(sql);
  }
  prepare(sql) {
    return this.db.prepare(sql);
  }
  close() {
    return this.db.close();
  }
}

function makeTurn(userId, userText, asstId, asstText, at) {
  const draft = {
    items: [
      { type: 'user', id: userId, at, content: userText },
      { type: 'assistant', id: asstId, parent: userId, at, content: asstText },
    ],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

function runCliAsync(args, { home, env = {}, cwd = repoRoot } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', cliEntry, ...args],
      {
        cwd,
        env: cliEnv({ home, env }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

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
      kiro: join(home, '.kiro'),
      minimax: join(home, '.minimax'),
      opencode: join(home, '.local', 'share', 'opencode', 'opencode.db'),
      hermes: join(home, '.hermes', 'state.db'),
      devin: join(home, '.local', 'share', 'devin', 'devin.db'),
      zcode: join(home, '.zcode', 'zcode.db'),
    },
    { homeDir: home },
  );
}

test('Critical #1 & #2 & Important #8: server_machine_id cannot be hijacked, HTTP attune cannot read host files outside memories/, trace-import blocks cross-machine forgery/overwrite, and Windows drive-letter client_files resolve cleanly', async () => {
  const srvDir = makeTempDir('obelisk-rev-c12-srv-');
  const secretHostFile = join(srvDir, 'host-secret.txt');
  writeFileSync(secretHostFile, 'TOP_SECRET_SSH_KEY_MATERIAL');

  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const token = srv.issuedToken;
  assert.ok(token);

  try {
    // 1. Attacker fetches /v1/health to learn server_machine_id and tries to claim it with attacker secret!
    const healthRes = await fetch(`${srv.baseUrl}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const health = await healthRes.json();
    const serverMachineId = health.server_machine_id;
    assert.equal(serverMachineId, srv.serverMachine.machine_id);

    const hijackRes = await fetch(`${srv.baseUrl}/v1/machines/register`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        machine_id: serverMachineId,
        machine_secret: 'attacker_secret_0123456789abcdef0123456789abcdef',
        machine_name: 'Attacker-Spoof',
      }),
    });
    assert.equal(hijackRes.status, 409, 'Claiming server_machine_id with foreign secret must 409');

    // 2. Even authenticated with the server's OWN machine_id + machine_secret over HTTP /v1/rpc/attune,
    // referencing an arbitrary host file outside <dataDir>/memories/ must fail closed!
    const hostReadRes = await fetch(`${srv.baseUrl}/v1/rpc/attune`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        script: `return remember({ path: ${JSON.stringify(secretHostFile)}, summary: 'Attempt arbitrary host file read' });`,
      }),
    });
    assert.equal(hostReadRes.status, 400, 'HTTP attune must never read arbitrary host files');

    // 3. Important #8: Windows drive-letter cwd + relative path resolves bundled client_files on POSIX server!
    const winAttuneRes = await fetch(`${srv.baseUrl}/v1/rpc/attune`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cwd: 'C:\\Users\\alice\\project',
        script: 'return remember({ path: "docs\\\\decision.md", summary: "Windows path client bundle check" });',
        client_files: {
          'C:/Users/alice/project/docs/decision.md': '# Windows Memory\nCross-OS body.',
        },
      }),
    });
    assert.equal(winAttuneRes.status, 200);
    const winMem = (await winAttuneRes.json()).result;
    assert.ok(winMem.id.startsWith('mem-'));

    // 4. Critical #2: Victim machine A pushes a session; Attacker machine B tries to forge origin.machine_id
    // or wipe Victim A's session via POST /v1/rpc/trace-import!
    const dirA = makeTempDir('obelisk-rev-c2-a-');
    const dirB = makeTempDir('obelisk-rev-c2-b-');
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token,
      autostart: false,
    };
    const regA = await registerRemoteMachine({ target, dataDir: dirA, machineName: 'Victim-A' });
    const regB = await registerRemoteMachine({ target, dataDir: dirB, machineName: 'Attacker-B' });

    const victimTurn = makeTurn('vu1', 'Victim question', 'va1', 'Victim precious answer', '2026-12-25T10:00:00.000Z');
    const { buffer: pushBuf, encoding: pushEnc } = encodeSyncPushBody({
      patches: [
        {
          session_id: 'ses-victim',
          mode: 'envelope',
          harness: { name: 'claude' },
          turns: [victimTurn],
        },
      ],
    });
    const pushRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': regA.identity.machine_id,
        'x-obelisk-machine-secret': regA.identity.machine_secret,
        'content-type': 'application/json',
        'content-encoding': pushEnc,
      },
      body: Buffer.from(pushBuf),
    });
    assert.equal(pushRes.status, 200);
    const victimStoredId = `${regA.identity.machine_id}@ses-victim`;

    // 4a. Machine B attempts to forge machineId = regA.identity.machine_id -> must reject 403!
    const forgeRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-import`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': regB.identity.machine_id,
        'x-obelisk-machine-secret': regB.identity.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        machineId: regA.identity.machine_id,
        envelopes: [
          {
            session: { usf: 1, id: victimStoredId, harness: { name: 'claude' }, turns: [] },
          },
        ],
      }),
    });
    assert.equal(forgeRes.status, 403, 'Forging another machine_id in trace-import must 403');

    // 4b. Machine B imports with default machineId='imported' targeting victim's exact stored session.id + turns: []!
    const wipeAttemptRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-import`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': regB.identity.machine_id,
        'x-obelisk-machine-secret': regB.identity.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        envelopes: [
          {
            session: { usf: 1, id: victimStoredId, harness: { name: 'claude' }, turns: [] },
          },
        ],
      }),
    });
    assert.equal(wipeAttemptRes.status, 200);

    // Verify Victim A's session still has its turn intact and untouched!
    const checkSearch = await fetch(`${srv.baseUrl}/v1/rpc/search`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': regA.identity.machine_id,
        'x-obelisk-machine-secret': regA.identity.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'Victim precious answer' }),
    });
    const hits = await checkSearch.json();
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, victimStoredId);
  } finally {
    await srv.close();
  }
});

test('Critical #3: live local self-contained sessions stamped by obelisk serve stay unfenced when Core CLI and Desktop Obelisk.app take over indexing', async () => {
  const home = makeTempDir('obelisk-rev-c3-home-');
  const dataDir = join(home, '.obelisk');
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const settingsPath = join(dataDir, 'settings.json');
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(
    settingsPath,
    JSON.stringify({
      sessionStorageMode: 'self-contained',
    }),
  );

  const sessionFile = seedLocalClaudeSession(home, {
    sessionId: 'live-server-ses',
    replyText: 'Turn 1 from serve watcher',
  });

  // 1. Run `obelisk serve start` in isolated `home` so local watcher stamps `sessions.machine_id = serverMachineId`,
  // wait until `session_count === 1`, then `obelisk serve stop`!
  const isoEnv = { OBELISK_HOME: dataDir };
  const started = await runCliAsync(
    ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--machine-name', 'Workstation-Server'],
    { home, env: isoEnv },
  );
  assert.equal(started.status, 0, started.stderr || started.stdout);
  try {
    const waitDeadline = Date.now() + 5000;
    let indexedCount = 0;
    while (Date.now() < waitDeadline) {
      const st = await runCliAsync(['serve', 'status', '--json'], { home, env: isoEnv });
      const parsed = JSON.parse(st.stdout);
      indexedCount = Number(parsed.health?.session_count ?? 0);
      if (indexedCount >= 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(indexedCount, 1, 'obelisk serve local watcher indexed live-server-ses');
  } finally {
    await runCliAsync(['serve', 'stop'], { home, env: isoEnv });
  }

  // 2. Append Turn 2 to the live local transcript, then run Core CLI `--query` (refreshQueryIndex -> buildIndex)
  appendFileSync(
    sessionFile,
    [
      JSON.stringify({
        type: 'user',
        uuid: 'live-server-ses-u2',
        parentUuid: 'live-server-ses-a1',
        sessionId: 'live-server-ses',
        timestamp: '2026-07-01T10:01:00.000Z',
        cwd: '/work/trace-proj',
        message: { role: 'user', content: 'Prompt 2 for Core CLI takeover' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'live-server-ses-a2',
        parentUuid: 'live-server-ses-u2',
        sessionId: 'live-server-ses',
        timestamp: '2026-07-01T10:01:02.000Z',
        cwd: '/work/trace-proj',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Turn 2 indexed by Core CLI takeover' }],
        },
      }),
    ].join('\n') + '\n',
  );

  const qPath = join(home, 'q-c3.mjs');
  writeFileSync(qPath, `return sessions().find(s => s.id === 'live-server-ses');`);
  const cliRes = runCli(['--query', qPath], {
    home,
    env: { OBELISK_HOME: dataDir },
  });
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
  assert.equal(JSON.parse(cliRes.stdout).message_count, 4, 'Core CLI must not freeze server-stamped local session');

  // 3. Append Turn 3, then run Desktop `app/src/main/indexer.ts` incremental build AND manual force rebuild!
  appendFileSync(
    sessionFile,
    [
      JSON.stringify({
        type: 'user',
        uuid: 'live-server-ses-u3',
        parentUuid: 'live-server-ses-a2',
        sessionId: 'live-server-ses',
        timestamp: '2026-07-01T10:02:00.000Z',
        cwd: '/work/trace-proj',
        message: { role: 'user', content: 'Prompt 3 for Desktop App takeover' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'live-server-ses-a3',
        parentUuid: 'live-server-ses-u3',
        sessionId: 'live-server-ses',
        timestamp: '2026-07-01T10:02:02.000Z',
        cwd: '/work/trace-proj',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Turn 3 indexed by Desktop App takeover' }],
        },
      }),
    ].join('\n') + '\n',
  );

  buildAppIndex({
    claudeDir: join(home, '.claude'),
    dbPath,
    sessionStorageMode: 'self-contained',
    DatabaseImpl: TestDatabase,
  });

  const checkDb1 = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row1 = checkDb1.prepare('SELECT message_count FROM sessions WHERE id = ?').get('live-server-ses');
    assert.equal(Number(row1.message_count), 6, 'Desktop incremental build must update server-stamped local session');
  } finally {
    checkDb1.close();
  }

  // Simulate Desktop manual force rebuild into temp DB preserving from `dbPath`!
  const rebuiltTempDb = join(dataDir, 'obelisk.rebuild.sqlite');
  buildAppIndex({
    claudeDir: join(home, '.claude'),
    dbPath: rebuiltTempDb,
    preserveDbPath: dbPath,
    force: true,
    sessionStorageMode: 'self-contained',
    DatabaseImpl: TestDatabase,
  });
  const checkDb2 = new DatabaseSync(rebuiltTempDb, { readOnly: true });
  try {
    const row2 = checkDb2.prepare('SELECT message_count FROM sessions WHERE id = ?').get('live-server-ses');
    assert.equal(Number(row2.message_count), 6, 'Desktop force rebuild must not freeze server-stamped local session');
  } finally {
    checkDb2.close();
  }
});

test('Critical #4: /v1/rpc/attune serializes through Writer Worker under writer.lock.sqlite so Desktop atomic DB swap loses zero memories and HTTP event loop stays responsive', async () => {
  const srvDir = makeTempDir('obelisk-rev-c4-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const token = srv.issuedToken;

  try {
    // Simulate Desktop `Obelisk.app` holding `writer.lock.sqlite` while building a replacement DB snapshot!
    const lockPath = writerLockPathFor(srv.dbPath);
    const externalLease = acquireWriterLease({
      lockPath,
      openDb: openWriterLeaseDb,
      waitMs: 1000,
    });
    assert.ok(externalLease, 'Acquired simulated Desktop rebuild writer lease');

    const replacementDbPath = join(srvDir, 'obelisk.desktop-rebuild.sqlite');
    copyFileSync(srv.dbPath, replacementDbPath);

    let attuneResolved = false;
    const attunePromise = fetch(`${srv.baseUrl}/v1/rpc/attune`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        cwd: '/Users/alice/app',
        script: `return remember({ path: 'mem.md', summary: 'Memory written during Desktop rebuild swap' });`,
        client_files: { '/Users/alice/app/mem.md': '# Rebuild survivor\nSaved under writer lease!' },
      }),
    }).then(async (r) => {
      attuneResolved = true;
      return { status: r.status, body: await r.json() };
    });

    // Give attune request 80ms to reach the server and block waiting for `writer.lock.sqlite` in Writer Worker.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(attuneResolved, false, 'Attune mutation must wait for writer.lock.sqlite instead of writing unlocked DB');

    // Meanwhile, HTTP event loop must remain completely unblocked (`GET /v1/health` responds fast)!
    const t0 = performance.now();
    const healthDuringLock = await fetch(`${srv.baseUrl}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(healthDuringLock.status, 200);
    assert.ok(performance.now() - t0 < 250, 'HTTP main thread must not block on Atomics.wait');

    // Complete Desktop atomic `replaceDbWithTemp` swap and release `writer.lock.sqlite`!
    rmSync(`${srv.dbPath}-wal`, { force: true });
    rmSync(`${srv.dbPath}-shm`, { force: true });
    renameSync(replacementDbPath, srv.dbPath);
    externalLease.release();

    const attuneOut = await attunePromise;
    assert.equal(attuneOut.status, 200, JSON.stringify(attuneOut.body));

    // Verify the committed memory actually lives in the NEW swapped `srv.dbPath`!
    const verifyDb = new DatabaseSync(srv.dbPath, { readOnly: true });
    try {
      const memRow = verifyDb.prepare('SELECT id, summary FROM memories WHERE id = ?').get(attuneOut.body.result.id);
      assert.ok(memRow, 'Memory committed after lease release must exist in the swapped DB');
    } finally {
      verifyDb.close();
    }
  } finally {
    await srv.close();
  }
});

test('Critical #5 & #6: CAS rejects mismatched magic-byte codec headers and zip-bombs > 64 MiB, and collectClientAttuneFiles ignores unrelated path literals', async () => {
  const srvDir = makeTempDir('obelisk-rev-c56-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const token = srv.issuedToken;

  try {
    // 1. Critical #5c: Uploading valid deflate bytes while lying `X-Obelisk-Blob-Codec: zstd` must 400!
    const deflateBytes = deflateSync(Buffer.from('{"id":"lt1_fake","items":[]}', 'utf8'));
    const sha = createHash('sha256').update(deflateBytes).digest('hex');
    const badCodecPut = await fetch(`${srv.baseUrl}/v1/blobs/${sha}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'x-obelisk-blob-codec': 'zstd',
      },
      body: deflateBytes,
    });
    assert.equal(badCodecPut.status, 400, 'Mismatched codec header vs magic bytes must be rejected');

    // 2. Critical #5a: Zip-bomb CAS blob (> 64 MiB inflated from tiny compressed payload) is rejected without OOM!
    const giantZeros = Buffer.alloc(68 * 1024 * 1024, 0x61); // 68 MiB > 64 MiB cap, compresses to ~68 KiB!
    const compressedBomb = deflateSync(giantZeros);
    const bombRecord = writeCasBlobFromBuffer({
      blobsDir: join(srvDir, 'blobs'),
      payload: compressedBomb,
      codec: 'deflate',
    });

    const { buffer: bombPushBuf, encoding: bombPushEnc } = encodeSyncPushBody({
      patches: [
        {
          session_id: 'ses-bomb',
          mode: 'envelope',
          harness: { name: 'claude' },
          turns: [
            {
              cas_ref: {
                turn_id: 'lt1_' + '0'.repeat(64),
                sha256: bombRecord.sha256,
                codec: 'deflate',
                bytes: bombRecord.bytes,
              },
            },
          ],
        },
      ],
    });
    const bombPushRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
        'content-encoding': bombPushEnc,
      },
      body: Buffer.from(bombPushBuf),
    });
    assert.equal(bombPushRes.status, 200);
    const bombBody = await bombPushRes.json();
    assert.equal(bombBody.results[0].ok, false, 'Zip-bomb CAS turn > 64 MiB must fail closed without OOM');

    // 3. Critical #6: `collectClientAttuneFiles` only bundles files actually passed to `remember({ path })`!
    const clientCwd = makeTempDir('obelisk-rev-c6-cwd-');
    writeFileSync(join(clientCwd, 'real-memory.md'), '# Real Memory\nKeep me.');
    writeFileSync(join(clientCwd, 'secret-config.json'), '{"api_key":"DO_NOT_UPLOAD"}');
    writeFileSync(join(clientCwd, 'huge-asset.bin'), Buffer.alloc(2 * 1024 * 1024, 0x78)); // 2 MiB > 1 MiB

    const script = `
      const summary = "Investigated ./huge-asset.bin and ./secret-config.json during audit";
      return remember({ path: "./real-memory.md", summary });
    `;
    const bundled = await collectClientAttuneFiles(script, clientCwd);
    const bundledKeys = Object.keys(bundled);
    assert.ok(bundledKeys.some((k) => k.includes('real-memory.md')));
    assert.equal(
      bundledKeys.some((k) => k.includes('secret-config.json') || k.includes('huge-asset.bin')),
      false,
      `Unreferenced path literals in summary must never be read or uploaded: ${JSON.stringify(bundledKeys)}`,
    );
  } finally {
    await srv.close();
  }
});

test('Important #1 & #4: /v1/rpc/trace-export releases readDb when client disconnects under backpressure, and QueryPool allows multi-step scripts exceeding single stepTimeoutMs', async () => {
  const srvDir = makeTempDir('obelisk-rev-i14-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
    queryStepTimeoutMs: 600,
    queryTimeoutSec: 5,
  });
  const token = srv.issuedToken;

  try {
    // Seed 20 sizeable sessions so trace-export exceeds socket write buffer and enters `drain` wait.
    const bigText = 'STREAM_BACKPRESSURE_PAYLOAD_' + 'Z'.repeat(80_000);
    const patches = Array.from({ length: 20 }, (_, i) => ({
      session_id: `ses-stream-${i}`,
      mode: 'envelope',
      harness: { name: 'claude' },
      turns: [makeTurn(`u-${i}`, 'Prompt', `a-${i}`, bigText, '2026-12-25T10:00:00.000Z')],
    }));
    const { buffer: pBuf, encoding: pEnc } = encodeSyncPushBody({ patches });
    const pRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
        'content-encoding': pEnc,
      },
      body: Buffer.from(pBuf),
    });
    assert.equal(pRes.status, 200);

    // Connect raw http.request, pause reading after first chunk so server hits `res.write() === false`, then destroy socket!
    await new Promise((resolveDone, rejectDone) => {
      const req = httpRequest(
        `${srv.baseUrl}/v1/rpc/trace-export`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'x-obelisk-machine-id': srv.serverMachine.machine_id,
            'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
            'content-type': 'application/json',
          },
        },
        (res) => {
          res.once('data', () => {
            res.pause();
            setTimeout(() => {
              req.destroy();
              resolveDone();
            }, 60);
          });
        },
      );
      req.on('error', () => resolveDone());
      req.on('timeout', () => rejectDone(new Error('timeout')));
      req.end(JSON.stringify({ filter: { all: true } }));
    });

    await new Promise((r) => setTimeout(r, 80));

    // Important #4: Run a multi-step query whose cumulative synchronous work (~800ms across 4 steps)
    // exceeds `queryStepTimeoutMs` (600ms) while each step stays < 600ms!
    const multiStepScript = `
      let count = 0;
      for (let i = 0; i < 4; i++) {
        const t0 = Date.now();
        while (Date.now() - t0 < 200) {}
        count += sessions({ limit: 5 }).length;
      }
      return count;
    `;
    const qRes = await fetch(`${srv.baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': srv.serverMachine.machine_id,
        'x-obelisk-machine-secret': srv.serverMachine.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ script: multiStepScript }),
    });
    assert.equal(qRes.status, 200, await qRes.clone().text());
    assert.equal((await qRes.json()).result, 20);
  } finally {
    await srv.close();
  }
});

test('Important #2 & #3: runRemoteSyncOnce discovers Claude siblings in O(1), prioritizes newest sessions in Fast Lane, and flushes parsed delete-session records', async () => {
  const srvDir = makeTempDir('obelisk-rev-i23-srv-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const token = srv.issuedToken;

  try {
    const clientHome = makeTempDir('obelisk-rev-i23-cli-');
    const clientDataDir = join(clientHome, '.obelisk');
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token,
      autostart: false,
    };
    const reg = await registerRemoteMachine({ target, dataDir: clientDataDir, machineName: 'Laptop-Fast' });

    // Seed 6 old Claude sessions + 1 brand-new Claude session with newest mtime!
    for (let i = 0; i < 6; i++) {
      const f = seedLocalClaudeSession(clientHome, {
        sessionId: `old-ses-${i}`,
        replyText: `Old reply ${i}`,
      });
      const oldDate = new Date('2026-01-01T00:00:00.000Z');
      utimesSync(f, oldDate, oldDate);
    }
    const newestFile = seedLocalClaudeSession(clientHome, {
      sessionId: 'newest-live-ses',
      replyText: 'Brand new live session first',
    });
    const newDate = new Date('2026-12-25T12:00:00.000Z');
    utimesSync(newestFile, newDate, newDate);

    // Wrap Claude provider to count `discover({ force: true })` calls AND record sync order!
    const baseReg = createIsolatedRegistryForHome(clientHome);
    const claude = baseReg.get('claude');
    let forceDiscoverCalls = 0;
    const syncedOrder = [];
    const wrappedClaude = {
      ...claude,
      discover(ctx) {
        if (ctx.force) forceDiscoverCalls++;
        return claude.discover(ctx);
      },
      parse(unit, cursor) {
        if (unit.sessionId) syncedOrder.push(unit.sessionId);
        return claude.parse(unit, cursor);
      },
    };
    const customRegistry = {
      list: () => [wrappedClaude],
      get: (id) => (id === 'claude' ? wrappedClaude : undefined),
      catalog: () => baseReg.catalog(),
    };

    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: customRegistry,
    });
    assert.ok(
      forceDiscoverCalls <= 1,
      `Expected at most 1 force-discover call for 7 Claude sessions, got ${forceDiscoverCalls}`,
    );
    assert.equal(syncedOrder[0], 'newest-live-ses', 'Newest mtime session must sync first');

    // Important #3: A provider emitting `{ kind: 'delete-session' }` during `parse()` deletes the remote session!
    let emitDelete = true;
    const deleteRecordRegistry = {
      list: () => [
        {
          name: 'claude',
          retired: false,
          descriptor: { id: 'claude', name: 'Claude', defaultRoot: clientHome },
          watchTargets: () => [],
          discover: () =>
            emitDelete
              ? [{ key: 'del-parse-unit', sessionId: 'old-ses-0' }]
              : [],
          parse() {
            let emitted = false;
            return {
              next() {
                if (!emitted) {
                  emitted = true;
                  return {
                    done: false,
                    value: { kind: 'delete-session', sessionId: 'old-ses-0' },
                  };
                }
                return { done: true, value: '2:1' };
              },
            };
          },
        },
      ],
    };

    const delStats = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: deleteRecordRegistry,
    });
    emitDelete = false;
    assert.equal(delStats.deletionsSent, 1, 'delete-session record emitted during parse() must be pushed');

    const checkDeleted = await fetch(`${srv.baseUrl}/v1/rpc/search`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-obelisk-machine-id': reg.identity.machine_id,
        'x-obelisk-machine-secret': reg.identity.machine_secret,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ text: 'Old reply 0' }),
    });
    assert.deepEqual(await checkDeleted.json(), []);
  } finally {
    await srv.close();
  }
});

test('Important #5, #6 & #7: pure-Node polling fallback promotes hot files on all OSes, autostart honors XDG inside HOME & VBS hidden launcher, and serve handles EADDRINUSE + reversible flags', async () => {
  // 1. Important #5: AdaptiveWatcher with missing @parcel/watcher enables hot-file polling even when hotPolling is omitted (Linux included)!
  const watchDir = makeTempDir('obelisk-rev-i5-watch-');
  const hotFile = join(watchDir, 'live.jsonl');
  writeFileSync(hotFile, '{"line":1}\n');
  const invalidations = [];
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: watchDir, filter: /\.jsonl$/ }],
    pollIntervalMs: 40,
    loadSubscribe: async () => {
      const err = new Error("Cannot find package '@parcel/watcher'");
      err.code = 'ERR_MODULE_NOT_FOUND';
      throw err;
    },
    onInvalidate: (inv) => invalidations.push(inv),
    logger: { warn: () => {} },
  });
  try {
    await new Promise((r) => setTimeout(r, 30));
    watcher.promote([hotFile]);
    await new Promise((r) => setTimeout(r, 70));
    appendFileSync(hotFile, '{"line":2}\n');
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && invalidations.length === 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(invalidations.length >= 1, 'Promoted hot file must be polled when @parcel/watcher is absent');
  } finally {
    await watcher.close();
  }

  // Also check `createRemoteSyncWatchRunner` syncs a newly created transcript via fallback reconcile!
  const srvDir = makeTempDir('obelisk-rev-i57-srv-');
  const srvHome = makeTempDir('obelisk-rev-i57-srvhome-');
  const srvEnv = {
    HOME: srvHome,
    USERPROFILE: srvHome,
    OBELISK_HOME: srvDir,
  };
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  try {
    const cliHome = makeTempDir('obelisk-rev-i57-clihome-');
    const cliDataDir = join(cliHome, '.obelisk');
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: cliDataDir });
    const syncRunner = createRemoteSyncWatchRunner({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: createIsolatedRegistryForHome(cliHome),
      reconcileMs: 80,
    });
    syncRunner.start({ buildOnStart: true });
    try {
      seedLocalClaudeSession(cliHome, {
        sessionId: 'polled-new-ses',
        replyText: 'Polled without native watcher',
      });
      const pollDeadline = Date.now() + 2000;
      let found = false;
      while (Date.now() < pollDeadline) {
        const res = await fetch(`${srv.baseUrl}/v1/rpc/search`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${srv.issuedToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ text: 'Polled without native watcher' }),
        });
        const hits = await res.json();
        if (Array.isArray(hits) && hits.length === 1) {
          found = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.equal(found, true, 'Remote sync runner must discover newly created sessions via reconcile');
    } finally {
      await syncRunner.stop();
    }

    // 2. Important #7a: Running foreground `obelisk serve --port <srv.port>` against already-running same-dataDir server exits 0 with onboarding command!
    const dupServe = await runCliAsync(['serve', '--host', '127.0.0.1', '--port', String(srv.port)], {
      home: srvHome,
      env: srvEnv,
    });
    assert.equal(dupServe.status, 0, dupServe.stderr || dupServe.stdout);
    assert.match(dupServe.stdout, /already running/i);
    assert.match(dupServe.stdout, /obelisk remote set/);
  } finally {
    await srv.close();
  }

  // 3. Important #7b: `--no-local-watch` & `--disable-remote-query` can be reversed via `--local-watch` & `--enable-remote-query`!
  const toggleHome = makeTempDir('obelisk-rev-i7-toggle-');
  const toggleDataDir = join(toggleHome, '.obelisk');
  const toggleEnv = {
    HOME: toggleHome,
    USERPROFILE: toggleHome,
    OBELISK_HOME: toggleDataDir,
  };
  try {
    const s1 = await runCliAsync(
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch', '--disable-remote-query'],
      { home: toggleHome, env: toggleEnv },
    );
    assert.equal(s1.status, 0, s1.stderr || s1.stdout);
    assert.equal(readServerAuthConfig(toggleDataDir)?.local_watch, false);
    assert.equal(readServerAuthConfig(toggleDataDir)?.disable_remote_query, true);

    const s2 = await runCliAsync(
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--local-watch', '--enable-remote-query'],
      { home: toggleHome, env: toggleEnv },
    );
    assert.equal(s2.status, 0, s2.stderr || s2.stdout);
    assert.equal(readServerAuthConfig(toggleDataDir)?.local_watch, true);
    assert.equal(readServerAuthConfig(toggleDataDir)?.disable_remote_query, false);
  } finally {
    await runCliAsync(['serve', 'stop'], { home: toggleHome, env: toggleEnv });
  }

  // 4. Important #6: Standard XDG_CONFIG_HOME inside real account HOME is NOT treated as isolated,
  // whereas an explicit custom dataDir outside account HOME IS treated as isolated; Windows VBS launcher stays < 261 chars!
  const realHome = userInfo().homedir;
  assert.equal(
    isIsolatedOrCustomEnvironment(
      {
        HOME: realHome,
        USERPROFILE: realHome,
        XDG_CONFIG_HOME: join(realHome, '.config'),
        XDG_DATA_HOME: join(realHome, '.local', 'share'),
      },
      join(realHome, '.obelisk'),
    ),
    false,
    'Standard XDG dirs inside real user HOME must allow OS autostart',
  );
  assert.equal(
    isIsolatedOrCustomEnvironment(
      { HOME: realHome, USERPROFILE: realHome },
      '/tmp/isolated-custom-datadir',
    ),
    true,
    'Custom dataDir outside real user default dataDir must isolate from host OS services',
  );

  const winVbs = buildWindowsSchtasksCommand({
    kind: 'sync',
    nodePath: 'C:\\Users\\verylongusername\\AppData\\Local\\fnm_multishells\\123456_7890\\node.exe',
    cliEntryPath:
      'C:\\Users\\verylongusername\\AppData\\Local\\pnpm\\global\\5\\.pnpm\\@obelisk-apps+cli@0.5.0\\node_modules\\@obelisk-apps\\cli\\dist\\cli\\src\\obelisk.js',
    vbsLauncherPath: 'C:\\Users\\verylongusername\\.obelisk\\autostart-sync.vbs',
  });
  const trArg = winVbs.createArgs[winVbs.createArgs.indexOf('/TR') + 1];
  assert.ok(trArg.length < 261, `Expected Windows schtasks /TR < 261 chars, got ${trArg.length}: ${trArg}`);
  assert.match(trArg, /wscript\.exe/i);
  assert.match(winVbs.vbsContent ?? '', /__daemon-sync/);
  assert.match(winVbs.vbsContent ?? '', /,\s*0,\s*False/);

  // 5. Important #5 (tarball): Offline `npm pack` + `npm install --global --omit=optional` runs compiled
  // `serve-writer-worker.js` and `query-worker.js` end-to-end without `@parcel/watcher` installed!
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packRoot = makeTempDir('obelisk-rev-i5-pack-');
  const packDir = join(packRoot, 'pack');
  const prefix = join(packRoot, 'prefix');
  const npmCache = join(packRoot, 'cache');
  mkdirSync(packDir, { recursive: true });
  const npmEnv = { ...process.env, npm_config_cache: npmCache };
  const packed = JSON.parse(
    execFileSync(
      npmCmd,
      ['pack', '--workspace', '@obelisk-apps/cli', '--pack-destination', packDir, '--json', '--ignore-scripts'],
      { cwd: repoRoot, env: npmEnv, encoding: 'utf8', shell: process.platform === 'win32' },
    ),
  );
  const tarball = join(packDir, packed[0].filename);
  execFileSync(
    npmCmd,
    ['install', '--global', '--prefix', prefix, tarball, '--ignore-scripts', '--omit=optional'],
    { cwd: repoRoot, env: npmEnv, encoding: 'utf8', shell: process.platform === 'win32', stdio: 'pipe' },
  );
  const installedBin =
    process.platform === 'win32' ? join(prefix, 'obelisk.cmd') : join(prefix, 'bin', 'obelisk');
  const pSrvHome = join(packRoot, 'srv-home');
  const pCliHome = join(packRoot, 'cli-home');
  mkdirSync(pSrvHome, { recursive: true });
  mkdirSync(pCliHome, { recursive: true });
  seedLocalClaudeSession(pCliHome, {
    sessionId: 'packed-omit-opt-ses',
    replyText: 'Compiled tarball worker reply without parcel watcher',
  });
  const pSrvEnv = cliEnv({ home: pSrvHome, env: { OBELISK_HOME: join(pSrvHome, '.obelisk') } });
  const pCliEnv = cliEnv({ home: pCliHome, env: { OBELISK_HOME: join(pCliHome, '.obelisk') } });
  try {
    const srvStartOut = execFileSync(
      installedBin,
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch'],
      { cwd: packRoot, env: pSrvEnv, encoding: 'utf8', shell: process.platform === 'win32' },
    );
    const m = /obelisk remote set (http:\/\/127\.0\.0\.1:\d+) --token (obk_[A-Za-z0-9_-]+)/.exec(srvStartOut);
    assert.ok(m, `Packed CLI serve start failed:\n${srvStartOut}`);
    execFileSync(installedBin, ['remote', 'set', m[1], '--token', m[2]], {
      cwd: packRoot,
      env: pCliEnv,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    const qFile = join(pCliHome, 'packed-q.mjs');
    writeFileSync(qFile, "return search('Compiled tarball worker reply').length;");
    const qOut = execFileSync(installedBin, ['--query', qFile], {
      cwd: packRoot,
      env: pCliEnv,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    assert.equal(JSON.parse(qOut), 1, 'Installed --omit=optional tarball must sync & run compiled query-worker.js');
  } finally {
    try {
      execFileSync(installedBin, ['remote', 'clear'], {
        cwd: packRoot,
        env: pCliEnv,
        stdio: 'ignore',
        shell: process.platform === 'win32',
      });
    } catch {
      // Ignore cleanup error.
    }
    try {
      execFileSync(installedBin, ['serve', 'stop'], {
        cwd: packRoot,
        env: pSrvEnv,
        stdio: 'ignore',
        shell: process.platform === 'win32',
      });
    } catch {
      // Ignore cleanup error.
    }
  }
});

test('flushFastLaneBeforeQuery skips directory discovery under fresh __sync_heartbeat__, flushes only the 1 hot file on recent append, stays non-blocking during Bulk-Lane backfill, and ensureLazySyncDaemonAlive rotates on CLI script mtime update', async () => {
  const srvDir = makeTempDir('obelisk-rev-aw-srv-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const cliHome = makeTempDir('obelisk-rev-aw-cli-');
  const cliDataDir = join(cliHome, '.obelisk');
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };

  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Warm-Watcher-Client' });

    const transcriptPath = seedLocalClaudeSession(cliHome, {
      sessionId: 'ses-warm-watcher',
      replyText: 'Initial turn synced at daemon startup',
    });

    const baseRegistry = createIsolatedRegistryForHome(cliHome);
    const discoverCounts = new Map();
    let totalDiscoverCalls = 0;

    const spyAdapters = baseRegistry.list().map((adapter) => ({
      ...adapter,
      discover(ctx) {
        totalDiscoverCalls += 1;
        discoverCounts.set(adapter.name, (discoverCounts.get(adapter.name) ?? 0) + 1);
        return adapter.discover(ctx);
      },
    }));
    const spyRegistry = {
      list: () => spyAdapters,
      get: (name) => spyAdapters.find((a) => a.name === name),
    };

    const syncRunner = createRemoteSyncWatchRunner({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: spyRegistry,
    });
    syncRunner.start({ buildOnStart: false });

    try {
      await syncRunner.runBuildNow('initial');
      const initHits = await remoteSearch({
        target,
        dataDir: cliDataDir,
        text: 'Initial turn synced at daemon startup',
      });
      assert.equal(initHits.length, 1);

      // 1. Idle pre-query flush under fresh __sync_heartbeat__ makes ZERO discover() calls!
      discoverCounts.clear();
      totalDiscoverCalls = 0;
      const idleStart = performance.now();
      await flushFastLaneBeforeQuery({
        target,
        dataDir: cliDataDir,
        homeDir: cliHome,
        providerRegistry: spyRegistry,
      });
      const idleElapsedMs = performance.now() - idleStart;
      assert.equal(totalDiscoverCalls, 0, `Idle flush must make 0 discover() calls, got ${totalDiscoverCalls}`);
      assert.ok(idleElapsedMs < 50, `Idle flush took too long: ${idleElapsedMs.toFixed(1)}ms`);

      // Stop watcher before manual append so we isolate `flushFastLaneBeforeQuery`'s own `statSync` hot check
      // (first keep heartbeat fresh by writing a turn while stopped? No: rewrite heartbeat via another runner or
      // pause before WatchRunner's 750ms debounce fires!).
      appendFileSync(
        transcriptPath,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-hot-append-2',
            parentUuid: 'ses-warm-watcher-a1',
            sessionId: 'ses-warm-watcher',
            cwd: '/work/trace-proj',
            timestamp: '2026-07-01T10:00:05.000Z',
            message: { role: 'user', content: 'Check hot statSync immediate flush' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-hot-append-2',
            parentUuid: 'u-hot-append-2',
            sessionId: 'ses-warm-watcher',
            cwd: '/work/trace-proj',
            timestamp: '2026-07-01T10:00:06.000Z',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: 'Hot turn flushed via sync_meta heartbeat statSync' }],
            },
          }),
        ].join('\n') + '\n',
      );

      // 2. Immediately call `flushFastLaneBeforeQuery` inside WatchRunner's 750ms debounce window:
      //    `inspectPreQuerySyncState` spots the size/mtime growth via `statSync` and runs ONLY `claude`!
      const cliDiscoverCounts = new Map();
      let cliTotalDiscovers = 0;
      const cliSpyAdapters = baseRegistry.list().map((adapter) => ({
        ...adapter,
        discover(ctx) {
          cliTotalDiscovers += 1;
          cliDiscoverCounts.set(adapter.name, (cliDiscoverCounts.get(adapter.name) ?? 0) + 1);
          return adapter.discover(ctx);
        },
      }));
      const cliSpyRegistry = {
        list: () => cliSpyAdapters,
        get: (name) => cliSpyAdapters.find((a) => a.name === name),
      };

      await flushFastLaneBeforeQuery({
        target,
        dataDir: cliDataDir,
        homeDir: cliHome,
        providerRegistry: cliSpyRegistry,
      });
      assert.equal(cliDiscoverCounts.get('claude'), 1, 'Expected claude discover() to run once for the hot transcript');
      assert.equal(
        cliTotalDiscovers,
        1,
        `Expected ONLY claude (1 discover call) to run, got ${cliTotalDiscovers}: ${JSON.stringify([...cliDiscoverCounts])}`,
      );

      const hotHits = await remoteSearch({
        target,
        dataDir: cliDataDir,
        text: 'Hot turn flushed via sync_meta heartbeat statSync',
      });
      assert.equal(hotHits.length, 1);
    } finally {
      await syncRunner.stop();
    }

    // 3. While an initial Bulk-Lane full backfill is actively running in background,
    //    `runner.start()` has already published `__sync_heartbeat__`, so foreground queries skip immediately!
    let enteredFullPush;
    const fullPushStarted = new Promise((r) => {
      enteredFullPush = r;
    });
    let releaseFullPush;
    const holdFullPush = new Promise((r) => {
      releaseFullPush = r;
    });
    const busyHttp = (await import('node:http')).createServer((req, res) => {
      if (req.url === '/v1/sync/push') {
        enteredFullPush();
        void holdFullPush.then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: [{ session_id: 'ses-busy', ok: true, head_id: 'h1', turns_written: 1, turns_reused: 0 }], deleted: [] }));
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        server_machine_id: 'm_11111111111111111111111111111111',
        server_machine_name: 'Slow-Hub',
        machine: { machine_id: 'm_22222222222222222222222222222222', machine_name: 'Busy-Client', role: 'peer' },
      }));
    });
    await new Promise((r) => busyHttp.listen(0, '127.0.0.1', r));
    const busyPort = busyHttp.address().port;
    const busyHome = makeTempDir('obelisk-rev-aw-busyhome-');
    const busyDataDir = join(busyHome, '.obelisk');
    seedLocalClaudeSession(busyHome, {
      sessionId: 'ses-busy',
      replyText: 'Large bulk backfill in flight',
    });
    const busyTarget = {
      source: 'file',
      url: `http://127.0.0.1:${busyPort}`,
      authMode: 'private',
      token: 'obk_busy_test_token',
      autostart: false,
    };
    const busyRunner = createRemoteSyncWatchRunner({
      target: busyTarget,
      dataDir: busyDataDir,
      homeDir: busyHome,
      providerRegistry: createIsolatedRegistryForHome(busyHome),
    });
    busyRunner.start({ buildOnStart: false });
    try {
      const inflightFull = busyRunner.runBuildNow('startup');
      await fullPushStarted;
      let fgDiscovers = 0;
      const fgSpyRegistry = {
        list: () =>
          createIsolatedRegistryForHome(busyHome).list().map((a) => ({
            ...a,
            discover(ctx) {
              fgDiscovers += 1;
              return a.discover(ctx);
            },
          })),
        get: () => undefined,
      };
      const busyStart = performance.now();
      await flushFastLaneBeforeQuery({
        target: busyTarget,
        dataDir: busyDataDir,
        homeDir: busyHome,
        providerRegistry: fgSpyRegistry,
        budgetMs: 1500,
      });
      const busyElapsedMs = performance.now() - busyStart;
      assert.equal(fgDiscovers, 0, 'Foreground query must skip full discovery while daemon heartbeat is fresh');
      assert.ok(
        busyElapsedMs < 100,
        `Expected non-blocking skip (< 100ms) during active full scan, got ${busyElapsedMs.toFixed(1)}ms`,
      );
      releaseFullPush();
      await inflightFull;
    } finally {
      releaseFullPush();
      await busyRunner.stop();
      await new Promise((r) => busyHttp.close(r));
    }

    // 4. Reinstalling the same CLI version (updating cliEntryPath mtime) causes `ensureLazySyncDaemonAlive`
    //    to automatically hot-restart `__daemon-sync`!
    const fakeCliDir = makeTempDir('obelisk-rev-aw-fakecli-');
    const fakeCliScript = join(fakeCliDir, 'fake-daemon.mjs');
    writeFileSync(
      fakeCliScript,
      "setInterval(() => {}, 10_000);\n",
      'utf8',
    );
    const isoDataDir = makeTempDir('obelisk-rev-aw-pidrotate-');
    try {
      ensureLazySyncDaemonAlive({
        cliEntryPath: fakeCliScript,
        version: '0.5.0',
        dataDir: isoDataDir,
      });
      const rec1 = getAutostartStatus({ kind: 'sync', dataDir: isoDataDir });
      assert.ok(rec1.pid && rec1.pid > 0, 'Expected initial sync daemon PID');

      // Same mtime + same version -> keeps existing PID!
      ensureLazySyncDaemonAlive({
        cliEntryPath: fakeCliScript,
        version: '0.5.0',
        dataDir: isoDataDir,
      });
      const recSame = getAutostartStatus({ kind: 'sync', dataDir: isoDataDir });
      assert.equal(recSame.pid, rec1.pid, 'Unchanged CLI script mtime must keep the warm sync daemon');

      // Bump fakeCliScript mtime (simulating `npm install -g` replacing same 0.5.0 tarball) -> rotates PID!
      const bumpedTime = new Date(Date.now() + 10_000);
      utimesSync(fakeCliScript, bumpedTime, bumpedTime);
      ensureLazySyncDaemonAlive({
        cliEntryPath: fakeCliScript,
        version: '0.5.0',
        dataDir: isoDataDir,
      });
      const rec2 = getAutostartStatus({ kind: 'sync', dataDir: isoDataDir });
      assert.ok(rec2.pid && rec2.pid > 0);
      assert.notEqual(rec2.pid, rec1.pid, 'Updated CLI script mtime must hot-restart sync daemon');
      try {
        process.kill(rec2.pid, 'SIGTERM');
      } catch {
        // Ignore cleanup.
      }
    } finally {
      const leftover = getAutostartStatus({ kind: 'sync', dataDir: isoDataDir });
      if (leftover.pid) {
        try {
          process.kill(leftover.pid, 'SIGKILL');
        } catch {
          // Ignore cleanup.
        }
      }
    }
  } finally {
    await srv.close();
  }
});

test('Follow-up 1a: invocation-nonce freshness build under an active daemon heartbeat skips provider marker full replay', () => {
  const home = makeTempDir('obelisk-nonce-no-marker-replay-');
  seedLocalClaudeSession(home, {
    sessionId: 'ses-historical',
    promptText: 'Historical user prompt',
    replyText: 'ORIGINAL_DISK_TEXT',
  });

  // Initial build indexes `ses-historical` and writes `__claude_canonical_transcript_v9__`.
  const built = runCli(['--build'], { home });
  assert.equal(built.status, 0, built.stderr || built.stdout);

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  // Simulate an active `obelisk serve` daemon that has not yet replayed a bumped provider marker:
  // remove the Claude canonical marker, mark stored row with a sentinel that a full re-parse would overwrite,
  // and publish a fresh `__serve_heartbeat__`.
  db.prepare("DELETE FROM index_state WHERE jsonl_path LIKE '__claude_canonical_transcript_%'").run();
  db.prepare("UPDATE messages SET text = 'STALE_PRE_MARKER_SENTINEL' WHERE session_id = 'ses-historical' AND role = 'assistant'").run();
  db.prepare("INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__serve_heartbeat__', ?, 0)").run(
    Date.now(),
  );
  db.close();

  const queryPath = join(home, 'nonce-carveout-query.mjs');
  writeFileSync(
    queryPath,
    `return {
      currentSessionId: overview().current.session_id,
      sentinelCount: sql("SELECT COUNT(*) AS c FROM messages WHERE text = 'STALE_PRE_MARKER_SENTINEL'")[0].c,
      markerCount: sql("SELECT COUNT(*) AS c FROM index_state WHERE jsonl_path LIKE '__claude_canonical_transcript_%'")[0].c,
    };`,
    'utf8',
  );

  // Append a new live invoking session referencing `queryPath` as its invocation nonce.
  const nowIso = new Date().toISOString();
  const liveDir = join(home, '.claude', 'projects', '-work-trace-proj');
  mkdirSync(liveDir, { recursive: true });
  writeFileSync(
    join(liveDir, 'ses-live-invoker.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        uuid: 'ses-live-invoker-u1',
        parentUuid: null,
        sessionId: 'ses-live-invoker',
        timestamp: nowIso,
        cwd: '/work/trace-proj',
        gitBranch: 'main',
        version: '2.1.0',
        message: { role: 'user', content: 'Check current invoking session' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'ses-live-invoker-a1',
        parentUuid: 'ses-live-invoker-u1',
        sessionId: 'ses-live-invoker',
        timestamp: nowIso,
        cwd: '/work/trace-proj',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: `Executing obelisk --query ${queryPath}` }],
        },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout);
  assert.equal(out.currentSessionId, 'ses-live-invoker', 'Live invoking session must still resolve incrementally');
  assert.equal(
    out.sentinelCount,
    1,
    'Nonce freshness carve-out must NOT re-parse unchanged historical sessions on marker mismatch while daemon owns index',
  );
  assert.equal(
    out.markerCount,
    0,
    'Nonce freshness carve-out must NOT prematurely commit the provider marker before the daemon replays historical sessions',
  );
});

test('Follow-up 1b: ensureLazyServeDaemonAlive rotates managed obelisk serve across OS backends and E2E daemon upgrades while ignoring unmanaged instances', async () => {
  // 1. Unmanaged / never-started / foreground-only dataDir is a strict no-op.
  const unmanagedDir = makeTempDir('obelisk-serve-unmanaged-');
  const fakeScript = join(unmanagedDir, 'fake-cli.mjs');
  writeFileSync(fakeScript, 'setInterval(() => {}, 10_000);\n', 'utf8');
  const noopCalls = [];
  const rotatedUnmanaged = await ensureLazyServeDaemonAlive({
    cliEntryPath: fakeScript,
    version: '0.5.1',
    dataDir: unmanagedDir,
    _testOverrides: {
      status: {
        kind: 'serve',
        backend: 'daemon',
        enabled: false,
        running: false,
        pid: null,
        version: null,
        servicePath: null,
      },
      runSyncCommand: (cmd, args) => {
        noopCalls.push([cmd, args]);
        return { status: 0 };
      },
    },
  });
  assert.equal(rotatedUnmanaged, false);
  assert.equal(noopCalls.length, 0);

  // 2. Cross-platform OS service backends (`launchd`, `systemd`, `schtasks`) issue graceful admin shutdown
  //    followed by their platform-native supervisor restart command ONLY when version or mtime mismatches.
  for (const [backend, expectedCmd, expectedSubstr] of [
    ['launchd', 'launchctl', 'com.obelisk.serve'],
    ['systemd', 'systemctl', 'obelisk-serve.service'],
    ['schtasks', 'schtasks.exe', 'Obelisk\\Serve'],
  ]) {
    const backendDir = makeTempDir(`obelisk-serve-${backend}-`);
    let adminShutdownHits = 0;
    const mockAdminSrv = (await import('node:http')).createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/admin/shutdown' && req.headers['x-obelisk-local-admin'] === 'adm_tok_123') {
        adminShutdownHits += 1;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, instance_id: 'srv_test' }));
    });
    await new Promise((r) => mockAdminSrv.listen(0, '127.0.0.1', r));
    const adminPort = mockAdminSrv.address().port;
    try {
      writeFileSync(
        join(backendDir, 'server.json'),
        JSON.stringify({ version: 1, token_sha256: '00'.repeat(32), token_hint: 'obk_...0000', machines: {} }),
        'utf8',
      );
      writeFileSync(
        join(backendDir, 'server.lock.json'),
        JSON.stringify({
          pid: process.pid,
          instance_id: 'srv_test',
          host: '127.0.0.1',
          port: adminPort,
          base_url: `http://127.0.0.1:${adminPort}`,
          started_at: new Date().toISOString(),
          version: '0.5.0',
          local_admin_token: 'adm_tok_123',
          server_machine_id: 'm_11111111111111111111111111111111',
        }),
        'utf8',
      );

      const syncCalls = [];
      // Matching version -> 0 calls!
      const unchanged = await ensureLazyServeDaemonAlive({
        cliEntryPath: fakeScript,
        version: '0.5.0',
        dataDir: backendDir,
        _testOverrides: {
          uid: 501,
          skipPidTerminate: true,
          status: {
            kind: 'serve',
            backend,
            enabled: true,
            running: true,
            pid: process.pid,
            version: '0.5.0',
            servicePath: '/mock/service',
          },
          runSyncCommand: (cmd, args) => {
            syncCalls.push([cmd, args]);
            return { status: 0 };
          },
        },
      });
      assert.equal(unchanged, false);
      assert.equal(adminShutdownHits, 0);
      assert.equal(syncCalls.length, 0);

      // Upgraded CLI version ('0.5.1') -> graceful `/v1/admin/shutdown` + platform supervisor kick!
      const upgraded = await ensureLazyServeDaemonAlive({
        cliEntryPath: fakeScript,
        version: '0.5.1',
        dataDir: backendDir,
        _testOverrides: {
          uid: 501,
          skipPidTerminate: true,
          status: {
            kind: 'serve',
            backend,
            enabled: true,
            running: true,
            pid: process.pid,
            version: '0.5.0',
            servicePath: '/mock/service',
          },
          runSyncCommand: (cmd, args) => {
            syncCalls.push([cmd, args]);
            return { status: 0 };
          },
        },
      });
      assert.equal(upgraded, true);
      assert.equal(adminShutdownHits, 1, `Expected graceful /v1/admin/shutdown before ${backend} restart`);
      assert.equal(syncCalls.length, 1);
      assert.equal(syncCalls[0][0], expectedCmd);
      assert.ok(
        syncCalls[0][1].some((arg) => String(arg).includes(expectedSubstr)),
        `Expected ${expectedSubstr} in ${JSON.stringify(syncCalls[0])}`,
      );
    } finally {
      await new Promise((r) => mockAdminSrv.close(r));
    }
  }

  // 3. Real E2E detached daemon hot-upgrade: CLI command auto-restarts older `obelisk serve` on the same port!
  const serverHome = makeTempDir('obelisk-serve-e2e-upgrade-');
  const serverEnv = {
    HOME: serverHome,
    USERPROFILE: serverHome,
    OBELISK_HOME: join(serverHome, '.obelisk'),
    CODEX_HOME: join(serverHome, '.codex'),
    DSH_HOME: join(serverHome, '.dsh'),
    HERMES_HOME: join(serverHome, '.hermes'),
    CODEXHOST_DATA_DIR: join(serverHome, '.codexhost'),
  };
  try {
    const started = await runCliAsync(
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch', '--json'],
      { home: serverHome, env: serverEnv },
    );
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const startedJson = JSON.parse(started.stdout);
    const firstPid = startedJson.pid;
    const firstUrl = startedJson.base_url;
    assert.ok(firstPid > 0);

    // Backdate stored version in `daemon-serve.pid.json` and `server.lock.json` to simulate a pre-upgrade daemon.
    const pidJsonPath = join(serverHome, '.obelisk', 'daemon-serve.pid.json');
    const lockJsonPath = join(serverHome, '.obelisk', 'server.lock.json');
    const pidObj = JSON.parse(readFileSync(pidJsonPath, 'utf8'));
    const lockObj = JSON.parse(readFileSync(lockJsonPath, 'utf8'));
    writeFileSync(pidJsonPath, JSON.stringify({ ...pidObj, version: '0.4.0-old' }, null, 2) + '\n', 'utf8');
    writeFileSync(lockJsonPath, JSON.stringify({ ...lockObj, version: '0.4.0-old' }, null, 2) + '\n', 'utf8');

    // Run a normal CLI command (`--local --query`) -> must auto-upgrade `serve`!
    const qFile = join(serverHome, 'q-after-upgrade.mjs');
    writeFileSync(qFile, 'return 42;', 'utf8');
    const qRes = await runCliAsync(['--local', '--query', qFile], { home: serverHome, env: serverEnv });
    assert.equal(qRes.status, 0, qRes.stderr || qRes.stdout);

    const statusAfter = await runCliAsync(['serve', 'status', '--json'], { home: serverHome, env: serverEnv });
    assert.equal(statusAfter.status, 0, statusAfter.stderr || statusAfter.stdout);
    const statusJson = JSON.parse(statusAfter.stdout);
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.base_url, firstUrl, 'Auto-upgraded serve daemon must preserve its bound host:port');
    assert.notEqual(statusJson.pid, firstPid, 'Stale-version serve daemon must rotate to a fresh process');
    assert.notEqual(statusJson.health?.version, '0.4.0-old');
  } finally {
    await runCliAsync(['serve', 'stop'], { home: serverHome, env: serverEnv });
  }
});

test('Follow-up 2: runRemoteSyncOnce replays bumped provider indexVersionMarker in Bulk Lane only while skipping unchanged turn heads', async () => {
  const srvDir = makeTempDir('obelisk-remote-marker-srv-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  try {
    const cliHome = makeTempDir('obelisk-remote-marker-cli-');
    const cliDataDir = join(cliHome, '.obelisk');
    seedLocalClaudeSession(cliHome, {
      sessionId: 'ses-unchanged',
      promptText: 'Ordinary session unaffected by adapter change',
      replyText: 'Same USF digest across v1 and v2',
    });
    seedLocalClaudeSession(cliHome, {
      sessionId: 'ses-compacted-like',
      promptText: 'Compacted session whose visibility flips on marker v2',
      replyText: 'PRE_COMPACTION_RECOVERED_TURN',
    });

    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Marker-Upgrade-Client' });

    const baseRegistry = createIsolatedRegistryForHome(cliHome);
    const baseClaude = baseRegistry.get('claude');

    const makeVersionedRegistry = (marker, hideCompactedTurn) => {
      const wrappedClaude = {
        ...baseClaude,
        indexVersionMarker: marker,
        *parse(unit, cursor) {
          const gen = baseClaude.parse(unit, cursor);
          for (;;) {
            const step = gen.next();
            if (step.done) return step.value;
            const rec = step.value;
            if (
              hideCompactedTurn
              && rec.kind === 'message'
              && rec.session_id === 'ses-compacted-like'
              && rec.text === 'PRE_COMPACTION_RECOVERED_TURN'
            ) {
              yield { ...rec, visibility: 'inactive' };
            } else {
              yield rec;
            }
          }
        },
      };
      return {
        list: () => [wrappedClaude],
        get: (name) => (name === 'claude' ? wrappedClaude : undefined),
      };
    };

    // 1. Initial sync under marker v1: both sessions sync, `PRE_COMPACTION_RECOVERED_TURN` is inactive.
    const v1Registry = makeVersionedRegistry('__claude_test_marker_v1__', true);
    const firstSync = await runRemoteSyncOnce({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: v1Registry,
      lane: 'all',
    });
    assert.equal(firstSync.sessionsSynced, 2);

    const hitsV1 = await remoteSearch({
      target,
      dataDir: cliDataDir,
      text: 'PRE_COMPACTION_RECOVERED_TURN',
    });
    assert.equal(hitsV1.length, 0, 'Inactive pre-upgrade turn must not appear in default remoteSearch');

    const readStoredMarker = () => {
      const db = new DatabaseSync(join(cliDataDir, 'sync-state.sqlite'), { readOnly: true });
      try {
        return db.prepare("SELECT value FROM sync_meta WHERE key = 'marker:claude'").get()?.value ?? null;
      } finally {
        db.close();
      }
    };
    assert.equal(readStoredMarker(), '__claude_test_marker_v1__');

    // 2. Upgrade adapter to marker v2 WITHOUT touching any `.jsonl` file on disk!
    const v2Registry = makeVersionedRegistry('__claude_test_marker_v2__', false);

    // 2a. Pre-query `fast-only` lane MUST NOT run marker replay or stall foreground queries!
    await flushFastLaneBeforeQuery({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: v2Registry,
    });
    const fastOnlyStats = await runRemoteSyncOnce({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: v2Registry,
      lane: 'fast-only',
      budgetMs: 1500,
    });
    assert.equal(fastOnlyStats.sessionsSynced, 0);
    assert.equal(fastOnlyStats.chunksPushed, 0);
    assert.equal(readStoredMarker(), '__claude_test_marker_v1__', 'fast-only lane must leave marker replay to Bulk Lane');

    // 2b. Background `lane: 'all'` detects `marker:claude` mismatch, re-parses both local transcripts,
    //     skips `ses-unchanged` via `prevHeadId === nextHeadId` (0 network chunks!), patches ONLY `ses-compacted-like`,
    //     and commits `__claude_test_marker_v2__`!
    const bulkReplayStats = await runRemoteSyncOnce({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: v2Registry,
      lane: 'all',
    });
    assert.equal(
      bulkReplayStats.chunksPushed,
      1,
      'Unchanged session head must skip HTTP push; only the session whose USF turns changed should push',
    );
    assert.equal(bulkReplayStats.sessionsSynced, 1);
    assert.equal(readStoredMarker(), '__claude_test_marker_v2__');

    const hitsV2 = await remoteSearch({
      target,
      dataDir: cliDataDir,
      text: 'PRE_COMPACTION_RECOVERED_TURN',
    });
    assert.equal(hitsV2.length, 1, 'Upgraded turn must now be visible in default remoteSearch');

    // 2c. Subsequent `lane: 'all'` pass is converged (0 sessions synced, 0 chunks pushed).
    const convergedStats = await runRemoteSyncOnce({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: v2Registry,
      lane: 'all',
    });
    assert.equal(convergedStats.sessionsSynced, 0);
    assert.equal(convergedStats.chunksPushed, 0);
  } finally {
    await srv.close();
  }
});
