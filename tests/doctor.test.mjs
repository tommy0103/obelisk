// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runDoctor } from '../scripts/doctor.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const DOCTOR_SCRIPT = resolve(new URL('../scripts/doctor.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

function seedDiagnosticDb(dir) {
  const dbPath = join(dir, 'diag.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  const insertSession = db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, source)
    VALUES (?, ?, 'proj', '/work/proj', '2026-08-31T00:00:00Z', '2026-08-31T01:00:00Z', 'codex')
  `);
  const insertMsg = db.prepare(`
    INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, is_meta, visibility, agent_id, source)
    VALUES (?, ?, 'user', ?, 'user', ?, 'text', 0, 'visible', ?, 'codex')
  `);
  for (let s = 0; s < 10; s++) {
    const sid = `s-${s}`;
    insertSession.run(sid, s === 0 ? null : `Session ${s}`);
    for (let m = 0; m < 100; m++) {
      const ts = `2026-08-31T00:${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}Z`;
      insertMsg.run(`${sid}-m-${m}`, sid, ts, `body ${m}`, null);
    }
  }
  for (let a = 0; a < 100; a++) {
    insertMsg.run(`sub-m-${a}`, `s-${a % 10}`, '2026-08-31T01:00:00Z', `sub ${a}`, `agent-${a}`);
  }

  // Extra legacy index not declared in schema.sql.
  db.exec('CREATE INDEX idx_legacy_extra ON messages(source, timestamp)');

  // Orphaned tool_call without a parent session row.
  db.prepare(
    "INSERT INTO tool_calls (id, message_uuid, session_id, name, input_json, file_path) VALUES ('tc-orphan', 's-0-m-0', 'missing-session', 'Bash', '{}', NULL)",
  ).run();

  // Oversized Codex cursor (> 256 KiB) with a dominant `treeMembers` payload + pending replay row.
  const bigMembers = Object.fromEntries(
    Array.from({ length: 120 }, (_, i) => [`/tmp/child-${i}.jsonl`, 'x'.repeat(2500)]),
  );
  const bigPayload = Buffer.from(JSON.stringify({ v: 4, treeMembers: bigMembers, meta: { id: 'root' } })).toString('base64url');
  const bigCursor = `1700000000000:100:5000:1700000000000:12345:${bigPayload}`;
  db.prepare(
    'INSERT INTO index_state (jsonl_path, mtime, lines_processed, replay_required, cursor) VALUES (?, ?, ?, ?, ?)',
  ).run('/tmp/.codex/sessions/2026/12/30/rollout-big.jsonl', 1700000000000, 100, 0, bigCursor);
  db.prepare(
    'INSERT INTO index_state (jsonl_path, mtime, lines_processed, replay_required, cursor) VALUES (?, ?, ?, ?, ?)',
  ).run('/tmp/.claude/projects/p/pending.jsonl', 1700000000000, 10, 1, '1700000000000:10');

  db.exec('ANALYZE');
  db.close();
  return dbPath;
}

test('runDoctor reports storage, index, stat1 NULL skew, oversized cursor fields, and row invariants without writing', () => {
  const dir = makeTempDir('obelisk-doctor-');
  const dbPath = seedDiagnosticDb(dir);

  const report = runDoctor({ dbPath, discover: false, top: 5 });
  assert.equal(report.readOnly, true);
  assert.equal(report.discovery, null);

  // Storage & index audit
  assert.ok(report.storage.totalBytes > 0);
  assert.equal(report.storage.tableRowCounts.sessions, 10);
  assert.equal(report.storage.tableRowCounts.messages, 1100);
  assert.deepEqual(report.storage.indexAudit.extraIndexes, ['idx_legacy_extra']);
  assert.deepEqual(report.storage.indexAudit.missingIndexes, []);
  assert.ok(
    report.storage.indexAudit.highNullIndexes.some((x) => x.index === 'idx_messages_agent' && x.nullPct > 80),
    JSON.stringify(report.storage.indexAudit.highNullIndexes),
  );

  // Planner & stat1 NULL skew detection
  assert.equal(report.planner.hasStat1, true);
  assert.equal(report.planner.agentNullSkewRisk, true);
  assert.ok(report.planner.agentFanout < report.planner.tsFanout);
  const openingProbe = report.planner.probes.find((p) => p.name === 'backfillSessionTitles_opening');
  assert.ok(openingProbe && openingProbe.warnings.length > 0, JSON.stringify(openingProbe));

  // Cursor bloat & field decoding
  assert.equal(report.cursors.totalRows, 2);
  assert.equal(report.cursors.replayRequiredCount, 1);
  assert.ok(report.cursors.topLargest[0].bytes > 256 * 1024);
  const baseSection = report.cursors.topLargest[0].sections.find((s) => s.section === 'base');
  assert.equal(baseSection?.topFields?.[0]?.key, 'treeMembers');

  // Invariants
  assert.equal(report.invariants.ftsCountMatch, true);
  assert.equal(report.invariants.ftsUpdateTriggerGuarded, false);
  assert.equal(report.invariants.untitledSessions, 1);
  assert.equal(report.invariants.orphanedToolCalls, 1);
  assert.equal(report.invariants.orphanedSubagents, 0);

  // Findings cover every seeded anomaly
  const codes = new Set(report.findings.map((f) => f.code));
  for (const expectedCode of [
    'EXTRA_LEGACY_INDEX',
    'HIGH_NULL_NON_PARTIAL_INDEX',
    'STAT1_AGENT_NULL_SKEW',
    'NULL_SKEW_PLANNER_REGRESSION',
    'OVERSIZED_CURSOR',
    'PENDING_REPLAY_CURSORS',
    'UNCONDITIONAL_FTS_UPDATE_TRIGGER',
    'ORPHANED_CHILD_ROWS',
  ]) {
    assert.ok(codes.has(expectedCode), `expected finding ${expectedCode}, got: ${[...codes].join(', ')}`);
  }
});

test('scripts/doctor.mjs CLI entrypoint outputs valid JSON, supports --help, and rejects unknown options', () => {
  const dir = makeTempDir('obelisk-doctor-cli-');
  const dbPath = seedDiagnosticDb(dir);

  const helpRes = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--experimental-sqlite', DOCTOR_SCRIPT, '--help'],
    { encoding: 'utf8' },
  );
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /scripts\/doctor\.mjs/);

  const jsonRes = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--experimental-sqlite', DOCTOR_SCRIPT, '--db', dbPath, '--json', '--top', '3'],
    { encoding: 'utf8' },
  );
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.discovery, null);
  assert.equal(parsed.storage.tableRowCounts.messages, 1100);

  const badRes = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-strip-types', '--experimental-sqlite', DOCTOR_SCRIPT, '--bogus-flag'],
    { encoding: 'utf8' },
  );
  assert.notEqual(badRes.status, 0);
  assert.match(badRes.stderr, /Unknown option/);
});
