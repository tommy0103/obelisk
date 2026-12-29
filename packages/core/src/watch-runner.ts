// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Shared single-flight filesystem watch batch scheduler (`@obelisk/core/watch-runner`).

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
  let retryKind: 'writer-lease' | 'incomplete-inventory' | null = null;

  let running = false;
  let pending = false;
  let pendingExplicitReason: string | null = null;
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
    if (stopped) return false;
    try {
      return writeHeartbeat();
    } catch (error) {
      logger.warn?.(`Obelisk heartbeat failed: ${(error as Error).message}`);
      return false;
    }
  };

  const promoteWatchHints = (hints?: readonly string[]) => {
    if (stopped || !hints || hints.length === 0) return;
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

  const clearRetryTimer = () => {
    if (retryTimer !== null) timers.clearTimeout(retryTimer);
    retryTimer = null;
    retryKind = null;
  };

  const requeueDeferredOrIncomplete = (
    batch: WatchBatch,
    { isDeferred, incompleteInventory }: { isDeferred: boolean; incompleteInventory: boolean },
  ) => {
    if (stopped) return;
    if (isDeferred) {
      if (incompleteInventory || batch.kind === 'full') requestFullInventory();
      else addChangedPath(batch.paths);
      // The pending batch will drain the requeued work immediately.
      if (pending) return;

      if (retryKind === 'incomplete-inventory') {
        clearRetryTimer();
      }
      if (!stopped && retryTimer === null) {
        retryKind = 'writer-lease';
        retryTimer = timers.setTimeout(() => {
          retryTimer = null;
          retryKind = null;
          void runBuildNow('writer-lease', batch.kind === 'paths' && !incompleteInventory ? [] : undefined);
        }, deferredRetryMs);
      }
      return;
    }

    // For `!isDeferred && incompleteInventory`: do NOT mark `fullInventoryPending = true`
    // until the backoff timer actually fires, so ordinary single-file watch events during
    // the 30s -> 10m backoff window stay fast targeted `paths` builds instead of escalating
    // every file edit into a 17-provider full scan!
    if (!stopped && retryTimer === null) {
      const retryMs = nextInventoryRetryMs;
      retryKind = 'incomplete-inventory';
      retryTimer = timers.setTimeout(() => {
        retryTimer = null;
        retryKind = null;
        void runBuildNow('incomplete-inventory');
      }, retryMs);
      nextInventoryRetryMs = Math.min(
        nextInventoryRetryMs * 2,
        Math.max(heartbeatMs, MAX_INVENTORY_RETRY_MS),
      );
    }
  };

  const executeOneBatch = async (reason: string, batch: WatchBatch): Promise<void> => {
    if (stopped) return;
    if (canRun) {
      const permitted = await canRun();
      if (stopped) return;
      if (!permitted) {
        requeueDeferredOrIncomplete(batch, { isDeferred: true, incompleteInventory: false });
        return;
      }
    }

    const retrySessionIds = [...deferredSessionIds];
    const buildChangedPaths = batch.kind === 'full' ? undefined : batch.paths;
    const result = await runBatch({
      reason,
      batch,
      changedPaths: buildChangedPaths,
      ...(retrySessionIds.length > 0 ? { retrySessionIds } : {}),
    });
    if (stopped) return;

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
      if (retryKind === 'incomplete-inventory') {
        clearRetryTimer();
      }
    }

    if (result?.deferred || incompleteInventory) {
      requeueDeferredOrIncomplete(batch, {
        isDeferred: Boolean(result?.deferred),
        incompleteInventory,
      });
      if (result?.deferred) return;
    }

    publishHeartbeat();
  };

  const startBuild = (initialReason: string, initialBatch: WatchBatch): Promise<void> => {
    if (stopped) return idlePromise;
    clearBurstTimers();
    running = true;
    pending = false;
    pendingExplicitReason = null;

    idlePromise = (async () => {
      let nextReason: string | null = initialReason;
      let nextBatch: WatchBatch | null = initialBatch;
      while (nextBatch !== null && !stopped) {
        const currentReason = nextReason ?? 'pending';
        const currentBatch = nextBatch;
        nextReason = null;
        nextBatch = null;
        try {
          await executeOneBatch(currentReason, currentBatch);
        } catch (error) {
          if (!stopped) {
            logger.warn?.(`Obelisk index build failed: ${(error as Error).message}`);
          }
        }
        if (pending && !stopped) {
          pending = false;
          const explicitReason = pendingExplicitReason;
          pendingExplicitReason = null;
          const followUp = takeBatch();
          if (followUp !== null) {
            nextReason = explicitReason ?? 'pending';
            nextBatch = followUp;
          }
        }
      }
    })().finally(() => {
      running = false;
    });

    return idlePromise;
  };

  const runBuildNow = (reason = 'manual', paths?: readonly string[]): Promise<void> => {
    if (paths === undefined) requestFullInventory();
    else addChangedPath(paths);
    if (stopped) return idlePromise;
    if (paths === undefined || retryKind !== 'incomplete-inventory') {
      clearRetryTimer();
    }
    if (running) {
      pending = true;
      pendingExplicitReason = reason;
      return idlePromise;
    }
    clearBurstTimers();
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

    if (changedPath === undefined || retryKind !== 'incomplete-inventory') {
      clearRetryTimer();
    }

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

  const instantiateWatcher = (initialTargets: readonly WatchTarget[]): AdaptiveWatcher =>
    createWatcher({
      targets: initialTargets,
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

  const startWatching = () => {
    if (stopped || watcher !== null || currentTargets.length === 0) return;
    watcher = instantiateWatcher(currentTargets);
  };

  const start = ({ buildOnStart = true }: { buildOnStart?: boolean } = {}) => {
    if (started && !stopped) return;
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
      // Watcher had not been created yet because initial targets were empty;
      // bootstrap empty and apply via updateTargets so added tree roots emit `rescan`.
      watcher = instantiateWatcher([]);
      watcher.updateTargets(currentTargets);
    }
  };

  const stop = (): Promise<void> => {
    stopped = true;
    started = false;
    pending = false;
    pendingExplicitReason = null;
    clearBurstTimers();
    clearRetryTimer();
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
