// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './temp-dirs.mjs';

import { createWatchRunner } from '../packages/core/src/watch-runner.ts';

function manualTimers() {
  let now = 0;
  const timers = new Map();
  const delays = [];
  return {
    delays,
    setTimeout(fn, ms = 0) {
      delays.push(ms);
      timers.set(fn, now + ms);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
    tick(ms) {
      now += ms;
      for (const [fn, due] of [...timers.entries()].sort((a, b) => a[1] - b[1])) {
        if (due > now) continue;
        timers.delete(fn);
        fn();
      }
    },
    flush() {
      const pending = [...timers.keys()];
      timers.clear();
      for (const fn of pending) fn();
    },
  };
}

async function until(cond, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return cond();
}

test('watch runner debounces repeated build requests', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async ({ reason }) => { calls.push(reason); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
  });

  runner.scheduleBuild('first');
  runner.scheduleBuild('second');
  runner.scheduleBuild('third');
  timers.flush();
  await runner.idle();

  assert.deepEqual(calls, ['third']);
});

test('watch runner runs one pending build after an in-flight build finishes', async () => {
  const timers = manualTimers();
  const calls = [];
  let finishFirst;
  const runner = createWatchRunner({
    runBatch: async ({ reason }) => {
      calls.push(reason);
      if (reason === 'first') await new Promise((resolve) => { finishFirst = resolve; });
    },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
  });

  const first = runner.runBuildNow('first');
  runner.scheduleBuild('second');
  timers.flush();

  assert.deepEqual(calls, ['first']);
  finishFirst();
  await first;
  await runner.idle();

  assert.deepEqual(calls, ['first', 'pending']);
});

test('watch runner carries committed sessions across a deferred retry and supports canRun gate', async () => {
  const timers = manualTimers();
  const calls = [];
  let heartbeats = 0;
  let allowed = false;
  const runner = createWatchRunner({
    canRun: () => allowed,
    runBatch: async (args) => {
      calls.push(args);
      return calls.length === 1
        ? { deferred: true, affectedSessionIds: ['session-a'] }
        : { deferred: false };
    },
    writeHeartbeat: () => { heartbeats += 1; },
    timers,
    stabilityMs: 0,
  });

  // First attempt blocked by canRun() === false: defers without invoking runBatch or writeHeartbeat.
  await runner.runBuildNow('watch', ['project/session.jsonl']);
  assert.equal(calls.length, 0);
  assert.equal(heartbeats, 0);

  // Now allow canRun; first runBatch returns deferred: true with affectedSessionIds.
  allowed = true;
  timers.flush();
  await runner.idle();
  assert.equal(calls.length, 1);
  assert.equal(heartbeats, 0);

  // Second retry succeeds and carries retrySessionIds.
  timers.flush();
  await runner.idle();
  assert.deepEqual(calls, [
    {
      reason: 'writer-lease',
      batch: { kind: 'paths', paths: ['project/session.jsonl'] },
      changedPaths: ['project/session.jsonl'],
    },
    {
      reason: 'writer-lease',
      batch: { kind: 'paths', paths: ['project/session.jsonl'] },
      changedPaths: ['project/session.jsonl'],
      retrySessionIds: ['session-a'],
    },
  ]);
  assert.equal(heartbeats, 1);

  await runner.runBuildNow('manual', ['project/next.jsonl']);
  assert.deepEqual(calls.at(-1), {
    reason: 'manual',
    batch: { kind: 'paths', paths: ['project/next.jsonl'] },
    changedPaths: ['project/next.jsonl'],
  });
});

test('a deferred full-inventory build stays full when retried', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      return calls.length === 1 ? { deferred: true } : { deferred: false };
    },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
  });

  runner.scheduleBuild('root-appeared');
  timers.flush();
  await runner.idle();
  runner.scheduleBuild('ordinary-change', '/tmp/later.jsonl');
  timers.flush();
  await runner.idle();

  assert.deepEqual(calls, [
    { reason: 'root-appeared', batch: { kind: 'full' }, changedPaths: undefined },
    { reason: 'ordinary-change', batch: { kind: 'full' }, changedPaths: undefined },
  ]);
});

test('watch runner does not log a build cancelled by stop()', async () => {
  const timers = manualTimers();
  const warnings = [];
  let rejectBuild;
  const runner = createWatchRunner({
    runBatch: () => new Promise((_resolve, reject) => { rejectBuild = reject; }),
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    logger: { warn: (msg) => warnings.push(msg) },
  });

  const build = runner.runBuildNow('startup');
  await runner.stop();
  rejectBuild(new Error('Indexer worker stopped'));
  await build;

  assert.deepEqual(warnings, []);
});

test('watch runner logs a build that fails while running', async () => {
  const timers = manualTimers();
  const warnings = [];
  let rejectBuild;
  const runner = createWatchRunner({
    runBatch: () => new Promise((_resolve, reject) => { rejectBuild = reject; }),
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    logger: { warn: (msg) => warnings.push(msg) },
  });

  const build = runner.runBuildNow('watch');
  rejectBuild(new Error('disk on fire'));
  await build;

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /Obelisk index build failed: disk on fire/);
});

test('watch runner reports partial inventory paths on ordinary builds', async () => {
  const timers = manualTimers();
  const warnings = [];
  const runner = createWatchRunner({
    runBatch: async () => ({
      deferred: false,
      complete: false,
      inventoryIssues: [{
        provider: 'pi',
        path: '/tmp/pi/locked',
        error: 'EACCES: permission denied',
      }],
    }),
    writeHeartbeat: () => {},
    logger: { warn: (msg) => warnings.push(msg) },
    timers,
    stabilityMs: 0,
  });

  await runner.runBuildNow('startup');
  await runner.stop();

  assert.deepEqual(warnings, [
    'Obelisk indexed a partial pi inventory at /tmp/pi/locked: EACCES: permission denied',
  ]);
});

test('an incomplete inventory schedules a full retry', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      return calls.length === 1
        ? {
            complete: false,
            inventoryIssues: [{
              provider: 'pi',
              path: '/tmp/pi/locked',
              error: 'EACCES: permission denied',
            }],
          }
        : { complete: true };
    },
    writeHeartbeat: () => {},
    logger: { warn() {} },
    timers,
    stabilityMs: 0,
  });

  await runner.runBuildNow('watch', ['/tmp/pi/session.jsonl']);
  timers.flush();
  await runner.idle();

  assert.deepEqual(calls, [
    { reason: 'watch', batch: { kind: 'paths', paths: ['/tmp/pi/session.jsonl'] }, changedPaths: ['/tmp/pi/session.jsonl'] },
    { reason: 'incomplete-inventory', batch: { kind: 'full' }, changedPaths: undefined },
  ]);
});

test('incomplete inventory retries back off to ten minutes and reset after recovery', async () => {
  const timers = manualTimers();
  let incomplete = true;
  const runner = createWatchRunner({
    runBatch: async () => incomplete
      ? {
          complete: false,
          inventoryIssues: [{
            provider: 'pi',
            path: '/tmp/pi/locked',
            error: 'EACCES: permission denied',
          }],
        }
      : { complete: true, inventoryIssues: [] },
    writeHeartbeat: () => {},
    logger: { warn() {} },
    timers,
    heartbeatMs: 120_000,
    stabilityMs: 0,
  });

  await runner.runBuildNow('startup');
  for (let attempt = 0; attempt < 4; attempt++) {
    timers.flush();
    await runner.idle();
  }
  assert.deepEqual(timers.delays, [120_000, 240_000, 480_000, 600_000, 600_000]);

  incomplete = false;
  timers.flush();
  await runner.idle();
  incomplete = true;
  await runner.runBuildNow('manual');
  assert.equal(timers.delays.at(-1), 120_000);
  await runner.stop();
});

test('watch-triggered path builds stay targeted without cancelling an active incomplete-inventory backoff timer', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      return {
        complete: false,
        inventoryIssues: [{
          provider: 'codex',
          path: '/tmp/codex/rollout.jsonl',
          error: 'Codex rollout no longer matches its historical source after a device change',
        }],
      };
    },
    writeHeartbeat: () => {},
    logger: { warn() {} },
    timers,
    debounceMs: 250,
    maxWaitMs: 1500,
    heartbeatMs: 120_000,
    stabilityMs: 0,
  });

  await runner.runBuildNow('startup');
  assert.deepEqual(timers.delays, [120_000]);

  // While the 120s incomplete-inventory backoff timer is pending, ordinary single-file
  // watch events arrive at t=2s and t=4s: they MUST run as targeted `paths` batches
  // without cancelling or double-advancing the 120s full-inventory retry!
  runner.scheduleBuild('watch', ['/tmp/antigravity/live-1.pb']);
  timers.tick(2_000);
  await runner.idle();

  runner.scheduleBuild('watch', ['/tmp/antigravity/live-2.pb']);
  timers.tick(2_000);
  await runner.idle();

  assert.deepEqual(calls, [
    { reason: 'startup', batch: { kind: 'full' }, changedPaths: undefined },
    {
      reason: 'watch',
      batch: { kind: 'paths', paths: ['/tmp/antigravity/live-1.pb'] },
      changedPaths: ['/tmp/antigravity/live-1.pb'],
    },
    {
      reason: 'watch',
      batch: { kind: 'paths', paths: ['/tmp/antigravity/live-2.pb'] },
      changedPaths: ['/tmp/antigravity/live-2.pb'],
    },
  ]);

  // Now advance past t=120s: the original incomplete-inventory full retry fires on schedule!
  timers.tick(120_000);
  await runner.idle();
  assert.deepEqual(calls.at(-1), {
    reason: 'incomplete-inventory',
    batch: { kind: 'full' },
    changedPaths: undefined,
  });

  await runner.stop();
});

test('a busy paths build retries only its paths without cancelling the original full inventory recovery', async () => {
  const timers = manualTimers();
  const batches = [];
  const runner = createWatchRunner({
    runBatch({ batch }) {
      batches.push(batch);
      if (batches.length === 1) {
        return {
          complete: false,
          inventoryIssues: [{ provider: 'pi', path: '/tmp/pi/locked', error: 'EACCES' }],
        };
      }
      if (batches.length === 2) return { deferred: true, complete: false, inventoryIssues: [] };
      return { complete: true };
    },
    logger: { warn() {} },
    timers,
  });

  await runner.runBuildNow('startup');
  timers.tick(10_000);
  const paths = ['/tmp/other/live.jsonl'];
  await runner.runBuildNow('watch', paths);
  timers.tick(250);
  await runner.idle();
  assert.deepEqual(batches, [{ kind: 'full' }, { kind: 'paths', paths }, { kind: 'paths', paths }]);

  timers.tick(30_000 - 10_000 - 250);
  await runner.idle();
  assert.deepEqual(batches.slice(3), [{ kind: 'full' }]);
  await runner.stop();
});

test('a failed unit does not promote its changed-path build to a full retry', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      return { complete: false, inventoryIssues: [] };
    },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
  });

  await runner.runBuildNow('watch', ['/tmp/pi/bad-session.jsonl']);
  timers.flush();
  await runner.idle();

  assert.deepEqual(calls, [{
    reason: 'watch',
    batch: { kind: 'paths', paths: ['/tmp/pi/bad-session.jsonl'] },
    changedPaths: ['/tmp/pi/bad-session.jsonl'],
  }]);
});

test('watch runner reports partial inventory paths before a deferred retry', async () => {
  const timers = manualTimers();
  const warnings = [];
  const runner = createWatchRunner({
    runBatch: async () => ({
      deferred: true,
      complete: false,
      inventoryIssues: [{
        provider: 'pi',
        path: '/tmp/pi/locked',
        error: 'EACCES: permission denied',
      }],
    }),
    writeHeartbeat: () => {},
    logger: { warn: (msg) => warnings.push(msg) },
    timers,
    stabilityMs: 0,
  });

  await runner.runBuildNow('startup');
  await runner.stop();

  assert.deepEqual(warnings, [
    'Obelisk indexed a partial pi inventory at /tmp/pi/locked: EACCES: permission denied',
  ]);
});

test('watch runner waits for a stability window before building', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async ({ reason }) => { calls.push(reason); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 500,
    maxWaitMs: 0,
  });

  runner.scheduleBuild('jsonl-change');
  timers.flush();
  await runner.idle();
  assert.deepEqual(calls, []);

  timers.flush();
  await runner.idle();
  assert.deepEqual(calls, ['jsonl-change']);
});

test('watch runner updateTargets dynamically swaps watched roots without losing single-flight state', async () => {
  const rootA = makeTempDir('obelisk-runner-root-a-');
  const rootB = makeTempDir('obelisk-runner-root-b-');
  const timers = manualTimers();
  const calls = [];
  const watched = [];
  const subscribe = (root, callback) => {
    const sub = {
      root,
      callback,
      unsubscribed: false,
      unsubscribe() {
        sub.unsubscribed = true;
        return Promise.resolve();
      },
    };
    watched.push(sub);
    return Promise.resolve(sub);
  };

  const runner = createWatchRunner({
    watchTargets: [{ kind: 'tree', path: rootA }],
    runBatch: async (args) => { calls.push(args); },
    subscribe,
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await until(() => watched.length === 1));
    runner.updateTargets([{ kind: 'tree', path: rootB }]);
    assert.equal(watched[0].unsubscribed, true, 'old rootA unsubscribed on updateTargets');
    assert.ok(await until(() => watched.length === 2));
    timers.flush();
    await runner.idle();
    assert.deepEqual(calls, [{
      reason: 'watch',
      batch: { kind: 'full' },
      changedPaths: undefined,
    }], 'newly added rootB triggers full rescan batch');
  } finally {
    await runner.stop();
  }
});

test('watch runner publishes daemon ownership as soon as it starts', async () => {
  const timers = manualTimers();
  let heartbeats = 0;
  const runner = createWatchRunner({
    runBatch: async () => ({ deferred: false }),
    writeHeartbeat: () => { heartbeats += 1; },
    timers,
    stabilityMs: 0,
  });

  runner.start({ buildOnStart: false });
  assert.equal(heartbeats, 1);
  await runner.stop();
});

test('watch runner watches transcript files through a recursive @parcel/watcher subscription', async () => {
  const projectsDir = makeTempDir('obelisk-parcel-projects-');
  const timers = manualTimers();
  const calls = [];
  let watchArgs = null;
  let emit = null;
  const subscription = {
    unsubscribeCalled: false,
    unsubscribe() {
      subscription.unsubscribeCalled = true;
      return Promise.resolve();
    },
  };
  const subscribe = (root, callback) => {
    watchArgs = root;
    emit = callback;
    return Promise.resolve(subscription);
  };

  const runner = createWatchRunner({
    watchTargets: [{ kind: 'tree', path: projectsDir }],
    runBatch: async ({ reason }) => { calls.push(reason); },
    subscribe,
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await until(() => watchArgs !== null), 'the root is subscribed');
    assert.equal(watchArgs, realpathSync.native(projectsDir));

    emit(null, [{ type: 'update', path: join(projectsDir, 'session.jsonl') }]);
    timers.flush();
    await runner.idle();
    assert.deepEqual(calls, ['watch']);
  } finally {
    await runner.stop();
  }

  assert.ok(await until(() => subscription.unsubscribeCalled), 'the subscription is released on stop');
});

test('watch runner passes changed JSONL paths to runBatch', async () => {
  const projectsDir = makeTempDir('obelisk-changed-paths-');
  const timers = manualTimers();
  const calls = [];
  let emit = null;
  const subscribe = (_root, callback) => {
    emit = callback;
    return Promise.resolve({ unsubscribe: () => Promise.resolve() });
  };

  const runner = createWatchRunner({
    watchTargets: [{ kind: 'tree', path: projectsDir }],
    runBatch: async (args) => { calls.push(args); },
    subscribe,
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await until(() => emit !== null), 'the root is subscribed');
    emit(null, [{ type: 'update', path: join(projectsDir, 'project-a/session-1.jsonl') }]);
    emit(null, [{ type: 'create', path: join(projectsDir, 'project-a/session-2.json') }]);
    timers.flush();
    await runner.idle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].reason, 'watch');
    assert.deepEqual(calls[0].changedPaths, [
      join(projectsDir, 'project-a/session-1.jsonl'),
      join(projectsDir, 'project-a/session-2.json'),
    ]);
  } finally {
    await runner.stop();
  }
});

test('watch runner watches Claude projects and Codex sessions together', async () => {
  const claudeProjectsDir = makeTempDir('obelisk-watch-claude-');
  const codexSessionsDir = makeTempDir('obelisk-watch-codex-sessions-');
  const timers = manualTimers();
  const calls = [];
  const emitters = new Map();
  const watchArgs = [];
  const subscribe = (root, callback) => {
    watchArgs.push(root);
    emitters.set(root, callback);
    return Promise.resolve({ unsubscribe: () => Promise.resolve() });
  };

  const runner = createWatchRunner({
    watchTargets: [{ kind: 'tree', path: claudeProjectsDir }, { kind: 'tree', path: codexSessionsDir }],
    runBatch: async (args) => { calls.push(args); },
    subscribe,
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await until(() => watchArgs.length === 2), 'both roots are subscribed');
    const nativeClaudeDir = realpathSync.native(claudeProjectsDir);
    const nativeCodexDir = realpathSync.native(codexSessionsDir);
    assert.deepEqual([...watchArgs].sort(), [nativeClaudeDir, nativeCodexDir].sort());

    emitters.get(nativeCodexDir)(null, [{
      type: 'update',
      path: join(codexSessionsDir, '2026/06/15/rollout-2026-06-15T00-00-00-codex.jsonl'),
    }]);
    timers.flush();
    await runner.idle();

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].changedPaths, [
      join(codexSessionsDir, '2026/06/15/rollout-2026-06-15T00-00-00-codex.jsonl'),
    ]);
  } finally {
    await runner.stop();
  }
});

test('watch runner starts watching a configured root that appears after startup', async () => {
  const existingRoot = makeTempDir('obelisk-watch-existing-');
  const parent = makeTempDir('obelisk-watch-late-parent-');
  const lateRoot = join(parent, 'nested', 'sessions');
  const timers = manualTimers();
  const calls = [];
  const watchArgs = [];
  const subscribe = (root) => {
    watchArgs.push(root);
    return Promise.resolve({ unsubscribe: () => Promise.resolve() });
  };
  const runner = createWatchRunner({
    watchTargets: [{ kind: 'tree', path: existingRoot }, { kind: 'tree', path: lateRoot }],
    runBatch: async (args) => { calls.push(args); },
    subscribe,
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
    watchRetryMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    assert.ok(await until(() => watchArgs.length === 1), 'the existing root is subscribed');
    const nativeExistingRoot = realpathSync.native(existingRoot);
    assert.deepEqual(watchArgs, [nativeExistingRoot]);

    mkdirSync(lateRoot, { recursive: true });
    writeFileSync(join(lateRoot, 'pre-existing.jsonl'), '{}\n');
    timers.flush();
    assert.ok(await until(() => watchArgs.length === 2), 'the late root is picked up by the retry');
    assert.deepEqual(watchArgs, [nativeExistingRoot, realpathSync.native(lateRoot)]);

    timers.flush();
    await runner.idle();
    assert.deepEqual(calls, [{
      reason: 'watch',
      batch: { kind: 'full' },
      changedPaths: undefined,
    }]);
  } finally {
    await runner.stop();
  }
});

// ---- bounded scheduling (#86) ----

test('sustained events cannot postpone a build past the max-wait ceiling', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => { calls.push(args); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 5000,
    maxWaitMs: 1500,
  });

  runner.scheduleBuild('watch', 'a.jsonl');
  timers.tick(1499);
  assert.deepEqual(calls, [], 'neither timer is due yet');

  runner.scheduleBuild('watch', 'b.jsonl');
  timers.tick(1);
  await runner.idle();

  assert.equal(calls.length, 1, 'the ceiling fires at t=1500 despite the fresh event');
  assert.deepEqual(calls[0].changedPaths, ['a.jsonl', 'b.jsonl']);
  assert.equal(calls[0].reason, 'watch');

  timers.flush();
  await runner.idle();
  assert.equal(calls.length, 1, 'no second build fires from a cleared or stale timer');
});

test('the final write is indexed by the trailing build after the source goes quiet', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => { calls.push(args); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 500,
    debounceMs: 250,
    maxWaitMs: 1500,
  });

  runner.scheduleBuild('watch', 'a.jsonl');
  runner.scheduleBuild('watch', 'b.jsonl');
  timers.tick(1500);
  await runner.idle();
  assert.equal(calls.length, 1, 'the burst builds once');

  runner.scheduleBuild('watch', 'c.jsonl');
  timers.tick(249);
  await runner.idle();
  assert.equal(calls.length, 1, 'still inside the trailing debounce');
  timers.tick(1);
  timers.tick(499);
  await runner.idle();
  assert.equal(calls.length, 1, 'still inside the stability window');
  timers.tick(1);
  await runner.idle();
  assert.equal(calls.length, 2, 'the trailing build runs after the source goes quiet');
  assert.deepEqual(calls[1].changedPaths, ['c.jsonl'], 'the final write is indexed');
});

test('events during a build produce exactly one follow-up and no ghost build', async () => {
  const timers = manualTimers();
  const calls = [];
  let finishFirst;
  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      if (args.reason === 'first') await new Promise((resolve) => { finishFirst = resolve; });
    },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 0,
  });

  const first = runner.runBuildNow('first');
  runner.scheduleBuild('watch', 'a.jsonl');
  runner.scheduleBuild('watch', 'b.jsonl');
  timers.flush();
  assert.deepEqual(calls.map((c) => c.reason), ['first'],
    'burst timers are not armed while a build is running');

  finishFirst();
  await first;
  await runner.idle();
  assert.deepEqual(calls.map((c) => c.reason), ['first', 'pending'],
    'exactly one follow-up build runs');
  assert.deepEqual(calls[1].changedPaths, ['a.jsonl', 'b.jsonl'],
    'the follow-up carries the accumulated batch — not an accidental full inventory');

  timers.flush();
  await runner.idle();
  assert.equal(calls.length, 2, 'no ghost build fires afterwards');
});

test('a writer-lease retry does not start a full inventory after the pending paths succeed', async () => {
  const timers = manualTimers();
  const first = Promise.withResolvers();
  const batches = [];
  const runner = createWatchRunner({
    timers,
    runBatch({ batch }) {
      batches.push(batch);
      return batches.length === 1 ? first.promise : { complete: true };
    },
  });

  const drain = runner.runBuildNow('watch', ['a.jsonl']);
  runner.scheduleBuild('watch', 'b.jsonl');
  first.resolve({ deferred: true, complete: false, inventoryIssues: [] });
  await drain;
  assert.deepEqual(new Set(batches[1].paths), new Set(['a.jsonl', 'b.jsonl']));

  timers.flush();
  await runner.idle();
  assert.deepEqual(batches.map((batch) => batch.kind), ['paths', 'paths']);
});

test('each burst re-arms the max-wait ceiling after the previous build', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => { calls.push(args); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 5000,
    maxWaitMs: 1500,
  });

  runner.scheduleBuild('watch', 'a.jsonl');
  timers.tick(1499);
  assert.deepEqual(calls, []);
  timers.tick(1);
  await runner.idle();
  assert.equal(calls.length, 1, 'the first burst builds at its ceiling');

  runner.scheduleBuild('watch', 'b.jsonl');
  timers.tick(1499);
  await runner.idle();
  assert.equal(calls.length, 1, 'the second burst is still inside its own ceiling');
  timers.tick(1);
  await runner.idle();
  assert.equal(calls.length, 2, 'the second burst builds at its own ceiling');
  assert.deepEqual(calls[1].changedPaths, ['b.jsonl']);
});

test('sustained activity converges to periodic builds instead of postponing forever', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => { calls.push(args); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 5000,
    maxWaitMs: 1500,
  });

  for (let t = 0; t < 15; t++) {
    runner.scheduleBuild('watch', `session-${t}.jsonl`);
    timers.tick(300);
    await runner.idle();
  }
  timers.tick(600);
  await runner.idle();

  assert.equal(calls.length, 3, 'periodic builds at the 1.5 s ceiling');
  const covered = [...new Set(calls.flatMap((c) => c.changedPaths ?? []))];
  assert.deepEqual(
    covered,
    Array.from({ length: 15 }, (_, i) => `session-${i}.jsonl`),
    'every event is batched into a build — nothing is dropped or deferred forever',
  );
});

test('maxWaitMs 0 keeps the legacy unbounded trailing debounce', async () => {
  const timers = manualTimers();
  const calls = [];
  const runner = createWatchRunner({
    runBatch: async (args) => { calls.push(args); },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
    debounceMs: 250,
    maxWaitMs: 0,
  });

  for (let t = 0; t < 18; t++) {
    runner.scheduleBuild('watch', `session-${t}.jsonl`);
    timers.tick(100);
    await runner.idle();
  }
  assert.deepEqual(calls, [], 'no ceiling fires while disabled, even past 1500 ms');

  timers.tick(250);
  await runner.idle();
  assert.equal(calls.length, 1, 'the trailing path alone coalesces the burst');
  assert.deepEqual(
    [...new Set(calls[0].changedPaths)],
    Array.from({ length: 18 }, (_, i) => `session-${i}.jsonl`),
  );
});

test('runBuildNow() without paths never drops or downgrades a full build while running, and idle() awaits follow-up drain (Critical #2)', async () => {
  const timers = manualTimers();
  const calls = [];
  let finishFirst = null;
  let finishSecond = null;

  const runner = createWatchRunner({
    runBatch: async (args) => {
      calls.push(args);
      if (calls.length === 1) {
        await new Promise((resolve) => { finishFirst = resolve; });
      } else if (calls.length === 2) {
        await new Promise((resolve) => { finishSecond = resolve; });
      }
    },
    writeHeartbeat: () => {},
    timers,
    stabilityMs: 0,
  });

  // Start partial build #1.
  const p1 = runner.runBuildNow('watch', ['a.jsonl']);
  assert.ok(await until(() => finishFirst !== null));

  // Queue a partial path event AND an explicit full runBuildNow('manual') while build #1 is running.
  runner.scheduleBuild('watch', 'b.jsonl');
  let p2Resolved = false;
  const p2 = runner.runBuildNow('manual').then(() => { p2Resolved = true; });

  // Finish build #1 -> follow-up build #2 must launch as FULL (never downgraded to ['b.jsonl'])
  // and p2 / runner.idle() must stay pending until build #2 finishes!
  finishFirst();
  assert.ok(await until(() => finishSecond !== null), 'follow-up build #2 started');
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(p2Resolved, false, 'runBuildNow() promise must not resolve before follow-up build #2 finishes');
  assert.deepEqual(calls[1], {
    reason: 'manual',
    batch: { kind: 'full' },
    changedPaths: undefined,
  }, 'explicit full runBuildNow() is never dropped or downgraded to partial paths');

  finishSecond();
  await Promise.all([p1, p2, runner.idle()]);
  assert.equal(p2Resolved, true);
});

test('stop() mid-canRun or mid-runBatch suppresses post-stop runBatch, warnings, and writeHeartbeat (Important #1)', async () => {
  const timers = manualTimers();
  const warnings = [];
  let heartbeats = 0;
  let resolveRun = null;

  const runner = createWatchRunner({
    runBatch: () => new Promise((resolve) => { resolveRun = resolve; }),
    writeHeartbeat: () => { heartbeats += 1; },
    logger: { warn: (msg) => warnings.push(msg) },
    timers,
    stabilityMs: 0,
  });

  const build = runner.runBuildNow('watch', ['x.jsonl']);
  assert.ok(await until(() => resolveRun !== null));
  await runner.stop();
  resolveRun({
    complete: false,
    inventoryIssues: [{ provider: 'pi', path: '/tmp/locked', error: 'EACCES' }],
  });
  await build;
  assert.equal(heartbeats, 0, 'stopped runner must never write a fresh daemon heartbeat after stop()');
  assert.deepEqual(warnings, [], 'stopped runner must not log post-stop inventory warnings');

  // Also test stop() while async canRun() is in flight.
  let resolveCanRun = null;
  let runBatchCalled = false;
  const gatedRunner = createWatchRunner({
    canRun: () => new Promise((resolve) => { resolveCanRun = resolve; }),
    runBatch: () => { runBatchCalled = true; },
    writeHeartbeat: () => { heartbeats += 1; },
    timers,
    stabilityMs: 0,
  });
  const gatedBuild = gatedRunner.runBuildNow('startup');
  assert.ok(await until(() => resolveCanRun !== null));
  await gatedRunner.stop();
  resolveCanRun(true);
  await gatedBuild;
  assert.equal(runBatchCalled, false, 'runBatch must not start when runner stopped while awaiting canRun()');
});

test('updateTargets() from initial empty watchTargets emits rescan full build, and duplicate start() does not leak intervals (Important #6)', async () => {
  const root = makeTempDir('obelisk-runner-empty-init-');
  const intervals = [];
  const baseTimers = manualTimers();
  const timers = {
    ...baseTimers,
    setInterval(fn, ms) {
      const h = { fn, ms, cleared: false };
      intervals.push(h);
      return h;
    },
    clearInterval(h) {
      if (h) h.cleared = true;
    },
  };

  const calls = [];
  const runner = createWatchRunner({
    watchTargets: [],
    runBatch: async (args) => { calls.push(args); },
    subscribe: async () => ({ unsubscribe: async () => {} }),
    writeHeartbeat: () => {},
    timers,
    debounceMs: 0,
    stabilityMs: 0,
    hotPolling: false,
  });

  try {
    runner.start({ buildOnStart: false });
    runner.start({ buildOnStart: false });
    assert.equal(intervals.filter((i) => !i.cleared).length, 2,
      'idempotent start() registers only one heartbeat + one reconcile interval');

    runner.updateTargets([{ kind: 'tree', path: root }]);
    assert.ok(await until(() => {
      timers.flush();
      return calls.length === 1;
    }), 'enabling first root after empty start triggers full rescan build');
    assert.deepEqual(calls[0], {
      reason: 'watch',
      batch: { kind: 'full' },
      changedPaths: undefined,
    });
  } finally {
    await runner.stop();
  }
});
