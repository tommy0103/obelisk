// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// End-to-end integration tests for WatchRunner + AdaptiveWatcher declarative
// target filtering (Spec §5.2, §6, §7.1): exercises real createWatchRunner and
// real createAdaptiveWatcher with injected tree subscriptions so filtering,
// hot-set promotion, transient SQLite sidecar suppression, directory/rename
// classification, and Hermes/OpenCode regex rules are verified without mocks.

import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { makeTempDir } from './temp-dirs.mjs';
import { createWatchRunner } from '../packages/core/src/watch-runner.ts';
import { createHermesProvider } from '../packages/core/src/providers/hermes.ts';
import { createOpencodeProvider } from '../packages/core/src/providers/opencode.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';

function manualTimers() {
  const pending = new Set();
  return {
    setTimeout: (fn) => { pending.add(fn); return fn; },
    clearTimeout: (fn) => pending.delete(fn),
    flush: () => {
      for (const fn of [...pending]) {
        pending.delete(fn);
        fn();
      }
    },
    get count() { return pending.size; },
  };
}

async function waitFor(cond, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return cond();
}

test('default tree filter routes transcripts, pinned files, directories, and ENOENT renames while dropping stray files and transient sidecars', async () => {
  const timers = manualTimers();
  const builds = [];
  const statCalls = [];
  const dir = makeTempDir('obelisk-wf-');
  const sourceDb = join(dir, 'db.sqlite');
  const pinnedTranscript = join(dir, 'history.jsonl');
  writeFileSync(sourceDb, 'sqlite fixture');
  writeFileSync(pinnedTranscript, '');
  mkdirSync(join(dir, 'repo.v2')); // dotted directory name
  writeFileSync(join(dir, 'notes.txt'), 'x'); // plain non-transcript file
  const unrelatedDb = join(dir, 'unrelated.sqlite');
  writeFileSync(unrelatedDb, 'not a provider target');

  let emitTree = null;
  const runner = createWatchRunner({
    runBatch: async (args) => { builds.push(args); },
    watchTargets: [
      { kind: 'tree', path: dir },
      { kind: 'file', path: sourceDb },
      { kind: 'file', path: pinnedTranscript },
    ],
    hotPolling: true,
    subscribe: async (_root, cb) => {
      emitTree = cb;
      return { unsubscribe: async () => {} };
    },
    stat: async (p) => {
      statCalls.push(p);
      const fs = await import('node:fs');
      return fs.promises.stat(p);
    },
    writeHeartbeat: () => {},
    timers,
    debounceMs: 0,
    stabilityMs: 0,
    reconcileMs: 0,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await waitFor(() => emitTree !== null));

    // Drain initial appearance poll of the 2 pinned exact files.
    assert.ok(await waitFor(() => {
      timers.flush();
      return builds.length === 1;
    }));
    await runner.idle();
    assert.deepEqual(builds[0].changedPaths, [sourceDb, pinnedTranscript],
      'provider-declared exact files reach runBatch regardless of suffix');
    builds.length = 0;

    // 1. DeepSeek .jsonl.zstd transcript forwards synchronously and joins hot set.
    const zstdTranscript = join(dir, 'sid', 'session.jsonl.zstd');
    mkdirSync(join(dir, 'sid'), { recursive: true });
    writeFileSync(zstdTranscript, 'zstd');
    emitTree(null, [{ type: 'create', path: zstdTranscript }]);
    timers.flush();
    await waitFor(() => builds.length === 1);
    await runner.idle();
    assert.deepEqual(builds[0].changedPaths, [zstdTranscript]);
    builds.length = 0;

    // 2. Transient SQLite -shm / -journal sidecars drop with zero builds.
    statCalls.length = 0;
    emitTree(null, [
      { type: 'create', path: join(dir, 'unrelated.sqlite-shm') },
      { type: 'delete', path: join(dir, 'unrelated.sqlite-shm') },
      { type: 'delete', path: join(dir, 'unrelated.sqlite-journal') },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(statCalls, [], 'transient -shm/-journal trigger zero stat probes');
    assert.deepEqual(builds, [], 'transient -shm/-journal trigger zero builds');

    // 3. Dotted directory and missing rename source forward; stray files drop.
    emitTree(null, [
      { type: 'create', path: join(dir, 'repo.v2') },
      { type: 'create', path: join(dir, 'notes.txt') },
      { type: 'create', path: unrelatedDb },
      { type: 'delete', path: join(dir, 'renamed-away') },
    ]);
    assert.ok(await waitFor(() => {
      timers.flush();
      const all = builds.flatMap((b) => b.changedPaths ?? []);
      return all.includes(join(dir, 'repo.v2')) && all.includes(join(dir, 'renamed-away'));
    }));
    await runner.idle();
    const forwarded = builds.flatMap((b) => b.changedPaths ?? []);
    assert.ok(forwarded.includes(join(dir, 'repo.v2')), 'dotted directory forwarded');
    assert.ok(forwarded.includes(join(dir, 'renamed-away')), 'missing rename source forwarded');
    assert.ok(!forwarded.includes(join(dir, 'notes.txt')), 'real stray file dropped');
    assert.ok(!forwarded.includes(unrelatedDb), 'non-target SQLite file dropped');
  } finally {
    await runner.stop();
  }
});

test('Hermes profile tree matches state.db / state.db-wal and rejects stray .json or other.db files', async () => {
  const home = makeTempDir('obelisk-hermes-wf-');
  const profilesDir = join(home, 'profiles');
  const profileStore = join(profilesDir, 'coder', 'state.db');
  mkdirSync(join(profilesDir, 'coder'), { recursive: true });
  writeFileSync(profileStore, 'sqlite fixture');
  writeFileSync(`${profileStore}-wal`, '');

  const provider = createHermesProvider({
    rootDir: home,
    openStore: () => { throw new Error('watcher filter must not open a store'); },
  });
  const targets = provider.watchTargets(home);
  assert.deepEqual(targets.find((target) => target.kind === 'tree'), {
    kind: 'tree',
    path: profilesDir,
    filter: /^state\.db(?:-wal)?$/,
  });

  const timers = manualTimers();
  const builds = [];
  let emitProfiles = null;
  const runner = createWatchRunner({
    runBatch: async (args) => { builds.push(args); },
    watchTargets: targets,
    hotPolling: false,
    subscribe: async (_root, cb) => {
      emitProfiles = cb;
      return { unsubscribe: async () => {} };
    },
    writeHeartbeat: () => {},
    timers,
    debounceMs: 0,
    stabilityMs: 0,
    reconcileMs: 0,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await waitFor(() => emitProfiles !== null));

    // Drain initial pinned file observation (default home/state.db is missing -> no builds).
    timers.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    builds.length = 0;

    // Profile WAL reaches indexer.
    emitProfiles(null, [{ type: 'update', path: `${profileStore}-wal` }]);
    timers.flush();
    await waitFor(() => builds.length === 1);
    await runner.idle();
    assert.deepEqual(builds[0].changedPaths, [`${profileStore}-wal`]);

    // Late profile database reaches indexer, while stray other.db AND stray config.json in profiles are rejected!
    // (Fixes the old `isTreeTranscriptCandidate || isDeclaredTreeFile` cross-contamination bug.)
    const lateDir = join(profilesDir, 'late');
    const lateStore = join(lateDir, 'state.db');
    const strayDb = join(lateDir, 'other.db');
    const strayJson = join(lateDir, 'settings.json');
    mkdirSync(lateDir, { recursive: true });
    writeFileSync(lateStore, 'sqlite fixture');
    writeFileSync(strayDb, 'not hermes');
    writeFileSync(strayJson, '{"theme":"dark"}');

    builds.length = 0;
    emitProfiles(null, [
      { type: 'create', path: lateStore },
      { type: 'create', path: strayDb },
      { type: 'create', path: strayJson },
      { type: 'delete', path: `${lateStore}-shm` },
    ]);
    assert.ok(await waitFor(() => {
      timers.flush();
      return builds.length > 0;
    }));
    await runner.idle();
    const allChanged = builds.flatMap((b) => b.changedPaths ?? []);
    assert.deepEqual(allChanged, [lateStore],
      'Hermes profiles tree forwards only state.db/state.db-wal and rejects stray .json, other.db, and -shm');
  } finally {
    await runner.stop();
  }
});

test('OpenCode dynamic channel databases and merged Hermes+OpenCode tree filters route accurately', async () => {
  const home = makeTempDir('obelisk-opencode-wf-');
  const sharedDir = join(home, 'profiles');
  mkdirSync(join(sharedDir, 'coder'), { recursive: true });

  const channelDb = join(sharedDir, 'opencode-dev.db');
  const channelWal = join(sharedDir, 'opencode-dev.db-wal');
  const hermesWal = join(sharedDir, 'coder', 'state.db-wal');
  const strayDb = join(sharedDir, 'stray.db');
  writeFileSync(channelDb, '');
  writeFileSync(channelWal, '');
  writeFileSync(hermesWal, '');
  writeFileSync(strayDb, '');

  const targets = createProviderRegistry([
    createHermesProvider({
      rootDir: home,
      openStore: () => { throw new Error('watcher filter must not open store'); },
    }),
    createOpencodeProvider({
      rootDir: sharedDir,
      homeDir: home,
      openDatabase: () => { throw new Error('watcher filter must not open database'); },
    }),
  ]).watchTargets();

  const timers = manualTimers();
  const builds = [];
  let emitShared = null;
  const runner = createWatchRunner({
    watchTargets: targets,
    hotPolling: false,
    subscribe: async (_root, cb) => {
      emitShared = cb;
      return { unsubscribe: async () => {} };
    },
    runBatch: async (args) => { builds.push(args); },
    writeHeartbeat() {},
    timers,
    debounceMs: 0,
    stabilityMs: 0,
    reconcileMs: 0,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await waitFor(() => emitShared !== null));
    timers.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    builds.length = 0;

    emitShared(null, [
      { type: 'create', path: channelDb },
      { type: 'update', path: channelWal },
      { type: 'update', path: hermesWal },
      { type: 'create', path: strayDb },
      { type: 'delete', path: join(sharedDir, 'opencode.db-shm') },
    ]);
    assert.ok(await waitFor(() => {
      timers.flush();
      return builds.length > 0;
    }));
    await runner.idle();
    assert.deepEqual(
      builds.flatMap((b) => b.changedPaths ?? []),
      [channelDb, channelWal, hermesWal],
      'merged RegExp union forwards both OpenCode channel DBs and Hermes profile DBs while rejecting stray.db and -shm',
    );
  } finally {
    await runner.stop();
  }
});
