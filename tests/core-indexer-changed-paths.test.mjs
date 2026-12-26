// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Core buildIndex changedPaths forwarding. OBELISK_HOME must point at the
// fixture directory BEFORE any core module is imported: the core db path is
// derived from the environment at module load time.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir } from './temp-dirs.mjs';

const home = makeTempDir('obelisk-core-changed-paths-');
const obeliskHome = join(home, '.obelisk');
process.env.OBELISK_HOME = obeliskHome;
process.env.HOME = home;
process.env.USERPROFILE = home;

const dbPath = join(obeliskHome, 'obelisk.sqlite');
const { buildIndex } = await import('../packages/core/src/indexer.ts');
const { createProviderRegistry } = await import('../packages/core/src/providers/registry.ts');

function resetIndex() {
  rmSync(obeliskHome, { recursive: true, force: true });
}

function clearRecentBuild() {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM index_state WHERE jsonl_path='__last_build__'").run();
  } finally {
    db.close();
  }
}

function recordingProvider(name, { marker, paths }) {
  const discoveries = [];
  const parsed = [];
  const provider = {
    name,
    descriptor: { id: name, name, vendor: 'Test', defaultRoot: `/${name}`, color: '#123456' },
    ...(marker !== undefined ? { indexVersionMarker: marker } : {}),
    watchTargets: () => [],
    raw: () => null,
    discover(ctx) {
      discoveries.push(ctx.changedPaths);
      return paths
        .filter(path => ctx.lastCursor(path) !== 'cursor:v1')
        .filter(path => ctx.changedPaths === undefined || ctx.changedPaths.includes(path))
        .map(path => ({ key: path, sessionId: `${name}:${basename(path)}` }));
    },
    *parse(unit) {
      parsed.push(unit.key);
      yield {
        kind: 'session',
        id: unit.sessionId,
        title: unit.sessionId,
        project: null,
        started_at: null,
        ended_at: null,
        git_branch: null,
        version: null,
        message_count: 0,
        countMode: 'total',
        jsonl_path: unit.key,
        source: name,
      };
      return 'cursor:v1';
    },
  };
  return { provider, discoveries, parsed };
}

test('buildIndex forwards changedPaths through provider discovery and masks it under force', () => {
  resetIndex();
  const { provider, discoveries } = recordingProvider('alpha', { paths: ['/sources/a.jsonl'] });
  const registry = createProviderRegistry([provider]);

  const first = buildIndex({ providerRegistry: registry });
  assert.equal(first.skip, false);
  assert.equal(discoveries[0], undefined);

  // A changed-path build does not bypass the recent-build debounce.
  const debounced = buildIndex({ providerRegistry: registry, changedPaths: ['/sources/a.jsonl'] });
  assert.deepEqual(debounced, { skip: true, reason: 'recent_build' });
  assert.equal(discoveries.length, 1);

  clearRecentBuild();
  const incremental = buildIndex({ providerRegistry: registry, changedPaths: ['/sources/a.jsonl'] });
  assert.equal(incremental.skip, false);
  assert.deepEqual(discoveries.at(-1), ['/sources/a.jsonl']);

  clearRecentBuild();
  const empty = buildIndex({ providerRegistry: registry, changedPaths: [] });
  assert.equal(empty.skip, false);
  assert.deepEqual(discoveries.at(-1), []);

  const forced = buildIndex({ providerRegistry: registry, force: true, changedPaths: ['/sources/forced.jsonl'] });
  assert.equal(forced.skip, false);
  assert.equal(discoveries.at(-1), undefined);
});

test('buildIndex masks changedPaths only for a provider that needs fullReindex', () => {
  resetIndex();
  const alphaV1 = recordingProvider('alpha', { marker: '__alpha_v1__', paths: ['/sources/a.jsonl'] });
  const beta = recordingProvider('beta', { paths: ['/sources/b.jsonl'] });
  const first = buildIndex({
    providerRegistry: createProviderRegistry([alphaV1.provider, beta.provider]),
  });
  assert.equal(first.skip, false);
  assert.equal(first.complete, true);
  assert.equal(alphaV1.discoveries[0], undefined);
  assert.equal(beta.discoveries[0], undefined);
  assert.deepEqual(alphaV1.parsed, ['/sources/a.jsonl']);
  assert.deepEqual(beta.parsed, ['/sources/b.jsonl']);

  clearRecentBuild();
  const alphaV2 = recordingProvider('alpha', { marker: '__alpha_v2__', paths: ['/sources/a.jsonl'] });
  const betaAfter = recordingProvider('beta', { paths: ['/sources/b.jsonl'] });
  const second = buildIndex({
    providerRegistry: createProviderRegistry([alphaV2.provider, betaAfter.provider]),
    changedPaths: ['/sources/b.jsonl'],
  });
  assert.equal(second.skip, false);
  assert.equal(second.complete, true);
  assert.equal(alphaV2.discoveries[0], undefined, 'missing marker with indexed history replays everything');
  assert.deepEqual(betaAfter.discoveries[0], ['/sources/b.jsonl']);
  assert.deepEqual(alphaV2.parsed, ['/sources/a.jsonl'], 'alpha is replanned under fullReindex');
});
