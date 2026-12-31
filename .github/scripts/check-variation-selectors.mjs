// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';

// A selector normally modifies one preceding character. Allow short runs
// (including duplicate emoji selectors), but flag longer runs for review.
const suspiciousRun = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]{4,}/u;
const paths = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' });
for (const path of paths.split('\0')) {
  if (!path || !lstatSync(path).isFile()) continue;
  const source = readFileSync(path, 'utf8');
  const match = suspiciousRun.exec(source);
  if (!match) continue;

  const lines = source.slice(0, match.index).split('\n');
  const column = [...lines.at(-1)].length + 1;
  const run = [...match[0]];
  const first = run[0].codePointAt(0).toString(16).toUpperCase();
  console.error(
    '%s:%d:%d: %d consecutive Unicode variation selectors starting with U+%s. Review the run and escape intentional test data.',
    JSON.stringify(path), lines.length, column, run.length, first,
  );
  process.exitCode = 1;
}
