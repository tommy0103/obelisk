// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// What a session is made of: its text along the timeline, broken down by the
// kind of text, the model that wrote it and what its tool calls did, and the
// tokens each model reported.

import type { UsfContent, UsfItem, UsfRun, UsfSession, UsfTurn, UsfUsage } from '@obelisk/core/usf-interop';
import { toolShape, type ToolShape } from './tool-shapes.ts';
import { assistantParts, contentText, safeStringify } from './usf-adapter.ts';

type ContentCategory = 'prompt' | 'reply' | 'thinking' | 'tool' | 'subagent' | 'context';

/** What the colours of the chart can stand for. */
export type Dimension = 'kind' | 'model' | 'action';

/** Tokens by key: a category, a model or an action. */
type Breakdown = Readonly<Record<string, number>>;

/** One colour of a dimension, with everything it covers. */
export interface Series {
  readonly label: string;
  /** CSS class that sets the colour. */
  readonly tone: string;
  readonly keys: readonly string[];
  /** Tokens, counting thinking as the harness reported it where it did. */
  readonly weight: number;
  /** Estimated tokens of the text the trace holds: what the chart draws. */
  readonly drawn: number;
}

/** A top-level item and the turn it sits in: enough to open it and scroll to it. */
export interface ItemRef {
  readonly item: UsfItem;
  readonly turnIndex: number;
}

export interface CompositionSlice extends ItemRef {
  readonly category: ContentCategory;
  /** Estimated tokens of text in this slice. A subagent slice belongs to its tool call's item. */
  readonly weight: number;
  readonly by: Readonly<Record<Dimension, Breakdown>>;
  readonly rolledBack: boolean;
}

/** A stretch of a long session: what it is made of, and its heaviest slice to jump to. */
export interface CompositionColumn {
  readonly by: Readonly<Record<Dimension, Breakdown>>;
  readonly weight: number;
  readonly firstTurn: number;
  readonly lastTurn: number;
  readonly heaviest: CompositionSlice;
}

/** Tokens reported for one model, its subagents included. */
export interface ModelUsage {
  readonly label: string;
  readonly tone: string;
  readonly input: number;
  readonly output: number;
  /** Absent when no call reported it: unknown, not zero. */
  readonly thinking?: {
    readonly tokens: number;
    /** Some calls did not report it, so the true count may be higher. */
    readonly partial: boolean;
  };
}

export interface TraceComposition {
  readonly slices: readonly CompositionSlice[];
  /** The same timeline in a fixed number of stretches, when it has too many slices to draw one by one. */
  readonly columns?: readonly CompositionColumn[];
  /** The dimensions worth drawing: always the kind, the others when they tell parts of the session apart. */
  readonly dimensions: Readonly<Partial<Record<Dimension, readonly Series[]>>> & { readonly kind: readonly Series[] };
  readonly totals: Readonly<Record<ContentCategory, number>>;
  readonly total: number;
  /** Model-reported usage; `cached` is the part of `input` served from cache. */
  readonly usage: { readonly input: number; readonly cached: number; readonly output: number };
  /** Number of model calls that reported non-zero usage (subagents included). */
  readonly calls: number;
  /** The same usage by model, largest first. */
  readonly models: readonly ModelUsage[];
  /** Whether the trace says anything about the cache; without it `cached` is unknown, not zero. */
  readonly cacheReported: boolean;
  readonly tools: { readonly total: number; readonly failed: number; readonly firstFailed?: ItemRef };
  readonly items: number;
  readonly rolledBack: number;
  readonly firstRolledBack?: ItemRef;
}

const KIND_SERIES: readonly (readonly [ContentCategory, string])[] = [
  ['prompt', 'Prompts'],
  ['reply', 'Replies'],
  ['thinking', 'Thinking'],
  ['tool', 'Tool calls'],
  ['subagent', 'Subagents'],
  ['context', 'Context'],
];

const ACTION_SERIES = ['Commands', 'Reads', 'Edits', 'Search and web', 'Other tools'] as const;
type Action = (typeof ACTION_SERIES)[number];

const ACTIONS: Partial<Record<ToolShape['kind'], Action>> = {
  shell: 'Commands',
  code: 'Commands',
  read: 'Reads',
  list: 'Reads',
  file: 'Reads',
  write: 'Edits',
  edit: 'Edits',
  search: 'Search and web',
  fetch: 'Search and web',
};

function actionOf(name: string, input: unknown): Action {
  const shape = toolShape(name, input);
  if (shape.kind !== 'calls') return ACTIONS[shape.kind] ?? 'Other tools';
  const actions = new Set(shape.calls.map((call) => ACTIONS[call.kind] ?? 'Other tools'));
  // A program of several kinds of calls is a script, which is how it was run.
  return actions.size === 1 ? [...actions][0] : 'Commands';
}

/** Text a dimension has nothing to say about: a prompt has no model, a reply no tool. */
const NONE = '';
const UNKNOWN_MODEL = '?';

/** `provider/model` and `model` are one model reached in two ways. */
function modelName(model: string | undefined): string {
  // Claude Code writes `<synthetic>` for messages no model wrote.
  return model && !model.startsWith('<') ? model.slice(model.lastIndexOf('/') + 1) || model : UNKNOWN_MODEL;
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

/** Longer sessions have neighbours of one kind folded together. */
const MAX_SLICES = 96;
/** The most slices the bar can hold side by side, and the number of columns that replace it. */
const BAR_SLICES = 48;
/** Colours that can be told apart in a chart this small. */
const MAX_MODELS = 5;

/** Null-prototype map so untrusted model names like `toString` or `constructor` never hit Object.prototype. */
function emptyBreakdown(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function singleBreakdown(key: string, weight: number): Breakdown {
  const map = emptyBreakdown();
  map[key] = weight;
  return map;
}

function add(a: Breakdown, b: Breakdown): Breakdown {
  const sum = Object.assign(emptyBreakdown(), a);
  for (const [key, weight] of Object.entries(b)) sum[key] = (sum[key] ?? 0) + weight;
  return sum;
}

function addAll(a: CompositionSlice['by'], b: CompositionSlice['by']): CompositionSlice['by'] {
  return { kind: add(a.kind, b.kind), model: add(a.model, b.model), action: add(a.action, b.action) };
}

function compositionColumns(slices: readonly CompositionSlice[]): CompositionColumn[] {
  return Array.from({ length: BAR_SLICES }, (_, i) => {
    const part = slices.slice(Math.floor((i * slices.length) / BAR_SLICES), Math.floor(((i + 1) * slices.length) / BAR_SLICES));
    return {
      by: part.slice(1).reduce((by, slice) => addAll(by, slice.by), part[0].by),
      weight: part.reduce((n, s) => n + s.weight, 0),
      firstTurn: part[0].turnIndex,
      lastTurn: part[part.length - 1].turnIndex,
      heaviest: part.reduce((a, b) => (b.weight > a.weight ? b : a)),
    };
  });
}

export function seriesWeight(by: Breakdown, series: Series): number {
  return series.keys.reduce((n, key) => n + (Object.hasOwn(by, key) ? by[key] : 0), 0);
}

function sumOf(totals: Breakdown, keys: readonly string[]): number {
  return keys.reduce((n, key) => n + (Object.hasOwn(totals, key) ? totals[key] : 0), 0);
}

/**
 * Item ids to look for on the page after an overview click, closest first: the
 * item itself, then its neighbours in the same turn (Reader leaves some out).
 */
export function pickCandidates(turns: readonly UsfTurn[], ref: ItemRef): string[] {
  const items = turns[ref.turnIndex - 1]?.items ?? [];
  const at = items.findIndex((it) => it.id === ref.item.id);
  const ids = [ref.item.id];
  if (at < 0) return ids;
  for (let d = 1; d < items.length; d += 1) {
    if (items[at - d]) ids.push(items[at - d].id);
    if (items[at + d]) ids.push(items[at + d].id);
  }
  return ids;
}

function modelSeries(totals: Breakdown, text: Breakdown): Series[] {
  const named = Object.keys(totals).filter((key) => key !== NONE && key !== UNKNOWN_MODEL).sort((a, b) => totals[b] - totals[a]);
  const alone = named.length > MAX_MODELS ? named.slice(0, MAX_MODELS - 1) : named;
  const rest = named.slice(alone.length);
  const make = (label: string, tone: string, keys: readonly string[]): Series => ({ label, tone, keys, weight: sumOf(totals, keys), drawn: sumOf(text, keys) });
  return [
    ...alone.map((name, i) => make(name, `series-${i + 1}`, [name])),
    ...(rest.length ? [make(`${rest.length} other models`, `series-${MAX_MODELS}`, rest)] : []),
    make('Model not recorded', 'cat-unknown', [UNKNOWN_MODEL]),
    make('Prompts and context', 'cat-context', [NONE]),
  ];
}

/** Where the text of a session goes, in timeline order, plus usage and tool outcomes. */
export function traceComposition(session: UsfSession): TraceComposition {
  const raw: CompositionSlice[] = [];
  /** What reported thinking adds to the estimates from its text; that text is often a summary, or missing. */
  let unseen: Record<Dimension, Breakdown> = { kind: emptyBreakdown(), model: emptyBreakdown(), action: emptyBreakdown() };
  const usage = { input: 0, cached: 0, output: 0 };
  let calls = 0;
  const usageBy = new Map<string, { input: number; output: number; reasoning: number; reported: number; unreported: number }>();
  const tools: { total: number; failed: number; firstFailed?: ItemRef } = { total: 0, failed: 0 };
  let cacheReported = false;
  let items = 0;
  let rolledBack = 0;
  let firstRolledBack: ItemRef | undefined;

  const count = (reported: UsfUsage, model: string) => {
    const input = reported.input ?? 0;
    const output = reported.output ?? 0;
    if (input + output > 0) calls++;
    usage.input += input;
    usage.cached += reported.cached ?? 0;
    usage.output += output;
    cacheReported ||= reported.cached !== undefined;
    const own = usageBy.get(model) ?? { input: 0, output: 0, reasoning: 0, reported: 0, unreported: 0 };
    own.input += input;
    own.output += output;
    own.reasoning += reported.reasoning ?? 0;
    if (reported.reasoning !== undefined) own.reported++;
    else if (output) own.unreported++;
    usageBy.set(model, own);
  };

  /** Adds one list of items: a turn's, or those of a run started by `owner`. */
  const visit = (list: readonly UsfItem[], turnIndex: number, owner?: { readonly item: UsfItem; readonly model?: string }) => {
    let counted: UsfUsage | undefined;
    // Thinking text not yet matched to a reported count: some harnesses record it just before the item with the usage.
    let waiting = 0;
    const correct = (weight: number, model: string) => {
      unseen = addAll(unseen, { kind: singleBreakdown(owner ? 'subagent' : 'thinking', weight), model: singleBreakdown(model, weight), action: singleBreakdown(NONE, weight) });
    };
    for (const item of list) {
      // Inherited parent context inside a forked subagent stays in Local Raw Records,
      // but must not inflate Overview Subagents or distort reasoning corrections.
      if (owner && item.state === 'hidden') continue;
      const top = owner?.item ?? item;
      const push = (category: ContentCategory, text: string, model = NONE, action: string = NONE) => {
        const weight = estimateTokens(text);
        if (weight === 0) return;
        const kind = owner ? 'subagent' : category;
        const by = { kind: singleBreakdown(kind, weight), model: singleBreakdown(model, weight), action: singleBreakdown(action, weight) };
        const last = raw[raw.length - 1];
        if (last && last.item === top && last.category === kind) raw[raw.length - 1] = { ...last, weight: last.weight + weight, by: addAll(last.by, by) };
        else raw.push({ category: kind, weight, by, item: top, turnIndex, rolledBack: Boolean(top.state) });
      };
      const pushText = (category: ContentCategory, content: UsfContent, model?: string, action?: string) => push(category, contentText(content), model, action);
      const start = (run: UsfRun) => {
        for (const agent of run.kind === 'agent' ? [run] : run.agents) visit(agent.items, turnIndex, { item: top, ...(agent.model ? { model: agent.model } : {}) });
      };
      const outcome = (failed: boolean) => {
        if (owner) return;
        tools.total++;
        if (!failed) return;
        tools.failed++;
        tools.firstFailed ??= { item, turnIndex };
      };

      if ('usage' in item && item.usage) {
        // Some harnesses record one model call as several items, each with the whole call's usage.
        const { input, cached, output, reasoning } = item.usage;
        if (!counted || counted.input !== input || counted.cached !== cached || counted.output !== output || counted.reasoning !== reasoning) {
          const model = modelName(('model' in item ? item.model : undefined) ?? owner?.model);
          count(item.usage, model);
          // The count replaces the estimate. A zero next to thinking text is not a count.
          if (reasoning) correct(reasoning - waiting, model);
          waiting = 0;
        }
        counted = item.usage;
      }
      switch (item.type) {
        case 'user':
          counted = undefined;
          waiting = 0;
          pushText('prompt', item.content);
          break;
        case 'assistant': {
          const model = modelName(item.model ?? owner?.model);
          for (const part of assistantParts(item.content)) {
            if (part.type === 'text') push('reply', part.text, model);
            else if (part.type === 'reasoning') {
              push('thinking', part.text, model);
              if (!item.usage) waiting += estimateTokens(part.text);
              else if (item.usage.reasoning) correct(-estimateTokens(part.text), model);
            }
            else {
              outcome(part.result?.error === true);
              push('tool', `${safeStringify(part.input)}\n${part.result ? contentText(part.result.content) : ''}`, model, actionOf(part.name, part.input));
              part.runs?.forEach(start);
            }
          }
          break;
        }
        case 'tool_result':
          outcome(item.error === true);
          pushText('tool', item.content, UNKNOWN_MODEL, 'Other tools');
          break;
        case 'run':
          start(item.run);
          break;
        default:
          pushText('context', item.content);
      }
    }
  };

  session.turns.forEach((turn, i) => {
    for (const item of turn.items) {
      items++;
      if (!item.state) continue;
      rolledBack++;
      firstRolledBack ??= { item, turnIndex: i + 1 };
    }
    visit(turn.items, i + 1);
  });

  // Long sessions: fold neighbours of one kind together so the bar stays legible.
  let slices = raw;
  if (raw.length > MAX_SLICES) {
    slices = [];
    for (const slice of raw) {
      const last = slices[slices.length - 1];
      if (last && last.category === slice.category && last.rolledBack === slice.rolledBack) {
        slices[slices.length - 1] = { ...last, weight: last.weight + slice.weight, by: addAll(last.by, slice.by) };
      } else {
        slices.push(slice);
      }
    }
  }

  const sums = (dimension: Dimension): Breakdown => {
    const sum = emptyBreakdown();
    for (const slice of raw) for (const [key, weight] of Object.entries(slice.by[dimension])) sum[key] = (sum[key] ?? 0) + weight;
    return sum;
  };
  const text = { kind: sums('kind'), model: sums('model'), action: sums('action') };
  const real = addAll(text, unseen);
  const totals = Object.fromEntries(KIND_SERIES.map(([key]) => [key, real.kind[key] ?? 0])) as Record<ContentCategory, number>;
  const present = (series: readonly Series[]) => series.filter((s) => s.weight > 0);
  // A model may have reported usage without leaving any text.
  const modelTotals = emptyBreakdown();
  for (const name of usageBy.keys()) modelTotals[name] = 0;
  Object.assign(modelTotals, real.model);
  const everyModel = modelSeries(modelTotals, text.model);
  const actionSeries = present([
    ...ACTION_SERIES.map((label, i) => ({ label, tone: `series-${i + 1}`, keys: [label], weight: real.action[label] ?? 0, drawn: text.action[label] ?? 0 })),
    { label: 'Not tool calls', tone: 'cat-context', keys: [NONE], weight: real.action[NONE] ?? 0, drawn: text.action[NONE] ?? 0 },
  ]);
  const shown = present(everyModel);
  const colours = (series: readonly Series[]) => series.filter((s) => s.tone.startsWith('series-')).length;

  const models = everyModel
    .map(({ label, tone, keys }) => {
      const sum = (field: 'input' | 'output' | 'reasoning' | 'reported' | 'unreported') => keys.reduce((n, key) => n + (usageBy.get(key)?.[field] ?? 0), 0);
      return {
        label,
        tone,
        input: sum('input'),
        output: sum('output'),
        ...(sum('reported') > 0 ? { thinking: { tokens: sum('reasoning'), partial: sum('unreported') > 0 } } : {}),
      };
    })
    .filter((model) => model.input + model.output > 0)
    .sort((a, b) => b.input + b.output - a.input - a.output);

  return {
    slices,
    ...(slices.length > BAR_SLICES ? { columns: compositionColumns(raw) } : {}),
    dimensions: {
      kind: present(KIND_SERIES.map(([key, label]) => ({ label, tone: `cat-${key}`, keys: [key], weight: totals[key], drawn: text.kind[key] ?? 0 }))),
      ...(colours(shown) > 1 ? { model: shown } : {}),
      ...(colours(actionSeries) > 1 ? { action: actionSeries } : {}),
    },
    totals,
    total: sumOf(totals, Object.keys(totals)),
    usage,
    calls,
    models,
    cacheReported,
    tools,
    items,
    rolledBack,
    ...(firstRolledBack ? { firstRolledBack } : {}),
  };
}
