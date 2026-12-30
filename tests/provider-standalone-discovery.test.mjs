// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { withTextLimit } from '../packages/core/src/parsing.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { assembleUsf, validateUsf } from '../packages/core/src/usf.ts';
import { makeTempDir } from './temp-dirs.mjs';

function parseStandaloneAsUsf(provider, targetPath) {
  assert.equal(
    typeof provider.discoverStandalone,
    'function',
    `Expected ${provider.name} to implement discoverStandalone()`,
  );
  const units = provider.discoverStandalone(targetPath);
  assert.ok(Array.isArray(units) && units.length > 0, `Expected ${provider.name}.discoverStandalone("${targetPath}") to return units`);
  const records = withTextLimit(Infinity, () =>
    units.flatMap((unit) => [...provider.parse(unit, null)]),
  );
  const assembled = assembleUsf(records);
  assert.ok(assembled.sessions.length >= 1, `Expected ${provider.name} standalone units to assemble >= 1 USF session`);
  for (const entry of assembled.sessions) {
    assert.deepEqual(
      validateUsf(entry.session, { profile: 'local', verifyTurnIds: true }),
      [],
      `Expected valid USF v1 from ${provider.name}`,
    );
  }
  return assembled.sessions;
}

test('discoverStandalone across all 13 file/directory built-in providers parses relocated files, compressed archives, and multi-file session directories losslessly', async () => {
  const dir = makeTempDir('standalone-providers-');
  const home = makeTempDir('standalone-empty-home-');
  const registry = createBuiltinProviderRegistry({}, { homeDir: home });
  const hugeSuffix = 'HUGE_PAYLOAD_' + 'X'.repeat(12_500) + '_TAIL_OK';

  // 4 SQLite-only providers do NOT expose discoverStandalone
  for (const sqliteOnly of ['alma', 'opencode', 'hermes', 'devin', 'zcode']) {
    assert.equal(registry.get(sqliteOnly)?.discoverStandalone, undefined);
  }

  // 1. claude: single .jsonl + sibling <id>/subagents/ + <id>/workflows/
  const claudeDir = join(dir, 'relocated-claude');
  const claudeId = 'cl-standalone-1';
  mkdirSync(join(claudeDir, claudeId, 'subagents'), { recursive: true });
  mkdirSync(join(claudeDir, claudeId, 'workflows'), { recursive: true });
  const claudeMain = join(claudeDir, `${claudeId}.jsonl`);
  writeFileSync(
    claudeMain,
    [
      {
        type: 'user',
        uuid: 'cu1',
        parentUuid: null,
        sessionId: claudeId,
        timestamp: '2026-07-10T10:00:00.000Z',
        cwd: '/work/claude',
        gitBranch: 'feat/x',
        version: '2.1.0',
        message: { role: 'user', content: 'Audit and run workflow' },
      },
      {
        type: 'assistant',
        uuid: 'ca1',
        parentUuid: 'cu1',
        sessionId: claudeId,
        timestamp: '2026-07-10T10:00:01.000Z',
        cwd: '/work/claude',
        gitBranch: 'feat/x',
        version: '2.1.0',
        message: {
          id: 'msg_c1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 120, output_tokens: 80 },
          content: [
            { type: 'text', text: hugeSuffix },
            { type: 'tool_use', id: 'tc_sub_1', name: 'Agent', input: { prompt: 'Check files' } },
          ],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  writeFileSync(
    join(claudeDir, claudeId, 'subagents', 'agent-a1.meta.json'),
    JSON.stringify({ agentId: 'agent-a1', agentType: 'Explore', description: 'Check files', toolUseId: 'tc_sub_1' }),
  );
  writeFileSync(
    join(claudeDir, claudeId, 'subagents', 'agent-a1.jsonl'),
    [
      {
        type: 'assistant',
        uuid: 'sub_a1',
        parentUuid: null,
        sessionId: claudeId,
        agentId: 'agent-a1',
        isSidechain: true,
        timestamp: '2026-07-10T10:00:02.000Z',
        cwd: '/work/claude',
        message: { id: 'msg_s1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'Subagent done' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  writeFileSync(
    join(claudeDir, claudeId, 'workflows', 'wf-run-1.json'),
    JSON.stringify({
      runId: 'wf-run-1',
      workflowName: 'lint-check',
      status: 'completed',
      startedAt: '2026-07-10T10:00:03.000Z',
      durationMs: 500,
      agents: [],
    }),
  );
  const claudeSessions = parseStandaloneAsUsf(registry.get('claude'), claudeMain);
  assert.equal(claudeSessions.length, 1);
  const claudeAsst = claudeSessions[0].session.turns[0].items[1];
  assert.equal(claudeAsst.content[0].text, hugeSuffix);
  assert.equal(claudeAsst.content[1].runs[0].items[0].content, 'Subagent done');
  assert.ok(claudeSessions[0].session.turns[0].items.some((it) => it.type === 'run' && it.run.kind === 'workflow'));

  // 2. codex: .jsonl.zst compressed rollout AND parent + child rollout directory
  const codexDir = join(dir, 'relocated-codex');
  mkdirSync(codexDir, { recursive: true });
  const codexParentLines = [
    {
      timestamp: '2026-07-10T11:00:00.000Z',
      type: 'session_meta',
      payload: { id: '01970000-0000-7000-8000-000000000001', timestamp: '2026-07-10T11:00:00.000Z', cwd: '/work/codex', cli_version: '0.12.0' },
    },
    {
      timestamp: '2026-07-10T11:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Compress Codex test' },
    },
    {
      timestamp: '2026-07-10T11:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: hugeSuffix }],
      },
    },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  const codexZstFile = join(codexDir, 'rollout-parent.jsonl.zst');
  writeFileSync(codexZstFile, zstdCompressSync(Buffer.from(codexParentLines, 'utf8')));
  const codexChildFile = join(codexDir, 'rollout-child.jsonl');
  writeFileSync(
    codexChildFile,
    [
      {
        timestamp: '2026-07-10T11:00:01.500Z',
        type: 'session_meta',
        payload: {
          id: '01970000-0000-7000-8000-000000000002',
          timestamp: '2026-07-10T11:00:01.500Z',
          cwd: '/work/codex',
          source: { subagent: { thread_spawn: { parent_thread_id: '01970000-0000-7000-8000-000000000001', depth: 1 } } },
        },
      },
      {
        timestamp: '2026-07-10T11:00:01.800Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex child finding' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const codexSingle = parseStandaloneAsUsf(registry.get('codex'), codexZstFile);
  assert.equal(codexSingle[0].session.turns[0].items[1].content, hugeSuffix);
  const codexFamily = parseStandaloneAsUsf(registry.get('codex'), codexDir);
  assert.equal(codexFamily.length, 1);
  assert.ok(codexFamily[0].session.turns[0].items.some((it) => it.type === 'run' && it.run.kind === 'agent'));

  // 2b. codex ADR-0023: single standalone child rollout projects as started_by='agent' with origin.parent (no hollow 'unknown' shell), and 3-level directory nests R -> C -> G
  const { parseTraceInputSource } = await import('../packages/core/src/trace-io.ts');
  const standaloneChildRes = parseTraceInputSource({ kind: 'path', path: codexChildFile }, { providerRegistry: registry });
  assert.equal(standaloneChildRes.envelopes.length, 1);
  assert.equal(standaloneChildRes.envelopes[0].session.id, 'codex:01970000-0000-7000-8000-000000000002');
  assert.equal(standaloneChildRes.envelopes[0].session.harness.name, 'codex');
  assert.equal(standaloneChildRes.envelopes[0].session.started_by, 'agent');
  assert.deepEqual(standaloneChildRes.envelopes[0].origin?.parent, {
    session_id: 'codex:01970000-0000-7000-8000-000000000001',
  });

  // Self-parented single file (parent_thread_id === id) must not emit a self-referential UsfRunItem
  const selfParentDir = makeTempDir('standalone-codex-self-parent-');
  const selfParentFile = join(selfParentDir, 'rollout-self-parent.jsonl');
  writeFileSync(
    selfParentFile,
    [
      {
        timestamp: '2026-07-10T11:05:00.000Z',
        type: 'session_meta',
        payload: {
          id: '01970000-0000-7000-8000-000000000099',
          timestamp: '2026-07-10T11:05:00.000Z',
          cwd: '/work/codex',
          source: { subagent: { thread_spawn: { parent_thread_id: '01970000-0000-7000-8000-000000000099', depth: 1 } } },
        },
      },
      {
        timestamp: '2026-07-10T11:05:01.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Cyclic self parent' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  assert.equal(
    registry.get('codex').discoverStandalone(selfParentFile),
    null,
    'standalone Codex discovery must reject cyclic self-parented single rollout files',
  );

  const codexGrandchildFile = join(codexDir, 'rollout-grandchild.jsonl');
  writeFileSync(
    codexGrandchildFile,
    [
      {
        timestamp: '2026-07-10T11:00:01.600Z',
        type: 'session_meta',
        payload: {
          id: '01970000-0000-7000-8000-000000000003',
          timestamp: '2026-07-10T11:00:01.600Z',
          cwd: '/work/codex',
          source: { subagent: { thread_spawn: { parent_thread_id: '01970000-0000-7000-8000-000000000002', depth: 2 } } },
        },
      },
      {
        timestamp: '2026-07-10T11:00:01.700Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex grandchild finding' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const codex3Level = parseStandaloneAsUsf(registry.get('codex'), codexDir);
  assert.equal(codex3Level.length, 1, '3-level standalone Codex directory collapses into 1 root UsfSession');
  const depth1Run = codex3Level[0].session.turns[0].items.find((it) => it.type === 'run' && it.run.id === 'codex:01970000-0000-7000-8000-000000000002')?.run;
  assert.ok(depth1Run && depth1Run.kind === 'agent');
  assert.ok(
    depth1Run.items.some((it) => it.type === 'run' && it.run.id === 'codex:01970000-0000-7000-8000-000000000003'),
    'unlinked depth=2 grandchild nests inside depth=1 child items',
  );

  // 3 & 4. pi and omp
  const piFile = join(dir, 'standalone-pi.jsonl');
  writeFileSync(
    piFile,
    [
      { type: 'session', version: 3, id: 'pi-st-1', timestamp: '2026-07-10T12:00:00.000Z', cwd: '/work/pi' },
      { type: 'message', id: 'pu1', parentId: null, timestamp: '2026-07-10T12:00:01.000Z', message: { role: 'user', content: 'Hello Pi' } },
      { type: 'message', id: 'pa1', parentId: 'pu1', timestamp: '2026-07-10T12:00:02.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: hugeSuffix }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const piSessions = parseStandaloneAsUsf(registry.get('pi'), piFile);
  assert.equal(piSessions[0].session.harness.name, 'pi');
  assert.equal(piSessions[0].session.turns[0].items[1].content, hugeSuffix);

  const ompFile = join(dir, 'standalone-omp.jsonl');
  writeFileSync(
    ompFile,
    [
      { type: 'title', title: 'OMP Standalone Title' },
      { type: 'session', version: 3, id: 'omp-st-1', timestamp: '2026-07-10T12:05:00.000Z', cwd: '/work/omp' },
      { type: 'message', id: 'ou1', parentId: null, timestamp: '2026-07-10T12:05:01.000Z', message: { role: 'user', content: 'Hello OMP' } },
      { type: 'message', id: 'oa1', parentId: 'ou1', timestamp: '2026-07-10T12:05:02.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'OMP reply' }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const ompSessions = parseStandaloneAsUsf(registry.get('omp'), ompFile);
  assert.equal(ompSessions[0].session.harness.name, 'omp');
  assert.equal(ompSessions[0].session.title, 'OMP Standalone Title');

  // 5 & 6. deepseek (.jsonl.zstd) and dsbot (.jsonl)
  const dshLines = [
    { type: 'session', version: 1, id: 'dsh-st-1', createdAt: 1752152400000, cwd: '/work/dsh' },
    {
      type: 'user/message',
      seq: 1,
      time: 1752152401000,
      data: { id: 'du1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello DeepSeek' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1752152402000,
      data: { turn: 1, step: 1, message: { source: { model: 'deepseek-reasoner' }, content: [{ type: 'text', text: hugeSuffix }] } },
    },
  ];
  const dshZstdFile = join(dir, 'standalone-dsh.jsonl.zstd');
  const zstdFrames = Buffer.concat(dshLines.map((l) => zstdCompressSync(Buffer.from(JSON.stringify(l) + '\n', 'utf8'))));
  writeFileSync(dshZstdFile, zstdFrames);
  const dshSessions = parseStandaloneAsUsf(registry.get('deepseek'), dshZstdFile);
  assert.equal(dshSessions[0].session.harness.name, 'deepseek');
  assert.equal(dshSessions[0].session.turns[0].items[1].content, hugeSuffix);
  // Pi must NOT falsely match DeepSeek's slash-namespaced events or .jsonl.zstd!
  assert.equal(registry.get('pi').discoverStandalone(dshZstdFile), null);

  const dsbotFile = join(dir, 'standalone-dsbot.jsonl');
  writeFileSync(dsbotFile, dshLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  assert.equal(registry.get('pi').discoverStandalone(dsbotFile), null);
  const dsbotSessions = parseStandaloneAsUsf(registry.get('dsbot'), dsbotFile);
  assert.equal(dsbotSessions[0].session.harness.name, 'dsbot');

  // 7. kimi: session directory (state.json + wire.jsonl) AND standalone wire.jsonl
  const kimiSessionDir = join(dir, 'kimi-ses-1');
  mkdirSync(kimiSessionDir, { recursive: true });
  writeFileSync(
    join(kimiSessionDir, 'state.json'),
    JSON.stringify({ title: 'Kimi Standalone', cwd: '/work/kimi', createdAt: '2026-07-10T14:00:00.000Z', updatedAt: '2026-07-10T14:00:05.000Z' }),
  );
  const kimiWirePath = join(kimiSessionDir, 'wire.jsonl');
  writeFileSync(
    kimiWirePath,
    [
      { type: 'config.update', modelAlias: 'kimi-k2', time: '2026-07-10T14:00:00.000Z' },
      { type: 'context.append_message', time: '2026-07-10T14:00:01.000Z', message: { id: 'ku1', role: 'user', content: 'Hello Kimi' } },
      { type: 'context.append_message', time: '2026-07-10T14:00:02.000Z', message: { id: 'ka1', role: 'assistant', content: hugeSuffix } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const kimiDirSessions = parseStandaloneAsUsf(registry.get('kimi'), kimiSessionDir);
  assert.equal(kimiDirSessions[0].session.harness.name, 'kimi');
  assert.equal(kimiDirSessions[0].session.turns[0].items[1].content, hugeSuffix);
  const kimiFileSessions = parseStandaloneAsUsf(registry.get('kimi'), kimiWirePath);
  assert.equal(kimiFileSessions[0].session.harness.name, 'kimi');

  // 8 & 9. antigravity and antigravity-cli
  const agFile = join(dir, 'ag-transcript.jsonl');
  writeFileSync(
    agFile,
    [
      { type: 'USER_INPUT', step_index: 0, timestamp: '2026-07-10T15:00:00.000Z', content: '<USER_REQUEST>\nHello Antigravity\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 1, timestamp: '2026-07-10T15:00:01.000Z', content: hugeSuffix },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const agSessions = parseStandaloneAsUsf(registry.get('antigravity'), agFile);
  assert.equal(agSessions[0].session.harness.name, 'antigravity');
  assert.equal(agSessions[0].session.turns[0].items[1].content, hugeSuffix);
  const agCliSessions = parseStandaloneAsUsf(registry.get('antigravity-cli'), agFile);
  assert.equal(agCliSessions[0].session.harness.name, 'antigravity-cli');

  // 10. codexhost-antigravity (paired mapping + history or standalone history JSON)
  const chRoot = join(dir, 'codexhost-st');
  mkdirSync(join(chRoot, 'mapping-store', 'threads'), { recursive: true });
  mkdirSync(join(chRoot, 'antigravity-history'), { recursive: true });
  const chMapping = join(chRoot, 'mapping-store', 'threads', 'th-1.json');
  const chHistory = join(chRoot, 'antigravity-history', 'th-1.json');
  writeFileSync(
    chMapping,
    JSON.stringify({
      formatVersion: 1,
      harnessId: 'antigravity',
      state: 'ready',
      hostThreadId: 'th-1',
      cwd: '/work/ch',
      title: 'CodexHost Thread',
      nativeSessionRef: { harnessId: 'antigravity', nativeSessionId: 'nat-1' },
    }),
  );
  writeFileSync(
    chHistory,
    JSON.stringify({
      formatVersion: 1,
      nativeSessionId: 'nat-1',
      turns: [
        {
          input: [{ type: 'text', text: 'Hello CodexHost' }],
          items: [{ item: { type: 'agentMessage', text: hugeSuffix }, outcome: { status: 'succeeded' } }],
          outcome: { status: 'succeeded' },
        },
      ],
    }),
  );
  const chSessions = parseStandaloneAsUsf(registry.get('codexhost-antigravity'), chMapping);
  assert.equal(chSessions[0].session.harness.name, 'codexhost-antigravity');
  assert.equal(chSessions[0].session.turns[0].items[1].content, hugeSuffix);

  // 11. copilot: workspace transcript .jsonl
  const copilotFile = join(dir, 'copilot-session.jsonl');
  writeFileSync(
    copilotFile,
    [
      {
        type: 'session.start',
        id: 'ev0',
        timestamp: '2026-07-10T16:00:00.000Z',
        data: { sessionId: 'cp-st-1', version: 1, copilotVersion: '0.28.0', context: { cwd: '/work/copilot' } },
      },
      {
        type: 'user.message',
        id: 'ev1',
        parentId: 'ev0',
        timestamp: '2026-07-10T16:00:01.000Z',
        data: { content: 'Hello Copilot' },
      },
      {
        type: 'assistant.message',
        id: 'ev2',
        parentId: 'ev1',
        timestamp: '2026-07-10T16:00:02.000Z',
        data: { content: hugeSuffix },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const copilotSessions = parseStandaloneAsUsf(registry.get('copilot'), copilotFile);
  assert.equal(copilotSessions[0].session.harness.name, 'copilot');
  assert.equal(copilotSessions[0].session.turns[0].items[1].content, hugeSuffix);

  // 12. kiro: CLI .jsonl (with or without sidecar .json) and workspace sess_<id>/messages.jsonl
  const kiroCliJsonl = join(dir, 'kiro-cli-1.jsonl');
  writeFileSync(
    kiroCliJsonl,
    [
      { version: 'v1', kind: 'Prompt', data: { message_id: 'km1', meta: { timestamp: 1752160000000 }, content: [{ kind: 'text', data: 'Hello Kiro CLI' }] } },
      { version: 'v1', kind: 'AssistantMessage', data: { message_id: 'km2', meta: { timestamp: 1752160001000 }, content: [{ kind: 'text', data: hugeSuffix }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const kiroCliSessions = parseStandaloneAsUsf(registry.get('kiro'), kiroCliJsonl);
  assert.equal(kiroCliSessions[0].session.harness.name, 'kiro');
  assert.equal(kiroCliSessions[0].session.turns[0].items[1].content, hugeSuffix);

  const kiroWsDir = join(dir, 'sess_kiro_ws_1');
  mkdirSync(kiroWsDir, { recursive: true });
  writeFileSync(
    join(kiroWsDir, 'session.json'),
    JSON.stringify({ schemaVersion: '1.0.0', id: 'kiro-ws-1', workspacePaths: ['/work/kiro-ws'] }),
  );
  writeFileSync(
    join(kiroWsDir, 'messages.jsonl'),
    [
      { timestamp: '2026-07-10T17:00:00.000Z', payload: { type: 'user', content: 'Hello Kiro Workspace' } },
      { timestamp: '2026-07-10T17:00:01.000Z', payload: { type: 'assistant', content: 'Kiro workspace reply' } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const kiroWsSessions = parseStandaloneAsUsf(registry.get('kiro'), join(kiroWsDir, 'messages.jsonl'));
  assert.equal(kiroWsSessions[0].session.harness.name, 'kiro');

  // 13. minimax: sessionDir (manifest.json + messages.jsonl) and standalone messages.jsonl
  const mmDir = join(dir, 'minimax-ses-1');
  mkdirSync(mmDir, { recursive: true });
  writeFileSync(
    join(mmDir, 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, sessionId: 'mm-st-1', createdAtMs: 1752165000000 }),
  );
  const mmMessages = join(mmDir, 'messages.jsonl');
  writeFileSync(
    mmMessages,
    [
      { message_id: 'mm_u1', turn_id: 't1', message: { role: 'user', created_at_ms: 1752165000000, content: [{ type: 'text', text: 'Hello MiniMax' }] } },
      { message_id: 'mm_a1', turn_id: 't1', message: { role: 'assistant', created_at_ms: 1752165001000, content: [{ type: 'text', text: hugeSuffix }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const mmSessions = parseStandaloneAsUsf(registry.get('minimax'), mmMessages);
  assert.equal(mmSessions[0].session.harness.name, 'minimax');
  assert.equal(mmSessions[0].session.turns[0].items[1].content, hugeSuffix);

  // Cross-rejection: USF v1, ATIF v1.8, and HF STS-Format files must return `null` from ALL 13 providers!
  const usfFile = join(dir, 'sample.usf.json');
  writeFileSync(usfFile, JSON.stringify({ session: claudeSessions[0].session }));
  const atifFile = join(dir, 'sample.atif.json');
  writeFileSync(atifFile, JSON.stringify({ schema_version: 'ATIF-v1.8', session_id: 'atif-1', agent: { name: 'claude' }, steps: [] }));
  const stsFile = join(dir, 'sample.sts.jsonl');
  writeFileSync(
    stsFile,
    [
      { type: 'session', harness: 'claude', id: 'sts-1' },
      { type: 'message', message: { id: 'm1', role: 'user', content: 'Hi STS' } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  const fileProviders = [
    'claude', 'codex', 'pi', 'omp', 'deepseek', 'dsbot',
    'kimi', 'antigravity', 'antigravity-cli', 'codexhost-antigravity',
    'copilot', 'kiro', 'minimax',
  ];
  for (const pid of fileProviders) {
    const p = registry.get(pid);
    assert.equal(p.discoverStandalone(usfFile), null, `${pid} must not claim USF file`);
    assert.equal(p.discoverStandalone(atifFile), null, `${pid} must not claim ATIF file`);
    assert.equal(p.discoverStandalone(stsFile), null, `${pid} must not claim STS file`);
  }
});
