// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const cliEntry = join(repoRoot, 'packages', 'cli', 'dist', 'cli', 'src', 'obelisk.js');

export function cliEnv({ home, env = {} } = {}) {
  const childEnv = {
    ...process.env,
    ...(home ? {
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: join(home, '.config'),
    } : {}),
    ...env,
  };
  // The codex provider resolves `$CODEX_HOME` with higher precedence than
  // `~/.codex`; a harness-exported CODEX_HOME would point CLI tests at the
  // real sessions root instead of the temp HOME.
  if (!Object.hasOwn(env, 'CODEX_HOME')) delete childEnv.CODEX_HOME;
  // The deepseek provider resolves `$DSH_HOME/sessions` with higher precedence
  // than `~/.dsh/sessions`; a harness-exported DSH_HOME would point CLI tests
  // at the real sessions root instead of the temp HOME.
  if (!Object.hasOwn(env, 'DSH_HOME')) delete childEnv.DSH_HOME;
  // The hermes provider resolves $HERMES_HOME/state.db with higher precedence than
  // ~/.hermes/state.db; a harness-exported HERMES_HOME would point CLI tests at the
  // real store instead of the temp HOME.
  if (!Object.hasOwn(env, 'HERMES_HOME')) delete childEnv.HERMES_HOME;
  // Keep an inherited Devin data root from pointing CLI tests at the real store.
  if (!Object.hasOwn(env, 'XDG_DATA_HOME')) delete childEnv.XDG_DATA_HOME;
  // Keep inherited MiniMax data root overrides from pointing CLI tests at a real store.
  if (!Object.hasOwn(env, 'MINIMAX_DATA_DIR')) delete childEnv.MINIMAX_DATA_DIR;
  if (!Object.hasOwn(env, 'MAVIS_DATA_DIR')) delete childEnv.MAVIS_DATA_DIR;
  return childEnv;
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
