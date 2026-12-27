// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Read-only query & attune child-process worker with pluggable `ScriptRunner`.
// PR 1 uses the native `node:vm` ScriptRunner (strictly gated to Layer 1 private
// binds); PR 2 swaps in the 4-layer QuickJS-NG WASM ScriptRunner behind the same
// `ScriptRunner` seam. All output frames stream over `fd 1` (stdout), while
// synchronous `--attune` mutations bridge through `fd 0` (stdin) so this worker
// never opens `obelisk.sqlite` for writes and never writes to disk.

import { readSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { types as utilTypes } from 'node:util';
import { createContext, runInNewContext } from 'node:vm';

import { resolveInvokingSessionId } from './core.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { createQueryApi } from './query.ts';
import { QUERY_CONTRACT } from './query-contract.ts';
import { syncSleep } from './writer-lease.ts';

export const MAX_QUERY_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface ScriptRunner {
  readonly kind: 'native-vm' | 'quickjs-wasm';
  runScript(params: {
    readonly api: Record<string, unknown>;
    readonly script: string;
    readonly stepTimeoutMs: number;
    readonly totalTimeoutMs: number;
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

function createSilentConsole() {
  const noop = () => {};
  return { log: noop, info: noop, warn: noop, error: noop, debug: noop };
}

export function createNativeVmScriptRunner(): ScriptRunner {
  return {
    kind: 'native-vm',
    async runScript({ api, script, totalTimeoutMs }) {
      const sandbox = {
        ...api,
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
        TypeError,
        RangeError,
        Promise,
        console: createSilentConsole(),
        setTimeout,
        clearTimeout,
      };
      const ctx = createContext(sandbox);
      return await runInNewContext(`(async()=>{${script}})()`, ctx, {
        timeout: Math.max(50, totalTimeoutMs),
      });
    },
  };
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
    const missing = /^([A-Za-z_$][\w$]*) is not defined$/.exec(error.message)?.[1];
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

function serializeBoundedResult(value: unknown): string {
  const json = JSON.stringify(value === undefined ? null : value);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_QUERY_RESPONSE_BYTES) {
    throw new Error(
      `Query result (${bytes} bytes) exceeds 16 MiB response limit; narrow your query with limit, messages(), or snippetTokens`,
    );
  }
  return json;
}

const activeRunner = createNativeVmScriptRunner();

async function handleJob(job: QueryWorkerJobMessage): Promise<void> {
  if (job.type === 'query') {
    let db: DatabaseSync | null = null;
    try {
      const settingsRead = readPersistedProviderSettings(job.settingsPath);
      const { registry } = createConfiguredBuiltinProviderRuntime(
        settingsRead.ok ? settingsRead.settings : {},
        {
          openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
          openHermesStore: openHermesStoreWithNodeSqlite,
          openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
        },
      );
      db = new DatabaseSync(job.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout=250');
      if (typeof (db as unknown as { enableDefensive?: (v: boolean) => void }).enableDefensive === 'function') {
        (db as unknown as { enableDefensive: (v: boolean) => void }).enableDefensive(true);
      }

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

      let value: unknown;
      try {
        writeStdoutFrame({ id: job.id, kind: 'step_end' });
        value = await activeRunner.runScript({
          api: instrumentedApi,
          script: job.script,
          stepTimeoutMs: job.stepTimeoutMs,
          totalTimeoutMs: job.totalTimeoutMs,
        });
      } catch (err) {
        enrichQueryTypoHint(job.script, err);
        throw err;
      }

      const resultJson = serializeBoundedResult(value);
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
    } finally {
      db?.close();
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

      writeStdoutFrame({ id: job.id, kind: 'step_end' });
      const value = await activeRunner.runScript({
        api: attuneApi,
        script: job.script,
        stepTimeoutMs: job.stepTimeoutMs,
        totalTimeoutMs: job.totalTimeoutMs,
      });

      const resultJson = serializeBoundedResult(value);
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
  process.on('message', (msg: QueryWorkerJobMessage) => {
    void handleJob(msg);
  });
}
