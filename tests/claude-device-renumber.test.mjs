// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// macOS assigns a volume's device number at mount, so ~/.claude can keep its
// inode and creation time while `dev` changes across a reboot (the Claude
// counterpart of #353). Tests cannot renumber a volume, so they rewrite the
// device recorded in the checkpoints instead. Only the creation time tells a
// renumbered volume from another one, so a file system without it has no case.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createQueryApi } from '../packages/core/src/query.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { makeTempDir } from './temp-dirs.mjs';

const FIXTURE = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8');
const USER = FIXTURE.trim().split('\n').map(line => JSON.parse(line)).find(record => record.type === 'user');
const SID = USER.sessionId;
const NEW_SID = '11111111-2222-4333-8444-555555555555';

const options = { skip: statSync(makeTempDir('obelisk-claude-renumber-probe-')).birthtimeMs > 0 ? false : 'no file creation times here' };

function writeSession(home, sessionId) {
  const dir = join(home, '.claude', 'projects', '-private-tmp-device-renumber');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  // Message uuids are global in the index, so another session needs its own.
  writeFileSync(path, sessionId === SID ? FIXTURE : FIXTURE.replaceAll(SID, sessionId).replaceAll(USER.uuid, `${sessionId}-user`));
  return path;
}

function appendTurn(path, sessionId, uuid, text = uuid) {
  appendFileSync(path, `${JSON.stringify({ ...USER, sessionId, uuid, parentUuid: null, message: { role: 'user', content: text } })}\n`);
}

function build(home) {
  const indexer = new URL('../packages/core/src/indexer.ts', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    `const { buildIndex } = await import(${JSON.stringify(indexer)});
     console.log(JSON.stringify(buildIndex({ ignoreRecentBuild: true })));`], {
    env: { ...process.env, HOME: home, USERPROFILE: home, OBELISK_HOME: join(home, '.obelisk') }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const open = home => new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
const claudeIds = db => db.prepare("SELECT id FROM sessions WHERE source = 'claude' ORDER BY id").all().map(row => row.id);

// Fields: mtime:lines:size:ctime:inode:device:birthtime:rootDevice:rootInode:rootBirthtime
function rewriteCheckpoints(home, edit) {
  const db = open(home);
  const rows = db.prepare("SELECT jsonl_path, cursor FROM index_state WHERE jsonl_path LIKE '%.jsonl' AND cursor IS NOT NULL").all();
  assert.ok(rows.length > 0);
  for (const row of rows) {
    const fields = row.cursor.split(':');
    assert.equal(fields.length, 10);
    edit(fields);
    db.prepare('UPDATE index_state SET cursor = ? WHERE jsonl_path = ?').run(fields.join(':'), row.jsonl_path);
  }
  db.close();
}

function renumber(fields) {
  fields[5] = String(Number(fields[5]) + 1);
  fields[7] = String(Number(fields[7]) + 1);
}

test('a changed device number keeps the Claude store and its session IDs', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-');
  const transcript = writeSession(home, SID);
  build(home);
  rewriteCheckpoints(home, renumber);
  appendTurn(transcript, SID, 'after-reboot');
  writeSession(home, NEW_SID);

  const result = build(home);
  assert.deepEqual(result.skippedFiles, []);
  const db = open(home);
  assert.deepEqual(claudeIds(db), [NEW_SID, SID].sort());
  assert.equal(db.prepare("SELECT session_id FROM messages WHERE uuid = 'after-reboot'").get()?.session_id, SID);
  const { dev } = statSync(transcript);
  const cursor = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?').get(transcript).cursor.split(':');
  assert.deepEqual([cursor[5], cursor[7]], [String(dev), String(dev)]);
  db.close();
});

test('raw() reads a Claude transcript indexed before the device number changed', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-raw-');
  writeSession(home, SID);
  build(home);
  rewriteCheckpoints(home, renumber);
  const db = open(home);
  // Only sessions without stored USF turns read the transcript.
  db.exec('DELETE FROM usf_turns; DELETE FROM usf_sessions');
  const raw = createQueryApi(db, { providerRegistry: createBuiltinProviderRegistry({ claude: join(home, '.claude') }) }).raw(USER.uuid);
  assert.match(raw?.text ?? '', new RegExp(USER.uuid));
  db.close();
});

test('an index already split by a renumbering updates both halves and gives new sessions plain IDs', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-split-');
  const before = writeSession(home, SID);
  build(home);
  // The half indexed before the reboot, as a store with another device number.
  rewriteCheckpoints(home, renumber);
  const scoped = `claude-${'a'.repeat(64)}:${NEW_SID}`;
  const path = writeSession(home, NEW_SID);
  const db = open(home);
  const prior = db.prepare('SELECT cursor FROM index_state WHERE jsonl_path LIKE ?').get(`%${SID}.jsonl`).cursor.split(':');
  const stat = statSync(path);
  const cursor = [stat.mtimeMs, 0, stat.size, stat.ctimeMs, stat.ino, stat.dev, stat.birthtimeMs, stat.dev, prior[8], prior[9]].join(':');
  db.prepare("INSERT INTO sessions (id, title, project, jsonl_path, source) VALUES (?, 'after', '-private-tmp-device-renumber', ?, 'claude')").run(scoped, path);
  db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, ?, 0, ?)').run(path, stat.mtimeMs, cursor);
  db.close();
  const latest = '66666666-7777-4888-8999-000000000000';
  writeSession(home, latest);
  appendTurn(before, SID, 'bare-half');
  appendTurn(path, NEW_SID, 'scoped-half');

  assert.deepEqual(build(home).skippedFiles, []);
  const after = open(home);
  assert.deepEqual(claudeIds(after), [SID, scoped, latest].sort());
  const owner = after.prepare('SELECT session_id FROM messages WHERE text = ?');
  assert.equal(owner.get('bare-half')?.session_id, SID);
  assert.equal(owner.get('scoped-half')?.session_id, scoped);
  after.close();
});

test('a transcript that also grew on the new device number is read from the start', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-grown-');
  const transcript = writeSession(home, SID);
  appendTurn(transcript, SID, 'indexed-turn');
  build(home);
  rewriteCheckpoints(home, renumber);
  // A diverged copy of the store: same inode and creation time, other lines.
  writeFileSync(transcript, FIXTURE);
  appendTurn(transcript, SID, 'other-turn', 'a line the checkpoint counts as already read');
  appendTurn(transcript, SID, 'last-turn');

  assert.deepEqual(build(home).skippedFiles, []);
  const db = open(home);
  const uuids = db.prepare("SELECT uuid FROM messages WHERE session_id = ?").all(SID).map(row => row.uuid);
  assert.ok(uuids.includes('other-turn'));
  assert.ok(uuids.includes('last-turn'));
  db.close();
});

test('a store with another device number is not adopted at a new path', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-moved-');
  writeSession(home, SID);
  build(home);
  rewriteCheckpoints(home, renumber);
  const moved = join(home, 'moved');
  renameSync(join(home, '.claude'), moved);
  writeFileSync(join(home, '.obelisk', 'settings.json'), JSON.stringify({ providerRoots: { claude: [moved] } }));
  build(home);
  const db = open(home);
  const ids = claudeIds(db);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(SID));
  assert.match(ids.find(id => id !== SID), new RegExp(`:${SID}$`));
  db.close();
});

test('a store with the same inode but another creation time is still a different store', options, () => {
  const home = makeTempDir('obelisk-claude-renumber-other-');
  writeSession(home, SID);
  build(home);
  rewriteCheckpoints(home, fields => { renumber(fields); fields[9] = String(Number(fields[9]) - 1000); });
  assert.deepEqual(build(home).skippedFiles.map(issue => issue.error), ['Prior Claude root identity cannot be verified']);
});
