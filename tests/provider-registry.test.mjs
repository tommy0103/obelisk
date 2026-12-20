// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, symlinkSync } from 'node:fs';

import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { makeTempDir } from './temp-dirs.mjs';

function fakeProvider(id, root) {
  return {
    name: id,
    descriptor: {
      id,
      name: `${id} display`,
      vendor: `${id} vendor`,
      defaultRoot: root,
      color: '#123456',
    },
    watchTargets(configuredRoot) {
      return [
        { kind: 'tree', path: `${configuredRoot}/sessions` },
        { kind: 'file', path: `${configuredRoot}/session-index` },
      ];
    },
    discover() {
      return [];
    },
    *parse() {
      yield* [];
      return null;
    },
    raw(input) {
      return { text: `${id}:${input.messageUuid}` };
    },
  };
}

test('provider registry drives source catalog, watch roots, and raw lookup', () => {
  const registry = createProviderRegistry([
    fakeProvider('alpha', '/default/alpha'),
    fakeProvider('beta', '/default/beta'),
  ]);

  assert.deepEqual(registry.catalog(), [
    { id: 'alpha', name: 'alpha display', vendor: 'alpha vendor', defaultRoot: '/default/alpha', color: '#123456' },
    { id: 'beta', name: 'beta display', vendor: 'beta vendor', defaultRoot: '/default/beta', color: '#123456' },
  ]);
  assert.deepEqual(registry.watchTargets({ alpha: '/custom/alpha' }), [
    { kind: 'tree', path: '/custom/alpha/sessions' },
    { kind: 'file', path: '/custom/alpha/session-index' },
    { kind: 'tree', path: '/default/beta/sessions' },
    { kind: 'file', path: '/default/beta/session-index' },
  ]);
  assert.deepEqual(
    registry.raw({ source: 'beta', messageUuid: 'message-1', session: null, agentId: null }),
    { text: 'beta:message-1' },
  );
  assert.equal(
    registry.raw({ source: 'missing', messageUuid: 'message-1', session: null, agentId: null }),
    null,
  );
});

test('built-in provider registry exposes every source without caller-side branching', () => {
  const registry = createBuiltinProviderRegistry({
    antigravity: '/sources/antigravity',
    'antigravity-cli': '/sources/antigravity-cli',
    claude: '/sources/claude',
    codex: '/sources/codex',
    'codexhost-antigravity': '/sources/codexhost',
    copilot: '/sources/copilot',
    deepseek: '/sources/deepseek',
    devin: '/sources/devin',
    dsbot: '/sources/dsbot',
    hermes: '/sources/hermes',
    kimi: '/sources/kimi',
    kiro: '/sources/kiro',
    minimax: '/sources/minimax',
    omp: '/sources/omp',
    opencode: '/sources/opencode',
    pi: '/sources/pi',
    zcode: '/sources/zcode',
  });

  assert.deepEqual(registry.catalog().map(({ id, name }) => ({ id, name })), [
    { id: 'antigravity', name: 'Antigravity' },
    { id: 'antigravity-cli', name: 'Antigravity CLI' },
    { id: 'claude', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'codexhost-antigravity', name: 'CodexHost Antigravity' },
    { id: 'copilot', name: 'GitHub Copilot' },
    { id: 'deepseek', name: 'DeepSeek Harness' },
    { id: 'devin', name: 'Devin' },
    { id: 'dsbot', name: 'DS Bot' },
    { id: 'hermes', name: 'Hermes Agent' },
    { id: 'kimi', name: 'Kimi Code' },
    { id: 'kiro', name: 'Kiro' },
    { id: 'minimax', name: 'MiniMax Code' },
    { id: 'omp', name: 'OMP' },
    { id: 'opencode', name: 'OpenCode' },
    { id: 'pi', name: 'Pi' },
    { id: 'zcode', name: 'ZCode' },
  ]);
  assert.deepEqual(registry.watchTargets(), [
    { kind: 'tree', path: join('/sources/antigravity', 'brain'), filter: /^transcript(?:_full)?\.jsonl$/ },
    { kind: 'file', path: join('/sources/antigravity', 'conversation_summaries.db') },
    { kind: 'file', path: join('/sources/antigravity', 'conversation_summaries.db-wal') },
    { kind: 'tree', path: join('/sources/antigravity-cli', 'brain'), filter: /^transcript(?:_full)?\.jsonl$/ },
    { kind: 'file', path: join('/sources/antigravity-cli', 'conversation_summaries.db') },
    { kind: 'file', path: join('/sources/antigravity-cli', 'conversation_summaries.db-wal') },
    { kind: 'tree', path: join('/sources/claude', 'projects'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/claude', 'history.jsonl') },
    { kind: 'tree', path: join('/sources/codex', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: join('/sources/codex', 'archived_sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/codex', 'session_index.jsonl') },
    { kind: 'tree', path: join('/sources/codexhost', 'antigravity-history'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: join('/sources/codexhost', 'mapping-store', 'threads'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/copilot', 'globalStorage', 'github.copilot-chat', 'session-store.db') },
    { kind: 'file', path: join('/sources/copilot', 'globalStorage', 'github.copilot-chat', 'session-store.db-wal') },
    { kind: 'tree', path: join('/sources/copilot', 'workspaceStorage'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'tree', path: '/sources/deepseek', filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/devin', 'sessions.db') },
    { kind: 'file', path: join('/sources/devin', 'sessions.db-wal') },
    { kind: 'tree', path: '/sources/dsbot', filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/hermes', 'state.db') },
    { kind: 'file', path: join('/sources/hermes', 'state.db-wal') },
    { kind: 'tree', path: join('/sources/hermes', 'profiles'), filter: /^state\.db(?:-wal)?$/ },
    { kind: 'tree', path: join('/sources/kimi', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/kimi', 'session_index.jsonl') },
    { kind: 'tree', path: join('/sources/kiro', 'sessions'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/kiro', 'data.sqlite3') },
    { kind: 'file', path: join('/sources/kiro', 'data.sqlite3-wal') },
    { kind: 'tree', path: join('/sources/minimax', 'v2', 'sessions'), filter: /^(?:manifest\.json|messages\.jsonl)$/ },
    { kind: 'file', path: join('/sources/minimax', 'v2', 'sqlite', 'runtime-state.sqlite') },
    { kind: 'file', path: join('/sources/minimax', 'v2', 'sqlite', 'runtime-state.sqlite-wal') },
    { kind: 'tree', path: join('/sources/omp'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/opencode', 'opencode.db') },
    { kind: 'file', path: join('/sources/opencode', 'opencode.db-wal') },
    { kind: 'tree', path: '/sources/opencode', filter: /^opencode(?:-[a-zA-Z0-9._-]+)?\.db(?:-wal)?$/ },
    { kind: 'tree', path: join('/sources/pi'), filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    { kind: 'file', path: join('/sources/zcode', 'db', 'db.sqlite') },
    { kind: 'file', path: join('/sources/zcode', 'db', 'db.sqlite-wal') },
  ]);
});

test('provider registry merges overlapping tree filters via stateless RegExp alternation without non-enumerable closures', () => {
  const mk = (id, targets) => ({
    name: id,
    descriptor: { id, name: id, vendor: id, defaultRoot: '/shared', color: '#000' },
    watchTargets: () => targets,
    discover: () => [],
    *parse() { yield* []; return null; },
    raw: () => null,
  });

  // 1. Distinct RegExp filters on the same tree combine into alternation, hot combines via logical OR.
  const merged = createProviderRegistry([
    mk('p1', [{ kind: 'tree', path: '/shared', filter: /^state\.db(?:-wal)?$/, hot: false }]),
    mk('p2', [{ kind: 'tree', path: '/shared', filter: /^opencode(?:-[a-zA-Z0-9._-]+)?\.db(?:-wal)?$/, hot: true }]),
  ]).watchTargets();
  assert.equal(merged.length, 1);
  assert.equal(merged[0].kind, 'tree');
  assert.equal(merged[0].hot, true);
  assert.equal(Object.getOwnPropertyDescriptor(merged[0], 'matches'), undefined);
  assert.ok(merged[0].filter instanceof RegExp);
  assert.equal(merged[0].filter.test('state.db'), true);
  assert.equal(merged[0].filter.test('opencode-next.db-wal'), true);
  assert.equal(merged[0].filter.test('state.db-shm'), false);

  // 2. Any provider omitting filter widens the shared tree to unfiltered (undefined).
  const widened = createProviderRegistry([
    mk('p1', [{ kind: 'tree', path: '/shared', filter: /\.jsonl$/ }]),
    mk('p2', [{ kind: 'tree', path: '/shared' }]),
  ]).watchTargets();
  assert.deepEqual(widened, [{ kind: 'tree', path: '/shared' }]);
});

test('createBuiltinProviderRegistry disables dsbot when it resolves to the same physical directory as deepseek', () => {
  const dir = makeTempDir('obelisk-dsbot-dedup-');
  const realSessions = join(dir, 'real-sessions');
  const linkSessions = join(dir, 'link-sessions');
  mkdirSync(realSessions, { recursive: true });
  symlinkSync(realSessions, linkSessions, 'dir');

  const registry = createBuiltinProviderRegistry({
    deepseek: realSessions,
    dsbot: linkSessions,
  });
  const dsbot = registry.get('dsbot');
  assert.ok(dsbot);
  assert.equal(dsbot.descriptor.requiresExplicitRoot, true);
  assert.match(dsbot.descriptor.rootResolutionReason ?? '', /DeepSeek Harness/);
  assert.deepEqual(dsbot.watchTargets(linkSessions), []);
  assert.deepEqual(dsbot.discover({ lastCursor: () => null }), []);
  assert.equal(registry.watchTargets().some((target) => target.path === linkSessions), false);
  assert.equal(registry.watchTargets().some((target) => target.path === realSessions), true);
});
