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

import type { ThreadMessageLike } from '@assistant-ui/react';
import {
  publishedUsf,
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
  type UsfTurn,
  type UsfUserItem,
  type UsfWorkspace,
} from '@obelisk/core/usf-interop';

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
  readonly id: string;
  readonly durationMs?: number;
  readonly itemCount: number;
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
  readonly subagents: number;
  readonly workflows: number;
  readonly thoughts: number;
}

export type SpecialItem = UsfSummaryItem | UsfSystemItem | UsfRunItem | UsfOrphanToolResultItem;

export type UsfMessageMeta =
  | { readonly kind: 'user'; readonly turn: TurnMeta; readonly item: UsfUserItem; readonly media: readonly MediaRef[] }
  | {
      readonly kind: 'assistant';
      readonly turn: TurnMeta;
      /** Source items merged into this message (one in Inspector mode). */
      readonly items: readonly UsfItem[];
      readonly calls: Readonly<Record<string, UsfToolCallPart>>;
      readonly process: ProcessSummary;
    }
  | { readonly kind: 'special'; readonly turn: TurnMeta; readonly item: SpecialItem };

/** `parentId` values marking which side of the process/answer split a part is on. */
export const PROCESS = 'process';
/** @internal Exported for tests. */
export const ANSWER = 'answer';

type LikePart = Exclude<ThreadMessageLike['content'], string>[number];

export function isResolvedEnvelope(envelope: UsfEnvelope): envelope is ResolvedEnvelope {
  return envelope.session.turns.every((turn) => 'items' in turn);
}

/** The envelope as it would be shared: `publishedUsf()` session, no origin, no cwd. */
export function projectEnvelope(envelope: ResolvedEnvelope, profile: UsfProfile): ResolvedEnvelope {
  if (profile === 'local') return envelope;
  const ws = envelope.workspace;
  const workspace: UsfWorkspace | undefined = ws && (ws.project || ws.repo || ws.branch)
    ? {
        ...(ws.project ? { project: ws.project } : {}),
        ...(ws.repo ? { repo: ws.repo } : {}),
        ...(ws.branch ? { branch: ws.branch } : {}),
      }
    : undefined;
  return { ...(workspace ? { workspace } : {}), session: publishedUsf(envelope.session) };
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
  const rest = Math.round(s - m * 60);
  return rest ? `${m}m ${rest}s` : `${m}m`;
}

export function formatTokens(n: number | undefined): string {
  if (!n) return '0';
  if (n < 1000) return String(n);
  return n < 100_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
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

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    // Circular or BigInt input cannot reach here from parsed JSON; show it as text anyway.
    return String(value);
  }
}

function assistantParts(content: UsfAssistantItem['content']): readonly UsfAssistantPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}

type UsfAssistantItem = Extract<UsfItem, { type: 'assistant' }>;

/** Builds the parts of one assistant message from one or more consecutive assistant items. */
function buildAssistant(items: readonly UsfAssistantItem[], turn: TurnMeta, durationMs: number | undefined, id: string): ThreadMessageLike {
  const parts: LikePart[] = [];
  const calls: Record<string, UsfToolCallPart> = {};
  let steps = 0;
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
        });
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
    process: { ...(durationMs !== undefined ? { durationMs } : {}), steps, subagents, workflows, thoughts },
  };
  return {
    id,
    role: 'assistant',
    content: marked,
    createdAt: toDate(items[items.length - 1].at),
    status: { type: 'complete', reason: 'stop' },
    metadata: { custom: { usf: meta } },
  };
}

function buildUser(item: UsfUserItem, turn: TurnMeta, id: string): ThreadMessageLike {
  const parts: LikePart[] = [];
  const media: MediaRef[] = [];
  const content = typeof item.content === 'string' ? [{ type: 'text' as const, text: item.content }] : item.content;
  for (const part of content) {
    if (part.type === 'text') {
      if (part.text.trim()) parts.push({ type: 'text', text: part.text });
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
    status: { type: 'complete', reason: 'stop' },
    metadata: { custom: { usf: meta } },
  };
}

function projectTurn(turn: UsfTurn, index: number, mode: ViewMode, out: ThreadMessageLike[]): void {
  const items = mode === 'reader' ? turn.items.filter((it) => !it.state && it.type !== 'system') : turn.items;
  let first = true;
  let durationPending = turn.duration_ms;
  const meta = (): TurnMeta => {
    const m: TurnMeta = {
      index,
      id: turn.id,
      ...(turn.duration_ms !== undefined ? { durationMs: turn.duration_ms } : {}),
      itemCount: turn.items.length,
      isStart: first,
    };
    first = false;
    return m;
  };
  const nextId = (suffix: string) => `t${index}:${out.length}:${suffix}`;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.type === 'user') {
      out.push(buildUser(item, meta(), nextId(item.id)));
    } else if (item.type === 'assistant') {
      const group: UsfAssistantItem[] = [item];
      if (mode === 'reader') {
        while (i + 1 < items.length && items[i + 1].type === 'assistant') group.push(items[++i] as UsfAssistantItem);
      }
      out.push(buildAssistant(group, meta(), durationPending, nextId(item.id)));
      durationPending = undefined;
    } else {
      out.push(buildSpecial(item, meta(), nextId(item.id)));
    }
  }
}

/** Projects `session` for the given mode. Turn numbering follows the session's own turn order. */
export function toThreadMessages(session: UsfSession, mode: ViewMode): ThreadMessageLike[] {
  const out: ThreadMessageLike[] = [];
  session.turns.forEach((turn, i) => projectTurn(turn, i + 1, mode, out));
  return out;
}

export function readUsfMeta(metadata: { readonly custom?: Record<string, unknown> } | undefined): UsfMessageMeta | undefined {
  const value = metadata?.custom?.usf;
  return value && typeof value === 'object' ? (value as UsfMessageMeta) : undefined;
}

export type ContentCategory = 'prompt' | 'reply' | 'thinking' | 'tool' | 'subagent' | 'context';

/** Legend order of the composition bar. */
export const CONTENT_CATEGORIES: readonly ContentCategory[] = ['prompt', 'reply', 'thinking', 'tool', 'subagent', 'context'];

/** A top-level item and the turn it sits in: enough to open it and scroll to it. */
export interface ItemRef {
  readonly item: UsfItem;
  readonly turnIndex: number;
}

export interface CompositionSlice extends ItemRef {
  readonly category: ContentCategory;
  /** Estimated tokens of text in this slice. A subagent slice belongs to its tool call's item. */
  readonly weight: number;
  readonly rolledBack: boolean;
}

export interface TraceComposition {
  readonly slices: readonly CompositionSlice[];
  readonly totals: Readonly<Record<ContentCategory, number>>;
  readonly total: number;
  /** Model-reported usage; `cached` is the part of `input` served from cache. */
  readonly usage: { readonly input: number; readonly cached: number; readonly output: number };
  readonly tools: { readonly total: number; readonly failed: number; readonly firstFailed?: ItemRef };
  readonly items: number;
  readonly rolledBack: number;
  readonly firstRolledBack?: ItemRef;
}

const WIDE_CHARS = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

/**
 * Rough token count of text: about one token per CJK character and one per
 * four other characters. Good enough to compare parts of one trace.
 * @internal Exported for tests.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const wide = text.match(WIDE_CHARS)?.length ?? 0;
  return wide + Math.ceil((text.length - wide) / 4);
}

function itemsText(items: readonly UsfItem[]): string {
  return items.map(itemText).join('\n');
}

function runText(run: UsfRun): string {
  return run.kind === 'agent' ? itemsText(run.items) : run.agents.map((agent) => itemsText(agent.items)).join('\n');
}

function itemText(item: UsfItem): string {
  switch (item.type) {
    case 'assistant':
      return assistantParts(item.content)
        .map((p) => (p.type === 'tool_call' ? `${safeStringify(p.input)}\n${p.result ? contentText(p.result.content) : ''}` : p.text))
        .join('\n');
    case 'run':
      return runText(item.run);
    default:
      return contentText(item.content);
  }
}

const MAX_SLICES = 96;

/** Where the text of a session goes, in timeline order, plus usage and tool outcomes. */
export function traceComposition(session: UsfSession): TraceComposition {
  const raw: CompositionSlice[] = [];
  const totals: Record<ContentCategory, number> = { prompt: 0, reply: 0, thinking: 0, tool: 0, subagent: 0, context: 0 };
  const usage = { input: 0, cached: 0, output: 0 };
  const tools: { total: number; failed: number; firstFailed?: ItemRef } = { total: 0, failed: 0 };
  let items = 0;
  let rolledBack = 0;
  let firstRolledBack: ItemRef | undefined;

  session.turns.forEach((turn, i) => {
    for (const item of turn.items) {
      items++;
      const ref: ItemRef = { item, turnIndex: i + 1 };
      if (item.state) {
        rolledBack++;
        firstRolledBack ??= ref;
      }
      const fail = () => {
        tools.failed++;
        tools.firstFailed ??= ref;
      };
      const push = (category: ContentCategory, text: string) => {
        const weight = estimateTokens(text);
        if (weight === 0) return;
        totals[category] += weight;
        const last = raw[raw.length - 1];
        if (last && last.item === item && last.category === category) {
          raw[raw.length - 1] = { ...last, weight: last.weight + weight };
        } else {
          raw.push({ category, weight, item, turnIndex: i + 1, rolledBack: Boolean(item.state) });
        }
      };
      if ('usage' in item && item.usage) {
        usage.input += item.usage.input ?? 0;
        usage.cached += item.usage.cached ?? 0;
        usage.output += item.usage.output ?? 0;
      }
      switch (item.type) {
        case 'user':
          push('prompt', contentText(item.content));
          break;
        case 'assistant':
          for (const part of assistantParts(item.content)) {
            if (part.type === 'text') push('reply', part.text);
            else if (part.type === 'reasoning') push('thinking', part.text);
            else {
              tools.total++;
              if (part.result?.error) fail();
              push('tool', `${safeStringify(part.input)}\n${part.result ? contentText(part.result.content) : ''}`);
              for (const run of part.runs ?? []) push('subagent', runText(run));
            }
          }
          break;
        case 'tool_result':
          tools.total++;
          if (item.error) fail();
          push('tool', contentText(item.content));
          break;
        case 'run':
          push('subagent', itemText(item));
          break;
        default:
          push('context', contentText(item.content));
      }
    }
  });

  // Long sessions: fold neighbours of one kind together so the bar stays legible.
  let slices = raw;
  if (raw.length > MAX_SLICES) {
    slices = [];
    for (const slice of raw) {
      const last = slices[slices.length - 1];
      if (last && last.category === slice.category && last.rolledBack === slice.rolledBack) {
        slices[slices.length - 1] = { ...last, weight: last.weight + slice.weight };
      } else {
        slices.push(slice);
      }
    }
  }

  const total = CONTENT_CATEGORIES.reduce((n, c) => n + totals[c], 0);
  return { slices, totals, total, usage, tools, items, rolledBack, ...(firstRolledBack ? { firstRolledBack } : {}) };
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

/** Shell command text when the tool call is a command, otherwise `undefined`. */
export function toolCommand(call: UsfToolCallPart): string | undefined {
  const input = call.input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const obj = input as Record<string, unknown>;
  for (const key of ['command', 'cmd']) {
    const v = obj[key];
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(' ');
  }
  return undefined;
}
