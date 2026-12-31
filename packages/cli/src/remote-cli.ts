// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// CLI implementation for `obelisk remote <set|status|clear|sync>` and
// hidden `__daemon-sync` background watcher entry.

import { join } from 'node:path';

import {
  clearPersistedRemoteConfig,
  createRemoteSyncWatchRunner,
  loadOrCreateMachineIdentity,
  normalizeAndValidateRemoteUrl,
  readPersistedRemoteConfig,
  readSyncStateSummary,
  registerRemoteMachine,
  remoteHealth,
  resolveActiveRemoteTarget,
  resolveObeliskPaths,
  runRemoteSyncOnce,
  updateMachineName,
  writePersistedRemoteConfig,
  type RemoteSyncSessionError,
  type ResolvedRemoteTarget,
} from '../../core/src/core.ts';
import {
  getAutostartStatus,
  removeDaemonPidRecord,
  startAutostartService,
  stopAutostartService,
  writeDaemonPidRecord,
} from './autostart.ts';
import { REMOTE_HELP, isHelpFlag } from './cli-help.ts';

/** Warns once per session and cause, because the background daemon retries a skipped session on every pass. */
export function createSkippedSessionWarner(): (failure: RemoteSyncSessionError) => void {
  const warned = new Set<string>();
  return ({ provider, sessionId, error }) => {
    const cause = error instanceof Error ? error.message : String(error);
    const line = `Warning: remote sync skipped ${provider} session ${sessionId}: ${cause}\n`;
    if (warned.has(line)) return;
    warned.add(line);
    process.stderr.write(line);
  };
}

export async function runDaemonSync({
  cliEntryPath,
  version,
}: {
  readonly cliEntryPath: string;
  readonly version: string;
}): Promise<void> {
  const dataDir = resolveObeliskPaths().dataDir;
  const target = resolveActiveRemoteTarget({ dataDir });
  if (!target) {
    return;
  }

  writeDaemonPidRecord('sync', version, dataDir, {
    pid: process.pid,
    nodePath: process.execPath,
    cliEntryPath,
  });

  const runner = createRemoteSyncWatchRunner({
    target,
    dataDir,
    settingsPath: join(dataDir, 'settings.json'),
    onError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Warning: background remote sync deferred: ${msg}\n`);
    },
    onSessionError: createSkippedSessionWarner(),
  });
  runner.start({ buildOnStart: true });

  await new Promise<void>((resolveStop) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      removeDaemonPidRecord('sync', process.pid, dataDir);
      void runner.stop().finally(() => resolveStop());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

export async function runRemoteCommand(
  subArgs: readonly string[],
  {
    cliEntryPath,
    version,
  }: {
    readonly cliEntryPath: string;
    readonly version: string;
  },
): Promise<void> {
  const sub = subArgs[0];
  if (isHelpFlag(sub) || subArgs.some(isHelpFlag)) {
    process.stdout.write(REMOTE_HELP);
    return;
  }

  const dataDir = resolveObeliskPaths().dataDir;

  if (sub === 'set') {
    let rawUrl: string | undefined;
    let token: string | undefined;
    let machineName: string | undefined;
    let autostart = true;
    let allowInsecureHttp = false;

    for (let i = 1; i < subArgs.length; i++) {
      const arg = subArgs[i]!;
      const nextVal = (): string => {
        const v = subArgs[++i];
        if (v === undefined) throw new Error(`${arg} requires a value`);
        return v;
      };
      if (arg === '--token') token = nextVal().trim();
      else if (arg === '--name') machineName = nextVal().trim();
      else if (arg === '--no-autostart') autostart = false;
      else if (arg === '--allow-insecure-http') allowInsecureHttp = true;
      else if (!arg.startsWith('--')) {
        if (rawUrl !== undefined) throw new Error(`Unexpected extra argument "${arg}"`);
        rawUrl = arg;
      } else {
        throw new Error(`Unknown remote set option: ${arg}; run "obelisk remote --help"`);
      }
    }

    if (!rawUrl) {
      throw new Error('Usage: obelisk remote set <url> --token <token> [--name <machine_name>] [--no-autostart]');
    }
    if (!token) {
      throw new Error('obelisk remote set requires --token <server_token>');
    }

    const normalizedUrl = normalizeAndValidateRemoteUrl(rawUrl, { allowInsecureHttp });
    if (machineName) {
      updateMachineName(machineName, { dataDir });
    } else {
      loadOrCreateMachineIdentity({ dataDir });
    }

    const target: ResolvedRemoteTarget = {
      source: 'file',
      url: normalizedUrl,
      authMode: 'private',
      token,
      autostart,
    };

    // Verify server health & register this client machine (handling 409 VM-clone ID rotation) before saving.
    await remoteHealth({ target, dataDir });
    const reg = await registerRemoteMachine({
      target,
      dataDir,
      ...(machineName ? { machineName } : {}),
    });

    writePersistedRemoteConfig(
      {
        url: normalizedUrl,
        auth_mode: 'private',
        token,
        ...(allowInsecureHttp ? { allow_insecure_http: true } : {}),
        autostart,
        server_machine_id: reg.serverMachineId,
        server_machine_name: reg.serverMachineName,
      },
      dataDir,
    );

    // Perform an initial Fast-Lane sync so recent local transcripts are immediately queryable.
    await runRemoteSyncOnce({
      target,
      dataDir,
      lane: 'fast-only',
      budgetMs: 3000,
      onSessionError: createSkippedSessionWarner(),
    });

    if (autostart) {
      const autoStatus = await startAutostartService({
        kind: 'sync',
        cliEntryPath,
        version,
        dataDir,
        autostart: true,
      });
      process.stdout.write(
        `Connected to ${normalizedUrl} (${reg.serverMachineName})\n`
          + `  Local machine: ${reg.identity.machine_name} (${reg.identity.machine_id})\n`
          + `  Background sync: ${autoStatus.backend} (PID ${autoStatus.pid ?? 'starting'})\n`,
      );
    } else {
      await stopAutostartService({ kind: 'sync', dataDir });
      process.stdout.write(
        `Connected to ${normalizedUrl} (${reg.serverMachineName})\n`
          + `  Local machine: ${reg.identity.machine_name} (${reg.identity.machine_id})\n`
          + '  Background sync: disabled (--no-autostart)\n',
      );
    }
    return;
  }

  if (sub === 'status') {
    let json = false;
    for (let i = 1; i < subArgs.length; i++) {
      if (subArgs[i] === '--json') json = true;
      else throw new Error(`Unknown remote status option: ${subArgs[i]}; run "obelisk remote --help"`);
    }

    const identity = loadOrCreateMachineIdentity({ dataDir });
    const persisted = readPersistedRemoteConfig(dataDir);
    const activeTarget = resolveActiveRemoteTarget({ dataDir });
    const syncState = readSyncStateSummary(dataDir);
    const autostart = getAutostartStatus({ kind: 'sync', dataDir });

    let reachable = false;
    let health: Record<string, unknown> | null = null;
    let healthError: string | null = null;

    if (activeTarget) {
      try {
        health = await remoteHealth({ target: activeTarget, dataDir });
        reachable = true;
      } catch (err) {
        reachable = false;
        healthError = err instanceof Error ? err.message : String(err);
      }
    }

    const payload = {
      configured: activeTarget !== null,
      source: activeTarget?.source ?? null,
      url: activeTarget?.url ?? persisted?.url ?? null,
      machine_id: identity.machine_id,
      machine_name: identity.machine_name,
      reachable,
      ...(healthError ? { error: healthError } : {}),
      server_machine_id:
        (typeof health?.server_machine_id === 'string' ? health.server_machine_id : undefined)
        ?? persisted?.server_machine_id
        ?? null,
      server_machine_name:
        (typeof health?.server_machine_name === 'string' ? health.server_machine_name : undefined)
        ?? persisted?.server_machine_name
        ?? null,
      sync_state: syncState,
      autostart,
      health,
    };

    if (json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else if (!payload.configured) {
      process.stdout.write(
        `Remote primary: not configured (using local obelisk.sqlite)\n`
          + `Local machine:  ${identity.machine_name} (${identity.machine_id})\n`,
      );
    } else {
      process.stdout.write(
        `Remote primary: ${payload.url} (${reachable ? 'reachable' : `unreachable: ${healthError}`})\n`
          + `Local machine:  ${identity.machine_name} (${identity.machine_id})\n`
          + `Synced state:   ${syncState.trackedSessions} sessions (${syncState.trackedCursors} cursors)\n`
          + `Autostart sync: ${autostart.running ? `running (${autostart.backend}, PID ${autostart.pid})` : 'stopped'}\n`,
      );
    }
    return;
  }

  if (sub === 'clear') {
    if (subArgs.length > 1) {
      throw new Error(`Unexpected extra argument "${subArgs[1]}"; usage: obelisk remote clear`);
    }
    await stopAutostartService({ kind: 'sync', dataDir });
    const removed = clearPersistedRemoteConfig(dataDir);
    process.stdout.write(
      removed
        ? 'Cleared remote configuration and stopped background sync; reverted to local obelisk.sqlite.\n'
        : 'No persisted remote configuration found; background sync is stopped.\n',
    );
    return;
  }

  if (sub === 'sync') {
    let full = false;
    for (let i = 1; i < subArgs.length; i++) {
      if (subArgs[i] === '--full') full = true;
      else throw new Error(`Unknown remote sync option: ${subArgs[i]}; run "obelisk remote --help"`);
    }
    const target = resolveActiveRemoteTarget({ dataDir });
    if (!target) {
      throw new Error(
        'No remote Obelisk server configured; run "obelisk remote set <url> --token <token>" first',
      );
    }
    // Verify active non-revoked registration before scanning local provider trees so
    // revoked credentials or unreachable endpoints fail closed even when 0 files changed.
    await registerRemoteMachine({ target, dataDir });
    const stats = await runRemoteSyncOnce({
      target,
      dataDir,
      full,
      onSessionError: createSkippedSessionWarner(),
    });
    process.stdout.write(
      `${JSON.stringify({ ok: true, remote: target.url, ...stats }, null, 2)}\n`,
    );
    return;
  }

  throw new Error('Usage: obelisk remote <set | status | clear | sync> [options]');
}
