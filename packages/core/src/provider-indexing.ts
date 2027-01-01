// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { readdirSync, statSync, type Dirent } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

import { codexDbId, isCodexCompressedPath, tryRealpath } from './parsing.ts';
import { RetryableSourceReadError } from './providers/source-read-error.ts';
import type { LocalMachineStamp } from './machine-identity.ts';
import { deleteSession, persist } from './persist.ts';
import { getSessionStorageMode, type SessionStorageMode } from './persist-usf.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type {
  Cursor,
  IndexedSession,
  IndexUnit,
  InventoryIssue,
  ProviderAdapter,
} from './providers/types.ts';
import type { SqliteDb, SqliteStatement } from './sqlite-types.ts';
import {
  isLocalBackingPathMissing,
  isProviderTombstoneUnit,
  isSameSessionChildUnit,
  isSessionRootUnit,
  persistSelfContainedUnit,
  retractNestedRunFromSelfContainedSessions,
} from './usf-incremental.ts';

export interface ProviderSessionProvenance extends IndexedSession {
  readonly source: string;
}

export interface StoredProviderState {
  readonly mtime: number;
  readonly linesProcessed: number;
  readonly cursor: Cursor;
  readonly replayRequired: boolean;
}

export interface RetainedSession {
  readonly source: string;
  readonly sessionId: string;
  readonly unitKey: string;
  readonly checkpoint?: StoredProviderState;
  /** The stored transcript path, when the session is retained only because nothing is there now. */
  readonly missingPath?: string;
}

export interface ProviderIndexItem {
  readonly provider: ProviderAdapter;
  readonly unit: IndexUnit;
  readonly cursor: Cursor;
  /** The session was retained because its stored transcript is gone; this unit is at another path. */
  readonly sourceMoved?: boolean;
}

export interface ProviderInventoryIssue extends InventoryIssue {
  readonly provider: string;
}

export type ProviderReadMode = 'normal' | 'strict';

export interface ProviderIndexPlan {
  readonly items: ProviderIndexItem[];
  readonly retainedSessions: readonly RetainedSession[];
  readonly pendingMarkers: ReadonlyMap<string, string>;
  readonly replayKeys: ReadonlyMap<string, readonly string[]>;
  readonly incompleteProviders: ReadonlySet<string>;
  readonly inventoryIssues: readonly ProviderInventoryIssue[];
  /**
   * Known artifacts the adapter version cannot project. These describe content,
   * not inventory: they never withhold a provider marker or a force publish.
   */
  readonly skippedArtifacts: readonly ProviderInventoryIssue[];
  readonly sessionStorageMode?: SessionStorageMode;
  readonly preExistingSelfContainedIds?: ReadonlySet<string>;
  readonly codexMigrationCleanup?: {
    readonly provider: ProviderAdapter;
    readonly inventoryComplete: boolean;
    readonly configuredRoots: readonly string[];
    readonly liveSessionIds: ReadonlySet<string>;
    readonly liveUnitKeys: ReadonlySet<string>;
    readonly retainedSessionIds: ReadonlySet<string>;
    readonly retainedUnitKeys: ReadonlySet<string>;
  };
  readonly localMachine?: LocalMachineStamp;
}

export interface ProviderIndexResult {
  readonly committed: ProviderIndexItem[];
  readonly failedProviders: ReadonlySet<string>;
  readonly failedItems: ProviderIndexItem[];
  /** Committed items whose content was not used, as for `ProviderIndexPlan.skippedArtifacts`. */
  readonly skippedArtifacts: readonly ProviderInventoryIssue[];
  readonly complete: boolean;
  readonly stopped?: { item: ProviderIndexItem; error: unknown };
}

export class ProviderIndexFailure extends Error {
  readonly item: ProviderIndexItem;
  readonly sourceError: unknown;

  constructor(error: unknown, item: ProviderIndexItem) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.item = item;
    this.sourceError = error;
  }
}

// Hot-file seeding for the adaptive watcher (ADR-0009): after a build, the
// most recently written transcripts are the best guess for what is still
// being appended through long-lived descriptors. index_state.mtime holds the
// source file mtime per unit; marker rows carry `__` prefixes and are not
// transcripts. Keep the limit in sync with the watcher's DEFAULT_MAX_HOT_FILES.
//
// Unit keys are not always files: Kimi's key is the session directory, whose
// mtime does not track appends to the wire files inside. Directory keys are
// expanded to the transcripts they contain (bounded, mtime-ranked); missing
// keys are dropped. Both run in the indexer worker, never on the Electron
// main thread. The authoritative wire-layout knowledge lives in the Kimi
// provider (kimi.ts sessionDirectoryFromWirePath and its discover walk) —
// this generic expansion deliberately relies on file mtime instead of
// duplicating that layout logic; if the Kimi wire layout changes, revisit
// both.
const WATCH_HINT_LIMIT = 64;
const HINT_DIRECTORY_FILE_LIMIT = 4;
// Candidates collected before ranking by mtime — a Kimi session dir holds
// several wire files (main + agents), and readdir order says nothing about
// which one is actively appended.
const HINT_DIRECTORY_CANDIDATE_LIMIT = 16;

function expandHintDirectory(dir: string): string[] {
  const candidates: string[] = [];
  const walk = (current: string, depth: number) => {
    if (candidates.length >= HINT_DIRECTORY_CANDIDATE_LIMIT || depth > 4) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (candidates.length >= HINT_DIRECTORY_CANDIDATE_LIMIT) return;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith('.jsonl')) candidates.push(full);
    }
  };
  walk(dir, 0);
  // Rank by file mtime: the actively appended wire (the main one in
  // practice) is the most recently written, while a plain readdir/DFS order
  // would systematically pick stale agent wires first.
  return candidates
    .map((file) => {
      try {
        return { file, mtimeMs: statSync(file).mtimeMs };
      } catch {
        return { file, mtimeMs: 0 };
      }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, HINT_DIRECTORY_FILE_LIMIT)
    .map(({ file }) => file);
}

function isPathWithin(candidatePath: string, rootPath: string): boolean {
  const normalizedCandidate = normalize(resolve(candidatePath));
  const normalizedRoot = normalize(resolve(rootPath));
  if (normalizedCandidate === normalizedRoot) return true;
  const rel = relative(normalizedRoot, normalizedCandidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function buildRetiredHintExclusion(
  db: SqliteDb,
  adapters: readonly ProviderAdapter[],
  retiredAdapters: readonly ProviderAdapter[],
): (key: string) => boolean {
  const retiredByName = new Map(retiredAdapters.map(adapter => [adapter.name, adapter]));
  const activeAdapters = adapters.filter(adapter => adapter.retired !== true);
  const activeSessionPaths = new Set<string>();
  const retiredExactKeys = new Set<string>();
  const retiredSessionDirs: string[] = [];

  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get()) {
    const hasSource = db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'source');
    const sessionRows = db.prepare(
      `SELECT id, ${hasSource ? "COALESCE(source, 'claude')" : "'claude'"} AS source, jsonl_path FROM sessions`,
    ).all();
    for (const row of sessionRows) {
      const source = typeof row.source === 'string' ? row.source : '';
      const jsonlPath = typeof row.jsonl_path === 'string' ? row.jsonl_path : '';
      if (!jsonlPath) continue;
      if (!retiredByName.has(source)) {
        activeSessionPaths.add(jsonlPath);
      }
    }
    for (const row of sessionRows) {
      const id = typeof row.id === 'string' ? row.id : '';
      const source = typeof row.source === 'string' ? row.source : '';
      const jsonlPath = typeof row.jsonl_path === 'string' ? row.jsonl_path : '';
      const adapter = retiredByName.get(source);
      if (!adapter || !jsonlPath) continue;
      if (!activeSessionPaths.has(jsonlPath)) {
        retiredExactKeys.add(jsonlPath);
        if (jsonlPath.endsWith('.jsonl')) {
          retiredSessionDirs.push(jsonlPath.slice(0, -'.jsonl'.length));
        }
      }
      if (id) {
        retiredExactKeys.add(providerSessionUnitKey(adapter, { sessionId: id, jsonlPath }));
      }
    }
  }

  const activeWatchPaths = activeAdapters.flatMap(adapter =>
    adapter.watchTargets(adapter.descriptor.defaultRoot).map(target => target.path),
  );
  const retiredWatchPaths = retiredAdapters.flatMap(adapter =>
    adapter.retiredWatchPaths ?? adapter.watchTargets(adapter.descriptor.defaultRoot).map(target => target.path),
  );

  return (key: string) => {
    if (activeSessionPaths.has(key)) return false;
    if (retiredExactKeys.has(key)) return true;
    for (const dir of retiredSessionDirs) {
      if (key === dir || key.startsWith(`${dir}${sep}`)) return true;
    }
    if (activeWatchPaths.some(activeRoot => isPathWithin(key, activeRoot))) return false;
    return retiredWatchPaths.some(retiredRoot => isPathWithin(key, retiredRoot));
  };
}

export function readRecentTranscriptHints(db: SqliteDb, limit = WATCH_HINT_LIMIT, registry?: ProviderRegistry): string[] {
  const statement = db.prepare(
    "SELECT jsonl_path, cursor FROM index_state WHERE jsonl_path NOT LIKE '\\_\\_%' ESCAPE '\\' ORDER BY mtime DESC",
  );
  // Many session units may expand to one store. Budget after expansion rather
  // than truncating the unit census and starving the next channel. Both runtime
  // bindings stream; all() keeps existing minimal test doubles compatible.
  const rows = statement.iterate ? statement.iterate() : statement.all();
  const hints: string[] = [];
  const seen = new Set<string>();
  const add = (file: string) => {
    if (hints.length >= limit || seen.has(file)) return;
    seen.add(file);
    hints.push(file);
  };
  const adapters = registry?.list() ?? [];
  const retiredAdapters = adapters.filter(provider => provider.retired === true);
  const shouldSkipRetired = retiredAdapters.length > 0
    ? buildRetiredHintExclusion(db, adapters, retiredAdapters)
    : null;
  for (const row of rows) {
    if (hints.length >= limit) break;
    const key = String(row.jsonl_path);
    if (shouldSkipRetired?.(key)) continue;
    const rowCursor = typeof row.cursor === 'string' ? row.cursor : null;
    const providerFiles = adapters.flatMap(provider => provider.watchHints?.(key, rowCursor) ?? []);
    if (providerFiles.length > 0) {
      // An adapter may include a currently absent WAL: polling must also see
      // its creation when the writer resumes without a native notification.
      for (const file of providerFiles) add(file);
      continue;
    }
    let isDirectory: boolean;
    try {
      isDirectory = statSync(key).isDirectory();
    } catch {
      continue; // deleted between build and hint collection
    }
    if (!isDirectory) {
      if (!isCodexCompressedPath(key)) add(key);
      continue;
    }
    for (const file of expandHintDirectory(key)) {
      if (hints.length >= limit) break;
      add(file);
    }
  }
  return hints;
}

function storedState(row: Record<string, unknown>): StoredProviderState {
  return {
    mtime: Number(row.mtime),
    linesProcessed: Number(row.lines_processed),
    cursor: typeof row.cursor === 'string' ? row.cursor : null,
    replayRequired: row.replay_required === 1,
  };
}

export function readProviderIndexState(db: SqliteDb, schema: 'main' | 'previous_obelisk' = 'main'): ReadonlyMap<string, StoredProviderState> {
  if (!db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name='index_state'`).get()) return new Map();
  return new Map(db.prepare(`SELECT * FROM ${schema}.index_state`).all()
    .map(row => [String(row.jsonl_path), storedState(row)]));
}

function checkpointCursor(state: StoredProviderState | undefined): Cursor {
  if (state === undefined) return null;
  return state.cursor ?? `${state.mtime}:${state.linesProcessed}`;
}

// Read for every discovered unit on every refresh, so prepare it once per connection.
const checkpointStatements = new WeakMap<SqliteDb, SqliteStatement>();

function storedCheckpoint(db: SqliteDb, key: string): StoredProviderState | undefined {
  let statement = checkpointStatements.get(db);
  if (statement === undefined) {
    statement = db.prepare('SELECT * FROM index_state WHERE jsonl_path = ?');
    checkpointStatements.set(db, statement);
  }
  const row = statement.get(key);
  return row === undefined ? undefined : storedState(row);
}

export function storedProviderCursor(db: SqliteDb, key: string): Cursor {
  const state = storedCheckpoint(db, key);
  return state?.replayRequired ? null : checkpointCursor(state);
}

/** Committed source evidence remains usable when a later replay is pending. */
export function storedRawCursor(db: SqliteDb, key: string): Cursor {
  return checkpointCursor(storedCheckpoint(db, key));
}

function providerSessionUnitKey(
  provider: ProviderAdapter | undefined,
  session: IndexedSession,
): string {
  return provider?.sessionUnitKey?.(session) ?? session.jsonlPath;
}

export function storedSessionCursor(
  db: SqliteDb,
  registry: ProviderRegistry,
  session: Record<string, unknown> | null,
): Cursor {
  if (typeof session?.jsonl_path !== 'string') return null;
  const source = typeof session.source === 'string' ? session.source : 'claude';
  const unitKey = providerSessionUnitKey(registry.get(source), {
    sessionId: typeof session.id === 'string' ? session.id : '',
    jsonlPath: session.jsonl_path,
  });
  // Both providers verify retained source data even when indexing requires replay.
  return source === 'claude' || source === 'codex'
    ? storedRawCursor(db, unitKey)
    : storedProviderCursor(db, unitKey);
}

const CODEX_TRANSCRIPT_DIR_MEMBER_RE = /(?:^|[/\\])(?:sessions|archived_sessions)[/\\]/;

function isCodexTranscriptDirFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (lower.endsWith('.jsonl') || isCodexCompressedPath(lower))
    && CODEX_TRANSCRIPT_DIR_MEMBER_RE.test(filePath);
}

function isLegacyCodexPhantomSession(
  sessionId: string,
  source: string,
  machineId: string,
  jsonlPath: string,
): boolean {
  return sessionId.startsWith('codex:')
    && source === 'unknown'
    && machineId.length === 0
    && jsonlPath.length > 0
    && !jsonlPath.startsWith('usf://')
    && isCodexTranscriptDirFile(jsonlPath);
}

function hasAnyStoredCodexState(db: SqliteDb): boolean {
  if (db.prepare("SELECT 1 FROM index_state WHERE jsonl_path LIKE '__codex_canonical_transcript_v%' LIMIT 1").get()) {
    return true;
  }
  for (const [table, col] of [
    ['sessions', 'id'],
    ['subagents', 'session_id'],
    ['messages', 'session_id'],
  ] as const) {
    if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table)) continue;
    if (db.prepare(`SELECT 1 FROM ${table} WHERE ${col} LIKE 'codex:%' LIMIT 1`).get()) {
      return true;
    }
  }
  return false;
}

export function classifyUsfSessions(
  db: SqliteDb,
  schema: 'main' | 'previous_obelisk' = 'main',
  options: { readonly localMachineId?: string | null } = {},
): {
  readonly fencedRetained: RetainedSession[];
  readonly liveLocalSelfContained: RetainedSession[];
} {
  const hasUsfSessions = Boolean(
    db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name='usf_sessions'`).get(),
  );
  if (!hasUsfSessions) return { fencedRetained: [], liveLocalSelfContained: [] };
  const hasSessions = Boolean(
    db.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name='sessions'`).get(),
  );
  if (!hasSessions) {
    const fencedRetained = db.prepare(`SELECT session_id FROM ${schema}.usf_sessions`).all().map((row) => ({
      source: 'usf',
      sessionId: String(row.session_id),
      unitKey: `__usf__:${String(row.session_id)}`,
    }));
    return { fencedRetained, liveLocalSelfContained: [] };
  }

  const sessionColumns = new Set(
    db.prepare(`PRAGMA ${schema}.table_info(sessions)`).all().map((column) => String(column.name)),
  );
  const hasSource = sessionColumns.has('source');
  const hasMachineId = sessionColumns.has('machine_id');
  const hasJsonlPath = sessionColumns.has('jsonl_path');

  const rows = db.prepare(`
    SELECT u.session_id AS session_id,
           u.turns_stored AS turns_stored,
           CASE WHEN s.id IS NULL THEN 0 ELSE 1 END AS has_session,
           ${hasSource ? "COALESCE(s.source, 'claude')" : "'claude'"} AS source,
           ${hasMachineId ? 's.machine_id' : 'NULL'} AS machine_id,
           ${hasJsonlPath ? 's.jsonl_path' : 'NULL'} AS jsonl_path
    FROM ${schema}.usf_sessions u
    LEFT JOIN ${schema}.sessions s ON s.id = u.session_id
  `).all();

  const fencedRetained: RetainedSession[] = [];
  const liveLocalSelfContained: RetainedSession[] = [];

  for (const row of rows) {
    const sessionId = String(row.session_id);
    const entry: RetainedSession = {
      source: String(row.source),
      sessionId,
      unitKey: `__usf__:${sessionId}`,
    };
    const hasSession = Number(row.has_session) === 1;
    const turnsStored = Number(row.turns_stored) === 1;
    const machineId = typeof row.machine_id === 'string' ? row.machine_id : '';
    const jsonlPath = typeof row.jsonl_path === 'string' ? row.jsonl_path : '';
    const isForeignMachine =
      machineId.length > 0 && machineId !== (options.localMachineId ?? '');

    if (isLegacyCodexPhantomSession(sessionId, String(row.source), machineId, jsonlPath)) {
      continue;
    }

    if (
      !hasSession
      || !turnsStored
      || isForeignMachine
      || jsonlPath.length === 0
      || jsonlPath.startsWith('usf://')
    ) {
      fencedRetained.push(entry);
    } else if (isLocalBackingPathMissing(jsonlPath)) {
      fencedRetained.push({ ...entry, missingPath: jsonlPath });
    } else {
      liveLocalSelfContained.push(entry);
    }
  }

  return { fencedRetained, liveLocalSelfContained };
}

export function readUsfRetainedSessions(
  db: SqliteDb,
  schema: 'main' | 'previous_obelisk' = 'main',
  options: { readonly localMachineId?: string | null } = {},
): RetainedSession[] {
  return classifyUsfSessions(db, schema, options).fencedRetained;
}

export function readProviderSessionProvenance(
  db: SqliteDb,
  schema: 'main' | 'previous_obelisk' = 'main',
  options: { readonly localMachineId?: string | null } = {},
): ProviderSessionProvenance[] {
  const members = new Map<string, string[]>();
  const links = new Map<string, Set<string>>();
  const columns = new Set(db.prepare(`PRAGMA ${schema}.table_info(subagents)`).all().map(row => row.name));
  if (columns.size > 0) {
    // Upserting the child preserves its parent tool link. Only classify the
    // link as pending when there is no independent child contribution.
    // Old snapshots without this evidence keep all members protected.
    const canCheckLinks = ['parent_tool_use_id', 'duration_ms', 'total_tokens'].every(name => columns.has(name))
      && db.prepare(`PRAGMA ${schema}.table_info(messages)`).all().some(row => row.name === 'agent_id');
    const linkOnly = canCheckLinks ? `CASE
      WHEN s.parent_tool_use_id IS NOT NULL AND s.duration_ms IS NULL AND s.total_tokens IS NULL
      THEN NOT EXISTS (SELECT 1 FROM ${schema}.messages m WHERE m.agent_id = s.agent_id)
      ELSE 0 END` : '0';
    for (const row of db.prepare(`SELECT s.session_id, s.agent_id, ${linkOnly} AS link_only FROM ${schema}.subagents s`).all()) {
      if (typeof row.session_id !== 'string' || typeof row.agent_id !== 'string') continue;
      const ids = members.get(row.session_id) ?? [];
      ids.push(row.agent_id);
      members.set(row.session_id, ids);
      if (row.link_only) {
        const pending = links.get(row.session_id) ?? new Set<string>();
        pending.add(row.agent_id);
        links.set(row.session_id, pending);
      }
    }
  }
  const hasSource = db.prepare(`PRAGMA ${schema}.table_info(sessions)`).all().some(column => column.name === 'source');
  const fencedIds = new Set(readUsfRetainedSessions(db, schema, options).map((session) => session.sessionId));
  return db.prepare(`
    SELECT id, jsonl_path, ${hasSource ? "COALESCE(source, 'claude')" : "'claude'"} AS source
    FROM ${schema}.sessions
    WHERE jsonl_path IS NOT NULL
      AND jsonl_path != ''
  `).all()
    .filter((row) => !fencedIds.has(String(row.id)))
    .map((row) => ({
      source: String(row.source),
      sessionId: String(row.id),
      jsonlPath: String(row.jsonl_path),
      memberSessionIds: members.get(String(row.id)) ?? [],
      linkOnlyMemberSessionIds: links.get(String(row.id)),
    }));
}

export function createProviderIndexPlan(
  db: SqliteDb,
  registry: ProviderRegistry,
  {
    force = false,
    allowMarkerReplay = true,
    changedPaths,
    priorSessions,
    priorUsfSessions,
    priorLiveLocalSelfContained,
    priorIndexState,
    readMode = 'normal',
    sessionStorageMode = 'external',
    localMachine,
  }: {
    force?: boolean;
    allowMarkerReplay?: boolean;
    changedPaths?: string[];
    priorSessions?: readonly ProviderSessionProvenance[];
    priorUsfSessions?: readonly RetainedSession[];
    priorLiveLocalSelfContained?: readonly RetainedSession[];
    priorIndexState?: ReadonlyMap<string, StoredProviderState>;
    readMode?: ProviderReadMode;
    sessionStorageMode?: SessionStorageMode;
    localMachine?: LocalMachineStamp;
  } = {},
): ProviderIndexPlan {
  const items: ProviderIndexItem[] = [];
  const retainedSessions: RetainedSession[] = [];
  const pendingMarkers = new Map<string, string>();
  const replayKeys = new Map<string, readonly string[]>();
  const incompleteProviders = new Set<string>();
  const inventoryIssues: ProviderInventoryIssue[] = [];
  const skippedArtifacts: ProviderInventoryIssue[] = [];
  const classifiedUsf = priorUsfSessions
    ? {
        fencedRetained: [...priorUsfSessions],
        liveLocalSelfContained: [...(priorLiveLocalSelfContained ?? [])],
      }
    : classifyUsfSessions(db, 'main', { localMachineId: localMachine?.machineId });
  const preExistingSelfContainedIds = new Set<string>([
    ...classifiedUsf.fencedRetained.map((s) => s.sessionId),
    ...classifiedUsf.liveLocalSelfContained.map((s) => s.sessionId),
  ]);
  const usfSessions = classifiedUsf.fencedRetained;
  const usfManagedIds = new Set(usfSessions.map((session) => session.sessionId));
  const sourceMissing = new Map(
    usfSessions.filter((session) => session.missingPath !== undefined).map((session) => [session.sessionId, session.source]),
  );
  const provenance = (
    priorSessions ?? readProviderSessionProvenance(db, 'main', { localMachineId: localMachine?.machineId })
  )
    .filter((session) => !usfManagedIds.has(session.sessionId));
  // Cache index_state checkpoints for the lifetime of this read-only planning
  // pass: full-inventory scans load the table once instead of issuing tens of
  // thousands of point queries across multi-pass discovery, while incremental
  // changedPaths ticks memoize only the keys actually touched.
  const eagerIndexState = changedPaths === undefined && priorIndexState === undefined
    ? readProviderIndexState(db)
    : undefined;
  const lazyIndexState = eagerIndexState === undefined
    ? new Map<string, StoredProviderState | undefined>()
    : undefined;
  const cachedCheckpoint = (key: string): StoredProviderState | undefined => {
    if (eagerIndexState !== undefined) return eagerIndexState.get(key);
    if (lazyIndexState!.has(key)) return lazyIndexState!.get(key);
    const state = storedCheckpoint(db, key);
    lazyIndexState!.set(key, state);
    return state;
  };
  const cachedProviderCursor = (key: string): Cursor => {
    const state = cachedCheckpoint(key);
    return state?.replayRequired ? null : checkpointCursor(state);
  };
  const previousState = (key: string) => priorIndexState?.get(key) ?? cachedCheckpoint(key);
  if (force) {
    // An adapter may need the checkpoint to recognize the file if it returns to its stored path.
    retainedSessions.push(...usfSessions.map((session) => session.missingPath === undefined
      ? session
      : { ...session, unitKey: session.missingPath, checkpoint: previousState(session.missingPath) }));
  }
  let codexMigrationInfo: {
    provider: ProviderAdapter;
    inventoryComplete: boolean;
    configuredRoots: string[];
  } | null = null;
  for (const provider of registry.list()) {
    const indexedSessions = provenance
      .filter((session) => session.source === provider.name)
      .map(({ sessionId, jsonlPath, memberSessionIds, linkOnlyMemberSessionIds }) => ({
        sessionId, jsonlPath, memberSessionIds, linkOnlyMemberSessionIds,
      }));
    const marker = provider.indexVersionMarker;
    const markerMissing =
      allowMarkerReplay
      && marker !== undefined
      && cachedCheckpoint(marker) === undefined;
    const hasProviderData = indexedSessions.length > 0
      || (provider.name === 'codex' && markerMissing && hasAnyStoredCodexState(db));
    const fullReindex = force || (markerMissing && hasProviderData);
    if (markerMissing && indexedSessions.length > 0) {
      replayKeys.set(provider.name, [
        ...new Set(indexedSessions.map((session) => providerSessionUnitKey(provider, session))),
      ]);
    }
    let inventoryComplete = true;
    let reportedIssue: InventoryIssue | undefined;
    const retainedIds = new Set<string>();
    const units = provider.discover({
      force,
      readMode,
      snapshotRequired: fullReindex,
      previousCursor: key => checkpointCursor(previousState(key)),
      retainSession: id => retainedIds.add(id),
      lastCursor: fullReindex ? () => null : cachedProviderCursor,
      changedPaths: fullReindex ? undefined : changedPaths,
      indexedSessions: () => indexedSessions,
      reportIncompleteInventory: (issue) => {
        inventoryComplete = false;
        reportedIssue ??= issue;
      },
      reportSkippedArtifact: (issue) => {
        if (issue === undefined) return;
        skippedArtifacts.push({ ...issue, provider: provider.name });
      },
    });
    const retainedGroups = new Set(units.filter(unit => unit.atomicGroup !== undefined
      && (retainedIds.has(unit.sessionId) || unit.retractSessionIds?.some(id => retainedIds.has(id))))
      .map(unit => unit.atomicGroup!));
    for (const unit of units) {
      if (unit.atomicGroup === undefined || !retainedGroups.has(unit.atomicGroup)) continue;
      retainedIds.add(unit.sessionId);
      for (const id of unit.retractSessionIds ?? []) retainedIds.add(id);
    }
    const historyUnits = units.filter(unit => unit.preserveSessionHistory && unit.sessionId !== '');
    const historyIds = new Set(historyUnits.map(unit => unit.sessionId));
    const stagedIds = new Set<string>();
    for (const session of indexedSessions) {
      if (!retainedIds.has(session.sessionId) && !historyIds.has(session.sessionId)) continue;
      const unitKey = providerSessionUnitKey(provider, session);
      retainedSessions.push({ source: provider.name, sessionId: session.sessionId, unitKey, checkpoint: previousState(unitKey) });
      stagedIds.add(session.sessionId);
    }
    // Older adapters may have stored child rows without ever creating their
    // session row. The readable unit still proves their canonical owner.
    for (const unit of historyUnits) {
      if (stagedIds.has(unit.sessionId)) continue;
      retainedSessions.push({ source: provider.name, sessionId: unit.sessionId, unitKey: unit.key, checkpoint: previousState(unit.key) });
      stagedIds.add(unit.sessionId);
    }
    if (!inventoryComplete) {
      incompleteProviders.add(provider.name);
      inventoryIssues.push({
        provider: provider.name,
        ...(reportedIssue ?? {
          path: provider.descriptor.defaultRoot,
          error: 'Source inventory is incomplete',
        }),
      });
    }
    if (
      !provider.retired
      && marker !== undefined
      && (force || markerMissing)
      && (inventoryComplete || hasProviderData)
    ) {
      pendingMarkers.set(provider.name, marker);
    }
    if (provider.name === 'codex' && !provider.retired && (force || markerMissing) && hasProviderData) {
      const configuredRoots = [
        ...new Set(
          provider
            .watchTargets(provider.descriptor.defaultRoot)
            .map((t) => dirname(t.path)),
        ),
      ];
      codexMigrationInfo = {
        provider,
        inventoryComplete,
        configuredRoots,
      };
    }
    // A retained session whose transcript turns up at another path follows it (ADR-0019).
    // Persisting its root unit decides; files of its subagents wait until the root is settled.
    const movedIds = new Set(
      units
        .filter((unit) => sourceMissing.get(unit.sessionId) === provider.name && isSessionRootUnit(unit))
        .map((unit) => unit.sessionId),
    );
    const orderedUnits = movedIds.size === 0 ? units : [
      ...units.filter((unit) => !movedIds.has(unit.sessionId) || isSessionRootUnit(unit)),
      ...units.filter((unit) => movedIds.has(unit.sessionId) && isSameSessionChildUnit(unit)),
    ];
    for (const unit of orderedUnits) {
      const sourceMoved = movedIds.has(unit.sessionId);
      // A retain decision or USF ownership fence protects the complete canonical
      // session against a local provider emitting a replacement or tombstone.
      if (
        retainedIds.has(unit.sessionId)
        || (usfManagedIds.has(unit.sessionId) && !sourceMoved)
        || unit.retractSessionIds?.some(id => retainedIds.has(id) || usfManagedIds.has(id))
      ) continue;
      items.push({
        provider,
        unit: readMode === 'normal'
          ? unit
          : {
            ...unit,
            meta: {
              ...(unit.meta && typeof unit.meta === 'object' ? unit.meta : {}),
              readMode,
            },
          },
        // A checkpoint left from an earlier stay at this path does not describe the stored rows.
        cursor: fullReindex || sourceMoved ? null : cachedProviderCursor(unit.key),
        ...(sourceMoved ? { sourceMoved } : {}),
      });
    }
  }
  if (force && classifiedUsf.liveLocalSelfContained.length > 0) {
    const discoveredLiveSessionIds = new Set(
      items
        .filter(({ unit }) => unit.sessionId !== '' && !isProviderTombstoneUnit(unit))
        .map(({ unit }) => unit.sessionId),
    );
    const alreadyRetainedIds = new Set(retainedSessions.map((s) => s.sessionId));
    for (const localSc of classifiedUsf.liveLocalSelfContained) {
      if (!discoveredLiveSessionIds.has(localSc.sessionId) && !alreadyRetainedIds.has(localSc.sessionId)) {
        retainedSessions.push(localSc);
        alreadyRetainedIds.add(localSc.sessionId);
      }
    }
  }
  const codexMigrationCleanup = codexMigrationInfo === null
    ? undefined
    : {
        provider: codexMigrationInfo.provider,
        inventoryComplete: codexMigrationInfo.inventoryComplete,
        configuredRoots: codexMigrationInfo.configuredRoots,
        liveSessionIds: new Set(
          items
            .filter(({ provider, unit }) => provider.name === 'codex' && unit.sessionId !== '' && !isProviderTombstoneUnit(unit))
            .map(({ unit }) => unit.sessionId),
        ),
        liveUnitKeys: new Set(
          items
            .filter(({ provider }) => provider.name === 'codex')
            .map(({ unit }) => unit.key),
        ),
        retainedSessionIds: new Set(retainedSessions.map((s) => s.sessionId)),
        retainedUnitKeys: new Set(retainedSessions.map((s) => s.unitKey)),
      };
  return {
    items,
    retainedSessions,
    pendingMarkers,
    replayKeys,
    incompleteProviders,
    inventoryIssues,
    skippedArtifacts,
    sessionStorageMode,
    preExistingSelfContainedIds,
    ...(codexMigrationCleanup ? { codexMigrationCleanup } : {}),
    ...(localMachine ? { localMachine } : {}),
  };
}

function isWithinAnyConfiguredCodexRoot(filePath: string, configuredRoots: readonly string[]): boolean {
  if (configuredRoots.length === 0) return false;
  const realFile = tryRealpath(filePath);
  for (const root of configuredRoots) {
    if (isPathWithin(filePath, root)) return true;
    const realRoot = tryRealpath(root);
    if (realRoot && (isPathWithin(filePath, realRoot) || (realFile !== null && isPathWithin(realFile, realRoot)))) {
      return true;
    }
  }
  return false;
}

function deleteMisparentedCodexHeadlessSession(db: SqliteDb, sessionId: string): void {
  db.prepare('DELETE FROM tool_results WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM tool_calls WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM messages WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM subagents WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM workflow_agents WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM workflows WHERE session_id=?').run(sessionId);
  db.prepare('DELETE FROM summaries WHERE session_id=?').run(sessionId);
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usf_turns'").get()) {
    db.prepare('DELETE FROM usf_turns WHERE session_id=?').run(sessionId);
  }
  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usf_sessions'").get()) {
    db.prepare('DELETE FROM usf_sessions WHERE session_id=?').run(sessionId);
  }
  db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
}

function purgePreExistingCodexTreeDescendantRows(
  db: SqliteDb,
  unit: IndexUnit,
  retainedSessionIds: ReadonlySet<string>,
  localMachineId?: string | null,
): void {
  const meta = unit.meta as {
    kind?: unknown;
    rootScope?: string | null;
    userFork?: boolean;
    members?: readonly { path: string; threadRawId: string }[];
  } | undefined;
  if (meta?.kind !== 'codex-root-tree' || !Array.isArray(meta.members)) return;
  // Before v9 a user fork could be stored as a run in its source session.
  // Retract only the stale run, in the same transaction as the new root.
  if (meta.userFork) {
    const owner = db.prepare(`
      SELECT a.session_id FROM subagents a JOIN sessions s ON s.id = a.session_id
      WHERE a.agent_id = ? AND a.session_id != ? AND s.source = 'codex'
        AND COALESCE(s.machine_id, '') = '' AND s.jsonl_path NOT LIKE 'usf://%'
    `).get(unit.sessionId, unit.sessionId);
    if (typeof owner?.session_id === 'string' && !retainedSessionIds.has(owner.session_id)
      && !retractNestedRunFromSelfContainedSessions(db, unit.sessionId, 'codex').blockedByFence) {
      // Replayed UUIDs can differ after a rollback while the fork was offline.
      const oldMessages = 'SELECT uuid FROM messages WHERE session_id = ? AND agent_id = ?';
      for (const table of ['tool_results', 'tool_calls']) {
        db.prepare(`DELETE FROM ${table} WHERE session_id = ? AND message_uuid IN (${oldMessages})`)
          .run(owner.session_id, owner.session_id, unit.sessionId);
      }
      db.prepare('DELETE FROM messages WHERE session_id = ? AND agent_id = ?')
        .run(owner.session_id, unit.sessionId);
      db.prepare('DELETE FROM subagents WHERE agent_id = ? AND session_id = ?')
        .run(unit.sessionId, owner.session_id);
    }
  }
  const rootScope = typeof meta.rootScope === 'string' && meta.rootScope.length > 0 ? meta.rootScope : null;
  const delIdx = db.prepare('DELETE FROM index_state WHERE jsonl_path = ?');
  for (let i = 1; i < meta.members.length; i++) {
    const m = meta.members[i]!;
    const childSid = codexDbId(m.threadRawId, rootScope);
    if (childSid && childSid !== unit.sessionId && !retainedSessionIds.has(childSid)) {
      const existingOwner = db.prepare('SELECT jsonl_path, machine_id FROM sessions WHERE id = ?').get(childSid);
      const ownerPath = typeof existingOwner?.jsonl_path === 'string' ? existingOwner.jsonl_path : '';
      const ownerMachine = typeof existingOwner?.machine_id === 'string' ? existingOwner.machine_id : '';
      if (!ownerPath.startsWith('usf://') && (ownerMachine.length === 0 || ownerMachine === (localMachineId ?? ''))) {
        deleteMisparentedCodexHeadlessSession(db, childSid);
      }
    }
    delIdx.run(m.path);
    delIdx.run(`__usf_tail__:${m.path}`);
  }
}

function runCodexLegacyMigrationCleanup(
  db: SqliteDb,
  cleanup: NonNullable<ProviderIndexPlan['codexMigrationCleanup']>,
  localMachineId?: string | null,
): void {
  if (!cleanup.inventoryComplete) return;

  const hasSessions = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get());
  const protectedOtherRootSessionIds = new Set<string>();
  const obsoleteSessionIds = new Set<string>();

  if (hasSessions) {
    const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => String(c.name)));
    const hasSource = cols.has('source');
    const hasMachine = cols.has('machine_id');
    const rows = db.prepare(`
      SELECT id,
             jsonl_path,
             ${hasSource ? "COALESCE(source, 'claude')" : "'claude'"} AS source,
             ${hasMachine ? 'machine_id' : 'NULL'} AS machine_id
      FROM sessions
      WHERE id LIKE 'codex:%'
    `).all();
    for (const row of rows) {
      const sid = String(row.id);
      const src = String(row.source);
      const jpath = typeof row.jsonl_path === 'string' ? row.jsonl_path : '';
      const mid = typeof row.machine_id === 'string' ? row.machine_id : '';
      if (cleanup.liveSessionIds.has(sid) || cleanup.retainedSessionIds.has(sid)) continue;
      if (jpath.startsWith('usf://') || (mid.length > 0 && mid !== (localMachineId ?? ''))) {
        protectedOtherRootSessionIds.add(sid);
        continue;
      }
      const inConfiguredRoot = jpath.length === 0 || isWithinAnyConfiguredCodexRoot(jpath, cleanup.configuredRoots);
      if (!inConfiguredRoot) {
        protectedOtherRootSessionIds.add(sid);
        continue;
      }
      if (src === 'codex' || isLegacyCodexPhantomSession(sid, src, mid, jpath)) {
        obsoleteSessionIds.add(sid);
      }
    }
  }

  for (const [table, col] of [
    ['usf_sessions', 'session_id'],
    ['subagents', 'session_id'],
    ['messages', 'session_id'],
  ] as const) {
    if (!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table)) continue;
    for (const row of db.prepare(`SELECT DISTINCT ${col} AS sid FROM ${table} WHERE ${col} LIKE 'codex:%'`).all()) {
      const sid = String(row.sid);
      if (
        !cleanup.liveSessionIds.has(sid)
        && !cleanup.retainedSessionIds.has(sid)
        && !protectedOtherRootSessionIds.has(sid)
      ) {
        obsoleteSessionIds.add(sid);
      }
    }
  }

  for (const sid of obsoleteSessionIds) {
    deleteSession(db, sid);
  }

  if (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='index_state'").get()) {
    const delIdx = db.prepare('DELETE FROM index_state WHERE jsonl_path = ?');
    const idxRows = db.prepare(
      "SELECT jsonl_path FROM index_state WHERE jsonl_path NOT LIKE '\\_\\_%' ESCAPE '\\'",
    ).all();
    for (const row of idxRows) {
      const key = String(row.jsonl_path);
      if (cleanup.liveUnitKeys.has(key) || cleanup.retainedUnitKeys.has(key)) continue;
      if (isCodexTranscriptDirFile(key) && isWithinAnyConfiguredCodexRoot(key, cleanup.configuredRoots)) {
        delIdx.run(key);
        delIdx.run(`__usf_tail__:${key}`);
      }
    }
  }
}

export function indexProviderPlan({
  db,
  plan,
  runTransaction,
  onPersisted = () => {},
  onCommitted = () => {},
  onError,
}: {
  db: SqliteDb;
  plan: ProviderIndexPlan;
  runTransaction: <T>(label: string, work: () => T) => T;
  /** Runs after persist but inside the same transaction, before its commit. */
  onPersisted?: (item: ProviderIndexItem, cursor: Cursor) => void;
  onCommitted?: (item: ProviderIndexItem, cursor: Cursor) => void;
  onError: (error: unknown, item: ProviderIndexItem) => 'skip' | 'stop';
}): ProviderIndexResult {
  const committed: ProviderIndexItem[] = [];
  const failedProviders = new Set<string>();
  const failedItems: ProviderIndexItem[] = [];
  const skippedArtifacts: ProviderInventoryIssue[] = [];
  let replayScheduleCommitted = plan.pendingMarkers.size === 0 && plan.replayKeys.size === 0;
  let codexCleanupCommitted = plan.codexMigrationCleanup === undefined;
  const retainedSessionIdSet = new Set(plan.retainedSessions.map((s) => s.sessionId));
  const batches: ProviderIndexItem[][] = [];
  const grouped = new Map<string, ProviderIndexItem[]>();
  for (const item of plan.items) {
    if (item.unit.atomicGroup === undefined) { batches.push([item]); continue; }
    const key = `${item.provider.name}\0${item.unit.atomicGroup}`;
    let batch = grouped.get(key);
    if (batch === undefined) { batch = []; grouped.set(key, batch); batches.push(batch); }
    batch.push(item);
  }
  for (const batch of batches) {
    const hasTranscript = batch.some(item => item.unit.sessionId !== '');
    let active = batch[0]!;
    let cursors: Cursor[];
    let batchSkipped: ProviderInventoryIssue[] = [];
    try {
      cursors = runTransaction(`provider:${active.provider.name}:${active.unit.atomicGroup ?? active.unit.key}`, () => {
        batchSkipped = [];
        // Replay scheduling and every unit in this publication set roll back
        // together. A BUSY retry runs the entire set again.
        if (!replayScheduleCommitted && hasTranscript) {
          const scheduleReplay = db.prepare('UPDATE index_state SET replay_required = 1 WHERE jsonl_path = ?');
          const keysToReplay = new Set(
            plan.items
              .filter(({ provider, unit }) => unit.sessionId !== '' && plan.pendingMarkers.has(provider.name))
              .map(({ unit }) => unit.key),
          );
          for (const keys of plan.replayKeys.values()) {
            for (const key of keys) keysToReplay.add(key);
          }
          for (const key of keysToReplay) scheduleReplay.run(key);
          writePendingMarkers(db, plan);
        }
        if (!codexCleanupCommitted && batch.some((item) => item.provider.name === 'codex') && plan.codexMigrationCleanup) {
          runCodexLegacyMigrationCleanup(db, plan.codexMigrationCleanup, plan.localMachine?.machineId);
        }
        return batch.map(item => {
          active = item;
          for (const required of item.unit.requiresCursors ?? []) {
            if (storedProviderCursor(db, required.key) !== required.cursor) {
              throw new RetryableSourceReadError(item.unit.key, `Source observation prerequisite was not committed: ${required.key}`);
            }
          }
          if (item.provider.name === 'codex' && item.cursor === null && item.unit.sessionId !== '') {
            purgePreExistingCodexTreeDescendantRows(db, item.unit, retainedSessionIdSet, plan.localMachine?.machineId);
          }
          const preExistingSc = plan.preExistingSelfContainedIds;
          const hasAnySelfContainedContext =
            plan.sessionStorageMode === 'self-contained'
            || (preExistingSc !== undefined && preExistingSc.size > 0);
          const useSelfContained =
            item.unit.sessionId === ''
              ? hasAnySelfContainedContext
              : (
                  plan.sessionStorageMode === 'self-contained'
                  || (preExistingSc?.has(item.unit.sessionId) ?? false)
                  || getSessionStorageMode(db, item.unit.sessionId) === 'self-contained'
                  || (item.unit.retractSessionIds?.some(
                    (id) => (preExistingSc?.has(id) ?? false) || getSessionStorageMode(db, id) === 'self-contained',
                  ) ?? false)
                );
          // Standalone child sessions can carry a dispatch read from a different
          // source snapshot. Do not advance their cursor past a failed parent.
          const child = item.unit.isSubagent && item.unit.agentId === item.unit.sessionId;
          const previous = child && failedItems.length > 0
            ? db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(item.unit.sessionId)
            : undefined;
          const nextCursor = useSelfContained
            ? persistSelfContainedUnit(db, item.provider, item.unit, item.cursor, plan.localMachine, {
                sourceMoved: item.sourceMoved,
                reportSkipped: (error) => {
                  batchSkipped.push({ provider: item.provider.name, path: item.unit.key, error });
                },
              })
            : persist(
                db,
                item.unit,
                item.provider.parse(item.unit, item.cursor),
                plan.localMachine ? { localMachine: plan.localMachine } : {},
              );
          if (child) {
            const link = db.prepare(`
              SELECT sa.session_id, sa.parent_tool_use_id, tc.id AS committed_call
              FROM subagents sa LEFT JOIN tool_calls tc
                ON tc.session_id = sa.session_id AND tc.id = sa.parent_tool_use_id
              WHERE sa.agent_id = ? AND sa.session_id != sa.agent_id
            `).get(item.unit.sessionId);
            // An existing call ID alone doesn't prove ownership: the same call
            // may have been retargeted in the parent transaction that rolled back.
            if (link && failedItems.some(f => f.unit.sessionId === link.session_id)
              && (previous?.parent_tool_use_id != null || link.parent_tool_use_id != null)
              && (previous?.session_id !== link.session_id || previous?.parent_tool_use_id !== link.parent_tool_use_id)) {
              throw new RetryableSourceReadError(item.unit.key, 'Parent dispatch change was not committed');
            }
            if (link?.parent_tool_use_id != null && link.committed_call == null) {
              if (plan.items.some(p => p.unit.sessionId === link.session_id)) {
                throw new RetryableSourceReadError(item.unit.key, 'Parent dispatch moved during indexing');
              }
              // A retained parent may never be scheduled again. Its absent call
              // cannot be recovered by retrying the child; keep only the parent.
              db.prepare('UPDATE subagents SET parent_tool_use_id = NULL WHERE agent_id = ?').run(item.unit.sessionId);
            }
          }
          onPersisted(item, nextCursor);
          return nextCursor;
        });
      });
    } catch (error) {
      for (const item of batch) {
        failedProviders.add(item.provider.name);
        failedItems.push(item);
      }
      if (onError(error, active) === 'stop') {
        return { committed, failedProviders, failedItems, skippedArtifacts, complete: false, stopped: { item: active, error } };
      }
      continue;
    }
    skippedArtifacts.push(...batchSkipped);
    if (hasTranscript) replayScheduleCommitted = true;
    if (batch.some((item) => item.provider.name === 'codex')) codexCleanupCommitted = true;
    for (const [index, item] of batch.entries()) {
      committed.push(item);
      onCommitted(item, cursors[index]!);
    }
  }
  if (!codexCleanupCommitted && plan.codexMigrationCleanup) {
    const cleanupItem: ProviderIndexItem = {
      provider: plan.codexMigrationCleanup.provider,
      unit: { key: plan.codexMigrationCleanup.provider.descriptor.defaultRoot, sessionId: '' },
      cursor: null,
    };
    try {
      runTransaction('provider:codex:v8-cleanup', () => {
        runCodexLegacyMigrationCleanup(db, plan.codexMigrationCleanup!, plan.localMachine?.machineId);
        writePendingMarkers(db, plan);
      });
      codexCleanupCommitted = true;
    } catch (error) {
      failedProviders.add(cleanupItem.provider.name);
      failedItems.push(cleanupItem);
      if (onError(error, cleanupItem) === 'stop') {
        return { committed, failedProviders, failedItems, skippedArtifacts, complete: false, stopped: { item: cleanupItem, error } };
      }
    }
  }
  return {
    committed,
    failedProviders,
    failedItems,
    skippedArtifacts,
    complete: failedItems.length === 0 && plan.incompleteProviders.size === 0,
  };
}

/** Index every planned unit inside a caller-owned transaction, failing as one snapshot. */
export function indexProviderPlanStrict({
  db,
  plan,
  onPersisted = () => {},
  onCommitted = () => {},
}: {
  db: SqliteDb;
  plan: ProviderIndexPlan;
  onPersisted?: (item: ProviderIndexItem, cursor: Cursor) => void;
  onCommitted?: (item: ProviderIndexItem, cursor: Cursor) => void;
}): ProviderIndexResult {
  return indexProviderPlan({
    db,
    plan,
    runTransaction: (_label, work) => work(),
    onPersisted,
    onCommitted,
    onError: (error, item) => {
      throw new ProviderIndexFailure(error, item);
    },
  });
}

/** Write every pending version marker, so the first-unit transaction and finalize share one marker row shape. */
function writePendingMarkers(db: SqliteDb, plan: ProviderIndexPlan): void {
  const write = db.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)',
  );
  const now = Date.now();
  for (const marker of plan.pendingMarkers.values()) write.run(marker, now);
}

export function writeProviderIndexMarkers(
  db: SqliteDb,
  plan: ProviderIndexPlan,
  result: ProviderIndexResult,
): void {
  if (result.stopped !== undefined) return;
  const committed = new Set(result.committed.map(
    (item) => `${item.provider.name}\0${item.unit.key}`,
  ));
  const retry = db.prepare('UPDATE index_state SET replay_required = 1 WHERE jsonl_path = ?');
  for (const session of plan.retainedSessions) {
    if (!committed.has(`${session.source}\0${session.unitKey}`)) retry.run(session.unitKey);
  }
  // A marker records that replay was scheduled. Per-unit cursors record which
  // known sources completed it, so an incomplete inventory retries only the
  // missing or failed sources instead of every readable sibling.
  for (const [provider, keys] of plan.replayKeys) {
    for (const key of keys) {
      if (!committed.has(`${provider}\0${key}`)) retry.run(key);
    }
  }
  for (const item of result.failedItems) {
    if (plan.pendingMarkers.has(item.provider.name) || item.unit.atomicGroup !== undefined) retry.run(item.unit.key);
  }
  writePendingMarkers(db, plan);
}
