// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Bidirectional USF v1 <-> Harbor ATIF 1.8 & Hugging Face STS-Format tests.

import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix as pathPosix, win32 as pathWin32 } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createDeepseekProvider } from '../packages/core/src/providers/deepseek.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import {
  USF_VERSION,
  assembleUsf,
  normalizeUsfCwd,
  publishedUsf,
  validateUsf,
} from '../packages/core/src/usf.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-codec.ts';
import {
  detectTraceFormat,
  fromAtif,
  fromHfSts,
  parseTraceText,
  serializeTrace,
  serializeUsfTraceChunks,
  toAtif,
  toHfSts,
  toHfStsLines,
} from '../packages/core/src/usf-interop.ts';
import { writeTextFileAtomic } from '../packages/core/src/trace-io.ts';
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
  const root = makeTempDir('obelisk-interop-pi-');
  mkdirSync(join(root, 'project'));
  copyFileSync(fixture(`pi/${name}.jsonl`), join(root, 'project', 'session.jsonl'));
  return recordsOf(createPiProvider({ rootDir: root }));
}

function codexRecords() {
  const root = makeTempDir('obelisk-interop-codex-');
  mkdirSync(join(root, 'sessions'));
  copyFileSync(fixture('codex/real-rollout-structural-sanitized.jsonl'), join(root, 'sessions', 'rollout.jsonl'));
  return recordsOf(createCodexProvider({ rootDir: root }));
}

function deepseekRecords() {
  const root = join(makeTempDir('obelisk-interop-deepseek-'), 'sessions');
  cpSync(fixture('deepseek/sessions'), root, { recursive: true });
  return recordsOf(createDeepseekProvider({ rootDir: root }));
}

function makeRichClaudeEnvelope() {
  const items1 = [
    {
      type: 'system',
      id: 'sys_ctx',
      at: '2026-04-10T10:00:00.000Z',
      kind: 'context',
      skill: 'brainstorming',
      meta: true,
      content: 'Skill instructions loaded',
    },
    {
      type: 'user',
      id: 'u1',
      at: '2026-04-10T10:00:01.000Z',
      cwd: '/Users/dev/Code/quiet-zero',
      content: [
        { type: 'text', text: 'Inspect auth and run workflow' },
        {
          type: 'image',
          media_type: 'image/png',
          blob: { sha256: 'a'.repeat(64), bytes: 4096 },
        },
        {
          type: 'file',
          media_type: 'audio/wav',
          blob: { sha256: 'b'.repeat(64), bytes: 8192 },
        },
        {
          type: 'file',
          media_type: 'application/pdf',
          blob: { sha256: 'c'.repeat(64), bytes: 16384 },
        },
      ],
    },
    {
      type: 'assistant',
      id: 'a1_inactive',
      at: '2026-04-10T10:00:02.000Z',
      parent: 'u1',
      state: 'inactive',
      model: 'claude-opus-4-6',
      content: 'discarded branch answer',
    },
    {
      type: 'assistant',
      id: 'a1',
      at: '2026-04-10T10:00:03.000Z',
      parent: 'u1',
      cwd: '/Users/dev/Code/quiet-zero/packages/core',
      model: 'claude-opus-4-6',
      usage: { input: 2400, cached: 1800, output: 512 },
      content: [
        { type: 'reasoning', text: 'Check auth.ts and spawn subagent + workflow.' },
        { type: 'text', text: 'Reading auth module and delegating checks.' },
        {
          type: 'tool_call',
          id: 'tc_read',
          name: 'Read',
          input: { file_path: 'src/auth.ts', limit: 120 },
          file: 'src/auth.ts',
          result: {
            at: '2026-04-10T10:00:03.500Z',
            content: 'export function verifyToken() { return true; }',
          },
        },
        {
          type: 'tool_call',
          id: 'tc_raw',
          name: 'Bash',
          input: '{"cmd":"unterminated',
          raw: true,
          result: {
            at: '2026-04-10T10:00:04.000Z',
            content: 'SyntaxError: unexpected EOF',
            error: true,
          },
        },
        {
          type: 'tool_call',
          id: 'tc_task',
          name: 'Task',
          input: { prompt: 'Audit token expiry' },
          runs: [
            {
              kind: 'agent',
              id: 'sub_audit',
              name: 'security-reviewer',
              description: 'Audit token expiry',
              model: 'claude-sonnet-4-6',
              duration_ms: 1200,
              tokens: 900,
              items: [
                {
                  type: 'system',
                  id: 'sub_task_1',
                  at: '2026-04-10T10:00:04.100Z',
                  kind: 'task',
                  content: 'Audit token expiry',
                },
                {
                  type: 'assistant',
                  id: 'sub_a1',
                  at: '2026-04-10T10:00:05.000Z',
                  model: 'claude-sonnet-4-6',
                  usage: { input: 600, output: 300 },
                  content: 'Token expiry check passed.',
                },
              ],
            },
            {
              kind: 'agent',
              id: 'sub_empty',
              name: 'empty-helper',
              items: [],
            },
          ],
          result: {
            at: '2026-04-10T10:00:05.200Z',
            content: 'Audit finished.',
          },
        },
        {
          type: 'tool_call',
          id: 'tc_wf',
          name: 'Workflow',
          input: { script: 'parallel()' },
          runs: [
            {
              kind: 'workflow',
              id: 'wf_1',
              name: 'review-flow',
              script: 'parallel([a, b])',
              status: 'completed',
              duration_ms: 2100,
              result: { passed: true, score: 0.98 },
              agents: [
                {
                  kind: 'agent',
                  id: 'wf_agent_1',
                  name: 'reviewer-1',
                  phase: 'verify',
                  items: [
                    {
                      type: 'assistant',
                      id: 'wf_a1',
                      at: '2026-04-10T10:00:06.000Z',
                      content: 'Workflow stage green.',
                    },
                  ],
                },
              ],
            },
          ],
          result: {
            at: '2026-04-10T10:00:06.500Z',
            content: 'Workflow completed.',
          },
        },
      ],
    },
    {
      type: 'summary',
      id: 'sum_1',
      at: '2026-04-10T10:00:07.000Z',
      kind: 'compaction',
      usage: { input: 3000, output: 200 },
      content: 'Compacted auth inspection context.',
    },
    {
      type: 'tool_result',
      id: 'orphan_tr_1',
      at: '2026-04-10T10:00:07.500Z',
      error: true,
      file: 'src/missing.ts',
      content: 'ENOENT: src/missing.ts',
    },
    {
      type: 'run',
      id: 'detached_run_item',
      at: '2026-04-10T10:00:08.000Z',
      run: {
        kind: 'agent',
        id: 'sub_detached',
        name: 'background-watcher',
        items: [
          {
            type: 'assistant',
            id: 'det_a1',
            at: '2026-04-10T10:00:08.100Z',
            content: 'Background check complete.',
          },
        ],
      },
    },
  ];

  const turn1Draft = { duration_ms: 8200, items: items1 };
  const turn1 = { id: computeUsfTurnId(turn1Draft, 'local'), ...turn1Draft };

  const items2 = [
    {
      type: 'user',
      id: 'u2',
      at: '2026-04-10T10:01:00.000Z',
      content: 'Looks good, ship it.',
    },
    {
      type: 'assistant',
      id: 'a2',
      at: '2026-04-10T10:01:02.000Z',
      model: 'claude-opus-4-6',
      usage: { input: 1000, cached: 800, output: 80 },
      content: 'Shipped!',
    },
  ];
  const turn2Draft = { duration_ms: 2000, items: items2 };
  const turn2 = { id: computeUsfTurnId(turn2Draft, 'local'), ...turn2Draft };

  const session = {
    usf: USF_VERSION,
    id: 'claude-rich-1',
    harness: { name: 'claude', version: '2.1.4' },
    title: 'Inspect auth and run workflow',
    turns: [turn1, turn2],
  };
  assert.deepEqual(validateUsf(session, { profile: 'local', verifyTurnIds: true }), []);

  return {
    origin: {
      machine_id: 'mac-studio',
      machine_name: 'Studio',
      source_ref: '/Users/dev/.claude/projects/quiet-zero/claude-rich-1.jsonl',
    },
    workspace: {
      project: '-Users-dev-Code-quiet-zero',
      repo: 'github.com/tommy0103/obelisk',
      cwd: '/Users/dev/Code/quiet-zero',
      branch: 'main',
    },
    session,
  };
}

function checkAtifInvariants(traj) {
  assert.equal(traj.schema_version, 'ATIF-v1.8');
  assert.equal(typeof traj.session_id, 'string');
  assert.ok(traj.session_id.length > 0);
  assert.equal(typeof traj.agent?.name, 'string');
  assert.ok(Array.isArray(traj.steps) && traj.steps.length > 0, 'ATIF steps must be non-empty');
  traj.steps.forEach((step, idx) => {
    assert.equal(step.step_id, idx + 1, 'ATIF step_id must be 1-indexed sequential');
    assert.ok(['user', 'agent', 'system'].includes(step.source));
    if (step.source !== 'agent') {
      assert.equal(Object.hasOwn(step, 'model_name'), false, 'non-agent step must not have top-level model_name');
      assert.equal(Object.hasOwn(step, 'metrics'), false, 'non-agent step must not have top-level metrics');
    }
  });
  for (const sub of traj.subagent_trajectories ?? []) {
    assert.equal(typeof sub.trajectory_id, 'string');
    checkAtifInvariants(sub);
  }
}

test('pure JS normalizeUsfCwd matches node:path posix & win32 across POSIX, Windows drive, and UNC paths', () => {
  for (const p of ['/work/repo', '/work/a/../b/./c/', '/', '/a//b///c']) {
    assert.equal(normalizeUsfCwd(p), pathPosix.normalize(p));
  }
  for (const p of ['C:\\work\\repo\\', 'c:/work/a/../b', 'D:\\', '\\\\server\\share\\dir\\..\\leaf\\']) {
    assert.equal(normalizeUsfCwd(p), pathWin32.normalize(p));
  }
  assert.equal(normalizeUsfCwd('relative/path'), null);
  assert.equal(normalizeUsfCwd('   '), null);
  assert.equal(normalizeUsfCwd(null), null);
});

test('ATIF 1.8 published (default) & local round-trip preserves rich USF semantics and satisfies ATIF invariants', () => {
  const rich = makeRichClaudeEnvelope();

  // 1. Default published profile strips origin, cwd, and inactive branches
  const atifPub = toAtif(rich);
  checkAtifInvariants(atifPub);
  assert.equal(atifPub.agent.name, 'claude');
  assert.equal(atifPub.agent.version, '2.1.4');
  assert.equal(atifPub.agent.model_name, 'claude-opus-4-6');
  assert.equal(atifPub.final_metrics.total_prompt_tokens, 3400);
  assert.equal(atifPub.final_metrics.total_cached_tokens, 2600);
  assert.equal(atifPub.final_metrics.total_completion_tokens, 592);
  assert.equal(atifPub.final_metrics.total_steps, atifPub.steps.length);
  assert.equal(JSON.stringify(atifPub).includes('/Users/dev'), false, 'published ATIF must strip host paths');
  assert.equal(JSON.stringify(atifPub).includes('discarded branch answer'), false, 'published ATIF must strip inactive items');
  // Empty subagent must not appear in subagent_trajectories (ATIF forbids 0-step trajectories)
  assert.equal(atifPub.subagent_trajectories.some((s) => s.trajectory_id === 'sub_empty'), false);
  assert.equal(atifPub.subagent_trajectories.some((s) => s.trajectory_id === 'sub_audit'), true);
  assert.equal(atifPub.subagent_trajectories.some((s) => s.trajectory_id === 'wf_agent_1'), true);
  assert.equal(atifPub.subagent_trajectories.some((s) => s.trajectory_id === 'sub_detached'), true);

  const restoredPub = fromAtif(atifPub);
  assert.equal(restoredPub.report.format, 'atif');
  assert.deepEqual(
    validateUsf(restoredPub.envelope.session, { profile: 'local', verifyTurnIds: true }),
    [],
  );
  assert.equal(restoredPub.envelope.session.id, 'claude-rich-1');
  assert.equal(restoredPub.envelope.session.title, 'Inspect auth and run workflow');
  assert.equal(restoredPub.envelope.workspace?.repo, 'github.com/tommy0103/obelisk');
  assert.equal(restoredPub.envelope.workspace?.cwd, undefined);
  assert.equal(restoredPub.envelope.session.turns.length, 2);

  // Verify raw unterminated tool input, error tool result, multimodal blobs, workflow & subagents survived
  const turn1Items = restoredPub.envelope.session.turns[0].items;
  const user1 = turn1Items.find((it) => it.type === 'user');
  assert.ok(Array.isArray(user1.content));
  assert.equal(user1.content[1].type, 'image');
  assert.equal(user1.content[1].blob.sha256, 'a'.repeat(64));
  assert.equal(user1.content[2].type, 'file');
  assert.equal(user1.content[2].media_type, 'audio/wav');
  assert.equal(user1.content[2].blob.sha256, 'b'.repeat(64));
  assert.equal(user1.content[3].type, 'file');
  assert.equal(user1.content[3].media_type, 'application/pdf');
  assert.equal(user1.content[3].blob.sha256, 'c'.repeat(64));

  const asst1 = turn1Items.find((it) => it.type === 'assistant');
  assert.ok(Array.isArray(asst1.content));
  const rawCall = asst1.content.find((p) => p.type === 'tool_call' && p.id === 'tc_raw');
  assert.equal(rawCall.raw, true);
  assert.equal(rawCall.input, '{"cmd":"unterminated');
  assert.equal(rawCall.result.error, true);
  const wfCall = asst1.content.find((p) => p.type === 'tool_call' && p.id === 'tc_wf');
  assert.equal(wfCall.runs[0].kind, 'workflow');
  assert.deepEqual(wfCall.runs[0].result, { passed: true, score: 0.98 });
  assert.equal(wfCall.runs[0].agents[0].id, 'wf_agent_1');

  // 2. Local profile preserves inactive items, origin, and workspace.cwd
  const atifLocal = toAtif(rich, { profile: 'local' });
  checkAtifInvariants(atifLocal);
  const restoredLocal = fromAtif(atifLocal);
  assert.deepEqual(
    validateUsf(restoredLocal.envelope.session, { profile: 'local', verifyTurnIds: true }),
    [],
  );
  assert.equal(restoredLocal.envelope.origin?.machine_id, 'mac-studio');
  assert.equal(restoredLocal.envelope.workspace?.cwd, '/Users/dev/Code/quiet-zero');
  assert.equal(
    restoredLocal.envelope.session.turns[0].items.some((it) => it.id === 'a1_inactive' && it.state === 'inactive'),
    true,
  );
});

test('fromAtif handles native external Harbor ATIF trajectories (cross-step observation stitching, relative media paths, droppedFields)', () => {
  const nativeHarbor = {
    schema_version: 'ATIF-v1.6',
    session_id: 'harbor-swebench-42',
    agent: { name: 'openhands', version: '0.28.0', model_name: 'claude-sonnet-4-6', extra: { framework_build: 'nightly' } },
    steps: [
      {
        step_id: 1,
        timestamp: '2026-05-01T12:00:00Z',
        source: 'user',
        message: [
          { type: 'text', text: 'Fix bug shown in screenshot' },
          { type: 'image', source: { media_type: 'image/png', path: 'screenshots/bug_1.png' } },
        ],
      },
      {
        step_id: 2,
        timestamp: '2026-05-01T12:00:05Z',
        source: 'agent',
        model_name: 'claude-sonnet-4-6',
        reasoning_content: 'Inspecting repository layout.',
        message: 'Running pytest first.',
        tool_calls: [
          { tool_call_id: 'call_pytest', function_name: 'bash', arguments: { command: 'pytest -q' } },
        ],
        metrics: { prompt_tokens: 1500, cached_tokens: 500, completion_tokens: 120, cost_usd: 0.012 },
      },
      {
        step_id: 3,
        timestamp: '2026-05-01T12:00:08Z',
        source: 'system',
        message: '',
        observation: {
          results: [
            { source_call_id: 'call_pytest', content: '1 failed, 12 passed in 0.41s' },
          ],
        },
      },
    ],
    final_metrics: {
      total_prompt_tokens: 1500,
      total_completion_tokens: 120,
      total_steps: 3,
      total_cost_usd: 0.012,
    },
    extra: { benchmark: 'swe-bench-verified' },
  };

  const { envelope, report } = fromAtif(nativeHarbor);
  assert.deepEqual(validateUsf(envelope.session, { profile: 'local', verifyTurnIds: true }), []);
  assert.equal(envelope.session.id, 'harbor-swebench-42');
  assert.equal(envelope.session.harness.name, 'openhands');
  assert.equal(envelope.session.turns.length, 1);
  // Step 3 observation stitched onto Step 2 tool_call without creating a bogus system item
  assert.equal(envelope.session.turns[0].items.length, 2);
  const agentItem = envelope.session.turns[0].items[1];
  assert.equal(agentItem.type, 'assistant');
  const bashCall = agentItem.content.find((p) => p.type === 'tool_call');
  assert.equal(bashCall.id, 'call_pytest');
  assert.equal(bashCall.result.content, '1 failed, 12 passed in 0.41s');
  // Relative image path converted to deterministic valid SHA-256 UsfBlob
  const userItem = envelope.session.turns[0].items[0];
  assert.equal(userItem.content[1].type, 'image');
  assert.match(userItem.content[1].blob.sha256, /^[0-9a-f]{64}$/);
  // Warnings and droppedFields reported honestly
  assert.ok(report.warnings.some((w) => w.includes('ATIF-v1.6')));
  assert.ok(report.warnings.some((w) => w.includes('screenshots/bug_1.png')));
  assert.ok(report.droppedFields.includes('final_metrics.total_cost_usd'));
  assert.ok(report.droppedFields.includes('steps[].metrics.cost_usd'));
  assert.ok(report.droppedFields.includes('extra.benchmark'));

  // Empty-step session rejected by toAtif
  assert.throws(
    () => toAtif({ usf: 1, id: 'empty-1', harness: { name: 'claude' }, turns: [] }),
    /no exportable steps/,
  );
});

test('Hugging Face STS-Format streaming camelCase export & dual-variant import round-trip', () => {
  const rich = makeRichClaudeEnvelope();
  const lines = toHfStsLines(rich);
  assert.equal(lines[0].type, 'session');
  assert.equal(lines[0].harness, 'claude');
  assert.equal(lines[0].id, 'claude-rich-1');
  assert.equal(lines[0].name, 'Inspect auth and run workflow');

  const msgLines = lines.slice(1);
  assert.ok(msgLines.every((l) => l.type === 'message' && typeof l.message === 'object'));
  const asstLine = msgLines.find((l) => l.message.role === 'assistant');
  assert.equal(typeof asstLine.message.reasoningContent, 'string');
  assert.ok(Array.isArray(asstLine.message.toolCalls));
  assert.equal(typeof asstLine.message.toolCalls[0].function.arguments, 'string');
  const toolLine = msgLines.find((l) => l.message.role === 'tool' && l.message.toolCallId === 'tc_raw');
  assert.equal(toolLine.message.isError, true);

  const jsonl = toHfSts(rich);
  assert.equal(jsonl.includes('/Users/dev'), false, 'default published STS strips host paths');
  const parsed = fromHfSts(jsonl);
  assert.equal(parsed.envelopes.length, 1);
  const restored = parsed.envelopes[0];
  assert.deepEqual(validateUsf(restored.session, { profile: 'local', verifyTurnIds: true }), []);
  assert.equal(restored.session.id, 'claude-rich-1');
  assert.equal(restored.session.title, 'Inspect auth and run workflow');
  assert.equal(restored.session.turns.length, 2);

  const restoredAsst = restored.session.turns[0].items.find((it) => it.type === 'assistant');
  const restoredRawCall = restoredAsst.content.find((p) => p.type === 'tool_call' && p.id === 'tc_raw');
  assert.equal(restoredRawCall.raw, true);
  assert.equal(restoredRawCall.input, '{"cmd":"unterminated');
  assert.equal(restoredRawCall.result.error, true);
  const restoredTaskCall = restoredAsst.content.find((p) => p.type === 'tool_call' && p.id === 'tc_task');
  assert.equal(restoredTaskCall.runs[0].id, 'sub_audit');

  // Headless STS stream (message lines only) synthesizes deterministic sts-<hash12> id
  const headlessText = [
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'Hello HF', timestamp: 1710000000000 } }),
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        content: 'Calling search',
        reasoning_content: 'snake_case alias check',
        tool_calls: [{ id: 'c1', function: { name: 'search', arguments: '{"q":"usf"}' } }],
      },
    }),
    JSON.stringify({ type: 'message', message: { role: 'tool', tool_call_id: 'c1', content: 'found 3' } }),
  ].join('\n');
  const headlessA = fromHfSts(headlessText);
  const headlessB = fromHfSts(headlessText);
  assert.match(headlessA.envelopes[0].session.id, /^sts-[0-9a-f]{12}$/);
  assert.equal(headlessA.envelopes[0].session.id, headlessB.envelopes[0].session.id);
  assert.ok(headlessA.report.warnings.length > 0);
  assert.deepEqual(validateUsf(headlessA.envelopes[0].session, { verifyTurnIds: true }), []);

  // Dataset row variant ({ session_id, messages: [...] })
  const datasetRows = [
    JSON.stringify({
      session_id: 'hf-row-1',
      harness: 'codex',
      title: 'Row variant 1',
      messages: [
        { role: 'user', content: 'ping' },
        { role: 'assistant', content: 'pong' },
      ],
    }),
    JSON.stringify({
      session_id: 'hf-row-2',
      harness: 'claude',
      messages: [
        { role: 'user', content: 'second row' },
        { role: 'assistant', content: 'reply 2' },
      ],
    }),
  ].join('\n');
  const parsedRows = fromHfSts(datasetRows);
  assert.equal(parsedRows.envelopes.length, 2);
  assert.equal(parsedRows.envelopes[0].session.id, 'hf-row-1');
  assert.equal(parsedRows.envelopes[1].session.id, 'hf-row-2');
});

test('real provider fixtures (Codex, Pi branching+compaction, DeepSeek) round-trip cleanly through ATIF 1.8 and HF STS', () => {
  const suites = [
    ['codex', assembleUsf(codexRecords()).sessions],
    ['pi-checkpoint-fork', assembleUsf(piRecords('harness-checkpoint-fork')).sessions],
    ['pi-null-leaf', assembleUsf(piRecords('harness-null-leaf')).sessions],
    ['deepseek', assembleUsf(deepseekRecords()).sessions],
  ];

  for (const [label, assembledList] of suites) {
    assert.ok(assembledList.length > 0, `${label} produced sessions`);
    for (const entry of assembledList) {
      const env = { workspace: entry.workspace, session: entry.session };
      for (const profile of ['published', 'local']) {
        const expectedEmptyInProfile =
          profile === 'published'
            ? publishedUsf(entry.session).turns.length === 0
            : entry.session.turns.length === 0;

        if (expectedEmptyInProfile) {
          assert.throws(() => toAtif(env, { profile }), /no exportable steps/);
        } else {
          const atif = toAtif(env, { profile });
          checkAtifInvariants(atif);
          const fromAtifRes = fromAtif(atif);
          assert.deepEqual(
            validateUsf(fromAtifRes.envelope.session, { profile: 'local', verifyTurnIds: true }),
            [],
            `${label} (${profile}) ATIF round-trip valid USF`,
          );
        }

        const sts = toHfSts(env, { profile });
        const fromStsRes = fromHfSts(sts);
        assert.equal(fromStsRes.envelopes.length, 1);
        assert.deepEqual(
          validateUsf(fromStsRes.envelopes[0].session, { profile: 'local', verifyTurnIds: true }),
          [],
          `${label} (${profile}) HF STS round-trip valid USF`,
        );
      }
    }
  }
});

test('detectTraceFormat, parseTraceText, and serializeTrace auto-detect external formats and reject native raw harness JSONLs', () => {
  const rich = makeRichClaudeEnvelope();
  const usfText = serializeTrace([rich], { format: 'usf', profile: 'published', pretty: true });
  const atifText = serializeTrace([rich], { format: 'atif', profile: 'published', pretty: true });
  const stsText = serializeTrace([rich], { format: 'sts', profile: 'published' });

  assert.equal(detectTraceFormat(usfText), 'usf');
  assert.equal(detectTraceFormat(JSON.stringify(rich.session)), 'usf');
  assert.equal(detectTraceFormat(atifText), 'atif');
  assert.equal(detectTraceFormat(stsText), 'sts');

  assert.equal(parseTraceText(usfText).envelopes[0].session.id, 'claude-rich-1');
  assert.equal(parseTraceText(atifText).envelopes[0].session.id, 'claude-rich-1');
  assert.equal(parseTraceText(stsText).envelopes[0].session.id, 'claude-rich-1');

  // Native Pi raw .jsonl header has type:"session" + version:3 WITHOUT harness — must NOT mis-detect as HF STS!
  const rawPiLine = JSON.stringify({
    type: 'session',
    version: 3,
    id: 'pi-native-1',
    timestamp: '2026-04-01T00:00:00Z',
    cwd: '/tmp/proj',
  });
  assert.throws(() => detectTraceFormat(rawPiLine), /native|Pi|harness|Unsupported/i);

  // Native Claude raw .jsonl line
  const rawClaudeLine = JSON.stringify({
    type: 'user',
    uuid: 'u-1',
    parentUuid: null,
    sessionId: 's-1',
    message: { role: 'user', content: 'hi' },
  });
  assert.throws(() => detectTraceFormat(rawClaudeLine), /native|Claude|harness|Unsupported/i);

  // Native Codex rollout line
  const rawCodexLine = JSON.stringify({
    timestamp: '2026-04-01T00:00:00Z',
    type: 'session_meta',
    payload: { id: 'codex-1', cwd: '/work' },
  });
  assert.throws(() => detectTraceFormat(rawCodexLine), /native|Codex|harness|Unsupported/i);

  // Malformed JSON
  assert.throws(() => detectTraceFormat('{not valid json'), /Invalid JSON/i);
});

test('review regressions: headless STS full-turn ID synthesis, ATIF flat grandchild subagents & turn-group preservation, cross-step observations, and quiet pt1_ conversion', () => {
  // 1. Critical #1: two headless STS streams sharing an identical opening system message MUST get distinct IDs
  const sharedSys = JSON.stringify({
    type: 'message',
    message: { role: 'system', content: 'You are a coding assistant.' },
  });
  const streamA = [
    sharedSys,
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'Fix login bug' } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'Fixed login.' } }),
  ].join('\n');
  const streamB = [
    sharedSys,
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'Add dark mode' } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', content: 'Added dark mode.' } }),
  ].join('\n');
  const idA = fromHfSts(streamA).envelopes[0].session.id;
  const idB = fromHfSts(streamB).envelopes[0].session.id;
  assert.notEqual(idA, idB, 'headless STS streams with shared preamble must hash full first turn');

  // 2. Important #2: ATIF cross-step observation edge cases:
  //    (a) empty ContentPart[] `[{ type: "text", text: "" }]` stitches without blank item,
  //    (b) non-empty system/user message WITH observation.results keeps both message and stitched/orphan result,
  //    (c) active user turn boundary clears prior turn pendingCalls so turn 2 late orphan is not stitched into turn 1.
  const crossStepAtif = {
    schema_version: 'ATIF-v1.8',
    session_id: 'harbor-edge-obs',
    agent: { name: 'harbor-agent' },
    steps: [
      { step_id: 1, source: 'user', message: 'Turn 1 prompt' },
      {
        step_id: 2,
        source: 'agent',
        message: '',
        tool_calls: [
          { tool_call_id: 'c_empty_parts', function_name: 'ls', arguments: {} },
          { tool_call_id: 'c_with_msg', function_name: 'pwd', arguments: {} },
          { tool_call_id: 'c_unanswered_t1', function_name: 'whoami', arguments: {} },
        ],
      },
      {
        step_id: 3,
        source: 'system',
        message: [{ type: 'text', text: '' }],
        observation: { results: [{ source_call_id: 'c_empty_parts', content: 'README.md' }] },
      },
      {
        step_id: 4,
        source: 'system',
        message: 'Environment note during observation',
        observation: { results: [{ source_call_id: 'c_with_msg', content: '/workspace' }] },
      },
      { step_id: 5, source: 'user', message: 'Turn 2 prompt' },
      {
        step_id: 6,
        source: 'system',
        message: '',
        observation: { results: [{ source_call_id: 'c_unanswered_t1', content: 'late turn-2 orphan observation' }] },
      },
    ],
    final_metrics: { total_steps: 6 },
  };
  const parsedEdge = fromAtif(crossStepAtif).envelope.session;
  assert.deepEqual(validateUsf(parsedEdge, { verifyTurnIds: true }), []);
  assert.equal(parsedEdge.turns.length, 2);
  const t1Items = parsedEdge.turns[0].items;
  // Step 3 must not emit a blank system message; Step 4 MUST emit its non-empty system message AND stitch c_with_msg!
  assert.equal(t1Items.filter((it) => it.type === 'system').length, 1);
  assert.equal(t1Items.find((it) => it.type === 'system').content, 'Environment note during observation');
  const t1Asst = t1Items.find((it) => it.type === 'assistant');
  assert.equal(t1Asst.content.find((p) => p.id === 'c_empty_parts').result.content, 'README.md');
  assert.equal(t1Asst.content.find((p) => p.id === 'c_with_msg').result.content, '/workspace');
  assert.equal(t1Asst.content.find((p) => p.id === 'c_unanswered_t1').result, undefined, 'turn 2 observation must not stitch across user turn boundary');
  assert.equal(
    parsedEdge.turns[1].items.some(
      (it) => it.type === 'tool_result' && it.id.startsWith('c_unanswered_t1') && it.content === 'late turn-2 orphan observation',
    ),
    true,
  );

  // 3. Important #3: Grandchild subagents flatten into root subagent_trajectories[] & reject empty steps in subagents
  const nestedItems = [
    { type: 'user', id: 'nu1', content: 'Spawn nested' },
    {
      type: 'assistant',
      id: 'na1',
      content: [
        {
          type: 'tool_call',
          id: 'ntc1',
          name: 'Task',
          input: {},
          runs: [
            {
              kind: 'agent',
              id: 'child_sub',
              items: [
                {
                  type: 'assistant',
                  id: 'ca1',
                  content: [
                    {
                      type: 'tool_call',
                      id: 'ctc1',
                      name: 'Task',
                      input: {},
                      runs: [
                        {
                          kind: 'agent',
                          id: 'grandchild_sub',
                          items: [{ type: 'assistant', id: 'gca1', content: 'deep leaf' }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  const nestedSession = {
    usf: USF_VERSION,
    id: 'nested-sub-ses',
    harness: { name: 'claude' },
    turns: [{ id: computeUsfTurnId({ items: nestedItems }, 'local'), items: nestedItems }],
  };
  const nestedAtif = toAtif(nestedSession);
  assert.equal(nestedAtif.subagent_trajectories.length, 2, 'both child and grandchild flattened to root subagent_trajectories');
  assert.equal(
    nestedAtif.subagent_trajectories.every((s) => s.subagent_trajectories === undefined),
    true,
    'root subagent_trajectories entries do not nest grandchild subagent_trajectories',
  );
  const restoredNested = fromAtif(nestedAtif).envelope.session;
  assert.deepEqual(validateUsf(restoredNested, { verifyTurnIds: true }), []);
  assert.equal(restoredNested.turns[0].items.some((it) => it.type === 'run'), false, 'grandchild must not leak as detached root run');
  const restoredChild = restoredNested.turns[0].items[1].content[0].runs[0];
  assert.equal(restoredChild.items[0].content[0].runs[0].id, 'grandchild_sub');

  assert.throws(
    () =>
      fromAtif({
        schema_version: 'ATIF-v1.8',
        session_id: 'bad-sub',
        agent: { name: 'claude' },
        steps: [{ step_id: 1, source: 'user', message: 'hi' }],
        subagent_trajectories: [
          { schema_version: 'ATIF-v1.8', session_id: 'bad-sub', trajectory_id: 's1', agent: { name: 'sub' }, steps: [], final_metrics: { total_steps: 0 } },
        ],
        final_metrics: { total_steps: 1 },
      }),
    /subagent.*steps/i,
  );

  // 4. Important #4: Local profile 2-turn session where turns[0] has only inactive user prompt preserves both turns & durations
  const t0InactiveItems = [
    { type: 'user', id: 'iu0', state: 'inactive', content: 'abandoned prompt' },
    { type: 'assistant', id: 'ia0', state: 'inactive', content: 'abandoned reply' },
  ];
  const t1ActiveItems = [
    { type: 'user', id: 'au1', content: 'active prompt' },
    { type: 'assistant', id: 'aa1', content: 'active reply' },
  ];
  const twoTurnLocal = {
    usf: USF_VERSION,
    id: 'two-turn-inactive-lead',
    harness: { name: 'pi' },
    turns: [
      { id: computeUsfTurnId({ duration_ms: 1111, items: t0InactiveItems }, 'local'), duration_ms: 1111, items: t0InactiveItems },
      { id: computeUsfTurnId({ duration_ms: 2222, items: t1ActiveItems }, 'local'), duration_ms: 2222, items: t1ActiveItems },
    ],
  };
  assert.deepEqual(validateUsf(twoTurnLocal, { profile: 'local', verifyTurnIds: true }), []);
  const restoredTwoTurn = fromAtif(toAtif(twoTurnLocal, { profile: 'local' })).envelope.session;
  assert.equal(restoredTwoTurn.turns.length, 2, 'extra.turn.id preserves 2-turn split');
  assert.equal(restoredTwoTurn.turns[0].duration_ms, 1111);
  assert.equal(restoredTwoTurn.turns[1].duration_ms, 2222);

  // 5. Regraded Minor #3: parsing published USF (`pt1_`) emits zero spurious warnings, and rejects unresolved `{ ref }` turns clearly
  const pubUsfText = serializeTrace([{ session: twoTurnLocal }], { format: 'usf', profile: 'published' });
  assert.deepEqual(parseTraceText(pubUsfText).report.warnings, []);
  assert.throws(
    () =>
      parseTraceText(
        JSON.stringify({
          session: { usf: 1, id: 'delta-only', harness: { name: 'claude' }, turns: [{ ref: 'lt1_' + '0'.repeat(64) }] },
        }),
      ),
    /turn reference|ref/i,
  );
});

test('UsfUsage.reasoning round-trips through ATIF 1.8 and HF STS and normalizes external usage variants', () => {
  const items = [
    { type: 'user', id: 'u1', at: '2026-06-01T00:00:00.000Z', content: 'prove theorem' },
    {
      type: 'assistant',
      id: 'a1',
      at: '2026-06-01T00:00:05.000Z',
      model: 'gpt-5-codex',
      usage: { input: 160000, cached: 158000, output: 1200, reasoning: 750 },
      content: [
        { type: 'reasoning', text: '**Checking lemma**' },
        { type: 'text', text: 'Q.E.D.' },
      ],
    },
    {
      type: 'summary',
      id: 's1',
      at: '2026-06-01T00:00:06.000Z',
      kind: 'compaction',
      usage: { input: 161200, cached: 158000, output: 400, reasoning: 120 },
      content: 'Compacted proof state',
    },
  ];
  const session = {
    usf: USF_VERSION,
    id: 'reasoning-interop-1',
    harness: { name: 'codex', version: '0.42.0' },
    turns: [{ id: computeUsfTurnId({ items }, 'local'), items }],
  };
  assert.deepEqual(validateUsf(session, { profile: 'local', verifyTurnIds: true }), []);

  // 1. ATIF 1.8 round-trip preserves reasoning tokens without polluting strict ATIF metrics keys
  const atif = toAtif(session);
  checkAtifInvariants(atif);
  const agentStep = atif.steps[1];
  assert.deepEqual(Object.keys(agentStep.metrics).sort(), ['cached_tokens', 'completion_tokens', 'prompt_tokens']);
  assert.equal(agentStep.extra.reasoning_tokens, 750);
  assert.equal(atif.extra.total_reasoning_tokens, 750);
  const fromAtifRes = fromAtif(atif);
  assert.deepEqual(fromAtifRes.report.droppedFields, []);
  assert.deepEqual(
    fromAtifRes.envelope.session.turns[0].items[1].usage,
    { input: 160000, cached: 158000, output: 1200, reasoning: 750 },
  );
  assert.deepEqual(
    fromAtifRes.envelope.session.turns[0].items[2].usage,
    { input: 161200, cached: 158000, output: 400, reasoning: 120 },
  );

  // External ATIF carrying `metrics.reasoning_tokens` directly is also imported without dropping
  const extAtif = {
    schema_version: 'ATIF-v1.8',
    session_id: 'ext-atif-reason',
    agent: { name: 'codex' },
    steps: [
      { step_id: 1, source: 'user', message: 'hi' },
      {
        step_id: 2,
        source: 'agent',
        message: 'hello',
        metrics: { prompt_tokens: 500, cached_tokens: 400, completion_tokens: 200, reasoning_tokens: 140 },
      },
    ],
    final_metrics: { total_prompt_tokens: 500, total_cached_tokens: 400, total_completion_tokens: 200, total_steps: 2 },
  };
  const extAtifRes = fromAtif(extAtif);
  assert.deepEqual(extAtifRes.report.droppedFields, []);
  assert.deepEqual(extAtifRes.envelope.session.turns[0].items[1].usage, {
    input: 500,
    cached: 400,
    output: 200,
    reasoning: 140,
  });

  // 2. HF STS round-trip + external OpenAI/Anthropic/split-usage normalization
  const stsText = toHfSts(session);
  const fromStsRes = fromHfSts(stsText);
  assert.deepEqual(
    fromStsRes.envelopes[0].session.turns[0].items[1].usage,
    { input: 160000, cached: 158000, output: 1200, reasoning: 750 },
  );

  const extStsLines = [
    { type: 'session', harness: 'external-agent', id: 'ext-sts-1' },
    { type: 'message', message: { id: 'm1', role: 'user', content: 'q1' } },
    {
      type: 'message',
      message: {
        id: 'm2',
        role: 'assistant',
        content: 'a1',
        usage: {
          prompt_tokens: 1000,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens: 300,
          completion_tokens_details: { reasoning_tokens: 180 },
        },
      },
    },
    {
      // External split convention where uncached input (50) < cached (200) and visible output (40) < thinking (120)
      type: 'message',
      message: {
        id: 'm3',
        role: 'assistant',
        content: 'a2',
        usage: {
          input_tokens: 50,
          cached_tokens: 200,
          output_tokens: 40,
          output_tokens_details: { thinking_tokens: 120 },
        },
      },
    },
  ];
  const extStsRes = fromHfSts(extStsLines);
  assert.deepEqual(extStsRes.envelopes[0].session.turns[0].items[1].usage, {
    input: 1000,
    cached: 800,
    output: 300,
    reasoning: 180,
  });
  assert.deepEqual(extStsRes.envelopes[0].session.turns[0].items[2].usage, {
    input: 250,
    cached: 200,
    output: 160,
    reasoning: 120,
  });
  assert.ok(extStsRes.report.warnings.length >= 1, 'additive external usage normalization records a warning');
});

test('UsfOrigin.parent round-trips across USF, ATIF 1.8, and HF STS in local profile, strips in published profile, and rejects malformed shapes', () => {
  const childItems = [
    { type: 'system', id: 'c_task_1', at: '2026-06-15T10:00:00.000Z', kind: 'task', content: 'Audit auth module' },
    { type: 'assistant', id: 'c_ans_1', at: '2026-06-15T10:00:02.000Z', content: 'Auth module verified.' },
  ];
  const childSession = {
    usf: USF_VERSION,
    id: 'child-ses-434',
    harness: { name: 'opencode', version: '2.0.32' },
    title: 'Explore Auth',
    started_by: 'agent',
    turns: [{ id: computeUsfTurnId({ items: childItems }, 'local'), items: childItems }],
  };
  const withToolEnvelope = {
    origin: {
      machine_id: 'm_serve01',
      machine_name: 'Studio',
      source_ref: '/data/opencode.db#ses:child-ses-434',
      parent: { session_id: 'parent-ses-434', tool_call_id: 'call-task-434' },
    },
    workspace: { project: 'quiet-zero', cwd: '/work/quiet-zero' },
    session: childSession,
  };
  const sessionOnlyEnvelope = {
    origin: {
      machine_id: 'local',
      parent: { session_id: 'parent-ses-only-434' },
    },
    session: childSession,
  };

  for (const format of ['usf', 'atif', 'sts']) {
    const localWithTool = serializeTrace([withToolEnvelope], { format, profile: 'local' });
    const parsedWithTool = parseTraceText(localWithTool, format);
    assert.deepEqual(parsedWithTool.envelopes[0].origin?.parent, {
      session_id: 'parent-ses-434',
      tool_call_id: 'call-task-434',
    }, `${format} local round-trip must preserve parent session_id and tool_call_id`);

    const localSessionOnly = serializeTrace([sessionOnlyEnvelope], { format, profile: 'local' });
    const parsedSessionOnly = parseTraceText(localSessionOnly, format);
    assert.deepEqual(parsedSessionOnly.envelopes[0].origin?.parent, {
      session_id: 'parent-ses-only-434',
    }, `${format} local round-trip must preserve session-only parent reference without undefined tool_call_id`);
    assert.equal(Object.hasOwn(parsedSessionOnly.envelopes[0].origin.parent, 'tool_call_id'), false);

    const publishedText = serializeTrace([withToolEnvelope], { format, profile: 'published' });
    assert.equal(publishedText.includes('parent-ses-434'), false, `${format} published export must not leak parent session_id`);
    assert.equal(publishedText.includes('call-task-434'), false, `${format} published export must not leak parent tool_call_id`);
    const parsedPublished = parseTraceText(publishedText, format);
    assert.equal(parsedPublished.envelopes[0].origin, undefined);
  }

  for (const badParent of [
    'not-an-object',
    [],
    {},
    { session_id: '' },
    { tool_call_id: 'call-without-session' },
    { session_id: 'parent-1', tool_call_id: '' },
    { session_id: 'parent-1', tool_call_id: 123 },
    { session_id: 'parent-1', extra_field: true },
  ]) {
    assert.throws(
      () => parseTraceText(JSON.stringify({
        origin: { machine_id: 'local', parent: badParent },
        session: childSession,
      }), 'usf'),
      /origin\.parent/i,
      `parseTraceText must reject malformed origin.parent: ${JSON.stringify(badParent)}`,
    );
  }
});

test('chunked USF matches the native JSON serializer across profiles and layouts', () => {
  const rich = makeRichClaudeEnvelope();
  rich.origin.machine_name = 'Studio \ud800 lone';
  rich.session.title = '引号"\\换行\n制表\t控制\x01🌍'.repeat(6000);
  for (const envelopes of [[], [rich], [rich, rich]]) {
    for (const profile of ['local', 'published']) {
      for (const pretty of [undefined, true, false]) {
        const expected = serializeTrace(envelopes, { format: 'usf', profile, pretty });
        const chunks = [...serializeUsfTraceChunks(envelopes, { profile, pretty })];
        assert.equal(chunks.join(''), expected);
      }
    }
  }
});

test('a late USF projection error leaves the previous file intact and removes the temporary file', () => {
  const dir = makeTempDir('obelisk-chunk-atomic-');
  const target = join(dir, 'out.usf.json');
  writeFileSync(target, 'previous-good-content');
  const good = makeRichClaudeEnvelope();
  const bad = { session: { ...good.session, turns: [{ ref: 'missing' }] } };
  const chunks = serializeUsfTraceChunks([good, bad]);
  assert.throws(() => writeTextFileAtomic(target, chunks), /unresolved turn reference "missing"/);
  const cycle = [];
  cycle.push(cycle);
  good.session.turns[0].items[0].content = cycle;
  assert.throws(() => writeTextFileAtomic(target, serializeUsfTraceChunks([good], { profile: 'local' })), /circular/);
  assert.equal(readFileSync(target, 'utf8'), 'previous-good-content', 'failed chunked write must not replace existing target');
  assert.deepEqual(readdirSync(dir), ['out.usf.json'], 'failed chunked write must leave no temp files behind');
});
