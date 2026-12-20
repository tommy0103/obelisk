// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Adaptive watcher (ADR-0009, deepened): declarative hybrid filesystem
// invalidation engine with explicit target semantics.
//
// - `tree` targets subscribe recursively via @parcel/watcher (loaded lazily on
//   first tree subscription), deduplicated by async realpath and parent-child
//   ancestor subsumption so resource use stays O(distinct physical roots).
//   Stateless basename `filter?: RegExp` classifies native events inside the
//   package: transient SQLite/OS sidecars (-shm, -journal, .DS_Store,
//   Thumbs.db) drop in O(1) with zero syscalls; other unmatched basenames use
//   bounded-concurrency async stat() to deliver directories and ENOENT renames
//   without polluting the hot set while dropping unrelated regular files.
// - `file` targets are exact files tracked by an on-demand async metadata
//   poller (bounded concurrency, zero timer wakeups when the observed set is
//   empty).
// - A bounded newest-first LRU hot set extends the poller to recently active
//   files (macOS + Windows by default).
// - Each logical tree root runs an independent 'initial' | 'retry' | 'active'
//   state machine so a slow/stalled root never suppresses `rescan` on a
//   sibling late-appearing root.
// - Optional semilattice burst coalescing (`paths ⊔ rescan = rescan`) supports
//   debounceMs, stabilityMs, and maxWaitMs ceilings.

import fs from 'node:fs';
import path from 'node:path';

export type WatchTarget =
  | {
      readonly kind: 'tree';
      readonly path: string;
      /** Stateless RegExp tested against file basename; omit to match all files under tree. */
      readonly filter?: RegExp;
      /** Whether matched files promote into bounded hot polling; defaults to watcher hotPolling. */
      readonly hot?: boolean;
    }
  | {
      readonly kind: 'file';
      readonly path: string;
    };

export type WatchInvalidation =
  | { readonly type: 'paths'; readonly paths: string[] }
  | { readonly type: 'rescan'; readonly roots: string[]; readonly reason: string };

export interface WatchCoalesceOptions {
  /** Trailing debounce window (ms), reset on every incoming invalidation. */
  readonly debounceMs: number;
  /** Extra quiet window after debounceMs (ms, default 0); new events reset back to debounceMs. */
  readonly stabilityMs?: number;
  /** Hard ceiling from the first event of a burst (ms; <= 0 disables ceiling). */
  readonly maxWaitMs?: number;
}

export interface AdaptiveWatcher {
  /**
   * Promote a single path or newest-first list of paths into the bounded hot
   * polling set. Already-hot paths refresh to MRU; pinned `file` targets,
   * directories, disabled hotPolling, and closed watchers are no-ops.
   */
  promote(paths: string | readonly string[]): void;
  /**
   * Dynamically replace the watched target set: retains native subscriptions
   * for unchanged physical roots and baselines for still-covered files,
   * unsubscribes removed roots, and emits `rescan` as newly added roots
   * establish.
   */
  updateTargets(targets: readonly WatchTarget[]): void;
  close(): Promise<void>;
}

export type ParcelSubscribe = (
  root: string,
  callback: (err: Error | null, events: Array<{ type: string; path: string }>) => void,
) => Promise<{ unsubscribe(): Promise<void> }>;

export type FileSignature = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  isDirectory?: boolean;
};

/** Real fs.Stats exposes isDirectory() as a method; test fakes may use a plain boolean. */
export type StatProbeResult = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  isDirectory?: boolean | (() => boolean);
};

export interface AdaptiveWatcherTimers {
  setTimeout: (fn: () => void, ms?: number) => any;
  clearTimeout: (handle: any) => void;
}

export interface AdaptiveWatcherOptions {
  targets: readonly WatchTarget[];
  onInvalidate: (invalidation: WatchInvalidation) => void;
  coalesce?: WatchCoalesceOptions;
  /** Poll interval for `file` targets and hot set. Default 1000 ms. */
  pollIntervalMs?: number;
  /** Max concurrent async stat() calls per poll tick or event probe batch. Default 8. */
  statConcurrency?: number;
  /** Delay before re-probing a missing or failed tree root. Default 5000 ms. */
  retryDelayMs?: number;
  /**
   * Enable bounded hot-file polling overlay. Defaults to true on `darwin` and
   * `win32` (closing FSEvents and ReadDirectoryChangesW long-lived descriptor
   * / WAL metadata notification gaps), false on Linux.
   */
  hotPolling?: boolean;
  /** Hard cap on hot (non-pinned) polled files. Default 64. */
  maxHotFiles?: number;
  /** Newest-first list of initial hot files seeded at creation. */
  initialHotFiles?: readonly string[];
  /** Direct injection point for @parcel/watcher.subscribe (tests). */
  subscribe?: ParcelSubscribe;
  /** Lazy native backend loader override (defaults to dynamic import('@parcel/watcher')). */
  loadSubscribe?: () => Promise<ParcelSubscribe>;
  /** Root existence probe injection point. */
  access?: (path: string) => Promise<unknown>;
  /** Async physical path resolver injection point. */
  realpath?: (path: string) => Promise<string>;
  /** File metadata probe injection point. */
  stat?: (path: string) => Promise<StatProbeResult>;
  timers?: AdaptiveWatcherTimers;
  logger?: { warn?: (msg: string) => void };
}

interface TreeRule {
  readonly filter: RegExp | undefined;
  readonly hot: boolean;
}

interface LogicalRoot {
  readonly lexicalPath: string;
  rules: TreeRule[];
  state: 'initial' | 'retry' | 'active';
  probing: boolean;
  physicalPath: string | null;
  removed: boolean;
}

const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_STAT_CONCURRENCY = 8;
const DEFAULT_RETRY_DELAY_MS = 5000;
const DEFAULT_MAX_HOT_FILES = 64;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

function errorMessage(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

function normalizeFilter(re: RegExp | undefined): RegExp | undefined {
  if (re === undefined) return undefined;
  const cleanFlags = re.flags.replace(/[gy]/g, '');
  return new RegExp(re.source, cleanFlags);
}

function isTransientSidecar(basename: string): boolean {
  return basename === '.DS_Store'
    || basename === 'Thumbs.db'
    || basename.endsWith('-shm')
    || basename.endsWith('-journal');
}

function normalizeComparablePath(raw: string, win32: boolean): string {
  if (win32) {
    const slashed = raw.replace(/\//g, '\\');
    const trimmed = /^[a-zA-Z]:\\$/.test(slashed) || slashed === '\\'
      ? slashed
      : slashed.replace(/\\+$/, '');
    return trimmed.toLowerCase();
  }
  return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
}

/** @internal Exported for tests. */
export function isPathWithin(
  ancestor: string,
  candidate: string,
  win32 = process.platform === 'win32',
): boolean {
  const a = normalizeComparablePath(ancestor, win32);
  const c = normalizeComparablePath(candidate, win32);
  if (a === c) return true;
  const sep = win32 ? '\\' : '/';
  return a.endsWith(sep) ? c.startsWith(a) : c.startsWith(`${a}${sep}`);
}

function projectToLogicalPath(
  logical: LogicalRoot,
  eventPath: string,
  win32 = process.platform === 'win32',
): string | null {
  if (isPathWithin(logical.lexicalPath, eventPath, win32)) {
    return eventPath;
  }
  if (logical.physicalPath !== null && isPathWithin(logical.physicalPath, eventPath, win32)) {
    const physNorm = win32 ? eventPath.replace(/\//g, '\\') : eventPath;
    const baseNorm = win32
      ? logical.physicalPath.replace(/\//g, '\\').replace(/\\+$/, '')
      : (logical.physicalPath.length > 1 ? logical.physicalPath.replace(/\/+$/, '') : '');
    const suffix = physNorm.slice(baseNorm.length).replace(/^[/\\]+/, '');
    if (suffix.length === 0) return logical.lexicalPath;
    return win32
      ? path.win32.join(logical.lexicalPath, suffix)
      : path.posix.join(logical.lexicalPath, suffix);
  }
  return null;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function defaultLoadParcelSubscribe(): Promise<ParcelSubscribe> {
  const mod = await import('@parcel/watcher');
  const fn = mod?.subscribe ?? (mod as { default?: { subscribe?: unknown } })?.default?.subscribe;
  if (typeof fn !== 'function') {
    throw new Error('@parcel/watcher did not export subscribe()');
  }
  return fn as ParcelSubscribe;
}

export function createAdaptiveWatcher({
  targets,
  onInvalidate,
  coalesce,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  statConcurrency = DEFAULT_STAT_CONCURRENCY,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  hotPolling,
  maxHotFiles = DEFAULT_MAX_HOT_FILES,
  initialHotFiles = [],
  subscribe: injectedSubscribe,
  loadSubscribe = defaultLoadParcelSubscribe,
  access = fs.promises.access,
  realpath = fs.promises.realpath,
  stat = fs.promises.stat,
  timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  },
  logger = console,
}: AdaptiveWatcherOptions): AdaptiveWatcher {
  const hotEnabled = hotPolling ?? (process.platform === 'darwin' || process.platform === 'win32');
  const effectiveConcurrency = Math.max(1, Math.floor(statConcurrency) || DEFAULT_STAT_CONCURRENCY);

  let fileTargets: string[] = [];
  const pinnedFiles = new Set<string>();
  const hotFiles = new Map<string, null>();
  const silentFirstBaseline = new Set<string>();
  const baselines = new Map<string, FileSignature | null | undefined>();

  const logicalRoots = new Map<string, LogicalRoot>();
  const physicalSubs = new Map<string, { unsubscribe(): Promise<void> }>();
  const subscribingPhysical = new Map<string, Set<LogicalRoot>>();
  const inflightSubscribes = new Set<Promise<unknown>>();
  const pendingUnsubscribes = new Set<Promise<unknown>>();
  const inflightEventProbes = new Set<Promise<unknown>>();

  let resolvedSubscribe: ParcelSubscribe | null = injectedSubscribe ?? null;
  let loadingSubscribePromise: Promise<ParcelSubscribe | null> | null = null;
  let backendUnavailable = false;

  let closed = false;
  let retryTimer: unknown = null;
  let pollTimer: unknown = null;
  let polling = false;

  // Warn once per (subject, failure) pair until recovery.
  const lastWarned = new Map<string, string>();
  const warnOnce = (subject: string, error: unknown, message: string) => {
    const key = `${errorCode(error) ?? ''}:${message}`;
    if (lastWarned.get(subject) === key) return;
    lastWarned.set(subject, key);
    logger.warn?.(message);
  };

  // ------------------------------------------------ semilattice coalescer

  let coalesceKind: 'none' | 'paths' | 'rescan' = 'none';
  const coalescePaths = new Set<string>();
  const coalesceRoots = new Set<string>();
  let coalesceReason = '';
  let debounceTimer: unknown = null;
  let stabilityTimer: unknown = null;
  let maxWaitTimer: unknown = null;

  const clearCoalesceTimers = () => {
    if (debounceTimer !== null) timers.clearTimeout(debounceTimer);
    if (stabilityTimer !== null) timers.clearTimeout(stabilityTimer);
    if (maxWaitTimer !== null) timers.clearTimeout(maxWaitTimer);
    debounceTimer = null;
    stabilityTimer = null;
    maxWaitTimer = null;
  };

  const flushCoalesced = () => {
    clearCoalesceTimers();
    if (closed || coalesceKind === 'none') {
      coalesceKind = 'none';
      coalescePaths.clear();
      coalesceRoots.clear();
      coalesceReason = '';
      return;
    }
    const payload: WatchInvalidation = coalesceKind === 'rescan'
      ? { type: 'rescan', roots: [...coalesceRoots], reason: coalesceReason || 'root-established' }
      : { type: 'paths', paths: [...coalescePaths] };
    coalesceKind = 'none';
    coalescePaths.clear();
    coalesceRoots.clear();
    coalesceReason = '';
    onInvalidate(payload);
  };

  const deliverInvalidation = (invalidation: WatchInvalidation) => {
    if (closed) return;
    if (!coalesce) {
      onInvalidate(invalidation);
      return;
    }
    const wasIdle = coalesceKind === 'none';
    if (invalidation.type === 'rescan') {
      coalesceKind = 'rescan';
      coalescePaths.clear();
      for (const root of invalidation.roots) coalesceRoots.add(root);
      if (!coalesceReason) coalesceReason = invalidation.reason;
    } else if (coalesceKind !== 'rescan') {
      coalesceKind = 'paths';
      for (const p of invalidation.paths) coalescePaths.add(p);
    }

    if (debounceTimer !== null) timers.clearTimeout(debounceTimer);
    if (stabilityTimer !== null) timers.clearTimeout(stabilityTimer);
    debounceTimer = null;
    stabilityTimer = null;

    const maxWaitMs = coalesce.maxWaitMs ?? 0;
    if (wasIdle && maxWaitMs > 0 && maxWaitTimer === null) {
      maxWaitTimer = timers.setTimeout(() => {
        maxWaitTimer = null;
        flushCoalesced();
      }, maxWaitMs);
    }

    const stabilityMs = coalesce.stabilityMs ?? 0;
    debounceTimer = timers.setTimeout(() => {
      debounceTimer = null;
      if (stabilityMs > 0) {
        stabilityTimer = timers.setTimeout(() => {
          stabilityTimer = null;
          flushCoalesced();
        }, stabilityMs);
      } else {
        flushCoalesced();
      }
    }, Math.max(0, coalesce.debounceMs));
  };

  // ---------------------------------------------------------- file poller

  const ensurePollLoop = () => {
    if (closed || polling || pollTimer !== null) return;
    if (pinnedFiles.size === 0 && hotFiles.size === 0) return;
    pollTimer = timers.setTimeout(pollTick, pollIntervalMs);
  };

  const stopPollLoopIfIdle = () => {
    if (pinnedFiles.size === 0 && hotFiles.size === 0 && pollTimer !== null) {
      timers.clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const statFile = async (file: string): Promise<FileSignature | null> => {
    try {
      const stats = await stat(file);
      return {
        dev: stats.dev,
        ino: stats.ino,
        size: stats.size,
        mtimeMs: stats.mtimeMs,
        isDirectory: typeof stats.isDirectory === 'function'
          ? stats.isDirectory()
          : stats.isDirectory === true,
      };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      warnOnce(file, error, `Obelisk watcher cannot stat ${file}: ${errorMessage(error)}`);
      return baselines.get(file) ?? null;
    }
  };

  const signatureChanged = (prev: FileSignature | null, next: FileSignature | null): boolean => {
    if (prev === null || next === null) return prev !== next;
    return prev.dev !== next.dev
      || prev.ino !== next.ino
      || prev.size !== next.size
      || prev.mtimeMs !== next.mtimeMs;
  };

  async function pollTick(): Promise<void> {
    pollTimer = null;
    if (polling || closed) return;
    if (pinnedFiles.size === 0 && hotFiles.size === 0) return;
    polling = true;
    try {
      const observed: Array<readonly [string, boolean]> = [
        ...fileTargets.map((file) => [file, false] as const),
        ...[...hotFiles.keys()].map((file) => [file, true] as const),
      ];
      const probes = await mapConcurrent(
        observed,
        effectiveConcurrency,
        ([file]) => statFile(file),
      );
      if (closed) return;

      const changed: string[] = [];
      for (let i = 0; i < observed.length; i += 1) {
        const [file, isHot] = observed[i];
        const next = probes[i];
        if (isHot && !hotFiles.has(file)) continue;
        if (!isHot && !pinnedFiles.has(file)) continue;

        if (isHot && next !== null && next.isDirectory) {
          hotFiles.delete(file);
          baselines.delete(file);
          silentFirstBaseline.delete(file);
          continue;
        }

        const prev = baselines.get(file);
        if (prev === undefined) {
          baselines.set(file, next);
          const silent = isHot && silentFirstBaseline.delete(file);
          if (next !== null && !silent) changed.push(file);
          continue;
        }

        if (signatureChanged(prev ?? null, next)) {
          baselines.set(file, next);
          if (next !== null) lastWarned.delete(file);
          changed.push(file);
          if (isHot) {
            if (next === null) {
              hotFiles.delete(file);
              baselines.delete(file);
              silentFirstBaseline.delete(file);
            } else {
              hotFiles.delete(file);
              hotFiles.set(file, null);
            }
          }
        }
      }
      if (changed.length > 0 && !closed) {
        deliverInvalidation({ type: 'paths', paths: changed });
      }
    } finally {
      polling = false;
      ensurePollLoop();
    }
  }

  const promoteHot = (rawPath: string, { silent }: { silent: boolean }) => {
    if (!hotEnabled || closed || maxHotFiles <= 0) return;
    const resolved = path.resolve(rawPath);
    if (pinnedFiles.has(resolved)) return;
    if (hotFiles.has(resolved)) {
      hotFiles.delete(resolved);
      hotFiles.set(resolved, null);
      ensurePollLoop();
      return;
    }
    while (hotFiles.size >= maxHotFiles) {
      const oldest = hotFiles.keys().next().value;
      if (oldest === undefined) break;
      hotFiles.delete(oldest);
      baselines.delete(oldest);
      silentFirstBaseline.delete(oldest);
    }
    hotFiles.set(resolved, null);
    baselines.set(resolved, undefined);
    if (silent) silentFirstBaseline.add(resolved);
    ensurePollLoop();
  };

  const promote = (paths: string | readonly string[]) => {
    if (!hotEnabled || closed || maxHotFiles <= 0) return;
    if (typeof paths === 'string') {
      if (paths) promoteHot(paths, { silent: false });
      return;
    }
    const uniqueNewestFirst: string[] = [];
    const seen = new Set<string>();
    for (const raw of paths) {
      if (!raw) continue;
      const resolved = path.resolve(raw);
      if (pinnedFiles.has(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      uniqueNewestFirst.push(resolved);
      if (uniqueNewestFirst.length >= maxHotFiles) break;
    }
    // Insert oldest -> newest so index 0 (newest) lands at the MRU tail of Map.
    for (let i = uniqueNewestFirst.length - 1; i >= 0; i -= 1) {
      promoteHot(uniqueNewestFirst[i], { silent: false });
    }
  };

  // ---------------------------------------------------------------- trees

  const releaseSubscription = (sub: { unsubscribe(): Promise<void> } | undefined) => {
    if (!sub) return;
    const release = sub.unsubscribe().catch(() => {});
    pendingUnsubscribes.add(release);
    void release.then(() => pendingUnsubscribes.delete(release));
  };

  const findCoveringActivePhysical = (phys: string): string | null => {
    for (const activePhys of physicalSubs.keys()) {
      if (isPathWithin(activePhys, phys)) return activePhys;
    }
    return null;
  };

  const hasRetryCandidates = (): boolean => {
    if (backendUnavailable) return false;
    for (const lr of logicalRoots.values()) {
      if (lr.state !== 'active' && !lr.probing) return true;
    }
    return false;
  };

  const scheduleRetry = () => {
    if (closed || backendUnavailable || retryTimer !== null) return;
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      refreshTrees();
    }, retryDelayMs);
  };

  const ensureBackend = async (): Promise<ParcelSubscribe | null> => {
    if (resolvedSubscribe) return resolvedSubscribe;
    if (backendUnavailable) return null;
    if (!loadingSubscribePromise) {
      loadingSubscribePromise = Promise.resolve()
        .then(() => loadSubscribe())
        .then((fn) => {
          resolvedSubscribe = fn;
          loadingSubscribePromise = null;
          return fn;
        }, (error) => {
          backendUnavailable = true;
          loadingSubscribePromise = null;
          warnOnce(
            '__backend__',
            error,
            `Obelisk watcher native tree backend unavailable; degrading to polling/reconcile: ${errorMessage(error)}`,
          );
          if (retryTimer !== null) {
            timers.clearTimeout(retryTimer);
            retryTimer = null;
          }
          return null;
        });
    }
    return loadingSubscribePromise;
  };

  const probeUnmatchedIsDirectoryOrGone = async (candidatePath: string): Promise<boolean> => {
    try {
      const st = await stat(candidatePath);
      const isDir = typeof st.isDirectory === 'function' ? st.isDirectory() : st.isDirectory === true;
      return isDir;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return true;
      warnOnce(candidatePath, error, `Obelisk watcher cannot stat ${candidatePath}: ${errorMessage(error)}`);
      return true;
    }
  };

  const handleNativeEvents = (events: Array<{ type: string; path: string }>) => {
    if (closed || !events?.length) return;

    type PendingItem =
      | { readonly kind: 'ready'; readonly paths: readonly string[] }
      | { readonly kind: 'probe'; readonly rawPath: string; readonly projectedPaths: readonly string[] };

    const items: PendingItem[] = [];
    const probesToRun: Array<{ rawPath: string; index: number }> = [];

    for (const event of events) {
      if (!event?.path) continue;
      const rawPath = path.resolve(event.path);
      if (pinnedFiles.has(rawPath)) {
        items.push({ kind: 'ready', paths: [rawPath] });
        continue;
      }

      // Project physical event onto all covering active logical roots.
      const rulesByProjected = new Map<string, TreeRule[]>();
      for (const lr of logicalRoots.values()) {
        if (lr.state !== 'active') continue;
        const projected = projectToLogicalPath(lr, rawPath);
        if (projected === null) continue;
        const bucket = rulesByProjected.get(projected);
        if (bucket) bucket.push(...lr.rules);
        else rulesByProjected.set(projected, [...lr.rules]);
      }
      if (rulesByProjected.size === 0) continue;

      const basename = path.basename(rawPath);
      const readyProjected: string[] = [];
      const probeProjected: string[] = [];

      for (const [projected, rules] of rulesByProjected) {
        const hasUnfiltered = rules.some((rule) => rule.filter === undefined);
        if (hasUnfiltered) {
          readyProjected.push(projected);
          if (hotEnabled && event.type !== 'delete' && rules.some((rule) => rule.hot)) {
            promoteHot(projected, { silent: true });
          }
          continue;
        }
        const matchedRules = rules.filter((rule) => rule.filter!.test(basename));
        if (matchedRules.length > 0) {
          readyProjected.push(projected);
          if (hotEnabled && event.type !== 'delete' && matchedRules.some((rule) => rule.hot)) {
            promoteHot(projected, { silent: true });
          }
          continue;
        }
        if (isTransientSidecar(basename)) {
          continue;
        }
        probeProjected.push(projected);
      }

      if (readyProjected.length > 0) {
        items.push({ kind: 'ready', paths: readyProjected });
      }
      if (probeProjected.length > 0) {
        probesToRun.push({ rawPath, index: items.length });
        items.push({ kind: 'probe', rawPath, projectedPaths: probeProjected });
      }
    }

    if (items.length === 0) return;

    // Synchronous fast path when no unmatched directory probes are needed.
    if (probesToRun.length === 0) {
      const delivered: string[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (item.kind !== 'ready') continue;
        for (const p of item.paths) {
          if (!seen.has(p)) {
            seen.add(p);
            delivered.push(p);
          }
        }
      }
      if (delivered.length > 0) {
        deliverInvalidation({ type: 'paths', paths: delivered });
      }
      return;
    }

    const uniqueRawPaths = [...new Set(probesToRun.map((entry) => entry.rawPath))];
    const task = (async () => {
      const results = await mapConcurrent(
        uniqueRawPaths,
        effectiveConcurrency,
        (rawPath) => probeUnmatchedIsDirectoryOrGone(rawPath),
      );
      if (closed) return;
      const keepByRaw = new Map<string, boolean>();
      for (let i = 0; i < uniqueRawPaths.length; i += 1) {
        keepByRaw.set(uniqueRawPaths[i], results[i]);
      }
      const delivered: string[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        const pathsToAdd = item.kind === 'ready'
          ? item.paths
          : (keepByRaw.get(item.rawPath) ? item.projectedPaths : []);
        for (const p of pathsToAdd) {
          if (!seen.has(p)) {
            seen.add(p);
            delivered.push(p);
          }
        }
      }
      if (delivered.length > 0 && !closed) {
        deliverInvalidation({ type: 'paths', paths: delivered });
      }
    })();
    inflightEventProbes.add(task);
    void task.finally(() => inflightEventProbes.delete(task));
  };

  const activateCoveredLogicalRoots = (phys: string) => {
    const rescanRoots: string[] = [];
    for (const lr of logicalRoots.values()) {
      if (lr.removed || lr.physicalPath === null) continue;
      if (!isPathWithin(phys, lr.physicalPath)) continue;
      lr.probing = false;
      if (lr.state !== 'active') {
        const shouldRescan = lr.state === 'retry';
        lr.state = 'active';
        lastWarned.delete(lr.lexicalPath);
        if (shouldRescan) rescanRoots.push(lr.lexicalPath);
      }
    }
    if (rescanRoots.length > 0) {
      deliverInvalidation({ type: 'rescan', roots: rescanRoots, reason: 'root-established' });
    }
  };

  const handlePhysicalStreamError = (phys: string, err: Error) => {
    const sub = physicalSubs.get(phys);
    physicalSubs.delete(phys);
    releaseSubscription(sub);

    let affectedAny = false;
    for (const lr of logicalRoots.values()) {
      if (lr.physicalPath !== null && isPathWithin(phys, lr.physicalPath)) {
        if (findCoveringActivePhysical(lr.physicalPath) === null) {
          warnOnce(lr.lexicalPath, err, `Obelisk watcher failed for ${lr.lexicalPath}: ${errorMessage(err)}`);
          lr.state = 'retry';
          lr.physicalPath = null;
          lr.probing = false;
          affectedAny = true;
        }
      }
    }
    if (!affectedAny) {
      warnOnce(phys, err, `Obelisk watcher failed for ${phys}: ${errorMessage(err)}`);
    }
    if (!closed) scheduleRetry();
  };

  const subscribePhysical = (phys: string, initiator: LogicalRoot, subscribeFn: ParcelSubscribe) => {
    const existingWaiters = subscribingPhysical.get(phys);
    if (existingWaiters) {
      existingWaiters.add(initiator);
      return;
    }
    // Also check if an ancestor physical path is currently subscribing; if not, open subscription for phys.
    const waiters = new Set<LogicalRoot>([initiator]);
    subscribingPhysical.set(phys, waiters);

    let result: ReturnType<ParcelSubscribe>;
    try {
      result = subscribeFn(phys, (err, events) => {
        if (closed) return;
        if (err) {
          handlePhysicalStreamError(phys, err);
          return;
        }
        handleNativeEvents(events ?? []);
      });
    } catch (error) {
      subscribingPhysical.delete(phys);
      for (const lr of waiters) {
        lr.probing = false;
        if (!lr.removed) {
          lr.state = 'retry';
          warnOnce(lr.lexicalPath, error, `Obelisk watcher failed to subscribe ${lr.lexicalPath}: ${errorMessage(error)}`);
        }
      }
      if (!closed) scheduleRetry();
      return;
    }

    const tracked = Promise.resolve(result).then((sub) => {
      inflightSubscribes.delete(tracked);
      subscribingPhysical.delete(phys);

      // Check whether any non-removed logical root still needs this physical root,
      // and whether a strict ancestor already became active while we were subscribing.
      const anyLogicalNeedsPhys = [...logicalRoots.values()].some(
        (lr) => !lr.removed && lr.physicalPath !== null && isPathWithin(phys, lr.physicalPath),
      );
      const coveredByAncestor = findCoveringActivePhysical(phys) !== null;

      if (closed || !anyLogicalNeedsPhys || coveredByAncestor) {
        if (!closed && coveredByAncestor) {
          const covering = findCoveringActivePhysical(phys)!;
          activateCoveredLogicalRoots(covering);
        }
        return sub.unsubscribe().catch(() => {});
      }

      physicalSubs.set(phys, sub);

      // Subsumption: unsubscribe any previously established strict-descendant physical subscriptions.
      for (const [otherPhys, otherSub] of [...physicalSubs.entries()]) {
        if (otherPhys !== phys && isPathWithin(phys, otherPhys)) {
          physicalSubs.delete(otherPhys);
          releaseSubscription(otherSub);
        }
      }

      activateCoveredLogicalRoots(phys);
      return undefined;
    }, (error) => {
      inflightSubscribes.delete(tracked);
      const currentWaiters = subscribingPhysical.get(phys) ?? waiters;
      subscribingPhysical.delete(phys);
      for (const lr of currentWaiters) {
        lr.probing = false;
        if (!lr.removed) {
          lr.state = 'retry';
          warnOnce(lr.lexicalPath, error, `Obelisk watcher failed to subscribe ${lr.lexicalPath}: ${errorMessage(error)}`);
        }
      }
      if (!closed) scheduleRetry();
    });

    inflightSubscribes.add(tracked);
  };

  const probeLogicalRoot = (lr: LogicalRoot) => {
    if (closed || backendUnavailable || lr.removed || lr.probing || lr.state === 'active') return;
    lr.probing = true;
    void (async () => {
      const subscribeFn = await ensureBackend();
      if (subscribeFn === null || closed || lr.removed || logicalRoots.get(lr.lexicalPath) !== lr) {
        lr.probing = false;
        return;
      }

      try {
        await access(lr.lexicalPath);
      } catch (error) {
        lr.probing = false;
        if (closed || lr.removed || logicalRoots.get(lr.lexicalPath) !== lr) return;
        lr.state = 'retry';
        lr.physicalPath = null;
        const code = errorCode(error);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          warnOnce(lr.lexicalPath, error, `Obelisk watcher cannot access ${lr.lexicalPath}: ${errorMessage(error)}`);
        }
        scheduleRetry();
        return;
      }

      if (closed || lr.removed || logicalRoots.get(lr.lexicalPath) !== lr) {
        lr.probing = false;
        return;
      }

      let phys: string;
      try {
        phys = path.resolve(await realpath(lr.lexicalPath));
      } catch {
        phys = lr.lexicalPath;
      }

      if (closed || lr.removed || logicalRoots.get(lr.lexicalPath) !== lr) {
        lr.probing = false;
        return;
      }

      lr.physicalPath = phys;
      const covering = findCoveringActivePhysical(phys);
      if (covering !== null) {
        activateCoveredLogicalRoots(covering);
        return;
      }

      subscribePhysical(phys, lr, subscribeFn);
    })();
  };

  const refreshTrees = () => {
    if (closed || backendUnavailable) return;
    for (const lr of logicalRoots.values()) {
      if (lr.state !== 'active' && !lr.probing) {
        probeLogicalRoot(lr);
      }
    }
  };

  const applyTargets = (nextTargets: readonly WatchTarget[], isInitial: boolean) => {
    if (closed) return;

    const nextPinned = new Set<string>();
    const nextTreeRules = new Map<string, TreeRule[]>();

    for (const target of nextTargets) {
      const resolved = path.resolve(target.path);
      if (target.kind === 'file') {
        nextPinned.add(resolved);
      } else {
        const rule: TreeRule = {
          filter: normalizeFilter(target.filter),
          hot: target.hot !== false,
        };
        const bucket = nextTreeRules.get(resolved);
        if (bucket) bucket.push(rule);
        else nextTreeRules.set(resolved, [rule]);
      }
    }

    // Reconcile pinned exact-file targets.
    for (const oldFile of [...pinnedFiles]) {
      if (!nextPinned.has(oldFile)) {
        pinnedFiles.delete(oldFile);
        if (!hotFiles.has(oldFile)) baselines.delete(oldFile);
      }
    }
    for (const newFile of nextPinned) {
      if (!pinnedFiles.has(newFile)) {
        pinnedFiles.add(newFile);
        if (hotFiles.has(newFile)) {
          hotFiles.delete(newFile);
          silentFirstBaseline.delete(newFile);
        } else if (!baselines.has(newFile)) {
          baselines.set(newFile, undefined);
        }
      }
    }
    fileTargets = [...nextPinned];

    // Reconcile logical tree roots.
    const removedRoots: LogicalRoot[] = [];
    for (const [lex, existing] of [...logicalRoots.entries()]) {
      if (!nextTreeRules.has(lex)) {
        existing.removed = true;
        logicalRoots.delete(lex);
        lastWarned.delete(lex);
        removedRoots.push(existing);
      }
    }
    for (const [lex, rules] of nextTreeRules) {
      const existing = logicalRoots.get(lex);
      if (existing) {
        existing.rules = rules;
      } else {
        logicalRoots.set(lex, {
          lexicalPath: lex,
          rules,
          state: isInitial ? 'initial' : 'retry',
          probing: false,
          physicalPath: null,
          removed: false,
        });
      }
    }

    // Prune hot files that belonged to removed tree roots and are no longer covered by any hot tree root.
    if (removedRoots.length > 0 && hotFiles.size > 0) {
      const remainingHotRoots = [...logicalRoots.values()].filter((lr) => lr.rules.some((r) => r.hot));
      for (const hotFile of [...hotFiles.keys()]) {
        const wasUnderRemoved = removedRoots.some(
          (rm) => isPathWithin(rm.lexicalPath, hotFile)
            || (rm.physicalPath !== null && isPathWithin(rm.physicalPath, hotFile)),
        );
        if (!wasUnderRemoved) continue;
        const stillCovered = remainingHotRoots.some(
          (lr) => isPathWithin(lr.lexicalPath, hotFile)
            || (lr.physicalPath !== null && isPathWithin(lr.physicalPath, hotFile)),
        );
        if (!stillCovered) {
          hotFiles.delete(hotFile);
          baselines.delete(hotFile);
          silentFirstBaseline.delete(hotFile);
        }
      }
    }

    // Release physical subscriptions whose root is no longer owned by any remaining logical root.
    const desiredPhysicals = new Set<string>();
    for (const lr of logicalRoots.values()) {
      if (lr.physicalPath !== null) desiredPhysicals.add(lr.physicalPath);
    }
    for (const [phys, sub] of [...physicalSubs.entries()]) {
      if (!desiredPhysicals.has(phys)) {
        physicalSubs.delete(phys);
        releaseSubscription(sub);
      }
    }
    // Any remaining logical root that was previously covered by a just-removed parent physical sub
    // must establish its own subscription without emitting a spurious rescan.
    for (const lr of logicalRoots.values()) {
      if (lr.state === 'active' && lr.physicalPath !== null && findCoveringActivePhysical(lr.physicalPath) === null) {
        if (resolvedSubscribe) {
          subscribePhysical(lr.physicalPath, lr, resolvedSubscribe);
        } else {
          lr.state = 'initial';
          probeLogicalRoot(lr);
        }
      }
    }

    if (retryTimer !== null && !hasRetryCandidates()) {
      timers.clearTimeout(retryTimer);
      retryTimer = null;
    }

    stopPollLoopIfIdle();
    ensurePollLoop();
    refreshTrees();
  };

  // ------------------------------------------------------------- lifecycle

  applyTargets(targets, true);
  if (initialHotFiles.length > 0) {
    promote(initialHotFiles);
  }
  ensurePollLoop();

  return {
    promote,
    updateTargets(nextTargets: readonly WatchTarget[]) {
      applyTargets(nextTargets, false);
    },
    close() {
      closed = true;
      if (retryTimer !== null) timers.clearTimeout(retryTimer);
      retryTimer = null;
      if (pollTimer !== null) timers.clearTimeout(pollTimer);
      pollTimer = null;
      clearCoalesceTimers();
      coalesceKind = 'none';
      coalescePaths.clear();
      coalesceRoots.clear();

      const subs = [...physicalSubs.values()];
      physicalSubs.clear();
      subscribingPhysical.clear();

      return Promise.all([
        ...subs.map((sub) => sub.unsubscribe().catch(() => {})),
        ...inflightSubscribes,
        ...pendingUnsubscribes,
        ...inflightEventProbes,
      ]).then(() => undefined);
    },
  };
}
