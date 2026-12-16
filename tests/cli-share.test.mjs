// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';
import {
  SESSION_SNAPSHOT_EXTENSION,
  SESSION_SNAPSHOT_FORMAT,
  extractEmbeddedSnapshotFromHtml,
  parseAndVerifySessionSnapshotJsonl,
} from '../packages/core/src/core.ts';
import { TEXT_LIMIT } from '../packages/core/src/parsing.ts';

function seedClaudeHomeWithSecretSession(homeDir, sessionId = 'cli-share-sess-1') {
  const projDir = join(homeDir, '.claude', 'projects', '-Users-tester-demo');
  mkdirSync(projDir, { recursive: true });
  const jsonlPath = join(projDir, `${sessionId}.jsonl`);
  const fakeSecret = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
  const records = [
    {
      type: 'user',
      uuid: 'u-1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-16T08:00:00.000Z',
      cwd: `${homeDir}/demo`,
      gitBranch: 'main',
      message: {
        role: 'user',
        content: `Please check ${homeDir}/demo/.env with token ${fakeSecret}`,
      },
    },
    {
      type: 'assistant',
      uuid: 'a-1',
      parentUuid: 'u-1',
      sessionId,
      timestamp: '2026-12-16T08:00:05.000Z',
      cwd: `${homeDir}/demo`,
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Done reviewing your configuration.' }],
      },
    },
  ];
  writeFileSync(jsonlPath, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const buildRes = runCli(['--build'], { home: homeDir });
  assert.equal(buildRes.status, 0, buildRes.stderr || buildRes.stdout);
  return { fakeSecret, jsonlPath };
}

test('obelisk share <id> writes .html and .obelisk-session.jsonl with byte-identical embedded payload and leaves DB untouched', () => {
  const home = makeTempDir('obelisk-cli-share-');
  const outDir = join(home, 'exports');
  mkdirSync(outDir, { recursive: true });

  const { fakeSecret } = seedClaudeHomeWithSecretSession(home, 'sess-share-ok');
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const dbStatBefore = statSync(dbPath);

  const res = runCli(['share', 'sess-share-ok', '--out', outDir], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.stderr, '');

  const payload = JSON.parse(res.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.dry_run, false);
  assert.equal(payload.format, SESSION_SNAPSHOT_FORMAT);
  assert.equal(payload.redaction.applied, true);
  assert.ok(payload.redaction.redacted_count >= 1);

  const expectedHtml = join(outDir, 'sess-share-ok.html');
  const expectedJsonl = join(outDir, `sess-share-ok${SESSION_SNAPSHOT_EXTENSION}`);
  assert.equal(payload.files.html, expectedHtml);
  assert.equal(payload.files.jsonl, expectedJsonl);
  assert.ok(existsSync(expectedHtml));
  assert.ok(existsSync(expectedJsonl));

  const htmlContent = readFileSync(expectedHtml, 'utf8');
  const jsonlContent = readFileSync(expectedJsonl, 'utf8');
  assert.doesNotMatch(jsonlContent, new RegExp(fakeSecret));
  assert.doesNotMatch(htmlContent, new RegExp(fakeSecret));

  const embedded = extractEmbeddedSnapshotFromHtml(htmlContent);
  assert.equal(embedded, jsonlContent);

  const verified = parseAndVerifySessionSnapshotJsonl(jsonlContent);
  assert.equal(verified.verified, true);
  assert.equal(verified.snapshot.header.provenance.session_id, 'sess-share-ok');

  // Verify no .tmp files left behind, no share artifacts created in ~/.obelisk, and DB mtime/size unchanged.
  assert.deepEqual(readdirSync(outDir).filter((f) => f.endsWith('.tmp')), []);
  const extraObeliskFiles = readdirSync(join(home, '.obelisk')).filter(
    (f) => !f.startsWith('obelisk.sqlite') && f !== 'writer.lock.sqlite',
  );
  assert.deepEqual(extraObeliskFiles, []);
  const dbStatAfter = statSync(dbPath);
  assert.equal(dbStatAfter.mtimeMs, dbStatBefore.mtimeMs);
  assert.equal(dbStatAfter.size, dbStatBefore.size);
});

test('obelisk share --no-redact blocks high-risk secrets without --yes and writes zero files', () => {
  const home = makeTempDir('obelisk-cli-share-block-');
  const outDir = join(home, 'blocked-out');
  mkdirSync(outDir, { recursive: true });
  const { fakeSecret } = seedClaudeHomeWithSecretSession(home, 'sess-share-block');

  const res = runCli(['share', 'sess-share-block', '--out', outDir, '--no-redact'], { home });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /high-risk secret/);

  const errPayload = JSON.parse(res.stdout);
  assert.match(errPayload.error, /Refusing to write unredacted snapshot/);
  assert.ok(errPayload.high_risk_count >= 1);
  assert.ok(Array.isArray(errPayload.findings));
  assert.doesNotMatch(res.stdout, new RegExp(fakeSecret));
  assert.deepEqual(readdirSync(outDir), []);

  // With --yes, unredacted export succeeds.
  const yesRes = runCli(['share', 'sess-share-block', '--out', outDir, '--no-redact', '--yes', '--jsonl-only'], { home });
  assert.equal(yesRes.status, 0, yesRes.stderr || yesRes.stdout);
  const jsonlPath = join(outDir, `sess-share-block${SESSION_SNAPSHOT_EXTENSION}`);
  assert.ok(existsSync(jsonlPath));
  assert.match(readFileSync(jsonlPath, 'utf8'), new RegExp(fakeSecret));
});

test('obelisk share --dry-run returns preview without writing files and missing session errors cleanly', () => {
  const home = makeTempDir('obelisk-cli-share-dry-');
  const outDir = join(home, 'dry-out');
  mkdirSync(outDir, { recursive: true });
  seedClaudeHomeWithSecretSession(home, 'sess-share-dry');

  const dryRes = runCli(['share', 'sess-share-dry', '--out', outDir, '--dry-run'], { home });
  assert.equal(dryRes.status, 0, dryRes.stderr || dryRes.stdout);
  const dryPayload = JSON.parse(dryRes.stdout);
  assert.equal(dryPayload.ok, true);
  assert.equal(dryPayload.dry_run, true);
  assert.equal(dryPayload.files.html, null);
  assert.equal(dryPayload.files.jsonl, null);
  assert.deepEqual(readdirSync(outDir), []);

  const missingRes = runCli(['share', 'nonexistent-session-xyz', '--out', outDir], { home });
  assert.equal(missingRes.status, 1);
  const missingPayload = JSON.parse(missingRes.stdout);
  assert.match(missingPayload.error, /Session not found: nonexistent-session-xyz/);
  assert.deepEqual(readdirSync(outDir), []);
});

test('obelisk share rolls back first file when second renameSync fails in dual-file export', () => {
  const home = makeTempDir('obelisk-cli-share-rollback-');
  const outDir = join(home, 'rollback-out');
  mkdirSync(outDir, { recursive: true });
  seedClaudeHomeWithSecretSession(home, 'sess-share-rollback');

  // Pre-create the .html target as a directory so jsonl renameSync succeeds
  // and html renameSync fails with EISDIR.
  mkdirSync(join(outDir, 'sess-share-rollback.html'));

  const res = runCli(['share', 'sess-share-rollback', '--out', outDir], { home });
  assert.equal(res.status, 1);
  const errPayload = JSON.parse(res.stdout);
  assert.ok(typeof errPayload.error === 'string' && errPayload.error.length > 0);

  // Both the newly renamed .obelisk-session.jsonl and any .tmp files must be gone.
  assert.deepEqual(readdirSync(outDir), ['sess-share-rollback.html']);
});

test('share help is discoverable and unknown commands keep the current top-level usage', () => {
  const home = makeTempDir('obelisk-cli-share-help-');

  const topLevel = runCli(['--help'], { home });
  assert.equal(topLevel.status, 0, topLevel.stderr || topLevel.stdout);
  assert.match(topLevel.stdout, /obelisk share <session-id>/);
  assert.match(topLevel.stdout, /obelisk share --help/);

  const shareHelp = runCli(['share', '--help'], { home });
  assert.equal(shareHelp.status, 0, shareHelp.stderr || shareHelp.stdout);
  assert.match(shareHelp.stdout, /obelisk share <session-id> \[options\]/);
  assert.match(shareHelp.stdout, /--dry-run, --preview/);

  const unknown = runCli(['not-a-command'], { home });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /obelisk share <session-id>/);
  assert.match(unknown.stderr, /obelisk trace <export/);
});

test('share resolves long self-contained text from SQLite after the provider source is removed', () => {
  const home = makeTempDir('obelisk-cli-share-self-contained-');
  const projectDir = join(home, '.claude', 'projects', '-Users-tester-demo');
  const configDir = join(home, '.obelisk');
  const outDir = join(home, 'exports');
  const sessionId = 'sess-share-self-contained';
  const sourcePath = join(projectDir, `${sessionId}.jsonl`);
  const longText = `LONG_START_${'x'.repeat(TEXT_LIMIT + 500)}_LONG_END`;
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ sessionStorageMode: 'self-contained' }));
  writeFileSync(sourcePath, [
    {
      type: 'user',
      uuid: 'self-contained-long-user',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-29T08:00:00.000Z',
      cwd: `${home}/demo`,
      message: { role: 'user', content: longText },
    },
    {
      type: 'assistant',
      uuid: 'self-contained-short-assistant',
      parentUuid: 'self-contained-long-user',
      sessionId,
      timestamp: '2026-12-29T08:00:05.000Z',
      cwd: `${home}/demo`,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Stored in SQLite.' }] },
    },
  ].map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');

  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  unlinkSync(sourcePath);

  const res = runCli(['share', sessionId, '--out', outDir, '--jsonl-only'], { home });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const artifact = join(outDir, `${sessionId}${SESSION_SNAPSHOT_EXTENSION}`);
  const parsed = parseAndVerifySessionSnapshotJsonl(readFileSync(artifact, 'utf8'));
  const message = parsed.snapshot.records.find((record) => record.kind === 'message' && record.uuid === 'self-contained-long-user');
  assert.ok(message);
  assert.equal(message.text, longText);
  assert.equal(parsed.snapshot.header.boundary.text_mode, 'full_raw_resolved');
  assert.equal(parsed.snapshot.header.omitted.truncated_messages, 0);
  assert.equal(existsSync(sourcePath), false);
});
