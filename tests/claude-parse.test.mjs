// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Phase 5b golden test: pins the claude adapter's parse() record stream.
// This is the binding-independent contract — no database is involved. If the
// per-line parse behavior drifts, this fails before persist ever runs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createClaudeProvider, parse } from '../packages/core/src/providers/claude.ts';
import { exactStatSync } from '../packages/core/src/providers/exact-stat.ts';
import { discoverJsonlFiles } from '../packages/core/src/parsing.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { assembleUsf, validateUsf } from '../packages/core/src/usf.ts';
import { persistUsf, projectUsfRecords } from '../packages/core/src/persist-usf.ts';
import { persist } from '../packages/core/src/persist.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createProviderIndexPlan, indexProviderPlanStrict, writeProviderIndexMarkers } from '../packages/core/src/provider-indexing.ts';
import { repairOrphanedSessionMetadata } from '../packages/core/src/index-finalize.ts';
import { healWorkflowParentLinks } from '../packages/core/src/indexer.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function writeFixture() {
  const dir = makeTempDir('obelisk-claude-parse-');
  const path = join(dir, 'sid-x.jsonl');
  const lines = [
    { type: 'ai-title', aiTitle: 'My Session' },
    { uuid: 'u1', type: 'user', timestamp: '2026-06-10T10:00:00Z', cwd: '/proj', gitBranch: 'main', message: { role: 'user', content: 'hi' } },
    { uuid: 'a1', type: 'assistant', timestamp: '2026-06-10T10:00:05Z', message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'tc1', name: 'Read', input: { file_path: '/f' } }], usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 } } },
    { type: 'system', subtype: 'turn_duration', parentUuid: 'a1', durationMs: 1234 },
    { uuid: 'u2', type: 'user', timestamp: '2026-06-10T10:00:10Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'file body', is_error: false }] } },
    { type: 'system', subtype: 'away_summary', uuid: 's1', timestamp: '2026-06-10T10:00:11Z', content: 'a summary' },
  ];
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

// Drain a generator, returning both the yielded values and its return value.
function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) { values.push(step.value); step = gen.next(); }
  return { values, ret: step.value };
}

test('claude parse() yields the expected record stream for a main session', () => {
  const path = writeFixture();
  const { values, ret } = drain(parse({ key: path, sessionId: 'sid-x', project: 'quiet-zero' }, null));

  const byKind = k => values.filter(r => r.kind === k);

  // Three user/assistant messages, correct order and fields.
  assert.deepEqual(byKind('message').map(m => m.uuid), ['u1', 'a1', 'u2']);
  assert.equal(byKind('message').find(m => m.uuid === 'a1').model, 'claude-opus');
  assert.deepEqual(
    (({ input_tokens, output_tokens }) => ({ input_tokens, output_tokens }))(
      byKind('message').find(m => m.uuid === 'a1'),
    ),
    { input_tokens: 60, output_tokens: 5 },
  );
  assert.equal(byKind('message').every(m => m.source === 'claude'), true);

  // Tool call + tool result extracted.
  assert.deepEqual(byKind('tool_call').map(t => ({ id: t.id, name: t.name })), [{ id: 'tc1', name: 'Read' }]);
  assert.deepEqual(byKind('tool_result').map(t => ({ id: t.tool_use_id, err: t.is_error })), [{ id: 'tc1', err: 0 }]);

  // turn_duration is an update op keyed on the assistant message.
  assert.deepEqual(byKind('message-turn-duration'), [{ kind: 'message-turn-duration', uuid: 'a1', turn_duration_ms: 1234 }]);

  // Away summary.
  assert.deepEqual(byKind('summary').map(s => s.id), ['s1']);

  // Exactly one session aggregate, reflecting THIS chunk.
  const sessions = byKind('session');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].title, 'My Session');
  assert.equal(sessions[0].message_count, 3);
  assert.equal(sessions[0].started_at, '2026-06-10T10:00:00.000Z');
  assert.equal(sessions[0].ended_at, '2026-06-10T10:00:10.000Z');
  assert.equal(sessions[0].git_branch, 'main');

  const detail = assembleSessionDetail(values);
  assert.deepEqual(detail.messages.map((message) => message.text), ['hi', 'ok']);
  assert.equal(detail.messages[1].tool_calls[0].result.content, 'file body');

  // Cursor encodes mtime:lines:signature (6 lines consumed).
  const stat = exactStatSync(path);
  assert.equal(ret, `${stat.mtimeMs}:6:${stat.size}:${stat.ctimeMs}:${stat.inoCursor}:${stat.devCursor}:${stat.birthtimeMs}`);
});

test('a captured human mid-turn message is visible, searchable, and keeps its attachment identity', () => {
  // Redacted allowlisted excerpt from Claude Code 2.1.304: prose, cwd, and tool
  // output are controlled; wire UUID relationships, timestamps, order, and
  // attachment shape are retained. The assistant is parented to a reminder,
  // while the interjection itself is parented to an ignored prompt_snapshot.
  const fixture = fileURLToPath(new URL('./fixtures/claude/mid-turn-interject-redacted.jsonl', import.meta.url));
  const root = makeTempDir('obelisk-claude-interject-');
  const projectDir = join(root, 'projects', '-redacted-project');
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, 'd2510000-0000-4000-8000-000000000001.jsonl');
  writeFileSync(path, readFileSync(fixture));
  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  const unit = units.find(candidate => candidate.sessionId === 'd2510000-0000-4000-8000-000000000001');
  assert.ok(unit);

  const first = drain(provider.parse(unit, null));
  const second = drain(provider.parse(unit, null));
  assert.deepEqual(second.values, first.values, 'replaying the same source preserves canonical identity');
  assertHarnessConformance(first.values);
  const interjection = first.values.find(record => record.kind === 'message'
    && record.uuid === `${unit.sessionId}:685dc2b5-a360-4708-856b-1cbed9776a97`);
  assert.ok(interjection);
  assert.deepEqual({
    type: interjection.type,
    role: interjection.role,
    parent_uuid: interjection.parent_uuid,
    timestamp: interjection.timestamp,
    text: interjection.text,
    content_type: interjection.content_type,
    is_meta: interjection.is_meta,
    harness_kind: interjection.harness_kind,
    visibility: interjection.visibility,
  }, {
    type: 'user', role: 'user',
    parent_uuid: 'e7dc6ebc-0798-4ea0-9219-f94c9658dc56',
    timestamp: '2026-11-26T00:17:44.259Z',
    text: 'Please keep the existing design and include a short migration note.',
    content_type: 'text', is_meta: 0, harness_kind: null, visibility: 'visible',
  });
  const sessionRecord = first.values.find(record => record.kind === 'session');
  assert.equal(sessionRecord.message_count, 4);
  assert.equal(sessionRecord.started_at, '2026-11-26T00:17:44.259Z');
  assert.equal(sessionRecord.ended_at, '2026-11-26T00:18:03.643Z');
  assert.equal(first.values.find(record => record.kind === 'message' && record.uuid === '3b7ad34e-fa0a-4b6d-a121-e004047ed6f4').parent_uuid,
    '7971a9af-4799-44f1-b1d0-424a2f19ba42', 'the following assistant keeps its actual reminder parent');

  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  persist(db, unit, provider.parse(unit, null));
  const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(unit.sessionId);
  const direct = assembleSessionDetail(first.values);
  const persisted = assembleSessionDetail({
    session,
    messages: db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(unit.sessionId),
    toolCalls: db.prepare('SELECT * FROM tool_calls WHERE session_id=?').all(unit.sessionId),
    toolResults: db.prepare('SELECT * FROM tool_results WHERE session_id=?').all(unit.sessionId),
    subagents: db.prepare('SELECT * FROM subagents WHERE session_id=?').all(unit.sessionId),
    workflows: db.prepare('SELECT * FROM workflows WHERE session_id=?').all(unit.sessionId),
    summaries: db.prepare('SELECT * FROM summaries WHERE session_id=?').all(unit.sessionId),
  });
  assert.deepEqual(persisted, direct, 'canonical session detail is unchanged by SQLite persistence');
  const assembledInterjectionIndex = direct.messages.findIndex(message => message.uuid === interjection.uuid);
  const followingAssistantIndex = direct.messages.findIndex(message => message.uuid === '3b7ad34e-fa0a-4b6d-a121-e004047ed6f4');
  assert.notEqual(assembledInterjectionIndex, -1, 'the assembled detail contains the interjection');
  assert.notEqual(followingAssistantIndex, -1, 'the assembled detail contains the following assistant');
  assert.ok(assembledInterjectionIndex < followingAssistantIndex,
  'the interjection appears before the following assistant in assembled detail');
  assert.deepEqual(db.prepare('SELECT uuid FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(unit.sessionId).map(row => row.uuid).slice(0, 3), [
    interjection.uuid,
    '2be89809-847b-408c-a28a-67f4c49f24e2',
    '3b7ad34e-fa0a-4b6d-a121-e004047ed6f4',
  ], 'the interjection is timestamped before the later tool result and assistant rows');
  assert.equal(direct.messages.filter(message => message.text === interjection.text).length, 1,
    'the request snapshot does not duplicate the attachment message');
  assert.equal(first.values.filter(record => record.kind === 'message' && record.harness_kind === 'notification').length, 1,
    'the existing captured task-notification user remains one notification message');
  assert.ok(first.values.some(record => record.kind === 'message'
    && record.text?.includes('<task-notification>')));
  assert.equal(first.values.filter(record => record.kind === 'message' && record.text === interjection.text).length, 1,
    'the api-request-blob copy does not become a duplicate transcript message');

  const api = createQueryApi(db, { providerRegistry: createProviderRegistry([provider]) });
  assert.ok(api.messages({ sessionId: unit.sessionId }).messages.some(message => message.uuid === interjection.uuid));
  assert.ok(api.search('migration note', { sessionId: unit.sessionId }).some(hit => hit.message.uuid === interjection.uuid));
  assert.equal(api.context(interjection.uuid).message.text, interjection.text);
  assert.equal(JSON.parse(api.raw(interjection.uuid).text).attachment.prompt, interjection.text);
  const raw = provider.raw({
    source: 'claude', messageUuid: interjection.uuid, session,
    agentId: null, subagent: null, workflowAgent: null,
  });
  assert.equal(JSON.parse(raw.text).attachment.prompt, interjection.text);
  assert.equal(raw.messageText, interjection.text);
  db.close();
});

test('only valid human queued commands become messages, without text deduplication or harness inference', () => {
  const path = join(makeTempDir('obelisk-claude-interject-gates-'), 'sid.jsonl');
  const prompt = '<system-reminder>retain this human instruction</system-reminder>';
  const attachment = (uuid, extra = {}) => ({
    type: 'attachment', uuid, parentUuid: null, timestamp: '2026-06-10T10:00:00Z',
    attachment: { type: 'queued_command', prompt, origin: { kind: 'human' }, humanTurn: true },
    ...extra,
  });
  writeFileSync(path, [
    attachment('d2510000-0000-4000-8000-000000000001'),
    attachment('d2510000-0000-4000-8000-000000000002'),
    attachment('d2510000-0000-4000-8000-000000000003', { attachment: { type: 'queued_command', prompt, origin: { kind: 'task-notification' }, humanTurn: true } }),
    attachment('d2510000-0000-4000-8000-000000000004', { attachment: { type: 'queued_command', prompt, origin: { kind: 'human' }, humanTurn: false } }),
    attachment('not-a-wire-uuid'),
    attachment('d2510000-0000-4000-8000-000000000005', { attachment: { type: 'queued_command', prompt: '   ', origin: { kind: 'human' }, humanTurn: true } }),
    attachment('d2510000-0000-4000-8000-000000000006', { attachment: { type: 'queued_command', prompt, origin: { kind: 'human' }, humanTurn: true, isMeta: true } }),
    attachment('d2510000-0000-4000-8000-000000000007', { attachment: { type: 'queued_command', prompt, origin: { kind: 'human' }, commandMode: 'shell' } }),
    attachment('d2510000-0000-4000-8000-000000000008', { attachment: {
      type: 'queued_command', prompt: [null, { type: 'text', text: 'safe array text' },
        { type: 'image', source: { type: 'base64', data: 'do not index' } }],
      origin: { kind: 'human' }, commandMode: 'prompt',
    } }),
    attachment('d2510000-0000-4000-8000-000000000009', { attachment: {
      type: 'queued_command', prompt: [{ type: 'image', source: { type: 'base64', data: 'do not index' } }],
      origin: { kind: 'human' }, commandMode: 'prompt',
    } }),
    { type: 'queue-operation', operation: 'enqueue', content: prompt },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');

  const { values } = drain(parse({ key: path, sessionId: 'sid-gates' }, null));
  const messages = values.filter(record => record.kind === 'message');
  assert.deepEqual(messages.map(message => message.uuid), [
    'sid-gates:d2510000-0000-4000-8000-000000000001',
    'sid-gates:d2510000-0000-4000-8000-000000000002',
    'sid-gates:d2510000-0000-4000-8000-000000000008',
    'sid-gates:d2510000-0000-4000-8000-000000000009',
  ]);
  assert.deepEqual(messages.map(message => message.text), [prompt, prompt, 'safe array text', null]);
  assert.ok(messages.every(message => message.role === 'user' && message.is_meta === 0
    && message.visibility === 'visible' && message.harness_kind === null));
  assert.equal(messages.at(-1).content_type, 'unknown', 'image-only human prompts remain countable messages');
  assert.equal(values.find(record => record.kind === 'session').message_count, 4);

  const subagent = drain(parse({ key: path, sessionId: 'sid-gates', isSubagent: true, agentId: 'agent-1' }, null));
  assert.equal(subagent.values.filter(record => record.kind === 'message').length, 0);
});

test('captured text-image and humanTurn-omitted prompts use ordinary text extraction without indexing image data', () => {
  const root = makeTempDir('obelisk-claude-interject-content-');
  const provider = createClaudeProvider({ rootDir: root });
  const captures = [
    {
      fixture: 'mid-turn-interject-image-redacted.jsonl',
      sessionId: 'd2510000-0000-4000-8000-000000000010',
      wireUuid: 'bdbdd6cf-f72b-4b31-86f1-abae65f4199d',
      text: 'Review this geometry image during the running command.',
      contentType: 'unknown',
    },
    {
      fixture: 'mid-turn-interject-no-human-turn-redacted.jsonl',
      sessionId: 'd2510000-0000-4000-8000-000000000011',
      wireUuid: '5f0ed9e9-854c-4f49-9bb8-b6ea5e7757c9',
      text: 'flagoffinterject251',
      contentType: 'text',
    },
  ];

  for (const capture of captures) {
    const projectDir = join(root, 'projects', '-redacted-content');
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, `${capture.sessionId}.jsonl`);
    writeFileSync(path, readFileSync(new URL(`./fixtures/claude/${capture.fixture}`, import.meta.url)));
    const unit = provider.discover({ lastCursor: () => null }).find(candidate => candidate.sessionId === capture.sessionId);
    assert.ok(unit);
    const { values } = drain(provider.parse(unit, null));
    const message = values.find(record => record.kind === 'message');
    assert.ok(message);
    assert.equal(message.uuid, `${capture.sessionId}:${capture.wireUuid}`);
    assert.equal(message.text, capture.text);
    assert.equal(message.content_type, capture.contentType);
    assert.equal(message.is_meta, 0);
    assert.equal(message.harness_kind, null);
    assert.equal(values.find(record => record.kind === 'session').message_count, 1);
    assert.equal(values.some(record => record.kind === 'message' && record.text?.includes('[redacted image bytes]')), false);
    const raw = provider.raw({
      source: 'claude', messageUuid: message.uuid,
      session: { id: unit.sessionId, jsonl_path: path }, agentId: null,
      subagent: null, workflowAgent: null,
    });
    assert.equal(raw.messageText, capture.text);
  }
});

test('root-tagged Claude queued attachments keep their local key and resolve Raw after alias prefix changes', () => {
  const sessionId = 'd2510000-0000-4000-8000-000000000010';
  const wireUuid = 'bdbdd6cf-f72b-4b31-86f1-abae65f4199d';
  const root = makeTempDir('obelisk-claude-tagged-attachment-');
  const path = join(root, 'projects', '-redacted-content', `${sessionId}.jsonl`);
  mkdirSync(join(root, 'projects', '-redacted-content'), { recursive: true });
  writeFileSync(path, readFileSync(new URL('./fixtures/claude/mid-turn-interject-image-redacted.jsonl', import.meta.url)));
  const provider = createClaudeProvider({ rootDir: root });
  const discovered = provider.discover({ lastCursor: () => null }).find(unit => unit.sessionId === sessionId);
  assert.ok(discovered);
  const taggedId = `profile-root:${sessionId}`;
  const unit = { ...discovered, sessionId: taggedId };
  const parsed = drain(provider.parse(unit, null));
  const attachment = parsed.values.find(record => record.kind === 'message');
  assert.ok(attachment);
  assert.equal(attachment.uuid, `${taggedId}:${sessionId}:${wireUuid}`);
  const raw = provider.raw({
    source: 'claude', messageUuid: attachment.uuid,
    session: { id: taggedId, jsonl_path: path }, agentId: null,
    subagent: null, workflowAgent: null,
  });
  assert.ok(raw);
  assert.equal(JSON.parse(raw.text).uuid, wireUuid);
  assert.equal(raw.messageText, 'Review this geometry image during the running command.');
});

test('an appended child record keeps the queued attachment parent scope across cursor resume', () => {
  const path = join(makeTempDir('obelisk-claude-interject-append-'), 'sid-append.jsonl');
  const wireUuid = 'd2510000-0000-4000-8000-000000000010';
  const prompt = {
    type: 'attachment', uuid: wireUuid, parentUuid: null, timestamp: '2026-06-10T10:00:00Z',
    attachment: { type: 'queued_command', prompt: 'resume safely', origin: { kind: 'human' } },
  };
  writeFileSync(path, `${JSON.stringify(prompt)}\n`);
  const provider = createClaudeProvider();
  const initial = drain(provider.parse({ key: path, sessionId: 'sid-append' }, null));
  assert.equal(initial.values.find(record => record.kind === 'message').uuid,
    `sid-append:${wireUuid}`);
  appendFileSync(path, `${JSON.stringify({
    type: 'assistant', uuid: 'd2510000-0000-4000-8000-000000000011', parentUuid: wireUuid,
    timestamp: '2026-06-10T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'continued' }] },
  })}\n`);
  const delta = drain(provider.parse({ key: path, sessionId: 'sid-append' }, initial.ret));
  const child = delta.values.find(record => record.kind === 'message');
  assert.equal(child.uuid, 'd2510000-0000-4000-8000-000000000011', 'ordinary message identity remains unchanged');
  assert.equal(child.parent_uuid, `sid-append:${wireUuid}`);
  assert.equal(delta.values.find(record => record.kind === 'session').message_count, 1);
});

test('forked sessions scope shared attachment UUIDs and preserve raw lookup and detail parity', () => {
  const root = makeTempDir('obelisk-claude-interject-fork-');
  const projectDir = join(root, 'projects', '-redacted-fork');
  mkdirSync(projectDir, { recursive: true });
  const fixture = readFileSync(new URL('./fixtures/claude/mid-turn-interject-fork-redacted.jsonl', import.meta.url));
  const sessionIds = [
    'ec2e416d-0dd9-4852-b7de-f564ed92a5e8',
    'fe9dd08a-5499-4902-995b-7d3938b05315',
  ];
  for (const sessionId of sessionIds) writeFileSync(join(projectDir, `${sessionId}.jsonl`), fixture);

  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null }).filter(unit => sessionIds.includes(unit.sessionId));
  assert.equal(units.length, 2);
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  for (const unit of units) persist(db, unit, provider.parse(unit, null));

  const api = createQueryApi(db, { providerRegistry: createProviderRegistry([provider]) });
  const canonicalUuids = sessionIds.map(sessionId => `${sessionId}:041419b3-b696-41f8-b31c-ecd063383719`);
  assert.notEqual(canonicalUuids[0], canonicalUuids[1]);
  for (const unit of units) {
    const uuid = canonicalUuids[sessionIds.indexOf(unit.sessionId)];
    const detail = assembleSessionDetail([...provider.parse(unit, null)]);
    const stored = db.prepare('SELECT * FROM messages WHERE uuid=?').get(uuid);
    assert.ok(stored);
    assert.equal(stored.session_id, unit.sessionId);
    assert.equal(stored.uuid, uuid);
    const raw = api.raw(uuid);
    assert.equal(JSON.parse(raw.text).uuid, '041419b3-b696-41f8-b31c-ecd063383719', 'Raw retains the original wire identity');
    assert.equal(JSON.parse(raw.text).attachment.prompt, 'nocutleftnocutright');
    const adapterRaw = provider.raw({
      source: 'claude', messageUuid: uuid,
      session: db.prepare('SELECT * FROM sessions WHERE id=?').get(unit.sessionId), agentId: null,
      subagent: null, workflowAgent: null,
    });
    assert.equal(adapterRaw.messageText, 'nocutleftnocutright');
    assert.ok(api.messages({ sessionId: unit.sessionId }).messages.some(message => message.uuid === uuid));
    const persistedDetail = assembleSessionDetail({
      session: db.prepare('SELECT * FROM sessions WHERE id=?').get(unit.sessionId),
      messages: db.prepare('SELECT * FROM messages WHERE session_id=? ORDER BY timestamp, uuid').all(unit.sessionId),
      toolCalls: [], toolResults: [], subagents: [], workflows: [], summaries: [],
    });
    assert.deepEqual(persistedDetail, detail);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE text=?').get('nocutleftnocutright').count, 2);
  db.close();
});

test('an unchanged v7 Claude index replays attachments and converges on the v8 marker', () => {
  const fixture = fileURLToPath(new URL('./fixtures/claude/mid-turn-interject-redacted.jsonl', import.meta.url));
  const root = makeTempDir('obelisk-claude-v7-replay-');
  const projectDir = join(root, 'projects', '-redacted-project');
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, 'd2510000-0000-4000-8000-000000000001.jsonl');
  writeFileSync(path, readFileSync(fixture));
  const provider = createClaudeProvider({ rootDir: root });
  const registry = createProviderRegistry([provider]);
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  try {
    const units = provider.discover({ lastCursor: () => null });
    const unit = units.find(candidate => candidate.sessionId === 'd2510000-0000-4000-8000-000000000001');
    assert.ok(unit);
    const parsed = drain(provider.parse(unit, null));
    const oldRecords = parsed.values
      .filter(record => !(record.kind === 'message'
        && record.uuid === `${unit.sessionId}:685dc2b5-a360-4708-856b-1cbed9776a97`))
      .map(record => record.kind === 'session' ? { ...record, message_count: record.message_count - 1 } : record);
    function* oldParse() { yield* oldRecords; return parsed.ret; }
    persist(db, unit, oldParse());
    db.prepare('INSERT INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 1, 0, ?)')
      .run('__claude_canonical_transcript_v7__', '1:0');

    const plan = createProviderIndexPlan(db, registry);
    assert.ok(plan.items.length > 0, 'the v8 marker absence schedules unchanged transcript paths');
    const result = indexProviderPlanStrict({ db, plan });
    writeProviderIndexMarkers(db, plan, result);

    assert.equal(db.prepare('SELECT text FROM messages WHERE uuid=?')
      .get(`${unit.sessionId}:685dc2b5-a360-4708-856b-1cbed9776a97`).text,
      'Please keep the existing design and include a short migration note.');
    assert.equal(db.prepare('SELECT message_count FROM sessions WHERE id=?').get(unit.sessionId).message_count, 4);
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path=?').get('__claude_canonical_transcript_v7__'),
      'the historical identity marker remains available to the root resolver');
    assert.ok(db.prepare('SELECT 1 FROM index_state WHERE jsonl_path=?').get(provider.indexVersionMarker));
    assert.equal(createProviderIndexPlan(db, registry).items.length, 0, 'the next refresh does not replay again');
  } finally { db.close(); }
});

test('claude parse() emits no session record for a subagent transcript', () => {
  const path = writeFixture();
  const { values } = drain(parse({ key: path, sessionId: 'sid-x', isSubagent: true, agentId: 'agent-7' }, null));

  assert.equal(values.filter(r => r.kind === 'session').length, 0);
  // Subagent messages carry the unit's agent id.
  assert.equal(values.filter(r => r.kind === 'message').every(m => m.agent_id === 'agent-7'), true);
});

test('claude parse() normalizes zone-carrying timestamps and keeps zone-less ones verbatim', () => {
  const dir = makeTempDir('obelisk-claude-ts-');
  const path = join(dir, 'sid-ts.jsonl');
  const lines = [
    { uuid: 'o1', type: 'user', timestamp: '2026-06-10T18:00:04+08:00', message: { role: 'user', content: 'offset' } },
    { uuid: 'n1', type: 'assistant', timestamp: '2026-06-10T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'no millis' }] } },
    { uuid: 'm1', type: 'assistant', timestamp: '2026-06-10T10:00:06.123456Z', message: { role: 'assistant', content: [{ type: 'text', text: 'micros' }] } },
    { uuid: 'z1', type: 'user', timestamp: '2026-06-10T10:00:07', message: { role: 'user', content: 'zone-less' } },
    { uuid: 'x1', type: 'user', message: { role: 'user', content: 'no timestamp' } },
  ];
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const { values } = drain(parse({ key: path, sessionId: 'sid-ts', project: 'quiet-zero' }, null));
  const messages = values.filter(r => r.kind === 'message');

  // Zone-carrying values are stored in canonical .sssZ form — the shape whose
  // text order is chronological — whatever offset or precision the provider
  // wrote. A zone-less value has no unambiguous UTC reading (JS would assume
  // local time, SQLite UTC), so it is stored verbatim instead of being
  // silently shifted; a missing value stays null.
  assert.deepEqual(messages.map(m => [m.uuid, m.timestamp]), [
    ['o1', '2026-06-10T10:00:04.000Z'],
    ['n1', '2026-06-10T10:00:05.000Z'],
    ['m1', '2026-06-10T10:00:06.123Z'],
    ['z1', '2026-06-10T10:00:07'],
    ['x1', null],
  ]);

  const session = values.find(r => r.kind === 'session');
  assert.equal(session.started_at, '2026-06-10T10:00:04.000Z');
  assert.equal(session.ended_at, '2026-06-10T10:00:07');
});

test('claude parse() resumes from a cursor, skipping already-indexed lines', () => {
  const path = writeFixture();
  // Cursor with 6 lines already processed → nothing new to parse.
  const { values } = drain(parse({ key: path, sessionId: 'sid-x', project: 'quiet-zero' }, '0:6'));
  // Only the (empty-chunk) session record, with message_count 0.
  assert.deepEqual(values.filter(r => r.kind !== 'session'), []);
  assert.equal(values.find(r => r.kind === 'session').message_count, 0);
  assert.equal(values.find(r => r.kind === 'session').title, 'My Session');
});

test('claude parse() prefers the latest custom title over AI and history titles', () => {
  const dir = makeTempDir('obelisk-claude-custom-title-');
  const path = join(dir, 'sid-title.jsonl');
  const lines = [
    { type: 'ai-title', aiTitle: 'Initial AI title', sessionId: 'sid-title' },
    { type: 'custom-title', customTitle: 'Earlier app title', sessionId: 'sid-title' },
    { type: 'ai-title', aiTitle: 'Later AI title', sessionId: 'sid-title' },
    { type: 'custom-title', customTitle: 'Current app title', sessionId: 'sid-title' },
    { type: 'custom-title', customTitle: 'Current app title', sessionId: 'sid-title' },
    {
      uuid: 'u-title', type: 'user', timestamp: '2026-06-10T10:00:00Z',
      message: { role: 'user', content: 'title precedence' },
    },
  ];
  writeFileSync(path, `${lines.map(line => JSON.stringify(line)).join('\n')}\n`);

  const unit = {
    key: path,
    sessionId: 'sid-title',
    project: 'quiet-zero',
    meta: { historyTitle: 'History title' },
  };
  const full = drain(parse(unit, null));
  assert.equal(full.values.find(record => record.kind === 'session').title, 'Current app title');

  const incremental = drain(parse(unit, full.ret));
  assert.equal(incremental.values.find(record => record.kind === 'session').title, 'Current app title');
  assert.equal(incremental.values.find(record => record.kind === 'session').message_count, 0);
});

test('claude parse() reads the title from a real Claude Code custom-title transcript', () => {
  // tests/fixtures/claude/custom-title-session.jsonl is a real 2.1.260 capture
  // (see the README next to it). Its `custom-title` and `agent-name` records
  // sit at the head of the file — inside the cursor-skipped region on resume.
  const fixture = fileURLToPath(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url));
  const unit = {
    key: fixture,
    sessionId: 'e3d532d5-1980-4b10-92dc-34bd2af2ea8f',
    project: 'fixture',
  };
  const full = drain(parse(unit, null));
  assertHarnessConformance(full.values);
  const session = full.values.find(record => record.kind === 'session');
  // The real `custom-title` record wins; the `agent-name` alias line is ignored.
  assert.equal(session.title, 'obelisk fixture capture');
  assert.equal(session.message_count, 1);

  const incremental = drain(parse(unit, full.ret));
  const resumed = incremental.values.find(record => record.kind === 'session');
  assert.equal(resumed.title, 'obelisk fixture capture');
  assert.equal(resumed.message_count, 0);
});

test('claude provider emits workflow artifacts with an explicit canonical tool edge', () => {
  const root = makeTempDir('obelisk-claude-workflow-');
  const projectDir = join(root, 'projects', '-proj');
  const workflowDir = join(projectDir, 'sid-workflow', 'workflows');
  const workflowAgentDir = join(projectDir, 'sid-workflow', 'subagents', 'workflows', 'run-workflow');
  mkdirSync(workflowDir, { recursive: true });
  mkdirSync(workflowAgentDir, { recursive: true });
  writeFileSync(join(projectDir, 'sid-workflow.jsonl'), [
    {
      uuid: 'assistant-workflow', type: 'assistant', timestamp: '2026-06-10T10:00:00Z',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'workflow-tool', name: 'Workflow', input: {} }] },
    },
    {
      uuid: 'workflow-result', type: 'user', timestamp: '2026-06-10T10:00:01Z',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'workflow-tool', content: 'run-workflow complete' }] },
    },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  writeFileSync(join(workflowDir, 'run-workflow.json'), JSON.stringify({
    runId: 'run-workflow',
    workflowName: 'Review',
    status: 'complete',
    workflowProgress: [{ type: 'workflow_agent', agentId: '7', phaseTitle: 'review', label: 'Reviewer' }],
  }));
  writeFileSync(join(workflowAgentDir, 'agent-7.jsonl'), `${JSON.stringify({
    uuid: 'workflow-agent-message', type: 'user', timestamp: '2026-06-10T10:00:00Z',
    message: { role: 'user', content: 'review it' },
  })}\n`);
  writeFileSync(join(workflowAgentDir, 'agent-7.meta.json'), JSON.stringify({
    agentType: 'reviewer', description: 'Review the implementation',
  }));
  writeFileSync(join(root, 'history.jsonl'), `${JSON.stringify({
    sessionId: 'sid-workflow', title: 'History-owned title',
  })}\n`);
  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  const records = units.flatMap(unit => drain(provider.parse(unit, null)).values);

  const workflow = records.find(record => record.kind === 'workflow');
  assert.equal(workflow.parent_tool_use_id, 'workflow-tool');
  const detail = assembleSessionDetail(records);
  assert.equal(detail.session.title, 'History-owned title');
  assert.equal(detail.messages[0].tool_calls[0].workflow.run_id, 'run-workflow');
  assert.equal(detail.workflows[0].agents[0].label, 'Reviewer');
  assert.equal(detail.workflows[0].agents.length, 1);

  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  const cursors = new Map();
  for (const unit of units) cursors.set(unit.key, persist(db, unit, provider.parse(unit, null)));
  const workflows = db.prepare('SELECT * FROM workflows').all();
  for (const row of workflows) row.agents = db.prepare('SELECT * FROM workflow_agents WHERE run_id=?').all(row.run_id);
  const persistedDetail = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions').get(),
    messages: db.prepare('SELECT * FROM messages ORDER BY timestamp, uuid').all(),
    toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
    toolResults: db.prepare('SELECT * FROM tool_results').all(),
    subagents: db.prepare('SELECT * FROM subagents').all(),
    workflows,
    summaries: db.prepare('SELECT * FROM summaries').all(),
  });
  assert.deepEqual(persistedDetail, detail);

  // Reuse the same established workflow fixture across the main→orphan
  // ownership transition and subsequent child-only updates.
  const context = { lastCursor: key => cursors.get(key) ?? null, previousCursor: key => cursors.get(key) ?? null };
  const mainPath = join(projectDir, 'sid-workflow.jsonl');
  unlinkSync(mainPath);
  const orphan = provider.discover({ ...context, changedPaths: [mainPath] });
  assert.equal(orphan.length, 1);
  for (const unit of orphan) cursors.set(unit.key, persist(db, unit, provider.parse(unit, context.lastCursor(unit.key))));
  repairOrphanedSessionMetadata(db);
  healWorkflowParentLinks(db);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n, 3, 'missing main transcript retains its two cached messages');
  const orphanWorkflows = db.prepare('SELECT * FROM workflows').all();
  for (const row of orphanWorkflows) row.agents = db.prepare('SELECT * FROM workflow_agents WHERE run_id=?').all(row.run_id);
  assert.deepEqual(assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions').get(),
    messages: db.prepare('SELECT * FROM messages').all(),
    toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
    toolResults: db.prepare('SELECT * FROM tool_results').all(),
    subagents: db.prepare('SELECT * FROM subagents').all(),
    workflows: orphanWorkflows,
  }), { ...detail, session: { ...detail.session, message_count: 3 } });
  assert.equal(db.prepare('SELECT message_count FROM sessions').get().message_count, 3, 'count includes cached main and surviving child history');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflows').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflow_agents').get().n, 1);

  const childPath = join(workflowAgentDir, 'agent-7.jsonl');
  const child = JSON.parse(readFileSync(childPath, 'utf8'));
  child.message.content = 'updated review';
  writeFileSync(childPath, JSON.stringify(child) + '\n');
  const changed = provider.discover({ ...context, changedPaths: [childPath] });
  for (const unit of changed) cursors.set(unit.key, persist(db, unit, provider.parse(unit, context.lastCursor(unit.key))));
  repairOrphanedSessionMetadata(db);
  healWorkflowParentLinks(db);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n, 3);
  assert.equal(db.prepare('SELECT message_count FROM sessions').get().message_count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflows').get().n, 1, 'child-only family update retains unchanged workflow ownership');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflow_agents').get().n, 1);

  const metaPath = join(workflowAgentDir, 'agent-7.meta.json');
  const stableMeta = readFileSync(metaPath);
  writeFileSync(metaPath, '{"agentType":');
  const damaged = provider.discover({ ...context, changedPaths: [metaPath] });
  db.exec('BEGIN');
  assert.throws(() => persist(db, damaged[0], provider.parse(damaged[0], context.lastCursor(damaged[0].key))), /metadata is incomplete/);
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflow_agents').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflows').get().n, 1);
  writeFileSync(metaPath, stableMeta);
  db.close();
});

test('claude links repeated workflow names by unique run id', () => {
  const root = makeTempDir('obelisk-claude-workflow-link-');
  const projectDir = join(root, 'projects', '-proj');
  const workflowDir = join(projectDir, 'sid-workflow', 'workflows');
  mkdirSync(workflowDir, { recursive: true });
  writeFileSync(join(projectDir, 'sid-workflow.jsonl'), [
    {
      uuid: 'assistant-old', type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'old-call', name: 'Workflow', input: {} }] },
    },
    {
      uuid: 'old-result', type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old-call', content: 'Run ID: old-run\nSummary: same-name' }] },
    },
    {
      uuid: 'assistant-new', type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'new-call', name: 'Workflow', input: {} }] },
    },
    {
      uuid: 'new-result', type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'new-call', content: 'Run ID: new-run\nSummary: same-name' }] },
    },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  for (const runId of ['old-run', 'new-run']) {
    writeFileSync(join(workflowDir, `${runId}.json`), JSON.stringify({
      runId, workflowName: 'same-name', status: 'completed', workflowProgress: [],
    }));
  }

  const provider = createClaudeProvider({ rootDir: root });
  const workflowUnits = provider.discover({ lastCursor: () => null })
    .filter(unit => unit.meta?.kind === 'workflow');
  assert.equal(workflowUnits.length, 2);

  // Both runs share the workflow name, so name-based matching would attach the
  // newer run to the older call; each run must link by its unique run id.
  const parentByRun = new Map();
  for (const unit of workflowUnits) {
    const records = drain(provider.parse(unit, null)).values;
    const workflow = records.find(record => record.kind === 'workflow');
    parentByRun.set(workflow.run_id, workflow.parent_tool_use_id);
  }
  assert.equal(parentByRun.get('old-run'), 'old-call');
  assert.equal(parentByRun.get('new-run'), 'new-call');
});


// ---- torn-tail cursor safety (#102) ----
// A build can land while the writer is mid-line. readLines reports the
// unterminated EOF tail with terminated=false; the Claude cursor must not
// count a tail that failed to parse, or the completed line is never re-read.

function writeTornFixture() {
  const dir = makeTempDir('obelisk-claude-torn-');
  const path = join(dir, 'sid-torn.jsonl');
  const head = [
    JSON.stringify({ uuid: 'u1', type: 'user', timestamp: '2026-06-10T10:00:00Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ uuid: 'a1', type: 'assistant', timestamp: '2026-06-10T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ];
  return { path, head };
}

const COMPLETED_TAIL = JSON.stringify({
  uuid: 'u2', type: 'user', timestamp: '2026-06-10T10:00:10Z', message: { role: 'user', content: 'done' },
});

test('a torn unterminated tail line does not advance the Claude cursor', () => {
  const { path, head } = writeTornFixture();
  writeFileSync(path, `${head.join('\n')}\n{"uuid":"u2","type":"user","mes`);
  const { ret } = drain(parse({ key: path, sessionId: 'sid-torn' }, null));
  assert.equal(ret.split(':')[1], '2', 'the unparseable unterminated tail is not counted');
});

test('a completed tail line is indexed exactly once after a torn parse', () => {
  const { path, head } = writeTornFixture();
  writeFileSync(path, `${head.join('\n')}\n{"uuid":"u2","type":"user","mes`);
  const torn = drain(parse({ key: path, sessionId: 'sid-torn' }, null));

  // The writer finishes the line (a later build sees it complete).
  writeFileSync(path, `${head.join('\n')}\n${COMPLETED_TAIL}\n`);
  const healed = drain(parse({ key: path, sessionId: 'sid-torn' }, torn.ret));

  const u2 = healed.values.filter((r) => r.kind === 'message' && r.uuid === 'u2');
  assert.equal(u2.length, 1, 'the completed line is indexed exactly once');
  assert.equal(healed.ret.split(':')[1], '3', 'the cursor now covers the completed line');
});

test('a newline-terminated malformed line advances the Claude cursor', () => {
  const { path, head } = writeTornFixture();
  writeFileSync(path, `${head.join('\n')}\nnot-json-at-all\n`);
  const { ret } = drain(parse({ key: path, sessionId: 'sid-torn' }, null));
  assert.equal(ret.split(':')[1], '3', 'terminated garbage keeps the legacy count');
});

test('a legal unterminated final JSON line advances the Claude cursor', () => {
  const { path, head } = writeTornFixture();
  writeFileSync(path, `${head.join('\n')}\n${COMPLETED_TAIL}`);
  const { ret } = drain(parse({ key: path, sessionId: 'sid-torn' }, null));
  assert.equal(ret.split(':')[1], '3', 'a parseable unterminated final line is counted');
});


// ---- cursor signature: same-millisecond recovery through discover ----
// The production self-heal path is discover → parse, not parse alone: after a
// torn parse, the completed tail must be reselected even when the file's
// mtime did not move (same-millisecond append, coarse or network filesystems).

test('a same-mtime tail completion is rediscovered through the cursor signature', () => {
  const root = makeTempDir('obelisk-claude-signature-');
  const projectDir = join(root, 'projects', '-proj');
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, 'sid-torn.jsonl');
  const head = [
    JSON.stringify({ uuid: 'u1', type: 'user', timestamp: '2026-06-10T10:00:00Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ uuid: 'a1', type: 'assistant', timestamp: '2026-06-10T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ];
  writeFileSync(path, `${head.join('\n')}\n{"uuid":"u2","type":"user","mes`);
  const provider = createClaudeProvider({ rootDir: root });

  // First production cycle: discover → parse the torn file.
  let units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 1);
  const tornCursor = drain(provider.parse(units[0], null)).ret;
  assert.equal(tornCursor.split(':')[1], '2', 'the torn tail is not counted');

  // The writer completes the line with the mtime pinned to the parse-time
  // value — an mtime-only gate would never reselect this file.
  writeFileSync(path, `${head.join('\n')}\n${COMPLETED_TAIL}\n`);
  const pinnedMtime = new Date(Number(tornCursor.split(':')[0]));
  utimesSync(path, pinnedMtime, pinnedMtime);

  // The signature (size/ctime moved) reselects it anyway, and the completed
  // line is indexed exactly once through the full discover → parse cycle.
  units = provider.discover({ lastCursor: () => tornCursor });
  assert.equal(units.length, 1, 'a same-mtime completion is rediscovered');
  const healed = drain(provider.parse(units[0], tornCursor));
  assert.equal(
    healed.values.filter((r) => r.kind === 'message' && r.uuid === 'u2').length,
    1,
    'the completed line is indexed exactly once',
  );
});

test('a legacy two-part cursor keeps the mtime-only gate until it upgrades', () => {
  const root = makeTempDir('obelisk-claude-legacy-cursor-');
  const projectDir = join(root, 'projects', '-proj');
  mkdirSync(projectDir, { recursive: true });
  const path = join(projectDir, 'sid-legacy.jsonl');
  writeFileSync(path, [
    JSON.stringify({ uuid: 'u1', type: 'user', timestamp: '2026-06-10T10:00:00Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ uuid: 'a1', type: 'assistant', timestamp: '2026-06-10T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n') + '\n');
  const provider = createClaudeProvider({ rootDir: root });
  const mtime = statSync(path).mtimeMs;

  assert.equal(
    provider.discover({ lastCursor: () => `${mtime}:2` }).length,
    0,
    'a legacy cursor at the current mtime is not reselected',
  );
  assert.equal(
    provider.discover({ lastCursor: () => `${mtime - 1000}:2` }).length,
    1,
    'a legacy cursor behind the current mtime is reselected',
  );
});

test('discovery finds subagent and workflow transcripts under session directories and directory symlinks', () => {
  const root = makeTempDir('obelisk-claude-discover-');
  const project = join(root, 'projects', 'proj');
  const outside = join(root, 'elsewhere');
  mkdirSync(join(project, 's1', 'subagents', 'workflows', 'run1'), { recursive: true });
  mkdirSync(join(outside, 'subagents'), { recursive: true });
  writeFileSync(join(project, 's1.jsonl'), '');
  writeFileSync(join(project, 'notes.txt'), '');
  writeFileSync(join(project, 's1', 'subagents', 'a1.jsonl'), '');
  writeFileSync(join(project, 's1', 'subagents', 'workflows', 'run1', 'w1.jsonl'), '');
  writeFileSync(join(outside, 'subagents', 'a2.jsonl'), '');
  symlinkSync(outside, join(project, 's2'), process.platform === 'win32' ? 'junction' : 'dir');

  const found = discoverJsonlFiles(join(root, 'projects'))
    .map(({ path, ...rest }) => ({ path: path.slice(project.length + 1), ...rest }))
    .sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(found, [
    { path: 's1.jsonl', sessionId: 's1', project: 'proj', isSubagent: false },
    { path: join('s1', 'subagents', 'a1.jsonl'), sessionId: 's1', project: 'proj', isSubagent: true, agentId: 'a1' },
    { path: join('s1', 'subagents', 'workflows', 'run1', 'w1.jsonl'), sessionId: 's1', project: 'proj', isSubagent: true, agentId: 'w1', workflowRunId: 'run1' },
    { path: join('s2', 'subagents', 'a2.jsonl'), sessionId: 's2', project: 'proj', isSubagent: true, agentId: 'a2' },
  ]);
});

// The shapes below follow real Claude Code transcripts (keys as written by the
// harness, text replaced): a compaction summary carries `isCompactSummary`, an
// interruption marker carries `interruptedMessageId`. Both are user-role lines.
test('claude parse() does not present what the harness wrote under the user role as the person\'s', () => {
  const dir = makeTempDir('obelisk-claude-harness-written-');
  const path = join(dir, 'sid-h.jsonl');
  const user = (uuid, second, content, extra = {}) => ({
    uuid, type: 'user', timestamp: `2026-06-10T10:00:${second}Z`, isSidechain: false, userType: 'external',
    message: { role: 'user', content }, ...extra,
  });
  const lines = [
    user('summary', '00', 'Summary of the earlier conversation.', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    user('typed-1', '01', 'first thing the person typed'),
    { uuid: 'a1', type: 'assistant', timestamp: '2026-06-10T10:00:02Z', message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'working' }] } },
    user('marker', '03', [{ type: 'text', text: '[Request interrupted by user]' }], { interruptedMessageId: 'msg_01' }),
    user('typed-2', '04', 'second thing the person typed'),
    // Versions that do not write interruptedMessageId leave only the fixed text.
    user('marker-old', '05', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
    // The person quoting the marker inside a message of their own is still the person.
    user('typed-3', '06', '[Request interrupted by user] is what I saw, why?'),
  ];
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const { values } = drain(parse({ key: path, sessionId: 'sid-h', project: 'quiet-zero' }, null));
  const meta = Object.fromEntries(values.filter(r => r.kind === 'message').map(m => [m.uuid, m.is_meta]));
  assert.deepEqual(meta, { summary: 1, 'typed-1': 0, a1: 0, marker: 1, 'typed-2': 0, 'marker-old': 1, 'typed-3': 0 });

  const [{ session }] = assembleUsf(values).sessions;
  assert.deepEqual(
    session.turns.map(turn => turn.items.filter(item => item.type === 'user').map(item => item.id)),
    [['typed-1'], ['typed-2'], ['typed-3']],
    'a turn starts only where the person submitted something',
  );
});

test('claude parse() says what each message the harness wrote is', () => {
  const dir = makeTempDir('obelisk-claude-harness-kinds-');
  const path = join(dir, 'sid-k.jsonl');
  const user = (uuid, second, content, extra = {}) => ({
    uuid, type: 'user', timestamp: `2026-06-10T10:00:${second}Z`, isSidechain: false, userType: 'external',
    message: { role: 'user', content }, ...extra,
  });
  const lines = [
    user('summary', '00', 'Summary of the earlier conversation.', { isCompactSummary: true }),
    user('typed', '01', 'what the person typed'),
    user('command', '02', '<command-name>/review</command-name>\n<command-args></command-args>'),
    user('output', '03', '<local-command-stdout>done</local-command-stdout>'),
    user('reminder', '04', '<system-reminder>\nThe date has changed.\n</system-reminder>'),
    user('notice', '05', '<task-notification>\n<status>completed</status>\n</task-notification>'),
    user('skill', '06', 'Base directory for this skill: /skills/review\n\n# Review', { isMeta: true }),
    user('caveat', '07', 'Caveat: the messages below were generated by the user while running local commands.', { isMeta: true }),
    user('marker', '08', [{ type: 'text', text: '[Request interrupted by user]' }], { interruptedMessageId: 'msg_01' }),
    { uuid: 'answer', type: 'assistant', timestamp: '2026-06-10T10:00:09Z', message: { role: 'assistant', model: 'claude-opus', content: [{ type: 'text', text: 'working' }] } },
  ];
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const { values } = drain(parse({ key: path, sessionId: 'sid-k', project: 'quiet-zero' }, null));
  const messages = values.filter(r => r.kind === 'message');
  assert.deepEqual(Object.fromEntries(messages.map(m => [m.uuid, m.harness_kind])), {
    summary: 'compaction', typed: null, command: 'command', output: 'command', reminder: 'reminder',
    notice: 'notification', skill: 'skill', caveat: 'other', marker: 'interruption', answer: null,
  });
  assertHarnessConformance(values);
  assert.equal(messages.find(m => m.uuid === 'skill').content_type, 'skill_instructions');
  assert.deepEqual(messages.filter(m => m.is_meta === 0).map(m => m.uuid), ['typed', 'answer'],
    'what stays in default retrieval does not change');

  const [{ session }] = assembleUsf(values).sessions;
  assert.deepEqual(
    session.turns.flatMap(turn => turn.items).map(item => item.type === 'system' ? item.kind : item.type),
    ['context', 'user', 'command', 'command', 'context', 'event', 'context', 'event', 'event', 'assistant'],
  );
});

test('claude parse() extracts cached and thinking_tokens, groups split message.id records without 4x usage inflation, and backfills from v8', () => {
  const root = makeTempDir('obelisk-claude-reasoning-usage-');
  const projectDir = join(root, 'projects', '-proj-demo');
  const subDir = join(projectDir, '50f7b29f-0000-4000-8000-000000000001', 'subagents');
  mkdirSync(subDir, { recursive: true });

  const sessionId = '50f7b29f-0000-4000-8000-000000000001';
  const mainPath = join(projectDir, `${sessionId}.jsonl`);
  const subPath = join(subDir, 'agent-a1.jsonl');
  const subMetaPath = join(subDir, 'agent-a1.meta.json');

  const mkUsage = (outTok, thinkTok) => ({
    input_tokens: 3,
    cache_creation_input_tokens: 2552,
    cache_read_input_tokens: 357270,
    output_tokens: outTok,
    output_tokens_details: { thinking_tokens: thinkTok },
  });

  // Real Claude Code adaptive-thinking wire shape: one API message.id split into
  // thinking (empty string + signature), text, and two tool_use lines.
  const mainLines = [
    {
      uuid: 'u-prompt',
      type: 'user',
      timestamp: '2026-06-10T10:00:00.000Z',
      cwd: '/proj',
      message: { role: 'user', content: 'analyze token counts' },
    },
    {
      uuid: 'a-think',
      parentUuid: 'u-prompt',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:01.000Z',
      cwd: '/proj',
      message: {
        id: 'msg_011Ci0001',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'thinking', thinking: '', signature: 'sig_adaptive' }],
        usage: mkUsage(120, 35),
      },
    },
    {
      uuid: 'a-text',
      parentUuid: 'a-think',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:01.200Z',
      cwd: '/proj',
      message: {
        id: 'msg_011Ci0001',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'text', text: 'Checking two files.' }],
        usage: mkUsage(854, 35),
      },
    },
    {
      uuid: 'a-tool-1',
      parentUuid: 'a-text',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:01.400Z',
      cwd: '/proj',
      message: {
        id: 'msg_011Ci0001',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/proj/a.ts' } }],
        usage: mkUsage(854, 35),
      },
    },
    {
      uuid: 'a-tool-2',
      parentUuid: 'a-tool-1',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:01.600Z',
      cwd: '/proj',
      message: {
        id: 'msg_011Ci0001',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'tool_use', id: 'toolu_02', name: 'Task', input: { prompt: 'sub check' } }],
        usage: mkUsage(854, 35),
      },
    },
    {
      uuid: 'u-results',
      parentUuid: 'a-tool-2',
      type: 'user',
      timestamp: '2026-06-10T10:00:03.000Z',
      cwd: '/proj',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: 'export const x = 1;' },
          { type: 'tool_result', tool_use_id: 'toolu_02', content: 'subagent done' },
        ],
      },
    },
  ];

  const subLines = [
    {
      uuid: 'sub-u1',
      type: 'user',
      timestamp: '2026-06-10T10:00:01.700Z',
      message: { role: 'user', content: 'sub check' },
    },
    {
      uuid: 'sub-a1',
      parentUuid: 'sub-u1',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:02.000Z',
      message: {
        id: 'msg_sub_01',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'thinking', thinking: 'sub thought' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } },
      },
    },
    {
      uuid: 'sub-a2',
      parentUuid: 'sub-a1',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:02.200Z',
      message: {
        id: 'msg_sub_01',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'subagent done' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50, output_tokens_details: { thinking_tokens: 20 } },
      },
    },
  ];

  writeFileSync(mainPath, mainLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(subPath, subLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(subMetaPath, JSON.stringify({ agentType: 'Explore', description: 'sub check', toolUseId: 'toolu_02' }));

  const provider = createClaudeProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null });
  const allRecords = units.flatMap(u => drain(provider.parse(u, null)).values);
  assertHarnessConformance(allRecords);

  // 1. USF folds the 4 split main assistant records sharing msg_011Ci0001 into 1 UsfAssistantItem with exact usage
  const [{ session: usf }] = assembleUsf(allRecords).sessions;
  const assistantItems = usf.turns[0].items.filter(it => it.type === 'assistant');
  assert.equal(assistantItems.length, 1, 'split records of one API call collapse into a single UsfAssistantItem');
  assert.deepEqual(assistantItems[0].usage, {
    input: 359825,
    cached: 357270,
    output: 854,
    reasoning: 35,
  });
  const subRun = assistantItems[0].content.find(p => p.type === 'tool_call' && p.name === 'Task').runs[0];
  assert.equal(subRun.tokens, 550, 'subagent total_tokens counts msg_sub_01 once (500 in + 50 out), not twice');
  const subAsst = subRun.items.filter(it => it.type === 'assistant');
  assert.equal(subAsst.length, 1);
  assert.deepEqual(subAsst[0].usage, { input: 500, cached: 400, output: 50, reasoning: 20 });

  // 2. Full snapshot vs line-by-line incremental append produce identical SQLite rows without 4x inflation
  const dbFull = new DatabaseSync(':memory:');
  dbFull.exec(SCHEMA);
  for (const u of units) persist(dbFull, u, provider.parse(u, null));

  const mainSums = dbFull.prepare(
    'SELECT SUM(COALESCE(input_tokens, 0)) AS in_sum, SUM(COALESCE(output_tokens, 0)) AS out_sum FROM messages WHERE session_id = ? AND agent_id IS NULL',
  ).get(sessionId);
  assert.deepEqual({ ...mainSums }, { in_sum: 359825, out_sum: 854 });
  const subRow = dbFull.prepare('SELECT total_tokens FROM subagents WHERE session_id = ?').get(sessionId);
  assert.equal(subRow.total_tokens, 550);

  // ADR-0007 canonical transcript parity
  const mainUnit = units.find(u => !u.isSubagent);
  const mainOnlyRecords = drain(provider.parse(mainUnit, null)).values;
  const dbMainOnly = new DatabaseSync(':memory:');
  dbMainOnly.exec(SCHEMA);
  persist(dbMainOnly, mainUnit, provider.parse(mainUnit, null));
  assert.deepEqual(
    assembleSessionDetail(mainOnlyRecords),
    assembleSessionDetail({
      session: dbMainOnly.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId),
      messages: dbMainOnly.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY rowid').all(sessionId),
      toolCalls: dbMainOnly.prepare('SELECT * FROM tool_calls WHERE session_id = ? ORDER BY rowid').all(sessionId),
      toolResults: dbMainOnly.prepare('SELECT * FROM tool_results WHERE session_id = ? ORDER BY rowid').all(sessionId),
      subagents: [],
      workflows: [],
      summaries: [],
    }),
  );

  // Line-by-line incremental append equivalence (including output_tokens growing 120 -> 854 and thinking_tokens 35 across lines)
  const incDir = makeTempDir('obelisk-claude-inc-usage-');
  const incPath = join(incDir, `${sessionId}.jsonl`);
  writeFileSync(incPath, '');
  const dbInc = new DatabaseSync(':memory:');
  dbInc.exec(SCHEMA);
  let incCursor = null;
  const incUnit = { key: incPath, sessionId, project: '-proj-demo' };
  const incMessagesByUuid = new Map();
  for (let i = 0; i < mainLines.length; i++) {
    appendFileSync(incPath, JSON.stringify(mainLines[i]) + '\n');
    const st = statSync(incPath);
    utimesSync(incPath, new Date(st.atimeMs), new Date(st.mtimeMs + (i + 1) * 1000));
    const directStep = drain(parse(incUnit, incCursor));
    for (const r of directStep.values) {
      if (r.kind === 'message') incMessagesByUuid.set(r.uuid, r);
    }
    incCursor = persist(dbInc, incUnit, parse(incUnit, incCursor));
  }
  const fullMainMessages = mainOnlyRecords.filter(r => r.kind === 'message');
  assert.deepEqual(
    fullMainMessages.map(m => incMessagesByUuid.get(m.uuid)),
    fullMainMessages,
    'incremental parse() converges cached_tokens, reasoning_tokens, input_tokens, and output_tokens on the skipped call_id owner',
  );
  assert.deepEqual(
    dbInc.prepare('SELECT uuid, input_tokens, output_tokens FROM messages ORDER BY rowid').all(),
    dbMainOnly.prepare('SELECT uuid, input_tokens, output_tokens FROM messages ORDER BY rowid').all(),
  );

  // 3. Backfill from literal __claude_canonical_transcript_v8__ repairs 4x inflated rows and converges
  const dbMigrated = new DatabaseSync(':memory:');
  dbMigrated.exec(SCHEMA);
  const registry = createProviderRegistry([provider]);
  for (const u of units) {
    const cur = persist(dbMigrated, u, provider.parse(u, null));
    dbMigrated.prepare('INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed, cursor) VALUES (?, 0, 0, ?)').run(u.key, cur);
  }
  // Simulate pre-v9 4x duplicated usage on every assistant row + 2x subagent total_tokens under literal v8 marker
  dbMigrated.prepare("UPDATE messages SET input_tokens = 359825, output_tokens = 854 WHERE role = 'assistant' AND agent_id IS NULL").run();
  dbMigrated.prepare('UPDATE subagents SET total_tokens = 1100').run();
  dbMigrated.prepare("INSERT INTO index_state (jsonl_path, mtime, lines_processed) VALUES ('__claude_canonical_transcript_v8__', 0, 0)").run();

  const plan = createProviderIndexPlan(dbMigrated, registry);
  assert.ok(plan.items.length > 0, 'v9 marker schedules unchanged v8 transcripts for usage repair');
  const res = indexProviderPlanStrict({ db: dbMigrated, plan });
  writeProviderIndexMarkers(dbMigrated, plan, res);

  assert.deepEqual(
    dbMigrated.prepare('SELECT uuid, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
    dbFull.prepare('SELECT uuid, input_tokens, output_tokens FROM messages ORDER BY uuid').all(),
  );
  assert.equal(dbMigrated.prepare('SELECT total_tokens FROM subagents WHERE session_id = ?').get(sessionId).total_tokens, 550);
  assert.equal(createProviderIndexPlan(dbMigrated, registry).items.length, 0, 'converges to 0 items after marker write');
});

test('claude parse() preserves zero output_tokens with thinking_tokens: 0, promotes missing superset fields, and clamps negative subagent output_tokens', () => {
  const dir = makeTempDir('obelisk-claude-zero-usage-');
  const sid = 'claude-zero-usage-sid';
  const mainPath = join(dir, `${sid}.jsonl`);
  const subPath = join(dir, 'agent-neg.jsonl');
  const mainLines = [
    {
      uuid: 'u-zero',
      type: 'user',
      timestamp: '2026-06-10T10:00:00.000Z',
      cwd: '/proj',
      message: { role: 'user', content: 'zero output probe' },
    },
    {
      uuid: 'a-zero',
      parentUuid: 'u-zero',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:01.000Z',
      cwd: '/proj',
      message: {
        id: 'msg_zero_01',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'text', text: '' }],
        usage: {
          input_tokens: 120,
          cache_read_input_tokens: 0,
          output_tokens: 0,
          output_tokens_details: { thinking_tokens: 0 },
        },
      },
    },
    {
      uuid: 'a-subset-only',
      parentUuid: 'a-zero',
      type: 'assistant',
      timestamp: '2026-06-10T10:00:02.000Z',
      cwd: '/proj',
      message: {
        id: 'msg_subset_02',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'text', text: 'subset only' }],
        usage: {
          output_tokens_details: { thinking_tokens: 0 },
        },
      },
    },
  ];
  writeFileSync(mainPath, mainLines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const records = drain(parse({ key: mainPath, sessionId: sid, project: '-proj' }, null)).values;
  assertHarnessConformance(records);

  const aZero = records.find(r => r.kind === 'message' && r.uuid === 'a-zero');
  assert.equal(aZero.input_tokens, 120);
  assert.equal(aZero.cached_tokens, 0);
  assert.equal(aZero.output_tokens, 0, 'output_tokens: 0 must remain 0 rather than becoming null');
  assert.equal(aZero.reasoning_tokens, 0);

  const aSubset = records.find(r => r.kind === 'message' && r.uuid === 'a-subset-only');
  assert.equal(aSubset.output_tokens, 0, 'missing output_tokens promotes from thinking_tokens: 0');
  assert.equal(aSubset.reasoning_tokens, 0);

  // USF validation + JCS turn.id stability across persistUsf -> projectUsfRecords -> assembleUsf
  const [assembled] = assembleUsf(records).sessions;
  const usf1 = assembled.session;
  assert.deepEqual(validateUsf(usf1), []);
  const envelope = {
    session: usf1,
    ...(assembled.workspace ? { workspace: assembled.workspace } : {}),
  };
  assert.deepEqual(
    usf1.turns[0].items.filter(it => it.type === 'assistant').map(it => it.usage),
    [
      { input: 120, cached: 0, output: 0, reasoning: 0 },
      { output: 0, reasoning: 0 },
    ],
  );
  const projected = projectUsfRecords(envelope);
  const [{ session: usf2 }] = assembleUsf(projected).sessions;
  assert.equal(usf2.turns[0].id, usf1.turns[0].id, 'JCS turn ID stays stable across round-trip with output: 0, reasoning: 0');
  assert.deepEqual(usf2.turns[0].items, usf1.turns[0].items);

  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  persistUsf(db, envelope);
  assert.equal(db.prepare('SELECT turn_id FROM usf_turns WHERE session_id = ?').get(sid).turn_id, usf1.turns[0].id);

  // Subagent negative output_tokens cannot subtract from total_tokens
  writeFileSync(join(dir, 'agent-neg.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'neg' }));
  writeFileSync(subPath, [
    { uuid: 'su1', type: 'user', timestamp: '2026-06-10T10:00:00Z', message: { role: 'user', content: 'go' } },
    { uuid: 'sa1', type: 'assistant', timestamp: '2026-06-10T10:00:01Z', message: { role: 'assistant', content: 'ok', usage: { input_tokens: 100, output_tokens: -25 } } },
  ].map(l => JSON.stringify(l)).join('\n') + '\n');
  const subRecords = drain(parse({ key: subPath, sessionId: sid, project: '-proj', isSubagent: true, agentId: 'agent-neg' }, null)).values;
  const subRec = subRecords.find(r => r.kind === 'subagent');
  assert.equal(subRec.total_tokens, 100, 'negative output_tokens must not subtract from subagent total_tokens');
});
