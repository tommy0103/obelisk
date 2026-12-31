// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Phase 5c-2 golden test: pins the codex adapter's parse() record stream.
// Binding-independent (no database). Covers the event_msg↔response_item dedup,
// tool call/result, token patching, turn-duration, the 'total' session count,
// and guardian-thread → delete-session.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';

import { createCodexParseMetrics, createCodexProvider, parse } from '../packages/core/src/providers/codex.ts';
import { assembleUsf } from '../packages/core/src/usf.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { namedExportsOf } from './module-namespace.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function writeFixture(lines) {
  const dir = makeTempDir('obelisk-codex-parse-');
  const path = join(dir, 'rollout.jsonl');
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) { values.push(step.value); step = gen.next(); }
  return { values, ret: step.value };
}

function cursorState(cursor) {
  const encoded = cursor.split(':', 6)[5];
  assert.ok(encoded, 'cursor carries provider checkpoint state');
  return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
}

function touchWithChangedCtime(path, before) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 20; attempt++) {
    Atomics.wait(wait, 0, 0, 10);
    utimesSync(path, before.atime, before.mtime);
    const touched = statSync(path);
    if (touched.ctimeMs !== before.ctimeMs) return touched;
  }
  assert.fail('the touch must change ctime for this test');
}

const META = { id: '019e8951-3e7d-7343-a3e3-05bff48a317d', cwd: '/proj', git: { branch: 'main' }, cli_version: '1.2', timestamp: '2026-06-10T10:00:00Z' };

test('codex parse() yields a deduped, tool-aware record stream with a total session', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'hello codex' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'hi there' } },
    // Duplicate of the agent_message above — must be deduped (dropped).
    { type: 'response_item', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi there' }] } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"ls"}' } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'function_call_output', call_id: 'call_1', output: 'file listing' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, output_tokens: 50 } } } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'task_complete', duration_ms: 1500 } },
  ]);

  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const byKind = k => values.filter(r => r.kind === k);

  // Three messages: user, assistant text, assistant tool_use. The duplicate
  // response_item 'hi there' was deduped.
  const msgs = byKind('message');
  assert.equal(msgs.length, 3);
  assert.equal(msgs.filter(m => m.text === 'hi there').length, 1, 'agent_message deduped against response_item');
  assert.equal(msgs.every(m => m.source === 'codex'), true);

  // token_count populated the last text-assistant message's tokens.
  const textAssistant = msgs.find(m => m.role === 'assistant' && m.content_type === 'text');
  assert.equal(textAssistant.input_tokens, 100);
  assert.equal(textAssistant.output_tokens, 50);

  // Tool call + result.
  assert.deepEqual(byKind('tool_call').map(t => ({ id: t.id, name: t.name })), [{ id: `codex:${META.id}:call_1`, name: 'shell' }]);
  assert.equal(byKind('tool_result').length, 1);
  assert.equal(byKind('tool_result')[0].tool_use_id, `codex:${META.id}:call_1`);

  // task_complete → turn duration on the text-assistant message.
  assert.deepEqual(byKind('message-turn-duration').map(d => d.turn_duration_ms), [1500]);

  // One session record, full-reparse semantics.
  const sessions = byKind('session');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].source, 'codex');
  assert.equal(sessions[0].countMode, 'total');
  assert.equal(sessions[0].message_count, 3);
  assert.equal(sessions[0].git_branch, 'main');
});

test('codex parse() keeps real rollout result event times separate from the call message and omits unknown times', () => {
  const rows = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url), 'utf8')
    .split('\n').filter(line => line.length > 0).slice(0, 14).map(line => JSON.parse(line));
  const base = Date.parse('2026-11-01T10:00:00.000Z');
  rows.forEach((row, index) => {
    if ('timestamp' in row) row.timestamp = new Date(base + index * 1000).toISOString();
    if (row.type === 'session_meta' && row.payload?.timestamp !== undefined) {
      row.payload.timestamp = new Date(base).toISOString();
    }
  });
  // Preserve the captured structure, varying only the two result timestamps:
  // the first result separates from its call message; the second is unknown.
  delete rows[13].timestamp;
  const dir = makeTempDir('obelisk-codex-real-result-at-');
  const sessions = join(dir, 'sessions');
  mkdirSync(sessions);
  const path = join(sessions, 'rollout.jsonl');
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const toolCalls = values.filter(record => record.kind === 'tool_call');
  const results = values.filter(record => record.kind === 'tool_result');
  assert.equal(toolCalls.length, 2);
  assert.deepEqual(results.map(record => record.timestamp), [
    '2026-11-01T10:00:12.000Z',
    null,
  ]);
  assert.equal(results[0].message_uuid, toolCalls[0].message_uuid, 'the result still links to the call message');
  assert.equal(results[1].message_uuid, toolCalls[1].message_uuid);

  const [{ session: usf }] = assembleUsf(values).sessions;
  const calls = usf.turns.flatMap(turn => turn.items)
    .filter(item => item.type === 'assistant' && Array.isArray(item.content))
    .flatMap(item => item.content.filter(part => part.type === 'tool_call'));
  assert.deepEqual(calls.map(call => call.result?.at), [
    '2026-11-01T10:00:12.000Z',
    undefined,
  ]);
});

// Real filesystem identities vary by Windows volume. Exercise both contracts
// deterministically without requiring the host to offer a safe numeric inode.
for (const [identity, inode, expectedPlan, verifiedPrefix] of [
  ['safe', 123n, 'cooperative-append', false],
  ['unavailable', 0n, 'verified-append', true],
  ['large exact', BigInt(Number.MAX_SAFE_INTEGER) + 1n, 'cooperative-append', false],
]) {
  test(`codex v4 checkpoint resumes an append with ${identity} source identity`, async t => {
    const fsMock = t.mock.module('node:fs', { namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync,
      statSync: (...args) => Object.assign(statSync(...args), {
        dev: args[1]?.bigint ? 1n : 1,
        ino: args[1]?.bigint ? inode : Number(inode),
      }),
    } });
    t.after(() => fsMock.restore());
    const { parse: parseWithIdentity } = await import(`../packages/core/src/providers/codex.ts?append-${identity}`);
    const path = writeFixture([
      { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
      { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: '中文 😀 before offset' } },
    ]);
    const first = drain(parseWithIdentity({ key: path, sessionId: '' }, null));
    const state = cursorState(first.ret);
    assert.equal(state.v, 4);
    assert.equal(typeof state.completeLineOffset, 'number');
    assert.equal(state.completeLineOffset, first.ret.split(':')[2] * 1);
    assert.equal(state.sourceSize, state.completeLineOffset);
    assert.equal(typeof state.dev, 'string');
    assert.equal(typeof state.sourceInode, 'string');

    const unchanged = drain(parseWithIdentity({ key: path, sessionId: '' }, first.ret));
    assert.deepEqual(unchanged.values, [], 'an empty suffix emits no patch');
    assert.equal(unchanged.ret, first.ret, 'an empty suffix does not advance the checkpoint');

    appendFileSync(path, `${JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'after offset' },
    })}\n`);
    const metrics = createCodexParseMetrics();
    const second = drain(parseWithIdentity({ key: path, sessionId: '' }, first.ret, metrics));
    assert.deepEqual(second.values.filter(record => record.kind === 'message').map(record => record.text), ['after offset']);
    assert.equal(second.values.some(record => record.kind === 'delete-session'), false);
    assert.equal(metrics.plan, expectedPlan);
    assert.equal(cursorState(second.ret).verifiedPrefix, verifiedPrefix);
  });
}

test('Codex cursor distinguishes adjacent exact inode values above Number precision and replays old rounded cursors', async t => {
  let inode = 9_007_199_254_740_992n;
  const fsMock = t.mock.module('node:fs', { namedExports: {
    closeSync, existsSync, lstatSync, openSync, readdirSync, readSync,
    statSync: (...args) => Object.assign(statSync(...args), {
      dev: args[1]?.bigint ? 1n : 1,
      ino: args[1]?.bigint ? inode : Number(inode),
    }),
  } });
  t.after(() => fsMock.restore());
  const { parse: parseWithIdentity } = await import('../packages/core/src/providers/codex.ts?exact-inode-regression');
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'exact prefix' } },
  ]);
  const first = drain(parseWithIdentity({ key: path, sessionId: '' }, null));
  assert.equal(first.ret.split(':')[4], '9007199254740992');

  const oldState = cursorState(first.ret);
  oldState.sourceInode = '9007199254740992';
  delete oldState.sourceIdentityEncoding;
  const oldCursorParts = first.ret.split(':', 6);
  const baseStyleCursor = `${oldCursorParts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(oldState)).toString('base64url')}`;
  const legacyMetrics = createCodexParseMetrics();
  const legacySameFile = drain(parseWithIdentity({ key: path, sessionId: '' }, baseStyleCursor, legacyMetrics));
  assert.notEqual(legacyMetrics.plan, 'noop', 'lossy legacy identity cannot authorize a no-op');
  assert.notEqual(legacyMetrics.plan, 'cooperative-append', 'lossy legacy identity cannot authorize cooperative append');
  assert.deepEqual(legacySameFile.values.filter(record => record.kind === 'message').map(record => record.text), ['exact prefix']);

  inode = 9_007_199_254_740_993n;
  const exactCursor = drain(parseWithIdentity({ key: path, sessionId: '' }, first.ret));
  assert.equal(exactCursor.ret.split(':')[4], '9007199254740993');
  assert.deepEqual(exactCursor.values.filter(record => record.kind === 'message').map(record => record.uuid), [`codex:${META.id}:000002`]);

  const legacyReplay = drain(parseWithIdentity({ key: path, sessionId: '' }, baseStyleCursor));
  assert.deepEqual(legacyReplay.values.filter(record => record.kind === 'message').map(record => record.text), ['exact prefix']);
  assert.equal(legacyReplay.ret.split(':')[4], '9007199254740993');
});

test('codex parse() accepts a legacy #148 v4 cursor but replays it conservatively', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'legacy prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const parts = first.ret.split(':', 6);
  const legacyState = cursorState(first.ret);
  delete legacyState.completeLineOffset;
  delete legacyState.sourceSize;
  delete legacyState.dev;
  delete legacyState.sourceInode;
  delete legacyState.stateComplete;
  const legacyCursor = `${parts.slice(0, 5).join(':')}:${Buffer.from(JSON.stringify(legacyState)).toString('base64url')}`;

  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'legacy suffix' },
  })}\n`);
  const second = drain(parse({ key: path, sessionId: '' }, legacyCursor));
  assert.equal(second.values[0].kind, 'delete-session');
  assert.deepEqual(second.values.filter(record => record.kind === 'message').map(record => record.text), ['legacy prefix', 'legacy suffix']);
  assert.equal(typeof cursorState(second.ret).completeLineOffset, 'number');
});

test('codex strict read mode disables cooperative append', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'strict prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'strict suffix' },
  })}\n`);
  const metrics = createCodexParseMetrics();
  const second = drain(parse({ key: path, sessionId: '', meta: { readMode: 'strict' } }, first.ret, metrics));
  assert.equal(metrics.plan, 'verified-append');
  assert.ok(metrics.sourceBytesRead > Buffer.byteLength('\n'), 'strict mode verifies the existing prefix');
  assert.deepEqual(second.values.filter(record => record.kind === 'message').map(record => record.text), ['strict suffix']);
});

test('codex parse() resumes a verified append without replaying old records', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: '旧问题' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'old answer' } },
    { type: 'response_item', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'function_call', call_id: 'call_boundary', name: 'shell', arguments: '{}' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, [
    JSON.stringify({ type: 'response_item', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'function_call_output', call_id: 'call_boundary', output: 'ok' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 3 } } } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'task_complete', duration_ms: 25 } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:06Z', payload: { type: 'user_message', message: '新增问题' } }),
    '',
  ].join('\n'));

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  const messages = second.values.filter(record => record.kind === 'message');
  const result = second.values.find(record => record.kind === 'tool_result');
  const duration = second.values.find(record => record.kind === 'message-turn-duration');
  const session = second.values.find(record => record.kind === 'session');

  assert.deepEqual(messages.map(message => message.text), ['old answer', '新增问题']);
  assert.deepEqual(
    { input: messages[0].input_tokens, output: messages[0].output_tokens },
    { input: 7, output: 3 },
    'a usage event may patch the prior window assistant',
  );
  assert.equal(result.message_uuid, `codex:${META.id}:000004`, 'a result may link to a prior window call');
  assert.equal(duration.uuid, `codex:${META.id}:000003`, 'duration may patch the prior window assistant');
  assert.equal(messages[1].parent_uuid, `codex:${META.id}:000004`, 'the parent chain resumes at the checkpoint');
  assert.equal(session.message_count, 4, 'the session record remains an authoritative total');
});

test('codex parse() snapshots an incomplete continuation before linking a later tool result', () => {
  const calls = Array.from({ length: 4097 }, (_, index) => ({
    type: 'response_item', timestamp: '2026-06-10T10:00:01Z',
    payload: { type: 'function_call', call_id: `call_${index}`, name: 'shell', arguments: '{}' },
  }));
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    ...calls,
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  assert.equal(cursorState(first.ret).stateComplete, false, 'the capped call map marks its continuation incomplete');

  appendFileSync(path, `${JSON.stringify({
    type: 'response_item', timestamp: '2026-06-10T10:00:02Z',
    payload: { type: 'function_call_output', call_id: 'call_0', output: 'replayed safely' },
  })}\n`);
  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  const result = second.values.find(record => record.kind === 'tool_result');
  assert.equal(result?.message_uuid, `codex:${META.id}:000002`, 'snapshot rebuild restores the prior call association');
  assert.ok(second.values.some(record => record.kind === 'delete-session'), 'the incomplete continuation does not emit an incremental patch');
});

test('codex parse() preserves an output whose source has no matching call', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'response_item', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'function_call_output', call_id: 'missing', output: 'orphan' } },
  ]);
  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const result = values.find(record => record.kind === 'tool_result');
  assert.equal(result?.message_uuid, '');
});

test('codex parse() does not publish a source mutated before pre-scan', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'stable prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'first suffix view' },
  })}\n`);
  const second = drain(parse({ key: path, sessionId: '' }, first.ret, undefined, {
    beforeScan: () => appendFileSync(path, `${JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'agent_message', message: 'concurrent mutation' },
    })}\n`),
  }));
  assert.deepEqual(second.values, []);
  assert.equal(second.ret, first.ret);
});

test('codex parse() does not publish a suffix mutated after pre-scan', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'stable prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'first suffix view' },
  })}\n`);
  const second = drain(parse({ key: path, sessionId: '' }, first.ret, undefined, {
    afterScan: () => appendFileSync(path, `${JSON.stringify({
      type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'agent_message', message: 'concurrent mutation' },
    })}\n`),
  }));
  assert.deepEqual(second.values, []);
  assert.equal(second.ret, first.ret);
});

const TORN_MID_FILE_LINE = '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":45671,';

function hasUsableSourceIdentity(path) {
  const stat = statSync(path, { bigint: true });
  return stat.dev > 0n && stat.ino > 0n;
}

test('codex parse() skips a mid-file torn line on first sight and indexes all valid messages', () => {
  const dir = makeTempDir('obelisk-codex-torn-first-');
  const path = join(dir, 'rollout.jsonl');
  writeFileSync(path, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'msg 1' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'msg 2' } }),
    TORN_MID_FILE_LINE,
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'user_message', message: 'msg 3' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'agent_message', message: 'msg 4' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'user_message', message: 'msg 5' } }),
    '',
  ].join('\n'));

  const result = drain(parse({ key: path, sessionId: '' }, null));
  const messages = result.values.filter(record => record.kind === 'message');
  const session = result.values.find(record => record.kind === 'session');

  assert.deepEqual(messages.map(m => m.text), ['msg 1', 'msg 2', 'msg 3', 'msg 4', 'msg 5']);
  assert.deepEqual(
    messages.map(m => m.uuid),
    [2, 3, 5, 6, 7].map(n => `codex:${META.id}:${String(n).padStart(6, '0')}`),
    'the torn line keeps its non-empty line slot so subsequent message UUIDs stay stable',
  );
  assert.equal(messages[2].parent_uuid, `codex:${META.id}:000003`, 'parent chain bridges across the skipped torn line');
  assert.equal(session?.message_count, 5);
  assert.equal(cursorState(result.ret).completeLineOffset, statSync(path).size);
  assert.equal(cursorState(result.ret).terminated, true);
});

test('codex parse() skips a torn line appended after a checkpoint across cooperative and strict plans', () => {
  for (const readMode of ['normal', 'strict']) {
    const path = writeFixture([
      { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
      { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'msg 1' } },
      { type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'msg 2' } },
    ]);
    const first = drain(parse({ key: path, sessionId: '' }, null));
    appendFileSync(path, [
      TORN_MID_FILE_LINE,
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'user_message', message: 'msg 3' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'agent_message', message: 'msg 4' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:05Z', payload: { type: 'user_message', message: 'msg 5' } }),
      '',
    ].join('\n'));

    const metrics = createCodexParseMetrics();
    const unit = readMode === 'strict'
      ? { key: path, sessionId: '', meta: { readMode: 'strict' } }
      : { key: path, sessionId: '' };
    const second = drain(parse(unit, first.ret, metrics));
    const messages = second.values.filter(record => record.kind === 'message');
    const session = second.values.find(record => record.kind === 'session');

    assert.equal(second.values.some(record => record.kind === 'delete-session'), false);
    assert.deepEqual(messages.map(m => m.text), ['msg 3', 'msg 4', 'msg 5']);
    assert.deepEqual(
      messages.map(m => m.uuid),
      [5, 6, 7].map(n => `codex:${META.id}:${String(n).padStart(6, '0')}`),
      `incremental ${readMode} append counts the skipped torn line`,
    );
    assert.equal(messages[0].parent_uuid, `codex:${META.id}:000003`);
    assert.equal(session?.message_count, 5);
    if (readMode === 'strict') {
      assert.equal(metrics.plan, 'verified-append');
    } else {
      assert.equal(metrics.plan, hasUsableSourceIdentity(path) ? 'cooperative-append' : 'verified-append');
    }
  }
});

test('codex parse() advances past a trailing newline-terminated malformed line and stays a no-op', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'valid prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, '{not valid json}\n');

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(second.values.filter(r => r.kind === 'message'), []);
  assert.equal(second.ret.split(':')[1], '3', 'the terminated malformed line advances the line count');
  assert.equal(cursorState(second.ret).completeLineOffset, statSync(path).size);

  const metrics = createCodexParseMetrics();
  const third = drain(parse({ key: path, sessionId: '' }, second.ret, metrics));
  assert.deepEqual(third.values, []);
  assert.equal(third.ret, second.ret);
  assert.equal(metrics.plan, hasUsableSourceIdentity(path) ? 'noop' : 'verified-append');

  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'after trailing torn' },
  })}\n`);
  const fourth = drain(parse({ key: path, sessionId: '' }, third.ret));
  const messages = fourth.values.filter(r => r.kind === 'message');
  assert.deepEqual(messages.map(m => ({ uuid: m.uuid, text: m.text })), [
    { uuid: `codex:${META.id}:000004`, text: 'after trailing torn' },
  ]);
});

test('codex parse() skips a torn line followed by an unterminated partial tail and completes on snapshot', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'complete prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const tornWithNewline = `${TORN_MID_FILE_LINE}\n`;
  const offsetAfterTorn = statSync(path).size + Buffer.byteLength(tornWithNewline);
  const partialPrefix = '{"type":"event_msg","timestamp":"2026-06-10T10:00:03Z","payload":{"type":"agent_message","message":"partial after torn"';
  appendFileSync(path, `${tornWithNewline}${partialPrefix}`);

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(second.values.filter(r => r.kind === 'message'), [], 'unterminated partial tail is not emitted early');
  assert.equal(cursorState(second.ret).completeLineOffset, offsetAfterTorn, 'checkpoint advances past the finalized torn line only');
  assert.equal(cursorState(second.ret).sourceSize, statSync(path).size);
  assert.equal(cursorState(second.ret).terminated, false);

  appendFileSync(path, '}}\n');
  const metrics = createCodexParseMetrics();
  const third = drain(parse({ key: path, sessionId: '' }, second.ret, metrics));
  assert.equal(metrics.plan, 'snapshot', 'completing an unterminated tail forces a snapshot replay');
  assert.deepEqual(
    third.values.filter(r => r.kind === 'message').map(m => ({ uuid: m.uuid, text: m.text })),
    [
      { uuid: `codex:${META.id}:000002`, text: 'complete prefix' },
      { uuid: `codex:${META.id}:000004`, text: 'partial after torn' },
    ],
  );
});

test('codex parse() skips torn lines and non-object JSON before session_meta and maps raw() lines accurately', () => {
  const root = makeTempDir('obelisk-codex-raw-torn-');
  const dir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${META.id}.jsonl`);
  const afterTornRecord = JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'after torn' },
  });
  writeFileSync(path, [
    '{"timestamp":"2026-11-20T01:21:07.979Z","ordinal":1,',
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'before torn' } }),
    '',
    'null',
    TORN_MID_FILE_LINE,
    afterTornRecord,
    '',
  ].join('\n'));

  const provider = createCodexProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  assert.equal(units[0].sessionId, `codex:${META.id}`);

  const { values } = drain(provider.parse(units[0], null));
  const messages = values.filter(r => r.kind === 'message');
  assert.deepEqual(messages.map(m => ({ uuid: m.uuid, text: m.text })), [
    { uuid: `codex:${META.id}:000003`, text: 'before torn' },
    { uuid: `codex:${META.id}:000006`, text: 'after torn' },
  ]);

  const raw = provider.raw({
    source: 'codex',
    messageUuid: `codex:${META.id}:000006`,
    session: { jsonl_path: path },
    agentId: null,
  });
  assert.equal(raw?.text, afterTornRecord);
  assert.equal(raw?.messageText, 'after torn');
});

test('codex parse() heals a touched-but-unchanged source instead of re-fingerprinting forever', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'stable prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const before = statSync(path);
  // cp -p / rsync -a preserve mtime and size while ctime necessarily changes.
  const touched = touchWithChangedCtime(path, before);

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(second.values, [], 'a touch with no new bytes emits nothing');
  const legs = second.ret.split(':', 6);
  assert.equal(legs[0], `${touched.mtimeMs}`, 'the healed cursor adopts the current stat');
  assert.equal(legs[3], `${touched.ctimeMs}`, 'the healed cursor carries the current ctime');
  assert.equal(legs[2], first.ret.split(':', 6)[2], 'the restart offset is preserved');

  // The healed signature now matches: the next build is a stable no-op
  // instead of another full-file fingerprint pass.
  const third = drain(parse({ key: path, sessionId: '' }, second.ret));
  assert.deepEqual(third.values, []);
  assert.equal(third.ret, second.ret, 'the healed cursor is a no-op checkpoint');
});

test('codex strict reconcile heals a touched-but-unchanged source', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'strict stable' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const before = statSync(path);
  touchWithChangedCtime(path, before);

  const metrics = createCodexParseMetrics();
  const second = drain(parse({ key: path, sessionId: '', meta: { readMode: 'strict' } }, first.ret, metrics));
  assert.equal(metrics.plan, 'verified-append', 'strict mode still verifies the prefix once');
  assert.deepEqual(second.values, []);
  assert.equal(second.ret.split(':', 6)[3], `${statSync(path).ctimeMs}`, 'strict reconcile heals the stat legs');

  const third = drain(parse({ key: path, sessionId: '' }, second.ret));
  assert.equal(third.ret, second.ret, 'the healed cursor is a no-op checkpoint afterwards');
});

test('codex parse() patches the aggregate when a touch coincides with a title change', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'renamed thread' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '', meta: { indexedTitle: 'Old Title' } }, null));
  const before = statSync(path);
  touchWithChangedCtime(path, before);

  const second = drain(parse({
    key: path, sessionId: '',
    meta: { indexedTitle: 'New Title', indexedUpdatedAt: '2026-06-11T00:00:00Z' },
  }, first.ret));
  const session = second.values.find(record => record.kind === 'session');
  assert.ok(session, 'the metadata change is patched in the healing pass');
  assert.equal(session.title, 'New Title');
  assert.equal(session.ended_at, '2026-06-11T00:00:00.000Z');
  assert.equal(cursorState(second.ret).indexedTitle, 'New Title');
  assert.equal(second.ret.split(':', 6)[3], `${statSync(path).ctimeMs}`, 'the cursor heals in the same pass');
});

test('codex parse() does not advance a partial tail and falls back once it is completed', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'complete prefix' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const partial = JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'agent_message', message: 'partial tail' },
  });
  appendFileSync(path, partial);

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(second.values, [], 'an unterminated suffix emits no patch');
  assert.equal(second.ret, first.ret, 'the checkpoint stays before the partial line');

  appendFileSync(path, '\n' + JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'agent_message', message: 'completed tail' },
  }) + '\n');
  const third = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(
    third.values.filter(record => record.kind === 'message').map(record => record.text),
    ['partial tail', 'completed tail'],
    'completion of a partial suffix forces a full replay instead of an unsafe byte seek',
  );
});

test('codex parse() retracts a response_item duplicated by a later event_msg', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'response_item', timestamp: '2026-06-10T10:00:01Z', payload: {
      type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'boundary answer' }],
    } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01.500Z', payload: {
      type: 'token_count', info: { last_token_usage: { input_tokens: 1, output_tokens: 1 } },
    } },
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z',
    payload: { type: 'agent_message', message: 'boundary answer' },
  })}\n`);

  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.equal(second.values[0].kind, 'delete-session');
  assert.deepEqual(
    second.values.filter(record => record.kind === 'message').map(record => record.text),
    ['boundary answer'],
    'the replay keeps the event message and retracts the previously persisted response item',
  );
});

test('codex cursor keeps dedup state bounded without missing a distant cross-boundary duplicate', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    ...Array.from({ length: 4096 }, (_, index) => ({
      type: 'response_item',
      timestamp: '2026-06-10T10:00:01Z',
      payload: {
        type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: `response ${index}` }],
      },
    })),
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const state = cursorState(first.ret);

  assert.equal(state.v, 4);
  const decodeTestBloom = (raw) => (raw.startsWith('z:')
    ? inflateSync(Buffer.from(raw.slice(2), 'base64url'))
    : Buffer.from(raw, 'base64url'));
  assert.equal(decodeTestBloom(state.eventMessageBloom).length, 32 * 1024);
  assert.equal(decodeTestBloom(state.responseMessageBloom).length, 32 * 1024);
  assert.ok(state.eventMessageBloom.startsWith('z:'), 'sparse bloom filter is stored in compact zlib-deflated form');
  assert.ok(state.eventMessageBloom.length < 256, `sparse bloom stayed small (${state.eventMessageBloom.length} chars)`);
  assert.equal('eventMessageKeys' in state, false);
  assert.equal('responseMessageKeys' in state, false);
  assert.ok(first.ret.length < 130_000, `cursor grew to ${first.ret.length} bytes`);

  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:00:02Z',
    payload: { type: 'agent_message', message: 'response 0' },
  })}\n`);
  const second = drain(parse({ key: path, sessionId: '' }, first.ret));

  assert.equal(second.values[0].kind, 'delete-session', 'a possible old match takes the exact replay path');
  assert.equal(
    second.values.filter(record => record.kind === 'message' && record.text === 'response 0').length,
    1,
    'the distant duplicate remains canonical after replay',
  );
});

test('codex parse() retracts a guardian thread via delete-session and emits nothing else', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { ...META, source: { subagent: { other: 'guardian' } } } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'ignored' } },
  ]);

  const { values } = drain(parse({ key: path, sessionId: '' }, null));

  assert.equal(values.length, 1);
  assert.equal(values[0].kind, 'delete-session');
  assert.match(values[0].sessionId, /^codex:/);
});

test('codex provider folds session_index metadata into its canonical session record', () => {
  const root = makeTempDir('obelisk-codex-index-meta-');
  const sessionsDir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(sessionsDir, { recursive: true });
  const path = join(sessionsDir, `rollout-${META.id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({
    type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META,
  })}\n`);
  const indexPath = join(root, 'session_index.jsonl');
  writeFileSync(indexPath, `${JSON.stringify({
    id: META.id, thread_name: 'Indexed title', updated_at: '2026-06-10T11:00:00Z',
  })}\n`);
  const provider = createCodexProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => '9999999999999:1', changedPaths: [indexPath] });

  assert.equal(units.length, 1);
  const { values } = drain(provider.parse(units[0], null));
  const session = values.find(record => record.kind === 'session');
  assert.equal(session.title, 'Indexed title');
  assert.equal(session.ended_at, '2026-06-10T11:00:00.000Z');
});

test('codex parse() normalizes zone-carrying timestamps and keeps zone-less ones verbatim', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T18:00:00+08:00', payload: { ...META, timestamp: '2026-06-10T18:00:00+08:00' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'no millis' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:02.123456Z', payload: { type: 'agent_message', message: 'micros' } },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:03', payload: { type: 'agent_message', message: 'zone-less' } },
  ]);

  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const messages = values.filter(r => r.kind === 'message');

  // Same contract as the claude adapter: zone-carrying values become
  // canonical .sssZ; a zone-less value is stored verbatim rather than
  // silently shifted.
  assert.deepEqual(messages.map(m => [m.timestamp, m.text]), [
    ['2026-06-10T10:00:01.000Z', 'no millis'],
    ['2026-06-10T10:00:02.123Z', 'micros'],
    ['2026-06-10T10:00:03', 'zone-less'],
  ]);

  const session = values.find(r => r.kind === 'session');
  assert.equal(session.started_at, '2026-06-10T10:00:00.000Z');
  assert.equal(session.ended_at, '2026-06-10T10:00:03');
});

test('codex provider reuses a strengthened cursor for a session-index-only refresh', () => {
  const root = makeTempDir('obelisk-codex-index-refresh-');
  const sessionsDir = join(root, 'sessions', '2026', '06', '10');
  mkdirSync(sessionsDir, { recursive: true });
  const path = join(sessionsDir, `rollout-${META.id}.jsonl`);
  writeFileSync(path, `${JSON.stringify({ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META })}\n`);
  const provider = createCodexProvider({ rootDir: root });
  const initial = drain(provider.parse({ key: path, sessionId: '', meta: { source: 'codex', guardian: false } }, null));
  const indexPath = join(root, 'session_index.jsonl');
  writeFileSync(indexPath, `${JSON.stringify({ id: META.id, thread_name: 'Refreshed title', updated_at: '2026-06-10T12:00:00Z' })}\n`);

  const units = provider.discover({ lastCursor: () => initial.ret, changedPaths: [indexPath] });
  assert.deepEqual(units.map(unit => unit.key), [path]);
  assert.equal(units[0].meta.guardian, false);
  assert.equal(units[0].meta.indexedTitle, 'Refreshed title');
});

test('codex parse() persists a session-index-only metadata refresh without replaying the rollout', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'unchanged source' } },
  ]);
  const first = drain(parse({ key: path, sessionId: '', meta: { indexedTitle: 'Before', indexedUpdatedAt: '2026-06-10T11:00:00Z' } }, null));
  const second = drain(parse({
    key: path, sessionId: '', meta: { indexedTitle: 'After', indexedUpdatedAt: '2026-06-10T12:00:00Z' },
  }, first.ret));
  assert.deepEqual(second.values.map(record => record.kind), ['session']);
  assert.equal(second.values[0].title, 'After');
  assert.equal(second.values[0].ended_at, '2026-06-10T12:00:00.000Z');
  assert.equal(cursorState(second.ret).indexedTitle, 'After');
});

function assertVerifiedMetadataRefresh(parseSource, readMode = 'normal') {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'unchanged source' } },
  ]);
  const first = drain(parseSource({
    key: path, sessionId: '',
    meta: { indexedTitle: 'Before', indexedUpdatedAt: '2026-06-10T11:00:00Z' },
  }, null));
  const refreshedUnit = {
    key: path, sessionId: '',
    meta: { readMode, indexedTitle: 'After', indexedUpdatedAt: '2026-06-10T12:00:00Z' },
  };
  const metrics = createCodexParseMetrics();
  const second = drain(parseSource(refreshedUnit, first.ret, metrics));

  assert.deepEqual(second.values.map(record => record.kind), ['session'], 'metadata changes emit only the session aggregate');
  assert.equal(second.values[0].title, 'After');
  assert.equal(second.values[0].ended_at, '2026-06-10T12:00:00.000Z');
  assert.equal(second.values[0].message_count, first.values.find(record => record.kind === 'session').message_count);
  assert.equal(cursorState(second.ret).indexedTitle, 'After');
  assert.equal(cursorState(second.ret).indexedUpdatedAt, '2026-06-10T12:00:00.000Z');
  assert.equal(metrics.plan, 'verified-append', 'unsupported identities and strict mode still verify the prefix');
  assert.equal(metrics.sourceBytesRead, statSync(path).size, 'the prefix is fingerprinted once');
  assert.equal(metrics.jsonLinesParsed, 0, 'an unchanged rollout is not replayed');
  assert.equal(metrics.suffixBytesRead, 0);

  const third = drain(parseSource(refreshedUnit, second.ret));
  assert.deepEqual(third.values, [], 'the refreshed metadata does not emit again');
  assert.equal(third.ret, second.ret, 'the refreshed checkpoint converges');
}

test('codex strict reconcile persists a session-index-only metadata refresh without replay', () => {
  assertVerifiedMetadataRefresh(parse, 'strict');
});

for (const [identityName, inode] of [['unavailable', 0]]) {
  test(`codex metadata refresh with ${identityName} file identity persists without replay`, async t => {
    const unsupportedStat = (...args) => {
      const result = statSync(...args);
      result.ino = inode;
      return result;
    };
    const fsMock = t.mock.module('node:fs', {
      namedExports: { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync: unsupportedStat },
    });
    t.after(() => fsMock.restore());
    const { parse: parseWithoutIdentity } = await import(`../packages/core/src/providers/codex.ts?metadata-${identityName}-identity`);
    assertVerifiedMetadataRefresh(parseWithoutIdentity);
  });
}

test('codex provider discovers, watches, and reads archived sessions', () => {
  const root = makeTempDir('obelisk-codex-archive-');
  const archiveDir = join(root, 'archived_sessions');
  mkdirSync(archiveDir, { recursive: true });
  const path = join(archiveDir, `rollout-${META.id}.jsonl`);
  writeFileSync(path, [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: 'archived Codex sentinel' } }),
    '',
  ].join('\n'));

  const provider = createCodexProvider({ rootDir: root });
  const units = provider.discover({
    lastCursor: () => '9999999999999:1',
    changedPaths: [path],
  });

  assert.deepEqual(units.map(unit => unit.key), [path]);
  assert.deepEqual(provider.watchTargets(root), [
    { kind: 'tree', path: join(root, 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: archiveDir, filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join(root, 'session_index.jsonl') },
  ]);
  const raw = provider.raw({
    messageUuid: `codex:${META.id}:000002`,
    agentId: 'codex:archive-agent',
  });
  assert.match(raw.text, /archived Codex sentinel/);
});

const userItem = (second, text) => ({
  type: 'response_item', timestamp: `2026-06-10T10:00:${second}Z`,
  payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
});
const userEvent = (second, message) => ({
  type: 'event_msg', timestamp: `2026-06-10T10:00:${second}Z`, payload: { type: 'user_message', message },
});

test('codex parse() takes a user-role item without a prompt event as written by Codex', () => {
  // The shape of a real rollout: a preamble item before the first prompt, each
  // prompt as an item with its event, and an item left where a turn was aborted.
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    userItem('01', 'instructions and workspace notes'),
    userItem('01', '<environment_context>\n  <cwd>/tmp/work</cwd>\n</environment_context>'),
    userItem('02', 'what the person typed'),
    userEvent('02', 'what the person typed'),
    { type: 'event_msg', timestamp: '2026-06-10T10:00:03Z', payload: { type: 'agent_message', message: 'answer' } },
    userItem('04', 'the previous turn was aborted'),
    { type: 'event_msg', timestamp: '2026-06-10T10:00:04Z', payload: { type: 'turn_aborted', reason: 'interrupted' } },
  ]);
  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  // A context envelope is named by its element; for the other items nothing says what they are.
  assert.deepEqual(
    values.filter(record => record.kind === 'message' && record.role === 'user')
      .map(message => [message.text.split('\n')[0], message.is_meta, message.harness_kind, message.visibility]),
    [
      ['instructions and workspace notes', 1, 'other', 'visible'],
      ['<environment_context>', 1, 'reminder', 'hidden'],
      ['what the person typed', 0, null, 'visible'],
      ['the previous turn was aborted', 1, 'other', 'visible'],
    ],
  );
  assert.equal(values.find(record => record.kind === 'message' && record.role === 'assistant').harness_kind, null);
});

test('codex parse() keeps user-role items as prompts in a thread that records no prompt events', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    userItem('01', 'a prompt kept only as an item'),
    { type: 'response_item', timestamp: '2026-06-10T10:00:02Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] } },
  ]);
  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  assert.deepEqual(
    values.filter(record => record.kind === 'message').map(message => [message.role, message.is_meta]),
    [['user', 0], ['assistant', 0]],
  );
});

test('codex parse() replays the thread when its first prompt event arrives after earlier rows were emitted', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    userItem('01', 'instructions and workspace notes'),
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  assert.deepEqual(first.values.filter(record => record.kind === 'message').map(message => message.is_meta), [0],
    'nothing yet says this thread records prompts as events');
  assert.equal(cursorState(first.ret).userMessageEvents, false);

  appendFileSync(path, [JSON.stringify(userItem('02', 'what the person typed')), JSON.stringify(userEvent('02', 'what the person typed')), ''].join('\n'));
  const second = drain(parse({ key: path, sessionId: '' }, first.ret));
  assert.deepEqual(
    second.values.filter(record => record.kind === 'message').map(message => [message.text, message.is_meta]),
    [['instructions and workspace notes', 1], ['what the person typed', 0]],
    'the row emitted earlier is given again, now as written by Codex',
  );
  assert.equal(cursorState(second.ret).userMessageEvents, true);

  appendFileSync(path, [JSON.stringify(userItem('03', 'the previous turn was aborted')), ''].join('\n'));
  const third = drain(parse({ key: path, sessionId: '' }, second.ret));
  assert.deepEqual(
    third.values.filter(record => record.kind === 'message').map(message => [message.text, message.is_meta]),
    [['the previous turn was aborted', 1]],
    'a later append resumes from the cursor and still knows the thread has prompt events',
  );
});

test('codex records of the real rollouts say who wrote each message', () => {
  for (const name of ['codex/real-rollout-structural-sanitized.jsonl', 'codex-apply-patch.jsonl']) {
    const path = fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
    assertHarnessConformance(drain(parse({ key: path, sessionId: '' }, null)).values);
  }
});

for (const eventFirst of [false, true]) {
  test(`Codex multipart human input stays human across checkpoints (event first: ${eventFirst})`, () => {
    // Codex UserMessageItem::message concatenates Text items without a separator:
    // openai/codex@daa59ebd298ed6d7ee7dc92af09e5b25c5d63029,
    // codex-rs/protocol/src/items.rs. This is a synthetic regression case.
    const item = userItem('02', 'unused');
    item.payload.content = ['Please ', 'review this.'].map(text => ({ type: 'input_text', text }));
    const event = userEvent('02', 'Please review this.');
    const path = writeFixture([
      { type: 'session_meta', timestamp: META.timestamp, payload: META },
      eventFirst ? event : item,
    ]);
    const first = drain(parse({ key: path, sessionId: '' }, null));
    appendFileSync(path, JSON.stringify(eventFirst ? item : event) + '\n');
    const second = drain(parse({ key: path, sessionId: '' }, first.ret));
    for (const records of [second.values, drain(parse({ key: path, sessionId: '' }, null)).values]) {
      const users = records.filter(record => record.kind === 'message' && record.role === 'user');
      assert.ok(users.length > 0);
      assert.ok(users.every(record => record.is_meta === 0 && record.harness_kind === null),
        'different text segmentation is not evidence of harness authorship');
    }
  });
}

test('codex parse() heals APFS sub-ms birthtime downward clamping via verified-append without snapshot fallback', async t => {
  const clampedPaths = new Set();
  const fsMock = t.mock.module('node:fs', {
    namedExports: {
      closeSync, existsSync, lstatSync, openSync, readdirSync, readSync,
      statSync: (target, options) => {
        const result = statSync(target, options);
        if (!clampedPaths.has(target)) return result;
        const clampMs = (ns) => (ns / 1_000_000n) * 1_000_000n;
        if (options?.bigint) {
          const birthNs = clampMs(result.birthtimeNs);
          return Object.assign(result, {
            birthtimeNs: birthNs,
            birthtimeMs: Number(birthNs / 1_000_000n),
          });
        }
        return result;
      },
    },
  });
  t.after(() => fsMock.restore());
  const { createCodexParseMetrics: createMockMetrics, parse: parseMock } = await import('../packages/core/src/providers/codex.ts?apfs-birthtime-clamp');

  for (let iteration = 0; iteration < 25; iteration++) {
    clampedPaths.clear();
    const path = writeFixture([
      { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
      { type: 'event_msg', timestamp: '2026-06-10T10:00:01Z', payload: { type: 'user_message', message: `apfs clamp ${iteration}` } },
    ]);
    const initial = drain(parseMock({ key: path, sessionId: '' }, null));
    const before = statSync(path);
    // Simulate APFS utimesSync clamping birthtimeNs downward to whole ms while advancing ctime.
    touchWithChangedCtime(path, before);
    clampedPaths.add(path);

    const healMetrics = createMockMetrics();
    const healed = drain(parseMock({ key: path, sessionId: '' }, initial.ret, healMetrics));
    assert.equal(healMetrics.plan, 'verified-append', `iteration ${iteration} must heal via verified-append, never snapshot`);
    assert.deepEqual(healed.values, []);

    const noopMetrics = createMockMetrics();
    const settled = drain(parseMock({ key: path, sessionId: '' }, healed.ret, noopMetrics));
    assert.equal(noopMetrics.plan, 'noop');
    assert.equal(settled.ret, healed.ret);
  }
});

test('codex parse() recovers response_item reasoning summaries, cached & reasoning tokens, multi-step token_count attribution, and v5->v6 backfill', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { persist } = await import('../packages/core/src/persist.ts');
  const { assembleSessionDetail } = await import('../packages/core/src/session-detail.ts');
  const { assembleUsf } = await import('../packages/core/src/usf.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');
  const { createProviderIndexPlan, indexProviderPlanStrict, writeProviderIndexMarkers } = await import('../packages/core/src/provider-indexing.ts');
  const { createQueryApi } = await import('../packages/core/src/query.ts');

  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
  const root = makeTempDir('obelisk-codex-reasoning-multistep-');
  const sessionsDir = join(root, 'sessions', '2026', '06', '20');
  mkdirSync(sessionsDir, { recursive: true });

  const parentId = '01a2967c-c603-7392-a7ed-000000000001';
  const childId = '01a2967c-c603-7392-a7ed-000000000002';
  const rolloutPath = join(sessionsDir, `rollout-2026-06-20T10-00-00-${parentId}.jsonl`);
  const childPath = join(sessionsDir, `rollout-2026-06-20T10-00-05-${childId}.jsonl`);

  // Real Codex Responses API multi-step structure:
  // Step 1: reasoning(summary) + assistant message + custom_tool_call -> token_count_1
  // Step 2: reasoning(empty) + custom_tool_call -> token_count_2 (must NOT overwrite Step 1!)
  // Step 3: reasoning(empty) alone -> token_count_3 (pure encrypted reasoning billed step)
  // Step 4: reasoning(empty) -> duplicate token_count_3 with unchanged total_token_usage -> turn_aborted
  const rolloutLines = [
    { type: 'session_meta', timestamp: '2026-06-20T10:00:00.000Z', payload: { id: parentId, timestamp: '2026-06-20T10:00:00.000Z', cwd: '/proj', cli_version: '0.42.0' } },
    { type: 'turn_context', timestamp: '2026-06-20T10:00:00.100Z', payload: { cwd: '/proj', model: 'gpt-5-codex' } },
    { type: 'event_msg', timestamp: '2026-06-20T10:00:01.000Z', payload: { type: 'user_message', message: 'check pairings' } },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:02.000Z',
      payload: {
        type: 'reasoning',
        id: 'rs_1',
        summary: [{ type: 'summary_text', text: '**Checking interior pairings**' }],
        encrypted_content: 'gAAAA_cipher_1',
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:02.200Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running pairing check.' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:02.300Z',
      payload: { type: 'custom_tool_call', call_id: 'call_step_1', name: 'exec', input: '{"cmd":"check-1"}' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:02.800Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_step_1', output: 'ok-1' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:02.900Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 158867, cached_input_tokens: 157947, output_tokens: 1087, reasoning_output_tokens: 689, total_tokens: 159954 },
          total_token_usage: { input_tokens: 158867, cached_input_tokens: 157947, output_tokens: 1087, reasoning_output_tokens: 689, total_tokens: 159954 },
        },
      },
    },
    // Step 2: encrypted-only reasoning + tool call (no text reply)
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:03.000Z',
      payload: { type: 'reasoning', id: 'rs_2', summary: [], content: null, encrypted_content: 'gAAAA_cipher_2' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:03.100Z',
      payload: { type: 'custom_tool_call', call_id: 'call_step_2', name: 'exec', input: '{"cmd":"check-2"}' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:03.500Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_step_2', output: 'ok-2' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:03.600Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 160109, cached_input_tokens: 158056, output_tokens: 954, reasoning_output_tokens: 209, total_tokens: 161063 },
          total_token_usage: { input_tokens: 318976, cached_input_tokens: 316003, output_tokens: 2041, reasoning_output_tokens: 898, total_tokens: 321017 },
        },
      },
    },
    // Step 3: pure encrypted reasoning billed call (no text, no tool call)
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:04.000Z',
      payload: { type: 'reasoning', id: 'rs_3', summary: [], encrypted_content: 'gAAAA_cipher_3' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:04.200Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 66023, cached_input_tokens: 63048, output_tokens: 159, reasoning_output_tokens: 138, total_tokens: 66182 },
          total_token_usage: { input_tokens: 384999, cached_input_tokens: 379051, output_tokens: 2200, reasoning_output_tokens: 1036, total_tokens: 387199 },
        },
      },
    },
    // Step 4: aborted turn re-broadcasting unchanged total_token_usage
    {
      type: 'response_item',
      timestamp: '2026-06-20T10:00:04.500Z',
      payload: { type: 'reasoning', id: 'rs_aborted', summary: [], encrypted_content: 'gAAAA_cipher_4' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:04.600Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 66023, cached_input_tokens: 63048, output_tokens: 159, reasoning_output_tokens: 138, total_tokens: 66182 },
          total_token_usage: { input_tokens: 384999, cached_input_tokens: 379051, output_tokens: 2200, reasoning_output_tokens: 1036, total_tokens: 387199 },
        },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-20T10:00:04.700Z', payload: { type: 'turn_aborted' } },
  ];

  const childLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-20T10:00:05.000Z',
      payload: {
        id: childId,
        timestamp: '2026-06-20T10:00:05.000Z',
        cwd: '/proj',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'explorer', agent_nickname: 'Scout' } } },
      },
    },
    { type: 'turn_context', timestamp: '2026-06-20T10:00:05.100Z', payload: { cwd: '/proj', model: 'gpt-5-codex-mini' } },
    { type: 'response_item', timestamp: '2026-06-20T10:00:05.200Z', payload: { type: 'custom_tool_call', call_id: 'c_sub_1', name: 'exec', input: '{}' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:05.300Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 300, reasoning_output_tokens: 150 },
          total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 300, reasoning_output_tokens: 150 },
        },
      },
    },
    { type: 'response_item', timestamp: '2026-06-20T10:00:05.400Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Scout done.' }] } },
    {
      type: 'event_msg',
      timestamp: '2026-06-20T10:00:05.500Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 12000, cached_input_tokens: 10000, output_tokens: 200, reasoning_output_tokens: 80 },
          total_token_usage: { input_tokens: 22000, cached_input_tokens: 18000, output_tokens: 500, reasoning_output_tokens: 230 },
        },
      },
    },
  ];

  writeFileSync(rolloutPath, rolloutLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(childPath, childLines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const provider = createCodexProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  const allRecords = units.flatMap(u => drain(provider.parse(u, null)).values);
  assertHarnessConformance(allRecords);

  // 1. Reasoning summary recovered, rs_2/rs_aborted suppressed, rs_3 preserved as silent billed row
  const parentSessionId = `codex:${parentId}`;
  const mainMsgs = allRecords.filter(r => r.kind === 'message' && r.agent_id === null);
  const thinkingMsgs = mainMsgs.filter(m => m.content_type === 'thinking');
  assert.deepEqual(
    thinkingMsgs.map(m => ({ text: m.text, in: m.input_tokens, out: m.output_tokens, rea: m.reasoning_tokens ?? null })),
    [
      { text: '**Checking interior pairings**', in: null, out: null, rea: null },
      { text: null, in: 66023, out: 159, rea: 138 },
    ],
  );

  // 2. Exact multi-step token sums match total_token_usage to the single token
  const [{ session: usf }] = assembleUsf(allRecords).sessions;
  const mainUsages = usf.turns[0].items.filter(it => it.type === 'assistant' && it.usage).map(it => it.usage);
  assert.deepEqual(mainUsages, [
    { input: 158867, cached: 157947, output: 1087, reasoning: 689 },
    { input: 160109, cached: 158056, output: 954, reasoning: 209 },
    { input: 66023, cached: 63048, output: 159, reasoning: 138 },
  ]);

  const subRec = allRecords.find(r => r.kind === 'subagent');
  assert.equal(subRec.total_tokens, 22500, 'subagent total_tokens uses total_token_usage (22000 + 500), not only last step');

  // 3. Persistence + raw() messageText for response_item:reasoning + ADR-0007 parity
  const dbFull = new DatabaseSync(':memory:');
  dbFull.exec(schema);
  for (const u of units) {
    const cur = persist(dbFull, u, provider.parse(u, null));
    dbFull.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(u.key, cur);
  }

  const summaryUuid = thinkingMsgs[0].uuid;
  const storedRolloutCursor = dbFull.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(rolloutPath).cursor;
  const rawRes = provider.raw({
    messageUuid: summaryUuid,
    agentId: null,
    session: { id: parentSessionId, jsonl_path: rolloutPath },
    cursor: storedRolloutCursor,
    cursorForPath: p => dbFull.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(p)?.cursor ?? null,
  });
  assert.equal(rawRes?.messageText, '**Checking interior pairings**');
  const queryApi = createQueryApi(dbFull, { providerRegistry: createProviderRegistry([provider]) });
  assert.ok(queryApi.raw(summaryUuid)?.text.includes('**Checking interior pairings**'));

  const parentUnit = units.find(u => u.key === rolloutPath);
  const directParent = drain(provider.parse(parentUnit, null)).values;
  const dbParentOnly = new DatabaseSync(':memory:');
  dbParentOnly.exec(schema);
  persist(dbParentOnly, parentUnit, provider.parse(parentUnit, null));
  assert.deepEqual(
    assembleSessionDetail(directParent),
    assembleSessionDetail({
      session: dbParentOnly.prepare('SELECT * FROM sessions WHERE id = ?').get(parentSessionId),
      messages: dbParentOnly.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(parentSessionId),
      toolCalls: dbParentOnly.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(parentSessionId),
      toolResults: dbParentOnly.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(parentSessionId),
      subagents: dbParentOnly.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(parentSessionId),
      workflows: [],
      summaries: [],
    }),
  );

  // 4. Line-by-line incremental append equivalence (fast === full across every line boundary, including cached_tokens & reasoning_tokens)
  const incPath = join(makeTempDir('obelisk-codex-inc-steps-'), `rollout-${parentId}.jsonl`);
  writeFileSync(incPath, '');
  const dbInc = new DatabaseSync(':memory:');
  dbInc.exec(schema);
  let incCursor = null;
  const incUnit = { key: incPath, sessionId: parentSessionId };
  const incDirectMsgs = new Map();
  for (let i = 0; i < rolloutLines.length; i++) {
    appendFileSync(incPath, JSON.stringify(rolloutLines[i]) + '\n');
    const step = drain(parse(incUnit, incCursor));
    for (const r of step.values) {
      if (r.kind === 'message') incDirectMsgs.set(r.uuid, r);
    }
    incCursor = persist(dbInc, incUnit, parse(incUnit, incCursor));
  }
  const fullDirectParentMsgs = directParent.filter(r => r.kind === 'message' && !r.agent_id);
  assert.deepEqual(
    fullDirectParentMsgs.map(m => incDirectMsgs.get(m.uuid)),
    fullDirectParentMsgs,
    'incremental parse() yields identical cached_tokens, reasoning_tokens, input_tokens, and output_tokens to full snapshot',
  );
  assert.deepEqual(
    dbInc.prepare('SELECT uuid, content_type, text, input_tokens, output_tokens FROM messages ORDER BY rowid').all(),
    dbParentOnly.prepare('SELECT uuid, content_type, text, input_tokens, output_tokens FROM messages WHERE agent_id IS NULL ORDER BY rowid').all(),
  );

  // 5. Backfill from literal __codex_canonical_transcript_v5__ repairs stale rows and converges
  const dbOld = new DatabaseSync(':memory:');
  dbOld.exec(schema);
  const registry = createProviderRegistry([provider]);
  for (const u of units) {
    const cur = persist(dbOld, u, provider.parse(u, null));
    dbOld.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(u.key, cur);
  }
  dbOld.prepare("DELETE FROM messages WHERE content_type = 'thinking'").run();
  dbOld.prepare('UPDATE messages SET input_tokens = NULL, output_tokens = NULL').run();
  dbOld.prepare('UPDATE subagents SET total_tokens = 12200').run();
  dbOld.prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__codex_canonical_transcript_v5__', 0, 0)").run();

  const plan = createProviderIndexPlan(dbOld, registry);
  assert.ok(plan.items.length > 0, 'v6 marker schedules unchanged v5 rollouts for reasoning & token backfill');
  const planRes = indexProviderPlanStrict({ db: dbOld, plan });
  writeProviderIndexMarkers(dbOld, plan, planRes);

  assert.deepEqual(
    dbOld.prepare('SELECT uuid, content_type, text, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
    dbFull.prepare('SELECT uuid, content_type, text, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
  );
  assert.equal(dbOld.prepare('SELECT total_tokens FROM subagents').get().total_tokens, 22500);
  assert.equal(createProviderIndexPlan(dbOld, registry).items.length, 0);
});

test('codex parse() deduplicates >10,000-char response_item:reasoning on untruncated digest across staged, Infinity, and cross-checkpoint Bloom, and ignores wire summaryText', async () => {
  const { withTextLimit } = await import('../packages/core/src/parsing.ts');

  const prefix = 'R'.repeat(10_100);
  const fullSame = `${prefix}-TAIL-ALPHA`;
  const fullOther = `${prefix}-TAIL-BETA`;

  // 1. Same >10,000-char text in both agent_reasoning and response_item:reasoning deduplicates to 1 row,
  // while a distinct >10,000-char response_item:reasoning sharing the same 10,000-char prefix is preserved,
  // and hostile wire `"summaryText": null` does not suppress real `summary`.
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-21T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-21T10:00:01Z', payload: { type: 'user_message', message: 'long reasoning test' } },
    { type: 'event_msg', timestamp: '2026-06-21T10:00:02Z', payload: { type: 'agent_reasoning', text: fullSame } },
    { type: 'response_item', timestamp: '2026-06-21T10:00:02Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: fullSame }], encrypted_content: 'cipher_a' } },
    { type: 'response_item', timestamp: '2026-06-21T10:00:03Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: fullOther }], encrypted_content: 'cipher_b' } },
    { type: 'response_item', timestamp: '2026-06-21T10:00:04Z', payload: { type: 'reasoning', summaryText: null, summary: [{ type: 'summary_text', text: 'Real summary despite wire summaryText:null' }] } },
  ]);

  const defaultRecords = drain(parse({ key: path, sessionId: '' }, null)).values;
  assertHarnessConformance(defaultRecords);
  const defaultThinking = defaultRecords.filter(r => r.kind === 'message' && r.content_type === 'thinking');
  assert.equal(defaultThinking.length, 3, 'exact same >10k summary deduplicates while distinct tail and wire summaryText:null are preserved');
  assert.equal(defaultThinking[0].text.length, 10_000);
  assert.equal(defaultThinking[1].text.length, 10_000);
  assert.equal(defaultThinking[2].text, 'Real summary despite wire summaryText:null');

  const infinityRecords = withTextLimit(Infinity, () => drain(parse({ key: path, sessionId: '' }, null)).values);
  const infinityThinking = infinityRecords.filter(r => r.kind === 'message' && r.content_type === 'thinking');
  assert.deepEqual(
    infinityThinking.map(m => m.text),
    [fullSame, fullOther, 'Real summary despite wire summaryText:null'],
  );

  // 2. Cross-checkpoint Bloom check: response_item:reasoning (>10k chars) before checkpoint,
  // matching event_msg:agent_reasoning (>10k chars) appended after checkpoint must hit priorResponseBloom
  // and fall back to snapshot replay rather than emitting a duplicate thinking row.
  const xboundPath = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-21T10:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-21T10:00:01Z', payload: { type: 'user_message', message: 'xbound' } },
    { type: 'response_item', timestamp: '2026-06-21T10:00:02Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: fullSame }], encrypted_content: 'cipher_x' } },
  ]);
  const firstPass = drain(parse({ key: xboundPath, sessionId: '' }, null));
  appendFileSync(xboundPath, JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-06-21T10:00:02Z',
    payload: { type: 'agent_reasoning', text: fullSame },
  }) + '\n');
  const appendMetrics = createCodexParseMetrics();
  const secondPass = drain(parse({ key: xboundPath, sessionId: '' }, firstPass.ret, appendMetrics));
  assert.equal(appendMetrics.plan, 'snapshot', 'priorResponseBloom must match untruncated >10k reasoning digest');
  const xboundThinking = secondPass.values.filter(r => r.kind === 'message' && r.content_type === 'thinking');
  assert.equal(xboundThinking.length, 1, 'cross-boundary >10k reasoning duplicate collapses to 1 row');
});

test('codex parse() isolates step anchors across turn_context, turn_aborted, and 0-token duplicate signatures, and upgrades pre-tokenStepV1 v4 cursors via snapshot', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { persist } = await import('../packages/core/src/persist.ts');
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

  const assertSnapshotEqualsIncremental = (label, lines) => {
    const fullPath = writeFixture(lines);
    const sessionId = `codex:${META.id}`;
    const fullUnit = { key: fullPath, sessionId };
    const fullRecords = drain(parse(fullUnit, null)).values;
    assertHarnessConformance(fullRecords);
    const dbFull = new DatabaseSync(':memory:');
    dbFull.exec(schema);
    persist(dbFull, fullUnit, parse(fullUnit, null));

    const incPath = join(makeTempDir('obelisk-codex-anchor-inc-'), 'rollout.jsonl');
    writeFileSync(incPath, '');
    const dbInc = new DatabaseSync(':memory:');
    dbInc.exec(schema);
    let cur = null;
    const incUnit = { key: incPath, sessionId };
    for (const line of lines) {
      appendFileSync(incPath, JSON.stringify(line) + '\n');
      cur = persist(dbInc, incUnit, parse(incUnit, cur));
    }
    const fullRows = dbFull.prepare('SELECT uuid, role, content_type, text, input_tokens, output_tokens FROM messages ORDER BY rowid').all();
    const incRows = dbInc.prepare('SELECT uuid, role, content_type, text, input_tokens, output_tokens FROM messages ORDER BY rowid').all();
    assert.deepEqual(incRows, fullRows, `${label}: line-by-line incremental append must match full snapshot`);
    return { fullRecords, fullRows };
  };

  // Scenario 2A: Aborted turn's unbilled tool_call does not steal next turn's silent-reasoning tokens
  // (even when Turn 2 omits turn_context and starts directly with user_message).
  for (const withTurnContext of [true, false]) {
    const lines2A = [
      { type: 'session_meta', timestamp: '2026-06-22T10:00:00Z', payload: META },
      { type: 'turn_context', timestamp: '2026-06-22T10:00:00.100Z', payload: { cwd: '/proj', model: 'gpt-5-codex' } },
      { type: 'event_msg', timestamp: '2026-06-22T10:00:01Z', payload: { type: 'user_message', message: 'turn 1 abort after tool' } },
      { type: 'response_item', timestamp: '2026-06-22T10:00:02Z', payload: { type: 'custom_tool_call', call_id: 'call_aborted', name: 'exec', input: '{}' } },
      { type: 'event_msg', timestamp: '2026-06-22T10:00:03Z', payload: { type: 'turn_aborted' } },
      ...(withTurnContext ? [{ type: 'turn_context', timestamp: '2026-06-22T10:00:04Z', payload: { cwd: '/proj', model: 'gpt-5-codex' } }] : []),
      { type: 'event_msg', timestamp: '2026-06-22T10:00:05Z', payload: { type: 'user_message', message: 'turn 2 silent reasoning' } },
      { type: 'response_item', timestamp: '2026-06-22T10:00:06Z', payload: { type: 'reasoning', id: 'rs_t2', summary: [], encrypted_content: 'cipher_t2' } },
      {
        type: 'event_msg',
        timestamp: '2026-06-22T10:00:07Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 60, reasoning_output_tokens: 55 },
            total_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 60, reasoning_output_tokens: 55 },
          },
        },
      },
    ];
    const { fullRows } = assertSnapshotEqualsIncremental(`Scenario 2A (turn_context=${withTurnContext})`, lines2A);
    const toolRow = fullRows.find(r => r.content_type === 'tool_use');
    const silentRow = fullRows.find(r => r.content_type === 'thinking');
    assert.equal(toolRow.input_tokens, null, 'aborted Turn 1 tool_call must not receive Turn 2 tokens');
    assert.ok(silentRow, 'Turn 2 silent reasoning row must be emitted');
    assert.equal(silentRow.input_tokens, 900);
    assert.equal(silentRow.output_tokens, 60);
  }

  // Scenario 2B: Real Codex wire order `silent reasoning -> turn_aborted -> billed token_count`
  // attributes post-abort tokens to Turn 2's silent reasoning without overwriting Turn 1!
  const lines2B = [
    { type: 'session_meta', timestamp: '2026-06-22T11:00:00Z', payload: META },
    { type: 'turn_context', timestamp: '2026-06-22T11:00:00.100Z', payload: { cwd: '/proj', model: 'gpt-5-codex' } },
    { type: 'event_msg', timestamp: '2026-06-22T11:00:01Z', payload: { type: 'user_message', message: 'turn 1 normal' } },
    { type: 'event_msg', timestamp: '2026-06-22T11:00:02Z', payload: { type: 'agent_message', message: 'turn 1 answer' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T11:00:03Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 20 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 100, reasoning_output_tokens: 20 },
        },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-22T11:00:04Z', payload: { type: 'user_message', message: 'turn 2 aborted mid-thinking' } },
    { type: 'response_item', timestamp: '2026-06-22T11:00:05Z', payload: { type: 'reasoning', id: 'rs_abort_billed', summary: [], encrypted_content: 'cipher_ab' } },
    { type: 'event_msg', timestamp: '2026-06-22T11:00:06Z', payload: { type: 'turn_aborted' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T11:00:07Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 45, reasoning_output_tokens: 45 },
          total_token_usage: { input_tokens: 2200, cached_input_tokens: 1800, output_tokens: 145, reasoning_output_tokens: 65 },
        },
      },
    },
  ];
  const res2B = assertSnapshotEqualsIncremental('Scenario 2B (turn_aborted before billed token_count)', lines2B);
  const t1Text = res2B.fullRows.find(r => r.text === 'turn 1 answer');
  const t2Silent = res2B.fullRows.find(r => r.content_type === 'thinking');
  assert.deepEqual({ in: t1Text.input_tokens, out: t1Text.output_tokens }, { in: 1000, out: 100 });
  assert.deepEqual({ in: t2Silent.input_tokens, out: t2Silent.output_tokens }, { in: 1200, out: 45 });

  // Scenario 2C: 0-token local model emitting repeated total_token_usage "0:0:0:0:0" clears stepFallbackAnchor
  // on duplicate signature so it does not steal Turn 2's cloud-model silent-reasoning tokens.
  const lines2C = [
    { type: 'session_meta', timestamp: '2026-06-22T12:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-22T12:00:01Z', payload: { type: 'user_message', message: 'local 0-token turn' } },
    { type: 'response_item', timestamp: '2026-06-22T12:00:02Z', payload: { type: 'custom_tool_call', call_id: 'local_1', name: 'exec', input: '{}' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T12:00:03Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
          total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
        },
      },
    },
    { type: 'response_item', timestamp: '2026-06-22T12:00:04Z', payload: { type: 'custom_tool_call', call_id: 'local_2', name: 'exec', input: '{}' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T12:00:05Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
          total_token_usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 0 },
        },
      },
    },
    { type: 'event_msg', timestamp: '2026-06-22T12:00:06Z', payload: { type: 'user_message', message: 'cloud model turn' } },
    { type: 'response_item', timestamp: '2026-06-22T12:00:07Z', payload: { type: 'reasoning', id: 'rs_cloud', summary: [], encrypted_content: 'cipher_cloud' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T12:00:08Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 250, cached_input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 15, total_tokens: 290 },
          total_token_usage: { input_tokens: 250, cached_input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 15, total_tokens: 290 },
        },
      },
    },
  ];
  const res2C = assertSnapshotEqualsIncremental('Scenario 2C (0-token local model -> cloud silent reasoning)', lines2C);
  const toolRows2C = res2C.fullRows.filter(r => r.content_type === 'tool_use');
  const silentRow2C = res2C.fullRows.find(r => r.content_type === 'thinking');
  assert.deepEqual(toolRows2C.map(r => r.input_tokens), [0, null], 'local_2 must remain unbilled rather than stealing cloud tokens');
  assert.deepEqual({ in: silentRow2C.input_tokens, out: silentRow2C.output_tokens }, { in: 250, out: 40 });

  // S3: Authentic pre-tokenStepV1 v4 cursor remains readable in raw() and falls back to snapshot on append
  const root = makeTempDir('obelisk-codex-legacy-v4-cursor-');
  const sessionsDir = join(root, 'sessions', '2026', '06', '22');
  mkdirSync(sessionsDir, { recursive: true });
  const legacyPath = join(sessionsDir, `rollout-2026-06-22T12-00-00-${META.id}.jsonl`);
  writeFileSync(legacyPath, [
    { type: 'session_meta', timestamp: '2026-06-22T12:00:00Z', payload: META },
    { type: 'event_msg', timestamp: '2026-06-22T12:00:01Z', payload: { type: 'user_message', message: 'hello legacy' } },
    { type: 'event_msg', timestamp: '2026-06-22T12:00:02Z', payload: { type: 'agent_message', message: 'legacy reply' } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T12:00:02.500Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 0 },
          total_token_usage: { input_tokens: 20, cached_input_tokens: 10, output_tokens: 5, reasoning_output_tokens: 0 },
        },
      },
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const provider = createCodexProvider({ rootDir: root });
  const legacyUnit = provider.discover({ lastCursor: () => null })[0];
  const modernFirst = drain(provider.parse(legacyUnit, null));
  const cursorParts = modernFirst.ret.split(':');
  const legacyPayload = JSON.parse(Buffer.from(cursorParts[5], 'base64url').toString('utf8'));
  delete legacyPayload.tokenStepV1;
  delete legacyPayload.stepTextAnchor;
  delete legacyPayload.stepFallbackAnchor;
  delete legacyPayload.activeTokenAnchor;
  delete legacyPayload.pendingSilentReasoning;
  delete legacyPayload.lastTotalSignature;
  delete legacyPayload.sawTurnAborted;
  cursorParts[5] = Buffer.from(JSON.stringify(legacyPayload)).toString('base64url');
  const preTokenStepV4Cursor = cursorParts.join(':');

  const legacyReplyMsg = modernFirst.values.find(r => r.kind === 'message' && r.text === 'legacy reply');
  const rawViaLegacyCursor = provider.raw({
    messageUuid: legacyReplyMsg.uuid,
    agentId: null,
    session: { id: `codex:${META.id}`, jsonl_path: legacyPath },
    cursor: preTokenStepV4Cursor,
    cursorForPath: () => preTokenStepV4Cursor,
  });
  assert.equal(rawViaLegacyCursor?.messageText, 'legacy reply', 'pre-tokenStepV1 v4 cursor remains readable in raw()');

  appendFileSync(legacyPath, [
    { type: 'response_item', timestamp: '2026-06-22T12:00:03Z', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'upgraded summary' }] } },
    {
      type: 'event_msg',
      timestamp: '2026-06-22T12:00:04Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 77, cached_input_tokens: 33, output_tokens: 12, reasoning_output_tokens: 9 },
          total_token_usage: { input_tokens: 97, cached_input_tokens: 43, output_tokens: 17, reasoning_output_tokens: 9 },
        },
      },
    },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');

  const upgradeMetrics = createCodexParseMetrics();
  const upgraded = drain(parse(legacyUnit, preTokenStepV4Cursor, upgradeMetrics));
  assert.equal(upgradeMetrics.plan, 'snapshot', 'pre-tokenStepV1 v4 cursor must fall back to full snapshot rather than cooperative/verified append');
  assert.equal(cursorState(upgraded.ret).tokenStepV1, true, 'upgraded cursor carries tokenStepV1: true');
  const upgradedThinking = upgraded.values.find(r => r.kind === 'message' && r.content_type === 'thinking');
  assert.equal(upgradedThinking.text, 'upgraded summary');
  assert.equal(upgradedThinking.cached_tokens, 33);
  assert.equal(upgradedThinking.reasoning_tokens, 9);
});

test('codex parse() hides inherited parent history in forked subagents, ignores foreign session_meta for duration, parses response_item:agent_message, and backfills v6->v7', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { persist } = await import('../packages/core/src/persist.ts');
  const { assembleSessionDetail } = await import('../packages/core/src/session-detail.ts');
  const { assembleUsf, publishedUsf } = await import('../packages/core/src/usf.ts');
  const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');
  const { createProviderIndexPlan, indexProviderPlanStrict, writeProviderIndexMarkers } = await import('../packages/core/src/provider-indexing.ts');
  const { createQueryApi } = await import('../packages/core/src/query.ts');
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

  const root = makeTempDir('obelisk-codex-forked-subagent-');
  const sessionsDir = join(root, 'sessions', '2026', '06', '21');
  mkdirSync(sessionsDir, { recursive: true });
  const parentId = '019f0000-0000-7000-8000-000000000001';
  const childId = '019f0000-0000-7000-8000-000000000002';
  const parentPath = join(sessionsDir, `rollout-2026-06-20T08-45-00-${parentId}.jsonl`);
  const childPath = join(sessionsDir, `rollout-2026-06-21T02-15-43-${childId}.jsonl`);

  const parentLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-20T08:45:00.000Z',
      payload: { id: parentId, timestamp: '2026-06-20T08:45:00.000Z', cwd: '/parent-cwd', cli_version: '0.179.0', git: { branch: 'parent-branch' } },
    },
    { type: 'turn_context', timestamp: '2026-06-20T08:45:01.000Z', payload: { cwd: '/parent-cwd', model: 'gpt-6.3-astra' } },
    {
      type: 'response_item',
      timestamp: '2026-06-20T08:45:02.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Parent original question' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-20T08:45:10.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Parent previous answer' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:19:47.000Z',
      payload: {
        type: 'agent_message',
        id: 'amsg_root_msg',
        author: '/root/family',
        recipient: '/root',
        content: [
          { type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root\nSender: /root/family\nPayload:\n' },
          { type: 'encrypted_content', data: 'cipher_root_msg' },
        ],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:19:48.000Z',
      payload: {
        type: 'agent_message',
        id: 'amsg_root_final',
        author: '/root/family',
        recipient: '/root',
        content: [
          { type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root/family\nSender: /root/family\nPayload:\nChild summary back to root.' },
        ],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:20:00.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Parent final answer.' }] },
    },
  ];

  const childLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-21T02:15:43.000Z',
      payload: {
        id: childId,
        timestamp: '2026-06-21T02:15:43.000Z',
        cwd: '/child-cwd',
        cli_version: '0.179.0',
        git: { branch: 'child-branch' },
        forked_from_id: parentId,
        agent_nickname: 'Galileo',
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
              depth: 1,
              agent_path: '/root/family',
              agent_nickname: 'Galileo',
              agent_role: null,
            },
          },
        },
      },
    },
    // Copied parent session_meta that previously rewound sm.started_at by 17h 30m.
    {
      type: 'session_meta',
      timestamp: '2026-06-21T02:15:43.001Z',
      payload: {
        id: parentId,
        timestamp: '2026-06-20T08:45:00.000Z',
        cwd: '/parent-cwd',
        cli_version: '0.179.0',
        git: { branch: 'parent-branch' },
      },
    },
    { type: 'turn_context', timestamp: '2026-06-21T02:15:43.002Z', payload: { cwd: '/parent-cwd', model: 'gpt-6.3-astra' } },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.003Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Parent original question' }] },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.004Z',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inherited parent thought' }], encrypted_content: 'cipher_inh_1' },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.005Z',
      payload: { type: 'reasoning', summary: [], encrypted_content: 'cipher_inh_silent' },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.006Z',
      payload: { type: 'custom_tool_call', call_id: 'call_inh_1', name: 'exec', input: 'ls' },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.007Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_inh_1', output: 'ok' },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.008Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Parent previous answer' }] },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.009Z',
      payload: {
        type: 'agent_message',
        author: '/root/earlier',
        recipient: '/root',
        content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root/earlier\nSender: /root/earlier\nPayload:\nEarlier child answer.' }],
      },
      metadata: { inherited_user_message: true },
    },
    { type: 'event_msg', timestamp: '2026-06-21T02:15:43.010Z', payload: { type: 'turn_aborted' } },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:43.011Z',
      payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are now a newly spawned child agent. The preceding conversation is inherited parent context.' }] },
    },
    { type: 'turn_context', timestamp: '2026-06-21T02:15:45.000Z', payload: { cwd: '/child-cwd', model: 'gpt-6.3-astra' } },
    // Child own Turn 1
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:15:45.100Z',
      payload: {
        type: 'agent_message',
        id: 'amsg_child_t1',
        author: '/root',
        recipient: '/root/family',
        content: [
          { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/family\nSender: /root\nPayload:\n' },
          { type: 'encrypted_content', data: 'cipher_t1' },
        ],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:16:00.000Z',
      payload: { type: 'custom_tool_call', call_id: 'call_own_1', name: 'exec', input: 'python3 check.py' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:16:01.000Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_own_1', output: 't1 ok' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:17:00.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Child turn 1 answer.' }] },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-21T02:17:00.100Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 120, reasoning_output_tokens: 40 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 120, reasoning_output_tokens: 40 },
        },
      },
    },
    // Child own Turn 2 (with mid-turn MESSAGE)
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:00.000Z',
      payload: {
        type: 'agent_message',
        id: 'amsg_child_t2',
        author: '/root',
        recipient: '/root/family',
        content: [
          { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/family\nSender: /root\nPayload:\n' },
          { type: 'encrypted_content', data: 'cipher_t2' },
        ],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:10.000Z',
      payload: { type: 'custom_tool_call', call_id: 'call_own_2a', name: 'exec', input: 'echo a' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:11.000Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_own_2a', output: 'a' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:20.000Z',
      payload: {
        type: 'agent_message',
        id: 'amsg_child_mid',
        author: '/root',
        recipient: '/root/family',
        content: [
          { type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/family\nSender: /root\nPayload:\n' },
          { type: 'encrypted_content', data: 'cipher_mid' },
        ],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:30.000Z',
      payload: { type: 'custom_tool_call', call_id: 'call_own_2b', name: 'exec', input: 'echo b' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:18:31.000Z',
      payload: { type: 'custom_tool_call_output', call_id: 'call_own_2b', output: 'b' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-21T02:19:46.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Child turn 2 answer.' }] },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-21T02:19:46.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 200, reasoning_output_tokens: 60 },
          total_token_usage: { input_tokens: 2500, cached_input_tokens: 2000, output_tokens: 320, reasoning_output_tokens: 100 },
        },
      },
    },
  ];

  writeFileSync(parentPath, parentLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(childPath, childLines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const provider = createCodexProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  const allRecords = units.flatMap(u => drain(provider.parse(u, null)).values);
  assertHarnessConformance(allRecords);

  // 1. Forked child duration excludes Line 2 parent session_meta (4m 3s = 243,000ms, not 17h 34m).
  const subRec = allRecords.find(r => r.kind === 'subagent' && r.agent_id === `codex:${childId}`);
  assert.equal(subRec?.duration_ms, 243_000, 'forked subagent duration must start at child spawn time, not copied parent session_meta');
  assert.equal(subRec?.total_tokens, 2820);

  // 2. Inherited child records are preserved with visibility='hidden'; child's own records stay visible.
  const childMsgs = allRecords.filter(r => r.kind === 'message' && r.agent_id === `codex:${childId}`);
  const hiddenChild = childMsgs.filter(m => m.visibility === 'hidden');
  const visibleChild = childMsgs.filter(m => m.visibility === 'visible');
  assert.deepEqual(
    hiddenChild.map(m => [m.role, m.content_type, m.harness_kind, m.text?.slice(0, 24) ?? null]),
    [
      ['user', 'text', null, 'Parent original question'],
      ['assistant', 'thinking', null, 'Inherited parent thought'],
      ['assistant', 'tool_use', null, null],
      ['assistant', 'text', null, 'Parent previous answer'],
      ['user', 'text', 'result', 'Message Type: FINAL_ANSW'],
    ],
  );
  assert.deepEqual(
    visibleChild.map(m => [m.role, m.content_type, m.harness_kind, m.is_meta, m.text?.slice(0, 24) ?? null]),
    [
      ['user', 'text', 'task', 1, 'Message Type: NEW_TASK\nT'],
      ['assistant', 'tool_use', null, 0, null],
      ['assistant', 'text', null, 0, 'Child turn 1 answer.'],
      ['user', 'text', 'task', 1, 'Message Type: NEW_TASK\nT'],
      ['assistant', 'tool_use', null, 0, null],
      ['user', 'text', 'notification', 1, 'Message Type: MESSAGE\nTa'],
      ['assistant', 'tool_use', null, 0, null],
      ['assistant', 'text', null, 0, 'Child turn 2 answer.'],
    ],
  );
  // Root agent_message records carry result/notification harness_kind and is_meta=1.
  const rootAgentMsgs = allRecords.filter(r => r.kind === 'message' && r.agent_id === null && r.harness_kind !== null);
  assert.deepEqual(
    rootAgentMsgs.map(m => [m.harness_kind, m.is_meta, m.visibility, m.text?.slice(0, 26)]),
    [
      ['notification', 1, 'visible', 'Message Type: MESSAGE\nTask'],
      ['result', 1, 'visible', 'Message Type: FINAL_ANSWER'],
    ],
  );

  // 3. Local USF retains inherited items as state='hidden' (Raw Records lossless); publishedUsf strips them.
  const [{ session: localUsf }] = assembleUsf(allRecords).sessions;
  const findChildRun = (s) => s.turns.flatMap(t => t.items).find(it => it.type === 'run' && it.run.kind === 'agent' && it.run.id === `codex:${childId}`)?.run;
  const localRun = findChildRun(localUsf);
  assert.equal(localRun.items.filter(it => it.state === 'hidden').length, 5, 'local USF preserves all 5 inherited items as hidden');
  const pubUsf = publishedUsf(localUsf);
  const pubRun = findChildRun(pubUsf);
  assert.equal(pubRun.items.some(it => it.state), false, 'published USF strips inherited hidden items');
  assert.deepEqual(
    pubRun.items.map(it => (it.type === 'system' ? `sys:${it.kind}` : it.type)),
    ['sys:task', 'assistant', 'assistant', 'sys:task', 'assistant', 'sys:event', 'assistant', 'assistant'],
  );

  // 4. Persistence, raw() messageText for agent_message, default search exclusion, and ADR-0007 parity.
  const dbFull = new DatabaseSync(':memory:');
  dbFull.exec(schema);
  for (const u of units) {
    const cur = persist(dbFull, u, provider.parse(u, null));
    dbFull.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(u.key, cur);
  }
  const queryApi = createQueryApi(dbFull, { providerRegistry: createProviderRegistry([provider]) });
  const parentHits = queryApi.search('Parent previous answer');
  assert.equal(parentHits.length, 1, 'inherited hidden copy in subagent must not duplicate search hits');
  assert.equal(parentHits[0].message.uuid, `codex:${parentId}:000004`);
  const newTaskMsg = visibleChild[0];
  const rootTreeCursor = dbFull.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(parentPath).cursor;
  const childCursor = JSON.parse(
    Buffer.from(rootTreeCursor.split(':codex-store-v1:')[0].split(':')[5], 'base64url').toString('utf8'),
  ).treeMembers[childPath];
  const rawAgentMsg = provider.raw({
    messageUuid: newTaskMsg.uuid,
    agentId: `codex:${childId}`,
    session: { id: `codex:${parentId}`, jsonl_path: parentPath },
    cursor: rootTreeCursor,
    cursorForPath: p => dbFull.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(p)?.cursor ?? null,
  });
  assert.match(rawAgentMsg?.messageText ?? '', /^Message Type: NEW_TASK/);

  const parentUnit = units.find(u => u.key === parentPath);
  const directParent = drain(provider.parse(parentUnit, null)).values;
  const dbParentOnly = new DatabaseSync(':memory:');
  dbParentOnly.exec(schema);
  persist(dbParentOnly, parentUnit, provider.parse(parentUnit, null));
  assert.deepEqual(
    assembleSessionDetail(directParent),
    assembleSessionDetail({
      session: dbParentOnly.prepare('SELECT * FROM sessions WHERE id = ?').get(`codex:${parentId}`),
      messages: dbParentOnly.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      toolCalls: dbParentOnly.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      toolResults: dbParentOnly.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      subagents: dbParentOnly.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      workflows: [],
      summaries: [],
    }),
  );

  // 5. Line-by-line incremental append equivalence on the forked child rollout (fast === full).
  const incPath = join(makeTempDir('obelisk-codex-forked-inc-'), `rollout-${childId}.jsonl`);
  writeFileSync(incPath, '');
  const dbInc = new DatabaseSync(':memory:');
  dbInc.exec(schema);
  let incCursor = null;
  const incUnit = { key: incPath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${childId}` };
  for (let i = 0; i < childLines.length; i++) {
    appendFileSync(incPath, JSON.stringify(childLines[i]) + '\n');
    incCursor = persist(dbInc, incUnit, parse(incUnit, incCursor));
  }
  const dbChildFull = new DatabaseSync(':memory:');
  dbChildFull.exec(schema);
  persist(dbChildFull, incUnit, parse(incUnit, null));
  assert.deepEqual(
    dbInc.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
    dbChildFull.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
    'incremental parse() must match full snapshot across inherited prefix and post-boundary agent_message turns',
  );
  assert.equal(dbInc.prepare('SELECT duration_ms FROM subagents WHERE agent_id = ?').get(`codex:${childId}`).duration_ms, 243_000);

  // 6. Backfill from literal __codex_canonical_transcript_v6__ repairs stale visibility, duration_ms, and missing agent_message rows without dropping parent_tool_use_id.
  const dbOld = new DatabaseSync(':memory:');
  dbOld.exec(schema);
  const registry = createProviderRegistry([provider]);
  for (const u of units) {
    const cur = persist(dbOld, u, provider.parse(u, null));
    dbOld.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(u.key, cur);
  }
  dbOld.prepare('UPDATE messages SET visibility = ? WHERE agent_id = ?').run('visible', `codex:${childId}`);
  dbOld.prepare("DELETE FROM messages WHERE harness_kind IN ('task', 'notification', 'result')").run();
  dbOld.prepare('UPDATE subagents SET duration_ms = 63279061, parent_tool_use_id = ? WHERE agent_id = ?').run('call_keep_parent_link', `codex:${childId}`);
  dbOld.prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__codex_canonical_transcript_v6__', 0, 0)").run();

  const plan = createProviderIndexPlan(dbOld, registry);
  assert.ok(plan.items.length > 0, 'v7 marker schedules unchanged v6 rollouts for backfill');
  const planRes = indexProviderPlanStrict({ db: dbOld, plan });
  writeProviderIndexMarkers(dbOld, plan, planRes);

  assert.deepEqual(
    dbOld.prepare('SELECT uuid, visibility, is_meta, harness_kind FROM messages ORDER BY uuid').all(),
    dbFull.prepare('SELECT uuid, visibility, is_meta, harness_kind FROM messages ORDER BY uuid').all(),
  );
  const repairedSub = dbOld.prepare('SELECT duration_ms, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`codex:${childId}`);
  assert.equal(repairedSub.duration_ms, 243_000);
  assert.equal(repairedSub.parent_tool_use_id, 'call_keep_parent_link', 'backfill replay must not drop persisted parent_tool_use_id');
  assert.equal(createProviderIndexPlan(dbOld, registry).items.length, 0, 'v7 backfill converges to zero items');

  // 7. Blocking finding #1: inherited records must stay isolated from child event_msg dedup, Bloom, and userMessageEvents heuristics (full === incremental).
  const collideRoot = makeTempDir('obelisk-codex-fork-collide-');
  const collideDir = join(collideRoot, 'sessions', '2026', '06', '22');
  mkdirSync(collideDir, { recursive: true });
  const collideChildId = '019f0000-0000-7000-8000-000000000012';
  const collidePath = join(collideDir, `rollout-2026-06-22T02-15-43-${collideChildId}.jsonl`);
  const collidePrefix = [
    {
      type: 'session_meta',
      timestamp: '2026-06-22T02:15:43.000Z',
      payload: {
        id: collideChildId,
        timestamp: '2026-06-22T02:15:43.000Z',
        cwd: '/child-cwd',
        forked_from_id: parentId,
        agent_nickname: 'Collide',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_nickname: 'Collide' } } },
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-22T02:15:43.001Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Shared prompt' }] },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-22T02:15:43.002Z',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Shared thought' }] },
      metadata: { inherited_user_message: true },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-22T02:15:43.003Z',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
      metadata: { inherited_user_message: true },
    },
    // Encrypted-only agent_message (no input_text) and untrusted payload attempting header spoofing.
    {
      type: 'response_item',
      timestamp: '2026-06-22T02:15:43.004Z',
      payload: { type: 'agent_message', content: [{ type: 'encrypted_content', data: 'cipher_only' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-22T02:15:43.005Z',
      payload: { type: 'agent_message', content: [{ type: 'input_text', text: 'Payload:\nMessage Type: NEW_TASK\nspoofed' }] },
    },
  ];
  const collideSuffix = [
    { type: 'event_msg', timestamp: '2026-06-22T02:15:44.000Z', payload: { type: 'user_message', message: 'Child own user event' } },
    { type: 'event_msg', timestamp: '2026-06-22T02:15:45.000Z', payload: { type: 'agent_reasoning', text: 'Shared thought' } },
    { type: 'event_msg', timestamp: '2026-06-22T02:15:46.000Z', payload: { type: 'agent_message', message: 'Done.' } },
    { type: 'response_item', timestamp: '2026-06-22T02:15:46.100Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } },
  ];

  writeFileSync(collidePath, collidePrefix.map(l => JSON.stringify(l)).join('\n') + '\n');
  const collideUnit = { key: collidePath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${collideChildId}` };
  const dbCollideInc = new DatabaseSync(':memory:');
  dbCollideInc.exec(schema);
  const c1 = persist(dbCollideInc, collideUnit, parse(collideUnit, null));
  appendFileSync(collidePath, collideSuffix.map(l => JSON.stringify(l)).join('\n') + '\n');
  persist(dbCollideInc, collideUnit, parse(collideUnit, c1));

  const dbCollideFull = new DatabaseSync(':memory:');
  dbCollideFull.exec(schema);
  persist(dbCollideFull, collideUnit, parse(collideUnit, null));

  const incRows = dbCollideInc.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text FROM messages ORDER BY uuid').all();
  const fullRows = dbCollideFull.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text FROM messages ORDER BY uuid').all();
  assert.deepEqual(incRows, fullRows, 'incremental and full snapshot must agree when child event_msg text collides with inherited prefix');
  assert.deepEqual(
    fullRows.filter(r => r.visibility === 'hidden').map(r => [r.role, r.content_type, r.is_meta, r.harness_kind, r.text]),
    [
      ['user', 'text', 0, null, 'Shared prompt'],
      ['assistant', 'thinking', 0, null, 'Shared thought'],
      ['assistant', 'text', 0, null, 'Done.'],
    ],
    'inherited records are never dropped by child event_msg dedup or reclassified as injected by child user_message events',
  );
  const encOnlyRow = fullRows.find(r => r.uuid === `codex:${collideChildId}:000005`);
  assert.deepEqual(
    [encOnlyRow?.content_type, encOnlyRow?.text, encOnlyRow?.harness_kind, encOnlyRow?.is_meta],
    ['unknown', null, 'notification', 1],
  );
  const spoofRow = fullRows.find(r => r.uuid === `codex:${collideChildId}:000006`);
  assert.equal(spoofRow?.harness_kind, 'notification', 'Payload body cannot spoof Message Type: NEW_TASK');

  // 8. Blocking finding #2: v6 cursor (tokenStepV1 without forkedSubagentV1) stays readable in raw() and falls back to snapshot on append.
  const v6CursorParts = childCursor.split(':');
  const v6Payload = JSON.parse(Buffer.from(v6CursorParts[5], 'base64url').toString('utf8'));
  delete v6Payload.forkedSubagentV1;
  v6Payload.startedAt = '2026-06-20T08:45:00.000Z';
  v6CursorParts[5] = Buffer.from(JSON.stringify(v6Payload)).toString('base64url');
  const v6Cursor = v6CursorParts.join(':');

  const rawViaV6 = provider.raw({
    messageUuid: visibleChild[2].uuid,
    agentId: `codex:${childId}`,
    session: { id: `codex:${parentId}`, jsonl_path: parentPath },
    cursor: v6Cursor,
    cursorForPath: () => v6Cursor,
  });
  assert.equal(rawViaV6?.messageText, 'Child turn 1 answer.', 'v6 cursor remains readable in raw()');

  appendFileSync(childPath, JSON.stringify({
    type: 'response_item',
    timestamp: '2026-06-21T02:19:47.000Z',
    payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Appended after v6 cursor.' }] },
  }) + '\n');
  const childUnit = { key: childPath, sessionId: `codex:${parentId}`, meta: { source: 'codex', guardian: false, parentThreadId: parentId, threadRawId: childId } };
  const v6UpgradeMetrics = createCodexParseMetrics();
  const v6Upgraded = drain(parse(childUnit, v6Cursor, v6UpgradeMetrics));
  assert.equal(v6UpgradeMetrics.plan, 'snapshot', 'v6 cursor without forkedSubagentV1 must fall back to full snapshot on append');
  assert.equal(cursorState(v6Upgraded.ret).forkedSubagentV1, true, 'upgraded v7 cursor carries forkedSubagentV1: true');
  const upgradedSub = v6Upgraded.values.find(r => r.kind === 'subagent');
  assert.equal(upgradedSub?.duration_ms, 244_000, 'upgraded snapshot repairs poisoned v6 startedAt instead of preserving 17h duration');
});

test('ADR-0023 dual-format spawn_agent linking (UUID + 0.171+ task_name/agent_path), straddled append cursor, collab_agent_spawn_end dedup, and protectedThreadIds', async () => {
  const { readFileSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { persist } = await import('../packages/core/src/persist.ts');
  const { assembleSessionDetail } = await import('../packages/core/src/session-detail.ts');
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
  const parentId = '019f1000-0000-7000-8000-000000000001';
  const childUuidA = '019f1000-0000-7000-8000-00000000000a';
  const childPathB = '019f1000-0000-7000-8000-00000000000b';
  const childDedupC = '019f1000-0000-7000-8000-00000000000c';
  const childProtectedD = '019f1000-0000-7000-8000-00000000000d';
  const childErrE = '019f1000-0000-7000-8000-00000000000e';
  const childStraddleF = '019f1000-0000-7000-8000-00000000000f';

  // Verify checkpointMeta preserves thread_spawn.agent_path and thread_spawn.depth
  const childCheckpointPath = writeFixture([
    {
      type: 'session_meta',
      timestamp: '2026-06-23T01:00:00.000Z',
      payload: {
        id: childPathB,
        timestamp: '2026-06-23T01:00:00.000Z',
        cwd: '/work/codex-tree',
        agent_nickname: 'task_b',
        agent_role: 'worker',
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: parentId,
              depth: 2,
              agent_path: '/root/coordinator/task_b',
              agent_nickname: 'task_b',
              agent_role: 'worker',
            },
          },
        },
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:01.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'B done.' }] },
    },
  ]);
  const childParsed = drain(parse({ key: childCheckpointPath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${childPathB}` }, null));
  const savedChildState = cursorState(childParsed.ret);
  assert.equal(savedChildState.meta.source.subagent.thread_spawn.agent_path, '/root/coordinator/task_b');
  assert.equal(savedChildState.meta.source.subagent.thread_spawn.depth, 2);

  const prefixLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-23T01:00:00.000Z',
      payload: { id: parentId, timestamp: '2026-06-23T01:00:00.000Z', cwd: '/work/codex-tree', cli_version: '0.179.0' },
    },
    { type: 'event_msg', timestamp: '2026-06-23T01:00:01.000Z', payload: { type: 'user_message', message: 'Spawn helper agents' } },
    // Format A: pre-0.171 direct UUID output
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:02.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_uuid_a',
        name: 'spawn_agent',
        arguments: JSON.stringify({ agent_type: 'explorer', message: 'Inspect module A' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:02.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_uuid_a',
        output: JSON.stringify({ agent_id: childUuidA, nickname: 'Euclid' }),
      },
    },
    // Format B: 0.171+ task_name path output (unique match in spawnDirectory)
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:03.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_path_b',
        name: 'spawn_agent',
        arguments: JSON.stringify({ task_name: 'task_b', agent_type: 'worker', message: 'Implement B' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:03.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_path_b',
        output: JSON.stringify({ task_name: '/root/coordinator/task_b' }),
      },
    },
    // Format B ambiguous duplicate (null in spawnDirectory) -> must remain unlinked
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:04.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_path_ambig',
        name: 'spawn_agent',
        arguments: JSON.stringify({ task_name: 'dup', agent_type: 'worker', message: 'Ambiguous' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:04.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_path_ambig',
        output: JSON.stringify({ task_name: '/root/dup' }),
      },
    },
    // Same call_id present on BOTH function_call(spawn_agent) AND event_msg(collab_agent_spawn_end) -> 1 tool_call row!
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:05.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_both_c',
        name: 'spawn_agent',
        arguments: JSON.stringify({ agent_type: 'reviewer', message: 'Review C' }),
      },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-23T01:00:05.200Z',
      payload: {
        type: 'collab_agent_spawn_end',
        call_id: 'call_both_c',
        new_thread_id: childDedupC,
        new_agent_role: 'reviewer',
        new_agent_nickname: 'Noether',
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:05.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_both_c',
        output: JSON.stringify({ agent_id: childDedupC, nickname: 'Noether' }),
      },
    },
    // Protected thread ID -> tool_call & tool_result emit, subagent link is withheld
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:06.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_prot_d',
        name: 'spawn_agent',
        arguments: JSON.stringify({ agent_type: 'worker', message: 'Protected' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:06.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_prot_d',
        output: JSON.stringify({ agent_id: childProtectedD, nickname: 'Protected' }),
      },
    },
    // Error output -> must not emit subagent link
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:07.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_err_e',
        name: 'spawn_agent',
        arguments: JSON.stringify({ agent_type: 'worker', message: 'Failing spawn' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:07.500Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_err_e',
        is_error: true,
        output: JSON.stringify({ agent_id: childErrE }),
      },
    },
    // Straddled spawn_agent call (output lands in next incremental append!)
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:08.000Z',
      payload: {
        type: 'function_call',
        call_id: 'call_straddle_f',
        name: 'spawn_agent',
        arguments: JSON.stringify({ agent_type: 'explorer', message: 'Straddle F' }),
      },
    },
  ];
  const suffixLines = [
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:09.000Z',
      payload: {
        type: 'function_call_output',
        call_id: 'call_straddle_f',
        output: JSON.stringify({ agent_id: childStraddleF, nickname: 'Pascal' }),
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T01:00:10.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'All helpers dispatched.' }] },
    },
  ];

  const parentPath = writeFixture(prefixLines);
  const spawnDirectory = {
    [`${parentId}\0/root/coordinator/task_b`]: childPathB,
    [`${parentId}\0/root/dup`]: null,
  };
  const unit = {
    key: parentPath,
    sessionId: `codex:${parentId}`,
    meta: {
      source: 'codex',
      threadRawId: parentId,
      parentThreadId: null,
      spawnDirectory,
      protectedThreadIds: new Set([`codex:${childProtectedD}`]),
    },
  };

  const dbInc = new DatabaseSync(':memory:');
  dbInc.exec(schema);
  const c1 = persist(dbInc, unit, parse(unit, null));
  appendFileSync(parentPath, suffixLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const appendMetrics = createCodexParseMetrics();
  persist(dbInc, unit, parse(unit, c1, appendMetrics));
  assert.equal(appendMetrics.plan, 'cooperative-append');

  const fullDrain = drain(parse(unit, null));
  assertHarnessConformance(fullDrain.values);

  // Zero duplicate tool_call IDs in raw stream (ADR-0007 gate)
  const rawToolCallIds = fullDrain.values.filter(r => r.kind === 'tool_call').map(r => r.id);
  assert.equal(rawToolCallIds.length, new Set(rawToolCallIds).size, 'same-call_id function_call + collab_agent_spawn_end must not emit duplicate tool_call IDs');

  const dbFull = new DatabaseSync(':memory:');
  dbFull.exec(schema);
  persist(dbFull, unit, parse(unit, null));

  const expectedSubs = [
    {
      agent_id: `codex:${childUuidA}`,
      session_id: `codex:${parentId}`,
      parent_tool_use_id: `codex:${parentId}:call_uuid_a`,
      agent_type: 'explorer',
      description: 'Euclid',
    },
    {
      agent_id: `codex:${childPathB}`,
      session_id: `codex:${parentId}`,
      parent_tool_use_id: `codex:${parentId}:call_path_b`,
      agent_type: 'worker',
      description: 'task_b',
    },
    {
      agent_id: `codex:${childDedupC}`,
      session_id: `codex:${parentId}`,
      parent_tool_use_id: `codex:${parentId}:call_both_c`,
      agent_type: 'reviewer',
      description: 'Noether',
    },
    {
      agent_id: `codex:${childStraddleF}`,
      session_id: `codex:${parentId}`,
      parent_tool_use_id: `codex:${parentId}:call_straddle_f`,
      agent_type: 'explorer',
      description: 'Pascal',
    },
  ];
  assert.deepEqual(
    dbFull.prepare('SELECT agent_id, session_id, parent_tool_use_id, agent_type, description FROM subagents ORDER BY agent_id').all().map(r => ({ ...r })),
    expectedSubs,
  );
  assert.deepEqual(
    dbInc.prepare('SELECT agent_id, session_id, parent_tool_use_id, agent_type, description FROM subagents ORDER BY agent_id').all().map(r => ({ ...r })),
    expectedSubs,
    'straddled cooperative-append must link spawn_agent output identically to full snapshot',
  );
  assert.deepEqual(
    assembleSessionDetail(fullDrain.values),
    assembleSessionDetail({
      session: dbFull.prepare('SELECT * FROM sessions WHERE id = ?').get(`codex:${parentId}`),
      messages: dbFull.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      toolCalls: dbFull.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      toolResults: dbFull.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      subagents: dbFull.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(`codex:${parentId}`),
      workflows: [],
      summaries: [],
    }),
  );
});

test('ADR-0023 multi-turn subagent task boundaries: send_input and post-turn MESSAGE emit harness_kind=task while mid-turn MESSAGE, preamble, and XML notices do not (full === line-by-line incremental)', async () => {
  const { readFileSync } = await import('node:fs');
  const { DatabaseSync } = await import('node:sqlite');
  const { persist } = await import('../packages/core/src/persist.ts');
  const schema = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
  const parentId = '019f2000-0000-7000-8000-000000000001';
  const childId = '019f2000-0000-7000-8000-000000000002';
  const childLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-23T02:00:00.000Z',
      payload: {
        id: childId,
        timestamp: '2026-06-23T02:00:00.000Z',
        cwd: '/work/sub-turns',
        agent_nickname: 'Gauss',
        agent_role: 'worker',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_path: '/root/gauss', agent_nickname: 'Gauss', agent_role: 'worker' } } },
      },
    },
    // Session-start preamble before initial prompt -> must NOT be classified as send_input task!
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:00.100Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /work/sub-turns' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:00.200Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/work/sub-turns</cwd>\n</environment_context>' }] },
    },
    // Turn 1: initial prompt (user_message event + item) -> tool call -> mid-turn MESSAGE (notification!) -> final_answer + task_complete
    {
      type: 'event_msg',
      timestamp: '2026-06-23T02:00:01.000Z',
      payload: { type: 'user_message', message: 'Initial task: audit auth flow' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:01.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Initial task: audit auth flow' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:02.000Z',
      payload: { type: 'function_call', call_id: 'call_t1', name: 'exec_command', arguments: '{"cmd":"rg auth"}' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:03.000Z',
      payload: {
        type: 'agent_message',
        content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/gauss\nSender: /root\nPayload:\nMid-turn heads-up' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:04.000Z',
      payload: { type: 'function_call_output', call_id: 'call_t1', output: 'src/auth.ts' },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-23T02:00:05.000Z',
      payload: { type: 'agent_message', phase: 'final_answer', message: 'Turn 1 complete.' },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:05.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 1 complete.' }] },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-23T02:00:05.500Z',
      payload: { type: 'task_complete', turn_id: 't1', duration_ms: 4500 },
    },
    // Turn 2: post-turn send_message (Message Type: MESSAGE after settlement -> task!) -> commentary (un-settles!) -> mid-turn MESSAGE (notification!) -> turn_aborted
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:10.000Z',
      payload: {
        type: 'agent_message',
        content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/gauss\nSender: /root\nPayload:\nFollow-up task via send_message' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:11.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking token refresh...' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:12.000Z',
      payload: {
        type: 'agent_message',
        content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/gauss\nSender: /root\nPayload:\nAnother mid-turn note' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:13.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>' }] },
    },
    {
      type: 'event_msg',
      timestamp: '2026-06-23T02:00:13.100Z',
      payload: { type: 'turn_aborted', reason: 'interrupted' },
    },
    // Turn 3: send_input (user-role response_item without user_message event -> task!), plus <subagent_notification> and skill envelope exclusions, ending in final_answer without task_complete
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:20.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Follow-up via send_input: focus only on refresh expiry' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:21.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<subagent_notification>\n{"agent_id":"helper","status":"completed"}\n</subagent_notification>' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:22.000Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Base directory for this skill: /skills/security\nCheck JWT exp.' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:25.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 3 complete via final_answer.' }] },
    },
    // Turn 4: post-final_answer MESSAGE (settled by phase='final_answer' alone -> task!)
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:30.000Z',
      payload: {
        type: 'agent_message',
        content: [{ type: 'input_text', text: 'Message Type: MESSAGE\nTask name: /root/gauss\nSender: /root\nPayload:\nFinal verification request' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T02:00:32.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 4 verified.' }] },
    },
  ];

  const fullPath = writeFixture(childLines);
  const childUnit = { key: fullPath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${childId}` };
  const fullParsed = drain(parse(childUnit, null));
  // Combine with a synthetic root session record to run full USF + harness conformance
  assertHarnessConformance([
    {
      kind: 'session',
      id: `codex:${parentId}`,
      title: 'Parent',
      project: '-work-sub-turns',
      started_at: '2026-06-23T02:00:00.000Z',
      ended_at: '2026-06-23T02:00:32.000Z',
      git_branch: null,
      version: '0.179.0',
      message_count: 1,
      countMode: 'total',
      jsonl_path: fullPath,
      source: 'codex',
    },
    ...fullParsed.values,
  ]);

  const userMsgs = fullParsed.values.filter(r => r.kind === 'message' && r.role === 'user' && r.visibility === 'visible');
  assert.deepEqual(
    userMsgs.map(m => [m.is_meta, m.harness_kind, (m.text ?? '').split('\n')[0]]),
    [
      [1, 'other', '# AGENTS.md instructions for /work/sub-turns'],
      [0, null, 'Initial task: audit auth flow'],
      [1, 'notification', 'Message Type: MESSAGE'],
      [1, 'task', 'Message Type: MESSAGE'],
      [1, 'notification', 'Message Type: MESSAGE'],
      [1, 'other', '<turn_aborted>'],
      [1, 'task', 'Follow-up via send_input: focus only on refresh expiry'],
      [1, 'other', '<subagent_notification>'],
      [1, 'skill', 'Base directory for this skill: /skills/security'],
      [1, 'task', 'Message Type: MESSAGE'],
    ],
  );

  // Line-by-line incremental append equivalence
  const incPath = join(makeTempDir('obelisk-codex-sub-turns-inc-'), `rollout-${childId}.jsonl`);
  writeFileSync(incPath, '');
  const incUnit = { key: incPath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${childId}` };
  const dbInc = new DatabaseSync(':memory:');
  dbInc.exec(schema);
  let cur = null;
  for (const line of childLines) {
    appendFileSync(incPath, JSON.stringify(line) + '\n');
    cur = persist(dbInc, incUnit, parse(incUnit, cur));
  }
  const dbFull = new DatabaseSync(':memory:');
  dbFull.exec(schema);
  persist(dbFull, childUnit, parse(childUnit, null));
  assert.deepEqual(
    dbInc.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text FROM messages ORDER BY uuid').all(),
    dbFull.prepare('SELECT uuid, role, content_type, visibility, is_meta, harness_kind, text FROM messages ORDER BY uuid').all(),
    'line-by-line incremental subagent parse must match full snapshot across send_input and post-turn MESSAGE boundaries',
  );

  // Non-forked 0.171+ subagent without event_msg: user_message (userMessageEvents === false)
  // carrying multiple preamble wrappers (# AGENTS.md + <user_instructions> + <developer_instructions>) before NEW_TASK
  const eventlessChildId = '019f2000-0000-7000-8000-000000000203';
  const eventlessLines = [
    {
      type: 'session_meta',
      timestamp: '2026-06-23T03:00:00.000Z',
      payload: {
        id: eventlessChildId,
        timestamp: '2026-06-23T03:00:00.000Z',
        cwd: '/work/sub-turns',
        agent_nickname: 'Noether',
        agent_role: 'explorer',
        source: { subagent: { thread_spawn: { parent_thread_id: parentId, depth: 1, agent_path: '/root/noether' } } },
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T03:00:00.100Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /work/sub-turns\n\n<INSTRUCTIONS>\nFollow rules.\n</INSTRUCTIONS>' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T03:00:00.200Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>\nKeep answers terse.\n</user_instructions>' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T03:00:00.300Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<developer_instructions>\nSandbox active.\n</developer_instructions>' }] },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T03:00:01.000Z',
      payload: {
        type: 'agent_message',
        content: [{ type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: /root/noether\nSender: /root\nPayload:\nAudit token refresh.' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-06-23T03:00:02.000Z',
      payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Audit done.' }] },
    },
  ];
  const eventlessPath = writeFixture(eventlessLines);
  const eventlessParsed = drain(parse({ key: eventlessPath, sessionId: `codex:${parentId}`, isSubagent: true, agentId: `codex:${eventlessChildId}` }, null));
  const eventlessUsers = eventlessParsed.values.filter(r => r.kind === 'message' && r.role === 'user');
  assert.deepEqual(
    eventlessUsers.map(m => [m.is_meta, m.harness_kind, (m.text ?? '').split('\n')[0]]),
    [
      [1, 'other', '# AGENTS.md instructions for /work/sub-turns'],
      [1, 'other', '<user_instructions>'],
      [1, 'other', '<developer_instructions>'],
      [1, 'task', 'Message Type: NEW_TASK'],
    ],
    'session-start preamble wrappers before NEW_TASK must never be misclassified as harness_kind=task',
  );
});

test('codex v4 compact z: bloom cursors shrink dramatically, decode legacy raw base64url cursors, and reject corrupt/oversized payloads', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META },
    ...Array.from({ length: 30 }, (_, index) => ({
      type: 'event_msg',
      timestamp: `2026-06-10T10:00:${String(index + 1).padStart(2, '0')}Z`,
      payload: { type: index % 2 === 0 ? 'user_message' : 'agent_message', message: `turn ${index}` },
    })),
  ]);
  const first = drain(parse({ key: path, sessionId: '' }, null));
  const state = cursorState(first.ret);
  assert.ok(state.eventMessageBloom.startsWith('z:'), 'sparse event bloom is compressed');
  assert.ok(state.responseMessageBloom.startsWith('z:'), 'empty response bloom is compressed');
  assert.ok(state.eventMessageBloom.length < 2048, `compressed event bloom stayed compact (got ${state.eventMessageBloom.length} bytes)`);
  assert.ok(state.responseMessageBloom.length < 256, `compressed empty response bloom stayed compact (got ${state.responseMessageBloom.length} bytes)`);
  assert.ok(first.ret.length < 6144, `typical 30-message cursor stayed compact (got ${first.ret.length} bytes)`);

  // Backward compatibility: a legacy cursor with raw 32 KiB base64url bloom filters still resumes appends.
  const decodeTestBloom = (raw) => (raw.startsWith('z:')
    ? inflateSync(Buffer.from(raw.slice(2), 'base64url'))
    : Buffer.from(raw, 'base64url'));
  const legacyState = {
    ...state,
    eventMessageBloom: decodeTestBloom(state.eventMessageBloom).toString('base64url'),
    responseMessageBloom: decodeTestBloom(state.responseMessageBloom).toString('base64url'),
  };
  const prefix = first.ret.split(':', 5).join(':');
  const legacyCursor = `${prefix}:${Buffer.from(JSON.stringify(legacyState)).toString('base64url')}`;
  assert.ok(legacyCursor.length > 100_000, 'legacy raw cursor exceeds 100 KB');

  appendFileSync(path, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:01:00Z', payload: { type: 'agent_message', message: 'resumed from legacy' },
  })}\n`);
  const metrics = createCodexParseMetrics();
  const resumed = drain(parse({ key: path, sessionId: '' }, legacyCursor, metrics));
  assert.notEqual(metrics.plan, 'snapshot', 'legacy raw-bloom cursor resumes incrementally without snapshot replay');
  assert.ok(resumed.values.some(r => r.kind === 'message' && r.text === 'resumed from legacy'));
  assert.ok(resumed.ret.length < 6144, 'resumed cursor re-encodes into compact z: form');

  // Corrupt, Adler-32-tampered, trailing-garbage, or oversized (decompression-bomb & empty-stored-block bomb) z: bloom payloads fail closed to snapshot replay.
  const validZlib = deflateSync(Buffer.alloc(32 * 1024));
  const flippedChecksum = Buffer.from(validZlib);
  flippedChecksum[flippedChecksum.length - 1] ^= 0x01;
  const trailingGarbage = Buffer.concat([validZlib, Buffer.from([0x00, 0x01])]);
  const bomb = deflateSync(Buffer.alloc(32 * 1024 + 64));
  // Valid zlib stream padded with RFC-1951 empty stored blocks (00 00 00 ff ff)
  // that still inflates to exact 32 KiB zeros but exceeds raw base64url length.
  const emptyStoredBlock = Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff]);
  const zeroRawDeflate = deflateRawSync(Buffer.alloc(32 * 1024));
  const emptyBlockBombZlib = Buffer.concat([
    validZlib.subarray(0, 2),
    ...Array.from({ length: 7000 }, () => emptyStoredBlock),
    zeroRawDeflate,
    validZlib.subarray(validZlib.length - 4),
  ]);
  assert.equal(inflateSync(emptyBlockBombZlib).length, 32 * 1024, 'fixture is a valid 32 KiB zlib stream');
  assert.ok(`z:${emptyBlockBombZlib.toString('base64url')}`.length >= 43_691, 'fixture exceeds raw base64url bound');
  for (const badBloom of [
    'z:',
    'z:not!base64',
    `z:${Buffer.from('not-deflate').toString('base64url')}`,
    `z:${deflateSync(Buffer.alloc(16)).toString('base64url')}`,
    `z:${flippedChecksum.toString('base64url')}`,
    `z:${trailingGarbage.toString('base64url')}`,
    `z:${bomb.toString('base64url')}`,
    `z:${emptyBlockBombZlib.toString('base64url')}`,
  ]) {
    const badCursor = `${prefix}:${Buffer.from(JSON.stringify({ ...state, eventMessageBloom: badBloom })).toString('base64url')}`;
    const badMetrics = createCodexParseMetrics();
    const fallback = drain(parse({ key: path, sessionId: '' }, badCursor, badMetrics));
    assert.equal(badMetrics.plan, 'snapshot', `bad bloom ${badBloom.slice(0, 12)} must fall back to snapshot`);
    assert.equal(fallback.values[0].kind, 'delete-session');
  }

  // Reusing the empty-bloom fast-path across multiple appends must never alias a shared mutable Buffer.
  const pathA = writeFixture([{ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }]);
  const pathB = writeFixture([{ type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: META }]);
  const initA = drain(parse({ key: pathA, sessionId: '' }, null));
  const initB = drain(parse({ key: pathB, sessionId: '' }, null));
  appendFileSync(pathA, `${JSON.stringify({
    type: 'event_msg', timestamp: '2026-06-10T10:01:00Z', payload: { type: 'agent_message', message: 'only in A' },
  })}\n`);
  const afterA = drain(parse({ key: pathA, sessionId: '' }, initA.ret));
  const afterB = drain(parse({ key: pathB, sessionId: '' }, initB.ret));
  assert.notEqual(cursorState(afterA.ret).eventMessageBloom, cursorState(initB.ret).eventMessageBloom);
  assert.equal(cursorState(afterB.ret).eventMessageBloom, cursorState(initB.ret).eventMessageBloom);
});

test('Codex apply_patch extracts file_path for single-file patches and leaves multi-file patches null', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: 'aaaaaaaa-1111-4222-8333-444444444444', cwd: '/workspace/repo' } },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:01Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-rel', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-old\n+new\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:02Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-abs', name: 'apply_patch',
        input: '*** Begin Patch\n*** Add File: /abs/other.py\n+print(1)\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:03Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-multi', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-1\n+2\n*** Update File: src/b.ts\n@@\n-3\n+4\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:04Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-move', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: src/new.ts\n@@\n-1\n+2\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:05Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-move-only', name: 'apply_patch',
        input: '*** Begin Patch\n*** Move to: src/new.ts\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:05Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-drive-rel-posix', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: C:src\\file.ts\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:05Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-dup-same', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: ./src/same.ts\n@@\n-1\n+2\n*** Update File: src/same.ts\n@@\n-3\n+4\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:05Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-long-multi', name: 'apply_patch',
        input: `*** Begin Patch\n*** Update File: src/first.ts\n@@\n+${'x'.repeat(12000)}\n*** Update File: src/second.ts\n@@\n+y\n*** End Patch\n`,
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:06Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-win-abs', name: 'apply_patch',
        input: '*** Begin Patch\n*** Delete File: D:\\work\\proj\\sub/../old.txt\n*** End Patch\n',
      },
    },
  ]);

  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const calls = Object.fromEntries(
    values.filter(r => r.kind === 'tool_call').map(r => [r.id.split(':').at(-1), r.file_path]),
  );
  assert.deepEqual(calls, {
    'call-rel': '/workspace/repo/src/app.ts',
    'call-abs': '/abs/other.py',
    'call-multi': null,
    'call-move': null,
    'call-move-only': null,
    'call-drive-rel-posix': null,
    'call-dup-same': '/workspace/repo/src/same.ts',
    'call-long-multi': null,
    'call-win-abs': 'D:\\work\\proj\\old.txt',
  });
});

test('Codex apply_patch resolves relative and drive-relative paths against a Windows turn_context cwd', async t => {
  const fixturePath = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: 'bbbbbbbb-1111-4222-8333-444444444444', cwd: 'D:\\work\\proj' } },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:01Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-win-rel', name: 'apply_patch',
        input: '*** Begin Patch\n*** Delete File: sub/old.txt\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:02Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-win-same-drive-rel', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: D:same.txt\n*** End Patch\n',
      },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:03Z',
      payload: {
        type: 'custom_tool_call', call_id: 'call-win-other-drive-rel', name: 'apply_patch',
        input: '*** Begin Patch\n*** Update File: C:other.txt\n*** End Patch\n',
      },
    },
  ]);

  const pathMock = t.mock.module('node:path', {
    defaultExport: nodePath.win32,
    namedExports: namedExportsOf(nodePath.win32),
  });
  const winParsing = await import('../packages/core/src/parsing.ts?win32-apply-patch');
  const parsingMock = t.mock.module(new URL('../packages/core/src/parsing.ts', import.meta.url).href, {
    namedExports: namedExportsOf(winParsing),
  });
  t.after(() => {
    parsingMock.restore();
    pathMock.restore();
  });
  const { parse: winParse } = await import('../packages/core/src/providers/codex.ts?win32-apply-patch');

  const { values } = drain(winParse({ key: fixturePath, sessionId: '' }, null));
  const calls = Object.fromEntries(
    values.filter(r => r.kind === 'tool_call').map(r => [r.id.split(':').at(-1), r.file_path]),
  );
  assert.deepEqual(calls, {
    'call-win-rel': 'D:\\work\\proj\\sub\\old.txt',
    'call-win-same-drive-rel': 'D:\\work\\proj\\same.txt',
    'call-win-other-drive-rel': null,
  });
});

test('Codex view_image extracts local paths and rejects URLs or blank inputs', () => {
  const path = writeFixture([
    { type: 'session_meta', timestamp: '2026-06-10T10:00:00Z', payload: { id: 'cccccccc-1111-4222-8333-444444444444', cwd: '/workspace/repo' } },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:01Z',
      payload: { type: 'function_call', call_id: 'img-rel', name: 'view_image', arguments: JSON.stringify({ path: 'assets/plot.png' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:02Z',
      payload: { type: 'function_call', call_id: 'img-abs', name: 'view_image', arguments: JSON.stringify({ path: '/tmp/./chart.png' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:03Z',
      payload: { type: 'function_call', call_id: 'img-win', name: 'view_image', arguments: JSON.stringify({ path: 'C:/Users/demo/sub/../img.png' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:04Z',
      payload: { type: 'function_call', call_id: 'img-https', name: 'view_image', arguments: JSON.stringify({ path: 'https://example.com/a.png' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:05Z',
      payload: { type: 'function_call', call_id: 'img-http', name: 'view_image', arguments: JSON.stringify({ path: 'http://example.com/a.png' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:06Z',
      payload: { type: 'function_call', call_id: 'img-data', name: 'view_image', arguments: JSON.stringify({ path: 'data:image/png;base64,AAAA' }) },
    },
    {
      type: 'response_item', timestamp: '2026-06-10T10:00:07Z',
      payload: { type: 'function_call', call_id: 'img-blank', name: 'view_image', arguments: JSON.stringify({ path: '   ' }) },
    },
  ]);

  const { values } = drain(parse({ key: path, sessionId: '' }, null));
  const calls = Object.fromEntries(
    values.filter(r => r.kind === 'tool_call').map(r => [r.id.split(':').at(-1), r.file_path]),
  );
  assert.deepEqual(calls, {
    'img-rel': '/workspace/repo/assets/plot.png',
    'img-abs': '/tmp/chart.png',
    'img-win': 'C:\\Users\\demo\\img.png',
    'img-https': null,
    'img-http': null,
    'img-data': null,
    'img-blank': null,
  });
});
