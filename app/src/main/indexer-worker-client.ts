// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type {
  buildIndex as buildIndexInWorker,
  runMaintenanceSlice as runMaintenanceSliceInWorker,
} from './indexer.ts';
import type { RawLookup } from '../../../packages/core/src/providers/types.ts';

type BuildIndexArgs = NonNullable<Parameters<typeof buildIndexInWorker>[0]>;
type BuildIndexResult = ReturnType<typeof buildIndexInWorker>;
type MaintenanceSliceArgs = NonNullable<Parameters<typeof runMaintenanceSliceInWorker>[0]>;
type MaintenanceSliceResult = ReturnType<typeof runMaintenanceSliceInWorker>;
type WorkerOperation =
  | 'buildIndex'
  | 'runMaintenanceSlice'
  | 'readZcodeMessageText'
  | 'readHermesMessageText'
  | 'readKiroMessageText'
  | 'readOpencodeMessageText'
  | 'readDevinMessageText'
  | 'readAlmaMessageText';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface WorkerMessage {
  id: number;
  result?: unknown;
  error?: { message: string; stack?: string };
}

interface PendingBuild {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerBuildIndexOptions {
  workerPath?: string;
  WorkerImpl?: typeof Worker;
}

function createWorkerBuildIndex({
  // indexer-worker.js is the built worker output emitted next to this module.
  workerPath = path.join(__dirname, 'indexer-worker.js'),
  WorkerImpl = Worker,
}: WorkerBuildIndexOptions = {}) {
  let worker: Worker | null = null;
  let nextId = 1;
  const pending = new Map<number, PendingBuild>();

  const rejectPending = (error: Error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };

  const ensureWorker = (): Worker => {
    if (worker) return worker;
    const active = new WorkerImpl(workerPath, { type: 'module' } as ConstructorParameters<typeof Worker>[1]);
    worker = active;
    active.on('message', (message: WorkerMessage) => {
      const current = pending.get(message.id);
      if (!current) return;
      pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message);
        error.stack = message.error.stack;
        current.reject(error);
      } else {
        current.resolve(message.result);
      }
    });
    active.on('error', (error: Error) => {
      rejectPending(error);
      worker = null;
    });
    active.on('exit', (code: number) => {
      if (pending.size) rejectPending(new Error(`Indexer worker exited with code ${code}`));
      worker = null;
    });
    return active;
  };

  // The worker answers each operation with that operation's return value (indexer-worker.ts).
  const request = <Result>(operation: WorkerOperation, args: object) => new Promise<Result>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    ensureWorker().postMessage({ id, operation, args });
  });
  const buildIndex = (args: BuildIndexArgs = {}) => request<BuildIndexResult>('buildIndex', args);
  const runMaintenanceSlice = (args: MaintenanceSliceArgs = {}) =>
    request<MaintenanceSliceResult>('runMaintenanceSlice', args);
  const readZcodeMessageText = (args: RawLookup) => request<string | null>('readZcodeMessageText', args);
  const readHermesMessageText = (args: RawLookup) => request<string | null>('readHermesMessageText', args);
  const readKiroMessageText = (args: RawLookup & { rootDir?: string }) => request<string | null>('readKiroMessageText', args);
  const readOpencodeMessageText = (args: RawLookup) => request<string | null>('readOpencodeMessageText', args);
  const readDevinMessageText = (args: RawLookup & { rootDir?: string }) => request<string | null>('readDevinMessageText', args);
  const readAlmaMessageText = (args: RawLookup & { rootDir?: string }) => request<string | null>('readAlmaMessageText', args);

  const stop = () => {
    const current = worker;
    worker = null;
    const termination = current?.terminate ? Promise.resolve(current.terminate()) : Promise.resolve();
    rejectPending(new Error('Indexer worker stopped'));
    return termination;
  };

  return {
    buildIndex,
    runMaintenanceSlice,
    readZcodeMessageText,
    readHermesMessageText,
    readKiroMessageText,
    readOpencodeMessageText,
    readDevinMessageText,
    readAlmaMessageText,
    stop,
  };
}

export { createWorkerBuildIndex };
