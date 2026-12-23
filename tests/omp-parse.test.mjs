// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createOmpProvider } from '../packages/core/src/providers/omp.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { persist } from '../packages/core/src/persist.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const FIXTURE = readFileSync(
  new URL('./fixtures/omp/--tmp-omp-project--/2026-08-17T06-39-14-459Z_omp-fixture-session.jsonl', import.meta.url),
  'utf8',
);

function drain(generator) {
  const values = [];
  let step = generator.next();
  while (!step.done) {
    values.push(step.value);
    step = generator.next();
  }
  return { values, cursor: step.value };
}

function writeFixture(root, content = FIXTURE) {
  const path = join(root, '--tmp-omp-project--', 'session.jsonl');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

const OMP_SESSION_TS = '2026-11-16T00-00-00-000Z';
const OMP_SESSION_ID = '01a01e7d-c7ed-7000-a578-c944045672fe';

function writeSession(root, { id = OMP_SESSION_ID, content = FIXTURE } = {}) {
  const project = join(root, '--tmp-omp-project--');
  const path = join(project, `${OMP_SESSION_TS}_${id}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return { project, path, artifacts: join(project, `${OMP_SESSION_TS}_${id}`) };
}

function writeArtifact(dir, relativePath, content = '{"type":"change"}\n') {
  const path = join(dir, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

test('OMP provider defaults to the OMP session root and rejects relative overrides', () => {
  const home = makeTempDir('obelisk-omp-home-');
  const provider = createOmpProvider({ homeDir: home });
  assert.equal(provider.descriptor.defaultRoot, join(home, '.omp', 'agent', 'sessions'));
  assert.equal(provider.descriptor.id, 'omp');
  assert.equal(provider.descriptor.name, 'OMP');
  assert.deepEqual(provider.watchTargets(provider.descriptor.defaultRoot), [
    { kind: 'tree', path: join(home, '.omp', 'agent', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
  ]);

  const unresolved = createOmpProvider({ rootDir: 'relative-sessions', homeDir: home });
  assert.equal(unresolved.descriptor.requiresExplicitRoot, true);
  assert.deepEqual(unresolved.watchTargets(unresolved.descriptor.defaultRoot), []);
  assert.deepEqual(unresolved.discover({ lastCursor: () => null }), []);
});

test('OMP reads its own name for the reasoning count', () => {
  const root = makeTempDir('obelisk-omp-reasoning-');
  writeFixture(root, FIXTURE.trim().split('\n').map((line) => {
    const record = JSON.parse(line);
    if (record.message?.role === 'assistant') {
      record.message.usage = { input: 10, output: 50, cacheRead: 30, cacheWrite: 5, totalTokens: 95, reasoningTokens: 40 };
    }
    return JSON.stringify(record);
  }).join('\n') + '\n');
  const provider = createOmpProvider({ rootDir: root });
  const [unit] = provider.discover({ lastCursor: () => null });
  const billed = drain(provider.parse(unit, null)).values.filter(record => record.kind === 'message' && record.output_tokens !== null);
  assert.ok(billed.length > 0);
  for (const { input_tokens, cached_tokens, output_tokens, reasoning_tokens } of billed) {
    assert.deepEqual({ input_tokens, cached_tokens, output_tokens, reasoning_tokens }, { input_tokens: 45, cached_tokens: 30, output_tokens: 50, reasoning_tokens: 40 });
  }
});

test('OMP provider projects title-prefixed sessions with independent provenance', () => {
  const root = makeTempDir('obelisk-omp-parse-');
  const path = writeFixture(root);
  const provider = createOmpProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  assert.match(units[0].sessionId, /^omp:omp-fixture-session:/);
  assert.equal(units[0].meta.kind, 'omp-session');

  const { values, cursor } = drain(provider.parse(units[0], null));
  assertHarnessConformance(values);
  const session = values.find(record => record.kind === 'session');
  const messages = values.filter(record => record.kind === 'message');
  const toolCall = values.find(record => record.kind === 'tool_call');
  const toolResult = values.find(record => record.kind === 'tool_result');

  assert.equal(session.id, units[0].sessionId);
  assert.equal(session.source, 'omp');
  assert.equal(session.title, 'OMP indexed title');
  assert.equal(session.message_count, 4);
  assert.ok(messages.length > 0);
  assert.ok(messages.every(message => message.source === 'omp'));
  assert.equal(messages.some(message => message.text === 'OMP indexed title'), false);
  assert.equal(toolCall.name, 'read');
  assert.equal(toolCall.file_path, '/tmp/omp-project/file.ts');
  assert.equal(toolResult.content, 'OMP tool result');

  const userMessage = messages.find(message => message.text === 'OMP fixture request');
  const raw = provider.raw({
    source: 'omp',
    messageUuid: userMessage.uuid,
    session: { id: session.id, jsonl_path: path },
    agentId: null,
    cursor,
  });
  assert.equal(raw.messageText, 'OMP fixture request');

  const direct = assembleSessionDetail(values);
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  persist(db, units[0], provider.parse(units[0], null));
  const persisted = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions').get(),
    messages: db.prepare('SELECT * FROM messages ORDER BY timestamp,uuid').all(),
    toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
    toolResults: db.prepare('SELECT * FROM tool_results').all(),
    summaries: db.prepare('SELECT * FROM summaries').all(),
  });
  assert.deepEqual(persisted, direct);
  db.close();
});

test('OMP title prelude updates the title without changing session identity', () => {
  const root = makeTempDir('obelisk-omp-title-');
  const path = writeFixture(root);
  const provider = createOmpProvider({ rootDir: root });
  const firstUnit = provider.discover({ lastCursor: () => null })[0];
  const first = drain(provider.parse(firstUnit, null));
  const updated = FIXTURE.replace('OMP indexed title', 'Updated OMP title');
  writeFileSync(path, updated);

  // Same-length rewrite in the same clock tick: only the watcher hint can see it (ADR-0001).
  const secondUnit = provider.discover({ lastCursor: () => first.cursor, changedPaths: [path] })[0];
  const second = drain(provider.parse(secondUnit, first.cursor));
  const session = second.values.find(record => record.kind === 'session');
  assert.equal(secondUnit.sessionId, firstUnit.sessionId);
  assert.equal(session.title, 'Updated OMP title');
});

test('OMP discovery indexes nested transcripts and silently skips known session artifacts', () => {
  const root = makeTempDir('obelisk-omp-artifacts-');
  const main = writeSession(root);
  writeArtifact(main.artifacts, 'changes.jsonl', '{"type":"call","agent":"Main","tool":"bash"}\n');
  writeArtifact(main.artifacts, 'blobs/blob.jsonl');
  writeArtifact(main.artifacts, 'local/log.jsonl');
  writeArtifact(main.artifacts, 'btw-history/history.jsonl');
  writeArtifact(main.artifacts, '.hidden/artifact.jsonl');
  writeArtifact(main.artifacts, 'changes.jsonl.gz', 'not jsonl');
  const childPath = writeArtifact(
    main.artifacts,
    'Explore/Explore.Readme.jsonl',
    FIXTURE.replace('"id":"omp-fixture-session"', '"id":"omp-fixture-child"'),
  );

  const reported = [];
  const units = createOmpProvider({ rootDir: root }).discover({
    lastCursor: () => null,
    reportSkippedArtifact: issue => reported.push(issue),
  });

  assert.deepEqual(reported, []);
  assert.deepEqual(units.map(unit => unit.key).sort(), [main.path, childPath].sort());
  assert.ok(units.every(unit => unit.meta.kind === 'omp-session'));
});

test('OMP discovery reports an unrecognized artifact without withholding readable sessions', () => {
  const root = makeTempDir('obelisk-omp-unknown-');
  const main = writeSession(root);
  const stray = writeArtifact(root, 'stray.jsonl', '{"type":"unrelated"}\n');

  const reported = [];
  const units = createOmpProvider({ rootDir: root }).discover({
    lastCursor: () => null,
    reportSkippedArtifact: issue => reported.push(issue),
  });

  assert.deepEqual(units.map(unit => unit.key), [main.path]);
  assert.deepEqual(reported.map(issue => issue.path), [stray]);
  assert.match(reported[0].error, /Unrecognized OMP session artifact/);
});

test('a deleted OMP session tombstones while its edit journal remains', () => {
  const root = makeTempDir('obelisk-omp-tombstone-');
  const main = writeSession(root);
  writeArtifact(main.artifacts, 'changes.jsonl', '{"type":"change","tool":"write"}\n');
  const provider = createOmpProvider({ rootDir: root });
  const first = provider.discover({ lastCursor: () => null })[0];
  const firstParse = drain(provider.parse(first, null));
  const session = firstParse.values.find(record => record.kind === 'session');

  unlinkSync(main.path);
  const units = provider.discover({
    lastCursor: () => firstParse.cursor,
    changedPaths: [main.path],
    indexedSessions: () => [{ sessionId: session.id, jsonlPath: main.path }],
  });

  assert.equal(units.length, 1);
  assert.equal(units[0].meta.kind, 'omp-tombstone');
  assert.deepEqual(units[0].retractSessionIds, [session.id]);
  assert.deepEqual(drain(provider.parse(units[0], firstParse.cursor)).values, []);
});

test('a malformed OMP transcript still fails closed instead of becoming an artifact skip', () => {
  const root = makeTempDir('obelisk-omp-malformed-');
  const path = writeArtifact(
    join(root, '--tmp-omp-project--'),
    `${OMP_SESSION_TS}_${OMP_SESSION_ID}.jsonl`,
    '{"type":"change","tool":"write"}\n',
  );

  const reported = [];
  const units = createOmpProvider({ rootDir: root }).discover({
    lastCursor: () => null,
    reportSkippedArtifact: issue => reported.push(issue),
  });

  assert.deepEqual(reported, []);
  assert.equal(units.length, 1);
  assert.equal(units[0].key, path);
  assert.match(units[0].sessionId, /^omp:invalid:/);
  assert.equal(units[0].meta.discoveredSessionId, units[0].sessionId);
});
