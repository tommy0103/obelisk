// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import {
  normalizeAndValidateRemoteUrl,
  resolveActiveRemoteTarget,
  writePersistedRemoteConfig,
} from '../packages/core/src/remote-config.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { createClaudeProvider } from '../packages/core/src/providers/claude.ts';
import { createCodexProvider } from '../packages/core/src/providers/codex.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import { cliEntry, cliEnv, repoRoot } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function createIsolatedRegistryForHome(home) {
  return createBuiltinProviderRegistry(
    {
      claude: join(home, '.claude'),
      codex: join(home, '.codex'),
      pi: join(home, '.pi', 'agent', 'sessions'),
      omp: join(home, '.omp', 'agent', 'sessions'),
      deepseek: join(home, '.dsh', 'sessions'),
      dsbot: join(home, '.dsbot', 'sessions'),
      kimi: join(home, '.kimi'),
      antigravity: join(home, '.gemini', 'antigravity'),
      'antigravity-cli': join(home, '.ag-cli'),
      'codexhost-antigravity': join(home, '.codexhost'),
      copilot: join(home, '.copilot'),
      hermes: join(home, '.hermes'),
      opencode: join(home, '.opencode'),
      kiro: join(home, '.kiro'),
      minimax: join(home, '.minimax'),
      devin: join(home, '.devin'),
      zcode: join(home, '.zcode'),
    },
    { homeDir: home, cwd: home },
  );
}

function runCliAsync(args, { home, env = {}, cwd = repoRoot } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', cliEntry, ...args],
      {
        cwd,
        env: cliEnv({ home, env }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function makeEnvForHome(home, extra = {}) {
  return {
    HOME: home,
    USERPROFILE: home,
    OBELISK_HOME: join(home, '.obelisk'),
    CODEX_HOME: join(home, '.codex'),
    DSH_HOME: join(home, '.dsh'),
    HERMES_HOME: join(home, '.hermes'),
    CODEXHOST_DATA_DIR: join(home, '.codexhost'),
    ...extra,
  };
}

test('normalizeAndValidateRemoteUrl enforces https:// on public hosts while allowing http:// on Tailscale and private LANs', () => {
  assert.equal(normalizeAndValidateRemoteUrl('http://127.0.0.1:7432/'), 'http://127.0.0.1:7432');
  assert.equal(normalizeAndValidateRemoteUrl('http://100.90.1.2:7432'), 'http://100.90.1.2:7432');
  assert.equal(normalizeAndValidateRemoteUrl('http://192.168.1.50:7432'), 'http://192.168.1.50:7432');
  assert.equal(normalizeAndValidateRemoteUrl('https://obelisk.example.com:7432/'), 'https://obelisk.example.com:7432');

  assert.throws(
    () => normalizeAndValidateRemoteUrl('http://8.8.8.8:7432'),
    /https:\/\/|public/i,
  );
  assert.throws(
    () => normalizeAndValidateRemoteUrl('http://obelisk.example.com:7432'),
    /https:\/\/|public/i,
  );
  assert.equal(
    normalizeAndValidateRemoteUrl('http://obelisk.example.com:7432', { allowInsecureHttp: true }),
    'http://obelisk.example.com:7432',
  );
});

test('multi-machine remote-primary sync, tombstone preservation, CAS spill, Bulk Lane chunking, cross-machine attune/raw, trace RPCs, --local bypass, and fail-closed errors', async () => {
  const serverHome = makeTempDir('obelisk-srv-home-');
  const serverDataDir = join(serverHome, '.obelisk');
  const srv = await startObeliskServer({
    dataDir: serverDataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const machineAHome = makeTempDir('obelisk-client-a-');
  const machineADataDir = join(machineAHome, '.obelisk');
  const machineBHome = makeTempDir('obelisk-client-b-');
  const machineBDataDir = join(machineBHome, '.obelisk');

  try {
    const token = srv.issuedToken;
    assert.ok(token);

    // Bind Machine A and Machine B to the central server.
    for (const [dataDir, name] of [
      [machineADataDir, 'Laptop-A'],
      [machineBDataDir, 'Workstation-B'],
    ]) {
      writePersistedRemoteConfig(
        {
          url: srv.baseUrl,
          auth_mode: 'private',
          token,
          autostart: false,
        },
        dataDir,
      );
      const target = resolveActiveRemoteTarget({ dataDir, env: {} });
      assert.ok(target);
      const reg = await registerRemoteMachine({ target, dataDir, machineName: name });
      assert.equal(reg.machine.machine_name, name);
    }

    // 1. Seed a Claude transcript on Machine A with multiple turns (including a turn > CAS spill threshold when custom threshold or large text, plus invocation nonce)
    const projPathA = join(machineAHome, 'workspace', 'quiet-zero');
    mkdirSync(projPathA, { recursive: true });
    const claudeProjDirA = join(machineAHome, '.claude', 'projects', '-workspace-quiet-zero');
    mkdirSync(claudeProjDirA, { recursive: true });
    const transcriptA = join(claudeProjDirA, 'ses-alpha.jsonl');
    const nowIso = new Date().toISOString();

    writeFileSync(
      transcriptA,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'ma-u1',
          sessionId: 'ses-alpha',
          cwd: projPathA,
          timestamp: nowIso,
          message: {
            role: 'user',
            content: 'Investigate stateful sync protocol obq-live-nonce-a1',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'ma-a1',
          parentUuid: 'ma-u1',
          sessionId: 'ses-alpha',
          cwd: projPathA,
          timestamp: nowIso,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Stateful previous_head reduces sync headers to O(1).' }],
          },
        }),
      ].join('\n') + '\n',
    );

    // Verify Machine A has NO local obelisk.sqlite — running `--search` via CLI automatically flushes Fast Lane and queries remote!
    const searchCliA = await runCliAsync(
      ['--search', 'previous_head', '--nonce', 'obq-live-nonce-a1'],
      {
        home: machineAHome,
        cwd: projPathA,
        env: makeEnvForHome(machineAHome),
      },
    );
    assert.equal(searchCliA.status, 0, searchCliA.stderr || searchCliA.stdout);
    assert.equal(existsSync(join(machineADataDir, 'obelisk.sqlite')), false);
    assert.equal(existsSync(join(machineADataDir, 'sync-state.sqlite')), true);

    const searchHitsA = JSON.parse(searchCliA.stdout);
    assert.equal(searchHitsA.length, 1);
    assert.equal(searchHitsA[0].session.is_invoking, true);
    assert.match(searchHitsA[0].session.id, /^m_[0-9a-f]{32}@ses-alpha$/);
    const scopedAlphaId = searchHitsA[0].session.id;

    // 2. Delete Machine A's local `.jsonl` file (simulating harness 30-day cleanup) and run sync!
    //    Per ADR-0019 §3, tombstone cleanup MUST NOT delete the session from the remote store!
    unlinkSync(transcriptA);
    const targetA = resolveActiveRemoteTarget({ dataDir: machineADataDir, env: {} });
    await runRemoteSyncOnce({
      target: targetA,
      dataDir: machineADataDir,
      homeDir: machineAHome,
      providerRegistry: createIsolatedRegistryForHome(machineAHome),
    });

    // 3. Machine B queries the session pushed by Machine A (even though Machine A deleted its local `.jsonl`!)
    const queryFileB = join(machineBHome, 'q-from-b.mjs');
    writeFileSync(
      queryFileB,
      `
        const rows = sessions();
        const full = raw(${JSON.stringify(`${scopedAlphaId}:ma-a1`)});
        return {
          ids: rows.map(r => r.id),
          machineNames: rows.map(r => r.machine_name),
          rawContent: JSON.parse(full.text).content,
        };
      `,
    );
    const queryCliB = await runCliAsync(['--query', queryFileB], {
      home: machineBHome,
      env: makeEnvForHome(machineBHome),
    });
    assert.equal(queryCliB.status, 0, queryCliB.stderr || queryCliB.stdout);
    assert.equal(existsSync(join(machineBDataDir, 'obelisk.sqlite')), false);
    const queryOutB = JSON.parse(queryCliB.stdout);
    assert.deepEqual(queryOutB.ids, [scopedAlphaId]);
    assert.deepEqual(queryOutB.machineNames, ['Laptop-A']);
    assert.equal(queryOutB.rawContent, 'Stateful previous_head reduces sync headers to O(1).');

    // 4. Machine A runs `obelisk --attune` referencing a local `.md` file on Machine A;
    //    Machine B immediately reads the full Markdown text via `raw(memId)` and `memories({ includeContent: true })`!
    const notePathA = join(projPathA, 'sync-decision.md');
    const noteMarkdown = '# Sync Decision\n\nKeep 24h hot tail turns in sync-state.sqlite and prune older blobs.\n';
    writeFileSync(notePathA, noteMarkdown);
    const attuneScriptA = join(machineAHome, 'attune-a.mjs');
    writeFileSync(
      attuneScriptA,
      `
        return remember({
          path: 'sync-decision.md',
          session_id: 'ses-alpha',
          summary: 'Prune hot tail turn blobs after 24 hours in sync-state.sqlite',
        });
      `,
    );
    const attuneCliA = await runCliAsync(['--attune', attuneScriptA], {
      home: machineAHome,
      cwd: projPathA,
      env: makeEnvForHome(machineAHome),
    });
    assert.equal(attuneCliA.status, 0, attuneCliA.stderr || attuneCliA.stdout);
    const createdMem = JSON.parse(attuneCliA.stdout);
    assert.match(createdMem.id, /^mem-/);

    const memQueryB = join(machineBHome, 'q-mem-b.mjs');
    writeFileSync(
      memQueryB,
      `
        const mems = memories({ includeContent: true });
        const byRaw = raw(${JSON.stringify(createdMem.id)});
        return { count: mems.length, inline: mems[0].content, viaRaw: byRaw.text };
      `,
    );
    const memCliB = await runCliAsync(['--query', memQueryB], {
      home: machineBHome,
      env: makeEnvForHome(machineBHome),
    });
    assert.equal(memCliB.status, 0, memCliB.stderr || memCliB.stdout);
    assert.deepEqual(JSON.parse(memCliB.stdout), {
      count: 1,
      inline: noteMarkdown,
      viaRaw: noteMarkdown,
    });

    // 5. Bulk Lane chunking + CAS spill test via low thresholds on Machine B:
    const claudeProjDirB = join(machineBHome, '.claude', 'projects', '-workspace-bulk');
    mkdirSync(claudeProjDirB, { recursive: true });
    const bulkTranscriptB = join(claudeProjDirB, 'ses-bulk.jsonl');
    const bulkLines = [];
    for (let i = 1; i <= 6; i++) {
      const uid = `mb-u${i}`;
      const aid = `mb-a${i}`;
      const prev = i === 1 ? null : `mb-a${i - 1}`;
      const repeatCount = i >= 5 ? 10000 : 4500;
      bulkLines.push(
        JSON.stringify({
          type: 'user',
          uuid: uid,
          ...(prev ? { parentUuid: prev } : {}),
          sessionId: 'ses-bulk',
          cwd: '/workspace/bulk',
          timestamp: `2026-12-25T09:0${i}:00.000Z`,
          message: { role: 'user', content: `Bulk prompt ${i}` },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: aid,
          parentUuid: uid,
          sessionId: 'ses-bulk',
          cwd: '/workspace/bulk',
          timestamp: `2026-12-25T09:0${i}:05.000Z`,
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `Bulk-Reply-${i}-` + 'P'.repeat(repeatCount) }],
          },
        }),
      );
    }
    writeFileSync(bulkTranscriptB, bulkLines.join('\n') + '\n');

    const targetB = resolveActiveRemoteTarget({ dataDir: machineBDataDir, env: {} });
    const syncStatsB = await runRemoteSyncOnce({
      target: targetB,
      dataDir: machineBDataDir,
      homeDir: machineBHome,
      providerRegistry: createIsolatedRegistryForHome(machineBHome),
      fastLaneMaxBytes: 10 * 1024, // Classify >= 10 KiB session into Bulk Lane
      bulkChunkTargetBytes: 10 * 1024, // Force multi-chunk progressive Bulk Lane push!
      casRawTurnSpillBytes: 8 * 1024, // Turns 5 & 6 (> 8 KiB) spill to streaming CAS /v1/blobs/:sha256!
    });
    assert.ok(syncStatsB.chunksPushed >= 2);
    assert.equal(syncStatsB.casBlobsUploaded, 2);

    // 6. Remote `trace export` and `trace import` via CLI!
    const exportedCliB = await runCliAsync(
      ['trace', 'export', '--session-id', scopedAlphaId, '--format', 'usf'],
      {
        home: machineBHome,
        env: makeEnvForHome(machineBHome),
      },
    );
    assert.equal(exportedCliB.status, 0, exportedCliB.stderr || exportedCliB.stdout);
    const exportedUsf = JSON.parse(exportedCliB.stdout);
    assert.equal(exportedUsf.session.id, scopedAlphaId);

    const extUsfPath = join(machineBHome, 'external-import.usf.json');
    writeFileSync(
      extUsfPath,
      JSON.stringify({
        session: {
          usf: 1,
          id: 'cli-remote-imported-1',
          harness: { name: 'pi' },
          turns: [],
        },
      }),
    );
    const importCliB = await runCliAsync(['trace', 'import', extUsfPath], {
      home: machineBHome,
      env: makeEnvForHome(machineBHome),
    });
    assert.equal(importCliB.status, 0, importCliB.stderr || importCliB.stdout);
    assert.deepEqual(JSON.parse(importCliB.stdout).importedSessions, ['cli-remote-imported-1']);

    // Explicit non-tombstone provider retraction deletes ONLY that machine's own remote session!
    const customRetractRegistry = {
      list: () => [
        {
          name: 'custom-retract',
          retired: false,
          descriptor: { id: 'custom-retract', name: 'Custom', defaultRoot: machineBHome },
          watchTargets: () => [],
          discover: () => [
            {
              key: 'retract-unit-1',
              sessionId: '',
              retractSessionIds: ['ses-bulk', scopedAlphaId], // attempts to retract own `ses-bulk` + Machine A's `ses-alpha`
              meta: { mode: 'guardian-retract' }, // non-tombstone!
            },
          ],
          parse() {
            return { next: () => ({ done: true, value: '1:1' }) };
          },
        },
      ],
    };
    const retractStats = await runRemoteSyncOnce({
      target: targetB,
      dataDir: machineBDataDir,
      homeDir: machineBHome,
      providerRegistry: customRetractRegistry,
    });
    // Machine B's `ses-bulk` is deleted on remote, while Machine A's `ses-alpha` is untouched!
    assert.equal(retractStats.deletionsSent, 1);
    const afterRetractQ = join(machineBHome, 'q-after-retract.mjs');
    writeFileSync(afterRetractQ, 'return sessions().map(s => s.id).sort();');
    const afterRetractCli = await runCliAsync(['--query', afterRetractQ], {
      home: machineBHome,
      env: makeEnvForHome(machineBHome),
    });
    assert.equal(afterRetractCli.status, 0, afterRetractCli.stderr || afterRetractCli.stdout);
    assert.deepEqual(JSON.parse(afterRetractCli.stdout), ['cli-remote-imported-1', scopedAlphaId].sort());

    // 7. `--local` flag forces local obelisk.sqlite without hitting remote!
    const localQueryB = join(machineBHome, 'q-local.mjs');
    writeFileSync(localQueryB, 'return sessions().length;');
    const localResB = await runCliAsync(['--local', '--query', localQueryB], {
      home: machineBHome,
      env: makeEnvForHome(machineBHome),
    });
    assert.equal(localResB.status, 0, localResB.stderr || localResB.stdout);
    // Only Machine B's own local `ses-bulk.jsonl` exists on Machine B's local disk (not Machine A's `ses-alpha`!).
    assert.equal(JSON.parse(localResB.stdout), 1);
  } finally {
    await srv.close();
  }

  // 8. After server stops, remote-primary CLI MUST fail closed with Tier 1 JSON `{ error, stack }` (never silently read local DB)!
  const offlineQueryB = join(machineBHome, 'q-offline.mjs');
  writeFileSync(offlineQueryB, 'return sessions().length;');
  const offlineRes = await runCliAsync(['--query', offlineQueryB], {
    home: machineBHome,
    env: makeEnvForHome(machineBHome),
  });
  assert.equal(offlineRes.status, 1);
  const offlineErr = JSON.parse(offlineRes.stdout);
  assert.match(offlineErr.error, /remote|connect|fetch|unreachable|ECONNREFUSED/i);
  assert.equal(typeof offlineErr.stack, 'string');
});

test('remote sync folds single-unit Codex and Claude appends incrementally with hot tail state matching a fresh full sync', async () => {
  const serverHome = makeTempDir('obelisk-inc-srv-');
  const srv = await startObeliskServer({
    dataDir: join(serverHome, '.obelisk'),
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const clientHome = makeTempDir('obelisk-inc-cli-');
  const clientDataDir = join(clientHome, '.obelisk');
  const codexRoot = join(clientHome, '.codex');
  const claudeRoot = join(clientHome, '.claude');
  const codexDay = join(codexRoot, 'sessions', '2026', '12', '30');
  const claudeProj = join(claudeRoot, 'projects', '-tmp-inc-demo');
  mkdirSync(codexDay, { recursive: true });
  mkdirSync(claudeProj, { recursive: true });

  try {
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: clientDataDir, machineName: 'Inc-Client' });

    const codexRawId = '019f6000-0000-7000-8000-000000000001';
    const codexFile = join(codexDay, `rollout-2026-12-30T10-00-00-${codexRawId}.jsonl`);
    writeFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'session_meta',
          timestamp: '2026-12-30T10:00:00.000Z',
          payload: { id: codexRawId, timestamp: '2026-12-30T10:00:00.000Z', cwd: '/tmp/inc-demo' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-30T10:00:01.000Z',
          payload: { type: 'user_message', message: 'initial codex prompt' },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-30T10:00:02.000Z',
          payload: { type: 'agent_message', message: 'initial codex reply' },
        }),
      ].join('\n') + '\n',
    );

    const claudeFile = join(claudeProj, 'ses-inc-claude.jsonl');
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'cu-1',
          sessionId: 'ses-inc-claude',
          cwd: '/tmp/inc-demo',
          timestamp: '2026-12-30T10:00:00.000Z',
          message: { role: 'user', content: 'claude turn 1' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'ca-1',
          parentUuid: 'cu-1',
          sessionId: 'ses-inc-claude',
          cwd: '/tmp/inc-demo',
          timestamp: '2026-12-30T10:00:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'claude reply 1' }] },
        }),
      ].join('\n') + '\n',
    );

    const baseCodex = createCodexProvider({ rootDir: codexRoot });
    const baseClaude = createClaudeProvider({ rootDir: claudeRoot });
    const parseEvents = [];
    const wrap = (provider) => ({
      ...provider,
      parse(unit, cursor) {
        parseEvents.push({ provider: provider.name, key: unit.key, hasCursor: cursor !== null });
        return provider.parse(unit, cursor);
      },
    });
    const wrappedCodex = wrap(baseCodex);
    const wrappedClaude = wrap(baseClaude);
    const registry = {
      list: () => [wrappedCodex, wrappedClaude],
      get: (name) => (name === 'codex' ? wrappedCodex : name === 'claude' ? wrappedClaude : undefined),
    };

    const initial = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      lane: 'all',
    });
    assert.equal(initial.sessionsSynced, 2);

    const readSessionState = (sessionId) => {
      const db = new DatabaseSync(join(clientDataDir, 'sync-state.sqlite'), { readOnly: true });
      try {
        return db
          .prepare('SELECT head_id, turn_ids_json, hot_turns_blob, hot_codec FROM synced_sessions WHERE session_id = ?')
          .get(sessionId);
      } finally {
        db.close();
      }
    };

    const codexSid = `codex:${codexRawId}`;
    const initCodexState = readSessionState(codexSid);
    assert.ok(initCodexState?.hot_turns_blob instanceof Uint8Array);
    assert.ok(initCodexState.hot_turns_blob.byteLength > 0);

    // Append tool_call then tool_result in separate sync ticks, then a new turn, then a no-op event.
    parseEvents.length = 0;
    appendFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-30T10:01:00.000Z',
          payload: { type: 'user_message', message: 'run a tool in turn 2' },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-30T10:01:01.000Z',
          payload: {
            type: 'function_call',
            name: 'shell',
            call_id: 'call_inc_1',
            arguments: JSON.stringify({ command: 'echo ok' }),
          },
        }),
      ].join('\n') + '\n',
    );
    const stepToolCall = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [codexFile],
      lane: 'all',
    });
    assert.equal(stepToolCall.sessionsSynced, 1);
    assert.equal(stepToolCall.chunksPushed, 1);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'codex').map((e) => e.hasCursor),
      [true],
      'Live Codex append must parse incrementally with stored cursor',
    );

    parseEvents.length = 0;
    appendFileSync(
      codexFile,
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-30T10:01:02.000Z',
          payload: {
            type: 'function_call_output',
            call_id: 'call_inc_1',
            output: 'ok\n',
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-30T10:01:03.000Z',
          payload: { type: 'agent_message', message: 'tool finished cleanly' },
        }),
      ].join('\n') + '\n',
    );
    const stepToolResult = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [codexFile],
      lane: 'all',
    });
    assert.equal(stepToolResult.sessionsSynced, 1);
    assert.equal(stepToolResult.chunksPushed, 1);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'codex').map((e) => e.hasCursor),
      [true],
      'Tool result + assistant reply append must fold onto cached tail turn without full re-parse',
    );

    // Append a real non-null Codex token_count event in a separate tick (re-emits assistant UUID
    // with usage), verify incremental cursor usage (no full re-parse) and exact token persistence.
    parseEvents.length = 0;
    appendFileSync(
      codexFile,
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-30T10:01:04.000Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 112,
              cached_input_tokens: 12,
              output_tokens: 7,
              reasoning_output_tokens: 2,
            },
          },
        },
      }) + '\n',
    );
    const stepUsage = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [codexFile],
      lane: 'all',
    });
    assert.equal(stepUsage.sessionsSynced, 1);
    assert.equal(stepUsage.chunksPushed, 1);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'codex').map((e) => e.hasCursor),
      [true],
      'Codex token_count usage update must fold incrementally onto tail turn without full re-parse',
    );

    // Append a true no-op non-message event and confirm 0 chunks pushed and cursor-only advance.
    parseEvents.length = 0;
    appendFileSync(
      codexFile,
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-30T10:01:05.000Z',
        payload: { type: 'token_count', info: null },
      }) + '\n',
    );
    const stepNoop = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [codexFile],
      lane: 'all',
    });
    assert.equal(stepNoop.sessionsSynced, 0);
    assert.equal(stepNoop.chunksPushed, 0);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'codex').map((e) => e.hasCursor),
      [true],
    );

    // Prune Codex hot_turns_blob (simulating >24h idle archive), then update session_index.jsonl
    // title: metadataOnly path must push a 0-turn metadata patch using stored cursor without full re-parse!
    const pruneDb = new DatabaseSync(join(clientDataDir, 'sync-state.sqlite'));
    try {
      pruneDb
        .prepare('UPDATE synced_sessions SET hot_turns_blob = NULL, hot_codec = NULL WHERE session_id = ?')
        .run(codexSid);
    } finally {
      pruneDb.close();
    }
    parseEvents.length = 0;
    const sessionIndexPath = join(codexRoot, 'session_index.jsonl');
    writeFileSync(
      sessionIndexPath,
      JSON.stringify({
        id: codexRawId,
        thread_name: 'Renamed Codex Thread Title',
        updated_at: '2026-12-30T10:01:30.000Z',
      }) + '\n',
    );
    const stepMetaOnly = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [sessionIndexPath],
      lane: 'all',
    });
    assert.equal(stepMetaOnly.sessionsSynced, 1);
    assert.equal(stepMetaOnly.chunksPushed, 1);
    assert.equal(stepMetaOnly.turnsWritten, 0);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'codex').map((e) => e.hasCursor),
      [true],
      'Codex metadataOnly update after 24h hot-tail pruning must not trigger full re-parse',
    );
    const srvDbTitle = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'), {
      readOnly: true,
    });
    try {
      const titleRow = srvDbTitle
        .prepare("SELECT title FROM sessions WHERE id LIKE ? LIMIT 1")
        .get(`%@${codexSid}`);
      assert.equal(titleRow?.title, 'Renamed Codex Thread Title');
    } finally {
      srvDbTitle.close();
    }

    // Append a second turn to Claude and verify incremental cursor usage.
    parseEvents.length = 0;
    appendFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'cu-2',
          parentUuid: 'ca-1',
          sessionId: 'ses-inc-claude',
          cwd: '/tmp/inc-demo',
          timestamp: '2026-12-30T10:02:00.000Z',
          message: { role: 'user', content: 'claude turn 2' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'ca-2',
          parentUuid: 'cu-2',
          sessionId: 'ses-inc-claude',
          cwd: '/tmp/inc-demo',
          timestamp: '2026-12-30T10:02:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'claude reply 2' }] },
        }),
      ].join('\n') + '\n',
    );
    const stepClaude = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(stepClaude.sessionsSynced, 1);
    assert.equal(stepClaude.chunksPushed, 1);
    assert.deepEqual(
      parseEvents.filter((e) => e.provider === 'claude').map((e) => e.hasCursor),
      [true],
      'Live Claude append must parse incrementally with stored cursor',
    );

    // Verify server SQLite persisted the Codex token_count usage values BEFORE running full rebuild!
    const srvDb = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      const usageRow = srvDb
        .prepare(
          "SELECT input_tokens, output_tokens FROM messages WHERE text = 'tool finished cleanly' LIMIT 1",
        )
        .get();
      assert.equal(usageRow?.input_tokens, 112);
      assert.equal(usageRow?.output_tokens, 7);
    } finally {
      srvDb.close();
    }

    // Verify incremental head_id & turn_ids match a fresh `--full` rebuild bit-for-bit!
    const incCodexState = readSessionState(codexSid);
    const incClaudeState = readSessionState('ses-inc-claude');

    const fullVerify = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      full: true,
      lane: 'all',
    });
    assert.equal(fullVerify.sessionsSynced, 2);

    const fullCodexState = readSessionState(codexSid);
    const fullClaudeState = readSessionState('ses-inc-claude');
    assert.equal(incCodexState.head_id, fullCodexState.head_id);
    assert.equal(incCodexState.turn_ids_json, fullCodexState.turn_ids_json);
    assert.equal(incClaudeState.head_id, fullClaudeState.head_id);
    assert.equal(incClaudeState.turn_ids_json, fullClaudeState.turn_ids_json);
  } finally {
    await srv.close();
  }
});

test('remote sync falls back cleanly to full assembly on cross-turn parent references and server head divergence self-heal', async () => {
  const serverHome = makeTempDir('obelisk-fb-srv-');
  const srv = await startObeliskServer({
    dataDir: join(serverHome, '.obelisk'),
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const clientHome = makeTempDir('obelisk-fb-cli-');
  const clientDataDir = join(clientHome, '.obelisk');
  const claudeRoot = join(clientHome, '.claude');
  const claudeProj = join(claudeRoot, 'projects', '-tmp-fb-demo');
  mkdirSync(claudeProj, { recursive: true });

  try {
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: clientDataDir, machineName: 'Fallback-Client' });

    const claudeFile = join(claudeProj, 'ses-fb.jsonl');
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          type: 'user',
          uuid: 'fb-u1',
          sessionId: 'ses-fb',
          cwd: '/tmp/fb-demo',
          timestamp: '2026-12-30T10:00:00.000Z',
          message: { role: 'user', content: 'turn 1' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'fb-a1',
          parentUuid: 'fb-u1',
          sessionId: 'ses-fb',
          cwd: '/tmp/fb-demo',
          timestamp: '2026-12-30T10:00:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'fb-u2',
          parentUuid: 'fb-a1',
          sessionId: 'ses-fb',
          cwd: '/tmp/fb-demo',
          timestamp: '2026-12-30T10:01:00.000Z',
          message: { role: 'user', content: 'turn 2' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'fb-a2',
          parentUuid: 'fb-u2',
          sessionId: 'ses-fb',
          cwd: '/tmp/fb-demo',
          timestamp: '2026-12-30T10:01:01.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] },
        }),
      ].join('\n') + '\n',
    );

    const baseClaude = createClaudeProvider({ rootDir: claudeRoot });
    const parseCalls = [];
    const wrappedClaude = {
      ...baseClaude,
      parse(unit, cursor) {
        parseCalls.push(cursor !== null);
        return baseClaude.parse(unit, cursor);
      },
    };
    const registry = {
      list: () => [wrappedClaude],
      get: (name) => (name === 'claude' ? wrappedClaude : undefined),
    };

    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      lane: 'all',
    });

    // 1. Append a turn branching back to turn 1 (`parentUuid: 'fb-a1'`, outside cached tail turn 2).
    parseCalls.length = 0;
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'user',
        uuid: 'fb-u3',
        parentUuid: 'fb-a1',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:02:00.000Z',
        message: { role: 'user', content: 'branched turn 3' },
      }) + '\n',
    );
    const branchRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(branchRes.sessionsSynced, 1);
    // Tried incremental first, detected unresolved external parent, fell back to full parse.
    assert.deepEqual(parseCalls, [true, false]);

    // 2. Simulate server-side divergence (delete server session while client hot_turns_blob &
    //    head_id stay valid): client takes incremental fast path first, hits
    //    `previous_head_not_found`, lazily falls back to full assembly (`[true, false]`), and
    //    self-heals via envelope.
    const srvDbBeforeHeal = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'));
    try {
      srvDbBeforeHeal.exec("DELETE FROM usf_turns; DELETE FROM usf_sessions; DELETE FROM messages; DELETE FROM sessions;");
    } finally {
      srvDbBeforeHeal.close();
    }
    parseCalls.length = 0;
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        uuid: 'fb-a3',
        parentUuid: 'fb-u3',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:02:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'reply 3' }] },
      }) + '\n',
    );
    const healRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(healRes.sessionsSynced, 1);
    assert.equal(healRes.chunksPushed, 2, 'Initial patch rejection + self-heal envelope');
    assert.deepEqual(
      parseCalls,
      [true, false],
      'Incremental patch must run first and lazily fall back to full parse on server head mismatch',
    );

    // 3. Same-inode mid-file equal-length rewrite + append on a >12 KiB Claude file must be
    //    caught by full-prefix SHA-256 verification and fall back to full parse.
    const padA = 'A'.repeat(5000);
    const padB = 'B'.repeat(5000);
    const largeOriginal = [
      JSON.stringify({
        type: 'user',
        uuid: 'fb-u1',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:00:00.000Z',
        message: { role: 'user', content: `head ${padA}` },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'fb-a1',
        parentUuid: 'fb-u1',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'MIDDLE_ORIGINAL_MARKER' }] },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'fb-u2',
        parentUuid: 'fb-a1',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:01:00.000Z',
        message: { role: 'user', content: `tail ${padB}` },
      }),
    ];
    writeFileSync(claudeFile, largeOriginal.join('\n') + '\n');
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });

    parseCalls.length = 0;
    const midMutated = [
      largeOriginal[0],
      largeOriginal[1].replace('MIDDLE_ORIGINAL_MARKER', 'MIDDLE_MUTATED__MARKER'),
      largeOriginal[2],
      JSON.stringify({
        type: 'assistant',
        uuid: 'fb-a2',
        parentUuid: 'fb-u2',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:01:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'appended after mid edit' }] },
      }),
    ];
    writeFileSync(claudeFile, midMutated.join('\n') + '\n');
    const rewriteRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(rewriteRes.sessionsSynced, 1);
    assert.deepEqual(
      parseCalls,
      [false],
      'Mid-file equal-length rewrite + append on >12 KiB file must bypass incremental cursor',
    );
    const srvDbAfterRewrite = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'), {
      readOnly: true,
    });
    try {
      const hit = srvDbAfterRewrite
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE text = 'MIDDLE_MUTATED__MARKER'")
        .get();
      assert.equal(hit?.c, 1);
    } finally {
      srvDbAfterRewrite.close();
    }

    // 3b. Missing prefix BLOB on server + multi-chunk self-heal: delete turn 0's usf_turns row
    //     on server while keeping manifest intact, append a new turn, force multi-chunk heal, and
    //     confirm server restores the missing BLOB and subsequent append succeeds cleanly!
    const srvDbMissingBlob = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'));
    try {
      const row = srvDbMissingBlob
        .prepare("SELECT session_id, turn_ids_json FROM usf_sessions WHERE session_id LIKE '%@ses-fb' LIMIT 1")
        .get();
      assert.ok(row);
      const tIds = JSON.parse(String(row.turn_ids_json));
      assert.ok(tIds.length >= 2);
      srvDbMissingBlob
        .prepare('DELETE FROM usf_turns WHERE session_id = ? AND turn_id = ?')
        .run(row.session_id, tIds[0]);
    } finally {
      srvDbMissingBlob.close();
    }
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'user',
        uuid: 'fb-u4',
        parentUuid: 'fb-a2',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:03:00.000Z',
        message: { role: 'user', content: 'trigger missing prefix blob self-heal' },
      }) + '\n',
    );
    const healBlobRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      bulkChunkTargetBytes: 1200,
      lane: 'all',
    });
    assert.equal(healBlobRes.sessionsSynced, 1);
    // Follow-up append MUST succeed in 1 chunk with zero missing_turn_refs!
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'assistant',
        uuid: 'fb-a4',
        parentUuid: 'fb-u4',
        sessionId: 'ses-fb',
        cwd: '/tmp/fb-demo',
        timestamp: '2026-12-30T10:03:01.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'post-heal append ok' }] },
      }) + '\n',
    );
    const postHealRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(postHealRes.sessionsSynced, 1);
    assert.equal(postHealRes.chunksPushed, 1, 'Restored prefix BLOB must allow normal 1-chunk patch');

    // 4. Metadata-only change (Claude custom-title with unchanged turns) must publish updated title.
    appendFileSync(
      claudeFile,
      JSON.stringify({
        type: 'custom-title',
        sessionId: 'ses-fb',
        customTitle: 'Updated Remote Session Title',
      }) + '\n',
    );
    const titleRes = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      changedPaths: [claudeFile],
      lane: 'all',
    });
    assert.equal(titleRes.sessionsSynced, 1);
    assert.equal(titleRes.chunksPushed, 1);
    const srvDbAfterTitle = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'), {
      readOnly: true,
    });
    try {
      const sRow = srvDbAfterTitle
        .prepare("SELECT title FROM sessions WHERE id LIKE '%@ses-fb' LIMIT 1")
        .get();
      assert.equal(sRow?.title, 'Updated Remote Session Title');
    } finally {
      srvDbAfterTitle.close();
    }

    const readIds = () => {
      const ro = new DatabaseSync(join(clientDataDir, 'sync-state.sqlite'), { readOnly: true });
      try {
        return ro.prepare('SELECT head_id, turn_ids_json FROM synced_sessions WHERE session_id = ?').get('ses-fb');
      } finally {
        ro.close();
      }
    };
    const afterHeal = readIds();
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: registry,
      full: true,
      lane: 'all',
    });
    const afterFull = readIds();
    assert.equal(afterHeal.head_id, afterFull.head_id);
    assert.equal(afterHeal.turn_ids_json, afterFull.turn_ids_json);
  } finally {
    await srv.close();
  }
});

test('per-cursor index_version prevents repeated full-provider replays when marker is missing or stale and one session fails', async () => {
  const serverHome = makeTempDir('obelisk-marker-loop-srv-');
  const srv = await startObeliskServer({
    dataDir: join(serverHome, '.obelisk'),
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const clientHome = makeTempDir('obelisk-marker-loop-cli-');
  const clientDataDir = join(clientHome, '.obelisk');
  const codexRoot = join(clientHome, '.codex');
  const codexDay = join(codexRoot, 'sessions', '2026', '12', '30');
  mkdirSync(codexDay, { recursive: true });

  try {
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: clientDataDir, machineName: 'Marker-Loop-Client' });

    const rawIds = [
      '019f7000-0000-7000-8000-000000000001',
      '019f7000-0000-7000-8000-000000000002',
      '019f7000-0000-7000-8000-000000000003',
      '019f7000-0000-7000-8000-000000000004',
      '019f7000-0000-7000-8000-000000000005',
    ];
    const failingRawId = rawIds[4];
    for (let i = 0; i < rawIds.length; i++) {
      const id = rawIds[i];
      writeFileSync(
        join(codexDay, `rollout-2026-12-30T10-0${i}-00-${id}.jsonl`),
        [
          JSON.stringify({
            type: 'session_meta',
            timestamp: `2026-12-30T10:0${i}:00.000Z`,
            payload: { id, timestamp: `2026-12-30T10:0${i}:00.000Z`, cwd: '/tmp/marker-loop' },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: `2026-12-30T10:0${i}:01.000Z`,
            payload: { type: 'user_message', message: `hello ${i}` },
          }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: `2026-12-30T10:0${i}:02.000Z`,
            payload: { type: 'agent_message', message: `world ${i}` },
          }),
        ].join('\n') + '\n',
      );
    }

    const baseCodex = createCodexProvider({ rootDir: codexRoot });
    let failTarget = true;
    let activeMarker = '__codex_loop_test_v1__';
    const parsedSessionIds = [];

    const makeRegistry = () => {
      const wrapped = {
        ...baseCodex,
        indexVersionMarker: activeMarker,
        parse(unit, cursor) {
          parsedSessionIds.push(unit.sessionId);
          if (failTarget && unit.sessionId === `codex:${failingRawId}`) {
            throw new Error('simulated permanent session parse failure');
          }
          return baseCodex.parse(unit, cursor);
        },
      };
      return {
        list: () => [wrapped],
        get: (name) => (name === 'codex' ? wrapped : undefined),
      };
    };

    const readMarker = () => {
      const db = new DatabaseSync(join(clientDataDir, 'sync-state.sqlite'), { readOnly: true });
      try {
        return db.prepare("SELECT value FROM sync_meta WHERE key = 'marker:codex'").get()?.value ?? null;
      } finally {
        db.close();
      }
    };

    // Pass 1 (initial backfill): 4 healthy sessions sync, 1 fails -> marker:codex remains absent.
    parsedSessionIds.length = 0;
    const pass1 = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.equal(pass1.sessionsSynced, 4);
    assert.equal(readMarker(), null);

    // Pass 2 (reconcile while marker:codex is still missing): ONLY the 1 failing session is retried;
    // the 4 already-synced healthy sessions must NOT be re-parsed!
    parsedSessionIds.length = 0;
    const pass2 = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.equal(pass2.sessionsSynced, 0);
    assert.deepEqual(
      parsedSessionIds,
      [`codex:${failingRawId}`],
      'Reconcile must not re-parse healthy sessions whose cursor already matches the current marker',
    );
    assert.equal(readMarker(), null);

    // Heal the failing session -> only that 1 session syncs and marker:codex commits v1.
    failTarget = false;
    parsedSessionIds.length = 0;
    const pass3 = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.equal(pass3.sessionsSynced, 1);
    assert.deepEqual(parsedSessionIds, [`codex:${failingRawId}`]);
    assert.equal(readMarker(), '__codex_loop_test_v1__');

    // Bump marker v1 -> v2 while 1 session fails on the first v2 pass:
    // Pass 4 replays all 5 under v2 (4 succeed and stamp v2, 1 fails).
    activeMarker = '__codex_loop_test_v2__';
    failTarget = true;
    parsedSessionIds.length = 0;
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.equal(parsedSessionIds.length, 5);
    assert.equal(readMarker(), '__codex_loop_test_v1__');

    // Pass 5 (retry v2): only the 1 un-migrated session is retried; 4 v2-stamped sessions are skipped.
    parsedSessionIds.length = 0;
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.deepEqual(parsedSessionIds, [`codex:${failingRawId}`]);

    // Once the failing session succeeds, marker:codex advances to v2 cleanly.
    failTarget = false;
    parsedSessionIds.length = 0;
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.deepEqual(parsedSessionIds, [`codex:${failingRawId}`]);
    assert.equal(readMarker(), '__codex_loop_test_v2__');

    // Legacy sync-state migration: drop index_version column by rebuilding pre-migration schema,
    // verify openSyncStateDb adds index_version + backfills from sync_meta marker:codex with 0 replays.
    const migDb = new DatabaseSync(join(clientDataDir, 'sync-state.sqlite'));
    try {
      migDb.exec(`
        CREATE TABLE sync_cursors_old AS
          SELECT unit_key, provider, session_id, cursor, mtime, file_size, updated_at FROM sync_cursors;
        DROP TABLE sync_cursors;
        ALTER TABLE sync_cursors_old RENAME TO sync_cursors;
      `);
    } finally {
      migDb.close();
    }
    parsedSessionIds.length = 0;
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makeRegistry(),
      lane: 'all',
    });
    assert.deepEqual(
      parsedSessionIds,
      [],
      'Migrating pre-index_version sync_cursors with committed marker must backfill without replaying',
    );

    // Incomplete inventory reported by discover() must prevent premature marker commit.
    activeMarker = '__codex_loop_test_v3__';
    const incompleteRegistry = {
      list: () => [
        {
          ...baseCodex,
          indexVersionMarker: activeMarker,
          discover(ctx) {
            ctx.reportIncompleteInventory?.({ path: codexRoot, error: 'simulated partial root' });
            return baseCodex.discover(ctx);
          },
        },
      ],
      get: (name) => (name === 'codex' ? incompleteRegistry.list()[0] : undefined),
    };
    await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: incompleteRegistry,
      lane: 'all',
    });
    assert.equal(
      readMarker(),
      '__codex_loop_test_v2__',
      'Incomplete discovery inventory must withhold advancing sync_meta marker',
    );
  } finally {
    await srv.close();
  }
});

test('same-session delete-session + replacement (Pi rebuild on marker bump) preserves remote session without deleting it', async () => {
  const serverHome = makeTempDir('obelisk-pi-rebuild-srv-');
  const srv = await startObeliskServer({
    dataDir: join(serverHome, '.obelisk'),
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const clientHome = makeTempDir('obelisk-pi-rebuild-cli-');
  const clientDataDir = join(clientHome, '.obelisk');
  const piRoot = join(clientHome, '.pi', 'agent', 'sessions');
  const piDir = join(piRoot, '--tmp-pi-demo--');
  mkdirSync(piDir, { recursive: true });

  try {
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    await registerRemoteMachine({ target, dataDir: clientDataDir, machineName: 'Pi-Rebuild-Client' });

    const piFile = join(piDir, '2026-12-30T10-00-00-000Z_pi-ses-1.jsonl');
    writeFileSync(
      piFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi-ses-1',
          timestamp: '2026-12-30T10:00:00.000Z',
          cwd: '/tmp/pi-demo',
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-30T10:00:01.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'pi rebuild must survive' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-12-30T10:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'pi reply stays intact' }] },
        }),
      ].join('\n') + '\n',
    );

    const basePi = createPiProvider({ rootDir: piRoot });
    let piMarker = '__pi_rebuild_v1__';
    const makePiRegistry = () => {
      const wrapped = { ...basePi, indexVersionMarker: piMarker };
      return { list: () => [wrapped], get: (n) => (n === 'pi' ? wrapped : undefined) };
    };

    const r1 = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makePiRegistry(),
      lane: 'all',
    });
    assert.equal(r1.sessionsSynced, 1);

    // Trigger marker replay: Pi emits `delete-session` followed by identical replacement records.
    piMarker = '__pi_rebuild_v2__';
    const r2 = await runRemoteSyncOnce({
      target,
      dataDir: clientDataDir,
      homeDir: clientHome,
      providerRegistry: makePiRegistry(),
      lane: 'all',
    });
    assert.equal(r2.deletionsSent, 0, 'Same-session replacement must not send a remote deletion');

    const srvDb = new DatabaseSync(join(serverHome, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
    try {
      const count = srvDb
        .prepare("SELECT COUNT(*) AS c FROM messages WHERE text = 'pi rebuild must survive'")
        .get();
      assert.equal(count?.c, 1, 'Remote server must still hold the Pi session after marker replay');
    } finally {
      srvDb.close();
    }
  } finally {
    await srv.close();
  }
});
