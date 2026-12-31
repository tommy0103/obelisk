// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
import { encodeSyncPushBody } from '../packages/core/src/sync-protocol.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { openOpencodeDatabaseWithNodeSqlite } from '../packages/core/src/providers/opencode-node.ts';
import { cliEntry, cliEnv, repoRoot } from './cli-test-helpers.mjs';
import { upstreamMessage, upstreamSession, upstreamStore } from './opencode-test-helpers.mjs';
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
    { homeDir: home, cwd: home, openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite },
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

test('remote sync preserves OpenCode origin.parent across arrival orders, re-syncs parent changes, and rejects malformed sync push origin.parent (#463)', async () => {
  const serverHome = makeTempDir('obelisk-463-sync-srv-');
  const serverDataDir = join(serverHome, '.obelisk');
  const srv = await startObeliskServer({
    dataDir: serverDataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const peerHome = makeTempDir('obelisk-463-sync-peer-');
  const peerDataDir = join(peerHome, '.obelisk');
  const opencodeDir = join(peerHome, '.opencode');
  mkdirSync(opencodeDir, { recursive: true });
  const store = upstreamStore('v2.0.32', 'opencode.db', opencodeDir);
  let storeDb = store.db;

  try {
    const target = {
      source: 'file',
      url: srv.baseUrl,
      authMode: 'private',
      token: srv.issuedToken,
      autostart: false,
    };
    const reg = await registerRemoteMachine({
      target,
      dataDir: peerDataDir,
      machineName: 'Peer-OC',
    });
    const machineId = reg.identity.machine_id;
    const registry = createIsolatedRegistryForHome(peerHome);

    // 1. Parent-first OpenCode sync
    upstreamSession(store.db, 'ses_pf', 'session_v2');
    store.db
      .prepare('UPDATE session_v2 SET title = ?, time_created = ?, time_updated = ?, agent = ? WHERE id = ?')
      .run('Parent First', 1000, 3000, 'build', 'ses_pf');
    upstreamMessage(store.db, 'ses_pf', 'pf_u1', 'user', 1, { text: 'spawn child' });
    upstreamMessage(store.db, 'ses_pf', 'pf_a1', 'assistant', 2, {
      content: [{
        type: 'tool',
        id: 'call_pf_task',
        name: 'task',
        state: {
          status: 'completed',
          input: { description: 'Child', subagent_type: 'explore' },
          output: 'ok',
          metadata: { sessionId: 'ses_cf' },
          time: { start: 1500, end: 2500 },
        },
      }],
    });
    await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });

    upstreamSession(store.db, 'ses_cf', 'session_v2', 'ses_pf');
    store.db
      .prepare('UPDATE session_v2 SET title = ?, time_created = ?, time_updated = ?, agent = ? WHERE id = ?')
      .run('Child Second', 1600, 2400, 'explore', 'ses_cf');
    upstreamMessage(store.db, 'ses_cf', 'cf_u1', 'user', 1, { text: 'do work' });
    upstreamMessage(store.db, 'ses_cf', 'cf_a1', 'assistant', 2, {
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [{ type: 'text', text: 'done' }],
    });
    await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });

    const discoveredA = store.provider
      .discover({ lastCursor: () => null, indexedSessions: () => [] })
      .filter((u) => u.sessionId !== '');
    const pFirstRawId = discoveredA.find((u) => u.sessionId.includes(':ses_pf:')).sessionId;
    const cSecondRawId = discoveredA.find((u) => u.sessionId.includes(':ses_cf:')).sessionId;

    const serverDb = new DatabaseSync(join(serverDataDir, 'obelisk.sqlite'));
    try {
      const pfSub = serverDb
        .prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?')
        .get(`${machineId}@${cSecondRawId}`);
      assert.equal(pfSub?.session_id, `${machineId}@${pFirstRawId}`);
      assert.ok(pfSub?.parent_tool_use_id?.endsWith(':call_pf_task'));
      assert.equal(
        serverDb.prepare('SELECT session_id FROM tool_calls WHERE id = ?').get(pfSub.parent_tool_use_id)?.session_id,
        `${machineId}@${pFirstRawId}`,
      );

      // 2. Child-first OpenCode sync (sync child while parent is hidden)
      upstreamSession(store.db, 'ses_p_late', 'session_v2');
      store.db
        .prepare('UPDATE session_v2 SET title = ?, time_created = ?, time_updated = ?, agent = ? WHERE id = ?')
        .run('Parent Late', 4000, 6000, 'build', 'ses_p_late');
      upstreamMessage(store.db, 'ses_p_late', 'pl_u1', 'user', 1, { text: 'late parent' });
      upstreamMessage(store.db, 'ses_p_late', 'pl_a1', 'assistant', 2, {
        content: [{
          type: 'tool',
          id: 'call_pl_task',
          name: 'task',
          state: {
            status: 'completed',
            input: { description: 'Early Child', subagent_type: 'explore' },
            output: 'ok',
            metadata: { sessionId: 'ses_c_early' },
            time: { start: 4200, end: 4800 },
          },
        }],
      });
      upstreamSession(store.db, 'ses_c_early', 'session_v2', 'ses_p_late');
      store.db
        .prepare('UPDATE session_v2 SET title = ?, time_created = ?, time_updated = ?, agent = ? WHERE id = ?')
        .run('Child Early', 4300, 4700, 'explore', 'ses_c_early');
      upstreamMessage(store.db, 'ses_c_early', 'ce_u1', 'user', 1, { text: 'early' });
      upstreamMessage(store.db, 'ses_c_early', 'ce_a1', 'assistant', 2, {
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [{ type: 'text', text: 'done' }],
      });

      const discoveredAfter = store.provider
        .discover({ lastCursor: () => null, indexedSessions: () => [] })
        .filter((u) => u.sessionId !== '');
      const pLateRawId = discoveredAfter.find((u) => u.sessionId.includes(':ses_p_late:')).sessionId;
      const cEarlyRawId = discoveredAfter.find((u) => u.sessionId.includes(':ses_c_early:')).sessionId;

      const childOnlyRegistry = {
        list: () => registry.list().map((p) => (
          p.name !== 'opencode'
            ? p
            : {
                ...p,
                discover: (ctx) => p.discover(ctx).filter((u) => !u.sessionId.includes(':ses_p_late:')),
              }
        )),
      };
      await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: childOnlyRegistry });
      assert.equal(
        serverDb.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get(`${machineId}@${cEarlyRawId}`)?.session_id,
        `${machineId}@${pLateRawId}`,
      );

      // Now let parent arrive
      await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      const cfSub = serverDb
        .prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?')
        .get(`${machineId}@${cEarlyRawId}`);
      assert.equal(cfSub?.session_id, `${machineId}@${pLateRawId}`);
      assert.ok(cfSub?.parent_tool_use_id?.endsWith(':call_pl_task'));
      assert.equal(
        serverDb.prepare('SELECT session_id FROM tool_calls WHERE id = ?').get(cfSub.parent_tool_use_id)?.session_id,
        `${machineId}@${pLateRawId}`,
      );

      // 2b. Simulate baseline upgrade (child already synced with parent_id on disk; source DB untouched)
      const syncStateDb = new DatabaseSync(join(peerDataDir, 'sync-state.sqlite'));
      try {
        syncStateDb.exec('ALTER TABLE synced_sessions DROP COLUMN origin_parent_json');
        syncStateDb.prepare("DELETE FROM sync_meta WHERE key = 'origin_parent_marker:opencode'").run();
      } finally {
        syncStateDb.close();
      }
      serverDb.prepare('DELETE FROM subagents WHERE agent_id = ?').run(`${machineId}@${cEarlyRawId}`);
      const upgradeStats = await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      assert.ok(upgradeStats.chunksPushed >= 1, 'upgrade sync must backfill previously synced OpenCode child');
      assert.equal(
        serverDb.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get(`${machineId}@${cEarlyRawId}`)?.session_id,
        `${machineId}@${pLateRawId}`,
      );
      const noopStats = await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      assert.equal(noopStats.chunksPushed, 0, 'subsequent unchanged sync must push 0 chunks');

      // 2c. Review R3 #3: unavailable OpenCode source dir during upgrade must NOT commit origin_parent_marker
      const ocMovedDir = join(peerHome, '.opencode-moved');
      const syncStateDb2 = new DatabaseSync(join(peerDataDir, 'sync-state.sqlite'));
      try {
        syncStateDb2.exec('ALTER TABLE synced_sessions DROP COLUMN origin_parent_json');
        syncStateDb2.prepare("DELETE FROM sync_meta WHERE key = 'origin_parent_marker:opencode'").run();
      } finally {
        syncStateDb2.close();
      }
      serverDb.prepare('DELETE FROM subagents WHERE agent_id = ?').run(`${machineId}@${cEarlyRawId}`);
      storeDb?.close();
      storeDb = null;
      renameSync(opencodeDir, ocMovedDir);
      try {
        const missingStats = await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
        assert.equal(missingStats.chunksPushed, 0);
        const checkMetaDb = new DatabaseSync(join(peerDataDir, 'sync-state.sqlite'), { readOnly: true });
        try {
          assert.equal(
            checkMetaDb.prepare("SELECT value FROM sync_meta WHERE key = 'origin_parent_marker:opencode'").get(),
            undefined,
            'must not persist origin_parent_marker when provider inventory is incomplete',
          );
        } finally {
          checkMetaDb.close();
        }
      } finally {
        renameSync(ocMovedDir, opencodeDir);
      }
      const restoredStats = await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      assert.ok(restoredStats.chunksPushed >= 1, 'restoring OpenCode source dir must backfill child on plain sync');
      assert.equal(
        serverDb.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get(`${machineId}@${cEarlyRawId}`)?.session_id,
        `${machineId}@${pLateRawId}`,
      );
      const afterRestoreNoop = await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      assert.equal(afterRestoreNoop.chunksPushed, 0);

      // 3. Clearing parent_id without changing turns triggers re-sync and clears stale subagents row
      storeDb = new DatabaseSync(store.path);
      storeDb.prepare('UPDATE session_v2 SET parent_id = NULL, time_updated = 9999 WHERE id = ?').run('ses_c_early');
      await runRemoteSyncOnce({ target, dataDir: peerDataDir, homeDir: peerHome, providerRegistry: registry });
      assert.equal(
        serverDb.prepare('SELECT * FROM subagents WHERE agent_id = ?').get(`${machineId}@${cEarlyRawId}`),
        undefined,
      );
    } finally {
      serverDb.close();
    }

    // 4. /v1/sync/push rejects malformed origin.parent with HTTP 400
    const badPush = encodeSyncPushBody({
      patches: [{
        mode: 'envelope',
        session_id: 'bad-sync-parent',
        origin: { parent: { session_id: '   ' } },
        harness: { name: 'opencode' },
        turns: [],
      }],
    }, 'identity');
    const badRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${srv.issuedToken}`,
        'x-obelisk-machine-id': machineId,
        'x-obelisk-machine-secret': reg.identity.machine_secret,
        'content-type': 'application/json',
        'content-encoding': 'identity',
      },
      body: Buffer.from(badPush.buffer),
    });
    assert.equal(badRes.status, 400);
  } finally {
    try {
      storeDb?.close();
      storeDb = null;
    } finally {
      await srv.close();
    }
  }
});
