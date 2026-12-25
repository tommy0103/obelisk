// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Layer 1 Headless Stateful Turn Server (`node:http`).
// Implements header-first constant-time Bearer + machine authentication,
// anti-browser security headers, `EADDRINUSE` self-instance detection vs
// fail-closed foreign conflict handling, streaming 64 KiB CAS `/v1/blobs/:sha256`,
// zero-copy `/v1/sync/push` -> Writer Worker, read-only QueryPool RPCs
// (`/v1/rpc/search`, `/v1/rpc/query`, `/v1/rpc/attune`), streaming NDJSON
// `/v1/rpc/trace-export`, `/v1/rpc/trace-import`, and local `@parcel/watcher`
// provider indexing yielding to Desktop `Obelisk.app`.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { dirname, isAbsolute, join, normalize, posix, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  hasCasBlob,
  isValidSha256Hex,
  MAX_CLIENT_MEMORY_FILE_BYTES,
  writeCasBlobFromStream,
  writeHostedMemoryMarkdown,
} from './cas-blobs.ts';
import { resolveInvokingSessionId } from './core.ts';
import { ATTUNE_MEMORY_COLUMNS, probeAttuneMemoryLayer } from './db.ts';
import { isDesktopAppHeartbeatFresh } from './indexer.ts';
import {
  loadOrCreateMachineIdentity,
  updateMachineName,
  type MachineIdentity,
} from './machine-identity.ts';
import {
  assertLayer1BindHost,
  discoverTailscaleHost,
  formatHttpOriginHost,
} from './network-boundary.ts';
import { resolveObeliskPaths } from './paths.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { createQueryApi } from './query.ts';
import {
  createQueryPool,
  parseQueryConcurrency,
  parseQueryTimeoutSec,
  QueryExecutionError,
  type QueryPool,
} from './query-pool.ts';
import {
  ensureServerAuthConfig,
  readServerAuthConfig,
  registerLayer1Machine,
  verifyLayer1BearerToken,
  verifyRegisteredMachineSecret,
  type RegisteredMachineRole,
  type ServerAuthConfig,
} from './server-auth.ts';
import { createServeWriterClient, type ServeWriterClient } from './serve-writer-client.ts';
import {
  MAX_SYNC_INFLIGHT_COMPRESSED_BYTES,
  MAX_SYNC_PUSH_DECOMPRESSED_BYTES,
  type SyncWireEncoding,
} from './sync-protocol.ts';
import {
  exportIndexedSessionsAsUsf,
  parseTraceInputFormatFlag,
  selectIndexedSessions,
  type TraceSessionFilter,
} from './trace-io.ts';
import { parseTraceText } from './usf-interop.ts';
import { nodeSqliteTransactionAdapter } from './tx.ts';
import { preferredUsfCodec, type UsfCompressionCodec } from './usf-codec.ts';
import type { UsfEnvelope } from './usf-model.ts';
import { createWatchRunner, type WatchRunner } from './watch-runner.ts';
import { runRetryableWriteTransaction } from './write-coordinator.ts';

export { parseQueryConcurrency, parseQueryTimeoutSec };

export const DEFAULT_SERVE_HOST = '127.0.0.1';
export const DEFAULT_SERVE_PORT = 7432;
export const MAX_QUERY_SCRIPT_BYTES = 256 * 1024;
export const MAX_ATTUNE_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_TRACE_IMPORT_BODY_BYTES = 64 * 1024 * 1024;
const MAX_SMALL_JSON_BODY_BYTES = 64 * 1024;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const CJK_TEXT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export interface ServerLockRecord {
  readonly pid: number;
  readonly instance_id: string;
  readonly host: string;
  readonly port: number;
  readonly base_url: string;
  readonly started_at: string;
  readonly version: string;
  readonly local_admin_token: string;
  readonly server_machine_id: string;
}

export class ObeliskServerAlreadyRunningError extends Error {
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly lock: ServerLockRecord;

  constructor(lock: ServerLockRecord) {
    super(
      `Obelisk server for this data directory is already running at ${lock.base_url} (PID ${lock.pid})`,
    );
    this.name = 'ObeliskServerAlreadyRunningError';
    this.host = lock.host;
    this.port = lock.port;
    this.baseUrl = lock.base_url;
    this.lock = lock;
  }
}

export interface StartObeliskServerOptions {
  readonly dataDir?: string;
  readonly settingsPath?: string;
  readonly host?: string;
  readonly tailscale?: boolean;
  readonly port?: number;
  readonly explicitToken?: string;
  readonly rotateToken?: boolean;
  readonly queryConcurrency?: number | string;
  readonly queryTimeoutSec?: number | string;
  readonly queryStepTimeoutMs?: number;
  readonly disableRemoteQuery?: boolean;
  readonly machineName?: string;
  readonly localWatch?: boolean;
  readonly version?: string;
}

export interface RunningObeliskServer {
  readonly instanceId: string;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly issuedToken: string | null;
  readonly tokenHint: string;
  readonly serverMachine: MachineIdentity;
  readonly onboardingCommand: string;
  close(): Promise<void>;
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof pkg.version === 'string') return pkg.version;
  } catch {
    // Fallback for installed CLI layout (`dist/core/src/serve-http.js` -> `dist/../../package.json`).
  }
  try {
    const cliPkg = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof cliPkg.version === 'string') return cliPkg.version;
  } catch {
    // Ignore
  }
  return '0.5.0';
}

function writeLockAtomic(lockPath: string, lock: ServerLockRecord): void {
  const dir = dirname(resolve(lockPath));
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.srv-lock-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows ACLs
    }
    renameSync(tmp, lockPath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary exception.
    }
    throw err;
  }
}

export function readServerLockRecord(dataDir = resolveObeliskPaths().dataDir): ServerLockRecord | null {
  const lockPath = join(dataDir, 'server.lock.json');
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<ServerLockRecord> | null;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.instance_id !== 'string'
      || typeof parsed.host !== 'string'
      || typeof parsed.port !== 'number'
      || typeof parsed.local_admin_token !== 'string'
      || typeof parsed.base_url !== 'string'
    ) {
      return null;
    }
    return parsed as ServerLockRecord;
  } catch {
    return null;
  }
}

export async function probeActiveServerForDataDir(
  dataDir = resolveObeliskPaths().dataDir,
): Promise<{ readonly lock: ServerLockRecord; readonly health: Record<string, unknown> } | null> {
  const lock = readServerLockRecord(dataDir);
  if (!lock) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  timer.unref?.();
  try {
    const res = await fetch(`${lock.base_url}/v1/health`, {
      headers: {
        'x-obelisk-local-admin': lock.local_admin_token,
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const health = (await res.json()) as Record<string, unknown>;
    if (health?.ok === true && health?.instance_id === lock.instance_id) {
      return { lock, health };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  const serialized = `${JSON.stringify(body)}\n`;
  res.statusCode = statusCode;
  res.end(serialized);
}

function rejectBeforeBody(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  sendJson(res, statusCode, body, { Connection: 'close' });
  res.once('finish', () => {
    if (!req.complete) {
      req.destroy();
    }
  });
}

async function readBoundedBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw Object.assign(
        new Error(`Request body exceeded maximum size (${maxBytes} bytes)`),
        { statusCode: 413 },
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function readBoundedJson<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes: number,
): Promise<T> {
  const bytes = await readBoundedBytes(req, maxBytes);
  try {
    return JSON.parse(bytes.toString('utf8')) as T;
  } catch (err) {
    throw Object.assign(
      new Error(`Invalid JSON request body: ${(err as Error).message}`),
      { statusCode: 400, cause: err },
    );
  }
}

function openAttuneDbAt(dbPath: string): DatabaseSync {
  if (!existsSync(dbPath)) {
    throw new Error('Obelisk index is not initialized');
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=250');
  const info = db.prepare('PRAGMA table_info(memories)').all();
  const columns = new Set(info.map((r) => String(r.name)));
  const pkColumns = info.filter((r) => Number(r.pk ?? 0) > 0).map((r) => String(r.name));
  const ok =
    ATTUNE_MEMORY_COLUMNS.length > 0
    && ATTUNE_MEMORY_COLUMNS.every((col) => columns.has(col))
    && pkColumns.length === 1
    && pkColumns[0] === 'id';
  if (!ok) {
    db.close();
    throw new Error('Obelisk index predates the memory layer');
  }
  return db;
}

function normalizeAttuneAnchors(anchors: unknown): string | null {
  if (anchors == null) return null;
  let parsed = anchors;
  if (typeof anchors === 'string') {
    const trimmed = anchors.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('remember() anchors must be a JSON array');
    }
  }
  if (!Array.isArray(parsed)) throw new Error('remember() anchors must be an array');
  for (const anchor of parsed) {
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) {
      throw new Error('remember() anchors entries must be objects');
    }
  }
  return parsed.length ? JSON.stringify(parsed) : null;
}

function resolveClientFileContent(
  memoryPath: string,
  basePath: string | null,
  clientCwd: string | undefined,
  clientFiles: Readonly<Record<string, string>>,
): string | null {
  if (Object.hasOwn(clientFiles, memoryPath)) {
    return clientFiles[memoryPath]!;
  }
  const normalizedSlashes = memoryPath.replace(/\\/g, '/');
  if (Object.hasOwn(clientFiles, normalizedSlashes)) {
    return clientFiles[normalizedSlashes]!;
  }
  for (const candidateBase of [basePath, clientCwd]) {
    if (!candidateBase) continue;
    const baseUnix = candidateBase.replace(/\\/g, '/');
    const joined = normalizedSlashes.startsWith('/')
      ? posix.normalize(normalizedSlashes)
      : posix.resolve(baseUnix, normalizedSlashes);
    if (Object.hasOwn(clientFiles, joined)) {
      return clientFiles[joined]!;
    }
  }
  return null;
}

function resolveExistingServerMemoryFile(
  memoryPath: string,
  dataDir: string,
  authenticatedMachineId: string,
  serverMachineId: string,
  role: RegisteredMachineRole,
  basePath: string | null,
  clientCwd: string | undefined,
): string | null {
  const candidates: string[] = [];
  if (isAbsolute(memoryPath)) {
    candidates.push(normalize(memoryPath));
  } else if (basePath && isAbsolute(basePath)) {
    candidates.push(resolve(basePath, memoryPath));
  } else if (clientCwd && isAbsolute(clientCwd)) {
    candidates.push(resolve(clientCwd, memoryPath));
  }

  const memoriesRoot = resolve(dataDir, 'memories');
  const ownMachineRoot = resolve(memoriesRoot, authenticatedMachineId);

  for (const candidate of candidates) {
    let st;
    try {
      st = statSync(candidate);
    } catch {
      continue;
    }
    if (!st.isFile()) {
      throw new Error(`remember() memory path is not a file: ${candidate}`);
    }
    // Same-host server machine may reference its own local disk files directly.
    if (authenticatedMachineId === serverMachineId) {
      return candidate;
    }
    // Remote machines may only reference existing server-hosted files under `<dataDir>/memories/`
    // (own machine subtree for `ingest-only`; any hosted memory subtree for `full`).
    const allowedRoot = role === 'full' ? memoriesRoot : ownMachineRoot;
    const rel = relative(allowedRoot, resolve(candidate));
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return resolve(candidate);
    }
  }
  return null;
}

function executeServerAttuneMutation(params: {
  readonly dbPath: string;
  readonly dataDir: string;
  readonly authenticatedMachineId: string;
  readonly serverMachineId: string;
  readonly role: RegisteredMachineRole;
  readonly clientCwd?: string;
  readonly clientFiles: Readonly<Record<string, string>>;
  readonly op: 'remember' | 'forget';
  readonly input: unknown;
}): unknown {
  const db = openAttuneDbAt(params.dbPath);
  try {
    const txDb = nodeSqliteTransactionAdapter(db);
    const runMutation = <T>(work: () => T): T =>
      runRetryableWriteTransaction(
        txDb,
        work,
        { label: 'serve-attune' },
        { retryOnBeginBusy: true, budgetMs: 5000, retryDelayMs: 100, maxAttempts: 10 },
      );

    runMutation(() => probeAttuneMemoryLayer(db));

    if (params.op === 'remember') {
      const rec = (params.input && typeof params.input === 'object' ? params.input : {}) as {
        path?: unknown;
        session_id?: unknown;
        message_start?: unknown;
        message_end?: unknown;
        summary?: unknown;
        project?: unknown;
        anchors?: unknown;
      };
      const memoryPath = typeof rec.path === 'string' ? rec.path.trim() : '';
      const summary = typeof rec.summary === 'string' ? rec.summary.trim() : '';
      if (!memoryPath || !summary) {
        throw new Error('remember() requires path and summary');
      }
      if (CJK_TEXT_RE.test(summary)) {
        throw new Error(
          'remember() summary must be written in English; translate user-language terms before using the memory layer',
        );
      }
      const normalizedAnchors = normalizeAttuneAnchors(rec.anchors);

      // Resolve session metadata (checking `<authenticatedMachineId>@<session_id>` first for remote sessions).
      const rawSid = typeof rec.session_id === 'string' && rec.session_id.trim() ? rec.session_id.trim() : null;
      let resolvedSessionRow: { id?: unknown; project?: unknown; project_path?: unknown } | undefined;
      if (rawSid) {
        if (params.authenticatedMachineId !== params.serverMachineId && !rawSid.startsWith(`${params.authenticatedMachineId}@`)) {
          resolvedSessionRow = db
            .prepare('SELECT id, project, project_path FROM sessions WHERE id = ?')
            .get(`${params.authenticatedMachineId}@${rawSid}`);
        }
        if (!resolvedSessionRow) {
          resolvedSessionRow = db
            .prepare('SELECT id, project, project_path FROM sessions WHERE id = ?')
            .get(rawSid);
        }
      }

      const effectiveSessionId =
        typeof resolvedSessionRow?.id === 'string' ? resolvedSessionRow.id : rawSid;
      const sessionProjectPath =
        typeof resolvedSessionRow?.project_path === 'string' && resolvedSessionRow.project_path
          ? resolvedSessionRow.project_path
          : null;
      const effectiveProject =
        (typeof rec.project === 'string' && rec.project.trim() ? rec.project.trim() : null)
        ?? (typeof resolvedSessionRow?.project === 'string' && resolvedSessionRow.project
          ? resolvedSessionRow.project
          : null);

      const resolveMsgAnchor = (rawUuid: unknown): string | null => {
        if (typeof rawUuid !== 'string' || !rawUuid.trim()) return null;
        const trimmed = rawUuid.trim();
        if (effectiveSessionId && !trimmed.startsWith(`${effectiveSessionId}:`)) {
          const scopedCandidate = `${effectiveSessionId}:${trimmed}`;
          const existsScoped = db
            .prepare('SELECT 1 FROM messages WHERE session_id = ? AND uuid = ?')
            .get(effectiveSessionId, scopedCandidate);
          if (existsScoped) return scopedCandidate;
        }
        return trimmed;
      };
      const messageStart = resolveMsgAnchor(rec.message_start);
      const messageEnd = resolveMsgAnchor(rec.message_end);

      const bundledContent = resolveClientFileContent(
        memoryPath,
        sessionProjectPath,
        params.clientCwd,
        params.clientFiles,
      );

      let id = `mem-${randomUUID()}`;
      let storedPath: string;
      if (bundledContent !== null) {
        storedPath = writeHostedMemoryMarkdown({
          dataDir: params.dataDir,
          machineId: params.authenticatedMachineId,
          projectSlug: effectiveProject,
          memoryId: id,
          content: bundledContent,
        });
      } else {
        const existingServerFile = resolveExistingServerMemoryFile(
          memoryPath,
          params.dataDir,
          params.authenticatedMachineId,
          params.serverMachineId,
          params.role,
          sessionProjectPath,
          params.clientCwd,
        );
        if (!existingServerFile) {
          throw new Error(`remember() memory file does not exist: ${memoryPath}`);
        }
        storedPath = existingServerFile;
      }

      const created_at = new Date().toISOString();
      runMutation(() => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            db.prepare(
              'INSERT INTO memories (id, session_id, project, message_start, message_end, path, anchors, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            ).run(
              id,
              effectiveSessionId,
              effectiveProject,
              messageStart,
              messageEnd,
              storedPath,
              normalizedAnchors,
              summary,
              created_at,
            );
            return;
          } catch (err) {
            const errcode = (err as { errcode?: unknown })?.errcode;
            if (attempt < 2 && errcode === SQLITE_CONSTRAINT_PRIMARYKEY) {
              id = `mem-${randomUUID()}`;
              if (bundledContent !== null) {
                storedPath = writeHostedMemoryMarkdown({
                  dataDir: params.dataDir,
                  machineId: params.authenticatedMachineId,
                  projectSlug: effectiveProject,
                  memoryId: id,
                  content: bundledContent,
                });
              }
              continue;
            }
            throw err;
          }
        }
      });

      return {
        id,
        path: storedPath,
        project: effectiveProject,
        anchors: normalizedAnchors,
        created_at,
      };
    }

    // op === 'forget'
    const rec = (params.input && typeof params.input === 'object' ? params.input : {}) as {
      id?: unknown;
      reason?: unknown;
    };
    const targetId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const deletionReason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
    if (!targetId || !deletionReason) {
      throw new Error('forget() requires id and reason');
    }

    return runMutation(() => {
      const row = db
        .prepare('SELECT id, path, deleted_at, deleted_reason FROM memories WHERE id = ?')
        .get(targetId);
      if (!row) {
        throw new Error(`forget() memory not found: ${targetId}`);
      }
      if (params.role === 'ingest-only') {
        const ownPrefix = resolve(params.dataDir, 'memories', params.authenticatedMachineId);
        const rowPath = typeof row.path === 'string' ? resolve(row.path) : '';
        const rel = relative(ownPrefix, rowPath);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
          throw new Error(`forget() permission denied for ingest-only device on memory "${targetId}"`);
        }
      }
      if (row.deleted_at) {
        return {
          id: targetId,
          deleted_at: row.deleted_at,
          deleted_reason: row.deleted_reason,
          already_deleted: true,
        };
      }
      const deleted_at = new Date().toISOString();
      db.prepare('UPDATE memories SET deleted_at = ?, deleted_reason = ? WHERE id = ?').run(
        deleted_at,
        deletionReason,
        targetId,
      );
      return { id: targetId, deleted_at, deleted_reason: deletionReason };
    });
  } finally {
    db.close();
  }
}

export async function startObeliskServer(
  options: StartObeliskServerOptions = {},
): Promise<RunningObeliskServer> {
  const paths = resolveObeliskPaths();
  const dataDir = resolve(options.dataDir ?? paths.dataDir);
  const settingsPath = resolve(options.settingsPath ?? join(dataDir, 'settings.json'));
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const blobsDir = join(dataDir, 'blobs');
  const lockPath = join(dataDir, 'server.lock.json');
  const version = options.version ?? readPackageVersion();

  const serverMachine = options.machineName
    ? updateMachineName(options.machineName, { dataDir })
    : loadOrCreateMachineIdentity({ dataDir });

  const existingCfg = readServerAuthConfig(dataDir);
  const requestedHost = options.tailscale
    ? discoverTailscaleHost()
    : (options.host ?? existingCfg?.default_host ?? DEFAULT_SERVE_HOST);
  const { normalizedHost } = assertLayer1BindHost(requestedHost);
  const requestedPort =
    options.port !== undefined
      ? options.port
      : (existingCfg?.default_port ?? DEFAULT_SERVE_PORT);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new RangeError(`Invalid --port "${String(requestedPort)}"; expected integer 0..65535`);
  }

  const queryConcurrency = parseQueryConcurrency(
    options.queryConcurrency ?? existingCfg?.query_concurrency,
  );
  const queryTimeoutSec = parseQueryTimeoutSec(
    options.queryTimeoutSec ?? existingCfg?.query_timeout_sec,
  );
  const disableRemoteQuery =
    options.disableRemoteQuery ?? existingCfg?.disable_remote_query ?? false;
  const localWatch = options.localWatch ?? existingCfg?.local_watch ?? true;

  const { config: initialAuthConfig, issuedToken } = ensureServerAuthConfig({
    dataDir,
    ...(options.explicitToken !== undefined ? { explicitToken: options.explicitToken } : {}),
    ...(options.rotateToken ? { rotateToken: true } : {}),
    defaults: {
      default_host: normalizedHost,
      ...(requestedPort > 0 ? { default_port: requestedPort } : {}),
      query_concurrency: queryConcurrency,
      query_timeout_sec: queryTimeoutSec,
      disable_remote_query: disableRemoteQuery,
      local_watch: localWatch,
    },
  });

  const instanceId = `srv_${randomBytes(12).toString('hex')}`;
  const localAdminToken = randomBytes(32).toString('base64url');
  const localAdminBuf = Buffer.from(localAdminToken, 'utf8');

  const getLatestAuthConfig = (): ServerAuthConfig =>
    readServerAuthConfig(dataDir) ?? initialAuthConfig;

  const isLocalAdminRequest = (req: IncomingMessage): boolean => {
    const hdr = req.headers['x-obelisk-local-admin'];
    if (typeof hdr !== 'string') return false;
    const candidate = Buffer.from(hdr, 'utf8');
    if (candidate.length !== localAdminBuf.length) return false;
    return timingSafeEqual(candidate, localAdminBuf);
  };

  let writer: ServeWriterClient | null = null;
  let queryPool: QueryPool | null = null;
  let watchRunner: WatchRunner | null = null;
  let httpServer: Server | null = null;
  let closed = false;

  const closeResources = async () => {
    if (closed) return;
    closed = true;
    try {
      const currentLock = readServerLockRecord(dataDir);
      if (currentLock?.instance_id === instanceId) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Best-effort lock cleanup.
    }
    if (httpServer) {
      const srvToClose = httpServer;
      httpServer = null;
      await new Promise<void>((resolveClose) => {
        srvToClose.close(() => resolveClose());
        srvToClose.closeAllConnections?.();
      });
    }
    if (watchRunner) {
      const wr = watchRunner;
      watchRunner = null;
      await wr.stop();
    }
    if (queryPool) {
      const qp = queryPool;
      queryPool = null;
      await qp.close();
    }
    if (writer) {
      const w = writer;
      writer = null;
      await w.close();
    }
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setSecurityHeaders(res);
    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      rejectBeforeBody(req, res, 405, { error: 'CORS preflight is disabled' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://obelisk.local');
    const pathname = url.pathname;

    // 1. Header-first authentication BEFORE reading a single body byte!
    const authCfg = getLatestAuthConfig();
    const isAdmin = isLocalAdminRequest(req);

    if (isAdmin && method === 'POST' && pathname === '/v1/admin/shutdown') {
      sendJson(res, 200, { ok: true, shutting_down: true });
      setImmediate(() => {
        void closeResources();
      });
      return;
    }

    const validBearer = isAdmin || verifyLayer1BearerToken(authCfg, req.headers.authorization);
    if (!validBearer) {
      rejectBeforeBody(req, res, 401, { error: 'Unauthorized', code: 'invalid_bearer_token' });
      return;
    }

    // Extract optional / required machine headers.
    const hdrMachineId =
      typeof req.headers['x-obelisk-machine-id'] === 'string'
        ? req.headers['x-obelisk-machine-id'].trim()
        : undefined;
    const hdrMachineSecret =
      typeof req.headers['x-obelisk-machine-secret'] === 'string'
        ? req.headers['x-obelisk-machine-secret'].trim()
        : undefined;

    // 2. Device registration endpoint (authenticated by Layer 1 Bearer token).
    if (method === 'POST' && pathname === '/v1/machines/register') {
      const body = await readBoundedJson<{
        machine_id?: unknown;
        machine_secret?: unknown;
        machine_name?: unknown;
      }>(req, MAX_SMALL_JSON_BODY_BYTES);
      const outcome = registerLayer1Machine({
        dataDir,
        machineId: typeof body.machine_id === 'string' ? body.machine_id : '',
        machineSecret: typeof body.machine_secret === 'string' ? body.machine_secret : '',
        ...(typeof body.machine_name === 'string' ? { machineName: body.machine_name } : {}),
      });
      if (!outcome.ok) {
        sendJson(res, outcome.status, { error: outcome.message, code: outcome.code });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        machine: outcome.machine,
        server_machine_id: serverMachine.machine_id,
        server_machine_name: serverMachine.machine_name,
      });
      return;
    }

    // Verify machine headers when provided or required.
    let authenticatedMachineId = serverMachine.machine_id;
    let authenticatedMachineName = serverMachine.machine_name;
    let role: RegisteredMachineRole = 'full';

    const requiresRegisteredMachine =
      pathname.startsWith('/v1/blobs/')
      || pathname === '/v1/sync/push'
      || pathname === '/v1/rpc/attune'
      || pathname === '/v1/rpc/trace-import';

    if (requiresRegisteredMachine || hdrMachineId !== undefined) {
      const check = verifyRegisteredMachineSecret(authCfg, hdrMachineId, hdrMachineSecret);
      if (!check.ok) {
        rejectBeforeBody(req, res, check.status, { error: check.message, code: check.code });
        return;
      }
      authenticatedMachineId = check.machine.machine_id;
      authenticatedMachineName = check.machine.machine_name;
      role = check.machine.role;
    }

    // 3. GET /v1/health
    if (method === 'GET' && pathname === '/v1/health') {
      let sessionCount = 0;
      if (existsSync(dbPath)) {
        const readDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          readDb.exec('PRAGMA busy_timeout=250');
          const row = readDb.prepare('SELECT COUNT(*) AS c FROM sessions').get();
          sessionCount = Number(row?.c ?? 0);
        } catch {
          sessionCount = 0;
        } finally {
          readDb.close();
        }
      }
      const codecs = preferredUsfCodec() === 'zstd' ? ['zstd', 'deflate'] : ['deflate'];
      sendJson(res, 200, {
        ok: true,
        version,
        instance_id: instanceId,
        server_machine_id: serverMachine.machine_id,
        server_machine_name: serverMachine.machine_name,
        security_mode: 'private',
        role,
        codecs,
        session_count: sessionCount,
        disable_remote_query: disableRemoteQuery,
      });
      return;
    }

    // 4. HEAD | PUT /v1/blobs/:sha256 (64 KiB streaming CAS)
    if (pathname.startsWith('/v1/blobs/')) {
      const sha256 = pathname.slice('/v1/blobs/'.length);
      if (!isValidSha256Hex(sha256)) {
        rejectBeforeBody(req, res, 400, {
          error: `Invalid CAS blob SHA-256 "${sha256}"`,
          code: 'invalid_blob_sha256',
        });
        return;
      }
      if (method === 'HEAD') {
        const hit = hasCasBlob(blobsDir, sha256);
        setSecurityHeaders(res);
        if (!hit) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader('Content-Length', String(hit.bytes));
        res.setHeader('X-Obelisk-Blob-Codec', hit.codec);
        res.statusCode = 200;
        res.end();
        return;
      }
      if (method === 'PUT') {
        const rawCodec = req.headers['x-obelisk-blob-codec'];
        const explicitCodec: UsfCompressionCodec | undefined =
          rawCodec === 'zstd' || rawCodec === 'deflate' ? rawCodec : undefined;
        try {
          const record = await writeCasBlobFromStream({
            blobsDir,
            expectedSha256: sha256,
            ...(explicitCodec ? { codec: explicitCodec } : {}),
            stream: req,
          });
          sendJson(res, 200, {
            ok: true,
            sha256: record.sha256,
            bytes: record.bytes,
            codec: record.codec,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = /exceeded maximum size/i.test(message) ? 413 : 400;
          sendJson(res, status, { error: message, code: 'cas_upload_failed' });
        }
        return;
      }
    }

    // 5. POST /v1/sync/push (Backpressure semaphore + zero-copy ArrayBuffer transfer to Writer Worker)
    if (method === 'POST' && pathname === '/v1/sync/push') {
      const rawEnc = (req.headers['content-encoding'] ?? 'identity').toLowerCase().trim();
      if (rawEnc !== 'identity' && rawEnc !== 'deflate' && rawEnc !== 'zstd') {
        rejectBeforeBody(req, res, 415, {
          error: `Unsupported Content-Encoding "${rawEnc}"; expected zstd, deflate, or identity`,
        });
        return;
      }
      const encoding = rawEnc as SyncWireEncoding;
      const maxWireBytes =
        encoding === 'identity'
          ? MAX_SYNC_PUSH_DECOMPRESSED_BYTES
          : MAX_SYNC_INFLIGHT_COMPRESSED_BYTES;
      const contentLenHeader = Number(req.headers['content-length'] ?? 0);
      if (Number.isFinite(contentLenHeader) && contentLenHeader > maxWireBytes) {
        rejectBeforeBody(req, res, 413, {
          error: `Sync push wire body (${contentLenHeader} bytes) exceeds ${maxWireBytes} bytes limit`,
        });
        return;
      }

      const estimatedSemaphoreBytes =
        Number.isFinite(contentLenHeader) && contentLenHeader > 0
          ? Math.min(contentLenHeader, writer!.pushSemaphore.maxBytes)
          : 64 * 1024;
      const releaseSemaphore = await writer!.pushSemaphore.acquire(estimatedSemaphoreBytes);
      try {
        const wireBuf = await readBoundedBytes(req, maxWireBytes);
        const ab = new ArrayBuffer(wireBuf.byteLength);
        new Uint8Array(ab).set(wireBuf);
        const pushResult = await writer!.submitPush({
          payloadBuffer: ab,
          encoding,
          authenticatedMachineId,
          authenticatedMachineName,
        });
        sendJson(res, 200, pushResult);
      } finally {
        releaseSemaphore();
      }
      return;
    }

    // 6. POST /v1/rpc/search (Read-only WAL snapshot; requires role === 'full')
    if (method === 'POST' && pathname === '/v1/rpc/search') {
      if (role !== 'full') {
        rejectBeforeBody(req, res, 403, {
          error: 'Search RPC requires full device role',
          code: 'insufficient_role',
        });
        return;
      }
      const body = await readBoundedJson<{
        text?: unknown;
        opts?: Record<string, unknown>;
        invocationNonce?: string | readonly (string | { value: string; strict?: boolean })[];
      }>(req, MAX_SMALL_JSON_BODY_BYTES);
      if (typeof body.text !== 'string' || !body.text.trim()) {
        sendJson(res, 400, { error: '--search requires text' });
        return;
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
      const readDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        readDb.exec('PRAGMA busy_timeout=250');
        const invokingSessionId = resolveInvokingSessionId(readDb, body.invocationNonce);
        const hits = createQueryApi(readDb, {
          providerRegistry: registry,
          invokingSessionId,
        }).search(body.text, body.opts ?? {});
        sendJson(res, 200, hits);
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        sendJson(res, 400, { error: e.message, stack: e.stack });
      } finally {
        readDb.close();
      }
      return;
    }

    // 7. POST /v1/rpc/query (Read-only child-process pool; requires role === 'full' & !disableRemoteQuery)
    if (method === 'POST' && pathname === '/v1/rpc/query') {
      if (disableRemoteQuery) {
        rejectBeforeBody(req, res, 403, {
          error: 'Remote query execution is disabled on this server (--disable-remote-query)',
          code: 'remote_query_disabled',
        });
        return;
      }
      if (role !== 'full') {
        rejectBeforeBody(req, res, 403, {
          error: 'Query RPC requires full device role',
          code: 'insufficient_role',
        });
        return;
      }
      const body = await readBoundedJson<{
        script?: unknown;
        cwd?: unknown;
        invocationNonce?: string | readonly (string | { value: string; strict?: boolean })[];
      }>(req, MAX_QUERY_SCRIPT_BYTES + 32 * 1024);
      if (typeof body.script !== 'string') {
        sendJson(res, 400, { error: 'Query RPC requires a "script" string' });
        return;
      }
      if (Buffer.byteLength(body.script, 'utf8') > MAX_QUERY_SCRIPT_BYTES) {
        sendJson(res, 413, {
          error: `Query script exceeds ${MAX_QUERY_SCRIPT_BYTES} bytes limit`,
        });
        return;
      }
      try {
        const result = await queryPool!.runQuery({
          script: body.script,
          ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
          ...(body.invocationNonce !== undefined ? { invocationNonce: body.invocationNonce } : {}),
        });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        const stack = err instanceof QueryExecutionError && err.remoteStack ? err.remoteStack : e.stack;
        sendJson(res, 400, { error: e.message, stack });
      }
      return;
    }

    // 8. POST /v1/rpc/attune (Server-side ScriptRunner + hosted memories/<machine_id>/<project>/<id>.md)
    if (method === 'POST' && pathname === '/v1/rpc/attune') {
      const body = await readBoundedJson<{
        script?: unknown;
        cwd?: unknown;
        client_files?: unknown;
      }>(req, MAX_ATTUNE_BODY_BYTES);
      if (typeof body.script !== 'string') {
        sendJson(res, 400, { error: 'Attune RPC requires a "script" string' });
        return;
      }
      if (Buffer.byteLength(body.script, 'utf8') > MAX_QUERY_SCRIPT_BYTES) {
        sendJson(res, 413, { error: `Attune script exceeds ${MAX_QUERY_SCRIPT_BYTES} bytes limit` });
        return;
      }
      const clientFiles: Record<string, string> = {};
      if (body.client_files !== undefined) {
        if (!body.client_files || typeof body.client_files !== 'object' || Array.isArray(body.client_files)) {
          sendJson(res, 400, { error: 'client_files must be an object mapping file paths to UTF-8 Markdown' });
          return;
        }
        for (const [k, v] of Object.entries(body.client_files)) {
          if (typeof v !== 'string') {
            sendJson(res, 400, { error: `client_files["${k}"] must be a UTF-8 string` });
            return;
          }
          if (Buffer.byteLength(v, 'utf8') > MAX_CLIENT_MEMORY_FILE_BYTES) {
            sendJson(res, 413, {
              error: `Memory file "${k}" exceeds 1 MiB limit (${MAX_CLIENT_MEMORY_FILE_BYTES} bytes)`,
            });
            return;
          }
          clientFiles[k] = v;
        }
      }

      try {
        const result = await queryPool!.runAttune({
          script: body.script,
          onMutation: ({ op, input }) =>
            executeServerAttuneMutation({
              dbPath,
              dataDir,
              authenticatedMachineId,
              serverMachineId: serverMachine.machine_id,
              role,
              ...(typeof body.cwd === 'string' ? { clientCwd: body.cwd } : {}),
              clientFiles,
              op,
              input,
            }),
        });
        sendJson(res, 200, { ok: true, result });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        const stack = err instanceof QueryExecutionError && err.remoteStack ? err.remoteStack : e.stack;
        sendJson(res, 400, { error: e.message, stack });
      }
      return;
    }

    // 9. POST /v1/rpc/trace-export (Streaming 1-session-per-line NDJSON; requires role === 'full')
    if (method === 'POST' && pathname === '/v1/rpc/trace-export') {
      if (role !== 'full') {
        rejectBeforeBody(req, res, 403, {
          error: 'Trace export RPC requires full device role',
          code: 'insufficient_role',
        });
        return;
      }
      const body = await readBoundedJson<{
        filter?: TraceSessionFilter;
        allowUnavailable?: boolean;
      }>(req, MAX_SMALL_JSON_BODY_BYTES);
      const filter = body.filter ?? {};

      const settingsRead = readPersistedProviderSettings(settingsPath);
      const { registry } = createConfiguredBuiltinProviderRuntime(
        settingsRead.ok ? settingsRead.settings : {},
        {
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        },
      );

      const readDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        readDb.exec('PRAGMA busy_timeout=250');
        const selected = selectIndexedSessions(readDb, filter);
        setSecurityHeaders(res);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.statusCode = 200;

        for (const sessionRow of selected) {
          if (res.destroyed) break;
          const envelopes = exportIndexedSessionsAsUsf(readDb, [sessionRow], {
            providerRegistry: registry,
            ...(body.allowUnavailable
              ? {
                  onUnavailable: () => {},
                }
              : {}),
          });
          for (const env of envelopes) {
            const line = `${JSON.stringify(env)}\n`;
            if (!res.write(line)) {
              await new Promise<void>((resolveDrain) => res.once('drain', resolveDrain));
            }
          }
        }
        res.end();
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        if (!res.headersSent) {
          sendJson(res, 400, { error: e.message, stack: e.stack });
        } else {
          res.destroy(e);
        }
      } finally {
        readDb.close();
      }
      return;
    }

    // 10. POST /v1/rpc/trace-import
    if (method === 'POST' && pathname === '/v1/rpc/trace-import') {
      const body = await readBoundedJson<{
        envelopes?: unknown;
        text?: unknown;
        format?: unknown;
        filenameHint?: unknown;
        machineId?: unknown;
        machineName?: unknown;
      }>(req, MAX_TRACE_IMPORT_BODY_BYTES);

      let envelopes: UsfEnvelope[];
      let detectedFormat = 'usf';
      let warnings: string[] = [];
      let droppedFields: string[] = [];

      if (Array.isArray(body.envelopes)) {
        envelopes = body.envelopes as UsfEnvelope[];
        if (typeof body.format === 'string') detectedFormat = body.format;
      } else if (typeof body.text === 'string') {
        const fmt =
          typeof body.format === 'string'
            ? parseTraceInputFormatFlag(body.format, '--from')
            : 'auto';
        if (fmt !== 'auto' && fmt !== 'usf' && fmt !== 'atif' && fmt !== 'sts') {
          sendJson(res, 400, {
            error: `Standalone provider format "${fmt}" must be parsed to USF envelopes before RPC upload`,
          });
          return;
        }
        const parsed = parseTraceText(body.text, {
          ...(fmt !== 'auto' ? { format: fmt } : {}),
          ...(typeof body.filenameHint === 'string' ? { filenameHint: body.filenameHint } : {}),
        });
        envelopes = parsed.envelopes;
        detectedFormat = parsed.report.format;
        warnings = parsed.report.warnings;
        droppedFields = parsed.report.droppedFields;
      } else {
        sendJson(res, 400, {
          error: 'trace-import requires an "envelopes" array or serialized trace "text"',
        });
        return;
      }

      const overrideMachineId =
        role === 'full' && typeof body.machineId === 'string' && body.machineId.trim()
          ? body.machineId.trim()
          : undefined;
      const overrideMachineName =
        typeof body.machineName === 'string' && body.machineName.trim()
          ? body.machineName.trim()
          : undefined;

      const prepared = envelopes.map((env) => ({
        ...env,
        origin: {
          machine_id:
            role === 'ingest-only'
              ? authenticatedMachineId
              : (overrideMachineId ?? env.origin?.machine_id ?? 'imported'),
          ...(overrideMachineName ?? env.origin?.machine_name
            ? { machine_name: overrideMachineName ?? env.origin?.machine_name }
            : {}),
          ...(env.origin?.source_ref ? { source_ref: env.origin.source_ref } : {}),
        },
      }));

      const committed = await writer!.importTraces({
        envelopes: prepared,
        authenticatedMachineId:
          role === 'ingest-only'
            ? authenticatedMachineId
            : (overrideMachineId ?? 'imported'),
        authenticatedMachineName: overrideMachineName ?? authenticatedMachineName,
        scopeRemote: role === 'ingest-only',
      });

      sendJson(res, 200, {
        ...committed,
        format: detectedFormat,
        warnings,
        droppedFields,
      });
      return;
    }

    rejectBeforeBody(req, res, 404, { error: `Unknown endpoint ${method} ${pathname}` });
  };

  try {
    writer = createServeWriterClient({
      dataDir,
      dbPath,
      settingsPath,
      serverMachine: {
        machineId: serverMachine.machine_id,
        machineName: serverMachine.machine_name,
      },
    });
    // Ensure `obelisk.sqlite` schema + initial `__serve_heartbeat__` exist before opening port.
    await writer.writeHeartbeat();

    queryPool = createQueryPool({
      dbPath,
      settingsPath,
      concurrency: queryConcurrency,
      totalTimeoutMs: queryTimeoutSec * 1000,
      ...(options.queryStepTimeoutMs !== undefined
        ? { stepTimeoutMs: options.queryStepTimeoutMs }
        : {}),
    });

    httpServer = createServer((req, res) => {
      void handleRequest(req, res).catch((err) => {
        const status =
          typeof (err as { statusCode?: unknown } | null)?.statusCode === 'number'
            ? ((err as { statusCode: number }).statusCode)
            : 500;
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, status, { error: message });
        } else {
          res.destroy();
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: NodeJS.ErrnoException) => {
        httpServer?.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        httpServer?.off('error', onError);
        resolveListen();
      };
      httpServer!.once('error', onError);
      httpServer!.once('listening', onListening);
      httpServer!.listen(requestedPort, normalizedHost);
    }).catch(async (err: NodeJS.ErrnoException) => {
      if (err?.code === 'EADDRINUSE') {
        const active = await probeActiveServerForDataDir(dataDir);
        if (active && active.lock.port === requestedPort) {
          throw new ObeliskServerAlreadyRunningError(active.lock);
        }
        throw new Error(
          `Port ${normalizedHost}:${requestedPort} is already in use by another process; Obelisk never silently shifts ports. Stop the conflicting process or run "obelisk serve --port <port>"`,
          { cause: err },
        );
      }
      throw err;
    });

    const addressInfo = httpServer.address();
    const actualPort =
      addressInfo && typeof addressInfo === 'object' ? addressInfo.port : requestedPort;
    const baseUrl = `http://${formatHttpOriginHost(normalizedHost)}:${actualPort}`;

    const lockRecord: ServerLockRecord = {
      pid: process.pid,
      instance_id: instanceId,
      host: normalizedHost,
      port: actualPort,
      base_url: baseUrl,
      started_at: new Date().toISOString(),
      version,
      local_admin_token: localAdminToken,
      server_machine_id: serverMachine.machine_id,
    };
    writeLockAtomic(lockPath, lockRecord);

    if (localWatch) {
      const settingsRead = readPersistedProviderSettings(settingsPath);
      const { roots, registry } = createConfiguredBuiltinProviderRuntime(
        settingsRead.ok ? settingsRead.settings : {},
        {
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        },
      );
      const watchTargets = registry
        .list()
        .filter((provider) => !provider.retired)
        .flatMap((provider) => {
          const root = roots[provider.name] ?? provider.descriptor.defaultRoot;
          return root ? provider.watchTargets(root) : [];
        });

      watchRunner = createWatchRunner({
        watchTargets,
        canRun: () => !isDesktopAppHeartbeatFresh(dbPath),
        writeHeartbeat: () => writer?.writeHeartbeat(),
        runBatch: ({ changedPaths }) =>
          writer
            ? writer.runLocalIndex(changedPaths ? { changedPaths } : {})
            : { deferred: true },
      });
      watchRunner.start({ buildOnStart: true });
    }

    const tokenDisplay = issuedToken ?? '<your-server-token>';
    const onboardingCommand = `obelisk remote set ${baseUrl} --token ${tokenDisplay}`;

    return {
      instanceId,
      host: normalizedHost,
      port: actualPort,
      baseUrl,
      dataDir,
      dbPath,
      issuedToken,
      tokenHint: initialAuthConfig.token_hint,
      serverMachine,
      onboardingCommand,
      close: closeResources,
    };
  } catch (err) {
    await closeResources();
    throw err;
  }
}
