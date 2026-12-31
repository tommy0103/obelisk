// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

import { makeTempDir } from './temp-dirs.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';

test('build:core emits an importable package with its schema resource', async () => {
  // Other test files import packages/core/dist while this one runs, and a build
  // starts by deleting it. Build a copy of the package that only this test reads.
  const consumerRoot = makeTempDir('obelisk-core-build-');
  const packageRoot = join(consumerRoot, 'node_modules', '@obelisk', 'core');
  const coreDist = join(packageRoot, 'dist');
  mkdirSync(packageRoot, { recursive: true });
  copyFileSync(join(repoRoot, 'packages', 'core', 'package.json'), join(packageRoot, 'package.json'));
  // Resolve the package specifiers below as a module beside that copy would, so
  // they go through its `exports` map. The specifiers stay literal for knip.
  const parentURL = pathToFileURL(join(consumerRoot, 'consumer.mjs')).href;
  registerHooks({
    resolve: (specifier, context, nextResolve) => nextResolve(
      specifier,
      specifier.startsWith('@obelisk/core') ? { ...context, parentURL } : context,
    ),
  });

  execFileSync(npmCommand, ['run', 'build:core'], {
    cwd: repoRoot,
    env: { ...process.env, OBELISK_CORE_BUILD_ROOT: packageRoot },
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: 'pipe',
  });

  assert.ok(existsSync(join(coreDist, 'schema.sql')), 'compiled Core is missing schema.sql');
  const core = await import(`${pathToFileURL(join(coreDist, 'core.js')).href}?test=${Date.now()}`);
  assert.equal(typeof core.buildIndex, 'function');
  assert.equal(typeof core.searchText, 'function');
  assert.equal(typeof core.executeQuery, 'function');
  assert.equal(typeof core.executeAttune, 'function');

  const omp = await import(`${pathToFileURL(join(coreDist, 'providers', 'omp.js')).href}?test=${Date.now()}`);
  assert.equal(typeof omp.createOmpProvider, 'function');
  assert.equal(omp.createOmpProvider().descriptor.id, 'omp');

  const pi = await import(`${pathToFileURL(join(coreDist, 'providers', 'pi.js')).href}?test=${Date.now()}`);
  assert.equal(typeof pi.createPiProvider, 'function');
  assert.equal(pi.createPiProvider().descriptor.id, 'pi');

  const copilot = await import(`${pathToFileURL(join(coreDist, 'providers', 'copilot.js')).href}?test=${Date.now()}`);
  assert.equal(typeof copilot.createCopilotProvider, 'function');
  assert.equal(copilot.createCopilotProvider().descriptor.id, 'copilot');

  const dsbot = await import(`${pathToFileURL(join(coreDist, 'providers', 'dsbot.js')).href}?test=${Date.now()}`);
  assert.equal(typeof dsbot.createDsBotProvider, 'function');
  assert.equal(dsbot.createDsBotProvider().descriptor.id, 'dsbot');

  const dsbotExport = await import('@obelisk/core/providers/dsbot');
  assert.equal(typeof dsbotExport.createDsBotProvider, 'function');
  assert.equal(dsbotExport.createDsBotProvider().descriptor.id, 'dsbot');

  const usf = await import('@obelisk/core/usf');
  const usfCodec = await import('@obelisk/core/usf-codec');
  const persistUsfMod = await import('@obelisk/core/persist-usf');
  assert.equal(typeof persistUsfMod.persistUsf, 'function');
  assert.equal(typeof persistUsfMod.retractUsfSession, 'function');
  assert.equal(typeof persistUsfMod.projectUsfRecords, 'function');
  assert.equal(typeof usf.persistUsf, 'function');
  assert.equal(typeof core.persistUsf, 'function');
  const assembled = usf.assembleUsf([{
    kind: 'message', uuid: 'package-usf', session_id: 'package-session', role: 'user',
    timestamp: null, text: 'hello', visibility: 'visible', source: 'test',
  }]);
  assert.equal(assembled.sessions[0].session.turns[0].items[0].content, 'hello');
  assert.equal(typeof usfCodec.canonicalizeUsfJson, 'function');
  assert.deepEqual(usf.validateUsf(assembled.sessions[0].session, { verifyTurnIds: true }), []);
  assert.deepEqual(usf.validateUsf(usf.publishedUsf(assembled.sessions[0].session), { profile: 'published', verifyTurnIds: true }), []);

  // Self-contained flat dist layout vendors _adaptive-watcher and rewrites relative declaration specifiers.
  assert.ok(existsSync(join(coreDist, '_adaptive-watcher', 'index.js')), 'compiled Core is missing vendored _adaptive-watcher/index.js');
  assert.ok(existsSync(join(coreDist, '_adaptive-watcher', 'index.d.ts')), 'compiled Core is missing vendored _adaptive-watcher/index.d.ts');
  const typesDts = readFileSync(join(coreDist, 'providers', 'types.d.ts'), 'utf8');
  assert.equal(typesDts.includes('adaptive-watcher/src/'), false, 'compiled types.d.ts must not leak source-tree adaptive-watcher paths');
  assert.ok(typesDts.includes('../_adaptive-watcher/types.js'), 'compiled types.d.ts must reference vendored _adaptive-watcher');

  const watchRunner = await import('@obelisk/core/watch-runner');
  assert.equal(typeof watchRunner.createWatchRunner, 'function');
  const watchRunnerJs = readFileSync(join(coreDist, 'watch-runner.js'), 'utf8');
  assert.equal(watchRunnerJs.includes('adaptive-watcher/src/'), false, 'compiled watch-runner.js must not leak source-tree adaptive-watcher paths');
  assert.ok(watchRunnerJs.includes('./_adaptive-watcher/index.js'), 'compiled watch-runner.js must import vendored _adaptive-watcher');

  // @obelisk/core/usf-interop must have zero transitive node:* imports for browser reuse (Module 2c).
  const usfInterop = await import('@obelisk/core/usf-interop');
  const traceIo = await import('@obelisk/core/trace-io');
  assert.equal(typeof traceIo.selectIndexedSessions, 'function');
  assert.equal(typeof traceIo.exportIndexedSessionsAsUsf, 'function');
  assert.equal(typeof traceIo.importExternalTraceIntoDb, 'function');
  assert.equal(typeof usfInterop.toAtif, 'function');
  assert.equal(typeof usfInterop.fromAtif, 'function');
  assert.equal(typeof usfInterop.toHfSts, 'function');
  assert.equal(typeof usfInterop.fromHfSts, 'function');
  assert.equal(typeof usfInterop.detectTraceFormat, 'function');
  assert.equal(typeof usfInterop.parseTraceText, 'function');
  assert.equal(typeof usfInterop.serializeTrace, 'function');

  const interopEntry = join(coreDist, 'usf-interop.js');
  assert.ok(existsSync(interopEntry), 'compiled Core is missing dist/usf-interop.js');
  const visited = new Set();
  const nodeImports = [];
  const importPattern = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const walkModuleGraph = (filePath) => {
    const resolved = resolve(filePath);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    const content = readFileSync(resolved, 'utf8');
    for (const match of content.matchAll(importPattern)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      if (spec.startsWith('node:')) {
        nodeImports.push(`${resolved} -> ${spec}`);
      } else if (spec.startsWith('.')) {
        walkModuleGraph(resolve(dirname(resolved), spec));
      }
    }
  };
  walkModuleGraph(interopEntry);
  assert.ok(visited.size >= 3, 'module graph walk must traverse usf-interop.js, usf-hash.js, and usf-model.js');
  assert.deepEqual(nodeImports, [], 'dist/usf-interop.js transitive graph must contain zero node:* imports');

  // Verify pure-JS SHA-256 directly on exact 55/56/63/64/65/119/120/128-byte UTF-8 boundaries, astral emoji, and >1MB.
  const usfHash = await import(`${pathToFileURL(join(coreDist, 'usf-hash.js')).href}?test=${Date.now()}`);
  for (const text of [
    '',
    'a'.repeat(55),
    'b'.repeat(56),
    'c'.repeat(63),
    'd'.repeat(64),
    'e'.repeat(65),
    'f'.repeat(119),
    'g'.repeat(120),
    'h'.repeat(128),
    '🚀'.repeat(14), // 56 UTF-8 bytes
    'Obelisk USF v1 🚀 多字节 Emoji 校验 — 𝔘𝔫𝔦𝔠𝔬𝔡𝔢',
    'x'.repeat(1_050_000),
  ]) {
    const expectedHex = createHash('sha256').update(text, 'utf8').digest('hex');
    assert.equal(usfHash.sha256Hex(text), expectedHex);
  }

  // Issue #464: directly importing built dist/quickjs-runner.js in a fresh process must not hit circular TDZ.
  const distQuickJsRunner = join(coreDist, 'quickjs-runner.js');
  assert.ok(existsSync(distQuickJsRunner), 'compiled Core is missing dist/quickjs-runner.js');
  execFileSync(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(pathToFileURL(distQuickJsRunner).href)}).then((m) => { if (typeof m.createQuickJsWasmScriptRunner !== 'function') process.exit(2); })`,
    ],
    { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' },
  );
});
