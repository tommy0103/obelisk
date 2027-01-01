// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { buildIndex as buildDesktopIndex } from '../app/src/main/indexer.ts';
import { installSchema } from '../packages/core/src/db.ts';
import { getSessionStorageMode, persistUsf } from '../packages/core/src/persist-usf.ts';
import {
  createProviderIndexPlan,
  indexProviderPlan,
  indexProviderPlanStrict,
  writeProviderIndexMarkers,
} from '../packages/core/src/provider-indexing.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { prepareRetainedSnapshot } from '../packages/core/src/snapshot.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { serializeTrace } from '../packages/core/src/usf-interop.ts';
import { configureConnection, nodeSqliteTransactionAdapter, runWriteTransaction } from '../packages/core/src/tx.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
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

for (const receipt of ['carrier', 'known', 'unknown']) {
test(`root-tree incremental delta attaches the straddled result to its child with ${receipt} receipt time`, async () => {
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
    { kind: 'tool_result', tool_use_id: `${C}:child_exec_1`, message_uuid: `${C}:000002`, session_id: SID, content: 'README.md', file_path: null, is_error: 0,
      ...(receipt === 'carrier' ? {} : { timestamp: receipt === 'known' ? ts(5) : null }) },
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
}

test('ADR-0024 Codex self-contained retention: deleted Format-A/B subagents, depth-2 grandchildren under live children, and unlinked runs survive marker replay, obelisk --build, and Desktop preserveDbPath while external mode drops deleted files', () => {
  const home = makeTempDir('sc-adr0024-codex-');
  const codexRoot = join(home, '.codex');
  const sessDir = join(codexRoot, 'sessions', '2026', '06', '27');
  mkdirSync(sessDir, { recursive: true });

  const R = '019f6000-0000-7000-8000-000000000100';
  const C1 = '019f6000-0000-7000-8000-000000000101'; // Format-B task_name child (spawns G1)
  const C2 = '019f6000-0000-7000-8000-000000000102'; // Format-A agent_id UUID child (emits 0-item stub when missing!)
  const G1 = '019f6000-0000-7000-8000-000000000103'; // Depth-2 grandchild under C1
  const C3 = '019f6000-0000-7000-8000-000000000104'; // Unlinked depth-1 child

  const c1LongReply = 'CODEX_C1_ARCHIVED_' + 'X'.repeat(16_000) + '_C1_END';
  const c2LongReply = 'CODEX_C2_ARCHIVED_' + 'Y'.repeat(16_000) + '_C2_END';
  const g1Reply = 'CODEX_G1_DEPTH2_SURVIVOR';
  const c3Reply = 'CODEX_C3_UNLINKED_SURVIVOR';

  const rPath = join(sessDir, `rollout-2026-06-27T10-00-00-${R}.jsonl`);
  const c1Path = join(sessDir, `rollout-2026-06-27T10-00-05-${C1}.jsonl`);
  const c2Path = join(sessDir, `rollout-2026-06-27T10-00-06-${C2}.jsonl`);
  const g1Path = join(sessDir, `rollout-2026-06-27T10-00-08-${G1}.jsonl`);
  const c3Path = join(sessDir, `rollout-2026-06-27T10-00-10-${C3}.jsonl`);

  writeFileSync(
    rPath,
    [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-06-27T10:00:00.000Z', payload: { id: R, timestamp: '2026-06-27T10:00:00.000Z', cwd: '/work/cdx-sc', cli_version: '0.179.0' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T10:00:01.000Z', payload: { type: 'user_message', message: 'Delegate to subagents' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:02.000Z', payload: { type: 'function_call', call_id: 'sp_c1', name: 'spawn_agent', arguments: '{"task_name":"worker_b","agent_type":"worker"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:03.000Z', payload: { type: 'function_call_output', call_id: 'sp_c1', output: '{"task_name":"/root/worker_b"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:04.000Z', payload: { type: 'function_call', call_id: 'sp_c2', name: 'spawn_agent', arguments: '{"agent_type":"explorer"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:04.500Z', payload: { type: 'function_call_output', call_id: 'sp_c2', output: JSON.stringify({ agent_id: C2, nickname: ' Ada ' }) } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:15.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Root turn completed.' }] } }),
    ].join('\n') + '\n',
  );

  writeFileSync(
    c1Path,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T10:00:05.000Z',
        payload: {
          id: C1,
          timestamp: '2026-06-27T10:00:05.000Z',
          cwd: '/work/cdx-sc',
          agent_path: '/root/worker_b',
          agent_role: 'worker',
          agent_nickname: 'WorkerB',
          source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1, agent_path: '/root/worker_b', agent_role: 'worker', agent_nickname: 'WorkerB' } } },
        },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T10:00:05.100Z', payload: { type: 'user_message', message: 'Run C1 and spawn G1' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:07.000Z', payload: { type: 'function_call', call_id: 'sp_g1', name: 'spawn_agent', arguments: '{"task_name":"grand_g1","agent_type":"explorer"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:07.500Z', payload: { type: 'function_call_output', call_id: 'sp_g1', output: '{"task_name":"/root/worker_b/grand_g1"}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:12.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: c1LongReply }] } }),
    ].join('\n') + '\n',
  );

  writeFileSync(
    c2Path,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T10:00:06.000Z',
        payload: {
          id: C2,
          timestamp: '2026-06-27T10:00:06.000Z',
          cwd: '/work/cdx-sc',
          agent_role: 'explorer',
          agent_nickname: 'Ada',
          source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } },
        },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T10:00:06.100Z', payload: { type: 'user_message', message: 'Format-A task' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:11.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: c2LongReply }] } }),
    ].join('\n') + '\n',
  );

  writeFileSync(
    g1Path,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T10:00:08.000Z',
        payload: {
          id: G1,
          timestamp: '2026-06-27T10:00:08.000Z',
          cwd: '/work/cdx-sc',
          agent_path: '/root/worker_b/grand_g1',
          agent_role: 'explorer',
          agent_nickname: 'GrandG1',
          source: { subagent: { thread_spawn: { parent_thread_id: C1, depth: 2, agent_path: '/root/worker_b/grand_g1', agent_role: 'explorer', agent_nickname: 'GrandG1' } } },
        },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T10:00:08.100Z', payload: { type: 'user_message', message: 'Inspect leaf module' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:09.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: g1Reply }] } }),
    ].join('\n') + '\n',
  );

  writeFileSync(
    c3Path,
    [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T10:00:10.000Z',
        payload: {
          id: C3,
          timestamp: '2026-06-27T10:00:10.000Z',
          cwd: '/work/cdx-sc',
          agent_role: 'worker',
          agent_nickname: 'UnlinkedC3',
          source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } },
        },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T10:00:10.100Z', payload: { type: 'user_message', message: 'Background helper' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T10:00:10.500Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: c3Reply }] } }),
    ].join('\n') + '\n',
  );

  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);
  assert.equal(runCli(['--build'], { home }).status, 0);

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const codex = createCodexProvider({ rootDir: codexRoot, homeDir: home });
  const registry = createProviderRegistry([codex]);

  const assertFullTreePresent = (targetDbPath, label) => {
    const ro = new DatabaseSync(targetDbPath, { readOnly: true });
    try {
      const subIds = ro
        .prepare('SELECT agent_id FROM subagents WHERE session_id = ? ORDER BY agent_id')
        .all(`codex:${R}`)
        .map((r) => r.agent_id);
      assert.deepEqual(
        subIds,
        [`codex:${C1}`, `codex:${C2}`, `codex:${G1}`, `codex:${C3}`],
        `${label}: all 4 subagents (C1, Format-A C2, depth-2 G1, unlinked C3) must remain in subagents`,
      );
      const api = createQueryApi(ro, { providerRegistry: registry });
      const c1Msg = ro.prepare("SELECT uuid FROM messages WHERE agent_id = ? AND role = 'assistant' AND content_type = 'text'").get(`codex:${C1}`);
      const c2Msg = ro.prepare("SELECT uuid FROM messages WHERE agent_id = ? AND role = 'assistant' AND content_type = 'text'").get(`codex:${C2}`);
      assert.ok(c1Msg && api.raw(c1Msg.uuid, { limit: 30_000 })?.text.includes('_C1_END'), `${label}: C1 >14KB raw() must survive`);
      assert.ok(c2Msg && api.raw(c2Msg.uuid, { limit: 30_000 })?.text.includes('_C2_END'), `${label}: Format-A C2 >14KB raw() must survive instead of degrading to 0-item stub`);
      const g1Msg = ro.prepare("SELECT text FROM messages WHERE agent_id = ? AND role = 'assistant'").get(`codex:${G1}`);
      const c3Msg = ro.prepare("SELECT text FROM messages WHERE agent_id = ? AND role = 'assistant'").get(`codex:${C3}`);
      assert.equal(g1Msg?.text, g1Reply, `${label}: depth-2 grandchild G1 message must survive`);
      assert.equal(c3Msg?.text, c3Reply, `${label}: unlinked C3 message must survive`);

      const [env] = exportIndexedSessionsAsUsf(ro, selectIndexedSessions(ro, { sessionIds: [`codex:${R}`] }), { providerRegistry: registry });
      const turn0 = env.session.turns[0];
      const findCallRun = (items, callId) => {
        for (const it of items) {
          if (it.type === 'assistant' && Array.isArray(it.content)) {
            for (const p of it.content) {
              if (p.type === 'tool_call' && p.id.endsWith(callId)) return p.runs?.[0] ?? null;
            }
          }
        }
        return null;
      };
      const c1Run = findCallRun(turn0.items, 'sp_c1');
      assert.ok(c1Run && c1Run.items.length >= 2, `${label}: C1 UsfAgentRun must be attached to sp_c1`);
      const g1Run = findCallRun(c1Run.items, 'sp_g1');
      assert.ok(g1Run && g1Run.items.some((it) => it.type === 'assistant' && it.content === g1Reply), `${label}: G1 UsfAgentRun must stay nested inside C1's sp_g1`);
      const c2Run = findCallRun(turn0.items, 'sp_c2');
      assert.ok(c2Run && c2Run.items.length >= 2, `${label}: C2 UsfAgentRun must retain its items on sp_c2`);
      assert.ok(
        turn0.items.some((it) => it.type === 'run' && it.run.id === `codex:${C3}` && it.run.items.length >= 2),
        `${label}: unlinked C3 UsfRunItem must remain in turn0.items`,
      );
    } finally {
      ro.close();
    }
  };

  assertFullTreePresent(dbPath, 'initial self-contained build');

  // 1. Delete Format-A child C2, depth-2 grandchild G1 (while parent C1 stays LIVE on disk!), and unlinked C3.
  unlinkSync(c2Path);
  unlinkSync(g1Path);
  unlinkSync(c3Path);

  // Trigger a non-force `cursor = null` version-marker replay while R.jsonl and C1.jsonl are still live on disk!
  {
    const rw = new DatabaseSync(dbPath);
    configureConnection(rw, { busyTimeoutMs: 250 });
    rw.prepare("DELETE FROM index_state WHERE jsonl_path LIKE '__codex_canonical_transcript_v%'").run();
    const tx = nodeSqliteTransactionAdapter(rw);
    const plan = createProviderIndexPlan(rw, registry, { sessionStorageMode: 'self-contained' });
    const res = indexProviderPlan({
      db: rw,
      plan,
      runTransaction: (label, work) => runWriteTransaction(tx, work, { label }),
      onError: (err) => { throw err; },
    });
    writeProviderIndexMarkers(rw, plan, res);
    rw.close();
  }
  assertFullTreePresent(dbPath, 'after non-force cursor=null marker replay with deleted C2, G1 (under live C1), and C3');

  // 2. Now delete C1.jsonl too (ONLY root R.jsonl remains on disk!) and run real CLI `obelisk --build` (`force: true`)!
  unlinkSync(c1Path);
  const cliRebuild = runCli(['--build'], { home });
  assert.equal(cliRebuild.status, 0, cliRebuild.stderr || cliRebuild.stdout);
  assertFullTreePresent(dbPath, 'after CLI obelisk --build with only root R.jsonl left on disk');

  // 3. Run Desktop replacement rebuild (`preserveDbPath` -> fresh DB) when `retainedSessions` is empty (only live R exists)!
  const desktopDbPath = join(home, '.obelisk', 'desktop-replacement.sqlite');
  const desktopRes = buildDesktopIndex({
    force: true,
    dbPath: desktopDbPath,
    preserveDbPath: dbPath,
    providerRegistry: registry,
    sessionStorageMode: 'self-contained',
  });
  assert.equal(desktopRes.complete, true);
  assertFullTreePresent(desktopDbPath, 'after Desktop preserveDbPath force replacement');

  // 4. Verify external mode remains a pure derived cache of current on-disk files (deleted children are NOT retained)
  const extDb = new DatabaseSync(':memory:');
  installSchema(extDb);
  try {
    const pExt = createProviderIndexPlan(extDb, registry, { force: true, sessionStorageMode: 'external' });
    indexProviderPlanStrict({ db: extDb, plan: pExt });
    // Only C2 has a pending Format-A parent link stub (`messages` for C1/C2/G1/C3 are 0 because files are gone)
    assert.equal(
      extDb.prepare('SELECT COUNT(*) AS c FROM messages WHERE agent_id IS NOT NULL').get().c,
      0,
      'external mode must reflect only on-disk files',
    );
  } finally {
    extDb.close();
  }
});

test('ADR-0024 Claude self-contained retention: deleted subagent and workflow directories survive obelisk --build and Desktop preserveDbPath while root .jsonl stays on disk', () => {
  const home = makeTempDir('sc-adr0024-claude-');
  const claudeRoot = join(home, '.claude');
  const projDir = join(claudeRoot, 'projects', '-work-claude-sc');
  const sid = 'claude-partial-del';
  const subDir = join(projDir, sid, 'subagents');
  const wfDir = join(projDir, sid, 'workflows');
  const wfAgentDir = join(subDir, 'workflows', 'run-wf-1');
  mkdirSync(wfDir, { recursive: true });
  mkdirSync(wfAgentDir, { recursive: true });

  const longSubReply = 'CLAUDE_SUB1_ARCHIVED_' + 'S'.repeat(16_000) + '_SUB1_END';
  const wfAgentReply = 'CLAUDE_WF_AGENT7_REVIEW_VERDICT';

  const mainPath = join(projDir, `${sid}.jsonl`);
  writeFileSync(
    mainPath,
    [
      {
        type: 'user',
        uuid: 'u-root-1',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-06-27T11:00:00.000Z',
        cwd: '/work/claude-sc',
        message: { role: 'user', content: 'Run subagent and workflow' },
      },
      {
        type: 'assistant',
        uuid: 'a-root-1',
        parentUuid: 'u-root-1',
        sessionId: sid,
        timestamp: '2026-06-27T11:00:01.000Z',
        cwd: '/work/claude-sc',
        message: {
          id: 'msg_root_1',
          role: 'assistant',
          model: 'claude-opus-4-6',
          content: [
            { type: 'tool_use', id: 'toolu_sub_1', name: 'Agent', input: { description: 'Audit code', prompt: 'Check core' } },
            { type: 'tool_use', id: 'toolu_wf_1', name: 'Workflow', input: { script: 'review()' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u-root-res',
        parentUuid: 'a-root-1',
        sessionId: sid,
        timestamp: '2026-06-27T11:00:05.000Z',
        cwd: '/work/claude-sc',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_sub_1', content: 'Subagent done' },
            { type: 'tool_result', tool_use_id: 'toolu_wf_1', content: 'run-wf-1 complete' },
          ],
        },
      },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  writeFileSync(
    join(subDir, 'agent-sub1.meta.json'),
    JSON.stringify({ agentId: 'agent-sub1', agentType: 'Explore', description: 'Core auditor', toolUseId: 'toolu_sub_1' }),
  );
  writeFileSync(
    join(subDir, 'agent-sub1.jsonl'),
    [
      { type: 'user', uuid: 's1-u1', parentUuid: null, sessionId: sid, agentId: 'agent-sub1', isSidechain: true, timestamp: '2026-06-27T11:00:02.000Z', cwd: '/work/claude-sc', message: { role: 'user', content: 'Check core' } },
      { type: 'assistant', uuid: 's1-a1', parentUuid: 's1-u1', sessionId: sid, agentId: 'agent-sub1', isSidechain: true, timestamp: '2026-06-27T11:00:03.000Z', cwd: '/work/claude-sc', message: { id: 'm_s1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: longSubReply }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  writeFileSync(
    join(wfDir, 'run-wf-1.json'),
    JSON.stringify({
      runId: 'run-wf-1',
      workflowName: 'SpecReview',
      status: 'complete',
      timestamp: '2026-06-27T11:00:02.500Z',
      workflowProgress: [{ type: 'workflow_agent', agentId: '7', phaseTitle: 'audit', label: 'Reviewer7', state: 'completed' }],
    }),
  );
  writeFileSync(
    join(wfAgentDir, 'agent-7.meta.json'),
    JSON.stringify({ agentType: 'reviewer', description: 'Workflow reviewer 7' }),
  );
  const wfAgentJsonl = join(wfAgentDir, 'agent-7.jsonl');
  writeFileSync(
    wfAgentJsonl,
    [
      { type: 'user', uuid: 'wf7-u1', parentUuid: null, sessionId: sid, timestamp: '2026-06-27T11:00:02.600Z', cwd: '/work/claude-sc', message: { role: 'user', content: 'Review diff' } },
      { type: 'assistant', uuid: 'wf7-a1', parentUuid: 'wf7-u1', sessionId: sid, timestamp: '2026-06-27T11:00:04.000Z', cwd: '/work/claude-sc', message: { id: 'm_wf7', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: wfAgentReply }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );

  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);
  assert.equal(runCli(['--build'], { home }).status, 0);

  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const claude = createClaudeProvider({ rootDir: claudeRoot });
  const registry = createProviderRegistry([claude]);

  const assertClaudeRunsPresent = (targetDbPath, label) => {
    const ro = new DatabaseSync(targetDbPath, { readOnly: true });
    try {
      assert.equal(ro.prepare('SELECT COUNT(*) AS c FROM subagents WHERE session_id = ?').get(sid).c, 1, `${label}: subagent row`);
      assert.equal(ro.prepare('SELECT COUNT(*) AS c FROM workflows WHERE session_id = ?').get(sid).c, 1, `${label}: workflow row`);
      const wfAgRow = ro.prepare('SELECT agent_type, description FROM workflow_agents WHERE session_id = ?').get(sid);
      assert.equal(wfAgRow?.agent_type, 'reviewer', `${label}: workflow_agent agent_type from .meta.json`);
      assert.equal(wfAgRow?.description, 'Workflow reviewer 7', `${label}: workflow_agent description from .meta.json`);

      const api = createQueryApi(ro, { providerRegistry: registry });
      const subMsg = ro.prepare("SELECT uuid FROM messages WHERE session_id = ? AND agent_id LIKE '%agent-sub1' AND role = 'assistant'").get(sid);
      assert.ok(subMsg && api.raw(subMsg.uuid, { limit: 30_000 })?.text.includes('_SUB1_END'), `${label}: subagent >14KB raw()`);

      const wfMsg = ro.prepare("SELECT text FROM messages WHERE session_id = ? AND agent_id LIKE '%agent-7' AND role = 'assistant'").get(sid);
      assert.equal(wfMsg?.text, wfAgentReply, `${label}: workflow agent-7 assistant message`);

      const [env] = exportIndexedSessionsAsUsf(ro, selectIndexedSessions(ro, { sessionIds: [sid] }), { providerRegistry: registry });
      const parts = env.session.turns[0].items.find((it) => it.type === 'assistant').content;
      const subCall = parts.find((p) => p.type === 'tool_call' && p.id.endsWith('toolu_sub_1'));
      const wfCall = parts.find((p) => p.type === 'tool_call' && p.id.endsWith('toolu_wf_1'));
      assert.equal(subCall?.runs?.[0]?.kind, 'agent', `${label}: subCall has UsfAgentRun`);
      assert.equal(subCall?.runs?.[0]?.items.length, 2, `${label}: subCall UsfAgentRun has 2 items`);
      assert.equal(wfCall?.runs?.[0]?.kind, 'workflow', `${label}: wfCall has UsfWorkflowRun`);
      assert.equal(wfCall?.runs?.[0]?.agents?.[0]?.items.length, 2, `${label}: wfCall UsfWorkflowRun agent-7 has 2 items`);
    } finally {
      ro.close();
    }
  };

  assertClaudeRunsPresent(dbPath, 'initial Claude self-contained build');

  // 1. Delete ONLY `agent-7.jsonl` while `run-wf-1.json` and `main.jsonl` remain on disk, then run `--build`!
  unlinkSync(wfAgentJsonl);
  assert.equal(runCli(['--build'], { home }).status, 0);
  assertClaudeRunsPresent(dbPath, 'after deleting workflow agent-7.jsonl while run-wf-1.json stays on disk');

  // 2. Delete the entire `<sid>/subagents` and `<sid>/workflows` directories while `<sid>.jsonl` remains on disk!
  rmSync(join(projDir, sid), { recursive: true, force: true });
  assert.equal(runCli(['--build'], { home }).status, 0);
  assertClaudeRunsPresent(dbPath, 'after deleting entire subagents/ and workflows/ directories and running obelisk --build');

  // 3. Also verify Desktop replacement rebuild (`preserveDbPath`)
  const desktopDbPath = join(home, '.obelisk', 'claude-desktop-replace.sqlite');
  const desktopRes = buildDesktopIndex({
    force: true,
    dbPath: desktopDbPath,
    preserveDbPath: dbPath,
    providerRegistry: registry,
    sessionStorageMode: 'self-contained',
  });
  assert.equal(desktopRes.complete, true);
  assertClaudeRunsPresent(desktopDbPath, 'after Desktop preserveDbPath force replacement');
});

test('ADR-0024 invariants: live-source precedence on replay, guardian retraction in incremental and --build passes, and non-resurrection on parent rewind', () => {
  const home = makeTempDir('sc-adr0024-invariants-');
  const codexRoot = join(home, '.codex');
  const sessDir = join(codexRoot, 'sessions', '2026', '06', '27');
  mkdirSync(sessDir, { recursive: true });

  const R = '019f6000-0000-7000-8000-000000000200';
  const C_LIVE = '019f6000-0000-7000-8000-000000000201';
  const C_GUARD_INC = '019f6000-0000-7000-8000-000000000202';
  const C_GUARD_FORCE = '019f6000-0000-7000-8000-000000000203';
  const C_REWIND_LINKED = '019f6000-0000-7000-8000-000000000204';
  const C_REWIND_UNLINKED = '019f6000-0000-7000-8000-000000000205';
  const C_SURVIVOR = '019f6000-0000-7000-8000-000000000206';

  const rPath = join(sessDir, `rollout-2026-06-27T12-00-00-${R}.jsonl`);
  const cLivePath = join(sessDir, `rollout-2026-06-27T12-00-02-${C_LIVE}.jsonl`);
  const cGuardIncPath = join(sessDir, `rollout-2026-06-27T12-00-03-${C_GUARD_INC}.jsonl`);
  const cGuardForcePath = join(sessDir, `rollout-2026-06-27T12-00-04-${C_GUARD_FORCE}.jsonl`);
  const cRewindLinkedPath = join(sessDir, `rollout-2026-06-27T12-00-05-${C_REWIND_LINKED}.jsonl`);
  const cRewindUnlinkedPath = join(sessDir, `rollout-2026-06-27T12-01-05-${C_REWIND_UNLINKED}.jsonl`);
  const cSurvivorPath = join(sessDir, `rollout-2026-06-27T12-00-06-${C_SURVIVOR}.jsonl`);

  const makeRootLines = ({ includeTurn1AndRewindCall }) => {
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-06-27T12:00:00.000Z', payload: { id: R, timestamp: '2026-06-27T12:00:00.000Z', cwd: '/work/inv', cli_version: '0.179.0' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T12:00:01.000Z', payload: { type: 'user_message', message: 'Turn 0 prompt' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.200Z', payload: { type: 'function_call', call_id: 'sp_live', name: 'spawn_agent', arguments: '{}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.300Z', payload: { type: 'function_call_output', call_id: 'sp_live', output: JSON.stringify({ agent_id: C_LIVE }) } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.350Z', payload: { type: 'function_call', call_id: 'sp_survivor', name: 'spawn_agent', arguments: '{}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.380Z', payload: { type: 'function_call_output', call_id: 'sp_survivor', output: JSON.stringify({ agent_id: C_SURVIVOR }) } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.400Z', payload: { type: 'function_call', call_id: 'sp_guard_inc', name: 'spawn_agent', arguments: '{}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.500Z', payload: { type: 'function_call_output', call_id: 'sp_guard_inc', output: JSON.stringify({ agent_id: C_GUARD_INC }) } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.600Z', payload: { type: 'function_call', call_id: 'sp_guard_force', name: 'spawn_agent', arguments: '{}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.700Z', payload: { type: 'function_call_output', call_id: 'sp_guard_force', output: JSON.stringify({ agent_id: C_GUARD_FORCE }) } }),
    ];
    if (includeTurn1AndRewindCall) {
      lines.push(
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.800Z', payload: { type: 'function_call', call_id: 'sp_rewind', name: 'spawn_agent', arguments: '{}' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:01.900Z', payload: { type: 'function_call_output', call_id: 'sp_rewind', output: JSON.stringify({ agent_id: C_REWIND_LINKED }) } }),
      );
    }
    lines.push(
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:00:10.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 0 reply' }] } }),
    );
    if (includeTurn1AndRewindCall) {
      lines.push(
        JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T12:01:00.000Z', payload: { type: 'user_message', message: 'Turn 1 rewound later' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T12:01:10.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 1 reply' }] } }),
      );
    }
    return lines.join('\n') + '\n';
  };

  const makeChildLines = (id, ts, text) =>
    [
      JSON.stringify({ type: 'session_meta', timestamp: ts, payload: { id, timestamp: ts, cwd: '/work/inv', source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } } } }),
      JSON.stringify({ type: 'event_msg', timestamp: ts, payload: { type: 'user_message', message: `Task for ${id}` } }),
      JSON.stringify({ type: 'response_item', timestamp: ts, payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text }] } }),
    ].join('\n') + '\n';

  writeFileSync(rPath, makeRootLines({ includeTurn1AndRewindCall: true }));
  writeFileSync(cLivePath, makeChildLines(C_LIVE, '2026-06-27T12:00:02.000Z', 'LIVE_V1_OLD_TEXT'));
  writeFileSync(cGuardIncPath, makeChildLines(C_GUARD_INC, '2026-06-27T12:00:03.000Z', 'GUARD_INC_SHOULD_VANISH'));
  writeFileSync(cGuardForcePath, makeChildLines(C_GUARD_FORCE, '2026-06-27T12:00:04.000Z', 'GUARD_FORCE_SHOULD_VANISH'));
  writeFileSync(cRewindLinkedPath, makeChildLines(C_REWIND_LINKED, '2026-06-27T12:00:05.000Z', 'REWIND_LINKED_SHOULD_VANISH'));
  writeFileSync(cRewindUnlinkedPath, makeChildLines(C_REWIND_UNLINKED, '2026-06-27T12:01-05.000Z'.replace('01-05', '01:05'), 'REWIND_UNLINKED_SHOULD_VANISH'));
  writeFileSync(cSurvivorPath, makeChildLines(C_SURVIVOR, '2026-06-27T12:00:06.000Z', 'SURVIVOR_ANCHORED_MUST_STAY'));

  const db = new DatabaseSync(':memory:');
  installSchema(db);
  try {
    const codex = createCodexProvider({ rootDir: codexRoot, homeDir: home });
    const registry = createProviderRegistry([codex]);
    const tx = nodeSqliteTransactionAdapter(db);

    const runIncremental = () => {
      const plan = createProviderIndexPlan(db, registry, { sessionStorageMode: 'self-contained' });
      const res = indexProviderPlan({
        db,
        plan,
        runTransaction: (label, work) => runWriteTransaction(tx, work, { label }),
        onError: (err) => { throw err; },
      });
      writeProviderIndexMarkers(db, plan, res);
    };
    const runForce = () => {
      const plan = createProviderIndexPlan(db, registry, { force: true, sessionStorageMode: 'self-contained' });
      const snap = prepareRetainedSnapshot(db, plan.retainedSessions);
      try {
        runWriteTransaction(tx, () => {
          snap.reset();
          const res = indexProviderPlanStrict({ db, plan });
          writeProviderIndexMarkers(db, plan, res);
        });
      } finally {
        snap.close();
      }
      // Verify all temp.obelisk_prior_usf_* staging tables are cleaned up on snapshot.close()
      assert.equal(
        db.prepare("SELECT COUNT(*) AS c FROM temp.sqlite_master WHERE type='table' AND name LIKE 'obelisk_prior_usf_%'").get().c,
        0,
        'snapshot.close() must drop all temp.obelisk_prior_usf_* staging tables',
      );
    };

    runIncremental();
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM subagents WHERE session_id = ?').get(`codex:${R}`).c, 6);

    // 1. Incremental guardian reclassification: C_GUARD_INC flips to guardian while R.jsonl is unchanged!
    writeFileSync(
      cGuardIncPath,
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T12:02:00.000Z',
        payload: { id: C_GUARD_INC, timestamp: '2026-06-27T12:02:00.000Z', cwd: '/work/inv', source: { subagent: { other: 'guardian' } } },
      }) + '\n',
    );
    runIncremental();
    assert.equal(
      db.prepare('SELECT COUNT(*) AS c FROM messages WHERE agent_id = ?').get(`codex:${C_GUARD_INC}`).c,
      0,
      'incremental guardian reclassification must delete C_GUARD_INC messages',
    );
    {
      const [envAfterIncGuard] = exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: [`codex:${R}`] }));
      const serialized = JSON.stringify(envAfterIncGuard);
      assert.equal(
        serialized.includes('GUARD_INC_SHOULD_VANISH'),
        false,
        'incremental guardian reclassification must also strip C_GUARD_INC from stored usf_turns BLOBs',
      );
    }

    // 2. Live-source precedence + force-build standalone guardian retraction + parent rewind non-resurrection:
    //    - Update live C_LIVE on disk to LIVE_V2_FRESH_TEXT (must win over stored LIVE_V1_OLD_TEXT!)
    //    - Flip C_GUARD_FORCE to guardian (runs as standalone `unit.sessionId === ''` control unit on force:true!)
    //    - Delete C_REWIND_LINKED and C_REWIND_UNLINKED on disk AND rewind R.jsonl so `sp_rewind` and Turn 1 are gone!
    writeFileSync(cLivePath, makeChildLines(C_LIVE, '2026-06-27T12:00:02.000Z', 'LIVE_V2_FRESH_TEXT'));
    writeFileSync(
      cGuardForcePath,
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-06-27T12:03:00.000Z',
        payload: { id: C_GUARD_FORCE, timestamp: '2026-06-27T12:03:00.000Z', cwd: '/work/inv', source: { subagent: { other: 'guardian' } } },
      }) + '\n',
    );
    unlinkSync(cSurvivorPath);
    unlinkSync(cRewindLinkedPath);
    unlinkSync(cRewindUnlinkedPath);
    writeFileSync(rPath, makeRootLines({ includeTurn1AndRewindCall: false }));

    runForce();

    assert.deepEqual(
      db.prepare("SELECT text FROM messages WHERE agent_id = ? AND role = 'assistant'").all(`codex:${C_SURVIVOR}`).map((r) => r.text),
      ['SURVIVOR_ANCHORED_MUST_STAY'],
      'deleted child whose parent spawn_agent anchor remains live must survive force rebuild',
    );
    assert.deepEqual(
      db.prepare("SELECT text FROM messages WHERE agent_id = ? AND role = 'assistant'").all(`codex:${C_LIVE}`).map((r) => r.text),
      ['LIVE_V2_FRESH_TEXT'],
      'live child file on disk must take precedence over stale stored UsfAgentRun on rebuild',
    );
    for (const removedId of [C_GUARD_INC, C_GUARD_FORCE, C_REWIND_LINKED, C_REWIND_UNLINKED]) {
      assert.equal(
        db.prepare('SELECT COUNT(*) AS c FROM messages WHERE agent_id = ?').get(`codex:${removedId}`).c,
        0,
        `${removedId} messages must not survive or resurrect after guardian retraction or parent rewind`,
      );
    }
    const [finalEnv] = exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: [`codex:${R}`] }));
    const finalJson = JSON.stringify(finalEnv);
    assert.equal(finalJson.includes('SURVIVOR_ANCHORED_MUST_STAY'), true);
    assert.equal(finalJson.includes('LIVE_V2_FRESH_TEXT'), true);
    assert.equal(finalJson.includes('LIVE_V1_OLD_TEXT'), false);
    assert.equal(finalJson.includes('GUARD_INC_SHOULD_VANISH'), false);
    assert.equal(finalJson.includes('GUARD_FORCE_SHOULD_VANISH'), false);
    assert.equal(finalJson.includes('REWIND_LINKED_SHOULD_VANISH'), false);
    assert.equal(finalJson.includes('REWIND_UNLINKED_SHOULD_VANISH'), false);
  } finally {
    db.close();
  }
});

test('ADR-0024 review regressions: USF fence protection on standalone control deletes, multi-turn unlinked turn pinning, Claude mid-workflow agent-before-JSON + incremental tool_calls, and late Format-A stub replacement', () => {
  // 1. Critical #1: Standalone guardian control unit (`unit.sessionId === ''`) must NOT delete or corrupt
  //    a fenced remote/imported USF session OR a nested subagent inside a fenced remote/imported USF session!
  {
    const home = makeTempDir('sc-rev-fence-');
    const codexRoot = join(home, '.codex');
    const sessDir = join(codexRoot, 'sessions', '2026', '06', '27');
    mkdirSync(sessDir, { recursive: true });

    const COLLIDE_ROOT = '019f8000-0000-7000-8000-000000000301';
    const REMOTE_PARENT = '019f8000-0000-7000-8000-000000000302';
    const COLLIDE_CHILD = '019f8000-0000-7000-8000-000000000303';

    const db = new DatabaseSync(':memory:');
    installSchema(db);
    try {
      // Seed fenced remote standalone session `codex:COLLIDE_ROOT`
      const remTurn1Items = [
        { type: 'user', id: 'rem-u1', content: 'Remote standalone question' },
        { type: 'assistant', id: 'rem-a1', content: 'REMOTE_STANDALONE_PROTECTED' },
      ];
      persistUsf(
        db,
        {
          origin: { machine_id: 'remote-workstation', machine_name: 'RemoteBox' },
          session: {
            usf: 1,
            id: `codex:${COLLIDE_ROOT}`,
            harness: { name: 'codex' },
            turns: [{ id: computeUsfTurnId({ items: remTurn1Items }, 'local'), items: remTurn1Items }],
          },
        },
        { storeTurns: true },
      );

      // Seed fenced remote parent session `codex:REMOTE_PARENT` containing nested subagent `codex:COLLIDE_CHILD`
      const remParentItems = [
        { type: 'user', id: 'rem-p-u1', content: 'Remote parent question' },
        {
          type: 'assistant',
          id: 'rem-p-a1',
          content: [
            {
              type: 'tool_call',
              id: 'rem-sp-1',
              name: 'spawn_agent',
              input: {},
              runs: [
                {
                  kind: 'agent',
                  id: `codex:${COLLIDE_CHILD}`,
                  name: 'explorer',
                  items: [{ type: 'assistant', id: 'rem-c-a1', content: 'REMOTE_NESTED_CHILD_PROTECTED' }],
                },
              ],
            },
          ],
        },
      ];
      persistUsf(
        db,
        {
          origin: { machine_id: 'remote-workstation', machine_name: 'RemoteBox' },
          session: {
            usf: 1,
            id: `codex:${REMOTE_PARENT}`,
            harness: { name: 'codex' },
            turns: [{ id: computeUsfTurnId({ items: remParentItems }, 'local'), items: remParentItems }],
          },
        },
        { storeTurns: true },
      );

      // Local disk has two standalone Codex guardian files colliding with `COLLIDE_ROOT` and `COLLIDE_CHILD`!
      writeFileSync(
        join(sessDir, `rollout-2026-06-27T14-00-00-${COLLIDE_ROOT}.jsonl`),
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-06-27T14:00:00.000Z',
          payload: { id: COLLIDE_ROOT, timestamp: '2026-06-27T14:00:00.000Z', cwd: '/work/local', source: { subagent: { other: 'guardian' } } },
        }) + '\n',
      );
      writeFileSync(
        join(sessDir, `rollout-2026-06-27T14-00-01-${COLLIDE_CHILD}.jsonl`),
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-06-27T14:00:01.000Z',
          payload: { id: COLLIDE_CHILD, timestamp: '2026-06-27T14:00:01.000Z', cwd: '/work/local', source: { subagent: { other: 'guardian' } } },
        }) + '\n',
      );

      const registry = createProviderRegistry([createCodexProvider({ rootDir: codexRoot, homeDir: home })]);
      const tx = nodeSqliteTransactionAdapter(db);
      for (const force of [false, true]) {
        const plan = createProviderIndexPlan(db, registry, { force, sessionStorageMode: 'self-contained' });
        if (force) {
          const snap = prepareRetainedSnapshot(db, plan.retainedSessions);
          try {
            runWriteTransaction(tx, () => {
              snap.reset();
              indexProviderPlanStrict({ db, plan });
            });
          } finally {
            snap.close();
          }
        } else {
          indexProviderPlan({
            db,
            plan,
            runTransaction: (label, work) => runWriteTransaction(tx, work, { label }),
            onError: (err) => { throw err; },
          });
        }

        // Neither fenced session may be deleted, stripped, or duplicated into `codex:codex:...`!
        assert.deepEqual(
          db.prepare('SELECT id, machine_id FROM sessions ORDER BY id').all().map((r) => ({ ...r })),
          [
            { id: `codex:${COLLIDE_ROOT}`, machine_id: 'remote-workstation' },
            { id: `codex:${REMOTE_PARENT}`, machine_id: 'remote-workstation' },
          ],
          `fenced remote sessions must stay untouched and un-duplicated (force=${force})`,
        );
        assert.equal(
          db.prepare('SELECT text FROM messages WHERE agent_id = ?').get(`codex:${COLLIDE_CHILD}`)?.text,
          'REMOTE_NESTED_CHILD_PROTECTED',
          `fenced remote nested subagent message must survive local guardian collision (force=${force})`,
        );
      }
    } finally {
      db.close();
    }
  }

  // 2. Important #1 & Important #3:
  //    - Timestamp-less / early-timestamp unlinked run in Turn 0 of a 2-turn session stays pinned to Turn 0 on rebuild (never jumps to Turn 1)
  //    - Previously unlinked subagent that later acquires a Format-A 0-item stub on `sp_late` before child deletion replaces the stub in-place without duplicating
  {
    const home = makeTempDir('sc-rev-turnpin-stub-');
    const codexRoot = join(home, '.codex');
    const sessDir = join(codexRoot, 'sessions', '2026', '06', '27');
    mkdirSync(sessDir, { recursive: true });

    const R = '019f8000-0000-7000-8000-000000000401';
    const C_EARLY_UNLINKED = '019f8000-0000-7000-8000-000000000402';
    const C_LATE_STUB = '019f8000-0000-7000-8000-000000000403';

    const rPath = join(sessDir, `rollout-2026-06-27T15-00-00-${R}.jsonl`);
    const cEarlyPath = join(sessDir, `rollout-2026-06-27T14-59-50-${C_EARLY_UNLINKED}.jsonl`);
    const cLatePath = join(sessDir, `rollout-2026-06-27T15-00-03-${C_LATE_STUB}.jsonl`);

    const baseRootLines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-06-27T15:00:00.000Z', payload: { id: R, timestamp: '2026-06-27T15:00:00.000Z', cwd: '/work/pin' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T15:00:01.000Z', payload: { type: 'user_message', message: 'Turn 0 question' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T15:00:02.000Z', payload: { type: 'function_call', call_id: 'sp_late', name: 'spawn_agent', arguments: '{}' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T15:00:05.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 0 answer' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-06-27T15:01:00.000Z', payload: { type: 'user_message', message: 'Turn 1 question' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T15:01:05.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Turn 1 answer' }] } }),
    ];
    writeFileSync(rPath, baseRootLines.join('\n') + '\n');
    // Unlinked run whose timestamp (14:59:59Z) precedes Turn 0's user_message (15:00:01Z)!
    writeFileSync(
      cEarlyPath,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-06-27T14:59:58.000Z', payload: { id: C_EARLY_UNLINKED, timestamp: '2026-06-27T14:59:58.000Z', cwd: '/work/pin', source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } } } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T14:59:59.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'EARLY_TURN0_PINNED' }] } }),
      ].join('\n') + '\n',
    );
    // Initially unlinked because `sp_late`'s `function_call_output` hasn't been written to R yet!
    writeFileSync(
      cLatePath,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-06-27T15:00:03.000Z', payload: { id: C_LATE_STUB, timestamp: '2026-06-27T15:00:03.000Z', cwd: '/work/pin', source: { subagent: { thread_spawn: { parent_thread_id: R, depth: 1 } } } } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T15:00:04.000Z', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'LATE_LINKED_BODY' }] } }),
      ].join('\n') + '\n',
    );

    const db = new DatabaseSync(':memory:');
    installSchema(db);
    try {
      const registry = createProviderRegistry([createCodexProvider({ rootDir: codexRoot, homeDir: home })]);
      const tx = nodeSqliteTransactionAdapter(db);
      const p1 = createProviderIndexPlan(db, registry, { sessionStorageMode: 'self-contained' });
      writeProviderIndexMarkers(db, p1, indexProviderPlanStrict({ db, plan: p1 }));

      const [envBefore] = exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: [`codex:${R}`] }));
      assert.equal(envBefore.session.turns.length, 2);
      assert.equal(
        envBefore.session.turns[0].items.some((it) => it.type === 'run' && it.run.id === `codex:${C_EARLY_UNLINKED}`),
        true,
        'initial assembly places pre-Turn-0 unlinked run in Turn 0',
      );

      // Now R records `function_call_output` linking `sp_late` -> `C_LATE_STUB`, while BOTH child files are deleted before force rebuild!
      unlinkSync(cEarlyPath);
      unlinkSync(cLatePath);
      const updatedRootLines = [
        ...baseRootLines.slice(0, 3),
        JSON.stringify({ type: 'response_item', timestamp: '2026-06-27T15:00:02.500Z', payload: { type: 'function_call_output', call_id: 'sp_late', output: JSON.stringify({ agent_id: C_LATE_STUB, nickname: 'Grace' }) } }),
        ...baseRootLines.slice(3),
      ];
      writeFileSync(rPath, updatedRootLines.join('\n') + '\n');

      const p2 = createProviderIndexPlan(db, registry, { force: true, sessionStorageMode: 'self-contained' });
      const snap = prepareRetainedSnapshot(db, p2.retainedSessions);
      try {
        runWriteTransaction(tx, () => {
          snap.reset();
          writeProviderIndexMarkers(db, p2, indexProviderPlanStrict({ db, plan: p2 }));
        });
      } finally {
        snap.close();
      }

      const [envAfter] = exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: [`codex:${R}`] }));
      assert.equal(envAfter.session.turns.length, 2);
      assert.equal(
        envAfter.session.turns[0].items.some((it) => it.type === 'run' && it.run.id === `codex:${C_EARLY_UNLINKED}`),
        true,
        'unlinked run from Turn 0 must remain in Turn 0 after force rebuild, never jumping to Turn 1',
      );
      assert.equal(
        envAfter.session.turns[1].items.some((it) => it.type === 'run' && it.run.id === `codex:${C_EARLY_UNLINKED}`),
        false,
        'Turn 1 must not acquire Turn 0 unlinked run',
      );
      // Verify C_LATE_STUB replaced the 0-item stub on `sp_late` in-place with NO duplicate unlinked `{ type: 'run' }`!
      assert.equal(
        envAfter.session.turns[0].items.some((it) => it.type === 'run' && it.run.id === `codex:${C_LATE_STUB}`),
        false,
        'late-linked child must not duplicate as an unlinked UsfRunItem alongside sp_late.runs',
      );
      const spLateCall = envAfter.session.turns[0].items
        .filter((it) => it.type === 'assistant' && Array.isArray(it.content))
        .flatMap((it) => it.content)
        .find((p) => p.type === 'tool_call' && p.id.endsWith('sp_late'));
      assert.equal(spLateCall?.runs?.length, 1);
      assert.equal(spLateCall.runs[0].description, 'Grace');
      assert.equal(spLateCall.runs[0].items.length, 1);
      assert.equal(spLateCall.runs[0].items[0].content, 'LATE_LINKED_BODY');
    } finally {
      db.close();
    }
  }

  // 3. Important #2: Claude workflow agent indexed mid-workflow BEFORE `workflows/<run>.json` exists
  //    projects to `workflow_agents` (never leaking into `subagents`), preserves `agent_type`/`description`,
  //    and updates `tool_calls` count on subsequent incremental appends after `workflows/<run>.json` lands!
  {
    const home = makeTempDir('sc-rev-claude-wf-');
    const claudeRoot = join(home, '.claude');
    const projDir = join(claudeRoot, 'projects', '-work-wf-inc');
    const sid = 'claude-wf-inc';
    const wfDir = join(projDir, sid, 'workflows');
    const wfAgentDir = join(projDir, sid, 'subagents', 'workflows', 'run-mid');
    mkdirSync(wfAgentDir, { recursive: true });

    writeFileSync(
      join(projDir, `${sid}.jsonl`),
      [
        { type: 'user', uuid: 'u1', parentUuid: null, sessionId: sid, timestamp: '2026-06-27T16:00:00.000Z', cwd: '/work/wf-inc', message: { role: 'user', content: 'Start workflow' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: sid, timestamp: '2026-06-27T16:00:01.000Z', cwd: '/work/wf-inc', message: { id: 'm1', role: 'assistant', model: 'claude-opus-4-6', content: [{ type: 'tool_use', id: 'tc_wf_mid', name: 'Workflow', input: {} }] } },
        { type: 'user', uuid: 'u1_res', parentUuid: 'a1', sessionId: sid, timestamp: '2026-06-27T16:00:09.000Z', cwd: '/work/wf-inc', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc_wf_mid', content: 'run-mid running' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    writeFileSync(join(wfAgentDir, 'agent-9.meta.json'), JSON.stringify({ agentType: 'auditor', description: 'Mid-workflow auditor' }));
    const ag9Path = join(wfAgentDir, 'agent-9.jsonl');
    writeFileSync(
      ag9Path,
      JSON.stringify({ type: 'user', uuid: 'ag9-u1', parentUuid: null, sessionId: sid, timestamp: '2026-06-27T16:00:02.000Z', cwd: '/work/wf-inc', message: { role: 'user', content: 'Audit step 1' } }) + '\n',
    );

    const db = new DatabaseSync(':memory:');
    installSchema(db);
    try {
      const registry = createProviderRegistry([createClaudeProvider({ rootDir: claudeRoot })]);
      const tx = nodeSqliteTransactionAdapter(db);
      const step = () => {
        const plan = createProviderIndexPlan(db, registry, { sessionStorageMode: 'self-contained' });
        indexProviderPlan({
          db,
          plan,
          runTransaction: (label, work) => runWriteTransaction(tx, work, { label }),
          onError: (err) => { throw err; },
        });
      };

      // Phase 1: `workflows/run-mid.json` does NOT exist yet!
      step();
      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM subagents WHERE session_id = ?').get(sid).c, 0, 'mid-workflow agent before workflow JSON must not leak into subagents');
      assert.deepEqual(
        db.prepare('SELECT agent_type, description, tool_calls FROM workflow_agents WHERE session_id = ?').all(sid).map((r) => ({ ...r })),
        [{ agent_type: 'auditor', description: 'Mid-workflow auditor', tool_calls: 0 }],
      );

      // Phase 2: `workflows/run-mid.json` lands on disk with initial `toolCalls: 0`
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(
        join(wfDir, 'run-mid.json'),
        JSON.stringify({
          runId: 'run-mid',
          workflowName: 'AuditFlow',
          status: 'running',
          timestamp: '2026-06-27T16:00:02.000Z',
          workflowProgress: [{ type: 'workflow_agent', agentId: '9', phaseTitle: 'scan', label: 'Auditor9', toolCalls: 0 }],
        }),
      );
      step();

      // Phase 3: `agent-9.jsonl` appends an assistant tool_use incrementally while `run-mid.json` is unchanged -> `tool_calls` must update to 1!
      appendFileSync(
        ag9Path,
        JSON.stringify({
          type: 'assistant',
          uuid: 'ag9-a1',
          parentUuid: 'ag9-u1',
          sessionId: sid,
          timestamp: '2026-06-27T16:00:03.000Z',
          cwd: '/work/wf-inc',
          message: { id: 'm_ag9_1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'ag9_read_1', name: 'Read', input: { file_path: '/a.ts' } }] },
        }) + '\n',
      );
      step();

      assert.equal(db.prepare('SELECT COUNT(*) AS c FROM subagents WHERE session_id = ?').get(sid).c, 0);
      assert.deepEqual(
        db.prepare('SELECT agent_type, description, label, tool_calls FROM workflow_agents WHERE session_id = ?').all(sid).map((r) => ({ ...r })),
        [{ agent_type: 'auditor', description: 'Mid-workflow auditor', label: 'Auditor9', tool_calls: 1 }],
      );
    } finally {
      db.close();
    }
  }
});

// Codex compresses an idle rollout in place, then writes the plain file back
// before it appends to a resumed thread (`materialize_rollout_for_append`).
// Line 60 of the real rollout is where the thread goes idle here.
const CODEX_IDLE_ROLLOUT = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized-prefix.jsonl', import.meta.url));
const CODEX_RESUMED_ROLLOUT = readFileSync(new URL('./fixtures/codex/real-rollout-structural-sanitized.jsonl', import.meta.url));

/** The same captured rollout under the identity of a subagent of its original thread. */
function asCodexSubagentRollout(bytes) {
  const [meta, ...rest] = bytes.toString().trimEnd().split('\n');
  const row = JSON.parse(meta);
  const parentId = row.payload.id;
  row.payload.id = 'resumed-child';
  row.payload.source = { subagent: { thread_spawn: { parent_thread_id: parentId, agent_role: 'worker' } } };
  return Buffer.from([JSON.stringify(row), ...rest].join('\n') + '\n');
}

function seedCodexRolloutFamily(codexRoot) {
  const dir = join(codexRoot, 'sessions', '2026', '12', '01');
  mkdirSync(dir, { recursive: true });
  const rollouts = [
    { plain: join(dir, 'a-root.jsonl'), idle: CODEX_IDLE_ROLLOUT, resumed: CODEX_RESUMED_ROLLOUT },
    {
      plain: join(dir, 'b-child.jsonl'),
      idle: asCodexSubagentRollout(CODEX_IDLE_ROLLOUT),
      resumed: asCodexSubagentRollout(CODEX_RESUMED_ROLLOUT),
    },
  ];
  return {
    paths: rollouts.flatMap(({ plain }) => [plain, `${plain}.zst`]),
    writeIdle: () => rollouts.forEach(({ plain, idle }) => writeFileSync(plain, idle)),
    compress: () => rollouts.forEach(({ plain }) => {
      writeFileSync(`${plain}.zst`, zstdCompressSync(readFileSync(plain)));
      unlinkSync(plain);
    }),
    resume: () => rollouts.forEach(({ plain, resumed }) => {
      writeFileSync(plain, resumed);
      unlinkSync(`${plain}.zst`);
    }),
    deleteArchives: () => rollouts.forEach(({ plain }) => unlinkSync(`${plain}.zst`)),
  };
}

function storedCodexFamily(db) {
  const all = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    sessions: all('SELECT id, jsonl_path, message_count FROM sessions ORDER BY id'),
    messages: all('SELECT uuid, agent_id, role, text FROM messages ORDER BY uuid'),
    toolCalls: all('SELECT id, message_uuid, name FROM tool_calls ORDER BY id'),
    toolResults: all('SELECT tool_use_id, content FROM tool_results ORDER BY tool_use_id'),
    subagents: all('SELECT agent_id, session_id FROM subagents ORDER BY agent_id'),
    storedTurns: all('SELECT session_id, turn_ids_json FROM usf_sessions ORDER BY session_id'),
  };
}

function assertAppendedMessagesIndexed(before, after) {
  for (const agentId of [null, 'codex:resumed-child']) {
    const count = ({ messages }) => messages.filter((row) => row.agent_id === agentId).length;
    assert.ok(count(before) > 0 && count(after) > count(before), `messages appended to ${agentId ?? 'the root thread'} are indexed`);
  }
}

for (const refresh of ['full scan', 'changed paths']) {
  test(`self-contained Codex thread keeps the messages appended after a compressed rollout is resumed (${refresh})`, (t) => {
    const codexRoot = makeTempDir('sc-codex-resume-');
    const family = seedCodexRolloutFamily(codexRoot);
    const registry = createProviderRegistry([createCodexProvider({ rootDir: codexRoot })]);
    const openDb = () => {
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      installSchema(db);
      return db;
    };
    const index = (db, changedPaths) => indexProviderPlan({
      db,
      plan: createProviderIndexPlan(db, registry, {
        readMode: 'normal',
        sessionStorageMode: 'self-contained',
        ...(changedPaths ? { changedPaths } : {}),
      }),
      runTransaction: (_label, work) => work(),
      onError: (error) => { throw error; },
    });
    const changedPaths = refresh === 'changed paths' ? family.paths : undefined;

    const db = openDb();
    family.writeIdle();
    index(db);
    const idle = storedCodexFamily(db);
    family.compress();
    index(db, changedPaths);
    assert.deepEqual(storedCodexFamily(db).messages, idle.messages, 'compression alone changes no message');

    family.resume();
    index(db, changedPaths);
    const fresh = openDb();
    index(fresh);
    const resumed = storedCodexFamily(db);
    assertAppendedMessagesIndexed(idle, resumed);
    assert.deepEqual(resumed, storedCodexFamily(fresh), 'the resumed thread equals a first index of the same files');
  });
}

test('obelisk --build reads a resumed Codex thread in self-contained mode and still retains it once every rollout file is gone', () => {
  const home = makeTempDir('sc-codex-resume-build-');
  const family = seedCodexRolloutFamily(join(home, '.codex'));
  const build = () => {
    const res = runCli(['--build'], { home });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      return storedCodexFamily(db);
    } finally {
      db.close();
    }
  };
  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);

  family.writeIdle();
  const idle = build();
  family.compress();
  assert.deepEqual(build().messages, idle.messages);

  family.resume();
  const resumed = build();
  assertAppendedMessagesIndexed(idle, resumed);

  // Codex compresses the thread again and the user then deletes it: with
  // neither file left, the stored copy is the only one.
  family.compress();
  const compressedAgain = build();
  assert.deepEqual(compressedAgain.messages, resumed.messages);
  family.deleteArchives();
  assert.deepEqual(build(), compressedAgain, 'a deleted thread is retained');
});
