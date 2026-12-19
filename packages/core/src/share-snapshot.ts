// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash, randomUUID } from 'node:crypto';
import { TEXT_LIMIT } from './parsing.ts';
import type { SqliteDb } from './sqlite-types.ts';
import type {
  SessionDetailSessionRow,
  SessionMessageRow,
  SessionToolCallRow,
  SessionToolResultRow,
  SessionSubagentRow,
  SessionWorkflowRow,
  SessionSummaryRow,
} from './session-detail.ts';
import {
  applySessionRedaction,
  type PrivacyScanResult,
  type RedactionSummary,
  type SharePrivacyOptions,
  type ShareableRecordLike,
} from './share-privacy.ts';

export const SESSION_SNAPSHOT_FORMAT = 'obelisk.session_snapshot.v1';
export const SESSION_SNAPSHOT_EXTENSION = '.obelisk-session.jsonl';

export type SnapshotSurface = 'cli' | 'desktop';
export type SnapshotTextMode = 'db_indexed' | 'full_raw_resolved';

export interface SnapshotExporter {
  tool: 'obelisk';
  version: string;
  surface: SnapshotSurface;
}

export interface SnapshotProvenance {
  session_id: string;
  source: string;
  title: string | null;
  project: string | null;
  project_path: string | null;
  git_branch: string | null;
  started_at: string | null;
  ended_at: string | null;
}

export interface SnapshotBoundary {
  mode: 'visible_only';
  cutoff_at: string;
  text_mode: SnapshotTextMode;
  includes_subagents: false;
  includes_workflows: boolean;
  includes_summaries: boolean;
}

export interface SnapshotOmitted {
  hidden_messages: number;
  inactive_messages: number;
  subagent_transcripts: number;
  truncated_messages: number;
  external_attachments: number;
  memories: 'always_excluded';
}

export interface SnapshotHeader {
  kind: 'header';
  format: typeof SESSION_SNAPSHOT_FORMAT;
  snapshot_id: string;
  exported_at: string;
  exporter: SnapshotExporter;
  provenance: SnapshotProvenance;
  boundary: SnapshotBoundary;
  omitted: SnapshotOmitted;
  redaction: RedactionSummary;
}

export interface SnapshotFooter {
  kind: 'footer';
  record_counts: Record<string, number>;
  sha256: string;
}

export interface SessionSnapshot {
  header: SnapshotHeader;
  records: ShareableRecordLike[];
  footer: SnapshotFooter;
}

export interface SessionSnapshotInput {
  session: SessionDetailSessionRow & { project_path?: string | null };
  messages?: SessionMessageRow[];
  toolCalls?: SessionToolCallRow[];
  toolResults?: SessionToolResultRow[];
  subagents?: SessionSubagentRow[];
  workflows?: SessionWorkflowRow[];
  summaries?: SessionSummaryRow[];
  omittedCounts?: {
    hidden_messages?: number;
    inactive_messages?: number;
    subagent_transcripts?: number;
    truncated_messages?: number;
    external_attachments?: number;
  };
}

export interface BuildSessionSnapshotOptions extends SharePrivacyOptions {
  exporterVersion?: string;
  surface?: SnapshotSurface;
  snapshotId?: string;
  exportedAt?: string;
  resolveFullText?: (message: SessionMessageRow) => string | null;
}

export interface BuiltSessionSnapshot {
  snapshot: SessionSnapshot;
  jsonl: string;
  privacy: PrivacyScanResult;
}

export interface VerifiedSessionSnapshot {
  snapshot: SessionSnapshot;
  verified: true;
}

function canonicalVisibility(value: unknown): 'visible' | 'inactive' | 'hidden' {
  if (value === null || value === undefined || value === 'visible') return 'visible';
  if (value === 'inactive') return 'inactive';
  return 'hidden';
}

function isMainTimelineMessage(message: SessionMessageRow, sessionId: string): boolean {
  const agentId = typeof message.agent_id === 'string' && message.agent_id.length > 0
    ? message.agent_id
    : null;
  return agentId === null || agentId === sessionId;
}

function compareMessages(a: SessionMessageRow, b: SessionMessageRow): number {
  const tsA = typeof a.timestamp === 'string' ? a.timestamp : '';
  const tsB = typeof b.timestamp === 'string' ? b.timestamp : '';
  if (tsA < tsB) return -1;
  if (tsA > tsB) return 1;
  return a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0;
}

function safeJsonlLine(value: unknown): string {
  return JSON.stringify(value)
    .replace(/<\/script/gi, '\\u003c/script')
    .replace(/<!--/g, '\\u003c!--');
}

function computePayloadSha256(lines: readonly string[]): string {
  const payload = lines.length > 0 ? `${lines.join('\n')}\n` : '';
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function querySessionSnapshotInputFromDb(
  db: SqliteDb,
  sessionId: string,
): SessionSnapshotInput | null {
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as
    (SessionDetailSessionRow & { project_path?: string | null }) | undefined;
  if (!session) return null;

  const messages = db.prepare(`
    SELECT * FROM messages
    WHERE session_id = ? AND (agent_id IS NULL OR agent_id = session_id)
      AND COALESCE(visibility, 'visible') = 'visible'
    ORDER BY timestamp, uuid
  `).all(sessionId) as unknown as SessionMessageRow[];

  const hiddenRow = db.prepare(`
    SELECT COUNT(*) AS c FROM messages
    WHERE session_id = ? AND COALESCE(visibility, 'visible') = 'hidden'
  `).get(sessionId) as { c?: number } | undefined;

  const inactiveRow = db.prepare(`
    SELECT COUNT(*) AS c FROM messages
    WHERE session_id = ? AND (agent_id IS NULL OR agent_id = session_id)
      AND COALESCE(visibility, 'visible') = 'inactive'
  `).get(sessionId) as { c?: number } | undefined;

  const subagents = db.prepare('SELECT * FROM subagents WHERE session_id = ?').all(sessionId) as unknown as SessionSubagentRow[];

  const subagentMsgAgentsRow = db.prepare(`
    SELECT COUNT(DISTINCT agent_id) AS c FROM messages
    WHERE session_id = ? AND agent_id IS NOT NULL AND agent_id != session_id
  `).get(sessionId) as { c?: number } | undefined;

  const toolCalls = db.prepare(`
    SELECT tc.* FROM messages m
    CROSS JOIN tool_calls tc ON tc.message_uuid = m.uuid
    WHERE m.session_id = ? AND (m.agent_id IS NULL OR m.agent_id = m.session_id)
      AND COALESCE(m.visibility, 'visible') = 'visible'
      AND tc.session_id = ?
    ORDER BY tc.rowid
  `).all(sessionId, sessionId) as unknown as SessionToolCallRow[];

  const toolResults = db.prepare(`
    SELECT tr.* FROM messages m
    CROSS JOIN tool_results tr ON tr.message_uuid = m.uuid
    WHERE m.session_id = ? AND (m.agent_id IS NULL OR m.agent_id = m.session_id)
      AND COALESCE(m.visibility, 'visible') = 'visible'
      AND tr.session_id = ?
    ORDER BY tr.rowid
  `).all(sessionId, sessionId) as unknown as SessionToolResultRow[];

  const workflows = db.prepare('SELECT * FROM workflows WHERE session_id = ? ORDER BY timestamp, run_id').all(sessionId) as unknown as SessionWorkflowRow[];
  for (const workflow of workflows) {
    workflow.agents = db.prepare('SELECT * FROM workflow_agents WHERE run_id = ? ORDER BY agent_id').all(workflow.run_id) as unknown as SessionWorkflowRow['agents'];
  }

  const summaries = db.prepare(`
    SELECT * FROM summaries
    WHERE session_id = ? AND COALESCE(visibility, 'visible') = 'visible'
    ORDER BY timestamp, id
  `).all(sessionId) as unknown as SessionSummaryRow[];

  const subagentTranscriptCount = Math.max(
    subagents.length,
    Number(subagentMsgAgentsRow?.c ?? 0),
  );

  return {
    session,
    messages,
    toolCalls,
    toolResults,
    subagents,
    workflows,
    summaries,
    omittedCounts: {
      hidden_messages: Number(hiddenRow?.c ?? 0),
      inactive_messages: Number(inactiveRow?.c ?? 0),
      subagent_transcripts: subagentTranscriptCount,
    },
  };
}

export function buildSessionSnapshot(
  input: SessionSnapshotInput,
  options: BuildSessionSnapshotOptions = {},
): BuiltSessionSnapshot {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const snapshotId = options.snapshotId ?? randomUUID();
  const exporterVersion = options.exporterVersion ?? '0.3.0';
  const surface: SnapshotSurface = options.surface ?? 'cli';
  const session = input.session;
  const sessionId = session.id;

  const allMessages = input.messages ?? [];
  let hiddenMessages = input.omittedCounts?.hidden_messages ?? 0;
  let inactiveMessages = input.omittedCounts?.inactive_messages ?? 0;
  const subagentIdsFromMessages = new Set<string>();

  const visibleMainMessages: SessionMessageRow[] = [];
  for (const msg of allMessages) {
    const vis = canonicalVisibility(msg.visibility);
    if (!isMainTimelineMessage(msg, sessionId)) {
      if (typeof msg.agent_id === 'string' && msg.agent_id.length > 0) {
        subagentIdsFromMessages.add(msg.agent_id);
      }
      continue;
    }
    if (vis === 'hidden') {
      if (input.omittedCounts?.hidden_messages === undefined) hiddenMessages += 1;
      continue;
    }
    if (vis === 'inactive') {
      if (input.omittedCounts?.inactive_messages === undefined) inactiveMessages += 1;
      continue;
    }
    visibleMainMessages.push(msg);
  }
  visibleMainMessages.sort(compareMessages);

  let truncatedMessages = input.omittedCounts?.truncated_messages ?? 0;
  let resolvedAnyFullText = false;

  const resolvedMessages: SessionMessageRow[] = visibleMainMessages.map((msg): SessionMessageRow => {
    let text = typeof msg.text === 'string' ? msg.text : null;
    if (text !== null && text.length >= TEXT_LIMIT) {
      const fullText = options.resolveFullText ? options.resolveFullText(msg) : null;
      if (typeof fullText === 'string' && fullText.length > text.length) {
        text = fullText;
        resolvedAnyFullText = true;
      } else if (input.omittedCounts?.truncated_messages === undefined) {
        truncatedMessages += 1;
      }
    }
    return { ...msg, text };
  });

  const visibleUuids = new Set(resolvedMessages.map((m) => m.uuid));

  const visibleToolCalls = (input.toolCalls ?? []).filter((tc) => visibleUuids.has(tc.message_uuid));
  const visibleToolResults = (input.toolResults ?? []).filter(
    (tr) => typeof tr.message_uuid === 'string' && visibleUuids.has(tr.message_uuid),
  );
  const subagents = input.subagents ?? [];
  const workflows = input.workflows ?? [];
  const visibleSummaries = (input.summaries ?? []).filter((s) => canonicalVisibility(s.visibility) === 'visible');

  const subagentTranscripts = input.omittedCounts?.subagent_transcripts
    ?? Math.max(subagents.length, subagentIdsFromMessages.size);

  const rawRecords: ShareableRecordLike[] = [];

  rawRecords.push({
    kind: 'session',
    id: session.id,
    title: session.title ?? null,
    project: session.project ?? null,
    project_path: session.project_path ?? null,
    started_at: session.started_at ?? null,
    ended_at: session.ended_at ?? null,
    git_branch: session.git_branch ?? null,
    version: session.version ?? null,
    message_count: resolvedMessages.length,
    jsonl_path: null,
    source: session.source ?? 'claude',
  });

  for (const msg of resolvedMessages) {
    rawRecords.push({
      kind: 'message',
      uuid: msg.uuid,
      session_id: msg.session_id ?? sessionId,
      type: msg.type ?? null,
      parent_uuid: msg.parent_uuid ?? null,
      timestamp: msg.timestamp ?? null,
      role: msg.role ?? null,
      text: msg.text ?? null,
      content_type: msg.content_type ?? null,
      is_meta: msg.is_meta ? 1 : 0,
      visibility: 'visible',
      model: typeof msg.model === 'string' ? msg.model : null,
      is_sidechain: msg.is_sidechain ? 1 : 0,
      agent_id: typeof msg.agent_id === 'string' ? msg.agent_id : null,
      input_tokens: typeof msg.input_tokens === 'number' ? msg.input_tokens : null,
      output_tokens: typeof msg.output_tokens === 'number' ? msg.output_tokens : null,
      cwd: typeof msg.cwd === 'string' ? msg.cwd : null,
      skill: typeof msg.skill === 'string' ? msg.skill : null,
      turn_duration_ms: typeof msg.turn_duration_ms === 'number' ? msg.turn_duration_ms : null,
      source: typeof msg.source === 'string' ? msg.source : (session.source ?? 'claude'),
    });
  }

  for (const tc of visibleToolCalls) {
    rawRecords.push({
      kind: 'tool_call',
      id: tc.id,
      message_uuid: tc.message_uuid,
      session_id: tc.session_id ?? sessionId,
      name: tc.name,
      presentation: tc.presentation === 'skill' ? 'skill' : 'default',
      input_json: tc.input_json ?? null,
      file_path: typeof tc.file_path === 'string' ? tc.file_path : null,
    });
  }

  for (const tr of visibleToolResults) {
    rawRecords.push({
      kind: 'tool_result',
      tool_use_id: tr.tool_use_id,
      message_uuid: tr.message_uuid ?? null,
      session_id: tr.session_id ?? sessionId,
      content: tr.content ?? '',
      file_path: typeof tr.file_path === 'string' ? tr.file_path : null,
      is_error: tr.is_error ? 1 : 0,
    });
  }

  for (const sa of subagents) {
    rawRecords.push({
      kind: 'subagent',
      agent_id: sa.agent_id,
      session_id: sa.session_id ?? sessionId,
      parent_tool_use_id: sa.parent_tool_use_id ?? null,
      agent_type: sa.agent_type ?? null,
      description: sa.description ?? null,
      duration_ms: typeof sa.duration_ms === 'number' ? sa.duration_ms : null,
      total_tokens: typeof sa.total_tokens === 'number' ? sa.total_tokens : null,
    });
  }

  for (const wf of workflows) {
    rawRecords.push({
      kind: 'workflow',
      run_id: wf.run_id,
      session_id: wf.session_id ?? sessionId,
      parent_tool_use_id: wf.parent_tool_use_id ?? null,
      task_id: typeof wf.task_id === 'string' ? wf.task_id : null,
      script: typeof wf.script === 'string' ? wf.script : null,
      result_json: typeof wf.result_json === 'string' ? wf.result_json : null,
      timestamp: typeof wf.timestamp === 'string' ? wf.timestamp : null,
      agent_count: typeof wf.agent_count === 'number' ? wf.agent_count : 0,
      duration_ms: typeof wf.duration_ms === 'number' ? wf.duration_ms : null,
      total_tokens: typeof wf.total_tokens === 'number' ? wf.total_tokens : null,
      status: wf.status ?? null,
      workflow_name: wf.workflow_name ?? null,
    });
    for (const wa of wf.agents ?? []) {
      rawRecords.push({
        kind: 'workflow_agent',
        agent_id: wa.agent_id,
        run_id: wa.run_id ?? wf.run_id,
        session_id: wa.session_id ?? wf.session_id ?? sessionId,
        agent_type: typeof wa.agent_type === 'string' ? wa.agent_type : null,
        description: typeof wa.description === 'string' ? wa.description : null,
        phase: wa.phase ?? null,
        label: wa.label ?? null,
        model: typeof wa.model === 'string' ? wa.model : null,
        state: wa.state ?? null,
        duration_ms: typeof wa.duration_ms === 'number' ? wa.duration_ms : null,
        tokens: typeof wa.tokens === 'number' ? wa.tokens : null,
        tool_calls: typeof wa.tool_calls === 'number' ? wa.tool_calls : null,
      });
    }
  }

  for (const sum of visibleSummaries) {
    rawRecords.push({
      kind: 'summary',
      id: String(sum.id),
      session_id: sum.session_id ?? sessionId,
      timestamp: typeof sum.timestamp === 'string' ? sum.timestamp : null,
      source: typeof sum.source === 'string' ? sum.source : (session.source ?? 'claude'),
      content: typeof sum.content === 'string' ? sum.content : '',
      visibility: 'visible',
      input_tokens: typeof sum.input_tokens === 'number' ? sum.input_tokens : null,
      output_tokens: typeof sum.output_tokens === 'number' ? sum.output_tokens : null,
    });
  }

  const { records, scan, redaction } = applySessionRedaction(rawRecords, {
    redact: options.redact,
    homeDir: options.homeDir,
  });

  const redactedSession = records[0] as Record<string, unknown>;
  const recordCounts: Record<string, number> = {};
  for (const rec of records) {
    recordCounts[rec.kind] = (recordCounts[rec.kind] ?? 0) + 1;
  }

  const header: SnapshotHeader = {
    kind: 'header',
    format: SESSION_SNAPSHOT_FORMAT,
    snapshot_id: snapshotId,
    exported_at: exportedAt,
    exporter: {
      tool: 'obelisk',
      version: exporterVersion,
      surface,
    },
    provenance: {
      session_id: sessionId,
      source: typeof redactedSession.source === 'string' ? redactedSession.source : 'claude',
      title: typeof redactedSession.title === 'string' ? redactedSession.title : null,
      project: typeof redactedSession.project === 'string' ? redactedSession.project : null,
      project_path: typeof redactedSession.project_path === 'string' ? redactedSession.project_path : null,
      git_branch: typeof redactedSession.git_branch === 'string' ? redactedSession.git_branch : null,
      started_at: typeof redactedSession.started_at === 'string' ? redactedSession.started_at : null,
      ended_at: typeof redactedSession.ended_at === 'string' ? redactedSession.ended_at : null,
    },
    boundary: {
      mode: 'visible_only',
      cutoff_at: exportedAt,
      text_mode: resolvedAnyFullText ? 'full_raw_resolved' : 'db_indexed',
      includes_subagents: false,
      includes_workflows: workflows.length > 0,
      includes_summaries: visibleSummaries.length > 0,
    },
    omitted: {
      hidden_messages: hiddenMessages,
      inactive_messages: inactiveMessages,
      subagent_transcripts: subagentTranscripts,
      truncated_messages: truncatedMessages,
      external_attachments: input.omittedCounts?.external_attachments ?? 0,
      memories: 'always_excluded',
    },
    redaction,
  };

  const preFooterLines = [
    safeJsonlLine(header),
    ...records.map((rec) => safeJsonlLine(rec)),
  ];
  const footer: SnapshotFooter = {
    kind: 'footer',
    record_counts: recordCounts,
    sha256: computePayloadSha256(preFooterLines),
  };

  const snapshot: SessionSnapshot = { header, records, footer };
  const jsonl = `${[...preFooterLines, safeJsonlLine(footer)].join('\n')}\n`;

  return {
    snapshot,
    jsonl,
    privacy: scan,
  };
}

export function serializeSessionSnapshotJsonl(snapshot: SessionSnapshot): string {
  const preFooterLines = [
    safeJsonlLine(snapshot.header),
    ...snapshot.records.map((rec) => safeJsonlLine(rec)),
  ];
  const footer: SnapshotFooter = {
    kind: 'footer',
    record_counts: snapshot.footer.record_counts,
    sha256: computePayloadSha256(preFooterLines),
  };
  return `${[...preFooterLines, safeJsonlLine(footer)].join('\n')}\n`;
}

export function parseAndVerifySessionSnapshotJsonl(jsonlText: string): VerifiedSessionSnapshot {
  const rawLines = jsonlText.split(/\r?\n/).filter((line) => line.length > 0);
  if (rawLines.length < 3) {
    throw new Error(`Invalid session snapshot: expected at least 3 JSONL lines, got ${rawLines.length}`);
  }

  let parsed: unknown[];
  try {
    parsed = rawLines.map((line) => JSON.parse(line));
  } catch (error) {
    throw new Error(`Invalid session snapshot JSONL: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  const header = parsed[0] as SnapshotHeader;
  if (!header || typeof header !== 'object' || header.kind !== 'header') {
    throw new Error('Invalid session snapshot: line 1 must be a header record');
  }
  if (header.format !== SESSION_SNAPSHOT_FORMAT) {
    throw new Error(`Unsupported session snapshot format: ${String((header as { format?: unknown }).format)}`);
  }

  const footer = parsed[parsed.length - 1] as SnapshotFooter;
  if (!footer || typeof footer !== 'object' || footer.kind !== 'footer') {
    throw new Error('Invalid session snapshot: last line must be a footer record');
  }

  const records = parsed.slice(1, -1) as ShareableRecordLike[];
  const actualCounts: Record<string, number> = {};
  for (const rec of records) {
    if (!rec || typeof rec !== 'object' || typeof rec.kind !== 'string') {
      throw new Error('Invalid session snapshot: data record missing kind');
    }
    actualCounts[rec.kind] = (actualCounts[rec.kind] ?? 0) + 1;
  }

  const expectedCounts = footer.record_counts ?? {};
  const allKinds = new Set([...Object.keys(actualCounts), ...Object.keys(expectedCounts)]);
  for (const kind of allKinds) {
    if ((actualCounts[kind] ?? 0) !== (expectedCounts[kind] ?? 0)) {
      throw new Error(`Session snapshot record count mismatch for ${kind}: expected ${expectedCounts[kind] ?? 0}, got ${actualCounts[kind] ?? 0}`);
    }
  }

  const preFooterLines = rawLines.slice(0, -1);
  const actualSha256 = computePayloadSha256(preFooterLines);
  if (footer.sha256 !== actualSha256) {
    throw new Error(`Session snapshot checksum mismatch: expected ${footer.sha256}, got ${actualSha256}`);
  }

  return {
    snapshot: { header, records, footer },
    verified: true,
  };
}
