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
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename, normalize } from 'node:path';

import { isCodexCompressedPath, readCodexLines } from '../parsing.ts';
import { RetryableSourceReadError } from './source-read-error.ts';

const UUID = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const ROLLOUT_NAME = new RegExp(
  `^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`,
);

interface CodexRolloutName {
  readonly threadRawId: string;
  /** Equals `threadRawId` for a thread's first page. */
  readonly rolloutId: string;
}

export function parseCodexRolloutName(path: string): CodexRolloutName | null {
  const match = ROLLOUT_NAME.exec(basename(path));
  return match === null
    ? null
    : { threadRawId: match[1]!, rolloutId: match[2] ?? match[1]! };
}

/** An earlier page of the same thread, kept up to `endByteOffset` decoded bytes. */
export interface CodexHistoryPage extends CodexHistoryBase {
  readonly path: string;
}

/** The effective history of one paginated thread; `history` is oldest first. */
export interface CodexPages {
  readonly rolloutId: string;
  readonly history: readonly CodexHistoryPage[];
  /** Why `history` cannot be read again. It is known from the cursor, so the live page can still grow. */
  readonly unreadable?: string;
  /** The page `history` should go on from: the index has it, or more of it, and the disk does not. */
  readonly lost?: string;
}

/** What a cursor remembers about `CodexPages`. Paths may change; content may not. */
export interface CodexPagesCheckpoint {
  readonly rolloutId: string;
  readonly history: readonly (CodexHistoryBase & { readonly sha256: string })[];
  readonly lost?: string;
}

interface RolloutFile extends CodexRolloutName {
  readonly path: string;
}

/** Where a page continues another: the other page, kept up to `endByteOffset` decoded bytes. */
export interface CodexHistoryBase {
  readonly rolloutId: string;
  readonly endByteOffset: number;
}

/** A page the index holds. `andOlder` when it stands for all pages before it as well. */
export interface CodexIndexedPage extends CodexHistoryBase {
  readonly andOlder?: boolean;
}

/** History a thread should have and the disk does not. */
interface CodexPageGap {
  readonly threadRawId: string;
  /** The page the gap was found from. */
  readonly path: string;
  readonly rolloutId: string;
  /** Where the part that is left ends. 0 when nothing of the page can be used. */
  readonly endByteOffset: number;
  /** Whether the chain stops here, so that the pages before this one are out of reach too. */
  readonly endsChain: boolean;
  readonly error: Error;
}

interface CodexPageInventory {
  /** Live page path (normalized) → its history. Absent for ordinary threads. */
  readonly pagesByPath: ReadonlyMap<string, CodexPages>;
  /** Normalized paths that are not a live page and must not be indexed alone. */
  readonly withheldPaths: ReadonlySet<string>;
  readonly unresolved: readonly { readonly threadRawId: string; readonly paths: readonly string[]; readonly error: unknown }[];
  /** Pages that are gone or cut short. Their threads resolve to what is left. */
  readonly gaps: readonly CodexPageGap[];
}

/** `undefined` when the page does not hold its header (yet). */
function readHistoryBase(path: string, onDecodedChunk?: (chunk: Buffer) => void): CodexHistoryBase | null | undefined {
  let payload = null as Record<string, unknown> | null;
  readCodexLines(path, (line) => {
    let record: unknown;
    try { record = JSON.parse(line); } catch { return; }
    const candidate = record as { type?: unknown; payload?: Record<string, unknown> } | null;
    if (candidate?.type !== 'session_meta' || !candidate.payload?.id) return;
    payload = candidate.payload;
    return false;
  }, { onDecodedChunk });
  if (payload === null) return undefined;
  const base = payload.history_base as { thread_id?: unknown; end_byte_offset?: unknown } | null | undefined;
  if (base === null || base === undefined) return null;
  if (typeof base.thread_id !== 'string' || !Number.isSafeInteger(base.end_byte_offset) || (base.end_byte_offset as number) <= 0) {
    throw new Error('Codex page has an invalid history base');
  }
  return { rolloutId: base.thread_id, endByteOffset: base.end_byte_offset as number };
}

/** Where the last whole line within the first `limit` bytes ends. */
function lastLineEnd(path: string, limit: number): number {
  const fd = openSync(path, 'r');
  try {
    const window = Buffer.allocUnsafe(4096);
    let end = Math.min(limit, fstatSync(fd).size);
    while (end > 0) {
      const start = Math.max(0, end - window.length);
      const bytes = readSync(fd, window, 0, end - start, start);
      const newline = window.subarray(0, bytes).lastIndexOf(0x0a);
      if (newline >= 0) return start + newline + 1;
      end = start;
    }
    return 0;
  } finally { closeSync(fd); }
}

/** The page's own base, and how much is left of its first `cut` bytes: all of them, unless it was cut short. */
function readEarlierPage(path: string, cut: number): { base: CodexHistoryBase | null | undefined; end: number } {
  if (!isCodexCompressedPath(path)) return { base: readHistoryBase(path), end: lastLineEnd(path, cut) };
  // Reading the header decodes a compressed page to its end, so look there in the same pass.
  let position = 0;
  let end = 0;
  const base = readHistoryBase(path, (chunk) => {
    const newline = chunk.subarray(0, Math.max(0, cut - position)).lastIndexOf(0x0a);
    if (newline >= 0) end = position + newline + 1;
    position += chunk.length;
  });
  return { base, end };
}

function withoutHeader(rolloutId: string): Error {
  return new Error(`Codex page ${rolloutId} has no session metadata`);
}

/** Whether a page that is not on disk can have been the thread's own: those are newer than its first one. */
function canBeOwnPage(threadRawId: string, rolloutId: string): boolean {
  const isV7 = (id: string): boolean => id[14] === '7';
  return rolloutId === threadRawId || (isV7(rolloutId) && !(isV7(threadRawId) && rolloutId < threadRawId));
}

/** Follow the chain back from `live`. `gaps` says what it should hold and does not. */
function walkHistory(
  live: RolloutFile, byRollout: ReadonlyMap<string, readonly RolloutFile[]>, base: CodexHistoryBase | null | undefined,
): { history: CodexHistoryPage[]; gaps: CodexPageGap[] } {
  const history: CodexHistoryPage[] = [];
  const gaps: CodexPageGap[] = [];
  const lost = (rolloutId: string, endByteOffset: number, error: Error): void => {
    gaps.push({ threadRawId: live.threadRawId, path: live.path, rolloutId, endByteOffset, endsChain: endByteOffset === 0, error });
  };
  while (base) {
    const { rolloutId, endByteOffset: cut }: CodexHistoryBase = base;
    const sources = byRollout.get(rolloutId) ?? [];
    // The prefix a fork inherits belongs to the thread it was forked from.
    if (sources.some((file) => file.threadRawId !== live.threadRawId)) break;
    if (sources.length === 0) {
      // It was not ours if a first page continued it, or if it is older than that.
      if (history[0]?.rolloutId !== live.threadRawId && canBeOwnPage(live.threadRawId, rolloutId)) {
        lost(rolloutId, 0, new Error(`Codex history page ${rolloutId} is missing`));
      }
      break;
    }
    if ([live, ...history].some((page) => page.rolloutId === rolloutId)) throw new Error('Codex history pages form a cycle');
    const pages = sources.map(({ path }) => ({ path, ...readEarlierPage(path, cut) }));
    // A copy that is still being written, or was cut short, yields to a longer one.
    const end = Math.max(...pages.map((page) => page.end));
    const longest = pages.filter((page) => page.end === end);
    base = longest[0]!.base;
    if (base === undefined || end === 0) {
      lost(rolloutId, 0, withoutHeader(rolloutId));
      break;
    }
    const copies = longest.map(({ path }) => ({ path, rolloutId, endByteOffset: end }));
    if (copies.length > 1 && new Set(copies.map((copy) => readCodexHistoryPage(copy, () => {}))).size > 1) {
      throw new Error(`Codex history page ${rolloutId} has copies with different contents`);
    }
    if (end < cut) lost(rolloutId, end, new Error(`Codex history page ${rolloutId} does not end a line at its recorded offset`));
    history.unshift(copies[0]!);
  }
  return { history, gaps };
}

/**
 * Whether one page of a thread was made before another. Rollout IDs are UUIDv7, so
 * they say; the time in a file name is local and can go back. A first page has the
 * thread's ID, which an old thread can have from before UUIDv7.
 */
function isOlderPage(threadRawId: string, rolloutId: string, than: string): boolean {
  if (rolloutId === than || than === threadRawId) return false;
  return rolloutId === threadRawId || rolloutId < than;
}

function namedRollouts(paths: readonly string[]): RolloutFile[] {
  return paths.flatMap((path) => {
    const name = parseCodexRolloutName(path);
    return name === null ? [] : [{ ...name, path }];
  });
}

function groupRollouts(files: readonly RolloutFile[], key: 'threadRawId' | 'rolloutId'): Map<string, RolloutFile[]> {
  const groups = new Map<string, RolloutFile[]>();
  for (const file of files) {
    const group = groups.get(file[key]);
    if (group === undefined) groups.set(file[key], [file]);
    else group.push(file);
  }
  return groups;
}

/** The history of one named file, read as if it were the live page. */
export function codexPagesForFile(path: string, siblingPaths: () => readonly string[]): CodexPages | null {
  const name = parseCodexRolloutName(path);
  if (name === null || name.rolloutId === name.threadRawId) return null;
  const base = readHistoryBase(path);
  if (base === undefined) throw withoutHeader(name.rolloutId);
  const { history, gaps } = walkHistory({ ...name, path }, groupRollouts(namedRollouts(siblingPaths()), 'rolloutId'), base);
  if (gaps.length > 0) throw gaps[0]!.error;
  return { rolloutId: name.rolloutId, history };
}

/** Group a root's rollouts into threads. Only paginated threads cost a file read. */
export function resolveCodexPages(paths: readonly string[]): CodexPageInventory {
  const files = namedRollouts(paths);
  let byRollout: Map<string, RolloutFile[]> | undefined;
  const pagesByPath = new Map<string, CodexPages>();
  const withheldPaths = new Set<string>();
  const unresolved: { threadRawId: string; paths: string[]; error: unknown }[] = [];
  const gaps: CodexPageGap[] = [];
  for (const [threadRawId, pages] of groupRollouts(files, 'threadRawId')) {
    pages.sort((a, b) => Number(isOlderPage(threadRawId, a.rolloutId, b.rolloutId)) - Number(isOlderPage(threadRawId, b.rolloutId, a.rolloutId)));
    try {
      let base: CodexHistoryBase | null | undefined;
      while (pages.length > 0 && pages[0]!.rolloutId !== threadRawId) {
        base = readHistoryBase(pages[0]!.path);
        if (base !== undefined) break;
        // Until a new page holds its header, the page before it is still the live one.
        const { path, rolloutId } = pages.shift()!;
        withheldPaths.add(normalize(path));
        gaps.push({ threadRawId, path, rolloutId, endByteOffset: 0, endsChain: false, error: withoutHeader(rolloutId) });
      }
      const live = pages[0];
      // First pages sort last, so nothing but copies of the first page is left: an ordinary thread.
      if (live === undefined || live.rolloutId === threadRawId) continue;
      const { history, gaps: lost } = walkHistory(live, byRollout ??= groupRollouts(files, 'rolloutId'), base);
      gaps.push(...lost);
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
  return { pagesByPath, withheldPaths, unresolved, gaps };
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
  readCodexLines(page.path, visitLine, { onDecodedChunk: digest, onBytesRead });
  if (!reached) throw new RetryableSourceReadError(page.path, 'Codex history page does not end a line at its recorded offset');
  return hash.digest('hex');
}

interface CodexPageChain {
  readonly rolloutId: string;
  readonly history: readonly CodexHistoryBase[];
}

/** Whether `left` is `whole`, or what remains of it after older pages went or a page was cut short. */
function isRestOfCodexPages(left: CodexPageChain, whole: CodexPageChain): boolean {
  const older = whole.history.length - left.history.length;
  return left.rolloutId === whole.rolloutId
    && older >= 0
    && left.history.every((page, index) => {
      const complete = whole.history[older + index]!;
      return page.rolloutId === complete.rolloutId && page.endByteOffset <= complete.endByteOffset;
    });
}

/** Whether an indexed page has turns that, for all the disk can tell, `gap` took from its thread. */
function isLostToCodexGap(page: CodexIndexedPage, gap: CodexPageGap): boolean {
  if (page.rolloutId === gap.rolloutId) return page.endByteOffset > gap.endByteOffset;
  // A page is always newer than the pages it continues.
  if (isOlderPage(gap.threadRawId, page.rolloutId, gap.rolloutId)) return gap.endsChain;
  return page.andOlder === true;
}

/**
 * What to read of a thread that has a gap when the caller can add to turns it does not
 * have: the pages after the gap, if the index has more than `left` from before that.
 */
export function joinableCodexPages(
  gap: CodexPageGap,
  left: CodexPages,
  indexed: readonly CodexIndexedPage[] | null,
): CodexPages {
  // Gaps come newest first, so these are already the pages after the newest one.
  if (left.lost !== undefined) return left;
  if (indexed !== null && !indexed.some((page) => isLostToCodexGap(page, gap))) return left;
  const cut = left.history.findIndex((page) => page.rolloutId === gap.rolloutId);
  return { rolloutId: left.rolloutId, history: left.history.slice(cut + 1), lost: gap.rolloutId };
}

/**
 * What an incremental pass should index of a thread that has a gap. `left` is what
 * the disk still gives, `recorded` what the live page's cursor says it continues,
 * and `indexed` what the index holds, or null when it cannot tell. The index may be
 * the last place that has the lost turns. `keep-index` leaves its rows alone.
 */
export function settleCodexGap(
  gap: CodexPageGap,
  left: CodexPages | undefined,
  recorded: CodexPagesCheckpoint | undefined,
  indexed: () => readonly CodexIndexedPage[] | null,
): CodexPages | undefined | 'keep-index' {
  if (left !== undefined && recorded !== undefined && isRestOfCodexPages(left, recorded)) {
    if (sameCodexPages(recorded, left)) return left;
    return {
      rolloutId: left.rolloutId,
      history: recorded.history.map(({ rolloutId, endByteOffset }) => ({ path: '', rolloutId, endByteOffset })),
      unreadable: gap.error.message,
    };
  }
  return indexed()?.some((page) => isLostToCodexGap(page, gap)) ?? true ? 'keep-index' : left;
}

export function sameCodexPages(
  checkpoint: CodexPagesCheckpoint | undefined,
  pages: CodexPages | undefined,
): boolean {
  if (checkpoint === undefined || pages === undefined) return checkpoint === pages;
  return isRestOfCodexPages(pages, checkpoint) && isRestOfCodexPages(checkpoint, pages);
}

export function isCodexPagesCheckpoint(value: unknown): value is CodexPagesCheckpoint {
  const candidate = value as CodexPagesCheckpoint | null;
  return typeof candidate === 'object' && candidate !== null
    && typeof candidate.rolloutId === 'string'
    && (candidate.lost === undefined || typeof candidate.lost === 'string')
    && Array.isArray(candidate.history)
    && candidate.history.every((page) => (
      typeof page === 'object' && page !== null
      && typeof page.rolloutId === 'string'
      && Number.isSafeInteger(page.endByteOffset) && page.endByteOffset > 0
      && typeof page.sha256 === 'string' && /^[a-f0-9]{64}$/.test(page.sha256)
    ));
}
