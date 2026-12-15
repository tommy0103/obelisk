// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import type { HarnessKind } from './types.ts';

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(raw: unknown): JsonRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

export interface DecodedSessionConfig {
  cwd: string | null;
  providerId: string | null;
  modelId: string | null;
  collaborationRole: 'leader' | 'member';
  initialTitle: string | null;
}

export function decodeSessionConfig(raw: unknown): DecodedSessionConfig {
  const obj = parseJsonObject(raw);
  const model = obj && isRecord(obj.model) ? obj.model : null;
  const role = obj?.collaborationRole === 'member' ? 'member' : 'leader';
  return {
    cwd: nonEmptyString(obj?.cwd),
    providerId: nonEmptyString(model?.providerId),
    modelId: nonEmptyString(model?.modelId),
    collaborationRole: role,
    initialTitle: nonEmptyString(obj?.initialTitle),
  };
}

export interface DecodedBranchRecord {
  id: string;
  parent: string | null;
  branchPoint: number | null;
  createAnchor: number | null;
  title: string | null;
}

export function decodeBranchRecord(raw: unknown, fallbackId = ''): DecodedBranchRecord | null {
  const obj = parseJsonObject(raw);
  if (!obj) return fallbackId ? { id: fallbackId, parent: null, branchPoint: null, createAnchor: null, title: null } : null;
  const id = nonEmptyString(obj.id) ?? fallbackId;
  if (!id) return null;
  return {
    id,
    parent: nonEmptyString(obj.parent),
    branchPoint: nonNegativeInt(obj.branch_point),
    createAnchor: nonNegativeInt(obj.create_anchor),
    title: nonEmptyString(obj.title),
  };
}

export function extractAgentProfileName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseJsonObject(trimmed);
  if (parsed) return nonEmptyString(parsed.name);
  return trimmed;
}

export interface DecodedUsage {
  input: number | null;
  output: number | null;
}

// Upstream dim-agent-aimux/src/stream.rs sets promptTokens = input_tokens.total
// and completionTokens = output_tokens.total. Cache and reasoning counts are
// subsets and MUST NOT be added again.
/** @internal Exported for tests. */
export function decodeUsageTokens(raw: unknown): DecodedUsage {
  if (!isRecord(raw)) return { input: null, output: null };
  return {
    input: nonNegativeInt(raw.promptTokens),
    output: nonNegativeInt(raw.completionTokens),
  };
}

export interface DecodedWireEvent {
  id: string;
  sequence: number;
  rowSequence?: number;
  createAt: number | null;
  kind: string;
  data: JsonRecord;
  parentCallId: string | null;
}

function decodeAgentEvent(
  raw: unknown,
  inheritedTurnId?: string | null,
  inheritedRequestId?: string | null,
  rowSequence?: number,
): DecodedWireEvent | null {
  if (!isRecord(raw)) return null;
  const type = nonEmptyString(raw.type);
  const name = nonEmptyString(raw.name);
  const seq = nonNegativeInt(raw.sequence);
  if (!type || !name || seq === null) return null;
  const rawData = isRecord(raw.data) ? raw.data : {};
  let data: JsonRecord = rawData;
  if (
    (inheritedTurnId && rawData.turn_id === undefined)
    || (inheritedRequestId && rawData.request_id === undefined)
  ) {
    data = {
      ...rawData,
      ...(inheritedTurnId && rawData.turn_id === undefined ? { turn_id: inheritedTurnId } : {}),
      ...(inheritedRequestId && rawData.request_id === undefined ? { request_id: inheritedRequestId } : {}),
    };
  }
  return {
    id: nonEmptyString(raw.id) ?? `seq-${seq}`,
    sequence: seq,
    ...(rowSequence !== undefined ? { rowSequence } : {}),
    createAt: nonNegativeInt(raw.create_at),
    kind: `${type}/${name}`,
    data,
    parentCallId: nonEmptyString(raw.parent_call_id),
  };
}

export function decodeRowBody(body: unknown, rowSequence?: number): DecodedWireEvent[] {
  const row = parseJsonObject(body);
  if (!row) return [];
  if (row.encoding === 'event') {
    const rec = isRecord(row.record) ? row.record : null;
    const ev = rec ? decodeAgentEvent(rec.event, undefined, undefined, rowSequence) : null;
    return ev ? [ev] : [];
  }
  if (row.encoding === 'output') {
    const turnId = nonEmptyString(row.turn_id);
    const requestId = nonEmptyString(row.request_id);
    const records = Array.isArray(row.records) ? row.records : [];
    const out: DecodedWireEvent[] = [];
    for (const entry of records) {
      if (!isRecord(entry)) continue;
      const ev = decodeAgentEvent(entry.event, turnId, requestId, rowSequence);
      if (ev) out.push(ev);
    }
    return out;
  }
  return [];
}

// Exact 24 markers from crates/dim-agent-types/src/markup.rs.
const DIM_MARKER_KINDS: ReadonlyMap<string, HarnessKind> = new Map([
  ['dim-skill', 'skill'],
  ['dim-summary', 'compaction'],
  ['dim-digest', 'compaction'],
  ['dim-shell-input', 'command'],
  ['dim-notification', 'notification'],
  ['dim-event', 'notification'],
  ['dim-event-guide', 'notification'],
  ['dim-scheduler', 'notification'],
  ['dim-branch-idle', 'notification'],
  ['dim-branch-ended', 'notification'],
  ['dim-agent-report', 'result'],
  ['dim-agent-message', 'result'],
  ['dim-branch-message', 'result'],
  ['dim-hooks', 'reminder'],
  ['dim-rule', 'reminder'],
  ['dim-state', 'reminder'],
  ['dim-goal', 'reminder'],
  ['dim-branch-line', 'reminder'],
  ['dim-branch-lines', 'reminder'],
  ['dim-branch-parent', 'reminder'],
  ['dim-agent-approval', 'reminder'],
  ['dim-agent-approval-ended', 'reminder'],
  ['dim-thread', 'attachment'],
  ['dim-workflow', 'task'],
]);

const DIM_MARKERS = [...DIM_MARKER_KINDS.keys()];

// Matches Rust char::is_whitespace (U+FEFF is NOT whitespace; U+0085 IS).
function isRustWhitespace(ch: string): boolean {
  return ch !== '\uFEFF' && (ch === '\u0085' || /\s/.test(ch));
}

function matchDimMarkupTag(text: string): string | null {
  if (!text.startsWith('<')) return null;
  const open = text.slice(1);
  for (const marker of DIM_MARKERS) {
    if (!open.startsWith(marker)) continue;
    const next = open[marker.length];
    if (next === '>' || (next !== undefined && isRustWhitespace(next))) {
      return marker;
    }
  }
  return null;
}

/** @internal Exported for tests. */
export function classifyDimMarkup(
  text: string,
  index: number,
  isRawBlock: boolean,
): HarnessKind | null {
  if (!isRawBlock && index === 0) return null;
  const tag = matchDimMarkupTag(text);
  if (tag !== null) return DIM_MARKER_KINDS.get(tag) ?? 'other';
  return isRawBlock ? 'other' : null;
}

function unescapeXmlEntities(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', '\'')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** @internal Exported for tests. */
export function extractSkillName(text: string): string | null {
  if (matchDimMarkupTag(text) !== 'dim-skill') return null;
  const closeAngle = text.indexOf('>');
  if (closeAngle < 0) return null;
  const header = text.slice(0, closeAngle);
  const match = /\bname\s*=\s*"([^"]*)"/.exec(header);
  if (!match?.[1]) return null;
  const decoded = unescapeXmlEntities(match[1]).trim();
  return decoded.length > 0 ? decoded : null;
}

export interface StoredBranchInfo {
  info: DecodedBranchRecord;
  head: number;
}

export interface ActiveBranchSegment {
  branchId: string;
  maxSequence: number;
}

export interface ActiveBranchResolution {
  defaultBranchId: string;
  activeSegments: ActiveBranchSegment[];
  activeCutoffByBranch: Map<string, number>;
}

export function resolveActiveBranches(
  branches: ReadonlyMap<string, StoredBranchInfo>,
  mainEvents: readonly DecodedWireEvent[],
): ActiveBranchResolution {
  let latestDefaultSeq = -1;
  let latestDefaultBranch: string | null = null;
  let latestForkSeq = -1;

  for (const ev of mainEvents) {
    if (ev.kind === 'branch/default' && ev.sequence > latestDefaultSeq) {
      const target = nonEmptyString(ev.data.branch);
      if (target) {
        latestDefaultSeq = ev.sequence;
        latestDefaultBranch = target;
      }
    } else if (ev.kind === 'session/forked' && ev.sequence > latestForkSeq) {
      latestForkSeq = ev.sequence;
    }
  }

  let defaultBranchId = 'main';
  if (
    latestDefaultBranch !== null
    && latestDefaultSeq > latestForkSeq
    && branches.has(latestDefaultBranch)
  ) {
    defaultBranchId = latestDefaultBranch;
  }

  const chain: ActiveBranchSegment[] = [];
  const visited = new Set<string>();
  let currentId: string | null = defaultBranchId;
  let currentMax: number | null = branches.get(defaultBranchId)?.head ?? null;

  while (currentId !== null && !visited.has(currentId)) {
    visited.add(currentId);
    const entry = branches.get(currentId);
    if (!entry) break;
    const maxSeq = currentMax !== null ? Math.min(currentMax, entry.head) : entry.head;
    chain.push({ branchId: currentId, maxSequence: maxSeq });
    if (currentId === 'main' || !entry.info.parent) break;
    const parentId = entry.info.parent;
    currentMax = entry.info.branchPoint ?? branches.get(parentId)?.head ?? null;
    currentId = parentId;
  }

  chain.reverse();
  const activeCutoffByBranch = new Map<string, number>();
  for (const seg of chain) {
    activeCutoffByBranch.set(seg.branchId, seg.maxSequence);
  }

  return { defaultBranchId, activeSegments: chain, activeCutoffByBranch };
}

export interface FoldedToolCall {
  id: string;
  name: string;
  input: JsonRecord;
}

export interface FoldedInputMetaBlock {
  text: string;
  harnessKind: HarnessKind;
  skill: string | null;
}

export interface FoldedInputItem {
  kind: 'input';
  eventId: string;
  sequence: number;
  rowSequence: number;
  createAt: number | null;
  operatorTexts: string[];
  hasOperatorImage: boolean;
  metaBlocks: FoldedInputMetaBlock[];
  withdrawnOrDeleted: boolean;
}

export interface FoldedModelRequestItem {
  kind: 'model-request';
  requestId: string;
  sequence: number;
  rowSequences: number[];
  createAt: number | null;
  model: string | null;
  thinkingParts: string[];
  textParts: string[];
  toolCalls: FoldedToolCall[];
  hasImage: boolean;
  usage: DecodedUsage;
  outcome: { status: 'completed' | 'cancelled' | 'failed'; reason: string | null } | null;
  settledByModelContent: boolean;
}

export interface FoldedToolResultEntry {
  callId: string;
  content: string;
  isError: boolean;
  fileWrittenPath: string | null;
  contextMessages: string[];
}

export interface FoldedToolResultItem {
  kind: 'tool-result';
  sequence: number;
  rowSequence: number;
  createAt: number | null;
  requestId: string | null;
  results: FoldedToolResultEntry[];
}

export interface FoldedCompactionItem {
  kind: 'compaction';
  sequence: number;
  rowSequence: number;
  createAt: number | null;
  summaryText: string;
  usage: DecodedUsage;
}

export interface FoldedInterruptItem {
  kind: 'interrupt';
  sequence: number;
  rowSequence: number;
  createAt: number | null;
  reason: string;
}

export interface FoldedErrorItem {
  kind: 'error';
  sequence: number;
  rowSequence: number;
  createAt: number | null;
  requestId: string | null;
  message: string;
}

export type FoldedTimelineItem =
  | FoldedInputItem
  | FoldedModelRequestItem
  | FoldedToolResultItem
  | FoldedCompactionItem
  | FoldedInterruptItem
  | FoldedErrorItem;

export interface FoldedBranchTimeline {
  items: FoldedTimelineItem[];
  lastModel: string | null;
  earliestTimestampMs: number | null;
  latestTimestampMs: number | null;
}

function flattenToolContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'image') {
      parts.push('[image]');
    }
  }
  return parts.join('\n');
}

function flattenMessageContent(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const part of raw) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

function stripDimSummaryWrapper(text: string): string {
  const trimmed = text.trim();
  const m = /^<(dim-summary|dim-digest)(?:\s[^>]*)?>([\s\S]*?)<\/\1>$/.exec(trimmed);
  return m ? m[2]!.trim() : trimmed;
}

function extractFailureSummary(data: JsonRecord): string {
  const failure = isRecord(data.failure) ? data.failure : null;
  const presentation = isRecord(data.presentation) ? data.presentation : null;
  return (
    nonEmptyString(failure?.reason)
    ?? nonEmptyString(data.error)
    ?? nonEmptyString(presentation?.reason)
    ?? 'Model request failed'
  );
}

function formatModelId(request: JsonRecord | null): string | null {
  if (!request) return null;
  return nonEmptyString(request.modelId) ?? nonEmptyString(request.providerId);
}

export function foldBranchTimeline(events: readonly DecodedWireEvent[]): FoldedBranchTimeline {
  const items: FoldedTimelineItem[] = [];
  const inputById = new Map<string, FoldedInputItem>();
  const consumedInputs = new Set<string>();
  const requestById = new Map<string, FoldedModelRequestItem>();
  let lastModel: string | null = null;
  let earliestTimestampMs: number | null = null;
  let latestTimestampMs: number | null = null;

  const trackRowSeq = (req: FoldedModelRequestItem, ev: DecodedWireEvent): void => {
    const rs = ev.rowSequence ?? ev.sequence;
    if (req.rowSequences[req.rowSequences.length - 1] !== rs && !req.rowSequences.includes(rs)) {
      req.rowSequences.push(rs);
    }
  };

  const ensureRequest = (ev: DecodedWireEvent, requestId: string): FoldedModelRequestItem => {
    let req = requestById.get(requestId);
    if (!req) {
      req = {
        kind: 'model-request',
        requestId,
        sequence: ev.sequence,
        rowSequences: [ev.rowSequence ?? ev.sequence],
        createAt: ev.createAt,
        model: null,
        thinkingParts: [],
        textParts: [],
        toolCalls: [],
        hasImage: false,
        usage: { input: null, output: null },
        outcome: null,
        settledByModelContent: false,
      };
      requestById.set(requestId, req);
      items.push(req);
    } else {
      trackRowSeq(req, ev);
    }
    return req;
  };

  for (const ev of events) {
    if (ev.createAt !== null) {
      if (earliestTimestampMs === null || ev.createAt < earliestTimestampMs) {
        earliestTimestampMs = ev.createAt;
      }
      if (latestTimestampMs === null || ev.createAt > latestTimestampMs) {
        latestTimestampMs = ev.createAt;
      }
    }
    // Nested sub-step events (e.g. codemode inner steps) stay off the top-level transcript.
    if (ev.parentCallId !== null) continue;

    switch (ev.kind) {
      case 'input/message': {
        const operatorTexts: string[] = [];
        let hasOperatorImage = false;
        const metaBlocks: FoldedInputMetaBlock[] = [];

        const user = isRecord(ev.data.user) ? ev.data.user : null;
        const content = user && Array.isArray(user.content) ? user.content : [];
        for (let i = 0; i < content.length; i++) {
          const block = content[i];
          if (!isRecord(block)) continue;
          if (block.type === 'text' || block.type === 'attachment') {
            const text = typeof block.text === 'string' ? block.text : '';
            const harnessKind = block.type === 'text' ? classifyDimMarkup(text, i, false) : null;
            if (harnessKind !== null) {
              metaBlocks.push({ text, harnessKind, skill: extractSkillName(text) });
            } else if (text.length > 0) {
              operatorTexts.push(text);
            }
          } else if (block.type === 'image') {
            hasOperatorImage = true;
          }
        }

        const rawBlocks = Array.isArray(ev.data.blocks) ? ev.data.blocks : [];
        for (let i = 0; i < rawBlocks.length; i++) {
          const block = rawBlocks[i];
          if (!isRecord(block)) continue;
          const text = typeof block.text === 'string' ? block.text : '';
          const harnessKind = classifyDimMarkup(text, i, true) ?? 'other';
          metaBlocks.push({ text, harnessKind, skill: extractSkillName(text) });
        }

        const item: FoldedInputItem = {
          kind: 'input',
          eventId: ev.id,
          sequence: ev.sequence,
          rowSequence: ev.rowSequence ?? ev.sequence,
          createAt: ev.createAt,
          operatorTexts,
          hasOperatorImage,
          metaBlocks,
          withdrawnOrDeleted: false,
        };
        inputById.set(ev.id, item);
        items.push(item);
        break;
      }

      case 'input/consumed': {
        const inputId = nonEmptyString(ev.data.input_id);
        if (inputId) consumedInputs.add(inputId);
        break;
      }

      case 'input/withdraw':
      case 'input/deleted': {
        const inputId = nonEmptyString(ev.data.input_id);
        if (inputId && !consumedInputs.has(inputId)) {
          const target = inputById.get(inputId);
          if (target) target.withdrawnOrDeleted = true;
        }
        break;
      }

      case 'model/call': {
        const requestId = nonEmptyString(ev.data.request_id);
        if (!requestId) break;
        const req = ensureRequest(ev, requestId);
        const model = formatModelId(isRecord(ev.data.request) ? ev.data.request : null);
        if (model) {
          req.model = model;
          lastModel = model;
        }
        break;
      }

      case 'step/thinking': {
        const requestId = nonEmptyString(ev.data.request_id);
        const delta = typeof ev.data.delta === 'string' ? ev.data.delta : null;
        if (!requestId || delta === null) break;
        const req = ensureRequest(ev, requestId);
        if (!req.settledByModelContent) {
          if (req.thinkingParts.length === 0) req.thinkingParts.push(delta);
          else req.thinkingParts[req.thinkingParts.length - 1] += delta;
        }
        break;
      }

      case 'step/text': {
        const requestId = nonEmptyString(ev.data.request_id);
        const delta = typeof ev.data.delta === 'string' ? ev.data.delta : null;
        if (!requestId || delta === null) break;
        const req = ensureRequest(ev, requestId);
        if (!req.settledByModelContent) {
          if (req.textParts.length === 0) req.textParts.push(delta);
          else req.textParts[req.textParts.length - 1] += delta;
        }
        break;
      }

      case 'step/tool-use': {
        const requestId = nonEmptyString(ev.data.request_id);
        const call = isRecord(ev.data.call) ? ev.data.call : null;
        const callId = nonEmptyString(call?.id);
        const callName = nonEmptyString(call?.name);
        if (!requestId || !call || !callId || !callName) break;
        const req = ensureRequest(ev, requestId);
        if (!req.settledByModelContent) {
          const input = isRecord(call.input) ? call.input : {};
          const existingIdx = req.toolCalls.findIndex(c => c.id === callId);
          if (existingIdx >= 0) req.toolCalls[existingIdx] = { id: callId, name: callName, input };
          else req.toolCalls.push({ id: callId, name: callName, input });
        }
        break;
      }

      case 'step/model-content': {
        const requestId = nonEmptyString(ev.data.request_id);
        if (!requestId) break;
        const req = ensureRequest(ev, requestId);
        const parts = Array.isArray(ev.data.content) ? ev.data.content : [];
        const thinkingParts: string[] = [];
        const textParts: string[] = [];
        const toolCalls: FoldedToolCall[] = [];
        let hasImage = false;
        for (const part of parts) {
          if (!isRecord(part)) continue;
          if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.length > 0) {
            thinkingParts.push(part.thinking);
          } else if (part.type === 'text' && typeof part.text === 'string' && part.text.length > 0) {
            textParts.push(part.text);
          } else if (part.type === 'image') {
            hasImage = true;
          } else if (part.type === 'tool_use') {
            const callId = nonEmptyString(part.id);
            const callName = nonEmptyString(part.name);
            if (callId && callName) {
              toolCalls.push({
                id: callId,
                name: callName,
                input: isRecord(part.input) ? part.input : {},
              });
            }
          }
        }
        req.thinkingParts = thinkingParts;
        req.textParts = textParts;
        req.toolCalls = toolCalls;
        req.hasImage = hasImage;
        req.settledByModelContent = true;
        if (ev.createAt !== null) req.createAt = ev.createAt;
        break;
      }

      case 'model/usage': {
        const requestId = nonEmptyString(ev.data.request_id);
        if (!requestId) break;
        const req = ensureRequest(ev, requestId);
        const decoded = decodeUsageTokens(ev.data.usage);
        if (decoded.input !== null || decoded.output !== null) {
          req.usage = decoded;
        }
        break;
      }

      case 'step/model-output-end': {
        const requestId = nonEmptyString(ev.data.request_id);
        const status = ev.data.status;
        if (status === 'completed' || status === 'cancelled' || status === 'failed') {
          const existing = requestId ? requestById.get(requestId) : undefined;
          const reason = status === 'failed'
            ? extractFailureSummary(ev.data)
            : nonEmptyString(ev.data.reason) ?? nonEmptyString(ev.data.finish_reason);
          if (existing) {
            trackRowSeq(existing, ev);
            existing.outcome = { status, reason };
          }
          if (status === 'failed') {
            items.push({
              kind: 'error',
              sequence: ev.sequence,
              rowSequence: ev.rowSequence ?? ev.sequence,
              createAt: ev.createAt,
              requestId,
              message: extractFailureSummary(ev.data),
            });
          }
        }
        break;
      }

      case 'step/tool-result': {
        const rawResults = Array.isArray(ev.data.results) ? ev.data.results : [];
        const results: FoldedToolResultEntry[] = [];
        for (const entry of rawResults) {
          if (!isRecord(entry)) continue;
          const callId = nonEmptyString(entry.call_id);
          const result = isRecord(entry.result) ? entry.result : null;
          if (!callId || !result) continue;
          let fileWrittenPath: string | null = null;
          if (Array.isArray(result.effects)) {
            for (const eff of result.effects) {
              if (isRecord(eff) && eff.kind === 'fileWritten') {
                const p = nonEmptyString(eff.path);
                if (p) {
                  fileWrittenPath = p;
                  break;
                }
              }
            }
          }
          const contextMessages: string[] = [];
          if (Array.isArray(result.contextMessages)) {
            for (const msg of result.contextMessages) {
              if (!isRecord(msg)) continue;
              const txt = flattenMessageContent(msg.content).trim();
              if (txt) contextMessages.push(txt);
            }
          }
          results.push({
            callId,
            content: flattenToolContent(result.content),
            isError: result.isError === true,
            fileWrittenPath,
            contextMessages,
          });
        }
        if (results.length > 0) {
          items.push({
            kind: 'tool-result',
            sequence: ev.sequence,
            rowSequence: ev.rowSequence ?? ev.sequence,
            createAt: ev.createAt,
            requestId: nonEmptyString(ev.data.request_id),
            results,
          });
        }
        break;
      }

      case 'context/compaction': {
        if (ev.data.status !== 'completed') break;
        const replacement = Array.isArray(ev.data.replacement) ? ev.data.replacement : [];
        const chunks: string[] = [];
        for (const msg of replacement) {
          if (!isRecord(msg)) continue;
          const rawText = flattenMessageContent(msg.content);
          const cleaned = stripDimSummaryWrapper(rawText);
          if (cleaned) chunks.push(cleaned);
        }
        const diagnostics = isRecord(ev.data.diagnostics) ? ev.data.diagnostics : null;
        const usage = decodeUsageTokens(diagnostics?.modelUsage);
        items.push({
          kind: 'compaction',
          sequence: ev.sequence,
          rowSequence: ev.rowSequence ?? ev.sequence,
          createAt: ev.createAt,
          summaryText: chunks.join('\n\n') || '[Compaction summary]',
          usage,
        });
        break;
      }

      case 'stop/interrupt': {
        items.push({
          kind: 'interrupt',
          sequence: ev.sequence,
          rowSequence: ev.rowSequence ?? ev.sequence,
          createAt: ev.createAt,
          reason: nonEmptyString(ev.data.reason) ?? '[interrupted]',
        });
        break;
      }

      default:
        break;
    }
  }

  return { items, lastModel, earliestTimestampMs, latestTimestampMs };
}
