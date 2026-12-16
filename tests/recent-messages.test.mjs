// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createQueryApi } from '../packages/core/src/query.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');
const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function seedDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(SCHEMA);
  const insertSession = db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertSession.run('s-claude', 'Claude main', 'obelisk', '/tmp/obelisk', '2026-12-16T09:00:00.000Z', '2026-12-16T10:00:00.000Z', 'main', 20, 'claude');
  insertSession.run('s-codex', 'Codex other', 'obelisk', '/tmp/obelisk', '2026-12-16T09:00:00.000Z', '2026-12-16T10:00:00.000Z', 'main', 5, 'codex');

  const insertMsg = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, parent_uuid, timestamp, role, text, content_type,
      is_meta, visibility, model, is_sidechain, agent_id, source
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // 10 visible mainline text messages before the cutoff.
  for (let i = 1; i <= 10; i++) {
    const ts = `2026-12-16T09:00:${String(i * 2).padStart(2, '0')}.000Z`;
    const role = i % 2 === 1 ? 'user' : 'assistant';
    insertMsg.run(
      `m-${String(i).padStart(2, '0')}`,
      's-claude',
      role,
      null,
      ts,
      role,
      role === 'user' ? `第${i}轮问题：按路线A继续${i === 1 ? ' baseline-needle' : ''}` : `第${i}轮回答：已记录方案${i}`,
      'text',
      0,
      'visible',
      'claude-sonnet',
      0,
      null,
      'claude',
    );
  }

  // Noise rows interleaved near the tail that must be excluded by default:
  // - 50 tool_use / tool_result / thinking rows crowding the tail
  for (let i = 1; i <= 50; i++) {
    const contentType = i % 3 === 0 ? 'thinking' : i % 2 === 0 ? 'tool_result' : 'tool_use';
    const role = contentType === 'tool_result' ? 'user' : 'assistant';
    insertMsg.run(
      `noise-${String(i).padStart(2, '0')}`,
      's-claude',
      role,
      null,
      `2026-12-16T09:01:${String(i).padStart(2, '0')}.000Z`,
      role,
      contentType === 'thinking' ? `internal trace ${i}` : null,
      contentType,
      0,
      'visible',
      'claude-sonnet',
      0,
      null,
      'claude',
    );
  }

  // - Subagent, sidechain, meta, inactive, hidden, null-timestamp, cross-source, cross-session, boundary/future rows
  insertMsg.run('m-subagent', 's-claude', 'assistant', null, '2026-12-16T09:02:01.000Z', 'assistant', 'subagent text', 'text', 0, 'visible', null, 0, 'agent-1', 'claude');
  insertMsg.run('m-sidechain', 's-claude', 'assistant', null, '2026-12-16T09:02:02.000Z', 'assistant', 'sidechain text', 'text', 0, 'visible', null, 1, null, 'claude');
  insertMsg.run('m-meta', 's-claude', 'user', null, '2026-12-16T09:02:03.000Z', 'user', '<system-reminder>meta</system-reminder>', 'text', 1, 'visible', null, 0, null, 'claude');
  insertMsg.run('m-inactive', 's-claude', 'assistant', null, '2026-12-16T09:02:04.000Z', 'assistant', 'superseded branch', 'text', 0, 'inactive', null, 0, null, 'claude');
  insertMsg.run('m-hidden', 's-claude', 'assistant', null, '2026-12-16T09:02:05.000Z', 'assistant', 'hidden row', 'text', 0, 'hidden', null, 0, null, 'claude');
  insertMsg.run('m-null-ts', 's-claude', 'user', null, null, 'user', 'no timestamp', 'text', 0, 'visible', null, 0, null, 'claude');
  insertMsg.run('m-wrong-source', 's-claude', 'user', null, '2026-12-16T09:02:06.000Z', 'user', 'codex row inside claude session', 'text', 0, 'visible', null, 0, null, 'codex');
  insertMsg.run('m-other-session', 's-codex', 'user', null, '2026-12-16T09:02:07.000Z', 'user', 'other session row', 'text', 0, 'visible', null, 0, null, 'codex');
  insertMsg.run('m-at-cutoff', 's-claude', 'user', null, '2026-12-16T09:03:00.000Z', 'user', 'current prompt at cutoff', 'text', 0, 'visible', null, 0, null, 'claude');
  insertMsg.run('m-after-cutoff', 's-claude', 'assistant', null, '2026-12-16T09:03:01.000Z', 'assistant', 'future reply', 'text', 0, 'visible', null, 0, null, 'claude');

  db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
  return { db, api: createQueryApi(db) };
}

test('recentMessages() validates required, bounded, allowlisted, and synchronous options', t => {
  const { api } = seedDb(t);
  const validBefore = '2026-12-16T09:03:00.000Z';

  for (const bad of [undefined, null, 's-claude', 123, true, []]) {
    assert.throws(() => api.recentMessages(bad), TypeError);
  }
  assert.throws(
    () => api.recentMessages({ sessionId: 's-claude', before: validBefore, unknownOpt: true }),
    /recentMessages\(\) does not support option unknownOpt/,
  );

  for (const sessionId of [undefined, null, '', '   ', 123]) {
    assert.throws(
      () => api.recentMessages({ sessionId, before: validBefore }),
      /recentMessages\(\) sessionId must be a non-empty string/,
    );
  }

  for (const before of [
    undefined,
    null,
    '',
    '   ',
    12345,
    'not-a-timestamp',
    '2026-12-16',
    '2026-12-16T09:03:00',
    '2026-02-30T00:00:00Z',
    '2026-12-16T25:00:00Z',
    '2026-12-16T09:03:00+25:00',
  ]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before }),
      /recentMessages\(\) before must be a valid ISO timestamp string/,
    );
  }

  for (const limit of [0, -1, 21, 0.5, NaN, Infinity, '8', null]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before: validBefore, limit }),
      RangeError,
    );
  }

  for (const contentTypes of [null, 'text', [], [''], [123], ['not_a_content_type']]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before: validBefore, contentTypes }),
      /recentMessages\(\) contentTypes/,
    );
  }

  for (const roles of [null, 'user', [], [''], [123], ['not_a_role']]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before: validBefore, roles }),
      /recentMessages\(\) roles/,
    );
  }

  for (const source of [null, '', '   ', 123]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before: validBefore, source }),
      /recentMessages\(\) source must be a non-empty string/,
    );
  }

  for (const gate of [null, 'fn', 123, {}, []]) {
    assert.throws(
      () => api.recentMessages({ sessionId: 's-claude', before: validBefore, gate }),
      /recentMessages\(\) gate must be a function/,
    );
  }

  assert.throws(
    () => api.recentMessages({ sessionId: 's-claude', before: validBefore, gate: async () => true }),
    /recentMessages\(\) gate must be a synchronous function/,
  );
  assert.throws(
    () => api.recentMessages({ sessionId: 's-claude', before: validBefore, gate: () => Promise.resolve(true) }),
    /recentMessages\(\) gate must be a synchronous function/,
  );
});

test('recentMessages() protects against tool_use crowding, enforces mainline/visibility/source isolation, and orders chronologically', t => {
  const { api } = seedDb(t);
  const rows = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
  });

  // Default limit=8, default contentTypes=['text'], chronological order (oldest -> newest).
  assert.deepEqual(
    rows.map(r => r.uuid),
    ['m-03', 'm-04', 'm-05', 'm-06', 'm-07', 'm-08', 'm-09', 'm-10'],
  );
  assert.ok(rows.every(r => r.visibility === 'visible'));
  assert.ok(rows.every(r => r.content_type === 'text'));
  assert.ok(rows.every(r => r.agent_id === null));
  assert.ok(rows.every(r => r.is_meta === 0));
  assert.ok(rows.every(r => r.is_sidechain === 0));
  assert.ok(rows.every(r => r.source === 'claude'));
});

test('recentMessages() honors strict timestamp cutoff including zoned offsets and UUID tie-breaking', t => {
  const { db, api } = seedDb(t);
  // Insert equal-timestamp ties to pin deterministic (timestamp DESC, uuid DESC) truncation
  // followed by chronological ASC re-ordering.
  const insertTie = db.prepare(`
    INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, is_meta, visibility, is_sidechain, agent_id, source)
    VALUES (?, 's-claude', 'user', '2026-12-16T09:02:30.000Z', 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);
  insertTie.run('tie-a', 'tie a');
  insertTie.run('tie-b', 'tie b');
  insertTie.run('tie-c', 'tie c');

  // 17:02:30+08:00 == 09:02:30.000Z -> strictly `< before` excludes all ties at 09:02:30Z.
  const beforeTie = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T17:02:30+08:00',
    limit: 3,
  });
  assert.deepEqual(beforeTie.map(r => r.uuid), ['m-08', 'm-09', 'm-10']);

  // Limit 2 picks the 2 newest by (timestamp DESC, uuid DESC) -> tie-c, tie-b -> returned ascending: tie-b, tie-c.
  const atAfterTie = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:02:31Z',
    limit: 2,
  });
  assert.deepEqual(atAfterTie.map(r => r.uuid), ['tie-b', 'tie-c']);
});

test('recentMessages() supports explicit contentTypes, roles, source, max limit, and gate filtering', t => {
  const { api } = seedDb(t);

  const withThinking = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    contentTypes: ['thinking', 'tool_use'],
    limit: 4,
  });
  assert.deepEqual(withThinking.map(r => r.uuid), ['noise-45', 'noise-47', 'noise-48', 'noise-49']);

  const userOnly = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    roles: ['user'],
    limit: 20,
  });
  assert.deepEqual(userOnly.map(r => r.uuid), ['m-01', 'm-03', 'm-05', 'm-07', 'm-09']);

  // Cross-source filter against s-claude returns empty.
  assert.deepEqual(
    api.recentMessages({
      sessionId: 's-claude',
      before: '2026-12-16T09:03:00.000Z',
      source: 'codex',
    }),
    [],
  );

  // Target codex session succeeds when source matches or is omitted.
  assert.deepEqual(
    api.recentMessages({
      sessionId: 's-codex',
      before: '2026-12-16T09:03:00.000Z',
    }).map(r => r.uuid),
    ['m-other-session'],
  );

  // Gate filtering: keeps truthy candidates, returns [] when none pass.
  const gated = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    gate: m => m.role === 'user' && /第9轮/.test(m.text ?? ''),
  });
  assert.deepEqual(gated.map(r => r.uuid), ['m-09']);

  const rejectedAll = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    gate: () => false,
  });
  assert.deepEqual(rejectedAll, []);
});

test('recentMessages() leaves search() contract unchanged', t => {
  const { api } = seedDb(t);
  const hits = api.search('baseline-needle', { sessionId: 's-claude', limit: 5 });
  assert.ok(hits.length >= 1);
  assert.deepEqual(Object.keys(hits[0]).sort(), ['context', 'message', 'rank', 'session']);
  assert.equal(hits[0].message.uuid, 'm-01');
});

test('built CLI --query executes recentMessages() in node:vm including cross-realm arrow gate and isolation', () => {
  const home = makeTempDir('obelisk-recent-messages-cli-');
  const projectDir = join(home, '.claude', 'projects', 'demo');
  mkdirSync(projectDir, { recursive: true });
  const sample = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const assistantSample = readFileSync(new URL('./fixtures/claude/mid-turn-interject-redacted.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const userProto = sample.find(row => row.type === 'user');
  const assistantProto = assistantSample.find(row => row.type === 'assistant');

  const records = [
    {
      ...userProto,
      sessionId: 'cli-sess',
      uuid: 'cli-u1',
      parentUuid: null,
      cwd: '/tmp/demo',
      timestamp: '2026-12-16T08:00:00.000Z',
      message: { role: 'user', content: '之前那个方案按路线A推进' },
    },
    {
      ...assistantProto,
      sessionId: 'cli-sess',
      uuid: 'cli-a1',
      parentUuid: 'cli-u1',
      cwd: '/tmp/demo',
      timestamp: '2026-12-16T08:00:05.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: '好的，路线A已确认' }] },
    },
    // Tool-use crowding after text messages
    ...Array.from({ length: 12 }, (_, idx) => ({
      ...assistantProto,
      sessionId: 'cli-sess',
      uuid: `cli-tool-${idx}`,
      parentUuid: 'cli-a1',
      cwd: '/tmp/demo',
      timestamp: `2026-12-16T08:00:${String(10 + idx).padStart(2, '0')}.000Z`,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: `tu-${idx}`, name: 'Read', input: { file_path: '/tmp/a' } }],
      },
    })),
    // Sidechain & future prompt
    {
      ...assistantProto,
      sessionId: 'cli-sess',
      uuid: 'cli-sidechain',
      parentUuid: 'cli-a1',
      isSidechain: true,
      cwd: '/tmp/demo',
      timestamp: '2026-12-16T08:00:30.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: 'sidechain leak' }] },
    },
    {
      ...userProto,
      sessionId: 'cli-sess',
      uuid: 'cli-current',
      parentUuid: 'cli-a1',
      cwd: '/tmp/demo',
      timestamp: '2026-12-16T08:01:00.000Z',
      message: { role: 'user', content: '当前问题：按刚才说的改' },
    },
  ];
  writeFileSync(join(projectDir, 'cli-sess.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, `
    const cutoff = '2026-12-16T08:01:00.000Z';
    const windowAll = recentMessages({ sessionId: 'cli-sess', before: cutoff });
    const gateHit = recentMessages({
      sessionId: 'cli-sess',
      before: cutoff,
      gate: m => m.role === 'user' && /路线A/.test(m.text ?? ''),
    });
    const gateMiss = recentMessages({
      sessionId: 'cli-sess',
      before: cutoff,
      gate: m => /不存在的话题/.test(m.text ?? ''),
    });
    const contract = help('recentMessages');
    return {
      allIds: windowAll.map(m => m.uuid),
      hitIds: gateHit.map(m => m.uuid),
      missIds: gateMiss.map(m => m.uuid),
      contractOptions: contract.options,
    };
  `);

  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.deepEqual(JSON.parse(res.stdout), {
    allIds: ['cli-u1', 'cli-a1'],
    hitIds: ['cli-u1'],
    missIds: [],
    contractOptions: ['sessionId', 'before', 'limit', 'contentTypes', 'roles', 'source', 'gate'],
  });
});

test('recentMessages() orders and filters by provable UTC instant before LIMIT and excludes unparseable/zone-less timestamps', t => {
  const { db, api } = seedDb(t);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-utc', 'UTC test', 'obelisk', '/tmp/obelisk', '2026-12-16T08:00:00.000Z', '2026-12-16T12:00:00.000Z', 'main', 12, 'claude')
  `).run();

  const insertMsg = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-utc', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);

  // Eligible rows in mixed timestamp formats (T, space, offsets, varying fractional widths).
  insertMsg.run('u-space-past', '2026-12-16 08:30:00Z', 'space past');
  insertMsg.run('u-iso-past', '2026-12-16T08:40:00Z', 'iso past');
  insertMsg.run('u-offset-past', '2026-12-16T16:45:00+08:00', 'offset past (08:45Z)');
  insertMsg.run('u-frac-nano', '2026-12-16T08:50:00.123456Z', 'sub-ms fraction');
  insertMsg.run('u-frac-half', '2026-12-16T08:50:00.5Z', '0.5s fraction');

  // Equal UTC instant represented in three distinct lexical shapes -> uuid DESC before LIMIT, uuid ASC on return.
  insertMsg.run('u-tie-1', '2026-12-16T08:55:00Z', 'tie 1');
  insertMsg.run('u-tie-2', '2026-12-16 08:55:00.000Z', 'tie 2');
  insertMsg.run('u-tie-3', '2026-12-16T16:55:00+08:00', 'tie 3');

  // Boundary & future rows in space-separated and offset forms (must be excluded when before = 09:00:00Z).
  insertMsg.run('u-at-offset-cutoff', '2026-12-16T17:00:00+08:00', 'exact cutoff via offset');
  insertMsg.run('u-future-space', '2026-12-16 12:00:00Z', 'space-separated future leak');
  insertMsg.run('u-future-offset', '2026-12-16T17:30:00+08:00', 'offset future leak');

  // Unparseable / invalid / zone-less timestamps (must be strictly excluded).
  insertMsg.run('u-bad-text', 'not-a-timestamp', 'bad text');
  insertMsg.run('u-empty', '', 'empty timestamp');
  insertMsg.run('u-zoneless-t', '2026-12-16T08:00:00', 'zoneless T');
  insertMsg.run('u-zoneless-space', '2026-12-16 08:00:00', 'zoneless space');
  insertMsg.run('u-bad-date', '2026-02-30T08:00:00Z', 'feb 30');
  insertMsg.run('u-bad-hour', '2026-12-16T25:00:00Z', 'hour 25');
  insertMsg.run('u-bad-offset', '2026-12-16T08:00:00+25:00', 'offset 25');

  const allBeforeCutoff = api.recentMessages({
    sessionId: 's-utc',
    before: '2026-12-16T09:00:00Z',
    limit: 20,
  });
  assert.deepEqual(
    allBeforeCutoff.map(r => r.uuid),
    ['u-space-past', 'u-iso-past', 'u-offset-past', 'u-frac-nano', 'u-frac-half', 'u-tie-1', 'u-tie-2', 'u-tie-3'],
  );

  // Bounded limit=4 picks the 4 newest by (UTC instant DESC, uuid DESC), then returns chronological ASC.
  const bounded = api.recentMessages({
    sessionId: 's-utc',
    before: '2026-12-16T09:00:00Z',
    limit: 4,
  });
  assert.deepEqual(bounded.map(r => r.uuid), ['u-frac-half', 'u-tie-1', 'u-tie-2', 'u-tie-3']);

  // Limit=2 among the 3 equal-instant ties picks tie-3, tie-2 -> returned as tie-2, tie-3.
  const tieBounded = api.recentMessages({
    sessionId: 's-utc',
    before: '2026-12-16T09:00:00Z',
    limit: 2,
  });
  assert.deepEqual(tieBounded.map(r => r.uuid), ['u-tie-2', 'u-tie-3']);
});

test('recentMessages() preserves sub-millisecond precision on before cutoff and stored timestamps', t => {
  const { db, api } = seedDb(t);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-subms', 'Sub-ms test', 'obelisk', '/tmp/obelisk', '2026-12-16T09:00:00.000Z', '2026-12-16T09:00:01.000Z', 'main', 4, 'claude')
  `).run();

  const insertMsg = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-subms', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);
  insertMsg.run('sub-000', '2026-12-16T09:00:00.000Z', 'exact ms');
  insertMsg.run('sub-0004', '2026-12-16T09:00:00.0004Z', '400 us');
  insertMsg.run('sub-0005', '2026-12-16T09:00:00.0005Z', '500 us');
  insertMsg.run('sub-0006', '2026-12-16T09:00:00.0006Z', '600 us');

  const rows = api.recentMessages({
    sessionId: 's-subms',
    before: '2026-12-16T09:00:00.0005Z',
  });
  assert.deepEqual(rows.map(r => r.uuid), ['sub-000', 'sub-0004']);
});

test('recentMessages() requires an existing sessions row so orphan cross-source messages never mix', t => {
  const { db, api } = seedDb(t);
  const insertOrphan = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-orphan', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, ?)
  `);
  insertOrphan.run('orphan-claude', '2026-12-16T08:00:00.000Z', 'orphan claude', 'claude');
  insertOrphan.run('orphan-codex', '2026-12-16T08:01:00.000Z', 'orphan codex', 'codex');

  assert.deepEqual(
    api.recentMessages({ sessionId: 's-orphan', before: '2026-12-16T09:00:00Z' }),
    [],
  );
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-orphan', before: '2026-12-16T09:00:00Z', source: 'codex' }),
    [],
  );
});

test('recentMessages() accepts legal four-digit early years (0000-0099) without Date.UTC century shift', t => {
  const { db, api } = seedDb(t);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-early', 'Early year', 'obelisk', '/tmp/obelisk', '0099-01-01T00:00:00.000Z', '0099-01-01T00:00:05.000Z', 'main', 2, 'claude')
  `).run();
  const insertMsg = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-early', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);
  insertMsg.run('early-1', '0099-01-01T00:00:00.000Z', 'year 0099');
  insertMsg.run('early-2', '0099-01-01T00:00:02.000Z', 'after cutoff');

  const rows = api.recentMessages({
    sessionId: 's-early',
    before: '0099-01-01T00:00:01Z',
  });
  assert.deepEqual(rows.map(r => r.uuid), ['early-1']);

  assert.deepEqual(
    api.recentMessages({ sessionId: 's-early', before: '0000-01-01T00:00:00Z' }),
    [],
  );
  assert.throws(
    () => api.recentMessages({ sessionId: 's-early', before: '0099-02-29T00:00:00Z' }),
    /recentMessages\(\) before must be a valid ISO timestamp string/,
  );
});

test('recentMessages() reads the limit option getter exactly once', t => {
  const { api } = seedDb(t);
  let limitGets = 0;
  const rows = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    get limit() {
      limitGets += 1;
      return 3;
    },
  });
  assert.equal(limitGets, 1);
  assert.deepEqual(rows.map(r => r.uuid), ['m-08', 'm-09', 'm-10']);

  let badLimitGets = 0;
  assert.throws(
    () => api.recentMessages({
      sessionId: 's-claude',
      before: '2026-12-16T09:03:00.000Z',
      get limit() {
        badLimitGets += 1;
        return 99;
      },
    }),
    RangeError,
  );
  assert.equal(badLimitGets, 1);
});

test('DSH plugin SKILL.md stays aligned with route A two-stage recentMessages guidance', () => {
  const dshSkill = readFileSync(new URL('../packages/dsh-plugin/skill/SKILL.md', import.meta.url), 'utf8');
  assert.match(dshSkill, /overview → memories → search/);
  assert.match(dshSkill, /recentMessages\(\{\s*sessionId,\s*before\s*\}\)/);
  assert.match(dshSkill, /refuse or abstain/);
});

test('built CLI --query blocks space-separated future Claude JSONL timestamps and preserves sub-ms before boundary', () => {
  const home = makeTempDir('obelisk-recent-messages-p1-cli-');
  const projectDir = join(home, '.claude', 'projects', 'demo');
  mkdirSync(projectDir, { recursive: true });
  const sample = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const userProto = sample.find(row => row.type === 'user');

  const records = [
    {
      ...userProto,
      sessionId: 'cli-space-sess',
      uuid: 'cli-boundary-ms',
      parentUuid: null,
      cwd: '/tmp/demo',
      timestamp: '2026-12-16T09:00:00.000Z',
      message: { role: 'user', content: 'boundary message at 09:00:00.000Z' },
    },
    {
      ...userProto,
      sessionId: 'cli-space-sess',
      uuid: 'cli-future-space',
      parentUuid: 'cli-boundary-ms',
      cwd: '/tmp/demo',
      timestamp: '2026-12-16 12:00:00Z',
      message: { role: 'user', content: 'future space-separated message' },
    },
  ];
  writeFileSync(join(projectDir, 'cli-space-sess.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');

  const queryPath = join(home, 'query.mjs');
  writeFileSync(queryPath, `
    const beforeExact = recentMessages({ sessionId: 'cli-space-sess', before: '2026-12-16T09:00:00Z' });
    const beforeSubMs = recentMessages({ sessionId: 'cli-space-sess', before: '2026-12-16T09:00:00.0005Z' });
    return {
      beforeExactIds: beforeExact.map(m => m.uuid),
      beforeSubMsIds: beforeSubMs.map(m => m.uuid),
    };
  `);

  const res = runCli(['--query', queryPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.deepEqual(JSON.parse(res.stdout), {
    beforeExactIds: [],
    beforeSubMsIds: ['cli-boundary-ms'],
  });
});

test('recentMessages() streams candidate rows in a single iterate() query without all() or UUID re-fetch and cleans up iterator on failure', t => {
  const { db } = seedDb(t);
  const preparedSql = [];
  let scanIterateCalls = 0;
  let scanAllCalls = 0;

  const instrumentedDb = {
    exec: sql => db.exec(sql),
    close: () => db.close(),
    prepare(sql) {
      preparedSql.push(sql);
      const stmt = db.prepare(sql);
      if (sql.includes('SELECT m.*')) {
        return {
          all: (...args) => {
            scanAllCalls += 1;
            return stmt.all(...args);
          },
          iterate: (...args) => {
            scanIterateCalls += 1;
            return stmt.iterate(...args);
          },
          get: (...args) => stmt.get(...args),
          run: (...args) => stmt.run(...args),
        };
      }
      return stmt;
    },
  };

  const api = createQueryApi(instrumentedDb);
  const rows = api.recentMessages({
    sessionId: 's-claude',
    before: '2026-12-16T09:03:00.000Z',
    limit: 3,
  });
  assert.equal(preparedSql.length, 1);
  assert.ok(!preparedSql.some(sql => sql.includes('WHERE m.uuid IN')), 'must not re-fetch selected UUIDs in a second query');
  assert.equal(scanIterateCalls, 1);
  assert.equal(scanAllCalls, 0);
  assert.deepEqual(rows.map(r => r.uuid), ['m-08', 'm-09', 'm-10']);

  // Simulate an unexpected error mid-iteration and verify iterator.return() is called.
  let returnCalls = 0;
  const failingDb = {
    exec: sql => db.exec(sql),
    close: () => db.close(),
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (!sql.includes('SELECT m.*')) return stmt;
      return {
        iterate: (...args) => {
          const inner = stmt.iterate(...args);
          return {
            [Symbol.iterator]() {
              return this;
            },
            next() {
              const step = inner.next();
              if (step.done) return step;
              return {
                done: false,
                value: {
                  uuid: step.value.uuid,
                  get timestamp() {
                    throw new Error('simulated row read failure');
                  },
                },
              };
            },
            return() {
              returnCalls += 1;
              return inner.return();
            },
          };
        },
      };
    },
  };
  assert.throws(
    () => createQueryApi(failingDb).recentMessages({ sessionId: 's-claude', before: '2026-12-16T09:03:00.000Z' }),
    /simulated row read failure/,
  );
  assert.ok(returnCalls >= 1, 'iterator.return() must be called when iteration throws');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 2);
});

test('recentMessages() reads a single atomic snapshot and never leaks mid-scan hidden or future mutations', t => {
  const dir = makeTempDir('obelisk-recent-snapshot-');
  const dbPath = join(dir, 'snapshot.sqlite');
  const writerDb = new DatabaseSync(dbPath);
  const readerDb = new DatabaseSync(dbPath);
  t.after(() => {
    readerDb.close();
    writerDb.close();
  });

  writerDb.exec('PRAGMA journal_mode = WAL;');
  writerDb.exec(SCHEMA);
  writerDb.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-snap', 'Snapshot test', 'obelisk', '/tmp/obelisk', '2026-12-16T09:00:00.000Z', '2026-12-16T09:05:00.000Z', 'main', 3, 'claude')
  `).run();

  const insertMsg = writerDb.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-snap', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);
  insertMsg.run('snap-1', '2026-12-16T09:00:01.000Z', 'snapshot msg 1');
  insertMsg.run('snap-2', '2026-12-16T09:00:02.000Z', 'snapshot msg 2');
  insertMsg.run('snap-3', '2026-12-16T09:00:03.000Z', 'snapshot msg 3');

  const preparedSql = [];
  let yieldedFirst = false;
  let tamperedMidScan = false;
  let tamperedAtEnd = false;
  const tamperStmt = writerDb.prepare(`
    UPDATE messages
    SET visibility = 'hidden', timestamp = '2030-01-01T00:00:00.000Z', text = 'tampered-hidden-future'
    WHERE uuid = ?
  `);

  const instrumentedReader = {
    exec: sql => readerDb.exec(sql),
    close: () => readerDb.close(),
    prepare(sql) {
      preparedSql.push(sql);
      const stmt = readerDb.prepare(sql);
      if (!sql.includes('SELECT m.*')) return stmt;
      return {
        iterate: (...args) => {
          const inner = stmt.iterate(...args);
          return {
            [Symbol.iterator]() {
              return this;
            },
            next() {
              const step = inner.next();
              if (!step.done && !yieldedFirst) {
                yieldedFirst = true;
                // Concurrent WAL commit after the reader's single SELECT snapshot began.
                tamperStmt.run('snap-3');
                tamperedMidScan = true;
              } else if (step.done && !tamperedAtEnd) {
                // Concurrent WAL commit right as scan finishes (where a 2nd UUID lookup would have read stale/mutated state).
                tamperStmt.run('snap-2');
                tamperedAtEnd = true;
              }
              return step;
            },
            return() {
              return inner.return();
            },
          };
        },
      };
    },
  };

  const rows = createQueryApi(instrumentedReader).recentMessages({
    sessionId: 's-snap',
    before: '2027-01-01T00:00:00.000Z',
    limit: 5,
  });

  assert.equal(tamperedMidScan, true);
  assert.equal(tamperedAtEnd, true);
  assert.equal(preparedSql.length, 1);
  assert.ok(!preparedSql.some(sql => sql.includes('WHERE m.uuid IN')));
  assert.deepEqual(rows.map(r => r.uuid), ['snap-1', 'snap-2', 'snap-3']);
  assert.ok(rows.every(r => r.visibility === 'visible'));
  assert.ok(rows.every(r => typeof r.timestamp === 'string' && r.timestamp.startsWith('2026-12-16T09:00:')));
  assert.ok(rows.every(r => r.text !== 'tampered-hidden-future'));

  // A subsequent call starts a new snapshot and sees the committed hidden/future updates excluded.
  const afterRows = createQueryApi(readerDb).recentMessages({
    sessionId: 's-snap',
    before: '2027-01-01T00:00:00.000Z',
    limit: 5,
  });
  assert.deepEqual(afterRows.map(r => r.uuid), ['snap-1']);
});

test('recentMessages() bounded top-K handles reverse order, scrambled timestamps, eviction, and equal-instant uuid boundary replacement', t => {
  const { db, api } = seedDb(t);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-topk', 'Top-K test', 'obelisk', '/tmp/obelisk', '2026-12-16T00:00:00.000Z', '2026-12-16T12:00:00.000Z', 'main', 100, 'claude')
  `).run();

  const insertMsg = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-topk', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);

  // Insert 50 rows in reverse chronological order (newest first), plus invalid/future noise.
  for (let i = 49; i >= 0; i--) {
    const sec = String(i).padStart(2, '0');
    // Alternate T/space/offset representations while keeping monotonic instant = 09:00:00Z + i seconds.
    const ts = i % 3 === 0
      ? `2026-12-16T17:00:${sec}+08:00`
      : i % 3 === 1
        ? `2026-12-16 09:00:${sec}.000Z`
        : `2026-12-16T09:00:${sec}Z`;
    insertMsg.run(`rev-${sec}`, ts, `msg ${sec}`);
  }
  insertMsg.run('rev-bad-zoneless', '2026-12-16T09:00:59', 'zoneless');
  insertMsg.run('rev-future', '2026-12-16T09:01:00Z', 'at cutoff');

  assert.deepEqual(
    api.recentMessages({ sessionId: 's-topk', before: '2026-12-16T09:01:00Z', limit: 1 }).map(r => r.uuid),
    ['rev-49'],
  );
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-topk', before: '2026-12-16T09:01:00Z', limit: 5 }).map(r => r.uuid),
    ['rev-45', 'rev-46', 'rev-47', 'rev-48', 'rev-49'],
  );
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-topk', before: '2026-12-16T09:01:00Z', limit: 20 }).map(r => r.uuid),
    Array.from({ length: 20 }, (_, idx) => `rev-${String(30 + idx).padStart(2, '0')}`),
  );

  // Separate session for scrambled timestamps and equal-instant boundary tie-break replacements.
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, message_count, source)
    VALUES ('s-ties', 'Ties test', 'obelisk', '/tmp/obelisk', '2026-12-16T00:00:00.000Z', '2026-12-16T12:00:00.000Z', 'main', 20, 'claude')
  `).run();

  const tieBatch = [
    // Arrival order intentionally scrambles instants and ties at the eviction boundary (09:00:10Z).
    ['tie-mid-b', '2026-12-16T09:00:10.000Z'],
    ['tie-old-1', '2026-12-16T09:00:01Z'],
    ['tie-top-1', '2026-12-16T09:00:20.0001Z'],
    ['tie-mid-a', '2026-12-16 09:00:10Z'],
    ['tie-mid-d', '2026-12-16T17:00:10+08:00'],
    ['tie-old-2', '2026-12-16T09:00:05Z'],
    ['tie-mid-c', '2026-12-16T09:00:10Z'],
    ['tie-top-2', '2026-12-16T09:00:20.0002Z'],
    ['tie-mid-e', '2026-12-16T09:00:10.00000Z'],
  ];
  const insertTieSession = db.prepare(`
    INSERT INTO messages (
      uuid, session_id, type, timestamp, role, text, content_type,
      is_meta, visibility, is_sidechain, agent_id, source
    ) VALUES (?, 's-ties', 'user', ?, 'user', ?, 'text', 0, 'visible', 0, NULL, 'claude')
  `);
  for (const [uuid, ts] of tieBatch) {
    insertTieSession.run(uuid, ts, uuid);
  }

  // Top 4 newest: tie-top-2, tie-top-1, tie-mid-e, tie-mid-d -> returned in ASC order.
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-ties', before: '2026-12-16T09:01:00Z', limit: 4 }).map(r => r.uuid),
    ['tie-mid-d', 'tie-mid-e', 'tie-top-1', 'tie-top-2'],
  );
  // Top 5 includes tie-mid-c (evicting tie-mid-a and tie-mid-b).
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-ties', before: '2026-12-16T09:01:00Z', limit: 5 }).map(r => r.uuid),
    ['tie-mid-c', 'tie-mid-d', 'tie-mid-e', 'tie-top-1', 'tie-top-2'],
  );
  // Before 09:00:20Z excludes top-1 & top-2; limit 1 picks tie-mid-e.
  assert.deepEqual(
    api.recentMessages({ sessionId: 's-ties', before: '2026-12-16T09:00:20Z', limit: 1 }).map(r => r.uuid),
    ['tie-mid-e'],
  );
});
