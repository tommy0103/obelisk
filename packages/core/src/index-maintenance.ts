// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Progressive background maintenance for multi-GB to multi-ten-GB Obelisk SQLite stores:
//   1. Single-index incremental DDL convergence (`migrateCoreSchemaIndexes`)
//   2. Sub-second cold-start `sqlite_stat1` seed (`analysis_limit = 4000`)
//   3. Tier 1 single-index `ANALYZE <index>` (`analysis_limit = 0`) for genuinely small /
//      selective skew-sensitive indexes (`idx_sessions_*` and `idx_tr_failure_session`)
//      so `sqlite_stat4` project/failure histograms stay accurate in milliseconds,
//      bumping `PRAGMA schema_version` without allocating pages so resident read-only
//      `query-worker` handles reload statistics automatically
//   4. Tier 2 bounded single-index `ANALYZE <index>` (`analysis_limit = 4000`) on large
//      `O(messages)` / `O(tool_*)` indexes (including `idx_messages_cwd`) so multi-GB
//      indexes are never full-scanned
//   5. Bounded `PRAGMA incremental_vacuum(500)` (~2 MiB per idle slice) when
//      `auto_vacuum = INCREMENTAL` and `freelist_count > 64`

import { hasPendingCoreSchemaIndexes, migrateCoreSchemaIndexes } from './schema-migrations.ts';
import type { SqliteDb } from './sqlite-types.ts';
import { runWriteTransaction } from './tx.ts';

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
  { name: 'idx_tr_failure_session', table: 'tool_results', tier: 1, minRowidDelta: 10_000, minDeltaRatio: 0.05 },
];

const TIER2_LARGE_INDEXES: readonly TrackedIndexSpec[] = [
  { name: 'idx_messages_time', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_ts', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_main_timeline', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_agent', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_subagent_session', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_messages_cwd', table: 'messages', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_tc_session_name', table: 'tool_calls', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
  { name: 'idx_tr_session', table: 'tool_results', tier: 2, minRowidDelta: 25_000, minDeltaRatio: 0.10 },
];

type IdleMaintenanceSliceKind =
  | 'index_migration'
  | 'bootstrap_stats'
  | 'analyze_tier1'
  | 'analyze_tier2'
  | 'incremental_vacuum'
  | 'noop';

interface IdleMaintenanceSliceResult {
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

function runShortWriteTx(db: SqliteDb, label: string, work: () => void): void {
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

  runWriteTransaction(
    {
      exec: (sql) => db.exec(sql),
      inTransaction: () => isDbInTransaction(db),
    },
    work,
    { label },
  );
}

/**
 * SQLite's `ANALYZE <index_name>` updates `sqlite_stat1` / `sqlite_stat4` rows without
 * incrementing `PRAGMA schema_version` once the stat tables already exist, so long-lived
 * read-only connections would otherwise keep stale in-memory planner histograms. Creating
 * and immediately dropping a transient view inside the same write transaction increments
 * `schema_version` with zero net schema change and zero page allocation, prompting warm
 * readers to re-run `sqlite3AnalysisLoad()` while keeping their B-tree page cache hot.
 */
function bumpMainSchemaCookie(db: SqliteDb): void {
  db.exec(
    'CREATE VIEW IF NOT EXISTS __obelisk_stat_epoch AS SELECT 1; DROP VIEW IF EXISTS __obelisk_stat_epoch;',
  );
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
  const row = db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS max_id FROM ${table}`).get();
  const maxId = Number(row?.max_id ?? 0);
  cache.set(table, maxId);
  return maxId;
}

function isStat1Populated(db: SqliteDb): boolean {
  if (!hasObject(db, 'table', 'sqlite_stat1')) return false;
  return Boolean(db.prepare('SELECT 1 FROM sqlite_stat1 LIMIT 1').get());
}

function readStat1IndexedNames(db: SqliteDb): Set<string> {
  if (!hasObject(db, 'table', 'sqlite_stat1')) return new Set();
  const rows = db.prepare('SELECT DISTINCT idx FROM sqlite_stat1 WHERE idx IS NOT NULL').all();
  return new Set(rows.map((r) => String(r.idx)));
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
  stat1Names: ReadonlySet<string>,
  maxRowidCache: Map<string, number>,
): { readonly due: boolean; readonly currentMaxRowid: number } {
  if (!hasObject(db, 'index', spec.name)) {
    return { due: false, currentMaxRowid: 0 };
  }
  const currentMaxRowid = readTableMaxRowid(db, spec.table, maxRowidCache);
  // If an index was dropped/rebuilt and lost its sqlite_stat1 entry (while its table
  // is non-empty), refresh it immediately even if an older watermark exists.
  if (currentMaxRowid > 0 && !stat1Names.has(spec.name)) {
    return { due: true, currentMaxRowid };
  }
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
      runShortWriteTx(db, 'maint:bootstrap-stats', () => {
        db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
        db.exec('ANALYZE');
        for (const spec of TIER2_LARGE_INDEXES) {
          if (hasObject(db, 'index', spec.name)) {
            const maxId = readTableMaxRowid(db, spec.table, maxRowidCache);
            writeStatWatermark(db, spec, maxId, now);
          }
        }
        bumpMainSchemaCookie(db);
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return { kind: 'bootstrap_stats', hasMore: true };
  }

  const watermarks = readStoredWatermarks(db);
  const stat1Names = readStat1IndexedNames(db);
  const now = Date.now();

  // 3. Tier 1 skew-sensitive small/selective indexes -> full sqlite_stat4 (`analysis_limit = 0`)
  for (const spec of TIER1_SKEW_INDEXES) {
    const check = indexNeedsRefresh(db, spec, watermarks, stat1Names, maxRowidCache);
    if (!check.due) continue;
    try {
      runShortWriteTx(db, `maint:tier1:${spec.name}`, () => {
        db.exec('PRAGMA analysis_limit = 0');
        db.exec(`ANALYZE ${spec.name}`);
        writeStatWatermark(db, spec, check.currentMaxRowid, now);
        bumpMainSchemaCookie(db);
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return {
      kind: 'analyze_tier1',
      target: spec.name,
      hasMore: true,
    };
  }

  // 4. Tier 2 large indexes -> bounded sqlite_stat1 refresh (`analysis_limit = 4000`)
  for (const spec of TIER2_LARGE_INDEXES) {
    const check = indexNeedsRefresh(db, spec, watermarks, stat1Names, maxRowidCache);
    if (!check.due) continue;
    try {
      runShortWriteTx(db, `maint:tier2:${spec.name}`, () => {
        db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
        db.exec(`ANALYZE ${spec.name}`);
        writeStatWatermark(db, spec, check.currentMaxRowid, now);
        bumpMainSchemaCookie(db);
      });
    } finally {
      db.exec('PRAGMA analysis_limit = 0');
    }
    return {
      kind: 'analyze_tier2',
      target: spec.name,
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

export function refreshAllPlannerStats(db: SqliteDb): void {
  const maxRowidCache = new Map<string, number>();
  const now = Date.now();
  try {
    runShortWriteTx(db, 'maint:refresh-all-tier2', () => {
      db.exec(`PRAGMA analysis_limit = ${BOOTSTRAP_ANALYSIS_LIMIT}`);
      db.exec('ANALYZE');
      for (const spec of TIER2_LARGE_INDEXES) {
        if (hasObject(db, 'index', spec.name)) {
          writeStatWatermark(db, spec, readTableMaxRowid(db, spec.table, maxRowidCache), now);
        }
      }
      bumpMainSchemaCookie(db);
    });
    for (const spec of TIER1_SKEW_INDEXES) {
      if (!hasObject(db, 'index', spec.name)) continue;
      runShortWriteTx(db, `maint:refresh-tier1:${spec.name}`, () => {
        db.exec('PRAGMA analysis_limit = 0');
        db.exec(`ANALYZE ${spec.name}`);
        writeStatWatermark(db, spec, readTableMaxRowid(db, spec.table, maxRowidCache), now);
        bumpMainSchemaCookie(db);
      });
    }
  } finally {
    db.exec('PRAGMA analysis_limit = 0');
  }
}
