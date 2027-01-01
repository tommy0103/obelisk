// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex keeps thread names in `session_index.jsonl`, beside the rollouts. A rename while
// nothing watches that file leaves every rollout as it was, and no changed path reports it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { createProviderIndexPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const ROLLOUT = readFileSync(
  new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8',
).trimEnd().split('\n').map((line) => JSON.parse(line));

const RENAMED = '019ed000-0000-7000-8000-000000000701';
const RENAMED_CHILD = '019ed000-0000-7000-8000-000000000702';
const OTHER = '019ed000-0000-7000-8000-000000000703';
const OTHER_CHILD = '019ed000-0000-7000-8000-000000000704';

/** A Codex store in a temporary home, and the index that ordinary passes keep of it. */
function indexedStore(t, { compressed }) {
  const home = makeTempDir('obelisk-codex-rename-');
  const rootDir = join(home, '.codex');
  const rolloutDir = join(rootDir, 'sessions', '2026', '07', '01');
  mkdirSync(rolloutDir, { recursive: true });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SCHEMA);
  const registry = createProviderRegistry([createCodexProvider({ rootDir, homeDir: home, cwd: home })]);
  const archivedDir = join(rootDir, 'archived_sessions');
  mkdirSync(archivedDir);
  const rolloutPath = (id, { archived = false, compressed: zst = compressed } = {}) => (
    join(archived ? archivedDir : rolloutDir, `rollout-2026-07-01T10-00-00-${id}.jsonl${zst ? '.zst' : ''}`)
  );
  return {
    db,
    rolloutPath,
    writeRollout(id, { parentId, events = [], ...place } = {}) {
      const [meta, ...rest] = ROLLOUT;
      const payload = {
        ...meta.payload,
        id,
        ...(parentId ? { source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } } } : {}),
      };
      const text = `${[{ ...meta, payload }, ...rest, ...events].map((line) => JSON.stringify(line)).join('\n')}\n`;
      const path = rolloutPath(id, place);
      writeFileSync(path, path.endsWith('.zst') ? zstdCompressSync(Buffer.from(text)) : text);
    },
    nameThreads: (names) => writeFileSync(join(rootDir, 'session_index.jsonl'), Object.entries(names).map(
      ([id, name]) => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-07-01T12:00:00Z' })}\n`,
    ).join('')),
    /** Index without changed paths, and give the units that this pass found. */
    ordinaryPass(options) {
      const plan = createProviderIndexPlan(db, registry, options);
      indexProviderPlanStrict({ db, plan });
      return plan.items.map(({ unit }) => unit);
    },
    titles: () => Object.fromEntries(db.prepare('SELECT id, title FROM sessions').all()
      .map(({ id, title }) => [id.slice('codex:'.length), title])),
  };
}

for (const compressed of [false, true]) {
  const root = compressed ? 'compressed' : 'plain';

  test(`an ordinary pass finds a renamed Codex thread and refreshes its title alone: ${root} root`, (t) => {
    const store = indexedStore(t, { compressed });
    store.writeRollout(RENAMED);
    store.writeRollout(RENAMED_CHILD, { parentId: RENAMED });
    store.writeRollout(OTHER);
    store.writeRollout(OTHER_CHILD, { parentId: OTHER });
    store.nameThreads({ [RENAMED]: 'First name', [OTHER]: 'Other name' });
    store.ordinaryPass();
    const rows = () => ({
      sessions: store.db.prepare('SELECT * FROM sessions ORDER BY id').all().map((row) => ({ ...row })),
      messages: store.db.prepare('SELECT * FROM messages ORDER BY uuid').all().map((row) => ({ ...row })),
      cursors: store.db.prepare('SELECT jsonl_path, cursor FROM index_state ORDER BY jsonl_path').all().map((row) => ({ ...row })),
    });
    const before = rows();
    assert.deepEqual(store.titles(), { [RENAMED]: 'First name', [OTHER]: 'Other name' });
    assert.ok(before.messages.some((row) => row.agent_id === `codex:${RENAMED_CHILD}`));

    store.nameThreads({ [RENAMED]: 'Second name', [OTHER]: 'Other name' });
    const units = store.ordinaryPass();
    assert.deepEqual(units.map(({ key, meta }) => [key, meta.metadataOnly]), [[store.rolloutPath(RENAMED), true]]);
    assert.deepEqual(rows(), {
      ...before,
      sessions: before.sessions.map((row) => (row.id === `codex:${RENAMED}` ? { ...row, title: 'Second name' } : row)),
    });

    assert.deepEqual(store.ordinaryPass(), [], 'the new title is not found again');
  });

  test(`an ordinary pass leaves a Codex thread whose rollout has its own title: ${root} root`, (t) => {
    const store = indexedStore(t, { compressed });
    store.writeRollout(RENAMED, {
      events: [{
        type: 'event_msg', timestamp: '2026-07-01T11:00:00Z',
        payload: { type: 'thread_name_updated', thread_name: 'Name in the rollout' },
      }],
    });
    store.nameThreads({ [RENAMED]: 'Name in the index' });
    store.ordinaryPass();
    assert.deepEqual(store.titles(), { [RENAMED]: 'Name in the rollout' });
    assert.deepEqual(store.ordinaryPass(), []);
  });
}

for (const compressed of [false, true]) {
  const root = compressed ? 'compressed' : 'plain';

  test(`a rename in self-contained mode keeps every message of a thread that is still stored as external: ${root} root`, (t) => {
    const store = indexedStore(t, { compressed });
    store.writeRollout(RENAMED);
    store.writeRollout(RENAMED_CHILD, { parentId: RENAMED });
    store.nameThreads({ [RENAMED]: 'First name' });
    store.ordinaryPass();
    const messages = () => store.db.prepare('SELECT agent_id, uuid, role, text FROM messages ORDER BY uuid').all()
      .map((row) => ({ ...row }));
    const before = messages();
    assert.ok(before.some((row) => row.agent_id === `codex:${RENAMED_CHILD}`));

    store.nameThreads({ [RENAMED]: 'Second name' });
    store.ordinaryPass({ sessionStorageMode: 'self-contained' });
    assert.deepEqual(store.titles(), { [RENAMED]: 'Second name' });
    assert.deepEqual(messages(), before);
    assert.deepEqual(store.ordinaryPass({ sessionStorageMode: 'self-contained' }), []);

    // The next turn changes the storage of the whole thread, and nothing is lost there either.
    store.writeRollout(RENAMED, {
      events: [{
        type: 'event_msg', timestamp: '2026-07-01T12:30:00Z',
        payload: { type: 'user_message', message: 'One more turn' },
      }],
    });
    store.ordinaryPass({ sessionStorageMode: 'self-contained' });
    assert.deepEqual(store.titles(), { [RENAMED]: 'Second name' });
    assert.equal(messages().filter((row) => row.agent_id !== null).length, before.filter((row) => row.agent_id !== null).length);
    assert.equal(messages().filter((row) => row.text === 'One more turn').length, 1);
  });
}

test('an ordinary pass ignores a name in session_index.jsonl that is not text', (t) => {
  const store = indexedStore(t, { compressed: false });
  store.writeRollout(RENAMED);
  store.nameThreads({ [RENAMED]: 'First name' });
  store.ordinaryPass();
  for (const name of [true, 5, { text: 'Second name' }]) {
    store.nameThreads({ [RENAMED]: name });
    assert.deepEqual(store.ordinaryPass(), []);
  }
  assert.deepEqual(store.titles(), { [RENAMED]: 'First name' });
});

// The cursor of such a thread can be stored with the copy that its session row does not name.
for (const [live, archived] of [[false, false], [false, true], [true, false], [true, true]]) {
  const layout = `${live ? 'compressed' : 'plain'} copy in sessions, ${archived ? 'compressed' : 'plain'} copy in archived_sessions`;

  test(`ordinary passes settle when a named thread has two copies: ${layout}`, (t) => {
    const store = indexedStore(t, { compressed: live });
    store.writeRollout(RENAMED);
    store.writeRollout(RENAMED, { archived: true, compressed: archived });
    store.nameThreads({ [RENAMED]: 'First name' });
    store.ordinaryPass();
    store.ordinaryPass();
    assert.deepEqual(store.ordinaryPass(), []);

    store.nameThreads({ [RENAMED]: 'Second name' });
    store.ordinaryPass();
    store.ordinaryPass();
    assert.deepEqual(store.ordinaryPass(), []);
  });
}
