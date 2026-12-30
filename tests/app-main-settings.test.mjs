// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpath } from 'node:fs/promises';
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { acquireWriterLease } from '../packages/core/src/writer-lease.ts';
import { defaultAlmaRoot } from '../packages/core/src/providers/alma.ts';
import { defaultKiroDatabasePath } from '../packages/core/src/providers/kiro.ts';
import { defaultDevinRoot } from '../packages/core/src/providers/devin.ts';
import { defaultCopilotUserDataRoots } from '../packages/core/src/providers/copilot.ts';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

class SqliteCompatDatabase {
  constructor(dbFile) {
    this.db = new DatabaseSync(dbFile);
  }
  pragma(statement) { this.db.exec(`PRAGMA ${statement}`); }
  exec(sql) { return this.db.exec(sql); }
  close() { return this.db.close(); }
  function(name, options, callback) { this.db.function(name, options, callback); }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    return {
      all: (...params) => stmt.all(...params),
      get: (...params) => stmt.get(...params),
      run: (...params) => stmt.run(...params),
    };
  }
}

// The app main process is now an ES module. It runs side-effectfully on import
// (registers ipcMain handlers, opens windows, etc.) and has no exports, so we
// mock its ESM dependencies with node:test's `mock.module` and load it via a
// cache-busted dynamic import.
//
// `mock.module` keys mocks by the *resolved* module URL. The app's dependencies
// live in `app/node_modules`, so they are NOT resolvable from this test file's
// directory, and bare specifiers ('electron', ...) would either fail to resolve
// here or resolve to a different entry than the main module sees (a package's
// "exports" map can give ESM and CJS importers different files). We instead
// resolve each bare specifier exactly as the main module sees it (ESM resolution
// relative to the main module's directory) and mock that URL. Relative deps are
// resolved against the main module URL directly.
const mainUrl = new URL('../app/src/main/index.ts', import.meta.url);
const mainDir = fileURLToPath(new URL('.', mainUrl));

function esmResolve(specifier) {
  return execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `process.stdout.write(import.meta.resolve(${JSON.stringify(specifier)}))`],
    { cwd: mainDir, encoding: 'utf8' },
  ).trim();
}

const ELECTRON_URL = esmResolve('electron');
const DATABASE_URL = esmResolve('better-sqlite3');
const WATCHER_URL = new URL('../../../packages/adaptive-watcher/src/index.ts', mainUrl).href;
const INDEXER_URL = new URL('./indexer.ts', mainUrl).href;
const INDEXER_SERVICE_URL = new URL('../../../packages/core/src/watch-runner.ts', mainUrl).href;
const INDEXER_WORKER_URL = new URL('./indexer-worker-client.ts', mainUrl).href;

let importCounter = 0;

// Registers the given [specifier, options] mocks and returns a restore fn.
function registerMocks(defs) {
  const contexts = defs.map(([spec, opts]) => mock.module(spec, opts));
  return () => {
    for (const ctx of contexts) ctx.restore();
    mock.reset();
  };
}

// Fresh evaluation of the main module every call (cache-busted query string).
async function importMain() {
  await import(`${mainUrl.href}?t=${++importCounter}-${Date.now()}`);
  await new Promise(resolve => setImmediate(resolve));
}

// Electron named-export namespace. ESM named imports are validated at load time,
// so every export the app imports ('app', 'BrowserWindow', 'ipcMain', 'clipboard',
// 'dialog', 'nativeImage', 'shell') must be present, even if unused by a test.
function electronNamespace({ app, BrowserWindow, ipcMain, shell }) {
  return {
    app: { isPackaged: false, getVersion: () => '0.2.3', ...(app ?? { whenReady: () => Promise.resolve(), on() {}, quit() {} }) },
    BrowserWindow,
    ipcMain: ipcMain ?? { handle() {} },
    clipboard: {},
    dialog: {},
    nativeImage: {},
    shell: shell ?? {},
  };
}

// Assigning undefined to process.env leaves the literal string "undefined"
// instead of removing the variable — restore must delete in that case.
function restoreEnvVar(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// Captures app event handlers so a test can fire window-all-closed, which is
// what makes the main module close its database handle.
function captureAppHandlers(map) {
  return {
    whenReady: () => Promise.resolve(),
    on(event, handler) { map.set(event, handler); },
    quit() {},
  };
}

// Windows refuses to unlink an open SQLite file; fire window-all-closed and
// let the async close land before removing the temp home.
async function closeMainProcessDb(appHandlers) {
  appHandlers.get('window-all-closed')?.();
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function noopWatcher() {
  return {
    createAdaptiveWatcher: () => ({
      close() { return Promise.resolve(); },
    }),
  };
}

function defaultIndexerService() {
  return {
    createWatchRunner: () => ({
      start() {},
      stop() {},
      idle: async () => {},
      runBuildNow() { return Promise.resolve(); },
    }),
  };
}

function defaultIndexerWorkerClient() {
  return {
    createWorkerBuildIndex: () => ({
      buildIndex: async () => ({ files: 0, affectedSessionIds: [] }),
      readHermesMessageText: async () => null,
      readKiroMessageText: async () => null,
      stop() {},
    }),
  };
}

async function loadMainForWindowFlags(flags, { settingsText } = {}) {
  const originalArgv = process.argv;
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-window-flags-${Date.now()}-${Math.random()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  if (settingsText !== undefined) {
    writeFileSync(join(home, '.obelisk', 'settings.json'), settingsText);
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows
  process.argv = [originalArgv[0] || 'node', originalArgv[1] || 'electron', ...flags];

  const windows = [];
  const appHandlers = new Map();

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor(options) {
      this.options = options;
      this.loadedURL = null;
      this.loadedFile = null;
      this.devToolsOpened = false;
      this.webContents = {
        on() {},
        setWindowOpenHandler() {},
        getURL() { return ''; },
        setZoomLevel() {},
        openDevTools: () => { this.devToolsOpened = true; },
        send() {},
      };
      windows.push(this);
    }
    loadFile(filePath) { this.loadedFile = filePath; }
    on() {}
    loadURL(url) { this.loadedURL = url; return Promise.resolve(); }
    close() {}
    static getAllWindows() { return windows; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({ app: captureAppHandlers(appHandlers), BrowserWindow: FakeBrowserWindow }) }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();
    return windows;
  } finally {
    restore();
    appHandlers.get('window-all-closed')?.();
    process.argv = originalArgv;
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    // `makeTempDir` owns cleanup at process exit. Do not race the main-process
    // watcher teardown by recursively deleting this home here.
  }
}

test('dev mode does not open DevTools unless explicitly requested', async () => {
  const packagedWindows = await loadMainForWindowFlags([]);
  assert.equal(packagedWindows.length, 1);
  assert.equal(packagedWindows[0].loadedURL, null);
  assert.equal(packagedWindows[0].options.webPreferences.devTools, false);
  assert.equal(packagedWindows[0].devToolsOpened, false);

  const devWindows = await loadMainForWindowFlags(['--dev']);
  assert.equal(devWindows.length, 1);
  assert.equal(devWindows[0].loadedURL, 'http://localhost:5173');
  assert.equal(devWindows[0].options.webPreferences.devTools, true);
  assert.equal(devWindows[0].devToolsOpened, false);

  const devtoolsWindows = await loadMainForWindowFlags(['--dev', '--devtools']);
  assert.equal(devtoolsWindows.length, 1);
  assert.equal(devtoolsWindows[0].loadedURL, 'http://localhost:5173');
  assert.equal(devtoolsWindows[0].devToolsOpened, true);
});

test('malformed settings keep the desktop recovery window available', async () => {
  const windows = await loadMainForWindowFlags([], { settingsText: '{broken' });
  assert.equal(windows.length, 1);
});

test('main process watches every root declared by the built-in provider registry', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const originalAppData = process.env.APPDATA;
  const originalXdgConfig = process.env.XDG_CONFIG_HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalHermesHome = process.env.HERMES_HOME;
  const originalCodexHostData = process.env.CODEXHOST_DATA_DIR;
  const originalMinimaxData = process.env.MINIMAX_DATA_DIR;
  const originalMavisData = process.env.MAVIS_DATA_DIR;
  const originalAlmaData = process.env.ALMA_DATA_DIR;
  const home = makeTempDir(`obelisk-main-watch-dirs-${Date.now()}`);
  const claudeDir = join(home, '.claude');
  const codexDir = join(home, '.codex');
  mkdirSync(join(claudeDir, 'projects'), { recursive: true });
  mkdirSync(join(codexDir, 'sessions'), { recursive: true });
  mkdirSync(join(home, '.kimi-code', 'sessions'), { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows
  process.env.APPDATA = join(home, 'AppData', 'Roaming');
  process.env.XDG_CONFIG_HOME = join(home, '.config');
  process.env.CODEX_HOME = join(home, '.codex');
  process.env.HERMES_HOME = join(home, '.hermes');
  process.env.CODEXHOST_DATA_DIR = join(home, '.codexhost');
  delete process.env.MINIMAX_DATA_DIR;
  delete process.env.MAVIS_DATA_DIR;
  delete process.env.ALMA_DATA_DIR;
  const [stableCopilotRoot, insidersCopilotRoot] = defaultCopilotUserDataRoots();

  const serviceOptions = [];
  const workerCalls = [];
  const ipcHandlers = new Map();

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare(sql) {
      return {
        get: () => null,
        all: () => sql.includes("GROUP BY COALESCE(source")
          ? [{ source: 'copilot', session_count: 2, last_indexed: '2026-10-08' }]
          : [],
        run: () => ({}),
      };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({
      BrowserWindow: FakeBrowserWindow,
      ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
    }) }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: (options) => {
          serviceOptions.push(options);
          return {
            start() {},
            stop() {},
            idle: async () => {},
            runBuildNow() { return Promise.resolve(); },
          };
        },
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: async (args) => {
            workerCalls.push(args);
            return { files: 0, affectedSessionIds: [], complete: true };
          },
          stop() {},
        }),
      },
    }],
  ]);

  try {
    await importMain();

    assert.equal(serviceOptions.length, 1);
    assert.deepEqual(serviceOptions[0].watchTargets, [
      { kind: 'file', path: join(defaultAlmaRoot({ homeDir: home }), 'chat_threads.db') },
      { kind: 'file', path: join(defaultAlmaRoot({ homeDir: home }), 'chat_threads.db-wal') },
      { kind: 'tree', path: join(home, '.gemini', 'antigravity', 'brain'), filter: /^transcript(?:_full)?\.jsonl$/ },
      { kind: 'file', path: join(home, '.gemini', 'antigravity', 'conversation_summaries.db') },
      { kind: 'file', path: join(home, '.gemini', 'antigravity', 'conversation_summaries.db-wal') },
      { kind: 'tree', path: join(home, '.gemini', 'antigravity-cli', 'brain'), filter: /^transcript(?:_full)?\.jsonl$/ },
      { kind: 'file', path: join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db') },
      { kind: 'file', path: join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db-wal') },
      { kind: 'tree', path: join(claudeDir, 'projects'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(claudeDir, 'history.jsonl') },
      { kind: 'tree', path: join(codexDir, 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'tree', path: join(codexDir, 'archived_sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(codexDir, 'session_index.jsonl') },
      { kind: 'tree', path: join(home, '.codexhost', 'antigravity-history'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'tree', path: join(home, '.codexhost', 'mapping-store', 'threads'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(stableCopilotRoot, 'globalStorage', 'github.copilot-chat', 'session-store.db') },
      { kind: 'file', path: join(stableCopilotRoot, 'globalStorage', 'github.copilot-chat', 'session-store.db-wal') },
      { kind: 'tree', path: join(stableCopilotRoot, 'workspaceStorage'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(insidersCopilotRoot, 'globalStorage', 'github.copilot-chat', 'session-store.db') },
      { kind: 'file', path: join(insidersCopilotRoot, 'globalStorage', 'github.copilot-chat', 'session-store.db-wal') },
      { kind: 'tree', path: join(insidersCopilotRoot, 'workspaceStorage'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'tree', path: join(home, '.dsh', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(defaultDevinRoot({ homeDir: home }), 'sessions.db') },
      { kind: 'file', path: join(defaultDevinRoot({ homeDir: home }), 'sessions.db-wal') },
      { kind: 'tree', path: join(home, '.ds-bot', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(home, '.hermes', 'state.db') },
      { kind: 'file', path: join(home, '.hermes', 'state.db-wal') },
      { kind: 'tree', path: join(home, '.hermes', 'profiles'), filter: /^state\.db(?:-wal)?$/ },
      { kind: 'tree', path: join(home, '.kimi-code', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(home, '.kimi-code', 'session_index.jsonl') },
      { kind: 'tree', path: join(home, '.kiro', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: defaultKiroDatabasePath({ homeDir: home }) },
      { kind: 'file', path: `${defaultKiroDatabasePath({ homeDir: home })}-wal` },
      { kind: 'tree', path: join(home, '.minimax', 'v2', 'sessions'), filter: /^(?:manifest\.json|messages\.jsonl)$/ },
      { kind: 'file', path: join(home, '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite') },
      { kind: 'file', path: join(home, '.minimax', 'v2', 'sqlite', 'runtime-state.sqlite-wal') },
      { kind: 'tree', path: join(home, '.omp', 'agent', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(home, '.local', 'share', 'opencode', 'opencode.db') },
      { kind: 'file', path: join(home, '.local', 'share', 'opencode', 'opencode.db-wal') },
      {
        kind: 'tree',
        path: join(home, '.local', 'share', 'opencode'),
        filter: /^opencode(?:-[a-zA-Z0-9._-]+)?\.db(?:-wal)?$/,
      },
      { kind: 'tree', path: join(home, '.pi', 'agent', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
      { kind: 'file', path: join(home, '.zcode', 'cli', 'db', 'db.sqlite') },
      { kind: 'file', path: join(home, '.zcode', 'cli', 'db', 'db.sqlite-wal') },
    ]);
    assert.equal(serviceOptions[0].watchTargets.some((t) => t.path === codexDir), false);
    await serviceOptions[0].runBatch({ reason: 'settings-transfer', batch: { kind: 'full' } });
    assert.deepEqual(workerCalls[0].providerSettings, {});
    mkdirSync(insidersCopilotRoot, { recursive: true });
    const defaultSettings = await ipcHandlers.get('settings:get')();
    assert.deepEqual(defaultSettings.copilotEditions.map((edition) => edition.enabled), [true, true]);
    const copilotSource = defaultSettings.sources.find((source) => source.id === 'copilot');
    assert.equal(copilotSource.exists, true);
    assert.equal(copilotSource.sessionCount, 2);
    assert.equal(copilotSource.status, 'ok', 'Insiders-only indexed history is connected without a warning');
    assert.equal(copilotSource.statusText, 'Connected');
    await ipcHandlers.get('settings:set')(null, 'copilotEditions.stable', false);
    assert.deepEqual((await ipcHandlers.get('settings:get')()).copilotEditions.map((edition) => edition.enabled), [false, true]);
    assert.equal(serviceOptions.length, 2);
    assert.equal(serviceOptions[1].watchTargets.some((target) => target.path.startsWith(stableCopilotRoot)), false);
    assert.equal(serviceOptions[1].watchTargets.some((target) => target.path.startsWith(insidersCopilotRoot)), true);
    await serviceOptions[1].runBatch({ reason: 'settings-transfer', batch: { kind: 'full' } });
    assert.deepEqual(workerCalls[1].providerSettings.copilotEditions, { stable: false });
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    restoreEnvVar('APPDATA', originalAppData);
    restoreEnvVar('XDG_CONFIG_HOME', originalXdgConfig);
    restoreEnvVar('CODEX_HOME', originalCodexHome);
    restoreEnvVar('HERMES_HOME', originalHermesHome);
    restoreEnvVar('CODEXHOST_DATA_DIR', originalCodexHostData);
    restoreEnvVar('MINIMAX_DATA_DIR', originalMinimaxData);
    restoreEnvVar('MAVIS_DATA_DIR', originalMavisData);
    restoreEnvVar('ALMA_DATA_DIR', originalAlmaData);
    rmSync(home, { recursive: true, force: true });
  }
});

test('main process forwards committed IDs without reopening after a deferred build', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-deferred-build-${Date.now()}`);
  mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
  mkdirSync(join(home, '.codex', 'sessions'), { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  let databaseOpens = 0;
  let serviceOptions;
  let notifications = 0;
  const sent = [];

  class FakeDatabase {
    function() {}
    constructor() { databaseOpens += 1; }
    pragma() {}
    exec() {}
    close() {}
    prepare() { return { get: () => null, all: () => [], run: () => ({}) }; }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() { notifications += 1; } };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() {
      return [{
        webContents: {
          send(channel, payload) {
            notifications += 1;
            sent.push({ channel, payload });
          },
        },
      }];
    }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({ BrowserWindow: FakeBrowserWindow }) }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: (options) => {
          serviceOptions = options;
          return { start() {}, stop() {}, idle: async () => {}, runBuildNow() { return Promise.resolve(); } };
        },
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: async ({ reason }) => reason === 'inventory'
            ? {
                deferred: true,
                complete: false,
                reason: 'database_busy',
                affectedSessionIds: [],
                inventoryIssues: [{
                  provider: 'pi',
                  path: '/tmp/pi/locked',
                  error: 'EACCES: permission denied',
                }],
              }
            : { deferred: true, reason: 'database_busy', affectedSessionIds: ['session-1'] },
          stop() {},
        }),
      },
    }],
  ]);

  try {
    await importMain();
    const opensBeforeBuild = databaseOpens;
    const notificationsBeforeBuild = notifications;
    const result = await serviceOptions.runBatch({ reason: 'writer-lease', batch: { kind: 'full' } });

    assert.equal(result.deferred, true);
    assert.equal(databaseOpens, opensBeforeBuild);
    assert.equal(notifications, notificationsBeforeBuild + 2);

    const beforeInventoryNotification = notifications;
    await serviceOptions.runBatch({ reason: 'inventory', batch: { kind: 'full' } });
    assert.equal(databaseOpens, opensBeforeBuild);
    assert.equal(notifications, beforeInventoryNotification + 1);
    assert.deepEqual(sent.at(-1), {
      channel: 'obelisk:index-updated',
      payload: {
        affectedSessionIds: [],
        sourceIssues: [{
          provider: 'pi',
          path: '/tmp/pi/locked',
          error: 'EACCES: permission denied',
        }],
      },
    });
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('session IPC hides Codex rows by default and supports explicit source opt-in', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-source-filter-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const queries = [];

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare(sql) {
      return {
        all: (...params) => {
          queries.push({ sql, params });
          return [];
        },
        get: (...params) => {
          queries.push({ sql, params });
          return null;
        },
        run: () => ({}),
      };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: {
          whenReady: () => Promise.resolve(),
          on() {},
          quit() {},
          getVersion: () => '9.8.7-test',
        },
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();

    ipcHandlers.get('db:getSessions')(null, {});
    assert.match(queries.at(-1).sql, /COALESCE\(source, 'claude'\) = 'claude'/);

    ipcHandlers.get('db:getProjects')(null, {});
    assert.match(queries.at(-1).sql, /COALESCE\(source, 'claude'\) = 'claude'/);

    ipcHandlers.get('db:getSessions')(null, { source: 'all' });
    assert.doesNotMatch(queries.at(-1).sql, /COALESCE\(source, 'claude'\) = 'claude'/);

    ipcHandlers.get('db:getSessions')(null, { source: 'codex' });
    assert.match(queries.at(-1).sql, /COALESCE\(source, 'claude'\) = \?/);
    assert.ok(queries.at(-1).params.includes('codex'));

    // ADR-0007: a message's calls are persisted in the provider's order, so both reads have to
    // ask for that order rather than leave it to the `(session_id, name)` index.
    ipcHandlers.get('db:getSessionToolCalls')(null, 'pi:session');
    assert.match(queries.at(-1).sql, /ORDER BY tc\.rowid/);

    ipcHandlers.get('db:getSubagentToolCalls')(null, 'pi:visible-agent');
    assert.match(queries.at(-1).sql, /ORDER BY tc\.rowid/);

    const settings = await ipcHandlers.get('settings:get')();
    assert.equal(settings.version, '9.8.7-test');
    assert.ok(
      queries.some(q => /GROUP BY COALESCE\(source, 'claude'\)/.test(q.sql)),
    );
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('usage IPC aggregates normalized tokens across all indexed providers', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-usage-${Date.now()}`);
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  const setup = new DatabaseSync(dbPath);
  setup.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text,
      input_tokens, output_tokens, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('claude-message', 'claude-session', 'assistant', '2026-07-10T10:00:00Z', 'assistant', 'ok', 60, 5, 'claude');
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text,
      input_tokens, output_tokens, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('codex-message', 'codex:session', 'assistant', '2026-07-10T11:00:00Z', 'assistant', 'ok', 100, 10, 'codex');
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text,
      input_tokens, output_tokens, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('claude-undated-message', 'claude-session', 'assistant', 'assistant', 'ok', 7, 0, 'claude');
  setup.prepare('INSERT INTO sessions (id,source) VALUES (?,?)')
    .run('pi:session', 'pi');
  setup.prepare('INSERT INTO sessions (id,source,jsonl_path) VALUES (?,?,?)')
    .run('zcode:session', 'zcode', '/tmp/zcode/db/db.sqlite#z:session');
  setup.prepare('INSERT INTO messages (uuid,session_id,type,role,text,source) VALUES (?,?,?,?,?,?)')
    .run('zcode:full-text', 'zcode:session', 'assistant', 'assistant', 'truncated text', 'zcode');
  setup.prepare('INSERT INTO sessions (id,source,jsonl_path) VALUES (?,?,?)')
    .run('hermes:session', 'hermes', '/tmp/hermes/state.db#session:source');
  setup.prepare('INSERT INTO messages (uuid,session_id,type,role,text,source) VALUES (?,?,?,?,?,?)')
    .run('hermes:full-text', 'hermes:session', 'assistant', 'assistant', 'truncated Hermes text', 'hermes');
  setup.prepare('INSERT INTO sessions (id,source,jsonl_path) VALUES (?,?,?)')
    .run('kiro:session', 'kiro', '/workspace/kiro/sessions/cli/example.jsonl');
  setup.prepare('INSERT INTO messages (uuid,session_id,type,role,text,source) VALUES (?,?,?,?,?,?)')
    .run('kiro:full-text', 'kiro:session', 'assistant', 'assistant', 'truncated Kiro text', 'kiro');
  setup.prepare('INSERT INTO sessions (id,source) VALUES (?,?)')
    .run('zcode:child', 'zcode');
  setup.prepare('INSERT INTO messages (uuid,session_id,type,role,text,visibility,source,agent_id) VALUES (?,?,?,?,?,?,?,?)')
    .run('zcode:child:message', 'zcode:child', 'assistant', 'assistant', 'child response', 'visible', 'zcode', 'zcode:child');
  setup.prepare('INSERT INTO tool_calls (id,message_uuid,session_id,name,input_json) VALUES (?,?,?,?,?)')
    .run('zcode:child:call', 'zcode:child:message', 'zcode:child', 'Read', '{}');
  setup.prepare('INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content) VALUES (?,?,?,?)')
    .run('zcode:child:call', 'zcode:child:message', 'zcode:child', 'read result');
  setup.prepare(`
    INSERT INTO summaries (
      id, session_id, timestamp, source, content, visibility, input_tokens, output_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('pi-summary', 'pi:session', '2026-07-10T12:00:00Z', 'pi:compaction', 'summary', 'inactive', 30, 5);
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text, timestamp, visibility, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('pi-hidden-main', 'pi:session', 'assistant', 'assistant', 'inactive main', '2026-07-10T12:01:00Z', 'inactive', 'pi');
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text, timestamp, visibility, source, agent_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('pi-hidden-agent', 'pi:session', 'assistant', 'assistant', 'inactive agent', '2026-07-10T12:02:00Z', 'inactive', 'pi', 'pi:hidden-agent');
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text, timestamp, visibility, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run('pi-visible-main', 'pi:session', 'assistant', 'assistant', 'visible main', '2026-07-10T12:03:00Z', 'visible', 'pi');
  setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text, timestamp, visibility, source, agent_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('pi-visible-agent', 'pi:session', 'assistant', 'assistant', 'visible agent', '2026-07-10T12:04:00Z', 'visible', 'pi', 'pi:visible-agent');
  setup.prepare(`
    INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json)
    VALUES (?, ?, ?, ?, ?)
  `).run('pi-hidden-main-call', 'pi-hidden-main', 'pi:session', 'read', '{"path":"secret"}');
  setup.prepare(`
    INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json)
    VALUES (?, ?, ?, ?, ?)
  `).run('pi-hidden-agent-call', 'pi-hidden-agent', 'pi:session', 'read', '{"path":"secret"}');
  setup.prepare(`
    INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json)
    VALUES (?, ?, ?, ?, ?)
  `).run('pi-visible-main-call', 'pi-visible-main', 'pi:session', 'read', '{"path":"main"}');
  setup.prepare(`
    INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json)
    VALUES (?, ?, ?, ?, ?)
  `).run('pi-visible-agent-call', 'pi-visible-agent', 'pi:session', 'read', '{"path":"agent"}');
  setup.prepare(`
    INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content)
    VALUES (?, ?, ?, ?)
  `).run('pi-hidden-main-call', 'pi-hidden-main', 'pi:session', 'hidden result');
  setup.prepare(`
    INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content)
    VALUES (?, ?, ?, ?)
  `).run('pi-hidden-agent-call', 'pi-hidden-agent', 'pi:session', 'hidden result');
  setup.prepare(`
    INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content)
    VALUES (?, ?, ?, ?)
  `).run('pi-visible-main-call', 'pi-visible-main', 'pi:session', 'main result');
  setup.prepare(`
    INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content)
    VALUES (?, ?, ?, ?)
  `).run('pi-visible-agent-call', 'pi-visible-agent', 'pi:session', 'agent result');
  setup.close();

  const ipcHandlers = new Map();
  const appHandlers = new Map();

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: captureAppHandlers(appHandlers),
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: {
      createWorkerBuildIndex: () => ({
        buildIndex: async () => ({ files: 0, affectedSessionIds: [] }),
        readZcodeMessageText: async lookup => {
          assert.equal(lookup.source, 'zcode');
          assert.equal(lookup.messageUuid, 'zcode:full-text');
          return 'complete ZCode text from worker';
        },
        readHermesMessageText: async lookup => {
          assert.equal(lookup.source, 'hermes');
          assert.equal(lookup.messageUuid, 'hermes:full-text');
          return 'complete Hermes text from worker';
        },
        readKiroMessageText: async lookup => {
          assert.equal(lookup.source, 'kiro');
          assert.equal(lookup.messageUuid, 'kiro:full-text');
          assert.equal(lookup.rootDir, join(home, '.kiro'));
          return 'complete Kiro text from worker';
        },
        stop() {},
      }),
    } }],
  ]);

  try {
    await importMain();

    assert.deepEqual(ipcHandlers.get('db:getSessionSummaries')(null, 'pi:session'), []);
    assert.deepEqual(
      ipcHandlers.get('db:getSessionMessages')(null, 'pi:session').map(row => row.uuid),
      ['pi-visible-main'],
    );
    assert.deepEqual(
      ipcHandlers.get('db:getSessionToolCalls')(null, 'pi:session').map(row => row.id),
      ['pi-visible-main-call'],
    );
    assert.deepEqual(
      ipcHandlers.get('db:getSessionToolResults')(null, 'pi:session').map(row => row.tool_use_id),
      ['pi-visible-main-call'],
    );
    assert.deepEqual(ipcHandlers.get('db:getSessionMessages')(null, 'zcode:child').map(row => row.uuid),
      ['zcode:child:message'], 'first-class child detail includes its self-agent message');
    assert.deepEqual(ipcHandlers.get('db:getSessionToolCalls')(null, 'zcode:child').map(row => row.id),
      ['zcode:child:call']);
    assert.deepEqual(ipcHandlers.get('db:getSessionToolResults')(null, 'zcode:child').map(row => row.tool_use_id),
      ['zcode:child:call']);
    assert.deepEqual(ipcHandlers.get('db:getSubagentMessages')(null, 'pi:hidden-agent'), []);
    assert.deepEqual(ipcHandlers.get('db:getSubagentToolCalls')(null, 'pi:hidden-agent'), []);
    assert.deepEqual(ipcHandlers.get('db:getSubagentToolResults')(null, 'pi:hidden-agent'), []);
    assert.deepEqual(
      ipcHandlers.get('db:getSubagentMessages')(null, 'pi:visible-agent').map(row => row.uuid),
      ['pi-visible-agent'],
    );
    assert.deepEqual(
      ipcHandlers.get('db:getSubagentToolCalls')(null, 'pi:visible-agent').map(row => row.id),
      ['pi-visible-agent-call'],
    );
    assert.deepEqual(
      ipcHandlers.get('db:getSubagentToolResults')(null, 'pi:visible-agent').map(row => row.tool_use_id),
      ['pi-visible-agent-call'],
    );
    const patch = ipcHandlers.get('db:getSessionPatch')(null, 'pi:session', {});
    assert.equal(patch.changes.messages[0].tool_calls[0].result.content, 'main result');
    assert.equal(JSON.stringify(patch).includes('agent result'), false);
    assert.equal(await ipcHandlers.get('db:getMessageFullText')(null, 'pi-hidden-main'), null);
    assert.equal(await ipcHandlers.get('db:getMessageFullText')(null, 'zcode:full-text'),
      'complete ZCode text from worker');
    assert.equal(await ipcHandlers.get('db:getMessageFullText')(null, 'hermes:full-text'),
      'complete Hermes text from worker');
    assert.equal(await ipcHandlers.get('db:getMessageFullText')(null, 'kiro:full-text'),
      'complete Kiro text from worker');

    const claudeOnly = ipcHandlers.get('db:getUsageStats')(null, {});
    assert.equal(claudeOnly.totalTokens, 72);
    assert.equal(claudeOnly.daily[0].tokens, 65);

    const allSources = ipcHandlers.get('db:getUsageStats')(null, { source: 'all' });
    assert.equal(allSources.totalTokens, 217);
    assert.equal(allSources.daily[0].tokens, 210);
    assert.equal(allSources.peakDay.tokens, 210);

    const piOnly = ipcHandlers.get('db:getUsageStats')(null, { source: 'pi' });
    assert.equal(piOnly.totalTokens, 35);
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  }
});

// ADR-0007 has to hold in the product and not only in the round-trip fixture: session detail reads
// a message's calls back through these two queries, and `tool_calls` carries a `(session_id, name)`
// index, so a read that leaves the order to the planner can return a message's calls sorted by
// tool name instead of by the order the provider emitted them. On a store this small the planner
// still picks the message index, so the explicit order those queries carry is pinned by the SQL
// assertion in the Codex-rows test above; this one covers what the rows mean to the detail path.
test('session IPC keeps a message tool calls in insertion order', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-call-order-${Date.now()}`);
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const setup = new DatabaseSync(join(obeliskDir, 'obelisk.sqlite'));
  setup.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  setup.prepare('INSERT INTO sessions (id,source) VALUES (?,?)').run('order:session', 'claude');
  const insertMessage = setup.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, role, text, timestamp, visibility, source, agent_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertCall = setup.prepare(`
    INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  insertMessage.run('order-main', 'order:session', 'assistant', 'assistant', 'two calls', '2026-07-10T12:00:00Z', 'visible', 'claude', null);
  insertMessage.run('order-agent', 'order:session', 'assistant', 'assistant', 'agent calls', '2026-07-10T12:01:00Z', 'visible', 'claude', 'order:agent');
  // Both pairs are inserted in an order the `(session_id, name)` index would reverse.
  insertCall.run('order-main-call-1', 'order-main', 'order:session', 'browser_snapshot', '{}');
  insertCall.run('order-main-call-2', 'order-main', 'order:session', 'browser_console', '{}');
  insertCall.run('order-agent-call-1', 'order-agent', 'order:session', 'write_file', '{}');
  insertCall.run('order-agent-call-2', 'order-agent', 'order:session', 'read_file', '{}');
  setup.close();

  const ipcHandlers = new Map();
  const appHandlers = new Map();

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: captureAppHandlers(appHandlers),
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();

    assert.deepEqual(
      ipcHandlers.get('db:getSessionToolCalls')(null, 'order:session').map(row => row.id),
      ['order-main-call-1', 'order-main-call-2'],
      'a session detail read keeps the calls of one message in source order',
    );
    assert.deepEqual(
      ipcHandlers.get('db:getSubagentToolCalls')(null, 'order:agent').map(row => row.id),
      ['order-agent-call-1', 'order-agent-call-2'],
      'and so does a subagent detail read',
    );
    const patch = ipcHandlers.get('db:getSessionPatch')(null, 'order:session', {});
    const message = patch.changes.messages.find(candidate => candidate.uuid === 'order-main');
    assert.deepEqual(
      message.tool_calls.map(toolCall => toolCall.name),
      ['browser_snapshot', 'browser_console'],
      'which is the order the assembled session detail carries',
    );
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  }
});

test('session catalogue includes older sessions beyond 1000 across providers and resolves exact IDs', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-catalogue-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const setup = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  setup.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  const insert = setup.prepare('INSERT INTO sessions (id, title, project, source, started_at) VALUES (?, ?, ?, ?, ?)');
  setup.exec('BEGIN');
  for (let i = 0; i < 1105; i++) {
    insert.run(`catalogue-${i}`, `Session ${i}`, i < 5 ? 'older-only' : 'active',
      i % 2 ? 'codex' : 'claude', new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString());
  }
  setup.exec('COMMIT');
  setup.exec("UPDATE sessions SET started_at = '2026-01-01T00:00:00.000Z' WHERE CAST(SUBSTR(id, 11) AS INTEGER) < 10");
  setup.exec("UPDATE sessions SET git_branch = 'old-release' WHERE id = 'catalogue-1'");
  setup.close();
  const ipcHandlers = new Map();
  const appHandlers = new Map();
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }
  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({
      app: captureAppHandlers(appHandlers), BrowserWindow: FakeBrowserWindow,
      ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
    }) }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);
  try {
    await importMain();
    const sessions = opts => ipcHandlers.get('db:getSessions')(null, opts);
    const catalogue = sessions({ source: 'all', limit: null });
    assert.equal(catalogue.length, 1105);
    assert.equal(catalogue[0].id, 'catalogue-1104');
    assert.equal(catalogue.at(-1).id, 'catalogue-0');
    assert.equal(sessions({ source: 'all' }).length, 200, 'default bounded callers remain bounded');
    assert.equal(sessions({ source: 'all', limit: 0 }).length, 0);
    assert.equal(sessions({ source: 'codex', limit: null }).length, 552);
    assert.equal(sessions({ source: 'all', project: 'older-only', limit: null }).length, 5);
    assert.deepEqual(sessions({ source: 'all', sessionId: 'catalogue-1', limit: 1 }).map(s => s.id), ['catalogue-1']);
    assert.equal(sessions({ source: 'claude', sessionId: 'catalogue-1' }).length, 0);
    assert.equal(sessions({ source: 'all', sessionId: 'missing' }).length, 0);
    assert.equal(ipcHandlers.get('db:getStats')(null, { source: 'all' }).sessions, 1105);
    const projects = ipcHandlers.get('db:getProjects')(null, { source: 'all' });
    assert.equal(projects.find(p => p.project === 'older-only').session_count, 5);
    assert.equal(projects.reduce((sum, p) => sum + p.session_count, 0), 1105);
    const page = opts => ipcHandlers.get('db:getSessionCatalogue')(null, { source: 'all', ...opts });
    assert.equal(page({ limit: 1000 }).rows.length, 100, 'untrusted IPC cannot request an unbounded page');
    assert.equal(page({ offset: 1000, limit: 100 }).rows[0].id, 'catalogue-104');
    assert.equal(page({ offset: 1100 }).rows.at(-1).id, 'catalogue-0');
    assert.deepEqual(page({ query: 'session 1', project: 'older-only', descending: false }).rows.map(s => s.id), ['catalogue-1']);
    assert.equal(page({ source: 'codex', project: 'older-only' }).total, 2);
    assert.deepEqual(page({ query: 'old-release' }).rows.map(s => s.id), ['catalogue-1']);
    const lastPage = page({ offset: 1100, limit: 5 }).rows.map(s => s.id);
    const previousPage = page({ offset: 1095, limit: 5 }).rows.map(s => s.id);
    assert.equal(new Set([...previousPage, ...lastPage]).size, 10, 'tied timestamps across pages have no duplicates');
    assert.equal(previousPage.at(-1), 'catalogue-5');
    assert.equal(lastPage[0], 'catalogue-4');
    assert.deepEqual([...lastPage].slice(-2), ['catalogue-1', 'catalogue-0']);
    assert.deepEqual(page({ offset: 1105, limit: 5, descending: false }).rows, []);
    assert.deepEqual(page({ offset: 0, limit: 2, descending: false }).rows.map(s => s.id), ['catalogue-0', 'catalogue-1']);
    const activity = ipcHandlers.get('db:getActivitySessions')(null, { from: '2026-01-01', to: '2026-01-02' });
    assert.ok(activity.total >= 2);
    assert.equal(activity.rows.length, Math.min(200, activity.total));
    const update = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    try {
      update.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('École', 'catalogue-0');
      update.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('ÜBER', 'catalogue-2');
      update.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('Συνάντηση', 'catalogue-4');
      update.prepare('UPDATE sessions SET project = ?, git_branch = ? WHERE id = ?').run('ÉQUIPE', 'DÉVELOP', 'catalogue-3');
      update.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('100%_literal\\path', 'catalogue-6');
    } finally { update.close(); }
    for (const [query, id] of [['école', 'catalogue-0'], ['über', 'catalogue-2'], ['συνάντηση', 'catalogue-4'], ['équipe', 'catalogue-3'], ['dévelop', 'catalogue-3'], ['%_literal\\path', 'catalogue-6']]) {
      assert.deepEqual(page({ query }).rows.map(row => row.id), [id],
        'database catalogue search preserves Unicode case-insensitive literal matching');
      assert.equal(page({ query }).total, 1, 'search counts use the same matching semantics');
    }
    assert.equal(page({ query: 'session_' }).total, 0, 'underscore is literal, not a wildcard');

  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  }
});

test('main process migrates an existing app database before source-filtered IPC queries', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-db-migration-${Date.now()}`);
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const { DatabaseSync } = require('node:sqlite');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT,
      started_at TEXT, ended_at TEXT, git_branch TEXT, version TEXT,
      message_count INTEGER DEFAULT 0, jsonl_path TEXT
    );
    CREATE TABLE messages (
      uuid TEXT PRIMARY KEY, session_id TEXT, type TEXT, parent_uuid TEXT,
      timestamp TEXT, role TEXT, text TEXT, content_type TEXT,
      is_meta INTEGER DEFAULT 0, model TEXT,
      is_sidechain INTEGER DEFAULT 0, agent_id TEXT,
      input_tokens INTEGER, output_tokens INTEGER,
      cwd TEXT, skill TEXT, turn_duration_ms INTEGER
    );
    CREATE TABLE memories (
      id TEXT PRIMARY KEY, session_id TEXT, project TEXT,
      message_start TEXT, message_end TEXT,
      path TEXT, anchors TEXT, summary TEXT, created_at TEXT,
      deleted_at TEXT, deleted_reason TEXT
    );
    INSERT INTO sessions (id, title, project, started_at, message_count)
    VALUES ('legacy-session', 'Legacy session', 'quiet-zero', '2026-06-10T10:00:00Z', 1);
  `);
  legacy.close();

  const ipcHandlers = new Map();
  const appHandlers = new Map();

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: captureAppHandlers(appHandlers),
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();

    const sessions = ipcHandlers.get('db:getSessions')(null, {});
    assert.equal(sessions[0].id, 'legacy-session');
    assert.equal(sessions[0].source, 'claude');
    assert.deepEqual(ipcHandlers.get('db:getStats')(null, {}), {
      sessions: 1,
      memories: 0,
      memoriesArchived: 0,
    });
    const migrated = new DatabaseSync(dbPath);
    assert.ok(migrated.prepare('PRAGMA index_list(sessions)').all().some(index => index.name === 'idx_sessions_catalogue_order'));
    assert.ok(migrated.prepare(`EXPLAIN QUERY PLAN SELECT id FROM sessions
      ORDER BY COALESCE(ended_at, started_at) DESC, id DESC LIMIT 100`).all()
      .some(step => step.detail.includes('idx_sessions_catalogue_order')));
    migrated.close();
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  }
});

test('main process keeps schema and memory mutations behind the writer lease', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-migration-lease-${Date.now()}`);
  const obeliskDir = join(home, '.obelisk');
  const dbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const legacy = new DatabaseSync(dbPath);
  legacy.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
  legacy.close();

  const holder = acquireWriterLease({
    lockPath: join(obeliskDir, 'writer.lock.sqlite'),
    openDb: lockPath => new DatabaseSync(lockPath),
  });
  assert.ok(holder);
  const ipcHandlers = new Map();
  const appHandlers = new Map();

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: captureAppHandlers(appHandlers),
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) { ipcHandlers.set(channel, handler); },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();
    const check = new DatabaseSync(dbPath, { readOnly: true });
    const columns = check.prepare('PRAGMA table_info(sessions)').all().map(column => column.name);
    check.close();
    assert.deepEqual(columns, ['id']);
    assert.throws(
      () => ipcHandlers.get('db:archiveMemory')(null, 'memory-1', 'test'),
      /writer is busy/i,
    );
  } finally {
    restore();
    holder.release();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  }
});

test('closing the last macOS window releases background resources until activation', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-window-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows
  Object.defineProperty(process, 'platform', { value: 'darwin' });

  const appHandlers = new Map();
  const serviceEvents = [];
  const workers = [];
  const watchers = [];
  const windows = [];
  let quitCalled = false;

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() { serviceEvents.push('db-close'); }
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
      windows.push(this);
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return windows; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: {
          whenReady: () => Promise.resolve(),
          on(event, handler) { appHandlers.set(event, handler); },
          quit() { quitCalled = true; },
        },
        BrowserWindow: FakeBrowserWindow,
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, {
      namedExports: {
        createAdaptiveWatcher: () => {
          const watcher = {
            close() { serviceEvents.push('watcher-close'); return Promise.resolve(); },
          };
          watchers.push(watcher);
          return watcher;
        },
      },
    }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: () => ({
          start() { serviceEvents.push('service-start'); },
          stop() { serviceEvents.push('service-stop'); },
          idle: async () => { serviceEvents.push('service-idle'); },
          runBuildNow() { serviceEvents.push('service-build'); return Promise.resolve(); },
        }),
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => {
          const worker = { stop() { serviceEvents.push('worker-stop'); } };
          workers.push(worker);
          return worker;
        },
      },
    }],
  ]);

  try {
    await importMain();

    assert.equal(windows.length, 1);
    assert.equal(workers.length, 1);
    assert.equal(watchers.length, 1);

    windows.length = 0;
    appHandlers.get('window-all-closed')();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(quitCalled, false);
    assert.ok(serviceEvents.includes('service-stop'));
    assert.ok(serviceEvents.includes('worker-stop'));
    assert.ok(serviceEvents.includes('watcher-close'));
    assert.ok(serviceEvents.includes('db-close'));

    appHandlers.get('activate')();
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(windows.length, 1);
    assert.equal(workers.length, 2);
    assert.equal(watchers.length, 2);
    assert.equal(serviceEvents.filter(e => e === 'service-start').length, 2);
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings rebuild reopens the database from the configured Claude path', async () => {
  const home = makeTempDir(`obelisk-main-settings-${Date.now()}`);
  const defaultClaudeDir = join(home, '.claude');
  const customClaudeDir = join(home, 'custom-claude');
  const customCodexDir = join(home, 'custom-codex');
  mkdirSync(defaultClaudeDir, { recursive: true });
  mkdirSync(customClaudeDir, { recursive: true });
  mkdirSync(customCodexDir, { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(defaultClaudeDir, 'obelisk.sqlite'), '');
  writeFileSync(join(customClaudeDir, 'obelisk.sqlite'), 'legacy custom db');
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    claudeDir: customClaudeDir,
    codexDir: customCodexDir,
  }));

  const originalHome = process.env.HOME;

  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const openedDbPaths = [];
  const buildCalls = [];
  const serviceEvents = [];
  const sent = [];
  const promotedHints = [];
  let competingLeaseDuringBuild;
  let publishRebuild = false;

  class FakeDatabase {
    function() {}
    constructor(dbPath) {
      this.lockDb = dbPath.endsWith('writer.lock.sqlite') ? new DatabaseSync(dbPath) : null;
      openedDbPaths.push(dbPath);
    }
    pragma() {}
    exec(sql) { return this.lockDb?.exec(sql); }
    close() { this.lockDb?.close(); }
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = {
        on() {},
        setWindowOpenHandler() {},
        getURL() { return ''; },
        setZoomLevel() {},
        openDevTools() {},
        send(channel, payload) { sent.push({ channel, payload }); },
      };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return [new FakeBrowserWindow()]; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: () => ({
          start() { serviceEvents.push('start'); },
          stop() { serviceEvents.push('stop'); },
          idle: async () => { serviceEvents.push('idle'); },
          runBuildNow() { serviceEvents.push('runBuildNow'); return Promise.resolve(); },
          promoteWatchHints(hints) { promotedHints.push(hints); },
        }),
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: async (args) => {
            serviceEvents.push('build');
            buildCalls.push(args);
            const competingLease = acquireWriterLease({
              lockPath: args.writerLeasePath,
              openDb: lockPath => new DatabaseSync(lockPath),
            });
            competingLeaseDuringBuild = Boolean(competingLease);
            competingLease?.release();
            writeFileSync(args.dbPath, 'rebuilt temp db');
            return {
              files: 2,
              affectedSessionIds: ['session-1', 'session-2'],
              complete: publishRebuild,
              reason: publishRebuild ? undefined : 'incomplete_snapshot',
              inventoryIssues: [],
              skippedFiles: publishRebuild
                ? []
                : [{
                    provider: 'pi',
                    path: '/tmp/pi/structurally-invalid.jsonl',
                    error: 'Malformed Pi message at line 2',
                  }],
              watchHints: publishRebuild ? ['/hint/live-session.jsonl'] : [],
            };
          },
          stop() { return Promise.resolve(); },
        }),
      },
    }],
  ]);

  try {
    await importMain();

    const rebuild = ipcHandlers.get('settings:rebuildIndex');
    assert.equal(typeof rebuild, 'function');
    const liveDbPath = join(home, '.obelisk', 'obelisk.sqlite');
    const beforeIncomplete = require('node:fs').readFileSync(liveDbPath, 'utf8');
    const incomplete = await rebuild();
    assert.equal(incomplete.complete, false);
    assert.ok(
      serviceEvents.includes('runBuildNow'),
      'a rebuild without hints schedules a reconciling build to reseed the hot set',
    );
    assert.deepEqual(sent.findLast(message => message.channel === 'obelisk:index-updated'), {
      channel: 'obelisk:index-updated',
      payload: {
        affectedSessionIds: ['session-1', 'session-2'],
        sourceIssues: [{
          provider: 'pi',
          path: '/tmp/pi/structurally-invalid.jsonl',
          error: 'Malformed Pi message at line 2',
        }],
      },
    });
    assert.equal(
      require('node:fs').readFileSync(liveDbPath, 'utf8'),
      beforeIncomplete,
      'an incomplete temp database must not replace the live database',
    );

    publishRebuild = true;
    await rebuild();
    assert.deepEqual(
      sent.findLast(message => message.channel === 'obelisk:index-updated').payload.sourceIssues,
      [],
    );

    assert.equal(buildCalls.at(-1).claudeDir, customClaudeDir);
    assert.equal(buildCalls.at(-1).projectsDir, join(customClaudeDir, 'projects'));
    assert.equal(buildCalls.at(-1).codexDir, customCodexDir);
    assert.notEqual(buildCalls.at(-1).dbPath, liveDbPath);
    assert.equal(buildCalls.at(-1).preserveDbPath, liveDbPath);
    assert.equal(buildCalls.at(-1).writerLeasePath, join(home, '.obelisk', 'writer.lock.sqlite'));
    assert.equal(buildCalls.at(-1).writerLeaseMode, 'caller-held');
    assert.equal(competingLeaseDuringBuild, false);
    assert.equal(openedDbPaths.at(-1), liveDbPath);
    assert.equal(
      require('node:fs').readFileSync(liveDbPath, 'utf8'),
      'rebuilt temp db',
    );
    assert.ok(serviceEvents.indexOf('build') > serviceEvents.indexOf('stop'));
    assert.deepEqual(promotedHints, [['/hint/live-session.jsonl']],
      'a successful rebuild seeds the recreated watcher with its watch hints');
    const postRebuildLease = acquireWriterLease({
      lockPath: join(home, '.obelisk', 'writer.lock.sqlite'),
      openDb: lockPath => new DatabaseSync(lockPath),
    });
    assert.ok(postRebuildLease);
    postRebuildLease.release();
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings rebuild keeps the existing database after a worker failure', async () => {
  const home = makeTempDir(`obelisk-main-settings-rebuild-failure-${Date.now()}`);
  const customClaudeDir = join(home, 'custom-claude');
  const customCodexDir = join(home, 'custom-codex');
  mkdirSync(customClaudeDir, { recursive: true });
  mkdirSync(customCodexDir, { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(customClaudeDir, 'obelisk.sqlite'), 'legacy custom db');
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    claudeDir: customClaudeDir,
    codexDir: customCodexDir,
  }));

  const originalHome = process.env.HOME;

  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const openedDbPaths = [];
  const closedDbPaths = [];
  const serviceEvents = [];

  class FakeDatabase {
    function() {}
    constructor(dbPath) {
      this.dbPath = dbPath;
      this.lockDb = dbPath.endsWith('writer.lock.sqlite') ? new DatabaseSync(dbPath) : null;
      if (!this.lockDb) openedDbPaths.push(dbPath);
    }
    pragma() {}
    exec(sql) { return this.lockDb?.exec(sql); }
    close() {
      if (this.lockDb) this.lockDb.close();
      else closedDbPaths.push(this.dbPath);
    }
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: () => ({
          start() { serviceEvents.push('start'); },
          stop() { serviceEvents.push('stop'); },
          idle: async () => { serviceEvents.push('idle'); },
          runBuildNow() { serviceEvents.push('runBuildNow'); return Promise.resolve(); },
        }),
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: async () => {
            serviceEvents.push('build');
            throw new Error('worker exploded');
          },
          stop() {},
        }),
      },
    }],
  ]);

  try {
    await importMain();

    const rebuild = ipcHandlers.get('settings:rebuildIndex');
    const openCountBeforeRebuild = openedDbPaths.length;
    await assert.rejects(() => rebuild(), /worker exploded/);

    const expectedDbPath = join(home, '.obelisk', 'obelisk.sqlite');
    assert.equal(openedDbPaths.at(-1), expectedDbPath);
    assert.equal(openedDbPaths.length, openCountBeforeRebuild);
    assert.equal(closedDbPaths.includes(expectedDbPath), false);
    assert.equal(
      require('node:fs').readFileSync(expectedDbPath, 'utf8'),
      'legacy custom db',
    );
    assert.ok(serviceEvents.indexOf('build') > serviceEvents.indexOf('stop'));
    assert.ok(serviceEvents.lastIndexOf('start') > serviceEvents.indexOf('build'));
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings rebuild cancels an in-flight background build instead of waiting for it', async () => {
  const home = makeTempDir(`obelisk-main-settings-rebuild-cancel-${Date.now()}`);
  const customClaudeDir = join(home, 'custom-claude');
  const customCodexDir = join(home, 'custom-codex');
  mkdirSync(customClaudeDir, { recursive: true });
  mkdirSync(customCodexDir, { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(customClaudeDir, 'obelisk.sqlite'), 'legacy custom db');
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    claudeDir: customClaudeDir,
    codexDir: customCodexDir,
  }));

  const originalHome = process.env.HOME;

  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const serviceEvents = [];
  let buildIndexCalls = 0;

  class FakeDatabase {
    function() {}
    constructor(dbPath) {
      this.lockDb = dbPath.endsWith('writer.lock.sqlite') ? new DatabaseSync(dbPath) : null;
    }
    pragma() {}
    exec(sql) { return this.lockDb?.exec(sql); }
    close() { this.lockDb?.close(); }
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: () => ({
          start() { serviceEvents.push('start'); },
          stop() { serviceEvents.push('stop'); },
          idle: async () => new Promise(() => {}),
          runBuildNow() { serviceEvents.push('runBuildNow'); return Promise.resolve(); },
        }),
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: async (args) => {
            serviceEvents.push(`build-${++buildIndexCalls}`);
            writeFileSync(args.dbPath, 'rebuilt temp db');
            return { files: 2, affectedSessionIds: [], complete: true };
          },
          stop() {
            serviceEvents.push('worker-stop');
            return Promise.resolve();
          },
        }),
      },
    }],
  ]);

  try {
    await importMain();

    const rebuild = ipcHandlers.get('settings:rebuildIndex');
    const outcome = await Promise.race([
      rebuild().then(() => 'done'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 20)),
    ]);

    assert.equal(outcome, 'done');
    assert.ok(serviceEvents.indexOf('worker-stop') > serviceEvents.indexOf('stop'));
    assert.ok(serviceEvents.some(event => event.startsWith('build-')));
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings changes during rebuild keep one watcher and re-enable with a catch-up build', async () => {
  const home = makeTempDir(`obelisk-main-settings-rebuild-race-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({ autoRefresh: true }));
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const services = [];
  let finishRebuild;

  class FakeDatabase {
    function() {}
    constructor(dbPath) {
      this.lockDb = dbPath.endsWith('writer.lock.sqlite') ? new DatabaseSync(dbPath) : null;
    }
    pragma() {}
    exec(sql) { return this.lockDb?.exec(sql); }
    close() { this.lockDb?.close(); }
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: () => {
          const service = {
            starts: [],
            stops: 0,
            start(options) { this.starts.push(options); },
            stop() { this.stops += 1; },
            idle: async () => {},
            runBuildNow() { return Promise.resolve(); },
          };
          services.push(service);
          return service;
        },
      },
    }],
    [INDEXER_WORKER_URL, {
      namedExports: {
        createWorkerBuildIndex: () => ({
          buildIndex: () => new Promise(resolve => {
            finishRebuild = () => resolve({
              files: 0,
              affectedSessionIds: [],
              complete: false,
              deferred: false,
              inventoryIssues: [],
              skippedFiles: [],
              reason: 'incomplete_snapshot',
            });
          }),
          stop() { return Promise.resolve(); },
        }),
      },
    }],
  ]);

  try {
    await importMain();
    assert.equal(services.length, 1);

    const rebuildPromise = ipcHandlers.get('settings:rebuildIndex')();
    await new Promise(resolve => setImmediate(resolve));
    await ipcHandlers.get('settings:set')(null, 'autoRefresh', false);
    await ipcHandlers.get('settings:set')(null, 'autoRefresh', true);

    assert.equal(services.length, 2);
    assert.deepEqual(services[1].starts, [{ buildOnStart: true }]);
    finishRebuild();
    await rebuildPromise;

    assert.equal(services.length, 2, 'the rebuild finally block reused the current service');
    assert.equal(services[0].stops, 1);
    assert.equal(services[1].stops, 0);
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});


test('main process watches OBELISK_DIR as a tree target and debounces recap notifications', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-watch-retry-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  let watcherOptions = null;
  const windows = [];
  const sent = [];

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = {
        on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {},
        send(channel, payload) { sent.push({ channel, payload }); },
      };
      windows.push(this);
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return windows; }
    static fromWebContents() { return null; }
  }

  const { createAdaptiveWatcher: realCreateAdaptiveWatcher } = await import('../packages/adaptive-watcher/src/index.ts');
  let liveWatcher = null;
  let emitObeliskEvent = null;
  writeFileSync(join(home, '.obelisk', 'notes.txt'), 'stray');

  mock.timers.enable({ apis: ['setTimeout'] });
  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({ BrowserWindow: FakeBrowserWindow }) }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, {
      namedExports: {
        createAdaptiveWatcher: (options) => {
          watcherOptions = options;
          liveWatcher = realCreateAdaptiveWatcher({
            ...options,
            subscribe: async (_root, cb) => {
              emitObeliskEvent = cb;
              return { unsubscribe: async () => {} };
            },
          });
          return liveWatcher;
        },
      },
    }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();
    assert.ok(watcherOptions, 'the OBELISK_DIR watcher was created');
    assert.deepEqual(watcherOptions.targets, [{
      kind: 'tree',
      path: join(home, '.obelisk'),
      filter: /\.(?:md|json)$/,
      hot: false,
    }]);
    assert.deepEqual(watcherOptions.coalesce, { debounceMs: 300 });
    const establishDeadline = Date.now() + 2000;
    while (emitObeliskEvent === null && Date.now() < establishDeadline) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(emitObeliskEvent !== null, 'OBELISK_DIR tree subscription established');

    // A recap markdown invalidation notifies windows after the writes settle:
    // true trailing debounce — the timer resets on every event.
    const recapFile = join(home, '.obelisk', 'recap', 'week.md');
    emitObeliskEvent(null, [{ type: 'update', path: recapFile }]);
    mock.timers.tick(200);
    emitObeliskEvent(null, [{ type: 'update', path: recapFile }]);
    mock.timers.tick(299);
    assert.equal(sent.length, 0, 'a continuous write burst has not notified yet');
    mock.timers.tick(1);
    assert.equal(sent.length, 1, 'notification fires 300 ms after the LAST event, not the first');
    assert.equal(sent[0].channel, 'obelisk:recap-updated');
    assert.equal(sent[0].payload, recapFile);

    // Non-recap extensions never notify.
    emitObeliskEvent(null, [{ type: 'create', path: join(home, '.obelisk', 'notes.txt') }]);
    const statDeadline = Date.now() + 30;
    while (Date.now() < statDeadline) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(1000);
    assert.equal(sent.length, 1, 'a .txt change does not notify');
  } finally {
    await liveWatcher?.close();
    restore();
    mock.timers.reset();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('the win:control IPC applies only whitelisted window actions to the sender window', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-window-control-${Date.now()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();
  const windowCalls = [];
  const windows = [];
  let maximized = false;

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = {
        on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {},
      };
      windows.push(this);
    }
    on() {}
    loadFile() {}
    loadURL() {}
    close() { windowCalls.push('close'); }
    minimize() { windowCalls.push('minimize'); }
    maximize() { windowCalls.push('maximize'); maximized = true; }
    unmaximize() { windowCalls.push('unmaximize'); maximized = false; }
    isMaximized() { return maximized; }
    static getAllWindows() { return windows; }
    static fromWebContents() { return windows[0] ?? null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();

    const handler = ipcHandlers.get('win:control');
    assert.equal(typeof handler, 'function', 'the main process registers one win:control handler');

    // The window always comes from the sender; a renderer-supplied argument is ignored.
    assert.equal(handler({ sender: {} }, 'minimize', 'window-from-the-renderer'), null);
    assert.deepEqual(windowCalls, ['minimize']);

    assert.equal(handler({ sender: {} }, 'toggle-maximize'), null);
    assert.deepEqual(windowCalls, ['minimize', 'maximize'], 'an unmaximized window maximizes');
    assert.equal(handler({ sender: {} }, 'toggle-maximize'), null);
    assert.deepEqual(windowCalls, ['minimize', 'maximize', 'unmaximize'], 'a maximized window restores');

    assert.equal(handler({ sender: {} }, 'close'), null);
    assert.deepEqual(windowCalls, ['minimize', 'maximize', 'unmaximize', 'close'], 'close stays win.close()');

    assert.throws(
      () => handler({ sender: {} }, 'explode'),
      /win:control accepts 'minimize', 'toggle-maximize', or 'close'/,
    );
    assert.deepEqual(windowCalls, ['minimize', 'maximize', 'unmaximize', 'close'], 'an unknown action changes nothing');
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});


// Loads the app main module against a throwaway home so a test can drive the real
// settings IPC handlers. Mirrors loadMainForWindowFlags, but returns the captured
// handlers and the temp home instead of the opened windows.
async function loadMainForSettings({ settingsText } = {}) {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-settings-${Date.now()}-${Math.random()}`);
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  if (settingsText !== undefined) {
    writeFileSync(join(home, '.obelisk', 'settings.json'), settingsText);
  }
  process.env.HOME = home;
  process.env.USERPROFILE = home; // os.homedir() reads USERPROFILE on Windows

  const ipcHandlers = new Map();

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = {
        on() {},
        setWindowOpenHandler() {},
        getURL() { return ''; },
        setZoomLevel() {},
        openDevTools() {},
        send() {},
      };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        app: {
          whenReady: () => Promise.resolve(),
          on() {},
          quit() {},
          getVersion: () => '9.8.7-test',
        },
        BrowserWindow: FakeBrowserWindow,
        ipcMain: {
          handle(channel, handler) {
            ipcHandlers.set(channel, handler);
          },
        },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  const cleanup = () => {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  };

  try {
    await importMain();
  } catch (error) {
    cleanup();
    throw error;
  }
  return { ipcHandlers, home, cleanup };
}

function corruptSettingsBackups(home) {
  return readdirSync(join(home, '.obelisk')).filter(name => name.startsWith('settings.json.corrupt-'));
}

// A settings file the shared reader rejects cannot be read back, so overwriting it is the
// only practical way to recover — the app has to keep working. What must not happen is the
// previous content vanishing silently, so it is moved aside and the user is told where it
// went. The notice has to come back on the save itself: the editor path does not reload
// settings afterwards, so a notice only on settings:get would never be seen.
test('saving over a corrupt settings file preserves it aside and reports where', async () => {
  // Unparseable: a Windows path written with single backslashes, the shape a hand edit
  // produces. JSON.stringify always escapes them, so only manual edits look like this.
  // One backslash built from its char code: a literal backslash is easy to lose to
  // editor/tool escaping, and a fixture that silently stays valid would make this test
  // pass for the wrong reason. The assertion below pins it as unparseable.
  const backslash = String.fromCharCode(92);
  const corruptText = [
    '{',
    '  "providerRoots": {',
    `    "claude": "C:${backslash}Users${backslash}probe${backslash}.claude"`,
    '  },',
    '  "editorScheme": "cursor"',
    '}',
  ].join('\n');
  assert.throws(() => JSON.parse(corruptText), 'the fixture must be unparseable');

  const { ipcHandlers, home, cleanup } = await loadMainForSettings({ settingsText: corruptText });
  try {
    const saveResult = await ipcHandlers.get('settings:set')(null, 'editorScheme', 'zed');

    const backups = corruptSettingsBackups(home);
    assert.equal(backups.length, 1, 'the unparseable file was moved aside exactly once');
    assert.equal(
      readFileSync(join(home, '.obelisk', backups[0]), 'utf8'),
      corruptText,
      'the preserved copy is byte-identical to the file the user had',
    );

    const saved = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.deepEqual(saved, { editorScheme: 'zed' }, 'the save itself behaves exactly as before');

    const settings = await ipcHandlers.get('settings:get')();
    assert.match(settings.settingsRecovery, /could not be read/);
    assert.ok(
      settings.settingsRecovery.includes(backups[0]),
      'the notice names the path the previous file was preserved at',
    );
    assert.equal(
      saveResult.settingsRecovery,
      settings.settingsRecovery,
      'the save response carries the notice, so a save that does not reload settings still shows it',
    );
  } finally {
    cleanup();
  }
});

test('saving over a valid settings file keeps every other setting and reports no recovery', async () => {
  const validText = JSON.stringify({
    providerRoots: { pi: '/custom/pi' },
    editorScheme: 'cursor',
    autoRefresh: true,
  });

  const { ipcHandlers, home, cleanup } = await loadMainForSettings({ settingsText: validText });
  try {
    await ipcHandlers.get('settings:set')(null, 'editorScheme', 'zed');

    assert.deepEqual(corruptSettingsBackups(home), [], 'a parseable file is never moved aside');

    const saved = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.equal(saved.editorScheme, 'zed');
    assert.deepEqual(saved.providerRoots, { pi: '/custom/pi' }, 'unrelated settings survive');
    assert.equal(saved.autoRefresh, true);

    const settings = await ipcHandlers.get('settings:get')();
    assert.equal(settings.settingsRecovery, null, 'no recovery notice when nothing was preserved');
  } finally {
    cleanup();
  }
});

// The reader rejects more than malformed syntax, and every file it rejects is rebuilt from {}
// by the save below. A structural rejection that parses is therefore the same #42 loss, and
// must be preserved for the same reason: this fixture's recapDir would otherwise be gone,
// with no backup and no notice.
test('saving over settings the reader rejects for its structure preserves it too', async () => {
  const structuralText = JSON.stringify({
    providerRoots: [],
    recapDir: '/valuable/recaps',
    editorScheme: 'cursor',
  });
  assert.doesNotThrow(() => JSON.parse(structuralText), 'the fixture is valid JSON');

  const { ipcHandlers, home, cleanup } = await loadMainForSettings({ settingsText: structuralText });
  try {
    const saveResult = await ipcHandlers.get('settings:set')(null, 'editorScheme', 'zed');

    const backups = corruptSettingsBackups(home);
    assert.equal(backups.length, 1, 'the rejected file was moved aside');
    assert.equal(
      readFileSync(join(home, '.obelisk', backups[0]), 'utf8'),
      structuralText,
      'the recap directory the user configured is still recoverable from the backup',
    );
    assert.match(saveResult.settingsRecovery, /could not be read/);
    assert.ok(saveResult.settingsRecovery.includes(backups[0]));
  } finally {
    cleanup();
  }
});

// The refusal has to hold at the entry point the renderer actually calls, not only inside
// the preservation helper: it is this handler that has to stop before savePersistedSettings
// replaces the file. Reaching that through the real entry point needs a real filesystem
// fault -- node:test cannot mock a builtin module, and the main module exports nothing to
// inject through -- so the settings directory is made read-only instead.
//
// That needs POSIX directory permissions. On Windows chmod on a directory does not stop a
// rename inside it (measured, not assumed), so this is skipped there;
// tests/settings-preservation.test.mjs covers the same behaviour on every platform.
test('a save is refused and the file left alone when the rejected file cannot be preserved', {
  skip: process.platform === 'win32',
}, async (t) => {
  const corruptText = '{ not json';
  const { ipcHandlers, home, cleanup } = await loadMainForSettings({ settingsText: corruptText });
  const obeliskDir = join(home, '.obelisk');
  const settingsPath = join(obeliskDir, 'settings.json');
  chmodSync(obeliskDir, 0o555);
  try {
    // Probe the exact syscall the fix depends on, rather than assuming the mode took: a
    // privileged user, or a filesystem that ignores the mode, would otherwise leave the
    // test asserting against a fault that was never injected.
    const probeSource = join(home, 'write-probe');
    writeFileSync(probeSource, '');
    try {
      renameSync(probeSource, join(obeliskDir, 'write-probe'));
      rmSync(join(obeliskDir, 'write-probe'), { force: true });
      t.skip('a mode-0555 directory does not block a rename here');
      return;
    } catch {
      // Expected: the read-only directory refused the rename.
    }

    await assert.rejects(
      () => ipcHandlers.get('settings:set')(null, 'editorScheme', 'zed'),
      /could not back up/,
      'the save must not proceed without a preserved copy',
    );
    assert.equal(
      readFileSync(settingsPath, 'utf8'),
      corruptText,
      'the only copy of the user bytes is still where it was',
    );
    assert.deepEqual(
      corruptSettingsBackups(home),
      [],
      'nothing was moved aside, so nothing was replaced either',
    );
  } finally {
    chmodSync(obeliskDir, 0o755);
    cleanup();
  }
});

for (const corrupt of [false, true]) {
  test(`concurrent settings saves preserve both changes${corrupt ? ' while backing up a rejected file once' : ''}`, async () => {
    const original = corrupt ? '{broken' : JSON.stringify({ editorScheme: 'vscode', recapDir: '/before' });
    const { ipcHandlers, home, cleanup } = await loadMainForSettings({ settingsText: original });
    try {
      const save = ipcHandlers.get('settings:set');
      await Promise.all([
        save(null, 'editorScheme', 'zed'),
        save(null, 'recapDir', '/after'),
      ]);
      const saved = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
      assert.equal(saved.editorScheme, 'zed');
      assert.equal(saved.recapDir, '/after');
      const backups = corruptSettingsBackups(home);
      assert.equal(backups.length, corrupt ? 1 : 0);
      if (corrupt) assert.equal(readFileSync(join(home, '.obelisk', backups[0]), 'utf8'), original);
    } finally {
      cleanup();
    }
  });
}

test('a refused settings save does not poison the next queued save', async () => {
  const { ipcHandlers, home, cleanup } = await loadMainForSettings({
    settingsText: JSON.stringify({ editorScheme: 'vscode', recapDir: '/before' }),
  });
  try {
    const save = ipcHandlers.get('settings:set');
    const results = await Promise.allSettled([
      save(null, 'recapDir', 1n),
      save(null, 'editorScheme', 'zed'),
    ]);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].status, 'fulfilled');
    const saved = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.equal(saved.editorScheme, 'zed');
    assert.equal(saved.recapDir, '/before');
  } finally {
    cleanup();
  }
});

test('multi-root providerRoots.claude array survives unrelated settings saves and rejects single-path overwrite', async () => {
  const rootA = makeTempDir('obelisk-settings-claude-a-');
  const rootB = makeTempDir('obelisk-settings-claude-b-');
  const missingRoot = join(rootA, 'does-not-exist');
  const { ipcHandlers, home, cleanup } = await loadMainForSettings({
    settingsText: JSON.stringify({
      providerRoots: { claude: [rootA, rootB] },
      editorScheme: 'vscode',
    }),
  });
  try {
    // Unrelated settings save preserves the array verbatim
    await ipcHandlers.get('settings:set')(null, 'editorScheme', 'cursor');
    const saved = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.deepEqual(saved.providerRoots.claude, [rootA, rootB]);
    assert.equal(saved.editorScheme, 'cursor');

    // Single-string overwrite via IPC is refused
    await assert.rejects(
      () => ipcHandlers.get('settings:set')(null, 'providerRoots.claude', rootA),
      /Multiple Claude roots/,
    );
    const afterRefusal = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.deepEqual(afterRefusal.providerRoots.claude, [rootA, rootB]);

    // settings:get exposes multiRoot + paths and detects when a configured root is missing
    let payload = await ipcHandlers.get('settings:get')();
    let claudeSource = payload.sources.find((s) => s.id === 'claude');
    assert.equal(claudeSource.multiRoot, true);
    assert.deepEqual(claudeSource.paths, [rootA, rootB]);
    assert.equal(claudeSource.exists, true);

    writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
      providerRoots: { claude: [rootA, missingRoot] },
    }));
    payload = await ipcHandlers.get('settings:get')();
    claudeSource = payload.sources.find((s) => s.id === 'claude');
    assert.equal(claudeSource.multiRoot, true);
    assert.equal(claudeSource.exists, false);
    assert.equal(claudeSource.status, 'error');
    assert.match(claudeSource.statusText, /Folder not found/);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
    cleanup();
  }
});

// Loads the real main process over a real index, so a test can break the index underneath it
// the way a damaged or foreign database would, and watch what the renderer is told.
async function loadMainOverRealIndex(seed) {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir(`obelisk-main-index-errors-${Date.now()}-${Math.random()}`);
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const setup = new DatabaseSync(dbPath);
  setup.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  seed?.(setup, home);
  setup.close();

  const ipcHandlers = new Map();
  const appHandlers = new Map();
  const openedUrls = [];
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }
  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({
      app: captureAppHandlers(appHandlers), BrowserWindow: FakeBrowserWindow,
      ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
      shell: { openExternal: async (url) => { openedUrls.push(url); } },
    }) }],
    [DATABASE_URL, { defaultExport: SqliteCompatDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);
  const cleanup = async () => {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    await closeMainProcessDb(appHandlers);
    rmSync(home, { recursive: true, force: true });
  };
  try {
    await importMain();
  } catch (error) {
    await cleanup();
    throw error;
  }
  const breakIndex = (sql) => {
    const external = new DatabaseSync(dbPath);
    external.exec(sql);
    external.close();
  };
  return { ipcHandlers, home, openedUrls, breakIndex, cleanup };
}

// Settings must keep loading when the index is unreadable, but zero counts alone would read
// as an empty index. The failure has to reach the page.
test('settings reports an unreadable index instead of showing empty counts', async () => {
  const { ipcHandlers, breakIndex, cleanup } = await loadMainOverRealIndex();
  try {
    assert.equal((await ipcHandlers.get('settings:get')()).indexError, null, 'a healthy index reports no error');

    breakIndex('DROP TABLE memories');
    const settings = await ipcHandlers.get('settings:get')();
    assert.match(settings.indexError, /no such table: memories/);
    assert.ok(Array.isArray(settings.sources), 'the rest of Settings still loads');
  } finally {
    await cleanup();
  }
});

// An index failure used to look like "this session recorded no roots", so the click silently
// did nothing. It must reach the caller as the database error it is.
test('opening a file reference surfaces an index failure instead of refusing silently', async () => {
  let project;
  const { ipcHandlers, openedUrls, breakIndex, cleanup } = await loadMainOverRealIndex((setup, home) => {
    mkdirSync(join(home, 'project'), { recursive: true });
    // Containment compares the file's realpath; macOS temp dirs sit behind /var -> /private/var.
    project = realpathSync(join(home, 'project'));
    writeFileSync(join(project, 'notes.txt'), 'x');
    setup.prepare('INSERT INTO sessions (id, project_path) VALUES (?, ?)').run('ref-session', project);
    setup.prepare(`INSERT INTO messages (uuid, session_id, type, cwd) VALUES ('ref-m1', 'ref-session', 'user', ?)`)
      .run(project);
  });
  const ref = { sessionId: 'ref-session', path: 'notes.txt', cwd: project };
  try {
    const opened = await ipcHandlers.get('file-ref:open')(null, ref);
    assert.equal(opened.opened, true, 'a reference inside the recorded cwd opens');
    assert.equal(openedUrls.length, 1);

    breakIndex('DROP TABLE messages');
    await assert.rejects(() => ipcHandlers.get('file-ref:open')(null, ref), /no such table: messages/);
    assert.equal(openedUrls.length, 1, 'nothing is opened on a failed lookup');
  } finally {
    await cleanup();
  }
});

test('Memory file IPC opens at the referenced line and rechecks a target after rendering', async () => {
  const href = '../../docs/design.md:42';
  let target;
  const { ipcHandlers, openedUrls, cleanup } = await loadMainOverRealIndex((setup, home) => {
    const project = join(home, 'project');
    const alias = join(home, 'project-alias');
    const memoryDir = join(project, '.obelisk', 'memories');
    const memoryPath = join(memoryDir, 'note.md');
    target = join(project, 'docs', 'design.md');
    mkdirSync(memoryDir, { recursive: true });
    mkdirSync(join(project, 'docs'), { recursive: true });
    symlinkSync(project, alias, 'junction');
    writeFileSync(memoryPath, '[design](../../docs/design.md:42)');
    writeFileSync(target, 'design');
    writeFileSync(join(memoryDir, 'Makefile'), 'all:');
    writeFileSync(join(project, 'docs', 'linked.md'), 'linked');
    setup.prepare('INSERT INTO sessions (id, project_path) VALUES (?, ?)').run('project-session', alias);
    setup.prepare('INSERT INTO memories (id, path) VALUES (?, ?)').run('memory-file-ipc', memoryPath);
    setup.prepare('INSERT INTO memories (id, path, session_id) VALUES (?, ?, ?)').run(
      'linked-memory', join(project, 'docs', 'linked.md'), 'project-session',
    );
  });
  try {
    const resolve = ipcHandlers.get('db:resolveMemoryFileReferences');
    const open = ipcHandlers.get('memory-file-ref:open');
    const ref = { memoryId: 'memory-file-ipc', href };
    assert.deepEqual(await resolve(null, ref.memoryId, [href, '../../docs/missing.md']), [href]);
    assert.equal((await open(null, ref)).opened, true);
    assert.equal(openedUrls.length, 1);
    const url = new URL(openedUrls[0]);
    assert.equal(url.protocol, 'vscode:');
    assert.equal(url.host, 'file');
    assert.equal(url.pathname, `${pathToFileURL(await realpath(target)).pathname}:42`);
    assert.equal((await open(null, { memoryId: 'linked-memory', href: 'design.md:42' })).opened, true);
    assert.equal(openedUrls.at(-1), openedUrls[0]);
    const makefile = await open(null, { memoryId: 'memory-file-ipc', href: 'Makefile:7' });
    assert.equal(makefile.opened, true);
    assert.equal(openedUrls.at(-1), `vscode://file${pathToFileURL(makefile.path).pathname}:7`);
    rmSync(target);
    assert.deepEqual(await open(null, ref), { opened: false });
    assert.equal(openedUrls.length, 3);
  } finally {
    await cleanup();
  }
});

// A rebuilt index is renamed over the live one. A stale -wal left beside it would be replayed
// into the new file on open, so a sidecar that cannot be removed must stop the swap.
test('a rebuild that cannot remove the live WAL fails and leaves the live index alone', async () => {
  const home = makeTempDir(`obelisk-main-rebuild-wal-${Date.now()}`);
  const obeliskDir = join(home, '.obelisk');
  const liveDbPath = join(obeliskDir, 'obelisk.sqlite');
  mkdirSync(obeliskDir, { recursive: true });
  writeFileSync(liveDbPath, 'live db');
  // A non-empty directory is a portable stand-in for a sidecar the OS refuses to delete.
  mkdirSync(join(`${liveDbPath}-wal`, 'held'), { recursive: true });
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const ipcHandlers = new Map();
  class FakeDatabase {
    constructor(dbPath) {
      this.lockDb = dbPath.endsWith('writer.lock.sqlite') ? new DatabaseSync(dbPath) : null;
    }
    function() {}
    pragma() {}
    exec(sql) { return this.lockDb?.exec(sql); }
    close() { this.lockDb?.close(); }
    prepare() { return { get: () => null, all: () => [], run: () => ({}) }; }
  }
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }
  const restore = registerMocks([
    [ELECTRON_URL, { namedExports: electronNamespace({
      BrowserWindow: FakeBrowserWindow,
      ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
    }) }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: {
      createWorkerBuildIndex: () => ({
        buildIndex: async (args) => {
          writeFileSync(args.dbPath, 'rebuilt temp db');
          return { files: 1, affectedSessionIds: [], complete: true, inventoryIssues: [], skippedFiles: [], watchHints: [] };
        },
        stop() { return Promise.resolve(); },
      }),
    } }],
  ]);

  try {
    await importMain();
    await assert.rejects(() => ipcHandlers.get('settings:rebuildIndex')(), /directory/i);
    assert.equal(readFileSync(liveDbPath, 'utf8'), 'live db', 'the live index was not replaced');
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});

test('main process watches all configured providerRoots.codex roots, honors CODEX_HOME, and preserves codex root arrays on save', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const originalCodexHome = process.env.CODEX_HOME;
  const home = makeTempDir(`obelisk-main-codex-roots-${Date.now()}`);
  const missingFirst = join(home, 'codex-missing');
  const existingSecond = join(home, 'codex-work');
  const envCodex = join(home, 'codex-env');
  mkdirSync(join(existingSecond, 'sessions'), { recursive: true });
  mkdirSync(join(envCodex, 'sessions'), { recursive: true });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'obelisk.sqlite'), '');
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    providerRoots: { codex: [missingFirst, existingSecond] },
  }));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = envCodex;

  const serviceOptions = [];
  const ipcHandlers = new Map();

  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }

  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }

  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, {
      namedExports: {
        createWatchRunner: (options) => {
          serviceOptions.push(options);
          return { start() {}, stop() {}, idle: async () => {}, runBuildNow: () => Promise.resolve() };
        },
      },
    }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();
    assert.equal(serviceOptions.length, 1);
    for (const root of [missingFirst, existingSecond]) {
      assert.ok(serviceOptions[0].watchTargets.some((t) => t.kind === 'tree' && t.path === join(root, 'sessions')));
      assert.ok(serviceOptions[0].watchTargets.some((t) => t.kind === 'tree' && t.path === join(root, 'archived_sessions')));
      assert.ok(serviceOptions[0].watchTargets.some((t) => t.kind === 'file' && t.path === join(root, 'session_index.jsonl')));
    }
    assert.equal(serviceOptions[0].watchTargets.some((t) => t.path === join(envCodex, 'sessions')), false);

    const settingsPayload = await ipcHandlers.get('settings:get')();
    const codexSource = settingsPayload.sources.find((s) => s.id === 'codex');
    assert.equal(codexSource.exists, true, 'settings:get picks the existing root from configured array');
    assert.equal(codexSource.path, existingSecond);
    assert.equal(codexSource.multiRoot, true);
    assert.deepEqual(codexSource.paths, [missingFirst, existingSecond]);

    await assert.rejects(
      () => ipcHandlers.get('settings:set')(null, 'providerRoots.codex', join(home, 'single-codex')),
      /Multiple Codex roots/,
    );

    // Unrelated save preserves providerRoots.codex array.
    await ipcHandlers.get('settings:set')(null, 'editorScheme', 'cursor');
    const persistedAfter = JSON.parse(readFileSync(join(home, '.obelisk', 'settings.json'), 'utf8'));
    assert.deepEqual(persistedAfter.providerRoots.codex, [missingFirst, existingSecond]);

    // Clearing providerRoots.codex falls back to CODEX_HOME.
    await ipcHandlers.get('settings:set')(null, 'providerRoots.codex', null);
    assert.ok(serviceOptions.at(-1).watchTargets.some((t) => t.kind === 'tree' && t.path === join(envCodex, 'sessions')));
    const settingsAfterClear = await ipcHandlers.get('settings:get')();
    assert.equal(settingsAfterClear.codexDir, envCodex);
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    restoreEnvVar('CODEX_HOME', originalCodexHome);
    rmSync(home, { recursive: true, force: true });
  }
});

test('settings:set rejects invalid or sparse retiredProviders before touching or preserving settings.json', async () => {
  const originalHome = process.env.HOME;
  const originalProfile = process.env.USERPROFILE;
  const home = makeTempDir('obelisk-main-retired-validation-');
  const obeliskDir = join(home, '.obelisk');
  const settingsPath = join(obeliskDir, 'settings.json');
  mkdirSync(obeliskDir, { recursive: true });
  writeFileSync(join(obeliskDir, 'obelisk.sqlite'), '');
  const corruptText = '{ "editorScheme": "broken"';
  writeFileSync(settingsPath, corruptText);
  process.env.HOME = home;
  process.env.USERPROFILE = home;

  const ipcHandlers = new Map();
  class FakeDatabase {
    function() {}
    pragma() {}
    exec() {}
    close() {}
    prepare() {
      return { get: () => null, all: () => [], run: () => ({}) };
    }
  }
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { on() {}, setWindowOpenHandler() {}, getURL() { return ''; }, setZoomLevel() {}, openDevTools() {}, send() {} };
    }
    loadFile() {}
    on() {}
    loadURL() {}
    close() {}
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
  }
  const restore = registerMocks([
    [ELECTRON_URL, {
      namedExports: electronNamespace({
        BrowserWindow: FakeBrowserWindow,
        ipcMain: { handle(channel, handler) { ipcHandlers.set(channel, handler); } },
      }),
    }],
    [DATABASE_URL, { defaultExport: FakeDatabase }],
    [WATCHER_URL, { namedExports: noopWatcher() }],
    [INDEXER_URL, { namedExports: { writeHeartbeat() {} } }],
    [INDEXER_SERVICE_URL, { namedExports: defaultIndexerService() }],
    [INDEXER_WORKER_URL, { namedExports: defaultIndexerWorkerClient() }],
  ]);

  try {
    await importMain();
    for (const invalid of [new Array(1), 'hermes', [''], ['   '], [123]]) {
      await assert.rejects(
        () => ipcHandlers.get('settings:set')(null, 'retiredProviders', invalid),
        /retiredProviders/,
      );
    }
    assert.equal(readFileSync(settingsPath, 'utf8'), corruptText);
    const backups = readdirSync(obeliskDir).filter((name) => name.startsWith('settings.json.corrupt-'));
    assert.deepEqual(backups, []);
  } finally {
    restore();
    restoreEnvVar('HOME', originalHome);
    restoreEnvVar('USERPROFILE', originalProfile);
    rmSync(home, { recursive: true, force: true });
  }
});
