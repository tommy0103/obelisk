// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Core's pure parse/discover helpers — node:sqlite-free by construction, so the compiled
// providers can be consumed by the app (better-sqlite3 / a Node without
// node:sqlite). Originally extracted verbatim from db/indexer; it now exposes a
// typed seam while remaining limited to node:fs/path/os.
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, posix, win32 } from 'node:path';

import type { HarnessKind, InventoryIssue } from './providers/types.ts';
import { RetryableSourceReadError } from './providers/source-read-error.ts';
import {
  createZstdFrameDecoder, ZstdFrameScanner, type ZstdFrameDecoder, type ZstdFrameScan,
} from './vendor/dsh-zstd.ts';

const CLAUDE_DIR = join(homedir(), '.claude');
const CODEX_DIR = join(homedir(), '.codex');
const PROJECTS_DIR = join(CLAUDE_DIR, 'projects');
const CODEX_SESSIONS_DIR = join(CODEX_DIR, 'sessions');
const TEXT_LIMIT = 10000;

type JsonRecord = Record<string, any>;
type JsonValue = any;

function sourceInventoryIssue(path: string, error: unknown): InventoryIssue {
  return { path, error: error instanceof Error ? error.message : String(error) };
}

type DiscoveryIssueHandler = (issue: InventoryIssue) => void;

export interface ClaudeJsonlFile {
  path: string;
  sessionId: string;
  project: string;
  isSubagent: boolean;
  agentId?: string;
  workflowRunId?: string;
  source?: 'claude';
}

export interface CodexJsonlFile {
  path: string;
  source: 'codex';
}

interface CodexLineRecord {
  lineNum: number;
  obj: JsonRecord;
}

/**
 * Slice a string to `limit` UTF-16 code units without leaving half of a surrogate pair at the cut.
 * A lone surrogate has no UTF-8 form, so every store that persists the text rewrites it (SQLite
 * writes U+FFFD) and the record no longer matches what the provider emitted — which ADR-0007
 * forbids. Rare, but it is exactly what a limit that lands on an emoji produces.
 */
function sliceText(s: string, limit: number): string {
  if (s.length <= limit) return s;
  const boundary = s.charCodeAt(limit - 1);
  const splitsPair = boundary >= 0xd800 && boundary <= 0xdbff;
  return s.slice(0, splitsPair ? limit - 1 : limit);
}

// The limit every adapter applies to the text it emits. TEXT_LIMIT is the default and is what
// the Obelisk index is built with; the app and the skill docs describe indexed text by it.
let textLimit: number = TEXT_LIMIT;
const textLimitStorage = new AsyncLocalStorage<number>();

function assertValidTextLimit(limit: number, caller: string): void {
  if (limit !== Infinity && (!Number.isInteger(limit) || limit < 1)) {
    throw new RangeError(`${caller}() limit must be a positive integer or Infinity`);
  }
}

/** The limit adapters currently apply to emitted text, in UTF-16 code units. */
function getTextLimit(): number {
  return textLimitStorage.getStore() ?? textLimit;
}

/**
 * Change the limit adapters apply to emitted text; `Infinity` emits text whole.
 *
 * For a caller that parses transcripts without persisting them to the Obelisk index and needs
 * complete records. The setting is process-wide. Rows written under a different limit differ
 * from what the provider index markers attest, so a process that persists to the index must
 * keep the default.
 */
function setTextLimit(limit: number): void {
  assertValidTextLimit(limit, 'setTextLimit');
  textLimit = limit;
}

/**
 * Run `fn` with an AsyncLocalStorage-scoped adapter text limit (e.g. `Infinity`
 * for lossless USF extraction) without mutating process-wide `textLimit` or
 * interfering with concurrent indexing tasks.
 */
function withTextLimit<T>(limit: number, fn: () => T): T {
  assertValidTextLimit(limit, 'withTextLimit');
  return textLimitStorage.run(limit, fn);
}

function trunc(s: any, limit = getTextLimit()): any {
  return typeof s === 'string' ? sliceText(s, limit) : s;
}

function truncJson(obj: JsonValue, limit = getTextLimit()): string | null {
  if (obj === null || obj === undefined) return null;
  const walk = (v: JsonValue): JsonValue => {
    if (typeof v === 'string') return v.length > limit ? sliceText(v, limit) + '...[truncated]' : v;
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === 'object' && v !== null) {
      const out: JsonRecord = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(obj));
}

function extractText(content: JsonValue, limit = getTextLimit()): string | null {
  if (typeof content === 'string') return trunc(content, limit);
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const b of content) {
    if (b.type === 'text' && b.text) parts.push(b.text);
    else if (b.type === 'thinking' && b.thinking) parts.push(b.thinking);
  }
  return parts.length ? trunc(parts.join('\n'), limit) : null;
}

function extractContentType(content: JsonValue): string {
  if (typeof content === 'string') return 'text';
  if (!Array.isArray(content) || !content.length) return 'unknown';
  const types = new Set<string>();
  let sawUnknown = false;
  for (const b of content) {
    if (!b || typeof b !== 'object') { sawUnknown = true; continue; }
    if (b.type === 'text') types.add('text');
    else if (b.type === 'thinking') types.add('thinking');
    else if (b.type === 'tool_use') types.add('tool_use');
    else if (b.type === 'tool_result') types.add('tool_result');
    else sawUnknown = true;
  }
  return !sawUnknown && types.size === 1 ? [...types][0] : 'unknown';
}

// The wrappers Claude Code puts around what it writes under the user role.
const COMMAND_ENVELOPE_RE = /^\s*(?:<command-name>[^<]+<\/command-name>|<local-command(?:\b|-))/;
const REMINDER_ENVELOPE_RE = /^\s*<system-reminder\b/;
const NOTIFICATION_ENVELOPE_RE = /^\s*<task-notification\b/;
// The whole text of the line Claude Code writes when the person stops a response. Current
// versions also name the stopped response in `interruptedMessageId`; older ones have only the text.
const INTERRUPTION_MARKER_RE = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;
const SKILL_INSTRUCTIONS_RE =/^\s*Base directory for this skill(?:\s*:|\s*\r?\n)/;

function isSkillInstructions(text: unknown): boolean {
  return typeof text === 'string' && SKILL_INSTRUCTIONS_RE.test(text);
}

/** What the harness wrote here, or null when nothing says the harness wrote it. */
function extractHarnessKind(record: JsonRecord, text: string | null = extractText(record?.message?.content, TEXT_LIMIT)): HarnessKind | null {
  // Written under the user role: the summary that replaces compacted history, and the marker
  // left where a response was interrupted. Neither is something the person submitted.
  if (record?.isCompactSummary === true) return 'compaction';
  if (typeof record?.interruptedMessageId === 'string') return 'interruption';
  if (typeof text === 'string') {
    if (INTERRUPTION_MARKER_RE.test(text)) return 'interruption';
    if (COMMAND_ENVELOPE_RE.test(text)) return 'command';
    if (REMINDER_ENVELOPE_RE.test(text)) return 'reminder';
    if (NOTIFICATION_ENVELOPE_RE.test(text)) return 'notification';
  }
  if (record?.isMeta === true || record?.message?.isMeta === true) return isSkillInstructions(text) ? 'skill' : 'other';
  return null;
}

function extractMessageIsMeta(record: JsonRecord, text: string | null = extractText(record?.message?.content, TEXT_LIMIT)): 0 | 1 {
  return extractHarnessKind(record, text) === null ? 0 : 1;
}

function filePath(name: string, input: JsonRecord | null | undefined): string | null {
  if (!input) return null;
  return ['Read', 'Edit', 'Write', 'NotebookEdit'].includes(name) ? (input.file_path || null) : null;
}

const WIN_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WIN_DRIVE_REL_RE = /^([a-zA-Z]):(?![\\/])(.*)$/;

export function resolveToolPath(rawPath: string, baseCwd: string | null): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (WIN_DRIVE_ABS_RE.test(trimmed) || trimmed.startsWith('\\\\')) {
    return win32.normalize(trimmed);
  }
  if (trimmed.startsWith('/')) {
    return posix.normalize(trimmed);
  }
  const driveRel = WIN_DRIVE_REL_RE.exec(trimmed);
  if (driveRel !== null) {
    if (!baseCwd || !WIN_DRIVE_ABS_RE.test(baseCwd)) return null;
    if (baseCwd[0]!.toUpperCase() !== driveRel[1]!.toUpperCase()) return null;
    const relRest = driveRel[2]!.trim();
    return relRest ? win32.resolve(baseCwd, relRest) : win32.normalize(baseCwd);
  }
  if (baseCwd) {
    if (WIN_DRIVE_ABS_RE.test(baseCwd) || baseCwd.startsWith('\\\\')) {
      return win32.resolve(baseCwd, trimmed);
    }
    if (baseCwd.startsWith('/')) {
      return posix.resolve(baseCwd, trimmed);
    }
    if (baseCwd.startsWith('\\')) {
      return posix.resolve(baseCwd.replace(/\\/g, '/'), trimmed);
    }
  }
  return trimmed.includes('\\') ? win32.normalize(trimmed) : posix.normalize(trimmed);
}

function isDir(p: string): boolean { try { return statSync(p).isDirectory(); } catch { return false; } }

interface ReadLinesOptions {
  start?: number;
  onBytesRead?: (bytes: number) => void;
  /** The chunk is only valid for the duration of the callback. */
  onChunk?: (chunk: Buffer) => void;
}

interface LineSplitter {
  /** Feed the next plaintext bytes; returns false once the callback asked to stop. */
  push(chunk: Buffer): boolean;
  /** Deliver an unterminated tail, if any. */
  end(): void;
}

/**
 * Split a plaintext byte stream into lines. `offset` tracks absolute plaintext
 * offsets so a resumed read reports the same `endOffset` values.
 */
function createLineSplitter(
  callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
  offset = 0,
): LineSplitter {
  // A line that spans chunks keeps its pieces and joins them once, when it ends:
  // re-concatenating the accumulated prefix on every chunk is quadratic in the
  // line length, which a transcript can make as large as the artifact.
  let pieces: Buffer[] = [];
  let pieceBytes = 0;
  let consumed = offset;
  return {
    push(chunk: Buffer): boolean {
      let start = 0;
      for (;;) {
        const newline = chunk.indexOf(0x0a, start);
        if (newline < 0) {
          if (start < chunk.length) {
            // `chunk` is reused by the next read; retain an owned copy so a line
            // spanning chunks is never overwritten before it is completed.
            const rest = Buffer.from(chunk.subarray(start));
            pieces.push(rest);
            pieceBytes += rest.length;
            consumed += rest.length;
          }
          return true;
        }
        const segment = chunk.subarray(start, newline);
        let lineBytes: Buffer = segment;
        if (pieceBytes > 0) {
          if (segment.length > 0) {
            pieces.push(segment);
            pieceBytes += segment.length;
          }
          lineBytes = Buffer.concat(pieces, pieceBytes);
        }
        const line = lineBytes.toString('utf8');
        pieces = [];
        pieceBytes = 0;
        consumed += segment.length + 1;
        start = newline + 1;
        if (line && callback(line, true, consumed) === false) return false;
      }
    },
    end(): void {
      // `terminated: false` — the final chunk had no trailing newline, so this
      // tail may still be growing (or may simply be an unterminated last line;
      // the caller cannot tell, and must decide what that means).
      if (pieceBytes > 0) callback(Buffer.concat(pieces, pieceBytes).toString('utf8'), false);
    },
  };
}

function readLines(
  filePath: string,
  callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
  { start = 0, onBytesRead, onChunk }: ReadLinesOptions = {},
): void {
  const fd = openSync(filePath, 'r');
  const bufSize = 64 * 1024;
  const buf = Buffer.alloc(bufSize);
  const splitter = createLineSplitter(callback, start);
  let bytesRead;
  let position = start;
  try {
    while ((bytesRead = readSync(fd, buf, 0, bufSize, position)) > 0) {
      onBytesRead?.(bytesRead);
      position += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      onChunk?.(chunk);
      if (!splitter.push(chunk)) return;
    }
    splitter.end();
  } finally {
    closeSync(fd);
  }
}

/**
 * Generator counterpart to `readLines`: reads 64 KiB chunks and yields lines
 * without buffering the full file in memory.
 */
function* readLinesIter(
  filePath: string,
  { start = 0, onBytesRead, onChunk }: ReadLinesOptions = {},
): Generator<{ line: string; terminated: boolean; endOffset?: number }> {
  const fd = openSync(filePath, 'r');
  const bufSize = 64 * 1024;
  const buf = Buffer.allocUnsafe(bufSize);
  const chunkLines: { line: string; terminated: boolean; endOffset?: number }[] = [];
  const splitter = createLineSplitter((line, terminated, endOffset) => {
    chunkLines.push({ line, terminated, endOffset });
  }, start);
  let bytesRead: number;
  let position = start;
  try {
    while ((bytesRead = readSync(fd, buf, 0, bufSize, position)) > 0) {
      onBytesRead?.(bytesRead);
      position += bytesRead;
      const chunk = buf.subarray(0, bytesRead);
      onChunk?.(chunk);
      splitter.push(chunk);
      for (const item of chunkLines) yield item;
      chunkLines.length = 0;
    }
    splitter.end();
    for (const item of chunkLines) yield item;
    chunkLines.length = 0;
  } finally {
    closeSync(fd);
  }
}

function isCodexCompressedPath(path: string): boolean {
  return path.endsWith('.jsonl.zst');
}

function isCodexTranscriptPath(path: string): boolean {
  return path.endsWith('.jsonl') || isCodexCompressedPath(path);
}

const ZSTD_SCAN_WINDOW = 1024 * 1024;
const ZSTD_DECODE_SLICE = 1024 * 1024;

/**
 * Buffers one read borrows for its lifetime. A read holds them exclusively, so a
 * callback that starts another read gets its own — sharing them across nested
 * reads would let the inner read overwrite the outer one's output.
 */
interface ZstdWorkspace {
  decoder: ZstdFrameDecoder;
  scanWindow: Buffer;
  slice: Buffer;
}

// Reuse across sequential reads: a fresh 1 MiB allocation per artifact leaves
// GC-dependent external memory behind, which is most of the resident set when a
// tree holds hundreds of archives. This assumes one read at a time per module
// instance: readers are synchronous and a worker thread gets its own copy, and a
// read started inside another read's callback borrows a fresh workspace instead
// of this one.
//
// The decoder is reused only after a reset. A frame range that no longer matches
// the file — the file was rewritten after the scan — can end mid-frame without an
// error, and a handle left in that state corrupts the next artifact it decodes,
// which is not the file that caused it.
let idleWorkspace: ZstdWorkspace | null = null;

function borrowWorkspace(): ZstdWorkspace {
  const idle = idleWorkspace;
  idleWorkspace = null;
  if (idle !== null) return idle;
  return {
    decoder: createZstdFrameDecoder(),
    scanWindow: Buffer.allocUnsafe(ZSTD_SCAN_WINDOW),
    slice: Buffer.allocUnsafe(ZSTD_DECODE_SLICE),
  };
}

function releaseWorkspace(workspace: ZstdWorkspace, reusable: boolean): void {
  if (reusable) {
    // Discard any partly decoded frame, so the next read starts at a boundary.
    try {
      workspace.decoder.reset();
    } catch {
      reusable = false;
    }
  }
  if (!reusable) workspace.decoder.close();
  else if (idleWorkspace === null) idleWorkspace = workspace;
  else workspace.decoder.close();
}

/** Structurally scan an open artifact without decoding it. */
function scanZstdFile(fd: number, workspace: ZstdWorkspace, onBytesRead?: (bytes: number) => void): ZstdFrameScan {
  const scanner = new ZstdFrameScanner();
  const window = workspace.scanWindow;
  let position = 0;
  for (;;) {
    const bytes = readSync(fd, window, 0, window.length, position);
    if (bytes === 0) break;
    onBytesRead?.(bytes);
    position += bytes;
    scanner.push(bytes === window.length ? window : window.subarray(0, bytes));
  }
  return scanner.finish();
}

interface ZstdReadOptions {
  /** Called with the opened descriptor's identity; throw to reject the handle. */
  verifyFd?: (identity: { dev: bigint; ino: bigint; size: bigint; birthtimeNs: bigint }) => void;
  /**
   * Reports bytes actually read from the artifact. One read scans and then
   * decodes, so a caller summing this sees the artifact's size twice per pass,
   * not once.
   */
  onBytesRead?: (bytes: number) => void;
  onDecodedChunk?: (bytes: Buffer) => void;
}

/**
 * Read a concatenated-frame artifact line by line with bounded memory. The whole
 * artifact is scanned and decoded before the read returns, so damage anywhere in
 * it fails the read; a callback returning false stops delivery, not validation.
 */
function readZstdLines(
  filePath: string,
  callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
  { verifyFd, onBytesRead, onDecodedChunk }: ZstdReadOptions = {},
): void {
  const fd = openSync(filePath, 'r');
  let workspace: ZstdWorkspace | null = null;
  let reusable = true;
  try {
    // The descriptor identity lets a caller reject a handle that is not the file it
    // meant to read; the version fields below catch the same file being rewritten
    // while it is read. Without them a caller that classifies one archive from two
    // parts of its content — discovery keeps the first session identity and the
    // guardian marker separately — can publish a combination that never existed.
    const opened = fstatSync(fd, { bigint: true });
    verifyFd?.(opened);
    workspace = borrowWorkspace();
    const scan = scanZstdFile(fd, workspace, onBytesRead);
    const incomplete = new Error('Incomplete Zstandard Codex rollout');
    if (scan.tornStart !== undefined || scan.frames.length === 0) throw incomplete;
    const splitter = createLineSplitter(callback);
    const slice = workspace.slice;
    let delivering = true;
    const read = (offset: number, length: number): Buffer => {
      const bytes = readSync(fd, slice, 0, Math.min(length, slice.length), offset);
      // A short read only means this read was short; EOF before a scanned range
      // ends is truncation, not a frame-validation failure.
      if (bytes === 0) throw incomplete;
      onBytesRead?.(bytes);
      return slice.subarray(0, bytes);
    };
    try {
      for (const frame of scan.frames) {
        workspace.decoder.streamFrame(frame, read, (chunk) => {
          onDecodedChunk?.(chunk);
          if (delivering) delivering = splitter.push(chunk);
        });
      }
    } catch (error) {
      reusable = false;
      throw error;
    }
    if (delivering) splitter.end();
    const after = fstatSync(fd, { bigint: true });
    if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
      // Transient, not malformed: the indexers keep the unit and reuse their bounded
      // inventory backoff instead of dropping the artifact or rewriting its cursor.
      throw new RetryableSourceReadError(filePath, 'Artifact changed while it was being read');
    }
  } finally {
    try {
      if (workspace !== null) releaseWorkspace(workspace, reusable);
    } finally {
      closeSync(fd);
    }
  }
}

function readCodexBufferLines(
  data: Buffer,
  callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
): void {
  let lineStart = 0;

  while (true) {
    const newline = data.indexOf(0x0a, lineStart);
    if (newline < 0) break;

    const line = data.toString('utf8', lineStart, newline);
    lineStart = newline + 1;

    if (line && callback(line, true, lineStart) === false) return;
  }

  if (lineStart < data.length) {
    callback(data.toString('utf8', lineStart), false);
  }
}

function readCodexLines(
  filePath: string,
  callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
  zstdOptions?: ZstdReadOptions,
): void {
  if (isCodexCompressedPath(filePath)) {
    readZstdLines(filePath, callback, zstdOptions);
    return;
  }
  readLines(filePath, callback);
}

function legacyProjectPathFromSlug(project: string | null | undefined): string | null {
  if (!project) return null;
  return '/' + project.replace(/-/g, '/').replace(/^\//, '');
}

function normalizeObservedCwd(cwd: unknown): string | null {
  if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) return null;
  return normalize(cwd);
}

// Canonical message timestamps are YYYY-MM-DDTHH:mm:ss.sssZ, the one shape
// whose text order is chronological; the query layer's indexed lookups,
// time-range filters, and session bounds all compare timestamps as text.
// Only zone-carrying ISO strings have an unambiguous UTC reading — Date.parse
// treats a zone-less string as local time while SQLite's date functions treat
// it as UTC — so zone-less or unparseable values pass through verbatim instead
// of being silently shifted.
const ISO_ZONED_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;

function normalizeTranscriptTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') return null;
  if (!ISO_ZONED_TIMESTAMP_RE.test(value)) return value;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : new Date(ms).toISOString();
}

function projectSlugFromPath(projectPath: string | null): string | null {
  const normalized = normalizeObservedCwd(projectPath);
  if (!normalized) return null;
  return '-' + normalized.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '-');
}

function inferProjectPath(project: string | null | undefined, observedCwds: unknown[] = []): string | null {
  const byPath = new Map<string, { path: string; count: number; first: number }>();
  for (const cwd of observedCwds) {
    const normalized = normalizeObservedCwd(cwd);
    if (!normalized) continue;
    const current = byPath.get(normalized) || { path: normalized, count: 0, first: byPath.size };
    current.count++;
    byPath.set(normalized, current);
  }
  const best = [...byPath.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0];
  return best?.path || legacyProjectPathFromSlug(project);
}

function discoverJsonlFiles(
  projectsDir = PROJECTS_DIR,
  reportIssue?: DiscoveryIssueHandler,
): ClaudeJsonlFile[] {
  const files: ClaudeJsonlFile[] = [];
  if (!existsSync(projectsDir)) return files;
  let projects;
  try { projects = readdirSync(projectsDir); } catch (error) { reportIssue?.(sourceInventoryIssue(projectsDir, error)); return files; }
  for (const proj of projects) {
    const projPath = join(projectsDir, proj);
    if (!isDir(projPath)) continue;
    let entries;
    try { entries = readdirSync(projPath, { withFileTypes: true }); } catch (error) { reportIssue?.(sourceInventoryIssue(projPath, error)); continue; }
    for (const { name: f } of entries) {
      if (f.endsWith('.jsonl'))
        files.push({ path: join(projPath, f), sessionId: f.slice(0, -6), project: proj, isSubagent: false });
    }
    for (const entry of entries) {
      // A regular file cannot hold subagents/; skip the stat.
      if (entry.isFile()) continue;
      const sd = entry.name;
      const saDir = join(projPath, sd, 'subagents');
      if (!isDir(saDir)) continue;
      let saEntries;
      try { saEntries = readdirSync(saDir); } catch (error) { reportIssue?.(sourceInventoryIssue(saDir, error)); continue; }
      for (const sf of saEntries) {
        if (sf.endsWith('.jsonl'))
          files.push({ path: join(saDir, sf), sessionId: sd, project: proj, isSubagent: true, agentId: sf.slice(0, -6) });
      }
      const wfRoot = join(saDir, 'workflows');
      if (!isDir(wfRoot)) continue;
      let wfDirs;
      try { wfDirs = readdirSync(wfRoot); } catch (error) { reportIssue?.(sourceInventoryIssue(wfRoot, error)); continue; }
      for (const wfDir of wfDirs) {
        const wfPath = join(wfRoot, wfDir);
        if (!isDir(wfPath)) continue;
        let wfEntries;
        try { wfEntries = readdirSync(wfPath); } catch (error) { reportIssue?.(sourceInventoryIssue(wfPath, error)); continue; }
        for (const wf of wfEntries) {
          if (wf.endsWith('.jsonl'))
            files.push({ path: join(wfPath, wf), sessionId: sd, project: proj, isSubagent: true, agentId: wf.slice(0, -6), workflowRunId: wfDir });
        }
      }
    }
  }
  return files;
}

function discoverCodexJsonlFiles(
  sessionsDir = CODEX_SESSIONS_DIR,
  reportIssue?: DiscoveryIssueHandler,
): CodexJsonlFile[] {
  const files: CodexJsonlFile[] = [];
  if (!existsSync(sessionsDir)) return files;
  const walk = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) { reportIssue?.(sourceInventoryIssue(dir, error)); return; }
    const plainNames = new Set(
      entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => entry.name),
    );

    for (const entry of entries) {
      const fp = join(dir, entry.name);

      if (entry.isDirectory()) {
        walk(fp);
        continue;
      }

      if (!entry.isFile() || !isCodexTranscriptPath(entry.name)) continue;

      if (
        isCodexCompressedPath(entry.name)
        && plainNames.has(entry.name.slice(0, -'.zst'.length))
      ) {
        continue;
      }

      files.push({ path: fp, source: 'codex' });
    }
  };
  walk(sessionsDir);
  return files;
}

function codexDbId(id: unknown, rootScope: string | null = null): string | null {
  if (!id) return null;
  const raw = String(id).replace(/^codex:/, '');
  return rootScope ? `codex:${rootScope}:${raw}` : `codex:${raw}`;
}

function codexRawId(id: unknown): string | null {
  return id ? String(id).replace(/^codex:/, '') : null;
}

function codexLineUuid(threadId: unknown, lineNum: number, rootScope: string | null = null): string {
  const raw = codexRawId(threadId);
  const line = String(lineNum).padStart(6, '0');
  return rootScope ? `codex:${rootScope}:${raw}:${line}` : `codex:${raw}:${line}`;
}

function codexCallId(threadId: unknown, callId: unknown, rootScope: string | null = null): string | null {
  if (!threadId || !callId) return null;
  const raw = codexRawId(threadId);
  const cleanCall = String(callId).replace(/^codex:/, '');
  return rootScope ? `codex:${rootScope}:${raw}:${cleanCall}` : `codex:${raw}:${cleanCall}`;
}

function tryRealpath(path: string): string | null {
  try { return realpathSync(path); } catch { return null; }
}

function codexParentThreadId(meta: JsonRecord): string | null {
  const subagent = meta?.source?.subagent;
  // A fork records shared history. User forks (including attached chats)
  // own their session. Keep the legacy fork-only fallback for ambiguous
  // rollouts, and prefer explicit agent evidence even with a synthetic ID.
  const userFork = !subagent && meta?.thread_source !== 'subagent'
    && (meta?.attached_thread === true || meta?.thread_source === 'user'
      || meta?.thread_source === 'tui_side_chat'
      || (typeof meta?.id === 'string' && meta.session_id === meta.id)
      || meta?.source === 'vscode' || meta?.source === 'cli');
  const rawParent = subagent?.thread_spawn?.parent_thread_id
    ?? subagent?.parent_thread_id
    ?? (userFork ? null : meta?.forked_from_id)
    ?? null;
  return typeof rawParent === 'string' && rawParent.trim().length > 0
    ? codexRawId(rawParent.trim())
    : null;
}

// Legacy guardian threads surface as records from the internal auto-review
// model rather than as explicit subagent metadata.
const CODEX_AUTO_REVIEW_MODEL = 'codex-auto-review';

function codexIsGuardianThread(meta: JsonRecord, records: CodexLineRecord[] = []): boolean {
  const subagent = meta?.source?.subagent;
  if (subagent?.other === 'guardian') return true;
  if (meta?.thread_source !== 'subagent') return false;
  return records.some(({ obj }) => obj?.payload?.model === CODEX_AUTO_REVIEW_MODEL || obj?.model === CODEX_AUTO_REVIEW_MODEL);
}

export interface CodexRolloutInfo {
  /** First `session_meta` payload carrying a thread id. */
  meta: JsonRecord | null;
  /** Legacy guardian classification, by the rules of `codexIsGuardianThread`. */
  guardian: { threadRawId: string; lineNum: number } | null;
}

/**
 * Read one rollout once, reporting its session identity and its legacy guardian
 * classification. The two are not interchangeable: a file can open with a subagent
 * meta, rewrite the meta later, and only then show the auto-review model, so the
 * identity of the guardian is the last meta the classifier accepted.
 */
function readCodexRolloutInfo(filePath: string, zstdOptions?: ZstdReadOptions): CodexRolloutInfo {
  let meta: JsonRecord | null = null;
  let guardianMeta: CodexLineRecord | null = null;
  let sawAutoReviewModel = false;
  let guardian = false;
  let lineNum = 0;
  readCodexLines(filePath, (line) => {
    lineNum++;
    let obj: JsonRecord;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (meta === null && obj?.type === 'session_meta' && obj.payload?.id) {
      meta = obj.payload;
    }
    sawAutoReviewModel ||= obj?.payload?.model === CODEX_AUTO_REVIEW_MODEL
      || obj?.model === CODEX_AUTO_REVIEW_MODEL;
    if (obj?.type === 'session_meta' && obj.payload?.id) {
      guardianMeta = { lineNum, obj };
      if (obj.payload?.source?.subagent?.other === 'guardian') {
        guardian = true;
        return false;
      }
      if (obj.payload?.thread_source !== 'subagent') return false;
    }
    if (guardianMeta && sawAutoReviewModel) {
      guardian = true;
      return false;
    }
  }, zstdOptions);
  const captured = guardianMeta as CodexLineRecord | null;
  const payload = captured?.obj?.payload;
  const threadRawId = guardian && payload ? codexRawId(payload.id) : null;
  return {
    meta,
    // `lineNum` is where classification stopped, not the line of the meta the
    // classifier kept: a rewrite followed by the auto-review record stops later.
    guardian: threadRawId ? { threadRawId, lineNum } : null,
  };
}

function codexAgentNickname(meta: JsonRecord): string | null {
  return meta?.agent_nickname
    || meta?.source?.subagent?.thread_spawn?.agent_nickname
    || null;
}

function codexAgentRole(meta: JsonRecord): string | null {
  return meta?.agent_role
    || meta?.source?.subagent?.thread_spawn?.agent_role
    || null;
}

function codexAgentPath(meta: JsonRecord): string | null {
  const path = meta?.agent_path ?? meta?.source?.subagent?.thread_spawn?.agent_path;
  return typeof path === 'string' && path.length > 0 ? path : null;
}

function codexSpawnDepth(meta: JsonRecord): number | null {
  const depth = meta?.source?.subagent?.thread_spawn?.depth;
  return typeof depth === 'number' && Number.isSafeInteger(depth) && depth >= 0 ? depth : null;
}

function parseCodexJsonInput(value: JsonValue): JsonValue {
  if (value === null || value === undefined || value === '') return {};
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

interface CodexUsage {
  inputTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  totalSignature: string | null;
}

function finiteNonNegToken(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The usage columns of a message or summary record. */
export interface UsageFields {
  input_tokens: number | null;
  cached_tokens?: number;
  output_tokens: number | null;
  reasoning_tokens?: number;
}

/**
 * Usage columns from totals the provider has already normalized, plus the raw
 * counts of what is inside them: `cached` of the input, `reasoning` of the
 * output. A count the source does not carry stays absent, which means unknown.
 * Several harnesses write 0 when the model reported no reasoning count, so a 0
 * beside recorded thinking is unknown too.
 */
export function usageFieldsOf({ input, cached, output, reasoning, hasThinking }: {
  input: number | null;
  cached: unknown;
  output: number | null;
  reasoning: unknown;
  hasThinking: boolean;
}): UsageFields {
  const cachedTokens = input === null ? null : finiteNonNegToken(cached);
  const reasoningTokens = output === null || (reasoning === 0 && hasThinking) ? null : finiteNonNegToken(reasoning);
  return {
    input_tokens: input,
    ...(cachedTokens === null ? {} : { cached_tokens: Math.min(cachedTokens, input!) }),
    output_tokens: output,
    ...(reasoningTokens === null ? {} : { reasoning_tokens: Math.min(reasoningTokens, output!) }),
  };
}

function codexUsage(payload: JsonRecord): CodexUsage {
  const info = isPlainRecord(payload?.info) ? payload.info : null;
  const includesReasoning = info?.last_usage_includes_reasoning !== false;
  const total = isPlainRecord(info?.total_token_usage)
    ? info!.total_token_usage
    : isPlainRecord(payload?.total_token_usage)
      ? payload.total_token_usage
      : null;
  const usage = isPlainRecord(info?.last_token_usage)
    ? info!.last_token_usage
    : isPlainRecord(payload?.last_token_usage)
      ? payload.last_token_usage
      : total;

  const totalRawOut = finiteNonNegToken(total?.output_tokens);
  const totalRawRea = finiteNonNegToken(total?.reasoning_output_tokens ?? total?.reasoning_tokens);
  const totalInputTokens = finiteNonNegToken(total?.input_tokens);
  const totalOutputTokens = totalRawOut !== null
    ? (!includesReasoning && totalRawRea !== null ? totalRawOut + totalRawRea : totalRawOut)
    : null;
  const totalSignature = total && (
    total.input_tokens !== undefined
    || total.output_tokens !== undefined
    || total.total_tokens !== undefined
  )
    ? `${String(total.input_tokens ?? '')}:${String(total.cached_input_tokens ?? '')}:${String(total.output_tokens ?? '')}:${String(total.reasoning_output_tokens ?? '')}:${String(total.total_tokens ?? '')}`
    : null;

  if (!usage) {
    return {
      inputTokens: null,
      cachedTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalInputTokens,
      totalOutputTokens,
      totalSignature,
    };
  }
  const rawInput = finiteNonNegToken(usage.input_tokens);
  const rawCached = finiteNonNegToken(usage.cached_input_tokens ?? usage.cached_tokens);
  const inputTokens = rawInput ?? rawCached;
  const cachedTokens = rawCached !== null && inputTokens !== null ? Math.min(rawCached, inputTokens) : rawCached;

  const rawOutput = finiteNonNegToken(usage.output_tokens);
  const rawReasoning = finiteNonNegToken(usage.reasoning_output_tokens ?? usage.reasoning_tokens);
  const outputTokens = rawOutput !== null
    ? (!includesReasoning && rawReasoning !== null ? rawOutput + rawReasoning : rawOutput)
    : rawReasoning;
  const reasoningTokens = rawReasoning !== null && outputTokens !== null
    ? Math.min(rawReasoning, outputTokens)
    : rawReasoning;

  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    reasoningTokens,
    totalInputTokens,
    totalOutputTokens,
    totalSignature,
  };
}

function isPlainRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codexReasoningText(payload: JsonRecord): string | null {
  const extractBlocks = (blocks: unknown): string[] => {
    if (!Array.isArray(blocks)) return [];
    const out: string[] = [];
    for (const item of blocks) {
      const text = typeof item === 'string'
        ? item
        : isPlainRecord(item) && typeof item.text === 'string'
          ? item.text
          : null;
      if (text !== null && text.trim().length > 0) out.push(text);
    }
    return out;
  };
  const contentParts = extractBlocks(payload?.content);
  if (contentParts.length > 0) return contentParts.join('\n\n');
  const summaryParts = extractBlocks(payload?.summary);
  return summaryParts.length > 0 ? summaryParts.join('\n\n') : null;
}

function codexEventText(payload: JsonRecord): string | null {
  if (typeof payload?.message === 'string') return payload.message;
  if (Array.isArray(payload?.text_elements) && payload.text_elements.length) {
    const parts = payload.text_elements.map((item: JsonValue) => typeof item === 'string' ? item : item?.text).filter(Boolean);
    if (parts.length) return parts.join('\n');
  }
  if (typeof payload?.text === 'string') return payload.text;
  return null;
}

function codexMessagePayloadText(payload: JsonRecord, separator = '\n'): string | null {
  if (!Array.isArray(payload?.content)) return null;
  const parts: string[] = [];
  for (let index = 0; index < payload.content.length; index++) {
    const block = payload.content[index];
    const image = payload.content[index + 1];
    const close = payload.content[index + 2];
    if (
      block?.type === 'input_text'
      && typeof block.text === 'string'
      && block.text.trim() === '<image>'
      && image?.type === 'input_image'
      && close?.type === 'input_text'
      && typeof close.text === 'string'
      && close.text.trim() === '</image>'
    ) {
      index += 2;
      continue;
    }
    if (typeof block?.text === 'string') parts.push(block.text);
  }
  return parts.length ? parts.join(separator) : null;
}

function codexVisibleMessageKey(role: unknown, text: unknown): string {
  return `${role || ''}\u0000${text || ''}`;
}

function codexToolInput(payload: JsonRecord): JsonValue {
  if (payload?.type === 'custom_tool_call') return parseCodexJsonInput(payload.input);
  if (payload?.type === 'tool_search_call') return parseCodexJsonInput(payload.arguments);
  if (payload?.type === 'web_search_call') return { action: payload.action || null };
  return parseCodexJsonInput(payload?.arguments);
}

function codexToolOutput(payload: JsonRecord): string | null {
  if (typeof payload?.output === 'string') return payload.output;
  if (payload?.output !== undefined) return JSON.stringify(payload.output);
  if (payload?.tools !== undefined) return JSON.stringify(payload.tools);
  if (payload?.execution !== undefined) return JSON.stringify(payload.execution);
  return null;
}

const CODEX_TOOL_HEADER_RE = /^(?:Script (?:completed|failed|terminated|running with cell ID [^\r\n]*)|Chunk ID: [^\r\n]*|Exit code: -?\d+|Wall time: [^\r\n]*)\r?\n(?:[A-Z][^\r\n]*\r?\n){0,5}?Output:(?:\r?\n|$)/;
const CODEX_HEADER_EXIT_CODE_RE = /^(?:Process exited with code|Exit code:) (-?\d+)\r?$/m;
const CODEX_HEADER_FAILED_RE = /^Script (?:failed|terminated)\r?\n/;
const CODEX_INPUT_TEXT_ARRAY_RE = /^\s*\[\s*\{\s*"type"\s*:\s*"input_text"/;
const ANTIGRAVITY_STAMPS_RE = /^(?:(?:Created|Completed) At: [^\r\n]*(?:\r?\n|$))+(?:Duration: [^\r\n]*(?:\r?\n|$))?/;
const ANTIGRAVITY_CMD_EXIT_RE = /^Command exited with code (-?\d+)\.\s*(?:\r?\n+(?:Command output:(?:\r?\n|$)|No output from the command\.)|$)/;

function parseSafeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

function firstCodexInputTextBlock(raw: string): string | null {
  if (!CODEX_INPUT_TEXT_ARRAY_RE.test(raw)) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed[0] && typeof parsed[0] === 'object') {
      const first = parsed[0] as Record<string, unknown>;
      if (first.type === 'input_text' && typeof first.text === 'string') return first.text;
    }
  } catch {
    // Truncated input_text array: extract only the opening text string safely.
    const match = /^\s*\[\s*\{\s*"type"\s*:\s*"input_text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw);
    if (match?.[1] !== undefined) {
      try {
        const decoded: unknown = JSON.parse(`"${match[1]}"`);
        if (typeof decoded === 'string') return decoded;
      } catch { /* fall through */ }
    }
  }
  return null;
}

/**
 * Detect non-zero exit codes or explicit script failure in Codex's anchored
 * tool-output harness envelopes without matching arbitrary command stdout.
 */
function codexToolResultFailed(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const candidate = firstCodexInputTextBlock(raw) ?? raw;
  const header = CODEX_TOOL_HEADER_RE.exec(candidate);
  if (header !== null) {
    if (CODEX_HEADER_FAILED_RE.test(header[0])) return true;
    const codeMatch = CODEX_HEADER_EXIT_CODE_RE.exec(header[0]);
    return codeMatch !== null && Number(codeMatch[1]) !== 0;
  }
  const trimmed = candidate.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const meta = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
          ? obj.metadata as Record<string, unknown>
          : null;
        if (typeof obj.output === 'string' && meta !== null) {
          const code = parseSafeInt(meta.exit_code);
          if (code !== undefined) return code !== 0;
        }
      }
    } catch { /* non-JSON output */ }
  }
  return false;
}

/**
 * Detect non-zero exit codes in Antigravity's timestamped `Command exited with
 * code N.` harness wrapper without matching stdout after `Command output:`.
 */
function antigravityToolResultFailed(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  const stamps = ANTIGRAVITY_STAMPS_RE.exec(raw);
  if (stamps === null) return false;
  const body = raw.slice(stamps[0].length);
  const cmd = ANTIGRAVITY_CMD_EXIT_RE.exec(body);
  return cmd !== null && Number(cmd[1]) !== 0;
}

/**
 * Detect non-zero exit codes or explicit error fields in Hermes JSON tool
 * results (`exit_code`, `exit_status`, `success: false`, or non-empty `error`).
 */
function hermesToolResultFailed(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    const meta = obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
      ? obj.metadata as Record<string, unknown>
      : obj;
    const code = parseSafeInt(meta.exit_code) ?? parseSafeInt(obj.exit_status);
    if (code !== undefined) return code !== 0;
    if (obj.success === false || obj.is_error === true || obj.isError === true) return true;
    return typeof obj.error === 'string' && obj.error.trim().length > 0;
  } catch {
    return false;
  }
}

const TRANSCRIPT_FILE_FILTER = /\.(?:jsonl(?:\.zstd?)?|json)$/;

export {
  CLAUDE_DIR, CODEX_DIR, TEXT_LIMIT, TRANSCRIPT_FILE_FILTER, getTextLimit, setTextLimit, withTextLimit, sliceText,
  trunc, truncJson, extractText, extractContentType, extractHarnessKind, extractMessageIsMeta, isSkillInstructions, filePath, isDir, readLines, readLinesIter, tryRealpath,
  isCodexCompressedPath, isCodexTranscriptPath, readZstdLines, readCodexBufferLines, readCodexLines,
  normalizeObservedCwd, projectSlugFromPath, inferProjectPath,
  discoverJsonlFiles, discoverCodexJsonlFiles, sourceInventoryIssue, normalizeTranscriptTimestamp,
  codexDbId, codexRawId, codexLineUuid, codexCallId, codexParentThreadId, codexIsGuardianThread,
  readCodexRolloutInfo, codexAgentNickname, codexAgentRole, codexAgentPath, codexSpawnDepth,
  codexUsage, codexReasoningText, codexEventText, codexMessagePayloadText, codexVisibleMessageKey, codexToolInput, codexToolOutput,
  codexToolResultFailed, antigravityToolResultFailed, hermesToolResultFailed,
};
