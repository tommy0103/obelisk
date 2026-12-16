// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { TEXT_LIMIT } from '../packages/core/src/parsing.ts';
import {
  SESSION_SNAPSHOT_FORMAT,
  buildSessionSnapshot,
  serializeSessionSnapshotJsonl,
  parseAndVerifySessionSnapshotJsonl,
  querySessionSnapshotInputFromDb,
  scanSessionPrivacy,
  renderSessionSnapshotHtml,
  extractEmbeddedSnapshotFromHtml,
} from '../packages/core/src/core.ts';

const SCHEMA_SQL = readFileSync(join(process.cwd(), 'packages', 'core', 'src', 'schema.sql'), 'utf8');

test('buildSessionSnapshot enforces visibility boundaries, strips jsonl_path, and verifies sha256 footer', () => {
  const longText = 'A'.repeat(TEXT_LIMIT);
  const built = buildSessionSnapshot({
    session: {
      id: 'sess-1',
      title: 'Test Session',
      project: 'obelisk',
      project_path: '/Users/alice/dev/obelisk',
      started_at: '2026-12-16T10:00:00.000Z',
      ended_at: '2026-12-16T10:05:00.000Z',
      git_branch: 'main',
      version: '1.0',
      jsonl_path: '/Users/alice/.claude/projects/obelisk/sess-1.jsonl',
      source: 'claude',
    },
    messages: [
      {
        uuid: 'm-visible-1',
        session_id: 'sess-1',
        type: 'user',
        role: 'user',
        timestamp: '2026-12-16T10:00:01.000Z',
        text: 'Hello from /Users/alice/dev/obelisk',
        content_type: 'text',
        visibility: 'visible',
      },
      {
        uuid: 'm-hidden',
        session_id: 'sess-1',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:02.000Z',
        text: 'SECRET_HIDDEN_SHOULD_NEVER_EXPORT',
        content_type: 'text',
        visibility: 'hidden',
      },
      {
        uuid: 'm-inactive',
        session_id: 'sess-1',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:03.000Z',
        text: 'INACTIVE_SUPERSEDED_SHOULD_OMIT',
        content_type: 'text',
        visibility: 'inactive',
      },
      {
        uuid: 'm-subagent',
        session_id: 'sess-1',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:04.000Z',
        text: 'SUBAGENT_TRANSCRIPT_SHOULD_OMIT',
        content_type: 'text',
        visibility: 'visible',
        agent_id: 'agent-42',
      },
      {
        uuid: 'm-truncated',
        session_id: 'sess-1',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:05.000Z',
        text: longText,
        content_type: 'text',
        visibility: 'visible',
      },
    ],
    subagents: [
      {
        agent_id: 'agent-42',
        session_id: 'sess-1',
        parent_tool_use_id: 'tc-1',
        agent_type: 'research',
        description: 'Investigate bug',
      },
    ],
    summaries: [
      {
        id: 'sum-1',
        session_id: 'sess-1',
        timestamp: '2026-12-16T10:05:00.000Z',
        source: 'claude',
        content: 'Visible summary',
        visibility: 'visible',
      },
      {
        id: 'sum-hidden',
        session_id: 'sess-1',
        timestamp: '2026-12-16T10:05:01.000Z',
        source: 'claude',
        content: 'HIDDEN_SUMMARY_NEVER_EXPORT',
        visibility: 'hidden',
      },
    ],
  }, {
    homeDir: '/Users/alice',
    snapshotId: 'snap-fixed-1',
    exportedAt: '2026-12-16T12:00:00.000Z',
  });

  const { header, records, footer } = built.snapshot;
  assert.equal(header.kind, 'header');
  assert.equal(header.format, SESSION_SNAPSHOT_FORMAT);
  assert.equal(header.snapshot_id, 'snap-fixed-1');
  assert.equal(header.boundary.mode, 'visible_only');
  assert.equal(header.boundary.text_mode, 'db_indexed');
  assert.equal(header.boundary.includes_subagents, false);
  assert.equal(header.omitted.hidden_messages, 1);
  assert.equal(header.omitted.inactive_messages, 1);
  assert.equal(header.omitted.subagent_transcripts, 1);
  assert.equal(header.omitted.truncated_messages, 1);
  assert.equal(header.omitted.memories, 'always_excluded');

  assert.doesNotMatch(built.jsonl, /SECRET_HIDDEN_SHOULD_NEVER_EXPORT/);
  assert.doesNotMatch(built.jsonl, /INACTIVE_SUPERSEDED_SHOULD_OMIT/);
  assert.doesNotMatch(built.jsonl, /SUBAGENT_TRANSCRIPT_SHOULD_OMIT/);
  assert.doesNotMatch(built.jsonl, /HIDDEN_SUMMARY_NEVER_EXPORT/);
  assert.doesNotMatch(built.jsonl, /\/Users\/alice/);

  const sessionRec = records.find((r) => r.kind === 'session');
  assert.ok(sessionRec);
  assert.equal(sessionRec.jsonl_path, null);
  assert.equal(sessionRec.project_path, '~/dev/obelisk');

  const verified = parseAndVerifySessionSnapshotJsonl(built.jsonl);
  assert.equal(verified.verified, true);
  assert.equal(verified.snapshot.footer.sha256, footer.sha256);

  // Tampering with JSONL must fail sha256 verification.
  const tampered = built.jsonl.replace('Visible summary', 'Tampered summary');
  assert.throws(() => parseAndVerifySessionSnapshotJsonl(tampered), /checksum mismatch/i);

  // Round-trip re-serialization must remain identical.
  assert.equal(serializeSessionSnapshotJsonl(built.snapshot), built.jsonl);
});

test('buildSessionSnapshot resolves full text when callback is supplied', () => {
  const truncatedText = 'X'.repeat(TEXT_LIMIT);
  const fullText = `${truncatedText}_FULL_TAIL`;
  const built = buildSessionSnapshot({
    session: { id: 'sess-full', source: 'claude' },
    messages: [
      {
        uuid: 'm-1',
        session_id: 'sess-full',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:00.000Z',
        text: truncatedText,
        content_type: 'text',
        visibility: 'visible',
      },
    ],
  }, {
    resolveFullText: (msg) => (msg.uuid === 'm-1' ? fullText : null),
  });

  assert.equal(built.snapshot.header.boundary.text_mode, 'full_raw_resolved');
  assert.equal(built.snapshot.header.omitted.truncated_messages, 0);
  assert.match(built.jsonl, /_FULL_TAIL/);
});

test('scanSessionPrivacy & applySessionRedaction detect and redact all secret classes without leaking full secrets in preview', () => {
  const fakeAws = 'AKIA1234567890ABCDEF';
  const fakeGhp = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz';
  const fakeGhPat = 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop';
  const fakeSk = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
  const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz';
  const fakePriv = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBALeFakeKeyMaterial\n-----END RSA PRIVATE KEY-----';
  const fakeUrl = 'https://alice:supersecretpass@git.example.com/repo.git';

  const records = [
    {
      kind: 'message',
      uuid: 'm-sec',
      text: [
        `aws=${fakeAws}`,
        `ghp=${fakeGhp}`,
        `pat=${fakeGhPat}`,
        `sk=${fakeSk}`,
        `jwt=${fakeJwt}`,
        fakePriv,
        `url=${fakeUrl}`,
        'mac=/Users/alice/secret/file.ts',
        'win=C:\\Users\\bob\\secret\\file.ts',
      ].join('\n'),
      cwd: '/Users/alice/workspace',
    },
  ];

  const scan = scanSessionPrivacy(records, { homeDir: '/Users/alice' });
  assert.ok(scan.highRiskCount >= 6);
  assert.ok(scan.rulesTriggered.includes('aws_access_key'));
  assert.ok(scan.rulesTriggered.includes('github_token'));
  assert.ok(scan.rulesTriggered.includes('api_key_sk'));
  assert.ok(scan.rulesTriggered.includes('bearer_jwt'));
  assert.ok(scan.rulesTriggered.includes('private_key'));
  assert.ok(scan.rulesTriggered.includes('url_credentials'));
  assert.ok(scan.rulesTriggered.includes('local_home_path'));

  // Preview must never echo the full raw secret.
  const combinedPreview = scan.findings.map((f) => f.preview).join('\n');
  assert.doesNotMatch(combinedPreview, new RegExp(fakeAws));
  assert.doesNotMatch(combinedPreview, new RegExp(fakeGhp));
  assert.doesNotMatch(combinedPreview, new RegExp(fakeSk));
  assert.doesNotMatch(combinedPreview, /supersecretpass/);
  assert.doesNotMatch(combinedPreview, /MIIBOgIBAAJBALeFakeKeyMaterial/);

  const builtRedacted = buildSessionSnapshot({
    session: { id: 'sess-sec', source: 'claude' },
    messages: [{ uuid: 'm-sec', session_id: 'sess-sec', type: 'user', role: 'user', text: records[0].text, cwd: records[0].cwd, visibility: 'visible' }],
  }, { homeDir: '/Users/alice', redact: true });

  assert.equal(builtRedacted.snapshot.header.redaction.applied, true);
  assert.ok(builtRedacted.snapshot.header.redaction.redacted_count >= 8);
  assert.doesNotMatch(builtRedacted.jsonl, /AKIA1234567890ABCDEF/);
  assert.doesNotMatch(builtRedacted.jsonl, /ghp_1234567890/);
  assert.doesNotMatch(builtRedacted.jsonl, /supersecretpass/);
  assert.doesNotMatch(builtRedacted.jsonl, /\/Users\/alice/);
  assert.doesNotMatch(builtRedacted.jsonl, /C:\\\\Users\\\\bob/);
  assert.match(builtRedacted.jsonl, /\[REDACTED:aws_access_key\]/);
  assert.match(builtRedacted.jsonl, /~\/secret\/file\.ts/);
});

test('share privacy avoids Bearer English false positives and redacts JSON-escaped Windows home paths without breaking JSON', () => {
  const safeSentence = 'The Bearer of bad news and Bearer token arrived on time.';
  const realBearer = 'Authorization: Bearer tok_1234567890abcdef';
  const jsonWinInput = JSON.stringify({ path: 'C:\\Users\\bob\\repo', nested: 'C:\\Users\\bob' });

  const built = buildSessionSnapshot({
    session: { id: 'sess-p2', source: 'claude' },
    messages: [
      {
        uuid: 'm-english',
        session_id: 'sess-p2',
        type: 'user',
        role: 'user',
        timestamp: '2026-12-16T10:00:00.000Z',
        text: `${safeSentence}\n${realBearer}`,
        visibility: 'visible',
      },
    ],
    toolCalls: [
      {
        id: 'tc-win',
        message_uuid: 'm-english',
        session_id: 'sess-p2',
        name: 'Read',
        presentation: 'default',
        input_json: jsonWinInput,
      },
    ],
  }, { homeDir: 'C:\\Users\\bob', redact: true });

  const msgRec = built.snapshot.records.find((r) => r.kind === 'message');
  assert.ok(msgRec && typeof msgRec.text === 'string');
  assert.match(msgRec.text, /The Bearer of bad news and Bearer token arrived on time\./);
  assert.match(msgRec.text, /Authorization: \[REDACTED:bearer_jwt\]/);

  const tcRec = built.snapshot.records.find((r) => r.kind === 'tool_call');
  assert.ok(tcRec && typeof tcRec.input_json === 'string');
  assert.doesNotMatch(tcRec.input_json, /Users\\\\bob/);
  const parsedInput = JSON.parse(tcRec.input_json);
  assert.deepEqual(parsedInput, { path: '~\\repo', nested: '~' });
});

test('renderSessionSnapshotHtml neutralizes XSS payloads, preserves CJK/surrogate pairs, and embeds verifiable JSONL', () => {
  const xssPayload = [
    '<script>alert("xss1")</script>',
    '<img src="x" onerror="alert(2)">',
    '<iframe src="javascript:alert(3)"></iframe>',
    '</script><script>alert(4)</script>',
    '[click](javascript:alert(5))',
  ].join('\n');
  const longCjk = `${'你好世界🚀𠜎'.repeat(120)}`;

  const built = buildSessionSnapshot({
    session: {
      id: 'sess-html',
      title: 'XSS <script>alert(0)</script> & 中文标题 🚀',
      project: 'proj',
      source: 'codex',
    },
    messages: [
      {
        uuid: 'm-xss',
        session_id: 'sess-html',
        type: 'user',
        role: 'user',
        timestamp: '2026-12-16T10:00:00.000Z',
        text: xssPayload,
        content_type: 'text',
        visibility: 'visible',
      },
      {
        uuid: 'm-cjk',
        session_id: 'sess-html',
        type: 'assistant',
        role: 'assistant',
        timestamp: '2026-12-16T10:00:01.000Z',
        text: longCjk,
        content_type: 'text',
        visibility: 'visible',
      },
    ],
  });

  const html = renderSessionSnapshotHtml(built.snapshot, built.jsonl);
  const visibleHtml = html.split('<script type="application/x-obelisk-snapshot+jsonl"')[0];
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
  assert.doesNotMatch(visibleHtml, /<script>alert\(/);
  assert.doesNotMatch(visibleHtml, /<img src="x" onerror=/);
  assert.doesNotMatch(visibleHtml, /<iframe src=/);
  assert.match(visibleHtml, /&lt;script&gt;alert\(&quot;xss1&quot;\)&lt;\/script&gt;/);
  assert.match(visibleHtml, /<details class="collapsible/);
  assert.match(visibleHtml, /你好世界🚀𠜎/);
  // Ensure no lone UTF-16 surrogates in HTML output.
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(html), false);

  const embedded = extractEmbeddedSnapshotFromHtml(html);
  assert.ok(embedded);
  // Embedded JSONL parses and verifies even when original text contained </script>.
  const verified = parseAndVerifySessionSnapshotJsonl(embedded);
  assert.equal(verified.verified, true);
});

test('querySessionSnapshotInputFromDb reads session without mutating SQLite database', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  db.prepare(`
    INSERT INTO sessions (id, title, project, project_path, started_at, ended_at, git_branch, version, message_count, jsonl_path, source)
    VALUES ('s1', 'DB Session', 'demo', '/Users/test/demo', '2026-12-16T01:00:00Z', '2026-12-16T01:01:00Z', 'main', '1.0', 2, '/tmp/s1.jsonl', 'claude')
  `).run();
  db.prepare(`
    INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, visibility, source)
    VALUES ('u1', 's1', 'user', '2026-12-16T01:00:00Z', 'user', 'hi', 'text', 'visible', 'claude')
  `).run();
  db.prepare(`
    INSERT INTO messages (uuid, session_id, type, timestamp, role, text, content_type, visibility, source)
    VALUES ('u2', 's1', 'assistant', '2026-12-16T01:00:01Z', 'assistant', 'secret', 'text', 'hidden', 'claude')
  `).run();

  const input = querySessionSnapshotInputFromDb(db, 's1');
  assert.ok(input);
  assert.equal(input.messages?.length, 1);
  assert.equal(input.omittedCounts?.hidden_messages, 1);
  assert.equal(querySessionSnapshotInputFromDb(db, 'does-not-exist'), null);
  db.close();
});
