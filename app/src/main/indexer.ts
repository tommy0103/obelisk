// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { RetryableSourceReadError } from '../../../packages/core/src/providers/source-read-error.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { prepareRetainedSnapshot } from '../../../packages/core/src/snapshot.ts';
import { createBuiltinProviderRegistry } from '../../../packages/core/src/providers/builtins.ts';
import { CLAUDE_CANONICAL_TRANSCRIPT_MARKER } from '../../../packages/core/src/providers/claude.ts';
import { planLegacyClaudeRootIdentityMigration, reconcileLegacyClaudeRootIdentities } from '../../../packages/core/src/providers/claude-migration.ts';
import {
  backfillSessionTitles,
  backfillUnresolvedSessionProjectPathsOnce,
  dropMessageFtsTriggers,
  ensureFtsReady,
  refreshSessionProjectPaths,
  repairOrphanedSessionMetadata,
} from '../../../packages/core/src/index-finalize.ts';
import { healWorkflowParentLinks } from '../../../packages/core/src/indexer.ts';
import type { ProviderRegistry } from '../../../packages/core/src/providers/registry.ts';
import type { Cursor } from '../../../packages/core/src/providers/types.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  hasExplicitProviderRoot,
  resolveSessionStorageMode,
  type PersistedProviderSettings,
} from '../../../packages/core/src/provider-settings.ts';
import type { SessionStorageMode } from '../../../packages/core/src/persist-usf.ts';
import {
  readExistingMachineStamp,
  type LocalMachineStamp,
} from '../../../packages/core/src/machine-identity.ts';
import {
  classifyUsfSessions,
  createProviderIndexPlan,
  indexProviderPlan,
  indexProviderPlanStrict,
  ProviderIndexFailure,
  readRecentTranscriptHints,
  readProviderIndexState,
  readProviderSessionProvenance,
  writeProviderIndexMarkers,
  type ProviderIndexItem,
  type ProviderIndexResult,
  type ProviderInventoryIssue,
  type ProviderSessionProvenance,
  type RetainedSession,
  type StoredProviderState,
} from '../../../packages/core/src/provider-indexing.ts';
import { runWriteTransaction, configureConnection, betterSqliteTransactionAdapter } from '../../../packages/core/src/tx.ts';
import { runIdleMaintenanceSlice, refreshAllPlannerStats } from '../../../packages/core/src/index-maintenance.ts';
import {
  hasPendingCoreSchemaIndexes,
  hasPopulatedCoreTables,
  migrateCoreSchemaColumns,
  migrateCoreSchemaIndexes,
  stripDeferredPopulatedIndexes,
} from '../../../packages/core/src/schema-migrations.ts';
import { acquireWriterLease, writerLockPathFor } from '../../../packages/core/src/writer-lease.ts';
import { runRetryableWriteTransaction, isBeginBusyFailure, hasUnusableTransaction } from '../../../packages/core/src/write-coordinator.ts';
import { resolveObeliskPaths } from '../../../packages/core/src/paths.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Injectable for tests; production passes better-sqlite3.
type DatabaseConstructor = new (dbPath: string, options?: Database.Options) => Database.Database;

const DEFAULT_CLAUDE_DIR = path.join(os.homedir(), '.claude');
const DEFAULT_DB_PATH = resolveObeliskPaths().dbPath;

function resolveSchemaPath() {
  const candidates = [
    path.join(__dirname, 'schema.sql'),
    path.join(__dirname, '..', '..', '..', 'packages', 'core', 'src', 'schema.sql'),
    process.resourcesPath ? path.join(process.resourcesPath, 'scripts', 'schema.sql') : null,
  ].filter((c): c is string => Boolean(c));
  const found = candidates.find(p => fs.existsSync(p));
  if (!found) throw new Error('Obelisk schema.sql not found');
  return found;
}

function installSchema(db: Database.Database, schemaPath = resolveSchemaPath()) {
  migrateCoreSchemaColumns(db);
  const rawSchema = fs.readFileSync(schemaPath, 'utf8');
  db.exec(hasPopulatedCoreTables(db) ? stripDeferredPopulatedIndexes(rawSchema) : rawSchema);
  migrateCoreSchemaColumns(db);
}

function openIndexDb({ dbPath = DEFAULT_DB_PATH, schemaPath = resolveSchemaPath(), DatabaseImpl = Database }: { dbPath?: string; schemaPath?: string; DatabaseImpl?: DatabaseConstructor } = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseImpl(dbPath);
  configureConnection(db, { busyTimeoutMs: 250 });
  installSchema(db, schemaPath);
  return db;
}

function copyPreservedDataFromDb(
  db: Database.Database,
  sourceDbPath: string,
  localMachineId?: string | null,
): {
  sessions: ProviderSessionProvenance[];
  usfSessions: RetainedSession[];
  liveLocalSelfContained: RetainedSession[];
  indexState: ReadonlyMap<string, StoredProviderState>;
} {
  if (!sourceDbPath || !fs.existsSync(sourceDbPath)) {
    throw new Error(`Preserved Obelisk database is unavailable: ${sourceDbPath}`);
  }
  db.prepare('ATTACH DATABASE ? AS previous_obelisk').run(sourceDbPath);
  try {
    const hasMemories = db.prepare(`
      SELECT name FROM previous_obelisk.sqlite_master
      WHERE type='table' AND name='memories'
    `).get();
    if (hasMemories) {
      const sourceColumns = new Set(
        db.prepare<[], { name: string }>('PRAGMA previous_obelisk.table_info(memories)').all().map(column => column.name),
      );
      const targetColumns = [
        'id',
        'session_id',
        'project',
        'message_start',
        'message_end',
        'path',
        'anchors',
        'summary',
        'created_at',
        'deleted_at',
        'deleted_reason',
      ];
      const selectList = targetColumns
        .map(column => sourceColumns.has(column) ? column : `NULL AS ${column}`)
        .join(',');
      db.exec(`
        INSERT OR REPLACE INTO memories (${targetColumns.join(',')})
        SELECT ${selectList} FROM previous_obelisk.memories
      `);
    }

    const hasSessions = db.prepare(`
      SELECT name FROM previous_obelisk.sqlite_master
      WHERE type='table' AND name='sessions'
    `).get();
    if (!hasSessions) {
      throw new Error(`Preserved Obelisk database has no sessions table: ${sourceDbPath}`);
    }
    const sessionColumns = new Set(
      db.prepare<[], { name: string }>('PRAGMA previous_obelisk.table_info(sessions)').all().map(column => column.name),
    );
    if (!sessionColumns.has('id') || !sessionColumns.has('jsonl_path')) {
      throw new Error(`Preserved Obelisk sessions schema is incomplete: ${sourceDbPath}`);
    }
    const sessions = readProviderSessionProvenance(db, 'previous_obelisk', { localMachineId });
    const classifiedUsf = classifyUsfSessions(db, 'previous_obelisk', { localMachineId });
    return {
      sessions,
      usfSessions: classifiedUsf.fencedRetained,
      liveLocalSelfContained: classifiedUsf.liveLocalSelfContained,
      indexState: readProviderIndexState(db, 'previous_obelisk'),
    };
  } finally {
    db.exec('DETACH DATABASE previous_obelisk');
  }
}

function normalizeChangedPath(projectsDir: string, changedPath: string) {
  if (!changedPath) return null;
  const raw = String(changedPath);
  return path.isAbsolute(raw) ? path.normalize(raw) : path.normalize(path.join(projectsDir, raw));
}

function sessionIdFromChangedPath(projectsDir: string, changedPath: string) {
  const fp = normalizeChangedPath(projectsDir, changedPath);
  if (!fp) return null;
  const rel = path.relative(projectsDir, fp);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const parts = rel.split(path.sep);
  if (parts.length === 2 && parts[1].endsWith('.jsonl')) {
    return fs.existsSync(fp) ? parts[1].slice(0, -6) : null;
  }
  if (parts.length >= 3) return fs.existsSync(fp) ? parts[1] || null : null;
  return null;
}

// PASSIVE by default: it checkpoints what it can without blocking concurrent
// readers/writers, so it is safe to run after every build. A blocking TRUNCATE
// (which reclaims the -wal file but needs exclusive access and can contend with
// the daemon + queries) is reserved for maintenance/exit — pass mode explicitly.
function checkpointDb(db: Database.Database, mode = 'PASSIVE') {
  try {
    db.pragma(`wal_checkpoint(${mode})`);
  } catch {
    // The build already committed; a failed checkpoint only leaves the WAL larger.
  }
}

function writeIndexMarker(db: Database.Database, key: string, value = Date.now()) {
  db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)').run(key, value);
}

function writeHeartbeat({
  dbPath = DEFAULT_DB_PATH,
  writerLeasePath = writerLockPathFor(dbPath),
  DatabaseImpl = Database,
  LockDatabaseImpl = DatabaseImpl,
}: {
  dbPath?: string;
  writerLeasePath?: string;
  DatabaseImpl?: DatabaseConstructor;
  LockDatabaseImpl?: DatabaseConstructor;
} = {}) {
  if (!fs.existsSync(dbPath)) return;
  const lease = acquireWriterLease({
    lockPath: writerLeasePath,
    openDb: lockPath => new LockDatabaseImpl(lockPath),
  });
  if (!lease) return false;
  try {
    const db = new DatabaseImpl(dbPath);
    configureConnection(db, { busyTimeoutMs: 0 });
    const txDb = betterSqliteTransactionAdapter(db);
    try {
      runWriteTransaction(txDb, () => writeIndexMarker(db, '__app_heartbeat__'), { label: 'heartbeat' });
      return true;
    } finally {
      db.close();
    }
  } finally {
    lease.release();
  }
}

interface BuildIndexOptions {
  providerRoots?: Record<string, string>;
  providerSettings?: PersistedProviderSettings;
  providerRegistry?: ProviderRegistry;
  sessionStorageMode?: SessionStorageMode;
  localMachine?: LocalMachineStamp;
  claudeDir?: string;
  defaultClaudeDir?: string;
  codexDir?: string;
  projectsDir?: string;
  dbPath?: string;
  settingsPath?: string;
  schemaPath?: string;
  DatabaseImpl?: DatabaseConstructor;
  LockDatabaseImpl?: DatabaseConstructor;
  force?: boolean;
  reason?: string;
  readMode?: 'normal' | 'strict';
  changedPaths?: string[];
  retrySessionIds?: string[];
  preserveDbPath?: string | null;
  writerLeasePath?: string;
  writerLeaseWaitMs?: number;
  writerLeaseMode?: 'acquire' | 'caller-held';
}

interface SkippedFile {
  provider: string;
  path: string;
  error: string;
  diagnostics?: unknown;
}

interface BuildIndexResult {
  files: number;
  latestSourceMtime: number;
  affectedSessionIds: string[];
  ftsRebuilt: boolean;
  skipped: number;
  skippedFiles: SkippedFile[];
  deferred: boolean;
  complete: boolean;
  incompleteProviders: string[];
  inventoryIssues: ProviderInventoryIssue[];
  /** Most recently written transcripts (ADR-0009 hot-set seeding). */
  watchHints?: string[];
  hasMoreMaintenance?: boolean;
  reason?: string;
}

function deferredBuildResult(
  reason: string,
  overrides: Partial<Omit<BuildIndexResult, 'deferred' | 'reason'>> = {},
): BuildIndexResult {
  return {
    files: 0,
    latestSourceMtime: 0,
    affectedSessionIds: [],
    ftsRebuilt: false,
    skipped: 0,
    skippedFiles: [],
    complete: false,
    incompleteProviders: [],
    inventoryIssues: [],
    ...overrides,
    deferred: true,
    reason,
  };
}

function buildIndex({
  providerRoots = {},
  providerSettings,
  providerRegistry,
  sessionStorageMode = undefined,
  localMachine = undefined,
  claudeDir = DEFAULT_CLAUDE_DIR,
  defaultClaudeDir = undefined,
  codexDir = undefined,
  projectsDir = path.join(claudeDir, 'projects'),
  dbPath = DEFAULT_DB_PATH,
  schemaPath = resolveSchemaPath(),
  DatabaseImpl = Database,
  LockDatabaseImpl = DatabaseImpl,
  force = false,
  reason = undefined,
  readMode = reason === 'reconcile' || reason === 'repair' ? 'strict' : 'normal',
  changedPaths = undefined,
  retrySessionIds = [],
  preserveDbPath = null,
  writerLeasePath = writerLockPathFor(dbPath),
  writerLeaseWaitMs = 2000,
  writerLeaseMode = 'acquire',
}: BuildIndexOptions = {}): BuildIndexResult {
  if (writerLeaseMode !== 'acquire' && writerLeaseMode !== 'caller-held') {
    throw new Error(`Unknown writer lease mode: ${writerLeaseMode}`);
  }
  let lease: ReturnType<typeof acquireWriterLease> = null;
  if (writerLeaseMode === 'acquire') {
    lease = acquireWriterLease({
      lockPath: writerLeasePath,
      openDb: lockPath => new LockDatabaseImpl(lockPath),
      waitMs: writerLeaseWaitMs,
    });
    if (!lease) {
      return deferredBuildResult('writer_busy');
    }
  }
  try {
    const db = openIndexDb({ dbPath, schemaPath, DatabaseImpl });
    const txDb = betterSqliteTransactionAdapter(db);
    let messageFtsTriggersDropped = false;
    try {
      const effectiveLocalMachine =
        localMachine ?? readExistingMachineStamp(path.dirname(preserveDbPath ?? dbPath));
      let priorSessions: ProviderSessionProvenance[] | undefined;
      let priorUsfSessions: RetainedSession[] | undefined;
      let priorLiveLocalSelfContained: RetainedSession[] | undefined;
      let priorIndexState: ReadonlyMap<string, StoredProviderState> | undefined;
      if (preserveDbPath && path.resolve(preserveDbPath) !== path.resolve(dbPath)) {
        const previous = copyPreservedDataFromDb(db, preserveDbPath, effectiveLocalMachine?.machineId);
        priorSessions = previous.sessions;
        priorUsfSessions = previous.usfSessions;
        priorLiveLocalSelfContained = previous.liveLocalSelfContained;
        priorIndexState = previous.indexState;
      }
      const defaultHome = os.homedir();
      const effectiveDefaultClaudeDir = defaultClaudeDir ?? claudeDir;
      const compatibilityHome = path.dirname(effectiveDefaultClaudeDir);
      // Match main-process home resolution when settings are explicit (e.g.
      // providerRoots.claude or providerRoots.codex) so Codex root scoping
      // agrees across main, worker, and CLI. Keep compatibilityHome for
      // non-Codex providers in test/relocated-home setups.
      const hasExplicitSettingsRoots = providerSettings !== undefined
        && (
          hasExplicitProviderRoot(providerSettings, 'claude')
          || hasExplicitProviderRoot(providerSettings, 'codex')
        );
      const settingsHomeDir = hasExplicitSettingsRoots
        ? defaultHome
        : compatibilityHome;
      const relocatedDefaults = Object.fromEntries(
        createBuiltinProviderRegistry().catalog().flatMap((descriptor) => {
          if (descriptor.requiresExplicitRoot) return [];
          const hasCodexEnv = descriptor.id === 'codex'
            && typeof process.env.CODEX_HOME === 'string'
            && process.env.CODEX_HOME.trim().length > 0;
          const hasMinimaxEnv = descriptor.id === 'minimax'
            && (
              (typeof process.env.MINIMAX_DATA_DIR === 'string' && process.env.MINIMAX_DATA_DIR.trim().length > 0)
              || (typeof process.env.MAVIS_DATA_DIR === 'string' && process.env.MAVIS_DATA_DIR.trim().length > 0)
            );
          const relativeDefault = path.relative(defaultHome, descriptor.defaultRoot);
          const root = !hasCodexEnv
            && !hasMinimaxEnv
            && compatibilityHome !== defaultHome
            && relativeDefault
            && !relativeDefault.startsWith('..')
            && !path.isAbsolute(relativeDefault)
            ? path.join(compatibilityHome, relativeDefault)
            : descriptor.defaultRoot;
          return [[descriptor.id, root]];
        }),
      );
      const roots = {
        ...relocatedDefaults,
        claude: claudeDir,
        ...(codexDir !== undefined ? { codex: codexDir } : {}),
        ...providerRoots,
      };
      const openAlmaDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openCopilotChronicle = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true });
      const openHermesStore = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true });
      const openZcodeDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openKiroDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openMinimaxDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openOpencodeDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openDevinDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const openAntigravityDatabase = (sourcePath: string) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 });
      const registry = providerRegistry
        ?? (providerSettings === undefined
          ? createBuiltinProviderRegistry(roots, {
            homeDir: compatibilityHome,
            claudeDefaultRoot: effectiveDefaultClaudeDir,
            openAlmaDatabase, openCopilotChronicle, openHermesStore, openZcodeDatabase, openKiroDatabase, openMinimaxDatabase, openOpencodeDatabase,
            openDevinDatabase, openAntigravityDatabase,
          })
          : createConfiguredBuiltinProviderRuntime(providerSettings, {
            homeDir: compatibilityHome,
            codexHomeDir: settingsHomeDir,
            baseRoots: {
              ...roots,
              claude: effectiveDefaultClaudeDir,
              ...(!hasExplicitProviderRoot(providerSettings, 'copilot') ? { copilot: undefined } : {}),
              ...(!hasExplicitProviderRoot(providerSettings, 'opencode') ? { opencode: undefined } : {}),
              ...(!hasExplicitProviderRoot(providerSettings, 'codex') && codexDir === undefined && !Object.prototype.hasOwnProperty.call(providerRoots, 'codex') ? { codex: undefined } : {}),
            },
            openAlmaDatabase,
            openCopilotChronicle,
            openHermesStore,
            openZcodeDatabase,
            openKiroDatabase,
            openMinimaxDatabase,
            openOpencodeDatabase,
            openDevinDatabase,
            openAntigravityDatabase,
          }).registry);
      const claudeProvider = registry.get('claude');
      const shouldReconcileClaude = !claudeProvider?.retired
        && claudeProvider?.indexVersionMarker === CLAUDE_CANONICAL_TRANSCRIPT_MARKER
        && !priorIndexState?.has(CLAUDE_CANONICAL_TRANSCRIPT_MARKER)
        && !db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get(CLAUDE_CANONICAL_TRANSCRIPT_MARKER);
      const claudeMigration = shouldReconcileClaude
        ? planLegacyClaudeRootIdentityMigration(db, claudeProvider.descriptor.defaultRoot,
          claudeProvider.watchTargets(claudeProvider.descriptor.defaultRoot)
            .filter((target) => target.kind === 'tree' && path.basename(target.path) === 'projects')
            .map((target) => path.dirname(target.path)),
          priorSessions,
          priorIndexState)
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
            return deferredBuildResult('database_busy');
          }
          throw error;
        }
      }
      const providerPlan = createProviderIndexPlan(db, registry, {
        force,
        changedPaths,
        priorSessions,
        priorUsfSessions,
        priorLiveLocalSelfContained,
        priorIndexState,
        readMode,
        sessionStorageMode: sessionStorageMode ?? resolveSessionStorageMode(providerSettings),
        ...(effectiveLocalMachine ? { localMachine: effectiveLocalMachine } : {}),
      });
      let latestSourceMtime = providerPlan.items.reduce((latest, { unit }) => {
        const providerCursor = (unit.meta as { currentCursor?: unknown } | undefined)?.currentCursor;
        if (typeof providerCursor === 'string') {
          return Math.max(latest, Number(providerCursor.split(':')[0]) || 0);
        }
        try {
          return Math.max(latest, fs.statSync(unit.key).mtimeMs);
        } catch {
          return latest;
        }
      }, 0);
      const discoveredSourceMtime = latestSourceMtime;
      const files = providerPlan.items.filter(({ unit }) => unit.sessionId !== '').length;
      const incompleteProviders = [...providerPlan.incompleteProviders].sort();
      const inventoryIssues = [...providerPlan.inventoryIssues];
      const skipped: SkippedFile[] = [...providerPlan.skippedArtifacts];
      if (force && incompleteProviders.length > 0) {
        return {
          files,
          latestSourceMtime,
          affectedSessionIds: [],
          ftsRebuilt: false,
          skipped: skipped.length,
          skippedFiles: skipped,
          deferred: false,
          complete: false,
          incompleteProviders,
          inventoryIssues,
          reason: 'incomplete_snapshot',
        };
      }

      const affectedSessionIds = new Set<string>();
      const finalizeAffectedSessionIds = new Set<string>();
      if (Array.isArray(changedPaths)) {
        for (const changedPath of changedPaths) {
          const sessionId = sessionIdFromChangedPath(projectsDir, changedPath);
          const normalizedChangedPath = normalizeChangedPath(projectsDir, changedPath);
          const isMetaChange = normalizedChangedPath?.toLowerCase().endsWith('.meta.json');
          // Transcript files report their session only after their own transaction
          // commits. Workflow changes are applied during finalize, so stage those
          // IDs until the finalize transaction commits. Meta files map back to their
          // transcript transaction and are reported only after that commit.
          if (sessionId && !changedPath.toLowerCase().endsWith('.jsonl') && !isMetaChange) {
            finalizeAffectedSessionIds.add(sessionId);
          }
        }
      }
      let ftsRebuilt = false;
      const noteCommitted = ({ unit }: ProviderIndexItem, nextCursor: Cursor) => {
        if (nextCursor) {
          latestSourceMtime = Math.max(
            latestSourceMtime,
            Number(nextCursor.split(':')[0]) || 0,
          );
        }
        if (unit.sessionId) affectedSessionIds.add(unit.sessionId);
        for (const sessionId of unit.retractSessionIds ?? []) affectedSessionIds.add(sessionId);
      };
      const finalize = (providerResult: ProviderIndexResult) => {
        if (force) {
          refreshSessionProjectPaths(db, null);
        } else {
          refreshSessionProjectPaths(
            db,
            new Set([...retrySessionIds, ...affectedSessionIds, ...finalizeAffectedSessionIds]),
          );
          backfillUnresolvedSessionProjectPathsOnce(db);
        }
        healWorkflowParentLinks(db);
        repairOrphanedSessionMetadata(db, providerPlan.items.filter(({ unit }) => unit.preserveSessionHistory).map(({ unit }) => unit.sessionId));
        backfillSessionTitles(db);
        if (messageFtsTriggersDropped) installSchema(db, schemaPath);
        ftsRebuilt = ensureFtsReady(db, { force });
        writeIndexMarker(db, '__last_build__');
        if (providerResult.complete) writeIndexMarker(db, '__app_last_successful_build__');
        writeIndexMarker(db, '__indexer_owner_app__');
        writeProviderIndexMarkers(db, providerPlan, providerResult);
        if (latestSourceMtime) writeIndexMarker(db, '__last_source_mtime__', latestSourceMtime);
      };

      if (force) {
        const hasPriorSelfContained = (providerPlan.preExistingSelfContainedIds?.size ?? 0) > 0;
        const previousDb = (providerPlan.retainedSessions.length > 0 || hasPriorSelfContained) && preserveDbPath && path.resolve(preserveDbPath) !== path.resolve(dbPath)
          ? new DatabaseImpl(preserveDbPath, { readonly: true, fileMustExist: true })
          : undefined;
        let snapshot: ReturnType<typeof prepareRetainedSnapshot> | undefined;
        try {
          snapshot = prepareRetainedSnapshot(db, providerPlan.retainedSessions, previousDb);
          const retainedSnapshot = snapshot;
          runRetryableWriteTransaction(txDb, () => {
            latestSourceMtime = discoveredSourceMtime;
            affectedSessionIds.clear();
            skipped.splice(0, skipped.length, ...providerPlan.skippedArtifacts);
            ftsRebuilt = false;
            dropMessageFtsTriggers(db);
            messageFtsTriggersDropped = true;
            retainedSnapshot.reset();
            reconcileLegacyClaudeRootIdentities(db, claudeMigration);
            const providerResult = indexProviderPlanStrict({
              db,
              plan: providerPlan,
              onCommitted: noteCommitted,
            });
            finalize(providerResult);
          }, { label: 'force-rebuild' });
        } catch (error) {
          if (isBeginBusyFailure(error)) {
            return deferredBuildResult('database_busy', {
              files,
              latestSourceMtime: discoveredSourceMtime,
              incompleteProviders,
              inventoryIssues,
              skipped: skipped.length,
              skippedFiles: skipped,
            });
          }
          if (error instanceof ProviderIndexFailure) {
            if (error.sourceError instanceof RetryableSourceReadError) {
              inventoryIssues.push({ provider: error.item.provider.name, path: error.sourceError.sourcePath, error: error.sourceError.message });
            }
            skipped.push({
              provider: error.item.provider.name,
              path: error.item.unit.key,
              error: error.sourceError instanceof Error
                ? error.sourceError.message
                : String(error.sourceError),
              diagnostics: (error as { obelisk?: unknown }).obelisk,
            });
            console.warn(
              `Warning: failed to index ${error.item.provider.name} unit ${error.item.unit.key}: ${error.message}`,
            );
            return {
              files,
              latestSourceMtime: discoveredSourceMtime,
              affectedSessionIds: [],
              ftsRebuilt: false,
              skipped: skipped.length,
              skippedFiles: skipped,
              deferred: false,
              complete: false,
              incompleteProviders,
              inventoryIssues,
              reason: 'provider_failure',
            };
          }
          throw error;
        } finally {
          try { snapshot?.close(); }
          finally { previousDb?.close(); }
        }
        migrateCoreSchemaIndexes(db);
        refreshAllPlannerStats(db);
        for (const sessionId of finalizeAffectedSessionIds) affectedSessionIds.add(sessionId);
        return {
          files,
          latestSourceMtime,
          affectedSessionIds: [...affectedSessionIds],
          ftsRebuilt,
          skipped: skipped.length,
          skippedFiles: skipped,
          deferred: false,
          complete: true,
          incompleteProviders,
          inventoryIssues,
          watchHints: readRecentTranscriptHints(db, undefined, registry),
        };
      }

      const providerResult = indexProviderPlan({
        db,
        plan: providerPlan,
        runTransaction: (label, work) => runRetryableWriteTransaction(txDb, work, { label }),
        onCommitted: noteCommitted,
        onError: (error, { provider, unit }) => {
          if (isBeginBusyFailure(error)) return 'stop';
          if (hasUnusableTransaction(error)) throw error;
          if (error instanceof RetryableSourceReadError) {
            inventoryIssues.push({ provider: provider.name, path: error.sourcePath, error: error.message });
          }
          skipped.push({
            provider: provider.name,
            path: unit.key,
            error: error instanceof Error ? error.message : String(error),
            diagnostics: (error as { obelisk?: unknown })?.obelisk,
          });
          console.warn(`Warning: failed to index ${provider.name} unit ${unit.key}: ${error instanceof Error ? error.message : String(error)}`);
          return 'skip';
        },
      });
      if (providerResult.stopped) {
        return deferredBuildResult('database_busy', {
          files,
          latestSourceMtime,
          affectedSessionIds: [...affectedSessionIds],
          skipped: skipped.length,
          skippedFiles: skipped,
          incompleteProviders,
          inventoryIssues,
        });
      }
      // Finalize is one transaction; a failure here fails the whole build.
      try {
        runRetryableWriteTransaction(txDb, () => finalize(providerResult), { label: 'finalize' });
      } catch (error) {
        if (isBeginBusyFailure(error)) {
          return deferredBuildResult('database_busy', {
            files,
            latestSourceMtime,
            affectedSessionIds: [...affectedSessionIds],
            skipped: skipped.length,
            skippedFiles: skipped,
            incompleteProviders,
            inventoryIssues,
          });
        }
        throw error;
      }
      let hasMoreMaintenance = false;
      try {
        migrateCoreSchemaIndexes(db, { maxSteps: 1 });
        if (hasPendingCoreSchemaIndexes(db)) {
          hasMoreMaintenance = true;
        } else {
          const slice = runIdleMaintenanceSlice(db);
          hasMoreMaintenance = slice.hasMore;
        }
      } catch (error) {
        if (!isBeginBusyFailure(error)) throw error;
        hasMoreMaintenance = true;
      }
      for (const sessionId of finalizeAffectedSessionIds) affectedSessionIds.add(sessionId);
      return {
        files,
        latestSourceMtime,
        affectedSessionIds: [...affectedSessionIds],
        ftsRebuilt,
        skipped: skipped.length,
        skippedFiles: skipped,
        deferred: false,
        complete: providerResult.complete,
        incompleteProviders,
        inventoryIssues,
        hasMoreMaintenance,
        watchHints: readRecentTranscriptHints(db, undefined, registry),
      };
    } finally {
      if (messageFtsTriggersDropped) {
        try {
          installSchema(db, schemaPath);
        } catch (error) {
          console.warn(`Warning: failed to restore message FTS triggers: ${(error as Error).message}`);
        }
      }
      checkpointDb(db);
      db.close();
    }
  } finally {
    lease?.release();
  }
}

function runMaintenanceSlice({
  dbPath = DEFAULT_DB_PATH,
  schemaPath = resolveSchemaPath(),
  DatabaseImpl = Database,
}: {
  dbPath?: string;
  schemaPath?: string;
  DatabaseImpl?: DatabaseConstructor;
} = {}): { readonly kind: string; readonly hasMore: boolean } {
  const lease = acquireWriterLease({
    lockPath: writerLockPathFor(dbPath),
    openDb: lockPath => new DatabaseImpl(lockPath),
    waitMs: 100,
    retryDelayMs: 20,
  });
  if (!lease) {
    return { kind: 'writer_busy', hasMore: true };
  }
  let db: Database.Database | null = null;
  try {
    db = openIndexDb({ dbPath, schemaPath, DatabaseImpl });
    const slice = runIdleMaintenanceSlice(db);
    return { kind: slice.kind, hasMore: slice.hasMore };
  } catch (error) {
    if (isBeginBusyFailure(error)) {
      return { kind: 'database_busy', hasMore: true };
    }
    throw error;
  } finally {
    if (db) {
      checkpointDb(db);
      db.close();
    }
    lease.release();
  }
}

export {
  buildIndex,
  runMaintenanceSlice,
  writeHeartbeat,
};
