// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  normalizeObservedCwd,
  projectSlugFromPath,
  trunc,
  truncJson,
} from '../parsing.ts';
import type {
  MessageRecord,
  MessageVisibility,
  SessionRecord,
  SubagentRecord,
  SummaryRecord,
  ToolCallRecord,
  ToolResultRecord,
  TranscriptRecord,
} from './types.ts';
import {
  decodeBranchRecord,
  decodeRowBody,
  decodeSessionConfig,
  foldBranchTimeline,
  resolveActiveBranches,
  type DecodedWireEvent,
  type FoldedBranchTimeline,
  type StoredBranchInfo,
} from './dim-decode.ts';
import { dimSessionId } from './dim-identity.ts';
import type { DimSessionSnapshot } from './dim-source.ts';

const PROVIDER_NAME = 'dim';
const WORKSPACE_FILE_TOOLS = new Set(['read', 'write', 'edit', 'glob', 'grep']);

function padSeq(seq: number): string {
  return String(seq).padStart(6, '0');
}

function isoFromMs(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function dimMessageUuid(sessionId: string, branchId: string, seq: number, partTag: string): string {
  return `${sessionId}:b:${encodeURIComponent(branchId)}:s:${padSeq(seq)}:${partTag}`;
}

export function dimToolCallId(sessionId: string, branchId: string, rawCallId: string, dupIndex = 0): string {
  const base = `${sessionId}:b:${encodeURIComponent(branchId)}:tc:${encodeURIComponent(rawCallId)}`;
  return dupIndex > 0 ? `${base}:${dupIndex}` : base;
}

function extractToolFilePath(name: string, input: Record<string, unknown>): string | null {
  if (WORKSPACE_FILE_TOOLS.has(name) && typeof input.path === 'string' && input.path.length > 0) {
    return input.path;
  }
  if (typeof input.file_path === 'string' && input.file_path.length > 0) {
    return input.file_path;
  }
  return null;
}

function firstNonEmpty(...values: readonly (string | null | undefined)[]): string | null {
  for (const v of values) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

export interface ParsedDimMessageUuid {
  sessionId: string;
  branchId: string;
  sequence: number;
  partTag: string;
}

export function parseDimMessageUuid(uuid: string): ParsedDimMessageUuid | null {
  const bMarker = ':b:';
  const sMarker = ':s:';
  const bIdx = uuid.indexOf(bMarker);
  if (bIdx < 1) return null;
  const sIdx = uuid.indexOf(sMarker, bIdx + bMarker.length);
  if (sIdx < 0) return null;
  const afterSeq = uuid.indexOf(':', sIdx + sMarker.length);
  if (afterSeq < 0) return null;
  const sessionId = uuid.slice(0, bIdx);
  const seqStr = uuid.slice(sIdx + sMarker.length, afterSeq);
  const partTag = uuid.slice(afterSeq + 1);
  if (!/^\d+$/.test(seqStr) || !partTag) return null;
  const sequence = Number(seqStr);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  try {
    const branchId = decodeURIComponent(uuid.slice(bIdx + bMarker.length, sIdx));
    if (!branchId) return null;
    return { sessionId, branchId, sequence, partTag };
  } catch {
    return null;
  }
}

export interface ProjectedDimSession {
  records: TranscriptRecord[];
  fullTextByUuid: Map<string, string | null>;
}

export function projectDimSession(
  snapshot: DimSessionSnapshot,
  canonicalSessionId: string,
  unitKey: string,
  dbPath: string,
  captureFullText = false,
): ProjectedDimSession {
  const config = decodeSessionConfig(snapshot.header.config);
  const isMember = snapshot.header.leaderSessionId !== null || config.collaborationRole === 'member';
  const defaultModel = config.modelId ?? config.providerId ?? null;
  const rawCwd = firstNonEmpty(
    snapshot.header.worktreeSourceCwd,
    config.cwd,
    snapshot.header.catalogCwd,
  );
  const effectiveCwd = normalizeObservedCwd(rawCwd) ?? rawCwd;

  // Build branch metadata map.
  const branches = new Map<string, StoredBranchInfo>();
  for (const br of snapshot.branches) {
    const info = decodeBranchRecord(br.info, br.branchId);
    if (info) branches.set(br.branchId, { info, head: br.sequence });
  }
  if (!branches.has('main')) {
    branches.set('main', {
      info: { id: 'main', parent: null, branchPoint: null, createAnchor: null, title: null },
      head: 0,
    });
  }

  // Group decoded wire events by branch.
  const eventsByBranch = new Map<string, DecodedWireEvent[]>();
  for (const row of snapshot.events) {
    const unpacked = decodeRowBody(row.body);
    if (unpacked.length === 0) continue;
    const list = eventsByBranch.get(row.branchId) ?? [];
    for (const ev of unpacked) list.push(ev);
    eventsByBranch.set(row.branchId, list);
  }
  for (const list of eventsByBranch.values()) {
    list.sort((a, b) => a.sequence - b.sequence);
  }

  const mainEvents = eventsByBranch.get('main') ?? [];
  const active = resolveActiveBranches(branches, mainEvents);

  // Fold each branch independently.
  const foldedByBranch = new Map<string, FoldedBranchTimeline>();
  let latestEventMs: number | null = null;
  for (const [branchId, evs] of eventsByBranch) {
    const folded = foldBranchTimeline(evs);
    foldedByBranch.set(branchId, folded);
    if (folded.latestTimestampMs !== null && (latestEventMs === null || folded.latestTimestampMs > latestEventMs)) {
      latestEventMs = folded.latestTimestampMs;
    }
  }

  // Deterministic branch order: active chain in root->leaf order, then off-chain branches by (createAnchor, branchId).
  const orderedBranches: string[] = [];
  const seenBranch = new Set<string>();
  for (const seg of active.activeSegments) {
    if (!seenBranch.has(seg.branchId)) {
      seenBranch.add(seg.branchId);
      orderedBranches.push(seg.branchId);
    }
  }
  const offChain = [...eventsByBranch.keys()]
    .filter(b => !seenBranch.has(b))
    .sort((a, b) => {
      const ca = branches.get(a)?.info.createAnchor ?? Number.POSITIVE_INFINITY;
      const cb = branches.get(b)?.info.createAnchor ?? Number.POSITIVE_INFINITY;
      return ca !== cb ? ca - cb : (a < b ? -1 : a > b ? 1 : 0);
    });
  orderedBranches.push(...offChain);

  const messages: MessageRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const toolResults: ToolResultRecord[] = [];
  const summaries: SummaryRecord[] = [];
  const fullTextByUuid = new Map<string, string | null>();
  const emittedToolCallIds = new Map<string, Map<string, string>>(); // branchId -> rawCallId -> scopedId
  const usedToolCallIds = new Set<string>();
  const usedToolResultIds = new Set<string>();
  let visibleMessageCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasAnyTokens = false;
  let firstVisibleUserText: string | null = null;

  const branchTailUuid = new Map<string, string | null>();

  const recordMessage = (msg: MessageRecord, fullText: string | null) => {
    messages.push(msg);
    if (msg.visibility === 'visible') visibleMessageCount++;
    if (captureFullText) fullTextByUuid.set(msg.uuid, fullText);
  };

  const resolveScopedToolCallId = (branchId: string, rawCallId: string): string => {
    // Walk branch and its ancestors to find the emitted tool_call id.
    let current: string | null = branchId;
    const visited = new Set<string>();
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const found = emittedToolCallIds.get(current)?.get(rawCallId);
      if (found) return found;
      current = branches.get(current)?.info.parent ?? null;
    }
    return dimToolCallId(canonicalSessionId, branchId, rawCallId);
  };

  const agentIdForMessages = isMember ? canonicalSessionId : null;
  const isSidechain: 0 | 1 = isMember ? 1 : 0;

  for (const branchId of orderedBranches) {
    const folded = foldedByBranch.get(branchId);
    if (!folded) continue;
    const activeCutoff = active.activeCutoffByBranch.get(branchId);
    const branchCallMap = new Map<string, string>();
    emittedToolCallIds.set(branchId, branchCallMap);

    const parentBranchId = branches.get(branchId)?.info.parent ?? null;
    let prevUuid: string | null = parentBranchId ? (branchTailUuid.get(parentBranchId) ?? null) : null;
    let activeModel = defaultModel;

    const visibilityOf = (seq: number): MessageVisibility =>
      activeCutoff !== undefined && seq <= activeCutoff ? 'visible' : 'inactive';

    for (const item of folded.items) {
      const baseVisibility = visibilityOf(item.sequence);
      const timestamp = isoFromMs(item.createAt);

      switch (item.kind) {
        case 'input': {
          const visibility: MessageVisibility = item.withdrawnOrDeleted ? 'inactive' : baseVisibility;
          if (item.operatorTexts.length > 0 || item.hasOperatorImage) {
            const fullText = item.operatorTexts.length > 0 ? item.operatorTexts.join('\n') : null;
            const uuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, 'user');
            if (visibility === 'visible' && firstVisibleUserText === null && fullText !== null) {
              firstVisibleUserText = fullText;
            }
            recordMessage({
              kind: 'message',
              uuid,
              session_id: canonicalSessionId,
              type: 'user',
              parent_uuid: prevUuid,
              timestamp,
              role: 'user',
              text: fullText !== null ? trunc(fullText) : null,
              content_type: fullText !== null ? 'text' : 'unknown',
              is_meta: 0,
              harness_kind: null,
              visibility,
              model: null,
              is_sidechain: isSidechain,
              agent_id: agentIdForMessages,
              input_tokens: null,
              output_tokens: null,
              cwd: effectiveCwd,
              skill: null,
              source: PROVIDER_NAME,
            }, fullText);
            prevUuid = uuid;
          }

          for (let idx = 0; idx < item.metaBlocks.length; idx++) {
            const meta = item.metaBlocks[idx]!;
            const uuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, `meta:${idx}`);
            const fullText = meta.text.length > 0 ? meta.text : null;
            recordMessage({
              kind: 'message',
              uuid,
              session_id: canonicalSessionId,
              type: 'user',
              parent_uuid: prevUuid,
              timestamp,
              role: 'user',
              text: fullText !== null ? trunc(fullText) : null,
              content_type: fullText !== null ? 'text' : 'unknown',
              is_meta: 1,
              harness_kind: meta.harnessKind,
              visibility,
              model: null,
              is_sidechain: isSidechain,
              agent_id: agentIdForMessages,
              input_tokens: null,
              output_tokens: null,
              cwd: effectiveCwd,
              skill: meta.skill,
              source: PROVIDER_NAME,
            }, fullText);
            prevUuid = uuid;
          }
          break;
        }

        case 'model-request': {
          if (item.model) activeModel = item.model;
          const model = item.model ?? activeModel;
          const thinkingText = item.thinkingParts.filter(s => s.length > 0).join('\n\n');
          const bodyText = item.textParts.filter(s => s.length > 0).join('\n\n');
          const hasThinking = thinkingText.length > 0;
          const hasText = bodyText.length > 0;
          const hasTools = item.toolCalls.length > 0;
          const hasUsage = item.usage.input !== null || item.usage.output !== null;

          if (!hasThinking && !hasText && !hasTools && !hasUsage) {
            break;
          }

          if (item.usage.input !== null) {
            totalInputTokens += item.usage.input;
            hasAnyTokens = true;
          }
          if (item.usage.output !== null) {
            totalOutputTokens += item.usage.output;
            hasAnyTokens = true;
          }

          const asstUuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, 'asst');

          if (hasThinking && !hasText && !hasTools) {
            // Thinking-only turn carries usage directly.
            recordMessage({
              kind: 'message',
              uuid: asstUuid,
              session_id: canonicalSessionId,
              type: 'assistant',
              parent_uuid: prevUuid,
              timestamp,
              role: 'assistant',
              text: trunc(thinkingText),
              content_type: 'thinking',
              is_meta: 0,
              harness_kind: null,
              visibility: baseVisibility,
              model,
              is_sidechain: isSidechain,
              agent_id: agentIdForMessages,
              input_tokens: item.usage.input,
              output_tokens: item.usage.output,
              cwd: effectiveCwd,
              skill: null,
              source: PROVIDER_NAME,
            }, thinkingText);
            prevUuid = asstUuid;
            break;
          }

          if (hasThinking) {
            // Sibling reasoning message attached via `${asstUuid}:thinking` & parent_uuid = asstUuid (session-detail.ts:273).
            const thinkUuid = `${asstUuid}:thinking`;
            recordMessage({
              kind: 'message',
              uuid: thinkUuid,
              session_id: canonicalSessionId,
              type: 'assistant',
              parent_uuid: asstUuid,
              timestamp,
              role: 'assistant',
              text: trunc(thinkingText),
              content_type: 'thinking',
              is_meta: 0,
              harness_kind: null,
              visibility: baseVisibility,
              model,
              is_sidechain: isSidechain,
              agent_id: agentIdForMessages,
              input_tokens: null,
              output_tokens: null,
              cwd: effectiveCwd,
              skill: null,
              source: PROVIDER_NAME,
            }, thinkingText);
          }

          const contentType = hasText ? 'text' : hasTools ? 'tool_use' : 'unknown';
          recordMessage({
            kind: 'message',
            uuid: asstUuid,
            session_id: canonicalSessionId,
            type: 'assistant',
            parent_uuid: prevUuid,
            timestamp,
            role: 'assistant',
            text: hasText ? trunc(bodyText) : null,
            content_type: contentType,
            is_meta: 0,
            harness_kind: null,
            visibility: baseVisibility,
            model,
            is_sidechain: isSidechain,
            agent_id: agentIdForMessages,
            input_tokens: item.usage.input,
            output_tokens: item.usage.output,
            cwd: effectiveCwd,
            skill: null,
            source: PROVIDER_NAME,
          }, hasText ? bodyText : null);
          prevUuid = asstUuid;

          for (const call of item.toolCalls) {
            let dup = 0;
            let scopedId = dimToolCallId(canonicalSessionId, branchId, call.id, dup);
            while (usedToolCallIds.has(scopedId)) {
              dup++;
              scopedId = dimToolCallId(canonicalSessionId, branchId, call.id, dup);
            }
            usedToolCallIds.add(scopedId);
            if (!branchCallMap.has(call.id)) branchCallMap.set(call.id, scopedId);
            toolCalls.push({
              kind: 'tool_call',
              id: scopedId,
              message_uuid: asstUuid,
              session_id: canonicalSessionId,
              name: call.name,
              presentation: 'default',
              input_json: truncJson(call.input) ?? '{}',
              file_path: extractToolFilePath(call.name, call.input),
            });
          }
          break;
        }

        case 'tool-result': {
          const msgUuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, 'toolres');
          recordMessage({
            kind: 'message',
            uuid: msgUuid,
            session_id: canonicalSessionId,
            type: 'user',
            parent_uuid: prevUuid,
            timestamp,
            role: 'user',
            text: null,
            content_type: 'tool_result',
            is_meta: 0,
            harness_kind: null,
            visibility: baseVisibility,
            model: null,
            is_sidechain: isSidechain,
            agent_id: agentIdForMessages,
            input_tokens: null,
            output_tokens: null,
            cwd: effectiveCwd,
            skill: null,
            source: PROVIDER_NAME,
          }, null);
          prevUuid = msgUuid;

          let ctxIdx = 0;
          for (const res of item.results) {
            let scopedCallId = resolveScopedToolCallId(branchId, res.callId);
            let dup = 0;
            while (usedToolResultIds.has(scopedCallId)) {
              dup++;
              scopedCallId = `${resolveScopedToolCallId(branchId, res.callId)}:r${dup}`;
            }
            usedToolResultIds.add(scopedCallId);
            toolResults.push({
              kind: 'tool_result',
              tool_use_id: scopedCallId,
              message_uuid: msgUuid,
              session_id: canonicalSessionId,
              content: trunc(res.content),
              file_path: res.fileWrittenPath,
              is_error: res.isError ? 1 : 0,
            });
            for (const ctxText of res.contextMessages) {
              const ctxUuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, `toolctx:${ctxIdx++}`);
              recordMessage({
                kind: 'message',
                uuid: ctxUuid,
                session_id: canonicalSessionId,
                type: 'user',
                parent_uuid: prevUuid,
                timestamp,
                role: 'user',
                text: trunc(ctxText),
                content_type: 'text',
                is_meta: 1,
                harness_kind: 'attachment',
                visibility: baseVisibility,
                model: null,
                is_sidechain: isSidechain,
                agent_id: agentIdForMessages,
                input_tokens: null,
                output_tokens: null,
                cwd: effectiveCwd,
                skill: null,
                source: PROVIDER_NAME,
              }, ctxText);
              prevUuid = ctxUuid;
            }
          }
          break;
        }

        case 'compaction': {
          if (item.usage.input !== null) {
            totalInputTokens += item.usage.input;
            hasAnyTokens = true;
          }
          if (item.usage.output !== null) {
            totalOutputTokens += item.usage.output;
            hasAnyTokens = true;
          }
          summaries.push({
            kind: 'summary',
            id: `${canonicalSessionId}:b:${encodeURIComponent(branchId)}:summary:${padSeq(item.sequence)}`,
            session_id: canonicalSessionId,
            timestamp,
            source: 'compaction',
            content: trunc(item.summaryText),
            visibility: baseVisibility,
            input_tokens: item.usage.input,
            output_tokens: item.usage.output,
          });
          break;
        }

        case 'interrupt': {
          const uuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, 'int');
          recordMessage({
            kind: 'message',
            uuid,
            session_id: canonicalSessionId,
            type: 'system',
            parent_uuid: prevUuid,
            timestamp,
            role: 'system',
            text: trunc(item.reason),
            content_type: 'text',
            is_meta: 1,
            harness_kind: 'interruption',
            visibility: baseVisibility,
            model: null,
            is_sidechain: isSidechain,
            agent_id: agentIdForMessages,
            input_tokens: null,
            output_tokens: null,
            cwd: effectiveCwd,
            skill: null,
            source: PROVIDER_NAME,
          }, item.reason);
          prevUuid = uuid;
          break;
        }

        case 'error': {
          const uuid = dimMessageUuid(canonicalSessionId, branchId, item.sequence, 'err');
          recordMessage({
            kind: 'message',
            uuid,
            session_id: canonicalSessionId,
            type: 'system',
            parent_uuid: prevUuid,
            timestamp,
            role: 'system',
            text: trunc(item.message),
            content_type: 'text',
            is_meta: 1,
            harness_kind: 'error',
            visibility: baseVisibility,
            model: null,
            is_sidechain: isSidechain,
            agent_id: agentIdForMessages,
            input_tokens: null,
            output_tokens: null,
            cwd: effectiveCwd,
            skill: null,
            source: PROVIDER_NAME,
          }, item.message);
          prevUuid = uuid;
          break;
        }
      }
    }

    branchTailUuid.set(branchId, prevUuid);
  }

  // Sort messages deterministically by (timestamp, uuid) to match SQLite ORDER BY timestamp, uuid.
  messages.sort((left, right) => {
    const lt = left.timestamp ?? '';
    const rt = right.timestamp ?? '';
    if (lt !== rt) return lt < rt ? -1 : 1;
    return left.uuid < right.uuid ? -1 : left.uuid > right.uuid ? 1 : 0;
  });

  const startedAtMs = snapshot.header.createdAtMs > 0 ? snapshot.header.createdAtMs : latestEventMs;
  const endedAtCandidates = [
    snapshot.header.catalogUpdatedAtMs,
    latestEventMs,
    startedAtMs,
  ].filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  const endedAtMs = endedAtCandidates.length > 0 ? Math.max(...endedAtCandidates) : null;

  const derivedTitle = firstVisibleUserText !== null ? trunc(firstVisibleUserText.split('\n')[0]!, 120) : null;
  const title = firstNonEmpty(
    snapshot.header.metadataTitle,
    config.initialTitle,
    snapshot.header.catalogPreview,
    derivedTitle,
  );

  const sessionRecord: SessionRecord = {
    kind: 'session',
    id: canonicalSessionId,
    title,
    project: projectSlugFromPath(effectiveCwd),
    started_at: isoFromMs(startedAtMs),
    ended_at: isoFromMs(endedAtMs),
    git_branch: null,
    version: snapshot.formatVersion !== null ? `format-${snapshot.formatVersion}` : null,
    message_count: visibleMessageCount,
    countMode: 'total',
    jsonl_path: unitKey,
    source: PROVIDER_NAME,
    started_by: isMember ? 'agent' : null,
  };

  const records: TranscriptRecord[] = [
    ...messages,
    ...toolCalls,
    ...toolResults,
    ...summaries,
  ];

  // Member session owns its complete SubagentRecord so leader retraction + member cascade never loses fields.
  if (isMember && snapshot.header.leaderSessionId && snapshot.leaderLink?.leaderExists) {
    const leaderCanonicalId = dimSessionId(snapshot.header.leaderSessionId, dbPath);
    const parentToolUseId = snapshot.leaderLink.branchId && snapshot.leaderLink.callId
      ? dimToolCallId(leaderCanonicalId, snapshot.leaderLink.branchId, snapshot.leaderLink.callId)
      : null;
    const elapsedMs = startedAtMs !== null && endedAtMs !== null && endedAtMs >= startedAtMs
      ? endedAtMs - startedAtMs
      : null;
    const subagent: SubagentRecord = {
      kind: 'subagent',
      agent_id: canonicalSessionId,
      session_id: leaderCanonicalId,
      parent_tool_use_id: parentToolUseId,
      agent_type: snapshot.leaderLink.agentType,
      description: snapshot.leaderLink.description !== null ? trunc(snapshot.leaderLink.description) : null,
      duration_ms: elapsedMs,
      total_tokens: hasAnyTokens ? totalInputTokens + totalOutputTokens : null,
    };
    records.push(subagent);
  }

  records.push(sessionRecord);
  return { records, fullTextByUuid };
}
