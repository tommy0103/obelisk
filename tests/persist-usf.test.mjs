// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

import { installSchema } from '../packages/core/src/db.ts';
import {
  backfillSessionTitles,
  backfillUnresolvedSessionProjectPathsOnce,
  refreshSessionProjectPaths,
  repairOrphanedSessionMetadata,
} from '../packages/core/src/index-finalize.ts';
import { buildIndex as buildDesktopIndex } from '../app/src/main/indexer.ts';
import { registerSessionQueryHandlers } from '../app/src/main/session-queries.ts';
import { TEXT_LIMIT, withTextLimit } from '../packages/core/src/parsing.ts';
import { deleteSession } from '../packages/core/src/persist.ts';
import {
  persistUsf,
  projectUsfRecords,
  retractUsfSession,
} from '../packages/core/src/persist-usf.ts';
import {
  createProviderIndexPlan,
  indexProviderPlan,
  indexProviderPlanStrict,
  readProviderSessionProvenance,
  readUsfRetainedSessions,
} from '../packages/core/src/provider-indexing.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi, getSessionStorageMode } from '../packages/core/src/query.ts';
import { coreSchemaNeedsMigration, migrateCoreSchemaColumns } from '../packages/core/src/schema-migrations.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { prepareRetainedSnapshot } from '../packages/core/src/snapshot.ts';
import { configureConnection, nodeSqliteTransactionAdapter, runWriteTransaction } from '../packages/core/src/tx.ts';
import {
  exportIndexedSessionsAsUsf,
  selectIndexedSessions,
} from '../packages/core/src/trace-io.ts';
import { serializeTrace } from '../packages/core/src/usf-interop.ts';
import { USF_VERSION, assembleUsf } from '../packages/core/src/usf.ts';
import { computeUsfTurnId, decodeUsfTurnPayload } from '../packages/core/src/usf-codec.ts';
import { runCli } from './cli-test-helpers.mjs';
import { upstreamMessage, upstreamSession, upstreamStore } from './opencode-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, 'fixtures');
const SCHEMA = readFileSync(resolve(HERE, '../packages/core/src/schema.sql'), 'utf8');

function openTestPair(prefix = 'persist-usf-') {
  const dir = makeTempDir(prefix);
  const dbPath = join(dir, 'obelisk.sqlite');
  const writeDb = new DatabaseSync(dbPath);
  configureConnection(writeDb, { busyTimeoutMs: 250 });
  installSchema(writeDb);
  const openReader = () => {
    const readDb = new DatabaseSync(dbPath, { readOnly: true });
    readDb.exec('PRAGMA busy_timeout=250');
    return readDb;
  };
  return {
    dir,
    dbPath,
    writeDb,
    openReader,
    close() {
      writeDb.close();
    },
  };
}

function readDetailRows(db, sessionId) {
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) ?? null;
  const messages = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, rowid').all(sessionId);
  const toolCalls = db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const toolResults = db.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const subagents = db.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const workflows = db.prepare('SELECT * FROM workflows WHERE session_id = ? ORDER BY rowid').all(sessionId).map((wf) => ({
    ...wf,
    agents: db.prepare('SELECT * FROM workflow_agents WHERE run_id = ? ORDER BY rowid').all(wf.run_id),
  }));
  const summaries = db.prepare('SELECT * FROM summaries WHERE session_id = ? ORDER BY rowid').all(sessionId);
  return { session, messages, toolCalls, toolResults, subagents, workflows, summaries };
}

function makeSimpleTurn(index, { text = `user prompt ${index}`, reply = `assistant reply ${index}`, cwd, atBaseMs = 1_700_000_000_000 } = {}) {
  const uAt = new Date(atBaseMs + index * 2000).toISOString();
  const aAt = new Date(atBaseMs + index * 2000 + 1000).toISOString();
  const items = [
    {
      type: 'user',
      id: `u_${index}`,
      at: uAt,
      ...(cwd ? { cwd } : {}),
      content: text,
    },
    {
      type: 'assistant',
      id: `a_${index}`,
      at: aAt,
      model: 'claude-opus-4-6',
      usage: { input: 100 + index, output: 50 + index },
      content: reply,
    },
  ];
  return {
    id: computeUsfTurnId({ items }, 'local'),
    items,
  };
}

test('schema migration upgrades legacy DBs and keeps usf_sessions/usf_turns out of PUBLIC_TABLES', () => {
  const dir = makeTempDir('persist-usf-schema-');
  const dbPath = join(dir, 'legacy.sqlite');
  const db = new DatabaseSync(dbPath);
  // Pre-PR-2a sessions table without machine_id/machine_name/repo and without usf_sessions/usf_turns.
  const legacySql = SCHEMA
    .replace(/,\s*machine_id TEXT,\s*machine_name TEXT,\s*repo TEXT/, '')
    .replace(/CREATE TABLE IF NOT EXISTS usf_sessions[\s\S]*?;\s*/, '')
    .replace(/CREATE TABLE IF NOT EXISTS usf_turns[\s\S]*?;\s*/, '')
    .replace(/CREATE INDEX IF NOT EXISTS idx_sessions_repo[^;]*;\s*/, '');
  db.exec(legacySql);

  assert.equal(coreSchemaNeedsMigration(db), true);
  migrateCoreSchemaColumns(db);
  assert.equal(coreSchemaNeedsMigration(db), true, 'missing usf_sessions/usf_turns still flags migration');
  installSchema(db);
  assert.equal(coreSchemaNeedsMigration(db), false);

  const sessionCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((r) => String(r.name)));
  assert.ok(sessionCols.has('machine_id'));
  assert.ok(sessionCols.has('machine_name'));
  assert.ok(sessionCols.has('repo'));

  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = createQueryApi(reader);
    const publicTables = query.help('tables');
    assert.equal(publicTables.includes('usf_sessions'), false);
    assert.equal(publicTables.includes('usf_turns'), false);
    assert.throws(() => query.help('table:usf_turns'), /Unknown or unavailable public table/);
    assert.throws(() => query.help('table:usf_sessions'), /Unknown or unavailable public table/);
  } finally {
    reader.close();
    db.close();
  }
});

test('multi-provider lossless USF ingest preserves waist detail parity, hot-table 10k bounds, and all query helpers', () => {
  const { writeDb, openReader, close } = openTestPair('persist-usf-providers-');
  try {
    // 1. Codex fixture
    const codexRoot = makeTempDir('persist-usf-codex-');
    const codexDay = join(codexRoot, 'sessions', '2026', '03', '09');
    mkdirSync(codexDay, { recursive: true });
    writeFileSync(
      join(codexDay, 'rollout-2026-03-09T10-00-00-11111111-1111-1111-1111-111111111111.jsonl'),
      readFileSync(join(FIXTURES, 'codex', 'real-rollout-structural-sanitized.jsonl')),
    );
    const codex = createCodexProvider({ rootDir: codexRoot });
    const [codexUnit] = codex.discover({ lastCursor: () => null });
    const codexRecords = withTextLimit(Infinity, () => [...codex.parse(codexUnit, null)]);
    const [codexAssembled] = assembleUsf(codexRecords).sessions;
    const codexEnvelope = {
      origin: { machine_id: 'macbook-pro', machine_name: 'Tommy MBP', source_ref: codexAssembled.source_ref },
      workspace: { ...codexAssembled.workspace, repo: 'github.com/tommy0103/obelisk' },
      session: codexAssembled.session,
    };
    const codexRes = persistUsf(writeDb, codexEnvelope);
    assert.equal(codexRes.ok, true);
    assert.deepEqual(
      assembleSessionDetail(projectUsfRecords(codexEnvelope)),
      assembleSessionDetail(readDetailRows(writeDb, codexRes.sessionId)),
    );

    // 2. Pi branched + summary session
    const piRoot = makeTempDir('persist-usf-pi-');
    const piProj = join(piRoot, '--work-proj--');
    mkdirSync(piProj, { recursive: true });
    const piSessionId = '33333333-3333-3333-3333-333333333333';
    writeFileSync(
      join(piProj, `2026-03-01T10-00-00-000Z_${piSessionId}.jsonl`),
      [
        JSON.stringify({ type: 'session', version: 3, id: piSessionId, timestamp: '2026-03-01T10:00:00.000Z', cwd: '/work/proj' }),
        JSON.stringify({ type: 'message', id: 'p_u1', parentId: null, timestamp: '2026-03-01T10:00:01.000Z', message: { role: 'user', content: 'start branch work' } }),
        JSON.stringify({ type: 'message', id: 'p_a1_dead', parentId: 'p_u1', timestamp: '2026-03-01T10:00:02.000Z', message: { role: 'assistant', model: 'pi-m', content: [{ type: 'text', text: 'abandoned branch answer' }] } }),
        JSON.stringify({ type: 'message', id: 'p_a1_live', parentId: 'p_u1', timestamp: '2026-03-01T10:00:03.000Z', message: { role: 'assistant', model: 'pi-m', content: [{ type: 'text', text: 'active branch answer' }] } }),
        JSON.stringify({ type: 'compaction', id: 'p_sum1', parentId: 'p_a1_live', timestamp: '2026-03-01T10:00:04.000Z', summary: 'Compacted summary: ' + 'S'.repeat(15_000), firstKeptEntryId: 'p_u1', tokensBefore: 1200 }),
      ].join('\n') + '\n',
    );
    const pi = createPiProvider({ rootDir: piRoot });
    const [piUnit] = pi.discover({ lastCursor: () => null });
    const piRecords = withTextLimit(Infinity, () => [...pi.parse(piUnit, null)]);
    const [piAssembled] = assembleUsf(piRecords).sessions;
    const piEnvelope = {
      origin: { machine_id: 'linux-dev', source_ref: piAssembled.source_ref },
      workspace: piAssembled.workspace,
      session: piAssembled.session,
    };
    const piRes = persistUsf(writeDb, piEnvelope);
    assert.equal(piRes.ok, true);
    assert.deepEqual(
      assembleSessionDetail(projectUsfRecords(piEnvelope)),
      assembleSessionDetail(readDetailRows(writeDb, piRes.sessionId)),
    );

    // 3. Rich Claude-like USF session with >25,000-char text/tool/summary, reasoning, skillMd, subagent, workflow, turn.duration_ms, and mid-session cwd change
    const longPrompt = 'PROMPT_HEAD ' + 'P'.repeat(25_000) + ' PROMPT_TAIL_TOKEN';
    const longReasoning = 'THINKING_NEEDLE ' + 'R'.repeat(14_000);
    const longToolArg = 'ARG_HEAD ' + 'A'.repeat(16_000);
    const longToolOut = 'Exit code 1\nSTDERR_HEAD ' + 'E'.repeat(26_000);
    const turn0Items = [
      {
        type: 'user',
        id: 'cl_u1',
        at: '2026-04-01T10:00:00.000Z',
        content: longPrompt,
      },
      {
        type: 'assistant',
        id: 'cl_a1',
        at: '2026-04-01T10:00:05.000Z',
        cwd: '/Users/tomiya/Code/quiet-zero/packages/core',
        model: 'claude-opus-4-6',
        usage: { input: 2000, cached: 500, output: 800 },
        content: [
          { type: 'reasoning', text: longReasoning },
          { type: 'text', text: 'Inspecting core module and running skill + workflow.' },
          {
            type: 'tool_call',
            id: 'tc_skill_1',
            name: 'Skill',
            skill: true,
            input: { skill: 'executing-specs' },
            result: { at: '2026-04-01T10:00:06.000Z', content: 'Loaded skill' },
          },
        ],
      },
      {
        type: 'system',
        id: 'cl_skill_md',
        at: '2026-04-01T10:00:06.500Z',
        kind: 'context',
        skill: 'executing-specs',
        meta: true,
        content: '# Executing Specs Skill Instructions',
      },
      {
        type: 'assistant',
        id: 'cl_a2',
        at: '2026-04-01T10:00:10.000Z',
        model: 'claude-opus-4-6',
        usage: { input: 2500, output: 900 },
        content: [
          {
            type: 'tool_call',
            id: 'tc_edit_fail',
            name: 'Bash',
            file: '/Users/tomiya/Code/quiet-zero/packages/core/src/usf.ts',
            input: { command: longToolArg },
            result: { at: '2026-04-01T10:00:11.000Z', error: true, content: longToolOut },
            runs: [
              {
                kind: 'agent',
                id: 'sub_reviewer_1',
                name: 'code-reviewer',
                description: 'Review USF changes',
                duration_ms: 1200,
                tokens: 450,
                items: [
                  {
                    type: 'system',
                    id: 'sub_task_1',
                    at: '2026-04-01T10:00:10.100Z',
                    kind: 'task',
                    content: 'Review the USF module',
                  },
                  {
                    type: 'assistant',
                    id: 'sub_ans_1',
                    at: '2026-04-01T10:00:10.900Z',
                    model: 'claude-sonnet-4-6',
                    usage: { input: 300, output: 150 },
                    content: 'Subagent found zero blockers.',
                  },
                ],
              },
              {
                kind: 'workflow',
                id: 'wf_verify_1',
                at: '2026-04-01T10:00:11.200Z',
                name: 'parallel-verify',
                task_id: 'task-99',
                script: 'parallel([agent("lint"), agent("test")])',
                result: { passed: true, checks: 2 },
                status: 'completed',
                duration_ms: 3400,
                tokens: 900,
                agents: [
                  {
                    kind: 'agent',
                    id: 'wf_agent_lint',
                    name: 'verifier',
                    label: 'Lint Check',
                    phase: 'verify',
                    model: 'claude-haiku-4-5',
                    status: 'completed',
                    duration_ms: 1500,
                    tokens: 400,
                    tool_calls: 1,
                    items: [
                      {
                        type: 'assistant',
                        id: 'wf_agent_msg_1',
                        at: '2026-04-01T10:00:11.500Z',
                        content: 'Lint clean.',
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
    const richTurn = {
      id: computeUsfTurnId({ items: turn0Items, duration_ms: 12_345 }, 'local'),
      duration_ms: 12_345,
      items: turn0Items,
    };
    const richEnvelope = {
      origin: {
        machine_id: 'studio-m2',
        machine_name: 'Mac Studio',
        source_ref: '/Users/remote/.claude/projects/quiet-zero/cl_session_1.jsonl',
      },
      workspace: {
        project: 'quiet-zero',
        repo: 'github.com/tommy0103/obelisk',
        cwd: '/Users/tomiya/Code/quiet-zero',
        branch: 'feat/usf-v1',
      },
      session: {
        usf: USF_VERSION,
        id: 'cl_session_1',
        harness: { name: 'claude', version: '2.1.0' },
        title: 'USF Rich Session',
        turns: [richTurn],
      },
    };
    const codec = typeof zlib.zstdCompressSync === 'function' ? 'zstd' : 'deflate';
    const richRes = persistUsf(writeDb, richEnvelope, { codec });
    assert.deepEqual(richRes, {
      ok: true,
      sessionId: 'cl_session_1',
      turnsTotal: 1,
      turnsWritten: 1,
      turnsReused: 0,
      turnsDeleted: 0,
    });

    // Verify lossless compressed turn in usf_turns vs 10,000-char truncated hot tables.
    const storedTurnRow = writeDb.prepare('SELECT codec, min_at, max_at, payload FROM usf_turns WHERE session_id = ?').get('cl_session_1');
    assert.equal(storedTurnRow.codec, codec);
    assert.equal(storedTurnRow.min_at, '2026-04-01T10:00:00.000Z');
    assert.equal(storedTurnRow.max_at, '2026-04-01T10:00:11.500Z');
    const decodedTurn = decodeUsfTurnPayload(storedTurnRow.payload, storedTurnRow.codec);
    assert.deepEqual(decodedTurn, richTurn);
    assert.equal(decodedTurn.items[0].content.length, longPrompt.length);

    const hotPrompt = writeDb.prepare('SELECT text, cwd FROM messages WHERE uuid = ?').get('cl_u1');
    assert.equal(hotPrompt.text.length, TEXT_LIMIT);
    assert.equal(hotPrompt.cwd, '/Users/tomiya/Code/quiet-zero');
    const hotMovedCwd = writeDb.prepare('SELECT cwd FROM messages WHERE uuid = ?').get('cl_a1');
    assert.equal(hotMovedCwd.cwd, '/Users/tomiya/Code/quiet-zero/packages/core');
    const hotToolResult = writeDb.prepare('SELECT content FROM tool_results WHERE tool_use_id = ?').get('tc_edit_fail');
    assert.equal(hotToolResult.content.length, TEXT_LIMIT);

    // Waist round-trip detail parity (including _thinking, _skillMd, turn_duration_ms, subagents, workflows).
    const directDetail = assembleSessionDetail(projectUsfRecords(richEnvelope));
    const sqliteDetail = assembleSessionDetail(readDetailRows(writeDb, 'cl_session_1'));
    assert.deepEqual(directDetail, sqliteDetail);
    assert.ok(sqliteDetail.messages.some((m) => typeof m._thinking === 'string' && m._thinking.startsWith('THINKING_NEEDLE')));
    assert.ok(sqliteDetail.messages.some((m) => m._skillMd === '# Executing Specs Skill Instructions'));
    assert.equal(sqliteDetail.messages.at(-1).turn_duration_ms, 12_345);

    // 4. OpenCode session round-trip
    const oc = upstreamStore('v2.0.32');
    try {
      upstreamSession(oc.db, 'oc_ses', 'session_v2');
      upstreamMessage(oc.db, 'oc_ses', 'oc_u1', 'user', 1, { text: 'opencode hello' });
      upstreamMessage(oc.db, 'oc_ses', 'oc_a1', 'assistant', 2, {
        content: [{ type: 'text', text: 'opencode reply' }],
        tokens: { input: 12, output: 6, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      const ocUnit = oc.provider.discover({ lastCursor: () => null }).find((u) => u.sessionId !== '');
      const ocRecords = withTextLimit(Infinity, () => [...oc.provider.parse(ocUnit, null)]);
      const [ocAssembled] = assembleUsf(ocRecords).sessions;
      const ocEnvelope = {
        origin: { machine_id: 'oc-box', source_ref: ocAssembled.source_ref },
        workspace: ocAssembled.workspace,
        session: ocAssembled.session,
      };
      const ocRes = persistUsf(writeDb, ocEnvelope);
      assert.equal(ocRes.ok, true);
      assert.deepEqual(
        assembleSessionDetail(projectUsfRecords(ocEnvelope)),
        assembleSessionDetail(readDetailRows(writeDb, ocRes.sessionId)),
      );
    } finally {
      oc.db.close();
    }

    // Verify all query helpers against read-only connection
    const reader = openReader();
    try {
      const query = createQueryApi(reader);
      assert.equal(query.search('THINKING_NEEDLE', { sessionId: 'cl_session_1' }).length, 1);
      assert.equal(query.search('Inspecting core module', { cwd: '%/packages/core' }).length, 1);
      assert.equal(query.search('PROMPT_TAIL_TOKEN', { sessionId: 'cl_session_1' }).length, 0, 'truncated tail is out of hot FTS');

      const timeline = query.messages({ sessionId: 'cl_session_1' });
      assert.ok(timeline.messages.length >= 2);
      const parents = query.messages({ around: 'cl_a2', relation: 'parents' });
      assert.deepEqual(parents.messages.map((m) => m.uuid), ['cl_u1', 'cl_a1', 'cl_a2']);

      assert.ok(query.context('cl_a2')?.session?.id === 'cl_session_1');
      assert.equal(query.trace('cl_a2').length, 4);
      assert.equal(query.failures('cl_session_1').length, 1);
      assert.equal(query.fileHistory('/Users/tomiya/Code/quiet-zero/packages/core/src/usf.ts').length, 1);
      assert.equal(query.subagents('cl_session_1').length, 1);
      assert.equal(query.workflows('cl_session_1').length, 1);
      assert.equal(query.workflowTree('wf_verify_1')?.agents.length, 1);

      // Pi inactive branch gating + summaries
      const piVisible = query.messages({ sessionId: piRes.sessionId });
      assert.equal(piVisible.messages.some((m) => m.text === 'active branch answer'), true);
      assert.equal(piVisible.messages.some((m) => m.text === 'abandoned branch answer'), false);
      const piAll = query.messages({ sessionId: piRes.sessionId, includeInactive: true });
      assert.equal(piAll.messages.some((m) => m.text === 'abandoned branch answer'), true);
      const piSummaries = query.summaries(piRes.sessionId);
      assert.equal(piSummaries.length, 1);
      assert.equal(piSummaries[0].content.length, TEXT_LIMIT);

      const clSessionRow = query.sessions('cl_session_1')[0];
      assert.equal(clSessionRow.machine_id, 'studio-m2');
      assert.equal(clSessionRow.machine_name, 'Mac Studio');
      assert.equal(clSessionRow.repo, 'github.com/tommy0103/obelisk');
    } finally {
      reader.close();
    }
  } finally {
    close();
  }
});

test('50-turn O(1) tail append, missing_turn_refs rejection, mid-session replace diff GC + FTS cleanup, and storeTurns=false', () => {
  const { writeDb, openReader, close } = openTestPair('persist-usf-delta-');
  try {
    const turns = Array.from({ length: 49 }, (_, i) =>
      makeSimpleTurn(i, {
        text: i >= 47 ? `turn ${i} ephemeral_rewound_token_xyz` : `turn ${i} prompt`,
        cwd: i === 20 ? '/work/repo/subdir' : undefined,
      }),
    );

    const baseEnvelope = {
      origin: { machine_id: 'dev-1', source_ref: '/remote/s50.jsonl' },
      workspace: { project: 'repo', cwd: '/work/repo', branch: 'main' },
      session: {
        usf: USF_VERSION,
        id: 'ses_50',
        harness: { name: 'codex' },
        title: '50 Turn Delta Test',
        turns,
      },
    };
    const r1 = persistUsf(writeDb, baseEnvelope);
    assert.deepEqual(r1, {
      ok: true,
      sessionId: 'ses_50',
      turnsTotal: 49,
      turnsWritten: 49,
      turnsReused: 0,
      turnsDeleted: 0,
    });

    // Missing turn ref -> zero side effects
    const missingRef = 'lt1_' + 'f'.repeat(64);
    const badRes = persistUsf(writeDb, {
      ...baseEnvelope,
      session: {
        ...baseEnvelope.session,
        turns: [...turns.map((t) => ({ ref: t.id })), { ref: missingRef }],
      },
    });
    assert.deepEqual(badRes, {
      ok: false,
      reason: 'missing_turn_refs',
      sessionId: 'ses_50',
      missingTurnRefs: [missingRef],
    });
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('ses_50').n, 49);

    // 50th turn fast append via 49 { ref }s + 1 full turn
    const turn49 = makeSimpleTurn(49, { text: 'turn 49 appended prompt' });
    const r2 = persistUsf(writeDb, {
      ...baseEnvelope,
      session: {
        ...baseEnvelope.session,
        turns: [...turns.map((t) => ({ ref: t.id })), turn49],
      },
    });
    assert.deepEqual(r2, {
      ok: true,
      sessionId: 'ses_50',
      turnsTotal: 50,
      turnsWritten: 1,
      turnsReused: 49,
      turnsDeleted: 0,
    });
    // Verify tail_msg_uuid and tail_cwd carried seamlessly from turn 20..48 into turn 49!
    const u49 = writeDb.prepare('SELECT parent_uuid, cwd FROM messages WHERE uuid = ?').get('u_49');
    assert.equal(u49.parent_uuid, 'a_48');
    assert.equal(u49.cwd, '/work/repo/subdir');

    // Mid-session compaction/rewind: drop turns 47, 48, 49 and replace with a compacted turn 47_new
    const compactedItems = [
      {
        type: 'user',
        id: 'u_47_new',
        at: new Date(1_700_000_000_000 + 47 * 2000).toISOString(),
        content: 'fresh post-compaction question',
      },
      {
        type: 'summary',
        id: 'sum_47',
        at: new Date(1_700_000_000_000 + 47 * 2000 + 500).toISOString(),
        kind: 'compaction',
        content: 'Compacted turns 47-49',
      },
      {
        type: 'assistant',
        id: 'a_47_new',
        at: new Date(1_700_000_000_000 + 47 * 2000 + 900).toISOString(),
        content: 'fresh post-compaction answer',
      },
    ];
    const compactedTurn = {
      id: computeUsfTurnId({ items: compactedItems }, 'local'),
      items: compactedItems,
    };
    const r3 = persistUsf(writeDb, {
      ...baseEnvelope,
      session: {
        ...baseEnvelope.session,
        turns: [...turns.slice(0, 47).map((t) => ({ ref: t.id })), compactedTurn],
      },
    });
    assert.deepEqual(r3, {
      ok: true,
      sessionId: 'ses_50',
      turnsTotal: 48,
      turnsWritten: 1,
      turnsReused: 47,
      turnsDeleted: 3,
    });
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('ses_50').n, 48);
    assert.equal(writeDb.prepare('SELECT uuid FROM messages WHERE uuid = ?').get('u_48'), undefined);
    const u47New = writeDb.prepare('SELECT parent_uuid, cwd FROM messages WHERE uuid = ?').get('u_47_new');
    assert.equal(u47New.parent_uuid, 'a_46');
    assert.equal(u47New.cwd, '/work/repo/subdir');

    // storeTurns: false space-saving mode
    const localTurn0 = makeSimpleTurn(0, { text: 'local no-blob turn 0' });
    const localTurn1 = makeSimpleTurn(1, { text: 'local no-blob turn 1' });
    const localEnv = {
      workspace: { project: 'local-proj', cwd: '/local/proj' },
      session: {
        usf: USF_VERSION,
        id: 'ses_no_blobs',
        harness: { name: 'claude' },
        turns: [localTurn0],
      },
    };
    const nb1 = persistUsf(writeDb, localEnv, { storeTurns: false });
    assert.equal(nb1.ok, true);
    assert.equal(writeDb.prepare('SELECT turns_stored FROM usf_sessions WHERE session_id = ?').get('ses_no_blobs').turns_stored, 0);
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('ses_no_blobs').n, 0);

    const nb2 = persistUsf(
      writeDb,
      { ...localEnv, session: { ...localEnv.session, turns: [{ ref: localTurn0.id }, localTurn1] } },
      { storeTurns: false },
    );
    assert.equal(nb2.ok, true);
    assert.equal(nb2.turnsReused, 1);
    assert.equal(nb2.turnsWritten, 1);

    const reader = openReader();
    try {
      const query = createQueryApi(reader);
      assert.equal(query.search('ephemeral_rewound_token_xyz').length, 0, 'FTS5 cleaned up rewound messages');
      assert.equal(query.search('post-compaction').length, 2);
      assert.equal(query.search('no-blob turn 1').length, 1);
    } finally {
      reader.close();
    }
  } finally {
    close();
  }
});

test('preserve-with-collision-scope, child key collision isolation, local session takeover, and retractUsfSession', () => {
  const { writeDb, close } = openTestPair('persist-usf-collision-');
  try {
    const sharedTurn0 = makeSimpleTurn(0, { text: 'migrated root turn' });
    const turn1 = makeSimpleTurn(1, { text: 'continued on second machine' });

    // 1. Cross-machine migration of the SAME session (identical first turn hash) -> merges under raw ID
    const m1 = persistUsf(writeDb, {
      origin: { machine_id: 'mac-a', source_ref: '/a/s.jsonl' },
      session: { usf: USF_VERSION, id: 'migrated_ses', harness: { name: 'codex' }, turns: [sharedTurn0] },
    });
    const m2 = persistUsf(writeDb, {
      origin: { machine_id: 'mac-b', source_ref: '/b/s.jsonl' },
      session: { usf: USF_VERSION, id: 'migrated_ses', harness: { name: 'codex' }, turns: [sharedTurn0, turn1] },
    });
    assert.equal(m1.sessionId, 'migrated_ses');
    assert.equal(m2.sessionId, 'migrated_ses');
    assert.equal(m2.turnsReused, 1);

    // 2. Cross-machine DIFFERENT sessions sharing the same raw session ID and child IDs -> isolated as mac-b:dup_ses
    const turnA = makeSimpleTurn(10, { text: 'machine A distinct session' });
    const turnB = makeSimpleTurn(10, { text: 'machine B distinct session with colliding u_10/a_10' });
    const cA = persistUsf(writeDb, {
      origin: { machine_id: 'mac-a' },
      session: { usf: USF_VERSION, id: 'dup_ses', harness: { name: 'codex' }, turns: [turnA] },
    });
    const cB = persistUsf(writeDb, {
      origin: { machine_id: 'mac-b' },
      session: { usf: USF_VERSION, id: 'dup_ses', harness: { name: 'codex' }, turns: [turnB] },
    });
    assert.equal(cA.sessionId, 'dup_ses');
    assert.equal(cB.sessionId, 'mac-b:dup_ses');
    assert.equal(writeDb.prepare('SELECT text FROM messages WHERE uuid = ?').get('u_10').text, 'machine A distinct session');
    assert.equal(
      writeDb.prepare('SELECT text FROM messages WHERE uuid = ?').get('mac-b:dup_ses:u_10').text,
      'machine B distinct session with colliding u_10/a_10',
    );

    // 3. Unrelated session child-key collision when storedSessionId === rawSessionId, plus safe rewind GC
    const collidingChildTurn = makeSimpleTurn(10, { text: 'unrelated session reusing u_10' });
    const otherTurn = makeSimpleTurn(11, { text: 'replacement turn 11' });
    const uSes = persistUsf(writeDb, {
      origin: { machine_id: 'mac-c' },
      session: { usf: USF_VERSION, id: 'unique_ses', harness: { name: 'codex' }, turns: [collidingChildTurn] },
    });
    assert.equal(uSes.sessionId, 'unique_ses');
    assert.equal(
      writeDb.prepare('SELECT text FROM messages WHERE uuid = ?').get('unique_ses:u_10').text,
      'unrelated session reusing u_10',
    );
    // Rewinding unique_ses must delete unique_ses:u_10 and leave dup_ses's u_10 intact!
    persistUsf(writeDb, {
      origin: { machine_id: 'mac-c' },
      session: { usf: USF_VERSION, id: 'unique_ses', harness: { name: 'codex' }, turns: [otherTurn] },
    });
    assert.equal(writeDb.prepare('SELECT uuid FROM messages WHERE uuid = ?').get('unique_ses:u_10'), undefined);
    assert.equal(writeDb.prepare('SELECT text FROM messages WHERE uuid = ?').get('u_10').text, 'machine A distinct session');

    // 4. Local non-USF persist() session protection vs same-machine takeover preserving memories
    writeDb.prepare(
      'INSERT INTO sessions (id, title, jsonl_path, source, message_count) VALUES (?, ?, ?, ?, ?)',
    ).run('local_ses', 'Local Direct', '/local/claude/local_ses.jsonl', 'claude', 1);
    writeDb.prepare(
      'INSERT INTO messages (uuid, session_id, type, role, text, content_type, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('legacy_carrier_row', 'local_ses', 'user', 'user', 'old direct row', 'text', 'claude');
    writeDb.prepare(
      'INSERT INTO memories (id, session_id, project, path, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('mem_keep', 'local_ses', 'quiet-zero', '/notes.md', 'durable memory', '2026-04-01T00:00:00.000Z');

    // Remote machine with same ID must NOT overwrite local_ses or be deleted by retractUsfSession
    const remoteCollide = persistUsf(writeDb, {
      origin: { machine_id: 'remote-vm', source_ref: '/remote/claude/local_ses.jsonl' },
      session: { usf: USF_VERSION, id: 'local_ses', harness: { name: 'claude' }, turns: [makeSimpleTurn(20)] },
    });
    assert.equal(remoteCollide.sessionId, 'remote-vm:local_ses');
    assert.equal(retractUsfSession(writeDb, { sessionId: 'local_ses' }), false, 'must not retract non-USF local session');
    assert.equal(retractUsfSession(writeDb, { sessionId: 'local_ses', machineId: 'remote-vm' }), true);
    assert.equal(writeDb.prepare('SELECT id FROM sessions WHERE id = ?').get('remote-vm:local_ses'), undefined);
    assert.equal(writeDb.prepare('SELECT uuid FROM messages WHERE uuid = ?').get('legacy_carrier_row').uuid, 'legacy_carrier_row');

    // Same-machine takeover (matching source_ref) replaces legacy transcript rows while preserving memories
    const takeover = persistUsf(writeDb, {
      origin: { machine_id: 'this-mac', source_ref: '/local/claude/local_ses.jsonl' },
      session: { usf: USF_VERSION, id: 'local_ses', harness: { name: 'claude' }, turns: [makeSimpleTurn(21)] },
    });
    assert.equal(takeover.sessionId, 'local_ses');
    assert.equal(writeDb.prepare('SELECT uuid FROM messages WHERE uuid = ?').get('legacy_carrier_row'), undefined);
    assert.equal(writeDb.prepare('SELECT id FROM memories WHERE id = ?').get('mem_keep').id, 'mem_keep');

    // Cascade deleteSession also cleans usf_sessions and usf_turns
    deleteSession(writeDb, 'local_ses');
    assert.equal(writeDb.prepare('SELECT session_id FROM usf_sessions WHERE session_id = ?').get('local_ses'), undefined);
    assert.equal(writeDb.prepare('SELECT turn_id FROM usf_turns WHERE session_id = ?').get('local_ses'), undefined);
  } finally {
    close();
  }
});

test('usf_sessions ownership fence protects remote USF sessions during incremental and force buildIndex (in-place and Desktop cross-DB)', () => {
  const { dir, writeDb, close } = openTestPair('persist-usf-fence-');
  try {
    // Set up a real local Claude root with 1 local session
    const claudeDir = join(dir, '.claude');
    const projDir = join(claudeDir, 'projects', '-work-local');
    mkdirSync(projDir, { recursive: true });
    const localJsonl = join(projDir, 'local-claude-1.jsonl');
    writeFileSync(
      localJsonl,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'loc_u1',
          parentUuid: null,
          sessionId: 'local-claude-1',
          timestamp: '2026-04-01T08:00:00.000Z',
          cwd: '/work/local',
          message: { role: 'user', content: 'hello local claude' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'loc_a1',
          parentUuid: 'loc_u1',
          sessionId: 'local-claude-1',
          timestamp: '2026-04-01T08:00:01.000Z',
          cwd: '/work/local',
          message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: 'local reply' }] },
        }),
      ].join('\n') + '\n',
    );
    const claude = createClaudeProvider({ rootDir: claudeDir, defaultRoot: claudeDir });
    const registry = createProviderRegistry([claude]);

    // Index local session via persist()
    const txDb = nodeSqliteTransactionAdapter(writeDb);
    const plan0 = createProviderIndexPlan(writeDb, registry, { force: false });
    indexProviderPlan({
      db: writeDb,
      plan: plan0,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });

    // Now persist a remote Claude USF session whose source_ref does NOT exist on local disk,
    // including a subagent message (which would trigger repairOrphanedSessionMetadata if unfenced!).
    const remoteItems = [
      { type: 'user', id: 'rem_u1', at: '2026-04-02T09:00:00.000Z', content: 'remote question' },
      {
        type: 'assistant',
        id: 'rem_a1',
        at: '2026-04-02T09:00:02.000Z',
        content: [
          {
            type: 'tool_call',
            id: 'rem_tc1',
            name: 'Task',
            input: { prompt: 'delegate' },
            runs: [
              {
                kind: 'agent',
                id: 'rem_sub1',
                items: [{ type: 'assistant', id: 'rem_sub_m1', at: '2026-04-02T09:00:01.000Z', content: 'sub reply' }],
              },
            ],
          },
        ],
      },
    ];
    const remoteTurn = { id: computeUsfTurnId({ items: remoteItems }, 'local'), items: remoteItems };
    persistUsf(writeDb, {
      origin: {
        machine_id: 'remote-server',
        source_ref: '/nonexistent/remote/.claude/projects/foo/remote-claude-99.jsonl',
      },
      workspace: { project: 'remote-proj', cwd: '/nonexistent/remote/foo' },
      session: {
        usf: USF_VERSION,
        id: 'remote-claude-99',
        harness: { name: 'claude' },
        title: 'Remote Protected Session',
        turns: [remoteTurn],
      },
    });

    // 1. readProviderSessionProvenance must NOT expose USF-managed sessions
    const provenance = readProviderSessionProvenance(writeDb);
    assert.deepEqual(provenance.map((p) => p.sessionId), ['local-claude-1']);

    // 2. Incremental strict refresh + finalize helpers must NOT tombstone or mutate remote-claude-99
    const incPlan = createProviderIndexPlan(writeDb, registry, { force: false, readMode: 'strict' });
    indexProviderPlan({
      db: writeDb,
      plan: incPlan,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });
    repairOrphanedSessionMetadata(writeDb, ['remote-claude-99']);
    refreshSessionProjectPaths(writeDb, null);
    backfillSessionTitles(writeDb);

    const afterInc = writeDb.prepare('SELECT id, message_count, project_path FROM sessions WHERE id = ?').get('remote-claude-99');
    assert.equal(afterInc.message_count, 2, 'repairOrphanedSessionMetadata must not overwrite message_count to 3');
    assert.equal(afterInc.project_path, '/nonexistent/remote/foo');

    // 3. In-place force: true rebuild retains remote-claude-99 across snapshot.reset()
    const forcePlan = createProviderIndexPlan(writeDb, registry, { force: true });
    assert.ok(forcePlan.retainedSessions.some((s) => s.sessionId === 'remote-claude-99'));
    const snapshot = prepareRetainedSnapshot(writeDb, forcePlan.retainedSessions);
    runWriteTransaction(txDb, () => {
      snapshot.reset();
      indexProviderPlanStrict({ db: writeDb, plan: forcePlan });
    });
    snapshot.close();

    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2);
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('remote-claude-99').n, 1);
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id = ?').get('remote-claude-99').n, 1);

    // 4. Cross-DB replacement rebuild (simulating Electron Desktop preserveDbPath -> fresh temp DB)
    const replacementPath = join(dir, 'replacement.sqlite');
    const replacementDb = new DatabaseSync(replacementPath);
    configureConnection(replacementDb, { busyTimeoutMs: 250 });
    installSchema(replacementDb);
    try {
      const priorUsf = readUsfRetainedSessions(writeDb);
      const desktopPlan = createProviderIndexPlan(replacementDb, registry, {
        force: true,
        priorSessions: provenance,
        priorUsfSessions: priorUsf,
      });
      const crossSnapshot = prepareRetainedSnapshot(replacementDb, desktopPlan.retainedSessions, writeDb);
      runWriteTransaction(nodeSqliteTransactionAdapter(replacementDb), () => {
        crossSnapshot.reset();
        indexProviderPlanStrict({ db: replacementDb, plan: desktopPlan });
      });
      crossSnapshot.close();

      assert.equal(replacementDb.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2);
      assert.equal(
        replacementDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('remote-claude-99').n,
        1,
      );
      assert.equal(
        replacementDb.prepare('SELECT session_id FROM usf_sessions WHERE session_id = ?').get('remote-claude-99').session_id,
        'remote-claude-99',
      );
    } finally {
      replacementDb.close();
    }
  } finally {
    close();
  }
});

test('query.raw() reads lossless messages, :think rows, tool calls/results, summaries, and collision-scoped IDs from usf_turns after source deletion, while preserving visibility gating and local fallback', () => {
  const { dir, writeDb, openReader, close } = openTestPair('persist-usf-raw-');
  try {
    // 1. Create a real Claude transcript on disk (>25,000 chars), ingest via USF, then DELETE the disk file!
    const claudeDir = join(dir, '.claude');
    const projDir = join(claudeDir, 'projects', '-work-raw');
    mkdirSync(projDir, { recursive: true });
    const deletedSourcePath = join(projDir, 'gone-session.jsonl');
    const hugeUserPrompt = 'USER_START_' + 'U'.repeat(25_000) + '_USER_END_MARKER';
    const hugeToolInput = 'INPUT_START_' + 'I'.repeat(16_000) + '_INPUT_END_MARKER';
    const hugeToolOutput = 'OUTPUT_START_' + 'O'.repeat(26_000) + '_OUTPUT_END_MARKER';
    const hugeSummary = 'SUMMARY_START_' + 'M'.repeat(18_000) + '_SUMMARY_END_MARKER';
    const hugeThinking = 'THINK_START_' + 'T'.repeat(15_000) + '_THINK_END_MARKER';
    writeFileSync(deletedSourcePath, '{"placeholder":true}\n');

    const turn0Items = [
      {
        type: 'user',
        id: 'raw_u1',
        at: '2026-05-01T10:00:00.000Z',
        content: hugeUserPrompt,
      },
      {
        type: 'assistant',
        id: 'raw_a1',
        at: '2026-05-01T10:00:05.000Z',
        model: 'claude-opus-4-6',
        content: [
          { type: 'reasoning', text: hugeThinking },
          { type: 'text', text: 'Running command.' },
          {
            type: 'tool_call',
            id: 'raw_tc1',
            name: 'Bash',
            input: { cmd: hugeToolInput },
            result: { at: '2026-05-01T10:00:06.000Z', content: hugeToolOutput },
            runs: [
              {
                kind: 'agent',
                id: 'raw_sub_1',
                items: [
                  {
                    type: 'assistant',
                    id: 'raw_sub_msg_1',
                    at: '2026-05-01T10:00:05.500Z',
                    content: [
                      {
                        type: 'tool_call',
                        id: 'raw_sub_tc_1',
                        name: 'Read',
                        input: { path: '/sub/file.ts' },
                        result: { content: 'sub file content' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'tool_result',
        id: 'raw_orphan_tr_1',
        at: '2026-05-01T10:00:07.000Z',
        error: true,
        content: 'orphan_tool_result_payload',
      },
      {
        type: 'summary',
        id: 'raw_sum_1',
        at: '2026-05-01T10:00:08.000Z',
        kind: 'compaction',
        content: hugeSummary,
      },
      {
        type: 'system',
        id: 'raw_timeless_sys',
        kind: 'event',
        content: 'timeless_system_notice_payload',
      },
      {
        type: 'assistant',
        id: 'raw_inactive_a',
        at: '2026-05-01T10:00:09.000Z',
        state: 'inactive',
        content: [
          {
            type: 'tool_call',
            id: 'raw_inactive_tc',
            name: 'Read',
            input: { path: '/inactive.ts' },
            result: { content: 'inactive_tool_body' },
          },
        ],
      },
      {
        type: 'assistant',
        id: 'raw_hidden_a',
        at: '2026-05-01T10:00:09.500Z',
        state: 'hidden',
        content: [
          {
            type: 'tool_call',
            id: 'raw_hidden_tc',
            name: 'Read',
            input: { path: '/hidden.ts' },
            result: { content: 'hidden_tool_body' },
          },
        ],
      },
      {
        type: 'summary',
        id: 'raw_inactive_sum',
        at: '2026-05-01T10:00:10.000Z',
        state: 'inactive',
        kind: 'branch_summary',
        content: 'inactive_summary_body',
      },
      {
        type: 'summary',
        id: 'raw_hidden_sum',
        at: '2026-05-01T10:00:10.500Z',
        state: 'hidden',
        kind: 'compaction',
        content: 'hidden_summary_body',
      },
    ];
    const turn0 = { id: computeUsfTurnId({ items: turn0Items }, 'local'), items: turn0Items };
    persistUsf(writeDb, {
      origin: { machine_id: 'remote-raw-box', source_ref: deletedSourcePath },
      workspace: { project: 'raw-proj', cwd: '/work/raw' },
      session: {
        usf: USF_VERSION,
        id: 'gone-session',
        harness: { name: 'claude' },
        turns: [turn0],
      },
    });
    // Remove the disk file completely: all raw() reads MUST come from usf_turns!
    unlinkSync(deletedSourcePath);

    // 2. Collision-scoped session & child keys
    const dupItems = [
      {
        type: 'user',
        id: 'raw_u1',
        at: '2026-05-02T10:00:00.000Z',
        content: 'colliding_scoped_user_text',
      },
      {
        type: 'assistant',
        id: 'raw_a_scoped',
        at: '2026-05-02T10:00:01.000Z',
        content: [
          {
            type: 'tool_call',
            id: 'raw_tc1',
            name: 'Bash',
            input: { cmd: 'scoped_cmd_marker' },
            result: { content: 'scoped_out_marker' },
          },
        ],
      },
      {
        type: 'summary',
        id: 'raw_sum_1',
        at: '2026-05-02T10:00:02.000Z',
        kind: 'compaction',
        content: 'scoped_summary_marker',
      },
    ];
    const dupTurn = { id: computeUsfTurnId({ items: dupItems }, 'local'), items: dupItems };
    const scopedRes = persistUsf(writeDb, {
      origin: { machine_id: 'other-box' },
      session: {
        usf: USF_VERSION,
        id: 'gone-session',
        harness: { name: 'claude' },
        turns: [dupTurn],
      },
    });
    assert.equal(scopedRes.sessionId, 'other-box:gone-session');

    // 3. Local non-USF session on disk for fallback verification
    const localJsonl = join(projDir, 'live-local.jsonl');
    writeFileSync(
      localJsonl,
      JSON.stringify({
        type: 'user',
        uuid: 'live_loc_u1',
        parentUuid: null,
        sessionId: 'live-local',
        timestamp: '2026-05-03T10:00:00.000Z',
        cwd: '/work/raw',
        message: { role: 'user', content: 'live_local_disk_fallback_content' },
      }) + '\n',
    );
    const claude = createClaudeProvider({ rootDir: claudeDir, defaultRoot: claudeDir });
    const registry = createProviderRegistry([claude]);
    const localPlan = createProviderIndexPlan(writeDb, registry, { force: false });
    indexProviderPlan({
      db: writeDb,
      plan: localPlan,
      runTransaction: (label, work) => runWriteTransaction(nodeSqliteTransactionAdapter(writeDb), work, { label }),
      onError: (err) => {
        throw err;
      },
    });

    const reader = openReader();
    try {
      const query = createQueryApi(reader, { providerRegistry: registry });

      // Paginate >25,000-char user message across 3 pages and verify full lossless reconstruction
      const p1 = query.raw('raw_u1', { offset: 0, limit: 10_000 });
      assert.ok(p1);
      assert.equal(p1.hasMore, true);
      assert.equal(p1.visibility, 'visible');
      const p2 = query.raw('raw_u1', { offset: 10_000, limit: 10_000 });
      const p3 = query.raw('raw_u1', { offset: 20_000, limit: 10_000 });
      const fullUserJson = p1.text + p2.text + p3.text;
      assert.equal(fullUserJson.length, p1.totalLength);
      assert.equal(p3.hasMore, false);
      assert.equal(JSON.parse(fullUserJson).content, hugeUserPrompt);

      // :think auxiliary row resolves full >15,000-char reasoning
      const thinkRaw = query.raw('raw_a1:think', { offset: 0, limit: 30_000 });
      assert.ok(thinkRaw);
      assert.match(thinkRaw.text, /_THINK_END_MARKER/);

      // tool_use_id resolves full >16,000-char input AND >26,000-char output
      const toolRaw = query.raw('raw_tc1', { offset: 0, limit: 60_000 });
      assert.ok(toolRaw);
      const parsedTool = JSON.parse(toolRaw.text);
      assert.equal(parsedTool.input.cmd, hugeToolInput);
      assert.equal(parsedTool.result.content, hugeToolOutput);

      // Nested subagent message & tool call resolve
      assert.match(query.raw('raw_sub_msg_1').text, /raw_sub_tc_1/);
      assert.match(query.raw('raw_sub_tc_1').text, /sub file content/);

      // Orphan tool result resolves via both tool_use_id and carrier message uuid
      assert.match(query.raw('raw_orphan_tr_1').text, /orphan_tool_result_payload/);
      assert.match(query.raw('tr:raw_orphan_tr_1').text, /orphan_tool_result_payload/);

      // Summary resolves full >18,000-char content
      const sumRaw = query.raw('raw_sum_1', { offset: 0, limit: 30_000 });
      assert.ok(sumRaw);
      assert.equal(JSON.parse(sumRaw.text).content, hugeSummary);

      // Timeless item (timestamp === null) resolves via session turn scan fallback
      assert.match(query.raw('raw_timeless_sys').text, /timeless_system_notice_payload/);

      // Collision-prefixed IDs resolve via algebraic prefix stripping
      assert.match(query.raw('other-box:gone-session:raw_u1').text, /colliding_scoped_user_text/);
      assert.match(query.raw('other-box:gone-session:raw_tc1').text, /scoped_cmd_marker/);
      assert.match(query.raw('other-box:gone-session:raw_sum_1').text, /scoped_summary_marker/);

      // Visibility gating for messages, tool calls, and summaries
      assert.equal(query.raw('raw_inactive_a'), null);
      assert.equal(query.raw('raw_inactive_tc'), null);
      assert.equal(query.raw('raw_inactive_sum'), null);
      assert.equal(query.raw('raw_inactive_a', { includeInactive: true })?.visibility, 'inactive');
      assert.equal(query.raw('raw_inactive_tc', { includeInactive: true })?.visibility, 'inactive');
      assert.equal(query.raw('raw_inactive_sum', { includeInactive: true })?.visibility, 'inactive');

      assert.equal(query.raw('raw_hidden_a'), null);
      assert.equal(query.raw('raw_hidden_a', { includeInactive: true }), null);
      assert.equal(query.raw('raw_hidden_tc', { includeInactive: true }), null);
      assert.equal(query.raw('raw_hidden_sum', { includeInactive: true }), null);

      // Unknown ID returns null
      assert.equal(query.raw('nonexistent_anything_id'), null);

      // Local non-USF session falls back to providerRegistry.raw()
      const localRaw = query.raw('live_loc_u1');
      assert.ok(localRaw);
      assert.match(localRaw.text, /live_local_disk_fallback_content/);
    } finally {
      reader.close();
    }
  } finally {
    close();
  }
});

class BufferSqliteDatabase {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
  }
  get inTransaction() {
    return this.db.isTransaction;
  }
  pragma(statement) {
    this.db.exec(`PRAGMA ${statement}`);
  }
  exec(sql) {
    return this.db.exec(sql);
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    const wrapRow = (row) => {
      if (!row || typeof row !== 'object') return row;
      const copy = { ...row };
      if (copy.payload instanceof Uint8Array && !Buffer.isBuffer(copy.payload)) {
        copy.payload = Buffer.from(copy.payload.buffer, copy.payload.byteOffset, copy.payload.byteLength);
      }
      return copy;
    };
    return {
      run: (...args) => stmt.run(...args),
      get: (...args) => wrapRow(stmt.get(...args)),
      all: (...args) => stmt.all(...args).map(wrapRow),
    };
  }
  close() {
    return this.db.close();
  }
}

test('review regressions: retractUsfSession machineId safety, secondary collision scoping, storeTurns=false replace/cleanup, project_path Windows/cwd-less safety, inherited run state, envelope validation, and Desktop preserveDbPath', () => {
  const { dir, dbPath, writeDb, openReader, close } = openTestPair('persist-usf-review-');
  try {
    // 1. Critical #1 & #2a: local USF session with machine_id = NULL must NOT be overwritten by remote machine with different root turn,
    // and retractUsfSession({ sessionId, machineId: 'remote-vm' }) must NOT delete the local machine_id = NULL session!
    const localTurn = makeSimpleTurn(0, { text: 'local null-machine USF prompt' });
    const remoteTurn = makeSimpleTurn(1, { text: 'remote distinct USF prompt' });
    const locRes = persistUsf(writeDb, {
      session: { usf: USF_VERSION, id: 'shared_id', harness: { name: 'claude' }, turns: [localTurn] },
    });
    assert.equal(locRes.sessionId, 'shared_id');
    const remRes = persistUsf(writeDb, {
      origin: { machine_id: 'remote-vm' },
      session: { usf: USF_VERSION, id: 'shared_id', harness: { name: 'claude' }, turns: [remoteTurn] },
    });
    assert.equal(remRes.sessionId, 'remote-vm:shared_id');
    assert.equal(retractUsfSession(writeDb, { sessionId: 'shared_id', machineId: 'other-vm' }), false);
    assert.ok(writeDb.prepare('SELECT id FROM sessions WHERE id = ?').get('shared_id'), 'local null-machine session preserved');
    assert.equal(retractUsfSession(writeDb, { sessionId: 'shared_id', machineId: 'remote-vm' }), true);
    assert.equal(writeDb.prepare('SELECT id FROM sessions WHERE id = ?').get('remote-vm:shared_id'), undefined);
    assert.ok(writeDb.prepare('SELECT id FROM sessions WHERE id = ?').get('shared_id'), 'local null-machine session still intact');

    // 2. Critical #2b: secondary collision when machine B has both claude and codex sessions sharing rawId while machine A holds rawId
    const codexTurnB = makeSimpleTurn(2, { text: 'mac-b codex prompt' });
    const claudeTurnB = makeSimpleTurn(3, { text: 'mac-b claude prompt' });
    const b1 = persistUsf(writeDb, {
      origin: { machine_id: 'mac-b' },
      session: { usf: USF_VERSION, id: 'shared_id', harness: { name: 'codex' }, turns: [codexTurnB] },
    });
    const b2 = persistUsf(writeDb, {
      origin: { machine_id: 'mac-b' },
      session: { usf: USF_VERSION, id: 'shared_id', harness: { name: 'claude' }, turns: [claudeTurnB] },
    });
    assert.notEqual(b1.sessionId, b2.sessionId);
    assert.equal(writeDb.prepare('SELECT source FROM sessions WHERE id = ?').get(b1.sessionId).source, 'codex');
    assert.equal(writeDb.prepare('SELECT source FROM sessions WHERE id = ?').get(b2.sessionId).source, 'claude');

    // 3. Important #2: storeTurns: false replace with { ref } returns missing_turn_refs (no throw!),
    // and transitioning from storeTurns: true -> storeTurns: false cleans up stranded usf_turns BLOBs.
    const st0 = makeSimpleTurn(10, { text: 'st0' });
    const st1 = makeSimpleTurn(11, { text: 'st1' });
    const st1Alt = makeSimpleTurn(12, { text: 'st1Alt' });
    persistUsf(
      writeDb,
      { session: { usf: USF_VERSION, id: 'no_blob_replace', harness: { name: 'codex' }, turns: [st0, st1] } },
      { storeTurns: false },
    );
    const badReplace = persistUsf(
      writeDb,
      { session: { usf: USF_VERSION, id: 'no_blob_replace', harness: { name: 'codex' }, turns: [{ ref: st0.id }, st1Alt] } },
      { storeTurns: false },
    );
    assert.deepEqual(badReplace, {
      ok: false,
      reason: 'missing_turn_refs',
      sessionId: 'no_blob_replace',
      missingTurnRefs: [st0.id],
    });

    persistUsf(
      writeDb,
      { session: { usf: USF_VERSION, id: 'mode_flip', harness: { name: 'codex' }, turns: [st0] } },
      { storeTurns: true },
    );
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('mode_flip').n, 1);
    persistUsf(
      writeDb,
      { session: { usf: USF_VERSION, id: 'mode_flip', harness: { name: 'codex' }, turns: [{ ref: st0.id }, st1] } },
      { storeTurns: false },
    );
    assert.equal(writeDb.prepare('SELECT COUNT(*) AS n FROM usf_turns WHERE session_id = ?').get('mode_flip').n, 0);

    // 4. Important #3: Windows cwd & cwd-less sessions never fabricate '/quiet/zero' from slug,
    // and backfillUnresolvedSessionProjectPathsOnce / refreshSessionProjectPaths(db, set) respect usf_sessions fence.
    persistUsf(writeDb, {
      workspace: { project: 'quiet-zero', cwd: 'C:\\Users\\dev\\quiet-zero' },
      session: { usf: USF_VERSION, id: 'win_ses', harness: { name: 'codex' }, turns: [makeSimpleTurn(20)] },
    });
    assert.equal(
      writeDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('win_ses').project_path,
      'C:\\Users\\dev\\quiet-zero',
    );
    persistUsf(writeDb, {
      workspace: { project: 'quiet-zero' },
      session: { usf: USF_VERSION, id: 'cwdless_ses', harness: { name: 'codex' }, turns: [makeSimpleTurn(21)] },
    });
    assert.equal(writeDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('cwdless_ses').project_path, null);
    refreshSessionProjectPaths(writeDb, new Set(['cwdless_ses']));
    backfillUnresolvedSessionProjectPathsOnce(writeDb);
    assert.equal(writeDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('cwdless_ses').project_path, null);

    // 5. Important #4: UsfRunItem.state and UsfAssistantItem.state propagate into child run messages
    const hiddenRunItems = [
      { type: 'user', id: 'hr_u1', at: '2026-06-01T10:00:00.000Z', content: 'run hidden work' },
      {
        type: 'run',
        id: 'hr_run_1',
        state: 'hidden',
        run: {
          kind: 'agent',
          id: 'hr_sub_1',
          items: [{ type: 'assistant', id: 'hr_sub_msg', at: '2026-06-01T10:00:01.000Z', content: 'secret_hidden_subagent_token' }],
        },
      },
      {
        type: 'assistant',
        id: 'hr_inact_a',
        state: 'inactive',
        content: [
          {
            type: 'tool_call',
            id: 'hr_inact_tc',
            name: 'Task',
            input: {},
            runs: [
              {
                kind: 'agent',
                id: 'hr_inact_sub',
                items: [{ type: 'assistant', id: 'hr_inact_sub_msg', content: 'superseded_subagent_token' }],
              },
            ],
          },
        ],
      },
    ];
    const hrTurn = { id: computeUsfTurnId({ items: hiddenRunItems }, 'local'), items: hiddenRunItems };
    persistUsf(writeDb, {
      session: { usf: USF_VERSION, id: 'state_prop_ses', harness: { name: 'claude' }, turns: [hrTurn] },
    });

    // 6. Important #6: envelope validation rejects invalid origin/workspace/unknown envelope keys & non-user turn ref at turns[1]
    assert.throws(
      () => persistUsf(writeDb, {
        unknownEnvelopeField: true,
        session: { usf: USF_VERSION, id: 'bad_env', harness: { name: 'codex' }, turns: [] },
      }),
      /unknown field/i,
    );
    assert.throws(
      () => persistUsf(writeDb, {
        origin: { machine_id: '' },
        session: { usf: USF_VERSION, id: 'bad_origin', harness: { name: 'codex' }, turns: [] },
      }),
      /machine_id/i,
    );
    const nonUserTurn0Items = [{ type: 'system', id: 'sys_only_0', kind: 'event', content: 'boot' }];
    const nonUserTurn0 = { id: computeUsfTurnId({ items: nonUserTurn0Items }, 'local'), items: nonUserTurn0Items };
    persistUsf(writeDb, {
      session: { usf: USF_VERSION, id: 'non_user_ref_ses', harness: { name: 'codex' }, turns: [nonUserTurn0] },
    });
    assert.throws(
      () => persistUsf(writeDb, {
        session: {
          usf: USF_VERSION,
          id: 'non_user_ref_ses',
          harness: { name: 'codex' },
          turns: [makeSimpleTurn(30), { ref: nonUserTurn0.id }],
        },
      }),
      /active user submission/i,
    );

    // 7. Important #7.3: child-key collision scoping when storedSessionId === rawSessionId resolves raw() for msg, :think, tool, and summary
    const ownerItems = [
      { type: 'user', id: 'ck_u', at: '2026-06-02T10:00:00.000Z', content: 'owner user' },
      {
        type: 'assistant',
        id: 'ck_a',
        at: '2026-06-02T10:00:01.000Z',
        content: [
          { type: 'reasoning', text: 'owner thinking' },
          { type: 'tool_call', id: 'ck_tc', name: 'Read', input: { p: 'owner' }, result: { content: 'owner out' } },
        ],
      },
      { type: 'summary', id: 'ck_sum', at: '2026-06-02T10:00:02.000Z', kind: 'compaction', content: 'owner summary' },
    ];
    persistUsf(writeDb, {
      session: {
        usf: USF_VERSION,
        id: 'ck_owner',
        harness: { name: 'claude' },
        turns: [{ id: computeUsfTurnId({ items: ownerItems }, 'local'), items: ownerItems }],
      },
    });
    const colliderItems = [
      { type: 'user', id: 'ck_u', at: '2026-06-02T11:00:00.000Z', content: 'collider_unprefixed_session_user' },
      {
        type: 'assistant',
        id: 'ck_a',
        at: '2026-06-02T11:00:01.000Z',
        content: [
          { type: 'reasoning', text: 'collider_unprefixed_session_thinking' },
          { type: 'tool_call', id: 'ck_tc', name: 'Read', input: { p: 'collider_tool_in' }, result: { content: 'collider_tool_out' } },
        ],
      },
      { type: 'summary', id: 'ck_sum', at: '2026-06-02T11:00:02.000Z', kind: 'compaction', content: 'collider_unprefixed_summary' },
    ];
    const colRes = persistUsf(writeDb, {
      session: {
        usf: USF_VERSION,
        id: 'ck_collider',
        harness: { name: 'claude' },
        turns: [{ id: computeUsfTurnId({ items: colliderItems }, 'local'), items: colliderItems }],
      },
    });
    assert.equal(colRes.sessionId, 'ck_collider');

    const reader = openReader();
    try {
      const query = createQueryApi(reader);
      assert.equal(query.search('secret_hidden_subagent_token', { includeInactive: true }).length, 0);
      assert.equal(query.search('superseded_subagent_token').length, 0);
      assert.equal(query.search('superseded_subagent_token', { includeInactive: true }).length, 1);

      assert.match(query.raw('ck_collider:ck_u').text, /collider_unprefixed_session_user/);
      assert.match(query.raw('ck_collider:ck_a:think').text, /collider_unprefixed_session_thinking/);
      assert.match(query.raw('ck_collider:ck_tc').text, /collider_tool_out/);
      assert.match(query.raw('ck_collider:ck_sum').text, /collider_unprefixed_summary/);
    } finally {
      reader.close();
    }

    // 8. Important #7.2: Exercise real Desktop app/src/main/indexer.ts buildIndex({ force: true, preserveDbPath }) with Buffer BLOBs
    const claudeDir = join(dir, 'desktop-claude');
    mkdirSync(join(claudeDir, 'projects'), { recursive: true });
    const desktopRegistry = createProviderRegistry([
      createClaudeProvider({ rootDir: claudeDir, defaultRoot: claudeDir }),
    ]);
    const nextDesktopDbPath = join(dir, 'desktop-replaced.sqlite');
    const desktopBuild = buildDesktopIndex({
      dbPath: nextDesktopDbPath,
      preserveDbPath: dbPath,
      claudeDir,
      providerRegistry: desktopRegistry,
      DatabaseImpl: BufferSqliteDatabase,
      force: true,
    });
    assert.equal(desktopBuild.complete, true);
    const verifyBufDb = new BufferSqliteDatabase(nextDesktopDbPath);
    try {
      const desktopQuery = createQueryApi(verifyBufDb);
      assert.match(desktopQuery.raw('ck_collider:ck_tc').text, /collider_tool_out/);
      assert.equal(
        verifyBufDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('win_ses').project_path,
        'C:\\Users\\dev\\quiet-zero',
      );
      assert.equal(
        verifyBufDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('cwdless_ses').project_path,
        null,
      );
    } finally {
      verifyBufDb.close();
    }

    // 9. Cross-platform item.cwd inference when workspace.cwd is omitted (Windows path on POSIX host and POSIX path on Windows host)
    const winItemTurn = makeSimpleTurn(0, { cwd: 'C:\\Users\\dev\\from-item-cwd' });
    const posixItemTurn = makeSimpleTurn(0, { cwd: '/home/dev/from-item-cwd' });
    assert.equal(
      persistUsf(writeDb, {
        workspace: { project: '-C:-Users-dev-from-item-cwd' },
        session: { usf: USF_VERSION, id: 'win_item_cwd_ses', harness: { name: 'codex' }, turns: [winItemTurn] },
      }).ok,
      true,
    );
    assert.equal(
      persistUsf(writeDb, {
        workspace: { project: '-home-dev-from-item-cwd' },
        session: { usf: USF_VERSION, id: 'posix_item_cwd_ses', harness: { name: 'codex' }, turns: [posixItemTurn] },
      }).ok,
      true,
    );
    assert.equal(
      writeDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('win_item_cwd_ses').project_path,
      'C:\\Users\\dev\\from-item-cwd',
    );
    assert.equal(
      writeDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('posix_item_cwd_ses').project_path,
      '/home/dev/from-item-cwd',
    );
  } finally {
    close();
  }
});

test('SessionStorageMode enforces strict two-way raw() and Desktop db:getMessageFullText dispatch between self-contained and external sessions', async () => {
  const { dir, writeDb, openReader, close } = openTestPair('persist-usf-storage-mode-');
  try {
    const claudeDir = join(dir, '.claude');
    const projDir = join(claudeDir, 'projects', '-work-mode');
    mkdirSync(projDir, { recursive: true });
    const decoyJsonlPath = join(projDir, 'sc_ses.jsonl');
    const externalJsonlPath = join(projDir, 'ext_ses.jsonl');

    const longSelfContainedReply = 'SELF_CONTAINED_FULL_' + 'S'.repeat(24000) + '_END';
    const longSelfContainedThink = 'SELF_CONTAINED_THINK_' + 'T'.repeat(22000) + '_END';
    const longExternalReply = 'EXTERNAL_DISK_FULL_' + 'E'.repeat(24000) + '_END';

    // Real external Claude session on disk
    writeFileSync(
      externalJsonlPath,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'ext_u1',
          parentUuid: null,
          sessionId: 'ext_ses',
          timestamp: '2026-06-10T11:00:00.000Z',
          cwd: '/work/mode',
          message: { role: 'user', content: 'external prompt' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'ext_a1',
          parentUuid: 'ext_u1',
          sessionId: 'ext_ses',
          timestamp: '2026-06-10T11:00:01.000Z',
          cwd: '/work/mode',
          message: { role: 'assistant', content: longExternalReply },
        }),
      ].join('\n') + '\n',
    );

    const claude = createClaudeProvider({ rootDir: claudeDir, defaultRoot: claudeDir });
    const registry = createProviderRegistry([claude]);

    // Index external session ext_ses via normal provider plan
    const txDb = nodeSqliteTransactionAdapter(writeDb);
    const plan = createProviderIndexPlan(writeDb, registry, { force: false });
    indexProviderPlan({
      db: writeDb,
      plan,
      runTransaction: (label, work) => runWriteTransaction(txDb, work, { label }),
      onError: (err) => {
        throw err;
      },
    });

    // Plant a decoy disk JSONL at sc_ses.jsonl to prove self-contained mode NEVER touches disk on miss.
    writeFileSync(
      decoyJsonlPath,
      JSON.stringify({
        type: 'assistant',
        uuid: 'sc_a1',
        parentUuid: null,
        sessionId: 'sc_ses',
        timestamp: '2026-06-10T10:00:01.000Z',
        message: { role: 'assistant', content: 'DECOY_DISK_FALLTHROUGH_LEAK' },
      }) + '\n',
    );

    // Persist self-contained session sc_ses (turns_stored = 1) pointing source_ref at decoyJsonlPath,
    // plus a second self-contained session sc_opencode with source='opencode' (store-backed worker source),
    // and an external-mode USF session ext_usf_ses (storeTurns: false -> turns_stored = 0).
    const scItems = [
      { type: 'user', id: 'sc_u1', at: '2026-06-10T10:00:00.000Z', content: 'hi' },
      {
        type: 'assistant',
        id: 'sc_a1',
        at: '2026-06-10T10:00:01.000Z',
        content: [
          { type: 'reasoning', text: longSelfContainedThink },
          { type: 'text', text: longSelfContainedReply },
        ],
      },
    ];
    persistUsf(
      writeDb,
      {
        origin: { machine_id: 'imported', source_ref: decoyJsonlPath },
        session: {
          usf: USF_VERSION,
          id: 'sc_ses',
          harness: { name: 'claude' },
          turns: [{ id: computeUsfTurnId({ items: scItems }, 'local'), items: scItems }],
        },
      },
      { storeTurns: true },
    );

    const ocItems = [
      { type: 'user', id: 'oc_u1', at: '2026-06-10T10:05:00.000Z', content: 'opencode imported' },
      { type: 'assistant', id: 'oc_a1', at: '2026-06-10T10:05:01.000Z', content: longSelfContainedReply },
    ];
    persistUsf(
      writeDb,
      {
        origin: { machine_id: 'imported' },
        session: {
          usf: USF_VERSION,
          id: 'sc_opencode',
          harness: { name: 'opencode' },
          turns: [{ id: computeUsfTurnId({ items: ocItems }, 'local'), items: ocItems }],
        },
      },
      { storeTurns: true },
    );

    const extUsfItems = [{ type: 'user', id: 'eu_1', at: '2026-06-10T10:06:00.000Z', content: 'meta only' }];
    persistUsf(
      writeDb,
      {
        session: {
          usf: USF_VERSION,
          id: 'ext_usf_ses',
          harness: { name: 'claude' },
          turns: [{ id: computeUsfTurnId({ items: extUsfItems }, 'local'), items: extUsfItems }],
        },
      },
      { storeTurns: false },
    );

    // 1. Verify getSessionStorageMode classification
    assert.equal(getSessionStorageMode(writeDb, 'sc_ses'), 'self-contained');
    assert.equal(getSessionStorageMode(writeDb, 'sc_opencode'), 'self-contained');
    assert.equal(getSessionStorageMode(writeDb, 'ext_ses'), 'external');
    assert.equal(getSessionStorageMode(writeDb, 'ext_usf_ses'), 'external');
    assert.equal(getSessionStorageMode(writeDb, 'nonexistent'), 'external');

    // 2. Desktop db:getMessageFullText returns full >10k text for self-contained sessions without worker/disk,
    //    and dispatches external sessions to providerRegistry.raw().
    const ipcHandlers = new Map();
    let workerCalled = false;
    registerSessionQueryHandlers({
      ipcMain: {
        handle(channel, handler) {
          ipcHandlers.set(channel, handler);
        },
      },
      getDb: () => writeDb,
      getRuntimePaths: () => ({ providerRegistry: registry, providerRoots: {} }),
      getIndexerWorker: () => {
        workerCalled = true;
        throw new Error('Desktop worker must not be invoked for self-contained sessions');
      },
      runAppDbWrite: () => true,
    });
    const getFullText = ipcHandlers.get('db:getMessageFullText');
    assert.equal(typeof getFullText, 'function');

    assert.equal(await getFullText(null, 'sc_a1'), longSelfContainedReply);
    assert.equal(await getFullText(null, 'sc_a1:think'), longSelfContainedThink);
    assert.equal(await getFullText(null, 'oc_a1'), longSelfContainedReply);
    assert.equal(workerCalled, false, 'store-backed worker skipped for self-contained imported opencode session');
    assert.equal(await getFullText(null, 'ext_a1'), longExternalReply);

    // 3. Delete sc_ses turn BLOB to simulate an in-DB miss while keeping turns_stored = 1:
    //    CLI query.raw() MUST return null and MUST NOT fall through to decoyJsonlPath on disk!
    writeDb.prepare('DELETE FROM usf_turns WHERE session_id = ?').run('sc_ses');
    const reader = openReader();
    try {
      const query = createQueryApi(reader, { providerRegistry: registry });
      assert.equal(query.raw('sc_a1'), null, 'self-contained session must never fall through to disk raw()');
      assert.match(query.raw('ext_a1', { limit: 50000 }).text, /EXTERNAL_DISK_FULL_/);
    } finally {
      reader.close();
    }
  } finally {
    close();
  }
});

test('persistUsf COALESCE preserves subagent/workflow metadata, reconstructs UsfOrigin.parent links with collision scoping, exports standalone child provenance, and exposes Topology B subagents in query and Desktop IPC', () => {
  const { dir, dbPath, writeDb, openReader, close } = openTestPair('persist-usf-parent-prov-');
  try {
    const childTaskItems = [
      { type: 'system', id: 'ct_1', at: '2026-06-20T10:00:01.000Z', kind: 'task', content: 'Inspect persistence layer' },
      {
        type: 'assistant',
        id: 'ca_1',
        at: '2026-06-20T10:00:03.000Z',
        model: 'claude-sonnet-4-6',
        usage: { input: 150, output: 50 },
        content: [
          {
            type: 'tool_call',
            id: 'ctc_read_1',
            name: 'read',
            input: { path: 'src/persist-usf.ts' },
            file: 'src/persist-usf.ts',
            result: { at: '2026-06-20T10:00:03.500Z', content: 'export function persistUsf() {}' },
          },
          { type: 'text', text: 'Persistence layer checked.' },
        ],
      },
    ];
    const childTurn = { id: computeUsfTurnId({ items: childTaskItems }, 'local'), items: childTaskItems };

    // 1. Strict validation of malformed envelope.origin.parent
    for (const badParent of [
      null,
      'parent-id',
      {},
      { session_id: '' },
      { tool_call_id: 'tc-only' },
      { session_id: 'p1', tool_call_id: '' },
      { session_id: 'p1', unknown_key: 'x' },
    ]) {
      assert.throws(
        () => persistUsf(writeDb, {
          origin: { machine_id: 'local', parent: badParent },
          session: { usf: USF_VERSION, id: 'bad_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childTurn] },
        }),
        /origin\.parent/i,
      );
    }

    // 2. COALESCE preservation on upsertSub and upsertWf: partial/unlinked updates must not overwrite existing non-null columns
    const richSubItems = [
      { type: 'user', id: 'co_u1', at: '2026-06-20T09:00:00.000Z', content: 'start' },
      {
        type: 'assistant',
        id: 'co_a1',
        at: '2026-06-20T09:00:01.000Z',
        content: [
          {
            type: 'tool_call',
            id: 'co_tc_sub',
            name: 'Task',
            input: {},
            runs: [
              {
                kind: 'agent',
                id: 'co_sub_1',
                name: 'explore',
                description: 'Rich subagent',
                duration_ms: 1200,
                tokens: 340,
                items: [{ type: 'assistant', id: 'co_sub_m1', content: 'step 1' }],
              },
              {
                kind: 'workflow',
                id: 'co_wf_1',
                name: 'audit-flow',
                task_id: 'wf_task_1',
                script: 'run()',
                result: { ok: true },
                status: 'completed',
                duration_ms: 2400,
                tokens: 500,
                agents: [],
              },
            ],
          },
        ],
      },
    ];
    const coTurn0 = { id: computeUsfTurnId({ items: richSubItems }, 'local'), items: richSubItems };
    const sparseFollowUpItems = [
      { type: 'user', id: 'co_u2', at: '2026-06-20T09:01:00.000Z', content: 'continue' },
      {
        type: 'run',
        id: 'co_run_item_2',
        run: {
          kind: 'agent',
          id: 'co_sub_1',
          items: [{ type: 'assistant', id: 'co_sub_m2', content: 'step 2' }],
        },
      },
      {
        type: 'run',
        id: 'co_wf_item_2',
        run: {
          kind: 'workflow',
          id: 'co_wf_1',
          agents: [],
        },
      },
    ];
    const coTurn1 = { id: computeUsfTurnId({ items: sparseFollowUpItems }, 'local'), items: sparseFollowUpItems };
    persistUsf(writeDb, {
      session: { usf: USF_VERSION, id: 'co_ses', harness: { name: 'claude' }, turns: [coTurn0] },
    });
    persistUsf(writeDb, {
      session: { usf: USF_VERSION, id: 'co_ses', harness: { name: 'claude' }, turns: [{ ref: coTurn0.id }, coTurn1] },
    });
    const keptSub = writeDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('co_sub_1');
    assert.equal(keptSub.parent_tool_use_id, 'co_tc_sub');
    assert.equal(keptSub.agent_type, 'explore');
    assert.equal(keptSub.description, 'Rich subagent');
    assert.equal(keptSub.duration_ms, 1200);
    assert.equal(keptSub.total_tokens, 340);
    const keptWf = writeDb.prepare('SELECT * FROM workflows WHERE run_id = ?').get('co_wf_1');
    assert.equal(keptWf.parent_tool_use_id, 'co_tc_sub', 'workflows COALESCE preserves parent_tool_use_id');
    assert.equal(keptWf.workflow_name, null, 'ADR-0001: workflows retain whole-row replacement on mutable columns');
    assert.equal(keptWf.duration_ms, null);

    // 3. Import standalone child BEFORE parent via real `obelisk trace import` CLI -> reconstructs subagents row & round-trips origin.parent
    const standaloneChildTrace = serializeTrace([
      {
        origin: {
          machine_id: 'm_serve01',
          machine_name: 'Remote Worker',
          source_ref: '/srv/opencode.db#ses:imp_child',
          parent: { session_id: 'imp_parent', tool_call_id: 'imp_tc_1' },
        },
        workspace: { project: 'quiet-zero', cwd: '/srv/quiet-zero' },
        session: {
          usf: USF_VERSION,
          id: 'imp_child',
          harness: { name: 'opencode', version: '2.0.32' },
          title: 'Inspect Persistence',
          started_by: 'agent',
          turns: [childTurn],
        },
      },
    ], { format: 'usf', profile: 'local' });
    const childTraceFile = join(dir, 'standalone-child.usf.json');
    writeFileSync(childTraceFile, standaloneChildTrace);

    writeDb.close();
    const impCli = runCli(['trace', 'import', childTraceFile], {
      home: dir,
      env: { OBELISK_HOME: dir },
    });
    assert.equal(impCli.status, 0, `trace import failed: ${impCli.stderr}`);
    assert.deepEqual(JSON.parse(String(impCli.stdout)).importedSessions, ['imp_child']);

    const expCliLocal = runCli(
      ['trace', 'export', '--session-id', 'imp_child', '--format', 'usf', '--profile', 'local'],
      { home: dir, env: { OBELISK_HOME: dir } },
    );
    assert.equal(expCliLocal.status, 0, `trace export local failed: ${expCliLocal.stderr}`);
    assert.deepEqual(JSON.parse(String(expCliLocal.stdout)).origin?.parent, {
      session_id: 'imp_parent',
      tool_call_id: 'imp_tc_1',
    });

    const expCliPub = runCli(
      ['trace', 'export', '--session-id', 'imp_child', '--format', 'usf', '--profile', 'published'],
      { home: dir, env: { OBELISK_HOME: dir } },
    );
    assert.equal(expCliPub.status, 0, `trace export published failed: ${expCliPub.stderr}`);
    assert.equal(String(expCliPub.stdout).includes('imp_parent'), false);
    assert.equal(String(expCliPub.stdout).includes('imp_tc_1'), false);

    const checkDb = new DatabaseSync(dbPath);
    configureConnection(checkDb, { busyTimeoutMs: 250 });
    try {
      const subRowBeforeParent = checkDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('imp_child');
      assert.ok(subRowBeforeParent, 'importing standalone child with origin.parent must reconstruct subagents row');
      assert.equal(subRowBeforeParent.session_id, 'imp_parent');
      assert.equal(subRowBeforeParent.parent_tool_use_id, 'imp_tc_1');

      // Re-exporting standalone child before parent is imported preserves origin.parent losslessly (including under non-null machine_id m_serve01)
      const [reExportedBeforeParent] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['imp_child'] }),
      );
      assert.deepEqual(reExportedBeforeParent.origin?.parent, {
        session_id: 'imp_parent',
        tool_call_id: 'imp_tc_1',
      });

      // Now persist parent session from same machine m_serve01 with tool call imp_tc_1 -> stitches imp_child into imp_tc_1.runs[]
      const parentItems = [
        { type: 'user', id: 'pu_1', at: '2026-06-20T10:00:00.000Z', content: 'Audit persistence' },
        {
          type: 'assistant',
          id: 'pa_1',
          at: '2026-06-20T10:00:00.500Z',
          content: [
            {
              type: 'tool_call',
              id: 'imp_tc_1',
              name: 'task',
              input: { description: 'Inspect Persistence' },
              result: { at: '2026-06-20T10:00:04.000Z', content: 'done' },
            },
          ],
        },
      ];
      const parentTurn = { id: computeUsfTurnId({ items: parentItems }, 'local'), items: parentItems };
      persistUsf(checkDb, {
        origin: { machine_id: 'm_serve01', machine_name: 'Remote Worker', source_ref: '/srv/opencode.db#ses:imp_parent' },
        workspace: { project: 'quiet-zero', cwd: '/srv/quiet-zero' },
        session: {
          usf: USF_VERSION,
          id: 'imp_parent',
          harness: { name: 'opencode', version: '2.0.32' },
          title: 'Parent Audit',
          turns: [parentTurn],
        },
      });

      const [exportedParent] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['imp_parent'] }),
      );
      const stitchedRuns = exportedParent.session.turns[0].items[1].content[0].runs;
      assert.equal(stitchedRuns?.length, 1);
      assert.equal(stitchedRuns[0].id, 'imp_child');
      assert.equal(stitchedRuns[0].items.length, 2);

      // Standalone child export still carries verified origin.parent under non-null machine_id m_serve01
      const [exportedChildWithParent] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['imp_child'] }),
      );
      assert.deepEqual(exportedChildWithParent.origin?.parent, {
        session_id: 'imp_parent',
        tool_call_id: 'imp_tc_1',
      });

      // 4. Topology B visibility in query API and Desktop IPC (self-contained child has messages.agent_id IS NULL)
      const reader = openReader();
      try {
        const query = createQueryApi(reader);
        const subs = query.subagents('imp_parent');
        assert.equal(subs.length, 1);
        assert.equal(subs[0].agent_id, 'imp_child');
        assert.equal(subs[0].messageCount, 2, 'subagents() must count standalone Topology B child messages');
        assert.equal(subs[0].total_tokens, 200, 'subagents() must derive 150+50 tokens for Topology B child');
        assert.equal(
          query.subagents({ sessionId: 'imp_parent', after: '2026-06-20T10:00:00.000Z', before: '2026-06-20T10:00:05.000Z' }).length,
          1,
          'subagents() time window filters must see Topology B child timestamps',
        );
        const viaParentAgentFilter = query.messages({ sessionId: 'imp_parent', agentId: 'imp_child', includeMeta: true });
        assert.equal(viaParentAgentFilter.messages.length, 2, 'messages({ sessionId: parent, agentId: child }) must return Topology B child messages');
        const viaSelfAgentFilter = query.messages({ sessionId: 'imp_child', agentId: 'imp_child', includeMeta: true });
        assert.equal(viaSelfAgentFilter.messages.length, 2, 'messages({ sessionId: child, agentId: child }) must also work in self-contained mode');
        const ctx = query.context('ca_1');
        assert.ok(ctx?.subagent, 'context(childMsgUuid) must attach cross-session subagent row');
        assert.equal(ctx.subagent.session_id, 'imp_parent');
        assert.equal(ctx.subagent.total_tokens, 200);
      } finally {
        reader.close();
      }

      const ipcHandlers = new Map();
      registerSessionQueryHandlers({
        ipcMain: { handle(ch, fn) { ipcHandlers.set(ch, fn); } },
        getDb: () => checkDb,
        getRuntimePaths: () => ({ providerRegistry: createProviderRegistry([]), providerRoots: {} }),
        getIndexerWorker: () => null,
        runAppDbWrite: () => true,
      });
      assert.equal(ipcHandlers.get('db:getSubagentMessages')(null, 'imp_child').length, 2);
      assert.equal(ipcHandlers.get('db:getSubagentToolCalls')(null, 'imp_child').length, 1);
      assert.equal(ipcHandlers.get('db:getSubagentToolResults')(null, 'imp_child').length, 1);

      // 5. Collision scoping: importing another machine's (imp_parent, imp_child) links mac-b:imp_child -> mac-b:imp_parent
      const childBItems = [
        { type: 'system', id: 'ct_1', at: '2026-06-21T10:00:01.000Z', kind: 'task', content: 'Distinct machine B child task' },
        { type: 'assistant', id: 'ca_1', at: '2026-06-21T10:00:02.000Z', content: 'Distinct machine B child answer' },
      ];
      const childBTurn = { id: computeUsfTurnId({ items: childBItems }, 'local'), items: childBItems };
      const parentBItems = [
        { type: 'user', id: 'pu_1', at: '2026-06-21T10:00:00.000Z', content: 'Distinct machine B parent prompt' },
        {
          type: 'assistant',
          id: 'pa_1',
          at: '2026-06-21T10:00:00.500Z',
          content: [{ type: 'tool_call', id: 'imp_tc_1', name: 'task', input: {} }],
        },
      ];
      const parentBTurn = { id: computeUsfTurnId({ items: parentBItems }, 'local'), items: parentBItems };
      // Child arrives BEFORE parent on colliding IDs!
      const bChildRes = persistUsf(checkDb, {
        origin: { machine_id: 'mac-b', parent: { session_id: 'imp_parent', tool_call_id: 'imp_tc_1' } },
        session: { usf: USF_VERSION, id: 'imp_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childBTurn] },
      });
      const bParentRes = persistUsf(checkDb, {
        origin: { machine_id: 'mac-b' },
        session: { usf: USF_VERSION, id: 'imp_parent', harness: { name: 'opencode' }, turns: [parentBTurn] },
      });
      assert.equal(bChildRes.sessionId, 'mac-b:imp_child');
      assert.equal(bParentRes.sessionId, 'mac-b:imp_parent');
      const bSubRow = checkDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('mac-b:imp_child');
      assert.equal(bSubRow.session_id, 'mac-b:imp_parent');
      assert.equal(bSubRow.parent_tool_use_id, 'mac-b:imp_parent:imp_tc_1');

      // Collision-scoped export stitches mac-b:imp_child into mac-b:imp_parent tool_call.runs[] AND round-trips cleanly into a fresh DB
      const [expColParent, expColChild] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['mac-b:imp_parent', 'mac-b:imp_child'] }),
      );
      const colRuns = expColParent.session.turns[0].items[1].content[0].runs;
      assert.equal(colRuns?.length, 1, 'collision-scoped parent export must stitch child into tool_call.runs[]');
      assert.equal(colRuns[0].id, 'mac-b:imp_child');
      assert.deepEqual(expColChild.origin?.parent, {
        session_id: 'mac-b:imp_parent',
        tool_call_id: 'imp_tc_1',
      }, 'collision-scoped standalone child export must emit the parent turn tool_call.id');

      // Importing BOTH stitched parent envelope AND standalone child envelope into a fresh DB must not double-count Topology B rows
      const freshPair = openTestPair('persist-usf-both-imported-');
      try {
        persistUsf(freshPair.writeDb, expColParent);
        persistUsf(freshPair.writeDb, expColChild);
        const freshIpc = new Map();
        registerSessionQueryHandlers({
          ipcMain: { handle(ch, fn) { freshIpc.set(ch, fn); } },
          getDb: () => freshPair.writeDb,
          getRuntimePaths: () => ({ providerRegistry: createProviderRegistry([]), providerRoots: {} }),
          getIndexerWorker: () => null,
          runAppDbWrite: () => true,
        });
        assert.equal(freshIpc.get('db:getSubagentMessages')(null, 'mac-b:imp_child').length, 2, 'must not duplicate inline + standalone subagent messages');
        const freshReader = freshPair.openReader();
        try {
          const fq = createQueryApi(freshReader);
          assert.equal(fq.subagents('mac-b:imp_parent')[0].messageCount, 2, 'subagents() messageCount must not double-count');
          assert.equal(fq.messages({ sessionId: 'mac-b:imp_parent', agentId: 'mac-b:imp_child', includeMeta: true }).messages.length, 2);
          assert.equal(fq.messages({ sessionId: 'mac-b:imp_child', agentId: 'mac-b:imp_child', includeMeta: true }).messages.length, 2);
        } finally {
          freshReader.close();
        }
      } finally {
        freshPair.close();
      }

      // Asymmetric collision: only child ID collides while unique parent arrives AFTER child -> must link to unprefixed unique-parent-c
      const cSharedRes = persistUsf(checkDb, {
        origin: { machine_id: 'mac-c', parent: { session_id: 'unique_parent_c', tool_call_id: 'imp_tc_1' } },
        session: { usf: USF_VERSION, id: 'imp_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childBTurn] },
      });
      const cUniqueParentRes = persistUsf(checkDb, {
        origin: { machine_id: 'mac-c' },
        session: { usf: USF_VERSION, id: 'unique_parent_c', harness: { name: 'opencode' }, turns: [parentBTurn] },
      });
      assert.equal(cSharedRes.sessionId, 'mac-c:imp_child');
      assert.equal(cUniqueParentRes.sessionId, 'unique_parent_c');
      assert.equal(
        checkDb.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get('mac-c:imp_child').session_id,
        'unique_parent_c',
        'colliding child arriving before non-colliding parent must link to unprefixed parent ID',
      );

      // Re-importing standalone child with origin.parent omitting tool_call_id clears stale parent_tool_use_id
      persistUsf(checkDb, {
        origin: { machine_id: 'm_serve01', parent: { session_id: 'imp_parent' } },
        session: { usf: USF_VERSION, id: 'imp_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childTurn] },
      });
      assert.equal(
        checkDb.prepare('SELECT parent_tool_use_id FROM subagents WHERE agent_id = ?').get('imp_child').parent_tool_use_id,
        null,
        'explicit origin.parent without tool_call_id clears previous parent_tool_use_id',
      );

      // 6. Guards: non-agent fork, self-parenting, wrong-session tool_call_id, and cross-machine/source parent mismatch
      const userForkTurn = makeSimpleTurn(91, { text: 'user fork session' });
      persistUsf(checkDb, {
        origin: { machine_id: 'local', parent: { session_id: 'imp_parent' } },
        session: { usf: USF_VERSION, id: 'fork_non_agent', harness: { name: 'opencode' }, turns: [userForkTurn] },
      });
      assert.equal(checkDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('fork_non_agent'), undefined);

      persistUsf(checkDb, {
        origin: { machine_id: 'local', parent: { session_id: 'self_parent_child' } },
        session: { usf: USF_VERSION, id: 'self_parent_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childTurn] },
      });
      assert.equal(checkDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('self_parent_child'), undefined);

      // Point parent_tool_use_id at a tool call owned by co_ses (different session) -> export keeps parent.session_id but omits tool_call_id
      persistUsf(checkDb, {
        origin: { machine_id: 'm_serve01', parent: { session_id: 'imp_parent', tool_call_id: 'co_tc_sub' } },
        session: { usf: USF_VERSION, id: 'wrong_tc_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childTurn] },
      });
      const [wrongTcExport] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['wrong_tc_child'] }),
      );
      assert.deepEqual(wrongTcExport.origin?.parent, { session_id: 'imp_parent' });
      assert.equal(Object.hasOwn(wrongTcExport.origin.parent, 'tool_call_id'), false);

      // Cross-source mismatch in subagents table (claude parent vs opencode child) -> export omits origin.parent
      persistUsf(checkDb, {
        origin: { machine_id: 'local' },
        session: { usf: USF_VERSION, id: 'mismatch_child', harness: { name: 'opencode' }, started_by: 'agent', turns: [childTurn] },
      });
      checkDb.prepare('INSERT INTO subagents (agent_id, session_id) VALUES (?, ?)').run('mismatch_child', 'co_ses');
      const [mismatchExport] = exportIndexedSessionsAsUsf(
        checkDb,
        selectIndexedSessions(checkDb, { sessionIds: ['mismatch_child'] }),
      );
      assert.equal(mismatchExport.origin?.parent, undefined);
    } finally {
      checkDb.close();
    }
    void dir;
  } finally {
    try { close(); } catch { /* writeDb already closed before importExternalTraceIntoDb */ }
  }
});

test('persistUsf scopes remote-machine @ origin.parent, handles literal :/ @ tool IDs, and cleans stale child-origin links (#463)', () => {
  const dir = makeTempDir('obelisk-463-persist-');
  const dbPath = join(dir, 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  const machineA = `m_${'a'.repeat(32)}`;
  const machineB = `m_${'b'.repeat(32)}`;

  const makeToolTurn = (userId, asstId, tcId, at, runs) => {
    const draft = {
      items: [
        { type: 'user', id: userId, at, content: 'go' },
        {
          type: 'assistant',
          id: asstId,
          parent: userId,
          at,
          content: [{ type: 'tool_call', id: tcId, name: 'task', input: {}, ...(runs ? { runs } : {}) }],
        },
      ],
    };
    return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
  };
  const makeChildTurn = (idPrefix, at) => {
    const draft = {
      items: [
        { type: 'assistant', id: `${idPrefix}-a`, at, content: 'done' },
      ],
    };
    return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
  };

  try {
    installSchema(db);
    configureConnection(db);

    // 1. Remote-machine parent-first (prefixed colliding tool_call_id)
    const pTurnA = makeToolTurn('pa-u', 'pa-a', 'shared_tc', '2026-12-27T01:00:00.000Z');
    const cTurnA = makeChildTurn('ca', '2026-12-27T01:01:00.000Z');
    const pTurnB = makeToolTurn('pb-u', 'pb-a', 'shared_tc', '2026-12-27T01:00:00.000Z');
    const cTurnB = makeChildTurn('cb', '2026-12-27T01:01:00.000Z');

    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'ses_p', harness: { name: 'opencode' }, turns: [pTurnA] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    persistUsf(db, {
      origin: { machine_id: machineB },
      session: { usf: USF_VERSION, id: 'ses_p', harness: { name: 'opencode' }, turns: [pTurnB] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });

    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'ses_p', tool_call_id: 'shared_tc' } },
      session: { usf: USF_VERSION, id: 'ses_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [cTurnA] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.deepEqual(
      { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`${machineA}@ses_c`) },
      { session_id: `${machineA}@ses_p`, parent_tool_use_id: `${machineA}@ses_p:shared_tc` },
    );

    // 2. Remote-machine child-first (colliding tool call healed on parent arrival)
    persistUsf(db, {
      origin: { machine_id: machineB, parent: { session_id: 'ses_p2', tool_call_id: 'shared_tc' } },
      session: { usf: USF_VERSION, id: 'ses_c2', harness: { name: 'opencode' }, started_by: 'agent', turns: [cTurnB] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.deepEqual(
      { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`${machineB}@ses_c2`) },
      { session_id: `${machineB}@ses_p2`, parent_tool_use_id: 'shared_tc' },
    );
    persistUsf(db, {
      origin: { machine_id: machineB },
      session: { usf: USF_VERSION, id: 'ses_p2', harness: { name: 'opencode' }, turns: [pTurnB] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.deepEqual(
      { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`${machineB}@ses_c2`) },
      { session_id: `${machineB}@ses_p2`, parent_tool_use_id: `${machineB}@ses_p2:shared_tc` },
    );

    // 3. Cross-tenant foreign prefix m_B@parent refused for m_A
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: `${machineB}@ses_p` } },
      session: { usf: USF_VERSION, id: 'ses_cross', harness: { name: 'opencode' }, started_by: 'agent', turns: [cTurnA] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.equal(
      db.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(`${machineA}@ses_cross`),
      undefined,
    );

    // 4. Literal ':' and '@' in tool_call_id survive without blind prefix stripping
    const literalTc = 'lit_p:task@42';
    const litChildTurn = makeChildTurn('lc', '2026-12-27T02:01:00.000Z');
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'lit_p', tool_call_id: literalTc } },
      session: { usf: USF_VERSION, id: 'lit_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [litChildTurn] },
    }, { storeTurns: true });
    const [litStandaloneExport] = exportIndexedSessionsAsUsf(
      db,
      selectIndexedSessions(db, { sessionIds: ['lit_c'] }),
    );
    assert.deepEqual(litStandaloneExport.origin?.parent, { session_id: 'lit_p', tool_call_id: literalTc });

    persistUsf(db, {
      origin: { machine_id: machineA },
      session: {
        usf: USF_VERSION,
        id: 'lit_p',
        harness: { name: 'opencode' },
        turns: [makeToolTurn('lp-u', 'lp-a', literalTc, '2026-12-27T02:00:00.000Z')],
      },
    }, { storeTurns: true });
    const [litLinkedExport] = exportIndexedSessionsAsUsf(
      db,
      selectIndexedSessions(db, { sessionIds: ['lit_c'] }),
    );
    assert.deepEqual(litLinkedExport.origin?.parent, { session_id: 'lit_p', tool_call_id: literalTc });

    // 5. Re-importing child without origin.parent clears stale child-origin link
    //    (both missing parent and existing parent without declaration)
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'ses_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [cTurnA] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.equal(
      db.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(`${machineA}@ses_c`),
      undefined,
    );

    const orphanTurn = makeChildTurn('orph', '2026-12-27T03:00:00.000Z');
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'missing_p' } },
      session: { usf: USF_VERSION, id: 'orph_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [orphanTurn] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.ok(db.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(`${machineA}@orph_c`));
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'orph_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [orphanTurn] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.equal(db.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(`${machineA}@orph_c`), undefined);

    // 6. Parent-declared empty-items agent run MUST survive child re-import without origin.parent
    const declChildTurn = makeChildTurn('dc', '2026-12-27T04:01:00.000Z');
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: {
        usf: USF_VERSION,
        id: 'decl_p',
        harness: { name: 'opencode' },
        turns: [makeToolTurn('dp-u', 'dp-a', 'dp-tc', '2026-12-27T04:00:00.000Z', [
          { kind: 'agent', id: 'decl_c', name: 'explore', items: [] },
        ])],
      },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'decl_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [declChildTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'decl_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [declChildTurn] },
    }, { storeTurns: true });
    assert.equal(
      db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get('decl_c')?.session_id,
      'decl_p',
    );

    // 7. Uncollided child must NOT link to server-local 'imported' archived parent or wrong-source parent (#463 R1 #1)
    const archParentTurn = makeToolTurn('ap-u', 'ap-a', 'ap-tc', '2026-12-27T05:00:00.000Z');
    const archChildTurn = makeChildTurn('ac', '2026-12-27T05:01:00.000Z');
    persistUsf(db, {
      origin: { machine_id: 'imported' },
      session: { usf: USF_VERSION, id: `${machineA}@arch_p`, harness: { name: 'opencode' }, turns: [archParentTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'arch_p', tool_call_id: 'ap-tc' } },
      session: { usf: USF_VERSION, id: 'arch_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [archChildTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    assert.equal(db.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('arch_c'), undefined);

    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'wrong_src_p', harness: { name: 'codex' }, turns: [archParentTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'wrong_src_p' } },
      session: { usf: USF_VERSION, id: 'wrong_src_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [archChildTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    assert.notEqual(
      db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get('wrong_src_c')?.session_id,
      'wrong_src_p',
    );

    // 8. Scoped remote-sync parent arrival heals detached pending_origin_parent in index_state,
    //    and re-importing the detached child without origin.parent clears its index_state record (#463 R4)
    const detTurn = makeChildTurn('det', '2026-12-27T06:00:00.000Z');
    persistUsf(db, {
      origin: { machine_id: 'imported' },
      session: { usf: USF_VERSION, id: `${machineA}@scoped_det_p`, harness: { name: 'opencode' }, turns: [archParentTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'scoped_det_p', tool_call_id: 'det-tc' } },
      session: { usf: USF_VERSION, id: 'det_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [detTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    assert.ok(db.prepare("SELECT cursor FROM index_state WHERE jsonl_path = ?").get('__pending_origin_parent__:det_c'));
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'det_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [detTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    assert.equal(db.prepare("SELECT cursor FROM index_state WHERE jsonl_path = ?").get('__pending_origin_parent__:det_c'), undefined);

    // Scoped parent arrival heals detached index_state record with tool_call_id resolved
    persistUsf(db, {
      origin: { machine_id: 'imported' },
      session: { usf: USF_VERSION, id: `${machineA}@scoped_heal_p`, harness: { name: 'codex' }, turns: [archParentTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'scoped_heal_p', tool_call_id: 'sh-tc' } },
      session: { usf: USF_VERSION, id: 'sh_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [detTurn] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.ok(db.prepare("SELECT cursor FROM index_state WHERE jsonl_path = ?").get(`__pending_origin_parent__:${machineA}@sh_c`));
    db.prepare('DELETE FROM sessions WHERE id = ?').run(`${machineA}@scoped_heal_p`);
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'scoped_heal_p', harness: { name: 'opencode' }, turns: [makeToolTurn('sh-u', 'sh-a', 'sh-tc', '2026-12-27T06:01:00.000Z')] },
    }, { storeTurns: true, scopeSessionId: 'remote-machine' });
    assert.equal(
      db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get(`${machineA}@sh_c`)?.session_id,
      `${machineA}@scoped_heal_p`,
    );
    assert.ok(
      db.prepare('SELECT parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`${machineA}@sh_c`)?.parent_tool_use_id?.endsWith('sh-tc'),
    );
    assert.equal(db.prepare("SELECT cursor FROM index_state WHERE jsonl_path = ?").get(`__pending_origin_parent__:${machineA}@sh_c`), undefined);

    // 9. Full rebuild (prepareRetainedSnapshot) preserves detached __pending_origin_parent__ for retained children
    //    and drops records for unretained/deleted children (#463 R5)
    const rbTurn = makeChildTurn('rb', '2026-12-27T07:00:00.000Z');
    persistUsf(db, {
      origin: { machine_id: 'imported' },
      session: { usf: USF_VERSION, id: `${machineA}@rb:pending:parent`, harness: { name: 'opencode' }, turns: [archParentTurn] },
    }, { storeTurns: true });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'rb:pending:parent', tool_call_id: 'tc:rb' } },
      session: { usf: USF_VERSION, id: 'rb_kept_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [rbTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    persistUsf(db, {
      origin: { machine_id: machineA, parent: { session_id: 'rb:pending:parent', tool_call_id: 'tc:drop' } },
      session: { usf: USF_VERSION, id: 'rb_drop_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [rbTurn] },
    }, { storeTurns: true, scopeOriginParent: 'remote-machine' });
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__pending_origin_parent__:rb_kept_c'));
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__pending_origin_parent__:rb_drop_c'));
    const snap = prepareRetainedSnapshot(db, [
      { sessionId: 'rb_kept_c', unitKey: 'rb_kept_c', checkpoint: undefined },
    ]);
    try {
      snap.reset();
    } finally {
      snap.close();
    }
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__pending_origin_parent__:rb_kept_c'));
    assert.equal(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__pending_origin_parent__:rb_drop_c'), undefined);
    const [rbExport] = exportIndexedSessionsAsUsf(db, selectIndexedSessions(db, { sessionIds: ['rb_kept_c'] }));
    assert.deepEqual(rbExport.origin?.parent, { session_id: 'rb:pending:parent', tool_call_id: 'tc:rb' });
    persistUsf(db, {
      origin: { machine_id: machineA },
      session: { usf: USF_VERSION, id: 'rb:pending:parent', harness: { name: 'opencode' }, turns: [makeToolTurn('rbu', 'rba', 'tc:rb', '2026-12-27T07:01:00.000Z')] },
    }, { storeTurns: true });
    assert.deepEqual(
      { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get('rb_kept_c') },
      { session_id: 'rb:pending:parent', parent_tool_use_id: 'tc:rb' },
    );
    assert.equal(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path = ?').get('__pending_origin_parent__:rb_kept_c'), undefined);
  } finally {
    db.close();
  }
});
