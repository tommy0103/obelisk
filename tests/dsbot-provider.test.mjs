// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { createDsBotProvider } from '../packages/core/src/providers/dsbot.ts';
import { createDeepseekProvider } from '../packages/core/src/providers/deepseek.ts';
import { canonicalDeepseekTreeSessionId, deepseekProjectScope } from '../packages/core/src/providers/deepseek-identity.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { createConfiguredBuiltinProviderRuntime } from '../packages/core/src/provider-settings.ts';
import { persist } from '../packages/core/src/persist.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { buildIndex as buildAppIndex } from '../app/src/main/indexer.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const FIXTURES_ROOT = fileURLToPath(new URL('./fixtures/dsbot/sessions', import.meta.url));

class TestDatabase {
  constructor(path) {
    this.db = new DatabaseSync(path);
  }

  get inTransaction() {
    return this.db.isTransaction;
  }

  pragma(sql) {
    this.db.exec(`PRAGMA ${sql}`);
  }

  exec(sql) {
    return this.db.exec(sql);
  }

  prepare(sql) {
    return this.db.prepare(sql);
  }

  close() {
    this.db.close();
  }
}

function drain(gen) {
  const values = [];
  let step = gen.next();
  while (!step.done) {
    values.push(step.value);
    step = gen.next();
  }
  return { values, ret: step.value };
}

function assertCanonicalRoundTrip(provider, unit, values) {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  persist(db, unit, provider.parse(unit, null));
  const persisted = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions').get(),
    messages: db.prepare('SELECT * FROM messages ORDER BY timestamp, uuid').all(),
    toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
    toolResults: db.prepare('SELECT * FROM tool_results').all(),
    subagents: db.prepare('SELECT * FROM subagents').all(),
  });
  db.close();
  assert.deepEqual(persisted, assembleSessionDetail(values));
}

function isolatedBuiltinRegistry(dir, overrides) {
  const isolatedRoots = Object.fromEntries(
    createBuiltinProviderRegistry().catalog().map((provider) => [provider.id, join(dir, 'unused-roots', provider.id)]),
  );
  return createBuiltinProviderRegistry({ ...isolatedRoots, ...overrides });
}

test('createDsBotProvider exposes dsbot defaults and ignores DSH_HOME', () => {
  const prior = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = '/tmp/override-dsh-home';
    const provider = createDsBotProvider();
    assert.equal(provider.name, 'dsbot');
    assert.equal(provider.descriptor.id, 'dsbot');
    assert.equal(provider.descriptor.name, 'DS Bot');
    assert.equal(provider.descriptor.vendor, 'Fei2411');
    assert.equal(provider.descriptor.defaultRoot, join(homedir(), '.ds-bot', 'sessions'));
    assert.equal(provider.indexVersionMarker, '__dsbot_canonical_transcript_v2__');
    assert.deepEqual(provider.watchTargets(provider.descriptor.defaultRoot), [
      { kind: 'tree', path: provider.descriptor.defaultRoot, filter: /\.(?:jsonl(?:\.zstd?)?|json)$/ },
    ]);
  } finally {
    if (prior === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prior;
  }

  const customRoot = join(makeTempDir('obelisk-dsbot-custom-'), 'sessions');
  const runtime = createConfiguredBuiltinProviderRuntime({ providerRoots: { dsbot: customRoot } });
  assert.equal(runtime.roots.dsbot, customRoot);
  assert.equal(runtime.registry.get('dsbot')?.descriptor.defaultRoot, customRoot);
});

test('dsbot discovers and parses sanitized real sessions, passes conformance, ADR-0007 round-trip, and raw()', () => {
  const provider = createDsBotProvider({ rootDir: FIXTURES_ROOT });
  const units = provider.discover({ lastCursor: () => null });
  assert.equal(units.length, 2);

  const cursors = new Map();
  const byNativeId = new Map();
  for (const unit of units) {
    const { values, ret } = drain(provider.parse(unit, null));
    cursors.set(unit.key, ret);
    assertHarnessConformance(values);
    assertCanonicalRoundTrip(provider, unit, values);

    const session = values.find((record) => record.kind === 'session');
    assert.ok(session);
    assert.equal(session.source, 'dsbot');
    assert.ok(session.id.startsWith('dsbot:'));
    byNativeId.set(unit.meta.rootRawId, { unit, values, session });
  }

  assert.deepEqual(
    provider.discover({ lastCursor: (key) => cursors.get(key) ?? null }),
    [],
    'unchanged dsbot sessions are skipped on incremental discovery',
  );

  const relay = byNativeId.get('dsbot-relay-chat');
  assert.ok(relay);
  assert.equal(relay.session.title, 'Fixture Bot · Relay Flow');
  const relayUsers = relay.values
    .filter((record) => record.kind === 'message' && record.role === 'user')
    .map((m) => [m.text, m.is_meta, m.harness_kind, m.source]);
  assert.deepEqual(relayUsers, [
    ['[Bot team setup]\nCoordinator created you for fixture verification.', 1, 'reminder', 'dsbot'],
    ['<system-reminder>\nCurrent working directory: "/dsbot-fixtures".\n</system-reminder>', 1, 'reminder', 'dsbot'],
    ['[Message from Coordinator]\nPlease inspect fixture-alpha.ts and summarize the status.', 0, 'other', 'dsbot'],
    ['[Your profile was updated — follow the latest version]\nKeep answers concise.', 0, 'other', 'dsbot'],
    ['Direct user check on fixture-alpha.', 0, null, 'dsbot'],
    ['[Reply from Coordinator]\nConfirmed fixture-alpha check passed.', 0, 'other', 'dsbot'],
    ['[Note from Coordinator · FYI only, no reply needed]\nFixture environment check passed; no action required.', 1, 'reminder', 'dsbot'],
    ['[Secret card]\nThe user saved FIXTURE_API_KEY for Fixture Bot. Use it as $DSH_SECRET_FIXTURE_API_KEY in bash, or $env:DSH_SECRET_FIXTURE_API_KEY in PowerShell. You cannot see the value. Never print, echo, or log it, and never ask the user to paste it into the chat. Carry on with what you needed it for.', 1, 'reminder', 'dsbot'],
  ]);
  assert.ok(relay.values.some((record) => record.kind === 'tool_call' && record.name === 'read'));
  assert.ok(relay.values.some((record) => record.kind === 'tool_result' && record.content === 'export const fixtureAlpha = true;'));

  const roomPost = byNativeId.get('dsbot-room-post');
  assert.ok(roomPost);
  assert.equal(roomPost.session.title, 'Fixture Room · Post');
  const roomUsers = roomPost.values
    .filter((record) => record.kind === 'message' && record.role === 'user')
    .map((m) => [m.text, m.is_meta, m.harness_kind, m.source]);
  assert.deepEqual(roomUsers, [
    ['[Group post from Coordinator]\n@Reviewer please verify the room relay indexing.', 0, 'other', 'dsbot'],
    ['[Group chat "Fixture Room" · new message in the group]\nRoom relay check is green.', 0, 'other', 'dsbot'],
    ['Acknowledge room post.', 0, null, 'dsbot'],
  ]);
  const zstdUser = relay.values.find((r) => r.kind === 'message' && r.text?.includes('Please inspect fixture-alpha.ts'));
  const zstdAsst = relay.values.find((r) => r.kind === 'message' && r.text === 'Summary complete for fixture-alpha.');
  const plainUser = roomPost.values.find((r) => r.kind === 'message' && r.text?.includes('please verify the room relay indexing'));
  const plainAsst = roomPost.values.find((r) => r.kind === 'message' && r.text === 'Room post acknowledged.');

  for (const [msg, expectedSession] of [
    [zstdUser, relay.session],
    [zstdAsst, relay.session],
    [plainUser, roomPost.session],
    [plainAsst, roomPost.session],
  ]) {
    const raw = provider.raw({
      source: 'dsbot',
      messageUuid: msg.uuid,
      session: { jsonl_path: expectedSession.jsonl_path },
      agentId: null,
    });
    assert.ok(raw, `raw lookup succeeds for ${msg.uuid}`);
    assert.equal(raw.hasMore, false);
    assert.equal(raw.messageText, msg.text);
    assert.ok(raw.text.length > 0);
  }

  const deepseekPrefixedUuid = zstdUser.uuid.replace(/^dsbot:/, 'deepseek:');
  assert.equal(
    provider.raw({
      source: 'dsbot',
      messageUuid: deepseekPrefixedUuid,
      session: { jsonl_path: relay.session.jsonl_path },
      agentId: null,
    }),
    null,
    'dsbot raw() rejects deepseek-prefixed UUIDs',
  );
});

test('deepseek and dsbot coexist in the same database without ID collision and remain searchable', () => {
  const dir = makeTempDir('obelisk-dsbot-coexist-');
  const dshSessions = join(dir, 'dsh-sessions');
  const dsbotSessions = join(dir, 'dsbot-sessions');
  const dbPath = join(dir, 'index.sqlite');

  cpSync(join(FIXTURES_ROOT, '--dsbot-fixtures--', 'dsbot-room-post'), join(dshSessions, '--dsbot-fixtures--', 'dsbot-room-post'), { recursive: true });
  cpSync(FIXTURES_ROOT, dsbotSessions, { recursive: true });

  const registry = isolatedBuiltinRegistry(dir, {
    deepseek: dshSessions,
    dsbot: dsbotSessions,
  });
  const result = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: registry });
  assert.equal(result.complete, true);

  const scope = deepseekProjectScope('/dsbot-fixtures');
  const expectedDshId = canonicalDeepseekTreeSessionId('dsbot-room-post', scope, 'deepseek');
  const expectedDsbotId = canonicalDeepseekTreeSessionId('dsbot-room-post', scope, 'dsbot');
  assert.notEqual(expectedDshId, expectedDsbotId);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, source FROM sessions WHERE id IN (?, ?) ORDER BY source').all(expectedDshId, expectedDsbotId);
    assert.deepEqual(rows.map((r) => [r.id, r.source]), [
      [expectedDshId, 'deepseek'],
      [expectedDsbotId, 'dsbot'],
    ]);

    const api = createQueryApi(db);
    const bothHits = api.search('Room relay check is green');
    assert.equal(bothHits.length, 2);
    assert.deepEqual(bothHits.map((h) => h.session.source).sort(), ['deepseek', 'dsbot']);
    assert.deepEqual(bothHits.map((h) => h.message.source).sort(), ['deepseek', 'dsbot']);

    const dsbotOnly = api.search('Room relay check is green', { source: 'dsbot' });
    assert.equal(dsbotOnly.length, 1);
    assert.equal(dsbotOnly[0].session.id, expectedDsbotId);

    const dshOnly = api.search('Room relay check is green', { source: 'deepseek' });
    assert.equal(dshOnly.length, 1);
    assert.equal(dshOnly[0].session.id, expectedDshId);
  } finally {
    db.close();
  }
});

test('same-physical-directory guard disables dsbot across registry and runtime settings without incomplete inventory', () => {
  const dir = makeTempDir('obelisk-dsbot-same-dir-');
  const missingTarget = join(dir, 'nonexistent', 'sessions');
  const missingAlias = join(dir, 'nonexistent', 'nested', '..', 'sessions');
  const missingRegistry = isolatedBuiltinRegistry(dir, {
    deepseek: missingTarget,
    dsbot: missingAlias,
  });
  const missingDsbot = missingRegistry.get('dsbot');
  assert.ok(missingDsbot);
  assert.equal(missingDsbot.descriptor.requiresExplicitRoot, true);
  assert.deepEqual(missingDsbot.watchTargets(missingAlias), []);
  assert.deepEqual(missingDsbot.discover({ lastCursor: () => null }), []);

  const initialDsbotDir = join(dir, 'initial-dsbot');
  const dshDir = join(dir, 'dsh-sessions');
  const linkDsbotDir = join(dir, 'link-to-dsh');
  cpSync(FIXTURES_ROOT, initialDsbotDir, { recursive: true });
  cpSync(join(FIXTURES_ROOT, '--dsbot-fixtures--', 'dsbot-room-post'), join(dshDir, '--dsbot-fixtures--', 'dsbot-room-post'), { recursive: true });
  symlinkSync(dshDir, linkDsbotDir, process.platform === 'win32' ? 'junction' : 'dir');

  const dbPath = join(dir, 'index.sqlite');
  const initialRegistry = isolatedBuiltinRegistry(dir, {
    deepseek: dshDir,
    dsbot: initialDsbotDir,
  });
  assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: initialRegistry }).complete, true);

  const collidingRegistry = isolatedBuiltinRegistry(dir, {
    deepseek: dshDir,
    dsbot: linkDsbotDir,
  });
  const collidingDsbot = collidingRegistry.get('dsbot');
  assert.ok(collidingDsbot);
  assert.equal(collidingDsbot.descriptor.requiresExplicitRoot, true);
  assert.deepEqual(collidingDsbot.watchTargets(linkDsbotDir), []);
  let directIssue = null;
  assert.deepEqual(collidingDsbot.discover({
    lastCursor: () => null,
    indexedSessions: () => [{ sessionId: 'dsbot:existing', jsonlPath: join(initialDsbotDir, 'session.v4.jsonl') }],
    reportIncompleteInventory: (issue) => { directIssue = issue; },
  }), []);
  assert.equal(directIssue, null);

  const refreshResult = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: collidingRegistry });
  assert.equal(refreshResult.complete, true);
  assert.deepEqual(refreshResult.incompleteProviders, []);

  const dbAfterRefresh = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const dsbotSessions = dbAfterRefresh.prepare("SELECT id FROM sessions WHERE source = 'dsbot' ORDER BY id").all().map((r) => r.id);
    const dshSessions = dbAfterRefresh.prepare("SELECT id FROM sessions WHERE source = 'deepseek' ORDER BY id").all().map((r) => r.id);
    assert.equal(dsbotSessions.length, 2, 'previously indexed dsbot sessions are not tombstoned on normal refresh');
    assert.equal(dshSessions.length, 1);
    const api = createQueryApi(dbAfterRefresh);
    assert.equal(api.search('Fixture environment check passed', { source: 'dsbot' }).length, 0);
    assert.equal(api.search('Fixture environment check passed', { source: 'dsbot', includeMeta: true }).length, 1);
    assert.equal(api.search('DSH_SECRET_FIXTURE_API_KEY', { source: 'dsbot' }).length, 0);
    assert.equal(api.search('DSH_SECRET_FIXTURE_API_KEY', { source: 'dsbot', includeMeta: true }).length, 1);
  } finally {
    dbAfterRefresh.close();
  }

  const forceResult = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: collidingRegistry, force: true });
  assert.equal(forceResult.complete, true);
  assert.deepEqual(forceResult.incompleteProviders, []);

  const dbAfterForce = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(dbAfterForce.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 0);
    assert.equal(dbAfterForce.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 1);
  } finally {
    dbAfterForce.close();
  }
});

test('createConfiguredBuiltinProviderRuntime converges default symlink and explicit colliding dsbot roots cleanly', () => {
  const dir = makeTempDir('obelisk-dsbot-runtime-dedup-');
  const fakeHome = join(dir, 'home');
  const dshSessions = join(fakeHome, '.dsh', 'sessions');
  const dsbotDefault = join(fakeHome, '.ds-bot', 'sessions');
  const explicitSameDir = join(dir, 'explicit-dsbot-link');
  const baseRoots = Object.fromEntries(
    createBuiltinProviderRegistry().catalog()
      .filter((provider) => provider.id !== 'deepseek' && provider.id !== 'dsbot')
      .map((provider) => [provider.id, join(dir, 'unused-roots', provider.id)]),
  );
  mkdirSync(join(fakeHome, '.ds-bot'), { recursive: true });
  cpSync(FIXTURES_ROOT, dsbotDefault, { recursive: true });
  cpSync(join(FIXTURES_ROOT, '--dsbot-fixtures--', 'dsbot-room-post'), join(dshSessions, '--dsbot-fixtures--', 'dsbot-room-post'), { recursive: true });
  symlinkSync(dshSessions, explicitSameDir, process.platform === 'win32' ? 'junction' : 'dir');

  const priorDshHome = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    const dbPath = join(dir, 'runtime.sqlite');
    const initialRuntime = createConfiguredBuiltinProviderRuntime({}, { homeDir: fakeHome, baseRoots });
    assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: initialRuntime.registry }).complete, true);

    const explicitCollision = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { dsbot: explicitSameDir } },
      { homeDir: fakeHome, baseRoots },
    );
    const explicitDsbot = explicitCollision.registry.get('dsbot');
    assert.ok(explicitDsbot);
    assert.equal(explicitDsbot.descriptor.requiresExplicitRoot, true);
    assert.deepEqual(explicitDsbot.watchTargets(explicitSameDir), []);
    let explicitIssue = null;
    assert.deepEqual(explicitDsbot.discover({
      lastCursor: () => null,
      indexedSessions: () => [{ sessionId: 'dsbot:existing', jsonlPath: join(dsbotDefault, 'session.v4.jsonl') }],
      reportIncompleteInventory: (issue) => { explicitIssue = issue; },
    }), []);
    assert.equal(explicitIssue, null);

    const explicitRefresh = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: explicitCollision.registry });
    assert.equal(explicitRefresh.complete, true);
    assert.deepEqual(explicitRefresh.incompleteProviders, []);

    rmSync(dsbotDefault, { recursive: true, force: true });
    symlinkSync(dshSessions, dsbotDefault, process.platform === 'win32' ? 'junction' : 'dir');
    const symlinkRuntime = createConfiguredBuiltinProviderRuntime({}, { homeDir: fakeHome, baseRoots });
    assert.equal(symlinkRuntime.roots.dsbot, undefined);
    const symlinkDsbot = symlinkRuntime.registry.get('dsbot');
    assert.ok(symlinkDsbot);
    assert.equal(symlinkDsbot.descriptor.requiresExplicitRoot, true);
    assert.deepEqual(symlinkDsbot.watchTargets(dsbotDefault), []);
    let symlinkIssue = null;
    assert.deepEqual(symlinkDsbot.discover({
      lastCursor: () => null,
      indexedSessions: () => [{ sessionId: 'dsbot:existing', jsonlPath: join(dsbotDefault, 'session.v4.jsonl') }],
      reportIncompleteInventory: (issue) => { symlinkIssue = issue; },
    }), []);
    assert.equal(symlinkIssue, null);

    const symlinkRefresh = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: symlinkRuntime.registry });
    assert.equal(symlinkRefresh.complete, true);
    assert.deepEqual(symlinkRefresh.incompleteProviders, []);

    const dbBeforeForce = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(dbBeforeForce.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
    dbBeforeForce.close();

    const symlinkForce = buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: symlinkRuntime.registry, force: true });
    assert.equal(symlinkForce.complete, true);
    assert.deepEqual(symlinkForce.incompleteProviders, []);

    const dbAfterForce = new DatabaseSync(dbPath, { readOnly: true });
    assert.equal(dbAfterForce.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 0);
    assert.equal(dbAfterForce.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 1);
    dbAfterForce.close();

    const customDeepseekDir = join(dir, 'custom-deepseek');
    mkdirSync(customDeepseekDir, { recursive: true });
    const recoveredRuntime = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { deepseek: customDeepseekDir } },
      { homeDir: fakeHome, baseRoots },
    );
    const recoveredDsbot = recoveredRuntime.registry.get('dsbot');
    assert.ok(recoveredDsbot);
    assert.notEqual(recoveredDsbot.descriptor.requiresExplicitRoot, true);
    assert.equal(recoveredRuntime.roots.deepseek, customDeepseekDir);
    assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: recoveredRuntime.registry }).complete, true);
    const dbRecovered = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(createQueryApi(dbRecovered).search('Room relay check is green', { source: 'dsbot' }).length, 1);
    } finally {
      dbRecovered.close();
    }

    const invalidExplicit = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { dsbot: './relative-dsbot' } },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(invalidExplicit.roots.dsbot, undefined);
    let invalidIssue = null;
    invalidExplicit.registry.get('dsbot')?.discover({
      lastCursor: () => null,
      indexedSessions: () => [{ sessionId: 'dsbot:existing', jsonlPath: join(dsbotDefault, 'session.v4.jsonl') }],
      reportIncompleteInventory: (issue) => { invalidIssue = issue; },
    });
    assert.match(invalidIssue?.error ?? '', /Configured dsbot root must be absolute or start with ~/);
  } finally {
    if (priorDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorDshHome;
  }
});

test('dsbot stays enabled when an invalid deepseek root shares its default physical directory', () => {
  const dir = makeTempDir('obelisk-dsbot-disabled-deepseek-');
  const fakeHome = join(dir, 'home');
  const dshSessions = join(fakeHome, '.dsh', 'sessions');
  const dsbotDefault = join(fakeHome, '.ds-bot', 'sessions');
  const dbPath = join(dir, 'index.sqlite');
  const baseRoots = Object.fromEntries(
    createBuiltinProviderRegistry().catalog()
      .filter((provider) => provider.id !== 'deepseek' && provider.id !== 'dsbot')
      .map((provider) => [provider.id, join(dir, 'unused-roots', provider.id)]),
  );
  mkdirSync(join(fakeHome, '.ds-bot'), { recursive: true });
  cpSync(FIXTURES_ROOT, dshSessions, { recursive: true });
  symlinkSync(dshSessions, dsbotDefault, process.platform === 'win32' ? 'junction' : 'dir');

  const priorDshHome = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    const runtime = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { deepseek: '' } },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(runtime.roots.deepseek, undefined);
    assert.equal(runtime.roots.dsbot, undefined);
    const dsbot = runtime.registry.get('dsbot');
    assert.ok(dsbot);
    assert.notEqual(dsbot.descriptor.requiresExplicitRoot, true);
    assert.equal(dsbot.discover({ lastCursor: () => null }).length, 2);

    assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: runtime.registry }).complete, true);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
      assert.equal(db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 0);
    } finally {
      db.close();
    }

    const explicitRuntime = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { deepseek: '', dsbot: dsbotDefault } },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(explicitRuntime.roots.dsbot, dsbotDefault);
    const explicitDsbot = explicitRuntime.registry.get('dsbot');
    assert.ok(explicitDsbot);
    assert.notEqual(explicitDsbot.descriptor.requiresExplicitRoot, true);
    assert.equal(explicitDsbot.discover({ lastCursor: () => null }).length, 2);
  } finally {
    if (priorDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorDshHome;
  }
});

test('retiring deepseek or dsbot on the same physical root preserves deepseek ownership and history without hijacking', () => {
  const dir = makeTempDir('obelisk-dsbot-deepseek-same-root-retire-');
  const fakeHome = join(dir, 'home');
  const sharedSessions = join(dir, 'shared-sessions');
  const separateDsbot = join(dir, 'separate-dsbot-sessions');
  const baseRoots = Object.fromEntries(
    createBuiltinProviderRegistry().catalog()
      .filter((provider) => provider.id !== 'deepseek' && provider.id !== 'dsbot')
      .map((provider) => [provider.id, join(dir, 'unused-roots', provider.id)]),
  );
  cpSync(FIXTURES_ROOT, sharedSessions, { recursive: true });
  cpSync(FIXTURES_ROOT, separateDsbot, { recursive: true });

  const priorDshHome = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
  try {
    const dbPath = join(dir, 'shared-root.sqlite');
    const sameRootSettings = { providerRoots: { deepseek: sharedSessions, dsbot: sharedSessions } };
    const initialRuntime = createConfiguredBuiltinProviderRuntime(sameRootSettings, { homeDir: fakeHome, baseRoots });
    assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: initialRuntime.registry, force: true }).complete, true);
    const db0 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db0.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
      assert.equal(db0.prepare("SELECT count(*) AS count FROM messages WHERE source = 'deepseek'").get().count, 16);
      assert.equal(db0.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 0);
    } finally {
      db0.close();
    }

    // 1. Retire deepseek while dsbot points to the exact same physical root:
    // dsbot must remain deduplicated/disabled and never hijack deepseek's history.
    const deepseekRetiredRuntime = createConfiguredBuiltinProviderRuntime(
      { ...sameRootSettings, retiredProviders: ['deepseek'] },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(deepseekRetiredRuntime.registry.get('dsbot')?.descriptor.requiresExplicitRoot, true);
    assert.deepEqual(deepseekRetiredRuntime.registry.get('deepseek')?.watchTargets(sharedSessions), []);
    for (const force of [false, true]) {
      assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: deepseekRetiredRuntime.registry, force }).complete, true);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
        assert.equal(db.prepare("SELECT count(*) AS count FROM messages WHERE source = 'deepseek'").get().count, 16);
        assert.equal(db.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 0);
        assert.equal(db.prepare("SELECT count(*) AS count FROM messages WHERE source = 'dsbot'").get().count, 0);
      } finally {
        db.close();
      }
    }

    // 2. Switch to retiring dsbot while deepseek is active on the same shared root:
    // deepseek continues indexing its 2 sessions / 16 messages cleanly.
    const dsbotRetiredRuntime = createConfiguredBuiltinProviderRuntime(
      { ...sameRootSettings, retiredProviders: ['dsbot'] },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: dsbotRetiredRuntime.registry, force: true }).complete, true);
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db2.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
      assert.equal(db2.prepare("SELECT count(*) AS count FROM messages WHERE source = 'deepseek'").get().count, 16);
    } finally {
      db2.close();
    }

    // 3. Separate physical roots: retiring one leaves the other active and retains retired history.
    const separateDbPath = join(dir, 'separate-roots.sqlite');
    const separateSettings = { providerRoots: { deepseek: sharedSessions, dsbot: separateDsbot } };
    const sepInitial = createConfiguredBuiltinProviderRuntime(separateSettings, { homeDir: fakeHome, baseRoots });
    assert.equal(buildAppIndex({ dbPath: separateDbPath, DatabaseImpl: TestDatabase, providerRegistry: sepInitial.registry, force: true }).complete, true);

    const sepDeepseekRetired = createConfiguredBuiltinProviderRuntime(
      { ...separateSettings, retiredProviders: ['deepseek'] },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(sepDeepseekRetired.registry.get('dsbot')?.descriptor.requiresExplicitRoot, undefined);
    assert.equal(buildAppIndex({ dbPath: separateDbPath, DatabaseImpl: TestDatabase, providerRegistry: sepDeepseekRetired.registry, force: true }).complete, true);
    const sepDb1 = new DatabaseSync(separateDbPath, { readOnly: true });
    try {
      assert.equal(sepDb1.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
      assert.equal(sepDb1.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
    } finally {
      sepDb1.close();
    }

    const sepBothRetired = createConfiguredBuiltinProviderRuntime(
      { ...separateSettings, retiredProviders: ['deepseek', 'dsbot'] },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(buildAppIndex({ dbPath: separateDbPath, DatabaseImpl: TestDatabase, providerRegistry: sepBothRetired.registry, force: true }).complete, true);
    const sepDb2 = new DatabaseSync(separateDbPath, { readOnly: true });
    try {
      assert.equal(sepDb2.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
      assert.equal(sepDb2.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
    } finally {
      sepDb2.close();
    }

    // 4. Independent dsbot root -> merge onto shared root with deepseek while retiring dsbot:
    // deepseek must not retract retired dsbot sessions via the shared index_state checkpoint.
    const mergedDbPath = join(dir, 'merged-retire-dsbot.sqlite');
    const emptyDeepseek = join(dir, 'empty-deepseek-initial');
    mkdirSync(emptyDeepseek, { recursive: true });
    const initialDsbotOnly = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { deepseek: emptyDeepseek, dsbot: sharedSessions } },
      { homeDir: fakeHome, baseRoots },
    );
    assert.equal(buildAppIndex({ dbPath: mergedDbPath, DatabaseImpl: TestDatabase, providerRegistry: initialDsbotOnly.registry, force: true }).complete, true);
    const merged0 = new DatabaseSync(mergedDbPath, { readOnly: true });
    try {
      assert.equal(merged0.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
      assert.equal(merged0.prepare("SELECT count(*) AS count FROM messages WHERE source = 'dsbot'").get().count, 16);
    } finally {
      merged0.close();
    }

    const mergedRetireDsbot = createConfiguredBuiltinProviderRuntime(
      { providerRoots: { deepseek: sharedSessions, dsbot: sharedSessions }, retiredProviders: ['dsbot'] },
      { homeDir: fakeHome, baseRoots },
    );
    for (const force of [false, true]) {
      assert.equal(buildAppIndex({ dbPath: mergedDbPath, DatabaseImpl: TestDatabase, providerRegistry: mergedRetireDsbot.registry, force }).complete, true);
      const mergedDb = new DatabaseSync(mergedDbPath, { readOnly: true });
      try {
        assert.equal(mergedDb.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'dsbot'").get().count, 2);
        assert.equal(mergedDb.prepare("SELECT count(*) AS count FROM messages WHERE source = 'dsbot'").get().count, 16);
        assert.equal(mergedDb.prepare("SELECT count(*) AS count FROM sessions WHERE source = 'deepseek'").get().count, 2);
        assert.equal(mergedDb.prepare("SELECT count(*) AS count FROM messages WHERE source = 'deepseek'").get().count, 16);
      } finally {
        mergedDb.close();
      }
    }
  } finally {
    if (priorDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = priorDshHome;
  }
});

test('deepseek v5->v6 marker replay backfills relayed messages while preserving dsbot sessions', () => {
  const dir = makeTempDir('obelisk-dsbot-v5-v6-');
  const dshDir = join(dir, 'dsh-sessions');
  const dsbotDir = join(dir, 'dsbot-sessions');
  const dbPath = join(dir, 'index.sqlite');

  mkdirSync(dshDir, { recursive: true });
  cpSync(join(FIXTURES_ROOT, '--dsbot-fixtures--', 'dsbot-relay-chat'), join(dshDir, '--dsbot-fixtures--', 'dsbot-relay-chat'), { recursive: true });
  cpSync(join(FIXTURES_ROOT, '--dsbot-fixtures--', 'dsbot-room-post'), join(dsbotDir, '--dsbot-fixtures--', 'dsbot-room-post'), { recursive: true });

  const currentDsh = createDeepseekProvider({ rootDir: dshDir });
  const legacyDsh = {
    ...currentDsh,
    indexVersionMarker: '__deepseek_canonical_transcript_v5__',
    *parse(unit, cursor) {
      const records = currentDsh.parse(unit, cursor);
      let step = records.next();
      while (!step.done) {
        const record = step.value;
        if (record.kind === 'message' && record.role === 'user' && record.text?.includes('Please inspect fixture-alpha.ts')) {
          yield { ...record, is_meta: 1, harness_kind: 'reminder' };
        } else {
          yield record;
        }
        step = records.next();
      }
      return step.value;
    },
  };
  const dsbot = createDsBotProvider({ rootDir: dsbotDir });

  assert.equal(
    buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: createProviderRegistry([legacyDsh, dsbot]) }).complete,
    true,
  );

  const dbBefore = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(createQueryApi(dbBefore).search('inspect fixture-alpha.ts', { source: 'deepseek' }).length, 0);
  dbBefore.close();

  assert.equal(
    buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: createProviderRegistry([{ ...legacyDsh, parse: currentDsh.parse }, dsbot]) }).complete,
    true,
  );
  const dbUnchanged = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(createQueryApi(dbUnchanged).search('inspect fixture-alpha.ts', { source: 'deepseek' }).length, 0);
  dbUnchanged.close();

  const upgradedRegistry = isolatedBuiltinRegistry(dir, { deepseek: dshDir, dsbot: dsbotDir });
  assert.equal(buildAppIndex({ dbPath, DatabaseImpl: TestDatabase, providerRegistry: upgradedRegistry }).complete, true);

  const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const api = createQueryApi(dbAfter);
    const dshHits = api.search('inspect fixture-alpha.ts', { source: 'deepseek' });
    assert.equal(dshHits.length, 1);
    assert.equal(api.search('Coordinator created you', { source: 'deepseek' }).length, 0);
    assert.equal(api.search('Coordinator created you', { source: 'deepseek', includeMeta: true }).length, 1);
    assert.equal(api.search('Room relay check is green', { source: 'dsbot' }).length, 1);
  } finally {
    dbAfter.close();
  }
});
