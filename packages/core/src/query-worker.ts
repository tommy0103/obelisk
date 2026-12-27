// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Read-only query & attune child-process worker executing user CodeAct scripts
// strictly inside the 4-layer QuickJS-NG WASM ScriptRunner (per-request 32 MiB
// linear memory ceiling, zero host V8 `node:vm` execution). All output frames
// stream over `fd 1` (stdout), while synchronous `--attune` mutations bridge
// through `fd 0` (stdin) so this worker never opens `obelisk.sqlite` for writes
// and never writes to disk.

import { readSync, statSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types as utilTypes } from 'node:util';

import { resolveInvokingSessionId } from './core.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { exactStatSync } from './providers/exact-stat.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { createQueryApi } from './query.ts';
import { QUERY_CONTRACT } from './query-contract.ts';
import { createQuickJsWasmScriptRunner } from './quickjs-runner.ts';
import { configureReadConnection } from './tx.ts';
import { syncSleep } from './writer-lease.ts';

export const MAX_QUERY_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface ScriptRunner {
  readonly kind: 'quickjs-wasm';
  warmup(): Promise<void>;
  runScriptJson(params: {
    readonly api: Record<string, unknown>;
    readonly script: string;
    readonly stepTimeoutMs: number;
    readonly totalTimeoutMs: number;
    readonly onScriptStart?: () => void;
  }): Promise<string>;
  runScript(params: {
    readonly api: Record<string, unknown>;
    readonly script: string;
    readonly stepTimeoutMs: number;
    readonly totalTimeoutMs: number;
    readonly onScriptStart?: () => void;
  }): Promise<unknown>;
}

export type QueryWorkerJobMessage =
  | {
      readonly id: number;
      readonly type: 'query';
      readonly dbPath: string;
      readonly settingsPath?: string;
      readonly script: string;
      readonly cwd?: string;
      readonly invocationNonce?:
        | string
        | readonly (string | { readonly value: string; readonly strict?: boolean })[];
      readonly stepTimeoutMs: number;
      readonly totalTimeoutMs: number;
    }
  | {
      readonly id: number;
      readonly type: 'attune';
      readonly script: string;
      readonly stepTimeoutMs: number;
      readonly totalTimeoutMs: number;
    };

export type QueryWorkerOutboundFrame =
  | { readonly id: number; readonly kind: 'step_start' }
  | { readonly id: number; readonly kind: 'step_end' }
  | {
      readonly id: number;
      readonly kind: 'attune_op';
      readonly op: 'remember' | 'forget';
      readonly input: unknown;
    }
  | { readonly id: number; readonly kind: 'result'; readonly resultJson: string }
  | {
      readonly id: number;
      readonly kind: 'error';
      readonly error: string;
      readonly stack?: string;
    };

export type AttuneOpReplyFrame =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

function writeStdoutFrame(frame: QueryWorkerOutboundFrame): void {
  const payload = Buffer.from(JSON.stringify(frame), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength, 0);
  const full = Buffer.concat([header, payload]);
  let offset = 0;
  while (offset < full.byteLength) {
    const written = writeSync(1, full, offset, full.byteLength - offset);
    offset += written;
  }
}

function readExactFromStdinSync(byteCount: number): Buffer {
  const out = Buffer.allocUnsafe(byteCount);
  let filled = 0;
  while (filled < byteCount) {
    try {
      const n = readSync(0, out, filled, byteCount - filled, null);
      if (n === 0) {
        throw new Error('Parent closed attune IPC pipe unexpectedly');
      }
      filled += n;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EAGAIN' || code === 'EINTR') {
        syncSleep(2);
        continue;
      }
      throw err;
    }
  }
  return out;
}

function readStdinFrameSync(): AttuneOpReplyFrame {
  const lenBuf = readExactFromStdinSync(4);
  const byteLen = lenBuf.readUInt32BE(0);
  if (byteLen > MAX_QUERY_RESPONSE_BYTES) {
    throw new Error(`Attune reply frame exceeded ${MAX_QUERY_RESPONSE_BYTES} bytes`);
  }
  const payload = readExactFromStdinSync(byteLen);
  return JSON.parse(payload.toString('utf8')) as AttuneOpReplyFrame;
}

function enrichQueryTypoHint(scriptContent: string, error: unknown): void {
  const directCall = /^\s*(?:await\s+Promise\.resolve\(\)\s*;\s*)?return\s+([A-Za-z_$][\w$]*)\s*\((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^()'"`;])*\)\s*;?\s*$/s.exec(
    scriptContent,
  );
  const assignedCall = /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^()'"`;])*\)\s*;\s*return\s+\1\s*;?\s*$/s.exec(
    scriptContent,
  );
  const calledName = directCall?.[1] ?? assignedCall?.[2];
  if (calledName && utilTypes.isNativeError(error) && error.name === 'ReferenceError') {
    const missing = /^'?([A-Za-z_$][\w$]*)'? is not defined$/.exec(error.message)?.[1];
    if (missing && missing === calledName && missing.length >= 3) {
      const candidates = Object.keys(QUERY_CONTRACT).filter((name) => {
        if (Math.abs(name.length - missing.length) > 1) return false;
        for (let i = 0; i < Math.max(name.length, missing.length); i++) {
          if (name[i] !== missing[i]) {
            return (
              name.slice(i + 1) === missing.slice(i + 1)
              || name.slice(i) === missing.slice(i + 1)
              || name.slice(i + 1) === missing.slice(i)
              || (name[i] === missing[i + 1]
                && name[i + 1] === missing[i]
                && name.slice(i + 2) === missing.slice(i + 2))
            );
          }
        }
        return false;
      });
      if (candidates.length === 1) {
        const stack = error.stack;
        error.message += `; if you meant ${candidates[0]}(), see help('${candidates[0]}')`;
        error.stack = stack;
      }
    }
  }
}

const activeRunner = createQuickJsWasmScriptRunner();

let cachedRuntime: {
  readonly settingsKey: string;
  readonly mtimeMs: number;
  readonly registry: ReturnType<typeof createConfiguredBuiltinProviderRuntime>['registry'];
} | null = null;

function getCachedProviderRegistry(settingsPath?: string) {
  const settingsKey = settingsPath ?? '';
  let mtimeMs = -1;
  if (settingsPath) {
    try {
      mtimeMs = statSync(settingsPath).mtimeMs;
    } catch {
      mtimeMs = -1;
    }
  }
  if (
    cachedRuntime !== null
    && cachedRuntime.settingsKey === settingsKey
    && cachedRuntime.mtimeMs === mtimeMs
  ) {
    return cachedRuntime.registry;
  }
  const settingsRead = readPersistedProviderSettings(settingsPath);
  const { registry } = createConfiguredBuiltinProviderRuntime(
    settingsRead.ok ? settingsRead.settings : {},
    {
      openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
      openHermesStore: openHermesStoreWithNodeSqlite,
      openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
    },
  );
  cachedRuntime = { settingsKey, mtimeMs, registry };
  return registry;
}

const DEFAULT_WIN32_IDLE_CLOSE_MS = 1500;
const DESKTOP_HEARTBEAT_FRESH_MS = 60_000;
const FATAL_SQLITE_READ_ERROR_RE =
  /SQLITE_CORRUPT|SQLITE_IOERR|SQLITE_NOTADB|disk I\/O error|database disk image is malformed/i;

interface ResidentReadDbPoolOptions {
  readonly platform?: NodeJS.Platform;
  readonly winIdleCloseMs?: number;
  readonly totalMemBytes?: number;
  readonly statFile?: typeof exactStatSync;
}

interface ResidentReadDbPool {
  withReadDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T;
  hasOpenHandle(): boolean;
  close(): void;
}

function isFatalSqliteError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  const code = String((err as { code?: unknown; errstr?: unknown } | null)?.code ?? '');
  const errstr = String((err as { errstr?: unknown } | null)?.errstr ?? '');
  return (
    FATAL_SQLITE_READ_ERROR_RE.test(msg)
    || FATAL_SQLITE_READ_ERROR_RE.test(code)
    || FATAL_SQLITE_READ_ERROR_RE.test(errstr)
  );
}

function isDesktopHeartbeatFreshOnHandle(db: DatabaseSync): boolean {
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

/**
 * Keeps a single prewarmed read-only `DatabaseSync` handle alive per `query-worker`
 * process on POSIX (rotating automatically when `(dev, ino)` changes after an
 * atomic rebuild), while bounding Windows handle retention to active burst windows
 * (`1,500 ms` idle close + immediate release when `Obelisk.app` is active) so
 * SQLite's Win32 VFS (`!FILE_SHARE_DELETE`) never blocks `replaceDbWithTemp` (ADR-0022 §4).
 *
 * @internal Exported for tests.
 */
export function createResidentReadDbPool(
  options: ResidentReadDbPoolOptions = {},
): ResidentReadDbPool {
  const platform = options.platform ?? process.platform;
  const winIdleCloseMs = Math.max(10, options.winIdleCloseMs ?? DEFAULT_WIN32_IDLE_CLOSE_MS);
  const statFile = options.statFile ?? exactStatSync;

  let cached: {
    readonly dbPath: string;
    readonly dev: string;
    readonly ino: string;
    readonly db: DatabaseSync;
  } | null = null;
  let winIdleTimer: NodeJS.Timeout | null = null;

  const clearWinIdleTimer = () => {
    if (winIdleTimer !== null) {
      clearTimeout(winIdleTimer);
      winIdleTimer = null;
    }
  };

  const closeCached = () => {
    clearWinIdleTimer();
    if (cached !== null) {
      const toClose = cached.db;
      cached = null;
      try {
        toClose.close();
      } catch {
        // Ignore close failures on evicted read-only handle.
      }
    }
  };

  const acquire = (rawDbPath: string): DatabaseSync => {
    clearWinIdleTimer();
    const resolvedPath = resolve(rawDbPath);
    let disk;
    try {
      disk = statFile(resolvedPath);
    } catch (err) {
      closeCached();
      throw err;
    }
    if (
      cached !== null
      && (cached.dbPath !== resolvedPath || cached.dev !== disk.dev || cached.ino !== disk.ino)
    ) {
      closeCached();
    }
    if (cached === null) {
      const db = new DatabaseSync(resolvedPath, { readOnly: true });
      try {
        configureReadConnection(db, {
          busyTimeoutMs: 250,
          platform,
          ...(options.totalMemBytes !== undefined ? { totalMemBytes: options.totalMemBytes } : {}),
        });
        if (
          typeof (db as unknown as { enableDefensive?: (v: boolean) => void }).enableDefensive
          === 'function'
        ) {
          (db as unknown as { enableDefensive: (v: boolean) => void }).enableDefensive(true);
        }
      } catch (err) {
        try {
          db.close();
        } catch {
          // Preserve primary configuration failure.
        }
        throw err;
      }
      cached = {
        dbPath: resolvedPath,
        dev: disk.dev,
        ino: disk.ino,
        db,
      };
    }
    return cached.db;
  };

  const releaseAfterUse = (usedDb: DatabaseSync, err?: unknown) => {
    if (err !== undefined && isFatalSqliteError(err)) {
      if (cached?.db === usedDb) closeCached();
      return;
    }
    if (platform === 'win32' && cached?.db === usedDb) {
      if (isDesktopHeartbeatFreshOnHandle(usedDb)) {
        closeCached();
        return;
      }
      clearWinIdleTimer();
      winIdleTimer = setTimeout(() => {
        winIdleTimer = null;
        closeCached();
      }, winIdleCloseMs);
      winIdleTimer.unref?.();
    }
  };

  return {
    withReadDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
      const db = acquire(dbPath);
      try {
        const out = fn(db);
        if (out !== null && typeof (out as { then?: unknown })?.then === 'function') {
          return (out as unknown as Promise<unknown>).then(
            (val) => {
              releaseAfterUse(db);
              return val;
            },
            (err) => {
              releaseAfterUse(db, err);
              throw err;
            },
          ) as unknown as T;
        }
        releaseAfterUse(db);
        return out;
      } catch (err) {
        releaseAfterUse(db, err);
        throw err;
      }
    },
    hasOpenHandle() {
      return cached !== null;
    },
    close() {
      closeCached();
    },
  };
}

const residentReadDbPool = createResidentReadDbPool();

async function handleJob(job: QueryWorkerJobMessage): Promise<void> {
  if (job.type === 'query') {
    try {
      const registry = getCachedProviderRegistry(job.settingsPath);
      const resultJson = await residentReadDbPool.withReadDb(job.dbPath, async (db) => {
        const invokingSessionId = resolveInvokingSessionId(db, job.invocationNonce);
        const rawApi = createQueryApi(db, {
          providerRegistry: registry,
          invokingSessionId,
          ...(job.cwd ? { cwd: job.cwd } : {}),
        });

        const instrumentedApi: Record<string, unknown> = {};
        for (const [key, fn] of Object.entries(rawApi)) {
          if (typeof fn === 'function') {
            instrumentedApi[key] = (...args: unknown[]) => {
              writeStdoutFrame({ id: job.id, kind: 'step_start' });
              try {
                return (fn as (...a: unknown[]) => unknown)(...args);
              } finally {
                writeStdoutFrame({ id: job.id, kind: 'step_end' });
              }
            };
          } else {
            instrumentedApi[key] = fn;
          }
        }

        try {
          return await activeRunner.runScriptJson({
            api: instrumentedApi,
            script: job.script,
            stepTimeoutMs: job.stepTimeoutMs,
            totalTimeoutMs: job.totalTimeoutMs,
            onScriptStart: () => writeStdoutFrame({ id: job.id, kind: 'step_end' }),
          });
        } catch (err) {
          enrichQueryTypoHint(job.script, err);
          throw err;
        }
      });

      writeStdoutFrame({ id: job.id, kind: 'result', resultJson });
    } catch (err) {
      const errorObj =
        err instanceof Error || utilTypes.isNativeError(err)
          ? err
          : new Error(String(err));
      writeStdoutFrame({
        id: job.id,
        kind: 'error',
        error: errorObj.message,
        ...(errorObj.stack ? { stack: errorObj.stack } : {}),
      });
    }
    return;
  }

  if (job.type === 'attune') {
    try {
      const callHostAttune = (op: 'remember' | 'forget', input: unknown): unknown => {
        writeStdoutFrame({ id: job.id, kind: 'attune_op', op, input });
        const reply = readStdinFrameSync();
        if (!reply.ok) {
          throw new Error(reply.error);
        }
        return reply.value;
      };

      const attuneApi = {
        remember: (input: unknown) => callHostAttune('remember', input),
        forget: (input: unknown) => callHostAttune('forget', input),
      };

      const resultJson = await activeRunner.runScriptJson({
        api: attuneApi,
        script: job.script,
        stepTimeoutMs: job.stepTimeoutMs,
        totalTimeoutMs: job.totalTimeoutMs,
        onScriptStart: () => writeStdoutFrame({ id: job.id, kind: 'step_end' }),
      });

      writeStdoutFrame({ id: job.id, kind: 'result', resultJson });
    } catch (err) {
      const errorObj =
        err instanceof Error || utilTypes.isNativeError(err)
          ? err
          : new Error(String(err));
      writeStdoutFrame({
        id: job.id,
        kind: 'error',
        error: errorObj.message,
        ...(errorObj.stack ? { stack: errorObj.stack } : {}),
      });
    }
  }
}

if (typeof process.send === 'function') {
  void activeRunner.warmup().catch(() => {});
  process.on('disconnect', () => {
    residentReadDbPool.close();
  });
  process.on('exit', () => {
    residentReadDbPool.close();
  });
  process.on('message', (msg: QueryWorkerJobMessage) => {
    void handleJob(msg);
  });
}
