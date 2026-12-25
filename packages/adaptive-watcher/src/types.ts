// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Pure runtime-agnostic type declarations for `@obelisk/adaptive-watcher`.
// Kept free of Node.js module and global type references so browser/renderer
// typecheckers (`vue-tsc` with `types: ["vite/client"]`) can traverse
// `@obelisk/core` provider types without pulling `@types/node` into the DOM.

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
  dev: number | bigint;
  ino: number | bigint;
  size: number;
  mtimeMs: number;
  isDirectory?: boolean;
};

/** Real fs.Stats / fs.BigIntStats exposes isDirectory() as a method; test fakes may use a plain boolean. */
export type StatProbeResult = {
  dev: number | bigint;
  ino: number | bigint;
  size: number | bigint;
  mtimeMs: number | bigint;
  mtimeNs?: bigint;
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
