// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// USF (Universal Session Format), version 1 — 4-layer orthogonal IR:
//   1. UsfEnvelope  (transport provenance, workspace environment, turn delta refs)
//   2. UsfSession   (6-field portable conversation trajectory)
//   3. UsfTurn      (3-field JCS content-addressed interaction cycle)
//   4. UsfItem/Run  (single-discriminant causal messages, non-causal items, runs)

import { posix as pathPosix, win32 as pathWin32 } from 'node:path';
import type {
  HarnessKind,
  MessageRecord,
  MessageTurnDurationRecord,
  SessionRecord,
  SubagentRecord,
  SummaryRecord,
  ToolCallRecord,
  ToolResultRecord,
  TranscriptRecord,
  WorkflowAgentRecord,
  WorkflowRecord,
} from './providers/types.ts';
import {
  canonicalizeUsfJson,
  computeUsfTurnId,
  decodeUsfTurnPayload,
  encodeUsfTurnPayload,
  type UsfCompressionCodec,
} from './usf-codec.ts';

export {
  canonicalizeUsfJson,
  computeUsfTurnId,
  decodeUsfTurnPayload,
  encodeUsfTurnPayload,
  type UsfCompressionCodec,
};
export {
  persistUsf,
  projectUsfRecords,
  retractUsfSession,
  type PersistUsfOptions,
  type PersistUsfResult,
  type ProjectUsfOptions,
} from './persist-usf.ts';

export const USF_VERSION = 1;

/** Raw `MessageRecord.harness_kind` vocabulary emitted by provider adapters. */
export const PROVIDER_HARNESS_KINDS = [
  'compaction', 'recap', 'interruption', 'command', 'reminder', 'skill',
  'attachment', 'task', 'error', 'result', 'notification', 'other',
] as const satisfies readonly HarnessKind[];

/** Orthogonal 5-category `UsfSystemItem.kind` vocabulary in USF v1. */
export const USF_SYSTEM_KINDS = [
  'task', 'context', 'command', 'event', 'error',
] as const;
export type UsfSystemKind = (typeof USF_SYSTEM_KINDS)[number];

export type UsfProfile = 'local' | 'published';
export type UsfState = 'inactive' | 'hidden';

export interface UsfBlob {
  readonly sha256: string;
  readonly bytes: number;
}

export type UsfContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly media_type: string; readonly blob: UsfBlob }
  | { readonly type: 'file'; readonly media_type: string; readonly blob: UsfBlob };

export type UsfContent = string | readonly UsfContentPart[];

export interface UsfUsage {
  readonly input?: number;
  readonly cached?: number;
  readonly output?: number;
}

// ── Layer 1: Outer Envelope (provenance, workspace, turn delta refs) ──

export interface UsfOrigin {
  readonly machine_id: string;
  readonly machine_name?: string;
  readonly source_ref?: string;
}

export interface UsfWorkspace {
  readonly project?: string;
  readonly repo?: string;
  readonly cwd?: string;
  readonly branch?: string;
}

export type UsfTurnInput = UsfTurn | { readonly ref: string };

export interface UsfEnvelope {
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: Omit<UsfSession, 'turns'> & { readonly turns: readonly UsfTurnInput[] };
}

// ── Layer 2: Pure Portable Session (6 fields) ──

export interface UsfSession {
  readonly usf: typeof USF_VERSION;
  readonly id: string;
  readonly harness: { readonly name: string; readonly version?: string };
  readonly title?: string;
  readonly started_by?: 'agent';
  readonly turns: UsfTurn[];
}

// ── Layer 3: JCS Content-Addressed Turn (3 fields) ──

export interface UsfTurn {
  readonly id: string;
  readonly duration_ms?: number;
  readonly items: UsfItem[];
}

// ── Layer 4: Orthogonal Items & Recursive Runs ──

interface UsfMessageBase {
  readonly id: string;
  readonly at?: string;
  readonly parent?: string | null;
  readonly state?: UsfState;
  readonly cwd?: string;
}

export interface UsfUserItem extends UsfMessageBase {
  readonly type: 'user';
  readonly content: UsfContent;
}

export interface UsfToolResultValue {
  readonly at?: string;
  readonly content: UsfContent;
  readonly error?: true;
}

export interface UsfToolCallPart {
  readonly type: 'tool_call';
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  readonly raw?: true;
  readonly file?: string;
  readonly skill?: true;
  readonly result?: UsfToolResultValue;
  readonly runs?: UsfRun[];
}

export type UsfAssistantPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'reasoning'; readonly text: string }
  | UsfToolCallPart;

export interface UsfAssistantItem extends UsfMessageBase {
  readonly type: 'assistant';
  readonly skill?: string;
  readonly model?: string;
  readonly usage?: UsfUsage;
  readonly content: string | readonly UsfAssistantPart[];
}

export interface UsfSystemItem extends UsfMessageBase {
  readonly type: 'system';
  readonly skill?: string;
  readonly kind: UsfSystemKind;
  readonly meta?: true;
  readonly model?: string;
  readonly usage?: UsfUsage;
  readonly content: UsfContent;
}

export interface UsfSummaryItem {
  readonly type: 'summary';
  readonly id: string;
  readonly at?: string;
  readonly state?: UsfState;
  readonly kind: string;
  readonly usage?: UsfUsage;
  readonly content: UsfContent;
}

export interface UsfRunItem {
  readonly type: 'run';
  readonly id: string;
  readonly at?: string;
  readonly state?: UsfState;
  readonly run: UsfRun;
}

export interface UsfOrphanToolResultItem {
  readonly type: 'tool_result';
  readonly id: string;
  readonly at?: string;
  readonly state?: UsfState;
  readonly error?: true;
  readonly file?: string;
  readonly content: UsfContent;
}

export type UsfItem =
  | UsfUserItem
  | UsfAssistantItem
  | UsfSystemItem
  | UsfSummaryItem
  | UsfRunItem
  | UsfOrphanToolResultItem;

export interface UsfAgentRun {
  readonly kind: 'agent';
  readonly id: string;
  readonly name?: string;
  readonly label?: string;
  readonly description?: string;
  readonly phase?: string;
  readonly model?: string;
  readonly status?: string;
  readonly duration_ms?: number;
  readonly tokens?: number;
  readonly tool_calls?: number;
  readonly items: UsfItem[];
}

export interface UsfWorkflowRun {
  readonly kind: 'workflow';
  readonly id: string;
  readonly at?: string;
  readonly name?: string;
  readonly task_id?: string;
  readonly script?: string;
  readonly result?: unknown;
  readonly status?: string;
  readonly duration_ms?: number;
  readonly tokens?: number;
  readonly agents: UsfAgentRun[];
}

export type UsfRun = UsfAgentRun | UsfWorkflowRun;

export interface UsfAssemblyStats {
  resultsWithoutCall: number;
  textOnResultMessage: number;
  runsWithoutCall: number;
  emptyContent: number;
  notATime: number;
  partsJoined: number;
}

export interface AssembledUsfSession {
  readonly session: UsfSession;
  readonly workspace?: UsfWorkspace;
  readonly source_ref?: string;
  readonly stats: UsfAssemblyStats;
  readonly joined: string[];
  readonly detached: boolean;
}

export interface UsfAssembly {
  readonly sessions: AssembledUsfSession[];
  readonly duplicateMessages: number;
  readonly notCarried: Record<string, number>;
}

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
export function isUsfTime(value: unknown): value is string {
  return typeof value === 'string' && TIME.test(value) && !Number.isNaN(Date.parse(value));
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

type ListedRecord = MessageRecord | ToolCallRecord | ToolResultRecord | SummaryRecord;

interface AgentRecords {
  agentId: string;
  records: ListedRecord[];
  note: SubagentRecord | null;
}

interface WorkflowRecords {
  workflow: WorkflowRecord;
  agents: { meta: WorkflowAgentRecord; records: ListedRecord[] }[];
}

interface SessionRecords {
  sessionId: string;
  record: SessionRecord | null;
  main: ListedRecord[];
  agents: AgentRecords[];
  workflows: WorkflowRecords[];
  durations: Map<string, number>;
  child: boolean;
  parent: string | null;
}

const SEP = '\u0000';
const sessionKey = (id: string) => `session${SEP}${id}`;
const agentKey = (session: string, agent: string) => `agent${SEP}${session}${SEP}${agent}`;

function mergeDefined<T extends object>(prev: T | undefined, next: T): T {
  if (!prev) return next;
  const keepPrev = Object.fromEntries(
    Object.entries(prev).filter(([, value]) => value !== null && value !== undefined),
  );
  return { ...next, ...keepPrev } as T;
}

function mergeCoalesce<T extends object>(prev: T | undefined, next: T): T {
  if (!prev) return next;
  const definedNext = Object.fromEntries(
    Object.entries(next).filter(([, value]) => value !== null && value !== undefined),
  );
  return { ...prev, ...definedNext } as T;
}

function mapSystemKind(kind: HarnessKind | null | undefined, taskFallback: boolean): UsfSystemKind {
  if (kind === 'task') return 'task';
  if (kind === 'reminder' || kind === 'skill' || kind === 'attachment' || kind === 'compaction' || kind === 'recap') {
    return 'context';
  }
  if (kind === 'command') return 'command';
  if (kind === 'error') return 'error';
  if (kind === 'notification' || kind === 'interruption' || kind === 'result' || kind === 'other') {
    return 'event';
  }
  if (kind != null) return kind as UsfSystemKind;
  return taskFallback ? 'task' : 'event';
}

function groupRecords(records: Iterable<TranscriptRecord>) {
  const all = [...records];
  const lists = new Map<string, ListedRecord[]>();
  const list = (key: string) => {
    let found = lists.get(key);
    if (!found) {
      found = [];
      lists.set(key, found);
    }
    return found;
  };
  const home = new Map<string, string>();
  const ownerSessionOfMsg = new Map<string, string>();
  const sessionRecords = new Map<string, SessionRecord>();
  const notes = new Map<string, SubagentRecord>();
  const workflowsByKey = new Map<string, WorkflowRecord>();
  const workflowAgentsByKey = new Map<string, WorkflowAgentRecord>();
  const pendingDurations: MessageTurnDurationRecord[] = [];
  const notCarried: Record<string, number> = {};
  let duplicateMessages = 0;

  for (const record of all) {
    if (record.kind !== 'message') continue;
    if (home.has(record.uuid)) {
      duplicateMessages++;
      continue;
    }
    ownerSessionOfMsg.set(record.uuid, record.session_id);
    home.set(
      record.uuid,
      record.agent_id && record.agent_id !== record.session_id
        ? agentKey(record.session_id, record.agent_id)
        : sessionKey(record.session_id),
    );
  }

  const taken = new Set<string>();
  for (const record of all) {
    switch (record.kind) {
      case 'message':
        if (taken.has(record.uuid)) break;
        taken.add(record.uuid);
        list(home.get(record.uuid) as string).push(record);
        break;
      case 'tool_call':
      case 'tool_result':
        list(home.get(record.message_uuid) ?? sessionKey(record.session_id)).push(record);
        break;
      case 'summary':
        list(sessionKey(record.session_id)).push(record);
        break;
      case 'session': {
        if (record.countMode === 'delta') {
          throw new Error('USF assembly requires a fresh full parse (cursor = null), not a provider delta');
        }
        sessionRecords.set(record.id, mergeDefined(sessionRecords.get(record.id), record));
        break;
      }
      case 'subagent': {
        const key = `${record.session_id}${SEP}${record.agent_id}`;
        notes.set(key, mergeCoalesce(notes.get(key), record));
        break;
      }
      case 'workflow': {
        const key = `${record.session_id}${SEP}${record.run_id}`;
        workflowsByKey.set(key, mergeCoalesce(workflowsByKey.get(key), record));
        break;
      }
      case 'workflow_agent': {
        const key = `${record.session_id}${SEP}${record.agent_id}`;
        workflowAgentsByKey.set(key, mergeCoalesce(workflowAgentsByKey.get(key), record));
        break;
      }
      case 'message-turn-duration':
        pendingDurations.push(record);
        break;
      default:
        notCarried[record.kind] = (notCarried[record.kind] ?? 0) + 1;
    }
  }

  const ids = new Set<string>(sessionRecords.keys());
  for (const key of lists.keys()) ids.add(key.split(SEP)[1]);
  for (const wf of workflowsByKey.values()) ids.add(wf.session_id);
  for (const wa of workflowAgentsByKey.values()) ids.add(wa.session_id);

  const durationsBySession = new Map<string, Map<string, number>>();
  for (const dur of pendingDurations) {
    const sid = ownerSessionOfMsg.get(dur.uuid);
    const ms = dur.turn_duration_ms;
    if (sid && ms === null) continue;
    if (!sid || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
      notCarried['message-turn-duration'] = (notCarried['message-turn-duration'] ?? 0) + 1;
      continue;
    }
    let map = durationsBySession.get(sid);
    if (!map) {
      map = new Map<string, number>();
      durationsBySession.set(sid, map);
    }
    map.set(dur.uuid, Math.round(ms));
  }

  const workflowClaimedAgents = new Set<string>();
  for (const wa of workflowAgentsByKey.values()) {
    workflowClaimedAgents.add(`${wa.session_id}${SEP}${wa.agent_id}`);
  }

  const agentsOf = (sessionId: string, seen = new Set([sessionId])): AgentRecords[] => {
    const out: AgentRecords[] = [];
    for (const note of notes.values()) {
      if (note.session_id !== sessionId) continue;
      if (workflowClaimedAgents.has(`${sessionId}${SEP}${note.agent_id}`)) continue;
      const own = lists.get(agentKey(sessionId, note.agent_id));
      const asSession = own ? undefined : lists.get(sessionKey(note.agent_id));
      out.push({ agentId: note.agent_id, records: own ?? asSession ?? [], note });
      if (!own && ids.has(note.agent_id) && !seen.has(note.agent_id)) {
        seen.add(note.agent_id);
        out.push(...agentsOf(note.agent_id, seen));
      }
    }
    for (const [key, own] of lists) {
      const [kind, session, agent] = key.split(SEP);
      if (
        kind === 'agent'
        && session === sessionId
        && !notes.has(`${session}${SEP}${agent}`)
        && !workflowClaimedAgents.has(`${session}${SEP}${agent}`)
      ) {
        out.push({ agentId: agent, records: own, note: null });
      }
    }
    return out;
  };

  const workflowsOf = (sessionId: string): WorkflowRecords[] => {
    const out: WorkflowRecords[] = [];
    const byRunId = new Map<string, WorkflowRecords>();
    for (const wf of workflowsByKey.values()) {
      if (wf.session_id !== sessionId) continue;
      const entry: WorkflowRecords = { workflow: wf, agents: [] };
      byRunId.set(wf.run_id, entry);
      out.push(entry);
    }
    for (const wa of workflowAgentsByKey.values()) {
      if (wa.session_id !== sessionId) continue;
      let target = byRunId.get(wa.run_id);
      if (!target) {
        const syntheticWf: WorkflowRecord = {
          kind: 'workflow',
          run_id: wa.run_id,
          session_id: sessionId,
          task_id: null,
          script: null,
          result_json: null,
          timestamp: null,
          agent_count: 0,
          duration_ms: null,
          total_tokens: null,
          status: null,
          workflow_name: null,
        };
        target = { workflow: syntheticWf, agents: [] };
        byRunId.set(wa.run_id, target);
        out.push(target);
      }
      const own = lists.get(agentKey(sessionId, wa.agent_id))
        ?? lists.get(sessionKey(wa.agent_id))
        ?? [];
      target.agents.push({ meta: wa, records: own });
    }
    return out;
  };

  const parents = new Map<string, string>();
  for (const note of notes.values()) {
    if (note.agent_id !== note.session_id) parents.set(note.agent_id, note.session_id);
  }

  const sessions: SessionRecords[] = [...ids].map((id) => ({
    sessionId: id,
    record: sessionRecords.get(id) ?? null,
    main: lists.get(sessionKey(id)) ?? [],
    agents: agentsOf(id),
    workflows: workflowsOf(id),
    durations: durationsBySession.get(id) ?? new Map<string, number>(),
    child: parents.has(id),
    parent: parents.get(id) ?? null,
  }));
  return { sessions, duplicateMessages, notCarried };
}

function usageOf(record: { input_tokens?: number | null; output_tokens?: number | null }): UsfUsage | undefined {
  if (record.input_tokens == null && record.output_tokens == null) return undefined;
  return {
    ...(record.input_tokens != null ? { input: record.input_tokens } : {}),
    ...(record.output_tokens != null ? { output: record.output_tokens } : {}),
  };
}

function mergeMaxUsage(records: readonly { input_tokens?: number | null; output_tokens?: number | null }[]): UsfUsage | undefined {
  let input: number | undefined;
  let output: number | undefined;
  for (const r of records) {
    if (typeof r.input_tokens === 'number' && Number.isSafeInteger(r.input_tokens)) {
      input = input === undefined ? r.input_tokens : Math.max(input, r.input_tokens);
    }
    if (typeof r.output_tokens === 'number' && Number.isSafeInteger(r.output_tokens)) {
      output = output === undefined ? r.output_tokens : Math.max(output, r.output_tokens);
    }
  }
  if (input === undefined && output === undefined) return undefined;
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function stateOf(visibility: string | null | undefined): { state?: UsfState } {
  return visibility === 'inactive' || visibility === 'hidden' ? { state: visibility } : {};
}

function toContentParts(content: UsfContent): UsfContentPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : [...content];
}

function isCausalItem(item: UsfItem): item is UsfUserItem | UsfAssistantItem | UsfSystemItem {
  return item.type === 'user' || item.type === 'assistant' || item.type === 'system';
}

export function normalizeUsfCwd(cwd: unknown): string | null {
  if (typeof cwd !== 'string') return null;
  const trimmed = cwd.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)) {
    return pathWin32.normalize(trimmed);
  }
  if (trimmed.startsWith('/')) {
    return pathPosix.normalize(trimmed);
  }
  return null;
}

function usfProjectSlugFromPath(projectPath: string | null | undefined): string | null {
  const normalized = normalizeUsfCwd(projectPath);
  if (!normalized) return null;
  return '-' + normalized.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '-');
}

function firstDetectedCwd(records: readonly ListedRecord[]): string | undefined {
  for (const r of records) {
    if (r.kind === 'message' && typeof r.cwd === 'string' && r.cwd.trim()) {
      return normalizeUsfCwd(r.cwd) ?? r.cwd;
    }
  }
  return undefined;
}

function parseJsonOrRaw(rawJson: string | null | undefined): { value: unknown; raw?: true } {
  if (rawJson == null) return { value: null };
  try {
    return { value: JSON.parse(rawJson) };
  } catch {
    return { value: rawJson, raw: true };
  }
}

function assembleSession(input: SessionRecords): {
  assembled: AssembledUsfSession;
  placed: Set<string>;
} {
  const stats: UsfAssemblyStats = {
    resultsWithoutCall: 0,
    textOnResultMessage: 0,
    runsWithoutCall: 0,
    emptyContent: 0,
    notATime: 0,
    partsJoined: 0,
  };
  const joined: string[] = [];
  const time = (value: string | null | undefined): string | undefined => {
    if (value == null) return undefined;
    if (isUsfTime(value)) return value;
    stats.notATime++;
    return undefined;
  };

  const rootCwd = firstDetectedCwd(input.main);
  const project = input.record?.project ?? (rootCwd ? usfProjectSlugFromPath(rootCwd) : null) ?? undefined;
  const branch = input.record?.git_branch ?? undefined;
  const workspace: UsfWorkspace | undefined = (project || rootCwd || branch)
    ? {
        ...(project ? { project } : {}),
        ...(rootCwd ? { cwd: rootCwd } : {}),
        ...(branch ? { branch } : {}),
      }
    : undefined;
  const source_ref = input.record?.jsonl_path ?? undefined;

  type SpawnChild =
    | { readonly kind: 'agent'; readonly agent: AgentRecords }
    | { readonly kind: 'workflow'; readonly wf: WorkflowRecords };

  const startedBy = new Map<string, SpawnChild[]>();
  const pushSpawn = (toolUseId: string, child: SpawnChild) => {
    const bucket = startedBy.get(toolUseId);
    if (bucket) bucket.push(child);
    else startedBy.set(toolUseId, [child]);
  };
  for (const agent of input.agents) {
    if (agent.note?.parent_tool_use_id) pushSpawn(agent.note.parent_tool_use_id, { kind: 'agent', agent });
  }
  for (const wf of input.workflows) {
    if (wf.workflow.parent_tool_use_id) pushSpawn(wf.workflow.parent_tool_use_id, { kind: 'workflow', wf });
  }

  const placed = new Set<string>();
  const placedWorkflows = new Set<string>();
  const agentStarted = input.record?.started_by === 'agent' || input.child;
  const mainUuidToItemId = new Map<string, string>();

  const buildAgentRun = (agent: AgentRecords): UsfAgentRun => ({
    kind: 'agent',
    id: agent.agentId,
    ...(agent.note?.agent_type ? { name: agent.note.agent_type } : {}),
    ...(agent.note?.description ? { description: agent.note.description } : {}),
    ...(typeof agent.note?.duration_ms === 'number' && Number.isSafeInteger(agent.note.duration_ms) && agent.note.duration_ms >= 0
      ? { duration_ms: agent.note.duration_ms }
      : {}),
    ...(typeof agent.note?.total_tokens === 'number' && Number.isSafeInteger(agent.note.total_tokens) && agent.note.total_tokens >= 0
      ? { tokens: agent.note.total_tokens }
      : {}),
    items: buildItems(agent.records, false, agent.agentId, rootCwd),
  });

  const buildWorkflowRun = (entry: WorkflowRecords): UsfWorkflowRun => {
    const wf = entry.workflow;
    const wfAt = time(wf.timestamp);
    let parsedResult: unknown;
    let hasResult = false;
    if (wf.result_json != null) {
      hasResult = true;
      try {
        parsedResult = JSON.parse(wf.result_json);
      } catch {
        parsedResult = wf.result_json;
      }
    }
    const agents: UsfAgentRun[] = entry.agents.map(({ meta, records }) => {
      placed.add(meta.agent_id);
      return {
        kind: 'agent',
        id: meta.agent_id,
        ...(meta.agent_type ? { name: meta.agent_type } : {}),
        ...(meta.label ? { label: meta.label } : {}),
        ...(meta.description ? { description: meta.description } : {}),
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
          : {}),
        items: buildItems(records, false, meta.agent_id, rootCwd),
      };
    });
    return {
      kind: 'workflow',
      id: wf.run_id,
      ...(wfAt ? { at: wfAt } : {}),
      ...(wf.workflow_name ? { name: wf.workflow_name } : {}),
      ...(wf.task_id ? { task_id: wf.task_id } : {}),
      ...(wf.script ? { script: wf.script } : {}),
      ...(hasResult ? { result: parsedResult } : {}),
      ...(wf.status ? { status: wf.status } : {}),
      ...(typeof wf.duration_ms === 'number' && Number.isSafeInteger(wf.duration_ms) && wf.duration_ms >= 0
        ? { duration_ms: wf.duration_ms }
        : {}),
      ...(typeof wf.total_tokens === 'number' && Number.isSafeInteger(wf.total_tokens) && wf.total_tokens >= 0
        ? { tokens: wf.total_tokens }
        : {}),
      agents,
    };
  };

  const buildItems = (
    records: ListedRecord[],
    top: boolean,
    owner: string,
    initialCwd: string | undefined,
  ): UsfItem[] => {
    const messages = new Map<string, MessageRecord>();
    const results = new Map<string, ToolResultRecord>();
    const brought = new Map<string, ToolResultRecord[]>();
    const calls = new Set<string>();
    const callsOf = new Map<string, ToolCallRecord[]>();

    for (const record of records) {
      if (record.kind === 'message') messages.set(record.uuid, record);
    }
    for (const record of records) {
      if (record.kind === 'tool_call') {
        calls.add(record.id);
        if (messages.has(record.message_uuid)) {
          const bucket = callsOf.get(record.message_uuid);
          if (bucket) bucket.push(record);
          else callsOf.set(record.message_uuid, [record]);
        }
      } else if (record.kind === 'tool_result') {
        results.set(record.tool_use_id, record);
        const bucket = brought.get(record.message_uuid);
        if (bucket) bucket.push(record);
        else brought.set(record.message_uuid, [record]);
      }
    }

    const isPlainAssistantRecord = (r: MessageRecord): boolean =>
      r.role === 'assistant'
      && !r.is_meta
      && (r.harness_kind ?? null) === null
      && r.content_type !== 'tool_result';

    // Antecedent `:think` / `:thinking` blocks (ZCode / Devin) whose parent_uuid points
    // forward to their owning assistant response record.
    const antecedentThinkingOf = new Map<string, MessageRecord[]>();
    const foldedThinkingUuids = new Set<string>();
    for (const record of records) {
      if (record.kind !== 'message' || !isPlainAssistantRecord(record) || record.content_type !== 'thinking') {
        continue;
      }
      if (typeof record.parent_uuid !== 'string') continue;
      const target = messages.get(record.parent_uuid);
      if (
        !target
        || !isPlainAssistantRecord(target)
        || target.content_type === 'thinking'
        || target.visibility !== record.visibility
        || !record.uuid.startsWith(`${target.uuid}:think`)
      ) {
        continue;
      }
      const bucket = antecedentThinkingOf.get(target.uuid);
      if (bucket) bucket.push(record);
      else antecedentThinkingOf.set(target.uuid, [record]);
      foldedThinkingUuids.add(record.uuid);
    }

    const hasExplicitParents = records.some((r) => r.kind === 'message' && r.parent_uuid !== null);
    const emittedCausalIdByMsgUuid = new Map<string, string>();
    let prevCausalId: string | null = null;
    let causalCount = 0;
    let activeCwd: string | undefined = initialCwd;

    const resolveParentTarget = (rawParentUuid: string | null, selfUuids: ReadonlySet<string>): string | null | undefined => {
      if (!hasExplicitParents) return undefined;
      if (rawParentUuid === null) {
        return causalCount === 0 ? undefined : null;
      }
      const seen = new Set<string>(selfUuids);
      let cursor: string | null = rawParentUuid;
      while (cursor !== null) {
        if (seen.has(cursor)) return undefined;
        seen.add(cursor);
        const mapped = emittedCausalIdByMsgUuid.get(cursor);
        if (mapped !== undefined) {
          return mapped === prevCausalId ? undefined : mapped;
        }
        const rawMsg = messages.get(cursor);
        if (!rawMsg) return undefined;
        cursor = rawMsg.parent_uuid;
      }
      return causalCount === 0 ? undefined : null;
    };

    const nextSparseCwd = (rawCwd: string | null | undefined): string | undefined => {
      if (typeof rawCwd !== 'string' || !rawCwd.trim()) return undefined;
      const normalized = normalizeUsfCwd(rawCwd) ?? rawCwd;
      if (normalized === activeCwd) return undefined;
      activeCwd = normalized;
      return normalized;
    };

    const buildToolCallPart = (record: ToolCallRecord): UsfToolCallPart => {
      const result = results.get(record.id);
      const parsed = parseJsonOrRaw(record.input_json);
      const file = record.file_path ?? result?.file_path ?? undefined;
      const childRuns: UsfRun[] = [];
      for (const child of startedBy.get(record.id) ?? []) {
        if (child.kind === 'agent') {
          if (placed.has(child.agent.agentId)) continue;
          placed.add(child.agent.agentId);
          childRuns.push(buildAgentRun(child.agent));
        } else {
          if (placedWorkflows.has(child.wf.workflow.run_id)) continue;
          placedWorkflows.add(child.wf.workflow.run_id);
          childRuns.push(buildWorkflowRun(child.wf));
        }
      }
      const resAt = result
        ? result.timestamp !== undefined
          ? time(result.timestamp)
          : time(messages.get(result.message_uuid)?.timestamp)
        : undefined;
      return {
        type: 'tool_call',
        id: record.id,
        name: record.name,
        input: parsed.value,
        ...(parsed.raw ? { raw: true as const } : {}),
        ...(file ? { file } : {}),
        ...(record.presentation === 'skill' ? { skill: true as const } : {}),
        ...(result
          ? {
              result: {
                ...(resAt ? { at: resAt } : {}),
                content: result.content ?? '',
                ...(result.is_error ? { error: true as const } : {}),
              },
            }
          : {}),
        ...(childRuns.length > 0 ? { runs: childRuns } : {}),
      };
    };

    const placeByTime = (items: UsfItem[], item: UsfItem): void => {
      const itemAt = item.at;
      const before = itemAt === undefined
        ? -1
        : items.findIndex((other) => other.at !== undefined && Date.parse(other.at) > Date.parse(itemAt));
      items.splice(before < 0 ? items.length : before, 0, item);
    };

    const items: UsfItem[] = [];
    let lastUser: { item: UsfUserItem; uuid: string } | null = null;

    for (let idx = 0; idx < records.length; idx++) {
      const record = records[idx];
      if (record.kind === 'message') {
        if (foldedThinkingUuids.has(record.uuid)) continue;

        const kind = record.harness_kind ?? null;
        const carried = brought.get(record.uuid) ?? [];
        const recordAt = time(record.timestamp);

        if (record.content_type === 'tool_result') {
          const text = record.text ?? '';
          if (text.trim() && !carried.some((r) => (r.content ?? '').trim() === text.trim())) {
            if (carried.length) stats.textOnResultMessage++;
            const selfSet = new Set([record.uuid]);
            const parent = resolveParentTarget(record.parent_uuid, selfSet);
            const cwd = nextSparseCwd(record.cwd);
            const sysItem: UsfSystemItem = {
              type: 'system',
              id: record.uuid,
              ...(recordAt ? { at: recordAt } : {}),
              ...(parent !== undefined ? { parent } : {}),
              ...stateOf(record.visibility),
              ...(cwd ? { cwd } : {}),
              ...(record.skill ? { skill: record.skill } : {}),
              kind: mapSystemKind(kind, false),
              ...(record.is_meta ? { meta: true as const } : {}),
              content: text,
            };
            items.push(sysItem);
            emittedCausalIdByMsgUuid.set(record.uuid, sysItem.id);
            if (top) mainUuidToItemId.set(record.uuid, sysItem.id);
            prevCausalId = sysItem.id;
            causalCount++;
            lastUser = null;
          }
        } else if (record.role === 'user') {
          const text = record.text ?? '';
          const person = top
            && !agentStarted
            && kind === null
            && !record.is_meta
            && !record.is_sidechain
            && (!record.agent_id || record.agent_id === record.session_id);
          if (!text) stats.emptyContent++;
          const itemAt = recordAt;
          const itemState = stateOf(record.visibility).state;
          const last = items[items.length - 1];
          if (
            person
            && lastUser
            && last === lastUser.item
            && itemAt !== undefined
            && itemAt === lastUser.item.at
            && itemState === lastUser.item.state
            && record.parent_uuid === lastUser.uuid
          ) {
            (lastUser.item as { content: UsfContent }).content = [
              ...toContentParts(lastUser.item.content),
              { type: 'text', text },
            ];
            lastUser.uuid = record.uuid;
            joined.push(record.uuid);
            emittedCausalIdByMsgUuid.set(record.uuid, lastUser.item.id);
            if (top) mainUuidToItemId.set(record.uuid, lastUser.item.id);
            stats.partsJoined++;
          } else if (person) {
            const selfSet = new Set([record.uuid]);
            const parent = resolveParentTarget(record.parent_uuid, selfSet);
            const cwd = nextSparseCwd(record.cwd);
            const userItem: UsfUserItem = {
              type: 'user',
              id: record.uuid,
              ...(itemAt ? { at: itemAt } : {}),
              ...(parent !== undefined ? { parent } : {}),
              ...(itemState ? { state: itemState } : {}),
              ...(cwd ? { cwd } : {}),
              content: text,
            };
            items.push(userItem);
            emittedCausalIdByMsgUuid.set(record.uuid, userItem.id);
            if (top) mainUuidToItemId.set(record.uuid, userItem.id);
            prevCausalId = userItem.id;
            causalCount++;
            lastUser = { item: userItem, uuid: record.uuid };
          } else {
            const selfSet = new Set([record.uuid]);
            const parent = resolveParentTarget(record.parent_uuid, selfSet);
            const cwd = nextSparseCwd(record.cwd);
            const sysKind = mapSystemKind(kind, (!top || agentStarted) && !record.is_meta);
            const skillVal = record.skill ?? (kind === 'skill' ? '' : undefined);
            const sysItem: UsfSystemItem = {
              type: 'system',
              id: record.uuid,
              ...(itemAt ? { at: itemAt } : {}),
              ...(parent !== undefined ? { parent } : {}),
              ...(itemState ? { state: itemState } : {}),
              ...(cwd ? { cwd } : {}),
              ...(skillVal !== undefined ? { skill: skillVal } : {}),
              kind: sysKind,
              ...(record.is_meta ? { meta: true as const } : {}),
              ...(record.model ? { model: record.model } : {}),
              ...(usageOf(record) ? { usage: usageOf(record) } : {}),
              content: text,
            };
            items.push(sysItem);
            emittedCausalIdByMsgUuid.set(record.uuid, sysItem.id);
            if (top) mainUuidToItemId.set(record.uuid, sysItem.id);
            prevCausalId = sysItem.id;
            causalCount++;
            lastUser = null;
          }
        } else if (isPlainAssistantRecord(record)) {
          // Group consecutive plain assistant records sharing a non-empty `call_id`
          // and matching `visibility`, plus any attached antecedent `:think` records.
          const group: MessageRecord[] = [record];
          const callId = typeof record.call_id === 'string' && record.call_id.length > 0 ? record.call_id : null;
          if (callId !== null) {
            while (idx + 1 < records.length) {
              const nextRec = records[idx + 1];
              if (
                nextRec.kind === 'message'
                && !foldedThinkingUuids.has(nextRec.uuid)
                && isPlainAssistantRecord(nextRec)
                && nextRec.call_id === callId
                && nextRec.visibility === record.visibility
              ) {
                group.push(nextRec);
                idx++;
              } else {
                break;
              }
            }
          }

          const primary = group.find((r) => r.content_type !== 'thinking') ?? group[0];
          const allRecordsForCall: MessageRecord[] = [];
          const selfUuids = new Set<string>();
          for (const g of group) {
            selfUuids.add(g.uuid);
            for (const th of antecedentThinkingOf.get(g.uuid) ?? []) {
              selfUuids.add(th.uuid);
              allRecordsForCall.push(th);
            }
            allRecordsForCall.push(g);
          }

          let externalParentUuid: string | null = group[0].parent_uuid;
          for (const g of group) {
            if (g.parent_uuid === null || !selfUuids.has(g.parent_uuid)) {
              externalParentUuid = g.parent_uuid;
              break;
            }
          }
          const parent = resolveParentTarget(externalParentUuid, selfUuids);

          let groupCwd: string | undefined;
          for (const g of group) {
            const c = nextSparseCwd(g.cwd);
            if (c !== undefined) groupCwd = c;
          }

          const partsOut: UsfAssistantPart[] = [];
          let hasToolOrReasoning = false;
          for (const g of group) {
            const antecedentThinking = antecedentThinkingOf.get(g.uuid) ?? [];
            for (const th of antecedentThinking) {
              hasToolOrReasoning = true;
              partsOut.push({ type: 'reasoning', text: th.text ?? '' });
            }
            const gCalls = callsOf.get(g.uuid) ?? [];
            if (g.content_type === 'thinking') {
              hasToolOrReasoning = true;
              if (g.text == null && gCalls.length === 0 && antecedentThinking.length === 0) stats.emptyContent++;
              partsOut.push({ type: 'reasoning', text: g.text ?? '' });
            } else if (gCalls.length > 0 || antecedentThinking.length > 0) {
              hasToolOrReasoning = true;
              if (g.text != null && g.text.length > 0) {
                partsOut.push({ type: 'text', text: g.text });
              }
            } else {
              if (g.text == null) stats.emptyContent++;
              partsOut.push({ type: 'text', text: g.text ?? '' });
            }
            for (const tc of gCalls) {
              hasToolOrReasoning = true;
              partsOut.push(buildToolCallPart(tc));
            }
          }

          const content: string | readonly UsfAssistantPart[] =
            !hasToolOrReasoning && partsOut.length === 1 && partsOut[0].type === 'text'
              ? partsOut[0].text
              : partsOut;

          const itemAt = (primary === record ? recordAt : time(primary.timestamp))
            ?? group.map((g) => (g === record ? recordAt : time(g.timestamp))).find((t) => t !== undefined);
          const model = group.find((g) => g.model)?.model ?? undefined;
          const skill = group.find((g) => g.skill)?.skill ?? undefined;
          const usage = mergeMaxUsage(allRecordsForCall);
          const itemState = stateOf(primary.visibility).state;

          const assistantItem: UsfAssistantItem = {
            type: 'assistant',
            id: primary.uuid,
            ...(itemAt ? { at: itemAt } : {}),
            ...(parent !== undefined ? { parent } : {}),
            ...(itemState ? { state: itemState } : {}),
            ...(groupCwd ? { cwd: groupCwd } : {}),
            ...(skill ? { skill } : {}),
            ...(model ? { model } : {}),
            ...(usage ? { usage } : {}),
            content,
          };
          items.push(assistantItem);
          for (const uid of selfUuids) {
            emittedCausalIdByMsgUuid.set(uid, assistantItem.id);
            if (top) mainUuidToItemId.set(uid, assistantItem.id);
          }
          prevCausalId = assistantItem.id;
          causalCount++;
          lastUser = null;
        } else {
          // System/harness message (including assistant-role notices/errors with harness_kind or is_meta).
          const itemAt = recordAt;
          const itemState = stateOf(record.visibility).state;
          const selfSet = new Set([record.uuid]);
          const parent = resolveParentTarget(record.parent_uuid, selfSet);
          const cwd = nextSparseCwd(record.cwd);
          const skillVal = record.skill ?? (kind === 'skill' ? '' : undefined);
          const sysItem: UsfSystemItem = {
            type: 'system',
            id: record.uuid,
            ...(itemAt ? { at: itemAt } : {}),
            ...(parent !== undefined ? { parent } : {}),
            ...(itemState ? { state: itemState } : {}),
            ...(cwd ? { cwd } : {}),
            ...(skillVal !== undefined ? { skill: skillVal } : {}),
            kind: mapSystemKind(kind, false),
            ...(record.is_meta ? { meta: true as const } : {}),
            ...(record.model ? { model: record.model } : {}),
            ...(usageOf(record) ? { usage: usageOf(record) } : {}),
            content: record.text ?? '',
          };
          items.push(sysItem);
          emittedCausalIdByMsgUuid.set(record.uuid, sysItem.id);
          if (top) mainUuidToItemId.set(record.uuid, sysItem.id);
          prevCausalId = sysItem.id;
          causalCount++;
          lastUser = null;
        }

        // Orphan tool results attached to a carrier message whose call record is missing.
        const msgAt = recordAt;
        const msgState = stateOf(record.visibility).state;
        for (const res of carried) {
          if (calls.has(res.tool_use_id)) continue;
          stats.resultsWithoutCall++;
          const resAt = res.timestamp !== undefined ? time(res.timestamp) : msgAt;
          items.push({
            type: 'tool_result',
            id: res.tool_use_id,
            ...(resAt ? { at: resAt } : {}),
            ...(msgState ? { state: msgState } : {}),
            ...(res.is_error ? { error: true as const } : {}),
            ...(res.file_path ? { file: res.file_path } : {}),
            content: res.content ?? '',
          });
        }
      } else if (record.kind === 'tool_call') {
        if (!messages.has(record.message_uuid)) {
          const orphanAssistant: UsfAssistantItem = {
            type: 'assistant',
            id: record.id,
            content: [buildToolCallPart(record)],
          };
          items.push(orphanAssistant);
          prevCausalId = orphanAssistant.id;
          causalCount++;
          lastUser = null;
        }
      } else if (
        record.kind === 'tool_result'
        && !messages.has(record.message_uuid)
        && !calls.has(record.tool_use_id)
      ) {
        stats.resultsWithoutCall++;
        const resAt = time(record.timestamp);
        items.push({
          type: 'tool_result',
          id: record.tool_use_id,
          ...(resAt ? { at: resAt } : {}),
          ...(record.is_error ? { error: true as const } : {}),
          ...(record.file_path ? { file: record.file_path } : {}),
          content: record.content ?? '',
        });
      } else if (record.kind === 'summary') {
        const sumAt = time(record.timestamp);
        const sumState = stateOf(record.visibility).state;
        const usage = usageOf(record);
        items.push({
          type: 'summary',
          id: record.id,
          ...(sumAt ? { at: sumAt } : {}),
          ...(sumState ? { state: sumState } : {}),
          kind: record.source || 'compaction',
          ...(usage ? { usage } : {}),
          content: record.content ?? '',
        });
      }
    }

    for (const agent of input.agents) {
      if (placed.has(agent.agentId)) continue;
      if ((agent.note?.session_id ?? input.sessionId) !== owner) continue;
      placed.add(agent.agentId);
      stats.runsWithoutCall++;
      const run = buildAgentRun(agent);
      const firstAt = run.items.find((it) => it.at !== undefined)?.at;
      const runItem: UsfRunItem = {
        type: 'run',
        id: agent.agentId,
        ...(firstAt ? { at: firstAt } : {}),
        run,
      };
      placeByTime(items, runItem);
    }

    if (top) {
      for (const wfEntry of input.workflows) {
        if (placedWorkflows.has(wfEntry.workflow.run_id)) continue;
        placedWorkflows.add(wfEntry.workflow.run_id);
        stats.runsWithoutCall++;
        const wfRun = buildWorkflowRun(wfEntry);
        const firstAt = wfRun.at
          ?? wfRun.agents.flatMap((a) => a.items).find((it) => it.at !== undefined)?.at;
        const runItem: UsfRunItem = {
          type: 'run',
          id: wfEntry.workflow.run_id,
          ...(firstAt ? { at: firstAt } : {}),
          run: wfRun,
        };
        placeByTime(items, runItem);
      }
    }

    return items;
  };

  const items = buildItems(input.main, true, input.sessionId, rootCwd);

  const turnDrafts: { items: UsfItem[]; duration_ms?: number }[] = [];
  const submits = (item: UsfItem) => item.type === 'user' && !item.state;
  for (const item of items) {
    if (submits(item) && !(turnDrafts.length === 1 && !turnDrafts[0].items.some(submits))) {
      turnDrafts.push({ items: [] });
    }
    if (!turnDrafts.length) turnDrafts.push({ items: [] });
    turnDrafts[turnDrafts.length - 1].items.push(item);
  }

  if (input.durations.size > 0 && turnDrafts.length > 0) {
    const itemIdToTurnIndex = new Map<string, number>();
    turnDrafts.forEach((turn, tIdx) => {
      for (const item of turn.items) itemIdToTurnIndex.set(item.id, tIdx);
    });
    for (const [msgUuid, ms] of input.durations) {
      const itemId = mainUuidToItemId.get(msgUuid) ?? msgUuid;
      const tIdx = itemIdToTurnIndex.get(itemId);
      if (tIdx !== undefined) {
        turnDrafts[tIdx].duration_ms = (turnDrafts[tIdx].duration_ms ?? 0) + ms;
      }
    }
  }

  const turns: UsfTurn[] = turnDrafts.map((draft) => ({
    id: computeUsfTurnId(draft, 'local'),
    ...(draft.duration_ms !== undefined ? { duration_ms: draft.duration_ms } : {}),
    items: draft.items,
  }));

  const source = input.record?.source
    ?? input.main.find((record): record is MessageRecord => record.kind === 'message')?.source
    ?? 'unknown';
  const title = input.record?.title;

  return {
    assembled: {
      session: {
        usf: USF_VERSION,
        id: input.sessionId,
        harness: {
          name: source,
          ...(input.record?.version ? { version: input.record.version } : {}),
        },
        ...(typeof title === 'string' && title.length > 0 ? { title } : title === '' ? { title: '' } : {}),
        ...(agentStarted ? { started_by: 'agent' as const } : {}),
        turns,
      },
      ...(workspace ? { workspace } : {}),
      ...(source_ref ? { source_ref } : {}),
      stats,
      joined,
      detached: false,
    },
    placed,
  };
}

/** Assemble canonical `TranscriptRecord`s from full parses (`cursor = null`) into local USF v1. */
export function assembleUsf(records: Iterable<TranscriptRecord>): UsfAssembly {
  const { sessions, duplicateMessages, notCarried } = groupRecords(records);
  const out: AssembledUsfSession[] = [];
  const placed = new Set<string>();
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  const ordered: SessionRecords[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (session: SessionRecords): void => {
    if (visited.has(session.sessionId)) return;
    if (visiting.has(session.sessionId)) {
      throw new Error('USF assembly requires acyclic subagent session relationships');
    }
    visiting.add(session.sessionId);
    const parent = session.parent === null ? undefined : byId.get(session.parent);
    if (parent) visit(parent);
    visiting.delete(session.sessionId);
    visited.add(session.sessionId);
    ordered.push(session);
  };
  for (const session of sessions) visit(session);
  for (const session of sessions) {
    if (session.child) continue;
    const result = assembleSession(session);
    out.push(result.assembled);
    for (const id of result.placed) placed.add(id);
  }
  for (const session of ordered) {
    if (!session.child || placed.has(session.sessionId)) continue;
    const result = assembleSession(session);
    out.push({ ...result.assembled, detached: true });
    for (const id of result.placed) placed.add(id);
  }
  return { sessions: out, duplicateMessages, notCarried };
}

function publishRun(run: UsfRun): UsfRun {
  if (run.kind === 'agent') {
    return { ...run, items: publishItemList(run.items) };
  }
  return {
    ...run,
    agents: run.agents.map((agent) => ({ ...agent, items: publishItemList(agent.items) })),
  };
}

function publishItemList(items: readonly UsfItem[]): UsfItem[] {
  const hasExplicitParent = items.some((it) => isCausalItem(it) && it.parent !== undefined);
  const localEffectiveParent = new Map<string, string | null>();
  let prevLocalCausal: string | null = null;
  for (const item of items) {
    if (!isCausalItem(item)) continue;
    const eff = item.parent !== undefined ? item.parent : prevLocalCausal;
    localEffectiveParent.set(item.id, eff);
    prevLocalCausal = item.id;
  }

  const visible = items.filter((item) => !item.state);
  const visibleCausalIds = new Set(visible.filter(isCausalItem).map((it) => it.id));

  let prevVisibleCausal: string | null = null;
  let visibleCausalIndex = 0;

  return visible.map((item): UsfItem => {
    if (!isCausalItem(item)) {
      if (item.type === 'run') {
        return { ...item, run: publishRun(item.run) };
      }
      return { ...item };
    }

    let nextParent: string | null | undefined;
    if (hasExplicitParent) {
      let cursor = localEffectiveParent.get(item.id) ?? null;
      const seen = new Set<string>([item.id]);
      while (cursor !== null && !visibleCausalIds.has(cursor)) {
        if (seen.has(cursor)) {
          cursor = null;
          break;
        }
        seen.add(cursor);
        cursor = localEffectiveParent.get(cursor) ?? null;
      }
      if (visibleCausalIndex === 0 && cursor === null) nextParent = undefined;
      else if (visibleCausalIndex > 0 && cursor === prevVisibleCausal) nextParent = undefined;
      else nextParent = cursor;
    }

    prevVisibleCausal = item.id;
    visibleCausalIndex++;

    const { cwd: _cwd, parent: _oldParent, state: _state, ...rest } = item;
    void _cwd;
    void _oldParent;
    void _state;

    if (item.type === 'assistant' && Array.isArray(item.content)) {
      const nextParts = item.content.map((part): UsfAssistantPart => (
        part.type === 'tool_call' && part.runs
          ? { ...part, runs: part.runs.map(publishRun) }
          : part
      ));
      return {
        ...(rest as Omit<UsfAssistantItem, 'cwd' | 'parent' | 'state'>),
        ...(nextParent !== undefined ? { parent: nextParent } : {}),
        content: nextParts,
      };
    }

    return {
      ...rest,
      ...(nextParent !== undefined ? { parent: nextParent } : {}),
    } as UsfItem;
  });
}

/** Convert a local `UsfSession` into published form (visible items only, no local `cwd`/`state`, `pt1_` turn IDs). */
export function publishedUsf(session: UsfSession): UsfSession {
  const flatPublished = publishItemList(session.turns.flatMap((turn) => turn.items));
  // Preserve per-turn `duration_ms` keyed by the turn's leading visible item id when turns survive 1:1.
  const durationByLeadId = new Map<string, number>();
  for (const turn of session.turns) {
    if (turn.duration_ms === undefined) continue;
    const firstVisible = turn.items.find((it) => !it.state);
    if (firstVisible) durationByLeadId.set(firstVisible.id, turn.duration_ms);
  }

  const drafts: { items: UsfItem[]; duration_ms?: number }[] = [];
  const submits = (item: UsfItem) => item.type === 'user';
  for (const item of flatPublished) {
    if (submits(item) && !(drafts.length === 1 && !drafts[0].items.some(submits))) {
      drafts.push({ items: [] });
    }
    if (!drafts.length) drafts.push({ items: [] });
    drafts[drafts.length - 1].items.push(item);
  }

  const turns: UsfTurn[] = drafts
    .filter((d) => d.items.length > 0)
    .map((draft) => {
      const leadDuration = durationByLeadId.get(draft.items[0].id);
      const withDur = leadDuration !== undefined ? { items: draft.items, duration_ms: leadDuration } : { items: draft.items };
      return {
        id: computeUsfTurnId(withDur, 'published'),
        ...(leadDuration !== undefined ? { duration_ms: leadDuration } : {}),
        items: draft.items,
      };
    });

  return {
    ...session,
    turns,
  };
}

/**
 * Validate a value against the USF v1 schema. Returns problems found (at most 50);
 * an empty array means the session conforms.
 */
export function validateUsf(
  value: unknown,
  { profile = 'local', verifyTurnIds = false }: { profile?: UsfProfile; verifyTurnIds?: boolean } = {},
): string[] {
  const problems: string[] = [];
  const bad = (where: string, what: string) => {
    if (problems.length < 50) problems.push(`${where}: ${what}`);
  };
  const object = (v: unknown): Record<string, unknown> =>
    (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const only = (where: string, v: unknown, required: readonly string[], optional: readonly string[]) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      bad(where, 'value is not an object');
      return;
    }
    const fields = object(v);
    for (const key of required) {
      if (!Object.hasOwn(fields, key)) bad(where, `"${key}" is missing`);
    }
    for (const key of Object.keys(fields)) {
      if (!required.includes(key) && !optional.includes(key)) {
        bad(where, `"${key}" is not a field of the format`);
      }
    }
  };
  const textFields = (where: string, v: unknown, required: readonly string[], optional: readonly string[] = []) => {
    const fields = object(v);
    for (const key of [...required, ...optional.filter((k) => Object.hasOwn(fields, k))]) {
      if (typeof fields[key] !== 'string') bad(where, `"${key}" is not text`);
    }
  };
  const nonNegInt = (where: string, field: string, v: unknown) => {
    if (!Number.isSafeInteger(v) || (v as number) < 0) {
      bad(where, `"${field}" is not a nonnegative integer`);
    }
  };
  const optTime = (where: string, fields: Record<string, unknown>) => {
    if (Object.hasOwn(fields, 'at') && !isUsfTime(fields.at)) {
      bad(where, '"at" is not a valid RFC 3339 time');
    }
  };

  // Check JSON-model validity across the entire value: finite numbers inside
  // opaque payload trees (`input` / `result` on workflow), well-formed UTF-16,
  // plain objects, and acyclic references.
  const ancestors = new Set<object>();
  let nonJson = false;
  const checkJsonModel = (where: string, v: unknown): void => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) {
        nonJson = true;
        bad(where, `${String(v)} is not a finite JSON number`);
      }
    } else if (typeof v === 'string') {
      if (LONE_SURROGATE.test(v)) bad(where, 'text is not well-formed Unicode');
    } else if (v && typeof v === 'object') {
      if (ancestors.has(v)) {
        nonJson = true;
        bad(where, 'cyclic value is not JSON');
        return;
      }
      ancestors.add(v);
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) checkJsonModel(`${where}[${i}]`, v[i]);
      } else {
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) {
          nonJson = true;
          bad(where, 'value is not a JSON object');
        }
        for (const [key, entry] of Object.entries(v)) {
          if (LONE_SURROGATE.test(key)) bad(where, 'key is not well-formed Unicode');
          checkJsonModel(`${where}.${key}`, entry);
        }
      }
      ancestors.delete(v);
    } else if (v !== null && typeof v !== 'boolean') {
      nonJson = true;
      bad(where, 'value is not JSON');
    }
  };

  checkJsonModel('session', value);
  if (nonJson) return problems;

  const checkContent = (where: string, v: unknown) => {
    if (typeof v === 'string') return;
    if (!Array.isArray(v)) {
      bad(where, 'content is neither text nor a list of parts');
      return;
    }
    v.forEach((part, i) => {
      const at = `${where}[${i}]`;
      const fields = object(part);
      if (fields.type === 'text') {
        only(at, part, ['type', 'text'], []);
        textFields(at, part, ['text']);
      } else if (fields.type === 'image' || fields.type === 'file') {
        only(at, part, ['type', 'media_type', 'blob'], []);
        textFields(at, part, ['media_type']);
        only(`${at}.blob`, fields.blob, ['sha256', 'bytes'], []);
        const blob = object(fields.blob);
        if (typeof blob.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(blob.sha256)) {
          bad(`${at}.blob`, '"sha256" is not a SHA-256 hex digest');
        }
        nonNegInt(`${at}.blob`, 'bytes', blob.bytes);
      } else {
        bad(at, 'unknown kind of content part');
      }
    });
  };

  const checkUsage = (where: string, v: unknown) => {
    if (v === undefined) return;
    only(where, v, [], ['input', 'cached', 'output']);
    for (const [key, count] of Object.entries(object(v))) {
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        bad(where, `"${key}" (${String(count)}) is not a nonnegative integer`);
      }
    }
  };

  const seenItemIds = new Set<unknown>();
  const seenToolIds = new Set<unknown>();

  const checkRun = (where: string, v: unknown, requireAgentOnly = false): void => {
    const fields = object(v);
    if (fields.kind === 'agent') {
      only(
        where,
        v,
        ['kind', 'id', 'items'],
        ['name', 'label', 'description', 'phase', 'model', 'status', 'duration_ms', 'tokens', 'tool_calls'],
      );
      textFields(where, v, ['id'], ['name', 'label', 'description', 'phase', 'model', 'status']);
      if (Object.hasOwn(fields, 'duration_ms')) nonNegInt(where, 'duration_ms', fields.duration_ms);
      if (Object.hasOwn(fields, 'tokens')) nonNegInt(where, 'tokens', fields.tokens);
      if (Object.hasOwn(fields, 'tool_calls')) nonNegInt(where, 'tool_calls', fields.tool_calls);
      checkItems(`${where}.items`, fields.items, false);
    } else if (!requireAgentOnly && fields.kind === 'workflow') {
      only(
        where,
        v,
        ['kind', 'id', 'agents'],
        ['at', 'name', 'task_id', 'script', 'result', 'status', 'duration_ms', 'tokens'],
      );
      textFields(where, v, ['id'], ['name', 'task_id', 'script', 'status']);
      optTime(where, fields);
      if (Object.hasOwn(fields, 'duration_ms')) nonNegInt(where, 'duration_ms', fields.duration_ms);
      if (Object.hasOwn(fields, 'tokens')) nonNegInt(where, 'tokens', fields.tokens);
      if (!Array.isArray(fields.agents)) {
        bad(where, '"agents" is not a list');
      } else {
        fields.agents.forEach((agent, idx) => checkRun(`${where}.agents[${idx}]`, agent, true));
      }
    } else {
      bad(where, `unknown run kind ${JSON.stringify(fields.kind)}`);
    }
  };

  const checkCommonStateAndCwd = (where: string, item: Record<string, unknown>, allowCwd: boolean) => {
    if (Object.hasOwn(item, 'state')) {
      if (profile !== 'local' || (item.state !== 'inactive' && item.state !== 'hidden')) {
        bad(where, `"state" ${JSON.stringify(item.state)} is not allowed in ${profile} profile`);
      }
    }
    if (allowCwd && Object.hasOwn(item, 'cwd')) {
      if (profile !== 'local') bad(where, '"cwd" is not allowed in published profile');
      else if (typeof item.cwd !== 'string' || item.cwd.length === 0) bad(where, '"cwd" must be non-empty text');
    }
  };

  const checkParent = (where: string, item: Record<string, unknown>) => {
    if (Object.hasOwn(item, 'parent') && item.parent !== null && typeof item.parent !== 'string') {
      bad(where, '"parent" is neither text nor null');
    }
  };

  const checkItems = (where: string, list: unknown, top: boolean): void => {
    if (!Array.isArray(list)) {
      bad(where, 'items is not a list');
      return;
    }
    list.forEach((entry, i) => {
      const at = `${where}[${i}]`;
      const item = object(entry);
      if (typeof item.id !== 'string' || item.id.length === 0) bad(at, '"id" must be non-empty text');
      if (seenItemIds.has(item.id)) bad(at, `id "${String(item.id)}" is used twice`);
      seenItemIds.add(item.id);
      optTime(at, item);

      if (item.type === 'user') {
        only(at, entry, ['type', 'id', 'content'], ['at', 'parent', 'state', 'cwd']);
        checkParent(at, item);
        checkCommonStateAndCwd(at, item, true);
        checkContent(`${at}.content`, item.content);
        if (!top) bad(at, 'a sub-agent run has a user item');
      } else if (item.type === 'assistant') {
        only(at, entry, ['type', 'id', 'content'], ['at', 'parent', 'state', 'cwd', 'skill', 'model', 'usage']);
        textFields(at, entry, [], ['skill', 'model']);
        checkParent(at, item);
        checkCommonStateAndCwd(at, item, true);
        checkUsage(`${at}.usage`, item.usage);
        if (typeof item.content !== 'string') {
          if (!Array.isArray(item.content) || item.content.length === 0) {
            bad(`${at}.content`, 'assistant content must be text or a non-empty list of parts');
          } else {
            item.content.forEach((partEntry, pIdx) => {
              const pAt = `${at}.content[${pIdx}]`;
              const part = object(partEntry);
              if (part.type === 'text' || part.type === 'reasoning') {
                only(pAt, partEntry, ['type', 'text'], []);
                textFields(pAt, partEntry, ['text']);
              } else if (part.type === 'tool_call') {
                only(
                  pAt,
                  partEntry,
                  ['type', 'id', 'name', 'input'],
                  ['raw', 'file', 'skill', 'result', 'runs'],
                );
                textFields(pAt, partEntry, ['id', 'name'], ['file']);
                if (typeof part.id === 'string' && part.id.length === 0) bad(pAt, '"id" must be non-empty text');
                if (seenToolIds.has(part.id) || (seenItemIds.has(part.id) && part.id !== item.id)) {
                  bad(pAt, `tool_call id "${String(part.id)}" is used twice`);
                }
                seenToolIds.add(part.id);
                if (Object.hasOwn(part, 'raw')) {
                  if (part.raw !== true || typeof part.input !== 'string') {
                    bad(pAt, '"raw" must be true and paired with string "input"');
                  }
                }
                if (Object.hasOwn(part, 'skill') && part.skill !== true) {
                  bad(pAt, '"skill" must be true when present');
                }
                if (Object.hasOwn(part, 'result')) {
                  const res = object(part.result);
                  only(`${pAt}.result`, part.result, ['content'], ['at', 'error']);
                  optTime(`${pAt}.result`, res);
                  checkContent(`${pAt}.result.content`, res.content);
                  if (Object.hasOwn(res, 'error') && res.error !== true) {
                    bad(`${pAt}.result`, '"error" must be true when present');
                  }
                }
                if (Object.hasOwn(part, 'runs')) {
                  if (!Array.isArray(part.runs) || part.runs.length === 0) {
                    bad(`${pAt}.runs`, '"runs" must be a non-empty list when present');
                  } else {
                    part.runs.forEach((r, rIdx) => checkRun(`${pAt}.runs[${rIdx}]`, r));
                  }
                }
              } else {
                bad(pAt, `unknown assistant part type ${JSON.stringify(part.type)}`);
              }
            });
          }
        }
      } else if (item.type === 'system') {
        only(
          at,
          entry,
          ['type', 'id', 'kind', 'content'],
          ['at', 'parent', 'state', 'cwd', 'skill', 'meta', 'model', 'usage'],
        );
        textFields(at, entry, [], ['skill', 'model']);
        checkParent(at, item);
        checkCommonStateAndCwd(at, item, true);
        if (!(USF_SYSTEM_KINDS as readonly unknown[]).includes(item.kind)) {
          bad(at, `unknown system kind ${JSON.stringify(item.kind)}`);
        }
        if (Object.hasOwn(item, 'meta') && item.meta !== true) bad(at, '"meta" must be true when present');
        checkUsage(`${at}.usage`, item.usage);
        checkContent(`${at}.content`, item.content);
      } else if (item.type === 'summary') {
        only(at, entry, ['type', 'id', 'kind', 'content'], ['at', 'state', 'usage']);
        textFields(at, entry, ['kind']);
        if (typeof item.kind === 'string' && item.kind.length === 0) bad(at, '"kind" must be non-empty text');
        checkCommonStateAndCwd(at, item, false);
        checkUsage(`${at}.usage`, item.usage);
        checkContent(`${at}.content`, item.content);
      } else if (item.type === 'run') {
        only(at, entry, ['type', 'id', 'run'], ['at', 'state']);
        checkCommonStateAndCwd(at, item, false);
        checkRun(`${at}.run`, item.run);
      } else if (item.type === 'tool_result') {
        only(at, entry, ['type', 'id', 'content'], ['at', 'state', 'error', 'file']);
        textFields(at, entry, [], ['file']);
        checkCommonStateAndCwd(at, item, false);
        if (Object.hasOwn(item, 'error') && item.error !== true) bad(at, '"error" must be true when present');
        checkContent(`${at}.content`, item.content);
      } else {
        bad(at, `unknown item type ${JSON.stringify(item.type)}`);
      }
    });
  };

  const session = object(value);
  only('session', value, ['usf', 'id', 'harness', 'turns'], ['title', 'started_by']);
  if (session.usf !== USF_VERSION) bad('session', `version ${JSON.stringify(session.usf)} is not ${USF_VERSION}`);
  textFields('session', value, ['id'], ['title']);
  if (Object.hasOwn(session, 'started_by') && session.started_by !== 'agent') {
    bad('session', `"started_by" ${JSON.stringify(session.started_by)} is not "agent"`);
  }
  only('session.harness', session.harness, ['name'], ['version']);
  textFields('session.harness', session.harness, ['name'], ['version']);

  if (!Array.isArray(session.turns)) {
    bad('session', '"turns" is not a list');
    return problems;
  }

  const turnIdPattern = profile === 'published' ? /^pt1_[0-9a-f]{64}$/ : /^lt1_[0-9a-f]{64}$/;
  session.turns.forEach((entry, t) => {
    const where = `turns[${t}]`;
    const turn = object(entry);
    only(where, entry, ['id', 'items'], ['duration_ms']);
    if (typeof turn.id !== 'string' || !turnIdPattern.test(turn.id)) {
      bad(where, `"id" ${JSON.stringify(turn.id)} is not a valid ${profile} turn digest`);
    }
    if (Object.hasOwn(turn, 'duration_ms')) nonNegInt(where, 'duration_ms', turn.duration_ms);
    checkItems(`${where}.items`, turn.items, true);

    const items = Array.isArray(turn.items) ? turn.items : [];
    const activeUsers = items
      .map((it, idx) => (object(it).type === 'user' && !object(it).state ? idx : -1))
      .filter((idx) => idx >= 0);
    if (activeUsers.length > 1) bad(where, 'more than one active user submission in a turn');
    if (session.started_by === 'agent' && items.some((it) => object(it).type === 'user')) {
      bad(where, 'a session started by an agent has a user item');
    }
    if (t > 0 && activeUsers[0] !== 0) {
      bad(where, 'a turn after the first does not start with an active user submission');
    }
    if (verifyTurnIds && problems.length === 0) {
      const expected = computeUsfTurnId(
        {
          items: items as UsfItem[],
          ...(typeof turn.duration_ms === 'number' ? { duration_ms: turn.duration_ms } : {}),
        },
        profile,
      );
      if (turn.id !== expected) {
        bad(where, `turn id ${String(turn.id)} does not match JCS digest ${expected}`);
      }
    }
  });

  return problems;
}
