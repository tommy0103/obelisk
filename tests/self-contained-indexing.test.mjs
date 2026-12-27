// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { installSchema } from '../packages/core/src/db.ts';
import { getSessionStorageMode } from '../packages/core/src/persist-usf.ts';
import {
  createProviderIndexPlan,
  indexProviderPlan,
  indexProviderPlanStrict,
} from '../packages/core/src/provider-indexing.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { prepareRetainedSnapshot } from '../packages/core/src/snapshot.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { serializeTrace } from '../packages/core/src/usf-interop.ts';
import { configureConnection, nodeSqliteTransactionAdapter, runWriteTransaction } from '../packages/core/src/tx.ts';
import { runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { upstreamMessage, upstreamSession, upstreamStore } from './opencode-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function openTrackedIndexDb(prefix) {
  const dir = makeTempDir(prefix);
  const dbPath = join(dir, 'obelisk.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  configureConnection(rawDb, { busyTimeoutMs: 250 });
  installSchema(rawDb);

  const stats = {
    usfTurnReads: [],
    usfTurnInserts: [],
  };

  const trackedDb = {
    exec: (sql) => rawDb.exec(sql),
    close: () => rawDb.close(),
    get isTransaction() {
      return rawDb.isTransaction;
    },
    prepare(sql) {
      const stmt = rawDb.prepare(sql);
      const isGetTurn = sql.includes('SELECT codec, min_at, max_at, payload FROM usf_turns');
      const isInsertTurn = sql.includes('INSERT OR IGNORE INTO usf_turns');
      return {
        run: (...args) => {
          if (isInsertTurn) stats.usfTurnInserts.push(String(args[1]));
          return stmt.run(...args);
        },
        get: (...args) => {
          if (isGetTurn) stats.usfTurnReads.push(String(args[1]));
          return stmt.get(...args);
        },
        all: (...args) => stmt.all(...args),
        ...(stmt.iterate ? { iterate: (...args) => stmt.iterate(...args) } : {}),
      };
    },
  };

  return { dir, dbPath, rawDb, trackedDb, stats };
}

function claudeTurnLines(sessionId, turnIdx, prevUuid, { replyText, withSubagentToolId, baseMs = 1_720_000_000_000 } = {}) {
  const uUuid = `${sessionId}-u-${turnIdx}`;
  const aUuid = `${sessionId}-a-${turnIdx}`;
  const uTs = new Date(baseMs + turnIdx * 10_000).toISOString();
  const aTs = new Date(baseMs + turnIdx * 10_000 + 1000).toISOString();
  const out = [
    {
      type: 'user',
      uuid: uUuid,
      parentUuid: prevUuid,
      sessionId,
      timestamp: uTs,
      cwd: '/work/sc-proj',
      gitBranch: 'main',
      version: '2.1.0',
      message: { role: 'user', content: `Turn ${turnIdx} user question` },
    },
  ];

  if (withSubagentToolId) {
    const resUuid = `${sessionId}-tr-${turnIdx}`;
    out.push(
      {
        type: 'assistant',
        uuid: aUuid,
        parentUuid: uUuid,
        sessionId,
        timestamp: aTs,
        cwd: '/work/sc-proj',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          id: `msg_call_${turnIdx}`,
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 300, output_tokens: 90 },
          content: [
            { type: 'text', text: replyText ?? `Launching subagent in turn ${turnIdx}` },
            {
              type: 'tool_use',
              id: withSubagentToolId,
              name: 'Agent',
              input: { description: 'Background audit', prompt: 'Inspect module' },
            },
          ],
        },
      },
      {
        type: 'user',
        uuid: resUuid,
        parentUuid: aUuid,
        sessionId,
        timestamp: new Date(baseMs + turnIdx * 10_000 + 2000).toISOString(),
        cwd: '/work/sc-proj',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: withSubagentToolId,
              content: 'Subagent started',
            },
          ],
        },
      },
    );
    return { lines: out, tailUuid: resUuid };
  }

  out.push({
    type: 'assistant',
    uuid: aUuid,
    parentUuid: uUuid,
    sessionId,
    timestamp: aTs,
    cwd: '/work/sc-proj',
    gitBranch: 'main',
    version: '2.1.0',
    message: {
      id: `msg_call_${turnIdx}`,
      role: 'assistant',
      model: 'claude-opus-4-6',
      usage: { input_tokens: 200 + turnIdx, output_tokens: 60 + turnIdx },
      content: [{ type: 'text', text: replyText ?? `Assistant answer ${turnIdx}` }],
    },
  });
  return { lines: out, tailUuid: aUuid };
}

test('self-contained incremental indexing: 22-turn tail append and historical subagent update preserve cursors and O(delta + |T_affected|) turn operations', () => {
  const { dir, rawDb, trackedDb, stats } = openTrackedIndexDb('sc-22-turns-');
  try {
    const claudeRoot = join(dir, '.claude');
    const projDir = join(claudeRoot, 'projects', '-work-sc-proj');
    const sessionId = 'sc-long-session';
    const subDir = join(projDir, sessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });

    const mainFile = join(projDir, `${sessionId}.jsonl`);
    const allLines = [];
    let prevUuid = null;
    const hugeTurn0 = 'TURN0_HUGE_' + 'Z'.repeat(16_000) + '_END0';
    for (let i = 0; i < 21; i++) {
      const built = claudeTurnLines(sessionId, i, prevUuid, {
        ...(i === 0 ? { replyText: hugeTurn0 } : {}),
        ...(i === 3 ? { withSubagentToolId: 'toolu_sub_turn3' } : {}),
      });
      allLines.push(...built.lines);
      prevUuid = built.tailUuid;
    }
    writeFileSync(mainFile, allLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    // Subagent linked to Turn 3 (`toolu_sub_turn3`)
    const subMetaFile = join(subDir, 'agent-bg3.meta.json');
    const subFile = join(subDir, 'agent-bg3.jsonl');
    writeFileSync(
      subMetaFile,
      JSON.stringify({
        agentId: 'agent-bg3',
        agentType: 'Explore',
        description: 'Turn 3 background explorer',
        toolUseId: 'toolu_sub_turn3',
      }),
    );
    writeFileSync(
      subFile,
      [
        {
          type: 'user',
          uuid: 'bg3-u1',
          parentUuid: null,
          sessionId,
          agentId: 'agent-bg3',
          isSidechain: true,
          timestamp: new Date(1_720_000_000_000 + 30_000 + 1200).toISOString(),
          cwd: '/work/sc-proj',
          message: { role: 'user', content: 'Inspect module' },
        },
        {
          type: 'assistant',
          uuid: 'bg3-a1',
          parentUuid: 'bg3-u1',
          sessionId,
          agentId: 'agent-bg3',
          isSidechain: true,
          timestamp: new Date(1_720_000_000_000 + 30_000 + 1500).toISOString(),
          cwd: '/work/sc-proj',
          message: {
            id: 'msg_bg3_1',
            role: 'assistant',
            model: 'claude-haiku-4-5',
            usage: { input_tokens: 100, output_tokens: 40 },
            content: [{ type: 'text', text: 'Initial subagent finding' }],
          },
        },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );

    const claude = createClaudeProvider({ rootDir: claudeRoot });
    const parseCursors = [];
    const instrumentedClaude = {
      ...claude,
      parse(unit, cursor) {
        parseCursors.push({ key: unit.key, cursor });
        return claude.parse(unit, cursor);
      },
    };
    const registry = createProviderRegistry([instrumentedClaude]);
    const txDb = nodeSqliteTransactionAdapter(trackedDb);

    // 1. Initial self-contained index
    const plan1 = createProviderIndexPlan(trackedDb, registry, {
      sessionStorageMode: 'self-contained',
    });
    const res1 = indexProviderPlan({
      db: trackedDb,
      plan: plan1,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });
    assert.equal(res1.complete, true);
    assert.equal(getSessionStorageMode(rawDb, sessionId), 'self-contained');

    const turnIdsAfter1 = JSON.parse(
      rawDb.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(sessionId).turn_ids_json,
    );
    assert.equal(turnIdsAfter1.length, 21);

    // 2. Live tail append of Turn 21 (22nd turn) onto main .jsonl
    const turn21 = claudeTurnLines(sessionId, 21, prevUuid, {
      replyText: 'TURN21_LIVE_' + 'W'.repeat(12_000) + '_END21',
    });
    // Bump mtime slightly or append bytes (claude cursor checks size + mtime)
    appendFileSync(mainFile, turn21.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    parseCursors.length = 0;
    stats.usfTurnReads.length = 0;
    stats.usfTurnInserts.length = 0;

    const plan2 = createProviderIndexPlan(trackedDb, registry, {
      sessionStorageMode: 'self-contained',
    });
    assert.equal(plan2.items.length, 1);
    assert.notEqual(plan2.items[0].cursor, null, 'Incremental plan must pass stored cursor, never null');

    const res2 = indexProviderPlan({
      db: trackedDb,
      plan: plan2,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });
    assert.equal(res2.complete, true);
    assert.equal(parseCursors.length, 1);
    assert.notEqual(parseCursors[0].cursor, null, 'provider.parse must receive non-null cursor');

    // Closed historical turns T_0..T_19 must have 0 reads and 0 rewrites!
    for (let i = 0; i < 20; i++) {
      assert.equal(
        stats.usfTurnReads.includes(turnIdsAfter1[i]),
        false,
        `Closed historical turn T_${i} must not be decompressed on tail append`,
      );
      assert.equal(
        stats.usfTurnInserts.includes(turnIdsAfter1[i]),
        false,
        `Closed historical turn T_${i} must not be rewritten on tail append`,
      );
    }
    assert.equal(stats.usfTurnInserts.length, 1, 'Only the newly appended turn T_21 should be written');

    const turnIdsAfter2 = JSON.parse(
      rawDb.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(sessionId).turn_ids_json,
    );
    assert.equal(turnIdsAfter2.length, 22);

    // 3. Background subagent append targeting historical Turn 3 (`j = 3 < 21`)
    appendFileSync(
      subFile,
      JSON.stringify({
        type: 'assistant',
        uuid: 'bg3-a2',
        parentUuid: 'bg3-a1',
        sessionId,
        agentId: 'agent-bg3',
        isSidechain: true,
        timestamp: new Date(1_720_000_000_000 + 30_000 + 1800).toISOString(),
        cwd: '/work/sc-proj',
        message: {
          id: 'msg_bg3_2',
          role: 'assistant',
          model: 'claude-haiku-4-5',
          usage: { input_tokens: 140, output_tokens: 55 },
          content: [{ type: 'text', text: 'Late background subagent completion in turn 3' }],
        },
      }) + '\n',
    );

    parseCursors.length = 0;
    stats.usfTurnReads.length = 0;
    stats.usfTurnInserts.length = 0;

    const plan3 = createProviderIndexPlan(trackedDb, registry, {
      sessionStorageMode: 'self-contained',
    });
    assert.equal(plan3.items.length, 1);
    assert.equal(plan3.items[0].unit.key, subFile);
    assert.notEqual(plan3.items[0].cursor, null);

    indexProviderPlan({
      db: trackedDb,
      plan: plan3,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });
    assert.equal(parseCursors.length, 1);
    assert.notEqual(parseCursors[0].cursor, null);

    // Suffix turns T_4..T_21 and early turns T_0..T_1 must NOT be decompressed!
    for (let s = 4; s < 22; s++) {
      assert.equal(
        stats.usfTurnReads.includes(turnIdsAfter2[s]),
        false,
        `Suffix turn T_${s} must not be decompressed when subagent updates T_3`,
      );
    }
    assert.equal(stats.usfTurnReads.includes(turnIdsAfter2[0]), false);
    assert.equal(stats.usfTurnReads.includes(turnIdsAfter2[1]), false);
    assert.equal(stats.usfTurnInserts.length, 1);

    // Verify lossless USF export after deleting the entire `.claude` directory!
    unlinkSync(mainFile);
    unlinkSync(subFile);
    unlinkSync(subMetaFile);

    const selected = selectIndexedSessions(rawDb, { sessionIds: [sessionId] });
    const [exported] = exportIndexedSessionsAsUsf(rawDb, selected, { providerRegistry: registry });
    assert.equal(exported.session.turns.length, 22);
    assert.equal(exported.session.turns[0].items[1].content, hugeTurn0);
    assert.ok(exported.session.turns[21].items[1].content.endsWith('_END21'));
    const turn3Call = exported.session.turns[3].items[1].content.find((p) => p.type === 'tool_call');
    assert.equal(turn3Call.runs[0].items.length, 3);
    assert.equal(turn3Call.runs[0].items[2].content, 'Late background subagent completion in turn 3');
  } finally {
    rawDb.close();
  }
});

test('self-contained line-by-line split call_id streaming converges to identical USF turn hash as full cursor=null parse', () => {
  const { dir: incDir, rawDb: incDb } = openTrackedIndexDb('sc-split-call-inc-');
  const { dir: fullDir, rawDb: fullDb } = openTrackedIndexDb('sc-split-call-full-');
  try {
    const incRoot = join(incDir, '.claude');
    const fullRoot = join(fullDir, '.claude');
    const incProj = join(incRoot, 'projects', '-work-stream');
    const fullProj = join(fullRoot, 'projects', '-work-stream');
    mkdirSync(incProj, { recursive: true });
    mkdirSync(fullProj, { recursive: true });

    const sid = 'stream-call-1';
    const streamLines = [
      {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-07-05T10:00:00.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: { role: 'user', content: 'Read config and summarize' },
      },
      {
        type: 'assistant',
        uuid: 'a1_think',
        parentUuid: 'u1',
        sessionId: sid,
        timestamp: '2026-07-05T10:00:01.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          id: 'msg_shared_api_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 20, output_tokens_details: { thinking_tokens: 20 } },
          content: [{ type: 'thinking', thinking: 'Let me read config.json first.' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1_text',
        parentUuid: 'a1_think',
        sessionId: sid,
        timestamp: '2026-07-05T10:00:02.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          id: 'msg_shared_api_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 45, output_tokens_details: { thinking_tokens: 20 } },
          content: [{ type: 'text', text: 'Checking config.json now.' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a1_tool',
        parentUuid: 'a1_text',
        sessionId: sid,
        timestamp: '2026-07-05T10:00:03.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          id: 'msg_shared_api_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 500, output_tokens: 70, output_tokens_details: { thinking_tokens: 20 } },
          content: [{ type: 'tool_use', id: 'tc_read_1', name: 'Read', input: { file_path: '/work/stream/config.json' } }],
        },
      },
      {
        type: 'user',
        uuid: 'u1_res',
        parentUuid: 'a1_tool',
        sessionId: sid,
        timestamp: '2026-07-05T10:00:04.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tc_read_1', content: '{"port":8080}' }],
        },
      },
      {
        type: 'assistant',
        uuid: 'a2_final',
        parentUuid: 'u1_res',
        sessionId: sid,
        timestamp: '2026-07-05T10:00:05.000Z',
        cwd: '/work/stream',
        gitBranch: 'main',
        version: '2.1.0',
        message: {
          id: 'msg_shared_api_2',
          role: 'assistant',
          model: 'claude-opus-4-6',
          usage: { input_tokens: 580, output_tokens: 30 },
          content: [{ type: 'text', text: 'The configured port is 8080.' }],
        },
      },
    ];

    const incFile = join(incProj, `${sid}.jsonl`);
    writeFileSync(incFile, '');
    const incReg = createProviderRegistry([createClaudeProvider({ rootDir: incRoot })]);
    const incTx = nodeSqliteTransactionAdapter(incDb);

    // Feed 1 JSONL line per incremental pass!
    for (const line of streamLines) {
      appendFileSync(incFile, JSON.stringify(line) + '\n');
      const plan = createProviderIndexPlan(incDb, incReg, { sessionStorageMode: 'self-contained' });
      indexProviderPlan({
        db: incDb,
        plan,
        runTransaction: (label, work) => runWriteTransaction(incTx, work, { label }),
        onError: (err) => {
          throw err;
        },
      });
    }

    // Compare against one-shot full parse
    const fullFile = join(fullProj, `${sid}.jsonl`);
    writeFileSync(fullFile, streamLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const fullReg = createProviderRegistry([createClaudeProvider({ rootDir: fullRoot })]);
    const fullTx = nodeSqliteTransactionAdapter(fullDb);
    const fullPlan = createProviderIndexPlan(fullDb, fullReg, { sessionStorageMode: 'self-contained' });
    indexProviderPlan({
      db: fullDb,
      plan: fullPlan,
      runTransaction: (label, work) => runWriteTransaction(fullTx, work, { label }),
      onError: (err) => {
        throw err;
      },
    });

    const [incEnv] = exportIndexedSessionsAsUsf(incDb, selectIndexedSessions(incDb, { sessionIds: [sid] }));
    const [fullEnv] = exportIndexedSessionsAsUsf(fullDb, selectIndexedSessions(fullDb, { sessionIds: [sid] }));
    assert.deepEqual(incEnv.session, fullEnv.session);
  } finally {
    incDb.close();
    fullDb.close();
  }
});

test('CLI E2E: self-contained mode retains deleted Claude and Pi transcripts across incremental tombstone refreshes and obelisk --build', () => {
  const home = makeTempDir('obelisk-sc-e2e-');

  const cfgRes = runCli(['config', 'session-storage-mode', 'self-contained'], { home });
  assert.equal(cfgRes.status, 0, cfgRes.stderr);

  const longClaudeText = 'CLAUDE_SC_SURVIVOR_' + 'C'.repeat(21_000) + '_CLAUDE_TAIL';
  const claudePath = seedLocalClaudeSession(home, {
    sessionId: 'claude-sc-1',
    replyText: longClaudeText,
  });

  // Also seed a Pi session (Pi emits tombstones on missing files during incremental refresh!)
  const piDir = join(home, '.pi', 'agent', 'sessions', '--work-pi-proj--');
  mkdirSync(piDir, { recursive: true });
  const piPath = join(piDir, '2026-07-02T10-00-00-000Z_pi-sc-1.jsonl');
  const longPiText = 'PI_SC_SURVIVOR_' + 'P'.repeat(18_000) + '_PI_TAIL';
  writeFileSync(
    piPath,
    [
      { type: 'session', version: 3, id: 'pi-sc-1', timestamp: '2026-07-02T10:00:00.000Z', cwd: '/work/pi-proj' },
      {
        type: 'message',
        id: 'pi_u1',
        parentId: null,
        timestamp: '2026-07-02T10:00:01.000Z',
        message: { role: 'user', content: 'Archive this Pi session in SQLite' },
      },
      {
        type: 'message',
        id: 'pi_a1',
        parentId: 'pi_u1',
        timestamp: '2026-07-02T10:00:02.000Z',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-sonnet-4-6',
          usage: { input: 250, output: 90 },
          content: [{ type: 'text', text: longPiText }],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  // Passive search triggers initial self-contained index without needing --build!
  const firstSearch = runCli(['--search', 'CLAUDE_SC_SURVIVOR'], { home });
  assert.equal(firstSearch.status, 0, firstSearch.stderr || firstSearch.stdout);
  assert.equal(JSON.parse(firstSearch.stdout).length, 1);

  // Physically delete BOTH raw .jsonl files on disk!
  unlinkSync(claudePath);
  unlinkSync(piPath);

  // 1. Force an incremental refresh (by seeding a tiny 2nd session so debounce/refresh runs or running --build)
  seedLocalClaudeSession(home, { sessionId: 'claude-sc-2', replyText: 'second session trigger' });
  const forceBuild = runCli(['--build'], { home });
  assert.equal(forceBuild.status, 0, forceBuild.stderr || forceBuild.stdout);

  // 2. Both deleted sessions remain 100% queryable via --search, --query sql()/raw(), and lossless trace export!
  const queryScript = join(home, 'verify-sc.mjs');
  writeFileSync(
    queryScript,
    `
      const rows = sql("SELECT id, source FROM sessions ORDER BY id");
      const claudeRaw = raw("claude-sc-1-a1", { offset: 0, limit: 30000 });
      const piMsg = sql("SELECT uuid FROM messages WHERE session_id LIKE 'pi:%' AND role = 'assistant'")[0];
      const piRaw = raw(piMsg.uuid, { offset: 0, limit: 30000 });
      return { rows, claudeRawText: claudeRaw?.text, piRawText: piRaw?.text };
    `,
  );
  const qRes = runCli(['--query', queryScript], { home });
  assert.equal(qRes.status, 0, qRes.stderr || qRes.stdout);
  const parsed = JSON.parse(qRes.stdout);
  assert.equal(parsed.rows.length, 3);
  assert.ok(parsed.claudeRawText.includes('_CLAUDE_TAIL'));
  assert.ok(parsed.piRawText.includes('_PI_TAIL'));

  const expRes = runCli(['trace', 'export', '--all', '--profile', 'local'], { home });
  assert.equal(expRes.status, 0, expRes.stderr);
  const exportedLines = expRes.stdout.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(exportedLines.length, 3);
});

test('mode transitions (external -> self-contained -> external) upgrade incrementally on change, bulk-upgrade on --build, and never drop stored BLOBs', () => {
  const { dir, rawDb } = openTrackedIndexDb('sc-mode-switch-');
  try {
    const claudeRoot = join(dir, '.claude');
    const registry = createProviderRegistry([createClaudeProvider({ rootDir: claudeRoot })]);
    const txDb = nodeSqliteTransactionAdapter(rawDb);

    const fUnchanged = seedLocalClaudeSession(dir, {
      sessionId: 'ext-unchanged',
      replyText: 'UNCHANGED_LONG_' + 'U'.repeat(14_000) + '_END_U',
    });
    const fActive = seedLocalClaudeSession(dir, {
      sessionId: 'ext-active',
      replyText: 'ACTIVE_TURN0_' + 'A'.repeat(14_000) + '_END_A0',
    });

    // 1. Index in default 'external' mode
    const pExt = createProviderIndexPlan(rawDb, registry, { sessionStorageMode: 'external' });
    indexProviderPlan({
      db: rawDb,
      plan: pExt,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => { throw err; },
    });
    assert.equal(getSessionStorageMode(rawDb, 'ext-unchanged'), 'external');
    assert.equal(getSessionStorageMode(rawDb, 'ext-active'), 'external');

    // 2. Switch to 'self-contained'; modify ONLY `ext-active` and add `new-sc`
    const turn1 = claudeTurnLines('ext-active', 1, 'ext-active-a1', { replyText: 'Active turn 1' });
    appendFileSync(fActive, turn1.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const fNewSc = seedLocalClaudeSession(dir, { sessionId: 'new-sc', replyText: 'Born self-contained' });

    const pScInc = createProviderIndexPlan(rawDb, registry, { sessionStorageMode: 'self-contained' });
    indexProviderPlan({
      db: rawDb,
      plan: pScInc,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => { throw err; },
    });

    assert.equal(getSessionStorageMode(rawDb, 'ext-unchanged'), 'external', 'Unchanged session stays external on incremental pass');
    assert.equal(getSessionStorageMode(rawDb, 'ext-active'), 'self-contained', 'Modified session upgrades to self-contained');
    assert.equal(getSessionStorageMode(rawDb, 'new-sc'), 'self-contained');

    // Delete `ext-active` disk file now -> Turn 0's >14k text must still export losslessly!
    unlinkSync(fActive);
    const [activeExport] = exportIndexedSessionsAsUsf(
      rawDb,
      selectIndexedSessions(rawDb, { sessionIds: ['ext-active'] }),
    );
    assert.equal(activeExport.session.turns.length, 2);
    assert.ok(activeExport.session.turns[0].items[1].content.endsWith('_END_A0'));

    // 3. Explicit force: true (--build) while in 'self-contained' upgrades `ext-unchanged` AND retains source-deleted `ext-active`!
    const pScForce = createProviderIndexPlan(rawDb, registry, {
      force: true,
      sessionStorageMode: 'self-contained',
    });
    const snap = prepareRetainedSnapshot(rawDb, pScForce.retainedSessions);
    runWriteTransaction(txDb, () => {
      snap.reset();
      indexProviderPlanStrict({ db: rawDb, plan: pScForce });
    });
    snap.close();

    assert.equal(getSessionStorageMode(rawDb, 'ext-unchanged'), 'self-contained');
    assert.equal(getSessionStorageMode(rawDb, 'ext-active'), 'self-contained');
    unlinkSync(fUnchanged);
    const [unchExport] = exportIndexedSessionsAsUsf(
      rawDb,
      selectIndexedSessions(rawDb, { sessionIds: ['ext-unchanged'] }),
    );
    assert.ok(unchExport.session.turns[0].items[1].content.endsWith('_END_U'));

    // 4. Switch back to 'external'; append Turn 1 to `new-sc` and add `born-ext`
    const newScTurn1 = claudeTurnLines('new-sc', 1, 'new-sc-a1', { replyText: 'Appended after switching global setting back to external' });
    appendFileSync(fNewSc, newScTurn1.lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    seedLocalClaudeSession(dir, { sessionId: 'born-ext', replyText: 'Born external' });

    const pBackExt = createProviderIndexPlan(rawDb, registry, { sessionStorageMode: 'external' });
    indexProviderPlan({
      db: rawDb,
      plan: pBackExt,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => { throw err; },
    });

    assert.equal(getSessionStorageMode(rawDb, 'new-sc'), 'self-contained', 'Existing self-contained session stays self-contained');
    assert.equal(getSessionStorageMode(rawDb, 'born-ext'), 'external');
    unlinkSync(fNewSc);
    const [newScExport] = exportIndexedSessionsAsUsf(
      rawDb,
      selectIndexedSessions(rawDb, { sessionIds: ['new-sc'] }),
    );
    assert.equal(newScExport.session.turns.length, 2);
  } finally {
    rawDb.close();
  }
});

test('cross-session started_by=agent subagent units (opencode) converge in discover() and stitch into parent on self-contained export', () => {
  const { rawDb } = openTrackedIndexDb('sc-opencode-sub-');
  const oc = upstreamStore('v2.0.32');
  try {
    upstreamSession(oc.db, 'ses_parent', 'session_v2');
    upstreamSession(oc.db, 'ses_child', 'session_v2', 'ses_parent');
    upstreamMessage(oc.db, 'ses_parent', 'msg_p_u1', 'user', 1, { text: 'Delegate to subagent' });
    upstreamMessage(oc.db, 'ses_parent', 'msg_p_a1', 'assistant', 2, {
      content: [
        { type: 'text', text: 'Running subagent' },
        {
          type: 'tool',
          id: 'call_sub_oc_1',
          name: 'task',
          state: {
            status: 'completed',
            input: { description: 'Subagent task', subagent_type: 'explore' },
            output: 'Subagent finished',
            metadata: { sessionId: 'ses_child' },
          },
        },
      ],
    });
    upstreamMessage(oc.db, 'ses_child', 'msg_c_u1', 'user', 1, { text: 'Explore the codebase' });
    upstreamMessage(oc.db, 'ses_child', 'msg_c_a1', 'assistant', 2, {
      content: [{ type: 'text', text: 'Found 3 entrypoints in packages/core.' }],
    });
    oc.db.close();

    const registry = createProviderRegistry([oc.provider]);
    const txDb = nodeSqliteTransactionAdapter(rawDb);

    // 1. Initial self-contained index
    const plan1 = createProviderIndexPlan(rawDb, registry, { sessionStorageMode: 'self-contained' });
    indexProviderPlan({
      db: rawDb,
      plan: plan1,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => { throw err; },
    });

    // Both parent and child exist in `sessions` as self-contained, and next incremental pass discovers 0 transcripts!
    const sessionRows = rawDb.prepare('SELECT id, started_by FROM sessions ORDER BY id').all();
    assert.equal(sessionRows.length, 2);
    const parentRow = sessionRows.find((r) => !r.started_by);
    const childRow = sessionRows.find((r) => r.started_by === 'agent');
    assert.ok(parentRow);
    assert.ok(childRow);
    assert.equal(getSessionStorageMode(rawDb, parentRow.id), 'self-contained');
    assert.equal(getSessionStorageMode(rawDb, childRow.id), 'self-contained');

    const plan2 = createProviderIndexPlan(rawDb, registry, { sessionStorageMode: 'self-contained' });
    assert.equal(
      plan2.items.filter((i) => i.unit.sessionId !== '').length,
      0,
      'Subsequent incremental pass must converge to 0 session units',
    );

    // Delete `opencode.db` completely and export parent session -> child subagent items are stitched into `tool_call.runs` or turn `run` item!
    unlinkSync(oc.path);
    const [parentEnv] = exportIndexedSessionsAsUsf(
      rawDb,
      selectIndexedSessions(rawDb, { sessionIds: [parentRow.id] }),
      { providerRegistry: registry },
    );
    const turn0Items = parentEnv.session.turns[0].items;
    const spawnCallId = `${parentRow.id}:m:000002:msg_p_a1:c:0001:tool:call:call_sub_oc_1`;
    const nestedRun = turn0Items
      .filter((it) => it.type === 'assistant' && Array.isArray(it.content))
      .flatMap((it) => it.content)
      .filter((p) => p.type === 'tool_call' && p.id === spawnCallId)
      .flatMap((p) => p.runs ?? [])[0];
    assert.ok(nestedRun, 'Child self-contained session must nest inside parent task tool_call.runs[]');
    assert.equal(nestedRun.kind, 'agent');
    assert.equal(nestedRun.items.length, 2);
    assert.equal(nestedRun.items[1].content, 'Found 3 entrypoints in packages/core.');

    // Standalone child export emits origin.parent in local profile and strips origin in published profile
    const [childEnv] = exportIndexedSessionsAsUsf(
      rawDb,
      selectIndexedSessions(rawDb, { sessionIds: [childRow.id] }),
      { providerRegistry: registry },
    );
    assert.deepEqual(childEnv.origin?.parent, {
      session_id: parentRow.id,
      tool_call_id: spawnCallId,
    });
    const publishedChildJson = serializeTrace([childEnv], { format: 'usf', profile: 'published' });
    assert.equal(publishedChildJson.includes(parentRow.id), false);
    assert.equal(publishedChildJson.includes(spawnCallId), false);

    // Self-contained Topology B subagent queries report accurate non-zero counts
    const query = createQueryApi(rawDb, { providerRegistry: registry });
    const subs = query.subagents(parentRow.id);
    assert.equal(subs.length, 1);
    assert.equal(subs[0].parent_tool_use_id, spawnCallId);
    assert.equal(subs[0].messageCount, 2);
  } finally {
    rawDb.close();
  }
});

test('self-contained root-tree countMode=delta incrementally folds multi-child and depth>=2 grandchild appends identically to a fresh cursor=null parse', async () => {
  const { persistSelfContainedUnit } = await import('../packages/core/src/usf-incremental.ts');

  const rootFile = join(makeTempDir('sc-root-tree-delta-'), 'root-rollout.jsonl');
  writeFileSync(rootFile, '{}\n');
  const SID = 'codex:tree-root';
  const C1 = 'codex:tree-c1';
  const C2 = 'codex:tree-c2';
  const G1 = 'codex:tree-g1';
  const G2 = 'codex:tree-g2';
  const ts = (s) => `2026-07-03T12:00:${String(s).padStart(2, '0')}.000Z`;
  const msg = (uuid, role, text, s, extra = {}) => ({
    kind: 'message',
    uuid,
    session_id: SID,
    type: role,
    parent_uuid: null,
    timestamp: ts(s),
    role,
    text,
    content_type: 'text',
    is_meta: 0,
    visibility: 'visible',
    model: 'gpt-5.4',
    is_sidechain: extra.agent_id ? 1 : 0,
    agent_id: null,
    input_tokens: null,
    output_tokens: null,
    cwd: '/work/tree',
    skill: null,
    source: 'codex',
    ...extra,
  });

  const step1Records = [
    msg('r:1', 'user', 'Turn 0 user question', 1, { parent_uuid: null }),
    msg('r:2', 'assistant', null, 2, { parent_uuid: 'r:1', content_type: 'tool_use', call_id: 'gen_r_0' }),
    { kind: 'tool_call', id: 'call_c1', message_uuid: 'r:2', session_id: SID, name: 'spawn_agent', presentation: 'default', input_json: '{"task_name":"c1"}', file_path: null },
    { kind: 'tool_call', id: 'call_c2', message_uuid: 'r:2', session_id: SID, name: 'spawn_agent', presentation: 'default', input_json: '{"task_name":"c2"}', file_path: null },
    // Child C1 spawns linked Grandchild G1
    { kind: 'subagent', session_id: SID, agent_id: C1, parent_tool_use_id: 'call_c1', agent_type: 'worker', description: 'C1' },
    msg('c1:1', 'user', 'C1 task', 3, { agent_id: C1, is_meta: 1, harness_kind: 'task' }),
    msg('c1:2', 'assistant', null, 4, { agent_id: C1, parent_uuid: 'c1:1', content_type: 'tool_use' }),
    { kind: 'tool_call', id: 'call_g1', message_uuid: 'c1:2', session_id: SID, name: 'spawn_agent', presentation: 'default', input_json: '{"task_name":"g1"}', file_path: null },
    { kind: 'subagent', session_id: SID, agent_id: G1, parent_tool_use_id: 'call_g1', parent_agent_id: C1, agent_type: 'explorer', description: 'G1' },
    msg('g1:1', 'user', 'G1 task', 5, { agent_id: G1, is_meta: 1, harness_kind: 'task' }),
    // Child C2 + initially unlinked Grandchild G2 (spawn output not landed yet)
    { kind: 'subagent', session_id: SID, agent_id: C2, parent_tool_use_id: 'call_c2', agent_type: 'worker', description: 'C2' },
    msg('c2:1', 'user', 'C2 task', 6, { agent_id: C2, is_meta: 1, harness_kind: 'task' }),
    { kind: 'subagent', session_id: SID, agent_id: G2, parent_tool_use_id: null, parent_agent_id: C2, agent_type: 'explorer', description: 'G2' },
    msg('g2:1', 'user', 'G2 task', 7, { agent_id: G2, is_meta: 1, harness_kind: 'task' }),
    { kind: 'session', id: SID, title: 'Tree', project: '-work-tree', started_at: ts(1), ended_at: ts(7), git_branch: 'main', version: '0.179.0', message_count: 1, countMode: 'total', jsonl_path: rootFile, source: 'codex' },
  ];

  // Step 2: Child-only root-tree delta! Main root R emits NO messages (only SessionRecord countMode='delta'),
  // while C1, C2, G1, and G2 ALL append concurrently in one IndexUnit delta.
  const step2Delta = [
    msg('c1:3', 'assistant', 'C1 interim check', 8, { agent_id: C1, parent_uuid: 'c1:2' }),
    { kind: 'subagent', session_id: SID, agent_id: C1, parent_tool_use_id: 'call_c1', agent_type: 'worker', description: 'C1' },
    msg('g1:2', 'assistant', 'G1 finished analysis', 9, { agent_id: G1, parent_uuid: 'g1:1' }),
    { kind: 'subagent', session_id: SID, agent_id: G1, parent_tool_use_id: 'call_g1', parent_agent_id: C1, agent_type: 'explorer', description: 'G1', duration_ms: 4000, total_tokens: 120 },
    msg('c2:2', 'assistant', 'C2 working', 10, { agent_id: C2, parent_uuid: 'c2:1' }),
    { kind: 'subagent', session_id: SID, agent_id: C2, parent_tool_use_id: 'call_c2', agent_type: 'worker', description: 'C2' },
    msg('g2:2', 'assistant', 'G2 unlinked progress', 11, { agent_id: G2, parent_uuid: 'g2:1' }),
    { kind: 'subagent', session_id: SID, agent_id: G2, parent_tool_use_id: null, parent_agent_id: C2, agent_type: 'explorer', description: 'G2' },
    { kind: 'session', id: SID, title: 'Tree', project: '-work-tree', started_at: ts(1), ended_at: ts(11), git_branch: 'main', version: '0.179.0', message_count: 0, countMode: 'delta', jsonl_path: rootFile, source: 'codex' },
  ];

  // Step 3: Mixed main + child delta! Root R completes its split gen_r_0 assistant call and starts Turn 1,
  // while C2 emits tool_call(call_g2) and G2 supplies parent_tool_use_id='call_g2' + final message.
  const step3Delta = [
    msg('r:3', 'assistant', 'Both children launched.', 12, { parent_uuid: 'r:2', call_id: 'gen_r_0' }),
    msg('r:4', 'user', 'Turn 1 follow-up', 13, { parent_uuid: 'r:3' }),
    msg('r:5', 'assistant', 'Turn 1 answer', 14, { parent_uuid: 'r:4' }),
    msg('c2:3', 'assistant', null, 15, { agent_id: C2, parent_uuid: 'c2:2', content_type: 'tool_use' }),
    { kind: 'tool_call', id: 'call_g2', message_uuid: 'c2:3', session_id: SID, name: 'spawn_agent', presentation: 'default', input_json: '{"task_name":"g2"}', file_path: null },
    { kind: 'subagent', session_id: SID, agent_id: C2, parent_tool_use_id: 'call_c2', agent_type: 'worker', description: 'C2' },
    msg('g2:3', 'assistant', 'G2 linked completion', 16, { agent_id: G2, parent_uuid: 'g2:2' }),
    { kind: 'subagent', session_id: SID, agent_id: G2, parent_tool_use_id: 'call_g2', parent_agent_id: C2, agent_type: 'explorer', description: 'G2', duration_ms: 9000, total_tokens: 200 },
    { kind: 'session', id: SID, title: 'Tree', project: '-work-tree', started_at: ts(1), ended_at: ts(16), git_branch: 'main', version: '0.179.0', message_count: 3, countMode: 'delta', jsonl_path: rootFile, source: 'codex' },
  ];

  const fullRecords = [
    ...step1Records.filter((r) => r.kind !== 'session'),
    ...step2Delta.filter((r) => r.kind !== 'session'),
    ...step3Delta.filter((r) => r.kind !== 'session'),
    { kind: 'session', id: SID, title: 'Tree', project: '-work-tree', started_at: ts(1), ended_at: ts(16), git_branch: 'main', version: '0.179.0', message_count: 4, countMode: 'total', jsonl_path: rootFile, source: 'codex' },
  ];

  const unit = { key: rootFile, sessionId: SID };
  const makeProvider = (byCursor) => ({
    name: 'codex',
    descriptor: { id: 'codex', name: 'Codex', vendor: 'OpenAI', defaultRoot: rootFile, color: '#10a37f' },
    indexVersionMarker: '__test_tree_v1__',
    watchTargets: () => [],
    discover: () => [unit],
    *parse(_u, cursor) {
      const entry = byCursor.get(cursor ?? 'null');
      for (const r of entry.records) yield r;
      return entry.nextCursor;
    },
    raw: () => null,
  });

  const incDb = openTrackedIndexDb('sc-tree-inc-').rawDb;
  const fullDb = openTrackedIndexDb('sc-tree-full-').rawDb;
  try {
    const incProvider = makeProvider(
      new Map([
        ['null', { records: step1Records, nextCursor: '100:10:c1' }],
        ['100:10:c1', { records: step2Delta, nextCursor: '200:20:c2' }],
        ['200:20:c2', { records: step3Delta, nextCursor: '300:30:c3' }],
      ]),
    );
    const cur1 = persistSelfContainedUnit(incDb, incProvider, unit, null);
    const cur2 = persistSelfContainedUnit(incDb, incProvider, unit, cur1);
    persistSelfContainedUnit(incDb, incProvider, unit, cur2);

    const fullProvider = makeProvider(new Map([['null', { records: fullRecords, nextCursor: '300:30:c3' }]]));
    persistSelfContainedUnit(fullDb, fullProvider, unit, null);

    const [incEnv] = exportIndexedSessionsAsUsf(incDb, selectIndexedSessions(incDb, { sessionIds: [SID] }));
    const [fullEnv] = exportIndexedSessionsAsUsf(fullDb, selectIndexedSessions(fullDb, { sessionIds: [SID] }));
    assert.deepEqual(incEnv.session, fullEnv.session, 'incremental multi-child + depth>=2 root-tree delta must match full snapshot UsfSession and lt1_ turn digests');
  } finally {
    incDb.close();
    fullDb.close();
  }
});

test('root-tree incremental delta routes straddled child ToolResultRecord onto child run instead of leaking top-level orphan tool_result', async () => {
  const { persistSelfContainedUnit } = await import('../packages/core/src/usf-incremental.ts');
  const SID = 'codex:root-straddled-tool';
  const C = 'codex:child-straddled-tool';
  const rootFile = join(makeTempDir('sc-straddled-tool-'), 'rollout-root.jsonl');
  writeFileSync(rootFile, '{}\n');
  const ts = (s) => `2026-06-25T11:00:${String(s).padStart(2, '0')}.000Z`;

  const phase1 = [
    { kind: 'message', uuid: `${SID}:000001`, parent_uuid: null, session_id: SID, agent_id: null, timestamp: ts(1), role: 'user', type: 'user', model: null, content_type: 'text', text: 'Run child exec', thinking: null, has_thinking: 0, input_tokens: null, output_tokens: null, cwd: '/work/tree', is_sidechain: 0, is_meta: 0, source: 'codex' },
    { kind: 'message', uuid: `${SID}:000002`, parent_uuid: `${SID}:000001`, session_id: SID, agent_id: null, timestamp: ts(2), role: 'assistant', type: 'assistant', model: 'gpt-5', content_type: 'tool_use', text: null, thinking: null, has_thinking: 0, input_tokens: 10, output_tokens: 5, cwd: '/work/tree', is_sidechain: 0, is_meta: 0, source: 'codex' },
    { kind: 'tool_call', id: `${SID}:spawn_1`, message_uuid: `${SID}:000002`, session_id: SID, name: 'spawn_agent', presentation: 'default', input_json: '{"task_name":"c"}', file_path: null },
    { kind: 'tool_result', tool_use_id: `${SID}:spawn_1`, message_uuid: `${SID}:000002`, session_id: SID, content: '{"task_name":"/root/c"}', file_path: null, is_error: 0 },
    { kind: 'message', uuid: `${C}:000001`, parent_uuid: null, session_id: SID, agent_id: C, timestamp: ts(3), role: 'user', type: 'user', model: null, content_type: 'text', text: 'Inspect files', thinking: null, has_thinking: 0, input_tokens: null, output_tokens: null, cwd: '/work/tree', is_sidechain: 1, is_meta: 0, source: 'codex' },
    { kind: 'message', uuid: `${C}:000002`, parent_uuid: `${C}:000001`, session_id: SID, agent_id: C, timestamp: ts(4), role: 'assistant', type: 'assistant', model: 'gpt-5-mini', content_type: 'tool_use', text: null, thinking: null, has_thinking: 0, input_tokens: 12, output_tokens: 4, cwd: '/work/tree', is_sidechain: 1, is_meta: 0, source: 'codex' },
    { kind: 'tool_call', id: `${C}:child_exec_1`, message_uuid: `${C}:000002`, session_id: SID, name: 'exec_command', presentation: 'default', input_json: '{"cmd":"ls"}', file_path: null },
    { kind: 'subagent', agent_id: C, session_id: SID, parent_tool_use_id: `${SID}:spawn_1`, agent_type: 'explorer', description: 'Child' },
    { kind: 'session', id: SID, title: 'Straddled', project: '-work-tree', started_at: ts(1), ended_at: ts(4), git_branch: 'main', version: '0.179.0', message_count: 2, countMode: 'total', jsonl_path: rootFile, source: 'codex' },
  ];

  // Phase 2: child finishes tool call (ToolResultRecord without Phase 1's carrier MessageRecord!) and replies
  const phase2Delta = [
    { kind: 'tool_result', tool_use_id: `${C}:child_exec_1`, message_uuid: `${C}:000002`, session_id: SID, content: 'README.md', file_path: null, is_error: 0 },
    { kind: 'message', uuid: `${C}:000003`, parent_uuid: `${C}:000002`, session_id: SID, agent_id: C, timestamp: ts(5), role: 'assistant', type: 'assistant', model: 'gpt-5-mini', content_type: 'text', text: 'Found README.md', thinking: null, has_thinking: 0, input_tokens: 15, output_tokens: 6, cwd: '/work/tree', is_sidechain: 1, is_meta: 0, source: 'codex' },
    { kind: 'subagent', agent_id: C, session_id: SID, parent_tool_use_id: `${SID}:spawn_1`, agent_type: 'explorer', description: 'Child', duration_ms: 2000, total_tokens: 37 },
    { kind: 'session', id: SID, title: 'Straddled', project: '-work-tree', started_at: ts(1), ended_at: ts(5), git_branch: 'main', version: '0.179.0', message_count: 0, countMode: 'delta', jsonl_path: rootFile, source: 'codex' },
  ];

  const fullRecords = [
    ...phase1.filter((r) => r.kind !== 'session' && r.kind !== 'subagent'),
    ...phase2Delta.filter((r) => r.kind !== 'session'),
    { kind: 'session', id: SID, title: 'Straddled', project: '-work-tree', started_at: ts(1), ended_at: ts(5), git_branch: 'main', version: '0.179.0', message_count: 2, countMode: 'total', jsonl_path: rootFile, source: 'codex' },
  ];

  const unit = { key: rootFile, sessionId: SID };
  const makeProvider = (byCursor) => ({
    name: 'codex',
    descriptor: { id: 'codex', name: 'Codex', vendor: 'OpenAI', defaultRoot: rootFile, color: '#10a37f' },
    indexVersionMarker: '__test_straddled_v1__',
    watchTargets: () => [],
    discover: () => [unit],
    *parse(_u, cursor) {
      const entry = byCursor.get(cursor ?? 'null');
      for (const r of entry.records) yield r;
      return entry.nextCursor;
    },
    raw: () => null,
  });

  const incDb = openTrackedIndexDb('sc-straddled-inc-').rawDb;
  const fullDb = openTrackedIndexDb('sc-straddled-full-').rawDb;
  try {
    const incProvider = makeProvider(
      new Map([
        ['null', { records: phase1, nextCursor: '100:8:c1' }],
        ['100:8:c1', { records: phase2Delta, nextCursor: '200:12:c2' }],
      ]),
    );
    const c1 = persistSelfContainedUnit(incDb, incProvider, unit, null);
    persistSelfContainedUnit(incDb, incProvider, unit, c1);

    const fullProvider = makeProvider(new Map([['null', { records: fullRecords, nextCursor: '200:12:c2' }]]));
    persistSelfContainedUnit(fullDb, fullProvider, unit, null);

    const [incEnv] = exportIndexedSessionsAsUsf(incDb, selectIndexedSessions(incDb, { sessionIds: [SID] }));
    const [fullEnv] = exportIndexedSessionsAsUsf(fullDb, selectIndexedSessions(fullDb, { sessionIds: [SID] }));
    assert.equal(
      incEnv.session.turns[0].items.some((it) => it.type === 'tool_result'),
      false,
      'straddled child tool_result must never leak as a top-level root turn item',
    );
    assert.deepEqual(incEnv.session, fullEnv.session, 'straddled child tool_result delta must match full snapshot lt1_ digest');
  } finally {
    incDb.close();
    fullDb.close();
  }
});
