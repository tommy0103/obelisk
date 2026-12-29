// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Adaptive watcher (ADR-0009, deepened): declarative hybrid filesystem
// invalidation engine with explicit target semantics.

import fs from 'node:fs';
import path from 'node:path';

import type {
  AdaptiveWatcher,
  AdaptiveWatcherOptions,
  AdaptiveWatcherTimers,
  FileSignature,
  ParcelSubscribe,
  StatProbeResult,
  WatchCoalesceOptions,
  WatchInvalidation,
  WatchTarget,
} from './types.ts';

export type {
  AdaptiveWatcher,
  AdaptiveWatcherOptions,
  AdaptiveWatcherTimers,
  FileSignature,
  ParcelSubscribe,
  StatProbeResult,
  WatchCoalesceOptions,
  WatchInvalidation,
  WatchTarget,
};

interface TreeRule {
  readonly filter: RegExp | undefined;
  readonly hot: boolean;
}

interface LogicalRoot {
  readonly key: string;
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

function isWin32Path(raw: string): boolean {
  return process.platform === 'win32'
    || /^[a-zA-Z]:[\\/]/.test(raw)
    || raw.startsWith('\\\\');
}

function resolveTargetPath(raw: string): string {
  if (process.platform !== 'win32' && isWin32Path(raw)) {
    return path.win32.resolve(raw);
  }
  return path.resolve(raw);
}

function pathBasename(raw: string): string {
  return isWin32Path(raw) ? path.win32.basename(raw) : path.basename(raw);
}

function stripTrailingChar(value: string, charCode: number, minLength: number): string {
  let end = value.length;
  while (end > minLength && value.charCodeAt(end - 1) === charCode) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function stripLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length) {
    const code = value.charCodeAt(start);
    if (code !== 47 /* / */ && code !== 92 /* \ */) break;
    start += 1;
  }
  return start === 0 ? value : value.slice(start);
}

function normalizeComparablePath(raw: string, win32: boolean): string {
  if (win32) {
    const slashed = raw.replace(/\//g, '\\');
    const minLength = /^[a-zA-Z]:\\/.test(slashed)
      ? 3
      : (slashed.startsWith('\\\\') ? 2 : 1);
    return stripTrailingChar(slashed, 92 /* \ */, minLength).toLowerCase();
  }
  return stripTrailingChar(raw, 47 /* / */, 1);
}

function pathKey(resolvedPath: string): string {
  return normalizeComparablePath(resolvedPath, isWin32Path(resolvedPath));
}

/** @internal Exported for tests. */
export function isPathWithin(
  ancestor: string,
  candidate: string,
  win32 = isWin32Path(ancestor) || isWin32Path(candidate),
): boolean {
  const a = normalizeComparablePath(ancestor, win32);
  const c = normalizeComparablePath(candidate, win32);
  if (a === c) return true;
  const sep = win32 ? '\\' : '/';
  return a.endsWith(sep) ? c.startsWith(a) : c.startsWith(`${a}${sep}`);
}

function rebaseOntoLexical(
  lexicalBase: string,
  matchedBase: string,
  candidate: string,
  win32: boolean,
): string {
  if (!win32 && lexicalBase === matchedBase) return candidate;
  const candNorm = win32 ? candidate.replace(/\//g, '\\') : candidate;
  const baseNorm = win32
    ? stripTrailingChar(matchedBase.replace(/\//g, '\\'), 92 /* \ */, 0)
    : stripTrailingChar(matchedBase, 47 /* / */, 0);
  const suffix = stripLeadingSlashes(candNorm.slice(baseNorm.length));
  if (suffix.length === 0) return lexicalBase;
  return win32
    ? path.win32.join(lexicalBase, suffix)
    : path.posix.join(lexicalBase, suffix);
}

function projectToLogicalPath(logical: LogicalRoot, eventPath: string): string | null {
  const win32 = isWin32Path(logical.lexicalPath) || isWin32Path(eventPath);
  if (isPathWithin(logical.lexicalPath, eventPath, win32)) {
    return rebaseOntoLexical(logical.lexicalPath, logical.lexicalPath, eventPath, win32);
  }
  if (logical.physicalPath !== null && isPathWithin(logical.physicalPath, eventPath, win32)) {
    return rebaseOntoLexical(logical.lexicalPath, logical.physicalPath, eventPath, win32);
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
  stat = (file: string) => fs.promises.stat(file, { bigint: true }),
  timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  },
  logger = console,
}: AdaptiveWatcherOptions): AdaptiveWatcher {
  let hotEnabled = hotPolling ?? (process.platform === 'darwin' || process.platform === 'win32');
  const effectiveConcurrency = Math.max(1, Math.floor(statConcurrency) || DEFAULT_STAT_CONCURRENCY);

  let fileTargets: Array<readonly [string, string]> = [];
  const pinnedFiles = new Map<string, string>();
  const hotFiles = new Map<string, string>();
  const firstHotPoll = new Map<string, 'silent' | 'catch-up'>();
  const baselines = new Map<string, FileSignature | null | undefined>();

  const logicalRoots = new Map<string, LogicalRoot>();
  let everHadTreeTargets = false;
  const physicalSubs = new Map<string, { readonly physicalPath: string; readonly sub: { unsubscribe(): Promise<void> } }>();
  const subscribingPhysical = new Map<string, { readonly physicalPath: string; readonly waiters: Set<LogicalRoot> }>();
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

  const lastWarned = new Map<string, string>();
  const warnOnce = (subject: string, error: unknown, message: string) => {
    const key = `${errorCode(error) ?? ''}:${message}`;
    if (lastWarned.get(subject) === key) return;
    lastWarned.set(subject, key);
    logger.warn?.(message);
  };

  const isDeliverableNow = (candidatePath: string, allowDirectoryOrGone: boolean): boolean => {
    const key = pathKey(candidatePath);
    if (pinnedFiles.has(key)) return true;
    const win32 = isWin32Path(candidatePath);
    const base = pathBasename(candidatePath);
    for (const lr of logicalRoots.values()) {
      if (lr.removed) continue;
      if (!isPathWithin(lr.lexicalPath, candidatePath, win32)) continue;
      if (lr.rules.some((r) => r.filter === undefined || r.filter.test(base))) return true;
      if (allowDirectoryOrGone && !isTransientSidecar(base)) return true;
    }
    return false;
  };

  // ------------------------------------------------ semilattice coalescer

  let coalesceKind: 'none' | 'paths' | 'rescan' = 'none';
  const coalescePaths = new Map<string, { path: string; allowDir: boolean }>();
  const coalesceRoots = new Map<string, string>();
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

  const resetCoalescer = () => {
    clearCoalesceTimers();
    coalesceKind = 'none';
    coalescePaths.clear();
    coalesceRoots.clear();
    coalesceReason = '';
  };

  const flushCoalesced = () => {
    clearCoalesceTimers();
    if (closed || coalesceKind === 'none') {
      resetCoalescer();
      return;
    }
    const payload: WatchInvalidation = coalesceKind === 'rescan'
      ? { type: 'rescan', roots: [...coalesceRoots.values()], reason: coalesceReason || 'root-established' }
      : { type: 'paths', paths: [...coalescePaths.values()].map((entry) => entry.path) };
    resetCoalescer();
    onInvalidate(payload);
  };

  const deliverInvalidation = (
    invalidation: WatchInvalidation,
    dirKeys?: ReadonlySet<string>,
  ) => {
    if (closed) return;
    if (!coalesce) {
      onInvalidate(invalidation);
      return;
    }
    const wasIdle = coalesceKind === 'none';
    if (invalidation.type === 'rescan') {
      coalesceKind = 'rescan';
      coalescePaths.clear();
      for (const root of invalidation.roots) coalesceRoots.set(pathKey(root), root);
      if (!coalesceReason) coalesceReason = invalidation.reason;
    } else if (coalesceKind !== 'rescan') {
      coalesceKind = 'paths';
      for (const p of invalidation.paths) {
        const k = pathKey(p);
        const prev = coalescePaths.get(k);
        const allowDir = Boolean(prev?.allowDir || dirKeys?.has(k));
        coalescePaths.set(k, { path: prev?.path ?? p, allowDir });
      }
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

  const statFile = async (key: string, file: string): Promise<FileSignature | null> => {
    try {
      const stats = await stat(file);
      const mtimeMs = typeof stats.mtimeNs === 'bigint'
        ? Number(stats.mtimeNs / 1_000_000_000n) * 1000 + Number(stats.mtimeNs % 1_000_000_000n) / 1_000_000
        : Number(stats.mtimeMs);
      return {
        dev: stats.dev,
        ino: stats.ino,
        size: Number(stats.size),
        mtimeMs,
        isDirectory: typeof stats.isDirectory === 'function'
          ? stats.isDirectory()
          : stats.isDirectory === true,
      };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      warnOnce(key, error, `Obelisk watcher cannot stat ${file}: ${errorMessage(error)}`);
      return baselines.get(key) ?? null;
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
      const observed: Array<readonly [string, string, boolean]> = [
        ...fileTargets.map(([key, file]) => [key, file, false] as const),
        ...[...hotFiles.entries()].map(([key, file]) => [key, file, true] as const),
      ];
      const probes = await mapConcurrent(
        observed,
        effectiveConcurrency,
        ([key, file]) => statFile(key, file),
      );
      if (closed) return;

      const changed: string[] = [];
      for (let i = 0; i < observed.length; i += 1) {
        const [key, snapshotFile, isHot] = observed[i];
        const next = probes[i];
        if (isHot && !hotFiles.has(key)) continue;
        if (!isHot && !pinnedFiles.has(key)) continue;
        const currentFile = (isHot ? hotFiles.get(key) : pinnedFiles.get(key)) ?? snapshotFile;

        if (isHot && next !== null && next.isDirectory) {
          hotFiles.delete(key);
          baselines.delete(key);
          firstHotPoll.delete(key);
          continue;
        }

        const prev = baselines.get(key);
        if (prev === undefined) {
          baselines.set(key, next);
          const silent = isHot && firstHotPoll.get(key) === 'silent';
          if (next !== null && !silent) changed.push(currentFile);
          continue;
        }

        if (firstHotPoll.get(key) === 'catch-up' || signatureChanged(prev, next)) {
          firstHotPoll.delete(key);
          baselines.set(key, next);
          if (next !== null) lastWarned.delete(key);
          changed.push(currentFile);
          if (isHot) {
            if (next === null) {
              hotFiles.delete(key);
              baselines.delete(key);
            } else {
              hotFiles.delete(key);
              hotFiles.set(key, currentFile);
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
    const resolved = resolveTargetPath(rawPath);
    const key = pathKey(resolved);
    if (pinnedFiles.has(key)) return;
    const existingDisplay = hotFiles.get(key);
    if (existingDisplay !== undefined) {
      // The silent poll may have sampled a later append than the reader that sent the hint.
      if (!silent && firstHotPoll.get(key) === 'silent') {
        if (baselines.get(key)) firstHotPoll.set(key, 'catch-up');
        else firstHotPoll.delete(key);
      }
      hotFiles.delete(key);
      hotFiles.set(key, existingDisplay);
      ensurePollLoop();
      return;
    }
    while (hotFiles.size >= maxHotFiles) {
      const oldestKey = hotFiles.keys().next().value;
      if (oldestKey === undefined) break;
      hotFiles.delete(oldestKey);
      baselines.delete(oldestKey);
      firstHotPoll.delete(oldestKey);
    }
    hotFiles.set(key, resolved);
    baselines.set(key, undefined);
    if (silent) firstHotPoll.set(key, 'silent');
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
      const resolved = resolveTargetPath(raw);
      const key = pathKey(resolved);
      if (pinnedFiles.has(key) || seen.has(key)) continue;
      seen.add(key);
      uniqueNewestFirst.push(resolved);
      if (uniqueNewestFirst.length >= maxHotFiles) break;
    }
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
    const win32 = isWin32Path(phys);
    for (const entry of physicalSubs.values()) {
      if (isPathWithin(entry.physicalPath, phys, win32)) return entry.physicalPath;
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
          if (hotPolling === undefined && !hotEnabled) {
            hotEnabled = true;
            ensurePollLoop();
          }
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
      return typeof st.isDirectory === 'function' ? st.isDirectory() : st.isDirectory === true;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return true;
      warnOnce(pathKey(candidatePath), error, `Obelisk watcher cannot stat ${candidatePath}: ${errorMessage(error)}`);
      return true;
    }
  };

  const handleNativeEvents = (events: Array<{ type: string; path: string }>) => {
    if (closed || !events?.length) return;

    type PendingItem =
      | { readonly kind: 'ready'; readonly paths: readonly string[] }
      | { readonly kind: 'probe'; readonly rawPath: string; readonly projectedPaths: readonly string[] };

    const items: PendingItem[] = [];
    const probesToRun: string[] = [];

    for (const event of events) {
      if (!event?.path) continue;
      const rawPath = resolveTargetPath(event.path);
      const rawKey = pathKey(rawPath);
      const pinnedCanonical = pinnedFiles.get(rawKey);
      if (pinnedCanonical !== undefined) {
        items.push({ kind: 'ready', paths: [pinnedCanonical] });
        continue;
      }

      const rulesByProjected = new Map<string, { path: string; rules: TreeRule[] }>();
      for (const lr of logicalRoots.values()) {
        if (lr.state !== 'active') continue;
        const projected = projectToLogicalPath(lr, rawPath);
        if (projected === null) continue;
        const projKey = pathKey(projected);
        const bucket = rulesByProjected.get(projKey);
        if (bucket) bucket.rules.push(...lr.rules);
        else rulesByProjected.set(projKey, { path: projected, rules: [...lr.rules] });
      }
      if (rulesByProjected.size === 0) continue;

      const basename = pathBasename(rawPath);
      const readyProjected: string[] = [];
      const probeProjected: string[] = [];

      for (const [projKey, { path: projected, rules }] of rulesByProjected.entries()) {
        const pinnedProjected = pinnedFiles.get(projKey);
        if (pinnedProjected !== undefined) {
          readyProjected.push(pinnedProjected);
          continue;
        }
        const matchingRules = rules.filter((rule) => rule.filter === undefined || rule.filter.test(basename));
        if (matchingRules.length > 0) {
          readyProjected.push(projected);
          if (hotEnabled && event.type !== 'delete' && matchingRules.some((rule) => rule.hot)) {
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
        probesToRun.push(rawPath);
        items.push({ kind: 'probe', rawPath, projectedPaths: probeProjected });
      }
    }

    if (items.length === 0) return;

    if (probesToRun.length === 0) {
      const delivered: string[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (item.kind !== 'ready') continue;
        for (const p of item.paths) {
          const k = pathKey(p);
          if (!seen.has(k)) {
            seen.add(k);
            delivered.push(p);
          }
        }
      }
      if (delivered.length > 0) {
        deliverInvalidation({ type: 'paths', paths: delivered });
      }
      return;
    }

    const uniqueRawPaths: string[] = [];
    const seenRawKeys = new Set<string>();
    for (const rp of probesToRun) {
      const rk = pathKey(rp);
      if (!seenRawKeys.has(rk)) {
        seenRawKeys.add(rk);
        uniqueRawPaths.push(rp);
      }
    }

    const task = (async () => {
      const results = await mapConcurrent(
        uniqueRawPaths,
        effectiveConcurrency,
        (rp) => probeUnmatchedIsDirectoryOrGone(rp),
      );
      if (closed) return;
      const keepByRawKey = new Map<string, boolean>();
      for (let i = 0; i < uniqueRawPaths.length; i += 1) {
        keepByRawKey.set(pathKey(uniqueRawPaths[i]), results[i]);
      }
      const delivered: string[] = [];
      const seen = new Set<string>();
      const dirKeys = new Set<string>();
      for (const item of items) {
        if (item.kind === 'ready') {
          for (const p of item.paths) {
            const k = pathKey(p);
            if (!seen.has(k) && isDeliverableNow(p, false)) {
              seen.add(k);
              delivered.push(p);
            }
          }
        } else if (keepByRawKey.get(pathKey(item.rawPath))) {
          for (const p of item.projectedPaths) {
            const k = pathKey(p);
            if (!seen.has(k) && isDeliverableNow(p, true)) {
              seen.add(k);
              dirKeys.add(k);
              delivered.push(p);
            }
          }
        }
      }
      if (delivered.length > 0 && !closed) {
        deliverInvalidation({ type: 'paths', paths: delivered }, dirKeys);
      }
    })();
    inflightEventProbes.add(task);
    void task.finally(() => inflightEventProbes.delete(task));
  };

  const activateCoveredLogicalRoots = (phys: string) => {
    const win32 = isWin32Path(phys);
    const rescanRoots: string[] = [];
    for (const lr of logicalRoots.values()) {
      if (lr.removed || lr.physicalPath === null) continue;
      if (!isPathWithin(phys, lr.physicalPath, win32)) continue;
      lr.probing = false;
      if (lr.state !== 'active') {
        const shouldRescan = lr.state === 'retry';
        lr.state = 'active';
        lastWarned.delete(lr.key);
        if (shouldRescan) rescanRoots.push(lr.lexicalPath);
      }
    }
    if (rescanRoots.length > 0) {
      deliverInvalidation({ type: 'rescan', roots: rescanRoots, reason: 'root-established' });
    }
  };

  const handlePhysicalStreamError = (physKey: string, phys: string, err: Error) => {
    const entry = physicalSubs.get(physKey);
    physicalSubs.delete(physKey);
    releaseSubscription(entry?.sub);

    const win32 = isWin32Path(phys);
    let affectedAny = false;
    for (const lr of logicalRoots.values()) {
      if (lr.physicalPath !== null && isPathWithin(phys, lr.physicalPath, win32)) {
        if (findCoveringActivePhysical(lr.physicalPath) === null) {
          warnOnce(lr.key, err, `Obelisk watcher failed for ${lr.lexicalPath}: ${errorMessage(err)}`);
          lr.state = 'retry';
          lr.physicalPath = null;
          lr.probing = false;
          affectedAny = true;
        }
      }
    }
    if (!affectedAny) {
      warnOnce(physKey, err, `Obelisk watcher failed for ${phys}: ${errorMessage(err)}`);
    }
    if (!closed) scheduleRetry();
  };

  const failSubscriptionWaiters = (waiters: Iterable<LogicalRoot>, error: unknown) => {
    let needsRetry = false;
    for (const lr of waiters) {
      lr.probing = false;
      if (lr.removed) continue;
      const covering = lr.physicalPath !== null ? findCoveringActivePhysical(lr.physicalPath) : null;
      if (covering !== null) {
        activateCoveredLogicalRoots(covering);
        continue;
      }
      lr.state = 'retry';
      warnOnce(lr.key, error, `Obelisk watcher failed to subscribe ${lr.lexicalPath}: ${errorMessage(error)}`);
      needsRetry = true;
    }
    if (needsRetry && !closed) scheduleRetry();
  };

  const subscribePhysical = (phys: string, initiator: LogicalRoot, subscribeFn: ParcelSubscribe) => {
    const physK = pathKey(phys);
    const win32 = isWin32Path(phys);
    for (const inflight of subscribingPhysical.values()) {
      if (isPathWithin(inflight.physicalPath, phys, win32)) {
        inflight.waiters.add(initiator);
        return;
      }
    }

    const waiters = new Set<LogicalRoot>([initiator]);
    subscribingPhysical.set(physK, { physicalPath: phys, waiters });

    let result: ReturnType<ParcelSubscribe>;
    try {
      result = subscribeFn(phys, (err, events) => {
        if (closed) return;
        if (err) {
          handlePhysicalStreamError(physK, phys, err);
          return;
        }
        handleNativeEvents(events ?? []);
      });
    } catch (error) {
      subscribingPhysical.delete(physK);
      failSubscriptionWaiters(waiters, error);
      return;
    }

    const tracked = Promise.resolve(result).then((sub) => {
      subscribingPhysical.delete(physK);

      const anyLogicalNeedsPhys = [...logicalRoots.values()].some(
        (lr) => !lr.removed && lr.physicalPath !== null && isPathWithin(phys, lr.physicalPath, win32),
      );
      const coveringAncestor = findCoveringActivePhysical(phys);

      if (closed || !anyLogicalNeedsPhys || coveringAncestor !== null) {
        if (!closed && coveringAncestor !== null) {
          activateCoveredLogicalRoots(coveringAncestor);
        }
        return sub.unsubscribe().catch(() => {});
      }

      physicalSubs.set(physK, { physicalPath: phys, sub });

      for (const [otherKey, otherEntry] of [...physicalSubs.entries()]) {
        if (otherKey !== physK && isPathWithin(phys, otherEntry.physicalPath, win32)) {
          physicalSubs.delete(otherKey);
          releaseSubscription(otherEntry.sub);
        }
      }

      activateCoveredLogicalRoots(phys);
      return undefined;
    }, (error) => {
      const current = subscribingPhysical.get(physK)?.waiters ?? waiters;
      subscribingPhysical.delete(physK);
      failSubscriptionWaiters(current, error);
    });

    inflightSubscribes.add(tracked);
    void tracked.finally(() => inflightSubscribes.delete(tracked));
  };

  const probeLogicalRoot = (lr: LogicalRoot) => {
    if (closed || backendUnavailable || lr.removed || lr.probing || lr.state === 'active') return;
    lr.probing = true;
    void (async () => {
      const subscribeFn = await ensureBackend();
      if (subscribeFn === null || closed || lr.removed || logicalRoots.get(lr.key) !== lr) {
        lr.probing = false;
        return;
      }

      try {
        await access(lr.lexicalPath);
      } catch (error) {
        lr.probing = false;
        if (closed || lr.removed || logicalRoots.get(lr.key) !== lr) return;
        lr.state = 'retry';
        lr.physicalPath = null;
        const code = errorCode(error);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          warnOnce(lr.key, error, `Obelisk watcher cannot access ${lr.lexicalPath}: ${errorMessage(error)}`);
        }
        scheduleRetry();
        return;
      }

      if (closed || lr.removed || logicalRoots.get(lr.key) !== lr) {
        lr.probing = false;
        return;
      }

      let phys: string;
      try {
        phys = resolveTargetPath(await realpath(lr.lexicalPath));
      } catch {
        phys = lr.lexicalPath;
      }

      if (closed || lr.removed || logicalRoots.get(lr.key) !== lr) {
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

    const nextPinned = new Map<string, string>();
    const nextTreeRules = new Map<string, { lexicalPath: string; rules: TreeRule[] }>();

    for (const target of nextTargets) {
      const resolved = resolveTargetPath(target.path);
      const key = pathKey(resolved);
      if (target.kind === 'file') {
        if (!nextPinned.has(key)) nextPinned.set(key, resolved);
      } else {
        const rule: TreeRule = {
          filter: normalizeFilter(target.filter),
          hot: target.hot !== false,
        };
        const bucket = nextTreeRules.get(key);
        if (bucket) bucket.rules.push(rule);
        else nextTreeRules.set(key, { lexicalPath: resolved, rules: [rule] });
      }
    }

    if (nextTreeRules.size > 0) everHadTreeTargets = true;

    // Reconcile pinned exact-file targets.
    for (const oldKey of [...pinnedFiles.keys()]) {
      if (!nextPinned.has(oldKey)) {
        pinnedFiles.delete(oldKey);
        if (!hotFiles.has(oldKey)) baselines.delete(oldKey);
      }
    }
    for (const [newKey, newPath] of nextPinned) {
      if (!pinnedFiles.has(newKey)) {
        pinnedFiles.set(newKey, newPath);
        if (hotFiles.has(newKey)) {
          hotFiles.delete(newKey);
          firstHotPoll.delete(newKey);
        } else if (!baselines.has(newKey)) {
          baselines.set(newKey, undefined);
        }
      }
    }
    fileTargets = [...pinnedFiles.entries()];

    // Reconcile logical tree roots.
    for (const [key, existing] of [...logicalRoots.entries()]) {
      if (!nextTreeRules.has(key)) {
        existing.removed = true;
        logicalRoots.delete(key);
        lastWarned.delete(key);
      }
    }
    for (const [key, { lexicalPath, rules }] of nextTreeRules) {
      const existing = logicalRoots.get(key);
      if (existing) {
        existing.rules = rules;
      } else {
        logicalRoots.set(key, {
          key,
          lexicalPath,
          rules,
          state: isInitial ? 'initial' : 'retry',
          probing: false,
          physicalPath: null,
          removed: false,
        });
      }
    }

    // Prune buffered coalescer entries that are no longer covered after updateTargets().
    if (!isInitial && coalesceKind !== 'none') {
      if (coalesceKind === 'rescan') {
        for (const rootKey of [...coalesceRoots.keys()]) {
          if (!logicalRoots.has(rootKey)) coalesceRoots.delete(rootKey);
        }
        if (coalesceRoots.size === 0) resetCoalescer();
      } else if (coalesceKind === 'paths') {
        for (const [k, entry] of [...coalescePaths.entries()]) {
          if (!isDeliverableNow(entry.path, entry.allowDir)) {
            coalescePaths.delete(k);
          }
        }
        if (coalescePaths.size === 0) resetCoalescer();
      }
    }

    // Prune hot files no longer covered by any active `hot: true` tree rule on updateTargets().
    if (!isInitial && everHadTreeTargets && hotFiles.size > 0) {
      for (const [hKey, hPath] of [...hotFiles.entries()]) {
        const win32 = isWin32Path(hPath);
        const base = pathBasename(hPath);
        const stillHot = [...logicalRoots.values()].some(
          (lr) => (isPathWithin(lr.lexicalPath, hPath, win32)
            || (lr.physicalPath !== null && isPathWithin(lr.physicalPath, hPath, win32)))
            && lr.rules.some((r) => r.hot && (r.filter === undefined || r.filter.test(base))),
        );
        if (!stillHot) {
          hotFiles.delete(hKey);
          baselines.delete(hKey);
          firstHotPoll.delete(hKey);
        }
      }
    }

    // Release physical subscriptions whose root is no longer owned by any remaining logical root.
    const desiredPhysicalKeys = new Set<string>();
    for (const lr of logicalRoots.values()) {
      if (lr.physicalPath !== null) desiredPhysicalKeys.add(pathKey(lr.physicalPath));
    }
    for (const [physKey, entry] of [...physicalSubs.entries()]) {
      if (!desiredPhysicalKeys.has(physKey)) {
        physicalSubs.delete(physKey);
        releaseSubscription(entry.sub);
      }
    }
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
      resetCoalescer();

      const subs = [...physicalSubs.values()].map((entry) => entry.sub);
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
