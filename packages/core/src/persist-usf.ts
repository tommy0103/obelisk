// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { isValidMachineId } from './machine-identity.ts';
import {
  TEXT_LIMIT,
  normalizeTranscriptTimestamp,
  sliceText,
  truncJson,
} from './parsing.ts';
import { deleteSession } from './persist.ts';
import type {
  HarnessKind,
  MessageRecord,
  MessageVisibility,
  SessionRecord,
  SubagentRecord,
  SummaryRecord,
  ToolCallRecord,
  ToolResultRecord,
  TranscriptRecord,
  WorkflowAgentRecord,
  WorkflowRecord,
} from './providers/types.ts';
import type { SqliteDb, SqliteRow, SqliteStatement } from './sqlite-types.ts';
import { runWriteTransaction, type WriteTxDb } from './tx.ts';
import {
  USF_VERSION,
  isUsfTime,
  normalizeUsfCwd,
  validateUsf,
  type UsfAgentRun,
  type UsfContent,
  type UsfEnvelope,
  type UsfItem,
  type UsfRun,
  type UsfSession,
  type UsfState,
  type UsfTurn,
  type UsfTurnInput,
  type UsfUsage,
  type UsfWorkflowRun,
} from './usf.ts';
import { validateUsfOriginParent } from './usf-model.ts';
import {
  encodeUsfTurnPayload,
  type UsfCompressionCodec,
} from './usf-codec.ts';
import {
  decodeStoredUsfTurnRow,
  encodeCasTurnPointer,
  type CasBlobRecord,
} from './cas-blobs.ts';

export type { UsfCompressionCodec };

export interface PersistUsfOptions {
  readonly textLimit?: number;
  readonly codec?: UsfCompressionCodec;
  readonly storeTurns?: boolean;
  readonly localSourceRef?: string;
  readonly scopeSessionId?: 'collision' | 'remote-machine';
  readonly scopeOriginParent?: 'remote-machine';
  readonly localMachine?: {
    readonly machineId: string;
    readonly machineName?: string | null;
  };
  readonly casBlobs?: ReadonlyMap<string, CasBlobRecord>;
  readonly blobsDir?: string;
}

export interface ProjectUsfOptions {
  readonly textLimit?: number;
  readonly sessionId?: string;
}

export const PENDING_ORIGIN_PARENT_KEY_PREFIX = '__pending_origin_parent__:';

interface PendingOriginParentRecord {
  readonly machineId: string;
  readonly source: string;
  readonly parentSessionId: string;
  readonly toolCallId?: string | null;
  readonly agentType?: string | null;
  readonly description?: string | null;
  readonly durationMs?: number | null;
  readonly totalTokens?: number | null;
}

export function parsePendingOriginParent(raw: unknown): PendingOriginParentRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (typeof obj.machineId !== 'string' || typeof obj.source !== 'string' || typeof obj.parentSessionId !== 'string' || !obj.parentSessionId) {
      return null;
    }
    return {
      machineId: obj.machineId,
      source: obj.source,
      parentSessionId: obj.parentSessionId,
      toolCallId: typeof obj.toolCallId === 'string' && obj.toolCallId ? obj.toolCallId : null,
      agentType: typeof obj.agentType === 'string' ? obj.agentType : null,
      description: typeof obj.description === 'string' ? obj.description : null,
      durationMs: typeof obj.durationMs === 'number' ? obj.durationMs : null,
      totalTokens: typeof obj.totalTokens === 'number' ? obj.totalTokens : null,
    };
  } catch {
    return null;
  }
}

export type PersistUsfResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly turnsTotal: number;
      readonly turnsWritten: number;
      readonly turnsReused: number;
      readonly turnsDeleted: number;
    }
  | {
      readonly ok: false;
      readonly reason: 'missing_turn_refs';
      readonly sessionId: string;
      readonly missingTurnRefs: string[];
    };

interface PreparedStatements {
  readonly getSession: SqliteStatement;
  readonly getUsfSession: SqliteStatement;
  readonly getUsfTurn: SqliteStatement;
  readonly hasUsfTurn: SqliteStatement;
  readonly insertUsfTurn: SqliteStatement;
  readonly deleteUsfTurn: SqliteStatement;
  readonly deleteAllUsfTurns: SqliteStatement;
  readonly upsertUsfSession: SqliteStatement;
  readonly upsertSession: SqliteStatement;
  readonly msgOwner: SqliteStatement;
  readonly tcOwner: SqliteStatement;
  readonly trOwner: SqliteStatement;
  readonly subOwner: SqliteStatement;
  readonly wfOwner: SqliteStatement;
  readonly waOwner: SqliteStatement;
  readonly sumOwner: SqliteStatement;
  readonly findSessionMsg: SqliteStatement;
  readonly upsertMsg: SqliteStatement;
  readonly upsertTc: SqliteStatement;
  readonly upsertTr: SqliteStatement;
  readonly upsertSub: SqliteStatement;
  readonly upsertOriginParentSub: SqliteStatement;
  readonly upsertWf: SqliteStatement;
  readonly upsertWa: SqliteStatement;
  readonly upsertSum: SqliteStatement;
  readonly delMsg: SqliteStatement;
  readonly delTc: SqliteStatement;
  readonly delTr: SqliteStatement;
  readonly delSub: SqliteStatement;
  readonly delWf: SqliteStatement;
  readonly delWa: SqliteStatement;
  readonly delSum: SqliteStatement;
  readonly clearTr: SqliteStatement;
  readonly clearTc: SqliteStatement;
  readonly clearMsg: SqliteStatement;
  readonly clearSub: SqliteStatement;
  readonly getChildSubLink: SqliteStatement;
  readonly listMismatchedPendingSubs: SqliteStatement;
  readonly upsertPendingOriginState: SqliteStatement;
  readonly deletePendingOriginState: SqliteStatement;
  readonly listPendingOriginStates: SqliteStatement;
  readonly healChildSubToolLink: SqliteStatement;
  readonly healPendingRemoteParentSub: SqliteStatement;
  readonly clearWa: SqliteStatement;
  readonly clearWf: SqliteStatement;
  readonly clearSum: SqliteStatement;
  readonly countMainVisible: SqliteStatement;
  readonly msgTimeBounds: SqliteStatement;
  readonly sumTimeBounds: SqliteStatement;
  readonly wfTimeBounds: SqliteStatement;
  readonly sessionCwds: SqliteStatement;
}

const STATEMENT_CACHE = new WeakMap<SqliteDb, PreparedStatements>();

function getStatements(db: SqliteDb): PreparedStatements {
  let cached = STATEMENT_CACHE.get(db);
  if (cached) return cached;
  cached = {
    getSession: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    getUsfSession: db.prepare(
      'SELECT session_id, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd FROM usf_sessions WHERE session_id = ?',
    ),
    getUsfTurn: db.prepare(
      'SELECT codec, min_at, max_at, payload FROM usf_turns WHERE session_id = ? AND turn_id = ?',
    ),
    hasUsfTurn: db.prepare('SELECT 1 FROM usf_turns WHERE session_id = ? AND turn_id = ?'),
    insertUsfTurn: db.prepare(
      'INSERT OR IGNORE INTO usf_turns (session_id, turn_id, codec, min_at, max_at, payload) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    deleteUsfTurn: db.prepare('DELETE FROM usf_turns WHERE session_id = ? AND turn_id = ?'),
    deleteAllUsfTurns: db.prepare('DELETE FROM usf_turns WHERE session_id = ?'),
    upsertUsfSession: db.prepare(`
      INSERT INTO usf_sessions (session_id, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        turns_stored = excluded.turns_stored,
        turn_ids_json = excluded.turn_ids_json,
        tail_msg_uuid = excluded.tail_msg_uuid,
        tail_cwd = excluded.tail_cwd
    `),
    upsertSession: db.prepare(`
      INSERT INTO sessions (
        id, title, project, project_path, started_at, ended_at,
        git_branch, version, message_count, jsonl_path, source,
        started_by, machine_id, machine_name, repo
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        project = excluded.project,
        project_path = excluded.project_path,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        git_branch = excluded.git_branch,
        version = excluded.version,
        message_count = excluded.message_count,
        jsonl_path = excluded.jsonl_path,
        source = excluded.source,
        started_by = excluded.started_by,
        machine_id = excluded.machine_id,
        machine_name = excluded.machine_name,
        repo = excluded.repo
    `),
    msgOwner: db.prepare('SELECT session_id FROM messages WHERE uuid = ?'),
    tcOwner: db.prepare('SELECT session_id FROM tool_calls WHERE id = ?'),
    trOwner: db.prepare('SELECT session_id FROM tool_results WHERE tool_use_id = ?'),
    subOwner: db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?'),
    wfOwner: db.prepare('SELECT session_id FROM workflows WHERE run_id = ?'),
    waOwner: db.prepare('SELECT session_id FROM workflow_agents WHERE agent_id = ?'),
    sumOwner: db.prepare('SELECT session_id FROM summaries WHERE id = ?'),
    findSessionMsg: db.prepare(
      'SELECT uuid, cwd, role, timestamp, substr(text, 1, 200) AS text_prefix, parent_uuid FROM messages WHERE session_id = ? AND (uuid = ? OR uuid = ?) LIMIT 1',
    ),
    upsertMsg: db.prepare(`
      INSERT INTO messages (
        uuid, session_id, type, parent_uuid, timestamp, role, text,
        content_type, is_meta, visibility, model, is_sidechain, agent_id,
        input_tokens, output_tokens, cwd, skill, turn_duration_ms, source, harness_kind
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(uuid) DO UPDATE SET
        session_id = excluded.session_id,
        type = excluded.type,
        parent_uuid = excluded.parent_uuid,
        timestamp = excluded.timestamp,
        role = excluded.role,
        text = excluded.text,
        content_type = excluded.content_type,
        is_meta = excluded.is_meta,
        visibility = excluded.visibility,
        model = excluded.model,
        is_sidechain = excluded.is_sidechain,
        agent_id = excluded.agent_id,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens,
        cwd = excluded.cwd,
        skill = excluded.skill,
        turn_duration_ms = excluded.turn_duration_ms,
        source = excluded.source,
        harness_kind = excluded.harness_kind
      WHERE messages.session_id IS NOT excluded.session_id
        OR messages.type IS NOT excluded.type
        OR messages.parent_uuid IS NOT excluded.parent_uuid
        OR messages.timestamp IS NOT excluded.timestamp
        OR messages.role IS NOT excluded.role
        OR messages.text IS NOT excluded.text
        OR messages.content_type IS NOT excluded.content_type
        OR messages.is_meta IS NOT excluded.is_meta
        OR messages.visibility IS NOT excluded.visibility
        OR messages.model IS NOT excluded.model
        OR messages.is_sidechain IS NOT excluded.is_sidechain
        OR messages.agent_id IS NOT excluded.agent_id
        OR messages.input_tokens IS NOT excluded.input_tokens
        OR messages.output_tokens IS NOT excluded.output_tokens
        OR messages.cwd IS NOT excluded.cwd
        OR messages.skill IS NOT excluded.skill
        OR messages.turn_duration_ms IS NOT excluded.turn_duration_ms
        OR messages.source IS NOT excluded.source
        OR messages.harness_kind IS NOT excluded.harness_kind
    `),
    upsertTc: db.prepare(`
      INSERT INTO tool_calls (id, message_uuid, session_id, name, presentation, input_json, file_path)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        message_uuid = excluded.message_uuid,
        session_id = excluded.session_id,
        name = excluded.name,
        presentation = excluded.presentation,
        input_json = excluded.input_json,
        file_path = excluded.file_path
      WHERE tool_calls.message_uuid IS NOT excluded.message_uuid
        OR tool_calls.session_id IS NOT excluded.session_id
        OR tool_calls.name IS NOT excluded.name
        OR tool_calls.presentation IS NOT excluded.presentation
        OR tool_calls.input_json IS NOT excluded.input_json
        OR tool_calls.file_path IS NOT excluded.file_path
    `),
    upsertTr: db.prepare(`
      INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, file_path, is_error)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_use_id) DO UPDATE SET
        message_uuid = excluded.message_uuid,
        session_id = excluded.session_id,
        content = excluded.content,
        file_path = excluded.file_path,
        is_error = excluded.is_error
      WHERE tool_results.message_uuid IS NOT excluded.message_uuid
        OR tool_results.session_id IS NOT excluded.session_id
        OR tool_results.content IS NOT excluded.content
        OR tool_results.file_path IS NOT excluded.file_path
        OR tool_results.is_error IS NOT excluded.is_error
    `),
    upsertSub: db.prepare(`
      INSERT INTO subagents (agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        session_id = excluded.session_id,
        parent_tool_use_id = COALESCE(excluded.parent_tool_use_id, subagents.parent_tool_use_id),
        agent_type = COALESCE(excluded.agent_type, subagents.agent_type),
        description = COALESCE(excluded.description, subagents.description),
        duration_ms = COALESCE(excluded.duration_ms, subagents.duration_ms),
        total_tokens = COALESCE(excluded.total_tokens, subagents.total_tokens)
    `),
    upsertOriginParentSub: db.prepare(`
      INSERT INTO subagents (agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        session_id = excluded.session_id,
        parent_tool_use_id = excluded.parent_tool_use_id,
        agent_type = COALESCE(excluded.agent_type, subagents.agent_type),
        description = COALESCE(excluded.description, subagents.description),
        duration_ms = COALESCE(excluded.duration_ms, subagents.duration_ms),
        total_tokens = COALESCE(excluded.total_tokens, subagents.total_tokens)
    `),
    upsertWf: db.prepare(`
      INSERT INTO workflows (
        run_id, session_id, parent_tool_use_id, task_id, script, result_json,
        timestamp, agent_count, duration_ms, total_tokens, status, workflow_name
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        session_id = excluded.session_id,
        parent_tool_use_id = COALESCE(excluded.parent_tool_use_id, workflows.parent_tool_use_id),
        task_id = excluded.task_id,
        script = excluded.script,
        result_json = excluded.result_json,
        timestamp = excluded.timestamp,
        agent_count = excluded.agent_count,
        duration_ms = excluded.duration_ms,
        total_tokens = excluded.total_tokens,
        status = excluded.status,
        workflow_name = excluded.workflow_name
    `),
    upsertWa: db.prepare(`
      INSERT INTO workflow_agents (
        agent_id, run_id, session_id, agent_type, description,
        phase, label, model, state, duration_ms, tokens, tool_calls
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        run_id = excluded.run_id,
        session_id = excluded.session_id,
        agent_type = excluded.agent_type,
        description = excluded.description,
        phase = excluded.phase,
        label = excluded.label,
        model = excluded.model,
        state = excluded.state,
        duration_ms = excluded.duration_ms,
        tokens = excluded.tokens,
        tool_calls = excluded.tool_calls
    `),
    upsertSum: db.prepare(`
      INSERT INTO summaries (id, session_id, timestamp, source, content, visibility, input_tokens, output_tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        timestamp = excluded.timestamp,
        source = excluded.source,
        content = excluded.content,
        visibility = excluded.visibility,
        input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens
    `),
    delMsg: db.prepare('DELETE FROM messages WHERE session_id = ? AND uuid = ?'),
    delTc: db.prepare('DELETE FROM tool_calls WHERE session_id = ? AND id = ?'),
    delTr: db.prepare('DELETE FROM tool_results WHERE session_id = ? AND tool_use_id = ?'),
    delSub: db.prepare('DELETE FROM subagents WHERE session_id = ? AND agent_id = ?'),
    delWf: db.prepare('DELETE FROM workflows WHERE session_id = ? AND run_id = ?'),
    delWa: db.prepare('DELETE FROM workflow_agents WHERE session_id = ? AND agent_id = ?'),
    delSum: db.prepare('DELETE FROM summaries WHERE session_id = ? AND id = ?'),
    clearTr: db.prepare('DELETE FROM tool_results WHERE session_id = ?'),
    clearTc: db.prepare('DELETE FROM tool_calls WHERE session_id = ?'),
    clearMsg: db.prepare('DELETE FROM messages WHERE session_id = ? OR agent_id = ?'),
    clearSub: db.prepare(`
      DELETE FROM subagents
      WHERE session_id = ?
        AND (agent_id = session_id OR NOT EXISTS (SELECT 1 FROM sessions cs WHERE cs.id = subagents.agent_id))
    `),
    getChildSubLink: db.prepare(
      'SELECT session_id FROM subagents WHERE agent_id = ? AND session_id != ?',
    ),
    listMismatchedPendingSubs: db.prepare(`
      SELECT sa.agent_id, sa.parent_tool_use_id, sa.agent_type, sa.description, sa.duration_ms, sa.total_tokens,
             cs.machine_id, cs.source
      FROM subagents sa
      JOIN sessions cs ON cs.id = sa.agent_id
      WHERE sa.session_id = ?
        AND NOT EXISTS (SELECT 1 FROM sessions ps WHERE ps.id = sa.session_id)
        AND (COALESCE(cs.machine_id, '') != COALESCE(?, '') OR COALESCE(cs.source, 'claude') != ?)
    `),
    upsertPendingOriginState: db.prepare(
      'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, replay_required, cursor) VALUES (?, 0, 0, 0, ?)',
    ),
    deletePendingOriginState: db.prepare('DELETE FROM index_state WHERE jsonl_path = ?'),
    listPendingOriginStates: db.prepare(
      "SELECT jsonl_path, cursor FROM index_state WHERE jsonl_path >= '__pending_origin_parent__:' AND jsonl_path < '__pending_origin_parent__;'",
    ),
    healChildSubToolLink: db.prepare(
      'UPDATE subagents SET parent_tool_use_id = ? WHERE session_id = ? AND parent_tool_use_id = ?',
    ),
    healPendingRemoteParentSub: db.prepare(`
      UPDATE subagents
      SET session_id = ?
      WHERE session_id = ?
        AND NOT EXISTS (SELECT 1 FROM sessions ps WHERE ps.id = subagents.session_id)
        AND EXISTS (
          SELECT 1 FROM sessions cs
          WHERE cs.id = subagents.agent_id
            AND cs.source = ?
            AND cs.machine_id = ?
        )
    `),
    clearWa: db.prepare('DELETE FROM workflow_agents WHERE session_id = ?'),
    clearWf: db.prepare('DELETE FROM workflows WHERE session_id = ?'),
    clearSum: db.prepare('DELETE FROM summaries WHERE session_id = ?'),
    countMainVisible: db.prepare(`
      SELECT COUNT(*) AS n FROM messages
      WHERE session_id = ?
        AND agent_id IS NULL
        AND COALESCE(visibility, 'visible') = 'visible'
        AND COALESCE(is_meta, 0) = 0
        AND NOT (content_type = 'thinking' AND parent_uuid IS NOT NULL AND uuid = parent_uuid || ':think')
    `),
    msgTimeBounds: db.prepare(
      'SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM messages WHERE session_id = ? AND timestamp IS NOT NULL',
    ),
    sumTimeBounds: db.prepare(
      'SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM summaries WHERE session_id = ? AND timestamp IS NOT NULL',
    ),
    wfTimeBounds: db.prepare(
      'SELECT MIN(timestamp) AS min_ts, MAX(timestamp) AS max_ts FROM workflows WHERE session_id = ? AND timestamp IS NOT NULL',
    ),
    sessionCwds: db.prepare(`
      SELECT cwd FROM messages
      WHERE session_id = ? AND cwd IS NOT NULL AND cwd != ''
      ORDER BY timestamp IS NULL, timestamp
    `),
  };
  STATEMENT_CACHE.set(db, cached);
  return cached;
}

function sqliteTxAdapter(db: SqliteDb): WriteTxDb {
  const candidate = db as SqliteDb & { isTransaction?: boolean; inTransaction?: boolean };
  return {
    exec: (sql) => db.exec(sql),
    inTransaction: () => Boolean(candidate.isTransaction ?? candidate.inTransaction),
  };
}

function runInWriteTx<T>(db: SqliteDb, label: string, work: () => T): T {
  const txDb = sqliteTxAdapter(db);
  if (txDb.inTransaction()) return work();
  return runWriteTransaction(txDb, work, { label });
}

function isTurnRef(entry: UsfTurnInput): entry is { readonly ref: string } {
  return (
    entry !== null
    && typeof entry === 'object'
    && Object.hasOwn(entry, 'ref')
    && !Object.hasOwn(entry, 'items')
  );
}

function normalizeAt(at: string | undefined): string | null {
  if (!at) return null;
  return normalizeTranscriptTimestamp(at) ?? at;
}

function visibilityFromState(state: UsfState | undefined): MessageVisibility {
  if (state === 'inactive') return 'inactive';
  if (state === 'hidden') return 'hidden';
  return 'visible';
}

function inputTokensOf(usage: UsfUsage | undefined): number | null {
  if (!usage) return null;
  if (typeof usage.input === 'number') return usage.input;
  if (typeof usage.cached === 'number') return usage.cached;
  return null;
}

function cachedTokensOf(usage: UsfUsage | undefined): number | null {
  if (!usage || typeof usage.cached !== 'number') return null;
  return usage.cached;
}

function outputTokensOf(usage: UsfUsage | undefined): number | null {
  if (!usage) return null;
  if (typeof usage.output === 'number') return usage.output;
  if (typeof usage.reasoning === 'number') return usage.reasoning;
  return null;
}

function reasoningTokensOf(usage: UsfUsage | undefined): number | null {
  if (!usage || typeof usage.reasoning !== 'number') return null;
  return usage.reasoning;
}

function minStr(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

function maxStr(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a > b ? a : b;
}

function projectContentText(
  content: UsfContent,
  textLimit: number,
  skillInstructions = false,
): { text: string | null; contentType: string } {
  if (typeof content === 'string') {
    return {
      text: sliceText(content, textLimit),
      contentType: skillInstructions ? 'skill_instructions' : 'text',
    };
  }
  const textParts: string[] = [];
  let hasImage = false;
  let hasFile = false;
  for (const part of content) {
    if (part.type === 'text') textParts.push(part.text);
    else if (part.type === 'image') hasImage = true;
    else if (part.type === 'file') hasFile = true;
  }
  if (textParts.length === 0) {
    return {
      text: null,
      contentType: hasImage ? 'image' : hasFile ? 'file' : 'unknown',
    };
  }
  return {
    text: sliceText(textParts.join('\n'), textLimit),
    contentType: skillInstructions
      ? 'skill_instructions'
      : hasImage || hasFile
        ? 'mixed'
        : 'text',
  };
}

function flattenContentString(content: UsfContent, textLimit: number): string {
  if (typeof content === 'string') return sliceText(content, textLimit);
  const textParts = content.filter((p) => p.type === 'text').map((p) => p.text);
  return sliceText(textParts.join('\n'), textLimit);
}

function computeTurnTimeSpan(turn: UsfTurn): { minAt: string | null; maxAt: string | null } {
  let minAt: string | null = null;
  let maxAt: string | null = null;
  const note = (at: string | undefined) => {
    if (!at || !isUsfTime(at)) return;
    const norm = normalizeAt(at);
    if (!norm) return;
    minAt = minStr(minAt, norm);
    maxAt = maxStr(maxAt, norm);
  };
  const visitRun = (run: UsfRun) => {
    if (run.kind === 'agent') {
      visitItems(run.items);
    } else {
      note(run.at);
      for (const agent of run.agents) visitItems(agent.items);
    }
  };
  const visitItems = (items: readonly UsfItem[]) => {
    for (const item of items) {
      note(item.at);
      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call') {
            note(part.result?.at);
            for (const r of part.runs ?? []) visitRun(r);
          }
        }
      } else if (item.type === 'run') {
        visitRun(item.run);
      }
    }
  };
  visitItems(turn.items);
  return { minAt, maxAt };
}

interface RawTurnKeySet {
  readonly messages: Set<string>;
  readonly toolCalls: Set<string>;
  readonly toolResults: Set<string>;
  readonly subagents: Set<string>;
  readonly workflows: Set<string>;
  readonly workflowAgents: Set<string>;
  readonly summaries: Set<string>;
}

function createEmptyKeySet(): RawTurnKeySet {
  return {
    messages: new Set(),
    toolCalls: new Set(),
    toolResults: new Set(),
    subagents: new Set(),
    workflows: new Set(),
    workflowAgents: new Set(),
    summaries: new Set(),
  };
}

function collectRawTurnKeys(turn: UsfTurn, out: RawTurnKeySet): void {
  const visitRun = (run: UsfRun, inWorkflow: boolean) => {
    if (run.kind === 'agent') {
      if (inWorkflow) out.workflowAgents.add(run.id);
      else out.subagents.add(run.id);
      visitItems(run.items);
    } else {
      out.workflows.add(run.id);
      for (const agent of run.agents) visitRun(agent, true);
    }
  };
  const visitItems = (items: readonly UsfItem[]) => {
    for (const item of items) {
      if (item.type === 'user' || item.type === 'system') {
        out.messages.add(item.id);
      } else if (item.type === 'assistant') {
        out.messages.add(item.id);
        if (Array.isArray(item.content)) {
          const hasReasoning = item.content.some((p) => p.type === 'reasoning');
          const hasOther = item.content.some((p) => p.type !== 'reasoning');
          if (hasReasoning && hasOther) out.messages.add(`${item.id}:think`);
          for (const part of item.content) {
            if (part.type === 'tool_call') {
              out.toolCalls.add(part.id);
              if (part.result !== undefined) out.toolResults.add(part.id);
              for (const r of part.runs ?? []) visitRun(r, false);
            }
          }
        }
      } else if (item.type === 'summary') {
        out.summaries.add(item.id);
      } else if (item.type === 'tool_result') {
        out.messages.add(`tr:${item.id}`);
        out.messages.add(item.id);
        out.toolResults.add(item.id);
      } else if (item.type === 'run') {
        visitRun(item.run, false);
      }
    }
  };
  visitItems(turn.items);
}

function lastRawCausalItemId(turn: UsfTurn): string | null {
  let last: string | null = null;
  for (const item of turn.items) {
    if (item.type === 'user' || item.type === 'assistant' || item.type === 'system') {
      last = item.id;
    }
  }
  return last;
}

function countAgentToolCalls(items: readonly UsfItem[]): number {
  let count = 0;
  for (const item of items) {
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === 'tool_call') count++;
      }
    }
  }
  return count;
}

interface KeyScoper {
  scopeMsg(rawId: string, withThinkSuffix?: boolean): string;
  scopeTool(rawId: string): string;
  scopeSubagent(rawId: string): string;
  scopeWorkflow(rawId: string): string;
  scopeWorkflowAgent(rawId: string): string;
  scopeSummary(rawId: string): string;
  resolveExistingMsg(rawId: string): string | null;
}

function createIdentityScoper(): KeyScoper {
  return {
    scopeMsg: (id) => id,
    scopeTool: (id) => id,
    scopeSubagent: (id) => id,
    scopeWorkflow: (id) => id,
    scopeWorkflowAgent: (id) => id,
    scopeSummary: (id) => id,
    resolveExistingMsg: () => null,
  };
}

function createDbScoper(st: PreparedStatements, storedSessionId: string, sessionPrefixed: boolean): KeyScoper {
  const prefix = (rawId: string) => `${storedSessionId}:${rawId}`;
  const ownedByOther = (stmt: SqliteStatement, key: string): boolean => {
    const row = stmt.get(key);
    return row !== undefined && String(row.session_id) !== storedSessionId;
  };
  return {
    scopeMsg(rawId: string, withThinkSuffix = false): string {
      if (sessionPrefixed) return prefix(rawId);
      if (ownedByOther(st.msgOwner, rawId)) return prefix(rawId);
      if (withThinkSuffix && ownedByOther(st.msgOwner, `${rawId}:think`)) return prefix(rawId);
      return rawId;
    },
    scopeTool(rawId: string): string {
      if (sessionPrefixed) return prefix(rawId);
      if (ownedByOther(st.tcOwner, rawId) || ownedByOther(st.trOwner, rawId)) return prefix(rawId);
      return rawId;
    },
    scopeSubagent(rawId: string): string {
      if (sessionPrefixed) return prefix(rawId);
      return ownedByOther(st.subOwner, rawId) ? prefix(rawId) : rawId;
    },
    scopeWorkflow(rawId: string): string {
      if (sessionPrefixed) return prefix(rawId);
      return ownedByOther(st.wfOwner, rawId) ? prefix(rawId) : rawId;
    },
    scopeWorkflowAgent(rawId: string): string {
      if (sessionPrefixed) return prefix(rawId);
      return ownedByOther(st.waOwner, rawId) ? prefix(rawId) : rawId;
    },
    scopeSummary(rawId: string): string {
      if (sessionPrefixed) return prefix(rawId);
      return ownedByOther(st.sumOwner, rawId) ? prefix(rawId) : rawId;
    },
    resolveExistingMsg(rawId: string): string | null {
      const row = st.findSessionMsg.get(storedSessionId, prefix(rawId), rawId);
      return row ? String(row.uuid) : null;
    },
  };
}

type ProjectedMessage = MessageRecord & { turn_duration_ms: number | null; attachedThink?: boolean };

interface ProjectedTurnsOutput {
  readonly messages: ProjectedMessage[];
  readonly toolCalls: ToolCallRecord[];
  readonly toolResults: ToolResultRecord[];
  readonly subagents: SubagentRecord[];
  readonly workflows: WorkflowRecord[];
  readonly workflowAgents: WorkflowAgentRecord[];
  readonly summaries: SummaryRecord[];
  readonly tailMsgUuid: string | null;
  readonly tailCwd: string | null;
}

function projectTurns(
  turns: readonly UsfTurn[],
  {
    storedSessionId,
    source,
    textLimit,
    initialPrevMsgUuid,
    initialCwd,
    scoper,
  }: {
    storedSessionId: string;
    source: string;
    textLimit: number;
    initialPrevMsgUuid: string | null;
    initialCwd: string | null;
    scoper: KeyScoper;
  },
): ProjectedTurnsOutput {
  const messages: ProjectedMessage[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const toolResults: ToolResultRecord[] = [];
  const subagents: SubagentRecord[] = [];
  const workflows: WorkflowRecord[] = [];
  const workflowAgents: WorkflowAgentRecord[] = [];
  const summaries: SummaryRecord[] = [];

  const msgUuidByRawId = new Map<string, string>();

function combineUsfState(
  inherited: UsfState | undefined,
  own: UsfState | undefined,
): UsfState | undefined {
  if (inherited === 'hidden' || own === 'hidden') return 'hidden';
  if (inherited === 'inactive' || own === 'inactive') return 'inactive';
  return undefined;
}

  const projectItemList = (
    items: readonly UsfItem[],
    agentId: string | null,
    startPrevUuid: string | null,
    startCwd: string | null,
    inheritedState?: UsfState,
  ): {
    prevUuid: string | null;
    cwd: string | null;
    turnMainMessages: ProjectedMessage[];
  } => {
    let prevUuid = startPrevUuid;
    let currentCwd = startCwd;
    const isSidechain: 0 | 1 = agentId === null ? 0 : 1;
    const turnMainMessages: ProjectedMessage[] = [];

    const resolveParent = (parent: string | null | undefined): string | null => {
      if (parent === null) return null;
      if (parent === undefined) return prevUuid;
      return msgUuidByRawId.get(parent) ?? scoper.resolveExistingMsg(parent) ?? scoper.scopeMsg(parent);
    };

    const emitAgentRun = (
      run: UsfAgentRun,
      parentToolId: string | null,
      workflowRunId: string | null,
      runState: UsfState | undefined,
    ) => {
      if (workflowRunId !== null) {
        const scopedAgentId = scoper.scopeWorkflowAgent(run.id);
        workflowAgents.push({
          kind: 'workflow_agent',
          agent_id: scopedAgentId,
          run_id: workflowRunId,
          session_id: storedSessionId,
          ...(run.name !== undefined ? { agent_type: run.name } : {}),
          ...(run.description !== undefined ? { description: run.description } : {}),
          ...(run.phase !== undefined ? { phase: run.phase } : {}),
          ...(run.label !== undefined ? { label: run.label } : {}),
          ...(run.model !== undefined ? { model: run.model } : {}),
          ...(run.status !== undefined ? { state: run.status } : {}),
          ...(run.duration_ms !== undefined ? { duration_ms: run.duration_ms } : {}),
          ...(run.tokens !== undefined ? { tokens: run.tokens } : {}),
          tool_calls: run.tool_calls ?? countAgentToolCalls(run.items),
        });
        projectItemList(run.items, scopedAgentId, null, currentCwd, runState);
      } else {
        const scopedAgentId = scoper.scopeSubagent(run.id);
        subagents.push({
          kind: 'subagent',
          agent_id: scopedAgentId,
          session_id: storedSessionId,
          parent_tool_use_id: parentToolId,
          ...(agentId !== null ? { parent_agent_id: agentId } : {}),
          agent_type: run.name ?? null,
          description: run.description ?? null,
          duration_ms: run.duration_ms ?? null,
          total_tokens: run.tokens ?? null,
        });
        projectItemList(run.items, scopedAgentId, null, currentCwd, runState);
      }
    };

    const emitWorkflowRun = (
      wf: UsfWorkflowRun,
      parentToolId: string | null,
      fallbackAt: string | null,
      runState: UsfState | undefined,
    ) => {
      const scopedRunId = scoper.scopeWorkflow(wf.id);
      const resultJson = wf.result === undefined
        ? null
        : wf.result === null
          ? 'null'
          : truncJson(wf.result, textLimit);
      workflows.push({
        kind: 'workflow',
        run_id: scopedRunId,
        session_id: storedSessionId,
        parent_tool_use_id: parentToolId,
        task_id: wf.task_id ?? null,
        script: wf.script !== undefined ? sliceText(wf.script, textLimit) : null,
        result_json: resultJson,
        timestamp: normalizeAt(wf.at) ?? fallbackAt,
        agent_count: wf.agents.length,
        duration_ms: wf.duration_ms ?? null,
        total_tokens: wf.tokens ?? null,
        status: wf.status ?? null,
        workflow_name: wf.name ?? null,
      });
      for (const agent of wf.agents) {
        emitAgentRun(agent, null, scopedRunId, runState);
      }
    };

    for (const item of items) {
      const timestamp = normalizeAt(item.at);
      const effectiveState = combineUsfState(inheritedState, item.state);
      const visibility = visibilityFromState(effectiveState);

      if (item.type === 'user') {
        if (item.cwd) currentCwd = item.cwd;
        const uuid = scoper.scopeMsg(item.id);
        const parentUuid = resolveParent(item.parent);
        const { text, contentType } = projectContentText(item.content, textLimit, false);
        const msg: ProjectedMessage = {
          kind: 'message',
          uuid,
          session_id: storedSessionId,
          type: 'user',
          parent_uuid: parentUuid,
          timestamp,
          role: 'user',
          text,
          content_type: contentType,
          is_meta: 0,
          visibility,
          model: null,
          is_sidechain: isSidechain,
          agent_id: agentId,
          input_tokens: null,
          output_tokens: null,
          cwd: currentCwd,
          skill: null,
          turn_duration_ms: null,
          source,
          harness_kind: null,
        };
        messages.push(msg);
        if (agentId === null) turnMainMessages.push(msg);
        msgUuidByRawId.set(item.id, uuid);
        prevUuid = uuid;
      } else if (item.type === 'assistant') {
        if (item.cwd) currentCwd = item.cwd;
        const parentUuid = resolveParent(item.parent);
        const inputTokens = inputTokensOf(item.usage);
        const cachedTokens = cachedTokensOf(item.usage);
        const outputTokens = outputTokensOf(item.usage);
        const reasoningTokens = reasoningTokensOf(item.usage);

        if (typeof item.content === 'string') {
          const uuid = scoper.scopeMsg(item.id);
          const msg: ProjectedMessage = {
            kind: 'message',
            uuid,
            session_id: storedSessionId,
            type: 'assistant',
            parent_uuid: parentUuid,
            timestamp,
            role: 'assistant',
            text: sliceText(item.content, textLimit),
            content_type: 'text',
            is_meta: 0,
            visibility,
            model: item.model ?? null,
            is_sidechain: isSidechain,
            agent_id: agentId,
            input_tokens: inputTokens,
            ...(cachedTokens !== null ? { cached_tokens: cachedTokens } : {}),
            output_tokens: outputTokens,
            ...(reasoningTokens !== null ? { reasoning_tokens: reasoningTokens } : {}),
            cwd: currentCwd,
            skill: item.skill ?? null,
            turn_duration_ms: null,
            source,
            harness_kind: null,
          };
          messages.push(msg);
          if (agentId === null) turnMainMessages.push(msg);
          msgUuidByRawId.set(item.id, uuid);
          prevUuid = uuid;
        } else {
          const textParts: string[] = [];
          const reasoningParts: string[] = [];
          const calls = [];
          for (const part of item.content) {
            if (part.type === 'text') textParts.push(part.text);
            else if (part.type === 'reasoning') reasoningParts.push(part.text);
            else if (part.type === 'tool_call') calls.push(part);
          }
          const pureReasoning = reasoningParts.length > 0 && textParts.length === 0 && calls.length === 0;
          const needsThinkRow = reasoningParts.length > 0 && !pureReasoning;
          const primaryUuid = scoper.scopeMsg(item.id, needsThinkRow);

          const primaryText = pureReasoning
            ? sliceText(reasoningParts.join('\n\n'), textLimit)
            : textParts.length > 0
              ? sliceText(textParts.join('\n'), textLimit)
              : null;
          const primaryContentType = pureReasoning
            ? 'thinking'
            : textParts.length > 0
              ? 'text'
              : 'tool_use';

          const primaryMsg: ProjectedMessage = {
            kind: 'message',
            uuid: primaryUuid,
            session_id: storedSessionId,
            type: 'assistant',
            parent_uuid: parentUuid,
            timestamp,
            role: 'assistant',
            text: primaryText,
            content_type: primaryContentType,
            is_meta: 0,
            visibility,
            model: item.model ?? null,
            is_sidechain: isSidechain,
            agent_id: agentId,
            input_tokens: inputTokens,
            ...(cachedTokens !== null ? { cached_tokens: cachedTokens } : {}),
            output_tokens: outputTokens,
            ...(reasoningTokens !== null ? { reasoning_tokens: reasoningTokens } : {}),
            cwd: currentCwd,
            skill: item.skill ?? null,
            turn_duration_ms: null,
            source,
            harness_kind: null,
          };
          messages.push(primaryMsg);
          if (agentId === null) turnMainMessages.push(primaryMsg);

          if (needsThinkRow) {
            messages.push({
              kind: 'message',
              uuid: `${primaryUuid}:think`,
              session_id: storedSessionId,
              type: 'assistant',
              parent_uuid: primaryUuid,
              timestamp,
              role: 'assistant',
              text: sliceText(reasoningParts.join('\n\n'), textLimit),
              content_type: 'thinking',
              is_meta: 0,
              visibility,
              model: item.model ?? null,
              is_sidechain: isSidechain,
              agent_id: agentId,
              input_tokens: null,
              output_tokens: null,
              cwd: currentCwd,
              skill: null,
              turn_duration_ms: null,
              source,
              harness_kind: null,
              attachedThink: true,
            });
          }

          for (const part of calls) {
            const tcId = scoper.scopeTool(part.id);
            const inputJson = part.raw === true
              ? sliceText(String(part.input), textLimit)
              : part.input === null
                ? 'null'
                : truncJson(part.input, textLimit) ?? '{}';
            toolCalls.push({
              kind: 'tool_call',
              id: tcId,
              message_uuid: primaryUuid,
              session_id: storedSessionId,
              name: part.name,
              presentation: part.skill === true ? 'skill' : 'default',
              input_json: inputJson,
              file_path: part.file ?? null,
            });
            if (part.result !== undefined) {
              toolResults.push({
                kind: 'tool_result',
                tool_use_id: tcId,
                message_uuid: primaryUuid,
                session_id: storedSessionId,
                timestamp: part.result.at ?? null,
                content: flattenContentString(part.result.content, textLimit),
                file_path: part.file ?? null,
                is_error: part.result.error === true ? 1 : 0,
              });
            }
            for (const run of part.runs ?? []) {
              if (run.kind === 'agent') emitAgentRun(run, tcId, null, effectiveState);
              else emitWorkflowRun(run, tcId, timestamp, effectiveState);
            }
          }

          msgUuidByRawId.set(item.id, primaryUuid);
          prevUuid = primaryUuid;
        }
      } else if (item.type === 'system') {
        if (item.cwd) currentCwd = item.cwd;
        const uuid = scoper.scopeMsg(item.id);
        const parentUuid = resolveParent(item.parent);
        const isSkillInstructions = item.kind === 'context' && item.skill !== undefined;
        const { text, contentType } = projectContentText(item.content, textLimit, isSkillInstructions);
        const role = item.kind === 'error'
          ? 'assistant'
          : item.kind === 'event'
            ? 'system'
            : 'user';
        const harnessKind = (
          item.kind === 'context'
            ? isSkillInstructions
              ? 'skill'
              : 'reminder'
            : item.kind === 'event'
              ? 'notification'
              : item.kind
        ) as HarnessKind;
        const msg: ProjectedMessage = {
          kind: 'message',
          uuid,
          session_id: storedSessionId,
          type: role,
          parent_uuid: parentUuid,
          timestamp,
          role,
          text,
          content_type: contentType,
          is_meta: item.meta === true ? 1 : 0,
          visibility,
          model: item.model ?? null,
          is_sidechain: isSidechain,
          agent_id: agentId,
          input_tokens: inputTokensOf(item.usage),
          ...(cachedTokensOf(item.usage) !== null ? { cached_tokens: cachedTokensOf(item.usage) } : {}),
          output_tokens: outputTokensOf(item.usage),
          ...(reasoningTokensOf(item.usage) !== null ? { reasoning_tokens: reasoningTokensOf(item.usage) } : {}),
          cwd: currentCwd,
          skill: item.skill && item.skill.length > 0 ? item.skill : null,
          turn_duration_ms: null,
          source,
          harness_kind: harnessKind,
        };
        messages.push(msg);
        if (agentId === null) turnMainMessages.push(msg);
        msgUuidByRawId.set(item.id, uuid);
        prevUuid = uuid;
      } else if (item.type === 'summary') {
        summaries.push({
          kind: 'summary',
          id: scoper.scopeSummary(item.id),
          session_id: storedSessionId,
          ...(agentId !== null ? { agent_id: agentId } : {}),
          timestamp,
          source: item.kind,
          content: flattenContentString(item.content, textLimit),
          visibility,
          input_tokens: inputTokensOf(item.usage),
          ...(cachedTokensOf(item.usage) !== null ? { cached_tokens: cachedTokensOf(item.usage) } : {}),
          output_tokens: outputTokensOf(item.usage),
          ...(reasoningTokensOf(item.usage) !== null ? { reasoning_tokens: reasoningTokensOf(item.usage) } : {}),
        });
      } else if (item.type === 'tool_result') {
        const tcId = scoper.scopeTool(item.id);
        const carrierUuid = scoper.scopeMsg(`tr:${item.id}`);
        const contentStr = flattenContentString(item.content, textLimit);
        messages.push({
          kind: 'message',
          uuid: carrierUuid,
          session_id: storedSessionId,
          type: 'user',
          parent_uuid: prevUuid,
          timestamp,
          role: 'user',
          text: contentStr || null,
          content_type: 'tool_result',
          is_meta: 1,
          visibility,
          model: null,
          is_sidechain: isSidechain,
          agent_id: agentId,
          input_tokens: null,
          output_tokens: null,
          cwd: currentCwd,
          skill: null,
          turn_duration_ms: null,
          source,
          harness_kind: 'result',
        });
        toolResults.push({
          kind: 'tool_result',
          tool_use_id: tcId,
          message_uuid: carrierUuid,
          session_id: storedSessionId,
          content: contentStr,
          file_path: item.file ?? null,
          is_error: item.error === true ? 1 : 0,
        });
      } else if (item.type === 'run') {
        if (item.run.kind === 'agent') emitAgentRun(item.run, null, null, effectiveState);
        else emitWorkflowRun(item.run, null, timestamp, effectiveState);
      }
    }

    return { prevUuid, cwd: currentCwd, turnMainMessages };
  };

  let runningPrevUuid = initialPrevMsgUuid;
  let runningCwd = initialCwd;

  for (const turn of turns) {
    const res = projectItemList(turn.items, null, runningPrevUuid, runningCwd);
    runningPrevUuid = res.prevUuid;
    runningCwd = res.cwd;
    if (typeof turn.duration_ms === 'number') {
      const target =
        [...res.turnMainMessages]
          .reverse()
          .find((m) => m.role === 'assistant' && m.visibility === 'visible' && !m.attachedThink)
        ?? res.turnMainMessages.at(-1);
      if (target) target.turn_duration_ms = turn.duration_ms;
    }
  }

  return {
    messages,
    toolCalls,
    toolResults,
    subagents,
    workflows,
    workflowAgents,
    summaries,
    tailMsgUuid: runningPrevUuid,
    tailCwd: runningCwd,
  };
}

function assertAllowedKeys(
  where: string,
  obj: Record<string, unknown>,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`Invalid USF ${where}: unknown field "${key}"`);
    }
  }
}

function assertOptionalStringFields(
  where: string,
  obj: Record<string, unknown>,
  fields: readonly string[],
): void {
  for (const f of fields) {
    if (Object.hasOwn(obj, f) && obj[f] !== undefined && typeof obj[f] !== 'string') {
      throw new Error(`Invalid USF ${where}: "${f}" must be text`);
    }
  }
}

function assertLeadingActiveUserTurn(sessionId: string, index: number, turn: UsfTurn): void {
  if (index <= 0) return;
  const first = Array.isArray(turn.items) ? turn.items[0] : undefined;
  if (!first || first.type !== 'user' || first.state !== undefined) {
    throw new Error(
      `Invalid USF session "${sessionId}": turns[${index}]: a turn after the first does not start with an active user submission`,
    );
  }
}

function validateEnvelopeAndTurns(envelope: UsfEnvelope): void {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('persistUsf() requires a UsfEnvelope object');
  }
  assertAllowedKeys('envelope', envelope as unknown as Record<string, unknown>, [
    'origin',
    'workspace',
    'session',
  ]);
  if (envelope.origin !== undefined) {
    if (!envelope.origin || typeof envelope.origin !== 'object' || Array.isArray(envelope.origin)) {
      throw new Error('Invalid USF envelope.origin: must be an object');
    }
    const originObj = envelope.origin as unknown as Record<string, unknown>;
    assertAllowedKeys('envelope.origin', originObj, ['machine_id', 'machine_name', 'source_ref', 'parent']);
    if (typeof originObj.machine_id !== 'string' || originObj.machine_id.length === 0) {
      throw new Error('Invalid USF envelope.origin: "machine_id" must be non-empty text');
    }
    assertOptionalStringFields('envelope.origin', originObj, ['machine_name', 'source_ref']);
    if (Object.hasOwn(originObj, 'parent') && originObj.parent !== undefined) {
      validateUsfOriginParent(originObj.parent, 'envelope.origin.parent');
    }
  }
  if (envelope.workspace !== undefined) {
    if (!envelope.workspace || typeof envelope.workspace !== 'object' || Array.isArray(envelope.workspace)) {
      throw new Error('Invalid USF envelope.workspace: must be an object');
    }
    const wsObj = envelope.workspace as unknown as Record<string, unknown>;
    assertAllowedKeys('envelope.workspace', wsObj, ['project', 'repo', 'cwd', 'branch']);
    assertOptionalStringFields('envelope.workspace', wsObj, ['project', 'repo', 'cwd', 'branch']);
  }

  const session = envelope.session;
  if (!session || typeof session !== 'object' || Array.isArray(session)) {
    throw new TypeError('persistUsf() envelope is missing "session"');
  }
  assertAllowedKeys('session', session as unknown as Record<string, unknown>, [
    'usf',
    'id',
    'harness',
    'title',
    'started_by',
    'turns',
  ]);
  if (session.usf !== USF_VERSION) {
    throw new Error(`Unsupported USF version ${JSON.stringify(session.usf)} (expected ${USF_VERSION})`);
  }
  if (typeof session.id !== 'string' || session.id.length === 0) {
    throw new Error('USF session "id" must be non-empty text');
  }
  if (!session.harness || typeof session.harness.name !== 'string' || session.harness.name.length === 0) {
    throw new Error('USF session "harness.name" must be non-empty text');
  }
  if (!Array.isArray(session.turns)) {
    throw new Error('USF session "turns" must be a list');
  }

  const fullTurns: UsfTurn[] = [];
  for (let i = 0; i < session.turns.length; i++) {
    const entry = session.turns[i];
    if (isTurnRef(entry)) {
      const keys = Object.keys(entry);
      if (keys.length !== 1 || typeof entry.ref !== 'string' || entry.ref.length === 0) {
        throw new Error(`Invalid USF turn ref at turns[${i}]`);
      }
      continue;
    }
    const turn = entry as UsfTurn;
    fullTurns.push(turn);
    assertLeadingActiveUserTurn(session.id, i, turn);
  }

  const syntheticSession: UsfSession = {
    usf: session.usf,
    id: session.id,
    harness: session.harness,
    ...(session.title !== undefined ? { title: session.title } : {}),
    ...(session.started_by !== undefined ? { started_by: session.started_by } : {}),
    turns: fullTurns,
  };
  const problems = validateUsf(syntheticSession, { profile: 'local', verifyTurnIds: true });
  if (problems.length > 0) {
    throw new Error(`Invalid USF session "${session.id}": ${problems[0]}`);
  }
}

export function projectUsfRecords(
  envelope: UsfEnvelope,
  options: ProjectUsfOptions = {},
): TranscriptRecord[] {
  validateEnvelopeAndTurns(envelope);
  const textLimit = options.textLimit ?? TEXT_LIMIT;
  const storedSessionId = options.sessionId ?? envelope.session.id;
  const fullTurns: UsfTurn[] = envelope.session.turns.map((entry, idx) => {
    if (isTurnRef(entry)) {
      throw new Error(`projectUsfRecords() requires resolved full UsfTurns, got ref at turns[${idx}]`);
    }
    return entry;
  });

  const source = envelope.session.harness.name;
  const projected = projectTurns(fullTurns, {
    storedSessionId,
    source,
    textLimit,
    initialPrevMsgUuid: null,
    initialCwd: envelope.workspace?.cwd ?? null,
    scoper: createIdentityScoper(),
  });

  let startedAt: string | null = null;
  let endedAt: string | null = null;
  for (const m of projected.messages) {
    startedAt = minStr(startedAt, m.timestamp);
    endedAt = maxStr(endedAt, m.timestamp);
  }
  for (const s of projected.summaries) {
    startedAt = minStr(startedAt, s.timestamp);
    endedAt = maxStr(endedAt, s.timestamp);
  }
  for (const w of projected.workflows) {
    startedAt = minStr(startedAt, w.timestamp);
    endedAt = maxStr(endedAt, w.timestamp);
  }

  const messageCount = projected.messages.filter(
    (m) => m.agent_id === null && m.visibility === 'visible' && m.is_meta === 0 && !m.attachedThink,
  ).length;

  const sessionRecord: SessionRecord = {
    kind: 'session',
    id: storedSessionId,
    title: envelope.session.title ?? null,
    project: envelope.workspace?.project ?? null,
    started_at: startedAt,
    ended_at: endedAt,
    git_branch: envelope.workspace?.branch ?? null,
    version: envelope.session.harness.version ?? null,
    message_count: messageCount,
    countMode: 'total',
    jsonl_path: envelope.origin?.source_ref ?? `usf://${envelope.origin?.machine_id || 'local'}/${storedSessionId}`,
    source,
    ...(envelope.session.started_by ? { started_by: envelope.session.started_by } : {}),
  };

  const out: TranscriptRecord[] = [sessionRecord];
  for (const msg of projected.messages) {
    const { turn_duration_ms, attachedThink: _attached, ...msgRecord } = msg;
    out.push(msgRecord);
    if (turn_duration_ms !== null) {
      out.push({ kind: 'message-turn-duration', uuid: msg.uuid, turn_duration_ms });
    }
  }
  out.push(
    ...projected.toolCalls,
    ...projected.toolResults,
    ...projected.subagents,
    ...projected.workflows,
    ...projected.workflowAgents,
    ...projected.summaries,
  );
  return out;
}

interface OpeningCausalFingerprint {
  readonly id: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly timestamp: string | null;
  readonly textPrefix: string | null;
}

function firstOpeningCausalFingerprint(turns: readonly UsfTurnInput[]): OpeningCausalFingerprint | null {
  for (const entry of turns) {
    if (isTurnRef(entry)) continue;
    for (const item of entry.items) {
      if (item.type === 'user') {
        const { text } = projectContentText(item.content, 200, false);
        return { id: item.id, role: 'user', timestamp: normalizeAt(item.at), textPrefix: text };
      }
      if (item.type === 'assistant') {
        let textPrefix: string | null = null;
        if (typeof item.content === 'string') {
          textPrefix = sliceText(item.content, 200);
        } else {
          const texts = item.content.filter((p) => p.type === 'text').map((p) => p.text);
          const thinks = item.content.filter((p) => p.type === 'reasoning').map((p) => p.text);
          const calls = item.content.filter((p) => p.type === 'tool_call');
          if (thinks.length > 0 && texts.length === 0 && calls.length === 0) {
            textPrefix = sliceText(thinks.join('\n\n'), 200);
          } else if (texts.length > 0) {
            textPrefix = sliceText(texts.join('\n'), 200);
          }
        }
        return { id: item.id, role: 'assistant', timestamp: normalizeAt(item.at), textPrefix };
      }
      if (item.type === 'system') {
        const isSkill = item.kind === 'context' && item.skill !== undefined;
        const { text } = projectContentText(item.content, 200, isSkill);
        const role = item.kind === 'error' ? 'assistant' : item.kind === 'event' ? 'system' : 'user';
        return { id: item.id, role, timestamp: normalizeAt(item.at), textPrefix: text };
      }
    }
  }
  return null;
}

function resolveCollisionScopedSessionId(
  st: PreparedStatements,
  envelope: UsfEnvelope,
  options: PersistUsfOptions = {},
): {
  storedSessionId: string;
  sessionPrefixed: boolean;
  takingOverLocalSession: boolean;
  prevSession: SqliteRow | undefined;
  prevUsf: SqliteRow | undefined;
} {
  const rawId = envelope.session.id;
  const source = envelope.session.harness.name;
  const localMachineId = options.localMachine?.machineId ?? null;
  const machineId = envelope.origin?.machine_id ?? null;

  if (options.scopeSessionId === 'remote-machine') {
    if (!machineId || machineId.trim().length === 0) {
      throw new Error('persistUsf scopeSessionId="remote-machine" requires envelope.origin.machine_id');
    }
    const prefix = `${machineId}@`;
    const scopedId = rawId.startsWith(prefix) && rawId.length > prefix.length
      ? rawId
      : `${prefix}${rawId}`;
    return {
      storedSessionId: scopedId,
      sessionPrefixed: true,
      takingOverLocalSession: false,
      prevSession: st.getSession.get(scopedId),
      prevUsf: st.getUsfSession.get(scopedId),
    };
  }

  const sourceRef = envelope.origin?.source_ref ?? null;
  const firstEntry = envelope.session.turns[0];
  const incomingFirstTurnId = firstEntry === undefined
    ? null
    : isTurnRef(firstEntry)
      ? firstEntry.ref
      : firstEntry.id;
  const incomingOpening = firstOpeningCausalFingerprint(envelope.session.turns);

  const baseCandidates = machineId && machineId.length > 0
    ? [rawId, `${machineId}:${rawId}`, `${machineId}:${source}:${rawId}`]
    : [rawId, `${source}:${rawId}`];
  const seenCandidates = new Set<string>();
  const candidates: string[] = [];
  for (const c of baseCandidates) {
    if (!seenCandidates.has(c)) {
      seenCandidates.add(c);
      candidates.push(c);
    }
  }

  const tryCandidate = (candidate: string) => {
    const prev = st.getSession.get(candidate);
    const prevUsf = st.getUsfSession.get(candidate);
    const sessionPrefixed = candidate !== rawId;

    if (prev === undefined) {
      return {
        storedSessionId: candidate,
        sessionPrefixed,
        takingOverLocalSession: false,
        prevSession: undefined,
        prevUsf,
      };
    }

    const prevSource = typeof prev.source === 'string' && prev.source.length > 0 ? prev.source : 'claude';
    const prevJsonlPath = typeof prev.jsonl_path === 'string' ? prev.jsonl_path : '';
    const matchingSourceRef =
      sourceRef !== null && sourceRef.length > 0 && prevJsonlPath.length > 0 && prevJsonlPath === sourceRef;

    if (prevUsf !== undefined) {
      let prevFirstTurnId: string | null = null;
      try {
        const parsed = JSON.parse(String(prevUsf.turn_ids_json));
        if (Array.isArray(parsed) && typeof parsed[0] === 'string') prevFirstTurnId = parsed[0];
      } catch {
        prevFirstTurnId = null;
      }
      const prevMachine = typeof prev.machine_id === 'string' && prev.machine_id.length > 0
        ? prev.machine_id
        : null;
      const isSameLocalMachine =
        localMachineId !== null
        && (machineId === null || machineId === localMachineId)
        && (prevMachine === null || prevMachine === localMachineId);
      const sameLogicalSession =
        prevSource === source
        && (
          isSameLocalMachine
          || (prevMachine !== null && machineId !== null && prevMachine === machineId)
          || (prevFirstTurnId !== null && prevFirstTurnId === incomingFirstTurnId)
          || (prevMachine === null && machineId === null)
          || (matchingSourceRef && (prevMachine === null || machineId === null))
        );
      if (sameLogicalSession) {
        return {
          storedSessionId: candidate,
          sessionPrefixed,
          takingOverLocalSession: false,
          prevSession: prev,
          prevUsf,
        };
      }
      return null;
    }

    let matchingFirstMessage = false;
    if (incomingOpening !== null) {
      const existingOpening = st.findSessionMsg.get(
        candidate,
        `${candidate}:${incomingOpening.id}`,
        incomingOpening.id,
      );
      if (existingOpening !== undefined) {
        const existingParent = typeof existingOpening.parent_uuid === 'string' && existingOpening.parent_uuid.length > 0
          ? existingOpening.parent_uuid
          : null;
        const existingRole = typeof existingOpening.role === 'string' ? existingOpening.role : null;
        const existingTs = typeof existingOpening.timestamp === 'string' && existingOpening.timestamp.length > 0
          ? existingOpening.timestamp
          : null;
        const existingText = typeof existingOpening.text_prefix === 'string' ? existingOpening.text_prefix : null;
        const tsMatches = existingTs === incomingOpening.timestamp;
        const textMatches = existingText === incomingOpening.textPrefix;
        matchingFirstMessage =
          existingParent === null
          && existingRole === incomingOpening.role
          && tsMatches
          && textMatches;
      }
    }
    const sameLocalTranscript =
      prevSource === source
      && (machineId === null || matchingSourceRef || matchingFirstMessage);
    if (sameLocalTranscript) {
      return {
        storedSessionId: candidate,
        sessionPrefixed,
        takingOverLocalSession: true,
        prevSession: prev,
        prevUsf: undefined,
      };
    }
    return null;
  };

  for (const candidate of candidates) {
    const matched = tryCandidate(candidate);
    if (matched !== null) return matched;
  }

  let suffix = 2;
  const fallbackBase = machineId && machineId.length > 0 ? `${machineId}:${source}` : source;
  for (;;) {
    const matched = tryCandidate(`${fallbackBase}#${suffix}:${rawId}`);
    if (matched !== null) return matched;
    suffix++;
  }
}

function writeProjectedRows(st: PreparedStatements, projected: ProjectedTurnsOutput): void {
  for (const r of projected.messages) {
    st.upsertMsg.run(
      r.uuid,
      r.session_id,
      r.type,
      r.parent_uuid,
      r.timestamp,
      r.role,
      r.text,
      r.content_type,
      r.is_meta,
      r.visibility,
      r.model,
      r.is_sidechain,
      r.agent_id,
      r.input_tokens,
      r.output_tokens,
      r.cwd,
      r.skill,
      r.turn_duration_ms,
      r.source,
      r.harness_kind ?? null,
    );
  }
  for (const tc of projected.toolCalls) {
    st.upsertTc.run(tc.id, tc.message_uuid, tc.session_id, tc.name, tc.presentation, tc.input_json, tc.file_path);
    const tcPrefix = `${tc.session_id}:`;
    if (tc.id.startsWith(tcPrefix)) {
      st.healChildSubToolLink.run(tc.id, tc.session_id, tc.id.slice(tcPrefix.length));
    }
  }
  for (const tr of projected.toolResults) {
    st.upsertTr.run(tr.tool_use_id, tr.message_uuid, tr.session_id, tr.content, tr.file_path, tr.is_error);
  }
  for (const sub of projected.subagents) {
    st.upsertSub.run(
      sub.agent_id,
      sub.session_id,
      sub.parent_tool_use_id ?? null,
      sub.agent_type ?? null,
      sub.description ?? null,
      sub.duration_ms ?? null,
      sub.total_tokens ?? null,
    );
  }
  for (const wf of projected.workflows) {
    st.upsertWf.run(
      wf.run_id,
      wf.session_id,
      wf.parent_tool_use_id ?? null,
      wf.task_id,
      wf.script,
      wf.result_json,
      wf.timestamp,
      wf.agent_count,
      wf.duration_ms,
      wf.total_tokens,
      wf.status,
      wf.workflow_name,
    );
  }
  for (const wa of projected.workflowAgents) {
    st.upsertWa.run(
      wa.agent_id,
      wa.run_id,
      wa.session_id,
      wa.agent_type ?? null,
      wa.description ?? null,
      wa.phase ?? null,
      wa.label ?? null,
      wa.model ?? null,
      wa.state ?? null,
      wa.duration_ms ?? null,
      wa.tokens ?? null,
      wa.tool_calls ?? null,
    );
  }
  for (const sum of projected.summaries) {
    st.upsertSum.run(
      sum.id,
      sum.session_id,
      sum.timestamp,
      sum.source,
      sum.content,
      sum.visibility ?? 'visible',
      sum.input_tokens ?? null,
      sum.output_tokens ?? null,
    );
  }
}

function resolveParentToolCallId(
  st: PreparedStatements,
  resolvedParentId: string,
  rawTc: string,
): string {
  const prefixedTc = `${resolvedParentId}:${rawTc}`;
  const directOwner = st.tcOwner.get(rawTc);
  if (directOwner && String(directOwner.session_id) === resolvedParentId) return rawTc;
  const prefixedOwner = st.tcOwner.get(prefixedTc);
  if (prefixedOwner && String(prefixedOwner.session_id) === resolvedParentId) return prefixedTc;
  return rawTc;
}

function parentDeclaresChildAgent(
  db: SqliteDb,
  st: PreparedStatements,
  parentId: string,
  storedChildId: string,
  rawChildId: string,
  blobsDir?: string,
): boolean {
  if (!st.getSession.get(parentId)) return false;
  const parentUsf = st.getUsfSession.get(parentId);
  if (!parentUsf || Number(parentUsf.turns_stored) !== 1) return true;
  const matchesRun = (run: UsfRun): boolean => {
    if (
      run.kind === 'agent'
      && (run.id === storedChildId || run.id === rawChildId || `${parentId}:${run.id}` === storedChildId)
    ) {
      return true;
    }
    return matchesChildRun(
      run.kind === 'agent' ? run.items : run.agents.flatMap((a) => a.items),
    );
  };
  const matchesChildRun = (items: readonly UsfItem[]): boolean => {
    for (const item of items) {
      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call' && Array.isArray(part.runs) && part.runs.some(matchesRun)) {
            return true;
          }
        }
      } else if (item.type === 'run' && matchesRun(item.run)) {
        return true;
      }
    }
    return false;
  };
  try {
    const turnIds = JSON.parse(String(parentUsf.turn_ids_json)) as string[];
    if (!Array.isArray(turnIds)) return true;
    for (const turnId of turnIds) {
      const turnRow = st.getUsfTurn.get(parentId, String(turnId));
      if (!turnRow) return true;
      const decoded = decodeStoredUsfTurnRow(
        db,
        String(turnRow.codec),
        turnRow.payload as Uint8Array,
        blobsDir,
      );
      if (matchesChildRun(decoded.items)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function persistUsf(
  db: SqliteDb,
  envelope: UsfEnvelope,
  options: PersistUsfOptions = {},
): PersistUsfResult {
  validateEnvelopeAndTurns(envelope);
  const textLimit = options.textLimit ?? TEXT_LIMIT;
  const codec: UsfCompressionCodec = options.codec ?? 'deflate';
  const storeTurns = options.storeTurns !== false;
  const st = getStatements(db);

  return runInWriteTx(db, `persistUsf:${envelope.session.id}`, () => {
    const {
      storedSessionId,
      sessionPrefixed,
      takingOverLocalSession,
      prevSession,
      prevUsf,
    } = resolveCollisionScopedSessionId(st, envelope, options);

    const prevTurnIds: string[] = prevUsf
      ? (JSON.parse(String(prevUsf.turn_ids_json)) as string[])
      : [];
    const prevTurnsStored = prevUsf ? Number(prevUsf.turns_stored) === 1 : storeTurns;

    const nextTurnIds = envelope.session.turns.map((entry) =>
      isTurnRef(entry) ? entry.ref : entry.id,
    );

    let commonPrefixLen = 0;
    const minLen = Math.min(prevTurnIds.length, nextTurnIds.length);
    while (commonPrefixLen < minLen && prevTurnIds[commonPrefixLen] === nextTurnIds[commonPrefixLen]) {
      commonPrefixLen++;
    }

    const isFastAppend =
      !takingOverLocalSession
      && commonPrefixLen === prevTurnIds.length
      && !(storeTurns && !prevTurnsStored && prevTurnIds.length > 0);
    const effectivePrefix = storeTurns && !prevTurnsStored ? 0 : commonPrefixLen;
    const replaceStartIdx = !prevTurnsStored && effectivePrefix < prevTurnIds.length ? 0 : effectivePrefix;
    const requiredDecodeStart = isFastAppend ? commonPrefixLen : replaceStartIdx;

    // Verify all { ref } entries before performing any mutation.
    const missingRefs: string[] = [];
    const seenMissing = new Set<string>();
    for (let i = 0; i < envelope.session.turns.length; i++) {
      const entry = envelope.session.turns[i];
      if (!isTurnRef(entry)) continue;
      const needsStoredBlob = storeTurns || i >= requiredDecodeStart;
      if (needsStoredBlob && !st.hasUsfTurn.get(storedSessionId, entry.ref) && !seenMissing.has(entry.ref)) {
        seenMissing.add(entry.ref);
        missingRefs.push(entry.ref);
      }
    }
    if (missingRefs.length > 0) {
      return {
        ok: false,
        reason: 'missing_turn_refs',
        sessionId: storedSessionId,
        missingTurnRefs: missingRefs,
      };
    }

    // Verify turn-boundary leading active user invariant on any { ref } placed at i > 0.
    // Any turn previously stored at an index > 0 in `prevTurnIds` already satisfied this invariant.
    const prevNonZeroTurnIds = new Set(prevTurnIds.slice(1));
    for (let i = 1; i < envelope.session.turns.length; i++) {
      const entry = envelope.session.turns[i];
      if (!isTurnRef(entry)) continue;
      if (prevNonZeroTurnIds.has(entry.ref)) continue;
      const row = st.getUsfTurn.get(storedSessionId, entry.ref);
      if (row) {
        const decoded = decodeStoredUsfTurnRow(
          db,
          String(row.codec),
          row.payload as Uint8Array,
          options.blobsDir,
        );
        assertLeadingActiveUserTurn(envelope.session.id, i, decoded);
      }
    }

    if (takingOverLocalSession) {
      st.clearTr.run(storedSessionId);
      st.clearTc.run(storedSessionId);
      st.clearMsg.run(storedSessionId, storedSessionId);
      st.clearSub.run(storedSessionId);
      st.clearWa.run(storedSessionId);
      st.clearWf.run(storedSessionId);
      st.clearSum.run(storedSessionId);
    }

    const scoper = createDbScoper(st, storedSessionId, sessionPrefixed);
    const source = envelope.session.harness.name;
    const envelopeMachineId =
      typeof envelope.origin?.machine_id === 'string' && envelope.origin.machine_id.length > 0
        ? envelope.origin.machine_id
        : null;
    if (prevSession === undefined) {
      const mismatched = st.listMismatchedPendingSubs.all(
        storedSessionId,
        envelopeMachineId ?? '',
        source,
      );
      for (const row of mismatched) {
        const agentId = String(row.agent_id);
        const childMid = typeof row.machine_id === 'string' ? row.machine_id : '';
        const childSrc = typeof row.source === 'string' && row.source ? row.source : 'claude';
        const rawP =
          childMid && isValidMachineId(childMid) && storedSessionId.startsWith(`${childMid}@`)
            ? storedSessionId.slice(childMid.length + 1)
            : storedSessionId;
        if (!rawP) continue;
        const rec: PendingOriginParentRecord = {
          machineId: childMid,
          source: childSrc,
          parentSessionId: rawP,
          toolCallId: typeof row.parent_tool_use_id === 'string' && row.parent_tool_use_id ? row.parent_tool_use_id : null,
          agentType: typeof row.agent_type === 'string' ? row.agent_type : null,
          description: typeof row.description === 'string' ? row.description : null,
          durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : null,
          totalTokens: typeof row.total_tokens === 'number' ? row.total_tokens : null,
        };
        st.upsertPendingOriginState.run(
          `${PENDING_ORIGIN_PARENT_KEY_PREFIX}${agentId}`,
          JSON.stringify(rec),
        );
        st.delSub.run(storedSessionId, agentId);
      }
    }
    if (
      envelopeMachineId !== null
      && storedSessionId === envelope.session.id
      && envelopeMachineId !== options.localMachine?.machineId
    ) {
      const pendingRemoteParentId = `${envelopeMachineId}@${envelope.session.id}`;
      if (pendingRemoteParentId !== storedSessionId) {
        st.healPendingRemoteParentSub.run(
          storedSessionId,
          pendingRemoteParentId,
          source,
          envelopeMachineId,
        );
      }
    }
    const prevTurnIdSet = new Set(prevTurnIds);
    const nextTurnIdSet = new Set(nextTurnIds);

    let tailMsgUuid: string | null;
    let tailCwd: string | null;
    let turnsWritten = 0;
    let turnsReused: number;
    let turnsDeleted = 0;
    let skippedSuffixLen = 0;

    if (isFastAppend) {
      const initialPrevMsgUuid = prevTurnIds.length > 0 && prevUsf
        ? (typeof prevUsf.tail_msg_uuid === 'string' ? prevUsf.tail_msg_uuid : null)
        : null;
      const initialCwd = prevTurnIds.length > 0 && prevUsf
        ? (typeof prevUsf.tail_cwd === 'string' ? prevUsf.tail_cwd : envelope.workspace?.cwd ?? null)
        : (envelope.workspace?.cwd ?? null);

      const suffixTurns: UsfTurn[] = envelope.session.turns.slice(commonPrefixLen).map((entry) => {
        if (!isTurnRef(entry)) return entry;
        const row = st.getUsfTurn.get(storedSessionId, entry.ref);
        if (!row) throw new Error(`Missing USF turn payload "${entry.ref}"`);
        return decodeStoredUsfTurnRow(
          db,
          String(row.codec),
          row.payload as Uint8Array,
          options.blobsDir,
        );
      });

      if (!storeTurns && prevTurnsStored) {
        st.deleteAllUsfTurns.run(storedSessionId);
      }

      turnsReused = commonPrefixLen;
      for (const turn of suffixTurns) {
        if (storeTurns) {
          const alreadyStored = Boolean(st.hasUsfTurn.get(storedSessionId, turn.id));
          if (!alreadyStored) {
            const { minAt, maxAt } = computeTurnTimeSpan(turn);
            const casHit = options.casBlobs?.get(turn.id);
            if (casHit) {
              st.insertUsfTurn.run(
                storedSessionId,
                turn.id,
                `${casHit.codec}+cas`,
                minAt,
                maxAt,
                encodeCasTurnPointer(casHit),
              );
            } else {
              const payload = encodeUsfTurnPayload(turn, codec);
              st.insertUsfTurn.run(storedSessionId, turn.id, codec, minAt, maxAt, payload);
            }
            turnsWritten++;
          } else {
            turnsReused++;
          }
        } else if (prevTurnIdSet.has(turn.id)) {
          turnsReused++;
        } else {
          turnsWritten++;
        }
      }

      if (suffixTurns.length === 0 && prevTurnIds.length > 0) {
        tailMsgUuid = initialPrevMsgUuid;
        tailCwd = initialCwd;
      } else {
        const projected = projectTurns(suffixTurns, {
          storedSessionId,
          source,
          textLimit,
          initialPrevMsgUuid,
          initialCwd,
          scoper,
        });
        writeProjectedRows(st, projected);
        tailMsgUuid = projected.tailMsgUuid;
        tailCwd = projected.tailCwd;
      }
    } else {
      // Replace / rewind / storeTurns mode transition path.
      const droppedTurnIds = prevTurnIds.filter((id) => !nextTurnIdSet.has(id));
      turnsDeleted = droppedTurnIds.length;

      const decodedTurnCache = new Map<string, UsfTurn>();
      const decodeStoredTurn = (turnId: string): UsfTurn | null => {
        const hit = decodedTurnCache.get(turnId);
        if (hit !== undefined) return hit;
        const row = st.getUsfTurn.get(storedSessionId, turnId);
        if (!row) return null;
        const decoded = decodeStoredUsfTurnRow(
          db,
          String(row.codec),
          row.payload as Uint8Array,
          options.blobsDir,
        );
        decodedTurnCache.set(turnId, decoded);
        return decoded;
      };

      // Recover causal boundary at effectivePrefix - 1 by inflating at most the last causal prefix turn.
      let boundaryPrevMsgUuid: string | null = null;
      let boundaryCwd: string | null = envelope.workspace?.cwd ?? null;
      if (effectivePrefix > 0 && prevTurnsStored) {
        for (let idx = effectivePrefix - 1; idx >= 0; idx--) {
          const prefixTurn = decodeStoredTurn(prevTurnIds[idx]);
          if (!prefixTurn) break;
          const rawCausalId = lastRawCausalItemId(prefixTurn);
          if (rawCausalId !== null) {
            const found = st.findSessionMsg.get(storedSessionId, `${storedSessionId}:${rawCausalId}`, rawCausalId);
            if (found) {
              boundaryPrevMsgUuid = String(found.uuid);
              boundaryCwd = typeof found.cwd === 'string' ? found.cwd : boundaryCwd;
            }
            break;
          }
        }
      }

      const startIdx = replaceStartIdx;
      if (startIdx === 0) {
        boundaryPrevMsgUuid = null;
        boundaryCwd = envelope.workspace?.cwd ?? null;
      }

      // Check whether an interior turn update (e.g. non-causal subagent/workflow append at j < k)
      // leaves all trailing `{ ref }` suffix turns causally invariant so j+1..k need zero decompression.
      let candidateSuffixLen = 0;
      if (prevTurnsStored && storeTurns && !takingOverLocalSession) {
        while (
          startIdx + candidateSuffixLen < prevTurnIds.length
          && startIdx + candidateSuffixLen < nextTurnIds.length
          && prevTurnIds[prevTurnIds.length - 1 - candidateSuffixLen] === nextTurnIds[nextTurnIds.length - 1 - candidateSuffixLen]
          && isTurnRef(envelope.session.turns[envelope.session.turns.length - 1 - candidateSuffixLen]!)
        ) {
          candidateSuffixLen++;
        }
      }

      let activeTurns: UsfTurn[];
      let projected: ProjectedTurnsOutput;
      let preservePrevSessionTail = false;

      if (candidateSuffixLen > 0) {
        const oldWindowIds = prevTurnIds.slice(startIdx, prevTurnIds.length - candidateSuffixLen);
        const oldWindowTurns: UsfTurn[] = [];
        let oldWindowDecodedAll = true;
        for (const oldId of oldWindowIds) {
          const decoded = decodeStoredTurn(oldId);
          if (!decoded) {
            oldWindowDecodedAll = false;
            break;
          }
          oldWindowTurns.push(decoded);
        }

        const newWindowEntries = envelope.session.turns.slice(
          startIdx,
          envelope.session.turns.length - candidateSuffixLen,
        );
        const newWindowTurns: UsfTurn[] = newWindowEntries.map((entry) => {
          if (!isTurnRef(entry)) return entry;
          const decoded = decodeStoredTurn(entry.ref);
          if (!decoded) throw new Error(`Cannot decode USF turn ref "${entry.ref}" during replace`);
          return decoded;
        });

        const newWindowProjected = projectTurns(newWindowTurns, {
          storedSessionId,
          source,
          textLimit,
          initialPrevMsgUuid: boundaryPrevMsgUuid,
          initialCwd: boundaryCwd,
          scoper,
        });

        if (oldWindowDecodedAll) {
          const oldWindowProjected = projectTurns(oldWindowTurns, {
            storedSessionId,
            source,
            textLimit,
            initialPrevMsgUuid: boundaryPrevMsgUuid,
            initialCwd: boundaryCwd,
            scoper,
          });
          if (
            oldWindowProjected.tailMsgUuid === newWindowProjected.tailMsgUuid
            && oldWindowProjected.tailCwd === newWindowProjected.tailCwd
          ) {
            skippedSuffixLen = candidateSuffixLen;
            activeTurns = newWindowTurns;
            projected = newWindowProjected;
            preservePrevSessionTail = true;
          } else {
            activeTurns = envelope.session.turns.slice(startIdx).map((entry) => {
              if (!isTurnRef(entry)) return entry;
              const decoded = decodeStoredTurn(entry.ref);
              if (!decoded) throw new Error(`Cannot decode USF turn ref "${entry.ref}" during replace`);
              return decoded;
            });
            projected = projectTurns(activeTurns, {
              storedSessionId,
              source,
              textLimit,
              initialPrevMsgUuid: boundaryPrevMsgUuid,
              initialCwd: boundaryCwd,
              scoper,
            });
          }
        } else {
          activeTurns = envelope.session.turns.slice(startIdx).map((entry) => {
            if (!isTurnRef(entry)) return entry;
            const decoded = decodeStoredTurn(entry.ref);
            if (!decoded) throw new Error(`Cannot decode USF turn ref "${entry.ref}" during replace`);
            return decoded;
          });
          projected = projectTurns(activeTurns, {
            storedSessionId,
            source,
            textLimit,
            initialPrevMsgUuid: boundaryPrevMsgUuid,
            initialCwd: boundaryCwd,
            scoper,
          });
        }
      } else {
        activeTurns = envelope.session.turns.slice(startIdx).map((entry) => {
          if (!isTurnRef(entry)) return entry;
          const decoded = decodeStoredTurn(entry.ref);
          if (!decoded) throw new Error(`Cannot decode USF turn ref "${entry.ref}" during replace`);
          return decoded;
        });
        projected = projectTurns(activeTurns, {
          storedSessionId,
          source,
          textLimit,
          initialPrevMsgUuid: boundaryPrevMsgUuid,
          initialCwd: boundaryCwd,
          scoper,
        });
      }

      if (!prevTurnsStored && startIdx === 0) {
        // Previous state stored no turn blobs; wipe session child tables and write fresh projection.
        st.clearTr.run(storedSessionId);
        st.clearTc.run(storedSessionId);
        st.clearMsg.run(storedSessionId, storedSessionId);
        st.clearSub.run(storedSessionId);
        st.clearWa.run(storedSessionId);
        st.clearWf.run(storedSessionId);
        st.clearSum.run(storedSessionId);
      } else if (droppedTurnIds.length > 0) {
        const droppedKeys = createEmptyKeySet();
        for (const droppedId of droppedTurnIds) {
          const decoded = decodeStoredTurn(droppedId);
          if (decoded) collectRawTurnKeys(decoded, droppedKeys);
          st.deleteUsfTurn.run(storedSessionId, droppedId);
        }

        // Subtract any keys still produced by the replaced window (or surviving untouched turns).
        const liveMsgUuids = new Set(projected.messages.map((m) => m.uuid));
        const liveTcIds = new Set(projected.toolCalls.map((t) => t.id));
        const liveTrIds = new Set(projected.toolResults.map((t) => t.tool_use_id));
        const liveSubIds = new Set(projected.subagents.map((s) => s.agent_id));
        const liveWfIds = new Set(projected.workflows.map((w) => w.run_id));
        const liveWaIds = new Set(projected.workflowAgents.map((w) => w.agent_id));
        const liveSumIds = new Set(projected.summaries.map((s) => s.id));

        const hasRemovedSharedRunKey =
          [...droppedKeys.subagents].some((k) => !liveSubIds.has(k) && !liveSubIds.has(`${storedSessionId}:${k}`))
          || [...droppedKeys.workflows].some((k) => !liveWfIds.has(k) && !liveWfIds.has(`${storedSessionId}:${k}`))
          || [...droppedKeys.workflowAgents].some((k) => !liveWaIds.has(k) && !liveWaIds.has(`${storedSessionId}:${k}`));

        if ((startIdx > 0 || skippedSuffixLen > 0) && hasRemovedSharedRunKey) {
          const survivingKeys = createEmptyKeySet();
          for (let i = 0; i < startIdx; i++) {
            const pt = decodeStoredTurn(nextTurnIds[i]);
            if (pt) collectRawTurnKeys(pt, survivingKeys);
          }
          for (let i = nextTurnIds.length - skippedSuffixLen; i < nextTurnIds.length; i++) {
            const stTurn = decodeStoredTurn(nextTurnIds[i]);
            if (stTurn) collectRawTurnKeys(stTurn, survivingKeys);
          }
          for (const k of survivingKeys.subagents) {
            liveSubIds.add(k);
            liveSubIds.add(`${storedSessionId}:${k}`);
          }
          for (const k of survivingKeys.workflows) {
            liveWfIds.add(k);
            liveWfIds.add(`${storedSessionId}:${k}`);
          }
          for (const k of survivingKeys.workflowAgents) {
            liveWaIds.add(k);
            liveWaIds.add(`${storedSessionId}:${k}`);
          }
        }

        const deleteScopedCandidates = (
          rawKeys: Set<string>,
          liveSet: Set<string>,
          delStmt: SqliteStatement,
        ) => {
          for (const rawKey of rawKeys) {
            for (const candidate of [rawKey, `${storedSessionId}:${rawKey}`]) {
              if (!liveSet.has(candidate)) {
                delStmt.run(storedSessionId, candidate);
              }
            }
          }
        };

        deleteScopedCandidates(droppedKeys.toolResults, liveTrIds, st.delTr);
        deleteScopedCandidates(droppedKeys.toolCalls, liveTcIds, st.delTc);
        deleteScopedCandidates(droppedKeys.messages, liveMsgUuids, st.delMsg);
        deleteScopedCandidates(droppedKeys.subagents, liveSubIds, st.delSub);
        deleteScopedCandidates(droppedKeys.workflowAgents, liveWaIds, st.delWa);
        deleteScopedCandidates(droppedKeys.workflows, liveWfIds, st.delWf);
        deleteScopedCandidates(droppedKeys.summaries, liveSumIds, st.delSum);
      }

      turnsReused = startIdx + skippedSuffixLen;
      if (storeTurns) {
        for (const turn of activeTurns) {
          const existed = Boolean(st.hasUsfTurn.get(storedSessionId, turn.id));
          if (!existed) {
            const { minAt, maxAt } = computeTurnTimeSpan(turn);
            const casHit = options.casBlobs?.get(turn.id);
            if (casHit) {
              st.insertUsfTurn.run(
                storedSessionId,
                turn.id,
                `${casHit.codec}+cas`,
                minAt,
                maxAt,
                encodeCasTurnPointer(casHit),
              );
            } else {
              const payload = encodeUsfTurnPayload(turn, codec);
              st.insertUsfTurn.run(storedSessionId, turn.id, codec, minAt, maxAt, payload);
            }
            turnsWritten++;
          } else {
            turnsReused++;
          }
        }
      } else {
        st.deleteAllUsfTurns.run(storedSessionId);
        for (const turn of activeTurns) {
          if (prevTurnIdSet.has(turn.id)) turnsReused++;
          else turnsWritten++;
        }
      }

      writeProjectedRows(st, projected);
      if (preservePrevSessionTail && prevUsf) {
        tailMsgUuid = typeof prevUsf.tail_msg_uuid === 'string' ? prevUsf.tail_msg_uuid : projected.tailMsgUuid;
        tailCwd = typeof prevUsf.tail_cwd === 'string' ? prevUsf.tail_cwd : projected.tailCwd;
      } else {
        tailMsgUuid = projected.tailMsgUuid;
        tailCwd = projected.tailCwd;
      }
    }

    st.upsertUsfSession.run(
      storedSessionId,
      storeTurns ? 1 : 0,
      JSON.stringify(nextTurnIds),
      tailMsgUuid,
      tailCwd,
    );

    const msgBounds = st.msgTimeBounds.get(storedSessionId);
    const sumBounds = st.sumTimeBounds.get(storedSessionId);
    const wfBounds = st.wfTimeBounds.get(storedSessionId);
    const startedAt = minStr(
      minStr((msgBounds?.min_ts as string | null) ?? null, (sumBounds?.min_ts as string | null) ?? null),
      (wfBounds?.min_ts as string | null) ?? null,
    );
    const endedAt = maxStr(
      maxStr((msgBounds?.max_ts as string | null) ?? null, (sumBounds?.max_ts as string | null) ?? null),
      (wfBounds?.max_ts as string | null) ?? null,
    );
    const messageCount = Number(st.countMainVisible.get(storedSessionId)?.n ?? 0);

    const project = envelope.workspace?.project
      ?? (typeof prevSession?.project === 'string' ? prevSession.project : null);
    const existingProjectPath =
      typeof prevSession?.project_path === 'string' && prevSession.project_path.length > 0
        ? prevSession.project_path
        : null;
    let projectPath: string | null;
    if (
      !takingOverLocalSession
      && prevTurnIds.length > 0
      && existingProjectPath !== null
      && (isFastAppend || skippedSuffixLen > 0)
    ) {
      projectPath = existingProjectPath;
    } else {
      const cwds = st.sessionCwds.all(storedSessionId).map((r) => String(r.cwd));
      const byPath = new Map<string, { path: string; count: number; first: number }>();
      for (const rawCwd of cwds) {
        const normalized = normalizeUsfCwd(rawCwd);
        if (!normalized) continue;
        const current = byPath.get(normalized) ?? { path: normalized, count: 0, first: byPath.size };
        current.count++;
        byPath.set(normalized, current);
      }
      const inferredCwd = [...byPath.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0]?.path ?? null;
      const explicitWorkspaceCwd = envelope.workspace?.cwd
        ? (normalizeUsfCwd(envelope.workspace.cwd) ?? envelope.workspace.cwd)
        : null;
      projectPath = inferredCwd ?? explicitWorkspaceCwd ?? existingProjectPath;
    }

    st.upsertSession.run(
      storedSessionId,
      envelope.session.title ?? (typeof prevSession?.title === 'string' ? prevSession.title : null),
      project,
      projectPath,
      startedAt,
      endedAt,
      envelope.workspace?.branch
        ?? (typeof prevSession?.git_branch === 'string' ? prevSession.git_branch : null),
      envelope.session.harness.version
        ?? (typeof prevSession?.version === 'string' ? prevSession.version : null),
      messageCount,
      options.localSourceRef
        ?? envelope.origin?.source_ref
        ?? (typeof prevSession?.jsonl_path === 'string' && prevSession.jsonl_path.length > 0
          ? prevSession.jsonl_path
          : `usf://${envelope.origin?.machine_id || 'local'}/${storedSessionId}`),
      source,
      envelope.session.started_by ?? null,
      envelope.origin?.machine_id
        ?? options.localMachine?.machineId
        ?? (typeof prevSession?.machine_id === 'string' ? prevSession.machine_id : null),
      envelope.origin?.machine_name
        ?? options.localMachine?.machineName
        ?? (typeof prevSession?.machine_name === 'string' ? prevSession.machine_name : null),
      envelope.workspace?.repo
        ?? (typeof prevSession?.repo === 'string' ? prevSession.repo : null),
    );

    const originParent = envelope.origin?.parent;
    if (
      envelope.session.started_by === 'agent'
      && originParent !== undefined
      && originParent.session_id !== envelope.session.id
    ) {
      const rawChildId = envelope.session.id;
      const rawParentId = originParent.session_id;
      const machineId = envelopeMachineId;
      const matchesTenant = (existingParent: SqliteRow): boolean => {
        const pSource =
          typeof existingParent.source === 'string' && existingParent.source
            ? existingParent.source
            : 'claude';
        const pMachine =
          typeof existingParent.machine_id === 'string' && existingParent.machine_id
            ? existingParent.machine_id
            : null;
        return pSource === source && pMachine === machineId;
      };
      const atIdx = rawParentId.indexOf('@');
      const foreignRemotePrefix =
        atIdx > 0
        && isValidMachineId(rawParentId.slice(0, atIdx))
        && rawParentId.slice(0, atIdx) !== machineId;

      let resolvedParentId: string | null = null;
      if (
        (options.scopeSessionId === 'remote-machine' || options.scopeOriginParent === 'remote-machine')
        && machineId !== null
      ) {
        if (!foreignRemotePrefix) {
          const remotePrefix = `${machineId}@`;
          const scopedParentId =
            rawParentId.startsWith(remotePrefix) && rawParentId.length > remotePrefix.length
              ? rawParentId
              : `${remotePrefix}${rawParentId}`;
          const scopedExisting = st.getSession.get(scopedParentId);
          if (options.scopeOriginParent === 'remote-machine') {
            const directExisting = st.getSession.get(rawParentId);
            if (directExisting && matchesTenant(directExisting)) {
              resolvedParentId = rawParentId;
            } else if (!scopedExisting || matchesTenant(scopedExisting)) {
              resolvedParentId = scopedParentId;
            }
          } else if (!scopedExisting || matchesTenant(scopedExisting)) {
            resolvedParentId = scopedParentId;
          }
        }
      } else {
        const childPrefix =
          sessionPrefixed
            && (storedSessionId.endsWith(`:${rawChildId}`)
              || storedSessionId.endsWith(`@${rawChildId}`))
            ? storedSessionId.slice(0, storedSessionId.length - rawChildId.length)
            : '';
        const remoteMachineParentCandidate =
          machineId !== null && !foreignRemotePrefix
            ? (rawParentId.startsWith(`${machineId}@`) && rawParentId.length > machineId.length + 1
                ? rawParentId
                : `${machineId}@${rawParentId}`)
            : null;
        const vacancyCandidates = [
          ...new Set([
            ...(foreignRemotePrefix ? [] : [rawParentId]),
            ...(machineId
              ? [`${machineId}:${rawParentId}`, `${machineId}:${source}:${rawParentId}`]
              : [`${source}:${rawParentId}`]),
          ]),
        ];
        const existingParentCandidates = [
          ...new Set([
            ...(childPrefix ? [`${childPrefix}${rawParentId}`] : []),
            ...(remoteMachineParentCandidate ? [remoteMachineParentCandidate] : []),
            ...vacancyCandidates,
          ]),
        ];

        for (const cand of existingParentCandidates) {
          const existingParent = st.getSession.get(cand);
          if (existingParent && matchesTenant(existingParent)) {
            resolvedParentId = cand;
            break;
          }
        }
        if (resolvedParentId === null && !foreignRemotePrefix) {
          for (const cand of vacancyCandidates) {
            if (st.getSession.get(cand) === undefined) {
              resolvedParentId = cand;
              break;
            }
          }
          if (resolvedParentId === null) {
            let suffix = 2;
            const fallbackBase = machineId ? `${machineId}:${source}` : source;
            while (st.getSession.get(`${fallbackBase}#${suffix}:${rawParentId}`) !== undefined) suffix++;
            resolvedParentId = `${fallbackBase}#${suffix}:${rawParentId}`;
          }
        }
      }

      if (resolvedParentId !== null && resolvedParentId !== storedSessionId) {
        const resolvedToolId =
          originParent.tool_call_id !== undefined
            ? resolveParentToolCallId(st, resolvedParentId, originParent.tool_call_id)
            : null;
        st.upsertOriginParentSub.run(
          storedSessionId,
          resolvedParentId,
          resolvedToolId,
          null,
          envelope.session.title ?? null,
          null,
          null,
        );
        st.deletePendingOriginState.run(`${PENDING_ORIGIN_PARENT_KEY_PREFIX}${storedSessionId}`);
      } else if (resolvedParentId === null && !foreignRemotePrefix) {
        const rec: PendingOriginParentRecord = {
          machineId: machineId ?? '',
          source,
          parentSessionId: rawParentId,
          toolCallId: originParent.tool_call_id ?? null,
          description: envelope.session.title ?? null,
        };
        st.upsertPendingOriginState.run(
          `${PENDING_ORIGIN_PARENT_KEY_PREFIX}${storedSessionId}`,
          JSON.stringify(rec),
        );
        const existingLink = st.getChildSubLink.get(storedSessionId, storedSessionId);
        if (
          existingLink
          && typeof existingLink.session_id === 'string'
          && !parentDeclaresChildAgent(
            db,
            st,
            existingLink.session_id,
            storedSessionId,
            envelope.session.id,
            options.blobsDir,
          )
        ) {
          st.delSub.run(existingLink.session_id, storedSessionId);
        }
      }
    } else if (options.localSourceRef === undefined && originParent === undefined) {
      st.deletePendingOriginState.run(`${PENDING_ORIGIN_PARENT_KEY_PREFIX}${storedSessionId}`);
      if (prevSession !== undefined) {
        const existingLink = st.getChildSubLink.get(storedSessionId, storedSessionId);
        if (existingLink && typeof existingLink.session_id === 'string') {
          const linkedParentId = existingLink.session_id;
          if (
            !parentDeclaresChildAgent(
              db,
              st,
              linkedParentId,
              storedSessionId,
              envelope.session.id,
              options.blobsDir,
            )
          ) {
            st.delSub.run(linkedParentId, storedSessionId);
          }
        }
      }
    }

    // Heal any detached pending child-origin records in index_state matching this parent (unscoped or scoped).
    const incomingRawParentId = envelope.session.id;
    const incomingMachineKey = envelopeMachineId ?? '';
    for (const pendingRow of st.listPendingOriginStates.all()) {
      const key = String(pendingRow.jsonl_path);
      const childAgentId = key.slice(PENDING_ORIGIN_PARENT_KEY_PREFIX.length);
      const rec = parsePendingOriginParent(pendingRow.cursor);
      if (!rec) continue;
      if (rec.machineId !== incomingMachineKey || rec.source !== source) continue;
      const matchesParent =
        rec.parentSessionId === incomingRawParentId
        || rec.parentSessionId === storedSessionId
        || (envelopeMachineId !== null && rec.parentSessionId === `${envelopeMachineId}@${incomingRawParentId}`);
      if (!matchesParent || childAgentId === storedSessionId) continue;
      const childRow = st.getSession.get(childAgentId);
      if (!childRow) {
        st.deletePendingOriginState.run(key);
        continue;
      }
      const childMid = typeof childRow.machine_id === 'string' ? childRow.machine_id : '';
      const childSrc = typeof childRow.source === 'string' && childRow.source ? childRow.source : 'claude';
      if (childMid !== incomingMachineKey || childSrc !== source) continue;
      const resolvedToolId = rec.toolCallId
        ? resolveParentToolCallId(st, storedSessionId, rec.toolCallId)
        : null;
      st.upsertOriginParentSub.run(
        childAgentId,
        storedSessionId,
        resolvedToolId,
        rec.agentType ?? null,
        rec.description ?? null,
        rec.durationMs ?? null,
        rec.totalTokens ?? null,
      );
      st.deletePendingOriginState.run(key);
    }

    return {
      ok: true,
      sessionId: storedSessionId,
      turnsTotal: nextTurnIds.length,
      turnsWritten,
      turnsReused,
      turnsDeleted,
    };
  });
}

export function retractUsfSession(
  db: SqliteDb,
  target: { readonly sessionId: string; readonly machineId?: string; readonly source?: string },
): boolean {
  const st = getStatements(db);
  return runInWriteTx(db, `retractUsfSession:${target.sessionId}`, () => {
    const rawCandidates = [
      target.sessionId,
      ...(target.machineId ? [`${target.machineId}@${target.sessionId}`, `${target.machineId}:${target.sessionId}`] : []),
      ...(target.machineId && target.source ? [`${target.machineId}:${target.source}:${target.sessionId}`] : []),
      ...(!target.machineId && target.source ? [`${target.source}:${target.sessionId}`] : []),
    ];
    const candidates = [...new Set(rawCandidates)];

    for (const candidate of candidates) {
      if (!st.getUsfSession.get(candidate)) continue;
      const ses = st.getSession.get(candidate);
      if (target.machineId !== undefined) {
        if (!ses || ses.machine_id !== target.machineId) continue;
      }
      if (target.source !== undefined) {
        if (!ses || ses.source !== target.source) continue;
      }
      deleteSession(db, candidate);
      st.deletePendingOriginState.run(`${PENDING_ORIGIN_PARENT_KEY_PREFIX}${candidate}`);
      return true;
    }
    return false;
  });
}

// ── Explicit SessionStorageMode ('self-contained' | 'external') & in-DB lossless readers ──

export type SessionStorageMode = 'self-contained' | 'external';
export type UsfRawLookupKind = 'message' | 'tool' | 'summary';

function plainTextOfUsfContent(content: UsfContent): string {
  if (typeof content === 'string') return content;
  return content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
}

/**
 * Determine whether an indexed session is `'self-contained'` (lossless turns stored inside
 * `obelisk.sqlite` `usf_turns`, authoritative without disk dependency) or `'external'`
 * (raw transcript lives in an external provider file/store).
 */
export function getSessionStorageMode(db: SqliteDb, sessionId: string): SessionStorageMode {
  if (!sessionId) return 'external';
  const hasUsf = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'usf_sessions'").get()
    && db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'usf_turns'").get(),
  );
  if (!hasUsf) return 'external';
  const meta = db.prepare('SELECT turns_stored FROM usf_sessions WHERE session_id = ?').get(sessionId);
  return meta && Number(meta.turns_stored) === 1 ? 'self-contained' : 'external';
}

function scanSelfContainedTurns<T>(
  db: SqliteDb,
  sessionId: string,
  timestamp: string | null,
  visitor: (turn: UsfTurn) => T | null,
): T | null {
  const checkedTurnIds = new Set<string>();
  const tryRows = (rows: readonly SqliteRow[]): T | null => {
    for (const row of rows) {
      const turnId = String(row.turn_id);
      if (checkedTurnIds.has(turnId)) continue;
      checkedTurnIds.add(turnId);
      const turn = decodeStoredUsfTurnRow(
        db,
        String(row.codec),
        row.payload as Uint8Array,
      );
      const hit = visitor(turn);
      if (hit !== null) return hit;
    }
    return null;
  };

  if (timestamp !== null) {
    const narrowed = db.prepare(`
      SELECT turn_id, codec, payload
      FROM usf_turns
      WHERE session_id = ? AND min_at <= ? AND max_at >= ?
      ORDER BY rowid
    `).all(sessionId, timestamp, timestamp);
    const hit = tryRows(narrowed);
    if (hit !== null) return hit;
  }

  const remaining = db.prepare(`
    SELECT turn_id, codec, payload
    FROM usf_turns
    WHERE session_id = ?
    ORDER BY rowid
  `).all(sessionId);
  return tryRows(remaining);
}

function candidateKeysForSession(sessionId: string, lookupId: string): string[] {
  const prefix = `${sessionId}:`;
  return lookupId.startsWith(prefix) && lookupId.length > prefix.length
    ? [lookupId.slice(prefix.length), lookupId]
    : [lookupId];
}

function extractUsfRawJsonFromTurn(
  turn: UsfTurn,
  kind: UsfRawLookupKind,
  candidates: readonly string[],
): string | null {
  const candidateSet = new Set(candidates);
  const thinkBases = new Set<string>();
  const orphanTrBases = new Set<string>();
  if (kind === 'message') {
    for (const c of candidates) {
      if (c.endsWith(':think') && c.length > ':think'.length) {
        thinkBases.add(c.slice(0, -':think'.length));
      }
      if (c.startsWith('tr:') && c.length > 3) {
        orphanTrBases.add(c.slice(3));
      }
    }
  }

  const searchRun = (run: UsfRun): string | null => {
    if (run.kind === 'agent') return searchItems(run.items);
    for (const agent of run.agents) {
      const hit = searchItems(agent.items);
      if (hit !== null) return hit;
    }
    return null;
  };

  const searchItems = (items: readonly UsfItem[]): string | null => {
    for (const item of items) {
      if (kind === 'message') {
        if ((item.type === 'user' || item.type === 'assistant' || item.type === 'system') && candidateSet.has(item.id)) {
          return JSON.stringify(item);
        }
        if (item.type === 'assistant' && thinkBases.has(item.id) && Array.isArray(item.content)) {
          const reasoning = item.content.filter((p) => p.type === 'reasoning');
          if (reasoning.length > 0) {
            return JSON.stringify({
              type: 'reasoning',
              id: `${item.id}:think`,
              parent: item.id,
              ...(item.at ? { at: item.at } : {}),
              content: reasoning.map((p) => p.text).join('\n\n'),
            });
          }
        }
        if (item.type === 'tool_result' && orphanTrBases.has(item.id)) {
          return JSON.stringify(item);
        }
      } else if (kind === 'tool') {
        if (item.type === 'assistant' && Array.isArray(item.content)) {
          for (const part of item.content) {
            if (part.type === 'tool_call' && candidateSet.has(part.id)) {
              return JSON.stringify(part);
            }
          }
        } else if (item.type === 'tool_result' && candidateSet.has(item.id)) {
          return JSON.stringify(item);
        }
      } else if (kind === 'summary') {
        if (item.type === 'summary' && candidateSet.has(item.id)) {
          return JSON.stringify(item);
        }
      }

      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call' && part.runs) {
            for (const r of part.runs) {
              const hit = searchRun(r);
              if (hit !== null) return hit;
            }
          }
        }
      } else if (item.type === 'run') {
        const hit = searchRun(item.run);
        if (hit !== null) return hit;
      }
    }
    return null;
  };

  return searchItems(turn.items);
}

function extractUsfMessageTextFromTurn(
  turn: UsfTurn,
  candidates: readonly string[],
): string | null {
  const candidateSet = new Set(candidates);
  const thinkBases = new Set<string>();
  const orphanTrBases = new Set<string>();
  for (const c of candidates) {
    if (c.endsWith(':think') && c.length > ':think'.length) {
      thinkBases.add(c.slice(0, -':think'.length));
    }
    if (c.startsWith('tr:') && c.length > 3) {
      orphanTrBases.add(c.slice(3));
    }
  }

  const searchRun = (run: UsfRun): string | null => {
    if (run.kind === 'agent') return searchItems(run.items);
    for (const agent of run.agents) {
      const hit = searchItems(agent.items);
      if (hit !== null) return hit;
    }
    return null;
  };

  const searchItems = (items: readonly UsfItem[]): string | null => {
    for (const item of items) {
      if ((item.type === 'user' || item.type === 'system') && candidateSet.has(item.id)) {
        return plainTextOfUsfContent(item.content);
      }
      if (item.type === 'assistant') {
        if (thinkBases.has(item.id) && Array.isArray(item.content)) {
          const reasoning = item.content.filter((p) => p.type === 'reasoning').map((p) => p.text);
          if (reasoning.length > 0) return reasoning.join('\n\n');
        }
        if (candidateSet.has(item.id)) {
          if (typeof item.content === 'string') return item.content;
          const textParts = item.content.filter((p) => p.type === 'text').map((p) => p.text);
          const reasoningParts = item.content.filter((p) => p.type === 'reasoning').map((p) => p.text);
          const calls = item.content.filter((p) => p.type === 'tool_call');
          const pureReasoning = reasoningParts.length > 0 && textParts.length === 0 && calls.length === 0;
          if (pureReasoning) return reasoningParts.join('\n\n');
          return textParts.length > 0 ? textParts.join('\n') : '';
        }
      }
      if (item.type === 'tool_result' && orphanTrBases.has(item.id)) {
        return plainTextOfUsfContent(item.content);
      }

      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call' && part.runs) {
            for (const r of part.runs) {
              const hit = searchRun(r);
              if (hit !== null) return hit;
            }
          }
        }
      } else if (item.type === 'run') {
        const hit = searchRun(item.run);
        if (hit !== null) return hit;
      }
    }
    return null;
  };

  return searchItems(turn.items);
}

/** Read serialized USF item/tool/summary JSON from `usf_turns` for a `'self-contained'` session. */
export function readSelfContainedRawPayload(
  db: SqliteDb,
  sessionId: string,
  lookupId: string,
  kind: UsfRawLookupKind,
  timestamp: string | null = null,
): string | null {
  if (getSessionStorageMode(db, sessionId) !== 'self-contained') return null;
  const candidates = candidateKeysForSession(sessionId, lookupId);
  return scanSelfContainedTurns(db, sessionId, timestamp, (turn) =>
    extractUsfRawJsonFromTurn(turn, kind, candidates),
  );
}

/** Read untruncated plain message/reasoning text from `usf_turns` for a `'self-contained'` session. */
export function readSelfContainedMessageText(
  db: SqliteDb,
  sessionId: string,
  messageUuid: string,
  timestamp: string | null = null,
): string | null {
  if (getSessionStorageMode(db, sessionId) !== 'self-contained') return null;
  const candidates = candidateKeysForSession(sessionId, messageUuid);
  return scanSelfContainedTurns(db, sessionId, timestamp, (turn) =>
    extractUsfMessageTextFromTurn(turn, candidates),
  );
}
