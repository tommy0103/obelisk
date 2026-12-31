// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// 4-layer orthogonal USF v1 assembly, validation, JCS turn hashing, and turn
// payload codec tests (docs/usf-spec.md).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createDeepseekProvider } from '../packages/core/src/providers/deepseek.ts';
import { createOmpProvider } from '../packages/core/src/providers/omp.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import {
  USF_SYSTEM_KINDS,
  assembleUsf,
  isUsfTime,
  publishedUsf,
  validateUsf,
} from '../packages/core/src/usf.ts';
import {
  canonicalizeUsfJson,
  computeUsfTurnId,
  decodeUsfTurnPayload,
  encodeUsfTurnPayload,
} from '../packages/core/src/usf-codec.ts';
import { sha256Hex } from '../packages/core/src/usf-hash.ts';
import { makeTempDir } from './temp-dirs.mjs';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function recordsOf(provider) {
  const records = [];
  for (const unit of provider.discover({ lastCursor: () => null })) {
    for (const record of provider.parse(unit, null)) records.push(record);
  }
  return records;
}

function piRecords(name) {
  const root = makeTempDir('obelisk-usf-pi-');
  mkdirSync(join(root, 'project'));
  copyFileSync(fixture(`pi/${name}.jsonl`), join(root, 'project', 'session.jsonl'));
  return recordsOf(createPiProvider({ rootDir: root }));
}

function ompRecords() {
  const root = makeTempDir('obelisk-usf-omp-');
  mkdirSync(join(root, '--tmp-omp-project--'));
  copyFileSync(
    fixture('omp/--tmp-omp-project--/2026-08-17T06-39-14-459Z_omp-fixture-session.jsonl'),
    join(root, '--tmp-omp-project--', '2026-08-17T06-39-14-459Z_omp-fixture-session.jsonl'),
  );
  return recordsOf(createOmpProvider({ rootDir: root }));
}

function codexRecords() {
  const root = makeTempDir('obelisk-usf-codex-');
  mkdirSync(join(root, 'sessions'));
  copyFileSync(fixture('codex/real-rollout-structural-sanitized.jsonl'), join(root, 'sessions', 'rollout.jsonl'));
  return recordsOf(createCodexProvider({ rootDir: root }));
}

function deepseekRecords() {
  const root = join(makeTempDir('obelisk-usf-deepseek-'), 'sessions');
  cpSync(fixture('deepseek/sessions'), root, { recursive: true });
  return recordsOf(createDeepseekProvider({ rootDir: root }));
}

function* everyRun(run) {
  yield run;
  if (run.kind === 'agent') {
    yield* runsInItems(run.items);
  } else {
    for (const agent of run.agents) yield* everyRun(agent);
  }
}

function* runsInItems(items) {
  for (const item of items) {
    if (item.type === 'run') yield* everyRun(item.run);
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === 'tool_call' && part.runs) {
          for (const run of part.runs) yield* everyRun(run);
        }
      }
    }
  }
}

function* everyItem(items) {
  for (const item of items) {
    yield item;
    if (item.type === 'run') {
      if (item.run.kind === 'agent') yield* everyItem(item.run.items);
      else for (const agent of item.run.agents) yield* everyItem(agent.items);
    }
    if (item.type === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part.type === 'tool_call' && part.runs) {
          for (const run of part.runs) {
            if (run.kind === 'agent') yield* everyItem(run.items);
            else for (const agent of run.agents) yield* everyItem(agent.items);
          }
        }
      }
    }
  }
}

const itemsOf = (session) => session.turns.flatMap((turn) => [...everyItem(turn.items)]);
const toolCallsOf = (session) => itemsOf(session).flatMap((item) => (
  item.type === 'assistant' && Array.isArray(item.content)
    ? item.content.filter((part) => part.type === 'tool_call')
    : []
));
const label = (item) => (item.type === 'system' ? `system/${item.kind}` : item.type);

function recordsWithoutAPlace(records, assembly) {
  const itemIds = new Set();
  const toolIds = new Set();
  const resultIds = new Set();
  const agentIds = new Set();
  const workflowIds = new Set();
  for (const assembled of assembly.sessions) {
    if (assembled.detached) agentIds.add(assembled.session.id);
    for (const id of assembled.joined) itemIds.add(id);
    for (const run of assembled.session.turns.flatMap((t) => [...runsInItems(t.items)])) {
      if (run.kind === 'agent') agentIds.add(run.id);
      else workflowIds.add(run.id);
    }
    for (const item of itemsOf(assembled.session)) {
      itemIds.add(item.id);
      if (item.type === 'tool_result') resultIds.add(item.id);
      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call') {
            toolIds.add(part.id);
            if (part.result) resultIds.add(part.id);
          }
        }
      }
    }
  }
  const callsOf = new Map();
  const resultsOf = new Map();
  for (const record of records) {
    if (record.kind === 'tool_call') callsOf.set(record.message_uuid, [...(callsOf.get(record.message_uuid) ?? []), record.id]);
    if (record.kind === 'tool_result') resultsOf.set(record.message_uuid, [...(resultsOf.get(record.message_uuid) ?? []), record.tool_use_id]);
  }
  const missing = [];
  for (const record of records) {
    if (record.kind === 'message') {
      if (itemIds.has(record.uuid)) continue;
      const calls = callsOf.get(record.uuid);
      const carried = resultsOf.get(record.uuid) ?? [];
      if (calls && calls.every((id) => toolIds.has(id))) continue;
      if (record.content_type === 'tool_result' && carried.every((id) => resultIds.has(id))) continue;
      missing.push(`message ${record.uuid}`);
    } else if (record.kind === 'tool_call') {
      if (!toolIds.has(record.id)) missing.push(`tool_call ${record.id}`);
    } else if (record.kind === 'tool_result') {
      if (!resultIds.has(record.tool_use_id)) missing.push(`tool_result ${record.tool_use_id}`);
    } else if (record.kind === 'summary') {
      if (!itemIds.has(record.id)) missing.push(`summary ${record.id}`);
    } else if (record.kind === 'subagent') {
      if (!agentIds.has(record.agent_id)) missing.push(`subagent ${record.agent_id}`);
    } else if (record.kind === 'workflow') {
      if (!workflowIds.has(record.run_id)) missing.push(`workflow ${record.run_id}`);
    }
  }
  return missing;
}

function tokensOf(records) {
  const seen = new Set();
  let total = 0;
  for (const record of records) {
    if (record.kind !== 'message' && record.kind !== 'summary') continue;
    const key = record.kind === 'message' ? record.uuid : `summary:${record.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    total += (record.input_tokens ?? 0) + (record.output_tokens ?? 0);
  }
  return total;
}

for (const [name, load] of [
  ['codex', codexRecords],
  ['deepseek', deepseekRecords],
  ['omp', ompRecords],
  ['pi (tool call)', () => piRecords('tool-session')],
  ['pi (image part and failed model call)', () => piRecords('real-model-session')],
  ['pi (superseded branch)', () => piRecords('harness-source')],
  ['pi (checkpoint fork)', () => piRecords('harness-checkpoint-fork')],
]) {
  test(`${name}: every record of the provider's stream has a place in the USF, and the USF conforms`, () => {
    const records = load();
    assert.ok(records.some((record) => record.kind === 'message'), 'the fixture yields messages');
    const assembly = assembleUsf(records);
    assert.ok(assembly.sessions.length > 0);
    assert.deepEqual(
      Object.keys(assembly.notCarried).filter((k) => k !== 'delete-session'),
      [],
    );

    assert.deepEqual(recordsWithoutAPlace(records, assembly), []);
    let tokens = 0;
    for (const { session } of assembly.sessions) {
      assert.deepEqual(validateUsf(session, { verifyTurnIds: true }), [], `${session.id} in local form`);
      const pub = publishedUsf(session);
      assert.deepEqual(validateUsf(pub, { profile: 'published', verifyTurnIds: true }), [], `${session.id} in published form`);
      for (const item of itemsOf(session)) {
        if ('usage' in item && item.usage) tokens += (item.usage.input ?? 0) + (item.usage.output ?? 0);
      }
    }
    assert.equal(tokens, tokensOf(records), 'usage is neither lost nor counted twice');
  });
}

test('USF_SYSTEM_KINDS is strictly the 5 orthogonal system categories', () => {
  assert.deepEqual(USF_SYSTEM_KINDS, ['task', 'context', 'command', 'event', 'error']);
});

test('pi: tool result carrier has no item of its own and ok result omits error flag', () => {
  const [{ session }] = assembleUsf(piRecords('tool-session')).sessions;
  const tools = toolCallsOf(session);
  assert.ok(tools.length > 0);
  assert.equal('error' in tools[0].result, false);
  assert.ok(tools[0].result.content.length > 0);
  assert.equal(itemsOf(session).filter((item) => item.type === 'system').length, 0);
});

test('pi: multipart submission joins into one user item and failed model call becomes system/error', () => {
  const [{ session, stats }] = assembleUsf(piRecords('real-model-session')).sessions;
  assert.equal(stats.partsJoined, 1);
  assert.equal(session.turns.length, 2);
  const first = session.turns[0].items[0];
  assert.equal(first.type, 'user');
  assert.equal(Array.isArray(first.content) && first.content.length, 2);

  const failed = itemsOf(session).filter((item) => item.type === 'system' && item.kind === 'error');
  assert.equal(failed.length, 1);
});

test('pi: superseded items carry local state and are stripped on publish; branched trees emit sparse parent and collapse on publish', () => {
  const [{ session, workspace }] = assembleUsf(piRecords('harness-source')).sessions;
  assert.ok(workspace?.cwd, 'root cwd is extracted to outer workspace');
  assert.ok(itemsOf(session).every((item) => !('cwd' in item)), 'unchanged cwd is omitted inside pure UsfSession');
  assert.ok(itemsOf(session).some((item) => item.state === 'inactive'));

  const published = publishedUsf(session);
  assert.ok(itemsOf(published).every((item) => !('state' in item)));
  assert.ok(published.turns.every((turn) => turn.id.startsWith('pt1_')));

  // Explicit fork: u1 -> a1_bad (inactive), and a1_good branches from u1 -> u2 -> a2.
  const forked = only([
    session.turns ? { kind: 'session', id: 'fork-s', title: null, project: null, started_at: null, ended_at: null, git_branch: null, version: null, message_count: 0, countMode: 'total', jsonl_path: '/tmp/f.jsonl', source: 'pi' } : null,
    { kind: 'message', uuid: 'u1', session_id: 'fork-s', type: 'user', parent_uuid: null, timestamp: '2026-06-10T10:00:01.000Z', role: 'user', text: 'hi', content_type: 'text', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: null, skill: null, source: 'pi' },
    { kind: 'message', uuid: 'a1-bad', session_id: 'fork-s', type: 'assistant', parent_uuid: 'u1', timestamp: '2026-06-10T10:00:02.000Z', role: 'assistant', text: 'wrong', content_type: 'text', is_meta: 0, visibility: 'inactive', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: null, skill: null, source: 'pi' },
    { kind: 'message', uuid: 'a1-good', session_id: 'fork-s', type: 'assistant', parent_uuid: 'u1', timestamp: '2026-06-10T10:00:03.000Z', role: 'assistant', text: 'right', content_type: 'text', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: null, skill: null, source: 'pi' },
    { kind: 'message', uuid: 'u2', session_id: 'fork-s', type: 'user', parent_uuid: 'a1-good', timestamp: '2026-06-10T10:00:04.000Z', role: 'user', text: 'thanks', content_type: 'text', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: null, skill: null, source: 'pi' },
  ].filter(Boolean)).session;
  assert.equal(forked.turns[0].items[0].parent, undefined);
  assert.equal(forked.turns[0].items[1].parent, undefined); // a1-bad linearly follows u1
  assert.equal(forked.turns[0].items[2].parent, 'u1');      // a1-good branches back to u1 across a1-bad!
  assert.equal(forked.turns[1].items[0].parent, undefined); // u2 linearly follows a1-good

  const pubForked = publishedUsf(forked);
  assert.deepEqual(itemsOf(pubForked).map((it) => it.id), ['u1', 'a1-good', 'u2']);
  assert.ok(itemsOf(pubForked).every((it) => it.parent === undefined), 'active published branch collapses back to linear');
});

test('deepseek: unlinked subagent becomes a standalone run item with kind=agent', () => {
  const assembly = assembleUsf(deepseekRecords());
  const parent = assembly.sessions.find(({ session }) => session.id.includes('v3-seeded-parent'));
  assert.equal(parent.stats.runsWithoutCall, 1);
  const runItem = itemsOf(parent.session).find((item) => item.type === 'run');
  assert.equal(runItem.run.kind, 'agent');
  assert.deepEqual(runItem.run.items.map(label), ['system/task', 'assistant']);
});

// ---- Canonical record rules ----

const SESSION = 'usf-rules';
const at = (seconds) => `2026-06-10T10:00:${String(seconds).padStart(2, '0')}.000Z`;
const session = (extra = {}) => ({
  kind: 'session', id: SESSION, title: 'Rules', project: 'quiet-zero',
  started_at: null, ended_at: null, git_branch: 'main', version: '1.2.3', message_count: 0,
  countMode: 'total', jsonl_path: '/tmp/rules.jsonl', source: 'test', ...extra,
});
const message = (uuid, role, text, seconds, extra = {}) => ({
  kind: 'message', uuid, session_id: SESSION, type: role, parent_uuid: null, timestamp: at(seconds), role, text,
  content_type: 'text', is_meta: 0, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null,
  input_tokens: null, output_tokens: null, cwd: null, skill: null, source: 'test', ...extra,
});
const call = (id, messageUuid, extra = {}) => ({
  kind: 'tool_call', id, message_uuid: messageUuid, session_id: SESSION, name: 'Read', presentation: 'default',
  input_json: '{"file_path":"/a.ts"}', file_path: '/a.ts', ...extra,
});
const result = (callId, messageUuid, content = 'done', extra = {}) => ({
  kind: 'tool_result', tool_use_id: callId, message_uuid: messageUuid, session_id: SESSION, content,
  file_path: null, is_error: 0, ...extra,
});
const only = (records) => {
  const assembly = assembleUsf(records);
  assert.equal(assembly.sessions.length, 1);
  return assembly.sessions[0];
};

test('UsfSession stays a pure 6-field trajectory while workspace and source_ref live outside', () => {
  const { session: usf, workspace, source_ref } = only([
    session({ title: null }),
    message('note', 'user', 'context the harness put in', 1, { is_meta: 1, harness_kind: 'reminder', cwd: '/work/repo' }),
    message('ask-1', 'user', 'first', 2, { cwd: '/work/repo' }),
    message('answer-1', 'assistant', 'one', 3, { cwd: '/work/repo/sub' }),
    message('ask-2', 'user', 'second', 4, { cwd: '/work/repo/sub' }),
    message('answer-2', 'assistant', 'two', 5, { cwd: '/work/repo/sub' }),
  ]);
  assert.deepEqual(Object.keys(usf).sort(), ['harness', 'id', 'turns', 'usf']);
  assert.equal('title' in usf, false, 'absent title is omitted rather than null');
  assert.deepEqual(workspace, { project: 'quiet-zero', cwd: '/work/repo', branch: 'main' });
  assert.equal(source_ref, '/tmp/rules.jsonl');
  assert.deepEqual(usf.turns.map((t) => t.items.map(label)), [
    ['system/context', 'user', 'assistant'],
    ['user', 'assistant'],
  ]);
  // Sparse cwd: omitted on items matching workspace.cwd, emitted once when switching to /work/repo/sub.
  assert.equal(usf.turns[0].items[0].cwd, undefined);
  assert.equal(usf.turns[0].items[1].cwd, undefined);
  assert.equal(usf.turns[0].items[2].cwd, '/work/repo/sub');
  assert.equal(usf.turns[1].items[0].cwd, undefined);

  const pub = publishedUsf(usf);
  assert.equal(pub.turns[0].items[2].cwd, undefined, 'published form strips local cwd');
});

test('one assistant generation groups text, parallel tool calls, and usage once; malformed tool JSON sets raw=true', () => {
  const { session: usf } = only([
    session(),
    message('ask', 'user', 'read two files', 1),
    message('calls', 'assistant', 'checking files', 2, { model: 'm-1', input_tokens: 10, output_tokens: 4 }),
    call('call-1', 'calls', { presentation: 'skill' }),
    call('call-2', 'calls', { input_json: '{"unterminated": 0.75', file_path: '/b.ts' }),
    message('back', 'user', null, 3, { content_type: 'tool_result' }),
    result('call-1', 'back', 'a'),
    result('call-2', 'back', 'b', { is_error: 1 }),
  ]);
  const items = usf.turns[0].items;
  assert.deepEqual(items.map(label), ['user', 'assistant']);
  const assistant = items[1];
  assert.equal(assistant.id, 'calls');
  assert.equal(assistant.model, 'm-1');
  assert.deepEqual(assistant.usage, { input: 10, output: 4 });
  assert.deepEqual(assistant.content, [
    { type: 'text', text: 'checking files' },
    {
      type: 'tool_call',
      id: 'call-1',
      name: 'Read',
      input: { file_path: '/a.ts' },
      file: '/a.ts',
      skill: true,
      result: { at: at(3), content: 'a' },
    },
    {
      type: 'tool_call',
      id: 'call-2',
      name: 'Read',
      input: '{"unterminated": 0.75',
      raw: true,
      file: '/b.ts',
      result: { at: at(3), content: 'b', error: true },
    },
  ]);
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('tool result timestamps are independent of the carrier message and omitted when unknown', () => {
  const { session: usf } = only([
    session(),
    message('ask', 'user', 'run', 1),
    message('calls', 'assistant', null, 2, { content_type: 'tool_use' }),
    call('call-known', 'calls'),
    call('call-unknown', 'calls'),
    message('back', 'user', null, 3, { content_type: 'tool_result' }),
    result('call-known', 'back', 'done', { timestamp: at(5) }),
    result('call-unknown', 'back', 'unknown', { timestamp: null }),
    result('orphan', '', 'left over', { timestamp: at(4), is_error: 1 }),
  ]);
  const assistant = usf.turns[0].items[1];
  assert.deepEqual(assistant.content[0].result, { at: at(5), content: 'done' });
  assert.deepEqual(assistant.content[1].result, { content: 'unknown' });
  assert.deepEqual(usf.turns[0].items.at(-1), {
    type: 'tool_result',
    id: 'orphan',
    at: at(4),
    error: true,
    content: 'left over',
  });
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('shared call_id and antecedent :think/:thinking records fold into one UsfAssistantItem with max-converged usage', () => {
  const { session: usf } = only([
    session(),
    message('ask', 'user', 'think and run', 1, { parent_uuid: null }),
    // ZCode/Devin antecedent thinking pointing forward to main response:
    message('resp-1:think0', 'assistant', 'first thought', 2, { content_type: 'thinking', parent_uuid: 'resp-1' }),
    message('resp-1', 'assistant', 'first reply', 2, { parent_uuid: 'ask', input_tokens: 20, output_tokens: 5 }),
    // Multi-record call_id group (e.g. streaming blocks sharing API response id):
    message('b1', 'assistant', 'second thought', 3, { content_type: 'thinking', call_id: 'api_msg_2', parent_uuid: 'resp-1', input_tokens: 30, output_tokens: 2 }),
    message('b2', 'assistant', 'second reply', 3, { call_id: 'api_msg_2', parent_uuid: 'b1', input_tokens: 30, output_tokens: 12 }),
    message('b3', 'assistant', null, 3, { content_type: 'tool_use', call_id: 'api_msg_2', parent_uuid: 'b2', input_tokens: 30, output_tokens: 18 }),
    call('tc-2', 'b3', { input_json: '{"temperature":0.7,"threshold":1.25}' }),
    message('u-res', 'user', null, 4, { content_type: 'tool_result', parent_uuid: 'b3' }),
    result('tc-2', 'u-res', 'ok'),
    message('final', 'assistant', 'all set', 5, { parent_uuid: 'u-res' }),
  ]);

  const items = usf.turns[0].items;
  assert.deepEqual(items.map((item) => item.id), ['ask', 'resp-1', 'b2', 'final']);
  assert.ok(items.every((item) => item.parent === undefined), 'collapsed carriers and thinking blocks keep linear chain sparse');
  assert.deepEqual(items[1].content, [
    { type: 'reasoning', text: 'first thought' },
    { type: 'text', text: 'first reply' },
  ]);
  assert.deepEqual(items[2].usage, { input: 30, output: 18 }, 'streaming call_id usage converges by max without 3x inflation');
  assert.deepEqual(items[2].content[0], { type: 'reasoning', text: 'second thought' });
  assert.deepEqual(items[2].content[1], { type: 'text', text: 'second reply' });
  assert.deepEqual(items[2].content[2].input, { temperature: 0.7, threshold: 1.25 }, 'finite floats validate cleanly in tool input');
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('parallel subagents and workflows attach under tool_call.runs, and turn duration lands on turn.duration_ms', () => {
  const records = [
    session(),
    message('ask', 'user', 'fan out', 1),
    message('spawn', 'assistant', null, 2, { content_type: 'tool_use' }),
    call('call-parallel', 'spawn', { name: 'Agent', input_json: '{}', file_path: null }),
    { kind: 'subagent', agent_id: 'sa-1', session_id: SESSION, parent_tool_use_id: 'call-parallel', agent_type: 'research', description: 'check A', duration_ms: 500, total_tokens: 120 },
    { kind: 'subagent', agent_id: 'sa-2', session_id: SESSION, parent_tool_use_id: 'call-parallel', agent_type: 'research', description: 'check B' },
    { kind: 'workflow', run_id: 'wf-1', session_id: SESSION, parent_tool_use_id: 'call-parallel', task_id: 't-1', script: 'parallel()', result_json: '{"score":0.95}', timestamp: at(3), agent_count: 1, duration_ms: 900, total_tokens: 400, status: 'completed', workflow_name: 'review-flow' },
    { kind: 'workflow_agent', agent_id: 'wfa-1', run_id: 'wf-1', session_id: SESSION, agent_type: 'reviewer', label: 'Reviewer', description: 'code review', phase: 'Phase 1', model: 'm-pro', state: 'done', duration_ms: 800, tokens: 350, tool_calls: 3 },
    message('sa1-task', 'user', 'inspect A', 3, { agent_id: 'sa-1', is_sidechain: 1 }),
    message('sa2-task', 'user', 'inspect B', 3, { agent_id: 'sa-2', is_sidechain: 1 }),
    message('wfa-task', 'user', 'review diff', 4, { agent_id: 'wfa-1', is_sidechain: 1 }),
    message('done', 'assistant', 'merged findings', 6),
    { kind: 'message-turn-duration', uuid: 'done', turn_duration_ms: 5200 },
  ];

  const assembly = assembleUsf(records);
  assert.deepEqual(assembly.notCarried, {}, 'workflows, workflow_agents, and message-turn-duration are all carried');
  const usf = assembly.sessions[0].session;
  assert.equal(usf.turns[0].duration_ms, 5200);
  const runs = usf.turns[0].items[1].content[0].runs;
  assert.equal(runs.length, 3);
  assert.equal(runs[0].kind, 'agent');
  assert.equal(runs[0].id, 'sa-1');
  assert.equal(runs[1].kind, 'agent');
  assert.equal(runs[1].id, 'sa-2');
  assert.equal(runs[2].kind, 'workflow');
  assert.deepEqual(runs[2], {
    kind: 'workflow',
    id: 'wf-1',
    at: at(3),
    name: 'review-flow',
    task_id: 't-1',
    script: 'parallel()',
    result: { score: 0.95 },
    status: 'completed',
    duration_ms: 900,
    tokens: 400,
    agents: [{
      kind: 'agent',
      id: 'wfa-1',
      name: 'reviewer',
      label: 'Reviewer',
      description: 'code review',
      phase: 'Phase 1',
      model: 'm-pro',
      status: 'done',
      duration_ms: 800,
      tokens: 350,
      tool_calls: 3,
      items: [{
        type: 'system',
        id: 'wfa-task',
        at: at(4),
        kind: 'task',
        content: 'review diff',
      }],
    }],
  });
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('summaries, orphan tool results, system framing, and Kiro/MiniMax result messages map orthogonally', () => {
  const { session: usf, stats } = only([
    session(),
    message('ask', 'user', 'go on', 1),
    message('notice', 'assistant', 'model a -> b', 2, { is_meta: 1, model: 'b', input_tokens: 0, output_tokens: 0 }),
    message('skill-doc', 'user', '# Skill', 3, { is_meta: 1, harness_kind: 'skill', skill: 'review' }),
    message('bg-settle', 'user', 'task settled', 4, { harness_kind: 'result' }),
    message('failed', 'assistant', '404 not found', 5, { content_type: 'error', harness_kind: 'error' }),
    { kind: 'summary', id: 'sum-1', session_id: SESSION, timestamp: at(6), source: 'pi:branch_summary', content: 'branch recap', input_tokens: 300, output_tokens: 20 },
    message('back', 'user', null, 7, { content_type: 'tool_result' }),
    result('call-gone', 'back', 'left over', { is_error: 1, file_path: '/lost.ts' }),
  ]);
  assert.equal(stats.resultsWithoutCall, 1);
  assert.deepEqual(usf.turns[0].items.slice(1), [
    { type: 'system', id: 'notice', at: at(2), kind: 'event', meta: true, model: 'b', usage: { input: 0, output: 0 }, content: 'model a -> b' },
    { type: 'system', id: 'skill-doc', at: at(3), kind: 'context', meta: true, skill: 'review', content: '# Skill' },
    { type: 'system', id: 'bg-settle', at: at(4), kind: 'event', content: 'task settled' },
    { type: 'system', id: 'failed', at: at(5), kind: 'error', content: '404 not found' },
    { type: 'summary', id: 'sum-1', at: at(6), kind: 'pi:branch_summary', usage: { input: 300, output: 20 }, content: 'branch recap' },
    { type: 'tool_result', id: 'call-gone', at: at(7), error: true, file: '/lost.ts', content: 'left over' },
  ]);
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('agent-started sessions have system/task items rather than user submissions and reject user items', () => {
  const records = [
    message('task-1', 'user', 'look into the failing test', 1),
    message('answer-1', 'assistant', 'found it', 2),
    message('task-2', 'user', 'now fix it', 3),
    message('answer-2', 'assistant', 'fixed', 4),
  ];
  const { session: byAgent } = only([session({ started_by: 'agent' }), ...records]);
  assert.equal(byAgent.started_by, 'agent');
  assert.deepEqual(byAgent.turns.map((t) => t.items.map(label)), [
    ['system/task', 'assistant', 'system/task', 'assistant'],
  ]);
  assert.deepEqual(validateUsf(byAgent, { verifyTurnIds: true }), []);

  const { session: byPerson } = only([session({ started_by: null }), ...records]);
  assert.equal('started_by' in byPerson, false);
  assert.ok(validateUsf({ ...byPerson, started_by: 'agent' }).some((p) => /user item/.test(p)));
});

test('orphan tool calls without an owning message and timeless records omit at instead of writing null', () => {
  const { session: usf, stats } = only([
    session(),
    message('ask', 'user', 'when', 1, { timestamp: 'not-a-date' }),
    call('orphan-call', 'missing-msg'),
    result('orphan-call', 'missing-msg', 'kept'),
    message('answer', 'assistant', 'then', 2, { timestamp: '2026-06-10T18:00:00+08:00' }),
  ]);
  assert.equal(stats.notATime, 1);
  assert.equal(isUsfTime('2026-06-10'), false);
  assert.deepEqual(usf.turns[0].items.map((item) => item.id), ['ask', 'orphan-call', 'answer']);
  assert.equal('at' in usf.turns[0].items[0], false);
  assert.equal('at' in usf.turns[0].items[1], false);
  assert.equal(usf.turns[0].items[2].at, '2026-06-10T18:00:00+08:00');
  assert.deepEqual(validateUsf(usf, { verifyTurnIds: true }), []);
});

test('usf-codec: RFC 8785 JCS canonicalization, deterministic lt1_/pt1_ turn hashes, and deflate/zstd payload round-trip', () => {
  assert.equal(
    canonicalizeUsfJson({ b: 1, a: -0, c: undefined, nested: { z: 'hi\n', a: [true, false, null, 0.5] } }),
    '{"a":0,"b":1,"nested":{"a":[true,false,null,0.5],"z":"hi\\n"}}',
  );

  const { session: usf } = only([
    session(),
    message('u1', 'user', 'hello', 1),
    message('a1', 'assistant', 'world', 2),
  ]);
  const turn = usf.turns[0];
  assert.match(turn.id, /^lt1_[0-9a-f]{64}$/);
  assert.equal(turn.id, computeUsfTurnId({ items: turn.items }, 'local'));
  assert.notEqual(computeUsfTurnId({ items: turn.items }, 'local'), computeUsfTurnId({ items: turn.items }, 'published'));

  const deflated = encodeUsfTurnPayload(turn, 'deflate');
  assert.deepEqual(decodeUsfTurnPayload(deflated, 'deflate'), turn);

  if (typeof zlib.zstdCompressSync === 'function') {
    const zstdCompressed = encodeUsfTurnPayload(turn, 'zstd');
    assert.deepEqual(decodeUsfTurnPayload(zstdCompressed, 'zstd'), turn);
  } else {
    assert.throws(() => encodeUsfTurnPayload(turn, 'zstd'), /Native zstd compression requires Node\.js/);
  }
});

test('turn IDs and sha256Hex match node:crypto across UTF-8 and block boundaries', () => {
  const opensslHex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

  // Exercise every padding offset, plus individual strings larger than a batch.
  const texts = [];
  for (let pad = 0; pad < 72; pad++) {
    texts.push(`${'x'.repeat(pad)}中é😀𝄞"\\\n\u0000`);
  }
  texts.push('😀中a'.repeat(30_000));
  texts.push('𝄞'.repeat(60_000));

  for (const text of texts) {
    assert.equal(sha256Hex(text), opensslHex(text));
    const userItem = { type: 'user', id: 'u', content: text };
    const expectedBody = `{"items":[{"content":${JSON.stringify(text)},"id":"u","type":"user"}]}`;
    assert.equal(canonicalizeUsfJson({ items: [userItem] }), expectedBody);
    assert.equal(computeUsfTurnId({ items: [userItem] }), `lt1_${opensslHex(expectedBody)}`);
    assert.equal(computeUsfTurnId({ items: [userItem] }, 'published'), `pt1_${opensslHex(expectedBody)}`);
    const withDuration = { duration_ms: -0, items: [userItem] };
    const expectedDurationBody = `{"duration_ms":0,"items":[{"content":${JSON.stringify(text)},"id":"u","type":"user"}]}`;
    assert.equal(computeUsfTurnId(withDuration), `lt1_${opensslHex(expectedDurationBody)}`);
  }
});

test('turn IDs stream deep nested runs and large item arrays to the exact RFC 8785 digest', () => {
  const opensslHex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

  // Closed-form canonical string for a uniform chain of `run` items (keys sorted by JCS).
  const depth = 20;
  const leaf = { type: 'assistant', id: 'leaf', content: 'done-中😀' };
  const leafJcs = '{"content":"done-中😀","id":"leaf","type":"assistant"}';
  const runItemPrefix = '{"id":"r","run":{"id":"a","items":[';
  const runItemSuffix = '],"kind":"agent"},"type":"run"}';
  let deepItem = leaf;
  for (let i = 0; i < depth; i++) {
    deepItem = { type: 'run', id: 'r', run: { kind: 'agent', id: 'a', items: [deepItem] } };
  }
  const deepBody = `{"items":[${runItemPrefix.repeat(depth)}${leafJcs}${runItemSuffix.repeat(depth)}]}`;
  assert.equal(canonicalizeUsfJson({ items: [deepItem] }), deepBody);
  assert.equal(computeUsfTurnId({ items: [deepItem] }), `lt1_${opensslHex(deepBody)}`);
  assert.equal(computeUsfTurnId({ items: [deepItem] }, 'published'), `pt1_${opensslHex(deepBody)}`);

  // The expected text uses hand-ordered keys, independent of the JCS implementation.
  const items = [];
  const memberJcs = [];
  for (let i = 0; i < 4_000; i++) {
    const content = `step ${i} 中😀 ${i % 13 === 0 ? '"\\\n' : ''}${'é'.repeat(i % 17)}`;
    items.push({ id: `m${i}`, type: 'assistant', content });
    memberJcs.push(`{"content":${JSON.stringify(content)},"id":"m${i}","type":"assistant"}`);
  }
  const wideBody = `{"duration_ms":1234,"items":[${memberJcs.join(',')}]}`;
  const wideTurn = { items, duration_ms: 1234 };
  assert.equal(computeUsfTurnId(wideTurn, 'local'), `lt1_${opensslHex(wideBody)}`);
  assert.equal(computeUsfTurnId(wideTurn, 'published'), `pt1_${opensslHex(wideBody)}`);
});

test('JCS streaming preserves rejection semantics, omitted undefined members, and shared references', () => {
  const cyclic = { type: 'user', id: 'c' };
  cyclic.self = cyclic;
  const shared = { note: 'shared-中' };
  const cases = [
    [{ items: [{ type: 'user', id: 'u', content: [NaN] }] }, /Non-finite number/],
    [{ items: [{ type: 'user', id: 'u', content: [Infinity] }] }, /Non-finite number/],
    [{ items: [{ type: 'user', id: 'u', content: ['\uD800'] }] }, /lone UTF-16 surrogate/],
    [{ items: [{ type: 'user', id: 'u', ['\uDFFF']: 1 }] }, /Object key containing a lone UTF-16 surrogate/],
    [{ items: [{ type: 'user', id: 'u', content: [undefined] }] }, /Array element at index 0 is not a JSON value/],
    [{ items: [{ type: 'user', id: 'u', content: new Array(2) }] }, /Array element at index 0 is not a JSON value/],
    [{ items: [{ type: 'user', id: 'u', content: [1, () => {}] }] }, /Array element at index 1 is not a JSON value/],
    [{ items: [{ type: 'user', id: 'u', content: [Symbol('s')] }] }, /Array element at index 0 is not a JSON value/],
    [{ items: [{ type: 'user', id: 'u', extra: () => {} }] }, /Unsupported non-JSON value of type function/],
    [{ items: [{ type: 'user', id: 'u', extra: 1n }] }, /Unsupported non-JSON value of type bigint/],
    [{ items: [{ type: 'user', id: 'u', extra: new Date(0) }] }, /Non-plain object instance is not a JSON object/],
    [{ items: [{ type: 'user', id: 'u', extra: new Map() }] }, /Non-plain object instance is not a JSON object/],
    [{ items: [cyclic] }, /Cyclic object cannot be canonicalized as JSON/],
    [{ items: [], duration_ms: NaN }, /Non-finite number/],
  ];
  for (const [turn, pattern] of cases) {
    assert.throws(() => computeUsfTurnId(turn), pattern);
    assert.throws(() => canonicalizeUsfJson(turn), pattern);
  }

  // Original object rule skips undefined values before testing the key for lone surrogates.
  assert.equal(canonicalizeUsfJson({ '\uD800': undefined, a: 1 }), '{"a":1}');
  assert.equal(
    computeUsfTurnId({ items: [{ id: 'u', type: 'user', '\uD800': undefined }] }),
    computeUsfTurnId({ items: [{ id: 'u', type: 'user' }] }),
  );
  assert.equal(
    computeUsfTurnId({ items: [], duration_ms: undefined }),
    computeUsfTurnId({ items: [] }),
  );

  // A null-prototype object and repeated non-cyclic references are valid JSON DAGs.
  const nullProto = Object.assign(Object.create(null), { b: 2, a: 1 });
  const dagTurn = { items: [{ type: 'user', id: 'u', content: [shared, shared, nullProto] }] };
  const dagBody = canonicalizeUsfJson(dagTurn);
  assert.equal(dagBody, '{"items":[{"content":[{"note":"shared-中"},{"note":"shared-中"},{"a":1,"b":2}],"id":"u","type":"user"}]}');
  assert.equal(computeUsfTurnId(dagTurn), `lt1_${createHash('sha256').update(dagBody, 'utf8').digest('hex')}`);
});

test('antecedent :think record pointing to an empty carrier message produces pure reasoning without empty text part', () => {
  const { session: usf, stats } = only([
    session(),
    message('u1', 'user', 'think only please', 1),
    message('a1:think0', 'assistant', 'deep reasoning thought', 2, {
      content_type: 'thinking',
      parent_uuid: 'a1',
    }),
    message('a1', 'assistant', null, 2, {
      content_type: 'unknown',
      parent_uuid: 'u1',
      model: 'zcode-reasoner',
      input_tokens: 100,
      output_tokens: 40,
    }),
  ]);
  assert.equal(stats.emptyContent, 0);
  const assistant = usf.turns[0].items[1];
  assert.equal(assistant.type, 'assistant');
  assert.deepEqual(assistant.content, [{ type: 'reasoning', text: 'deep reasoning thought' }]);
});

test('validation rejects cyclic objects, non-JSON values, non-integer structural counters, unknown fields, andcyclic subagents', () => {
  const { session: valid } = only([
    session(),
    message('ask', 'user', 'go on', 1),
    message('answer', 'assistant', 'done', 2, { visibility: 'inactive' }),
  ]);
  assert.match(validateUsf(valid, { profile: 'published' }).join('\n'), /"state"/);

  for (const mutate of [
    (s) => { s.unknown = 1; },
    (s) => { s.title = null; },
    (s) => { s.turns[0].items[0].at = null; },
    (s) => { s.turns[0].items[1].id = 'ask'; },
    (s) => { s.turns[0].items[1].usage = { output: 1.5 }; },
    (s) => { s.turns[0].duration_ms = -1; },
    (s) => { s.turns[0].items[0].content = [{ type: 'file', media_type: 'text/plain', blob: { sha256: 'bad', bytes: -1 } }]; },
    (s) => { s.turns[0].items[1].content = []; },
    (s) => { s.turns[0].items[1].content = [{ type: 'tool_call', id: 'c', name: 'R', input: { bad: 1n } }]; },
  ]) {
    const broken = structuredClone(valid);
    mutate(broken);
    assert.ok(validateUsf(broken).length > 0, String(mutate));
  }

  const cyclic = structuredClone(valid);
  cyclic.turns[0].items[1].content = [{ type: 'tool_call', id: 'c', name: 'R', input: cyclic }];
  assert.ok(validateUsf(cyclic).length > 0);

  assert.throws(() => assembleUsf([session({ countMode: 'delta' })]), /fresh full parse/);
  assert.throws(() => assembleUsf([
    session({ id: 'a' }), session({ id: 'b' }),
    { kind: 'subagent', session_id: 'a', agent_id: 'b' },
    { kind: 'subagent', session_id: 'b', agent_id: 'a' },
  ]), /acyclic subagent session relationships/);
});

test('codex: a turn starts at each prompt the person typed and nowhere else', () => {
  const typed = readFileSync(fixture('codex/real-rollout-structural-sanitized.jsonl'), 'utf8').split('\n')
    .filter((line) => line.length > 0).map((line) => JSON.parse(line))
    .filter((line) => line.type === 'event_msg' && line.payload?.type === 'user_message').length;
  const [{ session: usf }] = assembleUsf(codexRecords()).sessions;
  const users = usf.turns.flatMap((turn) => turn.items).filter((item) => item.type === 'user');
  assert.ok(typed > 0);
  assert.equal(users.length, typed);
  assert.equal(usf.turns.length, typed);
});

test('assembleUsf normalizes POSIX and Windows cwd strings by path flavor regardless of host OS', () => {
  const posixOut = only([
    session({ project: null }),
    message('p-1', 'user', 'hi', 1, { cwd: '/work/repo/sub/..' }),
    message('p-2', 'assistant', 'ok', 2, { cwd: '/work/repo/sub' }),
  ]);
  assert.deepEqual(posixOut.workspace, { project: '-work-repo', cwd: '/work/repo', branch: 'main' });
  assert.equal(posixOut.session.turns[0].items[0].cwd, undefined);
  assert.equal(posixOut.session.turns[0].items[1].cwd, '/work/repo/sub');

  const winOut = only([
    session({ project: null }),
    message('w-1', 'user', 'hi', 1, { cwd: 'C:\\work\\repo\\sub\\..' }),
    message('w-2', 'assistant', 'ok', 2, { cwd: 'C:/work/repo/sub' }),
  ]);
  assert.deepEqual(winOut.workspace, { project: '-C:-work-repo', cwd: 'C:\\work\\repo', branch: 'main' });
  assert.equal(winOut.session.turns[0].items[0].cwd, undefined);
  assert.equal(winOut.session.turns[0].items[1].cwd, 'C:\\work\\repo\\sub');
});

test('UsfUsage carries cached and reasoning token subsets across assembleUsf, projectUsfRecords, and validateUsf', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { installSchema } = await import('../packages/core/src/db.ts');
  const { persistUsf, projectUsfRecords } = await import('../packages/core/src/persist-usf.ts');
  const { assembleSessionDetail } = await import('../packages/core/src/session-detail.ts');

  const assembled = only([
    session(),
    message('u1', 'user', 'solve puzzle', 1, { parent_uuid: null }),
    message('a1_think', 'assistant', 'step 1', 2, {
      content_type: 'thinking',
      call_id: 'call_reason_1',
      parent_uuid: 'u1',
      input_tokens: 1000,
      cached_tokens: 850,
      output_tokens: 120,
      reasoning_tokens: 90,
    }),
    message('a1_text', 'assistant', 'answer', 2, {
      call_id: 'call_reason_1',
      parent_uuid: 'a1_think',
      input_tokens: 1000,
      cached_tokens: 850,
      output_tokens: 300,
      reasoning_tokens: 210,
    }),
    message('sys_err', 'assistant', 'rate limit retry', 3, {
      parent_uuid: 'a1_text',
      harness_kind: 'notification',
      is_meta: 1,
      input_tokens: 500,
      cached_tokens: 400,
      output_tokens: 40,
      reasoning_tokens: 25,
    }),
    {
      kind: 'summary',
      id: 'sum_1',
      session_id: SESSION,
      timestamp: at(4),
      source: 'compaction',
      content: 'compacted context',
      visibility: 'visible',
      input_tokens: 2000,
      cached_tokens: 1500,
      output_tokens: 180,
      reasoning_tokens: 60,
    },
  ]);

  assert.deepEqual(validateUsf(assembled.session, { profile: 'local', verifyTurnIds: true }), []);
  const items = assembled.session.turns[0].items;
  const asst = items.find((it) => it.type === 'assistant');
  const sys = items.find((it) => it.type === 'system');
  const sum = items.find((it) => it.type === 'summary');
  assert.deepEqual(asst.usage, { input: 1000, cached: 850, output: 300, reasoning: 210 });
  assert.deepEqual(sys.usage, { input: 500, cached: 400, output: 40, reasoning: 25 });
  assert.deepEqual(sum.usage, { input: 2000, cached: 1500, output: 180, reasoning: 60 });

  // Round-trip through projectUsfRecords -> assembleUsf preserves all 4 usage fields and JCS turn IDs
  const projected = projectUsfRecords({ session: assembled.session, workspace: assembled.workspace });
  const roundTripped = assembleUsf(projected).sessions[0].session;
  assert.equal(roundTripped.turns[0].id, assembled.session.turns[0].id, 'JCS turn digest stays invariant across projectUsfRecords round-trip');
  assert.deepEqual(roundTripped.turns[0].items.find((it) => it.type === 'assistant').usage, asst.usage);
  assert.deepEqual(roundTripped.turns[0].items.find((it) => it.type === 'system').usage, sys.usage);
  assert.deepEqual(roundTripped.turns[0].items.find((it) => it.type === 'summary').usage, sum.usage);

  // ADR-0007 / ADR-0019 session-detail parity holds even when SummaryRecord carries cached_tokens & reasoning_tokens
  const db = new DatabaseSync(':memory:');
  installSchema(db);
  persistUsf(db, { session: assembled.session, workspace: assembled.workspace });
  const persistedDetail = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions WHERE id = ?').get(SESSION),
    messages: db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(SESSION),
    toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(SESSION),
    toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(SESSION),
    subagents: db.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(SESSION),
    workflows: [],
    summaries: db.prepare('SELECT * FROM summaries WHERE session_id = ? ORDER BY rowid').all(SESSION),
  });
  assert.deepEqual(assembleSessionDetail(projected), persistedDetail);
  db.close();

  // Subset invariants: 0 <= cached <= input and 0 <= reasoning <= output (and subset requires superset)
  for (const badUsage of [
    { input: 100, cached: 101, output: 50 },
    { input: 100, output: 50, reasoning: 51 },
    { cached: 50, output: 10 },
    { input: 100, reasoning: 25 },
    { reasoning: 0 },
    { output: 50, reasoning: -1 },
    { output: 50, reasoning: 12.5 },
  ]) {
    const broken = structuredClone(assembled.session);
    broken.turns[0].items[1].usage = badUsage;
    assert.ok(validateUsf(broken).length > 0, `expected validateUsf to reject ${JSON.stringify(badUsage)}`);
  }
});

test('multi-depth subagents (R -> C -> G): linked nesting, unlinked parent_agent_id fallback + projectUsfRecords round-trip, cross-keyed agentsOf, cycle safety, sidechain harness fallback, and detached parent provenance', async () => {
  const { projectUsfRecords } = await import('../packages/core/src/persist-usf.ts');

  // 1. Linked 3-level tree (R -> C -> G) under root session_id AND cross-keyed under C
  const linkedCrossKeyed = [
    session({ id: 'codex:R', source: 'codex' }),
    message('r-u1', 'user', 'delegate two levels', 1, { session_id: 'codex:R', source: 'codex' }),
    message('r-tc', 'assistant', null, 2, { session_id: 'codex:R', content_type: 'tool_use', source: 'codex' }),
    call('codex:R:call_c', 'r-tc', { session_id: 'codex:R', name: 'spawn_agent', input_json: '{"task_name":"c"}' }),
    { kind: 'subagent', session_id: 'codex:R', agent_id: 'codex:C', parent_tool_use_id: 'codex:R:call_c', agent_type: 'worker', description: 'Child C' },
    message('c-u1', 'user', 'task for C', 3, { session_id: 'codex:R', agent_id: 'codex:C', is_sidechain: 1, is_meta: 1, harness_kind: 'task', source: 'codex' }),
    message('c-tc', 'assistant', null, 4, { session_id: 'codex:R', agent_id: 'codex:C', is_sidechain: 1, content_type: 'tool_use', source: 'codex' }),
    call('codex:C:call_g', 'c-tc', { session_id: 'codex:R', name: 'spawn_agent', input_json: '{"task_name":"g"}' }),
    // Grandchild cross-keyed under session_id='codex:C' even though C already has own records under ('codex:R', 'codex:C')
    { kind: 'subagent', session_id: 'codex:C', agent_id: 'codex:G', parent_tool_use_id: 'codex:C:call_g', agent_type: 'explorer', description: 'Grandchild G' },
    message('g-u1', 'user', 'task for G', 5, { session_id: 'codex:C', agent_id: 'codex:G', is_sidechain: 1, is_meta: 1, harness_kind: 'task', source: 'codex' }),
    message('g-a1', 'assistant', 'grandchild done', 6, { session_id: 'codex:C', agent_id: 'codex:G', is_sidechain: 1, source: 'codex' }),
  ];
  const crossAssembly = assembleUsf(linkedCrossKeyed);
  assert.equal(crossAssembly.sessions.length, 1, 'grandchild cross-keyed under C must fold into R without emitting a detached session');
  assert.deepEqual(recordsWithoutAPlace(linkedCrossKeyed, crossAssembly), []);
  const callCPart = toolCallsOf(crossAssembly.sessions[0].session).find((tc) => tc.id === 'codex:R:call_c');
  assert.equal(callCPart?.runs?.length, 1);
  assert.equal(callCPart.runs[0].id, 'codex:C');
  const callGPart = [...everyItem(callCPart.runs[0].items)]
    .flatMap((it) => (it.type === 'assistant' && Array.isArray(it.content) ? it.content : []))
    .find((p) => p.type === 'tool_call' && p.id === 'codex:C:call_g');
  assert.equal(callGPart?.runs?.length, 1, 'grandchild G must nest inside child C spawn_agent tool_call.runs[]');
  assert.equal(callGPart.runs[0].id, 'codex:G');

  // 2. Unlinked depth=2 grandchild (parent_tool_use_id: null, parent_agent_id: 'codex:C') nests as UsfRunItem in C.items and round-trips through projectUsfRecords with identical JCS turn ID
  const unlinkedGrandchildRecords = [
    session({ id: 'codex:R', source: 'codex' }),
    message('r2-u1', 'user', 'spawn child whose grandchild call aborted before output', 1, { session_id: 'codex:R', source: 'codex' }),
    message('r2-tc', 'assistant', null, 2, { session_id: 'codex:R', content_type: 'tool_use', source: 'codex' }),
    call('codex:R:call_c', 'r2-tc', { session_id: 'codex:R', name: 'spawn_agent', input_json: '{}' }),
    { kind: 'subagent', session_id: 'codex:R', agent_id: 'codex:C', parent_tool_use_id: 'codex:R:call_c', agent_type: 'worker', description: 'Child C' },
    message('c2-u1', 'user', 'child prompt', 3, { session_id: 'codex:R', agent_id: 'codex:C', is_sidechain: 1, is_meta: 1, harness_kind: 'task', source: 'codex' }),
    message('c2-a1', 'assistant', 'child answer', 6, { session_id: 'codex:R', agent_id: 'codex:C', is_sidechain: 1, source: 'codex' }),
    { kind: 'subagent', session_id: 'codex:R', agent_id: 'codex:G', parent_tool_use_id: null, parent_agent_id: 'codex:C', agent_type: 'explorer', description: 'Unlinked Grandchild G' },
    message('g2-u1', 'user', 'grandchild prompt', 4, { session_id: 'codex:R', agent_id: 'codex:G', is_sidechain: 1, is_meta: 1, harness_kind: 'task', source: 'codex' }),
    message('g2-a1', 'assistant', 'grandchild answer', 5, { session_id: 'codex:R', agent_id: 'codex:G', is_sidechain: 1, source: 'codex' }),
  ];
  const unlinkedAssembly = assembleUsf(unlinkedGrandchildRecords);
  assert.deepEqual(recordsWithoutAPlace(unlinkedGrandchildRecords, unlinkedAssembly), []);
  const unlinkedRoot = unlinkedAssembly.sessions[0];
  assert.equal(
    unlinkedRoot.session.turns[0].items.some((it) => it.type === 'run' && it.run.id === 'codex:G'),
    false,
    'unlinked grandchild with parent_agent_id must not flatten to root R turn items',
  );
  const cRun = unlinkedRoot.session.turns[0].items
    .flatMap((it) => (it.type === 'assistant' && Array.isArray(it.content) ? it.content : []))
    .find((p) => p.type === 'tool_call' && p.id === 'codex:R:call_c')?.runs?.[0];
  assert.ok(cRun && cRun.kind === 'agent');
  const gRunItem = cRun.items.find((it) => it.type === 'run' && it.run.id === 'codex:G');
  assert.ok(gRunItem, 'unlinked grandchild G must appear as a UsfRunItem inside C.items');
  assert.deepEqual(validateUsf(unlinkedRoot.session, { verifyTurnIds: true }), []);

  const reprojected = projectUsfRecords({ session: unlinkedRoot.session, workspace: unlinkedRoot.workspace });
  const roundTripped = assembleUsf(reprojected).sessions[0].session;
  assert.equal(
    roundTripped.turns[0].id,
    unlinkedRoot.session.turns[0].id,
    'projectUsfRecords -> assembleUsf must preserve nested unlinked grandchild placement and JCS turn digest',
  );

  // 3. Cyclic parent_agent_id metadata cannot drop unlinked agents
  const cyclicAgentRecords = [
    session({ id: 'codex:R', source: 'codex' }),
    message('rc-u1', 'user', 'hi', 1, { session_id: 'codex:R', source: 'codex' }),
    { kind: 'subagent', session_id: 'codex:R', agent_id: 'codex:A', parent_agent_id: 'codex:B' },
    { kind: 'subagent', session_id: 'codex:R', agent_id: 'codex:B', parent_agent_id: 'codex:A' },
    message('ca-1', 'assistant', 'a', 2, { session_id: 'codex:R', agent_id: 'codex:A', is_sidechain: 1, source: 'codex' }),
    message('cb-1', 'assistant', 'b', 3, { session_id: 'codex:R', agent_id: 'codex:B', is_sidechain: 1, source: 'codex' }),
  ];
  const cyclicAssembly = assembleUsf(cyclicAgentRecords);
  assert.deepEqual(recordsWithoutAPlace(cyclicAgentRecords, cyclicAssembly), []);

  // 4. Sidechain-only session without SessionRecord falls back harness.name to sidechain message source rather than 'unknown'
  const sidechainOnly = assembleUsf([
    { kind: 'subagent', session_id: 'codex:orphan-root', agent_id: 'codex:child-only' },
    message('so-1', 'assistant', 'child work', 1, {
      session_id: 'codex:orphan-root',
      agent_id: 'codex:child-only',
      is_sidechain: 1,
      source: 'codex',
    }),
  ]);
  assert.equal(sidechainOnly.sessions.length, 1);
  assert.equal(sidechainOnly.sessions[0].session.harness.name, 'codex');

  // 5. Detached standalone child session exposes parent provenance without synthesizing a phantom parent session
  const detachedChild = assembleUsf([
    session({ id: 'codex:child-standalone', source: 'codex', started_by: 'agent' }),
    {
      kind: 'subagent',
      session_id: 'codex:missing-parent',
      agent_id: 'codex:child-standalone',
      parent_tool_use_id: 'codex:missing-parent:call_99',
    },
    message('dc-1', 'user', 'standalone task', 1, {
      session_id: 'codex:child-standalone',
      is_meta: 1,
      harness_kind: 'task',
      source: 'codex',
    }),
    message('dc-2', 'assistant', 'standalone answer', 2, {
      session_id: 'codex:child-standalone',
      source: 'codex',
    }),
  ]);
  assert.equal(detachedChild.sessions.length, 1);
  assert.equal(detachedChild.sessions[0].detached, true);
  assert.equal(detachedChild.sessions[0].session.started_by, 'agent');
  assert.deepEqual(detachedChild.sessions[0].parent, {
    session_id: 'codex:missing-parent',
    tool_call_id: 'codex:missing-parent:call_99',
  });
});
