// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Cursor-preserving O(delta + |T_affected|) incremental USF folder and
// provenance-aware unit persistence for local `sessionStorageMode = "self-contained"`.

import { statSync } from 'node:fs';
import { dirname } from 'node:path';

import { withTextLimit } from './parsing.ts';
import { decodeStoredUsfTurnRow } from './cas-blobs.ts';
import { deleteSession, persist, redirectSessionMemories } from './persist.ts';
import { getSessionStorageMode, persistUsf } from './persist-usf.ts';
import type { LocalMachineStamp } from './machine-identity.ts';
import { RetryableSourceReadError } from './providers/source-read-error.ts';
import type {
  Cursor,
  IndexedSession,
  IndexUnit,
  MessageRecord,
  MessageTurnDurationRecord,
  ProviderAdapter,
  SessionRecord,
  SubagentRecord,
  ToolCallRecord,
  ToolResultRecord,
  TranscriptRecord,
  WorkflowAgentRecord,
  WorkflowRecord,
} from './providers/types.ts';
import type { SqliteDb, SqliteRow } from './sqlite-types.ts';
import {
  USF_VERSION,
  accumulateRawMaxUsage,
  assembleUsf,
  buildUsfItemsFromRecords,
  clampSubsetUsage,
  computeUsfTurnId,
  isPlainUsfAssistantRecord,
  isUsfTime,
  normalizeUsfCwd,
  parseJsonOrRaw,
  placeUsfItemByTime,
  stateOf,
  toContentParts,
  usfProjectSlugFromPath,
  type UsfAgentRun,
  type UsfAssistantItem,
  type UsfAssistantPart,
  type UsfContent,
  type UsfEnvelope,
  type UsfItem,
  type UsfMainTailCheckpoint,
  type UsfListedRecord,
  type UsfRawUsageAccumulator,
  type UsfRun,
  type UsfRunItem,
  type UsfStreamTailState,
  type UsfToolCallPart,
  type UsfTurn,
  type UsfTurnInput,
  type UsfUserItem,
  type UsfWorkflowRun,
  type UsfWorkspace,
} from './usf.ts';

const COMPOUND_UNIT_PATH_RE = /^(.*?)#(?:ses|session|z|kiro|devin):/;
const TAIL_STATE_PREFIX = '__usf_tail__:';
const MAX_TAIL_UUID_ENTRIES = 256;

function backingPathFromJsonlPath(jsonlPath: string): string {
  const match = COMPOUND_UNIT_PATH_RE.exec(jsonlPath);
  return match ? match[1]! : jsonlPath;
}

export function isLocalBackingPathMissing(jsonlPath: string): boolean {
  const backing = backingPathFromJsonlPath(jsonlPath);
  if (!backing) return true;
  try {
    statSync(backing);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
    if (code === 'ENOENT' && backing.endsWith('.jsonl')) {
      try {
        statSync(`${backing}.zst`);
        return false;
      } catch {
        // Neither plain `.jsonl` nor in-place `.jsonl.zst` archive exists.
      }
    }
    return true;
  }
}

interface StoredUnitTailCheckpoint {
  readonly sessionId: string;
  readonly hasExplicitParents: boolean;
  readonly uuidToItemId: Record<string, string>;
  readonly tail: UsfStreamTailState;
}

function tailStateKey(unitKey: string): string {
  return `${TAIL_STATE_PREFIX}${unitKey}`;
}

function readUnitTailCheckpoint(
  db: SqliteDb,
  unitKey: string,
  expectedSessionId: string,
): StoredUnitTailCheckpoint | null {
  const row = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(tailStateKey(unitKey));
  if (!row || typeof row.cursor !== 'string') return null;
  try {
    const parsed = JSON.parse(row.cursor) as StoredUnitTailCheckpoint;
    if (!parsed || typeof parsed !== 'object' || parsed.sessionId !== expectedSessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeUnitTailCheckpoint(
  db: SqliteDb,
  unitKey: string,
  checkpoint: StoredUnitTailCheckpoint,
): void {
  const entries = Object.entries(checkpoint.uuidToItemId);
  const boundedMap = entries.length > MAX_TAIL_UUID_ENTRIES
    ? Object.fromEntries(entries.slice(entries.length - MAX_TAIL_UUID_ENTRIES))
    : checkpoint.uuidToItemId;
  db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(
    tailStateKey(unitKey),
    JSON.stringify({
      ...checkpoint,
      uuidToItemId: boundedMap,
    }),
  );
}

function deleteUnitTailCheckpoint(db: SqliteDb, unitKey: string): void {
  db.prepare('DELETE FROM index_state WHERE jsonl_path = ?').run(tailStateKey(unitKey));
}

function writeIndexStateCursor(db: SqliteDb, unitKey: string, cursor: Cursor, indexMtime?: number): void {
  if (cursor == null) return;
  const [mtime, lines] = cursor.split(':');
  const parsedMtime = Number(mtime);
  const effectiveMtime = typeof indexMtime === 'number' && Number.isFinite(indexMtime)
    ? Math.max(parsedMtime, indexMtime)
    : parsedMtime;
  db.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, ?, ?, ?)',
  ).run(unitKey, effectiveMtime, Number(lines), cursor);
}

function readStoredProviderCursor(db: SqliteDb, unitKey: string): Cursor {
  const row = db.prepare('SELECT mtime, lines_processed, cursor, replay_required FROM index_state WHERE jsonl_path = ?').get(unitKey);
  if (!row || row.replay_required === 1) return null;
  return typeof row.cursor === 'string'
    ? row.cursor
    : `${Number(row.mtime)}:${Number(row.lines_processed)}`;
}

function readStoredRawCursor(db: SqliteDb, unitKey: string): Cursor {
  const row = db.prepare('SELECT mtime, lines_processed, cursor FROM index_state WHERE jsonl_path = ?').get(unitKey);
  if (!row) return null;
  return typeof row.cursor === 'string'
    ? row.cursor
    : `${Number(row.mtime)}:${Number(row.lines_processed)}`;
}

function drainParse(
  provider: ProviderAdapter,
  unit: IndexUnit,
  cursor: Cursor,
): { records: TranscriptRecord[]; nextCursor: Cursor } {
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
          // Never mask original parse failure.
        }
      }
    }
    return { records, nextCursor: step.value };
  });
}

/**
 * Recognize deleted-session tombstone units across all built-in providers without
 * probing virtual `unit.key` identifiers (`copilot-unit:`, `kiro-unit:`, `hermes-unit:`) on disk.
 */
export function isProviderTombstoneUnit(unit: IndexUnit): boolean {
  const meta = unit.meta as {
    tombstone?: unknown;
    mode?: unknown;
    kind?: unknown;
    rawSessionId?: unknown;
    members?: unknown;
    storeGate?: unknown;
  } | undefined;
  if (!meta || typeof meta !== 'object') return false;
  if (meta.storeGate === true) return false;
  if (meta.tombstone === true) return true;
  if (meta.mode === 'tombstone') return true;
  if (typeof meta.kind === 'string' && meta.kind.includes('tombstone')) return true;
  if (meta.rawSessionId === '') return true;
  if (Array.isArray(meta.members) && meta.members.length === 0) return true;
  return false;
}

function isOrphanFamilyUnit(unit: IndexUnit): boolean {
  const meta = unit.meta as { kind?: unknown } | undefined;
  return meta?.kind === 'orphan-family';
}

function decodeStoredTurn(db: SqliteDb, sessionId: string, turnId: string): UsfTurn {
  const row = db
    .prepare('SELECT codec, payload FROM usf_turns WHERE session_id = ? AND turn_id = ?')
    .get(sessionId, turnId);
  if (!row) {
    throw new Error(`Missing stored USF turn "${turnId}" for self-contained session "${sessionId}"`);
  }
  return decodeStoredUsfTurnRow(db, String(row.codec), row.payload as Uint8Array);
}

function hasPriorUsfStagingTable(db: SqliteDb, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM temp.sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function readPriorStagedUsfSession(db: SqliteDb, sessionId: string): SqliteRow | undefined {
  if (!hasPriorUsfStagingTable(db, 'obelisk_prior_usf_sessions')) return undefined;
  return db
    .prepare(
      'SELECT session_id, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd FROM temp.obelisk_prior_usf_sessions WHERE session_id = ?',
    )
    .get(sessionId);
}

function decodePriorStagedTurn(db: SqliteDb, sessionId: string, turnId: string): UsfTurn | null {
  if (!hasPriorUsfStagingTable(db, 'obelisk_prior_usf_turns')) return null;
  const row = db
    .prepare('SELECT codec, payload FROM temp.obelisk_prior_usf_turns WHERE session_id = ? AND turn_id = ?')
    .get(sessionId, turnId);
  if (!row) return null;
  return decodeStoredUsfTurnRow(
    db,
    String(row.codec),
    row.payload as Uint8Array,
  );
}

function stripRunIdsFromRun(run: UsfRun, targetIds: ReadonlySet<string>): { run: UsfRun | null; changed: boolean } {
  if (targetIds.has(run.id)) return { run: null, changed: true };
  if (run.kind === 'agent') {
    const inner = stripRunIdsFromItems(run.items, targetIds);
    if (!inner.changed) return { run, changed: false };
    return { run: { ...run, items: inner.nextItems }, changed: true };
  }
  let changed = false;
  const nextAgents: UsfAgentRun[] = [];
  for (const ag of run.agents) {
    if (targetIds.has(ag.id)) {
      changed = true;
      continue;
    }
    const inner = stripRunIdsFromItems(ag.items, targetIds);
    if (inner.changed) {
      changed = true;
      nextAgents.push({ ...ag, items: inner.nextItems });
    } else {
      nextAgents.push(ag);
    }
  }
  return changed ? { run: { ...run, agents: nextAgents }, changed: true } : { run, changed: false };
}

function stripRunIdsFromItems(
  items: readonly UsfItem[],
  targetIds: ReadonlySet<string>,
): { nextItems: UsfItem[]; changed: boolean } {
  let changed = false;
  const nextItems: UsfItem[] = [];
  for (const item of items) {
    if (item.type === 'run') {
      const stripped = stripRunIdsFromRun(item.run, targetIds);
      if (stripped.run === null) {
        changed = true;
        continue;
      }
      if (stripped.changed) {
        changed = true;
        nextItems.push({ ...item, run: stripped.run });
      } else {
        nextItems.push(item);
      }
      continue;
    }
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      let partChanged = false;
      const nextContent = item.content.map((part): UsfAssistantPart => {
        if (part.type !== 'tool_call' || !part.runs || part.runs.length === 0) return part;
        let runListChanged = false;
        const nextRuns: UsfRun[] = [];
        for (const existingRun of part.runs) {
          const stripped = stripRunIdsFromRun(existingRun, targetIds);
          if (stripped.run === null) {
            runListChanged = true;
            continue;
          }
          if (stripped.changed) {
            runListChanged = true;
            nextRuns.push(stripped.run);
          } else {
            nextRuns.push(existingRun);
          }
        }
        if (!runListChanged) return part;
        partChanged = true;
        const { runs: _oldRuns, ...restPart } = part;
        return nextRuns.length > 0 ? { ...restPart, runs: nextRuns } : restPart;
      });
      if (partChanged) {
        changed = true;
        nextItems.push({ ...item, content: nextContent });
        continue;
      }
    }
    nextItems.push(item);
  }
  return { nextItems, changed };
}

function isSessionFencedOrForeign(
  db: SqliteDb,
  sessionId: string,
  providerName?: string,
  localMachineId?: string | null,
): boolean {
  const s = db.prepare('SELECT source, machine_id, jsonl_path FROM sessions WHERE id = ?').get(sessionId);
  if (s !== undefined && providerName !== undefined) {
    const src = typeof s.source === 'string' && s.source.length > 0 ? s.source : 'claude';
    if (src !== providerName) return true;
  }
  const u = db.prepare('SELECT turns_stored FROM usf_sessions WHERE session_id = ?').get(sessionId);
  if (u !== undefined) {
    if (s === undefined) return true;
    const turnsStored = Number(u.turns_stored) === 1;
    const machineId = typeof s.machine_id === 'string' ? s.machine_id : '';
    const isForeignMachine =
      machineId.length > 0 && machineId !== (localMachineId ?? '');
    const jsonlPath = typeof s.jsonl_path === 'string' ? s.jsonl_path : '';
    if (
      !turnsStored
      || isForeignMachine
      || jsonlPath.length === 0
      || jsonlPath.startsWith('usf://')
    ) {
      return true;
    }
  }
  return false;
}

function retractNestedRunFromSelfContainedSessions(
  db: SqliteDb,
  retractedId: string,
  providerName?: string,
  localMachine?: LocalMachineStamp,
): { readonly blockedByFence: boolean } {
  if (!retractedId) return { blockedByFence: false };
  if (isSessionFencedOrForeign(db, retractedId, providerName, localMachine?.machineId)) {
    return { blockedByFence: true };
  }
  const ownerIds = new Set<string>();
  for (const row of db.prepare('SELECT DISTINCT session_id FROM subagents WHERE agent_id = ? AND session_id != ?').all(retractedId, retractedId)) {
    if (typeof row.session_id === 'string' && row.session_id.length > 0) ownerIds.add(row.session_id);
  }
  for (const row of db.prepare('SELECT DISTINCT session_id FROM workflows WHERE run_id = ? AND session_id != ?').all(retractedId, retractedId)) {
    if (typeof row.session_id === 'string' && row.session_id.length > 0) ownerIds.add(row.session_id);
  }
  for (const row of db.prepare('SELECT DISTINCT session_id FROM workflow_agents WHERE agent_id = ? AND session_id != ?').all(retractedId, retractedId)) {
    if (typeof row.session_id === 'string' && row.session_id.length > 0) ownerIds.add(row.session_id);
  }
  for (const row of db.prepare('SELECT DISTINCT session_id FROM messages WHERE agent_id = ? AND session_id != ?').all(retractedId, retractedId)) {
    if (typeof row.session_id === 'string' && row.session_id.length > 0) ownerIds.add(row.session_id);
  }
  if (ownerIds.size === 0) return { blockedByFence: false };

  let blockedByFence = false;
  const targetSet = new Set<string>([retractedId]);
  for (const ownerId of ownerIds) {
    if (isSessionFencedOrForeign(db, ownerId, providerName, localMachine?.machineId)) {
      blockedByFence = true;
      continue;
    }
    const usfRow = db
      .prepare('SELECT turns_stored, turn_ids_json FROM usf_sessions WHERE session_id = ?')
      .get(ownerId);
    if (!usfRow || Number(usfRow.turns_stored) !== 1 || typeof usfRow.turn_ids_json !== 'string') continue;
    let turnIds: string[];
    try {
      turnIds = JSON.parse(usfRow.turn_ids_json) as string[];
    } catch {
      continue;
    }
    if (turnIds.length === 0) continue;

    let anyTurnChanged = false;
    const nextTurnInputs: UsfTurnInput[] = [];
    for (const tid of turnIds) {
      let decoded: UsfTurn;
      try {
        decoded = decodeStoredTurn(db, ownerId, tid);
      } catch {
        nextTurnInputs.push({ ref: tid });
        continue;
      }
      const res = stripRunIdsFromItems(decoded.items, targetSet);
      if (!res.changed) {
        nextTurnInputs.push({ ref: tid });
        continue;
      }
      anyTurnChanged = true;
      if (res.nextItems.length === 0) continue;
      const draft = {
        items: res.nextItems,
        ...(decoded.duration_ms !== undefined ? { duration_ms: decoded.duration_ms } : {}),
      };
      nextTurnInputs.push({
        id: computeUsfTurnId(draft, 'local'),
        ...(decoded.duration_ms !== undefined ? { duration_ms: decoded.duration_ms } : {}),
        items: res.nextItems,
      });
    }
    if (!anyTurnChanged) continue;

    const prevOwnerSession = db.prepare('SELECT * FROM sessions WHERE id = ?').get(ownerId);
    const ownerSource = typeof prevOwnerSession?.source === 'string' && prevOwnerSession.source
      ? prevOwnerSession.source
      : (providerName ?? 'unknown');
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      ownerId,
      prevOwnerSession,
      null,
      ownerSource,
      nextTurnInputs,
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      ...(localSourceRef ? { localSourceRef } : {}),
      ...(localMachine ? { localMachine } : {}),
    });
  }
  return { blockedByFence };
}

function upsertCrossSessionSubagents(db: SqliteDb, subagents: readonly SubagentRecord[]): void {
  if (subagents.length === 0) return;
  const stmt = db.prepare(`
    INSERT INTO subagents (agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      session_id = excluded.session_id,
      parent_tool_use_id = COALESCE(excluded.parent_tool_use_id, subagents.parent_tool_use_id),
      agent_type = COALESCE(excluded.agent_type, subagents.agent_type),
      description = COALESCE(excluded.description, subagents.description),
      duration_ms = COALESCE(excluded.duration_ms, subagents.duration_ms),
      total_tokens = COALESCE(excluded.total_tokens, subagents.total_tokens)
  `);
  for (const r of subagents) {
    stmt.run(
      r.agent_id,
      r.session_id,
      r.parent_tool_use_id ?? null,
      r.agent_type ?? null,
      r.description ?? null,
      r.duration_ms ?? null,
      r.total_tokens ?? null,
    );
  }
}

function readCrossSessionChildLinks(db: SqliteDb, parentSessionId: string): SubagentRecord[] {
  return db
    .prepare(`
      SELECT sa.agent_id, sa.session_id, sa.parent_tool_use_id, sa.agent_type, sa.description, sa.duration_ms, sa.total_tokens
      FROM subagents sa
      JOIN sessions cs ON cs.id = sa.agent_id
      WHERE sa.session_id = ? AND sa.agent_id != sa.session_id
    `)
    .all(parentSessionId)
    .map((row) => ({
      kind: 'subagent' as const,
      agent_id: String(row.agent_id),
      session_id: String(row.session_id),
      parent_tool_use_id: typeof row.parent_tool_use_id === 'string' ? row.parent_tool_use_id : null,
      agent_type: typeof row.agent_type === 'string' ? row.agent_type : null,
      description: typeof row.description === 'string' ? row.description : null,
      duration_ms: typeof row.duration_ms === 'number' ? row.duration_ms : null,
      total_tokens: typeof row.total_tokens === 'number' ? row.total_tokens : null,
    }));
}

function applyMemoryRedirectsAndRetractions(
  db: SqliteDb,
  unit: IndexUnit,
  retractedIds: ReadonlySet<string>,
  uuidAliases?: ReadonlyMap<string, string>,
  isTombstone = false,
  providerName?: string,
  localMachine?: LocalMachineStamp,
): void {
  const redirect = unit.redirectRetractedSessionMemories;
  const getMessage = db.prepare('SELECT 1 FROM messages WHERE uuid = ? AND session_id = ?');
  const hasMemoriesTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memories'").get(),
  );
  const getMemories = hasMemoriesTable
    ? db.prepare('SELECT id, message_start, message_end FROM memories WHERE session_id = ?')
    : null;
  const updateMemoryExact = hasMemoriesTable
    ? db.prepare('UPDATE memories SET session_id = ?, message_start = ?, message_end = ? WHERE id = ?')
    : null;

  for (const oldId of retractedIds) {
    if (oldId === unit.sessionId) continue;
    if (redirect !== undefined) {
      const oldPrefix = redirect.oldMessagePrefixes.get(oldId);
      if (oldPrefix !== undefined && getMemories && updateMemoryExact) {
        const memories = getMemories.all(oldId);
        let usedAliasFallback = false;
        const resolvedRows: { id: string; start: string; end: string }[] = [];
        for (const memory of memories) {
          const mapAnchor = (raw: unknown): string => {
            if (typeof raw !== 'string' || raw === '') return '';
            if (!raw.startsWith(oldPrefix)) return raw;
            const candidate = redirect.newMessagePrefix + raw.slice(oldPrefix.length);
            if (getMessage.get(candidate, unit.sessionId)) return candidate;
            const aliased = uuidAliases?.get(candidate);
            if (aliased && getMessage.get(aliased, unit.sessionId)) {
              usedAliasFallback = true;
              return aliased;
            }
            if (aliased && getMessage.get(`${aliased}:think`, unit.sessionId)) {
              usedAliasFallback = true;
              return `${aliased}:think`;
            }
            throw new Error('Cannot reconcile session aliases while a memory anchor is unavailable');
          };
          resolvedRows.push({
            id: String(memory.id),
            start: mapAnchor(memory.message_start),
            end: mapAnchor(memory.message_end),
          });
        }
        if (usedAliasFallback) {
          for (const row of resolvedRows) {
            updateMemoryExact.run(unit.sessionId, row.start, row.end, row.id);
          }
        } else {
          redirectSessionMemories(db, {
            oldId,
            newId: unit.sessionId,
            oldPrefix,
            newPrefix: redirect.newMessagePrefix,
          });
        }
      }
      deleteSession(db, oldId);
      continue;
    }

    // Without redirect metadata, retain self-contained sessions ONLY against deleted-source tombstones;
    // explicit non-tombstone retractions from live units (e.g. legacy guardian cleanup) delete the superseded session.
    if (!isTombstone || getSessionStorageMode(db, oldId) !== 'self-contained') {
      if (!isTombstone) {
        const { blockedByFence } = retractNestedRunFromSelfContainedSessions(db, oldId, providerName, localMachine);
        if (blockedByFence) continue;
      } else if (isSessionFencedOrForeign(db, oldId, providerName, localMachine?.machineId)) {
        continue;
      }
      deleteSession(db, oldId);
    }
  }
}

function buildWorkspaceFromMetadata(
  prevSession: SqliteRow | undefined,
  sessionRec: SessionRecord | null,
  detectedCwd?: string,
): UsfWorkspace | undefined {
  const cwd = detectedCwd
    ?? (typeof prevSession?.project_path === 'string' && prevSession.project_path
      ? (normalizeUsfCwd(prevSession.project_path) ?? prevSession.project_path)
      : undefined);
  const project = sessionRec?.project
    ?? (typeof prevSession?.project === 'string' && prevSession.project ? prevSession.project : undefined)
    ?? (cwd ? (usfProjectSlugFromPath(cwd) ?? undefined) : undefined);
  const branch = sessionRec?.git_branch
    ?? (typeof prevSession?.git_branch === 'string' && prevSession.git_branch ? prevSession.git_branch : undefined);
  const repo = typeof prevSession?.repo === 'string' && prevSession.repo ? prevSession.repo : undefined;
  if (!project && !cwd && !branch && !repo) return undefined;
  return {
    ...(project ? { project } : {}),
    ...(repo ? { repo } : {}),
    ...(cwd ? { cwd } : {}),
    ...(branch ? { branch } : {}),
  };
}

function buildEnvelopeForSession(
  targetSessionId: string,
  prevSession: SqliteRow | undefined,
  sessionRec: SessionRecord | null,
  providerName: string,
  turns: readonly UsfTurnInput[],
  detectedCwd?: string,
): { envelope: UsfEnvelope; localSourceRef: string } {
  const source = sessionRec?.source
    ?? (typeof prevSession?.source === 'string' && prevSession.source ? prevSession.source : providerName);
  const version = sessionRec?.version
    ?? (typeof prevSession?.version === 'string' && prevSession.version ? prevSession.version : undefined);
  const title = sessionRec?.title
    ?? (typeof prevSession?.title === 'string' ? prevSession.title : undefined);
  const startedBy = sessionRec !== null
    ? (sessionRec.started_by === 'agent' ? 'agent' : undefined)
    : (prevSession?.started_by === 'agent' ? 'agent' : undefined);
  const workspace = buildWorkspaceFromMetadata(prevSession, sessionRec, detectedCwd);
  const localSourceRef = sessionRec?.jsonl_path
    ?? (typeof prevSession?.jsonl_path === 'string' && prevSession.jsonl_path.length > 0
      ? prevSession.jsonl_path
      : '');

  return {
    localSourceRef,
    envelope: {
      ...(workspace ? { workspace } : {}),
      session: {
        usf: USF_VERSION,
        id: targetSessionId,
        harness: {
          name: source,
          ...(version ? { version } : {}),
        },
        ...(typeof title === 'string' && title.length > 0 ? { title } : {}),
        ...(startedBy === 'agent' ? { started_by: 'agent' as const } : {}),
        turns,
      },
    },
  };
}

function normalizeRecordsForFullAssembly(records: readonly TranscriptRecord[]): TranscriptRecord[] {
  const out: TranscriptRecord[] = [];
  for (const r of records) {
    if (r.kind === 'delete-session') continue;
    if (r.kind === 'session' && r.countMode === 'delta') {
      out.push({ ...r, countMode: 'total' });
      continue;
    }
    out.push(r);
  }
  return out;
}

function collectLiveRunIndexInTurns(turns: readonly UsfTurn[]): {
  readonly runsById: Map<string, UsfRun>;
  readonly toolCallIds: Set<string>;
  readonly populatedAgentIds: Set<string>;
  readonly owningToolCallByRunId: Map<string, string>;
} {
  const runsById = new Map<string, UsfRun>();
  const toolCallIds = new Set<string>();
  const populatedAgentIds = new Set<string>();
  const owningToolCallByRunId = new Map<string, string>();
  const visitRun = (run: UsfRun) => {
    runsById.set(run.id, run);
    if (run.kind === 'agent') {
      if (run.items.length > 0) populatedAgentIds.add(run.id);
      visitItems(run.items);
    } else {
      for (const ag of run.agents) {
        runsById.set(ag.id, ag);
        if (ag.items.length > 0) populatedAgentIds.add(ag.id);
        visitItems(ag.items);
      }
    }
  };
  const visitItems = (items: readonly UsfItem[]) => {
    for (const item of items) {
      if (item.type === 'run') {
        visitRun(item.run);
      } else if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call') {
            toolCallIds.add(part.id);
            for (const r of part.runs ?? []) {
              owningToolCallByRunId.set(r.id, part.id);
              visitRun(r);
            }
          }
        }
      }
    }
  };
  for (const turn of turns) visitItems(turn.items);
  return { runsById, toolCallIds, populatedAgentIds, owningToolCallByRunId };
}

function collectTopLevelCausalItemIds(items: readonly UsfItem[]): Set<string> {
  const out = new Set<string>();
  for (const item of items) {
    if (item.type === 'user' || item.type === 'assistant' || item.type === 'system') {
      out.add(item.id);
    }
  }
  return out;
}

function replaceWorkflowAgentItemsInTurns(
  turns: UsfTurn[],
  workflowRunId: string,
  agentId: string,
  preservedItems: readonly UsfItem[],
): UsfTurn[] {
  const updateRun = (run: UsfRun): { nextRun: UsfRun; changed: boolean } => {
    if (run.kind === 'workflow') {
      if (run.id !== workflowRunId) return { nextRun: run, changed: false };
      let changed = false;
      const nextAgents = run.agents.map((ag) => {
        if (ag.id !== agentId || ag.items.length > 0) return ag;
        changed = true;
        return { ...ag, items: [...preservedItems] };
      });
      return changed ? { nextRun: { ...run, agents: nextAgents }, changed: true } : { nextRun: run, changed: false };
    }
    const inner = updateItems(run.items);
    return inner.changed ? { nextRun: { ...run, items: inner.nextItems }, changed: true } : { nextRun: run, changed: false };
  };
  const updateItems = (items: readonly UsfItem[]): { nextItems: UsfItem[]; changed: boolean } => {
    let changed = false;
    const nextItems = items.map((item): UsfItem => {
      if (item.type === 'run') {
        const res = updateRun(item.run);
        if (!res.changed) return item;
        changed = true;
        return { ...item, run: res.nextRun };
      }
      if (item.type === 'assistant' && Array.isArray(item.content)) {
        let partChanged = false;
        const nextParts = item.content.map((part): UsfAssistantPart => {
          if (part.type !== 'tool_call' || !part.runs) return part;
          let runChanged = false;
          const nextRuns = part.runs.map((r: UsfRun) => {
            const res = updateRun(r);
            if (res.changed) runChanged = true;
            return res.nextRun;
          });
          if (!runChanged) return part;
          partChanged = true;
          return { ...part, runs: nextRuns };
        });
        if (!partChanged) return item;
        changed = true;
        return { ...item, content: nextParts };
      }
      return item;
    });
    return { nextItems, changed };
  };
  return turns.map((turn) => {
    const res = updateItems(turn.items);
    if (!res.changed) return turn;
    const draft = {
      items: res.nextItems,
      ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
    };
    return {
      id: computeUsfTurnId(draft, 'local'),
      ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
      items: res.nextItems,
    };
  });
}

function harvestPreservedSelfContainedRuns(
  db: SqliteDb,
  sessionId: string,
  initialTurns: UsfTurn[],
  sources: readonly {
    readonly kind: 'main' | 'staged';
    readonly turnIds: readonly string[];
  }[],
  retractedIds: ReadonlySet<string>,
  liveWorkflowRecordIds: ReadonlySet<string>,
): UsfTurn[] {
  let concreteTurns = initialTurns;
  const hasStagedSubs = hasPriorUsfStagingTable(db, 'obelisk_prior_usf_subagents');
  const hasStagedWfs = hasPriorUsfStagingTable(db, 'obelisk_prior_usf_workflows');
  const getMainSubLink = db.prepare('SELECT parent_tool_use_id FROM subagents WHERE session_id = ? AND agent_id = ?');
  const getMainWfLink = db.prepare('SELECT parent_tool_use_id FROM workflows WHERE session_id = ? AND run_id = ?');
  const getStagedSubLink = hasStagedSubs
    ? db.prepare('SELECT parent_tool_use_id FROM temp.obelisk_prior_usf_subagents WHERE session_id = ? AND agent_id = ?')
    : null;
  const getStagedWfLink = hasStagedWfs
    ? db.prepare('SELECT parent_tool_use_id FROM temp.obelisk_prior_usf_workflows WHERE session_id = ? AND run_id = ?')
    : null;

  const lookupStoredParentToolCall = (run: UsfRun, sourceKind: 'main' | 'staged'): string | null => {
    if (run.kind === 'agent') {
      if (sourceKind === 'staged' && getStagedSubLink) {
        const row = getStagedSubLink.get(sessionId, run.id);
        if (typeof row?.parent_tool_use_id === 'string') return row.parent_tool_use_id;
      }
      const mainRow = getMainSubLink.get(sessionId, run.id);
      return typeof mainRow?.parent_tool_use_id === 'string' ? mainRow.parent_tool_use_id : null;
    }
    if (sourceKind === 'staged' && getStagedWfLink) {
      const row = getStagedWfLink.get(sessionId, run.id);
      if (typeof row?.parent_tool_use_id === 'string') return row.parent_tool_use_id;
    }
    const mainRow = getMainWfLink.get(sessionId, run.id);
    return typeof mainRow?.parent_tool_use_id === 'string' ? mainRow.parent_tool_use_id : null;
  };

  let liveIndex = collectLiveRunIndexInTurns(concreteTurns);
  const liveTurnCausalSets = concreteTurns.map((t) => collectTopLevelCausalItemIds(t.items));

  const isPopulatedLiveRun = (liveRun: UsfRun | undefined): boolean => {
    if (!liveRun) return false;
    if (liveRun.kind === 'agent') return liveRun.items.length > 0;
    return liveRun.agents.length > 0 || liveWorkflowRecordIds.has(liveRun.id);
  };

  const findLiveTurnMatchingCausalSet = (prevCausalIds: ReadonlySet<string>): number => {
    for (let i = 0; i < liveTurnCausalSets.length; i++) {
      const set = liveTurnCausalSets[i]!;
      for (const cid of prevCausalIds) {
        if (set.has(cid)) return i;
      }
    }
    return -1;
  };

  for (const src of sources) {
    if (src.turnIds.length === 0) continue;
    for (const turnId of src.turnIds) {
      let prevTurn: UsfTurn | null;
      try {
        prevTurn = src.kind === 'main'
          ? decodeStoredTurn(db, sessionId, turnId)
          : decodePriorStagedTurn(db, sessionId, turnId);
      } catch {
        prevTurn = null;
      }
      if (!prevTurn) continue;

      const prevTurnCausalIds = collectTopLevelCausalItemIds(prevTurn.items);

      const processPrevRun = (
        prevRun: UsfRun,
        parentToolUseId: string | null,
        parentAgentId: string | null,
      ): void => {
        if (retractedIds.has(prevRun.id)) return;
        const liveRun = liveIndex.runsById.get(prevRun.id);

        if (isPopulatedLiveRun(liveRun)) {
          // Live source takes precedence; still recurse inside to restore any missing deeper descendants.
          if (prevRun.kind === 'agent') {
            visitPrevItems(prevRun.items, prevRun.id);
          } else if (liveRun?.kind === 'workflow') {
            for (const prevAg of prevRun.agents) {
              if (retractedIds.has(prevAg.id)) continue;
              const liveAg = liveRun.agents.find((a) => a.id === prevAg.id);
              if (liveAg && liveAg.items.length === 0 && prevAg.items.length > 0) {
                const cleanedAg = stripRunIdsFromRun(prevAg, retractedIds);
                if (cleanedAg.run && cleanedAg.run.kind === 'agent') {
                  concreteTurns = replaceWorkflowAgentItemsInTurns(
                    concreteTurns,
                    prevRun.id,
                    prevAg.id,
                    cleanedAg.run.items,
                  );
                  liveIndex = collectLiveRunIndexInTurns(concreteTurns);
                }
              } else if (liveAg && liveAg.items.length > 0) {
                visitPrevItems(prevAg.items, prevAg.id);
              }
            }
          }
          return;
        }

        // If liveRun is a 0-item stub and prevRun also has 0 items, nothing was lost.
        if (prevRun.kind === 'agent' && prevRun.items.length === 0 && liveRun !== undefined) {
          return;
        }

        const cleaned = stripRunIdsFromRun(prevRun, retractedIds);
        if (!cleaned.run) return;

        let runToAttach: UsfRun = cleaned.run;
        if (liveRun && liveRun.kind === 'agent' && runToAttach.kind === 'agent') {
          runToAttach = {
            ...runToAttach,
            ...(liveRun.name ? { name: liveRun.name } : {}),
            ...(liveRun.description ? { description: liveRun.description } : {}),
          };
        }

        const effectiveParentToolUseId = liveIndex.owningToolCallByRunId.get(prevRun.id) ?? parentToolUseId;
        if (effectiveParentToolUseId !== null) {
          if (!liveIndex.toolCallIds.has(effectiveParentToolUseId)) {
            // Spawning tool_call was rewound/truncated away from parent transcript; do not resurrect.
            return;
          }
          concreteTurns = attachRunIntoTurns(concreteTurns, runToAttach, effectiveParentToolUseId, 0, parentAgentId);
          liveIndex = collectLiveRunIndexInTurns(concreteTurns);
          return;
        }

        // Unlinked `{ type: 'run' }` item (`effectiveParentToolUseId === null`)
        if (parentAgentId !== null) {
          if (!liveIndex.populatedAgentIds.has(parentAgentId)) return;
          concreteTurns = attachRunIntoTurns(concreteTurns, runToAttach, null, 0, parentAgentId);
          liveIndex = collectLiveRunIndexInTurns(concreteTurns);
          return;
        }

        // Top-level unlinked run:
        // - If `prevTurnCausalIds.size === 0`, `prevTurn` was a synthetic ahead-of-main child turn
        //   (e.g., Claude child unit indexed before main `.jsonl`), so attach unconditionally.
        // - Otherwise, restore directly into the turn matching `prevTurn`'s surviving causal items.
        if (prevTurnCausalIds.size > 0) {
          const matchedTurnIdx = findLiveTurnMatchingCausalSet(prevTurnCausalIds);
          if (matchedTurnIdx < 0) return;
          const [patched] = attachRunIntoTurns(
            [concreteTurns[matchedTurnIdx]!],
            runToAttach,
            null,
            matchedTurnIdx,
            null,
          );
          concreteTurns = concreteTurns.map((t, idx) => (idx === matchedTurnIdx ? patched! : t));
          liveIndex = collectLiveRunIndexInTurns(concreteTurns);
          return;
        }
        concreteTurns = attachRunIntoTurns(concreteTurns, runToAttach, null, 0, null);
        liveIndex = collectLiveRunIndexInTurns(concreteTurns);
      };

      const visitPrevItems = (items: readonly UsfItem[], parentAgentId: string | null): void => {
        for (const item of items) {
          if (item.type === 'assistant' && Array.isArray(item.content)) {
            for (const part of item.content) {
              if (part.type === 'tool_call' && part.runs) {
                for (const prevRun of part.runs) {
                  processPrevRun(prevRun, part.id, parentAgentId);
                }
              }
            }
          } else if (item.type === 'run') {
            const storedParentTc = lookupStoredParentToolCall(item.run, src.kind);
            processPrevRun(item.run, storedParentTc, parentAgentId);
          }
        }
      };

      visitPrevItems(prevTurn.items, null);
    }
  }

  return concreteTurns;
}

function placeRunItemRespectingTurnLead(
  items: UsfItem[],
  runItem: UsfRunItem,
  turnIndex: number,
): void {
  if (turnIndex > 0 && items.length > 0 && items[0]!.type === 'user' && !items[0]!.state) {
    const rest = items.slice(1);
    placeUsfItemByTime(rest, runItem);
    items.splice(1, items.length - 1, ...rest);
    return;
  }
  placeUsfItemByTime(items, runItem);
}
function attachRunIntoItemsByToolCall(
  items: readonly UsfItem[],
  run: UsfRun,
  parentToolUseId: string,
): { nextItems: UsfItem[]; attached: boolean } {
  let attached = false;
  const nextItems = items.map((item): UsfItem => {
    if (attached) return item;
    if (item.type === 'run') {
      if (item.run.kind === 'agent') {
        const inner = attachRunIntoItemsByToolCall(item.run.items, run, parentToolUseId);
        if (!inner.attached) return item;
        attached = true;
        return { ...item, run: { ...item.run, items: inner.nextItems } };
      }
      let wfAttached = false;
      const nextAgents = item.run.agents.map((ag) => {
        if (wfAttached) return ag;
        const inner = attachRunIntoItemsByToolCall(ag.items, run, parentToolUseId);
        if (!inner.attached) return ag;
        wfAttached = true;
        return { ...ag, items: inner.nextItems };
      });
      if (!wfAttached) return item;
      attached = true;
      return { ...item, run: { ...item.run, agents: nextAgents } };
    }
    if (item.type !== 'assistant' || !Array.isArray(item.content)) return item;
    let hit = false;
    const nextParts = item.content.map((part): UsfAssistantPart => {
      if (hit || part.type !== 'tool_call') return part;
      if (part.id === parentToolUseId) {
        hit = true;
        attached = true;
        const prevRuns = (part.runs ?? []).filter((r: UsfRun) => r.id !== run.id);
        return { ...part, runs: [...prevRuns, run] };
      }
      if (!part.runs || part.runs.length === 0) return part;
      let nestedHit = false;
      const nextRuns = part.runs.map((existingRun: UsfRun): UsfRun => {
        if (nestedHit) return existingRun;
        if (existingRun.kind === 'agent') {
          const inner = attachRunIntoItemsByToolCall(existingRun.items, run, parentToolUseId);
          if (!inner.attached) return existingRun;
          nestedHit = true;
          return { ...existingRun, items: inner.nextItems };
        }
        let wfHit = false;
        const nextAgents = existingRun.agents.map((ag: UsfAgentRun) => {
          if (wfHit) return ag;
          const inner = attachRunIntoItemsByToolCall(ag.items, run, parentToolUseId);
          if (!inner.attached) return ag;
          wfHit = true;
          return { ...ag, items: inner.nextItems };
        });
        if (!wfHit) return existingRun;
        nestedHit = true;
        return { ...existingRun, agents: nextAgents };
      });
      if (!nestedHit) return part;
      hit = true;
      attached = true;
      return { ...part, runs: nextRuns };
    });
    return hit ? { ...item, content: nextParts } : item;
  });
  return { nextItems, attached };
}

function attachRunIntoItemsByParentAgent(
  items: readonly UsfItem[],
  runItem: UsfRunItem,
  parentAgentId: string,
): { nextItems: UsfItem[]; attached: boolean } {
  let attached = false;
  const insertIntoAgent = (ag: UsfAgentRun): UsfAgentRun => {
    const filtered = ag.items.filter((it) => !(it.type === 'run' && it.run.id === runItem.run.id));
    placeUsfItemByTime(filtered, runItem);
    return { ...ag, items: filtered };
  };
  const nextItems = items.map((item): UsfItem => {
    if (attached) return item;
    if (item.type === 'run') {
      if (item.run.kind === 'agent') {
        if (item.run.id === parentAgentId) {
          attached = true;
          return { ...item, run: insertIntoAgent(item.run) };
        }
        const inner = attachRunIntoItemsByParentAgent(item.run.items, runItem, parentAgentId);
        if (!inner.attached) return item;
        attached = true;
        return { ...item, run: { ...item.run, items: inner.nextItems } };
      }
      let wfAttached = false;
      const nextAgents = item.run.agents.map((ag) => {
        if (wfAttached) return ag;
        if (ag.id === parentAgentId) {
          wfAttached = true;
          return insertIntoAgent(ag);
        }
        const inner = attachRunIntoItemsByParentAgent(ag.items, runItem, parentAgentId);
        if (!inner.attached) return ag;
        wfAttached = true;
        return { ...ag, items: inner.nextItems };
      });
      if (!wfAttached) return item;
      attached = true;
      return { ...item, run: { ...item.run, agents: nextAgents } };
    }
    if (item.type !== 'assistant' || !Array.isArray(item.content)) return item;
    let hit = false;
    const nextParts = item.content.map((part): UsfAssistantPart => {
      if (hit || part.type !== 'tool_call' || !part.runs || part.runs.length === 0) return part;
      let nestedHit = false;
      const nextRuns = part.runs.map((existingRun: UsfRun): UsfRun => {
        if (nestedHit) return existingRun;
        if (existingRun.kind === 'agent') {
          if (existingRun.id === parentAgentId) {
            nestedHit = true;
            return insertIntoAgent(existingRun);
          }
          const inner = attachRunIntoItemsByParentAgent(existingRun.items, runItem, parentAgentId);
          if (!inner.attached) return existingRun;
          nestedHit = true;
          return { ...existingRun, items: inner.nextItems };
        }
        let wfHit = false;
        const nextAgents = existingRun.agents.map((ag: UsfAgentRun) => {
          if (wfHit) return ag;
          if (ag.id === parentAgentId) {
            wfHit = true;
            return insertIntoAgent(ag);
          }
          const inner = attachRunIntoItemsByParentAgent(ag.items, runItem, parentAgentId);
          if (!inner.attached) return ag;
          wfHit = true;
          return { ...ag, items: inner.nextItems };
        });
        if (!wfHit) return existingRun;
        nestedHit = true;
        return { ...existingRun, agents: nextAgents };
      });
      if (!nestedHit) return part;
      hit = true;
      attached = true;
      return { ...part, runs: nextRuns };
    });
    return hit ? { ...item, content: nextParts } : item;
  });
  return { nextItems, attached };
}

function attachRunIntoTurns(
  turns: UsfTurn[],
  run: UsfRun,
  parentToolUseId: string | null,
  turnIndexOffset = 0,
  parentAgentId: string | null = null,
): UsfTurn[] {
  if (turns.length === 0) {
    const firstAt = run.kind === 'agent'
      ? run.items.find((it) => it.at !== undefined)?.at
      : (run.at ?? run.agents.flatMap((a) => a.items).find((it) => it.at !== undefined)?.at);
    const runItem: UsfRunItem = {
      type: 'run',
      id: run.id,
      ...(firstAt ? { at: firstAt } : {}),
      run,
    };
    const draft = { items: [runItem] };
    return [{ id: computeUsfTurnId(draft, 'local'), items: draft.items }];
  }

  if (parentToolUseId) {
    for (let tIdx = 0; tIdx < turns.length; tIdx++) {
      const turn = turns[tIdx]!;
      const res = attachRunIntoItemsByToolCall(turn.items, run, parentToolUseId);
      if (res.attached) {
        const draft = {
          items: res.nextItems,
          ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
        };
        const updatedTurn: UsfTurn = {
          id: computeUsfTurnId(draft, 'local'),
          ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
          items: res.nextItems,
        };
        return turns.map((t, i) => (i === tIdx ? updatedTurn : t));
      }
    }
  }

  const firstAt = run.kind === 'agent'
    ? run.items.find((it) => it.at !== undefined)?.at
    : (run.at ?? run.agents.flatMap((a) => a.items).find((it) => it.at !== undefined)?.at);
  const runItem: UsfRunItem = {
    type: 'run',
    id: run.id,
    ...(firstAt ? { at: firstAt } : {}),
    run,
  };

  if (parentAgentId && parentAgentId !== run.id) {
    for (let tIdx = 0; tIdx < turns.length; tIdx++) {
      const turn = turns[tIdx]!;
      const res = attachRunIntoItemsByParentAgent(turn.items, runItem, parentAgentId);
      if (res.attached) {
        const draft = {
          items: res.nextItems,
          ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
        };
        const updatedTurn: UsfTurn = {
          id: computeUsfTurnId(draft, 'local'),
          ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
          items: res.nextItems,
        };
        return turns.map((t, i) => (i === tIdx ? updatedTurn : t));
      }
    }
  }

  let targetIdx = turns.length - 1;
  if (firstAt !== undefined) {
    const targetMs = Date.parse(firstAt);
    let matched = false;
    let earliestTimestampedIdx = -1;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turnStartAt = turns[i]!.items.find((it) => it.at !== undefined)?.at;
      if (turnStartAt !== undefined) {
        earliestTimestampedIdx = i;
        if (Date.parse(turnStartAt) <= targetMs) {
          targetIdx = i;
          matched = true;
          break;
        }
      }
    }
    if (!matched && earliestTimestampedIdx >= 0) {
      targetIdx = earliestTimestampedIdx;
    }
  }

  const targetTurn = turns[targetIdx]!;
  const nextItems = targetTurn.items.filter((it) => !(it.type === 'run' && it.run.id === run.id));
  placeRunItemRespectingTurnLead(nextItems, runItem, turnIndexOffset + targetIdx);
  const draft = {
    items: nextItems,
    ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
  };
  const updatedTurn: UsfTurn = {
    id: computeUsfTurnId(draft, 'local'),
    ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
    items: nextItems,
  };
  return turns.map((t, i) => (i === targetIdx ? updatedTurn : t));
}

function computeCheckpointFromMainRecords(
  sessionId: string,
  records: readonly TranscriptRecord[],
): StoredUnitTailCheckpoint {
  const childMsgUuids = new Set<string>();
  for (const r of records) {
    if (r.kind === 'message' && r.agent_id && r.agent_id !== sessionId) {
      childMsgUuids.add(r.uuid);
    }
  }
  const mainListed: UsfListedRecord[] = [];
  let agentStarted = false;
  for (const r of records) {
    if (r.kind === 'session' && r.id === sessionId && r.started_by === 'agent') {
      agentStarted = true;
    } else if (r.kind === 'message') {
      if (!r.agent_id || r.agent_id === sessionId) mainListed.push(r);
    } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
      if (r.session_id === sessionId && !childMsgUuids.has(r.message_uuid)) mainListed.push(r);
    } else if (r.kind === 'summary') {
      if (r.session_id === sessionId) mainListed.push(r);
    }
  }
  const initialCwd = mainListed.find(
    (r): r is MessageRecord => r.kind === 'message' && typeof r.cwd === 'string' && r.cwd.trim().length > 0,
  )?.cwd;
  const built = buildUsfItemsFromRecords(mainListed, {
    top: true,
    agentStarted,
    initialCwd: initialCwd ? (normalizeUsfCwd(initialCwd) ?? initialCwd) : undefined,
  });
  return {
    sessionId,
    hasExplicitParents: built.hasExplicitParents,
    uuidToItemId: Object.fromEntries(built.emittedCausalIdByMsgUuid),
    tail: built.tailState,
  };
}

function writeChildTailCheckpointsFromRecords(
  db: SqliteDb,
  unitKey: string,
  sessionId: string,
  records: readonly TranscriptRecord[],
): void {
  const workflowAgentIds = new Set<string>();
  const msgAgentByUuid = new Map<string, string | null>();
  let detectedMainCwd: string | undefined;
  for (const r of records) {
    if (r.kind === 'workflow_agent') {
      workflowAgentIds.add(r.agent_id);
    } else if (r.kind === 'message') {
      const childAid = r.agent_id && r.agent_id !== sessionId ? r.agent_id : null;
      msgAgentByUuid.set(r.uuid, childAid);
      if (childAid === null && detectedMainCwd === undefined && typeof r.cwd === 'string' && r.cwd.trim().length > 0) {
        detectedMainCwd = normalizeUsfCwd(r.cwd) ?? r.cwd;
      }
    }
  }
  const byAgent = new Map<string, UsfListedRecord[]>();
  for (const r of records) {
    if (r.kind === 'message') {
      if (r.agent_id && r.agent_id !== sessionId && !workflowAgentIds.has(r.agent_id)) {
        const list = byAgent.get(r.agent_id) ?? [];
        list.push(r);
        byAgent.set(r.agent_id, list);
      }
    } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
      const ownerAid = msgAgentByUuid.get(r.message_uuid);
      if (ownerAid && !workflowAgentIds.has(ownerAid)) {
        const list = byAgent.get(ownerAid) ?? [];
        list.push(r);
        byAgent.set(ownerAid, list);
      }
    }
  }
  for (const [childAid, childListed] of byAgent) {
    const built = buildUsfItemsFromRecords(childListed, {
      top: false,
      agentStarted: true,
      initialCwd: detectedMainCwd,
    });
    writeUnitTailCheckpoint(db, `${unitKey}#agent:${childAid}`, {
      sessionId,
      hasExplicitParents: built.hasExplicitParents,
      uuidToItemId: Object.fromEntries(built.emittedCausalIdByMsgUuid),
      tail: built.tailState,
    });
  }
}

function readProviderIndexedSessionsForUpgrade(
  db: SqliteDb,
  providerName: string,
  localMachineId?: string | null,
): IndexedSession[] {
  const members = new Map<string, string[]>();
  for (const row of db.prepare('SELECT session_id, agent_id FROM subagents').all()) {
    if (typeof row.session_id !== 'string' || typeof row.agent_id !== 'string') continue;
    const list = members.get(row.session_id) ?? [];
    list.push(row.agent_id);
    members.set(row.session_id, list);
  }
  return db
    .prepare(
      "SELECT id, jsonl_path FROM sessions WHERE COALESCE(source, 'claude') = ? AND (machine_id IS NULL OR machine_id = '' OR machine_id = ?) AND jsonl_path IS NOT NULL AND jsonl_path != ''",
    )
    .all(providerName, localMachineId ?? '')
    .map((row) => ({
      sessionId: String(row.id),
      jsonlPath: String(row.jsonl_path),
      memberSessionIds: members.get(String(row.id)) ?? [],
    }));
}

function computeAllUuidAliases(
  sessionId: string,
  records: readonly TranscriptRecord[],
): Map<string, string> {
  const aliases = new Map<string, string>();
  const mainListed: UsfListedRecord[] = [];
  const childByAgent = new Map<string, UsfListedRecord[]>();
  const msgAgentByUuid = new Map<string, string | null>();
  let agentStarted = false;

  for (const r of records) {
    if (r.kind === 'session' && r.id === sessionId && r.started_by === 'agent') {
      agentStarted = true;
    } else if (r.kind === 'message') {
      msgAgentByUuid.set(r.uuid, r.agent_id && r.agent_id !== sessionId ? r.agent_id : null);
    }
  }
  for (const r of records) {
    if (r.kind === 'message') {
      if (r.agent_id && r.agent_id !== sessionId) {
        const list = childByAgent.get(r.agent_id) ?? [];
        list.push(r);
        childByAgent.set(r.agent_id, list);
      } else {
        mainListed.push(r);
      }
    } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
      const ownerAgent = msgAgentByUuid.get(r.message_uuid);
      if (ownerAgent) {
        const list = childByAgent.get(ownerAgent) ?? [];
        list.push(r);
        childByAgent.set(ownerAgent, list);
      } else if (r.session_id === sessionId) {
        mainListed.push(r);
      }
    } else if (r.kind === 'summary' && r.session_id === sessionId) {
      mainListed.push(r);
    }
  }

  const mainBuilt = buildUsfItemsFromRecords(mainListed, { top: true, agentStarted });
  for (const [rawUuid, itemId] of mainBuilt.emittedCausalIdByMsgUuid) {
    aliases.set(rawUuid, itemId);
  }
  for (const childList of childByAgent.values()) {
    const childBuilt = buildUsfItemsFromRecords(childList, { top: false, agentStarted: true });
    for (const [rawUuid, itemId] of childBuilt.emittedCausalIdByMsgUuid) {
      aliases.set(rawUuid, itemId);
    }
  }
  return aliases;
}

const upgradeDiscoveryCache = new WeakMap<SqliteDb, Map<ProviderAdapter, IndexUnit[]>>();

function discoverProviderUnitsForUpgradeCached(
  db: SqliteDb,
  provider: ProviderAdapter,
  localMachineId?: string | null,
): IndexUnit[] {
  let byProvider = upgradeDiscoveryCache.get(db);
  if (!byProvider) {
    byProvider = new Map();
    upgradeDiscoveryCache.set(db, byProvider);
  }
  const cached = byProvider.get(provider);
  if (cached) return cached;

  const indexedSessions = readProviderIndexedSessionsForUpgrade(db, provider.name, localMachineId);
  let incompleteIssue: { path: string; error: string } | null = null;
  const discovered = provider.discover({
    force: true,
    readMode: 'strict',
    snapshotRequired: true,
    lastCursor: () => null,
    previousCursor: (k) => readStoredRawCursor(db, k),
    indexedSessions: () => indexedSessions,
    reportIncompleteInventory: (issue) => {
      if (issue && !incompleteIssue) incompleteIssue = issue;
    },
  });
  if (incompleteIssue !== null) {
    const issue = incompleteIssue as { path: string; error: string };
    throw new RetryableSourceReadError(issue.path, issue.error);
  }
  byProvider.set(provider, discovered);
  return discovered;
}

function upgradeExternalSessionToSelfContained(
  db: SqliteDb,
  provider: ProviderAdapter,
  triggerUnit: IndexUnit,
  localMachine?: LocalMachineStamp,
): Cursor {
  const targetSessionId = triggerUnit.sessionId;
  const preservedCrossLinks = readCrossSessionChildLinks(db, targetSessionId);

  let familyUnits: IndexUnit[];
  // Only Claude splits a single session across separate main/subagent/workflow IndexUnits.
  if (provider.name === 'claude' && !isOrphanFamilyUnit(triggerUnit)) {
    const discovered = discoverProviderUnitsForUpgradeCached(db, provider, localMachine?.machineId);
    familyUnits = discovered.filter(
      (u) => u.sessionId === targetSessionId || u.key === triggerUnit.key,
    );
  } else {
    familyUnits = [triggerUnit];
  }
  if (!familyUnits.some((u) => u.key === triggerUnit.key)) {
    familyUnits.push(triggerUnit);
  }

  const allRecords: TranscriptRecord[] = [];
  const cursorsByKey = new Map<string, Cursor>();
  const mainUnitRecords = new Map<string, TranscriptRecord[]>();

  for (const famUnit of familyUnits) {
    const { records, nextCursor } = drainParse(provider, famUnit, null);
    cursorsByKey.set(famUnit.key, nextCursor);
    for (const r of records) allRecords.push(r);
    if (!famUnit.isSubagent) mainUnitRecords.set(famUnit.key, records);
  }

  const crossSubagents: SubagentRecord[] = [];
  const ownRecords: TranscriptRecord[] = [];
  for (const r of allRecords) {
    if (r.kind === 'subagent' && r.session_id !== targetSessionId) {
      crossSubagents.push(r);
    } else {
      ownRecords.push(r);
    }
  }

  const normalized = normalizeRecordsForFullAssembly(ownRecords);
  const assembled = assembleUsf(normalized);
  const hit = assembled.sessions.find((s) => s.session.id === targetSessionId) ?? assembled.sessions[0];
  const prevSession = db.prepare('SELECT * FROM sessions WHERE id = ?').get(targetSessionId);
  const sessionRec = ownRecords.find(
    (r): r is SessionRecord => r.kind === 'session' && r.id === targetSessionId,
  ) ?? null;

  if (hit) {
    const localSourceRef = isOrphanFamilyUnit(triggerUnit)
      ? triggerUnit.key
      : (hit.source_ref
        ?? sessionRec?.jsonl_path
        ?? (typeof prevSession?.jsonl_path === 'string' && prevSession.jsonl_path ? prevSession.jsonl_path : triggerUnit.key));
    const res = persistUsf(
      db,
      {
        ...(hit.workspace ? { workspace: hit.workspace } : {}),
        session: hit.session,
      },
      { storeTurns: true, localSourceRef, ...(localMachine ? { localMachine } : {}) },
    );
    if (!res.ok) {
      throw new Error(`Failed to upgrade session "${targetSessionId}" to self-contained: missing turn refs`);
    }
  } else {
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      sessionRec,
      provider.name,
      [],
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: isOrphanFamilyUnit(triggerUnit) ? triggerUnit.key : (localSourceRef || triggerUnit.key),
      ...(localMachine ? { localMachine } : {}),
    });
  }

  upsertCrossSessionSubagents(db, [...preservedCrossLinks, ...crossSubagents]);

  const retracted = new Set<string>(triggerUnit.retractSessionIds ?? []);
  for (const r of allRecords) {
    if (r.kind === 'delete-session') retracted.add(r.sessionId);
  }
  applyMemoryRedirectsAndRetractions(
    db,
    triggerUnit,
    retracted,
    computeAllUuidAliases(targetSessionId, ownRecords),
    false,
  );

  for (const [uKey, uCursor] of cursorsByKey) {
    writeIndexStateCursor(db, uKey, uCursor);
    const unitRecs = mainUnitRecords.get(uKey);
    if (unitRecs) {
      writeUnitTailCheckpoint(db, uKey, computeCheckpointFromMainRecords(targetSessionId, unitRecs));
      writeChildTailCheckpointsFromRecords(db, uKey, targetSessionId, unitRecs);
    }
  }

  return cursorsByKey.get(triggerUnit.key) ?? null;
}

type StreamClassification =
  | { readonly kind: 'empty' }
  | { readonly kind: 'metadata-only'; readonly sessionRecord: SessionRecord }
  | { readonly kind: 'same-session-child' }
  | { readonly kind: 'main-delta' }
  | { readonly kind: 'full-snapshot' };

function lookupStoredToolOwnerAgentId(
  db: SqliteDb,
  sessionId: string,
  record: ToolCallRecord | ToolResultRecord,
): string | null {
  if (record.message_uuid) {
    const msgRow = db.prepare(
      'SELECT agent_id FROM messages WHERE session_id = ? AND uuid = ?',
    ).get(sessionId, record.message_uuid);
    if (msgRow && typeof msgRow.agent_id === 'string' && msgRow.agent_id.length > 0) {
      return msgRow.agent_id;
    }
  }
  if (record.kind === 'tool_result' && record.tool_use_id) {
    const tcRow = db.prepare(
      `SELECT m.agent_id AS agent_id
       FROM tool_calls tc
       JOIN messages m ON m.uuid = tc.message_uuid AND m.session_id = tc.session_id
       WHERE tc.session_id = ? AND tc.id = ?`,
    ).get(sessionId, record.tool_use_id);
    if (tcRow && typeof tcRow.agent_id === 'string' && tcRow.agent_id.length > 0) {
      return tcRow.agent_id;
    }
  }
  return null;
}

function classifyUnitRecords(
  db: SqliteDb,
  unit: IndexUnit,
  records: readonly TranscriptRecord[],
  cursor: Cursor,
): StreamClassification {
  const nonDelete = records.filter((r) => r.kind !== 'delete-session');
  if (nonDelete.length === 0) return { kind: 'empty' };

  const targetSessionId = unit.sessionId;
  if (isOrphanFamilyUnit(unit)) return { kind: 'full-snapshot' };
  const metaKind = (unit.meta as { kind?: unknown } | undefined)?.kind;
  if (metaKind === 'workflow') return { kind: 'same-session-child' };
  if (unit.isSubagent && unit.agentId && unit.agentId !== targetSessionId) {
    return { kind: 'same-session-child' };
  }

  let hasSessionRec: SessionRecord | null = null;
  let hasMainContent = false;
  let hasChildContent = false;
  let hasTotalCountMode = false;
  const hasSelfDelete = records.some(
    (r) => r.kind === 'delete-session' && r.sessionId === targetSessionId,
  );

  const msgByUuid = new Map<string, MessageRecord>();
  for (const r of nonDelete) {
    if (r.kind === 'message') msgByUuid.set(r.uuid, r);
  }

  for (const r of nonDelete) {
    if (r.kind === 'session') {
      hasSessionRec = r;
      if (r.countMode === 'total') hasTotalCountMode = true;
    } else if (r.kind === 'subagent') {
      if (r.session_id === targetSessionId && r.agent_id !== targetSessionId) {
        hasChildContent = true;
      }
    } else if (r.kind === 'workflow' || r.kind === 'workflow_agent') {
      hasChildContent = true;
    } else if (r.kind === 'message') {
      if (r.agent_id && r.agent_id !== targetSessionId) hasChildContent = true;
      else hasMainContent = true;
    } else if (r.kind === 'summary' || r.kind === 'message-turn-duration') {
      hasMainContent = true;
    } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
      // Check if its message belongs to a child agent (in this batch or persisted in an earlier delta phase)
      const msg = msgByUuid.get(r.message_uuid);
      const ownerAgentId = msg
        ? (msg.agent_id ?? null)
        : lookupStoredToolOwnerAgentId(db, targetSessionId, r);
      if (ownerAgentId && ownerAgentId !== targetSessionId) hasChildContent = true;
      else hasMainContent = true;
    }
  }

  if (hasSessionRec && !hasMainContent && !hasChildContent && !hasSelfDelete) {
    return { kind: 'metadata-only', sessionRecord: hasSessionRec };
  }
  if (hasSessionRec === null && hasChildContent && !hasMainContent && !hasSelfDelete) {
    return { kind: 'same-session-child' };
  }
  if (cursor !== null && !hasSelfDelete && !hasTotalCountMode) {
    return { kind: 'main-delta' };
  }
  return { kind: 'full-snapshot' };
}

function collectTurnToolCallMap(items: readonly UsfItem[]): Map<string, UsfToolCallPart> {
  const map = new Map<string, UsfToolCallPart>();
  for (const item of items) {
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === 'tool_call') map.set(part.id, part);
      }
    }
  }
  return map;
}

function cloneTurnItemsForMutation(items: readonly UsfItem[]): UsfItem[] {
  return items.map((item): UsfItem => {
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      return {
        ...item,
        content: item.content.map((part) => (part.type === 'tool_call' ? { ...part } : part)),
      };
    }
    return { ...item };
  });
}

function lookupStoredMessageCausalId(
  db: SqliteDb,
  sessionId: string,
  rawUuid: string,
): string | undefined {
  const row = db
    .prepare('SELECT uuid FROM messages WHERE session_id = ? AND (uuid = ? OR uuid = ?) LIMIT 1')
    .get(sessionId, rawUuid, `${sessionId}:${rawUuid}`);
  if (!row || typeof row.uuid !== 'string') return undefined;
  const prefix = `${sessionId}:`;
  return row.uuid.startsWith(prefix) ? row.uuid.slice(prefix.length) : row.uuid;
}

function relocateMatchingRunItemsIntoToolCalls(
  db: SqliteDb,
  sessionId: string,
  items: UsfItem[],
): UsfItem[] {
  const runItems = items.filter((it): it is UsfRunItem => it.type === 'run');
  if (runItems.length === 0) return items;

  const toolCallIds = new Set<string>();
  for (const it of items) {
    if (it.type === 'assistant' && Array.isArray(it.content)) {
      for (const p of it.content) {
        if (p.type === 'tool_call') toolCallIds.add(p.id);
      }
    }
  }
  if (toolCallIds.size === 0) return items;

  const getSubLink = db.prepare('SELECT parent_tool_use_id FROM subagents WHERE session_id = ? AND agent_id = ?');
  const getWfLink = db.prepare('SELECT parent_tool_use_id FROM workflows WHERE session_id = ? AND run_id = ?');
  const attachByCallId = new Map<string, UsfRun[]>();
  const relocatedRunIds = new Set<string>();

  for (const ri of runItems) {
    const linkRow = ri.run.kind === 'agent'
      ? getSubLink.get(sessionId, ri.run.id)
      : getWfLink.get(sessionId, ri.run.id);
    const parentTcId = typeof linkRow?.parent_tool_use_id === 'string' ? linkRow.parent_tool_use_id : null;
    if (parentTcId && toolCallIds.has(parentTcId)) {
      const bucket = attachByCallId.get(parentTcId) ?? [];
      bucket.push(ri.run);
      attachByCallId.set(parentTcId, bucket);
      relocatedRunIds.add(ri.run.id);
    }
  }

  if (relocatedRunIds.size === 0) return items;

  return items
    .filter((it) => !(it.type === 'run' && relocatedRunIds.has(it.run.id)))
    .map((it): UsfItem => {
      if (it.type !== 'assistant' || !Array.isArray(it.content)) return it;
      let changed = false;
      const nextContent = it.content.map((part): UsfAssistantPart => {
        if (part.type !== 'tool_call') return part;
        const runsToAdd = attachByCallId.get(part.id);
        if (!runsToAdd || runsToAdd.length === 0) return part;
        changed = true;
        return {
          ...part,
          runs: [...(part.runs ?? []), ...runsToAdd],
        };
      });
      return changed ? { ...it, content: nextContent } : it;
    });
}

function foldItemSequenceOntoOpenList(
  db: SqliteDb | null,
  sessionId: string,
  existingItems: readonly UsfItem[],
  deltaListed: readonly UsfListedRecord[],
  options: {
    readonly top: boolean;
    readonly agentStarted: boolean;
    readonly initialTailCwd: string | undefined;
    readonly priorCausalBeforeList: number;
    readonly checkpoint: StoredUnitTailCheckpoint | null;
  },
): {
  readonly combinedItems: UsfItem[];
  readonly nextCheckpoint: StoredUnitTailCheckpoint;
  readonly nextTailCwd: string | undefined;
  readonly unresolvedExternal: boolean;
} {
  const workingItems = cloneTurnItemsForMutation(existingItems);
  const existingToolCalls = collectTurnToolCallMap(workingItems);

  const emittedMap = new Map<string, string>(
    options.checkpoint ? Object.entries(options.checkpoint.uuidToItemId) : [],
  );
  let lastCausalId: string | null = null;
  let causalInList = 0;
  let explicitParentSeen = Boolean(options.checkpoint?.hasExplicitParents);

  for (const it of workingItems) {
    if (it.type === 'user' || it.type === 'assistant' || it.type === 'system') {
      emittedMap.set(it.id, it.id);
      lastCausalId = it.id;
      causalInList++;
      if (Object.hasOwn(it, 'parent')) explicitParentSeen = true;
    }
  }
  if (deltaListed.some((r) => r.kind === 'message' && r.parent_uuid !== null)) {
    explicitParentSeen = true;
  }

  let activeCwd = options.initialTailCwd;
  let currentTail: UsfStreamTailState = options.checkpoint?.tail ?? { kind: 'other' };
  let unresolvedExternal = false;

  const messagesInDelta = new Map<string, MessageRecord>();
  const callsByMsgInDelta = new Map<string, { index: number; record: ToolCallRecord }[]>();
  const resultsByCallInDelta = new Map<string, { index: number; record: ToolResultRecord }>();
  const resultsByMsgInDelta = new Map<string, { index: number; record: ToolResultRecord }[]>();

  deltaListed.forEach((rec, index) => {
    if (rec.kind === 'message') {
      messagesInDelta.set(rec.uuid, rec);
    } else if (rec.kind === 'tool_call') {
      const b = callsByMsgInDelta.get(rec.message_uuid) ?? [];
      b.push({ index, record: rec });
      callsByMsgInDelta.set(rec.message_uuid, b);
    } else if (rec.kind === 'tool_result') {
      resultsByCallInDelta.set(rec.tool_use_id, { index, record: rec });
      const b = resultsByMsgInDelta.get(rec.message_uuid) ?? [];
      b.push({ index, record: rec });
      resultsByMsgInDelta.set(rec.message_uuid, b);
    }
  });

  const consumed = new Set<number>();

  // Seam Rule 2: Leading split `call_id` plain assistant continuation onto trailing `UsfAssistantItem`.
  const lastIdx = workingItems.length - 1;
  if (
    lastIdx >= 0
    && workingItems[lastIdx]!.type === 'assistant'
    && currentTail.kind === 'assistant'
    && currentTail.callId !== null
  ) {
    const targetCallId = currentTail.callId;
    const targetVis = currentTail.visibility;
    const continuedGroup: MessageRecord[] = [];
    let scan = 0;
    while (scan < deltaListed.length) {
      const rec = deltaListed[scan]!;
      if (rec.kind === 'tool_call' && messagesInDelta.has(rec.message_uuid)) {
        scan++;
        continue;
      }
      if (
        rec.kind === 'message'
        && isPlainUsfAssistantRecord(rec)
        && rec.call_id === targetCallId
        && (rec.visibility ?? 'visible') === targetVis
      ) {
        continuedGroup.push(rec);
        consumed.add(scan);
        for (const tcEntry of callsByMsgInDelta.get(rec.uuid) ?? []) {
          consumed.add(tcEntry.index);
        }
        scan++;
      } else {
        break;
      }
    }

    if (continuedGroup.length > 0) {
      const existingSelfUuidSet = new Set(currentTail.selfUuids);
      const freshContinued = continuedGroup.filter((g) => !existingSelfUuidSet.has(g.uuid));
      const trailing = workingItems[lastIdx] as UsfAssistantItem;
      const wasPureReasoning = currentTail.pureReasoning;
      const firstNonThinking = freshContinued.find((g) => g.content_type !== 'thinking');
      const oldId = trailing.id;
      const nextId = wasPureReasoning && firstNonThinking ? firstNonThinking.uuid : oldId;

      const timeOf = (ts: string | null | undefined) => (ts != null && isUsfTime(ts) ? ts : undefined);
      const nextAt = wasPureReasoning && firstNonThinking
        ? (timeOf(firstNonThinking.timestamp) ?? trailing.at)
        : (trailing.at ?? freshContinued.map((g) => timeOf(g.timestamp)).find((t) => t !== undefined));

      let groupCwd: string | undefined;
      for (const g of freshContinued) {
        if (typeof g.cwd === 'string' && g.cwd.trim()) {
          const norm = normalizeUsfCwd(g.cwd) ?? g.cwd;
          if (norm !== activeCwd) {
            activeCwd = norm;
            groupCwd = norm;
          }
        }
      }
      const nextCwd = groupCwd ?? trailing.cwd;
      const nextModel = trailing.model ?? freshContinued.find((g) => g.model)?.model ?? undefined;
      const nextSkill = trailing.skill ?? freshContinued.find((g) => g.skill)?.skill ?? undefined;

      // Always accumulate usage across all records (including Claude's re-emitted skippedOwnerObj usage carrier).
      const rawUsage: UsfRawUsageAccumulator = { ...currentTail.rawUsage };
      for (const g of continuedGroup) accumulateRawMaxUsage(rawUsage, g);
      const nextUsage = clampSubsetUsage(rawUsage.input, rawUsage.cached, rawUsage.output, rawUsage.reasoning);

      let partsOut: UsfAssistantPart[] = typeof trailing.content === 'string'
        ? [{ type: 'text', text: trailing.content }]
        : [...trailing.content];
      let hasToolOrReasoning = typeof trailing.content !== 'string';

      const continuedHasNonEmpty = freshContinued.some(
        (g) => g.content_type !== 'thinking' || Boolean(g.text) || (callsByMsgInDelta.get(g.uuid)?.length ?? 0) > 0,
      );
      if (
        wasPureReasoning
        && continuedHasNonEmpty
        && partsOut.length === 1
        && partsOut[0]!.type === 'reasoning'
        && partsOut[0]!.text === ''
      ) {
        partsOut = [];
      }

      let addedNonThinkingOrCall = false;
      for (const g of freshContinued) {
        const gCalls = (callsByMsgInDelta.get(g.uuid) ?? []).map((e) => e.record);
        if (g.content_type === 'thinking') {
          if (!g.text && gCalls.length === 0 && (partsOut.length > 0 || continuedHasNonEmpty)) {
            // Skip empty sibling thinking placeholder
          } else {
            hasToolOrReasoning = true;
            partsOut.push({ type: 'reasoning', text: g.text ?? '' });
          }
        } else if (gCalls.length > 0) {
          addedNonThinkingOrCall = true;
          hasToolOrReasoning = true;
          if (g.text != null && g.text.length > 0) {
            partsOut.push({ type: 'text', text: g.text });
          }
        } else {
          addedNonThinkingOrCall = true;
          partsOut.push({ type: 'text', text: g.text ?? '' });
        }

        for (const tc of gCalls) {
          addedNonThinkingOrCall = true;
          hasToolOrReasoning = true;
          const parsed = parseJsonOrRaw(tc.input_json);
          const tcPart: UsfToolCallPart = {
            type: 'tool_call',
            id: tc.id,
            name: tc.name,
            input: parsed.value,
            ...(parsed.raw ? { raw: true as const } : {}),
            ...(tc.file_path ? { file: tc.file_path } : {}),
            ...(tc.presentation === 'skill' ? { skill: true as const } : {}),
          };
          partsOut.push(tcPart);
          existingToolCalls.set(tc.id, tcPart);
        }
      }

      const nextContent: string | readonly UsfAssistantPart[] =
        !hasToolOrReasoning && partsOut.length === 1 && partsOut[0]!.type === 'text'
          ? partsOut[0]!.text
          : partsOut;

      const updatedAssistant: UsfAssistantItem = {
        type: 'assistant',
        id: nextId,
        ...(nextAt ? { at: nextAt } : {}),
        ...(Object.hasOwn(trailing, 'parent') ? { parent: trailing.parent } : {}),
        ...(trailing.state ? { state: trailing.state } : {}),
        ...(nextCwd ? { cwd: nextCwd } : {}),
        ...(nextSkill ? { skill: nextSkill } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextUsage ? { usage: nextUsage } : {}),
        content: nextContent,
      };
      workingItems[lastIdx] = updatedAssistant;

      const nextSelfUuids = [...currentTail.selfUuids, ...freshContinued.map((g) => g.uuid)];
      if (nextId !== oldId) {
        for (const [k, v] of emittedMap) {
          if (v === oldId) emittedMap.set(k, nextId);
        }
        emittedMap.delete(oldId);
      }
      for (const uid of nextSelfUuids) emittedMap.set(uid, nextId);
      lastCausalId = nextId;
      currentTail = {
        kind: 'assistant',
        callId: targetCallId,
        itemId: nextId,
        selfUuids: nextSelfUuids,
        pureReasoning: wasPureReasoning && !addedNonThinkingOrCall,
        visibility: targetVis,
        rawUsage,
      };
    }
  }

  // Seam Rule 3: Leading multi-part same-timestamp human `user` join onto trailing `UsfUserItem`.
  if (
    options.top
    && !options.agentStarted
    && lastIdx >= 0
    && workingItems[lastIdx]!.type === 'user'
    && currentTail.kind === 'user'
  ) {
    const trailingUser = workingItems[lastIdx] as UsfUserItem;
    let lastRawUuid = currentTail.lastRawUuid;
    let scan = 0;
    while (scan < deltaListed.length) {
      if (consumed.has(scan)) {
        scan++;
        continue;
      }
      const rec = deltaListed[scan]!;
      if (
        rec.kind === 'message'
        && rec.role === 'user'
        && rec.content_type !== 'tool_result'
        && (rec.harness_kind ?? null) === null
        && !rec.is_meta
        && !rec.is_sidechain
        && (!rec.agent_id || rec.agent_id === rec.session_id)
        && rec.timestamp != null
        && isUsfTime(rec.timestamp)
        && rec.timestamp === trailingUser.at
        && stateOf(rec.visibility).state === trailingUser.state
        && rec.parent_uuid === lastRawUuid
      ) {
        (trailingUser as { content: UsfContent }).content = [
          ...toContentParts(trailingUser.content),
          { type: 'text', text: rec.text ?? '' },
        ];
        lastRawUuid = rec.uuid;
        emittedMap.set(rec.uuid, trailingUser.id);
        consumed.add(scan);
        currentTail = {
          kind: 'user',
          itemId: trailingUser.id,
          lastRawUuid,
          ...(trailingUser.at ? { at: trailingUser.at } : {}),
          ...(trailingUser.state ? { state: trailingUser.state } : {}),
        };
        scan++;
      } else {
        break;
      }
    }
  }

  // Seam Rule 1: Attach `ToolResultRecord`s matching `existingToolCalls` in `workingItems`.
  const workingItemById = new Map<string, UsfItem>();
  for (const it of workingItems) {
    if (it.type === 'user' || it.type === 'assistant' || it.type === 'system') {
      workingItemById.set(it.id, it);
    }
  }
  const matchedResultsByCarrierMsg = new Map<string, ToolResultRecord[]>();
  deltaListed.forEach((rec, idx) => {
    if (consumed.has(idx) || rec.kind !== 'tool_result') return;
    const targetCall = existingToolCalls.get(rec.tool_use_id);
    if (!targetCall) return;
    const carrier = messagesInDelta.get(rec.message_uuid);
    let rawResAt: string | null = carrier?.timestamp ?? null;
    if (rawResAt == null && rec.message_uuid) {
      if (db !== null) {
        const storedCarrier = db
          .prepare('SELECT timestamp FROM messages WHERE session_id = ? AND uuid = ?')
          .get(sessionId, rec.message_uuid);
        if (storedCarrier && typeof storedCarrier.timestamp === 'string') {
          rawResAt = storedCarrier.timestamp;
        }
      } else {
        const existingCarrierItem = workingItemById.get(rec.message_uuid);
        if (existingCarrierItem) {
          rawResAt = existingCarrierItem.at ?? null;
        } else {
          unresolvedExternal = true;
        }
      }
    }
    const resAt = rawResAt != null && isUsfTime(rawResAt) ? rawResAt : undefined;
    (targetCall as { file?: string }).file = targetCall.file ?? rec.file_path ?? undefined;
    if (targetCall.file === undefined) delete (targetCall as { file?: string }).file;
    (targetCall as { result?: unknown }).result = {
      ...(resAt ? { at: resAt } : {}),
      content: rec.content ?? '',
      ...(rec.is_error ? { error: true as const } : {}),
    };
    consumed.add(idx);
    const b = matchedResultsByCarrierMsg.get(rec.message_uuid) ?? [];
    b.push(rec);
    matchedResultsByCarrierMsg.set(rec.message_uuid, b);
  });

  // Seam Rule 1b: Consume carrier `content_type === 'tool_result'` messages whose results attached to `workingItems`
  // when they carry no extra non-result text and no unconsumed orphan tool results.
  const absorbedCarrierUuids = new Set<string>();
  deltaListed.forEach((rec, idx) => {
    if (consumed.has(idx) || rec.kind !== 'message' || rec.content_type !== 'tool_result') return;
    const allResultsForCarrier = resultsByMsgInDelta.get(rec.uuid) ?? [];
    const matchedForCarrier = matchedResultsByCarrierMsg.get(rec.uuid) ?? [];
    if (matchedForCarrier.length === 0) return;
    const hasUnmatchedResult = allResultsForCarrier.some((entry) => !consumed.has(entry.index));
    if (hasUnmatchedResult) return;
    const text = (rec.text ?? '').trim();
    const hasExtraText = text.length > 0 && !matchedForCarrier.some((r) => (r.content ?? '').trim() === text);
    if (hasExtraText) return;

    consumed.add(idx);
    absorbedCarrierUuids.add(rec.uuid);
    // Forward parent chain across the absorbed tool-result carrier message
    let parentCursor = rec.parent_uuid;
    const seen = new Set<string>([rec.uuid]);
    let forwardedTarget: string | undefined;
    let terminatedAtNull = parentCursor === null;
    while (parentCursor !== null) {
      if (seen.has(parentCursor)) break;
      seen.add(parentCursor);
      const mapped = emittedMap.get(parentCursor);
      if (mapped !== undefined) {
        forwardedTarget = mapped;
        break;
      }
      const inDelta = messagesInDelta.get(parentCursor);
      if (inDelta) {
        if (db === null && !absorbedCarrierUuids.has(parentCursor)) {
          // Unabsorbed message in delta will be emitted as its own causal item;
          // pre-forwarding across it before buildUsfItemsFromRecords would skip it.
          unresolvedExternal = true;
          break;
        }
        parentCursor = inDelta.parent_uuid;
        if (parentCursor === null) terminatedAtNull = true;
        continue;
      }
      if (db !== null) {
        forwardedTarget = lookupStoredMessageCausalId(db, sessionId, parentCursor);
      } else {
        unresolvedExternal = true;
      }
      break;
    }
    if (forwardedTarget !== undefined) {
      emittedMap.set(rec.uuid, forwardedTarget);
    } else if (db === null && terminatedAtNull) {
      unresolvedExternal = true;
    } else if (lastCausalId !== null && (db !== null || rec.parent_uuid !== null)) {
      emittedMap.set(rec.uuid, lastCausalId);
    }
    currentTail = { kind: 'other' };
  });

  const remainingListed = deltaListed.filter((_, idx) => !consumed.has(idx));
  if (remainingListed.length === 0) {
    return {
      combinedItems: workingItems,
      nextCheckpoint: {
        sessionId,
        hasExplicitParents: explicitParentSeen,
        uuidToItemId: Object.fromEntries(emittedMap),
        tail: currentTail,
      },
      nextTailCwd: activeCwd,
      unresolvedExternal,
    };
  }

  // Deduplicate any re-emitted message UUID already present as a causal item in `workingItems`
  const existingItemIds = new Set(workingItems.map((it) => it.id));
  const dedupedRemaining = remainingListed.filter((r) => {
    if (r.kind === 'message' && existingItemIds.has(r.uuid)) return false;
    return true;
  });

  if (dedupedRemaining.length === 0) {
    return {
      combinedItems: workingItems,
      nextCheckpoint: {
        sessionId,
        hasExplicitParents: explicitParentSeen,
        uuidToItemId: Object.fromEntries(emittedMap),
        tail: currentTail,
      },
      nextTailCwd: activeCwd,
      unresolvedExternal,
    };
  }

  const built = buildUsfItemsFromRecords(dedupedRemaining, {
    top: options.top,
    agentStarted: options.agentStarted,
    initialCwd: activeCwd,
    initialPrevCausalId: lastCausalId,
    initialCausalCount: options.priorCausalBeforeList + causalInList,
    initialHasExplicitParents: explicitParentSeen,
    initialEmittedCausalIdByMsgUuid: emittedMap,
    knownExistingToolCallIds: new Set(existingToolCalls.keys()),
    resolveExternalParentCausalId: (rawParentUuid) => {
      if (db !== null) {
        return lookupStoredMessageCausalId(db, sessionId, rawParentUuid);
      }
      unresolvedExternal = true;
      return undefined;
    },
  });

  return {
    combinedItems: [...workingItems, ...built.items],
    nextCheckpoint: {
      sessionId,
      hasExplicitParents: built.hasExplicitParents,
      uuidToItemId: Object.fromEntries(built.emittedCausalIdByMsgUuid),
      tail: built.tailState,
    },
    nextTailCwd: built.activeCwd,
    unresolvedExternal,
  };
}

export type FoldMainTailDeltaResult =
  | { readonly ok: false }
  | {
      readonly ok: true;
      readonly tailTurns: readonly UsfTurn[];
      readonly nextCheckpoint: UsfMainTailCheckpoint;
    };

function sameNonUsageMessageFields(a: MessageRecord, b: MessageRecord): boolean {
  return (
    a.uuid === b.uuid
    && a.session_id === b.session_id
    && a.type === b.type
    && a.role === b.role
    && a.content_type === b.content_type
    && a.text === b.text
    && a.parent_uuid === b.parent_uuid
    && a.timestamp === b.timestamp
    && a.is_meta === b.is_meta
    && (a.harness_kind ?? null) === (b.harness_kind ?? null)
    && (a.visibility ?? 'visible') === (b.visibility ?? 'visible')
    && a.model === b.model
    && a.is_sidechain === b.is_sidechain
    && a.agent_id === b.agent_id
    && a.cwd === b.cwd
    && a.skill === b.skill
    && (a.call_id ?? null) === (b.call_id ?? null)
    && (a.source ?? null) === (b.source ?? null)
  );
}

function nonNegToken(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Pure DB-less incremental tail fold for main-transcript appends (used by remote sync).
 * Returns `{ ok: false }` whenever the delta cannot be resolved strictly against the open
 * tail turn (e.g. child/subagent records, snapshot resets, cross-turn tool results or parent
 * links), signaling the caller to fall back to a full `assembleUsf()` pass.
 */
export function foldMainTranscriptTailDelta(params: {
  readonly sessionId: string;
  readonly tailTurn: UsfTurn;
  readonly tailIndex: number;
  readonly agentStarted: boolean;
  readonly checkpoint: UsfMainTailCheckpoint;
  readonly records: readonly TranscriptRecord[];
  readonly allowUsageUpdateCoalesce?: boolean;
  readonly hasClosedMessageUuid?: (uuid: string) => boolean;
}): FoldMainTailDeltaResult {
  const {
    sessionId,
    tailTurn,
    tailIndex,
    agentStarted,
    checkpoint,
    records,
    allowUsageUpdateCoalesce = false,
    hasClosedMessageUuid,
  } = params;

  // Reject if the open tail turn holds an unlinked top-level run item (would require DB run links).
  if (tailTurn.items.some((item) => item.type === 'run')) {
    return { ok: false };
  }

  const tailToolCallIds = collectTurnToolCallMap(tailTurn.items);
  const tailKnownUuids = new Set<string>(Object.keys(checkpoint.uuidToItemId));
  const tailItemsById = new Map<string, UsfItem>();
  for (const item of tailTurn.items) {
    if (item.type === 'user' || item.type === 'assistant' || item.type === 'system') {
      tailKnownUuids.add(item.id);
      tailItemsById.set(item.id, item);
    }
  }

  // First pass: validate ownership, coalesce pure usage-only re-emissions within the same delta
  // (e.g. Codex incremental `pendingTokenUpdate`), and collect standalone tail-item usage updates.
  const mergedDeltaMsgByUuid = new Map<string, MessageRecord>();
  const tailUsageUpdates = new Map<string, MessageRecord>();
  const coalescedRecords: TranscriptRecord[] = [];
  const deltaToolCallIds = new Set<string>();

  for (const rec of records) {
    if (rec.kind === 'message') {
      if (rec.session_id !== sessionId || (rec.agent_id && rec.agent_id !== sessionId)) {
        return { ok: false };
      }
      // Transitioning from implicit to explicit parents retroactively changes earlier items (`parent: null`).
      if (!checkpoint.hasExplicitParents && rec.parent_uuid !== null) {
        return { ok: false };
      }
      const prevInDelta = mergedDeltaMsgByUuid.get(rec.uuid);
      if (prevInDelta !== undefined) {
        if (!allowUsageUpdateCoalesce) {
          return { ok: false };
        }
        const prevHadUsage =
          prevInDelta.input_tokens != null
          || prevInDelta.output_tokens != null
          || prevInDelta.cached_tokens != null
          || prevInDelta.reasoning_tokens != null;
        const nextHasUsage =
          rec.input_tokens != null
          || rec.output_tokens != null
          || rec.cached_tokens != null
          || rec.reasoning_tokens != null;
        if (prevHadUsage || !nextHasUsage || !sameNonUsageMessageFields(prevInDelta, rec)) {
          return { ok: false };
        }
        // Coalesce updated usage fields onto the original delta message record in place.
        const merged: MessageRecord = {
          ...prevInDelta,
          input_tokens: rec.input_tokens ?? prevInDelta.input_tokens,
          output_tokens: rec.output_tokens ?? prevInDelta.output_tokens,
          ...(rec.cached_tokens !== undefined ? { cached_tokens: rec.cached_tokens } : {}),
          ...(rec.reasoning_tokens !== undefined ? { reasoning_tokens: rec.reasoning_tokens } : {}),
        };
        mergedDeltaMsgByUuid.set(rec.uuid, merged);
        const slotIdx = coalescedRecords.indexOf(prevInDelta);
        if (slotIdx >= 0) coalescedRecords[slotIdx] = merged;
        continue;
      }
      if (!tailKnownUuids.has(rec.uuid) && hasClosedMessageUuid?.(rec.uuid)) {
        return { ok: false };
      }
      if (tailKnownUuids.has(rec.uuid)) {
        if (!allowUsageUpdateCoalesce) {
          return { ok: false };
        }
        // Only allow in-place usage update on a standalone (non-call_id-merged) assistant item in tailTurn.
        const existingItem = tailItemsById.get(rec.uuid);
        const isMergedCallIdTail =
          checkpoint.tail.kind === 'assistant'
          && checkpoint.tail.itemId === rec.uuid
          && checkpoint.tail.callId !== null;
        if (
          !existingItem
          || existingItem.type !== 'assistant'
          || !isPlainUsfAssistantRecord(rec)
          || (rec.call_id ?? null) !== null
          || isMergedCallIdTail
          || (existingItem.state ?? undefined) !== stateOf(rec.visibility).state
          || (existingItem.model ?? null) !== (rec.model ?? null)
          || (existingItem.skill ?? null) !== (rec.skill ?? null)
        ) {
          return { ok: false };
        }
        // Verify text matches for string-content assistant items; fall back for any non-usage divergence.
        if (typeof existingItem.content === 'string') {
          if (existingItem.content !== (rec.text ?? '')) return { ok: false };
        } else if (Array.isArray(existingItem.content)) {
          const contentOk =
            (rec.content_type === 'tool_use' && (rec.text ?? '') === '')
            || (rec.content_type === 'thinking'
              && existingItem.content.some(
                (p) => p.type === 'reasoning' && p.text === (rec.text ?? ''),
              ))
            || (rec.content_type === 'text'
              && existingItem.content.some(
                (p) => p.type === 'text' && p.text === (rec.text ?? ''),
              ));
          if (!contentOk) return { ok: false };
        }
        tailUsageUpdates.set(rec.uuid, rec);
        continue;
      }
      mergedDeltaMsgByUuid.set(rec.uuid, rec);
      coalescedRecords.push(rec);
      continue;
    }
    if (rec.kind === 'tool_call') {
      if (rec.session_id !== sessionId) return { ok: false };
      deltaToolCallIds.add(rec.id);
    }
    coalescedRecords.push(rec);
  }

  const deltaMsgUuids = new Set(mergedDeltaMsgByUuid.keys());
  const deltaListed: UsfListedRecord[] = [];
  const durations: MessageTurnDurationRecord[] = [];
  for (const rec of coalescedRecords) {
    if (rec.kind === 'delete-session') return { ok: false };
    if (rec.kind === 'session') {
      if (rec.id !== sessionId || rec.countMode === 'total') return { ok: false };
      continue;
    }
    if (rec.kind === 'subagent' || rec.kind === 'workflow' || rec.kind === 'workflow_agent') {
      return { ok: false };
    }
    if (rec.kind === 'message') {
      deltaListed.push(rec);
    } else if (rec.kind === 'tool_call') {
      if (!deltaMsgUuids.has(rec.message_uuid)) {
        return { ok: false };
      }
      deltaListed.push(rec);
    } else if (rec.kind === 'tool_result') {
      if (rec.session_id !== sessionId) return { ok: false };
      if (
        rec.message_uuid
        && !deltaMsgUuids.has(rec.message_uuid)
        && !tailKnownUuids.has(rec.message_uuid)
      ) {
        return { ok: false };
      }
      if (!deltaToolCallIds.has(rec.tool_use_id) && !tailToolCallIds.has(rec.tool_use_id)) {
        return { ok: false };
      }
      deltaListed.push(rec);
    } else if (rec.kind === 'summary') {
      if (rec.session_id !== sessionId) return { ok: false };
      deltaListed.push(rec);
    } else if (rec.kind === 'message-turn-duration') {
      // Overwrite vs sum semantics for existing turn durations or absorbed tool_result carriers require full assembly.
      const deltaOwner = mergedDeltaMsgByUuid.get(rec.uuid);
      const validNewCausal = deltaOwner !== undefined && deltaOwner.content_type !== 'tool_result';
      const validTailCausal = tailItemsById.has(rec.uuid);
      if (tailTurn.duration_ms !== undefined || (!validNewCausal && !validTailCausal)) {
        return { ok: false };
      }
      durations.push(rec);
    } else {
      return { ok: false };
    }
  }

  if (deltaListed.length === 0 && durations.length === 0 && tailUsageUpdates.size === 0) {
    return { ok: true, tailTurns: [tailTurn], nextCheckpoint: checkpoint };
  }

  const baseTailItems: UsfItem[] =
    tailUsageUpdates.size === 0
      ? [...tailTurn.items]
      : tailTurn.items.map((item): UsfItem => {
          if (item.type !== 'assistant') return item;
          const upd = tailUsageUpdates.get(item.id);
          if (!upd) return item;
          const nextUsage = clampSubsetUsage(
            nonNegToken(upd.input_tokens),
            nonNegToken(upd.cached_tokens),
            nonNegToken(upd.output_tokens),
            nonNegToken(upd.reasoning_tokens),
          );
          if (!nextUsage) {
            if (item.usage !== undefined) return item;
            return item;
          }
          return { ...item, usage: nextUsage };
        });

  const folded = foldItemSequenceOntoOpenList(null, sessionId, baseTailItems, deltaListed, {
    top: true,
    agentStarted,
    initialTailCwd: checkpoint.activeCwd,
    priorCausalBeforeList: tailIndex > 0 ? 1 : 0,
    checkpoint: {
      sessionId,
      hasExplicitParents: checkpoint.hasExplicitParents,
      uuidToItemId: { ...checkpoint.uuidToItemId },
      tail: checkpoint.tail,
    },
  });
  if (folded.unresolvedExternal) {
    return { ok: false };
  }

  const drafts: { items: UsfItem[]; duration_ms?: number }[] = [];
  const submits = (it: UsfItem) => it.type === 'user' && !it.state;
  for (const item of folded.combinedItems) {
    const activeTurnIdx = tailIndex + Math.max(0, drafts.length - 1);
    const currentHasSubmit = drafts.length > 0 && drafts[drafts.length - 1]!.items.some(submits);
    if (submits(item) && drafts.length > 0 && (currentHasSubmit || activeTurnIdx > 0)) {
      drafts.push({ items: [] });
    }
    if (drafts.length === 0) {
      drafts.push({
        items: [],
        ...(tailTurn.duration_ms !== undefined ? { duration_ms: tailTurn.duration_ms } : {}),
      });
    }
    drafts[drafts.length - 1]!.items.push(item);
  }
  if (drafts.length === 0) {
    return { ok: false };
  }

  if (durations.length > 0) {
    // Deduplicate same-UUID duration records by last valid value (matching `usf.ts` `durations.set()`).
    const dedupedDurations = new Map<string, MessageTurnDurationRecord>();
    for (const dur of durations) {
      const ms = dur.turn_duration_ms;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
        dedupedDurations.set(dur.uuid, dur);
      }
    }
    applyDurationsToDrafts([...dedupedDurations.values()], drafts, folded.nextCheckpoint.uuidToItemId);
  }

  const openTurnDraft = drafts[drafts.length - 1]!;
  const openItemIds = new Set(openTurnDraft.items.map((it) => it.id));
  const entries: Array<[string, string]> = [];
  for (const [rawUuid, itemId] of Object.entries(folded.nextCheckpoint.uuidToItemId)) {
    if (openItemIds.has(itemId)) entries.push([rawUuid, itemId]);
  }
  const boundedEntries =
    entries.length > MAX_TAIL_UUID_ENTRIES
      ? entries.slice(entries.length - MAX_TAIL_UUID_ENTRIES)
      : entries;

  const tailTurns: UsfTurn[] = drafts.map((d) => ({
    id: computeUsfTurnId(d, 'local'),
    ...(d.duration_ms !== undefined ? { duration_ms: d.duration_ms } : {}),
    items: d.items,
  }));

  return {
    ok: true,
    tailTurns,
    nextCheckpoint: {
      hasExplicitParents: folded.nextCheckpoint.hasExplicitParents,
      uuidToItemId: Object.fromEntries(boundedEntries),
      tail: folded.nextCheckpoint.tail,
      ...(folded.nextTailCwd !== undefined ? { activeCwd: folded.nextTailCwd } : {}),
    },
  };
}

function locateOwningTurnIndex(
  db: SqliteDb,
  sessionId: string,
  prevTurnIds: readonly string[],
  options: {
    readonly parentToolUseId: string | null;
    readonly parentAgentId?: string | null;
    readonly runId: string;
    readonly fallbackTimestamp: string | null;
  },
): { readonly turnIndex: number; readonly turn: UsfTurn } {
  const itemsHaveTarget = (items: readonly UsfItem[]): boolean => {
    for (const item of items) {
      if (item.type === 'run') {
        if (item.run.id === options.runId) return true;
        if (options.parentAgentId && item.run.id === options.parentAgentId) return true;
        if (item.run.kind === 'agent') {
          if (itemsHaveTarget(item.run.items)) return true;
        } else {
          for (const ag of item.run.agents) {
            if (ag.id === options.runId || (options.parentAgentId && ag.id === options.parentAgentId)) return true;
            if (itemsHaveTarget(ag.items)) return true;
          }
        }
      } else if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type !== 'tool_call') continue;
          if (options.parentToolUseId && part.id === options.parentToolUseId) return true;
          for (const r of part.runs ?? []) {
            if (r.id === options.runId || (options.parentAgentId && r.id === options.parentAgentId)) return true;
            if (r.kind === 'agent') {
              if (itemsHaveTarget(r.items)) return true;
            } else {
              for (const ag of r.agents) {
                if (ag.id === options.runId || (options.parentAgentId && ag.id === options.parentAgentId)) return true;
                if (itemsHaveTarget(ag.items)) return true;
              }
            }
          }
        }
      }
    }
    return false;
  };
  const turnHasTarget = (turn: UsfTurn): boolean => itemsHaveTarget(turn.items);

  let targetTs: string | null = null;
  if (options.parentToolUseId) {
    const tcRow = db
      .prepare(`
        SELECT m.timestamp AS ts
        FROM tool_calls tc
        JOIN messages m ON m.uuid = tc.message_uuid
        WHERE tc.session_id = ? AND (tc.id = ? OR tc.id = ?)
        LIMIT 1
      `)
      .get(sessionId, options.parentToolUseId, `${sessionId}:${options.parentToolUseId}`);
    if (typeof tcRow?.ts === 'string') targetTs = tcRow.ts;
  }
  if (!targetTs) {
    const agentMsgRow = db
      .prepare(
        'SELECT MIN(timestamp) AS min_ts FROM messages WHERE session_id = ? AND (agent_id = ? OR agent_id = ?)',
      )
      .get(sessionId, options.runId, `${sessionId}:${options.runId}`);
    if (typeof agentMsgRow?.min_ts === 'string') targetTs = agentMsgRow.min_ts;
  }
  if (!targetTs && options.fallbackTimestamp) {
    targetTs = options.fallbackTimestamp;
  }

  const spanRows = db
    .prepare('SELECT turn_id, min_at, max_at FROM usf_turns WHERE session_id = ?')
    .all(sessionId);
  const spanByTurnId = new Map<string, { minAt: string | null; maxAt: string | null }>();
  for (const r of spanRows) {
    spanByTurnId.set(String(r.turn_id), {
      minAt: typeof r.min_at === 'string' ? r.min_at : null,
      maxAt: typeof r.max_at === 'string' ? r.max_at : null,
    });
  }

  const checkedIndices = new Set<number>();
  if (targetTs !== null) {
    let timeBracketIndex = -1;
    for (let i = 0; i < prevTurnIds.length; i++) {
      const span = spanByTurnId.get(prevTurnIds[i]!);
      if (span?.minAt != null && span.minAt <= targetTs) {
        timeBracketIndex = i;
      }
      if (span?.minAt != null && span.maxAt != null && span.minAt <= targetTs && targetTs <= span.maxAt) {
        checkedIndices.add(i);
        const decoded = decodeStoredTurn(db, sessionId, prevTurnIds[i]!);
        if (turnHasTarget(decoded)) return { turnIndex: i, turn: decoded };
      }
    }
    if (!options.parentToolUseId && !options.parentAgentId && timeBracketIndex >= 0) {
      return {
        turnIndex: timeBracketIndex,
        turn: decodeStoredTurn(db, sessionId, prevTurnIds[timeBracketIndex]!),
      };
    }
  }

  // Check tail turn next (most common when tool_call has no timestamp or unlinked run)
  const tailIdx = prevTurnIds.length - 1;
  if (!checkedIndices.has(tailIdx)) {
    checkedIndices.add(tailIdx);
    const tailTurn = decodeStoredTurn(db, sessionId, prevTurnIds[tailIdx]!);
    if (turnHasTarget(tailTurn) || (!options.parentToolUseId && !options.parentAgentId)) {
      return { turnIndex: tailIdx, turn: tailTurn };
    }
  }

  // Rare fallback if timestamps were missing on the spawning turn: scan backwards
  for (let i = prevTurnIds.length - 2; i >= 0; i--) {
    if (checkedIndices.has(i)) continue;
    const decoded = decodeStoredTurn(db, sessionId, prevTurnIds[i]!);
    if (turnHasTarget(decoded)) return { turnIndex: i, turn: decoded };
  }

  return {
    turnIndex: tailIdx,
    turn: decodeStoredTurn(db, sessionId, prevTurnIds[tailIdx]!),
  };
}

function resolveChildOrOrphanLocalSourceRef(localSourceRef: string, unit: IndexUnit): string {
  if (isOrphanFamilyUnit(unit)) return unit.key;
  const candidate = localSourceRef || unit.key;
  if (isLocalBackingPathMissing(candidate) && !isLocalBackingPathMissing(unit.key)) {
    return dirname(unit.key);
  }
  return candidate;
}

function foldSameSessionChildUnit(
  db: SqliteDb,
  provider: ProviderAdapter,
  unit: IndexUnit,
  cursor: Cursor,
  records: readonly TranscriptRecord[],
  prevSession: SqliteRow | undefined,
  prevTurnIds: readonly string[],
  localMachine?: LocalMachineStamp,
): void {
  const targetSessionId = unit.sessionId;
  const sessionRec = records.find(
    (r): r is SessionRecord => r.kind === 'session' && r.id === targetSessionId,
  ) ?? null;
  const rootCwd = typeof prevSession?.project_path === 'string' && prevSession.project_path
    ? (normalizeUsfCwd(prevSession.project_path) ?? prevSession.project_path)
    : undefined;

  const wfRec = records.find((r): r is WorkflowRecord => r.kind === 'workflow') ?? null;
  if (wfRec || (unit.meta as { kind?: unknown } | undefined)?.kind === 'workflow') {
    if (!wfRec) return;
    const waRecords = records.filter((r): r is WorkflowAgentRecord => r.kind === 'workflow_agent');
    const wfMsgByUuid = new Map<string, MessageRecord>();
    for (const r of records) {
      if (r.kind === 'message') wfMsgByUuid.set(r.uuid, r);
    }
    const listedByAgent = new Map<string, UsfListedRecord[]>();
    for (const r of records) {
      if (r.kind === 'message' && r.agent_id) {
        const b = listedByAgent.get(r.agent_id) ?? [];
        b.push(r);
        listedByAgent.set(r.agent_id, b);
      } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
        const ownerMsg = wfMsgByUuid.get(r.message_uuid);
        if (ownerMsg?.agent_id) {
          const b = listedByAgent.get(ownerMsg.agent_id) ?? [];
          b.push(r);
          listedByAgent.set(ownerMsg.agent_id, b);
        }
      }
    }

    const wfAt = wfRec.timestamp != null && isUsfTime(wfRec.timestamp) ? wfRec.timestamp : undefined;
    let parsedResult: unknown;
    let hasResult = false;
    if (wfRec.result_json != null) {
      hasResult = true;
      try {
        parsedResult = JSON.parse(wfRec.result_json);
      } catch {
        parsedResult = wfRec.result_json;
      }
    }
    const wfAgentIdSet = new Set<string>(waRecords.map((m) => m.agent_id));
    const existingWfAgents = new Map<string, UsfAgentRun>();
    const cleanedWfOtherTurns = new Map<number, UsfTurn>();
    let locatedTurnIndex = 0;
    let locatedTurn: UsfTurn | null = null;

    const storedParentTc = db
      .prepare('SELECT parent_tool_use_id FROM workflows WHERE session_id = ? AND run_id = ?')
      .get(targetSessionId, wfRec.run_id);
    const parentToolUseId = wfRec.parent_tool_use_id
      ?? (typeof storedParentTc?.parent_tool_use_id === 'string' ? storedParentTc.parent_tool_use_id : null);

    if (prevTurnIds.length > 0) {
      const located = locateOwningTurnIndex(db, targetSessionId, prevTurnIds, {
        parentToolUseId,
        runId: wfRec.run_id,
        fallbackTimestamp: wfAt ?? null,
      });
      locatedTurnIndex = located.turnIndex;
      locatedTurn = located.turn;

      const harvestFromItems = (items: readonly UsfItem[]): void => {
        for (const item of items) {
          if (item.type === 'run') {
            if (item.run.kind === 'agent') {
              if (wfAgentIdSet.has(item.run.id) && !existingWfAgents.has(item.run.id)) {
                existingWfAgents.set(item.run.id, item.run);
              }
              harvestFromItems(item.run.items);
            } else {
              for (const ag of item.run.agents) {
                if (wfAgentIdSet.has(ag.id) && !existingWfAgents.has(ag.id)) {
                  existingWfAgents.set(ag.id, ag);
                }
              }
            }
          } else if (item.type === 'assistant' && Array.isArray(item.content)) {
            for (const part of item.content) {
              if (part.type === 'tool_call' && part.runs) {
                for (const r of part.runs) {
                  if (r.kind === 'agent') {
                    if (wfAgentIdSet.has(r.id) && !existingWfAgents.has(r.id)) {
                      existingWfAgents.set(r.id, r);
                    }
                    harvestFromItems(r.items);
                  } else {
                    for (const ag of r.agents) {
                      if (wfAgentIdSet.has(ag.id) && !existingWfAgents.has(ag.id)) {
                        existingWfAgents.set(ag.id, ag);
                      }
                    }
                  }
                }
              }
            }
          }
        }
      };

      const stripPriorWfAndStandaloneAgents = (
        items: readonly UsfItem[],
      ): { nextItems: UsfItem[]; changed: boolean } =>
        stripRunIdsFromItems(items, new Set<string>([wfRec.run_id, ...wfAgentIdSet]));

      harvestFromItems(locatedTurn.items);
      const strippedTarget = stripPriorWfAndStandaloneAgents(locatedTurn.items);
      if (strippedTarget.changed) {
        const draft = {
          items: strippedTarget.nextItems,
          ...(locatedTurn.duration_ms !== undefined ? { duration_ms: locatedTurn.duration_ms } : {}),
        };
        locatedTurn = {
          id: computeUsfTurnId(draft, 'local'),
          ...(locatedTurn.duration_ms !== undefined ? { duration_ms: locatedTurn.duration_ms } : {}),
          items: strippedTarget.nextItems,
        };
      }

      for (let idx = 0; idx < prevTurnIds.length; idx++) {
        if (idx === locatedTurnIndex) continue;
        const otherTurn = decodeStoredTurn(db, targetSessionId, prevTurnIds[idx]!);
        harvestFromItems(otherTurn.items);
        const strippedOther = stripPriorWfAndStandaloneAgents(otherTurn.items);
        if (strippedOther.changed) {
          if (strippedOther.nextItems.length > 0) {
            const draft = {
              items: strippedOther.nextItems,
              ...(otherTurn.duration_ms !== undefined ? { duration_ms: otherTurn.duration_ms } : {}),
            };
            cleanedWfOtherTurns.set(idx, {
              id: computeUsfTurnId(draft, 'local'),
              ...(otherTurn.duration_ms !== undefined ? { duration_ms: otherTurn.duration_ms } : {}),
              items: strippedOther.nextItems,
            });
          }
        }
      }
    }

    const wfAgents: UsfAgentRun[] = waRecords.map((meta) => {
      const ownListed = listedByAgent.get(meta.agent_id) ?? [];
      const priorAg = existingWfAgents.get(meta.agent_id);
      const items = ownListed.length > 0
        ? buildUsfItemsFromRecords(ownListed, {
            top: false,
            agentStarted: true,
            initialCwd: rootCwd,
          }).items
        : (priorAg?.items ?? []);
      const agName = meta.agent_type ?? priorAg?.name;
      const agDesc = meta.description ?? priorAg?.description;
      return {
        kind: 'agent',
        id: meta.agent_id,
        ...(agName ? { name: agName } : {}),
        ...(meta.label ? { label: meta.label } : {}),
        ...(agDesc ? { description: agDesc } : {}),
        ...(meta.phase ? { phase: meta.phase } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        ...(meta.state ? { status: meta.state } : {}),
        ...(typeof meta.duration_ms === 'number' && Number.isSafeInteger(meta.duration_ms) && meta.duration_ms >= 0
          ? { duration_ms: meta.duration_ms }
          : {}),
        ...(typeof meta.tokens === 'number' && Number.isSafeInteger(meta.tokens) && meta.tokens >= 0
          ? { tokens: meta.tokens }
          : {}),
        ...(typeof meta.tool_calls === 'number' && Number.isSafeInteger(meta.tool_calls) && meta.tool_calls >= 0
          ? { tool_calls: meta.tool_calls }
          : (items.length > 0 && priorAg?.tool_calls !== undefined ? { tool_calls: priorAg.tool_calls } : {})),
        items,
      };
    });

    const wfRun: UsfWorkflowRun = {
      kind: 'workflow',
      id: wfRec.run_id,
      ...(wfAt ? { at: wfAt } : {}),
      ...(wfRec.workflow_name ? { name: wfRec.workflow_name } : {}),
      ...(wfRec.task_id ? { task_id: wfRec.task_id } : {}),
      ...(wfRec.script ? { script: wfRec.script } : {}),
      ...(hasResult ? { result: parsedResult } : {}),
      ...(wfRec.status ? { status: wfRec.status } : {}),
      ...(typeof wfRec.duration_ms === 'number' && Number.isSafeInteger(wfRec.duration_ms) && wfRec.duration_ms >= 0
        ? { duration_ms: wfRec.duration_ms }
        : {}),
      ...(typeof wfRec.total_tokens === 'number' && Number.isSafeInteger(wfRec.total_tokens) && wfRec.total_tokens >= 0
        ? { tokens: wfRec.total_tokens }
        : {}),
      agents: wfAgents,
    };

    if (prevTurnIds.length === 0 || locatedTurn === null) {
      const singleTurns = attachRunIntoTurns([], wfRun, parentToolUseId);
      const { envelope, localSourceRef } = buildEnvelopeForSession(
        targetSessionId,
        prevSession,
        sessionRec,
        provider.name,
        singleTurns,
      );
      persistUsf(db, envelope, {
        storeTurns: true,
        localSourceRef: resolveChildOrOrphanLocalSourceRef(localSourceRef, unit),
        ...(localMachine ? { localMachine } : {}),
      });
      return;
    }

    const [patchedTurn] = attachRunIntoTurns([locatedTurn], wfRun, parentToolUseId, locatedTurnIndex);
    const turnsInput: UsfTurnInput[] = prevTurnIds.map((tid, idx) => {
      if (idx === locatedTurnIndex) return patchedTurn!;
      return cleanedWfOtherTurns.get(idx) ?? { ref: tid };
    });
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      sessionRec,
      provider.name,
      turnsInput,
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: resolveChildOrOrphanLocalSourceRef(localSourceRef, unit),
      ...(localMachine ? { localMachine } : {}),
    });
    return;
  }

  // Same-session subagent or workflow-agent transcript unit
  const subRec = records.find((r): r is SubagentRecord => r.kind === 'subagent') ?? null;
  const wfAgentRec = records.find((r): r is WorkflowAgentRecord => r.kind === 'workflow_agent') ?? null;
  const agentId = subRec?.agent_id
    ?? wfAgentRec?.agent_id
    ?? records.find((r): r is MessageRecord => r.kind === 'message' && Boolean(r.agent_id))?.agent_id
    ?? unit.agentId
    ?? null;
  if (!agentId) return;
  const candidateAgentIds = new Set<string>([
    agentId,
    ...(unit.agentId ? [unit.agentId, `${targetSessionId}:${unit.agentId}`] : []),
  ]);

  const storedSub = db
    .prepare('SELECT parent_tool_use_id, agent_type, description, duration_ms, total_tokens FROM subagents WHERE session_id = ? AND (agent_id = ? OR agent_id = ?)')
    .get(targetSessionId, agentId, `${targetSessionId}:${agentId}`);
  const storedWfAg = db
    .prepare('SELECT run_id, agent_type, description, phase, label, model, state, duration_ms, tokens FROM workflow_agents WHERE session_id = ? AND (agent_id = ? OR agent_id = ?)')
    .get(targetSessionId, agentId, `${targetSessionId}:${agentId}`);
  const rawMetaWorkflowRunId = (unit.meta as { workflowRunId?: unknown } | undefined)?.workflowRunId;
  const scopedMetaWorkflowRunId = typeof rawMetaWorkflowRunId === 'string' && rawMetaWorkflowRunId.length > 0
    ? (agentId.startsWith(`${targetSessionId}:`) && !rawMetaWorkflowRunId.startsWith(`${targetSessionId}:`)
        ? `${targetSessionId}:${rawMetaWorkflowRunId}`
        : rawMetaWorkflowRunId)
    : null;
  const declaredWorkflowRunId = wfAgentRec?.run_id
    ?? (typeof storedWfAg?.run_id === 'string' && storedWfAg.run_id ? storedWfAg.run_id : null)
    ?? scopedMetaWorkflowRunId;

  const parentToolUseId = subRec?.parent_tool_use_id
    ?? (typeof storedSub?.parent_tool_use_id === 'string' ? storedSub.parent_tool_use_id : null);
  const parentAgentId = subRec?.parent_agent_id && subRec.parent_agent_id !== agentId
    ? subRec.parent_agent_id
    : null;

  const deltaListed = records.filter(
    (r): r is UsfListedRecord =>
      r.kind === 'message' || r.kind === 'tool_call' || r.kind === 'tool_result' || r.kind === 'summary',
  );
  const firstMsgTs = deltaListed.find(
    (r): r is MessageRecord => r.kind === 'message' && r.timestamp != null && isUsfTime(r.timestamp),
  )?.timestamp ?? null;

  const isSnapshotReplace =
    cursor === null
    || records.some((r) => r.kind === 'delete-session')
    || (sessionRec !== null && sessionRec.countMode === 'total');

  let existingAgentRun: UsfAgentRun | null = null;
  let owningWorkflowRunId: string | null = null;
  let targetTurnIndex = 0;
  let targetTurn: UsfTurn | null = null;
  const cleanedOtherTurns = new Map<number, UsfTurn>();

  if (prevTurnIds.length > 0) {
    const located = locateOwningTurnIndex(db, targetSessionId, prevTurnIds, {
      parentToolUseId,
      parentAgentId,
      runId: agentId,
      fallbackTimestamp: firstMsgTs,
    });
    targetTurnIndex = located.turnIndex;
    targetTurn = located.turn;

    const findAndStripInItems = (
      items: readonly UsfItem[],
      stripRun: boolean,
    ): { found: UsfAgentRun | null; nextItems: UsfItem[]; changed: boolean } => {
      let found: UsfAgentRun | null = null;
      let changed = false;
      const nextItems: UsfItem[] = [];
      for (const item of items) {
        if (found) {
          nextItems.push(item);
          continue;
        }
        if (item.type === 'run') {
          if (item.run.kind === 'agent' && candidateAgentIds.has(item.run.id)) {
            found = item.run;
            if (stripRun) {
              changed = true;
              continue;
            }
            nextItems.push(item);
            continue;
          }
          if (item.run.kind === 'agent') {
            const inner = findAndStripInItems(item.run.items, stripRun);
            if (inner.found) {
              found = inner.found;
              if (inner.changed) {
                changed = true;
                nextItems.push({ ...item, run: { ...item.run, items: inner.nextItems } });
              } else {
                nextItems.push(item);
              }
              continue;
            }
          } else {
            const directWfAg = item.run.agents.find((ag) => candidateAgentIds.has(ag.id));
            if (directWfAg) {
              found = directWfAg;
              owningWorkflowRunId = item.run.id;
              nextItems.push(item);
              continue;
            }
            let wfChanged = false;
            const nextAgents = item.run.agents.map((ag) => {
              if (found) return ag;
              const inner = findAndStripInItems(ag.items, stripRun);
              if (inner.found) {
                found = inner.found;
                if (inner.changed) {
                  wfChanged = true;
                  return { ...ag, items: inner.nextItems };
                }
              }
              return ag;
            });
            if (wfChanged) {
              changed = true;
              nextItems.push({ ...item, run: { ...item.run, agents: nextAgents } });
              continue;
            }
          }
          nextItems.push(item);
          continue;
        }
        if (item.type === 'assistant' && Array.isArray(item.content)) {
          let hitPart = false;
          const nextParts = item.content.map((p): UsfAssistantPart => {
            if (found || p.type !== 'tool_call' || !p.runs) return p;
            const directHit = p.runs.find(
              (r: UsfRun): r is UsfAgentRun => r.kind === 'agent' && candidateAgentIds.has(r.id),
            );
            if (directHit) {
              found = directHit;
              if (!stripRun) return p;
              const kept = p.runs.filter((r: UsfRun) => !(r.kind === 'agent' && candidateAgentIds.has(r.id)));
              hitPart = true;
              const { runs: _oldRuns, ...restPart } = p;
              return kept.length > 0 ? { ...restPart, runs: kept } : restPart;
            }
            let nestedChanged = false;
            const nextRuns = p.runs.map((r: UsfRun): UsfRun => {
              if (found) return r;
              if (r.kind === 'agent') {
                const inner = findAndStripInItems(r.items, stripRun);
                if (inner.found) {
                  found = inner.found;
                  if (inner.changed) {
                    nestedChanged = true;
                    return { ...r, items: inner.nextItems };
                  }
                }
                return r;
              }
              let wfChanged = false;
              const directWfAg = r.agents.find((ag) => candidateAgentIds.has(ag.id));
              if (directWfAg) {
                found = directWfAg;
                owningWorkflowRunId = r.id;
                return r;
              }
              const nextAgents = r.agents.map((ag) => {
                if (found) return ag;
                const inner = findAndStripInItems(ag.items, stripRun);
                if (inner.found) {
                  found = inner.found;
                  if (inner.changed) {
                    wfChanged = true;
                    return { ...ag, items: inner.nextItems };
                  }
                }
                return ag;
              });
              if (wfChanged) {
                nestedChanged = true;
                return { ...r, agents: nextAgents };
              }
              return r;
            });
            if (nestedChanged) {
              hitPart = true;
              return { ...p, runs: nextRuns };
            }
            return p;
          });
          if (hitPart) {
            changed = true;
            nextItems.push({ ...item, content: nextParts });
            continue;
          }
        }
        nextItems.push(item);
      }
      return { found, nextItems, changed };
    };

    const findAndStripInTurn = (turn: UsfTurn, stripRun: boolean): { found: UsfAgentRun | null; stripped: UsfTurn | null } => {
      const res = findAndStripInItems(turn.items, stripRun);
      if (!res.found || !res.changed) return { found: res.found, stripped: null };
      const draft = {
        items: res.nextItems,
        ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
      };
      return {
        found: res.found,
        stripped: {
          id: computeUsfTurnId(draft, 'local'),
          ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
          items: res.nextItems,
        },
      };
    };

    const inTarget = findAndStripInTurn(targetTurn, Boolean(parentToolUseId || parentAgentId));
    if (inTarget.stripped) targetTurn = inTarget.stripped;
    if (!isSnapshotReplace && inTarget.found) {
      existingAgentRun = inTarget.found;
    }

    if (!existingAgentRun && !owningWorkflowRunId) {
      // Check other turns in case an unlinked UsfRunItem landed in T_k before `.meta.json` supplied `parent_tool_use_id` in T_j
      for (let idx = 0; idx < prevTurnIds.length; idx++) {
        if (idx === targetTurnIndex) continue;
        const otherTurn = decodeStoredTurn(db, targetSessionId, prevTurnIds[idx]!);
        const res = findAndStripInTurn(otherTurn, true);
        if (res.found) {
          if (!isSnapshotReplace) existingAgentRun = res.found;
          if (owningWorkflowRunId) {
            targetTurnIndex = idx;
            targetTurn = otherTurn;
            break;
          }
          if (res.stripped && res.stripped.items.length > 0) {
            cleanedOtherTurns.set(idx, res.stripped);
          }
          break;
        }
      }
    }
  }

  let nextAgentItems: UsfItem[];
  if (existingAgentRun && !isSnapshotReplace) {
    const checkpoint = readUnitTailCheckpoint(db, unit.key, targetSessionId);
    const lastSubCwd = [...existingAgentRun.items]
      .reverse()
      .find((it): it is UsfAssistantItem | UsfUserItem => (it.type === 'assistant' || it.type === 'user' || it.type === 'system') && Boolean(it.cwd))
      ?.cwd ?? rootCwd;
    const folded = foldItemSequenceOntoOpenList(
      db,
      targetSessionId,
      existingAgentRun.items,
      deltaListed,
      {
        top: false,
        agentStarted: true,
        initialTailCwd: lastSubCwd,
        priorCausalBeforeList: 0,
        checkpoint,
      },
    );
    nextAgentItems = relocateMatchingRunItemsIntoToolCalls(db, targetSessionId, folded.combinedItems);
    writeUnitTailCheckpoint(db, unit.key, folded.nextCheckpoint);
  } else {
    const built = buildUsfItemsFromRecords(deltaListed, {
      top: false,
      agentStarted: true,
      initialCwd: rootCwd,
    });
    nextAgentItems = relocateMatchingRunItemsIntoToolCalls(db, targetSessionId, built.items);
    writeUnitTailCheckpoint(db, unit.key, {
      sessionId: targetSessionId,
      hasExplicitParents: built.hasExplicitParents,
      uuidToItemId: Object.fromEntries(built.emittedCausalIdByMsgUuid),
      tail: built.tailState,
    });
  }

  const name = subRec?.agent_type
    ?? wfAgentRec?.agent_type
    ?? existingAgentRun?.name
    ?? (typeof storedSub?.agent_type === 'string' ? storedSub.agent_type : undefined)
    ?? (typeof storedWfAg?.agent_type === 'string' ? storedWfAg.agent_type : undefined);
  const description = subRec?.description
    ?? wfAgentRec?.description
    ?? existingAgentRun?.description
    ?? (typeof storedSub?.description === 'string' ? storedSub.description : undefined)
    ?? (typeof storedWfAg?.description === 'string' ? storedWfAg.description : undefined);
  const durationMs = subRec?.duration_ms
    ?? wfAgentRec?.duration_ms
    ?? existingAgentRun?.duration_ms
    ?? (typeof storedSub?.duration_ms === 'number' ? storedSub.duration_ms : undefined)
    ?? (typeof storedWfAg?.duration_ms === 'number' ? storedWfAg.duration_ms : undefined);
  const totalTokens = subRec?.total_tokens
    ?? wfAgentRec?.tokens
    ?? existingAgentRun?.tokens
    ?? (typeof storedSub?.total_tokens === 'number' ? storedSub.total_tokens : undefined)
    ?? (typeof storedWfAg?.tokens === 'number' ? storedWfAg.tokens : undefined);
  const phase = wfAgentRec?.phase
    ?? existingAgentRun?.phase
    ?? (typeof storedWfAg?.phase === 'string' ? storedWfAg.phase : undefined);
  const label = wfAgentRec?.label
    ?? existingAgentRun?.label
    ?? (typeof storedWfAg?.label === 'string' ? storedWfAg.label : undefined);
  const wfModel = wfAgentRec?.model
    ?? existingAgentRun?.model
    ?? (typeof storedWfAg?.model === 'string' ? storedWfAg.model : undefined);
  const wfStatus = wfAgentRec?.state
    ?? existingAgentRun?.status
    ?? (typeof storedWfAg?.state === 'string' ? storedWfAg.state : undefined);

  const agentRun: UsfAgentRun = {
    kind: 'agent',
    id: agentId,
    ...(name ? { name } : {}),
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(phase ? { phase } : {}),
    ...(wfModel ? { model: wfModel } : {}),
    ...(wfStatus ? { status: wfStatus } : {}),
    ...(typeof durationMs === 'number' && Number.isSafeInteger(durationMs) && durationMs >= 0
      ? { duration_ms: durationMs }
      : {}),
    ...(typeof totalTokens === 'number' && Number.isSafeInteger(totalTokens) && totalTokens >= 0
      ? { tokens: totalTokens }
      : {}),
    items: nextAgentItems,
  };

  const buildPlaceholderWorkflowForAgent = (wfId: string): { wf: UsfWorkflowRun; wfParentTc: string | null } => {
    const storedWfRow = db
      .prepare('SELECT parent_tool_use_id, workflow_name, timestamp FROM workflows WHERE session_id = ? AND run_id = ?')
      .get(targetSessionId, wfId);
    const wfParentTc = typeof storedWfRow?.parent_tool_use_id === 'string'
      ? storedWfRow.parent_tool_use_id
      : parentToolUseId;
    const wfAt = typeof storedWfRow?.timestamp === 'string' && isUsfTime(storedWfRow.timestamp)
      ? storedWfRow.timestamp
      : undefined;
    const wfName = typeof storedWfRow?.workflow_name === 'string' && storedWfRow.workflow_name
      ? storedWfRow.workflow_name
      : undefined;
    return {
      wfParentTc,
      wf: {
        kind: 'workflow',
        id: wfId,
        ...(wfAt ? { at: wfAt } : {}),
        ...(wfName ? { name: wfName } : {}),
        agents: [agentRun],
      },
    };
  };

  if (prevTurnIds.length === 0 || targetTurn === null) {
    let singleTurns: UsfTurn[];
    if (declaredWorkflowRunId) {
      const { wf, wfParentTc } = buildPlaceholderWorkflowForAgent(declaredWorkflowRunId);
      singleTurns = attachRunIntoTurns([], wf, wfParentTc, 0, null);
    } else {
      singleTurns = attachRunIntoTurns([], agentRun, parentToolUseId, 0, parentAgentId);
    }
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      sessionRec,
      provider.name,
      singleTurns,
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: resolveChildOrOrphanLocalSourceRef(localSourceRef, unit),
      ...(localMachine ? { localMachine } : {}),
    });
    return;
  }

  let patchedTurn: UsfTurn;
  if (owningWorkflowRunId) {
    const mergeWorkflowAgent = (ag: UsfAgentRun): UsfAgentRun => {
      const { tool_calls: _staleToolCalls, ...agBase } = ag;
      let countedCalls = 0;
      for (const it of nextAgentItems) {
        if (it.type === 'assistant' && Array.isArray(it.content)) {
          for (const p of it.content) {
            if (p.type === 'tool_call') countedCalls++;
          }
        }
      }
      const nextTc = nextAgentItems.length > 0
        ? countedCalls
        : (typeof ag.tool_calls === 'number' ? ag.tool_calls : undefined);
      return {
        ...agBase,
        ...agentRun,
        id: ag.id,
        ...(nextTc !== undefined ? { tool_calls: nextTc } : {}),
      };
    };
    const updateWfAgentInItems = (items: readonly UsfItem[]): UsfItem[] =>
      items.map((item): UsfItem => {
        if (item.type === 'run') {
          if (item.run.kind === 'workflow') {
            if (item.run.id !== owningWorkflowRunId) return item;
            return {
              ...item,
              run: {
                ...item.run,
                agents: item.run.agents.map((ag) =>
                  candidateAgentIds.has(ag.id) ? mergeWorkflowAgent(ag) : ag,
                ),
              },
            };
          }
          return {
            ...item,
            run: { ...item.run, items: updateWfAgentInItems(item.run.items) },
          };
        }
        if (item.type === 'assistant' && Array.isArray(item.content)) {
          return {
            ...item,
            content: item.content.map((part): UsfAssistantPart => {
              if (part.type !== 'tool_call' || !part.runs) return part;
              return {
                ...part,
                runs: part.runs.map((r: UsfRun): UsfRun => {
                  if (r.kind === 'agent') {
                    return { ...r, items: updateWfAgentInItems(r.items) };
                  }
                  if (r.id !== owningWorkflowRunId) return r;
                  return {
                    ...r,
                    agents: r.agents.map((ag: UsfAgentRun) =>
                      candidateAgentIds.has(ag.id) ? mergeWorkflowAgent(ag) : ag,
                    ),
                  };
                }),
              };
            }),
          };
        }
        return item;
      });
    const nextItems = updateWfAgentInItems(targetTurn.items);
    const draft = {
      items: nextItems,
      ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
    };
    patchedTurn = {
      id: computeUsfTurnId(draft, 'local'),
      ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
      items: nextItems,
    };
  } else if (declaredWorkflowRunId) {
    const { wf, wfParentTc } = buildPlaceholderWorkflowForAgent(declaredWorkflowRunId);
    patchedTurn = attachRunIntoTurns([targetTurn], wf, wfParentTc, targetTurnIndex, null)[0]!;
  } else {
    patchedTurn = attachRunIntoTurns([targetTurn], agentRun, parentToolUseId, targetTurnIndex, parentAgentId)[0]!;
  }
  const turnsInput: UsfTurnInput[] = prevTurnIds.map((tid, idx) => {
    if (idx === targetTurnIndex) return patchedTurn;
    const cleaned = cleanedOtherTurns.get(idx);
    return cleaned ?? { ref: tid };
  });
  const { envelope, localSourceRef } = buildEnvelopeForSession(
    targetSessionId,
    prevSession,
    sessionRec,
    provider.name,
    turnsInput,
  );
  persistUsf(db, envelope, {
    storeTurns: true,
    localSourceRef: resolveChildOrOrphanLocalSourceRef(localSourceRef, unit),
    ...(localMachine ? { localMachine } : {}),
  });
}

function foldMainTranscriptDelta(
  db: SqliteDb,
  provider: ProviderAdapter,
  unit: IndexUnit,
  records: readonly TranscriptRecord[],
  prevSession: SqliteRow | undefined,
  prevUsf: SqliteRow,
  prevTurnIds: readonly string[],
  localMachine?: LocalMachineStamp,
): void {
  const targetSessionId = unit.sessionId;
  const sessionRec = records.find(
    (r): r is SessionRecord => r.kind === 'session' && r.id === targetSessionId,
  ) ?? null;
  const agentStarted = sessionRec !== null
    ? sessionRec.started_by === 'agent'
    : prevSession?.started_by === 'agent';

  const deltaListed: UsfListedRecord[] = [];
  const durations: MessageTurnDurationRecord[] = [];
  const inlineSubagents: SubagentRecord[] = [];
  const childMsgUuids = new Set<string>();
  const sameSessionChildByAgent = new Map<string, TranscriptRecord[]>();
  const sameSessionWorkflowRecords: TranscriptRecord[] = [];

  for (const r of records) {
    if (r.kind === 'message' && r.agent_id && r.agent_id !== targetSessionId) {
      childMsgUuids.add(r.uuid);
    }
  }

  for (const r of records) {
    if (r.kind === 'message') {
      if (!r.agent_id || r.agent_id === targetSessionId) {
        deltaListed.push(r);
      } else {
        const bucket = sameSessionChildByAgent.get(r.agent_id) ?? [];
        bucket.push(r);
        sameSessionChildByAgent.set(r.agent_id, bucket);
      }
    } else if (r.kind === 'tool_call' || r.kind === 'tool_result') {
      let ownerAgentId: string | null = null;
      if (childMsgUuids.has(r.message_uuid)) {
        const ownerMsg = records.find(
          (m): m is MessageRecord => m.kind === 'message' && m.uuid === r.message_uuid,
        );
        ownerAgentId = ownerMsg?.agent_id ?? null;
      } else if (!records.some((m) => m.kind === 'message' && m.uuid === r.message_uuid)) {
        ownerAgentId = lookupStoredToolOwnerAgentId(db, targetSessionId, r);
      }
      if (ownerAgentId && ownerAgentId !== targetSessionId) {
        const bucket = sameSessionChildByAgent.get(ownerAgentId) ?? [];
        bucket.push(r);
        sameSessionChildByAgent.set(ownerAgentId, bucket);
      } else {
        deltaListed.push(r);
      }
    } else if (r.kind === 'summary') {
      deltaListed.push(r);
    } else if (r.kind === 'message-turn-duration') {
      durations.push(r);
    } else if (r.kind === 'subagent') {
      inlineSubagents.push(r);
      if (r.session_id === targetSessionId && r.agent_id !== targetSessionId) {
        const bucket = sameSessionChildByAgent.get(r.agent_id) ?? [];
        bucket.push(r);
        sameSessionChildByAgent.set(r.agent_id, bucket);
      }
    } else if (r.kind === 'workflow' || r.kind === 'workflow_agent') {
      sameSessionWorkflowRecords.push(r);
    }
  }

  const flushInlineChildDeltas = (carrySessionRec: SessionRecord | null = null) => {
    if (sameSessionChildByAgent.size === 0 && sameSessionWorkflowRecords.length === 0) return;
    const readFreshTurnIds = (): string[] => {
      const row = db.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(targetSessionId);
      return row && typeof row.turn_ids_json === 'string' ? (JSON.parse(row.turn_ids_json) as string[]) : [];
    };
    const freshPrevSession = () => db.prepare('SELECT * FROM sessions WHERE id = ?').get(targetSessionId);
    const toolCallOwnerAgent = new Map<string, string>();
    for (const [childAid, childRecs] of sameSessionChildByAgent) {
      for (const rec of childRecs) {
        if (rec.kind === 'tool_call') toolCallOwnerAgent.set(rec.id, childAid);
      }
    }
    const parentByAgent = new Map<string, string>();
    for (const sub of inlineSubagents) {
      if (sub.session_id !== targetSessionId || !sameSessionChildByAgent.has(sub.agent_id)) continue;
      if (sub.parent_agent_id && sub.parent_agent_id !== sub.agent_id && sameSessionChildByAgent.has(sub.parent_agent_id)) {
        parentByAgent.set(sub.agent_id, sub.parent_agent_id);
      } else if (sub.parent_tool_use_id) {
        const tcOwner = toolCallOwnerAgent.get(sub.parent_tool_use_id);
        if (tcOwner && tcOwner !== sub.agent_id) parentByAgent.set(sub.agent_id, tcOwner);
      }
    }
    const orderedChildIds: string[] = [];
    const visited = new Set<string>();
    const visiting = new Set<string>();
    const visitChild = (aid: string) => {
      if (visited.has(aid) || visiting.has(aid)) return;
      visiting.add(aid);
      const p = parentByAgent.get(aid);
      if (p && sameSessionChildByAgent.has(p)) visitChild(p);
      visiting.delete(aid);
      visited.add(aid);
      orderedChildIds.push(aid);
    };
    for (const childAid of sameSessionChildByAgent.keys()) visitChild(childAid);

    for (let idx = 0; idx < orderedChildIds.length; idx++) {
      const childAid = orderedChildIds[idx]!;
      const childRecs = sameSessionChildByAgent.get(childAid)!;
      const attachSession = carrySessionRec !== null
        && sameSessionWorkflowRecords.length === 0
        && idx === orderedChildIds.length - 1;
      foldSameSessionChildUnit(
        db,
        provider,
        { ...unit, key: `${unit.key}#agent:${childAid}`, isSubagent: true, agentId: childAid },
        'delta',
        attachSession ? [...childRecs, carrySessionRec] : childRecs,
        freshPrevSession(),
        readFreshTurnIds(),
        localMachine,
      );
    }
    if (sameSessionWorkflowRecords.length > 0) {
      foldSameSessionChildUnit(
        db,
        provider,
        { ...unit, key: `${unit.key}#workflows`, meta: { kind: 'workflow' } },
        'delta',
        carrySessionRec !== null ? [...sameSessionWorkflowRecords, carrySessionRec] : sameSessionWorkflowRecords,
        freshPrevSession(),
        readFreshTurnIds(),
        localMachine,
      );
    }
  };

  if (inlineSubagents.length > 0) {
    upsertCrossSessionSubagents(
      db,
      inlineSubagents.filter((s) => s.session_id !== targetSessionId),
    );
  }

  if (deltaListed.length === 0 && durations.length === 0) {
    if (sameSessionChildByAgent.size > 0 || sameSessionWorkflowRecords.length > 0) {
      flushInlineChildDeltas(sessionRec);
      return;
    }
    if (sessionRec !== null) {
      const turnRefs: UsfTurnInput[] = prevTurnIds.map((tid) => ({ ref: tid }));
      const { envelope, localSourceRef } = buildEnvelopeForSession(
        targetSessionId,
        prevSession,
        sessionRec,
        provider.name,
        turnRefs,
      );
      persistUsf(db, envelope, { storeTurns: true, localSourceRef: localSourceRef || unit.key });
    }
    return;
  }

  const firstDetected = deltaListed.find(
    (r): r is MessageRecord => r.kind === 'message' && typeof r.cwd === 'string' && r.cwd.trim().length > 0,
  )?.cwd;
  const normalizedDetected = firstDetected ? (normalizeUsfCwd(firstDetected) ?? firstDetected) : undefined;
  const initialTailCwd = typeof prevUsf.tail_cwd === 'string' && prevUsf.tail_cwd.length > 0
    ? prevUsf.tail_cwd
    : (typeof prevSession?.project_path === 'string' && prevSession.project_path.length > 0
      ? (normalizeUsfCwd(prevSession.project_path) ?? prevSession.project_path)
      : normalizedDetected);

  const checkpoint = readUnitTailCheckpoint(db, unit.key, targetSessionId);

  if (prevTurnIds.length === 0) {
    const folded = foldItemSequenceOntoOpenList(db, targetSessionId, [], deltaListed, {
      top: true,
      agentStarted,
      initialTailCwd,
      priorCausalBeforeList: 0,
      checkpoint,
    });
    writeUnitTailCheckpoint(db, unit.key, folded.nextCheckpoint);
    const items = relocateMatchingRunItemsIntoToolCalls(db, targetSessionId, folded.combinedItems);
    const drafts: { items: UsfItem[]; duration_ms?: number }[] = [];
    const submits = (it: UsfItem) => it.type === 'user' && !it.state;
    for (const item of items) {
      if (submits(item) && !(drafts.length === 1 && !drafts[0]!.items.some(submits))) {
        drafts.push({ items: [] });
      }
      if (drafts.length === 0) drafts.push({ items: [] });
      drafts[drafts.length - 1]!.items.push(item);
    }
    applyDurationsToDrafts(durations, drafts, folded.nextCheckpoint.uuidToItemId);
    const nextTurns: UsfTurn[] = drafts.map((d) => ({
      id: computeUsfTurnId(d, 'local'),
      ...(d.duration_ms !== undefined ? { duration_ms: d.duration_ms } : {}),
      items: d.items,
    }));
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      sessionRec,
      provider.name,
      nextTurns,
      normalizedDetected,
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: localSourceRef || unit.key,
      ...(localMachine ? { localMachine } : {}),
    });
    flushInlineChildDeltas();
    return;
  }

  const tailIdx = prevTurnIds.length - 1;
  const tailTurn = decodeStoredTurn(db, targetSessionId, prevTurnIds[tailIdx]!);
  const folded = foldItemSequenceOntoOpenList(
    db,
    targetSessionId,
    tailTurn.items,
    deltaListed,
    {
      top: true,
      agentStarted,
      initialTailCwd,
      priorCausalBeforeList: tailIdx > 0 ? 1 : 0,
      checkpoint,
    },
  );

  const combinedItems = relocateMatchingRunItemsIntoToolCalls(
    db,
    targetSessionId,
    folded.combinedItems,
  );

  // Split `combinedItems` (starting at turn `tailIdx`) into `[T'_{tailIdx}, T_{tailIdx+1}, ...]`
  const drafts: { items: UsfItem[]; duration_ms?: number }[] = [];
  const submits = (it: UsfItem) => it.type === 'user' && !it.state;
  for (const item of combinedItems) {
    const activeTurnIdx = tailIdx + Math.max(0, drafts.length - 1);
    const currentHasSubmit = drafts.length > 0 && drafts[drafts.length - 1]!.items.some(submits);
    if (
      submits(item)
      && drafts.length > 0
      && (currentHasSubmit || activeTurnIdx > 0)
    ) {
      drafts.push({ items: [] });
    }
    if (drafts.length === 0) {
      drafts.push({
        items: [],
        ...(tailTurn.duration_ms !== undefined ? { duration_ms: tailTurn.duration_ms } : {}),
      });
    }
    drafts[drafts.length - 1]!.items.push(item);
  }

  applyDurationsToDrafts(durations, drafts, folded.nextCheckpoint.uuidToItemId);

  // Keep only open-tail-turn UUID mappings in checkpoint so memory stays O(|T_open|)
  const openTurnDraft = drafts[drafts.length - 1];
  const openItemIds = new Set(openTurnDraft?.items.map((it) => it.id) ?? []);
  const prunedUuidMap: Record<string, string> = {};
  for (const [rawUuid, itemId] of Object.entries(folded.nextCheckpoint.uuidToItemId)) {
    if (openItemIds.has(itemId)) prunedUuidMap[rawUuid] = itemId;
  }
  writeUnitTailCheckpoint(db, unit.key, {
    ...folded.nextCheckpoint,
    uuidToItemId: prunedUuidMap,
  });

  const builtTailTurns: UsfTurn[] = drafts.map((d) => ({
    id: computeUsfTurnId(d, 'local'),
    ...(d.duration_ms !== undefined ? { duration_ms: d.duration_ms } : {}),
    items: d.items,
  }));

  const prefixRefs: UsfTurnInput[] = prevTurnIds.slice(0, tailIdx).map((tid) => ({ ref: tid }));
  const suffixInputs: UsfTurnInput[] = builtTailTurns.map((t, idx) =>
    idx === 0 && t.id === prevTurnIds[tailIdx] ? { ref: t.id } : t,
  );

  const { envelope, localSourceRef } = buildEnvelopeForSession(
    targetSessionId,
    prevSession,
    sessionRec,
    provider.name,
    [...prefixRefs, ...suffixInputs],
    normalizedDetected,
  );
  persistUsf(db, envelope, {
    storeTurns: true,
    localSourceRef: localSourceRef || unit.key,
    ...(localMachine ? { localMachine } : {}),
  });
  flushInlineChildDeltas();
}

function applyDurationsToDrafts(
  durations: readonly MessageTurnDurationRecord[],
  drafts: { items: UsfItem[]; duration_ms?: number }[],
  uuidToItemId: Readonly<Record<string, string>>,
): void {
  if (durations.length === 0 || drafts.length === 0) return;
  const itemIdToDraft = new Map<string, number>();
  drafts.forEach((draft, idx) => {
    for (const item of draft.items) itemIdToDraft.set(item.id, idx);
  });
  for (const dur of durations) {
    const ms = dur.turn_duration_ms;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) continue;
    const itemId = uuidToItemId[dur.uuid] ?? dur.uuid;
    const dIdx = itemIdToDraft.get(itemId);
    if (dIdx !== undefined) {
      drafts[dIdx]!.duration_ms = (drafts[dIdx]!.duration_ms ?? 0) + Math.round(ms);
    }
  }
}

/**
 * Consume one `IndexUnit` in `self-contained` mode (`usf_turns` lossless BLOBs + hot SQL projection)
 * while preserving the provider's native `index_state` cursor and `O(delta + |T_affected|)` complexity.
 */
export function persistSelfContainedUnit(
  db: SqliteDb,
  provider: ProviderAdapter,
  unit: IndexUnit,
  cursor: Cursor,
  localMachine?: LocalMachineStamp,
): Cursor {
  // 1. Control / observation units carry no session rows — intercept non-tombstone
  //    `delete-session` retractions so owning self-contained sessions strip the retracted
  //    run from `usf_turns` before `persist()` cascades `deleteSession()`, while honoring
  //    USF ownership fencing against imported/remote/fenced sessions.
  if (unit.sessionId === '') {
    const unitTombstone = isProviderTombstoneUnit(unit);
    const allowedUnitRetractIds: string[] = [];
    for (const retId of unit.retractSessionIds ?? []) {
      if (!unitTombstone) {
        const { blockedByFence } = retractNestedRunFromSelfContainedSessions(db, retId, provider.name, localMachine);
        if (!blockedByFence) allowedUnitRetractIds.push(retId);
      } else if (!isSessionFencedOrForeign(db, retId, provider.name, localMachine?.machineId)) {
        allowedUnitRetractIds.push(retId);
      }
    }
    const effectiveUnit: IndexUnit = unit.retractSessionIds === undefined
      ? unit
      : { ...unit, retractSessionIds: allowedUnitRetractIds };
    const rawGen = provider.parse(unit, cursor);
    function* interceptControlDeletes(): Generator<TranscriptRecord, Cursor> {
      let step = rawGen.next();
      try {
        while (!step.done) {
          if (step.value.kind === 'delete-session') {
            if (!unitTombstone) {
              const { blockedByFence } = retractNestedRunFromSelfContainedSessions(
                db,
                step.value.sessionId,
                provider.name,
                localMachine,
              );
              if (blockedByFence) {
                step = rawGen.next();
                continue;
              }
            } else if (isSessionFencedOrForeign(db, step.value.sessionId, provider.name, localMachine?.machineId)) {
              step = rawGen.next();
              continue;
            }
          }
          yield step.value;
          step = rawGen.next();
        }
        return step.value;
      } finally {
        if (!step.done) {
          try {
            rawGen.return?.(undefined as unknown as Cursor);
          } catch {
            // Never mask original parse failure.
          }
        }
      }
    }
    return persist(db, effectiveUnit, interceptControlDeletes(), localMachine ? { localMachine } : {});
  }

  const targetSessionId = unit.sessionId;
  const prevSession = db.prepare('SELECT * FROM sessions WHERE id = ?').get(targetSessionId);
  const prevUsf = db
    .prepare('SELECT session_id, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd FROM usf_sessions WHERE session_id = ?')
    .get(targetSessionId);
  const alreadySelfContained = Boolean(prevUsf && Number(prevUsf.turns_stored) === 1);
  const stagedPrevUsf = readPriorStagedUsfSession(db, targetSessionId);
  const stagedTurnIds: string[] = stagedPrevUsf && Number(stagedPrevUsf.turns_stored) === 1 && typeof stagedPrevUsf.turn_ids_json === 'string'
    ? (JSON.parse(stagedPrevUsf.turn_ids_json) as string[])
    : [];

  // 2. Existing local `'external'` session modified while in `'self-contained'` mode:
  //    perform a one-time lossless family upgrade from `cursor = null`.
  const unitIsTombstone = isProviderTombstoneUnit(unit);
  if (prevSession !== undefined && !alreadySelfContained) {
    if (unitIsTombstone) {
      return persist(db, unit, provider.parse(unit, cursor), localMachine ? { localMachine } : {});
    }
    return upgradeExternalSessionToSelfContained(db, provider, unit, localMachine);
  }

  // If an earlier sibling unit in the same batch upgraded the whole family at `cursor = null`,
  // advance `effectiveCursor` to the freshly committed checkpoint so delta lines are never replayed twice.
  const storedNow = cursor !== null ? readStoredProviderCursor(db, unit.key) : null;
  const effectiveCursor = cursor !== null && storedNow !== null ? storedNow : cursor;

  const { records, nextCursor } = drainParse(provider, unit, effectiveCursor);

  const retractedIds = new Set<string>(unit.retractSessionIds ?? []);
  for (const r of records) {
    if (r.kind === 'delete-session') retractedIds.add(r.sessionId);
  }

  const classification = classifyUnitRecords(db, unit, records, effectiveCursor);

  // 3. Empty stream / tombstone / guardian retraction handling
  if (classification.kind === 'empty') {
    if (retractedIds.size > 0) {
      const tombstone = unitIsTombstone;
      for (const retId of retractedIds) {
        const retSelfContained = getSessionStorageMode(db, retId) === 'self-contained';
        if (retSelfContained && tombstone) {
          // Retain self-contained session when its external file/DB row is deleted!
          // If its backing store still exists on disk (e.g. a deleted row inside a live SQLite store),
          // promote `machine_id = 'local'` so the provider stops re-emitting tombstones on future refreshes.
          const retRow = db.prepare('SELECT jsonl_path, machine_id FROM sessions WHERE id = ?').get(retId);
          const retPath = typeof retRow?.jsonl_path === 'string' ? retRow.jsonl_path : '';
          if (retPath && !isLocalBackingPathMissing(retPath)) {
            db.prepare("UPDATE sessions SET machine_id = COALESCE(NULLIF(machine_id, ''), 'local'), jsonl_path = ? WHERE id = ?").run(
              `usf://local-retained/${retId}`,
              retId,
            );
          }
          db.prepare('DELETE FROM index_state WHERE jsonl_path = ?').run(unit.key);
          deleteUnitTailCheckpoint(db, unit.key);
        } else {
          const blockedByFence = !tombstone
            ? retractNestedRunFromSelfContainedSessions(db, retId, provider.name, localMachine).blockedByFence
            : isSessionFencedOrForeign(db, retId, provider.name, localMachine?.machineId);
          if (!blockedByFence) deleteSession(db, retId);
          deleteUnitTailCheckpoint(db, unit.key);
          if (!tombstone) writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
          else db.prepare('DELETE FROM index_state WHERE jsonl_path = ?').run(unit.key);
        }
      }
      return nextCursor;
    }

    writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
    return nextCursor;
  }

  const prevTurnIds: string[] = alreadySelfContained && typeof prevUsf?.turn_ids_json === 'string'
    ? (JSON.parse(prevUsf.turn_ids_json) as string[])
    : [];

  // 4. Case A: Metadata-only `SessionRecord` patch -> O(1), zero turn decompressions!
  if (classification.kind === 'metadata-only' && alreadySelfContained) {
    const turnRefs: UsfTurnInput[] = prevTurnIds.map((tid) => ({ ref: tid }));
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      classification.sessionRecord,
      provider.name,
      turnRefs,
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: localSourceRef || unit.key,
      ...(localMachine ? { localMachine } : {}),
    });
    applyMemoryRedirectsAndRetractions(db, unit, retractedIds, undefined, unitIsTombstone, provider.name, localMachine);
    writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
    return nextCursor;
  }

  // 5. Case C: Same-session child subagent / workflow unit -> O(delta + |T_j|), single-turn patch!
  if (classification.kind === 'same-session-child') {
    foldSameSessionChildUnit(db, provider, unit, effectiveCursor, records, prevSession, prevTurnIds, localMachine);
    applyMemoryRedirectsAndRetractions(
      db,
      unit,
      retractedIds,
      retractedIds.size > 0 ? computeAllUuidAliases(targetSessionId, records) : undefined,
      unitIsTombstone,
      provider.name,
      localMachine,
    );
    writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
    return nextCursor;
  }

  // 6. Case B: Main transcript incremental delta -> O(delta + |T_k|), tail-turn patch!
  if (classification.kind === 'main-delta' && alreadySelfContained && prevUsf !== undefined) {
    foldMainTranscriptDelta(db, provider, unit, records, prevSession, prevUsf, prevTurnIds, localMachine);
    applyMemoryRedirectsAndRetractions(
      db,
      unit,
      retractedIds,
      retractedIds.size > 0 ? computeAllUuidAliases(targetSessionId, records) : undefined,
      unitIsTombstone,
      provider.name,
      localMachine,
    );
    writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
    return nextCursor;
  }

  // 7. Case D: Full-unit snapshot assembly (initial `cursor = null`, force rebuild, or snapshot provider)
  //    with `{ ref }` reuse for unchanged turns, ahead-of-main child run harvesting, and cross-session subagent links.
  const preservedCrossLinks = readCrossSessionChildLinks(db, targetSessionId);
  const crossSubagents: SubagentRecord[] = [];
  const ownRecords: TranscriptRecord[] = [];
  for (const r of records) {
    if (r.kind === 'subagent' && r.session_id !== targetSessionId) {
      crossSubagents.push(r);
    } else {
      ownRecords.push(r);
    }
  }

  const normalized = normalizeRecordsForFullAssembly(ownRecords);
  const assembled = assembleUsf(normalized);
  const hit = assembled.sessions.find((s) => s.session.id === targetSessionId) ?? assembled.sessions[0];
  const sessionRec = ownRecords.find(
    (r): r is SessionRecord => r.kind === 'session' && r.id === targetSessionId,
  ) ?? null;

  if (hit) {
    let concreteTurns: UsfTurn[] = [...hit.session.turns];
    // ADR-0024: Provider-agnostic recursive harvesting of prior stored self-contained subagent
    // and workflow runs across ahead-of-main sibling units (`main.usf_turns`) and pre-reset
    // force-rebuild staging (`temp.obelisk_prior_usf_turns`), honoring live-source precedence,
    // recursive anchor liveness, and explicit `delete-session` retractions.
    if ((prevTurnIds.length > 0 || stagedTurnIds.length > 0) && !isOrphanFamilyUnit(unit)) {
      const liveWorkflowRecordIds = new Set<string>(
        ownRecords.filter((r): r is WorkflowRecord => r.kind === 'workflow').map((r) => r.run_id),
      );
      concreteTurns = harvestPreservedSelfContainedRuns(
        db,
        targetSessionId,
        concreteTurns,
        [
          { kind: 'main', turnIds: prevTurnIds },
          { kind: 'staged', turnIds: stagedTurnIds },
        ],
        retractedIds,
        liveWorkflowRecordIds,
      );
    }

    const prevTurnIdSet = new Set(prevTurnIds);
    const turnsWithRefs: UsfTurnInput[] = concreteTurns.map((t) =>
      prevTurnIdSet.has(t.id) ? { ref: t.id } : t,
    );
    const localSourceRef = isOrphanFamilyUnit(unit)
      ? unit.key
      : (hit.source_ref
        ?? sessionRec?.jsonl_path
        ?? (typeof prevSession?.jsonl_path === 'string' && prevSession.jsonl_path ? prevSession.jsonl_path : unit.key));

    const res = persistUsf(
      db,
      {
        ...(hit.workspace ? { workspace: hit.workspace } : {}),
        session: {
          ...hit.session,
          turns: turnsWithRefs,
        },
      },
      { storeTurns: true, localSourceRef, ...(localMachine ? { localMachine } : {}) },
    );
    if (!res.ok) {
      throw new Error(`Failed to persist self-contained session "${targetSessionId}": missing turn refs`);
    }
  } else {
    const { envelope, localSourceRef } = buildEnvelopeForSession(
      targetSessionId,
      prevSession,
      sessionRec,
      provider.name,
      [],
    );
    persistUsf(db, envelope, {
      storeTurns: true,
      localSourceRef: isOrphanFamilyUnit(unit) ? unit.key : (localSourceRef || unit.key),
      ...(localMachine ? { localMachine } : {}),
    });
  }

  upsertCrossSessionSubagents(db, [...preservedCrossLinks, ...crossSubagents]);

  const checkpoint = computeCheckpointFromMainRecords(targetSessionId, ownRecords);
  writeUnitTailCheckpoint(
    db,
    unit.key,
    checkpoint,
  );
  writeChildTailCheckpointsFromRecords(db, unit.key, targetSessionId, ownRecords);
  applyMemoryRedirectsAndRetractions(
    db,
    unit,
    retractedIds,
    retractedIds.size > 0 ? computeAllUuidAliases(targetSessionId, ownRecords) : undefined,
    unitIsTombstone,
    provider.name,
    localMachine,
  );
  writeIndexStateCursor(db, unit.key, nextCursor, unit.indexMtime);
  return nextCursor;
}
