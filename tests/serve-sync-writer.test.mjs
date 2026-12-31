// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';

import {
  assertLayer1BindHost,
  classifyBindHost,
  discoverTailscaleHost,
  formatHttpOriginHost,
} from '../packages/core/src/network-boundary.ts';
import {
  ensureServerAuthConfig,
  registerLayer1Machine,
  revokeRegisteredMachine,
  verifyLayer1BearerToken,
  verifyRegisteredMachineSecret,
} from '../packages/core/src/server-auth.ts';
import {
  computeUsfHeadId,
  encodeSyncPushBody,
  MAX_SYNC_PUSH_DECOMPRESSED_BYTES,
} from '../packages/core/src/sync-protocol.ts';
import { createServeWriterClient } from '../packages/core/src/serve-writer-client.ts';
import { isDesktopAppHeartbeatFresh, shouldSkipBuild } from '../packages/core/src/indexer.ts';
import { openWriterLeaseDb } from '../packages/core/src/db.ts';
import { acquireWriterLease, writerLockPathFor } from '../packages/core/src/writer-lease.ts';
import { writeCasBlobFromBuffer } from '../packages/core/src/cas-blobs.ts';
import { encodeUsfTurnPayload, preferredUsfCodec } from '../packages/core/src/usf-codec.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function makeUserTurn(id, text, at) {
  const draft = {
    items: [{ type: 'user', id, at, content: text }],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

test('Layer 1 network boundary allows loopback, Tailscale, RFC1918, and IPv6 ULA while rejecting public & wildcard binds', () => {
  for (const [host, expectedZone] of [
    ['127.0.0.1', 'loopback'],
    ['localhost', 'loopback'],
    ['::1', 'loopback'],
    ['[ ::1 ]'.replace(/\s+/g, ''), 'loopback'],
    ['100.64.0.1', 'tailscale'],
    ['100.101.42.9', 'tailscale'],
    ['100.127.255.254', 'tailscale'],
    ['fd7a:115c:a1e0::1234', 'tailscale'],
    ['10.0.1.5', 'private-lan'],
    ['172.16.0.1', 'private-lan'],
    ['172.31.255.254', 'private-lan'],
    ['192.168.1.20', 'private-lan'],
    ['fd12:3456:789a::1', 'private-lan'],
  ]) {
    const res = classifyBindHost(host);
    assert.equal(res.allowedInLayer1, true, `expected ${host} to be allowed`);
    assert.equal(res.zone, expectedZone, `unexpected zone for ${host}`);
    assert.doesNotThrow(() => assertLayer1BindHost(host));
  }

  for (const forbidden of [
    '0.0.0.0',
    '::',
    '0:0:0:0:0:0:0:0',
    '8.8.8.8',
    '1.1.1.1',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '::ffff:8.8.8.8',
    '2001:4860:4860::8888',
    'example.com',
  ]) {
    const res = classifyBindHost(forbidden);
    assert.equal(res.allowedInLayer1, false, `expected ${forbidden} to be rejected`);
    assert.throws(() => assertLayer1BindHost(forbidden), /Layer 1|private|Tailscale|public/i);
  }

  const tsIp = discoverTailscaleHost({
    en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '192.168.1.10/24' }],
    utun4: [{ address: '100.88.12.34', netmask: '255.192.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '100.88.12.34/10' }],
  });
  assert.equal(tsIp, '100.88.12.34');
  assert.equal(formatHttpOriginHost('fd7a:115c:a1e0::1'), '[fd7a:115c:a1e0::1]');
  assert.equal(formatHttpOriginHost('100.88.12.34'), '100.88.12.34');

  assert.throws(
    () => discoverTailscaleHost({ en0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '192.168.1.10/24' }] }),
    /Tailscale/i,
  );
});

test('server.json stores only SHA-256 digests with 0600 permissions, detects 409 machine_id_conflict, and enforces revocation', () => {
  const dataDir = makeTempDir('obelisk-server-auth-');

  const first = ensureServerAuthConfig({ dataDir });
  assert.ok(first.issuedToken && first.issuedToken.startsWith('obk_'));
  assert.equal(first.issuedToken.length, 47);

  const serverJsonPath = join(dataDir, 'server.json');
  const rawDiskText = readFileSync(serverJsonPath, 'utf8');
  // Zero plaintext token on disk!
  assert.equal(rawDiskText.includes(first.issuedToken), false);
  if (process.platform !== 'win32') {
    assert.equal(statSync(serverJsonPath).mode & 0o777, 0o600);
  }

  // Subsequent load keeps existing token_sha256 without re-issuing.
  const second = ensureServerAuthConfig({ dataDir });
  assert.equal(second.issuedToken, null);
  assert.equal(second.config.token_sha256, first.config.token_sha256);

  assert.equal(verifyLayer1BearerToken(second.config, `Bearer ${first.issuedToken}`), true);
  assert.equal(verifyLayer1BearerToken(second.config, 'Bearer obk_wrong_token_value_12345678901234567890'), false);
  assert.equal(verifyLayer1BearerToken(second.config, undefined), false);

  const machineA = 'm_11111111111111111111111111111111';
  const secretA = 'secret_for_machine_A_with_at_least_32_characters_entropy';
  const secretAttacker = 'different_secret_trying_to_claim_same_machine_id_32chars';

  const reg1 = registerLayer1Machine({
    dataDir,
    machineId: machineA,
    machineSecret: secretA,
    machineName: 'Laptop-A',
  });
  assert.equal(reg1.ok, true);
  assert.equal(readFileSync(serverJsonPath, 'utf8').includes(secretA), false);

  // Idempotent re-registration with matching secret succeeds and updates machineName.
  const regSame = registerLayer1Machine({
    dataDir,
    machineId: machineA,
    machineSecret: secretA,
    machineName: 'Laptop-A-Renamed',
  });
  assert.equal(regSame.ok, true);

  // Different secret claiming same machine_id returns 409 machine_id_conflict.
  const regConflict = registerLayer1Machine({
    dataDir,
    machineId: machineA,
    machineSecret: secretAttacker,
    machineName: 'Cloned-Box',
  });
  assert.equal(regConflict.ok, false);
  assert.equal(regConflict.status, 409);
  assert.equal(regConflict.code, 'machine_id_conflict');

  let cfg = ensureServerAuthConfig({ dataDir }).config;
  assert.equal(verifyRegisteredMachineSecret(cfg, machineA, secretA).ok, true);
  assert.equal(verifyRegisteredMachineSecret(cfg, machineA, secretAttacker).ok, false);

  // Revocation blocks both RPC authentication AND re-registration under that machine_id!
  assert.equal(revokeRegisteredMachine({ dataDir, machineId: machineA }), true);
  cfg = ensureServerAuthConfig({ dataDir }).config;
  const afterRevoke = verifyRegisteredMachineSecret(cfg, machineA, secretA);
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.status, 403);
  assert.equal(afterRevoke.code, 'machine_revoked');

  const reRegRevoked = registerLayer1Machine({
    dataDir,
    machineId: machineA,
    machineSecret: secretA,
    machineName: 'Laptop-A',
  });
  assert.equal(reRegRevoked.ok, false);
  assert.equal(reRegRevoked.status, 403);
  assert.equal(reRegRevoked.code, 'machine_revoked');
});

test('Writer Worker executes Group Commit with SAVEPOINT isolation, previous_head self-healing, CAS refs, 32 MiB cap, heartbeats, and atomic DB reopen', async () => {
  const dataDir = makeTempDir('obelisk-writer-worker-');
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const blobsDir = join(dataDir, 'blobs');
  const serverMachine = {
    machineId: 'm_00000000000000000000000000000001',
    machineName: 'Center-Server',
  };
  const clientA = {
    machineId: 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    machineName: 'Client-A',
  };
  const clientB = {
    machineId: 'm_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    machineName: 'Client-B',
  };

  const writer = createServeWriterClient({
    dataDir,
    dbPath,
    serverMachine,
  });

  try {
    const t1 = makeUserTurn('u-1', 'turn one from client A', '2026-12-25T07:00:00.000Z');
    const t2 = makeUserTurn('u-2', 'turn two from client A', '2026-12-25T07:01:00.000Z');
    const tCas = makeUserTurn('u-3', 'CAS-Turn-'.repeat(4000), '2026-12-25T07:02:00.000Z');
    const codec = preferredUsfCodec();
    const casRecord = writeCasBlobFromBuffer({
      blobsDir,
      payload: encodeUsfTurnPayload(tCas, codec),
      codec,
    });

    // 1. Initial patch push (previous_head: null, replace_from: 0) + concurrent push from Client B (Group Commit!)
    //    Also include an intentionally malformed patch alongside a valid patch in Client B's push to test SAVEPOINT isolation!
    const pushA1Encoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-1',
            workspace: { project: 'quiet-zero', cwd: '/Users/a/quiet-zero' },
            harness: { name: 'claude' },
            previous_head: null,
            replace_from: 0,
            turns: [t1],
          },
        ],
      },
      codec,
    );
    const pushB1Encoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-good',
            harness: { name: 'codex' },
            previous_head: null,
            replace_from: 0,
            turns: [makeUserTurn('ub-1', 'good turn on B', '2026-12-25T07:00:10.000Z')],
          },
          {
            mode: 'envelope',
            session_id: 'ses-bad-ref',
            harness: { name: 'codex' },
            turns: [{ ref: 'lt1_0000000000000000000000000000000000000000000000000000000000000000' }],
          },
        ],
      },
      codec,
    );

    const [resA1, resB1] = await Promise.all([
      writer.submitPush({
        payloadBuffer: pushA1Encoded.buffer,
        encoding: pushA1Encoded.encoding,
        authenticatedMachineId: clientA.machineId,
        authenticatedMachineName: clientA.machineName,
      }),
      writer.submitPush({
        payloadBuffer: pushB1Encoded.buffer,
        encoding: pushB1Encoded.encoding,
        authenticatedMachineId: clientB.machineId,
        authenticatedMachineName: clientB.machineName,
      }),
    ]);

    const expectedHead1 = computeUsfHeadId([t1.id]);
    assert.equal(resA1.results[0].ok, true);
    assert.equal(resA1.results[0].head_id, expectedHead1);

    // Client B's good session succeeded while its bad-ref sibling returned missing_turn_refs cleanly via SAVEPOINT!
    assert.equal(resB1.results[0].ok, true);
    assert.equal(resB1.results[1].ok, false);
    assert.equal(resB1.results[1].code, 'missing_turn_refs');

    // 2. O(1) incremental patch append using previous_head + cas_ref!
    const pushA2Encoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-1',
            harness: { name: 'claude' },
            previous_head: expectedHead1,
            replace_from: 1,
            turns: [
              t2,
              {
                cas_ref: {
                  turn_id: tCas.id,
                  sha256: casRecord.sha256,
                  codec: casRecord.codec,
                  bytes: casRecord.bytes,
                },
              },
            ],
          },
        ],
      },
      codec,
    );
    const resA2 = await writer.submitPush({
      payloadBuffer: pushA2Encoded.buffer,
      encoding: pushA2Encoded.encoding,
      authenticatedMachineId: clientA.machineId,
      authenticatedMachineName: clientA.machineName,
    });
    const expectedHead2 = computeUsfHeadId([t1.id, t2.id, tCas.id]);
    assert.equal(resA2.results[0].ok, true);
    assert.equal(resA2.results[0].head_id, expectedHead2);

    // 3. Stale previous_head returns previous_head_not_found + known_turn_ids, then self-heals via envelope mode!
    const staleEncoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-1',
            harness: { name: 'claude' },
            previous_head: 'h_deadbeefdeadbeefdeadbeefdeadbeef',
            replace_from: 1,
            turns: [t2],
          },
        ],
      },
      codec,
    );
    const resStale = await writer.submitPush({
      payloadBuffer: staleEncoded.buffer,
      encoding: staleEncoded.encoding,
      authenticatedMachineId: clientA.machineId,
      authenticatedMachineName: clientA.machineName,
    });
    assert.equal(resStale.results[0].ok, false);
    assert.equal(resStale.results[0].code, 'previous_head_not_found');
    assert.equal(resStale.results[0].current_head, expectedHead2);
    assert.deepEqual(resStale.results[0].known_turn_ids, [t1.id, t2.id, tCas.id]);

    // 4. Cross-machine deletion guard: Client B cannot delete Client A's session!
    const delCrossEncoded = encodeSyncPushBody(
      {
        patches: [],
        deletions: [`${clientA.machineId}@ses-1`, 'ses-1'],
      },
      codec,
    );
    const resCrossDel = await writer.submitPush({
      payloadBuffer: delCrossEncoded.buffer,
      encoding: delCrossEncoded.encoding,
      authenticatedMachineId: clientB.machineId,
      authenticatedMachineName: clientB.machineName,
    });
    assert.deepEqual(resCrossDel.deleted, []);

    // 5. Verify __serve_heartbeat__ marks shouldSkipBuild as daemon_active for passive CLI while NOT impersonating __app_heartbeat__!
    const readDb1 = new DatabaseSync(dbPath, { readOnly: true });
    assert.deepEqual(shouldSkipBuild(readDb1), { skip: true, reason: 'daemon_active' });
    readDb1.close();
    assert.equal(isDesktopAppHeartbeatFresh(dbPath), false);

    // 6. Simulate Desktop Obelisk.app atomic force-rebuild rename (`replaceDbWithTemp`: clear old sidecars + rename new inode) -> Writer Worker detects (dev, ino) change, clears headsCache, and writes cleanly!
    const replacementDbPath = join(dataDir, 'obelisk.sqlite.rebuild-tmp');
    const replacementDb = new DatabaseSync(replacementDbPath);
    replacementDb.exec(SCHEMA);
    replacementDb
      .prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)")
      .run(Date.now());
    replacementDb.close();
    // The Desktop app replaces the store while it holds the writer lease. Without
    // it, the writer may still have the sidecars open, which Windows cannot unlink.
    const lease = acquireWriterLease({ lockPath: writerLockPathFor(dbPath), openDb: openWriterLeaseDb, waitMs: 5000 });
    assert.ok(lease);
    try {
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        rmSync(sidecar, { force: true });
      }
      renameSync(replacementDbPath, dbPath);
    } finally {
      lease.release();
    }

    assert.equal(isDesktopAppHeartbeatFresh(dbPath), true);

    const tFresh = makeUserTurn('u-reopen', 'written after atomic DB replace', '2026-12-25T07:10:00.000Z');
    const afterRenameEncoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-after-rename',
            harness: { name: 'pi' },
            previous_head: null,
            replace_from: 0,
            turns: [tFresh],
          },
        ],
      },
      codec,
    );
    const resAfterRename = await writer.submitPush({
      payloadBuffer: afterRenameEncoded.buffer,
      encoding: afterRenameEncoded.encoding,
      authenticatedMachineId: clientA.machineId,
      authenticatedMachineName: clientA.machineName,
    });
    assert.equal(resAfterRename.results[0].ok, true);

    const readDb2 = new DatabaseSync(dbPath, { readOnly: true });
    const rowAfterRename = readDb2
      .prepare('SELECT id, machine_id FROM sessions WHERE id = ?')
      .get(`${clientA.machineId}@ses-after-rename`);
    assert.equal(rowAfterRename.machine_id, clientA.machineId);
    readDb2.close();

    // 7. Decompression zip-bomb (> 32 MiB inflated from tiny ~34 KiB deflate payload) fails closed with 413 error!
    assert.equal(MAX_SYNC_PUSH_DECOMPRESSED_BYTES, 32 * 1024 * 1024);
    const giantJson = JSON.stringify({ patches: [], pad: 'A'.repeat(33 * 1024 * 1024) });
    const zipBombBuf = deflateSync(Buffer.from(giantJson, 'utf8'));
    const zipBombAb = new ArrayBuffer(zipBombBuf.byteLength);
    new Uint8Array(zipBombAb).set(zipBombBuf);
    await assert.rejects(
      () =>
        writer.submitPush({
          payloadBuffer: zipBombAb,
          encoding: 'deflate',
          authenticatedMachineId: clientA.machineId,
          authenticatedMachineName: clientA.machineName,
        }),
      /32 MiB|hard ceiling/i,
    );
  } finally {
    await writer.close();
  }
});
