// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Main-thread client for `serve-writer-worker`, providing zero-copy `ArrayBuffer`
// transfer (`transferList`) and bounded global in-flight push backpressure
// (`<= 2` concurrent pushes, `<= 16 MiB` total compressed bytes in flight).

import { Worker } from 'node:worker_threads';

import type { LocalMachineStamp } from './machine-identity.ts';
import type { SessionStorageMode } from './persist-usf.ts';
import type { RegisteredMachineRole } from './server-auth.ts';
import type {
  ServeWriterRequestMessage,
  ServeWriterResponseMessage,
  ServeWriterWorkerInit,
} from './serve-writer-worker.ts';
import {
  MAX_SYNC_INFLIGHT_COMPRESSED_BYTES,
  MAX_SYNC_INFLIGHT_CONCURRENT,
  type SyncPushResponse,
  type SyncWireEncoding,
} from './sync-protocol.ts';
import type { UsfEnvelope } from './usf-model.ts';
import type { WatchBatchResult } from './watch-runner.ts';

export class InflightPushSemaphore {
  readonly #maxConcurrent: number;
  readonly #maxBytes: number;
  #activeCount = 0;
  #activeBytes = 0;
  readonly #waiters: {
    readonly bytes: number;
    readonly resolve: () => void;
  }[] = [];

  constructor(
    maxConcurrent = MAX_SYNC_INFLIGHT_CONCURRENT,
    maxBytes = MAX_SYNC_INFLIGHT_COMPRESSED_BYTES,
  ) {
    this.#maxConcurrent = Math.max(1, maxConcurrent);
    this.#maxBytes = Math.max(1024 * 1024, maxBytes);
  }

  get maxBytes(): number {
    return this.#maxBytes;
  }

  async acquire(bytes: number): Promise<() => void> {
    const normalizedBytes = Math.max(0, bytes);
    if (normalizedBytes > this.#maxBytes) {
      throw Object.assign(
        new Error(
          `Compressed sync push (${normalizedBytes} bytes) exceeds ${this.#maxBytes} bytes in-flight limit`,
        ),
        { statusCode: 413 },
      );
    }
    if (!this.#canAdmit(normalizedBytes)) {
      await new Promise<void>((resolve) => {
        this.#waiters.push({ bytes: normalizedBytes, resolve });
      });
    } else {
      this.#activeCount += 1;
      this.#activeBytes += normalizedBytes;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeCount -= 1;
      this.#activeBytes -= normalizedBytes;
      this.#pump();
    };
  }

  #canAdmit(bytes: number): boolean {
    if (this.#activeCount >= this.#maxConcurrent) return false;
    if (this.#activeCount === 0) return true;
    return this.#activeBytes + bytes <= this.#maxBytes;
  }

  #pump(): void {
    while (this.#waiters.length > 0) {
      const next = this.#waiters[0]!;
      if (!this.#canAdmit(next.bytes)) break;
      this.#waiters.shift();
      this.#activeCount += 1;
      this.#activeBytes += next.bytes;
      next.resolve();
    }
  }
}

export interface ServeWriterClientOptions extends ServeWriterWorkerInit {
  readonly maxInflightPushes?: number;
  readonly maxInflightCompressedBytes?: number;
}

export interface ServeWriterClient {
  readonly pushSemaphore: InflightPushSemaphore;
  submitPush(params: {
    readonly payloadBuffer: ArrayBuffer;
    readonly encoding: SyncWireEncoding;
    readonly authenticatedMachineId: string;
    readonly authenticatedMachineName: string;
  }): Promise<SyncPushResponse>;
  writeHeartbeat(): Promise<void>;
  runLocalIndex(params?: {
    readonly changedPaths?: readonly string[];
    readonly sessionStorageMode?: SessionStorageMode;
  }): Promise<WatchBatchResult>;
  importTraces(params: {
    readonly envelopes: readonly UsfEnvelope[];
    readonly authenticatedMachineId: string;
    readonly authenticatedMachineName: string;
    readonly scopeRemote: boolean;
  }): Promise<{
    readonly ok: true;
    readonly db: string;
    readonly importedSessions: string[];
    readonly turnsWritten: number;
    readonly turnsReused: number;
  }>;
  executeAttuneOp(params: {
    readonly authenticatedMachineId: string;
    readonly role: RegisteredMachineRole;
    readonly clientCwd?: string;
    readonly clientFiles: Readonly<Record<string, string>>;
    readonly op: 'remember' | 'forget';
    readonly input: unknown;
  }): Promise<unknown>;
  close(): Promise<void>;
}

function resolveWorkerModuleUrl(): URL {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  return new URL(`./serve-writer-worker${ext}`, import.meta.url);
}

export function createServeWriterClient(options: ServeWriterClientOptions): ServeWriterClient {
  const workerUrl = resolveWorkerModuleUrl();
  const isTs = workerUrl.pathname.endsWith('.ts');
  const execArgv = process.execArgv.filter(
    (arg) =>
      arg === '--no-warnings'
      || arg.startsWith('--experimental-sqlite')
      || (isTs && arg.startsWith('--experimental-strip-types')),
  );
  if (isTs && !execArgv.some((arg) => arg.startsWith('--experimental-strip-types'))) {
    execArgv.push('--experimental-strip-types');
  }

  const workerData: ServeWriterWorkerInit = {
    dataDir: options.dataDir,
    dbPath: options.dbPath,
    ...(options.settingsPath ? { settingsPath: options.settingsPath } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.idleCloseMs !== undefined ? { idleCloseMs: options.idleCloseMs } : {}),
    serverMachine: options.serverMachine as LocalMachineStamp,
  };

  const worker = new Worker(workerUrl, {
    workerData,
    execArgv,
  });

  const pushSemaphore = new InflightPushSemaphore(
    options.maxInflightPushes,
    options.maxInflightCompressedBytes,
  );

  let nextId = 1;
  let closed = false;
  const pending = new Map<
    number,
    {
      readonly resolve: (value: any) => void;
      readonly reject: (err: Error) => void;
    }
  >();

  const rejectAll = (reason: Error) => {
    for (const waiter of pending.values()) {
      waiter.reject(reason);
    }
    pending.clear();
  };

  worker.on('message', (msg: ServeWriterResponseMessage) => {
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.ok) {
      waiter.resolve(msg.result);
    } else {
      const err = Object.assign(new Error(msg.error), {
        ...(msg.statusCode !== undefined ? { statusCode: msg.statusCode } : {}),
      });
      waiter.reject(err);
    }
  });

  worker.on('error', (err) => {
    rejectAll(err instanceof Error ? err : new Error(String(err)));
  });

  worker.on('exit', (code) => {
    if (!closed && code !== 0) {
      rejectAll(new Error(`Serve Writer Worker exited unexpectedly with code ${code}`));
    }
  });

  const callWorker = <T>(
    buildMsg: (id: number) => ServeWriterRequestMessage,
    transferList?: readonly ArrayBuffer[],
  ): Promise<T> => {
    if (closed) {
      return Promise.reject(new Error('Serve Writer Worker is closed'));
    }
    const id = nextId++;
    const msg = buildMsg(id);
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      if (transferList && transferList.length > 0) {
        worker.postMessage(msg, [...transferList]);
      } else {
        worker.postMessage(msg);
      }
    });
  };

  return {
    pushSemaphore,
    async submitPush({
      payloadBuffer,
      encoding,
      authenticatedMachineId,
      authenticatedMachineName,
    }) {
      return callWorker<SyncPushResponse>(
        (id) => ({
          id,
          type: 'push',
          payloadBuffer,
          encoding,
          authenticatedMachineId,
          authenticatedMachineName,
        }),
        [payloadBuffer],
      );
    },
    async writeHeartbeat() {
      await callWorker((id) => ({ id, type: 'heartbeat' }));
    },
    async runLocalIndex(params = {}) {
      return callWorker<WatchBatchResult>((id) => ({
        id,
        type: 'local_index',
        ...(params.changedPaths ? { changedPaths: params.changedPaths } : {}),
        ...(params.sessionStorageMode ? { sessionStorageMode: params.sessionStorageMode } : {}),
      }));
    },
    async importTraces(params) {
      return callWorker((id) => ({
        id,
        type: 'trace_import',
        envelopes: params.envelopes,
        authenticatedMachineId: params.authenticatedMachineId,
        authenticatedMachineName: params.authenticatedMachineName,
        scopeRemote: params.scopeRemote,
      }));
    },
    async executeAttuneOp(params) {
      return callWorker((id) => ({
        id,
        type: 'attune_op',
        authenticatedMachineId: params.authenticatedMachineId,
        role: params.role,
        ...(params.clientCwd !== undefined ? { clientCwd: params.clientCwd } : {}),
        clientFiles: params.clientFiles,
        op: params.op,
        input: params.input,
      }));
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        await new Promise<void>((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve: () => resolve(), reject });
          worker.postMessage({ id, type: 'shutdown' } satisfies ServeWriterRequestMessage);
        });
      } catch {
        // Fall through to hard terminate if worker already exited.
      } finally {
        await worker.terminate();
      }
    },
  };
}
