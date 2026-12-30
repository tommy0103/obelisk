// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Lightweight client sync cursor store (`<dataDir>/sync-state.sqlite` with 24h
// hot tail turn pruning) and Dual-Lane Stateful Sync Engine:
//   - Fast Lane (< 512 KiB): low-latency pre-query flush (1500ms budget) & live watch
//   - Bulk Lane (>= 512 KiB): progressive 4–8 MiB turn-prefix chunking + CAS blob spill
//   - Preserves remote history on local `.jsonl` tombstone cleanup (ADR-0019 §3)

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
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
  SessionRecord,
  TranscriptRecord,
} from './providers/types.ts';
import { ensureRemoteCasBlob, remotePushSync } from './remote-client.ts';
import type { ResolvedRemoteTarget } from './remote-config.ts';
import {
  computeUsfHeadId,
  type SyncSessionPatch,
  type SyncTurnInput,
} from './sync-protocol.ts';
import { configureConnection } from './tx.ts';
import { assembleUsf, type UsfMainTailCheckpoint } from './usf.ts';
import {
  canonicalizeUsfJson,
  computeUsfTurnId,
  compressUsfBytes,
  decompressUsfBytes,
  encodeUsfTurnPayload,
  preferredUsfCodec,
  type UsfCompressionCodec,
} from './usf-codec.ts';
import {
  foldMainTranscriptTailDelta,
  isProviderTombstoneUnit,
} from './usf-incremental.ts';
import type { UsfTurn, UsfWorkspace } from './usf-model.ts';
import { createWatchRunner, type WatchRunner } from './watch-runner.ts';

export const FAST_LANE_MAX_BYTES = 512 * 1024;
export const DEFAULT_FAST_FLUSH_BUDGET_MS = 1500;
export const DEFAULT_BULK_CHUNK_TARGET_BYTES = 4 * 1024 * 1024;
export const HOT_TAIL_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_HOT_TAIL_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const FILE_ANCHOR_WINDOW_BYTES = 4096;
const FILE_ANCHOR_HASH_CHUNK_BYTES = 64 * 1024;
const MAX_CLOSED_UUID_HASHES = 50_000;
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
  index_version TEXT,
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
  meta_json TEXT,
  updated_at INTEGER NOT NULL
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
  if (!cursorCols.some((col) => col.name === 'index_version')) {
    db.exec('ALTER TABLE sync_cursors ADD COLUMN index_version TEXT');
    const markerRows = db
      .prepare("SELECT key, value FROM sync_meta WHERE key LIKE 'marker:%'")
      .all();
    const backfillStmt = db.prepare(
      'UPDATE sync_cursors SET index_version = ? WHERE provider = ? AND index_version IS NULL',
    );
    for (const row of markerRows) {
      const key = typeof row.key === 'string' ? row.key : '';
      const val = typeof row.value === 'string' ? row.value : '';
      if (key.startsWith('marker:') && val) {
        backfillStmt.run(val, key.slice('marker:'.length));
      }
    }
  }
  const sessionCols = db.prepare('PRAGMA table_info(synced_sessions)').all();
  if (!sessionCols.some((col) => col.name === 'meta_json')) {
    db.exec('ALTER TABLE synced_sessions ADD COLUMN meta_json TEXT');
  }

  const prevUrl = db.prepare("SELECT value FROM sync_meta WHERE key = 'remote_url'").get()?.value;
  const prevMachine = db.prepare("SELECT value FROM sync_meta WHERE key = 'machine_id'").get()?.value;
  if (
    (typeof prevUrl === 'string' && prevUrl !== remoteUrl)
    || (typeof prevMachine === 'string' && prevMachine !== machineId)
  ) {
    db.exec("DELETE FROM sync_cursors; DELETE FROM synced_sessions; DELETE FROM sync_meta WHERE key LIKE 'marker:%';");
  }
  db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('remote_url', ?)").run(remoteUrl);
  db.prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES ('machine_id', ?)").run(machineId);

  // Prune hot tail turn snapshots older than 24h while keeping head_id + turn_ids_json!
  db.prepare(
    'UPDATE synced_sessions SET hot_turns_blob = NULL, hot_codec = NULL WHERE hot_turns_blob IS NOT NULL AND updated_at < ?',
  ).run(nowMs - HOT_TAIL_RETENTION_MS);

  return db;
}

export function readSyncStateSummary(dataDir = resolveObeliskPaths().dataDir): {
  readonly trackedSessions: number;
  readonly trackedCursors: number;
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
        lastSyncedAt: typeof maxTs === 'number' ? maxTs : null,
      };
    } finally {
      db.close();
    }
  } catch {
    return { trackedSessions: 0, trackedCursors: 0, lastSyncedAt: null };
  }
}

function drainUnitRecords(
  provider: ProviderAdapter,
  unit: IndexUnit,
  cursor: Cursor = null,
): { readonly records: TranscriptRecord[]; readonly cursor: Cursor } {
  return withTextLimit(Infinity, () => {
    const gen = provider.parse(unit, cursor);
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

interface RemoteHotTailMeta {
  readonly workspace?: UsfWorkspace;
  readonly harness: { readonly name: string; readonly version?: string };
  readonly title?: string;
  readonly started_by?: 'agent';
}

interface RemoteHotTailFileAnchor {
  readonly fileSize: number;
  readonly headBytes: number;
  readonly headSha256: string;
  readonly tailOffset: number;
  readonly tailBytes: number;
  readonly tailSha256: string;
  /** Full `[0, fileSize)` SHA-256 for non-Codex plain files whose adapter does not verify prefix hashes. */
  readonly prefixSha256?: string;
}

interface RemoteHotTailSnapshot {
  readonly v: 1;
  readonly unitKey: string;
  readonly headId: string;
  readonly cursor: string;
  readonly tailTurn: UsfTurn;
  readonly checkpoint: UsfMainTailCheckpoint;
  readonly meta: RemoteHotTailMeta;
  readonly fileAnchor?: RemoteHotTailFileAnchor;
  /** Compact 16-hex SHA-256 prefixes of message UUIDs in closed turns `0..tailIdx-1`. */
  readonly closedMsgHashes?: readonly string[];
}

function hashUuidShort(uuid: string): string {
  return createHash('sha256').update(uuid).digest('hex').slice(0, 16);
}

function collectClosedMsgHashes(
  records: readonly TranscriptRecord[],
  tailKnownUuids: ReadonlySet<string>,
): readonly string[] | undefined {
  const hashes = new Set<string>();
  for (const rec of records) {
    if (rec.kind !== 'message') continue;
    if (tailKnownUuids.has(rec.uuid)) continue;
    hashes.add(hashUuidShort(rec.uuid));
    if (hashes.size > MAX_CLOSED_UUID_HASHES) return undefined;
  }
  return [...hashes];
}

function readPrefixSha256(fd: number, length: number): string | null {
  const hash = createHash('sha256');
  if (length <= 0) return hash.digest('hex');
  const buf = Buffer.allocUnsafe(Math.min(length, FILE_ANCHOR_HASH_CHUNK_BYTES));
  let offset = 0;
  while (offset < length) {
    const toRead = Math.min(buf.length, length - offset);
    const n = readSync(fd, buf, 0, toRead, offset);
    if (n <= 0) return null;
    hash.update(n === buf.length ? buf : buf.subarray(0, n));
    offset += n;
  }
  return hash.digest('hex');
}

function readSliceSha256(fd: number, offset: number, length: number): string | null {
  if (length <= 0) return createHash('sha256').digest('hex');
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) return null;
    total += n;
  }
  return createHash('sha256').update(buf).digest('hex');
}

function computeFileAnchor(
  filePath: string,
  options: { readonly fullPrefixHash?: boolean } = {},
): RemoteHotTailFileAnchor | null {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const fileSize = st.size;
    const headBytes = Math.min(fileSize, FILE_ANCHOR_WINDOW_BYTES);
    const tailOffset = Math.max(0, fileSize - FILE_ANCHOR_WINDOW_BYTES);
    const tailBytes = fileSize - tailOffset;
    fd = openSync(filePath, 'r');
    const headSha256 = readSliceSha256(fd, 0, headBytes);
    const tailSha256 =
      tailOffset === 0 && tailBytes === headBytes
        ? headSha256
        : readSliceSha256(fd, tailOffset, tailBytes);
    if (headSha256 === null || tailSha256 === null) return null;
    let prefixSha256: string | undefined;
    if (options.fullPrefixHash) {
      const fullSha =
        fileSize <= FILE_ANCHOR_WINDOW_BYTES
          ? headSha256
          : readPrefixSha256(fd, fileSize);
      if (fullSha === null) return null;
      prefixSha256 = fullSha;
    }
    return {
      fileSize,
      headBytes,
      headSha256,
      tailOffset,
      tailBytes,
      tailSha256,
      ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function verifyFileAppendAnchor(
  filePath: string,
  anchor: RemoteHotTailFileAnchor,
  options: { readonly allowEqualSize?: boolean; readonly requireFullPrefixHash?: boolean } = {},
): boolean {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (options.allowEqualSize) {
      if (st.size !== anchor.fileSize) return false;
    } else if (st.size <= anchor.fileSize) {
      // Must strictly grow; equal-size or shrunk files may be in-place rewrites.
      return false;
    }
    if (options.requireFullPrefixHash && typeof anchor.prefixSha256 !== 'string') {
      return false;
    }
    fd = openSync(filePath, 'r');
    const headSha = readSliceSha256(fd, 0, anchor.headBytes);
    if (headSha !== anchor.headSha256) return false;
    if (anchor.tailOffset !== 0 || anchor.tailBytes !== anchor.headBytes) {
      const tailSha = readSliceSha256(fd, anchor.tailOffset, anchor.tailBytes);
      if (tailSha !== anchor.tailSha256) return false;
    }
    if (typeof anchor.prefixSha256 === 'string' && anchor.fileSize > FILE_ANCHOR_WINDOW_BYTES) {
      const prefixSha = readPrefixSha256(fd, anchor.fileSize);
      if (prefixSha !== anchor.prefixSha256) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function serializePublishedMeta(meta: RemoteHotTailMeta, sourceRef: string): string {
  return JSON.stringify({
    source_ref: sourceRef,
    workspace: meta.workspace ?? null,
    harness: meta.harness,
    title: meta.title ?? null,
    started_by: meta.started_by ?? null,
  });
}

function parsePublishedMeta(
  metaJson: string | null,
): { readonly sourceRef: string; readonly meta: RemoteHotTailMeta } | null {
  if (!metaJson) return null;
  try {
    const parsed = JSON.parse(metaJson) as {
      source_ref?: unknown;
      workspace?: unknown;
      harness?: unknown;
      title?: unknown;
      started_by?: unknown;
    } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const harness = parsed.harness as { name?: unknown; version?: unknown } | null | undefined;
    if (!harness || typeof harness !== 'object' || typeof harness.name !== 'string') return null;
    const workspace =
      parsed.workspace && typeof parsed.workspace === 'object'
        ? (parsed.workspace as UsfWorkspace)
        : undefined;
    const meta: RemoteHotTailMeta = {
      ...(workspace ? { workspace } : {}),
      harness: {
        name: harness.name,
        ...(typeof harness.version === 'string' && harness.version ? { version: harness.version } : {}),
      },
      ...(typeof parsed.title === 'string' && parsed.title ? { title: parsed.title } : {}),
      ...(parsed.started_by === 'agent' ? { started_by: 'agent' as const } : {}),
    };
    return {
      sourceRef: typeof parsed.source_ref === 'string' ? parsed.source_ref : '',
      meta,
    };
  } catch {
    return null;
  }
}

function encodeHotTailSnapshot(
  snapshot: RemoteHotTailSnapshot | null,
  codec: UsfCompressionCodec,
): { readonly blob: Buffer; readonly codec: UsfCompressionCodec } | null {
  if (!snapshot) return null;
  try {
    const raw = Buffer.from(JSON.stringify(snapshot), 'utf8');
    if (raw.byteLength > MAX_HOT_TAIL_DECOMPRESSED_BYTES) return null;
    const blob = compressUsfBytes(raw, codec);
    if (blob.byteLength > CAS_COMPRESSED_TURN_SPILL_BYTES) return null;
    return { blob, codec };
  } catch {
    return null;
  }
}

function decodeHotTailSnapshot(
  blob: unknown,
  codec: unknown,
  expectedTailTurnId: string | undefined,
): RemoteHotTailSnapshot | null {
  if (!(blob instanceof Uint8Array) || blob.byteLength === 0) return null;
  if (codec !== 'deflate' && codec !== 'zstd') return null;
  try {
    const raw = decompressUsfBytes(blob, codec, MAX_HOT_TAIL_DECOMPRESSED_BYTES);
    const parsed = JSON.parse(raw.toString('utf8')) as Partial<RemoteHotTailSnapshot> | null;
    if (
      !parsed
      || parsed.v !== 1
      || typeof parsed.unitKey !== 'string'
      || typeof parsed.headId !== 'string'
      || typeof parsed.cursor !== 'string'
      || parsed.cursor.length === 0
      || !parsed.tailTurn
      || typeof parsed.tailTurn !== 'object'
      || typeof parsed.tailTurn.id !== 'string'
      || (expectedTailTurnId !== undefined && parsed.tailTurn.id !== expectedTailTurnId)
      || !Array.isArray(parsed.tailTurn.items)
      || parsed.tailTurn.items.some(
        (it) => !it || typeof it !== 'object' || typeof (it as { type?: unknown }).type !== 'string',
      )
      || !parsed.checkpoint
      || typeof parsed.checkpoint !== 'object'
      || typeof parsed.checkpoint.hasExplicitParents !== 'boolean'
      || !parsed.checkpoint.uuidToItemId
      || typeof parsed.checkpoint.uuidToItemId !== 'object'
      || Array.isArray(parsed.checkpoint.uuidToItemId)
      || !parsed.checkpoint.tail
      || typeof parsed.checkpoint.tail !== 'object'
      || typeof (parsed.checkpoint.tail as { kind?: unknown }).kind !== 'string'
      || !parsed.meta
      || typeof parsed.meta !== 'object'
      || !parsed.meta.harness
      || typeof parsed.meta.harness.name !== 'string'
    ) {
      return null;
    }
    for (const v of Object.values(parsed.checkpoint.uuidToItemId)) {
      if (typeof v !== 'string') return null;
    }
    const computedTailId = computeUsfTurnId(
      {
        items: parsed.tailTurn.items,
        ...(parsed.tailTurn.duration_ms !== undefined
          ? { duration_ms: parsed.tailTurn.duration_ms }
          : {}),
      },
      'local',
    );
    if (computedTailId !== parsed.tailTurn.id) return null;
    if (parsed.fileAnchor !== undefined) {
      const a = parsed.fileAnchor;
      if (
        !a
        || typeof a !== 'object'
        || !Number.isSafeInteger(a.fileSize)
        || a.fileSize < 0
        || !Number.isSafeInteger(a.headBytes)
        || a.headBytes < 0
        || a.headBytes > FILE_ANCHOR_WINDOW_BYTES
        || a.headBytes > a.fileSize
        || typeof a.headSha256 !== 'string'
        || !Number.isSafeInteger(a.tailOffset)
        || a.tailOffset < 0
        || !Number.isSafeInteger(a.tailBytes)
        || a.tailBytes < 0
        || a.tailBytes > FILE_ANCHOR_WINDOW_BYTES
        || a.tailOffset + a.tailBytes !== a.fileSize
        || typeof a.tailSha256 !== 'string'
        || (a.prefixSha256 !== undefined && typeof a.prefixSha256 !== 'string')
      ) {
        return null;
      }
    }
    if (parsed.closedMsgHashes !== undefined) {
      if (
        !Array.isArray(parsed.closedMsgHashes)
        || parsed.closedMsgHashes.length > MAX_CLOSED_UUID_HASHES
        || parsed.closedMsgHashes.some((h) => typeof h !== 'string')
      ) {
        return null;
      }
    }
    return parsed as RemoteHotTailSnapshot;
  } catch {
    return null;
  }
}

function didDeltaSessionMetaChange(
  meta: RemoteHotTailMeta,
  records: readonly TranscriptRecord[],
  sessionId: string,
): boolean {
  let sessionRec: SessionRecord | null = null;
  let deltaHasCwd = false;
  for (const rec of records) {
    if (rec.kind === 'session' && rec.id === sessionId) {
      sessionRec = rec;
    } else if (
      rec.kind === 'message'
      && typeof rec.cwd === 'string'
      && rec.cwd.trim().length > 0
    ) {
      deltaHasCwd = true;
    }
  }
  if (!meta.workspace?.cwd && deltaHasCwd) return true;
  if (!sessionRec) return false;
  if (sessionRec.source && sessionRec.source !== meta.harness.name) return true;
  if (sessionRec.version && sessionRec.version !== meta.harness.version) return true;
  if (typeof sessionRec.title === 'string' && sessionRec.title !== (meta.title ?? '')) return true;
  if ((sessionRec.started_by === 'agent') !== (meta.started_by === 'agent')) return true;
  if (sessionRec.project && sessionRec.project !== meta.workspace?.project) return true;
  if (sessionRec.git_branch && sessionRec.git_branch !== meta.workspace?.branch) return true;
  return false;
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
  let budgetReached = false;

  try {
    const readMetaStmt = syncDb.prepare('SELECT value FROM sync_meta WHERE key = ?');
    const upsertMetaStmt = syncDb.prepare(
      'INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?)',
    );
    const readCursorStmt = syncDb.prepare(
      'SELECT cursor, index_version FROM sync_cursors WHERE unit_key = ?',
    );
    const upsertCursorStmt = syncDb.prepare(
      'INSERT OR REPLACE INTO sync_cursors (unit_key, provider, session_id, cursor, mtime, file_size, index_version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const recordUnitCursor = (
      unitKey: string,
      providerName: string,
      sessionId: string,
      cursor: Cursor,
      nowMs: number,
      fallbackFilePath?: string,
      indexVersion?: string,
    ) => {
      const obs = observedUnitStat(unitKey, cursor, fallbackFilePath);
      upsertCursorStmt.run(
        unitKey,
        providerName,
        sessionId,
        cursor,
        obs.mtimeMs,
        obs.fileSize,
        indexVersion ?? null,
        nowMs,
      );
    };
    const countSessionCursorsStmt = syncDb.prepare(
      'SELECT COUNT(*) AS c FROM sync_cursors WHERE provider = ? AND session_id = ?',
    );
    const deleteCursorStmt = syncDb.prepare('DELETE FROM sync_cursors WHERE unit_key = ?');
    const readSyncedSessionStmt = syncDb.prepare(
      'SELECT session_id, head_id, turn_ids_json, jsonl_path, hot_turns_blob, hot_codec, meta_json FROM synced_sessions WHERE session_id = ?',
    );
    const upsertSyncedSessionStmt = syncDb.prepare(`
      INSERT OR REPLACE INTO synced_sessions (
        session_id, provider, unit_key, jsonl_path, head_id, turn_ids_json, hot_turns_blob, hot_codec, meta_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updateHotTailStmt = syncDb.prepare(
      'UPDATE synced_sessions SET hot_turns_blob = ?, hot_codec = ?, meta_json = COALESCE(?, meta_json), updated_at = ? WHERE session_id = ?',
    );
    const runInSyncTx = (workFn: () => void): void => {
      syncDb.exec('BEGIN IMMEDIATE');
      try {
        workFn();
        syncDb.exec('COMMIT');
      } catch (err) {
        try {
          syncDb.exec('ROLLBACK');
        } catch {
          // Preserve original error.
        }
        throw err;
      }
    };
    const deleteSyncedSessionStmt = syncDb.prepare('DELETE FROM synced_sessions WHERE session_id = ?');
    const listProviderSessionsStmt = syncDb.prepare(
      'SELECT session_id, jsonl_path, unit_key FROM synced_sessions WHERE provider = ?',
    );

    const readStoredCursor = (key: string): Cursor => {
      const row = readCursorStmt.get(key);
      return typeof row?.cursor === 'string' ? row.cursor : null;
    };
    const readStoredCursorForMarker = (
      key: string,
      expectedMarker: string | undefined,
    ): Cursor => {
      const row = readCursorStmt.get(key);
      if (typeof row?.cursor !== 'string') return null;
      if (expectedMarker !== undefined && row.index_version !== expectedMarker) {
        return null;
      }
      return row.cursor;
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
        const useVersionFilteredCursors = allowProviderMarkerReplay || providerMarkerReplay;
        units = provider.discover({
          force: full,
          readMode: 'normal',
          snapshotRequired: discoverFull,
          lastCursor: full
            ? () => null
            : useVersionFilteredCursors
              ? (key) => readStoredCursorForMarker(key, currentMarker)
              : (key) => readStoredCursor(key),
          previousCursor: (key) => readStoredCursor(key),
          ...(discoverFull || !options.changedPaths
            ? {}
            : { changedPaths: [...options.changedPaths] }),
          indexedSessions: () => indexedSessions,
          reportIncompleteInventory: () => {
            incompleteProviders.add(provider.name);
          },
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
          const { cursor } = drainUnitRecords(provider, unit, null);
          recordUnitCursor(unit.key, provider.name, '', cursor, Date.now(), undefined, currentMarker);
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
      }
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

      const providerMarker = work.provider.indexVersionMarker;
      const primaryUnitKey = work.units[0]!.key;
      const prevRow = readSyncedSessionStmt.get(work.sessionId) as
        | {
            head_id?: unknown;
            turn_ids_json?: unknown;
            jsonl_path?: unknown;
            hot_turns_blob?: unknown;
            hot_codec?: unknown;
            meta_json?: unknown;
          }
        | undefined;
      const prevHeadId =
        typeof prevRow?.head_id === 'string' && prevRow.head_id ? prevRow.head_id : null;
      const prevTurnIds: string[] =
        prevRow && typeof prevRow.turn_ids_json === 'string'
          ? (JSON.parse(prevRow.turn_ids_json) as string[])
          : [];
      const prevSourceRef =
        typeof prevRow?.jsonl_path === 'string' && prevRow.jsonl_path
          ? prevRow.jsonl_path
          : primaryUnitKey;
      const prevMetaJson =
        typeof prevRow?.meta_json === 'string' && prevRow.meta_json ? prevRow.meta_json : null;
      const singleUnit = work.units.length === 1 ? work.units[0]! : null;
      const singleUnitMetaKind = (singleUnit?.meta as { kind?: unknown } | undefined)?.kind;
      const singleUnitMetadataOnly =
        (singleUnit?.meta as { metadataOnly?: unknown } | undefined)?.metadataOnly === true;
      const needsFullPrefixAnchor = work.provider.name !== 'codex';

      // Handle metadata-only units (e.g. Codex `session_index.jsonl` updates across hundreds
      // of archived `.jsonl.zst` sessions) directly from `synced_sessions.meta_json` without
      // requiring `hot_turns_blob` or decompressing any archive file!
      if (
        !full
        && singleUnit !== null
        && singleUnitMetadataOnly
        && !singleUnit.isSubagent
        && !(singleUnit.retractSessionIds && singleUnit.retractSessionIds.length > 0)
        && prevHeadId !== null
        && prevTurnIds.length > 0
      ) {
        const prevPublished = parsePublishedMeta(prevMetaJson);
        const storedCursor = readStoredCursorForMarker(singleUnit.key, providerMarker);
        if (prevPublished !== null && storedCursor !== null) {
          let metaRecords: TranscriptRecord[] = [];
          let metaCursor: Cursor = null;
          let metaParseOk = true;
          try {
            const drained = drainUnitRecords(work.provider, singleUnit, storedCursor);
            metaRecords = drained.records;
            metaCursor = drained.cursor;
          } catch {
            metaParseOk = false;
          }
          if (
            metaParseOk
            && metaRecords.every((r) => r.kind === 'session' && r.id === work.sessionId)
          ) {
            const metaRec =
              metaRecords.length > 0 ? (metaRecords[metaRecords.length - 1] as SessionRecord) : null;
            const nextSourceRef = metaRec?.jsonl_path || prevPublished.sourceRef || prevSourceRef;
            const prevMeta = prevPublished.meta;
            const nextWorkspace: UsfWorkspace | undefined =
              prevMeta.workspace || metaRec?.project || metaRec?.git_branch
                ? {
                    ...(prevMeta.workspace ?? {}),
                    ...(metaRec?.project ? { project: metaRec.project } : {}),
                    ...(metaRec?.git_branch ? { branch: metaRec.git_branch } : {}),
                  }
                : undefined;
            const nextTitle =
              metaRec && typeof metaRec.title === 'string' && metaRec.title.length > 0
                ? metaRec.title
                : prevMeta.title;
            const mergedMeta: RemoteHotTailMeta = {
              ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
              harness: {
                name: metaRec?.source || prevMeta.harness.name,
                ...(metaRec?.version || prevMeta.harness.version
                  ? { version: metaRec?.version || prevMeta.harness.version }
                  : {}),
              },
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(metaRec?.started_by === 'agent' || prevMeta.started_by === 'agent'
                ? { started_by: 'agent' as const }
                : {}),
            };
            const mergedMetaJson = serializePublishedMeta(mergedMeta, nextSourceRef);
            if (mergedMetaJson === prevMetaJson && metaCursor === storedCursor) {
              continue;
            }
            const existingHot = decodeHotTailSnapshot(
              prevRow?.hot_turns_blob,
              prevRow?.hot_codec,
              prevTurnIds[prevTurnIds.length - 1],
            );
            const refreshedHot =
              existingHot !== null && typeof metaCursor === 'string' && metaCursor.length > 0
                ? { ...existingHot, cursor: metaCursor, meta: mergedMeta }
                : null;
            const encodedRefreshedHot = encodeHotTailSnapshot(refreshedHot, codec);
            if (mergedMetaJson === prevMetaJson) {
              const now = Date.now();
              runInSyncTx(() => {
                recordUnitCursor(
                  singleUnit.key,
                  work.provider.name,
                  work.sessionId,
                  metaCursor,
                  now,
                  nextSourceRef,
                  providerMarker,
                );
                if (prevRow?.hot_turns_blob != null) {
                  updateHotTailStmt.run(
                    encodedRefreshedHot?.blob ?? null,
                    encodedRefreshedHot?.codec ?? null,
                    mergedMetaJson,
                    now,
                    work.sessionId,
                  );
                }
              });
              continue;
            }
            // Metadata actually changed: push a 0-turn metadata patch without re-reading the archive.
            const metaPatch: SyncSessionPatch = {
              session_id: work.sessionId,
              origin: {
                machine_name: identity.machine_name,
                ...(nextSourceRef ? { source_ref: nextSourceRef } : {}),
              },
              ...(mergedMeta.workspace ? { workspace: mergedMeta.workspace } : {}),
              harness: mergedMeta.harness,
              ...(mergedMeta.title ? { title: mergedMeta.title } : {}),
              ...(mergedMeta.started_by ? { started_by: mergedMeta.started_by } : {}),
              mode: 'patch',
              previous_head: prevHeadId,
              replace_from: prevTurnIds.length,
              turns: [],
            };
            const pushRes = await remotePushSync({
              target: options.target,
              dataDir,
              request: { patches: [metaPatch] },
              preferredCodec: codec,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            chunksPushed++;
            const single = pushRes.results[0];
            if (single?.ok) {
              turnsWritten += single.turns_written;
              turnsReused += single.turns_reused;
              sessionsSynced++;
              const now = Date.now();
              runInSyncTx(() => {
                upsertSyncedSessionStmt.run(
                  work.sessionId,
                  work.provider.name,
                  primaryUnitKey,
                  nextSourceRef,
                  single.head_id,
                  JSON.stringify(prevTurnIds),
                  encodedRefreshedHot?.blob ?? null,
                  encodedRefreshedHot?.codec ?? null,
                  mergedMetaJson,
                  now,
                );
                recordUnitCursor(
                  singleUnit.key,
                  work.provider.name,
                  work.sessionId,
                  metaCursor,
                  now,
                  nextSourceRef,
                  providerMarker,
                );
              });
              continue;
            }
            // If server reported head divergence, fall through to normal full path for self-healing.
          }
        }
      }

      const hotTail = !full
        ? decodeHotTailSnapshot(
            prevRow?.hot_turns_blob,
            prevRow?.hot_codec,
            prevTurnIds.length > 0 ? prevTurnIds[prevTurnIds.length - 1] : undefined,
          )
        : null;

      let unitCursors = new Map<string, Cursor>();
      let sourceRef = prevSourceRef;
      let sessionMeta: RemoteHotTailMeta | null = null;
      let nextTurnIds: string[] = [];
      let nextHeadId: string | null = null;
      let replaceFrom = 0;
      let deltaTurns: UsfTurn[] = [];
      let nextHotTail: RemoteHotTailSnapshot | null = null;
      let allTurnsCache: UsfTurn[] | null = null;
      let usedIncrementalTail = false;
      let noopCursorOnly = false;
      let skipWork = false;

      const canAttemptIncremental =
        !full
        && singleUnit !== null
        && !singleUnit.isSubagent
        && singleUnitMetaKind !== 'orphan-family'
        && singleUnitMetaKind !== 'workflow'
        && !(singleUnit.retractSessionIds && singleUnit.retractSessionIds.length > 0)
        && prevHeadId !== null
        && prevTurnIds.length > 0
        && hotTail !== null
        && hotTail.unitKey === singleUnit.key
        && hotTail.headId === prevHeadId;

      if (canAttemptIncremental && singleUnit !== null && hotTail !== null) {
        const storedCursor = readStoredCursorForMarker(singleUnit.key, providerMarker);
        const cursorMatchesHotTail = storedCursor !== null && hotTail.cursor === storedCursor;
        const fileAnchorOk =
          hotTail.fileAnchor !== undefined
            ? verifyFileAppendAnchor(singleUnit.key, hotTail.fileAnchor, {
                allowEqualSize: singleUnitMetadataOnly,
                requireFullPrefixHash: needsFullPrefixAnchor,
              })
            : !existsSync(singleUnit.key);
        if (cursorMatchesHotTail && fileAnchorOk) {
          let incRecords: TranscriptRecord[] = [];
          let incCursor: Cursor = null;
          try {
            const drained = drainUnitRecords(work.provider, singleUnit, storedCursor);
            incRecords = drained.records;
            incCursor = drained.cursor;
          } catch {
            skipWork = true;
          }
          if (skipWork) {
            incompleteProviders.add(work.provider.name);
            continue;
          }
          if (incRecords.length === 0) {
            const now = Date.now();
            const nextAnchor = computeFileAnchor(singleUnit.key, {
              fullPrefixHash: needsFullPrefixAnchor,
            });
            const refreshedHot: RemoteHotTailSnapshot | null =
              typeof incCursor === 'string' && incCursor.length > 0
                ? {
                    ...hotTail,
                    cursor: incCursor,
                    ...(nextAnchor ? { fileAnchor: nextAnchor } : {}),
                  }
                : null;
            const encodedRefreshed = encodeHotTailSnapshot(refreshedHot, codec);
            runInSyncTx(() => {
              recordUnitCursor(
                singleUnit.key,
                work.provider.name,
                work.sessionId,
                incCursor,
                now,
                prevSourceRef,
                providerMarker,
              );
              updateHotTailStmt.run(
                encodedRefreshed?.blob ?? null,
                encodedRefreshed?.codec ?? null,
                null,
                now,
                work.sessionId,
              );
            });
            noopCursorOnly = true;
          } else if (
            singleUnitMetadataOnly
            && incRecords.every((r) => r.kind === 'session' && r.id === work.sessionId)
          ) {
            // Codex metadata-only title/index update without rollout growth: push 0-turn metadata patch.
            const metaRec = incRecords[incRecords.length - 1] as SessionRecord;
            usedIncrementalTail = true;
            unitCursors.set(singleUnit.key, incCursor);
            sourceRef = metaRec.jsonl_path || prevSourceRef;
            const nextWorkspace: UsfWorkspace | undefined =
              hotTail.meta.workspace || metaRec.project || metaRec.git_branch
                ? {
                    ...(hotTail.meta.workspace ?? {}),
                    ...(metaRec.project ? { project: metaRec.project } : {}),
                    ...(metaRec.git_branch ? { branch: metaRec.git_branch } : {}),
                  }
                : undefined;
            const nextTitle =
              typeof metaRec.title === 'string' && metaRec.title.length > 0
                ? metaRec.title
                : hotTail.meta.title;
            sessionMeta = {
              ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
              harness: {
                name: metaRec.source || hotTail.meta.harness.name,
                ...(metaRec.version || hotTail.meta.harness.version
                  ? { version: metaRec.version || hotTail.meta.harness.version }
                  : {}),
              },
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(metaRec.started_by === 'agent' || hotTail.meta.started_by === 'agent'
                ? { started_by: 'agent' as const }
                : {}),
            };
            nextTurnIds = [...prevTurnIds];
            nextHeadId = prevHeadId;
            replaceFrom = prevTurnIds.length;
            deltaTurns = [];
            const nextAnchor = computeFileAnchor(singleUnit.key, {
              fullPrefixHash: needsFullPrefixAnchor,
            });
            nextHotTail =
              typeof incCursor === 'string' && incCursor.length > 0
                ? {
                    ...hotTail,
                    cursor: incCursor,
                    meta: sessionMeta,
                    ...(nextAnchor ? { fileAnchor: nextAnchor } : {}),
                  }
                : null;
          } else if (!didDeltaSessionMetaChange(hotTail.meta, incRecords, work.sessionId)) {
            const tailIdx = prevTurnIds.length - 1;
            const closedHashSet =
              hotTail.closedMsgHashes !== undefined ? new Set(hotTail.closedMsgHashes) : null;
            let folded: ReturnType<typeof foldMainTranscriptTailDelta> = { ok: false };
            try {
              if (tailIdx === 0 || closedHashSet !== null) {
                folded = foldMainTranscriptTailDelta({
                  sessionId: work.sessionId,
                  tailTurn: hotTail.tailTurn,
                  tailIndex: tailIdx,
                  agentStarted: hotTail.meta.started_by === 'agent',
                  checkpoint: hotTail.checkpoint,
                  records: incRecords,
                  allowUsageUpdateCoalesce: work.provider.name === 'codex',
                  ...(closedHashSet
                    ? { hasClosedMessageUuid: (uuid) => closedHashSet.has(hashUuidShort(uuid)) }
                    : {}),
                });
              }
            } catch {
              folded = { ok: false };
            }
            if (folded.ok) {
              usedIncrementalTail = true;
              unitCursors.set(singleUnit.key, incCursor);
              const deltaSessionRec = incRecords.find(
                (r): r is SessionRecord => r.kind === 'session' && r.id === work.sessionId,
              );
              sourceRef = deltaSessionRec?.jsonl_path || prevSourceRef;
              sessionMeta = hotTail.meta;
              nextTurnIds = [
                ...prevTurnIds.slice(0, tailIdx),
                ...folded.tailTurns.map((t) => t.id),
              ];
              nextHeadId = computeUsfHeadId(nextTurnIds);
              const minLen = Math.min(prevTurnIds.length, nextTurnIds.length);
              replaceFrom = 0;
              while (
                replaceFrom < minLen
                && prevTurnIds[replaceFrom] === nextTurnIds[replaceFrom]
              ) {
                replaceFrom++;
              }
              deltaTurns = [...folded.tailTurns.slice(Math.max(0, replaceFrom - tailIdx))];
              const nextAnchor = computeFileAnchor(singleUnit.key, {
                fullPrefixHash: needsFullPrefixAnchor,
              });
              // Accumulate any newly closed turns' UUIDs into `closedMsgHashes`.
              let nextClosedHashes: readonly string[] | undefined = hotTail.closedMsgHashes ?? [];
              if (folded.tailTurns.length > 1 && nextClosedHashes !== undefined) {
                // If the previous tail checkpoint hit the 256-entry alias cap, its closed UUID
                // set may be incomplete; drop closedMsgHashes so future deltas fall back safely.
                if (Object.keys(hotTail.checkpoint.uuidToItemId).length >= 256) {
                  nextClosedHashes = undefined;
                } else {
                  const nextOpenUuids = new Set<string>(Object.keys(folded.nextCheckpoint.uuidToItemId));
                  const mergedHashes = new Set(nextClosedHashes);
                  for (const closedTurn of folded.tailTurns.slice(0, -1)) {
                    for (const it of closedTurn.items) {
                      if (it.type === 'user' || it.type === 'assistant' || it.type === 'system') {
                        if (!nextOpenUuids.has(it.id)) mergedHashes.add(hashUuidShort(it.id));
                      }
                    }
                  }
                  for (const u of Object.keys(hotTail.checkpoint.uuidToItemId)) {
                    if (!nextOpenUuids.has(u)) mergedHashes.add(hashUuidShort(u));
                  }
                  for (const rec of incRecords) {
                    if (rec.kind === 'message' && !nextOpenUuids.has(rec.uuid)) {
                      mergedHashes.add(hashUuidShort(rec.uuid));
                    }
                  }
                  nextClosedHashes =
                    mergedHashes.size <= MAX_CLOSED_UUID_HASHES ? [...mergedHashes] : undefined;
                }
              }
              nextHotTail = nextHeadId && typeof incCursor === 'string' && incCursor.length > 0
                ? {
                    v: 1,
                    unitKey: singleUnit.key,
                    headId: nextHeadId,
                    cursor: incCursor,
                    tailTurn: folded.tailTurns[folded.tailTurns.length - 1]!,
                    checkpoint: folded.nextCheckpoint,
                    meta: hotTail.meta,
                    ...(nextAnchor ? { fileAnchor: nextAnchor } : {}),
                    ...(nextClosedHashes !== undefined ? { closedMsgHashes: nextClosedHashes } : {}),
                  }
                : null;
            }
          }
        }
      }

      if (noopCursorOnly) {
        continue;
      }

      const runFullSessionAssembly = (): {
        readonly cursors: Map<string, Cursor>;
        readonly deletions: Set<string>;
        readonly allRecords: TranscriptRecord[];
        readonly hit: ReturnType<typeof assembleUsf>['sessions'][number] | undefined;
      } => {
        const recordsOut: TranscriptRecord[] = [];
        const cursorsOut = new Map<string, Cursor>();
        const deletionsOut = new Set<string>();
        for (const unit of work.units) {
          const unitMeta = unit.meta as { metadataOnly?: unknown } | undefined;
          const parseUnit: IndexUnit =
            unitMeta?.metadataOnly === true
              ? { ...unit, meta: { ...unitMeta, metadataOnly: false, forceSnapshot: true } }
              : unit;
          const { records, cursor } = drainUnitRecords(work.provider, parseUnit, null);
          cursorsOut.set(unit.key, cursor);
          for (const rec of records) {
            if (rec.kind === 'delete-session') {
              deletionsOut.add(rec.sessionId);
            } else {
              recordsOut.push(rec);
            }
          }
        }
        const assembled = assembleUsf(recordsOut);
        const matched =
          assembled.sessions.find((s) => s.session.id === work.sessionId)
          ?? assembled.sessions[0];
        return {
          cursors: cursorsOut,
          deletions: deletionsOut,
          allRecords: recordsOut,
          hit: matched,
        };
      };

      const buildHotTailFromAssembled = (
        hit: NonNullable<ReturnType<typeof assembleUsf>['sessions'][number]>,
        headId: string | null,
        meta: RemoteHotTailMeta,
        cursorsMap: ReadonlyMap<string, Cursor>,
        fullRecords: readonly TranscriptRecord[],
      ): RemoteHotTailSnapshot | null => {
        if (
          work.units.length !== 1
          || !headId
          || !hit.tailCheckpoint
          || hit.session.turns.length === 0
        ) {
          return null;
        }
        const u = work.units[0]!;
        const uCursor = cursorsMap.get(u.key);
        if (typeof uCursor !== 'string' || uCursor.length === 0) {
          return null;
        }
        const uMetaKind = (u.meta as { kind?: unknown } | undefined)?.kind;
        if (u.isSubagent || uMetaKind === 'orphan-family' || uMetaKind === 'workflow') {
          return null;
        }
        const tailTurn = hit.session.turns[hit.session.turns.length - 1]!;
        if (tailTurn.items.some((item) => item.type === 'run')) {
          return null;
        }
        const fileAnchor = computeFileAnchor(u.key, {
          fullPrefixHash: needsFullPrefixAnchor,
        });
        const tailKnownUuids = new Set<string>(Object.keys(hit.tailCheckpoint.uuidToItemId));
        for (const item of tailTurn.items) {
          if (item.type === 'user' || item.type === 'assistant' || item.type === 'system') {
            tailKnownUuids.add(item.id);
          }
        }
        const closedMsgHashes = collectClosedMsgHashes(fullRecords, tailKnownUuids);
        return {
          v: 1,
          unitKey: u.key,
          headId,
          cursor: uCursor,
          tailTurn,
          checkpoint: hit.tailCheckpoint,
          meta,
          ...(fileAnchor ? { fileAnchor } : {}),
          ...(closedMsgHashes !== undefined ? { closedMsgHashes } : {}),
        };
      };

      if (!usedIncrementalTail) {
        let fullRes: ReturnType<typeof runFullSessionAssembly>;
        try {
          fullRes = runFullSessionAssembly();
        } catch {
          incompleteProviders.add(work.provider.name);
          continue;
        }
        unitCursors = fullRes.cursors;

        if (fullRes.deletions.size > 0) {
          if (fullRes.allRecords.length === 0) {
            await flushPendingDeletions(fullRes.deletions);
            const now = Date.now();
            runInSyncTx(() => {
              for (const [uKey, uCur] of unitCursors) {
                recordUnitCursor(
                  uKey,
                  work.provider.name,
                  work.sessionId,
                  uCur,
                  now,
                  undefined,
                  providerMarker,
                );
              }
            });
            continue;
          }
          // Same-session `delete-session` followed by replacement records (Pi / DeepSeek / Kimi):
          // never delete `work.sessionId` remotely before the replacement patch succeeds!
          const otherDeletions = new Set<string>();
          for (const delId of fullRes.deletions) {
            if (delId !== work.sessionId) otherDeletions.add(delId);
          }
          if (otherDeletions.size > 0) {
            await flushPendingDeletions(otherDeletions);
          }
        }

        const hit = fullRes.hit;
        if (!hit) {
          const now = Date.now();
          runInSyncTx(() => {
            for (const [uKey, uCur] of unitCursors) {
              recordUnitCursor(
                uKey,
                work.provider.name,
                work.sessionId,
                uCur,
                now,
                undefined,
                providerMarker,
              );
            }
          });
          continue;
        }

        allTurnsCache = [...hit.session.turns];
        nextTurnIds = allTurnsCache.map((t) => t.id);
        nextHeadId = computeUsfHeadId(nextTurnIds);
        sourceRef = hit.source_ref ?? primaryUnitKey;
        sessionMeta = {
          ...(hit.workspace ? { workspace: hit.workspace } : {}),
          harness: hit.session.harness,
          ...(hit.session.title ? { title: hit.session.title } : {}),
          ...(hit.session.started_by ? { started_by: hit.session.started_by } : {}),
        };
        nextHotTail = buildHotTailFromAssembled(
          hit,
          nextHeadId,
          sessionMeta,
          unitCursors,
          fullRes.allRecords,
        );

        replaceFrom = 0;
        if (!full) {
          const minLen = Math.min(prevTurnIds.length, nextTurnIds.length);
          while (replaceFrom < minLen && prevTurnIds[replaceFrom] === nextTurnIds[replaceFrom]) {
            replaceFrom++;
          }
        }
        deltaTurns = allTurnsCache.slice(replaceFrom);
      }

      const effectiveMeta = sessionMeta!;
      let nextMetaJson = serializePublishedMeta(effectiveMeta, sourceRef);
      const metaChanged =
        prevMetaJson !== null
          ? prevMetaJson !== nextMetaJson
          : hotTail !== null
            ? serializePublishedMeta(hotTail.meta, prevSourceRef) !== nextMetaJson
            : prevRow !== undefined;

      if (!full && prevRow !== undefined && prevHeadId === nextHeadId && !metaChanged) {
        const now = Date.now();
        const encodedHot = encodeHotTailSnapshot(nextHotTail, codec);
        runInSyncTx(() => {
          for (const [uKey, uCur] of unitCursors) {
            recordUnitCursor(
              uKey,
              work.provider.name,
              work.sessionId,
              uCur,
              now,
              sourceRef,
              providerMarker,
            );
          }
          // Explicitly clear stale hot_turns_blob when re-encoding returns null (e.g. oversized turn).
          updateHotTailStmt.run(
            encodedHot?.blob ?? null,
            encodedHot?.codec ?? null,
            nextMetaJson,
            now,
            work.sessionId,
          );
        });
        continue;
      }

      if (!full && prevRow !== undefined && prevHeadId === nextHeadId && metaChanged) {
        replaceFrom = prevTurnIds.length;
        deltaTurns = [];
      }

      // Estimate delta size before CAS upload to decide Fast Lane vs Bulk Lane during `fast-only` pre-query flush.
      let estimatedDeltaBytes = 0;
      for (const dt of deltaTurns) {
        estimatedDeltaBytes += Buffer.byteLength(JSON.stringify(dt), 'utf8');
      }

      if (lane === 'fast-only' && estimatedDeltaBytes >= fastLaneMaxBytes) {
        // Leave cursor untouched so background Bulk Lane syncs this large session without blocking live queries!
        continue;
      }

      const preparedDelta: PreparedTurnWireItem[] = [];
      for (const dt of deltaTurns) {
        const prep = await prepareTurnForWire({
          turn: dt,
          codec,
          target: options.target,
          dataDir,
          rawSpillBytes: casRawSpill,
          compressedSpillBytes: casCompSpill,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (prep.casUploaded) casBlobsUploaded++;
        preparedDelta.push(prep);
      }

      const baseMeta = {
        session_id: work.sessionId,
        origin: {
          machine_name: identity.machine_name,
          ...(sourceRef ? { source_ref: sourceRef } : {}),
        },
        ...(effectiveMeta.workspace ? { workspace: effectiveMeta.workspace } : {}),
        harness: effectiveMeta.harness,
        ...(effectiveMeta.title ? { title: effectiveMeta.title } : {}),
        ...(effectiveMeta.started_by ? { started_by: effectiveMeta.started_by } : {}),
      };

      // Slice `preparedDelta` along turn boundaries into progressive chunks (`<= bulkChunkTargetBytes` in Bulk Lane).
      const chunks: PreparedTurnWireItem[][] = [];
      let currentChunk: PreparedTurnWireItem[] = [];
      let currentChunkBytes = 0;
      const effectiveChunkTarget =
        estimatedDeltaBytes < fastLaneMaxBytes ? fastLaneMaxBytes : bulkChunkTargetBytes;

      for (const item of preparedDelta) {
        if (
          currentChunk.length > 0
          && currentChunkBytes + item.wireJsonBytes > effectiveChunkTarget
        ) {
          chunks.push(currentChunk);
          currentChunk = [];
          currentChunkBytes = 0;
        }
        currentChunk.push(item);
        currentChunkBytes += item.wireJsonBytes;
      }
      if (currentChunk.length > 0 || preparedDelta.length === 0) {
        chunks.push(currentChunk);
      }

      let activeHead: string | null = full ? null : prevHeadId;
      let activePrefixLen = full ? 0 : replaceFrom;
      let selfHealed = false;
      let sessionFailed = false;
      let deferredForBulk = false;
      let committedFinalInTx = false;

      for (const chunk of chunks) {
        const patch: SyncSessionPatch = full && activePrefixLen === 0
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

          // Checkpoint progressive prefix immediately so interrupted Bulk Lane backfills resume cleanly!
          const prefixTurnIds = nextTurnIds.slice(0, activePrefixLen);
          const isComplete =
            activePrefixLen === nextTurnIds.length && activeHead === nextHeadId;
          const now = Date.now();
          if (isComplete) {
            const encodedHot = encodeHotTailSnapshot(nextHotTail, codec);
            runInSyncTx(() => {
              upsertSyncedSessionStmt.run(
                work.sessionId,
                work.provider.name,
                primaryUnitKey,
                sourceRef,
                activeHead,
                JSON.stringify(prefixTurnIds),
                encodedHot?.blob ?? null,
                encodedHot?.codec ?? null,
                nextMetaJson,
                now,
              );
              for (const [uKey, uCur] of unitCursors) {
                recordUnitCursor(
                  uKey,
                  work.provider.name,
                  work.sessionId,
                  uCur,
                  now,
                  sourceRef,
                  providerMarker,
                );
              }
            });
            committedFinalInTx = true;
          } else {
            upsertSyncedSessionStmt.run(
              work.sessionId,
              work.provider.name,
              primaryUnitKey,
              sourceRef,
              activeHead,
              JSON.stringify(prefixTurnIds),
              null,
              null,
              nextMetaJson,
              now,
            );
          }
          continue;
        }

        // Self-healing on `previous_head_not_found` or `missing_turn_refs` via `mode: "envelope"`!
        if (
          (single.code === 'previous_head_not_found' || single.code === 'missing_turn_refs')
          && !selfHealed
        ) {
          selfHealed = true;
          let healSourceTurns = allTurnsCache;
          let healHotTail = nextHotTail;
          let healBaseMeta = baseMeta;
          if (healSourceTurns === null) {
            try {
              const fullRes = runFullSessionAssembly();
              if (fullRes.hit) {
                unitCursors = fullRes.cursors;
                healSourceTurns = [...fullRes.hit.session.turns];
                nextTurnIds = healSourceTurns.map((t) => t.id);
                nextHeadId = computeUsfHeadId(nextTurnIds);
                sourceRef = fullRes.hit.source_ref ?? primaryUnitKey;
                const fullMeta: RemoteHotTailMeta = {
                  ...(fullRes.hit.workspace ? { workspace: fullRes.hit.workspace } : {}),
                  harness: fullRes.hit.session.harness,
                  ...(fullRes.hit.session.title ? { title: fullRes.hit.session.title } : {}),
                  ...(fullRes.hit.session.started_by ? { started_by: fullRes.hit.session.started_by } : {}),
                };
                nextMetaJson = serializePublishedMeta(fullMeta, sourceRef);
                healBaseMeta = {
                  session_id: work.sessionId,
                  origin: {
                    machine_name: identity.machine_name,
                    ...(sourceRef ? { source_ref: sourceRef } : {}),
                  },
                  ...(fullMeta.workspace ? { workspace: fullMeta.workspace } : {}),
                  harness: fullMeta.harness,
                  ...(fullMeta.title ? { title: fullMeta.title } : {}),
                  ...(fullMeta.started_by ? { started_by: fullMeta.started_by } : {}),
                };
                healHotTail = buildHotTailFromAssembled(
                  fullRes.hit,
                  nextHeadId,
                  fullMeta,
                  unitCursors,
                  fullRes.allRecords,
                );
              }
            } catch {
              sessionFailed = true;
              break;
            }
          }
          if (healSourceTurns === null) {
            sessionFailed = true;
            break;
          }
          const missingRefs = new Set(single.missing_turn_refs ?? []);
          const serverKnown = new Set(
            (single.known_turn_ids ?? []).filter((id) => !missingRefs.has(id)),
          );
          // Chunk 0 (`mode: 'envelope'`) replaces the server manifest and GCs any turns not
          // referenced inside chunk 0. Therefore ONLY turns that fit into chunk 0 may use
          // `{ ref }`; turns spilling into chunks 1..N must carry full or CAS payloads.
          if (lane === 'fast-only') {
            let estHealBytes = 0;
            let estChunk0 = 0;
            let estInChunk0 = true;
            for (const fullTurn of healSourceTurns) {
              if (estInChunk0 && serverKnown.has(fullTurn.id) && (estChunk0 === 0 || estChunk0 + 80 <= bulkChunkTargetBytes)) {
                estChunk0 += 80;
                estHealBytes += 80;
              } else {
                const rawEst = Buffer.byteLength(JSON.stringify(fullTurn), 'utf8');
                if (estInChunk0 && estChunk0 > 0 && estChunk0 + rawEst > bulkChunkTargetBytes) {
                  estInChunk0 = false;
                } else if (estInChunk0) {
                  estChunk0 += rawEst;
                }
                estHealBytes += rawEst;
              }
              if (estHealBytes >= fastLaneMaxBytes) break;
            }
            if (estHealBytes >= fastLaneMaxBytes) {
              deferredForBulk = true;
              break;
            }
          }
          const healChunks: Array<Array<{ readonly wireInput: SyncTurnInput; readonly wireJsonBytes: number }>> = [];
          let curHealChunk: Array<{ readonly wireInput: SyncTurnInput; readonly wireJsonBytes: number }> = [];
          let curHealBytes = 0;
          let buildingChunk0 = true;
          for (const fullTurn of healSourceTurns) {
            if (buildingChunk0 && serverKnown.has(fullTurn.id)) {
              if (curHealChunk.length === 0 || curHealBytes + 80 <= bulkChunkTargetBytes) {
                curHealChunk.push({ wireInput: { ref: fullTurn.id }, wireJsonBytes: 80 });
                curHealBytes += 80;
                continue;
              }
              healChunks.push(curHealChunk);
              curHealChunk = [];
              curHealBytes = 0;
              buildingChunk0 = false;
            }
            const prep = await prepareTurnForWire({
              turn: fullTurn,
              codec,
              target: options.target,
              dataDir,
              rawSpillBytes: casRawSpill,
              compressedSpillBytes: casCompSpill,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            if (prep.casUploaded) casBlobsUploaded++;
            if (
              curHealChunk.length > 0
              && curHealBytes + prep.wireJsonBytes > bulkChunkTargetBytes
            ) {
              healChunks.push(curHealChunk);
              curHealChunk = [];
              curHealBytes = 0;
              buildingChunk0 = false;
            }
            curHealChunk.push({ wireInput: prep.wireInput, wireJsonBytes: prep.wireJsonBytes });
            curHealBytes += prep.wireJsonBytes;
          }
          if (curHealChunk.length > 0 || healChunks.length === 0) {
            healChunks.push(curHealChunk);
          }

          let healHead: string | null = null;
          let healPrefixLen = 0;
          let healOk = true;
          for (let hIdx = 0; hIdx < healChunks.length; hIdx++) {
            const hChunk = healChunks[hIdx]!;
            const hPatch: SyncSessionPatch =
              hIdx === 0
                ? {
                    ...healBaseMeta,
                    mode: 'envelope',
                    turns: hChunk.map((c) => c.wireInput),
                  }
                : {
                    ...healBaseMeta,
                    mode: 'patch',
                    previous_head: healHead,
                    replace_from: healPrefixLen,
                    turns: hChunk.map((c) => c.wireInput),
                  };
            const healRes = await remotePushSync({
              target: options.target,
              dataDir,
              request: { patches: [hPatch] },
              preferredCodec: codec,
              ...(options.signal ? { signal: options.signal } : {}),
            });
            chunksPushed++;
            const healed = healRes.results[0];
            if (!healed?.ok) {
              healOk = false;
              break;
            }
            turnsWritten += healed.turns_written;
            turnsReused += healed.turns_reused;
            healHead = healed.head_id;
            healPrefixLen += hChunk.length;
            const now = Date.now();
            const isHealComplete =
              healPrefixLen === nextTurnIds.length && healHead === nextHeadId;
            if (isHealComplete) {
              const encodedHealHot = encodeHotTailSnapshot(healHotTail, codec);
              runInSyncTx(() => {
                upsertSyncedSessionStmt.run(
                  work.sessionId,
                  work.provider.name,
                  primaryUnitKey,
                  sourceRef,
                  healHead,
                  JSON.stringify(nextTurnIds),
                  encodedHealHot?.blob ?? null,
                  encodedHealHot?.codec ?? null,
                  nextMetaJson,
                  now,
                );
                for (const [uKey, uCur] of unitCursors) {
                  recordUnitCursor(
                    uKey,
                    work.provider.name,
                    work.sessionId,
                    uCur,
                    now,
                    sourceRef,
                    providerMarker,
                  );
                }
              });
              committedFinalInTx = true;
            } else {
              upsertSyncedSessionStmt.run(
                work.sessionId,
                work.provider.name,
                primaryUnitKey,
                sourceRef,
                healHead,
                JSON.stringify(nextTurnIds.slice(0, healPrefixLen)),
                null,
                null,
                nextMetaJson,
                now,
              );
            }
          }
          if (healOk) {
            activeHead = healHead;
            activePrefixLen = healPrefixLen;
            break;
          }
        }

        sessionFailed = true;
        break;
      }

      if (deferredForBulk) {
        continue;
      }

      if (!sessionFailed) {
        sessionsSynced++;
        if (!committedFinalInTx) {
          const now = Date.now();
          runInSyncTx(() => {
            for (const [uKey, uCur] of unitCursors) {
              recordUnitCursor(
                uKey,
                work.provider.name,
                work.sessionId,
                uCur,
                now,
                sourceRef,
                providerMarker,
              );
            }
          });
        }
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
