// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// A Claude project directory can outlive its main transcript: automated runs
// leave `<project>/<sessionId>/subagents/*.jsonl` behind after the parent
// `<sessionId>.jsonl` is cleaned up. Those subagent transcripts are the only
// surviving witness of the session, so they must publish the session row —
// otherwise their messages are indexed but unreachable from the catalogue,
// session detail, and every statement that joins sessions.
//
// The second half pins the title backfill that gives untitled sessions
// (older transcripts, reconstructed subagent-only sessions) a browsable name
// without ever overwriting a real title.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, chmodSync, symlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { parse, createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { persist } from '../packages/core/src/persist.ts';
import {
  backfillSessionTitles,
  refreshSessionProjectPaths,
  repairOrphanedSessionMetadata,
} from '../packages/core/src/index-finalize.ts';
import { runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

const PROJECT = '-tmp-obelisk-project';
const SESSION_ID = 'sid-orphan';

function message(uuid, text, { role = 'user', timestamp = '2026-06-10T10:00:00Z', cwd = '/work/project' } = {}) {
  return { uuid, type: role, timestamp, cwd, message: { role, content: text } };
}

function writeSubagentTranscript(root, agentId, lines) {
  const sessionDir = join(root, PROJECT, SESSION_ID);
  mkdirSync(join(sessionDir, 'subagents'), { recursive: true });
  const path = join(sessionDir, 'subagents', `${agentId}.jsonl`);
  writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

function writeMainTranscript(root, lines) {
  const path = join(root, PROJECT, `${SESSION_ID}.jsonl`);
  mkdirSync(join(root, PROJECT), { recursive: true });
  writeFileSync(path, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return path;
}

function subagentUnit(path, agentId) {
  return {
    key: path,
    sessionId: SESSION_ID,
    project: PROJECT,
    isSubagent: true,
    agentId,
  };
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) { values.push(step.value); step = gen.next(); }
  return values;
}

function sessionRecords(values) {
  return values.filter(record => record.kind === 'session');
}

test('an orphaned subagent transcript publishes the session row', () => {
  const root = makeTempDir('obelisk-orphan-subagent-');
  const path = writeSubagentTranscript(root, 'agent-a', [
    message('sa-1', 'explore the repo'),
    message('sa-2', 'found it', { role: 'assistant' }),
  ]);

  const sessions = sessionRecords(drain(parse(subagentUnit(path, 'agent-a'), null)));

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, SESSION_ID);
  assert.equal(sessions[0].project, PROJECT);
  // The main transcript is gone, so the row points at the path it used to have:
  // `raw` still resolves subagent rows from `<project>/<sessionId>/subagents/`.
  assert.equal(sessions[0].jsonl_path, join(root, PROJECT, `${SESSION_ID}.jsonl`));
  assert.equal(sessions[0].message_count, 2);
  // A fresh unit must also be valid direct canonical detail input.
  assert.equal(sessions[0].countMode, 'total');
  // Nothing in the source names it; the backfill supplies a title later.
  assert.equal(sessions[0].title, null);
});

test('a subagent transcript stays out of the sessions table while its main transcript exists', () => {
  const root = makeTempDir('obelisk-live-subagent-');
  const path = writeSubagentTranscript(root, 'agent-a', [message('sa-1', 'explore the repo')]);
  writeMainTranscript(root, [message('main-1', 'kick off the run')]);

  const sessions = sessionRecords(drain(parse(subagentUnit(path, 'agent-a'), null)));

  assert.deepEqual(sessions, []);
});

test('an unrecognized transcript layout is never treated as orphaned', () => {
  const root = makeTempDir('obelisk-flat-subagent-');
  const path = join(root, 'agent-flat.jsonl');
  writeFileSync(path, `${JSON.stringify(message('flat-1', 'no subagents directory'))}\n`);

  // No `/subagents/` segment means the owning session file cannot be derived,
  // so the adapter must not invent a "missing" parent.
  const sessions = sessionRecords(drain(parse(subagentUnit(path, 'agent-flat'), null)));

  assert.deepEqual(sessions, []);
});

test('orphaned subagent messages land in one browsable session row', () => {
  const root = makeTempDir('obelisk-orphan-persist-');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);

  const first = writeSubagentTranscript(root, 'agent-a', [
    message('sa-1', 'first line of the run\nsecond line', { timestamp: '2026-06-10T10:00:00Z' }),
    message('sa-2', 'work in progress', { role: 'assistant', timestamp: '2026-06-10T10:00:01Z' }),
  ]);
  const second = writeSubagentTranscript(root, 'agent-b', [
    message('sb-1', 'another branch', { timestamp: '2026-06-10T10:02:00Z' }),
  ]);

  persist(db, subagentUnit(first, 'agent-a'), parse(subagentUnit(first, 'agent-a'), null));
  persist(db, subagentUnit(second, 'agent-b'), parse(subagentUnit(second, 'agent-b'), null));
  repairOrphanedSessionMetadata(db);
  refreshSessionProjectPaths(db, new Set([SESSION_ID]));

  const row = db.prepare('SELECT * FROM sessions WHERE id = ?').get(SESSION_ID);
  assert.ok(row, 'the session must exist even though no main transcript does');
  assert.equal(row.message_count, 3);
  assert.equal(row.project, PROJECT);
  assert.equal(row.project_path, '/work/project');
  assert.equal(row.started_at, '2026-06-10T10:00:00.000Z');
  assert.equal(row.ended_at, '2026-06-10T10:02:00.000Z');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(SESSION_ID).n, 3);

  assert.equal(backfillSessionTitles(db), 1);
  assert.equal(
    db.prepare('SELECT title FROM sessions WHERE id = ?').get(SESSION_ID).title,
    'first line of the run',
  );
  db.close();
});

test('title backfill fills blanks only, truncates, and skips message-less sessions', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const insertSession = db.prepare('INSERT INTO sessions (id, title, source) VALUES (?, ?, ?)');
  const insertMessage = db.prepare(`
    INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, source)
    VALUES (?, ?, 'user', ?, 'user', ?, 'text', 'claude')
  `);

  insertSession.run('titled', 'Real title', 'claude');
  insertMessage.run('m-titled', 'titled', '2026-08-31T00:00:00Z', 'should not win');

  insertSession.run('blank-title', '   ', 'claude');
  insertMessage.run('m-blank', 'blank-title', '2026-08-31T00:00:01Z', '  \n  first real line  \nsecond');

  insertSession.run('long-title', null, 'claude');
  const longLine = 'x'.repeat(140);
  insertMessage.run('m-long', 'long-title', '2026-08-31T00:00:02Z', `${longLine}\ntail`);

  // Runtime plumbing is skipped: the slash command is not what the session was about.
  insertSession.run('wrapped', null, 'claude');
  insertMessage.run('m-wrap-1', 'wrapped', '2026-08-31T00:00:03Z', '<command-name>/clear</command-name>');
  insertMessage.run(
    'm-wrap-2', 'wrapped', '2026-08-31T00:00:04Z',
    '<user_info>\nPlatform: darwin\n</user_info>\n实现歌房增量报表',
  );

  // Nothing but plumbing: stay untitled rather than invent a name.
  insertSession.run('all-plumbing', null, 'claude');
  insertMessage.run('m-plumb-1', 'all-plumbing', '2026-08-31T00:00:05Z', 'Warmup');
  insertMessage.run('m-plumb-2', 'all-plumbing', '2026-08-31T00:00:06Z', '<user_info>\nPlatform: darwin\n</user_info>');

  insertSession.run('no-messages', null, 'claude');

  assert.equal(backfillSessionTitles(db), 3);
  const title = id => db.prepare('SELECT title FROM sessions WHERE id = ?').get(id).title;
  assert.equal(title('titled'), 'Real title');
  assert.equal(title('blank-title'), 'first real line');
  assert.equal(title('long-title').length, 80);
  assert.equal(title('long-title').endsWith('…'), true);
  assert.equal(title('wrapped'), '实现歌房增量报表');
  assert.equal(title('all-plumbing'), null);
  assert.equal(title('no-messages'), null);

  // Idempotent: a second pass finds nothing left to fill.
  assert.equal(backfillSessionTitles(db), 0);
  db.close();
});

test('a replayed orphan unit recovers its count instead of growing it', () => {
  // Fresh per-unit totals do not double-count a replay. Finalization still
  // reconciles a multi-unit orphan family after all siblings are committed.
  const root = makeTempDir('obelisk-orphan-replay-');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);

  const first = writeSubagentTranscript(root, 'agent-a', [
    message('sa-1', 'first line of the run', { timestamp: '2026-06-10T10:00:00Z' }),
    message('sa-2', 'work in progress', { role: 'assistant', timestamp: '2026-06-10T10:00:01Z' }),
  ]);
  const unit = subagentUnit(first, 'agent-a');
  persist(db, unit, parse(unit, null));
  assert.equal(db.prepare('SELECT message_count FROM sessions WHERE id = ?').get(SESSION_ID).message_count, 2);

  // Same unit replayed from scratch, exactly what a marker bump produces.
  persist(db, unit, parse(unit, null));
  const drifted = db.prepare('SELECT message_count FROM sessions WHERE id = ?').get(SESSION_ID).message_count;
  assert.equal(drifted, 2, 'a fresh replay restates its per-unit total');

  assert.equal(repairOrphanedSessionMetadata(db), 0);
  assert.equal(db.prepare('SELECT message_count FROM sessions WHERE id = ?').get(SESSION_ID).message_count, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(SESSION_ID).n, 2);

  // Idempotent: a second pass has nothing left to correct.
  assert.equal(repairOrphanedSessionMetadata(db), 0);
  db.close();
});


function capturedMessage(uuid, text) {
  const record = JSON.parse(readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8').trim().split('\n').at(-1));
  record.uuid = uuid;
  record.message.content = text;
  return record;
}

test('fresh orphan discover and parse preserve direct canonical detail through SQLite', () => {
  const root = makeTempDir('obelisk-orphan-canonical-');
  const projects = join(root, 'projects');
  const captured = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8').trim().split('\n').at(-1);
  writeSubagentTranscript(projects, 'agent-a', [JSON.parse(captured)]);
  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  const unit = units[0];
  assert.equal(unit.meta.kind, 'orphan-family');
  const records = [...provider.parse(unit, null)];
  const direct = assembleSessionDetail(records);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    persist(db, unit, provider.parse(unit, null));
    const roundtrip = assembleSessionDetail({
      session: db.prepare('SELECT * FROM sessions').get(),
      messages: db.prepare('SELECT * FROM messages').all(),
      toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
      toolResults: db.prepare('SELECT * FROM tool_results').all(),
      subagents: db.prepare('SELECT * FROM subagents').all(),
    });
    assert.deepEqual(roundtrip, direct);
  } finally { db.close(); }
});

test('an ancestor named subagents does not turn a live session into an orphan', () => {
  const root = makeTempDir('obelisk-orphan-ancestor-');
  const projects = join(root, 'subagents', '.claude', 'projects');
  const path = writeSubagentTranscript(projects, 'agent-a', [capturedMessage('child', 'child text')]);
  writeMainTranscript(projects, [capturedMessage('main', 'main text')]);
  const provider = createClaudeProvider({ rootDir: join(root, 'subagents', '.claude') });
  const unit = provider.discover({ lastCursor: () => null }).find(unit => unit.key === path);
  assert.ok(unit);
  assert.deepEqual(sessionRecords([...provider.parse(unit, null)]), []);
});

test('an inaccessible main transcript is not absence and keeps its authoritative count', { skip: process.platform === 'win32' }, () => {
  const root = makeTempDir('obelisk-orphan-denied-');
  const path = writeSubagentTranscript(root, 'agent-a', [capturedMessage('child', 'child text')]);
  const targetDir = join(root, 'restricted');
  mkdirSync(targetDir);
  const target = join(targetDir, 'actual.jsonl');
  writeFileSync(target, JSON.stringify(capturedMessage('main', 'main text')) + '\n');
  const main = join(root, PROJECT, `${SESSION_ID}.jsonl`);
  symlinkSync(target, main);
  chmodSync(targetDir, 0);
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => statSync(main), { code: 'EACCES' });
    const unit = subagentUnit(path, 'agent-a');
    assert.deepEqual(sessionRecords([...parse(unit, null)]), []);
    db.exec(SCHEMA);
    db.prepare('INSERT INTO sessions(id,message_count,jsonl_path,source) VALUES(?,?,?,?)').run(SESSION_ID, 20, main, 'claude');
    persist(db, unit, parse(unit, null));
    assert.equal(repairOrphanedSessionMetadata(db), 0);
    assert.equal(db.prepare('SELECT message_count FROM sessions').get().message_count, 20);
  } finally { chmodSync(targetDir, 0o700); db.close(); }
});

test('metadata-only orphan input stays untitled and a returning main transcript owns its count again', () => {
  const root = makeTempDir('obelisk-orphan-return-');
  const path = writeSubagentTranscript(root, 'agent-a', [capturedMessage('child', 'child text')]);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    persist(db, subagentUnit(path, 'agent-a'), parse(subagentUnit(path, 'agent-a'), null));
    db.exec("UPDATE messages SET is_meta=1");
    assert.equal(backfillSessionTitles(db), 0);
    assert.equal(db.prepare('SELECT title FROM sessions').get().title, null);
    const main = writeMainTranscript(root, [capturedMessage('main', 'main text')]);
    const unit = { key: main, sessionId: SESSION_ID, project: PROJECT };
    persist(db, unit, parse(unit, null));
    assert.equal(repairOrphanedSessionMetadata(db), 0);
    assert.equal(db.prepare('SELECT message_count FROM sessions').get().message_count, 1);
  } finally { db.close(); }
});

test('orphan sibling families have identical direct and finalized SQLite counts and retry damaged sources', () => {
  const root = makeTempDir('obelisk-orphan-family-');
  const projects = join(root, 'projects');
  const first = writeSubagentTranscript(projects, 'agent-a', [capturedMessage('a1', 'first'), capturedMessage('a2', 'second')]);
  const second = writeSubagentTranscript(projects, 'agent-b', [capturedMessage('b1', 'third')]);
  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  const unit = units[0];
  const direct = assembleSessionDetail([...provider.parse(unit, null)]);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    const cursor = persist(db, unit, provider.parse(unit, null));
    assert.equal(repairOrphanedSessionMetadata(db), 0);
    const roundtrip = () => assembleSessionDetail({
      session: db.prepare('SELECT * FROM sessions').get(),
      messages: db.prepare('SELECT * FROM messages').all(),
      subagents: db.prepare('SELECT * FROM subagents').all(),
    });
    assert.equal(direct.session.message_count, 3);
    assert.deepEqual(roundtrip(), direct);
    const context = { lastCursor: key => key === unit.key ? cursor : null };
    assert.deepEqual(provider.discover(context), []);
    writeFileSync(second, JSON.stringify(capturedMessage('b1', 'third updated')) + '\n');
    const changed = provider.discover({ ...context, changedPaths: [second] });
    assert.equal(changed.length, 1);
    const stableBytes = readFileSync(second);
    writeFileSync(second, 'invalid completed line\n');
    assert.throws(() => [...provider.parse(changed[0], cursor)], /snapshot|transcript/i);
    assert.deepEqual(roundtrip(), direct, 'failed source verification publishes no destructive records');
    writeFileSync(second, stableBytes);
    const retry = provider.discover(context)[0];
    const next = persist(db, retry, provider.parse(retry, cursor));
    assert.ok(next);
    assert.equal(db.prepare('SELECT message_count FROM sessions').get().message_count, 3);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE text=?').get('third updated').n, 1);
    assert.equal(readFileSync(first, 'utf8').includes('first'), true);
  } finally { db.close(); }
});

const DAMAGED_ORPHAN_LINE = '{"type":"assistant","mess';

function orphanSubagentRecord(sessionId, uuid, text, timestamp) {
  return {
    ...capturedMessage(uuid, text),
    sessionId,
    isSidechain: true,
    agentId: 'agent-demo',
    timestamp,
  };
}

function orphanDamagedState(home, messageUuid) {
  const script = join(home, 'state.js');
  writeFileSync(script, `return {
    sessions: sql("SELECT session_id, COUNT(*) AS n FROM messages GROUP BY session_id ORDER BY session_id"),
    counts: sql("SELECT id, message_count FROM sessions ORDER BY id"),
    rawLine: raw(${JSON.stringify(messageUuid)})?.text ?? null,
  };`);
  const result = runCli(['--query', script], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return { ...JSON.parse(result.stdout), stderr: result.stderr };
}

test('one damaged terminated line in an orphaned subagent transcript does not stop --build from publishing', () => {
  const home = makeTempDir('obelisk-orphan-damaged-build-');
  const healthyId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const orphanId = 'bbbbbbbb-2222-4222-8222-222222222222';
  seedLocalClaudeSession(home, { projectSlug: PROJECT, sessionId: healthyId });

  const subagentsDir = join(home, '.claude', 'projects', PROJECT, orphanId, 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  const first = orphanSubagentRecord(orphanId, 'bbbbbbbb-0000-4000-8000-000000000001', 'before damaged line', '2026-09-14T18:00:48.000Z');
  const second = orphanSubagentRecord(orphanId, 'bbbbbbbb-0000-4000-8000-000000000002', 'after damaged line', '2026-09-14T18:00:50.000Z');
  const sibling = {
    ...orphanSubagentRecord(orphanId, 'bbbbbbbb-0000-4000-8000-000000000003', 'healthy sibling line', '2026-09-14T18:00:52.000Z'),
    agentId: 'agent-peer',
  };
  writeFileSync(
    join(subagentsDir, 'agent-demo.jsonl'),
    `${[JSON.stringify(first), DAMAGED_ORPHAN_LINE, JSON.stringify(second)].join('\n')}\n`,
  );
  writeFileSync(join(subagentsDir, 'agent-peer.jsonl'), `${JSON.stringify(sibling)}\n`);

  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  assert.deepEqual(orphanDamagedState(home, second.uuid), {
    sessions: [
      { session_id: healthyId, n: 2 },
      { session_id: orphanId, n: 3 },
    ],
    counts: [
      { id: healthyId, message_count: 2 },
      { id: orphanId, message_count: 3 },
    ],
    rawLine: JSON.stringify(second),
    stderr: '',
  });
});

test('an indexed orphan subagent family keeps updating after a damaged terminated line, and a rebuild agrees', () => {
  const home = makeTempDir('obelisk-orphan-damaged-append-');
  const orphanId = 'cccccccc-3333-4333-8333-333333333333';
  const subagentsDir = join(home, '.claude', 'projects', PROJECT, orphanId, 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  const file = join(subagentsDir, 'agent-demo.jsonl');
  const first = orphanSubagentRecord(orphanId, 'cccccccc-0000-4000-8000-000000000001', 'first orphan turn', '2026-09-14T18:01:00.000Z');
  const second = orphanSubagentRecord(orphanId, 'cccccccc-0000-4000-8000-000000000002', 'second orphan turn', '2026-09-14T18:01:02.000Z');
  writeFileSync(file, `${JSON.stringify(first)}\n`);

  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.deepEqual(orphanDamagedState(home, first.uuid).sessions, [{ session_id: orphanId, n: 1 }]);

  appendFileSync(file, `${[DAMAGED_ORPHAN_LINE, JSON.stringify(second)].join('\n')}\n`);
  const updated = orphanDamagedState(home, second.uuid);
  assert.deepEqual(updated, {
    sessions: [{ session_id: orphanId, n: 2 }],
    counts: [{ id: orphanId, message_count: 2 }],
    rawLine: JSON.stringify(second),
    stderr: '',
  });

  assert.equal(runCli(['--build'], { home }).status, 0);
  assert.deepEqual(orphanDamagedState(home, second.uuid), updated);
});

test('an orphan subagent transcript with no valid JSON or an unterminated damaged tail still fails closed', () => {
  const root = makeTempDir('obelisk-orphan-unterminated-tail-');
  const subagentsDir = join(root, 'projects', PROJECT, SESSION_ID, 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  const file = join(subagentsDir, 'agent-demo.jsonl');
  const first = orphanSubagentRecord(SESSION_ID, 'dddddddd-0000-4000-8000-000000000001', 'complete first line', '2026-09-14T18:02:00.000Z');
  const second = orphanSubagentRecord(SESSION_ID, 'dddddddd-0000-4000-8000-000000000002', 'completed tail line', '2026-09-14T18:02:02.000Z');
  const provider = createClaudeProvider({ rootDir: root });

  // Only a damaged terminated line (no valid JSON at all): must still fail closed.
  writeFileSync(file, `${DAMAGED_ORPHAN_LINE}\n`);
  const [allDamaged] = provider.discover({ lastCursor: () => null });
  assert.ok(allDamaged);
  assert.throws(() => [...provider.parse(allDamaged, null)], /Orphan transcript has no stable records/);

  // Unterminated invalid tail after a valid line: write may still be in progress.
  writeFileSync(file, `${JSON.stringify(first)}\n${DAMAGED_ORPHAN_LINE}`);
  const [unit] = provider.discover({ lastCursor: () => null });
  assert.ok(unit);
  assert.throws(() => [...provider.parse(unit, null)], /Incomplete orphan transcript/);

  // Once the damaged line is terminated and followed by a valid line, it parses cleanly
  // and direct canonical assembly matches SQLite round-trip.
  appendFileSync(file, `\n${JSON.stringify(second)}\n`);
  const [retried] = provider.discover({ lastCursor: () => null });
  const records = [...provider.parse(retried, null)];
  const direct = assembleSessionDetail(records);
  assert.equal(direct.session.message_count, 2);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SCHEMA);
    persist(db, retried, provider.parse(retried, null));
    const roundtrip = assembleSessionDetail({
      session: db.prepare('SELECT * FROM sessions').get(),
      messages: db.prepare('SELECT * FROM messages').all(),
      subagents: db.prepare('SELECT * FROM subagents').all(),
    });
    assert.deepEqual(roundtrip, direct);
  } finally { db.close(); }
});
