// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Native Google Antigravity conversations. The desktop app
// (~/.gemini/antigravity) and the CLI `agy` (~/.gemini/antigravity-cli) write
// the same layout under separate data roots; each root is its own source.
//
// Each session lives at:
//   <root>/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl
// (falling back to transcript.jsonl). Titles, workspaces, and sub-agent parent
// links come from <root>/conversation_summaries.db, opened read-only.
// Cached sessions stay searchable even after Antigravity prunes local logs,
// and temporary summary DB locks preserve previously observed metadata.

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync, type Stats } from 'node:fs';
import { exactStatSync, type ExactFileStats } from './exact-stat.ts';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeObservedCwd, normalizeTranscriptTimestamp, projectSlugFromPath, resolveToolPath, sourceInventoryIssue, trunc, truncJson,
  usageFieldsOf, type UsageFields,
} from '../parsing.ts';
import type { SqliteDb } from '../sqlite-types.ts';
import { RetryableSourceReadError } from './source-read-error.ts';
import type {
  Cursor, DiscoverContext, HarnessKind, IndexUnit, MessageRecord, ProviderAdapter,
  RawLookup, RawRecord, TranscriptRecord, WatchTarget,
} from './types.ts';

export type AntigravityDatabaseOpener = (path: string) => SqliteDb;

interface Product {
  readonly name: string;
  readonly label: string;
  readonly dataDir: string;
  readonly cursorTag: string;
  readonly indexVersionMarker: string;
  readonly color: string;
}

const DESKTOP: Product = {
  name: 'antigravity', label: 'Antigravity', dataDir: 'antigravity', cursorTag: 'antigravity-snapshot-v1',
  indexVersionMarker: '__antigravity_canonical_transcript_v2__', color: '#1a73e8',
};
const CLI: Product = {
  name: 'antigravity-cli', label: 'Antigravity CLI', dataDir: 'antigravity-cli', cursorTag: 'antigravity-cli-snapshot-v1',
  indexVersionMarker: '__antigravity_cli_canonical_transcript_v2__', color: '#4f8cff',
};

const BRAIN_DIR = 'brain';
const LOG_SUBPATH = join('.system_generated', 'logs');
const TRANSCRIPT_FILES = ['transcript_full.jsonl', 'transcript.jsonl'] as const;
const SUMMARY_DB = 'conversation_summaries.db';
const BUSY_TIMEOUT_MS = 500;
const CONVERSATION_DIR = /^[0-9a-f-]{36}$/i;

type JsonObject = Record<string, any>;

interface ConversationMeta {
  readonly title: string | null;
  readonly cwd: string | null;
  /** A sub-agent created this conversation; its requests are the parent agent's tasks. */
  readonly startedByAgent: boolean;
}

const NO_META: ConversationMeta = { title: null, cwd: null, startedByAgent: false };
// Probe existing columns so schema changes only omit missing fields.
const SUMMARY_COLUMNS = ['conversation_id', 'title', 'workspace_uris', 'parent_conversation_id', 'nesting_depth'] as const;

interface PrefixProof {
  /** SHA-256 hex digest of the validated transcript bytes [0..size). */
  readonly d: string;
  /** Highest numeric step_index seen in [0..size), or null if none. */
  readonly m: number | null;
  /** Latest canonical timestamp seen in [0..size), or null if none. */
  readonly t: string | null;
  /** True iff the snapshot had >=1 canonical message and no unpaired/fallback tool outputs. */
  readonly s: boolean;
}

interface TranscriptUnitMeta extends ConversationMeta {
  readonly conversationId: string;
  readonly path: string;
  readonly stat: ExactFileStats;
  readonly digest: string;
  readonly allowGrowth: boolean;
}

interface TranscriptSnapshot extends ConversationMeta {
  readonly path: string;
  readonly steps: readonly ParsedLine[];
}

interface MessageOptions {
  harnessKind?: HarnessKind | null;
  model?: string | null;
  usage?: UsageFields;
  callId?: string;
}

type SummariesReadResult =
  | { readonly ok: true; readonly summaries: Map<string, ConversationMeta> }
  | { readonly ok: false; readonly error: unknown };

const require = createRequire(import.meta.url);

function defaultOpenDatabase(path: string): SqliteDb {
  // Defer node:sqlite so Electron bundlers do not hoist it; the desktop app
  // injects better-sqlite3 with the same structural shape.
  const specifier = ['node', 'sqlite'].join(':');
  const { DatabaseSync } = require(specifier) as {
    DatabaseSync: new (path: string, options: { readOnly: boolean; timeout?: number }) => SqliteDb;
  };
  return new DatabaseSync(path, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function nonNegNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

// Antigravity reports uncached input_tokens separately from cache_read_tokens;
// Obelisk stores total input_tokens alongside cached_tokens.
function usageOf(step: JsonObject): UsageFields {
  const uncached = nonNegNumberOrNull(step.input_tokens);
  const cached = nonNegNumberOrNull(step.cache_read_tokens);
  const input = uncached === null && cached === null ? null : (uncached ?? 0) + (cached ?? 0);
  return usageFieldsOf({
    input,
    cached: step.cache_read_tokens,
    output: nonNegNumberOrNull(step.output_tokens),
    reasoning: undefined,
    hasThinking: false,
  });
}

function hasMedia(step: JsonObject): boolean {
  return Array.isArray(step.media) && step.media.length > 0;
}

/** @internal Exported for tests. */
export function antigravitySessionId(conversationId: string): string {
  return `${DESKTOP.name}:${conversationId}`;
}

/** @internal Exported for tests. */
export function antigravityCliSessionId(conversationId: string): string {
  return `${CLI.name}:${conversationId}`;
}

function workspacePath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  try {
    const path = fileURLToPath(uri).replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`);
    return normalizeObservedCwd(path);
  } catch {
    // Non-local URIs (e.g. remote workspaces) do not resolve to a local path.
    return null;
  }
}

function readSummaries(rootDir: string, openDatabase: AntigravityDatabaseOpener): SummariesReadResult {
  const path = join(rootDir, SUMMARY_DB);
  const out = new Map<string, ConversationMeta>();
  if (!existsSync(path)) return { ok: true, summaries: out };
  let db: SqliteDb | undefined;
  try {
    db = openDatabase(path);
    const present = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((row) => String(row.name)));
    if (!present.has('conversation_id')) return { ok: true, summaries: out };
    const columns = SUMMARY_COLUMNS.filter((column) => present.has(column)).join(', ');
    const rows = db.prepare(`SELECT ${columns} FROM conversation_summaries`).all();
    for (const row of rows) {
      const id = text(row.conversation_id);
      if (id === null) continue;
      let uris: unknown[] = [];
      try {
        const parsed: unknown = JSON.parse(String(row.workspace_uris || '[]'));
        if (Array.isArray(parsed)) uris = parsed;
      } catch {
        // Empty or malformed workspace_uris yields no workspace.
      }
      const cwd = uris.map(workspacePath).find((value) => value !== null) ?? null;
      const title = text(row.title)?.trim() || null;
      const startedByAgent = Boolean(text(row.parent_conversation_id)) || Number(row.nesting_depth ?? 0) > 0;
      out.set(id, { title, cwd, startedByAgent });
    }
    return { ok: true, summaries: out };
  } catch (error) {
    // Distinguish a locked/unreadable summary DB from an absent row so
    // callers preserve prior metadata and keep the provider retryable.
    return { ok: false, error };
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a read-only handle has nothing to roll back.
    }
  }
}

function isAbsence(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function transcriptPath(conversationDir: string, onError: (path: string, error: unknown) => void): string | null {
  for (const file of TRANSCRIPT_FILES) {
    const candidate = join(conversationDir, LOG_SUBPATH, file);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch (error) {
      if (!isAbsence(error)) {
        onError(candidate, error);
        return null;
      }
    }
  }
  return null;
}

function encodeMeta(meta: ConversationMeta): string {
  return Buffer.from(JSON.stringify([meta.title, meta.cwd, meta.startedByAgent ? 1 : 0])).toString('base64url');
}

const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function encodePrefixProof(proof: PrefixProof): string {
  return Buffer.from(JSON.stringify(proof)).toString('base64url');
}

function decodePrefixProof(encoded: string | undefined): PrefixProof | null {
  if (typeof encoded !== 'string' || encoded.length === 0 || !STRICT_BASE64URL_RE.test(encoded)) return null;
  try {
    const decoded = Buffer.from(encoded, 'base64url');
    if (decoded.toString('base64url') !== encoded) return null;
    const record = object(JSON.parse(decoded.toString('utf8')));
    if (record === null) return null;
    if (typeof record.d !== 'string' || !/^[0-9a-f]{64}$/.test(record.d)) return null;
    const maxStep = record.m === null ? null : numberOrNull(record.m);
    if (record.m !== null && (maxStep === null || !Number.isSafeInteger(maxStep))) return null;
    if (record.t !== null) {
      if (typeof record.t !== 'string' || normalizeTranscriptTimestamp(record.t) !== record.t) return null;
    }
    if (typeof record.s !== 'boolean') return null;
    return { d: record.d, m: maxStep, t: record.t, s: record.s };
  } catch {
    return null;
  }
}

function decodeCheckpoint(cursor: Cursor | undefined, cursorTag: string): {
  meta: ConversationMeta;
  size: number | null;
  proof: PrefixProof | null;
} | null {
  if (typeof cursor !== 'string') return null;
  const parts = cursor.split(':');
  if ((parts.length !== 7 && parts.length !== 8) || parts[2] !== cursorTag) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[6], 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length < 3) return null;
    const title = typeof parsed[0] === 'string' ? parsed[0] : null;
    const cwd = typeof parsed[1] === 'string' ? parsed[1] : null;
    const startedByAgent = parsed[2] === 1 || parsed[2] === true;
    const size = Number(parts[4]);
    return {
      meta: { title, cwd, startedByAgent },
      size: /^\d+$/.test(parts[4]!) && Number.isSafeInteger(size) ? size : null,
      proof: parts.length === 8 ? decodePrefixProof(parts[7]) : null,
    };
  } catch {
    // Unrecognized legacy or corrupt cursor metadata cannot be reused.
    return null;
  }
}

function transcriptDigest(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function sameFile(a: ExactFileStats, b: ExactFileStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameRevision(a: ExactFileStats, b: ExactFileStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function transcriptStat(path: string): ExactFileStats {
  try {
    return exactStatSync(path);
  } catch (error) {
    throw new RetryableSourceReadError(path, 'Antigravity transcript is unavailable', { cause: error });
  }
}

function readStablePrefix(path: string, before: ExactFileStats, size = before.size): Buffer {
  let buffer: Buffer;
  try {
    buffer = readFileSync(path).subarray(0, size);
  } catch (error) {
    throw new RetryableSourceReadError(path, 'Antigravity transcript is unavailable', { cause: error });
  }
  if (!sameRevision(before, transcriptStat(path)) || buffer.length !== size) {
    throw new RetryableSourceReadError(path, 'Antigravity transcript changed during indexing');
  }
  return buffer;
}

// mtime + ctime + size + inode + encoded metadata so a rewrite or summary
// update triggers re-projection, while DB locks preserve prior metadata.
function cursorFor(stat: ExactFileStats, meta: ConversationMeta, cursorTag: string, proof?: PrefixProof): string {
  const base = `${stat.mtimeMs}:0:${cursorTag}:${stat.ctimeMs}:${stat.size}:${stat.ino}:${encodeMeta(meta)}`;
  return proof === undefined ? base : `${base}:${encodePrefixProof(proof)}`;
}

function cursorBaseMatches(cursor: Cursor | undefined, stat: ExactFileStats, meta: ConversationMeta, cursorTag: string): boolean {
  if (typeof cursor !== 'string') return false;
  const base = cursorFor(stat, meta, cursorTag);
  if (cursor === base) return true;
  const parts = cursor.split(':');
  if (parts.length !== 8 || parts.slice(0, 7).join(':') !== base) return false;
  return decodePrefixProof(parts[7]) !== null;
}

// Node's SQLite binding truncates TEXT at embedded NULs; escape them in
// canonical fields so direct assembly and persisted rows stay identical.
function escapeNul(value: string): string {
  return value.replaceAll('\0', '\\^@');
}

type TranscriptValidation =
  | { readonly ok: true; readonly steps: readonly ParsedLine[]; readonly hadSkippedLines: boolean }
  | { readonly ok: false; readonly reason: string };

// Reject empty or truncated transcripts, and those without a single readable
// step, before replacing indexed history or certifying an empty inventory.
// A newline-terminated line that is not JSON will not be completed by a later
// append, so it costs only itself: the other steps keep their line numbers.
function validateTranscriptBuffer(buffer: Buffer): TranscriptValidation {
  if (buffer.length === 0) {
    return { ok: false, reason: 'Antigravity transcript is empty' };
  }
  const end = buffer.lastIndexOf(0x0a);
  const trailing = (end < 0 ? buffer : buffer.subarray(end + 1)).toString('utf8');
  if (trailing.trim().length > 0) {
    return { ok: false, reason: 'Antigravity transcript has an incomplete trailing line' };
  }
  const body = end < 0 ? '' : buffer.subarray(0, end + 1).toString('utf8');
  const lines = body.length > 0 ? body.split('\n').slice(0, -1) : [];
  const steps: ParsedLine[] = [];
  let afterGap = false;
  let hadSkippedLines = false;
  for (const [lineIndex, line] of lines.entries()) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // A malformed line cannot be projected; raw() still serves it by line number.
      afterGap = true;
      hadSkippedLines = true;
      continue;
    }
    const step = object(value);
    if (step === null || typeof step.type !== 'string') {
      return { ok: false, reason: 'Antigravity transcript contains a non-step JSON line' };
    }
    steps.push({ lineIndex, step, afterGap });
    afterGap = false;
  }
  if (steps.length === 0) {
    return { ok: false, reason: 'Antigravity transcript has no steps' };
  }
  return { ok: true, steps, hadSkippedLines };
}

function readCompleteLines(path: string): string[] {
  const buffer = readFileSync(path);
  const end = buffer.lastIndexOf(0x0a);
  const body = end < 0 ? '' : buffer.subarray(0, end + 1).toString('utf8');
  return body.length > 0 ? body.split('\n').slice(0, -1) : [];
}

function userRequestText(content: unknown): string | null {
  if (typeof content !== 'string') return null;
  const requests = [...content.matchAll(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/g)].map((match) => match[1]);
  if (requests.length > 0) {
    const joined = requests.join('\n\n');
    return joined.trim() ? joined : null;
  }
  return content
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .trim() || null;
}

const ANTIGRAVITY_FILE_TOOLS = new Set([
  'read_file', 'edit_file', 'write_file', 'view_file', 'view_file_outline', 'view_code_item',
  'replace_file_content', 'multi_replace_file_content', 'write_to_file',
  'Read', 'Edit', 'Write', 'NotebookEdit',
]);

function isBatchEditTool(toolName: string): boolean {
  return toolName === 'apply_edits'
    || toolName.endsWith('_apply_edits')
    || toolName.endsWith('_edit_file');
}

function extractAntigravityToolFilePath(
  toolName: string,
  argObject: JsonObject | null,
  sessionCwd: string | null,
): string | null {
  if (argObject === null) return null;
  const rawCwd = text(argObject.cwd)?.trim() || null;
  const baseCwd = rawCwd ?? sessionCwd;
  const paths = new Set<string>();
  const directKeys: string[] = ['Path', 'AbsolutePath', 'TargetFile'];
  if (ANTIGRAVITY_FILE_TOOLS.has(toolName)) {
    directKeys.push('file_path', 'filePath');
  }
  for (const key of directKeys) {
    if (!Object.prototype.hasOwnProperty.call(argObject, key)) continue;
    const raw = text(argObject[key]);
    if (raw === null) continue;
    const resolved = resolveToolPath(raw, baseCwd);
    if (resolved === null) return null;
    paths.add(resolved);
    if (paths.size > 1) return null;
  }
  if (isBatchEditTool(toolName) && Array.isArray(argObject.edits) && argObject.edits.length > 0) {
    for (const candidate of argObject.edits) {
      const entry = object(candidate);
      const editPath = text(entry?.path);
      if (editPath === null) return null;
      const resolved = resolveToolPath(editPath, baseCwd);
      if (resolved === null) return null;
      paths.add(resolved);
      if (paths.size > 1) return null;
    }
  }
  return paths.size === 1 ? [...paths][0]! : null;
}

function decodeArgs(args: unknown): unknown {
  const value = object(args);
  if (value === null) return args ?? {};
  const out: JsonObject = {};
  for (const [key, raw] of Object.entries(value)) {
    out[key] = typeof raw === 'string' ? decodeStringArg(raw) : raw;
  }
  return out;
}

const JSON_WS_TRIM_RE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function decodeStringArg(raw: string): unknown {
  const trimmed = raw.length > 0 && (raw.charCodeAt(0) <= 0x20 || raw.charCodeAt(raw.length - 1) <= 0x20)
    ? raw.replace(JSON_WS_TRIM_RE, '')
    : raw;
  const len = trimmed.length;
  if (len === 0) return raw;
  const first = trimmed.charCodeAt(0);
  if (first === 0x22) { // '"'
    if (len < 2 || trimmed.charCodeAt(len - 1) !== 0x22) return raw;
  } else if (first === 0x7b) { // '{'
    if (len < 2 || trimmed.charCodeAt(len - 1) !== 0x7d) return raw;
  } else if (first === 0x5b) { // '['
    if (len < 2 || trimmed.charCodeAt(len - 1) !== 0x5d) return raw;
  } else if (trimmed === 'true') {
    return true;
  } else if (trimmed === 'false') {
    return false;
  } else if (trimmed === 'null') {
    return null;
  } else if (!((first === 0x2d || (first >= 0x30 && first <= 0x39)) && JSON_NUMBER_RE.test(trimmed))) {
    return raw;
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Non-JSON string argument stays as raw text.
    return raw;
  }
}

function lineTag(lineIndex: number): string {
  return String(lineIndex + 1).padStart(6, '0');
}

const HARNESS_STEPS: Readonly<Record<string, HarnessKind>> = {
  SYSTEM_MESSAGE: 'reminder',
  CHECKPOINT: 'compaction',
  ERROR_MESSAGE: 'error',
};

interface ParsedLine {
  readonly lineIndex: number;
  readonly step: JsonObject;
  /** An unreadable line, which may have held any step, precedes this one. */
  readonly afterGap: boolean;
}

interface ToolOutput {
  readonly content: string;
  readonly failed: boolean;
  readonly at: string | null;
}

function isToolOutputStep(step: JsonObject): boolean {
  return step.type === 'GENERIC' || (step.source === 'MODEL' && step.type !== 'PLANNER_RESPONSE');
}

const toolsUuid = (id: string, lineIndex: number): string => `${id}:L${lineTag(lineIndex)}:3-tools`;
const callIdOf = (toolsMessage: string, callIndex: number): string => `${toolsMessage}:c${String(callIndex + 1).padStart(3, '0')}`;

// Tool output k of a PLANNER_RESPONSE at step n is logged as step n + k
// (e.g. VIEW_FILE, RUN_COMMAND, CODE_ACTION, GREP_SEARCH, LIST_DIRECTORY, GENERIC).
// Pair by step index with the nearest response first, falling back to log order.
function pairOutputs(steps: readonly ParsedLine[], id: string): {
  outputs: Map<number, string>;
  usedPendingFallback: boolean;
  hasUnpairedOutput: boolean;
} {
  const responsesByStep = new Map<number, { lineIndex: number; calls: string[] }[]>();
  let widest = 0;
  for (const { lineIndex, step } of steps) {
    const index = numberOrNull(step.step_index);
    if (step.type !== 'PLANNER_RESPONSE' || index === null || !Array.isArray(step.tool_calls)) continue;
    const calls = step.tool_calls.map((_: unknown, callIndex: number) => callIdOf(toolsUuid(id, lineIndex), callIndex));
    responsesByStep.set(index, [...(responsesByStep.get(index) ?? []), { lineIndex, calls }]);
    widest = Math.max(widest, calls.length);
  }
  const answered = new Set<string>();
  const outputs = new Map<number, string>();
  let usedPendingFallback = false;
  let hasUnpairedOutput = false;
  let pending: string[] = [];
  for (const { lineIndex, step, afterGap } of steps) {
    // The unreadable line may have been a newer response, so log order no longer
    // says which call the next output answers. Step indexes still do.
    if (afterGap || step.type === 'USER_INPUT') pending = [];
    if (step.type === 'PLANNER_RESPONSE') {
      pending = Array.isArray(step.tool_calls)
        ? step.tool_calls.map((_: unknown, callIndex: number) => callIdOf(toolsUuid(id, lineIndex), callIndex))
        : [];
    }
    if (!isToolOutputStep(step)) continue;
    const index = numberOrNull(step.step_index);
    let callId: string | undefined;
    let distance = Infinity;
    for (let offset = 1; index !== null && offset <= widest; offset++) {
      for (const response of responsesByStep.get(index - offset) ?? []) {
        const candidate = response.calls[offset - 1];
        const gap = Math.abs(response.lineIndex - lineIndex);
        if (candidate === undefined || answered.has(candidate) || gap >= distance) continue;
        callId = candidate;
        distance = gap;
      }
    }
    if (callId === undefined) {
      const fallback = pending.find((candidate) => !answered.has(candidate));
      if (fallback !== undefined) {
        callId = fallback;
        usedPendingFallback = true;
      }
    }
    if (callId === undefined) {
      hasUnpairedOutput = true;
      continue;
    }
    answered.add(callId);
    outputs.set(lineIndex, callId);
  }
  return { outputs, usedPendingFallback, hasUnpairedOutput };
}

function isMonotonicAppendTail(
  tailBuffer: Buffer,
  priorProof: PrefixProof,
): boolean {
  const tail = validateTranscriptBuffer(tailBuffer);
  if (!tail.ok || tail.hadSkippedLines) return false;
  let tailLastAt: string | null = null;
  for (const { step } of tail.steps) {
    const type = text(step.type);
    if (type === 'PLANNER_RESPONSE') {
      const idx = numberOrNull(step.step_index);
      if (idx === null || !Number.isSafeInteger(idx)) return false;
      if (priorProof.m !== null && idx <= priorProof.m) return false;
    }
    const at = normalizeTranscriptTimestamp(step.created_at);
    if (at !== null) tailLastAt = at;
  }
  if (priorProof.t !== null && tailLastAt !== null && tailLastAt < priorProof.t) return false;
  return true;
}

function projectedRecords(snapshot: TranscriptSnapshot, id: string, source: string, digest: string): {
  records: TranscriptRecord[];
  proof: PrefixProof;
} {
  const out: TranscriptRecord[] = [];
  const cwd = snapshot.cwd;
  let parent: string | null = null;
  let messageCount = 0;
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let maxStepIndex: number | null = null;
  let allPairingStepsNumeric = true;
  let firstUserText: string | null = null;
  const seenRequests = new Set<string>();
  const steps = snapshot.steps;
  const { outputs: outputCall, usedPendingFallback, hasUnpairedOutput } = pairOutputs(steps, id);
  const outputs = new Map<string, ToolOutput>();
  for (const { lineIndex, step } of steps) {
    const callId = outputCall.get(lineIndex);
    if (callId === undefined) continue;
    outputs.set(callId, {
      content: text(step.content) ?? text(step.error) ?? '',
      failed: Boolean(step.error) || step.status === 'ERROR' || step.status === 'INVALID',
      at: normalizeTranscriptTimestamp(step.created_at),
    });
  }

  const addMessage = (
    uuid: string,
    role: 'user' | 'assistant' | 'system',
    body: string | null,
    contentType: string,
    timestamp: string | null,
    { harnessKind = null, model = null, usage = { input_tokens: null, output_tokens: null }, callId }: MessageOptions = {},
  ): void => {
    const isMeta: 0 | 1 = harnessKind === null || (role === 'user' && harnessKind === 'task') ? 0 : 1;
    const message: MessageRecord = {
      kind: 'message', uuid, session_id: id, type: role, parent_uuid: parent,
      timestamp, role, text: body === null ? null : trunc(escapeNul(body)), content_type: contentType,
      is_meta: isMeta, harness_kind: harnessKind, visibility: 'visible',
      model, is_sidechain: 0, agent_id: null, ...usage,
      cwd, skill: null, source,
      ...(callId !== undefined ? { call_id: callId } : {}),
    };
    out.push(message);
    parent = uuid;
    messageCount++;
  };

  for (const { lineIndex, step } of steps) {
    const type = text(step.type);
    const stepIndex = numberOrNull(step.step_index);
    if (stepIndex !== null && Number.isSafeInteger(stepIndex)) {
      maxStepIndex = maxStepIndex === null ? stepIndex : Math.max(maxStepIndex, stepIndex);
    } else if (type === 'PLANNER_RESPONSE' || isToolOutputStep(step)) {
      allPairingStepsNumeric = false;
    }
    const at = normalizeTranscriptTimestamp(step.created_at);
    if (at !== null) {
      firstAt ??= at;
      lastAt = at;
    }
    const base = `${id}:L${lineTag(lineIndex)}`;

    if (type === 'USER_INPUT') {
      const body = userRequestText(step.content);
      const key = `${String(step.step_index)}\0${body}`;
      // Antigravity logs a resent request again under its original step index.
      if ((body === null && !hasMedia(step)) || seenRequests.has(key)) continue;
      seenRequests.add(key);
      firstUserText ??= body;
      addMessage(base, 'user', body, body === null ? 'unknown' : 'text', at, {
        harnessKind: snapshot.startedByAgent ? 'task' : null,
      });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      // Suffixes sort in the order the parts are emitted.
      let usage: UsageFields = usageOf(step);
      const model = text(step.model) || null;
      // Parts split from one step share a line-scoped call_id so USF keeps them in
      // one ordered assistant item, even across repeated step_index or timestamps.
      const takeUsage = (): MessageOptions => {
        const current = usage;
        usage = { input_tokens: null, output_tokens: null };
        return { model, usage: current, callId: base };
      };
      const thinking = text(step.thinking);
      if (thinking) addMessage(`${base}:1-thinking`, 'assistant', thinking, 'thinking', at, takeUsage());
      const content = text(step.content);
      if (content) addMessage(`${base}:2-text`, 'assistant', content, 'text', at, takeUsage());
      const calls: unknown[] = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length > 0) {
        const uuid = toolsUuid(id, lineIndex);
        addMessage(uuid, 'assistant', null, 'tool_use', at, takeUsage());
        for (const [callIndex, candidate] of calls.entries()) {
          const call = object(candidate) ?? {};
          const callId = callIdOf(uuid, callIndex);
          const args = decodeArgs(call.args);
          const argObject = object(args);
          const toolName = text(call.name) ?? 'tool';
          const pathArg = extractAntigravityToolFilePath(toolName, argObject, cwd);
          out.push({
            kind: 'tool_call', id: callId, message_uuid: uuid, session_id: id,
            name: toolName, presentation: 'default',
            input_json: truncJson(args) ?? '{}', file_path: pathArg,
          });
        }
        for (const [callIndex] of calls.entries()) {
          const callId = callIdOf(uuid, callIndex);
          const output = outputs.get(callId);
          if (output === undefined) continue;
          out.push({
            kind: 'tool_result', tool_use_id: callId, message_uuid: uuid,
            session_id: id, content: trunc(escapeNul(output.content)), file_path: null, is_error: output.failed ? 1 : 0,
            timestamp: output.at,
          });
        }
      }
      if (!thinking && !content && calls.length === 0) {
        addMessage(`${base}:empty`, 'assistant', null, 'unknown', at, takeUsage());
      }
      continue;
    }

    if (isToolOutputStep(step)) {
      if (outputCall.has(lineIndex)) continue;
      const body = text(step.content) ?? text(step.error) ?? '';
      if (body || hasMedia(step)) {
        addMessage(`${base}:output`, 'system', body || null, body ? 'text' : 'unknown', at, { harnessKind: 'result' });
      }
      continue;
    }

    const harnessKind = (type !== null ? HARNESS_STEPS[type] : undefined) ?? 'other';
    const body = text(step.content) ?? text(step.error);
    const usage = type === 'CHECKPOINT' ? usageOf(step) : undefined;
    addMessage(`${base}:${harnessKind}`, 'system', body, body === null ? 'unknown' : 'text', at, { harnessKind, ...(usage ? { usage } : {}) });
  }

  // Pin workspace even if no visible message projected.
  if (messageCount === 0 && cwd !== null) {
    out.push({
      kind: 'message', uuid: `${id}:workspace`, session_id: id, type: 'system', parent_uuid: null,
      timestamp: firstAt, role: 'system', text: null, content_type: 'unknown', is_meta: 1,
      harness_kind: 'other', visibility: 'hidden', model: null, is_sidechain: 0, agent_id: null,
      input_tokens: null, output_tokens: null, cwd, skill: null, source,
    });
  }
  const fallbackTitle = firstUserText
    ? trunc(escapeNul(firstUserText).replace(/\s+/g, ' ').trim(), 80)
    : null;
  const rawTitle = snapshot.title ?? fallbackTitle;
  out.push({
    kind: 'session', id, title: rawTitle === null ? null : trunc(escapeNul(rawTitle)), project: projectSlugFromPath(cwd),
    started_at: firstAt, ended_at: lastAt, git_branch: null, version: null,
    message_count: messageCount, countMode: 'total', jsonl_path: snapshot.path, source,
    started_by: snapshot.startedByAgent ? 'agent' : null,
  });
  return {
    records: out,
    proof: {
      d: digest,
      m: maxStepIndex,
      t: lastAt,
      s: messageCount > 0 && !usedPendingFallback && !hasUnpairedOutput && allPairingStepsNumeric,
    },
  };
}

interface ProviderOptions {
  rootDir?: string;
  homeDir?: string;
  openDatabase?: AntigravityDatabaseOpener;
}

export function createAntigravityProvider(options: ProviderOptions = {}): ProviderAdapter {
  return createProvider(DESKTOP, options);
}

export function createAntigravityCliProvider(options: ProviderOptions = {}): ProviderAdapter {
  return createProvider(CLI, options);
}

const ANTIGRAVITY_STEP_TYPE_RE = /^CORTEX_STEP_TYPE_[A-Z0-9_]+$|^(?:USER_INPUT|PLANNER_RESPONSE|TOOL_CALL|TOOL_RESPONSE|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE|ERROR|CHECKPOINT|BROWSER_[A-Z0-9_]+|COMMAND_[A-Z0-9_]+|CODE_[A-Z0-9_]+|VIEW_[A-Z0-9_]+|SEARCH_[A-Z0-9_]+|MCP_[A-Z0-9_]+|TASK_[A-Z0-9_]+|MEMORY_[A-Z0-9_]+)$/;

function isStandaloneAntigravitySteps(steps: readonly ParsedLine[]): boolean {
  let stepCount = 0;
  let sawKnownStep = false;
  for (const { step: obj } of steps) {
    if (typeof obj.type !== 'string') return false;
    if (!/^[A-Z][A-Z0-9_]+$/.test(obj.type)) return false;
    if (ANTIGRAVITY_STEP_TYPE_RE.test(obj.type)) sawKnownStep = true;
    stepCount++;
  }
  return stepCount > 0 && sawKnownStep;
}

function createProvider(product: Product, {
  homeDir = homedir(),
  rootDir = join(homeDir, '.gemini', product.dataDir),
  openDatabase = defaultOpenDatabase,
}: ProviderOptions): ProviderAdapter {
  const brainRoot = join(rootDir, BRAIN_DIR);

  function discover(ctx: DiscoverContext): IndexUnit[] {
    const indexed = (ctx.indexedSessions?.() ?? []).filter((session) => inside(brainRoot, session.jsonlPath));
    const retainAll = (): void => {
      for (const session of indexed) ctx.retainSession?.(session.sessionId);
    };
    let entries;
    try {
      entries = readdirSync(brainRoot, { withFileTypes: true });
    } catch (error) {
      // Missing transcripts or brain root retain previously indexed history.
      if (!isAbsence(error)) ctx.reportIncompleteInventory?.(sourceInventoryIssue(brainRoot, error));
      retainAll();
      return [];
    }

    const summariesResult = readSummaries(rootDir, openDatabase);
    if (!summariesResult.ok) {
      ctx.reportIncompleteInventory?.(sourceInventoryIssue(join(rootDir, SUMMARY_DB), summariesResult.error));
    }

    const indexedById = new Map(indexed.map((session) => [session.sessionId, session]));
    const live = new Set<string>();
    const units: IndexUnit[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || !CONVERSATION_DIR.test(entry.name)) continue;
      const file = transcriptPath(join(brainRoot, entry.name), (path, error) => {
        ctx.reportIncompleteInventory?.(sourceInventoryIssue(path, error));
      });
      if (file === null) continue;
      const id = `${product.name}:${entry.name}`;
      const prior = indexedById.get(id);
      // Never downgrade a session previously indexed from transcript_full.jsonl
      // to the truncated transcript.jsonl fallback; retain it until full returns.
      if (prior && basename(prior.jsonlPath) === TRANSCRIPT_FILES[0] && basename(file) !== TRANSCRIPT_FILES[0]) {
        continue;
      }
      let stat: ExactFileStats;
      try {
        stat = exactStatSync(file);
      } catch (error) {
        if (!isAbsence(error)) ctx.reportIncompleteInventory?.(sourceInventoryIssue(file, error));
        continue;
      }
      const key = normalize(file);
      const priorKey = prior ? normalize(prior.jsonlPath) : null;
      const currentLastCursor = ctx.lastCursor(key);
      const priorCursor = ctx.previousCursor?.(key)
        ?? currentLastCursor
        ?? (priorKey && priorKey !== key ? (ctx.previousCursor?.(priorKey) ?? ctx.lastCursor(priorKey)) : null);
      const previous = decodeCheckpoint(priorCursor, product.cursorTag);
      const meta = summariesResult.ok
        ? (summariesResult.summaries.get(entry.name) ?? NO_META)
        : (previous?.meta ?? NO_META);
      if (cursorBaseMatches(currentLastCursor, stat, meta, product.cursorTag)) {
        live.add(id);
        continue;
      }

      // Bind the validated prefix to the cursor sampled before the read.
      // Keep only its digest in the plan, not every session's transcript.
      let buffer: Buffer;
      try {
        buffer = readStablePrefix(file, stat);
      } catch (error) {
        ctx.reportIncompleteInventory?.(sourceInventoryIssue(file, error));
        continue;
      }
      const validation = validateTranscriptBuffer(buffer);
      if (!validation.ok) {
        ctx.reportIncompleteInventory?.(sourceInventoryIssue(file, validation.reason));
        continue;
      }
      // Diff persistence requires an active (non-replay-required) lastCursor on the
      // same key; replay_required=1 clears lastCursor so stale rows are retracted.
      const diffPrior = currentLastCursor === null ? null : decodeCheckpoint(currentLastCursor, product.cursorTag);
      const checkPrefixDiff = prior !== undefined
        && priorKey === key
        && !ctx.snapshotRequired
        && diffPrior !== null
        && diffPrior.size !== null
        && diffPrior.size > 0
        && stat.size > diffPrior.size
        && diffPrior.proof !== null
        && diffPrior.proof.s
        && diffPrior.meta.cwd === meta.cwd
        && diffPrior.meta.startedByAgent === meta.startedByAgent
        && (diffPrior.meta.title === meta.title || meta.title !== null);
      let digest: string;
      let canDiffPersist = false;
      if (checkPrefixDiff) {
        const hash = createHash('sha256').update(buffer.subarray(0, diffPrior.size!));
        const prefixDigest = hash.copy().digest('hex');
        digest = hash.update(buffer.subarray(diffPrior.size!)).digest('hex');
        canDiffPersist = prefixDigest === diffPrior.proof!.d
          && isMonotonicAppendTail(buffer.subarray(diffPrior.size!), diffPrior.proof!);
      } else {
        digest = transcriptDigest(buffer);
      }
      live.add(id);

      units.push({
        key,
        sessionId: id,
        project: projectSlugFromPath(meta.cwd) ?? undefined,
        meta: {
          ...meta,
          conversationId: entry.name,
          path: file,
          stat,
          digest,
          // A short snapshot may be an in-progress rewrite of indexed history.
          allowGrowth: previous?.size == null
            ? prior === undefined && priorCursor === null
            : stat.size >= previous.size,
        } satisfies TranscriptUnitMeta,
        ...(canDiffPersist ? {} : { retractSessionIds: [id] }),
      });
    }

    // Cached sessions stay searchable if Antigravity removes source transcripts.
    for (const session of indexed) {
      if (!live.has(session.sessionId)) ctx.retainSession?.(session.sessionId);
    }
    return units;
  }

  function lookupStandaloneAntigravityMeta(
    normFile: string,
    conversationId: string,
    summaryCache: Map<string, ReadonlyMap<string, ConversationMeta>>,
    extraRoots: readonly string[] = [],
  ): ConversationMeta {
    const d1 = dirname(normFile);
    const d2 = dirname(d1);
    const d3 = dirname(d2);
    const d4 = dirname(d3);
    const d5 = dirname(d4);
    const candidateRoots = [...new Set([...extraRoots, d1, d2, d3, d4, d5])];
    for (const candidateRoot of candidateRoots) {
      let byConv = summaryCache.get(candidateRoot);
      if (!byConv) {
        const dbPath = join(candidateRoot, SUMMARY_DB);
        try {
          const st = lstatSync(dbPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            const res = readSummaries(candidateRoot, openDatabase);
            byConv = res.ok ? res.summaries : new Map();
          } else {
            byConv = new Map();
          }
        } catch {
          byConv = new Map();
        }
        summaryCache.set(candidateRoot, byConv);
      }
      const hit = byConv.get(conversationId);
      if (hit) return hit;
    }
    return NO_META;
  }

  function buildStandaloneAntigravityUnit(
    file: string,
    summaryCache: Map<string, ReadonlyMap<string, ConversationMeta>>,
    conversationIdHint?: string,
    extraRoots: readonly string[] = [],
  ): IndexUnit | null {
    if (!file.toLowerCase().endsWith('.jsonl')) return null;
    let stat: ExactFileStats;
    try {
      stat = exactStatSync(file);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    let buffer: Buffer;
    try {
      buffer = readStablePrefix(file, stat);
    } catch {
      return null;
    }
    const validation = validateTranscriptBuffer(buffer);
    if (!validation.ok || validation.hadSkippedLines || !isStandaloneAntigravitySteps(validation.steps)) return null;

    const normFile = normalize(file);
    const parentBase = basename(dirname(normFile));
    const grandParentBase = basename(dirname(dirname(normFile)));
    const convDirName = parentBase === 'logs' && grandParentBase === '.system_generated'
      ? basename(dirname(dirname(dirname(normFile))))
      : undefined;
    const conversationId = conversationIdHint
      ?? (convDirName && convDirName.length > 0 ? convDirName : basename(normFile, '.jsonl'));
    const convMeta = lookupStandaloneAntigravityMeta(normFile, conversationId, summaryCache, extraRoots);
    const id = `${product.name}:${conversationId}`;
    const project = projectSlugFromPath(convMeta.cwd);
    return {
      key: normFile,
      sessionId: id,
      ...(project ? { project } : {}),
      retractSessionIds: [id],
      meta: {
        ...convMeta,
        conversationId,
        path: normFile,
        stat,
        digest: transcriptDigest(buffer),
        allowGrowth: true,
      } satisfies TranscriptUnitMeta,
    };
  }

  function discoverStandalone(targetPath: string): IndexUnit[] | null {
    const resolved = normalize(targetPath);
    let st: Stats;
    try {
      st = statSync(resolved);
    } catch {
      return null;
    }
    const summaryCache = new Map<string, ReadonlyMap<string, ConversationMeta>>();
    if (st.isFile()) {
      const unit = buildStandaloneAntigravityUnit(resolved, summaryCache);
      return unit === null ? null : [unit];
    }
    if (!st.isDirectory()) return null;

    // Check if target directory itself is a single Antigravity conversation dir
    const directFile = transcriptPath(resolved, () => {});
    if (directFile !== null) {
      const unit = buildStandaloneAntigravityUnit(directFile, summaryCache, basename(resolved), [resolved, dirname(resolved)]);
      if (unit !== null) return [unit];
    }

    const units: IndexUnit[] = [];
    const stack = [resolved];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const convTranscript = cur === resolved ? null : transcriptPath(cur, () => {});
      if (convTranscript !== null) {
        const unit = buildStandaloneAntigravityUnit(convTranscript, summaryCache, basename(cur), [resolved]);
        if (unit !== null) units.push(unit);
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
        const full = join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
          const unit = buildStandaloneAntigravityUnit(full, summaryCache, undefined, [resolved]);
          if (unit !== null) units.push(unit);
        }
      }
    }
    return units.length > 0 ? units : null;
  }

  function* parse(unit: IndexUnit, _cursor: Cursor): Generator<TranscriptRecord, Cursor> {
    const meta = unit.meta as TranscriptUnitMeta;
    const before = transcriptStat(meta.path);
    // The two reads must each be stable. Growth between them is safe only
    // if the same file still has the validated prefix and no cached tail is lost.
    const grew = meta.allowGrowth && sameFile(before, meta.stat) && before.size > meta.stat.size;
    if (!grew && !sameRevision(before, meta.stat)) {
      throw new RetryableSourceReadError(meta.path, 'Antigravity transcript changed during indexing');
    }
    const buffer = readStablePrefix(meta.path, before, meta.stat.size);
    if (transcriptDigest(buffer) !== meta.digest) {
      throw new RetryableSourceReadError(meta.path, 'Antigravity transcript changed during indexing');
    }
    const validation = validateTranscriptBuffer(buffer);
    if (!validation.ok) {
      throw new RetryableSourceReadError(meta.path, validation.reason);
    }
    const { records, proof } = projectedRecords({ ...meta, steps: validation.steps }, unit.sessionId, product.name, meta.digest);
    yield* records;
    // A later append must still schedule this session on the next refresh.
    return cursorFor(meta.stat, meta, product.cursorTag, proof);
  }

  function raw(input: RawLookup): RawRecord | null {
    try {
      const path = text(input.session?.jsonl_path);
      const id = text(input.session?.id);
      if (path === null || id === null || !inside(brainRoot, path) || !input.messageUuid.startsWith(`${id}:`)) return null;
      const match = /:L(\d{6})(?::([\w-]+))?$/.exec(input.messageUuid);
      if (match === null) return null;
      const line = readCompleteLines(path)[Number(match[1]) - 1];
      if (line === undefined) return null;
      const suffix = match[2] ?? null;
      let messageText: string | null = null;
      try {
        const step = object(JSON.parse(line));
        if (step?.type === 'USER_INPUT') {
          messageText = userRequestText(step.content);
        } else if (suffix === '1-thinking') {
          messageText = text(step?.thinking);
        } else if (suffix === '2-text') {
          messageText = text(step?.content);
        } else if (suffix === '3-tools' || suffix === 'empty') {
          messageText = null;
        } else {
          messageText = text(step?.content) ?? text(step?.error);
        }
      } catch {
        // Malformed JSON still returns the raw line without parsed messageText.
      }
      return { text: line, totalLength: line.length, offset: 0, limit: line.length, hasMore: false, messageText };
    } catch {
      // The transcript moved or vanished since indexing.
      return null;
    }
  }

  return {
    name: product.name,
    descriptor: { id: product.name, name: product.label, vendor: 'Google', defaultRoot: rootDir, color: product.color },
    indexVersionMarker: product.indexVersionMarker,
    watchTargets: (configuredRoot: string): WatchTarget[] => [
      { kind: 'tree', path: join(configuredRoot, BRAIN_DIR), filter: /^transcript(?:_full)?\.jsonl$/ },
      // Titles and workspaces can update in SQLite without a transcript append.
      { kind: 'file', path: join(configuredRoot, SUMMARY_DB) },
      { kind: 'file', path: join(configuredRoot, `${SUMMARY_DB}-wal`) },
    ],
    discover,
    discoverStandalone,
    parse,
    raw,
  };
}
