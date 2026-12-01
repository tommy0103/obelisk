// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionLiveReloadCoordinator } from '../app/src/renderer/src/session-live-reload.mjs';
import { state } from '../app/src/renderer/src/store.js';
import {
  commitInitialData,
  fetchSessionDetailPatch,
  getCachedSessionDetail,
  loadSessionDetail,
  materializeSessionDetailPatch,
} from '../app/src/renderer/src/data.js';
import { assembleSessionDetail } from '../app/src/shared/session-detail-assembly.mjs';
import { createSessionPatch } from '../app/src/shared/session-patch.mjs';

test('live updates coalesce while scrolling and load only the latest after scroll end', async () => {
  let scrolling = true;
  let loads = 0;
  const commits = [];
  const coordinator = createSessionLiveReloadCoordinator({
    isScrolling: () => scrolling,
    load: async () => ++loads,
    commit: async snapshot => { commits.push(snapshot); },
  });

  await coordinator.request();
  await coordinator.request();
  await coordinator.request();
  assert.equal(loads, 0, 'patch preparation stays off the scrolling renderer task budget');
  assert.deepEqual(commits, []);

  scrolling = false;
  await coordinator.flush();
  assert.equal(loads, 1, 'scroll end loads the latest coalesced state once');
  assert.deepEqual(commits, [1]);

  await coordinator.flush();
  assert.equal(loads, 1, 'an idle flush without another update is a no-op');
});

test('an update arriving during an in-flight load skips the stale snapshot without overlap', async () => {
  let releaseFirstLoad;
  let activeLoads = 0;
  let maxActiveLoads = 0;
  let loads = 0;
  const commits = [];
  const firstLoadGate = new Promise(resolve => { releaseFirstLoad = resolve; });
  const coordinator = createSessionLiveReloadCoordinator({
    isScrolling: () => false,
    load: async () => {
      loads++;
      activeLoads++;
      maxActiveLoads = Math.max(maxActiveLoads, activeLoads);
      if (loads === 1) await firstLoadGate;
      activeLoads--;
      return loads;
    },
    commit: async snapshot => { commits.push(snapshot); },
  });

  const first = coordinator.request();
  const second = coordinator.request();
  releaseFirstLoad();
  await Promise.all([first, second]);

  assert.equal(loads, 2);
  assert.equal(maxActiveLoads, 1, 'snapshot loads remain serialized');
  assert.deepEqual(commits, [2], 'only the freshest loaded snapshot is committed');
});

test('scrolling that starts during IPC defers the loaded snapshot commit', async () => {
  let scrolling = false;
  let releaseLoad;
  let loads = 0;
  const commits = [];
  const loadGate = new Promise(resolve => { releaseLoad = resolve; });
  const coordinator = createSessionLiveReloadCoordinator({
    isScrolling: () => scrolling,
    load: async () => {
      loads++;
      await loadGate;
      return 'loaded-before-scroll-ended';
    },
    commit: async snapshot => { commits.push(snapshot); },
  });

  const request = coordinator.request();
  scrolling = true;
  releaseLoad();
  await request;

  assert.equal(loads, 1);
  assert.deepEqual(commits, []);

  scrolling = false;
  await coordinator.flush();
  assert.equal(loads, 1, 'the already-loaded snapshot is reused');
  assert.deepEqual(commits, ['loaded-before-scroll-ended']);
});

test('scrolling starting after an async commit begins defers mutation and retains the snapshot', async () => {
  let scrolling = false;
  let releaseLoad;
  let releaseCommit;
  let loads = 0;
  let commitAttempts = 0;
  const events = [];
  const loadGate = new Promise(resolve => { releaseLoad = resolve; });
  const commitGate = new Promise(resolve => { releaseCommit = resolve; });

  const coordinator = createSessionLiveReloadCoordinator({
    isScrolling: () => scrolling,
    load: async () => {
      loads++;
      await loadGate;
      events.push('loaded');
      return { id: loads };
    },
    commit: async (snapshot, { canCommit }) => {
      commitAttempts++;
      events.push(`commit-start:${commitAttempts}`);
      if (commitAttempts === 1) await commitGate;
      if (!canCommit()) {
        events.push(`commit-deferred:${snapshot.id}`);
        return false;
      }
      events.push(`committed:${snapshot.id}:while-scrolling=${scrolling}`);
      return true;
    },
  });

  const pendingRequest = coordinator.request();
  releaseLoad();
  while (!events.includes('commit-start:1')) {
    await new Promise(resolve => setImmediate(resolve));
  }
  scrolling = true;
  events.push('scroll-start');
  releaseCommit();
  await pendingRequest;

  assert.deepEqual(events, [
    'loaded',
    'commit-start:1',
    'scroll-start',
    'commit-deferred:1',
  ]);

  scrolling = false;
  await coordinator.flush();
  assert.equal(loads, 1, 'deferred commit reuses the already-loaded snapshot');
  assert.deepEqual(events, [
    'loaded',
    'commit-start:1',
    'scroll-start',
    'commit-deferred:1',
    'commit-start:2',
    'committed:1:while-scrolling=false',
  ]);
});

test('deferred full-reload fallback does not advance patch baseline before visible commit', async t => {
  const sessionId = 'deferred-fallback-session';
  const previousSessions = state.sessions;
  t.after(() => {
    state.sessions = previousSessions;
    state.sessionTitleOverrides.delete(sessionId);
    delete globalThis.window;
  });

  let rows = [
    { uuid: 'message-1', type: 'user', timestamp: '2026-07-14T00:00:01Z', text: 'one' },
  ];
  globalThis.window = {
    obelisk: {
      getSessions: async ({ sessionId: id }) => state.sessions.filter(session => session.id === id),
      getSessionMessages: async () => rows,
      getSessionToolCalls: async () => [],
      getSessionToolResults: async () => [],
      getSessionSubagents: async () => [],
      getSessionWorkflows: async () => [],
      getSessionSummaries: async () => [],
    },
  };
  state.sessions = [{ id: sessionId, title: 'Initial', message_count: 1, messages: [] }];
  await loadSessionDetail(sessionId);

  rows = [
    ...rows,
    { uuid: 'message-2', type: 'assistant', timestamp: '2026-07-14T00:00:02Z', text: 'two' },
  ];
  const fallbackRequest = await fetchSessionDetailPatch(sessionId);
  const fallbackLatest = await materializeSessionDetailPatch(fallbackRequest);

  // Simulate scroll starting before commitSessionSnapshot runs: acceptMessagePatch
  // has not been called, so the cached baseline must remain at message-1.
  assert.deepEqual(
    getCachedSessionDetail(sessionId).messages.map(message => message.uuid),
    ['message-1'],
    'unaccepted fallback materialization leaves the cached baseline at the visible timeline',
  );

  // A subsequent update arrives and commits after scroll settles.
  rows = [
    ...rows,
    { uuid: 'message-3', type: 'assistant', timestamp: '2026-07-14T00:00:03Z', text: 'three' },
  ];
  globalThis.window.obelisk.getSessionPatch = async (_id, encodedCursor) => {
    const cursor = typeof encodedCursor === 'string' ? JSON.parse(encodedCursor) : encodedCursor;
    return {
      ...createSessionPatch({
        messages: assembleSessionDetail({
          messages: rows,
          toolCalls: [],
          toolResults: [],
          subagents: [],
          workflows: [],
        }).messages,
        workflows: [],
      }, cursor),
      session: { id: sessionId, title: 'Initial', message_count: rows.length },
    };
  };

  const nextLatest = await materializeSessionDetailPatch(await fetchSessionDetailPatch(sessionId));
  assert.deepEqual(
    nextLatest.messagePatch.changedIds,
    ['message-2', 'message-3'],
    'the next patch includes both the deferred message and the new message',
  );
  assert.equal(nextLatest.acceptMessagePatch(), true);
  assert.equal(fallbackLatest.acceptMessagePatch(), false, 'stale fallback cannot overwrite newer accepted baseline');
});

test('a skipped live patch does not advance the visible patch baseline', async t => {
  const sessionId = 'coalesced-patch-session';
  const previousSessions = state.sessions;
  t.after(() => {
    state.sessions = previousSessions;
    state.sessionTitleOverrides.delete(sessionId);
    delete globalThis.window;
  });
  let rows = [
    { uuid: 'message-1', type: 'user', timestamp: '2026-07-14T00:00:01Z', text: 'one' },
  ];
  let patchCalls = 0;
  const patchCursorTypes = [];
  let releaseFirstPatch;
  let firstPatchStarted;
  const firstPatchGate = new Promise(resolve => { releaseFirstPatch = resolve; });
  const firstPatchReady = new Promise(resolve => { firstPatchStarted = resolve; });

  globalThis.window = {
    obelisk: {
      getSessions: async ({ sessionId: id }) => state.sessions.filter(session => session.id === id),
      getSessionMessages: async () => rows,
      getSessionToolCalls: async () => [],
      getSessionToolResults: async () => [],
      getSessionSubagents: async () => [],
      getSessionWorkflows: async () => [],
      getSessionSummaries: async () => [],
      getSessionPatch: async (_id, encodedCursor) => {
        patchCursorTypes.push(typeof encodedCursor);
        const cursor = typeof encodedCursor === 'string' ? JSON.parse(encodedCursor) : encodedCursor;
        const snapshotAtCall = { messages: assembleSessionDetail({
          messages: rows,
          toolCalls: [],
          toolResults: [],
          subagents: [],
          workflows: [],
        }).messages, workflows: [] };
        patchCalls++;
        if (patchCalls === 1) {
          firstPatchStarted();
          await firstPatchGate;
        }
        return {
          ...createSessionPatch(snapshotAtCall, cursor),
          session: {
            id: sessionId,
            title: 'Live session title',
            message_count: rows.length,
          },
        };
      },
    },
  };
  state.sessions = [{ id: sessionId, title: 'Initial title', message_count: 1, messages: [] }];
  await loadSessionDetail(sessionId);

  const commits = [];
  const coordinator = createSessionLiveReloadCoordinator({
    isScrolling: () => false,
    load: async () => materializeSessionDetailPatch(await fetchSessionDetailPatch(sessionId)),
    commit: async latest => {
      commits.push({
        messages: latest.messages.map(message => message.uuid),
        changedIds: latest.messagePatch.changedIds,
        title: latest.title,
        messageCount: latest.message_count,
      });
      latest.acceptMessagePatch?.();
    },
  });

  rows = [...rows, { uuid: 'message-2', type: 'assistant', timestamp: '2026-07-14T00:00:02Z', text: 'two' }];
  const first = coordinator.request();
  await firstPatchReady;
  rows = [...rows, { uuid: 'message-3', type: 'assistant', timestamp: '2026-07-14T00:00:03Z', text: 'three' }];
  const second = coordinator.request();
  releaseFirstPatch();
  await Promise.all([first, second]);

  assert.deepEqual(patchCursorTypes, ['string', 'string'], 'the bridge receives primitives instead of the full fingerprint objects');
  assert.deepEqual(commits, [{
    messages: ['message-1', 'message-2', 'message-3'],
    changedIds: ['message-2', 'message-3'],
    title: 'Live session title',
    messageCount: 3,
  }]);
  assert.deepEqual(
    getCachedSessionDetail(sessionId).messages.map(message => message.uuid),
    ['message-1', 'message-2', 'message-3'],
    'accepted patches become the reusable session-detail snapshot',
  );
  assert.deepEqual(
    {
      title: getCachedSessionDetail(sessionId).title,
      messageCount: getCachedSessionDetail(sessionId).message_count,
    },
    { title: 'Live session title', messageCount: 3 },
    'accepted patches retain the current session metadata without a global catalogue reload',
  );
  assert.deepEqual(
    state.sessions.find(session => session.id === sessionId).messages,
    [],
    'the stale full-snapshot copy is invalidated after patch acceptance',
  );
  assert.deepEqual(
    state.sessionTitleOverrides.get(sessionId),
    'Live session title',
    'accepted title changes update the shared breadcrumb/window-title overlay after the visible commit',
  );

  const evictionSessionIds = ['eviction-session-1', 'eviction-session-2', 'eviction-session-3'];
  state.sessions.push(...evictionSessionIds.map(id => ({ id, messages: [] })));
  for (const id of evictionSessionIds) await loadSessionDetail(id);

  assert.equal(getCachedSessionDetail(sessionId), null, 'the oldest accepted snapshot is evicted by the bounded cache');
  assert.deepEqual(
    state.sessions.find(session => session.id === sessionId).messages,
    [],
    'an evicted session cannot fall back to stale initial messages and must reload',
  );
});

test('reopening an updated session refreshes metadata and retires its old title override', async t => {
  const id = 'reopened-session';
  const previous = { sessions: state.sessions, memories: state.memories, projects: state.projects,
    stats: state.stats, loaded: state.loaded, catalogueVersion: state.catalogueVersion, window: globalThis.window };
  t.after(() => {
    Object.assign(state, { sessions: previous.sessions, memories: previous.memories, projects: previous.projects,
      stats: previous.stats, loaded: previous.loaded, catalogueVersion: previous.catalogueVersion });
    state.sessionTitleOverrides.delete(id);
    if (previous.window === undefined) delete globalThis.window;
    else globalThis.window = previous.window;
  });
  let metadata = { id, title: 'Before', git_branch: 'old', message_count: 1 };
  globalThis.window = { obelisk: {
    getSessions: async () => [{ ...metadata }],
    getSessionMessages: async () => [], getSessionToolCalls: async () => [],
    getSessionToolResults: async () => [], getSessionSubagents: async () => [],
    getSessionWorkflows: async () => [], getSessionSummaries: async () => [],
  } };
  state.sessions = [];
  assert.equal((await loadSessionDetail(id)).title, 'Before');
  state.sessionTitleOverrides.set(id, 'Earlier live title');
  metadata = { id, title: 'After', git_branch: 'new', message_count: 2 };
  commitInitialData({ rawMemories: [], stats: { sessions: 1 }, projects: [] });
  const reopened = await loadSessionDetail(id);
  assert.deepEqual({ title: reopened.title, branch: reopened.git_branch, count: reopened.message_count },
    { title: 'After', branch: 'new', count: 2 });
  assert.equal(state.sessionTitleOverrides.has(id), false, 'fresh full metadata replaces an obsolete overlay');
});
