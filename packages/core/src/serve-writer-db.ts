// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Resident writable `DatabaseSync` handle manager for `serve-writer-worker`.
// Keeps the SQLite handle warm across back-to-back sync batches on POSIX so
// sequential HTTP pushes rely on SQLite's periodic `PASSIVE` auto-checkpoints
// instead of forcing `WAL_CHECKPOINT(TRUNCATE)` on every single push, while:
//  - rotating immediately whenever `(dev, ino)` changes after an atomic rebuild,
//  - yielding immediately when Desktop `Obelisk.app` (`__app_heartbeat__`) is fresh,
//  - closing automatically after an idle grace period (or on error / shutdown),
//  - releasing before going idle on Windows so Win32 `!FILE_SHARE_DELETE`
//    never blocks Desktop `replaceDbWithTemp` (ADR-0022 §4).

import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { installSchema } from './db.ts';
import { exactStatSync } from './providers/exact-stat.ts';
import { migrateCoreSchemaColumns } from './schema-migrations.ts';
import type { NodeSqliteDb } from './sqlite-types.ts';
import { configureConnection } from './tx.ts';

const DEFAULT_WRITER_IDLE_CLOSE_MS = 2_000;
const DESKTOP_HEARTBEAT_FRESH_MS = 60_000;

export interface ServeWriterDbManagerOptions {
  readonly dbPath: string;
  readonly idleCloseMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly onRotate?: () => void;
  readonly hasQueuedWork?: () => boolean;
  readonly isDraining?: () => boolean;
  readonly acquireIdleLease?: () => { release(): void } | null;
  readonly statFile?: (path: string) => { readonly dev: string; readonly ino: string };
  readonly openDb?: (path: string) => NodeSqliteDb;
}

export interface ServeWriterDbManager {
  acquireUnderLease(): NodeSqliteDb;
  releaseAfterUse(
    usedDb: NodeSqliteDb,
    options?: { readonly hadError?: boolean; readonly forceClose?: boolean },
  ): void;
  hasOpenHandle(): boolean;
  close(): void;
}

function isDesktopHeartbeatFreshOnHandle(db: NodeSqliteDb): boolean {
  try {
    const row = db
      .prepare("SELECT mtime FROM index_state WHERE jsonl_path = '__app_heartbeat__'")
      .get();
    return Boolean(
      row && typeof row.mtime === 'number' && Date.now() - row.mtime < DESKTOP_HEARTBEAT_FRESH_MS,
    );
  } catch {
    return false;
  }
}

export function createServeWriterDbManager(
  options: ServeWriterDbManagerOptions,
): ServeWriterDbManager {
  const { dbPath } = options;
  const platform = options.platform ?? process.platform;
  const idleCloseMs = Math.max(10, options.idleCloseMs ?? DEFAULT_WRITER_IDLE_CLOSE_MS);
  const statFile = options.statFile ?? exactStatSync;
  const openDb = options.openDb ?? ((path: string) => new DatabaseSync(path));

  let cached: {
    readonly db: NodeSqliteDb;
    readonly dev: string;
    readonly ino: string;
  } | null = null;
  let lastSeenIdentity: { readonly dev: string; readonly ino: string } | null = null;
  let idleTimer: NodeJS.Timeout | null = null;

  const readDiskIdentity = (): { readonly dev: string; readonly ino: string } | null => {
    try {
      const st = statFile(dbPath);
      return { dev: st.dev, ino: st.ino };
    } catch {
      return null;
    }
  };

  const clearIdleTimer = (): void => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const closeCached = (): void => {
    clearIdleTimer();
    if (cached !== null) {
      const toClose = cached.db;
      cached = null;
      try {
        toClose.close();
      } catch {
        // Ignore close errors on evicted writer handle.
      }
    }
  };

  const scheduleIdleClose = (): void => {
    clearIdleTimer();
    if (cached === null) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (cached === null) return;
      if (options.isDraining?.() || options.hasQueuedWork?.()) return;
      let lease: { release(): void } | null = null;
      try {
        lease = options.acquireIdleLease?.() ?? null;
      } catch {
        // Proceed with best-effort handle release even if idle lease check throws.
      }
      try {
        closeCached();
      } finally {
        lease?.release();
      }
    }, idleCloseMs);
    idleTimer.unref?.();
  };

  return {
    acquireUnderLease(): NodeSqliteDb {
      clearIdleTimer();
      const currentDisk = existsSync(dbPath) ? readDiskIdentity() : null;
      const identityChanged =
        lastSeenIdentity !== null
        && (currentDisk === null
          || currentDisk.dev !== lastSeenIdentity.dev
          || currentDisk.ino !== lastSeenIdentity.ino);

      if (identityChanged) {
        closeCached();
        options.onRotate?.();
      } else if (
        cached !== null
        && (currentDisk === null
          || currentDisk.dev !== cached.dev
          || currentDisk.ino !== cached.ino)
      ) {
        closeCached();
      }

      if (cached !== null) {
        return cached.db;
      }

      mkdirSync(dirname(dbPath), { recursive: true });
      const db = openDb(dbPath);
      try {
        configureConnection(db, { busyTimeoutMs: 250 });
        migrateCoreSchemaColumns(db);
        installSchema(db);
      } catch (err) {
        try {
          db.close();
        } catch {
          // Preserve primary initialization error.
        }
        throw err;
      }

      const nextIdentity = readDiskIdentity();
      lastSeenIdentity = nextIdentity;
      cached = {
        db,
        dev: nextIdentity?.dev ?? '',
        ino: nextIdentity?.ino ?? '',
      };
      return db;
    },

    releaseAfterUse(
      usedDb: NodeSqliteDb,
      releaseOptions?: { readonly hadError?: boolean; readonly forceClose?: boolean },
    ): void {
      if (cached?.db !== usedDb) {
        try {
          usedDb.close();
        } catch {
          // Ignore close errors on non-resident handle.
        }
        return;
      }

      if (releaseOptions?.hadError || releaseOptions?.forceClose) {
        closeCached();
        return;
      }

      if (isDesktopHeartbeatFreshOnHandle(usedDb)) {
        closeCached();
        return;
      }

      if (platform === 'win32') {
        if (options.hasQueuedWork?.()) {
          scheduleIdleClose();
        } else {
          closeCached();
        }
        return;
      }

      scheduleIdleClose();
    },

    hasOpenHandle(): boolean {
      return cached !== null;
    },

    close(): void {
      closeCached();
    },
  };
}
