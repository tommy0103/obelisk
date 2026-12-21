// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { antigravityCliSessionId, antigravitySessionId } from '../packages/core/src/providers/antigravity.ts';
import { codexhostAntigravitySessionId } from '../packages/core/src/providers/codexhost-antigravity.ts';
import { hermesSessionId } from '../packages/core/src/providers/hermes.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { piFamilySessionId } from '../packages/core/src/providers/pi.ts';
import { canonicalDeepseekTreeSessionId, deepseekProjectScope } from '../packages/core/src/providers/deepseek-identity.ts';
import { codexDbId } from '../packages/core/src/parsing.ts';
import { namespacedSessionId as kimiSessionId } from '../packages/core/src/providers/kimi.ts';
import { kiroSessionId } from '../packages/core/src/providers/kiro.ts';
import { copilotSessionId } from '../packages/core/src/providers/copilot.ts';
import { canonicalSessionId as zcodeSessionId } from '../packages/core/src/providers/zcode.ts';
import { opencodeSessionId } from '../packages/core/src/providers/opencode-identity.ts';
import { devinSessionId } from '../packages/core/src/providers/devin.ts';
import { minimaxSessionId } from '../packages/core/src/providers/minimax.ts';
import { createQueryApi, createAttuneApi, messagesFtsJoinOn } from '../packages/core/src/query.ts';
import { resolveInvokingSessionId } from '../packages/core/src/core.ts';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function memoryDb({ projectPath = '/tmp/quiet-zero-test' } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertSession.run('sid-1', 'Older quiet-zero session', 'quiet-zero', projectPath, '2026-06-09T10:00:00Z', '2026-06-09T11:00:00Z', 'main', 12);
  insertSession.run('sid-2', 'Memory layer session', 'quiet-zero', projectPath, '2026-06-10T10:00:00Z', '2026-06-10T11:00:00Z', 'codex/memory-layer', 23);
  insertSession.run('sid-3', 'Other project session', 'other-project', '/tmp/other-project', '2026-06-11T10:00:00Z', '2026-06-11T11:00:00Z', 'main', 5);
  const insert = db.prepare(`
    INSERT INTO memories (id, session_id, project, path, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insert.run('mem-1', 'sid-1', 'quiet-zero', '.obelisk/memories/parallel-agents.md', 'Decision: use parallel agents for independent review facets.', '2026-06-09T12:00:00Z');
  insert.run('mem-2', 'sid-2', 'quiet-zero', '.obelisk/memories/sqlite-memory.md', 'Decision: store markdown memory records in SQLite.', '2026-06-10T12:00:00Z');
  insert.run('mem-3', 'sid-3', 'other-project', '.obelisk/memories/parallel-agents.md', 'Other project note about parallel agents.', '2026-06-11T12:00:00Z');
  db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
  return db;
}

function searchDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT, started_at TEXT,
      source TEXT DEFAULT 'claude'
    );
    CREATE TABLE messages (
      uuid TEXT PRIMARY KEY, session_id TEXT, text TEXT, role TEXT,
      timestamp TEXT, model TEXT, cwd TEXT, content_type TEXT,
      is_meta INTEGER DEFAULT 0, visibility TEXT DEFAULT 'visible',
      source TEXT DEFAULT 'claude'
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      uuid UNINDEXED, session_id UNINDEXED, text,
      content=messages, content_rowid=rowid
    );
    CREATE INDEX idx_messages_ts ON messages(session_id, timestamp);
  `);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('sid-search', 'Search session', 'quiet-zero', '/tmp/quiet-zero', '2026-06-10T10:00:00Z');
  const insert = db.prepare(`
    INSERT INTO messages (uuid, session_id, text, role, timestamp, model, cwd, content_type, is_meta, visibility)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insert.run('msg-meta', 'sid-search', 'needle injected caveat', 'user', '2026-06-10T10:00:30Z', null, '/tmp/quiet-zero', 'text', 1, 'visible');
  insert.run('msg-text', 'sid-search', 'needle visible reply', 'assistant', '2026-06-10T10:01:00Z', 'claude-opus', '/tmp/quiet-zero', 'text', 0, 'visible');
  insert.run('msg-meta-near', 'sid-search', '<command-name>/exit</command-name>', 'user', '2026-06-10T10:01:30Z', null, '/tmp/quiet-zero', 'text', 1, 'visible');
  insert.run('msg-thinking', 'sid-search', 'nearby reasoning trace', 'assistant', '2026-06-10T10:02:00Z', 'claude-opus', '/tmp/quiet-zero', 'thinking', 0, 'visible');
  insert.run('msg-inactive', 'sid-search', 'needle superseded experiment', 'assistant', '2026-06-10T10:02:30Z', 'claude-opus', '/tmp/quiet-zero', 'text', 0, 'inactive');
  insert.run('msg-inactive-meta', 'sid-search', 'needle superseded injected', 'user', '2026-06-10T10:02:40Z', null, '/tmp/quiet-zero', 'text', 1, 'inactive');
  insert.run('msg-hidden', 'sid-search', 'needle abandoned branch', 'assistant', '2026-06-10T10:03:00Z', 'claude-opus', '/tmp/quiet-zero', 'text', 0, 'hidden');
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  return db;
}

function guardMessageReads(db, maxReads = 10) {
  let messageReads = 0;
  return new Proxy(db, {
    get(target, property) {
      if (property !== 'prepare') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        const statement = target.prepare(sql);
        if (sql !== 'SELECT * FROM messages WHERE uuid=?') return statement;
        return new Proxy(statement, {
          get(statementTarget, statementProperty) {
            if (statementProperty !== 'get') {
              return Reflect.get(statementTarget, statementProperty, statementTarget);
            }
            return (...bindings) => {
              messageReads++;
              if (messageReads > maxReads) throw new Error('parent traversal did not stop');
              return statementTarget.get(...bindings);
            };
          },
        });
      };
    },
  });
}

function parentChainDb(sessionId, title, messages) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run(sessionId, title, 'pi');
  const insert = db.prepare(`
    INSERT INTO messages (uuid,session_id,type,parent_uuid,role,text,visibility,source)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  for (const [uuid, parentUuid] of messages) {
    insert.run(uuid, sessionId, 'user', parentUuid, 'user', uuid, 'visible', 'pi');
  }
  return db;
}

test('list helpers reject negative limits instead of returning unbounded results', () => {
  const db = memoryDb();
  const api = createQueryApi(db);
  const calls = [
    ['search() limit', -1, () => api.search('memory', { limit: -1 })],
    ['search() limit', -5, () => api.search('memory', { limit: -5 })],
    ['subagents() limit', -1, () => api.subagents({ limit: -1 })],
    ['workflows() limit', -1, () => api.workflows({ limit: -1 })],
    ['fileHistory() limit', -1, () => api.fileHistory('/tmp/file.ts', { limit: -1 })],
    ['failures() limit', -1, () => api.failures({ limit: -1 })],
    ['sessions() limit', -1, () => api.sessions({ limit: -1 })],
    ['sessions() limit', -1, () => api.recent(-1)],
    ['summaries() limit', -1, () => api.summaries({ limit: -1 })],
    ['overview() limit', -1, () => api.overview({ limit: -1 })],
    ['overview() projectLimit', -1, () => api.overview({ projectLimit: -1 })],
    ['overview() memoryLimit', -1, () => api.overview({ memoryLimit: -1 })],
    ['raw() limit', -1, () => api.raw('missing', { limit: -1 })],
    ['raw() offset', -1, () => api.raw('missing', { offset: -1 })],
    ['memories() limit', -1, () => api.memories({ limit: -1 })],
  ];

  for (const [label, value, call] of calls) {
    assert.throws(call, { name: 'RangeError', message: `${label} must be non-negative (got ${value})` });
  }
  assert.deepEqual(api.search('memory', { limit: 0 }), []);
  assert.deepEqual(api.sessions({ limit: 0 }), []);
  db.close();
});

test('search falls back to safe tokenization for FTS-special input instead of throwing', () => {
  const db = searchDb();
  const api = createQueryApi(db);

  // 'needle-reply' is FTS5 operator syntax (a hyphen). Raw MATCH would throw;
  // search() must fall back to safe per-token quoting ("needle" "reply") and
  // still find the message that contains both tokens.
  const rows = api.search('needle-reply', { limit: 5 });

  assert.deepEqual(rows.map(r => r.message.uuid), ['msg-text']);
  db.close();
});

test('search broadens only an empty query when the OR fallback is explicitly enabled', () => {
  const db = searchDb();
  const api = createQueryApi(db);

  assert.deepEqual(api.search('needle absent', { limit: 10 }), []);
  assert.deepEqual(
    api.search('needle absent', { fallback: 'or', limit: 10 }).map(row => row.message.uuid),
    ['msg-text'],
  );
  assert.deepEqual(
    new Set(api.search('needle absent', { fallback: 'or', includeInactive: true, limit: 10 }).map(row => row.message.uuid)),
    new Set(['msg-text', 'msg-inactive']),
    'the relaxed retry preserves visibility filtering',
  );
  assert.deepEqual(
    api.search('needle reply', { fallback: 'or', limit: 10 }).map(row => row.message.uuid),
    ['msg-text'],
    'a non-empty primary result is not broadened',
  );
  db.close();
});

test('OR fallback retains scope, source, time, cwd and limit filters', () => {
  const db = searchDb();
  const api = createQueryApi(db);
  const opts = { fallback: 'or', limit: 10 };
  for (const scope of [
    { sessionId: 'missing-session' }, { project: 'missing-project' },
    { source: 'codex' }, { cwd: '/other/project' },
    { after: '2026-06-11T00:00:00Z' }, { before: '2026-06-09T00:00:00Z' },
  ]) {
    assert.deepEqual(api.search('needle absent', { ...opts, ...scope }), [], JSON.stringify(scope));
  }
  const scoped = { ...opts, sessionId: 'sid-search', project: 'quiet-zero',
    source: 'claude', cwd: '/tmp/quiet-zero',
    after: '2026-06-10T10:00:00Z', before: '2026-06-10T10:03:00Z' };
  assert.deepEqual(api.search('needle absent', scoped).map(r => r.message.uuid), ['msg-text']);
  assert.equal(api.search('needle absent', { ...scoped, includeMeta: true }).length, 2);
  assert.equal(api.search('needle absent', { ...scoped, includeMeta: true, limit: 1 }).length, 1);
  assert.deepEqual(api.search('needle absent', { ...scoped, limit: 0 }), []);
  assert.deepEqual(api.search('---', opts), []);
  db.close();
});

test('search exposes content_type on hits and temporal context', () => {
  const db = searchDb();
  const api = createQueryApi(db);

  const rows = api.search('needle', { limit: 1 });

  assert.equal(rows[0].message.uuid, 'msg-text');
  assert.equal(rows[0].message.content_type, 'text');
  assert.equal(rows[0].message.is_meta, 0);
  assert.equal(rows[0].context[0].uuid, 'msg-thinking');
  assert.equal(rows[0].context[0].content_type, 'thinking');
  assert.equal(rows[0].context[0].is_meta, 0);
  db.close();
});

test('search can return scoped snippets without automatic neighbor context', () => {
  const db = searchDb();
  const api = createQueryApi(db);
  const compact = api.search('needle', {
    projectPath: '/tmp/quiet-zero', limit: 5, snippetTokens: 1, contextLimit: 0,
  });
  assert.deepEqual(compact.map(row => row.message.uuid), ['msg-text']);
  assert.deepEqual(compact[0].context, []);
  assert.match(compact[0].message.text, /needle/u);
  assert.equal(compact[0].message.textLength, 'needle visible reply'.length);
  assert.equal(compact[0].message.isSnippet, true);
  assert.deepEqual(api.search('needle', { projectPath: '/tmp/other' }), []);
  assert.equal(api.search('needle', { contextLimit: 1 })[0].context.length, 1);
  assert.equal(api.search('needle', { limit: 1 })[0].message.isSnippet, undefined);
  for (const opts of [{ contextLimit: -1 }, { contextLimit: 7 }, { snippetTokens: 0 }, { snippetTokens: 65 }]) {
    assert.throws(() => api.search('needle', opts), RangeError);
  }
  db.close();
});

test('search temporal context preserves null and duplicate-timestamp neighbors', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare("INSERT INTO sessions (id, title) VALUES ('sid-neighbors', 'Neighbors')").run();
  const insert = db.prepare(`
    INSERT INTO messages (uuid, session_id, role, text, timestamp, is_meta, visibility)
    VALUES (?, 'sid-neighbors', 'assistant', ?, ?, ?, ?)
  `);
  insert.run('hit', 'temporal-neighbor-needle', '2026-06-10T10:00:05.000Z', 0, 'visible');
  insert.run('null-visible', 'context', null, 0, 'visible');
  insert.run('equal-a', 'context', '2026-06-10T10:00:05.000Z', 0, 'visible');
  insert.run('equal-meta', 'context', '2026-06-10T10:00:05.000Z', 1, 'visible');
  insert.run('equal-b', 'context', '2026-06-10T10:00:05.000Z', 0, 'visible');
  insert.run('before-1', 'context', '2026-06-10T10:00:04.000Z', 0, 'visible');
  insert.run('after-1', 'context', '2026-06-10T10:00:06.000Z', 0, 'visible');
  insert.run('before-2-inactive', 'context', '2026-06-10T10:00:03.000Z', 0, 'inactive');
  insert.run('after-2', 'context', '2026-06-10T10:00:07.000Z', 0, 'visible');
  insert.run('hidden', 'context', '2026-06-10T10:00:05.500Z', 0, 'hidden');
  insert.run('before-3', 'context', '2026-06-10T10:00:02.000Z', 0, 'visible');
  insert.run('after-3', 'context', '2026-06-10T10:00:08.000Z', 0, 'visible');
  insert.run('null-hit', 'null-temporal-needle', null, 0, 'visible');

  const api = createQueryApi(db);
  const contextIds = api.search('temporal-neighbor-needle', { limit: 1 })[0]
    .context.map(row => row.uuid);

  assert.deepEqual(contextIds, [
    'null-visible', 'null-hit', 'before-1', 'equal-a', 'equal-b', 'after-1',
  ]);

  assert.deepEqual(
    api.search('null-temporal-needle', { limit: 1 })[0]
      .context.map(row => row.uuid),
    ['null-visible', 'before-1', 'hit', 'equal-a', 'equal-b', 'after-1'],
  );
  db.close();
});

test('search and thread omit meta messages by default and expose them on request', () => {
  const db = searchDb();
  const api = createQueryApi(db);

  assert.deepEqual(api.search('injected', { limit: 5 }), []);

  const withMeta = api.search('injected', { includeMeta: true, limit: 5 });
  assert.equal(withMeta[0].message.uuid, 'msg-meta');
  assert.equal(withMeta[0].message.is_meta, 1);
  assert.deepEqual(api.search('abandoned', { includeMeta: true, limit: 5 }), []);

  assert.deepEqual(api.thread('sid-search').map(m => m.uuid), ['msg-text', 'msg-thinking']);
  assert.deepEqual(
    api.thread('sid-search', { includeMeta: true }).map(m => m.uuid),
    ['msg-meta', 'msg-text', 'msg-meta-near', 'msg-thinking'],
  );
  assert.deepEqual(
    api.thread('sid-search', { includeInactive: true }).map(m => [m.uuid, m.visibility]),
    [
      ['msg-text', 'visible'],
      ['msg-thinking', 'visible'],
      ['msg-inactive', 'inactive'],
    ],
  );

  db.close();
});

test('inactive search is opt-in, orthogonal to meta filtering, and always labeled', () => {
  const db = searchDb();
  const api = createQueryApi(db);

  assert.deepEqual(api.search('superseded', { limit: 5 }), []);
  const inactive = api.search('superseded', { includeInactive: true, limit: 5 });
  assert.deepEqual(inactive.map(row => [row.message.uuid, row.message.visibility]), [
    ['msg-inactive', 'inactive'],
  ]);
  assert.equal(
    inactive[0].context.every(row => row.visibility === 'visible' || row.visibility === 'inactive'),
    true,
  );

  const withMeta = api.search('superseded', {
    includeInactive: true,
    includeMeta: true,
    limit: 5,
  });
  assert.deepEqual(
    withMeta.map(row => [row.message.uuid, row.message.visibility]).sort(),
    [
      ['msg-inactive', 'inactive'],
      ['msg-inactive-meta', 'inactive'],
    ],
  );
  assert.deepEqual(api.search('abandoned', { includeInactive: true, includeMeta: true }), []);
  db.close();
});

test('context and trace reject hidden targets and omit hidden ancestors', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run('sid-chain', 'Visibility chain', 'pi');
  const insert = db.prepare(`
    INSERT INTO messages (
      uuid,session_id,type,parent_uuid,role,text,timestamp,visibility,source
    ) VALUES (?,?,?,?,?,?,?,?,?)
  `);
  insert.run('visible-root', 'sid-chain', 'user', null, 'user', 'root', '2026-08-02T10:00:00Z', 'visible', 'pi');
  insert.run('hidden-parent', 'sid-chain', 'assistant', 'visible-root', 'assistant', 'secret', '2026-08-02T10:00:01Z', 'hidden', 'pi');
  insert.run('visible-child', 'sid-chain', 'user', 'hidden-parent', 'user', 'continue', '2026-08-02T10:00:02Z', 'visible', 'pi');
  insert.run('inactive-child', 'sid-chain', 'assistant', 'visible-root', 'assistant', 'superseded', '2026-08-02T10:00:03Z', 'inactive', 'pi');

  const api = createQueryApi(db);
  assert.equal(api.context('hidden-parent'), null);
  assert.equal(api.context('hidden-parent', { includeInactive: true }), null);
  assert.deepEqual(api.trace('hidden-parent'), []);
  assert.deepEqual(api.trace('hidden-parent', { includeInactive: true }), []);
  assert.equal(api.context('inactive-child'), null);
  assert.deepEqual(api.trace('inactive-child'), []);
  assert.deepEqual(
    api.context('inactive-child', { includeInactive: true }).parentChain
      .map(message => [message.uuid, message.visibility]),
    [['visible-root', 'visible']],
  );
  assert.deepEqual(
    api.trace('inactive-child', { includeInactive: true })
      .map(message => [message.uuid, message.visibility]),
    [
      ['visible-root', 'visible'],
      ['inactive-child', 'inactive'],
    ],
  );
  assert.deepEqual(
    api.context('visible-child').parentChain.map(message => message.uuid),
    ['visible-root'],
  );
  assert.deepEqual(
    api.trace('visible-child').map(message => message.uuid),
    ['visible-root', 'visible-child'],
  );
  db.close();
});

test('context and trace stop before repeating a self-referential target', () => {
  const db = parentChainDb('sid-self-cycle', 'Self cycle', [['self-cycle', 'self-cycle']]);
  const api = createQueryApi(guardMessageReads(db));
  assert.deepEqual(api.context('self-cycle').parentChain, []);
  assert.deepEqual(api.trace('self-cycle').map(message => message.uuid), ['self-cycle']);
  db.close();
});

test('context and trace return each message once in a two-message parent cycle', () => {
  const db = parentChainDb('sid-pair-cycle', 'Pair cycle', [
    ['cycle-a', 'cycle-b'],
    ['cycle-b', 'cycle-a'],
  ]);
  const api = createQueryApi(guardMessageReads(db));
  assert.deepEqual(
    api.context('cycle-a').parentChain.map(message => message.uuid),
    ['cycle-b'],
  );
  assert.deepEqual(
    api.trace('cycle-a').map(message => message.uuid),
    ['cycle-b', 'cycle-a'],
  );
  db.close();
});

test('context and trace stop cleanly when a parent message is missing', () => {
  const db = parentChainDb('sid-broken-chain', 'Broken chain', [
    ['orphan-child', 'missing-parent'],
  ]);
  const api = createQueryApi(guardMessageReads(db));
  assert.deepEqual(api.context('orphan-child').parentChain, []);
  assert.deepEqual(api.trace('orphan-child').map(message => message.uuid), ['orphan-child']);
  db.close();
});

test('context and trace return a complete chain deeper than 1000 parent edges', () => {
  const db = parentChainDb(
    'sid-deep-chain',
    'Deep chain',
    Array.from({ length: 1003 }, (_, index) => [
      `deep-${index}`,
      index === 0 ? null : `deep-${index - 1}`,
    ]),
  );
  const api = createQueryApi(db);
  const contextChain = api.context('deep-1002').parentChain.map(message => message.uuid);
  assert.equal(contextChain.length, 1002);
  assert.equal(contextChain[0], 'deep-0');
  assert.equal(contextChain.at(-1), 'deep-1001');

  const trace = api.trace('deep-1002').map(message => message.uuid);
  assert.equal(trace.length, 1003);
  assert.equal(trace[0], 'deep-0');
  assert.equal(trace.at(-1), 'deep-1002');
  db.close();
});

test('raw rejects hidden targets and labels explicitly included inactive evidence', () => {
  const db = searchDb();
  const providerRegistry = {
    raw: ({ messageUuid }) => ({
      text: `raw:${messageUuid}`,
      totalLength: `raw:${messageUuid}`.length,
    }),
  };
  const api = createQueryApi(db, { providerRegistry });

  assert.equal(api.raw('msg-hidden'), null);
  assert.equal(api.raw('msg-hidden', { includeInactive: true }), null);
  assert.equal(api.raw('msg-inactive'), null);
  assert.deepEqual(
    api.raw('msg-inactive', { includeInactive: true }),
    {
      text: 'raw:msg-inactive',
      totalLength: 16,
      offset: 0,
      limit: 10000,
      hasMore: false,
      visibility: 'inactive',
    },
  );
  assert.equal(api.raw('msg-text').text, 'raw:msg-text');
  assert.equal(api.raw('msg-text').visibility, 'visible');
  db.close();
});

test('raw looks up cursors by provider unit identity instead of source path', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,jsonl_path,source) VALUES (?,?,?,?)')
    .run('sid-raw-key', 'Raw key', '/alpha/agents/main/wire.jsonl', 'alpha');
  db.prepare(`
    INSERT INTO messages (uuid,session_id,type,role,text,content_type,visibility,source)
    VALUES (?,?,?,?,?,?,?,?)
  `).run('msg-raw-key', 'sid-raw-key', 'user', 'user', 'raw key', 'text', 'visible', 'alpha');
  db.prepare(`
    INSERT INTO index_state (jsonl_path,mtime,lines_processed,cursor)
    VALUES (?,?,?,?)
  `).run('alpha:unit', 10, 1, '10:1');
  let cursor;
  const provider = {
    sessionUnitKey: () => 'alpha:unit',
  };
  const providerRegistry = {
    get: () => provider,
    raw(input) {
      cursor = input.cursor;
      return { text: 'raw', totalLength: 3 };
    },
  };

  assert.equal(createQueryApi(db, { providerRegistry }).raw('msg-raw-key').text, 'raw');
  assert.equal(cursor, '10:1');
  db.close();
});

test('failures nextMessages does not leak hidden branch messages', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run('sid-failure', 'Failure branch', 'pi');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid,session_id,type,role,text,timestamp,visibility,source)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  insertMessage.run('failure-result', 'sid-failure', 'user', 'toolResult', 'failed', '2026-08-02T10:00:00Z', 'visible', 'pi');
  insertMessage.run('hidden-next', 'sid-failure', 'assistant', 'assistant', 'abandoned', '2026-08-02T10:00:01Z', 'hidden', 'pi');
  insertMessage.run('inactive-next', 'sid-failure', 'assistant', 'assistant', 'superseded', '2026-08-02T10:00:02Z', 'inactive', 'pi');
  insertMessage.run('visible-next', 'sid-failure', 'assistant', 'assistant', 'recovered', '2026-08-02T10:00:03Z', 'visible', 'pi');
  db.prepare(`
    INSERT INTO tool_calls (id,message_uuid,session_id,name,input_json)
    VALUES (?,?,?,?,?)
  `).run('call-failure', 'failure-result', 'sid-failure', 'read', '{}');
  db.prepare(`
    INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content,is_error)
    VALUES (?,?,?,?,?)
  `).run('call-failure', 'failure-result', 'sid-failure', 'failed', 1);

  const row = createQueryApi(db).failures('sid-failure')[0];
  assert.deepEqual(row.nextMessages.map(message => message.uuid), ['visible-next']);
  assert.equal(row.visibility, 'visible');
  assert.deepEqual(
    createQueryApi(db).failures({ sessionId: 'sid-failure', includeInactive: true })[0]
      .nextMessages.map(message => [message.uuid, message.visibility]),
    [
      ['inactive-next', 'inactive'],
      ['visible-next', 'visible'],
    ],
  );
  db.close();
});

test('failures gates both result and linked call message visibility', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run('sid-edge-visibility', 'Tool edge visibility', 'pi');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid,session_id,type,role,text,timestamp,visibility,source)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  const insertCall = db.prepare(`
    INSERT INTO tool_calls (id,message_uuid,session_id,name,input_json,file_path)
    VALUES (?,?,?,?,?,?)
  `);
  const insertResult = db.prepare(`
    INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content,is_error)
    VALUES (?,?,?,?,?)
  `);
  for (const [index, callVisibility] of ['visible', 'inactive', 'hidden'].entries()) {
    const callId = `call-${callVisibility}`;
    insertMessage.run(
      `message-${callVisibility}`,
      'sid-edge-visibility',
      'assistant',
      'assistant',
      null,
      `2026-08-02T10:00:0${index * 2}Z`,
      callVisibility,
      'pi',
    );
    insertMessage.run(
      `result-${callVisibility}`,
      'sid-edge-visibility',
      'user',
      'toolResult',
      `failed-${callVisibility}`,
      `2026-08-02T10:00:0${index * 2 + 1}Z`,
      'visible',
      'pi',
    );
    insertCall.run(
      callId,
      `message-${callVisibility}`,
      'sid-edge-visibility',
      'read',
      JSON.stringify({ path: `/${callVisibility}` }),
      `/${callVisibility}`,
    );
    insertResult.run(
      callId,
      `result-${callVisibility}`,
      'sid-edge-visibility',
      `failed-${callVisibility}`,
      1,
    );
  }
  const api = createQueryApi(db);

  assert.deepEqual(
    api.failures('sid-edge-visibility').map(record => record.toolCall.id),
    ['call-visible'],
  );
  assert.deepEqual(
    api.failures({ sessionId: 'sid-edge-visibility', includeInactive: true })
      .map(record => [record.toolCall.id, record.visibility])
      .sort(),
    [
      ['call-inactive', 'inactive'],
      ['call-visible', 'visible'],
    ],
  );
  db.close();
});

test('failures preserves orphaned error results without linked messages or calls', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run('sid-orphan-failure', 'Orphan failure', 'codex');
  db.prepare(`
    INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content,is_error)
    VALUES (?,?,?,?,?)
  `).run('missing-call', '', 'sid-orphan-failure', 'orphaned failure', 1);

  const rows = createQueryApi(db).failures('sid-orphan-failure');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].toolCall, undefined);
  assert.equal(rows[0].result.content, 'orphaned failure');
  assert.equal(rows[0].visibility, 'visible');
  assert.deepEqual(rows[0].nextMessages, []);
  db.close();
});

test('summaries, file history, and failures expose inactive rows only on request', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,source) VALUES (?,?,?)')
    .run('sid-structured', 'Structured visibility', 'pi');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid,session_id,type,role,text,timestamp,visibility,source)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  const insertCall = db.prepare(`
    INSERT INTO tool_calls (id,message_uuid,session_id,name,input_json,file_path)
    VALUES (?,?,?,?,?,?)
  `);
  const insertResult = db.prepare(`
    INSERT INTO tool_results (tool_use_id,message_uuid,session_id,content,is_error)
    VALUES (?,?,?,?,?)
  `);
  const insertSummary = db.prepare(`
    INSERT INTO summaries (id,session_id,timestamp,source,content,visibility)
    VALUES (?,?,?,?,?,?)
  `);
  for (const [index, visibility] of ['visible', 'inactive', 'hidden'].entries()) {
    const suffix = visibility;
    const uuid = `message-${suffix}`;
    const callId = `call-${suffix}`;
    const timestamp = `2026-08-02T10:00:0${index}Z`;
    insertMessage.run(uuid, 'sid-structured', 'user', 'toolResult', suffix, timestamp, visibility, 'pi');
    insertCall.run(callId, uuid, 'sid-structured', 'read', '{}', '/tmp/visibility.ts');
    insertResult.run(callId, uuid, 'sid-structured', `failed-${suffix}`, 1);
    insertSummary.run(`summary-${suffix}`, 'sid-structured', timestamp, 'pi:branch_summary', suffix, visibility);
  }
  const api = createQueryApi(db);

  assert.deepEqual(api.fileHistory('/tmp/visibility.ts').map(row => row.visibility), ['visible']);
  assert.deepEqual(
    api.fileHistory('/tmp/visibility.ts', { includeInactive: true }).map(row => row.visibility),
    ['visible', 'inactive'],
  );
  assert.deepEqual(api.failures('sid-structured').map(row => row.visibility), ['visible']);
  assert.deepEqual(
    api.failures({ sessionId: 'sid-structured', includeInactive: true })
      .map(row => [row.visibility, row.result.visibility]),
    [
      ['inactive', 'inactive'],
      ['visible', 'visible'],
    ],
  );
  assert.deepEqual(api.summaries('sid-structured').map(row => row.visibility), ['visible']);
  assert.deepEqual(
    api.summaries({ sessionId: 'sid-structured', includeInactive: true })
      .map(row => row.visibility),
    ['inactive', 'visible'],
  );
  db.close();
});

test('memories follows list-helper scalar opts and filters by query within scope', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  assert.deepEqual(api.memories('sid-1').map(m => m.id), ['mem-1']);
  assert.deepEqual(api.memories(1).map(m => m.id), ['mem-3']);
  assert.deepEqual(
    api.memories({ project: '%quiet-zero%', query: 'parallel agents', limit: 5 }).map(m => m.id),
    ['mem-1'],
  );

  db.close();
});

test('memories requires English query terms', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  assert.throws(
    () => api.memories({ query: '记忆层', limit: 5 }),
    /memories\(\) query must use English terms/,
  );

  db.close();
});

test('memories uses FTS recall with safe English tokenization and rank', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  const rows = api.memories({ project: '%quiet-zero%', query: 'sqlite-memory', limit: 5 });

  assert.deepEqual(rows.map(m => m.id), ['mem-2']);
  assert.equal(typeof rows[0].rank, 'number');
  db.close();
});

test('memories does not broaden punctuation-only FTS queries into full recall', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  assert.deepEqual(api.memories({ project: '%quiet-zero%', query: '---', limit: 5 }), []);
  db.close();
});

test('overview returns a compact current-project map with bounded sessions', () => {
  const db = memoryDb({ projectPath: process.cwd() });
  const api = createQueryApi(db);

  const view = api.overview({ limit: 1, projectLimit: 5 });

  assert.equal(view.current.cwd, process.cwd());
  assert.equal(view.current.project.project, 'quiet-zero');
  assert.equal(view.current.project.source, 'cwd_project_path');
  assert.equal(view.current.project.confidence, 'exact');
  assert.equal('session' in view.current, false);
  assert.equal(view.current_project.session_total, 2);
  assert.deepEqual(view.current_project.sessions.map(s => s.id), ['sid-2']);
  assert.equal(view.current_project.memory_total, 2);
  assert.deepEqual(view.current_project.memories.map(m => m.id), ['mem-2', 'mem-1']);
  assert.equal(view.totals.projects, 2);
  assert.equal(view.totals.sessions, 3);
  assert.equal(view.totals.memories, 3);
  assert.ok(view.projects.some(p => p.project === 'quiet-zero' && p.session_count === 2 && p.memory_count === 2));

  db.close();
});

test('sessions resolves raw provider native ids to canonical ids', () => {
  const db = memoryDb();
  const rawPi = '11111111-2222-4333-8444-555555555551';
  const rawOmp = '22222222-2222-4333-8444-555555555552';
  const rawKimi = '33333333-3333-4333-8444-555555555553';
  const rawCodex = '44444444-4444-4333-8444-555555555554';
  const rawDeepseek = '55555555-5555-4333-8444-555555555555';
  const rawDsbot = '55555555-5555-4333-8444-555555555556';
  // Shape-compatible lookup fixtures, not end-to-end provider ingestion fixtures.
  const rawClaude = '8f39c2a1-7b45-4d83-a029-61e47f903bc2';
  const rawCopilot = '6b8a4d92-0f13-4c67-95ea-2d7419b03f86';
  const rawZcode = 'c72e83f1-594a-426d-b8c0-39f621e745ab';
  const rawOpencode = '77777777-7777-4777-8777-777777777777';
  const rawHermes = '20260101_120000_aaaaaa';
  const rawAntigravity = '88888888-8888-4888-8888-888888888888';
  const rawAntigravityCli = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const rawNativeAntigravity = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const rawDevin = 'brave-otter';
  const rawMinimax = 'mvs_88888888888848888888888888888888';
  const kiroHeader = JSON.parse(readFileSync(new URL('./fixtures/kiro/v3/session.json', import.meta.url), 'utf8'));
  const rawKiro = kiroHeader.id;
  // Canonical ids in each provider's own shape: pi/omp/deepseek/kiro namespace by
  // project, kimi/codex prefix the native id, claude keeps the bare uuid.
  const piHeader = (cwd) => ({ type: 'session', id: rawPi, cwd });
  const canonicalPiA = piFamilySessionId(piHeader('/Users/me/a'), 'pi');
  const canonicalPiB = piFamilySessionId(piHeader('/Users/me/b'), 'pi');
  const canonicalOmp = piFamilySessionId({ type: 'session', id: rawOmp, cwd: '/Users/me/omp' }, 'omp');
  const canonicalKimi = kimiSessionId(rawKimi);
  const canonicalCodex = codexDbId(rawCodex);
  const canonicalDeepseek = canonicalDeepseekTreeSessionId(rawDeepseek, deepseekProjectScope('/Users/me/ds'));
  const canonicalDsbot = canonicalDeepseekTreeSessionId(rawDsbot, deepseekProjectScope('/Users/me/dsbot'), 'dsbot');
  const canonicalCopilot = copilotSessionId(rawCopilot, '/Users/me/copilot');
  const canonicalZcode = zcodeSessionId('/Users/me/zcode/db/db.sqlite', rawZcode);
  const canonicalHermes = hermesSessionId(rawHermes, 'default', '/Users/me/.hermes/state.db');
  const canonicalKiro = kiroSessionId(rawKiro, kiroHeader.workspacePaths[0]);
  const canonicalAntigravityA = codexhostAntigravitySessionId(rawAntigravity, '/Users/me/antigravity-a');
  const canonicalAntigravityB = codexhostAntigravitySessionId(rawAntigravity, '/Users/me/antigravity-b');
  const canonicalAntigravityCli = antigravityCliSessionId(rawAntigravityCli);
  const canonicalNativeAntigravity = antigravitySessionId(rawNativeAntigravity);
  const canonicalOpencode = opencodeSessionId(rawOpencode, '/Users/me/opencode/db.sqlite');
  const canonicalDevin = devinSessionId('/Users/me/.local/share/devin/cli/sessions.db', rawDevin);
  const canonicalMinimax = minimaxSessionId(rawMinimax);
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertSession.run(canonicalPiA, 'Pi session in project A', '-Users-me-a', '/Users/me/a', '2026-09-18T10:00:00Z', '2026-09-18T11:00:00Z', null, 7, 'pi');
  insertSession.run(canonicalPiB, 'Same raw uuid in project B', '-Users-me-b', '/Users/me/b', '2026-09-18T09:00:00Z', '2026-09-18T12:00:00Z', null, 3, 'pi');
  insertSession.run(canonicalOmp, 'Omp session', '-Users-me-omp', '/Users/me/omp', '2026-09-18T08:00:00Z', '2026-09-18T09:00:00Z', null, 2, 'omp');
  insertSession.run(canonicalKimi, 'Kimi session', '-Users-me-kimi', '/Users/me/kimi', '2026-09-18T07:00:00Z', '2026-09-18T08:00:00Z', null, 4, 'kimi');
  insertSession.run(canonicalCodex, 'Codex session', '-Users-me-codex', '/Users/me/codex', '2026-09-18T06:00:00Z', '2026-09-18T07:00:00Z', null, 5, 'codex');
  insertSession.run(canonicalDeepseek, 'Deepseek session', '-Users-me-ds', '/Users/me/ds', '2026-09-18T05:00:00Z', '2026-09-18T06:00:00Z', null, 6, 'deepseek');
  insertSession.run(rawClaude, 'Claude session', '-Users-me-claude', '/Users/me/claude', '2026-09-18T04:00:00Z', '2026-09-18T05:00:00Z', null, 1, 'claude');
  insertSession.run(canonicalCopilot, 'Copilot session', '-Users-me-copilot', '/Users/me/copilot', '2026-09-18T03:00:00Z', '2026-09-18T04:00:00Z', null, 1, 'copilot');
  insertSession.run(canonicalZcode, 'Zcode session', '-Users-me-zcode', '/Users/me/zcode', '2026-09-18T02:00:00Z', '2026-09-18T03:00:00Z', null, 1, 'zcode');
  insertSession.run(canonicalHermes, 'Hermes session', '-Users-me-hermes', '/Users/me/hermes', '2026-09-18T01:00:00Z', '2026-09-18T02:00:00Z', null, 1, 'hermes');
  insertSession.run(canonicalKiro, kiroHeader.title, '-workspace-demo', kiroHeader.workspacePaths[0], kiroHeader.createdAt, kiroHeader.lastModifiedAt, null, 1, 'kiro');
  insertSession.run(canonicalDevin, 'Devin session', '-Users-me-devin', '/Users/me/devin', '2026-09-18T00:35:00Z', '2026-09-18T00:40:00Z', null, 1, 'devin');
  insertSession.run(canonicalDsbot, 'DS Bot session', '-Users-me-dsbot', '/Users/me/dsbot', '2026-09-18T04:30:00Z', '2026-09-18T05:30:00Z', null, 1, 'dsbot');
  insertSession.run(canonicalMinimax, 'Minimax session', '-Users-me-minimax', '/Users/me/minimax', '2026-09-18T00:32:00Z', '2026-09-18T00:42:00Z', null, 1, 'minimax');
  insertSession.run(canonicalOpencode, 'Opencode session', '-Users-me-opencode', '/Users/me/opencode', '2026-09-18T00:30:00Z', '2026-09-18T00:45:00Z', null, 1, 'opencode');
  insertSession.run(canonicalAntigravityA, 'Antigravity A', '-Users-me-antigravity-a', '/Users/me/antigravity-a', '2026-09-18T00:10:00Z', '2026-09-18T00:20:00Z', null, 1, 'codexhost-antigravity');
  insertSession.run(canonicalAntigravityB, 'Antigravity B', '-Users-me-antigravity-b', '/Users/me/antigravity-b', '2026-09-18T00:10:00Z', '2026-09-18T00:21:00Z', null, 1, 'codexhost-antigravity');
  insertSession.run(canonicalAntigravityCli, 'Antigravity CLI', '-Users-me-antigravity-cli', '/Users/me/antigravity-cli', '2026-09-18T00:10:00Z', '2026-09-18T00:22:00Z', null, 1, 'antigravity-cli');
  insertSession.run(canonicalNativeAntigravity, 'Antigravity', '-Users-me-antigravity', '/Users/me/antigravity', '2026-09-18T00:10:00Z', '2026-09-18T00:23:00Z', null, 1, 'antigravity');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid, session_id, type, role, timestamp, content_type, text)
    VALUES (?, ?, 'user', 'user', ?, 'text', 'resolution check')
  `);
  insertMessage.run('mu-1', canonicalPiA, '2026-09-18T10:01:00Z');
  db.prepare(`
    INSERT INTO summaries (id, session_id, timestamp, source, content, visibility)
    VALUES ('sum-1', ?, '2026-09-18T10:02:00Z', 'summary', 'summary text', 'visible')
  `).run(canonicalPiA);
  const api = createQueryApi(db);

  // Every registered provider has an exercised native-ID lookup case.
  const lookups = {
    antigravity: [rawNativeAntigravity, [canonicalNativeAntigravity]],
    'antigravity-cli': [rawAntigravityCli, [canonicalAntigravityCli]],
    claude: [rawClaude, [rawClaude]],
    codex: [rawCodex, [canonicalCodex]],
    'codexhost-antigravity': [rawAntigravity, [canonicalAntigravityB, canonicalAntigravityA]],
    copilot: [rawCopilot, [canonicalCopilot]],
    deepseek: [rawDeepseek, [canonicalDeepseek]],
    devin: [rawDevin, [canonicalDevin]],
    dsbot: [rawDsbot, [canonicalDsbot]],
    hermes: [rawHermes, [canonicalHermes]],
    kimi: [rawKimi, [canonicalKimi]],
    kiro: [rawKiro, [canonicalKiro]],
    minimax: [rawMinimax, [canonicalMinimax]],
    omp: [rawOmp, [canonicalOmp]],
    opencode: [rawOpencode, [canonicalOpencode]],
    pi: [rawPi, [canonicalPiB, canonicalPiA]],
    zcode: [rawZcode, [canonicalZcode]],
  };
  assert.deepEqual(Object.keys(lookups).sort(), createBuiltinProviderRegistry().catalog().map(provider => provider.id).sort());
  for (const [source, [native, expected]] of Object.entries(lookups)) {
    assert.deepEqual(api.sessions({ sessionId: native }).map(row => row.id), expected, `${source} native-ID lookup`);
  }

  assert.deepEqual(api.sessions({ sessionId: rawAntigravity, project: '-Users-me-antigravity-a' }).map(row => row.id), [canonicalAntigravityA]);

  // The same uuid scoped to two projects returns every containing row, each
  // labeled with project_path/started_at; other filters narrow as usual.
  assert.deepEqual(
    api.sessions({ sessionId: rawPi }).map(row => [row.id, row.project_path]),
    [[canonicalPiB, '/Users/me/b'], [canonicalPiA, '/Users/me/a']],
  );
  assert.deepEqual(
    api.sessions({ sessionId: rawPi, project: '-Users-me-a' }).map(row => row.id),
    [canonicalPiA],
  );

  // Exact canonical ids keep today's behavior, in all input forms.
  assert.equal(api.sessions({ sessionId: canonicalPiA }).length, 1);
  assert.equal(api.sessions({ sessionId: 'sid-1' })[0].id, 'sid-1');
  assert.deepEqual(api.sessions('sid-2').map(row => row.id), ['sid-2']);
  assert.deepEqual(
    api.sessions({ sessions: [rawKimi, 'sid-3', rawCodex] })
      .map(row => row.id).sort(),
    [canonicalKimi, 'sid-3', canonicalCodex].sort(),
  );

  // Unknown refs and SQL wildcards stay literal: no error, no fuzzy misses.
  assert.deepEqual(api.sessions({ sessionId: 'ffffffff-0000-4000-8000-000000000000' }), []);
  assert.deepEqual(api.sessions({ sessionId: 'sid-1%' }), []);
  assert.deepEqual(api.sessions({ sessionId: 'sid_1' }), []);
  // An empty array entry matches nothing, exactly as IN ('') always did.
  assert.deepEqual(api.sessions({ sessions: ['', 'sid-1'] }).map(row => row.id), ['sid-1']);
  assert.deepEqual(api.sessions({ sessions: [''] }), []);

  // Other helpers keep exact matching; resolution is sessions()-only.
  assert.equal(api.thread(rawPi).length, 0);
  assert.equal(api.thread(canonicalPiA).length, 1);
  assert.equal(api.summaries({ sessionId: canonicalPiA }).length, 1);
  assert.deepEqual(api.summaries({ sessionId: rawPi }), []);

  db.close();
});

test('every provider embeds the native session id verbatim in its canonical id', () => {
  // Fragment resolution in sessions() depends on this: a native id is only
  // findable while it appears verbatim inside the canonical id. pi-family,
  // deepseek, copilot, hermes, kiro, and opencode encode native ids with
  // encodeURIComponent, which preserves this UUID-shaped fixture and Hermes's
  // timestamp-shaped lookup fixture above. URL-unsafe native ids need explicit coverage.
  const native = '99999999-9999-4999-8999-999999999999';
  const piHeader = { type: 'session', id: native, cwd: '/Users/me/obelisk' };
  const canonical = {
    // claude has no namespacing step: the canonical id is the native uuid.
    antigravity: antigravitySessionId(native),
    'antigravity-cli': antigravityCliSessionId(native),
    claude: native,
    hermes: hermesSessionId(native, 'default', '/Users/me/.hermes/state.db'),
    codex: codexDbId(native),
    'codexhost-antigravity': codexhostAntigravitySessionId(native, '/Users/me/obelisk'),
    kimi: kimiSessionId(native),
    kiro: kiroSessionId(native, '/Users/me/obelisk'),
    minimax: minimaxSessionId(native),
    pi: piFamilySessionId(piHeader, 'pi'),
    omp: piFamilySessionId(piHeader, 'omp'),
    opencode: opencodeSessionId(native, '/Users/me/obelisk/db.sqlite'),
    deepseek: canonicalDeepseekTreeSessionId(native, deepseekProjectScope('/Users/me/obelisk')),
    dsbot: canonicalDeepseekTreeSessionId(native, deepseekProjectScope('/Users/me/obelisk'), 'dsbot'),
    copilot: copilotSessionId(native, '/Users/me/obelisk'),
    devin: devinSessionId('/Users/me/.local/share/devin/cli/sessions.db', native),
    zcode: zcodeSessionId('/Users/me/obelisk/db/db.sqlite', native),
  };
  assert.deepEqual(Object.keys(canonical).sort(), createBuiltinProviderRegistry().catalog().map(provider => provider.id).sort());
  for (const [source, id] of Object.entries(canonical)) {
    assert.equal(
      typeof id === 'string' && id.includes(native),
      true,
      `${source} canonical id ${id} must embed the native id verbatim`,
    );
  }
});

test('sessions fragment expansion is capped at the newest matches', () => {
  const db = memoryDb();
  // The same fragment embedded in more canonical ids than the expansion cap:
  // id resolution is not fuzzy search, so the excess must be cut newest-first
  // rather than planner-order.
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const cutoff = [];
  for (let i = 0; i < 12; i++) {
    const id = piFamilySessionId({ type: 'session', id: '66666666-6666-4666-8666-666666666666', cwd: `/Users/me/p${i}` }, 'pi');
    const ended = `2026-09-18T${String(i).padStart(2, '0')}:00:00Z`;
    insertSession.run(id, `copy ${i}`, `-Users-me-p${i}`, `/Users/me/p${i}`, ended, ended, null, 1, 'pi');
    cutoff.push([id, ended]);
  }
  const api = createQueryApi(db);
  const rows = api.sessions({ sessionId: '66666666-6666-4666-8666-666666666666' });
  const expected = cutoff.slice(2).reverse().map(([id]) => id);
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.map(row => row.id), expected);
  db.close();
});

test('query api is read-only and does not expose attune helpers', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  assert.equal(api.remember, undefined);
  assert.equal(api.forget, undefined);
  assert.equal(typeof api.overview, 'function');
  assert.deepEqual(api.sql('SELECT id FROM memories ORDER BY id').map(r => r.id), ['mem-1', 'mem-2', 'mem-3']);
  assert.throws(
    () => api.sql("INSERT INTO memories (id, path, summary) VALUES ('mem-x', '/tmp/x.md', 'x')"),
    /sql\(\) only supports read-only SELECT\/WITH queries/,
  );

  db.close();
});

test('sql() accepts blocked keywords in literals, comments, and quoted identifiers', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  // The issue #107 repro: all of these are read-only and must not be
  // rejected for merely containing a blocked word.
  assert.equal(api.sql("SELECT 'live update' AS text")[0].text, 'live update');
  assert.equal(api.sql('SELECT 1 AS "delete"')[0].delete, 1);
  assert.equal(api.sql('SELECT 1 AS x -- INSERT INTO t')[0].x, 1);
  assert.equal(api.sql('SELECT 1 AS x /* DROP TABLE memories */')[0].x, 1);
  // A blocked word inside a LIKE literal: no rows match, and that is the
  // point — the query executes instead of being rejected.
  assert.deepEqual(
    api.sql("SELECT id FROM memories WHERE summary LIKE '%update%' ORDER BY id"),
    [],
  );
  // Recursive CTEs and pragma table-valued functions are read-only too.
  assert.equal(
    api.sql('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<3) SELECT x FROM c').length,
    3,
  );
  assert.ok(api.sql("SELECT name FROM pragma_table_info('memories')").length > 0);

  db.close();
});

test('sql() rejects writes with a SELECT/WITH prefix without mutating the database', () => {
  const db = memoryDb();
  const api = createQueryApi(db);
  const countMemories = () => db.prepare('SELECT COUNT(*) AS c FROM memories').get().c;

  assert.throws(
    () => api.sql("SELECT 1; DROP TABLE memories"),
    /exactly one SQL statement/,
  );

  // The write denylist runs through node:sqlite's setAuthorizer, added in
  // Node 24.10. On older supported Nodes (>=22.13) there is no prepare-time
  // classifier; the read-only connection is the boundary there (covered by
  // the next test), so these prepare-time assertions are capability-gated.
  if (typeof db.setAuthorizer === 'function') {
    assert.throws(
      () => api.sql("WITH c AS (SELECT 1) INSERT INTO memories (id, path, summary) SELECT 'mem-x', '/tmp/x.md', 'x' FROM c"),
      /sql\(\) only supports read-only SELECT\/WITH queries/,
    );
    assert.throws(
      () => api.sql('WITH c AS (SELECT 1) DELETE FROM memories'),
      /sql\(\) only supports read-only SELECT\/WITH queries/,
    );
    // The fixture database is writable, so these rows surviving proves the
    // semantic checks — not the read-only connection — blocked the writes.
  }
  assert.equal(countMemories(), 3);

  db.close();
});

test('a read-only connection fails writes closed on any supported Node version', () => {
  // The final mutation boundary must hold even where the prepare-time
  // authorizer does not exist (Node <24.10): the write fails at execute time
  // and the index does not change.
  const dir = makeTempDir('obelisk-readonly-boundary-');
  const dbPath = join(dir, 'index.sqlite');
  const seed = new DatabaseSync(dbPath);
  seed.exec(SCHEMA);
  seed.prepare('INSERT INTO memories (id, path, summary, created_at) VALUES (?, ?, ?, ?)')
    .run('mem-1', '/m.md', 'seed memory', '2026-08-01T00:00:00Z');
  seed.close();

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const api = createQueryApi(db);
  assert.throws(
    () => api.sql("WITH c AS (SELECT 1) INSERT INTO memories (id, path, summary) SELECT 'mem-x', '/tmp/x.md', 'x' FROM c"),
    // With the authorizer: the contract error at prepare time. Without it
    // (Node <24.10): SQLite's own read-only error at execute time.
    /read-only SELECT\/WITH|readonly database/i,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, 1);
  db.close();
});

test('sql() enforces one statement per call with clear failures', () => {
  const db = memoryDb();
  const api = createQueryApi(db);

  assert.throws(() => api.sql('SELECT 1; SELECT 2'), /exactly one SQL statement/);
  assert.throws(() => api.sql('SELECT 1;; SELECT 2'), /exactly one SQL statement/);
  assert.throws(() => api.sql('SELECT 1; /* unterminated'), /exactly one SQL statement/);

  // A trailing semicolon and trailing comments are still a single statement.
  assert.equal(api.sql('SELECT 1;')[0]['1'], 1);
  assert.equal(api.sql('SELECT 1; -- trailing comment')[0]['1'], 1);
  assert.equal(api.sql('SELECT 1; /* trailing comment */')[0]['1'], 1);

  db.close();
});

test('attune api exposes only memory mutation helpers', () => {
  const db = memoryDb();
  const api = createAttuneApi(db);

  assert.deepEqual(Object.keys(api).sort(), ['forget', 'remember']);
  assert.equal(api.search, undefined);
  assert.equal(api.sql, undefined);
  assert.equal(typeof api.remember, 'function');
  assert.equal(typeof api.forget, 'function');

  db.close();
});

test('remember regenerates the id on a primary-key collision instead of overwriting', () => {
  const memoryDir = makeTempDir('obelisk-remember-collision-');
  const memoryPath = join(memoryDir, 'memory.md');
  writeFileSync(memoryPath, '# Memory\n');

  const inserted = [];
  const attempted = [];
  let failFirstInsert = true;
  const fakeDb = {
    prepare(sql) {
      if (sql.startsWith('INSERT INTO memories')) {
        return {
          run: (...args) => {
            attempted.push(args[0]);
            if (failFirstInsert) {
              failFirstInsert = false;
              const error = new Error('UNIQUE constraint failed: memories.id');
              error.errcode = 1555; // SQLITE_CONSTRAINT_PRIMARYKEY
              throw error;
            }
            inserted.push(args);
          },
        };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
    exec() {},
    close() {},
  };

  const result = createAttuneApi(fakeDb).remember({
    path: memoryPath,
    project: 'collision-test',
    summary: 'Decision: memory ids regenerate on collision instead of overwriting.',
  });

  // The first attempt collided; the persisted row must carry a REGENERATED
  // id (a retry of the same id would satisfy inserted[0][0] === result.id),
  // and the existing row was never replaced (plain INSERT, not OR REPLACE).
  assert.equal(attempted.length, 2);
  assert.notEqual(attempted[0], attempted[1]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0][0], result.id);
  assert.equal(attempted[1], result.id);
  assert.match(result.id, /^mem-[0-9a-f-]{36}$/);
});

test('remember stores absolute project-relative memory path', () => {
  const projectDir = makeTempDir('obelisk-memory-project-');
  const memoryDir = join(projectDir, '.obelisk', 'memories');
  mkdirSync(memoryDir, { recursive: true });
  const memoryPath = join(memoryDir, 'decision.md');
  writeFileSync(memoryPath, '# Decision\n');
  const db = memoryDb({ projectPath: projectDir });
  const api = createAttuneApi(db);

  const result = api.remember({
    path: '.obelisk/memories/decision.md',
    session_id: 'sid-1',
    summary: 'Decision: store normalized memory paths.',
  });

  assert.equal(result.path, memoryPath);
  assert.equal(db.prepare('SELECT path FROM memories WHERE id=?').get(result.id).path, memoryPath);
  db.close();
});

test('remember updates FTS recall for the registered memory immediately', () => {
  const projectDir = makeTempDir('obelisk-memory-project-');
  const memoryDir = join(projectDir, '.obelisk', 'memories');
  mkdirSync(memoryDir, { recursive: true });
  const memoryPath = join(memoryDir, 'query-plan.md');
  writeFileSync(memoryPath, '# Query Plan\n');
  const db = memoryDb({ projectPath: projectDir });
  const api = createAttuneApi(db);

  const registered = api.remember({
    path: '.obelisk/memories/query-plan.md',
    session_id: 'sid-2',
    summary: 'Decision: use faceted query plans for synthesis recall.',
  });
  const rows = createQueryApi(db).memories({
    project: '%quiet-zero%',
    query: 'faceted query plans',
    limit: 5,
  });

  assert.deepEqual(rows.map(m => m.id), [registered.id]);
  assert.equal(typeof rows[0].rank, 'number');
  db.close();
});

test('forget soft-deletes memory records from active recall', () => {
  const db = memoryDb();
  const api = createAttuneApi(db);

  const result = api.forget({ id: 'mem-1', reason: 'Outdated project guidance.' });

  assert.equal(result.id, 'mem-1');
  assert.equal(result.deleted_reason, 'Outdated project guidance.');
  assert.match(result.deleted_at, /^\d{4}-\d{2}-\d{2}T/);
  const row = db.prepare('SELECT deleted_at, deleted_reason FROM memories WHERE id=?').get('mem-1');
  assert.equal(row.deleted_at, result.deleted_at);
  assert.equal(row.deleted_reason, 'Outdated project guidance.');
  assert.deepEqual(createQueryApi(db).memories({ project: '%quiet-zero%', limit: 10 }).map(m => m.id), ['mem-2']);

  db.close();
});

test('remember requires English summaries', () => {
  const projectDir = makeTempDir('obelisk-memory-project-');
  const memoryDir = join(projectDir, '.obelisk', 'memories');
  mkdirSync(memoryDir, { recursive: true });
  const memoryPath = join(memoryDir, 'decision.md');
  writeFileSync(memoryPath, '# Decision\n');
  const db = memoryDb({ projectPath: projectDir });
  const api = createAttuneApi(db);

  assert.throws(
    () => api.remember({
      path: '.obelisk/memories/decision.md',
      session_id: 'sid-1',
      summary: '决策：记忆摘要必须使用英文。',
    }),
    /remember\(\) summary must be written in English/,
  );

  db.close();
});

test('remember rejects missing memory files', () => {
  const projectDir = makeTempDir('obelisk-memory-project-');
  const db = memoryDb({ projectPath: projectDir });
  const api = createAttuneApi(db);

  assert.throws(
    () => api.remember({
      path: '.obelisk/memories/missing.md',
      session_id: 'sid-1',
      summary: 'Decision: this should not be registered.',
    }),
    /remember\(\) memory file does not exist/,
  );

  db.close();
});

test('subagents after/before narrow by the subagent activity interval, not session IDs', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO sessions (id,title,started_at) VALUES (?,?,?)')
    .run('sid-agents', 'Subagent session', '2026-06-01T09:00:00Z');
  const insertAgent = db.prepare(`
    INSERT INTO subagents (agent_id,session_id,agent_type,description)
    VALUES (?,?,?,?)
  `);
  insertAgent.run('agent-early', 'sid-agents', 'explore', 'Early agent');
  insertAgent.run('agent-late', 'sid-agents', 'coder', 'Late agent');
  insertAgent.run('agent-spanning', 'sid-agents', 'coder', 'Agent active across the bound');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid,session_id,type,role,text,timestamp,agent_id)
    VALUES (?,?,?,?,?,?,?)
  `);
  insertMessage.run('m-early-1', 'sid-agents', 'assistant', 'assistant', 'early start', '2026-06-01T10:00:00Z', 'agent-early');
  insertMessage.run('m-early-2', 'sid-agents', 'assistant', 'assistant', 'early end', '2026-06-01T10:05:00Z', 'agent-early');
  insertMessage.run('m-late-1', 'sid-agents', 'assistant', 'assistant', 'late start', '2026-06-03T10:00:00Z', 'agent-late');
  insertMessage.run('m-span-1', 'sid-agents', 'assistant', 'assistant', 'spanning start', '2026-06-01T12:00:00Z', 'agent-spanning');
  insertMessage.run('m-span-2', 'sid-agents', 'assistant', 'assistant', 'spanning end', '2026-06-03T12:00:00Z', 'agent-spanning');
  const api = createQueryApi(db);

  // `after` keeps agents still active past the bound: the spanning agent's
  // interval crosses 06-02 even though it started before it.
  assert.deepEqual(
    api.subagents({ after: '2026-06-02T00:00:00Z' }).map((row) => row.agent_id).sort(),
    ['agent-late', 'agent-spanning'],
  );
  // `before` keeps agents already started by the bound.
  assert.deepEqual(
    api.subagents({ before: '2026-06-02T00:00:00Z' }).map((row) => row.agent_id).sort(),
    ['agent-early', 'agent-spanning'],
  );
  // Combined bounds select every agent active during the window.
  assert.deepEqual(
    api.subagents({ after: '2026-06-01T09:00:00Z', before: '2026-06-04T00:00:00Z' }).map((row) => row.agent_id).sort(),
    ['agent-early', 'agent-late', 'agent-spanning'],
  );
  // A window inside the spanning agent's interval matches it alone.
  assert.deepEqual(
    api.subagents({ after: '2026-06-02T00:00:00Z', before: '2026-06-03T00:00:00Z' }).map((row) => row.agent_id),
    ['agent-spanning'],
  );

  db.close();
});

test('subagents() derives total_tokens from sidechain message usage when the provider stored none (ADR-0010)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare("INSERT INTO sessions (id, title, source) VALUES ('sid-sub', 'sub parent', 'deepseek')").run();
  // The stored row carries no total_tokens: the value is derived at query time.
  db.prepare("INSERT INTO subagents (agent_id, session_id, agent_type, description) VALUES ('deepseek:agent-1:scope', 'sid-sub', 'deepseek-official', 'helper')").run();
  const insertMsg = db.prepare("INSERT INTO messages (uuid, session_id, type, role, text, timestamp, agent_id, input_tokens, output_tokens, source) VALUES (?,?,?,?,?,?,?,?,?,?)");
  insertMsg.run('sub-m1', 'sid-sub', 'assistant', 'assistant', 'a', '2026-06-01T00:00:00Z', 'deepseek:agent-1:scope', 10, 5, 'deepseek');
  insertMsg.run('sub-m2', 'sid-sub', 'assistant', 'assistant', 'b', '2026-06-01T00:01:00Z', 'deepseek:agent-1:scope', 3, 2, 'deepseek');

  const api = createQueryApi(db);
  const row = api.subagents()[0];
  assert.equal(row.total_tokens, 20); // (10+5) + (3+2)
  assert.equal(row.messageCount, 2);
  const ctx = api.context('sub-m1');
  assert.equal(ctx.subagent.total_tokens, 20);
  db.close();
});

test('subagents() never overrides a provider-stored total_tokens', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare("INSERT INTO sessions (id, title, source) VALUES ('sid-codex', 'codex parent', 'codex')").run();
  // Codex stores total_tokens authoritatively at persist time; the derived
  // message sum (30) must not replace the stored value (20).
  db.prepare("INSERT INTO subagents (agent_id, session_id, agent_type, total_tokens) VALUES ('codex:agent-1', 'sid-codex', 'worker', 20)").run();
  const insertMsg = db.prepare("INSERT INTO messages (uuid, session_id, type, role, text, timestamp, agent_id, input_tokens, output_tokens, source) VALUES (?,?,?,?,?,?,?,?,?,?)");
  insertMsg.run('cx-m1', 'sid-codex', 'assistant', 'assistant', 'a', '2026-06-01T00:00:00Z', 'codex:agent-1', 10, 5, 'codex');

  const api = createQueryApi(db);
  assert.equal(api.subagents()[0].total_tokens, 20);
  assert.equal(api.context('cx-m1').subagent.total_tokens, 20);
  db.close();
});

test('sessions applies scope before each reference cap and unions both ID inputs', () => {
  const db = memoryDb();
  const insert = db.prepare('INSERT INTO sessions(id, project, source, git_branch, started_at, ended_at) VALUES(?,?,?,?,?,?)');
  for (const ref of ['raw-a', 'raw-b']) {
    for (let i = 0; i < 12; i++) {
      const timestamp = `2026-09-18T${String(i).padStart(2, '0')}:00:00Z`;
      insert.run(`pi:${ref}:p${i}`, `p${i}`, i === 0 ? 'omp' : 'pi', i === 0 ? 'target' : 'main', timestamp, timestamp);
    }
  }
  insert.run('raw-exact', 'exact', 'claude', 'main', '2026', '2026');
  insert.run('pi:raw-exact:shadow', 'exact', 'pi', 'main', '2026', '2026');
  const api = createQueryApi(db);
  for (const filter of [{ project: 'p0' }, { source: 'omp' }, { branch: 'target' }, { before: '2026-09-18T01:00:00Z' }]) {
    assert.deepEqual(api.sessions({ sessionId: 'raw-a', ...filter }).map(row => row.id), ['pi:raw-a:p0']);
    assert.deepEqual(api.sessions({ sessions: ['raw-a'], ...filter }).map(row => row.id), ['pi:raw-a:p0']);
  }
  const rows = api.sessions({ sessionId: 'raw-a', sessions: ['raw-b', 'raw-a', ''], limit: 100 });
  assert.equal(rows.length, 20);
  for (const ref of ['raw-a', 'raw-b']) {
    assert.deepEqual(rows.filter(row => row.id.includes(ref)).map(row => row.id),
      Array.from({ length: 10 }, (_, i) => `pi:${ref}:p${11 - i}`));
  }
  assert.deepEqual(api.sessions('raw-exact').map(row => row.id), ['raw-exact']);
  assert.deepEqual(api.sessions({ sessionId: 'raw-exact', source: 'pi' }), []);
  db.close();
});

test('recent() keeps default limit 10 while accepting sessions() option grammar', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const insert = db.prepare('INSERT INTO sessions(id, project, source, git_branch, started_at, ended_at) VALUES(?,?,?,?,?,?)');
  for (let i = 0; i < 12; i++) {
    const ts = `2026-10-${String(i + 1).padStart(2, '0')}T10:00:00Z`;
    insert.run(
      `alpha-sid-${String(i).padStart(2, '0')}`,
      'myapp',
      i % 2 === 0 ? 'codex' : 'claude',
      i >= 8 ? 'feat' : 'main',
      ts,
      ts,
    );
    const otherTs = `2026-11-${String(i + 1).padStart(2, '0')}T10:00:00Z`;
    insert.run(`beta-sid-${String(i).padStart(2, '0')}`, 'other', 'claude', 'main', otherTs, otherTs);
  }
  insert.run('pi:raw-frag:p0', 'other', 'pi', 'main', '2026-09-01T10:00:00Z', '2026-09-01T10:00:00Z');

  const api = createQueryApi(db, { invokingSessionId: 'beta-sid-11' });
  const defaults = api.recent();
  assert.equal(defaults.length, 10);
  assert.equal(defaults[0].id, 'beta-sid-11');
  assert.equal(defaults[0].is_invoking, true);
  assert.equal(defaults[1].is_invoking, undefined);
  assert.deepEqual(api.recent(2).map(row => row.id), ['beta-sid-11', 'beta-sid-10']);
  assert.deepEqual(api.recent(0), []);
  assert.equal(api.recent({}).length, 10);
  assert.equal(api.recent(null).length, 10);

  const scoped = api.recent({ project: '%myapp%' });
  assert.equal(scoped.length, 10);
  assert.ok(scoped.every(row => row.project === 'myapp'));
  assert.equal(api.recent({ project: '%myapp%', limit: 11 }).length, 11);
  assert.equal(api.sessions({ project: '%myapp%' }).length, 12);

  assert.deepEqual(
    api.recent({
      project: '%myapp%',
      branch: 'feat',
      source: 'codex',
      after: '2026-10-08T00:00:00Z',
      before: '2026-10-12T00:00:00Z',
      limit: 11,
    }).map(row => row.id),
    ['alpha-sid-10', 'alpha-sid-08'],
  );
  assert.deepEqual(
    api.recent({ sessions: ['alpha-sid-01', 'raw-frag'] }).map(row => row.id),
    ['alpha-sid-01', 'pi:raw-frag:p0'],
  );

  // String shorthand resolves sessionId (exact or fragment), never project.
  assert.deepEqual(api.recent('raw-frag').map(row => row.id), ['pi:raw-frag:p0']);
  assert.deepEqual(api.recent('alpha-sid-01').map(row => row.id), ['alpha-sid-01']);
  assert.deepEqual(api.recent('myapp'), []);

  assert.throws(
    () => api.recent({ project: '%myapp%', limit: -1 }),
    { name: 'RangeError', message: 'sessions() limit must be non-negative (got -1)' },
  );
  db.close();
});

test('search() joins messages_fts to messages by integer primary key rowid when external-content contract holds and falls back to uuid on legacy FTS tables', () => {
  const db = searchDb();
  const ftsDdl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'").get()?.sql ?? '';
  assert.match(ftsDdl, /\bcontent=messages\b/i);
  assert.match(ftsDdl, /\bcontent_rowid=rowid\b/i);
  const captured = [];
  const trackedDb = new Proxy(db, {
    get(target, property) {
      if (property !== 'prepare') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        if (sql.includes('FROM messages_fts mf')) captured.push(sql);
        return target.prepare(sql);
      };
    },
  });
  const api = createQueryApi(trackedDb);
  const hits = api.search('needle', { projectPath: '/tmp/quiet-zero', contextLimit: 0 });
  assert.deepEqual(hits.map(h => h.message.uuid), ['msg-text']);
  assert.equal(captured.length, 1);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${captured[0]}`).all('"needle"', '/tmp/quiet-zero', 20);
  const details = plan.map(row => String(row.detail));
  assert.ok(
    details.some(detail => /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(detail)),
    `expected rowid primary-key lookup in query plan, got: ${details.join(' | ')}`,
  );
  assert.ok(
    !details.some(detail => /sqlite_autoindex_messages_1/.test(detail)),
    `expected no secondary uuid index lookup in query plan, got: ${details.join(' | ')}`,
  );
  db.close();

  // Legacy/standalone messages_fts whose rowids diverge from messages.rowid must fall back to m.uuid = mf.uuid.
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, source TEXT DEFAULT 'claude');
    CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, type TEXT, parent_uuid TEXT, timestamp TEXT, role TEXT, text TEXT, content_type TEXT, is_meta INTEGER DEFAULT 0, visibility TEXT DEFAULT 'visible', model TEXT, is_sidechain INTEGER DEFAULT 0, agent_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cwd TEXT, skill TEXT, turn_duration_ms INTEGER, source TEXT DEFAULT 'claude', harness_kind TEXT);
    CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text);
  `);
  legacyDb.prepare("INSERT INTO sessions (id, title, project, project_path, started_at, ended_at) VALUES ('s-1', 'Legacy', 'p', '/p', '2026-06-10T10:00:00Z', '2026-06-10T10:05:00Z')").run();
  legacyDb.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (1, 'msg-wrong', 's-1', 'user', '2026-06-10T10:00:00Z', 'user', 'unrelated text', 'text')").run();
  legacyDb.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (42, 'msg-right', 's-1', 'user', '2026-06-10T10:01:00Z', 'user', 'legacy_nonce_token payload', 'text')").run();
  // Intentionally assign FTS rowid = 1 (colliding with msg-wrong) for msg-right.
  legacyDb.prepare("INSERT INTO messages_fts (rowid, uuid, session_id, text) VALUES (1, 'msg-right', 's-1', 'legacy_nonce_token payload')").run();

  const legacyApi = createQueryApi(legacyDb);
  const legacyHits = legacyApi.search('legacy_nonce_token', { contextLimit: 0 });
  assert.deepEqual(legacyHits.map(h => h.message.uuid), ['msg-right'], 'legacy standalone FTS must join by uuid, not mismatched rowid');
  const legacySessionHits = legacyApi.search('legacy_nonce_token', { sessionId: 's-1', contextLimit: 0 });
  assert.deepEqual(legacySessionHits.map(h => h.message.uuid), ['msg-right'], 'session-scoped legacy search filters m.session_id cleanly');
  assert.deepEqual(legacyApi.search('legacy_nonce_token', { sessionId: 's-other', contextLimit: 0 }), []);
  const resolved = resolveInvokingSessionId(legacyDb, 'legacy_nonce_token', {
    nowMs: Date.parse('2026-06-10T10:02:00Z'),
  });
  assert.equal(resolved, 's-1', 'nonce resolution on legacy standalone FTS must fall back to uuid join');
  legacyDb.close();
});

test('messagesFtsJoinOn handles quoted DDL, rejects comment spoofs and temp shadowing, invalidates cache on schema change, and search(sessionId) filters m.session_id', () => {
  const baseTables = `
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT, started_at TEXT, ended_at TEXT, source TEXT DEFAULT 'claude');
    CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, type TEXT, parent_uuid TEXT, timestamp TEXT, role TEXT, text TEXT, content_type TEXT, is_meta INTEGER DEFAULT 0, visibility TEXT DEFAULT 'visible', model TEXT, is_sidechain INTEGER DEFAULT 0, agent_id TEXT, input_tokens INTEGER, output_tokens INTEGER, cwd TEXT, skill TEXT, turn_duration_ms INTEGER, source TEXT DEFAULT 'claude', harness_kind TEXT);
  `;

  // 1. All SQLite quoting styles for content and content_rowid must enable rowid join.
  for (const [label, ftsOpts] of [
    ['single-quoted', "content='messages', content_rowid='rowid'"],
    ['double-quoted', 'content="messages", content_rowid="rowid"'],
    ['backtick-quoted', 'content=`messages`, content_rowid=`rowid`'],
    ['bracket-quoted', 'content=[messages], content_rowid=[rowid]'],
    ['unquoted', 'content=messages, content_rowid=rowid'],
  ]) {
    const db = new DatabaseSync(':memory:');
    db.exec(`${baseTables} CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text, ${ftsOpts});`);
    assert.equal(messagesFtsJoinOn(db), 'm.rowid = mf.rowid', label);
    db.close();
  }

  // 2. Standalone or contentless FTS with SQL comment or quoted-identifier spoofs must NOT use rowid join.
  for (const [label, ftsDdl] of [
    ['block-comment spoof', 'CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text /* content=messages, content_rowid=rowid */);'],
    ['line-comment spoof', 'CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text -- content=messages, content_rowid=rowid\n);'],
    ['quoted-identifier standalone spoof', 'CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text, "x content=messages, content_rowid=rowid" UNINDEXED);'],
  ]) {
    const db = new DatabaseSync(':memory:');
    db.exec(`${baseTables} ${ftsDdl}`);
    db.prepare("INSERT INTO sessions (id, title, project, project_path, started_at, ended_at) VALUES ('s-1', 'Spoof', 'p', '/p', '2026-06-10T10:00:00Z', '2026-06-10T10:05:00Z')").run();
    db.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (1, 'msg-wrong', 's-1', 'user', '2026-06-10T10:00:00Z', 'user', 'wrong payload', 'text')").run();
    db.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (42, 'msg-right', 's-1', 'user', '2026-06-10T10:01:00Z', 'user', 'spoof_token payload', 'text')").run();
    db.prepare("INSERT INTO messages_fts (rowid, uuid, session_id, text) VALUES (1, 'msg-right', 's-1', 'spoof_token payload')").run();
    assert.equal(messagesFtsJoinOn(db), 'm.uuid = mf.uuid', label);
    const hits = createQueryApi(db).search('spoof_token', { contextLimit: 0 });
    assert.deepEqual(hits.map(h => h.message.uuid), ['msg-right'], label);
    db.close();
  }
  // Contentless FTS5 (no messages_fts_content shadow table) with quoted-identifier spoof must also fall back.
  {
    const db = new DatabaseSync(':memory:');
    db.exec(`${baseTables} CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text, "x content=messages, content_rowid=rowid" UNINDEXED, content='');`);
    assert.equal(messagesFtsJoinOn(db), 'm.uuid = mf.uuid', 'contentless quoted-identifier spoof');
    db.close();
  }

  // 3. temp.messages_fts shadowing main external-content FTS must fall back to uuid join,
  //    including when created AFTER createQueryApi(db) has already cached a main rowid join.
  const BetterSqlite = createRequire(new URL('../app/package.json', import.meta.url))('better-sqlite3');
  {
    const db = new BetterSqlite(':memory:');
    db.exec(SCHEMA);
    db.prepare("INSERT INTO sessions (id, title, project, project_path, started_at, ended_at) VALUES ('s-1', 'Temp', 'p', '/p', '2026-06-10T10:00:00Z', '2026-06-10T10:05:00Z')").run();
    db.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (1, 'msg-wrong', 's-1', 'user', '2026-06-10T10:00:00Z', 'user', 'unrelated', 'text')").run();
    db.prepare("INSERT INTO messages (rowid, uuid, session_id, type, timestamp, role, text, content_type) VALUES (42, 'msg-right', 's-1', 'user', '2026-06-10T10:01:00Z', 'user', 'temp_shadow_token payload', 'text')").run();
    const api = createQueryApi(db);
    // Prime the cache with main external-content FTS (rowid join).
    assert.deepEqual(api.search('temp_shadow_token', { contextLimit: 0 }).map(h => h.message.uuid), ['msg-right']);
    // Now shadow messages_fts in temp with mismatched rowid=1 -> must invalidate via temp.schema_version!
    db.exec('CREATE VIRTUAL TABLE temp.messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text)');
    db.prepare("INSERT INTO temp.messages_fts (rowid, uuid, session_id, text) VALUES (1, 'msg-right', 's-1', 'temp_shadow_token payload')").run();
    assert.equal(messagesFtsJoinOn(db), 'm.uuid = mf.uuid');
    assert.deepEqual(api.search('temp_shadow_token', { contextLimit: 0 }).map(h => h.message.uuid), ['msg-right']);
    db.exec('DROP TABLE temp.messages_fts');

    // 4. Schema replacement in main on a reused better-sqlite3 handle must invalidate via main.schema_version.
    db.exec('DROP TRIGGER messages_fts_ai; DROP TRIGGER messages_fts_ad; DROP TRIGGER messages_fts_au; DROP TABLE messages_fts;');
    db.exec('CREATE VIRTUAL TABLE messages_fts USING fts5(uuid UNINDEXED, session_id UNINDEXED, text)');
    db.prepare("INSERT INTO messages_fts (rowid, uuid, session_id, text) VALUES (1, 'msg-right', 's-1', 'schema_swap_token payload')").run();
    assert.equal(messagesFtsJoinOn(db), 'm.uuid = mf.uuid');
    assert.deepEqual(api.search('schema_swap_token', { contextLimit: 0 }).map(h => h.message.uuid), ['msg-right']);
    db.close();
  }

  // 5. Session-scoped search() filters m.session_id (not mf.session_id) while keeping rowid PK join.
  {
    const db = searchDb();
    const captured = [];
    const trackedDb = new Proxy(db, {
      get(target, property) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (sql) => {
          if (sql.includes('FROM messages_fts mf')) captured.push(sql);
          return target.prepare(sql);
        };
      },
    });
    const api = createQueryApi(trackedDb);
    const hits = api.search('needle', { sessionId: 'sid-search', contextLimit: 0 });
    assert.deepEqual(hits.map(h => h.message.uuid), ['msg-text']);
    assert.equal(captured.length, 1);
    assert.match(captured[0], /\bm\.session_id=\?/);
    assert.doesNotMatch(captured[0], /\bmf\.session_id=\?/);
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${captured[0]}`).all('"needle"', 'sid-search', 20);
    assert.ok(plan.some(row => /SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(String(row.detail))));
    db.close();
  }
});

test('failures(), subagents(), workflowTree(), and overview() hoist prepared statements out of per-row loops on both node:sqlite and better-sqlite3', () => {
  const BetterSqlite = createRequire(new URL('../app/package.json', import.meta.url))('better-sqlite3');
  for (const [driverName, openMem] of [
    ['node:sqlite', () => new DatabaseSync(':memory:')],
    ['better-sqlite3', () => new BetterSqlite(':memory:')],
  ]) {
    const db = openMem();
    db.exec(SCHEMA);
    const insertSession = db.prepare(
      'INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertMsg = db.prepare(
      'INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, visibility, agent_id, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insertTc = db.prepare(
      'INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json) VALUES (?, ?, ?, ?, ?)',
    );
    const insertTr = db.prepare(
      'INSERT INTO tool_results (tool_use_id, message_uuid, session_id, content, is_error) VALUES (?, ?, ?, ?, ?)',
    );
    const insertSa = db.prepare(
      'INSERT INTO subagents (agent_id, session_id, agent_type, description) VALUES (?, ?, ?, ?)',
    );
    db.prepare('INSERT INTO workflows (run_id, session_id, task_id, timestamp, agent_count, status) VALUES (?, ?, ?, ?, ?, ?)')
      .run('run-1', 'sid-0', 'task-1', '2026-06-10T10:00:00Z', 4, 'done');
    const insertWa = db.prepare(
      'INSERT INTO workflow_agents (agent_id, run_id, session_id, agent_type, label) VALUES (?, ?, ?, ?, ?)',
    );

    for (let i = 0; i < 4; i++) {
      const sid = `sid-${i}`;
      insertSession.run(sid, `Session ${i}`, `proj-${i}`, `/tmp/proj-${i}`, `2026-06-1${i}T10:00:00Z`, `2026-06-1${i}T11:00:00Z`, `branch-${i}`, 'claude');
      insertMsg.run(`m-call-${i}`, sid, 'assistant', `2026-06-1${i}T10:01:00Z`, 'assistant', null, 'tool_use', 'visible', null, null, null);
      insertMsg.run(`m-res-${i}`, sid, 'user', `2026-06-1${i}T10:01:05Z`, 'user', null, 'tool_result', 'visible', null, null, null);
      insertMsg.run(`m-next-${i}`, sid, 'assistant', `2026-06-1${i}T10:01:10Z`, 'assistant', `recovered ${i}`, 'text', 'visible', null, null, null);
      insertTc.run(`tc-${i}`, `m-call-${i}`, sid, 'Bash', '{}');
      insertTr.run(`tc-${i}`, `m-res-${i}`, sid, `failed ${i}`, 1);
      insertSa.run(`sa-${i}`, sid, 'Explore', `subagent ${i}`);
      insertMsg.run(`m-sa-${i}`, sid, 'assistant', `2026-06-1${i}T10:02:00Z`, 'assistant', 'sa text', 'text', 'visible', `sa-${i}`, 10 + i, 5);
      insertWa.run(`wa-${i}`, 'run-1', 'sid-0', 'worker', `w${i}`);
      insertMsg.run(`m-wa-${i}`, 'sid-0', 'assistant', `2026-06-10T10:03:0${i}Z`, 'assistant', 'wa text', 'text', 'visible', `wa-${i}`, null, null);
    }

    const prepareCounts = new Map();
    const countedDb = new Proxy(db, {
      get(target, property) {
        if (property !== 'prepare') {
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (sql) => {
          const key = sql.replace(/\s+/g, ' ').trim();
          prepareCounts.set(key, (prepareCounts.get(key) ?? 0) + 1);
          return target.prepare(sql);
        };
      },
    });
    const api = createQueryApi(countedDb);

    prepareCounts.clear();
    const fails = api.failures({ limit: 10 });
    assert.equal(fails.length, 4, driverName);
    assert.equal(fails[0].nextMessages.length, 2, driverName);
    for (const [sql, count] of prepareCounts) {
      assert.equal(count, 1, `${driverName}: failures() prepared statement ${count} times: ${sql}`);
    }

    prepareCounts.clear();
    const sas = api.subagents({ limit: 10 });
    assert.equal(sas.length, 4, driverName);
    assert.ok(sas.every(row => row.messageCount === 1 && typeof row.total_tokens === 'number'), driverName);
    for (const [sql, count] of prepareCounts) {
      assert.equal(count, 1, `${driverName}: subagents() prepared statement ${count} times: ${sql}`);
    }

    prepareCounts.clear();
    const tree = api.workflowTree('run-1');
    assert.equal(tree.agents.length, 4, driverName);
    assert.ok(tree.agents.every(agent => agent.messageCount === 1), driverName);
    for (const [sql, count] of prepareCounts) {
      assert.equal(count, 1, `${driverName}: workflowTree() prepared statement ${count} times: ${sql}`);
    }

    prepareCounts.clear();
    const view = api.overview({ projectLimit: 10 });
    assert.equal(view.projects.length, 4, driverName);
    assert.ok(view.projects.every(project => project.recent_branches.length === 1), driverName);
    for (const [sql, count] of prepareCounts) {
      assert.equal(count, 1, `${driverName}: overview() prepared statement ${count} times: ${sql}`);
    }

    db.close();
  }
});
