// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Binding-agnostic SQLite write plumbing shared from the Core package
// (docs/adr/0006). The injected db must expose `exec(sql)`; this works for both
// node:sqlite (CLI) and better-sqlite3 (app), same injection model as
// `persist`.

import { totalmem } from 'node:os';

export interface WriteTxDb {
  exec(sql: string): unknown;
  inTransaction(): boolean;
}

export interface SqliteConnection {
  exec(sql: string): unknown;
  prepare?(sql: string): { get(...bindings: unknown[]): Record<string, unknown> | undefined };
}

const FOUR_GIB_BYTES = 4 * 1024 * 1024 * 1024;
const LOW_MEM_CACHE_SIZE_KIB = 16_384; // 16 MiB
const STD_MEM_CACHE_SIZE_KIB = 32_768; // 32 MiB
const POSIX_READ_MMAP_BYTES = 268_435_456; // 256 MiB

function resolveAdaptiveCacheSizeKib(totalMemBytes = totalmem()): number {
  return totalMemBytes <= FOUR_GIB_BYTES ? LOW_MEM_CACHE_SIZE_KIB : STD_MEM_CACHE_SIZE_KIB;
}

type Phase = 'begin' | 'work' | 'commit' | 'rollback';

export interface WriteTxDiagnostics {
  phase: Phase;
  code: string | null;
  label?: string;
  rollbackSucceeded: boolean | null;
  rollbackError: string | null;
  transactionActive: boolean | null;
  attempts: number;
}

export interface WriteTxOptions {
  // Diagnostic label for this transaction (e.g. a file path or 'finalize').
  label?: string;
}

const BUSY_MESSAGE = /SQLITE_BUSY|database is locked|database is busy/i;

function busyCode(error: unknown): string | null {
  const raw = error as { code?: unknown; errcode?: unknown; message?: unknown } | null;
  const code = (raw?.code ?? raw?.errcode);
  if (typeof code === 'string' && code.startsWith('SQLITE_BUSY')) return code;
  if (typeof raw?.message === 'string' && BUSY_MESSAGE.test(raw.message)) return 'SQLITE_BUSY';
  return null;
}

function errorCode(error: unknown): string | null {
  const raw = error as { code?: unknown } | null;
  return typeof raw?.code === 'string' ? raw.code : null;
}

interface BetterSqliteHandle {
  exec(sql: string): unknown;
  readonly inTransaction: boolean;
}

interface NodeSqliteHandle {
  exec(sql: string): unknown;
  readonly isTransaction: boolean;
}

export function betterSqliteTransactionAdapter(db: BetterSqliteHandle): WriteTxDb {
  return {
    exec: sql => db.exec(sql),
    inTransaction: () => db.inTransaction,
  };
}

export function nodeSqliteTransactionAdapter(db: NodeSqliteHandle): WriteTxDb {
  return {
    exec: sql => db.exec(sql),
    inTransaction: () => db.isTransaction,
  };
}

function transactionState(db: WriteTxDb): boolean | null {
  try {
    return db.inTransaction();
  } catch {
    return null;
  }
}

function attachDiagnostics(error: unknown, diagnostics: WriteTxDiagnostics): void {
  if (!error || typeof error !== 'object') return;
  try {
    (error as { obelisk?: WriteTxDiagnostics }).obelisk = diagnostics;
  } catch {
    // Frozen/native errors must still be rethrown unchanged.
  }
}

// Runs `work` exactly once inside a transaction and returns its value. Retry and
// scheduling policy belongs to the build coordinator, which knows the operation's
// idempotency and total time budget. Cleanup never masks the primary exception.
export function runWriteTransaction<T>(db: WriteTxDb, work: () => T, options: WriteTxOptions = {}): T {
  const { label } = options;
  let phase: Phase = 'begin';
  try {
    db.exec('BEGIN IMMEDIATE');
    phase = 'work';
    const value = work();
    phase = 'commit';
    db.exec('COMMIT');
    return value;
  } catch (error) {
    let rollbackSucceeded: boolean | null = null;
    let rollbackError: string | null = null;
    const activeBeforeRollback = transactionState(db);
    if (activeBeforeRollback !== false) {
      try {
        db.exec('ROLLBACK');
        rollbackSucceeded = true;
      } catch (rollbackFailure) {
        rollbackSucceeded = false;
        rollbackError = rollbackFailure instanceof Error ? rollbackFailure.message : String(rollbackFailure);
      }
    }
    const busy = busyCode(error);
    const diagnostics: WriteTxDiagnostics = {
      phase,
      code: busy ?? errorCode(error),
      label,
      rollbackSucceeded,
      rollbackError,
      transactionActive: transactionState(db),
      attempts: 1,
    };
    attachDiagnostics(error, diagnostics);
    throw error;
  }
}

export interface ConfigureConnectionOptions {
  readonly busyTimeoutMs?: number;
  readonly totalMemBytes?: number;
}

// Applies the connection-level pragmas used by every Obelisk writer. Uses
// exec (not better-sqlite3's .pragma) so one implementation covers both bindings.
// On a brand-new empty database (`page_count === 0`), `auto_vacuum = INCREMENTAL`
// must run BEFORE `journal_mode = WAL` writes page 1 so SQLite initializes
// pointer-map pages natively without requiring a later VACUUM.
export function configureConnection(
  db: SqliteConnection,
  { busyTimeoutMs = 5000, totalMemBytes }: ConfigureConnectionOptions = {},
): void {
  db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
  if (typeof db.prepare === 'function') {
    try {
      const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? -1);
      if (pageCount === 0) {
        db.exec('PRAGMA auto_vacuum=INCREMENTAL');
      }
    } catch {
      // Read-only or mock handles continue directly to WAL/cache setup.
    }
  }
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  // Keep temp_store=DEFAULT (0) so small sorts stay in the pager cache while
  // huge unindexed GROUP BY / ORDER BY queries spill safely to anonymous OS
  // temp files instead of bypassing cache_size in C heap.
  db.exec('PRAGMA temp_store=DEFAULT');
  const cacheSizeKib = resolveAdaptiveCacheSizeKib(totalMemBytes);
  db.exec(`PRAGMA cache_size=-${cacheSizeKib}`);
}

export interface ConfigureReadConnectionOptions {
  readonly busyTimeoutMs?: number;
  readonly totalMemBytes?: number;
  readonly platform?: NodeJS.Platform;
}

// Applies bounded read-only engine settings across CLI, query-worker, and Desktop
// without mutating database files. Disables mmap on Windows so MapViewOfFile
// never blocks WAL truncation, and keeps temp_store=DEFAULT so large unindexed
// sorts spill to anonymous temp descriptors instead of growing C heap unboundedly.
export function configureReadConnection(
  db: SqliteConnection,
  {
    busyTimeoutMs = 250,
    totalMemBytes,
    platform = process.platform,
  }: ConfigureReadConnectionOptions = {},
): void {
  db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
  db.exec('PRAGMA temp_store=DEFAULT');
  const cacheSizeKib = resolveAdaptiveCacheSizeKib(totalMemBytes);
  db.exec(`PRAGMA cache_size=-${cacheSizeKib}`);
  const mmapBytes = platform === 'win32' ? 0 : POSIX_READ_MMAP_BYTES;
  db.exec(`PRAGMA mmap_size=${mmapBytes}`);
}
