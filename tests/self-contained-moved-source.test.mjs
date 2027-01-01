// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// ADR-0019: a self-contained session outlives its transcript file, and keeps
// following that file when it only moved to another path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { buildIndex as buildDesktopIndex } from '../app/src/main/indexer.ts';
import { installSchema } from '../packages/core/src/db.ts';
import { createProviderIndexPlan, indexProviderPlan } from '../packages/core/src/provider-indexing.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const captured = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').trimEnd().split('\n');

// Each `cuts` entry is how many captured lines the transcript holds at one point in time;
// `older` is where a copy made before the second of them stops.
const SOURCES = {
  codex: {
    create: (root) => createCodexProvider({ rootDir: root }),
    lines: captured('codex/real-rollout-structural-sanitized.jsonl'),
    cuts: [60, 90, 120],
    older: 60,
    // `codex unarchive` renames the rollout back into the dated directory.
    paths: ['archived_sessions/rollout-a.jsonl', 'sessions/2026/12/01/rollout-a.jsonl'],
  },
  claude: {
    create: (root) => createClaudeProvider({ rootDir: root }),
    lines: captured('claude/mid-turn-interject-redacted.jsonl'),
    cuts: [2, 8, 9],
    older: 7,
    paths: ['projects/-work-before/moved.jsonl', 'projects/-work-after/moved.jsonl'],
  },
  pi: {
    create: (root) => createPiProvider({ rootDir: root }),
    lines: captured('pi/tool-session.jsonl'),
    cuts: [5, 7, 8],
    older: 6, // after the tool call, before its result
    paths: ['sessions/--work--/before.jsonl', 'sessions/--work--/after.jsonl'],
  },
};

function writeTranscript(path, lines) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n') + '\n');
}

function openDb(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  installSchema(db);
  return db;
}

function refresh(db, registry) {
  const plan = createProviderIndexPlan(db, registry, { readMode: 'normal', sessionStorageMode: 'self-contained' });
  return indexProviderPlan({
    db,
    plan,
    runTransaction: (_label, work) => work(),
    onError: (error) => { throw error; },
  });
}

function storedRows(db) {
  const all = (sql) => db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    sessions: all('SELECT id, jsonl_path, message_count FROM sessions ORDER BY id'),
    messages: all('SELECT uuid, agent_id, role, text, timestamp FROM messages ORDER BY uuid'),
    toolCalls: all('SELECT id, message_uuid, name FROM tool_calls ORDER BY id'),
    toolResults: all('SELECT tool_use_id, content FROM tool_results ORDER BY tool_use_id'),
    subagents: all('SELECT agent_id, session_id FROM subagents ORDER BY agent_id'),
    storedTurns: all('SELECT session_id, turn_ids_json FROM usf_sessions ORDER BY session_id'),
  };
}

const KEPT = /stored history was kept/;

for (const [name, { create, lines, cuts, older, paths }] of Object.entries(SOURCES)) {
  test(`self-contained ${name} session keeps indexing new messages after its transcript moves, and after it moves back`, (t) => {
    const root = makeTempDir(`sc-moved-${name}-`);
    const registry = createProviderRegistry([create(root)]);
    const [before, after] = paths.map((path) => join(root, path));
    const db = openDb(t);
    writeTranscript(before, lines.slice(0, cuts[0]));
    refresh(db, registry);
    let known = storedRows(db).messages.length;
    assert.ok(known > 0);

    for (const [from, to, cut] of [[before, after, cuts[1]], [after, before, cuts[2]]]) {
      unlinkSync(from);
      writeTranscript(to, lines.slice(0, cut));
      assert.deepEqual(refresh(db, registry).skippedArtifacts, []);
      const moved = storedRows(db);
      assert.ok(moved.messages.length > known, 'messages written after the move are indexed');
      known = moved.messages.length;

      const fresh = openDb(t);
      refresh(fresh, registry);
      assert.deepEqual(moved, storedRows(fresh), 'the moved session equals a first index of the same file');
      assert.equal(refresh(db, registry).committed.length, 0, 'an unchanged file is not read again');
    }
  });

  test(`an older ${name} copy does not replace a self-contained session whose transcript was deleted`, (t) => {
    const root = makeTempDir(`sc-older-copy-${name}-`);
    const registry = createProviderRegistry([create(root)]);
    const [original, copy] = paths.map((path) => join(root, path));
    const db = openDb(t);
    writeTranscript(original, lines.slice(0, cuts[1]));
    refresh(db, registry);
    const archived = storedRows(db);

    unlinkSync(original);
    writeTranscript(copy, lines.slice(0, older));
    const kept = refresh(db, registry);
    assert.deepEqual(storedRows(db), archived, 'nothing archived is lost');
    assert.deepEqual(kept.skippedArtifacts.map(({ provider, path }) => ({ provider, path })), [{ provider: name, path: copy }]);
    assert.match(kept.skippedArtifacts[0].error, KEPT);
    assert.equal(kept.complete, true, 'the kept session does not hold back the rest of the index');

    writeTranscript(copy, lines);
    assert.deepEqual(refresh(db, registry).skippedArtifacts, []);
    const fresh = openDb(t);
    refresh(fresh, registry);
    assert.deepEqual(storedRows(db), storedRows(fresh), 'a copy that holds the whole history takes over');
  });
}

test('a copy continued separately does not replace a deleted self-contained session although its line numbers match', (t) => {
  const { create, lines, paths } = SOURCES.pi;
  const root = makeTempDir('sc-diverged-copy-');
  const registry = createProviderRegistry([create(root)]);
  const [original, copy] = paths.map((path) => join(root, path));
  const db = openDb(t);
  writeTranscript(original, lines);
  refresh(db, registry);
  const archived = storedRows(db);

  const other = JSON.parse(lines.at(-1));
  other.timestamp = '2026-08-03T09:00:00.000Z';
  other.message.timestamp = Date.parse(other.timestamp);
  other.message.content = [{ type: 'text', text: 'answer from the other copy' }];
  unlinkSync(original);
  writeTranscript(copy, [...lines.slice(0, -1), JSON.stringify(other)]);
  const kept = refresh(db, registry);
  assert.deepEqual(storedRows(db), archived);
  assert.match(kept.skippedArtifacts[0]?.error ?? '', KEPT);
});

test('of two copies found together, the one that holds the whole history wins in either order', (t) => {
  const { create, lines, cuts, older } = SOURCES.claude;
  for (const [complete, partial] of [['-work-a', '-work-b'], ['-work-b', '-work-a']]) {
    const root = makeTempDir('sc-two-copies-');
    const registry = createProviderRegistry([create(root)]);
    const at = (project) => join(root, 'projects', project, 'moved.jsonl');
    const db = openDb(t);
    writeTranscript(at('-work-original'), lines.slice(0, cuts[1]));
    refresh(db, registry);
    unlinkSync(at('-work-original'));
    writeTranscript(at(complete), lines);
    writeTranscript(at(partial), lines.slice(0, older));
    refresh(db, registry);

    const only = makeTempDir('sc-two-copies-only-');
    writeTranscript(join(only, 'projects', complete, 'moved.jsonl'), lines);
    const fresh = openDb(t);
    refresh(fresh, createProviderRegistry([create(only)]));
    assert.deepEqual(storedRows(db).messages, storedRows(fresh).messages, `complete copy in ${complete}`);
  }
});

test('a moved Claude transcript keeps the archived subagent run it left behind, and a surviving subagent file alone takes nothing over', (t) => {
  const { create, lines, cuts, paths } = SOURCES.claude;
  const root = makeTempDir('sc-moved-subagent-');
  const registry = createProviderRegistry([create(root)]);
  const [before, after] = paths.map((path) => join(root, path));
  const childPath = join(dirname(before), 'moved', 'subagents', 'agent-helper.jsonl');
  const child = JSON.stringify({
    ...JSON.parse(lines[7]), uuid: 'helper-1', parentUuid: null, isSidechain: true, agentId: 'helper',
  });
  const db = openDb(t);
  writeTranscript(before, lines.slice(0, cuts[1]));
  writeTranscript(childPath, [child]);
  refresh(db, registry);
  const archived = storedRows(db);
  const helperRows = (rows) => rows.messages.filter((row) => row.agent_id !== null);
  assert.equal(helperRows(archived).length, 1);

  unlinkSync(before);
  refresh(db, registry);
  assert.deepEqual(storedRows(db), archived, 'only the subagent file is left');

  unlinkSync(childPath);
  writeTranscript(after, lines);
  refresh(db, registry);
  const moved = storedRows(db);
  assert.ok(moved.messages.length > archived.messages.length);
  assert.deepEqual(helperRows(moved), helperRows(archived));
});

test('obelisk --build follows a moved self-contained Codex rollout and warns when only an older copy is left', () => {
  const home = makeTempDir('sc-moved-build-');
  const { lines, cuts, paths } = SOURCES.codex;
  const [archivedPath, sessionsPath] = paths.map((path) => join(home, '.codex', path));
  const build = () => {
    const res = runCli(['--build'], { home });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      return { rows: storedRows(db), stderr: res.stderr };
    } finally {
      db.close();
    }
  };
  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);
  writeTranscript(archivedPath, lines.slice(0, cuts[0]));
  const idle = build();

  unlinkSync(archivedPath);
  writeTranscript(sessionsPath, lines);
  const resumed = build();
  assert.ok(resumed.rows.messages.length > idle.rows.messages.length);
  assert.doesNotMatch(resumed.stderr, KEPT);

  unlinkSync(sessionsPath);
  writeTranscript(archivedPath, lines.slice(0, cuts[0]));
  const kept = build();
  assert.deepEqual(kept.rows, resumed.rows);
  assert.match(kept.stderr, KEPT);
});

test('a self-contained Claude transcript that returns to its own path after a rebuild is indexed again', () => {
  const home = makeTempDir('sc-returned-build-');
  const { lines, cuts, paths } = SOURCES.claude;
  const path = join(home, '.claude', paths[0]);
  const build = () => {
    const res = runCli(['--build'], { home });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      return storedRows(db).messages.length;
    } finally {
      db.close();
    }
  };
  assert.equal(runCli(['config', 'session-storage-mode', 'self-contained'], { home }).status, 0);
  writeTranscript(path, lines.slice(0, cuts[0]));
  const first = build();
  unlinkSync(path);
  assert.equal(build(), first, 'the rebuild keeps the archived session');
  assert.equal(build(), first, 'and so does the next one');
  writeTranscript(path, lines);
  assert.ok(build() > first);
});

test('a Desktop rebuild follows a moved self-contained transcript and reports an older copy', () => {
  const { create, lines, cuts, paths } = SOURCES.pi;
  const root = makeTempDir('sc-moved-desktop-');
  const registry = createProviderRegistry([create(root)]);
  const [before, after] = paths.map((path) => join(root, path));
  let dbPath = null;
  let builds = 0;
  const build = () => {
    const preserveDbPath = dbPath;
    dbPath = join(root, `index-${builds++}.sqlite`);
    const result = buildDesktopIndex({
      force: true, dbPath, preserveDbPath, providerRegistry: registry, sessionStorageMode: 'self-contained',
    });
    assert.equal(result.complete, true);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return { rows: storedRows(db), skippedFiles: result.skippedFiles };
    } finally {
      db.close();
    }
  };
  writeTranscript(before, lines.slice(0, cuts[0]));
  const idle = build();

  unlinkSync(before);
  writeTranscript(after, lines);
  const resumed = build();
  assert.ok(resumed.rows.messages.length > idle.rows.messages.length);
  assert.deepEqual(resumed.skippedFiles, []);

  unlinkSync(after);
  writeTranscript(before, lines.slice(0, cuts[1]));
  const kept = build();
  assert.deepEqual(kept.rows, resumed.rows);
  assert.match(kept.skippedFiles[0]?.error ?? '', KEPT);
});
