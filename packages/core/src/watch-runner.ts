// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Shared single-flight filesystem watch batch scheduler (`@obelisk/core/watch-runner`).
//
// Couples `@obelisk/adaptive-watcher` with a single-flight batch execution loop
// for both Electron Desktop background indexing and CLI `obelisk watch`:
// - Backfills `TRANSCRIPT_FILE_FILTER` onto unfiltered `tree` WatchTargets by
//   default while preserving explicit provider filters (e.g. Hermes `state.db`,
//   OpenCode channel DBs, Antigravity `transcript*.jsonl`).
// - Never arms burst debounce timers while a batch is already running: events
//   arriving mid-build fold into the next semilattice batch (`full` absorbs
//   `paths`) and run immediately when the active build settles, making phantom
//   post-build timers structurally impossible (#86 / #103).
// - Feeds `watchHints` (`newest-first`) straight back into `watcher.promote()`.
// - Handles `canRun` admission and `deferred` writer-lease retries (250 ms,
//   preserving `affectedSessionIds` as `retrySessionIds`), exponential backoff
//   on `inventoryIssues` up to 10 minutes, periodic full-inventory `reconcile`,
//   and optional daemon heartbeat publishing.

import {
  createAdaptiveWatcher,
  type AdaptiveWatcher,
  type AdaptiveWatcherTimers,
  type ParcelSubscribe,
  type StatProbeResult,
  type WatchTarget,
} from '../../adaptive-watcher/src/index.ts';
import { TRANSCRIPT_FILE_FILTER } from './parsing.ts';

export type WatchBatch =
  | { readonly kind: 'full' }
  | { readonly kind: 'paths'; readonly paths: string[] };

export interface WatchBatchRunArgs {
  readonly reason: string;
  readonly batch: WatchBatch;
  /** Defined iff `batch.kind === 'paths'`; matches `buildIndex({ changedPaths })`. */
  readonly changedPaths?: string[];
  readonly retrySessionIds?: string[];
}

export interface WatchBatchResult {
  readonly deferred?: boolean;
  readonly complete?: boolean;
  readonly affectedSessionIds?: readonly string[];
  /** Newest-first hot-file hints automatically promoted into the watcher poller. */
  readonly watchHints?: readonly string[];
  readonly inventoryIssues?: readonly { provider: string; path: string; error: string }[];
}

export interface WatchRunnerTimers extends AdaptiveWatcherTimers {
  setInterval?: (fn: () => void, ms?: number) => any;
  clearInterval?: (handle: any) => void;
}

export interface WatchRunnerOptions {
  watchTargets?: readonly WatchTarget[];
  /**
   * Default RegExp applied to `tree` targets that omit `filter`.
   * Defaults to `TRANSCRIPT_FILE_FILTER`; set `null` to leave unfiltered trees untouched.
   */
  defaultTreeFilter?: RegExp | null;
  runBatch: (args: WatchBatchRunArgs) => WatchBatchResult | void | Promise<WatchBatchResult | void>;
  /** Optional admission hook; returning `false` defers the batch like a busy writer lease. */
  canRun?: () => boolean | Promise<boolean>;
  writeHeartbeat?: () => unknown;
  debounceMs?: number;
  stabilityMs?: number;
  maxWaitMs?: number;
  heartbeatMs?: number;
  watchRetryMs?: number;
  deferredRetryMs?: number;
  reconcileMs?: number;
  hotPolling?: boolean;
  watchPollMs?: number;
  statConcurrency?: number;
  subscribe?: ParcelSubscribe;
  stat?: (path: string) => Promise<StatProbeResult>;
  access?: (path: string) => Promise<unknown>;
  realpath?: (path: string) => Promise<string>;
  createWatcher?: typeof createAdaptiveWatcher;
  timers?: WatchRunnerTimers;
  logger?: { warn?: (msg: string) => void };
}

export interface WatchRunner {
  start(options?: { buildOnStart?: boolean }): void;
  stop(): Promise<void>;
  scheduleBuild(reason?: string, changedPath?: string | readonly string[]): void;
  runBuildNow(reason?: string, paths?: readonly string[]): Promise<void>;
  updateTargets(watchTargets: readonly WatchTarget[]): void;
  promoteWatchHints(hints?: readonly string[]): void;
  idle(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_STABILITY_MS = 500;
const DEFAULT_MAX_WAIT_MS = 1500;
const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_WATCH_RETRY_MS = 5000;
const DEFAULT_DEFERRED_RETRY_MS = 250;
const DEFAULT_RECONCILE_MS = 5 * 60_000;
const MAX_INVENTORY_RETRY_MS = 10 * 60_000;

export function createWatchRunner({
  watchTargets = [],
  defaultTreeFilter,
  runBatch,
  canRun,
  writeHeartbeat = () => {},
  debounceMs = DEFAULT_DEBOUNCE_MS,
  stabilityMs = DEFAULT_STABILITY_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  watchRetryMs = DEFAULT_WATCH_RETRY_MS,
  deferredRetryMs = DEFAULT_DEFERRED_RETRY_MS,
  reconcileMs = DEFAULT_RECONCILE_MS,
  hotPolling,
  watchPollMs,
  statConcurrency,
  subscribe,
  stat,
  access,
  realpath,
  createWatcher = createAdaptiveWatcher,
  timers = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
  },
  logger = console,
}: WatchRunnerOptions): WatchRunner {
  if (typeof runBatch !== 'function') {
    throw new Error('createWatchRunner() requires runBatch');
  }

  const effectiveDefaultFilter = defaultTreeFilter === undefined
    ? TRANSCRIPT_FILE_FILTER
    : defaultTreeFilter;

  const normalizeTargets = (raw: readonly WatchTarget[]): WatchTarget[] =>
    raw.map((target) => (
      target.kind === 'tree' && target.filter === undefined && effectiveDefaultFilter !== null
        ? { ...target, filter: effectiveDefaultFilter }
        : target
    ));

  let currentTargets = normalizeTargets(watchTargets);
  let watcher: AdaptiveWatcher | null = null;
  let started = false;
  let stopped = false;

  let buildTimer: unknown = null;
  let stabilityTimer: unknown = null;
  let maxWaitTimer: unknown = null;
  let heartbeatTimer: unknown = null;
  let reconcileTimer: unknown = null;
  let retryTimer: unknown = null;

  let running = false;
  let pending = false;
  let lastReason: string | null = null;
  let changedPaths = new Set<string>();
  const deferredSessionIds = new Set<string>();
  let fullInventoryPending = false;
  let nextInventoryRetryMs = heartbeatMs;
  let idlePromise: Promise<void> = Promise.resolve();

  const requestFullInventory = () => {
    fullInventoryPending = true;
    changedPaths.clear();
  };

  const addChangedPath = (input?: string | readonly string[]) => {
    if (input === undefined) return;
    if (typeof input !== 'string') {
      for (const item of input) addChangedPath(item);
      return;
    }
    const name = input ? String(input) : '';
    if (name && !fullInventoryPending) changedPaths.add(name);
  };

  const takeBatch = (): WatchBatch | null => {
    if (fullInventoryPending) {
      fullInventoryPending = false;
      changedPaths.clear();
      return { kind: 'full' };
    }
    if (changedPaths.size === 0) return null;
    const paths = [...changedPaths];
    changedPaths = new Set();
    return { kind: 'paths', paths };
  };

  const publishHeartbeat = () => {
    try {
      return writeHeartbeat();
    } catch (error) {
      logger.warn?.(`Obelisk heartbeat failed: ${(error as Error).message}`);
      return false;
    }
  };

  const promoteWatchHints = (hints?: readonly string[]) => {
    if (!hints || hints.length === 0) return;
    watcher?.promote(hints);
  };

  const clearBurstTimers = () => {
    if (buildTimer !== null) timers.clearTimeout(buildTimer);
    if (stabilityTimer !== null) timers.clearTimeout(stabilityTimer);
    if (maxWaitTimer !== null) timers.clearTimeout(maxWaitTimer);
    buildTimer = null;
    stabilityTimer = null;
    maxWaitTimer = null;
  };

  const requeueDeferredOrIncomplete = (
    batch: WatchBatch,
    { isDeferred, incompleteInventory }: { isDeferred: boolean; incompleteInventory: boolean },
  ) => {
    if (incompleteInventory || batch.kind === 'full') requestFullInventory();
    else addChangedPath(batch.paths);

    if (!stopped && retryTimer === null) {
      const retryReason = isDeferred ? 'writer-lease' : 'incomplete-inventory';
      const retryMs = isDeferred ? deferredRetryMs : nextInventoryRetryMs;
      retryTimer = timers.setTimeout(() => {
        retryTimer = null;
        void runBuildNow(retryReason);
      }, retryMs);
      if (!isDeferred) {
        nextInventoryRetryMs = Math.min(
          nextInventoryRetryMs * 2,
          Math.max(heartbeatMs, MAX_INVENTORY_RETRY_MS),
        );
      }
    }
  };

  const startBuild = (reason: string, batch: WatchBatch): Promise<void> => {
    if (stopped) return idlePromise;
    clearBurstTimers();
    running = true;
    pending = false;
    const buildChangedPaths = batch.kind === 'full' ? undefined : batch.paths;

    idlePromise = (async () => {
      if (canRun) {
        const permitted = await canRun();
        if (!permitted) {
          requeueDeferredOrIncomplete(batch, { isDeferred: true, incompleteInventory: false });
          return;
        }
      }

      const retrySessionIds = [...deferredSessionIds];
      const result = await runBatch({
        reason,
        batch,
        changedPaths: buildChangedPaths,
        ...(retrySessionIds.length > 0 ? { retrySessionIds } : {}),
      });

      promoteWatchHints(result?.watchHints);

      if (result?.deferred) {
        for (const sessionId of result.affectedSessionIds ?? []) {
          deferredSessionIds.add(sessionId);
        }
      } else {
        deferredSessionIds.clear();
      }

      if (result?.complete === false) {
        for (const issue of result.inventoryIssues ?? []) {
          logger.warn?.(
            `Obelisk indexed a partial ${issue.provider} inventory at ${issue.path}: ${issue.error}`,
          );
        }
      }

      const incompleteInventory = (result?.inventoryIssues?.length ?? 0) > 0;
      if (!result?.deferred && !incompleteInventory && batch.kind === 'full') {
        nextInventoryRetryMs = heartbeatMs;
      }

      if (result?.deferred || incompleteInventory) {
        requeueDeferredOrIncomplete(batch, {
          isDeferred: Boolean(result?.deferred),
          incompleteInventory,
        });
        if (result?.deferred) return;
      }

      publishHeartbeat();
    })()
      .catch((error) => {
        if (!stopped) {
          logger.warn?.(`Obelisk index build failed: ${(error as Error).message}`);
        }
      })
      .finally(() => {
        running = false;
        if (pending && !stopped) {
          pending = false;
          const followUp = takeBatch();
          if (followUp) void startBuild('pending', followUp);
        }
      });

    return idlePromise;
  };

  const runBuildNow = (reason = 'manual', paths?: readonly string[]): Promise<void> => {
    addChangedPath(paths);
    if (stopped) return idlePromise;
    if (running) {
      pending = true;
      return idlePromise;
    }
    return startBuild(reason, takeBatch() ?? { kind: 'full' });
  };

  const fireBurst = () => {
    const batch = takeBatch();
    clearBurstTimers();
    if (!batch) return;
    void startBuild(lastReason || 'watch', batch);
  };

  const scheduleBuild = (reason = 'change', changedPath?: string | readonly string[]) => {
    if (stopped) return;
    if (changedPath === undefined) requestFullInventory();
    else addChangedPath(changedPath);
    lastReason = reason;

    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;

    if (running) {
      pending = true;
      return;
    }

    if (buildTimer !== null) timers.clearTimeout(buildTimer);
    if (stabilityTimer !== null) timers.clearTimeout(stabilityTimer);
    buildTimer = null;
    stabilityTimer = null;

    if (maxWaitMs > 0 && maxWaitTimer === null) {
      maxWaitTimer = timers.setTimeout(fireBurst, maxWaitMs);
    }

    buildTimer = timers.setTimeout(() => {
      buildTimer = null;
      if (stabilityMs <= 0) {
        fireBurst();
        return;
      }
      stabilityTimer = timers.setTimeout(() => {
        stabilityTimer = null;
        fireBurst();
      }, stabilityMs);
    }, debounceMs);
  };

  const startWatching = () => {
    if (stopped || watcher !== null || currentTargets.length === 0) return;
    watcher = createWatcher({
      targets: currentTargets,
      onInvalidate: (invalidation) => {
        if (invalidation.type === 'rescan') {
          scheduleBuild('watch');
          return;
        }
        if (invalidation.paths.length > 0) {
          scheduleBuild('watch', invalidation.paths);
        }
      },
      retryDelayMs: watchRetryMs,
      hotPolling,
      ...(watchPollMs !== undefined ? { pollIntervalMs: watchPollMs } : {}),
      ...(statConcurrency !== undefined ? { statConcurrency } : {}),
      ...(subscribe !== undefined ? { subscribe } : {}),
      ...(stat !== undefined ? { stat } : {}),
      ...(access !== undefined ? { access } : {}),
      ...(realpath !== undefined ? { realpath } : {}),
      timers,
      logger,
    });
  };

  const start = ({ buildOnStart = true }: { buildOnStart?: boolean } = {}) => {
    stopped = false;
    started = true;
    publishHeartbeat();
    if (buildOnStart) scheduleBuild('startup');
    startWatching();
    if (typeof timers.setInterval === 'function') {
      if (heartbeatMs > 0) {
        heartbeatTimer = timers.setInterval(() => {
          publishHeartbeat();
        }, heartbeatMs);
      }
      if (reconcileMs > 0) {
        reconcileTimer = timers.setInterval(() => {
          scheduleBuild('reconcile');
        }, reconcileMs);
      }
    }
  };

  const updateTargets = (nextWatchTargets: readonly WatchTarget[]) => {
    currentTargets = normalizeTargets(nextWatchTargets);
    if (stopped || !started) return;
    if (currentTargets.length === 0) {
      if (watcher !== null) {
        const closing = watcher.close();
        watcher = null;
        void closing.catch(() => {});
      }
      return;
    }
    if (watcher !== null) {
      watcher.updateTargets(currentTargets);
    } else {
      startWatching();
    }
  };

  const stop = (): Promise<void> => {
    stopped = true;
    started = false;
    pending = false;
    clearBurstTimers();
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
    nextInventoryRetryMs = heartbeatMs;
    if (typeof timers.clearInterval === 'function') {
      if (heartbeatTimer !== null) timers.clearInterval(heartbeatTimer);
      if (reconcileTimer !== null) timers.clearInterval(reconcileTimer);
    }
    heartbeatTimer = null;
    reconcileTimer = null;
    const closedPromise = watcher ? Promise.resolve(watcher.close()) : Promise.resolve();
    watcher = null;
    void closedPromise.catch(() => {});
    return closedPromise;
  };

  return {
    start,
    stop,
    scheduleBuild,
    runBuildNow,
    updateTargets,
    promoteWatchHints,
    idle: () => idlePromise,
  };
}
