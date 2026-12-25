// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Pure projection of a USF session onto assistant-ui `ThreadMessageLike`s.
//
// Reader mode shows what a person would read: rolled-back drafts and system
// events are left out, and consecutive assistant items of a turn collapse into
// one message whose leading reasoning, tool calls and narration are marked as
// "process" and whose trailing text is the "answer". Inspector mode keeps one
// message per USF item, including rolled-back and system items, so every
// message maps back to exactly one item of the source trace.

import { fromThreadMessageLike, type ThreadMessage, type ThreadMessageLike } from '@assistant-ui/react';
import {
  publishedUsf,
  type UsfAgentRun,
  type UsfAssistantPart,
  type UsfContent,
  type UsfEnvelope,
  type UsfItem,
  type UsfOrigin,
  type UsfOrphanToolResultItem,
  type UsfProfile,
  type UsfRun,
  type UsfRunItem,
  type UsfSession,
  type UsfSummaryItem,
  type UsfSystemItem,
  type UsfToolCallPart,
  type UsfUserItem,
  type UsfWorkspace,
} from '@obelisk/core/usf-interop';
import { spokenText } from './spoken-text.ts';

export type ViewMode = 'reader' | 'inspector';

/** A parsed envelope whose turns are all inline (no unresolved `{ ref }`). */
export interface ResolvedEnvelope {
  readonly origin?: UsfOrigin;
  readonly workspace?: UsfWorkspace;
  readonly session: UsfSession;
}

export interface TurnMeta {
  /** 1-based position of the turn in the projected session. */
  readonly index: number;
  readonly durationMs?: number;
  /** True on the first message projected from this turn. */
  readonly isStart: boolean;
}

export interface MediaRef {
  readonly kind: 'image' | 'file';
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ProcessSummary {
  /** Turn duration, carried by the first assistant message of the turn. */
  readonly durationMs?: number;
  readonly steps: number;
  readonly failed: number;
  readonly subagents: number;
  readonly workflows: number;
  readonly thoughts: number;
}

export type SpecialItem = UsfSummaryItem | UsfSystemItem | UsfOrphanToolResultItem;

export type UsfMessageMeta =
  | { readonly kind: 'user'; readonly turn: TurnMeta; readonly item: UsfUserItem; readonly media: readonly MediaRef[] }
  | {
      readonly kind: 'assistant';
      readonly turn: TurnMeta;
      /** Source items merged into this message (one in Inspector mode, none for a workflow's agent). */
      readonly items: readonly UsfItem[];
      readonly calls: Readonly<Record<string, UsfToolCallPart>>;
      /** Runs behind this message's synthetic parts, by `toolCallId`. */
      readonly runs?: Readonly<Record<string, UsfRun>>;
      readonly process: ProcessSummary;
    }
  | { readonly kind: 'special'; readonly turn: TurnMeta; readonly item: SpecialItem };

/**
 * Tool names of the synthetic tool-call parts that carry a run on its own: an
 * agent of a workflow, or a run item that is not attached to a tool call.
 * Their nested conversation travels in the part's `messages`, which
 * assistant-ui renders with `MessagePartPrimitive.Messages`.
 */
export const AGENT_TOOL = 'usf.agent';
export const WORKFLOW_TOOL = 'usf.workflow';

/** Facts about a run carried in a synthetic part's `args`. */
export interface RunArgs {
  readonly name: string;
  readonly model?: string;
  readonly status?: string;
  readonly durationMs?: number;
  readonly toolCalls?: number;
  readonly agents?: number;
  readonly description?: string;
  readonly phase?: string;
  /** First agent of its phase within a workflow. */
  readonly phaseStart?: boolean;
}

/** `parentId` values marking which side of the process/answer split a part is on. */
export const PROCESS = 'process';
/** @internal Exported for tests. */
export const ANSWER = 'answer';

type LikePart = Exclude<ThreadMessageLike['content'], string>[number];

export function isResolvedEnvelope(envelope: UsfEnvelope): envelope is ResolvedEnvelope {
  return envelope.session.turns.every((turn) => 'items' in turn);
}

const published = new WeakMap<ResolvedEnvelope, ResolvedEnvelope>();

/** The envelope as it would be shared: `publishedUsf()` session, no origin, no cwd. */
export function projectEnvelope(envelope: ResolvedEnvelope, profile: UsfProfile): ResolvedEnvelope {
  if (profile === 'local') return envelope;
  const known = published.get(envelope);
  if (known) return known;
  const ws = envelope.workspace;
  const workspace: UsfWorkspace | undefined = ws && (ws.project || ws.repo || ws.branch)
    ? {
        ...(ws.project ? { project: ws.project } : {}),
        ...(ws.repo ? { repo: ws.repo } : {}),
        ...(ws.branch ? { branch: ws.branch } : {}),
      }
    : undefined;
  const projected = { ...(workspace ? { workspace } : {}), session: publishedUsf(envelope.session) };
  published.set(envelope, projected);
  return projected;
}

export function contentText(content: UsfContent): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => (part.type === 'text' ? part.text : `[${part.media_type}, ${formatBytes(part.blob.bytes)}]`))
    .join('\n');
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const [big, small] = h < 24 ? [`${h}h`, m % 60 && `${m % 60}m`] : [`${Math.floor(h / 24)}d`, h % 24 && `${h % 24}h`];
    return small ? `${big} ${small}` : big;
  }
  const rest = Math.round(s - m * 60);
  return rest ? `${m}m ${rest}s` : `${m}m`;
}

export function formatTokens(n: number | undefined): string {
  if (!n) return '0';
  if (n < 1000) return String(n);
  if (n < 999_500) return n < 100_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
  return n < 100_000_000 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1e6)}M`;
}

function toDate(at: string | undefined): Date | undefined {
  if (!at) return undefined;
  const t = Date.parse(at);
  return Number.isNaN(t) ? undefined : new Date(t);
}

function toolArgs(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : { input };
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    // Circular or BigInt input cannot reach here from parsed JSON; show it as text anyway.
    return String(value);
  }
}

export function assistantParts(content: UsfAssistantItem['content']): readonly UsfAssistantPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

type UsfAssistantItem = Extract<UsfItem, { type: 'assistant' }>;

const COMPLETE = { type: 'complete', reason: 'stop' } as const;

type TurnFactory = () => TurnMeta;

export function runArgs(run: UsfRun, extra: { phaseStart?: boolean } = {}): RunArgs {
  const base = {
    ...(run.status ? { status: run.status } : {}),
    ...(run.duration_ms !== undefined ? { durationMs: run.duration_ms } : {}),
  };
  if (run.kind === 'workflow') return { name: run.name || 'Workflow', agents: run.agents.length, ...base };
  const name = run.name || run.label || run.description || 'Subagent';
  return {
    name,
    ...(run.model ? { model: run.model } : {}),
    ...(run.tool_calls !== undefined ? { toolCalls: run.tool_calls } : {}),
    ...(run.description && run.description !== name ? { description: run.description } : {}),
    ...(run.phase ? { phase: run.phase } : {}),
    ...base,
    ...(extra.phaseStart ? { phaseStart: true } : {}),
  };
}

function toThread(likes: readonly ThreadMessageLike[], prefix: string): ThreadMessage[] {
  return likes.map((like, i) => fromThreadMessageLike(like, like.id ?? `${prefix}:${i}`, COMPLETE));
}

/** A run's items as the nested thread of the part that carries it. */
function nestedThread(items: readonly UsfItem[], mode: ViewMode, turn: TurnMeta, prefix: string): ThreadMessage[] {
  const nestedTurn = (): TurnMeta => ({ index: turn.index, isStart: false });
  return toThread(projectItems(items, mode, nestedTurn, undefined, prefix, true), prefix);
}

function agentPart(agent: UsfAgentRun, mode: ViewMode, turn: TurnMeta, phaseStart: boolean): LikePart {
  const args = runArgs(agent, { phaseStart });
  return {
    type: 'tool-call',
    toolCallId: `agent:${agent.id}`,
    toolName: AGENT_TOOL,
    args: args as never,
    argsText: JSON.stringify(args),
    messages: nestedThread(agent.items, mode, turn, `agent:${agent.id}`),
    parentId: ANSWER,
  } as LikePart;
}

/** A message holding one run as a synthetic tool-call part. */
function runMessage(run: UsfRun, part: LikePart, items: readonly UsfItem[], turn: TurnMeta, id: string): ThreadMessageLike {
  const callId = part.type === 'tool-call' ? part.toolCallId : undefined;
  const meta: UsfMessageMeta = {
    kind: 'assistant',
    turn,
    items,
    calls: {},
    ...(callId ? { runs: { [callId]: run } } : {}),
    process: { steps: 0, failed: 0, subagents: 0, workflows: 0, thoughts: 0 },
  };
  return { id, role: 'assistant', content: [part], status: COMPLETE, metadata: { custom: { usf: meta } } };
}

/**
 * What a tool call that started runs shows when opened: a lone subagent's own
 * conversation, or one message per agent (each carrying that agent as a nested
 * call) for workflows and several runs.
 */
function runThread(runs: readonly UsfRun[], mode: ViewMode, turn: TurnMeta, prefix: string): ThreadMessage[] {
  if (runs.length === 1 && runs[0].kind === 'agent') return nestedThread(runs[0].items, mode, turn, prefix);
  const likes: ThreadMessageLike[] = [];
  for (const run of runs) {
    let lastPhase: string | undefined;
    for (const agent of run.kind === 'agent' ? [run] : run.agents) {
      const phaseStart = Boolean(agent.phase) && agent.phase !== lastPhase;
      lastPhase = agent.phase;
      likes.push(runMessage(agent, agentPart(agent, mode, turn, phaseStart), [], turn, `${prefix}:${agent.id}`));
    }
  }
  return toThread(likes, prefix);
}

/** Builds the parts of one assistant message from one or more consecutive assistant items. */
function buildAssistant(items: readonly UsfAssistantItem[], mode: ViewMode, turn: TurnMeta, durationMs: number | undefined, id: string): ThreadMessageLike {
  const parts: LikePart[] = [];
  const calls: Record<string, UsfToolCallPart> = {};
  let steps = 0;
  let failed = 0;
  let subagents = 0;
  let workflows = 0;
  let thoughts = 0;

  for (const item of items) {
    for (const part of assistantParts(item.content)) {
      if (part.type === 'text') {
        if (part.text.trim()) parts.push({ type: 'text', text: part.text });
      } else if (part.type === 'reasoning') {
        if (part.text.trim()) {
          parts.push({ type: 'reasoning', text: part.text });
          thoughts++;
        }
      } else {
        let callId = part.id || `call_${parts.length}`;
        while (Object.hasOwn(calls, callId)) callId = `${callId}~`;
        calls[callId] = part;
        steps++;
        if (part.result?.error === true) failed++;
        for (const run of part.runs ?? []) {
          if (run.kind === 'agent') subagents++;
          else workflows++;
        }
        parts.push({
          type: 'tool-call',
          toolCallId: callId,
          toolName: part.name,
          args: toolArgs(part.input) as never,
          argsText: safeStringify(part.input),
          ...(part.result ? { result: contentText(part.result.content), isError: part.result.error === true } : {}),
          ...(part.runs?.length ? { messages: runThread(part.runs, mode, turn, `${id}:${callId}`) } : {}),
        } as LikePart);
      }
    }
  }

  // Trailing text is the answer; everything before the last non-text part is process.
  let answerStart = parts.length;
  while (answerStart > 0 && parts[answerStart - 1].type === 'text') answerStart--;
  const marked = parts.map((part, i) => ({ ...part, parentId: i >= answerStart ? ANSWER : PROCESS }) as LikePart);

  const meta: UsfMessageMeta = {
    kind: 'assistant',
    turn,
    items,
    calls,
    process: { ...(durationMs !== undefined ? { durationMs } : {}), steps, failed, subagents, workflows, thoughts },
  };
  return {
    id,
    role: 'assistant',
    content: marked,
    createdAt: toDate(items[items.length - 1].at),
    status: COMPLETE,
    metadata: { custom: { usf: meta } },
  };
}

/** A run item not attached to any tool call becomes a message holding the run as a nested call. */
function buildRunItem(item: UsfRunItem, mode: ViewMode, turn: TurnMeta, id: string): ThreadMessageLike {
  const { run } = item;
  const part: LikePart = run.kind === 'agent'
    ? agentPart(run, mode, turn, false)
    : ({
        type: 'tool-call',
        toolCallId: `workflow:${run.id}`,
        toolName: WORKFLOW_TOOL,
        args: runArgs(run) as never,
        argsText: JSON.stringify(runArgs(run)),
        messages: runThread([run], mode, turn, `${id}:${run.id}`),
        parentId: ANSWER,
      } as LikePart);
  return { ...runMessage(run, part, [item], turn, id), createdAt: toDate(item.at) };
}

function buildUser(item: UsfUserItem, mode: ViewMode, turn: TurnMeta, id: string): ThreadMessageLike {
  const parts: LikePart[] = [];
  const media: MediaRef[] = [];
  const content = typeof item.content === 'string' ? [{ type: 'text' as const, text: item.content }] : item.content;
  for (const part of content) {
    if (part.type === 'text') {
      const text = mode === 'reader' ? spokenText(part.text) : part.text;
      if (text.trim()) parts.push({ type: 'text', text });
    } else {
      media.push({ kind: part.type, mediaType: part.media_type, bytes: part.blob.bytes, sha256: part.blob.sha256 });
    }
  }
  const meta: UsfMessageMeta = { kind: 'user', turn, item, media };
  return { id, role: 'user', content: parts, createdAt: toDate(item.at), metadata: { custom: { usf: meta } } };
}

function buildSpecial(item: SpecialItem, turn: TurnMeta, id: string): ThreadMessageLike {
  const meta: UsfMessageMeta = { kind: 'special', turn, item };
  return {
    id,
    role: 'assistant',
    content: [],
    createdAt: toDate(item.at),
    status: COMPLETE,
    metadata: { custom: { usf: meta } },
  };
}

/** True when a user item carries only harness-injected text and no media attachments. */
function isHarnessOnlyUser(item: UsfUserItem): boolean {
  if (typeof item.content === 'string') return Boolean(item.content.trim()) && !spokenText(item.content);
  if (item.content.some((part) => part.type !== 'text')) return false;
  const hasRawText = item.content.some((part) => part.type === 'text' && part.text.trim() !== '');
  const hasSpoken = item.content.some((part) => part.type === 'text' && spokenText(part.text).trim() !== '');
  return hasRawText && !hasSpoken;
}

/** Projects a list of items (a turn, or the items of a run) onto thread messages. */
function projectItems(
  all: readonly UsfItem[],
  mode: ViewMode,
  turn: TurnFactory,
  durationMs: number | undefined,
  prefix: string,
  nested = false,
): ThreadMessageLike[] {
  // In a nested subagent thread, keep active `task` system items only as turn boundaries
  // so Reader mode never merges separate subagent turns into one process fold.
  const items = mode === 'reader'
    ? all.filter((it) => !it.state && (it.type !== 'system' || (nested && it.kind === 'task')))
    : all;
  const out: ThreadMessageLike[] = [];
  let durationPending = durationMs;
  const usedIds = new Set<string>();
  const nextId = (suffix: string) => {
    let id = `${prefix}:${suffix}`;
    while (usedIds.has(id)) id = `${id}~`;
    usedIds.add(id);
    return id;
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (mode === 'reader' && item.type === 'system') continue;
    if (item.type === 'user') {
      // A message the harness wrote on its own says nothing the person did.
      if (mode === 'reader' && isHarnessOnlyUser(item)) continue;
      out.push(buildUser(item, mode, turn(), nextId(item.id)));
    } else if (item.type === 'assistant') {
      const group: UsfAssistantItem[] = [item];
      if (mode === 'reader') {
        while (i + 1 < items.length && items[i + 1].type === 'assistant') group.push(items[++i] as UsfAssistantItem);
      }
      out.push(buildAssistant(group, mode, turn(), durationPending, nextId(item.id)));
      durationPending = undefined;
    } else if (item.type === 'run') {
      out.push(buildRunItem(item, mode, turn(), nextId(item.id)));
    } else {
      out.push(buildSpecial(item, turn(), nextId(item.id)));
    }
  }
  return out;
}

/** Projects `session` for the given mode. Turn numbering follows the session's own turn order. */
export function toThreadMessages(session: UsfSession, mode: ViewMode): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  session.turns.forEach((turn, i) => {
    let first = true;
    const meta = (): TurnMeta => {
      const m: TurnMeta = {
        index: i + 1,
        ...(turn.duration_ms !== undefined ? { durationMs: turn.duration_ms } : {}),
        isStart: first,
      };
      first = false;
      return m;
    };
    out.push(...projectItems(turn.items, mode, meta, turn.duration_ms, `t${i + 1}`, session.started_by === 'agent'));
  });
  return out;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

/**
 * `next`, with every message that says the same as before as the same object:
 * the thread renders only messages whose object changed.
 */
export function keepUnchanged(previous: readonly ThreadMessageLike[], next: ThreadMessageLike[]): ThreadMessageLike[] {
  const known = new Map(previous.map((message) => [message.id, message]));
  return next.map((message) => {
    const old = known.get(message.id);
    return old && sameValue(old, message) ? old : message;
  });
}

export function readUsfMeta(metadata: { readonly custom?: Record<string, unknown> } | undefined): UsfMessageMeta | undefined {
  const value = metadata?.custom?.usf;
  return value && typeof value === 'object' ? (value as UsfMessageMeta) : undefined;
}

/** One-line human summary of a tool call, e.g. the shell command or the file it read. */
export function summarizeToolCall(call: UsfToolCallPart): string {
  const input = call.input;
  if (typeof input === 'string' && input.trim()) return input.trim().split('\n')[0];
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    for (const key of ['command', 'cmd']) {
      const v = obj[key];
      if (typeof v === 'string' && v.trim()) return v.trim().split('\n')[0];
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
    }
    const target = call.file ?? obj.file_path ?? obj.path ?? obj.url ?? obj.pattern ?? obj.query;
    if (typeof target === 'string' && target) return `${call.name} ${target}`;
    if (typeof obj.description === 'string' && obj.description) return obj.description;
    const firstString = Object.values(obj).find((v): v is string => typeof v === 'string' && v.trim() !== '');
    if (firstString) return `${call.name} ${firstString.split('\n')[0]}`;
  }
  return call.file ? `${call.name} ${call.file}` : call.name;
}

/** What the last reply of a subagent says. */
export function closingText(run: UsfRun | undefined): string | undefined {
  if (run?.kind !== 'agent') return undefined;
  const last = run.items.findLast((item) => item.type === 'assistant' && !item.state);
  if (last?.type !== 'assistant') return undefined;
  const text = assistantParts(last.content).findLast((p) => p.type === 'text');
  return text?.type === 'text' ? text.text.trim() || undefined : undefined;
}

/**
 * One paragraph saying what a run came to: what it returned, else its last
 * reply, else what it was asked. Structured output says little in a line, so
 * it gives way to the next.
 */
export function runSummary(run: UsfRun | undefined, result: string | undefined, task: string | undefined): string | undefined {
  for (const text of [result, closingText(run), task]) {
    const trimmed = text?.trim();
    if (!trimmed || /^[[{<]/.test(trimmed)) continue;
    const plain = trimmed
      .slice(0, 600)
      .replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/gm, '')
      .replace(/\*\*|`+/g, '')
      .replace(/\s+/g, ' ');
    return plain;
  }
  return undefined;
}
