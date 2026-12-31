// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Stateful `previous_head` incremental sync protocol (`O(1)` wire headers),
// bounded 32 MiB decompression, `activeSessionHeads` LRU, and per-session
// SAVEPOINT Group Commit persistence.

import * as zlib from 'node:zlib';

import {
  hasCasBlob,
  readCasBlobBytes,
  type CasBlobRecord,
} from './cas-blobs.ts';
import { persistUsf, retractUsfSession } from './persist-usf.ts';
import type { SqliteDb } from './sqlite-types.ts';
import {
  decodeUsfTurnPayload,
  preferredUsfCodec,
  type UsfCompressionCodec,
} from './usf-codec.ts';
import { computeUsfTurnId, sha256Hex } from './usf-hash.ts';
import {
  USF_VERSION,
  validateUsfOriginParent,
  type UsfEnvelope,
  type UsfOriginParent,
  type UsfTurn,
  type UsfTurnInput,
  type UsfWorkspace,
} from './usf-model.ts';

export const MAX_SYNC_PUSH_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_SYNC_INFLIGHT_CONCURRENT = 2;
export const MAX_SYNC_INFLIGHT_COMPRESSED_BYTES = 16 * 1024 * 1024;
const DEFAULT_ACTIVE_SESSION_HEADS_CAPACITY = 512;

export type SyncWireEncoding = 'identity' | 'deflate' | 'zstd';

export interface SyncCasTurnRef {
  readonly turn_id: string;
  readonly sha256: string;
  readonly codec: UsfCompressionCodec;
  readonly bytes: number;
}

export type SyncTurnInput =
  | UsfTurn
  | { readonly ref: string }
  | { readonly cas_ref: SyncCasTurnRef };

export interface SyncSessionPatchBase {
  readonly session_id: string;
  readonly origin?: {
    readonly machine_name?: string;
    readonly source_ref?: string;
    readonly parent?: UsfOriginParent;
  };
  readonly workspace?: UsfWorkspace;
  readonly harness: {
    readonly name: string;
    readonly version?: string;
  };
  readonly title?: string;
  readonly started_by?: 'user' | 'agent';
  readonly turns: readonly SyncTurnInput[];
}

export interface SyncSessionDeltaPatch extends SyncSessionPatchBase {
  readonly mode: 'patch';
  readonly previous_head: string | null;
  readonly replace_from: number;
}

export interface SyncSessionEnvelopePatch extends SyncSessionPatchBase {
  readonly mode: 'envelope';
}

export type SyncSessionPatch = SyncSessionDeltaPatch | SyncSessionEnvelopePatch;

export interface SyncPushRequest {
  readonly patches: readonly SyncSessionPatch[];
  readonly deletions?: readonly string[];
}

export type SyncPushSessionResult =
  | {
      readonly session_id: string;
      readonly stored_session_id: string;
      readonly ok: true;
      readonly head_id: string | null;
      readonly turns_written: number;
      readonly turns_reused: number;
      readonly turns_total: number;
    }
  | {
      readonly session_id: string;
      readonly ok: false;
      readonly code:
        | 'previous_head_not_found'
        | 'missing_turn_refs'
        | 'missing_cas_blobs'
        | 'invalid_patch';
      readonly message?: string;
      readonly current_head?: string | null;
      readonly known_turn_ids?: readonly string[];
      readonly missing_turn_refs?: readonly string[];
      readonly missing_blobs?: readonly string[];
    };

export interface SyncPushResponse {
  readonly ok: true;
  readonly results: SyncPushSessionResult[];
  readonly deleted: string[];
}

export function computeUsfHeadId(turnIds: readonly string[]): string | null {
  if (turnIds.length === 0) return null;
  return `h_${sha256Hex(JSON.stringify(turnIds)).slice(0, 32)}`;
}

export class SessionHeadsLru {
  readonly #capacity: number;
  readonly #entries = new Map<string, readonly string[]>();

  constructor(capacity = DEFAULT_ACTIVE_SESSION_HEADS_CAPACITY) {
    this.#capacity = Math.max(16, capacity);
  }

  get(storedSessionId: string): readonly string[] | undefined {
    const hit = this.#entries.get(storedSessionId);
    if (hit === undefined) return undefined;
    this.#entries.delete(storedSessionId);
    this.#entries.set(storedSessionId, hit);
    return hit;
  }

  set(storedSessionId: string, turnIds: readonly string[]): void {
    if (this.#entries.has(storedSessionId)) {
      this.#entries.delete(storedSessionId);
    } else if (this.#entries.size >= this.#capacity) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(storedSessionId, [...turnIds]);
  }

  delete(storedSessionId: string): void {
    this.#entries.delete(storedSessionId);
  }

  clear(): void {
    this.#entries.clear();
  }
}

export function encodeSyncPushBody(
  request: SyncPushRequest,
  preferred: UsfCompressionCodec | 'identity' = preferredUsfCodec(),
): { readonly buffer: ArrayBuffer; readonly encoding: SyncWireEncoding; readonly rawByteLength: number } {
  const jsonBytes = Buffer.from(JSON.stringify(request), 'utf8');
  if (jsonBytes.byteLength > MAX_SYNC_PUSH_DECOMPRESSED_BYTES) {
    throw new Error(
      `Sync push JSON payload (${jsonBytes.byteLength} bytes) exceeds 32 MiB limit; slice turns or upload oversized turns via /v1/blobs/:sha256`,
    );
  }
  let wireBuf: Buffer;
  let encoding: SyncWireEncoding;
  if (preferred === 'identity') {
    wireBuf = jsonBytes;
    encoding = 'identity';
  } else if (preferred === 'zstd' && typeof (zlib as Record<string, unknown>).zstdCompressSync === 'function') {
    wireBuf = ((zlib as Record<string, unknown>).zstdCompressSync as (b: Uint8Array) => Buffer)(jsonBytes);
    encoding = 'zstd';
  } else {
    wireBuf = zlib.deflateSync(jsonBytes);
    encoding = 'deflate';
  }
  const ab = new ArrayBuffer(wireBuf.byteLength);
  new Uint8Array(ab).set(wireBuf);
  return { buffer: ab, encoding, rawByteLength: jsonBytes.byteLength };
}

export function decodeSyncPushBody(
  payloadBuffer: ArrayBuffer,
  encoding: SyncWireEncoding,
): SyncPushRequest {
  const view = new Uint8Array(payloadBuffer);
  let inflated: Buffer;
  if (encoding === 'identity') {
    if (view.byteLength > MAX_SYNC_PUSH_DECOMPRESSED_BYTES) {
      const err = Object.assign(
        new Error(`Sync push body exceeds 32 MiB decompressed limit (${view.byteLength} bytes)`),
        { statusCode: 413 },
      );
      throw err;
    }
    inflated = Buffer.from(view.buffer, view.byteOffset, view.byteLength);
  } else if (encoding === 'deflate') {
    try {
      inflated = zlib.inflateSync(view, {
        maxOutputLength: MAX_SYNC_PUSH_DECOMPRESSED_BYTES,
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw Object.assign(
          new Error('Decompressed sync push payload exceeds 32 MiB hard ceiling'),
          { statusCode: 413, cause: err },
        );
      }
      throw err;
    }
  } else if (encoding === 'zstd') {
    const decompress = (zlib as Record<string, unknown>).zstdDecompressSync as
      | ((buf: Uint8Array, opts?: { maxOutputLength?: number }) => Buffer)
      | undefined;
    if (typeof decompress !== 'function') {
      throw Object.assign(new Error('Server runtime does not support zstd Content-Encoding'), {
        statusCode: 415,
      });
    }
    try {
      inflated = decompress(view, {
        maxOutputLength: MAX_SYNC_PUSH_DECOMPRESSED_BYTES,
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw Object.assign(
          new Error('Decompressed sync push payload exceeds 32 MiB hard ceiling'),
          { statusCode: 413, cause: err },
        );
      }
      throw err;
    }
  } else {
    throw Object.assign(new Error(`Unsupported sync push encoding "${String(encoding)}"`), {
      statusCode: 415,
    });
  }

  if (inflated.byteLength > MAX_SYNC_PUSH_DECOMPRESSED_BYTES) {
    throw Object.assign(
      new Error('Decompressed sync push payload exceeds 32 MiB hard ceiling'),
      { statusCode: 413 },
    );
  }

  const parsed = JSON.parse(inflated.toString('utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Sync push payload must be a JSON object'), { statusCode: 400 });
  }
  const obj = parsed as { patches?: unknown; deletions?: unknown };
  if (!Array.isArray(obj.patches)) {
    throw Object.assign(new Error('Sync push payload requires a "patches" array'), {
      statusCode: 400,
    });
  }
  if (
    obj.deletions !== undefined
    && (!Array.isArray(obj.deletions) || obj.deletions.some((d) => typeof d !== 'string'))
  ) {
    throw Object.assign(new Error('Sync push "deletions" must be an array of session ID strings'), {
      statusCode: 400,
    });
  }
  for (let i = 0; i < obj.patches.length; i++) {
    const patch = obj.patches[i];
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
    const rawOrigin = (patch as { origin?: unknown }).origin;
    if (rawOrigin === undefined) continue;
    if (!rawOrigin || typeof rawOrigin !== 'object' || Array.isArray(rawOrigin)) {
      throw Object.assign(
        new Error(`Invalid sync push patches[${i}].origin: must be an object`),
        { statusCode: 400 },
      );
    }
    const originObj = rawOrigin as Record<string, unknown>;
    if (Object.hasOwn(originObj, 'parent') && originObj.parent !== undefined) {
      try {
        validateUsfOriginParent(originObj.parent, `patches[${i}].origin.parent`);
      } catch (err) {
        throw Object.assign(
          err instanceof Error ? err : new Error(String(err)),
          { statusCode: 400 },
        );
      }
    }
  }
  return {
    patches: obj.patches as SyncSessionPatch[],
    ...(obj.deletions ? { deletions: obj.deletions as string[] } : {}),
  };
}

function isCasTurnInput(entry: SyncTurnInput): entry is { readonly cas_ref: SyncCasTurnRef } {
  return (
    entry !== null
    && typeof entry === 'object'
    && Object.hasOwn(entry, 'cas_ref')
    && !Object.hasOwn(entry, 'items')
  );
}

function isRefTurnInput(entry: SyncTurnInput): entry is { readonly ref: string } {
  return (
    entry !== null
    && typeof entry === 'object'
    && Object.hasOwn(entry, 'ref')
    && !Object.hasOwn(entry, 'items')
  );
}

function targetStoredSessionIdFor(
  rawSessionId: string,
  authenticatedMachineId: string,
  serverMachineId: string,
): { readonly storedSessionId: string; readonly isRemoteMachine: boolean } {
  if (authenticatedMachineId === serverMachineId) {
    return { storedSessionId: rawSessionId, isRemoteMachine: false };
  }
  const prefix = `${authenticatedMachineId}@`;
  const storedSessionId =
    rawSessionId.startsWith(prefix) && rawSessionId.length > prefix.length
      ? rawSessionId
      : `${prefix}${rawSessionId}`;
  return { storedSessionId, isRemoteMachine: true };
}

function readCurrentTurnIds(
  db: SqliteDb,
  storedSessionId: string,
  headsCache: SessionHeadsLru,
): readonly string[] {
  const cached = headsCache.get(storedSessionId);
  if (cached !== undefined) return cached;
  const row = db
    .prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?')
    .get(storedSessionId);
  if (!row || typeof row.turn_ids_json !== 'string') {
    return [];
  }
  try {
    const parsed = JSON.parse(row.turn_ids_json) as unknown;
    if (Array.isArray(parsed) && parsed.every((id) => typeof id === 'string')) {
      headsCache.set(storedSessionId, parsed);
      return parsed;
    }
  } catch {
    // Fall back to empty turn list if manifest is unreadable.
  }
  return [];
}

export type PreverifiedCasTurnOutcome =
  | { readonly kind: 'ok'; readonly record: CasBlobRecord; readonly turn: UsfTurn }
  | { readonly kind: 'missing'; readonly sha256: string }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Resolve, inflate (bounded by `MAX_USF_TURN_DECOMPRESSED_BYTES`), and JCS-verify
 * all `cas_ref` entries across a batch of `SyncPushRequest`s OUTSIDE `writer.lock.sqlite`
 * so multi-megabyte decompression and hashing never hold the SQLite write lock.
 */
export function preverifySyncPushCasTurns(
  requests: readonly SyncPushRequest[],
  blobsDir: string,
): Map<string, PreverifiedCasTurnOutcome> {
  const verified = new Map<string, PreverifiedCasTurnOutcome>();
  for (const req of requests) {
    for (const patch of req.patches) {
      if (!patch || !Array.isArray(patch.turns)) continue;
      for (const entry of patch.turns) {
        if (!isCasTurnInput(entry)) continue;
        const ref = entry.cas_ref;
        const cacheKey = `${ref.sha256}:${ref.turn_id}`;
        if (verified.has(cacheKey)) continue;
        const found = hasCasBlob(blobsDir, ref.sha256);
        if (!found) {
          verified.set(cacheKey, { kind: 'missing', sha256: ref.sha256 });
          continue;
        }
        try {
          const compressed = readCasBlobBytes(blobsDir, ref.sha256, found.codec);
          const turn = decodeUsfTurnPayload(compressed, found.codec);
          const computedTurnId = computeUsfTurnId(turn, 'local');
          if (computedTurnId !== ref.turn_id || turn.id !== ref.turn_id) {
            verified.set(cacheKey, {
              kind: 'error',
              message: `CAS turn digest mismatch for "${ref.turn_id}" (computed "${computedTurnId}")`,
            });
            continue;
          }
          verified.set(cacheKey, { kind: 'ok', record: found, turn });
        } catch (err) {
          verified.set(cacheKey, {
            kind: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
  return verified;
}

/**
 * Apply one `SyncPushRequest` inside the caller's active Group Commit write transaction,
 * isolating each session patch inside its own SQLite `SAVEPOINT`.
 */
export function applySyncPushBatchInTransaction(
  db: SqliteDb,
  request: SyncPushRequest,
  context: {
    readonly authenticatedMachineId: string;
    readonly authenticatedMachineName: string;
    readonly serverMachineId: string;
    readonly blobsDir: string;
    readonly codec?: UsfCompressionCodec;
    readonly headsCache: SessionHeadsLru;
    readonly savepointPrefix?: string;
    readonly preverifiedCasTurns?: ReadonlyMap<string, PreverifiedCasTurnOutcome>;
  },
): SyncPushResponse {
  const results: SyncPushSessionResult[] = [];
  const codec = context.codec ?? preferredUsfCodec();
  const spBase = (context.savepointPrefix ?? 'sp_sync').replace(/[^A-Za-z0-9_]/g, '_');

  for (let idx = 0; idx < request.patches.length; idx++) {
    const patch = request.patches[idx]!;
    if (!patch || typeof patch !== 'object' || typeof patch.session_id !== 'string' || !patch.session_id.trim()) {
      results.push({
        session_id: String((patch as { session_id?: unknown } | null)?.session_id ?? ''),
        ok: false,
        code: 'invalid_patch',
        message: 'Patch requires a non-empty session_id',
      });
      continue;
    }

    const { storedSessionId, isRemoteMachine } = targetStoredSessionIdFor(
      patch.session_id,
      context.authenticatedMachineId,
      context.serverMachineId,
    );
    const currentTurnIds = readCurrentTurnIds(db, storedSessionId, context.headsCache);
    const currentHead = computeUsfHeadId(currentTurnIds);

    if (patch.mode === 'patch') {
      if (
        patch.previous_head !== currentHead
        || !Number.isInteger(patch.replace_from)
        || patch.replace_from < 0
        || patch.replace_from > currentTurnIds.length
      ) {
        results.push({
          session_id: patch.session_id,
          ok: false,
          code: 'previous_head_not_found',
          current_head: currentHead,
          known_turn_ids: currentTurnIds,
        });
        continue;
      }
    } else if (patch.mode !== 'envelope') {
      const unknownPatch = patch as { session_id: string; mode?: unknown };
      results.push({
        session_id: unknownPatch.session_id,
        ok: false,
        code: 'invalid_patch',
        message: `Unsupported patch mode "${String(unknownPatch.mode)}"`,
      });
      continue;
    }

    // Resolve any CAS turn references before touching SQLite tables.
    const missingBlobs: string[] = [];
    const casBlobs = new Map<string, CasBlobRecord>();
    const resolvedPatchTurns: UsfTurnInput[] = [];
    let casError: string | null = null;

    for (const entry of patch.turns ?? []) {
      if (isCasTurnInput(entry)) {
        const ref = entry.cas_ref;
        const pre = context.preverifiedCasTurns?.get(`${ref.sha256}:${ref.turn_id}`);
        if (pre) {
          if (pre.kind === 'missing') {
            missingBlobs.push(pre.sha256);
            continue;
          }
          if (pre.kind === 'error') {
            casError = pre.message;
            break;
          }
          casBlobs.set(pre.turn.id, pre.record);
          resolvedPatchTurns.push(pre.turn);
          continue;
        }
        const found = hasCasBlob(context.blobsDir, ref.sha256);
        if (!found) {
          missingBlobs.push(ref.sha256);
          continue;
        }
        try {
          const compressed = readCasBlobBytes(context.blobsDir, ref.sha256, found.codec);
          const turn = decodeUsfTurnPayload(compressed, found.codec);
          const computedTurnId = computeUsfTurnId(turn, 'local');
          if (computedTurnId !== ref.turn_id || turn.id !== ref.turn_id) {
            casError = `CAS turn digest mismatch for "${ref.turn_id}" (computed "${computedTurnId}")`;
            break;
          }
          casBlobs.set(turn.id, found);
          resolvedPatchTurns.push(turn);
        } catch (err) {
          casError = err instanceof Error ? err.message : String(err);
          break;
        }
      } else if (isRefTurnInput(entry)) {
        resolvedPatchTurns.push({ ref: entry.ref });
      } else {
        resolvedPatchTurns.push(entry);
      }
    }

    if (missingBlobs.length > 0) {
      results.push({
        session_id: patch.session_id,
        ok: false,
        code: 'missing_cas_blobs',
        missing_blobs: [...new Set(missingBlobs)],
      });
      continue;
    }
    if (casError !== null) {
      results.push({
        session_id: patch.session_id,
        ok: false,
        code: 'invalid_patch',
        message: casError,
      });
      continue;
    }

    let validatedParent: UsfOriginParent | undefined;
    if (patch.origin !== undefined) {
      if (!patch.origin || typeof patch.origin !== 'object' || Array.isArray(patch.origin)) {
        results.push({
          session_id: patch.session_id,
          ok: false,
          code: 'invalid_patch',
          message: 'Invalid patch.origin: must be an object',
        });
        continue;
      }
      if (Object.hasOwn(patch.origin, 'parent') && patch.origin.parent !== undefined) {
        try {
          validatedParent = validateUsfOriginParent(patch.origin.parent, 'patch.origin.parent');
        } catch (err) {
          results.push({
            session_id: patch.session_id,
            ok: false,
            code: 'invalid_patch',
            message: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
      }
    }

    const fullTurns: UsfTurnInput[] =
      patch.mode === 'patch'
        ? [
            ...currentTurnIds.slice(0, patch.replace_from).map((ref) => ({ ref })),
            ...resolvedPatchTurns,
          ]
        : resolvedPatchTurns;

    const envelope: UsfEnvelope = {
      origin: {
        machine_id: context.authenticatedMachineId,
        machine_name: patch.origin?.machine_name?.trim() || context.authenticatedMachineName,
        ...(patch.origin?.source_ref ? { source_ref: patch.origin.source_ref } : {}),
        ...(validatedParent ? { parent: validatedParent } : {}),
      },
      ...(patch.workspace ? { workspace: patch.workspace } : {}),
      session: {
        usf: USF_VERSION,
        id: patch.session_id,
        harness: patch.harness,
        ...(patch.title ? { title: patch.title } : {}),
        ...(patch.started_by === 'agent' ? { started_by: 'agent' as const } : {}),
        turns: fullTurns,
      },
    };

    const spName = `${spBase}_${idx}`;
    db.exec(`SAVEPOINT ${spName}`);
    try {
      const persisted = persistUsf(db, envelope, {
        storeTurns: true,
        codec,
        scopeSessionId: isRemoteMachine ? 'remote-machine' : 'collision',
        ...(isRemoteMachine
          ? {}
          : {
              localMachine: {
                machineId: context.authenticatedMachineId,
                machineName: context.authenticatedMachineName,
              },
            }),
        ...(casBlobs.size > 0 ? { casBlobs } : {}),
        blobsDir: context.blobsDir,
      });

      if (!persisted.ok) {
        db.exec(`ROLLBACK TO ${spName}`);
        db.exec(`RELEASE ${spName}`);
        results.push({
          session_id: patch.session_id,
          ok: false,
          code: 'missing_turn_refs',
          current_head: currentHead,
          known_turn_ids: currentTurnIds,
          missing_turn_refs: persisted.missingTurnRefs,
        });
        continue;
      }

      db.exec(`RELEASE ${spName}`);
      const nextTurnIds = fullTurns.map((entry) =>
        isRefTurnInput(entry) ? entry.ref : entry.id,
      );
      context.headsCache.set(persisted.sessionId, nextTurnIds);
      results.push({
        session_id: patch.session_id,
        stored_session_id: persisted.sessionId,
        ok: true,
        head_id: computeUsfHeadId(nextTurnIds),
        turns_written: persisted.turnsWritten,
        turns_reused: persisted.turnsReused,
        turns_total: persisted.turnsTotal,
      });
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO ${spName}`);
        db.exec(`RELEASE ${spName}`);
      } catch {
        // Outer transaction rollback handles unrecoverable SQLite failure.
      }
      results.push({
        session_id: patch.session_id,
        ok: false,
        code: 'invalid_patch',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const deleted: string[] = [];
  for (const rawDelId of request.deletions ?? []) {
    if (!rawDelId) continue;
    const spDel = `${spBase}_del_${deleted.length}`;
    db.exec(`SAVEPOINT ${spDel}`);
    try {
      const removed = retractUsfSession(db, {
        sessionId: rawDelId,
        machineId: context.authenticatedMachineId,
      });
      db.exec(`RELEASE ${spDel}`);
      if (removed) {
        deleted.push(rawDelId);
        context.headsCache.delete(rawDelId);
        context.headsCache.delete(`${context.authenticatedMachineId}@${rawDelId}`);
      }
    } catch {
      try {
        db.exec(`ROLLBACK TO ${spDel}`);
        db.exec(`RELEASE ${spDel}`);
      } catch {
        // Ignore cleanup failure.
      }
    }
  }

  return { ok: true, results, deleted };
}
