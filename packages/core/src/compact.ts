// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Explicit local database defragmentation and freelist compaction (`obelisk compact`).
// Never runs automatically during background migrations (avoiding surprise 2x disk
// usage or multi-minute startup stalls) and never exposes a remote HTTP trigger.

import { existsSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DB_PATH, installSchema, openWriterLeaseDb } from './db.ts';
import { refreshAllPlannerStats } from './index-maintenance.ts';
import { migrateCoreSchemaColumns, migrateCoreSchemaIndexes } from './schema-migrations.ts';
import { configureConnection, configureReadConnection } from './tx.ts';
import { acquireWriterLease, syncSleep, writerLockPathFor } from './writer-lease.ts';

const DESKTOP_HEARTBEAT_FRESH_MS = 60_000;
const FULL_VACUUM_HEADROOM_BYTES = 256 * 1024 * 1024; // 256 MiB safety margin
const INCREMENTAL_COMPACT_CHUNK_PAGES = 2000; // ~8 MiB per lease slice

interface CompactDatabaseOptions {
  readonly dbPath?: string;
  readonly incremental?: boolean;
  readonly availableDiskBytesOverride?: number;
  readonly availableTempDiskBytesOverride?: number;
  readonly sameTempFilesystemOverride?: boolean;
  readonly onNotice?: (message: string) => void;
}

export interface CompactDatabaseResult {
  readonly ok: true;
  readonly dbPath: string;
  readonly mode: 'full' | 'incremental';
  readonly beforeBytes: number;
  readonly afterBytes: number;
  readonly reclaimedBytes: number;
  readonly autoVacuum: 'incremental';
  readonly freelistBefore: number;
  readonly freelistAfter: number;
  readonly durationMs: number;
}

function fileSizeOrZero(filePath: string): number {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function totalDbDiskBytes(dbPath: string): number {
  return fileSizeOrZero(dbPath) + fileSizeOrZero(`${dbPath}-wal`);
}

function readAvailableDiskBytes(dirPath: string): number | null {
  try {
    const fsStats = statfsSync(dirPath);
    const available = BigInt(fsStats.bavail) * BigInt(fsStats.bsize);
    return available > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(available);
  } catch {
    return null;
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function resolveSqliteTempDir(fallbackDir: string): string {
  for (const key of ['SQLITE_TMPDIR', 'TMPDIR', 'TMP', 'TEMP'] as const) {
    const raw = process.env[key];
    if (typeof raw === 'string' && raw.trim() && existsSync(raw.trim())) {
      return resolve(raw.trim());
    }
  }
  const sysTmp = tmpdir();
  return existsSync(sysTmp) ? resolve(sysTmp) : fallbackDir;
}

function sharesFilesystemDevice(dirA: string, dirB: string): boolean {
  try {
    return (
      statSync(dirA, { bigint: true }).dev === statSync(dirB, { bigint: true }).dev
    );
  } catch {
    return true;
  }
}

function inspectPreflightState(dbPath: string): {
  readonly desktopActive: boolean;
  readonly serveActive: boolean;
  readonly autoVacuum: number;
  readonly freelistCount: number;
} {
  const rdb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    configureReadConnection(rdb, { busyTimeoutMs: 500 });
    const now = Date.now();
    let desktopActive = false;
    let serveActive = false;
    const hasIndexState = Boolean(
      rdb
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'index_state'")
        .get(),
    );
    if (hasIndexState) {
      const appHb = rdb
        .prepare("SELECT mtime FROM index_state WHERE jsonl_path = '__app_heartbeat__'")
        .get();
      desktopActive = Boolean(
        appHb && typeof appHb.mtime === 'number' && now - appHb.mtime < DESKTOP_HEARTBEAT_FRESH_MS,
      );
      const serveHb = rdb
        .prepare("SELECT mtime FROM index_state WHERE jsonl_path = '__serve_heartbeat__'")
        .get();
      serveActive = Boolean(
        serveHb
          && typeof serveHb.mtime === 'number'
          && now - serveHb.mtime < DESKTOP_HEARTBEAT_FRESH_MS,
      );
    }
    const autoVacuum = Number(rdb.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0);
    const freelistCount = Number(rdb.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
    return { desktopActive, serveActive, autoVacuum, freelistCount };
  } finally {
    rdb.close();
  }
}

function assertDesktopNotActive(desktopActive: boolean): void {
  if (desktopActive) {
    throw new Error(
      'Cannot run "obelisk compact" while Obelisk.app owns index writes; quit Obelisk.app and retry',
    );
  }
}

export function compactDatabase(options: CompactDatabaseOptions = {}): CompactDatabaseResult {
  const startedAt = performance.now();
  const resolvedDbPath = resolve(options.dbPath ?? DB_PATH);
  if (!existsSync(resolvedDbPath)) {
    throw new Error(
      `Obelisk index does not exist at ${resolvedDbPath}; run "obelisk --build" first`,
    );
  }

  const preflight = inspectPreflightState(resolvedDbPath);
  assertDesktopNotActive(preflight.desktopActive);

  const incremental = options.incremental === true;
  if (incremental && preflight.autoVacuum !== 2) {
    throw new Error(
      'Database has auto_vacuum=NONE; run "obelisk compact" once without --incremental to upgrade to incremental auto-vacuum',
    );
  }

  const beforeBytes = totalDbDiskBytes(resolvedDbPath);
  if (!incremental) {
    const dbDir = dirname(resolvedDbPath);
    const tempDir = resolveSqliteTempDir(dbDir);
    const sameFs =
      options.sameTempFilesystemOverride ?? sharesFilesystemDevice(dbDir, tempDir);
    const availableDbBytes =
      options.availableDiskBytesOverride ?? readAvailableDiskBytes(dbDir);
    if (sameFs) {
      // In WAL mode, VACUUM materializes a ~1x temporary copy AND writes ~1x pages
      // into `-wal` before unlinking the temp file and truncating `-wal` / `.sqlite`.
      const requiredSameFsBytes = 2 * beforeBytes + FULL_VACUUM_HEADROOM_BYTES;
      if (availableDbBytes !== null && availableDbBytes < requiredSameFsBytes) {
        throw new Error(
          `Insufficient free disk space to compact ${resolvedDbPath}: WAL VACUUM on a single filesystem requires at least ${formatMiB(requiredSameFsBytes)} free (${formatMiB(availableDbBytes)} available)`,
        );
      }
    } else {
      const requiredPerVolumeBytes = beforeBytes + FULL_VACUUM_HEADROOM_BYTES;
      if (availableDbBytes !== null && availableDbBytes < requiredPerVolumeBytes) {
        throw new Error(
          `Insufficient free disk space on database volume for ${resolvedDbPath}: requires at least ${formatMiB(requiredPerVolumeBytes)} free (${formatMiB(availableDbBytes)} available)`,
        );
      }
      const availableTmpBytes =
        options.availableTempDiskBytesOverride ?? readAvailableDiskBytes(tempDir);
      if (availableTmpBytes !== null && availableTmpBytes < requiredPerVolumeBytes) {
        throw new Error(
          `Insufficient free disk space in temporary directory (${tempDir}) to compact ${resolvedDbPath}: requires at least ${formatMiB(requiredPerVolumeBytes)} free (${formatMiB(availableTmpBytes)} available)`,
        );
      }
    }
  }

  if (preflight.serveActive) {
    options.onNotice?.(
      'Note: local obelisk serve is active; incoming sync writes may queue briefly while compaction holds the writer lease.',
    );
  }

  const lockPath = writerLockPathFor(resolvedDbPath);

  if (incremental) {
    let freelistAfter = preflight.freelistCount;
    let maxSlices = 10_000;
    while (maxSlices-- > 0) {
      const lease = acquireWriterLease({
        lockPath,
        openDb: openWriterLeaseDb,
        waitMs: 10_000,
        retryDelayMs: 25,
      });
      if (!lease) {
        throw new Error(`Timed out waiting for Obelisk writer lease (${lockPath})`);
      }
      let shouldContinue: boolean;
      let db: DatabaseSync | null = null;
      try {
        const underLease = inspectPreflightState(resolvedDbPath);
        assertDesktopNotActive(underLease.desktopActive);
        db = new DatabaseSync(resolvedDbPath);
        configureConnection(db, { busyTimeoutMs: 1000 });
        const beforeSlice = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
        if (beforeSlice > 0) {
          db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_COMPACT_CHUNK_PAGES})`);
        }
        freelistAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
        shouldContinue = freelistAfter > 0 && freelistAfter < beforeSlice;
        if (!shouldContinue) {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        }
      } finally {
        db?.close();
        lease.release();
      }
      if (!shouldContinue) break;
      if (preflight.serveActive) {
        syncSleep(15);
      }
    }

    const afterBytes = totalDbDiskBytes(resolvedDbPath);
    return {
      ok: true,
      dbPath: resolvedDbPath,
      mode: 'incremental',
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      autoVacuum: 'incremental',
      freelistBefore: preflight.freelistCount,
      freelistAfter,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  // Full defragmentation + permanent upgrade to `auto_vacuum = INCREMENTAL`
  const lease = acquireWriterLease({
    lockPath,
    openDb: openWriterLeaseDb,
    waitMs: 10_000,
    retryDelayMs: 25,
  });
  if (!lease) {
    throw new Error(`Timed out waiting for Obelisk writer lease (${lockPath})`);
  }

  let freelistAfter: number;
  let db: DatabaseSync | null = null;
  try {
    const underLease = inspectPreflightState(resolvedDbPath);
    assertDesktopNotActive(underLease.desktopActive);
    db = new DatabaseSync(resolvedDbPath);
    configureConnection(db, { busyTimeoutMs: 2000 });
    migrateCoreSchemaColumns(db);
    installSchema(db);
    // Drop redundant 50+ MB `idx_messages_session` and converge all 1.0 covering
    // indexes BEFORE VACUUM so VACUUM never copies dead index pages!
    migrateCoreSchemaIndexes(db);
    if (db.isTransaction) {
      throw new Error('Cannot run VACUUM inside an active SQLite transaction');
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    refreshAllPlannerStats(db);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    freelistAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  } finally {
    db?.close();
    lease.release();
  }

  const afterBytes = totalDbDiskBytes(resolvedDbPath);
  return {
    ok: true,
    dbPath: resolvedDbPath,
    mode: 'full',
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    autoVacuum: 'incremental',
    freelistBefore: preflight.freelistCount,
    freelistAfter,
    durationMs: Math.round(performance.now() - startedAt),
  };
}
