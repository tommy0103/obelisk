// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Paginated Codex threads. Reverting a thread starts a new rollout file instead
// of rewriting the old one, so one thread can own several files:
//
//   rollout-<time>-<threadId>.jsonl                first page
//   rollout-<time>-<threadId>_<rolloutId>.jsonl    every later page
//
// Only the newest page is live. Its `history_base` names the page it continues
// (by rollout ID, despite the field being called `thread_id`) and where that
// page is cut. Everything the walk does not reach was reverted.

import { createHash } from 'node:crypto';
import { basename, normalize } from 'node:path';

import { isCodexCompressedPath, readCodexLines, readLines, readZstdLines } from '../parsing.ts';
import { RetryableSourceReadError } from './source-read-error.ts';

const UUID = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const ROLLOUT_NAME = new RegExp(
  `^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`,
);

interface CodexRolloutName {
  readonly timestamp: string;
  readonly threadRawId: string;
  /** Equals `threadRawId` for a thread's first page. */
  readonly rolloutId: string;
}

export function parseCodexRolloutName(path: string): CodexRolloutName | null {
  const match = ROLLOUT_NAME.exec(basename(path));
  return match === null
    ? null
    : { timestamp: match[1]!, threadRawId: match[2]!, rolloutId: match[3] ?? match[2]! };
}

/** An earlier page of the same thread, kept up to `endByteOffset` decoded bytes. */
export interface CodexHistoryPage {
  readonly path: string;
  readonly rolloutId: string;
  readonly endByteOffset: number;
}

/** The effective history of one paginated thread; `history` is oldest first. */
export interface CodexPages {
  readonly rolloutId: string;
  readonly history: readonly CodexHistoryPage[];
  /** Why `history` cannot be read again. It is known from the cursor, so the live page can still grow. */
  readonly unreadable?: string;
}

/** What a cursor remembers about `CodexPages`. Paths may change; content may not. */
export interface CodexPagesCheckpoint {
  readonly rolloutId: string;
  readonly history: readonly { readonly rolloutId: string; readonly endByteOffset: number; readonly sha256: string }[];
}

interface RolloutFile extends CodexRolloutName {
  readonly path: string;
}

interface CodexPageGap {
  readonly rolloutId: string;
  readonly error: Error;
}

interface CodexPageInventory {
  /** Live page path (normalized) → its history. Absent for ordinary threads. */
  readonly pagesByPath: ReadonlyMap<string, CodexPages>;
  /** Normalized paths that are not a live page and must not be indexed alone. */
  readonly withheldPaths: ReadonlySet<string>;
  /** Live rollout ID of every thread named by the file-name grammar. */
  readonly liveByThread: ReadonlyMap<string, { readonly rolloutId: string; readonly path: string }>;
  readonly unresolved: readonly { readonly threadRawId: string; readonly paths: readonly string[]; readonly error: unknown }[];
  /** Pages that are not there to read. Their threads resolve to the pages that are. */
  readonly gaps: readonly (CodexPageGap & { readonly threadRawId: string; readonly path: string })[];
}

/** `undefined` when the page does not hold its header (yet). */
function readHistoryBase(path: string): { rolloutId: string; endByteOffset: number } | null | undefined {
  let payload: Record<string, unknown> | null = null;
  readCodexLines(path, (line) => {
    let record: unknown;
    try { record = JSON.parse(line); } catch { return; }
    const candidate = record as { type?: unknown; payload?: Record<string, unknown> } | null;
    if (candidate?.type !== 'session_meta' || !candidate.payload?.id) return;
    payload = candidate.payload;
    return false;
  });
  const captured = payload as Record<string, unknown> | null;
  if (captured === null) return undefined;
  const base = captured.history_base as { thread_id?: unknown; end_byte_offset?: unknown } | null | undefined;
  if (base === null || base === undefined) return null;
  if (typeof base.thread_id !== 'string' || !Number.isSafeInteger(base.end_byte_offset) || (base.end_byte_offset as number) <= 0) {
    throw new Error('Codex page has an invalid history base');
  }
  return { rolloutId: base.thread_id, endByteOffset: base.end_byte_offset as number };
}

function withoutHeader(rolloutId: string): CodexPageGap {
  return { rolloutId, error: new Error(`Codex page ${rolloutId} has no session metadata`) };
}

/** Follow the chain back from `live`. `gap` says why it stops before its first page. */
function walkHistory(
  live: RolloutFile, files: readonly RolloutFile[], liveBase = readHistoryBase(live.path),
): { history: CodexHistoryPage[]; gap: CodexPageGap | null } {
  const history: CodexHistoryPage[] = [];
  const visited = new Set<string>([live.rolloutId]);
  let current = live;
  let base = liveBase;
  if (base === undefined) return { history, gap: withoutHeader(live.rolloutId) };
  while (base !== null) {
    const { rolloutId } = base;
    const sources = files.filter((file) => file.rolloutId === rolloutId);
    // The prefix a fork inherits belongs to the thread it was forked from.
    if (sources.some((file) => file.threadRawId !== live.threadRawId)) break;
    // A first page can only continue another thread, so its source is gone, not ours.
    if (sources.length === 0 && current.rolloutId === current.threadRawId) break;
    if (sources.length === 0) return { history, gap: { rolloutId, error: new Error(`Codex history page ${rolloutId} is missing`) } };
    if (visited.has(rolloutId)) throw new Error('Codex history pages form a cycle');
    visited.add(rolloutId);
    const copies = sources.map(({ path }) => ({ path, ...base! }));
    if (copies.length > 1 && new Set(copies.map((copy) => readCodexHistoryPage(copy, () => {}))).size > 1) {
      throw new Error(`Codex history page ${rolloutId} has copies with different contents`);
    }
    current = sources[0]!;
    base = readHistoryBase(current.path);
    if (base === undefined) return { history, gap: withoutHeader(rolloutId) };
    history.unshift(copies[0]!);
  }
  return { history, gap: null };
}

/** Codex's own rule when its state database has no pointer for the thread. */
function newer(a: RolloutFile, b: RolloutFile): boolean {
  return a.timestamp > b.timestamp || (a.timestamp === b.timestamp && a.rolloutId > b.rolloutId);
}

function namedRollouts(paths: readonly string[]): RolloutFile[] {
  return paths.flatMap((path) => {
    const name = parseCodexRolloutName(path);
    return name === null ? [] : [{ ...name, path }];
  });
}

/** The history of one named file, read as if it were the live page. */
export function codexPagesForFile(path: string, siblingPaths: () => readonly string[]): CodexPages | null {
  const name = parseCodexRolloutName(path);
  if (name === null || name.rolloutId === name.threadRawId) return null;
  const { history, gap } = walkHistory({ ...name, path }, namedRollouts(siblingPaths()));
  if (gap !== null) throw gap.error;
  return { rolloutId: name.rolloutId, history };
}

/** Group a root's rollouts into threads. Only paginated threads cost a file read. */
export function resolveCodexPages(paths: readonly string[]): CodexPageInventory {
  const files = namedRollouts(paths);
  const byThread = new Map<string, RolloutFile[]>();
  for (const file of files) {
    const list = byThread.get(file.threadRawId) ?? [];
    list.push(file);
    byThread.set(file.threadRawId, list);
  }
  const pagesByPath = new Map<string, CodexPages>();
  const withheldPaths = new Set<string>();
  const liveByThread = new Map<string, { rolloutId: string; path: string }>();
  const unresolved: { threadRawId: string; paths: string[]; error: unknown }[] = [];
  const gaps: (CodexPageGap & { threadRawId: string; path: string })[] = [];
  for (const [threadRawId, pages] of byThread) {
    pages.sort((a, b) => (newer(a, b) ? -1 : newer(b, a) ? 1 : 0));
    try {
      let live = pages[0]!;
      let base = live.rolloutId === threadRawId ? null : readHistoryBase(live.path);
      // Until a new page holds its header, the page before it is still the live one.
      while (base === undefined) {
        withheldPaths.add(normalize(live.path));
        gaps.push({ threadRawId, path: live.path, ...withoutHeader(live.rolloutId) });
        pages.shift();
        if (pages.length === 0) break;
        live = pages[0]!;
        base = live.rolloutId === threadRawId ? null : readHistoryBase(live.path);
      }
      if (base === undefined) continue;
      liveByThread.set(threadRawId, { rolloutId: live.rolloutId, path: live.path });
      if (pages.every((page) => page.rolloutId === threadRawId)) continue;
      // A first page has no history of its own: its base, if any, is the thread it was forked from.
      const { history, gap } = walkHistory(live, files, base);
      if (gap !== null) gaps.push({ threadRawId, path: live.path, ...gap });
      for (const page of pages) {
        // Copies of the live page stay visible: discovery already reconciles duplicates.
        if (page.rolloutId === live.rolloutId) pagesByPath.set(normalize(page.path), { rolloutId: live.rolloutId, history });
        else withheldPaths.add(normalize(page.path));
      }
    } catch (error) {
      for (const page of pages) withheldPaths.add(normalize(page.path));
      unresolved.push({ threadRawId, paths: pages.map((page) => page.path), error });
    }
  }
  return { pagesByPath, withheldPaths, liveByThread, unresolved, gaps };
}

/** Visit a page's kept lines and return the digest of exactly those bytes. */
export function readCodexHistoryPage(
  page: CodexHistoryPage,
  visit: (line: string, lineNum: number) => void,
  onBytesRead?: (bytes: number) => void,
): string {
  const hash = createHash('sha256');
  let remaining = page.endByteOffset;
  const digest = (chunk: Buffer): void => {
    const kept = chunk.subarray(0, remaining);
    remaining -= kept.length;
    hash.update(kept);
  };
  let lineNum = 0;
  let reached = false;
  const visitLine = (line: string, terminated: boolean, endOffset?: number): boolean | void => {
    if (!terminated || endOffset === undefined || endOffset > page.endByteOffset) return false;
    visit(line, ++lineNum);
    if (endOffset !== page.endByteOffset) return;
    reached = true;
    return false;
  };
  if (isCodexCompressedPath(page.path)) readZstdLines(page.path, visitLine, { onDecodedChunk: digest, onBytesRead });
  else readLines(page.path, visitLine, { onChunk: digest, onBytesRead });
  if (!reached) throw new RetryableSourceReadError(page.path, 'Codex history page does not end a line at its recorded offset');
  return hash.digest('hex');
}

/** Whether `pages` is what `checkpoint` recorded, or the newest part of it. */
export function continuesCodexPages(checkpoint: CodexPagesCheckpoint, pages: CodexPages): boolean {
  const older = checkpoint.history.length - pages.history.length;
  return checkpoint.rolloutId === pages.rolloutId
    && older >= 0
    && pages.history.every((page, index) => {
      const recorded = checkpoint.history[older + index]!;
      return recorded.rolloutId === page.rolloutId && recorded.endByteOffset === page.endByteOffset;
    });
}

export function sameCodexPages(
  checkpoint: CodexPagesCheckpoint | undefined,
  pages: CodexPages | undefined,
): boolean {
  if (checkpoint === undefined || pages === undefined) return checkpoint === undefined && pages === undefined;
  return checkpoint.history.length === pages.history.length && continuesCodexPages(checkpoint, pages);
}

export function isCodexPagesCheckpoint(value: unknown): value is CodexPagesCheckpoint {
  const candidate = value as CodexPagesCheckpoint | null;
  return typeof candidate === 'object' && candidate !== null
    && typeof candidate.rolloutId === 'string'
    && Array.isArray(candidate.history)
    && candidate.history.every((page) => (
      typeof page === 'object' && page !== null
      && typeof page.rolloutId === 'string'
      && Number.isSafeInteger(page.endByteOffset) && page.endByteOffset > 0
      && typeof page.sha256 === 'string' && /^[a-f0-9]{64}$/.test(page.sha256)
    ));
}
