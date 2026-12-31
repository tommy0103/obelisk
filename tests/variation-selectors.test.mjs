// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './temp-dirs.mjs';

const script = fileURLToPath(new URL('../.github/scripts/check-variation-selectors.mjs', import.meta.url));

test('CI allows ordinary variants and flags four consecutive selectors in tracked files', () => {
  const cwd = makeTempDir('obelisk-selectors-');
  const scan = () => spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, 'emoji.txt'), '⚠\uFE0F 漢\u{E0100} 🛠\uFE0F\uFE0F\uFE0F');
  execFileSync('git', ['add', 'emoji.txt'], { cwd });
  writeFileSync(join(cwd, 'mixed run.js'), 'first\n😀\uFE00\uFE0F\u{E0100}\u{E01EF}');
  writeFileSync(join(cwd, 'supplement.txt'), '\u{E0100}'.repeat(5));
  const clean = scan();
  assert.equal(clean.status, 0, clean.stderr);

  execFileSync('git', ['add', 'mixed run.js', 'supplement.txt'], { cwd });
  const rejected = scan();
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /"mixed run\.js":2:2: 4 consecutive Unicode variation selectors starting with U\+FE00/);
  assert.match(rejected.stderr, /"supplement\.txt":1:1: 5 consecutive Unicode variation selectors starting with U\+E0100/);
});
