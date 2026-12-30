// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// packages/usf-viewer: the USF -> assistant-ui projection, trace loading, the
// rendered thread (through the viewer's own Vite config), and the static build.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
import {
  AGENT_TOOL,
  ANSWER,
  PROCESS,
  WORKFLOW_TOOL,
  keepUnchanged,
  projectEnvelope,
  readUsfMeta,
  runArgs,
  runSummary,
  formatDuration,
  formatTokens,
  toThreadMessages,
} from '../packages/usf-viewer/src/usf-adapter.ts';
import { fetchPreload, loadTraceText } from '../packages/usf-viewer/src/trace-source.ts';
import { cleanOutput } from '../packages/usf-viewer/src/tool-output.ts';
import { diffLines, matchGroups, numberedLines, patchLines } from '../packages/usf-viewer/src/tool-render.ts';
import { HARNESS_CALLS } from './fixtures/usf-viewer/harness-calls.mjs';
import { provenance, sessionTitle } from '../packages/usf-viewer/src/components/session-info.ts';
import { estimateTokens, pickCandidates, seriesWeight, traceComposition } from '../packages/usf-viewer/src/composition.ts';
import { itemLabel } from '../packages/usf-viewer/src/components/viewer-context.ts';
import { codeParts } from '../packages/usf-viewer/src/code-parts.ts';
import { preprocessMath } from '../packages/usf-viewer/src/math-preprocess.ts';
import { createCachedKatexPlugin } from '../packages/usf-viewer/src/rehype-katex-cached.ts';
import { spokenText } from '../packages/usf-viewer/src/spoken-text.ts';
import { liftDiffFile, shortCommand, todoItems, toolShape } from '../packages/usf-viewer/src/tool-shapes.ts';
import { SAMPLE_TRACES } from '../packages/usf-viewer/src/samples.ts';
import { makeTempDir } from './temp-dirs.mjs';

const viewerDir = fileURLToPath(new URL('../packages/usf-viewer/', import.meta.url));
const ssrEntry = fileURLToPath(new URL('./fixtures/usf-viewer/ssr-entry.tsx', import.meta.url));
const builtinEntry = fileURLToPath(new URL('./fixtures/usf-viewer/node-builtin-entry.ts', import.meta.url));

function turn(items, duration_ms) {
  const body = duration_ms === undefined ? { items } : { duration_ms, items };
  return { id: computeUsfTurnId(body, 'local'), ...body };
}

function envelope(turns) {
  return {
    origin: { machine_id: 'm-1', machine_name: 'dev-box' },
    workspace: { project: 'demo', branch: 'main', cwd: '/home/dev/demo' },
    session: { usf: 1, id: 'sess-1', harness: { name: 'claude-code' }, title: 'Demo session', turns },
  };
}

// One turn: prompt, a rolled-back draft, an interruption event, then three
// assistant items that narrate, call tools (one with a subagent) and answer.
const richTurns = [
  turn([
    { type: 'user', id: 'u1', cwd: '/home/dev/demo', content: 'Find the flaky test' },
    { type: 'assistant', id: 'draft', state: 'inactive', content: 'Abandoned draft answer' },
    { type: 'system', id: 'sys1', kind: 'event', content: '[Request interrupted by user]' },
    {
      type: 'assistant', id: 'a1', model: 'model-x', usage: { input: 1200, output: 80 },
      content: [
        { type: 'reasoning', text: 'Look at the CI log first.' },
        { type: 'text', text: 'Let me check the log.' },
        { type: 'tool_call', id: 'c1', name: 'Bash', input: { command: 'npm test' }, result: { content: 'TOOL-OUTPUT-1 1 failing', error: true } },
      ],
    },
    {
      type: 'assistant', id: 'a2',
      content: [
        {
          type: 'tool_call', id: 'c2', name: 'Task', input: { description: 'Bisect' },
          runs: [{ kind: 'agent', id: 'r1', name: 'Bisector', items: [{ type: 'assistant', id: 'r1a', content: 'Commit abc broke it.' }] }],
          result: { content: 'abc' },
        },
      ],
    },
    { type: 'assistant', id: 'a3', content: [{ type: 'text', text: 'FINAL-ANSWER: commit abc made the test flaky.' }] },
  ], 8400),
  turn([
    { type: 'user', id: 'u2', content: 'Thanks' },
    { type: 'assistant', id: 'a4', content: 'You are welcome.' },
  ]),
];

const richText = JSON.stringify(envelope(richTurns));

function metas(messages) {
  return messages.map((m) => readUsfMeta(m.metadata));
}

function itemIds(messages) {
  return metas(messages).flatMap((meta) => (meta.kind === 'assistant' ? meta.items.map((i) => i.id) : [meta.item.id]));
}

test('Reader mode leaves rolled-back drafts and system events out; Inspector mode shows every item', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  assert.deepEqual(itemIds(toThreadMessages(env.session, 'reader')), ['u1', 'a1', 'a2', 'a3', 'u2', 'a4']);
  assert.deepEqual(itemIds(toThreadMessages(env.session, 'inspector')), ['u1', 'draft', 'sys1', 'a1', 'a2', 'a3', 'u2', 'a4']);
});

test("Reader mode folds a turn's thoughts, tool calls and narration into one process and keeps the final text as the answer", () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const reader = toThreadMessages(env.session, 'reader');
  const assistant = reader.filter((m) => m.role === 'assistant');
  assert.equal(assistant.length, 2, 'a1..a3 merge into one message; a4 is the second turn');
  assert.deepEqual(
    assistant[0].content.map((p) => [p.type, p.parentId]),
    [
      ['reasoning', PROCESS],
      ['text', PROCESS],
      ['tool-call', PROCESS],
      ['tool-call', PROCESS],
      ['text', ANSWER],
    ],
  );
  const failed = assistant[0].content.find((p) => p.type === 'tool-call' && p.toolCallId === 'c1');
  assert.equal(failed.isError, true);
  assert.equal(failed.result, 'TOOL-OUTPUT-1 1 failing');
  // A plain-text assistant item with no process is all answer.
  assert.deepEqual(assistant[1].content.map((p) => [p.type, p.parentId]), [['text', ANSWER]]);

  const inspector = toThreadMessages(env.session, 'inspector').filter((m) => m.role === 'assistant');
  assert.equal(inspector.length, 6, 'one message per assistant, system and draft item');
});

function textOf(message) {
  return message.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
}

test('a subagent opens onto its whole conversation: the tool call carries the run as a nested thread', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const [, assistant] = toThreadMessages(env.session, 'reader');
  const task = assistant.content.find((p) => p.type === 'tool-call' && p.toolCallId === 'c2');
  assert.equal(task.messages.length, 1);
  assert.equal(task.messages[0].role, 'assistant');
  assert.equal(textOf(task.messages[0]), 'Commit abc broke it.');
  assert.equal(readUsfMeta(task.messages[0].metadata).kind, 'assistant', 'nested messages keep their USF metadata');
  const plain = assistant.content.find((p) => p.type === 'tool-call' && p.toolCallId === 'c1');
  assert.equal(plain.messages, undefined, 'a tool call without runs has no nested thread');
});

test('nested subagent threads hide inherited items in Reader, split turns on task boundaries, and keep Raw Records complete', () => {
  const doc = envelope([turn([
    { type: 'user', id: 'u1', content: 'delegate work' },
    {
      type: 'assistant',
      id: 'a1',
      content: [
        { type: 'tool_call', id: 'tc_root_1', name: 'Bash', input: { command: 'echo pre' }, result: { content: 'pre' } },
      ],
    },
    // Mid-turn event in root (e.g. Codex FINAL_ANSWER returning from a subagent) must not split the root turn.
    { type: 'system', id: 'sys_root_evt', kind: 'event', meta: true, content: 'Message Type: FINAL_ANSWER' },
    {
      type: 'assistant',
      id: 'a2',
      content: 'Root closing answer.',
    },
    {
      type: 'run',
      id: 'run_galileo',
      run: {
        kind: 'agent',
        id: 'agent_galileo',
        description: 'Galileo',
        items: [
          { type: 'system', id: 'inh_u', kind: 'task', state: 'hidden', content: 'Parent old question' },
          {
            type: 'assistant',
            id: 'inh_t',
            state: 'hidden',
            content: [{ type: 'tool_call', id: 'inh_tc', name: 'Bash', input: { command: 'ls' }, result: { content: 'ok' } }],
          },
          { type: 'assistant', id: 'inh_a', state: 'hidden', content: 'Parent old final answer.' },
          { type: 'system', id: 't1_task', kind: 'task', meta: true, content: 'Message Type: NEW_TASK' },
          {
            type: 'assistant',
            id: 't1_tool',
            content: [{ type: 'tool_call', id: 'c_t1', name: 'Bash', input: { command: 'echo t1' }, result: { content: 't1' } }],
          },
          { type: 'assistant', id: 't1_ans', content: 'Subagent turn 1 final answer.' },
          { type: 'system', id: 't2_task', kind: 'task', meta: true, content: 'Message Type: NEW_TASK' },
          {
            type: 'assistant',
            id: 't2_tool_a',
            content: [{ type: 'tool_call', id: 'c_t2a', name: 'Bash', input: { command: 'echo 2a' }, result: { content: '2a' } }],
          },
          // Mid-turn notification inside Turn 2 must stay inside Turn 2's process rather than splitting tool calls.
          { type: 'system', id: 't2_msg', kind: 'event', meta: true, content: 'Message Type: MESSAGE' },
          {
            type: 'assistant',
            id: 't2_tool_b',
            content: [{ type: 'tool_call', id: 'c_t2b', name: 'Bash', input: { command: 'echo 2b' }, result: { content: '2b' } }],
          },
          { type: 'assistant', id: 't2_ans', content: 'Subagent turn 2 final answer.' },
        ],
      },
    },
  ])]);

  const { envelopes: [env] } = loadTraceText(JSON.stringify(doc), 'multi-turn-subagent.usf.json', 'file');
  const readerMessages = toThreadMessages(env.session, 'reader');
  // Root: user + 1 merged assistant (not split by sys_root_evt) + 1 detached run message.
  assert.equal(readerMessages.length, 3);
  assert.equal(textOf(readerMessages[1]), 'Root closing answer.');
  assert.equal(readerMessages[2].content[0].args.name, 'Galileo');
  assert.equal(
    readerMessages[2].content[0].args.description,
    undefined,
    'description consumed as the fallback run name must not duplicate as a user task bubble',
  );
  assert.equal(
    runArgs({ kind: 'agent', id: 'named', name: 'explorer', description: 'Audit the proof', items: [] }).description,
    'Audit the proof',
    'distinct task description is preserved when the run has its own name',
  );

  const nestedReader = readerMessages[2].content[0].messages;
  assert.equal(nestedReader.length, 2, 'each subagent NEW_TASK turn becomes its own assistant message in Reader');
  assert.deepEqual(
    nestedReader[0].content.map((p) => [p.type, p.parentId]),
    [['tool-call', PROCESS], ['text', ANSWER]],
  );
  assert.equal(textOf(nestedReader[0]), 'Subagent turn 1 final answer.');
  assert.deepEqual(
    nestedReader[1].content.map((p) => [p.type, p.parentId]),
    [['tool-call', PROCESS], ['tool-call', PROCESS], ['text', ANSWER]],
  );
  assert.equal(textOf(nestedReader[1]), 'Subagent turn 2 final answer.');
  assert.equal(readUsfMeta(nestedReader[1].metadata).process.steps, 2);

  // Raw Records (Inspector) keeps every single item including inherited hidden items and system records.
  const inspectorMessages = toThreadMessages(env.session, 'inspector');
  const runInspector = inspectorMessages.find((m) => m.content[0]?.type === 'tool-call' && m.content[0]?.toolName === AGENT_TOOL);
  const nestedInspector = runInspector.content[0].messages;
  assert.equal(nestedInspector.length, 11, 'Inspector preserves all 11 raw subagent items including hidden inherited records');
  assert.deepEqual(
    nestedInspector.slice(0, 3).map((m) => {
      const meta = readUsfMeta(m.metadata);
      return meta.kind === 'assistant' ? meta.items[0].state : meta.item.state;
    }),
    ['hidden', 'hidden', 'hidden'],
  );

  // Overview composition ignores hidden inherited items inside subagent runs so they neither inflate Subagents nor skew reasoning correction.
  const withHiddenReasoning = envelope([turn([
    { type: 'user', id: 'u1', content: 'go' },
    {
      type: 'run',
      id: 'run_r',
      run: {
        kind: 'agent',
        id: 'agent_r',
        description: 'Raman',
        items: [
          {
            type: 'assistant',
            id: 'inh_heavy',
            state: 'hidden',
            model: 'm1',
            content: [
              { type: 'reasoning', text: 'x'.repeat(4000) },
              { type: 'text', text: 'y'.repeat(4000) },
            ],
          },
          {
            type: 'assistant',
            id: 'own_ans',
            model: 'm1',
            usage: { input: 500, output: 100, reasoning: 80 },
            content: 'ok',
          },
        ],
      },
    },
  ])]);
  const comp = traceComposition(withHiddenReasoning.session);
  // Own reply 'ok' (1 token) + 80 reported reasoning tokens = 81 (NOT inflated by 2000 hidden tokens, and NOT minus 1000 waiting).
  assert.equal(comp.totals.subagent, 81, 'hidden inherited subagent items must not inflate Overview Subagents or distort reasoning correction');

  // Standalone agent-started session (started_by: 'agent') also splits turns on system(kind='task') in Reader.
  const standaloneAgent = {
    usf: 1,
    id: 'codex:child-standalone',
    started_by: 'agent',
    harness: { name: 'codex' },
    turns: [{
      id: 'lt1_child',
      items: [
        { type: 'system', id: 's1', kind: 'task', meta: true, content: 'Message Type: NEW_TASK' },
        { type: 'assistant', id: 'ca1', content: [{ type: 'tool_call', id: 'ctc1', name: 'Bash', input: { command: 'ls' }, result: { content: 'a' } }] },
        { type: 'assistant', id: 'ca2', content: 'Standalone turn 1.' },
        { type: 'system', id: 's2', kind: 'task', meta: true, content: 'Message Type: NEW_TASK' },
        { type: 'assistant', id: 'ca3', content: 'Standalone turn 2.' },
      ],
    }],
  };
  const standaloneReader = toThreadMessages(standaloneAgent, 'reader');
  assert.equal(standaloneReader.length, 2, 'standalone agent-started session splits on task boundaries in Reader');
  assert.equal(textOf(standaloneReader[0]), 'Standalone turn 1.');
  assert.equal(textOf(standaloneReader[1]), 'Standalone turn 2.');
});

test('a workflow nests one message per agent and names each phase once', () => {
  const agent = (id, phase, text) => ({ kind: 'agent', id, name: id, phase, items: [{ type: 'assistant', id: `${id}m`, content: text }] });
  const doc = envelope([turn([
    { type: 'user', id: 'u', content: 'verify' },
    {
      type: 'assistant', id: 'a',
      content: [{
        type: 'tool_call', id: 'wf', name: 'run_workflow', input: {},
        runs: [{ kind: 'workflow', id: 'w', name: 'Verify', agents: [agent('g1', 'Graph', 'one'), agent('g2', 'Graph', 'two'), agent('r1', 'Round-trip', 'three')] }],
        result: { content: 'done' },
      }],
    },
    { type: 'run', id: 'loose', run: agent('solo', undefined, 'alone') },
  ])]);
  const { envelopes: [env] } = loadTraceText(JSON.stringify(doc), 'wf.usf.json', 'file');
  const [, assistant, loose] = toThreadMessages(env.session, 'reader');
  const wf = assistant.content.find((p) => p.toolCallId === 'wf');
  const agents = wf.messages.map((m) => m.content[0]);
  assert.deepEqual(agents.map((p) => [p.toolName, p.args.name, p.args.phaseStart ?? false]), [
    [AGENT_TOOL, 'g1', true],
    [AGENT_TOOL, 'g2', false],
    [AGENT_TOOL, 'r1', true],
  ]);
  assert.equal(readUsfMeta(wf.messages[1].metadata).runs[agents[1].toolCallId].id, 'g2', 'every agent card can show its own JSON');
  assert.equal(textOf(agents[2].messages[0]), 'three', 'each agent carries its own conversation');
  assert.equal(loose.content[0].toolName, AGENT_TOOL, 'a run item outside any tool call still opens');
  assert.equal(textOf(loose.content[0].messages[0]), 'alone');
  assert.notEqual(WORKFLOW_TOOL, AGENT_TOOL);
});

test('tool inputs are recognized as commands, reads, edits, searches and patches', () => {
  assert.deepEqual(toolShape('Bash', { command: 'npm test' }), { kind: 'shell', command: 'npm test' });
  assert.deepEqual(toolShape('exec_command', { cmd: ['git', 'status'] }), { kind: 'shell', command: 'git status' });
  assert.deepEqual(toolShape('Read', { file_path: 'a.ts', offset: 10, limit: 5 }), { kind: 'read', path: 'a.ts', range: 'lines 10–14' });
  assert.deepEqual(toolShape('Grep', { pattern: 'TODO', path: 'src' }), { kind: 'search', pattern: 'TODO', scope: 'src' });
  assert.deepEqual(toolShape('Write', { file_path: 'b.ts', content: 'x' }), { kind: 'write', path: 'b.ts', content: 'x' });
  assert.deepEqual(toolShape('Edit', { file_path: 'c.ts', old_string: 'a\nb\nc', new_string: 'a\nB\nc' }), {
    kind: 'edit', path: 'c.ts',
    diff: [{ sign: ' ', text: 'a' }, { sign: '-', text: 'b' }, { sign: '+', text: 'B' }, { sign: ' ', text: 'c' }],
  });
  assert.deepEqual(
    toolShape('apply_patch', '*** Begin Patch\n*** Update File: d.ts\n@@\n-old\n+new\n keep\n*** End Patch'),
    { kind: 'edit', diff: [{ sign: '@', text: 'Update File: d.ts' }, { sign: '@', text: '@@' }, { sign: '-', text: 'old' }, { sign: '+', text: 'new' }, { sign: ' ', text: 'keep' }] },
  );
  assert.deepEqual(toolShape('mystery', { a: 1 }), { kind: 'generic' });
  assert.equal(diffLines('same', 'same').every((l) => l.sign === ' '), true);
  assert.deepEqual(patchLines('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-1\n+2'), [
    { sign: '@', text: 'x' }, { sign: '@', text: '@@ -1 +1 @@' }, { sign: '-', text: '1' }, { sign: '+', text: '2' },
  ]);
});

test('a tool input is never shown as less than it is', () => {
  assert.deepEqual(
    toolShape('str_replace_editor', { command: 'str_replace', path: 'a.ts', old_str: 'x', new_str: 'y' }),
    { kind: 'edit', path: 'a.ts', diff: [{ sign: '-', text: 'x' }, { sign: '+', text: 'y' }] },
    'an editor action named `command` is not a shell command',
  );
  assert.deepEqual(toolShape('str_replace_editor', { command: 'view', path: 'a.ts', view_range: [1, 9] }), { kind: 'read', path: 'a.ts', range: 'lines 1–9' });
  assert.deepEqual(toolShape('mcp__fs__chmod', { path: 'a.ts', mode: '755' }), { kind: 'generic' }, 'arguments a path would hide keep the card generic');
  assert.deepEqual(toolShape('WebFetch', { url: 'https://a.dev', prompt: 'Summarize' }), { kind: 'fetch', url: 'https://a.dev', prompt: 'Summarize' });

  assert.deepEqual(patchLines('--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1 @@\n--- old comment\n select 1;'), [
    { sign: '@', text: 'q.sql' }, { sign: '@', text: '@@ -1,2 +1 @@' }, { sign: '-', text: '-- old comment' }, { sign: ' ', text: 'select 1;' },
  ], 'a removed SQL comment is a change, not a file header');
  assert.equal(liftDiffFile(toolShape('apply_patch', '*** Begin Patch\n*** Update File: d.ts\n@@\n-a\n+b\n*** End Patch')).path, 'd.ts');
  const two = toolShape('apply_patch', '*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n*** Update File: b.ts\n@@\n-b\n*** End Patch');
  assert.deepEqual(liftDiffFile(two), two, 'a patch over several files keeps every file name in its diff');
});

for (const [harness, { calls }] of Object.entries(HARNESS_CALLS)) {
  test(`the basic tools of ${harness} are drawn as what they do, without its output wrapping`, () => {
    for (const [name, input, shape, output, clean] of calls) {
      const at = `${name} ${JSON.stringify(input)}`;
      const got = liftDiffFile(toolShape(name, input));
      assert.deepEqual(got, shape, at);
      if (output === undefined) continue;
      const { text, ...facts } = cleanOutput(output);
      if (clean) assert.deepEqual({ text, ...facts }, clean, at);
      if (got.kind === 'read' && text !== '[image]') assert.equal(numberedLines(text)?.[1].text, clean?.text.endsWith('2: ') ? '' : 'b', at);
      if (got.kind === 'search') {
        const group = matchGroups(text)?.find((g) => g.path);
        assert.deepEqual([group?.path, group?.lines.at(-1).no], ['src/a.ts', 3], at);
      }
    }
  });
}

test('every indexed harness has its tools in the table', async () => {
  const { createBuiltinProviderRegistry } = await import('../packages/core/src/providers/builtins.ts');
  // These record the same tools as the harness they belong to.
  const same = { 'antigravity-cli': 'antigravity', dsbot: 'deepseek' };
  const ids = createBuiltinProviderRegistry({}, { homeDir: '/nowhere', cwd: '/nowhere' }).list().map((provider) => provider.descriptor.id);
  assert.ok(ids.length >= 17);
  assert.deepEqual(ids.filter((id) => !HARNESS_CALLS[same[id] ?? id]), []);
});

test('an output in no known wrapping comes back as it was', () => {
  for (const text of ['Output:\nx', '[{"type":"text","text":"hi"}]', '{"output":"x"}', '{"content":"x"}', 'Created by hand']) {
    assert.deepEqual(cleanOutput(text), { text });
  }
  const cut = '[{"type":"input_text","text":"Script completed\\nWall time 1 seconds\\nOutput:\\n"},{"type":"input_text","text":"half a li';
  assert.equal(cleanOutput(cut).text, 'half a li', 'a list cut off in storage still opens');
});

test('a Codex program that only calls tools is read as those calls, with its variables filled in', () => {
  const calls = (source) => toolShape('exec', source).calls?.map((call) => [call.kind, call.name, call.command ?? call.path ?? call.about, call.cwd]);
  assert.deepEqual(calls('const w="/repo",d=load("dir");\ntext(await tools.exec_command({cmd:`ls ${w} ${d}\\n${x}`,workdir:w}));text(await tools.write_stdin({session_id:7,chars:""}))'), [
    ['shell', 'exec_command', 'ls /repo ${load("dir")}\n${x}', '/repo'],
    ['note', 'write_stdin', '7', undefined],
  ]);
  assert.deepEqual(calls('const rs=await Promise.allSettled([tools.exec_command({cmd:"a \\"b\\" \\u4e2d"}),tools.exec_command({cmd:\'c\'})]);\nfor(const r of rs) text(r.value?.output ?? r.reason);'), [
    ['shell', 'exec_command', 'a "b" 中', undefined],
    ['shell', 'exec_command', 'c', undefined],
  ]);
  assert.equal(toolShape('exec', 'text(await tools.exec_command({cmd:String.raw`rg "\\d+"`}))').command, 'rg "\\d+"');
});

test('a Codex program with anything besides calls stays a program, led by its first command', () => {
  for (const source of [
    'store("k", 1)\ntext(await tools.exec_command({cmd:"cd /a && ls"}))',
    'const r = await tools.exec_command({cmd:"ls"}); if (r.exit_code) text(r.output)',
    '// why this matters\ntext(await tools.exec_command({cmd:"ls"}))',
    'text((await tools.exec_command({cmd:"ls"})).output.slice(0, 9))',
    'text(await tools.exec_command({cmd:"ls"})); text("done")',
  ]) {
    const shape = toolShape('exec', source);
    assert.equal(shape.kind, 'code', source);
    assert.equal(shape.code, source);
    assert.equal(shape.lead, 'ls', source);
  }
  assert.equal(toolShape('exec', 'text(await tools.exec_command({cmd:make()}))').lead, undefined, 'a command that is not written out is not guessed');
  assert.equal(toolShape('exec', 'text("tools.exec_command({cmd:1})")').kind, 'code');

  for (const adversarial of [
    'text(await tools.exec_command({cmd:"ls", timeout: 01}))',
    'text(await tools.exec_command({cmd:"ls", timeout: -00}))',
    'text(await tools.exec_command({cmd:"ls", n: 1._0}))',
    `tools.x(${'['.repeat(20_000)}`,
    `tools.x(${'{a:'.repeat(20_000)}`,
    `tools.x(${'`${'.repeat(20_000)}`,
  ]) {
    const shape = toolShape('exec', adversarial);
    assert.equal(shape.kind, 'code');
  }
});

test('each call of a Codex program keeps its own output and exit code', () => {
  const result = (output, extra = { exit_code: 0 }) => ({ chunk_id: 'c', output, ...extra });
  const block = (...texts) => JSON.stringify(['Script completed\nWall time 1 seconds\nOutput:\n', ...texts].map((text) => ({ type: 'input_text', text })));
  assert.deepEqual(cleanOutput(block(JSON.stringify(result('one')), JSON.stringify(result('two', { exit_code: 3 })))), {
    text: 'one\ntwo', exitCode: 3, parts: [{ text: 'one', exitCode: 0 }, { text: 'two', exitCode: 3 }],
  });
  assert.deepEqual(cleanOutput(block(JSON.stringify([{ status: 'fulfilled', value: result('one', { session_id: 4 }) }, { status: 'rejected', reason: 'no' }]))).parts, [
    { text: 'one', running: true }, { text: 'no' },
  ]);
  assert.deepEqual(cleanOutput(block('[{"a":1}]')), { text: '[{"a":1}]' }, 'a list of anything else is what the program printed');
});

test('an Antigravity command sent to the background shows its log, not its paperwork', () => {
  const stamp = 'Created At: 2026-12-02T09:09:49-08:00\n';
  assert.deepEqual(
    cleanOutput(`${stamp}Tool is running as a background task with task id: a/task-3\nTask Description: npm test\nTask logs are available at: file:///a.log\nLog output:\nok 1`),
    { text: 'ok 1', running: true },
  );
});

test('a long run is timed in hours or days', () => {
  assert.deepEqual([90_000, 3_600_000, 5_400_000, 654_934_000].map(formatDuration), ['1m 30s', '1h', '1h 30m', '7d 13h']);
});

test('a command is named by what it does, not by where it starts', () => {
  assert.equal(shortCommand('cd /a/b && npm test'), 'npm test');
  assert.equal(shortCommand('S=/tmp/x; B="a b"\nrg -n foo $S'), 'rg -n foo $S');
  assert.equal(shortCommand('cd /a'), 'cd /a');
  assert.equal(shortCommand('PATH=/n/bin:$PATH CI=1 npm test'), 'npm test');
  assert.equal(shortCommand('A=1'), 'A=1');
  assert.equal(shortCommand('N=$(date); echo $N'), 'N=$(date); echo $N', 'a variable that runs something is part of the command');
});

test('the Reader shows what the person said, the Inspector what was recorded', () => {
  const command = '<command-message>obelisk</command-message>\n<command-name>/obelisk</command-name>\n<command-args>find it</command-args>';
  const context = '# AGENTS.md instructions for /a\n\n<INSTRUCTIONS>\nBe kind.\n</INSTRUCTIONS>\n<environment_context>\n  <cwd>/a</cwd>\n</environment_context>';
  assert.equal(spokenText(command), '/obelisk find it');
  assert.equal(spokenText(context), '');
  assert.equal(spokenText(`${context}\n\nFix the bug`), 'Fix the bug');
  assert.equal(spokenText('What does <system-reminder>x</system-reminder> mean?'), 'What does <system-reminder>x</system-reminder> mean?');
  assert.equal(spokenText('<send_user_message_question_reply>\n[{"question":"Which?","answer":"A"}]\n</send_user_message_question_reply>'), 'Which?\nA');

  const session = { usf: 1, id: 's', harness: { name: 'codex' }, turns: [{ id: 't', items: [
    { type: 'user', id: 'u1', content: context },
    { type: 'user', id: 'u1b', content: [{ type: 'text', text: context }] },
    { type: 'user', id: 'u2', content: command },
    { type: 'user', id: 'u2img', content: [{ type: 'text', text: context }, { type: 'image', media_type: 'image/png', blob: { sha256: 'a'.repeat(64), bytes: 12 } }] },
  ] }] };
  const said = (mode) => toThreadMessages(session, mode).map((message) => message.content[0]?.text ?? '[media]');
  assert.deepEqual(said('reader'), ['/obelisk find it', '[media]']);
  assert.deepEqual(said('inspector'), [context, context, command, context]);
  assert.equal(sessionTitle(session), '/obelisk find it');
});

test('the header names the session, its project and its branch in a few words', () => {
  const header = (workspace) => provenance({ workspace, session: { harness: { name: 'pi' }, turns: [] } }).slice(1).map((part) => part.text);
  assert.deepEqual(header({ project: '-Users-ann-Code-live-test', cwd: '/Users/ann/Code/live-test', branch: 'HEAD' }), ['live-test']);
  assert.deepEqual(header({ project: '-Users-ann-Code-papers', cwd: '/tmp/scratch', branch: 'main' }), ['Code-papers', 'main']);
  assert.deepEqual(header({ project: 'django' }), ['django']);
  assert.equal(sessionTitle({ title: `${'书'.repeat(200)}\n\nmore`, turns: [] }), `${'书'.repeat(79)}…`);
});

test('line numbers and grep matches are taken from the output, never made up', () => {
  assert.deepEqual(numberedLines('     9\ta\n    10\t\n\n<note>'), [{ no: 9, text: 'a' }, { no: 10, text: '' }, { text: '' }, { text: '<note>' }]);
  assert.equal(numberedLines('import a\n2\tb'), undefined);
  assert.deepEqual(matchGroups('a.ts:3:x: y\na.ts:8:z\nb.ts:1:w'), [
    { path: 'a.ts', lines: [{ no: 3, text: 'x: y' }, { no: 8, text: 'z' }] },
    { path: 'b.ts', lines: [{ no: 1, text: 'w' }] },
  ]);
  assert.equal(matchGroups('a.ts:3:x\nFound 1 file'), undefined, 'one unrecognized line leaves the output as text');
});

test('the process summary counts steps and subagents and carries the turn duration once', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const inspector = metas(toThreadMessages(env.session, 'inspector')).filter((m) => m.kind === 'assistant');
  // Inspector splits the turn: only the first assistant message of the turn carries its 8.4s.
  assert.deepEqual(inspector.map((m) => m.process.durationMs), [8400, undefined, undefined, undefined, undefined]);

  const reader = metas(toThreadMessages(env.session, 'reader')).filter((m) => m.kind === 'assistant');
  assert.deepEqual(reader[0].process, { durationMs: 8400, steps: 2, failed: 1, subagents: 1, workflows: 0, thoughts: 1 });
  assert.equal(reader[0].calls.c2.runs[0].name, 'Bisector', 'nested runs stay reachable from the tool-call part');
});

test('Inspector numbers turns from the session and marks only the first message of each turn as its start', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const turns = metas(toThreadMessages(env.session, 'inspector')).map((m) => [m.turn.index, m.turn.isStart]);
  assert.deepEqual(turns, [
    [1, true], [1, false], [1, false], [1, false], [1, false], [1, false],
    [2, true], [2, false],
  ]);
});

test('the Published profile removes the machine, working directories and rolled-back items and re-hashes turns as pt1_', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  assert.match(env.session.turns[0].id, /^lt1_/);
  const published = projectEnvelope(env, 'published');
  assert.equal(published.origin, undefined);
  assert.deepEqual(published.workspace, { project: 'demo', branch: 'main' });
  assert.ok(published.session.turns.every((t) => t.id.startsWith('pt1_')));
  const items = published.session.turns.flatMap((t) => t.items);
  assert.ok(!items.some((it) => it.id === 'draft'), 'rolled-back draft is not published');
  assert.ok(!items.some((it) => 'cwd' in it), 'no item keeps a working directory');
  assert.equal(projectEnvelope(env, 'local'), env, 'Local is the trace as recorded');
});

test('every built-in sample opens in its own format: USF, ATIF 1.8 and HF STS', () => {
  const formats = SAMPLE_TRACES.map((sample) => {
    const trace = loadTraceText(sample.text, sample.filename, 'sample');
    const reader = toThreadMessages(trace.envelopes[0].session, 'reader');
    assert.ok(reader.some((m) => m.role === 'user'), `${sample.filename} shows a prompt`);
    assert.ok(reader.some((m) => m.role === 'assistant'), `${sample.filename} shows a reply`);
    return trace.format;
  });
  assert.deepEqual(formats, ['usf', 'atif', 'sts']);
});

test('the composition bar follows the timeline: one slice per kind of text, with usage and tool outcomes', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const c = traceComposition(env.session);
  assert.deepEqual(
    c.slices.map((s) => [s.category, s.item.id, s.rolledBack]),
    [
      ['prompt', 'u1', false],
      ['reply', 'draft', true],
      ['context', 'sys1', false],
      ['thinking', 'a1', false],
      ['reply', 'a1', false],
      ['tool', 'a1', false],
      ['tool', 'a2', false],
      ['subagent', 'a2', false],
      ['reply', 'a3', false],
      ['prompt', 'u2', false],
      ['reply', 'a4', false],
    ],
  );
  assert.equal(c.slices[0].weight, 5, '"Find the flaky test" is 19 characters, about 5 tokens');
  assert.equal(c.tools.total, 2);
  assert.equal(c.tools.failed, 1);
  assert.equal(c.tools.firstFailed.item.id, 'a1', 'the failure note jumps to the message with the failed call');
  assert.equal(c.firstRolledBack.item.id, 'draft');
  assert.deepEqual(c.usage, { input: 1200, cached: 0, output: 80 });
  assert.equal(c.items, 8);
  assert.equal(c.rolledBack, 1);
  assert.equal(c.total, Object.values(c.totals).reduce((a, b) => a + b, 0));
});

test('token estimates count CJK characters one each and other text four characters a token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('你好abcd'), 3);
});

test('a long run of the same kind folds into one slice so the bar stays legible', () => {
  const calls = Array.from({ length: 120 }, (_, i) => ({
    type: 'assistant', id: `a${i}`,
    content: [{ type: 'tool_call', id: `c${i}`, name: 'Read', input: { file_path: `f${i}.ts` }, result: { content: 'x'.repeat(40) } }],
  }));
  const { envelopes: [env] } = loadTraceText(
    JSON.stringify(envelope([turn([{ type: 'user', id: 'u', content: 'read everything' }, ...calls])])),
    'long.usf.json',
    'file',
  );
  const c = traceComposition(env.session);
  assert.deepEqual(c.slices.map((s) => s.category), ['prompt', 'tool']);
  assert.equal(c.tools.total, 120);
});

test('a session with too many slices for the bar is drawn as a fixed number of columns over the same text', () => {
  const items = Array.from({ length: 300 }, (_, i) => (i % 2
    ? { type: 'assistant', id: `a${i}`, content: i === 151 ? 'x'.repeat(4000) : 'done' }
    : { type: 'user', id: `u${i}`, content: 'next' }));
  const { columns, total } = traceComposition({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't1', items: items.slice(0, 200) }, { id: 't2', items: items.slice(200) }] });
  assert.equal(columns.length, 48);
  assert.equal(columns.reduce((n, column) => n + column.weight, 0), total, 'no text is left out');
  for (const dimension of ['kind', 'model', 'action']) {
    assert.ok(columns.every((column) => column.weight === Object.values(column.by[dimension]).reduce((n, weight) => n + weight, 0)), dimension);
  }
  const tallest = columns.reduce((x, y) => (y.weight > x.weight ? y : x));
  assert.equal(tallest.heaviest.item.id, 'a151', 'a column jumps to its heaviest message');
  assert.deepEqual([columns[0].firstTurn, columns.at(-1).lastTurn], [1, 2]);

  const { envelopes: [short] } = loadTraceText(richText, 'demo.usf.json', 'file');
  assert.equal(traceComposition(short.session).columns, undefined, 'a short session keeps its bar');
});

test('a session breaks down by the model that wrote it and by what its tools did, subagents included', () => {
  const call = (id, name, input, extra = {}) => ({ type: 'tool_call', id, name, input, result: { content: 'x'.repeat(400) }, ...extra });
  const say = (id, model, content, usage) => ({ type: 'assistant', id, model, content, ...(usage ? { usage } : {}) });
  const agent = { kind: 'agent', id: 'r', model: 'small', items: [
    { type: 'user', id: 'r1', content: 'look' },
    { type: 'assistant', id: 'r2', content: [call('rc', 'Grep', { pattern: 'x' })], usage: { input: 300, output: 3 } },
  ] };
  const c = traceComposition({ usf: 1, id: 's', harness: { name: 'x' }, turns: [
    { id: 't1', items: [
      { type: 'user', id: 'u1', content: 'go' },
      // One model call recorded as two items, each with the usage of the whole call.
      say('a1', 'big', [{ type: 'reasoning', text: 'hm' }], { input: 1000, output: 10 }),
      say('a2', 'big', [call('c1', 'Bash', { command: 'ls' }), call('c2', 'Agent', { prompt: 'look' }, { runs: [agent] })], { input: 1000, output: 10 }),
    ] },
    { id: 't2', items: [{ type: 'user', id: 'u2', content: 'go on' }, say('a3', 'vendor/other', 'done', { input: 2000, output: 20 }), say('a4', '<synthetic>', 'cut off')] },
  ] });
  assert.deepEqual(c.usage, { input: 3300, cached: 0, output: 33 }, 'a call counts once, and so does a subagent');
  assert.equal(c.calls, 3, 'two main-agent calls (one recorded across two items) plus one subagent call');
  assert.deepEqual(c.models.map((m) => [m.label, m.input, m.output]), [['other', 2000, 20], ['big', 1000, 10], ['small', 300, 3]]);
  assert.deepEqual(c.dimensions.model.map((s) => s.label), ['big', 'small', 'other', 'Model not recorded', 'Prompts and context']);
  assert.deepEqual(c.dimensions.action.map((s) => s.label), ['Commands', 'Search and web', 'Other tools', 'Not tool calls']);
  for (const [dimension, series] of Object.entries(c.dimensions)) {
    assert.equal(series.reduce((n, s) => n + s.weight, 0), c.total, `${dimension} accounts for all text`);
  }
  assert.equal(c.models.find((m) => m.label === 'small').tone, c.dimensions.model.find((s) => s.label === 'small').tone, 'a model has one colour');
});

test('a session of one model offers no breakdown by model, and one of many folds the smallest', () => {
  const session = (models) => ({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't', items: models.map((model, i) => ({ type: 'assistant', id: `a${i}`, model, content: 'x'.repeat(400 - i * 40), usage: { input: 100 - i, output: 1 } })) }] });
  const one = traceComposition(session(['m', 'm']));
  assert.equal(one.dimensions.model, undefined);
  assert.equal(one.models.length, 1);
  const many = traceComposition(session(['a', 'b', 'c', 'd', 'e', 'f', 'g']));
  assert.deepEqual(many.dimensions.model.map((s) => s.label), ['a', 'b', 'c', 'd', '3 other models']);
  assert.equal(many.models.reduce((n, m) => n + m.input, 0), many.usage.input);
});

test('thinking tokens are summed per model, and an unreported count is not taken for zero', () => {
  const say = (id, model, usage) => ({ type: 'assistant', id, model, content: id, usage });
  const { models } = traceComposition({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't', items: [
    say('a', 'full', { input: 900, output: 50, reasoning: 30 }),
    say('b', 'full', { input: 900, output: 40, reasoning: 0 }),
    say('c', 'some', { input: 90, output: 50, reasoning: 20 }),
    say('d', 'some', { input: 90, output: 60 }),
    say('e', 'none', { input: 9, output: 5 }),
  ] }] });
  assert.deepEqual(models.map((m) => [m.label, m.thinking]), [
    ['full', { tokens: 30, partial: false }],
    ['some', { tokens: 20, partial: true }],
    ['none', undefined],
  ]);
});

test('thinking counts as reported, while the chart draws only the text there is', () => {
  const think = (text) => ({ type: 'reasoning', text });
  const say = (id, content, usage) => ({ type: 'assistant', id, model: 'm', content, ...(usage ? { usage } : {}) });
  const measure = (items) => {
    const c = traceComposition({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't', items }] });
    for (const series of Object.values(c.dimensions)) assert.equal(series.reduce((n, s) => n + s.weight, 0), c.total);
    const thinking = c.dimensions.kind.find((s) => s.label === 'Thinking');
    return [thinking?.weight, thinking?.drawn, c.slices.filter((s) => s.category === 'thinking').reduce((n, s) => n + s.weight, 0)];
  };
  const text = 'a short summary of a long thought';
  const est = estimateTokens(text);
  const usage = { input: 1000, output: 900, reasoning: 800 };

  assert.deepEqual(measure([say('a', [think(text)], usage)]), [800, est, est], 'text and count on one item');
  assert.deepEqual(measure([say('a', [think(text)]), say('b', 'done', usage)]), [800, est, est], 'text just before the item with the count');
  assert.deepEqual(measure([say('a', 'done', usage), say('b', [think(text)], usage)]), [800, est, est], 'one call recorded as two items');
  assert.deepEqual(measure([say('a', 'done', usage)]), [800, 0, 0], 'a count without any text');
  assert.deepEqual(measure([say('a', [think(text)], { input: 1000, output: 900 })]), [est, est, est], 'no count: the estimate stands');
  assert.deepEqual(measure([say('a', [think(text)], { ...usage, reasoning: 0 })]), [est, est, est], 'a zero beside thinking text is not a count');
  assert.deepEqual(measure([say('a', [think(text)]), { type: 'user', id: 'u', content: 'go on' }, say('b', 'done', usage)]), [800 + est, est, est], 'text from before a prompt belongs to another call');

  const agent = { kind: 'agent', id: 'r', model: 'm', items: [say('c', [think(text)], usage)] };
  const { totals } = traceComposition({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't', items: [{ type: 'run', id: 'x', run: agent }] }] });
  assert.deepEqual([totals.thinking, totals.subagent], [0, 800], 'a subagent keeps its own thinking');
});

test('cached tokens the trace does not mention are unknown, not zero', () => {
  const session = (usage) => ({ usf: 1, id: 's', harness: { name: 'x' }, turns: [{ id: 't', items: [{ type: 'assistant', id: 'a', content: 'hi', usage }] }] });
  assert.equal(traceComposition(session({ input: 10, output: 1 })).cacheReported, false);
  assert.equal(traceComposition(session({ input: 10, cached: 0, output: 1 })).cacheReported, true);
});

test('model call count deduplicates split items, skips zero-token stubs, and counts separate turns', () => {
  const session = {
    usf: 1, id: 's', harness: { name: 'x' },
    turns: [
      { id: 't1', items: [
        { type: 'user', id: 'u1', content: 'first' },
        { type: 'assistant', id: 'a1', model: 'm', content: [{ type: 'reasoning', text: 'think' }], usage: { input: 500, cached: 400, output: 20 } },
        { type: 'assistant', id: 'a2', model: 'm', content: 'reply', usage: { input: 500, cached: 400, output: 20 } },
        { type: 'assistant', id: 'a3', model: 'm', content: 'stub', usage: { input: 0, output: 0 } },
      ] },
      { id: 't2', items: [
        { type: 'user', id: 'u2', content: 'second' },
        { type: 'assistant', id: 'a4', model: 'm', content: 'same usage on a new turn', usage: { input: 500, cached: 400, output: 20 } },
      ] },
    ],
  };
  const c = traceComposition(session);
  assert.equal(c.calls, 2);
  assert.deepEqual(c.usage, { input: 1000, cached: 800, output: 40 });
});

test('token counts stay short at every size', () => {
  assert.deepEqual([950, 53_600, 700_400, 999_600, 16_183_000, 127_792_007].map(formatTokens), ['950', '53.6k', '700k', '1.0M', '16.2M', '128M']);
});

test('an item is labelled by the part of its id that differs from the next one', () => {
  const uuid = '33fae353-7c75-49bf-a37e-62dd9230a382';
  const config = `config-${'0772'.repeat(16)}:${uuid}`;
  assert.equal(itemLabel(`codex:${uuid}:000018`, `codex:${uuid}`), '000018');
  assert.equal(itemLabel(`${config}:d47c444d-ef57-46c9-81ff-9aa6bec62cd2`, config), 'd47c444d');
  assert.equal(itemLabel(`agy:${uuid}:L000003:3-tools`, `agy:${uuid}`), 'L000003:3');
  assert.equal(itemLabel(`pi:${uuid}:entry:000003:message:block:0001`, `pi:${uuid}`), '000003:0001');
  assert.equal(itemLabel('u1', 's'), 'u1');
  assert.ok(itemLabel('x'.repeat(180), 's').length <= 20, 'no id can stretch the page');
});

test('opening an empty or unreadable file fails with a message naming the file', () => {
  assert.throws(() => loadTraceText('  \n', 'empty.usf.json', 'file'), /empty\.usf\.json is empty/);
  assert.throws(() => loadTraceText('{"schema_version":"ATIF-v1.8",', 'broken.atif.json', 'file'), /ATIF|JSON/);
});

test('a CLI preload is validated like an opened file', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const respond = (body, ok = true, type = 'application/json') => {
    globalThis.fetch = async () => ({ ok, headers: new Headers({ 'content-type': type }), json: async () => body });
  };

  respond({ filename: 'recent.usf.jsonl', envelopes: [envelope(richTurns)] });
  const loaded = await fetchPreload();
  assert.equal(loaded.origin, 'preload');
  assert.equal(loaded.filename, 'recent.usf.jsonl');
  assert.equal(loaded.envelopes[0].session.id, 'sess-1');
  assert.equal(loaded.format, 'usf');

  respond({ filename: 'run.atif.json', format: 'atif', envelopes: [envelope(richTurns)] });
  assert.equal((await fetchPreload()).format, 'atif', 'the file the CLI read, not how it was sent');

  respond({ envelopes: [{ session: { usf: 1, id: 'x', harness: { name: 'h' }, turns: [{ id: 'lt1_bogus', items: 'nope' }] } }] });
  await assert.rejects(fetchPreload());

  respond({}, false);
  assert.equal(await fetchPreload(), null, 'no preload next to the viewer: samples stand in');

  respond('<!doctype html>', true, 'text/html');
  assert.equal(await fetchPreload(), null, 'an index.html fallback is not a preload');
});

let rendererPromise;
function renderer() {
  rendererPromise ??= (async () => {
    const { build } = await import('vite');
    const outDir = makeTempDir('obelisk-usf-viewer-ssr-');
    await build({
      configFile: join(viewerDir, 'vite.config.ts'),
      root: viewerDir,
      logLevel: 'silent',
      ssr: { noExternal: true },
      build: {
        ssr: ssrEntry,
        outDir,
        emptyOutDir: true,
        copyPublicDir: false,
        rollupOptions: { output: { entryFileNames: 'ssr-entry.mjs' } },
      },
    });
    return import(pathToFileURL(join(outDir, 'ssr-entry.mjs')).href);
  })();
  return rendererPromise;
}

test('Reader shows the prompt and the answer, and keeps tool output folded away until opened', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const html = renderTrace(richText, 'demo.usf.json', 'reader');
  assert.match(html, /Find the flaky test/);
  assert.match(html, /FINAL-ANSWER: commit abc made the test flaky\./);
  assert.match(html, /<span>Worked for 8\.4s<\/span><span class="process-detail">2 steps, 1 subagent, 1 failed<\/span>/);
  assert.doesNotMatch(html, /TOOL-OUTPUT-1/, 'tool output is inside the closed process fold');
  assert.doesNotMatch(html, /Abandoned draft answer/);
  assert.doesNotMatch(html, /lt1_/, 'Reader shows no content hashes');

  // Turns without duration show failed count inline only when calls failed; Overview omits tool-call failure banners.
  const twoTurns = envelope([
    turn([
      { type: 'user', id: 'u1', content: 'run' },
      {
        type: 'assistant', id: 'a1',
        content: [
          { type: 'tool_call', id: 'ok1', name: 'Bash', input: { command: 'ls' }, result: { content: 'ok' } },
          { type: 'tool_call', id: 'err1', name: 'Bash', input: { command: 'false' }, result: { content: 'fail', error: true } },
          { type: 'text', text: 'First done.' },
        ],
      },
    ]),
    turn([
      { type: 'user', id: 'u2', content: 'again' },
      {
        type: 'assistant', id: 'a2',
        content: [
          { type: 'tool_call', id: 'ok2', name: 'Bash', input: { command: 'ls' }, result: { content: 'ok' } },
          { type: 'text', text: 'Second done.' },
        ],
      },
    ]),
  ]);
  const twoTurnsHtml = renderTrace(JSON.stringify(twoTurns), 'two.usf.json', 'reader');
  assert.match(twoTurnsHtml, /<span>2 steps, 1 failed<\/span>/);
  assert.match(twoTurnsHtml, /<span>1 step<\/span>/);
  assert.doesNotMatch(twoTurnsHtml, /0 failed/);

  const inspector = renderTrace(richText, 'demo.usf.json', 'inspector');
  assert.match(inspector, /Abandoned draft answer/);
  assert.match(inspector, /Rolled back/);
  assert.match(inspector, /lt1_/);
  assert.match(renderTrace(richText, 'demo.usf.json', 'inspector', 'published'), /pt1_/);
});

test('every message and every code block offers one-click copy', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const reader = renderTrace(richText, 'demo.usf.json', 'reader');
  assert.equal(reader.match(/aria-label="Copy message"/g)?.length, 4, 'two prompts and two replies');
  const atif = SAMPLE_TRACES.find((t) => t.filename.endsWith('.atif.json'));
  const html = renderTrace(atif.text, atif.filename, 'reader');
  assert.match(html, /<div class="code-head"><span>python<\/span><button[^>]*aria-label="Copy code"/);
});

test('an opened tool card separates input from output and says each thing once', { timeout: 120_000 }, async () => {
  const { renderToolBody } = await renderer();
  const shell = renderToolBody('Bash', { command: 'npm test' }, 'ok 1');
  assert.match(shell, /band-in.*npm test.*band-out.*ok 1/s);
  assert.equal(shell.match(/aria-label="Copy (input|output)"/g).length, 2);

  const read = renderToolBody('Read', { file_path: 'src/a.ts' }, '1\tconst a = 1;');
  assert.doesNotMatch(read, /src\/a\.ts|band-in/, 'the header already names the file');
  assert.match(read, /const a = 1;/);

  assert.match(renderToolBody('Bash', { command: 'x' }, 'boom', true), /band-err.*boom/s);
  assert.match(renderToolBody('mystery', { a: 1 }, 'done'), /band-label">Input<.*band-label">Output</s);

  const long = renderToolBody('Bash', { command: 'x' }, Array.from({ length: 90 }, (_, i) => `line-${i}`).join('\n'));
  assert.match(long, /Show all 90 lines/);
  assert.doesNotMatch(long, /line-89/);

  const hostile = '<img src=x onerror=alert(1)>';
  for (const [name, input] of [['Bash', { command: hostile }], ['Edit', { file_path: 'a', old_string: 'b', new_string: hostile }], ['mystery', { a: hostile }]]) {
    assert.doesNotMatch(renderToolBody(name, input, hostile), /<img/, `${name} renders trace text as text`);
  }
});

test('plans, questions, programs and leftover arguments each have their own rendering', { timeout: 120_000 }, async () => {
  const { renderToolBody } = await renderer();
  const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const plan = renderToolBody('update_plan', { plan: [{ step: 'Map', status: 'completed' }, { step: 'Build', status: 'in_progress' }] }, 'OK');
  assert.match(plan, /aria-label="Done".*Map.*aria-label="In progress".*Build/s);
  assert.doesNotMatch(text(plan), /OK/, 'a bare OK adds nothing to the plan above it');
  assert.match(text(renderToolBody('update_plan', { plan: [{ step: 'Map' }] }, 'OK', true)), /OK/, 'a failed call keeps every word');
  assert.match(text(renderToolBody('todo', { action: 'toggle', id: 1 }, '{"todos":[{"id":1,"text":"Map","done":true}]}')), /Map/);
  assert.match(text(renderToolBody('question', { questions: [{ question: 'Which?', options: [{ label: 'A', description: 'First' }] }] })), /Which\? A First/);
  assert.match(text(renderToolBody('Bash', { command: 'ls', cwd: '/a', sandbox: 'off' })), /ls in \/a sandbox: off/);
  const two = renderToolBody('exec', 'text(await tools.exec_command({cmd:"one"}));text(await tools.exec_command({cmd:"two"}))',
    JSON.stringify([{ type: 'input_text', text: 'Script completed\nWall time 1 seconds\nOutput:\n' }, { type: 'input_text', text: 'first' }, { type: 'input_text', text: 'second' }]));
  assert.match(text(two), /\$ one first.*\$ two second/, 'each output follows its own command');
  assert.match(text(renderToolBody('call_mcp_tool', { ServerName: 's', ToolName: 't', Arguments: { alpha: 1 } })), /&quot;alpha&quot; : 1/);
});

test('an opened subagent reads as a conversation and does not repeat its closing words', { timeout: 120_000 }, async () => {
  const { renderRunBody } = await renderer();
  const run = { kind: 'agent', id: 'r', items: [{ type: 'assistant', id: 'm', content: [{ type: 'text', text: 'All clear.' }] }] };
  const same = renderRunBody({ run, task: 'Audit it', result: 'All clear.\n', failed: false });
  assert.match(same, /bubble.*Audit it.*NESTED-THREAD/s);
  assert.doesNotMatch(same, /Returned/);
  assert.match(renderRunBody({ run, task: 'Audit it', result: 'Keep it.', failed: false }), /Returned.*Keep it\./s);
});

test('a run shows a summary in the thread and keeps its conversation for the window', { timeout: 120_000 }, async () => {
  const agent = (content) => ({ kind: 'agent', id: 'solo', name: 'Auditor', items: [{ type: 'assistant', id: 'm', content }] });
  const chatty = agent([
    { type: 'text', text: 'NESTED-NARRATION' },
    { type: 'tool_call', id: 'n1', name: 'Bash', input: { command: 'nested-command' }, result: { content: 'ok' } },
    { type: 'text', text: 'All **clear** in `src`.' },
  ]);
  const { renderTrace } = await renderer();
  const html = renderTrace(JSON.stringify(envelope([turn([{ type: 'user', id: 'u', content: 'go' }, { type: 'run', id: 'r', run: chatty }])])), 'run.usf.json', 'reader');
  assert.match(html, /aria-haspopup="dialog".*Auditor.*All clear in src\./s);
  assert.doesNotMatch(html, /NESTED-NARRATION|nested-command|<dialog/);

  assert.equal(runSummary(chatty, 'Returned text', 'Task'), 'Returned text');
  assert.equal(runSummary(chatty, '{"ok":true}', 'Task'), 'All clear in src.', 'structured output gives way to the last reply');
  assert.equal(runSummary(agent([]), undefined, 'Task'), 'Task');
  assert.equal(runSummary(agent([]), '  ', undefined), undefined);
});

test('the page separates facts with space and commas, never a middle dot', { timeout: 120_000 }, async () => {
  const { renderTrace, renderInspector } = await renderer();
  for (const sample of SAMPLE_TRACES) {
    for (const html of [
      renderTrace(sample.text, sample.filename, 'reader'),
      renderTrace(sample.text, sample.filename, 'inspector'),
      renderInspector(sample.text, sample.filename, 'local'),
      renderInspector(sample.text, sample.filename, 'published'),
    ]) {
      assert.doesNotMatch(html, /\u00b7/, `${sample.filename} renders a middle dot`);
    }
  }
});

test('overview distinguishes transcript size from cumulative model usage across single and multi-model traces', { timeout: 120_000 }, async () => {
  const { renderInspector } = await renderer();
  const singleCached = envelope([turn([
    { type: 'user', id: 'u1', content: 'hi' },
    { type: 'assistant', id: 'a1', model: 'gemini-4-neon-xhigh', content: 'done', usage: { input: 1000, cached: 950, output: 50 } },
  ])]);
  const htmlSingleCached = renderInspector(JSON.stringify(singleCached), 'single-cached.usf.json', 'local');
  assert.match(htmlSingleCached, /class="ov-unit">in transcript</);
  assert.match(htmlSingleCached, /Model usage<b>1\.1k<\/b>/);
  assert.match(htmlSingleCached, /class="meter-aside"[^>]*>1 call, 95% cached</);
  assert.match(htmlSingleCached, /tone-cached/);
  assert.doesNotMatch(htmlSingleCached, /\u00b7/);

  const singleUncached = envelope([turn([
    { type: 'user', id: 'u1', content: 'hi' },
    { type: 'assistant', id: 'a1', model: 'm1', content: 'one', usage: { input: 1000, output: 50 } },
    { type: 'assistant', id: 'a2', model: 'm1', content: 'two', usage: { input: 2000, output: 50 } },
  ])]);
  const htmlSingleUncached = renderInspector(JSON.stringify(singleUncached), 'single-uncached.usf.json', 'local');
  assert.match(htmlSingleUncached, /class="meter-aside"[^>]*>2 calls</);
  assert.doesNotMatch(htmlSingleUncached, /meter-track/, 'single model without cache reporting keeps no bar');

  const multiCached = envelope([turn([
    { type: 'user', id: 'u1', content: 'hi' },
    { type: 'assistant', id: 'a1', model: 'claude-opus-4-5', content: 'main', usage: { input: 8000, cached: 7600, output: 200, reasoning: 100 } },
    { type: 'assistant', id: 'a2', model: 'claude-haiku-4-5', content: 'helper', usage: { input: 2000, cached: 1800, output: 50 } },
  ])]);
  const htmlMultiCached = renderInspector(JSON.stringify(multiCached), 'multi-cached.usf.json', 'local');
  assert.match(htmlMultiCached, /Model usage<b>10\.3k<\/b>/);
  assert.match(htmlMultiCached, /class="meter-aside"[^>]*>2 calls, 94% cached</);
  assert.match(htmlMultiCached, /series-1.*series-2/s, 'multi-model bar stays per-model share');
  assert.match(htmlMultiCached, /<th scope="col">Share<\/th>/);
  assert.doesNotMatch(htmlMultiCached, /\u00b7/);

  const richInspector = renderInspector(richText, 'demo.usf.json', 'local');
  assert.doesNotMatch(richInspector, /tool calls? failed/, 'Overview leaves tool-call failures to the turn process summary');
  assert.match(richInspector, /1 item rolled back/, 'rolled-back slices stay explained in Local overview');
});

test('the head tells machine and working directory only while they exist, and the session id only among the raw records', { timeout: 120_000 }, async () => {
  const { renderHead, renderInspector } = await renderer();
  const local = renderHead(richText, 'demo.usf.json', 'local', false);
  assert.match(local, /title="[^"]* on dev-box"/);
  assert.match(local, /title="\/home\/dev\/demo"/, 'the full working directory is one hover away');
  assert.doesNotMatch(local, /title="Copy /);
  assert.match(renderHead(richText, 'demo.usf.json', 'local', true), /title="Copy /);
  const published = renderHead(richText, 'demo.usf.json', 'published', true) + renderInspector(richText, 'demo.usf.json', 'published');
  assert.doesNotMatch(published, /dev-box|m-1|\/home\/dev/, 'nothing about the machine survives publishing');
  assert.match(published, /pt1_/);
});

test('the start page says how to open a trace and offers every sample as a sample', { timeout: 120_000 }, async () => {
  const { renderStart } = await renderer();
  const html = renderStart(SAMPLE_TRACES);
  assert.match(html, /Drop a trace/);
  assert.match(html, /Open file/);
  assert.match(html, /Or look at a sample/);
  assert.equal(html.match(/class="start-sample"/g)?.length, SAMPLE_TRACES.length);
});

test('every built-in harness shows its own mark, except those without a Lobe icon', { timeout: 120_000 }, async () => {
  const { renderHead } = await renderer();
  const unmarked = createBuiltinProviderRegistry({}, { homeDir: makeTempDir('obelisk-usf-viewer-home-') }).list()
    .map((provider) => provider.name)
    .filter((name) => {
      const trace = { ...envelope([turn([{ type: 'user', id: 'u', content: 'go' }])]) };
      trace.session = { ...trace.session, harness: { name } };
      return !renderHead(JSON.stringify(trace), 'h.usf.json', 'local', false).includes('harness-mark');
    });
  assert.deepEqual(unmarked.sort(), ['alma', 'dsbot', 'omp']);
});

test('trace text renders as text: HTML, javascript: links and remote images in a trace never become markup', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const doc = envelope([
    turn([
      { type: 'user', id: 'u1', content: `prompt ${payload}` },
      { type: 'assistant', id: 'a1', content: `answer ${payload}\n\n[click](javascript:alert(3)) ![tracker](https://evil.example/pixel.png)` },
    ]),
  ]);
  doc.session.title = `title ${payload}`;
  const html = renderTrace(JSON.stringify(doc), 'xss.usf.json', 'reader');
  assert.doesNotMatch(html, /<img/i, 'no image element from trace text');
  assert.doesNotMatch(html, /<script/i, 'no script element from trace text');
  assert.doesNotMatch(html, /javascript:/i, 'unsafe link target is dropped');
  assert.doesNotMatch(html, /evil\.example/, 'remote image URL is not requested');
  assert.match(html, /prompt &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, 'the prompt shows the payload as text');
  assert.match(html, /answer &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, 'the answer shows the payload as text');
  assert.match(html, /\[image: tracker\]/);
  assert.match(html, /title &lt;img/);
});

test('long code is split into parts that together are the whole text', () => {
  const whole = (parts) => parts.map((part) => part.pieces.join('')).join('\n');
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  const wide = 'x'.repeat(3999) + '😀'.repeat(5000);
  for (const text of ['', 'one', 'a\n\nb', lines.join('\n'), wide, ['{', wide, ...lines, wide, wide, '}'].join('\n'), `${lines.join('\n')}\n`]) {
    const parts = codeParts(text);
    assert.equal(whole(parts), text);
    assert.equal(parts.reduce((n, part) => n + part.lines, 0), text.split('\n').length);
    for (const piece of parts.flatMap((part) => part.pieces)) {
      assert.ok(piece.length <= 8000);
      assert.ok(piece.isWellFormed(), 'no emoji is cut in half');
    }
  }
});

test('a message that reads the same under another profile stays the same object', () => {
  const session = {
    usf: 1, id: 's', harness: { name: 'x' },
    turns: [
      { id: 'lt1_a', items: [{ type: 'user', id: 'u1', content: 'hi' }, { type: 'assistant', id: 'a1', content: 'hello' }] },
      { id: 'lt1_b', items: [{ type: 'user', id: 'u2', content: 'more' }, { type: 'assistant', id: 'a2', content: 'sure', cwd: '/home/me' }] },
    ],
  };
  const local = toThreadMessages(session, 'inspector');
  const { session: shared } = projectEnvelope({ session }, 'published');
  assert.notEqual(shared.turns[0].id, session.turns[0].id);
  const next = toThreadMessages(shared, 'inspector');
  const kept = keepUnchanged(local, next);
  assert.deepEqual(kept, next, 'it shows the new profile');
  const same = kept.map((message, i) => message === local[i]);
  assert.deepEqual(same, [true, true, true, false], 'only the item that lost its cwd is new');
  assert.ok(keepUnchanged(local, toThreadMessages(session, 'inspector')).every((message, i) => message === local[i]));
  const edited = toThreadMessages({ ...session, turns: [session.turns[0], { id: 'x', items: [{ type: 'user', id: 'u2', content: 'other' }] }] }, 'inspector');
  assert.equal(keepUnchanged(local, edited)[2], edited[2], 'a changed message is replaced');

  // Removing a rolled-back draft mid-turn must not shift the ids of messages after it.
  const withDraft = {
    usf: 1, id: 's2', harness: { name: 'x' },
    turns: [{ id: 'lt1_d', items: [
      { type: 'user', id: 'u1', content: 'hi' },
      { type: 'assistant', id: 'draft', state: 'inactive', content: 'abandoned' },
      { type: 'assistant', id: 'a1', content: 'kept one' },
      { type: 'assistant', id: 'a2', content: 'kept two' },
    ] }],
  };
  const before = toThreadMessages(withDraft, 'inspector');
  const after = toThreadMessages(projectEnvelope({ session: withDraft }, 'published').session, 'inspector');
  const reused = keepUnchanged(before, after);
  assert.deepEqual(reused.map((message) => before.includes(message)), [true, true, true]);
});

test('overview clicks resolve the item and its neighbours within the same 1-based turn', () => {
  const usf = SAMPLE_TRACES.find((sample) => sample.filename.endsWith('.usf.json'));
  const { envelopes: [sample] } = loadTraceText(usf.text, usf.filename, 'sample');
  const comp = traceComposition(sample.session);
  assert.equal(comp.firstRolledBack.turnIndex, 2);
  const candidates = pickCandidates(sample.session.turns, comp.firstRolledBack);
  assert.equal(candidates[0], 'msg_a2_draft');
  assert.equal(candidates[1], 'msg_u2', 'falls back to the nearest visible item in turn 2');
  assert.ok(!candidates.includes('msg_u1'), 'never spills into another turn');

  const { envelopes: [rich] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const turn1Draft = traceComposition(rich.session).firstRolledBack;
  assert.equal(turn1Draft.turnIndex, 1);
  const turn1Candidates = pickCandidates(rich.session.turns, turn1Draft);
  assert.deepEqual(turn1Candidates.slice(0, 3), ['draft', 'u1', 'sys1']);
  assert.ok(!turn1Candidates.includes('u2'), 'turn 1 click never jumps to turn 2');
  assert.deepEqual(pickCandidates(rich.session.turns, { item: turn1Draft.item, turnIndex: 99 }), ['draft']);
});

test('untrusted names matching Object.prototype properties never corrupt composition, todos or summaries', { timeout: 120_000 }, async () => {
  const session = {
    usf: 1, id: 'proto', harness: { name: 'x' },
    turns: [turn([
      { type: 'assistant', id: 'a1', model: 'toString', content: 'hello world' },
      { type: 'assistant', id: 'a2', model: 'constructor', content: 'hello world' },
      { type: 'assistant', id: 'a3', model: 'claude', content: 'hello world' },
      { type: 'summary', id: 's1', kind: 'constructor', content: 'recap text' },
    ])],
  };
  const comp = traceComposition(session);
  const byModel = new Map(comp.dimensions.model.map((s) => [s.label, s]));
  assert.equal(byModel.get('toString')?.weight, 3);
  assert.equal(byModel.get('constructor')?.weight, 3);
  assert.equal(byModel.get('claude')?.weight, 3);
  assert.equal(seriesWeight(comp.slices[2].by.model, byModel.get('toString')), 0);

  assert.deepEqual(todoItems([{ content: 'check', status: 'constructor' }]), [{ text: 'check', status: 'pending' }]);

  const { renderTrace } = await renderer();
  const html = renderTrace(JSON.stringify(envelope(session.turns)), 'proto.usf.json', 'inspector');
  assert.match(html, /Constructor summary/);
});

test('the active session menu item selector matches aria-checked', () => {
  const css = readFileSync(join(viewerDir, 'src/styles.css'), 'utf8');
  assert.match(css, /\.menu-item\[aria-checked='true'\]/);
  assert.doesNotMatch(css, /\.menu-item\[aria-selected='true'\]/);
});

test('every corner radius comes from the --radius tokens', () => {
  const css = readFileSync(join(viewerDir, 'src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const values = [...css.matchAll(/(?<![\w-])border(?:-\w+)*-radius:\s*([^;}]+)/g)].map((match) => match[1].trim());
  assert.ok(values.length > 0);
  const byHand = values.filter((value) => {
    const rest = value.replace(/calc\(var\(--radius-\w+\) \+ \d+px\)|var\(--radius-\w+\)/g, '');
    return /[^\s0]/.test(rest);
  });
  assert.deepEqual(byHand, []);
  for (const [, name] of css.matchAll(/var\((--radius-\w+)\)/g)) assert.ok(css.includes(`${name}:`), `${name} is defined`);
});

test('every margin, padding and gap comes from the --space tokens', () => {
  const css = readFileSync(join(viewerDir, 'src/styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const spaces = [...css.matchAll(/(?<![\w-])((?:(?:row|column)-)?gap|(?:margin|padding)(?:-\w+)*):\s*([^;}]+)/g)].map((match) => `${match[1]}: ${match[2].trim()}`);
  assert.ok(spaces.length > 0);
  assert.deepEqual(spaces.filter((space) => /\dpx/.test(space)), []);
  for (const [, name] of css.matchAll(/var\((--space-[\w-]+)\)/g)) assert.ok(css.includes(`${name}:`), `${name} is defined`);
});

test('the built viewer is a relative-path static bundle with no inline script', () => {
  const dist = join(viewerDir, 'dist');
  assert.ok(existsSync(join(dist, 'index.html')), 'run `npm run build:viewer` first');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.match(ref, /^\.\/(?!\.)/, `${ref} must be relative so the viewer works under any path`);
    assert.ok(existsSync(join(dist, ref)), `${ref} is part of the build`);
  }
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script: the CLI serves the viewer with script-src \'self\'');

  const scripts = readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js'));
  assert.ok(scripts.length > 0);

  const assets = readdirSync(join(dist, 'assets'));
  const katexWoff2 = assets.filter((f) => f.startsWith('KaTeX_') && f.endsWith('.woff2'));
  assert.equal(katexWoff2.length, 20, 'all 20 KaTeX woff2 fonts (including KaTeX_Size3) are emitted as files');
  assert.deepEqual(
    assets.filter((f) => f.endsWith('.woff') || f.endsWith('.ttf')),
    [],
    'only modern woff2 fonts are shipped (no legacy woff/ttf)',
  );
  const cssAssets = assets.filter((f) => f.endsWith('.css')).map((f) => readFileSync(join(dist, 'assets', f), 'utf8')).join('\n');
  assert.doesNotMatch(cssAssets, /data:font\//i, 'no inlined data: fonts that default-src \'self\' CSP would block');
  const jsAssets = scripts.map((f) => readFileSync(join(dist, 'assets', f), 'utf8')).join('\n');
  assert.doesNotMatch(jsAssets, /createElement\(["'`]template["'`]\)/, 'KaTeX HTML parses in pure JS without template.innerHTML CSP violations');
});

test('pure assistant text renders inline and display LaTeX math across $, $$, \\(...\\) and \\[...\\]', { timeout: 120_000 }, async () => {
  const { renderTrace, renderRunBody } = await renderer();
  const doc = envelope([
    turn([
      { type: 'user', id: 'u1', content: 'Explain $x^2$ and \\(K_{34}\\)' },
      {
        type: 'assistant',
        id: 'a1',
        content: [
          { type: 'reasoning', text: 'Check $x^2$ and \\(K_{34}\\) first.' },
          {
            type: 'text',
            text: [
              '已核验 \\(K_{34},K_{36},K_{40}\\) 与奇素数 \\(q\\) 的 \\(K_{2q}\\) 无限族。',
              '',
              '当$n \\ge 2$时，取 $n$th 项于 $\\mathbb{R}^+$，价格常量记为 $\\$5$，行内双美元 $$x+1$$ 保持行内。',
              '',
              '| 方法 | 阶数 |',
              '| --- | --- |',
              '| 将 \\(O(n^2)\\) 降为 \\(O(n)\\) | \\(K_{10}\\) |',
              '',
              '\\[ E = mc^2 \\]',
              '',
              '$$a^2 + b^2 = c^2$$',
              '',
              '\\[',
              '\\sum_{i=1}^n i = \\frac{n(n+1)}{2}',
              '\\]',
            ].join('\n'),
          },
        ],
      },
      { type: 'system', id: 's1', kind: 'event', content: 'System $x^2$ and \\(q\\)' },
    ]),
  ]);

  const reader = renderTrace(JSON.stringify(doc), 'math.usf.json', 'reader');
  assert.match(reader, /class="katex"/, 'renders KaTeX markup for pure assistant text');
  assert.equal((reader.match(/class="katex-display"/g) ?? []).length, 3, 'all three standalone display equations render in display mode');
  assert.doesNotMatch(reader, /\(K_\{34\},K_\{36\},K_\{40\}\)/, 'bracket math does not degrade to literal parentheses');
  assert.match(reader, /Explain \$x\^2\$ and \\\(K_\{34\}\\\)/, 'user prompt stays verbatim plain text');

  const inspector = renderTrace(JSON.stringify(doc), 'math.usf.json', 'inspector');
  assert.match(inspector, /Check \$x\^2\$ and \\\(K_\{34\}\\\) first\./, 'thinking stays verbatim plain text');
  assert.match(inspector, /System \$x\^2\$ and \\\(q\\\)/, 'system events stay verbatim plain text');

  const run = { kind: 'agent', id: 'r', items: [{ type: 'assistant', id: 'm', content: 'Done.' }] };
  const proseReturn = renderRunBody({ run, task: 'Compute $x^2$', result: 'Answer is \\(O(n^2)\\).', failed: false });
  assert.match(proseReturn, /class="katex"/, 'subagent prose return renders math');
  assert.match(proseReturn, /Compute \$x\^2\$/, 'subagent task bubble stays plain text');
});

test('coding-agent prose, shell variables, currency, URLs and code blocks do not falsely trigger math', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const plainDoc = envelope([
    turn([
      {
        type: 'assistant',
        id: 'a1',
        content: [
          'Cost went from $5 to $10, or $19.99-$29.99, ($5) or $5$10, spend $ 5 or $ 10.',
          '',
          'Set $HOME and $PATH, pass $1 and $2, use ${USER} or $HOME/$USER and $FOO$BAR.',
          '',
          'Class Outer$Inner$Leaf at https://example.com/$a/$b stays plain.',
          '',
          'Inline code `$x^2$` and `\\(K_{34}\\)` and `$HOME`.',
          '',
          '```bash',
          'sed \'s/\\(foo\\)/bar/\' "$HOME" "$PATH"',
          'echo "$x^2$"',
          '```',
          '',
          '    echo $HOME $PATH',
        ].join('\n'),
      },
    ]),
  ]);

  const plainHtml = renderTrace(JSON.stringify(plainDoc), 'plain.usf.json', 'reader');
  assert.doesNotMatch(plainHtml, /class="katex"/, 'non-math dollars and code never trigger KaTeX');
  assert.match(plainHtml, /\$HOME and \$PATH/);
  assert.match(plainHtml, /\$1 and \$2/);
  assert.match(plainHtml, /\$\{USER\} or \$HOME\/\$USER and \$FOO\$BAR/);
  assert.match(plainHtml, /Outer\$Inner\$Leaf/);
  assert.match(plainHtml, /https:\/\/example\.com\/\$a\/\$b/);
  assert.match(plainHtml, /echo \$HOME \$PATH/, 'indented code block has no leaked backslashes');
  assert.doesNotMatch(plainHtml, /\\\$HOME/, 'escaped dollars do not leak backslashes into output');

  const mixedDoc = envelope([
    turn([
      {
        type: 'assistant',
        id: 'a1',
        content: 'Set $HOME, cost is $5, then verify $x^2 + 1$ and \\(K_{64}\\) beside `$PATH`.',
      },
    ]),
  ]);
  const mixedHtml = renderTrace(JSON.stringify(mixedDoc), 'mixed.usf.json', 'reader');
  assert.match(mixedHtml, /Set \$HOME, cost is \$5, then verify /);
  assert.equal((mixedHtml.match(/class="katex"/g) ?? []).length, 2, 'only the two real math spans render as KaTeX');
  assert.match(mixedHtml, /<code>\$PATH<\/code>/);
});

test('tool calls and structured or failed subagent outputs never render LaTeX math', { timeout: 120_000 }, async () => {
  const { renderToolBody, renderRunBody } = await renderer();
  const sample = 'Inline $x^2$ and \\(K_{34}\\) and $$a+b$$ and \\[E=mc^2\\]';
  for (const [name, input, output, failed] of [
    ['Bash', { command: `echo '${sample}'` }, sample, false],
    ['Read', { file_path: 'proof.tex' }, `1\t${sample}`, false],
    ['Edit', { file_path: 'proof.tex', old_string: '$x$', new_string: sample }, 'ok', false],
    ['Write', { file_path: 'proof.tex', content: sample }, 'ok', false],
    ['Grep', { pattern: '$x^2$', path: 'proof.tex' }, `proof.tex:1:${sample}`, false],
    ['update_plan', { plan: [{ step: sample, status: 'in_progress' }] }, sample, true],
    ['question', { questions: [{ question: sample, options: [{ label: '$a$', description: '\\(b\\)' }] }] }, sample, false],
    ['mystery', { formula: sample }, sample, false],
  ]) {
    const html = renderToolBody(name, input, output, failed);
    assert.doesNotMatch(html, /class="katex"/, `${name} tool card must never render KaTeX`);
    assert.match(html, /\$x\^2\$|\\\(K_\{34\}\\\)/, `${name} keeps LaTeX source verbatim`);
  }

  const run = { kind: 'agent', id: 'r', items: [{ type: 'assistant', id: 'm', content: 'Done.' }] };
  assert.doesNotMatch(renderRunBody({ run, result: JSON.stringify({ formula: sample }), failed: false }), /class="katex"/);
  assert.doesNotMatch(renderRunBody({ run, result: sample, failed: true }), /class="katex"/);
});

test('untrusted LaTeX in a trace cannot inject links, images, styles, or crash on macro bombs', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const doc = envelope([
    turn([
      {
        type: 'assistant',
        id: 'a1',
        content: [
          '$\\href{javascript:alert(1)}{click}$',
          '$\\url{https://evil.example}$',
          '$\\includegraphics{https://evil.example/pixel.png}$',
          '$\\htmlClass{evil-cls}{x}$',
          '$\\htmlStyle{background:url(https://evil.example)}{y}$',
          '$\\def\\a{\\a\\a}\\a$',
          '$\\frac{1}{$',
        ].join('\n\n'),
      },
    ]),
  ]);

  const html = renderTrace(JSON.stringify(doc), 'hostile-math.usf.json', 'reader');
  assert.doesNotMatch(html, /href="[^"]*javascript:/i, 'trust:false blocks \\href javascript links');
  assert.doesNotMatch(html, /<a\b[^>]*evil\.example/i, 'trust:false blocks \\url links');
  assert.doesNotMatch(html, /<img\b/i, 'trust:false blocks \\includegraphics');
  assert.doesNotMatch(html, /class="[^"]*evil-cls/i, 'trust:false blocks \\htmlClass');
  assert.doesNotMatch(html, /style="[^"]*url\(/i, 'trust:false blocks \\htmlStyle');
  assert.match(html, /katex-error/, 'macro bomb and malformed LaTeX degrade gracefully without throwing');
});

test('math preprocessing stays linear on large multi-line prose paragraphs', () => {
  const block = 'Set $HOME and \\foo and $5 on this line\n'.repeat(2500);
  const start = performance.now();
  const out = preprocessMath(block);
  const elapsed = performance.now() - start;
  assert.ok(out.includes('\\$HOME') && out.includes('\\$5'), 'escapes non-math dollars throughout the paragraph');
  assert.ok(elapsed < 100, `expected linear-time preprocessing (< 100ms), took ${elapsed.toFixed(1)}ms`);

  // Boundary check across multiple paragraphs with URLs, ordinals, and math.
  const multi = [
    'Check https://example.com/$a/$b and $HOME then $n$th term.',
    '',
    'Next line $PATH and $x^2 + 1$ plus \\(K_{34}\\).',
  ].join('\n');
  const multiOut = preprocessMath(multi);
  assert.match(multiOut, /https:\/\/example\.com\/\$a\/\$b/);
  assert.match(multiOut, /\\\$HOME then \$n\$th term\./);
  assert.match(multiOut, /\\\$PATH and \$x\^2 \+ 1\$ plus \$K_\{34\}\$\./);
});

test('cached KaTeX rehype plugin reuses repeated formulas, separates inline/display keys, and enforces LRU bounds', () => {
  let misses = 0;
  const plugin = createCachedKatexPlugin(
    { trust: false, strict: 'ignore', maxExpand: 1000, maxSize: 10 },
    { maxEntries: 2, maxTexLength: 64, onMiss: () => { misses += 1; } },
  );
  const transform = plugin();
  const fakeFile = { message() {} };
  const makeInline = (tex) => ({
    type: 'root',
    children: [{ type: 'element', tagName: 'code', properties: { className: ['language-math', 'math-inline'] }, children: [{ type: 'text', value: tex }] }],
  });
  const makeDisplay = (tex) => ({
    type: 'root',
    children: [{
      type: 'element',
      tagName: 'pre',
      properties: {},
      children: [{ type: 'element', tagName: 'code', properties: { className: ['language-math', 'math-display'] }, children: [{ type: 'text', value: tex }] }],
    }],
  });

  // First inline render is a miss; repeated renders hit cache.
  const a1 = makeInline('K_{34}');
  const a2 = makeInline('K_{34}');
  transform(a1, fakeFile);
  transform(a2, fakeFile);
  assert.equal(misses, 1, 'identical inline formula renders once');
  assert.equal(a1.children[0].properties.className[0], 'katex');
  assert.equal(a2.children[0].properties.className[0], 'katex');

  // Same TeX in display mode uses a distinct cache key and produces katex-display.
  const d1 = makeDisplay('K_{34}');
  transform(d1, fakeFile);
  assert.equal(misses, 2, 'display mode does not collide with inline cache entry');
  assert.equal(d1.children[0].properties.className[0], 'katex-display');

  // Touch inline K_{34} so display K_{34} becomes LRU, then insert a third formula to evict display K_{34}.
  transform(makeInline('K_{34}'), fakeFile);
  assert.equal(misses, 2, 'touching inline K_{34} hits cache');
  transform(makeInline('q'), fakeFile);
  assert.equal(misses, 3, 'third distinct formula misses and evicts LRU');
  transform(makeInline('K_{34}'), fakeFile);
  assert.equal(misses, 3, 'recently touched inline K_{34} remains cached');
  transform(makeDisplay('K_{34}'), fakeFile);
  assert.equal(misses, 4, 'evicted display K_{34} misses when requested again');

  // Oversized formula bypasses cache without evicting existing entries.
  const huge = 'x+'.repeat(40) + '1';
  transform(makeInline(huge), fakeFile);
  transform(makeInline(huge), fakeFile);
  assert.equal(misses, 6, 'oversized formulas are not cached');
  transform(makeInline('K_{34}'), fakeFile);
  assert.equal(misses, 6, 'oversized formula did not evict bounded cache entries');
});

test('the build carries the license of everything bundled in it', () => {
  const dist = join(viewerDir, 'dist');
  const sections = readFileSync(join(dist, 'THIRD_PARTY_LICENSES.md'), 'utf8').split(/^## /m).slice(1);
  assert.ok(sections.some((section) => section.startsWith('react - ')));
  assert.ok(sections.some((section) => section.startsWith('katex - ')));
  const bare = sections.filter((section) => !section.slice(section.indexOf('\n')).trim()).map((section) => section.split(' - ')[0]);
  assert.deepEqual(
    bare,
    ['@lobehub/icons-static-svg', 'rehype-katex', 'remark-math'],
    'packages that omit their license file from npm tarballs ship copies beside the bundle',
  );
  assert.match(readFileSync(join(dist, 'LICENSE-lobe-icons.txt'), 'utf8'), /MIT License\s+Copyright \(c\) \d+ LobeHub/);
  assert.match(readFileSync(join(dist, 'LICENSE-remark-math.txt'), 'utf8'), /MIT License\)\s+Copyright \(c\) \d+ Junyoung Choi/);
});

test('the viewer build refuses a Node builtin instead of shipping an empty stand-in', { timeout: 120_000 }, async () => {
  const { build } = await import('vite');
  await assert.rejects(
    build({
      configFile: join(viewerDir, 'vite.config.ts'),
      root: viewerDir,
      logLevel: 'silent',
      build: {
        outDir: makeTempDir('obelisk-usf-viewer-builtin-'),
        emptyOutDir: true,
        copyPublicDir: false,
        rollupOptions: { input: builtinEntry },
      },
    }),
    /imports the Node builtin "node:path"/,
  );
});
