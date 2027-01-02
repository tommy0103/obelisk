// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import {
  codexRootScope,
  createCodexProvider,
  defaultCodexHome,
} from '../packages/core/src/providers/codex.ts';
import { createConfiguredBuiltinProviderRuntime } from '../packages/core/src/provider-settings.ts';
import { createProviderIndexPlan, indexProviderPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { prepareRetainedSnapshot } from '../packages/core/src/snapshot.ts';
import { registerSessionQueryHandlers } from '../app/src/main/session-queries.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';
import { namedExportsOf } from './module-namespace.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const REAL_FIXTURE = new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url);
const REAL_PREFIX_FIXTURE = new URL('./fixtures/codex/real-rollout-structural-sanitized-prefix.jsonl', import.meta.url);

function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  return db;
}

function freshFileDb(t) {
  const dir = makeTempDir('obelisk-codex-readonly-query-');
  const path = join(dir, 'index.sqlite');
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const reader = new DatabaseSync(path, { readOnly: true });
  const close = () => { reader.close(); db.close(); };
  t.after(close);
  return { db, reader };
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) {
    values.push(step.value);
    step = gen.next();
  }
  return { values, ret: step.value };
}

function detailRows(db, sessionId) {
  return {
    session: db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId),
    messages: db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(sessionId),
    toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id=? ORDER BY id').all(sessionId),
    toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id=? ORDER BY tool_use_id').all(sessionId),
    subagents: db.prepare('SELECT * FROM subagents WHERE session_id=? ORDER BY agent_id').all(sessionId),
    workflows: [],
    summaries: db.prepare('SELECT * FROM summaries WHERE session_id=? ORDER BY id').all(sessionId),
  };
}

function dumpCodexState(db) {
  const q = (sql) => db.prepare(sql).all();
  return {
    sessions: q("SELECT id, title, project, started_at, ended_at, git_branch, version, message_count, jsonl_path, source FROM sessions WHERE source='codex' ORDER BY id"),
    messages: q("SELECT uuid, session_id, type, parent_uuid, timestamp, role, text, content_type, is_meta, visibility, model, is_sidechain, agent_id, input_tokens, output_tokens, turn_duration_ms, cwd, skill, source FROM messages WHERE source='codex' ORDER BY uuid"),
    toolCalls: q("SELECT id, message_uuid, session_id, name, presentation, input_json, file_path FROM tool_calls WHERE session_id LIKE 'codex:%' ORDER BY id"),
    toolResults: q("SELECT tool_use_id, message_uuid, session_id, content, file_path, is_error FROM tool_results WHERE session_id LIKE 'codex:%' ORDER BY tool_use_id"),
    subagents: q("SELECT agent_id, session_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens FROM subagents WHERE session_id LIKE 'codex:%' ORDER BY agent_id"),
  };
}

function writeRollout(rootDir, {
  id = '019ed000-0000-7000-8000-000000000501',
  subdir = join('sessions', '2026', '06', '15'),
  filename = `rollout-2026-06-15T10-00-00-${id}.jsonl`,
  cwd = '/tmp/codex-multi-root',
  userText = 'hello from codex',
  assistantText = 'reply from codex',
  callId = 'call_shared_1',
  parentThreadId = null,
  agentRole = null,
  compressed = false,
} = {}) {
  const dir = join(rootDir, subdir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, compressed ? `${filename}.zst` : filename);
  const metaPayload = {
    id,
    timestamp: '2026-06-15T10:00:00Z',
    cwd,
    cli_version: '1.0',
    ...(parentThreadId
      ? { source: { subagent: { thread_spawn: { parent_thread_id: parentThreadId, agent_role: agentRole || 'worker', agent_nickname: 'Helper' } } } }
      : {}),
  };
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: metaPayload }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: userText } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:02Z', payload: { type: 'agent_message', message: assistantText } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-06-15T10:00:03Z', payload: { type: 'function_call', call_id: callId, name: 'shell', arguments: '{"cmd":"pwd"}' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-06-15T10:00:04Z', payload: { type: 'function_call_output', call_id: callId, output: cwd } }),
  ];
  const content = `${lines.join('\n')}\n`;
  writeFileSync(target, compressed ? zstdCompressSync(Buffer.from(content, 'utf8')) : content);
  return target;
}

function realRolloutId() {
  return JSON.parse(readFileSync(REAL_FIXTURE, 'utf8').split('\n')[0]).payload.id;
}

test('CODEX_HOME resolution supports absolute, tilde, relative, blank, and unset overrides', () => {
  const home = makeTempDir('obelisk-codex-home-');
  const cwd = join(home, 'workspace');
  mkdirSync(cwd, { recursive: true });

  assert.equal(defaultCodexHome({ env: {}, homeDir: home, cwd }), join(home, '.codex'));
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: '   ' }, homeDir: home, cwd }), join(home, '.codex'));
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: '~' }, homeDir: home, cwd }), home);
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: '~/custom-codex' }, homeDir: home, cwd }), join(home, 'custom-codex'));
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: '~\\win-codex' }, homeDir: home, cwd }), join(home, 'win-codex'));
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: './rel-codex' }, homeDir: home, cwd }), resolve(cwd, './rel-codex'));
  const absoluteCodex = join(home, 'absolute-codex');
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: absoluteCodex }, homeDir: home, cwd }), absoluteCodex);
  assert.equal(defaultCodexHome({ env: { CODEX_HOME: '/abs/codex' }, homeDir: home, cwd }), resolve(cwd, '/abs/codex'));
});

test('explicit real and symlink roots discover one physical Codex store with a stable scope', () => {
  const home = makeTempDir('obelisk-codex-alias-');
  const realRoot = join(home, 'real-codex');
  const aliasRoot = join(home, 'alias-codex');
  const file = writeRollout(realRoot, { id: '019ed000-0000-7000-8000-000000000111' });
  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const provider = createCodexProvider({ roots: [aliasRoot, realRoot], homeDir: home });
  const units = provider.discover({ lastCursor: () => null });
  assert.deepEqual(units.map(unit => unit.key), [file]);
  assert.equal(units[0].sessionId, `codex:${codexRootScope(realRoot, home)}:019ed000-0000-7000-8000-000000000111`);
  assert.deepEqual(provider.discover({ lastCursor: () => null, changedPaths: [join(aliasRoot, 'sessions', '2026', '06', '15', basename(file))] }).map(unit => unit.key), [file]);
});

// Project the pre-deduplication adapter's lexical identities and cursor keys.
function legacyAliasProvider(aliasRoot) {
  const provider = createCodexProvider({ rootDir: aliasRoot });
  const scope = `${basename(aliasRoot)}-${createHash('sha256').update(`codex-root-v1\0${resolve(aliasRoot)}`).digest('hex').slice(0, 8)}`;
  return {
    scope,
    provider: {
      ...provider,
      discover: ctx => provider.discover(ctx).map(unit => ({
        ...unit,
        sessionId: `codex:${scope}:${unit.sessionId.slice('codex:'.length)}`,
        meta: { ...unit.meta, rootScope: scope, storeSuffix: undefined },
      })),
    },
  };
}

function planCodex(db, provider, options) {
  return createProviderIndexPlan(db, createProviderRegistry([provider]), options);
}

function beforeStoreCheckpoints(provider) {
  return {
    ...provider,
    discover: ctx => provider.discover(ctx).map(unit => ({ ...unit, meta: { ...unit.meta, storeSuffix: undefined } })),
  };
}

test('nested configured root does not inherit its parent root history', () => {
  const home = makeTempDir('obelisk-nested-independent-codex-');
  const outer = join(home, 'outer');
  const inner = join(outer, 'inner');
  const parent = '019ed000-0000-7000-8000-000000000711';
  const child = '019ed000-0000-7000-8000-000000000712';
  writeRollout(inner, { id: parent, userText: 'inner original user prompt' });
  writeRollout(outer, { id: parent, userText: 'outer distinct user prompt' });
  writeRollout(outer, { id: child, parentThreadId: parent, userText: 'outer child' });
  const db = freshDb();
  const single = createCodexProvider({ rootDir: inner, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, single) }).complete, true);
  const bare = `codex:${parent}`;
  db.prepare(`INSERT INTO memories (id, session_id, project, message_start, message_end, path, summary, created_at)
    VALUES ('mem-1', ?, 'proj', ?, ?, 'note.md', 'original inner', '2026-06-15T10:00:00Z')`).run(bare, `${bare}:000002`, `${bare}:000002`);
  const multi = createCodexProvider({ roots: [outer], homeDir: home });
  const outcome = indexProviderPlanStrict({ db, plan: planCodex(db, multi) });
  const rows = db.prepare("SELECT session_id, text FROM messages WHERE role='user' ORDER BY session_id").all();
  const memory = db.prepare("SELECT session_id, message_start FROM memories WHERE id='mem-1'").get();
  assert.equal(outcome.complete, true);
  assert.ok(rows.some(row => row.session_id === bare && row.text === 'inner original user prompt'));
  assert.equal(memory.session_id, bare);
  assert.equal(rows.length, 3);
  db.close();
});

test('APFS birthtime clamp during append keeps family replay incremental', async t => {
  const home = makeTempDir('obelisk-codex-clamp-family-');
  const parent = '019ed000-0000-7000-8000-000000000731';
  const child = '019ed000-0000-7000-8000-000000000732';
  const root = join(home, '.codex');
  const path = writeRollout(root, { id: parent, userText: 'parent before clamp' });
  const childPath = writeRollout(root, { id: child, parentThreadId: parent, userText: 'old child' });
  let clamp = false;
  let rawReadBytes = 0;
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync,
      readSync: (...args) => {
        const count = readSync(...args);
        rawReadBytes += count;
        return count;
      },
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (!options?.bigint || target !== path) return result;
        const boundary = result.birthtimeNs / 1_000_000n * 1_000_000n;
        return Object.assign(result, { birthtimeNs: clamp ? boundary : boundary + 150_000n });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: mockProvider } = await import('../packages/core/src/providers/codex.ts?apfs-clamp-family');
  const db = freshDb();
  const provider = mockProvider({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  clamp = true;
  appendFileSync(path, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'user_message', message: 'appended prompt' } })}\n`);
  const plan = planCodex(db, provider, { changedPaths: [path] });
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='appended prompt'").get().n, 1);
  assert.deepEqual(plan.items.map(({ unit }) => unit.key), [path]);
  assert.equal(plan.items[0].unit.meta.forceSnapshot, undefined);
  renameSync(childPath, join(home, 'offline-child.jsonl'));
  appendFileSync(path, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:06Z', payload: { type: 'user_message', message: 'second appended prompt' } })}\n`);
  const secondPlan = planCodex(db, provider, { changedPaths: [path, childPath] });
  const secondOutcome = indexProviderPlanStrict({ db, plan: secondPlan });
  assert.equal(secondOutcome.complete, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='old child'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='second appended prompt'").get().n, 1);
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(`codex:${parent}`);
  const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor;
  rawReadBytes = 0;
  assert.match(provider.raw({ source: 'codex', messageUuid: `codex:${parent}:000002`, agentId: null, session, cursor })?.text ?? '', /parent before clamp/);
  assert.ok(rawReadBytes < 1_000_000, `raw lookup verifies only the needed prefix chunk (${rawReadBytes} bytes)`);
  db.close();
});

test('native APFS birthtime clamp preserves an offline child projection', { skip: process.platform !== 'darwin' }, t => {
  const home = makeTempDir('obelisk-native-apfs-family-');
  const root = join(home, '.codex');
  const parent = '019ed000-0000-7000-8000-000000000753';
  const child = '019ed000-0000-7000-8000-000000000754';
  const path = writeRollout(root, { id: parent, userText: 'parent before native clamp' });
  const childPath = writeRollout(root, { id: child, parentThreadId: parent, userText: 'last cached child prompt' });
  const db = freshDb();
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  renameSync(childPath, join(home, 'offline-child.jsonl'));
  const before = statSync(path, { bigint: true });
  appendFileSync(path, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:06Z', payload: { type: 'user_message', message: 'native appended prompt' } })}\n`);
  utimesSync(path, new Date(Number(before.atimeMs)), new Date(Number(before.birthtimeNs / 1_000_000n)));
  const after = statSync(path, { bigint: true });
  if (after.birthtimeNs >= before.birthtimeNs) {
    t.skip('native filesystem did not clamp birthtime for this append');
    db.close();
    return;
  }
  const outcome = indexProviderPlanStrict({ db, plan: planCodex(db, provider, { changedPaths: [path, childPath] }) });
  assert.equal(outcome.complete, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='last cached child prompt'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='native appended prompt'").get().n, 1);
  db.close();
});

test('raw lookup verifies only the first hashed chunk for an early line in a long zero-birthtime rollout', async t => {
  let source;
  let tracked = false;
  let bytesRead = 0;
  const mock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync,
      readSync: (...args) => {
        const count = readSync(...args);
        if (tracked) bytesRead += count;
        return count;
      },
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (options?.bigint && source && basename(target) === basename(source)) result.birthtimeNs = 0n;
        return result;
      },
    },
  });
  t.after(() => mock.restore());
  const { createCodexProvider: mockedProvider } = await import('../packages/core/src/providers/codex.ts?raw-bounded-zero-birthtime');
  const home = makeTempDir('obelisk-raw-bounded-prefix-');
  const root = join(home, 'real');
  const alias = join(home, 'alias');
  source = writeRollout(root, { id: '019ed000-0000-7000-8000-000000000861', userText: 'early raw target' });
  const padding = `${JSON.stringify({ type: 'unrecognized', payload: { padding: 'x'.repeat(4096) } })}\n`;
  appendFileSync(source, padding.repeat(4096));
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const provider = mockedProvider({ rootDir: alias, homeDir: home });
  const { db, reader } = freshFileDb(t);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  const query = createQueryApi(reader, { providerRegistry: createProviderRegistry([provider]) });
  const messageId = 'codex:019ed000-0000-7000-8000-000000000861:000002';
  tracked = true;
  assert.match(query.raw(messageId)?.text ?? '', /early raw target/);
  const firstLookupBytes = bytesRead;
  assert.ok(firstLookupBytes <= 8 * 1024 * 1024);
  bytesRead = 0;
  appendFileSync(source, '\n');
  assert.match(query.raw(messageId)?.text ?? '', /early raw target/);
  tracked = false;
  assert.equal(bytesRead, 8 * 1024 * 1024);
});

test('raw lookup reads a newly indexed message ordinal after cooperative append', () => {
  const home = makeTempDir('obelisk-raw-new-ordinal-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000862';
  const source = writeRollout(root, { id, userText: 'before append' });
  const db = freshDb();
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  appendFileSync(source, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'user_message', message: 'new raw ordinal' } })}\n`);
  const indexed = indexProviderPlanStrict({ db, plan: planCodex(db, provider, { changedPaths: [source] }) });
  assert.equal(indexed.complete, true);
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(`codex:${id}`);
  const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(source).cursor;
  assert.match(provider.raw({ source: 'codex', messageUuid: `codex:${id}:000006`, agentId: null, session, cursor })?.text ?? '', /new raw ordinal/);
  db.close();
});

test('raw lookup reads indexed compressed Codex messages', () => {
  const home = makeTempDir('obelisk-raw-compressed-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000863';
  const source = writeRollout(root, { id, subdir: 'archived_sessions', compressed: true, userText: 'compressed raw message' });
  const db = freshDb();
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(`codex:${id}`);
  const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(source).cursor;
  assert.match(provider.raw({ source: 'codex', messageUuid: `codex:${id}:000002`, agentId: null, session, cursor })?.text ?? '', /compressed raw message/);
  db.close();
});

test('bare replay excludes children whose default parent is not being reclaimed', () => {
  const home = makeTempDir('obelisk-codex-bare-replay-orphan-');
  const old = join(home, 'old');
  const defaultRoot = join(home, '.codex');
  const parent = '019ed000-0000-7000-8000-000000000741';
  const child = '019ed000-0000-7000-8000-000000000742';
  writeRollout(old, { id: parent, userText: 'old parent' });
  writeRollout(defaultRoot, { id: child, parentThreadId: parent, userText: 'orphan from default' });
  const db = freshDb();
  const provider = createCodexProvider({ rootDir: old, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  const multi = createCodexProvider({ roots: [old, defaultRoot], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, multi) }).complete, true);
  const orphans = db.prepare("SELECT session_id, text FROM messages WHERE role='user' AND NOT EXISTS(SELECT 1 FROM sessions WHERE sessions.id = messages.session_id)").all();
  assert.equal(orphans.length, 0);
  db.close();
});

test('strict parent rewrite stages its complete known family', () => {
  const home = makeTempDir('obelisk-codex-strict-parent-rewrite-');
  const root = join(home, '.codex');
  const parent = '019ed000-0000-7000-8000-000000000781';
  const child = '019ed000-0000-7000-8000-000000000782';
  const parentPath = writeRollout(root, { id: parent, userText: 'old parent' });
  writeRollout(root, { id: child, parentThreadId: parent, userText: 'cached child' });
  const db = freshDb();
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  writeFileSync(parentPath, `${JSON.stringify({ type: 'session_meta', timestamp: '2026-06-15T10:00:00Z', payload: { id: parent, cwd: '/tmp/codex-multi-root' } })}\n${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:01Z', payload: { type: 'user_message', message: 'rewritten parent with more bytes than before and changed prefix' } })}\n`);
  const plan = planCodex(db, provider, { readMode: 'strict' });
  assert.equal(plan.items.length, 1);
  assert.ok(plan.items[0].unit.atomicGroup);
  assert.equal(plan.items[0].unit.meta.forceSnapshot, true);
  const indexed = indexProviderPlanStrict({ db, plan });
  assert.equal(indexed.complete, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='cached child'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text='rewritten parent with more bytes than before and changed prefix'").get().n, 1);
  db.close();
});

test('legacy root allows a rollout rewrite when the original source remains in its directory', () => {
  const home = makeTempDir('obelisk-codex-legacy-rewrite-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000133';
  const source = writeRollout(root, { id, userText: 'old default rollout' });
  const db = freshDb();
  const previous = beforeStoreCheckpoints(createCodexProvider({ rootDir: root, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, previous) }).complete, true);
  renameSync(source, `${source}.old`);
  writeRollout(root, { id, userText: 'rewritten default rollout' });
  const next = createCodexProvider({ roots: [root], homeDir: home });
  const plan = planCodex(db, next);
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  const query = createQueryApi(db, { providerRegistry: createProviderRegistry([next]) });
  assert.match(query.raw(`codex:${id}:000002`)?.text ?? '', /rewritten default rollout/);
  db.close();
});

test('verifying an unchanged legacy rollout permits a later replacement without a backup', () => {
  const home = makeTempDir('obelisk-codex-store-backfill-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000138';
  const source = writeRollout(root, { id, userText: 'old verified rollout' });
  const db = freshDb();
  const previous = beforeStoreCheckpoints(createCodexProvider({ rootDir: root, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, previous) }).complete, true);
  const next = createCodexProvider({ roots: [root], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, next) }).complete, true);
  renameSync(source, `${source}.old`);
  writeRollout(root, { id, userText: 'new verified rollout' });
  unlinkSync(`${source}.old`);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, next) }).complete, true);
  const query = createQueryApi(db, { providerRegistry: createProviderRegistry([next]) });
  assert.match(query.raw(`codex:${id}:000002`)?.text ?? '', /new verified rollout/);
  db.close();
});

test('legacy physical custom root migrates atomically when adding the physical default', () => {
  const home = makeTempDir('obelisk-codex-legacy-physical-custom-');
  const custom = join(home, 'custom');
  const defaultRoot = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000134';
  writeRollout(custom, { id, userText: 'old custom rollout' });
  writeRollout(defaultRoot, { id, userText: 'new default rollout' });
  const db = freshDb();
  const previous = beforeStoreCheckpoints(createCodexProvider({ rootDir: custom, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, previous) }).complete, true);
  const next = createCodexProvider({ roots: [defaultRoot, custom], homeDir: home });
  const plan = planCodex(db, next);
  assert.equal(new Set(plan.items.map(({ unit }) => unit.atomicGroup)).size, 1);
  assert.ok(plan.items.every(({ unit }) => unit.atomicGroup !== undefined));
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  const messages = db.prepare('SELECT session_id FROM messages WHERE text=?');
  assert.equal(messages.get('old custom rollout').session_id, `codex:${codexRootScope(custom, home)}:${id}`);
  assert.equal(messages.get('new default rollout').session_id, `codex:${id}`);
  db.close();
});

test('a stale custom-root guardian is retracted before the default publishes the same bare ID', () => {
  const home = makeTempDir('obelisk-codex-guardian-ownership-');
  const custom = join(home, 'custom');
  const defaultRoot = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000139';
  const path = writeRollout(custom, { id, userText: 'stale guardian' });
  const lines = readFileSync(path, 'utf8').split('\n');
  const meta = JSON.parse(lines[0]);
  meta.payload.source = { subagent: { other: 'guardian' } };
  lines[0] = JSON.stringify(meta);
  writeFileSync(path, lines.join('\n'));
  writeRollout(defaultRoot, { id, userText: 'real default rollout' });
  const db = freshDb();
  const bareId = `codex:${id}`;
  db.prepare("INSERT INTO sessions (id, jsonl_path, source) VALUES (?, ?, 'codex')").run(bareId, path);
  db.prepare('INSERT INTO subagents (agent_id, session_id) VALUES (?, ?)').run(bareId, bareId);
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 2)').run(path, statSync(path).mtimeMs);
  const next = createCodexProvider({ roots: [defaultRoot, custom], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, next) }).complete, true);
  assert.equal(db.prepare('SELECT session_id FROM messages WHERE text=?').get('real default rollout').session_id, bareId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM subagents').get().count, 0);
  const fresh = freshDb();
  assert.equal(indexProviderPlanStrict({ db: fresh, plan: planCodex(fresh, next) }).complete, true);
  assert.deepEqual(dumpCodexState(db), dumpCodexState(fresh));
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, next) }).complete, true);
  assert.deepEqual(dumpCodexState(db), dumpCodexState(fresh));
  fresh.close();
  db.close();
});

test('retargeting the same single-root spelling preserves legacy bare history', t => {
  const home = makeTempDir('obelisk-codex-single-root-retarget-');
  const root = join(home, '.codex');
  const first = join(home, 'first');
  const second = join(home, 'second');
  const id = '019ed000-0000-7000-8000-000000000137';
  writeRollout(first, { id, userText: 'first single store' });
  writeRollout(second, { id, userText: 'second single store' });
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(first, root, aliasType);
  const { db, reader } = freshFileDb(t);
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  const previous = beforeStoreCheckpoints(provider);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, previous) }).complete, true);
  unlinkSync(root);
  symlinkSync(second, root, aliasType);
  const plan = planCodex(db, provider, { force: true });
  assert.equal(plan.incompleteProviders.has('codex'), true);
  assert.equal(plan.items.length, 0);
  const uuid = `codex:${id}:000002`;
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get(uuid).text, 'first single store');
  assert.equal(createQueryApi(reader, { providerRegistry: createProviderRegistry([provider]) }).raw(uuid), null);
  unlinkSync(root);
  symlinkSync(first, root, aliasType);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
});

test('raw verifies legacy parent and child content without changing their checkpoints', t => {
  const home = makeTempDir('obelisk-codex-legacy-raw-hash-');
  const root = join(home, '.codex');
  const parentId = '019ed000-0000-7000-8000-000000000139';
  const childId = '019ed000-0000-7000-8000-000000000140';
  const parentPath = writeRollout(root, { id: parentId, userText: 'original parent' });
  const childPath = writeRollout(root, {
    id: childId, parentThreadId: parentId, userText: 'original child',
  });
  const { db, reader } = freshFileDb(t);
  const provider = createCodexProvider({ roots: [root], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  const cursorAt = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?');
  const upsertCursor = db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)');
  const initialRootCursor = cursorAt.get(parentPath).cursor;
  const initialStoreTail = initialRootCursor.slice(initialRootCursor.indexOf(':codex-store-v1:'));
  const initialRootState = JSON.parse(
    Buffer.from(initialRootCursor.split(':codex-store-v1:')[0].split(':')[5], 'base64url').toString('utf8'),
  );
  upsertCursor.run(childPath, `${initialRootState.treeMembers[childPath]}${initialStoreTail}`);
  const legacy = (path, device, inode) => {
    const parts = cursorAt.get(path).cursor.split(':');
    const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
    assert.equal(state.verifiedPrefix, true);
    delete state.sourceIdentityEncoding;
    delete state.rootTreeV1;
    delete state.treeMembers;
    delete state.treeSpawnDir;
    delete state.pendingSpawnPaths;
    state.dev = device;
    state.sourceInode = inode;
    parts[4] = inode;
    parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
    const cursor = parts.join(':');
    upsertCursor.run(path, cursor);
    return cursor;
  };
  const parentCursor = legacy(parentPath, '0', '0');
  const childCursor = legacy(childPath, String(statSync(childPath).dev), '9007199254740992');
  const query = createQueryApi(reader, { providerRegistry: createProviderRegistry([provider]) });
  const parentUuid = `codex:${parentId}:000002`;
  const childUuid = `codex:${childId}:000002`;
  assert.match(query.raw(parentUuid)?.text ?? '', /original parent/);
  assert.match(query.raw(childUuid)?.text ?? '', /original child/);

  const childSource = readFileSync(childPath, 'utf8');
  appendFileSync(childPath, childSource.split('\n')[1] + '\n');
  assert.match(query.raw(childUuid)?.text ?? '', /original child/);
  const { atime, mtime } = statSync(childPath);
  writeFileSync(childPath, childSource.replace('original child', 'replaced child'));
  utimesSync(childPath, atime, mtime);
  assert.equal(query.raw(childUuid), null);
  assert.match(query.raw(parentUuid)?.text ?? '', /original parent/);
  assert.equal(cursorAt.get(parentPath).cursor, parentCursor);
  assert.equal(cursorAt.get(childPath).cursor, childCursor);
});

test('raw follows an indexed transcript directory alias and rejects a redirected rollout file', () => {
  const home = makeTempDir('obelisk-codex-sessions-alias-');
  const root = join(home, '.codex');
  const external = join(home, 'external');
  const parentId = '019ed000-0000-7000-8000-000000000135';
  const childId = '019ed000-0000-7000-8000-000000000136';
  const parent = writeRollout(external, { id: parentId, userText: 'linked parent' });
  writeRollout(external, { id: childId, parentThreadId: parentId, userText: 'linked child' });
  mkdirSync(root);
  symlinkSync(join(external, 'sessions'), join(root, 'sessions'), process.platform === 'win32' ? 'junction' : 'dir');
  const db = freshDb();
  const provider = createCodexProvider({ roots: [root], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
  const query = createQueryApi(db, { providerRegistry: createProviderRegistry([provider]) });
  const parentUuid = `codex:${parentId}:000002`;
  const childUuid = `codex:${childId}:000002`;
  assert.match(query.raw(parentUuid)?.text ?? '', /linked parent/);
  assert.match(query.raw(childUuid)?.text ?? '', /linked child/);
  if (process.platform !== 'win32') {
    const moved = join(home, basename(parent));
    renameSync(parent, moved);
    symlinkSync(moved, parent);
    assert.equal(query.raw(parentUuid), null);
  }
  db.close();
});

test('legacy standalone alias child retraction commits with the migrated parent and all contributors', () => {
  const home = makeTempDir('obelisk-codex-alias-rekey-');
  const realRoot = join(home, 'real-codex');
  const aliasRoot = join(home, 'alias-codex');
  const parentId = '019ed000-0000-7000-8000-000000000121';
  const childId = '019ed000-0000-7000-8000-000000000122';
  const parentPath = writeRollout(realRoot, { id: parentId, userText: 'parent' });
  const childPath = writeRollout(realRoot, { id: childId, userText: 'standalone child' });
  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const legacy = legacyAliasProvider(aliasRoot);
  const oldParent = `codex:${legacy.scope}:${parentId}`;
  const oldChild = `codex:${legacy.scope}:${childId}`;
  const db = freshDb();
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, legacy.provider) }).complete, true);
  writeRollout(realRoot, { id: childId, parentThreadId: parentId, userText: 'merged child' });

  const provider = createCodexProvider({ roots: [aliasRoot, realRoot], homeDir: home });
  const plan = planCodex(db, provider, { changedPaths: [parentPath] });
  assert.equal(plan.items.length, 1);
  const parent = plan.items.find(({ unit }) => unit.key === parentPath).unit;
  assert.ok(parent.atomicGroup);
  assert.ok(parent.meta.members.some(m => m.path === childPath));
  assert.deepEqual(new Set(parent.retractSessionIds), new Set([oldParent, oldChild]));
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  assert.deepEqual(db.prepare('SELECT id FROM sessions ORDER BY id').all().map(row => row.id), [parent.sessionId]);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?').get(parent.sessionId, 'merged child'));
  assert.equal(db.prepare('SELECT 1 FROM messages WHERE text=?').get('standalone child'), undefined);
  db.close();
});

test('legacy child raw lookup and first refresh work after dropping a live alias from settings', () => {
  const home = makeTempDir('obelisk-codex-unconfigured-alias-');
  const realRoot = join(home, 'real-codex');
  const aliasRoot = join(home, 'alias-codex');
  const parentId = realRolloutId();
  const childId = '019ed000-0000-7000-8000-000000000124';
  const parentDir = join(realRoot, 'sessions', '2026', '06', '15');
  mkdirSync(parentDir, { recursive: true });
  const parentPath = join(parentDir, `rollout-${parentId}.jsonl`);
  copyFileSync(REAL_FIXTURE, parentPath);
  writeRollout(realRoot, { id: childId, parentThreadId: parentId, userText: 'legacy child message' });
  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const legacy = legacyAliasProvider(aliasRoot);
  const db = freshDb();
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, legacy.provider) }).complete, true);
  const oldParent = `codex:${legacy.scope}:${parentId}`;
  const oldChild = `codex:${legacy.scope}:${childId}`;
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(oldParent);
  const { cursor } = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(session.jsonl_path);

  const provider = createCodexProvider({ roots: [realRoot], homeDir: home });
  assert.match(provider.raw({
    source: 'codex', messageUuid: `${oldChild}:000002`, agentId: oldChild, session, cursor,
    cursorForPath: path => db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path)?.cursor ?? null,
  })?.text ?? '', /legacy child message/);
  const plan = planCodex(db, provider, { changedPaths: [parentPath] });
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  const newParent = `codex:${codexRootScope(realRoot, home)}:${parentId}`;
  assert.deepEqual(db.prepare('SELECT id FROM sessions').all().map(row => row.id), [newParent]);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?').get(newParent, 'legacy child message'));
  assert.equal(planCodex(db, provider).items.length, 0);
  db.close();
});

test('legacy child raw evidence and family migration require the indexed child source', async t => {
  const home = makeTempDir('obelisk-codex-alias-child-source-');
  const firstRoot = join(home, 'first-codex');
  const secondRoot = join(home, 'second-codex');
  const aliasRoot = join(home, 'alias-codex');
  const parentId = realRolloutId();
  const childId = '019ed000-0000-7000-8000-000000000124';
  const originalChild = `original child ${'x'.repeat(10_010)} end`;
  const childPath = writeRollout(firstRoot, { id: childId, parentThreadId: parentId, userText: originalChild });
  const parentPath = join(firstRoot, 'sessions', '2026', '06', '15', `rollout-${parentId}.jsonl`);
  copyFileSync(REAL_FIXTURE, parentPath);
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(firstRoot, aliasRoot, aliasType);
  const legacy = legacyAliasProvider(aliasRoot);
  const { db, reader } = freshFileDb(t);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, legacy.provider) }).complete, true);
  const childUuid = `codex:${legacy.scope}:${childId}:000002`;
  const next = createCodexProvider({ roots: [firstRoot], homeDir: home });
  const raw = provider => createQueryApi(reader, { providerRegistry: createProviderRegistry([provider]) }).raw(childUuid);
  const handlers = new Map();
  registerSessionQueryHandlers({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    getDb: () => db,
    getRuntimePaths: () => ({ providerRegistry: createProviderRegistry([next]), providerRoots: {} }),
    getIndexerWorker: () => null,
    runAppDbWrite: () => false,
  });
  const fullText = () => handlers.get('db:getMessageFullText')(null, childUuid);
  const cachedText = db.prepare('SELECT text FROM messages WHERE uuid=?').get(childUuid).text;
  assert.notEqual(cachedText, originalChild);
  assert.match(raw(next)?.text ?? '', /original child/);
  db.prepare('UPDATE index_state SET replay_required = 1 WHERE jsonl_path LIKE ?').run(`%${basename(childPath)}`);
  assert.match(raw(next)?.text ?? '', /original child/);
  assert.equal(await fullText(), originalChild);
  appendFileSync(childPath, '\n');
  assert.match(raw(next)?.text ?? '', /original child/);
  renameSync(childPath, `${childPath}.old`);
  writeRollout(firstRoot, { id: childId, parentThreadId: parentId, userText: 'replacement child' });
  assert.equal(raw(next), null);
  assert.equal(await fullText(), cachedText);

  const otherChild = writeRollout(secondRoot, { id: childId, parentThreadId: parentId, userText: 'other store child' });
  linkSync(parentPath, join(otherChild, '..', basename(parentPath)));
  unlinkSync(aliasRoot);
  symlinkSync(secondRoot, aliasRoot, aliasType);
  const retargeted = createCodexProvider({ roots: [aliasRoot], homeDir: home });
  assert.equal(raw(retargeted), null);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, retargeted) }).complete, false);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE uuid=? AND text=?').get(childUuid, cachedText));
});

test('retargeting a legacy alias cannot reassign its cached history or expose another store via raw lookup', () => {
  const home = makeTempDir('obelisk-codex-retargeted-alias-');
  const firstRoot = join(home, 'first-codex');
  const secondRoot = join(home, 'second-codex');
  const aliasRoot = join(home, 'alias-codex');
  const parentId = '019ed000-0000-7000-8000-000000000125';
  const childId = '019ed000-0000-7000-8000-000000000126';
  for (const [root, text] of [[firstRoot, 'first store'], [secondRoot, 'second store']]) {
    writeRollout(root, { id: parentId, userText: text });
    writeRollout(root, { id: childId, parentThreadId: parentId, userText: `${text} child` });
  }
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(firstRoot, aliasRoot, aliasType);
  const legacy = legacyAliasProvider(aliasRoot);
  const db = freshDb();
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, legacy.provider) }).complete, true);

  unlinkSync(aliasRoot);
  symlinkSync(secondRoot, aliasRoot, aliasType);
  const provider = createCodexProvider({ roots: [aliasRoot, secondRoot], homeDir: home });
  const oldParent = `codex:${legacy.scope}:${parentId}`;
  const oldChild = `codex:${legacy.scope}:${childId}`;
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(oldParent);
  const { cursor } = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(session.jsonl_path);
  assert.equal(provider.raw({
    source: 'codex', messageUuid: `${oldChild}:000002`, agentId: oldChild, session, cursor,
  }), null);

  const forcePlan = planCodex(db, provider, { force: true });
  assert.deepEqual(forcePlan.retainedSessions.map(row => row.sessionId), [oldParent]);
  const plan = planCodex(db, provider);
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
  const newParent = `codex:${codexRootScope(secondRoot, home)}:${parentId}`;
  const hasMessage = db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?');
  assert.ok(hasMessage.get(oldParent, 'first store child'));
  assert.ok(hasMessage.get(newParent, 'second store child'));
  assert.equal(hasMessage.get(oldParent, 'second store child'), undefined);
  db.close();
});

for (const [replacement, legacy] of [['alias', false], ['directory', false], ['alias', true], ['directory', true]]) {
test(`replacing the ${legacy ? 'legacy' : 'canonical'} default Codex alias with a different ${replacement} preserves bare ID ownership`, t => {
  const home = makeTempDir('obelisk-codex-retargeted-default-');
  const firstRoot = join(home, 'first-codex');
  const secondRoot = join(home, 'second-codex');
  const aliasRoot = join(home, '.codex');
  const parentId = '019ed000-0000-7000-8000-000000000127';
  const childId = '019ed000-0000-7000-8000-000000000128';
  for (const [root, text] of [[firstRoot, 'first default'], [secondRoot, 'second default']]) {
    writeRollout(root, { id: parentId, userText: text });
    writeRollout(root, { id: childId, parentThreadId: parentId, userText: `${text} child` });
  }
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(firstRoot, aliasRoot, aliasType);
  const { db, reader } = freshFileDb(t);
  const initial = legacy ? beforeStoreCheckpoints(createCodexProvider({ rootDir: aliasRoot, homeDir: home }))
    : createCodexProvider({ roots: [aliasRoot], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, initial) }).complete, true);
  const bareParent = `codex:${parentId}`;
  const bareChild = `codex:${childId}`;
  const rawChild = provider => createQueryApi(reader, { providerRegistry: createProviderRegistry([provider]) }).raw(`${bareChild}:000002`);

  unlinkSync(aliasRoot);
  if (replacement === 'alias') symlinkSync(secondRoot, aliasRoot, aliasType);
  else renameSync(secondRoot, aliasRoot);
  const next = createCodexProvider({ roots: [aliasRoot], homeDir: home });
  if (legacy) assert.equal(rawChild(next), null);
  else assert.match(rawChild(next)?.text ?? '', /first default child/);
  const blocked = planCodex(db, next);
  assert.equal(blocked.incompleteProviders.has('codex'), true);
  assert.ok(blocked.items.every(({ unit }) => unit.sessionId !== bareParent));
  assert.equal(indexProviderPlanStrict({ db, plan: blocked }).complete, false);
  const recover = createCodexProvider({ roots: [aliasRoot, firstRoot], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, recover) }).complete, true);
  const hasMessage = db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?');
  assert.ok(hasMessage.get(bareParent, 'first default child'));
  assert.equal(hasMessage.get(bareParent, 'second default child'), undefined);
  assert.match(rawChild(recover)?.text ?? '', /first default child/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM messages WHERE text='second default child'").get().count, 1);
  assert.equal(planCodex(db, recover).items.length, 0);
});
}

for (const unavailableAlias of ['dangling', 'deleted', 'deleted and reselected']) {
test(`built CLI leaves its cache intact when a configured alias is ${unavailableAlias}`, () => {
  const home = makeTempDir('obelisk-codex-dangling-alias-');
  const realRoot = join(home, 'real-codex');
  const aliasRoot = join(home, 'alias-codex');
  const rolloutDir = join(realRoot, 'sessions', '2026', '06', '15');
  mkdirSync(rolloutDir, { recursive: true });
  copyFileSync(REAL_FIXTURE, join(rolloutDir, `rollout-${realRolloutId()}.jsonl`));
  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const obeliskDir = join(home, '.obelisk');
  mkdirSync(obeliskDir);
  const select = root => writeFileSync(join(obeliskDir, 'settings.json'), JSON.stringify({ providerRoots: { codex: [root] } }));
  select(aliasRoot);
  assert.equal(runCli(['--build'], { home }).status, 0);
  const read = () => {
    const db = new DatabaseSync(join(obeliskDir, 'obelisk.sqlite'), { readOnly: true });
    try { return dumpCodexState(db); } finally { db.close(); }
  };
  const before = read();
  assert.equal(before.sessions.length, 1);
  if (unavailableAlias === 'deleted and reselected') {
    select(realRoot);
    assert.equal(runCli(['--build'], { home }).status, 0);
    select(aliasRoot);
  }
  if (unavailableAlias === 'dangling') renameSync(realRoot, join(home, 'offline-codex'));
  else unlinkSync(aliasRoot);
  const unavailable = runCli(['--build'], { home });
  assert.notEqual(unavailable.status, 0);
  assert.match(unavailable.stderr + unavailable.stdout, /Source folder is unavailable/);
  assert.deepEqual(read(), before);
});
}

test('built CLI keeps real-fixture identity stable across alias lifecycle and isolates an independent copy', () => {
  const home = makeTempDir('obelisk-codex-real-alias-cli-');
  const realRoot = join(home, 'real-codex');
  const aliasRoot = join(home, 'alias-codex');
  const independentRoot = join(home, 'independent-codex');
  const rawId = realRolloutId();
  const realFile = join(realRoot, 'sessions', '2026', '06', '15', `rollout-${rawId}.jsonl`);
  mkdirSync(join(realRoot, 'sessions', '2026', '06', '15'), { recursive: true });
  copyFileSync(REAL_PREFIX_FIXTURE, realFile);
  mkdirSync(join(independentRoot, 'sessions', '2026', '06', '15'), { recursive: true });
  copyFileSync(REAL_FIXTURE, join(independentRoot, 'sessions', '2026', '06', '15', `rollout-${rawId}.jsonl`));
  symlinkSync(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const settingsPath = join(home, '.obelisk', 'settings.json');
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  const save = roots => writeFileSync(settingsPath, JSON.stringify({ providerRoots: { codex: roots } }));
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const ids = () => {
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT id, jsonl_path FROM sessions WHERE source='codex' ORDER BY id").all();
    db.close();
    return rows;
  };

  save([aliasRoot, realRoot, independentRoot]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  const initial = ids();
  assert.equal(initial.length, 2);
  assert.equal(new Set(initial.map(row => row.id)).size, 2);
  assert.equal(initial.filter(row => row.jsonl_path === realFile).length, 1);

  save([independentRoot, realRoot, aliasRoot]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.deepEqual(ids(), initial);

  save([aliasRoot]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.deepEqual(ids().map(row => row.id), [initial.find(row => row.jsonl_path === realFile).id]);

  save([realRoot]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.deepEqual(ids().map(row => row.id), [initial.find(row => row.jsonl_path === realFile).id]);

  const restLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(join(aliasRoot, 'sessions', '2026', '06', '15', basename(realFile)), `${restLines.join('\n')}\n`);
  assert.equal(runCli(['--build'], { home }).status, 0);
  const afterAppend = ids();
  assert.deepEqual(afterAppend.map(row => row.id), [initial.find(row => row.jsonl_path === realFile).id]);
});

test('CLI honors CODEX_HOME (including symlinked paths) and explicit providerRoots.codex takes precedence', () => {
  const home = makeTempDir('obelisk-codex-env-cli-');
  const defaultCodex = join(home, '.codex');
  const envCodex = join(home, 'env-codex');
  const envCodexAlias = join(home, 'env-codex-alias');
  const explicitCodex = join(home, 'explicit-codex');

  writeRollout(defaultCodex, { id: '019ed000-0000-7000-8000-000000000101', userText: 'default root sentinel' });

  const realSessDir = join(envCodex, 'sessions', '2026', '06', '15');
  mkdirSync(realSessDir, { recursive: true });
  const envRollout = join(realSessDir, `rollout-${realRolloutId()}.jsonl`);
  copyFileSync(REAL_FIXTURE, envRollout);
  symlinkSync(envCodex, envCodexAlias, process.platform === 'win32' ? 'junction' : 'dir');

  const cliBuild = runCli(['--build'], { home, env: { CODEX_HOME: '~/env-codex-alias' } });
  assert.equal(cliBuild.status, 0, cliBuild.stderr || cliBuild.stdout);

  const queryPath = join(home, 'query-env.mjs');
  const rawId = realRolloutId();
  writeFileSync(queryPath, `return {
    sessions: sessions({ source: 'codex' }).map(s => ({ id: s.id, path: s.jsonl_path })),
    hits: search('default root sentinel', { source: 'codex' }).length,
    rawText: raw(${JSON.stringify(`codex:${rawId}:000007`)}, { limit: 500 })?.text || null,
  };`);
  const cliQuery = runCli(['--query', queryPath], { home, env: { CODEX_HOME: '~/env-codex-alias' } });
  assert.equal(cliQuery.status, 0, cliQuery.stderr || cliQuery.stdout);
  const payload = JSON.parse(cliQuery.stdout);
  assert.equal(payload.sessions.length, 1);
  assert.equal(payload.sessions[0].id, `codex:${rawId}`);
  assert.equal(payload.hits, 0, 'CODEX_HOME replaces default ~/.codex instead of merging both');
  assert.ok(payload.rawText && payload.rawText.includes('user_message'));

  // Explicit providerRoots.codex overrides CODEX_HOME.
  writeRollout(explicitCodex, { id: '019ed000-0000-7000-8000-000000000102', userText: 'explicit override sentinel' });
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    providerRoots: { codex: explicitCodex },
  }));
  const cliExplicit = runCli(['--build'], { home, env: { CODEX_HOME: envCodex } });
  assert.equal(cliExplicit.status, 0, cliExplicit.stderr || cliExplicit.stdout);
  const cliDb = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  const cliSessions = cliDb.prepare("SELECT id FROM sessions WHERE source='codex'").all();
  cliDb.close();
  assert.deepEqual(cliSessions.map((s) => s.id), ['codex:019ed000-0000-7000-8000-000000000102']);
});

test('cross-root copies stay isolated across messages, tools, subagents, session_index, raw lookup, and ADR-0007 round-trip', () => {
  const home = makeTempDir('obelisk-codex-cross-root-');
  const rootDefault = join(home, '.codex');
  const rootWork = join(home, 'codex-work');

  const sharedParentId = realRolloutId();
  const sharedChildId = '019ed000-0000-7000-8000-000000000399';

  for (const [root, title, childText] of [
    [rootDefault, 'Default copy title', 'child in default'],
    [rootWork, 'Work copy title', 'child in work'],
  ]) {
    const dir = join(root, 'sessions', '2026', '06', '15');
    mkdirSync(dir, { recursive: true });
    copyFileSync(REAL_FIXTURE, join(dir, `rollout-${sharedParentId}.jsonl`));
    writeRollout(root, {
      id: sharedChildId,
      filename: `rollout-${sharedChildId}.jsonl`,
      parentThreadId: sharedParentId,
      agentRole: 'explorer',
      userText: childText,
      assistantText: `reply ${childText}`,
      callId: 'call_child_shared',
      compressed: root === rootWork,
    });
    writeFileSync(join(root, 'session_index.jsonl'), `${JSON.stringify({
      id: sharedParentId,
      thread_name: title,
      updated_at: '2026-10-01T00:00:00Z',
    })}\n`);
  }

  const provider = createCodexProvider({ roots: [rootDefault, rootWork], homeDir: home });
  const registry = createProviderRegistry([provider]);
  const db = freshDb();
  const plan = createProviderIndexPlan(db, registry);
  assert.equal(plan.items.length, 2);
  const res = indexProviderPlanStrict({ db, plan });
  assert.equal(res.complete, true);

  const scopeWork = codexRootScope(rootWork, home);
  const defaultSessionId = `codex:${sharedParentId}`;
  const workSessionId = `codex:${scopeWork}:${sharedParentId}`;

  const defaultRow = db.prepare('SELECT * FROM sessions WHERE id=?').get(defaultSessionId);
  const workRow = db.prepare('SELECT * FROM sessions WHERE id=?').get(workSessionId);
  assert.equal(defaultRow.title, 'Default copy title');
  assert.equal(workRow.title, 'Work copy title');

  const defaultMsgs = db.prepare('SELECT uuid, agent_id, text FROM messages WHERE session_id=?').all(defaultSessionId);
  const workMsgs = db.prepare('SELECT uuid, agent_id, text FROM messages WHERE session_id=?').all(workSessionId);
  assert.equal(defaultMsgs.length, workMsgs.length);
  assert.deepEqual(
    defaultMsgs.filter((m) => workMsgs.some((w) => w.uuid === m.uuid)),
    [],
    'no message uuid collision across roots',
  );
  assert.ok(defaultMsgs.some((m) => m.text === 'child in default'));
  assert.ok(!defaultMsgs.some((m) => m.text === 'child in work'));
  assert.ok(workMsgs.some((m) => m.text === 'child in work'));
  assert.ok(!workMsgs.some((m) => m.text === 'child in default'));

  assert.equal(
    db.prepare('SELECT COUNT(*) c FROM tool_calls WHERE session_id=?').get(defaultSessionId).c,
    db.prepare('SELECT COUNT(*) c FROM tool_calls WHERE session_id=?').get(workSessionId).c,
  );
  assert.equal(
    db.prepare('SELECT agent_id FROM subagents WHERE session_id=?').get(defaultSessionId).agent_id,
    `codex:${sharedChildId}`,
  );
  assert.equal(
    db.prepare('SELECT agent_id FROM subagents WHERE session_id=?').get(workSessionId).agent_id,
    `codex:${scopeWork}:${sharedChildId}`,
  );

  const defaultChildMsg = defaultMsgs.find((m) => m.text === 'child in default');
  const workChildMsg = workMsgs.find((m) => m.text === 'child in work');
  const rawDefault = provider.raw({
    source: 'codex',
    messageUuid: defaultChildMsg.uuid,
    agentId: defaultChildMsg.agent_id,
    session: defaultRow,
  });
  const rawWork = provider.raw({
    source: 'codex',
    messageUuid: workChildMsg.uuid,
    agentId: workChildMsg.agent_id,
    session: workRow,
  });
  assert.match(rawDefault.text, /child in default/);
  assert.match(rawWork.text, /child in work/);

  const workUnits = plan.items.filter((item) => item.unit.sessionId === workSessionId).map((item) => item.unit);
  const directRecords = workUnits.flatMap((unit) => drain(provider.parse(unit, null)).values);
  assert.deepEqual(
    assembleSessionDetail(detailRows(db, workSessionId)),
    assembleSessionDetail(directRecords),
    'ADR-0007: direct canonical assembly == SQLite round-trip for scoped multi-root session',
  );
  db.close();
});

test('multi-root CLI build and query work end-to-end with incremental prefix-append convergence', () => {
  const home = makeTempDir('obelisk-codex-cli-multi-');
  const rootA = join(home, 'codex-one');
  const rootB = join(home, 'codex-two');
  const prefixId = JSON.parse(readFileSync(REAL_PREFIX_FIXTURE, 'utf8').split('\n')[0]).payload.id;

  const dirA = join(rootA, 'sessions', '2026', '06', '15');
  mkdirSync(dirA, { recursive: true });
  const fileA = join(dirA, `rollout-${prefixId}.jsonl`);
  copyFileSync(REAL_PREFIX_FIXTURE, fileA);

  writeRollout(rootB, {
    subdir: 'archived_sessions',
    id: '019ed000-0000-7000-8000-000000000601',
    userText: 'archived root two sentinel',
    compressed: true,
  });

  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({
    providerRoots: { codex: [rootA, rootB] },
  }));

  assert.equal(runCli(['--build'], { home }).status, 0);

  const restLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(fileA, `${restLines.join('\n')}\n`);
  const nextMtime = statSync(fileA).mtimeMs / 1000 + 5;
  utimesSync(fileA, nextMtime, nextMtime);
  const dbHandle = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  dbHandle.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
  dbHandle.close();

  const queryScript = join(home, 'check-multi.mjs');
  writeFileSync(queryScript, `return {
    sessions: sessions({ source: 'codex' }).map(s => s.id).sort(),
    archivedHits: search('archived root two sentinel', { source: 'codex' }).length,
  };`);
  const queryRes = runCli(['--query', queryScript], { home });
  assert.equal(queryRes.status, 0, queryRes.stderr || queryRes.stdout);
  const result = JSON.parse(queryRes.stdout);
  assert.equal(result.sessions.length, 2);
  assert.equal(result.archivedHits, 1);

  const dbInc = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  const incState = dumpCodexState(dbInc);
  dbInc.close();

  assert.equal(runCli(['--build'], { home }).status, 0);
  const dbClean = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  const cleanState = dumpCodexState(dbClean);
  dbClean.close();
  assert.deepEqual(incState, cleanState);
});

test('multi-root changedPaths only re-plans the affected root and unreadable roots fail inventory', () => {
  const home = makeTempDir('obelisk-codex-changed-paths-');
  const rootA = join(home, 'codex-a');
  const rootB = join(home, 'codex-b');
  const fileA = writeRollout(rootA, { id: '019ed000-0000-7000-8000-000000000701', userText: 'root A' });
  const fileB = writeRollout(rootB, { id: '019ed000-0000-7000-8000-000000000702', userText: 'root B' });

  const provider = createCodexProvider({ roots: [rootA, rootB], homeDir: home });
  const cursors = new Map();
  for (const unit of provider.discover({ lastCursor: () => null })) {
    const { ret } = drain(provider.parse(unit, null));
    cursors.set(unit.key, ret);
  }

  appendFileSync(fileB, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'appended B' } })}\n`);
  const units = provider.discover({
    lastCursor: (k) => cursors.get(k) ?? null,
    changedPaths: [fileB],
  });
  assert.deepEqual(units.map((u) => u.key), [fileB]);
  assert.ok(!units.some((u) => u.key === fileA));

  // Also test session_index.jsonl changedPaths targeting one root in multi-root mode,
  // and raw() lookup for a retained subagent session from single-root custom mode.
  const indexB = join(rootB, 'session_index.jsonl');
  writeFileSync(indexB, `${JSON.stringify({
    id: '019ed000-0000-7000-8000-000000000702',
    thread_name: 'Root B Updated Title',
    updated_at: '2026-10-02T00:00:00Z',
  })}\n`);
  const indexUnits = provider.discover({
    lastCursor: (k) => cursors.get(k) ?? null,
    changedPaths: [indexB],
  });
  assert.deepEqual(indexUnits.map((u) => u.key), [fileB]);
  const { values: metaValues } = drain(provider.parse(indexUnits[0], cursors.get(fileB)));
  assert.equal(metaValues.find((v) => v.kind === 'session')?.title, 'Root B Updated Title');

  const retainedCustomRoot = join(home, 'retained-custom-codex');
  const retainedChildId = '019ed000-0000-7000-8000-000000000799';
  writeRollout(retainedCustomRoot, {
    id: retainedChildId,
    filename: `rollout-${retainedChildId}.jsonl`,
    parentThreadId: '019ed000-0000-7000-8000-000000000798',
    userText: 'retained custom child sentinel',
  });
  const retainedParentPath = writeRollout(retainedCustomRoot, {
    id: '019ed000-0000-7000-8000-000000000798',
    userText: 'retained custom parent',
  });
  const rawRetainedChild = provider.raw({
    source: 'codex',
    messageUuid: `codex:${retainedChildId}:000002`,
    agentId: `codex:${retainedChildId}`,
    session: { id: 'codex:019ed000-0000-7000-8000-000000000798', jsonl_path: retainedParentPath },
  });
  assert.match(rawRetainedChild?.text ?? '', /retained custom child sentinel/);

  // Missing empty root with no prior sessions does not fail inventory; existing empty root does not fail either.
  const missingRoot = join(home, 'never-existed');
  const emptyRoot = join(home, 'empty-root');
  mkdirSync(emptyRoot, { recursive: true });
  const issues = [];
  const runtime = createConfiguredBuiltinProviderRuntime({
    providerRoots: { codex: [rootA, emptyRoot, missingRoot] },
  }, { homeDir: home });
  runtime.registry.get('codex').discover({
    lastCursor: (k) => cursors.get(k) ?? null,
    indexedSessions: () => [{ sessionId: `codex:${codexRootScope(rootA, home)}:019ed000-0000-7000-8000-000000000701`, jsonlPath: fileA }],
    reportIncompleteInventory: (issue) => issues.push(issue),
  });
  assert.deepEqual(issues, []);

  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const lockedRoot = join(home, 'locked');
    mkdirSync(join(lockedRoot, 'sessions'), { recursive: true });
    chmodSync(join(lockedRoot, 'sessions'), 0o000);
    try {
      const lockedIssues = [];
      createCodexProvider({ roots: [rootA, lockedRoot], homeDir: home }).discover({
        lastCursor: () => null,
        reportIncompleteInventory: (issue) => lockedIssues.push(issue),
      });
      assert.equal(lockedIssues.length, 1);
      assert.equal(lockedIssues[0].path, join(lockedRoot, 'sessions'));
    } finally {
      chmodSync(join(lockedRoot, 'sessions'), 0o755);
    }
  }
});

test('Windows CopyFileExW copied rollouts (birthtime > ctime) pass alias migration, family mismatch detection, and symlinked raw lookup', async t => {
  const birthByIno = new Map();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync,
      existsSync,
      lstatSync,
      openSync,
      readdirSync,
      readSync,
      realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        const inoKey = String(statSync(target, { bigint: true }).ino);
        const customBirthNs = birthByIno.get(inoKey);
        if (customBirthNs === undefined) return result;
        const birthMs = Number(customBirthNs / 1_000_000_000n) * 1000 + Number(customBirthNs % 1_000_000_000n) / 1_000_000;
        if (options?.bigint) {
          return Object.assign(result, { birthtimeNs: customBirthNs, birthtimeMs: birthMs });
        }
        return Object.assign(result, { birthtimeMs: birthMs, birthtime: new Date(birthMs) });
      },
    },
  });
  t.after(() => fsMock.restore());
  const {
    codexRootScope: mockRootScope,
    createCodexProvider: createMockCodexProvider,
  } = await import('../packages/core/src/providers/codex.ts?win32-multi-root-copyfile');

  const copyLikeWindows = (src, dst) => {
    copyFileSync(src, dst);
    const exact = statSync(dst, { bigint: true });
    birthByIno.set(String(exact.ino), exact.ctimeNs + 60_000_000_000n);
  };
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';

  // 1. Symlinked CODEX_HOME-style root raw() lookup on copied rollout (unchanged, appended, and inode-reused).
  const home = makeTempDir('obelisk-codex-win32-alias-');
  const envCodex = join(home, 'env-codex');
  const envAlias = join(home, 'env-codex-alias');
  const rawId = realRolloutId();
  const sessDir = join(envCodex, 'sessions', '2026', '06', '15');
  mkdirSync(sessDir, { recursive: true });
  const envRollout = join(sessDir, `rollout-${rawId}.jsonl`);
  copyLikeWindows(REAL_FIXTURE, envRollout);
  symlinkSync(envCodex, envAlias, aliasType);

  const { db: envDb, reader: envReader } = freshFileDb(t);
  const envProvider = createMockCodexProvider({ rootDir: envAlias, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db: envDb, plan: planCodex(envDb, envProvider) }).complete, true);
  const envQuery = createQueryApi(envReader, { providerRegistry: createProviderRegistry([envProvider]) });
  assert.match(envQuery.raw(`codex:${rawId}:000007`)?.text ?? '', /user_message/);

  appendFileSync(envRollout, '\n');
  assert.match(envQuery.raw(`codex:${rawId}:000007`)?.text ?? '', /user_message/, 'post-append raw() still recognizes copied file via recorded birthtime');

  const exactEnv = statSync(envRollout, { bigint: true });
  birthByIno.set(String(exactEnv.ino), exactEnv.ctimeNs + 120_000_000_000n);
  assert.equal(envQuery.raw(`codex:${rawId}:000007`), null, 'reused inode with different birthtime is rejected by raw()');

  // Zero-birthtime filesystem (from initial index) omits sourceBirthtimeNs, accepts unchanged ctime/mtime, and rejects modified metadata rather than matching 0 === 0.
  const zeroBirthRollout = join(sessDir, `rollout-019ed000-0000-7000-8000-000000000199.jsonl`);
  writeRollout(envCodex, {
    id: '019ed000-0000-7000-8000-000000000199',
    filename: basename(zeroBirthRollout),
    userText: 'zero birthtime sentinel',
  });
  const zeroIno = String(statSync(zeroBirthRollout, { bigint: true }).ino);
  birthByIno.set(zeroIno, 0n);
  const { db: zeroDb, reader: zeroReader } = freshFileDb(t);
  assert.equal(indexProviderPlanStrict({ db: zeroDb, plan: planCodex(zeroDb, envProvider) }).complete, true);
  const zeroCursor = zeroDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path LIKE ?').get(`%${basename(zeroBirthRollout)}`).cursor;
  const zeroState = JSON.parse(Buffer.from(zeroCursor.split(':', 6)[5], 'base64url').toString('utf8'));
  assert.equal(zeroState.sourceBirthtimeNs, undefined);
  const zeroQuery = createQueryApi(zeroReader, { providerRegistry: createProviderRegistry([envProvider]) });
  assert.match(zeroQuery.raw('codex:019ed000-0000-7000-8000-000000000199:000002')?.text ?? '', /zero birthtime sentinel/);
  const zeroSource = readFileSync(zeroBirthRollout, 'utf8');
  appendFileSync(zeroBirthRollout, '\n');
  assert.match(zeroQuery.raw('codex:019ed000-0000-7000-8000-000000000199:000002')?.text ?? '', /zero birthtime sentinel/, 'genuine append with zero birthtime verifies SHA-256 prefix');
  const { atime, mtime } = statSync(zeroBirthRollout);
  writeFileSync(zeroBirthRollout, zeroSource.replace('zero birthtime sentinel', 'replaced zero birthtime'));
  utimesSync(zeroBirthRollout, atime, mtime);
  assert.equal(zeroQuery.raw('codex:019ed000-0000-7000-8000-000000000199:000002'), null, 'unavailable birthtime (0) rejects replaced content even with preserved mtime');

  // Legacy pre-sourceBirthtimeNs and pre-store cursor on CopyFileExW rollout survives append and alias migration.
  const legacyCopyRoot = join(home, 'legacy-copy-real');
  const legacyCopyAlias = join(home, 'legacy-copy-alias');
  const legacyCopyDir = join(legacyCopyRoot, 'sessions', '2026', '06', '15');
  mkdirSync(legacyCopyDir, { recursive: true });
  const legacyCopyPath = join(legacyCopyDir, `rollout-${rawId}.jsonl`);
  copyLikeWindows(REAL_PREFIX_FIXTURE, legacyCopyPath);
  symlinkSync(legacyCopyRoot, legacyCopyAlias, aliasType);
  const { db: legacyCopyDb, reader: legacyCopyReader } = freshFileDb(t);
  const legacyCopyProvider = beforeStoreCheckpoints(createMockCodexProvider({ rootDir: legacyCopyAlias, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db: legacyCopyDb, plan: planCodex(legacyCopyDb, legacyCopyProvider) }).complete, true);
  const legacyAliasRollout = join(legacyCopyAlias, 'sessions', '2026', '06', '15', `rollout-${rawId}.jsonl`);
  const legacyStoredCursor = legacyCopyDb.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(legacyAliasRollout).cursor;
  const legacyParts = legacyStoredCursor.split(':', 6);
  const legacyDecoded = JSON.parse(Buffer.from(legacyParts[5], 'base64url').toString('utf8'));
  delete legacyDecoded.sourceBirthtimeNs;
  legacyCopyDb.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(
    `${legacyParts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(legacyDecoded)).toString('base64url')}`,
    legacyAliasRollout,
  );
  const restLines = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(legacyCopyPath, `${restLines.join('\n')}\n`);
  const migratedCopyProvider = createMockCodexProvider({ roots: [legacyCopyRoot], homeDir: home });
  const legacyCopyQuery = createQueryApi(legacyCopyReader, { providerRegistry: createProviderRegistry([migratedCopyProvider]) });
  assert.match(legacyCopyQuery.raw(`codex:${rawId}:000007`)?.text ?? '', /user_message/, 'legacy pre-birthtime cursor raw() succeeds after append');
  assert.equal(indexProviderPlanStrict({ db: legacyCopyDb, plan: planCodex(legacyCopyDb, migratedCopyProvider) }).complete, true);
  assert.deepEqual(
    legacyCopyDb.prepare('SELECT id FROM sessions').all().map(row => row.id),
    [`codex:${mockRootScope(legacyCopyRoot, home)}:${rawId}`],
  );

  // 2. Legacy alias scope migration and hard-linked parent family mismatch detection with copied parent rollout.
  const firstRoot = join(home, 'first-codex');
  const secondRoot = join(home, 'second-codex');
  const aliasRoot = join(home, 'alias-codex');
  const childId = '019ed000-0000-7000-8000-000000000124';
  writeRollout(firstRoot, { id: childId, parentThreadId: rawId, userText: 'win32 legacy child' });
  const parentPath = join(firstRoot, 'sessions', '2026', '06', '15', `rollout-${rawId}.jsonl`);
  copyLikeWindows(REAL_FIXTURE, parentPath);
  symlinkSync(firstRoot, aliasRoot, aliasType);

  const baseLegacy = createMockCodexProvider({ rootDir: aliasRoot, homeDir: home });
  const scope = `${basename(aliasRoot)}-${createHash('sha256').update(`codex-root-v1\0${resolve(aliasRoot)}`).digest('hex').slice(0, 8)}`;
  const legacyProvider = {
    ...baseLegacy,
    discover: ctx => baseLegacy.discover(ctx).map(unit => ({
      ...unit,
      sessionId: `codex:${scope}:${unit.sessionId.slice('codex:'.length)}`,
      meta: { ...unit.meta, rootScope: scope, storeSuffix: undefined },
    })),
  };

  const migrateDb = freshDb();
  t.after(() => migrateDb.close());
  assert.equal(indexProviderPlanStrict({ db: migrateDb, plan: planCodex(migrateDb, legacyProvider) }).complete, true);
  const realProvider = createMockCodexProvider({ roots: [firstRoot], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db: migrateDb, plan: planCodex(migrateDb, realProvider, { changedPaths: [parentPath] }) }).complete, true);
  assert.deepEqual(
    migrateDb.prepare('SELECT id FROM sessions').all().map(row => row.id),
    [`codex:${mockRootScope(firstRoot, home)}:${rawId}`],
  );

  const familyDb = freshDb();
  t.after(() => familyDb.close());
  assert.equal(indexProviderPlanStrict({ db: familyDb, plan: planCodex(familyDb, legacyProvider) }).complete, true);
  const otherChild = writeRollout(secondRoot, { id: childId, parentThreadId: rawId, userText: 'other store child' });
  linkSync(parentPath, join(otherChild, '..', basename(parentPath)));
  unlinkSync(aliasRoot);
  symlinkSync(secondRoot, aliasRoot, aliasType);
  const retargeted = createMockCodexProvider({ roots: [aliasRoot], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db: familyDb, plan: planCodex(familyDb, retargeted) }).complete, false);
});

test('retargeting a multi-root alias on force rebuild marks codex incomplete and preserves cached sessions', () => {
  const home = makeTempDir('obelisk-codex-force-alias-retarget-');
  const realA = join(home, 'real-a');
  const realB = join(home, 'real-b');
  const aliasA = join(home, 'alias-a');
  const idA = '019ed000-0000-7000-8000-000000000801';
  const idB = '019ed000-0000-7000-8000-000000000802';
  writeRollout(realA, { id: idA, userText: 'cached store A' });
  writeRollout(realB, { id: idB, userText: 'different store B' });
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(realA, aliasA, aliasType);

  const db = freshDb();
  const initialProvider = createCodexProvider({ roots: [aliasA], homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, initialProvider) }).complete, true);

  unlinkSync(aliasA);
  symlinkSync(realB, aliasA, aliasType);
  const retargetedProvider = createCodexProvider({ roots: [aliasA], homeDir: home });
  const forcePlan = planCodex(db, retargetedProvider, { force: true });
  assert.equal(forcePlan.incompleteProviders.has('codex'), true);
  const retainedId = `codex:${codexRootScope(realA, home)}:${idA}`;
  assert.deepEqual(forcePlan.retainedSessions.map(row => row.sessionId), [retainedId]);
  const snapshot = prepareRetainedSnapshot(db, forcePlan.retainedSessions);
  assert.equal(db.prepare('SELECT id FROM sessions').get().id, retainedId);
  snapshot.close();

  // Removing aliasA and configuring realB directly drops realA cleanly without incomplete inventory.
  const directProvider = createCodexProvider({ roots: [realB], homeDir: home });
  const directForcePlan = planCodex(db, directProvider, { force: true });
  assert.equal(directForcePlan.incompleteProviders.has('codex'), false);
  db.close();
});

test('single-root custom symlink migrates to multi-root without duplicates and redirects parent and child memories', () => {
  const home = makeTempDir('obelisk-codex-symlink-mem-migrate-');
  const customA = join(home, 'custom-a');
  const customB = join(home, 'custom-b');
  const defaultRoot = join(home, '.codex');
  const aliasA = join(home, 'alias-a');
  const parentId = '019ed000-0000-7000-8000-000000000811';
  const childId = '019ed000-0000-7000-8000-000000000812';
  writeRollout(customA, { id: parentId, userText: 'custom parent prompt' });
  writeRollout(customA, { id: childId, parentThreadId: parentId, userText: 'custom child prompt' });
  writeRollout(customB, { id: '019ed000-0000-7000-8000-000000000813', userText: 'root B prompt' });
  writeRollout(defaultRoot, { id: parentId, userText: 'default home copy' });
  symlinkSync(customA, aliasA, process.platform === 'win32' ? 'junction' : 'dir');

  const db = freshDb();
  const single = createCodexProvider({ rootDir: aliasA, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, single) }).complete, true);

  const bareParent = `codex:${parentId}`;
  db.prepare(`
    INSERT INTO memories (id, session_id, project, message_start, message_end, path, summary, created_at)
    VALUES ('mem-codex-1', ?, 'proj', ?, ?, 'note.md', 'linked across parent and child', '2026-06-15T10:00:00Z')
  `).run(bareParent, `codex:${parentId}:000002`, `codex:${childId}:000002`);

  const multi = createCodexProvider({ roots: [customA, customB, defaultRoot], homeDir: home });
  const plan = planCodex(db, multi);
  assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);

  const scopeA = codexRootScope(customA, home);
  const scopedParent = `codex:${scopeA}:${parentId}`;
  const sessionIds = db.prepare('SELECT id FROM sessions ORDER BY id').all().map(r => r.id);
  assert.deepEqual(sessionIds, [
    bareParent,
    `codex:${codexRootScope(customB, home)}:019ed000-0000-7000-8000-000000000813`,
    scopedParent,
  ].sort());
  const mem = db.prepare('SELECT session_id, message_start, message_end FROM memories WHERE id=?').get('mem-codex-1');
  assert.deepEqual({ ...mem }, {
    session_id: scopedParent,
    message_start: `codex:${scopeA}:${parentId}:000002`,
    message_end: `codex:${scopeA}:${childId}:000002`,
  });
  assert.equal(db.prepare('SELECT text FROM messages WHERE session_id=?').get(bareParent).text, 'default home copy');
  db.close();
});

test('orphan subagent rollout during scope migration withholds child messages, retains bare session, and reports incomplete', () => {
  const home = makeTempDir('obelisk-codex-orphan-migrate-');
  const customA = join(home, 'custom-a');
  const customB = join(home, 'custom-b');
  const parentId = '019ed000-0000-7000-8000-000000000821';
  const childId = '019ed000-0000-7000-8000-000000000822';
  const parentPath = writeRollout(customA, { id: parentId, userText: 'ephemeral parent' });
  writeRollout(customA, { id: childId, parentThreadId: parentId, userText: 'orphan child' });
  writeRollout(customB, { id: '019ed000-0000-7000-8000-000000000823', userText: 'other root' });

  const db = freshDb();
  const single = createCodexProvider({ rootDir: customA, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, single) }).complete, true);

  unlinkSync(parentPath);
  const multi = createCodexProvider({ roots: [customA, customB], homeDir: home });
  const plan = planCodex(db, multi);
  assert.equal(plan.incompleteProviders.has('codex'), true);
  assert.equal(plan.items.some(item => item.unit.sessionId.includes(parentId)), false, 'orphan child scoped unit is withheld');
  assert.deepEqual(plan.retainedSessions.map(r => r.sessionId), [`codex:${parentId}`]);
  const snapshot = prepareRetainedSnapshot(db, plan.retainedSessions);
  assert.ok(db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?').get(`codex:${parentId}`, 'orphan child'));
  snapshot.close();
  db.close();
});

test('excluded legacy root with missing new root succeeds and symlinked default home keeps bare ID alongside legacy custom root', () => {
  const home = makeTempDir('obelisk-codex-legacy-mixed-');
  const excludedLegacy = join(home, 'excluded-legacy');
  const existingCustom = join(home, 'existing-custom');
  const missingNewRoot = join(home, 'not-created-yet');
  writeRollout(excludedLegacy, { id: '019ed000-0000-7000-8000-000000000831', userText: 'excluded legacy' });
  writeRollout(existingCustom, { id: '019ed000-0000-7000-8000-000000000832', userText: 'existing custom' });

  const dbExcluded = freshDb();
  const prevExcluded = beforeStoreCheckpoints(createCodexProvider({ rootDir: excludedLegacy, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db: dbExcluded, plan: planCodex(dbExcluded, prevExcluded) }).complete, true);
  const nextExcluded = createCodexProvider({ roots: [existingCustom, missingNewRoot], homeDir: home });
  const forceExcluded = planCodex(dbExcluded, nextExcluded, { force: true });
  assert.equal(forceExcluded.incompleteProviders.has('codex'), false);
  assert.deepEqual(forceExcluded.inventoryIssues, []);
  dbExcluded.close();

  const homeSym = makeTempDir('obelisk-codex-sym-default-legacy-');
  const realDefault = join(homeSym, 'real-default');
  const defaultLink = join(homeSym, '.codex');
  const legacyCustom = join(homeSym, 'custom-legacy');
  const sharedId = '019ed000-0000-7000-8000-000000000833';
  writeRollout(realDefault, { id: sharedId, userText: 'default symlink target' });
  writeRollout(legacyCustom, { id: sharedId, userText: 'legacy custom rollout' });
  symlinkSync(realDefault, defaultLink, process.platform === 'win32' ? 'junction' : 'dir');

  const dbSym = freshDb();
  const prevCustom = beforeStoreCheckpoints(createCodexProvider({ rootDir: legacyCustom, homeDir: homeSym }));
  assert.equal(indexProviderPlanStrict({ db: dbSym, plan: planCodex(dbSym, prevCustom) }).complete, true);
  const nextSym = createCodexProvider({ roots: [legacyCustom, defaultLink], homeDir: homeSym });
  assert.equal(indexProviderPlanStrict({ db: dbSym, plan: planCodex(dbSym, nextSym) }).complete, true);
  assert.equal(dbSym.prepare('SELECT session_id FROM messages WHERE text=?').get('default symlink target').session_id, `codex:${sharedId}`);
  assert.equal(
    dbSym.prepare('SELECT session_id FROM messages WHERE text=?').get('legacy custom rollout').session_id,
    `codex:${codexRootScope(legacyCustom, homeSym)}:${sharedId}`,
  );
  dbSym.close();
});

test('Windows path casing preserves distinct unverified roots and scopes', async t => {
  assert.notEqual(codexRootScope('C:\\Users\\Alice\\.codex', 'c:\\users\\alice'), null);
  assert.notEqual(
    codexRootScope('C:\\Codex-Work', 'C:\\Users\\Alice'),
    codexRootScope('c:\\codex-work', 'c:\\users\\alice'),
  );

  const path = await import('node:path');
  const pathMock = t.mock.module('node:path', {
    namedExports: {
      ...namedExportsOf(path),
      isAbsolute: (p) => path.win32.isAbsolute(p),
    },
  });
  t.after(() => pathMock.restore());
  const { resolveCodexConfiguredRoots } = await import('../packages/core/src/provider-settings.ts?win32-dedupe');
  assert.deepEqual(
    resolveCodexConfiguredRoots({ providerRoots: { codex: ['C:\\Codex-Work', 'c:\\codex-work\\'] } }),
    ['C:\\Codex-Work', 'c:\\codex-work'],
  );
});

test('Windows live path casing follows physical root identity', { skip: process.platform !== 'win32' }, () => {
  const home = makeTempDir('obelisk-windows-physical-case-');
  const defaultRoot = join(home, '.codex');
  const differentlyCased = join(home, '.CODEX');
  mkdirSync(defaultRoot, { recursive: true });
  assert.equal(codexRootScope(differentlyCased, home), null);
  mkdirSync(differentlyCased, { recursive: true });
  const lower = statSync(defaultRoot);
  const upper = statSync(differentlyCased);
  const sameDirectory = lower.dev === upper.dev && lower.ino === upper.ino;
  assert.equal(codexRootScope(differentlyCased, home) === null, sameDirectory);
});

test('legacy selected root remains unavailable through its surviving alias ancestor', () => {
  const home = makeTempDir('obelisk-codex-offline-legacy-root-');
  const real = join(home, 'real');
  const alias = join(home, 'alias');
  mkdirSync(real, { recursive: true });
  symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const selectedAlias = join(alias, 'profile');
  const selectedReal = join(real, 'profile');
  const other = join(home, 'other');
  const id = '019ed000-0000-7000-8000-000000000821';
  const source = writeRollout(selectedAlias, { id, userText: 'offline legacy profile' });
  writeRollout(other, { id: '019ed000-0000-7000-8000-000000000822', userText: 'other root' });
  const settingsPath = join(home, '.obelisk', 'settings.json');
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ providerRoots: { codex: selectedAlias } }));
  assert.equal(runCli(['--build'], { home }).status, 0);
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(source).cursor;
  const parts = cursor.split(':codex-store-v1:')[0].split(':');
  const state = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  delete state.sourceBirthtimeNs;
  parts[5] = Buffer.from(JSON.stringify(state)).toString('base64url');
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), source);
  db.close();
  renameSync(selectedReal, join(real, 'offline-profile'));
  writeFileSync(settingsPath, JSON.stringify({ providerRoots: { codex: [selectedReal, other] } }));
  const result = runCli(['--build'], { home });
  assert.notEqual(result.status, 0);
  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(readDb.prepare("SELECT id FROM sessions WHERE source='codex' ORDER BY id").all().map(row => row.id), [`codex:${id}`]);
  } finally { readDb.close(); }
});

test('force snapshot removes a retargeted alias from the still-selected old root checkpoint', () => {
  const home = makeTempDir('obelisk-codex-force-alias-checkpoint-');
  const a = join(home, 'a');
  const b = join(home, 'b');
  const alias = join(home, 'alias');
  const idA = '019ed000-0000-7000-8000-000000000841';
  const idB = '019ed000-0000-7000-8000-000000000842';
  writeRollout(a, { id: idA, userText: 'store A' });
  writeRollout(b, { id: idB, userText: 'store B' });
  const aliasType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(a, alias, aliasType);
  const settingsPath = join(home, '.obelisk', 'settings.json');
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  const select = roots => writeFileSync(settingsPath, JSON.stringify({ providerRoots: { codex: roots } }));
  select([alias, a]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  unlinkSync(alias);
  symlinkSync(b, alias, aliasType);
  select([alias, a]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const afterCoPublish = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(afterCoPublish.prepare("SELECT COUNT(*) AS n FROM sessions WHERE source='codex'").get().n, 2);
  } finally { afterCoPublish.close(); }
  select([alias]);
  assert.equal(runCli(['--build'], { home }).status, 0);
  const afterExclude = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(afterExclude.prepare("SELECT id FROM sessions WHERE source='codex'").all().map(row => row.id), [`codex:${codexRootScope(b, home)}:${idB}`]);
  } finally { afterExclude.close(); }
});

function hasSafeLegacyIdentity(filePath) {
  const stat = statSync(filePath, { bigint: true });
  return stat.dev > 0n && stat.dev <= BigInt(Number.MAX_SAFE_INTEGER)
    && stat.ino > 0n && stat.ino <= BigInt(Number.MAX_SAFE_INTEGER);
}

test('built CLI recovers legacy 0.3.2 and fresh Codex checkpoints from device-only renumbering across repeated shifts', t => {
  const storeTag = ':codex-store-v1:';
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const shiftCursorDev = (cursor, delta, which = 'both') => {
    const [base, suffix] = cursor.split(storeTag);
    const parts = base.split(':');
    const data = decodePart(parts[5]);
    const shifted = String(BigInt(data.dev) + delta);
    if (which !== 'directory-only') {
      data.dev = shifted;
      parts[5] = encodePart(data);
    }
    let next = parts.join(':');
    if (suffix !== undefined) {
      const store = decodePart(suffix);
      if (which !== 'file-only') store.identity = store.identity.replace(/^[^:]+/, String(BigInt(store.identity.split(':')[0]) + delta));
      next += storeTag + encodePart(store);
    }
    return next;
  };

  for (const [mode, which] of [
    ['legacy-default', 'both'],
    ['fresh-default', 'both'],
    ['fresh-dir-only', 'directory-only'],
    ['legacy-array', 'both'],
  ]) {
    const home = makeTempDir(`obelisk-codex-353-cli-${mode}-`);
    const root = join(home, '.codex');
    const id1 = '019ed000-0000-7000-8000-000000000901';
    const id2 = '019ed000-0000-7000-8000-000000000902';
    const id3 = '019ed000-0000-7000-8000-000000000903';
    const id4 = '019ed000-0000-7000-8000-000000000904';
    const file1 = writeRollout(root, { id: id1, userText: 'r353alpha' });
    if (mode.startsWith('legacy') && !hasSafeLegacyIdentity(file1)) continue;
    assert.equal(runCli(['--build'], { home }).status, 0);

    const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
    if (mode === 'legacy-array') {
      writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({ providerRoots: { codex: [root] } }));
    }
    const db = new DatabaseSync(dbPath);
    t.after(() => db.close());
    let stored = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file1).cursor;
    if (mode.startsWith('legacy')) {
      const [base] = stored.split(storeTag);
      const parts = base.split(':');
      const data = decodePart(parts[5]);
      delete data.sourceIdentityEncoding;
      delete data.sourceBirthtimeNs;
      parts[5] = encodePart(data);
      stored = parts.join(':');
    }
    const shifted = shiftCursorDev(stored, 2n, which);
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(shifted, file1);
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const queryPath = join(home, 'query.mjs');
    writeFileSync(queryPath, `return {
      sessions: sessions({ source: 'codex' }).map(s => s.id).sort(),
      alpha: search('r353alpha', { source: 'codex' }).length,
      beta: search('r353beta', { source: 'codex' }).length,
      gamma: search('r353gamma', { source: 'codex' }).length,
      delta: search('r353delta', { source: 'codex' }).length,
      append: search('r353append', { source: 'codex' }).length,
      rawAlpha: raw(${JSON.stringify(`codex:${id1}:000002`)})?.text ?? null,
    };`);

    const beta = writeRollout(root, { id: id2, userText: 'r353beta' });
    const q1 = runCli(['--query', queryPath], { home });
    assert.equal(q1.status, 0, `${mode} q1: ${q1.stderr}`);
    assert.doesNotMatch(q1.stderr, /Codex (?:store|alias) no longer matches|Codex default home changed/);
    const out1 = JSON.parse(q1.stdout);
    assert.deepEqual(out1.sessions, [`codex:${id1}`, `codex:${id2}`], `${mode} keeps bare IDs`);
    assert.equal(out1.alpha, 1);
    assert.equal(out1.beta, 1);
    assert.match(out1.rawAlpha ?? '', /r353alpha/);

    appendFileSync(file1, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:00:05Z', payload: { type: 'user_message', message: 'r353append' } })}\n`);
    unlinkSync(beta);
    writeRollout(root, { id: id3, userText: 'r353gamma' });
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const q2 = runCli(['--query', queryPath], { home });
    assert.equal(q2.status, 0, `${mode} q2: ${q2.stderr}`);
    assert.doesNotMatch(q2.stderr, /Codex (?:store|alias) no longer matches|Codex default home changed/);
    const out2 = JSON.parse(q2.stdout);
    assert.deepEqual(out2.sessions, [`codex:${id1}`, `codex:${id2}`, `codex:${id3}`]);
    assert.equal(out2.append, 1);
    assert.equal(out2.gamma, 1);

    const buildRes = runCli(['--build'], { home });
    assert.equal(buildRes.status, 0, `${mode} force build: ${buildRes.stderr || buildRes.stdout}`);
    const afterForceRows = db.prepare("SELECT jsonl_path, cursor, replay_required FROM index_state WHERE jsonl_path LIKE '%.jsonl' ORDER BY jsonl_path").all();
    assert.equal(afterForceRows.length, 2);
    assert.ok(afterForceRows.every(r => r.replay_required === 0));
    const liveDev = String(statSync(file1, { bigint: true }).dev);
    const liveRootDev = String(statSync(root, { bigint: true }).dev);
    for (const row of afterForceRows) {
      const [base, suffix] = row.cursor.split(storeTag);
      const parts = base.split(':');
      const data = decodePart(parts[5]);
      assert.equal(data.dev, liveDev);
      assert.equal(data.sourceIdentityEncoding, 'uint64-decimal-v1');
      assert.equal(Number(parts[2]), statSync(row.jsonl_path).size);
      assert.equal(decodePart(suffix).identity.split(':')[0], liveRootDev);
    }

    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
    const qRepeat = runCli(['--query', queryPath], { home });
    assert.equal(qRepeat.status, 0, qRepeat.stderr);
    assert.deepEqual(JSON.parse(qRepeat.stdout).sessions, [`codex:${id1}`, `codex:${id3}`]);

    // Second renumbering: shift settled cursors again and index a fourth rollout.
    for (const row of db.prepare("SELECT jsonl_path, cursor FROM index_state WHERE jsonl_path LIKE '%.jsonl'").all()) {
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(shiftCursorDev(row.cursor, 4n), row.jsonl_path);
    }
    writeRollout(root, { id: id4, userText: 'r353delta' });
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
    const qSecondShift = runCli(['--query', queryPath], { home });
    assert.equal(qSecondShift.status, 0, `${mode} second shift: ${qSecondShift.stderr}`);
    assert.doesNotMatch(qSecondShift.stderr, /Codex (?:store|alias) no longer matches/);
    const outSecond = JSON.parse(qSecondShift.stdout);
    assert.deepEqual(outSecond.sessions, [`codex:${id1}`, `codex:${id3}`, `codex:${id4}`]);
    assert.equal(outSecond.delta, 1);
  }
});

test('Codex mocked live device renumbering recovers real fixture families via verified-append, handles second shift, and matches fresh rebuild', async t => {
  let devOffset = 0n;
  const home = makeTempDir('obelisk-codex-353-live-shift-');
  const root = join(home, '.codex');
  const fdInHome = new Set();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync: (fd) => { fdInHome.delete(fd); return closeSync(fd); },
      existsSync,
      fstatSync: (fd, options) => {
        const result = fstatSync(fd, options);
        if (devOffset === 0n || !fdInHome.has(fd)) return result;
        if (options?.bigint) return Object.assign(result, { dev: result.dev + devOffset });
        return Object.assign(result, { dev: result.dev + Number(devOffset) });
      },
      lstatSync,
      openSync: (target, flags, mode) => {
        const fd = openSync(target, flags, mode);
        if (String(target).startsWith(home)) fdInHome.add(fd);
        return fd;
      },
      readdirSync,
      readSync,
      realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (devOffset === 0n || !String(target).startsWith(home)) return result;
        if (options?.bigint) return Object.assign(result, { dev: result.dev + devOffset });
        return Object.assign(result, { dev: result.dev + Number(devOffset) });
      },
    },
  });
  t.after(() => fsMock.restore());
  const mockParsing = await import('../packages/core/src/parsing.ts?live-dev-renumber');
  const parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href, {
    namedExports: { ...mockParsing },
  });
  t.after(() => parsingMock.restore());
  const { createCodexParseMetrics, createCodexProvider: createMockCodex } = await import('../packages/core/src/providers/codex.ts?live-dev-renumber');

  const parentId = realRolloutId();
  const childId = '019ed000-0000-7000-8000-000000000912';
  const zstId = '019ed000-0000-7000-8000-000000000913';
  const parentDir = join(root, 'sessions', '2026', '06', '15');
  mkdirSync(parentDir, { recursive: true });
  const parentPath = join(parentDir, `rollout-${parentId}.jsonl`);
  copyFileSync(REAL_PREFIX_FIXTURE, parentPath);
  const childPath = writeRollout(root, { id: childId, parentThreadId: parentId, userText: 'child initial' });
  const zstPath = writeRollout(root, { id: zstId, subdir: 'archived_sessions', compressed: true, userText: 'archived zst' });

  const db = freshDb();
  t.after(() => db.close());
  const provider = createMockCodex({ roots: [root], homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);

  // Shift live dev from D1 -> D2, append real suffix to parent and line to child, plus new rollout.
  devOffset = 2n;
  const suffix = readFileSync(REAL_FIXTURE, 'utf8').split('\n').slice(60).filter(Boolean);
  appendFileSync(parentPath, `${suffix.join('\n')}\n`);
  appendFileSync(childPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'child appended' } })}\n`);
  const newId = '019ed000-0000-7000-8000-000000000914';
  writeRollout(root, { id: newId, userText: 'new after shift' });

  const parentRowBefore = db.prepare('SELECT * FROM sessions WHERE id=?').get(`codex:${parentId}`);
  const parentCursorBefore = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor;
  assert.match(provider.raw({
    source: 'codex', messageUuid: `codex:${parentId}:000007`, agentId: null, session: parentRowBefore, cursor: parentCursorBefore,
  })?.text ?? '', /user_message/, 'raw lookup verifies prefixed bytes across dev shift before refresh');

  const recoverPlan = planCodex(db, provider, { readMode: 'normal' });
  assert.equal(recoverPlan.incompleteProviders.has('codex'), false);
  assert.equal(recoverPlan.retainedSessions.length, 0);
  for (const item of recoverPlan.items) {
    if (item.unit.key === parentPath || item.unit.key === childPath) {
      const metrics = createCodexParseMetrics();
      const gen = item.provider.parse(item.unit, item.cursor, metrics);
      const records = [];
      let step = gen.next();
      while (!step.done) { records.push(step.value); step = gen.next(); }
      assert.equal(metrics.plan, 'verified-append', `${basename(item.unit.key)} must use verified-append, never cooperative-append or destructive snapshot`);
      assert.equal(records.some(r => r.kind === 'delete-session'), false);
    }
  }
  assert.equal(indexProviderPlanStrict({ db, plan: recoverPlan }).complete, true);
  assert.equal(planCodex(db, provider).items.length, 0, 'settled cursors converge to noop');

  // After settling at D2, normal append uses cooperative-append fast path.
  appendFileSync(parentPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:06:00Z', payload: { type: 'user_message', message: 'post settle coop' } })}\n`);
  const coopMetrics = createCodexParseMetrics();
  const coopPlan = planCodex(db, provider, { changedPaths: [parentPath], readMode: 'normal' });
  assert.equal(coopPlan.items.length, 1);
  drain(provider.parse(coopPlan.items[0].unit, coopPlan.items[0].cursor, coopMetrics));
  assert.equal(coopMetrics.plan, 'cooperative-append');
  assert.equal(indexProviderPlanStrict({ db, plan: coopPlan }).complete, true);

  // Second renumber D2 -> D3.
  devOffset = 4n;
  appendFileSync(parentPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:07:00Z', payload: { type: 'user_message', message: 'second renumber append' } })}\n`);
  const secondPlan = planCodex(db, provider, { readMode: 'strict' });
  assert.equal(secondPlan.incompleteProviders.has('codex'), false);
  assert.equal(indexProviderPlanStrict({ db, plan: secondPlan }).complete, true);
  assert.equal(planCodex(db, provider).items.length, 0);

  // Verify zst cursor also settled to D3.
  const zstCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(zstPath).cursor;
  assert.equal(zstCursor.split(':codex-store-v1:')[0].split(':')[6], String(statSync(zstPath, { bigint: true }).dev + devOffset));

  const fresh = freshDb();
  t.after(() => fresh.close());
  assert.equal(indexProviderPlanStrict({ db: fresh, plan: createProviderIndexPlan(fresh, registry) }).complete, true);
  assert.deepEqual(dumpCodexState(db), dumpCodexState(fresh), 'recovered DB matches fresh trusted rebuild');
});

test('confirmed Codex root quarantines unreadable, replaced, truncated, prefix-mismatched, missing-parent, and unverified members while disjoint rollouts index', async t => {
  let devOffset = 0n;
  const birthOverrides = new Map();
  const home = makeTempDir('obelisk-codex-353-quarantine-');
  const root = join(home, '.codex');
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        const targetStr = String(target);
        const customBirth = birthOverrides.get(targetStr);
        const applyDev = targetStr.startsWith(home) && devOffset !== 0n;
        if (!applyDev && customBirth === undefined) return result;
        if (options?.bigint) {
          return Object.assign(result, {
            ...(applyDev ? { dev: result.dev + devOffset } : {}),
            ...(customBirth !== undefined ? { birthtimeNs: customBirth, birthtimeMs: Number(customBirth / 1_000_000n) } : {}),
          });
        }
        return Object.assign(result, {
          ...(applyDev ? { dev: result.dev + Number(devOffset) } : {}),
          ...(customBirth !== undefined ? { birthtimeMs: Number(customBirth / 1_000_000n), birthtime: new Date(Number(customBirth / 1_000_000n)) } : {}),
        });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: createMockCodex } = await import('../packages/core/src/providers/codex.ts?quarantine-353');

  const idWitness = '019ed000-0000-7000-8000-000000000921';
  const idWitnessChild = '019ed000-0000-7000-8000-000000000922';
  const idReplaced = '019ed000-0000-7000-8000-000000000923';
  const idTamperParent = '019ed000-0000-7000-8000-000000000924';
  const idTamperChild = '019ed000-0000-7000-8000-000000000925';
  const idTruncated = '019ed000-0000-7000-8000-000000000926';
  const idMissingParent = '019ed000-0000-7000-8000-000000000927';
  const idSurvivingChild = '019ed000-0000-7000-8000-000000000928';
  const idPartialTail = '019ed000-0000-7000-8000-000000000929';
  const idUnreadable = '019ed000-0000-7000-8000-00000000092a';
  const idDisjointNew = '019ed000-0000-7000-8000-00000000092b';

  const witnessPath = writeRollout(root, { id: idWitness, userText: 'witness ok' });
  writeRollout(root, { id: idWitnessChild, parentThreadId: idWitness, userText: 'witness child ok' });
  const replacedPath = writeRollout(root, { id: idReplaced, userText: 'original replaced' });
  const tamperParentPath = writeRollout(root, { id: idTamperParent, userText: 'original tamper parent alpha' });
  const tamperChildPath = writeRollout(root, { id: idTamperChild, parentThreadId: idTamperParent, userText: 'original tamper child' });
  const truncatedPath = writeRollout(root, { id: idTruncated, userText: 'original before truncation line' });
  const missingParentPath = writeRollout(root, { id: idMissingParent, userText: 'missing parent cached' });
  const survivingChildPath = writeRollout(root, { id: idSurvivingChild, parentThreadId: idMissingParent, userText: 'surviving child cached' });
  const partialTailPath = writeRollout(root, { id: idPartialTail, userText: 'partial tail base' });
  const unreadablePath = writeRollout(root, { id: idUnreadable, userText: 'unreadable cached' });

  const db = freshDb();
  t.after(() => db.close());
  const provider = createMockCodex({ rootDir: root, homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);

  const beforeCursorOf = path => {
    const direct = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path)?.cursor;
    if (direct !== undefined) return direct;
    for (const row of db.prepare("SELECT cursor FROM index_state WHERE cursor IS NOT NULL AND jsonl_path NOT LIKE '\\_\\_%' ESCAPE '\\'").all()) {
      const cur = String(row.cursor);
      const storeIdx = cur.indexOf(':codex-store-v1:');
      const storeTail = storeIdx >= 0 ? cur.slice(storeIdx) : '';
      const parts = (storeIdx >= 0 ? cur.slice(0, storeIdx) : cur).split(':');
      if (parts.length >= 6) {
        try {
          const members = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'))?.treeMembers;
          if (members && typeof members[path] === 'string') return `${members[path]}${storeTail}`;
        } catch { /* ignore */ }
      }
    }
    throw new Error(`Missing cursor for ${path}`);
  };
  const savedCursors = {
    replaced: beforeCursorOf(replacedPath),
    tamperParent: beforeCursorOf(tamperParentPath),
    tamperChild: beforeCursorOf(tamperChildPath),
    truncated: beforeCursorOf(truncatedPath),
    missingParent: beforeCursorOf(missingParentPath),
    survivingChild: beforeCursorOf(survivingChildPath),
    unreadable: beforeCursorOf(unreadablePath),
  };

  // Shift dev and introduce quarantined member anomalies + disjoint new rollout + collision file.
  devOffset = 2n;
  // 1) Genuine file replacement on replacedPath (new inode & newer birthtime).
  const tmpReplaced = join(home, 'replaced.tmp');
  writeFileSync(tmpReplaced, readFileSync(replacedPath, 'utf8').replace('original replaced', 'malicious swapped'));
  unlinkSync(replacedPath);
  renameSync(tmpReplaced, replacedPath);
  birthOverrides.set(replacedPath, statSync(replacedPath, { bigint: true }).birthtimeNs + 5_000_000_000n);

  // 2) Same-size prefix mismatch on tamperParentPath (same inode, preserved mtime).
  const tamperStat = statSync(tamperParentPath);
  writeFileSync(tamperParentPath, readFileSync(tamperParentPath, 'utf8').replace('original tamper parent alpha', 'original tamper parent omega'));
  utimesSync(tamperParentPath, tamperStat.atime, tamperStat.mtime);
  // Also add colliding duplicate rollout claiming idTamperParent.
  writeRollout(root, {
    id: idTamperParent,
    subdir: join('sessions', '2026', '06', '16'),
    filename: `rollout-collision-${idTamperParent}.jsonl`,
    userText: 'colliding tamper parent overwrite',
  });
  appendFileSync(tamperChildPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'tamper child append must wait' } })}\n`);

  // 3) Truncated member.
  const truncLines = readFileSync(truncatedPath, 'utf8').split('\n').filter(Boolean);
  writeFileSync(truncatedPath, `${truncLines.slice(0, 2).join('\n')}\n`);

  // 4) Missing parent with surviving child.
  unlinkSync(missingParentPath);

  // 5) Verified member with incomplete unterminated tail appended after valid line.
  const tailCompleted = `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'tail completed line' } })}\n`;
  appendFileSync(partialTailPath, `${tailCompleted}{"type":"event_msg","partial":`);

  // 6) Unreadable member (POSIX non-root).
  const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;
  if (canChmod) {
    chmodSync(unreadablePath, 0o000);
    t.after(() => { try { chmodSync(unreadablePath, 0o644); } catch { /* cleanup best-effort */ } });
  }

  // 7) Disjoint new rollout + witness append.
  appendFileSync(witnessPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'witness appended' } })}\n`);
  writeRollout(root, { id: idDisjointNew, userText: 'disjoint new rollout indexed' });

  const plan = createProviderIndexPlan(db, registry, { readMode: 'strict' });
  assert.equal(plan.incompleteProviders.has('codex'), true);
  const plannedKeys = new Set(plan.items.map(i => i.unit.key));
  assert.equal(plannedKeys.has(witnessPath), true);
  assert.equal(plannedKeys.has(partialTailPath), true);
  assert.equal(plannedKeys.has(join(root, 'sessions', '2026', '06', '15', `rollout-2026-06-15T10-00-00-${idDisjointNew}.jsonl`)), true);
  for (const quarantinedKey of [replacedPath, tamperParentPath, tamperChildPath, truncatedPath, survivingChildPath, ...(canChmod ? [unreadablePath] : [])]) {
    assert.equal(plannedKeys.has(quarantinedKey), false, `quarantined member ${basename(quarantinedKey)} must not be planned`);
  }
  assert.equal(plan.items.some(i => i.unit.sessionId === `codex:${idTamperParent}`), false, 'colliding duplicate and family child must stay withheld');

  const outcome = indexProviderPlan({
    db,
    plan,
    runTransaction: (_label, work) => {
      db.exec('BEGIN IMMEDIATE');
      try { const res = work(); db.exec('COMMIT'); return res; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    onError: (e) => { throw e; },
  });
  assert.equal(outcome.failedItems.length, 0);

  // Witness append & disjoint new rollout & partialTail complete line are persisted.
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='witness appended'").get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='disjoint new rollout indexed'").get().c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='tail completed line'").get().c, 1);
  const partialCursor = beforeCursorOf(partialTailPath);
  const partialParts = partialCursor.split(':codex-store-v1:')[0].split(':');
  assert.ok(Number(partialParts[2]) < statSync(partialTailPath).size, 'incomplete tail must not advance completeLineOffset to EOF');

  // Quarantined members retain old projection & safe cursor & reject raw rebinding.
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get(`codex:${idReplaced}`).text, 'original replaced');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='malicious swapped'").get().c, 0);
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND agent_id IS NULL AND role='user'").get(`codex:${idTamperParent}`).text, 'original tamper parent alpha');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='tamper child append must wait'").get().c, 0);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='colliding tamper parent overwrite'").get().c, 0);
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get(`codex:${idTruncated}`).text, 'original before truncation line');
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND agent_id IS NULL AND role='user'").get(`codex:${idMissingParent}`).text, 'missing parent cached');
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND agent_id IS NOT NULL AND role='user'").get(`codex:${idMissingParent}`).text, 'surviving child cached');
  if (canChmod) {
    assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get(`codex:${idUnreadable}`).text, 'unreadable cached');
    assert.equal(beforeCursorOf(unreadablePath), savedCursors.unreadable);
  }
  for (const [k, p] of [
    ['replaced', replacedPath], ['tamperParent', tamperParentPath], ['tamperChild', tamperChildPath],
    ['truncated', truncatedPath], ['missingParent', missingParentPath], ['survivingChild', survivingChildPath],
  ]) {
    assert.equal(beforeCursorOf(p), savedCursors[k], `${k} retains safe cursor`);
  }

  const query = createQueryApi(db, { providerRegistry: registry });
  assert.match(query.raw(`codex:${idWitness}:000002`)?.text ?? '', /witness ok/);
  assert.match(query.raw(`codex:${idWitnessChild}:000002`)?.text ?? '', /witness child ok/);
  assert.equal(query.raw(`codex:${idReplaced}:000002`), null);
  assert.equal(query.raw(`codex:${idTamperParent}:000002`), null);
  assert.equal(query.raw(`codex:${idTruncated}:000002`), null);

  // Force plan refuses incomplete inventory and retains all quarantined sessions.
  const forcePlan = createProviderIndexPlan(db, registry, { force: true });
  assert.equal(forcePlan.incompleteProviders.has('codex'), true);
  assert.ok(forcePlan.retainedSessions.some(s => s.sessionId === `codex:${idReplaced}`));
  assert.ok(forcePlan.retainedSessions.some(s => s.sessionId === `codex:${idTamperParent}`));
});

test('Codex device-shift recovery fails closed on missing root, replaced directory, cross-volume lookalikes, and conflicted evidence', async t => {
  // 1. Cross-volume lookalike with zero dir birthtime fails closed.
  {
    let zeroDirBirth = false;
    let devOffset = 0n;
    const home = makeTempDir('obelisk-codex-353-zero-dirbirth-');
    const root = join(home, '.codex');
    const fsMock = t.mock.module('node:fs', {
      namedExports: {
        closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
        statSync: (target, options) => {
          const result = statSync(target, options);
          if (String(target) !== root && !String(target).startsWith(root)) return result;
          const patchBirth = zeroDirBirth && String(target) === root;
          if (options?.bigint) {
            return Object.assign(result, {
              dev: result.dev + devOffset,
              ...(patchBirth ? { birthtimeNs: 0n, birthtimeMs: 0 } : {}),
            });
          }
          return Object.assign(result, {
            dev: result.dev + Number(devOffset),
            ...(patchBirth ? { birthtimeMs: 0, birthtime: new Date(0) } : {}),
          });
        },
      },
    });
    const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?zero-dir-birth');
    const id = '019ed000-0000-7000-8000-000000000931';
    writeRollout(root, { id, userText: 'zero birth original' });
    const db = freshDb();
    const provider = createMock({ rootDir: root, homeDir: home });
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
    zeroDirBirth = true;
    devOffset = 2n;
    writeRollout(root, { id: '019ed000-0000-7000-8000-000000000932', userText: 'lookalike new' });
    const plan = planCodex(db, provider, { force: true });
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(plan.items.length, 0);
    db.close();
    fsMock.restore();
  }

  // 2. Hard-linked legacy witness (nlink === 2) and symlinked witness fail closed across dev shift.
  {
    let devOffset = 0n;
    const home = makeTempDir('obelisk-codex-353-hardlink-witness-');
    const root = join(home, '.codex');
    const fsMock = t.mock.module('node:fs', {
      namedExports: {
        closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
        statSync: (target, options) => {
          const result = statSync(target, options);
          if (devOffset === 0n || !String(target).startsWith(home)) return result;
          return Object.assign(result, { dev: options?.bigint ? result.dev + devOffset : result.dev + Number(devOffset) });
        },
      },
    });
    const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?hardlink-witness');
    const id = '019ed000-0000-7000-8000-000000000933';
    const file = writeRollout(root, { id, userText: 'hardlinked witness' });
    const db = freshDb();
    const provider = beforeStoreCheckpoints(createMock({ rootDir: root, homeDir: home }));
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
    linkSync(file, join(home, 'hardlink-backup.jsonl'));
    devOffset = 2n;
    writeRollout(root, { id: '019ed000-0000-7000-8000-000000000934', userText: 'should not index' });
    const plan = planCodex(db, createMock({ rootDir: root, homeDir: home }));
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(plan.items.length, 0);
    db.close();
    fsMock.restore();
  }

  // 3. Conflicted evidence: two fresh checkpoints claiming distinct directory inodes, and two legacy checkpoints claiming distinct old devs.
  // Use deterministic safe dev/ino identities so Windows NTFS volumes assigning
  // MFT inodes > Number.MAX_SAFE_INTEGER cannot turn one legacy cursor into an
  // untrusted identity (leaving a single shifted witness) or silently fail closed
  // for the wrong reason when both inodes exceed 53 bits (#488).
  {
    const home = makeTempDir('obelisk-codex-353-conflict-');
    const root = join(home, '.codex');
    const inoByPath = new Map();
    let nextIno = 3001n;
    const assignedIno = (target) => {
      const key = String(target);
      let ino = inoByPath.get(key);
      if (ino === undefined) {
        ino = nextIno++;
        inoByPath.set(key, ino);
      }
      return ino;
    };
    const fdToPath = new Map();
    const patchStat = (target, result, options) => {
      if (!String(target).startsWith(home)) return result;
      const ino = assignedIno(target);
      return Object.assign(result, {
        dev: options?.bigint ? 100n : 100,
        ino: options?.bigint ? ino : Number(ino),
      });
    };
    const fsMock = t.mock.module('node:fs', {
      namedExports: {
        closeSync: (fd) => { fdToPath.delete(fd); return closeSync(fd); },
        existsSync,
        fstatSync: (fd, options) => {
          const result = fstatSync(fd, options);
          const target = fdToPath.get(fd);
          return target === undefined ? result : patchStat(target, result, options);
        },
        lstatSync,
        openSync: (target, flags, mode) => {
          const fd = openSync(target, flags, mode);
          if (String(target).startsWith(home)) fdToPath.set(fd, String(target));
          return fd;
        },
        readdirSync,
        readSync,
        realpathSync,
        statSync: (target, options) => patchStat(target, statSync(target, options), options),
      },
    });
    let parsingMock;
    const db = freshDb();
    try {
      const mockParsing = await import('../packages/core/src/parsing.ts?conflict-353-safe-ino');
      parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href, {
        namedExports: { ...mockParsing },
      });
      const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?conflict-353-safe-ino');
      const idA = '019ed000-0000-7000-8000-000000000935';
      const idB = '019ed000-0000-7000-8000-000000000936';
      const fileA = writeRollout(root, { id: idA, userText: 'conflict a' });
      const fileB = writeRollout(root, { id: idB, userText: 'conflict b' });
      const provider = createMock({ rootDir: root, homeDir: home });
      assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);

      const cursorB = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(fileB).cursor;
      const [baseB, suffixB] = cursorB.split(':codex-store-v1:');
      const storeB = JSON.parse(Buffer.from(suffixB, 'base64url').toString('utf8'));
      const [devB, inoB, birthB] = storeB.identity.split(':');
      storeB.identity = `${BigInt(devB) + 2n}:${BigInt(inoB) + 99n}:${birthB}`;
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?')
        .run(`${baseB}:codex-store-v1:${Buffer.from(JSON.stringify(storeB)).toString('base64url')}`, fileB);
      writeRollout(root, { id: '019ed000-0000-7000-8000-000000000937', userText: 'blocked new rollout' });
      const conflictFreshPlan = planCodex(db, provider, { force: true });
      assert.equal(conflictFreshPlan.incompleteProviders.has('codex'), true);
      assert.equal(conflictFreshPlan.items.length, 0);

      // Legacy conflicted devs (D+2 vs D+4 against live D).
      const liveDev = 100n;
      const writeLegacyShifted = (f, delta) => {
        const [base] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(f).cursor.split(':codex-store-v1:');
        const parts = base.split(':');
        const data = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
        data.dev = String(liveDev + delta);
        delete data.sourceIdentityEncoding;
        delete data.sourceBirthtimeNs;
        parts[5] = Buffer.from(JSON.stringify(data)).toString('base64url');
        db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), f);
      };
      writeLegacyShifted(fileA, 2n);
      writeLegacyShifted(fileB, 4n);
      const conflictLegacyPlan = planCodex(db, provider, { force: true });
      assert.equal(conflictLegacyPlan.incompleteProviders.has('codex'), true);
      assert.equal(conflictLegacyPlan.items.length, 0);

      // Reconciling both legacy witnesses to one consistent shifted old dev (D+2)
      // unblocks the root, proving the failure above came from conflicted devs
      // rather than untrusted/unverified cursors.
      writeLegacyShifted(fileB, 2n);
      const consistentLegacyPlan = planCodex(db, provider, { force: true });
      assert.equal(consistentLegacyPlan.incompleteProviders.has('codex'), false);
      assert.equal(consistentLegacyPlan.items.length, 3);
    } finally {
      db.close();
      parsingMock?.restore();
      fsMock.restore();
    }
  }

  // 4. Cross-volume cp -p lookalike against legacy 0.3.2 checkpoint fails closed (including forged inode with newer birthtime and displaced default copy).
  {
    const home = makeTempDir('obelisk-codex-353-legacy-lookalike-');
    const root = join(home, '.codex');
    const id = '019ed000-0000-7000-8000-000000000938';
    const orig = writeRollout(root, { id, userText: 'lookalike source' });
    const origStat = statSync(orig);
    const db = freshDb();
    t.after(() => db.close());
    const legacy = beforeStoreCheckpoints(createCodexProvider({ rootDir: root, homeDir: home }));
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, legacy) }).complete, true);

    const copyDir = makeTempDir('obelisk-codex-353-copy-root-');
    const copyFile = join(copyDir, 'sessions', '2026', '06', '15', basename(orig));
    mkdirSync(join(copyDir, 'sessions', '2026', '06', '15'), { recursive: true });
    copyFileSync(orig, copyFile);
    utimesSync(copyFile, origStat.atime, origStat.mtime);
    writeRollout(copyDir, { id: '019ed000-0000-7000-8000-000000000939', userText: 'copied new rollout' });
    // Even with root empty/recreated alongside copyDir, cp -p lookalike must not inherit bare ID ownership.
    unlinkSync(orig);
    const displacedPlan = planCodex(db, createCodexProvider({ roots: [root, copyDir], homeDir: home }));
    assert.equal(displacedPlan.incompleteProviders.has('codex'), true);
    assert.equal(displacedPlan.items.some(item => item.unit.sessionId === `codex:${id}`), false);
    assert.ok(displacedPlan.retainedSessions.some(s => s.sessionId === `codex:${id}`));
    // Replacing orig in place on same or shifted dev with cp -p fails closed.
    copyFileSync(copyFile, orig);
    utimesSync(orig, origStat.atime, origStat.mtime);
    const inPlaceCopyPlan = planCodex(db, createCodexProvider({ rootDir: root, homeDir: home }));
    assert.equal(inPlaceCopyPlan.incompleteProviders.has('codex'), true);
    assert.equal(inPlaceCopyPlan.items.length, 0);

    // Same-inode forged lookalike on shifted dev whose birthtime/ctime are newer than checkpoint fails closed.
    let fakeDevOffset = 0n;
    let forceIno = null;
    let forceBirth = null;
    const fsMock = t.mock.module('node:fs', {
      namedExports: {
        closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
        statSync: (target, options) => {
          const res = statSync(target, options);
          if (!String(target).startsWith(home)) return res;
          if (options?.bigint) {
            return Object.assign(res, {
              dev: res.dev + fakeDevOffset,
              ...(forceIno !== null && String(target) === orig ? { ino: BigInt(forceIno) } : {}),
              ...(forceBirth !== null && String(target) === orig ? { birthtimeNs: forceBirth, birthtimeMs: Number(forceBirth / 1_000_000n) } : {}),
            });
          }
          return Object.assign(res, {
            dev: res.dev + Number(fakeDevOffset),
            ...(forceIno !== null && String(target) === orig ? { ino: Number(forceIno) } : {}),
            ...(forceBirth !== null && String(target) === orig ? { birthtimeMs: Number(forceBirth / 1_000_000n), birthtime: new Date(Number(forceBirth / 1_000_000n)) } : {}),
          });
        },
      },
    });
    t.after(() => fsMock.restore());
    const { createCodexProvider: createLookalikeMock } = await import('../packages/core/src/providers/codex.ts?lookalike-353');
    const savedRow = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(orig);
    const savedParts = savedRow.cursor.split(':');
    forceIno = savedParts[4];
    forceBirth = (BigInt(Math.trunc(Number(savedParts[3]))) + 10_000n) * 1_000_000n;
    fakeDevOffset = 2n;
    const lookalikePlan = planCodex(db, createLookalikeMock({ rootDir: root, homeDir: home }));
    assert.equal(lookalikePlan.incompleteProviders.has('codex'), true);
    assert.equal(lookalikePlan.items.length, 0);
  }
});

test('Codex device renumbering converges across interruption, mixed migrated/unmigrated cursors, replay_required, and multi-root memory migration', async t => {
  let devOffset = 0n;
  const home = makeTempDir('obelisk-codex-353-interrupted-');
  const defaultRoot = join(home, '.codex');
  const customRoot = join(home, 'custom-codex');
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (devOffset === 0n || !String(target).startsWith(home)) return result;
        return Object.assign(result, { dev: options?.bigint ? result.dev + devOffset : result.dev + Number(devOffset) });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?interrupted-353');

  const id1 = '019ed000-0000-7000-8000-000000000941';
  const id2 = '019ed000-0000-7000-8000-000000000942';
  const idCustomParent = '019ed000-0000-7000-8000-000000000943';
  const idCustomChild = '019ed000-0000-7000-8000-000000000944';
  const file1 = writeRollout(defaultRoot, { id: id1, userText: 'default first' });
  const file2 = writeRollout(defaultRoot, { id: id2, userText: 'default second' });

  const db = freshDb();
  t.after(() => db.close());
  const singleProvider = createMock({ rootDir: defaultRoot, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, singleProvider) }).complete, true);

  // Simulate pre-fix failure state: dev shifts to D2 AND replay_required=1 was set on file2, while file1 updates first and unit 2 aborts.
  devOffset = 2n;
  db.prepare('UPDATE index_state SET replay_required=1 WHERE jsonl_path=?').run(file2);
  appendFileSync(file1, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:02:00Z', payload: { type: 'user_message', message: 'default first appended' } })}\n`);
  const partialPlan = planCodex(db, singleProvider, { readMode: 'strict' });
  assert.equal(partialPlan.items.length, 2);
  let seen = 0;
  assert.throws(() => indexProviderPlan({
    db,
    plan: {
      ...partialPlan,
      items: partialPlan.items.map(item => ({
        ...item,
        provider: {
          ...item.provider,
          *parse(u, c) {
            seen++;
            if (seen === 2) throw new Error('injected crash before unit 2 commits');
            return yield* item.provider.parse(u, c);
          },
        },
      })),
    },
    runTransaction: (_label, work) => {
      db.exec('BEGIN IMMEDIATE');
      try { const r = work(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    onError: (e) => { throw e; },
  }), /injected crash/);

  // Now DB has mixed cursors: one settled at D2 (replay=0), one still at D1 (replay=1).
  // Trigger a second renumber D2 -> D3 while still mixed!
  devOffset = 4n;
  const secondShiftPlan = planCodex(db, singleProvider, { readMode: 'strict' });
  assert.equal(secondShiftPlan.incompleteProviders.has('codex'), false);
  assert.equal(indexProviderPlanStrict({ db, plan: secondShiftPlan }).complete, true);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM index_state WHERE replay_required=1').get().c, 0);

  // Test bare->scoped custom-root migration + reordered roots + memories across another dev shift.
  const customDb = freshDb();
  t.after(() => customDb.close());
  writeRollout(customRoot, { id: idCustomParent, userText: 'custom parent' });
  writeRollout(customRoot, { id: idCustomChild, parentThreadId: idCustomParent, userText: 'custom child' });
  writeRollout(defaultRoot, { id: idCustomParent, userText: 'default same uuid' });
  const customSingle = beforeStoreCheckpoints(createMock({ rootDir: customRoot, homeDir: home }));
  assert.equal(indexProviderPlanStrict({ db: customDb, plan: planCodex(customDb, customSingle) }).complete, true);
  customDb.prepare(`INSERT INTO memories (id, session_id, project, message_start, message_end, path, summary, created_at)
    VALUES ('mem-353', ?, 'proj', ?, ?, 'note.md', 'custom memory', '2026-06-15T10:00:00Z')`)
    .run(`codex:${idCustomParent}`, `codex:${idCustomParent}:000002`, `codex:${idCustomChild}:000002`);

  devOffset = 6n;
  const reorderedMulti = createMock({ roots: [customRoot, defaultRoot], homeDir: home });
  const migratePlan = planCodex(customDb, reorderedMulti, { readMode: 'strict' });
  assert.equal(migratePlan.incompleteProviders.has('codex'), false);
  assert.equal(indexProviderPlanStrict({ db: customDb, plan: migratePlan }).complete, true);

  const scopeCustom = codexRootScope(customRoot, home);
  const mem = customDb.prepare('SELECT session_id, message_start, message_end FROM memories WHERE id=?').get('mem-353');
  assert.deepEqual({ ...mem }, {
    session_id: `codex:${scopeCustom}:${idCustomParent}`,
    message_start: `codex:${scopeCustom}:${idCustomParent}:000002`,
    message_end: `codex:${scopeCustom}:${idCustomChild}:000002`,
  });

  const freshCustom = freshDb();
  t.after(() => freshCustom.close());
  assert.equal(indexProviderPlanStrict({ db: freshCustom, plan: planCodex(freshCustom, reorderedMulti) }).complete, true);
  assert.deepEqual(dumpCodexState(customDb), dumpCodexState(freshCustom));
});

test('built CLI preserves both shifted checkpoint legs across a torn append and converges once newline arrives', t => {
  const storeTag = ':codex-store-v1:';
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const home = makeTempDir('obelisk-codex-353-torn-append-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000951';
  const file = writeRollout(root, { id, userText: 'retained parent message' });
  assert.equal(runCli(['--build'], { home }).status, 0);

  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  t.after(() => db.close());
  const [base, suffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor.split(storeTag);
  const parts = base.split(':');
  const data = decodePart(parts[5]);
  const liveDev = data.dev;
  const shiftedDev = String(BigInt(liveDev) + 7n);
  data.dev = shiftedDev;
  parts[5] = encodePart(data);
  const store = decodePart(suffix);
  store.identity = store.identity.replace(/^[^:]+/, shiftedDev);
  const shiftedCursor = `${parts.join(':')}${storeTag}${encodePart(store)}`;
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(shiftedCursor, file);
  db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

  const tornEvent = `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'appended after torn tail' } })}\n`;
  appendFileSync(file, tornEvent.slice(0, -1));

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, `return {
    ids: sessions({ source: 'codex' }).map(s => s.id).sort(),
    rawOld: raw(${JSON.stringify(`codex:${id}:000002`)})?.text ?? null,
    texts: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY uuid", ${JSON.stringify(`codex:${id}`)}).map(r => r.text),
  };`);

  const q1 = runCli(['--query', queryPath], { home });
  assert.equal(q1.status, 0, q1.stdout || q1.stderr);
  const out1 = JSON.parse(q1.stdout);
  assert.deepEqual(out1.ids, [`codex:${id}`]);
  assert.match(out1.rawOld ?? '', /retained parent message/);
  assert.deepEqual(out1.texts, ['retained parent message']);

  const afterTorn = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(file);
  assert.equal(afterTorn.replay_required, 0);
  const [tornBase, tornSuffix] = afterTorn.cursor.split(storeTag);
  assert.equal(decodePart(tornBase.split(':')[5]).dev, shiftedDev, 'torn append must preserve old file dev leg');
  assert.equal(decodePart(tornSuffix).identity.split(':')[0], shiftedDev, 'torn append must preserve old store dev leg');

  appendFileSync(file, '\n');
  db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
  const q2 = runCli(['--query', queryPath], { home });
  assert.equal(q2.status, 0, q2.stdout || q2.stderr);
  const out2 = JSON.parse(q2.stdout);
  assert.deepEqual(out2.texts, ['retained parent message', 'appended after torn tail']);
  assert.match(out2.rawOld ?? '', /retained parent message/);

  const afterHeal = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(file);
  assert.equal(afterHeal.replay_required, 0);
  const [healedBase, healedSuffix] = afterHeal.cursor.split(storeTag);
  assert.equal(decodePart(healedBase.split(':')[5]).dev, liveDev);
  assert.equal(decodePart(healedSuffix).identity.split(':')[0], liveDev);
  assert.equal(Number(healedBase.split(':')[2]), statSync(file).size);
});

test('built CLI recovers mixed exact and shifted store-less 0.3.2 checkpoints in default and explicit one-root arrays', t => {
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const explicitArray of [false, true]) {
    const home = makeTempDir(`obelisk-codex-353-mixed-032-${explicitArray ? 'array' : 'default'}-`);
    const root = join(home, '.codex');
    const idShifted = '019ed000-0000-7000-8000-000000000952';
    const idExact = '019ed000-0000-7000-8000-000000000953';
    const idNew = '019ed000-0000-7000-8000-000000000954';
    const shiftedFile = writeRollout(root, { id: idShifted, userText: 'legacy shifted msg' });
    const exactFile = writeRollout(root, { id: idExact, userText: 'legacy exact msg' });
    if (!hasSafeLegacyIdentity(shiftedFile) || !hasSafeLegacyIdentity(exactFile)) {
      t.skip('host filesystem assigned identity > Number.MAX_SAFE_INTEGER for store-less 0.3.2 cursor');
      return;
    }
    assert.equal(runCli(['--build'], { home }).status, 0);
    if (explicitArray) {
      writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({ providerRoots: { codex: [root] } }));
    }
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    t.after(() => db.close());

    for (const [file, shiftDev] of [[shiftedFile, true], [exactFile, false]]) {
      const [base] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor.split(':codex-store-v1:');
      const parts = base.split(':');
      const data = decodePart(parts[5]);
      delete data.sourceIdentityEncoding;
      delete data.sourceBirthtimeNs;
      if (shiftDev) data.dev = String(BigInt(data.dev) + 7n);
      parts[5] = encodePart(data);
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), file);
    }

    appendFileSync(shiftedFile, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'mixed legacy appended' } })}\n`);
    writeRollout(root, { id: idNew, userText: 'mixed legacy disjoint' });
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const queryPath = join(home, 'query.mjs');
    writeFileSync(queryPath, `return {
      ids: sessions({ source: 'codex' }).map(s => s.id).sort(),
      appended: search('mixed legacy appended', { source: 'codex' }).length,
      disjoint: search('mixed legacy disjoint', { source: 'codex' }).length,
    };`);
    const q = runCli(['--query', queryPath], { home });
    assert.equal(q.status, 0, q.stderr);
    const diag = `${shiftedFile} dev=${statSync(shiftedFile, { bigint: true }).dev} ino=${statSync(shiftedFile, { bigint: true }).ino}`;
    assert.doesNotMatch(q.stderr, /Codex store no longer matches/, diag);
    const out = JSON.parse(q.stdout);
    assert.deepEqual(out.ids, [`codex:${idShifted}`, `codex:${idExact}`, `codex:${idNew}`]);
    assert.equal(out.appended, 1);
    assert.equal(out.disjoint, 1);
    assert.equal(runCli(['--build'], { home }).status, 0);

    // A genuine replacement alongside an exact witness still fails closed and retains the replaced session.
    const replacedPath = writeRollout(root, { id: '019ed000-0000-7000-8000-000000000955', userText: 'to be replaced' });
    assert.equal(runCli(['--build'], { home }).status, 0);
    const [rBase] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(replacedPath).cursor.split(':codex-store-v1:');
    const rParts = rBase.split(':');
    const rData = decodePart(rParts[5]);
    delete rData.sourceIdentityEncoding;
    delete rData.sourceBirthtimeNs;
    rData.dev = String(BigInt(rData.dev) + 7n);
    rParts[5] = encodePart(rData);
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(rParts.join(':'), replacedPath);
    const tmp = join(home, 'replaced-032.tmp');
    writeFileSync(tmp, readFileSync(replacedPath, 'utf8').replace('to be replaced', 'swapped payload'));
    unlinkSync(replacedPath);
    renameSync(tmp, replacedPath);
    assert.notEqual(runCli(['--build'], { home }).status, 0);
    assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get('codex:019ed000-0000-7000-8000-000000000955').text, 'to be replaced');
  }
});

test('mixed exact and shifted store-less 0.3.2 checkpoints recover deterministically with safe mocked identities', async t => {
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const inoByPath = new Map();
  let nextIno = 2001n;
  const assignedIno = (target) => {
    const key = String(target);
    let ino = inoByPath.get(key);
    if (ino === undefined) {
      ino = nextIno++;
      inoByPath.set(key, ino);
    }
    return ino;
  };
  let scopedHome = '';
  const fdToPath = new Map();
  const patchStat = (target, result, options) => {
    if (!scopedHome || !String(target).startsWith(scopedHome)) return result;
    const ino = assignedIno(target);
    return Object.assign(result, {
      dev: options?.bigint ? 100n : 100,
      ino: options?.bigint ? ino : Number(ino),
    });
  };
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync: (fd) => { fdToPath.delete(fd); return closeSync(fd); },
      existsSync,
      fstatSync: (fd, options) => {
        const result = fstatSync(fd, options);
        const target = fdToPath.get(fd);
        return target === undefined ? result : patchStat(target, result, options);
      },
      lstatSync,
      openSync: (target, flags, mode) => {
        const fd = openSync(target, flags, mode);
        if (scopedHome && String(target).startsWith(scopedHome)) fdToPath.set(fd, String(target));
        return fd;
      },
      readdirSync,
      readSync,
      realpathSync,
      statSync: (target, options) => patchStat(target, statSync(target, options), options),
    },
  });
  t.after(() => fsMock.restore());
  const mockParsing = await import('../packages/core/src/parsing.ts?mixed-032-safe-ino');
  const parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href, {
    namedExports: { ...mockParsing },
  });
  t.after(() => parsingMock.restore());
  const { createCodexProvider: createMockCodex } = await import('../packages/core/src/providers/codex.ts?mixed-032-safe-ino');

  for (const explicitArray of [false, true]) {
    const home = makeTempDir(`obelisk-codex-353-mocked-032-${explicitArray ? 'array' : 'default'}-`);
    scopedHome = home;
    const root = join(home, '.codex');
    const idShifted = '019ed000-0000-7000-8000-000000000956';
    const idExact = '019ed000-0000-7000-8000-000000000957';
    const idNew = '019ed000-0000-7000-8000-000000000958';
    const idReplaced = '019ed000-0000-7000-8000-000000000959';
    const shiftedFile = writeRollout(root, { id: idShifted, userText: 'mocked legacy shifted msg' });
    const exactFile = writeRollout(root, { id: idExact, userText: 'mocked legacy exact msg' });
    const db = freshDb();
    t.after(() => db.close());
    const provider = createMockCodex(explicitArray ? { roots: [root], homeDir: home } : { homeDir: home });
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);

    for (const [file, shiftDev] of [[shiftedFile, true], [exactFile, false]]) {
      const [base] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor.split(':codex-store-v1:');
      const parts = base.split(':');
      const data = decodePart(parts[5]);
      delete data.sourceIdentityEncoding;
      delete data.sourceBirthtimeNs;
      if (shiftDev) data.dev = String(BigInt(data.dev) + 7n);
      parts[5] = encodePart(data);
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(parts.join(':'), file);
    }

    appendFileSync(shiftedFile, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'mocked mixed legacy appended' } })}\n`);
    writeRollout(root, { id: idNew, userText: 'mocked mixed legacy disjoint' });

    const plan = planCodex(db, provider);
    assert.equal(plan.incompleteProviders.has('codex'), false);
    assert.equal(indexProviderPlanStrict({ db, plan }).complete, true);
    assert.deepEqual(
      db.prepare("SELECT id FROM sessions WHERE source='codex' ORDER BY id").all().map(r => r.id),
      [`codex:${idShifted}`, `codex:${idExact}`, `codex:${idNew}`],
    );
    assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='mocked mixed legacy appended'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM messages WHERE text='mocked mixed legacy disjoint'").get().c, 1);

    const replacedPath = writeRollout(root, { id: idReplaced, userText: 'mocked to be replaced' });
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);
    const [rBase] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(replacedPath).cursor.split(':codex-store-v1:');
    const rParts = rBase.split(':');
    const rData = decodePart(rParts[5]);
    delete rData.sourceIdentityEncoding;
    delete rData.sourceBirthtimeNs;
    rData.dev = String(BigInt(rData.dev) + 7n);
    rParts[5] = encodePart(rData);
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(rParts.join(':'), replacedPath);
    const tmp = join(home, 'mocked-replaced-032.tmp');
    writeFileSync(tmp, readFileSync(replacedPath, 'utf8').replace('mocked to be replaced', 'mocked swapped payload'));
    unlinkSync(replacedPath);
    renameSync(tmp, replacedPath);
    inoByPath.set(replacedPath, nextIno++);
    const failPlan = planCodex(db, provider, { force: true });
    assert.equal(failPlan.incompleteProviders.has('codex'), true);
    assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get(`codex:${idReplaced}`).text, 'mocked to be replaced');
  }
});

test('family recovery checks complete readable inventory for sole missing child and present settled children', t => {
  const storeTag = ':codex-store-v1:';
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const shiftMemberBase = (base, delta) => {
    const parts = base.split(':');
    if (parts[5] === 'codex-zst-v2' || parts[5] === 'codex-basic-v2') {
      parts[6] = String(BigInt(parts[6]) + delta);
      return parts.join(':');
    }
    const data = decodePart(parts[5]);
    data.dev = String(BigInt(data.dev) + delta);
    if (data.treeMembers) {
      const nextMembers = {};
      for (const [mp, mc] of Object.entries(data.treeMembers)) {
        nextMembers[mp] = shiftMemberBase(mc, delta);
      }
      data.treeMembers = nextMembers;
    }
    parts[5] = encodePart(data);
    return parts.join(':');
  };
  const shiftRow = (db, path, delta) => {
    const [base, suffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor.split(storeTag);
    const shiftedBase = shiftMemberBase(base, delta);
    const store = decodePart(suffix);
    store.identity = store.identity.replace(/^[^:]+/, String(BigInt(store.identity.split(':')[0]) + delta));
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(`${shiftedBase}${storeTag}${encodePart(store)}`, path);
  };

  // (a) Shifted parent + missing sole child (memberSessionIds.length === 1) must refuse direct --build.
  {
    const home = makeTempDir('obelisk-codex-353-sole-child-missing-');
    const root = join(home, '.codex');
    const parentId = '019ed000-0000-7000-8000-000000000961';
    const childId = '019ed000-0000-7000-8000-000000000962';
    const parentPath = writeRollout(root, { id: parentId, userText: 'sole parent survives' });
    const childPath = writeRollout(root, { id: childId, parentThreadId: parentId, userText: 'sole child missing' });
    assert.equal(runCli(['--build'], { home }).status, 0);

    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    t.after(() => db.close());
    shiftRow(db, parentPath, 7n);
    unlinkSync(childPath);

    const buildRes = runCli(['--build'], { home });
    assert.notEqual(buildRes.status, 0, 'direct --build must fail closed when sole child is missing');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 6);
    const retainedRootState = decodePart(
      db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor.split(storeTag)[0].split(':')[5],
    );
    assert.ok(retainedRootState.treeMembers?.[childPath]);
  }

  // (b) Shifted parent with append + two present, settled children converges cleanly.
  {
    const home = makeTempDir('obelisk-codex-353-settled-children-');
    const root = join(home, '.codex');
    const parentId = '019ed000-0000-7000-8000-000000000963';
    const c1 = '019ed000-0000-7000-8000-000000000964';
    const c2 = '019ed000-0000-7000-8000-000000000965';
    const newId = '019ed000-0000-7000-8000-000000000966';
    const parentPath = writeRollout(root, { id: parentId, userText: 'mixed family parent' });
    writeRollout(root, { id: c1, parentThreadId: parentId, userText: 'settled child 1' });
    writeRollout(root, { id: c2, parentThreadId: parentId, userText: 'settled child 2' });
    assert.equal(runCli(['--build'], { home }).status, 0);

    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    t.after(() => db.close());
    shiftRow(db, parentPath, 7n);
    appendFileSync(parentPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'mixed family append' } })}\n`);
    writeRollout(root, { id: newId, userText: 'mixed family new rollout' });
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const queryPath = join(home, 'query.mjs');
    writeFileSync(queryPath, `return {
      ids: sessions({ source: 'codex' }).map(s => s.id).sort(),
      msgs: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY text", ${JSON.stringify(`codex:${parentId}`)}).map(r => r.text),
    };`);
    const q1 = runCli(['--query', queryPath], { home });
    assert.equal(q1.status, 0, q1.stdout || q1.stderr);
    assert.doesNotMatch(q1.stderr, /Missing historical Codex family member/);
    const out1 = JSON.parse(q1.stdout);
    assert.deepEqual(out1.ids, [`codex:${parentId}`, `codex:${newId}`]);
    assert.deepEqual(out1.msgs, ['mixed family append', 'mixed family parent', 'settled child 1', 'settled child 2']);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents').get().n, 2);
  }
});

test('unwitnessed shifted directory collision and sub-microsecond birthtime mismatch fail closed', async t => {
  let devOffset = 0n;
  const overrideDir = new Map();
  const home = makeTempDir('obelisk-codex-353-dir-collision-');
  const root = join(home, '.codex');
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        const custom = overrideDir.get(String(target));
        const applyDev = devOffset !== 0n && String(target).startsWith(home);
        if (!applyDev && custom === undefined) return result;
        const nextDev = applyDev
          ? (options?.bigint ? result.dev + devOffset : result.dev + Number(devOffset))
          : result.dev;
        if (options?.bigint) {
          return Object.assign(result, {
            dev: nextDev,
            ...(custom ? { ino: custom.ino, birthtimeNs: custom.birthtimeNs, birthtimeMs: Number(custom.birthtimeNs) / 1e6 } : {}),
          });
        }
        return Object.assign(result, {
          dev: nextDev,
          ...(custom ? { ino: Number(custom.ino), birthtimeMs: Number(custom.birthtimeNs) / 1e6 } : {}),
        });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?dir-collision-353');

  const origId = '019ed000-0000-7000-8000-000000000971';
  writeRollout(root, { id: origId, userText: 'original witnessed store' });
  const db = freshDb();
  t.after(() => db.close());
  const provider = createMock({ rootDir: root, homeDir: home });
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, provider) }).complete, true);

  const origRootStat = statSync(root, { bigint: true });
  // Sub-microsecond (+1ns) birthtime mismatch with surviving rollout still fails closed.
  overrideDir.set(root, { ino: origRootStat.ino, birthtimeNs: origRootStat.birthtimeNs + 1n });
  devOffset = 7n;
  const subMicroPlan = planCodex(db, createMock({ rootDir: root, homeDir: home }), { force: true });
  assert.equal(subMicroPlan.incompleteProviders.has('codex'), true);
  assert.equal(subMicroPlan.items.length, 0);

  // Exact directory (ino, birthtimeNs) collision on replaced dir with zero surviving witnesses fails closed.
  overrideDir.clear();
  devOffset = 0n;
  renameSync(root, `${root}-offline`);
  writeRollout(root, { id: '019ed000-0000-7000-8000-000000000972', userText: 'replacement dir rollout' });
  assert.notEqual(statSync(root, { bigint: true }).ino, origRootStat.ino);
  overrideDir.set(root, { ino: origRootStat.ino, birthtimeNs: origRootStat.birthtimeNs });
  devOffset = 7n;
  const collisionPlan = planCodex(db, createMock({ rootDir: root, homeDir: home }), { force: true });
  assert.equal(collisionPlan.incompleteProviders.has('codex'), true);
  assert.equal(collisionPlan.items.length, 0);
  assert.equal(db.prepare("SELECT text FROM messages WHERE session_id=? AND role='user'").get(`codex:${origId}`).text, 'original witnessed store');
});

test('multi-root device shift recovers verified historical owner while unwitnessed colliding root fails closed', async t => {
  let devOffset = 0n;
  const overrideDir = new Map();
  const home = makeTempDir('obelisk-codex-353-multi-collision-');
  const rootA = join(home, 'root-a');
  const rootB = join(home, 'root-b');
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        const custom = overrideDir.get(String(target));
        const applyDev = devOffset !== 0n && String(target).startsWith(home);
        if (!applyDev && custom === undefined) return result;
        const nextDev = applyDev
          ? (options?.bigint ? result.dev + devOffset : result.dev + Number(devOffset))
          : result.dev;
        if (options?.bigint) {
          return Object.assign(result, {
            dev: nextDev,
            ...(custom ? { ino: custom.ino, birthtimeNs: custom.birthtimeNs, birthtimeMs: Number(custom.birthtimeNs) / 1e6 } : {}),
          });
        }
        return Object.assign(result, {
          dev: nextDev,
          ...(custom ? { ino: Number(custom.ino), birthtimeMs: Number(custom.birthtimeNs) / 1e6 } : {}),
        });
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexProvider: createMock } = await import('../packages/core/src/providers/codex.ts?multi-collision-353');

  const idA = '019ed000-0000-7000-8000-000000000973';
  const idB = '019ed000-0000-7000-8000-000000000974';
  writeRollout(rootA, { id: idA, userText: 'root A original' });
  const fileB = writeRollout(rootB, { id: idB, userText: 'root B original' });
  const db = freshDb();
  t.after(() => db.close());
  assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, createMock({ roots: [rootA, rootB], homeDir: home })) }).complete, true);

  const statA = statSync(rootA, { bigint: true });
  // Replace rootA with colliding (ino, birthtimeNs) and zero witnesses, while rootB retains verified witness + append.
  renameSync(rootA, `${rootA}-offline`);
  writeRollout(rootA, { id: '019ed000-0000-7000-8000-000000000975', userText: 'root A replacement' });
  overrideDir.set(rootA, { ino: statA.ino, birthtimeNs: statA.birthtimeNs });
  appendFileSync(fileB, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'root B appended' } })}\n`);
  devOffset = 7n;

  const multiPlan = planCodex(db, createMock({ roots: [rootA, rootB], homeDir: home }));
  assert.equal(multiPlan.incompleteProviders.has('codex'), true);
  assert.deepEqual(multiPlan.items.map(i => i.unit.key), [fileB]);
  assert.ok(multiPlan.retainedSessions.some(s => s.sessionId.endsWith(idA)));
});

test('replacing a verified device-shifted rollout between discovery and parse fails closed without rebinding cached UUID', t => {
  const storeTag = ':codex-store-v1:';
  const home = makeTempDir('obelisk-codex-353-discovery-race-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000981';
  const path = writeRollout(root, { id, userText: 'original race history' });
  const db = freshDb();
  t.after(() => db.close());
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: createProviderIndexPlan(db, registry) }).complete, true);

  const [base, suffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor.split(storeTag);
  const parts = base.split(':');
  const data = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  const shiftedDev = String(BigInt(data.dev) + 7n);
  data.dev = shiftedDev;
  parts[5] = Buffer.from(JSON.stringify(data)).toString('base64url');
  const store = JSON.parse(Buffer.from(suffix, 'base64url').toString('utf8'));
  store.identity = store.identity.replace(/^[^:]+/, shiftedDev);
  const prior = `${parts.join(':')}${storeTag}${Buffer.from(JSON.stringify(store)).toString('base64url')}`;
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(prior, path);

  const plan = createProviderIndexPlan(db, registry);
  assert.equal(plan.items.length, 1);
  assert.ok(plan.items[0].unit.meta.verifiedContinuity);

  const replacement = join(home, 'replacement.jsonl');
  writeFileSync(replacement, readFileSync(path, 'utf8').replace('original race history', 'injected replacement text'));
  renameSync(replacement, path);

  assert.throws(() => indexProviderPlanStrict({ db, plan }), error => error.sourceError?.name === 'RetryableSourceReadError');
  assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?').get(`codex:${id}:000002`).text, 'original race history');
  assert.equal(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(path).cursor, prior);
});

test('malformed store suffix fails closed across raw lookup and discovery without falling back to legacy path', t => {
  const storeTag = ':codex-store-v1:';
  const home = makeTempDir('obelisk-codex-353-malformed-store-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000991';
  const file = writeRollout(root, { id, userText: 'raw malformed guard' });
  const { db, reader } = freshFileDb(t);
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: createProviderIndexPlan(db, registry) }).complete, true);

  const [base, suffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor.split(storeTag);
  const parts = base.split(':');
  const data = JSON.parse(Buffer.from(parts[5], 'base64url').toString('utf8'));
  const shiftedDev = String(BigInt(data.dev) + 7n);
  data.dev = shiftedDev;
  parts[5] = Buffer.from(JSON.stringify(data)).toString('base64url');
  const shiftedBase = parts.join(':');
  const store = JSON.parse(Buffer.from(suffix, 'base64url').toString('utf8'));
  store.identity = store.identity.replace(/^[^:]+/, shiftedDev);
  const validShifted = `${shiftedBase}${storeTag}${Buffer.from(JSON.stringify(store)).toString('base64url')}`;
  const badIdentity = `${shiftedBase}${storeTag}${Buffer.from(JSON.stringify({ ...store, identity: 'bad-device' })).toString('base64url')}`;
  const malformedSuffix = `${shiftedBase}${storeTag}bm90LWpzb24`;

  const uuid = `codex:${id}:000002`;
  const query = createQueryApi(reader, { providerRegistry: registry });
  for (const [cursorValue, expectHit] of [
    [validShifted, true],
    [shiftedBase, true],
    [badIdentity, false],
    [malformedSuffix, false],
  ]) {
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(cursorValue, file);
    const raw = query.raw(uuid);
    if (expectHit) {
      assert.match(raw?.text ?? '', /raw malformed guard/);
    } else {
      assert.equal(raw, null);
      const plan = createProviderIndexPlan(db, registry);
      assert.equal(plan.incompleteProviders.has('codex'), true);
      assert.equal(plan.items.length, 0);
    }
  }
});

test('non-canonical base64url store and state payloads fail closed across raw, discovery, and parse', t => {
  const storeTag = ':codex-store-v1:';
  const b64urlAlphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const home = makeTempDir('obelisk-codex-353-strict-b64url-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-000000000992';
  const childId = '019ed000-0000-7000-8000-000000000993';
  const file = writeRollout(root, { id, userText: 'strict base64url parent' });
  const childFile = writeRollout(root, {
    id: childId,
    userText: 'strict base64url child',
    parentThreadId: id,
  });
  const { db, reader } = freshFileDb(t);
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: createProviderIndexPlan(db, registry) }).complete, true);

  const liveCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor;
  const [liveBase, liveSuffix] = liveCursor.split(storeTag);
  assert.ok(liveSuffix, 'expected store checkpoint suffix on head');
  const liveParts = liveBase.split(':');
  const liveState = JSON.parse(Buffer.from(liveParts[5], 'base64url').toString('utf8'));
  const childCursor = `${liveState.treeMembers[childFile]}${storeTag}${liveSuffix}`;
  const shiftedDev = String(BigInt(liveState.dev) + 7n);
  const shiftedParts = [...liveParts];
  shiftedParts[5] = Buffer.from(JSON.stringify({ ...liveState, dev: shiftedDev })).toString('base64url');
  const shiftedBase = shiftedParts.join(':');

  const liveStore = JSON.parse(Buffer.from(liveSuffix, 'base64url').toString('utf8'));
  // Ensure at least one unused trailing bit (len % 4 === 2 or 3) so flipping bit 0 keeps decoded JSON identical.
  const paddedStore = { ...liveStore, aliases: [...liveStore.aliases] };
  let unalignedAlias = `${root}-pad`;
  while (Buffer.from(JSON.stringify({ ...paddedStore, aliases: [...paddedStore.aliases, unalignedAlias] })).length % 3 === 0) {
    unalignedAlias += 'x';
  }
  const canonicalUnaligned = Buffer.from(
    JSON.stringify({ ...paddedStore, aliases: [...paddedStore.aliases, unalignedAlias] }),
  ).toString('base64url');
  assert.notEqual(canonicalUnaligned.length % 4, 0);
  const lastCharIdx = b64urlAlphabet.indexOf(canonicalUnaligned.at(-1));
  const nonCanonicalBits = `${canonicalUnaligned.slice(0, -1)}${b64urlAlphabet[lastCharIdx ^ 1]}`;
  assert.equal(
    Buffer.from(nonCanonicalBits, 'base64url').toString('utf8'),
    Buffer.from(canonicalUnaligned, 'base64url').toString('utf8'),
  );
  const withPadding = `${canonicalUnaligned}${'='.repeat(4 - (canonicalUnaligned.length % 4))}`;
  const badLengthMod4Eq1 = canonicalUnaligned.length % 4 === 2
    ? canonicalUnaligned.slice(0, -1)
    : `${canonicalUnaligned.slice(0, -2)}`;
  assert.equal(badLengthMod4Eq1.length % 4, 1);

  const shiftedStore = { ...liveStore, identity: liveStore.identity.replace(/^[^:]+/, shiftedDev) };
  const validShiftedSuffix = Buffer.from(JSON.stringify(shiftedStore)).toString('base64url');

  const invalidSuffixPayloads = [
    `${liveSuffix}!`,
    `${validShiftedSuffix}!`,
    `${liveSuffix.slice(0, 8)} ${liveSuffix.slice(8)}`,
    `${liveSuffix}\n`,
    withPadding,
    badLengthMod4Eq1,
    nonCanonicalBits,
    'bm90LWpzb24',
    '',
    `${liveSuffix}${storeTag}${liveSuffix}`,
  ];

  const query = createQueryApi(reader, { providerRegistry: registry });
  const parentUuid = `codex:${id}:000002`;
  const childUuid = `codex:${childId}:000002`;

  // Control: storeless (absent suffix) on live device still succeeds.
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(liveBase, file);
  assert.match(query.raw(parentUuid)?.text ?? '', /strict base64url parent/);

  // Every malformed suffix must fail closed on live-device base cursors (before shifted control).
  for (const badPayload of invalidSuffixPayloads) {
    const badCursor = `${liveBase}${storeTag}${badPayload}`;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badCursor, file);
    assert.equal(query.raw(parentUuid), null, `raw() must return null for malformed store suffix (${JSON.stringify(badPayload)})`);
    const plan = createProviderIndexPlan(db, registry);
    assert.equal(plan.incompleteProviders.has('codex'), true, `discover() must mark codex incomplete for malformed suffix (${JSON.stringify(badPayload)})`);
    assert.equal(plan.items.length, 0, `discover() must emit no items for malformed suffix (${JSON.stringify(badPayload)})`);
    assert.throws(
      () => [...provider.parse({ key: file, sessionId: `codex:${id}`, meta: { source: 'codex' } }, badCursor)],
      error => error.name === 'RetryableSourceReadError',
      `provider.parse() must fail closed for malformed suffix (${JSON.stringify(badPayload)})`,
    );
  }

  // Control: valid shifted store suffix succeeds, and every malformed suffix fails closed on shifted-device cursors.
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(`${shiftedBase}${storeTag}${validShiftedSuffix}`, file);
  assert.match(query.raw(parentUuid)?.text ?? '', /strict base64url parent/);

  for (const badPayload of invalidSuffixPayloads) {
    const badCursor = `${shiftedBase}${storeTag}${badPayload}`;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badCursor, file);
    assert.equal(query.raw(parentUuid), null, `raw() must return null for malformed shifted store suffix (${JSON.stringify(badPayload)})`);
    const plan = createProviderIndexPlan(db, registry);
    assert.equal(plan.incompleteProviders.has('codex'), true, `discover() must mark codex incomplete for malformed shifted suffix (${JSON.stringify(badPayload)})`);
    assert.equal(plan.items.length, 0, `discover() must emit no items for malformed shifted suffix (${JSON.stringify(badPayload)})`);
    assert.throws(
      () => [...provider.parse({ key: file, sessionId: `codex:${id}`, meta: { source: 'codex' } }, badCursor)],
      error => error.name === 'RetryableSourceReadError',
      `provider.parse() must fail closed for malformed shifted suffix (${JSON.stringify(badPayload)})`,
    );
  }

  // Restore parent cursor and verify subagent raw lookup fails closed when embedded child cursor has trailing `!`.
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(liveCursor, file);
  assert.match(query.raw(childUuid)?.text ?? '', /strict base64url child/);
  const corruptChildTreeCursor = [...liveParts.slice(0, 5), Buffer.from(JSON.stringify({
    ...liveState,
    treeMembers: { ...liveState.treeMembers, [childFile]: `${childCursor}!` },
  })).toString('base64url')].join(':') + `${storeTag}${liveSuffix}`;
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(corruptChildTreeCursor, file);
  assert.equal(query.raw(childUuid), null, 'subagent raw() must fail closed on trailing ! in child store suffix');

  // Restore tree cursor and verify malformed outer state (parts[5] with trailing !) also fails closed.
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(liveCursor, file);
  const corruptStateLive = [...liveParts.slice(0, 5), `${liveParts[5]}!`].join(':') + `${storeTag}${liveSuffix}`;
  const corruptStateShifted = [...shiftedParts.slice(0, 5), `${shiftedParts[5]}!`].join(':') + `${storeTag}${validShiftedSuffix}`;
  for (const badStateCursor of [corruptStateLive, corruptStateShifted]) {
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badStateCursor, file);
    assert.equal(query.raw(parentUuid), null, 'raw() must reject trailing ! in outer cursor state');
  }
});

test('built CLI incremental --query retains incomplete family on child EACCES under device shift and converges after chmod restore', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => {
  const storeTag = ':codex-store-v1:';
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const shiftBaseCursor = (base, delta, shiftEmbeddedMembers = false) => {
    const parts = base.split(':');
    const data = decodePart(parts[5]);
    data.dev = String(BigInt(data.dev) + delta);
    if (shiftEmbeddedMembers && data.treeMembers) {
      const nextMembers = {};
      for (const [mp, mc] of Object.entries(data.treeMembers)) {
        nextMembers[mp] = shiftBaseCursor(mc, delta, false);
      }
      data.treeMembers = nextMembers;
    }
    parts[5] = encodePart(data);
    return parts.join(':');
  };
  const shiftCursor = (cursor, delta, shiftEmbeddedMembers = false) => {
    const [base, suffix] = cursor.split(storeTag);
    const shiftedBase = shiftBaseCursor(base, delta, shiftEmbeddedMembers);
    const store = decodePart(suffix);
    store.identity = store.identity.replace(/^[^:]+/, String(BigInt(store.identity.split(':')[0]) + delta));
    return `${shiftedBase}${storeTag}${encodePart(store)}`;
  };

  for (const shiftChild of [true, false]) {
    const home = makeTempDir(`obelisk-codex-353-eacces-child-${shiftChild ? 'both' : 'parent-only'}-`);
    const root = join(home, '.codex');
    const parentId = `019ed000-0000-7000-8000-0000000009a${shiftChild ? '1' : '4'}`;
    const childId = `019ed000-0000-7000-8000-0000000009a${shiftChild ? '2' : '5'}`;
    const disjointId = `019ed000-0000-7000-8000-0000000009a${shiftChild ? '3' : '6'}`;
    const parentPath = writeRollout(root, { id: parentId, userText: 'eacces parent initial' });
    const childPath = writeRollout(root, { id: childId, parentThreadId: parentId, userText: 'eacces child initial' });

    assert.equal(runCli(['--build'], { home }).status, 0);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    try {
      const liveParentCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor;
      const liveChildBase = decodePart(liveParentCursor.split(storeTag)[0].split(':')[5]).treeMembers[childPath];
      const shiftedParentCursor = shiftCursor(liveParentCursor, 7n, shiftChild);
      const expectedChildBase = shiftChild ? shiftBaseCursor(liveChildBase, 7n, false) : liveChildBase;

      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(shiftedParentCursor, parentPath);
      db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

      const queryPath = join(home, 'query.mjs');
      writeFileSync(queryPath, `return {
        sessions: sessions({ source: 'codex' }).map(s => s.id).sort(),
        familyTexts: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY uuid", ${JSON.stringify(`codex:${parentId}`)}).map(r => r.text),
        subagents: sql("SELECT agent_id, session_id FROM subagents WHERE session_id=?", ${JSON.stringify(`codex:${parentId}`)}),
        disjointTexts: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY uuid", ${JSON.stringify(`codex:${disjointId}`)}).map(r => r.text),
      };`);

      let disjointPath;
      chmodSync(childPath, 0o000);
      try {
        appendFileSync(parentPath, `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'eacces parent appended' } })}\n`);
        disjointPath = writeRollout(root, { id: disjointId, userText: 'eacces disjoint rollout' });

        const q1 = runCli(['--query', queryPath], { home });
        assert.equal(q1.status, 0, q1.stdout || q1.stderr);
        const out1 = JSON.parse(q1.stdout);
        assert.deepEqual(out1.sessions, [`codex:${parentId}`, `codex:${disjointId}`].sort());
        assert.deepEqual(out1.familyTexts, ['eacces parent initial', 'eacces child initial']);
        assert.deepEqual(out1.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);
        assert.deepEqual(out1.disjointTexts, ['eacces disjoint rollout']);

        const retainedCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor;
        assert.equal(retainedCursor, shiftedParentCursor);
        assert.equal(decodePart(retainedCursor.split(storeTag)[0].split(':')[5]).treeMembers[childPath], expectedChildBase);
        const disjointCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(disjointPath)?.cursor ?? null;
        assert.ok(disjointCursor !== null && disjointCursor.includes(storeTag));
      } finally {
        chmodSync(childPath, 0o644);
      }

      db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
      const q2 = runCli(['--query', queryPath], { home });
      assert.equal(q2.status, 0, q2.stdout || q2.stderr);
      const out2 = JSON.parse(q2.stdout);
      assert.deepEqual(out2.sessions, [`codex:${parentId}`, `codex:${disjointId}`].sort());
      assert.deepEqual(out2.familyTexts, ['eacces parent initial', 'eacces parent appended', 'eacces child initial']);
      assert.deepEqual(out2.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);

      const liveDev = String(statSync(parentPath, { bigint: true }).dev);
      const liveRootDev = String(statSync(root, { bigint: true }).dev);
      const [healedParentBase, healedParentSuffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor.split(storeTag);
      const healedParentState = decodePart(healedParentBase.split(':')[5]);
      assert.equal(healedParentState.dev, liveDev);
      assert.equal(decodePart(healedParentSuffix).identity.split(':')[0], liveRootDev);
      assert.equal(decodePart(healedParentState.treeMembers[childPath].split(':')[5]).dev, liveDev);
    } finally {
      db.close();
    }
  }
});

test('mixed .jsonl and .zst archive family preserves shifted checkpoint legs across torn append and converges on newline', t => {
  const storeTag = ':codex-store-v1:';
  const decodePart = value => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  const encodePart = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const zstMetaTag = ':codex-zst-meta-v1:';
  const shiftAnyBase = (base, delta) => {
    const hasZstMeta = base.includes(zstMetaTag);
    const [zstHead, zstMetaB64] = hasZstMeta ? base.split(zstMetaTag) : [base, null];
    const parts = zstHead.split(':');
    if (parts[5] === 'codex-zst-v2' || parts[5] === 'codex-basic-v2') {
      parts[6] = String(BigInt(parts[6]) + delta);
      if (hasZstMeta && zstMetaB64) {
        const meta = decodePart(zstMetaB64);
        if (meta.treeMembers) {
          const nextMembers = {};
          for (const [mp, mc] of Object.entries(meta.treeMembers)) {
            nextMembers[mp] = shiftAnyBase(mc, delta);
          }
          meta.treeMembers = nextMembers;
        }
        return `${parts.join(':')}${zstMetaTag}${encodePart(meta)}`;
      }
      return parts.join(':');
    }
    const data = decodePart(parts[5]);
    data.dev = String(BigInt(data.dev) + delta);
    if (data.treeMembers) {
      const nextMembers = {};
      for (const [mp, mc] of Object.entries(data.treeMembers)) {
        nextMembers[mp] = shiftAnyBase(mc, delta);
      }
      data.treeMembers = nextMembers;
    }
    parts[5] = encodePart(data);
    return parts.join(':');
  };
  const shiftAnyCursor = (cursor, delta) => {
    const [base, suffix] = cursor.split(storeTag);
    const shiftedBase = shiftAnyBase(base, delta);
    const store = decodePart(suffix);
    store.identity = store.identity.replace(/^[^:]+/, String(BigInt(store.identity.split(':')[0]) + delta));
    return `${shiftedBase}${storeTag}${encodePart(store)}`;
  };

  // (a) Plain .jsonl parent + compressed .jsonl.zst child: torn append on .jsonl parent preserves both old dev legs.
  {
    const home = makeTempDir('obelisk-codex-353-mixed-plain-parent-');
    const root = join(home, '.codex');
    const parentId = '019ed000-0000-7000-8000-0000000009b1';
    const childId = '019ed000-0000-7000-8000-0000000009b2';
    const parentPath = writeRollout(root, { id: parentId, userText: 'mixed plain parent init' });
    const childZstPath = writeRollout(root, { id: childId, parentThreadId: parentId, userText: 'mixed zst child init', compressed: true });

    assert.equal(runCli(['--build'], { home }).status, 0);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    t.after(() => db.close());

    const liveDev = String(statSync(parentPath, { bigint: true }).dev);
    const liveRootDev = String(statSync(root, { bigint: true }).dev);
    const shiftedParentCursor = shiftAnyCursor(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentPath).cursor, 7n);
    const shiftedDev = decodePart(shiftedParentCursor.split(storeTag)[0].split(':')[5]).dev;
    const shiftedRootDev = decodePart(shiftedParentCursor.split(storeTag)[1]).identity.split(':')[0];

    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(shiftedParentCursor, parentPath);
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const tornEvent = `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'mixed parent healed append' } })}\n`;
    appendFileSync(parentPath, tornEvent.slice(0, -1));

    const queryPath = join(home, 'query.mjs');
    writeFileSync(queryPath, `return {
      ids: sessions({ source: 'codex' }).map(s => s.id).sort(),
      texts: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY uuid", ${JSON.stringify(`codex:${parentId}`)}).map(r => r.text),
      subagents: sql("SELECT agent_id, session_id FROM subagents WHERE session_id=?", ${JSON.stringify(`codex:${parentId}`)}),
      rawParent: raw(${JSON.stringify(`codex:${parentId}:000002`)})?.text ?? null,
      rawChild: raw(${JSON.stringify(`codex:${childId}:000002`)})?.text ?? null,
    };`);

    const q1 = runCli(['--query', queryPath], { home });
    assert.equal(q1.status, 0, q1.stdout || q1.stderr);
    const out1 = JSON.parse(q1.stdout);
    assert.deepEqual(out1.ids, [`codex:${parentId}`]);
    assert.deepEqual(out1.texts, ['mixed plain parent init', 'mixed zst child init']);
    assert.deepEqual(out1.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);
    assert.match(out1.rawParent ?? '', /mixed plain parent init/);
    assert.match(out1.rawChild ?? '', /mixed zst child init/);

    const parentRowAfterTorn = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(parentPath);
    assert.equal(parentRowAfterTorn.replay_required, 0);
    const [tornBase, tornSuffix] = parentRowAfterTorn.cursor.split(storeTag);
    assert.equal(decodePart(tornBase.split(':')[5]).dev, shiftedDev, 'torn append on .jsonl member must preserve old file dev leg');
    assert.equal(decodePart(tornSuffix).identity.split(':')[0], shiftedRootDev, 'torn append on .jsonl member must preserve old store dev leg');

    appendFileSync(parentPath, '\n');
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
    const q2 = runCli(['--query', queryPath], { home });
    assert.equal(q2.status, 0, q2.stdout || q2.stderr);
    const out2 = JSON.parse(q2.stdout);
    assert.deepEqual(out2.ids, [`codex:${parentId}`]);
    assert.deepEqual(out2.texts, ['mixed plain parent init', 'mixed parent healed append', 'mixed zst child init']);
    assert.deepEqual(out2.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);

    const parentAfterHeal = db.prepare('SELECT cursor, replay_required FROM index_state WHERE jsonl_path=?').get(parentPath);
    assert.equal(parentAfterHeal.replay_required, 0);
    const [healedBase, healedSuffix] = parentAfterHeal.cursor.split(storeTag);
    const healedState = decodePart(healedBase.split(':')[5]);
    assert.equal(healedState.dev, liveDev);
    assert.equal(decodePart(healedSuffix).identity.split(':')[0], liveRootDev);
    assert.equal(Number(healedBase.split(':')[2]), statSync(parentPath).size);

    const zstBase = healedState.treeMembers[childZstPath].split(zstMetaTag)[0];
    assert.equal(zstBase.split(':')[5], 'codex-zst-v2');
    assert.equal(zstBase.split(':')[6], String(statSync(childZstPath, { bigint: true }).dev));
  }

  // (b) Compressed .jsonl.zst parent + plain .jsonl child: torn append on .jsonl child heals cleanly without splitting family.
  {
    const home = makeTempDir('obelisk-codex-353-mixed-zst-parent-');
    const root = join(home, '.codex');
    const parentId = '019ed000-0000-7000-8000-0000000009b3';
    const childId = '019ed000-0000-7000-8000-0000000009b4';
    const parentZstPath = writeRollout(root, { id: parentId, userText: 'mixed zst parent init', compressed: true });
    const childPath = writeRollout(root, { id: childId, parentThreadId: parentId, userText: 'mixed plain child init' });

    assert.equal(runCli(['--build'], { home }).status, 0);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
    t.after(() => db.close());

    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(
      shiftAnyCursor(db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentZstPath).cursor, 7n),
      parentZstPath,
    );
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();

    const tornChildEvent = `${JSON.stringify({ type: 'event_msg', timestamp: '2026-06-15T10:05:00Z', payload: { type: 'user_message', message: 'mixed child healed append' } })}\n`;
    appendFileSync(childPath, tornChildEvent.slice(0, -1));

    const queryPath = join(home, 'query.mjs');
    writeFileSync(queryPath, `return {
      ids: sessions({ source: 'codex' }).map(s => s.id).sort(),
      texts: sql("SELECT text FROM messages WHERE session_id=? AND role='user' ORDER BY uuid", ${JSON.stringify(`codex:${parentId}`)}).map(r => r.text),
      subagents: sql("SELECT agent_id, session_id FROM subagents WHERE session_id=?", ${JSON.stringify(`codex:${parentId}`)}),
    };`);

    const q1 = runCli(['--query', queryPath], { home });
    assert.equal(q1.status, 0, q1.stdout || q1.stderr);
    const out1 = JSON.parse(q1.stdout);
    assert.deepEqual(out1.ids, [`codex:${parentId}`]);
    assert.deepEqual(out1.texts, ['mixed zst parent init', 'mixed plain child init']);
    assert.deepEqual(out1.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);

    appendFileSync(childPath, '\n');
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
    const q2 = runCli(['--query', queryPath], { home });
    assert.equal(q2.status, 0, q2.stdout || q2.stderr);
    const out2 = JSON.parse(q2.stdout);
    assert.deepEqual(out2.ids, [`codex:${parentId}`]);
    assert.deepEqual(out2.texts, ['mixed zst parent init', 'mixed plain child init', 'mixed child healed append']);
    assert.deepEqual(out2.subagents, [{ agent_id: `codex:${childId}`, session_id: `codex:${parentId}` }]);

    const [healedZstParentBase, healedZstParentSuffix] = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(parentZstPath).cursor.split(storeTag);
    const healedZstMeta = decodePart(healedZstParentBase.split(zstMetaTag)[1]);
    const childBase = healedZstMeta.treeMembers[childPath];
    assert.equal(decodePart(childBase.split(':')[5]).dev, String(statSync(childPath, { bigint: true }).dev));
    assert.equal(decodePart(healedZstParentSuffix).identity.split(':')[0], String(statSync(root, { bigint: true }).dev));
    assert.equal(Number(childBase.split(':')[2]), statSync(childPath).size);
  }
});

test('valid base64url JSON payloads with invalid field types or numeric domains fail closed across store, cursor, bloom, raw, discovery, and parse', t => {
  const storeTag = ':codex-store-v1:';
  const encodeJson = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const home = makeTempDir('obelisk-codex-353-json-domain-');
  const root = join(home, '.codex');
  const id = '019ed000-0000-7000-8000-0000000009c1';
  const childId = '019ed000-0000-7000-8000-0000000009c2';
  const file = writeRollout(root, { id, userText: 'json domain parent' });
  const childFile = writeRollout(root, { id: childId, parentThreadId: id, userText: 'json domain child' });
  const { db, reader } = freshFileDb(t);
  const provider = createCodexProvider({ rootDir: root, homeDir: home });
  const registry = createProviderRegistry([provider]);
  assert.equal(indexProviderPlanStrict({ db, plan: createProviderIndexPlan(db, registry) }).complete, true);

  const liveCursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(file).cursor;
  const [liveBase, liveSuffix] = liveCursor.split(storeTag);
  const liveParts = liveBase.split(':');
  const liveState = JSON.parse(Buffer.from(liveParts[5], 'base64url').toString('utf8'));
  const childCursor = `${liveState.treeMembers[childFile]}${storeTag}${liveSuffix}`;
  const liveStore = JSON.parse(Buffer.from(liveSuffix, 'base64url').toString('utf8'));

  const shiftedDev = String(BigInt(liveState.dev) + 7n);
  const shiftedParts = [...liveParts];
  shiftedParts[5] = encodeJson({ ...liveState, dev: shiftedDev });
  const shiftedBase = shiftedParts.join(':');
  const shiftedStore = { ...liveStore, identity: liveStore.identity.replace(/^[^:]+/, shiftedDev) };

  const query = createQueryApi(reader, { providerRegistry: registry });
  const parentUuid = `codex:${id}:000002`;
  const childUuid = `codex:${childId}:000002`;

  // 1. Valid base64url JSON payloads with invalid field types / numeric domains in :codex-store-v1: (parseCodexStore).
  const invalidStoreObjects = [
    null,
    [],
    123,
    'store-string',
    { ...liveStore, identity: 123 },
    { ...liveStore, identity: null },
    { ...liveStore, identity: '-1:10:100' },
    { ...liveStore, identity: '1.5:10:100' },
    { ...liveStore, identity: '0:10:100' },
    { ...liveStore, identity: '1:-2:100' },
    { ...liveStore, identity: '1:2.5:100' },
    { ...liveStore, identity: '1:0:100' },
    { ...liveStore, identity: '1:2:-1' },
    { ...liveStore, identity: '1:2:NaN' },
    { ...liveStore, identity: '1:2' },
    { ...liveStore, aliases: '/tmp/not-array' },
    { ...liveStore, aliases: null },
    { ...liveStore, aliases: {} },
    { ...liveStore, aliases: [123] },
    { ...liveStore, aliases: [null] },
    { ...liveStore, aliases: [root, false] },
    { ...liveStore, defaultOwner: 'true' },
    { ...liveStore, defaultOwner: 1 },
    { ...liveStore, defaultOwner: null },
    { ...liveStore, defaultOwner: [] },
    { ...liveStore, birthtimeNs: 123456789 },
    { ...liveStore, birthtimeNs: null },
    { ...liveStore, birthtimeNs: '' },
    { ...liveStore, birthtimeNs: '0' },
    { ...liveStore, birthtimeNs: '-100' },
    { ...liveStore, birthtimeNs: '12.34' },
    { ...liveStore, birthtimeNs: 'abc' },
  ];

  for (const base of [liveBase, shiftedBase]) {
    for (const badStore of invalidStoreObjects) {
      const badCursor = `${base}${storeTag}${encodeJson(badStore)}`;
      db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badCursor, file);
      assert.equal(query.raw(parentUuid), null, `rawCodex must fail closed for store payload ${JSON.stringify(badStore)}`);
      const plan = createProviderIndexPlan(db, registry);
      assert.equal(plan.incompleteProviders.has('codex'), true, `discover must mark codex incomplete for store payload ${JSON.stringify(badStore)}`);
      assert.equal(plan.items.some(item => item.unit.key === file), false, `discover must withhold unit for store payload ${JSON.stringify(badStore)}`);
      assert.ok(plan.retainedSessions.some(s => s.sessionId === `codex:${id}`));
      assert.throws(
        () => [...provider.parse({ key: file, sessionId: `codex:${id}`, meta: { source: 'codex' } }, badCursor)],
        error => error.name === 'RetryableSourceReadError',
        `provider.parse must fail closed for store payload ${JSON.stringify(badStore)}`,
      );
    }
  }

  // Child store suffix with invalid field types inside embedded treeMembers also fails closed on subagent raw().
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(liveCursor, file);
  const [childBase] = childCursor.split(storeTag);
  for (const badChildStore of [
    { ...liveStore, aliases: [42] },
    { ...liveStore, defaultOwner: 'yes' },
    { ...liveStore, birthtimeNs: '-9' },
    { ...liveStore, identity: '1.5:2:3' },
  ]) {
    const badChildTreeCursor = [...liveParts.slice(0, 5), encodeJson({
      ...liveState,
      treeMembers: { ...liveState.treeMembers, [childFile]: `${childBase}${storeTag}${encodeJson(badChildStore)}` },
    })].join(':') + `${storeTag}${liveSuffix}`;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badChildTreeCursor, file);
    assert.equal(query.raw(childUuid), null);
  }
  db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(liveCursor, file);

  // 2. Valid base64url JSON payloads with invalid field types / numeric domains / blooms in parts[5] (decodeCodexCursor / decodeBloom).
  const invalidStateObjects = [
    null,
    [],
    'state-string',
    { ...liveState, v: 3 },
    { ...liveState, v: '4' },
    { ...liveState, threadRawId: 123 },
    { ...liveState, meta: null },
    { ...liveState, meta: [] },
    { ...liveState, dev: 123 },
    { ...liveState, dev: -1 },
    { ...liveState, dev: 1.5 },
    { ...liveState, dev: '-1' },
    { ...liveState, dev: '1.5' },
    { ...liveState, sourceInode: 123 },
    { ...liveState, sourceInode: -1 },
    { ...liveState, sourceInode: 1.5 },
    { ...liveState, sourceInode: '-1' },
    { ...liveState, sourceInode: '1.5' },
    { ...liveState, sourceBirthtimeNs: 12345 },
    { ...liveState, sourceBirthtimeNs: null },
    { ...liveState, sourceBirthtimeNs: '0' },
    { ...liveState, sourceBirthtimeNs: '-5' },
    { ...liveState, sourceBirthtimeNs: '1.5' },
    { ...liveState, sourceBirthtimeNs: 'bad' },
    { ...liveState, sourceIdentityEncoding: 'v2' },
    { ...liveState, sourceIdentityEncoding: 123 },
    { ...liveState, completeLineOffset: -1 },
    { ...liveState, completeLineOffset: 1.5 },
    { ...liveState, completeLineOffset: '10' },
    { ...liveState, sourceSize: -1 },
    { ...liveState, sourceSize: 1.5 },
    { ...liveState, sourceSize: '10' },
    { ...liveState, verifiedSourceSize: -1 },
    { ...liveState, verifiedSourceSize: 1.5 },
    { ...liveState, verifiedCompleteLineOffset: -1 },
    { ...liveState, verifiedCompleteLineOffset: 1.5 },
    { ...liveState, verifiedCompleteLineOffset: liveState.verifiedSourceSize + 1 },
    { ...liveState, terminated: 'true' },
    { ...liveState, verifiedPrefix: 1 },
    { ...liveState, chunkHashes: 'not-array' },
    { ...liveState, chunkHashes: [123] },
    { ...liveState, openCallMessageUuids: [] },
    { ...liveState, openCallMessageUuids: { call1: 123 } },
    { ...liveState, messageCount: 1.5 },
    { ...liveState, messageCount: '1' },
    { ...liveState, totalInputTokens: null },
    { ...liveState, totalOutputTokens: '0' },
    { ...liveState, eventMessageBloom: null },
    { ...liveState, eventMessageBloom: 123 },
    { ...liveState, eventMessageBloom: '' },
    { ...liveState, eventMessageBloom: Buffer.alloc(16).toString('base64url') },
    { ...liveState, eventMessageBloom: Buffer.alloc(32767).toString('base64url') },
    { ...liveState, eventMessageBloom: Buffer.alloc(32769).toString('base64url') },
    { ...liveState, eventMessageBloom: `${liveState.eventMessageBloom}!` },
    { ...liveState, responseMessageBloom: null },
    { ...liveState, responseMessageBloom: [] },
    { ...liveState, responseMessageBloom: Buffer.alloc(32767).toString('base64url') },
    { ...liveState, responseMessageBloom: `${Buffer.alloc(16).toString('base64url')}==` },
  ];

  // Outer cursor numeric domain invalidations (negative/float inode or float size).
  const invalidOuterTuples = [
    [liveParts[0], liveParts[1], liveParts[2], liveParts[3], '-1', liveParts[5]].join(':'),
    [liveParts[0], liveParts[1], liveParts[2], liveParts[3], '1.5', liveParts[5]].join(':'),
    [liveParts[0], liveParts[1], '1.5', liveParts[3], liveParts[4], liveParts[5]].join(':'),
  ];
  for (const badOuterBase of invalidOuterTuples) {
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(`${badOuterBase}${storeTag}${liveSuffix}`, file);
    assert.equal(query.raw(parentUuid), null, `rawCodex must reject malformed outer cursor ${badOuterBase}`);

    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(`${badOuterBase}${storeTag}${encodeJson(shiftedStore)}`, file);
    assert.equal(query.raw(parentUuid), null);
    const plan = createProviderIndexPlan(db, registry);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.equal(plan.items.some(item => item.unit.key === file), false);
    assert.ok(plan.retainedSessions.some(s => s.sessionId === `codex:${id}`));
  }

  for (const badState of invalidStateObjects) {
    const encodedState = encodeJson(badState);
    const badLiveStateCursor = `${[...liveParts.slice(0, 5), encodedState].join(':')}${storeTag}${liveSuffix}`;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badLiveStateCursor, file);
    assert.equal(query.raw(parentUuid), null, `rawCodex must fail closed for state payload ${JSON.stringify(badState)}`);

    // Under shifted store, discovery must quarantine the invalid/unverified checkpoint and retain the cached session.
    const badShiftedStateCursor = `${[...liveParts.slice(0, 5), encodedState].join(':')}${storeTag}${encodeJson(shiftedStore)}`;
    db.prepare('UPDATE index_state SET cursor=? WHERE jsonl_path=?').run(badShiftedStateCursor, file);
    assert.equal(query.raw(parentUuid), null);
    const plan = createProviderIndexPlan(db, registry);
    assert.equal(plan.incompleteProviders.has('codex'), true, `discover must mark codex incomplete for shifted bad state ${JSON.stringify(badState)}`);
    assert.equal(plan.items.some(item => item.unit.key === file), false);
    assert.ok(plan.retainedSessions.some(s => s.sessionId === `codex:${id}`));
  }
});

test('scope migration with a retained sibling still publishes the reclaimed bare root after retracting migrating children', () => {
  const home = makeTempDir('obelisk-codex-migration-retained-sort-');
  const custom = join(home, 'custom');
  const defaultRoot = join(home, '.codex');
  const sharedParent = '019ed000-0000-7000-8000-000000000791';
  const migratingChild = '019ed000-0000-7000-8000-000000000792';
  const retainedParent = '019ed000-0000-7000-8000-000000000793';
  const retainedChild = '019ed000-0000-7000-8000-000000000794';

  writeRollout(custom, { id: sharedParent, userText: 'custom parent' });
  writeRollout(custom, { id: migratingChild, parentThreadId: sharedParent, userText: 'custom child' });
  const retainedParentPath = writeRollout(custom, { id: retainedParent, userText: 'retained parent' });
  writeRollout(custom, { id: retainedChild, parentThreadId: retainedParent, userText: 'retained child' });

  const db = freshDb();
  try {
    const initial = createCodexProvider({ rootDir: custom, homeDir: home });
    assert.equal(indexProviderPlanStrict({ db, plan: planCodex(db, initial) }).complete, true);

    // Leave retainedChild orphaned so discover() calls ctx.retainSession() for retainedParent
    // during the same pass that custom migrates sharedParent+migratingChild and defaultRoot reclaims bare sharedParent.
    unlinkSync(retainedParentPath);
    writeRollout(defaultRoot, { id: sharedParent, userText: 'default reclaimed parent' });

    const multi = createCodexProvider({ roots: [custom, defaultRoot], homeDir: home });
    const plan = planCodex(db, multi);
    assert.equal(plan.incompleteProviders.has('codex'), true);
    assert.ok(plan.retainedSessions.some(s => s.sessionId === `codex:${retainedParent}`));
    indexProviderPlanStrict({ db, plan });

    const scopedParent = `codex:${codexRootScope(custom, home)}:${sharedParent}`;
    const bareParent = `codex:${sharedParent}`;
    const hasMessage = db.prepare('SELECT 1 FROM messages WHERE session_id=? AND text=?');
    assert.ok(hasMessage.get(scopedParent, 'custom parent'), 'migrated scoped parent exists');
    assert.ok(hasMessage.get(scopedParent, 'custom child'), 'migrated scoped child exists');
    assert.ok(hasMessage.get(bareParent, 'default reclaimed parent'), 'reclaimed bare parent must survive migrating child retraction');
    assert.ok(db.prepare('SELECT 1 FROM sessions WHERE id=?').get(bareParent), 'reclaimed bare session row exists');
    assert.ok(hasMessage.get(`codex:${retainedParent}`, 'retained parent'), 'retained session history stays intact');
    assert.ok(hasMessage.get(`codex:${retainedParent}`, 'retained child'), 'retained child history stays intact');
  } finally {
    db.close();
  }
});
