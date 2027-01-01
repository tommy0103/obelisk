// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex keeps thread names in `session_index.jsonl`, beside the rollouts. A change there
// gives remote sync units that have only the session row, never the whole session.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { makeTempDir } from './temp-dirs.mjs';

const ROLLOUT = readFileSync(
  new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8',
).trimEnd().split('\n').map((line) => JSON.parse(line));

const RENAMED = '019ed000-0000-7000-8000-000000000701';
const RENAMED_CHILD = '019ed000-0000-7000-8000-000000000702';
const OTHER = '019ed000-0000-7000-8000-000000000703';
const OTHER_CHILD = '019ed000-0000-7000-8000-000000000704';

/** Run `body` with a server and a client whose Codex store has two threads, each with a subagent. */
async function withSyncedThreads({ compressed }, body) {
  const serverDataDir = join(makeTempDir('obelisk-rename-srv-'), '.obelisk');
  const srv = await startObeliskServer({ dataDir: serverDataDir, host: '127.0.0.1', port: 0, localWatch: false });
  try {
    const home = makeTempDir('obelisk-rename-client-');
    const dataDir = join(home, '.obelisk');
    const codexDir = join(home, '.codex');
    const rolloutDir = join(codexDir, 'sessions', '2026', '07', '01');
    mkdirSync(rolloutDir, { recursive: true });
    const extension = compressed ? '.jsonl.zst' : '.jsonl';
    const rolloutPath = (id) => join(rolloutDir, `rollout-2026-07-01T10-00-00-${id}${extension}`);
    const writeRollout = (id, parentId) => {
      const [meta, ...rest] = ROLLOUT;
      const payload = {
        ...meta.payload,
        id,
        ...(parentId ? { source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } } } : {}),
      };
      const text = `${[{ ...meta, payload }, ...rest].map((line) => JSON.stringify(line)).join('\n')}\n`;
      writeFileSync(rolloutPath(id), compressed ? zstdCompressSync(Buffer.from(text)) : text);
    };
    writeRollout(RENAMED);
    writeRollout(RENAMED_CHILD, RENAMED);
    writeRollout(OTHER);
    writeRollout(OTHER_CHILD, OTHER);

    const sessionIndex = join(codexDir, 'session_index.jsonl');
    const nameThreads = (names) => writeFileSync(sessionIndex, Object.entries(names).map(
      ([id, name]) => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-07-01T12:00:00Z' })}\n`,
    ).join(''));
    nameThreads({ [RENAMED]: 'First name', [OTHER]: 'Other name' });

    const target = { source: 'file', url: srv.baseUrl, authMode: 'private', token: srv.issuedToken, autostart: false };
    const { identity } = await registerRemoteMachine({ target, dataDir });
    const sync = (options = {}) => runRemoteSyncOnce({ target, dataDir, homeDir: home, ...options });
    const onServer = (read) => {
      const db = new DatabaseSync(join(serverDataDir, 'obelisk.sqlite'), { readOnly: true });
      try {
        return read(db);
      } finally {
        db.close();
      }
    };

    await sync();
    await body({
      sessionIndex,
      rolloutPath,
      sync,
      updateSyncState: (statement) => {
        const db = new DatabaseSync(join(dataDir, 'sync-state.sqlite'));
        try {
          db.exec(statement);
        } finally {
          db.close();
        }
      },
      rename: (name) => nameThreads({ [RENAMED]: name, [OTHER]: 'Other name' }),
      /** The session row of each thread on the server. */
      threads: () => onServer((db) => Object.fromEntries(
        db.prepare('SELECT * FROM sessions').all()
          .map((row) => [row.id.slice(`${identity.machine_id}@codex:`.length), { ...row }]),
      )),
      /** Every message on the server, with the thread that wrote it. */
      messages: () => onServer((db) => db.prepare(
        'SELECT session_id, agent_id, uuid, role, text FROM messages ORDER BY session_id, agent_id, uuid',
      ).all().map((row) => ({ ...row }))),
    });
  } finally {
    await srv.close();
  }
}

const titles = (threads) => Object.fromEntries(Object.entries(threads).map(([id, row]) => [id, row.title]));

for (const compressed of [false, true]) {
  const root = compressed ? 'compressed' : 'plain';

  test(`after a Codex thread is renamed, one sync gives the server the new title and keeps every root and subagent message: ${root} root`, async () => {
    await withSyncedThreads({ compressed }, async ({ sessionIndex, sync, rename, threads, messages }) => {
      const before = messages();
      for (const thread of [RENAMED_CHILD, OTHER_CHILD]) {
        assert.ok(before.some((row) => row.agent_id?.endsWith(`codex:${thread}`)), 'the first sync sent each subagent');
      }
      assert.ok(before.some((row) => row.agent_id === null), 'the first sync sent the roots');
      const threadsBefore = threads();
      assert.deepEqual(titles(threadsBefore), { [RENAMED]: 'First name', [OTHER]: 'Other name' });

      rename('Second name');
      const stats = await sync({ changedPaths: [sessionIndex] });
      assert.deepEqual(threads(), {
        ...threadsBefore,
        [RENAMED]: { ...threadsBefore[RENAMED], title: 'Second name' },
      });
      assert.deepEqual(messages(), before);
      assert.equal(stats.chunksPushed, 1, 'threads that kept their name are not sent again');

      assert.equal((await sync()).chunksPushed, 0, 'nothing is left to send');
      assert.deepEqual(messages(), before);
    });
  });
}

for (const compressed of [false, true]) {
  const root = compressed ? 'compressed' : 'plain';

  test(`a rename that no changed path reported reaches the server with the next ordinary sync: ${root} root`, async () => {
    await withSyncedThreads({ compressed }, async ({ sync, rename, threads, messages }) => {
      const before = messages();
      rename('Second name');
      assert.equal((await sync()).chunksPushed, 1);
      assert.deepEqual(titles(threads()), { [RENAMED]: 'Second name', [OTHER]: 'Other name' });
      assert.deepEqual(messages(), before);

      assert.equal((await sync()).chunksPushed, 0, 'nothing is left to send');
    });
  });
}

test('a new title reaches the server when the rollout changed in the same batch but has no new turn', async () => {
  await withSyncedThreads({ compressed: false }, async ({ sessionIndex, rolloutPath, sync, rename, threads, messages }) => {
    const before = messages();
    rename('Second name');
    utimesSync(rolloutPath(RENAMED), new Date(), new Date());
    await sync({ changedPaths: [sessionIndex, rolloutPath(RENAMED)] });
    assert.deepEqual(titles(threads()), { [RENAMED]: 'Second name', [OTHER]: 'Other name' });
    assert.deepEqual(messages(), before);
  });
});

test('a rename loses nothing when the server has other turns than this machine last sent, and the next sync brings the title', async () => {
  await withSyncedThreads({ compressed: true }, async ({ sessionIndex, updateSyncState, sync, rename, threads, messages }) => {
    const before = messages();
    updateSyncState(`UPDATE synced_sessions SET head_id = 'h_other' WHERE session_id = 'codex:${RENAMED}'`);
    rename('Second name');
    await sync({ changedPaths: [sessionIndex] });
    assert.deepEqual(messages(), before);

    await sync();
    assert.deepEqual(titles(threads()), { [RENAMED]: 'Second name', [OTHER]: 'Other name' });
    assert.deepEqual(messages(), before);
  });
});

test('a rename reaches the server when an older client, which did not record titles, synced the thread', async () => {
  await withSyncedThreads({ compressed: false }, async ({ sessionIndex, updateSyncState, sync, rename, threads, messages }) => {
    const before = messages();
    updateSyncState('ALTER TABLE synced_sessions DROP COLUMN title');
    rename('Second name');
    await sync({ changedPaths: [sessionIndex] });
    assert.deepEqual(titles(threads()), { [RENAMED]: 'Second name', [OTHER]: 'Other name' });
    assert.deepEqual(messages(), before);

    rename('Third name');
    assert.equal((await sync({ changedPaths: [sessionIndex] })).chunksPushed, 1);
    assert.equal(titles(threads())[RENAMED], 'Third name');
  });
});
