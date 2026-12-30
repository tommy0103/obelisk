// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { parentPort } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { buildIndex, runMaintenanceSlice } from './indexer.ts';
import {
  readPersistedProviderSettings,
  resolveSessionStorageMode,
} from '../../../packages/core/src/provider-settings.ts';
import { createAlmaProvider } from '../../../packages/core/src/providers/alma.ts';
import { createHermesProvider } from '../../../packages/core/src/providers/hermes.ts';
import { createZcodeProvider } from '../../../packages/core/src/providers/zcode.ts';
import { createKiroProvider } from '../../../packages/core/src/providers/kiro.ts';
import { createOpencodeProvider } from '../../../packages/core/src/providers/opencode.ts';
import { createDevinProvider } from '../../../packages/core/src/providers/devin.ts';
import type { RawLookup } from '../../../packages/core/src/providers/types.ts';

if (!parentPort) throw new Error('indexer-worker must run as a worker thread');
const port = parentPort;
const hermesProvider = createHermesProvider({
  openStore: sourcePath => new Database(sourcePath, { readonly: true, fileMustExist: true }),
});
const zcodeProvider = createZcodeProvider({
  openDatabase: sourcePath => new Database(sourcePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 500,
  }),
});
const opencodeProvider = createOpencodeProvider({
  openDatabase: sourcePath => new Database(sourcePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 500,
  }),
});

port.on('message', ({ id, operation, args }: { id: number; operation?: string; args?: Record<string, unknown> }) => {
  try {
    const result = operation === 'readHermesMessageText'
      ? hermesProvider.raw(args as unknown as RawLookup)?.messageText ?? null
      : operation === 'readZcodeMessageText'
        ? zcodeProvider.raw(args as unknown as RawLookup)?.messageText ?? null
        : operation === 'readOpencodeMessageText'
          ? opencodeProvider.raw(args as unknown as RawLookup)?.messageText ?? null
          : operation === 'readKiroMessageText'
            ? createKiroProvider({
              rootDir: typeof args?.rootDir === 'string' ? args.rootDir : undefined,
              openDatabase: sourcePath => new Database(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 }),
            }).raw(args as unknown as RawLookup)?.messageText ?? null
            : operation === 'readDevinMessageText'
              ? createDevinProvider({
                rootDir: typeof args?.rootDir === 'string' ? args.rootDir : undefined,
                openDatabase: sourcePath => new Database(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 }),
              }).raw(args as unknown as RawLookup)?.messageText ?? null
              : operation === 'readAlmaMessageText'
                ? createAlmaProvider({
                  rootDir: typeof args?.rootDir === 'string' ? args.rootDir : undefined,
                  openDatabase: sourcePath => new Database(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 }),
                }).raw(args as unknown as RawLookup)?.messageText ?? null
              : operation === 'runMaintenanceSlice'
                ? runMaintenanceSlice({
                  ...(typeof args?.dbPath === 'string' ? { dbPath: args.dbPath } : {}),
                })
                : (() => {
                const buildArgs = { ...(args || {}) };
                if (typeof buildArgs.settingsPath === 'string' && buildArgs.sessionStorageMode === undefined) {
                  const live = readPersistedProviderSettings(buildArgs.settingsPath);
                  if (!live.ok) {
                    return {
                      files: 0,
                      latestSourceMtime: 0,
                      affectedSessionIds: [],
                      ftsRebuilt: false,
                      skipped: 0,
                      skippedFiles: [],
                      deferred: true,
                      complete: false,
                      incompleteProviders: [],
                      inventoryIssues: [],
                      reason: 'settings_unavailable',
                    };
                  }
                  buildArgs.sessionStorageMode = resolveSessionStorageMode(live.settings);
                }
                return buildIndex(buildArgs);
              })();
    port.postMessage({ id, result });
  } catch (error) {
    port.postMessage({
      id,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
    });
  }
});
