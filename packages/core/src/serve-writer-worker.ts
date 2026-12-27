// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Dedicated `node:worker_threads` Writer Worker for `obelisk serve`.
// Keeps synchronous `Atomics.wait` writer-lease acquisition, payload decompression,
// JCS turn validation, and SQLite WAL commits off the HTTP main thread, coalesces
// queued pushes into Group Commits with per-session SAVEPOINTs, and reopens
// `obelisk.sqlite` whenever `(dev, ino)` changes after a Desktop atomic rebuild.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';

import { isPathWithin } from '../../adaptive-watcher/src/index.ts';
import { writeHostedMemoryMarkdown } from './cas-blobs.ts';
import { ATTUNE_MEMORY_COLUMNS, installSchema, openWriterLeaseDb, probeAttuneMemoryLayer } from './db.ts';
import {
  backfillSessionTitles,
  ensureFtsReady,
  refreshSessionProjectPaths,
} from './index-finalize.ts';
import { runIdleMaintenanceSlice } from './index-maintenance.ts';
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
import { createProviderRegistry } from './providers/registry.ts';
import type { RegisteredMachineRole } from './server-auth.ts';
import { migrateCoreSchemaColumns } from './schema-migrations.ts';
import type { NodeSqliteDb } from './sqlite-types.ts';
import {
  applySyncPushBatchInTransaction,
  decodeSyncPushBody,
  preverifySyncPushCasTurns,
  SessionHeadsLru,
  type SyncPushRequest,
  type SyncWireEncoding,
} from './sync-protocol.ts';
import { configureConnection, nodeSqliteTransactionAdapter } from './tx.ts';
import { computeUsfTurnId } from './usf-hash.ts';
import {
  validateUsf,
  validateUsfOriginParent,
  type UsfEnvelope,
  type UsfOriginParent,
  type UsfTurn,
} from './usf-model.ts';
import { runRetryableWriteTransaction } from './write-coordinator.ts';
import { acquireWriterLease, writerLockPathFor } from './writer-lease.ts';

export interface ServeWriterWorkerInit {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly settingsPath?: string;
  readonly homeDir?: string;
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
      readonly type: 'attune_op';
      readonly authenticatedMachineId: string;
      readonly role: RegisteredMachineRole;
      readonly clientCwd?: string;
      readonly clientFiles: Readonly<Record<string, string>>;
      readonly op: 'remember' | 'forget';
      readonly input: unknown;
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

  // 1b. Inflate (<= 64 MiB cap) and JCS-verify all CAS-referenced turns OUTSIDE `writer.lock.sqlite`!
  const preverifiedCasTurns = preverifySyncPushCasTurns(
    decodedEntries.map((entry) => entry.request),
    blobsDir,
  );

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
            preverifiedCasTurns,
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
        const { roots, registry } = createConfiguredBuiltinProviderRuntime(settingsRead.settings, {
          ...(init.homeDir ? { homeDir: init.homeDir } : {}),
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        });

        const isTargetedPaths = Boolean(
          msg.changedPaths
            && msg.changedPaths.length > 0
            && msg.changedPaths.every((p) => isAbsolute(p)),
        );

        let effectiveRegistry = registry;
        if (isTargetedPaths) {
          const changedVariants = msg.changedPaths!.map((p) => {
            const lex = resolve(p);
            let phys = lex;
            try {
              phys = realpathSync(lex);
            } catch {
              // Deleted file keeps lexical path.
            }
            return [lex, phys] as const;
          });
          const overlapsChanged = (candidateBase: string | undefined): boolean => {
            if (!candidateBase) return false;
            const baseLex = resolve(candidateBase);
            let basePhys = baseLex;
            try {
              basePhys = realpathSync(baseLex);
            } catch {
              // Missing directory/file keeps lexical path.
            }
            for (const [cLex, cPhys] of changedVariants) {
              if (
                isPathWithin(baseLex, cLex)
                || isPathWithin(cLex, baseLex)
                || isPathWithin(basePhys, cPhys)
                || isPathWithin(cPhys, basePhys)
              ) {
                return true;
              }
            }
            return false;
          };
          const listProviderPathsStmt = active.prepare(
            'SELECT jsonl_path FROM sessions WHERE source = ? AND jsonl_path IS NOT NULL AND jsonl_path != ?',
          );
          const matchedProviders = registry.list().filter((provider) => {
            const explicitRoot = roots[provider.name];
            const effectiveRoot = explicitRoot ?? provider.descriptor.defaultRoot;
            const targets = effectiveRoot ? provider.watchTargets(effectiveRoot) : [];
            if (
              overlapsChanged(explicitRoot)
              || overlapsChanged(effectiveRoot)
              || targets.some((t) => overlapsChanged(t.path))
            ) {
              return true;
            }
            const rows = listProviderPathsStmt.all(provider.name, '');
            return rows.some(
              (r) => typeof r.jsonl_path === 'string' && overlapsChanged(r.jsonl_path),
            );
          });
          effectiveRegistry = createProviderRegistry(matchedProviders);
        }

        const plan = createProviderIndexPlan(active, effectiveRegistry, {
          ...(msg.changedPaths && msg.changedPaths.length > 0
            ? { changedPaths: [...msg.changedPaths], allowMarkerReplay: false }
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
      let validatedParent: UsfOriginParent | undefined;
      if (env.origin !== undefined) {
        if (!env.origin || typeof env.origin !== 'object' || Array.isArray(env.origin)) {
          throw Object.assign(
            new Error('Invalid USF envelope.origin: must be an object'),
            { statusCode: 400 },
          );
        }
        if (Object.hasOwn(env.origin, 'parent') && env.origin.parent !== undefined) {
          try {
            validatedParent = validateUsfOriginParent(env.origin.parent, 'envelope.origin.parent');
          } catch (err) {
            throw Object.assign(
              err instanceof Error ? err : new Error(String(err)),
              { statusCode: 400 },
            );
          }
        }
      }
      const isRemoteClient = msg.authenticatedMachineId !== init.serverMachine.machineId;
      const machineId =
        msg.scopeRemote || isRemoteClient
          ? msg.authenticatedMachineId
          : (env.origin?.machine_id ?? msg.authenticatedMachineId);
      const machineName =
        msg.scopeRemote || isRemoteClient
          ? (env.origin?.machine_name ?? msg.authenticatedMachineName)
          : (env.origin?.machine_name ?? msg.authenticatedMachineName);
      return {
        origin: {
          machine_id: machineId,
          ...(machineName ? { machine_name: machineName } : {}),
          ...(env.origin?.source_ref ? { source_ref: env.origin.source_ref } : {}),
          ...(validatedParent ? { parent: validatedParent } : {}),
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
        const isRemoteClient = msg.authenticatedMachineId !== init.serverMachine.machineId;
        for (const env of normalized) {
          // Guard against cross-machine session overwrite/wipe on `trace-import`:
          // if `env.session.id` already exists under a different owner (`sessions.machine_id`),
          // scope the imported trajectory under `<authenticatedMachineId>@<session.id>`.
          let forceScopeRemote = msg.scopeRemote;
          let importEnv = env;
          if (!forceScopeRemote) {
            const existingRow = active
              .prepare('SELECT machine_id FROM sessions WHERE id = ?')
              .get(env.session.id);
            if (existingRow !== undefined) {
              const existingOwner =
                typeof existingRow.machine_id === 'string' && existingRow.machine_id
                  ? existingRow.machine_id
                  : init.serverMachine.machineId;
              const incomingOwner = env.origin?.machine_id ?? 'imported';
              if (
                existingOwner !== incomingOwner
                && existingOwner !== msg.authenticatedMachineId
              ) {
                forceScopeRemote = true;
                importEnv = {
                  ...env,
                  origin: {
                    ...env.origin,
                    machine_id: msg.authenticatedMachineId,
                  },
                };
              }
            }
          }

          const res = persistUsf(active, importEnv, {
            storeTurns: true,
            ...(forceScopeRemote ? { scopeSessionId: 'remote-machine' as const } : {}),
            ...(isRemoteClient && !forceScopeRemote
              ? { scopeOriginParent: 'remote-machine' as const }
              : {}),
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

const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const CJK_TEXT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WIN_DRIVE_PREFIX_RE = /^([A-Za-z]:)(\/.*)?$/;

function normalizeAttuneAnchors(anchors: unknown): string | null {
  if (anchors == null) return null;
  let parsed = anchors;
  if (typeof anchors === 'string') {
    const trimmed = anchors.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('remember() anchors must be a JSON array');
    }
  }
  if (!Array.isArray(parsed)) throw new Error('remember() anchors must be an array');
  for (const anchor of parsed) {
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) {
      throw new Error('remember() anchors entries must be objects');
    }
  }
  return parsed.length ? JSON.stringify(parsed) : null;
}

function joinCrossOsUnixKey(baseRaw: string, relSlashes: string): string {
  if (relSlashes.startsWith('/') || WIN_DRIVE_PREFIX_RE.test(relSlashes)) {
    return posix.normalize(relSlashes);
  }
  const baseUnix = baseRaw.replace(/\\/g, '/');
  const winMatch = WIN_DRIVE_PREFIX_RE.exec(baseUnix);
  if (winMatch) {
    const drive = winMatch[1]!;
    const rest = winMatch[2] ?? '/';
    return `${drive}${posix.resolve('/', rest.replace(/^\/+/, ''), relSlashes)}`;
  }
  return posix.resolve(baseUnix, relSlashes);
}

function resolveClientFileContent(
  memoryPath: string,
  basePath: string | null,
  clientCwd: string | undefined,
  clientFiles: Readonly<Record<string, string>>,
): string | null {
  if (Object.hasOwn(clientFiles, memoryPath)) {
    return clientFiles[memoryPath]!;
  }
  const normalizedSlashes = memoryPath.replace(/\\/g, '/');
  if (Object.hasOwn(clientFiles, normalizedSlashes)) {
    return clientFiles[normalizedSlashes]!;
  }
  for (const candidateBase of [basePath, clientCwd]) {
    if (!candidateBase) continue;
    const joined = joinCrossOsUnixKey(candidateBase, normalizedSlashes);
    if (Object.hasOwn(clientFiles, joined)) {
      return clientFiles[joined]!;
    }
    // Case-insensitive drive letter lookup on Windows (`c:/...` vs `C:/...`).
    if (/^[A-Za-z]:\//.test(joined)) {
      const toggled =
        (joined[0] === joined[0]!.toUpperCase()
          ? joined[0]!.toLowerCase()
          : joined[0]!.toUpperCase()) + joined.slice(1);
      if (Object.hasOwn(clientFiles, toggled)) {
        return clientFiles[toggled]!;
      }
    }
  }
  return null;
}

function resolveExistingHostedMemoryFile(
  memoryPath: string,
  dataDir: string,
  authenticatedMachineId: string,
  role: RegisteredMachineRole,
  basePath: string | null,
  clientCwd: string | undefined,
): string | null {
  const candidates: string[] = [];
  if (isAbsolute(memoryPath)) {
    candidates.push(resolve(memoryPath));
  } else if (basePath && isAbsolute(basePath)) {
    candidates.push(resolve(basePath, memoryPath));
  } else if (clientCwd && isAbsolute(clientCwd)) {
    candidates.push(resolve(clientCwd, memoryPath));
  }

  // Over HTTP RPC, referenced server files MUST strictly reside inside `<dataDir>/memories/`
  // (never arbitrary host files outside `<dataDir>/memories/`!).
  const memoriesRoot = resolve(dataDir, 'memories');
  const ownMachineRoot = resolve(memoriesRoot, authenticatedMachineId);
  const allowedRoot = role === 'full' ? memoriesRoot : ownMachineRoot;

  for (const candidate of candidates) {
    const rel = relative(allowedRoot, candidate);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      continue;
    }
    let st;
    try {
      st = statSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      throw new Error(`remember() memory path is not a file: ${candidate}`);
    }
    return candidate;
  }
  return null;
}

function assertAttuneMemoryLayerReady(db: NodeSqliteDb): void {
  const info = db.prepare('PRAGMA table_info(memories)').all();
  const columns = new Set(info.map((r) => String(r.name)));
  const pkColumns = info.filter((r) => Number(r.pk ?? 0) > 0).map((r) => String(r.name));
  const ok =
    ATTUNE_MEMORY_COLUMNS.length > 0
    && ATTUNE_MEMORY_COLUMNS.every((col) => columns.has(col))
    && pkColumns.length === 1
    && pkColumns[0] === 'id';
  if (!ok) {
    throw new Error('Obelisk index predates the memory layer');
  }
}

function processAttuneOp(msg: Extract<ServeWriterRequestMessage, { type: 'attune_op' }>): void {
  let lease;
  try {
    lease = acquireLeaseOrThrow(5000);
  } catch (err) {
    sendErr(msg.id, err);
    return;
  }

  let attuneOut: unknown = null;
  let attuneErr: unknown = null;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const active = db;
    assertAttuneMemoryLayerReady(active);
    const txDb = nodeSqliteTransactionAdapter(active);
    const runMutation = <T>(work: () => T): T =>
      runRetryableWriteTransaction(
        txDb,
        work,
        { label: 'serve-attune' },
        { retryOnBeginBusy: true, budgetMs: 2000, retryDelayMs: 25, maxAttempts: 16 },
      );

    runMutation(() => probeAttuneMemoryLayer(active));

    if (msg.op === 'remember') {
      const rec = (msg.input && typeof msg.input === 'object' ? msg.input : {}) as {
        path?: unknown;
        session_id?: unknown;
        message_start?: unknown;
        message_end?: unknown;
        summary?: unknown;
        project?: unknown;
        anchors?: unknown;
      };
      const memoryPath = typeof rec.path === 'string' ? rec.path.trim() : '';
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
      if (!memoryPath || !summary) {
        throw Object.assign(new Error('remember() requires path and summary'), { statusCode: 400 });
      }
      if (CJK_TEXT_RE.test(summary)) {
        throw Object.assign(
          new Error(
            'remember() summary must be written in English; translate user-language terms before using the memory layer',
          ),
          { statusCode: 400 },
        );
      }
      const normalizedAnchors = normalizeAttuneAnchors(rec.anchors);

      const rawSid = typeof rec.session_id === 'string' && rec.session_id.trim() ? rec.session_id.trim() : null;
      let resolvedSessionRow: { id?: unknown; project?: unknown; project_path?: unknown } | undefined;
      if (rawSid) {
        if (
          msg.authenticatedMachineId !== init.serverMachine.machineId
          && !rawSid.startsWith(`${msg.authenticatedMachineId}@`)
        ) {
          resolvedSessionRow = active
            .prepare('SELECT id, project, project_path FROM sessions WHERE id = ?')
            .get(`${msg.authenticatedMachineId}@${rawSid}`);
        }
        if (!resolvedSessionRow) {
          resolvedSessionRow = active
            .prepare('SELECT id, project, project_path FROM sessions WHERE id = ?')
            .get(rawSid);
        }
      }

      const effectiveSessionId =
        typeof resolvedSessionRow?.id === 'string' ? resolvedSessionRow.id : rawSid;
      const sessionProjectPath =
        typeof resolvedSessionRow?.project_path === 'string' && resolvedSessionRow.project_path
          ? resolvedSessionRow.project_path
          : null;
      const effectiveProject =
        (typeof rec.project === 'string' && rec.project.trim() ? rec.project.trim() : null)
        ?? (typeof resolvedSessionRow?.project === 'string' && resolvedSessionRow.project
          ? resolvedSessionRow.project
          : null);

      const resolveMsgAnchor = (rawUuid: unknown): string | null => {
        if (typeof rawUuid !== 'string' || !rawUuid.trim()) return null;
        const trimmed = rawUuid.trim();
        if (effectiveSessionId && !trimmed.startsWith(`${effectiveSessionId}:`)) {
          const scopedCandidate = `${effectiveSessionId}:${trimmed}`;
          const existsScoped = active
            .prepare('SELECT 1 FROM messages WHERE session_id = ? AND uuid = ?')
            .get(effectiveSessionId, scopedCandidate);
          if (existsScoped) return scopedCandidate;
        }
        return trimmed;
      };
      const messageStart = resolveMsgAnchor(rec.message_start);
      const messageEnd = resolveMsgAnchor(rec.message_end);

      const bundledContent = resolveClientFileContent(
        memoryPath,
        sessionProjectPath,
        msg.clientCwd,
        msg.clientFiles,
      );

      let id = `mem-${randomUUID()}`;
      let storedPath: string;
      if (bundledContent !== null) {
        storedPath = writeHostedMemoryMarkdown({
          dataDir: init.dataDir,
          machineId: msg.authenticatedMachineId,
          projectSlug: effectiveProject,
          memoryId: id,
          content: bundledContent,
        });
      } else {
        const existingHostedFile = resolveExistingHostedMemoryFile(
          memoryPath,
          init.dataDir,
          msg.authenticatedMachineId,
          msg.role,
          sessionProjectPath,
          msg.clientCwd,
        );
        if (!existingHostedFile) {
          throw Object.assign(
            new Error(`remember() memory file does not exist: ${memoryPath}`),
            { statusCode: 400 },
          );
        }
        storedPath = existingHostedFile;
      }

      const created_at = new Date().toISOString();
      runMutation(() => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            active
              .prepare(
                'INSERT INTO memories (id, session_id, project, message_start, message_end, path, anchors, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
              )
              .run(
                id,
                effectiveSessionId,
                effectiveProject,
                messageStart,
                messageEnd,
                storedPath,
                normalizedAnchors,
                summary,
                created_at,
              );
            writeServeHeartbeatRow(active);
            return;
          } catch (err) {
            const errcode = (err as { errcode?: unknown })?.errcode;
            if (attempt < 2 && errcode === SQLITE_CONSTRAINT_PRIMARYKEY) {
              id = `mem-${randomUUID()}`;
              if (bundledContent !== null) {
                storedPath = writeHostedMemoryMarkdown({
                  dataDir: init.dataDir,
                  machineId: msg.authenticatedMachineId,
                  projectSlug: effectiveProject,
                  memoryId: id,
                  content: bundledContent,
                });
              }
              continue;
            }
            throw err;
          }
        }
      });

      attuneOut = {
        id,
        path: storedPath,
        project: effectiveProject,
        anchors: normalizedAnchors,
        created_at,
      };
    } else {
      const rec = (msg.input && typeof msg.input === 'object' ? msg.input : {}) as {
        id?: unknown;
        reason?: unknown;
      };
      const targetId = typeof rec.id === 'string' ? rec.id.trim() : '';
      const deletionReason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
      if (!targetId || !deletionReason) {
        throw Object.assign(new Error('forget() requires id and reason'), { statusCode: 400 });
      }

      attuneOut = runMutation(() => {
        const row = active
          .prepare('SELECT id, path, deleted_at, deleted_reason FROM memories WHERE id = ?')
          .get(targetId);
        if (!row) {
          throw Object.assign(new Error(`forget() memory not found: ${targetId}`), {
            statusCode: 400,
          });
        }
        if (msg.role === 'ingest-only') {
          const ownPrefix = resolve(init.dataDir, 'memories', msg.authenticatedMachineId);
          const rowPath = typeof row.path === 'string' ? resolve(row.path) : '';
          const rel = relative(ownPrefix, rowPath);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
            throw Object.assign(
              new Error(`forget() permission denied for ingest-only device on memory "${targetId}"`),
              { statusCode: 403 },
            );
          }
        }
        if (row.deleted_at) {
          return {
            id: targetId,
            deleted_at: row.deleted_at,
            deleted_reason: row.deleted_reason,
            already_deleted: true,
          };
        }
        const deleted_at = new Date().toISOString();
        active
          .prepare('UPDATE memories SET deleted_at = ?, deleted_reason = ? WHERE id = ?')
          .run(deleted_at, deletionReason, targetId);
        writeServeHeartbeatRow(active);
        return { id: targetId, deleted_at, deleted_reason: deletionReason };
      });
    }
  } catch (err) {
    attuneErr = err;
  } finally {
    db?.close();
    lease.release();
  }
  if (attuneErr !== null) sendErr(msg.id, attuneErr);
  else sendOk(msg.id, attuneOut);
}

function clearServeHeartbeatOnShutdown(): void {
  if (!existsSync(init.dbPath)) return;
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs: 300,
    retryDelayMs: 20,
  });
  if (!lease) return;
  let db: NodeSqliteDb | null = null;
  try {
    db = new DatabaseSync(init.dbPath);
    configureConnection(db, { busyTimeoutMs: 250 });
    const active = db;
    const txDb = nodeSqliteTransactionAdapter(active);
    runRetryableWriteTransaction(
      txDb,
      () => {
        active.prepare("DELETE FROM index_state WHERE jsonl_path = '__serve_heartbeat__'").run();
      },
      { label: 'serve-heartbeat-clear' },
      { retryOnBeginBusy: true, budgetMs: 300 },
    );
  } catch {
    // Best-effort cleanup on shutdown.
  } finally {
    db?.close();
    lease.release();
  }
}

let drainScheduled = false;
let idleMaintTimer: NodeJS.Timeout | null = null;
let portClosed = false;

function clearIdleMaintTimer(): void {
  if (idleMaintTimer !== null) {
    clearTimeout(idleMaintTimer);
    idleMaintTimer = null;
  }
}

function scheduleIdleMaintenance(delayMs = 200): void {
  if (portClosed || draining || queue.length > 0 || idleMaintTimer !== null) return;
  idleMaintTimer = setTimeout(runServeIdleMaintenanceTick, delayMs);
  idleMaintTimer.unref?.();
}

function runServeIdleMaintenanceTick(): void {
  idleMaintTimer = null;
  if (portClosed || draining || queue.length > 0 || !existsSync(init.dbPath)) return;
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs: 100,
    retryDelayMs: 20,
  });
  if (!lease) {
    scheduleIdleMaintenance(500);
    return;
  }
  draining = true;
  let hasMore = false;
  let db: NodeSqliteDb | null = null;
  try {
    db = openFreshDbUnderLease();
    const appHb = db
      .prepare("SELECT mtime FROM index_state WHERE jsonl_path = '__app_heartbeat__'")
      .get();
    const desktopActive =
      Boolean(appHb && typeof appHb.mtime === 'number' && Date.now() - appHb.mtime < 60_000);
    if (!desktopActive) {
      const res = runIdleMaintenanceSlice(db);
      hasMore = res.hasMore;
    }
  } catch {
    // Non-fatal background optimization; next idle pass retries safely.
  } finally {
    db?.close();
    lease.release();
    draining = false;
  }

  if (!portClosed) {
    if (queue.length > 0) {
      scheduleDrain();
    } else if (hasMore) {
      scheduleIdleMaintenance(50);
    }
  }
}

function scheduleDrain(): void {
  clearIdleMaintTimer();
  if (drainScheduled || draining || portClosed || queue.length === 0) return;
  drainScheduled = true;
  setImmediate(drainQueue);
}

function takeMatchingMessages<T extends ServeWriterRequestMessage['type']>(
  type: T,
): Extract<ServeWriterRequestMessage, { type: T }>[] {
  const out: Extract<ServeWriterRequestMessage, { type: T }>[] = [];
  let writeIdx = 0;
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i]!;
    if (item.type === type) {
      out.push(item as Extract<ServeWriterRequestMessage, { type: T }>);
    } else {
      queue[writeIdx++] = item;
    }
  }
  queue.length = writeIdx;
  return out;
}

function takeFirstByPredicate(
  pred: (msg: ServeWriterRequestMessage) => boolean,
): ServeWriterRequestMessage | null {
  const idx = queue.findIndex(pred);
  if (idx < 0) return null;
  const [item] = queue.splice(idx, 1);
  return item ?? null;
}

function drainQueue(): void {
  drainScheduled = false;
  if (draining || portClosed || queue.length === 0) return;
  draining = true;
  try {
    // Priority 0: coalesce all pending remote `/v1/sync/push` requests first so
    // active clients never starve behind background local provider scans.
    const pushBatch = takeMatchingMessages('push');
    if (pushBatch.length > 0) {
      processGroupPushBatch(pushBatch);
      return;
    }

    // Priority 1: foreground RPC mutations (`attune_op`, `trace_import`) and graceful `shutdown`.
    const foreground = takeFirstByPredicate(
      (m) => m.type === 'attune_op' || m.type === 'trace_import' || m.type === 'shutdown',
    );
    if (foreground !== null) {
      if (foreground.type === 'trace_import') {
        processTraceImport(foreground);
      } else if (foreground.type === 'attune_op') {
        processAttuneOp(foreground);
      } else if (foreground.type === 'shutdown') {
        clearIdleMaintTimer();
        clearServeHeartbeatOnShutdown();
        sendOk(foreground.id, { closed: true });
        portClosed = true;
        port!.close();
      }
      return;
    }

    // Priority 2: lightweight server heartbeat ahead of heavy local provider scans.
    const hb = takeFirstByPredicate((m) => m.type === 'heartbeat');
    if (hb !== null && hb.type === 'heartbeat') {
      processHeartbeat(hb);
      return;
    }

    // Priority 3: background server-local `WatchRunner` indexing (`local_index`).
    const next = queue.shift();
    if (next?.type === 'local_index') {
      processLocalIndex(next);
    }
  } finally {
    draining = false;
    // Yield one event-loop turn between batches so newly arrived `push` messages
    // on `port` enter `queue` and preempt any queued background `local_index`!
    if (!portClosed) {
      if (queue.length > 0) {
        scheduleDrain();
      } else {
        scheduleIdleMaintenance(200);
      }
    }
  }
}

scheduleIdleMaintenance(200);

port.on('message', (msg: ServeWriterRequestMessage) => {
  queue.push(msg);
  scheduleDrain();
});
