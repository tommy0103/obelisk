// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex archives a thread by moving its rollout from sessions/ to archived_sessions/, and
// moves it back to unarchive it. The file stays the same, so the index has to follow it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createProviderIndexPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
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
const MOVES = ['archived', 'sessions', 'archived', 'sessions'];

const LAYOUTS = [
  { name: 'a thread without subagents', moved: [THREAD] },
  { name: 'a thread whose subagent stays in sessions/', subagent: true, moved: [THREAD] },
  { name: 'a thread that moves together with its subagent', subagent: true, moved: [THREAD, SUBAGENT] },
  { name: 'a thread that stays while its subagent moves', subagent: true, moved: [SUBAGENT] },
];

const jsonl = (lines) => lines.map((line) => `${JSON.stringify(line)}\n`).join('');

/** A Codex home with one thread named `First name`, with its rollouts in sessions/. */
function codexStore({ subagent = false } = {}) {
  const home = makeTempDir('obelisk-codex-moves-');
  const rootDir = join(home, '.codex');
  const dirs = { sessions: join(rootDir, 'sessions', '2026', '07', '01'), archived: join(rootDir, 'archived_sessions') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const path = (where, id = THREAD) => join(dirs[where], `rollout-2026-07-01T10-00-00-${id}.jsonl`);
  const write = (id, source) => {
    const [meta, ...rest] = ROLLOUT;
    writeFileSync(path('sessions', id), jsonl([{ ...meta, payload: { ...meta.payload, id, ...source } }, ...rest]));
  };
  write(THREAD);
  if (subagent) write(SUBAGENT, { source: { subagent: { thread_spawn: { parent_thread_id: THREAD, agent_role: 'worker' } } } });
  writeFileSync(join(rootDir, 'session_index.jsonl'), jsonl([
    { id: THREAD, thread_name: 'First name', updated_at: '2026-07-01T12:00:00Z' },
  ]));
  let prompts = 0;
  return {
    home,
    rootDir,
    path,
    /** Move the rollouts of `ids` to `where` and return the paths that changed. */
    move(where, ids = [THREAD]) {
      const from = where === 'archived' ? 'sessions' : 'archived';
      return ids.flatMap((id) => {
        renameSync(path(from, id), path(where, id));
        return [path(from, id), path(where, id)];
      });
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

function localIndex(store) {
  const path = join(makeTempDir('obelisk-codex-moves-db-'), 'obelisk.sqlite');
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const registry = createProviderRegistry([createCodexProvider({ rootDir: store.rootDir, homeDir: store.home })]);
  return {
    db,
    /** One refresh. Returns how many units it had to index. */
    refresh(changedPaths) {
      const plan = createProviderIndexPlan(db, registry, { changedPaths });
      assert.deepEqual(plan.inventoryIssues, []);
      db.exec('BEGIN');
      indexProviderPlanStrict({ db, plan });
      db.exec('COMMIT');
      return plan.items.length;
    },
    session: () => ({ ...db.prepare('SELECT title, message_count, jsonl_path FROM sessions').get() }),
    messages: () => db.prepare('SELECT * FROM messages ORDER BY uuid').all().map((row) => ({ ...row })),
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

test('remote sync follows a moved rollout and does not read it again on the next sync', async () => {
  const store = codexStore({ subagent: true });
  const srv = await startObeliskServer({
    dataDir: join(makeTempDir('obelisk-codex-moves-srv-'), '.obelisk'), host: '127.0.0.1', port: 0, localWatch: false,
  });
  try {
    const dataDir = join(store.home, '.obelisk');
    const target = { source: 'file', url: srv.baseUrl, authMode: 'private', token: srv.issuedToken, autostart: false };
    await registerRemoteMachine({ target, dataDir });
    const sync = () => runRemoteSyncOnce({ target, dataDir, homeDir: store.home });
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
  } finally {
    await srv.close();
  }
});
