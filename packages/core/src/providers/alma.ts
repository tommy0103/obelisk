// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Alma personal agent provider.
//
// Source: `<userData>/chat_threads.db`, SQLite in WAL mode, where <userData> is
// `$ALMA_DATA_DIR`, else `~/Library/Application Support/alma` on macOS,
// `%APPDATA%\alma` on Windows, and `$XDG_CONFIG_HOME/alma` (`~/.config/alma`)
// on Linux (matching Alma's desktop-native `asdaemon.DataDir()`). Opened
// read-only, one read transaction per operation.
//
// A session is a `chat_threads` row plus its `chat_messages` rows and optional
// `workspaces` row (for cwd and worktree git branch). Threads present in
// `thread_trash` or marked `metadata.isCron === true` are excluded. Each
// `chat_messages.message` stores a Vercel AI SDK `UIMessage` JSON payload
// (`role`, `parts[]`).
//
// Multi-version slots (retries/edits) are tracked via `chat_threads.metadata.activePath`:
// top-level messages on `activePath` are `visible`; top-level messages off
// `activePath` stay as `inactive` evidence. Duplicate personal replies
// (`metadata.personalDuplicateOf`) are marked `hidden`. Compaction indicators
// (`metadata.isCompactionIndicator`) emit `summary` records rather than duplicate
// message records. Subagent messages carry `parent_tool_call_id` linking back to
// the spawning tool call.
//
// Each unit replaces one whole thread. The cursor fingerprints the thread row,
// its workspace metadata, and per-thread message aggregates (count, byte sizes,
// max updated_at/timestamp), plus a content digest of the thread's message rows
// so watcher-hinted equal-length rewrites are always caught.

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, sep, win32 } from 'node:path';

import {
  normalizeObservedCwd,
  normalizeTranscriptTimestamp,
  projectSlugFromPath,
  trunc,
  truncJson,
  usageFieldsOf,
} from '../parsing.ts';
import type { SqliteDb, SqliteRow } from '../sqlite-types.ts';
import type {
  Cursor,
  DiscoverContext,
  HarnessKind,
  IndexUnit,
  MessageRecord,
  MessageVisibility,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  TranscriptRecord,
  WatchTarget,
} from './types.ts';

const name = 'alma';
const ALMA_CANONICAL_TRANSCRIPT_MARKER = '__alma_canonical_transcript_v1__';
const CURSOR_TAG = 'alma-v1';
const TOMBSTONE_CURSOR = `0:0:${CURSOR_TAG}:tombstone`;
const STORE_FILE = 'chat_threads.db';
const UNIT_SEPARATOR = '#alma:';
const BUSY_TIMEOUT_MS = 500;
const FILE_TOOLS = new Set([
  'Read', 'Edit', 'Write', 'NotebookEdit',
  'read', 'edit', 'write', 'read_file', 'write_file', 'edit_file',
]);
const SKILL_TOOLS = new Set(['Skill', 'skill']);

const REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  chat_threads: ['id', 'title', 'model', 'workspace_id', 'metadata', 'created_at', 'updated_at'],
  chat_messages: ['id', 'thread_id', 'parent_id', 'slot_id', 'depth', 'message', 'timestamp', 'metadata', 'created_at', 'updated_at'],
};

export type AlmaDatabaseOpener = (path: string) => SqliteDb;
type Json = Record<string, any>;

const require = createRequire(import.meta.url);

function defaultOpenDatabase(path: string): SqliteDb {
  // Keep the Node-only binding out of the Electron bundle (see zcode.ts, devin.ts).
  const specifier = ['node', 'sqlite'].join(':');
  const { DatabaseSync } = require(specifier) as {
    DatabaseSync: new (path: string, options: { readOnly: boolean; timeout: number }) => SqliteDb;
  };
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

/** @internal Exported for tests. */
export function defaultAlmaRoot({
  homeDir = homedir(),
  platform = process.platform,
  env = process.env,
}: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const override = env.ALMA_DATA_DIR?.trim();
  if (override) return override;
  if (platform === 'darwin') return join(homeDir, 'Library', 'Application Support', 'alma');
  if (platform === 'win32') return win32.join(env.APPDATA || win32.join(homeDir, 'AppData', 'Roaming'), 'alma');
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return join(xdg ? xdg : join(homeDir, '.config'), 'alma');
}

/** @internal Exported for tests. */
export function almaSessionId(dbPath: string, rawThreadId: string): string {
  const dbi = createHash('sha256').update(dbPath).digest('hex').slice(0, 12);
  return `alma:${dbi}:${rawThreadId}`;
}

/** @internal Exported for tests. */
export function almaAgentId(sessionId: string, rawToolCallId: string): string {
  return `${sessionId}:agent:${rawToolCallId}`;
}

function unitKey(dbPath: string, rawThreadId: string): string {
  return `${dbPath}${UNIT_SEPARATOR}${rawThreadId}`;
}

function splitUnitKey(key: string): { dbPath: string; rawThreadId: string } | null {
  const at = key.lastIndexOf(UNIT_SEPARATOR);
  if (at <= 0) return null;
  return { dbPath: key.slice(0, at), rawThreadId: key.slice(at + UNIT_SEPARATOR.length) };
}

function parseJson(text: unknown): Json | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

function epochMs(timestamp: string | null): number {
  if (timestamp === null) return 0;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---- store reads ----------------------------------------------------------

interface ThreadRow {
  id: string;
  title: string | null;
  model: string | null;
  workspace_id: string | null;
  metadata: string | null;
  created_at: string | null;
  updated_at: string | null;
}

interface WorkspaceRow {
  id: string;
  path: string | null;
  worktree_branch: string | null;
}

interface MessageAggregate {
  n: number;
  bytes: number | null;
  meta_bytes: number | null;
  last_updated: string | null;
  last_ts: string | null;
}

interface MessageRow {
  id: string;
  parent_id: string | null;
  slot_id: string | null;
  depth: number | null;
  parent_tool_call_id: string | null;
  message: string;
  timestamp: string | null;
  metadata: string | null;
  created_at: string | null;
  updated_at: string | null;
}

interface StoreCapabilities {
  hasParentToolCallId: boolean;
  hasWorkspaces: boolean;
  hasWorkspaceBranch: boolean;
  hasThreadTrash: boolean;
}

const THREAD_COLUMNS = 'id, title, model, workspace_id, metadata, created_at, updated_at';
const AGGREGATE_COLUMNS = 'COUNT(*) AS n, SUM(octet_length(message)) AS bytes, '
  + 'SUM(octet_length(metadata)) AS meta_bytes, MAX(updated_at) AS last_updated, MAX(timestamp) AS last_ts';

function tableColumns(db: SqliteDb, table: string): Set<string> {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)));
}

function shapeError(db: SqliteDb): { error: string | null; caps: StoreCapabilities } {
  const caps: StoreCapabilities = {
    hasParentToolCallId: false,
    hasWorkspaces: false,
    hasWorkspaceBranch: false,
    hasThreadTrash: false,
  };
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = tableColumns(db, table);
    if (present.size === 0) return { error: `Alma store has no ${table} table`, caps };
    const missing = columns.filter(column => !present.has(column));
    if (missing.length > 0) return { error: `Alma store ${table} lacks ${missing.join(', ')}`, caps };
    if (table === 'chat_messages') caps.hasParentToolCallId = present.has('parent_tool_call_id');
  }
  const wsCols = tableColumns(db, 'workspaces');
  caps.hasWorkspaces = wsCols.has('id') && wsCols.has('path');
  caps.hasWorkspaceBranch = caps.hasWorkspaces && wsCols.has('worktree_branch');
  const trashCols = tableColumns(db, 'thread_trash');
  caps.hasThreadTrash = trashCols.has('thread_id');
  return { error: null, caps };
}

function readWorkspaces(db: SqliteDb, caps: StoreCapabilities): Map<string, WorkspaceRow> {
  const byId = new Map<string, WorkspaceRow>();
  if (!caps.hasWorkspaces) return byId;
  const cols = caps.hasWorkspaceBranch ? 'id, path, worktree_branch' : 'id, path, NULL AS worktree_branch';
  for (const row of db.prepare(`SELECT ${cols} FROM workspaces`).all()) {
    byId.set(String(row.id), {
      id: String(row.id),
      path: str(row.path),
      worktree_branch: str(row.worktree_branch),
    });
  }
  return byId;
}

function readWorkspace(db: SqliteDb, caps: StoreCapabilities, workspaceId: string | null): WorkspaceRow | null {
  if (!caps.hasWorkspaces || workspaceId === null) return null;
  const cols = caps.hasWorkspaceBranch ? 'id, path, worktree_branch' : 'id, path, NULL AS worktree_branch';
  const row = db.prepare(`SELECT ${cols} FROM workspaces WHERE id = ?`).get(workspaceId) as SqliteRow | undefined;
  if (row === undefined) return null;
  return {
    id: String(row.id),
    path: str(row.path),
    worktree_branch: str(row.worktree_branch),
  };
}

function isCronThread(thread: ThreadRow): boolean {
  return parseJson(thread.metadata)?.isCron === true;
}

function readTrashedThreadIds(db: SqliteDb, caps: StoreCapabilities): Set<string> {
  const trashed = new Set<string>();
  if (!caps.hasThreadTrash) return trashed;
  for (const row of db.prepare('SELECT thread_id FROM thread_trash').all()) {
    if (typeof row.thread_id === 'string' && row.thread_id.length > 0) trashed.add(row.thread_id);
  }
  return trashed;
}

function fingerprint(
  thread: ThreadRow,
  workspace: WorkspaceRow | null,
  aggregate: MessageAggregate | undefined,
): string {
  return createHash('sha256').update(JSON.stringify([
    thread.id,
    thread.title,
    thread.model,
    thread.workspace_id,
    workspace?.path ?? null,
    workspace?.worktree_branch ?? null,
    thread.metadata,
    thread.created_at,
    thread.updated_at,
    aggregate === undefined
      ? null
      : [aggregate.n, aggregate.bytes, aggregate.meta_bytes, aggregate.last_updated, aggregate.last_ts],
  ])).digest('hex').slice(0, 24);
}

function contentDigest(db: SqliteDb, rawThreadId: string, caps: StoreCapabilities): string {
  const ptcCol = caps.hasParentToolCallId ? 'parent_tool_call_id' : 'NULL AS parent_tool_call_id';
  const statement = db.prepare(
    `SELECT id, parent_id, slot_id, depth, ${ptcCol}, timestamp, created_at, updated_at, `
    + 'CAST(message AS BLOB) AS msg, CAST(metadata AS BLOB) AS meta '
    + 'FROM chat_messages WHERE thread_id = ? ORDER BY timestamp, created_at, id',
  );
  const hash = createHash('sha256');
  for (const row of statement.iterate?.(rawThreadId) ?? statement.all(rawThreadId)) {
    const msg = row.msg as Uint8Array;
    const meta = row.meta as Uint8Array | null;
    hash.update(JSON.stringify([
      row.id, row.parent_id, row.slot_id, row.depth, row.parent_tool_call_id,
      row.timestamp, row.created_at, row.updated_at,
      msg.length, meta?.length ?? null,
    ]));
    hash.update(msg);
    if (meta !== null) hash.update(meta);
  }
  return hash.digest('hex').slice(0, 24);
}

function encodeCursor(
  thread: ThreadRow,
  aggregate: MessageAggregate | undefined,
  print: string,
  digest: string,
): string {
  const latest = Math.max(
    epochMs(thread.updated_at),
    epochMs(aggregate?.last_updated ?? null),
    epochMs(aggregate?.last_ts ?? null),
  );
  return `${latest}:${aggregate?.n ?? 0}:${CURSOR_TAG}:${print}:${digest}`;
}

function decodeCursor(cursor: Cursor): { print: string; digest: string } | null {
  const parts = cursor?.split(':');
  return parts?.length === 5 && parts[2] === CURSOR_TAG ? { print: parts[3]!, digest: parts[4]! } : null;
}

function openStore(dbPath: string, opener: AlmaDatabaseOpener): SqliteDb | null {
  try {
    return opener(dbPath);
  } catch {
    return null;
  }
}

// ---- discovery ------------------------------------------------------------

interface AlmaUnitMeta {
  dbPath: string;
  rawThreadId: string;
  tombstone?: boolean;
}

function storeState(dbPath: string): 'present' | 'missing' | 'inaccessible' {
  try {
    statSync(dbPath);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'inaccessible';
  }
}

function discoverAt(dbPath: string, ctx: DiscoverContext, opener: AlmaDatabaseOpener): IndexUnit[] {
  const hinted = ctx.changedPaths !== undefined;
  if (hinted) {
    const store = normalize(dbPath);
    const touched = ctx.changedPaths!.some((changed) => {
      const target = isAbsolute(changed) ? normalize(changed) : store;
      return target === store || target === `${store}-wal` || store.startsWith(target + sep);
    });
    if (!touched) return [];
  }
  const indexed = (ctx.indexedSessions?.() ?? []).filter(session => session.jsonlPath.startsWith(`${dbPath}${UNIT_SEPARATOR}`));
  const state = storeState(dbPath);
  if (state !== 'present') {
    // Absence or denied access is not proof of deletion: never tombstone from it.
    if (state === 'inaccessible' || indexed.length > 0) {
      ctx.reportIncompleteInventory?.({
        path: dbPath,
        error: state === 'missing' ? 'Alma store is unavailable' : 'Alma store is not accessible',
      });
    }
    return [];
  }
  const db = openStore(dbPath, opener);
  if (db === null) {
    ctx.reportIncompleteInventory?.({ path: dbPath, error: 'Alma store is busy or unreadable' });
    return [];
  }
  try {
    const { error: shape, caps } = shapeError(db);
    if (shape !== null) {
      ctx.reportIncompleteInventory?.({ path: dbPath, error: shape });
      return [];
    }
    db.exec('BEGIN');
    let threads: ThreadRow[];
    let workspaces: Map<string, WorkspaceRow>;
    let aggregates: Map<string, MessageAggregate>;
    let trashed: Set<string>;
    try {
      threads = db.prepare(`SELECT ${THREAD_COLUMNS} FROM chat_threads ORDER BY id`).all() as ThreadRow[];
      workspaces = readWorkspaces(db, caps);
      aggregates = new Map(
        db.prepare(`SELECT thread_id, ${AGGREGATE_COLUMNS} FROM chat_messages GROUP BY thread_id`).all()
          .map(row => [String(row.thread_id), row as MessageAggregate]),
      );
      trashed = readTrashedThreadIds(db, caps);
    } finally {
      db.exec('COMMIT');
    }

    const units: IndexUnit[] = [];
    const makeUnit = (thread: ThreadRow, workspace: WorkspaceRow | null, sessionId: string, key: string): IndexUnit => ({
      key,
      sessionId,
      project: projectSlugFromPath(normalizeObservedCwd(workspace?.path)) ?? undefined,
      retractSessionIds: [sessionId],
      meta: { dbPath, rawThreadId: thread.id } satisfies AlmaUnitMeta,
    });
    const live = new Set<string>();
    const unchanged: {
      thread: ThreadRow;
      workspace: WorkspaceRow | null;
      sessionId: string;
      key: string;
      digest: string;
    }[] = [];
    for (const thread of threads) {
      if (trashed.has(thread.id) || isCronThread(thread)) continue;
      const sessionId = almaSessionId(dbPath, thread.id);
      const key = unitKey(dbPath, thread.id);
      const workspace = thread.workspace_id !== null ? workspaces.get(thread.workspace_id) ?? null : null;
      live.add(sessionId);
      const prior = decodeCursor(ctx.lastCursor(key));
      if (prior?.print === fingerprint(thread, workspace, aggregates.get(thread.id))) {
        unchanged.push({ thread, workspace, sessionId, key, digest: prior.digest });
      } else {
        units.push(makeUnit(thread, workspace, sessionId, key));
      }
    }
    for (const session of indexed) {
      if (live.has(session.sessionId)) continue;
      units.push({
        key: session.jsonlPath,
        sessionId: session.sessionId,
        retractSessionIds: [session.sessionId],
        meta: { dbPath, rawThreadId: '', tombstone: true } satisfies AlmaUnitMeta,
      });
    }
    if (hinted && unchanged.length > 0) {
      db.exec('BEGIN');
      try {
        for (const { thread, workspace, sessionId, key, digest } of unchanged) {
          if (contentDigest(db, thread.id, caps) !== digest) {
            units.push(makeUnit(thread, workspace, sessionId, key));
          }
        }
      } finally {
        db.exec('COMMIT');
      }
    }
    return units;
  } catch (error) {
    ctx.reportIncompleteInventory?.({ path: dbPath, error: errorText(error) });
    return [];
  } finally {
    db.close();
  }
}

// ---- projection -----------------------------------------------------------

interface ThreadSnapshot {
  thread: ThreadRow;
  workspace: WorkspaceRow | null;
  messages: MessageRow[];
  cursor: string;
}

function readThread(db: SqliteDb, rawThreadId: string, caps: StoreCapabilities): ThreadSnapshot | null {
  db.exec('BEGIN');
  try {
    if (caps.hasThreadTrash) {
      const trashed = db.prepare('SELECT 1 FROM thread_trash WHERE thread_id = ?').get(rawThreadId);
      if (trashed !== undefined) return null;
    }
    const thread = db.prepare(`SELECT ${THREAD_COLUMNS} FROM chat_threads WHERE id = ?`).get(rawThreadId) as ThreadRow | undefined;
    if (thread === undefined || isCronThread(thread)) return null;
    const workspace = readWorkspace(db, caps, thread.workspace_id);
    const aggregate = db.prepare(`SELECT ${AGGREGATE_COLUMNS} FROM chat_messages WHERE thread_id = ?`).get(rawThreadId) as MessageAggregate;
    const ptcCol = caps.hasParentToolCallId ? 'parent_tool_call_id' : 'NULL AS parent_tool_call_id';
    const messages = db.prepare(
      `SELECT id, parent_id, slot_id, depth, ${ptcCol}, message, timestamp, metadata, created_at, updated_at `
      + 'FROM chat_messages WHERE thread_id = ? ORDER BY timestamp, created_at, id',
    ).all(rawThreadId) as MessageRow[];
    const present = aggregate.n > 0 ? aggregate : undefined;
    const cursor = encodeCursor(
      thread,
      present,
      fingerprint(thread, workspace, present),
      contentDigest(db, rawThreadId, caps),
    );
    return { thread, workspace, messages, cursor };
  } finally {
    db.exec('COMMIT');
  }
}

interface ExtractedToolPart {
  toolCallId: string;
  name: string;
  input: unknown;
  hasOutput: boolean;
  output: string;
  isError: boolean;
  filePath: string | null;
}

interface ExtractedParts {
  text: string | null;
  thinking: string | null;
  tools: ExtractedToolPart[];
}

function toolFilePath(toolName: string, input: unknown): string | null {
  if (!FILE_TOOLS.has(toolName) || input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const obj = input as Json;
  return str(obj.file_path) ?? str(obj.path) ?? str(obj.filePath);
}

function formatToolOutput(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractParts(message: Json): ExtractedParts {
  const parts = Array.isArray(message.parts) ? message.parts as unknown[] : [];
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const tools: ExtractedToolPart[] = [];

  for (const rawPart of parts) {
    if (rawPart === null || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue;
    const part = rawPart as Json;
    const partType = str(part.type);
    if (partType === null) continue;

    if (partType === 'text') {
      if (typeof part.text === 'string' && part.text.length > 0) textParts.push(part.text);
      continue;
    }
    if (partType === 'reasoning') {
      const reasoning = typeof part.text === 'string'
        ? part.text
        : typeof part.reasoning === 'string'
          ? part.reasoning
          : '';
      if (reasoning.length > 0) thinkingParts.push(reasoning);
      continue;
    }
    if (partType === 'tool-invocation' && part.toolInvocation !== null && typeof part.toolInvocation === 'object') {
      const inv = part.toolInvocation as Json;
      const toolCallId = str(inv.toolCallId);
      const toolName = str(inv.toolName);
      if (toolCallId !== null && toolName !== null) {
        const input = inv.args ?? {};
        const state = str(inv.state);
        const hasOutput = state === 'result' || inv.result !== undefined;
        tools.push({
          toolCallId,
          name: toolName,
          input,
          hasOutput,
          output: hasOutput ? formatToolOutput(inv.result) : '',
          isError: false,
          filePath: toolFilePath(toolName, input),
        });
      }
      continue;
    }
    if (partType === 'dynamic-tool' || partType.startsWith('tool-')) {
      const toolName = partType === 'dynamic-tool' ? str(part.toolName) : partType.slice('tool-'.length);
      const toolCallId = str(part.toolCallId);
      if (toolName !== null && toolName.length > 0 && toolCallId !== null) {
        const input = part.input !== undefined ? part.input : (part.rawInput !== undefined ? part.rawInput : {});
        const state = str(part.state);
        const isError = state === 'output-error' || (part.errorText !== undefined && part.errorText !== null && part.output === undefined);
        const hasOutput = state === 'output-available' || state === 'output-error'
          || part.output !== undefined || (part.errorText !== undefined && part.errorText !== null);
        tools.push({
          toolCallId,
          name: toolName,
          input,
          hasOutput,
          output: hasOutput ? formatToolOutput(isError ? (part.errorText ?? part.output) : part.output) : '',
          isError,
          filePath: toolFilePath(toolName, input),
        });
      }
      continue;
    }
  }

  // Fallback for legacy AI SDK messages that stored string `content` without `parts`.
  if (textParts.length === 0 && typeof message.content === 'string' && message.content.length > 0) {
    textParts.push(message.content);
  }

  return {
    text: textParts.length > 0 ? textParts.join('\n') : null,
    thinking: thinkingParts.length > 0 ? thinkingParts.join('\n') : null,
    tools,
  };
}

function classifyRole(
  rawRole: string | null,
  msgMeta: Json,
): { role: string; type: string; is_meta: 0 | 1; harness_kind: HarnessKind | null } {
  if (rawRole === 'user') {
    const source = str(msgMeta.source);
    if (msgMeta.isRecoveryInjected === true || source === 'recovery') {
      return { role: 'user', type: 'user', is_meta: 1, harness_kind: 'notification' };
    }
    if (source === 'background-resume') {
      return { role: 'user', type: 'user', is_meta: 1, harness_kind: 'notification' };
    }
    if (source === 'cron' || str(msgMeta.cronRunId) !== null || msgMeta.automated === true) {
      return { role: 'user', type: 'user', is_meta: 0, harness_kind: 'task' };
    }
    return { role: 'user', type: 'user', is_meta: 0, harness_kind: null };
  }
  if (rawRole === 'assistant') {
    return { role: 'assistant', type: 'assistant', is_meta: 0, harness_kind: null };
  }
  return { role: rawRole ?? 'system', type: 'system', is_meta: 1, harness_kind: 'other' };
}

interface OrderedMessage {
  row: MessageRow;
  visibility: MessageVisibility;
  agentId: string | null;
}

function orderMessages(snapshot: ThreadSnapshot, sessionId: string): OrderedMessage[] {
  const threadMeta = parseJson(snapshot.thread.metadata) ?? {};
  const rawActivePath = Array.isArray(threadMeta.activePath)
    ? (threadMeta.activePath as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  const hasActivePath = rawActivePath.length > 0;
  const activeSet = new Set(rawActivePath);
  const byId = new Map<string, MessageRow>();
  const topLevel: MessageRow[] = [];
  const subagentRows: MessageRow[] = [];

  for (const row of snapshot.messages) {
    byId.set(row.id, row);
    if (str(row.parent_tool_call_id) !== null) {
      subagentRows.push(row);
    } else {
      topLevel.push(row);
    }
  }

  const out: OrderedMessage[] = [];
  const emitted = new Set<string>();

  if (hasActivePath) {
    for (const id of rawActivePath) {
      const row = byId.get(id);
      if (row === undefined || emitted.has(row.id) || str(row.parent_tool_call_id) !== null) continue;
      emitted.add(row.id);
      out.push({ row, visibility: 'visible', agentId: null });
    }
    for (const row of topLevel) {
      if (emitted.has(row.id)) continue;
      emitted.add(row.id);
      out.push({ row, visibility: activeSet.has(row.id) ? 'visible' : 'inactive', agentId: null });
    }
  } else {
    for (const row of topLevel) {
      emitted.add(row.id);
      out.push({ row, visibility: 'visible', agentId: null });
    }
  }

  for (const row of subagentRows) {
    if (emitted.has(row.id)) continue;
    emitted.add(row.id);
    const parentCallId = str(row.parent_tool_call_id)!;
    out.push({ row, visibility: 'visible', agentId: almaAgentId(sessionId, parentCallId) });
  }

  return out;
}

function* projectThread(snapshot: ThreadSnapshot, sessionId: string, unitKeyValue: string): Generator<TranscriptRecord> {
  const { thread, workspace } = snapshot;
  const cwd = normalizeObservedCwd(workspace?.path);
  const ordered = orderMessages(snapshot, sessionId);
  const seenToolCalls = new Set<string>();
  const subagentStats = new Map<string, { rawToolCallId: string; totalTokens: number; hasTokens: boolean; model: string | null }>();
  const emittedIds = new Set<string>();

  let visibleCount = 0;
  let startedAt = normalizeTranscriptTimestamp(thread.created_at);
  let endedAt = normalizeTranscriptTimestamp(thread.updated_at);

  for (const { row, visibility: baseVisibility, agentId } of ordered) {
    const message = parseJson(row.message);
    if (message === null) continue;
    const msgMeta = parseJson(row.metadata) ?? {};
    const uuid = `${sessionId}:${row.id}`;
    if (emittedIds.has(uuid)) continue;
    emittedIds.add(uuid);

    const timestamp = normalizeTranscriptTimestamp(row.timestamp)
      ?? normalizeTranscriptTimestamp(row.created_at)
      ?? normalizeTranscriptTimestamp(row.updated_at);
    if (baseVisibility === 'visible' && timestamp !== null) {
      if (startedAt === null || timestamp < startedAt) startedAt = timestamp;
      if (endedAt === null || timestamp > endedAt) endedAt = timestamp;
    }

    const extracted = extractParts(message);
    const visibility: MessageVisibility = str(msgMeta.personalDuplicateOf) !== null ? 'hidden' : baseVisibility;

    if (msgMeta.isCompactionIndicator === true) {
      const summaryText = str(msgMeta.compactionSummary) ?? extracted.text ?? '';
      yield {
        kind: 'summary',
        id: uuid,
        session_id: sessionId,
        timestamp,
        source: 'compaction',
        content: trunc(summaryText),
        visibility,
      };
      continue;
    }

    const rawRole = str(message.role);
    const { role, type, is_meta, harness_kind } = classifyRole(rawRole, msgMeta);
    const isAssistant = role === 'assistant';
    const parentUuid = str(row.parent_id) !== null ? `${sessionId}:${row.parent_id}` : null;
    const model = isAssistant
      ? (str(msgMeta.subagentModel) ?? str(message.model) ?? str(thread.model))
      : null;

    const usageObj = isAssistant && msgMeta.usage !== null && typeof msgMeta.usage === 'object' && !Array.isArray(msgMeta.usage)
      ? msgMeta.usage as Json
      : null;
    const inputRaw = usageObj !== null ? count(usageObj.inputTokens) : null;
    const outputRaw = usageObj !== null ? count(usageObj.outputTokens) : null;
    const usage = usageObj !== null
      ? usageFieldsOf({
        input: inputRaw,
        cached: usageObj.cachedInputTokens,
        output: outputRaw,
        reasoning: usageObj.reasoningTokens,
        hasThinking: extracted.thinking !== null,
      })
      : { input_tokens: null, output_tokens: null };

    if (agentId !== null) {
      const rawToolCallId = str(row.parent_tool_call_id)!;
      const stat = subagentStats.get(agentId) ?? { rawToolCallId, totalTokens: 0, hasTokens: false, model: null };
      if (inputRaw !== null || outputRaw !== null) {
        stat.totalTokens += (inputRaw ?? 0) + (outputRaw ?? 0);
        stat.hasTokens = true;
      }
      if (stat.model === null && model !== null) stat.model = model;
      subagentStats.set(agentId, stat);
    }

    const base = {
      kind: 'message' as const,
      session_id: sessionId,
      timestamp,
      is_meta,
      harness_kind,
      model,
      is_sidechain: agentId === null ? 0 as const : 1 as const,
      agent_id: agentId,
      cwd,
      skill: null,
      source: name,
    };

    if (isAssistant && extracted.thinking !== null) {
      if (visibility === 'visible') visibleCount++;
      yield {
        ...base,
        uuid: `${uuid}:thinking`,
        type: 'assistant',
        parent_uuid: uuid,
        role: 'assistant',
        text: trunc(extracted.thinking),
        content_type: 'thinking',
        visibility,
        input_tokens: null,
        output_tokens: null,
        call_id: uuid,
      } satisfies MessageRecord;
    }

    if (visibility === 'visible') visibleCount++;
    const contentType = extracted.text !== null
      ? 'text'
      : extracted.tools.length > 0
        ? 'tool_use'
        : 'unknown';
    yield {
      ...base,
      uuid,
      type,
      parent_uuid: parentUuid,
      role,
      text: extracted.text === null ? null : trunc(extracted.text),
      content_type: contentType,
      visibility,
      ...usage,
      ...(isAssistant && extracted.thinking !== null ? { call_id: uuid } : {}),
    } satisfies MessageRecord;

    if (isAssistant && usageObj !== null) {
      const durationMs = count(usageObj.streamingDurationMs);
      if (durationMs !== null && durationMs > 0) {
        yield {
          kind: 'message-turn-duration',
          uuid,
          turn_duration_ms: durationMs,
        };
      }
    }

    for (const tool of extracted.tools) {
      const toolUseId = `${sessionId}:${tool.toolCallId}`;
      if (seenToolCalls.has(toolUseId)) continue;
      seenToolCalls.add(toolUseId);
      yield {
        kind: 'tool_call',
        id: toolUseId,
        message_uuid: uuid,
        session_id: sessionId,
        name: tool.name,
        presentation: SKILL_TOOLS.has(tool.name) ? 'skill' : 'default',
        input_json: truncJson(tool.input) ?? '{}',
        file_path: tool.filePath,
      };
      if (tool.hasOutput) {
        yield {
          kind: 'tool_result',
          tool_use_id: toolUseId,
          message_uuid: uuid,
          session_id: sessionId,
          content: trunc(tool.output),
          file_path: tool.filePath,
          is_error: tool.isError ? 1 : 0,
        };
      }
    }
  }

  for (const [agentId, stat] of subagentStats) {
    const parentToolUseId = `${sessionId}:${stat.rawToolCallId}`;
    yield {
      kind: 'subagent',
      agent_id: agentId,
      session_id: sessionId,
      parent_tool_use_id: seenToolCalls.has(parentToolUseId) ? parentToolUseId : null,
      total_tokens: stat.hasTokens ? stat.totalTokens : null,
    };
  }

  yield {
    kind: 'session',
    id: sessionId,
    title: str(thread.title),
    project: projectSlugFromPath(cwd),
    started_at: startedAt,
    ended_at: endedAt,
    git_branch: workspace?.worktree_branch ?? null,
    version: null,
    message_count: visibleCount,
    countMode: 'total',
    jsonl_path: unitKeyValue,
    source: name,
  };
}

function* parse(unit: IndexUnit, opener: AlmaDatabaseOpener): Generator<TranscriptRecord, Cursor> {
  const meta = unit.meta as AlmaUnitMeta;
  if (meta.tombstone === true) return TOMBSTONE_CURSOR;
  const db = openStore(meta.dbPath, opener);
  // This unit retracts the session first: a silent empty parse would erase it.
  if (db === null) throw new Error(`alma: store is busy or unreadable: ${meta.dbPath}`);
  try {
    const { error: shape, caps } = shapeError(db);
    if (shape !== null) throw new Error(`alma: ${shape}`);
    const snapshot = readThread(db, meta.rawThreadId, caps);
    if (snapshot === null) throw new Error(`alma: thread vanished before parse: ${meta.rawThreadId}`);
    yield* projectThread(snapshot, unit.sessionId, unit.key);
    return snapshot.cursor;
  } finally {
    db.close();
  }
}

function raw(input: RawLookup, dbPath: string, opener: AlmaDatabaseOpener): RawRecord | null {
  if (input.source !== name || typeof input.session?.jsonl_path !== 'string') return null;
  const identity = splitUnitKey(input.session.jsonl_path);
  if (identity === null || identity.dbPath !== dbPath) return null;
  const sessionId = almaSessionId(dbPath, identity.rawThreadId);
  const thinking = input.messageUuid.endsWith(':thinking');
  const uuid = thinking ? input.messageUuid.slice(0, -':thinking'.length) : input.messageUuid;
  if (!uuid.startsWith(`${sessionId}:`)) return null;
  const messageId = uuid.slice(sessionId.length + 1);
  const db = openStore(dbPath, opener);
  if (db === null) return null;
  try {
    const row = db.prepare(
      'SELECT message FROM chat_messages WHERE thread_id = ? AND id = ? LIMIT 1',
    ).get(identity.rawThreadId, messageId) as SqliteRow | undefined;
    const message = parseJson(row?.message);
    if (message === null) return null;
    const text = JSON.stringify(message, null, 1);
    const extracted = extractParts(message);
    return {
      text,
      totalLength: text.length,
      hasMore: false,
      messageText: thinking ? extracted.thinking : extracted.text,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function createAlmaProvider({
  rootDir,
  homeDir = homedir(),
  openDatabase = defaultOpenDatabase,
}: {
  rootDir?: string;
  homeDir?: string;
  openDatabase?: AlmaDatabaseOpener;
} = {}): ProviderAdapter {
  const trimmed = rootDir?.trim() ?? '';
  const root = trimmed === ''
    ? defaultAlmaRoot({ homeDir })
    : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? join(homeDir, trimmed.slice(2))
      : normalize(trimmed);
  const dbPath = join(root, STORE_FILE);
  return {
    name,
    // Sakura-pink accent from Alma's colored app icon (alma-alt1.png hairclip);
    // distinct from all other Obelisk providers and legible on both dark and light themes.
    descriptor: { id: name, name: 'Alma', vendor: 'Alma', defaultRoot: root, color: '#e879a0' },
    indexVersionMarker: ALMA_CANONICAL_TRANSCRIPT_MARKER,
    discover: ctx => discoverAt(dbPath, ctx, openDatabase),
    parse: unit => parse(unit, openDatabase),
    watchHints: key => splitUnitKey(key)?.dbPath === dbPath ? [dbPath, `${dbPath}-wal`] : [],
    watchTargets: (configuredRoot: string): WatchTarget[] => {
      const store = join(configuredRoot.trim() === '' ? root : configuredRoot, STORE_FILE);
      return [{ kind: 'file', path: store }, { kind: 'file', path: `${store}-wal` }];
    },
    raw: input => raw(input, dbPath, openDatabase),
  };
}
