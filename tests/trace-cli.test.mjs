// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// End-to-end CLI tests for `obelisk trace <export | convert | import>`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { sanitizeTraceFilenameBase, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
import { runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function runQueryJson(home, scriptBody) {
  const scriptPath = join(home, `q-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(scriptPath, scriptBody);
  const res = runCli(['--query', scriptPath], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return JSON.parse(res.stdout);
}

test('obelisk trace export: lossless >25k external re-parse, strict fail-closed on missing external source, and batch outputs', () => {
  const home = makeTempDir('obelisk-trace-export-');
  const hugeReply = 'LOSSLESS_25K_START_' + 'X'.repeat(25000) + '_LOSSLESS_25K_END';
  const s1Path = seedLocalClaudeSession(home, {
    sessionId: 'trace-s1',
    replyText: hugeReply,
  });
  seedLocalClaudeSession(home, {
    sessionId: 'trace-s2',
    replyText: 'Second session reply',
  });

  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  // 0. Guard against accidental unfiltered full-DB dump; errors go strictly to stderr with empty stdout
  const noFilter = runCli(['trace', 'export'], { home });
  assert.equal(noFilter.status, 1);
  assert.equal(noFilter.stdout, '');
  assert.match(noFilter.stderr, /filter|--all/i);

  // 1. Single-session export to USF (default published strips cwd) & local profile preserves cwd + >25,000-char body
  const pubUsfOut = join(home, 's1-pub.usf.json');
  const expPub = runCli(['trace', 'export', '--session-id', 'trace-s1', '--out', pubUsfOut], { home });
  assert.equal(expPub.status, 0, expPub.stderr);
  const pubDoc = JSON.parse(readFileSync(pubUsfOut, 'utf8'));
  assert.equal(pubDoc.session.id, 'trace-s1');
  assert.equal(pubDoc.origin, undefined);
  assert.equal(pubDoc.workspace?.cwd, undefined);
  const exportedAsstText = pubDoc.session.turns[0].items[1].content;
  assert.equal(exportedAsstText.length, hugeReply.length);
  assert.ok(exportedAsstText.endsWith('_LOSSLESS_25K_END'));

  const locUsfRes = runCli(['trace', 'export', '--session-id', 'trace-s1', '--profile', 'local'], { home });
  assert.equal(locUsfRes.status, 0, locUsfRes.stderr);
  const locDoc = JSON.parse(locUsfRes.stdout);
  assert.equal(locDoc.workspace?.cwd, '/work/trace-proj');

  // 2. Multi-session ATIF without --out-dir fails cleanly on stderr
  const multiAtifFail = runCli(['trace', 'export', '--all', '--format', 'atif'], { home });
  assert.equal(multiAtifFail.status, 1);
  assert.equal(multiAtifFail.stdout, '');
  assert.match(multiAtifFail.stderr, /--out-dir/);

  // 3. Multi-session ATIF with --out-dir writes per-session .atif.json files; HF STS writes multi-session .sts.jsonl
  const atifDir = join(home, 'atif-batch');
  const multiAtifOk = runCli(['trace', 'export', '--all', '--format', 'atif', '--out-dir', atifDir], { home });
  assert.equal(multiAtifOk.status, 0, multiAtifOk.stderr);
  const atifFiles = readdirSync(atifDir).sort();
  assert.equal(atifFiles.length, 2);
  assert.ok(atifFiles.every((f) => f.endsWith('.atif.json')));

  const stsBatch = runCli(['trace', 'export', '--all', '--format', 'sts'], { home });
  assert.equal(stsBatch.status, 0, stsBatch.stderr);
  const stsHeaders = stsBatch.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .filter((o) => o.type === 'session');
  assert.equal(stsHeaders.length, 2);

  // 4. Delete external .jsonl file without self-contained turns_stored -> strict fail-closed!
  unlinkSync(s1Path);
  const missingOut = join(home, 'should-not-exist.usf.json');
  const failClosed = runCli(['trace', 'export', '--session-id', 'trace-s1', '--out', missingOut], { home });
  assert.equal(failClosed.status, 1);
  assert.equal(failClosed.stdout, '');
  assert.match(failClosed.stderr, /Cannot export session "trace-s1" losslessly/);
  assert.equal(existsSync(missingOut), false, 'failed export must not leave partial output file');
});

test('USF output preserves a large single turn across stdout, atomic files and JSONL batches', () => {
  const home = makeTempDir('obelisk-trace-large-turn-');
  // Exercise the V8 string limit without a 512 MiB allocation in every CI job.
  const preload = join(home, 'limit.cjs');
  writeFileSync(preload, `
    const stringify = JSON.stringify;
    JSON.stringify = (...args) => {
      const text = stringify(...args);
      if (text?.length > 128 * 1024) throw new RangeError('Invalid string length');
      return text;
    };
  `);
  const items = Array.from({ length: 64 }, (_, i) => ({
    type: 'assistant', id: `a${i}`, content: `${i}:` + '🧭\n"\\'.repeat(400),
  }));
  const turn = { id: computeUsfTurnId({ items }), items };
  const session = { usf: 1, id: 'large', harness: { name: 'codex' }, turns: [turn] };
  const env = { NODE_OPTIONS: `--require="${preload.replaceAll('\\', '/')}"` };
  const args = ['trace', 'convert', '-', '--from', 'usf', '--to', 'usf', '--profile', 'local'];
  const input = JSON.stringify({ session });
  const pretty = JSON.stringify({ session }, null, 2) + '\n';
  const stdout = runCli(args, { home, env, input });
  assert.equal(stdout.status, 0, stdout.stderr);
  assert.equal(stdout.stdout, pretty);

  const batch = `${input}\n${JSON.stringify({ session: { ...session, id: 'other' } })}\n`;
  const path = join(home, 'batch.jsonl');
  writeFileSync(path, 'previous');
  const file = runCli([...args, '--out', path], { home, env, input: batch });
  assert.equal(file.status, 0, file.stderr);
  assert.equal(file.stdout, '');
  assert.equal(readFileSync(path, 'utf8'), batch);

  const dir = join(home, 'traces');
  const split = runCli([...args, '--out-dir', dir], { home, env, input: batch });
  assert.equal(split.status, 0, split.stderr);
  assert.equal(readFileSync(join(dir, 'large.usf.json'), 'utf8'), pretty);
});

test('USF JSONL conversion accepts deeply nested tool input without recursing through generators', () => {
  const home = makeTempDir('obelisk-trace-deep-');
  // Native JSON.stringify overflows on this depth on Windows before the CLI runs.
  const input = '['.repeat(2500) + '1' + ']'.repeat(2500);
  const items = `[{"type":"assistant","id":"m","content":[{"type":"tool_call","id":"t","name":"T","input":${input}}]}]`;
  const turnId = computeUsfTurnId({ items: JSON.parse(items) });
  const turn = `{"id":"${turnId}","items":${items}}`;
  const batch = ['x', 'y'].map((id) =>
    `{"session":{"usf":1,"id":"${id}","harness":{"name":"codex"},"turns":[${turn}]}}\n`,
  ).join('');
  const out = runCli(['trace', 'convert', '-', '--from', 'usf', '--to', 'usf', '--profile', 'local'], { home, input: batch });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, batch);
});

test('obelisk trace convert: file and stdin (-) conversion across usf, atif, and sts', () => {
  const home = makeTempDir('obelisk-trace-convert-');
  const sampleAtif = {
    schema_version: 'ATIF-v1.8',
    session_id: 'conv/unsafe:id*1',
    agent: { name: 'openhands', version: '0.30.0', model_name: 'claude-sonnet-4-6' },
    steps: [
      { step_id: 1, timestamp: '2026-07-02T09:00:00Z', source: 'user', message: 'Convert me across formats' },
      {
        step_id: 2,
        timestamp: '2026-07-02T09:00:03Z',
        source: 'agent',
        model_name: 'claude-sonnet-4-6',
        reasoning_content: 'Planning conversion.',
        message: 'Done converting.',
        metrics: { prompt_tokens: 100, completion_tokens: 25 },
      },
    ],
    final_metrics: { total_prompt_tokens: 100, total_completion_tokens: 25, total_steps: 2 },
  };
  const atifFile = join(home, 'input.atif.json');
  writeFileSync(atifFile, JSON.stringify(sampleAtif, null, 2));

  // ATIF file -> STS stdout -> USF via stdin (-) -> --out-dir with unsafe session_id characters
  const toSts = runCli(['trace', 'convert', atifFile, '--to', 'sts'], { home });
  assert.equal(toSts.status, 0, toSts.stderr);
  assert.match(toSts.stdout, /"type":"session"/);

  const outDir = join(home, 'converted-dir');
  const stdinToDir = runCli(['trace', 'convert', '-', '--to', 'usf', '--out-dir', outDir], {
    home,
    input: toSts.stdout,
  });
  assert.equal(stdinToDir.status, 0, stdinToDir.stderr);
  const emittedFiles = readdirSync(outDir);
  assert.equal(emittedFiles.length, 1);
  assert.equal(emittedFiles[0].includes('/'), false);
  assert.equal(emittedFiles[0].includes(':'), false);
  assert.equal(emittedFiles[0].includes('*'), false);
  const roundTripped = JSON.parse(readFileSync(join(outDir, emittedFiles[0]), 'utf8'));
  assert.equal(roundTripped.session.id, 'conv/unsafe:id*1');
});

test('obelisk trace import: self-contained ingest supports sql(), search, messages, subagents, >10k raw(), deleted-file re-export, collision isolation, and daemon heartbeat fence', () => {
  const home = makeTempDir('obelisk-trace-import-');
  // Seed a local session with id "shared-id" to test default machine_id='imported' collision scoping
  seedLocalClaudeSession(home, {
    sessionId: 'shared-id',
    replyText: 'LOCAL_WATCHED_SESSION_TEXT',
  });
  assert.equal(runCli(['--build'], { home }).status, 0);

  const longAtifAnswer = 'IMPORTED_ATIF_LONG_' + 'A'.repeat(18000) + '_TAIL_MARKER';
  const externalAtif = {
    schema_version: 'ATIF-v1.8',
    session_id: 'harbor-imported-1',
    agent: { name: 'swe-agent', version: '1.2.0', model_name: 'claude-opus-4-6' },
    steps: [
      { step_id: 1, timestamp: '2026-07-05T12:00:00Z', source: 'user', message: 'Investigate memory leak in parser' },
      {
        step_id: 2,
        timestamp: '2026-07-05T12:00:05Z',
        source: 'agent',
        model_name: 'claude-opus-4-6',
        message: longAtifAnswer,
        tool_calls: [
          { tool_call_id: 'deleg_1', function_name: 'Task', arguments: { prompt: 'Check heap' } },
        ],
        observation: {
          results: [
            {
              source_call_id: 'deleg_1',
              content: 'Heap audit complete',
              subagent_trajectory_ref: [{ trajectory_id: 'sub_heap_1' }],
            },
          ],
        },
        metrics: { prompt_tokens: 900, completion_tokens: 450 },
      },
    ],
    subagent_trajectories: [
      {
        schema_version: 'ATIF-v1.8',
        session_id: 'harbor-imported-1',
        trajectory_id: 'sub_heap_1',
        agent: { name: 'heap-inspector', model_name: 'claude-sonnet-4-6' },
        steps: [
          { step_id: 1, timestamp: '2026-07-05T12:00:03Z', source: 'agent', message: 'Subagent found closure retention' },
        ],
        final_metrics: { total_steps: 1 },
      },
    ],
    final_metrics: { total_prompt_tokens: 900, total_completion_tokens: 450, total_steps: 2, total_cost_usd: 0.05 },
  };

  const atifPath = join(home, 'external-harbor.atif.json');
  writeFileSync(atifPath, JSON.stringify(externalAtif));
  const imp1 = runCli(['trace', 'import', atifPath], { home });
  assert.equal(imp1.status, 0, imp1.stderr);
  const summary1 = JSON.parse(imp1.stdout);
  assert.equal(summary1.ok, true);
  assert.equal(summary1.format, 'atif');
  assert.deepEqual(summary1.importedSessions, ['harbor-imported-1']);
  assert.ok(summary1.droppedFields.includes('final_metrics.total_cost_usd'));

  // Delete the imported file immediately: session is 'self-contained' in obelisk.sqlite!
  unlinkSync(atifPath);

  // Also import a conflicting HF STS trace with id "shared-id" via stdin -> isolated as "imported:shared-id"
  const collidingSts = [
    JSON.stringify({ type: 'session', harness: 'claude', id: 'shared-id', name: 'Colliding External STS' }),
    JSON.stringify({ type: 'message', message: { id: 'm1', role: 'user', content: 'External colliding question' } }),
    JSON.stringify({ type: 'message', message: { id: 'm2', role: 'assistant', content: 'EXTERNAL_STS_COLLIDING_REPLY' } }),
  ].join('\n');
  const imp2 = runCli(['trace', 'import', '-'], { home, input: collidingSts });
  assert.equal(imp2.status, 0, imp2.stderr);
  const summary2 = JSON.parse(imp2.stdout);
  assert.deepEqual(summary2.importedSessions, ['imported:shared-id']);

  // Verify sql(), search(), messages(), subagents(), and >10,000-char raw() all work natively!
  const queryCheck = runQueryJson(
    home,
    `
      const sqlRows = sql(
        "SELECT s.id, s.source, s.machine_id, COUNT(m.uuid) AS msg_count FROM sessions s JOIN messages m ON m.session_id = s.id WHERE s.id IN ('harbor-imported-1', 'shared-id', 'imported:shared-id') GROUP BY s.id ORDER BY s.id"
      );
      const hits = search('IMPORTED_ATIF_LONG_');
      const subs = subagents('harbor-imported-1');
      const threadMsgs = messages({ sessionId: 'harbor-imported-1' });
      const mainAsst = threadMsgs.messages.find((m) => m.role === 'assistant' && !m.agent_id);
      const fullRaw = raw(mainAsst.uuid, { limit: 50000 });
      return { sqlRows, hitCount: hits.length, subCount: subs.length, hotLen: mainAsst.text.length, rawText: fullRaw.text };
    `,
  );
  assert.equal(queryCheck.sqlRows.length, 3);
  const harborRow = queryCheck.sqlRows.find((r) => r.id === 'harbor-imported-1');
  assert.equal(harborRow.source, 'swe-agent');
  assert.equal(harborRow.machine_id, 'imported');
  const localRow = queryCheck.sqlRows.find((r) => r.id === 'shared-id');
  assert.equal(localRow.machine_id, null);
  assert.equal(queryCheck.hitCount, 1);
  assert.equal(queryCheck.subCount, 1);
  assert.equal(queryCheck.hotLen, 10000, 'hot table stays bounded at 10,000 chars');
  assert.ok(queryCheck.rawText.includes(longAtifAnswer), 'raw() returns untruncated >18,000-char text from usf_turns');

  // Re-export the imported self-contained session after source file deletion -> 100% lossless!
  const reExport = runCli(['trace', 'export', '--session-id', 'harbor-imported-1', '--format', 'usf'], { home });
  assert.equal(reExport.status, 0, reExport.stderr);
  const reExportedDoc = JSON.parse(reExport.stdout);
  const reExportedCallText = reExportedDoc.session.turns[0].items[1].content.find((p) => p.type === 'text').text;
  assert.equal(reExportedCallText, longAtifAnswer);

  // Range export (--all) must NOT duplicate child subagent `sub_heap_1` as a separate top-level session!
  const allUsf = runCli(['trace', 'export', '--all', '--format', 'usf'], { home });
  assert.equal(allUsf.status, 0, allUsf.stderr);
  const allIds = allUsf.stdout.trim().split('\n').map((l) => JSON.parse(l).session.id).sort();
  assert.deepEqual(allIds, ['harbor-imported-1', 'imported:shared-id', 'shared-id']);

  // Import a 0-turn empty USF session: range export to ATIF warns on stderr & skips it,
  // whereas explicit --session-id to ATIF exits 1 cleanly on stderr!
  const emptyUsf = JSON.stringify({
    session: { usf: 1, id: 'empty-zero-steps', harness: { name: 'claude' }, turns: [] },
  });
  assert.equal(runCli(['trace', 'import', '-'], { home, input: emptyUsf }).status, 0);

  const explicitEmptyAtif = runCli(
    ['trace', 'export', '--session-id', 'empty-zero-steps', '--format', 'atif'],
    { home },
  );
  assert.equal(explicitEmptyAtif.status, 1);
  assert.equal(explicitEmptyAtif.stdout, '');
  assert.match(explicitEmptyAtif.stderr, /no exportable steps/);

  const rangeAtifDir = join(home, 'range-atif-with-empty');
  const rangeEmptyAtif = runCli(
    ['trace', 'export', '--all', '--format', 'atif', '--out-dir', rangeAtifDir],
    { home },
  );
  assert.equal(rangeEmptyAtif.status, 0, rangeEmptyAtif.stderr);
  assert.match(rangeEmptyAtif.stderr, /Warning: skipped empty session "empty-zero-steps"/);
  assert.equal(readdirSync(rangeAtifDir).length, 3);

  // Fresh __app_heartbeat__ blocks `obelisk trace import` read-only with empty stdout and clear stderr!
  const dbFile = summary1.db;
  const db = new DatabaseSync(dbFile);
  try {
    db.prepare("INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__app_heartbeat__', ?, 0)")
      .run(Date.now());
  } finally {
    db.close();
  }

  const blocked = runCli(['trace', 'import', '-'], { home, input: collidingSts });
  assert.equal(blocked.status, 1);
  assert.equal(blocked.stdout, '', 'stdout must remain empty on trace import failure');
  assert.match(blocked.stderr, /daemon_active/);
});

test('review regressions: title backfill on import, atomic multi-session rollback, --source all, legacy pre-393 schema export, explicit parent+child export, CON.1 filename safety, and quiet published convert', () => {
  const home = makeTempDir('obelisk-trace-regressions-');

  // 1. Copy DeepSeek fixture (which has both a parent session AND a standalone seeded child subagent session in `sessions`)
  const dshSessions = join(home, '.dsh', 'sessions');
  cpSync(fixture('deepseek/sessions'), dshSessions, { recursive: true });
  assert.equal(runCli(['--build'], { home }).status, 0);

  // `--source all` exports top-level sessions (matching `--search` / Desktop `source === 'all'`)
  const sourceAll = runCli(['trace', 'export', '--source', 'all', '--format', 'usf'], { home });
  assert.equal(sourceAll.status, 0, sourceAll.stderr);
  assert.ok(sourceAll.stdout.trim().length > 0, '--source all must not filter for literal provider "all"');

  // Explicit `--session-id <parent> --session-id <child>` exports BOTH without child absorption failure!
  const sessionList = runQueryJson(
    home,
    `
      const subs = sql("SELECT session_id, agent_id FROM subagents WHERE agent_id IN (SELECT id FROM sessions) LIMIT 1");
      return subs;
    `,
  );
  if (sessionList.length > 0) {
    const { session_id: parentId, agent_id: childId } = sessionList[0];
    const bothExport = runCli(
      ['trace', 'export', '--session-id', parentId, '--session-id', childId, '--format', 'usf'],
      { home },
    );
    assert.equal(bothExport.status, 0, bothExport.stderr);
    const lines = bothExport.stdout.trim().split('\n').map((l) => JSON.parse(l).session.id);
    assert.deepEqual(lines, [parentId, childId]);
  }

  // 2. Converting Obelisk's own default `published` USF output to ATIF emits zero warnings on stderr
  const onePubUsf = join(home, 'one-pub.usf.json');
  assert.equal(runCli(['trace', 'export', '--limit', '1', '--out', onePubUsf], { home }).status, 0);
  const quietConvert = runCli(['trace', 'convert', onePubUsf, '--to', 'atif'], { home });
  assert.equal(quietConvert.status, 0, quietConvert.stderr);
  assert.equal(quietConvert.stderr, '', 'converting default published USF must not emit spurious warnings');

  // 3. Importing an untitled Harbor ATIF trajectory backfills `sessions.title` automatically
  const untitledAtif = JSON.stringify({
    schema_version: 'ATIF-v1.8',
    session_id: 'harbor-untitled-backfill',
    agent: { name: 'swe-agent' },
    steps: [
      { step_id: 1, source: 'user', message: 'Backfill this title from first user prompt' },
      { step_id: 2, source: 'agent', message: 'Title backfilled!' },
    ],
    final_metrics: { total_steps: 2 },
  });
  const impUntitled = runCli(['trace', 'import', '-'], { home, input: untitledAtif });
  assert.equal(impUntitled.status, 0, impUntitled.stderr);
  const titleRows = runQueryJson(
    home,
    "return sql(\"SELECT title FROM sessions WHERE id = 'harbor-untitled-backfill'\");",
  );
  assert.equal(titleRows[0].title, 'Backfill this title from first user prompt');

  // 4. Atomic multi-session import: if session #2 has an unresolved `{ ref }` turn, session #1 MUST NOT be committed
  const partialBatch = [
    JSON.stringify({
      session: {
        usf: 1,
        id: 'atomic-should-rollback-1',
        harness: { name: 'claude' },
        turns: [],
      },
    }),
    JSON.stringify({
      session: {
        usf: 1,
        id: 'atomic-bad-2',
        harness: { name: 'claude' },
        turns: [{ ref: 'lt1_' + 'f'.repeat(64) }],
      },
    }),
  ].join('\n');
  const failedBatch = runCli(['trace', 'import', '-'], { home, input: partialBatch });
  assert.equal(failedBatch.status, 1);
  assert.equal(failedBatch.stdout, '');
  const leakedRows = runQueryJson(
    home,
    "return sql(\"SELECT id FROM sessions WHERE id = 'atomic-should-rollback-1'\");",
  );
  assert.equal(leakedRows.length, 0, 'failed multi-session import must commit zero partial sessions');

  // 5. Legacy pre-#393 read-only sessions table without machine_id/machine_name/repo/started_by columns
  const legacyDb = new DatabaseSync(':memory:');
  try {
    legacyDb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, title TEXT, project TEXT, project_path TEXT,
        started_at TEXT, ended_at TEXT, git_branch TEXT, version TEXT,
        message_count INTEGER DEFAULT 0, jsonl_path TEXT, source TEXT DEFAULT 'claude'
      );
      INSERT INTO sessions (id, title, source) VALUES ('legacy-1', 'Legacy Session', 'claude');
    `);
    const rows = selectIndexedSessions(legacyDb, { all: true });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, 'legacy-1');
    assert.equal(rows[0].machine_id, null);
    assert.equal(rows[0].repo, null);
  } finally {
    legacyDb.close();
  }

  // 6. Windows dot-suffixed reserved device names (`CON.1`, `NUL.trace`) & astral emoji code-point slicing
  const used = new Set();
  const safeConDot = sanitizeTraceFilenameBase('CON.1', used);
  assert.equal(/^CON(?:\.|$)/i.test(safeConDot), false, `CON.1 must not start with raw DOS device CON.: ${safeConDot}`);
  const emojiId = 's'.repeat(99) + '🚀tail';
  const safeEmoji = sanitizeTraceFilenameBase(emojiId, used);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(safeEmoji), false);

  // 7. Linear O(N) dot/whitespace trimming without polynomial ReDoS on interior spaces/dots
  const t0 = performance.now();
  const safeAdversarial = sanitizeTraceFilenameBase('a' + ' .'.repeat(40_000) + 'b', used);
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < 100,
    `sanitizeTraceFilenameBase must run in linear O(N) time without polynomial backtracking (took ${elapsedMs.toFixed(1)}ms)`,
  );
  assert.ok(safeAdversarial.startsWith('a .'));
});

test('obelisk --help and obelisk trace [subcommand] --help document options on stdout with exit 0 and zero DB side effects', () => {
  const home = makeTempDir('obelisk-cli-help-');

  const cases = [
    { args: ['--help'], tokens: ['Usage:', 'obelisk trace', '--build', '--search', '--query', '--attune'] },
    { args: ['-h'], tokens: ['Usage:', 'obelisk trace'] },
    { args: ['--build', '--help'], tokens: ['Usage:', '--build'] },
    { args: ['--query', '--help'], tokens: ['Usage:', '--query'] },
    { args: ['--attune', '--help'], tokens: ['Usage:', '--attune'] },
    { args: ['trace', '--help'], tokens: ['Usage:', 'export', 'convert', 'import', 'usf', 'atif', 'sts'] },
    { args: ['trace', '-h'], tokens: ['Usage:', 'export', 'convert', 'import'] },
    { args: ['trace', 'export', '--help'], tokens: ['obelisk trace export', '--session-id', '--project-path', '--source', '--after', '--before', '--limit', '--all', '--format', '--profile', '--out', '--out-dir'] },
    { args: ['trace', 'export', '--format', 'atif', '-h'], tokens: ['obelisk trace export', '--profile'] },
    { args: ['trace', 'convert', '--help'], tokens: ['obelisk trace convert', '--to', '--from', '--profile', '--out', '--out-dir', 'claude', 'codex'] },
    { args: ['trace', 'convert', '-h'], tokens: ['obelisk trace convert', '--to'] },
    { args: ['trace', 'import', '--help'], tokens: ['obelisk trace import', '--from', '--machine-id', '--machine-name', 'claude', 'opencode'] },
    { args: ['trace', 'import', '-h'], tokens: ['obelisk trace import', '--machine-id'] },
    { args: ['config', '--help'], tokens: ['obelisk config', 'session-storage-mode'] },
    { args: ['config', 'session-storage-mode', '--help'], tokens: ['external', 'self-contained', 'obelisk --build'] },
  ];

  for (const { args, tokens } of cases) {
    const res = runCli(args, { home });
    assert.equal(res.status, 0, `${args.join(' ')} exited ${res.status}: ${res.stderr}`);
    assert.equal(res.stderr, '', `${args.join(' ')} must not write to stderr`);
    for (const token of tokens) {
      assert.ok(res.stdout.includes(token), `${args.join(' ')} stdout missing "${token}"`);
    }
  }

  assert.equal(existsSync(join(home, '.obelisk')), false, '--help must never create or rebuild ~/.obelisk');

  for (const badArgs of [['trace'], ['trace', 'bogus'], ['trace', 'export', '--bogus']]) {
    const bad = runCli(badArgs, { home });
    assert.equal(bad.status, 1, `${badArgs.join(' ')} must exit 1`);
    assert.equal(bad.stdout, '', `${badArgs.join(' ')} must leave stdout empty on error`);
    assert.notEqual(bad.stderr, '');
  }
});
