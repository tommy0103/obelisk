// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { cpSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { persist } from '../packages/core/src/persist.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { openTraexDatabaseWithNodeSqlite } from '../packages/core/src/providers/traex-node.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { assembleUsf } from '../packages/core/src/usf.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

// Reduced TRAE CLI rollouts. 0.209.1 text and cwd are anonymized. The 0.219.0
// tree was recorded with a dedicated root → branch → leaf delegation task.
// Unrelated events, developer instructions, and private metadata are omitted.
function setup() {
  const homeDir = makeTempDir('obelisk-traex-');
  const root = join(homeDir, '.trae', 'cli');
  for (const scenario of ['history-mutation', 'subagent-tree']) {
    cpSync(new URL(`./fixtures/traex/${scenario}/`, import.meta.url), join(root, 'sessions'), { recursive: true });
  }
  const provider = createBuiltinProviderRegistry({}, { homeDir }).get('traex');
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 2);
  return { provider, units, root };
}

test('TRAE CLI indexes both wire formats, keeps native raw records and round trips through SQLite', () => {
  const { provider, units } = setup();
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
    for (const unit of units) {
      const direct = [...provider.parse(unit, null)];
      assertHarnessConformance(direct);
      const cursor = persist(db, unit, provider.parse(unit, null));
      const id = unit.sessionId;
      assert.match(id, /^traex:/);
      const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
      assert.equal(session.source, 'traex');
      const messages = db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(id);
      const rows = {
        session, messages,
        toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id=?').all(id),
        toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id=?').all(id),
        subagents: db.prepare('SELECT * FROM subagents WHERE session_id=?').all(id),
        workflows: [], summaries: [],
      };
      assert.deepEqual(assembleSessionDetail(rows), assembleSessionDetail(direct));
      for (const message of messages.filter(m => m.text)) {
        assert.equal(message.source, 'traex');
        const raw = provider.raw({ session, source: 'traex', agentId: message.agent_id, messageUuid: message.uuid, cursor });
        assert.equal(raw.messageText, message.text);
        assert.equal(JSON.parse(raw.text).type, session.version === '0.209.1' ? 'history_mutation' : 'response_item');
      }
      if (session.version === '0.209.1') {
        assert.deepEqual(messages.map(m => m.text), ['legacy user', 'legacy assistant']);
      } else {
        assert.deepEqual(messages.filter(m => m.content_type === 'thinking').map(m => m.text),
          ['reasoning sample 11', 'reasoning sample 21', 'reasoning sample 30']);
        assert.equal(rows.subagents.length, 2);
        assert.equal(rows.toolCalls.length, 2);
        assert.equal(rows.toolResults.length, 2);
        const runs = items => items.flatMap(item => Array.isArray(item.content)
          ? item.content.flatMap(part => part.runs ?? []) : []);
        const [assembled] = assembleUsf(direct).sessions;
        assert.equal(assembled.session.harness.name, 'traex');
        const [branch] = runs(assembled.session.turns.flatMap(t => t.items));
        const [leaf] = runs(branch.items);
        assert.equal(branch.id, messages.find(m => m.text === 'BRANCH_729').agent_id);
        assert.equal(leaf.id, messages.find(m => m.text === 'LEAF_729').agent_id);
        const agents = direct.filter(r => r.kind === 'subagent');
        assert.equal(agents.find(a => a.agent_id === branch.id).parent_agent_id, undefined);
        assert.equal(agents.find(a => a.agent_id === leaf.id).parent_agent_id, branch.id);
        assert.equal(assembled.stats.runsWithoutCall, 0);
      }
    }
    assert.deepEqual(provider.discover({
      lastCursor: key => db.prepare('SELECT cursor FROM index_state WHERE jsonl_path=?').get(key)?.cursor ?? null,
    }), []);
  } finally { db.close(); }
});

test('TRAE CLI replays the whole tree when only a grandchild changes and rejects stale raw lookups', () => {
  const { provider, units } = setup();
  const tree = units.find(u => u.meta.members.length === 3);
  const leaf = tree.meta.members.find(m => !tree.meta.members.some(child => child.leaf.parent === m.leaf.thread)).leaf.path;
  const before = [...provider.parse(tree, null)].find(r => r.text === 'LEAF_729');
  writeFileSync(leaf, readFileSync(leaf, 'utf8').replace('LEAF_729', 'LEAF_730'));
  const changed = provider.discover({ lastCursor: key => units.find(u => u.key === key)?.meta.cursor, changedPaths: [leaf] });
  assert.deepEqual(changed.map(u => u.sessionId), [tree.sessionId]);
  assert.deepEqual([...provider.parse(changed[0], null)].filter(r => r.role === 'assistant' && r.content_type === 'text' && r.text).map(r => r.text).sort(),
    ['BRANCH_729', 'LEAF_730', 'ROOT_729']);
  assert.equal(provider.raw({ session: { id: tree.sessionId }, messageUuid: before.uuid, agentId: before.agent_id,
    source: 'traex', cursor: tree.meta.cursor }), null);
});

// Three observed 0.219.0 windows with redacted messages. The original
// exclusive ordinals are retained and byte offsets reflect the reduced rows.
test('TRAE follows the selected window across a rewind and never publishes a broken prefix', () => {
  const root = makeTempDir('obelisk-traex-paginated-history-');
  const dir = join(root, 'sessions');
  cpSync(new URL('./fixtures/traex/paginated-history/', import.meta.url), dir, { recursive: true });
  const [base, middle, last] = readdirSync(dir).sort();
  const state = new DatabaseSync(join(root, 'state_5.sqlite'));
  try {
    state.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)');
    const thread = JSON.parse(readFileSync(join(dir, base), 'utf8').split('\n')[0]).payload.id;
    const select = file => state.prepare('INSERT OR REPLACE INTO threads VALUES (?,?)')
      .run(thread, join(dir, file));
    const provider = createBuiltinProviderRegistry({ traex: root }, {
      openTraexDatabase: openTraexDatabaseWithNodeSqlite,
    }).get('traex');
    const ctx = { lastCursor: () => null };
    select(last);
    const [unit] = provider.discover(ctx);
    assert.equal(basename(unit.key), last);
    const texts = u => [...provider.parse(u, null)].filter(r => r.kind === 'message').map(r => r.text);
    assert.deepEqual(texts(unit), ['sample 14', 'sample 945', 'sample 986']);
    select(middle);
    const [rewound] = provider.discover(ctx);
    assert.deepEqual(texts(rewound), ['sample 14', 'sample 945', 'sample 975']);
    select(last);
    const indexedSessions = () => [{ sessionId: unit.sessionId, jsonlPath: rewound.key }];
    assert.equal(provider.discover({ indexedSessions, lastCursor: () => unit.meta.cursor }).length, 1);
    unlinkSync(join(dir, base));
    const retained = [];
    assert.deepEqual(provider.discover({ ...ctx, indexedSessions, retainSession: id => retained.push(id) }), []);
    assert.deepEqual(retained, [unit.sessionId]);
  } finally { state.close(); }
});

test('TRAE CLI retains the indexed root if an intermediate agent goes missing', () => {
  const { provider, units } = setup();
  const tree = units.find(u => u.meta.members.length === 3);
  const branch = tree.meta.members.find(m => m.leaf.parent && tree.meta.members.some(c => c.leaf.parent === m.leaf.thread));
  unlinkSync(branch.leaf.path);
  const retained = new Set();
  const plan = provider.discover({
    lastCursor: () => null,
    indexedSessions: () => [{ sessionId: tree.sessionId, jsonlPath: tree.key }],
    retainSession: id => retained.add(id),
  });
  assert.ok(retained.has(tree.sessionId));
  assert.deepEqual(plan.map(u => u.sessionId), units.filter(u => u !== tree).map(u => u.sessionId));
});
