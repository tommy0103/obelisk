// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import {
  normalizeAndValidateRemoteUrl,
  resolveActiveRemoteTarget,
  writePersistedRemoteConfig,
} from '../packages/core/src/remote-config.ts';
import {
  collectClientAttuneFiles,
  registerRemoteMachine,
  remoteAttune,
  remoteQuery,
} from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { decodeSyncPushBody } from '../packages/core/src/sync-protocol.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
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

test('Issue #464: remote --attune bundles dynamic remember({ path }) files when script ends with a // comment', async () => {
  const workDir = makeTempDir('obelisk-464-attune-work-');
  const noteContent = '# Issue 464 Trailing Comment Memory\n\nBundled dynamically despite trailing `//` comment.\n';
  const notePath = join(workDir, 'dynamic-note.md');
  writeFileSync(notePath, noteContent, 'utf8');

  const script = [
    `const dir = ${JSON.stringify(workDir)};`,
    `const p = dir + '/dynamic-note.md';`,
    `return remember({ path: p, project: 'demo-464', summary: 'trailing comment memory' }); // trailing comment`,
  ].join('\n');

  // 1. Unit level: dry-run probe must not swallow `})()` into the trailing `//` comment.
  const bundled = await collectClientAttuneFiles(script, workDir);
  assert.equal(
    bundled[notePath.replace(/\\/g, '/')],
    noteContent,
    `Expected collectClientAttuneFiles to bundle ${notePath}, got keys: ${JSON.stringify(Object.keys(bundled))}`,
  );

  // 2. End-to-end: remoteAttune persists the dynamically resolved file and raw(id) reads it back verbatim.
  const srvDir = makeTempDir('obelisk-464-attune-srv-');
  const cliDataDir = makeTempDir('obelisk-464-attune-cli-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };
  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Attune-Comment-Peer' });
    const remembered = await remoteAttune({
      target,
      dataDir: cliDataDir,
      script,
      cwd: workDir,
    });
    assert.ok(remembered && typeof remembered === 'object' && typeof remembered.id === 'string');

    const rawResult = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `return raw(${JSON.stringify(remembered.id)});`,
    });
    assert.equal(rawResult.text, noteContent);
  } finally {
    await srv.close();
  }
});

function claudeTranscript(sessionId, turnCount, replyBytes) {
  const lines = [];
  for (let i = 0; i < turnCount; i++) {
    const base = {
      sessionId,
      cwd: '/workspace/demo',
      timestamp: `2026-12-25T09:${String(i).padStart(2, '0')}:00.000Z`,
    };
    lines.push(
      JSON.stringify({
        ...base,
        type: 'user',
        uuid: `${sessionId}-u${i}`,
        parentUuid: i === 0 ? null : `${sessionId}-a${i - 1}`,
        message: { role: 'user', content: `Prompt ${i}` },
      }),
      JSON.stringify({
        ...base,
        type: 'assistant',
        uuid: `${sessionId}-a${i}`,
        parentUuid: `${sessionId}-u${i}`,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: `Reply ${i} ${'x'.repeat(replyBytes)}` }],
        },
      }),
    );
  }
  return `${lines.join('\n')}\n`;
}

for (const { name, committed } of [
  { name: 'the connection drops before the server receives a chunk', committed: false },
  { name: 'the server commits a chunk but its response is lost', committed: true },
]) {
  test(`interrupted Bulk Lane backfills resume cleanly when ${name}`, async () => {
    const serverDataDir = join(makeTempDir('obelisk-resume-srv-'), '.obelisk');
    const srv = await startObeliskServer({
      dataDir: serverDataDir,
      host: '127.0.0.1',
      port: 0,
      localWatch: false,
    });
    const interruptedPush = 3;
    const pushes = [];
    const proxy = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);
      const isPush = req.url === '/v1/sync/push';
      if (isPush) {
        pushes.push(decodeSyncPushBody(new Uint8Array(body).buffer, req.headers['content-encoding']));
      }
      const interrupt = isPush && pushes.length === interruptedPush;
      if (interrupt && !committed) {
        res.destroy();
        return;
      }
      const headers = Object.fromEntries(
        Object.entries(req.headers).filter(
          ([key]) => /^(authorization|x-obelisk-.*|content-type|content-encoding)$/.test(key),
        ),
      );
      const upstream = await fetch(`${srv.baseUrl}${req.url}`, {
        method: req.method,
        headers,
        ...(body.length > 0 ? { body } : {}),
      });
      const reply = Buffer.from(await upstream.arrayBuffer());
      if (interrupt) {
        res.destroy();
        return;
      }
      res.writeHead(upstream.status, { 'content-type': 'application/json' });
      res.end(reply);
    });
    await new Promise((resolveListen) => proxy.listen(0, '127.0.0.1', resolveListen));

    try {
      const home = makeTempDir('obelisk-resume-client-');
      const dataDir = join(home, '.obelisk');
      const projectDir = join(home, '.claude', 'projects', '-workspace-demo');
      mkdirSync(projectDir, { recursive: true });
      const older = join(projectDir, 'ses-small.jsonl');
      writeFileSync(older, claudeTranscript('ses-small', 2, 10));
      utimesSync(older, new Date('2026-12-01T00:00:00.000Z'), new Date('2026-12-01T00:00:00.000Z'));
      writeFileSync(join(projectDir, 'ses-large.jsonl'), claudeTranscript('ses-large', 12, 4000));

      const target = {
        source: 'file',
        url: `http://127.0.0.1:${proxy.address().port}`,
        authMode: 'private',
        token: srv.issuedToken,
        autostart: false,
      };
      const { identity } = await registerRemoteMachine({ target, dataDir });
      const chunkTargetBytes = 10 * 1024;
      const sync = () => runRemoteSyncOnce({
        target,
        dataDir,
        homeDir: home,
        providerRegistry: createIsolatedRegistryForHome(home),
        fastLaneMaxBytes: chunkTargetBytes,
        bulkChunkTargetBytes: chunkTargetBytes,
      });

      await assert.rejects(sync(), /unreachable/);
      await sync();

      const db = new DatabaseSync(join(serverDataDir, 'obelisk.sqlite'), { readOnly: true });
      try {
        const stored = db
          .prepare('SELECT session_id AS id, json_array_length(turn_ids_json) AS turns FROM usf_sessions ORDER BY session_id')
          .all()
          .map((row) => ({ ...row }));
        assert.deepEqual(stored, [
          { id: `${identity.machine_id}@ses-large`, turns: 12 },
          { id: `${identity.machine_id}@ses-small`, turns: 2 },
        ]);
      } finally {
        db.close();
      }

      // Recovery stays chunked, so a session larger than the 32 MiB push limit can also resume.
      for (const { patches } of pushes) {
        assert.ok(Buffer.byteLength(JSON.stringify(patches[0].turns)) < chunkTargetBytes * 1.5);
      }

      const pushesBeforeIdleSync = pushes.length;
      await sync();
      assert.equal(pushes.length, pushesBeforeIdleSync, 'a completed backfill is not pushed again');
    } finally {
      await new Promise((resolveClose) => proxy.close(resolveClose));
      await srv.close();
    }
  });
}
