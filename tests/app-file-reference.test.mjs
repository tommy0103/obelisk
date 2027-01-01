// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  buildEditorUrl,
  fileReferenceCandidates,
  normalizeRoots,
  resolveFileReference,
} from '../app/src/main/file-reference.ts';
import { fileSymlinkSkip } from './file-symlinks.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function tempProject() {
  // As the file system spells it: on Windows the temp path can hold a short name (`RUNNER~1`).
  const root = fs.realpathSync.native(makeTempDir('obelisk-file-ref-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const a = 1;\n');
  return root;
}

test('normalizeRoots keeps absolute paths and drops the rest', () => {
  assert.deepEqual(normalizeRoots(['/tmp/a', 'relative', '', null, undefined, '/tmp/a']), [path.resolve('/tmp/a')]);
});

test('candidates cover absolute, cwd-relative and project-relative shapes', () => {
  const candidates = fileReferenceCandidates({ rawPath: 'src/app.ts', cwd: '/tmp/proj' });
  assert.ok(candidates.includes(path.resolve('/tmp/proj', 'src/app.ts')));

  // A leading slash in transcripts usually means "project root", not filesystem root.
  const rooted = fileReferenceCandidates({ rawPath: '/src/app.ts', cwd: '/tmp/proj' });
  assert.ok(rooted.includes(path.resolve('/src/app.ts')));
  assert.ok(rooted.includes(path.resolve('/tmp/proj', 'src/app.ts')));
});

test('resolves a relative reference against the message cwd asynchronously', async () => {
  const root = tempProject();
  const pending = resolveFileReference({ rawPath: 'src/app.ts', cwd: root, roots: [] });
  assert.ok(pending instanceof Promise);
  assert.equal(await pending, path.join(root, 'src', 'app.ts'));
});

test('resolves leading-slash project-relative and absolute references inside roots', async () => {
  const root = tempProject();
  const expected = path.join(root, 'src', 'app.ts');
  // Absolute path /src/app.ts does not exist, so resolution must fall through to the cwd-relative candidate.
  assert.equal(await resolveFileReference({ rawPath: '/src/app.ts', cwd: root, roots: [] }), expected);
  assert.equal(await resolveFileReference({ rawPath: expected, cwd: null, roots: [root] }), expected);
});

test('falls through when an earlier candidate root is missing', async () => {
  const missingRoot = path.join(makeTempDir('obelisk-missing-root-'), 'absent');
  const root = tempProject();
  assert.equal(
    await resolveFileReference({ rawPath: 'src/app.ts', cwd: missingRoot, roots: [root] }),
    path.join(root, 'src', 'app.ts'),
  );
});

test('opens a file when the session recorded another spelling of its root', async () => {
  const root = tempProject();
  const expected = path.join(root, 'src', 'app.ts');
  const link = path.join(makeTempDir('obelisk-file-ref-link-'), 'project');
  fs.symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  const missing = path.join(link, 'absent');
  assert.equal(await resolveFileReference({ rawPath: 'src/app.ts', cwd: link, roots: [missing] }), expected);
  assert.equal(await resolveFileReference({ rawPath: path.join(link, 'src', 'app.ts'), cwd: null, roots: [missing, link] }), expected);

  const outside = makeTempDir('obelisk-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope\n');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await resolveFileReference({ rawPath: 'escape/secret.txt', cwd: link }), null);
});

test('opens a file when the session recorded its root in another letter case', { skip: process.platform !== 'win32' && 'only Windows paths ignore letter case everywhere' }, async () => {
  const root = tempProject();
  assert.equal(
    await resolveFileReference({ rawPath: 'src/app.ts', cwd: root.toLowerCase() }),
    path.join(root, 'src', 'app.ts'),
  );
});

test('refuses paths outside the session roots', async () => {
  const root = tempProject();
  const outside = makeTempDir('obelisk-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope\n');
  assert.equal(await resolveFileReference({ rawPath: path.join(outside, 'secret.txt'), cwd: root }), null);
  assert.equal(await resolveFileReference({ rawPath: '../../etc/hosts', cwd: root }), null);
});

test('refuses a symlink that escapes the session roots', { skip: fileSymlinkSkip }, async () => {
  const root = tempProject();
  const outside = makeTempDir('obelisk-outside-');
  const secret = path.join(outside, 'secret.txt');
  fs.writeFileSync(secret, 'nope\n');
  fs.symlinkSync(secret, path.join(root, 'escape.txt'));
  assert.equal(await resolveFileReference({ rawPath: 'escape.txt', cwd: root }), null);
});

test('refuses a directory link that escapes the session roots', async () => {
  const root = tempProject();
  const outside = makeTempDir('obelisk-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope\n');
  fs.symlinkSync(outside, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await resolveFileReference({ rawPath: 'escape/secret.txt', cwd: root }), null);
});

test('refuses directories, missing files and rootless queries', async () => {
  const root = tempProject();
  assert.equal(await resolveFileReference({ rawPath: 'src', cwd: root }), null);
  assert.equal(await resolveFileReference({ rawPath: 'src/nope.ts', cwd: root }), null);
  assert.equal(await resolveFileReference({ rawPath: 'src/app.ts', cwd: null, roots: [] }), null);
});

test('builds editor URLs with line and column', () => {
  assert.equal(buildEditorUrl({ filePath: '/p/a.ts', line: 42 }), 'vscode://file/p/a.ts:42');
  assert.equal(buildEditorUrl({ filePath: '/p/a.ts', line: 42, column: 7 }), 'vscode://file/p/a.ts:42:7');
  assert.equal(buildEditorUrl({ filePath: '/p/a.ts' }), 'vscode://file/p/a.ts');
  assert.equal(buildEditorUrl({ scheme: 'cursor', filePath: '/p/a.ts', line: 3 }), 'cursor://file/p/a.ts:3');
});

test('falls back to the default scheme and encodes spaces', () => {
  assert.equal(buildEditorUrl({ scheme: 'evil:', filePath: '/p/a.ts' }), 'vscode://file/p/a.ts');
  assert.equal(buildEditorUrl({ filePath: '/p/a b.ts', line: 1 }), 'vscode://file/p/a%20b.ts:1');
});

test('builds editor file URIs for Windows drives and UNC shares', () => {
  assert.equal(
    buildEditorUrl({ filePath: String.raw`C:\repo\design #1.md`, line: 42, column: 3 }),
    'vscode://file/C:/repo/design%20%231.md:42:3',
  );
  assert.equal(
    buildEditorUrl({ filePath: String.raw`\\server\share\design.md`, line: 42 }),
    'vscode://file//server/share/design.md:42',
  );
});

test('keeps filename query and fragment characters inside the URI path', () => {
  assert.equal(buildEditorUrl({ filePath: '/p/a#?.ts', line: 1 }), 'vscode://file/p/a%23%3F.ts:1');
});

test('ignores a zero or negative line number', () => {
  assert.equal(buildEditorUrl({ filePath: '/p/a.ts', line: 0 }), 'vscode://file/p/a.ts');
  assert.equal(buildEditorUrl({ filePath: '/p/a.ts', line: -3 }), 'vscode://file/p/a.ts');
});
