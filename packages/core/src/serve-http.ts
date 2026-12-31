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

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  hasCasBlob,
  isValidSha256Hex,
  MAX_CLIENT_MEMORY_FILE_BYTES,
  writeCasBlobFromStream,
} from './cas-blobs.ts';
import { resolveInvokingSessionId } from './core.ts';
import { isDesktopAppHeartbeatFresh } from './indexer.ts';
import {
  isValidMachineId,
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
import { preferredUsfCodec, type UsfCompressionCodec } from './usf-codec.ts';
import {
  TraceInputError,
  validateUsfOriginParent,
  type UsfEnvelope,
  type UsfOriginParent,
} from './usf-model.ts';
import { createWatchRunner, type WatchRunner } from './watch-runner.ts';

export const DEFAULT_SERVE_HOST = '127.0.0.1';
export const DEFAULT_SERVE_PORT = 7432;
const MAX_QUERY_SCRIPT_BYTES = 256 * 1024;
const MAX_ATTUNE_BODY_BYTES = 10 * 1024 * 1024;
const MAX_TRACE_IMPORT_BODY_BYTES = 64 * 1024 * 1024;
const MAX_SMALL_JSON_BODY_BYTES = 64 * 1024;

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
  readonly prewarmQueryPool?: boolean;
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
  return '1.0.0-rc.1';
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

function waitForDrainOrClose(res: ServerResponse): Promise<boolean> {
  if (res.destroyed || res.writableEnded) return Promise.resolve(false);
  return new Promise<boolean>((resolveWait) => {
    const onDrain = () => {
      cleanup();
      resolveWait(!res.destroyed && !res.writableEnded);
    };
    const onEnd = () => {
      cleanup();
      resolveWait(false);
    };
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onEnd);
      res.off('error', onEnd);
    };
    res.once('drain', onDrain);
    res.once('close', onEnd);
    res.once('error', onEnd);
  });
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
    serverMachine: {
      machineId: serverMachine.machine_id,
      machineSecret: serverMachine.machine_secret,
      machineName: serverMachine.machine_name,
    },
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
            writer!.executeAttuneOp({
              authenticatedMachineId,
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

        // Identify which selected rows are already self-contained (`usf_sessions.turns_stored = 1`)
        // vs local external sessions so external provider discovery runs at most ONCE (`O(N)`),
        // while self-contained sessions stream one-by-one in `O(1)` memory!
        const selfContainedIds = new Set<string>(
          readDb
            .prepare('SELECT session_id FROM usf_sessions WHERE turns_stored = 1')
            .all()
            .map((r) => String(r.session_id)),
        );
        const externalRows = selected.filter((r) => !selfContainedIds.has(r.id));
        const preloadedExternal =
          externalRows.length > 0
            ? new Map(
                exportIndexedSessionsAsUsf(readDb, externalRows, {
                  providerRegistry: registry,
                  ...(body.allowUnavailable ? { onUnavailable: () => {} } : {}),
                }).map((env) => [env.session.id, env]),
              )
            : null;

        setSecurityHeaders(res);
        res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        res.statusCode = 200;

        outer: for (const sessionRow of selected) {
          if (res.destroyed || res.writableEnded) break;
          const envelopes = selfContainedIds.has(sessionRow.id)
            ? exportIndexedSessionsAsUsf(readDb, [sessionRow], {
                providerRegistry: registry,
                ...(body.allowUnavailable ? { onUnavailable: () => {} } : {}),
              })
            : preloadedExternal?.has(sessionRow.id)
              ? [preloadedExternal.get(sessionRow.id)!]
              : [];
          for (const env of envelopes) {
            if (res.destroyed || res.writableEnded) break outer;
            const line = `${JSON.stringify(env)}\n`;
            if (!res.write(line)) {
              const okToContinue = await waitForDrainOrClose(res);
              if (!okToContinue) break outer;
            }
          }
        }
        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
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
        let fmt: ReturnType<typeof parseTraceInputFormatFlag>;
        try {
          fmt =
            typeof body.format === 'string'
              ? parseTraceInputFormatFlag(body.format, '--from')
              : 'auto';
        } catch (err) {
          if (err instanceof TraceInputError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }
        if (fmt !== 'auto' && fmt !== 'usf' && fmt !== 'atif' && fmt !== 'sts') {
          sendJson(res, 400, {
            error: `Standalone provider format "${fmt}" must be parsed to USF envelopes before RPC upload`,
          });
          return;
        }
        try {
          const parsed = parseTraceText(body.text, {
            ...(fmt !== 'auto' ? { format: fmt } : {}),
            ...(typeof body.filenameHint === 'string' ? { filenameHint: body.filenameHint } : {}),
          });
          envelopes = parsed.envelopes;
          detectedFormat = parsed.report.format;
          warnings = parsed.report.warnings;
          droppedFields = parsed.report.droppedFields;
        } catch (err) {
          if (err instanceof TraceInputError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          throw err;
        }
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

      const isForgedMachineId = (candidate: string | undefined): boolean => {
        if (!candidate) return false;
        if (
          candidate === serverMachine.machine_id
          && authenticatedMachineId !== serverMachine.machine_id
        ) {
          return true;
        }
        if (isValidMachineId(candidate) && candidate !== authenticatedMachineId) {
          return true;
        }
        return false;
      };

      const validatedParents: (UsfOriginParent | undefined)[] = [];
      for (let i = 0; i < envelopes.length; i++) {
        const env = envelopes[i];
        if (!env || typeof env !== 'object' || Array.isArray(env)) {
          sendJson(res, 400, {
            error: `Invalid trace-import envelopes[${i}]: must be an object`,
          });
          return;
        }
        let validatedParent: UsfOriginParent | undefined;
        if (env.origin !== undefined) {
          if (!env.origin || typeof env.origin !== 'object' || Array.isArray(env.origin)) {
            sendJson(res, 400, {
              error: `Invalid trace-import envelopes[${i}].origin: must be an object`,
            });
            return;
          }
          if (Object.hasOwn(env.origin, 'parent') && env.origin.parent !== undefined) {
            try {
              validatedParent = validateUsfOriginParent(
                env.origin.parent,
                `envelopes[${i}].origin.parent`,
              );
            } catch (err) {
              sendJson(res, 400, {
                error: err instanceof Error ? err.message : String(err),
              });
              return;
            }
          }
        }
        validatedParents.push(validatedParent);
      }

      if (role === 'full') {
        if (isForgedMachineId(overrideMachineId)) {
          sendJson(res, 403, {
            error: `Cannot claim another machine's machine_id "${overrideMachineId}" during trace-import`,
            code: 'machine_id_forgery',
          });
          return;
        }
        if (!overrideMachineId) {
          for (const env of envelopes) {
            const envMid = env.origin?.machine_id;
            if (isForgedMachineId(envMid)) {
              sendJson(res, 403, {
                error: `Cannot claim another machine's origin.machine_id "${envMid}" during trace-import`,
                code: 'machine_id_forgery',
              });
              return;
            }
          }
        }
      }

      const isRemoteClient = authenticatedMachineId !== serverMachine.machine_id;
      const prepared = envelopes.map((env, idx) => {
        const validatedParent = validatedParents[idx];
        return {
          ...env,
          origin: {
            machine_id:
              role === 'ingest-only' || isRemoteClient
                ? authenticatedMachineId
                : (overrideMachineId ?? env.origin?.machine_id ?? 'imported'),
            ...(overrideMachineName ?? env.origin?.machine_name
              ? { machine_name: overrideMachineName ?? env.origin?.machine_name }
              : {}),
            ...(env.origin?.source_ref ? { source_ref: env.origin.source_ref } : {}),
            ...(validatedParent ? { parent: validatedParent } : {}),
          },
        };
      });

      const committed = await writer!.importTraces({
        envelopes: prepared,
        authenticatedMachineId,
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
      ...(options.prewarmQueryPool === true && !disableRemoteQuery ? { prewarm: true } : {}),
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

      let hasParcel = false;
      try {
        createRequire(import.meta.url).resolve('@parcel/watcher');
        hasParcel = true;
      } catch {
        hasParcel = false;
      }

      watchRunner = createWatchRunner({
        watchTargets,
        ...(!hasParcel ? { reconcileMs: 5_000 } : {}),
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
