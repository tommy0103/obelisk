// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// End-to-end CLI tests for `obelisk trace <export | convert | import>`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function seedLocalClaudeSession(home, {
  projectSlug = '-work-trace-proj',
  sessionId = 'local-trace-1',
  cwd = '/work/trace-proj',
  replyText = 'Short assistant reply',
} = {}) {
  const dir = join(home, '.claude', 'projects', projectSlug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const lines = [
    {
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-07-01T10:00:00.000Z',
      cwd,
      gitBranch: 'main',
      version: '2.1.0',
      message: { role: 'user', content: `Prompt for ${sessionId}` },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      sessionId,
      timestamp: '2026-07-01T10:00:02.000Z',
      cwd,
      gitBranch: 'main',
      version: '2.1.0',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        usage: { input_tokens: 400, output_tokens: 120 },
        content: [{ type: 'text', text: replyText }],
      },
    },
  ];
  writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return filePath;
}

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
