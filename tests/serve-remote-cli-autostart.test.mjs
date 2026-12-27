// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  buildWindowsSchtasksCommand,
  isIsolatedOrCustomEnvironment,
  renderLaunchAgentPlist,
  renderSystemdUserService,
} from '../packages/cli/src/autostart.ts';
import { cliEntry, cliEnv, repoRoot } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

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

function makeIsolatedEnv(home, extra = {}) {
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

test('OS autostart templates pin absolute node + obelisk.js paths, leak zero secrets on argv, and isolate custom HOME/OBELISK_HOME from host LaunchAgents', () => {
  const plist = renderLaunchAgentPlist({
    kind: 'serve',
    nodePath: '/opt/homebrew/bin/node',
    cliEntryPath: '/opt/homebrew/lib/node_modules/@obelisk-apps/cli/dist/cli/src/obelisk.js',
    dataDir: '/Users/alice/.obelisk',
    logDir: '/Users/alice/.obelisk/logs',
  });
  assert.match(plist, /com\.obelisk\.serve/);
  assert.match(plist, /\/opt\/homebrew\/bin\/node/);
  assert.match(plist, /__daemon-serve/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.doesNotMatch(plist, /obk_/);

  const unit = renderSystemdUserService({
    kind: 'sync',
    nodePath: '/usr/bin/node',
    cliEntryPath: '/usr/lib/node_modules/@obelisk-apps/cli/dist/cli/src/obelisk.js',
    dataDir: '/home/alice/.obelisk',
  });
  assert.match(unit, /ExecStart="\/usr\/bin\/node"/);
  assert.match(unit, /__daemon-sync/);
  assert.match(unit, /Restart=always/);
  assert.match(unit, /WantedBy=default\.target/);
  assert.doesNotMatch(unit, /obk_/);

  const schtasks = buildWindowsSchtasksCommand({
    kind: 'sync',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    cliEntryPath: 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@obelisk-apps\\cli\\dist\\cli\\src\\obelisk.js',
  });
  assert.equal(schtasks.taskName, 'Obelisk\\Sync');
  assert.ok(schtasks.createArgs.includes('ONLOGON'));
  assert.ok(schtasks.createArgs.some((a) => a.includes('__daemon-sync')));

  // Custom OBELISK_HOME or temp HOME is strictly recognized as isolated so host LaunchAgents are never touched!
  assert.equal(isIsolatedOrCustomEnvironment({ OBELISK_HOME: '/tmp/custom-obelisk' }), true);
  assert.equal(isIsolatedOrCustomEnvironment({ OBELISK_AUTOSTART_BACKEND: 'daemon' }), true);
});

test('CLI E2E: obelisk serve start|status|revoke|stop and obelisk remote set|status|sync|clear with background daemon self-revive', async () => {
  const realLaunchAgentServe = join(homedir(), 'Library', 'LaunchAgents', 'com.obelisk.serve.plist');
  const realLaunchAgentSync = join(homedir(), 'Library', 'LaunchAgents', 'com.obelisk.sync.plist');
  const hadRealServeBefore = existsSync(realLaunchAgentServe);
  const hadRealSyncBefore = existsSync(realLaunchAgentSync);

  const serverHome = makeTempDir('obelisk-e2e-srv-');
  const serverEnv = makeIsolatedEnv(serverHome);
  const clientHome = makeTempDir('obelisk-e2e-cli-');
  const clientEnv = makeIsolatedEnv(clientHome);

  try {
    // 1. Help outputs for `obelisk serve --help` and `obelisk remote --help` exit 0 cleanly.
    const serveHelp = await runCliAsync(['serve', '--help'], { home: serverHome, env: serverEnv });
    assert.equal(serveHelp.status, 0);
    assert.match(serveHelp.stdout, /obelisk serve/);

    const remoteHelp = await runCliAsync(['remote', '--help'], { home: clientHome, env: clientEnv });
    assert.equal(remoteHelp.status, 0);
    assert.match(remoteHelp.stdout, /obelisk remote/);

    // 2. `obelisk serve start --port 0` starts background daemon in isolated dataDir and prints onboarding command with `obk_` token!
    const started = await runCliAsync(
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch', '--machine-name', 'Studio-Hub'],
      { home: serverHome, env: serverEnv },
    );
    assert.equal(started.status, 0, started.stderr || started.stdout);
    const onboardingMatch = /obelisk remote set (http:\/\/127\.0\.0\.1:\d+) --token (obk_[A-Za-z0-9_-]+)/.exec(
      started.stdout,
    );
    assert.ok(onboardingMatch, `Expected onboarding command in stdout, got:\n${started.stdout}`);
    const [, serverUrl, serverToken] = onboardingMatch;

    // Verify host ~/Library/LaunchAgents was NEVER touched!
    assert.equal(existsSync(realLaunchAgentServe), hadRealServeBefore);

    // 3. `obelisk serve status --json` reports running daemon & Studio-Hub machine name.
    const srvStatus = await runCliAsync(['serve', 'status', '--json'], {
      home: serverHome,
      env: serverEnv,
    });
    assert.equal(srvStatus.status, 0, srvStatus.stderr || srvStatus.stdout);
    const srvStatusJson = JSON.parse(srvStatus.stdout);
    assert.equal(srvStatusJson.running, true);
    assert.equal(srvStatusJson.base_url, serverUrl);
    assert.equal(srvStatusJson.health.server_machine_name, 'Studio-Hub');

    // 4. Client runs the exact printed `obelisk remote set <url> --token <tok> --name Travel-MBP` command!
    const claudeDir = join(clientHome, '.claude', 'projects', '-Users-travel-app');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'ses-e2e-1.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          uuid: 'u-e2e-1',
          sessionId: 'ses-e2e-1',
          cwd: '/Users/travel/app',
          timestamp: '2026-12-25T10:00:00.000Z',
          message: { role: 'user', content: 'Test zero-ops remote set autostart' },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-e2e-1',
          parentUuid: 'u-e2e-1',
          sessionId: 'ses-e2e-1',
          cwd: '/Users/travel/app',
          timestamp: '2026-12-25T10:00:02.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Autostart sync daemon connected cleanly.' }],
          },
        }),
      ].join('\n') + '\n',
    );

    const remoteSet = await runCliAsync(
      ['remote', 'set', serverUrl, '--token', serverToken, '--name', 'Travel-MBP'],
      { home: clientHome, env: clientEnv },
    );
    assert.equal(remoteSet.status, 0, remoteSet.stderr || remoteSet.stdout);
    assert.equal(existsSync(realLaunchAgentSync), hadRealSyncBefore);

    // 5. `obelisk remote status --json` shows active remote health & running sync daemon!
    const remStatus1 = await runCliAsync(['remote', 'status', '--json'], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(remStatus1.status, 0, remStatus1.stderr || remStatus1.stdout);
    const remStatusJson1 = JSON.parse(remStatus1.stdout);
    assert.equal(remStatusJson1.configured, true);
    assert.equal(remStatusJson1.reachable, true);
    assert.equal(remStatusJson1.autostart.running, true);
    const firstSyncDaemonPid = remStatusJson1.autostart.pid;
    assert.ok(firstSyncDaemonPid > 0);
    const clientMachineId = remStatusJson1.machine_id;

    // 6. Simulate sync daemon crash (kill PID) -> next `obelisk --search` lazily self-revives the background sync daemon!
    process.kill(firstSyncDaemonPid, 'SIGKILL');
    const searchAfterCrash = await runCliAsync(['--search', 'Autostart sync daemon'], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(searchAfterCrash.status, 0, searchAfterCrash.stderr || searchAfterCrash.stdout);
    const hits = JSON.parse(searchAfterCrash.stdout);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, `${clientMachineId}@ses-e2e-1`);

    const remStatus2 = await runCliAsync(['remote', 'status', '--json'], {
      home: clientHome,
      env: clientEnv,
    });
    const remStatusJson2 = JSON.parse(remStatus2.stdout);
    assert.equal(remStatusJson2.autostart.running, true);
    assert.notEqual(remStatusJson2.autostart.pid, firstSyncDaemonPid);

    // 7. `obelisk remote sync` triggers an explicit manual sync pass cleanly.
    const manualSync = await runCliAsync(['remote', 'sync'], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(manualSync.status, 0, manualSync.stderr || manualSync.stdout);
    assert.equal(JSON.parse(manualSync.stdout).ok, true);

    // 8. `obelisk serve revoke <clientMachineId>` immediately revokes Travel-MBP on the running server!
    const revoked = await runCliAsync(['serve', 'revoke', clientMachineId], {
      home: serverHome,
      env: serverEnv,
    });
    assert.equal(revoked.status, 0, revoked.stderr || revoked.stdout);

    const syncAfterRevoke = await runCliAsync(['remote', 'sync'], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(syncAfterRevoke.status, 1);
    assert.match(syncAfterRevoke.stderr + syncAfterRevoke.stdout, /revoked/i);

    const searchAfterRevoke = await runCliAsync(['--search', 'Autostart sync daemon'], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(searchAfterRevoke.status, 1);
    assert.match(searchAfterRevoke.stdout, /revoked/i);

    const queryPath = join(clientHome, 'q-revoked.mjs');
    writeFileSync(queryPath, 'return sessions().length;');
    const queryAfterRevoke = await runCliAsync(['--query', queryPath], {
      home: clientHome,
      env: clientEnv,
    });
    assert.equal(queryAfterRevoke.status, 1);
    assert.match(queryAfterRevoke.stdout, /revoked/i);

    // Verify server.json on disk still contains ZERO plaintext token!
    const rawServerJson = readFileSync(join(serverHome, '.obelisk', 'server.json'), 'utf8');
    assert.equal(rawServerJson.includes(serverToken), false);
  } finally {
    // 9. Cleanly stop client sync daemon (`remote clear`) and server daemon (`serve stop`) so zero processes leak!
    await runCliAsync(['remote', 'clear'], { home: clientHome, env: clientEnv });
    await runCliAsync(['serve', 'stop'], { home: serverHome, env: serverEnv });
  }

  const srvAfterStop = await runCliAsync(['serve', 'status', '--json'], {
    home: serverHome,
    env: serverEnv,
  });
  assert.equal(JSON.parse(srvAfterStop.stdout).running, false);
});

test('Issue #464: remote-primary obelisk --build on an empty peer (0 local sessions) fails closed when revoked or server is stopped', async () => {
  const serverHome = makeTempDir('obelisk-464-build-srv-');
  const serverEnv = makeIsolatedEnv(serverHome);
  const revokedPeerHome = makeTempDir('obelisk-464-build-revoked-');
  const revokedPeerEnv = makeIsolatedEnv(revokedPeerHome);
  const offlinePeerHome = makeTempDir('obelisk-464-build-offline-');
  const offlinePeerEnv = makeIsolatedEnv(offlinePeerHome);

  try {
    const startSrv = await runCliAsync(
      ['serve', 'start', '--host', '127.0.0.1', '--port', '0', '--no-local-watch'],
      { home: serverHome, env: serverEnv },
    );
    assert.equal(startSrv.status, 0, startSrv.stderr || startSrv.stdout);
    const onboardingMatch = /obelisk remote set (http:\/\/127\.0\.0\.1:\d+) --token (obk_[A-Za-z0-9_-]+)/.exec(
      startSrv.stdout,
    );
    assert.ok(onboardingMatch, `Expected onboarding command in serve start output:\n${startSrv.stdout}\n${startSrv.stderr}`);
    const [, serverUrl, serverToken] = onboardingMatch;

    // Configure two empty peers (0 local transcripts on disk) without background autostart.
    for (const [peerHome, peerEnv, name] of [
      [revokedPeerHome, revokedPeerEnv, 'Empty-Revoked-Peer'],
      [offlinePeerHome, offlinePeerEnv, 'Empty-Offline-Peer'],
    ]) {
      const setRes = await runCliAsync(
        ['remote', 'set', serverUrl, '--token', serverToken, '--name', name, '--no-autostart'],
        { home: peerHome, env: peerEnv },
      );
      assert.equal(setRes.status, 0, setRes.stderr || setRes.stdout);

      // While server is up and peer is active, `obelisk --build` succeeds with 0 sessions synced.
      const okBuild = await runCliAsync(['--build'], { home: peerHome, env: peerEnv });
      assert.equal(okBuild.status, 0, okBuild.stderr || okBuild.stdout);
      const okJson = JSON.parse(okBuild.stdout);
      assert.equal(okJson.ok, true);
      assert.equal(okJson.sessionsSynced, 0);
    }

    // 1. Revoke the first empty peer and verify `obelisk --build` fails closed with exit 1.
    const revokedStatus = await runCliAsync(['remote', 'status', '--json'], {
      home: revokedPeerHome,
      env: revokedPeerEnv,
    });
    assert.equal(revokedStatus.status, 0, revokedStatus.stderr || revokedStatus.stdout);
    const revokedMachineId = JSON.parse(revokedStatus.stdout).machine_id;

    const revokeRes = await runCliAsync(['serve', 'revoke', revokedMachineId], {
      home: serverHome,
      env: serverEnv,
    });
    assert.equal(revokeRes.status, 0, revokeRes.stderr || revokeRes.stdout);

    const buildWhenRevoked = await runCliAsync(['--build'], {
      home: revokedPeerHome,
      env: revokedPeerEnv,
    });
    assert.equal(
      buildWhenRevoked.status,
      1,
      `Expected revoked empty peer obelisk --build to exit 1, got ${buildWhenRevoked.status}: ${buildWhenRevoked.stdout} ${buildWhenRevoked.stderr}`,
    );
    assert.match(buildWhenRevoked.stdout + buildWhenRevoked.stderr, /revoked/i);

    // 2. Stop the server and verify the active empty peer's `obelisk --build` fails closed with exit 1.
    const stopRes = await runCliAsync(['serve', 'stop'], {
      home: serverHome,
      env: serverEnv,
    });
    assert.equal(stopRes.status, 0, stopRes.stderr || stopRes.stdout);

    const buildWhenStopped = await runCliAsync(['--build'], {
      home: offlinePeerHome,
      env: offlinePeerEnv,
    });
    assert.equal(
      buildWhenStopped.status,
      1,
      `Expected offline empty peer obelisk --build to exit 1, got ${buildWhenStopped.status}: ${buildWhenStopped.stdout} ${buildWhenStopped.stderr}`,
    );
    assert.match(
      buildWhenStopped.stdout + buildWhenStopped.stderr,
      /remote|connect|fetch|unreachable|ECONNREFUSED/i,
    );
  } finally {
    await runCliAsync(['serve', 'stop'], { home: serverHome, env: serverEnv });
  }
});
