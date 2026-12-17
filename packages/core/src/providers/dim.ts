// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { isAbsolute, normalize, sep } from 'node:path';

import { normalizeObservedCwd, projectSlugFromPath } from '../parsing.ts';
import type { SqliteRow } from '../sqlite-types.ts';
import {
  decodeDimUnitKey,
  dimObservationKey,
  dimObservationProofKey,
  dimSessionId,
  dimUnitKey,
  normalizeDimRoot,
  resolveDimDbPath,
} from './dim-identity.ts';
import { decodeSessionConfig } from './dim-decode.ts';
import { parseDimMessageUuid, projectDimSession } from './dim-project.ts';
import {
  checkCutoverSentinel,
  checkStoreFile,
  defaultOpenDimDatabase,
  openDimSource,
  probeDimSchema,
  readSessionSnapshot,
  readStoreCensus,
  sampleStorePhysicalState,
  type DimDatabaseOpener,
  type StorePhysicalState,
} from './dim-source.ts';
import { RetryableSourceReadError } from './source-read-error.ts';
import type {
  Cursor,
  DiscoverContext,
  IndexUnit,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  TranscriptRecord,
  WatchTarget,
} from './types.ts';

export type { DimDatabaseOpener } from './dim-source.ts';

const PROVIDER_NAME = 'dim';
const DIM_INDEX_VERSION_MARKER = '__dim_canonical_transcript_v1__';
const STORE_GATE_SETTLE_MS = 2000;
const OBSERVATION_PREFIX = '0:0:dim-observation-v1:';
const PROOF_PREFIX = '0:0:dim-observation-proof-v1:';
const SESSION_CURSOR_TAG = ':dim-session-v1:';
const TOMBSTONE_CURSOR = '0:0:dim-session-v1:tombstone';

interface PendingWork {
  id: string;
  revision: number;
  mode: 'replay' | 'reconcile';
}

interface StoreObservationState {
  store: StorePhysicalState & { schema: string };
  inventory: string;
  revision: number;
  observedAtMs: number;
  pending: PendingWork[];
}

interface SessionCursorState {
  mtime?: number;
  revision: number;
  storeIdentity: string;
  schemaHash: string;
  fastFingerprint: string;
  contentDigest: string;
}

type DimUnitMeta =
  | {
      kind: 'dim-observation';
      dbPath: string;
      storeIdentity: string;
      schemaHash: string;
      cursor: string;
    }
  | {
      kind: 'dim-observation-proof';
      dbPath: string;
      cursor: string;
    }
  | {
      kind: 'dim-session';
      dbPath: string;
      rawSessionId: string;
      revision: number;
      storeIdentity: string;
      schemaHash: string;
      fastFingerprint: string;
      mode: 'replay' | 'reconcile';
      priorContentDigest?: string;
      priorMtime?: number;
    }
  | {
      kind: 'dim-tombstone';
      dbPath: string;
      rawSessionId: string;
      storeIdentity: string;
      schemaHash: string;
    };

function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function encodeObservationCursor(obs: StoreObservationState): string {
  return `${OBSERVATION_PREFIX}${JSON.stringify(obs)}`;
}

function decodeObservationCursor(cursor: Cursor): StoreObservationState | null {
  if (typeof cursor !== 'string' || !cursor.startsWith(OBSERVATION_PREFIX)) return null;
  try {
    const parsed = JSON.parse(cursor.slice(OBSERVATION_PREFIX.length)) as Partial<StoreObservationState>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || !parsed.store
      || typeof parsed.store.identity !== 'string'
      || typeof parsed.store.stamp !== 'string'
      || typeof parsed.store.schema !== 'string'
      || typeof parsed.inventory !== 'string'
      || typeof parsed.revision !== 'number'
      || typeof parsed.observedAtMs !== 'number'
      || !Array.isArray(parsed.pending)
    ) {
      return null;
    }
    return parsed as StoreObservationState;
  } catch {
    return null;
  }
}

function encodeSessionCursor(
  activityMs: number,
  eventCount: number,
  state: Omit<SessionCursorState, 'mtime'>,
): string {
  const mtime = Number.isFinite(activityMs) && activityMs > 0 ? Math.floor(activityMs) : 0;
  const count = Number.isFinite(eventCount) && eventCount > 0 ? Math.floor(eventCount) : 0;
  return `${mtime}:${count}${SESSION_CURSOR_TAG}${JSON.stringify(state)}`;
}

function decodeSessionCursor(cursor: Cursor): SessionCursorState | null {
  if (typeof cursor !== 'string') return null;
  const tagIdx = cursor.indexOf(SESSION_CURSOR_TAG);
  if (tagIdx < 3) return null;
  const prefix = cursor.slice(0, tagIdx);
  const parts = prefix.split(':');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]!) || !/^\d+$/.test(parts[1]!)) return null;
  const mtime = Number(parts[0]);
  try {
    const parsed = JSON.parse(cursor.slice(tagIdx + SESSION_CURSOR_TAG.length)) as Partial<SessionCursorState>;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.revision !== 'number'
      || typeof parsed.storeIdentity !== 'string'
      || typeof parsed.schemaHash !== 'string'
      || typeof parsed.fastFingerprint !== 'string'
      || typeof parsed.contentDigest !== 'string'
    ) {
      return null;
    }
    return {
      mtime: Number.isFinite(mtime) ? mtime : 0,
      revision: parsed.revision,
      storeIdentity: parsed.storeIdentity,
      schemaHash: parsed.schemaHash,
      fastFingerprint: parsed.fastFingerprint,
      contentDigest: parsed.contentDigest,
    };
  } catch {
    return null;
  }
}

function pathMatchesStore(changedPaths: readonly string[], dbPath: string): boolean {
  const normalizedDb = normalize(dbPath);
  const normalizedWal = `${normalizedDb}-wal`;
  const normalizedCutover = `${normalizedDb}.migrate-commit`;
  return changedPaths.some((changed) => {
    const candidate = isAbsolute(changed) ? normalize(changed) : normalizedDb;
    return (
      candidate === normalizedDb
      || candidate === normalizedWal
      || candidate === normalizedCutover
      || normalizedDb.startsWith(candidate + sep)
    );
  });
}

function retainAllScoped(ctx: DiscoverContext, dbPath: string): void {
  for (const session of ctx.indexedSessions?.() ?? []) {
    const decoded = decodeDimUnitKey(session.jsonlPath);
    if (decoded && decoded.dbPath === normalize(dbPath)) {
      ctx.retainSession?.(session.sessionId);
    }
  }
}

function scopedIndexedSessions(ctx: DiscoverContext, dbPath: string) {
  const normalizedDb = normalize(dbPath);
  return (ctx.indexedSessions?.() ?? []).filter((session) => {
    const decoded = decodeDimUnitKey(session.jsonlPath);
    return decoded !== null && decoded.dbPath === normalizedDb;
  });
}

function discoverAt(
  dbPath: string,
  ctx: DiscoverContext,
  opener: DimDatabaseOpener,
  now: () => number,
): IndexUnit[] {
  const hinted = ctx.changedPaths !== undefined;
  if (hinted && !pathMatchesStore(ctx.changedPaths!, dbPath)) {
    return [];
  }

  const scoped = scopedIndexedSessions(ctx, dbPath);

  const cutover = checkCutoverSentinel(dbPath);
  if (cutover !== 'missing') {
    ctx.reportIncompleteInventory?.({
      path: dbPath,
      error: cutover === 'present'
        ? 'Dim offline migration cutover in progress (.migrate-commit present)'
        : 'Unable to inspect Dim migration cutover journal',
    });
    retainAllScoped(ctx, dbPath);
    return [];
  }

  const presence = checkStoreFile(dbPath);
  if (presence === 'inaccessible') {
    ctx.reportIncompleteInventory?.({ path: dbPath, error: 'Dim store is not accessible' });
    retainAllScoped(ctx, dbPath);
    return [];
  }
  if (presence === 'missing') {
    if (scoped.length > 0) {
      ctx.reportIncompleteInventory?.({ path: dbPath, error: 'Dim store is unavailable' });
      retainAllScoped(ctx, dbPath);
    }
    return [];
  }

  const db = openDimSource(dbPath, opener);
  if (db === null) {
    ctx.reportIncompleteInventory?.({ path: dbPath, error: 'Dim store is busy or unreadable' });
    retainAllScoped(ctx, dbPath);
    return [];
  }

  try {
    // Trigger SQLite WAL read coordination before sampling physical file stats.
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    const physical = sampleStorePhysicalState(dbPath);
    const observationKey = dimObservationKey(dbPath);
    const priorObs = decodeObservationCursor(ctx.lastCursor(observationKey));
    const currentMs = now();

    // Fast store gate short-circuit: zero session/event SQL when physical state is settled & unchanged.
    if (
      !ctx.force
      && ctx.readMode !== 'strict'
      && !ctx.snapshotRequired
      && !hinted
      && priorObs !== null
      && priorObs.pending.length === 0
      && priorObs.store.identity === physical.identity
      && priorObs.store.stamp === physical.stamp
      && currentMs - priorObs.observedAtMs >= STORE_GATE_SETTLE_MS
    ) {
      const allSettled = scoped.every((s) => {
        const st = decodeSessionCursor(ctx.lastCursor(s.jsonlPath));
        return st !== null && st.revision >= priorObs.revision;
      });
      if (allSettled) return [];
    }

    db.exec('BEGIN');
    try {
      const probe = probeDimSchema(db);
      if (!probe.ok) {
        ctx.reportIncompleteInventory?.({ path: dbPath, error: probe.error });
        retainAllScoped(ctx, dbPath);
        return [];
      }

      const store = { ...physical, schema: probe.schema.schemaHash };
      const census = readStoreCensus(db, probe.schema);

      // Sort leaders (depth 0) before member subagents (depth 1), tie-breaking lexically.
      const depthOf = (id: string, seen = new Set<string>()): number => {
        const entry = census.get(id);
        const leader = entry?.header.leaderSessionId;
        if (!leader || !census.has(leader) || seen.has(leader)) return 0;
        seen.add(leader);
        return depthOf(leader, seen) + 1;
      };
      const sortedEntries = [...census.values()].sort(
        (a, b) => depthOf(a.header.sessionId) - depthOf(b.header.sessionId)
          || (a.header.sessionId < b.header.sessionId ? -1 : a.header.sessionId > b.header.sessionId ? 1 : 0),
      );

      const inventory = sha256Text(
        JSON.stringify(sortedEntries.map(e => [e.header.sessionId, e.fastFingerprint])),
      );

      const states = new Map<string, SessionCursorState | null>(
        sortedEntries.map(e => [e.header.sessionId, decodeSessionCursor(ctx.lastCursor(dimUnitKey(dbPath, e.header.sessionId)))]),
      );

      const storeChanged = priorObs === null
        || priorObs.store.identity !== store.identity
        || priorObs.store.stamp !== store.stamp
        || priorObs.store.schema !== store.schema;
      const observationChanged = priorObs === null || priorObs.inventory !== inventory || storeChanged;

      const revisionFloor = [...states.values()].reduce(
        (max, st) => Math.max(max, st?.revision ?? 0),
        priorObs?.revision ?? 0,
      );
      const revision = revisionFloor + (observationChanged ? 1 : 0);

      const unexplainedWrite = priorObs !== null
        && priorObs.inventory === inventory
        && priorObs.store.identity === store.identity
        && priorObs.store.schema === store.schema
        && priorObs.store.stamp !== store.stamp;

      const pending = new Map<string, PendingWork>();
      for (const work of priorObs?.pending ?? []) {
        if (census.has(work.id) && (states.get(work.id)?.revision ?? 0) < work.revision) {
          pending.set(work.id, work);
        }
      }

      const units: IndexUnit[] = [];
      const liveSessionIds = new Set<string>();
      const liveUnitKeys = new Set<string>();
      const changedRawIds = new Set<string>();

      for (const entry of sortedEntries) {
        const rawId = entry.header.sessionId;
        const sessionId = dimSessionId(rawId, dbPath);
        const key = dimUnitKey(dbPath, rawId);
        liveSessionIds.add(sessionId);
        liveUnitKeys.add(key);

        const cfg = decodeSessionConfig(entry.header.config);
        const isMember = entry.header.leaderSessionId !== null || cfg.collaborationRole === 'member';
        const state = states.get(rawId) ?? null;
        const replaced = state !== null
          && (state.storeIdentity !== store.identity || state.schemaHash !== store.schema);
        const outstanding = pending.get(rawId);

        let changed = ctx.force === true
          || state === null
          || replaced
          || state.fastFingerprint !== entry.fastFingerprint
          || outstanding?.mode === 'replay';
        let reconcile = !changed && (
          unexplainedWrite
          || outstanding?.mode === 'reconcile'
          || priorObs === null
        );

        // Leader replay retracts subagents WHERE session_id = leader (persist.ts:237):
        // force live members to replay right after so SubagentRecord is repopulated.
        if (entry.header.leaderSessionId !== null && changedRawIds.has(entry.header.leaderSessionId)) {
          changed = true;
          reconcile = false;
        }

        if (!changed && !reconcile) continue;
        changedRawIds.add(rawId);
        const mode: 'replay' | 'reconcile' = reconcile ? 'reconcile' : 'replay';
        pending.set(rawId, { id: rawId, revision, mode });

        const cwd = normalizeObservedCwd(
          entry.header.worktreeSourceCwd ?? cfg.cwd ?? entry.header.catalogCwd,
        );
        units.push({
          key,
          sessionId,
          project: projectSlugFromPath(cwd) ?? undefined,
          isSubagent: isMember || undefined,
          agentId: isMember ? sessionId : undefined,
          ...(reconcile ? {} : { retractSessionIds: [sessionId] }),
          meta: {
            kind: 'dim-session',
            dbPath,
            rawSessionId: rawId,
            revision,
            storeIdentity: store.identity,
            schemaHash: store.schema,
            fastFingerprint: entry.fastFingerprint,
            mode,
            ...(reconcile && state ? { priorContentDigest: state.contentDigest, priorMtime: state.mtime ?? 0 } : {}),
          } satisfies DimUnitMeta,
        });
      }

      // Verified tombstones for previously indexed sessions missing from the complete census.
      for (const indexed of scoped) {
        if (liveSessionIds.has(indexed.sessionId) || liveUnitKeys.has(indexed.jsonlPath)) continue;
        const decoded = decodeDimUnitKey(indexed.jsonlPath);
        if (!decoded || dimSessionId(decoded.nativeId, dbPath) !== indexed.sessionId) continue;
        units.push({
          key: indexed.jsonlPath,
          sessionId: indexed.sessionId,
          retractSessionIds: [indexed.sessionId],
          meta: {
            kind: 'dim-tombstone',
            dbPath,
            rawSessionId: decoded.nativeId,
            storeIdentity: store.identity,
            schemaHash: store.schema,
          } satisfies DimUnitMeta,
        });
      }

      const nextObservation: StoreObservationState = {
        store,
        inventory,
        revision,
        observedAtMs: observationChanged ? currentMs : (priorObs?.observedAtMs ?? currentMs),
        pending: [...pending.values()],
      };
      const observationCursor = encodeObservationCursor(nextObservation);
      const needsObservation = observationChanged || units.length > 0 || (priorObs !== null && priorObs.pending.length > 0);
      if (needsObservation) {
        const proofKey = dimObservationProofKey(dbPath);
        const proofCursor = `${PROOF_PREFIX}${sha256Text(observationCursor)}`;
        for (const unit of units) {
          unit.requiresCursors = [{ key: proofKey, cursor: proofCursor }];
        }
        units.unshift({
          key: proofKey,
          sessionId: '',
          requiresCursors: [{ key: observationKey, cursor: observationCursor }],
          meta: { kind: 'dim-observation-proof', dbPath, cursor: proofCursor } satisfies DimUnitMeta,
        });
        units.unshift({
          key: observationKey,
          sessionId: '',
          meta: {
            kind: 'dim-observation',
            dbPath,
            storeIdentity: store.identity,
            schemaHash: store.schema,
            cursor: observationCursor,
          } satisfies DimUnitMeta,
        });
      }

      return units;
    } finally {
      db.exec('COMMIT');
    }
  } catch (error) {
    ctx.reportIncompleteInventory?.({
      path: dbPath,
      error: error instanceof Error ? error.message : String(error),
    });
    retainAllScoped(ctx, dbPath);
    return [];
  } finally {
    db.close();
  }
}

function* parseUnit(
  unit: IndexUnit,
  opener: DimDatabaseOpener,
): Generator<TranscriptRecord, Cursor> {
  const meta = unit.meta as DimUnitMeta | undefined;
  if (!meta) return null;

  if (meta.kind === 'dim-observation-proof') {
    if (
      unit.sessionId !== ''
      || unit.key !== dimObservationProofKey(meta.dbPath)
      || !/^0:0:dim-observation-proof-v1:[a-f0-9]{64}$/.test(meta.cursor)
    ) {
      throw new Error('dim: invalid observation proof');
    }
    if (checkCutoverSentinel(meta.dbPath) !== 'missing') {
      throw new RetryableSourceReadError(meta.dbPath, 'dim: offline migration cutover in progress');
    }
    return meta.cursor;
  }

  if (checkCutoverSentinel(meta.dbPath) !== 'missing') {
    throw new RetryableSourceReadError(meta.dbPath, 'dim: offline migration cutover in progress');
  }

  const db = openDimSource(meta.dbPath, opener);
  if (db === null) {
    throw new RetryableSourceReadError(meta.dbPath, `dim: source database is busy or unreadable: ${meta.dbPath}`);
  }

  try {
    // Coordinate WAL read visibility before sampling physical file identity/stamp.
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    const physical = sampleStorePhysicalState(meta.dbPath);

    db.exec('BEGIN');
    try {
      const probe = probeDimSchema(db);
      if (!probe.ok) {
        throw new RetryableSourceReadError(meta.dbPath, `dim: ${probe.error}`);
      }
      if (physical.identity !== meta.storeIdentity || probe.schema.schemaHash !== meta.schemaHash) {
        throw new RetryableSourceReadError(meta.dbPath, 'dim: source store replaced or schema changed before parse');
      }

      if (meta.kind === 'dim-observation') {
        if (unit.key !== dimObservationKey(meta.dbPath) || unit.sessionId !== '') {
          throw new Error('dim: invalid observation identity');
        }
        return meta.cursor;
      }

      if (meta.kind === 'dim-tombstone') {
        const stillThere = db.prepare('SELECT 1 FROM agent_sessions WHERE session_id = ? LIMIT 1')
          .get(meta.rawSessionId);
        if (stillThere !== undefined) {
          throw new RetryableSourceReadError(meta.dbPath, `dim: session still present during tombstone parse: ${meta.rawSessionId}`);
        }
        if (checkCutoverSentinel(meta.dbPath) !== 'missing') {
          throw new RetryableSourceReadError(meta.dbPath, 'dim: offline migration cutover started during tombstone verification');
        }
        if (sampleStorePhysicalState(meta.dbPath).stamp !== physical.stamp) {
          throw new RetryableSourceReadError(meta.dbPath, 'dim: source store changed during tombstone verification');
        }
        return TOMBSTONE_CURSOR;
      }

      const snapshot = readSessionSnapshot(db, probe.schema, meta.rawSessionId);
      if (snapshot === null) {
        throw new RetryableSourceReadError(meta.dbPath, `dim: session vanished before parse: ${meta.rawSessionId}`);
      }

      const cursorPayload = {
        revision: meta.revision,
        storeIdentity: meta.storeIdentity,
        schemaHash: meta.schemaHash,
        fastFingerprint: meta.fastFingerprint,
        contentDigest: snapshot.contentDigest,
      };

      if (meta.mode === 'reconcile' && meta.priorContentDigest === snapshot.contentDigest) {
        // Content verified unchanged under reconcile mode: advance cursor without retracting or rewriting rows.
        const preservedMtime = Math.max(
          snapshot.header.catalogUpdatedAtMs ?? 0,
          snapshot.header.createdAtMs,
          meta.priorMtime ?? 0,
        );
        return encodeSessionCursor(preservedMtime, snapshot.events.length, cursorPayload);
      }

      if (meta.mode === 'reconcile') {
        // Reconcile mode detected an equal-length or in-place mutation: retract stale rows before full replay.
        yield { kind: 'delete-session', sessionId: unit.sessionId };
      }

      const projected = projectDimSession(snapshot, unit.sessionId, unit.key, meta.dbPath, false);
      const activityMs = projected.endedAtMs ?? snapshot.header.catalogUpdatedAtMs ?? snapshot.header.createdAtMs;
      yield* projected.records;
      return encodeSessionCursor(activityMs, snapshot.events.length, cursorPayload);
    } finally {
      db.exec('COMMIT');
    }
  } catch (error) {
    if (error instanceof RetryableSourceReadError) throw error;
    throw new RetryableSourceReadError(
      meta.dbPath,
      `dim: read failed during parse: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    db.close();
  }
}

function readRawRecord(input: RawLookup, dbPath: string, opener: DimDatabaseOpener): RawRecord | null {
  if (input.source !== PROVIDER_NAME) return null;
  const jsonlPath = typeof input.session?.jsonl_path === 'string' ? input.session.jsonl_path : null;
  if (!jsonlPath) return null;
  const decodedUnit = decodeDimUnitKey(jsonlPath);
  if (!decodedUnit || decodedUnit.dbPath !== dbPath) return null;

  const expectedSessionId = dimSessionId(decodedUnit.nativeId, decodedUnit.dbPath);
  const parsedUuid = parseDimMessageUuid(input.messageUuid);
  if (!parsedUuid || parsedUuid.sessionId !== expectedSessionId) return null;

  if (checkCutoverSentinel(decodedUnit.dbPath) !== 'missing') return null;
  if (checkStoreFile(decodedUnit.dbPath) !== 'present') return null;

  const db = openDimSource(decodedUnit.dbPath, opener);
  if (db === null) return null;

  try {
    db.exec('BEGIN');
    try {
      const probe = probeDimSchema(db);
      if (!probe.ok) return null;
      const snapshot = readSessionSnapshot(db, probe.schema, decodedUnit.nativeId);
      if (!snapshot) return null;
      const projected = projectDimSession(snapshot, expectedSessionId, jsonlPath, decodedUnit.dbPath, true);
      if (!projected.fullTextByUuid.has(input.messageUuid)) return null;

      const rawLoc = projected.rawRowSeqsByUuid.get(input.messageUuid);
      let rawRows: SqliteRow[] = [];
      if (rawLoc && rawLoc.sequences.length > 0) {
        const placeholders = rawLoc.sequences.map(() => '?').join(', ');
        rawRows = db.prepare(
          `SELECT body FROM timeline_events WHERE session_id = ? AND branch_id = ? AND sequence IN (${placeholders}) ORDER BY sequence`,
        ).all(decodedUnit.nativeId, rawLoc.branchId, ...rawLoc.sequences) as SqliteRow[];
      } else {
        rawRows = db.prepare(
          'SELECT body FROM timeline_events WHERE session_id = ? AND branch_id = ? AND sequence <= ? AND last_sequence >= ? ORDER BY sequence',
        ).all(decodedUnit.nativeId, parsedUuid.branchId, parsedUuid.sequence, parsedUuid.sequence) as SqliteRow[];
      }
      const rawText = rawRows.map(r => (typeof r.body === 'string' ? r.body : '')).filter(Boolean).join('\n');
      const messageText = projected.fullTextByUuid.get(input.messageUuid) ?? null;

      return {
        text: rawText || messageText || '',
        totalLength: (rawText || messageText || '').length,
        messageText,
      };
    } finally {
      db.exec('COMMIT');
    }
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export interface DimProviderOptions {
  rootDir?: string;
  homeDir?: string;
  openDatabase?: DimDatabaseOpener;
  /** @internal Exported for tests. */
  now?: () => number;
}

export function createDimProvider({
  rootDir,
  homeDir,
  openDatabase = defaultOpenDimDatabase,
  now = () => Date.now(),
}: DimProviderOptions = {}): ProviderAdapter {
  const resolvedRoot = normalizeDimRoot(rootDir, homeDir);
  const dbPath = resolveDimDbPath(resolvedRoot, homeDir);

  return {
    name: PROVIDER_NAME,
    indexVersionMarker: DIM_INDEX_VERSION_MARKER,
    descriptor: {
      id: PROVIDER_NAME,
      name: 'Dim',
      vendor: 'Arcships',
      defaultRoot: resolvedRoot,
      color: '#ec4899',
    },
    watchTargets(configuredRoot: string): WatchTarget[] {
      const targetDb = resolveDimDbPath(configuredRoot, homeDir);
      return [
        { kind: 'file', path: targetDb },
        { kind: 'file', path: `${targetDb}-wal` },
      ];
    },
    watchHints(unitKey: string): readonly string[] {
      const decoded = decodeDimUnitKey(unitKey);
      if (!decoded || decoded.dbPath !== dbPath) return [];
      return [decoded.dbPath, `${decoded.dbPath}-wal`];
    },
    sessionUnitKey(session) {
      return session.jsonlPath;
    },
    discover(ctx: DiscoverContext): IndexUnit[] {
      return discoverAt(dbPath, ctx, openDatabase, now);
    },
    parse(unit: IndexUnit): Generator<TranscriptRecord, Cursor> {
      return parseUnit(unit, openDatabase);
    },
    raw(input: RawLookup): RawRecord | null {
      return readRawRecord(input, dbPath, openDatabase);
    },
  };
}
