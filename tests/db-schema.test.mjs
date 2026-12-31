// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

import { extractContentType, extractMessageIsMeta } from '../packages/core/src/db.ts';
import { migrateCoreSchemaColumns } from '../packages/core/src/schema-migrations.ts';
import { createQueryApi } from '../packages/core/src/query.ts';

async function readExecutableSchema() {
  return readFile(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
}

async function readSchemaReference() {
  return readFile(new URL('../skill-doc/references/schema.md', import.meta.url), 'utf8');
}

async function readApiReference() {
  return readFile(new URL('../skill-doc/references/api-reference.md', import.meta.url), 'utf8');
}

async function readSkill() {
  return readFile(new URL('../skill-doc/SKILL.md', import.meta.url), 'utf8');
}

test('db module loads the executable schema from packages/core/src/schema.sql', async () => {
  const source = await readFile(new URL('../packages/core/src/db.ts', import.meta.url), 'utf8');

  assert.match(source, /schema\.sql/);
  assert.doesNotMatch(source, /CREATE TABLE IF NOT EXISTS sessions/);
});

test('memories schema indexes common recall filters', async () => {
  const source = await readExecutableSchema();

  assert.match(source, /CREATE INDEX IF NOT EXISTS idx_memories_project ON memories\(project\)/);
  assert.match(source, /CREATE INDEX IF NOT EXISTS idx_memories_session ON memories\(session_id\)/);
  assert.match(source, /CREATE INDEX IF NOT EXISTS idx_memories_created ON memories\(created_at\)/);
  assert.match(source, /CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS memories_fts_ai AFTER INSERT ON memories/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS memories_fts_au AFTER UPDATE ON memories/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS memories_fts_ad AFTER DELETE ON memories/);
});

test('messages schema stores the raw content block type', async () => {
  const source = await readExecutableSchema();

  assert.match(source, /content_type TEXT/);
  assert.match(source, /is_meta INTEGER DEFAULT 0/);
  assert.match(source, /CREATE INDEX IF NOT EXISTS idx_messages_usage_day/);
  assert.match(source, /CREATE INDEX IF NOT EXISTS idx_messages_turn_duration/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages/);
  assert.match(source, /CREATE VIRTUAL TABLE IF NOT EXISTS tool_errors_fts USING fts5/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS tool_errors_fts_ai AFTER INSERT ON tool_results/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS tool_errors_fts_ad AFTER DELETE ON tool_results/);
  assert.match(source, /CREATE TRIGGER IF NOT EXISTS tool_errors_fts_au AFTER UPDATE ON tool_results/);
});

test('usage indexes accept provider timestamps without normalizing them', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readExecutableSchema());
    db.prepare(`
      INSERT INTO messages (uuid, timestamp, input_tokens, source)
      VALUES (?, ?, ?, ?)
    `).run('raw-timestamp', 'now', 1, 'claude');

    assert.equal(
      db.prepare("SELECT timestamp FROM messages WHERE uuid='raw-timestamp'").get().timestamp,
      'now',
    );
  } finally {
    db.close();
  }
});

test('summaries preserve usage from provider-owned summary model calls', async () => {
  const source = await readExecutableSchema();

  assert.match(source, /summaries \([\s\S]*visibility TEXT DEFAULT 'visible'[\s\S]*input_tokens INTEGER, output_tokens INTEGER/);
  assert.match(source, /index_state \([\s\S]*cursor TEXT/);
});

test('additive migrations preserve old index state and summary rows while adding canonical fields', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE index_state (
        jsonl_path TEXT PRIMARY KEY, mtime REAL, lines_processed INTEGER
      );
      CREATE TABLE summaries (
        id TEXT PRIMARY KEY, session_id TEXT, timestamp TEXT,
        source TEXT, content TEXT
      );
      INSERT INTO index_state VALUES ('unit', 12, 3);
      INSERT INTO summaries VALUES ('summary', 'session', NULL, 'legacy', 'kept');
    `);

    migrateCoreSchemaColumns(db);
    assert.equal(db.prepare("SELECT replay_required FROM index_state WHERE jsonl_path='unit'").get().replay_required, 0);
    assert.equal(
      db.prepare("SELECT cursor FROM index_state WHERE jsonl_path='unit'").get().cursor,
      null,
    );
    assert.deepEqual(
      { ...db.prepare("SELECT content,visibility FROM summaries WHERE id='summary'").get() },
      { content: 'kept', visibility: 'visible' },
    );
  } finally {
    db.close();
  }
});

test('adding the harness kind and session starter leaves stored rows as they are, with no value', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, source TEXT DEFAULT 'claude');
      CREATE TABLE messages (uuid TEXT PRIMARY KEY, session_id TEXT, role TEXT, text TEXT, is_meta INTEGER DEFAULT 0);
      INSERT INTO sessions (id, title) VALUES ('old-session', 'Before the fields');
      INSERT INTO messages VALUES ('old-meta', 'old-session', 'user', '<system-reminder>x</system-reminder>', 1);
    `);

    migrateCoreSchemaColumns(db);
    assert.deepEqual(
      { ...db.prepare("SELECT text, is_meta, harness_kind FROM messages WHERE uuid='old-meta'").get() },
      { text: '<system-reminder>x</system-reminder>', is_meta: 1, harness_kind: null },
    );
    assert.deepEqual(
      { ...db.prepare("SELECT title, started_by FROM sessions WHERE id='old-session'").get() },
      { title: 'Before the fields', started_by: null },
    );
    migrateCoreSchemaColumns(db);
  } finally {
    db.close();
  }
});

test('tool results schema indexes live session patch lookups', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readExecutableSchema());
    const plan = db.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM tool_results WHERE session_id = ?',
    ).all('session-1');

    assert.ok(
      plan.some(row => /USING INDEX idx_tr_session/.test(String(row.detail))),
      `expected idx_tr_session lookup, got: ${plan.map(row => row.detail).join('; ')}`,
    );
  } finally {
    db.close();
  }
});

test('tool results schema limits failure scans to failure rows', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readExecutableSchema());
    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT tr.*
      FROM tool_results tr
      LEFT JOIN messages rm ON rm.uuid=tr.message_uuid
      LEFT JOIN tool_calls tc ON tc.id=tr.tool_use_id
      LEFT JOIN messages cm ON cm.uuid=tc.message_uuid
      LEFT JOIN sessions s ON s.id=tr.session_id
      WHERE (tr.is_error = 1 OR tr.content LIKE 'Exit code %')
        AND COALESCE(rm.visibility,'visible')='visible'
        AND COALESCE(cm.visibility,'visible')='visible'
        AND COALESCE(s.source, 'claude') = ?
      ORDER BY rm.timestamp DESC
      LIMIT ?
    `).all('codex', 50);

    assert.ok(
      plan.some(row => /USING INDEX idx_tr_failure_session/.test(String(row.detail))),
      `expected partial failure index, got: ${plan.map(row => row.detail).join('; ')}`,
    );
  } finally {
    db.close();
  }
});

test('failure index preserves NULL-source compatibility and visibility in the production helper', async () => {
  const schema = await readExecutableSchema();
  const outputs = [];
  for (const indexed of [false, true]) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schema);
      if (!indexed) db.exec('DROP INDEX idx_tr_failure_session');
      db.exec(`
        INSERT INTO sessions (id, source) VALUES ('legacy', NULL), ('codex', 'codex');
        INSERT INTO messages (uuid, session_id, timestamp, visibility) VALUES
          ('visible', 'legacy', '2026-09-01T00:00:00.000Z', 'visible'),
          ('inactive', 'legacy', '2026-09-02T00:00:00.000Z', 'inactive'),
          ('hidden', 'legacy', '2026-09-03T00:00:00.000Z', 'hidden');
        INSERT INTO tool_results (tool_use_id, session_id, message_uuid, content, is_error) VALUES
          ('null-source', 'legacy', 'visible', 'failed', 1),
          ('missing-session', 'absent', NULL, 'Exit code 1', 0),
          ('codex-error', 'codex', NULL, 'failed', 1),
          ('inactive-error', 'legacy', 'inactive', 'failed', 1),
          ('hidden-error', 'legacy', 'hidden', 'failed', 1),
          ('success', 'legacy', 'visible', 'ok', 0);
      `);
      const api = createQueryApi(db);
      const ids = opts => api.failures(opts).map(row => row.result.tool_use_id);
      assert.deepEqual(ids({ source: 'claude' }), ['null-source', 'missing-session']);
      assert.deepEqual(ids({ source: 'codex' }), ['codex-error']);
      assert.deepEqual(ids({ source: 'claude', includeInactive: true }),
        ['inactive-error', 'null-source', 'missing-session']);
      assert.deepEqual(ids({ source: 'claude', sessionId: 'legacy', limit: 1 }), ['null-source']);
      outputs.push(api.failures({ source: 'claude', includeInactive: true }));
    } finally {
      db.close();
    }
  }
  assert.deepEqual(outputs[1], outputs[0], 'adding the index must not change returned evidence');
});

test('session detail queries use the visible main timeline index', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readExecutableSchema());
    const messagePlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT m.uuid FROM messages m
      WHERE m.session_id = ? AND m.agent_id IS NULL
        AND COALESCE(m.visibility, 'visible') = 'visible'
      ORDER BY m.timestamp, m.uuid
    `).all('session-1');
    const toolCallPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT tc.* FROM messages m
      CROSS JOIN tool_calls tc ON tc.message_uuid = m.uuid
      WHERE m.session_id = ? AND m.agent_id IS NULL
        AND COALESCE(m.visibility, 'visible') = 'visible'
        AND tc.session_id = ?
    `).all('session-1', 'session-1');
    const toolResultPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT tr.* FROM messages m
      CROSS JOIN tool_results tr ON tr.message_uuid = m.uuid
      WHERE m.session_id = ? AND m.agent_id IS NULL
        AND COALESCE(m.visibility, 'visible') = 'visible'
        AND tr.session_id = ?
    `).all('session-1', 'session-1');

    // idx_messages_main_timeline includes (visibility, agent_id) so SQLite
    // uses it as a COVERING INDEX even before ANALYZE populates sqlite_stat1.
    const details = plan => plan.map(row => String(row.detail));
    assert.ok(
      details(messagePlan).some(detail => /USING (?:COVERING )?INDEX idx_messages_main_timeline/.test(detail)),
      `expected main timeline index, got: ${details(messagePlan).join('; ')}`,
    );
    assert.ok(
      /USING (?:COVERING )?INDEX idx_messages_main_timeline/.test(details(toolCallPlan)[0])
        && details(toolCallPlan).some(detail => /USING INDEX idx_tc_message/.test(detail)),
      `expected main-timeline-first tool call lookup, got: ${details(toolCallPlan).join('; ')}`,
    );
    assert.ok(
      /USING (?:COVERING )?INDEX idx_messages_main_timeline/.test(details(toolResultPlan)[0])
        && details(toolResultPlan).some(detail => /USING INDEX idx_tr_message/.test(detail)),
      `expected main-timeline-first tool result lookup, got: ${details(toolResultPlan).join('; ')}`,
    );
  } finally {
    db.close();
  }
});

test('tool payload schema indexes subagent joins and guardian retractions', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readExecutableSchema());
    const toolCallJoinPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT tc.* FROM tool_calls tc
      JOIN messages m ON m.uuid = tc.message_uuid
      WHERE m.agent_id = ?
    `).all('agent-1');
    const toolResultJoinPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT tr.* FROM tool_results tr
      JOIN messages m ON m.uuid = tr.message_uuid
      WHERE m.agent_id = ?
    `).all('agent-1');
    const toolCallRetractionPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT rowid FROM tool_calls
      WHERE session_id = ? OR message_uuid IN (
        SELECT uuid FROM messages WHERE session_id = ? OR agent_id = ?
      )
    `).all('session-1', 'session-1', 'session-1');
    const toolResultRetractionPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT rowid FROM tool_results
      WHERE session_id = ? OR message_uuid IN (
        SELECT uuid FROM messages WHERE session_id = ? OR agent_id = ?
      )
    `).all('session-1', 'session-1', 'session-1');

    const details = plans => plans.map(row => String(row.detail));
    assert.ok(
      details(toolCallJoinPlan).some(detail => /USING INDEX idx_tc_message/.test(detail)),
      `expected indexed tool call join, got: ${details(toolCallJoinPlan).join('; ')}`,
    );
    assert.ok(
      details(toolResultJoinPlan).some(detail => /USING INDEX idx_tr_message/.test(detail)),
      `expected indexed tool result join, got: ${details(toolResultJoinPlan).join('; ')}`,
    );
    assert.ok(
      details(toolCallRetractionPlan).some(detail => /USING INDEX idx_tc_message/.test(detail)),
      `expected indexed tool call retraction, got: ${details(toolCallRetractionPlan).join('; ')}`,
    );
    assert.ok(
      details(toolResultRetractionPlan).some(detail => /USING INDEX idx_tr_message/.test(detail)),
      `expected indexed tool result retraction, got: ${details(toolResultRetractionPlan).join('; ')}`,
    );
  } finally {
    db.close();
  }
});

test('schema reference stays focused on raw SQL structure', async () => {
  const ref = await readSchemaReference();

  assert.ok(ref.split('\n').length < 420, 'schema.md should remain a quick SQL reference');
  assert.match(ref, /Raw SQL Quick Reference/i);
  assert.match(ref, /Claude Code, Codex, DeepSeek Harness, Kimi Code, OMP, and Pi/);
  assert.equal(
    ref.match(/Provider ID: `claude`, `codex`, `deepseek`, `kimi`, `omp`, or `pi`/g)?.length,
    2,
    'session and message source fields should document every provider',
  );
  assert.match(ref, /references\/api-reference\.md/);
  assert.match(ref, /sessions\.id\s+<--\s+messages\.session_id/);
  assert.match(ref, /tool_calls.*does not have timestamps/i);
  assert.match(ref, /COALESCE\(m\.is_meta, 0\) = 0/);
  assert.match(ref, /provider-attested superseded history/);
  assert.match(ref, /Exact opaque provider cursor/);
  assert.doesNotMatch(ref, /#### `summaries\(opts\?\)`/);
  assert.doesNotMatch(ref, /#### `raw\(uuid, opts\?\)`/);
});

test('api reference documents query helpers and current return fields', async () => {
  const ref = await readApiReference();

  assert.match(ref, /## Query API Reference/);
  assert.match(ref, /'claude' \| 'codex' \| 'deepseek' \| 'kimi' \| 'kiro' \| 'omp' \| 'pi'/);
  assert.doesNotMatch(ref, /"claude", "codex", or omitted/);
  assert.match(ref, /#### `summaries\(opts\?\)`/);
  assert.match(ref, /summary rows/i);
  assert.match(ref, /Inactive summaries describe work that was tried and[\s\S]*then superseded/);
  assert.match(ref, /session_title/);
  assert.match(ref, /opts\.branch/);
  assert.match(ref, /#### `raw\(uuid, opts\?\)`/);
  assert.match(ref, /original JSONL line/i);
  assert.match(ref, /opts\.offset/);
  assert.match(ref, /totalLength/);
  assert.match(ref, /hasMore/);
  assert.match(ref, /messageCount/);
  assert.match(ref, /#### `recent\(optsOrN\?\)` — deprecated compatibility alias/);
  assert.match(ref, /Compatibility alias for `sessions\(optsOrN\?\)`/);
  assert.doesNotMatch(ref, /a\.messages\.length/);
  assert.doesNotMatch(ref, /Rebuilt on each index pass/);
});

test('skill routes agents to the right reference document', async () => {
  const skill = await readSkill();

  assert.match(skill, /`antigravity`.*`claude`.*`codex`.*`deepseek`.*`kimi`.*`kiro`.*`omp`.*`opencode`.*`pi`/);
  assert.doesNotMatch(skill, /\brecent\(/);
  const routes = [
    ['references/api-reference.md', /helper/i],
    ['references/schema.md', /sql\(\)/i],
    ['references/recap/overview.md', /\/obelisk recap/i],
  ];
  for (const [path, trigger] of routes) {
    const route = skill.split('\n').find(line => line.startsWith('|')
      && line.includes(`](${path})`) && trigger.test(line.split('|')[1]));
    assert.ok(route, `${path} must have a task-specific disclosure trigger`);
    await readFile(new URL(`../skill-doc/${path}`, import.meta.url), 'utf8');
  }

  for (const removed of [
    'references/query-patterns.md',
    'references/retrieval-semantics.md',
    'references/pitfalls.md',
    'references/memory-workflow.md',
    'references/advanced-helpers.md',
  ]) {
    assert.ok(!skill.includes(removed), `SKILL.md must not reference removed ${removed}`);
    await assert.rejects(readFile(new URL(`../skill-doc/${removed}`, import.meta.url), 'utf8'));
  }

  // Core invariants stay in SKILL.md while detailed contracts live in api-reference.md.
  const api = await readApiReference();
  assert.match(api, /'claude'.*'codex'.*'deepseek'.*'kimi'.*'omp'.*'pi'/s);
  assert.match(skill, /is_invoking/);
  assert.match(skill, /COALESCE\(m\.is_meta, 0\) = 0/);
  assert.match(skill, /includeInactive: true/);
  assert.match(skill, /tool_calls.*tool_results.*no timestamp/i);
  assert.match(skill, /summaries\.source/);
  assert.match(skill, /\braw\(/);
});

test('extractContentType maps Claude content blocks to the message evidence type', () => {
  assert.equal(extractContentType('hello'), 'text');
  assert.equal(extractContentType([{ type: 'text', text: 'hello' }]), 'text');
  assert.equal(extractContentType([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'text');
  assert.equal(extractContentType([{ type: 'thinking', thinking: 'hidden reasoning' }]), 'thinking');
  assert.equal(extractContentType([{ type: 'tool_use', id: 'tool-1', name: 'Read', input: {} }]), 'tool_use');
  assert.equal(extractContentType([{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }]), 'tool_result');
  assert.equal(extractContentType([{ type: 'text', text: 'reply' }, { type: 'thinking', thinking: 'hmm' }]), 'unknown');
  assert.equal(extractContentType([{ type: 'text', text: 'reply' }, { type: 'tool_result', content: 'ok' }]), 'unknown');
  assert.equal(extractContentType(null), 'unknown');
});

test('extractMessageIsMeta marks injected and command-envelope messages', () => {
  assert.equal(extractMessageIsMeta({ isMeta: true, message: { content: 'caveat' } }, 'caveat'), 1);
  assert.equal(extractMessageIsMeta({ message: { isMeta: true, content: 'caveat' } }, 'caveat'), 1);
  assert.equal(extractMessageIsMeta(
    { message: { content: [{ type: 'text', text: '<command-name>/exit</command-name>' }] } },
    '<command-name>/exit</command-name>',
  ), 1);
  assert.equal(extractMessageIsMeta(
    { message: { content: [{ type: 'text', text: '<system-reminder>Keep answers concise</system-reminder>' }] } },
    '<system-reminder>Keep answers concise</system-reminder>',
  ), 1);
  assert.equal(extractMessageIsMeta(
    { message: { content: [{ type: 'text', text: '<local-command>git status</local-command>' }] } },
    '<local-command>git status</local-command>',
  ), 1);
  assert.equal(extractMessageIsMeta(
    { message: { content: [{ type: 'text', text: 'quoted <command-name>/exit</command-name>' }] } },
    'quoted <command-name>/exit</command-name>',
  ), 0);
  assert.equal(extractMessageIsMeta({ message: { content: 'normal user request' } }, 'normal user request'), 0);
});
