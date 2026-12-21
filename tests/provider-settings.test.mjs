// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join, normalize, resolve } from 'node:path';

import {
  createConfiguredBuiltinProviderRuntime,
  getCopilotEditions,
  isValidRetiredProviders,
  readPersistedProviderSettings,
  resolveProviderRoots,
  resolveCodexConfiguredRoots,
} from '../packages/core/src/provider-settings.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import {
  assertValidPersistedSetting,
  buildSourceCatalog,
  setPersistedSetting,
} from '../app/src/main/provider-settings.ts';
import { makeTempDir } from './temp-dirs.mjs';

const probeHomeDir = resolve('obelisk-provider-settings-home');

function provider(id, defaultRoot, color, descriptor = {}) {
  return {
    name: id,
    descriptor: { id, name: `${id} name`, vendor: `${id} vendor`, defaultRoot, color, ...descriptor },
    watchTargets: () => [],
    discover: () => [],
    *parse() { yield* []; return null; },
    raw: () => null,
  };
}

test('provider roots and source settings are derived from the registry without source branches', () => {
  const registry = createProviderRegistry([
    provider('alpha', '/default/alpha', '#112233'),
    provider('beta', '/default/beta', '#445566'),
  ]);
  const persisted = {
    alphaDir: '/legacy/alpha',
    providerRoots: { beta: '/custom/beta' },
  };

  assert.deepEqual(resolveProviderRoots(registry, persisted), {
    alpha: normalize('/legacy/alpha'),
    beta: normalize('/custom/beta'),
  });

  const rootsChanged = setPersistedSetting(persisted, 'providerRoots.alpha', '/custom/alpha');
  assert.equal(rootsChanged, true);
  assert.deepEqual(persisted.providerRoots, {
    alpha: '/custom/alpha',
    beta: '/custom/beta',
  });

  const sources = buildSourceCatalog({
    registry,
    roots: resolveProviderRoots(registry, persisted),
    stats: new Map([
      ['alpha', { sessionCount: 2, lastIndexed: '2026-07-20T10:00:00.000Z' }],
      ['beta', { sessionCount: 0, lastIndexed: '' }],
    ]),
    pathExists: path => path === normalize('/custom/alpha') || path === normalize('/custom/beta'),
  });

  assert.deepEqual(sources, [
    {
      id: 'alpha', name: 'alpha name', vendor: 'alpha vendor', color: '#112233',
      path: normalize('/custom/alpha'), settingKey: 'providerRoots.alpha', exists: true,
      sessionCount: 2, lastIndexed: '2026-07-20T10:00:00.000Z',
      status: 'ok', statusText: 'Connected',
    },
    {
      id: 'beta', name: 'beta name', vendor: 'beta vendor', color: '#445566',
      path: normalize('/custom/beta'), settingKey: 'providerRoots.beta', exists: true,
      sessionCount: 0, lastIndexed: '', status: 'warn', statusText: 'No sessions found',
    },
  ]);
});

test('removing a generic provider root restores its descriptor default', () => {
  const registry = createProviderRegistry([provider('gamma', '/default/gamma', '#778899')]);
  const persisted = { providerRoots: { gamma: '/custom/gamma' } };

  assert.equal(setPersistedSetting(persisted, 'providerRoots.gamma', null), true);
  assert.deepEqual(resolveProviderRoots(registry, persisted), { gamma: '/default/gamma' });
});

test('Copilot editions default to both on and preserve legacy custom roots until restored', () => {
  const persisted = { copilotDir: '/legacy/copilot' };
  assert.deepEqual(getCopilotEditions(persisted).map((edition) => edition.enabled), [true, true]);
  assert.equal(setPersistedSetting(persisted, 'copilotEditions.stable', false), true);
  assert.deepEqual(getCopilotEditions(persisted).map((edition) => edition.enabled), [false, true]);
  assert.equal(createConfiguredBuiltinProviderRuntime(persisted).roots.copilot, normalize('/legacy/copilot'));
  assert.equal(setPersistedSetting(persisted, 'providerRoots.copilot', null), true);
  assert.equal(persisted.copilotDir, undefined);
  assert.equal(createConfiguredBuiltinProviderRuntime(persisted).roots.copilot, getCopilotEditions(persisted)[1].path);
  assert.equal(setPersistedSetting(persisted, 'copilotEditions.stable', true), true);
  assert.equal(persisted.copilotEditions, undefined);
  assert.deepEqual(getCopilotEditions(persisted).map((edition) => edition.enabled), [true, true]);
});

test('source catalog surfaces exact provider issues without hiding indexed sessions', () => {
  const registry = createProviderRegistry([
    provider('alpha', '/default/alpha', '#112233'),
  ]);

  assert.deepEqual(buildSourceCatalog({
    registry,
    roots: { alpha: '/custom/alpha' },
    stats: new Map([
      ['alpha', { sessionCount: 2, lastIndexed: '2026-07-20T10:00:00.000Z' }],
    ]),
    sourceIssues: [{
      provider: 'alpha',
      path: '/custom/alpha/locked',
      error: 'EACCES: permission denied',
    }],
    pathExists: () => true,
  }), [{
    id: 'alpha',
    name: 'alpha name',
    vendor: 'alpha vendor',
    color: '#112233',
    path: '/custom/alpha',
    settingKey: 'providerRoots.alpha',
    exists: true,
    sessionCount: 2,
    lastIndexed: '2026-07-20T10:00:00.000Z',
    status: 'warn',
    statusText: 'Index issue: /custom/alpha/locked — EACCES: permission denied',
  }]);
});

test('an ambiguous provider default stays omitted until the user selects a root', () => {
  const registry = createProviderRegistry([
    provider('relative', '/fallback/relative', '#999999', {
      requiresExplicitRoot: true,
      rootResolutionReason: 'Relative runtime setting needs an explicit folder',
    }),
  ]);

  assert.deepEqual(resolveProviderRoots(registry), {});
  assert.deepEqual(resolveProviderRoots(registry, {
    providerRoots: { relative: '/fallback/relative' },
  }), {
    relative: normalize('/fallback/relative'),
  });
  assert.deepEqual(buildSourceCatalog({
    registry,
    roots: {},
    pathExists: () => true,
  }), [{
    id: 'relative',
    name: 'relative name',
    vendor: 'relative vendor',
    color: '#999999',
    path: '/fallback/relative',
    settingKey: 'providerRoots.relative',
    exists: true,
    sessionCount: 0,
    lastIndexed: '',
    status: 'error',
    statusText: 'Relative runtime setting needs an explicit folder',
  }]);
});

test('provider roots expand a persisted home-relative path before registry construction', () => {
  const registry = createProviderRegistry([
    provider('alpha', '/default/alpha', '#112233'),
  ]);

  assert.deepEqual(resolveProviderRoots(
    registry,
    { providerRoots: { alpha: '~/custom/sessions' } },
    { homeDir: probeHomeDir },
  ), {
    alpha: join(probeHomeDir, 'custom', 'sessions'),
  });
});

test('relative provider roots never depend on the Obelisk process cwd', () => {
  const registry = createProviderRegistry([
    provider('alpha', '/default/alpha', '#112233'),
    provider('explicit', '/fallback/explicit', '#445566', { requiresExplicitRoot: true }),
  ]);

  assert.deepEqual(resolveProviderRoots(registry, {
    providerRoots: { alpha: './alpha', explicit: '../explicit' },
  }), {});
});

test('an invalid persisted root disables that provider instead of selecting its default', () => {
  const rawDir = makeTempDir('obelisk-disabled-provider-');
  const rawPath = join(rawDir, 'session.jsonl');
  writeFileSync(rawPath, '{"uuid":"raw-message","message":{"content":"preserved"}}\n');
  const runtime = createConfiguredBuiltinProviderRuntime({
    providerRoots: { claude: './relative-claude' },
  }, {
    homeDir: probeHomeDir,
    baseRoots: { claude: '/default/claude' },
  });
  const claude = runtime.registry.get('claude');

  assert.equal(runtime.roots.claude, undefined);
  assert.equal(claude.descriptor.requiresExplicitRoot, true);
  assert.deepEqual(claude.watchTargets('/default/claude'), []);
  let issue;
  assert.deepEqual(claude.discover({
    lastCursor: () => null,
    indexedSessions: () => [],
  }), []);
  assert.deepEqual(claude.discover({
    lastCursor: () => null,
    indexedSessions: () => [{ sessionId: 'claude:preserved', jsonlPath: rawPath }],
    reportIncompleteInventory(value) { issue = value; },
  }), []);
  assert.deepEqual(issue, {
    path: rawPath,
    error: 'Configured claude root must be absolute or start with ~',
  });
  assert.match(claude.raw({
    source: 'claude',
    messageUuid: 'raw-message',
    session: { id: 'claude:preserved', jsonl_path: rawPath },
    agentId: null,
    cursor: null,
    subagent: null,
    workflowAgent: null,
  }).text, /preserved/);
  rmSync(rawDir, { recursive: true, force: true });
});

test('malformed provider root containers cannot select defaults and are repairable', () => {
  const registry = createProviderRegistry([
    provider('alpha', '/default/alpha', '#112233'),
  ]);

  assert.deepEqual(resolveProviderRoots(registry, { providerRoots: [] }), {});
  assert.deepEqual(resolveProviderRoots(registry, { providerRoots: 'invalid' }), {});

  const persisted = { providerRoots: [] };
  assert.equal(setPersistedSetting(persisted, 'providerRoots.alpha', '/custom/alpha'), true);
  assert.deepEqual(persisted.providerRoots, { alpha: '/custom/alpha' });
});

test('settings reader rejects malformed provider root containers', () => {
  const directory = makeTempDir('obelisk-provider-settings-');
  const settingsPath = join(directory, 'settings.json');
  try {
    for (const providerRoots of [[], 'invalid']) {
      writeFileSync(settingsPath, JSON.stringify({ providerRoots }));
      const result = readPersistedProviderSettings(settingsPath);
      assert.equal(result.ok, false);
      assert.deepEqual(result.settings, {});
      assert.match(result.error, /providerRoots are not an object/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('providerRoots.codex accepts validated non-empty root arrays and rejects invalid arrays without fallback', () => {
  const homeDir = probeHomeDir;
  const valid = {
    providerRoots: {
      codex: ['~/.codex', '~/profiles/codex-work', join(probeHomeDir, '.codex')],
    },
  };
  assert.deepEqual(resolveCodexConfiguredRoots(valid, { homeDir }), [
    normalize(join(probeHomeDir, '.codex')),
    normalize(join(probeHomeDir, 'profiles', 'codex-work')),
  ]);
  const runtime = createConfiguredBuiltinProviderRuntime(valid, { homeDir });
  assert.equal(runtime.roots.codex, normalize(join(probeHomeDir, '.codex')));
  const codex = runtime.registry.get('codex');
  assert.equal(codex.descriptor.requiresExplicitRoot, undefined);
  assert.deepEqual(codex.watchTargets(runtime.roots.codex), [
    { kind: 'tree', path: join(normalize(join(probeHomeDir, '.codex')), 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: join(normalize(join(probeHomeDir, '.codex')), 'archived_sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join(normalize(join(probeHomeDir, '.codex')), 'session_index.jsonl') },
    { kind: 'tree', path: join(normalize(join(probeHomeDir, 'profiles', 'codex-work')), 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: join(normalize(join(probeHomeDir, 'profiles', 'codex-work')), 'archived_sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join(normalize(join(probeHomeDir, 'profiles', 'codex-work')), 'session_index.jsonl') },
  ]);

  // Saving unrelated settings preserves the configured codex array.
  assert.equal(setPersistedSetting(valid, 'editorScheme', 'cursor'), false);
  assert.equal(setPersistedSetting(valid, 'providerRoots.claude', '/custom/claude'), true);
  assert.deepEqual(valid.providerRoots.codex, ['~/.codex', '~/profiles/codex-work', join(probeHomeDir, '.codex')]);

  for (const invalidCodex of [[], [''], ['/valid', './relative'], [123]]) {
    const invalidRuntime = createConfiguredBuiltinProviderRuntime({
      providerRoots: { codex: invalidCodex },
    }, {
      homeDir,
      baseRoots: { codex: '/default/codex' },
    });
    assert.equal(invalidRuntime.roots.codex, undefined);
    const disabled = invalidRuntime.registry.get('codex');
    assert.equal(disabled.descriptor.requiresExplicitRoot, true);
    assert.match(disabled.descriptor.rootResolutionReason, /non-empty list/i);
    assert.deepEqual(disabled.watchTargets('/default/codex'), []);
    assert.deepEqual(disabled.discover({ lastCursor: () => null, indexedSessions: () => [] }), []);
  }

  // Providers that accept a single root still reject array values.
  const hermesArrayRuntime = createConfiguredBuiltinProviderRuntime({
    providerRoots: { hermes: ['/a', '/b'] },
  }, { homeDir });
  assert.equal(hermesArrayRuntime.roots.hermes, undefined);
  assert.equal(hermesArrayRuntime.registry.get('hermes').descriptor.requiresExplicitRoot, true);
});

test('retiredProviders preserves indexed sessions without discovering or watching sources and resumes when removed', () => {
  const homeDir = makeTempDir('obelisk-retired-providers-');
  const settings = { retiredProviders: ['hermes', 'codex'] };
  const { registry, roots } = createConfiguredBuiltinProviderRuntime(settings, {
    homeDir,
    openHermesStore: () => { throw new Error('Hermes store must not open'); },
  });
  for (const [providerId, sessionId, jsonlPath] of [
    ['hermes', 'old-hermes-id', '/missing/state.db'],
    ['codex', 'old-codex-id', '/missing/codex.jsonl'],
  ]) {
    const provider = registry.get(providerId);
    const retained = [];
    assert.deepEqual(provider.watchTargets(roots[providerId]), []);
    assert.deepEqual(provider.watchHints(roots[providerId]), []);
    assert.deepEqual(provider.discover({
      indexedSessions: () => [{ sessionId, jsonlPath }],
      retainSession: id => retained.push(id),
      reportIncompleteInventory: () => { throw new Error('retired source must not report inventory'); },
      lastCursor: () => null,
      previousCursor: () => null,
      force: true,
    }), []);
    assert.deepEqual(retained, [sessionId]);
    assert.equal(typeof provider.raw, 'function');
  }
  assert.equal(setPersistedSetting(settings, 'editorScheme', 'cursor'), false);
  assert.deepEqual(settings.retiredProviders, ['hermes', 'codex']);
  assert.equal(setPersistedSetting(settings, 'retiredProviders', ['hermes']), true);
  assert.deepEqual(settings.retiredProviders, ['hermes']);

  const resumed = createConfiguredBuiltinProviderRuntime(settings, { homeDir });
  assert.notEqual(resumed.registry.get('codex').watchTargets(resumed.roots.codex).length, 0);

  assert.equal(setPersistedSetting(settings, 'retiredProviders', null), true);
  assert.equal('retiredProviders' in settings, false);
});

test('settings reader validates retiredProviders and allows empty or duplicate entries', () => {
  const directory = makeTempDir('obelisk-retired-providers-settings-');
  const settingsPath = join(directory, 'settings.json');
  for (const retiredProviders of ['hermes', true, 1, null, {}, [123], [null], ['hermes', false], [''], ['   '], ['hermes', '  ']]) {
    writeFileSync(settingsPath, JSON.stringify({ retiredProviders }));
    const result = readPersistedProviderSettings(settingsPath);
    assert.equal(result.ok, false);
    assert.deepEqual(result.settings, {});
    assert.match(result.error, /retiredProviders/);
  }

  writeFileSync(settingsPath, JSON.stringify({ retiredProviders: [] }));
  const emptyResult = readPersistedProviderSettings(settingsPath);
  assert.equal(emptyResult.ok, true);
  assert.deepEqual(emptyResult.settings.retiredProviders, []);
  const emptyRuntime = createConfiguredBuiltinProviderRuntime(emptyResult.settings, { homeDir: directory });
  assert.notEqual(emptyRuntime.registry.get('hermes').watchTargets(emptyRuntime.roots.hermes).length, 0);

  writeFileSync(settingsPath, JSON.stringify({ retiredProviders: ['hermes', 'hermes', ' codex '] }));
  const dupResult = readPersistedProviderSettings(settingsPath);
  assert.equal(dupResult.ok, true);
  assert.deepEqual(dupResult.settings.retiredProviders, ['hermes', 'hermes', ' codex ']);
  const dupRuntime = createConfiguredBuiltinProviderRuntime(dupResult.settings, { homeDir: directory });
  assert.deepEqual(dupRuntime.registry.get('hermes').watchTargets(dupRuntime.roots.hermes), []);
  assert.deepEqual(dupRuntime.registry.get('codex').watchTargets(dupRuntime.roots.codex), []);

  // Sparse arrays must be rejected by both core and desktop IPC input validators.
  // eslint-disable-next-line no-sparse-arrays
  const sparseWithHole = ['hermes', , 'codex'];
  assert.equal(isValidRetiredProviders(new Array(1)), false);
  assert.equal(isValidRetiredProviders(sparseWithHole), false);
  assert.throws(() => assertValidPersistedSetting('retiredProviders', new Array(1)), /retiredProviders/);
  assert.throws(() => assertValidPersistedSetting('retiredProviders', sparseWithHole), /retiredProviders/);
  assert.doesNotThrow(() => assertValidPersistedSetting('retiredProviders', []));
  assert.doesNotThrow(() => assertValidPersistedSetting('retiredProviders', ['hermes']));
});
