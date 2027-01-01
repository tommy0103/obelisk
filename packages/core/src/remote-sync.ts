// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Lightweight client sync cursor store (`<dataDir>/sync-state.sqlite` with 24h
// hot tail turn pruning) and Dual-Lane Stateful Sync Engine:
//   - Fast Lane (< 512 KiB): low-latency pre-query flush (1500ms budget) & live watch
//   - Bulk Lane (>= 512 KiB): progressive 4–8 MiB turn-prefix chunking + CAS blob spill
//   - Preserves remote history on local `.jsonl` tombstone cleanup (ADR-0019 §3)

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { isPathWithin } from '../../adaptive-watcher/src/index.ts';

import {
  CAS_COMPRESSED_TURN_SPILL_BYTES,
  CAS_RAW_TURN_SPILL_BYTES,
} from './cas-blobs.ts';
import { loadOrCreateMachineIdentity } from './machine-identity.ts';
import { withTextLimit } from './parsing.ts';
import { resolveObeliskPaths } from './paths.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type {
  Cursor,
  IndexedSession,
  IndexUnit,
  ProviderAdapter,
  TranscriptRecord,
} from './providers/types.ts';
import { ensureRemoteCasBlob, remotePushSync } from './remote-client.ts';
import type { ResolvedRemoteTarget } from './remote-config.ts';
import {
  computeUsfHeadId,
  isRefTurnInput,
  type SyncSessionPatch,
  type SyncTurnInput,
} from './sync-protocol.ts';
import { configureConnection } from './tx.ts';
import { assembleUsf } from './usf.ts';
import {
  canonicalizeUsfJson,
  encodeUsfTurnPayload,
  preferredUsfCodec,
  type UsfCompressionCodec,
} from './usf-codec.ts';
import { computeUsfTurnId } from './usf-hash.ts';
import { collectLiveRunIndexInTurns, isProviderTombstoneUnit } from './usf-incremental.ts';
import type { UsfTurn, UsfTurnInput } from './usf-model.ts';
import { createWatchRunner, type WatchRunner } from './watch-runner.ts';

export const FAST_LANE_MAX_BYTES = 512 * 1024;
export const DEFAULT_FAST_FLUSH_BUDGET_MS = 1500;
export const DEFAULT_BULK_CHUNK_TARGET_BYTES = 4 * 1024 * 1024;
export const HOT_TAIL_RETENTION_MS = 24 * 60 * 60 * 1000;
const SYNC_HEARTBEAT_FRESH_MS = 60_000;
const RECENT_SYNC_DEBOUNCE_MS = 30_000;
const HOT_PREQUERY_PROBE_LIMIT = 8;

const SYNC_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_cursors (
  unit_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL,
  cursor TEXT,
  mtime REAL NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT -1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS synced_sessions (
  session_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  jsonl_path TEXT,
  head_id TEXT,
  turn_ids_json TEXT NOT NULL,
  hot_turns_blob BLOB,
  hot_codec TEXT,
  updated_at INTEGER NOT NULL,
  run_turns_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_cursors_provider ON sync_cursors(provider);
CREATE INDEX IF NOT EXISTS idx_synced_sessions_provider ON synced_sessions(provider);
`;

export interface RemoteSyncStats {
  readonly sessionsSynced: number;
  readonly turnsWritten: number;
  readonly turnsReused: number;
  readonly chunksPushed: number;
  readonly casBlobsUploaded: number;
  readonly deletionsSent: number;
  /** Sessions with history that only the server still has, and turns that wait for a full sync because of it. */
  readonly sessionsWaiting: number;
  readonly budgetReached: boolean;
}

export interface RunRemoteSyncOptions {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly settingsPath?: string;
  readonly homeDir?: string;
  readonly providerRegistry?: ProviderRegistry;
  readonly changedPaths?: readonly string[];
  readonly full?: boolean;
  readonly lane?: 'all' | 'fast-only';
  readonly budgetMs?: number;
  readonly signal?: AbortSignal;
  readonly fastLaneMaxBytes?: number;
  readonly bulkChunkTargetBytes?: number;
  readonly casRawTurnSpillBytes?: number;
  readonly casCompressedTurnSpillBytes?: number;
}

function openSyncStateDb(
  dataDir: string,
  remoteUrl: string,
  machineId: string,
  nowMs = Date.now(),
): DatabaseSync {
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  mkdirSync(dirname(syncDbPath), { recursive: true });
  const db = new DatabaseSync(syncDbPath);
  configureConnection(db, { busyTimeoutMs: 1000 });
  db.exec(SYNC_STATE_SCHEMA);
  const cursorCols = db.prepare('PRAGMA table_info(sync_cursors)').all();
  if (!cursorCols.some((col) => col.name === 'file_size')) {
    db.exec('ALTER TABLE sync_cursors ADD COLUMN file_size INTEGER NOT NULL DEFAULT -1');
  }
  if (!db.prepare('PRAGMA table_info(synced_sessions)').all().some((col) => col.name === 'run_turns_json')) {
    db.exec('ALTER TABLE synced_sessions ADD COLUMN run_turns_json TEXT');
  }

  const prevUrl = db.prepare("SELECT value FROM sync_meta WHERE key = 'remote_url'").get()?.value;
  const prevMachine = db.prepare("SELECT value FROM sync_meta WHERE key = 'machine_id'").get()?.value;
  if (
    (typeof prevUrl === 'string' && prevUrl !== remoteUrl)
    || (typeof prevMachine === 'string' && prevMachine !== machineId)
  ) {
    db.exec("DELETE FROM sync_cursors; DELETE FROM synced_sessions; DELETE FROM sync_meta WHERE key LIKE 'marker:%' OR key LIKE 'waiting:%';");
  }
  db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('remote_url', ?)").run(remoteUrl);
  db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('machine_id', ?)").run(machineId);

  // Prune hot tail turn snapshots older than 24h while keeping head_id + turn_ids_json!
  db.prepare(
    'UPDATE synced_sessions SET hot_turns_blob = NULL, hot_codec = NULL WHERE hot_turns_blob IS NOT NULL AND updated_at < ?',
  ).run(nowMs - HOT_TAIL_RETENTION_MS);

  return db;
}

/** A session that a full sync has to finish has a `waiting:<session id>` key. */
function countWaitingSessions(db: DatabaseSync): number {
  return Number(db.prepare("SELECT COUNT(*) AS c FROM sync_meta WHERE key LIKE 'waiting:%'").get()?.c ?? 0);
}

export function readSyncStateSummary(dataDir = resolveObeliskPaths().dataDir): {
  readonly trackedSessions: number;
  readonly trackedCursors: number;
  readonly waitingSessions: number;
  readonly lastSyncedAt: number | null;
} {
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  try {
    const db = new DatabaseSync(syncDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=250');
      const sCount = Number(db.prepare('SELECT COUNT(*) AS c FROM synced_sessions').get()?.c ?? 0);
      const cCount = Number(db.prepare('SELECT COUNT(*) AS c FROM sync_cursors').get()?.c ?? 0);
      const maxTs = db.prepare('SELECT MAX(updated_at) AS m FROM synced_sessions').get()?.m;
      return {
        trackedSessions: sCount,
        trackedCursors: cCount,
        waitingSessions: countWaitingSessions(db),
        lastSyncedAt: typeof maxTs === 'number' ? maxTs : null,
      };
    } finally {
      db.close();
    }
  } catch {
    return { trackedSessions: 0, trackedCursors: 0, waitingSessions: 0, lastSyncedAt: null };
  }
}

function drainUnitRecordsFull(
  provider: ProviderAdapter,
  unit: IndexUnit,
): { readonly records: TranscriptRecord[]; readonly cursor: Cursor } {
  return withTextLimit(Infinity, () => {
    const gen = provider.parse(unit, null);
    const records: TranscriptRecord[] = [];
    let step: IteratorResult<TranscriptRecord, Cursor> | undefined;
    try {
      step = gen.next();
      while (!step.done) {
        records.push(step.value);
        step = gen.next();
      }
    } finally {
      if (step && !step.done) {
        try {
          gen.return?.(undefined as unknown as Cursor);
        } catch {
          // Preserve primary exception.
        }
      }
    }
    return { records, cursor: step.value };
  });
}

function parseCursorMtime(cursor: Cursor): number {
  if (typeof cursor !== 'string') return 0;
  const first = Number(cursor.split(':')[0]);
  return Number.isFinite(first) ? first : 0;
}

function observedUnitStat(
  unitKey: string,
  cursor: Cursor,
  fallbackFilePath?: string,
): { readonly mtimeMs: number; readonly fileSize: number } {
  for (const candidate of [unitKey, fallbackFilePath]) {
    if (!candidate) continue;
    try {
      const st = statSync(candidate);
      if (!st.isDirectory()) {
        return { mtimeMs: st.mtimeMs, fileSize: st.size };
      }
    } catch {
      // Virtual unit key (e.g. SQLite-backed session) or deleted transcript.
    }
  }
  return { mtimeMs: parseCursorMtime(cursor), fileSize: -1 };
}

function estimateUnitMtimeMs(unit: IndexUnit): number {
  const metaCursor = (unit.meta as { currentCursor?: unknown } | undefined)?.currentCursor;
  if (typeof metaCursor === 'string') {
    const parsed = parseCursorMtime(metaCursor);
    if (parsed > 0) return parsed;
  }
  try {
    return statSync(unit.key).mtimeMs;
  } catch {
    return 0;
  }
}

let cachedHasNativeParcelWatcher: boolean | undefined;
function hasNativeParcelWatcher(): boolean {
  if (cachedHasNativeParcelWatcher !== undefined) return cachedHasNativeParcelWatcher;
  try {
    const req = createRequire(import.meta.url);
    req.resolve('@parcel/watcher');
    cachedHasNativeParcelWatcher = true;
  } catch {
    cachedHasNativeParcelWatcher = false;
  }
  return cachedHasNativeParcelWatcher;
}

function readRecentSyncedWatchHints(dataDir: string, limit = 32): string[] {
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  if (!existsSync(syncDbPath)) return [];
  try {
    const db = new DatabaseSync(syncDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=250');
      const rows = db
        .prepare(
          "SELECT jsonl_path FROM synced_sessions WHERE jsonl_path IS NOT NULL AND jsonl_path != '' ORDER BY updated_at DESC LIMIT ?",
        )
        .all(limit);
      return rows
        .map((r) => (typeof r.jsonl_path === 'string' ? r.jsonl_path : ''))
        .filter((p) => p.length > 0 && existsSync(p));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

interface PreparedTurnWireItem {
  readonly turnId: string;
  readonly wireInput: SyncTurnInput;
  readonly wireJsonBytes: number;
  readonly casUploaded: boolean;
}

async function prepareTurnForWire(params: {
  readonly turn: UsfTurn;
  readonly codec: UsfCompressionCodec;
  readonly target: ResolvedRemoteTarget;
  readonly dataDir: string;
  readonly rawSpillBytes: number;
  readonly compressedSpillBytes: number;
  readonly signal?: AbortSignal;
}): Promise<PreparedTurnWireItem> {
  const jcsText = canonicalizeUsfJson(params.turn);
  const rawBytes = Buffer.byteLength(jcsText, 'utf8');
  let compressed: Buffer | null = null;
  const getCompressed = (): Buffer => {
    if (compressed === null) {
      compressed = encodeUsfTurnPayload(params.turn, params.codec);
    }
    return compressed;
  };

  const needsCas =
    rawBytes > params.rawSpillBytes
    || (rawBytes > Math.floor(params.compressedSpillBytes / 2)
      && getCompressed().byteLength > params.compressedSpillBytes);

  if (needsCas) {
    const comp = getCompressed();
    const sha256 = createHash('sha256').update(comp).digest('hex');
    const up = await ensureRemoteCasBlob({
      target: params.target,
      dataDir: params.dataDir,
      sha256,
      codec: params.codec,
      payload: comp,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const wireInput: SyncTurnInput = {
      cas_ref: {
        turn_id: params.turn.id,
        sha256,
        codec: params.codec,
        bytes: comp.byteLength,
      },
    };
    return {
      turnId: params.turn.id,
      wireInput,
      wireJsonBytes: 180,
      casUploaded: up.uploaded,
    };
  }

  return {
    turnId: params.turn.id,
    wireInput: params.turn,
    wireJsonBytes: rawBytes,
    casUploaded: false,
  };
}

function turnRefForWire(ref: string): PreparedTurnWireItem {
  const wireInput = { ref };
  return { turnId: ref, wireInput, wireJsonBytes: Buffer.byteLength(JSON.stringify(wireInput), 'utf8'), casUploaded: false };
}

function turnInputId(turn: UsfTurnInput): string {
  return isRefTurnInput(turn) ? turn.ref : turn.id;
}

/** For each run of a session, the turn that holds it on the server. */
type TurnsByRun = Readonly<Record<string, string>>;

/** What `TurnsByRun` is once the server has `turns`. Only `previous` says what a turn sent by its ID holds. */
function turnsByRun(turns: readonly UsfTurnInput[], previous: TurnsByRun): TurnsByRun {
  const byRun: Record<string, string> = {};
  const refs = new Set<string>();
  for (const turn of turns) {
    if (isRefTurnInput(turn)) refs.add(turn.ref);
    else for (const id of collectLiveRunIndexInTurns([turn]).runsById.keys()) byRun[id] = turn.id;
  }
  for (const [id, turnId] of Object.entries(previous)) if (refs.has(turnId)) byRun[id] = turnId;
  return byRun;
}

/** `turn` without the runs that `drop` picks from those no call in it places. */
function withoutRuns(turn: UsfTurn, drop: (runId: string) => boolean): UsfTurn {
  const items = turn.items.filter((item) => item.type !== 'run' || !drop(item.id));
  if (items.length === turn.items.length) return turn;
  const rest = { ...turn, items };
  return { ...rest, id: computeUsfTurnId(rest) };
}

/**
 * Add what is left of a session to the turns the server has of it. `lost` names the
 * threads with lost history: the session itself, its subagents, or both. A turn that can
 * hold such history stays as it is on the server, and `incomplete` says that there is
 * something else here. Null when nothing shows where the turns belong, or when a run that
 * the server has would go with its turn.
 */
function joinToServerTurns(
  sessionId: string,
  turns: readonly UsfTurn[],
  serverTurnIds: readonly string[],
  serverTurnsByRun: TurnsByRun,
  lost: ReadonlySet<string>,
): { readonly turns: readonly UsfTurnInput[]; readonly incomplete: boolean } | null {
  const runs = turns.map((turn) => collectLiveRunIndexInTurns([turn]).runsById);
  const positions = new Map(serverTurnIds.map((id, index) => [id, index]));
  /** Which turn of the server holds a run. */
  const homeOf = (runId: string): number | undefined => positions.get(serverTurnsByRun[runId] ?? '');
  const kept = new Set<number>();
  let offset = 0;
  if (lost.has(sessionId)) {
    const first = turns[0];
    if (first === undefined) return null;
    // It also gets the runs that no call places any more: those the lost part started, and
    // those of a turn that was reverted. The server has it with some of them, or with none.
    const homes = new Set(first.items.flatMap((item) => (item.type === 'run' ? [homeOf(item.id)] : [])));
    const firstHome = [...homes].find((home) => (
      home !== undefined && positions.get(withoutRuns(first, (id) => homeOf(id) !== home).id) === home
    )) ?? positions.get(withoutRuns(first, () => true).id);
    // What is lost can only change the first turn, so else the next one says where they belong.
    offset = firstHome ?? (positions.get(turns[1]?.id ?? '') ?? 0) - 1;
    if (offset < 0) return null;
    if (firstHome === undefined) kept.add(0);
  }
  for (const id of lost) {
    const home = id === sessionId ? undefined : homeOf(id);
    // The server never had it, or has it in the lost part.
    if (home === undefined || home < offset) continue;
    if (!runs[home - offset]?.has(id)) return null;
    kept.add(home - offset);
  }
  const stays = (runId: string): boolean => {
    const home = homeOf(runId);
    return home !== undefined && (home < offset || kept.has(home - offset));
  };
  const joined: UsfTurnInput[] = serverTurnIds.slice(0, offset).map((ref) => ({ ref }));
  let incomplete = false;
  for (const [index, turn] of turns.entries()) {
    if (kept.has(index)) {
      if ([...runs[index]!.keys()].some((id) => homeOf(id) !== undefined && !stays(id))) return null;
      const ref = serverTurnIds[offset + index]!;
      joined.push({ ref });
      incomplete ||= ref !== turn.id;
    } else {
      const rest = withoutRuns(turn, stays);
      joined.push(rest);
      incomplete ||= rest !== turn;
    }
  }
  return { turns: joined, incomplete };
}

/** Slice prepared turns along turn boundaries; a single oversized turn gets its own chunk. */
function sliceTurnChunks(
  items: readonly PreparedTurnWireItem[],
  targetBytes: number,
): PreparedTurnWireItem[][] {
  const chunks: PreparedTurnWireItem[][] = [];
  let current: PreparedTurnWireItem[] = [];
  let currentBytes = 0;
  for (const item of items) {
    if (current.length > 0 && currentBytes + item.wireJsonBytes > targetBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.wireJsonBytes;
  }
  if (current.length > 0 || chunks.length === 0) chunks.push(current);
  return chunks;
}

export async function runRemoteSyncOnce(options: RunRemoteSyncOptions): Promise<RemoteSyncStats> {
  const paths = resolveObeliskPaths();
  const dataDir = options.dataDir ?? paths.dataDir;
  const settingsPath = options.settingsPath ?? join(dataDir, 'settings.json');
  const homeDir = options.homeDir ?? homedir();
  const lane = options.lane ?? 'all';
  const full = options.full === true;
  const fastLaneMaxBytes = options.fastLaneMaxBytes ?? FAST_LANE_MAX_BYTES;
  const bulkChunkTargetBytes = options.bulkChunkTargetBytes ?? DEFAULT_BULK_CHUNK_TARGET_BYTES;
  const casRawSpill = options.casRawTurnSpillBytes ?? CAS_RAW_TURN_SPILL_BYTES;
  const casCompSpill = options.casCompressedTurnSpillBytes ?? CAS_COMPRESSED_TURN_SPILL_BYTES;
  const deadline =
    options.budgetMs !== undefined ? Date.now() + Math.max(50, options.budgetMs) : Infinity;

  const identity = loadOrCreateMachineIdentity({ dataDir });
  const codec = preferredUsfCodec();

  let configuredRoots: Record<string, string | undefined> = {};
  let registry = options.providerRegistry;
  if (!registry) {
    const settingsRead = readPersistedProviderSettings(settingsPath);
    const runtime = createConfiguredBuiltinProviderRuntime(
      settingsRead.ok ? settingsRead.settings : {},
      {
        homeDir,
        openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
        openHermesStore: openHermesStoreWithNodeSqlite,
        openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
      },
    );
    configuredRoots = runtime.roots;
    registry = runtime.registry;
  }

  const syncDb = openSyncStateDb(dataDir, options.target.url, identity.machine_id);
  let sessionsSynced = 0;
  let turnsWritten = 0;
  let turnsReused = 0;
  let chunksPushed = 0;
  let casBlobsUploaded = 0;
  let deletionsSent = 0;
  let sessionsWaiting: number;
  let budgetReached = false;

  try {
    const readMetaStmt = syncDb.prepare('SELECT value FROM sync_meta WHERE key = ?');
    const upsertMetaStmt = syncDb.prepare(
      'INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)',
    );
    const deleteMetaStmt = syncDb.prepare('DELETE FROM sync_meta WHERE key = ?');
    const readCursorStmt = syncDb.prepare('SELECT cursor FROM sync_cursors WHERE unit_key = ?');
    const upsertCursorStmt = syncDb.prepare(
      'INSERT OR REPLACE INTO sync_cursors (unit_key, provider, session_id, cursor, mtime, file_size, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const recordUnitCursor = (
      unitKey: string,
      providerName: string,
      sessionId: string,
      cursor: Cursor,
      nowMs: number,
      fallbackFilePath?: string,
    ) => {
      const obs = observedUnitStat(unitKey, cursor, fallbackFilePath);
      upsertCursorStmt.run(
        unitKey,
        providerName,
        sessionId,
        cursor,
        obs.mtimeMs,
        obs.fileSize,
        nowMs,
      );
    };
    const countSessionCursorsStmt = syncDb.prepare(
      'SELECT COUNT(*) AS c FROM sync_cursors WHERE provider = ? AND session_id = ?',
    );
    const deleteCursorStmt = syncDb.prepare('DELETE FROM sync_cursors WHERE unit_key = ?');
    const readSyncedSessionStmt = syncDb.prepare(
      'SELECT head_id, turn_ids_json, run_turns_json FROM synced_sessions WHERE session_id = ?',
    );
    const upsertSyncedSessionStmt = syncDb.prepare(`
      INSERT OR REPLACE INTO synced_sessions (
        session_id, provider, unit_key, jsonl_path, head_id, turn_ids_json, hot_turns_blob, hot_codec, updated_at, run_turns_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const recordRunTurnsStmt = syncDb.prepare('UPDATE synced_sessions SET run_turns_json = ? WHERE session_id = ?');
    // Before a query, the file is compared with the cursor of `unit_key`, so the two move together.
    const moveSourceStmt = syncDb.prepare(
      'UPDATE synced_sessions SET jsonl_path = ?1, unit_key = ?2 WHERE session_id = ?3 AND jsonl_path IS NOT ?1',
    );
    const deleteSyncedSessionStmt = syncDb.prepare('DELETE FROM synced_sessions WHERE session_id = ?');
    // A first backfill writes progress to synced_sessions before any cursor exists.
    // Adapters need the cursor to prove who owns the source, so list only sessions that have one.
    const listProviderSessionsStmt = syncDb.prepare(`
      SELECT session_id, jsonl_path, unit_key FROM synced_sessions
      WHERE provider = ?1 AND session_id IN (SELECT session_id FROM sync_cursors WHERE provider = ?1)
    `);

    const readStoredCursor = (key: string): Cursor => {
      const row = readCursorStmt.get(key);
      return typeof row?.cursor === 'string' ? row.cursor : null;
    };

    interface DiscoveredSessionWork {
      readonly provider: ProviderAdapter;
      readonly sessionId: string;
      readonly units: IndexUnit[];
      newestMtime: number;
    }

    const workBySession = new Map<string, DiscoveredSessionWork>();
    const explicitDeletions = new Set<string>();
    const candidateProviderMarkers = new Map<string, string>();
    const incompleteProviders = new Set<string>();

    const absoluteChangedVariants: Array<readonly [string, string]> | null =
      !full
      && options.changedPaths !== undefined
      && options.changedPaths.length > 0
      && options.changedPaths.every((p) => isAbsolute(p))
        ? options.changedPaths.map((p) => {
            const lex = resolve(p);
            let phys = lex;
            try {
              phys = realpathSync(lex);
            } catch {
              // File may have been unlinked; lexical path remains authoritative.
            }
            return [lex, phys] as const;
          })
        : null;

    const pathVariantsOverlap = (candidateBase: string): boolean => {
      if (!absoluteChangedVariants) return true;
      const baseLex = resolve(candidateBase);
      let basePhys = baseLex;
      try {
        basePhys = realpathSync(baseLex);
      } catch {
        // Directory/file may not exist yet on disk.
      }
      for (const [cLex, cPhys] of absoluteChangedVariants) {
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

    for (const provider of registry.list()) {
      if (provider.retired) continue;
      if (Date.now() >= deadline) {
        budgetReached = true;
        break;
      }
      const indexedSessions: IndexedSession[] = listProviderSessionsStmt
        .all(provider.name)
        .map((r) => ({
          sessionId: String(r.session_id),
          jsonlPath:
            typeof r.jsonl_path === 'string' && r.jsonl_path
              ? r.jsonl_path
              : String(r.unit_key),
        }));

      if (absoluteChangedVariants !== null) {
        const explicitRoot = configuredRoots[provider.name];
        const effectiveRoot = explicitRoot ?? provider.descriptor.defaultRoot;
        const targets = effectiveRoot ? provider.watchTargets(effectiveRoot) : [];
        if (
          targets.length === 0
          && provider.descriptor.requiresExplicitRoot
          && !explicitRoot
          && indexedSessions.length === 0
        ) {
          continue;
        }
        if (targets.length > 0) {
          const touchesTarget = targets.some((t) => pathVariantsOverlap(t.path));
          const touchesIndexed =
            !touchesTarget && indexedSessions.some((s) => pathVariantsOverlap(s.jsonlPath));
          if (!touchesTarget && !touchesIndexed) {
            continue;
          }
        }
      }

      const currentMarker = provider.indexVersionMarker;
      const storedMarker =
        currentMarker !== undefined
          ? (readMetaStmt.get(`marker:${provider.name}`)?.value as string | undefined)
          : undefined;
      const allowProviderMarkerReplay = lane === 'all' && !options.changedPaths;
      const markerChanged = currentMarker !== undefined && storedMarker !== currentMarker;
      const providerMarkerReplay =
        !full && allowProviderMarkerReplay && markerChanged && indexedSessions.length > 0;
      const discoverFull = full || providerMarkerReplay;

      let units: IndexUnit[];
      try {
        units = provider.discover({
          // A replay for a new parser version is not a request to rebuild: adapters give up
          // what only the server still has when this is set.
          force: full,
          readMode: 'normal',
          snapshotRequired: discoverFull,
          lastCursor: discoverFull ? () => null : (key) => readStoredCursor(key),
          previousCursor: (key) => readStoredCursor(key),
          ...(discoverFull || !options.changedPaths
            ? {}
            : { changedPaths: [...options.changedPaths] }),
          indexedSessions: () => indexedSessions,
          joinsLostHistory: true,
        });
      } catch {
        incompleteProviders.add(provider.name);
        continue;
      }

      if ((full || allowProviderMarkerReplay) && currentMarker !== undefined && markerChanged) {
        candidateProviderMarkers.set(provider.name, currentMarker);
      }

      for (const unit of units) {
        if (isProviderTombstoneUnit(unit)) {
          // ADR-0019 §3: local transcript file deletion/expiry cleans up local cursor only
          // and NEVER deletes the session from the remote central store!
          deleteCursorStmt.run(unit.key);
          continue;
        }

        // Non-tombstone explicit provider retractions (e.g. guardian retraction / alias supersede).
        for (const retId of unit.retractSessionIds ?? []) {
          if (retId && retId !== unit.sessionId) {
            explicitDeletions.add(retId);
          }
        }

        if (!unit.sessionId) {
          // Observation-only unit: advance cursor immediately.
          const { cursor } = drainUnitRecordsFull(provider, unit);
          recordUnitCursor(unit.key, provider.name, '', cursor, Date.now());
          continue;
        }

        const unitMtime = estimateUnitMtimeMs(unit);
        const mapKey = `${provider.name}\0${unit.sessionId}`;
        const existing = workBySession.get(mapKey);
        if (existing) {
          existing.units.push(unit);
          if (unitMtime > existing.newestMtime) existing.newestMtime = unitMtime;
        } else {
          workBySession.set(mapKey, {
            provider,
            sessionId: unit.sessionId,
            units: [unit],
            newestMtime: unitMtime,
          });
        }
      }
    }

    // For Claude multi-file sessions (main + subagents + workflows), discover sibling units
    // AT MOST ONCE per sync pass — and ONLY when a discovered Claude session actually has a
    // `<sessionId>/` sibling directory on disk, a subagent/workflow unit, or >1 stored cursor.
    if (!full && Date.now() < deadline) {
      let claudeProvider: ProviderAdapter | undefined;
      for (const work of workBySession.values()) {
        if (work.provider.name !== 'claude') continue;
        const needsSiblingExpansion =
          work.units.some(
            (u) =>
              u.isSubagent === true
              || (u.meta as { kind?: unknown } | undefined)?.kind === 'workflow'
              || (u.meta as { kind?: unknown } | undefined)?.kind === 'orphan-family'
              || (u.key.toLowerCase().endsWith('.jsonl')
                && existsSync(join(dirname(u.key), basename(u.key).slice(0, -'.jsonl'.length)))),
          )
          || Number(countSessionCursorsStmt.get('claude', work.sessionId)?.c ?? 0) > 1;
        if (needsSiblingExpansion) {
          claudeProvider = work.provider;
          break;
        }
      }
      if (claudeProvider) {
        try {
          const allClaudeUnits = claudeProvider.discover({
            force: true,
            readMode: 'normal',
            snapshotRequired: false,
            lastCursor: () => null,
            previousCursor: (k) => readStoredCursor(k),
            indexedSessions: () => [],
          });
          const siblingsBySession = new Map<string, IndexUnit[]>();
          for (const candidate of allClaudeUnits) {
            if (!candidate.sessionId) continue;
            const list = siblingsBySession.get(candidate.sessionId);
            if (list) list.push(candidate);
            else siblingsBySession.set(candidate.sessionId, [candidate]);
          }
          for (const work of workBySession.values()) {
            if (work.provider.name !== 'claude') continue;
            const siblings = siblingsBySession.get(work.sessionId);
            if (!siblings) continue;
            const existingKeys = new Set(work.units.map((u) => u.key));
            for (const candidate of siblings) {
              if (!existingKeys.has(candidate.key)) {
                work.units.push(candidate);
                existingKeys.add(candidate.key);
              }
            }
          }
        } catch {
          // Proceed with discovered units.
        }
      }
    }

    const flushPendingDeletions = async (idsToDelete: ReadonlySet<string>): Promise<void> => {
      if (idsToDelete.size === 0) return;
      const delIds = [...idsToDelete];
      const delRes = await remotePushSync({
        target: options.target,
        dataDir,
        request: { patches: [], deletions: delIds },
        preferredCodec: codec,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      deletionsSent += delRes.deleted.length;
      for (const delId of delIds) {
        deleteSyncedSessionStmt.run(delId);
        deleteMetaStmt.run(`waiting:${delId}`);
      }
    };

    const prepareTurn = async (turn: UsfTurnInput): Promise<PreparedTurnWireItem> => {
      if (isRefTurnInput(turn)) return turnRefForWire(turn.ref);
      const item = await prepareTurnForWire({
        turn,
        codec,
        target: options.target,
        dataDir,
        rawSpillBytes: casRawSpill,
        compressedSpillBytes: casCompSpill,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (item.casUploaded) casBlobsUploaded++;
      return item;
    };

    await flushPendingDeletions(explicitDeletions);
    explicitDeletions.clear();

    // Sort newest mtime first so `fast-only` pre-query flushes sync active live sessions first!
    const workItems = [...workBySession.values()].sort((a, b) => b.newestMtime - a.newestMtime);

    for (const work of workItems) {
      if (Date.now() >= deadline) {
        budgetReached = true;
        break;
      }

      const allRecords: TranscriptRecord[] = [];
      const unitCursors = new Map<string, Cursor>();
      const parsedDeletions = new Set<string>();
      let skipWork = false;
      const lost = new Set(work.units.flatMap((unit) => unit.lostHistoryOf ?? []));
      const primaryUnitKey = work.units[0]!.key;
      const recordWork = (sourceRef: string | undefined, waits: boolean): void => {
        const now = Date.now();
        for (const [uKey, uCur] of unitCursors) {
          recordUnitCursor(uKey, work.provider.name, work.sessionId, uCur, now, sourceRef);
        }
        if (sourceRef !== undefined) moveSourceStmt.run(sourceRef, primaryUnitKey, work.sessionId);
        if (waits) upsertMetaStmt.run(`waiting:${work.sessionId}`, String(now));
        else deleteMetaStmt.run(`waiting:${work.sessionId}`);
      };

      for (const unit of work.units) {
        try {
          const { records, cursor } = drainUnitRecordsFull(work.provider, unit);
          unitCursors.set(unit.key, cursor);
          for (const rec of records) {
            if (rec.kind === 'delete-session') {
              parsedDeletions.add(rec.sessionId);
            } else {
              allRecords.push(rec);
            }
          }
        } catch {
          skipWork = true;
          break;
        }
      }
      if (skipWork) {
        incompleteProviders.add(work.provider.name);
        continue;
      }

      // A replay starts with a deletion, and the server is the last to have what was lost.
      if (lost.size > 0) parsedDeletions.delete(work.sessionId);
      await flushPendingDeletions(parsedDeletions);

      const assembled = assembleUsf(allRecords);
      const hit =
        assembled.sessions.find((s) => s.session.id === work.sessionId)
        ?? assembled.sessions[0];

      if (!hit) {
        recordWork(undefined, lost.size > 0);
        continue;
      }

      const prevRow = readSyncedSessionStmt.get(work.sessionId) as
        | { head_id?: unknown; turn_ids_json?: unknown; run_turns_json?: unknown }
        | undefined;
      const prevHeadId =
        typeof prevRow?.head_id === 'string' && prevRow.head_id ? prevRow.head_id : null;
      const prevTurnIds: string[] =
        prevRow && typeof prevRow.turn_ids_json === 'string'
          ? (JSON.parse(prevRow.turn_ids_json) as string[])
          : [];
      // Null when an older client, which did not record it, synced the session last.
      const prevTurnsByRun =
        typeof prevRow?.run_turns_json === 'string' ? (JSON.parse(prevRow.run_turns_json) as TurnsByRun) : null;

      const sourceRef = hit.source_ref ?? primaryUnitKey;

      const joined = lost.size === 0
        ? { turns: hit.session.turns, incomplete: false }
        : prevTurnsByRun && joinToServerTurns(work.sessionId, hit.session.turns, prevTurnIds, prevTurnsByRun, lost);
      if (joined === null) {
        recordWork(sourceRef, true);
        continue;
      }
      const turns: readonly UsfTurnInput[] = joined.turns;
      const nextTurnIds = turns.map(turnInputId);
      const nextHeadId = computeUsfHeadId(nextTurnIds);
      const runTurnsJson = JSON.stringify(turnsByRun(turns, prevTurnsByRun ?? {}));

      if (!full && prevRow !== undefined && prevHeadId === nextHeadId) {
        if (runTurnsJson !== prevRow.run_turns_json) recordRunTurnsStmt.run(runTurnsJson, work.sessionId);
        recordWork(sourceRef, joined.incomplete);
        continue;
      }

      let replaceFrom = 0;
      if (!full) {
        const minLen = Math.min(prevTurnIds.length, nextTurnIds.length);
        while (replaceFrom < minLen && prevTurnIds[replaceFrom] === nextTurnIds[replaceFrom]) {
          replaceFrom++;
        }
      }

      // Estimate delta size before CAS upload to decide Fast Lane vs Bulk Lane during `fast-only` pre-query flush.
      const deltaTurns = turns.slice(replaceFrom);
      let estimatedDeltaBytes = 0;
      for (const dt of deltaTurns) {
        estimatedDeltaBytes += Buffer.byteLength(JSON.stringify(dt), 'utf8');
      }

      if (lane === 'fast-only' && estimatedDeltaBytes >= fastLaneMaxBytes) {
        // Leave cursor untouched so background Bulk Lane syncs this large session without blocking live queries!
        continue;
      }

      const preparedDelta: PreparedTurnWireItem[] = [];
      for (const dt of deltaTurns) preparedDelta.push(await prepareTurn(dt));

      const baseMeta = {
        session_id: hit.session.id,
        origin: {
          machine_name: identity.machine_name,
          ...(sourceRef ? { source_ref: sourceRef } : {}),
        },
        ...(hit.workspace ? { workspace: hit.workspace } : {}),
        harness: hit.session.harness,
        ...(hit.session.title ? { title: hit.session.title } : {}),
        ...(hit.session.started_by ? { started_by: hit.session.started_by } : {}),
      };

      const effectiveChunkTarget =
        estimatedDeltaBytes < fastLaneMaxBytes ? fastLaneMaxBytes : bulkChunkTargetBytes;
      let chunks = sliceTurnChunks(preparedDelta, effectiveChunkTarget);
      // The first chunk drops the turns after it from the server, so a later one cannot name them.
      if (chunks.slice(1).some((chunk) => chunk.some((item) => isRefTurnInput(item.wireInput)))) {
        recordWork(sourceRef, true);
        continue;
      }

      let activeHead: string | null = full ? null : prevHeadId;
      let activePrefixLen = full ? 0 : replaceFrom;
      let selfHealed = false;
      let sessionFailed = false;
      let serverLostTurn = false;
      let sendEnvelope = full;

      for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
        const chunk = chunks[chunkIdx]!;
        const patch: SyncSessionPatch = sendEnvelope
          ? {
              ...baseMeta,
              mode: 'envelope',
              turns: chunk.map((c) => c.wireInput),
            }
          : {
              ...baseMeta,
              mode: 'patch',
              previous_head: activeHead,
              replace_from: activePrefixLen,
              turns: chunk.map((c) => c.wireInput),
            };

        const pushRes = await remotePushSync({
          target: options.target,
          dataDir,
          request: { patches: [patch] },
          preferredCodec: codec,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        chunksPushed++;

        const single = pushRes.results[0];
        if (!single) {
          sessionFailed = true;
          break;
        }

        if (single.ok) {
          turnsWritten += single.turns_written;
          turnsReused += single.turns_reused;
          activePrefixLen += chunk.length;
          activeHead = single.head_id;
          sendEnvelope = false;

          // Checkpoint progressive prefix immediately so interrupted Bulk Lane backfills resume cleanly!
          const prefixTurnIds = nextTurnIds.slice(0, activePrefixLen);
          upsertSyncedSessionStmt.run(
            work.sessionId,
            work.provider.name,
            primaryUnitKey,
            sourceRef,
            activeHead,
            JSON.stringify(prefixTurnIds),
            null,
            null,
            Date.now(),
            runTurnsJson,
          );
          continue;
        }

        // Self-healing on `previous_head_not_found` or `missing_turn_refs`: restart with an envelope.
        // It truncates the stored session to its own turns, so turns known to the server can only
        // be sent as refs inside that first chunk; later chunks carry full turns.
        if (
          (single.code === 'previous_head_not_found' || single.code === 'missing_turn_refs')
          && !selfHealed
        ) {
          selfHealed = true;
          const serverKnown = new Set(single.known_turn_ids ?? []);
          const healTurns: PreparedTurnWireItem[] = [];
          let healBytes = 0;
          for (const turn of turns) {
            let item = turnRefForWire(turnInputId(turn));
            if (!serverKnown.has(item.turnId) || healBytes + item.wireJsonBytes > bulkChunkTargetBytes) {
              if (isRefTurnInput(turn)) {
                serverLostTurn = true;
                break;
              }
              item = await prepareTurn(turn);
            }
            healBytes += item.wireJsonBytes;
            healTurns.push(item);
          }
          if (serverLostTurn) break;
          chunks = sliceTurnChunks(healTurns, bulkChunkTargetBytes);
          chunkIdx = -1;
          activePrefixLen = 0;
          sendEnvelope = true;
          continue;
        }

        sessionFailed = true;
        break;
      }

      if (serverLostTurn) {
        recordWork(sourceRef, true);
      } else if (!sessionFailed) {
        sessionsSynced++;
        recordWork(sourceRef, joined.incomplete);
      } else {
        incompleteProviders.add(work.provider.name);
      }
    }

    if (!budgetReached) {
      for (const [providerName, markerVal] of candidateProviderMarkers) {
        if (!incompleteProviders.has(providerName)) {
          upsertMetaStmt.run(`marker:${providerName}`, markerVal);
        }
      }
      if (!options.changedPaths) {
        upsertMetaStmt.run('__last_sync__', String(Date.now()));
      }
    }
    if (full && !budgetReached && incompleteProviders.size === 0) {
      // What this machine no longer has at all cannot wait either.
      syncDb.exec("DELETE FROM sync_meta WHERE key LIKE 'waiting:%'");
    }
    sessionsWaiting = countWaitingSessions(syncDb);
  } finally {
    syncDb.close();
  }

  return {
    sessionsSynced,
    turnsWritten,
    turnsReused,
    chunksPushed,
    casBlobsUploaded,
    deletionsSent,
    sessionsWaiting,
    budgetReached,
  };
}

type PreQuerySyncDecision =
  | { readonly mode: 'skip' }
  | { readonly mode: 'hot-paths'; readonly changedPaths: readonly string[] }
  | { readonly mode: 'cold' };

function inspectPreQuerySyncState(
  dataDir: string,
  remoteUrl: string,
  nowMs = Date.now(),
  { autostart = false }: { readonly autostart?: boolean } = {},
): PreQuerySyncDecision {
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  if (!existsSync(syncDbPath)) return { mode: 'cold' };
  try {
    const db = new DatabaseSync(syncDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=500');
      const storedUrl = db
        .prepare("SELECT value FROM sync_meta WHERE key = 'remote_url'")
        .get()?.value;
      if (storedUrl !== remoteUrl) return { mode: 'cold' };

      const hbRaw = Number(
        db.prepare("SELECT value FROM sync_meta WHERE key = '__sync_heartbeat__'").get()?.value ?? 0,
      );
      const lastRaw = Number(
        db.prepare("SELECT value FROM sync_meta WHERE key = '__last_sync__'").get()?.value ?? 0,
      );
      const daemonFresh =
        Number.isFinite(hbRaw) && hbRaw > 0 && nowMs - hbRaw < SYNC_HEARTBEAT_FRESH_MS;
      const recentSync =
        Number.isFinite(lastRaw) && lastRaw > 0 && nowMs - lastRaw < RECENT_SYNC_DEBOUNCE_MS;

      const hasFileSizeCol = db
        .prepare('PRAGMA table_info(sync_cursors)')
        .all()
        .some((col) => col.name === 'file_size');

      const rows = db
        .prepare(
          `SELECT s.jsonl_path AS path, c.mtime AS mtime, ${hasFileSizeCol ? 'c.file_size' : '-1'} AS file_size
           FROM synced_sessions s
           LEFT JOIN sync_cursors c ON c.unit_key = s.unit_key
           WHERE s.jsonl_path IS NOT NULL AND s.jsonl_path != ''
           ORDER BY s.updated_at DESC
           LIMIT ?`,
        )
        .all(HOT_PREQUERY_PROBE_LIMIT);

      if (!daemonFresh && !recentSync) {
        const hasSyncedSessions =
          rows.length > 0 || Boolean(db.prepare('SELECT 1 FROM synced_sessions LIMIT 1').get());
        if (!autostart || !hasSyncedSessions) {
          return { mode: 'cold' };
        }
      }

      const changedPaths: string[] = [];
      const seenPaths = new Set<string>();
      for (const row of rows) {
        const filePath = typeof row.path === 'string' ? row.path : '';
        if (!filePath || seenPaths.has(filePath)) continue;
        seenPaths.add(filePath);
        let st;
        try {
          st = statSync(filePath);
        } catch {
          continue;
        }
        if (st.isDirectory()) continue;
        const prevMtime = typeof row.mtime === 'number' ? row.mtime : 0;
        const prevSize = typeof row.file_size === 'number' ? row.file_size : -1;
        if (prevSize >= 0 && st.size - prevSize >= FAST_LANE_MAX_BYTES) {
          // Defer >= 512 KiB deltas to the background Bulk Lane instead of re-parsing multi-MB transcripts per query.
          continue;
        }
        const changed =
          prevSize >= 0
            ? st.size !== prevSize || Math.abs(st.mtimeMs - prevMtime) > 0.001
            : prevMtime <= 0 || Math.abs(st.mtimeMs - prevMtime) >= 1;
        if (changed) {
          changedPaths.push(filePath);
        }
      }

      return changedPaths.length > 0 ? { mode: 'hot-paths', changedPaths } : { mode: 'skip' };
    } finally {
      db.close();
    }
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    if (/database is locked|SQLITE_BUSY/i.test(msg)) {
      // Background sync daemon is actively committing to sync-state.sqlite; skip redundant cold scan.
      return { mode: 'skip' };
    }
    return { mode: 'cold' };
  }
}

function writeSyncDaemonHeartbeat(dataDir: string, remoteUrl: string): void {
  const identity = loadOrCreateMachineIdentity({ dataDir });
  const db = openSyncStateDb(dataDir, remoteUrl, identity.machine_id);
  try {
    db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('__sync_heartbeat__', ?)").run(
      String(Date.now()),
    );
  } finally {
    db.close();
  }
}

function clearSyncDaemonHeartbeat(dataDir: string): void {
  const syncDbPath = join(dataDir, 'sync-state.sqlite');
  if (!existsSync(syncDbPath)) return;
  try {
    const db = new DatabaseSync(syncDbPath);
    try {
      configureConnection(db, { busyTimeoutMs: 250 });
      db.prepare("DELETE FROM sync_meta WHERE key = '__sync_heartbeat__'").run();
    } finally {
      db.close();
    }
  } catch {
    // Best effort on shutdown.
  }
}

export async function flushFastLaneBeforeQuery(options: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly settingsPath?: string;
  readonly homeDir?: string;
  readonly providerRegistry?: ProviderRegistry;
  readonly budgetMs?: number;
}): Promise<void> {
  const budgetMs = Math.max(100, options.budgetMs ?? DEFAULT_FAST_FLUSH_BUDGET_MS);
  const dataDir = options.dataDir ?? resolveObeliskPaths().dataDir;
  const decision = inspectPreQuerySyncState(dataDir, options.target.url, Date.now(), {
    autostart: options.target.autostart,
  });
  if (decision.mode === 'skip') {
    return;
  }
  try {
    await runRemoteSyncOnce({
      target: options.target,
      dataDir,
      ...(options.settingsPath ? { settingsPath: options.settingsPath } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      ...(options.providerRegistry ? { providerRegistry: options.providerRegistry } : {}),
      ...(decision.mode === 'hot-paths' ? { changedPaths: decision.changedPaths } : {}),
      lane: 'fast-only',
      budgetMs,
      signal: AbortSignal.timeout(budgetMs),
    });
  } catch {
    // Do not mask the primary remote RPC response/error: if the remote server is
    // unreachable or credentials were revoked, the immediately following RPC call
    // surfaces the authoritative Tier 1 error cleanly.
  }
}

export function createRemoteSyncWatchRunner({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  settingsPath = join(dataDir, 'settings.json'),
  homeDir = homedir(),
  providerRegistry,
  reconcileMs,
  onError,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly settingsPath?: string;
  readonly homeDir?: string;
  readonly providerRegistry?: ProviderRegistry;
  readonly reconcileMs?: number;
  readonly onError?: (err: unknown) => void;
}): WatchRunner {
  const settingsRead = readPersistedProviderSettings(settingsPath);
  const runtime = providerRegistry
    ? { roots: {} as Record<string, string | undefined>, registry: providerRegistry }
    : createConfiguredBuiltinProviderRuntime(
        settingsRead.ok ? settingsRead.settings : {},
        {
          homeDir,
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        },
      );
  const { roots, registry } = runtime;
  const watchTargets = registry
    .list()
    .filter((provider) => !provider.retired)
    .flatMap((provider) => {
      const root = roots[provider.name] ?? provider.descriptor.defaultRoot;
      return root ? provider.watchTargets(root) : [];
    });

  const effectiveReconcileMs =
    reconcileMs ?? (hasNativeParcelWatcher() ? undefined : 5_000);

  const runner = createWatchRunner({
    watchTargets,
    ...(effectiveReconcileMs !== undefined ? { reconcileMs: effectiveReconcileMs } : {}),
    writeHeartbeat: () => writeSyncDaemonHeartbeat(dataDir, target.url),
    runBatch: async ({ changedPaths }) => {
      try {
        await runRemoteSyncOnce({
          target,
          dataDir,
          settingsPath,
          homeDir,
          providerRegistry: registry,
          ...(changedPaths ? { changedPaths } : {}),
        });
        return {
          complete: true,
          watchHints: readRecentSyncedWatchHints(dataDir),
        };
      } catch (err) {
        onError?.(err);
        return { deferred: true };
      }
    },
  });

  const origStop = runner.stop.bind(runner);
  return {
    ...runner,
    async stop() {
      try {
        await origStop();
      } finally {
        clearSyncDaemonHeartbeat(dataDir);
      }
    },
  };
}
