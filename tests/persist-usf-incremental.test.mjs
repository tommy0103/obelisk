// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { installSchema } from '../packages/core/src/db.ts';
import { persist } from '../packages/core/src/persist.ts';
import { getSessionStorageMode, persistUsf } from '../packages/core/src/persist-usf.ts';
import { createProviderIndexPlan, indexProviderPlan } from '../packages/core/src/provider-indexing.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { configureConnection, nodeSqliteTransactionAdapter, runWriteTransaction } from '../packages/core/src/tx.ts';
import { USF_VERSION } from '../packages/core/src/usf.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-codec.ts';
import { makeTempDir } from './temp-dirs.mjs';

function openTrackedDb(prefix) {
  const dir = makeTempDir(prefix);
  const dbPath = join(dir, 'obelisk.sqlite');
  const rawDb = new DatabaseSync(dbPath);
  configureConnection(rawDb, { busyTimeoutMs: 250 });
  installSchema(rawDb);

  const stats = {
    usfTurnReads: [],
    sessionCwdScans: 0,
  };

  // Proxy `prepare` on a fresh handle wrapper so prepared statement executions are counted accurately.
  const trackedDb = {
    exec: (sql) => rawDb.exec(sql),
    close: () => rawDb.close(),
    get isTransaction() {
      return rawDb.isTransaction;
    },
    prepare(sql) {
      const stmt = rawDb.prepare(sql);
      const isGetUsfTurn = sql.includes('SELECT codec, min_at, max_at, payload FROM usf_turns');
      const isSessionCwds = sql.includes('SELECT cwd FROM messages');
      return {
        run: (...args) => stmt.run(...args),
        get: (...args) => {
          if (isGetUsfTurn) stats.usfTurnReads.push(String(args[1]));
          return stmt.get(...args);
        },
        all: (...args) => {
          if (isSessionCwds) stats.sessionCwdScans++;
          return stmt.all(...args);
        },
      };
    },
  };

  return { dir, dbPath, rawDb, trackedDb, stats };
}

function makeTurn(index, { subagentMessages = 0, cwd } = {}) {
  const baseMs = 1_710_000_000_000 + index * 10_000;
  const uAt = new Date(baseMs).toISOString();
  const aAt = new Date(baseMs + 1000).toISOString();

  const assistantContent = subagentMessages > 0
    ? [
        { type: 'text', text: `Delegating subagent in turn ${index}` },
        {
          type: 'tool_call',
          id: `tc_sub_${index}`,
          name: 'Agent',
          input: { task: `work ${index}` },
          result: { content: `done (${subagentMessages} steps)` },
          runs: [
            {
              kind: 'agent',
              id: `agent_${index}`,
              name: 'research',
              description: `Subagent ${index}`,
              duration_ms: subagentMessages * 500,
              tokens: subagentMessages * 200,
              items: Array.from({ length: subagentMessages }, (_, step) => ({
                type: step % 2 === 0 ? 'system' : 'assistant',
                id: `agent_${index}_m_${step}`,
                at: new Date(baseMs + 1500 + step * 100).toISOString(),
                ...(step % 2 === 0
                  ? { kind: 'task', content: `Subagent prompt ${step}` }
                  : {
                      model: 'claude-sonnet-4-6',
                      usage: { input: 100, output: 100 },
                      content: `Subagent output ${step}`,
                    }),
              })),
            },
          ],
        },
      ]
    : `Assistant response ${index}`;

  const items = [
    {
      type: 'user',
      id: `u_${index}`,
      at: uAt,
      ...(cwd ? { cwd } : {}),
      content: `User prompt ${index}`,
    },
    {
      type: 'assistant',
      id: `a_${index}`,
      at: aAt,
      model: 'claude-opus-4-6',
      usage: { input: 200 + index, output: 80 + index },
      content: assistantContent,
    },
  ];
  return {
    id: computeUsfTurnId({ items }, 'local'),
    items,
  };
}

function snapshotDetail(rawDb, sessionId) {
  const session = rawDb.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) ?? null;
  const messages = rawDb.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp, uuid').all(sessionId);
  const toolCalls = rawDb.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY id').all(sessionId);
  const toolResults = rawDb.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY tool_use_id').all(sessionId);
  const subagents = rawDb.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY agent_id').all(sessionId);
  const workflows = rawDb.prepare('SELECT * FROM workflows WHERE session_id = ? ORDER BY run_id').all(sessionId);
  const summaries = rawDb.prepare('SELECT * FROM summaries WHERE session_id = ? ORDER BY id').all(sessionId);
  return {
    session,
    detail: assembleSessionDetail({ session, messages, toolCalls, toolResults, subagents, workflows, summaries }),
    subagents,
    agentMessages: rawDb.prepare('SELECT uuid, text FROM messages WHERE session_id = ? AND agent_id IS NOT NULL ORDER BY uuid').all(sessionId),
  };
}

test('persistUsf: interior non-causal turn update (j < k) patches only turn j without decompressing suffix turns j+1..k', () => {
  const { rawDb, trackedDb, stats } = openTrackedDb('persist-usf-interior-');
  const { rawDb: refDb } = openTrackedDb('persist-usf-interior-ref-');
  try {
    const initialTurns = Array.from({ length: 20 }, (_, i) =>
      makeTurn(i, { subagentMessages: i === 3 ? 2 : 0 }),
    );
    const first = persistUsf(trackedDb, {
      workspace: { project: '-work-proj', cwd: '/work/proj', branch: 'main' },
      session: {
        usf: USF_VERSION,
        id: 'ses-20-turns',
        harness: { name: 'claude', version: '2.1.0' },
        title: 'Twenty Turn Session',
        turns: initialTurns,
      },
    });
    assert.equal(first.ok, true);
    assert.equal(first.turnsWritten, 20);

    // Background subagent in historical turn 3 finishes 4 more messages while turns 0..2 and 4..19 are unchanged refs!
    const updatedTurn3 = makeTurn(3, { subagentMessages: 6 });
    const deltaTurns = initialTurns.map((t, i) => (i === 3 ? updatedTurn3 : { ref: t.id }));

    stats.usfTurnReads.length = 0;
    stats.sessionCwdScans = 0;

    const patchRes = persistUsf(trackedDb, {
      workspace: { project: '-work-proj', cwd: '/work/proj', branch: 'main' },
      session: {
        usf: USF_VERSION,
        id: 'ses-20-turns',
        harness: { name: 'claude', version: '2.1.0' },
        title: 'Twenty Turn Session',
        turns: deltaTurns,
      },
    });
    assert.equal(patchRes.ok, true);
    assert.equal(patchRes.turnsTotal, 20);
    assert.equal(patchRes.turnsWritten, 1);
    assert.equal(patchRes.turnsReused, 19);
    assert.equal(patchRes.turnsDeleted, 1);

    // Must decode ONLY old T_3 (for dropped key diffing) and at most T_2 (for causal boundary),
    // NEVER T_0, T_1, or any suffix turn T_4..T_19!
    for (let s = 4; s < 20; s++) {
      assert.equal(
        stats.usfTurnReads.includes(initialTurns[s].id),
        false,
        `Suffix turn T_${s} must not be decompressed during non-causal interior patch`,
      );
    }
    assert.equal(stats.usfTurnReads.includes(initialTurns[0].id), false);
    assert.equal(stats.usfTurnReads.includes(initialTurns[1].id), false);
    assert.ok(stats.usfTurnReads.length <= 2, `Expected <= 2 turn reads, got ${stats.usfTurnReads.length}`);
    assert.equal(stats.sessionCwdScans, 0, 'Resolved project_path must not rescan all message cwds on interior patch');

    // Exact database equivalence against a full 20-turn fresh persistUsf
    const fullExpectedTurns = initialTurns.map((t, i) => (i === 3 ? updatedTurn3 : t));
    persistUsf(refDb, {
      workspace: { project: '-work-proj', cwd: '/work/proj', branch: 'main' },
      session: {
        usf: USF_VERSION,
        id: 'ses-20-turns',
        harness: { name: 'claude', version: '2.1.0' },
        title: 'Twenty Turn Session',
        turns: fullExpectedTurns,
      },
    });

    assert.deepEqual(snapshotDetail(rawDb, 'ses-20-turns'), snapshotDetail(refDb, 'ses-20-turns'));
  } finally {
    rawDb.close();
    refDb.close();
  }
});

test('persistUsf: relocated backup of existing local external session upgrades in-place while distinct colliding ID isolates', () => {
  const { rawDb } = openTrackedDb('persist-usf-upgrade-');
  try {
    function* localExternalGen(sessionId, firstMsgUuid, origPath) {
      yield {
        kind: 'message',
        uuid: firstMsgUuid,
        session_id: sessionId,
        type: 'user',
        parent_uuid: null,
        timestamp: '2026-07-01T10:00:00.000Z',
        role: 'user',
        text: `Prompt for ${sessionId}`,
        content_type: 'text',
        is_meta: 0,
        visibility: 'visible',
        model: null,
        is_sidechain: 0,
        agent_id: null,
        input_tokens: null,
        output_tokens: null,
        cwd: '/work/app',
        skill: null,
        source: 'claude',
      };
      yield {
        kind: 'session',
        id: sessionId,
        title: `Local ${sessionId}`,
        project: '-work-app',
        started_at: '2026-07-01T10:00:00.000Z',
        ended_at: '2026-07-01T10:00:00.000Z',
        git_branch: 'main',
        version: '2.1.0',
        message_count: 1,
        countMode: 'total',
        jsonl_path: origPath,
        source: 'claude',
      };
      return '1000:1';
    }

    persist(
      rawDb,
      { key: '/Users/dev/.claude/projects/-work-app/ses-same.jsonl', sessionId: 'ses-same' },
      localExternalGen('ses-same', 'u_same_opening', '/Users/dev/.claude/projects/-work-app/ses-same.jsonl'),
    );
    persist(
      rawDb,
      { key: '/Users/dev/.claude/projects/-work-app/ses-collide.jsonl', sessionId: 'ses-collide' },
      localExternalGen('ses-collide', 'u_local_collide', '/Users/dev/.claude/projects/-work-app/ses-collide.jsonl'),
    );

    assert.equal(getSessionStorageMode(rawDb, 'ses-same'), 'external');
    assert.equal(getSessionStorageMode(rawDb, 'ses-collide'), 'external');

    // 1. Relocated archive of `ses-same` (`source_ref` moved to `/backup/...`, `machine_id = 'imported'`, same opening message UUID) -> in-place upgrade!
    const sameItems = [
      { type: 'user', id: 'u_same_opening', at: '2026-07-01T10:00:00.000Z', content: 'Prompt for ses-same' },
      {
        type: 'assistant',
        id: 'a_same_reply',
        at: '2026-07-01T10:00:02.000Z',
        model: 'claude-sonnet-4-6',
        content: 'Full archived reply',
      },
    ];
    const upg = persistUsf(rawDb, {
      origin: { machine_id: 'imported', source_ref: '/tmp/relocated-backup/ses-same.jsonl' },
      workspace: { project: '-work-app', cwd: '/work/app', branch: 'main' },
      session: {
        usf: USF_VERSION,
        id: 'ses-same',
        harness: { name: 'claude', version: '2.1.0' },
        turns: [{ id: computeUsfTurnId({ items: sameItems }, 'local'), items: sameItems }],
      },
    });
    assert.equal(upg.ok, true);
    assert.equal(upg.sessionId, 'ses-same');
    assert.equal(getSessionStorageMode(rawDb, 'ses-same'), 'self-contained');

    // 2. Distinct foreign session sharing ID `ses-collide` (`u_foreign_other` != `u_local_collide`) -> isolated as `imported:ses-collide`!
    const foreignItems = [
      { type: 'user', id: 'u_foreign_other', at: '2026-07-02T10:00:00.000Z', content: 'Different session' },
    ];
    const col = persistUsf(rawDb, {
      origin: { machine_id: 'imported', source_ref: '/tmp/other-host/ses-collide.jsonl' },
      workspace: { project: '-other', cwd: '/other' },
      session: {
        usf: USF_VERSION,
        id: 'ses-collide',
        harness: { name: 'claude', version: '2.1.0' },
        turns: [{ id: computeUsfTurnId({ items: foreignItems }, 'local'), items: foreignItems }],
      },
    });
    assert.equal(col.ok, true);
    assert.equal(col.sessionId, 'imported:ses-collide');
    assert.equal(getSessionStorageMode(rawDb, 'ses-collide'), 'external');
    assert.equal(getSessionStorageMode(rawDb, 'imported:ses-collide'), 'self-contained');
  } finally {
    rawDb.close();
  }
});

test('persistUsf: majority observed cwd wins over first-turn subdirectory workspace.cwd and stays stable on fast append', () => {
  const { rawDb, trackedDb, stats } = openTrackedDb('persist-usf-cwd-');
  try {
    const turns = [
      makeTurn(0, { cwd: '/repo/packages/cli' }),
      makeTurn(1, { cwd: '/repo' }),
      makeTurn(2),
      makeTurn(3),
    ];
    const res = persistUsf(trackedDb, {
      workspace: { project: '-repo', cwd: '/repo/packages/cli' },
      session: {
        usf: USF_VERSION,
        id: 'ses-cwd-majority',
        harness: { name: 'claude' },
        turns,
      },
    });
    assert.equal(res.ok, true);
    assert.equal(
      rawDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('ses-cwd-majority').project_path,
      '/repo',
    );

    // Subsequent fast append keeps resolved project_path without rescanning all historical message cwds
    stats.sessionCwdScans = 0;
    const t4 = makeTurn(4, { cwd: '/repo/packages/sub' });
    const appRes = persistUsf(trackedDb, {
      workspace: { project: '-repo', cwd: '/repo/packages/cli' },
      session: {
        usf: USF_VERSION,
        id: 'ses-cwd-majority',
        harness: { name: 'claude' },
        turns: [...turns.map((t) => ({ ref: t.id })), t4],
      },
    });
    assert.equal(appRes.ok, true);
    assert.equal(stats.sessionCwdScans, 0);
    assert.equal(
      rawDb.prepare('SELECT project_path FROM sessions WHERE id = ?').get('ses-cwd-majority').project_path,
      '/repo',
    );
  } finally {
    rawDb.close();
  }
});

test('self-contained Claude child: a replaced or truncated transcript is re-read, not appended', () => {
  const { dir, rawDb: db } = openTrackedDb('sc-child-');
  try {
    const main = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8');
    const sessionId = JSON.parse(main.split('\n')[0]).sessionId;
    const rootDir = join(dir, '.claude');
    const project = join(rootDir, 'projects', '-work-demo');
    const subDir = join(project, sessionId, 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(project, `${sessionId}.jsonl`), main);
    const child = join(subDir, 'agent-a1.jsonl');
    const lines = readFileSync(new URL('./fixtures/claude/mid-turn-interject-redacted.jsonl', import.meta.url), 'utf8')
      .trimEnd().split('\n').filter((line) => ['user', 'assistant'].includes(JSON.parse(line).type));
    const prefix = lines.slice(0, 2).join('\n') + '\n';
    const complete = lines.join('\n') + '\n';
    const registry = createProviderRegistry([createClaudeProvider({ rootDir })]);
    const tx = nodeSqliteTransactionAdapter(db);
    const turnIds = () => db.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(sessionId).turn_ids_json;
    const build = () => {
      const plan = createProviderIndexPlan(db, registry, { sessionStorageMode: 'self-contained' });
      const result = indexProviderPlan({
        db,
        plan,
        runTransaction: (label, work) => runWriteTransaction(tx, work, { label }),
        onError: (err) => { throw err; },
      });
      assert.equal(result.complete, true);
      return turnIds();
    };

    writeFileSync(child, prefix);
    const original = build();
    writeFileSync(child + '.new', complete);
    renameSync(child + '.new', child);
    const expanded = build();
    assert.notEqual(expanded, original);
    const tail = JSON.parse(lines.at(-1)).uuid;
    const tailCount = () => db.prepare('SELECT count(*) AS n FROM messages WHERE uuid = ?').get(tail).n;
    assert.equal(tailCount(), 1);
    assert.equal(build(), expanded);

    truncateSync(child, Buffer.byteLength(prefix) + 3);
    assert.throws(build, /Incomplete Claude subagent replacement/);
    assert.equal(turnIds(), expanded);
    assert.equal(tailCount(), 1);
    const metadata = main.split('\n').find((line) => line.includes('"agent-name"'));
    writeFileSync(child, metadata + '\n');
    assert.throws(build, /Incomplete Claude subagent replacement/);
    assert.equal(turnIds(), expanded);
    writeFileSync(child, prefix);
    assert.equal(build(), original);
    assert.equal(tailCount(), 0);
    assert.equal(build(), original);
  } finally {
    db.close();
  }
});
