// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';

import { TRANSCRIPT_FILE_FILTER, filePath, projectSlugFromPath, sourceInventoryIssue, trunc, truncJson } from '../parsing.ts';
import { classifyKimiCursor, snapshotKimiSession } from './kimi-manifest.ts';
import type { KimiSessionSnapshot } from './kimi-manifest.ts';
import type {
  Cursor,
  DiscoverContext,
  TranscriptRecord,
  IndexUnit,
  HarnessKind,
  MessageRecord,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  InventoryIssue,
  SubagentRecord,
  SummaryRecord,
  ToolCallRecord,
  ToolResultRecord,
} from './types.ts';

type JsonRecord = Record<string, any>;

interface KimiSessionUnitMeta extends KimiSessionSnapshot {
  readonly kind: 'session';
  readonly mode: 'replay' | 'tombstone';
  readonly identityWitnesses?: readonly KimiIdentityWitness[];
  readonly standaloneFile?: string;
}

interface KimiIdentityWitness {
  readonly sessionId: string;
  readonly snapshots: readonly KimiSessionSnapshot[];
}

interface LineRecord {
  readonly line: number;
  readonly record: JsonRecord;
}

interface ProjectedSession {
  readonly messages: MessageRecord[];
  readonly toolCalls: ToolCallRecord[];
  readonly toolResults: ToolResultRecord[];
  readonly summaries: SummaryRecord[];
  /** For each summary, the index in `messages` of the message it stands before. */
  readonly summaryPositions: number[];
  readonly subagents: SubagentRecord[];
  readonly durations: TranscriptRecord[];
  readonly mainMessageCount: number;
  readonly mainWirePath: string;
}

const SOURCE = 'kimi';
export const KIMI_CANONICAL_TRANSCRIPT_MARKER = '__kimi_canonical_transcript_v6__';

function defaultKimiRoot(): string {
  return process.env['KIMI_CODE_HOME'] ?? join(homedir(), '.kimi-code');
}

function readState(path: string): JsonRecord {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as JsonRecord
      : {};
  } catch {
    return {};
  }
}

function readWire(path: string): LineRecord[] {
  const lines = readFileSync(path, 'utf8').split('\n');
  const records: LineRecord[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.endsWith('\r') ? lines[index]!.slice(0, -1) : lines[index]!;
    if (line.length === 0) continue;
    try {
      records.push({ line: index + 1, record: JSON.parse(line) as JsonRecord });
    } catch (error) {
      if (index === lines.length - 1) break;
      throw new Error(`wire.jsonl: corrupted line ${index + 1} in ${path}: ${String(error)}`, {
        cause: error,
      });
    }
  }
  return records;
}

function normalizeTime(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return null;
}

function contentParts(content: unknown): JsonRecord[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content)
    ? content.filter((part): part is JsonRecord => part !== null && typeof part === 'object')
    : [];
}

function rawPartText(part: JsonRecord): string | null {
  if (part.type === 'text' && typeof part.text === 'string') return part.text;
  if (part.type === 'think' && typeof part.think === 'string') return part.think;
  if (part.type === 'thinking' && typeof part.thinking === 'string') return part.thinking;
  return null;
}

function partText(part: JsonRecord): string | null {
  const text = rawPartText(part);
  return text === null ? null : trunc(text);
}

function partContentType(part: JsonRecord): string {
  return part.type === 'think' || part.type === 'thinking'
    ? 'thinking'
    : typeof part.type === 'string'
      ? part.type
      : 'unknown';
}

function messageText(content: unknown): string | null {
  const parts = contentParts(content);
  const text = parts.map(partText).filter((value): value is string => value !== null);
  return text.length > 0 ? trunc(text.join('\n')) : null;
}

function messageContentType(content: unknown): string {
  const types = new Set(contentParts(content).map(partContentType));
  return types.size === 1 ? [...types][0]! : 'unknown';
}

export function namespacedSessionId(nativeId: string): string {
  return `kimi:${nativeId}`;
}

function namespacedAgentId(sessionId: string, agentId: string): string {
  return `${sessionId}:${agentId}`;
}

function namespacedEventId(sessionId: string, agentId: string, nativeId: unknown, line: number): string {
  const suffix = typeof nativeId === 'string' && nativeId.length > 0 ? nativeId : `line-${line}`;
  return `${sessionId}:${agentId}:${suffix}`;
}

function namespacedToolId(sessionId: string, agentId: string, nativeId: unknown): string {
  return `${sessionId}:${agentId}:${String(nativeId)}`;
}

function numericField(record: JsonRecord, ...fields: string[]): number | null {
  const value = fields.map((field) => record[field]).find((candidate) => (
    typeof candidate === 'number' && Number.isFinite(candidate)
  ));
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function inputUsage(usage: JsonRecord): number | null {
  const normalized = numericField(usage, 'input_tokens', 'inputTokens');
  if (normalized !== null) return normalized;
  const fields = ['inputOther', 'inputCacheRead', 'inputCacheCreation'];
  const values = fields.map((field) => numericField(usage, field));
  return values.some((value) => value !== null)
    ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : null;
}

function outputUsage(usage: JsonRecord): number | null {
  return numericField(usage, 'output_tokens', 'outputTokens', 'output');
}

function isRealUserMessage(message: JsonRecord): boolean {
  if (message.role !== 'user') return false;
  const origin = message.origin as JsonRecord | undefined;
  if (origin === undefined || origin.kind === 'user') return true;
  return (origin.kind === 'skill_activation' || origin.kind === 'plugin_command')
    && origin.trigger === 'user-slash';
}

function slashCommandText(command: string, args: unknown): string {
  const trimmedArgs = typeof args === 'string' ? args.trim() : '';
  return trimmedArgs.length > 0 ? `${command} ${trimmedArgs}` : command;
}

function userSlashCommandText(message: JsonRecord): string | null {
  const origin = message.origin as JsonRecord | undefined;
  if (message.role === 'user' && origin?.trigger === 'user-slash') {
    if (origin.kind === 'skill_activation' && typeof origin.skillName === 'string') {
      return slashCommandText(`/${origin.skillName}`, origin.skillArgs);
    }
    if (
      origin.kind === 'plugin_command'
      && typeof origin.pluginId === 'string'
      && typeof origin.commandName === 'string'
    ) {
      return slashCommandText(`/${origin.pluginId}:${origin.commandName}`, origin.commandArgs);
    }
  }
  return null;
}

function projectedMessageText(message: JsonRecord): string | null {
  const slashCommand = userSlashCommandText(message);
  return slashCommand === null ? messageText(message.content) : trunc(slashCommand);
}

/** What a message Kimi wrote itself is. Null for the person's own messages and the model's. */
function harnessKindOf(message: JsonRecord): HarnessKind | null {
  const origin = message.origin as JsonRecord | undefined;
  if (origin === undefined || origin.kind === 'user' || isRealUserMessage(message)) return null;
  if (origin.kind === 'skill_activation') return 'skill';
  if (origin.kind === 'injection') return 'reminder';
  // The prompt a sub-agent starts from is a system trigger named for it.
  if (origin.kind === 'system_trigger' && origin.name === 'subagent') return 'task';
  return 'other';
}

function canonicalMessageContentType(message: JsonRecord): string {
  const origin = message.origin as JsonRecord | undefined;
  return origin?.kind === 'skill_activation' && !isRealUserMessage(message)
    ? 'skill_instructions'
    : messageContentType(message.content);
}

function projectSession(meta: KimiSessionUnitMeta, sessionId: string, state: JsonRecord): ProjectedSession {
  const cwd = typeof state.cwd === 'string'
    ? state.cwd
    : typeof state.workDir === 'string'
      ? state.workDir
      : null;
  const messages: MessageRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];
  const toolResults: ToolResultRecord[] = [];
  const summaries: SummaryRecord[] = [];
  const summaryPositions: number[] = [];
  const durations: TranscriptRecord[] = [];
  const childParentCalls = new Map<string, string>();
  let mainMessageCount = 0;

  for (const wire of meta.wireFiles) {
    const wireMessageStart = messages.length;
    const records = readWire(wire.path);
    const agentDbId = wire.main ? null : namespacedAgentId(sessionId, wire.agentId);
    let previousUuid: string | null = null;
    let model: string | null = null;
    const stepStarts = new Map<string, number>();
    const stepMessages = new Map<string, MessageRecord[]>();
    const callMessageUuids = new Map<string, string>();
    const injectionOwnerPromptIds = new Map<string, string | undefined>();
    const realUserPromptIds = new Map<string, string | undefined>();
    let undoFloor = wireMessageStart;

    const resetOpenState = (): void => {
      stepStarts.clear();
      stepMessages.clear();
      callMessageUuids.clear();
    };

    const applyUndo = (count: number): void => {
      if (count <= 0) return;
      const removedMessageUuids = new Set<string>();
      let removedUserCount = 0;
      let anchorPromptId: string | undefined;
      for (let index = messages.length - 1; index >= undoFloor; index--) {
        const message = messages[index]!;
        // Once the requested prompts are gone, keep walking back only through the
        // injections that this last-removed prompt owns and that precede it.
        if (removedUserCount >= count) {
          if (anchorPromptId === undefined
            || injectionOwnerPromptIds.get(message.uuid) !== anchorPromptId) break;
        }
        messages.splice(index, 1);
        removedMessageUuids.add(message.uuid);
        injectionOwnerPromptIds.delete(message.uuid);
        if (wire.main) mainMessageCount--;
        if (realUserPromptIds.has(message.uuid)) {
          const promptId = realUserPromptIds.get(message.uuid);
          realUserPromptIds.delete(message.uuid);
          if (++removedUserCount >= count) anchorPromptId = promptId;
        }
      }
      const removedToolIds = new Set(
        toolCalls.filter((call) => removedMessageUuids.has(call.message_uuid)).map((call) => call.id),
      );
      for (let index = toolCalls.length - 1; index >= 0; index--) {
        if (removedMessageUuids.has(toolCalls[index]!.message_uuid)) toolCalls.splice(index, 1);
      }
      for (let index = toolResults.length - 1; index >= 0; index--) {
        const result = toolResults[index]!;
        if (removedMessageUuids.has(result.message_uuid) || removedToolIds.has(result.tool_use_id)) {
          toolResults.splice(index, 1);
        }
      }
      for (let index = durations.length - 1; index >= 0; index--) {
        const duration = durations[index]!;
        if (duration.kind === 'message-turn-duration' && removedMessageUuids.has(duration.uuid)) {
          durations.splice(index, 1);
        }
      }
      previousUuid = messages.slice(wireMessageStart).at(-1)?.uuid ?? null;
      resetOpenState();
    };

    const pushMessage = (message: MessageRecord, stepUuid?: string): void => {
      messages.push(message);
      if (wire.main) mainMessageCount++;
      previousUuid = message.uuid;
      if (stepUuid !== undefined) {
        const entries = stepMessages.get(stepUuid) ?? [];
        entries.push(message);
        stepMessages.set(stepUuid, entries);
      }
    };

    for (const { line, record } of records) {
      const timestamp = normalizeTime(record.time);
      if (record.type === 'config.update') {
        model = typeof record.modelAlias === 'string' ? record.modelAlias : model;
        continue;
      }
      if (record.type === 'context.clear') {
        undoFloor = messages.length;
        resetOpenState();
        continue;
      }
      if (record.type === 'context.undo') {
        applyUndo(typeof record.count === 'number' ? record.count : 0);
        continue;
      }
      if (record.type === 'context.append_message') {
        const source = record.message as JsonRecord | undefined;
        if (source === undefined || typeof source.role !== 'string') continue;
        const uuid = namespacedEventId(sessionId, wire.agentId, source.id, line);
        const origin = source.origin as JsonRecord | undefined;
        const messageUuid = uuid;
        const harnessKind = harnessKindOf(source);
        pushMessage({
          kind: 'message',
          uuid,
          session_id: sessionId,
          type: source.role,
          parent_uuid: previousUuid,
          timestamp,
          role: source.role,
          text: projectedMessageText(source),
          // A protocol 1.0 result arrives as a message of its own. Its text is the
          // result, which the tool_result record below carries as well.
          content_type: source.role === 'tool' && typeof source.toolCallId === 'string'
            ? 'tool_result'
            : canonicalMessageContentType(source),
          is_meta: harnessKind === null ? 0 : 1,
          harness_kind: harnessKind,
          visibility: 'visible',
          model,
          is_sidechain: wire.main ? 0 : 1,
          agent_id: agentDbId,
          input_tokens: null,
          output_tokens: null,
          cwd,
          skill: null,
          source: SOURCE,
        });
        if (origin?.kind === 'injection') injectionOwnerPromptIds.set(messageUuid, origin.ownerPromptId);
        if (isRealUserMessage(source)) realUserPromptIds.set(messageUuid, source.id);
        if (Array.isArray(source.toolCalls)) {
          for (const call of source.toolCalls) {
            if (call === null || typeof call !== 'object' || typeof call.id !== 'string') continue;
            const fn = call.function as JsonRecord | undefined;
            const name = typeof fn?.name === 'string' ? fn.name : 'tool';
            let args: unknown = fn?.arguments ?? {};
            if (typeof args === 'string') {
              try { args = JSON.parse(args); } catch { args = { raw: args }; }
            }
            const toolId = namespacedToolId(sessionId, wire.agentId, call.id);
            toolCalls.push({
              kind: 'tool_call',
              id: toolId,
              message_uuid: messageUuid,
              session_id: sessionId,
              name,
              presentation: name === 'Skill' ? 'skill' : 'default',
              input_json: truncJson(args) ?? '{}',
              file_path: filePath(name, args as JsonRecord | undefined),
            });
            callMessageUuids.set(call.id, messageUuid);
          }
        }
        if (source.role === 'tool' && typeof source.toolCallId === 'string') {
          const toolId = namespacedToolId(sessionId, wire.agentId, source.toolCallId);
          toolResults.push({
            kind: 'tool_result',
            tool_use_id: toolId,
            message_uuid: messageUuid,
            session_id: sessionId,
            content: messageText(source.content) ?? '',
            file_path: null,
            is_error: source.isError === true ? 1 : 0,
          });
        }
        continue;
      }
      if (record.type === 'context.apply_compaction') {
        const content = typeof record.contextSummary === 'string'
          ? record.contextSummary
          : typeof record.summary === 'string'
            ? record.summary
            : messageText((record.summary as JsonRecord | undefined)?.content);
        if (content !== null) {
          summaries.push({
            kind: 'summary',
            id: namespacedEventId(sessionId, wire.agentId, undefined, line),
            session_id: sessionId,
            timestamp,
            source: 'compaction',
            content,
          });
          // Undo cannot reach below this point (the floor set just below), so
          // the index stays the summary's place among the messages.
          summaryPositions.push(messages.length);
        }
        undoFloor = messages.length;
        resetOpenState();
        continue;
      }
      if (record.type !== 'context.append_loop_event') continue;
      const event = record.event as JsonRecord | undefined;
      if (event === undefined || typeof event.type !== 'string') continue;
      if (event.type === 'step.begin' && typeof event.uuid === 'string') {
        stepStarts.set(event.uuid, typeof record.time === 'number' ? record.time : 0);
        continue;
      }
      if (event.type === 'content.part' && typeof event.stepUuid === 'string') {
        const part = event.part as JsonRecord | undefined;
        if (part === undefined) continue;
        const text = partText(part);
        if (text === null || text.trim().length === 0) continue;
        pushMessage({
          kind: 'message',
          uuid: namespacedEventId(sessionId, wire.agentId, event.uuid, line),
          session_id: sessionId,
          type: 'assistant',
          parent_uuid: previousUuid,
          timestamp,
          role: 'assistant',
          text,
          content_type: partContentType(part),
          is_meta: 0,
          visibility: 'visible',
          model,
          is_sidechain: wire.main ? 0 : 1,
          agent_id: agentDbId,
          input_tokens: null,
          output_tokens: null,
          cwd,
          skill: null,
          source: SOURCE,
        }, event.stepUuid);
        continue;
      }
      if (event.type === 'tool.call' && typeof event.stepUuid === 'string' && event.toolCallId !== undefined) {
        const uuid = namespacedEventId(sessionId, wire.agentId, event.uuid, line);
        const toolId = namespacedToolId(sessionId, wire.agentId, event.toolCallId);
        pushMessage({
          kind: 'message', uuid, session_id: sessionId, type: 'assistant', parent_uuid: previousUuid,
          timestamp, role: 'assistant', text: null, content_type: 'tool_use', is_meta: 0,
          visibility: 'visible', model,
          is_sidechain: wire.main ? 0 : 1, agent_id: agentDbId, input_tokens: null,
          output_tokens: null, cwd, skill: null, source: SOURCE,
        }, event.stepUuid);
        toolCalls.push({
          kind: 'tool_call',
          id: toolId,
          message_uuid: uuid,
          session_id: sessionId,
          name: String(event.name ?? 'tool'),
          presentation: event.name === 'Skill' ? 'skill' : 'default',
          input_json: truncJson(event.args ?? {}) ?? '{}',
          file_path: filePath(String(event.name ?? 'tool'), event.args as JsonRecord | undefined),
        });
        callMessageUuids.set(String(event.toolCallId), uuid);
        continue;
      }
      if (event.type === 'tool.result' && event.toolCallId !== undefined) {
        const nativeToolId = String(event.toolCallId);
        const result = event.result as JsonRecord | undefined;
        const output = result?.output;
        const content = typeof output === 'string' ? trunc(output) : truncJson(output ?? '') ?? '';
        const toolId = namespacedToolId(sessionId, wire.agentId, nativeToolId);
        toolResults.push({
          kind: 'tool_result',
          tool_use_id: toolId,
          message_uuid: callMessageUuids.get(nativeToolId) ?? '',
          session_id: sessionId,
          content,
          file_path: null,
          is_error: result?.isError === true ? 1 : 0,
        });
        const childId = typeof content === 'string' ? /^agent_id:\s*(\S+)/m.exec(content)?.[1] : undefined;
        if (childId !== undefined) childParentCalls.set(childId, toolId);
        continue;
      }
      if (event.type === 'step.end' && typeof event.uuid === 'string') {
        const step = stepMessages.get(event.uuid) ?? [];
        const last = step.at(-1);
        if (last !== undefined) {
          const usage = event.usage as JsonRecord | undefined;
          if (usage !== undefined) {
            last.input_tokens = inputUsage(usage);
            last.output_tokens = outputUsage(usage);
          }
          const started = stepStarts.get(event.uuid);
          if (started !== undefined && typeof record.time === 'number' && record.time >= started) {
            durations.push({ kind: 'message-turn-duration', uuid: last.uuid, turn_duration_ms: record.time - started });
          }
        }
      }
    }
  }

  const agents = state.agents as JsonRecord | undefined;
  const subagents: SubagentRecord[] = [];
  if (agents !== undefined) {
    for (const [agentId, candidate] of Object.entries(agents)) {
      if (agentId === 'main' || candidate === null || typeof candidate !== 'object') continue;
      const agent = candidate as JsonRecord;
      const labels = agent.labels as JsonRecord | undefined;
      subagents.push({
        kind: 'subagent',
        agent_id: namespacedAgentId(sessionId, agentId),
        session_id: sessionId,
        parent_tool_use_id: childParentCalls.get(agentId) ?? null,
        agent_type: typeof labels?.profile === 'string'
          ? labels.profile
          : typeof agent.type === 'string'
            ? agent.type
            : null,
        description: typeof agent.swarmItem === 'string' ? agent.swarmItem : null,
        duration_ms: null,
        total_tokens: null,
      });
    }
  }

  return {
    messages,
    toolCalls,
    toolResults,
    summaries,
    summaryPositions,
    subagents,
    durations,
    mainMessageCount,
    mainWirePath: meta.wireFiles.find((wire) => wire.main)?.path ?? join(meta.sessionDir, 'wire.jsonl'),
  };
}

function sessionDirectories(
  rootDir: string,
  reportIssue?: (issue: InventoryIssue) => void,
): string[] {
  const sessionsDir = join(rootDir, 'sessions');
  if (!existsSync(sessionsDir)) return [];
  const result: string[] = [];
  let workspaces;
  try {
    workspaces = readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    reportIssue?.(sourceInventoryIssue(sessionsDir, error));
    return result;
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue;
    const workspaceDir = join(sessionsDir, workspace.name);
    let sessions;
    try {
      sessions = readdirSync(workspaceDir, { withFileTypes: true });
    } catch (error) {
      reportIssue?.(sourceInventoryIssue(workspaceDir, error));
      continue;
    }
    for (const session of sessions) {
      if (session.isDirectory()) result.push(join(workspaceDir, session.name));
    }
  }
  return result.sort();
}

function changedSessionDirectories(rootDir: string, changedPaths: readonly string[]): Set<string> | null {
  const sessionsDir = join(rootDir, 'sessions');
  const result = new Set<string>();
  for (const changedPath of changedPaths) {
    const absolute = isAbsolute(changedPath)
      ? normalize(changedPath)
      : normalize(join(sessionsDir, changedPath));
    const inside = relative(sessionsDir, absolute);
    if (!inside) return null;
    if (inside.startsWith('..') || isAbsolute(inside)) continue;
    const [workspaceId, sessionId] = inside.split(sep);
    if (workspaceId && !sessionId) return null;
    if (workspaceId && sessionId) result.add(join(sessionsDir, workspaceId, sessionId));
  }
  return result;
}

function sessionDirectoryFromWirePath(wirePath: string): string {
  const parent = dirname(wirePath);
  return basename(parent) === 'main' && basename(dirname(parent)) === 'agents'
    ? dirname(dirname(parent))
    : parent;
}

function verifyKimiIdentityWitnesses(
  rootDir: string,
  witnesses: readonly KimiIdentityWitness[] | undefined,
): void {
  if (witnesses === undefined || witnesses.length === 0) return;
  const sessionsDir = join(rootDir, 'sessions');
  if (!existsSync(sessionsDir)) {
    throw new Error(`Kimi session identity changed while indexing: ${sessionsDir}`);
  }
  const currentSessionDirs = sessionDirectories(rootDir, (issue) => {
    throw new Error(`Kimi session identity changed while indexing: ${issue.path}: ${issue.error}`);
  });
  for (const witness of witnesses) {
    const expectedDirs = witness.snapshots.map(({ sessionDir }) => sessionDir).sort();
    const currentDirs = currentSessionDirs.filter((sessionDir) => (
      namespacedSessionId(basename(sessionDir)) === witness.sessionId
    ));
    if (
      currentDirs.length !== expectedDirs.length
      || currentDirs.some((sessionDir, index) => sessionDir !== expectedDirs[index])
    ) {
      throw new Error(`Kimi session identity changed while indexing: ${witness.sessionId}`);
    }
    for (const expected of witness.snapshots) {
      const current = snapshotKimiSession(expected.sessionDir);
      if (current.currentCursor !== expected.currentCursor) {
        throw new Error(`Kimi session identity changed while indexing: ${witness.sessionId}`);
      }
    }
  }
}

function rawFromWire(path: string, messageUuid: string): RawRecord | null {
  if (!existsSync(path)) return null;
  const fallbackLine = /:line-(\d+)$/.exec(messageUuid)?.[1];
  const nativeId = messageUuid.split(':').at(-1);
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  const line = fallbackLine !== undefined
    ? lines[Number(fallbackLine) - 1]
    : lines.find((candidate) => nativeId !== undefined && candidate.includes(nativeId));
  if (!line) return null;
  let projectedText: string | null = null;
  try {
    const record = JSON.parse(line) as JsonRecord;
    if (record.type === 'context.append_message') {
      const message = record.message as JsonRecord | undefined;
      if (message !== undefined) {
        const slashCommand = userSlashCommandText(message);
        if (slashCommand !== null) projectedText = slashCommand;
        else {
          const parts = contentParts(message.content).map((part) => {
            return rawPartText(part);
          }).filter((part): part is string => part !== null);
          projectedText = parts.length > 0 ? parts.join('\n') : null;
        }
      }
    } else if (record.type === 'context.append_loop_event') {
      const part = (record.event as JsonRecord | undefined)?.part as JsonRecord | undefined;
      if (part !== undefined) projectedText = rawPartText(part);
    }
  } catch { /* malformed torn source line */ }
  return {
    text: line,
    totalLength: line.length,
    offset: 0,
    limit: line.length,
    hasMore: false,
    messageText: projectedText,
  };
}

const KIMI_WIRE_TYPE_RE = /^(?:config|context|turn|step|tool|subagent)\./;

function isKimiWireJsonlFile(filePath: string): boolean {
  if (!filePath.toLowerCase().endsWith('.jsonl')) return false;
  let text: string;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const slice = buf.subarray(0, n);
      const endNl = n === buf.length ? slice.lastIndexOf(0x0a) : n;
      text = (endNl > 0 ? slice.subarray(0, endNl) : slice).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  let checked = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rec = obj as JsonRecord;
    if (typeof rec.type !== 'string' || rec.type === 'session.start' || !KIMI_WIRE_TYPE_RE.test(rec.type)) {
      return false;
    }
    checked++;
    if (checked >= 16) break;
  }
  return checked > 0;
}

function buildStandaloneKimiSessionDirUnit(sessionDir: string): IndexUnit | null {
  let snapshot: KimiSessionSnapshot;
  try {
    snapshot = snapshotKimiSession(sessionDir);
  } catch {
    return null;
  }
  if (snapshot.wireFiles.length === 0) return null;
  if (!snapshot.wireFiles.some((wf) => isKimiWireJsonlFile(wf.path))) return null;
  const state = readState(snapshot.statePath);
  const cwd = typeof state.cwd === 'string' ? state.cwd : typeof state.workDir === 'string' ? state.workDir : null;
  const sessionId = namespacedSessionId(basename(sessionDir));
  return {
    key: sessionDir,
    sessionId,
    project: projectSlugFromPath(cwd) ?? undefined,
    meta: {
      kind: 'session',
      mode: 'replay',
      ...snapshot,
    } satisfies KimiSessionUnitMeta,
  };
}

function discoverStandaloneKimi(targetPath: string): IndexUnit[] | null {
  const resolved = normalize(targetPath);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    return null;
  }

  if (st.isFile()) {
    if (basename(resolved) === 'state.json') {
      const unit = buildStandaloneKimiSessionDirUnit(dirname(resolved));
      return unit ? [unit] : null;
    }
    if (!isKimiWireJsonlFile(resolved)) return null;
    if (basename(resolved) === 'wire.jsonl') {
      const candidateSessionDir = basename(dirname(dirname(resolved))) === 'agents'
        ? dirname(dirname(dirname(resolved)))
        : dirname(resolved);
      const dirUnit = buildStandaloneKimiSessionDirUnit(candidateSessionDir);
      if (dirUnit) return [dirUnit];
    }
    const cursor = `${st.mtimeMs}:0:kimi-standalone:${st.size}`;
    const stem = basename(resolved, '.jsonl');
    const sessionId = namespacedSessionId(stem);
    return [
      {
        key: resolved,
        sessionId,
        meta: {
          kind: 'session',
          mode: 'replay',
          standaloneFile: resolved,
          sessionDir: dirname(resolved),
          statePath: join(dirname(resolved), '__nonexistent_kimi_state__.json'),
          wireFiles: [{ agentId: 'main', main: true, path: resolved }],
          currentCursor: cursor,
        } satisfies KimiSessionUnitMeta,
      },
    ];
  }

  if (!st.isDirectory()) return null;
  const direct = buildStandaloneKimiSessionDirUnit(resolved);
  if (direct) return [direct];

  const units: IndexUnit[] = [];
  const stack = [resolved];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const hit = cur === resolved ? null : buildStandaloneKimiSessionDirUnit(cur);
    if (hit) {
      units.push(hit);
      continue;
    }
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(join(cur, entry.name));
    }
  }
  return units.length > 0 ? units : null;
}

export function createKimiProvider({ rootDir = defaultKimiRoot() }: { rootDir?: string } = {}): ProviderAdapter {
  const name = SOURCE;
  return {
    name,
    descriptor: { id: name, name: 'Kimi Code', vendor: 'Moonshot AI', defaultRoot: rootDir, color: '#6d6afc' },
    indexVersionMarker: KIMI_CANONICAL_TRANSCRIPT_MARKER,
    sessionUnitKey: ({ jsonlPath }) => sessionDirectoryFromWirePath(jsonlPath),
    watchTargets: (configuredRoot) => [
      { kind: 'tree', path: join(configuredRoot, 'sessions'), filter: TRANSCRIPT_FILE_FILTER },
      { kind: 'file', path: join(configuredRoot, 'session_index.jsonl') },
    ],
    discover(ctx: DiscoverContext): IndexUnit[] {
      const units: IndexUnit[] = [];
      const sessionsDir = join(rootDir, 'sessions');
      const indexedSessions = ctx.indexedSessions?.() ?? [];
      let inventoryComplete = true;
      const reportIssue = (issue: InventoryIssue): void => {
        inventoryComplete = false;
        ctx.reportIncompleteInventory?.(issue);
      };
      if (!existsSync(sessionsDir) && indexedSessions.length > 0) {
        reportIssue({ path: sessionsDir, error: 'Source folder is unavailable' });
      }
      const changedSessions = ctx.changedPaths === undefined
        ? null
        : changedSessionDirectories(rootDir, ctx.changedPaths);
      const indexedSessionDirById = new Map(indexedSessions.map(
        ({ sessionId, jsonlPath }) => [sessionId, sessionDirectoryFromWirePath(jsonlPath)],
      ));
      const indexedSessionByDir = new Map(indexedSessions.map((indexed) => (
        [sessionDirectoryFromWirePath(indexed.jsonlPath), indexed]
      )));
      const discoveredSessionDirs = sessionDirectories(rootDir, reportIssue);
      const discoveredBySessionId = new Map<string, string[]>();
      for (const sessionDir of discoveredSessionDirs) {
        const sessionId = namespacedSessionId(basename(sessionDir));
        discoveredBySessionId.set(sessionId, [
          ...(discoveredBySessionId.get(sessionId) ?? []),
          sessionDir,
        ]);
      }
      const candidateSessionDirs = new Set<string>(
        changedSessions === null
          ? discoveredSessionDirs
          : discoveredSessionDirs.filter((sessionDir) => changedSessions.has(sessionDir)),
      );
      for (const sessionDirs of discoveredBySessionId.values()) {
        if (sessionDirs.length < 2) continue;
        for (const sessionDir of sessionDirs) candidateSessionDirs.add(sessionDir);
      }
      for (const indexed of indexedSessions) {
        const indexedSessionDir = sessionDirectoryFromWirePath(indexed.jsonlPath);
        const inside = relative(sessionsDir, indexedSessionDir);
        if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
        const shouldReconcile = changedSessions === null || changedSessions.has(indexedSessionDir);
        if (!shouldReconcile) continue;
        const movedSessionDirs = discoveredBySessionId.get(indexed.sessionId) ?? [];
        if (movedSessionDirs.length === 1 && movedSessionDirs[0] !== indexedSessionDir) {
          candidateSessionDirs.add(movedSessionDirs[0]!);
        }
      }

      const snapshots = new Map<string, KimiSessionSnapshot>();
      for (const sessionDir of discoveredSessionDirs) {
        try {
          snapshots.set(sessionDir, snapshotKimiSession(sessionDir));
        } catch (error) {
          reportIssue(sourceInventoryIssue(sessionDir, error));
        }
      }

      const liveSessionDirsById = new Map<string, string[]>();
      for (const [sessionDir, snapshot] of snapshots) {
        if (snapshot.wireFiles.length === 0) continue;
        const sessionId = namespacedSessionId(basename(sessionDir));
        liveSessionDirsById.set(sessionId, [
          ...(liveSessionDirsById.get(sessionId) ?? []),
          sessionDir,
        ]);
      }
      const ambiguousSessionIds = new Set<string>();
      for (const [sessionId, sessionDirs] of liveSessionDirsById) {
        if (sessionDirs.length < 2) continue;
        ambiguousSessionIds.add(sessionId);
        reportIssue({
          path: sessionsDir,
          error: `Multiple live Kimi session directories share identity ${sessionId}`,
        });
      }

      const liveSessionIds = new Set(liveSessionDirsById.keys());
      const touchedSessionIds = new Set<string>();
      const replayCandidates: Array<{
        sessionDir: string;
        sessionId: string;
        snapshot: KimiSessionSnapshot;
        sourceLocal: boolean;
        retractSessionIds: readonly string[];
      }> = [];
      const plannedRetractions = new Set<string>();
      for (const sessionDir of [...candidateSessionDirs].sort()) {
        const snapshot = snapshots.get(sessionDir);
        if (snapshot === undefined) continue;
        const sessionId = namespacedSessionId(basename(sessionDir));
        touchedSessionIds.add(sessionId);
        const { wireFiles, currentCursor } = snapshot;
        if (wireFiles.length === 0) continue;
        if (ambiguousSessionIds.has(sessionId)) continue;
        const storedCursor = ctx.lastCursor(sessionDir);
        const indexedSessionDir = indexedSessionDirById.get(sessionId);
        const indexedAtDir = indexedSessionByDir.get(sessionDir);
        const ownsIndexedProvenance = indexedSessionDir === sessionDir;
        const cursorCanProveProvenance = ownsIndexedProvenance
          || (indexedSessionDir === undefined && indexedAtDir === undefined);
        const sourceLocal = cursorCanProveProvenance;
        const retractSessionIds = indexedAtDir !== undefined
          && indexedAtDir.sessionId !== sessionId
          && !liveSessionIds.has(indexedAtDir.sessionId)
          ? [indexedAtDir.sessionId]
          : [];
        if (
          changedSessions === null
          && cursorCanProveProvenance
          && classifyKimiCursor(storedCursor, currentCursor) === 'current'
        ) continue;
        for (const retractedSessionId of retractSessionIds) plannedRetractions.add(retractedSessionId);
        replayCandidates.push({
          sessionDir,
          sessionId,
          snapshot,
          sourceLocal,
          retractSessionIds,
        });
      }

      const pendingTombstones: Array<{
        indexed: (typeof indexedSessions)[number];
        sessionDir: string;
        snapshot: KimiSessionSnapshot;
      }> = [];
      for (const indexed of indexedSessions) {
        if (
          ambiguousSessionIds.has(indexed.sessionId)
          || liveSessionIds.has(indexed.sessionId)
          || plannedRetractions.has(indexed.sessionId)
        ) continue;
        const indexedSessionDir = sessionDirectoryFromWirePath(indexed.jsonlPath);
        const shouldReconcile = changedSessions === null
          || changedSessions.has(indexedSessionDir)
          || touchedSessionIds.has(indexed.sessionId);
        if (!shouldReconcile || !inventoryComplete) continue;
        let snapshot = snapshots.get(indexedSessionDir);
        if (snapshot === undefined) {
          try {
            snapshot = snapshotKimiSession(indexedSessionDir);
          } catch (error) {
            reportIssue(sourceInventoryIssue(indexedSessionDir, error));
            continue;
          }
        }
        if (snapshot.wireFiles.length > 0) {
          reportIssue({
            path: indexedSessionDir,
            error: 'Kimi session appeared after the identity census',
          });
          continue;
        }
        pendingTombstones.push({ indexed, sessionDir: indexedSessionDir, snapshot });
      }

      const verifiedSessionDirs = sessionDirectories(rootDir, reportIssue);
      if (inventoryComplete && !existsSync(sessionsDir) && indexedSessions.length > 0) {
        reportIssue({ path: sessionsDir, error: 'Source folder became unavailable during discovery' });
      }
      if (
        verifiedSessionDirs.length !== discoveredSessionDirs.length
        || verifiedSessionDirs.some((sessionDir, index) => sessionDir !== discoveredSessionDirs[index])
      ) {
        reportIssue({ path: sessionsDir, error: 'Kimi session inventory changed during discovery' });
      }

      const destructiveSessionIds = new Set([
        ...plannedRetractions,
        ...pendingTombstones.map(({ indexed }) => indexed.sessionId),
        ...replayCandidates.filter(({ sourceLocal }) => !sourceLocal).map(({ sessionId }) => sessionId),
      ]);
      for (const sessionId of destructiveSessionIds) {
        for (const sessionDir of discoveredBySessionId.get(sessionId) ?? []) {
          const before = snapshots.get(sessionDir);
          let after: KimiSessionSnapshot;
          try {
            after = snapshotKimiSession(sessionDir);
          } catch (error) {
            reportIssue(sourceInventoryIssue(sessionDir, error));
            continue;
          }
          if (before === undefined || before.currentCursor !== after.currentCursor) {
            reportIssue({
              path: sessionDir,
              error: 'Kimi session identity changed during discovery',
            });
          }
        }
      }

      const identityWitnessesFor = (sessionIds: readonly string[]): KimiIdentityWitness[] => (
        [...new Set(sessionIds)].map((sessionId) => ({
          sessionId,
          snapshots: (discoveredBySessionId.get(sessionId) ?? []).flatMap((sessionDir) => {
            const snapshot = snapshots.get(sessionDir);
            return snapshot === undefined ? [] : [snapshot];
          }),
        }))
      );

      for (const {
        sessionDir,
        sessionId,
        snapshot,
        sourceLocal,
        retractSessionIds,
      } of replayCandidates) {
        if (!inventoryComplete && !sourceLocal) continue;
        const state = readState(snapshot.statePath);
        const cwd = typeof state.cwd === 'string' ? state.cwd : typeof state.workDir === 'string' ? state.workDir : null;
        const identityWitnesses = sourceLocal && retractSessionIds.length === 0
          ? []
          : identityWitnessesFor([sessionId, ...retractSessionIds]);
        units.push({
          key: sessionDir,
          sessionId,
          ...(retractSessionIds.length === 0 ? {} : { retractSessionIds }),
          project: projectSlugFromPath(cwd) ?? undefined,
          meta: {
            kind: 'session',
            mode: 'replay',
            ...(identityWitnesses.length === 0 ? {} : { identityWitnesses }),
            ...snapshot,
          } satisfies KimiSessionUnitMeta,
        });
      }
      if (inventoryComplete) {
        for (const { indexed, sessionDir, snapshot } of pendingTombstones) {
          const identityWitnesses = identityWitnessesFor([indexed.sessionId]);
          units.push({
            key: sessionDir,
            sessionId: indexed.sessionId,
            retractSessionIds: [indexed.sessionId],
            meta: {
              kind: 'session',
              mode: 'tombstone',
              identityWitnesses,
              ...snapshot,
            } satisfies KimiSessionUnitMeta,
          });
        }
      }
      return units;
    },
    discoverStandalone: discoverStandaloneKimi,
    *parse(unit: IndexUnit, _cursor: Cursor): Generator<TranscriptRecord, Cursor> {
      const meta = unit.meta as KimiSessionUnitMeta;
      if (meta.standaloneFile) {
        const stBefore = statSync(meta.standaloneFile);
        const curBefore = `${stBefore.mtimeMs}:0:kimi-standalone:${stBefore.size}`;
        if (curBefore !== meta.currentCursor) {
          throw new Error(`Kimi standalone wire changed while indexing: ${meta.standaloneFile}`);
        }
        const state = readState(meta.statePath);
        const projected = projectSession(meta, unit.sessionId, state);
        const stAfter = statSync(meta.standaloneFile);
        if (`${stAfter.mtimeMs}:0:kimi-standalone:${stAfter.size}` !== curBefore) {
          throw new Error(`Kimi standalone wire changed while indexing: ${meta.standaloneFile}`);
        }
        yield { kind: 'delete-session', sessionId: unit.sessionId };
        yield {
          kind: 'session',
          id: unit.sessionId,
          title: null,
          project: unit.project ?? null,
          started_at: null,
          ended_at: null,
          git_branch: null,
          version: null,
          message_count: projected.mainMessageCount,
          countMode: 'total',
          jsonl_path: projected.mainWirePath,
          source: SOURCE,
        };
        let nextSummary = 0;
        for (const [index, message] of projected.messages.entries()) {
          while (projected.summaryPositions[nextSummary] === index) yield projected.summaries[nextSummary++]!;
          yield message;
        }
        yield* projected.summaries.slice(nextSummary);
        yield* projected.toolCalls;
        yield* projected.toolResults;
        yield* projected.subagents;
        yield* projected.durations;
        return curBefore;
      }
      verifyKimiIdentityWitnesses(rootDir, meta.identityWitnesses);
      const before = snapshotKimiSession(meta.sessionDir);
      if (before.currentCursor !== meta.currentCursor) {
        throw new Error(`Kimi session changed while indexing: ${meta.sessionDir}`);
      }
      if (meta.mode === 'tombstone') {
        const afterTombstone = snapshotKimiSession(meta.sessionDir);
        if (before.currentCursor !== afterTombstone.currentCursor) {
          throw new Error(`Kimi session changed while indexing: ${meta.sessionDir}`);
        }
        verifyKimiIdentityWitnesses(rootDir, meta.identityWitnesses);
        return afterTombstone.currentCursor;
      }
      const state = readState(meta.statePath);
      const projected = projectSession(meta, unit.sessionId, state);
      const after = snapshotKimiSession(meta.sessionDir);
      if (before.currentCursor !== after.currentCursor) {
        throw new Error(`Kimi session changed while indexing: ${meta.sessionDir}`);
      }
      verifyKimiIdentityWitnesses(rootDir, meta.identityWitnesses);

      yield { kind: 'delete-session', sessionId: unit.sessionId };
      // Kimi persists a titled session before the first prompt; keep it retracted until user evidence exists.
      const hasLastPrompt = typeof state.lastPrompt === 'string' && state.lastPrompt.length > 0;
      const hasProjectedUserPrompt = projected.messages.some((message) => (
        message.agent_id === null && message.role === 'user' && !message.is_meta
      ));
      if (state.title === 'New Session' && !hasLastPrompt && !hasProjectedUserPrompt) return after.currentCursor;
      yield {
        kind: 'session',
        id: unit.sessionId,
        title: typeof state.title === 'string'
          ? state.title
          : typeof state.lastPrompt === 'string'
            ? state.lastPrompt
            : null,
        project: unit.project ?? null,
        started_at: normalizeTime(state.createdAt),
        ended_at: normalizeTime(state.updatedAt),
        git_branch: null,
        version: null,
        message_count: projected.mainMessageCount,
        countMode: 'total',
        jsonl_path: projected.mainWirePath,
        source: SOURCE,
      };
      // Only messages have an order of their own; a summary has none and no
      // record to hang on, so it is given where it stands among them.
      let nextSummary = 0;
      for (const [index, message] of projected.messages.entries()) {
        while (projected.summaryPositions[nextSummary] === index) yield projected.summaries[nextSummary++]!;
        yield message;
      }
      yield* projected.summaries.slice(nextSummary);
      yield* projected.toolCalls;
      yield* projected.toolResults;
      yield* projected.subagents;
      yield* projected.durations;
      return after.currentCursor;
    },
    raw(input: RawLookup): RawRecord | null {
      const mainPath = typeof input.session?.jsonl_path === 'string' ? input.session.jsonl_path : null;
      if (mainPath === null) return null;
      if (input.agentId === null) return rawFromWire(mainPath, input.messageUuid);
      const rawAgentId = input.agentId.split(':').at(-1);
      if (rawAgentId === undefined) return null;
      const sessionDir = sessionDirectoryFromWirePath(mainPath);
      return rawFromWire(join(sessionDir, 'agents', rawAgentId, 'wire.jsonl'), input.messageUuid);
    },
  };
}
