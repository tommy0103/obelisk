// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Issue #491: one session holding a lone UTF-16 surrogate must not stop the
// remote sync of every other session.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';

import { createDeepseekProvider } from '../packages/core/src/providers/deepseek.ts';
import { createProviderRegistry } from '../packages/core/src/providers/registry.ts';
import { registerRemoteMachine, remoteSearch } from '../packages/core/src/remote-client.ts';
import { writePersistedRemoteConfig } from '../packages/core/src/remote-config.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { assembleUsf } from '../packages/core/src/usf.ts';
import { cliEntry, cliEnv, repoRoot } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// The harness wrote this text itself: V8 quotes the offending UTF-16 code unit
// in its SyntaxError, which cuts the leading emoji in half.
function realJsonParseError() {
  try {
    JSON.parse('📦 [ACP] Fetching the page');
  } catch (error) {
    return `Error: Auto review of tool "web_fetch" failed; its body was not executed: ${error.message}`;
  }
  throw new Error('JSON.parse unexpectedly succeeded');
}

function writeSession(home, id, { text, resultText, args = '{"url":"https://example.com"}', mtime }) {
  const path = join(home, '.dsh', 'sessions', '--tmp-dsh-project--', id, 'session.jsonl.zstd');
  mkdirSync(dirname(path), { recursive: true });
  const frame = (rows) => zstdCompressSync(Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`));
  const time = 1753005600000;
  writeFileSync(path, Buffer.concat([
    frame([{ type: 'session', version: 0, id, createdAt: time, cwd: '/tmp/dsh-project', delegationDepth: 0 }]),
    frame([
      { type: 'user/message', seq: 0, time: time + 1000, data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: 'msg-1' } },
      { type: 'assistant/message', seq: 1, time: time + 2000, data: {
        turn: 1, step: 1,
        message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'web_fetch', arguments: args }], source: { kind: 'model', model: 'deepseek-v4-flash' }, id: 'msg-2' },
        usage: { inputTokens: 10, outputTokens: 4 },
      } },
      { type: 'tool/call', seq: 2, time: time + 2100, data: { turn: 1, step: 1, callId: 'call-1', name: 'web_fetch', arguments: args } },
      { type: 'tool/result', seq: 3, time: time + 2500, data: {
        turn: 1, step: 1,
        message: { source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: resultText }] }], role: 'user', id: 'msg-3' },
      } },
    ]),
  ]));
  utimesSync(path, mtime, mtime);
  return path;
}

const providerFor = (home) => createDeepseekProvider({ rootDir: join(home, '.dsh', 'sessions') });

function parseOnly(provider) {
  const [unit] = provider.discover({ lastCursor: () => null, indexedSessions: () => [] });
  return [...provider.parse(unit, null)].filter((record) => record.kind !== 'delete-session');
}

async function withServer(run) {
  const server = await startObeliskServer({
    dataDir: join(makeTempDir('obelisk-surrogate-server-'), '.obelisk'), host: '127.0.0.1', port: 0, localWatch: false,
  });
  try {
    const home = makeTempDir('obelisk-surrogate-client-');
    const dataDir = join(home, '.obelisk');
    const target = { source: 'file', url: server.baseUrl, authMode: 'private', token: server.issuedToken, autostart: false };
    await registerRemoteMachine({ target, dataDir, machineName: 'Surrogate-Client' });
    await run({ home, dataDir, target });
  } finally {
    await server.close();
  }
}

test('a DeepSeek session with a lone surrogate in tool output or tool arguments assembles as well-formed USF', () => {
  const home = makeTempDir('obelisk-surrogate-parse-');
  const resultText = realJsonParseError();
  assert.match(resultText, LONE, 'fixture must hold a lone surrogate');
  writeSession(home, 'bad', {
    text: 'an intact 📦 emoji', resultText, mtime: 1753005700,
    // Tool arguments are JSON inside JSON, so the escape only becomes a lone
    // surrogate when the adapter decodes the inner document.
    args: '{"url":"https://example.com","note":"cut \\ud83d here","k\\ud83d":"📦"}',
  });

  const { sessions } = assembleUsf(parseOnly(providerFor(home)));
  const text = JSON.stringify(sessions[0].session);
  assert.doesNotMatch(text, /\\ud[89a-f]/i, 'JSON.stringify escapes only lone surrogates');
  assert.match(text, /an intact 📦 emoji/, 'valid pairs are kept');
  assert.match(text, /cut \uFFFD here/);
  assert.match(text, /Auto review of tool/);
});

test('CLI: remote sync completes when the newest session holds a lone surrogate, and older sessions still sync', async () => {
  await withServer(async ({ home, dataDir, target }) => {
    writePersistedRemoteConfig({ url: target.url, auth_mode: 'private', token: target.token, autostart: false }, dataDir);
    writeSession(home, 'good', { text: 'healthyneedle', resultText: 'ok', mtime: 1753005700 });
    writeSession(home, 'bad', { text: 'damagedneedle', resultText: realJsonParseError(), mtime: 1753009999 });

    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'remote', 'sync'], {
        cwd: repoRoot,
        env: cliEnv({ home, env: { HOME: home, USERPROFILE: home, OBELISK_HOME: dataDir, DSH_HOME: join(home, '.dsh') } }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const stats = JSON.parse(result.stdout);
    assert.equal(stats.sessionsSynced, 2);
    assert.equal(stats.sessionsSkipped, 0);
    for (const needle of ['healthyneedle', 'damagedneedle']) {
      assert.equal((await remoteSearch({ target, dataDir, text: needle })).length, 1, needle);
    }
  });
});

test('one session that cannot be assembled is reported and retried without blocking the others', async () => {
  await withServer(async ({ home, dataDir, target }) => {
    writeSession(home, 'good', { text: 'healthyneedle', resultText: 'ok', mtime: 1753005700 });
    const badPath = writeSession(home, 'bad', { text: 'damagedneedle', resultText: 'ok', mtime: 1753009999 });
    const base = providerFor(home);
    let damaged = true;
    // Stands in for any adapter that still emits text USF rejects.
    const provider = {
      ...base,
      *parse(unit, cursor) {
        const records = base.parse(unit, cursor);
        for (;;) {
          const step = records.next();
          if (step.done) return step.value;
          yield damaged && unit.key === badPath && step.value.kind === 'message' && step.value.text
            ? { ...step.value, text: `${step.value.text} \uD83D` }
            : step.value;
        }
      },
    };
    const failures = [];
    const sync = () => runRemoteSyncOnce({
      target, dataDir, homeDir: home, providerRegistry: createProviderRegistry([provider]),
      onSessionError: (failure) => failures.push(failure),
    });
    const storedCursor = () => {
      const db = new DatabaseSync(join(dataDir, 'sync-state.sqlite'), { readOnly: true });
      try {
        return db.prepare('SELECT 1 FROM sync_cursors WHERE unit_key = ?').get(badPath);
      } finally {
        db.close();
      }
    };

    const first = await sync();
    assert.equal(first.sessionsSynced, 1);
    assert.equal(first.sessionsSkipped, 1);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].provider, 'deepseek');
    assert.match(failures[0].sessionId, /bad/);
    assert.match(String(failures[0].error), /lone UTF-16 surrogate/);
    assert.equal(storedCursor(), undefined, 'a skipped session is never recorded as synced');
    assert.equal((await remoteSearch({ target, dataDir, text: 'healthyneedle' })).length, 1);

    // The file did not change, so only the missing cursor can bring it back.
    damaged = false;
    const second = await sync();
    assert.equal(second.sessionsSynced, 1, 'healthy sessions are not uploaded again');
    assert.equal(second.sessionsSkipped, 0);
    assert.ok(storedCursor());
    assert.equal((await remoteSearch({ target, dataDir, text: 'damagedneedle' })).length, 1);

    // A session that breaks after it was synced keeps its last good remote copy.
    damaged = true;
    writeSession(home, 'bad', { text: 'rewrittenneedle', resultText: 'ok', mtime: 1753019999 });
    const third = await sync();
    assert.equal(third.sessionsSynced, 0);
    assert.equal(third.sessionsSkipped, 1);
    assert.equal(third.deletionsSent, 0);
    assert.equal((await remoteSearch({ target, dataDir, text: 'damagedneedle' })).length, 1);

    damaged = false;
    assert.equal((await sync()).sessionsSynced, 1);
    assert.equal((await remoteSearch({ target, dataDir, text: 'rewrittenneedle' })).length, 1);
    assert.equal((await sync()).sessionsSynced, 0, 'sync converges');
  });
});
