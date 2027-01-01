// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Passive-pull indexing orchestration for the Core package.
import { RetryableSourceReadError } from './providers/source-read-error.ts';
import { existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareRetainedSnapshot } from './snapshot.ts';
import { DB_PATH, installSchema, openDb, openReadDb, openWriterLeaseDb } from './db.ts';
import {
  backfillSessionTitles,
  backfillUnresolvedSessionProjectPathsOnce,
  dropMessageFtsTriggers,
  dropToolErrorsFtsTriggers,
  ensureFtsReady,
  ensureToolErrorsFtsReady,
  refreshSessionProjectPaths,
  repairOrphanedSessionMetadata,
} from './index-finalize.ts';
import { inferProjectPath } from './parsing.ts';
import {
  createProviderIndexPlan,
  indexProviderPlan,
  indexProviderPlanStrict,
  ProviderIndexFailure,
  readRecentTranscriptHints,
  writeProviderIndexMarkers,
} from './provider-indexing.ts';
import { CLAUDE_CANONICAL_TRANSCRIPT_MARKER } from './providers/claude.ts';
import { planLegacyClaudeRootIdentityMigration, reconcileLegacyClaudeRootIdentities } from './providers/claude-migration.ts';
import { nodeSqliteTransactionAdapter } from './tx.ts';
import { acquireWriterLease, writerLockPathFor } from './writer-lease.ts';
import { runRetryableWriteTransaction, isBeginBusyFailure, hasUnusableTransaction } from './write-coordinator.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
  resolveSessionStorageMode,
} from './provider-settings.ts';
import type { SessionStorageMode } from './persist-usf.ts';
import { readExistingMachineStamp, type LocalMachineStamp } from './machine-identity.ts';
import { runIdleMaintenanceSlice, refreshAllPlannerStats } from './index-maintenance.ts';
import {
  coreSchemaNeedsMigration,
  hasPendingCoreSchemaIndexes,
  migrateCoreSchemaIndexes,
} from './schema-migrations.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import type { NodeSqliteDb, SqliteDb } from './sqlite-types.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';

interface SkippedFile {
  provider: string;
  path: string;
  error: string;
  diagnostics?: unknown;
}

interface BuildCheckOptions {
  now?: number;
  ignoreRecentBuild?: boolean;
  ignoreDaemonOwnership?: boolean;
}

interface BuildIndexOptions {
  force?: boolean;
  // Bypass the recent-build debounce without selecting the force full-republish
  // path: the build stays incremental. Used by the invocation-nonce freshness
  // recovery, which needs the just-written transcript indexed cheaply.
  ignoreRecentBuild?: boolean;
  // Bypass the daemon-ownership policy check (fresh __app_heartbeat__). Narrow
  // carve-out for the invocation-nonce freshness build: the writer lease
  // remains the sole write arbitrator, and the build stays incremental so
  // daemon and CLI cursors in index_state stay consistent. force does NOT
  // imply this; the carve-out is always explicit (ADR 0006 amendment).
  ignoreDaemonOwnership?: boolean;
  // When false (used by the invocation-nonce incremental recovery build while a
  // daemon owns index writes), do not escalate a missing provider version marker
  // into a synchronous provider-wide full replay or write pending markers.
  allowMarkerReplay?: boolean;
  providerRegistry?: ProviderRegistry;
  sessionStorageMode?: SessionStorageMode;
  localMachine?: LocalMachineStamp;
  changedPaths?: string[];
  // 'strict' disables cooperative append: a full-inventory refresh that acts
  // as its caller's reconciliation verifies prefixes instead of trusting
  // append-only growth (RFC #172). Defaults to 'normal'; force builds are
  // readMode-independent because they replay every unit from a null cursor.
  readMode?: 'normal' | 'strict';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isReadOnlyFailure(error: unknown): boolean {
  const source = error instanceof ProviderIndexFailure ? error.sourceError : error;
  const detail = source as { code?: unknown; errcode?: unknown } | null;
  // node:sqlite supplies a numeric (possibly extended) result code; other
  // bindings use SQLITE_READONLY*. Do not classify arbitrary provider text.
  return (typeof detail?.errcode === 'number' && (detail.errcode & 0xff) === 8)
    || (typeof detail?.code === 'string' && /^SQLITE_READONLY(?:_|$)/.test(detail.code));
}

function indexAccessFailure(error: unknown): unknown {
  const source = error instanceof ProviderIndexFailure ? error.sourceError : error;
  const detail = source as { code?: unknown; errcode?: unknown } | null;
  const readOnly = isReadOnlyFailure(error);
  const cantOpen = (typeof detail?.errcode === 'number' && (detail.errcode & 0xff) === 14)
    || (typeof detail?.code === 'string' && /^SQLITE_CANTOPEN(?:_|$)/.test(detail.code));
  const denied = typeof detail?.code === 'string' && ['EACCES', 'EPERM', 'EROFS'].includes(detail.code);
  if (!readOnly && !cantOpen && !denied) return error;
  const failure = Object.assign(new Error(
    `Cannot ${readOnly ? 'refresh' : 'access'} the Obelisk index at ${DB_PATH}: ${errorMessage(source)}. `
    + (readOnly ? 'The index database, its directory and writer-lease file must be writable; ' : '')
    + 'if this command is sandboxed, retry the same command with host-approved permissions.',
    { cause: error },
  ), { code: detail?.code, errcode: detail?.errcode, obelisk: (error as { obelisk?: unknown } | null)?.obelisk });
  if (error instanceof Error) failure.stack += `\nCaused by: ${error.stack}`;
  return failure;
}

function probeIndexWritability(db: NodeSqliteDb): void {
  runRetryableWriteTransaction(nodeSqliteTransactionAdapter(db), () => {
    db.prepare('UPDATE index_state SET mtime=mtime WHERE 0').run();
  }, { label: 'index-writability' });
}

function rethrowIfIndexWriterReadOnly(db: NodeSqliteDb, error: unknown): void {
  if (!isReadOnlyFailure(error)) return;
  // A provider can also open a source SQLite store in read-only mode. A
  // result code alone does not identify the database which failed. After a
  // safe rollback, probe the shared writer before blaming the index. Never
  // start another transaction if rollback left its state uncertain/live.
  if (hasUnusableTransaction(error)) throw error;
  try {
    probeIndexWritability(db);
  } catch (probeError) {
    if (isReadOnlyFailure(probeError)) throw indexAccessFailure(error);
    // A different probe failure leaves attribution unknown; preserve the
    // primary failure and abort rather than masking it or continuing unsafely.
    throw error;
  }
}

// A workflow unit links to its parent Workflow tool call by matching the unique
// run id in the tool_result text — but the run json can reach the index before
// that tool_result lands in the main transcript, leaving parent_tool_use_id
// null with no later re-parse to fix it (the run json's mtime no longer moves).
// Once every unit is persisted the tool_results table holds the result text, so
// the match can be completed in SQL. Runs at every finalize: missed links heal
// on the next refresh instead of waiting for a force rebuild. instr() is exact
// substring matching (no LIKE wildcards); unresolvable rows stay null.
function healWorkflowParentLinks(db: SqliteDb): void {
  db.prepare(`
    UPDATE workflows
    SET parent_tool_use_id = (
      SELECT tr.tool_use_id
      FROM tool_results tr
      JOIN tool_calls tc ON tc.id = tr.tool_use_id AND tc.session_id = tr.session_id
      WHERE tr.session_id = workflows.session_id
        AND tc.name = 'Workflow'
        AND instr(tr.content, workflows.run_id) > 0
      ORDER BY tr.rowid
      LIMIT 1
    )
    WHERE parent_tool_use_id IS NULL
      AND EXISTS (
        SELECT 1
        FROM tool_results tr
        JOIN tool_calls tc ON tc.id = tr.tool_use_id AND tc.session_id = tr.session_id
        WHERE tr.session_id = workflows.session_id
          AND tc.name = 'Workflow'
          AND instr(tr.content, workflows.run_id) > 0
      )
  `).run();
}

const BUILD_DEBOUNCE_MS = 30000;
const APP_HEARTBEAT_FRESH_MS = 60000;

function shouldSkipBuild(db: NodeSqliteDb, { now = Date.now(), ignoreRecentBuild = false, ignoreDaemonOwnership = false }: BuildCheckOptions = {}) {
  if (!ignoreDaemonOwnership) {
    const daemonHeartbeat = db.prepare(
      "SELECT MAX(mtime) AS mtime FROM index_state WHERE jsonl_path IN ('__app_heartbeat__', '__serve_heartbeat__')",
    ).get();
    if (daemonHeartbeat && typeof daemonHeartbeat.mtime === 'number' && now - daemonHeartbeat.mtime < APP_HEARTBEAT_FRESH_MS) {
      return { skip: true, reason: 'daemon_active' };
    }
  }
  if (!ignoreRecentBuild) {
    const last = db.prepare("SELECT mtime FROM index_state WHERE jsonl_path='__last_build__'").get();
    if (last && now - last.mtime < BUILD_DEBOUNCE_MS) {
      return { skip: true, reason: 'recent_build' };
    }
  }
  return { skip: false };
}

function isDesktopAppHeartbeatFresh(dbPath = DB_PATH, now = Date.now()): boolean {
  if (!existsSync(dbPath)) return false;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout=250');
    const row = db
      .prepare("SELECT mtime FROM index_state WHERE jsonl_path='__app_heartbeat__'")
      .get();
    return Boolean(row && typeof row.mtime === 'number' && now - row.mtime < APP_HEARTBEAT_FRESH_MS);
  } catch (error) {
    if (isMissingIndexStateTable(error)) return false;
    return false;
  } finally {
    db?.close();
  }
}

function isMissingIndexStateTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*(?:main\.)?index_state\b/i.test(message);
}

function readBuildOwnership({ force = false, ignoreRecentBuild = false, ignoreDaemonOwnership = false }: { force?: boolean; ignoreRecentBuild?: boolean; ignoreDaemonOwnership?: boolean } = {}) {
  if (!existsSync(DB_PATH)) return { skip: false };
  const db = openReadDb();
  try {
    const ownership = shouldSkipBuild(db, { ignoreRecentBuild: force || ignoreRecentBuild, ignoreDaemonOwnership });
    if (!ownership.skip || ownership.reason === 'daemon_active') return ownership;
    return coreSchemaNeedsMigration(db) || hasPendingCoreSchemaIndexes(db) ? { skip: false } : ownership;
  } catch (error) {
    // A missing table means the write path must initialize a new/legacy index.
    // Any other read failure leaves daemon ownership unknown, so fail closed.
    if (isMissingIndexStateTable(error)) return { skip: false };
    throw error;
  } finally {
    db.close();
  }
}

function inspectBuildOwnership(options: Parameters<typeof readBuildOwnership>[0]) {
  try {
    return readBuildOwnership(options);
  } catch (error) {
    throw indexAccessFailure(error);
  }
}

function ensureReadableSchema(): { ready: boolean; reason?: string } {
  const inspect = () => {
    if (!existsSync(DB_PATH)) return { ready: false };
    const db = openReadDb();
    try {
      if (!coreSchemaNeedsMigration(db)) return { ready: true };
      try {
        if (shouldSkipBuild(db, { ignoreRecentBuild: true }).reason === 'daemon_active') {
          return { ready: false, reason: 'daemon_active' };
        }
      } catch (error) {
        if (!isMissingIndexStateTable(error)) throw error;
      }
      return { ready: false };
    } finally {
      db.close();
    }
  };

  let state = inspect();
  if (state.ready || state.reason) return state;
  const lease = acquireWriterLease({
    lockPath: writerLockPathFor(DB_PATH),
    openDb: openWriterLeaseDb,
    waitMs: 1000,
  });
  if (!lease) return { ready: false, reason: 'writer_busy' };
  try {
    state = inspect();
    if (state.ready || state.reason) return state;
    const db = openDb();
    try {
      runRetryableWriteTransaction(
        nodeSqliteTransactionAdapter(db),
        () => ensureToolErrorsFtsReady(db),
        { label: 'schema-upgrade-tool-errors-fts' },
      );
    } catch (error) {
      if (isBeginBusyFailure(error)) return { ready: false, reason: 'database_busy' };
      throw error;
    } finally {
      db.close();
    }
    return { ready: true };
  } finally {
    lease.release();
  }
}

function buildIndex({ force = false, ignoreRecentBuild = false, ignoreDaemonOwnership = false, allowMarkerReplay = true, providerRegistry, sessionStorageMode, localMachine, changedPaths, readMode = 'normal' }: BuildIndexOptions = {}) {
  const ownership = inspectBuildOwnership({ force, ignoreRecentBuild, ignoreDaemonOwnership });
  if (ownership.skip) return ownership;
  let lease;
  try {
    lease = acquireWriterLease({
      lockPath: writerLockPathFor(DB_PATH),
      openDb: openWriterLeaseDb,
    });
  } catch (error) {
    throw indexAccessFailure(error);
  }
  if (!lease) return { skip: true, reason: 'writer_busy' };
  try {
    // Ownership may change between the first read and lease acquisition.
    const ownershipAfterLease = inspectBuildOwnership({ force, ignoreRecentBuild, ignoreDaemonOwnership });
    if (ownershipAfterLease.skip) return ownershipAfterLease;
    let registry = providerRegistry;
    let effectiveStorageMode: SessionStorageMode = sessionStorageMode ?? 'external';
    if (registry === undefined || sessionStorageMode === undefined) {
      const settings = readPersistedProviderSettings();
      if (!settings.ok) {
        return { skip: true, reason: 'settings_unavailable', error: settings.error };
      }
      if (sessionStorageMode === undefined) {
        effectiveStorageMode = resolveSessionStorageMode(settings.settings);
      }
      if (registry === undefined) {
        registry = createConfiguredBuiltinProviderRuntime(settings.settings, {
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        }).registry;
      }
    }
    if (registry === undefined) {
      return { skip: true, reason: 'settings_unavailable' };
    }

    let db;
    try {
      db = openDb({ skipSchemaInstall: ignoreDaemonOwnership && existsSync(DB_PATH) });
      if (ignoreDaemonOwnership && coreSchemaNeedsMigration(db)) {
        try {
          if (shouldSkipBuild(db, { ignoreRecentBuild: true }).reason === 'daemon_active') {
            db.close();
            return { skip: true, reason: 'daemon_active' };
          }
        } catch (err) {
          if (!isMissingIndexStateTable(err)) {
            db.close();
            throw err;
          }
        }
        installSchema(db);
      }
    } catch (error) {
      throw indexAccessFailure(error);
    }
    const txDb = nodeSqliteTransactionAdapter(db);
    const skippedFiles: SkippedFile[] = [];
    try {
      try {
        // A read/write open can succeed on a read-only SQLite file. Test an
        // executable write before discovering/parsing the source inventory.
        // This changes no row or progress marker and stays inside the lease.
        probeIndexWritability(db);
      } catch (error) {
        if (isBeginBusyFailure(error)) return { skip: true, reason: 'database_busy' };
        throw indexAccessFailure(error);
      }
      const claudeProvider = registry.get('claude');
      const shouldReconcileClaude = allowMarkerReplay
        && !claudeProvider?.retired
        && claudeProvider?.indexVersionMarker === CLAUDE_CANONICAL_TRANSCRIPT_MARKER
        && !db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(CLAUDE_CANONICAL_TRANSCRIPT_MARKER);
      const claudeMigration = shouldReconcileClaude
        ? planLegacyClaudeRootIdentityMigration(db, claudeProvider.descriptor.defaultRoot,
          claudeProvider.watchTargets(claudeProvider.descriptor.defaultRoot)
          .filter((target) => target.kind === 'tree' && basename(target.path) === 'projects')
          .map((target) => dirname(target.path)))
        : [];
      if (!force && claudeMigration.length > 0) {
        try {
          runRetryableWriteTransaction(
            txDb,
            () => reconcileLegacyClaudeRootIdentities(db, claudeMigration),
            { label: 'claude-identity-migration' },
          );
        } catch (error) {
          if (isBeginBusyFailure(error)) {
            return {
              skip: true,
              complete: false,
              reason: 'database_busy',
              incompleteProviders: [],
              inventoryIssues: [],
              skipped: 0,
              skippedFiles: [],
            };
          }
          throw indexAccessFailure(error);
        }
      }
      const effectiveLocalMachine = localMachine ?? readExistingMachineStamp(dirname(DB_PATH));
      const providerPlan = createProviderIndexPlan(db, registry, {
        force,
        allowMarkerReplay,
        ...(changedPaths ? { changedPaths } : {}),
        readMode,
        sessionStorageMode: effectiveStorageMode,
        ...(effectiveLocalMachine ? { localMachine: effectiveLocalMachine } : {}),
      });
      const incompleteProviders = [...providerPlan.incompleteProviders].sort();
      const inventoryIssues = [...providerPlan.inventoryIssues];
      // Known-but-unprojectable artifacts are skips, not inventory gaps: they are
      // surfaced like any other skipped file and must not withhold the snapshot.
      for (const artifact of providerPlan.skippedArtifacts) {
        skippedFiles.push({
          provider: artifact.provider,
          path: artifact.path,
          error: artifact.error,
        });
      }
      if (force && incompleteProviders.length > 0) {
        return {
          skip: false,
          complete: false,
          reason: 'incomplete_snapshot',
          incompleteProviders,
          inventoryIssues,
          skipped: skippedFiles.length,
          skippedFiles,
        };
      }

      if (force) {
        try {
          const snapshot = prepareRetainedSnapshot(db, providerPlan.retainedSessions);
          let keptArtifacts: typeof providerPlan.skippedArtifacts = [];
          runRetryableWriteTransaction(txDb, () => {
            // The forced FTS rebuild below replaces per-row trigger work.
            dropMessageFtsTriggers(db);
            dropToolErrorsFtsTriggers(db);
            snapshot.reset();
            reconcileLegacyClaudeRootIdentities(db, claudeMigration);
            const providerResult = indexProviderPlanStrict({
              db,
              plan: providerPlan,
            });
            keptArtifacts = providerResult.skippedArtifacts;
            refreshSessionProjectPaths(db, null);
            backfillUnresolvedSessionProjectPathsOnce(db);
            repairOrphanedSessionMetadata(db, providerPlan.items.filter(({ unit }) => unit.preserveSessionHistory).map(({ unit }) => unit.sessionId));
            backfillSessionTitles(db);
            healWorkflowParentLinks(db);
            installSchema(db);
            ensureFtsReady(db, { force: true });
            db.prepare("INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__last_build__', ?, 0)").run(Date.now());
            writeProviderIndexMarkers(db, providerPlan, providerResult);
          }, { label: 'force-rebuild' });
          skippedFiles.push(...keptArtifacts);
          // On failure the outer finally closes this connection and its temp
          // tables. A failed staging cleanup must not replace the primary
          // publication/rollback error before it can be attributed below.
          snapshot.close();
          if (!ignoreDaemonOwnership) {
            migrateCoreSchemaIndexes(db);
            refreshAllPlannerStats(db);
          }
        } catch (error) {
          if (error instanceof ProviderIndexFailure) {
            rethrowIfIndexWriterReadOnly(db, error);
          } else if (isReadOnlyFailure(error)) {
            throw indexAccessFailure(error);
          }
          if (isBeginBusyFailure(error)) {
            return {
              skip: true,
              complete: false,
              reason: 'database_busy',
              incompleteProviders,
              inventoryIssues,
              skipped: skippedFiles.length,
              skippedFiles,
            };
          }
          if (error instanceof ProviderIndexFailure) {
            if (error.sourceError instanceof RetryableSourceReadError) {
              inventoryIssues.push({ provider: error.item.provider.name, path: error.sourceError.sourcePath, error: error.sourceError.message });
            }
            const skippedFile = {
              provider: error.item.provider.name,
              path: error.item.unit.key,
              error: errorMessage(error.sourceError),
              diagnostics: (error as { obelisk?: unknown }).obelisk,
            };
            skippedFiles.push(skippedFile);
            process.stderr.write(
              `Warning: failed to index ${error.item.provider.name} unit ${skippedFile.path}: ${skippedFile.error}\n`,
            );
            return {
              skip: false,
              complete: false,
              reason: 'provider_failure',
              incompleteProviders,
              inventoryIssues,
              skipped: skippedFiles.length,
              skippedFiles,
            };
          }
          throw indexAccessFailure(error);
        }
        return {
          skip: false,
          complete: true,
          incompleteProviders,
          inventoryIssues,
          skipped: skippedFiles.length,
          skippedFiles,
          watchHints: readRecentTranscriptHints(db, undefined, registry),
        };
      }

      const providerResult = indexProviderPlan({
        db,
        plan: providerPlan,
        runTransaction: (label, work) => runRetryableWriteTransaction(txDb, work, { label }),
        onPersisted: ({ unit }) => {
          refreshSessionProjectPaths(db, new Set([
            unit.sessionId,
            ...(unit.retractSessionIds ?? []),
          ]));
        },
        onError: (error, { provider, unit }) => {
          // Confirm whether the shared writer failed or just this source.
          // A permission change after the initial probe must abort the batch.
          rethrowIfIndexWriterReadOnly(db, error);
          if (isBeginBusyFailure(error)) return 'stop';
          if (hasUnusableTransaction(error)) throw error;
          if (error instanceof RetryableSourceReadError) {
            inventoryIssues.push({ provider: provider.name, path: error.sourcePath, error: error.message });
          }
          const detail = error as { message?: unknown; obelisk?: unknown } | null;
          const message = errorMessage(error);
          skippedFiles.push({
            provider: provider.name,
            path: unit.key,
            error: message,
            diagnostics: detail?.obelisk,
          });
          process.stderr.write(`Warning: failed to index ${provider.name} unit ${unit.key}: ${message}\n`);
          return 'skip';
        },
      });
      skippedFiles.push(...providerResult.skippedArtifacts);
      if (providerResult.stopped) {
        return {
          skip: true,
          complete: false,
          reason: 'database_busy',
          incompleteProviders,
          inventoryIssues,
          skipped: skippedFiles.length,
          skippedFiles,
        };
      }
      // Finalize is one transaction and is NOT swallowed: a finalize failure fails
      // the build (a half-finalized index would be inconsistent).
      try {
        runRetryableWriteTransaction(txDb, () => {
          // Per-unit paths commit atomically with their provider cursors above;
          // legacy unresolved rows use one explicit, convergent backfill.
          backfillUnresolvedSessionProjectPathsOnce(db);
          repairOrphanedSessionMetadata(db, providerPlan.items.filter(({ unit }) => unit.preserveSessionHistory).map(({ unit }) => unit.sessionId));
          backfillSessionTitles(db);
          healWorkflowParentLinks(db);
          ensureFtsReady(db);
          db.prepare("INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__last_build__', ?, 0)").run(Date.now());
          writeProviderIndexMarkers(db, providerPlan, providerResult);
        }, { label: 'finalize' });
      } catch (error) {
        if (isBeginBusyFailure(error)) {
          return {
            skip: true,
            complete: false,
            reason: 'database_busy',
            incompleteProviders,
            inventoryIssues,
            skipped: skippedFiles.length,
            skippedFiles,
          };
        }
        throw indexAccessFailure(error);
      }
      if (!ignoreDaemonOwnership) {
        try {
          migrateCoreSchemaIndexes(db, { budgetMs: 3_000 });
          if (!hasPendingCoreSchemaIndexes(db)) {
            runIdleMaintenanceSlice(db);
          }
        } catch (error) {
          if (!isBeginBusyFailure(error)) throw indexAccessFailure(error);
        }
      }
      return {
        skip: false,
        complete: providerResult.complete,
        incompleteProviders,
        inventoryIssues,
        skipped: skippedFiles.length,
        skippedFiles,
        watchHints: readRecentTranscriptHints(db, undefined, registry),
      };
    } finally {
      db.close();
    }
  } finally {
    lease.release();
  }
}

export { buildIndex, ensureReadableSchema, healWorkflowParentLinks, inferProjectPath, isDesktopAppHeartbeatFresh, refreshSessionProjectPaths, shouldSkipBuild };
