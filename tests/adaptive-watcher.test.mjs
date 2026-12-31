// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Package-level tests for @obelisk-apps/adaptive-watcher (ADR-0009). Tree
// targets use injected subscriptions; file targets use an injected stat
// probe; retries and poll ticks are driven by fake timers. The poller tests
// cover the failure mode behind the package: exact files (session_index.jsonl
// & co.) must never reach a recursive directory backend, and metadata changes
// — append, replacement, disappearance — must surface as path invalidations.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';

import { createAdaptiveWatcher, isPathWithin } from '../packages/adaptive-watcher/src/index.ts';
import { makeTempDir } from './temp-dirs.mjs';

async function waitFor(cond, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return cond();
}

function fakeTimers() {
  const timers = new Set();
  return {
    setTimeout(fn) {
      timers.add(fn);
      return fn;
    },
    clearTimeout(fn) {
      timers.delete(fn);
    },
    flush() {
      const pending = [...timers];
      timers.clear();
      for (const fn of pending) fn();
    },
    get pendingCount() {
      return timers.size;
    },
  };
}

function fakeSubscribeStore() {
  const subscriptions = [];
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
    subscriptions.push(sub);
    return Promise.resolve(sub);
  };
  return { subscriptions, subscribe };
}

test('tree events arrive as batched path invalidations, duplicate roots subscribe once', async () => {
  const root = makeTempDir('obelisk-adw-tree-');
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const invalidations = [];
  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: root },
      { kind: 'tree', path: root },
    ],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1), 'a duplicated tree root subscribes once');
    subscriptions[0].callback(null, [
      { type: 'update', path: join(root, 'a.jsonl') },
      { type: 'create', path: join(root, 'b.txt') },
    ]);
    // The package does not filter — extension filtering is the caller's job.
    assert.deepEqual(invalidations, [{
      type: 'paths',
      paths: [join(root, 'a.jsonl'), join(root, 'b.txt')],
    }]);
  } finally {
    await watcher.close();
  }
});

test('a missing tree root is retried quietly and repeatedly, then established with a rescan', async () => {
  const parent = makeTempDir('obelisk-adw-missing-');
  const root = join(parent, 'late-root');
  const timers = fakeTimers();
  const warns = [];
  const invalidations = [];
  let probeCalls = 0;
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    // The real fs probe through the injection point: ENOENT is genuine.
    access: async (p) => { probeCalls += 1; return fs.promises.access(p); },
    timers,
    logger: { warn: (msg) => warns.push(msg) },
  });

  try {
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'a missing root schedules a retry');
    assert.equal(probeCalls, 1);
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'a missing root is retried');
    assert.equal(probeCalls, 2);
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the retry repeats while the root stays missing');
    assert.equal(probeCalls, 3);
    assert.deepEqual(warns, [], 'a missing root never logs a warning');

    fs.mkdirSync(root, { recursive: true });
    timers.flush();
    assert.ok(await waitFor(() => subscriptions.length === 1), 'the appeared root is subscribed');
    assert.ok(
      await waitFor(() => invalidations.some((inv) => inv.type === 'rescan')),
      'a late establishment emits rescan, not a guessed path list',
    );
    const rescan = invalidations.find((inv) => inv.type === 'rescan');
    assert.deepEqual(rescan.roots, [root]);
  } finally {
    await watcher.close();
  }
});

test('an inaccessible tree root warns once per failure, and again after a recurrence', async () => {
  const root = makeTempDir('obelisk-adw-denied-');
  const timers = fakeTimers();
  const warns = [];
  let denied = true;
  let probeCalls = 0;
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const access = async () => {
    probeCalls += 1;
    if (!denied) return;
    const error = new Error('permission denied');
    error.code = 'EACCES';
    throw error;
  };
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: () => {},
    subscribe,
    access,
    timers,
    logger: { warn: (msg) => warns.push(msg) },
  });

  try {
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the first failure schedules a retry');
    assert.equal(warns.length, 1, 'the first failure warns');
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1));
    assert.equal(probeCalls, 2);
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1));
    assert.equal(probeCalls, 3);
    assert.equal(warns.length, 1, 'a permanent failure warns once, not on every retry tick');

    // The root recovers: it establishes (which clears the dedup entry)...
    denied = false;
    timers.flush();
    assert.ok(await waitFor(() => subscriptions.length === 1), 'the recovered root is subscribed');

    // ...then its stream dies (one warn for the death) and the retry finds
    // the root inaccessible again — reported again, because the dedup entry
    // was cleared on establishment.
    subscriptions[0].callback(new Error('stream died'), []);
    denied = true;
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the dead stream schedules a retry');
    timers.flush();
    assert.ok(
      await waitFor(() => warns.filter((msg) => msg.includes('cannot access')).length === 2),
      'the same access failure warns again after a recovery',
    );
  } finally {
    await watcher.close();
  }
});

test('file targets are polled for appearance, append, replacement, and disappearance — never subscribed', async () => {
  const root = makeTempDir('obelisk-adw-file-');
  const file = join(root, 'session_index.jsonl');
  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  let state = { dev: 1, ino: 11, size: 100, mtimeMs: 1000 };
  let missing = false;
  const stat = async () => {
    if (missing) {
      const error = new Error('no such file');
      error.code = 'ENOENT';
      throw error;
    }
    return { ...state };
  };
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'file', path: file }],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    stat,
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    timers.flush();
    // A poll tick is async; the next timer is registered when it completes.
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the next poll tick is scheduled');
  };

  try {
    // The file exists at first observation: this is reported as an
    // appearance on purpose — a redundant incremental startup build is
    // cheap, a silently baselined appearance is a missed event. There is no
    // silent-baseline state at all.
    await tick();
    assert.deepEqual(invalidations, [{ type: 'paths', paths: [file] }],
      'first observation of an existing file reports an appearance');

    state = { ...state, size: 160, mtimeMs: 2000 };
    await tick();
    assert.equal(invalidations.length, 2, 'an append is detected');

    state = { dev: 1, ino: 22, size: 160, mtimeMs: 2000 };
    await tick();
    assert.equal(invalidations.length, 3, 'a same-size replacement is detected by identity');

    missing = true;
    await tick();
    assert.equal(invalidations.length, 4, 'a disappearance is detected');

    await tick();
    assert.equal(invalidations.length, 4, 'a still-missing file does not re-report');

    missing = false;
    await tick();
    assert.equal(invalidations.length, 5, 'a re-appearance is detected');

    assert.equal(subscriptions.length, 0, 'a file target never reaches the tree backend');
  } finally {
    await watcher.close();
  }
});

test('close unsubscribes trees and leaves no timers behind', async () => {
  const root = makeTempDir('obelisk-adw-close-');
  const file = join(root, 'session_index.jsonl');
  const timers = fakeTimers();
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }, { kind: 'file', path: file }],
    hotPolling: false,
    onInvalidate: () => {},
    subscribe,
    stat: async () => ({ dev: 1, ino: 1, size: 1, mtimeMs: 1 }),
    timers,
    logger: { warn: () => {} },
  });

  assert.ok(await waitFor(() => subscriptions.length === 1), 'the tree root is subscribed');
  assert.ok(timers.pendingCount > 0, 'the poll timer is scheduled');

  await watcher.close();
  assert.equal(subscriptions[0].unsubscribed, true, 'the tree subscription is released');
  assert.equal(timers.pendingCount, 0, 'no retry or poll timer survives close');
  timers.flush();
});


test('close waits for an in-flight subscribe, and no invalidation fires after close', async () => {
  const root = makeTempDir('obelisk-adw-inflight-');
  const invalidations = [];
  let resolveSubscribe = null;
  let capturedCallback = null;
  let unsubscribed = false;
  const subscribe = (_root, callback) => {
    capturedCallback = callback;
    return new Promise((resolve) => { resolveSubscribe = resolve; });
  };
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    logger: { warn: () => {} },
  });

  assert.ok(await waitFor(() => resolveSubscribe !== null), 'the root probe reached subscribe');
  const closePromise = watcher.close();

  // The subscribe settles after close() began: close() must not complete
  // while that subscription is alive.
  resolveSubscribe({
    unsubscribe() {
      unsubscribed = true;
      return Promise.resolve();
    },
  });
  await closePromise;
  assert.ok(unsubscribed, 'the late-settling subscription is unsubscribed before close completes');

  capturedCallback(null, [{ type: 'update', path: join(root, 'late.jsonl') }]);
  assert.deepEqual(invalidations, [], 'no invalidation fires after close');
});

test('close() guards event delivery synchronously, before its promise settles', async () => {
  // The app's quit path relies on this exact property (#187): close() must
  // flip the guard in the same tick it is called, so a FSEvents delivery
  // racing process teardown is a no-op even when close() itself never
  // completes. If the guard ever moved behind an await, the bounded quit
  // would re-open the teardown crash.
  const root = makeTempDir('obelisk-adw-sync-guard-');
  const invalidations = [];
  let capturedCallback = null;
  let resolveUnsubscribe = null;
  const subscribe = (_root, callback) => {
    capturedCallback = callback;
    return Promise.resolve({
      unsubscribe() {
        return new Promise((resolve) => { resolveUnsubscribe = resolve; });
      },
    });
  };
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    logger: { warn: () => {} },
  });

  assert.ok(await waitFor(() => capturedCallback !== null), 'the tree root is subscribed');
  const closePromise = watcher.close();
  let settled = false;
  void closePromise.then(() => { settled = true; });

  // Delivered in the same tick as close(), with the unsubscribe still
  // pending: the guard must already hold.
  capturedCallback(null, [{ type: 'update', path: join(root, 'x.jsonl') }]);
  assert.deepEqual(invalidations, [], 'an event delivered synchronously after close() is a no-op');
  await Promise.resolve();
  assert.equal(settled, false, 'close() is still pending — the guard did not depend on completion');

  resolveUnsubscribe();
  await closePromise;
  assert.equal(settled, true);
});


test('close awaits the unsubscribe of a subscription dropped by a stream error', async () => {
  const root = makeTempDir('obelisk-adw-dropclose-');
  let capturedCallback = null;
  let releaseUnsubscribe = null;
  const subscribe = (_root, callback) => {
    capturedCallback = callback;
    return Promise.resolve({
      unsubscribe: () => new Promise((resolve) => { releaseUnsubscribe = resolve; }),
    });
  };
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: () => {},
    subscribe,
    logger: { warn: () => {} },
  });

  assert.ok(await waitFor(() => capturedCallback !== null), 'the root is subscribed');
  // Let the establishment microtask land so the subscription is in the map.
  await new Promise((resolve) => setTimeout(resolve, 20));

  // The stream dies; dropRoot unsubscribes fire-and-forget. close() called
  // in that window must still wait for the cleanup.
  capturedCallback(new Error('stream died'), []);
  assert.ok(releaseUnsubscribe !== null, 'the dropped subscription is being unsubscribed');
  let closeResolved = false;
  const closePromise = watcher.close().then(() => { closeResolved = true; });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closeResolved, false, 'close waits for the dropped subscription cleanup');
  releaseUnsubscribe();
  await closePromise;
  assert.ok(closeResolved, 'close completes once the cleanup lands');
});


// ---------------------------------------------------------------- hot overlay

test('a hint-promoted hot file reports its first observation, then later appends are detected', async () => {
  const root = makeTempDir('obelisk-adw-hot-');
  const file = join(root, 'active.jsonl');
  const timers = fakeTimers();
  const invalidations = [];
  let state = { dev: 1, ino: 11, size: 100, mtimeMs: 1000 };
  const statCalls = [];
  const watcher = createAdaptiveWatcher({
    targets: [],
    onInvalidate: (inv) => invalidations.push(inv),
    hotPolling: true,
    stat: async (p) => { statCalls.push(p); return { ...state }; },
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the next poll tick is scheduled');
  };

  try {
    // The public promote() is the build-hint channel: appends after the
    // build finished are covered by no delivered signal, so the first
    // observation must report — never baseline silently.
    watcher.promote(file);
    await tick();
    assert.deepEqual(invalidations, [{ type: 'paths', paths: [file] }],
      'a hint-promoted file reports its first observation as an appearance');

    state = { ...state, size: 180, mtimeMs: 2000 };
    await tick();
    assert.equal(invalidations.length, 2, 'a post-promotion append is detected');
    assert.ok(statCalls.every((p) => p === file), 'only the hot file is polled');
  } finally {
    await watcher.close();
  }
});

test('the hot set never exceeds its cap and evicted files stop being polled', async () => {
  const root = makeTempDir('obelisk-adw-cap-');
  const timers = fakeTimers();
  const statCalls = [];
  const watcher = createAdaptiveWatcher({
    targets: [],
    onInvalidate: () => {},
    hotPolling: true,
    maxHotFiles: 2,
    stat: async (p) => { statCalls.push(p); return { dev: 1, ino: 1, size: 1, mtimeMs: 1 }; },
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the next poll tick is scheduled');
  };

  try {
    const files = ['a', 'b', 'c', 'd'].map((name) => join(root, `${name}.jsonl`));
    for (const file of files) watcher.promote(file);
    await tick();
    const polled = new Set(statCalls);
    assert.deepEqual([...polled].sort(), [files[2], files[3]].sort(),
      'only the two most recently promoted files are polled');

    statCalls.length = 0;
    await tick();
    assert.ok(!statCalls.includes(files[0]) && !statCalls.includes(files[1]),
      'evicted files are never polled again');

    // Re-promoting an existing hot file only refreshes its LRU position.
    watcher.promote(files[3]);
    watcher.promote(files[2]);
    watcher.promote(files[0]);
    statCalls.length = 0;
    await tick();
    assert.deepEqual(new Set(statCalls), new Set([files[2], files[0]]),
      're-promotion evicts the least recently active, not the just-refreshed');
  } finally {
    await watcher.close();
  }
});

test('native events promote matching paths before delivering the invalidation', async () => {
  const root = makeTempDir('obelisk-adw-promote-');
  const timers = fakeTimers();
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const invalidations = [];
  let state = { dev: 1, ino: 11, size: 10, mtimeMs: 1000 };
  const statCalls = [];
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root, filter: /\.jsonl$/ }],
    onInvalidate: (inv) => invalidations.push(inv),
    hotPolling: true,
    subscribe,
    stat: async (p) => { statCalls.push(p); return { ...state }; },
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1), 'the next poll tick is scheduled');
  };

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1), 'the tree root is subscribed');
    subscriptions[0].callback(null, [
      { type: 'create', path: join(root, 'new-session.jsonl') },
      { type: 'create', path: join(root, 'notes.txt') },
    ]);
    assert.ok(await waitFor(() => invalidations.length === 1), 'the matching event is delivered and non-matching file dropped');
    assert.deepEqual(invalidations[0], { type: 'paths', paths: [join(root, 'new-session.jsonl')] });
    statCalls.length = 0;
    await tick();
    assert.deepEqual([...new Set(statCalls)], [join(root, 'new-session.jsonl')],
      'only filter-matching paths enter the hot set');
    const afterPromotion = invalidations.length;
    assert.equal(afterPromotion, 1, 'the first poll does not repeat a native event without a build hint');

    // Event promotion baselines silently (the event already delivered the
    // change); a later append through a possibly-invisible writer is polled.
    state = { ...state, size: 40, mtimeMs: 2000 };
    await tick();
    const appended = invalidations.slice(afterPromotion)
      .some((inv) => inv.type === 'paths' && inv.paths.includes(join(root, 'new-session.jsonl')));
    assert.ok(appended, 'a post-promotion append on an event-promoted file is detected');

    // Delete events never promote: the removed transcript would otherwise
    // hold a hot slot while permanently missing.
    subscriptions[0].callback(null, [{ type: 'delete', path: join(root, 'gone.jsonl') }]);
    statCalls.length = 0;
    await tick();
    assert.ok(!statCalls.includes(join(root, 'gone.jsonl')), 'a delete event does not promote');
  } finally {
    await watcher.close();
  }
});

for (const timing of ['before', 'after']) {
  test(`a build hint ${timing} the first hot poll catches a silent append exactly once`, async () => {
    const root = makeTempDir('obelisk-adw-create-hint-');
    const file = join(root, 'session.jsonl');
    const timers = fakeTimers();
    const { subscriptions, subscribe } = fakeSubscribeStore();
    const reads = [];
    const watcher = createAdaptiveWatcher({
      targets: [{ kind: 'tree', path: root }],
      hotPolling: true,
      subscribe,
      timers,
      onInvalidate(inv) {
        if (inv.type === 'paths' && inv.paths.includes(file)) reads.push(fs.readFileSync(file, 'utf8'));
      },
    });
    const tick = async () => {
      timers.flush();
      assert.ok(await waitFor(() => timers.pendingCount === 1), 'the next poll tick is scheduled');
    };

    const fd = fs.openSync(file, 'a');
    try {
      assert.ok(await waitFor(() => subscriptions.length === 1), 'the tree root is subscribed');
      fs.writeSync(fd, '1\n');
      subscriptions[0].callback(null, [{ type: 'create', path: file }]);
      assert.deepEqual(reads, ['1\n']);
      if (timing === 'before') watcher.promote([file]);
      fs.writeSync(fd, '2\n');
      if (timing === 'after') {
        await tick();
        assert.equal(reads.length, 1);
        watcher.promote([file]);
      }
      await tick();
      assert.deepEqual(reads, ['1\n', '1\n2\n']);

      watcher.promote([file]);
      await tick();
      assert.equal(reads.length, 2, 'the catch-up build hint does not trigger another read');
    } finally {
      fs.closeSync(fd);
      await watcher.close();
    }
  });
}

test('a directory hint is dropped from the hot set instead of being polled forever', async () => {
  // Kimi's unit key is the session directory, so watchHints can contain
  // directories; polling one cannot see appends to the wire file inside.
  const root = makeTempDir('obelisk-adw-dirhint-');
  const dirTarget = join(root, 'session-dir');
  const timers = fakeTimers();
  const invalidations = [];
  const statCalls = [];
  const watcher = createAdaptiveWatcher({
    targets: [],
    onInvalidate: (inv) => invalidations.push(inv),
    hotPolling: true,
    stat: async (p) => {
      statCalls.push(p);
      return { dev: 1, ino: 1, size: 64, mtimeMs: 1000, isDirectory: true };
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    watcher.promote(dirTarget);
    assert.equal(timers.pendingCount, 1, 'promoting a hint wakes the idle poller');
    timers.flush();
    assert.ok(await waitFor(() => statCalls.length === 1 && timers.pendingCount === 0),
      'directory hint is probed once, evicted, and the empty poller goes back to sleep');
    assert.deepEqual(invalidations, [], 'a directory hint reports nothing');
    timers.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(statCalls.length, 1, 'a directory hint is evicted from the hot set, not polled again');
  } finally {
    await watcher.close();
  }
});

test('hotPolling disabled makes promote and initialHotFiles no-ops', async () => {
  const root = makeTempDir('obelisk-adw-disabled-');
  const file = join(root, 'active.jsonl');
  const timers = fakeTimers();
  const statCalls = [];
  const watcher = createAdaptiveWatcher({
    targets: [],
    onInvalidate: () => {},
    hotPolling: false,
    initialHotFiles: [file],
    stat: async (p) => { statCalls.push(p); return { dev: 1, ino: 1, size: 1, mtimeMs: 1 }; },
    timers,
    logger: { warn: () => {} },
  });

  try {
    watcher.promote(file);
    timers.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(statCalls.length, 0, 'nothing is polled while the overlay is disabled');
    assert.equal(timers.pendingCount, 0, 'no poll timer is scheduled at all');
  } finally {
    await watcher.close();
  }
});

test('a transcript opened before watching and appended without close is detected by polling', async () => {
  // The production Codex write pattern (docs/watcher-backend-options-research.md):
  // one fd opened before subscription, appended continuously, never closed
  // during the session. FSEvents delivers nothing until close; the poller
  // must still see the growth. Uses the real fs stat against a real file —
  // only Parcel is faked (it stays silent, worst case).
  const root = makeTempDir('obelisk-adw-longopen-');
  const file = join(root, 'live-session.jsonl');
  fs.writeFileSync(file, '{"line":0}\n');
  const fd = fs.openSync(file, 'a');

  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    onInvalidate: (inv) => invalidations.push(inv),
    hotPolling: true,
    initialHotFiles: [file],
    subscribe,
    pollIntervalMs: 40,
    stat: fs.promises.stat,
    access: fs.promises.access,
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount > 0), 'the next tick is scheduled');
  };

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1), 'the tree root is subscribed');
    await tick(); // silent baseline for the seeded hot file
    const baselineCount = invalidations.length;

    // Append through the still-open descriptor — no close, no FSEvents.
    for (let i = 1; i <= 5; i++) fs.writeSync(fd, `{"line":${i}}\n`);
    fs.fsyncSync(fd);

    let detected = false;
    for (let attempt = 0; attempt < 10 && !detected; attempt++) {
      await tick();
      detected = invalidations.slice(baselineCount)
        .some((inv) => inv.type === 'paths' && inv.paths.includes(file));
    }
    assert.ok(detected, 'appends through the long-open fd are detected within a few poll ticks');
  } finally {
    fs.closeSync(fd);
    await watcher.close();
  }
});

// -------------------------------------------------- deepened contract (Mod 1)

test('idle poller schedules zero timers when observed set is empty, wakes on promote, and sleeps on disappearance', async () => {
  const root = makeTempDir('obelisk-adw-idle-');
  const hotFile = join(root, 'ephemeral.jsonl');
  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  let exists = true;
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root, filter: /\.(?:md|json)$/, hot: false }],
    onInvalidate: (inv) => invalidations.push(inv),
    hotPolling: true,
    subscribe,
    stat: async () => {
      if (!exists) {
        const err = new Error('gone');
        err.code = 'ENOENT';
        throw err;
      }
      return { dev: 1, ino: 9, size: 42, mtimeMs: 100 };
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1), 'tree root subscribed');
    assert.equal(timers.pendingCount, 0, 'hotPolling with zero pinned/hot files schedules zero timers');

    // Non-hot tree target never promotes matching events into polling.
    subscriptions[0].callback(null, [{ type: 'create', path: join(root, 'recap.md') }]);
    assert.equal(timers.pendingCount, 0, 'hot:false tree events keep the poller asleep');
    assert.deepEqual(invalidations, [{ type: 'paths', paths: [join(root, 'recap.md')] }]);

    // Explicit promote wakes the poller.
    watcher.promote(hotFile);
    assert.equal(timers.pendingCount, 1, 'promoting a hot file schedules a poll timer');
    timers.flush();
    assert.ok(await waitFor(() => invalidations.length === 2 && timers.pendingCount === 1));

    // Once the hot file disappears, it reports once, releases its slot, and stops the timer.
    exists = false;
    timers.flush();
    assert.ok(await waitFor(() => invalidations.length === 3 && timers.pendingCount === 0),
      'poller stops scheduling timers once the last hot file disappears');
  } finally {
    await watcher.close();
  }
});

test('per-root state machine emits rescan for a late root even while a sibling slow root is still probing', async () => {
  const base = makeTempDir('obelisk-adw-slowroot-');
  const slowRoot = join(base, 'network-slow');
  const lateRoot = join(base, 'late-created');
  fs.mkdirSync(slowRoot, { recursive: true });

  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  let releaseSlowAccess = null;
  const access = (targetPath) => {
    if (targetPath === slowRoot) {
      return new Promise((resolve) => { releaseSlowAccess = resolve; });
    }
    return fs.promises.access(targetPath);
  };

  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: slowRoot },
      { kind: 'tree', path: lateRoot },
    ],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    access,
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => timers.pendingCount === 1 && releaseSlowAccess !== null),
      'missing lateRoot schedules retry while slowRoot hangs in initial access');
    fs.mkdirSync(lateRoot, { recursive: true });
    const nativeLateRoot = fs.realpathSync.native(lateRoot);
    timers.flush();
    assert.ok(await waitFor(() => subscriptions.some((s) => s.root === nativeLateRoot)),
      'lateRoot subscribes while slowRoot is still pending');
    assert.deepEqual(invalidations, [{
      type: 'rescan',
      roots: [lateRoot],
      reason: 'root-established',
    }], 'lateRoot emits rescan without being blocked by slowRoot initial pass');

    // When slowRoot finally finishes its initial probe, it transitions initial -> active quietly.
    releaseSlowAccess();
    assert.ok(await waitFor(() => subscriptions.filter((s) => !s.unsubscribed).length === 2));
    assert.equal(invalidations.length, 1, 'slowRoot initial establishment stays quiet');
  } finally {
    if (releaseSlowAccess) releaseSlowAccess();
    await watcher.close();
  }
});

test('parent-child and symlink tree roots subsume into one native subscription and route rules independently', async () => {
  const base = makeTempDir('obelisk-adw-subsume-');
  const parentRoot = join(base, 'workspace');
  const childRoot = join(parentRoot, 'sessions');
  const symlinkRoot = join(base, 'sessions-link');
  fs.mkdirSync(childRoot, { recursive: true });
  fs.symlinkSync(childRoot, symlinkRoot, 'dir');

  const timers = fakeTimers();
  const invalidations = [];
  const statCalls = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  let parentAccessible = false;

  const watcher = createAdaptiveWatcher({
    targets: [
      // Child & symlink establish first while parent is temporarily inaccessible;
      // global /g flag on filter verifies stateless normalization.
      { kind: 'tree', path: parentRoot, filter: /\.md$/g, hot: false },
      { kind: 'tree', path: childRoot, filter: /\.jsonl$/g, hot: true },
      { kind: 'tree', path: symlinkRoot, filter: /\.jsonl$/y, hot: true },
    ],
    hotPolling: true,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    access: async (p) => {
      if (p === parentRoot && !parentAccessible) {
        const err = new Error('not yet');
        err.code = 'ENOENT';
        throw err;
      }
      return fs.promises.access(p);
    },
    stat: async (p) => {
      statCalls.push(p);
      return { dev: 1, ino: 1, size: 10, mtimeMs: 1 };
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    // childRoot and symlinkRoot share realpath(childRoot) -> single subscription!
    assert.ok(await waitFor(() => subscriptions.filter((s) => !s.unsubscribed).length === 1),
      'childRoot and its symlink deduplicate via async realpath to one subscription');
    assert.equal(subscriptions[0].root, fs.realpathSync.native(childRoot));

    // Consecutive .jsonl events never flip-flop despite /g and /y flags.
    // Native @parcel/watcher is subscribed to childSub.root (native realpath) and emits physical paths.
    const childSub = subscriptions[0];
    const s1 = join(childRoot, 'one.jsonl');
    childSub.callback(null, [{ type: 'create', path: join(childSub.root, 'one.jsonl') }]);
    childSub.callback(null, [{ type: 'create', path: join(childSub.root, 'two.jsonl') }]);
    assert.equal(invalidations.length, 2, 'g/y regex flags are stripped so consecutive matches never miss');
    assert.ok(invalidations[0].paths.includes(s1) && invalidations[0].paths.includes(join(symlinkRoot, 'one.jsonl')),
      'physical event projects to both childRoot and symlinkRoot logical targets');

    // Now parentRoot becomes accessible: subscribing parentRoot subsumes and unsubscribes childRoot!
    parentAccessible = true;
    timers.flush();
    const nativeParentRoot = fs.realpathSync.native(parentRoot);
    assert.ok(await waitFor(() => {
      const active = subscriptions.filter((s) => !s.unsubscribed);
      return active.length === 1 && active[0].root === nativeParentRoot;
    }), 'establishing parentRoot unsubscribes the redundant childRoot subscription');
    assert.equal(childSub.unsubscribed, true);

    invalidations.length = 0;
    const parentSub = subscriptions.find((s) => !s.unsubscribed);
    parentSub.callback(null, [
      { type: 'create', path: join(parentSub.root, 'notes.md') },
      { type: 'create', path: join(parentSub.root, 'sessions', 'three.jsonl') },
    ]);
    assert.equal(invalidations.length, 1);
    assert.ok(invalidations[0].paths.includes(join(parentRoot, 'notes.md')));
    assert.ok(invalidations[0].paths.includes(join(childRoot, 'three.jsonl')));
    assert.ok(invalidations[0].paths.includes(join(symlinkRoot, 'three.jsonl')));
  } finally {
    await watcher.close();
  }
});

test('pollTick runs stat probes with bounded concurrency and preserves deterministic output order', async () => {
  const root = makeTempDir('obelisk-adw-concurrency-');
  const files = Array.from({ length: 18 }, (_, i) => join(root, `f-${String(i).padStart(2, '0')}.jsonl`));
  const timers = fakeTimers();
  const invalidations = [];

  let inFlight = 0;
  let peakInFlight = 0;
  let releaseFirst = null;

  const watcher = createAdaptiveWatcher({
    targets: files.map((path) => ({ kind: 'file', path })),
    hotPolling: false,
    statConcurrency: 8,
    onInvalidate: (inv) => invalidations.push(inv),
    stat: async (p) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        if (p === files[0]) {
          await new Promise((resolve) => { releaseFirst = resolve; });
        } else {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return { dev: 1, ino: files.indexOf(p) + 1, size: 100, mtimeMs: 1000 };
      } finally {
        inFlight -= 1;
      }
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    timers.flush();
    // Even with files[0] blocked, the remaining 7 worker slots drain files[1..17]!
    assert.ok(await waitFor(() => peakInFlight === 8 && releaseFirst !== null),
      'stat concurrency reaches the configured bound of 8 and is not blocked by one slow file');
    assert.ok(peakInFlight <= 8, 'stat concurrency never exceeds 8');
    releaseFirst();
    assert.ok(await waitFor(() => invalidations.length === 1));
    assert.deepEqual(invalidations[0], { type: 'paths', paths: files },
      'invalidated paths are emitted in deterministic target snapshot order');
  } finally {
    if (releaseFirst) releaseFirst();
    await watcher.close();
  }
});

test('promote(newestFirst) and initialHotFiles keep the newest entries and evict the oldest first', async () => {
  const root = makeTempDir('obelisk-adw-newest-');
  const timers = fakeTimers();
  const statCalls = [];
  const f = (n) => join(root, `s${n}.jsonl`);

  const watcher = createAdaptiveWatcher({
    targets: [],
    hotPolling: true,
    maxHotFiles: 3,
    // f(1) is newest, f(4) is oldest
    initialHotFiles: [f(1), f(2), f(3), f(4)],
    onInvalidate: () => {},
    stat: async (p) => {
      statCalls.push(p);
      return { dev: 1, ino: 1, size: 10, mtimeMs: 1 };
    },
    timers,
    logger: { warn: () => {} },
  });

  const tick = async () => {
    statCalls.length = 0;
    timers.flush();
    assert.ok(await waitFor(() => timers.pendingCount === 1));
  };

  try {
    await tick();
    assert.deepEqual(new Set(statCalls), new Set([f(1), f(2), f(3)]),
      'initialHotFiles keeps the first maxHotFiles newest items and drops f(4)');

    // Promoting a single newer file f(0) must evict f(3) (the oldest of f1,f2,f3), NOT f(1)!
    watcher.promote(f(0));
    await tick();
    assert.deepEqual(new Set(statCalls), new Set([f(0), f(1), f(2)]),
      'f(3) was at LRU head and is evicted first while newest f(1) survives');

    // Batch promote([newest, second]) refreshes/inserts in newest-first order.
    watcher.promote([f(9), f(8)]);
    await tick();
    assert.deepEqual(new Set(statCalls), new Set([f(9), f(8), f(0)]),
      'batch promote([f9, f8]) keeps f9 as MRU, f8 second, and retains previous MRU f0');
  } finally {
    await watcher.close();
  }
});

test('filtered tree drops transient SQLite/OS sidecars with zero stats, drops unrelated files, and delivers directories or ENOENT renames without hot promotion', async () => {
  const root = makeTempDir('obelisk-adw-filter-');
  const existingJson = join(root, 'unrelated.json');
  const dottedDir = join(root, 'profile.v2');
  const renamedAwayDir = join(root, 'old-profile');
  const validDb = join(root, 'profile-a', 'state.db-wal');
  fs.mkdirSync(join(root, 'profile-a'), { recursive: true });
  fs.mkdirSync(dottedDir, { recursive: true });
  fs.writeFileSync(existingJson, '{}');
  fs.writeFileSync(validDb, 'wal');

  const timers = fakeTimers();
  const invalidations = [];
  const statCalls = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();

  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root, filter: /^state\.db(?:-wal)?$/ }],
    hotPolling: true,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    stat: async (p) => {
      statCalls.push(p);
      return fs.promises.stat(p);
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1));

    // Transient sidecars: 0 stat calls, 0 invalidations, 0 poll timers!
    subscriptions[0].callback(null, [
      { type: 'create', path: join(root, 'profile-a', 'state.db-shm') },
      { type: 'delete', path: join(root, 'profile-a', 'state.db-shm') },
      { type: 'delete', path: join(root, 'profile-a', 'state.db-journal') },
      { type: 'update', path: join(root, '.DS_Store') },
      { type: 'update', path: join(root, 'Thumbs.db') },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(statCalls, [], 'transient -shm/-journal/.DS_Store/Thumbs.db trigger zero stat syscalls');
    assert.deepEqual(invalidations, [], 'transient sidecars trigger zero invalidations');
    assert.equal(timers.pendingCount, 0, 'transient sidecars never wake the hot poller');

    // Mixed batch: unrelated.json (regular file -> dropped), dottedDir (directory -> delivered, not hot),
    // renamedAwayDir (ENOENT -> delivered, not hot), validDb (matched -> delivered + hot promoted).
    subscriptions[0].callback(null, [
      { type: 'create', path: existingJson },
      { type: 'create', path: dottedDir },
      { type: 'delete', path: renamedAwayDir },
      { type: 'update', path: validDb },
    ]);
    assert.ok(await waitFor(() => invalidations.length === 1));
    assert.deepEqual(invalidations[0], {
      type: 'paths',
      paths: [dottedDir, renamedAwayDir, validDb],
    }, 'unrelated regular file is dropped while directory, ENOENT rename, and matched DB are delivered');

    // Flush one poll tick: ONLY validDb should be in hotFiles!
    statCalls.length = 0;
    timers.flush();
    assert.ok(await waitFor(() => statCalls.length === 1));
    assert.deepEqual(statCalls, [validDb], 'directories and ENOENT renames never enter hotFiles');
  } finally {
    await watcher.close();
  }
});

test('semilattice coalesce merges paths, preserves rescan over subsequent paths, and respects maxWaitMs', async () => {
  const base = makeTempDir('obelisk-adw-coalesce-');
  const root1 = join(base, 'r1');
  const lateRoot = join(base, 'r2');
  fs.mkdirSync(root1, { recursive: true });

  // Scheduled clock fake timers so debounceMs, stabilityMs, and maxWaitMs fire in chronological order.
  let now = 0;
  let nextId = 1;
  const queue = [];
  const clockTimers = {
    setTimeout(fn, ms = 0) {
      const entry = { id: nextId++, due: now + ms, fn, cancelled: false };
      queue.push(entry);
      return entry;
    },
    clearTimeout(entry) {
      if (entry) entry.cancelled = true;
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const runnable = queue
          .filter((e) => !e.cancelled && e.due <= target)
          .sort((a, b) => a.due - b.due || a.id - b.id)[0];
        if (!runnable) break;
        runnable.cancelled = true;
        now = runnable.due;
        runnable.fn();
      }
      now = target;
    },
  };

  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: root1, filter: /\.md$/, hot: false },
      { kind: 'tree', path: lateRoot, filter: /\.md$/, hot: false },
    ],
    coalesce: { debounceMs: 100, stabilityMs: 50, maxWaitMs: 250 },
    retryDelayMs: 1000,
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    timers: clockTimers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1));
    const sub1 = subscriptions[0];

    // 1. Continuous path events every 80ms (< debounceMs 100ms) flush at maxWaitMs (250ms).
    sub1.callback(null, [{ type: 'update', path: join(root1, 'a.md') }]);
    clockTimers.advance(80);
    sub1.callback(null, [{ type: 'update', path: join(root1, 'b.md') }]);
    clockTimers.advance(80);
    sub1.callback(null, [{ type: 'update', path: join(root1, 'a.md') }]);
    clockTimers.advance(80); // t=240ms
    sub1.callback(null, [{ type: 'update', path: join(root1, 'c.md') }]);
    assert.equal(invalidations.length, 0, 'not flushed before maxWaitMs while burst continues');
    clockTimers.advance(15); // t=255ms -> maxWaitMs (250ms) fires!
    assert.deepEqual(invalidations, [{
      type: 'paths',
      paths: [join(root1, 'a.md'), join(root1, 'b.md'), join(root1, 'c.md')],
    }], 'deduped burst flushes at maxWaitMs ceiling');

    // 2. Late root establishes (emits rescan), followed immediately by a paths event:
    // rescan ⊔ paths = rescan (must NOT downgrade to paths!).
    invalidations.length = 0;
    fs.mkdirSync(lateRoot, { recursive: true });
    clockTimers.advance(1000); // trigger retryDelayMs
    assert.ok(await waitFor(() => subscriptions.length === 2));
    sub1.callback(null, [{ type: 'update', path: join(root1, 'after-rescan.md') }]);
    clockTimers.advance(150); // debounce 100 + stability 50
    assert.deepEqual(invalidations, [{
      type: 'rescan',
      roots: [lateRoot],
      reason: 'root-established',
    }], 'rescan absorbs subsequent paths inside the coalesce window');
  } finally {
    await watcher.close();
  }
});

test('updateTargets dynamically adds/removes roots and files, and missing native backend degrades once cleanly', async () => {
  const base = makeTempDir('obelisk-adw-update-');
  const rootA = join(base, 'a');
  const rootB = join(base, 'b');
  const file1 = join(base, 'f1.db');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();

  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: rootA, filter: /\.jsonl$/ },
      { kind: 'file', path: file1 },
    ],
    hotPolling: true,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    stat: async () => ({ dev: 1, ino: 1, size: 10, mtimeMs: 1 }),
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1));
    const subA = subscriptions[0];
    assert.equal(timers.pendingCount, 1, 'pinned file1 scheduled poll timer');

    // Update targets: keep rootA, add rootB (must emit rescan), drop file1 (must stop empty poller).
    watcher.updateTargets([
      { kind: 'tree', path: rootA, filter: /\.jsonl$/ },
      { kind: 'tree', path: rootB, filter: /\.jsonl$/ },
    ]);
    assert.equal(timers.pendingCount, 0, 'removing the only polled file cancels the idle poll timer');
    assert.ok(await waitFor(() => subscriptions.filter((s) => !s.unsubscribed).length === 2));
    assert.equal(subA.unsubscribed, false, 'unchanged rootA subscription is preserved');
    assert.deepEqual(invalidations, [{
      type: 'rescan',
      roots: [rootB],
      reason: 'root-established',
    }], 'newly added rootB emits rescan on establishment');

    // Remove rootA -> unsubscribed!
    watcher.updateTargets([{ kind: 'tree', path: rootB, filter: /\.jsonl$/ }]);
    assert.equal(subA.unsubscribed, true, 'removed rootA is unsubscribed immediately');
  } finally {
    await watcher.close();
  }

  // Lazy native backend missing binary fallback: warns once, does not spin retry timers, still polls files.
  const warns = [];
  const fallbackTimers = fakeTimers();
  const fallbackInvalidations = [];
  const fallbackWatcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: rootA },
      { kind: 'file', path: file1 },
    ],
    hotPolling: false,
    loadSubscribe: async () => {
      const err = new Error("Cannot find package '@parcel/watcher'");
      err.code = 'ERR_MODULE_NOT_FOUND';
      throw err;
    },
    stat: async () => ({ dev: 1, ino: 7, size: 50, mtimeMs: 100 }),
    onInvalidate: (inv) => fallbackInvalidations.push(inv),
    timers: fallbackTimers,
    logger: { warn: (msg) => warns.push(msg) },
  });

  try {
    assert.ok(await waitFor(() => warns.length === 1), 'missing native backend logs a single warning');
    assert.equal(fallbackTimers.pendingCount, 1, 'only the file poller timer is scheduled (no tree retry loop)');
    fallbackTimers.flush();
    assert.ok(await waitFor(() => fallbackInvalidations.length === 1), 'file polling still functions without native tree backend');
  } finally {
    await fallbackWatcher.close();
  }
});

test('isPathWithin handles POSIX boundaries and Windows drive-letter case-insensitivity / separators', () => {
  assert.equal(isPathWithin('/Users/alice', '/Users/alice/sub/a.jsonl', false), true);
  assert.equal(isPathWithin('/Users/alice/', '/Users/alice', false), true);
  assert.equal(isPathWithin('/Users/alice', '/Users/alice-bob/a.jsonl', false), false);
  assert.equal(isPathWithin('/', '/Users/alice', false), true);

  assert.equal(isPathWithin('C:\\Users\\Alice', 'c:/users/alice/sessions/a.jsonl', true), true);
  assert.equal(isPathWithin('C:\\', 'c:\\Users\\Alice', true), true);
  assert.equal(isPathWithin('C:\\Users\\Alice', 'C:\\Users\\Alice2\\a.jsonl', true), false);
});

test('close() awaits in-flight unsubscribe of an early-aborted subscription (Critical #1)', async () => {
  const root = makeTempDir('obelisk-adw-abort-close-');
  let resolveSubscribe = null;
  let releaseUnsubscribe = null;
  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: root }],
    hotPolling: false,
    onInvalidate: () => {},
    subscribe: () => new Promise((resolve) => { resolveSubscribe = resolve; }),
    logger: { warn: () => {} },
  });

  assert.ok(await waitFor(() => resolveSubscribe !== null), 'subscribe started');
  // Remove target while subscribe is still in flight so resolution hits !anyLogicalNeedsPhys early-abort.
  watcher.updateTargets([]);
  resolveSubscribe({
    unsubscribe: () => new Promise((resolve) => { releaseUnsubscribe = resolve; }),
  });
  assert.ok(await waitFor(() => releaseUnsubscribe !== null), 'early-abort triggered sub.unsubscribe()');

  let closeSettled = false;
  const closePromise = watcher.close().then(() => { closeSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(closeSettled, false, 'close() must wait for early-aborted native unsubscribe to finish');

  releaseUnsubscribe();
  await closePromise;
  assert.equal(closeSettled, true);
});

test('Windows mixed-case realpath and events rebase onto lexicalPath and deduplicate pinned/hot sets (Important #2)', async () => {
  const timers = fakeTimers();
  const invalidations = [];
  const statCalls = [];
  let emit = null;
  const lexicalRoot = 'c:\\Users\\alice\\data';
  const pinnedDb = 'c:\\Users\\alice\\data\\opencode.db';

  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: lexicalRoot, filter: /^opencode(?:-[a-zA-Z0-9._-]+)?\.db(?:-wal)?$/ },
      { kind: 'file', path: pinnedDb },
    ],
    hotPolling: true,
    onInvalidate: (inv) => invalidations.push(inv),
    access: async () => {},
    realpath: async () => 'C:\\Users\\Alice\\Data',
    subscribe: async (_root, cb) => {
      emit = cb;
      return { unsubscribe: async () => {} };
    },
    stat: async (p) => {
      statCalls.push(p);
      return { dev: 1, ino: 1, size: 100, mtimeMs: 10 };
    },
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => emit !== null));
    // Native events arrive with canonical NTFS uppercase casing from @parcel/watcher.
    emit(null, [
      { type: 'update', path: 'C:\\Users\\Alice\\Data\\opencode.db' },
      { type: 'create', path: 'C:\\Users\\Alice\\Data\\opencode-dev.db' },
    ]);
    assert.deepEqual(invalidations, [{
      type: 'paths',
      paths: [
        'c:\\Users\\alice\\data\\opencode.db',
        'c:\\Users\\alice\\data\\opencode-dev.db',
      ],
    }], 'delivered paths rebase onto caller lexicalPath casing');

    // Re-promoting with uppercase casing must refresh the existing hot slot, not duplicate it,
    // and pinned opencode.db must not enter hotFiles (only 2 files polled total).
    watcher.promote('C:\\Users\\Alice\\Data\\opencode-dev.db');
    statCalls.length = 0;
    timers.flush();
    assert.ok(await waitFor(() => statCalls.length >= 2));
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(statCalls.length, 2, 'pinned file and hot file are each polled once without case duplication');
  } finally {
    await watcher.close();
  }
});

test('updateTargets drops stale in-flight stat probes, prunes coalesced events, and evicts hot files when filter narrows or hot flips false (Important #3)', async () => {
  const base = makeTempDir('obelisk-adw-stale-update-');
  const rootA = join(base, 'a');
  const rootB = join(base, 'b');
  const subDir = join(rootA, 'dir.v2');
  const jsonFile = join(rootA, 'meta.json');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(jsonFile, '{}');

  let now = 0;
  let nextId = 1;
  const queue = [];
  const clock = {
    setTimeout(fn, ms = 0) {
      const e = { id: nextId++, due: now + ms, fn, cancelled: false };
      queue.push(e);
      return e;
    },
    clearTimeout(e) { if (e) e.cancelled = true; },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const r = queue.filter((e) => !e.cancelled && e.due <= target).sort((a, b) => a.due - b.due || a.id - b.id)[0];
        if (!r) break;
        r.cancelled = true;
        now = r.due;
        r.fn();
      }
      now = target;
    },
    get pendingCount() { return queue.filter((e) => !e.cancelled).length; },
  };

  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  let releaseDirStat = null;

  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'tree', path: rootA, filter: /\.(?:jsonl|json)$/, hot: true }],
    coalesce: { debounceMs: 100 },
    hotPolling: true,
    pollIntervalMs: 500,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    stat: async (p) => {
      if (p === subDir && releaseDirStat === null) {
        await new Promise((resolve) => { releaseDirStat = resolve; });
        return { dev: 1, ino: 2, size: 64, mtimeMs: 1, isDirectory: true };
      }
      return { dev: 1, ino: 1, size: 10, mtimeMs: 1, isDirectory: false };
    },
    timers: clock,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.length === 1));
    // 1. Emit jsonFile (buffered in coalescer AND promoted into hotFiles) + subDir (blocked in stat).
    subscriptions[0].callback(null, [{ type: 'create', path: jsonFile }]);
    subscriptions[0].callback(null, [{ type: 'create', path: subDir }]);
    assert.ok(await waitFor(() => releaseDirStat !== null));

    // Narrow rootA filter to /\.jsonl$/ (excluding .json) before coalesce flushes, then remove rootA before stat finishes!
    watcher.updateTargets([{ kind: 'tree', path: rootA, filter: /\.jsonl$/, hot: true }]);
    clock.advance(150);
    assert.deepEqual(invalidations, [], 'narrowing filter prunes buffered meta.json from coalescer and hotFiles');
    assert.equal(clock.pendingCount, 0, 'evicting narrowed meta.json leaves zero poll timers');

    // Remove rootA completely while subDir stat is still in flight, then release stat.
    watcher.updateTargets([]);
    releaseDirStat();
    await new Promise((resolve) => setTimeout(resolve, 20));
    clock.advance(200);
    assert.deepEqual(invalidations, [], 'in-flight stat probe for removed rootA is dropped after updateTargets');
  } finally {
    if (releaseDirStat) releaseDirStat();
    await watcher.close();
  }
});

test('concurrent parent and child tree probes avoid redundant child subscribe and never downgrade covered child on subscribe failure (Important #4)', async () => {
  const base = makeTempDir('obelisk-adw-parent-race-');
  const parentRoot = join(base, 'parent');
  const childRoot = join(parentRoot, 'child');
  fs.mkdirSync(childRoot, { recursive: true });
  const nativeChildRoot = fs.realpathSync.native(childRoot);

  const invalidations = [];
  const subscribedRoots = [];
  let parentCb = null;
  let rejectChildSub = null;
  let resolveChildAccess = null;
  let resolveParentAccess = null;

  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: parentRoot, filter: /\.md$/, hot: false },
      { kind: 'tree', path: childRoot, filter: /\.jsonl$/, hot: false },
    ],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    access: (p) => new Promise((resolve) => {
      if (p === childRoot) resolveChildAccess = resolve;
      else resolveParentAccess = resolve;
    }),
    subscribe: (root, cb) => {
      subscribedRoots.push(root);
      if (root === nativeChildRoot) {
        return new Promise((_resolve, reject) => { rejectChildSub = reject; });
      }
      parentCb = cb;
      return Promise.resolve({ unsubscribe: async () => {} });
    },
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => resolveChildAccess !== null && resolveParentAccess !== null));
    // Child enters subscribe first, then parent establishes and covers child, then child's redundant subscribe rejects!
    resolveChildAccess();
    assert.ok(await waitFor(() => rejectChildSub !== null));
    resolveParentAccess();
    assert.ok(await waitFor(() => parentCb !== null));
    // Give microtasks a turn so parent activation covers childRoot.
    await new Promise((resolve) => setTimeout(resolve, 20));

    rejectChildSub(new Error('redundant child subscribe failed'));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Child must remain active (covered by parent) and route .jsonl events immediately!
    parentCb(null, [{ type: 'create', path: join(childRoot, 'live.jsonl') }]);
    assert.deepEqual(invalidations, [{
      type: 'paths',
      paths: [join(childRoot, 'live.jsonl')],
    }], 'covered child root stays active and routes events despite child subscribe rejection');
  } finally {
    await watcher.close();
  }
});

test('overlapping unfiltered hot:false parent and filtered hot:true child only hot-promotes files matching the hot rule (Important #5)', async () => {
  const base = makeTempDir('obelisk-adw-hot-overlap-');
  const parentRoot = join(base, 'parent');
  const childRoot = join(parentRoot, 'child');
  fs.mkdirSync(childRoot, { recursive: true });

  const timers = fakeTimers();
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();

  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: parentRoot, hot: false },
      { kind: 'tree', path: childRoot, filter: /\.jsonl$/, hot: true },
    ],
    hotPolling: true,
    onInvalidate: (inv) => invalidations.push(inv),
    subscribe,
    stat: async () => ({ dev: 1, ino: 1, size: 10, mtimeMs: 1 }),
    timers,
    logger: { warn: () => {} },
  });

  try {
    assert.ok(await waitFor(() => subscriptions.filter((s) => !s.unsubscribed).length === 1));
    const activeSub = subscriptions.find((s) => !s.unsubscribed);
    activeSub.callback(null, [{ type: 'create', path: join(childRoot, 'notes.txt') }]);
    assert.equal(invalidations.length, 1, 'unfiltered parent delivers notes.txt');
    assert.equal(timers.pendingCount, 0, 'notes.txt does not match hot:true child filter and must not enter hotFiles');
  } finally {
    await watcher.close();
  }
});

test('path normalization runs in linear time on repeated separators and rebases Windows 8.3 short paths', async () => {
  const posixAdversarial = `/root${'/'.repeat(45_000)}x`;
  const winAdversarial = `C:\\root${'\\'.repeat(45_000)}x`;
  const start = performance.now();
  assert.equal(isPathWithin('/root', posixAdversarial, false), true);
  assert.equal(isPathWithin('C:\\root', winAdversarial, true), true);
  assert.equal(isPathWithin('C:\\\\', 'C:\\Users\\runneradmin', true), true);
  assert.equal(isPathWithin('///', '/tmp/session.jsonl', false), true);
  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 25, `expected O(n) separator trimming (<25ms), got ${elapsedMs.toFixed(1)}ms`);

  // Windows 8.3 short path (RUNNER~1) lexical target subscribes expanded physical path (runneradmin)
  // while rebasing emitted physical events (including pinned files under filtered trees) back onto lexicalPath.
  const shortRoot = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\obelisk-short';
  const longRoot = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\obelisk-short';
  const invalidations = [];
  const { subscriptions, subscribe } = fakeSubscribeStore();
  const watcher = createAdaptiveWatcher({
    targets: [
      { kind: 'tree', path: shortRoot, filter: /\.db$/, hot: false },
      { kind: 'file', path: `${shortRoot}\\history.jsonl` },
    ],
    hotPolling: false,
    onInvalidate: (inv) => invalidations.push(inv),
    access: async () => {},
    realpath: async () => longRoot,
    stat: async () => ({ dev: 1, ino: 1, size: 5, mtimeMs: 1, isDirectory: () => false }),
    subscribe,
    timers: fakeTimers(),
    logger: { warn: () => {} },
  });
  try {
    assert.ok(await waitFor(() => subscriptions.length === 1));
    assert.equal(subscriptions[0].root, longRoot);
    subscriptions[0].callback(null, [
      { type: 'update', path: `${longRoot}\\sub\\state.db` },
      { type: 'update', path: `${longRoot}\\history.jsonl` },
    ]);
    assert.deepEqual(invalidations, [{
      type: 'paths',
      paths: [
        `${shortRoot}\\sub\\state.db`,
        `${shortRoot}\\history.jsonl`,
      ],
    }]);
  } finally {
    await watcher.close();
  }
});
