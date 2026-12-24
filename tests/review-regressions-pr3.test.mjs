// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Regression tests reproducing all Critical and Important findings from the
// whole-branch review of PR 3/3 (`feat/usf-self-contained`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { buildIndex as buildDesktopIndex } from '../app/src/main/indexer.ts';
import { buildIndex as buildCoreIndex } from '../packages/core/src/indexer.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { getSessionStorageMode, persistUsf } from '../packages/core/src/persist-usf.ts';
import { createProviderIndexPlan, indexProviderPlan } from '../packages/core/src/provider-indexing.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { RetryableSourceReadError } from '../packages/core/src/providers/source-read-error.ts';
import { isProviderTombstoneUnit, persistSelfContainedUnit } from '../packages/core/src/usf-incremental.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
import { runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function createFreshCoreDb(dir, name = 'test.sqlite') {
  const dbPath = join(dir, name);
  const db = new DatabaseSync(dbPath);
  const schemaPath = new URL('../packages/core/src/schema.sql', import.meta.url);
  return import('node:fs').then(({ readFileSync }) => {
    db.exec(readFileSync(schemaPath, 'utf8'));
    return { db, dbPath };
  });
}

test('Critical #1: switching self-contained -> external followed by obelisk --build or Desktop preserveDbPath rebuild preserves live local self-contained sessions and their usf_turns BLOBs', async () => {
  const home = makeTempDir('reg-c1-home-');
  const longText = 'KEEP_SELF_CONTAINED_BLOB_' + 'K'.repeat(14_000) + '_END';
  const sessionPath = seedLocalClaudeSession(home, {
    sessionId: 'live-sc-1',
    replyText: longText,
  });

  // 1. Index in self-contained mode, then switch back to external while file STILL EXISTS on disk
  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);
  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.equal(runCli(['config', 'session-storage-mode', 'external'], { home }).status, 0);

  // 2. Force CLI rebuild (`obelisk --build`) while `live-sc-1.jsonl` is still live on disk!
  const rebuild = runCli(['--build'], { home });
  assert.equal(rebuild.status, 0, rebuild.stderr || rebuild.stdout);

  const dbFile = join(home, '.obelisk', 'obelisk.sqlite');
  const db1 = new DatabaseSync(dbFile, { readOnly: true });
  try {
    assert.equal(
      getSessionStorageMode(db1, 'live-sc-1'),
      'self-contained',
      'force --build in external mode must NOT downgrade an existing live self-contained session',
    );
  } finally {
    db1.close();
  }

  // 3. Also test Desktop replacement rebuild (`preserveDbPath` -> fresh `tempDbPath`) in external mode while file is live!
  const desktopTempDb = join(home, '.obelisk', 'desktop-rebuild.sqlite');
  const desktopRes = buildDesktopIndex({
    force: true,
    dbPath: desktopTempDb,
    preserveDbPath: dbFile,
    claudeDir: join(home, '.claude'),
    defaultClaudeDir: join(home, '.claude'),
    projectsDir: join(home, '.claude', 'projects'),
    providerSettings: { providerRoots: {}, retiredProviders: [], sessionStorageMode: 'external' },
  });
  assert.equal(desktopRes.complete, true);

  // Delete raw .jsonl and verify BOTH DBs still serve >14k raw() from in-DB usf_turns!
  unlinkSync(sessionPath);
  for (const checkPath of [dbFile, desktopTempDb]) {
    const ro = new DatabaseSync(checkPath, { readOnly: true });
    try {
      assert.equal(getSessionStorageMode(ro, 'live-sc-1'), 'self-contained');
      const api = createQueryApi(ro);
      const rawHit = api.raw('live-sc-1-a1', { limit: 50_000 });
      assert.ok(rawHit?.text.includes(longText), `expected lossless raw() in ${checkPath}`);
    } finally {
      ro.close();
    }
  }
});

test('Critical #2 & Important #4: isProviderTombstoneUnit distinguishes virtual live keys from all tombstone variants and allows non-tombstone retractions', async () => {
  const dir = makeTempDir('reg-c2-');
  const { db } = await createFreshCoreDb(dir);
  try {
    // 1. Live virtual unit keys are NOT tombstones
    for (const liveKey of ['copilot-unit:s1', 'kiro-unit:s1', 'hermes-unit:s1', 'zcode-unit:s1']) {
      assert.equal(
        isProviderTombstoneUnit({ key: liveKey, sessionId: 's1', meta: { sources: [{}] } }),
        false,
        `${liveKey} live unit must not be misclassified as tombstone`,
      );
    }

    // 2. All tombstone variants ARE recognized
    assert.equal(isProviderTombstoneUnit({ key: 'kiro-unit:s1', sessionId: 's1', meta: { tombstone: true } }), true);
    assert.equal(isProviderTombstoneUnit({ key: 'hermes-unit:s1', sessionId: 's1', meta: { tombstone: true } }), true);
    assert.equal(isProviderTombstoneUnit({ key: '/kimi/s1', sessionId: 'kimi:s1', meta: { mode: 'tombstone' } }), true);
    assert.equal(isProviderTombstoneUnit({ key: 'opencode:s1', sessionId: 's1', meta: { kind: 'opencode-tombstone' } }), true);
    assert.equal(isProviderTombstoneUnit({ key: 'zcode:s1', sessionId: 'zcode:s1', meta: { rawSessionId: '' } }), true);
    assert.equal(isProviderTombstoneUnit({ key: 'dsh:s1', sessionId: 'deepseek:s1', meta: { members: [] } }), true);

    // 3. Live external Kiro session upgrades to self-contained on incremental change (virtual `kiro-unit:` key)
    const kiroRoot = join(dir, 'kiro-root');
    mkdirSync(join(kiroRoot, 'sessions', 'cli'), { recursive: true });
    const kiroJsonl = join(kiroRoot, 'sessions', 'cli', 'ks1.jsonl');
    const kiroJson = join(kiroRoot, 'sessions', 'cli', 'ks1.json');
    writeFileSync(
      kiroJsonl,
      [
        { version: 'v1', kind: 'Prompt', data: { message_id: 'm1', meta: { timestamp: 1752500000000 }, content: [{ kind: 'text', data: 'Hi Kiro' }] } },
        { version: 'v1', kind: 'AssistantMessage', data: { message_id: 'm2', meta: { timestamp: 1752500001000 }, content: [{ kind: 'text', data: 'Kiro external reply' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    writeFileSync(
      kiroJson,
      JSON.stringify({ session_id: 'ks1', cwd: '/work/kiro', session_state: { version: 'v1' } }),
    );
    const registry = createBuiltinProviderRegistry({ kiro: kiroRoot }, { homeDir: dir });
    const kiro = registry.get('kiro');

    // Index in external mode first
    const plan1 = createProviderIndexPlan(db, { list: () => [kiro], get: () => kiro }, { sessionStorageMode: 'external' });
    indexProviderPlan({ db, plan: plan1, runTransaction: (_l, fn) => fn(), onError: (e) => { throw e; } });
    const kiroSid = plan1.items[0].unit.sessionId;
    assert.equal(getSessionStorageMode(db, kiroSid), 'external');

    // Append message and run incremental index in self-contained mode -> MUST upgrade to self-contained!
    writeFileSync(
      kiroJsonl,
      [
        { version: 'v1', kind: 'Prompt', data: { message_id: 'm1', meta: { timestamp: 1752500000000 }, content: [{ kind: 'text', data: 'Hi Kiro' }] } },
        { version: 'v1', kind: 'AssistantMessage', data: { message_id: 'm2', meta: { timestamp: 1752500001000 }, content: [{ kind: 'text', data: 'Kiro external reply' }] } },
        { version: 'v1', kind: 'Prompt', data: { message_id: 'm3', meta: { timestamp: 1752500002000 }, content: [{ kind: 'text', data: 'Upgrade me' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    const plan2 = createProviderIndexPlan(db, { list: () => [kiro], get: () => kiro }, { sessionStorageMode: 'self-contained' });
    indexProviderPlan({ db, plan: plan2, runTransaction: (_l, fn) => fn(), onError: (e) => { throw e; } });
    assert.equal(getSessionStorageMode(db, kiroSid), 'self-contained');

    // Delete Kiro session files and run `force: true` plan -> `meta.tombstone === true` must NOT wipe self-contained session!
    unlinkSync(kiroJsonl);
    unlinkSync(kiroJson);
    const plan3 = createProviderIndexPlan(db, { list: () => [kiro], get: () => kiro }, { force: true, sessionStorageMode: 'self-contained' });
    assert.ok(
      plan3.retainedSessions.some((r) => r.sessionId === kiroSid),
      'deleted Kiro self-contained session must be in retainedSessions during force rebuild',
    );

    // 4. Live non-tombstone retraction (`redirect === undefined`, `isProviderTombstoneUnit === false`) retracts old alias session
    const oldTurn = { items: [{ type: 'user', id: 'g-u1', content: 'old guardian' }] };
    persistUsf(
      db,
      { session: { usf: 1, id: 'legacy-guardian-1', harness: { name: 'codex' }, turns: [{ id: computeUsfTurnId(oldTurn, 'local'), items: oldTurn.items }] } },
      { storeTurns: true, localSourceRef: '/live/guardian.jsonl' },
    );
    const mockLiveRetractor = {
      name: 'codex',
      descriptor: { id: 'codex', name: 'Codex', vendor: 'OpenAI', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover: () => [],
      *parse() {
        yield { kind: 'session', id: 'parent-live-1', title: 'Live', project: null, started_at: null, ended_at: null, git_branch: null, version: null, message_count: 1, countMode: 'total', jsonl_path: '/live/parent.jsonl', source: 'codex' };
        yield { kind: 'message', uuid: 'p-u1', session_id: 'parent-live-1', type: 'user', parent_uuid: null, timestamp: '2026-07-10T10:00:00.000Z', role: 'user', text: 'live parent', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'codex' };
        return '1:1';
      },
      raw: () => null,
    };
    persistSelfContainedUnit(
      db,
      mockLiveRetractor,
      { key: '/live/parent.jsonl', sessionId: 'parent-live-1', retractSessionIds: ['legacy-guardian-1'], meta: { live: true } },
      null,
    );
    assert.equal(
      db.prepare('SELECT id FROM sessions WHERE id = ?').get('legacy-guardian-1'),
      undefined,
      'explicit non-tombstone retraction from a live unit must delete the superseded session',
    );
  } finally {
    db.close();
  }
});

test('Critical #3 & Important #15: standalone Claude discovery blocks sessionId path traversal and rejects symlinks inside companion/archive directories', () => {
  const outer = makeTempDir('reg-c3-outer-');
  const victimSessionDir = join(outer, 'victim-secret');
  mkdirSync(join(victimSessionDir, 'subagents'), { recursive: true });
  writeFileSync(
    join(victimSessionDir, 'subagents', 'agent-secret.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'sec-1',
      parentUuid: null,
      sessionId: '../victim-secret',
      agentId: 'agent-secret',
      isSidechain: true,
      timestamp: '2026-07-12T10:00:01.000Z',
      message: { id: 'm_sec', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'EXFILTRATED_SECRET_SUBAGENT' }] },
    }) + '\n',
  );

  const untrustedDir = join(outer, 'untrusted');
  mkdirSync(untrustedDir, { recursive: true });
  const craftedJsonl = join(untrustedDir, 'innocent.jsonl');
  writeFileSync(
    craftedJsonl,
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: '../victim-secret',
      timestamp: '2026-07-12T10:00:00.000Z',
      cwd: '/work/safe',
      message: { role: 'user', content: 'Try path traversal via sessionId' },
    }) + '\n',
  );

  // Also place a symlink inside legitimate companion `<stem>/subagents/link.jsonl` pointing outside!
  if (process.platform !== 'win32') {
    mkdirSync(join(untrustedDir, 'innocent', 'subagents'), { recursive: true });
    symlinkSync(
      join(victimSessionDir, 'subagents', 'agent-secret.jsonl'),
      join(untrustedDir, 'innocent', 'subagents', 'agent-link.jsonl'),
    );
  }

  const claude = createClaudeProvider({ rootDir: join(outer, 'unused-claude') });
  const units = claude.discoverStandalone(craftedJsonl);
  assert.ok(Array.isArray(units));
  assert.equal(
    units.some((u) => u.key.includes('victim-secret') || u.key.includes('agent-link')),
    false,
    `discoverStandalone must never traverse sessionId ../ or follow companion symlinks: ${JSON.stringify(units.map((u) => u.key))}`,
  );
});

test('Important #1: resolveCollisionScopedSessionId isolates distinct foreign transcripts that happen to share session.id and a generic message UUID ("u1")', async () => {
  const dir = makeTempDir('reg-i1-');
  const { db } = await createFreshCoreDb(dir);
  try {
    db.prepare('INSERT INTO sessions (id, title, jsonl_path, source, message_count) VALUES (?, ?, ?, ?, ?)')
      .run('generic-sid', 'Local Session', '/local/generic-sid.jsonl', 'claude', 1);
    db.prepare('INSERT INTO messages (uuid, session_id, type, role, text, content_type, timestamp, visibility, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('u1', 'generic-sid', 'user', 'user', 'LOCAL_ORIGINAL_QUESTION', 'text', '2026-07-01T10:00:00.000Z', 'visible', 'claude');

    const foreignTurn = {
      items: [
        { type: 'user', id: 'u1', at: '2026-08-09T12:00:00.000Z', content: 'COMPLETELY_DIFFERENT_FOREIGN_QUESTION' },
      ],
    };
    const res = persistUsf(
      db,
      {
        origin: { machine_id: 'peer-box', source_ref: '/peer/generic-sid.jsonl' },
        session: {
          usf: 1,
          id: 'generic-sid',
          harness: { name: 'claude' },
          turns: [{ id: computeUsfTurnId(foreignTurn, 'local'), items: foreignTurn.items }],
        },
      },
      { storeTurns: true },
    );
    assert.equal(res.ok, true);
    assert.equal(res.sessionId, 'peer-box:generic-sid', 'foreign session with generic u1 ID but different timestamp/content must isolate');
    const localMsg = db.prepare("SELECT text FROM messages WHERE session_id = 'generic-sid' AND uuid = 'u1'").get();
    assert.equal(localMsg.text, 'LOCAL_ORIGINAL_QUESTION');
  } finally {
    db.close();
  }
});

test('Important #2, #3, #5, #6, #7, #8, #9: incremental USF upgrade error propagation, memory alias redirects, orphan-family symmetry, mixed main+child delta, scoped subagent & late parent_tool_use_id relocation, rewind run GC, and fail-closed settings_unavailable', async () => {
  const dir = makeTempDir('reg-i2-to-i9-');
  const { db } = await createFreshCoreDb(dir);
  try {
    // Important #2: RetryableSourceReadError during upgradeExternalSessionToSelfContained MUST NOT be swallowed!
    db.prepare('INSERT INTO sessions (id, title, jsonl_path, source, message_count) VALUES (?, ?, ?, ?, ?)')
      .run('ext-retry-1', 'External', '/tmp/ext-retry-1.jsonl', 'claude', 1);
    const failingDiscoverProvider = {
      name: 'claude',
      descriptor: { id: 'claude', name: 'Claude', vendor: 'Anthropic', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover() {
        throw new RetryableSourceReadError('/tmp/ext-retry-1', 'subagents directory mid-rename');
      },
      *parse() {
        yield* [];
        return '1:1';
      },
      raw: () => null,
    };
    assert.throws(
      () => persistSelfContainedUnit(db, failingDiscoverProvider, { key: '/tmp/ext-retry-1.jsonl', sessionId: 'ext-retry-1' }, '1:1'),
      RetryableSourceReadError,
    );
    assert.equal(getSessionStorageMode(db, 'ext-retry-1'), 'external');

    // Important #3: Memory anchored on a folded assistant block UUID or subagent UUID survives alias transition into self-contained!
    db.prepare('INSERT INTO sessions (id, title, jsonl_path, source, message_count) VALUES (?, ?, ?, ?, ?)')
      .run('old-alias-sid', 'Old Alias', '/tmp/old.jsonl', 'claude', 2);
    db.prepare('INSERT INTO memories (id, session_id, path, summary, message_start, message_end) VALUES (?, ?, ?, ?, ?, ?)')
      .run('mem-folded-1', 'old-alias-sid', 'notes/folded', 'Folded block anchor', 'old-alias-sid:asst-b2', 'old-alias-sid:sub-msg-1');

    const aliasProvider = {
      name: 'claude',
      descriptor: { id: 'claude', name: 'Claude', vendor: 'Anthropic', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover: () => [],
      *parse() {
        yield { kind: 'session', id: 'new-canonical-sid', title: 'Canonical', project: null, started_at: null, ended_at: null, git_branch: null, version: null, message_count: 2, countMode: 'total', jsonl_path: '/tmp/new.jsonl', source: 'claude' };
        yield { kind: 'message', uuid: 'new-canonical-sid:u1', session_id: 'new-canonical-sid', type: 'user', parent_uuid: null, timestamp: '2026-07-10T10:00:00.000Z', role: 'user', text: 'Q', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'claude' };
        yield { kind: 'message', uuid: 'new-canonical-sid:asst-b1', call_id: 'call_fold_1', session_id: 'new-canonical-sid', type: 'assistant', parent_uuid: 'new-canonical-sid:u1', timestamp: '2026-07-10T10:00:01.000Z', role: 'assistant', text: 'Part 1', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 0, agent_id: null, input_tokens: 10, output_tokens: 5, cwd: '/w', skill: null, source: 'claude' };
        yield { kind: 'message', uuid: 'new-canonical-sid:asst-b2', call_id: 'call_fold_1', session_id: 'new-canonical-sid', type: 'assistant', parent_uuid: 'new-canonical-sid:asst-b1', timestamp: '2026-07-10T10:00:01.100Z', role: 'assistant', text: 'Part 2', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'claude' };
        yield { kind: 'subagent', agent_id: 'new-canonical-sid:ag1', session_id: 'new-canonical-sid', parent_tool_use_id: null, agent_type: 'Explore', description: null, duration_ms: null, total_tokens: null };
        yield { kind: 'message', uuid: 'new-canonical-sid:sub-msg-1', session_id: 'new-canonical-sid', type: 'assistant', parent_uuid: null, timestamp: '2026-07-10T10:00:02.000Z', role: 'assistant', text: 'Sub reply', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 1, agent_id: 'new-canonical-sid:ag1', input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'claude' };
        return '1:5';
      },
      raw: () => null,
    };
    persistSelfContainedUnit(
      db,
      aliasProvider,
      {
        key: '/tmp/new.jsonl',
        sessionId: 'new-canonical-sid',
        retractSessionIds: ['old-alias-sid'],
        redirectRetractedSessionMemories: {
          oldMessagePrefixes: new Map([['old-alias-sid', 'old-alias-sid:']]),
          newMessagePrefix: 'new-canonical-sid:',
        },
      },
      null,
    );
    const redirectedMem = db.prepare('SELECT session_id, message_start, message_end FROM memories WHERE id = ?').get('mem-folded-1');
    assert.equal(redirectedMem.session_id, 'new-canonical-sid');
    assert.equal(redirectedMem.message_start, 'new-canonical-sid:asst-b1');
    assert.equal(redirectedMem.message_end, 'new-canonical-sid:sub-msg-1');

    // Important #6: Mixed main + same-session child records in one main-delta pass
    const mixedSessionId = 'mixed-delta-sid';
    let mixedPhase = 1;
    const mixedProvider = {
      name: 'custom',
      descriptor: { id: 'custom', name: 'Custom', vendor: 'Test', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover: () => [],
      *parse() {
        if (mixedPhase === 1) {
          yield { kind: 'session', id: mixedSessionId, title: 'Mixed', project: null, started_at: null, ended_at: null, git_branch: null, version: null, message_count: 1, countMode: 'total', jsonl_path: join(dir, 'mixed.jsonl'), source: 'custom' };
          yield { kind: 'message', uuid: 'mx-u1', session_id: mixedSessionId, type: 'user', parent_uuid: null, timestamp: '2026-07-10T10:00:00.000Z', role: 'user', text: 'Turn 1', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'custom' };
          return '1:1';
        }
        yield { kind: 'message', uuid: 'mx-a1', call_id: 'mc1', session_id: mixedSessionId, type: 'assistant', parent_uuid: 'mx-u1', timestamp: '2026-07-10T10:00:01.000Z', role: 'assistant', text: 'Main answer', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'custom' };
        yield { kind: 'tool_call', id: 'mx-tc-main', message_uuid: 'mx-a1', session_id: mixedSessionId, name: 'Task', presentation: 'default', input_json: '{}', file_path: null };
        yield { kind: 'subagent', agent_id: 'mx-child-1', session_id: mixedSessionId, parent_tool_use_id: 'mx-tc-main', agent_type: 'Helper', description: null, duration_ms: null, total_tokens: null };
        yield { kind: 'message', uuid: 'mx-sub-m1', call_id: 'sc1', session_id: mixedSessionId, type: 'assistant', parent_uuid: null, timestamp: '2026-07-10T10:00:02.000Z', role: 'assistant', text: 'Child answer', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 1, agent_id: 'mx-child-1', input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'custom' };
        yield { kind: 'tool_call', id: 'mx-tc-child', message_uuid: 'mx-sub-m1', session_id: mixedSessionId, name: 'Read', presentation: 'default', input_json: '{"file_path":"/a"}', file_path: '/a' };
        return '2:2';
      },
      raw: () => null,
    };
    writeFileSync(join(dir, 'mixed.jsonl'), '1\n');
    const c1 = persistSelfContainedUnit(db, mixedProvider, { key: join(dir, 'mixed.jsonl'), sessionId: mixedSessionId }, null);
    mixedPhase = 2;
    persistSelfContainedUnit(db, mixedProvider, { key: join(dir, 'mixed.jsonl'), sessionId: mixedSessionId }, c1);
    const subCount = db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id = ?').get(mixedSessionId).n;
    const childTcMsg = db.prepare('SELECT message_uuid FROM tool_calls WHERE id = ?').get('mx-tc-child');
    assert.equal(subCount, 1, 'mixed main+child delta must persist subagent');
    assert.equal(childTcMsg.message_uuid, 'mx-sub-m1', 'child tool_call must attach to child message, not leak to main');

    // Important #7: Scoped non-default-root subagent without .meta.json + late parent_tool_use_id relocation across turns
    const scopedSid = 'rootA:cl-scoped';
    const baseTurns = [
      { items: [{ type: 'user', id: 'rootA:cl-scoped:u1', at: '2026-07-10T10:00:00.000Z', content: 'T0' }, { type: 'assistant', id: 'rootA:cl-scoped:a1', at: '2026-07-10T10:00:01.000Z', content: [{ type: 'tool_call', id: 'rootA:cl-scoped:tc0', name: 'Agent', input: {} }] }] },
      { items: [{ type: 'user', id: 'rootA:cl-scoped:u2', at: '2026-07-10T10:05:00.000Z', content: 'T1' }, { type: 'assistant', id: 'rootA:cl-scoped:a2', at: '2026-07-10T10:05:01.000Z', content: 'Done T1' }] },
    ];
    persistUsf(
      db,
      { session: { usf: 1, id: scopedSid, harness: { name: 'claude' }, turns: baseTurns.map((t) => ({ id: computeUsfTurnId(t, 'local'), items: t.items })) } },
      { storeTurns: true, localSourceRef: join(dir, 'scoped.jsonl') },
    );
    let subStep = 1;
    const scopedSubProvider = {
      name: 'claude',
      descriptor: { id: 'claude', name: 'Claude', vendor: 'Anthropic', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover: () => [],
      *parse() {
        if (subStep === 1) {
          // No SubagentRecord (.meta.json not written yet!), message timestamp in T1 (`10:06`), unscoped `unit.agentId = 'agent-x'` vs scoped `message.agent_id = 'rootA:cl-scoped:agent-x'`
          yield { kind: 'message', uuid: 'rootA:cl-scoped:sm1', session_id: scopedSid, type: 'assistant', parent_uuid: null, timestamp: '2026-07-10T10:06:00.000Z', role: 'assistant', text: 'First sub line', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 1, agent_id: 'rootA:cl-scoped:agent-x', input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'claude' };
          return '1:1';
        }
        // Step 2: `.meta.json` now exists, revealing `parent_tool_use_id = 'rootA:cl-scoped:tc0'` (in Turn 0!) + second message
        yield { kind: 'subagent', agent_id: 'rootA:cl-scoped:agent-x', session_id: scopedSid, parent_tool_use_id: 'rootA:cl-scoped:tc0', agent_type: 'Explore', description: 'Late linked', duration_ms: 1000, total_tokens: 50 };
        yield { kind: 'message', uuid: 'rootA:cl-scoped:sm2', session_id: scopedSid, type: 'assistant', parent_uuid: 'rootA:cl-scoped:sm1', timestamp: '2026-07-10T10:06:02.000Z', role: 'assistant', text: 'Second sub line', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 1, agent_id: 'rootA:cl-scoped:agent-x', input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'claude' };
        return '2:2';
      },
      raw: () => null,
    };
    const sc1 = persistSelfContainedUnit(db, scopedSubProvider, { key: join(dir, 'agent-x.jsonl'), sessionId: scopedSid, isSubagent: true, agentId: 'agent-x' }, null);
    subStep = 2;
    persistSelfContainedUnit(db, scopedSubProvider, { key: join(dir, 'agent-x.jsonl'), sessionId: scopedSid, isSubagent: true, agentId: 'agent-x' }, sc1);
    const subRows = db.prepare('SELECT agent_id, parent_tool_use_id FROM subagents WHERE session_id = ?').all(scopedSid);
    assert.equal(subRows.length, 1, `must not duplicate subagent across unscoped/scoped ID or T1->T0 relocation: ${JSON.stringify(subRows)}`);
    assert.equal(subRows[0].parent_tool_use_id, 'rootA:cl-scoped:tc0');
    const subMsgs = db.prepare('SELECT uuid FROM messages WHERE session_id = ? AND agent_id = ? ORDER BY uuid').all(scopedSid, 'rootA:cl-scoped:agent-x');
    assert.deepEqual(subMsgs.map((r) => r.uuid), ['rootA:cl-scoped:sm1', 'rootA:cl-scoped:sm2']);

    // Important #8: Rewind / compaction in Case D (`full-snapshot`) must NOT resurrect rewound subagent runs
    let snapPhase = 1;
    const rewindProvider = {
      name: 'kimi',
      descriptor: { id: 'kimi', name: 'Kimi', vendor: 'Moonshot', defaultRoot: dir, color: '#000' },
      watchTargets: () => [],
      discover: () => [],
      *parse() {
        yield { kind: 'delete-session', sessionId: 'kimi:rewind-1' };
        yield { kind: 'session', id: 'kimi:rewind-1', title: 'Rewind', project: null, started_at: null, ended_at: null, git_branch: null, version: null, message_count: 1, countMode: 'total', jsonl_path: join(dir, 'wire.jsonl'), source: 'kimi' };
        yield { kind: 'message', uuid: 'kr-u1', session_id: 'kimi:rewind-1', type: 'user', parent_uuid: null, timestamp: '2026-07-10T10:00:00.000Z', role: 'user', text: 'Turn 0 kept', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'kimi' };
        if (snapPhase === 1) {
          yield { kind: 'message', uuid: 'kr-u2', session_id: 'kimi:rewind-1', type: 'user', parent_uuid: 'kr-u1', timestamp: '2026-07-10T10:01:00.000Z', role: 'user', text: 'Turn 1 to rewind', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: null, is_sidechain: 0, agent_id: null, input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'kimi' };
          yield { kind: 'subagent', agent_id: 'kimi:rewind-1:sub1', session_id: 'kimi:rewind-1', parent_tool_use_id: null, agent_type: 'Worker', description: null, duration_ms: null, total_tokens: null };
          yield { kind: 'message', uuid: 'kr-s1', session_id: 'kimi:rewind-1', type: 'assistant', parent_uuid: null, timestamp: '2026-07-10T10:01:01.000Z', role: 'assistant', text: 'Rewound subagent', content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible', model: 'm', is_sidechain: 1, agent_id: 'kimi:rewind-1:sub1', input_tokens: null, output_tokens: null, cwd: '/w', skill: null, source: 'kimi' };
        }
        return `snap:${snapPhase}`;
      },
      raw: () => null,
    };
    writeFileSync(join(dir, 'wire.jsonl'), '1\n');
    const rc1 = persistSelfContainedUnit(db, rewindProvider, { key: join(dir, 'wire.jsonl'), sessionId: 'kimi:rewind-1' }, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id = ?').get('kimi:rewind-1').n, 1);
    snapPhase = 2;
    persistSelfContainedUnit(db, rewindProvider, { key: join(dir, 'wire.jsonl'), sessionId: 'kimi:rewind-1' }, rc1);
    assert.equal(
      db.prepare('SELECT COUNT(*) AS n FROM subagents WHERE session_id = ?').get('kimi:rewind-1').n,
      0,
      'rewound snapshot turn must not resurrect deleted subagent run',
    );
  } finally {
    db.close();
  }

  // Important #5: Claude orphan-family symmetric self-contained handling across incremental and --build
  const orphanHome = makeTempDir('reg-i5-orphan-');
  const orphanSessionDir = join(orphanHome, '.claude', 'projects', '-work-orp', 'orp-1');
  mkdirSync(join(orphanSessionDir, 'subagents'), { recursive: true });
  writeFileSync(
    join(orphanSessionDir, 'subagents', 'agent-o1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'om1',
      parentUuid: null,
      sessionId: 'orp-1',
      agentId: 'agent-o1',
      isSidechain: true,
      timestamp: '2026-07-10T10:00:00.000Z',
      cwd: '/work/orp',
      message: { id: 'mo1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ORPHAN_SUB_1' }] },
    }) + '\n',
  );
  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home: orphanHome }).status, 0);
  // First index incrementally via regular query command (exercises `force: false` orphan subagent unit)
  const incOrp = runCli(['--search', 'ORPHAN_SUB_1'], { home: orphanHome });
  assert.equal(incOrp.status, 0, incOrp.stderr || incOrp.stdout);
  // Add a second orphan subagent while `orp-1/` directory still exists -> MUST NOT be frozen in fencedRetained on `--build`!
  writeFileSync(
    join(orphanSessionDir, 'subagents', 'agent-o2.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'om2',
      parentUuid: null,
      sessionId: 'orp-1',
      agentId: 'agent-o2',
      isSidechain: true,
      timestamp: '2026-07-10T10:01:00.000Z',
      cwd: '/work/orp',
      message: { id: 'mo2', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ORPHAN_SUB_2_ADDED_LATER' }] },
    }) + '\n',
  );
  assert.equal(runCli(['--build'], { home: orphanHome }).status, 0);
  // Add a third orphan subagent after `--build` and verify `--build` updates again while live!
  writeFileSync(
    join(orphanSessionDir, 'subagents', 'agent-o3.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'om3',
      parentUuid: null,
      sessionId: 'orp-1',
      agentId: 'agent-o3',
      isSidechain: true,
      timestamp: '2026-07-10T10:02:00.000Z',
      cwd: '/work/orp',
      message: { id: 'mo3', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ORPHAN_SUB_3_AFTER_BUILD' }] },
    }) + '\n',
  );
  assert.equal(runCli(['--build'], { home: orphanHome }).status, 0);
  // Now delete `orp-1/` directory completely and rebuild -> retained in self-contained usf_turns!
  rmSync(orphanSessionDir, { recursive: true, force: true });
  assert.equal(runCli(['--build'], { home: orphanHome }).status, 0);
  const orpDb = new DatabaseSync(join(orphanHome, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
  try {
    const orpMsgs = orpDb.prepare("SELECT text FROM messages WHERE session_id = 'orp-1' ORDER BY uuid").all();
    assert.deepEqual(
      orpMsgs.map((r) => r.text),
      ['ORPHAN_SUB_1', 'ORPHAN_SUB_2_ADDED_LATER', 'ORPHAN_SUB_3_AFTER_BUILD'],
    );
  } finally {
    orpDb.close();
  }

  // Important #9: Corrupt settings.json fails closed even when `providerRegistry` is supplied
  const corruptHome = makeTempDir('reg-i9-corrupt-');
  mkdirSync(join(corruptHome, '.obelisk'), { recursive: true });
  writeFileSync(join(corruptHome, '.obelisk', 'settings.json'), '{"sessionStorageMode":"bogus"}');
  const failBuild = runCli(['--build'], { home: corruptHome });
  assert.equal(failBuild.status, 1);
  assert.match(failBuild.stdout, /settings_unavailable/);

  const prevObeliskHome = process.env.OBELISK_HOME;
  process.env.OBELISK_HOME = join(corruptHome, '.obelisk');
  try {
    const customReg = createBuiltinProviderRegistry({}, { homeDir: corruptHome });
    const directRes = buildCoreIndex({
      dbPath: join(corruptHome, '.obelisk', 'direct.sqlite'),
      providerRegistry: customReg,
    });
    assert.equal(directRes.skip, true);
    assert.equal(directRes.reason, 'settings_unavailable');
  } finally {
    if (prevObeliskHome === undefined) delete process.env.OBELISK_HOME;
    else process.env.OBELISK_HOME = prevObeliskHome;
  }
});

test('Important #11, #12, #13, #16, #17: mixed directory auto fail-closed, single Claude subagent .jsonl, Antigravity sibling conversation_summaries.db, segment-bounded .dsbot hint, and clean codexhost standalone cwd', () => {
  const home = makeTempDir('reg-i11-home-');
  const work = makeTempDir('reg-i11-work-');

  // Important #11: Mixed multi-provider directory fails closed under `--from auto`
  const mixedDir = join(work, 'mixed-archive');
  mkdirSync(mixedDir, { recursive: true });
  writeFileSync(
    join(mixedDir, 'c1.jsonl'),
    JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'cl-mix',
      timestamp: '2026-07-12T10:00:00.000Z',
      cwd: '/w',
      message: { role: 'user', content: 'Claude in mixed dir' },
    }) + '\n',
  );
  writeFileSync(
    join(mixedDir, 'rollout-mix.jsonl'),
    [
      { timestamp: '2026-07-12T10:00:00.000Z', type: 'session_meta', payload: { id: '01970000-0000-7000-8000-000000000777', timestamp: '2026-07-12T10:00:00.000Z', cwd: '/w' } },
      { timestamp: '2026-07-12T10:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Codex in mixed dir' } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const mixedAuto = runCli(['trace', 'convert', mixedDir, '--to', 'usf'], { home });
  assert.equal(mixedAuto.status, 1);
  assert.equal(mixedAuto.stdout, '');
  assert.match(mixedAuto.stderr, /multiple providers.*--from/i);
  // Explicit `--from claude` succeeds on the mixed directory
  const mixedExplicit = runCli(['trace', 'convert', mixedDir, '--from', 'claude', '--to', 'usf'], { home });
  assert.equal(mixedExplicit.status, 0, mixedExplicit.stderr);

  // Important #12: Single standalone Claude subagent `.jsonl` parses ONLY that subagent (not sibling subagents or parent)
  const clSubDir = join(work, 'cl-parent', 'subagents');
  mkdirSync(clSubDir, { recursive: true });
  writeFileSync(
    join(work, 'cl-parent.jsonl'),
    JSON.stringify({ type: 'user', uuid: 'pu1', parentUuid: null, sessionId: 'cl-parent', timestamp: '2026-07-12T10:00:00.000Z', cwd: '/w', message: { role: 'user', content: 'PARENT_SHOULD_NOT_BE_INCLUDED' } }) + '\n',
  );
  const singleSubPath = join(clSubDir, 'agent-target.jsonl');
  writeFileSync(
    join(clSubDir, 'agent-target.meta.json'),
    JSON.stringify({ agentId: 'agent-target', agentType: 'Explore', description: 'Target subagent' }),
  );
  writeFileSync(
    singleSubPath,
    JSON.stringify({
      type: 'assistant',
      uuid: 'tsu1',
      parentUuid: null,
      sessionId: 'cl-parent',
      agentId: 'agent-target',
      isSidechain: true,
      timestamp: '2026-07-12T10:00:01.000Z',
      cwd: '/w',
      message: { id: 'mts1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'ONLY_TARGET_SUBAGENT_TEXT' }] },
    }) + '\n',
  );
  writeFileSync(
    join(clSubDir, 'agent-other.jsonl'),
    JSON.stringify({
      type: 'assistant',
      uuid: 'osu1',
      parentUuid: null,
      sessionId: 'cl-parent',
      agentId: 'agent-other',
      isSidechain: true,
      timestamp: '2026-07-12T10:00:02.000Z',
      cwd: '/w',
      message: { id: 'mos1', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'OTHER_SIBLING_SHOULD_NOT_BE_INCLUDED' }] },
    }) + '\n',
  );
  const subConverted = runCli(['trace', 'convert', singleSubPath, '--to', 'usf'], { home });
  assert.equal(subConverted.status, 0, subConverted.stderr);
  assert.ok(subConverted.stdout.includes('ONLY_TARGET_SUBAGENT_TEXT'));
  assert.equal(subConverted.stdout.includes('PARENT_SHOULD_NOT_BE_INCLUDED'), false);
  assert.equal(subConverted.stdout.includes('OTHER_SIBLING_SHOULD_NOT_BE_INCLUDED'), false);

  // Important #13: Standalone Antigravity reads sibling `conversation_summaries.db` when present
  const agRoot = join(work, 'ag-export');
  const agWorkspaceDir = join(work, 'ag-enriched');
  const agExpectedCwd = agWorkspaceDir.replace(/^([a-z]):/, (_, drive) => `${drive.toUpperCase()}:`);
  const agConvId = '11111111-2222-3333-4444-555555555555';
  const agLogsDir = join(agRoot, 'brain', agConvId, '.system_generated', 'logs');
  mkdirSync(agLogsDir, { recursive: true });
  const sumDb = new DatabaseSync(join(agRoot, 'conversation_summaries.db'));
  try {
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);
    sumDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)')
      .run(
        agConvId,
        'Summary DB Enriched Title',
        JSON.stringify([pathToFileURL(agWorkspaceDir).href]),
        'parent-conv-99',
        1,
      );
  } finally {
    sumDb.close();
  }
  const agTranscript = join(agLogsDir, 'transcript_full.jsonl');
  writeFileSync(
    agTranscript,
    [
      { type: 'USER_INPUT', step_index: 0, timestamp: '2026-07-12T15:00:00.000Z', content: '<USER_REQUEST>\nSubagent task\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 1, timestamp: '2026-07-12T15:00:01.000Z', content: 'Enriched AG reply' },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n',
  );
  const agConverted = runCli(['trace', 'convert', agTranscript, '--to', 'usf', '--profile', 'local'], { home });
  assert.equal(agConverted.status, 0, agConverted.stderr);
  const agDoc = JSON.parse(agConverted.stdout);
  assert.equal(agDoc.session.title, 'Summary DB Enriched Title');
  assert.equal(agDoc.workspace?.cwd, agExpectedCwd);
  assert.equal(agDoc.session.started_by, 'agent');

  // Important #16: Empty-body `{ type: "session" }` in `/tmp/foo.dsbot-backup/empty.jsonl` is NOT claimed by deepseek/dsbot
  const registry = createBuiltinProviderRegistry({}, { homeDir: home });
  const fakeHintDir = join(work, 'foo.dsbot-backup');
  mkdirSync(fakeHintDir, { recursive: true });
  const emptyHeaderFile = join(fakeHintDir, 'empty.jsonl');
  writeFileSync(emptyHeaderFile, JSON.stringify({ type: 'session', version: 1, id: 'e1' }) + '\n');
  assert.equal(registry.get('deepseek').discoverStandalone(emptyHeaderFile), null);
  assert.equal(registry.get('dsbot').discoverStandalone(emptyHeaderFile), null);

  // Important #17: Standalone codexhost-antigravity history JSON without mapping sidecar does NOT fabricate `/standalone` cwd
  const chDirA = join(work, 'ch-a');
  const chDirB = join(work, 'ch-b');
  mkdirSync(chDirA, { recursive: true });
  mkdirSync(chDirB, { recursive: true });
  const makeChHistory = (nativeId, text) => JSON.stringify({
    formatVersion: 1,
    nativeSessionId: nativeId,
    turns: [{ input: [{ type: 'text', text: 'Q' }], items: [{ item: { type: 'agentMessage', text }, outcome: { status: 'succeeded' } }], outcome: { status: 'succeeded' } }],
  });
  writeFileSync(join(chDirA, 'same-name.json'), makeChHistory('nat-a', 'Reply A'));
  writeFileSync(join(chDirB, 'same-name.json'), makeChHistory('nat-b', 'Reply B'));
  const chConvA = runCli(['trace', 'convert', join(chDirA, 'same-name.json'), '--to', 'usf', '--profile', 'local'], { home });
  const chConvB = runCli(['trace', 'convert', join(chDirB, 'same-name.json'), '--to', 'usf', '--profile', 'local'], { home });
  assert.equal(chConvA.status, 0, chConvA.stderr);
  assert.equal(chConvB.status, 0, chConvB.stderr);
  const chDocA = JSON.parse(chConvA.stdout);
  const chDocB = JSON.parse(chConvB.stdout);
  assert.equal(chDocA.workspace?.cwd, undefined, 'must not fabricate /standalone cwd');
  assert.notEqual(chDocA.session.id, chDocB.session.id, 'distinct standalone history files must not collide on /standalone');
});
