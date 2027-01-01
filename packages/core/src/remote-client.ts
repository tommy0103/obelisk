// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Layer 1 HTTP RPC & sync client for `remote-primary` mode.
// Handles machine registration with automatic `409 machine_id_conflict` rotation,
// stateless env-mode lazy registration on `403 machine_not_registered`, streaming
// CAS blob `HEAD`/`PUT`, client-side `.md` pre-bundling for `--attune`, and
// streaming NDJSON `trace-export` consumption.

import { readFileSync, statSync } from 'node:fs';
import { isAbsolute, normalize, resolve } from 'node:path';
import { createContext, runInNewContext } from 'node:vm';

import { MAX_CLIENT_MEMORY_FILE_BYTES } from './cas-blobs.ts';
import {
  loadOrCreateMachineIdentity,
  rotateMachineIdentity,
  updateMachineName,
  type MachineIdentity,
} from './machine-identity.ts';
import { resolveObeliskPaths } from './paths.ts';
import type { ResolvedRemoteTarget } from './remote-config.ts';
import type { RegisteredMachineRecord } from './server-auth.ts';
import {
  encodeSyncPushBody,
  MAX_TRACE_IMPORT_BODY_BYTES,
  type SyncPushRequest,
  type SyncPushResponse,
} from './sync-protocol.ts';
import {
  parseTraceInputSource,
  type TraceImportDbResult,
  type TraceInputFormat,
  type TraceInputTarget,
  type TraceSessionFilter,
} from './trace-io.ts';
import { preferredUsfCodec, type UsfCompressionCodec } from './usf-codec.ts';
import type { UsfEnvelope } from './usf-model.ts';

const MAX_BUNDLED_ATTUNE_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_REMOTE_TRACE_IMPORT_BATCH_BYTES = 16 * 1024 * 1024;

function buildAuthHeaders(
  target: ResolvedRemoteTarget,
  identity?: MachineIdentity,
  extra?: Record<string, string>,
): Record<string, string> {
  return {
    authorization: `Bearer ${target.token}`,
    ...(identity
      ? {
          'x-obelisk-machine-id': identity.machine_id,
          'x-obelisk-machine-secret': identity.machine_secret,
        }
      : {}),
    ...(extra ?? {}),
  };
}

async function fetchWithNetworkErrorContext(
  url: string,
  init: RequestInit,
  remoteUrl: string,
): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const detail =
      err instanceof Error
        ? `${err.message}${
            (err as { cause?: { message?: string; code?: string } }).cause?.code
              ? ` (${(err as { cause: { code: string } }).cause.code})`
              : ''
          }`
        : String(err);
    throw new Error(
      `Obelisk remote server at ${remoteUrl} is unreachable: ${detail}. Pass --local to query the local index instead.`,
      { cause: err },
    );
  }
}

async function parseErrorResponse(res: Response, remoteUrl: string): Promise<{
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
}> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    // Ignore body read error.
  }
  if (text.trim()) {
    try {
      const json = JSON.parse(text) as { error?: unknown; code?: unknown; stack?: unknown };
      if (typeof json?.error === 'string') {
        return {
          message: json.error,
          ...(typeof json.code === 'string' ? { code: json.code } : {}),
          ...(typeof json.stack === 'string' ? { stack: json.stack } : {}),
        };
      }
    } catch {
      // Non-JSON body
    }
  }
  return {
    message: `Remote server at ${remoteUrl} returned HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`,
  };
}

export async function registerRemoteMachine({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  machineName,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly machineName?: string;
}): Promise<{
  readonly identity: MachineIdentity;
  readonly machine: RegisteredMachineRecord;
  readonly serverMachineId: string;
  readonly serverMachineName: string;
}> {
  let identity = machineName
    ? updateMachineName(machineName, { dataDir })
    : loadOrCreateMachineIdentity({ dataDir });

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetchWithNetworkErrorContext(
      `${target.url}/v1/machines/register`,
      {
        method: 'POST',
        headers: buildAuthHeaders(target, undefined, {
          'content-type': 'application/json',
        }),
        body: JSON.stringify({
          machine_id: identity.machine_id,
          machine_secret: identity.machine_secret,
          machine_name: identity.machine_name,
        }),
      },
      target.url,
    );

    if (res.status === 409 && attempt === 0) {
      const parsedErr = await parseErrorResponse(res, target.url);
      if (parsedErr.code === 'machine_id_conflict') {
        identity = rotateMachineIdentity({
          dataDir,
          ...(machineName ? { hostname: machineName } : {}),
        });
        continue;
      }
    }

    if (!res.ok) {
      const parsedErr = await parseErrorResponse(res, target.url);
      throw new Error(parsedErr.message);
    }

    const body = (await res.json()) as {
      machine: RegisteredMachineRecord;
      server_machine_id: string;
      server_machine_name?: string;
    };
    return {
      identity,
      machine: body.machine,
      serverMachineId: body.server_machine_id,
      serverMachineName: body.server_machine_name ?? body.server_machine_id,
    };
  }

  throw new Error(`Unable to register machine with ${target.url}: repeated machine_id collision`);
}

async function fetchAuthenticatedWithLazyRegister(params: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir: string;
  readonly path: string;
  readonly signal?: AbortSignal;
  readonly buildInit: (identity: MachineIdentity) => RequestInit;
}): Promise<Response> {
  let identity = loadOrCreateMachineIdentity({ dataDir: params.dataDir });
  const withSignal = (init: RequestInit): RequestInit =>
    params.signal ? { ...init, signal: params.signal } : init;
  let res = await fetchWithNetworkErrorContext(
    `${params.target.url}${params.path}`,
    withSignal(params.buildInit(identity)),
    params.target.url,
  );
  if (res.status === 403) {
    const cloned = res.clone();
    const errInfo = await parseErrorResponse(cloned, params.target.url);
    if (errInfo.code === 'machine_not_registered') {
      const reg = await registerRemoteMachine({
        target: params.target,
        dataDir: params.dataDir,
      });
      identity = reg.identity;
      res = await fetchWithNetworkErrorContext(
        `${params.target.url}${params.path}`,
        withSignal(params.buildInit(identity)),
        params.target.url,
      );
    }
  }
  return res;
}

export async function remoteHealth({
  target,
  dataDir = resolveObeliskPaths().dataDir,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
}): Promise<Record<string, unknown>> {
  const identity = loadOrCreateMachineIdentity({ dataDir });
  const res = await fetchWithNetworkErrorContext(
    `${target.url}/v1/health`,
    {
      method: 'GET',
      headers: buildAuthHeaders(target),
    },
    target.url,
  );
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throw new Error(errInfo.message);
  }
  const health = (await res.json()) as Record<string, unknown>;
  return { ...health, client_machine_id: identity.machine_id, client_machine_name: identity.machine_name };
}

export async function ensureRemoteCasBlob({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  sha256,
  codec,
  payload,
  signal,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly sha256: string;
  readonly codec: UsfCompressionCodec;
  readonly payload: Uint8Array;
  readonly signal?: AbortSignal;
}): Promise<{ readonly uploaded: boolean }> {
  const headRes = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: `/v1/blobs/${sha256}`,
    ...(signal ? { signal } : {}),
    buildInit: (identity) => ({
      method: 'HEAD',
      headers: buildAuthHeaders(target, identity),
    }),
  });
  if (headRes.status === 200) {
    return { uploaded: false };
  }
  if (headRes.status !== 404) {
    const errInfo = await parseErrorResponse(headRes, target.url);
    throw new Error(errInfo.message);
  }

  const putRes = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: `/v1/blobs/${sha256}`,
    ...(signal ? { signal } : {}),
    buildInit: (identity) => ({
      method: 'PUT',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/octet-stream',
        'x-obelisk-blob-codec': codec,
      }),
      body: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
    }),
  });
  if (!putRes.ok) {
    const errInfo = await parseErrorResponse(putRes, target.url);
    throw new Error(errInfo.message);
  }
  return { uploaded: true };
}

export async function remotePushSync({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  request,
  preferredCodec = preferredUsfCodec(),
  signal,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly request: SyncPushRequest;
  readonly preferredCodec?: UsfCompressionCodec;
  readonly signal?: AbortSignal;
}): Promise<SyncPushResponse> {
  const encoded = encodeSyncPushBody(request, preferredCodec);
  const res = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: '/v1/sync/push',
    ...(signal ? { signal } : {}),
    buildInit: (identity) => ({
      method: 'POST',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/octet-stream',
        'content-encoding': encoded.encoding,
      }),
      body: Buffer.from(encoded.buffer),
    }),
  });
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throw new Error(errInfo.message);
  }
  return (await res.json()) as SyncPushResponse;
}

function throwRemoteRpcError(errInfo: {
  readonly message: string;
  readonly stack?: string;
}): never {
  const err = new Error(errInfo.message);
  if (errInfo.stack) {
    err.stack = errInfo.stack;
  }
  throw err;
}

export async function remoteSearch({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  text,
  opts,
  invocationNonce,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly text: string;
  readonly opts?: Record<string, unknown>;
  readonly invocationNonce?: string | readonly (string | { value: string; strict?: boolean })[];
}): Promise<unknown> {
  const res = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: '/v1/rpc/search',
    buildInit: (identity) => ({
      method: 'POST',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/json',
      }),
      body: JSON.stringify({
        text,
        ...(opts ? { opts } : {}),
        ...(invocationNonce !== undefined ? { invocationNonce } : {}),
      }),
    }),
  });
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throwRemoteRpcError(errInfo);
  }
  return await res.json();
}

export async function remoteQuery({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  script,
  cwd = process.cwd(),
  invocationNonce,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly script: string;
  readonly cwd?: string;
  readonly invocationNonce?: string | readonly (string | { value: string; strict?: boolean })[];
}): Promise<unknown> {
  const res = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: '/v1/rpc/query',
    buildInit: (identity) => ({
      method: 'POST',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/json',
      }),
      body: JSON.stringify({
        script,
        cwd,
        ...(invocationNonce !== undefined ? { invocationNonce } : {}),
      }),
    }),
  });
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throwRemoteRpcError(errInfo);
  }
  const envelope = (await res.json()) as { ok: true; result: unknown };
  return envelope.result;
}

export async function collectClientAttuneFiles(
  script: string,
  cwd = process.cwd(),
): Promise<Record<string, string>> {
  const rememberedPaths = new Set<string>();
  const fallbackPaths = new Set<string>();
  let dryRunCompleted = false;

  // 1. Dry-run VM path probe: execute script against no-op remember/forget stubs to capture dynamic paths.
  try {
    const noop = () => {};
    const probeSandbox = {
      remember: (rec: unknown) => {
        const p = (rec as { path?: unknown } | null)?.path;
        if (typeof p === 'string' && p.trim()) rememberedPaths.add(p.trim());
        return {
          id: 'mem-probe',
          path: typeof p === 'string' ? p : '',
          project: null,
          anchors: null,
          created_at: new Date().toISOString(),
        };
      },
      forget: (rec: unknown) => ({
        id: String((rec as { id?: unknown } | null)?.id ?? 'mem-probe'),
        deleted_at: new Date().toISOString(),
        deleted_reason: String((rec as { reason?: unknown } | null)?.reason ?? 'probe'),
      }),
      JSON,
      Math,
      Array,
      Object,
      Set,
      Map,
      Date,
      RegExp,
      parseInt,
      parseFloat,
      String,
      Number,
      Boolean,
      Error,
      Promise,
      console: { log: noop, info: noop, warn: noop, error: noop, debug: noop },
    };
    const ctx = createContext(probeSandbox);
    await runInNewContext(`(async()=>{\n${script}\n})()`, ctx, { timeout: 1000 });
    dryRunCompleted = true;
  } catch {
    // Only when the dry-run probe aborted early (e.g. control flow depended on real server state),
    // scan explicit `path: "..."` object property literals as a fallback — never arbitrary strings
    // in `summary` or `reason`!
    const propPathRe = /\bpath\s*:\s*(["'`])((?:\\.|(?!\1)[^\\\r\n])+)\1/g;
    for (const match of script.matchAll(propPathRe)) {
      const raw = match[2]?.trim();
      if (raw && raw.length <= 1024) {
        fallbackPaths.add(raw);
      }
    }
  }

  const clientFiles: Record<string, string> = {};
  let totalBytes = 0;

  const tryBundle = (candidate: string, strictSizeError: boolean): void => {
    const resolved = isAbsolute(candidate) ? normalize(candidate) : resolve(cwd, candidate);
    let st;
    try {
      st = statSync(resolved);
    } catch {
      return;
    }
    if (!st.isFile()) return;
    if (st.size > MAX_CLIENT_MEMORY_FILE_BYTES) {
      if (strictSizeError) {
        throw new Error(
          `remember() memory file "${resolved}" (${st.size} bytes) exceeds 1 MiB remote upload limit`,
        );
      }
      return;
    }
    if (totalBytes + st.size > MAX_BUNDLED_ATTUNE_TOTAL_BYTES) {
      if (strictSizeError) {
        throw new Error('Bundled --attune memory files exceed 8 MiB single-request limit');
      }
      return;
    }
    const content = readFileSync(resolved, 'utf8');
    totalBytes += Buffer.byteLength(content, 'utf8');
    clientFiles[candidate] = content;
    clientFiles[resolved.replace(/\\/g, '/')] = content;
  };

  for (const p of rememberedPaths) {
    tryBundle(p, true);
  }
  if (!dryRunCompleted) {
    for (const p of fallbackPaths) {
      if (!rememberedPaths.has(p)) {
        tryBundle(p, false);
      }
    }
  }

  return clientFiles;
}

export async function remoteAttune({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  script,
  cwd = process.cwd(),
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly script: string;
  readonly cwd?: string;
}): Promise<unknown> {
  const clientFiles = await collectClientAttuneFiles(script, cwd);
  const res = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: '/v1/rpc/attune',
    buildInit: (identity) => ({
      method: 'POST',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/json',
      }),
      body: JSON.stringify({
        script,
        cwd,
        client_files: clientFiles,
      }),
    }),
  });
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throwRemoteRpcError(errInfo);
  }
  const envelope = (await res.json()) as { ok: true; result: unknown };
  return envelope.result;
}

export async function remoteTraceExport({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  filter,
  allowUnavailable = false,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly filter: TraceSessionFilter;
  readonly allowUnavailable?: boolean;
}): Promise<UsfEnvelope[]> {
  const res = await fetchAuthenticatedWithLazyRegister({
    target,
    dataDir,
    path: '/v1/rpc/trace-export',
    buildInit: (identity) => ({
      method: 'POST',
      headers: buildAuthHeaders(target, identity, {
        'content-type': 'application/json',
      }),
      body: JSON.stringify({ filter, allowUnavailable }),
    }),
  });
  if (!res.ok) {
    const errInfo = await parseErrorResponse(res, target.url);
    throwRemoteRpcError(errInfo);
  }

  const envelopes: UsfEnvelope[] = [];
  if (!res.body) {
    const fullText = await res.text();
    for (const line of fullText.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) envelopes.push(JSON.parse(trimmed) as UsfEnvelope);
    }
    return envelopes;
  }

  const decoder = new TextDecoder('utf-8');
  let remainder = '';
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    remainder += decoder.decode(chunk, { stream: true });
    let nl = remainder.indexOf('\n');
    while (nl !== -1) {
      const line = remainder.slice(0, nl).trim();
      remainder = remainder.slice(nl + 1);
      if (line) {
        envelopes.push(JSON.parse(line) as UsfEnvelope);
      }
      nl = remainder.indexOf('\n');
    }
  }
  remainder += decoder.decode();
  if (remainder.trim()) {
    envelopes.push(JSON.parse(remainder.trim()) as UsfEnvelope);
  }
  return envelopes;
}

interface PlannedTraceImportBatch {
  readonly items: string[];
  readonly bytes: number;
}

function formatByteLimitLabel(limitBytes: number): string {
  const mib = 1024 * 1024;
  return limitBytes % mib === 0
    ? `${limitBytes} bytes (${limitBytes / mib} MiB)`
    : `${limitBytes} bytes`;
}

function planRemoteTraceImportBatches({
  envelopes,
  format,
  machineId,
  machineName,
  maxBatchBytes,
  maxBodyBytes,
}: {
  readonly envelopes: readonly UsfEnvelope[];
  readonly format: TraceInputFormat;
  readonly machineId?: string;
  readonly machineName?: string;
  readonly maxBatchBytes: number;
  readonly maxBodyBytes: number;
}): {
  readonly prefix: string;
  readonly suffix: string;
  readonly batches: PlannedTraceImportBatch[];
} {
  if (!Number.isFinite(maxBatchBytes) || Math.floor(maxBatchBytes) <= 0) {
    throw new RangeError(
      `Invalid maxBatchBytes (${String(maxBatchBytes)}); expected a positive finite byte count`,
    );
  }
  if (!Number.isFinite(maxBodyBytes) || Math.floor(maxBodyBytes) <= 0) {
    throw new RangeError(
      `Invalid maxBodyBytes (${String(maxBodyBytes)}); expected a positive finite byte count`,
    );
  }

  const effectiveMaxBodyBytes = Math.floor(maxBodyBytes);
  const batchTargetBytes = Math.min(Math.floor(maxBatchBytes), effectiveMaxBodyBytes);
  const prefix = '{"envelopes":[';
  const metaJson = JSON.stringify({
    format,
    ...(machineId !== undefined ? { machineId } : {}),
    ...(machineName !== undefined ? { machineName } : {}),
  });
  const suffix = `],${metaJson.slice(1)}`;
  const overheadBytes = Buffer.byteLength(prefix, 'utf8') + Buffer.byteLength(suffix, 'utf8');
  const limitLabel = formatByteLimitLabel(effectiveMaxBodyBytes);

  if (envelopes.length === 0) {
    if (overheadBytes > effectiveMaxBodyBytes) {
      throw new Error(
        `Remote trace import metadata payload (${overheadBytes} bytes) exceeds the ${limitLabel} HTTP body limit`,
      );
    }
    return {
      prefix,
      suffix,
      batches: [{ items: [], bytes: overheadBytes }],
    };
  }

  const batches: PlannedTraceImportBatch[] = [];
  let currentItems: string[] = [];
  let currentBytes = overheadBytes;

  for (let i = 0; i < envelopes.length; i++) {
    const env = envelopes[i]!;
    const serialized = JSON.stringify(env);
    const envBytes = Buffer.byteLength(serialized, 'utf8');
    const singleBodyBytes = overheadBytes + envBytes;
    if (singleBodyBytes > effectiveMaxBodyBytes) {
      const sessionId =
        typeof env?.session?.id === 'string' && env.session.id.trim()
          ? env.session.id.trim()
          : undefined;
      const sessionLabel = sessionId ? ` (session "${sessionId}")` : '';
      throw new Error(
        `Remote trace import envelope at index ${i}${sessionLabel} is ${singleBodyBytes} bytes when serialized (${envBytes} envelope bytes + ${overheadBytes} metadata bytes), which exceeds the ${limitLabel} HTTP body limit`,
      );
    }
    const nextBytes =
      currentItems.length === 0 ? singleBodyBytes : currentBytes + 1 + envBytes;
    if (currentItems.length > 0 && nextBytes > batchTargetBytes) {
      batches.push({ items: currentItems, bytes: currentBytes });
      currentItems = [serialized];
      currentBytes = singleBodyBytes;
    } else {
      currentItems.push(serialized);
      currentBytes = nextBytes;
    }
  }
  if (currentItems.length > 0) {
    batches.push({ items: currentItems, bytes: currentBytes });
  }

  return { prefix, suffix, batches };
}

export async function remoteTraceImport({
  target,
  dataDir = resolveObeliskPaths().dataDir,
  input,
  format = 'auto',
  machineId,
  machineName,
  maxBatchBytes = DEFAULT_REMOTE_TRACE_IMPORT_BATCH_BYTES,
  maxBodyBytes = MAX_TRACE_IMPORT_BODY_BYTES,
}: {
  readonly target: ResolvedRemoteTarget;
  readonly dataDir?: string;
  readonly input: TraceInputTarget;
  readonly format?: TraceInputFormat | 'auto';
  readonly machineId?: string;
  readonly machineName?: string;
  readonly maxBatchBytes?: number;
  readonly maxBodyBytes?: number;
}): Promise<TraceImportDbResult> {
  const parsed = parseTraceInputSource(input, { format });
  const { prefix, suffix, batches } = planRemoteTraceImportBatches({
    envelopes: parsed.envelopes,
    format: parsed.report.format,
    ...(machineId !== undefined ? { machineId } : {}),
    ...(machineName !== undefined ? { machineName } : {}),
    maxBatchBytes,
    maxBodyBytes,
  });

  let db = '';
  let resultFormat: TraceInputFormat = parsed.report.format;
  const importedSessions: string[] = [];
  let turnsWritten = 0;
  let turnsReused = 0;
  const warnings = [...parsed.report.warnings];
  const droppedFields = [...parsed.report.droppedFields];
  let completedBatches = 0;

  const createPartialFailureError = (
    batchIdx: number,
    cause: unknown,
    remoteStack?: string,
  ): Error => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const err = new Error(
      `Remote trace import failed on batch ${batchIdx + 1}/${batches.length} after committing ${completedBatches}/${batches.length} batches (${importedSessions.length}/${parsed.envelopes.length} sessions): ${detail}`,
      { cause },
    );
    if (remoteStack) {
      err.stack = remoteStack;
    } else if (cause instanceof Error && cause.stack) {
      err.stack = cause.stack;
    }
    return err;
  };

  for (let batchIdx = 0; batchIdx < batches.length; batchIdx++) {
    const batch = batches[batchIdx]!;
    const body = prefix + batch.items.join(',') + suffix;
    try {
      let res: Response;
      try {
        res = await fetchAuthenticatedWithLazyRegister({
          target,
          dataDir,
          path: '/v1/rpc/trace-import',
          buildInit: (identity) => ({
            method: 'POST',
            headers: buildAuthHeaders(target, identity, {
              'content-type': 'application/json',
            }),
            body,
          }),
        });
      } catch (err) {
        if (completedBatches === 0) throw err;
        throw createPartialFailureError(batchIdx, err);
      }

      if (!res.ok) {
        const errInfo = await parseErrorResponse(res, target.url);
        if (completedBatches === 0) {
          throwRemoteRpcError(errInfo);
        }
        const rpcErr = new Error(errInfo.message);
        if (errInfo.stack) rpcErr.stack = errInfo.stack;
        throw createPartialFailureError(batchIdx, rpcErr, errInfo.stack);
      }

      let serverRes: TraceImportDbResult;
      try {
        serverRes = (await res.json()) as TraceImportDbResult;
      } catch (err) {
        if (completedBatches === 0) throw err;
        throw createPartialFailureError(batchIdx, err);
      }

      db = serverRes.db;
      resultFormat = serverRes.format ?? resultFormat;
      importedSessions.push(...(serverRes.importedSessions ?? []));
      turnsWritten += serverRes.turnsWritten ?? 0;
      turnsReused += serverRes.turnsReused ?? 0;
      if (Array.isArray(serverRes.warnings)) warnings.push(...serverRes.warnings);
      if (Array.isArray(serverRes.droppedFields)) droppedFields.push(...serverRes.droppedFields);
      completedBatches += 1;
    } finally {
      batch.items.length = 0;
    }
  }

  return {
    ok: true,
    db,
    format: resultFormat,
    importedSessions,
    turnsWritten,
    turnsReused,
    warnings,
    droppedFields,
  };
}
