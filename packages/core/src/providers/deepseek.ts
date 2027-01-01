// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// DeepSeek Harness provider adapter in Core (see docs/adr/0001 and
// docs/adr/0011 for the architecture this file implements, docs/adr/0014 for
// session format multi-version support).
//
// Pure: discovers DeepSeek Harness session trees and parses one tree into a
// canonical record stream. It never touches the Obelisk database.
//
// Source layout ($DSH_HOME/sessions, default ~/.dsh/sessions):
//   <root>/--<normalized-cwd>--/<session-id>/session[.vN].jsonl.zstd   (default)
//   <root>/--<normalized-cwd>--/<session-id>/session[.vN].jsonl        (compression: none)
// Format generations (ADR-0014): v0 is `session.jsonl`, N≥1 is `session.vN`;
// an upstream write-open migrates by publishing a higher generation beside the
// untouched source, so per session directory only the HIGHEST generation is
// canonical. Supported versions: 0–4.
//
// A log is one immutable `SessionHeader` line followed by contiguous
// `SessionEvent` lines ({type, seq, time, data}). The default artifact is a
// concatenation of independent checksummed zstd frames (header frame + one
// frame per append batch); the framing scanner and decoders are vendored from
// DeepSeek Harness (see ../vendor/dsh-zstd.ts) and decode each complete frame,
// tolerating a torn final frame (the durable backend repairs such a tail on
// its own load, so the trailing bytes carry no committed events).
//
// ARCHITECTURE (ADR-0011). One IndexUnit is a whole ROOT SESSION TREE: a root
// session file plus every descendant subagent file, grouped at discovery by
// project-scoped ancestry. The cursor is a checkpoint (`mtime:count` prefix
// for persist's index_state columns, then opaque base64url JSON): ONE record
// per member (ADR-0014 v2 shape) carrying its fast-path gates
// { agentId, headerHash, inode, count, prefixHash } plus the optional facets
// (parent-chain seed, emitted-anchor steps, resolved v2/v3 seed-prefix
// length, PTC parent-callId → anchor map). Parse has two paths:
//
//   FAST PATH — every member satisfies strict preconditions (same member set,
//   same identities, unchanged inodes, non-decreasing counts, and the stored
//   cumulative prefix hash still matches the current committed prefix).
//   Only new frames/lines are decoded; parent chains resume from the
//   checkpointed lastMessageUuid; records emit with countMode 'delta'.
//
//   SNAPSHOT FALLBACK — anything else (member added/removed, replacement,
//   truncation, identity change). The unit first emits delete-session for the
//   root (the cascade is safe: the whole tree is re-emitted by this same
//   unit), then a complete re-parse with countMode 'total'.
//
// Event identity is deterministic from the log content: user messages use
// `<dbId>:u<data.id>`, assistant messages `<dbId>:t<turn>:s<step>:<kind>`,
// where dbId = `deepseek:<encodeURIComponent(id)>:<sha256(cwd)>` (composite
// project-scoped identity, mirroring pi — CONTRIBUTING: session identity must
// not be the source id alone). Upstream persists a step's assistant/message
// before the durable tool/call of the tool it ordered (session-checkpoint
// policy), so a provisional tool_use anchor is only ever followed by the
// canonical row — and the cursor checkpoints which steps already have an
// anchor, so a later-window tool/call never rewrites it.
//
// Packed chunk rows (`text-chunks`/`reasoning-chunks`/`tool-call-chunks`) are
// NOT expanded during projection: their members duplicate the step-final
// assistant/message, which always carries the assembled content.
//
// Format v2/v3 notes (ADR-0014): the v2+ embedded assistant/message `stream`
// is ignored exactly like packed rows. `system/message` (v3) is not indexed —
// v0/v2 system prompts never were either. `surfaceOp` replace semantics are
// deliberately NOT applied: Obelisk indexes the append-only log verbatim so
// pre-compaction history stays searchable (guarded by
// tests/dsh-context-window-plugin.test.mjs); the replacement row simply
// appends like any other event.
//
// Format v4 notes (ADR-0014 amendment): v4 lifts the released tool/result
// wrapper block into a first-class tool-role message whose `source.callId` and
// direct `content` block array are the fields already read here, and replaces
// the retired `source.kind: 'plugin'` with producer-owned kinds
// (`runtime-context`, `system-prompt`, …) — the meta rule
// (`source.kind !== 'user'`) is unaffected. Event types v4 adds fall through
// the projection's `default:` branch. The lifted message-level `isError`
// supplements the released wrapper flag and optional `data.error` metadata.

import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { exactFstatSync } from './exact-stat.ts';
import { homedir } from 'node:os';
import { dirname, basename, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { TRANSCRIPT_FILE_FILTER, filePath, normalizeObservedCwd, projectSlugFromPath, sourceInventoryIssue, trunc, truncJson, usageFieldsOf, type UsageFields } from '../parsing.ts';
import { createZstdFrameDecoder, scanZstdFrames, type ZstdFrameDecoder } from '../vendor/dsh-zstd.ts';
import {
  canonicalDeepseekAssistantMessageUuid,
  canonicalDeepseekTreeSessionId,
  deepseekProjectScope,
} from './deepseek-identity.ts';

import type {
  Cursor,
  DiscoverContext,
  IndexUnit,
  HarnessKind,
  MessageRecord,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  TranscriptRecord,
} from './types.ts';

export interface DshFamilyConfig {
  readonly source: string;
  readonly displayName: string;
  readonly vendor: string;
  readonly color: string;
  readonly indexVersionMarker: string;
}

// v6 replays stored DSH sessions whose bot relay rows became default-searchable;
// without the bump the mtime short-circuit leaves those rows hidden (ADR-0014).
// v7 replays usage: cache writes were missing from `input_tokens`.
// v8 replays official DSH IM-host relays that were misclassified as reminders.
const DEEPSEEK_CANONICAL_TRANSCRIPT_MARKER = '__deepseek_canonical_transcript_v8__';

// Upstream canonical artifact basename (DSH session-format/src/filename.ts):
// v0 is `session.jsonl`, generation N≥1 is `session.vN.jsonl`; the default
// zstd compression appends `.zstd`. Non-canonical siblings never match:
// `session.v0.*`, `session.lock`, `session.migration.<hex>.tmp`,
// `<name>.<hex>.tmp`.
export const SESSION_FILE_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/;
// Format versions this adapter projects (ADR-0014); v1 is physically v0.
// Range comparison, not a lookup Set — mirrors pi's version gate.
const MIN_FORMAT_VERSION = 0;
const MAX_FORMAT_VERSION = 4;
const SUBAGENT_RESULT_RE = /started\s+subagent\s+(\S+)/;

interface DshHeader {
  id?: unknown;
  version?: unknown;
  createdAt?: unknown;
  cwd?: unknown;
  parentSession?: unknown;
  origin?: unknown;
  delegationDepth?: unknown;
  seedLength?: unknown;
  /** v2/v3: whether the log begins with an inherited prefix + end-seed marker. */
  isSeeded?: unknown;
}

interface SessionFile {
  path: string;
  projectDir: string;
  sessionDir: string;
}

interface LogRecord {
  seq: number;
  type: string;
  time: number | null;
  data: Record<string, unknown>;
}

/**
 * Deterministic project discriminator for session identity (CONTRIBUTING:
 * "session identity must not be the source id alone"). Mirrors pi's scheme so
 * two projects reusing the same raw session id cannot overwrite each other.
 */
function projectScope(cwd: unknown): string {
  return deepseekProjectScope(cwd);
}

function assistantMessageUuid(dbId: string, turn: unknown, step: unknown, kind: 'reasoning' | 'text' | 'tool_use'): string {
  return canonicalDeepseekAssistantMessageUuid(dbId, turn, step, kind);
}

function toolUseUuid(dbId: string, turn: unknown, step: unknown): string {
  return assistantMessageUuid(dbId, turn, step, 'tool_use');
}

function userMessageUuid(dbId: string, nativeId: unknown, seq: number): string {
  return `${dbId}:u${typeof nativeId === 'string' && nativeId.length > 0 ? nativeId : seq}`;
}

function callId(dbId: string, nativeCallId: string): string {
  return `${dbId}:${encodeURIComponent(nativeCallId)}`;
}

/** The "t<turn>:s<step>" key encoded in an assistant-family uuid, else null. */
function stepKeyOf(uuid: string | null): string | null {
  if (uuid === null) return null;
  const match = /:t(\d+):s(\d+):(reasoning|text|tool_use)$/.exec(uuid);
  return match === null ? null : `t${match[1]}:s${match[2]}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Decode complete frames [fromFrame, frames.length) into plaintext. */
function decodeFrames(buffer: Buffer, frames: Array<{ start: number; end: number }>, fromFrame: number): string {
  if (fromFrame >= frames.length) return '';
  const tailStart = frames[fromFrame]!.start;
  const tailSource = buffer.subarray(tailStart);
  const tailFrames = frames.slice(fromFrame).map((frame) => ({ start: frame.start - tailStart, end: frame.end - tailStart }));
  const decoder = createZstdFrameDecoder();
  let out = '';
  try {
    for (const decoded of decoder.decode(tailSource, tailFrames)) {
      out += decoded.toString('utf8');
    }
  } finally {
    decoder.close();
  }
  return out;
}

function firstNonEmptyLine(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

interface DiscoveredFileSummary {
  header: DshHeader;
  headerHash: string;
  inode: number | string;
  count: number;
  prefixHash: string | null;
}

/**
 * Decode frame 0 from an already-read zstd artifact buffer using either a
 * shared discovery decoder pool or a fresh one-shot decoder, returning the
 * full UTF-8 frame text.
 */
function decodeFirstZstdFrame(
  buffer: Buffer,
  firstFrame: { start: number; end: number },
  decoderPool?: { current: ZstdFrameDecoder | null },
): string {
  const decoder = decoderPool
    ? (decoderPool.current ??= createZstdFrameDecoder())
    : createZstdFrameDecoder();
  const utf8 = new StringDecoder('utf8');
  let text = '';
  try {
    decoder.streamFrame(
      firstFrame,
      (offset, length) => buffer.subarray(offset, offset + length),
      (chunk) => { text += utf8.write(chunk); },
    );
    text += utf8.end();
  } catch (error) {
    if (decoderPool) {
      // A corrupt frame can leave a reused native handle mid-frame; discard it.
      try { decoder.close(); } catch { /* closing a failed decoder has nothing to preserve */ }
      decoderPool.current = null;
    }
    throw error;
  } finally {
    if (!decoderPool) decoder.close();
  }
  return text;
}

/**
 * Scan one session artifact in a single file-descriptor read: validate all zstd
 * frame headers (preserving fail-closed rejection of trailing corrupt magic),
 * decode only frame 0 with the pooled decoder, and compute checkpoint digest
 * fields when `treeMatchesState` may need them so unchanged trees avoid a
 * second full read.
 */
function scanDshFileForDiscovery(
  path: string,
  decoderPool?: { current: ZstdFrameDecoder | null },
  options?: {
    maxFrames?: number;
    shouldComputePrefixHash?: (candidate: {
      header: DshHeader;
      headerHash: string;
      inode: number | string;
      count: number;
    }) => boolean;
  },
): DiscoveredFileSummary | null {
  try {
    const fd = openSync(path, 'r');
    let inode: number | string;
    let buffer: Buffer;
    try {
      inode = exactFstatSync(fd).inoJson;
      buffer = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    let line: string | null = null;
    let count = 0;
    let zstdPrefixEnd = 0;
    let plainLines: string[] | null = null;
    if (path.endsWith('.jsonl.zstd')) {
      const { frames } = scanZstdFrames(buffer, options?.maxFrames);
      if (frames.length === 0) return null;
      const text = decodeFirstZstdFrame(buffer, frames[0]!, decoderPool);
      line = firstNonEmptyLine(text);
      count = frames.length;
      zstdPrefixEnd = frames[frames.length - 1]!.end;
    } else {
      plainLines = buffer.toString('utf8').split('\n').filter((entry) => entry.trim().length > 0);
      line = plainLines[0]?.trim() ?? null;
      count = plainLines.length;
    }
    if (line === null) return null;
    const value: unknown = JSON.parse(line);
    if (!isRecord(value)) return null;
    const headerHash = headerHashOf(value);
    const computePrefix = options?.shouldComputePrefixHash
      ? options.shouldComputePrefixHash({ header: value, headerHash, inode, count })
      : true;
    const prefixHash = !computePrefix
      ? null
      : plainLines === null
        ? sha256(buffer.subarray(0, zstdPrefixEnd))
        : sha256(plainLines.join('\n'));
    return {
      header: value,
      headerHash,
      inode,
      count,
      prefixHash,
    };
  } catch {
    return null;
  }
}

function readLogRecords(plaintext: string): LogRecord[] {
  const records: LogRecord[] = [];
  for (const line of plaintext.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    // Packed chunk rows are skipped whole: their members duplicate the
    // step-final assistant/message (ADR-0011). A malformed row is skipped
    // like any unparseable line instead of aborting the session.
    if (!isRecord(value) || typeof value.type !== 'string') continue;
    records.push({
      seq: typeof value.seq === 'number' ? value.seq : -1,
      type: value.type,
      time: typeof value.time === 'number' ? value.time : null,
      data: isRecord(value.data) ? value.data : {},
    });
  }
  return records;
}

function joinPartText(content: unknown, partType: string): string | null {
  if (!Array.isArray(content)) return null;
  const parts = content
    .filter(part => isRecord(part) && part.type === partType && typeof part.text === 'string')
    .map(part => (part as { text: string }).text);
  return parts.length > 0 ? parts.join('\n') : null;
}

/** Classify an assistant message's content parts (shared by projection and seeding). */
interface AssistantClassification {
  reasoningText: string | null;
  visibleText: string | null;
  hasToolCalls: boolean;
}

function classifyAssistantContent(content: unknown): AssistantClassification {
  return {
    reasoningText: joinPartText(content, 'reasoning'),
    visibleText: joinPartText(content, 'text'),
    hasToolCalls: Array.isArray(content)
      && content.some(part => isRecord(part) && part.type === 'tool-call' && typeof part.id === 'string'),
  };
}

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** DeepSeek Harness tool names whose arguments name a local file (lowercase, unlike Claude's). */
const DSH_FILE_TOOLS = new Set(['read', 'edit', 'write']);

function dshToolFilePath(toolName: string, input: Record<string, unknown> | null): string | null {
  if (input !== null && DSH_FILE_TOOLS.has(toolName) && typeof input.file_path === 'string') {
    return input.file_path;
  }
  return filePath(toolName, input);
}

function toolResultContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      parts.push(toolResultContent(block.content));
    }
  }
  return parts.join('\n');
}

function toolResultIsError(data: Record<string, unknown>, message: Record<string, unknown>, formatVersion: number): 0 | 1 {
  if (data.error !== undefined) return 1;
  // V4 owns the message-level flag. In released formats that name is opaque
  // message metadata; conversely, a V4 text block's extension is not a status.
  if (formatVersion >= 4) return message.role === 'tool' && message.isError === true ? 1 : 0;
  const content = message.content;
  if (!Array.isArray(content)) return 0;
  return content.some(block => isRecord(block) && block.type === 'tool-result' && block.isError === true) ? 1 : 0;
}

/** DSH counts uncached input, cache reads and cache writes apart; together they are the input. */
function totalInputTokens(usage: unknown): number | null {
  if (!isRecord(usage)) return null;
  const fields = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
  let seen = false;
  let total = 0;
  for (const field of fields) {
    const value = usage[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    seen = true;
    total += value;
  }
  return seen ? total : null;
}

function outputTokens(usage: unknown): number | null {
  if (!isRecord(usage)) return null;
  const value = usage.outputTokens;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// ---- discovery: files → root session trees ----

/** 'gone' only on ENOENT/ENOTDIR; anything else (EACCES, EIO, ...) is 'error'. */
function probePath(path: string): 'present' | 'gone' | 'error' {
  try {
    statSync(path);
    return 'present';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'error';
  }
}

function collectSessionFiles(sessionsDir: string, reportIssue: ((issue: { path: string; error: string }) => void) | undefined): SessionFile[] {
  const result: SessionFile[] = [];
  if (probePath(sessionsDir) !== 'present') return result;
  let projects;
  try {
    projects = readdirSync(sessionsDir, { withFileTypes: true });
  } catch (error) {
    reportIssue?.(sourceInventoryIssue(sessionsDir, error));
    return result;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = join(sessionsDir, project.name);
    let sessions;
    try {
      sessions = readdirSync(projectDir, { withFileTypes: true });
    } catch (error) {
      reportIssue?.(sourceInventoryIssue(projectDir, error));
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const sessionDir = join(projectDir, session.name);
      // One directory per session, one file per format GENERATION: an upstream
      // write-open migrates by publishing session.v(N+1) beside the untouched
      // source, so only the numerically highest canonical name is read (DSH
      // session-persistence-jsonl/src/index.ts resolveGenerationInDirectory).
      let entries;
      try {
        entries = readdirSync(sessionDir);
      } catch (error) {
        reportIssue?.(sourceInventoryIssue(sessionDir, error));
        continue;
      }
      let best: { name: string; version: number; zstd: boolean } | null = null;
      for (const entry of entries) {
        const match = SESSION_FILE_RE.exec(entry);
        if (match === null) continue;
        const version = match[1] === undefined ? 0 : Number(match[1]);
        const zstd = match[2] !== undefined;
        if (best === null || version > best.version || (version === best.version && zstd && !best.zstd)) {
          best = { name: entry, version, zstd };
        }
      }
      if (best === null) continue;
      const path = join(sessionDir, best.name);
      const probe = probePath(path);
      if (probe === 'error') {
        // A permission/transient I/O error is NOT a deletion — record it so
        // the inventory stays uncertified and no tombstone can fire.
        reportIssue?.({ path, error: 'Session artifact is present but not stat-able' });
      }
      if (probe !== 'gone') {
        result.push({ path, projectDir: project.name, sessionDir });
      }
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

function findSessionFile(rootDir: string, rawSessionId: string, scope: string | null): string | null {
  const files = collectSessionFiles(rootDir, undefined);
  for (const file of files) {
    const header = scanDshFileForDiscovery(file.path, undefined, {
      maxFrames: 1,
      shouldComputePrefixHash: () => false,
    })?.header ?? null;
    if (file.sessionDir.endsWith(sep + rawSessionId) || header?.id === rawSessionId) {
      // Raw ids may collide across projects: disambiguate by scope (cwd hash)
      // when the caller's identity carries one.
      if (scope === null || projectScope(header?.cwd) === scope) return file.path;
    }
  }
  return null;
}

/** Split watcher paths into session-file paths and directory-level events.
 * Paths outside this provider's root are other providers' business and are
 * ignored entirely — they must not become unroutable changes that rescan
 * every tree. */
function splitChangedPaths(sessionsDir: string, changedPaths: string[]): { files: Set<string>; hasDirEvent: boolean } {
  const files = new Set<string>();
  let hasDirEvent = false;
  // Watchers report realpaths: a symlinked $DSH_HOME (or macOS /var →
  // /private/var) would otherwise make every event look foreign.
  const rootPrefixes = [normalize(sessionsDir) + sep];
  try {
    const resolvedPrefix = normalize(realpathSync(sessionsDir)) + sep;
    if (resolvedPrefix !== rootPrefixes[0]) rootPrefixes.push(resolvedPrefix);
  } catch { /* root missing/inaccessible — the inventory path handles it */ }
  for (const changedPath of changedPaths) {
    const absolute = isAbsolute(changedPath)
      ? normalize(changedPath)
      : normalize(join(sessionsDir, changedPath));
    if (!rootPrefixes.some((prefix) => absolute.startsWith(prefix))) continue; // foreign provider's path
    const base = basename(absolute);
    // Write-noise siblings (the flock lease touched on every write, migration/
    // create staging files) route nowhere and must not escalate to a full
    // reconcile: the final artifact's own event follows a staged rename.
    if (base === 'session.lock' || base.endsWith('.tmp')) continue;
    if (SESSION_FILE_RE.test(base)) {
      files.add(absolute);
    } else {
      // A project/session directory rename is reported as the directory path
      // itself; it cannot be routed to a file, so it must trigger a full
      // reconcile rather than being dropped.
      hasDirEvent = true;
    }
  }
  return { files, hasDirEvent };
}

/** One member file of a root session tree, with its resolved header. */
interface TreeMember {
  path: string;
  rawId: string;
  dbId: string;
  agentId: string | null;
  isSubagent: boolean;
  header: DshHeader;
}

interface TreeUnitMeta {
  kind: 'session-tree';
  scope: string;
  rootRawId: string;
  /** Members in stable order: root first, then subagents by path. */
  members: TreeMember[];
  snapshotRequired?: boolean;
}

function resolveRootRawId(rawId: string, header: DshHeader, headersByScopedId: Map<string, DshHeader>): string {
  // The parent chain stays inside the session's own project scope.
  const scope = projectScope(header.cwd);
  let root = rawId;
  const seen = new Set<string>();
  let current: DshHeader | undefined = header;
  while (
    current !== undefined
    && typeof current.parentSession === 'string'
    && current.parentSession.length > 0
    && !seen.has(current.parentSession)
  ) {
    seen.add(current.parentSession);
    root = current.parentSession;
    current = headersByScopedId.get(`${scope}\0${root}`);
  }
  return root;
}

// Current and canonical/checkpointed ownership form publication sets. Keep
// this provider-local: the shared writer receives only opaque group keys.
function connectTreeOwnership(candidates: readonly { id: string; members: readonly string[] }[]) {
  const parents = new Map<string, string>();
  const find = (id: string): string => {
    let root = parents.get(id) ?? id;
    while (parents.has(root) && parents.get(root) !== root) root = parents.get(root)!;
    let current = id;
    while (current !== root) {
      const next = parents.get(current) ?? root;
      parents.set(current, root);
      current = next;
    }
    parents.set(root, root);
    return root;
  };
  for (const candidate of candidates) {
    for (const member of candidate.members) {
      const owner = find(candidate.id), child = find(member);
      if (owner !== child) parents.set(child, owner);
    }
  }
  const components = new Map<string, Set<string>>();
  for (const id of parents.keys()) {
    const root = find(id), ids = components.get(root) ?? new Set<string>();
    ids.add(id);
    components.set(root, ids);
  }
  const owners = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    const root = find(candidate.id), ids = owners.get(root) ?? new Set<string>();
    ids.add(candidate.id);
    owners.set(root, ids);
  }
  const atomicGroupById = new Map<string, string>();
  for (const [root, ids] of owners) {
    if (ids.size < 2) continue;
    const key = [...ids].sort()[0]!;
    for (const id of components.get(root) ?? []) atomicGroupById.set(id, key);
  }
  const relatedTrees = (seeds: ReadonlySet<string>): Set<string> => {
    const related = new Set<string>();
    for (const id of seeds) {
      for (const member of components.get(find(id)) ?? [id]) related.add(member);
    }
    return related;
  };
  return { relatedTrees, atomicGroupById };
}

function discoverAt(rootDir: string, ctx: DiscoverContext, sourceName: string): IndexUnit[] {
  const sessionsDir = rootDir;
  // Track every inventory problem: tombstones are destructive and may only
  // fire when the inventory is fully certified (CONTRIBUTING: fail closed).
  let tombstonesUnsafe = false;
  const reportIssue = (issue: { path: string; error: string }) => {
    tombstonesUnsafe = true;
    ctx.reportIncompleteInventory?.(issue);
  };
  // A known path whose content this adapter version cannot project (an
  // unsupported format version). The path itself is enumerated, so this is not
  // an inventory gap: reporting it as one would withhold the provider marker and
  // refuse every force publish, i.e. one newer-format file would block the whole
  // index (ADR-0014 version gate; CONTRIBUTING: skip and record, never poison the
  // provider). Explicit retained identities protect superseded twins while the
  // current identity census lets fully reconciled healthy trees progress.
  const reportArtifactSkip = (issue: { path: string; error: string }) => {
    ctx.reportSkippedArtifact?.(issue);
  };
  const rootProbe = probePath(sessionsDir);
  if (rootProbe === 'error') {
    // Transient permission/mount failure: always visible, even on first index
    // — silently returning an empty inventory would masquerade as "no data".
    reportIssue({ path: sessionsDir, error: 'Sessions root is present but not accessible' });
  } else if (rootProbe === 'gone' && (ctx.indexedSessions?.().length ?? 0) > 0) {
    reportIssue({ path: sessionsDir, error: 'Source folder is unavailable' });
  }
  const files = collectSessionFiles(sessionsDir, reportIssue);
  const changed = ctx.changedPaths === undefined
    ? null
    : splitChangedPaths(sessionsDir, ctx.changedPaths);
  const changedFiles = changed === null ? null : changed.files;

  // Raw ids may collide across projects, so ancestry is tracked per project
  // scope — otherwise a nested subagent could fold along another project's
  // chain into a phantom root.
  const headersByScopedId = new Map<string, DshHeader>();
  const fileByPath = new Map<string, SessionFile>();
  const headerByPath = new Map<string, DshHeader>();
  const summaryByPath = new Map<string, DiscoveredFileSummary>();
  const rawIdByPath = new Map<string, string>();
  const unreadable: SessionFile[] = [];
  // Known-newer formats are not corruption: the file is intact, we just cannot
  // read it. They are tracked apart because the blast radius differs (below).
  const unsupportedVersion: SessionFile[] = [];
  const headerDecoderPool: { current: ZstdFrameDecoder | null } = { current: null };
  const skipPrefixHash = changedFiles !== null || Boolean(ctx.snapshotRequired);
  try {
  for (const file of files) {
    // A headerless artifact (header frame not yet flushed / corrupt) cannot
    // establish identity or scope — but excluding it from its tree would let a
    // fallback retract its last-good rows. Defer it: attach it to its project
    // directory's tree below so parse can fail closed, and always record the
    // inventory issue (CONTRIBUTING: skip and record, fail closed).
    const summary = scanDshFileForDiscovery(file.path, headerDecoderPool, {
      shouldComputePrefixHash: ({ header, headerHash, inode, count }) => {
        if (skipPrefixHash) return false;
        if (typeof header.parentSession === 'string' && header.parentSession.length > 0) return true;
        const rootState = decodeCursorState(ctx.lastCursor(file.path));
        const cp = rootState?.members[file.path];
        return cp !== undefined && cp.headerHash === headerHash && cp.inode === inode && cp.count === count;
      },
    });
    const header = summary?.header ?? null;
    if (header === null || typeof header.id !== 'string' || header.id.length === 0) {
      reportIssue({ path: file.path, error: 'Session artifact has no readable header' });
      unreadable.push(file);
      fileByPath.set(file.path, file);
      continue;
    }
    // Version gate (CONTRIBUTING: tolerate the unknown — skip and record,
    // never parse a higher format as a known one; ADR-0014). A missing
    // version field is legacy v0.
    const formatVersion = header.version === undefined ? 0 : header.version;
    if (typeof formatVersion !== 'number'
      || !Number.isSafeInteger(formatVersion)
      || formatVersion < MIN_FORMAT_VERSION
      || (header.cwd !== undefined && typeof header.cwd !== 'string')
      || (header.parentSession !== undefined && typeof header.parentSession !== 'string')) {
      reportIssue({ path: file.path, error: `Malformed session header (version ${String(header.version)})` });
      unreadable.push(file);
      fileByPath.set(file.path, file);
      continue;
    }
    if (formatVersion > MAX_FORMAT_VERSION) {
      reportArtifactSkip({ path: file.path, error: `Unsupported session format version ${String(header.version)}` });
      unsupportedVersion.push(file);
      // Retain the identity envelope for ancestry only. This file's body must
      // never be projected, including when it is a child in another directory.
    }
    const rawId = header.id;
    fileByPath.set(file.path, file);
    rawIdByPath.set(file.path, rawId);
    headerByPath.set(file.path, header);
    summaryByPath.set(file.path, summary!);
    headersByScopedId.set(`${projectScope(header.cwd)}\0${rawId}`, header);
  }
  } finally {
    headerDecoderPool.current?.close();
  }

  // Group files into root session trees.
  const membersByRootKey = new Map<string, { scope: string; rootRawId: string; paths: string[] }>();
  for (const [path, rawId] of rawIdByPath) {
    const header = headerByPath.get(path)!;
    const scope = projectScope(header.cwd);
    const rootRawId = resolveRootRawId(rawId, header, headersByScopedId);
    const key = `${scope}\0${rootRawId}`;
    const group = membersByRootKey.get(key) ?? { scope, rootRawId, paths: [] };
    group.paths.push(path);
    membersByRootKey.set(key, group);
  }
  // Two files with the SAME scoped identity (e.g. a copied session file) are
  // one logical member: keeping both would upsert the same uuids twice and
  // double-count aggregates. Byte-identical copies dedupe to the first sorted
  // path; DIVERGENT copies have no safe authority rule, so the whole tree
  // fails closed (suppressed this round) and the anomaly is recorded.
  const divergentGroups = new Set<string>();
  const unsupportedPaths = new Set(unsupportedVersion.map(file => file.path));
  for (const [groupKey, group] of membersByRootKey) {
    if (group.paths.some(path => unsupportedPaths.has(path))) continue;
    const byIdentity = new Map<string, string[]>();
    for (const path of group.paths) {
      const rawId = rawIdByPath.get(path)!;
      const header = headerByPath.get(path)!;
      const isSub = typeof header.parentSession === 'string' && header.parentSession.length > 0;
      const identity = `${isSub}\0${rawId}`;
      byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), path]);
    }
    const keptPaths: string[] = [];
    for (const paths of byIdentity.values()) {
      if (paths.length === 1) {
        keptPaths.push(paths[0]!);
        continue;
      }
      const sorted = [...paths].sort();
      const canonical = sorted[0]!;
      let canonicalBytes: Buffer;
      try {
        canonicalBytes = readFileSync(canonical);
      } catch {
        divergentGroups.add(groupKey);
        reportIssue({ path: canonical, error: 'Unable to verify duplicate session artifact bytes' });
        continue;
      }
      for (const dup of sorted.slice(1)) {
        try {
          if (!readFileSync(dup).equals(canonicalBytes)) {
            divergentGroups.add(groupKey);
            reportIssue({ path: dup, error: 'Divergent session artifacts share one scoped identity' });
          }
        } catch {
          divergentGroups.add(groupKey);
          reportIssue({ path: dup, error: 'Unable to verify duplicate session artifact bytes' });
        }
      }
      keptPaths.push(canonical);
    }
    group.paths = keptPaths;
  }

  // An unreadable-but-present file cannot prove which tree it belongs to, so
  // every tree in its project is suppressed for this round (their cursors keep
  // the last-good state) — never publish a partial tree.
  const suppressedProjectDirs = new Set(unreadable.map((file) => file.projectDir));
  // Compare physical paths for both retention and watcher routing, without
  // changing opaque checkpoint keys. Resolve through the longest existing
  // ancestor so deleted generations still match through a source-root alias.
  const canonicalCache = new Map<string, string>();
  const canon = (p: string): string => {
    const cached = canonicalCache.get(p);
    if (cached !== undefined) return cached;
    let current = p;
    const missingTail: string[] = [];
    let resolvedPath = p;
    for (;;) {
      try {
        const resolved = realpathSync(current);
        resolvedPath = missingTail.length === 0 ? resolved : join(resolved, ...missingTail);
        break;
      } catch {
        const parent = dirname(current);
        if (parent === current) break;
        missingTail.unshift(current.slice(parent.length + 1));
        current = parent;
      }
    }
    canonicalCache.set(p, resolvedPath);
    return resolvedPath;
  };
  // Close suppression over BOTH current and historical tree membership. A
  // member moved to a new root must not overwrite rows retained by its old root.
  const blockedDirs = new Set(unsupportedVersion.map(file => canon(dirname(file.path))));
  const blockedProjects = new Set([...unsupportedVersion, ...unreadable]
    .map(file => canon(dirname(dirname(file.path)))));
  const unavailableTrees = new Set([...membersByRootKey.entries()]
    .filter(([key, group]) => divergentGroups.has(key)
      || group.paths.some(path => suppressedProjectDirs.has(fileByPath.get(path)?.projectDir ?? '')))
    .map(([, group]) => canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName)));
  const ownershipUncertain = unsupportedVersion.length > 0 || tombstonesUnsafe;
  const blockedMembers = new Set(unsupportedVersion.map(file =>
    canonicalDeepseekTreeSessionId(rawIdByPath.get(file.path)!, projectScope(headerByPath.get(file.path)!.cwd), sourceName)));
  const retainedSessionIds = new Set<string>();
  const candidates = [...membersByRootKey.values()].map(group => ({
    id: canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName),
    paths: group.paths,
    members: group.paths.map(path => canonicalDeepseekTreeSessionId(rawIdByPath.get(path)!, group.scope, sourceName)),
  }));
  const currentPathsBySessionId = new Map(candidates.map(candidate => [candidate.id, candidate.paths]));
  // Rootless groups still link ownership below, but cannot account for a
  // historical member: they never emit a replacement unit.
  const rootlessTrees = candidates.filter(candidate => !candidate.members.includes(candidate.id));
  const currentMemberIds = new Set(ownershipUncertain
    ? candidates.filter(candidate => candidate.members.includes(candidate.id)
      && !unavailableTrees.has(candidate.id) && !candidate.paths.some(path => unsupportedPaths.has(path)))
      .flatMap(candidate => candidate.members) : []);
  const uncertainProjects = new Set<string>();
  for (const indexed of ctx.indexedSessions?.() ?? []) {
    const previous = ctx.previousCursor?.(indexed.jsonlPath) ?? ctx.lastCursor(indexed.jsonlPath);
    const decoded = decodeCursorState(previous);
    const state = decoded?.sessionId === indexed.sessionId ? decoded : null;
    const paths = [indexed.jsonlPath, ...Object.keys(state?.members ?? {})];
    const checkpointMembers = [indexed.sessionId, ...Object.values(state?.members ?? {}).map(member => member.agentId ?? indexed.sessionId)];
    const memberIds = [...new Set([...checkpointMembers, ...indexed.memberSessionIds ?? []])];
    if (ownershipUncertain) {
      const currentPaths = currentPathsBySessionId.get(indexed.sessionId) ?? [];
      const requiredMembers = state === null ? memberIds : checkpointMembers;
      if (requiredMembers.some(id => !currentMemberIds.has(id))) {
        // Uncertain inventory can hide a change in id, scope or location. Neither today's
        // realpath nor directory existence proves a missing historical member
        // deleted: even the source namespace may have been replaced. Retain
        // this tree until every member is accounted for or unknown content
        // clears. Fully reconciled healthy trees still publish independently.
        blockedMembers.add(indexed.sessionId);
      }
      if (state === null && indexed.memberSessionIds === undefined) {
        // Legacy callers without either membership source protect projects too.
        const possibleProjects = [indexed.jsonlPath, ...currentPaths]
          .map(path => canon(dirname(dirname(path))));
        for (const project of possibleProjects) {
          if (blockedProjects.has(project)) uncertainProjects.add(project);
        }
      }
    }
    candidates.push({
      id: indexed.sessionId,
      paths,
      members: memberIds,
    });
  }
  const { relatedTrees, atomicGroupById } = connectTreeOwnership(candidates);
  // A known unavailable receiver withholds every connected owner. A rootless
  // singleton may still be a proven deletion; a rootless transfer cannot be.
  for (const id of unavailableTrees) blockedMembers.add(id);
  for (const candidate of rootlessTrees) {
    if (!atomicGroupById.has(candidate.id)) continue;
    if (!ownershipUncertain) reportIssue({ path: candidate.paths[0]!, error: 'Session tree root is unavailable for ownership transfer' });
    blockedMembers.add(candidate.id);
  }
  for (const candidate of ownershipUncertain ? candidates : []) {
    if (candidate.paths.some(path => blockedDirs.has(canon(dirname(path)))
      || (uncertainProjects.size > 0 && uncertainProjects.has(canon(dirname(dirname(path))))))) {
      blockedMembers.add(candidate.id);
    }
  }
  const blockedTreeIds = relatedTrees(blockedMembers);
  for (const candidate of candidates) {
    if (blockedTreeIds.has(candidate.id)) retainedSessionIds.add(candidate.id);
  }
  for (const id of retainedSessionIds) ctx.retainSession?.(id);
  const isSuppressed = (paths: readonly string[]): boolean => paths.some(path => {
    const header = headerByPath.get(path)!;
    const scope = projectScope(header.cwd);
    const rootRawId = resolveRootRawId(rawIdByPath.get(path)!, header, headersByScopedId);
    return retainedSessionIds.has(canonicalDeepseekTreeSessionId(rootRawId, scope, sourceName))
      || suppressedProjectDirs.has(fileByPath.get(path)?.projectDir ?? '');
  });

  // ---- changed-path routing table ----
  // One canonicalization pass per changed path, one lookup per route
  // decision. Sources of routing knowledge, merged into one table:
  //   - current member files + their session dirs + project dirs;
  //   - checkpointed member paths (a DELETED member still routes precisely);
  //   - indexed sessions' jsonl_paths (the old path of a moved tree routes to
  //     the tree by identity).
  // A path that hits nothing — or any directory-level event — means we cannot
  // tell which trees were touched: reconcile all of them. Multiple trees may
  // share a project directory, so every map value is a SET of group indexes.
  type Routing = Set<number> | 'all';
  let routing: Routing | null = null;
  if (changed !== null && changedFiles !== null) {
    const groupList = [...membersByRootKey.entries()];
    const fileToGroups = new Map<string, Set<number>>();
    const dirToGroups = new Map<string, Set<number>>();
    const addRoute = (map: Map<string, Set<number>>, key: string, i: number) => {
      const set = map.get(key) ?? new Set<number>();
      set.add(i);
      map.set(key, set);
    };
    const groupBySessionId = new Map<string, number>();
    groupList.forEach(([groupKey, group], i) => {
      if (divergentGroups.has(groupKey)) return;
      if (isSuppressed(group.paths)) return;
      const rootPath = group.paths.find((path) => rawIdByPath.get(path) === group.rootRawId);
      if (rootPath === undefined) return;
      groupBySessionId.set(canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName), i);
      for (const path of group.paths) {
        addRoute(fileToGroups, canon(path), i);
        addRoute(dirToGroups, canon(dirname(path)) + sep, i);       // session dir
        addRoute(dirToGroups, canon(dirname(dirname(path))) + sep, i); // project dir
      }
      // Checkpointed member paths: a DELETED member is no longer on disk but
      // still routes precisely to its tree.
      const state = decodeCursorState(ctx.previousCursor?.(rootPath) ?? ctx.lastCursor(rootPath));
      for (const memberPath of Object.keys(state?.members ?? {})) {
        addRoute(fileToGroups, canon(memberPath), i);
        addRoute(dirToGroups, canon(dirname(memberPath)) + sep, i);
      }
    });
    // Indexed identities: the recorded jsonl_path of a session routes to its
    // tree even when the tree moved (the old path is not a current member).
    for (const indexed of ctx.indexedSessions?.() ?? []) {
      const gi = groupBySessionId.get(indexed.sessionId);
      if (gi !== undefined) addRoute(fileToGroups, canon(indexed.jsonlPath), gi);
    }

    const touched = new Set<number>();
    let reconcileAll = changed.hasDirEvent;
    for (const rawPath of changedFiles) {
      const c = canon(rawPath);
      const fileHit = fileToGroups.get(c);
      if (fileHit !== undefined) {
        for (const i of fileHit) touched.add(i);
        continue;
      }
      // Fixed directory shape (project/session/file): at most two ancestor
      // levels can hold a route.
      let dir = dirname(c);
      let routed = false;
      for (let depth = 0; depth < 2; depth++) {
        const hit = dirToGroups.get(canon(dir) + sep);
        if (hit !== undefined) {
          for (const i of hit) touched.add(i);
          routed = true;
          break;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      if (!routed) reconcileAll = true;
    }
    const touchedIds = relatedTrees(new Set([...touched].map(i => {
      const group = groupList[i]![1];
      return canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName);
    })));
    groupList.forEach(([, group], i) => {
      if (touchedIds.has(canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName))) touched.add(i);
    });
    routing = reconcileAll ? 'all' : touched;
  }

  const inventoryComplete = rootProbe === 'present' && !tombstonesUnsafe;
  const liveSessionIds = new Set(
    [...membersByRootKey.values()]
      .filter((group) => group.paths.some((path) => rawIdByPath.get(path) === group.rootRawId))
      .map((group) => canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName)),
  );
  const currentMemberSessionIds = new Set([...membersByRootKey.values()]
    .flatMap(group => group.paths.map(path => canonicalDeepseekTreeSessionId(rawIdByPath.get(path)!, group.scope, sourceName))));

  const units: IndexUnit[] = [];
  for (const [groupIndex, [groupKey, group]] of [...membersByRootKey.entries()].entries()) {
    if (divergentGroups.has(groupKey)) continue; // divergent copies: fail closed
    if (isSuppressed(group.paths)) continue;
    const rootPath = group.paths.find((path) => rawIdByPath.get(path) === group.rootRawId);
    // The root file is gone (deleted) while children survive: this tree cannot
    // emit a valid session row, and promoting a child would publish a phantom
    // snapshot. Skip the live unit; the tombstone path retracts the identity.
    if (rootPath === undefined) continue;
    const sessionId = canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName);
    const members: TreeMember[] = group.paths
      .sort((a, b) => (a === rootPath ? -1 : b === rootPath ? 1 : a.localeCompare(b)))
      .map((path) => {
        const header = headerByPath.get(path) ?? {};
        const rawId = rawIdByPath.get(path) ?? path.split(sep).slice(-2, -1)[0]!;
        const isSubagent = typeof header.parentSession === 'string' && header.parentSession.length > 0;
        return {
          path,
          rawId,
          dbId: canonicalDeepseekTreeSessionId(rawId, group.scope, sourceName),
          agentId: isSubagent ? canonicalDeepseekTreeSessionId(rawId, group.scope, sourceName) : null,
          isSubagent,
          header,
        };
      });
    const rootHeader = headerByPath.get(rootPath) ?? {};
    const cursor = ctx.lastCursor(rootPath);
    // A historical path is only a candidate identity replacement. A complete
    // census must prove it absent everywhere, including moved roots.
    const replacedIds = new Set((ctx.indexedSessions?.() ?? [])
      .filter(indexed => dirname(indexed.jsonlPath) === dirname(rootPath) && indexed.sessionId !== sessionId)
      .map(indexed => indexed.sessionId));
    const previousState = decodeCursorState(ctx.previousCursor?.(rootPath) ?? ctx.lastCursor(rootPath));
    const identityChanged = previousState !== null && previousState.sessionId !== sessionId;
    if (identityChanged && previousState.sessionId.startsWith(`${sourceName}:`)) {
      replacedIds.add(previousState.sessionId);
    }
    for (const member of members) {
      if (member.isSubagent && (ctx.indexedSessions?.() ?? []).some(indexed => indexed.sessionId === member.dbId)) {
        replacedIds.add(member.dbId);
      }
    }
    // An adopted root belongs to its new owner. Reusing its old directory must
    // not let an unrelated replacement delete the newly owned child rows.
    const retiredSessionIds = [...replacedIds].filter(id => inventoryComplete && !liveSessionIds.has(id)
      && !retainedSessionIds.has(id) && (!currentMemberSessionIds.has(id)
        || members.some(member => member.isSubagent && member.dbId === id)));
    // A pending replay still owes a complete snapshot after the global marker
    // has advanced. Historical checkpoints and moved indexed identities must
    // not be certified by the ordinary incremental "writer still active" no-op.
    const atomicGroup = atomicGroupById.get(sessionId);
    const snapshotRequired = identityChanged || retiredSessionIds.length > 0 || atomicGroup !== undefined || ctx.snapshotRequired || (cursor === null && (
      previousState !== null || replacedIds.size > 0
      || (ctx.indexedSessions?.() ?? []).some(indexed => indexed.sessionId === sessionId)
    ));
    // Even an unchanged current tree may still owe a deferred old-identity
    // retirement after an earlier incomplete inventory.
    if (!identityChanged && atomicGroup === undefined && retiredSessionIds.length === 0 && changedFiles === null && cursor !== null) {
      const state = decodeCursorState(cursor);
      if (state !== null && treeMatchesState(members, state, summaryByPath)) continue;
    }
    if (!identityChanged && atomicGroup === undefined && retiredSessionIds.length === 0 && cursor !== null && routing !== null && routing !== 'all' && !routing.has(groupIndex)) continue;
    units.push({
      key: rootPath,
      sessionId,
      ...(atomicGroup === undefined ? {} : { atomicGroup }),
      ...(retiredSessionIds.length === 0 ? {} : { retractSessionIds: retiredSessionIds }),
      project: projectSlugFromPath(typeof rootHeader.cwd === 'string' ? rootHeader.cwd : null) ?? undefined,
      meta: { kind: 'session-tree', scope: group.scope, rootRawId: group.rootRawId, members,
        snapshotRequired } satisfies TreeUnitMeta,
    });
  }

  // Tombstones: indexed deepseek sessions whose IDENTITY no longer exists on
  // disk. Path alone is not enough — a moved root yields a new unit at a new
  // path with the same session id, and a path-keyed tombstone would delete the
  // fresh snapshot right after it was written. And tombstones are only safe
  // when the inventory is complete: an unreadable file or an offline source
  // root must never cascade into deleting last-good snapshots.
  // Identity liveness is computed from ALL groups with a root member —
  // BEFORE the changed-path filter. A cross-directory move reported by the
  // watcher as only the OLD path must not tombstone the moved session.
  let currentRootPaths: Set<string> | null = null;
  let currentPaths: Set<string> | null = null;
  for (const indexed of inventoryComplete ? (ctx.indexedSessions?.() ?? []) : []) {
    if (retainedSessionIds.has(indexed.sessionId)) continue;
    if (liveSessionIds.has(indexed.sessionId)) continue; // moved or still indexed
    currentRootPaths ??= new Set([...membersByRootKey.values()].flatMap(group => group.paths
      .filter(path => rawIdByPath.get(path) === group.rootRawId).map(canon)));
    currentPaths ??= new Set(files.map(file => canon(file.path)));
    const jsonlPath = indexed.jsonlPath;
    const canonicalIndexedPath = canon(jsonlPath);
    if (currentRootPaths.has(canonicalIndexedPath)) continue; // another live root owns this checkpoint key
    if (!currentPaths.has(canonicalIndexedPath) && probePath(jsonlPath) !== 'gone') continue;
    units.push({
      key: jsonlPath,
      sessionId: indexed.sessionId,
      ...(atomicGroupById.has(indexed.sessionId) ? { atomicGroup: atomicGroupById.get(indexed.sessionId)! } : {}),
      // A moved, adopted root is already retired by its strict new owner.
      // Only close its old checkpoint here; deleting again would erase the
      // child rows just written by that owner in this publication set.
      retractSessionIds: currentMemberSessionIds.has(indexed.sessionId) ? [] : [indexed.sessionId],
      meta: { kind: 'session-tree', scope: '', rootRawId: '', members: [] },
    });
  }
  return units;
}

/** Everything the incremental parse carries about ONE member file, as a single
 * record (ADR-0014, revised): the fast-path preconditions, the parent-chain
 * seed, and the emitted-anchor bookkeeping always appear and travel together.
 * A member's state exists as a whole or not at all — deleting a member
 * deletes one key. */
interface MemberState {
  agentId: string | null;
  /** sha256 of the header line — identity (id, cwd, createdAt) must not change. */
  headerHash: string;
  inode: number | string;
  /** Committed frame count (zstd) or non-empty line count (plaintext). */
  count: number;
  /** sha256 over ALL committed entry bytes [0, count) — prefix continuity must
   * cover every committed frame, not just the boundary one: an in-place edit
   * of an earlier frame with an append on top must not read as pure growth. */
  prefixHash: string;
  /** Last message-bearing uuid emitted (parent-chain seed). */
  lastMessageUuid?: string;
  /** The seed's own parent: when the first message of a new window belongs to
   * the SAME step as the seed (a step straddling the boundary), its parent is
   * the seed's parent — linking to the seed itself would create a parent
   * cycle once the step's anchor is re-emitted. */
  lastMessageParentUuid?: string | null;
  /** The "turn:step" steps that already have a tool_use anchor message
   * (canonical or provisional). A durable tool/call lands after its step's
   * assistant/message upstream, and an aborted step's provisional anchor may
   * see further tool/calls in later windows — without this checkpoint both
   * cases re-emit the anchor, downgrading model/usage or rewriting its
   * parent/timestamp. */
  anchorSteps?: string[];
  /** v2/v3 subagent members: resolved inherited parent-prefix length (the
   * session/end-seed marker's seq). Absent in v2-shape cursors written before
   * a subagent appeared — the parse recomputes it from the member's head once. */
  seededPrefix?: number;
  /** parentCallId → tool_use anchor uuid for PTC dispatch sub-calls (dispatch
   * events carry no turn/step — ADR-0014). */
  ptcAnchors?: Record<string, string>;
}

// Shape version 2: per-member records. v1 (six parallel path-keyed maps)
// decodes as null → snapshot fallback self-heals — NEVER lenient-read the old
// shape into the new one: missing optional fields would silently break parent
// chains on the fast path. The ADR-0014 marker bump already forces a full
// reindex, so the one-time re-parse costs nothing extra.
const CURSOR_STATE_VERSION = 2;

interface TreeCursorState {
  /** Shape version; an unrecognized/older checkpoint decodes as null and the
   * parse falls back to a full snapshot (self-healing, no migration). */
  v: number;
  /** The session id this checkpoint belongs to — identity changes retract it. */
  sessionId: string;
  members: Record<string, MemberState>;
}

/** Validate one checkpointed member: the required fast-path fields must be
 * present and well-typed; optional fields are checked when present. Any
 * deviation invalidates the whole cursor (snapshot fallback), never a
 * half-populated member. */
function asMemberState(value: unknown): MemberState | null {
  if (!isRecord(value)) return null;
  const validInode = typeof value.inode === 'number'
    ? Number.isSafeInteger(value.inode) && value.inode >= 0
    : typeof value.inode === 'string' && /^\d+$/.test(value.inode);
  if (typeof value.headerHash !== 'string'
    || !validInode
    || typeof value.count !== 'number'
    || typeof value.prefixHash !== 'string'
    || (value.agentId !== null && typeof value.agentId !== 'string')) return null;
  if (value.lastMessageUuid !== undefined && typeof value.lastMessageUuid !== 'string') return null;
  if (value.lastMessageParentUuid !== undefined
    && value.lastMessageParentUuid !== null
    && typeof value.lastMessageParentUuid !== 'string') return null;
  if (value.anchorSteps !== undefined && !Array.isArray(value.anchorSteps)) return null;
  if (value.seededPrefix !== undefined && typeof value.seededPrefix !== 'number') return null;
  if (value.ptcAnchors !== undefined && !isRecord(value.ptcAnchors)) return null;
  return value as unknown as MemberState;
}

function decodeCursorState(cursor: Cursor): TreeCursorState | null {
  if (cursor === null) return null;
  const encoded = cursor.split(':')[2];
  if (encoded === undefined) return null; // legacy or foreign cursor: no state
  try {
    const value: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!isRecord(value) || value.v !== CURSOR_STATE_VERSION) return null;
    if (typeof value.sessionId !== 'string' || !isRecord(value.members)) return null;
    const members: Record<string, MemberState> = {};
    for (const [path, member] of Object.entries(value.members)) {
      const state = asMemberState(member);
      if (state === null) return null;
      members[path] = state;
    }
    return { v: CURSOR_STATE_VERSION, sessionId: value.sessionId, members };
  } catch {
    return null;
  }
}

function encodeCursor(mtime: number, totalCount: number, state: TreeCursorState): string {
  return `${mtime}:${totalCount}:${Buffer.from(JSON.stringify(state)).toString('base64url')}`;
}

interface MemberSnapshot {
  stat: { mtimeMs: number; size: number; ctimeMs: number; ino: number | string };
  count: number;
  prefixHash: string;
  headerHash: string;
  /** zstd buffer + frames, or plaintext lines, loaded once per parse. */
  zstd?: { buffer: Buffer; frames: Array<{ start: number; end: number }> };
  lines?: string[];
}

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function headerHashOf(header: DshHeader): string {
  return sha256(JSON.stringify([
    header.id ?? null, header.createdAt ?? null, normalizeObservedCwd(header.cwd) ?? null,
    header.parentSession ?? null, header.version ?? null, header.seedLength ?? null,
  ]));
}

/** Parse the header line out of an already-read artifact buffer (no second read). */
function headerFromFirstLine(firstLine: string | null): DshHeader | null {
  if (firstLine === null) return null;
  try {
    const value: unknown = JSON.parse(firstLine);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function headerFromZstdFrames(buffer: Buffer, frames: ReadonlyArray<{ start: number; end: number }>): DshHeader | null {
  if (frames.length === 0) return null;
  try {
    return headerFromFirstLine(firstNonEmptyLine(decodeFirstZstdFrame(buffer, frames[0]!)));
  } catch {
    return null;
  }
}

/** sha256 over the committed prefix [0, count) of a snapshot. */
function prefixHashOf(snap: MemberSnapshot, count: number): string {
  const hash = createHash('sha256');
  if (snap.zstd) {
    const end = count === 0 ? 0 : (snap.zstd.frames[count - 1]?.end ?? 0);
    hash.update(snap.zstd.buffer.subarray(0, end));
  } else {
    hash.update((snap.lines ?? []).slice(0, count).join('\n'));
  }
  return hash.digest('hex');
}

/** Load a member file once and compute its fresh checkpoint fields. The stat
 * and the content are read under ONE file descriptor, so a replacement
 * mid-snapshot cannot mix generations (TOCTOU). */
function snapshotMember(path: string): MemberSnapshot | null {
  try {
    // openSync+fstatSync+readFileSync(fd) pin a single file generation.
    const fd = openSync(path, 'r');
    let stat;
    let buffer: Buffer;
    try {
      stat = exactFstatSync(fd);
      buffer = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (path.endsWith('.jsonl.zstd')) {
      const { frames } = scanZstdFrames(buffer);
      const header = headerFromZstdFrames(buffer, frames);
      if (header === null) return null;
      const snap: MemberSnapshot = {
        stat: { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: stat.inoJson },
        count: frames.length,
        prefixHash: '',
        headerHash: headerHashOf(header),
        zstd: { buffer, frames },
      };
      snap.prefixHash = prefixHashOf(snap, snap.count);
      return snap;
    }
    const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim().length > 0);
    const header = headerFromFirstLine(lines[0]?.trim() ?? null);
    if (header === null) return null;
    const snap: MemberSnapshot = {
      stat: { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: stat.inoJson },
      count: lines.length,
      prefixHash: '',
      headerHash: headerHashOf(header),
      lines,
    };
    snap.prefixHash = prefixHashOf(snap, snap.count);
    return snap;
  } catch {
    return null;
  }
}

/** Fast-path preconditions for one member against its checkpoint. */
function memberMatchesCheckpoint(member: TreeMember, snap: MemberSnapshot, cp: MemberState): boolean {
  return snap.headerHash === cp.headerHash
    && snap.stat.ino === cp.inode
    && snap.count >= cp.count
    && prefixHashOf(snap, cp.count) === cp.prefixHash;
}

/** Whether the whole tree matches the checkpoint (used by discovery's skip gate). */
function treeMatchesState(
  members: TreeMember[],
  state: TreeCursorState,
  discovered?: ReadonlyMap<string, DiscoveredFileSummary>,
): boolean {
  const statePaths = Object.keys(state.members).sort();
  const memberPaths = members.map((member) => member.path).sort();
  if (statePaths.length !== memberPaths.length || statePaths.some((path, i) => path !== memberPaths[i])) return false;
  for (const member of members) {
    const cp = state.members[member.path]!;
    const summary = discovered?.get(member.path);
    if (summary !== undefined) {
      if (summary.headerHash !== cp.headerHash || summary.inode !== cp.inode) return false;
      if (summary.count !== cp.count || (member.agentId ?? null) !== cp.agentId) return false;
      if (summary.prefixHash === null || summary.prefixHash !== cp.prefixHash) return false;
      continue;
    }
    const snap = snapshotMember(member.path);
    if (snap === null) return false;
    if (snap.headerHash !== cp.headerHash || snap.stat.ino !== cp.inode) return false;
    if (snap.count !== cp.count || snap.prefixHash !== cp.prefixHash) return false;
    if ((member.agentId ?? null) !== cp.agentId) return false;
  }
  return true;
}

// ---- parse: two paths over one root tree ----

/** v2/v3 seeded subagents carry no header.seedLength: the inherited parent
 * prefix ends at the LAST session/end-seed event whose data.inherited ===
 * true, and that marker's own seq is the inherited event count (the marker
 * itself is child-owned). null when no marker has been observed — for a live
 * file that means the seed batch has not landed yet (the header is persisted
 * first, the marker with the seed batch), NOT that the session is unseeded. */
function resolveSeededPrefix(snap: MemberSnapshot): number | null {
  let count: number | null = null;
  for (const record of readLogRecords(memberText(snap, 0))) {
    if (record.type === 'session/end-seed' && record.data.inherited === true && record.seq >= 0) {
      count = record.seq;
    }
  }
  return count;
}


function memberText(snap: MemberSnapshot, fromCount: number): string {
  if (snap.zstd) return decodeFrames(snap.zstd.buffer, snap.zstd.frames, fromCount);
  return (snap.lines ?? []).slice(fromCount).join('\n');
}

const timestampOfMs = (time: number | null): string | null => (
  time !== null && Number.isFinite(time) ? new Date(time).toISOString() : null
);

function* parse(unit: IndexUnit, cursor: Cursor, sourceName: string): Generator<TranscriptRecord, Cursor> {
  const meta = unit.meta as TreeUnitMeta;
  if (meta.members.length === 0) return `0:0:${sourceName}-tombstone-v1`; // persist retracts via retractSessionIds

  const sessionId = unit.sessionId;
  const prior = decodeCursorState(cursor);
  const snaps = new Map<string, MemberSnapshot>();
  for (const member of meta.members) {
    const snap = snapshotMember(member.path);
    if (snap === null) {
      // Fail closed (ADR-0001): a member that exists in discovery but cannot be
      // read/snapshotted right now must not produce a partial tree — and must
      // never trigger the fallback's delete-session. Keep the last-good state.
      if (meta.snapshotRequired) throw new Error(`Cannot snapshot session member: ${member.path}`);
      return cursor;
    }
    // TOCTOU guard: the unit's identity was resolved from a header read at
    // discovery time; if the file was replaced between that read and this
    // snapshot, mixing the stale identity with fresh content would publish a
    // mixed-generation snapshot. Bail — the next discovery re-reads headers
    // and routes the new identity correctly.
    if (snap.headerHash !== headerHashOf(member.header)) {
      if (meta.snapshotRequired) throw new Error(`Session member changed after discovery: ${member.path}`);
      return cursor;
    }
    snaps.set(member.path, snap);
  }

  const priorPaths = prior === null ? [] : Object.keys(prior.members).sort();
  const memberPaths = meta.members.map((member) => member.path).sort();
  const sameMemberSet = priorPaths.length === memberPaths.length && priorPaths.every((path, i) => path === memberPaths[i]);
  const fast = !meta.snapshotRequired && prior !== null && sameMemberSet && meta.members.every((member) => {
    const snap = snaps.get(member.path);
    const cp = prior.members[member.path];
    return snap !== undefined && cp !== undefined && memberMatchesCheckpoint(member, snap, cp);
  });

  // Retirements use the unit contract inside the publication transaction.
  // snapshotRequired turns every pre-projection no-op into a rollback.
  const recordsOut: TranscriptRecord[] = [];
  if (!fast) {
    // Snapshot fallback always retracts before re-emitting — including the
    // prior-less case, which covers a MOVED tree (the new path has no cursor,
    // but the identity's old rows may be stale or truncated-away). The cascade
    // is safe because this unit re-emits the whole tree below. Other identities
    // may only be retired by discovery's complete provider-wide census.
    recordsOut.push({ kind: 'delete-session', sessionId });
  }

  let title: string | null = null;
  let endedAt: string | null = null;
  let mainMessageCount = 0;
  // Subagent rows are contributed by both sides of the delegation (the parent's
  // spawn result text carries parent_tool_use_id; the child's descriptor
  // carries metadata) — collect both and emit ONE merged record per agent so a
  // fresh parse assembles exactly like the persisted COALESCE merge (ADR-0007).
  const subagentParts = new Map<string, {
    parent_tool_use_id?: string | null;
    agent_type?: string | null;
    description?: string | null;
    duration_ms?: number | null;
  }>();
  const subagentPart = (agent: string) => {
    const part = subagentParts.get(agent) ?? {};
    subagentParts.set(agent, part);
    return part;
  };
  let maxMtime = 0;
  let totalCount = 0;
  const nextState: TreeCursorState = { v: CURSOR_STATE_VERSION, sessionId, members: {} };

  for (const member of meta.members) {
    const snap = snaps.get(member.path);
    if (snap === undefined) continue;
    const { header, dbId } = member;
    const agentId = member.agentId;
    const isSubagent = member.isSubagent;
    const cwd = typeof header.cwd === 'string' ? header.cwd : null;
    // The whole prior per-member record travels together (ADR-0014 v2 shape).
    const priorMember = fast ? prior!.members[member.path] : undefined;
    const fromCount = priorMember?.count ?? 0;
    const formatVersion = typeof header.version === 'number' ? header.version : 0;
    let inheritedEventCount = 0;
    /** The observed seed cut; null means "never resolved" (unseeded, or the
     * marker is not durable yet) — never checkpoint an unobserved value. */
    let seededPrefixObserved: number | null = null;
    if (isSubagent && formatVersion >= 2) {
      if (header.isSeeded === true) {
        // v2/v3 headers dropped seedLength: the inherited prefix ends at the
        // session/end-seed marker, resolved once and checkpointed (ADR-0014).
        const cached = priorMember?.seededPrefix;
        if (typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0) {
          seededPrefixObserved = cached;
        } else {
          const resolved = resolveSeededPrefix(snap);
          if (resolved === null) {
            // Seeded, but the marker is not durable yet (a header-only or
            // mid-seed file). Parsing now would leak the inherited parent
            // prefix into the child's sidechain — and worse, checkpointing
            // the phony cut 0 would make the leak STICKY across later windows.
            // Fail closed for the whole tree this round (same pattern as an
            // unreadable member snapshot); the marker lands with the seed
            // batch, one watcher tick later.
            if (meta.snapshotRequired) throw new Error(`Seed marker is not durable for session member: ${member.path}`);
            return cursor;
          }
          seededPrefixObserved = resolved;
        }
        inheritedEventCount = seededPrefixObserved;
      }
      // isSeeded !== true: no marker will ever exist — nothing inherited.
    } else if (isSubagent) {
      inheritedEventCount = typeof header.seedLength === 'number'
        && Number.isSafeInteger(header.seedLength)
        && header.seedLength >= 0
        ? header.seedLength
        : 0;
    }
    const records = readLogRecords(memberText(snap, fromCount))
      .filter(record => record.seq >= inheritedEventCount);

    // Steps whose assistant/message is inside this window emit their own
    // canonical tool_use anchor; a durable tool/call for such a step must not
    // emit a provisional anchor over it (the canonical row carries model/usage).
    const stepsWithCanonicalAnchor = new Set<string>();
    for (const record of records) {
      if (record.type !== 'assistant/message') continue;
      const message = isRecord(record.data.message) ? record.data.message : {};
      if (classifyAssistantContent(message.content).hasToolCalls) {
        stepsWithCanonicalAnchor.add(`${record.data.turn}:${record.data.step}`);
      }
    }

    let lastMessageUuid: string | null = priorMember?.lastMessageUuid ?? null;
    let lastMessageParentUuid: string | null = priorMember?.lastMessageParentUuid ?? null;
    // The checkpointed seed belongs to the previous window; if the first
    // message of this window is from the SAME step (a step straddling the
    // boundary), its parent is the seed's parent — linking to the seed would
    // create a parent cycle once the step's anchor is re-emitted.
    let seedPending = fast && lastMessageUuid !== null;
    const seedUuid = lastMessageUuid;
    const seedParentUuid = lastMessageParentUuid;
    let currentModel: string | null = null;
    let memberEndedAt: string | null = null;
    const emittedAnchors = new Set<string>();
    const anchorSteps = new Set<string>(priorMember?.anchorSteps ?? []);
    const hasAnchor = (turn: unknown, step: unknown) => anchorSteps.has(`${turn}:${step}`);
    // PTC dispatch events carry no turn/step: a sub-call anchors to its outer
    // run_code call's tool_use anchor, resolved by the parent's callId
    // (checkpointed across windows — ADR-0014).
    const ptcParentAnchors = new Map<string, string>(
      Object.entries(priorMember?.ptcAnchors ?? {}),
    );
    let subagentDescriptor: Record<string, unknown> | null = null;

    const updateEndedAt = (timestamp: string | null): void => {
      if (timestamp !== null && (endedAt === null || timestamp > endedAt)) endedAt = timestamp;
    };
    const pushMessage = (record: MessageRecord): void => {
      if (seedPending && seedUuid !== null && record.parent_uuid === seedUuid
        && stepKeyOf(record.uuid) !== null && stepKeyOf(record.uuid) === stepKeyOf(seedUuid)) {
        record.parent_uuid = seedParentUuid;
      }
      seedPending = false;
      // A re-emitted anchor can be its own seeded parent (two tool/calls of one
      // step straddling the checkpoint): never self-link, or trace()/context()
      // would loop forever.
      if (record.parent_uuid === record.uuid) record.parent_uuid = null;
      recordsOut.push(record);
      lastMessageUuid = record.uuid;
      lastMessageParentUuid = record.parent_uuid;
      // Synthetic tool_use anchors are structural, not transcript content, and
      // are re-emittable across runs (a step's tool/call and assistant/message
      // can land in different windows): counting them would inflate
      // message_count on every straddle.
      if (agentId === null && record.visibility === 'visible' && record.content_type !== 'tool_use') mainMessageCount++;
      updateEndedAt(record.timestamp);
    };
    // A structural tool_use anchor message (provisional or minted): text-less
    // and usage-less; tool_calls/tool_results hang off it downstream. Shared by
    // the durable tool/call branch and the PTC dispatch fallback (ADR-0014).
    const emitAnchorMessage = (uuid: string, timestamp: string | null): void => {
      pushMessage({
        kind: 'message', uuid, session_id: sessionId, type: 'assistant',
        parent_uuid: lastMessageUuid, timestamp, role: 'assistant', text: null,
        content_type: 'tool_use', is_meta: 0, visibility: 'visible', model: currentModel,
        is_sidechain: isSubagent ? 1 : 0, agent_id: agentId,
        input_tokens: null, output_tokens: null, cwd, skill: null, source: sourceName,
      });
    };

    for (const record of records) {
      const timestamp = timestampOfMs(record.time);
      updateEndedAt(timestamp);
      if (timestamp !== null && (memberEndedAt === null || timestamp > memberEndedAt)) memberEndedAt = timestamp;
      switch (record.type) {
        case 'request/header': {
          const config = isRecord(record.data.header) ? record.data.header.config : undefined;
          if (isRecord(config) && typeof config.model === 'string') currentModel = config.model;
          break;
        }
        case 'subagent/descriptor': {
          if (isRecord(record.data)) subagentDescriptor = record.data;
          break;
        }
        case 'session/title': {
          const candidate = record.data.title;
          if (!isSubagent && typeof candidate === 'string' && candidate.length > 0) title = candidate;
          break;
        }
        case 'user/message': {
          const content = record.data.content;
          const text = joinPartText(content, 'text');
          const messageSource = isRecord(record.data.source) ? record.data.source : undefined;
          const sourceKind = typeof messageSource?.kind === 'string' ? messageSource.kind : undefined;
          const isVisibleBotRelay = messageSource?.kind === 'bot'
            && messageSource?.form === 'relay'
            && messageSource?.role !== 'kickoff'
            && messageSource?.silent !== true
            && messageSource?.role !== 'secret';
          // Official DSH IM deliveries use dsh-im's sessions.deliver(), which
          // stamps this exact pair for every channel (Lark, QQ, ...). Match the
          // declared source, not user-visible XML or role alone. Unknown/new
          // IM forms stay conservative until explicitly supported.
          const isVisibleImRelay = messageSource?.kind === 'im'
            && messageSource?.form === 'relay';
          const isVisibleRelay = isVisibleBotRelay || isVisibleImRelay;
          // A user/message whose producer is not the person or a visible relay
          // is context the harness or a plugin put in. Visible relays stay in
          // default retrieval (is_meta: 0) while naming themselves as external
          // input (harness_kind: 'other'). Two producers write the summary that
          // stands in for history: DSH's own compaction and Obelisk's handoff.
          const harnessKind: HarnessKind | null = sourceKind === 'user' ? null
            : isVisibleRelay ? 'other'
              : sourceKind === 'compact-checkpoint' || sourceKind === 'obelisk-context-handoff' ? 'compaction'
                : typeof sourceKind === 'string' ? 'reminder' : 'other';
          const isMeta: 0 | 1 = sourceKind === 'user' || isVisibleRelay ? 0 : 1;
          pushMessage({
            kind: 'message', uuid: userMessageUuid(dbId, record.data.id, record.seq),
            session_id: sessionId, type: 'user', parent_uuid: lastMessageUuid,
            timestamp, role: 'user', text: trunc(text),
            content_type: text !== null ? 'text' : 'unknown', is_meta: isMeta, harness_kind: harnessKind,
            visibility: 'visible', model: null, is_sidechain: isSubagent ? 1 : 0, agent_id: agentId,
            input_tokens: null, output_tokens: null, cwd, skill: null, source: sourceName,
          });
          break;
        }
        case 'assistant/message': {
          const message = isRecord(record.data.message) ? record.data.message : {};
          const turn = record.data.turn;
          const step = record.data.step;
          const { reasoningText, visibleText, hasToolCalls } = classifyAssistantContent(message.content);
          const usage = isRecord(record.data.usage) ? record.data.usage : {};
          const stepUsage = usageFieldsOf({
            input: totalInputTokens(usage),
            cached: usage.cacheReadTokens,
            output: outputTokens(usage),
            reasoning: usage.reasoningTokens,
            hasThinking: Boolean(reasoningText),
          });
          const model = isRecord(message.source) && typeof message.source.model === 'string'
            ? message.source.model
            : currentModel;

          const reasoningUuid = reasoningText !== null ? assistantMessageUuid(dbId, turn, step, 'reasoning') : null;
          // A step with no projectable parts still emits a (text-less) message
          // so its usage is never dropped (CONTRIBUTING: content_type 'unknown').
          const textUuid = visibleText !== null || (reasoningText === null && !hasToolCalls)
            ? assistantMessageUuid(dbId, turn, step, 'text')
            : null;
          const toolUseAnchor = hasToolCalls ? toolUseUuid(dbId, turn, step) : null;
          // Usage lands on the primary (visible) message for this step: the text
          // message when present, else the tool_use anchor, else the thinking one.
          const tokensUuid = textUuid ?? toolUseAnchor ?? reasoningUuid;
          const usageFor = (uuid: string): UsageFields => (uuid === tokensUuid ? stepUsage : { input_tokens: null, output_tokens: null });

          const base = {
            session_id: sessionId, type: 'assistant', timestamp, role: 'assistant', is_meta: 0,
            visibility: 'visible', model, is_sidechain: isSubagent ? 1 : 0, agent_id: agentId,
            cwd, skill: null, source: sourceName,
          } as const;
          if (reasoningUuid !== null) {
            pushMessage({
              kind: 'message', uuid: reasoningUuid, parent_uuid: lastMessageUuid, text: trunc(reasoningText),
              content_type: 'thinking', ...usageFor(reasoningUuid), ...base,
            });
          }
          if (textUuid !== null) {
            pushMessage({
              kind: 'message', uuid: textUuid, parent_uuid: lastMessageUuid, text: trunc(visibleText),
              content_type: visibleText !== null ? 'text' : 'unknown',
              ...usageFor(textUuid), ...base,
            });
          }
          if (toolUseAnchor !== null) {
            emittedAnchors.add(toolUseAnchor);
            anchorSteps.add(`${turn}:${step}`);
            pushMessage({
              kind: 'message', uuid: toolUseAnchor, parent_uuid: lastMessageUuid, text: null,
              content_type: 'tool_use', ...usageFor(toolUseAnchor), ...base,
            });
          }
          // tool_call records come from the durable tool/call events, not from
          // the content parts (a step's tool/call may land in an earlier frame).
          break;
        }
        // The durable tool/call event carries the call's identity and the nonce
        // that identifies the invoking session (ADR-0008). Its message anchor is
        // the deterministic tool_use uuid for the same (turn, step) — no state.
        case 'tool/call': {
          const data = record.data;
          const nativeCallId = typeof data.callId === 'string' ? data.callId : null;
          if (nativeCallId === null) break;
          const toolName = typeof data.name === 'string' ? data.name : 'tool';
          const args = parseToolArguments(data.arguments);
          const anchor = toolUseUuid(dbId, data.turn, data.step);
          // Any call (typically run_code) may parent PTC dispatch sub-calls.
          ptcParentAnchors.set(nativeCallId, anchor);
          // The anchor message must exist even when this step's assistant/message
          // has no tool-call part (or never landed): tool_calls and tool_results
          // are filtered by message_uuid downstream, and the ADR-0008 nonce
          // resolver walks this anchor to the session.
          if (!emittedAnchors.has(anchor) && !stepsWithCanonicalAnchor.has(`${data.turn}:${data.step}`) && !hasAnchor(data.turn, data.step)) {
            emittedAnchors.add(anchor);
            anchorSteps.add(`${data.turn}:${data.step}`);
            emitAnchorMessage(anchor, timestamp);
          }
          recordsOut.push({
            kind: 'tool_call', id: callId(dbId, nativeCallId),
            message_uuid: anchor, session_id: sessionId,
            name: toolName, presentation: toolName === 'skill' ? 'skill' : 'default',
            input_json: truncJson(args) ?? '{}', file_path: dshToolFilePath(toolName, isRecord(args) ? args : null),
          });
          break;
        }
        case 'tool/result': {
          const message = isRecord(record.data.message) ? record.data.message : {};
          const source = isRecord(message.source) ? message.source : {};
          if (typeof source.callId !== 'string') break;
          const toolId = callId(dbId, source.callId);
          // A settled call can never gain new PTC dispatches — upstream settles
          // every sub-call before the outer result lands — so prune its anchor
          // mapping (and any nested sub-call ids under it): the checkpointed
          // map holds only in-flight calls, not every call the log ever saw.
          ptcParentAnchors.delete(source.callId);
          for (const key of [...ptcParentAnchors.keys()]) {
            if (key.startsWith(`${source.callId}:`)) ptcParentAnchors.delete(key);
          }
          const content = toolResultContent(message.content);
          recordsOut.push({
            kind: 'tool_result', tool_use_id: toolId,
            message_uuid: toolUseUuid(dbId, record.data.turn, record.data.step),
            session_id: sessionId, content: trunc(content), file_path: null,
            is_error: toolResultIsError(record.data, message, formatVersion),
          });
          // Subagent spawns are self-contained in their result text, so the link
          // survives any parse window (the spawn tool/call may be in an earlier frame).
          const match = SUBAGENT_RESULT_RE.exec(content);
          if (match !== null && match[1]) {
            subagentPart(canonicalDeepseekTreeSessionId(match[1], meta.scope, sourceName)).parent_tool_use_id = toolId;
          }
          break;
        }
        // PTC/code-mode inner calls never get tool/call or tool/result events —
        // the settle event is their only durable record, projecting as one
        // tool_call + one tool_result anchored to the outer run_code call
        // (ADR-0014). Both spellings: tool/code-dispatch (v0–v2),
        // tool/ptc-dispatch (v3). *-dispatch-start carries only timing.
        case 'tool/ptc-dispatch':
        case 'tool/code-dispatch': {
          const data = record.data;
          const subCallId = typeof data.subCallId === 'string' && data.subCallId.length > 0 ? data.subCallId : null;
          const parentCallId = typeof data.parentCallId === 'string' && data.parentCallId.length > 0 ? data.parentCallId : null;
          if (subCallId === null || parentCallId === null) break;
          let anchor = ptcParentAnchors.get(parentCallId);
          if (anchor === undefined) {
            // The outer tool/call predates this cursor window (or the parent
            // is itself a nested sub-call): mint a deterministic anchor so the
            // sub-call group still has a message to hang on. Minted once —
            // the checkpointed map keeps later windows from re-emitting it.
            anchor = `${dbId}:ptc:${encodeURIComponent(parentCallId)}`;
            ptcParentAnchors.set(parentCallId, anchor);
            if (!emittedAnchors.has(anchor)) {
              emittedAnchors.add(anchor);
              emitAnchorMessage(anchor, timestamp);
            }
          }
          // A nested run_code's own dispatches resolve through this sub-call.
          ptcParentAnchors.set(subCallId, anchor);
          const toolName = typeof data.name === 'string' ? data.name : 'tool';
          // Unlike tool/call, dispatch arguments are already-parsed JSON.
          const args = data.arguments;
          const subToolId = callId(dbId, subCallId);
          recordsOut.push({
            kind: 'tool_call', id: subToolId,
            message_uuid: anchor, session_id: sessionId,
            name: toolName, presentation: toolName === 'skill' ? 'skill' : 'default',
            input_json: truncJson(args) ?? '{}', file_path: dshToolFilePath(toolName, isRecord(args) ? args : null),
          });
          recordsOut.push({
            kind: 'tool_result', tool_use_id: subToolId,
            message_uuid: anchor, session_id: sessionId,
            content: trunc(toolResultContent(data.content)), file_path: null,
            // `error` was only added upstream on 2026-09-12; older settle
            // events carry `isError` alone.
            is_error: data.isError === true || data.error !== undefined ? 1 : 0,
          });
          break;
        }
        default:
          break;
      }
    }

    if (isSubagent) {
      const descriptor = subagentDescriptor ?? {};
      // Continuable-mode descriptors carry agentProvider/agentModel; one-shot
      // descriptors only carry `provider` (the subagents provider name).
      const agentType = typeof descriptor.agentProvider === 'string'
        ? descriptor.agentProvider
        : typeof descriptor.agentModel === 'string'
          ? descriptor.agentModel
          : typeof descriptor.provider === 'string'
            ? descriptor.provider
            : null;
      const part = subagentPart(agentId as string);
      part.agent_type = agentType;
      part.description = typeof descriptor.label === 'string' ? descriptor.label : null;
      const startedMs = typeof header.createdAt === 'number' ? header.createdAt : null;
      // Duration spans the member's own events, not the tree-wide endedAt.
      const endedMs = memberEndedAt !== null ? new Date(memberEndedAt).getTime() : null;
      part.duration_ms = startedMs !== null && endedMs !== null ? Math.max(0, endedMs - startedMs) : null;
      // total_tokens is derived at query time from the sidechain messages (ADR-0010).
    }
    // One member = one record: every checkpointed facet of this member is
    // written or omitted together (ADR-0014 v2 shape).
    const memberState: MemberState = {
      agentId: member.agentId,
      headerHash: snap.headerHash,
      inode: snap.stat.ino,
      count: snap.count,
      prefixHash: snap.prefixHash,
    };
    if (lastMessageUuid !== null) {
      memberState.lastMessageUuid = lastMessageUuid;
      memberState.lastMessageParentUuid = lastMessageParentUuid;
    }
    if (anchorSteps.size > 0) memberState.anchorSteps = [...anchorSteps];
    if (seededPrefixObserved !== null) memberState.seededPrefix = seededPrefixObserved;
    if (ptcParentAnchors.size > 0) memberState.ptcAnchors = Object.fromEntries(ptcParentAnchors);
    nextState.members[member.path] = memberState;
    maxMtime = Math.max(maxMtime, snap.stat.mtimeMs);
    totalCount += snap.count;
  }

  for (const [agent, part] of subagentParts) {
    recordsOut.push({ kind: 'subagent', agent_id: agent, session_id: sessionId, ...part });
  }

  const rootHeader = meta.members[0]?.header ?? {};
  recordsOut.push({
    kind: 'session', id: sessionId, title,
    project: projectSlugFromPath(typeof rootHeader.cwd === 'string' ? rootHeader.cwd : null) ?? unit.project ?? null,
    started_at: typeof rootHeader.createdAt === 'number' ? new Date(rootHeader.createdAt).toISOString() : null,
    ended_at: endedAt, git_branch: null,
    version: typeof rootHeader.version === 'number' ? String(rootHeader.version) : null,
    message_count: mainMessageCount, countMode: fast ? 'delta' : 'total',
    jsonl_path: unit.key, source: sourceName,
  });

  // A tree is one session timeline: emit messages in the same canonical
  // (timestamp, uuid) order the SQLite round-trip uses, so a fresh parse and
  // a persisted read assemble identically (ADR-0007). Non-message records are
  // keyed maps downstream; their emission order is irrelevant.
  const messages = recordsOut.filter((r) => r.kind === 'message') as MessageRecord[];
  messages.sort((a, b) => (a.timestamp ?? '') === (b.timestamp ?? '')
    ? a.uuid.localeCompare(b.uuid)
    : (a.timestamp ?? '').localeCompare(b.timestamp ?? ''));
  const others = recordsOut.filter((r) => r.kind !== 'message');
  yield* [...others, ...messages];
  return encodeCursor(maxMtime, totalCount, nextState);
}

function rawDeepseek(rootDir: string, input: RawLookup, sourceName: string): RawRecord | null {
  const uuid = input.messageUuid;
  let rawSessionId: string | null = null;
  let scope: string | null = null;
  let finder: ((value: Record<string, unknown>) => boolean) | null = null;
  const escapedSource = sourceName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const userMatch = new RegExp(`^${escapedSource}:([^:]+):([0-9a-f]{64}):u(.+)$`).exec(uuid);
  const assistantMatch = new RegExp(`^${escapedSource}:([^:]+):([0-9a-f]{64}):t(\\d+):s(\\d+):(reasoning|text|tool_use)$`).exec(uuid);
  if (userMatch !== null) {
    rawSessionId = decodeURIComponent(userMatch[1]!);
    scope = userMatch[2]!;
    const captured = userMatch[3]!;
    finder = (value) => (
      value.type === 'user/message'
      && isRecord(value.data)
      && (value.data.id === captured || value.seq === Number(captured))
    );
  } else if (assistantMatch !== null) {
    rawSessionId = decodeURIComponent(assistantMatch[1]!);
    scope = assistantMatch[2]!;
    const turn = Number(assistantMatch[3]);
    const step = Number(assistantMatch[4]);
    finder = (value) => (
      value.type === 'assistant/message'
      && isRecord(value.data)
      && value.data.turn === turn
      && value.data.step === step
    );
  }
  if (rawSessionId === null || finder === null) return null;
  if (input.agentId !== null && typeof input.agentId === 'string') {
    const agentMatch = new RegExp(`^${escapedSource}:([^:]+):([0-9a-f]{64})$`).exec(input.agentId);
    if (agentMatch !== null && agentMatch[1]) {
      rawSessionId = decodeURIComponent(agentMatch[1]);
      scope = agentMatch[2]!;
    }
  }
  const path = typeof input.session?.jsonl_path === 'string' && input.agentId === null
    ? input.session.jsonl_path
    : findSessionFile(rootDir, rawSessionId, scope);
  if (path === null || !existsSync(path)) return null;

  let found: string | null = null;
  let text: string;
  if (path.endsWith('.jsonl.zstd')) {
    const buffer = readFileSync(path);
    const { frames } = scanZstdFrames(buffer);
    text = decodeFrames(buffer, frames, 0);
  } else {
    text = readFileSync(path, 'utf8');
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (isRecord(value) && finder(value)) {
      found = line;
      break;
    }
  }
  if (found === null) return null;

  let messageText: string | null = null;
  try {
    const value: unknown = JSON.parse(found);
    if (isRecord(value)) {
      const data = isRecord(value.data) ? value.data : {};
      if (value.type === 'user/message') {
        messageText = joinPartText(data.content, 'text');
      } else if (value.type === 'assistant/message') {
        const message = isRecord(data.message) ? data.message : {};
        messageText = joinPartText(message.content, 'text');
      }
    }
  } catch {
    /* malformed source line */
  }
  return { text: found, totalLength: found.length, offset: 0, limit: found.length, hasMore: false, messageText };
}

/** Resolve the DeepSeek Harness sessions root: `$DSH_HOME/sessions` or `~/.dsh/sessions`. */
function deepseekSessionsRoot(homeDir = homedir()): string {
  const env = process.env.DSH_HOME;
  const home = env !== undefined && env.trim().length > 0 ? env : join(homeDir, '.dsh');
  // Match DSH's resolveDshHome(): expand only bare ~ and the two supported
  // home-relative prefixes, then resolve relative overrides against cwd.
  const expanded = home === '~' ? homeDir
    : home.startsWith('~/') || home.startsWith('~\\') ? join(homeDir, home.slice(2))
    : home;
  return join(resolve(expanded), 'sessions');
}

const PI_ONLY_BODY_TYPES = new Set([
  'message',
  'custom_message',
  'model_change',
  'thinking_level_change',
  'title',
  'session_info',
  'branch_summary',
]);

function inspectStandaloneDshFile(filePath: string): DshHeader | null {
  const lower = filePath.toLowerCase();
  const isZstd = lower.endsWith('.jsonl.zstd');
  if (!isZstd && !lower.endsWith('.jsonl')) return null;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  let header: DshHeader | null;
  try {
    header = scanDshFileForDiscovery(filePath, undefined, {
      maxFrames: 1,
      shouldComputePrefixHash: () => false,
    })?.header ?? null;
  } catch {
    return null;
  }
  if (!header || typeof header.id !== 'string' || header.id.length === 0) return null;
  if (typeof (header as Record<string, unknown>).harness === 'string') return null;

  const formatVersion = header.version === undefined ? 0 : header.version;
  if (
    typeof formatVersion !== 'number'
    || !Number.isSafeInteger(formatVersion)
    || formatVersion < MIN_FORMAT_VERSION
    || formatVersion > MAX_FORMAT_VERSION
    || (header.cwd !== undefined && typeof header.cwd !== 'string')
    || (header.parentSession !== undefined && typeof header.parentSession !== 'string')
  ) {
    return null;
  }

  if (isZstd) return header;

  // Plain `.jsonl`: verify DSH slash-namespaced body events (`user/message`, `assistant/message`, etc.)
  // Read only a bounded 256 KB prefix rather than loading multi-hundred-MB transcripts twice.
  try {
    const fd = openSync(filePath, 'r');
    let text: string;
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      const n = readSync(fd, buf, 0, buf.length, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
    let sawSlashEvent = false;
    let bodyCount = 0;
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(obj) || typeof obj.type !== 'string') continue;
      if (obj.type === 'session') continue;
      bodyCount++;
      if (PI_ONLY_BODY_TYPES.has(obj.type)) return null;
      if (obj.type.includes('/')) sawSlashEvent = true;
      if (bodyCount >= 32 && sawSlashEvent) break;
    }
    const hasPathHint = /(?:^|[\\/])\.(?:dsh|dsbot)(?:[\\/]|$)/i.test(filePath);
    if (!sawSlashEvent && !(bodyCount === 0 && hasPathHint)) return null;
  } catch {
    return null;
  }

  return header;
}

function discoverStandaloneDsh(targetPath: string, sourceName: string): IndexUnit[] | null {
  const resolved = normalize(targetPath);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    return null;
  }

  const headerByPath = new Map<string, DshHeader>();
  const candidatePaths: string[] = [];
  if (st.isFile()) {
    const mainHeader = inspectStandaloneDshFile(resolved);
    if (mainHeader === null) return null;
    headerByPath.set(resolved, mainHeader);
    candidatePaths.push(resolved);
    // Also inspect direct sibling files in the same directory so parent/subagent DSH trees stay connected
    try {
      for (const entry of readdirSync(dirname(resolved), { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const sib = normalize(join(dirname(resolved), entry.name));
        if (sib === resolved) continue;
        const sibHeader = inspectStandaloneDshFile(sib);
        if (
          sibHeader
          && (sibHeader.parentSession === mainHeader.id
            || mainHeader.parentSession === sibHeader.id
            || (mainHeader.parentSession && sibHeader.parentSession === mainHeader.parentSession))
        ) {
          headerByPath.set(sib, sibHeader);
          candidatePaths.push(sib);
        }
      }
    } catch {
      // Single-file fallback
    }
  } else if (st.isDirectory()) {
    const stack = [resolved];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = normalize(join(cur, entry.name));
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          const h = inspectStandaloneDshFile(full);
          if (h !== null) {
            headerByPath.set(full, h);
            candidatePaths.push(full);
          }
        }
      }
    }
  } else {
    return null;
  }

  if (candidatePaths.length === 0) return null;

  const rawIdByPath = new Map<string, string>();
  const headersByScopedId = new Map<string, DshHeader>();
  for (const p of candidatePaths) {
    const h = headerByPath.get(p) ?? inspectStandaloneDshFile(p);
    if (!h || typeof h.id !== 'string') continue;
    headerByPath.set(p, h);
    rawIdByPath.set(p, h.id);
    headersByScopedId.set(`${projectScope(h.cwd)}\0${h.id}`, h);
  }

  const membersByRootKey = new Map<string, { scope: string; rootRawId: string; paths: string[] }>();
  for (const [p, rawId] of rawIdByPath) {
    const h = headerByPath.get(p)!;
    const scope = projectScope(h.cwd);
    const rootRawId = resolveRootRawId(rawId, h, headersByScopedId);
    const key = `${scope}\0${rootRawId}`;
    const g = membersByRootKey.get(key) ?? { scope, rootRawId, paths: [] };
    g.paths.push(p);
    membersByRootKey.set(key, g);
  }

  const units: IndexUnit[] = [];
  for (const group of membersByRootKey.values()) {
    const rootPath = group.paths.find((p) => rawIdByPath.get(p) === group.rootRawId) ?? group.paths[0]!;
    const sessionId = canonicalDeepseekTreeSessionId(group.rootRawId, group.scope, sourceName);
    const members: TreeMember[] = [...group.paths]
      .sort((a, b) => (a === rootPath ? -1 : b === rootPath ? 1 : a.localeCompare(b)))
      .map((p) => {
        const h = headerByPath.get(p)!;
        const rawId = rawIdByPath.get(p)!;
        const isSubagent = p !== rootPath && typeof h.parentSession === 'string' && h.parentSession.length > 0;
        return {
          path: p,
          rawId,
          dbId: canonicalDeepseekTreeSessionId(rawId, group.scope, sourceName),
          agentId: isSubagent ? canonicalDeepseekTreeSessionId(rawId, group.scope, sourceName) : null,
          isSubagent,
          header: h,
        };
      });
    const rootHeader = headerByPath.get(rootPath)!;
    units.push({
      key: rootPath,
      sessionId,
      project: projectSlugFromPath(typeof rootHeader.cwd === 'string' ? rootHeader.cwd : null) ?? undefined,
      meta: {
        kind: 'session-tree',
        scope: group.scope,
        rootRawId: group.rootRawId,
        members,
        snapshotRequired: true,
      } satisfies TreeUnitMeta,
    });
  }
  return units.length > 0 ? units : null;
}

export function createDshProvider({
  rootDir,
  config,
}: {
  rootDir: string;
  config: DshFamilyConfig;
}): ProviderAdapter {
  return {
    name: config.source,
    descriptor: {
      id: config.source,
      name: config.displayName,
      vendor: config.vendor,
      defaultRoot: rootDir,
      color: config.color,
    },
    indexVersionMarker: config.indexVersionMarker,
    watchTargets: (configuredRoot) => [{ kind: 'tree', path: configuredRoot, filter: TRANSCRIPT_FILE_FILTER }],
    discover: (ctx) => discoverAt(rootDir, ctx, config.source),
    discoverStandalone: (targetPath) => discoverStandaloneDsh(targetPath, config.source),
    parse: (unit, cursor) => parse(unit, cursor, config.source),
    raw: (input) => rawDeepseek(rootDir, input, config.source),
  };
}

export function createDeepseekProvider({
  homeDir = homedir(),
  rootDir = deepseekSessionsRoot(homeDir),
}: { homeDir?: string; rootDir?: string } = {}): ProviderAdapter {
  return createDshProvider({
    rootDir,
    config: {
      source: 'deepseek',
      displayName: 'DeepSeek Harness',
      vendor: 'DeepSeek',
      color: '#4d6bfe',
      indexVersionMarker: DEEPSEEK_CANONICAL_TRANSCRIPT_MARKER,
    },
  });
}
