// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Alma stores are built from the real chat_threads.db schema
// (fixtures/alma/schema.sql) with synthetic rows whose JSON mirrors real
// Vercel AI SDK UIMessage and ChatMessageMetadata payloads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { persist } from '../packages/core/src/persist.ts';
import {
  almaAgentId,
  almaSessionId,
  createAlmaProvider,
  defaultAlmaRoot,
} from '../packages/core/src/providers/alma.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const ALMA_SCHEMA = readFileSync(new URL('./fixtures/alma/schema.sql', import.meta.url), 'utf8');
const INDEX_SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

class AlmaStore {
  constructor(path) {
    this.path = path;
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(ALMA_SCHEMA);
  }
  workspace(id, path, { name = 'demo', worktreeBranch = null, at = '2026-12-01T10:00:00.000Z' } = {}) {
    this.db.prepare(
      'INSERT INTO workspaces (id, path, name, worktree_branch, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, path, name, worktreeBranch, at, at);
  }
  thread(id, {
    title = `Thread ${id}`,
    model = 'claude-sonnet-4-6',
    workspaceId = null,
    metadata = {},
    createdAt = '2026-12-01T10:00:00.000Z',
    updatedAt = '2026-12-01T10:05:00.000Z',
  } = {}) {
    this.db.prepare(
      'INSERT INTO chat_threads (id, title, model, workspace_id, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, model, workspaceId, JSON.stringify(metadata), createdAt, updatedAt);
  }
  message(threadId, id, messageObj, {
    parentId = null,
    slotId = null,
    depth = 0,
    parentToolCallId = null,
    timestamp = '2026-12-01T10:01:00.000Z',
    metadata = {},
    createdAt = timestamp,
    updatedAt = timestamp,
  } = {}) {
    this.db.prepare(
      'INSERT INTO chat_messages (id, thread_id, parent_id, slot_id, depth, parent_tool_call_id, message, timestamp, metadata, created_at, updated_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id, threadId, parentId, slotId, depth, parentToolCallId,
      JSON.stringify(messageObj), timestamp, JSON.stringify(metadata), createdAt, updatedAt,
    );
  }
  trash(threadId, { title = 'Trashed', at = '2026-12-01T11:00:00.000Z' } = {}) {
    this.db.prepare(
      'INSERT INTO thread_trash (thread_id, title, message_count, deleted_at, payload) VALUES (?, ?, 0, ?, ?)',
    ).run(threadId, title, at, '{}');
  }
  close() { this.db.close(); }
}

function collectParse(provider, unit, cursor = null) {
  const records = [];
  const gen = provider.parse(unit, cursor);
  let step;
  while (!(step = gen.next()).done) records.push(step.value);
  return { records, cursor: step.value };
}

function readDbDetail(db, sessionId) {
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
  const messages = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const toolCalls = db.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const toolResults = db.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const summaries = db.prepare('SELECT * FROM summaries WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const subagents = db.prepare('SELECT * FROM subagents WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const workflows = db.prepare('SELECT * FROM workflows WHERE session_id = ? ORDER BY rowid').all(sessionId);
  const workflowAgents = db.prepare('SELECT * FROM workflow_agents WHERE session_id = ? ORDER BY rowid').all(sessionId);
  return assembleSessionDetail({
    session,
    messages,
    toolCalls,
    toolResults,
    summaries,
    subagents,
    workflows,
    workflowAgents,
  });
}

function readDirectDetail(records) {
  let session = null;
  const messages = [];
  const toolCalls = [];
  const toolResults = [];
  const summaries = [];
  const subagents = [];
  const durations = new Map();
  for (const r of records) {
    if (r.kind === 'session') session = { ...r, project_path: null };
    else if (r.kind === 'message') messages.push({ ...r, turn_duration_ms: null });
    else if (r.kind === 'tool_call') toolCalls.push(r);
    else if (r.kind === 'tool_result') toolResults.push(r);
    else if (r.kind === 'summary') summaries.push(r);
    else if (r.kind === 'subagent') subagents.push(r);
    else if (r.kind === 'message-turn-duration') durations.set(r.uuid, r.turn_duration_ms);
  }
  for (const m of messages) {
    if (durations.has(m.uuid)) m.turn_duration_ms = durations.get(m.uuid);
  }
  return assembleSessionDetail({
    session,
    messages,
    toolCalls,
    toolResults,
    summaries,
    subagents,
    workflows: [],
    workflowAgents: [],
  });
}

test('defaultAlmaRoot resolves ALMA_DATA_DIR, macOS, Windows, and Linux XDG paths', () => {
  assert.equal(
    defaultAlmaRoot({ homeDir: '/home/u', platform: 'linux', env: { ALMA_DATA_DIR: '/custom/alma' } }),
    '/custom/alma',
  );
  assert.equal(
    defaultAlmaRoot({ homeDir: '/Users/u', platform: 'darwin', env: {} }),
    join('/Users/u', 'Library', 'Application Support', 'alma'),
  );
  assert.equal(
    defaultAlmaRoot({ homeDir: 'C:\\Users\\u', platform: 'win32', env: { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' } }),
    'C:\\Users\\u\\AppData\\Roaming\\alma',
  );
  assert.equal(
    defaultAlmaRoot({ homeDir: '/home/u', platform: 'linux', env: { XDG_CONFIG_HOME: '/xdg/cfg' } }),
    join('/xdg/cfg', 'alma'),
  );
  assert.equal(
    defaultAlmaRoot({ homeDir: '/home/u', platform: 'linux', env: {} }),
    join('/home/u', '.config', 'alma'),
  );
});

test('Alma provider projects rich threads, preserves ADR-0007 parity, and passes harness conformance', () => {
  const dir = makeTempDir('obelisk-alma-rich-');
  const dbPath = join(dir, 'chat_threads.db');
  const store = new AlmaStore(dbPath);
  try {
    store.workspace('ws-1', '/work/project-alpha', { worktreeBranch: 'feat/alma' });
    store.thread('t-1', {
      title: 'Fix auth token refresh',
      model: 'claude-sonnet-4-6',
      workspaceId: 'ws-1',
      metadata: {
        activePath: ['m-u1', 'm-a1', 'm-comp', 'm-rec', 'm-cron', 'm-img', 'm-dup'],
      },
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:06:00.000Z',
    });

    // Active user message
    store.message('t-1', 'm-u1', {
      id: 'm-u1',
      role: 'user',
      parts: [{ type: 'text', text: 'Inspect src/auth.ts and run tests' }],
    }, {
      slotId: 'slot-1',
      depth: 0,
      timestamp: '2026-12-01T10:00:10.000Z',
      metadata: { source: 'app' },
    });

    // Inactive earlier retry version (off activePath)
    store.message('t-1', 'm-a1-old', {
      id: 'm-a1-old',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Old retried draft' }],
    }, {
      parentId: 'm-u1',
      slotId: 'slot-2',
      depth: 1,
      timestamp: '2026-12-01T10:00:20.000Z',
    });

    // Active assistant turn with reasoning, Read tool, Bash error tool, Skill tool, usage, duration
    store.message('t-1', 'm-a1', {
      id: 'm-a1',
      role: 'assistant',
      parts: [
        { type: 'step-start' },
        { type: 'reasoning', text: 'Let me read src/auth.ts first.' },
        { type: 'text', text: 'Checking auth implementation now.' },
        {
          type: 'tool-Read',
          toolCallId: 'tc-read-1',
          state: 'output-available',
          input: { file_path: 'src/auth.ts' },
          output: 'export function refresh() {}',
        },
        {
          type: 'tool-Bash',
          toolCallId: 'tc-bash-1',
          state: 'output-error',
          rawInput: { command: 'npm test' },
          errorText: 'exit code 1',
        },
        {
          type: 'tool-Skill',
          toolCallId: 'tc-skill-1',
          state: 'output-available',
          input: { skill: 'auth-check' },
          output: 'loaded',
        },
        {
          type: 'tool-Task',
          toolCallId: 'tc-sub-1',
          state: 'output-available',
          input: { prompt: 'Audit token expiry' },
          output: 'Audit complete',
        },
      ],
    }, {
      parentId: 'm-u1',
      slotId: 'slot-2',
      depth: 1,
      timestamp: '2026-12-01T10:01:00.000Z',
      metadata: {
        usage: {
          inputTokens: 5000,
          cachedInputTokens: 4200,
          outputTokens: 320,
          reasoningTokens: 110,
          totalTokens: 5320,
          streamingDurationMs: 4250,
        },
      },
    });

    // Subagent message linked via parent_tool_call_id
    store.message('t-1', 'm-sub-a1', {
      id: 'm-sub-a1',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Token expiry looks clean.' }],
    }, {
      parentToolCallId: 'tc-sub-1',
      timestamp: '2026-12-01T10:01:30.000Z',
      metadata: {
        subagentModel: 'claude-haiku-4-5',
        usage: { inputTokens: 800, outputTokens: 50 },
      },
    });

    // Compaction indicator -> SummaryRecord
    store.message('t-1', 'm-comp', {
      id: 'm-comp',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Compacted 10 messages' }],
    }, {
      parentId: 'm-a1',
      depth: 2,
      timestamp: '2026-12-01T10:02:00.000Z',
      metadata: {
        isCompactionIndicator: true,
        compactionSummary: 'Earlier turns inspected src/auth.ts.',
      },
    });

    // Harness-injected recovery message -> is_meta: 1, harness_kind: 'notification'
    store.message('t-1', 'm-rec', {
      id: 'm-rec',
      role: 'user',
      parts: [{ type: 'text', text: 'Resume after restart' }],
    }, {
      parentId: 'm-comp',
      depth: 3,
      timestamp: '2026-12-01T10:03:00.000Z',
      metadata: { source: 'recovery', isRecoveryInjected: true },
    });

    // Cron-triggered automated user task -> is_meta: 0, harness_kind: 'task'
    store.message('t-1', 'm-cron', {
      id: 'm-cron',
      role: 'user',
      parts: [{ type: 'text', text: 'Run nightly check' }],
    }, {
      parentId: 'm-rec',
      depth: 4,
      timestamp: '2026-12-01T10:04:00.000Z',
      metadata: { source: 'cron', cronRunId: 'cron-42', automated: true },
    });

    // Image/file-only message (must not be dropped!)
    store.message('t-1', 'm-img', {
      id: 'm-img',
      role: 'user',
      parts: [{ type: 'file', filename: 'shot.png', mediaType: 'image/png', url: 'file:///shot.png' }],
    }, {
      parentId: 'm-cron',
      depth: 5,
      timestamp: '2026-12-01T10:05:00.000Z',
      metadata: { source: 'app' },
    });

    // Personal duplicate reply -> visibility: 'hidden'
    store.message('t-1', 'm-dup', {
      id: 'm-dup',
      role: 'assistant',
      parts: [{ type: 'text', text: 'Duplicate reply' }],
    }, {
      parentId: 'm-img',
      depth: 6,
      timestamp: '2026-12-01T10:05:30.000Z',
      metadata: { personalDuplicateOf: 'm-a1' },
    });

    // Trashed thread must be excluded
    store.thread('t-trashed', { title: 'Deleted thread' });
    store.trash('t-trashed');

    // Standalone cron thread must be excluded (matching minimax cron policy)
    store.thread('t-cron', {
      title: 'Nightly digest',
      metadata: { isCron: true, cronFor: 'nightly-digest' },
    });
    store.message('t-cron', 'm-cron-only', {
      id: 'm-cron-only',
      role: 'user',
      parts: [{ type: 'text', text: 'Run nightly digest' }],
    }, { metadata: { source: 'cron', cronRunId: 'run-1', automated: true } });
  } finally {
    store.close();
  }

  const provider = createAlmaProvider({ rootDir: dir });
  assert.equal(provider.descriptor.id, 'alma');
  assert.equal(provider.descriptor.name, 'Alma');
  assert.equal(provider.descriptor.color, '#e879a0');

  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  const expectedSessionId = almaSessionId(dbPath, 't-1');
  assert.equal(units[0].sessionId, expectedSessionId);
  assert.deepEqual(provider.watchHints(units[0].key), [dbPath, `${dbPath}-wal`]);

  const { records, cursor } = collectParse(provider, units[0]);
  assert.ok(cursor && cursor.includes(':alma-v1:'));

  // Harness conformance + USF local/published validation
  assertHarnessConformance(records);

  const byUuid = new Map(records.filter(r => r.kind === 'message').map(r => [r.uuid, r]));
  assert.equal(byUuid.get(`${expectedSessionId}:m-a1-old`)?.visibility, 'inactive');
  assert.equal(byUuid.get(`${expectedSessionId}:m-dup`)?.visibility, 'hidden');
  assert.equal(byUuid.get(`${expectedSessionId}:m-rec`)?.is_meta, 1);
  assert.equal(byUuid.get(`${expectedSessionId}:m-rec`)?.harness_kind, 'notification');
  assert.equal(byUuid.get(`${expectedSessionId}:m-cron`)?.is_meta, 0);
  assert.equal(byUuid.get(`${expectedSessionId}:m-cron`)?.harness_kind, 'task');
  assert.equal(byUuid.get(`${expectedSessionId}:m-img`)?.text, null);
  assert.equal(byUuid.get(`${expectedSessionId}:m-img`)?.content_type, 'unknown');

  const a1 = byUuid.get(`${expectedSessionId}:m-a1`);
  assert.equal(a1?.input_tokens, 5000);
  assert.equal(a1?.cached_tokens, 4200);
  assert.equal(a1?.output_tokens, 320);
  assert.equal(a1?.reasoning_tokens, 110);
  assert.equal(byUuid.get(`${expectedSessionId}:m-a1:thinking`)?.text, 'Let me read src/auth.ts first.');

  const subMsg = byUuid.get(`${expectedSessionId}:m-sub-a1`);
  assert.equal(subMsg?.is_sidechain, 1);
  assert.equal(subMsg?.agent_id, almaAgentId(expectedSessionId, 'tc-sub-1'));

  const summaries = records.filter(r => r.kind === 'summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].content, 'Earlier turns inspected src/auth.ts.');

  const toolCalls = new Map(records.filter(r => r.kind === 'tool_call').map(r => [r.name, r]));
  assert.equal(toolCalls.get('Read')?.file_path, 'src/auth.ts');
  assert.equal(toolCalls.get('Skill')?.presentation, 'skill');

  const toolResults = new Map(records.filter(r => r.kind === 'tool_result').map(r => [r.tool_use_id, r]));
  assert.equal(toolResults.get(`${expectedSessionId}:tc-bash-1`)?.is_error, 1);
  assert.equal(toolResults.get(`${expectedSessionId}:tc-read-1`)?.is_error, 0);

  const subagents = records.filter(r => r.kind === 'subagent');
  assert.equal(subagents.length, 1);
  assert.equal(subagents[0].parent_tool_use_id, `${expectedSessionId}:tc-sub-1`);
  assert.equal(subagents[0].total_tokens, 850);

  const sessionRec = records.find(r => r.kind === 'session');
  assert.equal(sessionRec?.git_branch, 'feat/alma');
  assert.equal(sessionRec?.title, 'Fix auth token refresh');

  // ADR-0007: direct assembly == SQLite round-trip assembly
  const indexDb = new DatabaseSync(':memory:');
  try {
    indexDb.exec(INDEX_SCHEMA);
    persist(indexDb, units[0], provider.parse(units[0], null));
    assert.deepEqual(readDbDetail(indexDb, expectedSessionId), readDirectDetail(records));
  } finally {
    indexDb.close();
  }

  // raw() lookup for normal and :thinking messages
  const rawMain = provider.raw({
    source: 'alma',
    messageUuid: `${expectedSessionId}:m-a1`,
    session: { jsonl_path: units[0].key },
    agentId: null,
  });
  assert.equal(rawMain?.messageText, 'Checking auth implementation now.');

  const rawThinking = provider.raw({
    source: 'alma',
    messageUuid: `${expectedSessionId}:m-a1:thinking`,
    session: { jsonl_path: units[0].key },
    agentId: null,
  });
  assert.equal(rawThinking?.messageText, 'Let me read src/auth.ts first.');
});

test('Alma discovery handles incremental skip, hinted equal-length rewrite, tombstones, and fail-closed errors', () => {
  const dir = makeTempDir('obelisk-alma-inc-');
  const dbPath = join(dir, 'chat_threads.db');
  const store = new AlmaStore(dbPath);
  store.thread('t-a', { title: 'Alpha', updatedAt: '2026-12-01T10:00:00.000Z' });
  store.message('t-a', 'm-1', { id: 'm-1', role: 'user', parts: [{ type: 'text', text: 'aaaa' }] });
  store.thread('t-b', { title: 'Beta', updatedAt: '2026-12-01T10:00:00.000Z' });
  store.message('t-b', 'm-2', { id: 'm-2', role: 'user', parts: [{ type: 'text', text: 'bbbb' }] });
  store.close();

  const provider = createAlmaProvider({ rootDir: dir });
  const cursors = new Map();
  const initialUnits = provider.discover({ lastCursor: k => cursors.get(k) ?? null });
  assert.equal(initialUnits.length, 2);
  for (const u of initialUnits) {
    const { cursor } = collectParse(provider, u);
    cursors.set(u.key, cursor);
  }

  // Unchanged census returns empty
  assert.equal(provider.discover({ lastCursor: k => cursors.get(k) ?? null }).length, 0);

  // Equal-length rewrite in t-a without changing timestamps -> caught on hinted discovery
  const dbEdit = new DatabaseSync(dbPath);
  dbEdit.prepare('UPDATE chat_messages SET message = ? WHERE id = ?')
    .run(JSON.stringify({ id: 'm-1', role: 'user', parts: [{ type: 'text', text: 'zzzz' }] }), 'm-1');
  dbEdit.close();

  const hintedUnits = provider.discover({
    lastCursor: k => cursors.get(k) ?? null,
    changedPaths: [`${dbPath}-wal`],
  });
  assert.equal(hintedUnits.length, 1);
  assert.equal(hintedUnits[0].sessionId, almaSessionId(dbPath, 't-a'));

  // Deleting t-b produces a tombstone unit
  const dbDel = new DatabaseSync(dbPath);
  dbDel.prepare('DELETE FROM chat_threads WHERE id = ?').run('t-b');
  dbDel.close();

  const indexedSessions = initialUnits.map(u => ({ sessionId: u.sessionId, jsonlPath: u.key }));
  const afterDelete = provider.discover({
    lastCursor: k => cursors.get(k) ?? null,
    indexedSessions: () => indexedSessions,
  });
  const tombstone = afterDelete.find(u => u.sessionId === almaSessionId(dbPath, 't-b'));
  assert.ok(tombstone);
  assert.deepEqual(tombstone.retractSessionIds, [almaSessionId(dbPath, 't-b')]);

  // Corrupt store reports incomplete inventory instead of tombstoning
  const corruptDir = makeTempDir('obelisk-alma-corrupt-');
  const corruptDb = join(corruptDir, 'chat_threads.db');
  writeFileSync(corruptDb, 'not a sqlite file');
  const issues = [];
  const corruptProvider = createAlmaProvider({ rootDir: corruptDir });
  assert.deepEqual(corruptProvider.discover({
    lastCursor: () => null,
    reportIncompleteInventory: issue => issues.push(issue),
  }), []);
  assert.equal(issues.length, 1);

  // Unreadable store reports incomplete inventory
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(corruptDb, 0o000);
    const permIssues = [];
    try {
      assert.deepEqual(corruptProvider.discover({
        lastCursor: () => null,
        reportIncompleteInventory: issue => permIssues.push(issue),
      }), []);
      assert.equal(permIssues.length, 1);
    } finally {
      chmodSync(corruptDb, 0o600);
    }
  }
});
