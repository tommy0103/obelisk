// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Runtime-agnostic USF v1 data model, path normalization, published projection,
// and strict schema/digest validation. Zero `node:*` imports.

import type { HarnessKind } from './providers/types.ts';
import { computeUsfTurnId } from './usf-hash.ts';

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
  readonly reasoning?: number;
}

// ── Layer 1: Outer Envelope (provenance, workspace, turn delta refs) ──

export class TraceInputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TraceInputError';
  }
}

export interface UsfOriginParent {
  readonly session_id: string;
  readonly tool_call_id?: string;
}

const MAX_USF_ORIGIN_PARENT_ID_LENGTH = 512;
const REMOTE_MACHINE_SCOPE_PREFIX_RE = /^m_[0-9a-f]{32}@/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

export function validateUsfOriginParent(
  value: unknown,
  label = 'envelope.origin.parent',
): UsfOriginParent | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TraceInputError(`Invalid USF ${label}: must be an object`);
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'session_id' && key !== 'tool_call_id') {
      throw new TraceInputError(`Invalid USF ${label}: unknown field "${key}"`);
    }
  }
  const rawSessionId = obj.session_id;
  if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
    throw new TraceInputError(`Invalid USF ${label}: "session_id" must be non-empty text`);
  }
  // Allow at most one server-applied `m_<32hex>@` prefix on top of the 512-char session ID budget.
  const hasOuterMachinePrefix = REMOTE_MACHINE_SCOPE_PREFIX_RE.test(rawSessionId);
  const unscopedSessionId = hasOuterMachinePrefix ? rawSessionId.slice(35) : rawSessionId;
  if (hasOuterMachinePrefix && REMOTE_MACHINE_SCOPE_PREFIX_RE.test(unscopedSessionId)) {
    throw new TraceInputError(`Invalid USF ${label}: "session_id" must not contain multiple machine prefixes`);
  }
  if (unscopedSessionId.trim().length === 0) {
    throw new TraceInputError(`Invalid USF ${label}: "session_id" must be non-empty text`);
  }
  if (unscopedSessionId.length > MAX_USF_ORIGIN_PARENT_ID_LENGTH) {
    throw new TraceInputError(
      `Invalid USF ${label}: "session_id" exceeds maximum length of ${MAX_USF_ORIGIN_PARENT_ID_LENGTH} characters`,
    );
  }
  if (CONTROL_CHAR_RE.test(rawSessionId)) {
    throw new TraceInputError(`Invalid USF ${label}: "session_id" must not contain control characters`);
  }
  let toolCallId: string | undefined;
  if (Object.hasOwn(obj, 'tool_call_id') && obj.tool_call_id !== undefined) {
    const rawToolCallId = obj.tool_call_id;
    if (typeof rawToolCallId !== 'string' || rawToolCallId.trim().length === 0) {
      throw new TraceInputError(`Invalid USF ${label}: "tool_call_id" must be non-empty text`);
    }
    if (rawToolCallId.length > MAX_USF_ORIGIN_PARENT_ID_LENGTH) {
      throw new TraceInputError(
        `Invalid USF ${label}: "tool_call_id" exceeds maximum length of ${MAX_USF_ORIGIN_PARENT_ID_LENGTH} characters`,
      );
    }
    if (CONTROL_CHAR_RE.test(rawToolCallId)) {
      throw new TraceInputError(`Invalid USF ${label}: "tool_call_id" must not contain control characters`);
    }
    toolCallId = rawToolCallId;
  }
  return {
    session_id: rawSessionId,
    ...(toolCallId !== undefined ? { tool_call_id: toolCallId } : {}),
  };
}

export interface UsfOrigin {
  readonly machine_id: string;
  readonly machine_name?: string;
  readonly source_ref?: string;
  readonly parent?: UsfOriginParent;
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

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
export function isUsfTime(value: unknown): value is string {
  return typeof value === 'string' && TIME.test(value) && !Number.isNaN(Date.parse(value));
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isCausalUsfItem(item: UsfItem): item is UsfUserItem | UsfAssistantItem | UsfSystemItem {
  return item.type === 'user' || item.type === 'assistant' || item.type === 'system';
}

function resolveSegments(segments: readonly string[]): string[] {
  const stack: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return stack;
}

/**
 * Pure-JS cross-platform path normalizer matching `node:path.posix.normalize` for
 * POSIX `/...` paths and `node:path.win32.normalize` for Windows drive/UNC paths.
 */
export function normalizeUsfCwd(cwd: unknown): string | null {
  if (typeof cwd !== 'string') return null;
  const trimmed = cwd.trim();
  if (!trimmed) return null;

  const driveMatch = /^([A-Za-z]:)[\\/](.*)$/.exec(trimmed);
  if (driveMatch) {
    const drive = driveMatch[1];
    const rest = driveMatch[2];
    const stack = resolveSegments(rest.split(/[\\/]+/));
    if (stack.length === 0) return `${drive}\\`;
    const trailing = /[\\/]$/.test(trimmed) ? '\\' : '';
    return `${drive}\\${stack.join('\\')}${trailing}`;
  }

  const uncMatch = /^\\\\([^\\/]+)\\([^\\/]+)(?:[\\/](.*))?$/.exec(trimmed);
  if (uncMatch) {
    const server = uncMatch[1];
    const share = uncMatch[2];
    const rest = uncMatch[3] ?? '';
    const stack = resolveSegments(rest.split(/[\\/]+/));
    if (stack.length === 0) return `\\\\${server}\\${share}\\`;
    const trailing = /[\\/]$/.test(trimmed) ? '\\' : '';
    return `\\\\${server}\\${share}\\${stack.join('\\')}${trailing}`;
  }

  if (trimmed.startsWith('/')) {
    const stack = resolveSegments(trimmed.split('/'));
    if (stack.length === 0) return '/';
    const trailing = trimmed.endsWith('/') ? '/' : '';
    return `/${stack.join('/')}${trailing}`;
  }

  return null;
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
  const hasExplicitParent = items.some((it) => isCausalUsfItem(it) && it.parent !== undefined);
  const localEffectiveParent = new Map<string, string | null>();
  let prevLocalCausal: string | null = null;
  for (const item of items) {
    if (!isCausalUsfItem(item)) continue;
    const eff = item.parent !== undefined ? item.parent : prevLocalCausal;
    localEffectiveParent.set(item.id, eff);
    prevLocalCausal = item.id;
  }

  const visible = items.filter((item) => !item.state);
  const visibleCausalIds = new Set(visible.filter(isCausalUsfItem).map((it) => it.id));

  let prevVisibleCausal: string | null = null;
  let visibleCausalIndex = 0;

  return visible.map((item): UsfItem => {
    if (!isCausalUsfItem(item)) {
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
    only(where, v, [], ['input', 'cached', 'output', 'reasoning']);
    const fields = object(v);
    for (const [key, count] of Object.entries(fields)) {
      if (!Number.isSafeInteger(count) || (count as number) < 0) {
        bad(where, `"${key}" (${String(count)}) is not a nonnegative integer`);
      }
    }
    if (Object.hasOwn(fields, 'cached')) {
      if (!Object.hasOwn(fields, 'input')) {
        bad(where, '"cached" requires "input"');
      } else if (
        Number.isSafeInteger(fields.input)
        && (fields.input as number) >= 0
        && Number.isSafeInteger(fields.cached)
        && (fields.cached as number) > (fields.input as number)
      ) {
        bad(where, `"cached" (${String(fields.cached)}) exceeds "input" (${String(fields.input)})`);
      }
    }
    if (Object.hasOwn(fields, 'reasoning')) {
      if (!Object.hasOwn(fields, 'output')) {
        bad(where, '"reasoning" requires "output"');
      } else if (
        Number.isSafeInteger(fields.output)
        && (fields.output as number) >= 0
        && Number.isSafeInteger(fields.reasoning)
        && (fields.reasoning as number) > (fields.output as number)
      ) {
        bad(where, `"reasoning" (${String(fields.reasoning)}) exceeds "output" (${String(fields.output)})`);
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
