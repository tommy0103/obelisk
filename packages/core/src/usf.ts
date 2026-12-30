// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// USF (Universal Session Format), version 1 — 4-layer orthogonal IR:
//   1. UsfEnvelope  (transport provenance, workspace environment, turn delta refs)
//   2. UsfSession   (6-field portable conversation trajectory)
//   3. UsfTurn      (3-field JCS content-addressed interaction cycle)
//   4. UsfItem/Run  (single-discriminant causal messages, non-causal items, runs)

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
import {
  PROVIDER_HARNESS_KINDS,
  USF_SYSTEM_KINDS,
  USF_VERSION,
  isUsfTime,
  normalizeUsfCwd,
  publishedUsf,
  validateUsf,
  type UsfAgentRun,
  type UsfAssistantItem,
  type UsfAssistantPart,
  type UsfBlob,
  type UsfContent,
  type UsfContentPart,
  type UsfEnvelope,
  type UsfItem,
  type UsfOrigin,
  type UsfOriginParent,
  type UsfOrphanToolResultItem,
  type UsfProfile,
  type UsfRun,
  type UsfRunItem,
  type UsfSession,
  type UsfState,
  type UsfSummaryItem,
  type UsfSystemItem,
  type UsfSystemKind,
  type UsfToolCallPart,
  type UsfToolResultValue,
  type UsfTurn,
  type UsfTurnInput,
  type UsfUsage,
  type UsfUserItem,
  type UsfWorkflowRun,
  type UsfWorkspace,
} from './usf-model.ts';

export {
  PROVIDER_HARNESS_KINDS,
  USF_SYSTEM_KINDS,
  USF_VERSION,
  canonicalizeUsfJson,
  computeUsfTurnId,
  decodeUsfTurnPayload,
  encodeUsfTurnPayload,
  isUsfTime,
  normalizeUsfCwd,
  publishedUsf,
  validateUsf,
  type UsfAgentRun,
  type UsfAssistantItem,
  type UsfAssistantPart,
  type UsfBlob,
  type UsfCompressionCodec,
  type UsfContent,
  type UsfContentPart,
  type UsfEnvelope,
  type UsfItem,
  type UsfOrigin,
  type UsfOriginParent,
  type UsfOrphanToolResultItem,
  type UsfProfile,
  type UsfRun,
  type UsfRunItem,
  type UsfSession,
  type UsfState,
  type UsfSummaryItem,
  type UsfSystemItem,
  type UsfSystemKind,
  type UsfToolCallPart,
  type UsfToolResultValue,
  type UsfTurn,
  type UsfTurnInput,
  type UsfUsage,
  type UsfUserItem,
  type UsfWorkflowRun,
  type UsfWorkspace,
};
export {
  getSessionStorageMode,
  persistUsf,
  projectUsfRecords,
  readSelfContainedMessageText,
  readSelfContainedRawPayload,
  retractUsfSession,
  type PersistUsfOptions,
  type PersistUsfResult,
  type ProjectUsfOptions,
  type SessionStorageMode,
  type UsfRawLookupKind,
} from './persist-usf.ts';

export interface UsfAssemblyStats {
  resultsWithoutCall: number;
  textOnResultMessage: number;
  runsWithoutCall: number;
  emptyContent: number;
  notATime: number;
  partsJoined: number;
}

export interface UsfMainTailCheckpoint {
  readonly hasExplicitParents: boolean;
  readonly uuidToItemId: Readonly<Record<string, string>>;
  readonly tail: UsfStreamTailState;
  readonly activeCwd?: string;
}

export interface AssembledUsfSession {
  readonly session: UsfSession;
  readonly workspace?: UsfWorkspace;
  readonly source_ref?: string;
  readonly parent?: UsfOriginParent;
  readonly stats: UsfAssemblyStats;
  readonly joined: string[];
  readonly detached: boolean;
  readonly tailCheckpoint?: UsfMainTailCheckpoint;
}

export interface UsfAssembly {
  readonly sessions: AssembledUsfSession[];
  readonly duplicateMessages: number;
  readonly notCarried: Record<string, number>;
}

export type UsfListedRecord = MessageRecord | ToolCallRecord | ToolResultRecord | SummaryRecord;
type ListedRecord = UsfListedRecord;

export interface UsfRawUsageAccumulator {
  input?: number;
  cached?: number;
  output?: number;
  reasoning?: number;
}

export type UsfStreamTailState =
  | {
      readonly kind: 'assistant';
      readonly callId: string | null;
      readonly itemId: string;
      readonly selfUuids: readonly string[];
      readonly pureReasoning: boolean;
      readonly visibility: string;
      readonly rawUsage: UsfRawUsageAccumulator;
    }
  | {
      readonly kind: 'user';
      readonly itemId: string;
      readonly lastRawUuid: string;
      readonly at?: string;
      readonly state?: UsfState;
    }
  | {
      readonly kind: 'other';
    };

export interface BuildUsfItemsOptions {
  readonly top: boolean;
  readonly agentStarted: boolean;
  readonly initialCwd?: string;
  readonly initialPrevCausalId?: string | null;
  readonly initialCausalCount?: number;
  readonly initialHasExplicitParents?: boolean;
  readonly initialEmittedCausalIdByMsgUuid?: ReadonlyMap<string, string>;
  readonly resolveExternalParentCausalId?: (rawParentUuid: string) => string | undefined;
  readonly resolveSpawnedRuns?: (toolUseId: string) => UsfRun[];
  readonly knownExistingToolCallIds?: ReadonlySet<string>;
  readonly stats?: UsfAssemblyStats;
  readonly joined?: string[];
  readonly mainUuidToItemId?: Map<string, string>;
}

export interface BuildUsfItemsResult {
  readonly items: UsfItem[];
  readonly emittedCausalIdByMsgUuid: Map<string, string>;
  readonly prevCausalId: string | null;
  readonly causalCount: number;
  readonly activeCwd: string | undefined;
  readonly hasExplicitParents: boolean;
  readonly tailState: UsfStreamTailState;
}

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
  parentToolCallId: string | null;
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
      if (ids.has(note.agent_id) && !seen.has(note.agent_id)) {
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
  const parentToolCalls = new Map<string, string>();
  for (const note of notes.values()) {
    if (note.agent_id !== note.session_id) {
      parents.set(note.agent_id, note.session_id);
      if (typeof note.parent_tool_use_id === 'string' && note.parent_tool_use_id.length > 0) {
        parentToolCalls.set(note.agent_id, note.parent_tool_use_id);
      }
    }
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
    parentToolCallId: parentToolCalls.get(id) ?? null,
  }));
  return { sessions, duplicateMessages, notCarried };
}

interface RecordUsageFields {
  readonly input_tokens?: number | null;
  readonly cached_tokens?: number | null;
  readonly output_tokens?: number | null;
  readonly reasoning_tokens?: number | null;
}

function nonNegSafeToken(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function accumulateRawMaxUsage(acc: UsfRawUsageAccumulator, record: RecordUsageFields): void {
  const inTok = nonNegSafeToken(record.input_tokens);
  const cacheTok = nonNegSafeToken(record.cached_tokens);
  const outTok = nonNegSafeToken(record.output_tokens);
  const reasonTok = nonNegSafeToken(record.reasoning_tokens);
  if (inTok !== undefined) acc.input = acc.input === undefined ? inTok : Math.max(acc.input, inTok);
  if (cacheTok !== undefined) acc.cached = acc.cached === undefined ? cacheTok : Math.max(acc.cached, cacheTok);
  if (outTok !== undefined) acc.output = acc.output === undefined ? outTok : Math.max(acc.output, outTok);
  if (reasonTok !== undefined) acc.reasoning = acc.reasoning === undefined ? reasonTok : Math.max(acc.reasoning, reasonTok);
}

export function clampSubsetUsage(
  input: number | undefined,
  cached: number | undefined,
  output: number | undefined,
  reasoning: number | undefined,
): UsfUsage | undefined {
  if (input === undefined && cached === undefined && output === undefined && reasoning === undefined) {
    return undefined;
  }
  const effInput = input ?? cached;
  const effOutput = output ?? reasoning;
  const normCached = cached !== undefined && effInput !== undefined ? Math.min(cached, effInput) : cached;
  const normReasoning = reasoning !== undefined && effOutput !== undefined ? Math.min(reasoning, effOutput) : reasoning;
  return {
    ...(effInput !== undefined ? { input: effInput } : {}),
    ...(normCached !== undefined ? { cached: normCached } : {}),
    ...(effOutput !== undefined ? { output: effOutput } : {}),
    ...(normReasoning !== undefined ? { reasoning: normReasoning } : {}),
  };
}

function usageOf(record: RecordUsageFields): UsfUsage | undefined {
  return clampSubsetUsage(
    nonNegSafeToken(record.input_tokens),
    nonNegSafeToken(record.cached_tokens),
    nonNegSafeToken(record.output_tokens),
    nonNegSafeToken(record.reasoning_tokens),
  );
}

export function stateOf(visibility: string | null | undefined): { state?: UsfState } {
  return visibility === 'inactive' || visibility === 'hidden' ? { state: visibility } : {};
}

export function toContentParts(content: UsfContent): UsfContentPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : [...content];
}

export function usfProjectSlugFromPath(projectPath: string | null | undefined): string | null {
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

export function parseJsonOrRaw(rawJson: string | null | undefined): { value: unknown; raw?: true } {
  if (rawJson == null) return { value: null };
  try {
    return { value: JSON.parse(rawJson) };
  } catch {
    return { value: rawJson, raw: true };
  }
}

export function placeUsfItemByTime(items: UsfItem[], item: UsfItem): void {
  const itemAt = item.at;
  const before = itemAt === undefined
    ? -1
    : items.findIndex((other) => other.at !== undefined && Date.parse(other.at) > Date.parse(itemAt));
  items.splice(before < 0 ? items.length : before, 0, item);
}

export function isPlainUsfAssistantRecord(r: MessageRecord): boolean {
  return (
    r.role === 'assistant'
    && !r.is_meta
    && (r.harness_kind ?? null) === null
    && r.content_type !== 'tool_result'
  );
}

export function buildUsfItemsFromRecords(
  records: readonly ListedRecord[],
  options: BuildUsfItemsOptions,
): BuildUsfItemsResult {
  const stats: UsfAssemblyStats = options.stats ?? {
    resultsWithoutCall: 0,
    textOnResultMessage: 0,
    runsWithoutCall: 0,
    emptyContent: 0,
    notATime: 0,
    partsJoined: 0,
  };
  const joined = options.joined;
  const mainUuidToItemId = options.mainUuidToItemId;
  const { top, agentStarted } = options;
  const time = (value: string | null | undefined): string | undefined => {
    if (value == null) return undefined;
    if (isUsfTime(value)) return value;
    stats.notATime++;
    return undefined;
  };

  const messages = new Map<string, MessageRecord>();
  const results = new Map<string, ToolResultRecord>();
  const brought = new Map<string, ToolResultRecord[]>();
  const calls = new Set<string>(options.knownExistingToolCallIds);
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

  // Antecedent `:think` / `:thinking` blocks (ZCode / Devin) whose parent_uuid points
  // forward to their owning assistant response record.
  const antecedentThinkingOf = new Map<string, MessageRecord[]>();
  const foldedThinkingUuids = new Set<string>();
  for (const record of records) {
    if (record.kind !== 'message' || !isPlainUsfAssistantRecord(record) || record.content_type !== 'thinking') {
      continue;
    }
    if (typeof record.parent_uuid !== 'string') continue;
    const target = messages.get(record.parent_uuid);
    if (
      !target
      || !isPlainUsfAssistantRecord(target)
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

  const hasExplicitParents =
    Boolean(options.initialHasExplicitParents)
    || records.some((r) => r.kind === 'message' && r.parent_uuid !== null);
  const emittedCausalIdByMsgUuid = new Map<string, string>(options.initialEmittedCausalIdByMsgUuid);
  let prevCausalId: string | null = options.initialPrevCausalId ?? null;
  let causalCount = options.initialCausalCount ?? 0;
  let activeCwd: string | undefined = options.initialCwd;
  let tailState: UsfStreamTailState = { kind: 'other' };

  const resolveCausalTargetId = (
    rawParentUuid: string | null,
    selfUuids: ReadonlySet<string>,
  ): string | null | undefined => {
    if (rawParentUuid === null) return null;
    const seen = new Set<string>(selfUuids);
    let cursor: string | null = rawParentUuid;
    while (cursor !== null) {
      if (seen.has(cursor)) return undefined;
      seen.add(cursor);
      const mapped = emittedCausalIdByMsgUuid.get(cursor);
      if (mapped !== undefined) return mapped;
      const rawMsg = messages.get(cursor);
      if (rawMsg) {
        cursor = rawMsg.parent_uuid;
        continue;
      }
      const ext = options.resolveExternalParentCausalId?.(cursor);
      if (ext !== undefined) return ext;
      return undefined;
    }
    return null;
  };

  const resolveParentTarget = (rawParentUuid: string | null, selfUuids: ReadonlySet<string>): string | null | undefined => {
    if (!hasExplicitParents) return undefined;
    const resolved = resolveCausalTargetId(rawParentUuid, selfUuids);
    if (resolved === undefined) return undefined;
    if (resolved === null) return causalCount === 0 ? undefined : null;
    return resolved === prevCausalId ? undefined : resolved;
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
    const childRuns = options.resolveSpawnedRuns?.(record.id) ?? [];
    const resAt = result ? time(messages.get(result.message_uuid)?.timestamp) : undefined;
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
        const selfSet = new Set([record.uuid]);
        if (text.trim() && !carried.some((r) => (r.content ?? '').trim() === text.trim())) {
          if (carried.length) stats.textOnResultMessage++;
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
          if (top) mainUuidToItemId?.set(record.uuid, sysItem.id);
          prevCausalId = sysItem.id;
          causalCount++;
        } else {
          const forwarded = resolveCausalTargetId(record.parent_uuid, selfSet);
          if (typeof forwarded === 'string') {
            emittedCausalIdByMsgUuid.set(record.uuid, forwarded);
          }
        }
        lastUser = null;
        tailState = { kind: 'other' };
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
          joined?.push(record.uuid);
          emittedCausalIdByMsgUuid.set(record.uuid, lastUser.item.id);
          if (top) mainUuidToItemId?.set(record.uuid, lastUser.item.id);
          stats.partsJoined++;
          tailState = {
            kind: 'user',
            itemId: lastUser.item.id,
            lastRawUuid: lastUser.uuid,
            ...(lastUser.item.at ? { at: lastUser.item.at } : {}),
            ...(lastUser.item.state ? { state: lastUser.item.state } : {}),
          };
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
          if (top) mainUuidToItemId?.set(record.uuid, userItem.id);
          prevCausalId = userItem.id;
          causalCount++;
          lastUser = { item: userItem, uuid: record.uuid };
          tailState = {
            kind: 'user',
            itemId: userItem.id,
            lastRawUuid: record.uuid,
            ...(userItem.at ? { at: userItem.at } : {}),
            ...(userItem.state ? { state: userItem.state } : {}),
          };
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
          if (top) mainUuidToItemId?.set(record.uuid, sysItem.id);
          prevCausalId = sysItem.id;
          causalCount++;
          lastUser = null;
          tailState = { kind: 'other' };
        }
      } else if (isPlainUsfAssistantRecord(record)) {
        // Group consecutive plain assistant records sharing a non-empty `call_id`
        // and matching `visibility`, plus any attached antecedent `:think` records.
        const group: MessageRecord[] = [record];
        const callId = typeof record.call_id === 'string' && record.call_id.length > 0 ? record.call_id : null;
        if (callId !== null) {
          while (idx + 1 < records.length) {
            let probe = idx + 1;
            while (
              probe < records.length
              && records[probe].kind === 'tool_call'
              && messages.has((records[probe] as ToolCallRecord).message_uuid)
            ) {
              probe++;
            }
            if (probe >= records.length) break;
            const nextRec = records[probe];
            if (
              nextRec.kind === 'message'
              && !foldedThinkingUuids.has(nextRec.uuid)
              && isPlainUsfAssistantRecord(nextRec)
              && nextRec.call_id === callId
              && nextRec.visibility === record.visibility
            ) {
              group.push(nextRec);
              idx = probe;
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
        const groupHasNonEmptySibling = group.length > 1
          && group.some((other) => other.content_type !== 'thinking' || Boolean(other.text) || (callsOf.get(other.uuid)?.length ?? 0) > 0);
        for (const g of group) {
          const antecedentThinking = antecedentThinkingOf.get(g.uuid) ?? [];
          for (const th of antecedentThinking) {
            hasToolOrReasoning = true;
            partsOut.push({ type: 'reasoning', text: th.text ?? '' });
          }
          const gCalls = callsOf.get(g.uuid) ?? [];
          if (g.content_type === 'thinking') {
            if (!g.text && gCalls.length === 0 && antecedentThinking.length === 0 && groupHasNonEmptySibling) {
              continue;
            }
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
        const rawUsageAcc: UsfRawUsageAccumulator = {};
        for (const r of allRecordsForCall) accumulateRawMaxUsage(rawUsageAcc, r);
        const usage = clampSubsetUsage(
          rawUsageAcc.input,
          rawUsageAcc.cached,
          rawUsageAcc.output,
          rawUsageAcc.reasoning,
        );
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
          if (top) mainUuidToItemId?.set(uid, assistantItem.id);
        }
        prevCausalId = assistantItem.id;
        causalCount++;
        lastUser = null;
        tailState = {
          kind: 'assistant',
          callId,
          itemId: assistantItem.id,
          selfUuids: [...selfUuids],
          pureReasoning: allRecordsForCall.every((r) => r.content_type === 'thinking') && !group.some((g) => (callsOf.get(g.uuid)?.length ?? 0) > 0),
          visibility: primary.visibility ?? 'visible',
          rawUsage: rawUsageAcc,
        };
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
        if (top) mainUuidToItemId?.set(record.uuid, sysItem.id);
        prevCausalId = sysItem.id;
        causalCount++;
        lastUser = null;
        tailState = { kind: 'other' };
      }

      // Orphan tool results attached to a carrier message whose call record is missing.
      const msgAt = recordAt;
      const msgState = stateOf(record.visibility).state;
      for (const res of carried) {
        if (calls.has(res.tool_use_id)) continue;
        stats.resultsWithoutCall++;
        items.push({
          type: 'tool_result',
          id: res.tool_use_id,
          ...(msgAt ? { at: msgAt } : {}),
          ...(msgState ? { state: msgState } : {}),
          ...(res.is_error ? { error: true as const } : {}),
          ...(res.file_path ? { file: res.file_path } : {}),
          content: res.content ?? '',
        });
        tailState = { kind: 'other' };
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
        tailState = { kind: 'other' };
      }
    } else if (
      record.kind === 'tool_result'
      && !messages.has(record.message_uuid)
      && !calls.has(record.tool_use_id)
    ) {
      stats.resultsWithoutCall++;
      items.push({
        type: 'tool_result',
        id: record.tool_use_id,
        ...(record.is_error ? { error: true as const } : {}),
        ...(record.file_path ? { file: record.file_path } : {}),
        content: record.content ?? '',
      });
      tailState = { kind: 'other' };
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
      tailState = { kind: 'other' };
    }
  }

  return {
    items,
    emittedCausalIdByMsgUuid,
    prevCausalId,
    causalCount,
    activeCwd,
    hasExplicitParents,
    tailState,
  };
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
  const knownAgentIds = new Set(input.agents.map((a) => a.agentId));
  const agentOwner = (agent: AgentRecords): string => {
    const parentAgentId = agent.note?.parent_agent_id;
    if (parentAgentId && parentAgentId !== agent.agentId && knownAgentIds.has(parentAgentId)) {
      return parentAgentId;
    }
    const noteSessionId = agent.note?.session_id;
    if (
      noteSessionId
      && noteSessionId !== agent.agentId
      && (noteSessionId === input.sessionId || knownAgentIds.has(noteSessionId))
    ) {
      return noteSessionId;
    }
    return input.sessionId;
  };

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

  let topMainBuilt: BuildUsfItemsResult | null = null;

  const buildItems = (
    records: ListedRecord[],
    top: boolean,
    owner: string,
    initialCwd: string | undefined,
  ): UsfItem[] => {
    const built = buildUsfItemsFromRecords(records, {
      top,
      agentStarted,
      initialCwd,
      stats,
      joined,
      mainUuidToItemId,
      resolveSpawnedRuns: (toolUseId) => {
        const childRuns: UsfRun[] = [];
        for (const child of startedBy.get(toolUseId) ?? []) {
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
        return childRuns;
      },
    });
    const items = built.items;
    if (top) {
      topMainBuilt = built;
    }

    const placeUnlinkedAgent = (agent: AgentRecords) => {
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
      placeUsfItemByTime(items, runItem);
    };

    for (const agent of input.agents) {
      if (placed.has(agent.agentId)) continue;
      if (agentOwner(agent) !== owner) continue;
      placeUnlinkedAgent(agent);
    }

    if (top) {
      for (const agent of input.agents) {
        if (placed.has(agent.agentId)) continue;
        placeUnlinkedAgent(agent);
      }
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
        placeUsfItemByTime(items, runItem);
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
    ?? input.agents.flatMap((a) => a.records).find((record): record is MessageRecord => record.kind === 'message')?.source
    ?? input.workflows.flatMap((w) => w.agents.flatMap((a) => a.records)).find((record): record is MessageRecord => record.kind === 'message')?.source
    ?? 'unknown';
  const title = input.record?.title;
  const parent: UsfOriginParent | undefined = input.parent !== null
    ? {
        session_id: input.parent,
        ...(input.parentToolCallId ? { tool_call_id: input.parentToolCallId } : {}),
      }
    : undefined;

  let tailCheckpoint: UsfMainTailCheckpoint | undefined;
  if (topMainBuilt !== null && turns.length > 0) {
    const builtTop: BuildUsfItemsResult = topMainBuilt;
    const openTurn = turns[turns.length - 1]!;
    const openItemIds = new Set(openTurn.items.map((it) => it.id));
    const entries: Array<[string, string]> = [];
    for (const [rawUuid, itemId] of builtTop.emittedCausalIdByMsgUuid) {
      if (openItemIds.has(itemId)) entries.push([rawUuid, itemId]);
    }
    const boundedEntries = entries.length > 256 ? entries.slice(entries.length - 256) : entries;
    tailCheckpoint = {
      hasExplicitParents: builtTop.hasExplicitParents,
      uuidToItemId: Object.fromEntries(boundedEntries),
      tail: builtTop.tailState,
      ...(builtTop.activeCwd !== undefined ? { activeCwd: builtTop.activeCwd } : {}),
    };
  }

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
      ...(parent ? { parent } : {}),
      stats,
      joined,
      detached: false,
      ...(tailCheckpoint ? { tailCheckpoint } : {}),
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
