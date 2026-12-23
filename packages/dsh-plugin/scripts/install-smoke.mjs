// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(pluginRoot, '../..')
// Windows cannot start npm.cmd without a shell, and a shell would split temp
// paths that contain spaces. Run the npm that started this script through Node.
const npmCli = process.env.npm_execpath
if (!npmCli) {
  throw new Error('npm_execpath is not set; run npm run smoke:install --workspace @obelisk/dsh-obelisk-plugin')
}
const root = mkdtempSync(join(tmpdir(), 'obelisk-dsh-install-'))

function runNpm(args, cwd) {
  execFileSync(process.execPath, [npmCli, ...args], {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, npm_config_cache: join(root, 'npm-cache') },
  })
}

function initProject(path) {
  writeFileSync(join(path, 'package.json'), JSON.stringify({ private: true }, null, 2))
}

try {
  runNpm(['pack', '--workspace', '@obelisk/dsh-obelisk-plugin', '--pack-destination', root], repoRoot)
  const tarball = join(root, readdirSync(root).find(file => file.endsWith('.tgz')) ?? '')
  if (!tarball.endsWith('.tgz')) throw new Error('DSH plugin pack did not produce a tarball')

  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
  if (manifest.dependencies?.['@obelisk/core'] !== undefined) {
    throw new Error('distributable DSH plugin must not depend on private @obelisk/core')
  }
  const identityAdapter = readFileSync(join(pluginRoot, 'dist', 'context-window-identity.js'), 'utf8')
  if (identityAdapter.includes('@obelisk/core')) {
    throw new Error('packed context-window identity must resolve to the vendored shared implementation')
  }

  const npmProject = join(root, 'npm-project')
  const pnpmProject = join(root, 'pnpm-project')
  for (const project of [npmProject, pnpmProject]) {
    mkdirSync(project)
    initProject(project)
  }
  runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], npmProject)
  runNpm([
    'exec', '--yes', '--package=pnpm@11.1.2', '--',
    'pnpm', 'add', '--ignore-scripts', '--store-dir', join(root, 'pnpm-store'), tarball,
  ], pnpmProject)
} finally {
  rmSync(root, { recursive: true, force: true })
}
