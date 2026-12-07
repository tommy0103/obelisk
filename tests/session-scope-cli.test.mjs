// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const home = makeTempDir('obelisk-session-scope-');
const directory = join(home, '.claude', 'projects', 'fixture');
mkdirSync(directory, { recursive: true });
const captured = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line)).find(row => row.type === 'user');
for (let i = 0; i < 55; i++) {
  const id = `session-${String(i).padStart(2, '0')}`;
  const row = { ...captured, sessionId: id, uuid: `msg-${i}`, parentUuid: null,
    cwd: join(home, 'project'), timestamp: '2026-10-10T10:00:00.000Z',
    message: { role: 'user', content: `fixture ${i}` } };
  writeFileSync(join(directory, `${id}.jsonl`), `${JSON.stringify(row)}\n`);
}
const build = runCli(['--build'], { home });
assert.equal(build.status, 0, build.stderr || build.stdout);
const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
db.exec("UPDATE sessions SET project='B', git_branch='other', source='claude', started_at=NULL, ended_at=id");
db.exec("UPDATE sessions SET project='A', git_branch='main', source='codex', started_at='2026-01-01' WHERE id < 'session-12'");
db.exec("UPDATE sessions SET id='session' WHERE id='session-54'");
db.close();

function query(expression) {
  const script = join(home, 'query.js');
  writeFileSync(script, `return ${expression};\n`);
  const result = runCli(['--query', script], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

const expected = Array.from({ length: 12 }, (_, i) => `session-${String(11 - i).padStart(2, '0')}`);
const scopes = { project: 'A', branch: 'main', source: 'codex', after: '2025-06-01', before: '2026-06-01' };

for (const helper of ['sessions', 'recent']) {
  for (const [key, value] of Object.entries(scopes)) {
    test(`${helper} applies ${key} from all supported property shapes`, () => {
      const property = JSON.stringify(key);
      const val = JSON.stringify(value);
      const actual = query(`(() => {
        class Scope { get [${property}]() { return ${val}; } }
        const shapes = [ { [${property}]: ${val} }, Object.create({ [${property}]: ${val} }),
          Object.defineProperty({}, ${property}, { value: ${val} }), new Scope() ];
        return shapes.map(scope => ${helper}(Object.assign(scope, { limit: 20 })).map(row => row.id));
      })()`);
      for (const ids of actual) assert.deepEqual(ids, expected);
    });
  }

  test(`${helper} scopes exact IDs and substring expansion while retaining locator precedence and union`, () => {
    const actual = query(`(() => {
      const scope = () => Object.create({ project: 'A' });
      return [
        ${helper}(Object.assign(scope(), { sessionId: 'session-20' })).map(r => r.id),
        ${helper}(Object.assign(scope(), { sessionId: 'session' })).map(r => r.id),
        ${helper}(Object.assign(scope(), { sessionId: 'session-0', limit: 20 })).map(r => r.id),
        ${helper}(Object.assign(scope(), { sessionId: 'session-11', sessions: ['session-00'], limit: 20 })).map(r => r.id),
        ${helper}(Object.assign(scope(), { sessionId: 'session-', limit: 20 })).map(r => r.id)
      ];
    })()`);
    assert.deepEqual(actual, [[], [], expected.slice(2), ['session-11', 'session-00'], expected.slice(0, 10)]);
  });
}

test('sessions and recent preserve descending order and default limits', () => {
  const [all, recent] = query('[sessions().map(r => r.id), recent().map(r => r.id)]');
  const ordered = ['session', ...Array.from({ length: 54 }, (_, i) => `session-${String(53 - i).padStart(2, '0')}`)];
  assert.deepEqual(all, ordered.slice(0, 50));
  assert.deepEqual(recent, ordered.slice(0, 10));
});
