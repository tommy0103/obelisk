// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// End-to-end CLI tests for standalone raw harness transcript support across
// `obelisk trace import`, `obelisk trace convert`, and `obelisk trace view`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';
import { upstreamMessage, upstreamSession, upstreamStore } from './opencode-test-helpers.mjs';
import { opencodeSessionId } from '../packages/core/src/providers/opencode-identity.ts';

function runQueryJson(home, scriptBody) {
  const scriptPath = join(home, `q-raw-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(scriptPath, scriptBody);
  const res = runCli(['--query', scriptPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

test('Antigravity trace convert keeps one generation and dates its result at the output step', () => {
  // Two adjacent Desktop transcript_full.jsonl rows. Replaced text, arguments,
  // model, counts and step numbers; shifted both times by the same amount.
  const input = readFileSync(new URL('./fixtures/antigravity/planner-response.jsonl', import.meta.url), 'utf8');
  const home = makeTempDir('obelisk-planner-response-');
  for (const source of ['antigravity', 'antigravity-cli']) {
    const res = runCli(['trace', 'convert', '-', '--from', source, '--to', 'usf', '--profile', 'local'], { home, input });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const items = JSON.parse(res.stdout).session.turns.flatMap(turn => turn.items);
    assert.deepEqual(items.map(item => item.type), ['assistant'], source);
    const [step] = items;
    assert.equal(step.at, '2026-01-01T00:00:02.000Z');
    assert.equal(step.model, 'sample-model');
    assert.deepEqual(step.usage, { input: 100, cached: 90, output: 5 });
    assert.deepEqual(step.content.map(part => part.type), ['reasoning', 'text', 'tool_call']);
    assert.deepEqual(step.content[2].result, { at: '2026-01-01T00:00:15.000Z', content: 'sample' });
  }
});

test('obelisk trace import ingests relocated Claude session + sibling subagents/workflows as self-contained and survives source deletion & --build', () => {
  const home = makeTempDir('obelisk-raw-claude-home-');
  const archiveDir = makeTempDir('obelisk-raw-claude-archive-');

  const sessionId = 'cl-relocated-1';
  const longText = 'CLAUDE_RAW_IMPORT_BODY_' + 'R'.repeat(15_000) + '_END_BODY';
  const longThink = 'CLAUDE_RAW_THINK_' + 'T'.repeat(12_000) + '_END_THINK';
  const longToolOut = 'CLAUDE_RAW_TOOL_OUT_' + 'O'.repeat(13_000) + '_END_TOOL';

  mkdirSync(join(archiveDir, sessionId, 'subagents'), { recursive: true });
  mkdirSync(join(archiveDir, sessionId, 'workflows'), { recursive: true });
  const mainJsonl = join(archiveDir, `${sessionId}.jsonl`);

  writeFileSync(
    mainJsonl,
    [
      {
        type: 'user',
        uuid: 'u-rel-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-07-12T09:00:00.000Z',
        cwd: '/work/relocated-app',
        gitBranch: 'feat/standalone',
        version: '2.1.5',
        message: { role: 'user', content: 'Import my relocated Claude transcript' },
      },
      {
        type: 'assistant',
        uuid: 'a-rel-1',
        parentUuid: 'u-rel-1',
        sessionId,
        timestamp: '2026-07-12T09:00:02.000Z',
        cwd: '/work/relocated-app',
        gitBranch: 'feat/standalone',
        version: '2.1.5',
        message: {
          id: 'msg_rel_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 50 },
          content: [
            { type: 'thinking', thinking: longThink },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-rel-2',
        parentUuid: 'a-rel-1',
        sessionId,
        timestamp: '2026-07-12T09:00:02.200Z',
        cwd: '/work/relocated-app',
        gitBranch: 'feat/standalone',
        version: '2.1.5',
        message: {
          id: 'msg_rel_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 250 },
          content: [
            { type: 'text', text: longText },
          ],
        },
      },
      {
        type: 'assistant',
        uuid: 'a-rel-3',
        parentUuid: 'a-rel-2',
        sessionId,
        timestamp: '2026-07-12T09:00:02.400Z',
        cwd: '/work/relocated-app',
        gitBranch: 'feat/standalone',
        version: '2.1.5',
        message: {
          id: 'msg_rel_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 300 },
          content: [
            { type: 'tool_use', id: 'tc_rel_sub', name: 'Agent', input: { prompt: 'Inspect module' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u-rel-tr',
        parentUuid: 'a-rel-3',
        sessionId,
        timestamp: '2026-07-12T09:00:04.000Z',
        cwd: '/work/relocated-app',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc_rel_sub', content: longToolOut },
          ],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  writeFileSync(
    join(archiveDir, sessionId, 'subagents', 'agent-sub1.meta.json'),
    JSON.stringify({
      agentId: 'agent-sub1',
      agentType: 'Explore',
      description: 'Inspect module',
      toolUseId: 'tc_rel_sub',
    }),
  );
  writeFileSync(
    join(archiveDir, sessionId, 'subagents', 'agent-sub1.jsonl'),
    [
      {
        type: 'assistant',
        uuid: 'sub-msg-1',
        parentUuid: null,
        sessionId,
        agentId: 'agent-sub1',
        isSidechain: true,
        timestamp: '2026-07-12T09:00:03.000Z',
        cwd: '/work/relocated-app',
        message: {
          id: 'msg_sub_1',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          content: [{ type: 'text', text: 'RELOCATED_SUBAGENT_FINDING' }],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  writeFileSync(
    join(archiveDir, sessionId, 'workflows', 'wf-rel-1.json'),
    JSON.stringify({
      runId: 'wf-rel-1',
      workflowName: 'relocated-verify',
      status: 'completed',
      startedAt: '2026-07-12T09:00:05.000Z',
      durationMs: 420,
      agents: [],
    }),
  );

  const imp = runCli(['trace', 'import', mainJsonl], { home });
  assert.equal(imp.status, 0, imp.stderr);
  const report = JSON.parse(imp.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.format, 'claude');
  assert.deepEqual(report.importedSessions, [sessionId]);

  // Delete the entire archive directory on disk, then run `obelisk --build` (force rebuild)
  rmSync(archiveDir, { recursive: true, force: true });
  const rebuild = runCli(['--build'], { home });
  assert.equal(rebuild.status, 0, rebuild.stderr || rebuild.stdout);

  // Full retrieval surface works from in-DB usf_turns
  const searchRes = runCli(['--search', 'CLAUDE_RAW_IMPORT_BODY_'], { home });
  assert.equal(searchRes.status, 0, searchRes.stderr);
  const hits = JSON.parse(searchRes.stdout);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].session.id, sessionId);

  const queryData = runQueryJson(
    home,
    `
      const sess = sql("SELECT id, source, machine_id, project_path FROM sessions WHERE id = 'cl-relocated-1'");
      const subs = subagents('cl-relocated-1');
      const wfs = workflows('cl-relocated-1');
      const rawAsst = raw('a-rel-2', { limit: 60000 });
      const rawThink = raw('a-rel-2:think', { limit: 60000 });
      const rawTool = raw('tc_rel_sub', { limit: 60000 });
      return { sess, subs, wfs, rawAsst: rawAsst?.text, rawThink: rawThink?.text, rawTool: rawTool?.text };
    `,
  );
  assert.equal(queryData.sess.length, 1);
  assert.equal(queryData.sess[0].source, 'claude');
  assert.equal(queryData.sess[0].machine_id, 'imported');
  assert.equal(queryData.sess[0].project_path, '/work/relocated-app');
  assert.equal(queryData.subs.length, 1);
  assert.equal(queryData.wfs.length, 1);
  assert.ok(queryData.rawAsst.includes(longText));
  assert.ok(queryData.rawThink.includes(longThink));
  assert.ok(queryData.rawTool.includes(longToolOut));

  // Lossless re-export works without backing files
  const exported = runCli(['trace', 'export', '--session-id', sessionId, '--format', 'usf'], { home });
  assert.equal(exported.status, 0, exported.stderr);
  const exportedDoc = JSON.parse(exported.stdout);
  const asstParts = exportedDoc.session.turns[0].items[1].content;
  assert.equal(asstParts.find((p) => p.type === 'text').text, longText);
  assert.equal(asstParts.find((p) => p.type === 'reasoning').text, longThink);
});

test('obelisk trace import upgrades existing local external session in-place on relocated backup and isolates distinct colliding raw sessions', () => {
  const home = makeTempDir('obelisk-raw-upgrade-home-');
  const backupDir = makeTempDir('obelisk-raw-upgrade-backup-');
  const longOriginal = 'ORIGINAL_EXTERNAL_BODY_' + 'Z'.repeat(14_000) + '_TAIL';

  const watchedPath = seedLocalClaudeSession(home, {
    sessionId: 'same-logical-id',
    replyText: longOriginal,
  });
  assert.equal(runCli(['--build'], { home }).status, 0);

  // Copy watched .jsonl to an external backup folder, then import the backup
  const backupPath = join(backupDir, 'same-logical-id.jsonl');
  cpSync(watchedPath, backupPath);

  const upgradeImp = runCli(['trace', 'import', backupPath], { home });
  assert.equal(upgradeImp.status, 0, upgradeImp.stderr);
  const upgradeSummary = JSON.parse(upgradeImp.stdout);
  assert.deepEqual(upgradeSummary.importedSessions, ['same-logical-id']);

  // Delete BOTH the watched ~/.claude file and the backup file, then force `--build`
  unlinkSync(watchedPath);
  unlinkSync(backupPath);
  assert.equal(runCli(['--build'], { home }).status, 0);

  // Now import a DISTINCT raw Claude session sharing `same-logical-id` (different opening uuid)
  const collidingRawPath = join(backupDir, 'colliding-other.jsonl');
  writeFileSync(
    collidingRawPath,
    [
      {
        type: 'user',
        uuid: 'different-opening-uuid',
        parentUuid: null,
        sessionId: 'same-logical-id',
        timestamp: '2026-07-15T10:00:00.000Z',
        cwd: '/work/other-machine',
        message: { role: 'user', content: 'Different session with colliding ID' },
      },
      {
        type: 'assistant',
        uuid: 'different-reply-uuid',
        parentUuid: 'different-opening-uuid',
        sessionId: 'same-logical-id',
        timestamp: '2026-07-15T10:00:01.000Z',
        cwd: '/work/other-machine',
        message: {
          id: 'msg_other',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'COLLIDING_RAW_REPLY' }],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const collideImp = runCli(['trace', 'import', collidingRawPath, '--machine-id', 'peer-box'], { home });
  assert.equal(collideImp.status, 0, collideImp.stderr);
  assert.deepEqual(JSON.parse(collideImp.stdout).importedSessions, ['peer-box:same-logical-id']);

  const rows = runQueryJson(
    home,
    `
      const all = sql("SELECT id FROM sessions ORDER BY id");
      const origRaw = raw('same-logical-id-a1', { limit: 50000 });
      return { ids: all.map((r) => r.id), origRaw: origRaw?.text };
    `,
  );
  assert.deepEqual(rows.ids, ['peer-box:same-logical-id', 'same-logical-id']);
  assert.ok(rows.origRaw.includes(longOriginal));
});

test('obelisk trace convert & trace view support compressed archives (.jsonl.zst / .jsonl.zstd) and multi-file directories (Kimi, Codex, MiniMax with snapshots) without DB side effects', () => {
  const home = makeTempDir('obelisk-raw-convert-home-');
  const work = makeTempDir('obelisk-raw-convert-work-');

  // 1. Compressed Codex .jsonl.zst -> ATIF v1.8 via `trace convert`
  const codexLines = [
    {
      timestamp: '2026-07-12T11:00:00.000Z',
      type: 'session_meta',
      payload: { id: '01970000-0000-7000-8000-000000000099', timestamp: '2026-07-12T11:00:00.000Z', cwd: '/work/codex', cli_version: '0.14.0' },
    },
    {
      timestamp: '2026-07-12T11:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Convert compressed Codex' },
    },
    {
      timestamp: '2026-07-12T11:00:02.000Z',
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CODEX_ZST_CONVERTED_OK' }] },
    },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  const codexZstPath = join(work, 'rollout-archived.jsonl.zst');
  writeFileSync(codexZstPath, zstdCompressSync(Buffer.from(codexLines, 'utf8')));

  const codexToAtif = runCli(['trace', 'convert', codexZstPath, '--to', 'atif'], { home });
  assert.equal(codexToAtif.status, 0, codexToAtif.stderr);
  const atifDoc = JSON.parse(codexToAtif.stdout);
  assert.equal(atifDoc.schema_version, 'ATIF-v1.8');
  assert.equal(atifDoc.agent.name, 'codex');
  assert.ok(JSON.stringify(atifDoc.steps).includes('CODEX_ZST_CONVERTED_OK'));

  // 2. Multi-frame Zstandard DeepSeek .jsonl.zstd -> HF STS via `trace convert`
  const dshLines = [
    { type: 'session', version: 1, id: 'dsh-zstd-1', createdAt: 1752300000000, cwd: '/work/dsh' },
    {
      type: 'user/message',
      seq: 1,
      time: 1752300001000,
      data: { id: 'du1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello DSH Zstd' }] },
    },
    {
      type: 'assistant/message',
      seq: 2,
      time: 1752300002000,
      data: { turn: 1, step: 1, message: { source: { model: 'deepseek-reasoner' }, content: [{ type: 'text', text: 'DSH_ZSTD_STS_OK' }] } },
    },
  ];
  const dshZstdPath = join(work, 'dsh-archived.jsonl.zstd');
  writeFileSync(
    dshZstdPath,
    Buffer.concat(dshLines.map((l) => zstdCompressSync(Buffer.from(JSON.stringify(l) + '\n', 'utf8')))),
  );
  const dshToSts = runCli(['trace', 'convert', dshZstdPath, '--to', 'sts'], { home });
  assert.equal(dshToSts.status, 0, dshToSts.stderr);
  const stsObjs = dshToSts.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(stsObjs[0].type, 'session');
  assert.equal(stsObjs[0].harness, 'deepseek');
  assert.ok(dshToSts.stdout.includes('DSH_ZSTD_STS_OK'));

  // 3. Relocated MiniMax session directory WITH compaction snapshots/ -> USF via `trace convert`
  const mmDir = join(work, 'minimax-compacted-dir');
  mkdirSync(join(mmDir, 'snapshots'), { recursive: true });
  writeFileSync(
    join(mmDir, 'manifest.json'),
    JSON.stringify({ schemaVersion: 1, sessionId: 'mm-comp-1', createdAtMs: 1752310000000 }),
  );
  writeFileSync(
    join(mmDir, 'snapshots', 'g000000000000--comp1.jsonl'),
    [
      {
        message_id: 'mm_snap_u0',
        turn_id: 't0',
        history_artifact: { schemaVersion: 1, generation: 0 },
        message: { role: 'user', timestamp: 1752310000000, content: [{ type: 'text', text: 'PRE_COMPACTION_MINIMAX_PROMPT' }] },
      },
      {
        message_id: 'mm_snap_a0',
        turn_id: 't0',
        message: { role: 'assistant', timestamp: 1752310001000, content: [{ type: 'text', text: 'PRE_COMPACTION_MINIMAX_REPLY' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  writeFileSync(
    join(mmDir, 'messages.jsonl'),
    [
      {
        message_id: 'mm_active_u1',
        turn_id: 't1',
        history_artifact: {
          schemaVersion: 1,
          generation: 1,
          parentSnapshot: { generation: 0, compactionId: 'comp1' },
        },
        message: { role: 'user', timestamp: 1752310002000, content: [{ type: 'text', text: 'POST_COMPACTION_MINIMAX_PROMPT' }] },
      },
      {
        message_id: 'mm_active_a1',
        turn_id: 't1',
        message: { role: 'assistant', timestamp: 1752310003000, content: [{ type: 'text', text: 'POST_COMPACTION_MINIMAX_REPLY' }] },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const mmConvert = runCli(['trace', 'convert', mmDir, '--to', 'usf'], { home });
  assert.equal(mmConvert.status, 0, mmConvert.stderr);
  assert.ok(mmConvert.stdout.includes('PRE_COMPACTION_MINIMAX_REPLY'));
  assert.ok(mmConvert.stdout.includes('POST_COMPACTION_MINIMAX_REPLY'));

  // 4. Multi-file Kimi session directory -> `trace view --export-static`
  const kimiDir = join(work, 'kimi-dir-1');
  mkdirSync(kimiDir, { recursive: true });
  writeFileSync(
    join(kimiDir, 'state.json'),
    JSON.stringify({ title: 'Kimi Static View', cwd: '/work/kimi', createdAt: '2026-07-12T14:00:00.000Z' }),
  );
  writeFileSync(
    join(kimiDir, 'wire.jsonl'),
    [
      { type: 'config.update', modelAlias: 'kimi-k2', time: '2026-07-12T14:00:00.000Z' },
      { type: 'context.append_message', time: '2026-07-12T14:00:01.000Z', message: { id: 'ku1', role: 'user', content: 'View Kimi directory' } },
      { type: 'context.append_message', time: '2026-07-12T14:00:02.000Z', message: { id: 'ka1', role: 'assistant', content: 'KIMI_VIEWER_PRELOAD_OK' } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const staticSite = join(work, 'kimi-static-site');
  const kimiView = runCli(['trace', 'view', kimiDir, '--export-static', staticSite], { home });
  assert.equal(kimiView.status, 0, kimiView.stderr);
  const preload = JSON.parse(readFileSync(join(staticSite, 'trace-preload.json'), 'utf8'));
  assert.equal(preload.envelopes.length, 1);
  assert.equal(preload.envelopes[0].session.harness.name, 'kimi');
  assert.equal(preload.envelopes[0].workspace?.cwd, undefined, 'default static export uses published profile');
  assert.ok(JSON.stringify(preload.envelopes[0]).includes('KIMI_VIEWER_PRELOAD_OK'));

  // None of `trace convert` or `trace view <path> --export-static` may create ~/.obelisk!
  assert.equal(existsSync(join(home, '.obelisk')), false);

  // Now also `trace import` the Kimi directory into obelisk.sqlite
  const kimiImport = runCli(['trace', 'import', kimiDir], { home });
  assert.equal(kimiImport.status, 0, kimiImport.stderr);
  assert.equal(JSON.parse(kimiImport.stdout).format, 'kimi');
});

test('stdin (-) piping, wire-clone pair hints & overrides (pi/omp, deepseek/dsbot, antigravity/antigravity-cli), and distinct filename-less stdin IDs', () => {
  const home = makeTempDir('obelisk-raw-stdin-home-');
  const work = makeTempDir('obelisk-raw-stdin-work-');

  // 1. Wire-identical Pi / OMP transcript:
  //    - stdin (-) with auto -> primary `pi`
  //    - stdin (-) with `--from omp` -> `omp`
  //    - file under `.omp/` path with auto -> `omp`
  const sharedPiLines = [
    { type: 'session', version: 3, id: 'pi-clone-1', timestamp: '2026-07-13T10:00:00.000Z', cwd: '/work/pi' },
    { type: 'message', id: 'pu1', parentId: null, timestamp: '2026-07-13T10:00:01.000Z', message: { role: 'user', content: 'Clone pair check' } },
    { type: 'message', id: 'pa1', parentId: 'pu1', timestamp: '2026-07-13T10:00:02.000Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'Clone pair reply' }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';

  const autoPi = runCli(['trace', 'convert', '-', '--to', 'usf'], { home, input: sharedPiLines });
  assert.equal(autoPi.status, 0, autoPi.stderr);
  assert.equal(JSON.parse(autoPi.stdout).session.harness.name, 'pi');

  const explicitOmp = runCli(['trace', 'convert', '-', '--from', 'omp', '--to', 'usf'], { home, input: sharedPiLines });
  assert.equal(explicitOmp.status, 0, explicitOmp.stderr);
  assert.equal(JSON.parse(explicitOmp.stdout).session.harness.name, 'omp');

  const ompHintedFile = join(work, '.omp', 'sessions', 'hinted.jsonl');
  mkdirSync(join(work, '.omp', 'sessions'), { recursive: true });
  writeFileSync(ompHintedFile, sharedPiLines);
  const pathHintOmp = runCli(['trace', 'convert', ompHintedFile, '--to', 'usf'], { home });
  assert.equal(pathHintOmp.status, 0, pathHintOmp.stderr);
  assert.equal(JSON.parse(pathHintOmp.stdout).session.harness.name, 'omp');

  // 2. DeepSeek / DSBot clone pair: `.dsbot/` path hint -> `dsbot`, `--from dsbot` on stdin -> `dsbot`
  const dshText = [
    { type: 'session', version: 1, id: 'ds-clone-1', createdAt: 1752400000000, cwd: '/work/ds' },
    { type: 'user/message', seq: 1, time: 1752400001000, data: { id: 'u1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: 'Hi DSBot' }] } },
    { type: 'assistant/message', seq: 2, time: 1752400002000, data: { turn: 1, step: 1, message: { source: { model: 'deepseek-chat' }, content: [{ type: 'text', text: 'DSBot reply' }] } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';

  const dsbotHintFile = join(work, '.dsbot', 'sessions', 's1.jsonl');
  mkdirSync(join(work, '.dsbot', 'sessions'), { recursive: true });
  writeFileSync(dsbotHintFile, dshText);
  const autoDsbot = runCli(['trace', 'convert', dsbotHintFile, '--to', 'usf'], { home });
  assert.equal(autoDsbot.status, 0, autoDsbot.stderr);
  assert.equal(JSON.parse(autoDsbot.stdout).session.harness.name, 'dsbot');

  // Binary Zstandard compressed DeepSeek piped directly over stdin (-)!
  const zstdBuf = zstdCompressSync(Buffer.from(dshText, 'utf8'));
  const zstdStdin = runCli(['trace', 'convert', '-', '--from', 'dsbot', '--to', 'usf'], { home, input: zstdBuf });
  assert.equal(zstdStdin.status, 0, zstdStdin.stderr);
  assert.equal(JSON.parse(zstdStdin.stdout).session.harness.name, 'dsbot');

  // 3. Antigravity / Antigravity-CLI over stdin (-): two distinct Antigravity transcripts piped over stdin
  //    must NOT collide on literal sessionId "stdin" and must NOT leak temporary staging paths into `jsonl_path`!
  const ag1 = [
    { type: 'USER_INPUT', step_index: 0, timestamp: '2026-07-13T12:00:00.000Z', content: '<USER_REQUEST>\nFirst Antigravity stdin\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', step_index: 1, timestamp: '2026-07-13T12:00:01.000Z', content: 'First AG reply' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  const ag2 = [
    { type: 'USER_INPUT', step_index: 0, timestamp: '2026-07-13T13:00:00.000Z', content: '<USER_REQUEST>\nSecond Antigravity stdin\n</USER_REQUEST>' },
    { type: 'PLANNER_RESPONSE', step_index: 1, timestamp: '2026-07-13T13:00:01.000Z', content: 'Second AG reply' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';

  const impAg1 = runCli(['trace', 'import', '-'], { home, input: ag1 });
  assert.equal(impAg1.status, 0, impAg1.stderr);
  const impAg2 = runCli(['trace', 'import', '-', '--from', 'antigravity-cli'], { home, input: ag2 });
  assert.equal(impAg2.status, 0, impAg2.stderr);

  const agCheck = runQueryJson(
    home,
    `return sql("SELECT id, source, jsonl_path FROM sessions ORDER BY started_at");`,
  );
  assert.equal(agCheck.length, 2);
  assert.notEqual(agCheck[0].id, agCheck[1].id);
  assert.notEqual(agCheck[0].id, 'stdin');
  assert.equal(agCheck[0].source, 'antigravity');
  assert.equal(agCheck[1].source, 'antigravity-cli');
  assert.ok(agCheck[0].jsonl_path.startsWith('usf://imported/'), `expected usf://imported/* path, got ${agCheck[0].jsonl_path}`);
  assert.ok(agCheck[1].jsonl_path.startsWith('usf://imported/'), `expected usf://imported/* path, got ${agCheck[1].jsonl_path}`);
});

test('SQLite-only providers (opencode, hermes, devin, zcode) and invalid formats fail closed with actionable stderr diagnostics', () => {
  const home = makeTempDir('obelisk-raw-sqlite-fail-');
  const dummyFile = join(home, 'dummy.jsonl');
  writeFileSync(dummyFile, '{"type":"session"}\n');

  for (const sqliteProvider of ['opencode', 'hermes', 'devin', 'zcode']) {
    for (const cmdArgs of [
      ['trace', 'import', dummyFile, '--from', sqliteProvider],
      ['trace', 'convert', dummyFile, '--from', sqliteProvider, '--to', 'usf'],
      ['trace', 'view', '--no-open', dummyFile, '--format', sqliteProvider],
    ]) {
      const res = runCli(cmdArgs, { home });
      assert.equal(res.status, 1, cmdArgs.join(' '));
      assert.equal(res.stdout, '');
      assert.match(res.stderr, new RegExp(`Provider "${sqliteProvider}".*SQLite.*obelisk trace export --source ${sqliteProvider}`, 'i'));
    }
  }

  const bogus = runCli(['trace', 'import', dummyFile, '--from', 'not-a-provider'], { home });
  assert.equal(bogus.status, 1);
  assert.equal(bogus.stdout, '');
  assert.match(bogus.stderr, /Invalid --from "not-a-provider"/);
});

test('OpenCode CLI trace export keeps native result times in external and self-contained modes', () => {
  const oc = upstreamStore('v2.0.32', 'opencode.db', makeTempDir('obelisk-oc-rt-store-'));
  upstreamSession(oc.db, 'ses_cli_rt', 'session_v2');
  const end = 1_781_730_001_000;
  upstreamMessage(oc.db, 'ses_cli_rt', 'a1', 'assistant', 1, {
    content: [
      { type: 'tool', id: 'c1', name: 'bash', state: { status: 'completed', input: { command: 'build' }, content: 'ok' }, time: { created: end - 100, completed: end } },
      { type: 'tool', id: 'c2', name: 'bash', state: { status: 'completed', input: { command: 'legacy' }, content: 'old' } },
    ],
  });
  upstreamMessage(oc.db, 'ses_cli_rt', 'sh1', 'shell', 2, { shellID: 'sh1', command: 'git status', status: 'exited', exit: 0, output: 'clean', time: { created: end, completed: end + 500 } });
  oc.db.close();
  const home = makeTempDir('obelisk-oc-rt-cli-home-');
  const env = { OPENCODE_DB: oc.path };
  const sessionId = opencodeSessionId('ses_cli_rt', oc.path);
  const expected = { build: new Date(end).toISOString(), legacy: undefined, 'git status': new Date(end + 500).toISOString() };
  for (const mode of ['external', 'self-contained']) {
    assert.equal(runCli(['config', 'session-storage-mode', mode], { home, env }).status, 0);
    assert.equal(runCli(['--build'], { home, env }).status, 0);
    const res = runCli(['trace', 'export', '--session-id', sessionId, '--format', 'usf', '--profile', 'local'], { home, env });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const ats = Object.fromEntries(JSON.parse(res.stdout).session.turns.flatMap(t => t.items)
      .filter(i => i.type === 'assistant' && Array.isArray(i.content)).flatMap(i => i.content)
      .filter(p => p.type === 'tool_call').map(p => [p.input.command, 'at' in p.result ? p.result.at : undefined]));
    assert.deepEqual(ats, expected);
  }
});
