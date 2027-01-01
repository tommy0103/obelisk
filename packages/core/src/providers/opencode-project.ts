// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeObservedCwd, projectSlugFromPath, trunc, truncJson, usageFieldsOf, type UsageFields } from '../parsing.ts';
import type { SqliteDb } from '../sqlite-types.ts';
import type { IndexUnit, MessageRecord, MessageVisibility, SessionRecord, SubagentRecord, SummaryRecord, TranscriptRecord } from './types.ts';
import { readModernRows, readSessionEntry, sourceTables, type SessionRow, type SessionPartRow, type MessageRow, type PartRow } from './opencode-source.ts';
import { isRecord, transcriptObject, modernMessageData, legacyMessageData, legacyPartData, str, parseModelRef, completedCompaction } from './opencode-decode.ts';
import { opencodeSessionId } from './opencode-identity.ts';

const name = 'opencode';

const timestampOfMs = (time: number | null | undefined): string | null => (
  typeof time === 'number' && Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : null
);

// Explicit receipt times only: unknown or out-of-range values stay null, never the carrier time.
function receiptTimeOf(timeObj: unknown, key: 'completed' | 'end'): string | null {
  if (!isRecord(timeObj)) return null;
  const ms = timeObj[key];
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0) return null;
  return ms <= 253402300799999 ? new Date(ms).toISOString() : null; // Last millisecond of RFC 3339 year 9999.
}

interface RevertInfo {
  messageID: string | null;
  partID: string | null;
}

function parseRevert(revert: string | null): RevertInfo | null {
  if (revert === null) return null;
  const value = transcriptObject(revert, 'session revert');
  if (typeof value.messageID !== 'string'
    || (value.partID !== undefined && value.partID !== null && typeof value.partID !== 'string')) {
    throw new Error('opencode: invalid revert payload');
  }
  return {
    messageID: str(value.messageID),
    partID: str(value.partID),
  };
}

export function fingerprintSession(
  session: SessionRow,
  isSubagent: boolean,
  rows: ReturnType<typeof readModernRows> | { format: 'v1'; messages: MessageRow[]; parts: PartRow[] },
  parentLink: ParentTaskLink | null = null,
): string {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([
    rows.format,
    session.id,
    session.parent_id,
    session.directory,
    session.title,
    session.version,
    session.revert,
    session.time_created,
    session.time_updated,
    session.time_archived,
    session.agent,
    session.model,
    isSubagent,
    ...(parentLink !== null && (parentLink.toolCallId !== null || parentLink.durationMs !== null)
      ? [parentLink.toolCallId, parentLink.durationMs]
      : []),
  ]));
  if (rows.format === 'v2') {
    for (const m of rows.messages) {
      hash.update(`\nm2${JSON.stringify([m.id, m.type, m.seq, m.time_created, m.time_updated, m.data])}`);
    }
    for (const p of rows.parts) {
      hash.update(`\np2${JSON.stringify([p.message_id, p.session_id, p.ordinal, p.type, p.call_id, p.time_created, p.time_updated, p.data])}`);
    }
  } else {
    for (const m of rows.messages) {
      hash.update(`\nm1${JSON.stringify([m.id, m.time_created, m.time_updated, m.data])}`);
    }
    for (const p of rows.parts) {
      hash.update(`\np1${JSON.stringify([p.id, p.message_id, p.time_created, p.time_updated, p.data])}`);
    }
  }
  return hash.digest('hex').slice(0, 24);
}

const FILE_TOOLS = new Set(['read', 'edit', 'write', 'apply_patch', 'patch']);
const TASK_METADATA_SESSION_RE = /<task_metadata>[\s\S]*?\bsession_id:\s*([^\s<]+)[\s\S]*?<\/task_metadata>/;

export interface ParentTaskLink {
  readonly toolCallId: string | null;
  readonly durationMs: number | null;
}

function extractToolStateText(state: Record<string, unknown>): string {
  if (typeof state.content === 'string') return state.content;
  if (Array.isArray(state.content)) {
    return state.content
      .map((c) => (isRecord(c) && typeof c.text === 'string' ? c.text : JSON.stringify(c)))
      .join('\n');
  }
  if (state.output !== undefined && state.output !== null) {
    return typeof state.output === 'string' ? state.output : JSON.stringify(state.output);
  }
  return '';
}

function launchedChildSessionId(toolName: string, state: Record<string, unknown>): string | null {
  const input = isRecord(state.input) ? state.input : {};
  const metadata = isRecord(state.metadata) ? state.metadata : {};
  const tool = toolName.toLowerCase();
  if (tool === 'subagent') {
    // V2 removes an empty sessionID before execution. A real follow-up also
    // echoes the child ID in metadata, but never creates a replacement.
    return input.sessionID === undefined || input.sessionID === '' ? str(metadata.sessionID) : null;
  }
  if (tool !== 'task') return null;
  // V1 can create a different session when task_id no longer resolves.
  const childId = str(metadata.sessionId) ?? str(metadata.session_id)
    ?? TASK_METADATA_SESSION_RE.exec(extractToolStateText(state))?.[1] ?? null;
  const resumeId = str(input.task_id) ?? str(input.sessionId) ?? str(input.session_id);
  return childId === resumeId ? null : childId;
}

function extractToolStateDurationMs(state: Record<string, unknown>): number | null {
  if (!isRecord(state.time)) return null;
  const start = state.time.start;
  const end = state.time.end;
  if (typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  const elapsed = Math.round(end - start);
  return Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : null;
}

function groupModernParts(parts: readonly SessionPartRow[]): Map<string, SessionPartRow[]> {
  const byMessage = new Map<string, SessionPartRow[]>();
  for (const part of parts) {
    const group = byMessage.get(part.message_id);
    if (group) group.push(part);
    else byMessage.set(part.message_id, [part]);
  }
  return byMessage;
}

export function resolveParentTaskLink(
  db: SqliteDb,
  dbPath: string,
  parentRawId: string,
  childRawId: string,
): ParentTaskLink {
  let tables: Set<string>;
  let parentEntry: ReturnType<typeof readSessionEntry>;
  try {
    tables = sourceTables(db);
    parentEntry = readSessionEntry(db, tables, parentRawId);
  } catch {
    return { toolCallId: null, durationMs: null };
  }
  if (!parentEntry) return { toolCallId: null, durationMs: null };

  const parentSessionId = opencodeSessionId(parentRawId, dbPath);
  let parentRevert: RevertInfo | null = null;
  try {
    parentRevert = parseRevert(parentEntry.row.revert);
  } catch {
    parentRevert = null;
  }

  let inactiveFallback: ParentTaskLink | null = null;

  if (parentEntry.format === 'v2') {
    const { messages: pMessages, parts: pParts } = readModernRows(db, tables, parentRawId);
    const partsByMessage = groupModernParts(pParts);
    let activeCutIndex = -1;
    if (parentRevert?.messageID) {
      activeCutIndex = pMessages.findIndex((m) => m.id === parentRevert!.messageID);
    }
    for (let mIdx = 0; mIdx < pMessages.length; mIdx++) {
      const m = pMessages[mIdx]!;
      if (m.type !== 'assistant') continue;
      let data: Record<string, unknown>;
      try {
        data = modernMessageData(m, partsByMessage.get(m.id) ?? []);
      } catch {
        continue;
      }
      const isActive = activeCutIndex === -1 || mIdx < activeCutIndex;
      const content = Array.isArray(data.content) ? data.content : [];
      for (let cIdx = 0; cIdx < content.length; cIdx++) {
        const item = content[cIdx];
        if (!isRecord(item) || str(item.type) !== 'tool') continue;
        const callId = str(item.id);
        const toolName = str(item.name);
        if (callId === null || toolName === null) continue;
        const state = isRecord(item.state) ? item.state : {};
        if (launchedChildSessionId(toolName, state) !== childRawId) continue;
        const blockKey = String(cIdx).padStart(4, '0');
        const uuid = `${parentSessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:c:${blockKey}:tool`;
        const hit: ParentTaskLink = {
          toolCallId: `${uuid}:call:${encodeURIComponent(callId)}`,
          durationMs: extractToolStateDurationMs(state),
        };
        if (isActive) return hit;
        if (!inactiveFallback) inactiveFallback = hit;
      }
    }
    return inactiveFallback ?? { toolCallId: null, durationMs: null };
  }

  const pMessages = db
    .prepare('SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created, id')
    .all(parentRawId) as unknown as MessageRow[];
  const pParts = db
    .prepare('SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ? ORDER BY id')
    .all(parentRawId) as unknown as PartRow[];
  const partsByMsg = new Map<string, PartRow[]>();
  for (const part of pParts) {
    const list = partsByMsg.get(part.message_id) ?? [];
    list.push(part);
    partsByMsg.set(part.message_id, list);
  }
  let revertMsgIdx = -1;
  if (parentRevert?.messageID) {
    revertMsgIdx = pMessages.findIndex((m) => m.id === parentRevert!.messageID);
  }

  for (let mIdx = 0; mIdx < pMessages.length; mIdx++) {
    const m = pMessages[mIdx]!;
    let mData: Record<string, unknown>;
    try {
      mData = legacyMessageData(m);
    } catch {
      continue;
    }
    if ((str(mData.role) ?? 'user') !== 'assistant') continue;
    const isAtRevert = revertMsgIdx !== -1 && mIdx === revertMsgIdx;
    const isAfterRevert = revertMsgIdx !== -1 && mIdx > revertMsgIdx;
    let revertPartFound = false;
    const mParts = partsByMsg.get(m.id) ?? [];
    for (let pIdx = 0; pIdx < mParts.length; pIdx++) {
      const p = mParts[pIdx]!;
      let pData: Record<string, unknown>;
      try {
        pData = legacyPartData(p);
      } catch {
        continue;
      }
      let isPartActive = true;
      if (isAfterRevert) {
        isPartActive = false;
      } else if (isAtRevert) {
        if (parentRevert?.partID === null) {
          isPartActive = false;
        } else if (p.id === parentRevert?.partID || revertPartFound) {
          revertPartFound = true;
          isPartActive = false;
        }
      }
      if (str(pData.type) !== 'tool') continue;
      const callId = str(pData.callID);
      const toolName = str(pData.tool);
      if (callId === null || toolName === null) continue;
      const state = isRecord(pData.state) ? pData.state : {};
      if (launchedChildSessionId(toolName, state) !== childRawId) continue;
      const uuid = `${parentSessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:tool`;
      const hit: ParentTaskLink = {
        toolCallId: `${uuid}:call:${encodeURIComponent(callId)}`,
        durationMs: extractToolStateDurationMs(state),
      };
      if (isPartActive) return hit;
      if (!inactiveFallback) inactiveFallback = hit;
    }
  }
  return inactiveFallback ?? { toolCallId: null, durationMs: null };
}

function deriveSubagentSummaryMetrics(
  records: readonly TranscriptRecord[],
  startedAt: string | null,
  endedAt: string | null,
  parentDurationMs: number | null,
): { durationMs: number | null; totalTokens: number | null } {
  let tokenSum = 0;
  let hasUsage = false;
  for (const r of records) {
    if (r.kind !== 'message') continue;
    if (r.input_tokens !== null || r.output_tokens !== null) {
      hasUsage = true;
      tokenSum += (r.input_tokens ?? 0) + (r.output_tokens ?? 0);
    }
  }
  let durationMs = parentDurationMs;
  if (durationMs === null && startedAt !== null && endedAt !== null) {
    const elapsed = Date.parse(endedAt) - Date.parse(startedAt);
    if (Number.isSafeInteger(elapsed) && elapsed >= 0) {
      durationMs = elapsed;
    }
  }
  return {
    durationMs,
    totalTokens: hasUsage && Number.isSafeInteger(tokenSum) && tokenSum >= 0 ? tokenSum : null,
  };
}

function toolFilePath(toolName: string, input: unknown): string | null {
  if (isRecord(input) && FILE_TOOLS.has(toolName.toLowerCase())) {
    if (typeof input.path === 'string' && input.path.length > 0) return input.path;
    if (typeof input.filePath === 'string' && input.filePath.length > 0) return input.filePath;
  }
  return null;
}

function attachmentLocation(sourceType: string | null, sourceUri: string | null): string | null {
  if (sourceType !== 'uri' || sourceUri === null) return null;
  try {
    const url = new URL(sourceUri);
    if (url.protocol !== 'file:') return null;
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

function promptFileText(file: unknown): string | null {
  if (!isRecord(file)) return null;
  const mime = str(file.mime);
  const name = str(file.name);
  const description = str(file.description);
  const source = isRecord(file.source) ? file.source : null;
  const sourceType = source ? str(source.type) : null;
  const sourceUri = source ? str(source.uri) : null;
  const decoded = typeof file.data === 'string'
    ? Buffer.from(file.data, 'base64').toString('utf8')
    : null;
  if (mime === 'text/plain' && decoded !== null) {
    const label = name ?? (sourceType === 'uri' ? sourceUri ?? 'inline attachment' : 'inline attachment');
    return [
      `Attached file: ${label}`,
      ...(description !== null ? [`Description: ${description}`] : []),
      '',
      decoded,
    ].join('\n');
  }
  if (mime === 'application/x-directory' && decoded !== null) {
    const label = attachmentLocation(sourceType, sourceUri)
      ?? name ?? (sourceType === 'uri' ? sourceUri ?? 'directory' : 'directory');
    return [
      `Attached directory: ${label}`,
      ...(description !== null ? [`Description: ${description}`] : []),
      ...(decoded.length > 0 ? ['', decoded] : []),
    ].join('\n');
  }
  return null;
}

export function userPromptText(data: Record<string, unknown>): string | null {
  const rawText = str(data.text);
  const parts: string[] = [];
  // Keep the person's prompt ahead of injected skill/file text so bounded
  // hot-row storage does not evict the question from search behind a long skill.
  if (rawText !== null) parts.push(rawText);
  if (Array.isArray(data.skills)) {
    for (const skill of data.skills) {
      if (!isRecord(skill)) continue;
      const skillText = str(skill.text);
      if (skillText !== null) parts.push(skillText);
    }
  }
  if (Array.isArray(data.files)) {
    for (const file of data.files) {
      const fileText = promptFileText(file);
      if (fileText !== null) parts.push(fileText);
    }
  }
  if (parts.length === 0) return rawText;
  return parts.join('\n');
}

function recordedThinking(records: readonly MessageRecord[]): boolean {
  return records.some(record => record.content_type === 'thinking');
}

function v2UsageTokens(tokens: unknown, hasThinking = false): UsageFields {
  if (!isRecord(tokens)) return { input_tokens: null, output_tokens: null };
  const rawInput = tokens.input;
  const rawOutput = tokens.output;
  const rawReasoning = tokens.reasoning;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const cacheRead = typeof cache.read === 'number' && Number.isFinite(cache.read) ? cache.read : 0;
  const cacheWrite = typeof cache.write === 'number' && Number.isFinite(cache.write) ? cache.write : 0;

  let input: number | null = null;
  if (typeof rawInput === 'number' && Number.isFinite(rawInput)) {
    input = rawInput + cacheRead + cacheWrite;
  }
  let output: number | null = null;
  if (typeof rawOutput === 'number' && Number.isFinite(rawOutput)) {
    const reasoning = typeof rawReasoning === 'number' && Number.isFinite(rawReasoning) ? rawReasoning : 0;
    output = rawOutput + reasoning;
  }
  return usageFieldsOf({ input, cached: cache.read, output, reasoning: rawReasoning, hasThinking });
}

function v1StepUsageTokens(tokens: unknown, hasThinking = false): UsageFields {
  if (!isRecord(tokens)) return { input_tokens: null, output_tokens: null };
  const rawInput = tokens.input;
  const rawOutput = tokens.output;
  const rawReasoning = tokens.reasoning;
  const cache = isRecord(tokens.cache) ? tokens.cache : {};
  const cacheRead = typeof cache.read === 'number' && Number.isFinite(cache.read) ? cache.read : 0;
  const cacheWrite = typeof cache.write === 'number' && Number.isFinite(cache.write) ? cache.write : 0;

  let input: number | null = null;
  if (typeof rawInput === 'number' && Number.isFinite(rawInput)) {
    input = rawInput + cacheRead + cacheWrite;
  }
  let output: number | null = null;
  if (typeof rawOutput === 'number' && Number.isFinite(rawOutput)) {
    const reasoning = typeof rawReasoning === 'number' && Number.isFinite(rawReasoning) ? rawReasoning : 0;
    output = rawOutput + reasoning;
  }
  return usageFieldsOf({ input, cached: cache.read, output, reasoning: rawReasoning, hasThinking });
}

export function* parseV2(
  unit: IndexUnit,
  meta: { dbPath: string; rawSessionId: string },
  db: SqliteDb,
  session: SessionRow,
  tables: ReadonlySet<string>,
): Generator<TranscriptRecord, string> {
  const sessionId = unit.sessionId;
  const isSubagent = unit.isSubagent === true;

  const rows = readModernRows(db, tables, meta.rawSessionId);
  const parentLink: ParentTaskLink = isSubagent && session.parent_id !== null
    ? resolveParentTaskLink(db, meta.dbPath, session.parent_id, meta.rawSessionId)
    : { toolCallId: null, durationMs: null };
  const fingerprint = fingerprintSession(session, isSubagent, rows, parentLink);
  const { messages, parts } = rows;
  const byMessage = groupModernParts(parts);
  const revert = parseRevert(session.revert);

  let activeCutIndex = -1;
  if (revert?.messageID) {
    activeCutIndex = messages.findIndex(m => m.id === revert.messageID);
  }

  const startedAt = timestampOfMs(session.time_created);
  let endedAt: string | null = null;
  const gitBranch: string | null = null;
  let visibleCount = 0;
  let previousMessageUuid: string | null = null;
  const records: TranscriptRecord[] = [];

  for (let mIdx = 0; mIdx < messages.length; mIdx++) {
    const m = messages[mIdx]!;
    const isMessageActive = activeCutIndex === -1 || mIdx < activeCutIndex;
    const baseVisibility: MessageVisibility = isMessageActive ? 'visible' : 'inactive';
    const messageTimestamp = timestampOfMs(m.time_created);
    const data = modernMessageData(m, byMessage.get(m.id) ?? []);

    if (isMessageActive && m.time_updated) {
      const updatedTime = timestampOfMs(m.time_updated);
      if (updatedTime !== null && (endedAt === null || updatedTime > endedAt)) {
        endedAt = updatedTime;
      }
    }

    if (m.type === 'compaction') {
      const summaryText = completedCompaction(data);
      if (summaryText !== null) {
        const usage = v2UsageTokens(data.tokens);
        records.push({
          kind: 'summary',
          id: `${sessionId}:summary:${encodeURIComponent(m.id)}`,
          session_id: sessionId,
          timestamp: messageTimestamp,
          // The summary kind, not the provider (skill-doc/references/schema.md).
          source: 'compaction',
          content: trunc(summaryText),
          visibility: baseVisibility,
          ...usage,
        } satisfies SummaryRecord);
      } else {
        const usage = v2UsageTokens(data.tokens);
        if (usage.input_tokens !== null || usage.output_tokens !== null) {
          const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
          records.push({
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'system',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'system',
            text: null,
            content_type: 'unknown',
            is_meta: 1,
            harness_kind: 'compaction',
            visibility: 'hidden',
            model: parseModelRef(session.model) ?? null,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            ...usage,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
          } satisfies MessageRecord);
          previousMessageUuid = uuid;
        }
      }
      continue;
    }

    if (m.type === 'system' || m.type === 'synthetic') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const text = str(data.text);
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: text !== null ? trunc(text) : null,
        content_type: text !== null ? 'text' : 'unknown',
        is_meta: 1,
        harness_kind: 'reminder',
        visibility: baseVisibility,
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'model-switched') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const toModel = parseModelRef(data.model);
      const fromModel = parseModelRef(data.previous);
      const cardText = fromModel !== null && toModel !== null
        ? `model ${fromModel} → ${toModel}`
        : `model → ${toModel ?? fromModel ?? 'default'}`;
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: cardText,
        content_type: 'text',
        is_meta: 1,
        harness_kind: 'other',
        visibility: baseVisibility,
        model: toModel ?? parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'agent-switched') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const toAgent = str(data.agent);
      const fromAgent = str(data.previous);
      const cardText = fromAgent !== null && toAgent !== null
        ? `agent ${fromAgent} → ${toAgent}`
        : `agent → ${toAgent ?? fromAgent ?? 'default'}`;
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: cardText,
        content_type: 'text',
        is_meta: 1,
        harness_kind: 'other',
        visibility: baseVisibility,
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'location-switched') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: 'location switched',
        content_type: 'text',
        is_meta: 1,
        harness_kind: 'other',
        visibility: baseVisibility,
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'idle') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: null,
        content_type: 'unknown',
        is_meta: 1,
        harness_kind: 'other',
        visibility: 'hidden',
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'user') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const userText = userPromptText(data);
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'user',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'user',
        text: userText !== null ? trunc(userText) : null,
        content_type: userText !== null ? 'text' : 'unknown',
        is_meta: 0,
        visibility: baseVisibility,
        model: null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'assistant') {
      const model = parseModelRef(data.model) ?? parseModelRef(session.model) ?? null;
      const content = Array.isArray(data.content) ? data.content : [];
      const assistantRecords: MessageRecord[] = [];
      const toolRecords: TranscriptRecord[] = [];
      let hasToolCall = false;

      for (let cIdx = 0; cIdx < content.length; cIdx++) {
        const item = content[cIdx];
        if (!isRecord(item)) continue;
        const itemType = str(item.type);
        const blockKey = String(cIdx).padStart(4, '0');

        if (itemType === 'text') {
          const textVal = str(item.text);
          if (textVal === null) continue;
          const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:c:${blockKey}:text`;
          visibleCount += baseVisibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: trunc(textVal),
            content_type: 'text',
            is_meta: 0,
            visibility: baseVisibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
            call_id: m.id,
          };
          assistantRecords.push(record);
          previousMessageUuid = uuid;
        } else if (itemType === 'reasoning') {
          const thinkVal = str(item.text);
          if (thinkVal === null) continue;
          const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:c:${blockKey}:think`;
          visibleCount += baseVisibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: trunc(thinkVal),
            content_type: 'thinking',
            is_meta: 0,
            visibility: baseVisibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
            call_id: m.id,
          };
          assistantRecords.push(record);
          previousMessageUuid = uuid;
        } else if (itemType === 'tool') {
          const callId = str(item.id);
          const toolName = str(item.name);
          if (callId === null || toolName === null) continue;
          hasToolCall = true;

          const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:c:${blockKey}:tool`;
          const toolCallId = `${uuid}:call:${encodeURIComponent(callId)}`;
          const state = isRecord(item.state) ? item.state : {};
          const status = str(state.status);
          const input = state.input ?? {};
          const filePath = toolFilePath(toolName, input);

          visibleCount += baseVisibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: null,
            content_type: 'tool_use',
            is_meta: 0,
            visibility: baseVisibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
            call_id: m.id,
          };
          assistantRecords.push(record);
          previousMessageUuid = uuid;

          toolRecords.push({
            kind: 'tool_call',
            id: toolCallId,
            message_uuid: uuid,
            session_id: sessionId,
            name: toolName,
            presentation: 'default',
            input_json: truncJson(input) ?? '{}',
            file_path: filePath,
          });

          if (status === 'completed' || status === 'error') {
            let contentStr = '';
            const isError: 0 | 1 = status === 'error' ? 1 : 0;
            if (status === 'error') {
              contentStr = typeof state.error === 'string'
                ? state.error
                : JSON.stringify(state.error ?? '');
            } else if (typeof state.content === 'string') {
              contentStr = state.content;
            } else if (Array.isArray(state.content)) {
              contentStr = state.content
                .map(c => (isRecord(c) && typeof c.text === 'string' ? c.text : JSON.stringify(c)))
                .join('\n');
            } else if (state.output !== undefined && state.output !== null) {
              contentStr = typeof state.output === 'string'
                ? state.output
                : JSON.stringify(state.output);
            }
            toolRecords.push({
              kind: 'tool_result',
              tool_use_id: toolCallId,
              message_uuid: uuid,
              session_id: sessionId,
              content: trunc(contentStr),
              file_path: filePath,
              is_error: isError,
              timestamp: receiptTimeOf(item.time, 'completed'),
            });
          }
        }
      }

      // If no text/think/tool messages emitted, emit textless anchor
      if (assistantRecords.length === 0) {
        const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
        visibleCount += baseVisibility === 'visible' ? 1 : 0;
        const record: MessageRecord = {
          kind: 'message',
          uuid,
          session_id: sessionId,
          type: 'assistant',
          parent_uuid: previousMessageUuid,
          timestamp: messageTimestamp,
          role: 'assistant',
          text: null,
          content_type: hasToolCall ? 'tool_use' : 'unknown',
          is_meta: 0,
          visibility: baseVisibility,
          model,
          is_sidechain: isSubagent ? 1 : 0,
          agent_id: isSubagent ? sessionId : null,
          input_tokens: null,
          output_tokens: null,
          cwd: session.directory ?? null,
          skill: null,
          source: name,
          call_id: m.id,
        };
        assistantRecords.push(record);
        previousMessageUuid = uuid;
      }
      records.push(...assistantRecords, ...toolRecords);

      // Attach token usage to the final assistant message record
      if (assistantRecords.length > 0) {
        Object.assign(assistantRecords.at(-1)!, v2UsageTokens(data.tokens, recordedThinking(assistantRecords)));
      }
      continue;
    }

    if (m.type === 'skill') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const skillName = str(data.name) ?? str(data.skill);
      const instructions = str(data.instructions) ?? str(data.text);
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'system',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'system',
        text: instructions !== null ? trunc(instructions) : null,
        content_type: instructions !== null ? 'skill_instructions' : 'text',
        is_meta: 1,
        harness_kind: 'skill',
        visibility: baseVisibility,
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        input_tokens: null,
        output_tokens: null,
        cwd: session.directory ?? null,
        skill: skillName ?? null,
        source: name,
      } satisfies MessageRecord);
      previousMessageUuid = uuid;
      continue;
    }

    if (m.type === 'shell') {
      const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
      const command = str(data.command);
      const status = str(data.status);
      const output = typeof data.output === 'string' ? data.output
        : isRecord(data.output) && typeof data.output.output === 'string' ? data.output.output : '';
      const terminal = status === 'exited' || status === 'timeout' || status === 'killed'
        || status === 'completed' || status === 'error'
        || (status === null && isRecord(data.time) && typeof data.time.completed === 'number');
      const failed = status === 'timeout' || status === 'killed' || status === 'error'
        || (status === 'exited' && typeof data.exit === 'number' && data.exit !== 0);
      const toolCallId = `${uuid}:call:${encodeURIComponent(m.id)}`;
      const usage = v2UsageTokens(data.tokens);
      visibleCount += baseVisibility === 'visible' ? 1 : 0;
      records.push({
        kind: 'message',
        uuid,
        session_id: sessionId,
        type: 'assistant',
        parent_uuid: previousMessageUuid,
        timestamp: messageTimestamp,
        role: 'assistant',
        text: null,
        content_type: 'tool_use',
        is_meta: 0,
        visibility: baseVisibility,
        model: parseModelRef(session.model) ?? null,
        is_sidechain: isSubagent ? 1 : 0,
        agent_id: isSubagent ? sessionId : null,
        ...usage,
        cwd: session.directory ?? null,
        skill: null,
        source: name,
      } satisfies MessageRecord);
      records.push({
        kind: 'tool_call',
        id: toolCallId,
        message_uuid: uuid,
        session_id: sessionId,
        name: 'bash',
        presentation: 'default',
        input_json: JSON.stringify({ command: command ?? '' }),
        file_path: null,
      });
      if (terminal || output.length > 0) {
        records.push({
          kind: 'tool_result',
          tool_use_id: toolCallId,
          message_uuid: uuid,
          session_id: sessionId,
          content: trunc(output),
          file_path: null,
          is_error: failed ? 1 : 0,
          timestamp: receiptTimeOf(data.time, 'completed'),
        });
      }
      previousMessageUuid = uuid;
      continue;
    }

    // Preserved audit record for unknown future-type
    const uuid = `${sessionId}:m:${String(m.seq).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
    const text = str(data.text) ?? (typeof m.data === 'string' && m.data.length > 0 ? m.data : null);
    visibleCount += baseVisibility === 'visible' ? 1 : 0;
    records.push({
      kind: 'message',
      uuid,
      session_id: sessionId,
      type: 'system',
      parent_uuid: previousMessageUuid,
      timestamp: messageTimestamp,
      role: 'system',
      text: text !== null ? trunc(text) : null,
      content_type: text !== null ? 'text' : 'unknown',
      is_meta: 1,
      harness_kind: 'other',
      visibility: baseVisibility,
      model: parseModelRef(session.model) ?? null,
      is_sidechain: isSubagent ? 1 : 0,
      agent_id: isSubagent ? sessionId : null,
      input_tokens: null,
      output_tokens: null,
      cwd: session.directory ?? null,
      skill: null,
      source: name,
    } satisfies MessageRecord);
    previousMessageUuid = uuid;
  }

  const resolvedEndedAt = endedAt ?? timestampOfMs(session.time_updated ?? session.time_created);
  if (isSubagent && session.parent_id !== null) {
    const { durationMs, totalTokens } = deriveSubagentSummaryMetrics(records, startedAt, resolvedEndedAt, parentLink.durationMs);
    records.push({
      kind: 'subagent',
      agent_id: sessionId,
      session_id: opencodeSessionId(session.parent_id, meta.dbPath),
      parent_tool_use_id: parentLink.toolCallId,
      agent_type: session.agent ?? null,
      description: session.title ?? null,
      duration_ms: durationMs,
      total_tokens: totalTokens,
    } satisfies SubagentRecord);
  }

  records.push({
    kind: 'session',
    id: sessionId,
    title: session.title ?? null,
    project: projectSlugFromPath(normalizeObservedCwd(session.directory)),
    started_at: startedAt,
    ended_at: resolvedEndedAt,
    git_branch: gitBranch,
    version: session.version ?? null,
    message_count: visibleCount,
    countMode: 'total',
    jsonl_path: unit.key,
    source: name,
    // A session with a parent is one a sub-agent tool call created, also when the parent is gone.
    started_by: session.parent_id ? 'agent' : null,
  } satisfies SessionRecord);

  for (const record of records) yield record;

  return fingerprint;
}

export function* parseV1(
  unit: IndexUnit,
  meta: { dbPath: string; rawSessionId: string },
  db: SqliteDb,
  session: SessionRow,
): Generator<TranscriptRecord, string> {
  const sessionId = unit.sessionId;
  const isSubagent = unit.isSubagent === true;

  const messages = db.prepare(
    'SELECT id, session_id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created, id',
  ).all(meta.rawSessionId) as unknown as MessageRow[];

  const parts = db.prepare(
    'SELECT id, message_id, session_id, time_created, time_updated, data FROM part WHERE session_id = ? ORDER BY id',
  ).all(meta.rawSessionId) as unknown as PartRow[];

  const parentLink: ParentTaskLink = isSubagent && session.parent_id !== null
    ? resolveParentTaskLink(db, meta.dbPath, session.parent_id, meta.rawSessionId)
    : { toolCallId: null, durationMs: null };
  const fingerprint = fingerprintSession(session, isSubagent, { format: 'v1', messages, parts }, parentLink);
  const revert = parseRevert(session.revert);

  const partsByMessage = new Map<string, PartRow[]>();
  for (const part of parts) {
    const list = partsByMessage.get(part.message_id) ?? [];
    list.push(part);
    partsByMessage.set(part.message_id, list);
  }

  let revertMessageIndex = -1;
  if (revert?.messageID) {
    revertMessageIndex = messages.findIndex(m => m.id === revert.messageID);
  }

  const startedAt = timestampOfMs(session.time_created);
  let endedAt: string | null = null;
  const gitBranch: string | null = null;
  let visibleCount = 0;
  let previousMessageUuid: string | null = null;
  const records: TranscriptRecord[] = [];

  for (let mIdx = 0; mIdx < messages.length; mIdx++) {
    const m = messages[mIdx]!;
    const mData = legacyMessageData(m);
    const role = str(mData.role) ?? 'user';
    const messageTimestamp = timestampOfMs(m.time_created);
    const mParts = partsByMessage.get(m.id) ?? [];

    const isAtRevert = revertMessageIndex !== -1 && mIdx === revertMessageIndex;
    const isAfterRevert = revertMessageIndex !== -1 && mIdx > revertMessageIndex;

    if (!isAfterRevert && m.time_updated) {
      const updatedTime = timestampOfMs(m.time_updated);
      if (updatedTime !== null && (endedAt === null || updatedTime > endedAt)) {
        endedAt = updatedTime;
      }
    }

    if (role === 'user') {
      let revertPartFound = false;
      let userEmittedAny = false;
      for (let pIdx = 0; pIdx < mParts.length; pIdx++) {
        const p = mParts[pIdx]!;
        const pData = legacyPartData(p);
        let isPartActive = true;
        if (isAfterRevert) {
          isPartActive = false;
        } else if (isAtRevert) {
          if (revert?.partID === null) {
            isPartActive = false;
          } else if (p.id === revert?.partID || revertPartFound) {
            revertPartFound = true;
            isPartActive = false;
          }
        }
        const visibility: MessageVisibility = isPartActive ? 'visible' : 'inactive';
        const pType = str(pData.type);
        if (pType === 'text') {
          const textVal = str(pData.text);
          if (textVal === null) continue;
          const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:text`;
          visibleCount += visibility === 'visible' ? 1 : 0;
          records.push({
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'user',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'user',
            text: trunc(textVal),
            content_type: 'text',
            is_meta: 0,
            visibility,
            model: null,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
          } satisfies MessageRecord);
          previousMessageUuid = uuid;
          userEmittedAny = true;
        }
      }

      if (!userEmittedAny) {
        const isReverted = isAfterRevert || (isAtRevert && revert?.partID === null);
        const visibility: MessageVisibility = isReverted ? 'inactive' : 'visible';
        const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
        const userText = str(mData.text);
        visibleCount += visibility === 'visible' ? 1 : 0;
        records.push({
          kind: 'message',
          uuid,
          session_id: sessionId,
          type: 'user',
          parent_uuid: previousMessageUuid,
          timestamp: messageTimestamp,
          role: 'user',
          text: userText !== null ? trunc(userText) : null,
          content_type: userText !== null ? 'text' : 'unknown',
          is_meta: 0,
          visibility,
          model: null,
          is_sidechain: isSubagent ? 1 : 0,
          agent_id: isSubagent ? sessionId : null,
          input_tokens: null,
          output_tokens: null,
          cwd: session.directory ?? null,
          skill: null,
          source: name,
        } satisfies MessageRecord);
        previousMessageUuid = uuid;
      }
      continue;
    }

    if (role === 'assistant') {
      const model = parseModelRef(mData.modelID) ?? parseModelRef(mData.model) ?? parseModelRef(session.model) ?? null;
      let hasStepTokens = false;
      const assistantRecords: MessageRecord[] = [];
      let currentStepRecords: MessageRecord[] = [];
      let hasToolCall = false;

      let revertPartFound = false;

      for (let pIdx = 0; pIdx < mParts.length; pIdx++) {
        const p = mParts[pIdx]!;
        const pData = legacyPartData(p);

        let isPartActive = true;
        if (isAfterRevert) {
          isPartActive = false;
        } else if (isAtRevert) {
          if (revert?.partID === null) {
            isPartActive = false;
          } else if (p.id === revert?.partID || revertPartFound) {
            revertPartFound = true;
            isPartActive = false;
          }
        }
        const visibility: MessageVisibility = isPartActive ? 'visible' : 'inactive';
        const pType = str(pData.type);

        if (pType === 'step-start') {
          currentStepRecords = [];
        } else if (pType === 'text') {
          const textVal = str(pData.text);
          if (textVal === null) continue;
          const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:text`;
          visibleCount += visibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: trunc(textVal),
            content_type: 'text',
            is_meta: 0,
            visibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
          };
          assistantRecords.push(record);
          currentStepRecords.push(record);
          records.push(record);
          previousMessageUuid = uuid;
        } else if (pType === 'reasoning') {
          const thinkVal = str(pData.text);
          if (thinkVal === null) continue;
          const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:think`;
          visibleCount += visibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: trunc(thinkVal),
            content_type: 'thinking',
            is_meta: 0,
            visibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
          };
          assistantRecords.push(record);
          currentStepRecords.push(record);
          records.push(record);
          previousMessageUuid = uuid;
        } else if (pType === 'tool') {
          const callId = str(pData.callID);
          const toolName = str(pData.tool);
          if (callId === null || toolName === null) continue;
          hasToolCall = true;

          const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:tool`;
          const toolCallId = `${uuid}:call:${encodeURIComponent(callId)}`;
          const state = isRecord(pData.state) ? pData.state : {};
          const status = str(state.status);
          const input = state.input ?? {};
          const filePath = toolFilePath(toolName, input);

          visibleCount += visibility === 'visible' ? 1 : 0;
          const record: MessageRecord = {
            kind: 'message',
            uuid,
            session_id: sessionId,
            type: 'assistant',
            parent_uuid: previousMessageUuid,
            timestamp: messageTimestamp,
            role: 'assistant',
            text: null,
            content_type: 'tool_use',
            is_meta: 0,
            visibility,
            model,
            is_sidechain: isSubagent ? 1 : 0,
            agent_id: isSubagent ? sessionId : null,
            input_tokens: null,
            output_tokens: null,
            cwd: session.directory ?? null,
            skill: null,
            source: name,
          };
          assistantRecords.push(record);
          currentStepRecords.push(record);
          previousMessageUuid = uuid;

          records.push(record);
          records.push({
            kind: 'tool_call',
            id: toolCallId,
            message_uuid: uuid,
            session_id: sessionId,
            name: toolName,
            presentation: 'default',
            input_json: truncJson(input) ?? '{}',
            file_path: filePath,
          });

          if (status === 'completed' || status === 'error') {
            let contentStr = '';
            const isError: 0 | 1 = status === 'error' ? 1 : 0;
            if (status === 'error') {
              contentStr = typeof state.error === 'string'
                ? state.error
                : JSON.stringify(state.error ?? '');
            } else if (state.output !== undefined && state.output !== null) {
              contentStr = typeof state.output === 'string'
                ? state.output
                : JSON.stringify(state.output);
            }
            records.push({
              kind: 'tool_result',
              tool_use_id: toolCallId,
              message_uuid: uuid,
              session_id: sessionId,
              content: trunc(contentStr),
              file_path: filePath,
              is_error: isError,
              timestamp: receiptTimeOf(state.time, 'end'),
            });
          }
        } else if (pType === 'step-finish') {
          const stepUsage = v1StepUsageTokens(pData.tokens, recordedThinking(currentStepRecords));
          if (stepUsage.input_tokens !== null || stepUsage.output_tokens !== null) {
            hasStepTokens = true;
            if (currentStepRecords.length > 0) {
              Object.assign(currentStepRecords.at(-1)!, stepUsage);
            } else {
              const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:p:${encodeURIComponent(p.id)}:step`;
              visibleCount += visibility === 'visible' ? 1 : 0;
              const record: MessageRecord = {
                kind: 'message',
                uuid,
                session_id: sessionId,
                type: 'assistant',
                parent_uuid: previousMessageUuid,
                timestamp: messageTimestamp,
                role: 'assistant',
                text: null,
                content_type: 'unknown',
                is_meta: 0,
                visibility,
                model,
                is_sidechain: isSubagent ? 1 : 0,
                agent_id: isSubagent ? sessionId : null,
                ...stepUsage,
                cwd: session.directory ?? null,
                skill: null,
                source: name,
              };
              assistantRecords.push(record);
              currentStepRecords.push(record);
              records.push(record);
              previousMessageUuid = uuid;
            }
          }
        }
      }

      // If no text/think/tool messages emitted, emit textless anchor
      if (assistantRecords.length === 0) {
        const uuid = `${sessionId}:m:${String(mIdx).padStart(6, '0')}:${encodeURIComponent(m.id)}:msg`;
        const isReverted = isAfterRevert || (isAtRevert && revert?.partID === null);
        const visibility: MessageVisibility = isReverted ? 'inactive' : 'visible';
        visibleCount += visibility === 'visible' ? 1 : 0;
        const record: MessageRecord = {
          kind: 'message',
          uuid,
          session_id: sessionId,
          type: 'assistant',
          parent_uuid: previousMessageUuid,
          timestamp: messageTimestamp,
          role: 'assistant',
          text: null,
          content_type: hasToolCall ? 'tool_use' : 'unknown',
          is_meta: 0,
          visibility,
          model,
          is_sidechain: isSubagent ? 1 : 0,
          agent_id: isSubagent ? sessionId : null,
          input_tokens: null,
          output_tokens: null,
          cwd: session.directory ?? null,
          skill: null,
          source: name,
        };
        assistantRecords.push(record);
        records.push(record);
        previousMessageUuid = uuid;
      }

      // If no step-finish occurred, fallback to assistant.tokens
      if (!hasStepTokens && assistantRecords.length > 0) {
        Object.assign(assistantRecords.at(-1)!, v1StepUsageTokens(mData.tokens, recordedThinking(assistantRecords)));
      }
    }
  }

  const resolvedEndedAt = endedAt ?? timestampOfMs(session.time_updated ?? session.time_created);
  if (isSubagent && session.parent_id !== null) {
    const { durationMs, totalTokens } = deriveSubagentSummaryMetrics(records, startedAt, resolvedEndedAt, parentLink.durationMs);
    records.push({
      kind: 'subagent',
      agent_id: sessionId,
      session_id: opencodeSessionId(session.parent_id, meta.dbPath),
      parent_tool_use_id: parentLink.toolCallId,
      agent_type: session.agent ?? null,
      description: session.title ?? null,
      duration_ms: durationMs,
      total_tokens: totalTokens,
    } satisfies SubagentRecord);
  }

  records.push({
    kind: 'session',
    id: sessionId,
    title: session.title ?? null,
    project: projectSlugFromPath(normalizeObservedCwd(session.directory)),
    started_at: startedAt,
    ended_at: resolvedEndedAt,
    git_branch: gitBranch,
    version: session.version ?? null,
    message_count: visibleCount,
    countMode: 'total',
    jsonl_path: unit.key,
    source: name,
    // A session with a parent is one a sub-agent tool call created, also when the parent is gone.
    started_by: session.parent_id ? 'agent' : null,
  } satisfies SessionRecord);

  for (const record of records) yield record;

  return fingerprint;
}
