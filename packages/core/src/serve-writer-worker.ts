// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Dedicated `node:worker_threads` Writer Worker for `obelisk serve`.
// Keeps synchronous `Atomics.wait` writer-lease acquisition, payload decompression,
// JCS turn validation, and SQLite WAL commits off the HTTP main thread, coalesces
// queued pushes into Group Commits with per-session SAVEPOINTs, and reopens
// `obelisk.sqlite` whenever `(dev, ino)` changes after a Desktop atomic rebuild.

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

import { installSchema, openWriterLeaseDb } from './db.ts';
import {
  backfillSessionTitles,
  ensureFtsReady,
  refreshSessionProjectPaths,
} from './index-finalize.ts';
import type { LocalMachineStamp } from './machine-identity.ts';
import { persistUsf, type SessionStorageMode } from './persist-usf.ts';
import {
  createProviderIndexPlan,
  indexProviderPlan,
  readRecentTranscriptHints,
  writeProviderIndexMarkers,
} from './provider-indexing.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
  resolveSessionStorageMode,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { exactStatSync } from './providers/exact-stat.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { migrateCoreSchemaColumns } from './schema-migrations.ts';
import type { NodeSqliteDb } from './sqlite-types.ts';
import {
  applySyncPushBatchInTransaction,
  decodeSyncPushBody,
  SessionHeadsLru,
  type SyncPushRequest,
  type SyncWireEncoding,
} from './sync-protocol.ts';
import { configureConnection, nodeSqliteTransactionAdapter } from './tx.ts';
import { computeUsfTurnId } from './usf-hash.ts';
import { validateUsf, type UsfEnvelope, type UsfTurn } from './usf-model.ts';
import { runRetryableWriteTransaction } from './write-coordinator.ts';
import { acquireWriterLease, writerLockPathFor } from './writer-lease.ts';

export interface ServeWriterWorkerInit {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly settingsPath?: string;
  readonly serverMachine: LocalMachineStamp;
}

export type ServeWriterRequestMessage =
  | {
      readonly id: number;
      readonly type: 'push';
      readonly payloadBuffer: ArrayBuffer;
      readonly encoding: SyncWireEncoding;
      readonly authenticatedMachineId: string;
      readonly authenticatedMachineName: string;
    }
  | {
      readonly id: number;
      readonly type: 'heartbeat';
    }
  | {
      readonly id: number;
      readonly type: 'local_index';
      readonly changedPaths?: readonly string[];
      readonly sessionStorageMode?: SessionStorageMode;
    }
  | {
      readonly id: number;
      readonly type: 'trace_import';
      readonly envelopes: readonly UsfEnvelope[];
      readonly authenticatedMachineId: string;
      readonly authenticatedMachineName: string;
      readonly scopeRemote: boolean;
    }
  | {
      readonly id: number;
      readonly type: 'shutdown';
    };

export type ServeWriterResponseMessage =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
      readonly statusCode?: number;
    };

const init = workerData as ServeWriterWorkerInit;
const port = parentPort;
if (!port) {
  throw new Error('serve-writer-worker must be spawned via node:worker_threads');
}

const blobsDir = join(init.dataDir, 'blobs');
const lockPath = writerLockPathFor(init.dbPath);
const headsCache = new SessionHeadsLru();

let lastSeenIdentity: { readonly dev: string; readonly ino: string } | null = null;

function readDiskIdentity(path: string): { readonly dev: string; readonly ino: string } | null {
  try {
    const st = exactStatSync(path);
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

/**
 * Open `obelisk.sqlite` strictly inside the `writer.lock.sqlite` lease so idle handles
 * never block Windows atomic `renameSync` or unlink new `-wal`/`-shm` sidecars on POSIX,
 * while invalidating `headsCache` whenever `(dev, ino)` changes after a Desktop rebuild.
 */
function openFreshDbUnderLease(): NodeSqliteDb {
  const currentDisk = existsSync(init.dbPath) ? readDiskIdentity(init.dbPath) : null;
  if (
    lastSeenIdentity !== null
    && (currentDisk === null
      || currentDisk.dev !== lastSeenIdentity.dev
      || currentDisk.ino !== lastSeenIdentity.ino)
  ) {
    headsCache.clear();
  }

  mkdirSync(dirname(init.dbPath), { recursive: true });
  const db = new DatabaseSync(init.dbPath);
  configureConnection(db, { busyTimeoutMs: 250 });
  migrateCoreSchemaColumns(db);
  installSchema(db);
  lastSeenIdentity = readDiskIdentity(init.dbPath);
  return db;
}

function acquireLeaseOrThrow(waitMs = 5000) {
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs,
    retryDelayMs: 25,
  });
  if (!lease) {
    throw Object.assign(
      new Error(`Timed out waiting for Obelisk writer lease (${lockPath})`),
      { statusCode: 503 },
    );
  }
  return lease;
}

function writeServeHeartbeatRow(db: NodeSqliteDb): void {
  db.prepare(
    "INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__serve_heartbeat__', ?, 0)",
  ).run(Date.now());
}

const queue: ServeWriterRequestMessage[] = [];
let draining = false;

function sendOk(id: number, result: unknown): void {
  port!.postMessage({ id, ok: true, result } satisfies ServeWriterResponseMessage);
}

function sendErr(id: number, err: unknown): void {
  const statusCode =
    typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number'
      ? ((err as { statusCode: number }).statusCode)
      : undefined;
  port!.postMessage({
    id,
    ok: false,
    error: err instanceof Error ? err.message : String(err),
    ...(statusCode !== undefined ? { statusCode } : {}),
  } satisfies ServeWriterResponseMessage);
}

function processGroupPushBatch(
  pushMessages: readonly Extract<ServeWriterRequestMessage, { type: 'push' }>[],
): void {
  // 1. Decompress and JSON-parse EVERY queued push OUTSIDE `writer.lock.sqlite`!
  const decodedEntries: {
    readonly msg: Extract<ServeWriterRequestMessage, { type: 'push' }>;
    readonly request: SyncPushRequest;
  }[] = [];

  for (const msg of pushMessages) {
    try {
      const request = decodeSyncPushBody(msg.payloadBuffer, msg.encoding);
      decodedEntries.push({ msg, request });
    } catch (err) {
      sendErr(msg.id, err);
    }
  }
  if (decodedEntries.length === 0) return;

  // 2. Acquire writer lease once and commit all ready pushes in ONE Group Commit transaction!
  let lease;
  try {
    lease = acquireLeaseOrThrow(5000);
  } catch (err) {
    for (const entry of decodedEntries) sendErr(entry.msg.id, err);
    return;
  }

  let responses: { readonly id: number; readonly response: unknown }[] | null = null;
  let commitErr: unknown = null;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const active = db;
    const txDb = nodeSqliteTransactionAdapter(active);
    responses = runRetryableWriteTransaction(
      txDb,
      () => {
        const out = decodedEntries.map(({ msg, request }, batchIdx) => ({
          id: msg.id,
          response: applySyncPushBatchInTransaction(active, request, {
            authenticatedMachineId: msg.authenticatedMachineId,
            authenticatedMachineName: msg.authenticatedMachineName,
            serverMachineId: init.serverMachine.machineId,
            blobsDir,
            headsCache,
            savepointPrefix: `sp_grp_${batchIdx}`,
          }),
        }));
        backfillSessionTitles(active);
        ensureFtsReady(active);
        writeServeHeartbeatRow(active);
        return out;
      },
      { label: 'serve-group-commit' },
      { retryOnBeginBusy: true, budgetMs: 2000, retryDelayMs: 25, maxAttempts: 16 },
    );
  } catch (err) {
    headsCache.clear();
    commitErr = err;
  } finally {
    db?.close();
    lease.release();
  }

  if (commitErr !== null || responses === null) {
    for (const entry of decodedEntries) sendErr(entry.msg.id, commitErr);
    return;
  }
  for (const item of responses) {
    sendOk(item.id, item.response);
  }
}

function processHeartbeat(msg: Extract<ServeWriterRequestMessage, { type: 'heartbeat' }>): void {
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs: 500,
    retryDelayMs: 25,
  });
  if (!lease) {
    sendOk(msg.id, { deferred: true });
    return;
  }
  let hbErr: unknown = null;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const active = db;
    const txDb = nodeSqliteTransactionAdapter(active);
    runRetryableWriteTransaction(
      txDb,
      () => {
        writeServeHeartbeatRow(active);
      },
      { label: 'serve-heartbeat' },
      { retryOnBeginBusy: true, budgetMs: 500 },
    );
  } catch (err) {
    hbErr = err;
  } finally {
    db?.close();
    lease.release();
  }
  if (hbErr !== null) sendErr(msg.id, hbErr);
  else sendOk(msg.id, { ok: true });
}

function processLocalIndex(msg: Extract<ServeWriterRequestMessage, { type: 'local_index' }>): void {
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs: 250,
    retryDelayMs: 25,
  });
  if (!lease) {
    sendOk(msg.id, { deferred: true });
    return;
  }
  let outPayload: unknown = null;
  let idxErr: unknown = null;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const active = db;
    // Yield local provider watching whenever Desktop `Obelisk.app` owns local indexing!
    const appHb = active
      .prepare("SELECT mtime FROM index_state WHERE jsonl_path = '__app_heartbeat__'")
      .get();
    if (appHb && typeof appHb.mtime === 'number' && Date.now() - appHb.mtime < 60_000) {
      outPayload = { deferred: true, reason: 'desktop_app_active' };
    } else {
      const settingsRead = readPersistedProviderSettings(init.settingsPath);
      if (!settingsRead.ok) {
        outPayload = { deferred: false, complete: false };
      } else {
        const mode = msg.sessionStorageMode ?? resolveSessionStorageMode(settingsRead.settings);
        const { registry } = createConfiguredBuiltinProviderRuntime(settingsRead.settings, {
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        });

        const plan = createProviderIndexPlan(active, registry, {
          ...(msg.changedPaths && msg.changedPaths.length > 0
            ? { changedPaths: [...msg.changedPaths] }
            : {}),
          readMode: 'normal',
          sessionStorageMode: mode,
          localMachine: init.serverMachine,
        });

        const txDb = nodeSqliteTransactionAdapter(active);
        const result = indexProviderPlan({
          db: active,
          plan,
          runTransaction: (label, work) =>
            runRetryableWriteTransaction(
              txDb,
              work,
              { label },
              { retryOnBeginBusy: true, budgetMs: 2000 },
            ),
          onPersisted: ({ unit }) => {
            refreshSessionProjectPaths(
              active,
              new Set([unit.sessionId, ...(unit.retractSessionIds ?? [])]),
            );
          },
          onError: () => 'skip',
        });

        runRetryableWriteTransaction(
          txDb,
          () => {
            backfillSessionTitles(active);
            ensureFtsReady(active);
            writeServeHeartbeatRow(active);
            writeProviderIndexMarkers(active, plan, result);
          },
          { label: 'serve-local-finalize' },
          { retryOnBeginBusy: true, budgetMs: 2000 },
        );

        // Local indexing may update server-local self-contained turn manifests.
        for (const item of result.committed) {
          if (item.unit.sessionId) headsCache.delete(item.unit.sessionId);
        }

        outPayload = {
          deferred: false,
          complete: result.complete,
          watchHints: readRecentTranscriptHints(active, undefined, registry),
          inventoryIssues: plan.inventoryIssues,
        };
      }
    }
  } catch (err) {
    idxErr = err;
  } finally {
    db?.close();
    lease.release();
  }
  if (idxErr !== null) sendErr(msg.id, idxErr);
  else sendOk(msg.id, outPayload);
}

function processTraceImport(msg: Extract<ServeWriterRequestMessage, { type: 'trace_import' }>): void {
  // Validate turns outside writer lease first.
  let normalized: UsfEnvelope[];
  try {
    normalized = msg.envelopes.map((env) => {
      const concreteTurns: UsfTurn[] = env.session.turns.map((t, idx) => {
        if ('ref' in t && !('items' in t)) {
          throw Object.assign(
            new Error(`Cannot import delta turn reference "${t.ref}" at turns[${idx}]`),
            { statusCode: 400 },
          );
        }
        const ct = t as UsfTurn;
        const expectedId = computeUsfTurnId(ct, 'local');
        return ct.id === expectedId ? ct : { ...ct, id: expectedId };
      });
      const nextSession = { ...env.session, turns: concreteTurns };
      const problems = validateUsf(nextSession, { profile: 'local', verifyTurnIds: true });
      if (problems.length > 0) {
        throw Object.assign(
          new Error(`Invalid USF v1 session "${nextSession.id}": ${problems[0]}`),
          { statusCode: 400 },
        );
      }
      const machineId = msg.scopeRemote
        ? msg.authenticatedMachineId
        : (env.origin?.machine_id ?? msg.authenticatedMachineId);
      const machineName = msg.scopeRemote
        ? (env.origin?.machine_name ?? msg.authenticatedMachineName)
        : (env.origin?.machine_name ?? msg.authenticatedMachineName);
      return {
        origin: {
          machine_id: machineId,
          ...(machineName ? { machine_name: machineName } : {}),
          ...(env.origin?.source_ref ? { source_ref: env.origin.source_ref } : {}),
        },
        ...(env.workspace ? { workspace: env.workspace } : {}),
        session: nextSession,
      };
    });
  } catch (err) {
    sendErr(msg.id, err);
    return;
  }

  let lease;
  try {
    lease = acquireLeaseOrThrow(5000);
  } catch (err) {
    sendErr(msg.id, err);
    return;
  }

  let importOut: unknown = null;
  let importErr: unknown = null;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const active = db;
    const txDb = nodeSqliteTransactionAdapter(active);
    importOut = runRetryableWriteTransaction(
      txDb,
      () => {
        const importedSessions: string[] = [];
        let turnsWritten = 0;
        let turnsReused = 0;
        for (const env of normalized) {
          const res = persistUsf(active, env, {
            storeTurns: true,
            ...(msg.scopeRemote ? { scopeSessionId: 'remote-machine' as const } : {}),
            blobsDir,
          });
          if (!res.ok) {
            throw new Error(`Missing turn refs: ${res.missingTurnRefs.join(', ')}`);
          }
          importedSessions.push(res.sessionId);
          turnsWritten += res.turnsWritten;
          turnsReused += res.turnsReused;
          headsCache.delete(res.sessionId);
        }
        backfillSessionTitles(active);
        ensureFtsReady(active);
        writeServeHeartbeatRow(active);
        return {
          ok: true as const,
          db: init.dbPath,
          importedSessions,
          turnsWritten,
          turnsReused,
        };
      },
      { label: 'serve-trace-import' },
      { retryOnBeginBusy: true, budgetMs: 2000 },
    );
  } catch (err) {
    importErr = err;
  } finally {
    db?.close();
    lease.release();
  }
  if (importErr !== null) sendErr(msg.id, importErr);
  else sendOk(msg.id, importOut);
}

function drainQueue(): void {
  if (draining) return;
  draining = true;
  try {
    while (queue.length > 0) {
      const head = queue[0]!;
      if (head.type === 'push') {
        const batch: Extract<ServeWriterRequestMessage, { type: 'push' }>[] = [];
        while (queue.length > 0 && queue[0]!.type === 'push') {
          batch.push(queue.shift() as Extract<ServeWriterRequestMessage, { type: 'push' }>);
        }
        processGroupPushBatch(batch);
        continue;
      }

      queue.shift();
      if (head.type === 'heartbeat') {
        processHeartbeat(head);
      } else if (head.type === 'local_index') {
        processLocalIndex(head);
      } else if (head.type === 'trace_import') {
        processTraceImport(head);
      } else if (head.type === 'shutdown') {
        sendOk(head.id, { closed: true });
        port!.close();
        return;
      }
    }
  } finally {
    draining = false;
  }
}

port.on('message', (msg: ServeWriterRequestMessage) => {
  queue.push(msg);
  setImmediate(drainQueue);
});
