// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Progressive background maintenance for multi-GB to multi-ten-GB Obelisk SQLite stores:
//   1. Single-index incremental DDL convergence (`migrateCoreSchemaIndexes`)
//   2. Sub-second cold-start `sqlite_stat1` seed (`analysis_limit = 4000`)
//   3. Tier 1 single-index `ANALYZE <index>` (`analysis_limit = 0`) for small/partial
//      skew-sensitive indexes so `sqlite_stat4` project/failure histograms stay accurate
//      in tens of milliseconds without touching main table heaps
//   4. Tier 2 bounded single-index `ANALYZE <index>` (`analysis_limit = 4000`) on large
//      monotonic message/tool indexes so multi-GB indexes are never full-scanned
//   5. Bounded `PRAGMA incremental_vacuum(500)` (~2 MiB per idle slice) when
//      `auto_vacuum = INCREMENTAL` and `freelist_count > 64`

import { hasPendingCoreSchemaIndexes, migrateCoreSchemaIndexes } from './schema-migrations.ts';
import type { SqliteDb } from './sqlite-types.ts';

const BOOTSTRAP_ANALYSIS_LIMIT = 4000;
const INCREMENTAL_VACUUM_MIN_FREELIST = 64;
const INCREMENTAL_VACUUM_SLICE_PAGES = 500;
const STAT_MARKER_PREFIX = '__maint_stat_v1:';

interface TrackedIndexSpec {
  readonly name: string;
  readonly table: 'sessions' | 'messages' | 'tool_calls' | 'tool_results';
  readonly tier: 1 | 2;
  readonly minRowidDelta: number;
  readonly minDeltaRatio: number;
}

const TIER1_SKEW_INDEXES: readonly TrackedIndexSpec[] = [
  { name: 'idx_sessions_project_start', table: 'sessions', tier: 1, minRowidDelta: 500, minDeltaRatio: 0.05 },
  { name: 'idx_sessions_catalogue_order', table: 'sessions', tier: 1, minRowidDelta: 500, minDeltaRatio: 0.05 },
  { name: 'idx_sessions_source', table: 'sessions', tier: 1, minRowidDelta: 500, minDeltaRatio: 0.05 },
  { name: 'idx_sessions_repo', table: 'sessions', tier: 1, minRowidDelta: 500, minDeltaRatio: 0.05 },
  { name: 'idx_messages_cwd', table: 'messages', tier: 1, minRowidDelta: 10_000, minDeltaRatio: 0.05 },
  { name: 'idx_tr_failure_session', table: 'tool_results', tier: 1, minRowidDelta: 10_000, minDeltaRatio: 0.05 },
];

const TIER2_LARGE_INDEXES: readonly TrackedIndexSpec[] = [
  { name: 'idx_messages_time', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_ts', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_main_timeline', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_tc_session_name', table: 'tool_calls', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_tr_session', table: 'tool_results', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
];

export type IdleMaintenanceSliceKind =
  | 'index_migration'
  | 'bootstrap_stats'
  | 'analyze_tier1'
  | 'analyze_tier2'
  | 'incremental_vacuum'
  | 'noop';

export interface IdleMaintenanceSliceResult {
  readonly kind: IdleMaintenanceSliceKind;
  readonly target?: string;
  readonly hasMore: boolean;
}

function statMarkerKey(indexName: string): string {
  return `${STAT_MARKER_PREFIX}${indexName}__`;
}

function isDbInTransaction(db: SqliteDb): boolean {
  const candidate = db as unknown as {
    readonly isTransaction?: boolean;
    readonly inTransaction?: boolean;
  };
  if (typeof candidate.isTransaction === 'boolean') return candidate.isTransaction;
  if (typeof candidate.inTransaction === 'boolean') return candidate.inTransaction;
  return false;
}

function runShortWriteTx(db: SqliteDb, work: () => void): void {
  if (isDbInTransaction(db)) {
    db.exec('SAVEPOINT obelisk_maint_slice');
    try {
      work();
      db.exec('RELEASE obelisk_maint_slice');
    } catch (err) {
      try {
        db.exec('ROLLBACK TO obelisk_maint_slice');
        db.exec('RELEASE obelisk_maint_slice');
      } catch {
        // Outer transaction rollback will clean up.
      }
      throw err;
    }
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    work();
    db.exec('COMMIT');
  } catch (err) {
    if (isDbInTransaction(db)) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Keep primary error.
      }
    }
    throw err;
  }
}

function hasObject(db: SqliteDb, type: 'table' | 'index', name: string): boolean {
  return Boolean(
    db
      .prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?')
      .get(type, name),
  );
}

function readTableMaxRowid(
  db: SqliteDb,
  table: TrackedIndexSpec['table'],
  cache: Map<string, number>,
): number {
  const hit = cache.get(table);
  if (hit !== undefined) return hit;
  if (!hasObject(db, 'table', table)) {
    cache.set(table, 0);
    return 0;
  }
  // O(log N) rightmost B-tree spine probe (~3-4 page reads even on a 100 GB DB).
  const row = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_id FROM ${table}`).get();
  const maxId = Number(row?.max_id ?? 0);
  cache.set(table, maxId);
  return maxId;
}

function isStat1Populated(db: SqliteDb): boolean {
  if (!hasObject(db, 'table', 'sqlite_stat1')) return false;
  return Boolean(db.prepare('SELECT 1 FROM sqlite_stat1 LIMIT 1').get());
}

function writeStatWatermark(
  db: SqliteDb,
  spec: TrackedIndexSpec,
  watermark: number,
  nowMs: number,
): void {
  if (!hasObject(db, 'table', 'index_state')) return;
  db.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, ?, ?, ?)',
  ).run(
    statMarkerKey(spec.name),
    nowMs,
    watermark,
    JSON.stringify({ tier: spec.tier, stat4: spec.tier === 1 }),
  );
}

function readStoredWatermarks(db: SqliteDb): Map<string, number> {
  const map = new Map<string, number>();
  if (!hasObject(db, 'table', 'index_state')) return map;
  const rows = db
    .prepare('SELECT jsonl_path, lines_processed FROM index_state WHERE jsonl_path GLOB ?')
    .all(`${STAT_MARKER_PREFIX}*__`);
  for (const row of rows) {
    if (typeof row.jsonl_path === 'string') {
      map.set(row.jsonl_path, Number(row.lines_processed ?? 0));
    }
  }
  return map;
}

function indexNeedsRefresh(
  db: SqliteDb,
  spec: TrackedIndexSpec,
  watermarks: ReadonlyMap<string, number>,
  maxRowidCache: Map<string, number>,
): { readonly due: boolean; readonly currentMaxRowid: number } {
  if (!hasObject(db, 'index', spec.name)) {
    return { due: false, currentMaxRowid: 0 };
  }
  const currentMaxRowid = readTableMaxRowid(db, spec.table, maxRowidCache);
  const key = statMarkerKey(spec.name);
  const prev = watermarks.get(key);
  if (prev === undefined) {
    return { due: true, currentMaxRowid };
  }
  const threshold = Math.max(spec.minRowidDelta, Math.floor(prev * spec.minDeltaRatio));
  return {
    due: Math.abs(currentMaxRowid - prev) >= threshold,
    currentMaxRowid,
  };
}

/**
 * Executes at most ONE short maintenance unit under the caller's writer lease:
 *   1. One pending 1.0 covering-index DDL step, else
 *   2. Sub-second `analysis_limit = 4000` cold-start `sqlite_stat1` seed, else
 *   3. One Tier 1 `analysis_limit = 0; ANALYZE <index>` (`sqlite_stat4` histogram), else
 *   4. One Tier 2 `analysis_limit = 4000; ANALYZE <index>` (`sqlite_stat1` refresh), else
 *   5. One `PRAGMA incremental_vacuum(500)` slice when `auto_vacuum = INCREMENTAL`.
 */
export function runIdleMaintenanceSlice(db: SqliteDb): IdleMaintenanceSliceResult {
  // 1. Progressive single-index migration
  if (hasPendingCoreSchemaIndexes(db)) {
    const mig = migrateCoreSchemaIndexes(db, { maxSteps: 1 });
    if (mig.stepsRun > 0) {
      return {
        kind: 'index_migration',
        ...(mig.applied[0] ? { target: mig.applied[0] } : {}),
        hasMore: true,
      };
    }
  }

  // 2. Cold-start bootstrap seed when sqlite_stat1 is absent/empty
  const maxRowidCache = new Map<string, number>();
  if (!isStat1Populated(db)) {
    const now = Date.now();
    try {
      runShortWriteTx(db, () => {
        db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
        db.exec('ANALYZE');
        // Tier 2 large indexes are satisfied by the bounded bootstrap pass;
        // Tier 1 watermarks stay unset so subsequent slices upgrade them with full stat4!
        for (const spec of TIER2_LARGE_INDEXES) {
          if (hasObject(db, 'index', spec.name)) {
            const maxId = readTableMaxRowid(db, spec.table, maxRowidCache);
            writeStatWatermark(db, spec, maxId, now);
          }
        }
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return { kind: 'bootstrap_stats', hasMore: true };
  }

  const watermarks = readStoredWatermarks(db);
  const now = Date.now();

  // 3. Tier 1 skew-sensitive small/partial indexes -> full sqlite_stat4 (`analysis_limit = 0`)
  const dueTier1: { readonly spec: TrackedIndexSpec; readonly currentMaxRowid: number }[] = [];
  for (const spec of TIER1_SKEW_INDEXES) {
    const check = indexNeedsRefresh(db, spec, watermarks, maxRowidCache);
    if (check.due) dueTier1.push({ spec, currentMaxRowid: check.currentMaxRowid });
  }
  if (dueTier1.length > 0) {
    const picked = dueTier1[0]!;
    try {
      runShortWriteTx(db, () => {
        db.exec('PRAGMA analysis_limit = 0');
        db.exec(`ANALYZE ${picked.spec.name}`);
        writeStatWatermark(db, picked.spec, picked.currentMaxRowid, now);
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return {
      kind: 'analyze_tier1',
      target: picked.spec.name,
      hasMore: true,
    };
  }

  // 4. Tier 2 large indexes -> bounded sqlite_stat1 refresh (`analysis_limit = 4000`)
  const dueTier2: { readonly spec: TrackedIndexSpec; readonly currentMaxRowid: number }[] = [];
  for (const spec of TIER2_LARGE_INDEXES) {
    const check = indexNeedsRefresh(db, spec, watermarks, maxRowidCache);
    if (check.due) dueTier2.push({ spec, currentMaxRowid: check.currentMaxRowid });
  }
  if (dueTier2.length > 0) {
    const picked = dueTier2[0]!;
    try {
      runShortWriteTx(db, () => {
        db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
        db.exec(`ANALYZE ${picked.spec.name}`);
        writeStatWatermark(db, picked.spec, picked.currentMaxRowid, now);
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return {
      kind: 'analyze_tier2',
      target: picked.spec.name,
      hasMore: true,
    };
  }

  // 5. Incremental vacuum slice (~2 MiB) when auto_vacuum = INCREMENTAL (2)
  if (!isDbInTransaction(db)) {
    const autoVac = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0);
    if (autoVac === 2) {
      const freeBefore = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
      if (freeBefore > INCREMENTAL_VACUUM_MIN_FREELIST) {
        db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_SLICE_PAGES})`);
        const freeAfter = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
        return {
          kind: 'incremental_vacuum',
          hasMore: freeAfter > INCREMENTAL_VACUUM_MIN_FREELIST && freeAfter < freeBefore,
        };
      }
    }
  }

  return { kind: 'noop', hasMore: false };
}

/**
 * Full statistics refresh used after explicit `obelisk --build` (`force: true`)
 * or `obelisk compact`: seeds bounded `sqlite_stat1` across all tables and then
 * upgrades every Tier 1 skew-sensitive index with `analysis_limit = 0` (`sqlite_stat4`).
 */
export function refreshAllPlannerStats(db: SqliteDb): void {
  const maxRowidCache = new Map<string, number>();
  const now = Date.now();
  try {
    runShortWriteTx(db, () => {
      db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
      db.exec('ANALYZE');
      for (const spec of TIER2_LARGE_INDEXES) {
        if (hasObject(db, 'index', spec.name)) {
          writeStatWatermark(db, spec, readTableMaxRowid(db, spec.table, maxRowidCache), now);
        }
      }
    });
    for (const spec of TIER1_SKEW_INDEXES) {
      if (!hasObject(db, 'index', spec.name)) continue;
      runShortWriteTx(db, () => {
        db.exec('PRAGMA analysis_limit = 0');
        db.exec(`ANALYZE ${spec.name}`);
        writeStatWatermark(db, spec, readTableMaxRowid(db, spec.table, maxRowidCache), now);
      });
    }
  } finally {
    db.exec('PRAGMA analysis_limit = 0');
  }
}
