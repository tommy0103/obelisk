// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';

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
    { kind: 'tree', path: join('/sources/antigravity', 'brain'), fileNames: ['transcript_full.jsonl', 'transcript.jsonl'] },
    { kind: 'file', path: join('/sources/antigravity', 'conversation_summaries.db') },
    { kind: 'file', path: join('/sources/antigravity', 'conversation_summaries.db-wal') },
    { kind: 'tree', path: join('/sources/antigravity-cli', 'brain'), fileNames: ['transcript_full.jsonl', 'transcript.jsonl'] },
    { kind: 'file', path: join('/sources/antigravity-cli', 'conversation_summaries.db') },
    { kind: 'file', path: join('/sources/antigravity-cli', 'conversation_summaries.db-wal') },
    { kind: 'tree', path: join('/sources/claude', 'projects') },
    { kind: 'file', path: join('/sources/claude', 'history.jsonl') },
    { kind: 'tree', path: join('/sources/codex', 'sessions') },
    { kind: 'tree', path: join('/sources/codex', 'archived_sessions') },
    { kind: 'file', path: join('/sources/codex', 'session_index.jsonl') },
    { kind: 'tree', path: join('/sources/codexhost', 'antigravity-history') },
    { kind: 'tree', path: join('/sources/codexhost', 'mapping-store', 'threads') },
    { kind: 'file', path: join('/sources/copilot', 'globalStorage', 'github.copilot-chat', 'session-store.db') },
    { kind: 'file', path: join('/sources/copilot', 'globalStorage', 'github.copilot-chat', 'session-store.db-wal') },
    { kind: 'tree', path: join('/sources/copilot', 'workspaceStorage') },
    { kind: 'tree', path: '/sources/deepseek' },
    { kind: 'file', path: join('/sources/devin', 'sessions.db') },
    { kind: 'file', path: join('/sources/devin', 'sessions.db-wal') },
    { kind: 'file', path: join('/sources/hermes', 'state.db') },
    { kind: 'file', path: join('/sources/hermes', 'state.db-wal') },
    { kind: 'tree', path: join('/sources/hermes', 'profiles'), fileNames: ['state.db', 'state.db-wal'] },
    { kind: 'tree', path: join('/sources/kimi', 'sessions') },
    { kind: 'file', path: join('/sources/kimi', 'session_index.jsonl') },
    { kind: 'tree', path: join('/sources/kiro', 'sessions') },
    { kind: 'file', path: join('/sources/kiro', 'data.sqlite3') },
    { kind: 'file', path: join('/sources/kiro', 'data.sqlite3-wal') },
    { kind: 'tree', path: join('/sources/minimax', 'v2', 'sessions'), fileNames: ['manifest.json', 'messages.jsonl'] },
    { kind: 'file', path: join('/sources/minimax', 'v2', 'sqlite', 'runtime-state.sqlite') },
    { kind: 'file', path: join('/sources/minimax', 'v2', 'sqlite', 'runtime-state.sqlite-wal') },
    { kind: 'tree', path: join('/sources/omp') },
    { kind: 'file', path: join('/sources/opencode', 'opencode.db') },
    { kind: 'file', path: join('/sources/opencode', 'opencode.db-wal') },
    { kind: 'tree', path: '/sources/opencode', fileNames: ['opencode-next.db', 'opencode-next.db-wal', 'opencode.db', 'opencode.db-wal'] },
    { kind: 'tree', path: join('/sources/pi') },
    { kind: 'file', path: join('/sources/zcode', 'db', 'db.sqlite') },
    { kind: 'file', path: join('/sources/zcode', 'db', 'db.sqlite-wal') },
  ]);
});
