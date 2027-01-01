// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Paginated Codex threads (#515, #524, #391). The file grammar and the
// `history_base` fields follow codex-rs `thread-store` at cfbdbdcc: a revert
// writes `rollout-<time>-<thread>_<rollout>.jsonl`, whose base names the page it
// continues by rollout ID and cuts it after `end_byte_offset` decoded bytes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { installSchema } from '../packages/core/src/db.ts';
import { createProviderIndexPlan, indexProviderPlan } from '../packages/core/src/provider-indexing.ts';
import { codexRootScope, createCodexParseMetrics, createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { codexPagesForFile } from '../packages/core/src/providers/codex-pages.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { resolveActiveRemoteTarget, writePersistedRemoteConfig } from '../packages/core/src/remote-config.ts';
import { flushFastLaneBeforeQuery, runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { runWriteTransaction } from '../packages/core/src/tx.ts';
import { decodeUsfTurnPayload } from '../packages/core/src/usf-codec.ts';
import { runCli, runCliAsync, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const THREAD = '01a00000-0000-7000-8000-00000000000a';
const PAGE_2 = '01a00000-0001-7000-8000-0000000000b2';
const PAGE_3 = '01a00000-0002-7000-8000-0000000000c3';
const PAGE_4 = '01a00000-0004-7000-8000-0000000000d4';
const PAGE_5 = '01a00000-0005-7000-8000-0000000000e5';
const OTHER = '01900000-0000-7000-8000-00000000000f';
const OLD_THREAD = 'f0000000-0000-4000-8000-00000000000a';
const CHILD = '01a00000-0000-7000-8000-00000000c41d';
const CHILD_PAGE_2 = '01a00000-0003-7000-8000-0000000c41d2';

const at = (n) => `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z`;
const line = (n, type, payload) => `${JSON.stringify({ timestamp: at(n), ordinal: n, type, payload })}\n`;
const user = (n, text) => line(n, 'event_msg', { type: 'user_message', message: text });
const agent = (n, text) => line(n, 'event_msg', { type: 'agent_message', message: text });
const tokens = (n, total, last) => line(n, 'event_msg', {
  type: 'token_count',
  info: { total_token_usage: { input_tokens: total, output_tokens: total }, last_token_usage: { input_tokens: last, output_tokens: last } },
});
const header = (n, { id = THREAD, base, ...extra } = {}) => line(n, 'session_meta', {
  id, session_id: id, timestamp: at(n), cwd: '/tmp/demo', source: 'cli', thread_source: 'user', history_mode: 'paginated',
  ...(base === undefined ? {} : {
    history_base: { thread_id: base.rollout, end_ordinal_exclusive: n, end_byte_offset: Buffer.byteLength(base.kept) },
  }),
  ...extra,
});
const childSource = { id: CHILD, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: THREAD, depth: 1 } } } };
const spawn = (n, child) => line(n, 'response_item', { type: 'function_call', call_id: `spawn_${n}`, name: 'spawn_agent', arguments: '{"agent_type":"worker","message":"go"}' })
  + line(n, 'response_item', { type: 'function_call_output', call_id: `spawn_${n}`, output: JSON.stringify({ agent_id: child }) });
const fileName = (second, thread, rollout = thread) => (
  `rollout-2026-12-01T00-00-${String(second).padStart(2, '0')}-${thread}${rollout === thread ? '' : `_${rollout}`}.jsonl`
);

function harness(t, { root = makeTempDir('obelisk-codex-pages-'), sessionStorageMode = 'external', codex = { rootDir: root } } = {}) {
  const day = join(root, 'sessions', '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  const provider = createCodexProvider(codex);
  const registry = createProviderRegistry([provider]);
  const db = new DatabaseSync(':memory:');
  installSchema(db);
  t.after(() => db.close());
  const index = (changedPaths, { force = false } = {}) => {
    const errors = [];
    const plan = createProviderIndexPlan(db, registry, { changedPaths, force, readMode: 'normal', sessionStorageMode });
    indexProviderPlan({
      db, plan,
      runTransaction: (label, work) => runWriteTransaction(db, work, { label }),
      onError: (failure) => { errors.push(String(failure?.error?.message ?? failure)); return 'skip'; },
    });
    return {
      errors,
      issues: plan.inventoryIssues.map((issue) => String(issue.error)),
      skipped: plan.skippedArtifacts.map((issue) => String(issue.error)),
    };
  };
  return {
    day, db, provider, index,
    pending: () => createProviderIndexPlan(db, registry, { readMode: 'normal', sessionStorageMode }).items.length,
    put: (name, text, { zst = false } = {}) => {
      const path = join(day, zst ? `${name}.zst` : name);
      writeFileSync(path, zst ? zstdCompressSync(Buffer.from(text)) : text);
      return path;
    },
    texts: (agentId = null) => db.prepare('SELECT text FROM messages WHERE agent_id IS ? ORDER BY timestamp, uuid').all(agentId).map((row) => row.text),
    ids: () => db.prepare('SELECT uuid FROM messages ORDER BY timestamp, uuid').all().map((row) => row.uuid),
    session: () => db.prepare('SELECT * FROM sessions').all(),
    dump: () => ['sessions', 'messages', 'tool_calls', 'tool_results', 'subagents', 'summaries']
      .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all().map((row) => ({ ...row }))),
    raw: (uuid) => createQueryApi(db, { providerRegistry: registry }).raw(uuid)?.text ?? null,
  };
}

// The usual thread: one turn kept and one reverted on the first page, then a second page.
const KEPT = header(0) + user(1, 'keepalpha');
const FIRST = KEPT + user(2, 'undobeta');
const SECOND = header(2, { base: { rollout: THREAD, kept: KEPT } }) + user(5, 'newgamma');

const clean = { errors: [], issues: [], skipped: [] };
const gone = (rollout) => ({ ...clean, skipped: [`Codex history page ${rollout} is missing`] });
const short = (rollout) => ({ ...clean, skipped: [`Codex history page ${rollout} does not end a line at its recorded offset`] });

/** Index the one thread in `h`: its parsed records and its stored rows must assemble to the same detail. */
function assertRoundTrip(h) {
  const [unit, ...others] = h.provider.discover({ lastCursor: () => null });
  assert.equal(others.length, 0);
  const records = [...h.provider.parse(unit, null)];
  assertHarnessConformance(records);
  assert.deepEqual(h.index(), clean);
  const rows = (table) => h.db.prepare(`SELECT * FROM ${table} WHERE session_id=? ORDER BY rowid`).all(unit.sessionId);
  assert.deepEqual(assembleSessionDetail({
    session: h.session()[0], messages: rows('messages'), toolCalls: rows('tool_calls'), toolResults: rows('tool_results'),
    subagents: rows('subagents'), workflows: [], summaries: rows('summaries'),
  }), assembleSessionDetail(records));
  return rows('messages');
}

for (const zst of [false, true]) {
  const form = zst ? '.jsonl.zst' : '.jsonl';

  test(`a continued ${form} thread keeps every page in order under distinct message IDs`, (t) => {
    const h = harness(t);
    const first = header(0) + user(1, 'p1 t1') + agent(2, 'p1 t2') + user(3, 'p1 t3');
    h.put(fileName(0, THREAD), first, { zst });
    const live = h.put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept: first } }) + user(5, 'p2 t1'), { zst });
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['p1 t1', 'p1 t2', 'p1 t3', 'p2 t1']);
    assert.deepEqual(h.ids(), [`codex:${THREAD}:000002`, `codex:${THREAD}:000003`, `codex:${THREAD}:000004`, `codex:${PAGE_2}:000002`]);
    const [session, ...rest] = h.session();
    assert.equal(rest.length, 0);
    assert.deepEqual(
      [session.id, session.jsonl_path, session.message_count, session.started_at, session.ended_at],
      [`codex:${THREAD}`, live, 4, at(0), at(5)],
    );
  });

  test(`reverted ${form} turns leave the index and raw() reads every kept page`, (t) => {
    const h = harness(t);
    h.put(fileName(0, THREAD), FIRST, { zst });
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['keepalpha', 'undobeta']);
    h.put(fileName(4, THREAD, PAGE_2), SECOND, { zst });
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
    assert.equal(h.db.prepare("SELECT count(*) n FROM messages_fts WHERE messages_fts MATCH 'undobeta'").get().n, 0);
    assert.match(h.raw(`codex:${THREAD}:000002`), /keepalpha/);
    assert.match(h.raw(`codex:${PAGE_2}:000002`), /newgamma/);
    assert.equal(h.raw(`codex:${THREAD}:000003`), null, 'a reverted line is not readable as a message');
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  });

  test(`a ${form} page without a history base replaces the thread`, (t) => {
    const h = harness(t);
    h.put(fileName(0, THREAD), header(0) + user(1, 'undone') + user(2, 'undone too'), { zst });
    h.put(fileName(4, THREAD, PAGE_2), header(4) + user(5, 'rewritten'), { zst });
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['rewritten']);
  });
}

test('a three-page chain is cut at every level', (t) => {
  const h = harness(t);
  const one = header(0) + user(1, 'one kept');
  const two = header(2, { base: { rollout: THREAD, kept: one } }) + user(3, 'two kept');
  h.put(fileName(0, THREAD), one + user(2, 'one undone'));
  h.put(fileName(4, THREAD, PAGE_2), two + user(4, 'two undone'));
  h.put(fileName(6, THREAD, PAGE_3), header(4, { base: { rollout: PAGE_2, kept: two } }) + user(7, 'three'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['one kept', 'two kept', 'three']);
});

for (const [name, sourceThread] of [['a thread', OTHER], ['a thread from before UUIDv7', OLD_THREAD]]) {
  test(`a fork of ${name} does not miss the history it inherited`, (t) => {
    const h = harness(t);
    const source = header(0, { id: sourceThread }) + user(1, 'from the source');
    const sourcePath = h.put(fileName(0, sourceThread), source);
    const base = { rollout: sourceThread, kept: source };
    h.put(fileName(2, THREAD), header(2, { base }) + user(3, 'undone'));
    assert.deepEqual(h.index(), clean);
    // The fork goes back to where it started, and the thread it came from is deleted.
    unlinkSync(sourcePath);
    const live = h.put(fileName(4, THREAD, PAGE_2), header(2, { base }) + user(5, 'newgamma'));
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.db.prepare("SELECT text FROM messages WHERE session_id=?").all(`codex:${THREAD}`).map((row) => row.text), ['newgamma']);
    assert.deepEqual(codexPagesForFile(live, () => [live]), { rolloutId: PAGE_2, history: [] });
  });
}

test('the newest page is live even when the local time in its name went back', (t) => {
  const h = harness(t);
  h.put(fileName(5, THREAD), FIRST);
  h.put(fileName(40, THREAD, PAGE_2), header(2, { base: { rollout: THREAD, kept: KEPT } }) + user(3, 'undogamma'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'undogamma']);
  // Daylight saving time ended, or the machine moved west, before the next revert.
  h.put(fileName(10, THREAD, PAGE_3), header(4, { base: { rollout: THREAD, kept: KEPT } }) + user(5, 'newdelta'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newdelta']);
});

test('a first page is the oldest even when its thread ID is from before UUIDv7', (t) => {
  const h = harness(t);
  const kept = header(0, { id: OLD_THREAD }) + user(1, 'keepalpha');
  const first = h.put(fileName(0, OLD_THREAD), kept + user(2, 'undobeta'));
  const second = header(2, { id: OLD_THREAD, base: { rollout: OLD_THREAD, kept } }) + user(5, 'newgamma');
  const live = h.put(fileName(4, OLD_THREAD, PAGE_2), second);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  // Its ID must not make it look newer than a missing page either.
  unlinkSync(first);
  appendFileSync(live, user(6, 'later'));
  assert.deepEqual(h.index(), gone(OLD_THREAD));
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);
  // Nor make a missing page of its own look inherited.
  unlinkSync(live);
  h.put(fileName(8, OLD_THREAD, PAGE_3), header(7, { id: OLD_THREAD, base: { rollout: PAGE_2, kept: second } }) + user(9, 'newdelta'));
  assert.deepEqual(h.index(), gone(PAGE_2));
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);
});

test('the history a fork inherits stays with the thread it was forked from', (t) => {
  const h = harness(t);
  const parent = header(0, { id: OTHER }) + user(1, 'parent turn');
  const first = header(2, { base: { rollout: OTHER, kept: parent }, forked_from_id: OTHER }) + user(3, 'fork turn');
  h.put(fileName(0, OTHER), parent);
  h.put(fileName(2, THREAD), first);
  h.put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept: first }, forked_from_id: OTHER }) + user(5, 'fork later'));
  assert.deepEqual(h.index(), clean);
  const texts = (id) => h.db.prepare('SELECT text FROM messages WHERE session_id=? ORDER BY timestamp').all(`codex:${id}`).map((row) => row.text);
  assert.deepEqual(texts(THREAD), ['fork turn', 'fork later']);
  assert.deepEqual(texts(OTHER), ['parent turn']);
});

test('the live page appends from its cursor without rereading earlier pages', (t) => {
  const h = harness(t);
  const first = header(0) + user(1, 'p1') + agent(2, 'answer one') + tokens(3, 10, 10);
  h.put(fileName(0, THREAD), first);
  const live = h.put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept: first } }) + user(5, 'p2') + agent(6, 'answer two') + tokens(7, 30, 20));
  assert.deepEqual(h.index(), clean);
  const cursor = h.db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(live).cursor;
  const suffix = user(8, 'p3') + agent(9, 'answer three') + tokens(10, 60, 30);
  appendFileSync(live, suffix);
  const session = h.session()[0];
  const [unit] = h.provider.discover({
    lastCursor: (path) => (path === live ? cursor : null), changedPaths: [live],
    indexedSessions: () => [{ sessionId: session.id, jsonlPath: session.jsonl_path }],
  });
  const metrics = createCodexParseMetrics();
  for (const _record of h.provider.parse(unit, cursor, metrics)) { /* drain */ }
  assert.equal(metrics.plan, 'cooperative-append');
  assert.equal(metrics.suffixBytesRead, metrics.sourceBytesRead);

  assert.deepEqual(h.index([live]), clean);
  const incremental = h.dump();
  const fresh = harness(t);
  fresh.put(fileName(0, THREAD), first);
  fresh.put(fileName(4, THREAD, PAGE_2), readFileSync(live, 'utf8'));
  assert.deepEqual(fresh.index(), clean);
  const anyPath = (tables) => JSON.parse(JSON.stringify(tables).replaceAll(JSON.stringify(h.day).slice(1, -1), '<day>').replaceAll(JSON.stringify(fresh.day).slice(1, -1), '<day>'));
  assert.deepEqual(anyPath(incremental), anyPath(fresh.dump()));
  const usage = h.db.prepare("SELECT text, input_tokens FROM messages WHERE role='assistant' ORDER BY timestamp").all().map((row) => [row.text, row.input_tokens]);
  assert.deepEqual(usage, [['answer one', 10], ['answer two', 20], ['answer three', 30]]);
});

test('direct assembly of a paginated thread equals its SQLite round trip', (t) => {
  const h = harness(t);
  const call = line(2, 'response_item', { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' });
  const first = header(0) + user(1, 'p1') + call + line(3, 'response_item', { type: 'function_call_output', call_id: 'c1', output: 'listing' });
  h.put(fileName(0, THREAD), first + user(4, 'undone'));
  h.put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept: first } }) + agent(5, 'p2'));
  assertRoundTrip(h);
  assert.deepEqual(h.texts(), ['p1', null, 'p2']);
});

test('archiving pages in place changes neither rows nor raw()', (t) => {
  const h = harness(t);
  const first = header(0) + user(1, 'p1');
  const firstPath = h.put(fileName(0, THREAD), first);
  h.put(fileName(4, THREAD, PAGE_2), header(2, { base: { rollout: THREAD, kept: first } }) + user(5, 'p2'));
  assert.deepEqual(h.index(), clean);
  const before = h.dump();
  writeFileSync(`${firstPath}.zst`, zstdCompressSync(readFileSync(firstPath)));
  unlinkSync(firstPath);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.dump(), before);
  assert.match(h.raw(`codex:${THREAD}:000002`), /p1/);
  const moved = join(h.day, '..', `${fileName(0, THREAD)}.zst`);
  renameSync(`${firstPath}.zst`, moved);
  assert.match(h.raw(`codex:${THREAD}:000002`), /p1/, 'the digest, not the path, identifies the page');
});

test('raw() refuses a page whose indexed bytes changed', (t) => {
  const h = harness(t);
  const first = header(0) + user(1, 'p1');
  const firstPath = h.put(fileName(0, THREAD), first);
  h.put(fileName(4, THREAD, PAGE_2), header(2, { base: { rollout: THREAD, kept: first } }) + user(5, 'p2'));
  assert.deepEqual(h.index(), clean);
  writeFileSync(firstPath, first.replace('p1', 'px'));
  assert.equal(h.raw(`codex:${THREAD}:000002`), null);
});

test('a broken chain keeps the last complete projection and reports why', (t) => {
  const base = { rollout: THREAD, kept: KEPT };
  const cases = {
    'missing page': { edit: (h, first) => { unlinkSync(first); }, next: header(2, { base }), error: /is missing/ },
    'cut inside a line': { edit: () => {}, next: header(2, { base: { ...base, kept: KEPT.slice(0, -4) } }), error: /does not end a line/ },
    'invalid base': { edit: () => {}, next: header(2, { history_base: { thread_id: THREAD, end_byte_offset: -1 } }), error: /invalid history base/ },
  };
  for (const [name, { edit, next, error }] of Object.entries(cases)) {
    const h = harness(t);
    const first = h.put(fileName(0, THREAD), FIRST);
    assert.deepEqual(h.index(), clean);
    edit(h, first);
    h.put(fileName(4, THREAD, PAGE_2), next + user(5, 'newgamma'));
    const { errors, issues, skipped } = h.index();
    assert.match([...errors, ...issues, ...skipped].join('\n'), error, name);
    assert.deepEqual(h.texts(), ['keepalpha', 'undobeta'], name);
  }
});

test('a missing or short page does not stop a rebuild of everything else', () => {
  const home = makeTempDir('obelisk-codex-pages-rebuild-');
  const day = join(home, '.codex', 'sessions', '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  seedLocalClaudeSession(home);
  writeFileSync(join(day, fileName(0, OTHER)), header(0, { id: OTHER }) + user(1, 'healthy'));
  writeFileSync(join(day, fileName(4, THREAD, PAGE_2)), SECOND);
  const shortKept = header(0, { id: CHILD }) + user(1, 'still here') + user(2, 'cut away');
  writeFileSync(join(day, fileName(0, CHILD)), shortKept.slice(0, -9));
  writeFileSync(join(day, fileName(4, CHILD, CHILD_PAGE_2)), header(3, { id: CHILD, base: { rollout: CHILD, kept: shortKept } }) + user(5, 'newdelta'));
  const built = runCli(['--local', '--build'], { home });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare("SELECT text FROM messages WHERE source='codex' ORDER BY text").all().map((row) => row.text), ['healthy', 'newdelta', 'newgamma', 'still here']);
    assert.ok(db.prepare("SELECT count(*) AS n FROM messages WHERE source='claude'").get().n > 0);
  } finally { db.close(); }
});

for (const sessionStorageMode of ['external', 'self-contained']) {
  test(`a page lost after it was indexed keeps its rows while the thread goes on (${sessionStorageMode})`, (t) => {
    const h = harness(t, { sessionStorageMode });
    const childKept = header(2, childSource) + user(3, 'child kept');
    const first = h.put(fileName(0, THREAD), FIRST);
    const childFirst = h.put(fileName(2, CHILD), childKept + user(4, 'child undone'));
    const live = h.put(fileName(4, THREAD, PAGE_2), SECOND);
    const child = h.put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept: childKept } }) + user(6, 'child new'));
    assert.deepEqual(h.index(), clean);
    unlinkSync(first);
    assert.deepEqual(h.index(), gone(THREAD));
    appendFileSync(live, user(7, 'later'));
    assert.deepEqual(h.index([live]), gone(THREAD));
    assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);

    writeFileSync(first, KEPT);
    unlinkSync(childFirst);
    appendFileSync(live, user(8, 'root goes on'));
    appendFileSync(child, user(9, 'child goes on'));
    assert.deepEqual(h.index(), gone(CHILD));
    assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later', 'root goes on']);
    assert.deepEqual(h.texts(`codex:${CHILD}`), ['child kept', 'child new', 'child goes on']);
    assert.match(h.raw(`codex:${PAGE_2}:000004`), /root goes on/);
  });
}

test('a page that returns completes a thread indexed without it', (t) => {
  const h = harness(t);
  const live = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  assert.deepEqual(h.index(), gone(THREAD));
  assert.deepEqual(h.texts(), ['newgamma']);
  appendFileSync(live, user(6, 'later'));
  assert.deepEqual(h.index(), gone(THREAD));
  assert.deepEqual(h.texts(), ['newgamma', 'later']);
  h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);
});

test('a page that returns completes a subagent thread indexed without it', (t) => {
  const h = harness(t);
  const kept = header(2, childSource) + user(3, 'child kept');
  h.put(fileName(0, THREAD), header(0) + user(1, 'root turn'));
  const live = h.put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(6, 'child new'));
  assert.deepEqual(h.index(), gone(CHILD));
  assert.deepEqual(h.texts(`codex:${CHILD}`), ['child new']);
  h.put(fileName(2, CHILD), kept + user(4, 'child undone'));
  appendFileSync(live, user(7, 'child later'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(`codex:${CHILD}`), ['child kept', 'child new', 'child later']);
  assert.deepEqual(h.texts(), ['root turn']);
});

test('only an explicit rebuild gives up rows whose page is gone', (t) => {
  const h = harness(t);
  const first = h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  // The index has never seen page 2, so it cannot tell which of these rows it keeps.
  unlinkSync(first);
  const live = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(h.index(), gone(THREAD));
    assert.deepEqual(h.texts(), ['keepalpha', 'undobeta']);
  }
  assert.deepEqual(h.index(undefined, { force: true }), gone(THREAD));
  appendFileSync(live, user(6, 'later'));
  assert.deepEqual(h.index(), gone(THREAD));
  assert.deepEqual(h.texts(), ['newgamma', 'later']);
});

test('indexed pages behind a missing page keep their rows', (t) => {
  const h = harness(t);
  const first = header(0) + user(1, 'keepalpha');
  const second = header(2, { base: { rollout: THREAD, kept: first } }) + user(3, 'keepbeta');
  const third = header(4, { base: { rollout: PAGE_2, kept: second } }) + user(5, 'never indexed');
  h.put(fileName(0, THREAD), first);
  h.put(fileName(2, THREAD, PAGE_2), second);
  assert.deepEqual(h.index(), clean);
  // Pages 1 and 2 are intact, but only page 3 said that page 4 continues them.
  h.put(fileName(6, THREAD, PAGE_4), header(6, { base: { rollout: PAGE_3, kept: third } }) + user(7, 'newgamma'));
  assert.deepEqual(h.index(), gone(PAGE_3));
  assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta']);
  h.put(fileName(4, THREAD, PAGE_3), third);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta', 'never indexed', 'newgamma']);
});

test('a thread rebuilt without its lost page can still be reverted again', (t) => {
  const h = harness(t);
  const first = header(0) + user(1, 'keepalpha');
  const lost = header(2, { base: { rollout: THREAD, kept: first } }) + user(3, 'keepbeta');
  const kept = header(4, { base: { rollout: PAGE_2, kept: lost } }) + user(5, 'newgamma');
  h.put(fileName(0, THREAD), first);
  h.put(fileName(4, THREAD, PAGE_3), kept + user(6, 'undone first'));
  assert.deepEqual(h.index(undefined, { force: true }), gone(PAGE_2));
  // Both pages continue page 3, so the second one drops a page that is still on disk.
  h.put(fileName(7, THREAD, PAGE_4), header(6, { base: { rollout: PAGE_3, kept } }) + user(8, 'undone second'));
  assert.deepEqual(h.index(), gone(PAGE_2));
  assert.deepEqual(h.texts(), ['newgamma', 'undone second']);
  h.put(fileName(9, THREAD, PAGE_5), header(6, { base: { rollout: PAGE_3, kept } }) + user(10, 'newdelta'));
  assert.deepEqual(h.index(), gone(PAGE_2));
  assert.deepEqual(h.texts(), ['newgamma', 'newdelta']);
});

for (const zst of [false, true]) {
  test(`a page cut short gives the lines it still has${zst ? ' (compressed)' : ''}`, (t) => {
    const h = harness(t);
    const first = header(0) + user(1, 'keepalpha');
    const second = header(2, { base: { rollout: THREAD, kept: first } }) + user(3, 'keepbeta') + user(4, 'cut away');
    h.put(fileName(0, THREAD), first + user(2, 'undone'));
    h.put(fileName(4, THREAD, PAGE_2), second.slice(0, -9), { zst });
    const third = header(5, { base: { rollout: PAGE_2, kept: second } }) + user(7, 'newgamma');
    const live = h.put(fileName(7, THREAD, PAGE_3), third);
    assert.deepEqual(h.index(), short(PAGE_2));
    assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta', 'newgamma']);
    assert.match(h.raw(`codex:${PAGE_2}:000002`), /keepbeta/);
    appendFileSync(live, user(8, 'later'));
    assert.deepEqual(h.index(), short(PAGE_2));
    assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta', 'newgamma', 'later']);
    h.put(fileName(9, THREAD, PAGE_4), header(8, { base: { rollout: PAGE_3, kept: third } }) + user(10, 'newdelta'));
    assert.deepEqual(h.index(), short(PAGE_2));
    assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta', 'newgamma', 'newdelta']);
    h.put(fileName(4, THREAD, PAGE_2), second + user(6, 'undone too'), { zst });
    assert.deepEqual(h.index(), clean);
    assert.deepEqual(h.texts(), ['keepalpha', 'keepbeta', 'cut away', 'newgamma', 'newdelta']);
  });
}

test('a page cut short after it was indexed keeps its rows until an explicit rebuild', (t) => {
  const h = harness(t);
  const kept = header(0) + user(1, 'keepalpha') + user(2, 'cut away');
  const first = h.put(fileName(0, THREAD), kept + user(3, 'undone'));
  const second = header(3, { base: { rollout: THREAD, kept } }) + user(5, 'newgamma');
  const live = h.put(fileName(4, THREAD, PAGE_2), second);
  assert.deepEqual(h.index(), clean);
  writeFileSync(first, kept.slice(0, -9));
  appendFileSync(live, user(6, 'later'));
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(h.index(), short(THREAD));
    assert.deepEqual(h.texts(), ['keepalpha', 'cut away', 'newgamma', 'later']);
  }
  // A live page that has to be read again needs the lost lines too, so it waits.
  writeFileSync(live, second.replace('newgamma', 'new') + user(6, 'later'));
  const { errors, ...rest } = h.index();
  assert.match(errors.join('\n'), /does not end a line/);
  assert.deepEqual({ ...rest, errors: [] }, short(THREAD));
  assert.deepEqual(h.texts(), ['keepalpha', 'cut away', 'newgamma', 'later']);
  writeFileSync(live, second + user(6, 'later'));
  assert.deepEqual(h.index(undefined, { force: true }), short(THREAD));
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);
  // Nothing in the index is lost on disk any more, so the thread can change freely.
  h.put(fileName(8, THREAD, PAGE_3), header(7, { base: { rollout: PAGE_2, kept: second } }) + user(9, 'newdelta'));
  assert.deepEqual(h.index(), short(THREAD));
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'newdelta']);
});

test('a page without a header leaves the page before it live', (t) => {
  const h = harness(t);
  const skipped = { ...clean, skipped: [`Codex page ${PAGE_2} has no session metadata`] };
  const live = h.put(fileName(4, THREAD, PAGE_2), '');
  h.put(fileName(0, THREAD), FIRST);
  for (const text of ['', SECOND.slice(0, 60)]) {
    writeFileSync(live, text);
    assert.deepEqual(h.index(), skipped);
    assert.deepEqual(h.texts(), ['keepalpha', 'undobeta']);
  }
  writeFileSync(live, SECOND);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  // Emptied after it was indexed: the older page must not bring reverted turns back.
  writeFileSync(live, '');
  assert.deepEqual(h.index(), skipped);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
});

test('identical copies of an earlier page count as one page, different copies are reported', (t) => {
  const h = harness(t);
  const archived = join(h.day, '..', '..', '..', '..', 'archived_sessions');
  mkdirSync(archived);
  h.put(fileName(0, THREAD), FIRST);
  h.put(fileName(4, THREAD, PAGE_2), SECOND);
  // Only the kept part has to match: nothing after the cut is indexed.
  writeFileSync(join(archived, fileName(0, THREAD)), KEPT);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  assert.match(h.raw(`codex:${THREAD}:000002`), /keepalpha/);
  // A copy that is not finished yet says nothing the complete one does not.
  writeFileSync(join(archived, fileName(0, THREAD)), KEPT.slice(0, -9));
  assert.deepEqual(h.index(undefined, { force: true }), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  assert.match(h.raw(`codex:${THREAD}:000002`), /keepalpha/);

  writeFileSync(join(archived, fileName(0, THREAD)), KEPT.replace('keepalpha', 'keepother'));
  appendFileSync(join(h.day, fileName(4, THREAD, PAGE_2)), user(6, 'later'));
  const { errors, issues } = h.index();
  assert.match([...errors, ...issues].join('\n'), /copies with different contents/);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
});

test('identical copies of the live page are not replayed on every pass', (t) => {
  const h = harness(t);
  const archived = join(h.day, '..', '..', '..', '..', 'archived_sessions');
  mkdirSync(archived);
  const first = h.put(fileName(0, THREAD), FIRST, { zst: true });
  const live = h.put(fileName(4, THREAD, PAGE_2), SECOND, { zst: true });
  copyFileSync(live, join(archived, basename(live)));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  assert.equal(h.pending(), 0);
  unlinkSync(first);
  assert.deepEqual(h.index(), gone(THREAD));
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  assert.equal(h.pending(), 0);
});

test('self-contained storage drops reverted turns and keeps raw() readable', (t) => {
  const h = harness(t, { sessionStorageMode: 'self-contained' });
  h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  const next = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  assert.deepEqual(h.index(), clean);
  appendFileSync(next, user(6, 'later'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma', 'later']);
  assert.match(h.raw(`codex:${THREAD}:000002`), /keepalpha/);
  assert.match(h.raw(`codex:${PAGE_2}:000003`), /later/);
  const turns = h.db.prepare('SELECT codec, payload FROM usf_turns').all()
    .map((row) => JSON.stringify(decodeUsfTurnPayload(row.payload, row.codec))).join('\n');
  assert.match(turns, /keepalpha/);
  assert.match(turns, /later/);
  assert.doesNotMatch(turns, /undobeta/);
});

test('a watcher event for the new page alone replaces the old projection', (t) => {
  const h = harness(t);
  h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  const next = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  assert.deepEqual(h.index([next]), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
});

test('an index that merged pages before they were understood is repaired once', (t) => {
  const h = harness(t);
  const first = h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  const live = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  // What the previous version left behind: both pages wrote the session row, so it
  // names the live page, while the only checkpoint is stored under the first page.
  h.db.prepare('UPDATE sessions SET jsonl_path=?').run(live);
  h.db.prepare("UPDATE messages SET text='newgamma' WHERE uuid=?").run(`codex:${THREAD}:000002`);
  assert.ok(h.db.prepare('SELECT 1 FROM index_state WHERE jsonl_path=?').get(first));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'newgamma']);
  const settled = h.db.prepare('SELECT * FROM index_state ORDER BY jsonl_path').all();
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.db.prepare('SELECT * FROM index_state ORDER BY jsonl_path').all(), settled);
});

test('removing the newest page brings the previous one back', (t) => {
  const h = harness(t);
  h.put(fileName(0, THREAD), FIRST);
  assert.deepEqual(h.index(), clean);
  const next = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  assert.deepEqual(h.index(), clean);
  unlinkSync(next);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['keepalpha', 'undobeta']);
});

test('a reverted subagent thread replaces only its own rows', (t) => {
  const h = harness(t);
  h.put(fileName(0, THREAD), header(0) + user(1, 'root turn'));
  const kept = header(2, childSource) + user(3, 'child kept');
  h.put(fileName(2, CHILD), kept + user(4, 'child undone'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(`codex:${CHILD}`), ['child kept', 'child undone']);
  h.put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(6, 'child new'));
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(h.texts(), ['root turn']);
  assert.deepEqual(h.texts(`codex:${CHILD}`), ['child kept', 'child new']);
  assert.match(h.raw(`codex:${CHILD}:000002`), /child kept/);
  assert.match(h.raw(`codex:${CHILD_PAGE_2}:000002`), /child new/);
});

test('standalone conversion follows the same history from a file or a directory', (t) => {
  const h = harness(t);
  const first = h.put(fileName(0, THREAD), FIRST);
  const live = h.put(fileName(4, THREAD, PAGE_2), SECOND);
  const texts = (path) => h.provider.discoverStandalone(path)
    .flatMap((unit) => [...h.provider.parse(unit, null)]).filter((record) => record.kind === 'message').map((record) => record.text);
  assert.deepEqual(texts(live), ['keepalpha', 'newgamma']);
  assert.deepEqual(texts(h.day), ['keepalpha', 'newgamma']);
  assert.deepEqual(texts(first), ['keepalpha', 'undobeta'], 'naming an old page converts that page');
  unlinkSync(first);
  assert.throws(() => texts(live), /is missing/);
  assert.throws(() => texts(h.day), /is missing/);
});

test('converting one file looks for earlier pages only when it continues one, and only beside it', (t) => {
  const first = `/anywhere/${fileName(0, THREAD)}`;
  assert.equal(codexPagesForFile(first, () => assert.fail('an ordinary rollout needs no siblings')), null);

  const h = harness(t);
  const loose = makeTempDir('obelisk-codex-pages-loose-');
  const nested = join(loose, 'unrelated');
  mkdirSync(nested);
  const live = join(loose, fileName(4, THREAD, PAGE_2));
  writeFileSync(live, SECOND);
  writeFileSync(join(nested, fileName(0, THREAD)), KEPT);
  assert.throws(() => h.provider.discoverStandalone(live), /is missing/);
  renameSync(join(nested, fileName(0, THREAD)), join(loose, fileName(0, THREAD)));
  assert.equal(h.provider.discoverStandalone(live).length, 1);
});

test('the same thread ID in two configured roots keeps two separate histories', (t) => {
  const home = makeTempDir('obelisk-codex-pages-roots-');
  const roots = [join(home, 'one'), join(home, 'two')];
  const h = harness(t, { root: roots[0], codex: { roots, homeDir: home } });
  const live = roots.map((root, index) => {
    const day = join(root, 'sessions', '2026', '12', '01');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, fileName(0, THREAD)), FIRST);
    const path = join(day, fileName(4, THREAD, PAGE_2));
    writeFileSync(path, header(2, { base: { rollout: THREAD, kept: KEPT } }) + user(5, `root ${index}`));
    return path;
  });
  const scopes = roots.map((root) => codexRootScope(root, home));
  const texts = (scope) => h.db.prepare('SELECT text FROM messages WHERE session_id=? ORDER BY timestamp').all(`codex:${scope}:${THREAD}`).map((row) => row.text);
  assert.deepEqual(h.index(), clean);
  assert.deepEqual(scopes.map(texts), [['keepalpha', 'root 0'], ['keepalpha', 'root 1']]);
  appendFileSync(live[1], user(6, 'later'));
  assert.deepEqual(h.index([live[1]]), clean);
  assert.deepEqual(scopes.map(texts), [['keepalpha', 'root 0'], ['keepalpha', 'root 1', 'later']]);
  for (const scope of scopes) {
    assert.match(h.raw(`codex:${scope}:${THREAD}:000002`), /keepalpha/);
    assert.equal(h.raw(`codex:${scope}:${THREAD}:000003`), null);
  }
  assert.match(h.raw(`codex:${scopes[0]}:${PAGE_2}:000002`), /root 0/);
  assert.match(h.raw(`codex:${scopes[1]}:${PAGE_2}:000002`), /root 1/);
});

/** A client whose Codex root is synced to its own server. `stored` lists what the server holds. */
async function syncHarness(t) {
  const home = makeTempDir('obelisk-codex-pages-sync-');
  const serverDir = join(home, 'server');
  const dataDir = join(home, '.obelisk');
  const root = join(home, '.codex');
  const day = join(root, 'sessions', '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  const server = await startObeliskServer({ dataDir: serverDir, host: '127.0.0.1', port: 0, localWatch: false });
  t.after(() => server.close());
  writePersistedRemoteConfig({ url: server.baseUrl, auth_mode: 'private', token: server.issuedToken, autostart: false }, dataDir);
  const target = resolveActiveRemoteTarget({ dataDir, env: {} });
  await registerRemoteMachine({ target, dataDir, machineName: 'Laptop' });
  const provider = createCodexProvider({ rootDir: root });
  let parsed = 0;
  let discovered = 0;
  const providerRegistry = createProviderRegistry([{
    ...provider,
    discover: (...args) => { discovered++; return provider.discover(...args); },
    parse: (...args) => { parsed++; return provider.parse(...args); },
  }]);
  const changeState = (sql) => {
    const state = new DatabaseSync(join(dataDir, 'sync-state.sqlite'));
    try { assert.equal(state.prepare(sql).run().changes, 1); } finally { state.close(); }
  };
  const sync = (options = {}) => runRemoteSyncOnce({ target, dataDir, homeDir: home, providerRegistry, ...options });
  return {
    home, changeState, sync,
    /** A sync that is expected to find nothing new, and so to read nothing. */
    idle: async () => {
      const before = parsed;
      const stats = await sync();
      assert.deepEqual([parsed - before, stats.chunksPushed], [0, 0]);
      return stats;
    },
    /** Whether the check before a query finds something to sync. */
    queryFindsChanges: async () => {
      const before = discovered;
      await flushFastLaneBeforeQuery({ target, dataDir, homeDir: home, providerRegistry });
      return discovered > before;
    },
    /** Make the next sync replay every session, as a new parser version does. */
    outdate: () => changeState("UPDATE sync_meta SET value='older' WHERE key='marker:codex'"),
    put: (name, text) => {
      const path = join(day, name);
      writeFileSync(path, text);
      return path;
    },
    stored: () => {
      const db = new DatabaseSync(join(serverDir, 'obelisk.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT text FROM messages WHERE text IS NOT NULL ORDER BY timestamp, uuid').all().map((row) => row.text); } finally { db.close(); }
    },
  };
}

/** `syncHarness` with a synced thread: `first` holds "kept", and the live page that continues it "left". */
async function syncedThread(t) {
  const h = await syncHarness(t);
  const kept = header(0) + user(1, 'kept');
  const first = h.put(fileName(0, THREAD), kept);
  const live = h.put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept } }) + user(5, 'left'));
  await h.sync();
  assert.deepEqual(h.stored(), ['kept', 'left']);
  return { ...h, kept, first, live };
}

/** The same for a subagent that the one turn of `root` started: `first` holds "child kept", `child` "child left". */
async function syncedSubagent(t) {
  const h = await syncHarness(t);
  const kept = header(2, childSource) + user(3, 'child kept');
  const root = h.put(fileName(0, THREAD), header(0) + user(1, 'root turn') + spawn(2, CHILD));
  const first = h.put(fileName(2, CHILD), kept);
  const child = h.put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(6, 'child left'));
  await h.sync();
  assert.deepEqual(h.stored(), ['root turn', 'child kept', 'child left']);
  return { ...h, kept, root, first, child };
}

test('remote sync removes reverted turns from the server, before and after the next message', async (t) => {
  const { put, sync, stored } = await syncHarness(t);
  put(fileName(0, THREAD), FIRST);
  await sync();
  assert.deepEqual(stored(), ['keepalpha', 'undobeta']);
  const live = put(fileName(4, THREAD, PAGE_2), header(2, { base: { rollout: THREAD, kept: KEPT } }));
  await sync();
  assert.deepEqual(stored(), ['keepalpha']);
  appendFileSync(live, user(5, 'newgamma'));
  await sync();
  assert.deepEqual(stored(), ['keepalpha', 'newgamma']);
  assert.equal((await sync()).chunksPushed, 0);
});

test('remote sync keeps the subagents of a root that is reverted or archived', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const kept = header(0) + user(1, 'kept') + spawn(2, CHILD);
  const first = put(fileName(0, THREAD), kept + user(4, 'undone'));
  put(fileName(2, CHILD), header(2, childSource) + user(3, 'child turn'));
  await sync();
  assert.deepEqual(stored(), ['kept', 'child turn', 'undone']);
  const second = header(5, { base: { rollout: THREAD, kept } }) + user(6, 'new');
  const live = put(fileName(5, THREAD, PAGE_2), second);
  await sync();
  assert.deepEqual(stored(), ['kept', 'child turn', 'new']);
  for (const path of [first, live]) {
    writeFileSync(`${path}.zst`, zstdCompressSync(readFileSync(path)));
    unlinkSync(path);
  }
  await sync();
  assert.deepEqual(stored(), ['kept', 'child turn', 'new']);
  await idle();
});

const LOSSES = [
  ['gone', (path) => unlinkSync(path)],
  ['cut short', (path) => writeFileSync(path, readFileSync(path, 'utf8').slice(0, -90))],
];

for (const [loss, lose] of LOSSES) {
  test(`remote sync goes on with a thread that has a page ${loss}, and keeps what the server has of it`, async (t) => {
    const { idle, outdate, put, sync, stored } = await syncHarness(t);
    const kept = header(0) + user(1, 'one') + user(2, 'two') + user(3, 'three');
    const first = put(fileName(0, THREAD), kept);
    const live = put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept } }) + user(5, 'left'));
    await sync();
    const all = ['one', 'two', 'three', 'left'];
    assert.deepEqual(stored(), all);

    lose(first);
    assert.equal((await sync()).chunksPushed, 0);
    outdate();
    assert.equal((await sync()).sessionsWaiting, 0);
    assert.deepEqual(stored(), all, 'nobody asked to give rows up');

    // A new turn, which then grows.
    for (const [n, next] of [[6, user], [7, agent], [8, agent], [9, user]]) {
      appendFileSync(live, next(n, `new ${n}`));
      all.push(`new ${n}`);
      assert.equal((await sync()).sessionsWaiting, 0);
      assert.deepEqual(stored(), all);
    }
    await idle();

    await sync({ full: true });
    assert.deepEqual(stored(), all.slice(loss === 'gone' ? 3 : 0).filter((text) => text !== 'three'), 'a full sync stores what this machine has');
  });

  test(`remote sync goes on with a root whose subagent has a page ${loss}, and keeps what the server has of that`, async (t) => {
    const { idle, outdate, root, first, child, sync, stored } = await syncedSubagent(t);
    const all = stored();

    lose(first);
    for (const before of [() => {}, outdate]) {
      before();
      await sync();
      assert.deepEqual(stored(), all, 'nobody asked to give rows up');
    }
    for (const [n, next] of [[7, user], [8, agent]]) {
      appendFileSync(root, next(n, `root ${n}`));
      all.push(`root ${n}`);
      await sync();
      assert.deepEqual(stored(), all);
    }
    // The server has the subagent inside one turn of the root, and that turn cannot be read as a whole.
    appendFileSync(child, user(9, 'child later'));
    assert.equal((await sync()).sessionsWaiting, 1);
    assert.deepEqual(stored(), all);
    assert.equal((await idle()).sessionsWaiting, 1, 'it still waits');

    assert.equal((await sync({ full: true })).sessionsWaiting, 0);
    assert.deepEqual(stored(), ['root turn', 'child left', 'root 7', 'root 8', 'child later']);
  });
}

test('remote sync uploads what waited once the lost page is back', async (t) => {
  const { idle, kept, first, live, put, sync, stored } = await syncedThread(t);
  unlinkSync(first);
  // The only turn that is left changed at the same time: nothing says where it belongs.
  appendFileSync(live, agent(6, 'left reply'));
  assert.equal((await sync()).sessionsWaiting, 1);
  appendFileSync(live, user(7, 'next'));
  assert.equal((await sync()).sessionsWaiting, 1);
  assert.deepEqual(stored(), ['kept', 'left']);
  assert.equal((await idle()).sessionsWaiting, 1);

  put(basename(first), kept);
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['kept', 'left', 'left reply', 'next']);
});

test('remote sync removes what was reverted after a page was lost, and nothing else', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const kept = header(0) + user(1, 'kept');
  const first = put(fileName(0, THREAD), kept);
  const second = header(2, { base: { rollout: THREAD, kept } }) + user(3, 'left');
  put(fileName(2, THREAD, PAGE_2), second + user(4, 'undone'));
  await sync();
  unlinkSync(first);
  const live = put(fileName(5, THREAD, PAGE_3), header(5, { base: { rollout: PAGE_2, kept: second } }));
  await sync();
  assert.deepEqual(stored(), ['kept', 'left']);
  await idle();
  appendFileSync(live, user(6, 'new'));
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['kept', 'left', 'new']);
  await idle();
  // A page that has nothing of its own yet and cuts nothing off.
  put(fileName(7, THREAD, PAGE_4), header(7, { base: { rollout: PAGE_3, kept: readFileSync(live, 'utf8') } }));
  await sync();
  assert.deepEqual(stored(), ['kept', 'left', 'new']);
  await idle();
});

test('remote sync uploads what waited once the lost page of a subagent is back', async (t) => {
  const { kept, first, child, put, sync, stored } = await syncedSubagent(t);
  unlinkSync(first);
  appendFileSync(child, user(7, 'child later'));
  assert.equal((await sync()).sessionsWaiting, 1);
  put(basename(first), kept);
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['root turn', 'child kept', 'child left', 'child later']);
});

test('remote sync uploads what is left of a subagent that the server never had', async (t) => {
  const { kept, first, live, put, sync, stored } = await syncedThread(t);
  unlinkSync(first);
  const childKept = header(8, childSource) + user(9, 'child lost');
  const child = put(fileName(8, CHILD), childKept);
  put(fileName(10, CHILD, CHILD_PAGE_2), header(10, { ...childSource, base: { rollout: CHILD, kept: childKept } }) + user(11, 'child left'));
  appendFileSync(live, agent(6, 'left reply') + user(7, 'next') + spawn(8, CHILD));
  assert.equal((await sync()).sessionsWaiting, 1);
  assert.deepEqual(stored(), ['kept', 'left']);

  put(basename(first), kept);
  unlinkSync(child);
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['kept', 'left', 'left reply', 'next', 'child left']);
});

test('remote sync does not take a page for whole when one before it is still gone', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const one = header(0) + user(1, 'one');
  const two = header(2, { base: { rollout: THREAD, kept: one } }) + user(3, 'two');
  const first = put(fileName(0, THREAD), one);
  const second = put(fileName(2, THREAD, PAGE_2), two);
  const live = put(fileName(4, THREAD, PAGE_3), header(4, { base: { rollout: PAGE_2, kept: two } }) + user(5, 'three'));
  await sync();
  unlinkSync(first);
  unlinkSync(second);
  appendFileSync(live, user(6, 'four'));
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'three', 'four']);
  put(basename(second), two);
  appendFileSync(live, user(7, 'five'));
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'three', 'four', 'five']);
  // Cut short it has less than the server, whatever comes before it.
  writeFileSync(second, two.slice(0, -90));
  await sync();
  await idle();
  appendFileSync(live, user(8, 'six'));
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'three', 'four', 'five', 'six']);
});

for (const childLoses of [false, true]) {
  test(`remote sync goes on with a thread whose lost page started a subagent${childLoses ? ' that lost a page too' : ''}`, async (t) => {
    const { put, sync, stored } = await syncHarness(t);
    const kept = header(0) + user(1, 'kept') + spawn(2, CHILD);
    const childKept = header(2, childSource) + user(3, 'child turn');
    const first = put(fileName(0, THREAD), kept);
    const childFirst = put(fileName(2, CHILD), childKept);
    const child = put(fileName(4, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept: childKept } }) + user(4, 'child left'));
    const live = put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept } }) + user(5, 'left'));
    await sync();
    unlinkSync(first);
    if (childLoses) unlinkSync(childFirst);
    appendFileSync(live, user(6, 'new'));
    await sync();
    const all = ['kept', 'child turn', 'child left', 'left', 'new'];
    assert.deepEqual(stored(), all);
    appendFileSync(child, user(7, 'child later'));
    assert.equal((await sync()).sessionsWaiting, 1);
    assert.deepEqual(stored(), all);
  });
}

for (const [gap, childLoses] of [['the root', false], ['the root and the subagent', true]]) {
  test(`remote sync keeps a subagent whose turn is reverted after ${gap} lost a page`, async (t) => {
    const { idle, kept, first, put, sync, stored } = await syncedThread(t);
    const left = header(4, { base: { rollout: THREAD, kept } }) + user(5, 'left');
    put(fileName(4, THREAD, PAGE_2), left + user(6, 'undone') + spawn(7, CHILD));
    const childKept = header(7, childSource) + user(8, 'child kept');
    const childFirst = put(fileName(7, CHILD), childKept);
    const child = put(fileName(8, CHILD, CHILD_PAGE_2), header(8, { ...childSource, base: { rollout: CHILD, kept: childKept } }) + user(9, 'child left'));
    await sync();
    const all = ['kept', 'left', 'undone', 'child kept', 'child left'];
    assert.deepEqual(stored(), all);

    unlinkSync(first);
    if (childLoses) unlinkSync(childFirst);
    await sync();
    assert.deepEqual(stored(), all);
    const live = put(fileName(10, THREAD, PAGE_3), header(10, { base: { rollout: PAGE_2, kept: left } }) + user(10, 'new'));
    const { sessionsWaiting } = await sync();
    if (childLoses) {
      // What is left of the subagent cannot replace what the server has of it, and only the undone turn holds that.
      assert.equal(sessionsWaiting, 1);
      assert.deepEqual(stored(), all);
      return;
    }
    assert.equal(sessionsWaiting, 0);
    const now = ['kept', 'left', 'child kept', 'child left', 'new'];
    assert.deepEqual(stored(), now);
    await idle();
    appendFileSync(live, agent(11, 'new reply'));
    now.push('new reply');
    assert.equal((await sync()).sessionsWaiting, 0);
    assert.deepEqual(stored(), now);
    appendFileSync(child, agent(12, 'child later'));
    appendFileSync(live, user(13, 'next'));
    await sync();
    assert.deepEqual(stored().filter((text) => text !== 'child later'), [...now, 'next']);
    await idle();
  });
}

test('remote sync waits rather than lose a subagent whose turn is reverted to one that holds another lost page', async (t) => {
  const { put, sync, stored } = await syncHarness(t);
  const other = { ...childSource, id: OTHER };
  const kept = header(2, childSource) + user(3, 'child kept');
  const base = header(0) + user(1, 'one') + spawn(2, CHILD);
  put(fileName(0, THREAD), base + user(5, 'two') + spawn(6, OTHER));
  const first = put(fileName(2, CHILD), kept);
  put(fileName(4, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(4, 'child left'));
  put(fileName(6, OTHER), header(6, other) + user(7, 'other turn'));
  await sync();
  const all = ['one', 'child kept', 'child left', 'two', 'other turn'];
  assert.deepEqual(stored(), all);
  unlinkSync(first);
  put(fileName(8, THREAD, PAGE_2), header(8, { base: { rollout: THREAD, kept: base } }) + user(9, 'new'));
  assert.equal((await sync()).sessionsWaiting, 1);
  assert.deepEqual(stored(), all);
  put(basename(first), kept);
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['one', 'child kept', 'child left', 'other turn', 'new']);
});

test('remote sync keeps a turn that began on a lost page', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const kept = header(0) + user(1, 'asked');
  const first = put(fileName(0, THREAD), kept);
  const live = put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept } }) + agent(5, 'answer') + user(6, 'left') + user(7, 'then'));
  await sync();
  unlinkSync(first);
  appendFileSync(live, user(8, 'new'));
  await sync();
  assert.deepEqual(stored(), ['asked', 'answer', 'left', 'then', 'new']);
  await idle();
});

test('remote sync adds the turns of a page that comes back whole after the one before it is lost', async (t) => {
  const { put, sync, stored } = await syncHarness(t);
  const one = header(0) + user(1, 'one');
  const two = header(2, { base: { rollout: THREAD, kept: one } }) + user(2, 'two') + user(3, 'three');
  const first = put(fileName(0, THREAD), one);
  // Synced while its last line is not there yet.
  const second = put(fileName(2, THREAD, PAGE_2), two.slice(0, -9));
  const live = put(fileName(4, THREAD, PAGE_3), header(4, { base: { rollout: PAGE_2, kept: two } }) + user(5, 'four'));
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'four']);
  unlinkSync(first);
  writeFileSync(second, two);
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'three', 'four']);
  appendFileSync(live, user(6, 'five'));
  await sync();
  assert.deepEqual(stored(), ['one', 'two', 'three', 'four', 'five']);
});

test('remote sync goes on with a root whose subagent has no call and lost a page', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const kept = header(2, childSource) + user(3, 'child kept');
  const root = put(fileName(0, THREAD), header(0) + user(1, 'root turn'));
  const first = put(fileName(2, CHILD), kept);
  put(fileName(4, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(5, 'child left'));
  await sync();
  unlinkSync(first);
  appendFileSync(root, user(6, 'next'));
  await sync();
  assert.deepEqual(stored(), ['root turn', 'child kept', 'child left', 'next']);
  await idle();
});

test('remote sync waits while an older client has not recorded which turn holds a subagent', async (t) => {
  const { home, first, kept, root, outdate, put, sync, stored } = await syncedSubagent(t);
  const asOlderClient = () => {
    const state = new DatabaseSync(join(home, '.obelisk', 'sync-state.sqlite'));
    try { state.exec('ALTER TABLE synced_sessions DROP COLUMN run_turns_json'); } finally { state.close(); }
  };
  const all = stored();
  asOlderClient();
  unlinkSync(first);
  appendFileSync(root, user(7, 'next'));
  assert.equal((await sync()).sessionsWaiting, 1);
  assert.deepEqual(stored(), all);
  put(basename(first), kept);
  assert.equal((await sync()).sessionsWaiting, 0);
  all.push('next');
  assert.deepEqual(stored(), all);

  // The replay for the new parser version records it, although no turn changed.
  asOlderClient();
  outdate();
  assert.equal((await sync()).chunksPushed, 0);
  unlinkSync(first);
  appendFileSync(root, user(8, 'last'));
  await sync();
  assert.deepEqual(stored(), [...all, 'last']);
});

test('remote sync goes on with a thread that lost a page and has its live page twice', async (t) => {
  const { home, idle, put, sync, stored } = await syncHarness(t);
  const kept = header(0) + user(1, 'kept');
  const first = put(fileName(0, THREAD), kept);
  const archived = join(home, '.codex', 'archived_sessions');
  mkdirSync(archived, { recursive: true });
  const live = header(4, { base: { rollout: THREAD, kept } }) + user(5, 'left');
  const name = `${fileName(4, THREAD, PAGE_2)}.zst`;
  const putBoth = (text) => copyFileSync(put(name, zstdCompressSync(Buffer.from(text))), join(archived, name));
  putBoth(live);
  await sync();
  assert.deepEqual(stored(), ['kept', 'left']);
  await idle();
  unlinkSync(first);
  await sync();
  assert.deepEqual(stored(), ['kept', 'left']);
  await idle();
  putBoth(live + user(6, 'new'));
  await sync();
  assert.deepEqual(stored(), ['kept', 'left', 'new']);
  await idle();
});

test('a query finds nothing to sync once a live page has only been compressed', async (t) => {
  const { first, live, queryFindsChanges, sync, stored } = await syncedThread(t);
  unlinkSync(first);
  await sync();
  writeFileSync(`${live}.zst`, zstdCompressSync(readFileSync(live)));
  unlinkSync(live);
  await sync();
  assert.deepEqual(stored(), ['kept', 'left']);
  assert.equal(await queryFindsChanges(), false);
  writeFileSync(`${live}.zst`, zstdCompressSync(Buffer.concat([zstdDecompressSync(readFileSync(`${live}.zst`)), Buffer.from(user(6, 'new'))])));
  assert.equal(await queryFindsChanges(), true);
  assert.deepEqual(stored(), ['kept', 'left', 'new']);
});

test('remote sync does not hold a thread for a page it never had', async (t) => {
  const { put, sync, stored } = await syncHarness(t);
  const live = put(fileName(4, THREAD, PAGE_2), header(4, { base: { rollout: THREAD, kept: KEPT } }) + user(5, 'left'));
  await sync();
  appendFileSync(live, agent(6, 'left reply'));
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['left', 'left reply']);
});

test('a full sync ends the wait of a session that is gone as well', async (t) => {
  const { first, live, sync, stored } = await syncedThread(t);
  unlinkSync(first);
  appendFileSync(live, agent(6, 'left reply'));
  assert.equal((await sync()).sessionsWaiting, 1);
  unlinkSync(live);
  await sync();
  assert.equal((await sync({ full: true })).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['kept', 'left']);
});

test('remote sync waits when a subagent that lost a page cannot be placed, or a kept turn cannot be sent with the first part', async (t) => {
  const { put, sync, stored } = await syncHarness(t);
  const other = { ...childSource, id: OTHER, source: { subagent: { thread_spawn: { parent_thread_id: PAGE_5, depth: 1 } } } };
  // No call says what turn this one belongs to, and what is left of it is later than the next turn.
  const kept = header(2, childSource) + user(3, 'loose kept');
  const root = put(fileName(0, THREAD), header(0) + user(1, 'root turn'));
  const loose = put(fileName(2, CHILD), kept);
  put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(25, 'loose left'));
  // This one runs on while a later turn holds a subagent that lost a page.
  const placedKept = header(12, other) + user(13, 'placed kept');
  const busy = put(fileName(10, PAGE_5), header(10, { id: PAGE_5 }) + user(10, 'busy') + spawn(11, PAGE_4) + user(12, 'then') + spawn(12, OTHER));
  const runs = put(fileName(11, PAGE_4), header(11, { ...other, id: PAGE_4 }) + user(11, 'runs on'));
  const placed = put(fileName(12, OTHER), placedKept);
  put(fileName(14, OTHER, PAGE_3), header(14, { ...other, base: { rollout: OTHER, kept: placedKept } }) + user(14, 'placed left'));
  await sync();
  const all = ['root turn', 'loose kept', 'busy', 'runs on', 'then', 'placed kept', 'placed left'];
  assert.deepEqual(stored(), [...all, 'loose left']);

  unlinkSync(loose);
  unlinkSync(placed);
  appendFileSync(root, user(20, 'root later'));
  appendFileSync(runs, agent(21, 'runs later'));
  assert.equal((await sync({ fastLaneMaxBytes: 1, bulkChunkTargetBytes: 1 })).sessionsWaiting, 2);
  assert.deepEqual(stored(), [...all, 'loose left']);
  appendFileSync(busy, user(22, 'busy later'));
  assert.equal((await sync()).sessionsWaiting, 2);
  assert.deepEqual(stored(), [...all, 'runs later', 'busy later', 'loose left']);
});

test('remote sync joins a lost page to a server whose head moved, but only if it still has that page', async (t) => {
  const { changeState, first, live, sync, stored } = await syncedThread(t);
  unlinkSync(first);
  changeState("UPDATE synced_sessions SET head_id='moved'");
  appendFileSync(live, user(6, 'new'));
  assert.equal((await sync()).sessionsWaiting, 0);
  assert.deepEqual(stored(), ['kept', 'left', 'new']);

  // A turn that only this client believes the server to have.
  changeState("UPDATE synced_sessions SET head_id='moved', turn_ids_json=json_replace(turn_ids_json, '$[0]', 'lt1_unknown')");
  appendFileSync(live, user(7, 'newer'));
  assert.equal((await sync()).sessionsWaiting, 1);
  assert.deepEqual(stored(), ['kept', 'left', 'new']);
});

test('the CLI says which sessions wait for a full sync, and why', async (t) => {
  const { home, first, live, stored } = await syncedThread(t);
  unlinkSync(first);
  appendFileSync(live, agent(6, 'left reply'));
  const cli = (...args) => runCliAsync(['remote', ...args], { home });
  const waits = /1 session.*obelisk remote sync --full/s;
  const synced = await cli('sync');
  assert.equal(synced.status, 0, synced.stderr);
  assert.match(synced.stderr, waits);
  assert.match((await cli('status')).stdout, waits);
  assert.deepEqual(stored(), ['kept', 'left']);
  const full = await cli('sync', '--full');
  assert.equal(full.stderr, '');
  assert.doesNotMatch((await cli('status')).stdout, waits);
  assert.deepEqual(stored(), ['left', 'left reply']);
});

test('remote sync keeps a subagent thread whose page chain is broken', async (t) => {
  const { outdate, put, sync, stored } = await syncHarness(t);
  const kept = header(2, childSource) + user(3, 'child kept');
  put(fileName(0, THREAD), header(0) + user(1, 'root turn'));
  put(fileName(2, CHILD), kept);
  put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, base: { rollout: CHILD, kept } }) + user(6, 'child new'));
  await sync();
  put(fileName(5, CHILD, CHILD_PAGE_2), header(4, { ...childSource, history_base: { thread_id: CHILD, end_byte_offset: -1 } }));
  for (const before of [() => {}, outdate]) {
    before();
    await sync();
    assert.deepEqual(stored(), ['root turn', 'child kept', 'child new']);
  }
});

test('remote sync goes on with a real thread that lost its first page', async (t) => {
  const { idle, put, sync, stored } = await syncHarness(t);
  const fixtures = new URL('./fixtures/codex/pages/', import.meta.url);
  const [first, live] = readdirSync(fixtures).sort().map((name) => put(name, readFileSync(new URL(name, fixtures), 'utf8')));
  await sync();
  const all = stored();
  assert.equal(all.length, 10);
  unlinkSync(first);
  await sync();
  assert.deepEqual(stored(), all);
  const message = (n, role, type, text) => line(n, 'response_item', { type: 'message', role, content: [{ type, text }] });
  appendFileSync(live, message(1, 'user', 'input_text', 'new') + message(2, 'assistant', 'output_text', 'new reply'));
  await sync();
  assert.deepEqual(stored(), [...all, 'new', 'new reply']);
  await idle();
});

// Written by codex-cli 0.180.0 in a throwaway CODEX_HOME against a local fake
// model: a `paginated` thread of three turns, `thread/revert` before the third,
// then two more turns. Sanitized with scripts/sanitize-codex-pages.mjs.
test('a real paginated thread keeps the turns before the revert and the turns after it', (t) => {
  const h = harness(t);
  const fixtures = new URL('./fixtures/codex/pages/', import.meta.url);
  for (const name of readdirSync(fixtures)) h.put(name, readFileSync(new URL(name, fixtures), 'utf8'));
  const visible = assertRoundTrip(h).filter((row) => row.visibility === 'visible').map((row) => row.uuid);
  const on = (rollout, ...lines) => lines.map((n) => `codex:01a00000-0000-7000-8000-${rollout}:${String(n).padStart(6, '0')}`);
  // The reverted turn is on lines 30 to 39 of the first page.
  assert.deepEqual(visible, [...on('000000000000', 8, 11, 13, 19, 21, 27), ...on('000000000001', 5, 8, 14, 17)]);
  for (const uuid of visible) assert.notEqual(h.raw(uuid), null, uuid);
});
