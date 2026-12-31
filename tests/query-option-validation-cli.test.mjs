// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUERY_CONTRACT } from '../packages/core/src/query-contract.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const home = makeTempDir('obelisk-option-validation-');
const directory = join(home, '.claude', 'projects', 'fixture');
mkdirSync(directory, { recursive: true });
const captured = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8');
writeFileSync(join(directory, 'fixture.jsonl'), captured);
const build = runCli(['--build'], { home });
assert.equal(build.status, 0, build.stderr || build.stdout);
const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
const messageId = db.prepare('SELECT uuid FROM messages WHERE session_id = ? LIMIT 1').get('fixture').uuid;
db.exec(`
  INSERT INTO subagents (agent_id, session_id, total_tokens) VALUES ('agent-A', 'fixture', 0);
  INSERT INTO workflows (run_id, session_id, timestamp) VALUES ('workflow-A', 'fixture', '2026-10-10');
  INSERT INTO summaries (id, session_id, timestamp, visibility) VALUES ('summary-A', 'fixture', '2026-10-10', 'visible');
  INSERT INTO memories (id, session_id, project, summary, created_at) VALUES ('memory-A', 'fixture', 'fixture', 'option needle', '2026-10-10');
`);
db.prepare('INSERT INTO tool_results (tool_use_id, message_uuid, session_id, is_error) VALUES (?, ?, ?, 1)')
  .run('failure-A', messageId, 'fixture');
db.close();

const calls = {
  sessions: 'sessions(opts)', recent: 'recent(opts)', memories: 'memories(opts)',
  overview: 'overview(opts)', subagents: 'subagents(opts)', workflows: 'workflows(opts)',
  failures: 'failures(opts)', summaries: 'summaries(opts)',
  context: "context('missing', opts)", trace: "trace('missing', opts)", raw: "raw('missing', opts)",
};
for (const [helper, call] of Object.entries(calls)) {
  test(`${helper} rejects unknown own, inherited and hidden keys without executing getters`, () => {
    for (const create of [
      '{ unsupported: undefined }',
      'Object.create({ unsupported: false })',
      "Object.defineProperty({}, 'unsupported', { value: false })",
      "Object.defineProperty({}, 'unsupported', { get() { throw Error('getter executed'); } })",
    ]) {
      const script = join(home, 'query.js');
      writeFileSync(script, `const opts = ${create}; return ${call};`);
      const result = runCli(['--query', script], { home });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      const envelope = JSON.parse(result.stdout);
      const allowed = QUERY_CONTRACT[helper].options;
      const supported = allowed.length ? ` (supported: ${allowed.join(', ')})` : ' (takes no options)';
      assert.equal(envelope.error, `${helper}() does not support option unsupported${supported}; see help('${helper}') for supported options`);
      assert.match(envelope.stack, /^TypeError:/);
    }
  });
  test(`${helper} rejects array options`, () => {
    const script = join(home, 'query.js');
    writeFileSync(script, `const opts = []; return ${call};`);
    const result = runCli(['--query', script], { home });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const allowed = QUERY_CONTRACT[helper].options;
    const supported = allowed.length ? ` (supported: ${allowed.join(', ')})` : '';
    assert.equal(JSON.parse(result.stdout).error, `${helper}() does not support array options${supported}; see help('${helper}') for supported options`);
  });
}

test('valid inherited and non-enumerable options reach the query and callable options remain supported', () => {
  const script = join(home, 'query.js');
  writeFileSync(script, `
    const inherited = Object.create({ project: 'fixture' });
    const hidden = Object.defineProperty({}, 'project', { value: 'fixture' });
    const fn = function* () {};
    fn.project = 'fixture';
    return [sessions(inherited), sessions(hidden), sessions(fn), sessions(Object.create(null)), recent(false)]
      .map(rows => rows.map(row => row.id));
  `);
  const result = runCli(['--query', script], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), Array.from({ length: 5 }, () => ['fixture']));
});

test('supported options select the expected records through each helper', () => {
  const script = join(home, 'query.js');
  writeFileSync(script, `
    const inherited = () => Object.create({ project: 'fixture' });
    const hidden = () => Object.defineProperty({}, 'project', { value: 'fixture' });
    const id = ${JSON.stringify(messageId)};
    return [
      sessions(inherited()).map(r => r.id), recent(hidden()).map(r => r.id),
      subagents(inherited()).map(r => r.agent_id), workflows(hidden()).map(r => r.run_id),
      failures(inherited()).map(r => r.result.tool_use_id), summaries(hidden()).map(r => r.id),
      memories(Object.assign(inherited(), { query: 'needle' })).map(r => r.id),
      overview('fixture').current_project.sessions.map(r => r.id),
      context(id, Object.create({ includeInactive: true })).message.uuid,
      trace(id, Object.defineProperty({}, 'includeInactive', { value: true })).map(r => r.uuid),
      raw(id, Object.defineProperty({ limit: 4 }, 'offset', { value: 2 })).offset
    ];
  `);
  const result = runCli(['--query', script], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), [
    ['fixture'], ['fixture'], ['agent-A'], ['workflow-A'], ['failure-A'], ['summary-A'],
    ['memory-A'], ['fixture'], messageId, [messageId], 2,
  ]);
});

test('position options retain null, primitive and shorthand behavior', () => {
  const script = join(home, 'query.js');
  writeFileSync(script, `return [sessions(null).length, sessions(false).length,
    sessions('fixture').map(r => r.id), sessions(0).length, overview('fixture').current_project.project,
    context('missing', false), trace('missing', ''), raw('missing', undefined)];`);
  const result = runCli(['--query', script], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const values = JSON.parse(result.stdout);
  assert.deepEqual(values.slice(0, 4), [1, 1, ['fixture'], 0]);
  assert.deepEqual(values.slice(5), [null, [], null]);
});
