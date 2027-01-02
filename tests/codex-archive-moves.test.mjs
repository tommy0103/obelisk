// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex archives a thread by moving its rollout from sessions/ to archived_sessions/, and
// moves it back to unarchive it. The index has to follow the file. Most of the time the content
// stays the same, but `codex migrate-rollouts` can rewrite it before the next refresh.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { createProviderIndexPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createCodexParseMetrics, createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const ROLLOUT = readFileSync(
  new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8',
).trimEnd().split('\n').map((line) => JSON.parse(line));

const THREAD = '019ed000-0000-7000-8000-000000000901';
const SUBAGENT = '019ed000-0000-7000-8000-000000000902';
const OTHER_SUBAGENT = '019ed000-0000-7000-8000-000000000903';
const NESTED_SUBAGENT = '019ed000-0000-7000-8000-000000000904';
const MOVES = ['archived', 'sessions', 'archived', 'sessions'];

const LAYOUTS = [
  { name: 'a thread without subagents', moved: [THREAD] },
  { name: 'a thread whose subagent stays in sessions/', subagent: true, moved: [THREAD] },
  { name: 'a thread that moves together with its subagent', subagent: true, moved: [THREAD, SUBAGENT] },
  { name: 'a thread that stays while its subagent moves', subagent: true, moved: [SUBAGENT] },
];

const childOf = (parent, extra) => ({
  source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_role: 'worker', ...extra } } },
});
const CHILD_OF_THREAD = childOf(THREAD);

const REWRITES = [
  { name: 'cut to half its lines', keep: (lines) => lines.slice(0, Math.floor(lines.length / 2)) },
  { name: 'without one line in the middle', keep: (lines) => lines.filter((_, index) => index !== 6) },
  { name: 'cut to its first line', keep: (lines) => lines.slice(0, 1) },
];

/** Rewrites that leave most of a thread as it was. */
const SMALL_REWRITES = [
  { name: 'cut by the message that it got last', keep: (lines) => lines.slice(0, -1) },
  { name: 'written again with one line moved to its end', keep: (lines) => [...lines.filter((_, index) => index !== 6), lines[6]] },
];

/** Where a thread is refreshed on its way, and where it is when it is rewritten, before the next refresh. */
const JOURNEYS = [
  { journey: 'archived for the first time', seen: [], to: 'archived', moved: [THREAD] },
  { journey: 'archived for the first time with its subagent', seen: [], to: 'archived', moved: [THREAD, SUBAGENT] },
  { journey: 'unarchived', seen: ['archived'], to: 'sessions', moved: [THREAD] },
  { journey: 'unarchived with its subagent', seen: ['archived'], to: 'sessions', moved: [THREAD, SUBAGENT] },
];

/** What can happen to a thread while the file of its subagent is deleted. None of it changes an indexed line of the thread. */
const UNCHANGED = [
  { what: 'moves alone' },
  { what: 'moves together with another subagent', moved: [THREAD, OTHER_SUBAGENT] },
  { what: 'got a message that was indexed before the move', before: (store, where) => store.addPrompt(where) },
  { what: 'gets a message after the move', after: (store, where) => store.addPrompt(where) },
  { what: 'is written again with the same content', after: (store, where) => store.rewrite(where, (lines) => lines) },
  { what: 'is compressed', after: (store, where) => store.compress(where) },
  { what: 'has another subagent that is compressed', after: (store) => store.compress('sessions', OTHER_SUBAGENT) },
  { what: 'has another subagent with a second copy',
    after: (store) => copyFileSync(store.path('sessions', OTHER_SUBAGENT), store.path('archived', OTHER_SUBAGENT)) },
  { what: 'has another subagent that became a guardian', retracted: OTHER_SUBAGENT,
    after: (store) => store.write(OTHER_SUBAGENT, { source: { subagent: { other: 'guardian' } } }) },
  { what: 'gets a second subagent with the same task path',
    setup: (store) => store.write(OTHER_SUBAGENT, childOf(THREAD, { agent_path: '/root/task' })),
    after: (store) => store.write(NESTED_SUBAGENT, childOf(THREAD, { agent_path: '/root/task' })) },
  { what: 'has a subagent below that one, which stays',
    setup: (store) => store.write(NESTED_SUBAGENT, childOf(SUBAGENT, { depth: 2 })) },
  { what: 'has a subagent below that one, which moves too', moved: [THREAD, NESTED_SUBAGENT],
    setup: (store) => store.write(NESTED_SUBAGENT, childOf(SUBAGENT, { depth: 2 })) },
  { what: 'had moved without that file before, and is copied', goneFirst: true,
    after: (store, where) => store.rewrite(where, (lines) => lines) },
  { what: 'had moved without that file before, and got messages before and after a refresh', goneFirst: true,
    before: (store, where) => store.addPrompt(where), after: (store, where) => store.addPrompt(where) },
];

const jsonl = (lines) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

/** A Codex home with one thread named `First name`, with its rollouts in sessions/. */
function codexStore({ subagent = false, otherSubagent = false } = {}) {
  const home = makeTempDir('obelisk-codex-moves-');
  const rootDir = join(home, '.codex');
  const dirs = { sessions: join(rootDir, 'sessions', '2026', '07', '01'), archived: join(rootDir, 'archived_sessions') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const path = (where, id = THREAD) => join(dirs[where], `rollout-2026-07-01T10-00-00-${id}.jsonl`);
  const [meta, ...rest] = ROLLOUT;
  const header = (id, source) => ({ ...meta, payload: { ...meta.payload, id, ...source } });
  const write = (id, source) => writeFileSync(path('sessions', id), jsonl([header(id, source), ...rest]));
  write(THREAD);
  if (subagent) write(SUBAGENT, CHILD_OF_THREAD);
  if (otherSubagent) write(OTHER_SUBAGENT, CHILD_OF_THREAD);
  writeFileSync(join(rootDir, 'session_index.jsonl'), jsonl([
    { id: THREAD, thread_name: 'First name', updated_at: '2026-07-01T12:00:00Z' },
  ]));
  let prompts = 0;
  return {
    home,
    rootDir,
    path,
    header,
    write,
    /** Move the rollouts of `ids` to `where` and return the paths that changed. */
    move(where, ids = [THREAD]) {
      const from = where === 'archived' ? 'sessions' : 'archived';
      return ids.flatMap((id) => {
        renameSync(path(from, id), path(where, id));
        return [path(from, id), path(where, id)];
      });
    },
    /** Replace a rollout the way Codex does: write a new file, then rename it over the old one. */
    rewrite(where, keep, id = THREAD) {
      const lines = readFileSync(path(where, id), 'utf8').trimEnd().split('\n');
      writeFileSync(`${path(where, id)}.tmp`, keep(lines).map((line) => `${line}\n`).join(''));
      renameSync(`${path(where, id)}.tmp`, path(where, id));
    },
    compress(where, id = THREAD) {
      writeFileSync(`${path(where, id)}.zst`, zstdCompressSync(readFileSync(path(where, id))));
      rmSync(path(where, id));
    },
    addPrompt(where) {
      prompts += 1;
      appendFileSync(path(where), jsonl([{
        timestamp: `2026-07-02T10:00:0${prompts}.000Z`,
        type: 'event_msg',
        payload: { type: 'user_message', message: `prompt ${prompts}` },
      }]));
    },
  };
}

function localIndex(store, { readMode = 'normal' } = {}) {
  const path = join(makeTempDir('obelisk-codex-moves-db-'), 'obelisk.sqlite');
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const provider = createCodexProvider({ rootDir: store.rootDir, homeDir: store.home });
  let metrics;
  let deletions = 0;
  const registry = createProviderRegistry([{
    ...provider,
    * parse(unit, cursor) {
      const records = provider.parse(unit, cursor, metrics);
      let step = records.next();
      for (; !step.done; step = records.next()) {
        if (step.value.kind === 'delete-session') deletions += 1;
        yield step.value;
      }
      return step.value;
    },
  }]);
  return {
    db,
    /** One refresh. Returns how many units it had to index. */
    refresh(changedPaths, { issues = [], mode = readMode } = {}) {
      metrics = createCodexParseMetrics();
      const plan = createProviderIndexPlan(db, registry, { changedPaths, readMode: mode });
      assert.deepEqual(plan.inventoryIssues.map(({ error }) => error), issues);
      db.exec('BEGIN');
      indexProviderPlanStrict({ db, plan });
      db.exec('COMMIT');
      return plan.items.length;
    },
    /** How often a session was deleted to be written again. */
    deletions: () => deletions,
    /** What the last refresh read of the rollouts. */
    read: () => ({ bytes: metrics.sourceBytesRead, lines: metrics.jsonLinesParsed }),
    session: () => ({ ...db.prepare('SELECT title, message_count, jsonl_path FROM sessions').get() }),
    messages: () => db.prepare('SELECT * FROM messages ORDER BY uuid').all().map((row) => ({ ...row })),
    toolCalls: () => db.prepare('SELECT * FROM tool_calls ORDER BY id').all().map((row) => ({ ...row })),
    /** The messages for which a query's raw() finds no transcript line. */
    withoutRaw() {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        const { raw } = createQueryApi(reader, { providerRegistry: registry });
        return reader.prepare('SELECT uuid FROM messages').all().map(({ uuid }) => uuid).filter((uuid) => !raw(uuid)?.text);
      } finally {
        reader.close();
      }
    },
  };
}

for (const { name, subagent, moved } of LAYOUTS) {
  for (const pass of ['full', 'changed-path']) {
    test(`${name} keeps its messages, its title and a path that exists on every move, with ${pass} refreshes`, () => {
      const store = codexStore({ subagent });
      const index = localIndex(store);
      index.refresh();
      const { title, message_count: count } = index.session();
      const messages = index.messages();
      assert.equal(title, 'First name');
      assert.deepEqual(index.withoutRaw(), []);

      for (const where of MOVES) {
        const changedPaths = store.move(where, moved);
        index.refresh(pass === 'full' ? undefined : changedPaths);
        assert.deepEqual(index.session(), {
          title, message_count: count, jsonl_path: store.path(moved.includes(THREAD) ? where : 'sessions'),
        });
        assert.deepEqual(index.messages(), messages);
        assert.deepEqual(index.withoutRaw(), [], 'raw() finds every message');
        assert.equal(index.refresh(), 0, 'nothing changed, so nothing is indexed again');
      }
      if (moved.includes(THREAD)) assert.equal(index.deletions(), 0, 'nothing is deleted to be written again');
    });
  }
}

test('messages that Codex adds between two moves are counted once', () => {
  const store = codexStore();
  const index = localIndex(store);
  index.refresh();
  for (const where of MOVES) {
    store.addPrompt(where === 'archived' ? 'sessions' : 'archived');
    index.refresh();
    store.move(where);
    index.refresh();
    const fresh = localIndex(store);
    fresh.refresh();
    assert.deepEqual(index.session(), fresh.session());
    assert.deepEqual(index.messages(), fresh.messages());
  }
});

for (const { name, keep } of REWRITES) {
  for (const { journey, seen, to, moved } of JOURNEYS) {
    for (const rewritten of [THREAD, SUBAGENT]) {
      for (const pass of ['full', 'changed-path']) {
        const what = rewritten === THREAD ? 'a thread' : 'a thread whose subagent';
        test(`${what} is ${name} and ${journey}: no message from before stays, with a ${pass} refresh`, () => {
          const store = codexStore({ subagent: true });
          const index = localIndex(store);
          index.refresh();
          for (const where of seen) {
            store.move(where, moved);
            index.refresh();
          }
          const changedPaths = store.move(to, moved);
          const where = moved.includes(rewritten) ? to : 'sessions';
          store.rewrite(where, keep, rewritten);
          index.refresh(pass === 'full' ? undefined : [...changedPaths, store.path(where, rewritten)]);
          const fresh = localIndex(store);
          fresh.refresh();
          assert.deepEqual(index.messages(), fresh.messages());
          assert.deepEqual(index.toolCalls(), fresh.toolCalls());
          assert.deepEqual(index.session(), fresh.session());
          assert.deepEqual(index.withoutRaw(), []);
          assert.equal(index.refresh(), 0);
        });
      }
    }
  }
}

test('a thread that comes back without the messages it got in archived_sessions/ loses them in the index too', () => {
  const store = codexStore({ subagent: true });
  const index = localIndex(store);
  index.refresh();
  const expected = index.session();
  const messages = index.messages();
  store.move('archived');
  store.addPrompt('archived');
  index.refresh();
  assert.equal(index.messages().length, messages.length + 1);
  store.move('sessions');
  // Cut in place, the file is again what was indexed in sessions/ at first.
  const lines = readFileSync(store.path('sessions'), 'utf8').trimEnd().split('\n');
  writeFileSync(store.path('sessions'), lines.slice(0, -1).map((line) => `${line}\n`).join(''));
  index.refresh();
  assert.deepEqual(index.messages(), messages);
  assert.deepEqual(index.session(), expected);
  assert.equal(index.refresh(), 0);
});

for (const { what, moved = [THREAD], setup, goneFirst, before, after, retracted } of UNCHANGED) {
  for (const { journey, seen, to } of JOURNEYS.filter((each) => each.moved.length === 1 && (!goneFirst || each.seen.length > 0))) {
    for (const readMode of ['normal', 'strict']) {
      test(`a thread that is ${journey} keeps a subagent whose file is gone when it ${what}, in ${readMode} read mode`, () => {
        const store = codexStore({ subagent: true, otherSubagent: true });
        setup?.(store);
        const index = localIndex(store, { readMode });
        index.refresh();
        const messages = () => index.messages().filter(({ agent_id }) => agent_id !== `codex:${retracted}`);
        const first = messages();
        // After a move without it, no cursor knows the subagent any more.
        if (goneFirst) rmSync(store.path('sessions', SUBAGENT));
        for (const where of seen) {
          store.move(where, moved);
          index.refresh();
        }
        if (before) {
          before(store, to === 'archived' ? 'sessions' : 'archived');
          // The daemon reads an addition without checking what was there before.
          index.refresh(undefined, { mode: 'normal' });
        }
        const stored = [...first, ...messages()];
        if (!goneFirst) rmSync(store.path('sessions', SUBAGENT));
        store.move(to, moved);
        after?.(store, to);
        index.refresh();
        const uuids = new Set(index.messages().map(({ uuid }) => uuid));
        assert.deepEqual(stored.filter(({ uuid }) => !uuids.has(uuid)), []);
        assert.ok(index.session().jsonl_path.startsWith(store.path(to)));
        if (retracted) assert.ok(index.messages().every(({ agent_id }) => agent_id !== `codex:${retracted}`));
        assert.equal(index.refresh(), 0);
      });
    }
  }
}

for (const { name, keep } of [...REWRITES, ...SMALL_REWRITES]) {
  for (const { journey, seen, to, moved } of JOURNEYS.filter((each) => each.moved.length === 1)) {
    for (const readMode of ['normal', 'strict']) {
      test(`a thread that is ${name} and ${journey} keeps no message from before when the file of its subagent is gone, in ${readMode} read mode`, () => {
        const store = codexStore({ subagent: true });
        const index = localIndex(store, { readMode });
        index.refresh();
        for (const where of seen) {
          store.move(where, moved);
          index.refresh();
        }
        store.addPrompt(to === 'archived' ? 'sessions' : 'archived');
        // The daemon reads an addition without checking what was there before.
        index.refresh(undefined, { mode: 'normal' });
        rmSync(store.path('sessions', SUBAGENT));
        store.move(to, moved);
        store.rewrite(to, keep);
        index.refresh();
        const fresh = localIndex(store);
        fresh.refresh();
        assert.deepEqual(index.messages(), fresh.messages());
        assert.deepEqual(index.session(), fresh.session());
        assert.equal(index.refresh(), 0);
      });
    }
  }
}

test('a subagent that is cut and moves with its thread keeps no message from before when the file of another subagent is gone', () => {
  const store = codexStore({ subagent: true, otherSubagent: true });
  const index = localIndex(store);
  index.refresh();
  rmSync(store.path('sessions', SUBAGENT));
  store.move('archived', [THREAD, OTHER_SUBAGENT]);
  store.rewrite('archived', (lines) => lines.slice(0, 20), OTHER_SUBAGENT);
  index.refresh();
  const fresh = localIndex(store);
  fresh.refresh();
  assert.deepEqual(index.messages(), fresh.messages());
  assert.equal(index.refresh(), 0);
});

test('a subagent whose file comes back with other content while its thread moves keeps no message from before', () => {
  const store = codexStore({ subagent: true });
  const index = localIndex(store);
  index.refresh();
  const lines = readFileSync(store.path('sessions', SUBAGENT), 'utf8').split('\n');
  rmSync(store.path('sessions', SUBAGENT));
  store.move('archived');
  index.refresh();
  assert.equal(index.messages().length, 80);
  store.move('sessions');
  writeFileSync(store.path('sessions', SUBAGENT), lines.filter((_, line) => line !== 6).join('\n'));
  index.refresh();
  const fresh = localIndex(store);
  fresh.refresh();
  assert.deepEqual(index.messages(), fresh.messages());
  assert.equal(index.refresh(), 0);
});

for (const { how, replace } of [
  { how: 'overwritten with other content of the same size', replace: (path, content) => writeFileSync(path, content) },
  { how: 'replaced by a file of the same size and time',
    replace: (path, content) => {
      writeFileSync(`${path}.tmp`, content);
      utimesSync(`${path}.tmp`, 1_780_000_000, 1_780_000_000);
      renameSync(`${path}.tmp`, path);
    } },
]) {
  test(`a thread that is archived for the first time and ${how} keeps no message from before`, () => {
    const store = codexStore();
    utimesSync(store.path('sessions'), 1_780_000_000, 1_780_000_000);
    const index = localIndex(store);
    index.refresh();
    store.move('archived');
    const lines = readFileSync(store.path('archived'), 'utf8').trimEnd().split('\n');
    replace(store.path('archived'), SMALL_REWRITES[1].keep(lines).map((line) => `${line}\n`).join(''));
    index.refresh();
    const fresh = localIndex(store);
    fresh.refresh();
    assert.deepEqual(index.messages(), fresh.messages());
    assert.equal(index.refresh(), 0);
  });
}

for (const readMode of ['normal', 'strict']) {
  for (const { name, subagent, moved } of LAYOUTS.filter((each) => each.moved.includes(THREAD))) {
    for (const { change, apply } of [
      { change: '' },
      { change: ' as a copy', apply: (store) => store.rewrite('archived', (lines) => lines) },
      { change: ', and gets a message', apply: (store) => store.addPrompt('archived') },
      { change: ', and is cut', apply: (store) => store.rewrite('archived', (lines) => lines.slice(0, 20)) },
    ]) {
      test(`${name} is archived for the first time${change}: no more is read than for a new index, in ${readMode} read mode`, () => {
        const store = codexStore({ subagent });
        const index = localIndex(store, { readMode });
        index.refresh();
        store.move('archived', moved);
        apply?.(store);
        index.refresh();
        const fresh = localIndex(store, { readMode });
        fresh.refresh();
        assert.deepEqual(index.read(), fresh.read());
        assert.deepEqual(index.messages(), fresh.messages());
      });
    }
  }
}

test('an older copy of a thread in archived_sessions/ deletes nothing while sessions/ is away', () => {
  const store = codexStore();
  const index = localIndex(store);
  index.refresh();
  const messages = index.messages();
  copyFileSync(store.path('sessions'), store.path('archived'));
  store.rewrite('archived', (lines) => lines.slice(0, Math.floor(lines.length / 2)));
  renameSync(join(store.rootDir, 'sessions'), join(store.home, 'sessions-away'));
  index.refresh(undefined, { issues: ['Source folder is unavailable'] });
  assert.equal(index.messages().length, messages.length);
});

test('a thread that comes back as a copy is not indexed again on every refresh', () => {
  const store = codexStore();
  const index = localIndex(store);
  index.refresh();
  store.move('archived');
  index.refresh();
  copyFileSync(store.path('archived'), store.path('sessions'));
  index.refresh();
  assert.equal(index.refresh(), 0);
});

test('a thread that comes back as a subagent is not indexed again on every refresh', () => {
  const store = codexStore({ subagent: true });
  const index = localIndex(store);
  store.rewrite('sessions', ([, ...rest]) => [JSON.stringify(store.header(SUBAGENT)), ...rest], SUBAGENT);
  index.refresh();
  store.move('archived', [SUBAGENT]);
  index.refresh();
  store.move('sessions', [SUBAGENT]);
  store.rewrite('sessions', ([, ...rest]) => [JSON.stringify(store.header(SUBAGENT, CHILD_OF_THREAD)), ...rest], SUBAGENT);
  index.refresh();
  assert.equal(index.refresh(), 0);
});

for (const pass of ['a full refresh', 'a refresh that another file caused']) {
  test(`${pass} repairs an index that already names the file in archived_sessions/ after an unarchive`, () => {
    const store = codexStore({ subagent: true });
    const index = localIndex(store);
    index.refresh();
    const expected = index.session();
    // What earlier versions left behind: a cursor that fits the file, and a path that is gone.
    index.db.prepare('UPDATE sessions SET jsonl_path = ?').run(store.path('archived'));

    const unrelated = join(store.rootDir, 'sessions', '2026', '07', '01', 'rollout-of-another-thread.jsonl');
    assert.equal(index.refresh(pass === 'a full refresh' ? undefined : [unrelated]), 1);
    assert.deepEqual(index.session(), expected);
    assert.deepEqual(index.withoutRaw(), []);
    assert.equal(index.refresh(), 0);
  });
}

/** Run `use` with a new server and a `sync` of `store` to it. */
async function withServer(store, use) {
  const serverDir = join(makeTempDir('obelisk-codex-moves-srv-'), '.obelisk');
  const srv = await startObeliskServer({ dataDir: serverDir, host: '127.0.0.1', port: 0, localWatch: false });
  try {
    const dataDir = join(store.home, '.obelisk');
    const target = { source: 'file', url: srv.baseUrl, authMode: 'private', token: srv.issuedToken, autostart: false };
    await registerRemoteMachine({ target, dataDir });
    await use({ serverDir, dataDir, sync: () => runRemoteSyncOnce({ target, dataDir, homeDir: store.home }) });
  } finally {
    await srv.close();
  }
}

test('remote sync replaces the end of a thread that was cut and archived, and deletes nothing', async () => {
  const store = codexStore({ subagent: true });
  await withServer(store, async ({ serverDir, sync }) => {
    await sync();
    store.move('archived');
    store.rewrite('archived', (lines) => lines.slice(0, Math.floor(lines.length / 2)));
    const { chunksPushed, deletionsSent } = await sync();
    assert.deepEqual({ chunksPushed, deletionsSent }, { chunksPushed: 1, deletionsSent: 0 });
    const fresh = localIndex(store);
    fresh.refresh();
    const db = new DatabaseSync(join(serverDir, 'obelisk.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, fresh.messages().length);
    } finally {
      db.close();
    }
  });
});

test('remote sync follows a moved rollout and does not read it again on the next sync', async () => {
  const store = codexStore({ subagent: true });
  await withServer(store, async ({ dataDir, sync }) => {
    const inSyncState = (use) => {
      const db = new DatabaseSync(join(dataDir, 'sync-state.sqlite'));
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    assert.equal((await sync()).chunksPushed, 1);

    for (const where of MOVES) {
      store.move(where);
      assert.equal((await sync()).chunksPushed, 0, 'the server has every message already');
      assert.deepEqual(inSyncState((db) => ({ ...db.prepare('SELECT jsonl_path, unit_key FROM synced_sessions').get() })), {
        jsonl_path: store.path(where), unit_key: store.path(where),
      });
      inSyncState((db) => db.prepare('UPDATE sync_cursors SET updated_at = 0').run());
      await sync();
      assert.equal(inSyncState((db) => db.prepare('SELECT MAX(updated_at) AS at FROM sync_cursors').get().at), 0);
    }
  });
});
