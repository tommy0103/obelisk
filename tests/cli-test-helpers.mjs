// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isolateEnv } from './isolated-env.mjs';
import { makeTempDir } from './temp-dirs.mjs';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const cliEntry = join(repoRoot, 'packages', 'cli', 'dist', 'cli', 'src', 'obelisk.js');

/** The environment for a process a test spawns: `home` holds every store, `env` adds to it. */
export function cliEnv({ home = makeTempDir('obelisk-cli-home-'), env = {} } = {}) {
  return { ...isolateEnv({ ...process.env }, home), ...env };
}

export function runCli(args, { home, env = {}, cwd = repoRoot, input } = {}) {
  return spawnSync(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    cliEntry,
    ...args,
  ], {
    cwd,
    env: cliEnv({ home, env }),
    encoding: 'utf8',
    ...(input !== undefined ? { input } : {}),
  });
}

/** A two-message Claude Code session under `home`, as Claude Code writes it. */
export function seedLocalClaudeSession(home, {
  projectSlug = '-work-trace-proj',
  sessionId = 'local-trace-1',
  cwd = '/work/trace-proj',
  replyText = 'Short assistant reply',
  day = '2026-07-01',
} = {}) {
  const dir = join(home, '.claude', 'projects', projectSlug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const lines = [
    {
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      sessionId,
      timestamp: `${day}T10:00:00.000Z`,
      cwd,
      gitBranch: 'main',
      version: '2.1.0',
      message: { role: 'user', content: `Prompt for ${sessionId}` },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      sessionId,
      timestamp: `${day}T10:00:02.000Z`,
      cwd,
      gitBranch: 'main',
      version: '2.1.0',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 400, output_tokens: 120 },
        content: [{ type: 'text', text: replyText }],
      },
    },
  ];
  writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return filePath;
}
