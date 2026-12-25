// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  loadOrCreateMachineIdentity,
  rotateMachineIdentity,
  updateMachineName,
} from '../packages/core/src/machine-identity.ts';
import { persistUsf, retractUsfSession } from '../packages/core/src/persist-usf.ts';
import {
  classifyUsfSessions,
  createProviderIndexPlan,
  indexProviderPlanStrict,
} from '../packages/core/src/provider-indexing.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function makeTurn(itemId, text, at) {
  const draft = {
    items: [{ type: 'user', id: itemId, at, content: text }],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

test('machine.json is created atomically with 0600 mode, stable m_<32-hex> ID, and rename preserves machine_id', () => {
  const dataDir = makeTempDir('obelisk-machine-id-');

  const created = loadOrCreateMachineIdentity({
    dataDir,
    hostname: 'studio-box',
    detectHostUuid: () => 'hw-uuid-alpha',
  });

  assert.match(created.machine_id, /^m_[0-9a-f]{32}$/);
  assert.ok(!created.machine_id.includes(':') && !created.machine_id.includes('@'));
  assert.match(created.machine_secret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.machine_name, 'studio-box');
  assert.match(created.host_fingerprint, /^[0-9a-f]{64}$/);

  const machinePath = join(dataDir, 'machine.json');
  assert.equal(existsSync(machinePath), true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(machinePath).mode & 0o777, 0o600);
  }

  const reloaded = loadOrCreateMachineIdentity({
    dataDir,
    hostname: 'different-transient-hostname',
    detectHostUuid: () => 'hw-uuid-alpha',
  });
  assert.equal(reloaded.machine_id, created.machine_id);
  assert.equal(reloaded.machine_secret, created.machine_secret);
  assert.equal(reloaded.machine_name, 'studio-box');

  const renamed = updateMachineName('Tommy Mac Studio', {
    dataDir,
    detectHostUuid: () => 'hw-uuid-alpha',
  });
  assert.equal(renamed.machine_id, created.machine_id);
  assert.equal(renamed.machine_secret, created.machine_secret);
  assert.equal(renamed.machine_name, 'Tommy Mac Studio');
});

test('host_fingerprint mismatch auto-rotates identity and resets sync-state.sqlite while null upgrades in place', () => {
  const dataDir = makeTempDir('obelisk-machine-clone-');

  // Start in an environment without an OS UUID (e.g. minimal container -> null fingerprint).
  const initialNull = loadOrCreateMachineIdentity({
    dataDir,
    hostname: 'container-a',
    detectHostUuid: () => null,
  });
  assert.equal(initialNull.host_fingerprint, null);

  // Upgrading from null -> non-null fingerprint keeps the existing machine_id.
  const upgraded = loadOrCreateMachineIdentity({
    dataDir,
    hostname: 'host-a',
    detectHostUuid: () => 'hw-uuid-host-a',
  });
  assert.equal(upgraded.machine_id, initialNull.machine_id);
  assert.equal(upgraded.machine_secret, initialNull.machine_secret);
  assert.ok(upgraded.host_fingerprint !== null);

  // Seed sync-state.sqlite and remote.json device private key to simulate copied ~/.obelisk.
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  writeFileSync(syncDbPath, 'stale-sync-cursors');
  writeFileSync(`${syncDbPath}-wal`, 'stale-wal');
  const remotePath = join(dataDir, 'remote.json');
  writeFileSync(
    remotePath,
    JSON.stringify({
      url: 'https://serve.example.com:7432',
      auth_mode: 'public',
      private_key_pkcs8: 'stale-private-key',
      public_key_spki: 'stale-public-key',
    }),
  );

  // Loading on Host B (different non-null hardware UUID) rotates machine_id + secret and purges stale cursors/keys.
  const clonedOnHostB = loadOrCreateMachineIdentity({
    dataDir,
    hostname: 'host-b',
    detectHostUuid: () => 'hw-uuid-host-b',
  });
  assert.notEqual(clonedOnHostB.machine_id, upgraded.machine_id);
  assert.notEqual(clonedOnHostB.machine_secret, upgraded.machine_secret);
  assert.notEqual(clonedOnHostB.host_fingerprint, upgraded.host_fingerprint);
  assert.equal(existsSync(syncDbPath), false);
  assert.equal(existsSync(`${syncDbPath}-wal`), false);
  const cleanedRemote = JSON.parse(readFileSync(remotePath, 'utf8'));
  assert.equal(cleanedRemote.private_key_pkcs8, undefined);
  assert.equal(cleanedRemote.public_key_spki, undefined);

  // Explicit 409 collision rotation also issues fresh credentials and clears sync-state.sqlite.
  writeFileSync(syncDbPath, 'cursors-before-409');
  const rotated409 = rotateMachineIdentity({
    dataDir,
    detectHostUuid: () => 'hw-uuid-host-b',
  });
  assert.notEqual(rotated409.machine_id, clonedOnHostB.machine_id);
  assert.notEqual(rotated409.machine_secret, clonedOnHostB.machine_secret);
  assert.equal(existsSync(syncDbPath), false);
});

test('persistUsf remote-machine scoping isolates <machine_id>@<raw_session_id> primary keys and child keys', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);

  const remoteMachineA = 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const remoteMachineB = 'm_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const t1 = makeTurn('u-1', 'hello from laptop A', '2026-12-25T01:00:00.000Z');
  const t2 = makeTurn('u-2', 'follow up from laptop A', '2026-12-25T01:05:00.000Z');
  const tb1 = makeTurn('u-1', 'copied config dir on desktop B', '2026-12-25T02:00:00.000Z');

  // Remote push from Machine A even when DB has no colliding local session yet -> stored as `<machineA>@ses-shared`.
  const resA1 = persistUsf(
    db,
    {
      origin: { machine_id: remoteMachineA, machine_name: 'Laptop A' },
      workspace: { project: 'quiet-zero', cwd: '/Users/alice/quiet-zero' },
      session: {
        usf: 1,
        id: 'ses-shared',
        harness: { name: 'claude' },
        turns: [t1],
      },
    },
    { storeTurns: true, scopeSessionId: 'remote-machine' },
  );
  assert.equal(resA1.ok, true);
  assert.equal(resA1.sessionId, `${remoteMachineA}@ses-shared`);

  // Incremental append using `{ ref }` on Machine A's scoped session (and idempotent if already prefixed).
  const resA2 = persistUsf(
    db,
    {
      origin: { machine_id: remoteMachineA, machine_name: 'Laptop A' },
      workspace: { project: 'quiet-zero', cwd: '/Users/alice/quiet-zero' },
      session: {
        usf: 1,
        id: 'ses-shared',
        harness: { name: 'claude' },
        turns: [{ ref: t1.id }, t2],
      },
    },
    { storeTurns: true, scopeSessionId: 'remote-machine' },
  );
  assert.equal(resA2.ok, true);
  assert.equal(resA2.sessionId, `${remoteMachineA}@ses-shared`);
  assert.equal(resA2.turnsReused, 1);
  assert.equal(resA2.turnsWritten, 1);

  // Machine B pushing the exact same raw session ID (`ses-shared`) and item ID (`u-1`) never overwrites Machine A!
  const resB1 = persistUsf(
    db,
    {
      origin: { machine_id: remoteMachineB, machine_name: 'Desktop B' },
      workspace: { project: 'quiet-zero', cwd: '/Users/bob/quiet-zero' },
      session: {
        usf: 1,
        id: 'ses-shared',
        harness: { name: 'claude' },
        turns: [tb1],
      },
    },
    { storeTurns: true, scopeSessionId: 'remote-machine' },
  );
  assert.equal(resB1.ok, true);
  assert.equal(resB1.sessionId, `${remoteMachineB}@ses-shared`);

  const rows = db.prepare('SELECT id, machine_id, message_count FROM sessions ORDER BY id').all();
  assert.deepEqual(
    rows.map((r) => ({ id: r.id, machine_id: r.machine_id, count: r.message_count })),
    [
      { id: `${remoteMachineA}@ses-shared`, machine_id: remoteMachineA, count: 2 },
      { id: `${remoteMachineB}@ses-shared`, machine_id: remoteMachineB, count: 1 },
    ],
  );

  // Machine B cannot retract Machine A's session, and retracting raw 'ses-shared' as Machine B deletes only Machine B's row.
  assert.equal(
    retractUsfSession(db, { sessionId: `${remoteMachineA}@ses-shared`, machineId: remoteMachineB }),
    false,
  );
  assert.equal(
    retractUsfSession(db, { sessionId: 'ses-shared', machineId: remoteMachineB }),
    true,
  );
  const remaining = db.prepare('SELECT id FROM sessions').all();
  assert.deepEqual(remaining.map((r) => r.id), [`${remoteMachineA}@ses-shared`]);
  db.close();
});

test('localMachine indexing stamps server machine_id and classifyUsfSessions unfences localMachineId while fencing foreign sessions', () => {
  const root = makeTempDir('obelisk-local-unfence-');
  const claudeRoot = join(root, '.claude');
  const projDir = join(claudeRoot, 'projects', '-Users-srv-repo');
  mkdirSync(projDir, { recursive: true });
  const jsonlPath = join(projDir, 'srv-live-1.jsonl');

  writeFileSync(
    jsonlPath,
    [
      JSON.stringify({
        type: 'user',
        uuid: 'm-srv-1',
        sessionId: 'srv-live-1',
        cwd: '/Users/srv/repo',
        timestamp: '2026-12-25T03:00:00.000Z',
        message: { role: 'user', content: 'first server turn' },
      }),
    ].join('\n') + '\n',
  );

  const registry = createBuiltinProviderRegistry(
    {
      claude: claudeRoot,
      codex: join(root, '.codex'),
      pi: join(root, '.pi'),
      omp: join(root, '.omp'),
      deepseek: join(root, '.deepseek'),
      dsbot: join(root, '.dsbot'),
      kimi: join(root, '.kimi'),
      antigravity: join(root, '.antigravity'),
      'antigravity-cli': join(root, '.ag-cli'),
      'codexhost-antigravity': join(root, '.codexhost'),
      copilot: join(root, '.copilot'),
      hermes: join(root, '.hermes'),
      opencode: join(root, '.opencode'),
      kiro: join(root, '.kiro'),
      minimax: join(root, '.minimax'),
      devin: join(root, '.devin'),
      zcode: join(root, '.zcode'),
    },
    { homeDir: root },
  );

  const serverMachine = {
    machineId: 'm_11112222333344445555666677778888',
    machineName: 'Main-Workstation',
  };

  // Run buildIndex against an isolated OBELISK_HOME via openDb / DB_PATH?
  // Wait: DB_PATH is bound at module load; let's verify classifyUsfSessions and createProviderIndexPlan/indexProviderPlan or child DB!
  // Let's test classifyUsfSessions + self-contained indexing directly on an in-memory/temp DB AND buildIndex in a subprocess or temp DB!
  const dbPath = join(root, 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  // Seed a foreign remote pushed session in the same DB.
  const foreignMachineId = 'm_99998888777766665555444433332222';
  const foreignTurn = makeTurn('u-rem-1', 'from remote', '2026-12-25T02:30:00.000Z');
  persistUsf(
    db,
    {
      origin: { machine_id: foreignMachineId, machine_name: 'Remote Dev' },
      session: {
        usf: 1,
        id: 'rem-ses-1',
        harness: { name: 'claude' },
        turns: [foreignTurn],
      },
    },
    { storeTurns: true, scopeSessionId: 'remote-machine' },
  );

  // Run initial self-contained indexing of local Claude transcript with serverMachine stamp!
  const plan1 = createProviderIndexPlan(db, registry, {
    sessionStorageMode: 'self-contained',
    localMachine: serverMachine,
  });
  indexProviderPlanStrict({ db, plan: plan1 });

  const row1 = db.prepare('SELECT id, machine_id, machine_name, message_count FROM sessions WHERE id = ?').get('srv-live-1');
  assert.equal(row1.machine_id, serverMachine.machineId);
  assert.equal(row1.machine_name, serverMachine.machineName);
  assert.equal(row1.message_count, 1);

  // Without localMachineId, both machine_id-bearing sessions look foreign/fenced.
  const withoutLocalId = classifyUsfSessions(db, 'main');
  assert.equal(withoutLocalId.fencedRetained.length, 2);
  assert.equal(withoutLocalId.liveLocalSelfContained.length, 0);

  // With localMachineId === serverMachine.machineId, srv-live-1 is unfenced (liveLocalSelfContained) while foreign stays fenced!
  const withLocalId = classifyUsfSessions(db, 'main', { localMachineId: serverMachine.machineId });
  assert.deepEqual(
    withLocalId.fencedRetained.map((s) => s.sessionId),
    [`${foreignMachineId}@rem-ses-1`],
  );
  assert.deepEqual(
    withLocalId.liveLocalSelfContained.map((s) => s.sessionId),
    ['srv-live-1'],
  );

  // Append a second line to the live local transcript and run incremental indexing — must NOT be fenced!
  writeFileSync(
    jsonlPath,
    readFileSync(jsonlPath, 'utf8')
      + JSON.stringify({
        type: 'assistant',
        uuid: 'm-srv-2',
        parentUuid: 'm-srv-1',
        sessionId: 'srv-live-1',
        cwd: '/Users/srv/repo',
        timestamp: '2026-12-25T03:00:05.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'second server message' }] },
      })
      + '\n',
  );
  const plan2 = createProviderIndexPlan(db, registry, {
    sessionStorageMode: 'self-contained',
    localMachine: serverMachine,
  });
  indexProviderPlanStrict({ db, plan: plan2 });

  const row2 = db.prepare('SELECT id, machine_id, machine_name, message_count FROM sessions WHERE id = ?').get('srv-live-1');
  assert.equal(row2.machine_id, serverMachine.machineId);
  assert.equal(row2.message_count, 2);

  // Once the local backing file is deleted on disk, srv-live-1 becomes fencedRetained so force rebuild preserves it!
  unlinkSync(jsonlPath);
  const afterLocalDelete = classifyUsfSessions(db, 'main', { localMachineId: serverMachine.machineId });
  assert.deepEqual(
    afterLocalDelete.fencedRetained.map((s) => s.sessionId).sort(),
    [`${foreignMachineId}@rem-ses-1`, 'srv-live-1'].sort(),
  );
  assert.equal(afterLocalDelete.liveLocalSelfContained.length, 0);
  db.close();
});
