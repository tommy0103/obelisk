// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  antigravityToolResultFailed,
  codexToolResultFailed,
  hermesToolResultFailed,
} from '../packages/core/src/parsing.ts';
import { createProviderIndexPlan, indexProviderPlanStrict } from '../packages/core/src/provider-indexing.ts';
import { createAntigravityProvider } from '../packages/core/src/providers/antigravity.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createHermesProvider } from '../packages/core/src/providers/hermes.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

test('anchored harness exit-code helpers flag real non-zero failures without false positives on command stdout', () => {
  // Codex true positives
  assert.equal(codexToolResultFailed('Exit code: 1\nWall time: 1.2 seconds\nOutput:\nboom'), true);
  assert.equal(codexToolResultFailed('Chunk ID: c1\nWall time: 0.4 seconds\nProcess exited with code 2\nOutput:\nerr'), true);
  assert.equal(codexToolResultFailed(JSON.stringify([{ type: 'input_text', text: 'Script failed\nWall time 0.8 seconds\nOutput:\ntraceback' }])), true);
  assert.equal(codexToolResultFailed(JSON.stringify([{ type: 'input_text', text: 'Script terminated\nWall time 60 seconds\nOutput:\ntimeout' }])), true);
  assert.equal(codexToolResultFailed(JSON.stringify({ output: 'x'.repeat(12000), metadata: { exit_code: 1 } })), true);

  // Codex false-positive guards (command exited 0, stdout mentions failure strings)
  assert.equal(codexToolResultFailed('Exit code: 0\nWall time: 0.2 seconds\nOutput:\nExit code: 1\nScript failed\nCommand exited with code 1.'), false);
  assert.equal(codexToolResultFailed('Chunk ID: c1\nProcess exited with code 0\nOutput:\nProcess exited with code 2'), false);
  assert.equal(codexToolResultFailed(JSON.stringify([{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\nScript failed' }])), false);
  assert.equal(codexToolResultFailed(JSON.stringify({ output: 'ok', metadata: { exit_code: 0 } })), false);
  assert.equal(codexToolResultFailed('Exit code: 1\nnot a wrapped header'), false);

  // Antigravity true positives & false-positive guards
  assert.equal(
    antigravityToolResultFailed('Created At: 2026-12-25T16:17:36+08:00\nCompleted At: 2026-12-25T16:17:37+08:00\nCommand exited with code 1.\nCommand output:\nfail'),
    true,
  );
  assert.equal(
    antigravityToolResultFailed('Created At: 2026-12-25T16:17:36+08:00\nCompleted At: 2026-12-25T16:17:37+08:00\nDuration: 1s\nCommand exited with code 127.'),
    true,
  );
  assert.equal(
    antigravityToolResultFailed('Created At: 2026-12-28T18:34:09+08:00\nCompleted At: 2026-12-28T18:34:11+08:00\nCommand exited with code 1.\n\nNo output from the command.'),
    true,
  );
  assert.equal(
    antigravityToolResultFailed('Created At: 2026-11-23T13:00:42+08:00\nCompleted At: 2026-11-23T13:00:42+08:00\nShowing lines 1-71 of 71\n1: Command exited with code 1.'),
    false,
  );
  assert.equal(
    antigravityToolResultFailed('Created At: 2026-12-25T16:17:36+08:00\nCompleted At: 2026-12-25T16:17:37+08:00\nCommand exited with code 0.\nCommand output:\nCommand exited with code 1.'),
    false,
  );
  assert.equal(antigravityToolResultFailed('Command exited with code 1.\nunstamped plain output'), false);

  // Hermes true positives & false-positive guards
  assert.equal(hermesToolResultFailed(JSON.stringify({ exit_code: 1, output: 'denied' })), true);
  assert.equal(hermesToolResultFailed(JSON.stringify({ exit_status: '2', stdout: '' })), true);
  assert.equal(hermesToolResultFailed(JSON.stringify({ success: false, output: 'bad' })), true);
  assert.equal(hermesToolResultFailed(JSON.stringify({ error: 'File not found' })), true);
  assert.equal(hermesToolResultFailed(JSON.stringify({ exit_code: 0, output: 'error: 0 failures', error: '' })), false);
  assert.equal(hermesToolResultFailed('plain non-json text with exit_code: 1'), false);
});

test('Codex, Antigravity, and Hermes normalize non-zero exit codes to is_error=1 and index them into tool_errors_fts and failures()', () => {
  const home = makeTempDir('obelisk-exit-norm-');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);

  // 1. Codex rollout covering Exit code: 1, Process exited with code 2, Script failed,
  //    >10k-char JSON metadata exit_code=1 (staged snapshot vs streaming ADR-0007 parity),
  //    and exit code 0 whose stdout echoes failure strings.
  const codexRoot = join(home, '.codex');
  const codexDir = join(codexRoot, 'sessions', '2026', '12', '30');
  mkdirSync(codexDir, { recursive: true });
  const codexId = '019f2222-0000-7000-8000-000000000001';
  const codexFile = join(codexDir, `rollout-2026-12-30T10-00-00-${codexId}.jsonl`);
  const codexCases = [
    ['c-exit1', 'Exit code: 1\nWall time: 0.5 seconds\nOutput:\ncodex_exit1_unique_err'],
    ['c-proc2', 'Chunk ID: ck1\nWall time: 0.3 seconds\nProcess exited with code 2\nOutput:\ncodex_proc2_unique_err'],
    ['c-script', [{ type: 'input_text', text: 'Script failed\nWall time 1.1 seconds\nOutput:\nTraceback: codex_script_unique_err' }]],
    ['c-longjson', JSON.stringify({ output: 'codex_longjson_unique_err ' + 'z'.repeat(11500), metadata: { exit_code: 1 } })],
    ['c-ok', 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nExit code: 1\nScript failed\ncodex_ok_unique_out'],
  ];
  const codexLines = [
    { timestamp: '2026-12-30T10:00:00Z', type: 'session_meta', payload: { id: codexId, cwd: '/repo', timestamp: '2026-12-30T10:00:00Z' } },
    { timestamp: '2026-12-30T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'run commands' } },
  ];
  let sec = 2;
  for (const [callId, output] of codexCases) {
    codexLines.push(
      { timestamp: `2026-12-30T10:00:${String(sec++).padStart(2, '0')}Z`, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: callId, arguments: '{"cmd":"run"}' } },
      { timestamp: `2026-12-30T10:00:${String(sec++).padStart(2, '0')}Z`, type: 'response_item', payload: { type: 'function_call_output', call_id: callId, output } },
    );
  }
  writeFileSync(codexFile, codexLines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  // 2. Antigravity transcript with Command exited with code 1. vs code 0.
  const agRoot = join(home, '.gemini', 'antigravity');
  const agConvId = 'aaaaaaaa-1111-4222-8333-444444444444';
  const agFile = join(agRoot, 'brain', agConvId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(agFile), { recursive: true });
  writeFileSync(agFile, [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-30T10:01:00Z', content: '<USER_REQUEST>\nRun checks\n</USER_REQUEST>' },
    {
      step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-30T10:01:01Z', content: 'Running.',
      tool_calls: [
        { name: 'run_command', args: { CommandLine: 'false' } },
        { name: 'run_command', args: { CommandLine: 'true' } },
      ],
    },
    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: '2026-12-30T10:01:02Z', content: 'Created At: 2026-12-30T10:01:01Z\nCompleted At: 2026-12-30T10:01:02Z\nCommand exited with code 1.\nCommand output:\nag_cmd_unique_err' },
    { step_index: 3, source: 'MODEL', type: 'RUN_COMMAND', status: 'DONE', created_at: '2026-12-30T10:01:03Z', content: 'Created At: 2026-12-30T10:01:02Z\nCompleted At: 2026-12-30T10:01:03Z\nCommand exited with code 0.\nCommand output:\nCommand exited with code 1.\nag_cmd_unique_ok' },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // 3. Hermes SQLite state.db with JSON exit_code=1 vs exit_code=0.
  const hermesHome = join(home, '.hermes');
  mkdirSync(hermesHome, { recursive: true });
  const hermesDbPath = join(hermesHome, 'state.db');
  const hdb = new DatabaseSync(hermesDbPath, { enableForeignKeyConstraints: false });
  hdb.exec(`
    CREATE TABLE schema_version (version INTEGER NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
      system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL,
      end_reason TEXT, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0,
      input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0,
      cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0, billing_provider TEXT,
      billing_base_url TEXT, billing_mode TEXT, estimated_cost_usd REAL, actual_cost_usd REAL,
      cost_status TEXT, cost_source TEXT, pricing_version TEXT, title TEXT, api_call_count INTEGER DEFAULT 0,
      handoff_state TEXT, handoff_platform TEXT, handoff_error TEXT, cwd TEXT,
      rewind_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, session_key TEXT,
      chat_id TEXT, chat_type TEXT, thread_id TEXT, git_branch TEXT, git_repo_root TEXT,
      compression_failure_cooldown_until REAL, compression_failure_error TEXT, display_name TEXT,
      origin_json TEXT, expiry_finalized INTEGER DEFAULT 0, compression_fallback_streak INTEGER NOT NULL DEFAULT 0,
      profile_name TEXT, system_prompt_hash TEXT, title_source TEXT, last_activity_at REAL,
      last_activity_description TEXT, last_activity_provenance TEXT,
      compression_ineffective_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
      last_read_at REAL, git_metadata_generation INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
      compression_recovery_deadline REAL, tool_names TEXT, created_source TEXT,
      compression_overload_streak INTEGER NOT NULL DEFAULT 0, auto_archived INTEGER NOT NULL DEFAULT 0,
      runtime_revision INTEGER NOT NULL DEFAULT 0, runtime_generation INTEGER NOT NULL DEFAULT 0,
      transcript_revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
      timestamp REAL NOT NULL, token_count INTEGER, finish_reason TEXT, reasoning TEXT,
      reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT, codex_message_items TEXT,
      platform_message_id TEXT, observed INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
      compacted INTEGER NOT NULL DEFAULT 0, effect_disposition TEXT, api_content TEXT, display_kind TEXT,
      display_metadata TEXT, _compressed_summary INTEGER NOT NULL DEFAULT 0,
      display_identity BLOB, display_order INTEGER,
      message_uid TEXT, absorbed_message_uids TEXT, tool_call_uids TEXT, tool_call_uid TEXT
    );
  `);
  hdb.prepare('INSERT INTO schema_version (version) VALUES (32)').run();
  hdb.prepare("INSERT INTO sessions (id, source, model, title, started_at, ended_at, cwd) VALUES ('h-1', 'cli', 'm1', 'Hermes run', 1767088800, 1767088810, '/repo')").run();
  hdb.prepare("INSERT INTO messages (session_id, role, content, timestamp) VALUES ('h-1', 'user', 'run', 1767088801)").run();
  hdb.prepare("INSERT INTO messages (session_id, role, content, tool_calls, timestamp) VALUES ('h-1', 'assistant', 'running', ?, 1767088802)").run(
    JSON.stringify([
      { id: 'hc-fail', function: { name: 'terminal', arguments: '{"command":"false"}' } },
      { id: 'hc-ok', function: { name: 'terminal', arguments: '{"command":"true"}' } },
    ]),
  );
  hdb.prepare("INSERT INTO messages (session_id, role, content, tool_call_id, timestamp) VALUES ('h-1', 'tool', ?, 'hc-fail', 1767088803)").run(
    JSON.stringify({ exit_code: 1, output: 'hermes_cmd_unique_err' }),
  );
  hdb.prepare("INSERT INTO messages (session_id, role, content, tool_call_id, timestamp) VALUES ('h-1', 'tool', ?, 'hc-ok', 1767088804)").run(
    JSON.stringify({ exit_code: 0, output: 'hermes_cmd_unique_ok' }),
  );
  hdb.close();

  const providers = [
    createCodexProvider({ roots: [codexRoot], homeDir: home }),
    createAntigravityProvider({ rootDir: agRoot, homeDir: home }),
    createHermesProvider({ rootDir: hermesHome, openStore: (p) => new DatabaseSync(p, { readOnly: true }) }),
  ];
  const registry = createProviderRegistry(providers);
  const plan = createProviderIndexPlan(db, registry, { force: true });
  const indexed = indexProviderPlanStrict({ db, plan });
  assert.equal(indexed.complete, true, JSON.stringify({ failures: indexed.failures, issues: plan.issues }));

  const byContent = (needle) => db.prepare('SELECT is_error FROM tool_results WHERE content LIKE ?').get(`%${needle}%`)?.is_error;
  assert.equal(byContent('codex_exit1_unique_err'), 1);
  assert.equal(byContent('codex_proc2_unique_err'), 1);
  assert.equal(byContent('codex_script_unique_err'), 1);
  assert.equal(byContent('codex_longjson_unique_err'), 1);
  assert.equal(byContent('codex_ok_unique_out'), 0);
  assert.equal(byContent('ag_cmd_unique_err'), 1);
  assert.equal(byContent('ag_cmd_unique_ok'), 0);
  assert.equal(byContent('hermes_cmd_unique_err'), 1);
  assert.equal(byContent('hermes_cmd_unique_ok'), 0);

  // tool_errors_fts trigger automatically indexes all 6 normalized errors and none of the 3 exit-0 calls.
  for (const needle of ['codex_exit1_unique_err', 'codex_proc2_unique_err', 'codex_script_unique_err', 'codex_longjson_unique_err', 'ag_cmd_unique_err', 'hermes_cmd_unique_err']) {
    const fts = db.prepare('SELECT tool_use_id FROM tool_errors_fts WHERE tool_errors_fts MATCH ?').all(needle);
    assert.equal(fts.length, 1, `expected tool_errors_fts hit for ${needle}`);
  }
  for (const okNeedle of ['codex_ok_unique_out', 'ag_cmd_unique_ok', 'hermes_cmd_unique_ok']) {
    const fts = db.prepare('SELECT tool_use_id FROM tool_errors_fts WHERE tool_errors_fts MATCH ?').all(okNeedle);
    assert.equal(fts.length, 0, `unexpected tool_errors_fts hit for ${okNeedle}`);
  }

  // failures() surfaces all 6 normalized failures and excludes the 3 exit-0 calls while keeping idx_tr_failure_session.
  const captured = [];
  const tracedDb = new Proxy(db, {
    get(target, prop) {
      if (prop !== 'prepare') {
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return (sql) => {
        if (sql.includes('matched_failures')) captured.push(sql);
        return target.prepare(sql);
      };
    },
  });
  const fails = createQueryApi(tracedDb).failures({ limit: 50 });
  assert.equal(fails.length, 6);
  assert.equal(fails.every((f) => f.result.is_error === 1), true);

  const planDetails = db.prepare(`EXPLAIN QUERY PLAN ${captured[0]}`).all(50).map((r) => String(r.detail));
  assert.ok(
    planDetails.some((d) => d.includes('INDEX idx_tr_failure_session')),
    `expected idx_tr_failure_session in failures() plan: ${planDetails.join(' | ')}`,
  );
  db.close();
});
