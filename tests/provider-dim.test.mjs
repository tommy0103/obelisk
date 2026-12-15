// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, normalize } from 'node:path';

import {
  decodeDimUnitKey,
  defaultDimRoot,
  dimObservationKey,
  dimObservationProofKey,
  dimSessionId,
  dimStoreHash,
  dimUnitKey,
  resolveDimDbPath,
} from '../packages/core/src/providers/dim-identity.ts';
import {
  classifyDimMarkup,
  decodeBranchRecord,
  decodeRowBody,
  decodeSessionConfig,
  decodeUsageTokens,
  extractAgentProfileName,
  extractSkillName,
  foldBranchTimeline,
  resolveActiveBranches,
} from '../packages/core/src/providers/dim-decode.ts';

test('dim identity resolves root, db path, composite session id, and #dim: unit keys safely', () => {
  assert.equal(defaultDimRoot({ homeDir: '/Users/alice', env: {} }), join('/Users/alice', '.dimcode'));
  assert.equal(
    defaultDimRoot({ homeDir: '/Users/alice', env: { DIMCODE_HOME: '  ~/custom-dim  ' } }),
    join('/Users/alice', 'custom-dim'),
  );
  assert.equal(
    resolveDimDbPath('/Users/alice/.dimcode'),
    normalize(join('/Users/alice/.dimcode', 'rust', 'dimcode.sqlite')),
  );
  assert.equal(
    resolveDimDbPath('/data/custom/dimcode.sqlite'),
    normalize('/data/custom/dimcode.sqlite'),
  );

  // Path containing '#dim:' delimiter must decode unambiguously via lastIndexOf.
  const trickyDb = normalize('/workspace/dir#dim:nested/rust/dimcode.sqlite');
  const rawId = 'sess/alpha:1';
  const key = dimUnitKey(trickyDb, rawId);
  assert.deepEqual(decodeDimUnitKey(key), { dbPath: trickyDb, nativeId: rawId });
  assert.equal(decodeDimUnitKey('/no/delimiter/here'), null);
  assert.equal(decodeDimUnitKey('#dim:missing-path'), null);

  const sid = dimSessionId(rawId, trickyDb);
  assert.equal(sid, `dim:${encodeURIComponent(rawId)}:${dimStoreHash(trickyDb)}`);
  assert.equal(dimStoreHash(trickyDb).length, 12);
  assert.ok(dimObservationKey(trickyDb).startsWith('__dim_observation_v1__:'));
  assert.ok(dimObservationProofKey(trickyDb).startsWith('__dim_observation_proof_v1__:'));
});

test('dim decoder unpacks Row::Event and inherits hoisted turn_id/request_id on Row::Output', () => {
  const eventBody = JSON.stringify({
    encoding: 'event',
    record: {
      event: {
        id: 'ev-1',
        sequence: 1,
        create_at: 1760000001000,
        type: 'input',
        name: 'message',
        data: { user: { content: [{ type: 'text', text: 'hello' }] } },
      },
      batch_end: 1,
    },
  });
  const evs = decodeRowBody(eventBody);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, 'input/message');
  assert.equal(evs[0].sequence, 1);
  assert.equal(evs[0].parentCallId, null);

  // Real upstream Row::Output hoists turn_id & request_id onto the outer row.
  const outputBody = JSON.stringify({
    encoding: 'output',
    turn_id: 'turn-1',
    request_id: 'req-1',
    started_at: 1760000001300,
    records: [
      {
        event: {
          id: 'ev-6',
          sequence: 6,
          create_at: 1760000001300,
          type: 'step',
          name: 'thinking',
          data: { delta: 'Part A ' },
        },
        batch_end: 6,
      },
      {
        event: {
          id: 'ev-7',
          sequence: 7,
          create_at: 1760000001320,
          type: 'step',
          name: 'thinking',
          data: { delta: 'Part B' },
        },
        batch_end: 7,
      },
    ],
  });
  const outEvs = decodeRowBody(outputBody);
  assert.equal(outEvs.length, 2);
  assert.equal(outEvs[0].kind, 'step/thinking');
  assert.equal(outEvs[0].data.request_id, 'req-1');
  assert.equal(outEvs[0].data.turn_id, 'turn-1');
  assert.equal(outEvs[1].data.delta, 'Part B');
  assert.equal(outEvs[1].data.request_id, 'req-1');

  assert.deepEqual(decodeRowBody('not-json'), []);
  assert.deepEqual(decodeRowBody(JSON.stringify({ encoding: 'future-v9' })), []);
});

test('dim decoder parses SessionConfig, BranchRecord, AgentProfile JSON, and non-additive Usage', () => {
  const cfg = decodeSessionConfig(JSON.stringify({
    cwd: '/workspace/app',
    model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
    collaborationRole: 'member',
    initialTitle: 'Draft title',
  }));
  assert.deepEqual(cfg, {
    cwd: '/workspace/app',
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    collaborationRole: 'member',
    initialTitle: 'Draft title',
  });

  const br = decodeBranchRecord(JSON.stringify({
    id: 'branch-alt',
    parent: 'main',
    branch_point: 15,
    create_anchor: 26,
    title: 'Explore lock-free queue',
  }));
  assert.deepEqual(br, {
    id: 'branch-alt',
    parent: 'main',
    branchPoint: 15,
    createAnchor: 26,
    title: 'Explore lock-free queue',
  });

  assert.equal(extractAgentProfileName(JSON.stringify({ name: 'reviewer', description: 'desc' })), 'reviewer');
  assert.equal(extractAgentProfileName('plain-profile-name'), 'plain-profile-name');
  assert.equal(extractAgentProfileName(null), null);

  // promptTokens and completionTokens ALREADY include cacheRead/cacheWrite/reasoning.
  assert.deepEqual(
    decodeUsageTokens({
      promptTokens: 1200,
      completionTokens: 85,
      totalTokens: 1285,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      reasoningTokens: 30,
    }),
    { input: 1200, output: 85 },
  );
  assert.deepEqual(decodeUsageTokens({ promptTokens: -5, completionTokens: Number.NaN }), {
    input: null,
    output: null,
  });
});

test('dim markup classifies all 24 <dim-*> tags, enforces index===0 exemption, and extracts skill names', () => {
  const cases = [
    ['<dim-skill name="test-triage">steps</dim-skill>', 'skill'],
    ['<dim-summary>\nsum\n</dim-summary>', 'compaction'],
    ['<dim-digest>wrote x</dim-digest>', 'compaction'],
    ['<dim-shell-input kind="command">$ ls</dim-shell-input>', 'command'],
    ['<dim-notification source="exec">done</dim-notification>', 'notification'],
    ['<dim-event source="im">msg</dim-event>', 'notification'],
    ['<dim-event-guide source="im">guide</dim-event-guide>', 'notification'],
    ['<dim-scheduler kind="scheduled-run">run</dim-scheduler>', 'notification'],
    ['<dim-branch-idle from="b1">idle</dim-branch-idle>', 'notification'],
    ['<dim-branch-ended from="b1">ended</dim-branch-ended>', 'notification'],
    ['<dim-agent-report agent="a">ok</dim-agent-report>', 'result'],
    ['<dim-agent-message agent="a">hi</dim-agent-message>', 'result'],
    ['<dim-branch-message from="b1">hi</dim-branch-message>', 'result'],
    ['<dim-hooks kind="prompt-submit">hook</dim-hooks>', 'reminder'],
    ['<dim-rule source="dim/instructions/project">rule</dim-rule>', 'reminder'],
    ['<dim-state source="dim/environment/date">today</dim-state>', 'reminder'],
    ['<dim-goal kind="state">goal</dim-goal>', 'reminder'],
    ['<dim-branch-line branch="b1">purpose</dim-branch-line>', 'reminder'],
    ['<dim-branch-lines branch="main">open</dim-branch-lines>', 'reminder'],
    ['<dim-branch-parent branch="b1">cut</dim-branch-parent>', 'reminder'],
    ['<dim-agent-approval>\n{}</dim-agent-approval>', 'reminder'],
    ['<dim-agent-approval-ended>\n{}</dim-agent-approval-ended>', 'reminder'],
    ['<dim-thread session="s1">ref</dim-thread>', 'attachment'],
    ['<dim-workflow kind="report">wf</dim-workflow>', 'task'],
  ];
  assert.equal(cases.length, 24);
  for (const [text, expectedKind] of cases) {
    assert.equal(classifyDimMarkup(text, 1, false), expectedKind, `index 1 for ${text}`);
    assert.equal(classifyDimMarkup(text, 0, false), null, `index 0 operator speech must stay null for ${text}`);
    assert.equal(classifyDimMarkup(text, 0, true), expectedKind, `raw block at index 0 is always harness for ${text}`);
  }
  // U+FEFF is NOT whitespace (operator payload), while U+0085 IS whitespace (matches Rust markup.rs).
  assert.equal(classifyDimMarkup('<dim-thread\uFEFFsession="s1">x</dim-thread>', 1, false), null);
  assert.equal(classifyDimMarkup('<dim-thread\u0085session="s1">x</dim-thread>', 1, false), 'attachment');
  assert.equal(classifyDimMarkup('<dim-hooksx>not a tag</dim-hooksx>', 1, false), null);
  assert.equal(classifyDimMarkup('plain raw block', 0, true), 'other');
  assert.equal(extractSkillName('<dim-skill name="foo &amp; bar">x</dim-skill>'), 'foo & bar');
  assert.equal(extractSkillName('<dim-skill>x</dim-skill>'), null);
});

test('dim branch resolver honors branch/default, resets on session/forked, and guards parent cycles', () => {
  const branches = new Map([
    ['main', { info: { id: 'main', parent: null, branchPoint: null, createAnchor: null, title: null }, head: 5 }],
    ['b1', { info: { id: 'b1', parent: 'main', branchPoint: 2, createAnchor: 4, title: 'B1' }, head: 3 }],
    ['b2', { info: { id: 'b2', parent: 'b1', branchPoint: 1, createAnchor: 2, title: 'B2' }, head: 2 }],
  ]);
  const mainWithSwitch = [
    { id: 'e4', sequence: 4, createAt: 10, kind: 'branch/create', data: { branch: 'b1' }, parentCallId: null },
    { id: 'e5', sequence: 5, createAt: 11, kind: 'branch/default', data: { branch: 'b2' }, parentCallId: null },
  ];
  const active = resolveActiveBranches(branches, mainWithSwitch);
  assert.equal(active.defaultBranchId, 'b2');
  assert.deepEqual(active.activeSegments, [
    { branchId: 'main', maxSequence: 2 },
    { branchId: 'b1', maxSequence: 1 },
    { branchId: 'b2', maxSequence: 2 },
  ]);

  // session/forked after branch/default resets default branch back to main.
  const mainWithFork = [
    ...mainWithSwitch,
    { id: 'e6', sequence: 6, createAt: 12, kind: 'session/forked', data: {}, parentCallId: null },
  ];
  const forked = resolveActiveBranches(branches, mainWithFork);
  assert.equal(forked.defaultBranchId, 'main');
  assert.deepEqual(forked.activeSegments, [{ branchId: 'main', maxSequence: 5 }]);

  // Corrupt parent cycle must terminate safely without infinite loop.
  const cyclic = new Map([
    ['main', { info: { id: 'main', parent: null, branchPoint: null, createAnchor: null, title: null }, head: 3 }],
    ['ca', { info: { id: 'ca', parent: 'cb', branchPoint: 1, createAnchor: 2, title: null }, head: 2 }],
    ['cb', { info: { id: 'cb', parent: 'ca', branchPoint: 1, createAnchor: 3, title: null }, head: 2 }],
  ]);
  const cycRes = resolveActiveBranches(cyclic, [
    { id: 'd', sequence: 3, createAt: 10, kind: 'branch/default', data: { branch: 'ca' }, parentCallId: null },
  ]);
  assert.ok(cycRes.activeSegments.length <= 2);
});

test('dim branch timeline folding overrides deltas with model-content, retains partial cancelled deltas, overwrites usage, and filters parent_call_id', () => {
  const events = [
    { id: 'u1', sequence: 1, createAt: 1000, kind: 'input/message', data: { user: { content: [{ type: 'text', text: 'hi' }] } }, parentCallId: null },
    { id: 'c1', sequence: 2, createAt: 1010, kind: 'input/consumed', data: { input_id: 'u1' }, parentCallId: null },
    { id: 'm1', sequence: 3, createAt: 1020, kind: 'model/call', data: { turn_id: 't1', request_id: 'r1', request: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' } }, parentCallId: null },
    { id: 'th1', sequence: 4, createAt: 1030, kind: 'step/thinking', data: { turn_id: 't1', request_id: 'r1', delta: 'draft think' }, parentCallId: null },
    { id: 'tx1', sequence: 5, createAt: 1040, kind: 'step/text', data: { turn_id: 't1', request_id: 'r1', delta: 'draft text' }, parentCallId: null },
    { id: 'mc1', sequence: 6, createAt: 1050, kind: 'step/model-content', data: { turn_id: 't1', request_id: 'r1', content: [{ type: 'thinking', thinking: 'settled think' }, { type: 'text', text: 'settled text' }] }, parentCallId: null },
    { id: 'us1', sequence: 7, createAt: 1060, kind: 'model/usage', data: { turn_id: 't1', request_id: 'r1', usage: { promptTokens: 100, completionTokens: 10, totalTokens: 110 } }, parentCallId: null },
    { id: 'us2', sequence: 8, createAt: 1070, kind: 'model/usage', data: { turn_id: 't1', request_id: 'r1', usage: { promptTokens: 250, completionTokens: 40, totalTokens: 290, cacheReadTokens: 120 } }, parentCallId: null },
    // Nested sub-step event carrying parent_call_id must be ignored.
    { id: 'sub1', sequence: 9, createAt: 1080, kind: 'step/text', data: { turn_id: 't1', request_id: 'r-sub', delta: 'nested' }, parentCallId: 'call_1' },
    // Cancelled partial streaming request (no step/model-content)
    { id: 'tx2a', sequence: 10, createAt: 1090, kind: 'step/text', data: { turn_id: 't2', request_id: 'r2', delta: 'partial ' }, parentCallId: null },
    { id: 'tx2b', sequence: 11, createAt: 1095, kind: 'step/text', data: { turn_id: 't2', request_id: 'r2', delta: 'output' }, parentCallId: null },
    { id: 'me2', sequence: 12, createAt: 1100, kind: 'step/model-output-end', data: { turn_id: 't2', request_id: 'r2', status: 'cancelled', reason: 'stop' }, parentCallId: null },
    // Withdrawn input (never consumed)
    { id: 'u2', sequence: 13, createAt: 1110, kind: 'input/message', data: { user: { content: [{ type: 'text', text: 'withdrawn' }] } }, parentCallId: null },
    { id: 'w2', sequence: 14, createAt: 1120, kind: 'input/withdraw', data: { input_id: 'u2' }, parentCallId: null },
  ];

  const folded = foldBranchTimeline(events);
  const requests = folded.items.filter(item => item.kind === 'model-request');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, 'r1');
  assert.equal(requests[0].model, 'claude-sonnet-4-5');
  assert.deepEqual(requests[0].thinkingParts, ['settled think']);
  assert.deepEqual(requests[0].textParts, ['settled text']);
  assert.deepEqual(requests[0].usage, { input: 250, output: 40 });

  assert.equal(requests[1].requestId, 'r2');
  assert.deepEqual(requests[1].textParts, ['partial output']);
  assert.equal(requests[1].outcome?.status, 'cancelled');

  const inputs = folded.items.filter(item => item.kind === 'input');
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0].withdrawnOrDeleted, false);
  assert.equal(inputs[1].withdrawnOrDeleted, true);
});
