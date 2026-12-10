// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isTruthyEnv(value) {
  const trimmed = value?.trim();
  return Boolean(trimmed && trimmed !== '0' && trimmed.toLowerCase() !== 'false');
}

function resolveElectronDir() {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve('electron/package.json'));
}

function readInstalledExecutable(electronDir, env) {
  const pathFile = path.join(electronDir, 'path.txt');
  let relativeExecutable;
  try {
    relativeExecutable = readFileSync(pathFile, 'utf8').trim();
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  if (!relativeExecutable) return null;
  const distDir = env.ELECTRON_OVERRIDE_DIST_PATH?.trim() || path.join(electronDir, 'dist');
  const executablePath = path.join(distDir, relativeExecutable);
  return existsSync(executablePath) ? executablePath : null;
}

export function ensureElectronBinary({
  electronDir,
  env = process.env,
  spawn = spawnSync,
  nodeExecPath = process.execPath,
} = {}) {
  if (isTruthyEnv(env.ELECTRON_SKIP_BINARY_DOWNLOAD)) {
    return { action: 'skipped', reason: 'env_skip' };
  }
  if (env.ELECTRON_EXEC_PATH?.trim()) {
    return { action: 'skipped', reason: 'exec_path_override' };
  }

  const resolvedDir = electronDir ?? resolveElectronDir();
  const existing = readInstalledExecutable(resolvedDir, env);
  if (existing) {
    return { action: 'present', executablePath: existing };
  }

  const installScript = path.join(resolvedDir, 'install.js');
  if (!existsSync(installScript)) {
    throw new Error(`Cannot find Electron installer at ${installScript}; run "npm ci" in app/ first.`);
  }

  const result = spawn(nodeExecPath, [installScript], {
    cwd: resolvedDir,
    env,
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(`Failed to run Electron installer (${installScript}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.signal ? `signal ${result.signal}` : `exit code ${result.status}`;
    throw new Error(
      `Electron binary install failed (${detail}). Run "npx --no-install install-electron" in app/ for details.`,
    );
  }

  const installed = readInstalledExecutable(resolvedDir, env);
  if (!installed) {
    throw new Error(
      `Electron installer exited 0 but did not produce path.txt and its binary under ${resolvedDir}.`,
    );
  }
  return { action: 'installed', executablePath: installed };
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const invoked = realpathSync(path.resolve(process.argv[1]));
    const self = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? invoked.toLowerCase() === self.toLowerCase()
      : invoked === self;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectRun()) {
  try {
    ensureElectronBinary();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
  }
}
