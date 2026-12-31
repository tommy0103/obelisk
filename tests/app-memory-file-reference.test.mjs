// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveMemoryFileReference, resolveMemoryFileReferences } from '../app/src/main/memory-file-reference.ts';
import { fileSymlinkSkip } from './file-symlinks.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function fakeDb(memory, sessions) {
  return { prepare(sql) { return { all: () => sessions, get(...args) {
    if (sql.includes('FROM memories')) return memory.id === args[0] ? memory : undefined;
    if (sql.includes('project_path = ?')) return sessions.some(session => session.project_path === args[0]) ? { 1: 1 } : undefined;
    if (sql.includes('FROM sessions WHERE id')) return sessions.find(session => session.id === args[0]);
    return undefined;
  } }; } };
}

test('memory relative references use the indexed conventional root, line suffixes, and realpath containment', async () => {
  const root = makeTempDir('obelisk-memory-file-ref-');
  const memoryDir = path.join(root, '.obelisk', 'memories');
  fs.mkdirSync(memoryDir, { recursive: true });
  const memoryPath = path.join(memoryDir, 'note.md');
  const outside = makeTempDir('obelisk-memory-outside-');
  fs.writeFileSync(memoryPath, 'memory');
  fs.writeFileSync(path.join(root, 'README.md'), 'readme');
  fs.writeFileSync(path.join(memoryDir, 'Makefile'), 'make');
  fs.mkdirSync(path.join(memoryDir, 'build'));
  fs.writeFileSync(path.join(memoryDir, 'build', 'Makefile'), 'make');
  fs.writeFileSync(path.join(root, 'inside space.md'), 'space');
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const db = fakeDb({ id: 'm1', path: memoryPath, project: null, session_id: null }, [{ project_path: root }]);

  assert.deepEqual(
    await resolveMemoryFileReferences(db, 'm1', [
      '../../README.md:42', '../../inside%20space.md:7', './Makefile:7', 'build/Makefile:7',
      'Makefile:7', '../../escape/secret.md', 'https://example.com', '/etc/passwd',
    ]),
    ['../../README.md:42', '../../inside%20space.md:7', './Makefile:7', 'build/Makefile:7', 'Makefile:7'],
  );
  assert.deepEqual(await resolveMemoryFileReference(db, 'm1', '../../README.md:42'), { filePath: path.join(root, 'README.md'), line: 42 });
  assert.equal(await resolveMemoryFileReference(db, 'm1', '../../escape/secret.md'), null);
});

test('memory relative references refuse a file symlink that escapes the project', { skip: fileSymlinkSkip }, async () => {
  const root = makeTempDir('obelisk-memory-file-link-');
  const memoryPath = path.join(root, '.obelisk', 'memories', 'note.md');
  fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
  fs.writeFileSync(memoryPath, 'memory');
  const outside = makeTempDir('obelisk-memory-outside-');
  fs.writeFileSync(path.join(outside, 'secret.md'), 'secret');
  fs.symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'escape.md'));
  const db = fakeDb({ id: 'm4', path: memoryPath, project: null, session_id: null }, [{ project_path: root }]);
  assert.deepEqual(await resolveMemoryFileReferences(db, 'm4', ['../../escape.md']), []);
  assert.equal(await resolveMemoryFileReference(db, 'm4', '../../escape.md'), null);
});

test('a symlinked project root keeps relative references scoped to its canonical project', async () => {
  const root = makeTempDir('obelisk-memory-root-');
  const aliasParent = makeTempDir('obelisk-memory-alias-');
  const alias = path.join(aliasParent, 'project');
  const memoryDir = path.join(root, '.obelisk', 'memories');
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'note.md'), 'memory');
  fs.writeFileSync(path.join(root, 'README.md'), 'readme');
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const memoryPath = path.join(alias, '.obelisk', 'memories', 'note.md');
  const db = fakeDb({ id: 'm3', path: memoryPath, project: null, session_id: null }, [{ project_path: alias }]);
  assert.deepEqual(await resolveMemoryFileReferences(db, 'm3', ['../../README.md:12']), ['../../README.md:12']);
});

test('a linked memory falls back to its session project and rejects contradictory project metadata', async () => {
  const root = makeTempDir('obelisk-memory-linked-');
  const memoryPath = path.join(root, 'notes', 'memory.md');
  fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
  fs.writeFileSync(memoryPath, 'memory');
  fs.writeFileSync(path.join(root, 'src.ts'), 'source');
  const session = { id: 's1', project: 'project-a', project_path: root };
  const memory = { id: 'm2', path: memoryPath, project: 'project-a', session_id: 's1' };
  assert.equal((await resolveMemoryFileReference(fakeDb(memory, [session]), 'm2', '../src.ts:9'))?.line, 9);
  assert.equal(await resolveMemoryFileReference(fakeDb({ ...memory, project: 'project-b' }, [session]), 'm2', '../src.ts:9'), null);
});
