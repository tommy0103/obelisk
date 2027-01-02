// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex provider adapter in Core (see docs/adr/0001).
//
// Pure: discovers Codex rollout files and parses one into a record stream. It
// never touches the Obelisk database. A v4 checkpoint supports a cooperative
// append path that reads only new bytes; the existing prefix-hash path remains
// available for verified appends, while replacements, truncations, legacy
// cursors, and unterminated tails fall back to a complete snapshot. The whole-
// file scan remains necessary for event_msg ↔ response_item dedup, but it
// retains only bounded checkpoint state instead of every parsed JSON object.

import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, posix, relative, resolve, win32 } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

import {
  TRANSCRIPT_FILE_FILTER, trunc, truncJson, filePath, resolveToolPath, readLines, readLinesIter, tryRealpath, extractHarnessKind,
  discoverCodexJsonlFiles, normalizeObservedCwd, projectSlugFromPath, sourceInventoryIssue,
  codexRawId, codexDbId, codexCallId, codexLineUuid, codexParentThreadId,
  codexIsGuardianThread, codexAgentNickname, codexAgentRole, codexAgentPath, codexSpawnDepth, codexUsage, codexReasoningText,
  codexEventText, codexMessagePayloadText, codexVisibleMessageKey,
  codexToolInput, codexToolOutput,
  isSkillInstructions,
  readCodexRolloutInfo, normalizeTranscriptTimestamp,
  isCodexCompressedPath, isCodexTranscriptPath, readZstdLines,
  readCodexBufferLines, readCodexLines,
} from '../parsing.ts';

import { RetryableSourceReadError } from './source-read-error.ts';

import type {
  Cursor,
  DiscoverContext,
  HarnessKind,
  TranscriptRecord,
  IndexUnit,
  MessageRecord,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  SessionRecord,
  SubagentRecord,
} from './types.ts';

export const name = 'codex';
// v8 groups root and multi-depth descendant rollouts into atomic root-tree
// IndexUnits with per-member ADR-0013 cursors, suppresses rootless orphans,
// links dual-format spawn_agent tool calls (UUID and 0.171+ agent_path), and
// splits multi-turn subagent tasks on send_input and settled-turn send_message.
// v7 hides inherited parent context in forked subagent rollouts, ignores copied
// parent session_meta timestamps when computing subagent duration_ms, and
// projects response_item:agent_message inter-agent deliveries.
// v6 backfills `response_item` reasoning summaries, per-step multi-call token
// attribution (including tool-only and silent encrypted-reasoning steps),
// duplicate `total_token_usage` suppression, and subagent cumulative totals.
// v5 normalized transcript timestamps and session bounds to canonical UTC ms.
// v9 preserves `compacted` checkpoints as non-causal summaries keyed by source
// line coordinate (plaintext or empty for opaque checkpoints), attributed to the
// owning subagent run and excluding inherited fork prefixes.
// v10 indexes ordinary user forks and saved side chats as independent sessions.
const CODEX_CANONICAL_TRANSCRIPT_MARKER = '__codex_canonical_transcript_v10__';
const CODEX_SESSIONS_DIR = 'sessions';
const CODEX_ARCHIVED_SESSIONS_DIR = 'archived_sessions';
// The name Codex gives a thread's rollout. Other names say nothing about the content.
const CODEX_ROLLOUT_NAME_RE = /^rollout-.+-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$/;

const HIDDEN_CONTEXT_ENVELOPE_RE = /^\s*<(environment_context|codex_internal_context)\b[^>]*>[\s\S]*<\/\1>\s*$/;
const APPLY_PATCH_MOVE_RE = /^\*\*\* Move to:[ \t]+/m;
const APPLY_PATCH_FILE_RE = /^\*\*\* (?:Update|Add|Delete) File:[ \t]+(.+?)\r?$/gm;
const NON_LOCAL_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

function extractApplyPatchFilePath(input: unknown, currentCwd: string | null): string | null {
  let raw: string | null = null;
  if (typeof input === 'string') {
    raw = input;
  } else if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (typeof record.input === 'string') raw = record.input;
    else if (typeof record.patch === 'string') raw = record.patch;
  }
  if (raw === null || APPLY_PATCH_MOVE_RE.test(raw)) return null;
  const paths = new Set<string>();
  APPLY_PATCH_FILE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = APPLY_PATCH_FILE_RE.exec(raw)) !== null) {
    const resolved = resolveToolPath(match[1] ?? '', currentCwd);
    if (resolved === null) return null;
    paths.add(resolved);
    if (paths.size > 1) return null;
  }
  if (paths.size !== 1) return null;
  return [...paths][0]!;
}

function codexToolFilePath(name: string, input: unknown, currentCwd: string | null): string | null {
  if (name === 'apply_patch') return extractApplyPatchFilePath(input, currentCwd);
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (name === 'view_image') {
      const raw = typeof record.path === 'string' ? record.path.trim() : '';
      if (!raw || NON_LOCAL_URI_SCHEME_RE.test(raw)) return null;
      return resolveToolPath(raw, currentCwd);
    }
    const fp = filePath(name, record);
    if (fp !== null) return resolveToolPath(fp, currentCwd);
  }
  return null;
}

function messageVisibility(role: string, text: string | null): 'visible' | 'hidden' {
  return role === 'user' && typeof text === 'string' && HIDDEN_CONTEXT_ENVELOPE_RE.test(text)
    ? 'hidden'
    : 'visible';
}

function codexTranscriptDirs(rootDir: string): string[] {
  return [
    join(rootDir, CODEX_SESSIONS_DIR),
    join(rootDir, CODEX_ARCHIVED_SESSIONS_DIR),
  ];
}

export function defaultCodexHome({
  env = process.env,
  homeDir = homedir(),
  cwd = process.cwd(),
}: {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cwd?: string;
} = {}): string {
  const fromEnv = env['CODEX_HOME'];
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    const trimmed = fromEnv.trim();
    const expanded = trimmed === '~'
      ? homeDir
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(homeDir, trimmed.slice(2))
        : trimmed;
    return normalize(resolve(cwd, expanded));
  }
  return join(homeDir, '.codex');
}

function isWindowsCodexPath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\');
}

function normalizeCodexPath(dir: string): string {
  const useWin32 = process.platform === 'win32' || isWindowsCodexPath(dir);
  const pathImpl = useWin32 ? win32 : posix;
  const norm = pathImpl.normalize(dir);
  const parsedRoot = pathImpl.parse(norm).root;
  if (norm.length > parsedRoot.length && (norm.endsWith('/') || (useWin32 && norm.endsWith('\\')))) {
    return norm.slice(0, -1);
  }
  return norm;
}

function codexPathKey(dir: string): string {
  return normalizeCodexPath(dir);
}

function codexTryRealpath(path: string): string | null {
  try {
    const real = tryRealpath(path);
    return real === null ? null : normalizeCodexPath(real);
  } catch { return null; }
}

function codexPathThroughExistingAncestor(path: string): string {
  const useWin32 = process.platform === 'win32' || isWindowsCodexPath(path);
  const pathImpl = useWin32 ? win32 : posix;
  const normalized = normalizeCodexPath(path);
  let current = normalized;
  const suffix: string[] = [];
  while (true) {
    const real = codexTryRealpath(current);
    if (real !== null) return normalizeCodexPath(join(real, ...suffix.reverse()));
    const parent = pathImpl.dirname(current);
    if (parent === current) return normalized;
    suffix.push(pathImpl.basename(current));
    current = parent;
  }
}

function canonicalCodexRoot(rootDir: string): string {
  if (isWindowsCodexPath(rootDir) && process.platform !== 'win32') {
    return normalizeCodexPath(rootDir);
  }
  const resolved = codexPathThroughExistingAncestor(resolve(rootDir));
  return normalizeCodexPath(resolved);
}

function lexicalCodexRoot(rootDir: string): string {
  if (isWindowsCodexPath(rootDir) && process.platform !== 'win32') {
    return normalizeCodexPath(rootDir);
  }
  return normalizeCodexPath(resolve(rootDir));
}

function codexScopeForPath(rootDir: string, defaultRoot: string): string | null {
  if (codexPathKey(rootDir) === codexPathKey(defaultRoot)) return null;
  const rootIdentity = codexDirectoryIdentity(rootDir);
  if (rootIdentity !== null && rootIdentity === codexDirectoryIdentity(defaultRoot)) return null;
  return codexScopedRootId(rootDir);
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) start++;
  while (end > start && value.charCodeAt(end - 1) === 45) end--;
  return value.slice(start, end);
}

function codexScopedRootId(rootDir: string): string {
  const norm = normalizeCodexPath(rootDir);
  const useWin32 = process.platform === 'win32' || isWindowsCodexPath(norm);
  const rawBase = useWin32 ? win32.basename(norm) : basename(norm);
  const label = trimHyphens(rawBase.replace(/[^a-zA-Z0-9._-]+/g, '-')).slice(0, 24) || 'root';
  const hash = createHash('sha256').update(`codex-root-v1\0${norm}`).digest('hex').slice(0, 8);
  return `${label}-${hash}`;
}

function legacyCodexRootScope(rootDir: string, homeDir: string): string | null {
  const lexicalRoot = lexicalCodexRoot(rootDir);
  const defaultRoot = lexicalCodexRoot(join(homeDir, '.codex'));
  if (codexPathKey(lexicalRoot) === codexPathKey(defaultRoot)) return null;
  const useWin32 = process.platform === 'win32' || isWindowsCodexPath(lexicalRoot);
  const rawBase = useWin32 ? win32.basename(lexicalRoot) : basename(lexicalRoot);
  const label = trimHyphens(rawBase.replace(/[^a-zA-Z0-9._-]+/g, '-')).slice(0, 24) || 'root';
  const hash = createHash('sha256').update(`codex-root-v1\0${lexicalRoot}`).digest('hex').slice(0, 8);
  return `${label}-${hash}`;
}

export function codexRootScope(rootDir: string, homeDir: string = homedir()): string | null {
  return codexScopeForPath(canonicalCodexRoot(rootDir), canonicalCodexRoot(join(homeDir, '.codex')));
}

function codexMessagePrefix(sessionId: string): string {
  const scoped = /^codex:([^:]+):[^:]+$/.exec(sessionId);
  return scoped !== null ? `codex:${scoped[1]}:` : 'codex:';
}

function pathInside(dir: string, targetPath: string): boolean {
  const useWin32 = process.platform === 'win32' || (isWindowsCodexPath(dir) && isWindowsCodexPath(targetPath));
  const pathImpl = useWin32 ? win32 : posix;
  const rel = pathImpl.relative(codexPathKey(dir), codexPathKey(targetPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel);
}

function sameCodexRootPath(a: string, b: string): boolean {
  return codexPathKey(canonicalCodexRoot(a)) === codexPathKey(canonicalCodexRoot(b));
}

const CODEX_ZST_CURSOR_TAG = 'codex-zst-v2';
const CODEX_ZST_LEGACY_CURSOR_TAG = 'codex-zst-v1';
const CODEX_ZST_META_CURSOR_TAG = ':codex-zst-meta-v1:';
const CODEX_BASIC_CURSOR_TAG = 'codex-basic-v2';
// Marks a file that is another copy of a rollout the index reads elsewhere. It
// has the fields of a basic cursor, and its line count tells which copy is longer.
const CODEX_COPY_CURSOR_TAG = 'codex-copy-v1';
const CODEX_STORE_CURSOR_TAG = ':codex-store-v1:';
const CODEX_MAX_TREE_MEMBERS = 8192;

interface CodexPendingSpawnPath {
  readonly toolId: string;
  readonly agentType: string | null;
  readonly description: string | null;
}

interface CodexTreeMemberSpec {
  readonly path: string;
  readonly threadRawId: string;
  readonly parentThreadId: string | null;
  readonly parentAgentId: string | null;
  readonly depth: number;
  readonly agentPath: string | null;
  readonly agentRole?: string | null;
  readonly agentNickname?: string | null;
  readonly guardian: boolean;
  readonly verifiedDeviceShift?: boolean;
  readonly verifiedContinuity?: CodexVerifiedContinuityToken;
  readonly identityOnly?: boolean;
  readonly identityStat?: CodexStats;
  readonly historicalAliases?: { sessionId?: string; cursor: string; path: string; verifiedDeviceShift?: boolean }[];
}

interface CodexGuardianRetractionSpec {
  readonly path: string;
  readonly threadRawId: string | null;
  readonly legacyGuardian?: { sessionId: string; mtime: number };
}

interface CodexTreeCursorState {
  readonly rootTreeV1: true;
  readonly treeMembers: Record<string, string>;
  readonly treeSpawnDir: Record<string, string | null>;
  readonly pendingSpawnPaths: Record<string, CodexPendingSpawnPath>;
}

/** Shows that compressed roots of one thread have the same content while no signature changes. */
interface CodexDuplicateProof {
  paths: string[];
  digest: string;
  signatures: string[];
}

type CodexZstCursorMeta =
  | { kind: 'empty' }
  | { kind: 'guardian' }
  | {
    kind: 'child';
    threadRawId: string;
    parentThreadId: string;
    agentPath?: string | null;
    agentRole?: string | null;
    agentNickname?: string | null;
    depth?: number | null;
  }
  | {
    kind: 'root';
    threadRawId: string;
    project: string | null;
    startedAt: string | null;
    endedAt: string | null;
    gitBranch: string | null;
    version: string | null;
    threadTitle: string | null;
    duplicateProof?: CodexDuplicateProof;
    rootTreeV1?: true;
    treeMembers?: Record<string, string>;
    treeSpawnDir?: Record<string, string | null>;
    pendingSpawnPaths?: Record<string, CodexPendingSpawnPath>;
  };

type CodexZstMetaParseResult =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'valid'; meta: CodexZstCursorMeta };

interface CodexDirectoryIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly birthtimeMs: number;
}

interface CodexStoreCheckpoint {
  readonly identity: string;
  readonly birthtimeNs?: string;
  readonly aliases: string[];
  readonly defaultOwner: boolean;
}

type CodexStoreParseResult =
  | { status: 'absent' }
  | { status: 'invalid' }
  | { status: 'valid'; store: CodexStoreCheckpoint };

function parseCodexDirectoryIdentity(identity: string | null | undefined): CodexDirectoryIdentity | null {
  if (typeof identity !== 'string') return null;
  const parts = identity.split(':');
  if (parts.length !== 3) return null;
  const [dev, ino, birthtimeStr] = parts;
  if (!/^[1-9]\d*$/.test(dev!) || !/^[1-9]\d*$/.test(ino!)) return null;
  const birthtimeMs = Number(birthtimeStr);
  if (!Number.isFinite(birthtimeMs) || birthtimeMs < 0) return null;
  return { dev: dev!, ino: ino!, birthtimeMs };
}

function codexDirectoryContinuity(
  store: string | CodexStoreCheckpoint | null | undefined,
  liveDirStat: CodexStats | null,
): 'exact' | 'device-shifted' | 'mismatch' {
  if (liveDirStat === null || !liveDirStat.isDirectory() || !usableSourceIdentity(liveDirStat)) return 'mismatch';
  const storeIdentity = typeof store === 'string' ? store : store?.identity;
  const storeBirthtimeNs = typeof store === 'string' ? undefined : store?.birthtimeNs;
  const parsed = parseCodexDirectoryIdentity(storeIdentity);
  if (parsed === null) return 'mismatch';
  const birthtimeMatchesExact = storeBirthtimeNs === undefined
    || (usableBirthtimeNs(liveDirStat.birthtimeNsExact) && storeBirthtimeNs === liveDirStat.birthtimeNsExact);
  if (!birthtimeMatchesExact) return 'mismatch';
  if (parsed.dev === liveDirStat.devExact
    && parsed.ino === liveDirStat.inoExact
    && parsed.birthtimeMs === liveDirStat.birthtimeMs) {
    return 'exact';
  }
  // A usable directory birth time separates a renumbered volume from a newly
  // created replacement or cross-volume copy that reuses the inode.
  if (parsed.ino === liveDirStat.inoExact
    && (storeBirthtimeNs !== undefined || (parsed.birthtimeMs > 0 && liveDirStat.birthtimeMs > 0))
    && parsed.birthtimeMs === liveDirStat.birthtimeMs) {
    return 'device-shifted';
  }
  return 'mismatch';
}

function codexDirectoryIdentity(path: string): string | null {
  try {
    const stat = codexStatSync(path);
    return stat.isDirectory() && usableSourceIdentity(stat)
      ? `${stat.devExact}:${stat.inoExact}:${stat.birthtimeMs}`
      : null;
  } catch { return null; }
}

function codexStoreKey(store: CodexStoreCheckpoint): string {
  return `${store.identity}\0${store.birthtimeNs ?? ''}`;
}

function decodeStrictBase64Url(payload: unknown): Buffer | null {
  if (typeof payload !== 'string' || payload.length === 0 || payload.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null;
  const decoded = Buffer.from(payload, 'base64url');
  return decoded.toString('base64url') === payload ? decoded : null;
}

interface CodexCursorDecodeCache {
  readonly storeBySuffix: Map<string, CodexStoreParseResult>;
  readonly zstMetaByCursor: Map<string, CodexZstMetaParseResult>;
  readonly cursorByValue: Map<string, DecodedCodexCursor | null>;
}

let activeCodexDecodeCache: CodexCursorDecodeCache | null = null;

function withCodexCursorDecodeCache<T>(work: () => T): T {
  if (activeCodexDecodeCache !== null) return work();
  activeCodexDecodeCache = {
    storeBySuffix: new Map(),
    zstMetaByCursor: new Map(),
    cursorByValue: new Map(),
  };
  try {
    return work();
  } finally {
    activeCodexDecodeCache = null;
  }
}

function parseCodexZstMeta(cursor: Cursor): CodexZstMetaParseResult {
  if (cursor === null) return { status: 'absent' };
  const cached = activeCodexDecodeCache?.zstMetaByCursor.get(cursor);
  if (cached !== undefined) return cached;
  const result = parseCodexZstMetaUncached(cursor);
  activeCodexDecodeCache?.zstMetaByCursor.set(cursor, result);
  return result;
}

function parseCodexZstMetaUncached(cursor: string): CodexZstMetaParseResult {
  if (parseCodexStore(cursor).status === 'invalid') return { status: 'invalid' };
  const storeIdx = cursor.indexOf(CODEX_STORE_CURSOR_TAG);
  const withoutStore = storeIdx === -1 ? cursor : cursor.slice(0, storeIdx);
  const metaIdx = withoutStore.indexOf(CODEX_ZST_META_CURSOR_TAG);
  if (metaIdx === -1) return { status: 'absent' };
  const payload = withoutStore.slice(metaIdx + CODEX_ZST_META_CURSOR_TAG.length);
  if (payload.length === 0 || payload.includes(CODEX_ZST_META_CURSOR_TAG)) return { status: 'invalid' };
  const decoded = decodeStrictBase64Url(payload);
  if (decoded === null) return { status: 'invalid' };
  try {
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (!isRecord(value)) return { status: 'invalid' };
    const keys = Object.keys(value);
    if (value.kind === 'empty' && keys.length === 1) return { status: 'valid', meta: { kind: 'empty' } };
    if (value.kind === 'guardian' && keys.length === 1) return { status: 'valid', meta: { kind: 'guardian' } };
    if (value.kind === 'child') {
      const allowedChildKeys = new Set(['kind', 'threadRawId', 'parentThreadId', 'agentPath', 'agentRole', 'agentNickname', 'depth']);
      if (!keys.every((key) => allowedChildKeys.has(key))
        || typeof value.threadRawId !== 'string' || value.threadRawId.length === 0
        || typeof value.parentThreadId !== 'string' || value.parentThreadId.length === 0
        || (value.agentPath !== undefined && !nullableString(value.agentPath))
        || (value.agentRole !== undefined && !nullableString(value.agentRole))
        || (value.agentNickname !== undefined && !nullableString(value.agentNickname))
        || (value.depth !== undefined && value.depth !== null
          && (!Number.isSafeInteger(value.depth) || (value.depth as number) < 0))) {
        return { status: 'invalid' };
      }
      return {
        status: 'valid',
        meta: {
          kind: 'child',
          threadRawId: value.threadRawId,
          parentThreadId: value.parentThreadId,
          ...(value.agentPath !== undefined ? { agentPath: value.agentPath as string | null } : {}),
          ...(value.agentRole !== undefined ? { agentRole: value.agentRole as string | null } : {}),
          ...(value.agentNickname !== undefined ? { agentNickname: value.agentNickname as string | null } : {}),
          ...(value.depth !== undefined ? { depth: value.depth as number | null } : {}),
        },
      };
    }
    if (value.kind === 'root') {
      const allowedRootKeys = new Set([
        'kind', 'threadRawId', 'project', 'startedAt', 'endedAt', 'gitBranch',
        'version', 'threadTitle', 'duplicateProof', 'rootTreeV1', 'treeMembers',
        'treeSpawnDir', 'pendingSpawnPaths',
      ]);
      if (!keys.every((key) => allowedRootKeys.has(key))
        || typeof value.threadRawId !== 'string' || value.threadRawId.length === 0
        || !nullableString(value.project)
        || !nullableString(value.startedAt)
        || !nullableString(value.endedAt)
        || !nullableString(value.gitBranch)
        || !nullableString(value.version)
        || !nullableString(value.threadTitle)
        || (value.duplicateProof !== undefined && (!isRecord(value.duplicateProof)
          || !Array.isArray(value.duplicateProof.paths)
          || !value.duplicateProof.paths.every((path: unknown) => typeof path === 'string')
          || !Array.isArray(value.duplicateProof.signatures)
          || !value.duplicateProof.signatures.every((signature: unknown) => typeof signature === 'string')
          || value.duplicateProof.signatures.length !== value.duplicateProof.paths.length
          || typeof value.duplicateProof.digest !== 'string'
          || !/^[a-f0-9]{64}$/.test(value.duplicateProof.digest)))
        || (value.rootTreeV1 !== undefined && value.rootTreeV1 !== true)
        || (value.treeMembers !== undefined && !isValidTreeMembers(value.treeMembers))
        || (value.treeSpawnDir !== undefined && !isValidTreeSpawnDir(value.treeSpawnDir))
        || (value.pendingSpawnPaths !== undefined && !isValidPendingSpawnPaths(value.pendingSpawnPaths))) {
        return { status: 'invalid' };
      }
      return {
        status: 'valid',
        meta: {
          kind: 'root',
          threadRawId: value.threadRawId,
          project: value.project,
          startedAt: value.startedAt,
          endedAt: value.endedAt,
          gitBranch: value.gitBranch,
          version: value.version,
          threadTitle: value.threadTitle,
          ...(isRecord(value.duplicateProof) && Array.isArray(value.duplicateProof.paths)
            && Array.isArray(value.duplicateProof.signatures) && typeof value.duplicateProof.digest === 'string'
            ? { duplicateProof: { paths: value.duplicateProof.paths, digest: value.duplicateProof.digest,
              signatures: value.duplicateProof.signatures } } : {}),
          ...(value.rootTreeV1 === true ? { rootTreeV1: true as const } : {}),
          ...(value.treeMembers !== undefined ? { treeMembers: value.treeMembers as Record<string, string> } : {}),
          ...(value.treeSpawnDir !== undefined ? { treeSpawnDir: value.treeSpawnDir as Record<string, string | null> } : {}),
          ...(value.pendingSpawnPaths !== undefined ? { pendingSpawnPaths: value.pendingSpawnPaths as Record<string, CodexPendingSpawnPath> } : {}),
        },
      };
    }
  } catch { /* malformed compressed cursor metadata: fail closed */ }
  return { status: 'invalid' };
}

function decodeCodexZstMeta(cursor: Cursor): CodexZstCursorMeta | null {
  const parsed = parseCodexZstMeta(cursor);
  return parsed.status === 'valid' ? parsed.meta : null;
}

function parseCodexStore(cursor: Cursor): CodexStoreParseResult {
  if (cursor === null) return { status: 'absent' };
  const idx = cursor.indexOf(CODEX_STORE_CURSOR_TAG);
  if (idx === -1) return { status: 'absent' };
  const suffix = cursor.slice(idx + CODEX_STORE_CURSOR_TAG.length);
  if (suffix.length === 0 || suffix.includes(CODEX_STORE_CURSOR_TAG)) return { status: 'invalid' };
  const cached = activeCodexDecodeCache?.storeBySuffix.get(suffix);
  if (cached !== undefined) return cached;
  const result = parseCodexStoreSuffix(suffix);
  activeCodexDecodeCache?.storeBySuffix.set(suffix, result);
  return result;
}

function parseCodexStoreSuffix(suffix: string): CodexStoreParseResult {
  const decoded = decodeStrictBase64Url(suffix);
  if (decoded === null) return { status: 'invalid' };
  try {
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (!isRecord(value)
      || typeof value.identity !== 'string'
      || parseCodexDirectoryIdentity(value.identity) === null
      || !Array.isArray(value.aliases)
      || !value.aliases.every((alias: unknown) => typeof alias === 'string')
      || (value.birthtimeNs !== undefined && !usableBirthtimeNs(value.birthtimeNs))
      || (value.defaultOwner !== undefined && typeof value.defaultOwner !== 'boolean')) {
      return { status: 'invalid' };
    }
    return {
      status: 'valid',
      store: {
        identity: value.identity,
        ...(typeof value.birthtimeNs === 'string' ? { birthtimeNs: value.birthtimeNs } : {}),
        aliases: value.aliases,
        defaultOwner: value.defaultOwner === true,
      },
    };
  } catch { /* malformed checkpoint suffix */ }
  return { status: 'invalid' };
}

function codexStoreSuffix(
  identity: string | null | undefined,
  aliases: readonly string[],
  defaultOwner: boolean,
  birthtimeNs?: string,
): string | undefined {
  if (identity == null) return undefined;
  return CODEX_STORE_CURSOR_TAG + Buffer.from(JSON.stringify({
    identity,
    ...(usableBirthtimeNs(birthtimeNs) ? { birthtimeNs } : {}),
    aliases: [...aliases].sort(),
    defaultOwner,
  })).toString('base64url');
}

function encodeCodexZstCursor(
  stat: CodexStats,
  completeLines: number,
  rootScope: string | null = null,
  meta?: CodexZstCursorMeta,
): string {
  const parts = [
    stat.mtimeMs,
    completeLines,
    stat.size,
    stat.ctimeMs,
    stat.inoExact,
    CODEX_ZST_CURSOR_TAG,
    stat.devExact,
  ];
  if (rootScope !== null) parts.push(rootScope);
  const base = parts.join(':');
  if (meta === undefined) return base;
  return `${base}${CODEX_ZST_META_CURSOR_TAG}${Buffer.from(JSON.stringify(meta)).toString('base64url')}`;
}

// Cursor format: `${mtime}:${lines}:${completeLineOffset}:${ctimeMs}:${ino}`.
// mtime+ctime+source identity still let discovery notice same-millisecond
// rewrites. The provider state carries sourceSize because the outer size field
// is now the safe restart offset, not the current EOF.
function codexCursorSignatureDiffers(cursor: string, filePath: string, expectedRootScope: string | null = null): boolean {
  const stat = codexStatSync(filePath);
  const withoutStore = cursor.split(CODEX_STORE_CURSOR_TAG)[0]!;
  const zstMetaParsed = parseCodexZstMeta(cursor);
  if (zstMetaParsed.status === 'invalid') return true;
  if (zstMetaParsed.status === 'valid' && !isCodexCompressedPath(filePath)) return true;
  const zstBase = zstMetaParsed.status === 'valid'
    ? withoutStore.split(CODEX_ZST_META_CURSOR_TAG)[0]!
    : withoutStore;
  const parts = zstBase.split(':');
  if (parts[5] === CODEX_BASIC_CURSOR_TAG || parts[5] === CODEX_COPY_CURSOR_TAG) {
    const validLength = expectedRootScope === null ? parts.length === 7 : parts.length === 8;
    return !validLength
      || (parts[7] ?? null) !== expectedRootScope
      || Number(parts[0]) !== stat.mtimeMs
      || Number(parts[2]) !== stat.size
      || Number(parts[3]) !== stat.ctimeMs
      || !cursorIntegerMatches(parts[4]!, stat.inoExact)
      || !cursorIntegerMatches(parts[6]!, stat.devExact);
  }
  if (isCodexCompressedPath(filePath)) {
    const validLength = expectedRootScope === null ? parts.length === 7 : parts.length === 8;
    const exactFormat = parts[5] === CODEX_ZST_CURSOR_TAG;
    const invalidZstMeta = zstMetaParsed.status === 'valid' && !exactFormat;
    const legacyUnsafeIdentity = parts[5] === CODEX_ZST_LEGACY_CURSOR_TAG
      && (!safeLegacyIdentity(parts[6]!) || !safeLegacyIdentity(parts[4]!));
    const cursorScope = parts[7] ?? null;
    return !validLength
      || cursorScope !== expectedRootScope
      || (!exactFormat && parts[5] !== CODEX_ZST_LEGACY_CURSOR_TAG)
      || invalidZstMeta
      || !Number.isSafeInteger(Number(parts[1]))
      || Number(parts[1]) < 0
      || Number(parts[0]) !== stat.mtimeMs
      || Number(parts[2]) !== stat.size
      || Number(parts[3]) !== stat.ctimeMs
      || legacyUnsafeIdentity
      || !cursorIntegerMatches(parts[4]!, stat.inoExact)
      || !cursorIntegerMatches(parts[6]!, stat.devExact);
  }
  if (parts.length === 5) {
    return !safeLegacyIdentity(parts[4]!)
      || Number(parts[0]) !== stat.mtimeMs
      || Number(parts[2]) !== stat.size
      || Number(parts[3]) !== stat.ctimeMs
      || !cursorIntegerMatches(parts[4]!, stat.inoExact);
  }
  if (parts.length < 5) return true;
  if (Number(parts[0]) !== stat.mtimeMs
    || Number(parts[3]) !== stat.ctimeMs
    || !cursorIntegerMatches(parts[4]!, stat.inoExact)) {
    return true;
  }
  let sourceSize = Number(parts[2]);
  let cursorRootScope: string | null = null;
  let sourceBirthtimeNs: string | null = null;
  let sourceDev: string | null = null;
  let legacyUnsafeIdentity = true;
  const cachedDecoded = activeCodexDecodeCache !== null ? decodeCodexCursor(cursor) : null;
  if (cachedDecoded !== null) {
    if (Number.isSafeInteger(cachedDecoded.sourceSize) && (cachedDecoded.sourceSize as number) >= 0) {
      sourceSize = cachedDecoded.sourceSize as number;
    }
    if (typeof cachedDecoded.rootScope === 'string' && cachedDecoded.rootScope.length > 0) {
      cursorRootScope = cachedDecoded.rootScope;
    }
    if (usableBirthtimeNs(cachedDecoded.sourceBirthtimeNs)) {
      sourceBirthtimeNs = cachedDecoded.sourceBirthtimeNs;
    }
    if (typeof cachedDecoded.dev === 'string') {
      sourceDev = cachedDecoded.dev;
    }
    legacyUnsafeIdentity = cachedDecoded.sourceIdentityEncoding !== 'uint64-decimal-v1'
      && (!safeLegacyIdentity(cachedDecoded.dev ?? '') || !safeLegacyIdentity(cachedDecoded.sourceInode ?? parts[4]!));
  } else {
    try {
      const decodedState = decodeStrictBase64Url(parts[5]!);
      if (decodedState !== null) {
        const state = JSON.parse(decodedState.toString('utf8'));
        if (Number.isSafeInteger(state?.sourceSize) && state.sourceSize >= 0) sourceSize = state.sourceSize;
        if (typeof state?.rootScope === 'string' && state.rootScope.length > 0) cursorRootScope = state.rootScope;
        if (usableBirthtimeNs(state?.sourceBirthtimeNs)) sourceBirthtimeNs = state.sourceBirthtimeNs;
        if (typeof state?.dev === 'string') sourceDev = state.dev;
        legacyUnsafeIdentity = state?.sourceIdentityEncoding !== 'uint64-decimal-v1'
          && (!safeLegacyIdentity(state?.dev) || !safeLegacyIdentity(state?.sourceInode ?? parts[4]!));
      }
    } catch { /* legacy or malformed cursor: force replay */ }
  }
  return cursorRootScope !== expectedRootScope
    || legacyUnsafeIdentity
    || sourceDev === null
    || !cursorIntegerMatches(sourceDev, stat.devExact)
    || sourceSize !== stat.size
    || (sourceBirthtimeNs !== null && !cursorIntegerMatches(sourceBirthtimeNs, stat.birthtimeNsExact));
}

function isCodexCopyCursor(cursor: Cursor): boolean {
  return cursor !== null && cursor.split(':', 6)[5] === CODEX_COPY_CURSOR_TAG;
}

/** Nothing was indexed from a file with a copy cursor, so for indexing it has no cursor at all. */
function withoutCodexCopyCursors(ctx: DiscoverContext): DiscoverContext {
  const indexedCursor = (cursor: Cursor): Cursor => (isCodexCopyCursor(cursor) ? null : cursor);
  const { lastCursor, previousCursor } = ctx;
  return {
    ...ctx,
    lastCursor: (key) => indexedCursor(lastCursor(key)),
    ...(previousCursor === undefined ? {} : { previousCursor: (key: string) => indexedCursor(previousCursor(key)) }),
  };
}

/** The paths of each rollout by its plain file name, both in the order of `files`. Two paths are copies. */
function codexFilesByRolloutName(files: Iterable<{ readonly path: string }>): Map<string, string[]> {
  const pathsByName = new Map<string, string[]>();
  for (const { path } of files) {
    const rolloutName = basename(path).replace(/\.zst$/, '');
    if (!CODEX_ROLLOUT_NAME_RE.test(rolloutName)) continue;
    const paths = pathsByName.get(rolloutName);
    if (paths === undefined) pathsByName.set(rolloutName, [path]);
    else paths.push(path);
  }
  return pathsByName;
}

/** An indexed subagent whose file is out of reach, and why. */
interface CodexUnavailableMember {
  readonly path: string;
  /** What is stored of the file. */
  readonly cursor: string;
  readonly issue: { readonly path: string; readonly error: string };
}

interface CodexCopyLines {
  readonly stat: CodexStats;
  /** Complete lines, counted the way cursors and message IDs count them. */
  readonly lines: number;
}

/** How many complete lines were read when `cursor` was stored, or -1. */
function codexCursorLines(cursor: Cursor): number {
  const lines = cursor === null ? NaN : Number(cursor.split(':', 2)[1]);
  return Number.isSafeInteger(lines) ? lines : -1;
}

/** Reads the file only when none of `cursors` describes it as it is now. */
function countCodexCopyLines(path: string, cursors: readonly Cursor[], rootScope: string | null): CodexCopyLines {
  const stat = codexStatSync(path);
  const current = cursors.find((cursor) => cursor !== null && !codexCursorSignatureDiffers(cursor, path, rootScope));
  let lines = codexCursorLines(current ?? null);
  if (lines < 0) {
    lines = 0;
    readCodexLines(path, (_line, terminated) => { if (terminated) lines++; });
  }
  return { stat, lines };
}

/** The lines a plain rollout has at least, known without reading it: Codex only appends. */
function indexedCodexLines(path: string, cursor: Cursor): number {
  const prior = isCodexCompressedPath(path) ? null : decodeCodexCursor(cursor);
  if (prior === null) return -1;
  const stat = codexStatSync(path);
  return prior.inode === stat.inoExact && stat.size >= (prior.sourceSize ?? prior.size) ? prior.lineCount : -1;
}

function encodeCodexCopyCursor({ stat, lines }: CodexCopyLines, rootScope: string | null): string {
  return [
    stat.mtimeMs, lines, stat.size, stat.ctimeMs, stat.inoExact, CODEX_COPY_CURSOR_TAG, stat.devExact,
    ...(rootScope === null ? [] : [rootScope]),
  ].join(':');
}

function safeLegacyIdentity(value: string): boolean {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0;
}

function usableBirthtimeNs(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value);
}

type CodexStats = Pick<Stats, 'size' | 'mtimeMs' | 'ctimeMs' | 'birthtimeMs' | 'nlink'> & {
  devExact: string;
  inoExact: string;
  mtimeNsExact: string;
  ctimeNsExact: string;
  birthtimeNsExact: string;
  isFile(): boolean;
  isDirectory(): boolean;
};

function codexStatSync(path: string): CodexStats {
  const exact = statSync(path, { bigint: true });
  const dev = BigInt.asUintN(64, BigInt(exact.dev));
  const ino = BigInt.asUintN(64, BigInt(exact.ino));
  const millis = (ns: bigint): number => Number(ns / 1_000_000_000n) * 1000
    + Number(ns % 1_000_000_000n) / 1_000_000;
  return {
    size: Number(exact.size),
    mtimeMs: millis(exact.mtimeNs), ctimeMs: millis(exact.ctimeNs),
    birthtimeMs: millis(exact.birthtimeNs), nlink: Number(exact.nlink),
    devExact: String(dev), inoExact: String(ino),
    mtimeNsExact: String(exact.mtimeNs), ctimeNsExact: String(exact.ctimeNs),
    birthtimeNsExact: String(exact.birthtimeNs),
    isFile: () => exact.isFile(),
    isDirectory: () => exact.isDirectory(),
  };
}

function inspectCodexPath(
  path: string,
  { noFollow = false }: { noFollow?: boolean } = {},
): { status: 'ok'; stat: CodexStats } | { status: 'missing' } | { status: 'symlink' } | { status: 'error'; error: unknown } {
  try {
    if (noFollow && lstatSync(path).isSymbolicLink()) return { status: 'symlink' };
    return { status: 'ok', stat: codexStatSync(path) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { status: 'missing' };
    return { status: 'error', error };
  }
}

function cursorIntegerMatches(cursorValue: string, exactValue: string): boolean {
  return cursorValue === exactValue;
}

function trustedCursorIdentity(state: DecodedCodexCursor): boolean {
  return state.sourceIdentityEncoding === 'uint64-decimal-v1'
    || (safeLegacyIdentity(state.dev ?? '') && safeLegacyIdentity(state.sourceInode ?? state.inode));
}

interface CodexFileIdentity {
  readonly device: string;
  readonly inode: string;
  readonly mtime: number;
  readonly ctime: number;
  readonly size?: number;
  readonly birthtimeNs?: string;
  readonly verifiedCursor?: DecodedCodexCursor | null;
  readonly decodedCursor?: DecodedCodexCursor | null;
  readonly zstMeta?: CodexZstCursorMeta | null;
  readonly rootScope?: string | null;
  readonly compressed?: boolean;
  readonly basic?: boolean;
  readonly exact: boolean;
}

function codexFileIdentity(cursor: Cursor): CodexFileIdentity | null {
  if (cursor === null) return null;
  const zstMetaParsed = parseCodexZstMeta(cursor);
  if (zstMetaParsed.status === 'invalid') return null;
  const withoutStore = cursor.split(CODEX_STORE_CURSOR_TAG)[0]!;
  const base = zstMetaParsed.status === 'valid'
    ? withoutStore.split(CODEX_ZST_META_CURSOR_TAG)[0]!
    : withoutStore;
  const parts = base.split(':');
  if (zstMetaParsed.status === 'valid' && parts[5] !== CODEX_ZST_CURSOR_TAG) return null;
  const compressed = parts[5] === CODEX_ZST_CURSOR_TAG || parts[5] === CODEX_ZST_LEGACY_CURSOR_TAG;
  if (compressed && parts.length !== 7 && parts.length !== 8) return null;
  if (parts[5] === CODEX_BASIC_CURSOR_TAG) {
    const size = Number(parts[2]);
    return {
      device: parts[6]!, inode: parts[4]!, mtime: Number(parts[0]),
      ctime: Number(parts[3]), size: Number.isSafeInteger(size) ? size : undefined,
      compressed: false, basic: true, exact: true,
    };
  }
  const state = compressed ? null : decodeCodexCursor(base);
  const device = compressed ? parts[6] : state?.dev;
  if (device === undefined) return null;
  const exact = compressed
    ? parts[5] === CODEX_ZST_CURSOR_TAG
      || (safeLegacyIdentity(device) && safeLegacyIdentity(parts[4]!))
    : state?.sourceIdentityEncoding === 'uint64-decimal-v1'
      || (safeLegacyIdentity(device) && safeLegacyIdentity(parts[4]!));
  const rawSize = compressed ? Number(parts[2]) : (state?.sourceSize ?? state?.size);
  return {
    device,
    inode: parts[4]!,
    mtime: Number(parts[0]),
    ctime: Number(parts[3]),
    ...(rawSize !== undefined && Number.isSafeInteger(rawSize) && rawSize >= 0 ? { size: rawSize } : {}),
    ...(usableBirthtimeNs(state?.sourceBirthtimeNs) ? { birthtimeNs: state.sourceBirthtimeNs } : {}),
    verifiedCursor: state?.verifiedPrefix ? state : null,
    decodedCursor: state,
    ...(compressed ? {
      zstMeta: zstMetaParsed.status === 'valid' ? zstMetaParsed.meta : null,
      rootScope: parts.length === 8 ? parts[7]! : null,
    } : {}),
    compressed,
    basic: false,
    exact,
  };
}

function codexFileBirthOrMetadataCompatible(
  identity: CodexFileIdentity,
  stat: CodexStats,
  expectedSize?: number,
): boolean {
  if (identity.birthtimeNs !== undefined) {
    return cursorIntegerMatches(identity.birthtimeNs, stat.birthtimeNsExact)
      || (usableBirthtimeNs(stat.birthtimeNsExact)
        && BigInt(stat.birthtimeNsExact) <= BigInt(identity.birthtimeNs));
  }
  const unchangedMetadata = stat.ctimeMs === identity.ctime
    && stat.mtimeMs === identity.mtime
    && (expectedSize === undefined || stat.size === expectedSize);
  return unchangedMetadata || (stat.birthtimeMs > 0 && stat.birthtimeMs <= identity.ctime);
}

function verifyCodexPrefix(
  filePath: string,
  fileSize: number,
  prior: DecodedCodexCursor | null | undefined,
  { allowPartialVerifiedPrefix = false }: { allowPartialVerifiedPrefix?: boolean } = {},
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): { status: 'match' | 'mismatch' } | { status: 'error'; error: unknown } {
  if (!prior) return { status: 'mismatch' };
  const priorSourceSize = prior.verifiedPrefix
    ? (prior.sourceSize ?? prior.size)
    : (allowPartialVerifiedPrefix ? resolvedPartialVerifiedSourceSize(prior, limits) : 0);
  if (priorSourceSize <= 0 || fileSize < priorSourceSize) return { status: 'mismatch' };
  if (prior.chunkHashes.length !== Math.ceil(priorSourceSize / limits.chunkBytes)) return { status: 'mismatch' };
  try {
    const checkCursor: DecodedCodexCursor = prior.verifiedPrefix
      ? prior
      : { ...prior, verifiedPrefix: true, sourceSize: priorSourceSize };
    return {
      status: fingerprintCodexFile(
        filePath,
        priorSourceSize,
        checkCursor,
        undefined,
        { stopOnMismatch: true },
        limits,
      ).prefixMatches
        ? 'match'
        : 'mismatch',
    };
  } catch (error) {
    return { status: 'error', error };
  }
}

/**
 * Whether a file, plain or compressed, still begins with the part that `cursor` has a
 * fingerprint of. After an append in normal read mode, that can be less than what was read.
 * Null if there is none, as in the cursor of a compressed file.
 */
function codexFileContinues(
  filePath: string,
  cursor: Cursor,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): boolean | null {
  const prior = decodeCodexCursor(cursor);
  const size = prior === null ? 0 : resolvedPartialVerifiedSourceSize(prior, limits);
  if (prior === null || size <= 0) return null;
  const known: DecodedCodexCursor = { ...prior, verifiedPrefix: true, sourceSize: size };
  if (!isCodexCompressedPath(filePath)) {
    return fingerprintCodexFile(filePath, size, known, undefined, { stopOnMismatch: true }, limits).prefixMatches;
  }
  const fingerprint = createCodexFingerprint(size, known, limits);
  let remaining = size;
  readZstdLines(filePath, () => {}, {
    onDecodedChunk: (chunk) => {
      const prefix = chunk.subarray(0, remaining);
      remaining -= prefix.length;
      fingerprint.push(prefix);
    },
  });
  return fingerprint.finish().prefixMatches;
}

function codexPrefixMatchesCursor(
  filePath: string,
  fileSize: number,
  prior: DecodedCodexCursor | null | undefined,
  options?: { allowPartialVerifiedPrefix?: boolean },
): boolean {
  return verifyCodexPrefix(filePath, fileSize, prior, options).status === 'match';
}

function codexExactStatMatches(
  identity: CodexFileIdentity,
  filePath: string,
  stat: CodexStats,
  { metadataOnly = false }: { metadataOnly?: boolean } = {},
): boolean {
  if (metadataOnly) {
    const unchangedTimes = stat.ctimeMs === identity.ctime && stat.mtimeMs === identity.mtime;
    if (identity.birthtimeNs !== undefined) {
      return unchangedTimes && cursorIntegerMatches(identity.birthtimeNs, stat.birthtimeNsExact);
    }
    return unchangedTimes || (stat.birthtimeMs > 0 && stat.birthtimeMs <= identity.ctime);
  }
  if (identity.birthtimeNs !== undefined) {
    // Birthtime can be clamped by ordinary append on APFS. Keep it as an exact
    // unchanged-file signal, but require the verified prefix when it changes.
    return cursorIntegerMatches(identity.birthtimeNs, stat.birthtimeNsExact)
      || (usableBirthtimeNs(stat.birthtimeNsExact)
        && BigInt(stat.birthtimeNsExact) <= BigInt(identity.birthtimeNs)
        && codexPrefixMatchesCursor(filePath, stat.size, identity.verifiedCursor));
  }
  // Pre-birthtime and archive checkpoints lack a recorded creation timestamp.
  // An unchanged file still matches its checkpoint ctime/mtime (including on
  // Windows CopyFileExW, where CreationTime is newer than preserved ctime);
  // otherwise an appended file's creation time must predate the checkpoint, or
  // its verified prefix hash must still match.
  return (stat.ctimeMs === identity.ctime && stat.mtimeMs === identity.mtime)
    || (stat.birthtimeMs > 0 && stat.birthtimeMs <= identity.ctime)
    || codexPrefixMatchesCursor(filePath, stat.size, identity.verifiedCursor);
}

function codexFileMatches(
  identity: CodexFileIdentity | null,
  filePath: string,
  { unshared = false, metadataOnly = false }: { unshared?: boolean; metadataOnly?: boolean } = {},
): boolean {
  if (identity === null || !identity.exact) return false;
  let stat: CodexStats;
  try { stat = codexStatSync(filePath); } catch { return false; }
  if (!stat.isFile() || !usableSourceIdentity(stat) || (unshared && stat.nlink !== 1)) return false;
  if (!cursorIntegerMatches(identity.device, stat.devExact)
    || !cursorIntegerMatches(identity.inode, stat.inoExact)) {
    return false;
  }
  return codexExactStatMatches(identity, filePath, stat, { metadataOnly });
}

function cursorIdentifiesCodexFile(cursor: Cursor, path: string, options?: { unshared?: boolean; metadataOnly?: boolean }): boolean {
  return codexFileMatches(codexFileIdentity(cursor), path, options);
}

// A `codex-zst-v1` checkpoint wrote the inode through a JS double. A file ID
// above 2^53 (every NTFS file whose MFT sequence number is 32 or more) was
// rounded when written, so no later stat reproduces the recorded decimal and
// `codexFileMatches` can never accept the checkpoint again.
function codexRoundedInodeMatches(cursorInode: string, exactInode: string): boolean {
  if (cursorIntegerMatches(cursorInode, exactInode)) return true;
  if (!/^[1-9]\d*$/.test(cursorInode)) return false;
  const exact = BigInt(exactInode);
  return exact > BigInt(Number.MAX_SAFE_INTEGER) && Number(cursorInode) === Number(exact);
}

// Verifies such a checkpoint only where it was written: the same path, one
// link, and the recorded device, size, mtime and ctime unchanged, with the
// recorded inode equal to the live one after the same rounding. The device is
// compared exactly, so a checkpoint whose device was rounded stays unverified.
// There is no birth-time or prefix fallback. The match vouches for that one
// file, like an exact match does, but it does not put the root into
// `verifiedLegacyRoots`, and it never lets the file be read as unchanged: the
// checkpoint stays non-exact and the next parse replays it into an exact cursor.
function codexRoundedLegacyArchiveMatches(identity: CodexFileIdentity | null, filePath: string): boolean {
  if (identity === null || identity.exact || identity.compressed !== true || identity.size === undefined) return false;
  let stat: CodexStats;
  try { stat = codexStatSync(filePath); } catch { return false; }
  if (!stat.isFile() || !usableSourceIdentity(stat) || stat.nlink !== 1) return false;
  return cursorIntegerMatches(identity.device, stat.devExact)
    && codexRoundedInodeMatches(identity.inode, stat.inoExact)
    && stat.size === identity.size
    && stat.mtimeMs === identity.mtime
    && stat.ctimeMs === identity.ctime;
}

function hasRenamedCodexRollout(identity: CodexFileIdentity | null, path: string): boolean {
  if (identity === null) return false;
  const parent = dirname(path);
  try {
    return readdirSync(parent, { withFileTypes: true }).some(entry => entry.isFile()
      && !isCodexTranscriptPath(entry.name)
      && codexFileMatches(identity, join(parent, entry.name), { unshared: true }));
  } catch { return false; }
}

function matchesLegacyGuardian(path: string, sessionId: string, mtime: number): boolean {
  try {
    if (tryRealpath(path) !== path || statSync(path).mtimeMs !== mtime) return false;
    const { guardian } = readCodexRolloutInfo(path);
    return guardian !== null && codexDbId(guardian.threadRawId) === sessionId;
  } catch { return false; }
}

function hasUnresolvedCodexAlias(path: string): boolean {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    try {
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) return true;
      if (entry !== undefined) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOTDIR') throw error;
    }
  }
  return false;
}

function checkDirStatus(dirPath: string): 'exists' | 'missing' | { error: unknown } {
  try {
    statSync(dirPath);
    return 'exists';
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return 'missing';
    return { error };
  }
}

function isWithinCodexTranscriptBoundary(rootDir: string, filePath: string): boolean {
  const sourceDir = codexTranscriptDirs(rootDir).find(dir => pathInside(dir, filePath));
  if (sourceDir === undefined) return false;
  const physicalDir = codexTryRealpath(sourceDir);
  const physicalPath = codexTryRealpath(filePath);
  if (physicalDir === null || physicalPath === null) return false;
  const useWin32 = process.platform === 'win32' || (isWindowsCodexPath(sourceDir) && isWindowsCodexPath(filePath));
  const pathImpl = useWin32 ? win32 : posix;
  const expected = normalizeCodexPath(pathImpl.join(physicalDir, pathImpl.relative(codexPathKey(sourceDir), codexPathKey(filePath))));
  return codexPathKey(physicalPath) === codexPathKey(expected);
}

type CodexMemberContinuity =
  | { status: 'exact'; stat: CodexStats; identity: CodexFileIdentity }
  | {
    status: 'device-shifted';
    stat: CodexStats;
    identity: CodexFileIdentity;
    rolloutInfo?: ReturnType<typeof readCodexRolloutInfo>;
  }
  | {
    status: 'mismatch';
    reason: 'missing' | 'symlink' | 'error' | 'invalid-cursor' | 'unverified';
    error?: unknown;
  };

function verifyCodexMemberContinuity(
  filePath: string,
  cursor: Cursor,
  expectedSessionId: string | null,
  expectedRootScope: string | null,
  {
    rootDir,
    allowDeviceShift,
    requireUnshared = false,
    rolloutInfo: cachedRolloutInfo,
  }: {
    rootDir: string;
    allowDeviceShift: boolean;
    requireUnshared?: boolean;
    rolloutInfo?: ReturnType<typeof readCodexRolloutInfo>;
  },
): CodexMemberContinuity {
  const identity = codexFileIdentity(cursor);
  if (identity === null || !identity.exact) return { status: 'mismatch', reason: 'invalid-cursor' };
  const inspected = inspectCodexPath(filePath, { noFollow: true });
  if (inspected.status === 'missing') return { status: 'mismatch', reason: 'missing' };
  if (inspected.status === 'symlink') return { status: 'mismatch', reason: 'symlink' };
  if (inspected.status === 'error') return { status: 'mismatch', reason: 'error', error: inspected.error };
  const stat = inspected.stat;
  if (!stat.isFile() || !usableSourceIdentity(stat)) return { status: 'mismatch', reason: 'unverified' };
  if (!isWithinCodexTranscriptBoundary(rootDir, filePath)) return { status: 'mismatch', reason: 'symlink' };
  if (requireUnshared && stat.nlink !== 1) return { status: 'mismatch', reason: 'unverified' };

  const storeParsed = parseCodexStore(cursor);
  if (storeParsed.status === 'invalid') return { status: 'mismatch', reason: 'invalid-cursor' };
  const store = storeParsed.status === 'valid' ? storeParsed.store : null;
  if (cursorIntegerMatches(identity.device, stat.devExact) && cursorIntegerMatches(identity.inode, stat.inoExact)) {
    if (codexExactStatMatches(identity, filePath, stat)) {
      return { status: 'exact', stat, identity };
    }
    return { status: 'mismatch', reason: 'unverified' };
  }
  if (!allowDeviceShift || stat.nlink !== 1 || !cursorIntegerMatches(identity.inode, stat.inoExact)) {
    return { status: 'mismatch', reason: 'unverified' };
  }

  const verifyRolloutThread = (
    info: ReturnType<typeof readCodexRolloutInfo>,
    priorThreadRawId: string | null,
    priorParentId: string | null,
    priorScope: string | null,
  ): boolean => {
    const rawId = info.meta ? codexRawId(info.meta.id) : null;
    if (rawId === null) return false;
    if (priorThreadRawId !== null && rawId !== priorThreadRawId) return false;
    const parentId = info.meta ? codexParentThreadId(info.meta) : null;
    if (priorThreadRawId !== null && parentId !== priorParentId) return false;
    if (info.guardian !== null && priorThreadRawId !== null && info.guardian.threadRawId !== priorThreadRawId) return false;
    if (expectedSessionId !== null && info.guardian === null && !(priorThreadRawId !== null && parentId !== null)) {
      const dbWithPriorScope = codexDbId(parentId || rawId, priorScope);
      const dbWithExpectedScope = codexDbId(parentId || rawId, expectedRootScope);
      if (dbWithPriorScope !== expectedSessionId && dbWithExpectedScope !== expectedSessionId) return false;
    }
    return true;
  };

  if (identity.compressed) {
    // Legacy compressed checkpoints have neither directory identity nor chunk
    // hashes; require a confirmed store checkpoint before crossing devices.
    if (store === null) return { status: 'mismatch', reason: 'unverified' };
    if (identity.size === undefined || stat.size !== identity.size
      || stat.ctimeMs !== identity.ctime || stat.mtimeMs !== identity.mtime
      || (stat.birthtimeMs > 0 && stat.birthtimeMs > identity.ctime)) {
      return { status: 'mismatch', reason: 'unverified' };
    }
    if (identity.zstMeta?.kind === 'empty') {
      return { status: 'mismatch', reason: 'unverified' };
    }
    let info: ReturnType<typeof readCodexRolloutInfo>;
    try {
      info = cachedRolloutInfo ?? readCodexRolloutInfo(filePath);
    } catch (error) {
      return { status: 'mismatch', reason: 'error', error };
    }
    if (identity.zstMeta?.kind === 'guardian' && info.guardian === null) {
      return { status: 'mismatch', reason: 'unverified' };
    }
    const priorThreadRawId = identity.zstMeta && (identity.zstMeta.kind === 'root' || identity.zstMeta.kind === 'child')
      ? identity.zstMeta.threadRawId
      : null;
    const priorParentId = identity.zstMeta?.kind === 'child' ? identity.zstMeta.parentThreadId : null;
    const priorScope = identity.rootScope === undefined ? expectedRootScope : identity.rootScope;
    if (!verifyRolloutThread(info, priorThreadRawId, priorParentId, priorScope)) {
      return { status: 'mismatch', reason: 'unverified' };
    }
    return { status: 'device-shifted', stat, identity, rolloutInfo: info };
  }

  const prior = identity.decodedCursor;
  if (!prior || !trustedCursorIdentity(prior) || identity.basic) {
    return { status: 'mismatch', reason: 'unverified' };
  }
  if (!cursorIntegerMatches(prior.inode, stat.inoExact)
    || (prior.sourceInode !== undefined && !cursorIntegerMatches(prior.sourceInode, stat.inoExact))) {
    return { status: 'mismatch', reason: 'unverified' };
  }
  if (!codexFileBirthOrMetadataCompatible(identity, stat, prior.sourceSize ?? prior.size)) {
    return { status: 'mismatch', reason: 'unverified' };
  }
  const prefixResult = verifyCodexPrefix(filePath, stat.size, prior, { allowPartialVerifiedPrefix: true });
  if (prefixResult.status === 'error') return { status: 'mismatch', reason: 'error', error: prefixResult.error };
  if (prefixResult.status !== 'match') return { status: 'mismatch', reason: 'unverified' };

  let info: ReturnType<typeof readCodexRolloutInfo>;
  try {
    info = cachedRolloutInfo ?? readCodexRolloutInfo(filePath);
  } catch (error) {
    return { status: 'mismatch', reason: 'error', error };
  }
  if (!verifyRolloutThread(info, prior.threadRawId, codexParentThreadId(prior.meta), prior.rootScope ?? expectedRootScope)) {
    return { status: 'mismatch', reason: 'unverified' };
  }
  return { status: 'device-shifted', stat, identity, rolloutInfo: info };
}

interface CodexArchiveProof {
  stat: CodexStats;
  preservesIndexedLength: boolean;
  info: ReturnType<typeof readCodexRolloutInfo>;
}

function verifyCodexBasicArchive(
  plainPath: string,
  priorBasic: CodexFileIdentity,
  rootDir: string,
): CodexArchiveProof | null {
  if (!priorBasic.basic || !priorBasic.exact || priorBasic.size === undefined || priorBasic.size < 0) {
    return null;
  }
  if (inspectCodexPath(plainPath, { noFollow: true }).status !== 'missing') return null;
  const path = `${plainPath}.zst`;
  const inspected = inspectCodexPath(path, { noFollow: true });
  if (inspected.status !== 'ok') return null;
  const stat = inspected.stat;
  if (!stat.isFile() || !usableSourceIdentity(stat) || stat.nlink !== 1) return null;
  if (!isWithinCodexTranscriptBoundary(rootDir, path)) return null;
  let decodedBytes = 0;
  try {
    const info = readCodexRolloutInfo(path, {
      verifyFd: (opened) => {
        if (!sameDescriptor(opened, stat)) throw new Error('Archive identity changed during verification');
      },
      onDecodedChunk: (chunk) => {
        decodedBytes += chunk.length;
      },
    });
    if (!sameStat(stat, codexStatSync(path))) return null;
    if (info.guardian === null && info.meta !== null) return null;
    const preservesIndexedLength = decodedBytes >= priorBasic.size;
    return {
      stat,
      preservesIndexedLength,
      info: {
        guardian: info.guardian,
        meta: info.meta ? checkpointMeta(info.meta) : null,
      },
    };
  } catch {
    return null;
  }
}

// Codex compresses a finished rollout in place. A new inode has to prove
// continuity with the old plain checkpoint, even if a sibling proved the
// directory. Classify and hash in the same bounded streaming read.
function verifyCodexArchive(
  plainPath: string,
  cursor: string,
  rootDir: string,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): CodexArchiveProof | null {
  const prior = codexFileIdentity(cursor)?.decodedCursor;
  if (!prior || !trustedCursorIdentity(prior) || prior.threadRawId !== codexRawId(prior.meta.id)) return null;
  const priorSourceSize = resolvedPartialVerifiedSourceSize(prior, limits);
  if (priorSourceSize <= 0 || inspectCodexPath(plainPath, { noFollow: true }).status !== 'missing') return null;
  const path = `${plainPath}.zst`;
  const inspected = inspectCodexPath(path, { noFollow: true });
  if (inspected.status !== 'ok') return null;
  const stat = inspected.stat;
  if (!stat.isFile() || !usableSourceIdentity(stat) || stat.nlink !== 1) return null;
  if (!isWithinCodexTranscriptBoundary(rootDir, path)) return null;
  const fingerprint = createCodexFingerprint(priorSourceSize, { ...prior, sourceSize: priorSourceSize }, limits);
  if (!fingerprint.matchesSoFar()) return null;
  let remaining = priorSourceSize;
  let decodedBytes = 0;
  try {
    const info = readCodexRolloutInfo(path, {
      verifyFd: (opened) => {
        if (!sameDescriptor(opened, stat)) throw new Error('Archive identity changed during verification');
      },
      onDecodedChunk: (chunk) => {
        decodedBytes += chunk.length;
        const prefix = chunk.subarray(0, remaining);
        remaining -= prefix.length;
        fingerprint.push(prefix);
      },
    });
    if (!fingerprint.finish().prefixMatches || !sameStat(stat, codexStatSync(path))
      || info.guardian !== null || !info.meta || codexRawId(info.meta.id) !== prior.threadRawId
      || codexParentThreadId(info.meta) !== codexParentThreadId(prior.meta)) return null;
    // Avoid retaining the full header (instructions, tools, etc.) per archive.
    // A cooperative append leaves later lines outside the prefix fingerprint.
    // Once directory continuity, the verified prefix, and thread/parent match,
    // allow advancing unless the archive was truncated below the indexed offset.
    const preservesIndexedLength = decodedBytes >= Math.max(prior.size, prior.completeLineOffset ?? 0);
    return { stat, preservesIndexedLength, info: { guardian: null, meta: checkpointMeta(info.meta) } };
  } catch {
    // An archive that cannot be read cannot vouch for the store or the session.
    return null;
  }
}

interface CodexVerifiedContinuityToken {
  readonly dev: string;
  readonly inode: string;
  readonly birthtimeNs: string;
  readonly priorCursor: string;
  readonly archiveStat?: CodexStats;
  readonly rootDir: string;
  readonly expectedSessionId: string | null;
  readonly expectedRootScope: string | null;
}

function assertCodexContinuityToken(
  filePath: string,
  token: CodexVerifiedContinuityToken,
  { revalidateFull }: { revalidateFull: boolean },
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): void {
  const inspected = inspectCodexPath(filePath, { noFollow: true });
  if (inspected.status !== 'ok'
    || !inspected.stat.isFile()
    || !usableSourceIdentity(inspected.stat)
    || inspected.stat.nlink !== 1
    || !isWithinCodexTranscriptBoundary(token.rootDir, filePath)
    || inspected.stat.devExact !== token.dev
    || inspected.stat.inoExact !== token.inode
    || inspected.stat.birthtimeNsExact !== token.birthtimeNs) {
    throw new RetryableSourceReadError(filePath, 'Codex rollout changed during device-shift recovery');
  }
  if (token.archiveStat) {
    // Prefix and thread checks belong to this exact version of the archive.
    const plain = filePath.slice(0, -'.zst'.length);
    if (!sameStat(token.archiveStat, inspected.stat) || inspectCodexPath(plain, { noFollow: true }).status !== 'missing') {
      throw new RetryableSourceReadError(filePath, 'Codex archive changed during device-shift recovery');
    }
    return;
  }
  if (revalidateFull) {
    const continuity = withCodexFingerprintLimits(limits, () =>
      verifyCodexMemberContinuity(
        filePath,
        token.priorCursor,
        token.expectedSessionId,
        token.expectedRootScope,
        {
          rootDir: token.rootDir,
          allowDeviceShift: true,
          requireUnshared: true,
        },
      ),
    );
    if (continuity.status !== 'device-shifted') {
      throw new RetryableSourceReadError(filePath, 'Codex rollout changed during device-shift recovery');
    }
  }
}

function discoverAtRoot(
  rootDir: string,
  rootScope: string | null,
  providerCtx: DiscoverContext,
  {
    usesRootSet = false,
    aliases = [rootDir],
    homeDir = homedir(),
    recoveredRoots = new Map<string, string>(),
    retainedBareRoots = new Set<string>(),
    confirmedGuardians = new Map<string, { sessionId: string; mtime: number }>(),
    verifiedStoreIdentities = new Set<string>(),
    checkArchive = verifyCodexArchive,
    shiftedOwners = new Map<string, string>(),
    dirContinuity = 'exact',
    allowLegacyDeviceShift = false,
    quarantinedSessionIds: initialQuarantinedSessionIds = new Set<string>(),
    isCensusPass = false,
    storeSuffix,
    censusTargetSessionIds,
  }: {
    usesRootSet?: boolean; aliases?: readonly string[]; homeDir?: string; recoveredRoots?: ReadonlyMap<string, string>;
    retainedBareRoots?: ReadonlySet<string>;
    confirmedGuardians?: ReadonlyMap<string, { sessionId: string; mtime: number }>;
    verifiedStoreIdentities?: ReadonlySet<string>;
    checkArchive?: typeof verifyCodexArchive;
    shiftedOwners?: ReadonlyMap<string, string>;
    dirContinuity?: 'exact' | 'device-shifted' | 'mismatch';
    allowLegacyDeviceShift?: boolean;
    quarantinedSessionIds?: ReadonlySet<string>;
    isCensusPass?: boolean;
    storeSuffix?: string;
    censusTargetSessionIds?: ReadonlySet<string>;
  } = {},
): IndexUnit[] {
  const ctx = withoutCodexCopyCursors(providerCtx);
  const [sessionsDir, archivedSessionsDir] = codexTranscriptDirs(rootDir);
  const indexedList = ctx.indexedSessions?.() ?? [];
  const indexedBySessionId = new Map(indexedList.map(session => [session.sessionId, session]));
  const canonical = (p: string) => normalize(p).replace(/\.zst$/, '');
  let pass1ReadIncomplete = false;
  const reportPass1ReadIssue = (issue: { path: string; error: string }): void => {
    pass1ReadIncomplete = true;
    ctx.reportIncompleteInventory?.(issue);
  };
  const rootStatus = checkDirStatus(rootDir);
  if (rootStatus !== 'exists' && rootStatus !== 'missing') {
    reportPass1ReadIssue(sourceInventoryIssue(rootDir, rootStatus.error));
    return [];
  }
  if (rootStatus === 'missing') {
    const hasPrior = usesRootSet
      ? indexedList.some((s) => pathInside(rootDir, s.jsonlPath) || (rootScope !== null && s.sessionId.startsWith(`codex:${rootScope}:`)))
      : indexedList.length > 0;
    if (hasPrior || (usesRootSet && hasUnresolvedCodexAlias(rootDir))) {
      reportPass1ReadIssue({ path: sessionsDir, error: 'Source folder is unavailable' });
    }
    return [];
  }
  const sessionsStatus = checkDirStatus(sessionsDir);
  if (sessionsStatus !== 'exists' && sessionsStatus !== 'missing') {
    reportPass1ReadIssue(sourceInventoryIssue(sessionsDir, sessionsStatus.error));
  } else if (sessionsStatus === 'missing') {
    const hasPriorInSessions = usesRootSet
      ? indexedList.some((s) => pathInside(sessionsDir, s.jsonlPath))
      : indexedList.length > 0;
    if (hasPriorInSessions) {
      reportPass1ReadIssue({ path: sessionsDir, error: 'Source folder is unavailable' });
    }
  }
  const archivedStatus = checkDirStatus(archivedSessionsDir);
  if (archivedStatus !== 'exists' && archivedStatus !== 'missing') {
    reportPass1ReadIssue(sourceInventoryIssue(archivedSessionsDir, archivedStatus.error));
  } else if (archivedStatus === 'missing' && indexedList.some((s) => pathInside(archivedSessionsDir, s.jsonlPath))) {
    reportPass1ReadIssue({ path: archivedSessionsDir, error: 'Source folder is unavailable' });
  }

  const sessionIndexPath = normalize(join(rootDir, 'session_index.jsonl'));
  const sessionIndexAliases = new Set<string>([sessionIndexPath]);
  const realRootDir = tryRealpath(rootDir);
  if (realRootDir !== null) {
    sessionIndexAliases.add(normalize(join(realRootDir, 'session_index.jsonl')));
  }
  const sessionIndex = new Map<string, { title: string; updatedAt: string | null }>();
  if (existsSync(sessionIndexPath)) {
    readLines(sessionIndexPath, (line: string) => {
      try {
        const item = JSON.parse(line);
        if (item?.id && item?.thread_name) {
          sessionIndex.set(codexRawId(item.id) as string, {
            title: item.thread_name,
            updatedAt: normalizeTranscriptTimestamp(item.updated_at),
          });
        }
      } catch { /* malformed session-index entry */ }
    });
  }
  const changedFiles = new Set<string>();
  let sessionIndexChanged = false;
  const transcriptAliases = [sessionsDir, archivedSessionsDir].map((transcriptDir) => {
    const candidates = [normalize(transcriptDir)];
    const realDir = tryRealpath(transcriptDir);
    if (realDir !== null) {
      const resolvedDir = normalize(realDir);
      if (resolvedDir !== candidates[0]) candidates.push(resolvedDir);
    }
    return { transcriptDir: normalize(transcriptDir), candidates };
  });
  const routedChangedPaths = [...(ctx.changedPaths ?? [])];
  for (const alias of aliases) {
    for (const changedPath of ctx.changedPaths ?? []) {
      const absolute = isAbsolute(changedPath) ? normalize(changedPath) : normalize(join(alias, changedPath));
      const aliasRelative = relative(normalize(alias), absolute);
      if (aliasRelative === '' || aliasRelative.startsWith('..') || isAbsolute(aliasRelative)) continue;
      routedChangedPaths.push(normalize(join(rootDir, aliasRelative)));
    }
  }
  for (const changedPath of routedChangedPaths) {
    const rootRelative = isAbsolute(changedPath)
      ? normalize(changedPath)
      : normalize(join(rootDir, changedPath));
    if (sessionIndexAliases.has(rootRelative)) sessionIndexChanged = true;
    for (const { transcriptDir, candidates } of transcriptAliases) {
      for (const candidateDir of candidates) {
        const absolute = isAbsolute(changedPath)
          ? normalize(changedPath)
          : normalize(join(candidateDir, changedPath));
        const inside = relative(candidateDir, absolute);
        if (!inside || inside.startsWith('..') || isAbsolute(inside)) continue;
        const mapped = normalize(join(transcriptDir, inside));
        if (isCodexTranscriptPath(mapped)) {
          changedFiles.add(mapped);
          if (isCodexCompressedPath(mapped)) {
            changedFiles.add(mapped.slice(0, -'.zst'.length));
          } else {
            changedFiles.add(`${mapped}.zst`);
          }
        }
      }
    }
  }
  const forcedMigrationPaths = new Set<string>();
  const indexedByPath = new Map(indexedList.map(session => [session.jsonlPath, session.sessionId]));
  const unmigratedSessionsInRoot: typeof indexedList[number][] = [];
  const unmigratedByRawParentId = new Map<string, string[]>();
  const defaultCodexKey = codexPathKey(join(homeDir, '.codex'));
  const inspectedRoot = inspectCodexPath(rootDir);
  const liveRootStat = inspectedRoot.status === 'ok' && inspectedRoot.stat.isDirectory() && usableSourceIdentity(inspectedRoot.stat)
    ? inspectedRoot.stat
    : null;
  const storeMatchesRoot = (store: CodexStoreCheckpoint | null): boolean => (
    store !== null
    && (verifiedStoreIdentities.has(codexStoreKey(store))
      || codexDirectoryContinuity(store, liveRootStat) === 'exact')
  );
  for (const session of indexedList) {
    const scopeMismatch = rootScope !== null
      ? !session.sessionId.startsWith(`codex:${rootScope}:`)
      : /^codex:[^:]+:/.test(session.sessionId);
    if (!scopeMismatch) continue;
    const recoveredRoot = recoveredRoots.get(session.sessionId);
    if (recoveredRoot !== undefined && codexPathKey(recoveredRoot) !== codexPathKey(rootDir)) continue;
    const derivedRoot = deriveCodexRootFromSessionPath(session.jsonlPath);
    const directInRoot = derivedRoot !== null && codexPathKey(derivedRoot) === codexPathKey(rootDir);
    if (directInRoot) {
      forcedMigrationPaths.add(canonical(session.jsonlPath));
      unmigratedSessionsInRoot.push(session);
      const rawParentId = session.sessionId.slice(session.sessionId.lastIndexOf(':') + 1);
      const ids = unmigratedByRawParentId.get(rawParentId) ?? [];
      ids.push(session.sessionId);
      unmigratedByRawParentId.set(rawParentId, ids);
      continue;
    }
    if (!usesRootSet) continue;
    const priorRoot = deriveCodexRootFromSessionPath(session.jsonlPath);
    if (priorRoot === null || codexPathKey(priorRoot) === codexPathKey(rootDir)) continue;
    const resolvedPrior = tryRealpath(priorRoot);
    if (resolvedPrior === null || codexPathKey(resolvedPrior) !== codexPathKey(rootDir)) continue;
    const mappedPath = normalize(join(rootDir, relative(priorRoot, session.jsonlPath)));
    if (existsSync(mappedPath)) continue;
    const cursor = ctx.previousCursor?.(session.jsonlPath) ?? ctx.lastCursor(session.jsonlPath);
    const storeParsed = parseCodexStore(cursor);
    if (storeParsed.status === 'invalid') continue;
    const store = storeParsed.status === 'valid' ? storeParsed.store : null;
    const eligibleAliasOrphan = store !== null
      ? (!store.defaultOwner || (recoveredRoot !== undefined && codexPathKey(recoveredRoot) === codexPathKey(rootDir)))
        && storeMatchesRoot(store)
      : codexPathKey(priorRoot) !== defaultCodexKey;
    if (!eligibleAliasOrphan) continue;
    unmigratedSessionsInRoot.push(session);
    const rawParentId = session.sessionId.slice(session.sessionId.lastIndexOf(':') + 1);
    const ids = unmigratedByRawParentId.get(rawParentId) ?? [];
    ids.push(session.sessionId);
    unmigratedByRawParentId.set(rawParentId, ids);
  }
  const historicalAliasesByPath = new Map<string, { sessionId: string; cursor: string; path: string; verifiedDeviceShift: boolean }[]>();
  if (usesRootSet) {
    const priorRoots = new Map<string, { physicalRoot: string | null; legacyScope: string | null; canonicalScope: string | null }>();
    for (const session of indexedList) {
      const recoveredRoot = recoveredRoots.get(session.sessionId);
      if (recoveredRoot !== undefined && codexPathKey(recoveredRoot) !== codexPathKey(rootDir)) continue;
      const priorRoot = deriveCodexRootFromSessionPath(session.jsonlPath);
      if (priorRoot === null || codexPathKey(priorRoot) === codexPathKey(rootDir)) continue;
      let prior = priorRoots.get(priorRoot);
      if (prior === undefined) {
        prior = {
          physicalRoot: tryRealpath(priorRoot),
          legacyScope: legacyCodexRootScope(priorRoot, homeDir),
          canonicalScope: codexRootScope(priorRoot, homeDir),
        };
        priorRoots.set(priorRoot, prior);
      }
      const sessionScope = /^codex:([^:]+):[^:]+$/.exec(session.sessionId)?.[1] ?? null;
      const path = normalize(join(rootDir, relative(priorRoot, session.jsonlPath)));
      const cursor = ctx.previousCursor?.(session.jsonlPath) ?? ctx.lastCursor(session.jsonlPath);
      const storeParsed = parseCodexStore(cursor);
      if (storeParsed.status === 'invalid') {
        ctx.retainSession?.(session.sessionId);
        if (sessionScope === rootScope || ctx.snapshotRequired) {
          ctx.reportIncompleteInventory?.({ path: session.jsonlPath, error: 'Codex alias no longer matches its historical source' });
        }
        continue;
      }
      const store = storeParsed.status === 'valid' ? storeParsed.store : null;
      if (sessionScope !== null) {
        if (sessionScope !== prior.legacyScope && sessionScope !== prior.canonicalScope) continue;
      } else {
        const eligibleBareMigration = (recoveredRoot !== undefined && codexPathKey(recoveredRoot) === codexPathKey(rootDir))
          || (!retainedBareRoots.has(rootDir) && (
            store !== null
              ? !store.defaultOwner && storeMatchesRoot(store)
              : codexPathKey(priorRoot) !== defaultCodexKey
                && prior.physicalRoot !== null
                && codexPathKey(prior.physicalRoot) === codexPathKey(rootDir)
          ));
        if (!eligibleBareMigration) continue;
      }

      const storeMatch = storeMatchesRoot(store);
      const aliasAllowShift = store !== null
        ? storeMatch && codexDirectoryContinuity(store, liveRootStat) === 'device-shifted'
        : allowLegacyDeviceShift;
      if (codexPathKey(prior.physicalRoot ?? '') !== codexPathKey(rootDir) && (store !== null ? !storeMatch
        : cursorIdentifiesCodexFile(cursor, session.jsonlPath)
          || verifyCodexMemberContinuity(path, cursor, session.sessionId, sessionScope, {
            rootDir,
            allowDeviceShift: aliasAllowShift,
            requireUnshared: true,
          }).status === 'mismatch')) continue;
      const aliasContinuity = cursor === null || (store !== null && !storeMatch)
        ? { status: 'mismatch' as const, reason: 'unverified' as const }
        : verifyCodexMemberContinuity(path, cursor, session.sessionId, sessionScope, {
          rootDir,
          allowDeviceShift: aliasAllowShift,
        });
      // A live symlink only identifies today's target. Require a historical
      // source checkpoint before transferring ownership across root paths.
      if (aliasContinuity.status === 'mismatch') {
        ctx.retainSession?.(session.sessionId);
        if (sessionScope === rootScope || ctx.snapshotRequired) {
          ctx.reportIncompleteInventory?.({ path: session.jsonlPath, error: 'Codex alias no longer matches its historical source' });
        }
        continue;
      }
      const key = canonical(path);
      const previous = historicalAliasesByPath.get(key) ?? [];
      previous.push({ sessionId: session.sessionId, cursor: cursor!, path, verifiedDeviceShift: aliasContinuity.status === 'device-shifted' });
      historicalAliasesByPath.set(key, previous);
    }
  }
  const quarantinedSessionIds = new Set<string>(initialQuarantinedSessionIds);
  const quarantineSession = (sessionIds: Iterable<string>, issue: { path: string; error: string }): void => {
    for (const id of sessionIds) {
      if (!id) continue;
      quarantinedSessionIds.add(id);
      ctx.retainSession?.(id);
    }
    ctx.reportIncompleteInventory?.(issue);
  };
  const indexedIdsByExactPath = new Map<string, string[]>();
  for (const session of indexedList) {
    const ids = indexedIdsByExactPath.get(session.jsonlPath) ?? [];
    ids.push(session.sessionId);
    indexedIdsByExactPath.set(session.jsonlPath, ids);
  }
  const buildCensusUnit = (filePath: string, info: ReturnType<typeof readCodexRolloutInfo>): IndexUnit => {
    const rawId = info.meta ? codexRawId(info.meta.id) : null;
    const parentId = info.meta ? codexParentThreadId(info.meta) : null;
    const agentPath = info.meta ? codexAgentPath(info.meta) : null;
    const agentRole = info.meta ? codexAgentRole(info.meta) : null;
    const agentNickname = info.meta ? codexAgentNickname(info.meta) : null;
    const indexedEntry = rawId ? sessionIndex.get(rawId) : undefined;
    const sessionId = info.guardian === null ? codexDbId(parentId || rawId, rootScope) ?? '' : '';
    return {
      key: filePath,
      sessionId,
      meta: {
        source: 'codex',
        guardian: info.guardian !== null,
        guardianThreadRawId: info.guardian?.threadRawId ?? rawId,
        parentThreadId: parentId,
        threadRawId: rawId,
        agentPath,
        agentRole,
        agentNickname,
        rootScope,
        storeSuffix,
        legacyGuardian: undefined,
        indexedTitle: indexedEntry?.title,
        indexedUpdatedAt: indexedEntry?.updatedAt,
        sessionIndexChanged: false,
        guardChildProjection: false,
      },
    };
  };

  const allTranscriptFiles = codexTranscriptDirs(rootDir).flatMap((transcriptDir) =>
    discoverCodexJsonlFiles(transcriptDir, reportPass1ReadIssue),
  );
  const presentDiskPaths = new Set<string>(allTranscriptFiles.map((f) => normalize(f.path)));
  const allFoldersListed = sessionsStatus === 'exists' && archivedStatus === 'exists' && !pass1ReadIncomplete;

  const filesByRolloutName = codexFilesByRolloutName(allTranscriptFiles);

  const embeddedLastCursor = new Map<string, string>();
  const embeddedPreviousCursor = new Map<string, string>();
  const priorTreeByRootPath = new Map<string, CodexTreeCursorState>();
  const treeOwnerRootByMemberPath = new Map<string, string>();
  const rootsNeedingTreeUpgrade = new Set<string>();

  const seenCandidateRoots = new Set<string>();
  // The cursor under the plain name of a compressed root is from before the
  // compression. It counts only until a listed copy of the root has been indexed,
  // and it tells only what no newer cursor tells (`outdated`).
  const registerCandidateRootCursors = (candidateRootPath: string, outdated = false): void => {
    if (seenCandidateRoots.has(candidateRootPath)) return;
    seenCandidateRoots.add(candidateRootPath);
    const normRoot = normalize(candidateRootPath);
    const lastCur = ctx.lastCursor(candidateRootPath);
    let lastTree: CodexTreeCursorState | null = null;
    if (lastCur !== null) {
      lastTree = extractCodexTreeState(lastCur);
      if (lastTree !== null) {
        priorTreeByRootPath.set(normRoot, lastTree);
        for (const [mp, mCur] of Object.entries(lastTree.treeMembers)) {
          const normMp = normalize(mp);
          if (outdated && (embeddedLastCursor.has(normMp) || ctx.lastCursor(mp) !== null)) continue;
          embeddedLastCursor.set(normMp, withInheritedStoreSuffix(mCur, lastCur));
          treeOwnerRootByMemberPath.set(normMp, normRoot);
          const altMp = isCodexCompressedPath(normMp) ? normMp.slice(0, -'.zst'.length) : `${normMp}.zst`;
          if (!treeOwnerRootByMemberPath.has(altMp)) {
            treeOwnerRootByMemberPath.set(altMp, normRoot);
          }
        }
      } else if (ctx.snapshotRequired) {
        const cachedInfo = extractCachedCodexMemberInfo(candidateRootPath, lastCur);
        const isNonRoot = cachedInfo !== null && (cachedInfo.empty || cachedInfo.guardian || cachedInfo.parentRawId !== null);
        if (!isNonRoot) {
          rootsNeedingTreeUpgrade.add(normRoot);
        }
      }
    }
    if (!isCensusPass) {
      const prevCur = ctx.previousCursor?.(candidateRootPath) ?? null;
      const treePrev = prevCur === lastCur ? lastTree : extractCodexTreeState(prevCur);
      if (treePrev !== null) {
        for (const [mp, mCur] of Object.entries(treePrev.treeMembers)) {
          const normMp = normalize(mp);
          if (outdated && (embeddedPreviousCursor.has(normMp) || (ctx.previousCursor?.(mp) ?? null) !== null)) continue;
          embeddedPreviousCursor.set(normMp, withInheritedStoreSuffix(mCur, prevCur));
        }
      }
    }
  };

  for (const session of indexedList) {
    registerCandidateRootCursors(session.jsonlPath);
  }
  for (const file of allTranscriptFiles) {
    registerCandidateRootCursors(file.path);
    if (!isCodexCompressedPath(file.path)) continue;
    const copies = filesByRolloutName.get(basename(canonical(file.path))) ?? [file.path];
    if (!copies.some((path) => {
      const cursor = ctx.lastCursor(path) ?? ctx.previousCursor?.(path) ?? null;
      return isCodexCopyCursor(cursor) || extractCodexTreeState(cursor) !== null;
    })) registerCandidateRootCursors(canonical(file.path), true);
  }

  // Roots to index from their first line although a stored cursor describes the file.
  const rereadRoots = new Set<string>();
  const effectiveLastCursor = (filePath: string): Cursor => {
    const norm = normalize(filePath);
    if (rereadRoots.has(norm)) return null;
    if (embeddedLastCursor.has(norm)) return embeddedLastCursor.get(norm)!;
    return ctx.lastCursor(filePath);
  };
  const effectivePreviousCursor = (filePath: string): Cursor => {
    if (isCensusPass) return null;
    const norm = normalize(filePath);
    if (embeddedPreviousCursor.has(norm)) return embeddedPreviousCursor.get(norm)!;
    const directPrev = ctx.previousCursor?.(filePath);
    if (directPrev !== undefined && directPrev !== null) return directPrev;
    return effectiveLastCursor(filePath);
  };

  const fullInventory = ctx.changedPaths === undefined || dirContinuity === 'device-shifted';

  // A restored or copied folder can leave one rollout in sessions/ and in
  // archived_sessions/. Both copies give the same message IDs, so a family that
  // had both would hold every message twice. Only the copy with the most lines is
  // read; on a tie, the one the index was built from. The others get a copy
  // cursor, so that they are read again only after they change. When all copies
  // of a root are compressed they are compared by content instead, further below.
  const otherCopies = new Map<string, string | null>();
  // The name has the thread ID, so any copy can tell. Opening one is the last resort.
  const isSubagentRollout = (copies: readonly string[]): boolean => {
    for (const path of copies) {
      const known = extractCachedCodexMemberInfo(path, effectiveLastCursor(path));
      if (known !== null) return known.parentRawId !== null;
    }
    for (const path of copies) {
      try {
        const { guardian, meta } = readCodexRolloutInfo(path);
        return guardian === null && meta !== null && codexParentThreadId(meta) !== null;
      } catch {
        // Another copy may be readable. This one is reported where its content is needed.
      }
    }
    return false;
  };
  const indexedLines = (path: string): number => (
    codexCursorLines(effectiveLastCursor(path) ?? effectivePreviousCursor(path))
  );
  // A file is deleted only when its source folder is there and does not have it.
  // While a folder is unavailable, these are the indexed rollouts that are not
  // listed although another copy of them is, by rollout name.
  const unlistedCopies = new Map<string, Set<string>>();
  const noteUnlistedCopy = (path: string): void => {
    if (presentDiskPaths.has(normalize(path))) return;
    const plain = canonical(path);
    const rolloutName = basename(plain);
    // A file that was compressed where it is has no copy.
    if (filesByRolloutName.get(rolloutName)?.every((copy) => canonical(copy) !== plain) !== true) return;
    unlistedCopies.set(rolloutName, (unlistedCopies.get(rolloutName) ?? new Set()).add(path));
  };
  if (!allFoldersListed) {
    for (const paths of [indexedByPath, embeddedLastCursor, embeddedPreviousCursor]) {
      for (const path of paths.keys()) {
        noteUnlistedCopy(path);
        if (!isCodexCompressedPath(path)) continue;
        // Equal compressed copies of a root are named in its cursor.
        const meta = decodeCodexZstMeta(effectiveLastCursor(path) ?? effectivePreviousCursor(path));
        if (meta?.kind === 'root') meta.duplicateProof?.paths.forEach(noteUnlistedCopy);
      }
    }
  }
  /** Why a rollout that is not listed may still exist, or null when it is gone. */
  const unavailableSource = (path: string): { path: string; error: string } | null => {
    const folder = [
      { dir: sessionsDir, status: sessionsStatus },
      { dir: archivedSessionsDir, status: archivedStatus },
    ].find(({ dir }) => pathInside(dir, path));
    if (folder === undefined) return null;
    if (folder.status === 'missing') return { path: folder.dir, error: 'Source folder is unavailable' };
    const file = inspectCodexPath(path, { noFollow: true });
    if (file.status === 'error') return sourceInventoryIssue(path, file.error);
    return file.status === 'ok' ? { path, error: 'Source folder is unavailable' } : null;
  };
  // Only needed while a source is unavailable, so it is built on first use.
  let indexedTreesByPath: Map<string, { paths: string[]; sessionIds: string[] }[]> | undefined;
  /** The trees that the index was built from and that have `path`, with the sessions that hold them. */
  const indexedTreesWith = (path: string): { paths: string[]; sessionIds: string[] }[] => {
    if (indexedTreesByPath === undefined) {
      indexedTreesByPath = new Map();
      for (const rootPath of seenCandidateRoots) {
        const cursor = ctx.lastCursor(rootPath) ?? ctx.previousCursor?.(rootPath) ?? null;
        const root = extractCachedCodexMemberInfo(rootPath, cursor);
        const sessionId = root?.parentRawId === null ? codexDbId(root.rawId, rootScope) : null;
        const tree = {
          paths: [rootPath, ...Object.keys(extractCodexTreeState(cursor)?.treeMembers ?? {})].map((member) => normalize(member)),
          sessionIds: [...(indexedIdsByExactPath.get(rootPath) ?? []), ...(sessionId === null ? [] : [sessionId])],
        };
        if (tree.sessionIds.length === 0) continue;
        for (const member of tree.paths) {
          const trees = indexedTreesByPath.get(member);
          if (trees === undefined) indexedTreesByPath.set(member, [tree]);
          else trees.push(tree);
        }
      }
    }
    return indexedTreesByPath.get(normalize(path)) ?? [];
  };
  /** By path, what the index has read of the thread and its subagents, wherever that was. */
  const indexedCursors = (sessionId: string): Record<string, string> => Object.fromEntries(
    indexedList.filter((session) => session.sessionId === sessionId).flatMap(({ jsonlPath }) => {
      const cursor = ctx.lastCursor(jsonlPath) ?? ctx.previousCursor?.(jsonlPath) ?? null;
      return cursor === null ? [] : [...Object.entries(extractCodexTreeState(cursor)?.treeMembers ?? {}), [jsonlPath, cursor]];
    }),
  );
  // Earlier versions read every copy, so a tree of theirs can have both.
  const hasTakenOver = (path: string, unlisted: ReadonlySet<string>): boolean => (
    indexedTreesWith(path).some(({ paths }) => (
      paths[0] !== normalize(path) && ![...unlisted].some((other) => paths.includes(normalize(other)))
    ))
  );
  const isListed = (path: string): boolean => (
    presentDiskPaths.has(normalize(path)) || filesByRolloutName.has(basename(canonical(path)))
  );
  // By session, filled once it is known to which thread the listed rollouts belong.
  const unavailableMembersBySession = new Map<string, CodexUnavailableMember[]>();
  // Subagent rollouts that are out of reach and have more lines than any listed copy.
  const longerThanListed = new Set<string>();
  for (const [rolloutName, copies] of filesByRolloutName) {
    const unlisted = unlistedCopies.get(rolloutName);
    if (copies.length === 1 && unlisted === undefined) continue;
    const counted = new Map<string, CodexCopyLines>();
    const unreadable = new Map<string, { path: string; error: string }>();
    const countLines = (path: string): number => {
      const known = counted.get(path);
      if (known !== undefined) return known.lines;
      try {
        const count = countCodexCopyLines(path, [providerCtx.lastCursor(path), effectiveLastCursor(path)], rootScope);
        counted.set(path, count);
        return count.lines;
      } catch (error) {
        const issue = sourceInventoryIssue(path, error);
        reportPass1ReadIssue(issue);
        unreadable.set(path, issue);
        return indexedLines(path);
      }
    };
    const markOtherCopy = (path: string): void => {
      const ownCursor = providerCtx.lastCursor(path);
      const count = counted.get(path);
      const settled = count === undefined
        || (ownCursor !== null && isCodexCopyCursor(ownCursor) && !codexCursorSignatureDiffers(ownCursor, path, rootScope));
      otherCopies.set(normalize(path), settled ? null : encodeCodexCopyCursor(count, rootScope));
    };
    // While the indexed copy is out of reach, another one takes over only if no
    // message is lost with it. It needs as many lines, and the other rollouts of
    // the tree must be listed, because the whole tree is read again. A caller that
    // keeps its stored rows does not need those: it goes on with what is listed.
    if (unlisted !== undefined && !copies.some((path) => hasTakenOver(path, unlisted))) {
      let kept = false;
      for (const path of unlisted) {
        const issue = unavailableSource(path);
        if (issue === null) continue;
        const trees = [path, ...copies].flatMap(indexedTreesWith);
        const sessionIds = trees.flatMap((tree) => tree.sessionIds);
        const longEnough = Math.max(...copies.map(countLines)) >= indexedLines(path);
        const goesOn = sessionIds.length > 0 && sessionIds.every((id) => ctx.keepsStoredRows?.(id) === true);
        if (longEnough && (goesOn || !trees.some(({ paths }) => (
          paths.some((other) => !isListed(other) && unavailableSource(other) !== null)
        )))) continue;
        // Without the newest lines of the thread itself there is nothing to go on with.
        if (goesOn && !trees.some(({ paths }) => paths[0] === normalize(path))) longerThanListed.add(normalize(path));
        else quarantineSession(sessionIds, issue);
        kept = true;
      }
      if (kept) {
        copies.forEach(markOtherCopy);
        continue;
      }
    }
    // The session is stored under a path that is out of reach, so a cursor of a listed
    // copy is from before it was there.
    if ([...unlisted ?? []].some((path) => indexedByPath.has(path) && unavailableSource(path) !== null)) {
      copies.forEach((path) => rereadRoots.add(normalize(path)));
    }
    if (copies.length === 1 || (copies.every(isCodexCompressedPath) && !isSubagentRollout(copies))) continue;
    const indexedCopy = copies.find((path) => indexedByPath.has(path));
    // Files in sessions/ are listed first.
    const currentCopy = indexedCopy ?? copies.find((path) => indexedLines(path) >= 0) ?? copies[0]!;
    let chosen = currentCopy;
    let most = -1;
    for (const path of copies) {
      if (path === currentCopy) continue;
      const lines = countLines(path);
      if (lines <= most) continue;
      most = lines;
      chosen = path;
    }
    if (indexedCodexLines(currentCopy, effectiveLastCursor(currentCopy)) >= most || countLines(currentCopy) >= most) chosen = currentCopy;
    if (!fullInventory) {
      // A change of one copy can hand over to another that nothing reported. A pass
      // over other paths does not index the longer copy, so it must not retire this one.
      if (copies.some((path) => changedFiles.has(normalize(path)))) changedFiles.add(normalize(chosen));
      else chosen = currentCopy;
    }
    // Until the session is stored under the chosen copy, only the cursor of the other
    // one tells which files it was built from. A sync that cannot send the session
    // stores the cursors of other copies all the same, so that one must stay.
    const handedOver = extractCodexTreeState(ctx.lastCursor(chosen)) !== null
      && (indexedCopy === undefined || indexedCopy === chosen);
    for (const path of copies) {
      if (path === chosen) continue;
      if (!handedOver && extractCodexTreeState(ctx.lastCursor(path)) !== null) otherCopies.set(normalize(path), null);
      else markOtherCopy(path);
    }
    // What is indexed stays as it is until its file can be read again.
    const readIssue = unreadable.get(chosen);
    if (readIssue !== undefined) {
      quarantineSession(indexedTreesWith(chosen).flatMap(({ sessionIds }) => sessionIds), readIssue);
    }
    // Indexes built before copies were told apart store the session under one copy
    // and its cursor under the other.
    if (indexedCopy !== undefined && effectiveLastCursor(chosen) !== null
      && (indexedCopy !== chosen || ctx.lastCursor(chosen) === null)) rereadRoots.add(normalize(chosen));
  }

  const activatedRootPaths = new Set<string>();
  if (!fullInventory) {
    for (const cf of [...changedFiles]) {
      const normCf = normalize(cf);
      const ownerRoot = treeOwnerRootByMemberPath.get(normCf);
      if (ownerRoot !== undefined) {
        activatedRootPaths.add(ownerRoot);
        changedFiles.add(ownerRoot);
        if (isCodexCompressedPath(ownerRoot)) {
          changedFiles.add(ownerRoot.slice(0, -'.zst'.length));
        } else {
          changedFiles.add(`${ownerRoot}.zst`);
        }
      }
      if (priorTreeByRootPath.has(normCf)) {
        activatedRootPaths.add(normCf);
      }
      const canonCf = normalize(canonical(cf));
      if (priorTreeByRootPath.has(canonCf)) {
        activatedRootPaths.add(canonCf);
      }
    }
    // Expand every known member of activated root trees (including .zst/plain counterparts and relocated archives)
    // so mid-session child compression or archive moves are never omitted from a watcher-triggered tree unit.
    for (const rootNorm of activatedRootPaths) {
      const priorTree = priorTreeByRootPath.get(rootNorm);
      if (!priorTree) continue;
      for (const [mp, mCur] of Object.entries(priorTree.treeMembers)) {
        const normMp = normalize(mp);
        const altMp = isCodexCompressedPath(normMp) ? normMp.slice(0, -'.zst'.length) : `${normMp}.zst`;
        changedFiles.add(mp);
        changedFiles.add(normMp);
        changedFiles.add(altMp);
        if (!presentDiskPaths.has(normMp) && !presentDiskPaths.has(altMp)) {
          const cachedInfo = extractCachedCodexMemberInfo(mp, mCur);
          if (cachedInfo?.rawId) {
            const relocated = findCodexFile(rootDir, cachedInfo.rawId);
            if (relocated !== null) {
              changedFiles.add(relocated);
              changedFiles.add(normalize(relocated));
            }
          }
        }
      }
    }
  }

  const assembleCodexTreeUnit = (
    rootUnit: IndexUnit,
    memberUnits: readonly IndexUnit[],
    options: {
      guardianRetractions?: readonly CodexGuardianRetractionSpec[];
      forceSnapshot?: boolean;
      replaceSnapshot?: boolean;
      duplicateEvidence?: { paths: string[]; digest: string; stats: CodexStats[] };
      duplicateProof?: CodexDuplicateProof;
      metadataOnly?: boolean;
      atomicGroup?: string;
      retractSessionIds?: string[];
      redirectRetractedSessionMemories?: IndexUnit['redirectRetractedSessionMemories'];
      aliasEvidence?: ReadonlyMap<string, { sessionId: string; cursor: string; path: string; verifiedDeviceShift: boolean }[]>;
      verifiedContinuityByKey?: ReadonlyMap<string, CodexVerifiedContinuityToken>;
    } = {},
  ): IndexUnit => {
    const rootMeta = rootUnit.meta as {
      userFork?: boolean;
      threadRawId: string;
      indexedTitle?: string;
      indexedUpdatedAt?: string | null;
      sessionIndexChanged?: boolean;
      verifiedDeviceShift?: boolean;
      verifiedContinuity?: CodexVerifiedContinuityToken;
      identityOnly?: boolean;
      identityStat?: CodexStats;
      historicalAliases?: { sessionId?: string; cursor: string; path: string; verifiedDeviceShift?: boolean }[];
    };
    const specsByPath = new Map<string, CodexTreeMemberSpec>();
    for (const u of memberUnits) {
      const m = u.meta as {
        threadRawId: string;
        parentThreadId?: string | null;
        parentAgentId?: string | null;
        calculatedDepth?: number;
        agentPath?: string | null;
        agentRole?: string | null;
        agentNickname?: string | null;
        verifiedDeviceShift?: boolean;
        verifiedContinuity?: CodexVerifiedContinuityToken;
        identityOnly?: boolean;
        identityStat?: CodexStats;
        historicalAliases?: { sessionId?: string; cursor: string; path: string; verifiedDeviceShift?: boolean }[];
      };
      // Another compressed copy of the root. Both give the same message IDs.
      if (!m.parentThreadId && u.key !== rootUnit.key
        && isCodexCompressedPath(u.key) && isCodexCompressedPath(rootUnit.key)) continue;
      const unitContinuity = options.verifiedContinuityByKey?.get(u.key) ?? m.verifiedContinuity;
      const unitAliases = [
        ...(m.historicalAliases ?? []),
        ...(historicalAliasesByPath.get(canonical(u.key)) ?? []),
        ...(options.aliasEvidence?.get(canonical(u.key)) ?? []),
      ];
      const normPath = normalize(u.key);
      specsByPath.set(normPath, {
        path: u.key,
        threadRawId: m.threadRawId,
        parentThreadId: m.parentThreadId ?? null,
        parentAgentId: m.parentAgentId ?? null,
        depth: u.key === rootUnit.key ? 0 : (m.calculatedDepth ?? 1),
        agentPath: m.agentPath ?? null,
        agentRole: m.agentRole ?? null,
        agentNickname: m.agentNickname ?? null,
        guardian: false,
        ...((m.verifiedDeviceShift || unitContinuity !== undefined)
          ? { verifiedDeviceShift: true, ...(unitContinuity !== undefined ? { verifiedContinuity: unitContinuity } : {}) }
          : {}),
        ...(m.identityOnly ? { identityOnly: true, identityStat: m.identityStat } : {}),
        ...(unitAliases.length > 0 ? { historicalAliases: unitAliases } : {}),
      });
    }
    const rootNorm = normalize(rootUnit.key);
    if (!specsByPath.has(rootNorm)) {
      const rootContinuity = options.verifiedContinuityByKey?.get(rootUnit.key) ?? rootMeta.verifiedContinuity;
      const rootAliases = [
        ...(rootMeta.historicalAliases ?? []),
        ...(historicalAliasesByPath.get(canonical(rootUnit.key)) ?? []),
        ...(options.aliasEvidence?.get(canonical(rootUnit.key)) ?? []),
      ];
      specsByPath.set(rootNorm, {
        path: rootUnit.key,
        threadRawId: rootMeta.threadRawId,
        parentThreadId: null,
        parentAgentId: null,
        depth: 0,
        agentPath: null,
        guardian: false,
        ...((rootMeta.verifiedDeviceShift || rootContinuity !== undefined)
          ? { verifiedDeviceShift: true, ...(rootContinuity !== undefined ? { verifiedContinuity: rootContinuity } : {}) }
          : {}),
        ...(rootMeta.identityOnly ? { identityOnly: true, identityStat: rootMeta.identityStat } : {}),
        ...(rootAliases.length > 0 ? { historicalAliases: rootAliases } : {}),
      });
    }
    const rootSpec = specsByPath.get(rootNorm)!;
    const descendantSpecs = [...specsByPath.values()]
      .filter((s) => normalize(s.path) !== rootNorm)
      .sort((a, b) => a.depth - b.depth || a.threadRawId.localeCompare(b.threadRawId) || a.path.localeCompare(b.path));
    const orderedMembers = [rootSpec, ...descendantSpecs];

    const priorTree = priorTreeByRootPath.get(rootNorm);
    const offlineAllowedChildRawIds = new Set<string>();
    if (priorTree !== null && priorTree !== undefined && !ctx.force && !options.replaceSnapshot) {
      for (const [mp, mCur] of Object.entries(priorTree.treeMembers)) {
        const normMp = normalize(mp);
        const altMp = isCodexCompressedPath(normMp) ? normMp.slice(0, -'.zst'.length) : `${normMp}.zst`;
        if (!presentDiskPaths.has(normMp) && !presentDiskPaths.has(altMp)) {
          const offlineInfo = extractCachedCodexMemberInfo(mp, mCur);
          if (offlineInfo?.rawId && !offlineInfo.guardian && !offlineInfo.empty) {
            offlineAllowedChildRawIds.add(offlineInfo.rawId);
          }
        }
      }
    }
    const spawnDirectory = buildCodexTreeSpawnDirectory(
      orderedMembers,
      priorTree?.treeSpawnDir,
      offlineAllowedChildRawIds,
    );
    const unavailableMembers = unavailableMembersBySession.get(rootUnit.sessionId);
    const rootContinuity = options.verifiedContinuityByKey?.get(rootUnit.key) ?? rootMeta.verifiedContinuity;
    let maxMemberMtime = 0;
    for (const member of orderedMembers) {
      const normM = normalize(member.path);
      const cachedCur = embeddedLastCursor.get(normM);
      let memberMtime = cachedCur !== undefined ? Number(cachedCur.split(':')[0]) : NaN;
      if (!Number.isFinite(memberMtime) || changedFiles.has(member.path) || changedFiles.has(normM) || fullInventory) {
        try {
          memberMtime = statSync(member.path).mtimeMs;
        } catch {
          /* ignore offline or vanished file */
        }
      }
      if (Number.isFinite(memberMtime) && memberMtime > maxMemberMtime) {
        maxMemberMtime = memberMtime;
      }
    }

    return {
      key: rootUnit.key,
      sessionId: rootUnit.sessionId,
      ...(maxMemberMtime > 0 ? { indexMtime: maxMemberMtime } : {}),
      ...(options.atomicGroup !== undefined ? { atomicGroup: options.atomicGroup } : {}),
      ...(options.retractSessionIds !== undefined && options.retractSessionIds.length > 0
        ? { retractSessionIds: options.retractSessionIds }
        : {}),
      ...(options.redirectRetractedSessionMemories !== undefined
        ? { redirectRetractedSessionMemories: options.redirectRetractedSessionMemories }
        : {}),
      meta: {
        kind: 'codex-root-tree',
        source: 'codex',
        guardian: false,
        parentThreadId: null,
        threadRawId: rootMeta.threadRawId,
        ...(rootMeta.userFork ? { userFork: true } : {}),
        rootScope,
        storeSuffix,
        indexedTitle: rootMeta.indexedTitle,
        indexedUpdatedAt: rootMeta.indexedUpdatedAt,
        sessionIndexChanged: Boolean(rootMeta.sessionIndexChanged),
        members: orderedMembers,
        spawnDirectory,
        ...(unavailableMembers !== undefined ? {
          unavailableMembers,
          keepsStoredRows: ctx.keepsStoredRows?.(rootUnit.sessionId) === true,
          storedCursors: indexedCursors(rootUnit.sessionId),
        } : {}),
        ...(options.guardianRetractions && options.guardianRetractions.length > 0
          ? { guardianRetractions: options.guardianRetractions }
          : {}),
        ...((rootMeta.verifiedDeviceShift || rootContinuity !== undefined)
          ? { verifiedDeviceShift: true, ...(rootContinuity !== undefined ? { verifiedContinuity: rootContinuity } : {}) }
          : {}),
        ...(rootMeta.identityOnly ? { identityOnly: true, identityStat: rootMeta.identityStat } : {}),
        ...(options.forceSnapshot ? { forceSnapshot: true } : {}),
        ...(options.replaceSnapshot ? { replaceSnapshot: true } : {}),
        ...(options.duplicateEvidence !== undefined ? { duplicateEvidence: options.duplicateEvidence } : {}),
        ...(options.duplicateProof !== undefined ? { duplicateProof: options.duplicateProof } : {}),
        ...(options.metadataOnly ? { metadataOnly: true } : {}),
        ...(rereadRoots.has(rootNorm) ? { reread: true } : {}),
        ...(rootSpec.historicalAliases ? { historicalAliases: rootSpec.historicalAliases } : {}),
      },
    };
  };

  const collectTargetFamilyUnits = (
    targetSessionIds: ReadonlySet<string>,
    {
      pass1Evaluated = new Map<string, { unit: IndexUnit | null; readFailed: boolean }>(),
      allTargetsGuaranteedChildless = false,
      outGuardiansByRawId,
      reportIssue,
    }: {
      pass1Evaluated?: ReadonlyMap<string, { unit: IndexUnit | null; readFailed: boolean }>;
      allTargetsGuaranteedChildless?: boolean;
      outGuardiansByRawId?: Map<string, CodexGuardianRetractionSpec>;
      reportIssue: (issue: { path: string; error: string }) => void;
    },
  ): IndexUnit[] => {
    const candidates: IndexUnit[] = [];
    for (const transcriptDir of codexTranscriptDirs(rootDir)) {
      for (const file of discoverCodexJsonlFiles(transcriptDir, reportIssue)) {
        if (otherCopies.has(normalize(file.path))) continue;
        const cached = pass1Evaluated.get(file.path);
        if (cached !== undefined) {
          if (cached.unit !== null) {
            const cm = cached.unit.meta as { guardian?: boolean; guardianThreadRawId?: string | null; threadRawId?: string | null };
            if (cm?.guardian) {
              const gRaw = cm.guardianThreadRawId ?? cm.threadRawId ?? null;
              if (gRaw && outGuardiansByRawId && !outGuardiansByRawId.has(gRaw)) {
                outGuardiansByRawId.set(gRaw, { path: file.path, threadRawId: gRaw });
              }
            } else {
              candidates.push(cached.unit);
            }
          }
          continue;
        }
        const cursor = effectiveLastCursor(file.path);
        let unchangedSource = false;
        if (cursor !== null) {
          try {
            unchangedSource = !codexCursorSignatureDiffers(cursor, file.path, rootScope);
          } catch {
            // Fall through so unreadable/vanished paths still report incomplete inventory.
            unchangedSource = false;
          }
        }
        if (unchangedSource && cursor !== null) {
          const cachedInfo = extractCachedCodexMemberInfo(file.path, cursor);
          if (cachedInfo !== null) {
            if (cachedInfo.empty || cachedInfo.guardian || cachedInfo.rawId === null) continue;
            if (allTargetsGuaranteedChildless && cachedInfo.parentRawId !== null) continue;
            const indexedEntry = sessionIndex.get(cachedInfo.rawId);
            candidates.push({
              key: file.path,
              sessionId: '',
              meta: {
                source: 'codex',
                guardian: false,
                parentThreadId: cachedInfo.parentRawId,
                threadRawId: cachedInfo.rawId,
                agentPath: cachedInfo.agentPath,
                agentRole: cachedInfo.agentRole,
                agentNickname: cachedInfo.agentNickname,
                rootScope,
                storeSuffix,
                indexedTitle: indexedEntry?.title,
                indexedUpdatedAt: indexedEntry?.updatedAt,
              },
            });
            continue;
          }
          if (isCodexCompressedPath(file.path)) {
            const exactIds = indexedIdsByExactPath.get(file.path);
            if (exactIds !== undefined && exactIds.length > 0) {
              if (exactIds.every(id => !targetSessionIds.has(id))) continue;
            } else if (allTargetsGuaranteedChildless) {
              continue;
            }
          }
        }
        let info: ReturnType<typeof readCodexRolloutInfo>;
        try {
          info = readCodexRolloutInfo(file.path);
        } catch (error) {
          reportIssue(sourceInventoryIssue(file.path, error));
          continue;
        }
        const unit = buildCensusUnit(file.path, info);
        const um = unit.meta as { guardian?: boolean; guardianThreadRawId?: string | null; threadRawId?: string | null };
        if (um?.guardian) {
          const gRaw = um.guardianThreadRawId ?? um.threadRawId ?? null;
          if (gRaw && outGuardiansByRawId && !outGuardiansByRawId.has(gRaw)) {
            outGuardiansByRawId.set(gRaw, { path: file.path, threadRawId: gRaw });
          }
        } else if (um?.threadRawId) {
          candidates.push(unit);
        }
      }
    }
    const censusParents = new Map<string, string | null>();
    const censusRoots = new Set<string>();
    for (const unit of candidates) {
      const m = unit.meta as { threadRawId: string; parentThreadId: string | null };
      if (!m.parentThreadId) {
        censusParents.set(m.threadRawId, null);
        censusRoots.add(m.threadRawId);
      } else if (!censusParents.has(m.threadRawId)) {
        censusParents.set(m.threadRawId, m.parentThreadId);
      }
    }
    const matched: IndexUnit[] = [];
    for (const unit of candidates) {
      const m = unit.meta as { threadRawId: string; parentThreadId: string | null };
      if (!m.parentThreadId) {
        const sid = codexDbId(m.threadRawId, rootScope) ?? '';
        if (targetSessionIds.has(sid)) {
          matched.push({ ...unit, sessionId: sid, meta: { ...(unit.meta as object), calculatedDepth: 0, parentAgentId: null } });
        }
        continue;
      }
      const ancestry = resolveCodexAncestry(m.threadRawId, m.parentThreadId, censusParents);
      if (ancestry.cyclic || !censusRoots.has(ancestry.rootRawId)) continue;
      const sid = codexDbId(ancestry.rootRawId, rootScope) ?? '';
      if (!targetSessionIds.has(sid)) continue;
      matched.push({
        ...unit,
        sessionId: sid,
        meta: {
          ...(unit.meta as object),
          calculatedDepth: ancestry.calculatedDepth,
          parentAgentId: ancestry.calculatedDepth >= 2 ? codexDbId(m.parentThreadId, rootScope) : null,
        },
      });
    }
    return matched;
  };
  if (censusTargetSessionIds !== undefined) {
    const familyUnits = collectTargetFamilyUnits(censusTargetSessionIds, {
      reportIssue: reportPass1ReadIssue,
    });
    const bySession = new Map<string, IndexUnit[]>();
    for (const unit of familyUnits) {
      const list = bySession.get(unit.sessionId) ?? [];
      list.push(unit);
      bySession.set(unit.sessionId, list);
    }
    const treeUnits: IndexUnit[] = [];
    for (const [, fam] of bySession) {
      const roots = fam
        .filter((u) => !(u.meta as { parentThreadId?: string | null }).parentThreadId)
        .sort((a, b) => a.key.localeCompare(b.key));
      if (roots[0]) {
        treeUnits.push(assembleCodexTreeUnit(roots[0], fam));
      }
    }
    return treeUnits;
  }
  const pass1Evaluated = new Map<string, { unit: IndexUnit | null; readFailed: boolean }>();
  let opaqueIdentityIncomplete = false;
  const verifiedShiftPaths = new Set<string>();
  const unchangedInventory: { path: string; cursor: Cursor }[] = [];
  const openedPaths = new Set<string>();
  const verifiedContinuityByKey = new Map<string, CodexVerifiedContinuityToken>();
  /** Stores a cursor for a file that the index does not read. */
  const otherCopyUnit = (key: string, copyCursor: string): IndexUnit => ({
    key,
    sessionId: '',
    meta: { source: 'codex', guardian: false, parentThreadId: null, threadRawId: null, rootScope, storeSuffix, copyCursor },
  });
  const rawDiscovered: IndexUnit[] = allTranscriptFiles.flatMap<IndexUnit>((file) => {
    const copyCursor = otherCopies.get(normalize(file.path));
    if (copyCursor !== undefined) return copyCursor === null ? [] : [otherCopyUnit(file.path, copyCursor)];
    if (initialQuarantinedSessionIds.size > 0) {
      const owner = indexedByPath.get(file.path) ?? indexedByPath.get(canonical(file.path));
      if (owner && initialQuarantinedSessionIds.has(owner)) {
        pass1Evaluated.set(file.path, { unit: null, readFailed: true });
        return [];
      }
    }
    const normFilePath = normalize(file.path);
    const fileChanged = changedFiles.has(normFilePath);
    const scopeMigration = forcedMigrationPaths.has(canonical(file.path)) || historicalAliasesByPath.has(canonical(file.path));
    const needsTreeUpgrade = rootsNeedingTreeUpgrade.has(normFilePath);
    if (!fullInventory && !sessionIndexChanged && !fileChanged && !scopeMigration && !needsTreeUpgrade
      && unmigratedSessionsInRoot.length === 0) {
      const cursor = effectiveLastCursor(file.path);
      const meta = decodeCodexZstMeta(cursor);
      const needsIdentity = cursor !== null && isCodexCompressedPath(file.path)
        && parseCodexZstMeta(cursor).status === 'absent';
      unchangedInventory.push({ path: file.path, cursor });
      if (meta?.kind === 'root' && meta.duplicateProof
        && meta.duplicateProof.paths.some(path => changedFiles.has(normalize(path)))) {
        // Already pushed into unchangedInventory above.
      }
      if (!needsIdentity) return [];
    }
    const cursor = effectiveLastCursor(file.path);
    const priorCursor = effectivePreviousCursor(file.path);
    // Compression changes the unit key. Consult the missing plain sibling's
    // checkpoint for children too: indexedSessions only lists family roots.
    let archiveProof: CodexArchiveProof | undefined;
    let archiveCursor: string | null = null;
    if (!isCensusPass && isCodexCompressedPath(file.path) && dirContinuity === 'device-shifted') {
      const plain = canonical(file.path);
      if (priorCursor === null || indexedByPath.has(plain) || embeddedPreviousCursor.has(normalize(plain)) || embeddedLastCursor.has(normalize(plain))) {
        const previous = effectivePreviousCursor(plain);
        const parsed = parseCodexStore(previous);
        if (previous !== null && parsed.status === 'valid'
          && codexDirectoryContinuity(parsed.store, liveRootStat) === 'device-shifted') {
          const previousIdentity = codexFileIdentity(previous);
          if (previousIdentity?.basic === true) {
            const basicProof = verifyCodexBasicArchive(plain, previousIdentity, rootDir);
            if (!basicProof?.preservesIndexedLength || !storeMatchesRoot(parsed.store)) {
              const rootOwner = treeOwnerRootByMemberPath.get(normalize(plain));
              const rootOwnerId = rootOwner ? indexedByPath.get(rootOwner) : undefined;
              quarantineSession(rootOwnerId ? [rootOwnerId] : [], {
                path: file.path, error: basicProof && !basicProof.preservesIndexedLength
                  ? 'Codex archive is shorter than its previously indexed rollout'
                  : 'Codex archive no longer matches its historical rollout',
              });
              pass1Evaluated.set(file.path, { unit: null, readFailed: true });
              return [];
            }
            archiveCursor = previous;
            archiveProof = basicProof;
          } else {
            archiveCursor = previous;
            const prior = decodeCodexCursor(previous);
            const owner = indexedByPath.get(plain)
              ?? (prior && codexDbId(codexParentThreadId(prior.meta) || prior.threadRawId, rootScope));
            const proof = checkArchive(plain, previous, rootDir);
            const priorOwner = prior && codexDbId(codexParentThreadId(prior.meta) || prior.threadRawId, prior.rootScope);
            if (!proof?.preservesIndexedLength || !owner || (indexedByPath.has(plain) && owner !== priorOwner)
              || !storeMatchesRoot(parsed.store)) {
              const rootOwner = treeOwnerRootByMemberPath.get(normalize(plain));
              const rootOwnerId = rootOwner ? indexedByPath.get(rootOwner) : undefined;
              quarantineSession([owner, rootOwnerId].filter((x): x is string => Boolean(x)), {
                path: file.path, error: proof && !proof.preservesIndexedLength
                  ? 'Codex archive is shorter than its previously indexed rollout'
                  : 'Codex archive no longer matches its historical rollout',
              });
              pass1Evaluated.set(file.path, { unit: null, readFailed: true });
              return [];
            }
            archiveProof = proof;
          }
        }
      }
    }
    const unchangedSource = !archiveProof && cursor !== null && !codexCursorSignatureDiffers(cursor, file.path, rootScope);
    const cursorStoreStatus = parseCodexStore(cursor).status;
    const unchangedStore = cursorStoreStatus !== 'invalid'
      && (storeSuffix === undefined || !cursor?.includes(CODEX_STORE_CURSOR_TAG) || cursor.endsWith(storeSuffix));
    const opaqueLegacy = cursor !== null && isCodexCompressedPath(file.path)
      && parseCodexZstMeta(cursor).status === 'absent';
    const identityOnly = unchangedSource && unchangedStore && opaqueLegacy;
    const indexedSessionId = indexedByPath.get(file.path);
    if (unchangedSource && !identityOnly && !scopeMigration && !sessionIndexChanged && !fileChanged && !needsTreeUpgrade
      && indexedSessionId !== undefined
      && storeSuffix !== undefined && cursorStoreStatus === 'absent'
      && cursorIdentifiesCodexFile(cursor, file.path, { unshared: true })) {
      const cachedInfo = extractCachedCodexMemberInfo(file.path, cursor);
      if (!isCensusPass && fullInventory) unchangedInventory.push({ path: file.path, cursor });
      return [{
        key: file.path,
        sessionId: indexedSessionId,
        meta: {
          source: 'codex',
          guardian: false,
          parentThreadId: null,
          threadRawId: cachedInfo?.rawId ?? null,
          rootScope,
          storeSuffix,
          storeOnlyCandidate: true,
        },
      }];
    }
    // A session-index-only refresh must update the aggregate, but a
    // strengthened cursor already contains the identity needed to construct
    // the normal-session unit. Avoid reopening every historical rollout for
    // guardian classification when its source signature is unchanged.
    if (sessionIndexChanged && !fileChanged && !scopeMigration && !needsTreeUpgrade && unchangedSource && unchangedStore) {
      const checkpoint = decodeCodexCursor(cursor);
      if (checkpoint !== null) {
        const parentId = codexParentThreadId(checkpoint.meta);
        if (parentId !== null) {
          unchangedInventory.push({ path: file.path, cursor });
          return [];
        }
        const indexed = sessionIndex.get(checkpoint.threadRawId);
        const sessionId = codexDbId(checkpoint.threadRawId, rootScope) ?? '';
        return [{
          key: file.path,
          sessionId,
          meta: {
            source: 'codex', guardian: false, parentThreadId: null, threadRawId: checkpoint.threadRawId,
            rootScope,
            storeSuffix,
            indexedTitle: indexed?.title,
            indexedUpdatedAt: indexed?.updatedAt,
            sessionIndexChanged: true,
            metadataEligible: trustedCursorIdentity(checkpoint)
              && checkpoint.threadRawId === codexRawId(checkpoint.meta.id)
              && checkpoint.sourceInode === checkpoint.inode
              && indexedBySessionId.get(sessionId)?.jsonlPath === file.path,
          },
        }];
      }
      const rawParts = cursor.split(CODEX_STORE_CURSOR_TAG)[0]!.split(':');
      if (rawParts[5] === CODEX_BASIC_CURSOR_TAG) return [];
      if (isCodexCompressedPath(file.path)) {
        const zstMeta = decodeCodexZstMeta(cursor);
        if (zstMeta !== null) {
          if (zstMeta.kind !== 'root') {
            if (zstMeta.kind === 'child') unchangedInventory.push({ path: file.path, cursor });
            return [];
          }
          const indexed = sessionIndex.get(zstMeta.threadRawId);
          return [{
            key: file.path,
            sessionId: codexDbId(zstMeta.threadRawId, rootScope) ?? '',
            meta: {
              source: 'codex', guardian: false, parentThreadId: null, threadRawId: zstMeta.threadRawId,
              rootScope,
              storeSuffix,
              indexedTitle: indexed?.title,
              indexedUpdatedAt: indexed?.updatedAt,
              sessionIndexChanged: true,
              metadataOnly: indexedBySessionId.get(codexDbId(zstMeta.threadRawId, rootScope) ?? '')?.jsonlPath === file.path,
            },
          }];
        }
      }
    }
    // Skip unchanged files before paying for guardian detection: guardian
    // status is content-derived, so a file whose cursor signature still
    // matches cannot have changed status. Pre-v3 databases may still hold
    // guardian session rows; the v3 marker bump forces one full replay that
    // retracts them.
    if (!sessionIndexChanged && !fileChanged && !scopeMigration && !needsTreeUpgrade && unchangedSource && unchangedStore && !identityOnly) {
      if (!isCensusPass) unchangedInventory.push({ path: file.path, cursor });
      return [];
    }
    const priorDecoded = priorCursor === null ? null : decodeCodexCursor(priorCursor);
    const fallbackRawParent = priorDecoded ? (codexParentThreadId(priorDecoded.meta) || priorDecoded.threadRawId) : null;
    const ownerRootPath = treeOwnerRootByMemberPath.get(normFilePath);
    const ownerRootSessionId = ownerRootPath ? indexedByPath.get(ownerRootPath) : undefined;
    const fallbackSessionIds = new Set<string>([
      ...(indexedSessionId !== undefined ? [indexedSessionId] : []),
      ...(ownerRootSessionId !== undefined ? [ownerRootSessionId] : []),
      ...(fallbackRawParent ? [
        codexDbId(fallbackRawParent, priorDecoded?.rootScope ?? rootScope) ?? '',
        codexDbId(fallbackRawParent, rootScope) ?? '',
      ] : []),
    ]);
    let guardian: { threadRawId: string; lineNum: number } | null;
    let meta: any;
    let identityStat: CodexStats | undefined;
    try {
      if (identityOnly) identityStat = codexStatSync(file.path);
      const info = archiveProof?.info ?? readCodexRolloutInfo(file.path);
      if (identityStat !== undefined && (!sameStat(identityStat, codexStatSync(file.path))
        || codexCursorSignatureDiffers(cursor!, file.path, rootScope))) {
        throw new RetryableSourceReadError(file.path, 'Legacy Codex archive changed during identity discovery');
      }
      openedPaths.add(file.path);
      guardian = info.guardian;
      meta = info.meta;
      pass1Evaluated.set(file.path, { unit: buildCensusUnit(file.path, info), readFailed: false });
    } catch (error) {
      pass1ReadIncomplete = true;
      if (opaqueLegacy) opaqueIdentityIncomplete = true;
      pass1Evaluated.set(file.path, { unit: null, readFailed: true });
      if (!isCensusPass && priorCursor !== null) {
        quarantineSession(fallbackSessionIds, sourceInventoryIssue(file.path, error));
      } else {
        ctx.reportIncompleteInventory?.(sourceInventoryIssue(file.path, error));
      }
      return [];
    }
    const rawId = meta ? codexRawId(meta.id) : null;
    if (rawId === null && guardian === null && priorCursor !== null
      && (!identityOnly || fallbackSessionIds.size > 0)) {
      quarantineSession(fallbackSessionIds, { path: file.path, error: 'Previously indexed rollout has no readable session identity' });
      return [];
    }
    const parentId = meta ? codexParentThreadId(meta) : null;
    const agentPath = meta ? codexAgentPath(meta) : null;
    const agentRole = meta ? codexAgentRole(meta) : null;
    const agentNickname = meta ? codexAgentNickname(meta) : null;
    const indexed = rawId ? sessionIndex.get(rawId) : undefined;
    const legacyGuardian = guardian !== null && rootScope !== null ? confirmedGuardians.get(file.path) : undefined;
    const immediateSessionId = guardian === null ? codexDbId(parentId || rawId, rootScope) ?? '' : '';
    let exactMember = unchangedSource;
    let verifiedDeviceShift = false;
    let verifiedContinuity: CodexVerifiedContinuityToken | undefined;
    if (archiveProof && archiveCursor) {
      const stat = archiveProof.stat;
      verifiedDeviceShift = true;
      verifiedShiftPaths.add(file.path);
      verifiedContinuity = {
        dev: stat.devExact, inode: stat.inoExact, birthtimeNs: stat.birthtimeNsExact,
        priorCursor: archiveCursor, archiveStat: stat, rootDir,
        expectedSessionId: immediateSessionId, expectedRootScope: rootScope,
      };
      verifiedContinuityByKey.set(file.path, verifiedContinuity);
    } else if (!isCensusPass && priorCursor !== null && (!unchangedSource || !unchangedStore) && legacyGuardian === undefined) {
      const memberStoreParsed = parseCodexStore(priorCursor);
      if (cursorStoreStatus === 'invalid' || memberStoreParsed.status === 'invalid') {
        quarantineSession([...fallbackSessionIds, ...(immediateSessionId ? [immediateSessionId] : [])], {
          path: file.path,
          error: 'Codex store checkpoint is invalid',
        });
        return [];
      }
      const memberStore = memberStoreParsed.status === 'valid' ? memberStoreParsed.store : null;
      if (!unchangedSource) {
        const memberDirContinuity = memberStore !== null
          ? (verifiedStoreIdentities.has(codexStoreKey(memberStore)) || storeMatchesRoot(memberStore)
            ? codexDirectoryContinuity(memberStore, liveRootStat)
            : 'mismatch')
          : 'exact';
        const memberAllowDeviceShift = memberStore !== null
          ? memberDirContinuity === 'device-shifted'
          : allowLegacyDeviceShift;
        const memberIdentity = codexFileIdentity(priorCursor);
        const priorExpectedScope = priorDecoded?.rootScope ?? (indexedSessionId !== undefined
          ? (/^codex:([^:]+):[^:]+$/.exec(indexedSessionId)?.[1] ?? null)
          : rootScope);
        const continuity = verifyCodexMemberContinuity(
          file.path,
          priorCursor,
          indexedSessionId ?? (immediateSessionId || null),
          priorExpectedScope,
          {
            rootDir,
            allowDeviceShift: memberAllowDeviceShift,
            rolloutInfo: { guardian, meta },
          },
        );
        exactMember = continuity.status === 'exact';
        if (continuity.status === 'device-shifted') {
          verifiedDeviceShift = true;
          verifiedShiftPaths.add(file.path);
          verifiedContinuity = {
            dev: continuity.stat.devExact,
            inode: continuity.stat.inoExact,
            birthtimeNs: continuity.stat.birthtimeNsExact,
            priorCursor,
            rootDir,
            expectedSessionId: indexedSessionId ?? (immediateSessionId || null),
            expectedRootScope: priorExpectedScope,
          };
          verifiedContinuityByKey.set(file.path, verifiedContinuity);
        } else if (continuity.status === 'mismatch') {
          let memberDevDiffers = false;
          if (memberIdentity !== null) {
            const inspected = inspectCodexPath(file.path, { noFollow: true });
            memberDevDiffers = inspected.status === 'ok' && !cursorIntegerMatches(memberIdentity.device, inspected.stat.devExact);
          }
          const quarantinedByShiftOrError = continuity.reason === 'error'
            || continuity.reason === 'symlink'
            || dirContinuity === 'device-shifted'
            || memberDevDiffers;
          if (quarantinedByShiftOrError) {
            const issue = continuity.reason === 'error'
              ? sourceInventoryIssue(file.path, continuity.error)
              : { path: file.path, error: 'Codex rollout no longer matches its historical source' };
            quarantineSession([...fallbackSessionIds, ...(immediateSessionId ? [immediateSessionId] : [])], issue);
            return [];
          }
        }
      }
    }
    return [{
      key: file.path,
      sessionId: immediateSessionId,
      ...(legacyGuardian === undefined ? {} : {
        atomicGroup: `guardian-replay:${legacyGuardian.sessionId}`,
        retractSessionIds: [legacyGuardian.sessionId],
      }),
      meta: {
        source: 'codex',
        guardian: guardian !== null,
        guardianThreadRawId: guardian?.threadRawId ?? rawId,
        ...(!parentId && meta?.forked_from_id ? { userFork: true } : {}),
        parentThreadId: parentId,
        threadRawId: rawId,
        agentPath,
        agentRole,
        agentNickname,
        exactMember,
        hadPriorCursor: priorCursor !== null,
        fileChanged,
        scopeMigration,
        needsTreeUpgrade,
        rootScope,
        storeSuffix,
        ...(verifiedDeviceShift ? { verifiedDeviceShift: true, verifiedContinuity } : {}),
        legacyGuardian,
        indexedTitle: indexed?.title,
        indexedUpdatedAt: indexed?.updatedAt,
        sessionIndexChanged,
        guardChildProjection: (indexedBySessionId.get(immediateSessionId)?.memberSessionIds?.length ?? 0) > 0,
        ...(identityOnly ? { identityOnly: true, identityStat } : {}),
      },
    }];
  });

  // Resolve transitive ancestry (G -> C -> R) across all pass-1 and cached unchanged rollouts.
  const discoveredByNormPath = new Map<string, IndexUnit>();
  for (const unit of rawDiscovered) {
    discoveredByNormPath.set(normalize(unit.key), unit);
  }
  const parentByRawId = new Map<string, string | null>();
  const liveRootRawIds = new Set<string>();
  const registerThreadEdge = (rawId: string | null | undefined, parentId: string | null | undefined): void => {
    if (!rawId) return;
    if (!parentId) {
      parentByRawId.set(rawId, null);
      liveRootRawIds.add(rawId);
    } else if (!parentByRawId.has(rawId)) {
      parentByRawId.set(rawId, parentId);
    }
  };
  for (const unit of rawDiscovered) {
    const m = unit.meta as { guardian?: boolean; threadRawId?: string | null; parentThreadId?: string | null };
    if (m.guardian || !m.threadRawId) continue;
    registerThreadEdge(m.threadRawId, m.parentThreadId ?? null);
  }
  const resolvedUnchangedUnits = new Map<string, IndexUnit>();
  const unchangedOpaquePaths: string[] = [];
  for (const { path, cursor } of unchangedInventory) {
    const normPath = normalize(path);
    if (discoveredByNormPath.has(normPath)) continue;
    const cachedInfo = extractCachedCodexMemberInfo(path, cursor);
    if (cachedInfo !== null) {
      if (cachedInfo.empty || cachedInfo.guardian || cachedInfo.rawId === null) continue;
      registerThreadEdge(cachedInfo.rawId, cachedInfo.parentRawId);
      const indexedEntry = sessionIndex.get(cachedInfo.rawId);
      resolvedUnchangedUnits.set(normPath, {
        key: path,
        sessionId: '',
        meta: {
          source: 'codex',
          guardian: false,
          parentThreadId: cachedInfo.parentRawId,
          threadRawId: cachedInfo.rawId,
          agentPath: cachedInfo.agentPath,
          agentRole: cachedInfo.agentRole,
          agentNickname: cachedInfo.agentNickname,
          rootScope,
          storeSuffix,
          indexedTitle: indexedEntry?.title,
          indexedUpdatedAt: indexedEntry?.updatedAt,
          sessionIndexChanged: false,
        },
      });
    } else if (cursor !== null) {
      unchangedOpaquePaths.push(path);
    }
  }
  // If !fullInventory saw an active root or a new child whose parent was also newly created on disk (cursor === null)
  // outside changedPaths, inspect unindexed (cursor === null) inventory files so simultaneous parent+child creation
  // or mid-session child spawns/compressions attach cleanly without emitting unrelated unindexed roots.
  if (!fullInventory) {
    const hasUnresolvedParent = rawDiscovered.some((u) => {
      const m = u.meta as { guardian?: boolean; parentThreadId?: string | null };
      return !m.guardian && Boolean(m.parentThreadId) && !parentByRawId.has(m.parentThreadId!);
    });
    if (hasUnresolvedParent || liveRootRawIds.size > 0 || activatedRootPaths.size > 0) {
      for (const { path, cursor } of unchangedInventory) {
        const normPath = normalize(path);
        if (cursor !== null || discoveredByNormPath.has(normPath) || resolvedUnchangedUnits.has(normPath)) continue;
        try {
          const info = readCodexRolloutInfo(path);
          openedPaths.add(path);
          const built = buildCensusUnit(path, info);
          pass1Evaluated.set(path, { unit: built, readFailed: false });
          const bm = built.meta as { guardian?: boolean; threadRawId?: string | null; parentThreadId?: string | null };
          if (!bm.guardian && bm.threadRawId && (hasUnresolvedParent || Boolean(bm.parentThreadId))) {
            registerThreadEdge(bm.threadRawId, bm.parentThreadId ?? null);
            rawDiscovered.push(built);
            discoveredByNormPath.set(normPath, built);
          }
        } catch (error) {
          if (hasUnresolvedParent) {
            reportPass1ReadIssue(sourceInventoryIssue(path, error));
          }
        }
      }
    }
  }

  // A subagent whose file is out of reach still belongs to its thread, and its own
  // subagents find their thread through it. The index keeps what it has of it and
  // goes on with the rest. Where the records of a unit become the whole session, as
  // on the server, the session stays as it is.
  if (!allFoldersListed) {
    const unavailableThreads = new Map<string, { parentRawId: string; member: CodexUnavailableMember }>();
    for (const cursors of [embeddedLastCursor, embeddedPreviousCursor]) {
      for (const [path, cursor] of cursors) {
        if (isListed(path) && !longerThanListed.has(normalize(path))) continue;
        const info = extractCachedCodexMemberInfo(path, cursor);
        if (!info?.rawId || !info.parentRawId || info.guardian || info.empty
          || parentByRawId.has(info.rawId) || unavailableThreads.has(info.rawId)) continue;
        const issue = unavailableSource(path);
        if (issue !== null) unavailableThreads.set(info.rawId, { parentRawId: info.parentRawId, member: { path, cursor, issue } });
      }
    }
    for (const [rawId, { parentRawId }] of unavailableThreads) registerThreadEdge(rawId, parentRawId);
    for (const [rawId, { parentRawId, member }] of unavailableThreads) {
      const ancestry = resolveCodexAncestry(rawId, parentRawId, parentByRawId);
      const sessionId = codexDbId(ancestry.rootRawId, rootScope);
      if (ancestry.cyclic || sessionId === null || !liveRootRawIds.has(ancestry.rootRawId)) continue;
      unavailableMembersBySession.set(sessionId, [...(unavailableMembersBySession.get(sessionId) ?? []), member]);
      if (ctx.snapshotRequired) quarantineSession([sessionId], member.issue);
      else ctx.reportIncompleteInventory?.(member.issue);
    }
  }

  const rootlessSurvivingChildren: { missingRootSessionId: string; rootRawId: string; parentId: string }[] = [];
  const assignTransitiveOwner = (unit: IndexUnit): boolean => {
    const m = unit.meta as {
      guardian?: boolean;
      threadRawId?: string | null;
      parentThreadId?: string | null;
      calculatedDepth?: number;
      parentAgentId?: string | null;
      resolvedRootRawId?: string | null;
      suppressedOrphan?: boolean;
    };
    if (m.guardian) return true;
    if (!m.threadRawId) {
      unit.sessionId = '';
      return true;
    }
    if (!m.parentThreadId) {
      unit.sessionId = codexDbId(m.threadRawId, rootScope) ?? '';
      m.calculatedDepth = 0;
      m.parentAgentId = null;
      m.resolvedRootRawId = m.threadRawId;
      return true;
    }
    const ancestry = resolveCodexAncestry(m.threadRawId, m.parentThreadId, parentByRawId);
    if (ancestry.cyclic || !liveRootRawIds.has(ancestry.rootRawId)) {
      if (!ancestry.cyclic) {
        const missingRootSessionId = codexDbId(ancestry.rootRawId, rootScope) ?? '';
        rootlessSurvivingChildren.push({
          missingRootSessionId,
          rootRawId: ancestry.rootRawId,
          parentId: m.parentThreadId,
        });
      }
      unit.sessionId = '';
      m.suppressedOrphan = true;
      return false;
    }
    unit.sessionId = codexDbId(ancestry.rootRawId, rootScope) ?? '';
    m.calculatedDepth = ancestry.calculatedDepth;
    m.parentAgentId = ancestry.calculatedDepth >= 2 ? codexDbId(m.parentThreadId, rootScope) : null;
    m.resolvedRootRawId = ancestry.rootRawId;
    return true;
  };

  for (const unit of rawDiscovered) {
    const keep = assignTransitiveOwner(unit);
    if (!keep) continue;
    const m = unit.meta as {
      guardian?: boolean;
      threadRawId?: string | null;
      parentThreadId?: string | null;
      exactMember?: boolean;
      verifiedDeviceShift?: boolean;
      hadPriorCursor?: boolean;
      scopeMigration?: boolean;
      storeOnlyCandidate?: boolean;
    };
    // Deferred shiftedOwners verification now runs against the resolved transitive root sessionId.
    if (!m.guardian && !m.storeOnlyCandidate && shiftedOwners.size > 0 && !m.scopeMigration && m.threadRawId) {
      const memberId = codexDbId(m.threadRawId, rootScope) ?? '';
      const owner = shiftedOwners.get(memberId);
      const firstChild = m.parentThreadId !== null && !m.hadPriorCursor
        && indexedBySessionId.get(unit.sessionId)?.linkOnlyMemberSessionIds?.has(memberId);
      if (owner && (owner !== unit.sessionId || (!m.exactMember && !m.verifiedDeviceShift && !firstChild))) {
        quarantineSession([owner, unit.sessionId], {
          path: unit.key, error: 'Codex rollout cannot verify its previous contribution',
        });
      }
    }
  }
  for (const unit of resolvedUnchangedUnits.values()) {
    assignTransitiveOwner(unit);
  }

  const directlyQuarantinedSessionIds = new Set(quarantinedSessionIds);
  const safeMetadata = opaqueIdentityIncomplete ? rawDiscovered.filter(unit => {
    const meta = unit.meta as { metadataOnly?: boolean; metadataEligible?: boolean; suppressedOrphan?: boolean };
    return !meta.suppressedOrphan
      && (meta.metadataOnly === true || meta.metadataEligible === true)
      && !directlyQuarantinedSessionIds.has(unit.sessionId);
  }).map(unit => ({ ...unit, preserveSessionHistory: true, meta: { ...(unit.meta as object), metadataOnly: true } })) : [];
  const safeMetadataIds = new Set(safeMetadata.map(unit => unit.sessionId));
  if (opaqueIdentityIncomplete) {
    for (const session of indexedList) {
      if (pathInside(rootDir, session.jsonlPath)) {
        if (!safeMetadataIds.has(session.sessionId)) ctx.retainSession?.(session.sessionId);
        quarantinedSessionIds.add(session.sessionId);
      }
    }
  }
  if (!isCensusPass) {
    const readableRootIds = new Set<string>();
    const readableRawMembersBySession = new Map<string, Set<string>>();
    const unopenedDiscoveredBySession = new Map<string, { path: string; rawId: string; parentId: string | null }[]>();
    const recordReadableMember = (sessionId: string, rawId: string | null | undefined, parentId: string | null | undefined) => {
      if (!sessionId || quarantinedSessionIds.has(sessionId)) return;
      if (!parentId) readableRootIds.add(sessionId);
      if (rawId) {
        const set = readableRawMembersBySession.get(sessionId) ?? new Set<string>();
        set.add(rawId);
        readableRawMembersBySession.set(sessionId, set);
      }
    };
    for (const unit of rawDiscovered) {
      if (!unit.sessionId || quarantinedSessionIds.has(unit.sessionId)) continue;
      const meta = unit.meta as { parentThreadId?: string | null; threadRawId?: string | null; storeOnlyCandidate?: boolean; suppressedOrphan?: boolean; guardian?: boolean };
      if (meta.storeOnlyCandidate || meta.suppressedOrphan || meta.guardian) continue;
      recordReadableMember(unit.sessionId, meta.threadRawId, meta.parentThreadId);
      if (!openedPaths.has(unit.key) && meta.threadRawId) {
        const list = unopenedDiscoveredBySession.get(unit.sessionId) ?? [];
        list.push({ path: unit.key, rawId: meta.threadRawId, parentId: meta.parentThreadId ?? null });
        unopenedDiscoveredBySession.set(unit.sessionId, list);
      }
    }
    const unchangedMembersBySession = new Map<string, { path: string; rawId: string; parentId: string | null }[]>();
    for (const unit of resolvedUnchangedUnits.values()) {
      if (!unit.sessionId || quarantinedSessionIds.has(unit.sessionId)) continue;
      const meta = unit.meta as { parentThreadId?: string | null; threadRawId?: string | null; suppressedOrphan?: boolean };
      if (meta.suppressedOrphan || !meta.threadRawId) continue;
      recordReadableMember(unit.sessionId, meta.threadRawId, meta.parentThreadId);
      const list = unchangedMembersBySession.get(unit.sessionId) ?? [];
      list.push({ path: unit.key, rawId: meta.threadRawId, parentId: meta.parentThreadId ?? null });
      unchangedMembersBySession.set(unit.sessionId, list);
    }
    // Missing parent with surviving child on disk: retain projection & safe cursor
    // for the whole family instead of letting orphan child updates detach it.
    for (const child of rootlessSurvivingChildren) {
      const candidateOwnerIds = [
        ...(child.missingRootSessionId ? [child.missingRootSessionId] : []),
        ...(unmigratedByRawParentId.get(child.rootRawId) ?? []),
      ];
      for (const candidateId of candidateOwnerIds) {
        if (!candidateId || readableRootIds.has(candidateId) || quarantinedSessionIds.has(candidateId)) continue;
        const previous = indexedBySessionId.get(candidateId);
        if (previous !== undefined && existingCodexRepresentation(previous.jsonlPath) === null
          && !historicalAliasesByPath.has(canonical(previous.jsonlPath))) {
          quarantineSession(candidateOwnerIds, {
            path: previous.jsonlPath,
            error: 'Missing contributor during Codex session reconciliation',
          });
        }
      }
    }
    // Missing or unreadable historical child after device shift when full root is scanned: retain family.
    if (fullInventory && (dirContinuity === 'device-shifted' || verifiedShiftPaths.size > 0)) {
      const opaqueResolved: { rawId: string; parentId: string | null }[] = [];
      for (const path of unchangedOpaquePaths) {
        try {
          const info = readCodexRolloutInfo(path);
          openedPaths.add(path);
          if (info.guardian !== null) continue;
          const rawId = info.meta ? codexRawId(info.meta.id) : null;
          if (rawId === null) continue;
          const parentId = info.meta ? codexParentThreadId(info.meta) : null;
          registerThreadEdge(rawId, parentId);
          opaqueResolved.push({ rawId, parentId });
        } catch {
          /* unreadable opaque contributor stays excluded from readable inventory */
        }
      }
      for (const { rawId, parentId } of opaqueResolved) {
        if (!parentId) {
          recordReadableMember(codexDbId(rawId, rootScope) ?? '', rawId, null);
        } else {
          const anc = resolveCodexAncestry(rawId, parentId, parentByRawId);
          if (!anc.cyclic && liveRootRawIds.has(anc.rootRawId)) {
            recordReadableMember(codexDbId(anc.rootRawId, rootScope) ?? '', rawId, parentId);
          }
        }
      }
      for (const session of indexedList) {
        if (!readableRootIds.has(session.sessionId) || quarantinedSessionIds.has(session.sessionId)) continue;
        if ((session.memberSessionIds?.length ?? 0) === 0) continue;
        const presentRaw = readableRawMembersBySession.get(session.sessionId) ?? new Set<string>();
        const unverifiedEntries = [
          ...(unchangedMembersBySession.get(session.sessionId) ?? []),
          ...(unopenedDiscoveredBySession.get(session.sessionId) ?? []),
        ];
        let unreadableMember = false;
        for (const entry of unverifiedEntries) {
          if (openedPaths.has(entry.path)) continue;
          try {
            const info = readCodexRolloutInfo(entry.path);
            openedPaths.add(entry.path);
            const rawId = info.meta ? codexRawId(info.meta.id) : null;
            const parentId = info.meta ? codexParentThreadId(info.meta) : null;
            if (info.guardian !== null || rawId !== entry.rawId || parentId !== entry.parentId) {
              presentRaw.delete(entry.rawId);
              if (entry.parentId === null) unreadableMember = true;
            }
          } catch {
            presentRaw.delete(entry.rawId);
            if (entry.parentId === null) unreadableMember = true;
          }
        }
        const missingChild = (session.memberSessionIds ?? []).some(memberId => {
          if (session.linkOnlyMemberSessionIds?.has(memberId)) return false;
          const rawMemberId = memberId.slice(memberId.lastIndexOf(':') + 1);
          return !presentRaw.has(rawMemberId);
        });
        if (unreadableMember || missingChild) {
          quarantineSession([session.sessionId], {
            path: session.jsonlPath,
            error: 'Missing historical Codex family member during recovery',
          });
        }
      }
    }
  }

  const discovered = rawDiscovered.filter(unit => {
    const m = unit.meta as { suppressedOrphan?: boolean; guardian?: boolean; threadRawId?: string | null };
    if (m.suppressedOrphan) return false;
    // A session that stays as it is also keeps the cursors of its files.
    if (quarantinedSessionIds.size > 0 && otherCopies.has(normalize(unit.key))) {
      return !indexedTreesWith(unit.key).some(({ sessionIds }) => sessionIds.some((id) => quarantinedSessionIds.has(id)));
    }
    if (m.guardian || !m.threadRawId) return true;
    return !quarantinedSessionIds.has(unit.sessionId);
  });

  // Switching archive representation or root identity scope can replace or
  // rename the root while leaving unchanged child cursors behind. A root
  // snapshot retracts its whole session, so publish every contributor in one
  // transaction, even in changed-path mode.
  const indexed = new Map(indexedList.map(session => [session.sessionId, session]));
  const indexedByCanonicalPath = new Map<string, string[]>();
  for (const session of indexedList) {
    const key = canonical(session.jsonlPath);
    const ids = indexedByCanonicalPath.get(key) ?? [];
    ids.push(session.sessionId);
    indexedByCanonicalPath.set(key, ids);
  }
  const transitions = new Map<string, { unitKeys: Set<string>; retractSessionIds: Set<string> }>();
  for (const unit of discovered) {
    const meta = unit.meta as { guardian?: boolean; parentThreadId?: string | null; threadRawId?: string; resolvedRootRawId?: string | null };
    if (meta.guardian || !unit.sessionId) continue;
    const path = canonical(unit.key);
    const aliasIds = (historicalAliasesByPath.get(path) ?? []).map(entry => entry.sessionId);
    const directIds = indexedByCanonicalPath.get(path) ?? [];
    const lookupRootRaw = meta.resolvedRootRawId ?? meta.parentThreadId ?? null;
    const unmigratedParentIds = meta.parentThreadId && lookupRootRaw
      ? (unmigratedByRawParentId.get(lookupRootRaw) ?? []).filter(id => id !== unit.sessionId)
      : [];
    const retractions = [...new Set([
      ...[...aliasIds, ...directIds].filter(id => (
        id !== unit.sessionId && (!meta.parentThreadId || id.endsWith(`:${meta.threadRawId}`))
      )),
      ...unmigratedParentIds,
    ])];
    const previous = indexed.get(unit.sessionId);
    let archiveTransition = false;
    if (retractions.length === 0 && !meta.parentThreadId && previous && canonical(previous.jsonlPath) === path) {
      const cursor = effectiveLastCursor(unit.key);
      const prior = decodeCodexCursor(cursor);
      const stat = codexStatSync(unit.key);
      const hasKnownChildren = (previous.memberSessionIds?.length ?? 0) > 0;
      const verifiedDeviceShift = (unit.meta as { verifiedDeviceShift?: boolean }).verifiedDeviceShift === true;
      const rootReplaced = cursor !== null && !isCodexCompressedPath(unit.key)
        && (prior === null || !trustedCursorIdentity(prior)
          || prior.inode !== stat.inoExact
          || (!verifiedDeviceShift && prior.dev !== stat.devExact)
          || (usableBirthtimeNs(prior.sourceBirthtimeNs)
            && usableBirthtimeNs(stat.birthtimeNsExact)
            && BigInt(stat.birthtimeNsExact) > BigInt(prior.sourceBirthtimeNs))
          || stat.size < (prior.sourceSize ?? prior.size)
          || (ctx.readMode === 'strict' && hasKnownChildren
            && codexCursorSignatureDiffers(cursor, unit.key, rootScope)
            && !codexPrefixMatchesCursor(unit.key, stat.size, prior)));
      archiveTransition = normalize(previous.jsonlPath) !== normalize(unit.key) || rootReplaced
        || (hasKnownChildren && verifiedDeviceShift && !isCodexCompressedPath(unit.key) && prior?.verifiedPrefix !== true)
        || (isCodexCompressedPath(unit.key) && cursor !== null && codexCursorSignatureDiffers(cursor, unit.key, rootScope));
    }
    if (retractions.length === 0 && !archiveTransition && aliasIds.length === 0) continue;

    const transition = transitions.get(unit.sessionId) ?? { unitKeys: new Set<string>(), retractSessionIds: new Set<string>() };
    transition.unitKeys.add(unit.key);
    for (const id of retractions) transition.retractSessionIds.add(id);
    transitions.set(unit.sessionId, transition);
  }
  // Every newly observed compressed root may collide with an unchanged root.
  // Legacy cursors are also examined once when their cached identities show an
  // ambiguous group; individual file checkpoints do not prove equivalence.
  const duplicateCandidates = new Set<string>();
  const observedRoots = new Map<string, number>();
  for (const unit of discovered) {
    const meta = unit.meta as { guardian?: boolean; parentThreadId?: string | null; storeOnlyCandidate?: boolean };
    if (unit.sessionId && !meta.guardian && !meta.storeOnlyCandidate && !meta.parentThreadId && isCodexCompressedPath(unit.key)) {
      observedRoots.set(unit.sessionId, (observedRoots.get(unit.sessionId) ?? 0) + 1);
      if (indexed.has(unit.sessionId)) duplicateCandidates.add(unit.sessionId);
    }
  }
  const unchangedRoots = new Map<string, number>();
  for (const { cursor } of unchangedInventory) {
    const meta = decodeCodexZstMeta(cursor);
    if (meta?.kind !== 'root') continue;
    const id = codexDbId(meta.threadRawId, rootScope);
    if (id === null) continue;
    unchangedRoots.set(id, (unchangedRoots.get(id) ?? 0) + 1);
    observedRoots.set(id, (observedRoots.get(id) ?? 0) + 1);
    if (meta.duplicateProof) duplicateCandidates.add(id);
  }
  for (const [id, count] of unchangedRoots) if (count > 1) duplicateCandidates.add(id);
  for (const [id, count] of observedRoots) if (count > 1) duplicateCandidates.add(id);
  for (const id of quarantinedSessionIds) duplicateCandidates.delete(id);
  // Sessions whose compressed roots were compared before and have not changed since.
  const duplicateProofs = new Map<string, CodexDuplicateProof>();

  const buildNonTransitionUnits = (excludedSessionIds: ReadonlySet<string>): IndexUnit[] => {
    const out: IndexUnit[] = [];
    const guardianRetractionsByRootPath = new Map<string, CodexGuardianRetractionSpec[]>();
    const standaloneGuardianUnits: IndexUnit[] = [];

    const resolveOwnerSessionIdForRootPath = (normRootPath: string): string | undefined => (
      indexedByPath.get(normRootPath)
      ?? resolvedUnchangedUnits.get(normRootPath)?.sessionId
      ?? discoveredByNormPath.get(normRootPath)?.sessionId
    );

    for (const unit of discovered) {
      const m = unit.meta as {
        guardian?: boolean;
        threadRawId?: string | null;
        guardianThreadRawId?: string | null;
        legacyGuardian?: { sessionId: string; mtime: number };
      };
      if (!m.guardian && !m.threadRawId) {
        standaloneGuardianUnits.push(unit);
        continue;
      }
      if (!m.guardian) continue;
      const normKey = normalize(unit.key);
      const ownerRootPath = m.legacyGuardian === undefined ? treeOwnerRootByMemberPath.get(normKey) : undefined;
      if (ownerRootPath !== undefined) {
        const ownerSessionId = resolveOwnerSessionIdForRootPath(ownerRootPath);
        if (ownerSessionId && !quarantinedSessionIds.has(ownerSessionId)) {
          const list = guardianRetractionsByRootPath.get(ownerRootPath) ?? [];
          list.push({ path: unit.key, threadRawId: m.guardianThreadRawId ?? null });
          guardianRetractionsByRootPath.set(ownerRootPath, list);
          continue;
        }
      }
      standaloneGuardianUnits.push(unit);
    }

    const discoveredMembersBySession = new Map<string, IndexUnit[]>();
    for (const unit of discovered) {
      const m = unit.meta as { guardian?: boolean };
      if (m.guardian || !unit.sessionId || excludedSessionIds.has(unit.sessionId) || quarantinedSessionIds.has(unit.sessionId)) continue;
      const list = discoveredMembersBySession.get(unit.sessionId) ?? [];
      list.push(unit);
      discoveredMembersBySession.set(unit.sessionId, list);
    }

    const allMembersBySession = new Map<string, Map<string, IndexUnit>>();
    const sessionsWithUnembeddedDescendants = new Set<string>();
    const addMember = (u: IndexUnit, checkEmbedded: boolean) => {
      if (!u.sessionId || excludedSessionIds.has(u.sessionId) || quarantinedSessionIds.has(u.sessionId)) return;
      const m = u.meta as { guardian?: boolean; suppressedOrphan?: boolean; parentThreadId?: string | null };
      if (m.guardian || m.suppressedOrphan) return;
      if (checkEmbedded && m.parentThreadId && !embeddedLastCursor.has(normalize(u.key))) {
        sessionsWithUnembeddedDescendants.add(u.sessionId);
      }
      let byPath = allMembersBySession.get(u.sessionId);
      if (byPath === undefined) {
        byPath = new Map();
        allMembersBySession.set(u.sessionId, byPath);
      }
      byPath.set(normalize(u.key), u);
    };
    for (const u of resolvedUnchangedUnits.values()) addMember(u, true);
    for (const u of discovered) {
      if (!(u.meta as { storeOnlyCandidate?: boolean }).storeOnlyCandidate) addMember(u, false);
    }

    const activatedSessionIds = new Set<string>([
      ...discoveredMembersBySession.keys(),
      ...sessionsWithUnembeddedDescendants,
    ]);
    for (const rootPath of activatedRootPaths) {
      const sid = resolveOwnerSessionIdForRootPath(rootPath);
      if (sid && !excludedSessionIds.has(sid) && !quarantinedSessionIds.has(sid)) activatedSessionIds.add(sid);
    }
    for (const rootPath of guardianRetractionsByRootPath.keys()) {
      const sid = resolveOwnerSessionIdForRootPath(rootPath);
      if (sid && !excludedSessionIds.has(sid) && !quarantinedSessionIds.has(sid)) activatedSessionIds.add(sid);
    }

    for (const sessionId of activatedSessionIds) {
      const discList = discoveredMembersBySession.get(sessionId) ?? [];
      const byPath = allMembersBySession.get(sessionId);
      // Pure storeOnly shortcut when root has rootTreeV1 and zero descendants or guardians changed.
      if (
        discList.length === 1
        && (discList[0]!.meta as { storeOnlyCandidate?: boolean }).storeOnlyCandidate === true
        && !sessionsWithUnembeddedDescendants.has(sessionId)
        && !guardianRetractionsByRootPath.has(normalize(discList[0]!.key))
        && !activatedRootPaths.has(normalize(discList[0]!.key))
      ) {
        out.push({
          key: discList[0]!.key,
          sessionId,
          meta: { rootScope, storeSuffix, storeOnly: true },
        });
        continue;
      }

      const memberList = [...(byPath?.values() ?? [])];
      const roots = memberList
        .filter((u) => !(u.meta as { parentThreadId?: string | null }).parentThreadId)
        .sort((a, b) => a.key.localeCompare(b.key));
      const oldPath = indexed.get(sessionId)?.jsonlPath;
      const primaryRoot = roots.find((u) => u.key === oldPath)
        ?? roots.find((u) => oldPath !== undefined && u.key === `${oldPath}.zst`)
        ?? roots[0];
      if (!primaryRoot) continue;
      const gRetractions = guardianRetractionsByRootPath.get(normalize(primaryRoot.key));
      const duplicateProof = duplicateProofs.get(sessionId);
      if (duplicateProof !== undefined) {
        // The tree does not read the other copies, so nothing else renews what their
        // cursors say about the source folder.
        for (const { key } of discList) {
          const copyCursor = effectiveLastCursor(key);
          if (key === primaryRoot.key || !duplicateProof.paths.includes(key) || copyCursor === null
            || storeSuffix === undefined || copyCursor.endsWith(storeSuffix)) continue;
          out.push(otherCopyUnit(key, copyCursor));
        }
      }

      const nonStoreDisc = discList.filter((u) => !(u.meta as { storeOnlyCandidate?: boolean }).storeOnlyCandidate);
      const rootDiscMeta = (nonStoreDisc.length === 1 && nonStoreDisc[0]!.key === primaryRoot.key
        ? nonStoreDisc[0]!.meta
        : undefined) as {
          metadataOnly?: boolean;
          metadataEligible?: boolean;
          sessionIndexChanged?: boolean;
          fileChanged?: boolean;
          scopeMigration?: boolean;
          needsTreeUpgrade?: boolean;
        } | undefined;
      const metadataOnlyTree = Boolean(
        rootDiscMeta
        && (rootDiscMeta.metadataOnly === true || rootDiscMeta.metadataEligible === true)
        && !rootDiscMeta.fileChanged
        && !rootDiscMeta.scopeMigration
        && !rootDiscMeta.needsTreeUpgrade
        && !sessionsWithUnembeddedDescendants.has(sessionId)
        && (!gRetractions || gRetractions.length === 0)
        && !activatedRootPaths.has(normalize(primaryRoot.key)),
      );

      out.push(
        assembleCodexTreeUnit(primaryRoot, memberList, {
          guardianRetractions: gRetractions,
          duplicateProof,
          metadataOnly: metadataOnlyTree,
          verifiedContinuityByKey,
        }),
      );
    }

    out.push(...standaloneGuardianUnits);
    return out;
  };

  // Replacing a session needs its whole family. While a subagent is out of reach, a new
  // file under the same path is read next to the rows that stay instead. A compressed one
  // has to be compared first, so it waits.
  for (const [sessionId, { retractSessionIds }] of transitions) {
    if (unavailableMembersBySession.has(sessionId) && ctx.keepsStoredRows?.(sessionId) === true
      && retractSessionIds.size === 0 && !duplicateCandidates.has(sessionId)) transitions.delete(sessionId);
  }
  const targetSessionIds = new Set([...transitions.keys(), ...duplicateCandidates]);
  if (targetSessionIds.size === 0) {
    return [...buildNonTransitionUnits(safeMetadataIds), ...safeMetadata];
  }
  const provenanceIds = new Set<string>(targetSessionIds);
  for (const { unitKeys, retractSessionIds } of transitions.values()) {
    for (const id of retractSessionIds) provenanceIds.add(id);
    for (const key of unitKeys) {
      for (const alias of historicalAliasesByPath.get(canonical(key)) ?? []) provenanceIds.add(alias.sessionId);
    }
  }
  const allTargetsGuaranteedChildless = duplicateCandidates.size === 0 && ctx.indexedSessions !== undefined
    // Remote sync does not know the members, and that does not mean that there are none.
    && [...provenanceIds].every(id => indexed.get(id)?.memberSessionIds?.length === 0);
  let censusComplete = !pass1ReadIncomplete;
  const transitionGuardiansByRawId = new Map<string, CodexGuardianRetractionSpec>();
  const complete = collectTargetFamilyUnits(targetSessionIds, {
    pass1Evaluated,
    allTargetsGuaranteedChildless,
    outGuardiansByRawId: transitionGuardiansByRawId,
    reportIssue: issue => {
      censusComplete = false;
      ctx.reportIncompleteInventory?.(issue);
    },
  });
  const families = new Map<string, IndexUnit[]>();
  for (const unit of complete) {
    if (!targetSessionIds.has(unit.sessionId)) continue;
    const family = families.get(unit.sessionId) ?? [];
    family.push(unit);
    families.set(unit.sessionId, family);
  }
  for (const sessionId of duplicateCandidates) {
    const roots = (families.get(sessionId) ?? []).filter(unit => {
      const meta = unit.meta as { parentThreadId?: string | null };
      return !meta.parentThreadId && isCodexCompressedPath(unit.key);
    });
    if (roots.length === 0) continue;
    const paths = roots.map(unit => unit.key).sort();
    try {
      const proofs = roots.map(unit => {
        const cursor = effectiveLastCursor(unit.key);
        if (cursor === null || codexCursorSignatureDiffers(cursor, unit.key, rootScope)) return null;
        const meta = decodeCodexZstMeta(cursor);
        return meta?.kind === 'root' ? meta.duplicateProof ?? null : null;
      });
      const proof = proofs[0];
      if (proof && JSON.stringify(proof.paths) === JSON.stringify(paths)) {
        if (proof.signatures.every((signature, index) => signature === codexDuplicateStatSignature(codexStatSync(paths[index]!)))
          && proofs.every(item => item !== null && JSON.stringify(item) === JSON.stringify(proof))) {
          duplicateProofs.set(sessionId, proof);
          continue;
        }
      }
      if (roots.length === 1 && !proof) continue;
    } catch (error) {
      ctx.retainSession?.(sessionId);
      const pending = transitions.get(sessionId);
      for (const id of pending?.retractSessionIds ?? []) ctx.retainSession?.(id);
      ctx.reportIncompleteInventory?.(sourceInventoryIssue(paths.join(', '), error));
      transitions.set(sessionId, pending ?? { unitKeys: new Set(paths), retractSessionIds: new Set() });
      families.delete(sessionId);
      continue;
    }
    const transition = transitions.get(sessionId) ?? { unitKeys: new Set<string>(), retractSessionIds: new Set<string>() };
    for (const unit of roots) transition.unitKeys.add(unit.key);
    transitions.set(sessionId, transition);
  }
  const remaining = buildNonTransitionUnits(new Set([...transitions.keys(), ...safeMetadataIds]));
  for (const [sessionId, { unitKeys, retractSessionIds }] of transitions) {
    const family = families.get(sessionId) ?? [];
    const roots = family.filter(unit => !(unit.meta as { parentThreadId?: string | null }).parentThreadId)
      .sort((a, b) => a.key.localeCompare(b.key));
    const oldPath = indexed.get(sessionId)?.jsonlPath;
    const root = roots.find(unit => unit.key === oldPath)
      ?? roots.find(unit => oldPath !== undefined && unit.key === `${oldPath}.zst`)
      ?? roots[0];
    const memberKeys = new Set(family.map(unit => unit.key));
    if (!censusComplete || root === undefined || [...unitKeys].some(key => !memberKeys.has(key))) {
      ctx.retainSession?.(sessionId);
      for (const id of retractSessionIds) ctx.retainSession?.(id);
      if (censusComplete) {
        ctx.reportIncompleteInventory?.({ path: root?.key ?? rootDir, error: 'Missing contributor during Codex session reconciliation' });
      }
      continue;
    }
    let duplicateEvidence: { paths: string[]; digest: string; stats: CodexStats[] } | undefined;
    if (roots.length > 1) {
      const paths = roots.map(unit => unit.key).sort();
      try {
        if (!paths.every(isCodexCompressedPath)) throw new Error('Multiple root representations cannot be verified as compressed duplicates');
        const stats: CodexStats[] = [];
        const digests = paths.map(path => {
          const before = codexStatSync(path);
          const hash = createHash('sha256');
          readZstdLines(path, () => {}, {
            verifyFd: identity => {
              if (!sameDescriptor(identity, before)) throw new Error('Archive identity changed during verification');
            },
            onDecodedChunk: chunk => { hash.update(chunk); },
          });
          if (!sameStat(before, codexStatSync(path))) throw new Error('Archive changed during verification');
          stats.push(before);
          return hash.digest('hex');
        });
        if (!digests.every(digest => digest === digests[0])) throw new Error('Decompressed contents differ');
        duplicateEvidence = { paths, digest: digests[0]!, stats };
      } catch (error) {
        ctx.retainSession?.(sessionId);
        for (const id of retractSessionIds) ctx.retainSession?.(id);
        ctx.reportIncompleteInventory?.({ path: paths.join(', '), error: `Conflicting or unverifiable Codex roots ${sessionId}: ${String(error)}` });
        continue;
      }
    }
    const memberPaths = new Map(family.flatMap(unit => {
      const meta = unit.meta as { parentThreadId?: string | null; threadRawId?: string };
      return meta.parentThreadId && meta.threadRawId ? [[meta.threadRawId, unit.key]] : [];
    }));
    const aliasEvidence = new Map<string, { sessionId: string; cursor: string; path: string; verifiedDeviceShift: boolean }[]>();
    let knownFamily = true;
    const aliasParents = historicalAliasesByPath.get(canonical(root.key)) ?? [];
    for (const oldId of new Set([...retractSessionIds, ...aliasParents.map(alias => alias.sessionId)])) {
      const oldSession = indexed.get(oldId);
      if (oldSession === undefined) continue;
      const oldRoot = deriveCodexRootFromSessionPath(oldSession.jsonlPath);
      if (oldRoot === null || oldRoot === rootDir) continue;
      const oldSessionRootCursor = ctx.previousCursor?.(oldSession.jsonlPath) ?? ctx.lastCursor(oldSession.jsonlPath);
      const oldSessionTree = extractCodexTreeState(oldSessionRootCursor);
      for (const memberId of oldSession.memberSessionIds ?? []) {
        if (oldSession.linkOnlyMemberSessionIds?.has(memberId)) continue;
        const wireId = memberId.slice(memberId.lastIndexOf(':') + 1);
        if (transitionGuardiansByRawId.has(wireId)) continue;
        const memberPath = memberPaths.get(wireId);
        const oldPath = memberPath === undefined ? null : join(oldRoot, relative(rootDir, memberPath));
        const embeddedOld = oldPath !== null && oldSessionTree !== null
          ? (oldSessionTree.treeMembers[normalize(oldPath)] ?? oldSessionTree.treeMembers[oldPath] ?? null)
          : null;
        const cursor = oldPath === null
          ? null
          : embeddedOld !== null
            ? withInheritedStoreSuffix(embeddedOld, oldSessionRootCursor)
            : (ctx.previousCursor?.(oldPath) ?? ctx.lastCursor(oldPath));
        const memberStoreParsed = parseCodexStore(cursor);
        const memberStore = memberStoreParsed.status === 'valid' ? memberStoreParsed.store : null;
        const memberContinuity = memberPath === undefined || cursor === null || memberStoreParsed.status === 'invalid'
          ? { status: 'mismatch' as const, reason: 'unverified' as const }
          : verifyCodexMemberContinuity(memberPath, cursor, oldId, rootScope, {
            rootDir,
            allowDeviceShift: memberStore !== null
              ? storeMatchesRoot(memberStore) && codexDirectoryContinuity(memberStore, liveRootStat) === 'device-shifted'
              : allowLegacyDeviceShift,
          });
        if (memberPath === undefined || memberContinuity.status === 'mismatch') {
          knownFamily = false;
          break;
        }
        const key = canonical(memberPath);
        aliasEvidence.set(key, [...aliasEvidence.get(key) ?? [], {
          sessionId: oldId, cursor: cursor!, path: memberPath,
          verifiedDeviceShift: memberContinuity.status === 'device-shifted',
        }]);
      }
    }
    if (!knownFamily) {
      ctx.retainSession?.(sessionId);
      for (const id of retractSessionIds) ctx.retainSession?.(id);
      ctx.reportIncompleteInventory?.({ path: root.key, error: 'Codex alias family no longer matches its historical sources' });
      continue;
    }
    const transitionGuardianSpecs: CodexGuardianRetractionSpec[] = [];
    {
      const previous = indexed.get(sessionId);
      const availableIds = new Set(family.flatMap(unit => {
        const meta = unit.meta as { threadRawId?: string };
        return meta.threadRawId ? [meta.threadRawId] : [];
      }));
      const missingMembers = (previous?.memberSessionIds ?? []).filter(memberId => {
        if (previous?.linkOnlyMemberSessionIds?.has(memberId)) return false;
        const raw = memberId.slice(memberId.lastIndexOf(':') + 1);
        const gSpec = transitionGuardiansByRawId.get(raw);
        if (gSpec !== undefined) {
          transitionGuardianSpecs.push(gSpec);
          return false;
        }
        return !availableIds.has(raw);
      });
      // Remote sync does not know the members of a session, only the files in its cursors.
      if (missingMembers.length > 0 || unavailableMembersBySession.has(sessionId)) {
        ctx.retainSession?.(sessionId);
        for (const id of retractSessionIds) ctx.retainSession?.(id);
        ctx.reportIncompleteInventory?.({ path: root.key, error: 'Missing historical Codex family member during root replacement' });
        continue;
      }
    }
    const groupName = retractSessionIds.size > 0 ? `scope-migration:${sessionId}` : `archive-transition:${sessionId}`;
    const secondaryDuplicateRoots = roots.filter((candidate) => candidate.key !== root.key);
    const primaryTreeUnit = assembleCodexTreeUnit(root, family, {
      ...(transitionGuardianSpecs.length > 0 ? { guardianRetractions: transitionGuardianSpecs } : {}),
      forceSnapshot: true,
      replaceSnapshot: true,
      duplicateEvidence,
      atomicGroup: groupName,
      ...(retractSessionIds.size > 0 ? {
        retractSessionIds: [...retractSessionIds],
        ...(secondaryDuplicateRoots.length === 0 ? {
          redirectRetractedSessionMemories: {
            newMessagePrefix: codexMessagePrefix(sessionId),
            oldMessagePrefixes: new Map([...retractSessionIds].map(oldId => [oldId, codexMessagePrefix(oldId)])),
          },
        } : {}),
      } : {}),
      aliasEvidence,
      verifiedContinuityByKey,
    });
    remaining.push(primaryTreeUnit);
    for (const [dupIndex, dupUnit] of secondaryDuplicateRoots.entries()) {
      const isFinalDup = dupIndex === secondaryDuplicateRoots.length - 1;
      const dupContinuity = verifiedContinuityByKey.get(dupUnit.key);
      remaining.push({
        ...dupUnit,
        atomicGroup: groupName,
        ...(isFinalDup && retractSessionIds.size > 0 ? {
          retractSessionIds: [...retractSessionIds],
          redirectRetractedSessionMemories: {
            newMessagePrefix: codexMessagePrefix(sessionId),
            oldMessagePrefixes: new Map([...retractSessionIds].map(oldId => [oldId, codexMessagePrefix(oldId)])),
          },
        } : {}),
        meta: {
          ...(dupUnit.meta as object),
          forceSnapshot: true,
          replaceSnapshot: false,
          duplicateEvidence,
          duplicateRoot: true,
          ...(dupContinuity === undefined ? {} : { verifiedDeviceShift: true, verifiedContinuity: dupContinuity }),
          historicalAliases: [
            ...historicalAliasesByPath.get(canonical(dupUnit.key)) ?? [],
            ...aliasEvidence.get(canonical(dupUnit.key)) ?? [],
          ],
        },
      });
    }
  }
  return [...remaining, ...safeMetadata];
}

export function discover(ctx: DiscoverContext): IndexUnit[] {
  return discoverAtRoot(defaultCodexHome(), null, ctx);
}

const CODEX_CURSOR_STATE_VERSION = 4;
const CODEX_FINGERPRINT_CHUNK_BYTES = 8 * 1024 * 1024;
const CODEX_DEDUP_BLOOM_BYTES = 32 * 1024;
const CODEX_DEDUP_BLOOM_PROBES = 6;
// A verified cursor may retain only a bounded prefix fingerprint. Larger
// sources deliberately lose the verified fast path and use snapshot replay on
// the next verification request; cooperative append still remains available.
const CODEX_MAX_CURSOR_CHUNK_HASHES = 128;

interface CodexFingerprintLimits {
  readonly chunkBytes: number;
  readonly maxChunks: number;
}

const DEFAULT_CODEX_FINGERPRINT_LIMITS: CodexFingerprintLimits = {
  chunkBytes: CODEX_FINGERPRINT_CHUNK_BYTES,
  maxChunks: CODEX_MAX_CURSOR_CHUNK_HASHES,
};

let activeFingerprintLimits: CodexFingerprintLimits = DEFAULT_CODEX_FINGERPRINT_LIMITS;

function withCodexFingerprintLimits<T>(limits: CodexFingerprintLimits, fn: () => T): T {
  const previous = activeFingerprintLimits;
  activeFingerprintLimits = limits;
  try {
    return fn();
  } finally {
    activeFingerprintLimits = previous;
  }
}

function resolvedPartialVerifiedSourceSize(
  prior: DecodedCodexCursor,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): number {
  if (prior.verifiedPrefix) return prior.sourceSize ?? prior.size;
  if ((prior.verifiedSourceSize ?? 0) > 0) return prior.verifiedSourceSize!;
  const maxBytes = limits.maxChunks * limits.chunkBytes;
  const recordedSourceSize = prior.sourceSize ?? prior.size;
  if (recordedSourceSize > maxBytes && prior.chunkHashes.length === limits.maxChunks) {
    return maxBytes;
  }
  return 0;
}

function resolvedPartialVerifiedCompleteLineOffset(
  prior: DecodedCodexCursor,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): number {
  if (prior.verifiedPrefix) return prior.completeLineOffset ?? prior.size;
  if ((prior.verifiedCompleteLineOffset ?? 0) > 0) return prior.verifiedCompleteLineOffset!;
  const verifiedSize = resolvedPartialVerifiedSourceSize(prior, limits);
  if (verifiedSize > 0) {
    return Math.min(prior.completeLineOffset ?? prior.size, verifiedSize);
  }
  return 0;
}
const CODEX_MAX_OPEN_CALLS = 4096;
// This limits estimated retained staging data, in addition to the parser's
// existing record buffer and the transient allocation for a single JSON line.
const CODEX_SNAPSHOT_STAGING_BYTES = 24 * 1024 * 1024;
const CODEX_MAX_TOKEN_TIMELINE_ENTRIES = 32_768;
const CODEX_TOOL_RESULT_TYPES = ['function_call_output', 'custom_tool_call_output', 'tool_search_output'];
const CODEX_TOOL_CALL_TYPES = ['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call'];
const CODEX_PROJECTED_EVENT_TYPES = [
  'user_message', 'agent_message', 'agent_reasoning', 'collab_agent_spawn_end',
  'task_complete', 'turn_aborted', 'token_count', 'thread_name_updated',
];

interface CodexPendingSilentReasoning {
  line: number;
  timestamp: string | null;
}

interface CodexOpenSpawnCall {
  agentType: string | null;
  description: string | null;
}

type CodexStepUsage = ReturnType<typeof codexUsage>;

interface CodexCursorState {
  v: number;
  threadRawId: string;
  rootScope?: string | null;
  meta: Record<string, any>;
  // Present only on the cooperative-capable v4 subformat. Old #148 v4
  // cursors are deliberately rejected for offset resumption.
  completeLineOffset?: number;
  sourceSize?: number;
  dev?: string;
  sourceInode?: string;
  sourceBirthtimeNs?: string;
  /** Older source prefix still proven after a cooperative append. */
  verifiedSourceSize?: number;
  verifiedCompleteLineOffset?: number;
  sourceIdentityEncoding?: 'uint64-decimal-v1';
  verifiedPrefix?: boolean;
  stateComplete?: boolean;
  /** The thread has a `user_message` event: what the person typed is recorded as such an event. */
  userMessageEvents?: boolean;
  indexedTitle?: string;
  indexedUpdatedAt?: string | null;
  chunkHashes: string[];
  eventMessageBloom: string;
  responseMessageBloom: string;
  openCallMessageUuids: Record<string, string>;
  openSpawnCalls?: Record<string, CodexOpenSpawnCall>;
  terminated: boolean;
  currentCwd: string | null;
  currentModel: string | null;
  lastMessageUuid: string | null;
  lastTextAssistant: MessageRecord | null;
  tokenStepV1?: true;
  forkedSubagentV1?: true;
  subagentTaskV1?: true;
  subagentInitialPromptSeen?: boolean;
  subagentTurnSettled?: boolean;
  stepTextAnchor?: MessageRecord | null;
  stepFallbackAnchor?: MessageRecord | null;
  activeTokenAnchor?: MessageRecord | null;
  pendingSilentReasoning?: CodexPendingSilentReasoning | null;
  lastTotalSignature?: string | null;
  sawTurnAborted?: boolean;
  startedAt: string | null;
  endedAt: string | null;
  gitBranch: string | null;
  version: string | null;
  threadTitle: string | null;
  messageCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  rootTreeV1?: true;
  treeMembers?: Record<string, string>;
  treeSpawnDir?: Record<string, string | null>;
  pendingSpawnPaths?: Record<string, CodexPendingSpawnPath>;
}

interface DecodedCodexCursor extends CodexCursorState {
  mtimeMs: number;
  lineCount: number;
  size: number;
  ctimeMs: number;
  inode: string;
}

/**
 * Test/benchmark-only observation of source work for one parse invocation.
 * Codex-local by design: ADR-0013 records the trigger (a second provider
 * needing parse observability) for lifting this into a shared contract.
 */
export interface CodexParseMetrics {
  sourceBytesRead: number;
  suffixBytesRead: number;
  jsonLinesParsed: number;
  emittedRecords: number;
  plan: 'snapshot' | 'verified-append' | 'cooperative-append' | 'noop' | null;
}

export function createCodexParseMetrics(): CodexParseMetrics {
  return { sourceBytesRead: 0, suffixBytesRead: 0, jsonLinesParsed: 0, emittedRecords: 0, plan: null };
}

/** Deterministic test seam for source mutation checks; never used by production callers. */
export interface CodexParseTestHooks {
  beforeScan?(): void;
  afterScan?(): void;
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedString(value: unknown, max = 1024): string | null {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function checkpointMeta(meta: Record<string, any>): Record<string, any> {
  const source = isRecord(meta.source) ? meta.source : null;
  const subagent = source && isRecord(source.subagent) ? source.subagent : null;
  const threadSpawn = subagent && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : null;
  const spawnDepth = codexSpawnDepth(meta);
  return {
    id: boundedString(meta.id),
    cwd: boundedString(meta.cwd),
    timestamp: boundedString(meta.timestamp),
    cli_version: boundedString(meta.cli_version),
    thread_source: boundedString(meta.thread_source),
    forked_from_id: boundedString(meta.forked_from_id),
    ...(Number.isSafeInteger(meta.subagent_history_start_ordinal) && meta.subagent_history_start_ordinal >= 0
      ? { subagent_history_start_ordinal: meta.subagent_history_start_ordinal }
      : {}),
    ...(meta.forked_from_id ? {
      session_id: boundedString(meta.session_id),
      attached_thread: meta.attached_thread === true,
    } : {}),

    agent_nickname: boundedString(meta.agent_nickname),
    agent_role: boundedString(meta.agent_role),
    ...(typeof meta.agent_path === 'string' ? { agent_path: boundedString(meta.agent_path) } : {}),
    git: isRecord(meta.git) ? { branch: boundedString(meta.git.branch) } : null,
    source: subagent ? {
      subagent: {
        other: boundedString(subagent.other),
        parent_thread_id: boundedString(subagent.parent_thread_id),
        thread_spawn: threadSpawn ? {
          parent_thread_id: boundedString(threadSpawn.parent_thread_id),
          agent_nickname: boundedString(threadSpawn.agent_nickname),
          agent_role: boundedString(threadSpawn.agent_role),
          agent_path: boundedString(threadSpawn.agent_path),
          ...(spawnDepth !== null ? { depth: spawnDepth } : {}),
        } : null,
      },
    } : meta.forked_from_id && (meta.source === 'cli' || meta.source === 'vscode') ? meta.source : null,
  };
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function usableSourceIdentity(stat: CodexStats): boolean {
  return /^\d+$/.test(stat.devExact) && BigInt(stat.devExact) > 0n
    && /^\d+$/.test(stat.inoExact) && BigInt(stat.inoExact) > 0n;
}

const CODEX_BLOOM_ZLIB_PREFIX = 'z:';
const EMPTY_BLOOM = Buffer.alloc(CODEX_DEDUP_BLOOM_BYTES);
const CODEX_DEDUP_BLOOM_RAW_B64_LEN = EMPTY_BLOOM.toString('base64url').length;
const EMPTY_BLOOM_ENCODED = `${CODEX_BLOOM_ZLIB_PREFIX}${deflateSync(EMPTY_BLOOM).toString('base64url')}`;

function encodeBloom(filter: Buffer): string {
  if (filter.equals(EMPTY_BLOOM)) return EMPTY_BLOOM_ENCODED;
  const compressed = deflateSync(filter);
  const compressedValue = `${CODEX_BLOOM_ZLIB_PREFIX}${compressed.toString('base64url')}`;
  return compressedValue.length < CODEX_DEDUP_BLOOM_RAW_B64_LEN
    ? compressedValue
    : filter.toString('base64url');
}

function decodeBloom(value: unknown): Buffer | null {
  if (value === EMPTY_BLOOM_ENCODED) return emptyBloom();
  if (typeof value === 'string' && value.startsWith(CODEX_BLOOM_ZLIB_PREFIX)) {
    // Reject compressed payloads that are not strictly smaller than raw
    // base64url before decoding/inflating (blocks empty-stored-block bombs).
    if (value.length >= CODEX_DEDUP_BLOOM_RAW_B64_LEN) return null;
    const compressed = decodeStrictBase64Url(value.slice(CODEX_BLOOM_ZLIB_PREFIX.length));
    if (compressed === null) return null;
    try {
      const inflated: unknown = inflateSync(compressed, {
        maxOutputLength: CODEX_DEDUP_BLOOM_BYTES,
        info: true,
      });
      if (
        !isRecord(inflated)
        || !Buffer.isBuffer(inflated.buffer)
        || !isRecord(inflated.engine)
        || typeof inflated.engine.bytesWritten !== 'number'
      ) {
        return null;
      }
      if (inflated.engine.bytesWritten !== compressed.length) return null;
      return inflated.buffer.length === CODEX_DEDUP_BLOOM_BYTES ? inflated.buffer : null;
    } catch {
      return null;
    }
  }
  const filter = decodeStrictBase64Url(value);
  return filter !== null && filter.length === CODEX_DEDUP_BLOOM_BYTES ? filter : null;
}

function emptyBloom(): Buffer {
  return Buffer.alloc(CODEX_DEDUP_BLOOM_BYTES);
}

function bloomAdd(filter: Buffer, key: string): void {
  const digest = Buffer.from(key, 'base64url');
  const first = digest.readUInt32LE(0);
  const step = (digest.readUInt32LE(4) | 1) >>> 0;
  const bits = filter.length * 8;
  for (let probe = 0; probe < CODEX_DEDUP_BLOOM_PROBES; probe++) {
    const bit = ((first + Math.imul(probe, step)) >>> 0) % bits;
    filter[bit >>> 3]! |= 1 << (bit & 7);
  }
}

function bloomMightContain(filter: Buffer, key: string): boolean {
  const digest = Buffer.from(key, 'base64url');
  const first = digest.readUInt32LE(0);
  const step = (digest.readUInt32LE(4) | 1) >>> 0;
  const bits = filter.length * 8;
  for (let probe = 0; probe < CODEX_DEDUP_BLOOM_PROBES; probe++) {
    const bit = ((first + Math.imul(probe, step)) >>> 0) % bits;
    if ((filter[bit >>> 3]! & (1 << (bit & 7))) === 0) return false;
  }
  return true;
}

function isCheckpointMessage(value: unknown): value is MessageRecord {
  if (!isRecord(value)) return false;
  return value.kind === 'message'
    && typeof value.uuid === 'string'
    && typeof value.session_id === 'string'
    && typeof value.type === 'string'
    && nullableString(value.parent_uuid)
    && nullableString(value.timestamp)
    && nullableString(value.role)
    && nullableString(value.text)
    && nullableString(value.content_type)
    && (value.is_meta === 0 || value.is_meta === 1)
    && ['visible', 'inactive', 'hidden'].includes(value.visibility)
    && nullableString(value.model)
    && (value.is_sidechain === 0 || value.is_sidechain === 1)
    && nullableString(value.agent_id)
    && (value.input_tokens === null || typeof value.input_tokens === 'number')
    && (value.cached_tokens === undefined || value.cached_tokens === null || typeof value.cached_tokens === 'number')
    && (value.output_tokens === null || typeof value.output_tokens === 'number')
    && (value.reasoning_tokens === undefined || value.reasoning_tokens === null || typeof value.reasoning_tokens === 'number')
    && nullableString(value.cwd)
    && nullableString(value.skill)
    && typeof value.source === 'string';
}

function isOpenSpawnCall(value: unknown): value is CodexOpenSpawnCall {
  return isRecord(value)
    && nullableString(value.agentType)
    && nullableString(value.description);
}

function isPendingSpawnPath(value: unknown): value is CodexPendingSpawnPath {
  return isRecord(value)
    && typeof value.toolId === 'string'
    && value.toolId.length > 0
    && nullableString(value.agentType)
    && nullableString(value.description);
}

function isValidTreeMembers(value: unknown): value is Record<string, string> {
  return isRecord(value)
    && Object.keys(value).length <= CODEX_MAX_TREE_MEMBERS
    && Object.values(value).every(item => typeof item === 'string' && item.length > 0);
}

function isValidTreeSpawnDir(value: unknown): value is Record<string, string | null> {
  return isRecord(value)
    && Object.keys(value).length <= CODEX_MAX_TREE_MEMBERS
    && Object.values(value).every(nullableString);
}

function isValidPendingSpawnPaths(value: unknown): value is Record<string, CodexPendingSpawnPath> {
  return isRecord(value)
    && Object.keys(value).length <= CODEX_MAX_OPEN_CALLS
    && Object.values(value).every(isPendingSpawnPath);
}

function stripCodexStoreSuffix(cursor: string): string {
  return cursor.split(CODEX_STORE_CURSOR_TAG)[0]!;
}

function withInheritedStoreSuffix(memberCursor: string, outerCursor: Cursor): string {
  if (memberCursor.includes(CODEX_STORE_CURSOR_TAG)) return memberCursor;
  if (outerCursor !== null && outerCursor.includes(CODEX_STORE_CURSOR_TAG)) {
    return `${memberCursor}${outerCursor.slice(outerCursor.indexOf(CODEX_STORE_CURSOR_TAG))}`;
  }
  return memberCursor;
}

function extractCodexTreeState(cursor: Cursor): CodexTreeCursorState | null {
  if (cursor === null) return null;
  const decoded = decodeCodexCursor(cursor);
  if (decoded !== null) {
    if (decoded.rootTreeV1 !== true) return null;
    return {
      rootTreeV1: true,
      treeMembers: decoded.treeMembers ?? {},
      treeSpawnDir: decoded.treeSpawnDir ?? {},
      pendingSpawnPaths: decoded.pendingSpawnPaths ?? {},
    };
  }
  const zstMeta = decodeCodexZstMeta(cursor);
  if (zstMeta?.kind === 'root' && zstMeta.rootTreeV1 === true) {
    return {
      rootTreeV1: true,
      treeMembers: zstMeta.treeMembers ?? {},
      treeSpawnDir: zstMeta.treeSpawnDir ?? {},
      pendingSpawnPaths: zstMeta.pendingSpawnPaths ?? {},
    };
  }
  return null;
}

/** Records in a compressed root's cursor that its other copies have the same content. */
function withCodexDuplicateProof(cursor: string, path: string, duplicateProof: CodexDuplicateProof): string {
  const meta = decodeCodexZstMeta(cursor);
  if (meta?.kind !== 'root') throw new RetryableSourceReadError(path, 'Duplicate root lacks a valid archive cursor');
  const withoutStore = stripCodexStoreSuffix(cursor);
  const base = withoutStore.split(CODEX_ZST_META_CURSOR_TAG)[0]!;
  const encoded = Buffer.from(JSON.stringify({ ...meta, duplicateProof })).toString('base64url');
  return `${base}${CODEX_ZST_META_CURSOR_TAG}${encoded}${cursor.slice(withoutStore.length)}`;
}

function attachCodexTreeStateToRootCursor(
  rootCursor: string,
  treeState: CodexTreeCursorState,
): string {
  const storeIdx = rootCursor.indexOf(CODEX_STORE_CURSOR_TAG);
  const storeTail = storeIdx >= 0 ? rootCursor.slice(storeIdx) : '';
  const withoutStore = storeIdx >= 0 ? rootCursor.slice(0, storeIdx) : rootCursor;
  const treePayload = {
    rootTreeV1: true as const,
    ...(Object.keys(treeState.treeMembers).length > 0 ? { treeMembers: treeState.treeMembers } : {}),
    ...(Object.keys(treeState.treeSpawnDir).length > 0 ? { treeSpawnDir: treeState.treeSpawnDir } : {}),
    ...(Object.keys(treeState.pendingSpawnPaths).length > 0 ? { pendingSpawnPaths: treeState.pendingSpawnPaths } : {}),
  };

  const decoded = decodeCodexCursor(withoutStore);
  if (decoded !== null) {
    const parts = withoutStore.split(':');
    const {
      mtimeMs: _m,
      lineCount: _l,
      size: _s,
      ctimeMs: _c,
      inode: _i,
      rootTreeV1: _rt,
      treeMembers: _tm,
      treeSpawnDir: _ts,
      pendingSpawnPaths: _ps,
      ...restState
    } = decoded;
    const nextState = { ...restState, ...treePayload };
    const encoded = Buffer.from(JSON.stringify(nextState)).toString('base64url');
    return `${parts.slice(0, 5).join(':')}:${encoded}${storeTail}`;
  }

  const zstMeta = decodeCodexZstMeta(withoutStore);
  if (zstMeta?.kind === 'root') {
    const base = withoutStore.split(CODEX_ZST_META_CURSOR_TAG)[0]!;
    const {
      rootTreeV1: _rt,
      treeMembers: _tm,
      treeSpawnDir: _ts,
      pendingSpawnPaths: _ps,
      ...restMeta
    } = zstMeta;
    const nextMeta: CodexZstCursorMeta = { ...restMeta, ...treePayload };
    return `${base}${CODEX_ZST_META_CURSOR_TAG}${Buffer.from(JSON.stringify(nextMeta)).toString('base64url')}${storeTail}`;
  }

  return rootCursor;
}

interface CachedCodexMemberInfo {
  readonly rawId: string | null;
  readonly parentRawId: string | null;
  readonly agentPath: string | null;
  readonly agentRole: string | null;
  readonly agentNickname: string | null;
  readonly depth: number | null;
  readonly guardian: boolean;
  readonly empty: boolean;
}

function extractCachedCodexMemberInfo(filePath: string, cursor: Cursor): CachedCodexMemberInfo | null {
  if (cursor === null) return null;
  const checkpoint = decodeCodexCursor(cursor);
  if (checkpoint !== null) {
    return {
      rawId: checkpoint.threadRawId,
      parentRawId: codexParentThreadId(checkpoint.meta),
      agentPath: codexAgentPath(checkpoint.meta),
      agentRole: codexAgentRole(checkpoint.meta),
      agentNickname: codexAgentNickname(checkpoint.meta),
      depth: codexSpawnDepth(checkpoint.meta),
      guardian: false,
      empty: false,
    };
  }
  const rawParts = cursor.split(CODEX_STORE_CURSOR_TAG)[0]!.split(':');
  if (rawParts[5] === CODEX_BASIC_CURSOR_TAG) {
    return { rawId: null, parentRawId: null, agentPath: null, agentRole: null, agentNickname: null, depth: null, guardian: false, empty: true };
  }
  if (isCodexCompressedPath(filePath)) {
    const zstMeta = decodeCodexZstMeta(cursor);
    if (zstMeta === null) return null;
    if (zstMeta.kind === 'empty') {
      return { rawId: null, parentRawId: null, agentPath: null, agentRole: null, agentNickname: null, depth: null, guardian: false, empty: true };
    }
    if (zstMeta.kind === 'guardian') {
      return { rawId: null, parentRawId: null, agentPath: null, agentRole: null, agentNickname: null, depth: null, guardian: true, empty: false };
    }
    if (zstMeta.kind === 'root') {
      return { rawId: zstMeta.threadRawId, parentRawId: null, agentPath: null, agentRole: null, agentNickname: null, depth: 0, guardian: false, empty: false };
    }
    return {
      rawId: zstMeta.threadRawId,
      parentRawId: zstMeta.parentThreadId,
      agentPath: zstMeta.agentPath ?? null,
      agentRole: zstMeta.agentRole ?? null,
      agentNickname: zstMeta.agentNickname ?? null,
      depth: zstMeta.depth ?? null,
      guardian: false,
      empty: false,
    };
  }
  return null;
}

function resolveCodexAncestry(
  leafRawId: string,
  immediateParentRawId: string,
  parentByRawId: ReadonlyMap<string, string | null>,
): { rootRawId: string; calculatedDepth: number; cyclic: boolean } {
  if (immediateParentRawId === leafRawId) {
    return { rootRawId: leafRawId, calculatedDepth: 0, cyclic: true };
  }
  const visited = new Set<string>([leafRawId, immediateParentRawId]);
  let current = immediateParentRawId;
  let hops = 1;
  while (true) {
    const parent = parentByRawId.get(current) ?? null;
    if (parent === null) {
      return { rootRawId: current, calculatedDepth: hops, cyclic: false };
    }
    if (visited.has(parent)) {
      return { rootRawId: current, calculatedDepth: hops, cyclic: true };
    }
    visited.add(parent);
    current = parent;
    hops++;
  }
}

function buildCodexTreeSpawnDirectory(
  members: readonly { threadRawId: string; parentThreadId: string | null; agentPath: string | null }[],
  offlineEntries?: Readonly<Record<string, string | null>>,
  offlineAllowedChildRawIds?: ReadonlySet<string>,
): Record<string, string | null> {
  const dir: Record<string, string | null> = {};
  for (const member of members) {
    if (!member.parentThreadId || !member.agentPath) continue;
    const key = `${member.parentThreadId}\0${member.agentPath}`;
    if (!Object.hasOwn(dir, key)) {
      dir[key] = member.threadRawId;
    } else if (dir[key] !== member.threadRawId) {
      dir[key] = null;
    }
  }
  if (offlineEntries && offlineAllowedChildRawIds && offlineAllowedChildRawIds.size > 0) {
    for (const [key, target] of Object.entries(offlineEntries)) {
      if (target === null) {
        dir[key] = null;
        continue;
      }
      if (!offlineAllowedChildRawIds.has(target)) continue;
      if (!Object.hasOwn(dir, key)) {
        dir[key] = target;
      } else if (dir[key] !== target) {
        dir[key] = null;
      }
    }
  }
  return dir;
}

function isPendingSilentReasoning(value: unknown): value is CodexPendingSilentReasoning {
  return isRecord(value)
    && Number.isSafeInteger(value.line)
    && (value.line as number) >= 1
    && nullableString(value.timestamp);
}

function decodeCodexCursor(cursor: Cursor): DecodedCodexCursor | null {
  if (cursor === null) return null;
  const storeIdx = cursor.indexOf(CODEX_STORE_CURSOR_TAG);
  const base = storeIdx === -1 ? cursor : cursor.slice(0, storeIdx);
  if (activeCodexDecodeCache !== null && activeCodexDecodeCache.cursorByValue.has(base)) {
    return activeCodexDecodeCache.cursorByValue.get(base)!;
  }
  const result = decodeCodexCursorUncached(base);
  activeCodexDecodeCache?.cursorByValue.set(base, result);
  return result;
}

function decodeCodexCursorUncached(base: string): DecodedCodexCursor | null {
  const parts = base.split(':');
  if (parts.length < 6) return null;
  const mtimeMs = Number(parts[0]);
  const lineCount = Number(parts[1]);
  const size = Number(parts[2]);
  const ctimeMs = Number(parts[3]);
  const inode = parts[4]!;
  if (!Number.isFinite(mtimeMs) || !Number.isSafeInteger(lineCount) || lineCount < 0
    || !Number.isSafeInteger(size) || size < 0
    || !Number.isFinite(ctimeMs) || !/^\d+$/.test(inode)) return null;
  const decoded = decodeStrictBase64Url(parts[5]!);
  if (decoded === null) return null;
  try {
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (!isRecord(value)
      || value.v !== CODEX_CURSOR_STATE_VERSION
      || typeof value.threadRawId !== 'string'
      || (value.rootScope !== undefined && !nullableString(value.rootScope))
      || !isRecord(value.meta)
      || (value.completeLineOffset !== undefined && (!Number.isSafeInteger(value.completeLineOffset) || value.completeLineOffset < 0))
      || (value.sourceSize !== undefined && (!Number.isSafeInteger(value.sourceSize) || value.sourceSize < 0))
      || (value.verifiedSourceSize !== undefined && (!Number.isSafeInteger(value.verifiedSourceSize) || value.verifiedSourceSize < 0))
      || (value.verifiedCompleteLineOffset !== undefined && (!Number.isSafeInteger(value.verifiedCompleteLineOffset)
        || value.verifiedCompleteLineOffset < 0 || (value.verifiedSourceSize !== undefined && value.verifiedCompleteLineOffset > value.verifiedSourceSize)))
      || (value.dev !== undefined && (typeof value.dev !== 'string' || !/^\d+$/.test(value.dev)))
      || (value.sourceInode !== undefined && (typeof value.sourceInode !== 'string' || !/^\d+$/.test(value.sourceInode)))
      || (value.sourceBirthtimeNs !== undefined && !usableBirthtimeNs(value.sourceBirthtimeNs))
      || (value.sourceIdentityEncoding !== undefined && value.sourceIdentityEncoding !== 'uint64-decimal-v1')
      || (value.verifiedPrefix !== undefined && typeof value.verifiedPrefix !== 'boolean')
      || (value.stateComplete !== undefined && typeof value.stateComplete !== 'boolean')
      || (value.userMessageEvents !== undefined && typeof value.userMessageEvents !== 'boolean')
      || (value.indexedTitle !== undefined && typeof value.indexedTitle !== 'string')
      || (value.indexedUpdatedAt !== undefined && !nullableString(value.indexedUpdatedAt))
      || !Array.isArray(value.chunkHashes)
      || value.chunkHashes.length > CODEX_MAX_CURSOR_CHUNK_HASHES
      || !value.chunkHashes.every(item => typeof item === 'string')
      || decodeBloom(value.eventMessageBloom) === null
      || decodeBloom(value.responseMessageBloom) === null
      || !isRecord(value.openCallMessageUuids)
      || Object.keys(value.openCallMessageUuids).length > CODEX_MAX_OPEN_CALLS
      || !Object.values(value.openCallMessageUuids).every(item => typeof item === 'string')
      || (value.openSpawnCalls !== undefined && (!isRecord(value.openSpawnCalls)
        || Object.keys(value.openSpawnCalls).length > CODEX_MAX_OPEN_CALLS
        || !Object.values(value.openSpawnCalls).every(isOpenSpawnCall)))
      || typeof value.terminated !== 'boolean'
      || !nullableString(value.currentCwd)
      || !nullableString(value.currentModel)
      || !nullableString(value.lastMessageUuid)
      || (value.lastTextAssistant !== null && !isCheckpointMessage(value.lastTextAssistant))
      || (value.tokenStepV1 !== undefined && value.tokenStepV1 !== true)
      || (value.forkedSubagentV1 !== undefined && value.forkedSubagentV1 !== true)
      || (value.subagentTaskV1 !== undefined && value.subagentTaskV1 !== true)
      || (value.subagentInitialPromptSeen !== undefined && typeof value.subagentInitialPromptSeen !== 'boolean')
      || (value.subagentTurnSettled !== undefined && typeof value.subagentTurnSettled !== 'boolean')
      || (value.stepTextAnchor !== undefined && value.stepTextAnchor !== null && !isCheckpointMessage(value.stepTextAnchor))
      || (value.stepFallbackAnchor !== undefined && value.stepFallbackAnchor !== null && !isCheckpointMessage(value.stepFallbackAnchor))
      || (value.activeTokenAnchor !== undefined && value.activeTokenAnchor !== null && !isCheckpointMessage(value.activeTokenAnchor))
      || (value.pendingSilentReasoning !== undefined && value.pendingSilentReasoning !== null && !isPendingSilentReasoning(value.pendingSilentReasoning))
      || (value.lastTotalSignature !== undefined && !nullableString(value.lastTotalSignature))
      || (value.sawTurnAborted !== undefined && typeof value.sawTurnAborted !== 'boolean')
      || !nullableString(value.startedAt)
      || !nullableString(value.endedAt)
      || !nullableString(value.gitBranch)
      || !nullableString(value.version)
      || !nullableString(value.threadTitle)
      || !Number.isSafeInteger(value.messageCount)
      || !Number.isFinite(value.totalInputTokens)
      || !Number.isFinite(value.totalOutputTokens)
      || (value.rootTreeV1 !== undefined && value.rootTreeV1 !== true)
      || (value.treeMembers !== undefined && !isValidTreeMembers(value.treeMembers))
      || (value.treeSpawnDir !== undefined && !isValidTreeSpawnDir(value.treeSpawnDir))
      || (value.pendingSpawnPaths !== undefined && !isValidPendingSpawnPaths(value.pendingSpawnPaths))) {
      return null;
    }
    // Keep #148 v4 cursors readable. They simply lack the strengthened offset
    // identity and therefore cannot enter cooperative mode.
    return {
      ...(value as unknown as CodexCursorState),
      mtimeMs,
      lineCount,
      size,
      ctimeMs,
      inode,
    };
  } catch {
    return null;
  }
}

function encodeCodexCursor(
  stat: CodexStats,
  lineCount: number,
  completeLineOffset: number,
  state: CodexCursorState,
): string {
  const { sourceBirthtimeNs: _priorBirthtimeNs, ...restState } = state;
  const encoded = Buffer.from(JSON.stringify({
    ...restState,
    dev: stat.devExact,
    sourceInode: stat.inoExact,
    ...(usableBirthtimeNs(stat.birthtimeNsExact) ? { sourceBirthtimeNs: stat.birthtimeNsExact } : {}),
    sourceIdentityEncoding: 'uint64-decimal-v1',
  })).toString('base64url');
  return `${stat.mtimeMs}:${lineCount}:${completeLineOffset}:${stat.ctimeMs}:${stat.inoExact}:${encoded}`;
}

function sameStat(a: CodexStats, b: CodexStats): boolean {
  return a.mtimeMs === b.mtimeMs
    && a.ctimeMs === b.ctimeMs
    && a.size === b.size
    && a.inoExact === b.inoExact && a.devExact === b.devExact
    && a.mtimeNsExact === b.mtimeNsExact && a.ctimeNsExact === b.ctimeNsExact
    && a.birthtimeNsExact === b.birthtimeNsExact;
}

function codexDuplicateStatSignature(stat: CodexStats): string {
  return [stat.devExact, stat.inoExact, stat.birthtimeNsExact, stat.size, stat.mtimeNsExact, stat.ctimeNsExact].join(':');
}

// The descriptor a reader was given, against the artifact the caller started
// from. Birth time separates a recycled inode of the same device and size;
// filesystems that report none compare the other three fields.
function sameDescriptor(
  identity: { dev: bigint; ino: bigint; size: bigint; birthtimeNs: bigint },
  stat: CodexStats,
): boolean {
  return String(BigInt.asUintN(64, identity.dev)) === stat.devExact
    && String(BigInt.asUintN(64, identity.ino)) === stat.inoExact
    && Number(identity.size) === stat.size
    && (!usableBirthtimeNs(stat.birthtimeNsExact) || String(identity.birthtimeNs) === stat.birthtimeNsExact);
}

function sameSource(a: CodexStats, b: CodexStats): boolean {
  return a.devExact === b.devExact
    && a.inoExact === b.inoExact
    && a.birthtimeNsExact === b.birthtimeNsExact;
}

function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

function isProjectedResponseMessage(payload: { type?: unknown; role?: unknown }): boolean {
  return payload.type === 'message' && payload.role !== 'developer';
}

const SUBAGENT_NON_TASK_USER_ENVELOPE_RE =
  /^\s*(?:#\s+AGENTS\.md instructions\b|<(?:turn_aborted|subagent_notification|permissions\b|collaboration_mode\b|model_switch\b|user_instructions\b|developer_instructions\b))/;

function codexAgentMessageType(text: string | null): 'NEW_TASK' | 'FINAL_ANSWER' | 'MESSAGE' | null {
  if (typeof text !== 'string') return null;
  const headerEnd = text.search(/^Payload:/m);
  const header = headerEnd >= 0 ? text.slice(0, headerEnd) : text.split('\n', 1)[0] ?? '';
  const match = /^Message Type:\s*(\S+)/m.exec(header);
  if (match?.[1] === 'NEW_TASK') return 'NEW_TASK';
  if (match?.[1] === 'FINAL_ANSWER') return 'FINAL_ANSWER';
  if (match?.[1] === 'MESSAGE') return 'MESSAGE';
  return null;
}

function extractCodexSpawnCallMeta(rawInput: unknown): CodexOpenSpawnCall {
  if (!isRecord(rawInput)) return { agentType: null, description: null };
  return {
    agentType: boundedString(rawInput.agent_type ?? rawInput.subagent_type ?? rawInput.role, 256),
    description: boundedString(rawInput.nickname ?? rawInput.task_name ?? rawInput.description, 256),
  };
}

function resolveCodexSpawnOutputTarget(
  rawOutput: string | null,
  parentThreadRawId: string,
  spawnCall: CodexOpenSpawnCall,
  spawnDirectory: Readonly<Record<string, string | null>> | undefined,
): { childRawId: string; agentType: string | null; description: string | null } | null {
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const nickname = boundedString(parsed.nickname, 256);
  if (typeof parsed.agent_id === 'string' && parsed.agent_id.trim().length > 0) {
    const childRawId = codexRawId(parsed.agent_id.trim());
    if (!childRawId) return null;
    return {
      childRawId,
      agentType: spawnCall.agentType,
      description: nickname ?? spawnCall.description,
    };
  }
  const rawTaskPath = typeof parsed.task_name === 'string' && parsed.task_name.trim().length > 0
    ? parsed.task_name.trim()
    : typeof parsed.agent_path === 'string' && parsed.agent_path.trim().length > 0
      ? parsed.agent_path.trim()
      : null;
  if (rawTaskPath !== null && spawnDirectory !== undefined) {
    const dirKey = `${parentThreadRawId}\0${rawTaskPath}`;
    const mapped = Object.hasOwn(spawnDirectory, dirKey) ? spawnDirectory[dirKey] : undefined;
    if (typeof mapped === 'string' && mapped.length > 0) {
      const slug = rawTaskPath.split('/').filter(Boolean).pop() ?? null;
      return {
        childRawId: mapped,
        agentType: spawnCall.agentType,
        description: nickname ?? spawnCall.description ?? slug,
      };
    }
  }
  return null;
}

function extractPendingCodexSpawnPath(
  rawOutput: string | null,
  spawnCall: CodexOpenSpawnCall,
): { rawTaskPath: string; agentType: string | null; description: string | null } | null {
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.agent_id === 'string' && parsed.agent_id.trim().length > 0) return null;
  const rawTaskPath = typeof parsed.task_name === 'string' && parsed.task_name.trim().length > 0
    ? parsed.task_name.trim()
    : typeof parsed.agent_path === 'string' && parsed.agent_path.trim().length > 0
      ? parsed.agent_path.trim()
      : null;
  if (rawTaskPath === null) return null;
  const nickname = boundedString(parsed.nickname, 256);
  const slug = rawTaskPath.split('/').filter(Boolean).pop() ?? null;
  return {
    rawTaskPath,
    agentType: spawnCall.agentType,
    description: nickname ?? spawnCall.description ?? slug,
  };
}

function visibleMessageDigest(role: unknown, text: unknown): string {
  return sha256(codexVisibleMessageKey(role, text));
}

function createCodexFingerprint(
  size: number,
  prior: DecodedCodexCursor | null,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
) {
  const chunkHashes: string[] = [];
  const chunkSize = limits.chunkBytes;
  // Hash the source bytes, including any unterminated tail beyond the restart offset.
  const priorSourceSize = prior?.sourceSize ?? prior?.size ?? 0;
  const completePriorChunks = Math.floor(priorSourceSize / chunkSize);
  const priorTailBytes = priorSourceSize % chunkSize;
  const maxBytes = limits.maxChunks * chunkSize;
  let prefixMatches = prior !== null && priorSourceSize <= size
    && prior.chunkHashes.length === Math.ceil(priorSourceSize / chunkSize);
  let position = 0;
  let chunkBytes = 0;
  let hash = createHash('sha256');

  const finishChunk = () => {
    const digest = hash.digest('base64url');
    const index = chunkHashes.length;
    if (prior !== null && prefixMatches && index < completePriorChunks) {
      prefixMatches = digest === prior.chunkHashes[index];
    }
    chunkHashes.push(digest);
    chunkBytes = 0;
  };

  return {
    push(bytes: Buffer): void {
      const hashable = Math.min(bytes.length, Math.max(0, maxBytes - position));
      position += bytes.length;
      let start = 0;
      while (start < hashable) {
        const end = Math.min(hashable, start + chunkSize - chunkBytes);
        // Compare an old partial chunk before adding any bytes appended to it.
        if (prior !== null && prefixMatches && chunkHashes.length === completePriorChunks
          && chunkBytes < priorTailBytes && chunkBytes + end - start >= priorTailBytes) {
          const tailEnd = start + priorTailBytes - chunkBytes;
          hash.update(bytes.subarray(start, tailEnd));
          prefixMatches = hash.copy().digest('base64url') === prior.chunkHashes[completePriorChunks];
          chunkBytes += tailEnd - start;
          start = tailEnd;
        }
        hash.update(bytes.subarray(start, end));
        chunkBytes += end - start;
        start = end;
        if (chunkBytes === chunkSize) {
          finishChunk();
          hash = createHash('sha256');
        }
      }
    },
    matchesSoFar(): boolean {
      return prefixMatches;
    },
    finish() {
      if (chunkBytes > 0) finishChunk();
      const complete = position <= maxBytes;
      return { chunkHashes, prefixMatches: complete && prefixMatches && position === size, bytesRead: position, complete };
    },
  };
}

function fingerprintCodexFile(
  filePath: string,
  size: number,
  prior: DecodedCodexCursor | null,
  metrics?: CodexParseMetrics,
  { stopOnMismatch = false }: { stopOnMismatch?: boolean } = {},
  limits: CodexFingerprintLimits = activeFingerprintLimits,
) {
  const fd = openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(limits.chunkBytes);
  const fingerprint = createCodexFingerprint(size, prior, limits);
  try {
    let position = 0;
    while (position < size) {
      if (stopOnMismatch && prior !== null && !fingerprint.matchesSoFar()) break;
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
      if (count === 0) break;
      if (metrics) metrics.sourceBytesRead += count;
      fingerprint.push(buffer.subarray(0, count));
      position += count;
      if (stopOnMismatch && prior !== null && !fingerprint.matchesSoFar()) break;
    }
  } finally {
    closeSync(fd);
  }
  return fingerprint.finish();
}

function mergeCodexSubagentRecord(
  existing: SubagentRecord | undefined,
  incoming: SubagentRecord,
): SubagentRecord {
  if (existing === undefined) return { ...incoming };
  const parent_tool_use_id = incoming.parent_tool_use_id ?? existing.parent_tool_use_id;
  const parent_agent_id = incoming.parent_agent_id ?? existing.parent_agent_id;
  const agent_type = incoming.agent_type ?? existing.agent_type;
  const description = incoming.description ?? existing.description;
  const duration_ms = incoming.duration_ms ?? existing.duration_ms;
  const total_tokens = incoming.total_tokens ?? existing.total_tokens;
  return {
    kind: 'subagent',
    agent_id: incoming.agent_id,
    session_id: incoming.session_id,
    ...(parent_tool_use_id !== undefined ? { parent_tool_use_id } : {}),
    ...(parent_agent_id !== undefined ? { parent_agent_id } : {}),
    ...(agent_type !== undefined ? { agent_type } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(duration_ms !== undefined ? { duration_ms } : {}),
    ...(total_tokens !== undefined ? { total_tokens } : {}),
  };
}

export function* parse(
  unit: IndexUnit,
  _cursor: Cursor,
  metrics?: CodexParseMetrics,
  testHooks?: CodexParseTestHooks,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): Generator<TranscriptRecord, Cursor> {
  const prevLimits = activeFingerprintLimits;
  activeFingerprintLimits = limits;
  try {
    const meta = unit.meta as { kind?: unknown; copyCursor?: string; reread?: boolean } | undefined;
    if (meta?.copyCursor !== undefined) return meta.copyCursor;
    const cursor = meta?.reread || isCodexCopyCursor(_cursor) ? null : _cursor;
    if (meta?.kind === 'codex-root-tree') {
      return yield* parseCodexTree(unit, cursor, metrics, testHooks, limits);
    }
    return yield* parseSingleCodexFile(unit, cursor, metrics, testHooks, limits);
  } finally {
    activeFingerprintLimits = prevLimits;
  }
}

function* parseCodexTree(
  unit: IndexUnit,
  _cursor: Cursor,
  metrics?: CodexParseMetrics,
  testHooks?: CodexParseTestHooks,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): Generator<TranscriptRecord, Cursor> {
  if (parseCodexStore(_cursor).status === 'invalid') {
    throw new RetryableSourceReadError(unit.key, 'Codex store checkpoint is invalid');
  }
  const sourceMeta = unit.meta as {
    kind: 'codex-root-tree';
    rootScope?: string | null;
    members: readonly CodexTreeMemberSpec[];
    spawnDirectory?: Readonly<Record<string, string | null>>;
    unavailableMembers?: readonly CodexUnavailableMember[];
    keepsStoredRows?: boolean;
    storedCursors?: Readonly<Record<string, string>>;
    guardianRetractions?: readonly CodexGuardianRetractionSpec[];
    protectedThreadIds?: ReadonlySet<string>;
    sessionIndexChanged?: boolean;
    indexedTitle?: string;
    indexedUpdatedAt?: string | null;
    metadataOnly?: boolean;
    identityOnly?: boolean;
    identityStat?: CodexStats;
    forceSnapshot?: boolean;
    replaceSnapshot?: boolean;
    duplicateEvidence?: { paths: string[]; digest: string; stats: CodexStats[] };
    duplicateProof?: CodexDuplicateProof;
    duplicateRoot?: boolean;
    readMode?: unknown;
    verifiedDeviceShift?: boolean;
    verifiedContinuity?: CodexVerifiedContinuityToken;
    historicalAliases?: { sessionId?: string; cursor: string; path: string; verifiedDeviceShift?: boolean }[];
    [key: string]: unknown;
  };

  const rootScope = typeof sourceMeta.rootScope === 'string' && sourceMeta.rootScope.length > 0
    ? sourceMeta.rootScope
    : null;
  const readMode = sourceMeta.readMode === 'strict' ? 'strict' : 'normal';
  const members = sourceMeta.members;
  const liveSpawnDir: Record<string, string | null> = { ...(sourceMeta.spawnDirectory ?? {}) };
  const unavailableMembers = sourceMeta.unavailableMembers ?? [];
  /** What replaces the stored session may not miss a subagent. */
  const assertWholeTree = (): void => {
    const missing = unavailableMembers[0];
    if (missing === undefined) return;
    throw new RetryableSourceReadError(
      missing.issue.path, `Codex subagent rollout ${missing.path} is out of reach: ${missing.issue.error}`,
    );
  };
  // Where the stored rows stay, the files that can be read are read next to them.
  const keepsUnavailable = unavailableMembers.length > 0 && sourceMeta.keepsStoredRows === true && !sourceMeta.replaceSnapshot;
  if (_cursor === null && !keepsUnavailable) assertWholeTree();

  if (sourceMeta.metadataOnly && !sourceMeta.forceSnapshot) {
    const priorTree = extractCodexTreeState(_cursor);
    const singleGen = parseSingleCodexFile(
      { ...unit, meta: { ...sourceMeta, kind: undefined } },
      _cursor,
      metrics,
      testHooks,
      limits,
    );
    let step = singleGen.next();
    while (!step.done) {
      yield step.value;
      step = singleGen.next();
    }
    const nextCur = step.value;
    if (nextCur === null || priorTree === null) return nextCur;
    return attachCodexTreeStateToRootCursor(nextCur, priorTree);
  }

  if (sourceMeta.forceSnapshot) {
    const evidence = sourceMeta.duplicateEvidence;
    const verifyDuplicates = () => {
      if (evidence === undefined) return;
      for (const [index, path] of evidence.paths.entries()) {
        if (!sameStat(evidence.stats[index]!, codexStatSync(path))) {
          throw new RetryableSourceReadError(path, 'Codex duplicate root changed during family publication');
        }
      }
    };
    verifyDuplicates();
    for (const member of members) {
      if (member.historicalAliases?.some(({ sessionId: aliasSessionId, cursor, path, verifiedDeviceShift }) => {
        const aliasRoot = deriveCodexRootFromSessionPath(path);
        if (aliasRoot === null || tryRealpath(path) !== path) return true;
        const continuity = withCodexFingerprintLimits(limits, () =>
          verifyCodexMemberContinuity(path, cursor, aliasSessionId ?? null, rootScope, {
            rootDir: aliasRoot,
            allowDeviceShift: verifiedDeviceShift === true,
          }),
        );
        return continuity.status === 'mismatch';
      })) {
        throw new RetryableSourceReadError(member.path, 'Codex alias no longer matches its historical source');
      }
    }
    const freshUnit: IndexUnit = {
      ...unit,
      meta: { ...sourceMeta, forceSnapshot: false, replaceSnapshot: false },
    };
    const innerMetrics = metrics ? createCodexParseMetrics() : undefined;
    const fresh = parseCodexTree(freshUnit, null, innerMetrics, testHooks, limits);
    const records: TranscriptRecord[] = [];
    let step: IteratorResult<TranscriptRecord, Cursor>;
    try {
      step = fresh.next();
      while (!step.done) {
        records.push(step.value);
        step = fresh.next();
      }
    } finally {
      if (metrics && innerMetrics) {
        metrics.sourceBytesRead += innerMetrics.sourceBytesRead;
        metrics.suffixBytesRead += innerMetrics.suffixBytesRead;
        metrics.jsonLinesParsed += innerMetrics.jsonLinesParsed;
        metrics.plan = innerMetrics.plan;
      }
    }
    const identified = records.some((record) => record.kind === 'session' && record.id === unit.sessionId)
      && members.slice(1).every((member) => {
        const childId = codexDbId(member.threadRawId, rootScope);
        return childId !== null && records.some(
          (record) => record.kind === 'subagent' && record.agent_id === childId && record.session_id === unit.sessionId,
        );
      });
    for (const member of members) {
      if (member.verifiedContinuity?.archiveStat) {
        assertCodexContinuityToken(member.path, member.verifiedContinuity, { revalidateFull: true }, limits);
      }
    }
    if (step.value === null || !identified) {
      throw new RetryableSourceReadError(unit.key, 'Archive contributor did not produce a complete stable snapshot');
    }
    verifyDuplicates();
    if (sourceMeta.replaceSnapshot) {
      if (metrics) metrics.emittedRecords++;
      yield { kind: 'delete-session', sessionId: unit.sessionId };
    }
    if (!sourceMeta.duplicateRoot) {
      for (const record of records) {
        if (metrics) metrics.emittedRecords++;
        yield record;
      }
    }
    verifyDuplicates();
    if (evidence !== undefined && (sourceMeta.replaceSnapshot || sourceMeta.duplicateRoot)) {
      return withCodexDuplicateProof(step.value, unit.key, {
        paths: evidence.paths, digest: evidence.digest, signatures: evidence.stats.map(codexDuplicateStatSignature),
      });
    }
    return step.value;
  }

  const priorTree = extractCodexTreeState(_cursor);
  const hasGuardianRetractions = (sourceMeta.guardianRetractions?.length ?? 0) > 0;

  // Non-destructive legacy compressed archive identity upgrade (+ optional session_index metadata delta).
  if (
    !sourceMeta.forceSnapshot
    && !sourceMeta.replaceSnapshot
    && !hasGuardianRetractions
    && members.length > 0
    && members[0]!.identityOnly === true
  ) {
    const idTreeMembers: Record<string, string> = { ...(priorTree?.treeMembers ?? {}) };
    let upgradedRootCursor: string | null = null;
    for (let idx = 0; idx < members.length; idx++) {
      const member = members[idx]!;
      const isRoot = idx === 0;
      const normMemberPath = normalize(member.path);
      const existingMemberCur = isRoot ? null : (idTreeMembers[normMemberPath] ?? null);
      if (
        !isRoot
        && !member.identityOnly
        && existingMemberCur !== null
        && !codexCursorSignatureDiffers(withInheritedStoreSuffix(existingMemberCur, _cursor), member.path, rootScope)
      ) {
        continue;
      }
      const memberStat = member.identityStat ?? codexStatSync(member.path);
      const memberUnit: IndexUnit = {
        key: member.path,
        sessionId: unit.sessionId,
        meta: {
          source: 'codex',
          guardian: false,
          threadRawId: member.threadRawId,
          parentThreadId: member.parentThreadId,
          parentAgentId: member.parentAgentId,
          rootScope,
          readMode,
          spawnDirectory: liveSpawnDir,
          protectedThreadIds: sourceMeta.protectedThreadIds,
          identityOnly: true,
          identityStat: memberStat,
          ...(isRoot ? {
            indexedTitle: sourceMeta.indexedTitle,
            indexedUpdatedAt: sourceMeta.indexedUpdatedAt,
            sessionIndexChanged: sourceMeta.sessionIndexChanged,
          } : {}),
        },
      };
      const gen = parseSingleCodexFile(memberUnit, isRoot ? _cursor : null, metrics, isRoot ? testHooks : undefined, limits);
      let step = gen.next();
      while (!step.done) {
        yield step.value;
        step = gen.next();
      }
      if (step.value === null) return _cursor;
      if (isRoot) {
        upgradedRootCursor = step.value;
      } else {
        idTreeMembers[normMemberPath] = stripCodexStoreSuffix(step.value);
      }
    }
    if (upgradedRootCursor === null) return _cursor;
    return attachCodexTreeStateToRootCursor(upgradedRootCursor, {
      rootTreeV1: true,
      treeMembers: idTreeMembers,
      treeSpawnDir: liveSpawnDir,
      pendingSpawnPaths: priorTree?.pendingSpawnPaths ?? {},
    });
  }
  let spawnDirCompatible = true;
  if (priorTree !== null) {
    for (const [dirKey, priorTarget] of Object.entries(priorTree.treeSpawnDir)) {
      if (typeof priorTarget === 'string' && Object.hasOwn(liveSpawnDir, dirKey) && liveSpawnDir[dirKey] !== priorTarget) {
        spawnDirCompatible = false;
        break;
      }
    }
  }

  const canTryIncremental = _cursor !== null
    && priorTree !== null
    && !hasGuardianRetractions
    && !sourceMeta.replaceSnapshot
    && spawnDirCompatible;

  const synthesizeDeltaSessionFromRootCursor = (rootCursor: Cursor): SessionRecord | null => {
    const decoded = decodeCodexCursor(rootCursor);
    if (decoded !== null) {
      return {
        kind: 'session',
        id: unit.sessionId,
        title: decoded.threadTitle ?? sourceMeta.indexedTitle ?? null,
        project: projectSlugFromPath(normalizeObservedCwd(decoded.meta.cwd)),
        started_at: decoded.startedAt,
        ended_at: decoded.endedAt,
        git_branch: decoded.gitBranch,
        version: decoded.version,
        message_count: 0,
        countMode: 'delta',
        jsonl_path: unit.key,
        source: 'codex',
      };
    }
    const zstMeta = decodeCodexZstMeta(rootCursor);
    if (zstMeta?.kind === 'root') {
      return {
        kind: 'session',
        id: unit.sessionId,
        title: zstMeta.threadTitle ?? sourceMeta.indexedTitle ?? null,
        project: zstMeta.project,
        started_at: zstMeta.startedAt,
        ended_at: zstMeta.endedAt,
        git_branch: zstMeta.gitBranch,
        version: zstMeta.version,
        message_count: 0,
        countMode: 'delta',
        jsonl_path: unit.key,
        source: 'codex',
      };
    }
    return null;
  };

  const memberMetaByAgentId = new Map<string, { agentRole: string | null; agentNickname: string | null }>();
  for (let i = 1; i < members.length; i++) {
    const m = members[i]!;
    const aid = codexDbId(m.threadRawId, rootScope);
    if (aid) {
      memberMetaByAgentId.set(aid, {
        agentRole: m.agentRole ?? null,
        agentNickname: m.agentNickname ?? null,
      });
    }
  }
  const applyKnownChildSubagentMeta = (subRec: SubagentRecord): SubagentRecord => {
    const known = memberMetaByAgentId.get(subRec.agent_id);
    if (!known) return subRec;
    return {
      ...subRec,
      ...(known.agentRole !== null ? { agent_type: known.agentRole } : {}),
      ...(known.agentNickname !== null ? { description: known.agentNickname } : {}),
    };
  };
  const mergeMaxIsoTimestamp = (a: string | null | undefined, b: string | null | undefined): string | null => {
    if (!a) return b ?? null;
    if (!b) return a;
    return a >= b ? a : b;
  };

  if (canTryIncremental && priorTree !== null) {
    const priorRootDecoded = decodeCodexCursor(_cursor);
    const priorRootMessageCount = priorRootDecoded?.messageCount ?? 0;

    // Direct streaming fast path for single-file root sessions (0 live or cached descendants):
    // yields records live to persist() without intermediate array buffering so mid-stream mutations
    // trigger parseSingleCodexFile's post-emit stat check and roll back the transaction.
    if (members.length === 1 && Object.keys(priorTree.treeMembers).length === 0) {
      const rootMember = members[0]!;
      const pendingPaths = new Map<string, CodexPendingSpawnPath>(Object.entries(priorTree.pendingSpawnPaths));
      const memberMetrics = createCodexParseMetrics();
      const singleRootUnit: IndexUnit = {
        key: rootMember.path,
        sessionId: unit.sessionId,
        meta: {
          source: 'codex',
          guardian: false,
          threadRawId: rootMember.threadRawId,
          parentThreadId: null,
          parentAgentId: null,
          rootScope,
          readMode,
          spawnDirectory: liveSpawnDir,
          protectedThreadIds: sourceMeta.protectedThreadIds,
          indexedTitle: sourceMeta.indexedTitle,
          indexedUpdatedAt: sourceMeta.indexedUpdatedAt,
          sessionIndexChanged: sourceMeta.sessionIndexChanged,
          ...(rootMember.verifiedDeviceShift ? {
            verifiedDeviceShift: true,
            verifiedContinuity: rootMember.verifiedContinuity,
          } : {}),
          ...(rootMember.identityOnly ? {
            identityOnly: true,
            identityStat: rootMember.identityStat,
          } : {}),
          onPendingSpawnPath: (dirKey: string, entry: CodexPendingSpawnPath) => {
            if (pendingPaths.size < CODEX_MAX_OPEN_CALLS) {
              pendingPaths.set(dirKey, entry);
            }
          },
        },
      };
      const gen = parseSingleCodexFile(singleRootUnit, _cursor, memberMetrics, testHooks, limits);
      let rootSessionRec: SessionRecord | null = null;
      const subagentsById = new Map<string, SubagentRecord>();
      let step: IteratorResult<TranscriptRecord, Cursor>;
      try {
        step = gen.next();
        while (!step.done) {
          const rec = step.value;
          if (rec.kind === 'session') {
            rootSessionRec = rec;
          } else if (rec.kind === 'subagent') {
            subagentsById.set(rec.agent_id, mergeCodexSubagentRecord(subagentsById.get(rec.agent_id), rec));
          } else {
            if (metrics) metrics.emittedRecords++;
            yield rec;
          }
          step = gen.next();
        }
      } finally {
        if (metrics) {
          metrics.sourceBytesRead += memberMetrics.sourceBytesRead;
          metrics.suffixBytesRead += memberMetrics.suffixBytesRead;
          metrics.jsonLinesParsed += memberMetrics.jsonLinesParsed;
          metrics.plan = memberMetrics.plan;
        }
      }
      for (const subRec of subagentsById.values()) {
        if (metrics) metrics.emittedRecords++;
        yield subRec;
      }
      if (rootSessionRec !== null) {
        const isAppendPlan = memberMetrics.plan === 'cooperative-append' || memberMetrics.plan === 'verified-append';
        if (metrics) metrics.emittedRecords++;
        if (isAppendPlan) {
          const deltaCount = Math.max(0, rootSessionRec.message_count - priorRootMessageCount);
          yield { ...rootSessionRec, message_count: deltaCount, countMode: 'delta' };
        } else {
          yield rootSessionRec;
        }
      }
      const nextCur = step.value;
      if (nextCur === null || nextCur === _cursor) return nextCur;
      return attachCodexTreeStateToRootCursor(nextCur, {
        rootTreeV1: true,
        treeMembers: {},
        treeSpawnDir: liveSpawnDir,
        pendingSpawnPaths: Object.fromEntries(pendingPaths),
      });
    }

    const incMetrics = createCodexParseMetrics();
    const stagedRecords: TranscriptRecord[] = [];
    const subagentsById = new Map<string, SubagentRecord>();
    const parsedMemberStats = new Map<string, { stat: CodexStats; continuity?: CodexVerifiedContinuityToken }>();
    let rootSessionRec: SessionRecord | null = null;
    let nextRootCursor: Cursor = _cursor;
    const nextTreeMembers: Record<string, string> = {};
    const pendingPaths = new Map<string, CodexPendingSpawnPath>(Object.entries(priorTree.pendingSpawnPaths));
    let fallbackToSnapshot = false;
    let anyMemberCursorChanged = false;
    let sawCoopPlan = false;
    let sawVerifiedPlan = false;
    let sawNewMemberSnapshot = false;
    let maxTreeEndedAt: string | null = null;

    const liveMemberNormPaths = new Set<string>(members.map((m) => normalize(m.path)));
    const priorMemberRawIds = new Set<string>();
    for (const [mp, mCur] of Object.entries(priorTree.treeMembers)) {
      const info = extractCachedCodexMemberInfo(mp, mCur);
      if (info?.rawId) priorMemberRawIds.add(info.rawId);
    }

    // Preserve the cached member cursors of descendants that are ENOENT or out of reach during non-force incremental appends.
    for (const [mp, mCur] of Object.entries(priorTree.treeMembers)) {
      const normMp = normalize(mp);
      const altMp = isCodexCompressedPath(normMp) ? normMp.slice(0, -'.zst'.length) : `${normMp}.zst`;
      if (!liveMemberNormPaths.has(normMp) && !liveMemberNormPaths.has(altMp)) {
        if (unavailableMembers.some(({ path }) => path === normMp)
          || (inspectCodexPath(mp, { noFollow: true }).status === 'missing'
            && inspectCodexPath(altMp, { noFollow: true }).status === 'missing')) {
          nextTreeMembers[normMp] = mCur;
        } else {
          // Present on disk under another status or replaced without matching tree membership: full snapshot!
          fallbackToSnapshot = true;
          break;
        }
      }
    }

    // Resolve any previously pending task_name spawn_agent links whose late child rollout has now appeared!
    if (!fallbackToSnapshot) {
      for (const [dirKey, pending] of [...pendingPaths.entries()]) {
        const targetRawId = Object.hasOwn(liveSpawnDir, dirKey) ? liveSpawnDir[dirKey] : undefined;
        if (typeof targetRawId === 'string' && targetRawId.length > 0) {
          pendingPaths.delete(dirKey);
          const childDbId = codexDbId(targetRawId, rootScope);
          if (childDbId && !sourceMeta.protectedThreadIds?.has(childDbId)) {
            const linkRec: SubagentRecord = {
              kind: 'subagent',
              agent_id: childDbId,
              session_id: unit.sessionId,
              parent_tool_use_id: pending.toolId,
              ...(pending.agentType ? { agent_type: pending.agentType } : {}),
              ...(pending.description ? { description: pending.description } : {}),
            };
            subagentsById.set(childDbId, mergeCodexSubagentRecord(subagentsById.get(childDbId), linkRec));
            anyMemberCursorChanged = true;
          }
        } else if (targetRawId === null) {
          pendingPaths.delete(dirKey);
        }
      }
    }

    for (let idx = 0; !fallbackToSnapshot && idx < members.length; idx++) {
      const member = members[idx]!;
      const isRoot = idx === 0;
      const normMemberPath = normalize(member.path);
      const rawPriorMemberCur = isRoot
        ? _cursor
        : (priorTree.treeMembers[normMemberPath] ?? priorTree.treeMembers[member.path] ?? null);
      const priorMemberCur = rawPriorMemberCur !== null
        ? withInheritedStoreSuffix(rawPriorMemberCur, _cursor)
        : null;

      // If an already-indexed child rollout swapped path/representation (e.g. C.jsonl -> C.jsonl.zst
      // or sessions/ -> archived_sessions/), switch to an atomic full-tree snapshot instead of replaying C as delta.
      if (!isRoot && priorMemberCur === null && priorMemberRawIds.has(member.threadRawId)) {
        fallbackToSnapshot = true;
        break;
      }

      // Fast O(1) unchanged member skip (including compressed .jsonl.zst children: 0 bytes read / 0 Zstd decompressions!).
      const canSkipUnchangedMember = priorMemberCur !== null
        && !member.identityOnly
        && !(isRoot && sourceMeta.sessionIndexChanged)
        && !codexCursorSignatureDiffers(priorMemberCur, member.path, rootScope)
        && (
          readMode === 'normal'
          || isCodexCompressedPath(member.path)
          || decodeCodexCursor(priorMemberCur)?.verifiedPrefix === true
        );

      if (canSkipUnchangedMember) {
        if (!isRoot) {
          nextTreeMembers[normMemberPath] = stripCodexStoreSuffix(priorMemberCur!);
        }
        continue;
      }

      // A settled .jsonl.zst archive already verified across a device shift only needs its
      // outer dev leg refreshed (0 bytes decompressed, no destructive root snapshot).
      if (
        priorMemberCur !== null
        && member.verifiedDeviceShift === true
        && isCodexCompressedPath(member.path)
        && !member.identityOnly
        && !(isRoot && sourceMeta.sessionIndexChanged)
        && !member.verifiedContinuity?.archiveStat
        && parseCodexZstMeta(priorMemberCur).status === 'valid'
      ) {
        if (member.verifiedContinuity !== undefined) {
          assertCodexContinuityToken(member.path, member.verifiedContinuity, { revalidateFull: false }, limits);
        }
        const liveZstStat = codexStatSync(member.path);
        parsedMemberStats.set(member.path, { stat: liveZstStat, continuity: member.verifiedContinuity });
        const withoutStore = stripCodexStoreSuffix(priorMemberCur);
        const [zstBase, zstMetaTail] = withoutStore.split(CODEX_ZST_META_CURSOR_TAG);
        const zstParts = zstBase!.split(':');
        if (zstParts[5] === CODEX_ZST_CURSOR_TAG && zstParts.length >= 7) {
          zstParts[6] = liveZstStat.devExact;
          const healedZstCur = `${zstParts.join(':')}${CODEX_ZST_META_CURSOR_TAG}${zstMetaTail!}`;
          anyMemberCursorChanged = true;
          if (isRoot) {
            nextRootCursor = withInheritedStoreSuffix(healedZstCur, _cursor);
          } else {
            nextTreeMembers[normMemberPath] = healedZstCur;
          }
          continue;
        }
      }

      const beforeMemberStat = codexStatSync(member.path);
      parsedMemberStats.set(member.path, { stat: beforeMemberStat, continuity: member.verifiedContinuity });
      const memberMetrics = createCodexParseMetrics();
      const memberUnit: IndexUnit = {
        key: member.path,
        sessionId: unit.sessionId,
        meta: {
          source: 'codex',
          guardian: false,
          threadRawId: member.threadRawId,
          parentThreadId: member.parentThreadId,
          parentAgentId: member.parentAgentId,
          rootScope,
          readMode,
          spawnDirectory: liveSpawnDir,
          protectedThreadIds: sourceMeta.protectedThreadIds,
          ...(isRoot ? {
            indexedTitle: sourceMeta.indexedTitle,
            indexedUpdatedAt: sourceMeta.indexedUpdatedAt,
            sessionIndexChanged: sourceMeta.sessionIndexChanged,
          } : {}),
          ...(member.verifiedDeviceShift ? {
            verifiedDeviceShift: true,
            verifiedContinuity: member.verifiedContinuity,
          } : {}),
          ...(member.identityOnly ? {
            identityOnly: true,
            identityStat: member.identityStat,
          } : {}),
          onPendingSpawnPath: (dirKey: string, entry: CodexPendingSpawnPath) => {
            if (pendingPaths.size < CODEX_MAX_OPEN_CALLS) {
              pendingPaths.set(dirKey, entry);
            }
          },
        },
      };

      const gen = parseSingleCodexFile(memberUnit, priorMemberCur, memberMetrics, isRoot ? testHooks : undefined, limits);
      const memberRecs: TranscriptRecord[] = [];
      let step = gen.next();
      while (!step.done) {
        memberRecs.push(step.value);
        step = gen.next();
      }
      const memberNextCur = step.value;
      incMetrics.sourceBytesRead += memberMetrics.sourceBytesRead;
      incMetrics.suffixBytesRead += memberMetrics.suffixBytesRead;
      incMetrics.jsonLinesParsed += memberMetrics.jsonLinesParsed;

      if (memberNextCur === null) {
        fallbackToSnapshot = true;
        break;
      }
      // If a shifted .jsonl member has an unterminated torn append and kept its old cursor,
      // defer healing the entire family so file dev legs and the store suffix never split.
      if (
        priorMemberCur !== null
        && member.verifiedDeviceShift === true
        && !isCodexCompressedPath(member.path)
        && stripCodexStoreSuffix(memberNextCur) === stripCodexStoreSuffix(priorMemberCur)
      ) {
        if (metrics) {
          metrics.sourceBytesRead += incMetrics.sourceBytesRead;
          metrics.suffixBytesRead += incMetrics.suffixBytesRead;
          metrics.jsonLinesParsed += incMetrics.jsonLinesParsed;
        }
        return _cursor;
      }
      // If a previously-indexed member had to fall back to a full-file snapshot
      // (truncation, in-place rewrite, cross-boundary Bloom collision, or pre-v7 member cursor),
      // switch the entire tree to an atomic full-tree snapshot so obsolete rows are retracted cleanly.
      if (priorMemberCur !== null && memberMetrics.plan === 'snapshot' && !member.identityOnly) {
        fallbackToSnapshot = true;
        break;
      }

      if (memberMetrics.plan === 'cooperative-append') sawCoopPlan = true;
      else if (memberMetrics.plan === 'verified-append') sawVerifiedPlan = true;
      else if (priorMemberCur === null && memberMetrics.plan === 'snapshot') sawNewMemberSnapshot = true;

      if (isRoot) {
        if (stripCodexStoreSuffix(memberNextCur) !== stripCodexStoreSuffix(_cursor!)) {
          anyMemberCursorChanged = true;
        }
        nextRootCursor = memberNextCur;
      } else {
        const strippedNext = stripCodexStoreSuffix(memberNextCur);
        const strippedPrior = priorMemberCur ? stripCodexStoreSuffix(priorMemberCur) : null;
        if (strippedNext !== strippedPrior) {
          anyMemberCursorChanged = true;
        }
        nextTreeMembers[normMemberPath] = strippedNext;
      }

      for (const rec of memberRecs) {
        if (rec.kind === 'session') {
          rootSessionRec = rec;
          maxTreeEndedAt = mergeMaxIsoTimestamp(maxTreeEndedAt, rec.ended_at);
        } else if (rec.kind === 'subagent') {
          subagentsById.set(rec.agent_id, mergeCodexSubagentRecord(subagentsById.get(rec.agent_id), rec));
        } else {
          if ((rec.kind === 'message' || rec.kind === 'summary') && rec.timestamp) {
            maxTreeEndedAt = mergeMaxIsoTimestamp(maxTreeEndedAt, rec.timestamp);
          }
          stagedRecords.push(rec);
        }
      }
    }

    if (!fallbackToSnapshot && nextRootCursor !== null) {
      if (metrics) {
        metrics.sourceBytesRead += incMetrics.sourceBytesRead;
        metrics.suffixBytesRead += incMetrics.suffixBytesRead;
        metrics.jsonLinesParsed += incMetrics.jsonLinesParsed;
        metrics.plan = sawVerifiedPlan
          ? 'verified-append'
          : sawCoopPlan
            ? 'cooperative-append'
            : sawNewMemberSnapshot
              ? (readMode === 'strict' ? 'verified-append' : 'cooperative-append')
              : 'noop';
      }

      const hasAnyOutput = stagedRecords.length > 0 || subagentsById.size > 0 || rootSessionRec !== null;
      if (!hasAnyOutput && !anyMemberCursorChanged) {
        return _cursor;
      }

      for (const rec of stagedRecords) {
        if (metrics) metrics.emittedRecords++;
        yield rec;
      }
      for (const subRec of subagentsById.values()) {
        if (metrics) metrics.emittedRecords++;
        yield applyKnownChildSubagentMeta(subRec);
      }
      if (rootSessionRec !== null) {
        const deltaCount = Math.max(0, rootSessionRec.message_count - priorRootMessageCount);
        if (metrics) metrics.emittedRecords++;
        yield {
          ...rootSessionRec,
          ended_at: mergeMaxIsoTimestamp(rootSessionRec.ended_at, maxTreeEndedAt),
          message_count: deltaCount,
          countMode: 'delta',
        };
      } else if (hasAnyOutput) {
        const synthSession = synthesizeDeltaSessionFromRootCursor(nextRootCursor);
        if (synthSession !== null) {
          if (metrics) metrics.emittedRecords++;
          yield {
            ...synthSession,
            ended_at: mergeMaxIsoTimestamp(synthSession.ended_at, maxTreeEndedAt),
          };
        }
      }

      for (const [mPath, { stat: beforeStat, continuity }] of parsedMemberStats) {
        let afterStat: CodexStats;
        try {
          afterStat = codexStatSync(mPath);
        } catch {
          if (continuity !== undefined) assertCodexContinuityToken(mPath, continuity, { revalidateFull: true }, limits);
          throw new RetryableSourceReadError(mPath, 'Codex rollout disappeared during streaming emit');
        }
        if (!sameStat(beforeStat, afterStat)) {
          if (continuity !== undefined) assertCodexContinuityToken(mPath, continuity, { revalidateFull: true }, limits);
          throw new RetryableSourceReadError(mPath, 'Codex rollout changed during streaming emit');
        }
      }

      if (!anyMemberCursorChanged && nextRootCursor === _cursor) {
        return _cursor;
      }

      return attachCodexTreeStateToRootCursor(nextRootCursor, {
        rootTreeV1: true,
        treeMembers: nextTreeMembers,
        treeSpawnDir: liveSpawnDir,
        pendingSpawnPaths: Object.fromEntries(pendingPaths),
      });
    }
    // If incremental attempt detected a member requiring snapshot fallback, add the probe read bytes to metrics.
    if (metrics) {
      metrics.sourceBytesRead += incMetrics.sourceBytesRead;
      metrics.suffixBytesRead += incMetrics.suffixBytesRead;
      metrics.jsonLinesParsed += incMetrics.jsonLinesParsed;
    }
  }

  // Full-tree snapshot path (initial cursor === null, marker backfill, guardian flip, ambiguity flip, or member rewrite).
  if (!keepsUnavailable) assertWholeTree();
  if (metrics) metrics.plan = 'snapshot';
  const shouldRetractRoot = !keepsUnavailable && (Boolean(sourceMeta.replaceSnapshot) || _cursor !== null);
  // Without the retraction, old rows stay wherever a file has no message on the same line
  // any more. So each file has to go on from what was read of its thread before. That can
  // have been in the other folder, where the cursor of this unit does not tell.
  const priorCursors = new Map<string, string[]>();
  if (keepsUnavailable) {
    for (const [path, cursor] of Object.entries(sourceMeta.storedCursors ?? {})) {
      const rawId = extractCachedCodexMemberInfo(path, cursor)?.rawId;
      if (rawId) priorCursors.set(rawId, [...priorCursors.get(rawId) ?? [], cursor]);
    }
  }
  let emittedRootRetract = false;
  const snapshotSubagentsById = new Map<string, SubagentRecord>();
  const snapshotMemberStats = new Map<string, { stat: CodexStats; continuity?: CodexVerifiedContinuityToken }>();
  let snapshotRootSession: SessionRecord | null = null;
  let snapshotRootCursor: string | null = null;
  const snapshotTreeMembers: Record<string, string> = {};
  const snapshotPendingPaths = new Map<string, CodexPendingSpawnPath>();
  let snapshotMaxEndedAt: string | null = null;

  const guardianRetractionIds: string[] = [];
  for (const gSpec of sourceMeta.guardianRetractions ?? []) {
    const gUnit: IndexUnit = {
      key: gSpec.path,
      sessionId: '',
      meta: {
        source: 'codex',
        guardian: true,
        threadRawId: gSpec.threadRawId ?? undefined,
        rootScope,
      },
    };
    const gMetrics = createCodexParseMetrics();
    const gGen = parseSingleCodexFile(gUnit, null, gMetrics, undefined, limits);
    let gStep = gGen.next();
    let blockedByProtected = false;
    while (!gStep.done) {
      if (gStep.value.kind === 'delete-session') {
        if (sourceMeta.protectedThreadIds?.has(gStep.value.sessionId)) {
          blockedByProtected = true;
        } else {
          guardianRetractionIds.push(gStep.value.sessionId);
        }
      }
      gStep = gGen.next();
    }
    if (metrics) {
      metrics.sourceBytesRead += gMetrics.sourceBytesRead;
      metrics.suffixBytesRead += gMetrics.suffixBytesRead;
      metrics.jsonLinesParsed += gMetrics.jsonLinesParsed;
    }
    if (!blockedByProtected && typeof gStep.value === 'string') {
      snapshotTreeMembers[normalize(gSpec.path)] = stripCodexStoreSuffix(gStep.value);
    }
  }

  for (let idx = 0; idx < members.length; idx++) {
    const member = members[idx]!;
    const isRoot = idx === 0;
    snapshotMemberStats.set(member.path, { stat: codexStatSync(member.path), continuity: member.verifiedContinuity });
    const memberMetrics = createCodexParseMetrics();
    const memberUnit: IndexUnit = {
      key: member.path,
      sessionId: unit.sessionId,
      meta: {
        source: 'codex',
        guardian: false,
        threadRawId: member.threadRawId,
        parentThreadId: member.parentThreadId,
        parentAgentId: member.parentAgentId,
        rootScope,
        readMode,
        spawnDirectory: liveSpawnDir,
        protectedThreadIds: sourceMeta.protectedThreadIds,
        ...(isRoot ? {
          indexedTitle: sourceMeta.indexedTitle,
          indexedUpdatedAt: sourceMeta.indexedUpdatedAt,
          sessionIndexChanged: sourceMeta.sessionIndexChanged,
        } : {}),
        ...(member.verifiedDeviceShift ? {
          verifiedDeviceShift: true,
          verifiedContinuity: member.verifiedContinuity,
        } : {}),
        ...(member.identityOnly ? {
          identityOnly: true,
          identityStat: member.identityStat,
        } : {}),
        onPendingSpawnPath: (dirKey: string, entry: CodexPendingSpawnPath) => {
          if (snapshotPendingPaths.size < CODEX_MAX_OPEN_CALLS) {
            snapshotPendingPaths.set(dirKey, entry);
          }
        },
      },
    };
    const gen = parseSingleCodexFile(memberUnit, null, memberMetrics, isRoot ? testHooks : undefined, limits);
    let step: IteratorResult<TranscriptRecord, Cursor>;
    try {
      step = gen.next();
      while (!step.done) {
        const rec = step.value;
        if (rec.kind === 'session') {
          snapshotRootSession = rec;
          snapshotMaxEndedAt = mergeMaxIsoTimestamp(snapshotMaxEndedAt, rec.ended_at);
        } else if (rec.kind === 'subagent') {
          snapshotSubagentsById.set(rec.agent_id, mergeCodexSubagentRecord(snapshotSubagentsById.get(rec.agent_id), rec));
        } else if (rec.kind !== 'delete-session') {
          if ((rec.kind === 'message' || rec.kind === 'summary') && rec.timestamp) {
            snapshotMaxEndedAt = mergeMaxIsoTimestamp(snapshotMaxEndedAt, rec.timestamp);
          }
          if (!emittedRootRetract) {
            emittedRootRetract = true;
            if (shouldRetractRoot) {
              if (metrics) metrics.emittedRecords++;
              yield { kind: 'delete-session', sessionId: unit.sessionId };
            }
            for (const gId of guardianRetractionIds) {
              if (metrics) metrics.emittedRecords++;
              yield { kind: 'delete-session', sessionId: gId };
            }
          }
          if (metrics) metrics.emittedRecords++;
          yield rec;
        }
        step = gen.next();
      }
    } finally {
      if (metrics) {
        metrics.sourceBytesRead += memberMetrics.sourceBytesRead;
        metrics.suffixBytesRead += memberMetrics.suffixBytesRead;
        metrics.jsonLinesParsed += memberMetrics.jsonLinesParsed;
      }
    }
    if (step.value === null) return _cursor;
    for (const prior of priorCursors.get(member.threadRawId) ?? []) {
      // Codex does not change a compressed file, so there the number of lines has to do.
      if (codexCursorLines(step.value) < codexCursorLines(prior)
        || codexFileContinues(member.path, prior, limits) === false) assertWholeTree();
    }
    if (isRoot) {
      snapshotRootCursor = step.value;
    } else {
      const childDecoded = decodeCodexCursor(step.value);
      if (childDecoded?.endedAt) {
        snapshotMaxEndedAt = mergeMaxIsoTimestamp(snapshotMaxEndedAt, childDecoded.endedAt);
      }
      snapshotTreeMembers[normalize(member.path)] = stripCodexStoreSuffix(step.value);
    }
  }

  if (snapshotRootCursor === null) return _cursor;
  for (const { path, cursor } of unavailableMembers) snapshotTreeMembers[normalize(path)] = stripCodexStoreSuffix(cursor);

  if (!emittedRootRetract && snapshotRootSession !== null) {
    if (shouldRetractRoot) {
      if (metrics) metrics.emittedRecords++;
      yield { kind: 'delete-session', sessionId: unit.sessionId };
    }
    for (const gId of guardianRetractionIds) {
      if (metrics) metrics.emittedRecords++;
      yield { kind: 'delete-session', sessionId: gId };
    }
  }
  for (const subRec of snapshotSubagentsById.values()) {
    if (metrics) metrics.emittedRecords++;
    yield applyKnownChildSubagentMeta(subRec);
  }
  if (snapshotRootSession !== null) {
    if (metrics) metrics.emittedRecords++;
    yield {
      ...snapshotRootSession,
      ended_at: mergeMaxIsoTimestamp(snapshotRootSession.ended_at, snapshotMaxEndedAt),
      countMode: 'total',
    };
  }

  for (const [mPath, { stat: beforeStat, continuity }] of snapshotMemberStats) {
    let afterStat: CodexStats;
    try {
      afterStat = codexStatSync(mPath);
    } catch {
      if (continuity !== undefined) assertCodexContinuityToken(mPath, continuity, { revalidateFull: true }, limits);
      throw new RetryableSourceReadError(mPath, 'Codex rollout disappeared during streaming emit');
    }
    if (!sameStat(beforeStat, afterStat)) {
      if (continuity !== undefined) assertCodexContinuityToken(mPath, continuity, { revalidateFull: true }, limits);
      throw new RetryableSourceReadError(mPath, 'Codex rollout changed during streaming emit');
    }
  }

  // A parse without the previous cursor, as remote sync does it, would lose the proof.
  // The next pass would then compare the copies and replace the whole session again.
  if (sourceMeta.duplicateProof !== undefined) {
    snapshotRootCursor = withCodexDuplicateProof(snapshotRootCursor, unit.key, sourceMeta.duplicateProof);
  }
  return attachCodexTreeStateToRootCursor(snapshotRootCursor, {
    rootTreeV1: true,
    treeMembers: snapshotTreeMembers,
    treeSpawnDir: liveSpawnDir,
    pendingSpawnPaths: Object.fromEntries(snapshotPendingPaths),
  });
}

function* parseSingleCodexFile(
  unit: IndexUnit,
  _cursor: Cursor,
  metrics?: CodexParseMetrics,
  testHooks?: CodexParseTestHooks,
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): Generator<TranscriptRecord, Cursor> {
  if (parseCodexStore(_cursor).status === 'invalid') {
    throw new RetryableSourceReadError(unit.key, 'Codex store checkpoint is invalid');
  }
  const stat = codexStatSync(unit.key);
  const compressed = isCodexCompressedPath(unit.key);
  const sourceMeta = unit.meta as {
    guardian?: boolean;
    sessionIndexChanged?: boolean;
    forceSnapshot?: boolean;
    replaceSnapshot?: boolean;
    rootScope?: string | null;
    verifiedDeviceShift?: boolean;
    verifiedContinuity?: CodexVerifiedContinuityToken;
    protectedThreadIds?: ReadonlySet<string>;
    spawnDirectory?: Readonly<Record<string, string | null>>;
    historicalAliases?: { sessionId?: string; cursor: string; path: string; verifiedDeviceShift?: boolean }[];
    duplicateEvidence?: { paths: string[]; digest: string; stats: CodexStats[] };
    duplicateRoot?: boolean;
    identityOnly?: boolean;
    identityStat?: CodexStats;
    [key: string]: unknown;
  } | undefined;
  const verifiedContinuity = sourceMeta?.verifiedContinuity;
  if (verifiedContinuity !== undefined) {
    assertCodexContinuityToken(unit.key, verifiedContinuity, {
      revalidateFull: Boolean(sourceMeta?.forceSnapshot || compressed || _cursor === null),
    }, limits);
  }
  const rootScope = typeof sourceMeta?.rootScope === 'string' && sourceMeta.rootScope.length > 0
    ? sourceMeta.rootScope
    : null;
  if (!compressed && sourceMeta?.metadataOnly) {
    const prior = decodeCodexCursor(_cursor);
    if (prior === null || !trustedCursorIdentity(prior) || codexParentThreadId(prior.meta)
      || prior.threadRawId !== codexRawId(prior.meta.id) || prior.sourceInode !== prior.inode
      || codexDbId(prior.threadRawId, rootScope) !== unit.sessionId
      || codexCursorSignatureDiffers(_cursor!, unit.key, rootScope)) {
      throw new RetryableSourceReadError(unit.key, 'Codex source changed during metadata refresh');
    }
    const indexed = sourceMeta as { indexedTitle?: string; indexedUpdatedAt?: string | null };
    const updatedAt = normalizeTranscriptTimestamp(indexed.indexedUpdatedAt);
    const endedAt = updatedAt && (!prior.endedAt || updatedAt > prior.endedAt) ? updatedAt : prior.endedAt;
    yield {
      kind: 'session', id: unit.sessionId, title: prior.threadTitle ?? indexed.indexedTitle ?? null,
      project: projectSlugFromPath(normalizeObservedCwd(prior.meta.cwd)),
      started_at: prior.startedAt, ended_at: endedAt, git_branch: prior.gitBranch,
      version: prior.version, message_count: 0, countMode: 'delta', jsonl_path: unit.key, source: 'codex',
    };
    return _cursor;
  }
  if (sourceMeta?.identityOnly && !sourceMeta.forceSnapshot) {
    if (sourceMeta.identityStat === undefined || !sameStat(sourceMeta.identityStat, stat)) {
      throw new RetryableSourceReadError(unit.key, 'Legacy Codex archive changed during identity verification');
    }
    const fresh = parse({ ...unit, meta: { ...sourceMeta, identityOnly: false } }, null, metrics, testHooks, limits);
    const records: TranscriptRecord[] = [];
    let step = fresh.next();
    while (!step.done) { records.push(step.value); step = fresh.next(); }
    const meta = decodeCodexZstMeta(step.value);
    const expectedRawId = sourceMeta.threadRawId;
    const expectedParent = sourceMeta.parentThreadId ?? null;
    const identityMatches = sourceMeta.guardian
      ? meta?.kind === 'guardian'
      : meta?.kind === 'empty' && expectedRawId === null
        || (meta?.kind === 'root' || meta?.kind === 'child')
        && meta.threadRawId === expectedRawId
        && (meta.kind === 'child' ? meta.parentThreadId : null) === expectedParent;
    if (!identityMatches || !sameStat(sourceMeta.identityStat, codexStatSync(unit.key))) {
      throw new RetryableSourceReadError(unit.key, 'Legacy Codex archive identity changed during verification');
    }
    if (sourceMeta.sessionIndexChanged && meta?.kind === 'root') {
      for (const record of records) {
        if (record.kind === 'session') yield { ...record, message_count: 0, countMode: 'delta' };
      }
    }
    return step.value;
  }
  if (sourceMeta?.forceSnapshot) {
    const evidence = sourceMeta.duplicateEvidence;
    const verifyDuplicates = () => {
      if (evidence === undefined) return;
      for (const [index, path] of evidence.paths.entries()) {
        if (!sameStat(evidence.stats[index]!, codexStatSync(path))) {
          throw new RetryableSourceReadError(path, 'Codex duplicate root changed during family publication');
        }
      }
    };
    verifyDuplicates();
    // A null fresh cursor can mean a torn/unstable source, not an empty
    // contribution. Stage and validate the whole snapshot before publishing
    // anything; otherwise root retraction could commit without its child.
    if (sourceMeta.historicalAliases?.some(({ sessionId: aliasSessionId, cursor, path, verifiedDeviceShift }) => {
      const aliasRoot = deriveCodexRootFromSessionPath(path);
      if (aliasRoot === null || tryRealpath(path) !== path) return true;
      const continuity = withCodexFingerprintLimits(limits, () =>
        verifyCodexMemberContinuity(path, cursor, aliasSessionId ?? null, rootScope, {
          rootDir: aliasRoot,
          allowDeviceShift: verifiedDeviceShift === true,
        }),
      );
      return continuity.status === 'mismatch';
    })) {
      throw new RetryableSourceReadError(unit.key, 'Codex alias no longer matches its historical source');
    }
    const freshUnit = { ...unit, meta: { ...sourceMeta, forceSnapshot: false, replaceSnapshot: false } };
    const innerMetrics = metrics ? createCodexParseMetrics() : undefined;
    const fresh = parse(freshUnit, null, innerMetrics, testHooks, limits);
    const records: TranscriptRecord[] = [];
    let step: IteratorResult<TranscriptRecord, string | null>;
    try {
      step = fresh.next();
      while (!step.done) { records.push(step.value); step = fresh.next(); }
    } finally {
      if (metrics && innerMetrics) {
        metrics.sourceBytesRead += innerMetrics.sourceBytesRead;
        metrics.suffixBytesRead += innerMetrics.suffixBytesRead;
        metrics.jsonLinesParsed += innerMetrics.jsonLinesParsed;
        metrics.plan = innerMetrics.plan;
      }
    }
    const childId = sourceMeta.parentThreadId ? codexDbId(sourceMeta.threadRawId, rootScope) : null;
    const identified = sourceMeta.replaceSnapshot || sourceMeta.duplicateRoot
      ? records.some(record => record.kind === 'session' && record.id === unit.sessionId)
      : childId !== null && records.some(record =>
        (record.kind === 'subagent' && record.agent_id === childId && record.session_id === unit.sessionId)
        || (record.kind === 'delete-session' && record.sessionId === childId));
    if (verifiedContinuity?.archiveStat) {
      assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
    }
    if (step.value === null || !identified) {
      throw new RetryableSourceReadError(unit.key, 'Archive contributor did not produce a complete stable snapshot');
    }
    verifyDuplicates();
    if (sourceMeta.replaceSnapshot) {
      if (metrics) metrics.emittedRecords++;
      yield { kind: 'delete-session', sessionId: unit.sessionId };
    }
    if (!sourceMeta.duplicateRoot) {
      for (const record of records) {
        if (metrics) metrics.emittedRecords++;
        yield record;
      }
    }
    verifyDuplicates();
    if (evidence !== undefined && (sourceMeta.replaceSnapshot || sourceMeta.duplicateRoot)) {
      return withCodexDuplicateProof(step.value, unit.key, {
        paths: evidence.paths, digest: evidence.digest, signatures: evidence.stats.map(codexDuplicateStatSignature),
      });
    }
    return step.value;
  }
  if (compressed && !sourceMeta?.guardian && _cursor !== null
    && (sourceMeta?.metadataOnly || !codexCursorSignatureDiffers(_cursor, unit.key, rootScope))) {
    if (sourceMeta?.metadataOnly && codexCursorSignatureDiffers(_cursor, unit.key, rootScope)) {
      throw new RetryableSourceReadError(unit.key, 'Codex archive changed during metadata refresh');
    }
    if (sourceMeta?.sessionIndexChanged) {
      const zstMeta = decodeCodexZstMeta(_cursor);
      if (zstMeta !== null) {
        if (zstMeta.kind !== 'root') return _cursor;
        const rawIndexedMeta = unit.meta as { indexedTitle?: string; indexedUpdatedAt?: string | null } | undefined;
        const indexedUpdatedAt = normalizeTranscriptTimestamp(rawIndexedMeta?.indexedUpdatedAt);
        const endedAt = indexedUpdatedAt && (!zstMeta.endedAt || indexedUpdatedAt > zstMeta.endedAt)
          ? indexedUpdatedAt
          : zstMeta.endedAt;
        yield {
          kind: 'session',
          id: codexDbId(zstMeta.threadRawId, rootScope) as string,
          title: zstMeta.threadTitle ?? rawIndexedMeta?.indexedTitle ?? null,
          project: zstMeta.project,
          started_at: zstMeta.startedAt,
          ended_at: endedAt,
          git_branch: zstMeta.gitBranch,
          version: zstMeta.version,
          message_count: 0,
          countMode: 'delta',
          jsonl_path: unit.key,
          source: 'codex',
        };
        return _cursor;
      }
      // Legacy codex-zst-v2 cursor without embedded metadata: fall back to a
      // fresh snapshot for native-title precedence and bounds, publishing only
      // its root aggregate so unchanged child contributions stay intact.
      for (const record of parse(unit, null, metrics, testHooks, limits)) {
        if (record.kind === 'session') {
          yield { ...record, message_count: 0, countMode: 'delta' };
        }
      }
      return _cursor;
    }
    if (metrics) metrics.plan = 'noop';
    return _cursor;
  }
  const prior = compressed ? null : decodeCodexCursor(_cursor);

  const readSourceLines = (
    callback: (line: string, terminated: boolean, endOffset?: number) => boolean | void,
    options: NonNullable<Parameters<typeof readLines>[2]> = {},
  ): void => {
    if (compressed) {
      if ((options.start ?? 0) !== 0) {
        throw new Error('Compressed Codex rollout cannot resume at a byte offset');
      }
      // Each pass opens the path again; a pass that lands on another inode would
      // publish one archive's records under the other's cursor.
      readZstdLines(unit.key, callback, {
        verifyFd: (identity) => {
          if (!sameDescriptor(identity, stat)) {
            throw new RetryableSourceReadError(unit.key, 'Codex rollout changed before it could be read');
          }
        },
        onBytesRead: options.onBytesRead,
      });
      return;
    }
    readLines(unit.key, callback, options);
  };

  const readMode = unit.meta && typeof unit.meta === 'object' && 'readMode' in unit.meta
    && (unit.meta as { readMode?: unknown }).readMode === 'strict'
    ? 'strict'
    : 'normal';
  // Discovery has already classified this source as a guardian. That is an
  // explicit source invalidation, not an append: force a complete scan so the
  // canonical guardian retraction can remove this child contribution.
  const guardianInvalidation = unit.meta && typeof unit.meta === 'object'
    && (unit.meta as { guardian?: unknown }).guardian === true;
  // The cooperative path deliberately trusts Codex's normal append-only writer:
  // same device/inode, a complete-line checkpoint, and monotonic growth let us
  // seek to the suffix without reading the old prefix. Any failed gate falls
  // through to #148's fingerprinted verification/snapshot behavior.
  const cooperativeCandidate = !compressed && !guardianInvalidation && readMode === 'normal'
    && prior !== null
    && trustedCursorIdentity(prior)
    && (prior.rootScope ?? null) === rootScope
    && usableSourceIdentity(stat)
    && prior.completeLineOffset !== undefined
    && prior.sourceSize !== undefined
    && prior.dev !== undefined
    && prior.sourceInode !== undefined
    && prior.stateComplete !== false
    && prior.threadRawId === codexRawId(prior.meta.id)
    && prior.dev === stat.devExact
    && prior.sourceInode === stat.inoExact
    && prior.inode === stat.inoExact
    && (prior.sourceBirthtimeNs === undefined || prior.sourceBirthtimeNs === stat.birthtimeNsExact)
    && prior.terminated
    && prior.completeLineOffset === prior.size
    && prior.sourceSize === prior.size
    && stat.size >= prior.completeLineOffset;
  // Growth is the normal append signal; ctime necessarily changes when bytes
  // are appended. For same-size sources, require the unchanged ctime before
  // treating the file as a no-op, otherwise let fingerprinting detect rewrites.
  const sameCheckpoint = !compressed && !guardianInvalidation && cooperativeCandidate && stat.size === prior.size;
  const rawIndexedMeta = unit.meta as { indexedTitle?: string; indexedUpdatedAt?: string | null } | undefined;
  const indexedMeta = rawIndexedMeta && {
    ...rawIndexedMeta, indexedUpdatedAt: normalizeTranscriptTimestamp(rawIndexedMeta.indexedUpdatedAt),
  };
  // Session-index metadata is independent of the source read plan. Strict
  // mode and unsupported file identities still need the aggregate patch
  // after fingerprint verification, even though they cannot use the noop path.
  const metadataChanged = prior !== null && (
    prior.indexedTitle !== indexedMeta?.indexedTitle
    || prior.indexedUpdatedAt !== (indexedMeta?.indexedUpdatedAt ?? undefined)
  );
  if (sameCheckpoint && stat.ctimeMs === prior.ctimeMs) {
    if (!metadataChanged) {
      if (metrics) metrics.plan = 'noop';
      return _cursor;
    }
    const parentRawId = codexParentThreadId(prior.meta);
    // A child has no independent session aggregate to patch. It must be
    // re-planned with the parent projection rather than replace its parent.
    if (parentRawId) return _cursor;
    const endedAt = indexedMeta?.indexedUpdatedAt && (!prior.endedAt || indexedMeta.indexedUpdatedAt > prior.endedAt)
      ? indexedMeta.indexedUpdatedAt
      : prior.endedAt;
    yield {
      kind: 'session', id: codexDbId(prior.threadRawId, rootScope) as string,
      title: prior.threadTitle ?? indexedMeta?.indexedTitle ?? null,
      project: projectSlugFromPath(normalizeObservedCwd(prior.meta.cwd)),
      started_at: prior.startedAt, ended_at: endedAt, git_branch: prior.gitBranch,
      version: prior.version, message_count: prior.messageCount, countMode: 'total',
      jsonl_path: unit.key, source: 'codex',
    };
    const { mtimeMs: _mtimeMs, lineCount, size, ctimeMs: _ctimeMs, inode: _inode, ...state } = prior;
    return encodeCodexCursor(stat, lineCount, size, {
      ...state,
      indexedTitle: indexedMeta?.indexedTitle,
      indexedUpdatedAt: indexedMeta?.indexedUpdatedAt ?? undefined,
      endedAt,
    });
  }
  const cooperativeAppend = !compressed && cooperativeCandidate
    && prior.tokenStepV1 === true
    && prior.forkedSubagentV1 === true
    && (!codexParentThreadId(prior.meta) || prior.subagentTaskV1 === true)
    && stat.size > prior.size;
  const allowParseDeviceShift = sourceMeta?.verifiedDeviceShift === true || verifiedContinuity !== undefined;
  const verifiedBirthOrMetadataCompatible = prior === null
    ? false
    : prior.sourceBirthtimeNs !== undefined
      ? (usableBirthtimeNs(stat.birthtimeNsExact)
        && BigInt(stat.birthtimeNsExact) <= BigInt(prior.sourceBirthtimeNs))
      : !allowParseDeviceShift
        || (stat.ctimeMs === prior.ctimeMs && stat.mtimeMs === prior.mtimeMs
          && stat.size === (prior.sourceSize ?? prior.size))
        || (stat.birthtimeMs > 0 && stat.birthtimeMs <= prior.ctimeMs);
  const verifiedCandidate = !compressed && !guardianInvalidation && prior !== null
    && trustedCursorIdentity(prior)
    && (prior.rootScope ?? null) === rootScope
    && prior.verifiedPrefix === true
    && prior.threadRawId === codexRawId(prior.meta.id)
    && (allowParseDeviceShift || prior.dev === stat.devExact)
    && prior.sourceInode === stat.inoExact
    && prior.inode === stat.inoExact
    && verifiedBirthOrMetadataCompatible
    && prior.terminated
    && prior.stateComplete !== false
    && prior.tokenStepV1 === true
    && prior.forkedSubagentV1 === true
    && (!codexParentThreadId(prior.meta) || prior.subagentTaskV1 === true)
    && prior.completeLineOffset !== undefined
    && prior.completeLineOffset === prior.size;
  const maxFingerprintBytes = limits.maxChunks * limits.chunkBytes;
  // If the snapshot has already been selected, hash the bytes as the scan reads
  // them. An append candidate still needs verification before seeking past the prefix.
  let scanFingerprint = !compressed && !cooperativeAppend && !verifiedCandidate
    ? createCodexFingerprint(stat.size, prior, limits)
    : null;
  const fingerprint = compressed
    ? { chunkHashes: [], prefixMatches: false, bytesRead: stat.size, complete: false }
    : cooperativeAppend
      ? {
        chunkHashes: prior!.chunkHashes,
        prefixMatches: false,
        bytesRead: 0,
        complete: stat.size <= maxFingerprintBytes,
      }
      : scanFingerprint === null
        ? fingerprintCodexFile(unit.key, stat.size, prior, metrics, { stopOnMismatch: true }, limits)
        : null;
  if (fingerprint !== null) {
    const afterFingerprint = codexStatSync(unit.key);
    const shortRead = !cooperativeAppend && fingerprint.prefixMatches && fingerprint.bytesRead !== stat.size;
    if (shortRead || !sameStat(stat, afterFingerprint)
      || (cooperativeAppend && !sameSource(stat, afterFingerprint))) {
      if (verifiedContinuity !== undefined) {
        assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
      }
      return _cursor;
    }
  }
  const appendCandidate = cooperativeAppend || (verifiedCandidate && fingerprint?.prefixMatches === true);
  if (!appendCandidate && scanFingerprint === null && !compressed) {
    // Prefix verification failed and exited early; hash the full snapshot in the single scan pass.
    scanFingerprint = createCodexFingerprint(stat.size, null, limits);
  }
  if (verifiedContinuity !== undefined && !appendCandidate) {
    assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
  }
  const eventMessageKeys = new Set<string>();
  const scannedResponseToolCallIds = new Set<string>();
  const appendedEventMessageKeys = new Set<string>();
  const appendedUserPromptKeys = new Set<string>();
  const appendedResponseMessageKeys = new Set<string>();
  let metaRecord: { lineNum: number; obj: any } | null = !appendCandidate
    ? null
    : { lineNum: 1, obj: { timestamp: prior.startedAt, payload: prior.meta } };
  let sawAutoReviewModel = false;
  let sawUserMessageEvent = false;
  interface StagedReasoning {
    readonly text: string | null;
    readonly digest: string | null;
  }
  let stagedSnapshot: { line: number; obj: Record<string, any>; reasoning?: StagedReasoning }[] | null =
    scanFingerprint === null ? null : [];
  let stagedBytes = 0;
  type SnapshotTokenTimelineEntry =
    | { kind: 'turn-context' }
    | { kind: 'turn-aborted' }
    | { kind: 'task-complete' }
    | { kind: 'event-user' }
    | { kind: 'response-user'; key: string }
    | { kind: 'event-assistant'; line: number }
    | { kind: 'response-assistant'; line: number; key: string }
    | { kind: 'event-fallback'; line: number }
    | { kind: 'response-thinking'; line: number; key: string }
    | { kind: 'tool-call'; line: number }
    | { kind: 'silent-reasoning'; line: number }
    | { kind: 'token'; usage: CodexStepUsage };
  let scanTokenTimeline = null as SnapshotTokenTimelineEntry[] | null;
  const scan = (start: number, collectAppendedResponses: boolean, onChunk?: (chunk: Buffer) => void): {
    lineCount: number; completeLineCount: number; completeLineOffset: number; terminated: boolean;
  } => {
    let scannedLineNum = start === 0 ? 0 : (appendCandidate ? prior!.lineCount : 0);
    let scannedCompleteLineCount = start === 0 ? 0 : (appendCandidate ? prior!.lineCount : 0);
    let scannedCompleteLineOffset = start === 0 ? 0 : (appendCandidate ? prior!.completeLineOffset! : 0);
    let scannedTerminated = start === 0 ? true : (appendCandidate ? prior!.terminated : true);
    let timeline = null as SnapshotTokenTimelineEntry[] | null;
    if (start === 0) timeline = [];
    scanTokenTimeline = timeline;
    const pushTimeline = (entry: SnapshotTokenTimelineEntry): void => {
      if (timeline === null) return;
      if (
        (entry.kind === 'turn-context' || entry.kind === 'event-user')
        && timeline.length > 0
        && timeline[timeline.length - 1]!.kind === entry.kind
      ) {
        return;
      }
      if (entry.kind === 'token' && timeline.length > 0) {
        const last = timeline[timeline.length - 1]!;
        if (last.kind === 'token' && last.usage.totalSignature === null && entry.usage.totalSignature === null) {
          last.usage = entry.usage;
          return;
        }
      }
      if (entry.kind === 'response-assistant' && timeline.length > 0) {
        const last = timeline[timeline.length - 1]!;
        if (last.kind === 'response-assistant' && last.key === entry.key) {
          last.line = entry.line;
          return;
        }
      }
      timeline.push(entry);
      if (timeline.length > CODEX_MAX_TOKEN_TIMELINE_ENTRIES) {
        timeline.length = 0;
        timeline = null;
        scanTokenTimeline = null;
      }
    };
    readSourceLines((line: string, lineTerminated: boolean, endOffset?: number) => {
      scannedTerminated = lineTerminated;
      if (!lineTerminated) return;
      scannedLineNum++;
      scannedCompleteLineCount++;
      if (endOffset !== undefined) scannedCompleteLineOffset = endOffset;
      // Count every newline-terminated line before parsing so skipping a torn
      // line preserves non-empty line numbers for UUIDs and raw(). An
      // append-only Codex rollout never rewrites bytes before '\n' (and Codex
      // itself skips unparseable lines on load); unterminated tails stay
      // uncommitted above.
      let obj: unknown;
      try {
        obj = JSON.parse(line);
        if (metrics) metrics.jsonLinesParsed++;
      } catch {
        return;
      }
      if (!isRecord(obj)) return;
      if (metaRecord === null && obj.type === 'session_meta' && obj.payload?.id) {
        metaRecord = { lineNum: scannedLineNum, obj };
      }
      sawAutoReviewModel ||= obj.payload?.model === 'codex-auto-review'
        || obj.model === 'codex-auto-review';
      const payload = obj.payload || {};
      const inheritedChildLine = metaRecord !== null
        && codexParentThreadId(metaRecord.obj.payload) !== null
        && obj.metadata?.inherited_user_message === true;
      if (obj.type === 'turn_context') {
        if (timeline !== null) pushTimeline({ kind: 'turn-context' });
      } else if (obj.type === 'event_msg') {
        if (!inheritedChildLine) {
          sawUserMessageEvent ||= payload.type === 'user_message';
          if (payload.type === 'user_message' || payload.type === 'agent_message') {
            const text = codexEventText(payload);
            if (text !== null) {
              const key = visibleMessageDigest(payload.type === 'user_message' ? 'user' : 'assistant', text);
              eventMessageKeys.add(key);
              if (timeline !== null) {
                if (payload.type === 'agent_message') pushTimeline({ kind: 'event-assistant', line: scannedLineNum });
                else pushTimeline({ kind: 'event-user' });
              }
              if (collectAppendedResponses) {
                appendedEventMessageKeys.add(key);
                if (payload.type === 'user_message') appendedUserPromptKeys.add(visibleMessageDigest('user-prompt', text));
              }
            }
          } else if (payload.type === 'agent_reasoning') {
            const text = codexEventText(payload);
            if (text !== null) {
              const key = visibleMessageDigest('thinking', text);
              eventMessageKeys.add(key);
              if (timeline !== null) pushTimeline({ kind: 'event-fallback', line: scannedLineNum });
              if (collectAppendedResponses) appendedEventMessageKeys.add(key);
            }
          } else if (timeline !== null && payload.type === 'collab_agent_spawn_end' && payload.call_id && payload.new_thread_id) {
            if (typeof payload.call_id !== 'string' || !scannedResponseToolCallIds.has(payload.call_id)) {
              pushTimeline({ kind: 'event-fallback', line: scannedLineNum });
            }
          } else if (timeline !== null && payload.type === 'turn_aborted') {
            pushTimeline({ kind: 'turn-aborted' });
          } else if (timeline !== null && payload.type === 'task_complete') {
            pushTimeline({ kind: 'task-complete' });
          } else if (timeline !== null && payload.type === 'token_count') {
            const usage = codexUsage(payload);
            if (usage.inputTokens != null || usage.outputTokens != null || usage.totalSignature !== null) {
              pushTimeline({ kind: 'token', usage });
            }
          }
        }
      } else if (obj.type === 'response_item' && isProjectedResponseMessage(payload)) {
        const text = codexMessagePayloadText(payload);
        if (text !== null) {
          const role = payload.role || 'assistant';
          if (timeline !== null && !inheritedChildLine) {
            try {
              const key = visibleMessageDigest(role, text);
              if (role === 'user') {
                pushTimeline({ kind: 'response-user', key });
              } else {
                pushTimeline({ kind: 'response-assistant', line: scannedLineNum, key });
              }
            } catch {
              // Defer malformed non-coercible role errors to emit so guardian retractions still succeed.
            }
          }
          if (collectAppendedResponses && !inheritedChildLine) {
            try {
              appendedResponseMessageKeys.add(visibleMessageDigest(role, text));
            } catch {
              // Defer malformed non-coercible role errors to emit.
            }
          }
        }
      } else if (obj.type === 'response_item' && payload.type === 'agent_message') {
        if (timeline !== null && !inheritedChildLine) pushTimeline({ kind: 'event-user' });
      } else if (obj.type === 'response_item' && payload.type === 'reasoning') {
        const text = codexReasoningText(payload);
        if (text !== null) {
          const key = visibleMessageDigest('thinking', text);
          if (timeline !== null && !inheritedChildLine) pushTimeline({ kind: 'response-thinking', line: scannedLineNum, key });
          if (collectAppendedResponses && !inheritedChildLine) appendedResponseMessageKeys.add(key);
        } else if (timeline !== null && !inheritedChildLine) {
          pushTimeline({ kind: 'silent-reasoning', line: scannedLineNum });
        }
      } else if (obj.type === 'response_item' && CODEX_TOOL_CALL_TYPES.includes(payload.type) && payload.call_id) {
        if (typeof payload.call_id === 'string') scannedResponseToolCallIds.add(payload.call_id);
        if (timeline !== null && !inheritedChildLine) {
          pushTimeline({ kind: 'tool-call', line: scannedLineNum });
        }
      }
      if (stagedSnapshot === null || !isRecord(obj)) return;
      const resultType = obj.type === 'response_item' ? CODEX_TOOL_RESULT_TYPES.find(type => type === payload.type) : undefined;
      const isReasoningItem = obj.type === 'response_item' && payload.type === 'reasoning';
      const isAgentMessageItem = obj.type === 'response_item' && payload.type === 'agent_message';
      if (obj.type !== 'session_meta' && obj.type !== 'turn_context'
        && obj.type !== 'compacted'
        && !(obj.type === 'event_msg' && CODEX_PROJECTED_EVENT_TYPES.includes(payload.type))
        && !(obj.type === 'response_item' && (resultType !== undefined || isReasoningItem || isAgentMessageItem || isProjectedResponseMessage(payload)
          || CODEX_TOOL_CALL_TYPES.includes(payload.type)))) return;

      const copy = (text: string) => Buffer.from(text, 'utf16le').toString('utf16le');
      let stagedRecord = obj;
      let stagedReasoning: StagedReasoning | undefined;
      let estimatedBytes = 256 + line.length * 2;
      const inheritedMeta = obj.metadata?.inherited_user_message === true
        ? { metadata: { inherited_user_message: true } }
        : {};
      if (obj.type === 'compacted') {
        // Stage only the plaintext summary; never retain replacement_history or
        // encrypted_content blobs. Non-string timestamps stay absent so the
        // projector normalizes staged and unstaged records identically.
        if (typeof payload.message !== 'string') return;
        const messageText = copy(trunc(payload.message));
        const timestamp = typeof obj.timestamp === 'string' ? copy(obj.timestamp) : undefined;
        const ownerThreadId = checkpointThreadIdOf(payload);
        stagedRecord = {
          type: 'compacted',
          timestamp,
          ordinal: typeof obj.ordinal === 'number' ? obj.ordinal : undefined,
          payload: {
            message: messageText,
            ...(ownerThreadId ? { resume_metadata: { dynamic_tools: { thread_id: copy(ownerThreadId) } } } : {}),
          },
        };
        estimatedBytes = 256 + ((timestamp?.length ?? 0) + messageText.length + (ownerThreadId?.length ?? 0)) * 2;
      } else if (isReasoningItem && (obj.timestamp === undefined || typeof obj.timestamp === 'string')) {
        // Drop large `encrypted_content` blobs from the snapshot staging buffer
        // while computing the dedup/Bloom digest on the full untruncated summary
        // and owning only the truncated UTF-16 summary text in memory.
        const rawSummary = codexReasoningText(payload);
        const digest = rawSummary === null ? null : copy(visibleMessageDigest('thinking', rawSummary));
        const summaryText = rawSummary === null ? null : copy(trunc(rawSummary));
        const timestamp = obj.timestamp === undefined ? undefined : copy(obj.timestamp);
        stagedRecord = {
          type: 'response_item',
          timestamp,
          ...inheritedMeta,
          payload: { type: 'reasoning' },
        };
        stagedReasoning = { text: summaryText, digest };
        estimatedBytes = 256 + ((timestamp?.length ?? 0) + (summaryText?.length ?? 0) + (digest?.length ?? 0)) * 2;
      } else if (isAgentMessageItem && (obj.timestamp === undefined || typeof obj.timestamp === 'string')) {
        // Drop large `encrypted_content` payloads from the snapshot staging buffer.
        const rawText = codexMessagePayloadText(payload);
        const messageText = rawText === null ? null : copy(trunc(rawText));
        const timestamp = obj.timestamp === undefined ? undefined : copy(obj.timestamp);
        stagedRecord = {
          type: 'response_item',
          timestamp,
          ...inheritedMeta,
          payload: {
            type: 'agent_message',
            content: messageText === null ? [] : [{ type: 'input_text', text: messageText }],
          },
        };
        estimatedBytes = 256 + ((timestamp?.length ?? 0) + (messageText?.length ?? 0)) * 2;
      } else if (resultType !== undefined && typeof payload.call_id === 'string' && payload.call_id
        && (obj.timestamp === undefined || typeof obj.timestamp === 'string')) {
        // V8 slices can retain the full line or result. Own the retained
        // strings in the staging buffer and preserve their UTF-16 code units.
        let content: string;
        try {
          content = copy(trunc(codexToolOutput(payload) || ''));
        } catch {
          // Let the normal projector apply its per-record error handling.
          stagedSnapshot = null;
          return;
        }
        const timestamp = obj.timestamp === undefined ? undefined : copy(obj.timestamp);
        const callId = copy(payload.call_id);
        stagedRecord = {
          type: 'response_item', timestamp,
          ...inheritedMeta,
          payload: { type: resultType, call_id: callId, is_error: Boolean(payload.is_error), output: content },
        };
        estimatedBytes = 256 + ((timestamp?.length ?? 0) + callId.length + content.length) * 2;
      }
      stagedBytes += estimatedBytes;
      if (stagedBytes > CODEX_SNAPSHOT_STAGING_BYTES) stagedSnapshot = null;
      else stagedSnapshot.push(stagedReasoning !== undefined
        ? { line: scannedLineNum, obj: stagedRecord, reasoning: stagedReasoning }
        : { line: scannedLineNum, obj: stagedRecord });
    }, {
      start,
      onChunk,
      onBytesRead: (bytes) => {
        if (metrics) {
          metrics.sourceBytesRead += bytes;
          if (start > 0) metrics.suffixBytesRead += bytes;
        }
      },
    });
    return {
      lineCount: scannedLineNum,
      completeLineCount: scannedCompleteLineCount,
      completeLineOffset: scannedCompleteLineOffset,
      terminated: scannedTerminated,
    };
  };
  testHooks?.beforeScan?.();
  let scanResult = scan(appendCandidate ? prior.size : 0, appendCandidate, scanFingerprint?.push);
  const checkpointFingerprint = scanFingerprint?.finish() ?? fingerprint;
  testHooks?.afterScan?.();
  const afterScan = codexStatSync(unit.key);
  // A read-time mutation is transient: keep the old cursor and let the next
  // build retry.
  if (checkpointFingerprint === null
    || (scanFingerprint !== null && checkpointFingerprint.bytesRead !== stat.size)
    || !sameStat(stat, afterScan)) {
    if (verifiedContinuity !== undefined) {
      assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
    }
    return _cursor;
  }
  const priorCompleteLineOffset = appendCandidate ? prior!.completeLineOffset! : null;
  if (priorCompleteLineOffset !== null && (afterScan.size < prior!.size || scanResult.completeLineOffset < priorCompleteLineOffset)) return _cursor;
  if (priorCompleteLineOffset !== null && scanResult.completeLineOffset === priorCompleteLineOffset) {
    // Bytes without a final newline are not a consumable append. Keep the old
    // cursor and emit no aggregate so the next pass re-reads that partial line.
    if (stat.size > prior!.size) return _cursor;
    // A same-size source whose prefix fingerprint just matched changed only
    // its stat timestamps (cp -p / rsync -a preserve mtime and size while
    // ctime necessarily changes). Returning the old cursor would never heal:
    // discovery keeps re-planning the unit and every build repeats the O(N)
    // fingerprint. The verified prefix justifies refreshing the cursor's
    // stat legs; a metadata-only change patches the aggregate exactly like
    // the unchanged-stat no-op path above.
    if (metrics) metrics.plan = 'verified-append';
    const prev = prior!;
    const { mtimeMs: _mtimeMs, lineCount, size, ctimeMs: _ctimeMs, inode: _inode, ...state } = prev;
    const parentRawId = metadataChanged ? codexParentThreadId(prev.meta) : null;
    if (metadataChanged && !parentRawId) {
      // A child has no independent session aggregate to patch (see above);
      // it still heals its stat legs so discovery stops re-planning it.
      const endedAt = indexedMeta?.indexedUpdatedAt && (!prev.endedAt || indexedMeta.indexedUpdatedAt > prev.endedAt)
        ? indexedMeta.indexedUpdatedAt
        : prev.endedAt;
      yield {
        kind: 'session', id: codexDbId(prev.threadRawId, rootScope) as string,
        title: prev.threadTitle ?? indexedMeta?.indexedTitle ?? null,
        project: projectSlugFromPath(normalizeObservedCwd(prev.meta.cwd)),
        started_at: prev.startedAt, ended_at: endedAt, git_branch: prev.gitBranch,
        version: prev.version, message_count: prev.messageCount, countMode: 'total',
        jsonl_path: unit.key, source: 'codex',
      };
      return encodeCodexCursor(stat, lineCount, size, {
        ...state,
        indexedTitle: indexedMeta?.indexedTitle,
        indexedUpdatedAt: indexedMeta?.indexedUpdatedAt ?? undefined,
        endedAt,
      });
    }
    return encodeCodexCursor(stat, lineCount, size, state);
  }
  const priorEventBloom = appendCandidate ? decodeBloom(prior.eventMessageBloom)! : emptyBloom();
  const priorResponseBloom = appendCandidate ? decodeBloom(prior.responseMessageBloom)! : emptyBloom();
  // Bloom filters have no false negatives. A possible cross-boundary duplicate
  // therefore falls back to the exact full replay; false positives cost time,
  // never rows. This keeps the cursor bounded without weakening deduplication.
  const possibleCrossBoundaryDuplicate = appendCandidate && (
    [...appendedEventMessageKeys].some(key => bloomMightContain(priorResponseBloom, key))
      || [...appendedResponseMessageKeys].some(key => bloomMightContain(priorEventBloom, key))
  );
  // Whether a user-role response item is the person's depends on whether the
  // thread records prompts as events at all. Rows emitted before the first
  // such event were judged without it, so its arrival replays the thread.
  const firstUserMessageEvent = appendCandidate && sawUserMessageEvent && prior.userMessageEvents !== true;
  // Multipart items use a separate digest domain in the bounded response bloom:
  // an eventual prompt event changes their labels, not their stored identities.
  const possiblePromptLabelChange = appendCandidate
    && [...appendedUserPromptKeys].some(key => bloomMightContain(priorResponseBloom, key));
  // A label-only replay updates existing rows in place. It has no obsolete
  // identities to retract, and deleting the shared session here would erase
  // unchanged child rollouts that discovery correctly did not schedule.
  const labelsOnlyReplay = (firstUserMessageEvent || possiblePromptLabelChange) && !possibleCrossBoundaryDuplicate;
  const fast = appendCandidate && !possibleCrossBoundaryDuplicate && !firstUserMessageEvent && !possiblePromptLabelChange;
  if (metrics) metrics.plan = fast
    ? (cooperativeAppend ? 'cooperative-append' : 'verified-append')
    : 'snapshot';
  if (appendCandidate && !fast) {
    eventMessageKeys.clear();
    scannedResponseToolCallIds.clear();
    metaRecord = null;
    sawAutoReviewModel = false;
    sawUserMessageEvent = false;
    // The suffix exposed an ambiguity, so the next full scan is a snapshot.
    // Retain its projected records within the same budget as a direct snapshot.
    stagedSnapshot = compressed ? null : [];
    stagedBytes = 0;
    scanResult = scan(0, false);
    if (!sameStat(stat, codexStatSync(unit.key))) {
      if (verifiedContinuity !== undefined) {
        assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
      }
      return _cursor;
    }
  }
  const { lineCount: lineNum, completeLineCount, completeLineOffset, terminated } = scanResult;
  const eventMessageBloom = fast ? priorEventBloom : emptyBloom();
  const responseMessageBloom = fast ? priorResponseBloom : emptyBloom();
  for (const key of eventMessageKeys) bloomAdd(eventMessageBloom, key);
  const previous = fast ? prior : null;
  const userMessageEvents = sawUserMessageEvent || previous?.userMessageEvents === true;
  const basicCursor = (kind: 'empty' | 'guardian'): string => (compressed
    ? encodeCodexZstCursor(stat, completeLineCount, rootScope, { kind })
    : `${stat.mtimeMs}:${completeLineCount}:${completeLineOffset}:${stat.ctimeMs}:${stat.inoExact}:${CODEX_BASIC_CURSOR_TAG}:${stat.devExact}${rootScope === null ? '' : `:${rootScope}`}`);
  const capturedMeta = metaRecord as { lineNum: number; obj: any } | null;
  if (capturedMeta === null) return basicCursor('empty');

  const rawMeta = capturedMeta.obj.payload as Record<string, any>;
  const meta = checkpointMeta(rawMeta);
  const threadRawId = codexRawId(rawMeta.id) as string;
  const guardian = codexIsGuardianThread(meta, sawAutoReviewModel ? [{ lineNum: 0, obj: { model: 'codex-auto-review' } }] : []);
  const parentRawId = codexParentThreadId(meta);
  // Both message UUIDs and retractions depend on the discovered thread.
  // Recheck its owner and classification before emitting any records.
  if (sourceMeta?.threadRawId !== undefined && (sourceMeta.threadRawId !== threadRawId
    || (sourceMeta.parentThreadId !== undefined && sourceMeta.parentThreadId !== parentRawId)
    || (sourceMeta.guardian !== undefined && sourceMeta.guardian !== guardian))) {
    throw new RetryableSourceReadError(unit.key, 'Codex rollout target changed after discovery');
  }
  if (guardian) {
    // Guardian children previously contributed rows to their parent projection.
    // `delete-session` is intentionally keyed by the child db id: persist()
    // deletes rows where that value is `agent_id`, while preserving the shared
    // parent session and sibling/root contributions.
    if (metrics) metrics.emittedRecords++;
    yield { kind: 'delete-session', sessionId: codexDbId(threadRawId, rootScope) as string };
    return basicCursor('guardian');
  }

  // Resolve snapshot token attribution after scan() has collected the complete
  // eventMessageKeys set and after guardian classification, matching emit's
  // exact duplicate resolution, per-step fallback anchor rules, and duplicate
  // `total_token_usage` broadcast suppression.
  const snapshotAssistantTokens = !fast && scanTokenTimeline !== null
    ? new Map<number, CodexStepUsage>()
    : null;
  const snapshotSilentReasoningLines = !fast && scanTokenTimeline !== null
    ? new Set<number>()
    : null;
  if (snapshotAssistantTokens !== null && snapshotSilentReasoningLines !== null && scanTokenTimeline !== null) {
    let stepTextLine: number | null = null;
    let stepFallbackLine: number | null = null;
    let pendingSilentLine: number | null = null;
    let activeLine: number | null = null;
    let lastTotSig: string | null = null;
    let sawAborted = false;
    for (const entry of scanTokenTimeline) {
      if (entry.kind === 'turn-context') {
        stepTextLine = null;
        stepFallbackLine = null;
        pendingSilentLine = null;
        activeLine = null;
        sawAborted = false;
      } else if (entry.kind === 'turn-aborted') {
        sawAborted = true;
      } else if (entry.kind === 'task-complete') {
        pendingSilentLine = null;
      } else if (entry.kind === 'event-user' || (entry.kind === 'response-user' && !eventMessageKeys.has(entry.key))) {
        pendingSilentLine = null;
        if (sawAborted) {
          stepTextLine = null;
          stepFallbackLine = null;
          activeLine = null;
          sawAborted = false;
        }
      } else if (entry.kind === 'event-assistant') {
        sawAborted = false;
        stepTextLine = entry.line;
        pendingSilentLine = null;
      } else if (entry.kind === 'response-assistant') {
        if (!eventMessageKeys.has(entry.key)) {
          sawAborted = false;
          stepTextLine = entry.line;
          pendingSilentLine = null;
        }
      } else if (entry.kind === 'event-fallback' || entry.kind === 'tool-call') {
        sawAborted = false;
        if (stepFallbackLine === null) stepFallbackLine = entry.line;
        pendingSilentLine = null;
      } else if (entry.kind === 'response-thinking') {
        if (!eventMessageKeys.has(entry.key)) {
          sawAborted = false;
          if (stepFallbackLine === null) stepFallbackLine = entry.line;
          pendingSilentLine = null;
        }
      } else if (entry.kind === 'silent-reasoning') {
        sawAborted = false;
        if (stepTextLine === null && stepFallbackLine === null && pendingSilentLine === null) {
          pendingSilentLine = entry.line;
        }
      } else if (entry.kind === 'token') {
        const sig = entry.usage.totalSignature;
        if (sig !== null && sig === lastTotSig) {
          stepTextLine = null;
          stepFallbackLine = null;
          pendingSilentLine = null;
          continue;
        }
        if (sig !== null) lastTotSig = sig;
        if (entry.usage.inputTokens == null && entry.usage.outputTokens == null) continue;
        let target = stepTextLine ?? stepFallbackLine;
        if (target === null && pendingSilentLine !== null) {
          target = pendingSilentLine;
          snapshotSilentReasoningLines.add(pendingSilentLine);
        }
        if (target === null && !sawAborted) target = activeLine;
        if (target !== null) {
          snapshotAssistantTokens.set(target, entry.usage);
          activeLine = target;
          stepTextLine = null;
          stepFallbackLine = null;
          pendingSilentLine = null;
          sawAborted = false;
        }
      }
    }
    scanTokenTimeline.length = 0;
  }

  const standaloneAgentSession = sourceMeta?.standaloneAgentSession === true;
  const sessionId = standaloneAgentSession
    ? (codexDbId(threadRawId, rootScope) as string)
    : (unit.sessionId || (codexDbId(parentRawId || threadRawId, rootScope) as string));
  const agentId = (!standaloneAgentSession && parentRawId ? codexDbId(threadRawId, rootScope) : null) as string | null;
  const isSubagentRollout = parentRawId !== null;
  const isSidechain: 0 | 1 = agentId ? 1 : 0;
  const immediateParentDbId = parentRawId ? codexDbId(parentRawId, rootScope) : null;
  const parentAgentId = typeof sourceMeta?.parentAgentId === 'string'
    ? sourceMeta.parentAgentId
    : (agentId && immediateParentDbId && immediateParentDbId !== sessionId ? immediateParentDbId : null);
  const project = projectSlugFromPath(normalizeObservedCwd(meta.cwd));
  const lineUuid = (n: number): string => codexLineUuid(threadRawId, n, rootScope) as string;
  const callMessageUuids = new Map(Object.entries(previous?.openCallMessageUuids ?? {}));
  const openCallMessageUuids = new Map(callMessageUuids);
  const openSpawnCalls = new Map<string, CodexOpenSpawnCall>(Object.entries(previous?.openSpawnCalls ?? {}));
  const emittedSubagentToolLinks = new Set<string>();
  // A full snapshot can reconstruct open calls from the whole source even if
  // the previous cooperative checkpoint deliberately marked its state partial.
  let stateComplete = appendCandidate ? previous?.stateComplete !== false : true;
  const rememberOpenCall = (toolId: string, uuid: string): void => {
    if (!stateComplete) return;
    openCallMessageUuids.set(toolId, uuid);
    if (openCallMessageUuids.size > CODEX_MAX_OPEN_CALLS) {
      stateComplete = false;
      openCallMessageUuids.clear();
      openSpawnCalls.clear();
    }
  };
  const rememberOpenSpawnCall = (toolId: string, spawnMeta: CodexOpenSpawnCall): void => {
    if (!stateComplete) return;
    openSpawnCalls.set(toolId, spawnMeta);
    if (openSpawnCalls.size > CODEX_MAX_OPEN_CALLS) {
      stateComplete = false;
      openCallMessageUuids.clear();
      openSpawnCalls.clear();
    }
  };

  // A child rollout contributes to its parent projection. Replaying only this
  // child cannot safely retract the whole parent session; leave destructive
  // replacement to orchestration that replays the complete contributing tree.
  if (_cursor !== null && !fast && !labelsOnlyReplay && !agentId
    && sourceMeta?.guardChildProjection === true && sourceMeta?.forceSnapshot !== true) {
    throw new RetryableSourceReadError(unit.key, 'Codex parent replay requires a complete family snapshot');
  }
  const canRetract = (sourceMeta?.replaceSnapshot || (_cursor !== null && !fast && !labelsOnlyReplay)) && !agentId;
  if (canRetract) {
    if (metrics) metrics.emittedRecords++;
    yield { kind: 'delete-session', sessionId };
  }
  const initialTimestamp = normalizeTranscriptTimestamp(meta.timestamp || capturedMeta.obj.timestamp);
  const indexedUpdatedAt = indexedMeta?.indexedUpdatedAt ?? null;
  let rolloutEndedAt = previous?.endedAt ?? initialTimestamp;
  const sm = {
    started_at: previous?.startedAt ?? initialTimestamp,
    ended_at: previous?.endedAt ?? initialTimestamp,
    git_branch: previous?.gitBranch ?? (meta.git?.branch || null) as string | null,
    version: previous?.version ?? (meta.cli_version || null) as string | null,
    threadTitle: previous?.threadTitle ?? null,
    n: previous?.messageCount ?? 0,
    lastMessageUuid: previous?.lastMessageUuid ?? null,
    lastTextAssistantUuid: previous?.lastTextAssistant?.uuid ?? null,
    totalInputTokens: previous?.totalInputTokens ?? 0,
    totalOutputTokens: previous?.totalOutputTokens ?? 0,
  };
  if (indexedUpdatedAt && (!sm.ended_at || indexedUpdatedAt > sm.ended_at)) sm.ended_at = indexedUpdatedAt;

  let currentCwd = previous?.currentCwd ?? normalizeObservedCwd(meta.cwd);
  let currentModel = previous?.currentModel ?? null;
  let lastTextAssistant = previous?.lastTextAssistant === null || previous?.lastTextAssistant === undefined
    ? null
    : { ...previous.lastTextAssistant };
  let stepTextAnchor = previous?.stepTextAnchor === null || previous?.stepTextAnchor === undefined
    ? null
    : { ...previous.stepTextAnchor };
  let stepFallbackAnchor = previous?.stepFallbackAnchor === null || previous?.stepFallbackAnchor === undefined
    ? null
    : { ...previous.stepFallbackAnchor };
  let activeTokenAnchor = previous === null
    ? null
    : previous.activeTokenAnchor === undefined
      ? (lastTextAssistant ? { ...lastTextAssistant } : null)
      : (previous.activeTokenAnchor === null ? null : { ...previous.activeTokenAnchor });
  let pendingSilentReasoning: CodexPendingSilentReasoning | null =
    previous?.pendingSilentReasoning === null || previous?.pendingSilentReasoning === undefined
      ? null
      : { ...previous.pendingSilentReasoning };
  let lastTotalSignature: string | null = previous?.lastTotalSignature ?? null;
  let sawTurnAborted: boolean = previous?.sawTurnAborted === true;
  let subagentInitialPromptSeen: boolean = previous?.subagentInitialPromptSeen === true;
  let subagentTurnSettled: boolean = previous?.subagentTurnSettled === true;
  let pendingTokenUpdate: MessageRecord | null = null;
  const countDuringProcess = !compressed;

  const updateBounds = (ts: string | null) => {
    if (!ts) return;
    if (!sm.started_at || ts < sm.started_at) sm.started_at = ts;
    if (!sm.ended_at || ts > sm.ended_at) sm.ended_at = ts;
    if (!rolloutEndedAt || ts > rolloutEndedAt) rolloutEndedAt = ts;
  };

  const applyUsageFields = (target: MessageRecord, usage: CodexStepUsage): MessageRecord => {
    const next: MessageRecord = {
      ...target,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
    };
    if (usage.cachedTokens !== null) next.cached_tokens = usage.cachedTokens;
    else delete next.cached_tokens;
    if (usage.reasoningTokens !== null) next.reasoning_tokens = usage.reasoningTokens;
    else delete next.reasoning_tokens;
    return next;
  };

  const mutateUsageFieldsInPlace = (target: MessageRecord, usage: CodexStepUsage): void => {
    target.input_tokens = usage.inputTokens;
    target.output_tokens = usage.outputTokens;
    if (usage.cachedTokens !== null) target.cached_tokens = usage.cachedTokens;
    else delete target.cached_tokens;
    if (usage.reasoningTokens !== null) target.reasoning_tokens = usage.reasoningTokens;
    else delete target.reasoning_tokens;
  };

  function* insertMessage({
    lineNumForTokens, uuid, type, role, text = null, contentType = 'text', timestamp, isMeta = 0, explicitUsage, explicitHarnessKind, inherited = false,
  }: {
    lineNumForTokens?: number;
    uuid: string;
    type: string;
    role: string;
    text?: string | null;
    contentType?: string;
    timestamp: string | null;
    isMeta?: 0 | 1;
    explicitUsage?: CodexStepUsage;
    explicitHarnessKind?: HarnessKind | null;
    inherited?: boolean;
  }): Generator<TranscriptRecord, MessageRecord> {
    const baseVisibility = messageVisibility(role, text);
    const visibility = inherited ? 'hidden' : baseVisibility;
    const skillInstructions = role === 'user' && isSkillInstructions(text);
    // A hidden message is one of Codex's context envelopes. A user-role item
    // that no prompt event stands for is Codex's too; nothing says what it is.
    const harnessKind = explicitHarnessKind !== undefined
      ? explicitHarnessKind
      : skillInstructions ? 'skill'
        : baseVisibility === 'hidden' ? 'reminder'
          : extractHarnessKind({}, text) ?? (isMeta ? 'other' : null);
    const preTokens = inherited ? undefined : (explicitUsage ?? (
      type === 'assistant' && lineNumForTokens !== undefined
        ? snapshotAssistantTokens?.get(lineNumForTokens)
        : undefined
    ));
    const rec: MessageRecord = {
      kind: 'message', uuid, session_id: sessionId, type, parent_uuid: sm.lastMessageUuid,
      timestamp: timestamp || null, role, text: trunc(text),
      content_type: skillInstructions ? 'skill_instructions' : contentType,
      is_meta: harnessKind === null ? 0 : 1, harness_kind: harnessKind, visibility,
      model: currentModel, is_sidechain: isSidechain, agent_id: agentId,
      input_tokens: preTokens?.inputTokens ?? null,
      ...(preTokens?.cachedTokens != null ? { cached_tokens: preTokens.cachedTokens } : {}),
      output_tokens: preTokens?.outputTokens ?? null,
      ...(preTokens?.reasoningTokens != null ? { reasoning_tokens: preTokens.reasoningTokens } : {}),
      cwd: currentCwd, skill: null, source: 'codex',
    };
    sm.lastMessageUuid = uuid;
    if (!agentId && visibility === 'visible') sm.n++;
    if (pendingTokenUpdate !== null && (type === 'user' || (type === 'assistant' && contentType === 'text'))) {
      if (metrics && countDuringProcess) metrics.emittedRecords++;
      yield pendingTokenUpdate;
      pendingTokenUpdate = null;
    }
    if (!inherited) {
      if (type === 'user') {
        pendingSilentReasoning = null;
        if (sawTurnAborted) {
          stepTextAnchor = null;
          stepFallbackAnchor = null;
          activeTokenAnchor = null;
          sawTurnAborted = false;
        }
      } else if (type === 'assistant') {
        sawTurnAborted = false;
        pendingSilentReasoning = null;
        if (contentType === 'text') {
          sm.lastTextAssistantUuid = uuid;
          lastTextAssistant = rec;
          stepTextAnchor = rec;
        } else if (explicitUsage === undefined && stepFallbackAnchor === null) {
          stepFallbackAnchor = rec;
        }
      }
    }
    if (metrics && countDuringProcess) metrics.emittedRecords++;
    yield rec;
    if (!inherited) updateBounds(timestamp);
    return rec;
  }

  function checkpointThreadIdOf(payload: Record<string, any>): string | undefined {
    const tid = isRecord(payload.resume_metadata) && isRecord(payload.resume_metadata.dynamic_tools)
      ? payload.resume_metadata.dynamic_tools.thread_id
      : undefined;
    return typeof tid === 'string' && tid !== '' ? tid : undefined;
  }

  function* processRecord(currentLine: number, obj: unknown, stagedReasoning?: StagedReasoning): Generator<TranscriptRecord> {
    if (!isRecord(obj)) return;
    const ts = normalizeTranscriptTimestamp(obj.timestamp);
    if (obj.type === 'session_meta') {
      // Forked child rollouts replay the parent's `session_meta` on line 2; skip foreign
      // thread headers so they cannot rewind `started_at` or overwrite the child's metadata.
      if (obj.payload?.id && codexRawId(obj.payload.id) !== threadRawId) return;
      if (obj.payload?.cwd) currentCwd = normalizeObservedCwd(obj.payload.cwd) || currentCwd;
      if (obj.payload?.git?.branch) sm.git_branch = obj.payload.git.branch;
      if (obj.payload?.cli_version) sm.version = obj.payload.cli_version;
      updateBounds(normalizeTranscriptTimestamp(obj.payload?.timestamp) || ts);
      return;
    }
    if (obj.type === 'turn_context') {
      currentCwd = normalizeObservedCwd(obj.payload?.cwd) || currentCwd;
      currentModel = obj.payload?.model || currentModel;
      stepTextAnchor = null;
      stepFallbackAnchor = null;
      pendingSilentReasoning = null;
      activeTokenAnchor = null;
      sawTurnAborted = false;
      updateBounds(ts);
      return;
    }
    if (obj.type === 'compacted') {
      if (!isRecord(obj.payload) || typeof obj.payload.message !== 'string') return;
      // Copied parent checkpoints before the child boundary are inherited model context,
      // not a checkpoint of this execution (`subagent_history_start_ordinal`).
      if (meta.subagent_history_start_ordinal !== undefined
        && typeof obj.ordinal === 'number'
        && obj.ordinal < meta.subagent_history_start_ordinal) return;
      // Native compaction resume metadata records the owning thread explicitly;
      // a checkpoint stamped by an ancestor thread is inherited even without ordinals.
      const checkpointThreadId = checkpointThreadIdOf(obj.payload);
      if (checkpointThreadId !== undefined && checkpointThreadId !== threadRawId) return;
      // `id` is the stable source line coordinate so consumers can look up ordered
      // replacement_history from the raw line; ciphertext and retained items stay in source.
      // Codex permits empty summaries and replacement lists. Keep the checkpoint
      // even if the source timestamp is missing; in that case USF omits `at`.
      // `context_compacted` notifications are intentionally not projected again.
      if (metrics && countDuringProcess) metrics.emittedRecords++;
      yield {
        kind: 'summary',
        id: lineUuid(currentLine),
        session_id: sessionId,
        ...(agentId !== null ? { agent_id: agentId } : {}),
        timestamp: ts,
        source: 'compaction',
        content: trunc(obj.payload.message),
        visibility: 'visible',
      };
      updateBounds(ts);
      return;
    }
    if (obj.type === 'event_msg') {
      const payload = obj.payload || {};
      const inheritedEvent = isSubagentRollout && obj.metadata?.inherited_user_message === true;
      if (payload.type === 'user_message' || payload.type === 'agent_message' || payload.type === 'agent_reasoning') {
        const text = codexEventText(payload);
        if (text === null) return;
        const isReasoning = payload.type === 'agent_reasoning';
        if (isSubagentRollout && !inheritedEvent) {
          if (payload.type === 'user_message') {
            subagentInitialPromptSeen = true;
            subagentTurnSettled = false;
          } else if (payload.type === 'agent_message') {
            subagentTurnSettled = payload.phase === 'final_answer';
          } else {
            subagentTurnSettled = false;
          }
        }
        yield* insertMessage({
          lineNumForTokens: currentLine,
          uuid: lineUuid(currentLine),
          type: payload.type === 'user_message' ? 'user' : 'assistant',
          role: payload.type === 'user_message' ? 'user' : 'assistant',
          text, contentType: isReasoning ? 'thinking' : 'text', timestamp: ts,
          inherited: inheritedEvent,
        });
        return;
      }
      if (payload.type === 'collab_agent_spawn_end' && payload.call_id && payload.new_thread_id) {
        if (isSubagentRollout && !inheritedEvent) subagentTurnSettled = false;
        const toolId = codexCallId(threadRawId, payload.call_id, rootScope) as string;
        const description = payload.new_agent_nickname || payload.new_agent_role || 'Agent';
        const hasRealFunctionCall = callMessageUuids.has(toolId)
          || (!fast && scannedResponseToolCallIds.has(String(payload.call_id)));
        if (!hasRealFunctionCall) {
          const rec = yield* insertMessage({ lineNumForTokens: currentLine, uuid: lineUuid(currentLine), type: 'assistant', role: 'assistant', text: null, contentType: 'tool_use', timestamp: ts });
          const uuid = rec.uuid;
          const input = {
            description, subagent_type: payload.new_agent_role || 'Agent', prompt: payload.prompt || '',
            new_thread_id: payload.new_thread_id, model: payload.model || null, reasoning_effort: payload.reasoning_effort || null,
          };
          if (metrics && countDuringProcess) metrics.emittedRecords++;
          yield { kind: 'tool_call', id: toolId, message_uuid: uuid, session_id: sessionId, name: 'Agent', presentation: 'default', input_json: truncJson(input) as string, file_path: null };
          callMessageUuids.set(toolId, uuid);
          rememberOpenCall(toolId, uuid);
        }
        // The tool call belongs to this transcript, but its derived link
        // must not transfer a retained child's ownership to another parent.
        const childId = codexDbId(payload.new_thread_id, rootScope) as string;
        if (sourceMeta?.protectedThreadIds?.has(childId)) return;
        const linkKey = `${childId}\0${toolId}`;
        if (emittedSubagentToolLinks.has(linkKey)) return;
        emittedSubagentToolLinks.add(linkKey);
        if (metrics && countDuringProcess) metrics.emittedRecords++;
        yield { kind: 'subagent', agent_id: childId, session_id: sessionId, parent_tool_use_id: toolId, agent_type: payload.new_agent_role || null, description };
        return;
      }
      if (payload.type === 'turn_aborted') {
        sawTurnAborted = true;
        if (isSubagentRollout && !inheritedEvent) subagentTurnSettled = true;
        updateBounds(ts);
        return;
      }
      if (payload.type === 'task_complete') {
        pendingSilentReasoning = null;
        if (isSubagentRollout && !inheritedEvent) subagentTurnSettled = true;
        if (pendingTokenUpdate !== null) {
          if (metrics && countDuringProcess) metrics.emittedRecords++;
          yield pendingTokenUpdate;
          pendingTokenUpdate = null;
        }
        if (sm.lastTextAssistantUuid && payload.duration_ms !== undefined) {
          if (metrics && countDuringProcess) metrics.emittedRecords++;
          yield { kind: 'message-turn-duration', uuid: sm.lastTextAssistantUuid, turn_duration_ms: payload.duration_ms || null };
        }
        updateBounds(ts);
        return;
      }
      if (payload.type === 'token_count') {
        const usage = codexUsage(payload);
        if (usage.totalInputTokens != null) sm.totalInputTokens = usage.totalInputTokens;
        if (usage.totalOutputTokens != null) sm.totalOutputTokens = usage.totalOutputTokens;

        if (usage.totalSignature !== null && usage.totalSignature === lastTotalSignature) {
          stepTextAnchor = null;
          stepFallbackAnchor = null;
          pendingSilentReasoning = null;
          return;
        }
        if (usage.totalSignature !== null) {
          lastTotalSignature = usage.totalSignature;
        }
        if (usage.inputTokens == null && usage.outputTokens == null) {
          return;
        }

        let target = stepTextAnchor ?? stepFallbackAnchor;
        let emittedSilentNow = false;
        if (target === null && pendingSilentReasoning !== null) {
          const silent = pendingSilentReasoning;
          pendingSilentReasoning = null;
          target = yield* insertMessage({
            lineNumForTokens: silent.line,
            uuid: lineUuid(silent.line),
            type: 'assistant',
            role: 'assistant',
            text: null,
            contentType: 'thinking',
            timestamp: silent.timestamp,
            explicitUsage: usage,
          });
          emittedSilentNow = true;
        }
        if (target === null && !sawTurnAborted) {
          target = activeTokenAnchor;
        }

        if (usage.totalInputTokens == null && usage.inputTokens != null) {
          const prevOnSame = target !== null && activeTokenAnchor !== null && target.uuid === activeTokenAnchor.uuid
            ? (activeTokenAnchor.input_tokens ?? 0)
            : 0;
          sm.totalInputTokens = Math.max(0, (sm.totalInputTokens || 0) - prevOnSame + usage.inputTokens);
        }
        if (usage.totalOutputTokens == null && usage.outputTokens != null) {
          const prevOnSame = target !== null && activeTokenAnchor !== null && target.uuid === activeTokenAnchor.uuid
            ? (activeTokenAnchor.output_tokens ?? 0)
            : 0;
          sm.totalOutputTokens = Math.max(0, (sm.totalOutputTokens || 0) - prevOnSame + usage.outputTokens);
        }

        if (target !== null) {
          if (compressed) {
            // Compressed rollouts buffer the full projection in zstRecords, so
            // mutate the retained record in-place instead of appending duplicates.
            mutateUsageFieldsInPlace(target, usage);
            activeTokenAnchor = target;
            if (lastTextAssistant !== null && lastTextAssistant.uuid === target.uuid) {
              lastTextAssistant = target;
            }
          } else if (emittedSilentNow) {
            activeTokenAnchor = target;
          } else {
            const updated = applyUsageFields(target, usage);
            activeTokenAnchor = updated;
            if (lastTextAssistant !== null && lastTextAssistant.uuid === updated.uuid) {
              lastTextAssistant = updated;
            }
            // Full snapshots within the timeline budget already pre-collected final
            // per-message tokens in scan(); incremental appends and over-budget
            // snapshots coalesce into a single O(1) pendingTokenUpdate per anchor.
            if (fast || snapshotAssistantTokens === null) {
              if (pendingTokenUpdate !== null && pendingTokenUpdate.uuid !== updated.uuid) {
                if (metrics && countDuringProcess) metrics.emittedRecords++;
                yield pendingTokenUpdate;
              }
              pendingTokenUpdate = updated;
            }
          }
          stepTextAnchor = null;
          stepFallbackAnchor = null;
          pendingSilentReasoning = null;
          sawTurnAborted = false;
        }
        return;
      }
      if (payload.type === 'thread_name_updated' && payload.thread_name) sm.threadTitle = payload.thread_name;
      return;
    }
    if (obj.type !== 'response_item') return;
    const payload = obj.payload || {};
    const inherited = isSubagentRollout && obj.metadata?.inherited_user_message === true;
    if (payload.type === 'reasoning') {
      if (isSubagentRollout && !inherited) subagentTurnSettled = false;
      const text = stagedReasoning !== undefined ? stagedReasoning.text : codexReasoningText(payload);
      if (text !== null) {
        const key = stagedReasoning !== undefined && stagedReasoning.digest !== null
          ? stagedReasoning.digest
          : visibleMessageDigest('thinking', text);
        if (inherited || !eventMessageKeys.has(key)) {
          yield* insertMessage({
            lineNumForTokens: currentLine,
            uuid: lineUuid(currentLine),
            type: 'assistant',
            role: 'assistant',
            text,
            contentType: 'thinking',
            timestamp: ts,
            inherited,
          });
          if (!inherited) bloomAdd(responseMessageBloom, key);
        }
      } else if (!inherited && snapshotSilentReasoningLines?.has(currentLine)) {
        yield* insertMessage({
          lineNumForTokens: currentLine,
          uuid: lineUuid(currentLine),
          type: 'assistant',
          role: 'assistant',
          text: null,
          contentType: 'thinking',
          timestamp: ts,
        });
        pendingSilentReasoning = null;
      } else if (!inherited) {
        sawTurnAborted = false;
        if (stepTextAnchor === null && stepFallbackAnchor === null && pendingSilentReasoning === null) {
          pendingSilentReasoning = { line: currentLine, timestamp: ts };
        }
      }
      return;
    }
    if (payload.type === 'agent_message') {
      const text = codexMessagePayloadText(payload);
      const msgType = codexAgentMessageType(text);
      let explicitHarnessKind: HarnessKind = 'notification';
      if (msgType === 'NEW_TASK') {
        explicitHarnessKind = 'task';
        if (isSubagentRollout && !inherited) {
          subagentInitialPromptSeen = true;
          subagentTurnSettled = false;
        }
      } else if (msgType === 'FINAL_ANSWER') {
        explicitHarnessKind = 'result';
      } else if (msgType === 'MESSAGE' && isSubagentRollout && !inherited && subagentTurnSettled) {
        explicitHarnessKind = 'task';
        subagentTurnSettled = false;
      }
      yield* insertMessage({
        lineNumForTokens: currentLine,
        uuid: lineUuid(currentLine),
        type: 'user',
        role: 'user',
        text,
        contentType: text === null ? 'unknown' : 'text',
        timestamp: ts,
        isMeta: 1,
        explicitHarnessKind,
        inherited,
      });
      return;
    }
    if (isProjectedResponseMessage(payload)) {
      const text = codexMessagePayloadText(payload);
      const role = payload.role || 'assistant';
      if (isSubagentRollout && !inherited && role !== 'user') {
        subagentTurnSettled = payload.phase === 'final_answer';
      }
      const key = text === null ? null : visibleMessageDigest(role, text);
      if (text !== null && key !== null && (inherited || !eventMessageKeys.has(key))) {
        // Codex records each prompt the person typed as a `user_message` event
        // with a user-role response item beside it. In a thread that has such
        // events, a user-role item without one was put there by Codex itself
        // (session preamble, the notice left by an aborted turn, or subagent
        // `send_input`). A thread with no such event at all keeps its prompts
        // only as response items.
        // UserMessageItem::message in Codex concatenates text inputs without
        // separators. Keep our existing stored text/identity representation,
        // but do not infer harness authorship from that formatting difference.
        const promptText = role === 'user' ? codexMessagePayloadText(payload, '') : null;
        const promptKey = promptText === null ? null : visibleMessageDigest('user', promptText);
        const possibleHumanPrompt = promptKey !== null && (eventMessageKeys.has(promptKey)
          || (fast && bloomMightContain(priorEventBloom, promptKey)));
        let injected = !inherited && role === 'user' && userMessageEvents && !possibleHumanPrompt;
        let explicitHarnessKind: HarnessKind | null | undefined;
        if (isSubagentRollout && !inherited && role === 'user') {
          const isExcludedSubagentNotice =
            messageVisibility('user', text) === 'hidden'
            || isSkillInstructions(text)
            || extractHarnessKind({}, text) !== null
            || SUBAGENT_NON_TASK_USER_ENVELOPE_RE.test(text);
          if (possibleHumanPrompt) {
            subagentInitialPromptSeen = true;
            subagentTurnSettled = false;
          } else if (subagentInitialPromptSeen) {
            injected = true;
            if (!isExcludedSubagentNotice) {
              explicitHarnessKind = 'task';
              subagentTurnSettled = false;
            }
          } else if (!userMessageEvents) {
            if (isExcludedSubagentNotice) {
              injected = true;
            } else {
              subagentInitialPromptSeen = true;
              subagentTurnSettled = false;
            }
          }
        }
        yield* insertMessage({
          lineNumForTokens: currentLine,
          uuid: lineUuid(currentLine),
          type: role === 'user' ? 'user' : 'assistant',
          role,
          text,
          contentType: 'text',
          timestamp: ts,
          isMeta: injected ? 1 : 0,
          ...(explicitHarnessKind !== undefined ? { explicitHarnessKind } : {}),
          inherited,
        });
        if (!inherited) {
          bloomAdd(responseMessageBloom, key);
          if (promptText !== null && promptText !== text) {
            bloomAdd(responseMessageBloom, visibleMessageDigest('user-prompt', promptText));
          }
        }
      }
      return;
    }
    if (CODEX_TOOL_CALL_TYPES.includes(payload.type) && payload.call_id) {
      if (isSubagentRollout && !inherited) subagentTurnSettled = false;
      const name = payload.name || payload.tool || payload.type.replace(/_call$/, '');
      const toolId = codexCallId(threadRawId, payload.call_id, rootScope) as string;
      const parsedInput = codexToolInput(payload);
      if (name === 'spawn_agent' && !inherited) {
        rememberOpenSpawnCall(toolId, extractCodexSpawnCallMeta(parsedInput));
      }
      if (!callMessageUuids.has(toolId)) {
        const rec = yield* insertMessage({ lineNumForTokens: currentLine, uuid: lineUuid(currentLine), type: 'assistant', role: 'assistant', text: null, contentType: 'tool_use', timestamp: ts, inherited });
        const uuid = rec.uuid;
        if (metrics && countDuringProcess) metrics.emittedRecords++;
        yield {
          kind: 'tool_call',
          id: toolId,
          message_uuid: uuid,
          session_id: sessionId,
          name,
          presentation: name === 'Skill' ? 'skill' : 'default',
          input_json: truncJson(parsedInput) as string,
          file_path: codexToolFilePath(name, parsedInput, currentCwd),
        };
        callMessageUuids.set(toolId, uuid);
        rememberOpenCall(toolId, uuid);
      }
      return;
    }
    if (CODEX_TOOL_RESULT_TYPES.includes(payload.type) && payload.call_id) {
      const toolId = codexCallId(threadRawId, payload.call_id, rootScope) as string;
      const messageUuid = callMessageUuids.get(toolId) || '';
      const rawToolOutput = codexToolOutput(payload);
      // Preserve the source result even when malformed input has no matching
      // call. An empty anchor is explicit evidence of the missing association;
      // silently dropping the source record would create a timeline hole.
      if (metrics && countDuringProcess) metrics.emittedRecords++;
      yield { kind: 'tool_result', tool_use_id: toolId, message_uuid: messageUuid, session_id: sessionId, content: trunc(rawToolOutput || ''), file_path: null, is_error: payload.is_error ? 1 : 0, timestamp: ts };
      openCallMessageUuids.delete(toolId);
      const spawnCall = openSpawnCalls.get(toolId);
      openSpawnCalls.delete(toolId);
      if (spawnCall !== undefined && !payload.is_error && !inherited) {
        const resolved = resolveCodexSpawnOutputTarget(rawToolOutput, threadRawId, spawnCall, sourceMeta?.spawnDirectory);
        if (resolved !== null) {
          const childDbId = codexDbId(resolved.childRawId, rootScope);
          if (childDbId && !sourceMeta?.protectedThreadIds?.has(childDbId)) {
            const linkKey = `${childDbId}\0${toolId}`;
            if (!emittedSubagentToolLinks.has(linkKey)) {
              emittedSubagentToolLinks.add(linkKey);
              if (metrics && countDuringProcess) metrics.emittedRecords++;
              yield {
                kind: 'subagent',
                agent_id: childDbId,
                session_id: sessionId,
                ...(agentId ? { parent_agent_id: agentId } : {}),
                parent_tool_use_id: toolId,
                ...(resolved.agentType ? { agent_type: resolved.agentType } : {}),
                ...(resolved.description ? { description: resolved.description } : {}),
              };
            }
          }
        } else if (typeof sourceMeta?.onPendingSpawnPath === 'function') {
          const pending = extractPendingCodexSpawnPath(rawToolOutput, spawnCall);
          if (pending !== null) {
            const dirKey = `${threadRawId}\0${pending.rawTaskPath}`;
            if (!sourceMeta.spawnDirectory || !Object.hasOwn(sourceMeta.spawnDirectory, dirKey)) {
              (sourceMeta.onPendingSpawnPath as (k: string, v: CodexPendingSpawnPath) => void)(dirKey, {
                toolId,
                agentType: pending.agentType,
                description: pending.description,
              });
            }
          }
        }
      }
    }
  }

  let currentLine = fast ? prior!.lineCount : 0;
  if (stagedSnapshot !== null) {
    for (const { line, obj, reasoning } of stagedSnapshot) {
      yield* processRecord(line, obj, reasoning);
    }
    currentLine = lineNum;
    stagedSnapshot = null;
  } else if (!compressed) {
    const emitStart = fast ? prior!.size : 0;
    try {
      for (const { line, terminated } of readLinesIter(unit.key, {
        start: emitStart,
        onBytesRead: (bytes) => {
          if (metrics) {
            metrics.sourceBytesRead += bytes;
            if (emitStart > 0) metrics.suffixBytesRead += bytes;
          }
        },
      })) {
        if (!terminated) continue;
        currentLine++;
        let obj: unknown;
        try {
          obj = JSON.parse(line);
          if (metrics) metrics.jsonLinesParsed++;
        } catch {
          // Preserve the physical line number for message IDs and raw().
          continue;
        }
        yield* processRecord(currentLine, obj);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        if (verifiedContinuity !== undefined) {
          assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
        }
        throw new RetryableSourceReadError(unit.key, 'Codex rollout disappeared during streaming emit', { cause: error });
      }
      throw error;
    }
  } else {
    const emitStart = fast ? prior!.size : 0;
    const zstRecords: TranscriptRecord[] = [];
    readSourceLines((line: string, lineTerminated: boolean) => {
      if (!lineTerminated) return;
      currentLine++;
      let obj: unknown;
      try {
        obj = JSON.parse(line);
        if (metrics) metrics.jsonLinesParsed++;
      } catch {
        // Preserve the physical line number for message IDs and raw().
        return;
      }
      for (const rec of processRecord(currentLine, obj)) zstRecords.push(rec);
    }, {
      start: emitStart,
      onBytesRead: (bytes) => {
        if (metrics) {
          metrics.sourceBytesRead += bytes;
          if (emitStart > 0) metrics.suffixBytesRead += bytes;
        }
      },
    });
    for (const rec of zstRecords) {
      if (metrics) metrics.emittedRecords++;
      yield rec;
    }
  }
  if (pendingTokenUpdate !== null) {
    if (metrics && countDuringProcess) metrics.emittedRecords++;
    yield pendingTokenUpdate;
    pendingTokenUpdate = null;
  }
  let afterParse: CodexStats;
  try {
    afterParse = codexStatSync(unit.key);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      if (verifiedContinuity !== undefined) {
        assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
      }
      throw new RetryableSourceReadError(unit.key, 'Codex rollout disappeared during streaming emit');
    }
    throw error;
  }
  // Records have already been streamed to the caller/transaction. A late
  // source mutation must throw RetryableSourceReadError so runTransaction()
  // rolls back instead of committing a partial projection under the old cursor.
  if (currentLine !== lineNum || !sameStat(stat, afterParse)) {
    if (verifiedContinuity !== undefined) {
      assertCodexContinuityToken(unit.key, verifiedContinuity, { revalidateFull: true }, limits);
    }
    throw new RetryableSourceReadError(unit.key, 'Codex rollout changed during streaming emit');
  }

  if (agentId) {
    const started = sm.started_at ? new Date(sm.started_at).getTime() : null;
    const ended = sm.ended_at ? new Date(sm.ended_at).getTime() : null;
    const tokenTotal = (sm.totalInputTokens || 0) + (sm.totalOutputTokens || 0);
    if (metrics) metrics.emittedRecords++;
    yield {
      kind: 'subagent', agent_id: agentId, session_id: sessionId,
      ...(parentAgentId ? { parent_agent_id: parentAgentId } : {}),
      agent_type: codexAgentRole(meta), description: codexAgentNickname(meta),
      duration_ms: started !== null && ended !== null && Number.isFinite(started) && Number.isFinite(ended)
        ? Math.max(0, ended - started)
        : null,
      total_tokens: tokenTotal || null,
    };
  } else {
    if (metrics) metrics.emittedRecords++;
    yield {
      kind: 'session', id: sessionId, title: sm.threadTitle ?? indexedMeta?.indexedTitle ?? null, project,
      started_at: sm.started_at, ended_at: sm.ended_at, git_branch: sm.git_branch, version: sm.version,
      message_count: sm.n, countMode: 'total', jsonl_path: unit.key, source: 'codex',
      ...(standaloneAgentSession ? { started_by: 'agent' as const } : {}),
    };
    if (standaloneAgentSession && immediateParentDbId && immediateParentDbId !== sessionId) {
      if (metrics) metrics.emittedRecords++;
      yield {
        kind: 'subagent',
        agent_id: sessionId,
        session_id: immediateParentDbId,
        agent_type: codexAgentRole(meta),
        description: codexAgentNickname(meta),
      };
    }
  }

  const checkpointSize = completeLineOffset;
  const isVerifiedCursor = checkpointFingerprint.complete
    && !cooperativeAppend
    && (scanFingerprint !== null || checkpointFingerprint.prefixMatches);
  const childAgentPath = codexAgentPath(meta);
  const childAgentRole = codexAgentRole(meta);
  const childAgentNickname = codexAgentNickname(meta);
  const childSpawnDepth = codexSpawnDepth(meta);
  const partialVerifiedBytes =
    !isVerifiedCursor
    && !cooperativeAppend
    && stat.size > maxFingerprintBytes
    && checkpointFingerprint.chunkHashes.length === limits.maxChunks
      ? maxFingerprintBytes
      : undefined;
  const priorVerifiedSize = prior ? resolvedPartialVerifiedSourceSize(prior, limits) : 0;
  const priorVerifiedOffset = prior ? resolvedPartialVerifiedCompleteLineOffset(prior, limits) : 0;
  const outCursor = compressed
    ? encodeCodexZstCursor(
      stat,
      completeLineCount,
      rootScope,
      parentRawId
        ? {
          kind: 'child',
          threadRawId,
          parentThreadId: parentRawId,
          ...(childAgentPath !== null ? { agentPath: childAgentPath } : {}),
          ...(childAgentRole !== null ? { agentRole: childAgentRole } : {}),
          ...(childAgentNickname !== null ? { agentNickname: childAgentNickname } : {}),
          ...(childSpawnDepth !== null ? { depth: childSpawnDepth } : {}),
        }
        : {
          kind: 'root',
          threadRawId,
          project,
          startedAt: sm.started_at,
          endedAt: rolloutEndedAt,
          gitBranch: sm.git_branch,
          version: sm.version,
          threadTitle: sm.threadTitle,
          ...(!standaloneAgentSession ? { rootTreeV1: true as const } : {}),
        },
    )
    : encodeCodexCursor(stat, completeLineCount, checkpointSize, {
        v: CODEX_CURSOR_STATE_VERSION,
        threadRawId,
        ...(rootScope !== null ? { rootScope } : {}),
        meta,
        completeLineOffset: checkpointSize,
        sourceSize: stat.size,
        dev: stat.devExact,
        sourceInode: stat.inoExact,
        sourceIdentityEncoding: 'uint64-decimal-v1',
        // A complete initial or fallback snapshot is verified by definition.
        // Snapshots exceeding maxFingerprintBytes still record the bounded prefix
        // covered by chunkHashes so archive and device-shift continuity stay proven.
        verifiedPrefix: isVerifiedCursor,
        verifiedSourceSize: isVerifiedCursor
          ? stat.size
          : cooperativeAppend
            ? (priorVerifiedSize > 0 ? priorVerifiedSize : undefined)
            : partialVerifiedBytes,
        verifiedCompleteLineOffset: isVerifiedCursor
          ? checkpointSize
          : cooperativeAppend
            ? (priorVerifiedOffset > 0 ? priorVerifiedOffset : undefined)
            : (partialVerifiedBytes !== undefined ? Math.min(checkpointSize, partialVerifiedBytes) : undefined),
        stateComplete,
        userMessageEvents,
        indexedTitle: indexedMeta?.indexedTitle,
        indexedUpdatedAt: indexedMeta?.indexedUpdatedAt ?? undefined,
        chunkHashes: checkpointFingerprint.chunkHashes,
        eventMessageBloom: encodeBloom(eventMessageBloom),
        responseMessageBloom: encodeBloom(responseMessageBloom),
        openCallMessageUuids: Object.fromEntries(openCallMessageUuids),
        ...(openSpawnCalls.size > 0 ? { openSpawnCalls: Object.fromEntries(openSpawnCalls) } : {}),
        terminated,
        currentCwd,
        currentModel,
        lastMessageUuid: sm.lastMessageUuid,
        lastTextAssistant,
        tokenStepV1: true,
        forkedSubagentV1: true,
        subagentTaskV1: true,
        ...(isSubagentRollout ? { subagentInitialPromptSeen, subagentTurnSettled } : {}),
        stepTextAnchor,
        stepFallbackAnchor,
        activeTokenAnchor,
        pendingSilentReasoning,
        lastTotalSignature,
        sawTurnAborted,
        startedAt: sm.started_at,
        endedAt: sm.ended_at,
        gitBranch: sm.git_branch,
        version: sm.version,
        threadTitle: sm.threadTitle,
        messageCount: sm.n,
        totalInputTokens: sm.totalInputTokens,
        totalOutputTokens: sm.totalOutputTokens,
        ...(!parentRawId && !standaloneAgentSession ? { rootTreeV1: true as const } : {}),
      });
  return outCursor;
}

function existingCodexRepresentation(path: string): string | null {
  const plain = isCodexCompressedPath(path)
    ? path.slice(0, -'.zst'.length)
    : path;
  if (existsSync(plain)) return plain;
  if (existsSync(`${plain}.zst`)) return `${plain}.zst`;
  return null;
}

function findCodexFile(rootDir: string, rawThreadId: string): string | null {
  const stack = codexTranscriptDirs(rootDir);
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (!existsSync(current)) continue;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (
        entry.isFile()
        && (entry.name.endsWith(`${rawThreadId}.jsonl`) || entry.name.endsWith(`${rawThreadId}.jsonl.zst`))
      ) {
        const resolved = existingCodexRepresentation(path);
        if (resolved !== null) return resolved;
      }
    }
  }
  return null;
}

interface CodexRootEntry {
  readonly rootDir: string;
  readonly rootScope: string | null;
  readonly aliases: string[];
}

function parseCodexMessageUuid(messageUuid: string): { rootScope: string | null; threadRawId: string; lineNum: number } | null {
  const bare = /^codex:([^:]+):(\d+)$/.exec(messageUuid);
  if (bare !== null) {
    return { rootScope: null, threadRawId: bare[1]!, lineNum: Number(bare[2]) };
  }
  const scoped = /^codex:([^:]+):([^:]+):(\d+)$/.exec(messageUuid);
  if (scoped !== null) {
    return { rootScope: scoped[1]!, threadRawId: scoped[2]!, lineNum: Number(scoped[3]) };
  }
  return null;
}

function deriveCodexRootFromSessionPath(jsonlPath: string): string | null {
  const useWin32 = process.platform === 'win32' || isWindowsCodexPath(jsonlPath);
  const normalized = normalizeCodexPath(jsonlPath);
  const s = useWin32 ? '\\' : '/';
  const index = Math.max(
    normalized.lastIndexOf(`${s}${CODEX_SESSIONS_DIR}${s}`),
    normalized.lastIndexOf(`${s}${CODEX_ARCHIVED_SESSIONS_DIR}${s}`),
  );
  if (index <= 0) return null;
  const rootEnd = useWin32 && index === 2 && normalized[1] === ':' ? 3 : index;
  return normalized.slice(0, rootEnd);
}

// Verify the preceding chunks as well as the target line's chunks. The raw
// UUID is a line ordinal, so unverified earlier bytes could shift its meaning.
function readVerifiedCodexRawLines(
  path: string,
  prior: DecodedCodexCursor,
  visit: (line: string) => boolean | void,
  { allowDeviceRenumber = false, identity = null }: { allowDeviceRenumber?: boolean; identity?: CodexFileIdentity | null } = {},
  limits: CodexFingerprintLimits = activeFingerprintLimits,
): void {
  const sourceSize = resolvedPartialVerifiedSourceSize(prior, limits);
  const committed = resolvedPartialVerifiedCompleteLineOffset(prior, limits);
  const chunkSize = limits.chunkBytes;
  if (committed <= 0 || committed > sourceSize
    || prior.chunkHashes.length !== Math.ceil(sourceSize / chunkSize)) return;

  let before: CodexStats;
  try { before = codexStatSync(path); } catch { return; }
  if (!before.isFile() || before.size < sourceSize) return;
  const expectedInode = prior.sourceInode ?? prior.inode;
  if (prior.sourceIdentityEncoding === 'uint64-decimal-v1' || safeLegacyIdentity(expectedInode)) {
    if (before.inoExact !== expectedInode) return;
  }
  if (allowDeviceRenumber) {
    if (before.nlink !== 1) return;
    if (identity !== null && !codexFileBirthOrMetadataCompatible(identity, before, sourceSize)) return;
  } else if (prior.sourceIdentityEncoding === 'uint64-decimal-v1' || safeLegacyIdentity(prior.dev ?? '')) {
    if (before.devExact !== prior.dev) return;
  }

  const fd = openSync(path, 'r');
  const buffer = Buffer.allocUnsafe(Math.min(chunkSize, sourceSize));
  let remainder = Buffer.alloc(0);
  try {
    for (let offset = 0; offset < committed; offset += chunkSize) {
      const length = Math.min(chunkSize, sourceSize - offset);
      let filled = 0;
      while (filled < length) {
        const count = readSync(fd, buffer, filled, length - filled, offset + filled);
        if (count === 0) throw new Error('Codex raw source ended during verification');
        filled += count;
      }
      if (sha256(buffer.subarray(0, length)) !== prior.chunkHashes[offset / chunkSize]) {
        throw new Error('Codex raw source prefix changed');
      }
      const chunk = buffer.subarray(0, Math.min(length, committed - offset));
      const data = remainder.length === 0 ? chunk : Buffer.concat([remainder, chunk]);
      const lastNewline = data.lastIndexOf(0x0a);
      let visitStopped = false;
      readCodexBufferLines(data.subarray(0, lastNewline + 1), line => {
        if (visit(line) === false) {
          visitStopped = true;
          return false;
        }
      });
      if (visitStopped) break;
      remainder = Buffer.from(data.subarray(lastNewline + 1));
    }
  } finally {
    closeSync(fd);
  }
  let after: CodexStats;
  try { after = codexStatSync(path); } catch { throw new Error('Codex raw source disappeared during verification'); }
  if (!sameStat(before, after)) throw new Error('Codex raw source changed during verification');
}

function codexThreadBelongsToRootSession(
  leafThreadRawId: string,
  immediateParentRawId: string | null,
  expectedSessionId: unknown,
  rootScope: string | null,
  derivedRoot: string | null,
  rootTree: CodexTreeCursorState | null,
): boolean {
  if (!immediateParentRawId || typeof expectedSessionId !== 'string' || expectedSessionId.length === 0) return false;
  const cachedParentsByRawId = new Map<string, string | null>();
  if (rootTree !== null) {
    for (const [mp, mCur] of Object.entries(rootTree.treeMembers)) {
      const info = extractCachedCodexMemberInfo(mp, mCur);
      if (info?.rawId && !info.empty && !info.guardian) {
        cachedParentsByRawId.set(info.rawId, info.parentRawId);
      }
    }
  }
  const visited = new Set<string>([leafThreadRawId]);
  let currentParent: string | null = immediateParentRawId;
  while (currentParent !== null) {
    if (visited.has(currentParent)) return false;
    if (codexDbId(currentParent, rootScope) === expectedSessionId) return true;
    visited.add(currentParent);
    if (cachedParentsByRawId.has(currentParent)) {
      currentParent = cachedParentsByRawId.get(currentParent) ?? null;
      continue;
    }
    if (derivedRoot === null) return false;
    const ancestorPath = findCodexFile(derivedRoot, currentParent);
    if (ancestorPath === null) return false;
    try {
      const info = readCodexRolloutInfo(ancestorPath);
      if (info.guardian !== null || !info.meta || codexRawId(info.meta.id) !== currentParent) return false;
      currentParent = codexParentThreadId(info.meta);
    } catch {
      return false;
    }
  }
  return false;
}

function rawCodex(
  rootEntries: readonly CodexRootEntry[],
  input: RawLookup,
): RawRecord | null {
  const parsed = parseCodexMessageUuid(input.messageUuid);
  if (parsed === null) return null;
  const sessionPath = typeof input.session?.jsonl_path === 'string' ? input.session.jsonl_path : null;
  const derivedRoot = sessionPath === null ? null : deriveCodexRootFromSessionPath(sessionPath);
  const physicalRoot = derivedRoot === null ? null : tryRealpath(derivedRoot);
  const rootTree = extractCodexTreeState(input.cursor ?? null);
  let resolvedPath: string | null = null;
  if (input.agentId === null && sessionPath !== null) {
    resolvedPath = existingCodexRepresentation(sessionPath);
  } else {
    if (rootTree !== null) {
      for (const [mp, mCur] of Object.entries(rootTree.treeMembers)) {
        const info = extractCachedCodexMemberInfo(mp, mCur);
        if (info?.rawId === parsed.threadRawId) {
          resolvedPath = existingCodexRepresentation(mp);
          if (resolvedPath !== null) break;
        }
      }
    }
    if (resolvedPath === null) {
      resolvedPath = (derivedRoot === null ? rootEntries.filter(entry => entry.rootScope === parsed.rootScope).map(entry => entry.rootDir) : [derivedRoot])
        .map(root => findCodexFile(root, parsed.threadRawId)).find(path => path !== null) ?? null;
    }
  }
  if (resolvedPath === null) return null;
  const verifySource = input.cursorForPath !== undefined || input.cursor != null || derivedRoot !== physicalRoot;
  let readPath = resolvedPath;
  let sourceCursor: Cursor = null;
  let sourceIdentity: CodexFileIdentity | null = null;
  let verifiedPrefix: DecodedCodexCursor | null = null;
  let allowRawDeviceRenumber = false;
  let verifiedCompressedDeviceShift = false;
  let sourceStatBefore: CodexStats | null = null;
  if (verifySource) {
    if (derivedRoot === null || physicalRoot === null) return null;
    if (!isWithinCodexTranscriptBoundary(derivedRoot, resolvedPath)) return null;
    const physicalPath = tryRealpath(resolvedPath);
    if (physicalPath === null) return null;
    const rootInspected = inspectCodexPath(physicalRoot);
    const liveRootStat = rootInspected.status === 'ok' && rootInspected.stat.isDirectory() && usableSourceIdentity(rootInspected.stat)
      ? rootInspected.stat
      : null;
    const parentStoreParsed = parseCodexStore(input.cursor ?? null);
    if (parentStoreParsed.status === 'invalid') return null;
    const store = parentStoreParsed.status === 'valid' ? parentStoreParsed.store : null;
    const parentStoreContinuity = store === null ? null : codexDirectoryContinuity(store, liveRootStat);
    if (parentStoreContinuity === 'mismatch') return null;
    const embeddedMemberCursor = rootTree !== null
      ? (rootTree.treeMembers[normalize(resolvedPath)]
        ?? rootTree.treeMembers[resolvedPath]
        ?? rootTree.treeMembers[normalize(physicalPath)]
        ?? null)
      : null;
    if (input.agentId === null) {
      sourceCursor = input.cursor ?? null;
    } else if (embeddedMemberCursor !== null) {
      sourceCursor = withInheritedStoreSuffix(embeddedMemberCursor, input.cursor ?? null);
    } else {
      const fromPath = input.cursorForPath?.(resolvedPath) ?? null;
      if (fromPath !== null) {
        sourceCursor = fromPath;
      } else {
        const directDecoded = decodeCodexCursor(input.cursor ?? null);
        const directZst = decodeCodexZstMeta(input.cursor ?? null);
        const directMatchesThread = directDecoded?.threadRawId === parsed.threadRawId
          || ((directZst?.kind === 'child' || directZst?.kind === 'root') && directZst.threadRawId === parsed.threadRawId);
        sourceCursor = directMatchesThread ? (input.cursor ?? null) : null;
      }
    }
    const sourceStoreParsed = parseCodexStore(sourceCursor);
    if (sourceStoreParsed.status === 'invalid') return null;
    const sourceStore = sourceStoreParsed.status === 'valid' ? sourceStoreParsed.store : null;
    const sourceStoreContinuity = sourceStore === null ? null : codexDirectoryContinuity(sourceStore, liveRootStat);
    if (sourceStoreContinuity === 'mismatch') return null;
    const inspectedFile = inspectCodexPath(physicalPath, { noFollow: true });
    if (inspectedFile.status !== 'ok' || !inspectedFile.stat.isFile()) return null;
    sourceStatBefore = inspectedFile.stat;
    sourceIdentity = codexFileIdentity(sourceCursor);
    if (sourceIdentity?.birthtimeNs !== undefined
      && (!usableBirthtimeNs(sourceStatBefore.birthtimeNsExact)
        || BigInt(sourceStatBefore.birthtimeNsExact) > BigInt(sourceIdentity.birthtimeNs))) {
      return null;
    }
    const devMatches = sourceIdentity !== null && cursorIntegerMatches(sourceIdentity.device, sourceStatBefore.devExact);
    const metadataMatches = (sourceStoreContinuity ?? parentStoreContinuity) !== 'device-shifted'
      && cursorIdentifiesCodexFile(sourceCursor, physicalPath, { metadataOnly: true });
    if (!metadataMatches) {
      if (isCodexCompressedPath(physicalPath)) {
        const zstMeta = sourceIdentity?.zstMeta;
        const zstThreadMatches = zstMeta != null
          && (zstMeta.kind === 'root' || zstMeta.kind === 'child')
          && zstMeta.threadRawId === parsed.threadRawId
          && (input.agentId === null ? zstMeta.kind === 'root' : zstMeta.kind === 'child');
        if (
          devMatches
          || sourceStore === null
          || sourceStoreContinuity !== 'device-shifted'
          || sourceIdentity === null
          || !sourceIdentity.exact
          || !sourceIdentity.compressed
          || !usableSourceIdentity(sourceStatBefore)
          || sourceStatBefore.nlink !== 1
          || !cursorIntegerMatches(sourceIdentity.inode, sourceStatBefore.inoExact)
          || sourceIdentity.size === undefined
          || sourceStatBefore.size !== sourceIdentity.size
          || sourceStatBefore.ctimeMs !== sourceIdentity.ctime
          || sourceStatBefore.mtimeMs !== sourceIdentity.mtime
          || (sourceStatBefore.birthtimeMs > 0 && sourceStatBefore.birthtimeMs > sourceIdentity.ctime)
          || (sourceIdentity.rootScope ?? null) !== parsed.rootScope
          || !zstThreadMatches
        ) {
          return null;
        }
        verifiedCompressedDeviceShift = true;
      } else {
        const checkpoint = decodeCodexCursor(sourceCursor);
        const verifiedSize = checkpoint ? resolvedPartialVerifiedSourceSize(checkpoint) : 0;
        const verifiedOffset = checkpoint ? resolvedPartialVerifiedCompleteLineOffset(checkpoint) : 0;
        if (checkpoint === null || checkpoint.threadRawId !== parsed.threadRawId || !verifiedSize || !verifiedOffset) return null;
        const usableCursorDev = checkpoint.sourceIdentityEncoding === 'uint64-decimal-v1'
          || safeLegacyIdentity(checkpoint.dev ?? '');
        if (!devMatches && usableCursorDev) {
          if (!trustedCursorIdentity(checkpoint)) return null;
          if (sourceStore !== null) {
            if (sourceStoreContinuity !== 'device-shifted') return null;
          } else if (parentStoreContinuity === 'exact') {
            return null;
          }
          allowRawDeviceRenumber = true;
        }
        verifiedPrefix = checkpoint;
      }
    }
    readPath = physicalPath;
  }
  let lineNumber = 0;
  let found: string | null = null;
  let verifiedThread = !verifySource;
  const visit = (line: string) => {
    lineNumber++;
    if (!verifiedThread) {
      try {
        const record = JSON.parse(line);
        if (record?.type === 'session_meta') {
          const parent = codexParentThreadId(record.payload);
          const expectedZstParent = verifiedCompressedDeviceShift && sourceIdentity?.zstMeta?.kind === 'child'
            ? sourceIdentity.zstMeta.parentThreadId
            : undefined;
          if (codexRawId(record.payload?.id) !== parsed.threadRawId
            || (expectedZstParent !== undefined && parent !== expectedZstParent)
            || (input.agentId !== null && !codexThreadBelongsToRootSession(
              parsed.threadRawId,
              parent,
              input.session?.id,
              parsed.rootScope,
              derivedRoot,
              rootTree,
            ))) return false;
          verifiedThread = true;
        }
      } catch { /* malformed source line */ }
    }
    if (lineNumber !== parsed.lineNum) return;
    if (!verifiedThread) return false;
    found = line;
    return false;
  };
  if (verifiedPrefix === null) {
    readCodexLines(readPath, visit);
    if (verifySource) {
      let sourceStatAfter: CodexStats;
      try { sourceStatAfter = codexStatSync(readPath); } catch { return null; }
      if (sourceStatBefore === null || !sameStat(sourceStatBefore, sourceStatAfter)
        || (!verifiedCompressedDeviceShift && !cursorIdentifiesCodexFile(sourceCursor, readPath, { metadataOnly: true }))) return null;
    }
  } else {
    try {
      readVerifiedCodexRawLines(readPath, verifiedPrefix, visit, {
        allowDeviceRenumber: allowRawDeviceRenumber,
        identity: sourceIdentity,
      });
    } catch { return null; }
  }
  const raw = found as string | null;
  let messageText: string | null = null;
  if (raw !== null) {
    try {
      const obj = JSON.parse(raw);
      const payload = obj?.payload ?? {};
      if (obj?.type === 'event_msg') {
        messageText = codexEventText(payload);
      } else if (obj?.type === 'response_item' && (payload.type === 'message' || payload.type === 'agent_message') && Array.isArray(payload.content)) {
        messageText = codexMessagePayloadText(payload);
      } else if (obj?.type === 'response_item' && payload.type === 'reasoning') {
        messageText = codexReasoningText(payload);
      }
    } catch { /* malformed source line */ }
  }
  return raw === null
    ? null
    : { text: raw, totalLength: raw.length, offset: 0, limit: raw.length, hasMore: false, messageText };
}

interface StandaloneCodexFileEntry {
  readonly path: string;
  readonly rawId: string;
  readonly parentId: string | null;
  readonly agentPath: string | null;
}

function readStandaloneCodexEntry(filePath: string): StandaloneCodexFileEntry | null {
  const normPath = normalize(filePath);
  const lower = normPath.toLowerCase();
  if (!lower.endsWith('.jsonl') && !lower.endsWith('.jsonl.zst')) return null;
  const inspected = inspectCodexPath(normPath, { noFollow: true });
  if (inspected.status !== 'ok' || !inspected.stat.isFile()) return null;

  let info: ReturnType<typeof readCodexRolloutInfo>;
  try {
    info = readCodexRolloutInfo(normPath);
  } catch {
    return null;
  }
  if (info.meta === null || info.guardian !== null) return null;
  const rawId = codexRawId(info.meta.id);
  if (rawId === null) return null;
  return {
    path: normPath,
    rawId,
    parentId: codexParentThreadId(info.meta),
    agentPath: codexAgentPath(info.meta),
  };
}

function buildStandaloneChildUnit(entry: StandaloneCodexFileEntry): IndexUnit | null {
  const sessionId = codexDbId(entry.rawId, null);
  if (!sessionId) return null;
  return {
    key: entry.path,
    sessionId,
    meta: {
      source: 'codex',
      guardian: false,
      standaloneAgentSession: true,
      parentThreadId: entry.parentId,
      threadRawId: entry.rawId,
      agentPath: entry.agentPath,
      rootScope: null,
      legacyGuardian: undefined,
      sessionIndexChanged: false,
      guardChildProjection: false,
    },
  };
}

function buildStandaloneRootTreeUnit(
  rootEntry: StandaloneCodexFileEntry,
  memberSpecs: readonly CodexTreeMemberSpec[],
): IndexUnit | null {
  const sessionId = codexDbId(rootEntry.rawId, null);
  if (!sessionId) return null;
  const rootNorm = normalize(rootEntry.path);
  const ordered = [
    memberSpecs.find((m) => normalize(m.path) === rootNorm)!,
    ...memberSpecs
      .filter((m) => normalize(m.path) !== rootNorm)
      .sort((a, b) => a.depth - b.depth || a.threadRawId.localeCompare(b.threadRawId) || a.path.localeCompare(b.path)),
  ];
  return {
    key: rootEntry.path,
    sessionId,
    meta: {
      kind: 'codex-root-tree',
      source: 'codex',
      guardian: false,
      parentThreadId: null,
      threadRawId: rootEntry.rawId,
      rootScope: null,
      sessionIndexChanged: false,
      members: ordered,
      spawnDirectory: buildCodexTreeSpawnDirectory(ordered),
    },
  };
}

/**
 * Leaves one file of each rollout, as an index pass does: the copy with the most
 * complete lines, or the first one on a tie. This also goes for compressed roots
 * that differ. An index pass can hold those back until they match; a folder that
 * is read once would lose the thread.
 */
function withoutOtherCodexCopies(entries: readonly StandaloneCodexFileEntry[]): StandaloneCodexFileEntry[] {
  const otherCopies = new Set<string>();
  for (const copies of codexFilesByRolloutName(entries).values()) {
    if (copies.length === 1) continue;
    let chosen = copies[0]!;
    let most = -1;
    for (const path of copies) {
      const { lines } = countCodexCopyLines(path, [], null);
      if (lines <= most) continue;
      most = lines;
      chosen = path;
    }
    for (const path of copies) if (path !== chosen) otherCopies.add(path);
  }
  return entries.filter(({ path }) => !otherCopies.has(path));
}

function discoverStandaloneCodex(targetPath: string): IndexUnit[] | null {
  const resolved = normalize(targetPath);
  const inspected = inspectCodexPath(resolved, { noFollow: true });
  if (inspected.status !== 'ok') return null;

  if (inspected.stat.isFile()) {
    const entry = readStandaloneCodexEntry(resolved);
    if (entry === null) return null;
    if (entry.parentId !== null) {
      if (entry.parentId === entry.rawId) return null;
      const childUnit = buildStandaloneChildUnit(entry);
      return childUnit === null ? null : [childUnit];
    }
    const rootUnit = buildStandaloneRootTreeUnit(entry, [{
      path: entry.path,
      threadRawId: entry.rawId,
      parentThreadId: null,
      parentAgentId: null,
      depth: 0,
      agentPath: null,
      guardian: false,
    }]);
    return rootUnit === null ? null : [rootUnit];
  }
  if (!inspected.stat.isDirectory()) return null;

  const found: StandaloneCodexFileEntry[] = [];
  const stack = [resolved];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let dirEntries;
    try {
      dirEntries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const dirEntry of dirEntries) {
      if (dirEntry.isSymbolicLink()) continue;
      const full = join(cur, dirEntry.name);
      if (dirEntry.isDirectory()) {
        stack.push(full);
      } else if (dirEntry.isFile()) {
        const parsed = readStandaloneCodexEntry(full);
        if (parsed !== null) found.push(parsed);
      }
    }
  }
  if (found.length === 0) return null;
  const entries = withoutOtherCodexCopies(found);

  const parentByRawId = new Map<string, string | null>();
  const rootsByRawId = new Map<string, StandaloneCodexFileEntry>();
  for (const entry of entries) {
    if (entry.parentId === null) {
      parentByRawId.set(entry.rawId, null);
      if (!rootsByRawId.has(entry.rawId)) rootsByRawId.set(entry.rawId, entry);
    } else if (!parentByRawId.has(entry.rawId)) {
      parentByRawId.set(entry.rawId, entry.parentId);
    }
  }

  const membersByRootRawId = new Map<string, CodexTreeMemberSpec[]>();
  const standaloneOrphans: StandaloneCodexFileEntry[] = [];
  for (const entry of entries) {
    if (entry.parentId === null) {
      const list = membersByRootRawId.get(entry.rawId) ?? [];
      list.push({
        path: entry.path,
        threadRawId: entry.rawId,
        parentThreadId: null,
        parentAgentId: null,
        depth: 0,
        agentPath: null,
        guardian: false,
      });
      membersByRootRawId.set(entry.rawId, list);
      continue;
    }
    const ancestry = resolveCodexAncestry(entry.rawId, entry.parentId, parentByRawId);
    if (ancestry.cyclic) continue;
    if (rootsByRawId.has(ancestry.rootRawId)) {
      const list = membersByRootRawId.get(ancestry.rootRawId) ?? [];
      list.push({
        path: entry.path,
        threadRawId: entry.rawId,
        parentThreadId: entry.parentId,
        parentAgentId: ancestry.calculatedDepth >= 2 ? codexDbId(entry.parentId, null) : null,
        depth: ancestry.calculatedDepth,
        agentPath: entry.agentPath,
        guardian: false,
      });
      membersByRootRawId.set(ancestry.rootRawId, list);
    } else {
      standaloneOrphans.push(entry);
    }
  }

  const units: IndexUnit[] = [];
  const sortedRoots = [...rootsByRawId.values()].sort((a, b) => a.path.localeCompare(b.path));
  for (const rootEntry of sortedRoots) {
    const specs = membersByRootRawId.get(rootEntry.rawId) ?? [];
    const u = buildStandaloneRootTreeUnit(rootEntry, specs);
    if (u !== null) units.push(u);
  }
  if (units.length === 0 && standaloneOrphans.length > 0) {
    for (const orphan of standaloneOrphans.sort((a, b) => a.path.localeCompare(b.path))) {
      const u = buildStandaloneChildUnit(orphan);
      if (u !== null) units.push(u);
    }
  }
  return units.length === 0 ? null : units;
}

export function createCodexProvider({
  rootDir,
  roots,
  homeDir = homedir(),
  cwd = process.cwd(),
  fingerprintChunkBytes = CODEX_FINGERPRINT_CHUNK_BYTES,
  maxCursorChunkHashes = CODEX_MAX_CURSOR_CHUNK_HASHES,
}: {
  rootDir?: string;
  roots?: readonly string[];
  homeDir?: string;
  cwd?: string;
  fingerprintChunkBytes?: number;
  maxCursorChunkHashes?: number;
} = {}): ProviderAdapter {
  const providerFingerprintLimits: CodexFingerprintLimits = {
    chunkBytes: fingerprintChunkBytes,
    maxChunks: maxCursorChunkHashes,
  };
  const usesRootSet = roots !== undefined;
  const rawList = usesRootSet
    ? roots
    : [rootDir ?? defaultCodexHome({ homeDir, cwd })];
  const rootEntries: CodexRootEntry[] = [];
  for (const candidate of rawList) {
    const normalized = normalizeCodexPath(candidate);
    rootEntries.push({
      rootDir: normalized,
      rootScope: null,
      aliases: [normalized],
    });
  }
  const descriptorRoot = rootDir ?? rootEntries[0]?.rootDir ?? defaultCodexHome({ homeDir, cwd });
  const sourceRoots = rootEntries.map((entry) => entry.rootDir);
  const resolvedRootEntries = (): CodexRootEntry[] => {
    if (!usesRootSet) return rootEntries;
    const grouped = new Map<string, CodexRootEntry>();
    for (const entry of rootEntries) {
      const canonical = canonicalCodexRoot(entry.rootDir);
      const physicalIdentity = codexDirectoryIdentity(canonical);
      const key = physicalIdentity === null ? `path:${codexPathKey(canonical)}` : `identity:${physicalIdentity}`;
      const existing = grouped.get(key);
      if (existing !== undefined) {
        existing.aliases.push(entry.rootDir);
      } else {
        grouped.set(key, {
          rootDir: canonical,
          rootScope: codexRootScope(canonical, homeDir),
          aliases: [...new Set([canonical, entry.rootDir])],
        });
      }
    }
    return [...grouped.values()];
  };

  const lastTreeStateByRootKey = new Map<string, CodexTreeCursorState>();
  const rememberRootTreeCursor = (unitKey: string, nextCursor: Cursor): void => {
    const treeState = extractCodexTreeState(nextCursor);
    if (treeState !== null) {
      if (lastTreeStateByRootKey.size >= 1024) {
        const oldest = lastTreeStateByRootKey.keys().next().value;
        if (oldest !== undefined) lastTreeStateByRootKey.delete(oldest);
      }
      lastTreeStateByRootKey.set(normalize(unitKey), treeState);
    }
  };
  const ownsUnitKey = (unitKey: string): boolean => {
    const normKey = normalize(unitKey);
    if (lastTreeStateByRootKey.has(normKey)) return true;
    const derived = deriveCodexRootFromSessionPath(normKey);
    if (derived === null) return false;
    const entries = resolvedRootEntries();
    const dk = codexPathKey(derived);
    const dck = codexPathKey(canonicalCodexRoot(derived));
    return entries.some((entry) => {
      const ek = codexPathKey(entry.rootDir);
      return ek === dk || ek === dck || entry.aliases.some((alias) => codexPathKey(alias) === dk);
    });
  };

  return {
    name,
    descriptor: { id: name, name: 'Codex', vendor: 'OpenAI', defaultRoot: descriptorRoot, color: '#10a37f' },
    indexVersionMarker: CODEX_CANONICAL_TRANSCRIPT_MARKER,
    watchHints: (unitKey: string, cursor?: Cursor): readonly string[] => {
      if (!ownsUnitKey(unitKey)) return [];
      const treeState = extractCodexTreeState(cursor ?? null)
        ?? lastTreeStateByRootKey.get(normalize(unitKey))
        ?? null;
      if (treeState === null) return [];
      const hints: string[] = [];
      if (!isCodexCompressedPath(unitKey) && existsSync(unitKey)) {
        hints.push(unitKey);
      }
      const activeChildren: { path: string; mtimeMs: number }[] = [];
      for (const memberPath of Object.keys(treeState.treeMembers)) {
        if (isCodexCompressedPath(memberPath)) continue;
        try {
          const st = statSync(memberPath);
          if (st.isFile()) {
            activeChildren.push({ path: memberPath, mtimeMs: st.mtimeMs });
          }
        } catch {
          /* ignore deleted or offline child rollouts */
        }
      }
      activeChildren.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
      for (const child of activeChildren) {
        hints.push(child.path);
      }
      return hints;
    },
    watchTargets: (configuredRoot) => (
      usesRootSet && sameCodexRootPath(configuredRoot, descriptorRoot) ? sourceRoots : [configuredRoot]
    ).flatMap((root) => [
      ...codexTranscriptDirs(root).map((dir) => ({ kind: 'tree' as const, path: dir, filter: TRANSCRIPT_FILE_FILTER })),
      { kind: 'file' as const, path: join(root, 'session_index.jsonl') },
    ]),
    discover: (input) => withCodexFingerprintLimits(providerFingerprintLimits, () => withCodexCursorDecodeCache(() => {
      const retained = new Set<string>();
      const ctx: DiscoverContext = {
        ...input,
        retainSession(id) {
          retained.add(id);
          input.retainSession?.(id);
        },
      };
      let entries = resolvedRootEntries();
      const configuredAliasKeys = new Set(entries.flatMap(entry => entry.aliases.map(codexPathKey)));
      const defaultRoot = lexicalCodexRoot(join(homeDir, '.codex'));
      const entryStatuses = new Map(entries.map(entry => [codexPathKey(entry.rootDir), checkDirStatus(entry.rootDir)]));
      const knownEntryStats = new Map<string, CodexStats | null>(entries.map(entry => {
        const key = codexPathKey(entry.rootDir);
        if (entryStatuses.get(key) !== 'exists') return [key, null];
        const inspected = inspectCodexPath(entry.rootDir);
        return [key, inspected.status === 'ok' && inspected.stat.isDirectory() && usableSourceIdentity(inspected.stat) ? inspected.stat : null];
      }));
      const knownEntries = new Map<string, string | null>(entries.map(entry => {
        const key = codexPathKey(entry.rootDir);
        const stat = knownEntryStats.get(key) ?? null;
        return [key, stat === null ? null : `${stat.devExact}:${stat.inoExact}:${stat.birthtimeMs}`];
      }));
      const missingEntries = entries.filter(entry => entryStatuses.get(codexPathKey(entry.rootDir)) === 'missing');
      const entryForRootPath = (rootPath: string): CodexRootEntry | undefined => {
        const rk = codexPathKey(rootPath);
        const ck = codexPathKey(canonicalCodexRoot(rootPath));
        return entries.find(entry => {
          const ek = codexPathKey(entry.rootDir);
          return ek === rk || ek === ck;
        });
      };
      const prior = (ctx.indexedSessions?.() ?? []).map(session => {
        const cursor = ctx.previousCursor?.(session.jsonlPath) ?? ctx.lastCursor(session.jsonlPath);
        const storeParsed = parseCodexStore(cursor);
        const store = storeParsed.status === 'valid' ? storeParsed.store : null;
        const invalidStore = storeParsed.status === 'invalid';
        return {
          session, store, invalidStore, cursor, root: deriveCodexRootFromSessionPath(session.jsonlPath),
          hasCursor: cursor !== null, file: store === null && !invalidStore ? codexFileIdentity(cursor) : null,
          legacyMtime: cursor === null ? Number.NaN : Number(/^([^:]+):\d+$/.exec(cursor)?.[1]),
        };
      });
      const itemsByStoreKey = new Map<string, typeof prior>();
      for (const item of prior) {
        if (item.store === null) continue;
        const key = codexStoreKey(item.store);
        const list = itemsByStoreKey.get(key) ?? [];
        list.push(item);
        itemsByStoreKey.set(key, list);
      }
      // Both witness selection and session discovery consult this evidence.
      // A failed read lasts only for this discovery. Never reuse a result
      // across different target directories or different historical cursors.
      const archiveChecks = new Map<string, { cursor: string; proof: CodexArchiveProof | null }>();
      const checkArchive: typeof verifyCodexArchive = (path, cursor, rootDir) => {
        const key = `${rootDir}\0${path}`;
        const cached = archiveChecks.get(key);
        if (cached?.cursor === cursor) return cached.proof;
        const proof = verifyCodexArchive(path, cursor, rootDir);
        archiveChecks.set(key, { cursor, proof });
        return proof;
      };
      type StoreMatch = { entry: CodexRootEntry; continuity: 'exact' | 'device-shifted'; liveIdentity: string };
      const matchStoreToEntry = (
        store: CodexStoreCheckpoint,
        storeItems: readonly typeof prior[number][],
      ): StoreMatch | null => {
        for (const entry of entries) {
          const key = codexPathKey(entry.rootDir);
          const stat = knownEntryStats.get(key) ?? null;
          const liveIdentity = knownEntries.get(key) ?? null;
          if (liveIdentity === null) continue;
          if (codexDirectoryContinuity(store, stat) === 'exact') {
            return { entry, continuity: 'exact', liveIdentity };
          }
        }
        const shiftedCandidates: { entry: CodexRootEntry; liveIdentity: string; directRootMatch: boolean }[] = [];
        const aliases = new Set(storeItems.flatMap(item => item.store!.aliases.map(codexPathKey)));
        for (const entry of entries) {
          const key = codexPathKey(entry.rootDir);
          const stat = knownEntryStats.get(key) ?? null;
          const liveIdentity = knownEntries.get(key) ?? null;
          if (liveIdentity === null) continue;
          if (codexDirectoryContinuity(store, stat) !== 'device-shifted') continue;
          const hasAliasMatch = entry.aliases.some(alias => aliases.has(codexPathKey(alias)));
          const hasDirectRootMatch = storeItems.some(item => {
            if (item.root === null) return false;
            const expected = entryForRootPath(item.root);
            return expected !== undefined && codexPathKey(expected.rootDir) === key;
          });
          if (!hasDirectRootMatch && !hasAliasMatch) continue;
          const hasWitness = storeItems.some(item => {
            if (item.root === null || item.cursor === null) return false;
            const expected = entryForRootPath(item.root);
            const itemMatchesEntry = (expected !== undefined && codexPathKey(expected.rootDir) === key) || hasAliasMatch;
            if (!itemMatchesEntry) return false;
            const rel = relative(item.root, item.session.jsonlPath);
            if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false;
            const candidatePath = codexPathKey(item.root) === key
              ? item.session.jsonlPath
              : normalize(join(entry.rootDir, rel));
            const sessionScope = /^codex:([^:]+):[^:]+$/.exec(item.session.sessionId)?.[1] ?? null;
            const continuity = verifyCodexMemberContinuity(candidatePath, item.cursor, item.session.sessionId, sessionScope, {
              rootDir: entry.rootDir,
              allowDeviceShift: true,
              requireUnshared: true,
            });
            if (continuity.status === 'mismatch' && continuity.reason === 'missing' && !isCodexCompressedPath(candidatePath)) {
              const proof = checkArchive(candidatePath, item.cursor, entry.rootDir);
              return proof !== null && proof.info.meta !== null
                && codexDbId(codexRawId(proof.info.meta.id), sessionScope) === item.session.sessionId
                && !codexParentThreadId(proof.info.meta);
            }
            return continuity.status === 'device-shifted' || continuity.status === 'exact';
          });
          if (hasWitness) {
            shiftedCandidates.push({ entry, liveIdentity, directRootMatch: hasDirectRootMatch });
          }
        }
        const preferred = shiftedCandidates.find(c => c.directRootMatch) ?? shiftedCandidates[0];
        return preferred === undefined ? null : { entry: preferred.entry, continuity: 'device-shifted', liveIdentity: preferred.liveIdentity };
      };
      const activeAliasIdentity = new Map<string, string>();
      for (const entry of entries) {
        const identity = knownEntries.get(codexPathKey(entry.rootDir));
        if (identity !== null && identity !== undefined) {
          for (const alias of entry.aliases) activeAliasIdentity.set(codexPathKey(alias), identity);
        }
      }
      const matchedStores = new Map<string, StoreMatch>();
      const verifiedStoreIdentitiesByRoot = new Map<string, Set<string>>();
      const shiftedOwnersByRoot = new Map<string, Map<string, string>>();
      // Visit each store once, including groups with no successful witness.
      for (const [storeKey, items] of itemsByStoreKey) {
        const match = matchStoreToEntry(items[0]!.store!, items);
        if (match === null) continue;
        matchedStores.set(storeKey, match);
        const rootKey = codexPathKey(match.entry.rootDir);
        const set = verifiedStoreIdentitiesByRoot.get(rootKey) ?? new Set<string>();
        set.add(storeKey);
        verifiedStoreIdentitiesByRoot.set(rootKey, set);
        if (match.continuity === 'device-shifted') {
          // Settled siblings under the same directory keep their normal
          // compression and replacement rules.
          const owners = shiftedOwnersByRoot.get(rootKey) ?? new Map<string, string>();
          for (const { session } of items) {
            owners.set(session.sessionId, session.sessionId);
            for (const member of session.memberSessionIds ?? []) owners.set(member, session.sessionId);
          }
          shiftedOwnersByRoot.set(rootKey, owners);
        }
      }
      const prunedAliasesByIdentity = new Map<string, Set<string>>();
      if (ctx.force === true) {
        for (const { store } of prior) {
          const match = store === null ? undefined : matchedStores.get(codexStoreKey(store));
          if (store === null || match === undefined) continue;
          for (const alias of store.aliases) {
            const activeIdentity = activeAliasIdentity.get(codexPathKey(alias));
            if (activeIdentity === undefined || activeIdentity === match.liveIdentity) continue;
            const aliases = prunedAliasesByIdentity.get(match.liveIdentity) ?? new Set<string>();
            aliases.add(codexPathKey(alias));
            prunedAliasesByIdentity.set(match.liveIdentity, aliases);
          }
        }
      }
      const aliasesByIdentity = new Map<string, Set<string>>();
      // A path may be selected again after a refresh through a different alias.
      // Keep previous alias evidence attached to the directory that was indexed.
      for (const { store } of prior) {
        const match = store === null ? undefined : matchedStores.get(codexStoreKey(store));
        if (store === null || match === undefined) continue;
        const aliases = aliasesByIdentity.get(match.liveIdentity) ?? new Set<string>();
        const pruned = prunedAliasesByIdentity.get(match.liveIdentity);
        for (const alias of store.aliases) {
          if (!pruned?.has(codexPathKey(alias))) aliases.add(alias);
        }
        aliasesByIdentity.set(match.liveIdentity, aliases);
      }
      const unavailable = (session: typeof prior[number]['session'], error: string): void => {
        ctx.retainSession?.(session.sessionId);
        ctx.reportIncompleteInventory?.({ path: session.jsonlPath, error });
      };
      const incomingBareRoot = entries.find(entry => entry.rootScope === null)?.rootDir;
      const defaultTarget = tryRealpath(defaultRoot) ?? defaultRoot;
      const retainedBareRoots = new Set<string>();
      const blockedRoots = new Set<string>();
      const blockRoot = (rootPath: string): void => {
        blockedRoots.add(codexPathKey(rootPath));
        blockedRoots.add(codexPathKey(canonicalCodexRoot(rootPath)));
      };
      const quarantinedSessionsByRoot = new Map<string, Set<string>>();
      const addQuarantined = (rootKey: string, sessionId: string): void => {
        const set = quarantinedSessionsByRoot.get(rootKey) ?? new Set<string>();
        set.add(sessionId);
        quarantinedSessionsByRoot.set(rootKey, set);
      };
      const recoveredRoots = new Map<string, string>();
      const confirmedGuardians = new Map<string, { sessionId: string; mtime: number }>();
      const verifiedLegacyRoots = new Set<string>();
      const shiftedLegacyDevsByRoot = new Map<string, Set<string>>();
      const verifiedLegacyPrior = new Set<typeof prior[number]>();
      const exactLegacyPrior = new Set<typeof prior[number]>();
      const roundedLegacyPrior = new Set<typeof prior[number]>();
      const legacyMismatchReason = new Map<typeof prior[number], 'missing' | 'symlink' | 'error' | 'invalid-cursor' | 'unverified'>();

      // First pass over legacy (store === null) priors: detect exact or
      // independently verified device-shifted rollouts and catch conflicts.
      for (const item of prior) {
        const { session, file, cursor, root, store, invalidStore } = item;
        if (store !== null || invalidStore || root === null) continue;
        const targetEntry = entryForRootPath(root);
        if (targetEntry === undefined) continue;
        const targetKey = codexPathKey(targetEntry.rootDir);
        if (knownEntries.get(targetKey) == null) continue;
        const exactDirect = codexFileMatches(file, session.jsonlPath, { unshared: true })
          || (codexPathKey(root) !== codexPathKey(targetEntry.rootDir)
            && codexFileMatches(file, normalize(join(targetEntry.rootDir, relative(root, session.jsonlPath))), { unshared: true }));
        if (exactDirect || hasRenamedCodexRollout(file, session.jsonlPath)) {
          verifiedLegacyRoots.add(codexPathKey(root));
          verifiedLegacyPrior.add(item);
          exactLegacyPrior.add(item);
          continue;
        }
        if (codexRoundedLegacyArchiveMatches(file, session.jsonlPath)) {
          roundedLegacyPrior.add(item);
          continue;
        }
        const candidatePath = codexPathKey(root) === codexPathKey(targetEntry.rootDir)
          ? session.jsonlPath
          : normalize(join(targetEntry.rootDir, relative(root, session.jsonlPath)));
        const sessionScope = /^codex:([^:]+):[^:]+$/.exec(session.sessionId)?.[1] ?? null;
        const continuity = verifyCodexMemberContinuity(candidatePath, cursor, session.sessionId, sessionScope, {
          rootDir: targetEntry.rootDir,
          allowDeviceShift: true,
          requireUnshared: true,
        });
        if (continuity.status === 'device-shifted' && file !== null) {
          verifiedLegacyRoots.add(codexPathKey(root));
          verifiedLegacyPrior.add(item);
          const devs = shiftedLegacyDevsByRoot.get(targetKey) ?? new Set<string>();
          devs.add(file.device);
          shiftedLegacyDevsByRoot.set(targetKey, devs);
        } else if (continuity.status === 'mismatch') {
          legacyMismatchReason.set(item, continuity.reason);
        }
      }

      // A witness proves its directory, not another group's contents. Only
      // isolate unwitnessed checkpoints at their original, unambiguous path.
      // They never contribute witnesses, aliases or default ownership.
      const isolatedStores = new Set<string>();
      for (const [key, items] of itemsByStoreKey) {
        if (matchedStores.has(key)) continue;
        const { root, store } = items[0]!;
        if (!root || !store) continue;
        const rootKey = codexPathKey(root);
        if (!verifiedStoreIdentitiesByRoot.has(rootKey)
          || codexDirectoryContinuity(store, knownEntryStats.get(rootKey) ?? null) !== 'device-shifted') continue;
        const identity = knownEntries.get(rootKey);
        if (items.every(item => item.root !== null && codexPathKey(item.root) === rootKey
          && item.store!.aliases.every(alias => {
            const aliasKey = codexPathKey(alias);
            return !configuredAliasKeys.has(aliasKey) || activeAliasIdentity.get(aliasKey) === identity;
          }))) isolatedStores.add(key);
      }

      // Check per-root store continuity & conflicts before evaluating displacements.
      const conflictedLegacyRoots = new Set<string>();
      const confirmedStoreRoots = new Set<string>();
      const confirmedLegacyShiftedRoots = new Set<string>();
      const mismatchedStoreEntries = new Set<string>();
      for (const { store, invalidStore, root } of prior) {
        if (!invalidStore && (store === null || matchedStores.has(codexStoreKey(store))
          || isolatedStores.has(codexStoreKey(store)))) continue;
        if (root !== null) {
          const direct = entryForRootPath(root);
          if (direct !== undefined && knownEntries.get(codexPathKey(direct.rootDir)) != null) {
            mismatchedStoreEntries.add(codexPathKey(direct.rootDir));
          }
        }
        if (store !== null) {
          for (const alias of store.aliases) {
            const ak = codexPathKey(alias);
            const direct = entries.find(e => e.aliases.some(a => codexPathKey(a) === ak));
            if (direct !== undefined) mismatchedStoreEntries.add(codexPathKey(direct.rootDir));
          }
        }
      }
      for (const entry of entries) {
        const key = codexPathKey(entry.rootDir);
        const hasStoreMatch = (verifiedStoreIdentitiesByRoot.get(key)?.size ?? 0) > 0;
        const hasStoreMismatch = mismatchedStoreEntries.has(key);
        const shiftedDevs = shiftedLegacyDevsByRoot.get(key) ?? new Set<string>();
        if (hasStoreMismatch || shiftedDevs.size > 1) {
          if (shiftedDevs.size > 1) conflictedLegacyRoots.add(key);
          blockRoot(entry.rootDir);
        } else {
          if (hasStoreMatch) confirmedStoreRoots.add(key);
          if (shiftedDevs.size === 1) confirmedLegacyShiftedRoots.add(key);
        }
      }

      let defaultDisplaced = false;
      for (const item of prior) {
        const { session, file, cursor, hasCursor, legacyMtime, root, store, invalidStore } = item;
        if (root === null) continue;
        const canonicalRoot = canonicalCodexRoot(root);
        const rootIdentity = knownEntries.get(codexPathKey(root));
        const directEntry = entryForRootPath(root);
        const directKey = directEntry === undefined ? null : codexPathKey(directEntry.rootDir);
        const effectiveRootIdentity = rootIdentity ?? knownEntries.get(codexPathKey(canonicalRoot));
        const storeMatch = store === null ? undefined : matchedStores.get(codexStoreKey(store));
        const reachedByAlias = storeMatch !== undefined;
        const isolated = store !== null && isolatedStores.has(codexStoreKey(store));
        // A vanished member is absent from enumeration. Retain its identity
        // before the census so a different file cannot claim it.
        const missing = storeMatch?.continuity === 'device-shifted'
          && codexPathKey(storeMatch.entry.rootDir) === codexPathKey(root)
          && inspectCodexPath(session.jsonlPath, { noFollow: true }).status !== 'ok'
          && (isCodexCompressedPath(session.jsonlPath) || cursor === null
            || !checkArchive(session.jsonlPath, cursor, storeMatch.entry.rootDir));
        if (isolated || missing) {
          unavailable(session, 'Codex rollout no longer matches its historical source after a device change');
          addQuarantined(codexPathKey(root), session.sessionId);
          if (isolated) continue;
        }
        if (missingEntries.some(entry => (
          store !== null ? store.aliases.some(alias => codexPathKey(alias) === codexPathKey(entry.rootDir)) && !reachedByAlias
            : codexPathKey(canonicalCodexRoot(entry.rootDir)) === codexPathKey(canonicalRoot)
        ))) {
          unavailable(session, 'Source folder is unavailable');
        } else if (store !== null && !reachedByAlias
          && store.aliases.some(alias => configuredAliasKeys.has(codexPathKey(alias)))) {
          unavailable(session, 'Codex alias no longer matches its historical source');
        } else if (invalidStore || (directKey !== null && blockedRoots.has(directKey))) {
          unavailable(session, 'Codex store no longer matches its historical source');
        }
        const rootConflicted = directKey !== null && (conflictedLegacyRoots.has(directKey) || mismatchedStoreEntries.has(directKey));
        // A rounded archive vouches for its own file like an exact one, so a
        // custom root keeps the same scoped session ids for either kind.
        const sourceMatches = store === null && !invalidStore && !rootConflicted
          && (verifiedLegacyPrior.has(item) || roundedLegacyPrior.has(item));
        const legacyPhysicalCustom = store === null && !invalidStore
          && codexPathKey(root) !== codexPathKey(defaultRoot)
          && codexPathKey(canonicalRoot) !== codexPathKey(defaultTarget)
          && effectiveRootIdentity != null
          && !rootConflicted
          && (sourceMatches || verifiedLegacyRoots.has(codexPathKey(root)));
        // Pre-feature cursors used lexical paths even through a symlink. A
        // verified different physical path is the documented custom migration.
        const historicalDefault = usesRootSet && !invalidStore && (store?.defaultOwner ?? !legacyPhysicalCustom);
        const bareStat = incomingBareRoot === undefined ? null : (knownEntryStats.get(codexPathKey(incomingBareRoot)) ?? null);
        const defaultAliasMatches = incomingBareRoot !== undefined && codexPathKey(root) === codexPathKey(defaultRoot)
          && codexPathKey(tryRealpath(root) ?? root) === codexPathKey(incomingBareRoot)
          && !invalidStore
          && (store === null
            ? sourceMatches
            : (codexDirectoryContinuity(store, bareStat) === 'exact'
              || (storeMatch !== undefined && codexPathKey(storeMatch.entry.rootDir) === codexPathKey(incomingBareRoot))));
        // Old guardian rows can have only the pre-v3 mtime/line checkpoint.
        // During replay, recognize their persisted self membership plus the
        // unchanged lexical file and its explicit native guardian ID.
        const legacyGuardianMatches = rootIdentity != null && ctx.snapshotRequired && Number.isFinite(legacyMtime)
          && session.memberSessionIds?.includes(session.sessionId)
          && matchesLegacyGuardian(session.jsonlPath, session.sessionId, legacyMtime);
        if (legacyGuardianMatches) confirmedGuardians.set(session.jsonlPath, { sessionId: session.sessionId, mtime: legacyMtime });
        const storeMatchesDirectEntry = store !== null && storeMatch !== undefined
          && (rootIdentity != null
            ? codexPathKey(storeMatch.entry.rootDir) === codexPathKey(root)
            : directKey !== null && codexPathKey(storeMatch.entry.rootDir) === directKey);
        const deletedStandaloneOnVerifiedRoot = legacyMismatchReason.get(item) === 'missing'
          && !invalidStore && !rootConflicted && directKey !== null
          && (confirmedStoreRoots.has(directKey)
            || verifiedLegacyRoots.has(codexPathKey(root))
            || confirmedLegacyShiftedRoots.has(directKey));
        const rootConfirmedForLegacy = !invalidStore && !rootConflicted && directKey !== null && (
          confirmedStoreRoots.has(directKey)
          || exactLegacyPrior.has(item)
          || roundedLegacyPrior.has(item)
          || deletedStandaloneOnVerifiedRoot
          || (verifiedLegacyRoots.has(codexPathKey(root)) && verifiedLegacyPrior.has(item))
        );
        const currentStoreMatches = invalidStore
          ? false
          : store !== null
            ? storeMatchesDirectEntry && !rootConflicted
            : rootConfirmedForLegacy || legacyGuardianMatches;
        const recoverStore = () => entries.find(entry => {
          const eKey = codexPathKey(entry.rootDir);
          const stat = knownEntryStats.get(eKey) ?? null;
          if (stat === null || mismatchedStoreEntries.has(eKey) || conflictedLegacyRoots.has(eKey)) return false;
          if (invalidStore) return false;
          if (store !== null) {
            return codexDirectoryContinuity(store, stat) === 'exact'
              || (storeMatch !== undefined && codexPathKey(storeMatch.entry.rootDir) === eKey);
          }
          const relocated = join(entry.rootDir, relative(root, session.jsonlPath));
          if (codexFileMatches(file, relocated, { unshared: true })) return true;
          const sessionScope = /^codex:([^:]+):[^:]+$/.exec(session.sessionId)?.[1] ?? null;
          return verifyCodexMemberContinuity(relocated, cursor, session.sessionId, sessionScope, {
            rootDir: entry.rootDir,
            allowDeviceShift: true,
            requireUnshared: true,
          }).status !== 'mismatch';
        })?.rootDir;
        let recoveredRoot: string | undefined;
        if (/^codex:[^:]+$/.test(session.sessionId) && historicalDefault && !legacyGuardianMatches
          && (codexPathKey(root) !== codexPathKey(defaultTarget) || !currentStoreMatches)
          && !defaultAliasMatches) {
          defaultDisplaced = true;
          recoveredRoot = currentStoreMatches && rootIdentity != null
            ? (entries.find(entry => codexPathKey(entry.rootDir) === codexPathKey(root))?.rootDir ?? root)
            : recoverStore();
          if (recoveredRoot !== undefined) {
            retainedBareRoots.add(recoveredRoot);
            recoveredRoots.set(session.sessionId, recoveredRoot);
          }
          else if (incomingBareRoot !== undefined) {
            unavailable(session, 'Codex default home changed before its indexed session could be reconciled');
          }
        }
        if (rootIdentity != null && (invalidStore || (store !== null ? (!storeMatchesDirectEntry || rootConflicted)
          : hasCursor && !currentStoreMatches))) {
          if (recoveredRoot !== undefined && codexPathKey(recoveredRoot) !== codexPathKey(root)
            && incomingBareRoot !== undefined && codexPathKey(root) === codexPathKey(incomingBareRoot)) continue;
          unavailable(session, 'Codex store no longer matches its historical source');
          const rootConfirmedElsewhere = directKey !== null
            && (confirmedStoreRoots.has(directKey) || confirmedLegacyShiftedRoots.has(directKey)
              || (!conflictedLegacyRoots.has(directKey) && verifiedLegacyRoots.has(codexPathKey(root))));
          if (rootConflicted) {
            blockRoot(canonicalRoot);
            if (directEntry !== undefined) blockRoot(directEntry.rootDir);
          } else if (invalidStore || store !== null || !usesRootSet) {
            if (!rootConfirmedElsewhere || invalidStore || store !== null) {
              blockedRoots.add(codexPathKey(canonicalRoot));
            } else {
              if (directKey !== null) addQuarantined(directKey, session.sessionId);
            }
          } else {
            if (directKey !== null && rootConfirmedElsewhere) addQuarantined(directKey, session.sessionId);
          }
        }
      }
      if (retainedBareRoots.size > 1) {
        retainedBareRoots.clear();
        for (const { session } of prior) {
          if (/^codex:[^:]+$/.test(session.sessionId)) {
            unavailable(session, 'Multiple Codex stores claim historical bare IDs');
          }
        }
      }
      if (defaultDisplaced) {
        entries = entries.map(entry => ({
          ...entry,
          rootScope: retainedBareRoots.has(entry.rootDir) ? null : entry.rootScope
            ?? codexScopedRootId(entry.rootDir),
        }));
      }
      entries = entries.filter(entry => !blockedRoots.has(codexPathKey(entry.rootDir)));
      const discoverEntry = (
        entry: CodexRootEntry,
        discoveryContext: DiscoverContext,
        { isCensusPass = false, censusTargetSessionIds }: {
          isCensusPass?: boolean;
          censusTargetSessionIds?: ReadonlySet<string>;
        } = {},
      ) => {
        const entryKey = codexPathKey(entry.rootDir);
        const identity = knownEntries.get(entryKey);
        const pruned = identity == null ? undefined : prunedAliasesByIdentity.get(identity);
        const aliases = new Set([
          ...entry.aliases,
          ...(identity == null ? [] : [...aliasesByIdentity.get(identity) ?? []].filter(alias => !pruned?.has(codexPathKey(alias)))),
        ]);
        const verifiedStoreIdentities = verifiedStoreIdentitiesByRoot.get(entryKey) ?? new Set<string>();
        const entryDirContinuity = shiftedOwnersByRoot.has(entryKey) || confirmedLegacyShiftedRoots.has(entryKey)
          ? 'device-shifted'
          : 'exact';
        const allowLegacyDeviceShift = confirmedStoreRoots.has(entryKey) || confirmedLegacyShiftedRoots.has(entryKey);
        const entryStat = knownEntryStats.get(entryKey) ?? null;
        return discoverAtRoot(entry.rootDir, entry.rootScope, discoveryContext, {
          usesRootSet,
          aliases: entry.aliases,
          homeDir,
          recoveredRoots,
          retainedBareRoots,
          confirmedGuardians,
          verifiedStoreIdentities,
          checkArchive,
          shiftedOwners: shiftedOwnersByRoot.get(entryKey),
          dirContinuity: entryDirContinuity,
          allowLegacyDeviceShift,
          quarantinedSessionIds: quarantinedSessionsByRoot.get(entryKey) ?? new Set<string>(),
          isCensusPass,
          censusTargetSessionIds,
          storeSuffix: codexStoreSuffix(
            identity,
            [...aliases],
            entry.rootScope === null && (usesRootSet || codexPathKey(lexicalCodexRoot(entry.rootDir)) === codexPathKey(defaultRoot)),
            entryStat?.birthtimeNsExact,
          ),
        });
      };
      const discovered = entries.flatMap(entry => discoverEntry(entry, ctx));
      // A child writes message UUIDs keyed by its own thread, even though
      // its projection belongs to the parent. A guardian deletes by thread
      // without a projection sessionId at all. Protect both after all roots
      // have reported retention, including any migration census.
      const protectRetained = (units: IndexUnit[]): IndexUnit[] => {
        if (retained.size === 0) return units;
        const members = new Map(prior.map(({ session }) => [session.sessionId, session.memberSessionIds]));
        const claimants = new Map<string, string[]>();
        const unitThreadIds = (unit: IndexUnit): string[] => {
          const meta = unit.meta as {
            threadRawId?: string;
            guardianThreadRawId?: string;
            rootScope?: string | null;
            members?: readonly CodexTreeMemberSpec[];
            guardianRetractions?: readonly CodexGuardianRetractionSpec[];
          };
          if (Array.isArray(meta.members) && meta.members.length > 0) {
            return meta.members
              .map((m) => codexDbId(m.threadRawId, meta.rootScope))
              .filter((id): id is string => id !== null);
          }
          const ids: string[] = [];
          const single = codexDbId(meta.guardianThreadRawId ?? meta.threadRawId, meta.rootScope);
          if (single) ids.push(single);
          for (const g of meta.guardianRetractions ?? []) {
            const gid = codexDbId(g.threadRawId, meta.rootScope);
            if (gid) ids.push(gid);
          }
          return ids;
        };
        for (const unit of units) {
          if (!unit.sessionId) continue;
          for (const id of unitThreadIds(unit)) {
            const owners = claimants.get(id) ?? [];
            owners.push(unit.sessionId);
            claimants.set(id, owners);
          }
        }
        const protectedIds = new Set<string>();
        // Set iteration also visits newly retained owners. Withhold the
        // complete family if it would reassign a protected thread.
        for (const owner of retained) {
          for (const id of [owner, ...(members.get(owner) ?? [])]) {
            protectedIds.add(id);
            for (const claimant of claimants.get(id) ?? []) {
              if (!retained.has(claimant)) ctx.retainSession?.(claimant);
            }
          }
        }
        return units.filter(unit => unit.sessionId !== '' || !unitThreadIds(unit).some(id => protectedIds.has(id)))
          .map(unit => ({ ...unit, meta: { ...(unit.meta as object), protectedThreadIds: protectedIds } }));
      };
      // A scope migration can retract an old sessionId (e.g. bare `codex:<id>`)
      // that is simultaneously claimed by another configured root in the same pass
      // (e.g. default `~/.codex` with an identical copied thread ID). Bind the
      // migrating unit family and the reclaiming bare-root family into ONE
      // atomicGroup (with retracting migration units sorted first) so both
      // publish or roll back together in a single transaction.
      const migrationUnits = discovered.filter((unit) => (unit.retractSessionIds?.length ?? 0) > 0);
      const bareRoots = entries.filter((entry) => entry.rootScope === null);
      if (migrationUnits.length === 0) return protectRetained(discovered);

      const migrationGroupByRetractedId = new Map<string, string>();
      const migrationGroupKeys = new Set<string>();
      for (const unit of migrationUnits) {
        if (!unit.atomicGroup) continue;
        migrationGroupKeys.add(unit.atomicGroup);
        for (const retractedId of unit.retractSessionIds ?? []) {
          migrationGroupByRetractedId.set(retractedId, unit.atomicGroup);
        }
      }

      const retractedIds = new Set(migrationGroupByRetractedId.keys());
      const bareReplays = bareRoots.length > 0 && retractedIds.size > 0
        ? bareRoots
          .flatMap((entry) => discoverEntry(entry, {
            ...ctx,
            changedPaths: undefined,
            previousCursor: undefined,
          }, { isCensusPass: true, censusTargetSessionIds: retractedIds }))
          .filter((unit) => retractedIds.has(unit.sessionId))
        : [];
      const reclaimedBareParents = new Set(bareReplays.flatMap(unit => {
        const meta = unit.meta as { parentThreadId?: string | null; threadRawId?: string } | undefined;
        return meta?.parentThreadId ? [] : [meta?.threadRawId].filter((id): id is string => id !== undefined);
      }));
      const completeBareReplays = bareReplays.filter(unit => {
        const parentThreadId = (unit.meta as { parentThreadId?: string | null } | undefined)?.parentThreadId;
        return !parentThreadId || reclaimedBareParents.has(parentThreadId);
      });

      const isMigratingUnit = (unit: IndexUnit): boolean => (
        (unit.retractSessionIds?.length ?? 0) > 0
        || (unit.atomicGroup !== undefined && migrationGroupKeys.has(unit.atomicGroup))
      );

      const filtered = discovered.filter((unit) => isMigratingUnit(unit) || !retractedIds.has(unit.sessionId));
      const mergedReplays = completeBareReplays.map((unit) => {
        const unitMeta = unit.meta as { parentThreadId?: string | null } | undefined;
        const sharedGroup = migrationGroupByRetractedId.get(unit.sessionId) ?? `reclaim-bare:${unit.sessionId}`;
        return {
          ...unit,
          atomicGroup: sharedGroup,
          meta: {
            ...(unit.meta as object),
            forceSnapshot: true,
            replaceSnapshot: !unitMeta?.parentThreadId,
          },
        };
      });

      const replaySet = new Set<IndexUnit>(mergedReplays);
      const sortRank = (unit: IndexUnit): number => (
        !replaySet.has(unit) && isMigratingUnit(unit) ? 0
          : replaySet.has(unit) ? 1
            : 2
      );
      return protectRetained([...filtered, ...mergedReplays].sort((a, b) => {
        const rankDiff = sortRank(a) - sortRank(b);
        if (rankDiff !== 0) return rankDiff;
        const aIsChild = (a.meta as { parentThreadId?: string | null } | undefined)?.parentThreadId ? 1 : 0;
        const bIsChild = (b.meta as { parentThreadId?: string | null } | undefined)?.parentThreadId ? 1 : 0;
        return aIsChild - bIsChild;
      }));
    })),
    discoverStandalone: discoverStandaloneCodex,
    *parse(unit, cursor, metrics?: CodexParseMetrics, testHooks?: CodexParseTestHooks) {
      if (parseCodexStore(cursor).status === 'invalid') {
        throw new RetryableSourceReadError(unit.key, 'Codex store checkpoint is invalid');
      }
      const sourceMeta = unit.meta as {
        storeSuffix?: string; storeOnly?: boolean; rootScope?: string | null; legacyGuardian?: { sessionId: string; mtime: number };
      } | undefined;
      const storeSuffix = sourceMeta?.storeSuffix;
      if (storeSuffix === undefined) {
        const directRes = yield* parse(unit, cursor, metrics, testHooks, providerFingerprintLimits);
        rememberRootTreeCursor(unit.key, directRes);
        return directRes;
      }
      const storeParsed = parseCodexStore(storeSuffix);
      if (storeParsed.status === 'invalid') {
        throw new RetryableSourceReadError(unit.key, 'Codex store checkpoint is invalid');
      }
      const store = storeParsed.status === 'valid' ? storeParsed.store : null;
      const root = deriveCodexRootFromSessionPath(unit.key);
      const requireStore = () => {
        if (store !== null && root !== null) {
          const inspected = inspectCodexPath(root);
          const liveStat = inspected.status === 'ok' && inspected.stat.isDirectory() && usableSourceIdentity(inspected.stat)
            ? inspected.stat
            : null;
          if (codexDirectoryContinuity(store, liveStat) !== 'exact') {
            throw new RetryableSourceReadError(unit.key, 'Codex store changed during indexing');
          }
        }
      };
      requireStore();
      const legacyGuardian = sourceMeta?.legacyGuardian;
      if (legacyGuardian !== undefined && !matchesLegacyGuardian(unit.key, legacyGuardian.sessionId, legacyGuardian.mtime)) {
        throw new RetryableSourceReadError(unit.key, 'Codex guardian changed before its previous rows could be retracted');
      }
      if (sourceMeta?.storeOnly) {
        if (cursor === null || codexCursorSignatureDiffers(cursor, unit.key, sourceMeta.rootScope)) {
          throw new RetryableSourceReadError(unit.key, 'Codex rollout changed before its store checkpoint could be recorded');
        }
        const treeState = extractCodexTreeState(cursor);
        if (treeState !== null) {
          for (const [mp, mc] of Object.entries(treeState.treeMembers)) {
            if (inspectCodexPath(mp, { noFollow: true }).status === 'ok'
              && codexCursorSignatureDiffers(mc, mp, sourceMeta.rootScope)) {
              throw new RetryableSourceReadError(mp, 'Codex rollout changed before its store checkpoint could be recorded');
            }
          }
        }
      }
      const result = sourceMeta?.storeOnly
        ? cursor
        : yield* parse(unit, cursor, metrics, testHooks, providerFingerprintLimits);
      requireStore();
      if (result === null) return null;
      if (!sourceMeta?.storeOnly && result === cursor) {
        try {
          if (cursor === null || codexCursorSignatureDiffers(cursor, unit.key, sourceMeta?.rootScope ?? null)) {
            return result;
          }
        } catch {
          // If the source became unreadable right after parse() returned the old
          // cursor unchanged, preserve both old legs instead of splitting them.
          return result;
        }
      }
      const withStore = result.split(CODEX_STORE_CURSOR_TAG)[0] + storeSuffix;
      rememberRootTreeCursor(unit.key, withStore);
      return withStore;
    },
    raw: (input) => withCodexFingerprintLimits(providerFingerprintLimits, () => rawCodex(resolvedRootEntries(), input)),
  };
}

export const codexProvider = createCodexProvider();
