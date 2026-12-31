// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Pre-warmed read-only `child_process` pool for `/v1/rpc/query` and `/v1/rpc/attune`.
// Enforces `--query-concurrency <n|low|medium|high>` (default `medium = 4`),
// 60s idle worker reaping, FIFO overflow queueing, Node `--permission` read-only
// defense-in-depth, and orthogonal dual timers:
//   1. Single-step JS / C `sqlite3_step` stall watchdog (default 30s -> SIGKILL)
//   2. Total script execution timeout (default 120s, configurable via `--query-timeout`)

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { isPathWithin } from '../../adaptive-watcher/src/index.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  getCopilotEditions,
  readPersistedProviderSettings,
  resolveCodexConfiguredRoots,
  resolveConfiguredClaudeRoots,
} from './provider-settings.ts';
import type {
  AttuneOpReplyFrame,
  QueryWorkerJobMessage,
  QueryWorkerOutboundFrame,
} from './query-worker.ts';
import {
  DEFAULT_QUERY_TOTAL_TIMEOUT_SEC,
  formatQueryTimeoutDuration,
  MAX_QUERY_RESPONSE_BYTES,
  normalizeQueryTimeouts,
} from './script-runner.ts';

export const DEFAULT_QUERY_CONCURRENCY = 4;
export { DEFAULT_QUERY_TOTAL_TIMEOUT_SEC };
const DEFAULT_QUERY_IDLE_REAP_MS = 60_000;

export function parseQueryConcurrency(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_QUERY_CONCURRENCY;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'low') return 2;
    if (normalized === 'medium') return 4;
    if (normalized === 'high') return 8;
    if (!/^\d+$/.test(normalized)) {
      throw new RangeError(
        `Invalid --query-concurrency "${value}"; expected low (2), medium (4), high (8), or an integer 1..32`,
      );
    }
    const parsed = Number(normalized);
    if (parsed < 1 || parsed > 32) {
      throw new RangeError(
        `Invalid --query-concurrency "${value}"; concurrency must be between 1 and 32`,
      );
    }
    return parsed;
  }
  if (!Number.isInteger(value) || value < 1 || value > 32) {
    throw new RangeError(
      `Invalid query concurrency ${String(value)}; concurrency must be an integer between 1 and 32`,
    );
  }
  return value;
}

export function parseQueryTimeoutSec(value: string | number | undefined): number {
  if (value === undefined) return DEFAULT_QUERY_TOTAL_TIMEOUT_SEC;
  const num = typeof value === 'string' ? Number(value.trim()) : value;
  if (!Number.isInteger(num) || num < 1 || num > 3600) {
    throw new RangeError(
      `Invalid --query-timeout "${String(value)}"; expected an integer from 1 to 3600 seconds`,
    );
  }
  return num;
}

export class QueryExecutionError extends Error {
  readonly remoteStack?: string;

  constructor(message: string, remoteStack?: string) {
    super(message);
    this.name = 'QueryExecutionError';
    this.remoteStack = remoteStack;
    if (remoteStack) {
      this.stack = remoteStack;
    }
  }
}

export type AttuneMutationHandler = (params: {
  readonly op: 'remember' | 'forget';
  readonly input: unknown;
}) => unknown | Promise<unknown>;

export interface QueryPoolOptions {
  readonly dbPath: string;
  readonly settingsPath?: string;
  readonly concurrency?: number | string;
  readonly stepTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly idleReapMs?: number;
  readonly minIdleWorkers?: number;
  readonly prewarm?: boolean;
}

export interface QueryPool {
  readonly concurrency: number;
  workerPids(): readonly number[];
  runQuery(params: {
    readonly script: string;
    readonly cwd?: string;
    readonly invocationNonce?:
      | string
      | readonly (string | { readonly value: string; readonly strict?: boolean })[];
  }): Promise<unknown>;
  runAttune(params: {
    readonly script: string;
    readonly onMutation: AttuneMutationHandler;
  }): Promise<unknown>;
  close(): Promise<void>;
}

interface PooledChild {
  readonly proc: ChildProcess;
  busy: boolean;
  dead: boolean;
  idleTimer: NodeJS.Timeout | null;
  stdoutBuffer: Buffer;
  stderrTail: string;
  activeTask: ActivePoolTask | null;
}

type QueryWorkerJobPayload = QueryWorkerJobMessage extends infer T
  ? T extends QueryWorkerJobMessage
    ? Omit<T, 'id'>
    : never
  : never;

interface ActivePoolTask {
  readonly id: number;
  readonly kind: 'query' | 'attune';
  readonly payload: QueryWorkerJobPayload;
  readonly onMutation?: AttuneMutationHandler;
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  scriptStarted: boolean;
  lastStepAt: number;
  inStep: boolean;
  totalTimer: NodeJS.Timeout | null;
  watchdogTimer: NodeJS.Timeout | null;
  releaseSidecars: (() => void) | null;
  settled: boolean;
}

/**
 * Creates `<db>-wal` / `<db>-shm` from the unsandboxed parent and returns the release.
 * The worker may read them but not create them (since Node 26 `--permission` also
 * covers SQLite's own file access), and a cleanly closed WAL database has neither.
 * Holding the handle for the job stops a writer that closes mid-query from deleting
 * them; releasing it with the job keeps Desktop's `replaceDbWithTemp` unblocked
 * between queries (ADR-0022 §4).
 */
function holdWalSidecars(dbPath: string): () => void {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout=250');
    db.prepare('PRAGMA schema_version').get();
  } catch {
    // Best effort: the worker opens the same file and reports the authoritative error.
  }
  return () => {
    db?.close();
    db = null;
  };
}

function resolveQueryWorkerPath(): { readonly path: string; readonly isTs: boolean } {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const url = new URL(`./query-worker${ext}`, import.meta.url);
  return { path: fileURLToPath(url), isTs: ext === '.ts' };
}

function tryRealpath(rawPath: string): string {
  try {
    return realpathSync(rawPath);
  } catch {
    return resolve(rawPath);
  }
}

let cachedPermissionFlag: '--permission' | '--experimental-permission' | null | undefined;
function detectNodePermissionFlag(): '--permission' | '--experimental-permission' | null {
  if (cachedPermissionFlag !== undefined) return cachedPermissionFlag;
  for (const candidate of ['--permission', '--experimental-permission'] as const) {
    const probe = spawnSync(
      process.execPath,
      [candidate, '--allow-fs-read=*', '-e', 'process.exit(0)'],
      { stdio: 'ignore', windowsHide: true },
    );
    if (probe.status === 0) {
      cachedPermissionFlag = candidate;
      return candidate;
    }
  }
  cachedPermissionFlag = null;
  return null;
}

const KNOWN_PROVIDER_HOME_ENTRIES: readonly { readonly name: string; readonly isFile?: boolean }[] = [
  { name: '.claude' },
  { name: '.claude.json', isFile: true },
  { name: '.codex' },
  { name: '.pi' },
  { name: '.omp' },
  { name: '.dsh' },
  { name: '.ds-bot' },
  { name: '.kimi-code' },
  { name: '.gemini' },
  { name: '.codexhost' },
  { name: '.copilot' },
  { name: '.hermes' },
  { name: '.opencode' },
  { name: '.kiro' },
  { name: '.minimax' },
  { name: '.zcode' },
  { name: '.config' },
  { name: '.local' },
  { name: 'Library' },
  { name: 'AppData' },
];

const PROVIDER_ROOT_ENV_KEYS = [
  'CODEX_HOME',
  'CODEXHOST_DATA_DIR',
  'DSH_HOME',
  'HERMES_HOME',
  'KIMI_CODE_HOME',
  'OPENCODE_DB',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'MINIMAX_DATA_DIR',
  'MAVIS_DATA_DIR',
] as const;

function resolveWorkerBundleRoot(realWorkerPath: string): string {
  const workerDir = dirname(realWorkerPath);
  if (realWorkerPath.endsWith('.ts')) {
    return resolve(workerDir, '../../..');
  }
  if (existsSync(join(workerDir, '_quickjs'))) {
    return workerDir;
  }
  return resolve(workerDir, '../..');
}

/**
 * Builds Node `--permission` read-only CLI flags for `query-worker`, granting zero
 * `fs.write`, `child_process`, `worker_threads`, or native addon capabilities while
 * carving `<dataDir>` out of readable ancestor trees (at any depth, across both
 * lexical and symlink-resolved paths) so `<dataDir>/server.json`,
 * `<dataDir>/machine.json`, `<dataDir>/remote.json`, and `<dataDir>/tls/` remain
 * unreadable (`ERR_ACCESS_DENIED`) even at the OS/Node runtime layer.
 *
 * @internal Exported for tests.
 */
export function buildQueryWorkerPermissionArgs(params: {
  readonly dbPath: string;
  readonly settingsPath?: string;
  readonly workerPath?: string;
  readonly homeDir?: string;
}): string[] {
  const permFlag = detectNodePermissionFlag();
  if (permFlag === null) return [];

  const resolvedDbPath = resolve(params.dbPath);
  const lexicalDataDir = dirname(resolvedDbPath);
  const canonicalDataDir = tryRealpath(lexicalDataDir);
  const effectiveWorkerPath = params.workerPath ?? resolveQueryWorkerPath().path;

  const allow = new Set<string>();

  const isInsideDataDir = (candidatePath: string): boolean => {
    const abs = resolve(candidatePath);
    const real = tryRealpath(abs);
    return (
      real === canonicalDataDir
      || abs === lexicalDataDir
      || isPathWithin(canonicalDataDir, real)
      || isPathWithin(lexicalDataDir, abs)
    );
  };

  const addExactFile = (targetPath: string) => {
    const abs = resolve(targetPath);
    allow.add(abs);
    try {
      allow.add(realpathSync(abs));
    } catch {
      const parentReal = tryRealpath(dirname(abs));
      allow.add(join(parentReal, basename(abs)));
    }
  };

  const addDirAndContents = (dirPath: string) => {
    const abs = resolve(dirPath);
    allow.add(abs);
    allow.add(join(abs, '*'));
    try {
      const real = realpathSync(abs);
      allow.add(real);
      allow.add(join(real, '*'));
    } catch {
      const parentReal = tryRealpath(dirname(abs));
      const realTarget = join(parentReal, basename(abs));
      allow.add(realTarget);
      allow.add(join(realTarget, '*'));
    }
  };

  const visitedCarveRoots = new Set<string>();
  const addTreeExcludingDataDir = (rawRoot: string | undefined, depth = 0) => {
    if (!rawRoot || depth > 32) return;
    const lexRoot = resolve(rawRoot);
    if (isInsideDataDir(lexRoot)) return;
    const realRoot = tryRealpath(lexRoot);
    const isAncestor =
      isPathWithin(realRoot, canonicalDataDir) || isPathWithin(lexRoot, lexicalDataDir);
    if (isAncestor) {
      const visitKey = `${lexRoot}\0${realRoot}`;
      if (visitedCarveRoots.has(visitKey)) return;
      visitedCarveRoots.add(visitKey);

      let entries: string[];
      try {
        entries = readdirSync(realRoot);
      } catch {
        return;
      }
      for (const name of entries) {
        addTreeExcludingDataDir(join(lexRoot, name), depth + 1);
        if (realRoot !== lexRoot) {
          addTreeExcludingDataDir(join(realRoot, name), depth + 1);
        }
      }
      return;
    }
    addDirAndContents(lexRoot);
  };

  // 1. Node executable file & worker bundle / WASM assets (never `execPath/..`!)
  addExactFile(process.execPath);
  const realWorker = tryRealpath(effectiveWorkerPath);
  addExactFile(effectiveWorkerPath);
  addTreeExcludingDataDir(resolveWorkerBundleRoot(realWorker));

  // 2. Home directories & standard provider locations (carving out `<dataDir>` at all depths)
  const candidateHomes = new Set<string>();
  if (typeof params.homeDir === 'string' && params.homeDir.trim()) {
    candidateHomes.add(resolve(params.homeDir.trim()));
  }
  for (const h of [process.env['HOME'], process.env['USERPROFILE'], homedir()]) {
    if (typeof h === 'string' && h.trim()) candidateHomes.add(resolve(h.trim()));
  }
  for (const h of candidateHomes) {
    addTreeExcludingDataDir(h);
    const realHome = tryRealpath(h);
    for (const baseHome of new Set([h, realHome])) {
      for (const entry of KNOWN_PROVIDER_HOME_ENTRIES) {
        const subPath = join(baseHome, entry.name);
        if (isInsideDataDir(subPath)) continue;
        if (entry.isFile) addExactFile(subPath);
        else addTreeExcludingDataDir(subPath);
      }
    }
  }

  // 3. Provider environment overrides & configured roots (`~/...`, legacy `<provider>Dir`, multi-root)
  for (const envKey of PROVIDER_ROOT_ENV_KEYS) {
    const val = process.env[envKey];
    if (typeof val === 'string' && val.trim()) {
      addTreeExcludingDataDir(val.trim());
    }
  }

  const settingsRead = readPersistedProviderSettings(params.settingsPath);
  const persisted = settingsRead.ok ? settingsRead.settings : {};
  const primaryHomes =
    params.homeDir && params.homeDir.trim()
      ? [resolve(params.homeDir.trim()), tryRealpath(params.homeDir.trim())]
      : [...candidateHomes];

  for (const h of new Set(primaryHomes)) {
    const codexHome =
      typeof process.env['CODEX_HOME'] === 'string' && process.env['CODEX_HOME'].trim()
        ? resolve(process.env['CODEX_HOME'].trim())
        : join(h, '.codex');
    const { roots, registry } = createConfiguredBuiltinProviderRuntime(persisted, {
      homeDir: h,
      codexHomeDir: codexHome,
    });
    for (const rootPath of Object.values(roots)) {
      addTreeExcludingDataDir(rootPath);
    }
    for (const claudeRoot of resolveConfiguredClaudeRoots(persisted, { homeDir: h }).roots ?? []) {
      addTreeExcludingDataDir(claudeRoot);
    }
    for (const codexRoot of resolveCodexConfiguredRoots(persisted, { homeDir: codexHome }) ?? []) {
      addTreeExcludingDataDir(codexRoot);
    }
    for (const edition of getCopilotEditions(persisted)) {
      if (edition.enabled) addTreeExcludingDataDir(edition.path);
    }
    for (const provider of registry.list()) {
      const rootPath = roots[provider.name];
      if (!rootPath) continue;
      for (const target of provider.watchTargets(rootPath)) {
        addTreeExcludingDataDir(target.path);
      }
    }
  }

  // 4. Strictly allowlisted read-only targets inside `<dataDir>` in BOTH lexical and
  //    symlink-resolved forms (`server.json`, `machine.json`, `remote.json`, `tls/`,
  //    and `audit.jsonl` stay excluded!)
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    addExactFile(`${resolvedDbPath}${suffix}`);
  }
  if (params.settingsPath) {
    addExactFile(params.settingsPath);
  }
  for (const dataDirVariant of new Set([lexicalDataDir, canonicalDataDir])) {
    addDirAndContents(join(dataDirVariant, 'blobs'));
    addDirAndContents(join(dataDirVariant, 'memories'));
  }

  return [permFlag, ...[...allow].map((p) => `--allow-fs-read=${p}`)];
}

function encodeStdinReplyFrame(reply: AttuneOpReplyFrame): Buffer {
  const body = Buffer.from(JSON.stringify(reply), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

export function createQueryPool(options: QueryPoolOptions): QueryPool {
  const concurrency = parseQueryConcurrency(options.concurrency);
  const { stepTimeoutMs, totalTimeoutMs } = normalizeQueryTimeouts({
    stepTimeoutMs: options.stepTimeoutMs,
    totalTimeoutMs: options.totalTimeoutMs,
    minTimeoutMs: 100,
  });
  const idleReapMs = Math.max(50, options.idleReapMs ?? DEFAULT_QUERY_IDLE_REAP_MS);
  const minIdleWorkers = Math.min(concurrency, Math.max(0, Math.trunc(options.minIdleWorkers ?? 1)));
  const workerSpec = resolveQueryWorkerPath();
  const realWorkerPath = tryRealpath(workerSpec.path);
  const workerDir = dirname(realWorkerPath);
  const canonicalDataDir = tryRealpath(dirname(resolve(options.dbPath)));
  const permissionArgs = buildQueryWorkerPermissionArgs({
    dbPath: options.dbPath,
    ...(options.settingsPath ? { settingsPath: options.settingsPath } : {}),
    workerPath: realWorkerPath,
  });

  const workers = new Set<PooledChild>();
  const waitQueue: ActivePoolTask[] = [];
  let nextTaskId = 1;
  let closed = false;

  const releaseTaskResources = (task: ActivePoolTask) => {
    task.releaseSidecars?.();
    if (task.totalTimer !== null) {
      clearTimeout(task.totalTimer);
      task.totalTimer = null;
    }
    if (task.watchdogTimer !== null) {
      clearInterval(task.watchdogTimer);
      task.watchdogTimer = null;
    }
  };

  const destroyWorker = (worker: PooledChild, reason?: Error) => {
    if (worker.dead) return;
    worker.dead = true;
    workers.delete(worker);
    if (worker.idleTimer !== null) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    const task = worker.activeTask;
    worker.activeTask = null;
    try {
      worker.proc.kill('SIGKILL');
    } catch {
      // Ignore already exited child.
    }
    if (task && !task.settled) {
      task.settled = true;
      releaseTaskResources(task);
      task.reject(reason ?? new QueryExecutionError('Query worker terminated unexpectedly'));
    }
    scheduleNext();
  };

  const markWorkerIdle = (worker: PooledChild) => {
    if (worker.dead || closed) {
      destroyWorker(worker);
      return;
    }
    worker.busy = false;
    worker.activeTask = null;
    if (waitQueue.length > 0) {
      scheduleNext();
      return;
    }
    if (worker.idleTimer !== null) clearTimeout(worker.idleTimer);
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      if (!worker.busy && workers.size > minIdleWorkers) {
        destroyWorker(worker);
      }
    }, idleReapMs);
    worker.idleTimer.unref?.();
  };

  const handleWorkerFrame = (worker: PooledChild, frame: QueryWorkerOutboundFrame) => {
    const task = worker.activeTask;
    if (!task || task.id !== frame.id || task.settled) return;

    if (frame.kind === 'step_start') {
      task.scriptStarted = true;
      task.inStep = true;
      task.lastStepAt = Date.now();
      return;
    }

    if (frame.kind === 'step_end') {
      task.scriptStarted = true;
      task.inStep = false;
      task.lastStepAt = Date.now();
      return;
    }

    if (frame.kind === 'attune_op') {
      task.scriptStarted = true;
      task.inStep = true;
      task.lastStepAt = Date.now();
      void (async () => {
        try {
          if (!task.onMutation) {
            throw new Error('Attune mutation handler is not configured for this task');
          }
          const value = await task.onMutation({ op: frame.op, input: frame.input });
          task.lastStepAt = Date.now();
          task.inStep = false;
          if (!worker.dead && worker.proc.stdin && !worker.proc.stdin.destroyed) {
            worker.proc.stdin.write(encodeStdinReplyFrame({ ok: true, value }));
          }
        } catch (err) {
          task.lastStepAt = Date.now();
          task.inStep = false;
          const message = err instanceof Error ? err.message : String(err);
          if (!worker.dead && worker.proc.stdin && !worker.proc.stdin.destroyed) {
            worker.proc.stdin.write(encodeStdinReplyFrame({ ok: false, error: message }));
          }
        }
      })();
      return;
    }

    if (frame.kind === 'result') {
      task.settled = true;
      releaseTaskResources(task);
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame.resultJson);
      } catch (err) {
        markWorkerIdle(worker);
        task.reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      markWorkerIdle(worker);
      task.resolve(parsed);
      return;
    }

    if (frame.kind === 'error') {
      task.settled = true;
      releaseTaskResources(task);
      markWorkerIdle(worker);
      task.reject(new QueryExecutionError(frame.error, frame.stack));
    }
  };

  const spawnWorker = (): PooledChild => {
    const execArgv = process.execArgv.filter(
      (arg) =>
        arg === '--no-warnings'
        || arg.startsWith('--experimental-sqlite')
        || (workerSpec.isTs && arg.startsWith('--experimental-strip-types')),
    );
    if (!execArgv.includes('--no-warnings')) execArgv.push('--no-warnings');
    if (workerSpec.isTs && !execArgv.some((a) => a.startsWith('--experimental-strip-types'))) {
      execArgv.push('--experimental-strip-types');
    }

    const memoriesDir = join(canonicalDataDir, 'memories');
    const safeWorkerCwd = existsSync(memoriesDir) ? tryRealpath(memoriesDir) : workerDir;

    const forwardedProviderEnv: Record<string, string> = {};
    for (const envKey of PROVIDER_ROOT_ENV_KEYS) {
      const val = process.env[envKey];
      if (typeof val === 'string' && val.trim()) {
        forwardedProviderEnv[envKey] = val;
      }
    }

    const proc = spawn(
      process.execPath,
      [...execArgv, ...permissionArgs, realWorkerPath],
      {
        cwd: safeWorkerCwd,
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        env: {
          TZ: process.env.TZ ?? 'UTC',
          OBELISK_HOME: canonicalDataDir,
          ...(process.env['HOME'] ? { HOME: tryRealpath(process.env['HOME']) } : {}),
          ...(process.env['USERPROFILE']
            ? { USERPROFILE: tryRealpath(process.env['USERPROFILE']) }
            : {}),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(process.env['TMPDIR'] ? { TMPDIR: process.env['TMPDIR'] } : {}),
          ...(process.env['TMP'] ? { TMP: process.env['TMP'] } : {}),
          ...(process.env['TEMP'] ? { TEMP: process.env['TEMP'] } : {}),
          ...forwardedProviderEnv,
        },
        windowsHide: true,
      },
    );

    const pooled: PooledChild = {
      proc,
      busy: false,
      dead: false,
      idleTimer: null,
      stdoutBuffer: Buffer.alloc(0),
      stderrTail: '',
      activeTask: null,
    };

    proc.stderr?.on('data', (chunk: Buffer) => {
      const next = pooled.stderrTail + chunk.toString('utf8');
      pooled.stderrTail = next.length > 4096 ? next.slice(-4096) : next;
    });

    proc.stdout?.on('data', (chunk: Buffer) => {
      // Valid `resultJson` (`<= 16 MiB`) contains no raw control chars, so string-escaping
      // quotes and backslashes inside `QueryWorkerOutboundFrame` expands at most `2x`.
      const maxIpcFrameBytes = 2 * MAX_QUERY_RESPONSE_BYTES + 64 * 1024;
      pooled.stdoutBuffer =
        pooled.stdoutBuffer.length === 0 ? chunk : Buffer.concat([pooled.stdoutBuffer, chunk]);
      while (pooled.stdoutBuffer.length >= 4) {
        const frameLen = pooled.stdoutBuffer.readUInt32BE(0);
        if (frameLen > maxIpcFrameBytes) {
          destroyWorker(
            pooled,
            new QueryExecutionError(
              `Query worker frame (${frameLen} bytes) exceeded maximum IPC limit`,
            ),
          );
          return;
        }
        if (pooled.stdoutBuffer.length < 4 + frameLen) break;
        const jsonSlice = pooled.stdoutBuffer.subarray(4, 4 + frameLen).toString('utf8');
        pooled.stdoutBuffer = pooled.stdoutBuffer.subarray(4 + frameLen);
        let parsed: QueryWorkerOutboundFrame;
        try {
          parsed = JSON.parse(jsonSlice) as QueryWorkerOutboundFrame;
        } catch (err) {
          destroyWorker(
            pooled,
            new QueryExecutionError(`Malformed query worker frame: ${(err as Error).message}`),
          );
          return;
        }
        handleWorkerFrame(pooled, parsed);
      }
    });

    proc.on('error', (err) => {
      destroyWorker(pooled, new QueryExecutionError(err.message, err.stack));
    });

    proc.on('exit', (code, signal) => {
      const detail = pooled.stderrTail.trim();
      destroyWorker(
        pooled,
        new QueryExecutionError(
          `Query worker exited (${signal ? `signal ${signal}` : `code ${String(code)}`})${detail ? `: ${detail}` : ''}`,
        ),
      );
    });

    workers.add(pooled);
    return pooled;
  };

  const assignTaskToWorker = (worker: PooledChild, task: ActivePoolTask) => {
    if (worker.idleTimer !== null) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    worker.busy = true;
    worker.activeTask = task;
    task.scriptStarted = false;
    task.lastStepAt = Date.now();
    task.inStep = false;

    task.totalTimer = setTimeout(() => {
      destroyWorker(
        worker,
        new QueryExecutionError(
          `Query script timed out after ${formatQueryTimeoutDuration(totalTimeoutMs)} total execution limit`,
        ),
      );
    }, totalTimeoutMs);
    task.totalTimer.unref?.();

    const pollInterval = Math.max(50, Math.min(500, Math.floor(stepTimeoutMs / 4)));
    task.watchdogTimer = setInterval(() => {
      if (task.scriptStarted && Date.now() - task.lastStepAt > stepTimeoutMs) {
        destroyWorker(
          worker,
          new QueryExecutionError(
            `Query script stalled for more than ${stepTimeoutMs}ms in a single synchronous JS/SQLite step`,
          ),
        );
      }
    }, pollInterval);
    task.watchdogTimer.unref?.();

    // Attune jobs send their writes back to the parent; their worker never opens the database.
    if (task.kind === 'query') task.releaseSidecars = holdWalSidecars(options.dbPath);

    const msg = {
      ...task.payload,
      id: task.id,
    } as QueryWorkerJobMessage;
    try {
      worker.proc.send(msg);
    } catch (err) {
      destroyWorker(
        worker,
        new QueryExecutionError(
          `Failed to dispatch query job to child process: ${(err as Error).message}`,
        ),
      );
    }
  };

  const scheduleNext = () => {
    if (closed) return;
    while (waitQueue.length > 0) {
      let idleWorker: PooledChild | undefined;
      for (const candidate of workers) {
        if (!candidate.busy && !candidate.dead) {
          idleWorker = candidate;
          break;
        }
      }
      if (!idleWorker) {
        if (workers.size < concurrency) {
          idleWorker = spawnWorker();
        } else {
          return;
        }
      }
      const nextTask = waitQueue.shift()!;
      if (nextTask.settled) continue;
      assignTaskToWorker(idleWorker, nextTask);
    }
  };

  const enqueue = (
    kind: 'query' | 'attune',
    payload: QueryWorkerJobPayload,
    onMutation?: AttuneMutationHandler,
  ): Promise<unknown> => {
    if (closed) {
      return Promise.reject(new QueryExecutionError('Query pool is closed'));
    }
    return new Promise((resolve, reject) => {
      const task: ActivePoolTask = {
        id: nextTaskId++,
        kind,
        payload,
        ...(onMutation ? { onMutation } : {}),
        resolve,
        reject,
        scriptStarted: false,
        lastStepAt: Date.now(),
        inStep: false,
        totalTimer: null,
        watchdogTimer: null,
        releaseSidecars: null,
        settled: false,
      };
      waitQueue.push(task);
      scheduleNext();
    });
  };

  if (options.prewarm === true && minIdleWorkers > 0) {
    markWorkerIdle(spawnWorker());
  }

  return {
    concurrency,
    workerPids() {
      const pids: number[] = [];
      for (const w of workers) {
        if (!w.dead && typeof w.proc.pid === 'number' && w.proc.pid > 0) {
          pids.push(w.proc.pid);
        }
      }
      return pids;
    },
    runQuery({ script, cwd, invocationNonce }) {
      return enqueue('query', {
        type: 'query',
        dbPath: options.dbPath,
        ...(options.settingsPath ? { settingsPath: options.settingsPath } : {}),
        script,
        ...(cwd ? { cwd } : {}),
        ...(invocationNonce !== undefined ? { invocationNonce } : {}),
        stepTimeoutMs,
        totalTimeoutMs,
      });
    },
    runAttune({ script, onMutation }) {
      return enqueue(
        'attune',
        {
          type: 'attune',
          script,
          stepTimeoutMs,
          totalTimeoutMs,
        },
        onMutation,
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      while (waitQueue.length > 0) {
        const queued = waitQueue.shift()!;
        if (!queued.settled) {
          queued.settled = true;
          releaseTaskResources(queued);
          queued.reject(new QueryExecutionError('Query pool shutting down'));
        }
      }
      for (const worker of [...workers]) {
        destroyWorker(worker, new QueryExecutionError('Query pool shutting down'));
      }
    },
  };
}
