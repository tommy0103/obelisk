// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The same Codex rollout in sessions/ and in archived_sessions/, as a restored or
// copied folder leaves it. Compressed roots with the same thread under any two names
// are covered in codex-zst.test.mjs. Also a subagent whose only file is out of reach.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { readSelfContainedMessageText } from '../packages/core/src/persist-usf.ts';
import {
  createProviderIndexPlan, indexProviderPlan, indexProviderPlanStrict, storedSessionCursor, writeProviderIndexMarkers,
} from '../packages/core/src/provider-indexing.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { decodeUsfTurnPayload } from '../packages/core/src/usf-codec.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { parseTraceInputSource } from '../packages/core/src/trace-io.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const ROLLOUT = readFileSync(
  new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8',
).trimEnd().split('\n').map((line) => JSON.parse(line));

const THREAD = '019ed000-0000-7000-8000-000000000801';
const SUBAGENT = '019ed000-0000-7000-8000-000000000802';
const OTHER_SUBAGENT = '019ed000-0000-7000-8000-000000000803';

const LAYOUTS = [
  { sessions: '.jsonl', archived: '.jsonl' },
  { sessions: '.jsonl', archived: '.jsonl.zst' },
  { sessions: '.jsonl.zst', archived: '.jsonl' },
  { sessions: '.jsonl.zst', archived: '.jsonl.zst' },
];
const described = ({ sessions, archived }) => `${sessions} in sessions/ and ${archived} in archived_sessions/`;

const prompt = (text, second) => ({
  timestamp: `2026-07-02T10:00:${String(second).padStart(2, '0')}.000Z`,
  type: 'event_msg',
  payload: { type: 'user_message', message: text },
});
const jsonl = (lines) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

function codexStore(home = makeTempDir('obelisk-codex-copies-')) {
  const rootDir = join(home, '.codex');
  const dirs = { sessions: join(rootDir, 'sessions', '2026', '07', '01'), archived: join(rootDir, 'archived_sessions') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const sessionIndex = join(rootDir, 'session_index.jsonl');
  const path = (where, extension = '.jsonl', id = THREAD) => join(dirs[where], `rollout-2026-07-01T10-00-00-${id}${extension}`);
  return {
    home,
    rootDir,
    sessionIndex,
    path,
    write(where, extension = '.jsonl', { id = THREAD, parentId, agentPath, first = [], more = [] } = {}) {
      const [meta, ...rest] = ROLLOUT;
      const payload = {
        ...meta.payload,
        id,
        ...(parentId ? { source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker', agent_path: agentPath } } } } : {}),
      };
      const text = jsonl([{ ...meta, payload }, ...first, ...rest, ...more]);
      writeFileSync(path(where, extension, id), extension.endsWith('.zst') ? zstdCompressSync(Buffer.from(text)) : text);
    },
    rename: (name) => writeFileSync(sessionIndex, jsonl([{ id: THREAD, thread_name: name, updated_at: '2026-07-01T12:00:00Z' }])),
  };
}

/** A thread named `First name` with one subagent, and what an index or server should hold of it. */
function storeWithCopies(layout) {
  const store = codexStore();
  store.write('sessions', layout.sessions);
  store.write('archived', layout.archived);
  store.write('sessions', layout.sessions, { id: SUBAGENT, parentId: THREAD });
  store.rename('First name');
  return store;
}

function storeWithoutCopies() {
  const store = codexStore();
  store.write('sessions');
  store.write('sessions', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  store.rename('First name');
  return store;
}

const rows = (db, sql) => db.prepare(sql).all().map((row) => ({ ...row }));
/** The server puts the machine and the session in front of the IDs. */
const ownId = (id) => id && id.slice(id.lastIndexOf('codex:'));
const messagesIn = (db) => rows(db, 'SELECT agent_id, uuid, text FROM messages ORDER BY uuid')
  .map(({ agent_id: agentId, uuid, text }) => ({ agentId: ownId(agentId), uuid: ownId(uuid), text }));

const isNews = (row) => row.text === 'the thread goes on';
/** How many messages came after what the test began with, and what it holds without them. */
const news = (messages) => messages.filter(isNews).length;
const withoutNews = (messages) => messages.filter((row) => !isNews(row));

/** The IDs of the items of a stored turn and of the runs inside it. */
const itemIds = (value) => {
  if (value === null || typeof value !== 'object') return [];
  const own = Array.isArray(value.items) ? value.items.map((item) => item.id).filter(Boolean) : [];
  return [...own, ...Object.values(value).flatMap(itemIds)];
};

function localIndex(store, { db, roots, storage: sessionStorageMode } = {}) {
  if (db === undefined) {
    db = new DatabaseSync(':memory:');
    db.exec(SCHEMA);
  }
  const source = roots === undefined ? { rootDir: store.rootDir } : { roots };
  const registry = createProviderRegistry([createCodexProvider({ ...source, homeDir: store.home })]);
  return {
    db,
    registry,
    /** One refresh. Returns how many units it had to index. */
    refresh(changedPaths, { incomplete = false } = {}) {
      const plan = createProviderIndexPlan(db, registry, { changedPaths, sessionStorageMode });
      if (incomplete) assert.notDeepEqual(plan.inventoryIssues, [], 'the source that is out of reach is reported');
      else assert.deepEqual(plan.inventoryIssues, []);
      db.exec('BEGIN');
      indexProviderPlanStrict({ db, plan });
      db.exec('COMMIT');
      return plan.items.length;
    },
    messages: () => messagesIn(db),
    /** What a self-contained session has without its files. */
    storedTexts: () => rows(db, 'SELECT session_id, uuid FROM messages WHERE text IS NOT NULL ORDER BY uuid')
      .map(({ session_id, uuid }) => readSelfContainedMessageText(db, session_id, uuid)),
    storedItemIds: () => rows(db, 'SELECT codec, payload FROM usf_turns')
      .flatMap(({ codec, payload }) => itemIds(decodeUsfTurnPayload(payload, codec))),
    session: () => ({ ...db.prepare('SELECT * FROM sessions').get() }),
    content: () => Object.fromEntries(['sessions', 'messages', 'tool_calls', 'tool_results', 'subagents', 'summaries']
      .map((table) => [table, rows(db, `SELECT * FROM ${table}`).map((row) => JSON.stringify(row)).sort()])),
  };
}

function indexedWithoutCopies() {
  const index = localIndex(storeWithoutCopies());
  index.refresh();
  return index;
}

/** Run `body` with the sync of `store` to a server of its own. */
async function withServer(store, body) {
  const serverDataDir = join(makeTempDir('obelisk-codex-copies-srv-'), '.obelisk');
  const srv = await startObeliskServer({ dataDir: serverDataDir, host: '127.0.0.1', port: 0, localWatch: false });
  try {
    const dataDir = join(store.home, '.obelisk');
    const target = { source: 'file', url: srv.baseUrl, authMode: 'private', token: srv.issuedToken, autostart: false };
    await registerRemoteMachine({ target, dataDir });
    const onServer = (read) => {
      const db = new DatabaseSync(join(serverDataDir, 'obelisk.sqlite'), { readOnly: true });
      try {
        // The server can be writing when many tests run at once.
        db.exec('PRAGMA busy_timeout = 5000');
        return read(db);
      } finally {
        db.close();
      }
    };
    await body({
      syncState: join(dataDir, 'sync-state.sqlite'),
      sync: (options = {}) => runRemoteSyncOnce({ target, dataDir, homeDir: store.home, ...options }),
      messages: () => onServer(messagesIn),
      titles: () => onServer((db) => rows(db, 'SELECT title FROM sessions').map((row) => row.title)),
    });
  } finally {
    await srv.close();
  }
}

for (const layout of LAYOUTS) {
  test(`after one sync the server holds every message of a thread with ${described(layout)}, and a second sync pushes nothing`, async () => {
    const expected = indexedWithoutCopies().messages();
    await withServer(storeWithCopies(layout), async ({ sync, messages, titles }) => {
      const first = await sync();
      assert.equal(first.sessionsSynced, 1);
      assert.deepEqual(messages(), expected);
      assert.deepEqual(titles(), ['First name']);
      assert.equal((await sync()).chunksPushed, 0);
      assert.equal((await sync()).chunksPushed, 0);
    });
  });

  test(`the local index settles with the right title for a thread with ${described(layout)}`, () => {
    const alone = indexedWithoutCopies();
    const store = storeWithCopies(layout);
    const index = localIndex(store);
    assert.ok(index.refresh() > 0);
    assert.equal(index.refresh(), 0, 'nothing changed, so nothing is indexed again');
    const { title, message_count: count, jsonl_path: path } = index.session();
    assert.equal(title, 'First name');
    assert.equal(count, alone.session().message_count);
    assert.deepEqual(index.messages(), alone.messages());
    assert.match(storedSessionCursor(index.db, index.registry, index.session()), /./, `the cursor belongs to ${path}`);

    store.rename('Second name');
    index.refresh([store.sessionIndex]);
    assert.equal(index.session().title, 'Second name');
    assert.equal(index.refresh(), 0);
    assert.deepEqual(index.messages(), alone.messages());
  });
}

for (const [longer, shorter] of [['sessions', 'archived'], ['archived', 'sessions']]) {
  for (const extension of ['.jsonl', '.jsonl.zst']) {
    test(`every message of the longer copy is indexed and synced when it is ${extension} in ${longer}`, async () => {
      const store = codexStore();
      store.write(longer, extension, { more: [prompt('only in the longer copy', 1)] });
      store.write(shorter, '.jsonl');
      const index = localIndex(store);
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.equal(index.session().jsonl_path, store.path(longer, extension));
      assert.equal(index.messages().filter((row) => row.text === 'only in the longer copy').length, 1);
      await withServer(store, async ({ sync, messages }) => {
        await sync();
        assert.deepEqual(messages(), index.messages());
        assert.equal((await sync()).chunksPushed, 0);
      });
    });
  }
}

for (const grows of ['sessions', 'archived']) {
  test(`messages that Codex adds to the copy in ${grows} arrive, whichever copy was indexed before`, async () => {
    const store = storeWithCopies({ sessions: '.jsonl', archived: '.jsonl' });
    const live = store.path(grows);
    const index = localIndex(store);
    index.refresh();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      for (const [turn, text] of ['first addition', 'second addition'].entries()) {
        appendFileSync(live, jsonl([prompt(text, turn)]));
        index.refresh([live]);
        await sync({ changedPaths: [live] });
        assert.equal(index.messages().filter((row) => row.text === text).length, 1);
        assert.deepEqual(messages(), index.messages());
      }
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.equal((await sync()).chunksPushed, 0);
      assert.equal(index.session().jsonl_path, live);
      assert.equal(index.session().title, 'First name');
      assert.equal(index.session().message_count, 42);
    });
  });
}

test('a subagent rollout with two copies is synced and indexed once', async () => {
  const expected = indexedWithoutCopies().messages();
  const store = storeWithoutCopies();
  store.write('archived', '.jsonl.zst', { id: SUBAGENT, parentId: THREAD });
  const index = localIndex(store);
  index.refresh();
  assert.equal(index.refresh(), 0);
  assert.deepEqual(index.messages(), expected);
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    assert.deepEqual(messages(), expected);
    assert.equal((await sync()).chunksPushed, 0);
  });
});

for (const rootCopies of [1, 2]) {
  test(`after one sync the server holds every message of a subagent that is .jsonl.zst in both folders, and a second sync pushes nothing (root copies: ${rootCopies})`, async () => {
    const expected = indexedWithoutCopies().messages();
    const store = storeWithoutCopies();
    unlinkSync(store.path('sessions', '.jsonl', SUBAGENT));
    for (const where of ['sessions', 'archived']) store.write(where, '.jsonl.zst', { id: SUBAGENT, parentId: THREAD });
    if (rootCopies === 2) {
      unlinkSync(store.path('sessions'));
      for (const where of ['sessions', 'archived']) store.write(where, '.jsonl.zst');
    }
    const index = localIndex(store);
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.deepEqual(index.messages(), expected);
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      assert.deepEqual(messages(), expected);
      assert.equal((await sync()).chunksPushed, 0);
      assert.equal((await sync()).chunksPushed, 0);
    });
  });
}

for (const reported of [false, true]) {
  test(`messages that a subagent adds arrive when its thread is .jsonl.zst in both folders (${reported ? 'changed path reported' : 'full pass'})`, async () => {
    const store = storeWithCopies({ sessions: '.jsonl.zst', archived: '.jsonl.zst' });
    unlinkSync(store.path('sessions', '.jsonl.zst', SUBAGENT));
    store.write('sessions', '.jsonl', { id: SUBAGENT, parentId: THREAD });
    const live = store.path('sessions', '.jsonl', SUBAGENT);
    const changedPaths = reported ? [live] : undefined;
    const index = localIndex(store);
    index.refresh();
    const before = index.session();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      assert.deepEqual(messages(), index.messages());
      for (const [turn, text] of ['first addition', 'second addition'].entries()) {
        appendFileSync(live, jsonl([prompt(text, turn)]));
        assert.equal(index.refresh(changedPaths), 1);
        assert.equal(index.refresh(), 0);
        assert.equal(index.messages().filter((row) => row.text === text).length, 1);
        const sent = await sync({ changedPaths });
        assert.equal(sent.deletionsSent, 0, 'the thread stays on the server while it is updated');
        assert.deepEqual(messages(), index.messages());
        assert.equal((await sync()).chunksPushed, 0);
      }
      const { jsonl_path: path, message_count: count, title } = index.session();
      assert.deepEqual({ path, count, title }, { path: before.jsonl_path, count: before.message_count, title: 'First name' });
    });
  });
}

test('every message of the longer copy of a subagent is indexed and synced when both copies are .jsonl.zst', async () => {
  const more = [prompt('only in the longer copy', 1)];
  for (const longer of ['sessions', 'archived']) {
    const store = storeWithoutCopies();
    unlinkSync(store.path('sessions', '.jsonl', SUBAGENT));
    for (const where of ['sessions', 'archived']) {
      store.write(where, '.jsonl.zst', { id: SUBAGENT, parentId: THREAD, more: where === longer ? more : [] });
    }
    const index = localIndex(store);
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.equal(index.messages().filter((row) => row.text === 'only in the longer copy').length, 1);
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      assert.deepEqual(messages(), index.messages());
      assert.equal((await sync()).chunksPushed, 0);

      unlinkSync(store.path(longer, '.jsonl.zst', SUBAGENT));
      index.refresh();
      assert.equal(index.refresh(), 0);
      await sync();
      assert.deepEqual(messages(), indexedWithoutCopies().messages());
      assert.deepEqual(messages(), index.messages());
      assert.equal((await sync()).chunksPushed, 0);
    });
  }
});

test('a thread whose two .jsonl.zst copies differ is reported and not indexed', () => {
  const store = codexStore();
  store.write('sessions', '.jsonl.zst', { more: [prompt('only in the longer copy', 1)] });
  store.write('archived', '.jsonl.zst');
  const index = localIndex(store);
  const plan = createProviderIndexPlan(index.db, index.registry, {});
  assert.deepEqual(plan.items, []);
  assert.match(plan.inventoryIssues.map((issue) => issue.error).join(), /Conflicting or unverifiable Codex roots/);
});

test('a thread with two .jsonl.zst copies settles after the configured source folders change', () => {
  const store = storeWithCopies({ sessions: '.jsonl.zst', archived: '.jsonl.zst' });
  const index = localIndex(store);
  index.refresh();
  assert.equal(index.refresh(), 0);
  const before = { messages: index.messages(), session: index.session() };
  const link = join(makeTempDir('obelisk-codex-copies-link-'), 'codex');
  symlinkSync(store.rootDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  const configured = localIndex(store, { db: index.db, roots: [store.rootDir, link] });
  assert.ok(configured.refresh() > 0);
  assert.equal(configured.refresh(), 0);
  assert.deepEqual({ messages: index.messages(), session: index.session() }, before);
});

test('a copy that appears beside an indexed thread changes nothing in the index or on the server', async () => {
  const store = storeWithoutCopies();
  const index = localIndex(store);
  index.refresh();
  const before = { messages: index.messages(), session: index.session() };
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    const synced = messages();
    store.write('archived', '.jsonl.zst');
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.deepEqual({ messages: index.messages(), session: index.session() }, before);
    assert.equal((await sync()).chunksPushed, 0);
    assert.deepEqual(messages(), synced);
  });
});

for (const sessions of ['.jsonl', '.jsonl.zst']) test(`a thread stays complete when the ${sessions} copy it was indexed from is deleted`, async () => {
  const store = storeWithCopies({ sessions, archived: '.jsonl.zst' });
  const index = localIndex(store);
  index.refresh();
  index.refresh();
  const before = index.messages();
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    const synced = messages();
    const copies = [store.path('sessions', sessions), store.path('archived', '.jsonl.zst')];
    const deleted = index.session().jsonl_path;
    unlinkSync(deleted);
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.deepEqual(index.messages(), before);
    assert.equal(index.session().title, 'First name');
    assert.deepEqual([index.session().jsonl_path], copies.filter((path) => path !== deleted));
    await sync();
    assert.deepEqual(messages(), synced);
    assert.equal((await sync()).chunksPushed, 0);
  });
});

for (const id of [THREAD, SUBAGENT]) {
  test(`when the longer copy of a ${id === THREAD ? 'thread' : 'subagent'} is deleted, the copy that is left takes its place`, async () => {
    const parentId = id === SUBAGENT ? THREAD : undefined;
    const left = indexedWithoutCopies().messages();
    const store = storeWithoutCopies();
    store.write('sessions', '.jsonl', { id, parentId, more: [prompt('only in the longer copy', 1)] });
    store.write('archived', '.jsonl', { id, parentId });
    const index = localIndex(store);
    index.refresh();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      assert.deepEqual(messages(), index.messages());
      unlinkSync(store.path('sessions', '.jsonl', id));
      index.refresh();
      assert.equal(index.refresh(), 0);
      await sync();
      assert.deepEqual(messages(), left);
      assert.equal((await sync()).chunksPushed, 0);

      const live = store.path('archived', '.jsonl', id);
      appendFileSync(live, jsonl([prompt('the copy that is left goes on', 2)]));
      index.refresh([live]);
      await sync({ changedPaths: [live] });
      assert.equal(messages().length, left.length + 1);
      assert.deepEqual(messages(), index.messages());
      assert.equal(index.refresh(), 0);
    });
  });
}

const canDenyReads = process.platform !== 'win32' && process.getuid?.() !== 0;
/** Each puts a file in archived_sessions/ out of reach and returns what brings it back. */
const OUT_OF_REACH = {
  'its folder is missing': (file) => {
    const folder = dirname(file);
    renameSync(folder, `${folder}.away`);
    return () => renameSync(`${folder}.away`, folder);
  },
  'its folder cannot be read': (file) => {
    chmodSync(dirname(file), 0o000);
    return () => chmodSync(dirname(file), 0o755);
  },
  'it was written again and cannot be read': (file) => {
    const content = readFileSync(file);
    renameSync(file, `${file}.old`);
    writeFileSync(file, content);
    chmodSync(file, 0o000);
    return () => chmodSync(file, 0o644);
  },
};

for (const id of [THREAD, SUBAGENT]) {
  const kind = id === THREAD ? 'thread' : 'subagent';
  const parentId = id === SUBAGENT ? THREAD : undefined;
  for (const extension of ['.jsonl', '.jsonl.zst']) {
    for (const [how, putOutOfReach] of Object.entries(OUT_OF_REACH)) {
      test(`no message is lost while the longer copy of a ${kind} is ${extension} and ${how}`, {
        skip: !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here',
      }, async () => {
        const store = storeWithoutCopies();
        store.write('archived', extension, { id, parentId, more: [prompt('only in the longer copy', 1)] });
        const index = localIndex(store);
        index.refresh();
        const complete = index.messages();
        assert.equal(complete.filter((row) => row.text === 'only in the longer copy').length, 1);
        const kept = (rows) => rows.filter((row) => complete.some(({ uuid }) => uuid === row.uuid));
        await withServer(store, async ({ sync, messages }) => {
          await sync();
          assert.deepEqual(messages(), complete);
          const others = store.path('sessions', '.jsonl', id === THREAD ? SUBAGENT : THREAD);
          const bringBack = putOutOfReach(store.path('archived', extension, id));
          try {
            for (const added of [false, true]) {
              if (added) appendFileSync(others, jsonl([prompt('the rest of the thread goes on', 2)]));
              for (const changedPaths of [undefined, [store.path('sessions', '.jsonl', id)], [others]]) {
                index.refresh(changedPaths, { incomplete: true });
                assert.deepEqual(kept(index.messages()), complete);
                await sync({ changedPaths });
                assert.deepEqual(kept(messages()), complete);
              }
              await sync({ full: true });
              assert.deepEqual(kept(messages()), complete);
            }
          } finally {
            bringBack();
          }
          index.refresh();
          assert.equal(index.refresh(), 0);
          assert.deepEqual(kept(index.messages()), complete);
          assert.equal(index.messages().length, complete.length + 1);
          await sync();
          assert.deepEqual(messages(), index.messages());
          assert.equal((await sync()).chunksPushed, 0);
        });
      });
    }
  }

  test(`the shorter copy of a ${kind} takes over once it is the longer one, while the folder of the other is missing`, async () => {
    const store = storeWithoutCopies();
    store.write('archived', '.jsonl', { id, parentId, more: [prompt('first addition', 1)] });
    const index = localIndex(store);
    index.refresh();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived', '.jsonl', id));
      index.refresh(undefined, { incomplete: true });
      const live = store.path('sessions', '.jsonl', id);
      appendFileSync(live, jsonl([prompt('first addition', 1), prompt('second addition', 2)]));
      index.refresh([live], { incomplete: id === THREAD });
      await sync({ changedPaths: [live] });
      const check = () => {
        for (const text of ['first addition', 'second addition']) {
          assert.equal(index.messages().filter((row) => row.text === text).length, 1);
        }
        assert.deepEqual(messages(), index.messages());
      };
      check();
      index.refresh();
      assert.equal(index.refresh(), 0);
      bringBack();
      index.refresh();
      assert.equal(index.refresh(), 0);
      await sync();
      assert.equal((await sync()).chunksPushed, 0);
      check();
    });
  });
}

for (const layout of LAYOUTS) {
  test(`a subagent with one file stays while its folder is missing and its thread has an equal copy elsewhere (${described(layout)})`, async () => {
    const store = storeWithCopies(layout);
    const index = localIndex(store);
    index.refresh();
    index.refresh();
    const complete = index.messages();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      await sync();
      const bringBack = OUT_OF_REACH['its folder is missing'](join(store.rootDir, 'sessions', '2026'));
      const copy = store.path('archived', layout.archived);
      for (const changedPaths of [undefined, [copy]]) {
        index.refresh(changedPaths, { incomplete: true });
        assert.deepEqual(index.messages(), complete);
        await sync({ changedPaths });
        assert.deepEqual(messages(), complete);
      }
      await sync({ full: true });
      assert.deepEqual(messages(), complete);
      bringBack();
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.equal((await sync()).chunksPushed, 0);
      assert.deepEqual(messages(), complete);
      assert.deepEqual(index.messages(), complete);
    });
  });
}

for (const layout of LAYOUTS) {
  test(`no message of a subagent is lost while the folder of its longer copy is missing and its thread has equal copies (${described(layout)})`, async () => {
    for (const longer of ['sessions', 'archived']) {
      const store = storeWithCopies(layout);
      const copy = { id: SUBAGENT, parentId: THREAD };
      for (const folder of ['sessions', 'archived']) {
        store.write(folder, '.jsonl', { ...copy, more: folder === longer ? [prompt('only in the longer copy', 1)] : [] });
      }
      await withServer(store, async ({ sync, messages }) => {
        await sync();
        const complete = messages();
        assert.equal(complete.filter((row) => row.text === 'only in the longer copy').length, 1);
        const bringBack = OUT_OF_REACH['its folder is missing'](longer === 'sessions'
          ? join(store.rootDir, 'sessions', '2026') : store.path('archived', '.jsonl', SUBAGENT));
        try {
          for (const full of [false, true]) {
            await sync({ full });
            assert.deepEqual(messages(), complete);
          }
        } finally {
          bringBack();
        }
        await sync();
        assert.deepEqual(messages(), complete);
        await sync();
        assert.equal((await sync()).chunksPushed, 0);
      });
    }
  });
}

for (const [how, putOutOfReach] of Object.entries(OUT_OF_REACH)) {
  // A file that is listed and cannot be read holds its session, whether it has copies or not.
  const goesOn = how.startsWith('its folder');
  test(`a thread ${goesOn ? 'goes on' : 'waits'} in the index while the longer copy of its subagent is out of reach, and the server waits: ${how}`, {
    skip: !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here',
  }, async () => {
    const store = codexStore();
    const copy = { id: SUBAGENT, parentId: THREAD };
    store.write('archived', '.jsonl');
    store.write('archived', '.jsonl', { ...copy, more: [prompt('only in the longer copy', 1)] });
    store.write('sessions', '.jsonl', copy);
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      store.write('sessions', '.jsonl');
      index.refresh();
      await sync();
      assert.deepEqual(messages(), complete);
      const bringBack = putOutOfReach(store.path('archived', '.jsonl', SUBAGENT));
      try {
        appendFileSync(store.path('sessions'), jsonl([prompt('the thread goes on', 2)]));
        // The second pass has only what the first one left behind.
        for (const full of [false, false, true]) {
          index.refresh(undefined, { incomplete: true });
          assert.deepEqual(withoutNews(index.messages()), complete);
          assert.equal(news(index.messages()), goesOn ? 1 : 0);
          await sync({ full });
          assert.deepEqual(messages(), complete);
        }
        assert.equal(index.refresh(undefined, { incomplete: true }), 0);
      } finally {
        bringBack();
      }
      index.refresh();
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.deepEqual(withoutNews(index.messages()), complete);
      assert.equal(news(index.messages()), 1);
      await sync();
      assert.deepEqual(messages(), index.messages());
    });
  });
}

const AWAY = Object.entries(OUT_OF_REACH).filter(([how]) => how.startsWith('its folder'));
const OTHER = { sessions: 'archived', archived: 'sessions' };

/** A thread and its subagent with one file each, in different folders. `putAway` takes the whole folder of the subagent. */
function storeWithSubagentElsewhere({ thread = 'sessions', extension = '.jsonl' } = {}) {
  const store = codexStore();
  store.write(thread);
  store.write(OTHER[thread], extension, { id: SUBAGENT, parentId: THREAD });
  store.rename('First name');
  const inFolder = thread === 'sessions' ? store.path('archived') : join(store.rootDir, 'sessions', '2026');
  return { ...store, live: store.path(thread), putAway: (how) => OUT_OF_REACH[how](inFolder) };
}

for (const thread of ['sessions', 'archived']) {
  for (const extension of ['.jsonl', '.jsonl.zst']) {
    for (const [how] of AWAY) {
      for (const reported of [false, true]) {
        const pass = reported ? 'changed path reported' : 'full pass';
        test(`a thread in ${thread} goes on in the index and waits on the server while its subagent is ${extension} and ${how} (${pass})`, {
          skip: !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here',
        }, async () => {
          const store = storeWithSubagentElsewhere({ thread, extension });
          const changedPaths = reported ? [store.live, store.sessionIndex] : undefined;
          const index = localIndex(store);
          index.refresh();
          const complete = index.messages();
          const count = index.session().message_count;
          await withServer(store, async ({ sync, messages, titles }) => {
            await sync();
            assert.deepEqual(messages(), complete);
            const bringBack = store.putAway(how);
            try {
              index.refresh(changedPaths, { incomplete: true });
              assert.deepEqual(index.messages(), complete);
              await sync({ changedPaths });
              assert.deepEqual(messages(), complete);

              appendFileSync(store.live, jsonl([prompt('the thread goes on', 1)]));
              store.rename('Second name');
              // The second pass has only what the first one left behind.
              for (let pass = 0; pass < 2; pass++) {
                index.refresh(changedPaths, { incomplete: true });
                assert.equal(index.messages().filter((row) => row.text === 'the thread goes on').length, 1);
                assert.equal(index.messages().length, complete.length + 1);
                assert.equal(index.session().message_count, count + 1);
                assert.equal(index.session().title, 'Second name');
                await sync({ changedPaths });
                assert.deepEqual(messages(), complete);
                assert.deepEqual(titles(), ['First name']);
              }
              await sync({ full: true });
              assert.deepEqual(messages(), complete);
            } finally {
              bringBack();
            }
            index.refresh();
            assert.equal(index.refresh(), 0);
            assert.equal(index.messages().length, complete.length + 1);
            await sync();
            assert.deepEqual(messages(), index.messages());
            assert.deepEqual(titles(), ['Second name']);
            assert.equal((await sync()).chunksPushed, 0);
          });
        });
      }
    }
  }
}

for (const [how] of AWAY) {
  const skip = !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here';

  test(`a rebuild of the index keeps a thread as it is while its subagent is away: ${how}`, { skip }, () => {
    const store = storeWithSubagentElsewhere();
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    const bringBack = store.putAway(how);
    try {
      appendFileSync(store.live, jsonl([prompt('the thread goes on', 1)]));
      const forced = createProviderIndexPlan(index.db, index.registry, { force: true });
      assert.ok(forced.incompleteProviders.has('codex'), 'a forced rebuild is not published');
      // As after an update of Obelisk that reads every session again.
      index.db.prepare('DELETE FROM index_state WHERE jsonl_path = ?').run(index.registry.list()[0].indexVersionMarker);
      const replay = createProviderIndexPlan(index.db, index.registry);
      writeProviderIndexMarkers(index.db, replay, indexProviderPlanStrict({ db: index.db, plan: replay }));
      assert.deepEqual(index.messages(), complete);
      index.refresh(undefined, { incomplete: true });
      assert.equal(news(index.messages()), 1, 'the next pass goes on, because the folder may never come back');
      assert.deepEqual(withoutNews(index.messages()), complete);
    } finally {
      bringBack();
    }
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.equal(index.messages().length, complete.length + 1);
  });

  test(`a thread that is compressed while its subagent is away waits in the index and on the server: ${how}`, { skip }, async () => {
    const store = storeWithSubagentElsewhere();
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      const bringBack = store.putAway(how);
      try {
        store.write('sessions', '.jsonl.zst', { more: [prompt('the thread goes on', 1)] });
        unlinkSync(store.live);
        for (const full of [false, false, true]) {
          assert.equal(index.refresh(undefined, { incomplete: true }), 0);
          assert.deepEqual(index.messages(), complete);
          await sync({ full });
          assert.deepEqual(messages(), complete);
        }
      } finally {
        bringBack();
      }
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.equal(index.messages().length, complete.length + 1);
      await sync();
      assert.deepEqual(messages(), index.messages());
      assert.equal((await sync()).chunksPushed, 0);
    });
  });

  test(`a thread goes on in the index when another of its subagents is compressed while one is away: ${how}`, { skip }, async () => {
    const store = storeWithSubagentElsewhere();
    const other = { id: OTHER_SUBAGENT, parentId: THREAD };
    store.write('sessions', '.jsonl', other);
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    const count = index.session().message_count;
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      const bringBack = store.putAway(how);
      try {
        store.write('sessions', '.jsonl.zst', other);
        unlinkSync(store.path('sessions', '.jsonl', OTHER_SUBAGENT));
        for (const added of [0, 1, 2]) {
          if (added > 0) appendFileSync(store.live, jsonl([prompt('the thread goes on', added)]));
          index.refresh(undefined, { incomplete: true });
          assert.equal(index.refresh(undefined, { incomplete: true }), 0);
          assert.deepEqual(withoutNews(index.messages()), complete);
          assert.equal(news(index.messages()), added);
          assert.equal(index.session().message_count, count + added);
          await sync();
          assert.deepEqual(messages(), complete);
        }
      } finally {
        bringBack();
      }
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.deepEqual(withoutNews(index.messages()), complete);
      await sync();
      assert.deepEqual(messages(), index.messages());
      assert.equal((await sync()).chunksPushed, 0);
    });
  });

  for (const [before, after] of [['.jsonl', '.jsonl.zst'], ['.jsonl.zst', '.jsonl']]) test(`a thread waits when a shorter file (${before} to ${after}) replaces another of its subagents while one is away: ${how}`, { skip }, () => {
    const store = storeWithSubagentElsewhere();
    const other = { id: OTHER_SUBAGENT, parentId: THREAD };
    store.write('sessions', before, { ...other, more: [prompt('only in the first file', 1)] });
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    const bringBack = store.putAway(how);
    try {
      store.write('sessions', after, other);
      unlinkSync(store.path('sessions', before, OTHER_SUBAGENT));
      // Only reading the whole thread again tells what is not in it any more.
      assert.throws(() => index.refresh(undefined, { incomplete: true }), /subagent rollout .* is out of reach/);
      index.db.exec('ROLLBACK');
      assert.deepEqual(index.messages(), complete);
    } finally {
      bringBack();
    }
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.deepEqual(index.messages(), complete.filter((row) => row.text !== 'only in the first file'));
  });

  for (const [replaced, id] of [['the file of another of its subagents', OTHER_SUBAGENT], ['its own file', THREAD]]) {
    for (const extension of ['.jsonl', '.jsonl.zst']) for (const thread of ['stays in its folder', 'goes on in the other folder']) {
      if (id === THREAD && extension !== '.jsonl') continue; // A compressed thread waits anyway.
      test(`a thread that ${thread} waits when other content replaces ${replaced} (${extension}) while a subagent is away: ${how}`, { skip }, () => {
        const store = codexStore();
        const moves = thread !== 'stays in its folder';
        store.write(moves ? 'archived' : 'sessions');
        store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
        store.write('sessions', '.jsonl', { id: OTHER_SUBAGENT, parentId: THREAD });
        const index = localIndex(store);
        index.refresh();
        const before = index.content();
        const bringBack = OUT_OF_REACH[how](store.path('archived'));
        try {
          if (moves) store.write('sessions', '.jsonl', { more: [prompt('the thread goes on', 1)] });
          // A new file under the same path. A longer one with the same inode counts as an append.
          unlinkSync(store.path('sessions', '.jsonl', id));
          // It has more lines, and other ones of them are messages.
          const first = [{ timestamp: '2026-07-01T10:00:00Z', type: 'event_msg', payload: { type: 'other' } }];
          store.write('sessions', extension, { id, parentId: id === THREAD ? undefined : THREAD, first });
          assert.throws(() => index.refresh(undefined, { incomplete: true }), /subagent rollout .* is out of reach/);
          index.db.exec('ROLLBACK');
          assert.deepEqual(index.content(), before);
        } finally {
          bringBack();
        }
        // With both folders there, the longer copy takes over whatever it contains.
        if (moves) return;
        index.refresh();
        assert.equal(index.refresh(), 0);
        const fresh = localIndex(store);
        fresh.refresh();
        assert.notDeepEqual(fresh.content(), before);
        assert.deepEqual(index.content(), fresh.content());
      });
    }
  }

  test(`a thread that was archived and came back waits when a shorter file replaces it while a subagent is away: ${how}`, { skip }, () => {
    const store = codexStore();
    const [live, archived] = [store.path('sessions'), store.path('archived')];
    store.write('sessions');
    store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
    const index = localIndex(store);
    index.refresh();
    renameSync(live, archived);
    index.refresh();
    renameSync(archived, live);
    index.refresh();
    appendFileSync(live, jsonl(NEWS.slice(0, 3)));
    index.refresh();
    const before = index.content();
    const bringBack = OUT_OF_REACH[how](archived);
    try {
      unlinkSync(live);
      store.write('sessions', '.jsonl', { more: NEWS.slice(0, 1) });
      assert.throws(() => index.refresh(undefined, { incomplete: true }), /subagent rollout .* is out of reach/);
      index.db.exec('ROLLBACK');
      assert.deepEqual(index.content(), before);
    } finally {
      bringBack();
    }
  });

  test(`the subagent of a subagent goes on in the index while the one between is away: ${how}`, { skip }, async () => {
    const store = storeWithSubagentElsewhere();
    const nested = store.path('sessions', '.jsonl', OTHER_SUBAGENT);
    store.write('sessions', '.jsonl', { id: OTHER_SUBAGENT, parentId: SUBAGENT });
    const index = localIndex(store);
    index.refresh();
    const complete = index.messages();
    assert.equal(new Set(complete.map((row) => row.agentId)).size, 3);
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      assert.deepEqual(messages(), complete);
      const bringBack = store.putAway(how);
      try {
        appendFileSync(nested, jsonl([prompt('the nested subagent goes on', 1)]));
        for (const changedPaths of [[nested], undefined]) {
          index.refresh(changedPaths, { incomplete: true });
          assert.equal(index.messages().length, complete.length + 1);
          await sync({ changedPaths });
          assert.deepEqual(messages(), complete);
        }
      } finally {
        bringBack();
      }
      index.refresh();
      assert.equal(index.refresh(), 0);
      await sync();
      assert.equal(messages().length, complete.length + 1);
      assert.deepEqual(messages(), index.messages());
    });
  });
}

test('an empty folder in place of the missing one ends the wait, because the subagent then counts as deleted', async () => {
  const store = storeWithSubagentElsewhere();
  const index = localIndex(store);
  index.refresh();
  const complete = index.messages();
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    store.putAway('its folder is missing');
    appendFileSync(store.live, jsonl([prompt('the thread goes on', 1)]));
    await sync();
    assert.deepEqual(messages(), complete);
    mkdirSync(dirname(store.path('archived')));
    index.refresh();
    assert.equal(index.refresh(), 0);
    assert.equal(index.messages().length, complete.length + 1, 'the index keeps the rows of a deleted subagent');
    await sync();
    assert.deepEqual(messages(), index.messages().filter((row) => row.agentId === null));
    assert.equal((await sync()).chunksPushed, 0);
  });
});

const UNFINISHED_SYNCS = {
  'the server cannot be reached': (sync) => assert.rejects(sync({ signal: AbortSignal.abort() })),
  'it is too large for the sync before a query': (sync) => sync({ lane: 'fast-only', fastLaneMaxBytes: 1 }),
};

for (const [why, unfinishedSync] of Object.entries(UNFINISHED_SYNCS)) {
  for (const stored of ['nothing', 'the first part']) {
    test(`the server keeps a subagent whose folder goes away after a longer copy of its thread was not sent: ${why}, ${stored} stored`, async () => {
      const store = storeWithoutCopies();
      store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD, more: [prompt('only in the longer copy', 1)] });
      await withServer(store, async ({ sync, messages, syncState }) => {
        await sync();
        await sync();
        const complete = messages();
        assert.equal(complete.filter((row) => row.text === 'only in the longer copy').length, 1);
        store.write('archived', '.jsonl', { more: [prompt('the thread goes on', 2)] });
        for (let pass = 0; pass < 2; pass++) {
          await unfinishedSync(sync);
          assert.deepEqual(messages(), complete);
          if (stored === 'nothing') continue;
          // As after a large session of which only the first part was sent.
          const db = new DatabaseSync(syncState);
          db.prepare('UPDATE synced_sessions SET jsonl_path = ?1, unit_key = ?1').run(store.path('archived'));
          db.close();
        }
        const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
        for (const full of [false, false, true]) {
          await sync({ full });
          assert.deepEqual(messages(), complete);
        }
        bringBack();
        await sync();
        assert.equal(news(messages()), 1);
        assert.deepEqual(withoutNews(messages()), complete);
        await sync();
        assert.equal((await sync()).chunksPushed, 0);
      });
    });
  }
}

test('the index keeps a subagent whose folder goes away after a longer copy of its thread could not be indexed', () => {
  const store = storeWithoutCopies();
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD, more: [prompt('only in the longer copy', 1)] });
  const index = localIndex(store);
  index.refresh();
  index.refresh();
  const complete = index.messages();
  store.write('archived', '.jsonl', { more: [prompt('the thread goes on', 2)] });
  const plan = createProviderIndexPlan(index.db, index.registry);
  const items = plan.items.map((item) => (item.unit.sessionId === '' ? item : {
    ...item, provider: { ...item.provider, parse: () => { throw new Error('the file changed while it was read'); } },
  }));
  const result = indexProviderPlan({ db: index.db, plan: { ...plan, items }, runTransaction: (_label, work) => work(), onError: () => 'skip' });
  assert.equal(result.failedItems.length, 1);
  const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
  const live = store.path('sessions');
  writeFileSync(`${live}.new`, readFileSync(live, 'utf8') + jsonl([prompt('the thread goes on', 2)]));
  renameSync(`${live}.new`, live);
  index.refresh(undefined, { incomplete: true });
  assert.deepEqual(withoutNews(index.messages()), complete);
  bringBack();
  index.refresh();
  index.refresh();
  assert.equal(index.refresh(), 0);
  assert.equal(news(index.messages()), 1);
  assert.deepEqual(withoutNews(index.messages()), complete);
});

/** What the cursor stored for `path` names besides the thread itself. */
function treeMembersOf(db, table, key, path) {
  const { cursor } = db.prepare(`SELECT cursor FROM ${table} WHERE ${key} = ?`).get(path);
  return Object.keys(JSON.parse(Buffer.from(cursor.split(':')[5], 'base64url').toString()).treeMembers ?? {});
}

test('the server keeps a subagent when a longer copy of its thread was not sent and comes back to a path from before the subagent', async () => {
  const store = codexStore();
  store.write('archived');
  await withServer(store, async ({ sync, messages, syncState }) => {
    await sync();
    unlinkSync(store.path('archived'));
    store.write('sessions');
    store.write('sessions', '.jsonl', { id: SUBAGENT, parentId: THREAD });
    store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD, more: [prompt('only in the longer copy', 1)] });
    await sync();
    await sync();
    const complete = messages();
    assert.equal(complete.filter((row) => row.text === 'only in the longer copy').length, 1);
    const db = new DatabaseSync(syncState);
    assert.deepEqual(treeMembersOf(db, 'sync_cursors', 'unit_key', store.path('archived')), [], 'the cursor from before is still there');
    db.close();
    store.write('archived', '.jsonl', { more: [prompt('the thread goes on', 2)] });
    await UNFINISHED_SYNCS['the server cannot be reached'](sync);
    const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
    for (const full of [false, false, true]) {
      await sync({ full });
      assert.deepEqual(messages(), complete);
    }
    bringBack();
    await sync();
    assert.equal(news(messages()), 1);
    assert.deepEqual(withoutNews(messages()), complete);
  });
});

test('a thread that comes back to the folder it was first in goes on there without its subagent, and its cursor still names it', () => {
  const store = codexStore();
  store.write('sessions');
  const index = localIndex(store);
  index.refresh();
  unlinkSync(store.path('sessions'));
  store.write('archived');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  index.refresh();
  const complete = index.messages();
  assert.equal(new Set(complete.map((row) => row.agentId)).size, 2);
  const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
  store.write('sessions', '.jsonl', { more: [prompt('the thread goes on', 1)] });
  index.refresh(undefined, { incomplete: true });
  assert.equal(index.refresh(undefined, { incomplete: true }), 0);
  assert.equal(news(index.messages()), 1);
  assert.deepEqual(withoutNews(index.messages()), complete);
  assert.deepEqual(treeMembersOf(index.db, 'index_state', 'jsonl_path', store.path('sessions')), [store.path('archived', '.jsonl', SUBAGENT)]);
  bringBack();
  index.refresh();
  index.refresh();
  assert.equal(index.refresh(), 0);
  assert.deepEqual(withoutNews(index.messages()), complete);
});

test('only an index that keeps the rows of a session tells its providers so', () => {
  const store = codexStore();
  store.write('sessions');
  const index = localIndex(store);
  index.refresh();
  const { id } = index.session();
  const keeps = (options) => {
    let answer;
    const [codex] = index.registry.list();
    const registry = createProviderRegistry([{ ...codex, discover: (ctx) => { answer = ctx.keepsStoredRows(id); return []; } }]);
    createProviderIndexPlan(index.db, registry, options);
    return answer;
  };
  assert.equal(keeps({}), true);
  assert.equal(keeps({ sessionStorageMode: 'self-contained' }), false, 'the change of storage writes the whole session');
  assert.equal(keeps({ force: true }), false, 'a rebuild starts without rows');
  appendFileSync(store.path('sessions'), jsonl([prompt('the thread goes on', 1)]));
  localIndex(store, { db: index.db, storage: 'self-contained' }).refresh();
  assert.equal(keeps({ sessionStorageMode: 'self-contained' }), true);
});

/**
 * Makes `state`, which this version wrote, what an earlier version left: the tree of the thread
 * also has the shorter copy as a member, and nothing tells the two apart.
 */
function asEarlierVersion({ db, table, key }, store, shorter) {
  const shorterIndex = localIndex(store.only);
  shorterIndex.refresh();
  const cursorOf = (from, fromTable, fromKey, path) => from.prepare(`SELECT cursor FROM ${fromTable} WHERE ${fromKey} = ?`).get(path)?.cursor.split(':codex-store-v1:');
  const stateOf = (cursor) => JSON.parse(Buffer.from(cursor.split(':')[5], 'base64url').toString());
  const [shorterRoot] = cursorOf(shorterIndex.db, 'index_state', 'jsonl_path', shorterIndex.session().jsonl_path);
  const inShorterStore = (path) => path.replace(store.rootDir, store.only.rootDir);
  const memberCursor = shorter.id === THREAD
    ? (() => { const parts = shorterRoot.split(':'); const { treeMembers: _m, treeSpawnDir: _s, rootTreeV1: _v, ...own } = stateOf(shorterRoot); parts[5] = Buffer.from(JSON.stringify(own)).toString('base64url'); return parts.join(':'); })()
    : stateOf(shorterRoot).treeMembers[inShorterStore(shorter.path)];
  assert.ok(memberCursor);
  const row = db.prepare(`SELECT ${key} AS path, cursor FROM ${table} WHERE cursor LIKE '%codex%' OR cursor LIKE '%:%'`).all()
    .find(({ path, cursor }) => path.endsWith('.jsonl') && path !== shorter.path && !cursor.includes('codex-copy-v1') && path.includes(THREAD));
  const [cursor, suffix] = row.cursor.split(':codex-store-v1:');
  const parts = cursor.split(':');
  const state = stateOf(cursor);
  state.treeMembers = { ...state.treeMembers, [shorter.path]: memberCursor };
  parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
  db.prepare(`UPDATE ${table} SET cursor = ? WHERE ${key} = ?`).run(parts.join(':') + (suffix ? `:codex-store-v1:${suffix}` : ''), row.path);
  db.prepare(`DELETE FROM ${table} WHERE ${key} = ?`).run(shorter.path);
}

for (const id of [THREAD, SUBAGENT]) {
  const kind = id === THREAD ? 'thread' : 'subagent';
  for (const [how, putOutOfReach] of Object.entries(OUT_OF_REACH).filter(([name]) => name.startsWith('its folder'))) {
    test(`no message is lost with an index of an earlier version while the longer copy of a ${kind} is out of reach: ${how}`, {
      skip: !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here',
    }, async () => {
      const store = storeWithoutCopies();
      store.only = storeWithoutCopies();
      store.write('archived', '.jsonl', { id, parentId: id === SUBAGENT ? THREAD : undefined, more: [prompt('only in the longer copy', 1)] });
      const shorter = { id, path: store.path('sessions', '.jsonl', id) };
      const index = localIndex(store);
      index.refresh();
      index.refresh();
      const complete = index.messages();
      asEarlierVersion({ db: index.db, table: 'index_state', key: 'jsonl_path' }, store, shorter);
      index.refresh();
      assert.deepEqual(index.messages(), complete);
      await withServer(store, async ({ sync, messages, syncState }) => {
        await sync();
        await sync();
        const db = new DatabaseSync(syncState);
        asEarlierVersion({ db, table: 'sync_cursors', key: 'unit_key' }, store, shorter);
        db.close();
        await sync();
        assert.deepEqual(messages(), complete);
        const bringBack = putOutOfReach(store.path('archived', '.jsonl', id));
        const live = store.path('sessions', '.jsonl', id === THREAD ? SUBAGENT : THREAD);
        appendFileSync(live, jsonl([prompt('the thread goes on', 2)]));
        for (const changedPaths of [[live], undefined, undefined]) {
          index.refresh(changedPaths, { incomplete: true });
          assert.deepEqual(withoutNews(index.messages()), complete);
          await sync({ changedPaths });
          assert.deepEqual(messages(), complete);
        }
        bringBack();
        index.refresh();
        index.refresh();
        assert.equal(index.refresh(), 0);
        assert.deepEqual(withoutNews(index.messages()), complete);
        assert.equal(news(index.messages()), 1);
        await sync();
        assert.deepEqual(messages(), index.messages());
        await sync();
        assert.equal((await sync()).chunksPushed, 0);
      });
    });
  }
}

const NEWS = Array.from({ length: 30 }, (_, second) => prompt('the thread goes on', second));

const AWAY_WITH_ITS_THREAD = [
  ...['.jsonl', '.jsonl.zst'].map((extension) => ({ how: 'its folder is missing', storage: 'external', extension })),
  { how: 'its folder cannot be read', storage: 'external', extension: '.jsonl' },
  ...['.jsonl', '.jsonl.zst'].map((extension) => ({ how: 'its folder cannot be read', storage: 'self-contained', extension })),
];
for (const { how, storage, extension } of AWAY_WITH_ITS_THREAD) {
  for (const moved of ['copied', 'moved']) {
    test(`a thread that was ${moved} to the other folder goes on in the index, and the server waits for its ${extension} subagent: ${how} (${storage})`, {
      skip: !canDenyReads && how !== 'its folder is missing' && 'reads cannot be denied here',
    }, async () => {
      const store = codexStore();
      store.write('archived', extension);
      store.write('archived', extension, { id: SUBAGENT, parentId: THREAD, more: [prompt('the subagent ends last', 59)] });
      store.rename('First name');
      const index = localIndex(store, { storage });
      index.refresh();
      const complete = index.messages();
      const { message_count: count, ended_at: end } = index.session();
      const stored = complete.filter((row) => row.text !== null).length;
      assert.equal(new Set(complete.map((row) => row.agentId)).size, 2);
      await withServer(store, async ({ sync, messages }) => {
        await sync();
        if (moved === 'copied') {
          store.write('sessions');
          index.refresh();
          await sync();
        } else {
          unlinkSync(store.path('archived', extension));
          store.write('sessions');
        }
        const bringBack = OUT_OF_REACH[how](store.path('archived'));
        const live = store.path('sessions');
        const checkAll = async (added) => {
          // The second pass has only what the first one left behind.
          for (const changedPaths of [undefined, undefined, [live]]) {
            index.refresh(changedPaths, { incomplete: true });
            assert.deepEqual(withoutNews(index.messages()), complete);
            assert.equal(news(index.messages()), added);
            assert.equal(index.session().message_count, count + added);
            assert.equal(index.session().ended_at, end);
            if (storage === 'self-contained') assert.equal(index.storedTexts().filter((text) => text !== null).length, stored + added);
            await sync({ changedPaths });
            assert.deepEqual(messages(), complete);
          }
          assert.equal(index.refresh(undefined, { incomplete: true }), 0, 'nothing new, so nothing is read again');
          await sync({ full: true });
          assert.deepEqual(messages(), complete);
        };
        await checkAll(0);
        appendFileSync(live, jsonl(NEWS.slice(0, 29)));
        await checkAll(29);
        appendFileSync(live, jsonl(NEWS.slice(29)));
        await checkAll(30);

        bringBack();
        index.refresh();
        index.refresh();
        assert.equal(index.refresh(), 0);
        assert.deepEqual(withoutNews(index.messages()), complete);
        assert.equal(index.session().message_count, count + 30);
        await sync();
        assert.deepEqual(messages(), index.messages());
        await sync();
        assert.equal((await sync()).chunksPushed, 0);

        // The folder is there and empty, so its files are deleted and nothing waits for them.
        OUT_OF_REACH['its folder is missing'](store.path('archived'));
        mkdirSync(dirname(store.path('archived')));
        appendFileSync(live, jsonl([prompt('the thread goes on', 31)]));
        index.refresh();
        await sync();
        assert.deepEqual(messages(), index.messages().filter((row) => row.agentId === null));
      });
    });
  }
}

test('a self-contained thread whose file is gone stays complete and goes on when its folder is back', () => {
  const store = codexStore();
  store.write('archived');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  const index = localIndex(store, { storage: 'self-contained' });
  index.refresh();
  const complete = index.messages();
  store.write('sessions', '.jsonl', { more: [prompt('the thread goes on', 1)] });
  const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
  index.refresh();
  assert.deepEqual(index.messages(), complete);
  bringBack();
  index.refresh();
  index.refresh();
  assert.equal(index.refresh(), 0);
  assert.equal(news(index.messages()), 1);
  assert.deepEqual(withoutNews(index.messages()), complete);
});

/** What else happens to the files in sessions/ while the folder of a subagent is gone for good. */
const replaceFile = (path, text) => {
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
};
const MEANWHILE = {
  'its file is replaced by a longer one': (store, goOn) => replaceFile(store.live, `${readFileSync(store.live, 'utf8')}${goOn(1)}`),
  'the file of another subagent is replaced': (store, goOn) => {
    const other = store.path('sessions', '.jsonl', OTHER_SUBAGENT);
    replaceFile(other, `${readFileSync(other, 'utf8')}${jsonl([prompt('the other subagent goes on', 1)])}`);
    appendFileSync(store.live, goOn(1));
  },
  'it is compressed and then resumed': (store, goOn, pass) => {
    const text = readFileSync(store.live, 'utf8');
    writeFileSync(`${store.live}.zst`, zstdCompressSync(Buffer.from(text)));
    unlinkSync(store.live);
    pass();
    writeFileSync(store.live, `${text}${goOn(1)}`);
    unlinkSync(`${store.live}.zst`);
  },
  'another subagent is compressed': (store, goOn) => {
    const other = store.path('sessions', '.jsonl', OTHER_SUBAGENT);
    writeFileSync(`${other}.zst`, zstdCompressSync(Buffer.from(`${readFileSync(other, 'utf8')}${jsonl([prompt('the other subagent goes on', 1)])}`)));
    unlinkSync(other);
    appendFileSync(store.live, goOn(1));
  },
  'another subagent is resumed that was compressed before': (store, goOn) => {
    const other = store.path('sessions', '.jsonl', OTHER_SUBAGENT);
    writeFileSync(other, `${zstdDecompressSync(readFileSync(`${other}.zst`))}${jsonl([prompt('the other subagent goes on', 1)])}`);
    unlinkSync(`${other}.zst`);
    appendFileSync(store.live, goOn(1));
  },
  'it is resumed and was compressed before': (store, goOn) => {
    writeFileSync(store.live, `${zstdDecompressSync(readFileSync(`${store.live}.zst`))}${goOn(1)}`);
    unlinkSync(`${store.live}.zst`);
  },
  'a new subagent gets the name of the one that is gone': (store, goOn) => {
    store.write('sessions', '.jsonl', { id: OTHER_SUBAGENT, parentId: THREAD, agentPath: '/root/worker' });
    appendFileSync(store.live, goOn(1));
  },
};
for (const storage of ['external', 'self-contained']) for (const [what, happens] of Object.entries(MEANWHILE)) {
  // A self-contained session stays as it is when the path of its own file is gone.
  if (storage === 'self-contained' && what === 'it is resumed and was compressed before') continue;
  test(`a thread goes on in the index without the folder of its subagent when ${what} (${storage})`, async () => {
    const store = codexStore();
    store.live = store.path('sessions');
    const extension = what.endsWith('compressed before') ? '.jsonl.zst' : '.jsonl';
    const withOther = what.includes('another subagent');
    store.write('sessions', withOther ? '.jsonl' : extension);
    store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD, agentPath: '/root/worker' });
    if (withOther) store.write('sessions', extension, { id: OTHER_SUBAGENT, parentId: THREAD });
    const index = localIndex(store, { storage });
    index.refresh();
    const complete = index.messages();
    const count = index.session().message_count;
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
      happens(store, (second) => jsonl([prompt('the thread goes on', second)]), () => index.refresh(undefined, { incomplete: true }));
      const known = new Set(complete.map((row) => row.uuid));
      const fromOther = (row) => row.agentId?.endsWith(OTHER_SUBAGENT) && !known.has(row.uuid);
      for (const added of [1, 2]) {
        if (added > 1) appendFileSync(store.live, jsonl([prompt('the thread goes on', added)]));
        index.refresh(undefined, { incomplete: true });
        assert.equal(index.refresh(undefined, { incomplete: true }), 0);
        assert.deepEqual(withoutNews(index.messages()).filter((row) => !fromOther(row)), complete);
        assert.equal(news(index.messages()), added);
        assert.equal(index.session().message_count, count + added);
        if (what.includes('subagent')) assert.ok(index.messages().some(fromOther));
        if (storage === 'self-contained') {
          assert.deepEqual(index.storedTexts().filter((text) => text === null), []);
          const items = index.storedItemIds();
          assert.ok(items.length >= complete.length);
          assert.equal(items.length, new Set(items).size, 'nothing is stored twice');
        }
        await sync();
        assert.deepEqual(messages(), complete);
      }
      bringBack();
      index.refresh();
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.deepEqual(withoutNews(index.messages()).filter((row) => !fromOther(row)), complete);
      assert.equal(index.session().message_count, count + 2);
      await sync();
      assert.deepEqual(messages(), index.messages());
      await sync();
      assert.equal((await sync()).chunksPushed, 0);
    });
  });
}

test('an index that is changed to self-contained storage loses no subagent whose folder is gone', () => {
  const store = codexStore();
  store.write('archived');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  const index = localIndex(store);
  index.refresh();
  const complete = index.messages();
  store.write('sessions', '.jsonl', { more: [prompt('the thread goes on', 1)] });
  const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
  const changed = localIndex(store, { db: index.db, storage: 'self-contained' });
  changed.refresh(undefined, { incomplete: true });
  assert.deepEqual(changed.messages(), complete, 'the change reads the whole session again, so it waits');
  bringBack();
  changed.refresh();
  changed.refresh();
  assert.equal(news(changed.messages()), 1);
  assert.deepEqual(withoutNews(changed.messages()), complete);
});

test('a longer copy of a subagent takes over in the index while the only file of another one is out of reach', async () => {
  const store = codexStore();
  const other = { id: OTHER_SUBAGENT, parentId: THREAD };
  store.write('sessions');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  store.write('archived', '.jsonl', other);
  const index = localIndex(store);
  index.refresh();
  const complete = index.messages();
  const count = index.session().message_count;
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
    store.write('sessions', '.jsonl', { ...other, more: [prompt('the thread goes on', 1)] });
    for (let pass = 0; pass < 2; pass++) {
      index.refresh(undefined, { incomplete: true });
      assert.deepEqual(withoutNews(index.messages()), complete);
      assert.equal(news(index.messages()), 1);
      assert.equal(index.session().message_count, count);
      await sync();
      assert.deepEqual(messages(), complete);
    }
    assert.equal(index.refresh(undefined, { incomplete: true }), 0);
    bringBack();
    index.refresh();
    index.refresh();
    assert.equal(index.refresh(), 0);
    await sync();
    assert.deepEqual(messages(), index.messages());
    assert.deepEqual(withoutNews(messages()), complete);
  });
});

test('a shorter copy of a thread waits in the index too, because it would replace what the longer one had', async () => {
  const store = codexStore();
  store.write('archived', '.jsonl', { more: [prompt('only in the longer copy', 1), prompt('only in the longer copy', 2)] });
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  store.write('sessions');
  const index = localIndex(store);
  index.refresh();
  const complete = index.messages();
  const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived'));
  const live = store.path('sessions');
  appendFileSync(live, jsonl([prompt('another way to go on', 1)]));
  index.refresh(undefined, { incomplete: true });
  assert.deepEqual(index.messages(), complete);
  bringBack();
  index.refresh();
  assert.deepEqual(index.messages(), complete);
});

test('a subagent comes back to the server after its folder was missing, although its thread was compressed after it was synced', async () => {
  const store = codexStore();
  store.write('sessions', '.jsonl');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    const complete = messages();
    store.write('sessions', '.jsonl.zst');
    unlinkSync(store.path('sessions'));
    await sync();
    const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived', '.jsonl', SUBAGENT));
    await sync({ full: true });
    bringBack();
    await sync();
    assert.deepEqual(messages(), complete);
  });
});

for (const reported of [false, true]) {
  test(`no message of a subagent is lost when its thread was compressed after it was indexed (${reported ? 'changed path reported' : 'full pass'})`, async () => {
    const store = storeWithoutCopies();
    const index = localIndex(store);
    index.refresh();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      // The cursor of the .jsonl file stays and still names the first copy of the subagent.
      store.write('sessions', '.jsonl.zst');
      unlinkSync(store.path('sessions'));
      store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD, more: [prompt('only in the longer copy', 1)] });
      index.refresh();
      const complete = index.messages();
      assert.equal(complete.filter((row) => row.text === 'only in the longer copy').length, 1);
      await sync();
      assert.deepEqual(messages(), complete);
      const bringBack = OUT_OF_REACH['its folder is missing'](store.path('archived', '.jsonl', SUBAGENT));
      try {
        const changedPaths = reported ? [store.path('sessions', '.jsonl', SUBAGENT)] : undefined;
        index.refresh(changedPaths, { incomplete: true });
        assert.deepEqual(index.messages(), complete);
        await sync(reported ? { changedPaths } : { full: true });
        assert.deepEqual(messages(), complete);
      } finally {
        bringBack();
      }
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.deepEqual(index.messages(), complete);
      await sync();
      assert.equal((await sync()).chunksPushed, 0);
      assert.deepEqual(messages(), complete);
    });
  });
}

test('a thread that moved to the other folder goes on there when the folder it came from is gone', async () => {
  const store = storeWithoutCopies();
  const index = localIndex(store);
  index.refresh();
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    for (const id of [THREAD, SUBAGENT]) renameSync(store.path('sessions', '.jsonl', id), store.path('archived', '.jsonl', id));
    renameSync(join(store.rootDir, 'sessions'), join(store.rootDir, 'sessions.away'));
    for (const id of [THREAD, SUBAGENT]) {
      appendFileSync(store.path('archived', '.jsonl', id), jsonl([prompt('after the move', 1)]));
    }
    index.refresh(undefined, { incomplete: true });
    assert.equal(index.refresh(undefined, { incomplete: true }), 0);
    assert.equal(index.messages().filter((row) => row.text === 'after the move').length, 2);
    await sync();
    assert.deepEqual(messages(), index.messages());
  });
});

for (const extension of ['.jsonl', '.jsonl.zst']) {
  test(`sync reads a thread once when the longer copy is ${extension} and has no more messages`, async () => {
    const store = storeWithoutCopies();
    await withServer(store, async ({ sync, messages }) => {
      const provider = createCodexProvider({ rootDir: store.rootDir, homeDir: store.home });
      let threadsRead = 0;
      const providerRegistry = createProviderRegistry([{
        ...provider,
        parse: (unit, ...rest) => {
          if (unit.sessionId) threadsRead++;
          return provider.parse(unit, ...rest);
        },
      }]);
      const readsOf = async (options) => {
        threadsRead = 0;
        assert.equal((await sync({ providerRegistry, ...options })).chunksPushed, 0);
        return threadsRead;
      };
      await sync({ providerRegistry });
      const synced = messages();
      const noMessage = { ...prompt('', 1), payload: { type: 'token_count', info: null, rate_limits: null } };
      store.write('archived', extension, { more: [noMessage] });
      assert.equal(await readsOf(), 1);
      assert.equal(await readsOf(), 0, 'nothing changed, so nothing is read again');
      await readsOf({ changedPaths: [store.path('sessions', '.jsonl', SUBAGENT)] });
      assert.equal(await readsOf(), 0);
      assert.deepEqual(messages(), synced);
    });
  });
}

for (const copy of [null, '.jsonl']) {
  test(`a thread ${copy ? 'with two copies' : 'with one file'} settles after its rollout is compressed while its subagent goes on`, async () => {
    const store = storeWithoutCopies();
    unlinkSync(store.path('sessions'));
    store.write('archived', '.jsonl', { more: [prompt('only in the longer copy', 1)] });
    if (copy) store.write('sessions', copy);
    const index = localIndex(store);
    index.refresh();
    await withServer(store, async ({ sync, messages }) => {
      await sync();
      unlinkSync(store.path('archived'));
      // With a copy, the compressed file is an older backup, so the copy becomes the longer one.
      store.write('archived', '.jsonl.zst', { more: copy ? [] : [prompt('only in the longer copy', 1)] });
      appendFileSync(store.path('sessions', '.jsonl', SUBAGENT), jsonl([prompt('the subagent goes on', 2)]));
      index.refresh();
      assert.equal(index.refresh(), 0);
      assert.equal(index.messages().filter((row) => row.text === 'the subagent goes on').length, 1);
      await sync();
      assert.equal(messages().filter((row) => row.text === 'the subagent goes on').length, 1);
      assert.equal((await sync()).chunksPushed, 0);
    });
  });
}

test('a pass over changed paths goes on with the copies that are left, although nothing reports them', () => {
  const expected = indexedWithoutCopies().messages();
  const store = storeWithoutCopies();
  store.write('archived', '.jsonl.zst');
  store.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  appendFileSync(store.path('archived', '.jsonl', SUBAGENT), jsonl([prompt('only in the longer copy', 1)]));
  const index = localIndex(store);
  index.refresh();
  const changed = [store.path('sessions'), store.path('archived', '.jsonl', SUBAGENT), store.path('archived', '.jsonl.zst', SUBAGENT)];
  unlinkSync(changed[0]);
  unlinkSync(changed[1]);
  store.write('archived', '.jsonl.zst', { id: SUBAGENT, parentId: THREAD });
  index.refresh(changed);
  assert.equal(index.session().jsonl_path, store.path('archived', '.jsonl.zst'));
  const indexed = new Map(index.messages().map((message) => [message.uuid, message]));
  assert.deepEqual(expected.map(({ uuid }) => indexed.get(uuid)), expected);
  assert.equal(index.refresh(), 0);
});

test('the server keeps a subagent when the rollout of its thread is replaced by another file', async () => {
  const expected = indexedWithoutCopies().messages();
  const store = storeWithoutCopies();
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    renameSync(store.path('sessions'), `${store.path('sessions')}.old`);
    store.write('sessions');
    await sync();
    assert.deepEqual(messages(), expected);
    assert.equal((await sync()).chunksPushed, 0);
  });
});

test('the server keeps a subagent when its thread is moved and then gets two copies', async () => {
  const expected = indexedWithoutCopies().messages();
  const store = storeWithoutCopies();
  renameSync(store.path('sessions'), store.path('archived'));
  await withServer(store, async ({ sync, messages }) => {
    await sync();
    renameSync(store.path('archived'), store.path('sessions'));
    await sync();
    unlinkSync(store.path('sessions'));
    store.write('sessions', '.jsonl.zst');
    store.write('archived');
    await sync();
    assert.deepEqual(messages(), expected);
    assert.equal((await sync()).chunksPushed, 0);
  });
});

/**
 * The index that an earlier version built from both copies of a thread: the tree cursor of the
 * archived copy lists the copy in sessions/ as a member, and the session names the copy in
 * sessions/ and has no title.
 */
function indexOfEarlierVersion(layout) {
  const store = storeWithCopies(layout);
  const copies = { sessions: store.path('sessions', layout.sessions), archived: store.path('archived', layout.archived) };
  unlinkSync(copies.sessions);
  const index = localIndex(store);
  index.refresh();
  store.write('sessions', layout.sessions);
  unlinkSync(copies.archived);
  const other = localIndex(store);
  other.refresh();
  store.write('archived', layout.archived);
  const cursorOf = (db, path) => db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor.split(':codex-store-v1:');
  const [cursor, storeSuffix] = cursorOf(index.db, copies.archived);
  const parts = cursor.split(':');
  const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString());
  state.treeMembers = { ...state.treeMembers, [copies.sessions]: cursorOf(other.db, copies.sessions)[0] };
  parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
  index.db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?')
    .run(parts.join(':') + (storeSuffix ? `:codex-store-v1:${storeSuffix}` : ''), copies.archived);
  index.db.prepare('UPDATE sessions SET jsonl_path=?, title=NULL').run(copies.sessions);
  return { store, index };
}

test('an index that an earlier version built from both copies gets the right title on the next refresh', () => {
  const { index } = indexOfEarlierVersion({ sessions: '.jsonl', archived: '.jsonl' });
  index.refresh();
  index.refresh();
  assert.equal(index.session().title, 'First name');
  assert.deepEqual(index.messages(), indexedWithoutCopies().messages());
  assert.equal(index.refresh(), 0);
});

test('an index that an earlier version built from both copies settles after the plain copy is compressed', () => {
  const { store, index } = indexOfEarlierVersion({ sessions: '.jsonl.zst', archived: '.jsonl' });
  unlinkSync(store.path('archived'));
  store.write('archived', '.jsonl.zst');
  index.refresh();
  assert.equal(index.refresh(), 0);
  assert.equal(index.session().title, 'First name');
  assert.deepEqual(index.messages(), indexedWithoutCopies().messages());
});

/** What reading the Codex folder of `store` once gives, as `obelisk trace convert` and `import` do. */
function readFolder(store) {
  const provider = createCodexProvider({ rootDir: join(store.home, 'not-this-one'), homeDir: store.home });
  const records = provider.discoverStandalone(store.rootDir).flatMap((unit) => [...provider.parse(unit, null)]);
  return {
    records: records.map((record) => (record.kind === 'session' ? { ...record, jsonl_path: null } : record)),
    sessions: parseTraceInputSource({ kind: 'path', path: store.rootDir }).envelopes.map(({ session }) => session),
  };
}

for (const layout of LAYOUTS) {
  test(`a folder read once gives the same records as without copies for a thread with ${described(layout)}`, () => {
    const expected = readFolder(storeWithoutCopies());
    const store = storeWithCopies(layout);
    assert.deepEqual(readFolder(store), expected);
    store.write('archived', layout.archived, { id: SUBAGENT, parentId: THREAD });
    assert.deepEqual(readFolder(store), expected, 'with the subagent in both folders as well');
  });

  for (const longer of ['sessions', 'archived']) {
    test(`a folder read once gives every message of the longer copies, in ${longer}, for a thread with ${described(layout)}`, () => {
      const store = codexStore();
      const write = (where, more) => {
        store.write(where, layout[where], { more });
        store.write(where, layout[where], { id: SUBAGENT, parentId: THREAD, more });
      };
      write(longer, [prompt('only in the longer copy', 1)]);
      const expected = readFolder(store);
      assert.equal(expected.records.filter((record) => record.text === 'only in the longer copy').length, 2);
      write(longer === 'sessions' ? 'archived' : 'sessions', []);
      assert.deepEqual(readFolder(store), expected);
    });
  }
}

test('a folder that has only a subagent, in two copies, gives its records once', () => {
  const store = codexStore();
  store.write('sessions', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  const expected = readFolder(store);
  store.write('archived', '.jsonl.zst', { id: SUBAGENT, parentId: THREAD });
  assert.deepEqual(readFolder(store), expected);
});

test('obelisk trace convert and trace import read a thread in a folder once when it has two copies', () => {
  const alone = storeWithoutCopies();
  const copied = storeWithCopies({ sessions: '.jsonl', archived: '.jsonl.zst' });
  copied.write('archived', '.jsonl', { id: SUBAGENT, parentId: THREAD });
  const [expected, actual] = [alone, copied].map(({ rootDir }) => {
    const home = makeTempDir('obelisk-codex-copies-cli-');
    const converted = runCli(['trace', 'convert', rootDir, '--to', 'usf'], { home });
    assert.equal(converted.status, 0, converted.stderr);
    const imported = runCli(['trace', 'import', rootDir], { home });
    assert.equal(imported.status, 0, imported.stderr);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      return { converted: converted.stdout, messages: messagesIn(db), counts: rows(db, 'SELECT message_count FROM sessions') };
    } finally {
      db.close();
    }
  });
  assert.ok(expected.messages.length > 0);
  assert.deepEqual(actual, expected);
});
