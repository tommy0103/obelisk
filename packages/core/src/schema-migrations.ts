// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import type { SqliteDb } from './sqlite-types.ts';
import { runWriteTransaction } from './tx.ts';

const COLUMN_MIGRATIONS = [
  ['sessions', 'source', "TEXT DEFAULT 'claude'"],
  ['messages', 'content_type', 'TEXT'],
  ['messages', 'is_meta', 'INTEGER DEFAULT 0'],
  ['messages', 'visibility', "TEXT DEFAULT 'visible'"],
  ['messages', 'source', "TEXT DEFAULT 'claude'"],
  ['messages', 'harness_kind', 'TEXT'],
  ['sessions', 'started_by', 'TEXT'],
  ['tool_calls', 'presentation', "TEXT DEFAULT 'default'"],
  ['workflows', 'parent_tool_use_id', 'TEXT'],
  ['index_state', 'cursor', 'TEXT'],
  ['index_state', 'replay_required', 'INTEGER NOT NULL DEFAULT 0'],
  ['summaries', 'visibility', "TEXT DEFAULT 'visible'"],
  ['summaries', 'input_tokens', 'INTEGER'],
  ['summaries', 'output_tokens', 'INTEGER'],
  ['memories', 'anchors', 'TEXT'],
  ['memories', 'deleted_at', 'TEXT'],
  ['memories', 'deleted_reason', 'TEXT'],
  ['sessions', 'machine_id', 'TEXT'],
  ['sessions', 'machine_name', 'TEXT'],
  ['sessions', 'repo', 'TEXT'],
] as const;

const REQUIRED_TABLES = ['tool_errors_fts'] as const;

type IndexMigrationStep =
  | {
      readonly kind: 'drop';
      readonly name: string;
      readonly table: string;
    }
  | {
      readonly kind: 'ensure';
      readonly name: string;
      readonly table: string;
      readonly createSql: string;
      readonly normalizedTargetSql: string;
    };

/**
 * Normalize an index CREATE statement so `schema.sql` (`CREATE INDEX IF NOT EXISTS ...;`)
 * compares equal to `sqlite_master.sql` (`CREATE INDEX ...`) while preserving exact case
 * inside single-quoted string literals (such as `'Exit code %'`).
 */
function normalizeIndexDdl(rawSql: string): string {
  const literals: string[] = [];
  // Tokenize single-quoted literals and `--` line comments in a single pass so
  // `--` inside `'...'` is never mistaken for a comment.
  const tokenized = rawSql.replace(/'(?:''|[^'])*'|--[^\r\n]*/g, (match) => {
    if (match.startsWith('--')) return ' ';
    const idx = literals.length;
    literals.push(match);
    return `__LIT_${idx}__`;
  });
  const collapsed = tokenized
    .trim()
    .replace(/;+\s*$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/^create\s+(unique\s+)?index\s+if\s+not\s+exists\s+/, 'create $1index ')
    .replace(/\s*([(),])\s*/g, '$1');
  return collapsed.replace(/__lit_(\d+)__/g, (_, idxStr: string) => literals[Number(idxStr)] ?? '');
}

function defineEnsureStep(name: string, table: string, createSql: string): IndexMigrationStep {
  return {
    kind: 'ensure',
    name,
    table,
    createSql,
    normalizedTargetSql: normalizeIndexDdl(createSql),
  };
}

// Ordered by highest storage/latency payoff first:
//   1. Drop redundant 50+ MB `idx_messages_session` first so subsequent index builds
//      reuse its freed in-file B-tree pages without growing the `.sqlite` file.
//   2. Upgrade small `idx_sessions_project_start` (< 20 ms).
//   3-5. Upgrade `idx_messages_time`, `idx_messages_ts`, and covering `idx_messages_main_timeline`.
//   6-7. Build partial covering `idx_messages_cwd` and `idx_tr_failure_session`.
//   8-9. Narrow `idx_messages_agent` to `WHERE agent_id IS NOT NULL` first so freed
//        NULL-bucket pages are reused by `idx_messages_subagent_session`.
const CORE_INDEX_MIGRATION_STEPS: readonly IndexMigrationStep[] = [
  {
    kind: 'drop',
    name: 'idx_messages_session',
    table: 'messages',
  },
  defineEnsureStep(
    'idx_sessions_project_start',
    'sessions',
    'CREATE INDEX idx_sessions_project_start ON sessions(project, started_at DESC, id)',
  ),
  defineEnsureStep(
    'idx_messages_time',
    'messages',
    'CREATE INDEX idx_messages_time ON messages(timestamp DESC, session_id, role, is_meta, visibility, uuid)',
  ),
  defineEnsureStep(
    'idx_messages_ts',
    'messages',
    'CREATE INDEX idx_messages_ts ON messages(session_id, timestamp, role, is_meta, visibility, agent_id, uuid)',
  ),
  defineEnsureStep(
    'idx_messages_main_timeline',
    'messages',
    "CREATE INDEX idx_messages_main_timeline ON messages(session_id, timestamp, uuid, visibility, agent_id) WHERE agent_id IS NULL AND COALESCE(visibility, 'visible') = 'visible'",
  ),
  defineEnsureStep(
    'idx_messages_cwd',
    'messages',
    "CREATE INDEX idx_messages_cwd ON messages(cwd, session_id, timestamp DESC) WHERE cwd IS NOT NULL AND cwd != ''",
  ),
  defineEnsureStep(
    'idx_tr_failure_session',
    'tool_results',
    "CREATE INDEX idx_tr_failure_session ON tool_results(session_id, message_uuid, tool_use_id) WHERE is_error = 1 OR content LIKE 'Exit code %'",
  ),
  defineEnsureStep(
    'idx_messages_agent',
    'messages',
    'CREATE INDEX idx_messages_agent ON messages(agent_id) WHERE agent_id IS NOT NULL',
  ),
  defineEnsureStep(
    'idx_messages_subagent_session',
    'messages',
    'CREATE INDEX idx_messages_subagent_session ON messages(session_id, agent_id) WHERE agent_id IS NOT NULL',
  ),
];

const DEFERRED_POPULATED_INDEX_NAMES: readonly string[] = CORE_INDEX_MIGRATION_STEPS
  .filter((s): s is Extract<IndexMigrationStep, { kind: 'ensure' }> => s.kind === 'ensure')
  .map((s) => s.name);

const DEFERRED_POPULATED_INDEX_RE = new RegExp(
  `CREATE\\s+INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+(?:${DEFERRED_POPULATED_INDEX_NAMES.join('|')})\\b[\\s\\S]*?;\\s*`,
  'g',
);

export function hasPopulatedCoreTables(db: SqliteDb): boolean {
  if (typeof db.prepare !== 'function') return false;
  for (const table of ['messages', 'sessions', 'tool_results'] as const) {
    if (!tableExists(db, table)) continue;
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) return true;
  }
  return false;
}

/**
 * Strips large 1.0 covering-index CREATE statements when installing base tables/triggers
 * onto an already-populated database so Electron's UI main thread and real-time sync pushes
 * never block synchronously on multi-GB index builds; `migrateCoreSchemaIndexes` builds
 * them incrementally in background slices.
 */
export function stripDeferredPopulatedIndexes(schemaSql: string): string {
  return schemaSql.replace(DEFERRED_POPULATED_INDEX_RE, '');
}

function tableExists(db: SqliteDb, table: string): boolean {
  return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

function readExistingIndexes(db: SqliteDb): Map<string, string> {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
    .all();
  const byName = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.name === 'string') {
      byName.set(row.name, typeof row.sql === 'string' ? normalizeIndexDdl(row.sql) : '');
    }
  }
  return byName;
}

function collectPendingIndexSteps(db: SqliteDb): IndexMigrationStep[] {
  const existingTables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => String(r.name)),
  );
  const existingIndexes = readExistingIndexes(db);
  const pending: IndexMigrationStep[] = [];
  for (const step of CORE_INDEX_MIGRATION_STEPS) {
    if (!existingTables.has(step.table)) continue;
    if (step.kind === 'drop') {
      if (existingIndexes.has(step.name)) pending.push(step);
      continue;
    }
    const currentSql = existingIndexes.get(step.name);
    if (currentSql !== step.normalizedTargetSql) {
      pending.push(step);
    }
  }
  return pending;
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

function runIsolatedDdlStep(db: SqliteDb, label: string, work: () => void): void {
  if (isDbInTransaction(db)) {
    db.exec('SAVEPOINT obelisk_idx_mig');
    try {
      work();
      db.exec('RELEASE obelisk_idx_mig');
    } catch (error) {
      try {
        db.exec('ROLLBACK TO obelisk_idx_mig');
        db.exec('RELEASE obelisk_idx_mig');
      } catch {
        // Outer transaction rollback will clean up if savepoint recovery fails.
      }
      throw error;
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

function clearIndexStatWatermark(db: SqliteDb, indexName: string): void {
  if (!tableExists(db, 'index_state')) return;
  db.prepare('DELETE FROM index_state WHERE jsonl_path = ?').run(`__maint_stat_v1:${indexName}__`);
}

interface CoreIndexMigrationOptions {
  readonly maxSteps?: number;
  readonly budgetMs?: number;
}

interface CoreIndexMigrationResult {
  readonly stepsRun: number;
  readonly remaining: number;
  readonly applied: readonly string[];
}

/**
 * Checks only required tables and additive columns so passive readers and
 * `daemon_active` arbitration continue operating seamlessly while background
 * writers progressively upgrade large physical indexes.
 */
export function coreSchemaNeedsMigration(db: SqliteDb): boolean {
  if (!tableExists(db, 'usf_sessions') || !tableExists(db, 'usf_turns')) return true;
  const columnsByTable = new Map<string, Set<string>>();
  for (const [table, column] of COLUMN_MIGRATIONS) {
    if (!tableExists(db, table)) return true;
    let columns = columnsByTable.get(table);
    if (!columns) {
      columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
      columnsByTable.set(table, columns);
    }
    if (!columns.has(column)) return true;
  }
  for (const table of REQUIRED_TABLES) {
    if (!tableExists(db, table)) return true;
  }
  return false;
}

export function hasPendingCoreSchemaIndexes(db: SqliteDb): boolean {
  return collectPendingIndexSteps(db).length > 0;
}

/**
 * Progressively upgrades or drops outdated secondary indexes one index per
 * independent short write transaction (`DROP INDEX IF EXISTS` + `CREATE INDEX`).
 * Safe to interrupt and resume at any boundary on multi-ten-GB databases.
 */
export function migrateCoreSchemaIndexes(
  db: SqliteDb,
  options: CoreIndexMigrationOptions = {},
): CoreIndexMigrationResult {
  const pending = collectPendingIndexSteps(db);
  if (pending.length === 0) {
    return { stepsRun: 0, remaining: 0, applied: [] };
  }

  const maxSteps =
    options.maxSteps !== undefined ? Math.max(0, Math.trunc(options.maxSteps)) : pending.length;
  const budgetMs = options.budgetMs;
  const startedAt = performance.now();
  const applied: string[] = [];

  for (const step of pending) {
    if (applied.length >= maxSteps) break;
    if (
      budgetMs !== undefined
      && applied.length >= 1
      && performance.now() - startedAt >= budgetMs
    ) {
      break;
    }

    if (step.kind === 'drop') {
      runIsolatedDdlStep(db, `drop:${step.name}`, () => {
        db.exec(`DROP INDEX IF EXISTS ${step.name}`);
        clearIndexStatWatermark(db, step.name);
      });
      applied.push(`drop:${step.name}`);
    } else {
      runIsolatedDdlStep(db, `index:${step.name}`, () => {
        db.exec(`DROP INDEX IF EXISTS ${step.name}`);
        db.exec(step.createSql);
        clearIndexStatWatermark(db, step.name);
      });
      applied.push(`index:${step.name}`);
    }
  }

  const remaining = collectPendingIndexSteps(db).length;
  return {
    stepsRun: applied.length,
    remaining,
    applied,
  };
}

/** Binding-agnostic additive migrations shared by the CLI and desktop app. */
export function migrateCoreSchemaColumns(db: SqliteDb): void {
  const columnsByTable = new Map<string, Set<string>>();
  for (const [table, column, definition] of COLUMN_MIGRATIONS) {
    if (!tableExists(db, table)) continue;
    let columns = columnsByTable.get(table);
    if (!columns) {
      columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
      columnsByTable.set(table, columns);
    }
    if (columns.has(column)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    columns.add(column);
  }
}
