// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { repoRoot } from './cli-test-helpers.mjs';

test('the CI job that runs on Windows has one command per step', () => {
  const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'cli.yml'), 'utf8');
  const [job = ''] = workflow.match(/^ {2}package:\n[\s\S]*?(?=^ {2}\w+:\n)/m) ?? [];

  assert.match(job, /windows-latest/);
  assert.doesNotMatch(job, /run: \|/, 'PowerShell hides a failure of any command but the last; use one step for each');
});
