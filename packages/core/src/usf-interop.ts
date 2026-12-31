// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Runtime-agnostic bidirectional codecs between Obelisk USF v1, Harbor ATIF 1.8
// (`ATIF-v1.8`), and Hugging Face `STS-Format` (`.sts.jsonl`).
//
// Zero `node:*` imports: safe to bundle directly into pure browser apps (such as
// Module 2c `packages/usf-viewer`) as well as Node 22+ CLI and Electron runtimes.

import { canonicalizeUsfJson, computeUsfTurnId, sha256Hex } from './usf-hash.ts';
import {
  USF_SYSTEM_KINDS,
  USF_VERSION,
  isUsfTime,
  normalizeUsfCwd,
  publishedUsf,
  validateUsf,
  type UsfAgentRun,
  type UsfAssistantItem,
  type UsfAssistantPart,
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
  type UsfToolResultValue,
  type UsfTurn,
  type UsfUsage,
  type UsfUserItem,
  type UsfWorkflowRun,
  type UsfWorkspace,
} from './usf-model.ts';

// Browser entry point for USF consumers such as `packages/usf-viewer`: the model,
// published projection, validation and turn hashing come from here rather than
// from the package root, which pulls in `node:sqlite` and `node:zlib`.
export { canonicalizeUsfJson, computeUsfTurnId, sha256Hex } from './usf-hash.ts';
export { USF_SYSTEM_KINDS, USF_VERSION, publishedUsf, validateUsf } from './usf-model.ts';
export type {
  UsfAgentRun,
  UsfAssistantItem,
  UsfAssistantPart,
  UsfBlob,
  UsfContent,
  UsfContentPart,
  UsfEnvelope,
  UsfItem,
  UsfOrigin,
  UsfOrphanToolResultItem,
  UsfProfile,
  UsfRun,
  UsfRunItem,
  UsfSession,
  UsfState,
  UsfSummaryItem,
  UsfSystemItem,
  UsfSystemKind,
  UsfToolCallPart,
  UsfToolResultValue,
  UsfTurn,
  UsfTurnInput,
  UsfUsage,
  UsfUserItem,
  UsfWorkflowRun,
  UsfWorkspace,
} from './usf-model.ts';

export type UsfTraceFormat = 'usf' | 'atif' | 'sts';

export interface TraceImportReport {
  readonly format: UsfTraceFormat;
  readonly warnings: string[];
  /** Distinct dot-paths of external format fields not carried by USF v1 (sorted). */
  readonly droppedFields: string[];
}

export interface ParsedExternalTraces {
  readonly envelopes: UsfEnvelope[];
  readonly report: TraceImportReport;
}

export interface TraceExportOptions {
  /** Defaults to 'published'. */
  readonly profile?: UsfProfile;
}

// ── Harbor ATIF 1.8 public types ──

export type AtifContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly source: { readonly media_type: string; readonly path: string } }
  | { readonly type: 'audio'; readonly source: { readonly media_type: string; readonly path: string } };

export type AtifContent = string | readonly AtifContentPart[];

export interface AtifToolCall {
  readonly tool_call_id: string;
  readonly function_name: string;
  readonly arguments: Record<string, unknown>;
}

export interface AtifSubagentTrajectoryRef {
  readonly trajectory_id: string;
  readonly session_id?: string;
}

export interface AtifObservationResult {
  readonly source_call_id?: string;
  readonly content: AtifContent;
  readonly subagent_trajectory_ref?: readonly AtifSubagentTrajectoryRef[];
}

export interface AtifObservation {
  readonly results: readonly AtifObservationResult[];
}

export interface AtifStepMetrics {
  readonly prompt_tokens?: number;
  readonly cached_tokens?: number;
  readonly completion_tokens?: number;
}

export interface AtifStep {
  readonly step_id: number;
  readonly timestamp?: string;
  readonly source: 'user' | 'agent' | 'system';
  readonly message: AtifContent;
  readonly model_name?: string;
  readonly reasoning_content?: string;
  readonly tool_calls?: readonly AtifToolCall[];
  readonly observation?: AtifObservation;
  readonly metrics?: AtifStepMetrics;
  readonly extra?: Record<string, unknown>;
}

export interface AtifAgent {
  readonly name: string;
  readonly version?: string;
  readonly model_name?: string;
  readonly extra?: Record<string, unknown>;
}

export interface AtifFinalMetrics {
  readonly total_prompt_tokens?: number;
  readonly total_completion_tokens?: number;
  readonly total_cached_tokens?: number;
  readonly total_steps: number;
}

export interface AtifTrajectory {
  readonly schema_version: 'ATIF-v1.8';
  readonly session_id: string;
  readonly trajectory_id?: string;
  readonly agent: AtifAgent;
  readonly steps: AtifStep[];
  readonly subagent_trajectories?: AtifTrajectory[];
  readonly final_metrics: AtifFinalMetrics;
  readonly extra?: Record<string, unknown>;
}

// ── Hugging Face STS-Format public types ──

export interface HfStsToolCall {
  readonly id: string;
  readonly type?: 'function';
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export interface HfStsMessage {
  readonly id?: string;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
  readonly name?: string;
  readonly reasoningContent?: string;
  readonly toolCalls?: readonly HfStsToolCall[];
  readonly toolCallId?: string;
  readonly isError?: boolean;
  readonly timestamp?: number;
  readonly model?: string;
  readonly usage?: UsfUsage;
  readonly usfMeta?: Record<string, unknown>;
}

export interface HfStsSubtrace {
  readonly id: string;
  readonly kind: 'agent' | 'workflow';
  readonly parentToolCallId?: string;
  readonly detachedItemId?: string;
  readonly detachedAt?: string;
  readonly detachedState?: UsfState;
  readonly name?: string;
  readonly label?: string;
  readonly description?: string;
  readonly phase?: string;
  readonly model?: string;
  readonly status?: string;
  readonly durationMs?: number;
  readonly tokens?: number;
  readonly toolCallsCount?: number;
  readonly at?: string;
  readonly taskId?: string;
  readonly script?: string;
  readonly result?: unknown;
  readonly messages?: HfStsMessage[];
  readonly agents?: HfStsSubtrace[];
}

export interface HfStsSessionLine {
  readonly type: 'session';
  readonly harness: string;
  readonly id: string;
  readonly name?: string;
  readonly harnessVersion?: string;
  readonly startedBy?: 'agent';
  readonly workspace?: UsfWorkspace;
  readonly origin?: UsfOrigin;
  readonly turns?: readonly { readonly leadItemId: string; readonly durationMs: number }[];
  readonly subtraces?: readonly HfStsSubtrace[];
}

export interface HfStsMessageLine {
  readonly type: 'message';
  readonly message: HfStsMessage;
}

export type HfStsLine = HfStsSessionLine | HfStsMessageLine;

const UTF8_ENCODER = new TextEncoder();
const USF_FILE_TOKEN_RE = /^\[usf-file:([^:\]]+):sha256:([0-9a-f]{64})\?bytes=(\d+)\]$/;
const SHA256_URI_RE = /^sha256:([0-9a-f]{64})(?:\?bytes=(\d+))?$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeTimestampToRfc3339(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (isUsfTime(trimmed)) return trimmed;
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
    return undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Values below 1e11 are treated as Unix seconds; >= 1e11 as epoch milliseconds.
    const ms = Math.abs(value) < 1e11 ? Math.round(value * 1000) : Math.round(value);
    const iso = new Date(ms).toISOString();
    return isUsfTime(iso) ? iso : undefined;
  }
  return undefined;
}

function toConcreteEnvelope(input: UsfEnvelope | UsfSession): {
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: UsfSession;
} {
  if (isPlainObject(input) && isPlainObject(input.session)) {
    const env = input as UsfEnvelope;
    const turns: UsfTurn[] = env.session.turns.map((turn, idx) => {
      if ('ref' in turn && !('items' in turn)) {
        throw new Error(
          `Cannot export USF session "${env.session.id}" with unresolved turn reference "${turn.ref}" at turns[${idx}]`,
        );
      }
      return turn as UsfTurn;
    });
    return {
      ...(env.origin ? { origin: env.origin } : {}),
      ...(env.workspace ? { workspace: env.workspace } : {}),
      session: {
        ...env.session,
        turns,
      },
    };
  }
  return { session: input as UsfSession };
}

function prepareForProfile(
  input: UsfEnvelope | UsfSession,
  profile: UsfProfile,
): {
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: UsfSession;
} {
  const concrete = toConcreteEnvelope(input);
  if (profile === 'local') {
    return concrete;
  }
  const pubSession = publishedUsf(concrete.session);
  const ws = concrete.workspace;
  const pubWorkspace: UsfWorkspace | undefined = ws
    && (ws.project !== undefined || ws.repo !== undefined || ws.branch !== undefined)
    ? {
        ...(ws.project !== undefined ? { project: ws.project } : {}),
        ...(ws.repo !== undefined ? { repo: ws.repo } : {}),
        ...(ws.branch !== undefined ? { branch: ws.branch } : {}),
      }
    : undefined;
  return {
    ...(pubWorkspace ? { workspace: pubWorkspace } : {}),
    session: pubSession,
  };
}

function sanitizeWorkspace(value: unknown): UsfWorkspace | undefined {
  if (!isPlainObject(value)) return undefined;
  const project = typeof value.project === 'string' && value.project ? value.project : undefined;
  const repo = typeof value.repo === 'string' && value.repo ? value.repo : undefined;
  const rawCwd = typeof value.cwd === 'string' && value.cwd ? (normalizeUsfCwd(value.cwd) ?? value.cwd) : undefined;
  const branch = typeof value.branch === 'string' && value.branch ? value.branch : undefined;
  if (!project && !repo && !rawCwd && !branch) return undefined;
  return {
    ...(project ? { project } : {}),
    ...(repo ? { repo } : {}),
    ...(rawCwd ? { cwd: rawCwd } : {}),
    ...(branch ? { branch } : {}),
  };
}

function sanitizeOriginParent(value: unknown): UsfOriginParent | undefined {
  if (!isPlainObject(value) || typeof value.session_id !== 'string' || !value.session_id) return undefined;
  const toolCallId = typeof value.tool_call_id === 'string' && value.tool_call_id ? value.tool_call_id : undefined;
  return {
    session_id: value.session_id,
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
  };
}

function validateStrictUsfOriginParent(value: unknown): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new Error('Invalid USF envelope.origin.parent: must be an object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'session_id' && key !== 'tool_call_id') {
      throw new Error(`Invalid USF envelope.origin.parent: unknown field "${key}"`);
    }
  }
  if (typeof value.session_id !== 'string' || value.session_id.length === 0) {
    throw new Error('Invalid USF envelope.origin.parent: "session_id" must be non-empty text');
  }
  if (Object.hasOwn(value, 'tool_call_id') && value.tool_call_id !== undefined) {
    if (typeof value.tool_call_id !== 'string' || value.tool_call_id.length === 0) {
      throw new Error('Invalid USF envelope.origin.parent: "tool_call_id" must be non-empty text');
    }
  }
}

function sanitizeOrigin(value: unknown): UsfOrigin | undefined {
  if (!isPlainObject(value) || typeof value.machine_id !== 'string' || !value.machine_id) return undefined;
  const parent = sanitizeOriginParent(value.parent);
  return {
    machine_id: value.machine_id,
    ...(typeof value.machine_name === 'string' && value.machine_name ? { machine_name: value.machine_name } : {}),
    ...(typeof value.source_ref === 'string' && value.source_ref ? { source_ref: value.source_ref } : {}),
    ...(parent ? { parent } : {}),
  };
}

function nonNegSafeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  return undefined;
}

function sanitizeUsage(value: unknown, warnings?: string[]): UsfUsage | undefined {
  if (!isPlainObject(value)) return undefined;
  const promptDetails = isPlainObject(value.prompt_tokens_details)
    ? value.prompt_tokens_details
    : isPlainObject(value.input_tokens_details)
      ? value.input_tokens_details
      : undefined;
  const completionDetails = isPlainObject(value.completion_tokens_details)
    ? value.completion_tokens_details
    : isPlainObject(value.output_tokens_details)
      ? value.output_tokens_details
      : undefined;

  let input = nonNegSafeInt(value.input ?? value.prompt_tokens ?? value.input_tokens);
  const cached = nonNegSafeInt(
    value.cached
      ?? value.cached_tokens
      ?? value.cache_read_input_tokens
      ?? promptDetails?.cached_tokens,
  );
  let output = nonNegSafeInt(value.output ?? value.completion_tokens ?? value.output_tokens);
  const reasoning = nonNegSafeInt(
    value.reasoning
      ?? value.reasoning_tokens
      ?? value.reasoning_output_tokens
      ?? value.thinking_tokens
      ?? completionDetails?.reasoning_tokens
      ?? completionDetails?.thinking_tokens,
  );

  if (input === undefined && cached === undefined && output === undefined && reasoning === undefined) {
    return undefined;
  }
  if (input === undefined && cached !== undefined) {
    input = cached;
  } else if (input !== undefined && cached !== undefined && cached > input) {
    warnings?.push(
      `Normalized split input usage (input=${input} + cached=${cached} -> input=${input + cached}) to satisfy USF subset invariant`,
    );
    input += cached;
  }
  if (output === undefined && reasoning !== undefined) {
    output = reasoning;
  } else if (output !== undefined && reasoning !== undefined && reasoning > output) {
    warnings?.push(
      `Normalized split output usage (output=${output} + reasoning=${reasoning} -> output=${output + reasoning}) to satisfy USF subset invariant`,
    );
    output += reasoning;
  }
  return {
    ...(input !== undefined ? { input } : {}),
    ...(cached !== undefined ? { cached } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
  };
}

function encodeUsfFileToken(mediaType: string, sha256: string, bytes: number): string {
  return `[usf-file:${mediaType}:sha256:${sha256}?bytes=${bytes}]`;
}

function flattenContentToText(content: UsfContent): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'image') return `[image:${part.media_type} sha256:${part.blob.sha256} bytes:${part.blob.bytes}]`;
      return encodeUsfFileToken(part.media_type, part.blob.sha256, part.blob.bytes);
    })
    .join('\n');
}

function toAtifContent(content: UsfContent): AtifContent {
  if (typeof content === 'string') return content;
  return content.map((part): AtifContentPart => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    const uri = `sha256:${part.blob.sha256}?bytes=${part.blob.bytes}`;
    if (part.type === 'image') {
      return { type: 'image', source: { media_type: part.media_type, path: uri } };
    }
    if (part.media_type.startsWith('audio/')) {
      return { type: 'audio', source: { media_type: part.media_type, path: uri } };
    }
    return { type: 'text', text: encodeUsfFileToken(part.media_type, part.blob.sha256, part.blob.bytes) };
  });
}

function fromAtifContent(raw: unknown, warnings: string[]): UsfContent {
  if (typeof raw === 'string') {
    const fileMatch = USF_FILE_TOKEN_RE.exec(raw);
    if (fileMatch) {
      return [
        {
          type: 'file',
          media_type: fileMatch[1],
          blob: { sha256: fileMatch[2].toLowerCase(), bytes: Number(fileMatch[3]) },
        },
      ];
    }
    return raw;
  }
  if (!Array.isArray(raw)) {
    return raw == null ? '' : String(raw);
  }
  if (raw.length === 0) return '';
  const parts: UsfContentPart[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      parts.push({ type: 'text', text: String(entry ?? '') });
      continue;
    }
    if (entry.type === 'text') {
      const text = typeof entry.text === 'string' ? entry.text : '';
      const fileMatch = USF_FILE_TOKEN_RE.exec(text);
      if (fileMatch) {
        parts.push({
          type: 'file',
          media_type: fileMatch[1],
          blob: { sha256: fileMatch[2].toLowerCase(), bytes: Number(fileMatch[3]) },
        });
      } else {
        parts.push({ type: 'text', text });
      }
    } else if (entry.type === 'image' || entry.type === 'audio') {
      const source = isPlainObject(entry.source) ? entry.source : {};
      const mediaType = typeof source.media_type === 'string' && source.media_type
        ? source.media_type
        : (entry.type === 'audio' ? 'audio/unknown' : 'image/unknown');
      const rawPath = typeof source.path === 'string' ? source.path : '';
      const shaMatch = SHA256_URI_RE.exec(rawPath);
      let sha256: string;
      let bytes: number;
      if (shaMatch) {
        sha256 = shaMatch[1].toLowerCase();
        bytes = shaMatch[2] !== undefined ? Number(shaMatch[2]) : 0;
      } else {
        sha256 = sha256Hex(rawPath);
        bytes = UTF8_ENCODER.encode(rawPath).length;
        warnings.push(
          `ATIF ${entry.type} source.path "${rawPath}" is not a sha256 URI; derived deterministic path digest ${sha256.slice(0, 12)}`,
        );
      }
      parts.push({
        type: entry.type === 'image' ? 'image' : 'file',
        media_type: mediaType,
        blob: { sha256, bytes: Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0 },
      });
    } else {
      parts.push({ type: 'text', text: JSON.stringify(entry) });
    }
  }
  return parts;
}

function firstAssistantModel(items: readonly UsfItem[]): string | undefined {
  for (const item of items) {
    if (item.type === 'assistant' && item.model) return item.model;
  }
  return undefined;
}

function allocateUniqueId(preferred: string, used: Set<string>, fallbackPrefix: string): string {
  const base = preferred.trim().length > 0 ? preferred : `${fallbackPrefix}_${used.size + 1}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = 2;
  while (used.has(`${base}_dup${suffix}`)) suffix++;
  const candidate = `${base}_dup${suffix}`;
  used.add(candidate);
  return candidate;
}

/**
 * Normalize items & turn boundaries so imported sessions strictly conform to USF v1:
 * - Globally unique `item.id` and `tool_call.id` across main items and all recursive runs.
 * - Subagent runs and `started_by: 'agent'` sessions contain no `'user'` items.
 * - Turn boundaries obey `turns[1..N-1]` starting with an active `'user'` item (`!item.state`)
 *   and at most one active `'user'` item per turn.
 */
function finalizeImportedSession(
  rawSession: {
    readonly id: string;
    readonly harness: { readonly name: string; readonly version?: string };
    readonly title?: string;
    readonly started_by?: 'agent';
    readonly flatItems: readonly UsfItem[];
    readonly durationByLeadId: ReadonlyMap<string, number>;
    readonly turnGroupByItemIdx?: readonly number[];
    readonly durationByTurnGroup?: ReadonlyMap<number, number>;
  },
  warnings: string[],
): UsfSession {
  const usedIds = new Set<string>();
  const agentStarted = rawSession.started_by === 'agent';

  const sanitizeRun = (run: UsfRun): UsfRun => {
    if (run.kind === 'agent') {
      return {
        ...run,
        id: run.id || `agent_${usedIds.size + 1}`,
        items: sanitizeItems(run.items, false),
      };
    }
    return {
      ...run,
      id: run.id || `workflow_${usedIds.size + 1}`,
      agents: run.agents.map((ag) => ({
        ...ag,
        id: ag.id || `wf_agent_${usedIds.size + 1}`,
        items: sanitizeItems(ag.items, false),
      })),
    };
  };

  const sanitizeItems = (items: readonly UsfItem[], allowUser: boolean): UsfItem[] => {
    const out: UsfItem[] = [];
    for (const item of items) {
      const nextId = allocateUniqueId(item.id, usedIds, item.type);
      if (nextId !== item.id) {
        warnings.push(`Disambiguated duplicate USF item id "${item.id}" -> "${nextId}"`);
      }

      if (item.type === 'user') {
        if (!allowUser) {
          const converted: UsfSystemItem = {
            type: 'system',
            id: nextId,
            ...(item.at ? { at: item.at } : {}),
            ...(item.parent !== undefined ? { parent: item.parent } : {}),
            ...(item.state ? { state: item.state } : {}),
            ...(item.cwd ? { cwd: item.cwd } : {}),
            kind: 'task',
            content: item.content,
          };
          out.push(converted);
        } else {
          out.push({ ...item, id: nextId });
        }
      } else if (item.type === 'assistant') {
        if (typeof item.content === 'string') {
          out.push({ ...item, id: nextId });
        } else {
          const nextParts: UsfAssistantPart[] = item.content.map((part) => {
            if (part.type !== 'tool_call') return part;
            const tcId = allocateUniqueId(part.id, usedIds, 'call');
            if (tcId !== part.id) {
              warnings.push(`Disambiguated duplicate tool_call id "${part.id}" -> "${tcId}"`);
            }
            return {
              ...part,
              id: tcId,
              ...(part.runs && part.runs.length > 0
                ? { runs: part.runs.map(sanitizeRun) }
                : {}),
            };
          });
          out.push({
            ...item,
            id: nextId,
            content: nextParts.length > 0 ? nextParts : '',
          });
        }
      } else if (item.type === 'run') {
        out.push({ ...item, id: nextId, run: sanitizeRun(item.run) });
      } else {
        out.push({ ...item, id: nextId });
      }
    }
    return out;
  };

  const cleanMain = sanitizeItems(rawSession.flatItems, !agentStarted);
  const isActiveUser = (it: UsfItem) => it.type === 'user' && !it.state;

  // Attempt to preserve explicit `extra.turn.id` groupings when provided and valid under USF v1.
  let drafts: { items: UsfItem[]; duration_ms?: number }[] | null = null;
  if (
    rawSession.turnGroupByItemIdx
    && rawSession.turnGroupByItemIdx.length === cleanMain.length
    && cleanMain.length > 0
  ) {
    const candidateGroups: { groupId: number; items: UsfItem[]; duration_ms?: number }[] = [];
    for (let i = 0; i < cleanMain.length; i++) {
      const gid = rawSession.turnGroupByItemIdx[i];
      if (candidateGroups.length === 0 || candidateGroups[candidateGroups.length - 1].groupId !== gid) {
        const dur = rawSession.durationByTurnGroup?.get(gid);
        candidateGroups.push({
          groupId: gid,
          items: [cleanMain[i]],
          ...(dur !== undefined ? { duration_ms: dur } : {}),
        });
      } else {
        candidateGroups[candidateGroups.length - 1].items.push(cleanMain[i]);
      }
    }
    const validGrouping = candidateGroups.every((grp, tIdx) => {
      const activeIdxs = grp.items
        .map((it, idx) => (isActiveUser(it) ? idx : -1))
        .filter((idx) => idx >= 0);
      if (activeIdxs.length > 1) return false;
      if (tIdx > 0 && activeIdxs[0] !== 0) return false;
      return true;
    });
    if (validGrouping) {
      drafts = candidateGroups.map(({ items: grpItems, duration_ms }) => ({
        items: grpItems,
        ...(duration_ms !== undefined ? { duration_ms } : {}),
      }));
    }
  }

  if (drafts === null) {
    drafts = [];
    for (const item of cleanMain) {
      if (isActiveUser(item) && !(drafts.length === 1 && !drafts[0].items.some(isActiveUser))) {
        drafts.push({ items: [] });
      }
      if (drafts.length === 0) drafts.push({ items: [] });
      drafts[drafts.length - 1].items.push(item);
    }
  }

  const turns: UsfTurn[] = drafts.map((draft) => {
    let dur = draft.duration_ms;
    if (dur === undefined) {
      for (const it of draft.items) {
        const d = rawSession.durationByLeadId.get(it.id);
        if (d !== undefined) {
          dur = d;
          break;
        }
      }
    }
    const turnBody = dur !== undefined ? { duration_ms: dur, items: draft.items } : { items: draft.items };
    return {
      id: computeUsfTurnId(turnBody, 'local'),
      ...(dur !== undefined ? { duration_ms: dur } : {}),
      items: draft.items,
    };
  });

  return {
    usf: USF_VERSION,
    id: rawSession.id,
    harness: {
      name: rawSession.harness.name,
      ...(rawSession.harness.version ? { version: rawSession.harness.version } : {}),
    },
    ...(rawSession.title !== undefined && rawSession.title.length > 0 ? { title: rawSession.title } : {}),
    ...(agentStarted ? { started_by: 'agent' as const } : {}),
    turns,
  };
}

// ── 1. Harbor ATIF 1.8 Codec ──

interface SerializedEmptyAgentMeta {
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
}

interface SerializedWorkflowMeta {
  readonly id: string;
  readonly at?: string;
  readonly name?: string;
  readonly task_id?: string;
  readonly script?: string;
  readonly result?: unknown;
  readonly status?: string;
  readonly duration_ms?: number;
  readonly tokens?: number;
  readonly agent_entries: readonly (
    | { readonly kind: 'ref'; readonly trajectory_id: string }
    | { readonly kind: 'empty'; readonly meta: SerializedEmptyAgentMeta }
  )[];
}

function serializeAgentMeta(run: UsfAgentRun): SerializedEmptyAgentMeta {
  return {
    id: run.id,
    ...(run.name ? { name: run.name } : {}),
    ...(run.label ? { label: run.label } : {}),
    ...(run.description ? { description: run.description } : {}),
    ...(run.phase ? { phase: run.phase } : {}),
    ...(run.model ? { model: run.model } : {}),
    ...(run.status ? { status: run.status } : {}),
    ...(run.duration_ms !== undefined ? { duration_ms: run.duration_ms } : {}),
    ...(run.tokens !== undefined ? { tokens: run.tokens } : {}),
    ...(run.tool_calls !== undefined ? { tool_calls: run.tool_calls } : {}),
  };
}

function buildAtifTrajectoryFromItems(params: {
  readonly sessionId: string;
  readonly trajectoryId?: string;
  readonly harnessName: string;
  readonly harnessVersion?: string;
  readonly explicitModel?: string;
  readonly turns: readonly { readonly id?: string; readonly duration_ms?: number; readonly items: readonly UsfItem[] }[];
  readonly profile: UsfProfile;
  readonly rootExtra?: Record<string, unknown>;
  readonly usedTrajectoryIds: Set<string>;
  readonly rootSubagentTrajectories: AtifTrajectory[];
  readonly isRoot: boolean;
}): AtifTrajectory | null {
  const steps: AtifStep[] = [];

  let totalPromptTokens = 0;
  let hasPromptTokens = false;
  let totalCachedTokens = 0;
  let hasCachedTokens = false;
  let totalCompletionTokens = 0;
  let hasCompletionTokens = false;
  let totalReasoningTokens = 0;
  let hasReasoningTokens = false;

  const exportAgentRun = (agentRun: UsfAgentRun): string | null => {
    const trajId = allocateUniqueId(agentRun.id, params.usedTrajectoryIds, 'subagent');
    const subTraj = buildAtifTrajectoryFromItems({
      sessionId: params.sessionId,
      trajectoryId: trajId,
      harnessName: agentRun.name ?? params.harnessName,
      explicitModel: agentRun.model ?? firstAssistantModel(agentRun.items),
      turns: [{ items: agentRun.items }],
      profile: params.profile,
      rootExtra: { usf_agent_run: serializeAgentMeta(agentRun) },
      usedTrajectoryIds: params.usedTrajectoryIds,
      rootSubagentTrajectories: params.rootSubagentTrajectories,
      isRoot: false,
    });
    if (subTraj === null) return null;
    params.rootSubagentTrajectories.push(subTraj);
    return trajId;
  };

  for (const turn of params.turns) {
    const turnMeta = turn.id
      ? { id: turn.id, ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}) }
      : undefined;

    for (const item of turn.items) {
      const stepId = steps.length + 1;
      const baseExtra: Record<string, unknown> = {
        item_id: item.id,
        ...(turnMeta ? { turn: turnMeta } : {}),
        ...(params.profile === 'local' && item.state ? { usf_state: item.state } : {}),
      };
      if (
        (item.type === 'user' || item.type === 'assistant' || item.type === 'system')
        && item.parent !== undefined
      ) {
        baseExtra.parent = item.parent;
      }
      if (
        params.profile === 'local'
        && (item.type === 'user' || item.type === 'assistant' || item.type === 'system')
        && item.cwd
      ) {
        baseExtra.usf_cwd = item.cwd;
      }

      if (item.type === 'user') {
        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'user',
          message: toAtifContent(item.content),
          extra: baseExtra,
        });
      } else if (item.type === 'assistant') {
        if (item.skill) baseExtra.skill = item.skill;
        const reasoningChunks: string[] = [];
        const textParts: UsfContentPart[] = [];
        const toolCalls: AtifToolCall[] = [];
        const obsResults: AtifObservationResult[] = [];
        const toolMeta: Record<string, Record<string, unknown>> = {};
        const toolResultsMeta: Record<string, Record<string, unknown>> = {};
        const workflowsByCall: Record<string, SerializedWorkflowMeta[]> = {};
        const emptySubagentsByCall: Record<string, SerializedEmptyAgentMeta[]> = {};
        const runOrderByCall: Record<string, ({ kind: 'agent_ref'; id: string } | { kind: 'empty_agent'; idx: number } | { kind: 'workflow'; idx: number })[]> = {};

        let messageContent: AtifContent;
        if (typeof item.content === 'string') {
          messageContent = item.content;
        } else {
          for (const part of item.content) {
            if (part.type === 'reasoning') {
              reasoningChunks.push(part.text);
            } else if (part.type === 'text') {
              textParts.push(part);
            } else if (part.type === 'tool_call') {
              const args: Record<string, unknown> = (
                !part.raw
                && isPlainObject(part.input)
                && !Object.hasOwn(part.input, '_usf_raw_input')
              )
                ? part.input
                : {
                    _usf_raw_input: part.input,
                    ...(part.raw ? { _usf_unparsed: true } : {}),
                  };

              toolCalls.push({
                tool_call_id: part.id,
                function_name: part.name,
                arguments: args,
              });

              const refs: AtifSubagentTrajectoryRef[] = [];
              if (part.runs && part.runs.length > 0) {
                const orderList: ({ kind: 'agent_ref'; id: string } | { kind: 'empty_agent'; idx: number } | { kind: 'workflow'; idx: number })[] = [];
                for (const r of part.runs) {
                  if (r.kind === 'agent') {
                    const subId = exportAgentRun(r);
                    if (subId !== null) {
                      refs.push({ trajectory_id: subId });
                      orderList.push({ kind: 'agent_ref', id: subId });
                    } else {
                      const list = (emptySubagentsByCall[part.id] ??= []);
                      orderList.push({ kind: 'empty_agent', idx: list.length });
                      list.push(serializeAgentMeta(r));
                    }
                  } else {
                    const agentEntries: SerializedWorkflowMeta['agent_entries'][number][] = [];
                    for (const ag of r.agents) {
                      const subId = exportAgentRun(ag);
                      if (subId !== null) {
                        refs.push({ trajectory_id: subId });
                        agentEntries.push({ kind: 'ref', trajectory_id: subId });
                      } else {
                        agentEntries.push({ kind: 'empty', meta: serializeAgentMeta(ag) });
                      }
                    }
                    const wfList = (workflowsByCall[part.id] ??= []);
                    orderList.push({ kind: 'workflow', idx: wfList.length });
                    wfList.push({
                      id: r.id,
                      ...(r.at ? { at: r.at } : {}),
                      ...(r.name ? { name: r.name } : {}),
                      ...(r.task_id ? { task_id: r.task_id } : {}),
                      ...(r.script !== undefined ? { script: r.script } : {}),
                      ...(r.result !== undefined ? { result: r.result } : {}),
                      ...(r.status ? { status: r.status } : {}),
                      ...(r.duration_ms !== undefined ? { duration_ms: r.duration_ms } : {}),
                      ...(r.tokens !== undefined ? { tokens: r.tokens } : {}),
                      agent_entries: agentEntries,
                    });
                  }
                }
                runOrderByCall[part.id] = orderList;
              }

              const metaEntry: Record<string, unknown> = {};
              if (part.file) metaEntry.file = part.file;
              if (part.skill) metaEntry.skill = true;
              if (part.result === undefined && refs.length > 0) metaEntry.no_result = true;
              if (Object.keys(metaEntry).length > 0) toolMeta[part.id] = metaEntry;

              if (part.result !== undefined || refs.length > 0) {
                obsResults.push({
                  source_call_id: part.id,
                  content: part.result !== undefined ? toAtifContent(part.result.content) : '',
                  ...(refs.length > 0 ? { subagent_trajectory_ref: refs } : {}),
                });
                if (part.result && (part.result.error || part.result.at)) {
                  toolResultsMeta[part.id] = {
                    ...(part.result.error ? { error: true } : {}),
                    ...(part.result.at ? { at: part.result.at } : {}),
                  };
                }
              }
            }
          }
          messageContent = textParts.length === 0
            ? ''
            : textParts.length === 1 && textParts[0].type === 'text'
              ? textParts[0].text
              : toAtifContent(textParts);
        }

        if (Object.keys(toolMeta).length > 0) baseExtra.tool_meta = toolMeta;
        if (Object.keys(toolResultsMeta).length > 0) baseExtra.tool_results = toolResultsMeta;
        if (Object.keys(workflowsByCall).length > 0) baseExtra.workflows = workflowsByCall;
        if (Object.keys(emptySubagentsByCall).length > 0) baseExtra.empty_subagents = emptySubagentsByCall;
        if (Object.keys(runOrderByCall).length > 0) baseExtra.run_order = runOrderByCall;

        let metrics: AtifStepMetrics | undefined;
        if (item.usage) {
          if (item.usage.input !== undefined) {
            totalPromptTokens += item.usage.input;
            hasPromptTokens = true;
          }
          if (item.usage.cached !== undefined) {
            totalCachedTokens += item.usage.cached;
            hasCachedTokens = true;
          }
          if (item.usage.output !== undefined) {
            totalCompletionTokens += item.usage.output;
            hasCompletionTokens = true;
          }
          if (item.usage.reasoning !== undefined) {
            totalReasoningTokens += item.usage.reasoning;
            hasReasoningTokens = true;
            baseExtra.reasoning_tokens = item.usage.reasoning;
          }
          if (
            item.usage.input !== undefined
            || item.usage.cached !== undefined
            || item.usage.output !== undefined
          ) {
            metrics = {
              ...(item.usage.input !== undefined ? { prompt_tokens: item.usage.input } : {}),
              ...(item.usage.cached !== undefined ? { cached_tokens: item.usage.cached } : {}),
              ...(item.usage.output !== undefined ? { completion_tokens: item.usage.output } : {}),
            };
          }
        }

        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'agent',
          message: messageContent,
          ...(item.model ? { model_name: item.model } : {}),
          ...(reasoningChunks.length > 0 ? { reasoning_content: reasoningChunks.join('\n\n') } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          ...(obsResults.length > 0 ? { observation: { results: obsResults } } : {}),
          ...(metrics ? { metrics } : {}),
          extra: baseExtra,
        });
      } else if (item.type === 'system') {
        baseExtra.system_kind = item.kind;
        if (item.meta) baseExtra.meta = true;
        if (item.skill !== undefined) baseExtra.skill = item.skill;
        if (item.model) baseExtra.model = item.model;
        if (item.usage) baseExtra.usage = item.usage;
        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'system',
          message: toAtifContent(item.content),
          extra: baseExtra,
        });
      } else if (item.type === 'summary') {
        baseExtra.context_management = {
          type: 'summary',
          kind: item.kind,
          ...(item.usage ? { usage: item.usage } : {}),
        };
        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'system',
          message: toAtifContent(item.content),
          extra: baseExtra,
        });
      } else if (item.type === 'tool_result') {
        baseExtra.orphan_result = {
          ...(item.error ? { error: true } : {}),
          ...(item.file ? { file: item.file } : {}),
        };
        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'system',
          message: '',
          observation: {
            results: [{ source_call_id: item.id, content: toAtifContent(item.content) }],
          },
          extra: baseExtra,
        });
      } else if (item.type === 'run') {
        const refs: AtifSubagentTrajectoryRef[] = [];
        if (item.run.kind === 'agent') {
          const subId = exportAgentRun(item.run);
          if (subId !== null) {
            refs.push({ trajectory_id: subId });
            baseExtra.detached_run = { kind: 'agent_ref', trajectory_id: subId };
          } else {
            baseExtra.detached_run = { kind: 'empty_agent', meta: serializeAgentMeta(item.run) };
          }
        } else {
          const agentEntries: SerializedWorkflowMeta['agent_entries'][number][] = [];
          for (const ag of item.run.agents) {
            const subId = exportAgentRun(ag);
            if (subId !== null) {
              refs.push({ trajectory_id: subId });
              agentEntries.push({ kind: 'ref', trajectory_id: subId });
            } else {
              agentEntries.push({ kind: 'empty', meta: serializeAgentMeta(ag) });
            }
          }
          const wfMeta: SerializedWorkflowMeta = {
            id: item.run.id,
            ...(item.run.at ? { at: item.run.at } : {}),
            ...(item.run.name ? { name: item.run.name } : {}),
            ...(item.run.task_id ? { task_id: item.run.task_id } : {}),
            ...(item.run.script !== undefined ? { script: item.run.script } : {}),
            ...(item.run.result !== undefined ? { result: item.run.result } : {}),
            ...(item.run.status ? { status: item.run.status } : {}),
            ...(item.run.duration_ms !== undefined ? { duration_ms: item.run.duration_ms } : {}),
            ...(item.run.tokens !== undefined ? { tokens: item.run.tokens } : {}),
            agent_entries: agentEntries,
          };
          baseExtra.detached_run = { kind: 'workflow', workflow: wfMeta };
        }
        steps.push({
          step_id: stepId,
          ...(item.at ? { timestamp: item.at } : {}),
          source: 'agent',
          message: '',
          ...(refs.length > 0
            ? { observation: { results: [{ content: '', subagent_trajectory_ref: refs }] } }
            : {}),
          extra: baseExtra,
        });
      }
    }
  }

  if (steps.length === 0) return null;

  const allItems = params.turns.flatMap((t) => t.items);
  const primaryModel = params.explicitModel ?? firstAssistantModel(allItems);

  const mergedRootExtra: Record<string, unknown> = {
    ...(params.rootExtra ?? {}),
    ...(hasReasoningTokens ? { total_reasoning_tokens: totalReasoningTokens } : {}),
  };

  return {
    schema_version: 'ATIF-v1.8',
    session_id: params.sessionId,
    ...(params.trajectoryId ? { trajectory_id: params.trajectoryId } : {}),
    agent: {
      name: params.harnessName,
      ...(params.harnessVersion ? { version: params.harnessVersion } : {}),
      ...(primaryModel ? { model_name: primaryModel } : {}),
    },
    steps,
    ...(params.isRoot && params.rootSubagentTrajectories.length > 0
      ? { subagent_trajectories: params.rootSubagentTrajectories }
      : {}),
    final_metrics: {
      ...(hasPromptTokens ? { total_prompt_tokens: totalPromptTokens } : {}),
      ...(hasCachedTokens ? { total_cached_tokens: totalCachedTokens } : {}),
      ...(hasCompletionTokens ? { total_completion_tokens: totalCompletionTokens } : {}),
      total_steps: steps.length,
    },
    ...(Object.keys(mergedRootExtra).length > 0 ? { extra: mergedRootExtra } : {}),
  };
}

/** Export a single `UsfEnvelope` or `UsfSession` into a valid Harbor `ATIF-v1.8` trajectory. */
export function toAtif(input: UsfEnvelope | UsfSession, options: TraceExportOptions = {}): AtifTrajectory {
  const profile: UsfProfile = options.profile ?? 'published';
  const prepared = prepareForProfile(input, profile);
  const { session, workspace, origin } = prepared;

  const rootExtra: Record<string, unknown> = {};
  if (session.title) rootExtra.title = session.title;
  if (session.started_by) rootExtra.started_by = session.started_by;
  if (workspace && Object.keys(workspace).length > 0) rootExtra.workspace = workspace;
  if (profile === 'local' && origin) rootExtra.origin = origin;

  const usedTrajectoryIds = new Set<string>();
  const rootSubagentTrajectories: AtifTrajectory[] = [];
  const trajectory = buildAtifTrajectoryFromItems({
    sessionId: session.id,
    harnessName: session.harness.name,
    harnessVersion: session.harness.version,
    turns: session.turns,
    profile,
    rootExtra,
    usedTrajectoryIds,
    rootSubagentTrajectories,
    isRoot: true,
  });

  if (trajectory === null) {
    throw new Error(`Cannot export session "${session.id}" to ATIF-v1.8: trajectory has no exportable steps`);
  }
  return trajectory;
}

const KNOWN_ATIF_ROOT_KEYS = new Set([
  'schema_version', 'session_id', 'trajectory_id', 'agent', 'steps',
  'subagent_trajectories', 'final_metrics', 'extra',
]);
const KNOWN_ATIF_AGENT_KEYS = new Set(['name', 'version', 'model_name', 'extra']);
const KNOWN_ATIF_FINAL_METRICS_KEYS = new Set([
  'total_prompt_tokens', 'total_completion_tokens', 'total_cached_tokens', 'total_steps',
]);
const KNOWN_ATIF_ROOT_EXTRA_KEYS = new Set([
  'title', 'started_by', 'workspace', 'origin', 'usf_agent_run', 'total_reasoning_tokens',
]);
const KNOWN_ATIF_STEP_KEYS = new Set([
  'step_id', 'timestamp', 'source', 'model_name', 'message', 'reasoning_content',
  'tool_calls', 'observation', 'metrics', 'extra',
]);
const KNOWN_ATIF_STEP_METRICS_KEYS = new Set([
  'prompt_tokens', 'cached_tokens', 'completion_tokens', 'reasoning_tokens',
]);
const KNOWN_ATIF_STEP_EXTRA_KEYS = new Set([
  'item_id', 'turn', 'usf_state', 'parent', 'usf_cwd', 'skill', 'tool_meta',
  'tool_results', 'workflows', 'empty_subagents', 'run_order', 'system_kind',
  'meta', 'model', 'usage', 'context_management', 'orphan_result', 'detached_run',
  'reasoning_tokens',
]);

function restoreEmptyAgentMeta(raw: unknown): UsfAgentRun {
  const m = isPlainObject(raw) ? raw : {};
  const tokens = nonNegSafeInt(m.tokens);
  const durationMs = nonNegSafeInt(m.duration_ms);
  const toolCalls = nonNegSafeInt(m.tool_calls);
  return {
    kind: 'agent',
    id: typeof m.id === 'string' && m.id ? m.id : 'subagent',
    ...(typeof m.name === 'string' && m.name ? { name: m.name } : {}),
    ...(typeof m.label === 'string' && m.label ? { label: m.label } : {}),
    ...(typeof m.description === 'string' && m.description ? { description: m.description } : {}),
    ...(typeof m.phase === 'string' && m.phase ? { phase: m.phase } : {}),
    ...(typeof m.model === 'string' && m.model ? { model: m.model } : {}),
    ...(typeof m.status === 'string' && m.status ? { status: m.status } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(toolCalls !== undefined ? { tool_calls: toolCalls } : {}),
    items: [],
  };
}

interface MutableToolCallEntry {
  part: {
    type: 'tool_call';
    id: string;
    name: string;
    input: unknown;
    raw?: true;
    file?: string;
    skill?: true;
    result?: UsfToolResultValue;
    runs?: UsfRun[];
  };
  noResultFlag: boolean;
}

function isAtifMessageEmpty(raw: unknown): boolean {
  if (raw === undefined || raw === '') return true;
  if (Array.isArray(raw)) {
    return raw.every(
      (part) => isPlainObject(part) && part.type === 'text' && (part.text === undefined || part.text === ''),
    );
  }
  return false;
}

function parseAtifTrajectoryItems(
  traj: Record<string, unknown>,
  warnings: string[],
  dropped: Set<string>,
  isRoot: boolean,
  sharedSubTrajMap?: Map<string, Record<string, unknown>>,
  sharedClaimedSubIds?: Set<string>,
): {
  readonly items: UsfItem[];
  readonly durationByLeadId: Map<string, number>;
  readonly turnGroupByItemIdx: number[];
  readonly durationByTurnGroup: Map<number, number>;
} {
  for (const k of Object.keys(traj)) {
    if (!KNOWN_ATIF_ROOT_KEYS.has(k)) dropped.add(isRoot ? k : `subagent_trajectories[].${k}`);
  }
  if (isPlainObject(traj.agent)) {
    for (const k of Object.keys(traj.agent)) {
      if (!KNOWN_ATIF_AGENT_KEYS.has(k)) dropped.add(`agent.${k}`);
    }
    if (isPlainObject(traj.agent.extra)) {
      for (const k of Object.keys(traj.agent.extra)) dropped.add(`agent.extra.${k}`);
    }
  }
  if (isPlainObject(traj.final_metrics)) {
    for (const k of Object.keys(traj.final_metrics)) {
      if (!KNOWN_ATIF_FINAL_METRICS_KEYS.has(k)) dropped.add(`final_metrics.${k}`);
    }
  }
  if (isPlainObject(traj.extra)) {
    for (const k of Object.keys(traj.extra)) {
      if (!KNOWN_ATIF_ROOT_EXTRA_KEYS.has(k)) dropped.add(`extra.${k}`);
    }
  }

  const subTrajMap = sharedSubTrajMap ?? new Map<string, Record<string, unknown>>();
  if (Array.isArray(traj.subagent_trajectories)) {
    for (let sIdx = 0; sIdx < traj.subagent_trajectories.length; sIdx++) {
      const sub = traj.subagent_trajectories[sIdx];
      if (!isPlainObject(sub)) {
        throw new Error(`Invalid ATIF subagent_trajectories[${sIdx}]: expected JSON object`);
      }
      if (!isPlainObject(sub.agent) || typeof sub.agent.name !== 'string' || !sub.agent.name.trim()) {
        throw new Error(`Invalid ATIF subagent_trajectories[${sIdx}]: "agent.name" must be a non-empty string`);
      }
      if (!Array.isArray(sub.steps) || sub.steps.length === 0) {
        throw new Error(`Invalid ATIF subagent_trajectories[${sIdx}]: "steps" must be a non-empty array`);
      }
      const subId = typeof sub.trajectory_id === 'string' && sub.trajectory_id
        ? sub.trajectory_id
        : typeof sub.session_id === 'string' && sub.session_id
          ? sub.session_id
          : `sub_${subTrajMap.size + 1}`;
      subTrajMap.set(subId, sub);
    }
  }
  const claimedSubIds = sharedClaimedSubIds ?? new Set<string>();

  const buildSubAgentRun = (trajId: string): UsfAgentRun | null => {
    const subDoc = subTrajMap.get(trajId);
    if (!subDoc) {
      warnings.push(`Referenced ATIF subagent_trajectory_ref "${trajId}" was not found in subagent_trajectories`);
      return null;
    }
    claimedSubIds.add(trajId);
    const parsedSub = parseAtifTrajectoryItems(subDoc, warnings, dropped, false, subTrajMap, claimedSubIds);
    const subAgent = isPlainObject(subDoc.agent) ? subDoc.agent : {};
    const subExtra = isPlainObject(subDoc.extra) && isPlainObject(subDoc.extra.usf_agent_run)
      ? subDoc.extra.usf_agent_run
      : null;
    if (subExtra) {
      const base = restoreEmptyAgentMeta(subExtra);
      return { ...base, items: parsedSub.items };
    }
    return {
      kind: 'agent',
      id: trajId,
      ...(typeof subAgent.name === 'string' && subAgent.name ? { name: subAgent.name } : {}),
      ...(typeof subAgent.model_name === 'string' && subAgent.model_name ? { model: subAgent.model_name } : {}),
      items: parsedSub.items,
    };
  };

  const restoreWorkflowRun = (wfRaw: Record<string, unknown>): UsfWorkflowRun => {
    const agents: UsfAgentRun[] = [];
    if (Array.isArray(wfRaw.agent_entries)) {
      for (const entry of wfRaw.agent_entries) {
        if (!isPlainObject(entry)) continue;
        if (entry.kind === 'ref' && typeof entry.trajectory_id === 'string') {
          const ag = buildSubAgentRun(entry.trajectory_id);
          if (ag) agents.push(ag);
        } else if (entry.kind === 'empty') {
          agents.push(restoreEmptyAgentMeta(entry.meta));
        }
      }
    }
    const dur = nonNegSafeInt(wfRaw.duration_ms);
    const tok = nonNegSafeInt(wfRaw.tokens);
    const at = normalizeTimestampToRfc3339(wfRaw.at);
    return {
      kind: 'workflow',
      id: typeof wfRaw.id === 'string' && wfRaw.id ? wfRaw.id : 'workflow',
      ...(at ? { at } : {}),
      ...(typeof wfRaw.name === 'string' && wfRaw.name ? { name: wfRaw.name } : {}),
      ...(typeof wfRaw.task_id === 'string' && wfRaw.task_id ? { task_id: wfRaw.task_id } : {}),
      ...(typeof wfRaw.script === 'string' ? { script: wfRaw.script } : {}),
      ...(Object.hasOwn(wfRaw, 'result') ? { result: wfRaw.result } : {}),
      ...(typeof wfRaw.status === 'string' && wfRaw.status ? { status: wfRaw.status } : {}),
      ...(dur !== undefined ? { duration_ms: dur } : {}),
      ...(tok !== undefined ? { tokens: tok } : {}),
      agents,
    };
  };

  const steps = Array.isArray(traj.steps) ? traj.steps : [];
  const items: UsfItem[] = [];
  const durationByLeadId = new Map<string, number>();
  const turnGroupByItemIdx: number[] = [];
  const durationByTurnGroup = new Map<number, number>();
  let currentTurnGroup = 0;
  let lastExplicitTurnKey: string | null = null;
  let hasExplicitTurnGroups = false;
  const recordedTurnIds = new Set<string>();
  const pendingCalls = new Map<string, MutableToolCallEntry>();

  const pushItem = (item: UsfItem) => {
    items.push(item);
    turnGroupByItemIdx.push(currentTurnGroup);
  };

  const stitchOrEmitObservations = (
    obsResults: readonly Record<string, unknown>[],
    at: string | undefined,
    state: UsfState | undefined,
    itemIdPrefix: string,
  ) => {
    for (let u = 0; u < obsResults.length; u++) {
      const res = obsResults[u];
      const callId = typeof res.source_call_id === 'string' ? res.source_call_id : '';
      const target = callId ? pendingCalls.get(callId) : undefined;
      if (target && target.part.result === undefined) {
        target.part.result = {
          ...(at ? { at } : {}),
          content: fromAtifContent(res.content, warnings),
        };
        if (Array.isArray(res.subagent_trajectory_ref)) {
          const subRuns: UsfRun[] = [...(target.part.runs ?? [])];
          for (const ref of res.subagent_trajectory_ref) {
            if (isPlainObject(ref) && typeof ref.trajectory_id === 'string' && !claimedSubIds.has(ref.trajectory_id)) {
              const sub = buildSubAgentRun(ref.trajectory_id);
              if (sub) subRuns.push(sub);
            }
          }
          if (subRuns.length > 0) target.part.runs = subRuns;
        }
      } else {
        const orphanId = callId || `${itemIdPrefix}_obs_${u + 1}`;
        pushItem({
          type: 'tool_result',
          id: orphanId,
          ...(at ? { at } : {}),
          ...(state ? { state } : {}),
          content: fromAtifContent(res.content, warnings),
        });
        if (Array.isArray(res.subagent_trajectory_ref)) {
          for (const ref of res.subagent_trajectory_ref) {
            if (isPlainObject(ref) && typeof ref.trajectory_id === 'string' && !claimedSubIds.has(ref.trajectory_id)) {
              const sub = buildSubAgentRun(ref.trajectory_id);
              if (sub) {
                pushItem({
                  type: 'run',
                  id: `run_${ref.trajectory_id}`,
                  ...(at ? { at } : {}),
                  ...(state ? { state } : {}),
                  run: sub,
                });
              }
            }
          }
        }
      }
    }
  };

  for (let idx = 0; idx < steps.length; idx++) {
    const rawStep = steps[idx];
    if (!isPlainObject(rawStep)) {
      throw new Error(`Invalid ATIF step at index ${idx}: expected object`);
    }
    for (const k of Object.keys(rawStep)) {
      if (!KNOWN_ATIF_STEP_KEYS.has(k)) dropped.add(`steps[].${k}`);
    }
    if (isPlainObject(rawStep.metrics)) {
      for (const k of Object.keys(rawStep.metrics)) {
        if (!KNOWN_ATIF_STEP_METRICS_KEYS.has(k)) dropped.add(`steps[].metrics.${k}`);
      }
    }
    const extra = isPlainObject(rawStep.extra) ? rawStep.extra : {};
    for (const k of Object.keys(extra)) {
      if (!KNOWN_ATIF_STEP_EXTRA_KEYS.has(k)) dropped.add(`steps[].extra.${k}`);
    }

    const stepNum = typeof rawStep.step_id === 'number' ? rawStep.step_id : idx + 1;
    const itemId = typeof extra.item_id === 'string' && extra.item_id ? extra.item_id : `step_${stepNum}`;
    const at = normalizeTimestampToRfc3339(rawStep.timestamp);
    const state: UsfState | undefined =
      extra.usf_state === 'inactive' || extra.usf_state === 'hidden' ? extra.usf_state : undefined;
    const cwd = typeof extra.usf_cwd === 'string' && extra.usf_cwd
      ? (normalizeUsfCwd(extra.usf_cwd) ?? extra.usf_cwd)
      : undefined;
    const hasExplicitParent = Object.hasOwn(extra, 'parent')
      && (extra.parent === null || typeof extra.parent === 'string');
    const parent = hasExplicitParent ? (extra.parent as string | null) : undefined;

    if (isPlainObject(extra.turn) && typeof extra.turn.id === 'string') {
      hasExplicitTurnGroups = true;
      if (lastExplicitTurnKey === null) {
        lastExplicitTurnKey = extra.turn.id;
      } else if (extra.turn.id !== lastExplicitTurnKey) {
        currentTurnGroup++;
        lastExplicitTurnKey = extra.turn.id;
      }
      const dur = nonNegSafeInt(extra.turn.duration_ms);
      if (dur !== undefined && !durationByTurnGroup.has(currentTurnGroup)) {
        durationByTurnGroup.set(currentTurnGroup, dur);
      }
      if (!recordedTurnIds.has(extra.turn.id)) {
        recordedTurnIds.add(extra.turn.id);
        if (dur !== undefined) durationByLeadId.set(itemId, dur);
      }
    }

    const source = rawStep.source;
    const obsResults = isPlainObject(rawStep.observation) && Array.isArray(rawStep.observation.results)
      ? rawStep.observation.results.filter(isPlainObject)
      : [];
    const msgEmpty = isAtifMessageEmpty(rawStep.message);

    // 1. Detached `UsfRunItem` bridge step round-trip
    if (isPlainObject(extra.detached_run)) {
      const det = extra.detached_run;
      let run: UsfRun | null = null;
      if (det.kind === 'agent_ref' && typeof det.trajectory_id === 'string') {
        run = buildSubAgentRun(det.trajectory_id);
      } else if (det.kind === 'empty_agent') {
        run = restoreEmptyAgentMeta(det.meta);
      } else if (det.kind === 'workflow' && isPlainObject(det.workflow)) {
        run = restoreWorkflowRun(det.workflow);
      }
      if (run) {
        const runItem: UsfRunItem = {
          type: 'run',
          id: itemId,
          ...(at ? { at } : {}),
          ...(state ? { state } : {}),
          run,
        };
        pushItem(runItem);
        continue;
      }
    }

    // 2. Orphan tool result step
    if (isPlainObject(extra.orphan_result) && obsResults.length === 1) {
      const orMeta = extra.orphan_result;
      const res0 = obsResults[0];
      const orphanId = typeof res0.source_call_id === 'string' && res0.source_call_id
        ? res0.source_call_id
        : itemId;
      const orphan: UsfOrphanToolResultItem = {
        type: 'tool_result',
        id: orphanId,
        ...(at ? { at } : {}),
        ...(state ? { state } : {}),
        ...(orMeta.error === true ? { error: true as const } : {}),
        ...(typeof orMeta.file === 'string' && orMeta.file ? { file: orMeta.file } : {}),
        content: fromAtifContent(res0.content, warnings),
      };
      pushItem(orphan);
      continue;
    }

    // 3. Summary step
    if (isPlainObject(extra.context_management) && extra.context_management.type === 'summary') {
      const cm = extra.context_management;
      const usage = sanitizeUsage(cm.usage, warnings);
      const sumItem: UsfSummaryItem = {
        type: 'summary',
        id: itemId,
        ...(at ? { at } : {}),
        ...(state ? { state } : {}),
        kind: typeof cm.kind === 'string' && cm.kind ? cm.kind : 'compaction',
        ...(usage ? { usage } : {}),
        content: fromAtifContent(rawStep.message, warnings),
      };
      pushItem(sumItem);
      continue;
    }

    // 4. Cross-step Harbor observation stitching when message is empty:
    if ((source === 'system' || source === 'user') && msgEmpty && obsResults.length > 0 && !extra.system_kind) {
      stitchOrEmitObservations(obsResults, at, state, itemId);
      continue;
    }

    if (source === 'user') {
      // An active user submission opens a new USF turn; prior turn's unanswered calls do not stitch across turns.
      if (!state) {
        pendingCalls.clear();
      }
      const userItem: UsfUserItem = {
        type: 'user',
        id: itemId,
        ...(at ? { at } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(state ? { state } : {}),
        ...(cwd ? { cwd } : {}),
        content: fromAtifContent(rawStep.message, warnings),
      };
      pushItem(userItem);
      if (obsResults.length > 0) {
        stitchOrEmitObservations(obsResults, at, state, itemId);
      }
    } else if (source === 'system') {
      const rawKind = extra.system_kind;
      const sysKind: UsfSystemKind = (USF_SYSTEM_KINDS as readonly unknown[]).includes(rawKind)
        ? (rawKind as UsfSystemKind)
        : 'context';
      const usage = sanitizeUsage(extra.usage, warnings);
      const sysItem: UsfSystemItem = {
        type: 'system',
        id: itemId,
        ...(at ? { at } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(state ? { state } : {}),
        ...(cwd ? { cwd } : {}),
        ...(typeof extra.skill === 'string' ? { skill: extra.skill } : {}),
        kind: sysKind,
        ...(extra.meta === true ? { meta: true as const } : {}),
        ...(typeof extra.model === 'string' && extra.model ? { model: extra.model } : {}),
        ...(usage ? { usage } : {}),
        content: fromAtifContent(rawStep.message, warnings),
      };
      pushItem(sysItem);
      if (obsResults.length > 0) {
        stitchOrEmitObservations(obsResults, at, state, itemId);
      }
    } else if (source === 'agent') {
      const toolMetaMap = isPlainObject(extra.tool_meta) ? extra.tool_meta : {};
      const toolResultsMetaMap = isPlainObject(extra.tool_results) ? extra.tool_results : {};
      const workflowsMap = isPlainObject(extra.workflows) ? extra.workflows : {};
      const emptySubMap = isPlainObject(extra.empty_subagents) ? extra.empty_subagents : {};
      const runOrderMap = isPlainObject(extra.run_order) ? extra.run_order : {};

      const parts: UsfAssistantPart[] = [];
      if (typeof rawStep.reasoning_content === 'string' && rawStep.reasoning_content.length > 0) {
        parts.push({ type: 'reasoning', text: rawStep.reasoning_content });
      }

      const parsedMessage = fromAtifContent(rawStep.message, warnings);
      const rawCalls = Array.isArray(rawStep.tool_calls) ? rawStep.tool_calls.filter(isPlainObject) : [];
      const hasComplexParts = parts.length > 0 || rawCalls.length > 0 || Array.isArray(parsedMessage);

      if (hasComplexParts) {
        if (typeof parsedMessage === 'string') {
          if (parsedMessage.length > 0) parts.push({ type: 'text', text: parsedMessage });
        } else {
          for (const mp of parsedMessage) {
            if (mp.type === 'text') parts.push({ type: 'text', text: mp.text });
            else {
              parts.push({
                type: 'text',
                text: mp.type === 'image'
                  ? `[image:${mp.media_type} sha256:${mp.blob.sha256} bytes:${mp.blob.bytes}]`
                  : encodeUsfFileToken(mp.media_type, mp.blob.sha256, mp.blob.bytes),
              });
            }
          }
        }
      }

      const stepCallMap = new Map<string, MutableToolCallEntry>();
      for (let cIdx = 0; cIdx < rawCalls.length; cIdx++) {
        const rc = rawCalls[cIdx];
        const tcId = typeof rc.tool_call_id === 'string' && rc.tool_call_id
          ? rc.tool_call_id
          : `${itemId}_call_${cIdx + 1}`;
        const fnName = typeof rc.function_name === 'string' && rc.function_name ? rc.function_name : 'unknown';
        let inputVal: unknown = rc.arguments ?? {};
        let isRaw = false;
        if (isPlainObject(rc.arguments) && Object.hasOwn(rc.arguments, '_usf_raw_input')) {
          inputVal = rc.arguments._usf_raw_input;
          if (rc.arguments._usf_unparsed === true && typeof inputVal === 'string') {
            isRaw = true;
          }
        } else if (typeof rc.arguments === 'string') {
          try {
            inputVal = JSON.parse(rc.arguments);
          } catch {
            inputVal = rc.arguments;
            isRaw = true;
          }
        }

        const tMeta = isPlainObject(toolMetaMap[tcId]) ? toolMetaMap[tcId] : {};
        const mutablePart: MutableToolCallEntry['part'] = {
          type: 'tool_call',
          id: tcId,
          name: fnName,
          input: inputVal,
          ...(isRaw ? { raw: true as const } : {}),
          ...(typeof tMeta.file === 'string' && tMeta.file ? { file: tMeta.file } : {}),
          ...(tMeta.skill === true ? { skill: true as const } : {}),
        };

        // Restore runs if exact ordering metadata exists
        const orderSpec = Array.isArray(runOrderMap[tcId]) ? runOrderMap[tcId] : null;
        const wfList = Array.isArray(workflowsMap[tcId]) ? workflowsMap[tcId].filter(isPlainObject) : [];
        const emptyList = Array.isArray(emptySubMap[tcId]) ? emptySubMap[tcId] : [];
        if (orderSpec) {
          const orderedRuns: UsfRun[] = [];
          for (const ord of orderSpec) {
            if (!isPlainObject(ord)) continue;
            if (ord.kind === 'agent_ref' && typeof ord.id === 'string') {
              const sub = buildSubAgentRun(ord.id);
              if (sub) orderedRuns.push(sub);
            } else if (ord.kind === 'empty_agent' && typeof ord.idx === 'number' && emptyList[ord.idx]) {
              orderedRuns.push(restoreEmptyAgentMeta(emptyList[ord.idx]));
            } else if (ord.kind === 'workflow' && typeof ord.idx === 'number' && wfList[ord.idx]) {
              orderedRuns.push(restoreWorkflowRun(wfList[ord.idx]));
            }
          }
          if (orderedRuns.length > 0) mutablePart.runs = orderedRuns;
        } else {
          const runs: UsfRun[] = [];
          for (const wf of wfList) runs.push(restoreWorkflowRun(wf));
          for (const emp of emptyList) runs.push(restoreEmptyAgentMeta(emp));
          if (runs.length > 0) mutablePart.runs = runs;
        }

        const entry: MutableToolCallEntry = {
          part: mutablePart,
          noResultFlag: tMeta.no_result === true,
        };
        stepCallMap.set(tcId, entry);
        pendingCalls.set(tcId, entry);
        parts.push(mutablePart);
      }

      // Attach same-step observation.results
      for (let rIdx = 0; rIdx < obsResults.length; rIdx++) {
        const res = obsResults[rIdx];
        const callId = typeof res.source_call_id === 'string' ? res.source_call_id : '';
        const target = callId ? (stepCallMap.get(callId) ?? pendingCalls.get(callId)) : undefined;
        if (target) {
          const resMeta = isPlainObject(toolResultsMetaMap[callId]) ? toolResultsMetaMap[callId] : {};
          const resAt = normalizeTimestampToRfc3339(resMeta.at);
          if (!target.noResultFlag) {
            target.part.result = {
              ...(resAt ? { at: resAt } : {}),
              content: fromAtifContent(res.content, warnings),
              ...(resMeta.error === true ? { error: true as const } : {}),
            };
          }
          if (Array.isArray(res.subagent_trajectory_ref)) {
            const runs: UsfRun[] = [...(target.part.runs ?? [])];
            for (const ref of res.subagent_trajectory_ref) {
              if (isPlainObject(ref) && typeof ref.trajectory_id === 'string' && !claimedSubIds.has(ref.trajectory_id)) {
                const sub = buildSubAgentRun(ref.trajectory_id);
                if (sub) runs.push(sub);
              }
            }
            if (runs.length > 0) target.part.runs = runs;
          }
        } else if (Array.isArray(res.subagent_trajectory_ref) && res.subagent_trajectory_ref.length > 0) {
          for (const ref of res.subagent_trajectory_ref) {
            if (isPlainObject(ref) && typeof ref.trajectory_id === 'string' && !claimedSubIds.has(ref.trajectory_id)) {
              const sub = buildSubAgentRun(ref.trajectory_id);
              if (sub) {
                pushItem({
                  type: 'run',
                  id: `run_${ref.trajectory_id}`,
                  ...(at ? { at } : {}),
                  run: sub,
                });
              }
            }
          }
        }
      }

      const rawStepUsageSource = isPlainObject(rawStep.metrics) || extra.reasoning_tokens !== undefined
        ? {
            ...(isPlainObject(rawStep.metrics) ? rawStep.metrics : {}),
            ...(extra.reasoning_tokens !== undefined && (!isPlainObject(rawStep.metrics) || rawStep.metrics.reasoning_tokens === undefined)
              ? { reasoning_tokens: extra.reasoning_tokens }
              : {}),
          }
        : undefined;
      const usage = sanitizeUsage(rawStepUsageSource, warnings);
      const model = typeof rawStep.model_name === 'string' && rawStep.model_name ? rawStep.model_name : undefined;
      const content: string | readonly UsfAssistantPart[] = hasComplexParts
        ? (parts.length > 0 ? parts : '')
        : (typeof parsedMessage === 'string' ? parsedMessage : '');

      const asstItem: UsfAssistantItem = {
        type: 'assistant',
        id: itemId,
        ...(at ? { at } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(state ? { state } : {}),
        ...(cwd ? { cwd } : {}),
        ...(typeof extra.skill === 'string' && extra.skill ? { skill: extra.skill } : {}),
        ...(model ? { model } : {}),
        ...(usage ? { usage } : {}),
        content,
      };
      pushItem(asstItem);
    } else {
      throw new Error(`Unsupported ATIF step source ${JSON.stringify(source)} at step_id=${String(stepNum)}`);
    }
  }

  // Only the root trajectory attaches remaining unreferenced subagent_trajectories as detached UsfRunItems
  if (isRoot) {
    for (const [subId] of subTrajMap) {
      if (claimedSubIds.has(subId)) continue;
      const sub = buildSubAgentRun(subId);
      if (sub) {
        pushItem({
          type: 'run',
          id: `detached_${subId}`,
          run: sub,
        });
      }
    }
  }

  return {
    items,
    durationByLeadId,
    turnGroupByItemIdx: hasExplicitTurnGroups ? turnGroupByItemIdx : [],
    durationByTurnGroup,
  };
}

/** Import a Harbor `ATIF-v1.x` JSON object into a validated local `UsfEnvelope`. */
export function fromAtif(doc: unknown): { readonly envelope: UsfEnvelope; readonly report: TraceImportReport } {
  if (!isPlainObject(doc)) {
    throw new Error('Invalid ATIF document: root must be a JSON object');
  }
  const schemaVersion = doc.schema_version;
  if (typeof schemaVersion !== 'string' || !/^ATIF-v1\./.test(schemaVersion)) {
    throw new Error(`Unsupported ATIF schema_version ${JSON.stringify(schemaVersion)}; expected ATIF-v1.x`);
  }
  if (typeof doc.session_id !== 'string' || doc.session_id.trim().length === 0) {
    throw new Error('Invalid ATIF document: "session_id" must be a non-empty string');
  }
  if (!isPlainObject(doc.agent) || typeof doc.agent.name !== 'string' || doc.agent.name.trim().length === 0) {
    throw new Error('Invalid ATIF document: "agent.name" must be a non-empty string');
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    throw new Error('Invalid ATIF document: "steps" must be a non-empty array');
  }

  const warnings: string[] = [];
  const dropped = new Set<string>();
  if (schemaVersion !== 'ATIF-v1.8') {
    warnings.push(`Imported ATIF trajectory with schema_version "${schemaVersion}" (normalized to USF v1)`);
  }

  const parsed = parseAtifTrajectoryItems(doc, warnings, dropped, true);
  const rootExtra = isPlainObject(doc.extra) ? doc.extra : {};
  const title = typeof rootExtra.title === 'string' && rootExtra.title ? rootExtra.title : undefined;
  const startedBy = rootExtra.started_by === 'agent' ? ('agent' as const) : undefined;
  const workspace = sanitizeWorkspace(rootExtra.workspace);
  const origin = sanitizeOrigin(rootExtra.origin);

  const session = finalizeImportedSession(
    {
      id: doc.session_id,
      harness: {
        name: doc.agent.name,
        ...(typeof doc.agent.version === 'string' && doc.agent.version ? { version: doc.agent.version } : {}),
      },
      ...(title ? { title } : {}),
      ...(startedBy ? { started_by: startedBy } : {}),
      flatItems: parsed.items,
      durationByLeadId: parsed.durationByLeadId,
      ...(parsed.turnGroupByItemIdx.length > 0 ? { turnGroupByItemIdx: parsed.turnGroupByItemIdx } : {}),
      ...(parsed.durationByTurnGroup.size > 0 ? { durationByTurnGroup: parsed.durationByTurnGroup } : {}),
    },
    warnings,
  );

  const problems = validateUsf(session, { profile: 'local', verifyTurnIds: true });
  if (problems.length > 0) {
    throw new Error(`ATIF conversion produced invalid USF v1: ${problems[0]}`);
  }

  return {
    envelope: {
      ...(origin ? { origin } : {}),
      ...(workspace ? { workspace } : {}),
      session,
    },
    report: {
      format: 'atif',
      warnings,
      droppedFields: [...dropped].sort(),
    },
  };
}

// ── 2. Hugging Face STS-Format (`.sts.jsonl`) Codec ──

function epochMsOf(iso?: string): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function serializeItemsToStsMessages(
  items: readonly UsfItem[],
  profile: UsfProfile,
  subtracesOut: HfStsSubtrace[],
): HfStsMessage[] {
  const messages: HfStsMessage[] = [];

  const exportRunSubtrace = (
    run: UsfRun,
    binding: { readonly parentToolCallId?: string; readonly detachedItemId?: string; readonly detachedAt?: string; readonly detachedState?: UsfState },
  ): HfStsSubtrace => {
    if (run.kind === 'agent') {
      const nestedSubtraces: HfStsSubtrace[] = [];
      const runMsgs = serializeItemsToStsMessages(run.items, profile, nestedSubtraces);
      for (const ns of nestedSubtraces) subtracesOut.push(ns);
      return {
        id: run.id,
        kind: 'agent',
        ...(binding.parentToolCallId ? { parentToolCallId: binding.parentToolCallId } : {}),
        ...(binding.detachedItemId ? { detachedItemId: binding.detachedItemId } : {}),
        ...(binding.detachedAt ? { detachedAt: binding.detachedAt } : {}),
        ...(profile === 'local' && binding.detachedState ? { detachedState: binding.detachedState } : {}),
        ...(run.name ? { name: run.name } : {}),
        ...(run.label ? { label: run.label } : {}),
        ...(run.description ? { description: run.description } : {}),
        ...(run.phase ? { phase: run.phase } : {}),
        ...(run.model ? { model: run.model } : {}),
        ...(run.status ? { status: run.status } : {}),
        ...(run.duration_ms !== undefined ? { durationMs: run.duration_ms } : {}),
        ...(run.tokens !== undefined ? { tokens: run.tokens } : {}),
        ...(run.tool_calls !== undefined ? { toolCallsCount: run.tool_calls } : {}),
        messages: runMsgs,
      };
    }
    return {
      id: run.id,
      kind: 'workflow',
      ...(binding.parentToolCallId ? { parentToolCallId: binding.parentToolCallId } : {}),
      ...(binding.detachedItemId ? { detachedItemId: binding.detachedItemId } : {}),
      ...(binding.detachedAt ? { detachedAt: binding.detachedAt } : {}),
      ...(profile === 'local' && binding.detachedState ? { detachedState: binding.detachedState } : {}),
      ...(run.at ? { at: run.at } : {}),
      ...(run.name ? { name: run.name } : {}),
      ...(run.task_id ? { taskId: run.task_id } : {}),
      ...(run.script !== undefined ? { script: run.script } : {}),
      ...(run.result !== undefined ? { result: run.result } : {}),
      ...(run.status ? { status: run.status } : {}),
      ...(run.duration_ms !== undefined ? { durationMs: run.duration_ms } : {}),
      ...(run.tokens !== undefined ? { tokens: run.tokens } : {}),
      agents: run.agents.map((ag) => exportRunSubtrace(ag, {})),
    };
  };

  for (const item of items) {
    const timestamp = epochMsOf(item.at);
    const meta: Record<string, unknown> = {};
    if (item.at) meta.at = item.at;
    if (profile === 'local' && item.state) meta.state = item.state;
    if (
      (item.type === 'user' || item.type === 'assistant' || item.type === 'system')
      && item.parent !== undefined
    ) {
      meta.parent = item.parent;
    }
    if (
      profile === 'local'
      && (item.type === 'user' || item.type === 'assistant' || item.type === 'system')
      && item.cwd
    ) {
      meta.cwd = item.cwd;
    }

    if (item.type === 'user') {
      if (Array.isArray(item.content)) meta.contentParts = item.content;
      messages.push({
        id: item.id,
        role: 'user',
        content: flattenContentToText(item.content),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(Object.keys(meta).length > 0 ? { usfMeta: meta } : {}),
      });
    } else if (item.type === 'assistant') {
      if (item.skill) meta.skill = item.skill;
      const reasoningChunks: string[] = [];
      const textChunks: string[] = [];
      const stsCalls: HfStsToolCall[] = [];
      const pendingToolMessages: HfStsMessage[] = [];
      const callMetaMap: Record<string, Record<string, unknown>> = {};

      if (typeof item.content === 'string') {
        textChunks.push(item.content);
      } else {
        for (const part of item.content) {
          if (part.type === 'reasoning') {
            reasoningChunks.push(part.text);
          } else if (part.type === 'text') {
            textChunks.push(part.text);
          } else if (part.type === 'tool_call') {
            const argStr = part.raw && typeof part.input === 'string'
              ? part.input
              : JSON.stringify(part.input ?? {});
            stsCalls.push({
              id: part.id,
              function: {
                name: part.name,
                arguments: argStr,
              },
            });
            const cm: Record<string, unknown> = {};
            if (part.raw) cm.raw = true;
            if (part.input === null) cm.nullInput = true;
            if (part.file) cm.file = part.file;
            if (part.skill) cm.skill = true;
            if (Object.keys(cm).length > 0) callMetaMap[part.id] = cm;

            if (part.runs && part.runs.length > 0) {
              for (const r of part.runs) {
                subtracesOut.push(exportRunSubtrace(r, { parentToolCallId: part.id }));
              }
            }
            if (part.result !== undefined) {
              const resTs = epochMsOf(part.result.at);
              const resMeta: Record<string, unknown> = {};
              if (part.result.at) resMeta.at = part.result.at;
              if (Array.isArray(part.result.content)) resMeta.contentParts = part.result.content;
              pendingToolMessages.push({
                role: 'tool',
                toolCallId: part.id,
                name: part.name,
                ...(part.result.error ? { isError: true } : {}),
                content: flattenContentToText(part.result.content),
                ...(resTs !== undefined ? { timestamp: resTs } : {}),
                ...(Object.keys(resMeta).length > 0 ? { usfMeta: resMeta } : {}),
              });
            }
          }
        }
      }

      if (Object.keys(callMetaMap).length > 0) meta.toolCallsMeta = callMetaMap;

      messages.push({
        id: item.id,
        role: 'assistant',
        content: textChunks.join('\n\n'),
        ...(reasoningChunks.length > 0 ? { reasoningContent: reasoningChunks.join('\n\n') } : {}),
        ...(stsCalls.length > 0 ? { toolCalls: stsCalls } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(item.usage ? { usage: item.usage } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(Object.keys(meta).length > 0 ? { usfMeta: meta } : {}),
      });
      for (const tm of pendingToolMessages) messages.push(tm);
    } else if (item.type === 'system') {
      if (item.meta) meta.meta = true;
      if (item.skill !== undefined) meta.skill = item.skill;
      if (Array.isArray(item.content)) meta.contentParts = item.content;
      messages.push({
        id: item.id,
        role: 'system',
        name: item.kind,
        content: flattenContentToText(item.content),
        ...(item.model ? { model: item.model } : {}),
        ...(item.usage ? { usage: item.usage } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        ...(Object.keys(meta).length > 0 ? { usfMeta: meta } : {}),
      });
    } else if (item.type === 'summary') {
      meta.itemType = 'summary';
      meta.summaryKind = item.kind;
      if (Array.isArray(item.content)) meta.contentParts = item.content;
      messages.push({
        id: item.id,
        role: 'system',
        name: `summary:${item.kind}`,
        content: flattenContentToText(item.content),
        ...(item.usage ? { usage: item.usage } : {}),
        ...(timestamp !== undefined ? { timestamp } : {}),
        usfMeta: meta,
      });
    } else if (item.type === 'tool_result') {
      meta.orphan = true;
      if (item.file) meta.file = item.file;
      if (Array.isArray(item.content)) meta.contentParts = item.content;
      messages.push({
        role: 'tool',
        toolCallId: item.id,
        ...(item.error ? { isError: true } : {}),
        content: flattenContentToText(item.content),
        ...(timestamp !== undefined ? { timestamp } : {}),
        usfMeta: meta,
      });
    } else if (item.type === 'run') {
      subtracesOut.push(
        exportRunSubtrace(item.run, {
          detachedItemId: item.id,
          ...(item.at ? { detachedAt: item.at } : {}),
          ...(item.state ? { detachedState: item.state } : {}),
        }),
      );
    }
  }

  return messages;
}

/** Export a single `UsfEnvelope` or `UsfSession` into Hugging Face `STS-Format` line objects. */
export function toHfStsLines(input: UsfEnvelope | UsfSession, options: TraceExportOptions = {}): HfStsLine[] {
  const profile: UsfProfile = options.profile ?? 'published';
  const prepared = prepareForProfile(input, profile);
  const { session, workspace, origin } = prepared;

  const subtraces: HfStsSubtrace[] = [];
  const allItems = session.turns.flatMap((t) => t.items);
  const messages = serializeItemsToStsMessages(allItems, profile, subtraces);

  const turnDurations: { readonly leadItemId: string; readonly durationMs: number }[] = [];
  for (const turn of session.turns) {
    if (turn.duration_ms !== undefined && turn.items.length > 0) {
      turnDurations.push({ leadItemId: turn.items[0].id, durationMs: turn.duration_ms });
    }
  }

  const header: HfStsSessionLine = {
    type: 'session',
    harness: session.harness.name,
    id: session.id,
    ...(session.title ? { name: session.title } : {}),
    ...(session.harness.version ? { harnessVersion: session.harness.version } : {}),
    ...(session.started_by ? { startedBy: session.started_by } : {}),
    ...(workspace && Object.keys(workspace).length > 0 ? { workspace } : {}),
    ...(profile === 'local' && origin ? { origin } : {}),
    ...(turnDurations.length > 0 ? { turns: turnDurations } : {}),
    ...(subtraces.length > 0 ? { subtraces } : {}),
  };

  return [
    header,
    ...messages.map((message): HfStsMessageLine => ({ type: 'message', message })),
  ];
}

/** Serialize 1..N USF envelopes/sessions into Hugging Face `STS-Format` JSONL text. */
export function toHfSts(
  input: UsfEnvelope | UsfSession | readonly (UsfEnvelope | UsfSession)[],
  options: TraceExportOptions = {},
): string {
  const list = Array.isArray(input) ? input : [input];
  const lines: string[] = [];
  for (const entry of list) {
    for (const lineObj of toHfStsLines(entry, options)) {
      lines.push(JSON.stringify(lineObj));
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function restoreContentPartsOrText(text: string, usfMeta: Record<string, unknown>): UsfContent {
  if (Array.isArray(usfMeta.contentParts)) {
    const valid = usfMeta.contentParts.every((p) => {
      if (!isPlainObject(p)) return false;
      if (p.type === 'text') return typeof p.text === 'string';
      if (p.type === 'image' || p.type === 'file') {
        return typeof p.media_type === 'string'
          && isPlainObject(p.blob)
          && typeof p.blob.sha256 === 'string'
          && /^[0-9a-f]{64}$/.test(p.blob.sha256)
          && typeof p.blob.bytes === 'number'
          && Number.isSafeInteger(p.blob.bytes)
          && p.blob.bytes >= 0;
      }
      return false;
    });
    if (valid) return usfMeta.contentParts as UsfContentPart[];
  }
  return text;
}

function stsMessagesToUsfItems(
  rawMessages: readonly Record<string, unknown>[],
  subtraces: readonly Record<string, unknown>[],
  warnings: string[],
  dropped: Set<string>,
): UsfItem[] {
  const subtracesByToolCall = new Map<string, UsfRun[]>();
  const detachedRunItems: UsfRunItem[] = [];

  const convertSubtrace = (st: Record<string, unknown>): UsfRun => {
    if (st.kind === 'workflow') {
      const wfAgents: UsfAgentRun[] = [];
      if (Array.isArray(st.agents)) {
        for (const ag of st.agents) {
          if (isPlainObject(ag)) {
            const converted = convertSubtrace(ag);
            if (converted.kind === 'agent') wfAgents.push(converted);
          }
        }
      }
      const dur = nonNegSafeInt(st.durationMs ?? st.duration_ms);
      const tok = nonNegSafeInt(st.tokens);
      const at = normalizeTimestampToRfc3339(st.at);
      return {
        kind: 'workflow',
        id: typeof st.id === 'string' && st.id ? st.id : 'workflow',
        ...(at ? { at } : {}),
        ...(typeof st.name === 'string' && st.name ? { name: st.name } : {}),
        ...(typeof (st.taskId ?? st.task_id) === 'string' && (st.taskId ?? st.task_id)
          ? { task_id: String(st.taskId ?? st.task_id) }
          : {}),
        ...(typeof st.script === 'string' ? { script: st.script } : {}),
        ...(Object.hasOwn(st, 'result') ? { result: st.result } : {}),
        ...(typeof st.status === 'string' && st.status ? { status: st.status } : {}),
        ...(dur !== undefined ? { duration_ms: dur } : {}),
        ...(tok !== undefined ? { tokens: tok } : {}),
        agents: wfAgents,
      };
    }
    const subMsgs = Array.isArray(st.messages) ? st.messages.filter(isPlainObject) : [];
    const dur = nonNegSafeInt(st.durationMs ?? st.duration_ms);
    const tok = nonNegSafeInt(st.tokens);
    const tcCount = nonNegSafeInt(st.toolCallsCount ?? st.tool_calls);
    return {
      kind: 'agent',
      id: typeof st.id === 'string' && st.id ? st.id : 'subagent',
      ...(typeof st.name === 'string' && st.name ? { name: st.name } : {}),
      ...(typeof st.label === 'string' && st.label ? { label: st.label } : {}),
      ...(typeof st.description === 'string' && st.description ? { description: st.description } : {}),
      ...(typeof st.phase === 'string' && st.phase ? { phase: st.phase } : {}),
      ...(typeof st.model === 'string' && st.model ? { model: st.model } : {}),
      ...(typeof st.status === 'string' && st.status ? { status: st.status } : {}),
      ...(dur !== undefined ? { duration_ms: dur } : {}),
      ...(tok !== undefined ? { tokens: tok } : {}),
      ...(tcCount !== undefined ? { tool_calls: tcCount } : {}),
      items: stsMessagesToUsfItems(subMsgs, [], warnings, dropped),
    };
  };

  for (const st of subtraces) {
    const run = convertSubtrace(st);
    const parentTc = typeof (st.parentToolCallId ?? st.parent_tool_call_id) === 'string'
      ? String(st.parentToolCallId ?? st.parent_tool_call_id)
      : '';
    if (parentTc) {
      const bucket = subtracesByToolCall.get(parentTc);
      if (bucket) bucket.push(run);
      else subtracesByToolCall.set(parentTc, [run]);
    } else {
      const detAt = normalizeTimestampToRfc3339(st.detachedAt);
      const detState: UsfState | undefined =
        st.detachedState === 'inactive' || st.detachedState === 'hidden' ? st.detachedState : undefined;
      detachedRunItems.push({
        type: 'run',
        id: typeof st.detachedItemId === 'string' && st.detachedItemId ? st.detachedItemId : `run_${run.id}`,
        ...(detAt ? { at: detAt } : {}),
        ...(detState ? { state: detState } : {}),
        run,
      });
    }
  }

  const KNOWN_MSG_KEYS = new Set([
    'id', 'role', 'content', 'name', 'timestamp', 'model', 'usage', 'usfMeta',
    'reasoningContent', 'reasoning_content', 'toolCalls', 'tool_calls',
    'toolCallId', 'tool_call_id', 'isError', 'is_error',
  ]);

  const items: UsfItem[] = [];
  const callIndex = new Map<string, MutableToolCallEntry['part']>();

  for (let idx = 0; idx < rawMessages.length; idx++) {
    const m = rawMessages[idx];
    for (const k of Object.keys(m)) {
      if (!KNOWN_MSG_KEYS.has(k)) dropped.add(`message.${k}`);
    }
    const meta = isPlainObject(m.usfMeta) ? m.usfMeta : {};
    const role = typeof m.role === 'string' ? m.role : 'user';
    const msgId = typeof m.id === 'string' && m.id ? m.id : `msg_${idx + 1}`;
    const at = normalizeTimestampToRfc3339(meta.at ?? m.timestamp);
    const state: UsfState | undefined =
      meta.state === 'inactive' || meta.state === 'hidden' ? meta.state : undefined;
    const cwd = typeof meta.cwd === 'string' && meta.cwd
      ? (normalizeUsfCwd(meta.cwd) ?? meta.cwd)
      : undefined;
    const hasParent = Object.hasOwn(meta, 'parent') && (meta.parent === null || typeof meta.parent === 'string');
    const parent = hasParent ? (meta.parent as string | null) : undefined;
    const textContent = typeof m.content === 'string'
      ? m.content
      : m.content == null
        ? ''
        : JSON.stringify(m.content);
    const content = restoreContentPartsOrText(textContent, meta);

    if (role === 'user') {
      items.push({
        type: 'user',
        id: msgId,
        ...(at ? { at } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(state ? { state } : {}),
        ...(cwd ? { cwd } : {}),
        content,
      });
    } else if (role === 'assistant') {
      const reasoning = typeof (m.reasoningContent ?? m.reasoning_content) === 'string'
        ? String(m.reasoningContent ?? m.reasoning_content)
        : '';
      const rawToolCalls = Array.isArray(m.toolCalls ?? m.tool_calls)
        ? ((m.toolCalls ?? m.tool_calls) as unknown[]).filter(isPlainObject)
        : [];
      const callMetaMap = isPlainObject(meta.toolCallsMeta) ? meta.toolCallsMeta : {};

      const parts: UsfAssistantPart[] = [];
      if (reasoning.length > 0) {
        parts.push({ type: 'reasoning', text: reasoning });
      }
      if (reasoning.length > 0 || rawToolCalls.length > 0) {
        if (textContent.length > 0) {
          parts.push({ type: 'text', text: textContent });
        }
      }

      for (let cIdx = 0; cIdx < rawToolCalls.length; cIdx++) {
        const tc = rawToolCalls[cIdx];
        const tcId = typeof tc.id === 'string' && tc.id ? tc.id : `${msgId}_call_${cIdx + 1}`;
        const fnObj = isPlainObject(tc.function) ? tc.function : {};
        const fnName = typeof fnObj.name === 'string' && fnObj.name
          ? fnObj.name
          : typeof tc.name === 'string' && tc.name
            ? tc.name
            : 'unknown';
        const rawArgs = fnObj.arguments ?? tc.arguments;
        const cMeta = isPlainObject(callMetaMap[tcId]) ? callMetaMap[tcId] : {};

        let parsedInput: unknown = {};
        let isRaw = false;
        if (cMeta.raw === true && typeof rawArgs === 'string') {
          parsedInput = rawArgs;
          isRaw = true;
        } else if (cMeta.nullInput === true) {
          parsedInput = null;
        } else if (typeof rawArgs === 'string') {
          try {
            parsedInput = JSON.parse(rawArgs);
          } catch {
            parsedInput = rawArgs;
            isRaw = true;
          }
        } else if (rawArgs !== undefined) {
          parsedInput = rawArgs;
        }

        const attachedRuns = subtracesByToolCall.get(tcId);
        subtracesByToolCall.delete(tcId);

        const partObj: MutableToolCallEntry['part'] = {
          type: 'tool_call',
          id: tcId,
          name: fnName,
          input: parsedInput,
          ...(isRaw ? { raw: true as const } : {}),
          ...(typeof cMeta.file === 'string' && cMeta.file ? { file: cMeta.file } : {}),
          ...(cMeta.skill === true ? { skill: true as const } : {}),
          ...(attachedRuns && attachedRuns.length > 0 ? { runs: attachedRuns } : {}),
        };
        callIndex.set(tcId, partObj);
        parts.push(partObj);
      }

      const usage = sanitizeUsage(m.usage, warnings);
      const asstContent: string | readonly UsfAssistantPart[] =
        reasoning.length > 0 || rawToolCalls.length > 0
          ? (parts.length > 0 ? parts : '')
          : textContent;

      items.push({
        type: 'assistant',
        id: msgId,
        ...(at ? { at } : {}),
        ...(parent !== undefined ? { parent } : {}),
        ...(state ? { state } : {}),
        ...(cwd ? { cwd } : {}),
        ...(typeof meta.skill === 'string' && meta.skill ? { skill: meta.skill } : {}),
        ...(typeof m.model === 'string' && m.model ? { model: m.model } : {}),
        ...(usage ? { usage } : {}),
        content: asstContent,
      });
    } else if (role === 'tool') {
      const tcId = typeof (m.toolCallId ?? m.tool_call_id) === 'string' && (m.toolCallId ?? m.tool_call_id)
        ? String(m.toolCallId ?? m.tool_call_id)
        : msgId;
      const isErr = (m.isError ?? m.is_error) === true;
      const targetCall = meta.orphan === true ? undefined : callIndex.get(tcId);
      if (targetCall && targetCall.result === undefined) {
        targetCall.result = {
          ...(at ? { at } : {}),
          content,
          ...(isErr ? { error: true as const } : {}),
        };
      } else {
        items.push({
          type: 'tool_result',
          id: tcId,
          ...(at ? { at } : {}),
          ...(state ? { state } : {}),
          ...(isErr ? { error: true as const } : {}),
          ...(typeof meta.file === 'string' && meta.file ? { file: meta.file } : {}),
          content,
        });
      }
    } else if (role === 'system') {
      const nameStr = typeof m.name === 'string' ? m.name : '';
      const usage = sanitizeUsage(m.usage, warnings);
      if (meta.itemType === 'summary' || nameStr.startsWith('summary:')) {
        const sumKind = typeof meta.summaryKind === 'string' && meta.summaryKind
          ? meta.summaryKind
          : (nameStr.slice('summary:'.length) || 'compaction');
        items.push({
          type: 'summary',
          id: msgId,
          ...(at ? { at } : {}),
          ...(state ? { state } : {}),
          kind: sumKind,
          ...(usage ? { usage } : {}),
          content,
        });
      } else {
        const sysKind: UsfSystemKind = (USF_SYSTEM_KINDS as readonly unknown[]).includes(nameStr)
          ? (nameStr as UsfSystemKind)
          : 'context';
        items.push({
          type: 'system',
          id: msgId,
          ...(at ? { at } : {}),
          ...(parent !== undefined ? { parent } : {}),
          ...(state ? { state } : {}),
          ...(cwd ? { cwd } : {}),
          ...(typeof meta.skill === 'string' ? { skill: meta.skill } : {}),
          kind: sysKind,
          ...(meta.meta === true ? { meta: true as const } : {}),
          ...(typeof m.model === 'string' && m.model ? { model: m.model } : {}),
          ...(usage ? { usage } : {}),
          content,
        });
      }
    } else {
      warnings.push(`Unknown STS message role "${role}" coerced to system event`);
      items.push({
        type: 'system',
        id: msgId,
        ...(at ? { at } : {}),
        kind: 'event',
        content,
      });
    }
  }

  for (const [, leftoverRuns] of subtracesByToolCall) {
    for (const r of leftoverRuns) {
      detachedRunItems.push({ type: 'run', id: `run_${r.id}`, run: r });
    }
  }
  for (const dr of detachedRunItems) items.push(dr);

  return items;
}

/** Import Hugging Face `STS-Format` JSONL text or parsed line objects into USF v1 envelopes. */
export function fromHfSts(textOrLines: string | readonly unknown[]): ParsedExternalTraces {
  const rawObjects: Record<string, unknown>[] = [];
  if (typeof textOrLines === 'string') {
    const lines = textOrLines.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`Invalid JSON on STS line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Invalid STS entry on line ${i + 1}: expected JSON object`);
      }
      rawObjects.push(parsed);
    }
  } else {
    for (let i = 0; i < textOrLines.length; i++) {
      const entry = textOrLines[i];
      if (!isPlainObject(entry)) {
        throw new Error(`Invalid STS entry at index ${i}: expected JSON object`);
      }
      rawObjects.push(entry);
    }
  }

  if (rawObjects.length === 0) {
    throw new Error('Cannot import empty Hugging Face STS trace');
  }

  const warnings: string[] = [];
  const dropped = new Set<string>();
  const envelopes: UsfEnvelope[] = [];

  const KNOWN_SESSION_HEADER_KEYS = new Set([
    'type', 'harness', 'id', 'name', 'title', 'harnessVersion', 'harness_version',
    'startedBy', 'started_by', 'workspace', 'origin', 'turns', 'subtraces',
  ]);
  const KNOWN_ROW_KEYS = new Set([
    'id', 'session_id', 'harness', 'harnessVersion', 'harness_version',
    'title', 'name', 'startedBy', 'started_by', 'project', 'repo', 'branch', 'cwd',
    'workspace', 'origin', 'messages', 'subtraces',
  ]);

  const buildEnvelopeFromBlock = (params: {
    readonly header: Record<string, unknown> | null;
    readonly messages: readonly Record<string, unknown>[];
    readonly subtraces: readonly Record<string, unknown>[];
  }): UsfEnvelope => {
    const h = params.header;
    const durationByLeadId = new Map<string, number>();
    if (h && Array.isArray(h.turns)) {
      for (const td of h.turns) {
        if (isPlainObject(td) && typeof td.leadItemId === 'string') {
          const dur = nonNegSafeInt(td.durationMs);
          if (dur !== undefined) durationByLeadId.set(td.leadItemId, dur);
        }
      }
    }

    const flatItems = stsMessagesToUsfItems(params.messages, params.subtraces, warnings, dropped);

    const explicitSessionId = h && typeof (h.id ?? h.session_id) === 'string' && String(h.id ?? h.session_id).trim()
      ? String(h.id ?? h.session_id).trim()
      : null;

    const harnessName = h && typeof h.harness === 'string' && h.harness.trim()
      ? h.harness.trim()
      : 'unknown';
    const harnessVersion = h && typeof (h.harnessVersion ?? h.harness_version) === 'string'
      && String(h.harnessVersion ?? h.harness_version).trim()
      ? String(h.harnessVersion ?? h.harness_version).trim()
      : undefined;
    const titleRaw = h ? (h.name ?? h.title) : undefined;
    const title = typeof titleRaw === 'string' && titleRaw.length > 0 ? titleRaw : undefined;
    const startedBy = h && (h.startedBy ?? h.started_by) === 'agent' ? ('agent' as const) : undefined;

    let workspace = h ? sanitizeWorkspace(h.workspace) : undefined;
    if (!workspace && h) {
      workspace = sanitizeWorkspace({
        project: h.project,
        repo: h.repo,
        branch: h.branch,
        cwd: h.cwd,
      });
    }
    const origin = h ? sanitizeOrigin(h.origin) : undefined;

    const draftSession = finalizeImportedSession(
      {
        id: explicitSessionId ?? '__sts_pending__',
        harness: {
          name: harnessName,
          ...(harnessVersion ? { version: harnessVersion } : {}),
        },
        ...(title ? { title } : {}),
        ...(startedBy ? { started_by: startedBy } : {}),
        flatItems,
        durationByLeadId,
      },
      warnings,
    );

    let session: UsfSession;
    if (explicitSessionId !== null) {
      session = draftSession;
    } else {
      const turn0Hash12 = draftSession.turns.length > 0
        ? draftSession.turns[0].id.slice(4, 16)
        : sha256Hex(canonicalizeUsfJson(params.messages)).slice(0, 12);
      const synthesizedId = `sts-${turn0Hash12}`;
      warnings.push(`STS stream omitted session header; synthesized deterministic session id "${synthesizedId}"`);
      session = { ...draftSession, id: synthesizedId };
    }

    const problems = validateUsf(session, { profile: 'local', verifyTurnIds: true });
    if (problems.length > 0) {
      throw new Error(`HF STS conversion produced invalid USF v1: ${problems[0]}`);
    }

    return {
      ...(origin ? { origin } : {}),
      ...(workspace ? { workspace } : {}),
      session,
    };
  };

  // Detect dataset row variant vs streaming session/message lines
  let currentHeader: Record<string, unknown> | null = null;
  let currentMessages: Record<string, unknown>[] = [];
  let hasStreamingBlock = false;

  const flushStreamingBlock = () => {
    if (!hasStreamingBlock) return;
    const subtraces = currentHeader && Array.isArray(currentHeader.subtraces)
      ? currentHeader.subtraces.filter(isPlainObject)
      : [];
    envelopes.push(
      buildEnvelopeFromBlock({
        header: currentHeader,
        messages: currentMessages,
        subtraces,
      }),
    );
    currentHeader = null;
    currentMessages = [];
    hasStreamingBlock = false;
  };

  for (let i = 0; i < rawObjects.length; i++) {
    const obj = rawObjects[i];
    if (Array.isArray(obj.messages)) {
      flushStreamingBlock();
      for (const k of Object.keys(obj)) {
        if (!KNOWN_ROW_KEYS.has(k)) dropped.add(k);
      }
      const rowMsgs = obj.messages.filter(isPlainObject);
      const rowSubs = Array.isArray(obj.subtraces) ? obj.subtraces.filter(isPlainObject) : [];
      envelopes.push(
        buildEnvelopeFromBlock({
          header: obj,
          messages: rowMsgs,
          subtraces: rowSubs,
        }),
      );
    } else if (obj.type === 'session') {
      if (typeof obj.harness !== 'string') {
        throw new Error(
          'Detected native Pi/OMP raw session transcript (type="session" without "harness"); external STS-Format requires "harness" on session headers',
        );
      }
      flushStreamingBlock();
      for (const k of Object.keys(obj)) {
        if (!KNOWN_SESSION_HEADER_KEYS.has(k)) dropped.add(`session.${k}`);
      }
      currentHeader = obj;
      currentMessages = [];
      hasStreamingBlock = true;
    } else if (obj.type === 'message' && isPlainObject(obj.message)) {
      hasStreamingBlock = true;
      currentMessages.push(obj.message);
    } else if (typeof obj.role === 'string' && Object.hasOwn(obj, 'content')) {
      hasStreamingBlock = true;
      currentMessages.push(obj);
    } else {
      throw new Error(`Unrecognized STS record on line/index ${i + 1}`);
    }
  }
  flushStreamingBlock();

  return {
    envelopes,
    report: {
      format: 'sts',
      warnings,
      droppedFields: [...dropped].sort(),
    },
  };
}

// ── 3. Auto-Detecting Format Dispatcher & USF JSON/JSONL Serializer ──

function parseFirstJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Invalid JSON trace input: input is empty');
  }
  // Try parsing first non-empty line for JSONL; fall back to full document for multi-line JSON.
  const firstLine = trimmed.split(/\r?\n/, 1)[0].trim();
  try {
    const parsedLine = JSON.parse(firstLine);
    if (isPlainObject(parsedLine)) return parsedLine;
  } catch {
    // Multi-line formatted JSON document; parse whole text below.
  }
  let parsedDoc: unknown;
  try {
    parsedDoc = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`Invalid JSON trace input: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!isPlainObject(parsedDoc)) {
    throw new Error('Invalid JSON trace input: root value must be a JSON object');
  }
  return parsedDoc;
}

/** Sniff whether a JSON / JSONL trace payload is `usf`, Harbor `atif`, or Hugging Face `sts`. */
export function detectTraceFormat(text: string, _filenameHint?: string): UsfTraceFormat {
  void _filenameHint;
  const first = parseFirstJsonObject(text);

  if (first.usf === USF_VERSION || (isPlainObject(first.session) && first.session.usf === USF_VERSION)) {
    return 'usf';
  }
  if (typeof first.schema_version === 'string' && first.schema_version.startsWith('ATIF-')) {
    return 'atif';
  }

  // Explicitly detect and reject raw native harness JSONLs so they are never mis-parsed as STS.
  if (first.type === 'session' && typeof first.harness !== 'string') {
    throw new Error(
      'Unsupported native Pi/OMP raw harness transcript (type="session" without "harness"); expected external USF, ATIF-v1.x, or Hugging Face STS-Format',
    );
  }
  if (
    (typeof first.sessionId === 'string' && typeof first.uuid === 'string')
    || first.type === 'file-history-snapshot'
    || first.type === 'queue-operation'
  ) {
    throw new Error(
      'Unsupported native Claude Code raw harness transcript; expected external USF, ATIF-v1.x, or Hugging Face STS-Format',
    );
  }
  if (
    first.type === 'session_meta'
    || first.type === 'response_item'
    || first.type === 'event_msg'
    || first.type === 'turn_context'
  ) {
    throw new Error(
      'Unsupported native Codex raw rollout transcript; expected external USF, ATIF-v1.x, or Hugging Face STS-Format',
    );
  }

  if (
    (first.type === 'session' && typeof first.harness === 'string')
    || (first.type === 'message' && isPlainObject(first.message) && !Object.hasOwn(first, 'parentId'))
    || Array.isArray(first.messages)
  ) {
    return 'sts';
  }

  throw new Error(
    'Unsupported or ambiguous trace format; expected USF v1, Harbor ATIF-v1.x, or Hugging Face STS-Format',
  );
}

function parseUsfObject(raw: unknown): UsfEnvelope {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid USF input: expected JSON object');
  }
  let origin: UsfOrigin | undefined;
  let workspace: UsfWorkspace | undefined;
  let rawSession: Record<string, unknown>;

  if (isPlainObject(raw.session) && raw.session.usf === USF_VERSION) {
    if (isPlainObject(raw.origin) && Object.hasOwn(raw.origin, 'parent')) {
      validateStrictUsfOriginParent(raw.origin.parent);
    }
    origin = sanitizeOrigin(raw.origin);
    workspace = sanitizeWorkspace(raw.workspace);
    rawSession = raw.session;
  } else if (raw.usf === USF_VERSION) {
    rawSession = raw;
  } else {
    throw new Error('Invalid USF input: expected UsfEnvelope or UsfSession with usf === 1');
  }

  const turnsArr = Array.isArray(rawSession.turns) ? rawSession.turns : [];
  for (let i = 0; i < turnsArr.length; i++) {
    const t = turnsArr[i];
    if (isPlainObject(t) && typeof t.ref === 'string' && !Object.hasOwn(t, 'items')) {
      throw new Error(
        `Cannot parse USF session "${String(rawSession.id ?? '')}" with unresolved delta turn reference "${t.ref}" at turns[${i}]`,
      );
    }
  }

  const isPublished = turnsArr.length > 0
    && turnsArr.every((t) => isPlainObject(t) && typeof t.id === 'string' && t.id.startsWith('pt1_'));
  const checkProfile: UsfProfile = isPublished ? 'published' : 'local';
  const problems = validateUsf(rawSession, { profile: checkProfile, verifyTurnIds: true });
  if (problems.length > 0) {
    throw new Error(`Invalid USF v1 session: ${problems[0]}`);
  }

  const typedSession = rawSession as unknown as UsfSession;
  const normalizedSession: UsfSession = isPublished
    ? {
        ...typedSession,
        turns: typedSession.turns.map((t) => ({
          ...t,
          id: computeUsfTurnId(t, 'local'),
        })),
      }
    : typedSession;

  return {
    ...(origin ? { origin } : {}),
    ...(workspace ? { workspace } : {}),
    session: normalizedSession,
  };
}

function parseUsfText(text: string): ParsedExternalTraces {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Cannot parse empty USF input');
  const envelopes: UsfEnvelope[] = [];

  let parsedSingle: unknown;
  let isSingle: boolean;
  try {
    parsedSingle = JSON.parse(trimmed);
    isSingle = true;
  } catch {
    isSingle = false;
  }

  if (isSingle) {
    envelopes.push(parseUsfObject(parsedSingle));
  } else {
    const lines = trimmed.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
      } catch (err) {
        throw new Error(`Invalid JSON on USF JSONL line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`, {
          cause: err,
        });
      }
      envelopes.push(parseUsfObject(obj));
    }
  }

  return {
    envelopes,
    report: {
      format: 'usf',
      warnings: [],
      droppedFields: [],
    },
  };
}

/** Parse USF (`.usf.json` / `.usf.jsonl`), Harbor ATIF (`.atif.json`), or HF STS (`.sts.jsonl`) text. */
export function parseTraceText(
  text: string,
  options: { readonly format?: UsfTraceFormat; readonly filenameHint?: string } = {},
): ParsedExternalTraces {
  const format = options.format ?? detectTraceFormat(text, options.filenameHint);
  if (format === 'usf') {
    return parseUsfText(text);
  }
  if (format === 'atif') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`Invalid ATIF JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    const { envelope, report } = fromAtif(parsed);
    return { envelopes: [envelope], report };
  }
  if (format === 'sts') {
    return fromHfSts(text);
  }
  throw new Error(`Unsupported trace format: ${String(format)}`);
}

function getIndent(cache: string[], indentStep: number, depth: number): string {
  if (indentStep === 0 || depth === 0) return '';
  let cached = cache[depth];
  if (cached === undefined) {
    cached = ' '.repeat(indentStep * depth);
    cache[depth] = cached;
  }
  return cached;
}

function unwrapToJson(value: unknown, key: string): unknown {
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      return toJson.call(value, key);
    }
  }
  return value;
}

function streamJsonValue(
  rawValue: unknown,
  key: string,
  indentStep: number,
  depth: number,
  write: (chunk: string) => void,
  ancestors: Set<object>,
  indentCache: string[],
  applyToJson = true,
): boolean {
  const value = applyToJson ? unwrapToJson(rawValue, key) : rawValue;
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return false;
  }
  if (value === null) {
    write('null');
    return true;
  }
  if (typeof value === 'boolean') {
    write(value ? 'true' : 'false');
    return true;
  }
  if (typeof value === 'number') {
    write(Number.isFinite(value) ? JSON.stringify(value) : 'null');
    return true;
  }
  if (typeof value === 'string') {
    write(JSON.stringify(value));
    return true;
  }
  if (typeof value === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new TypeError('Converting circular structure to JSON');
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(obj)) {
      if (obj.length === 0) {
        write('[]');
        return true;
      }
      const childIndent = getIndent(indentCache, indentStep, depth + 1);
      const parentIndent = getIndent(indentCache, indentStep, depth);
      write('[');
      for (let i = 0; i < obj.length; i++) {
        if (i > 0) write(',');
        if (indentStep > 0) {
          write('\n');
          write(childIndent);
        }
        if (!streamJsonValue(obj[i], String(i), indentStep, depth + 1, write, ancestors, indentCache)) {
          write('null');
        }
      }
      if (indentStep > 0) {
        write('\n');
        write(parentIndent);
      }
      write(']');
      return true;
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record);
    const childIndent = getIndent(indentCache, indentStep, depth + 1);
    const parentIndent = getIndent(indentCache, indentStep, depth);
    write('{');
    let wroteAny = false;
    for (const propKey of keys) {
      const propVal = unwrapToJson(record[propKey], propKey);
      if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
        continue;
      }
      if (wroteAny) write(',');
      wroteAny = true;
      if (indentStep > 0) {
        write('\n');
        write(childIndent);
      }
      write(JSON.stringify(propKey));
      write(indentStep > 0 ? ': ' : ':');
      streamJsonValue(propVal, propKey, indentStep, depth + 1, write, ancestors, indentCache, false);
    }
    if (wroteAny && indentStep > 0) {
      write('\n');
      write(parentIndent);
    }
    write('}');
    return true;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Stream 1..N `UsfEnvelope`s to `write` as `usf`, `atif`, or `sts` without building
 * a single whole-session string that can exceed V8's maximum string length.
 */
export function writeSerializedTrace(
  envelopes: readonly UsfEnvelope[],
  options: { readonly format: UsfTraceFormat; readonly profile?: UsfProfile; readonly pretty?: boolean },
  write: (chunk: string) => void,
): void {
  const profile: UsfProfile = options.profile ?? 'published';
  const pretty = options.pretty ?? (envelopes.length === 1 && options.format !== 'sts');
  const indentCache: string[] = [];

  if (options.format === 'sts') {
    for (const entry of envelopes) {
      for (const lineObj of toHfStsLines(entry, { profile })) {
        streamJsonValue(lineObj, '', 0, 0, write, new Set<object>(), indentCache);
        write('\n');
      }
    }
    return;
  }

  if (options.format === 'atif') {
    if (envelopes.length === 0) {
      throw new Error('Cannot serialize 0 sessions to ATIF-v1.8 single-document output');
    }
    if (envelopes.length > 1) {
      throw new Error(
        'ATIF-v1.8 represents one trajectory per JSON document; pass --out-dir <dir> when exporting multiple sessions',
      );
    }
    const traj = toAtif(envelopes[0], { profile });
    streamJsonValue(traj, '', pretty ? 2 : 0, 0, write, new Set<object>(), indentCache);
    write('\n');
    return;
  }

  if (options.format === 'usf') {
    if (envelopes.length === 0) return;
    if (envelopes.length === 1 && pretty) {
      const prepared = prepareForProfile(envelopes[0], profile);
      streamJsonValue(prepared, '', 2, 0, write, new Set<object>(), indentCache);
      write('\n');
      return;
    }
    for (const env of envelopes) {
      const prepared = prepareForProfile(env, profile);
      streamJsonValue(prepared, '', 0, 0, write, new Set<object>(), indentCache);
      write('\n');
    }
    return;
  }

  throw new Error(`Unsupported trace format: ${String(options.format)}`);
}

/** Serialize 1..N `UsfEnvelope`s to `usf` (JSON / JSONL), `atif` (single-session JSON), or `sts` (JSONL). */
export function serializeTrace(
  envelopes: readonly UsfEnvelope[],
  options: { readonly format: UsfTraceFormat; readonly profile?: UsfProfile; readonly pretty?: boolean },
): string {
  const chunks: string[] = [];
  writeSerializedTrace(envelopes, options, (chunk) => chunks.push(chunk));
  return chunks.join('');
}
