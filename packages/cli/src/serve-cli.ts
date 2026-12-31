// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// CLI implementation for `obelisk serve [start|stop|status|revoke]` and
// hidden `__daemon-serve` background supervisor entry.

import {
  assertLayer1BindHost,
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  discoverTailscaleHost,
  ensureServerAuthConfig,
  isValidMachineId,
  loadOrCreateMachineIdentity,
  ObeliskServerAlreadyRunningError,
  parseQueryConcurrency,
  parseQueryTimeoutSec,
  probeActiveServerForDataDir,
  readServerAuthConfig,
  resolveObeliskPaths,
  revokeRegisteredMachine,
  startObeliskServer,
  updateMachineName,
} from '../../core/src/core.ts';
import {
  getAutostartStatus,
  removeDaemonPidRecord,
  startAutostartService,
  stopAutostartService,
  writeDaemonPidRecord,
} from './autostart.ts';
import { SERVE_HELP, isHelpFlag } from './cli-help.ts';

interface ParsedServeFlags {
  readonly tailscale: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly queryConcurrency?: string;
  readonly queryTimeoutSec?: string;
  readonly explicitToken?: string;
  readonly rotateToken: boolean;
  readonly disableRemoteQuery?: boolean;
  readonly machineName?: string;
  readonly localWatch?: boolean;
  readonly autostart: boolean;
  readonly json: boolean;
}

function parsePortValue(raw: string): number {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid --port "${raw}"; expected integer 0..65535`);
  }
  return n;
}

function parseServeFlags(args: readonly string[]): ParsedServeFlags {
  let tailscale = false;
  let host: string | undefined;
  let port: number | undefined;
  let queryConcurrency: string | undefined;
  let queryTimeoutSec: string | undefined;
  let explicitToken: string | undefined;
  let rotateToken = false;
  let disableRemoteQuery: boolean | undefined;
  let machineName: string | undefined;
  let localWatch: boolean | undefined;
  let autostart = true;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const nextVal = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      return v;
    };

    if (arg === '--tailscale') tailscale = true;
    else if (arg === '--host') host = nextVal();
    else if (arg === '--port') port = parsePortValue(nextVal());
    else if (arg === '--query-concurrency') queryConcurrency = nextVal();
    else if (arg === '--query-timeout') queryTimeoutSec = nextVal();
    else if (arg === '--token') explicitToken = nextVal();
    else if (arg === '--rotate-token') rotateToken = true;
    else if (arg === '--disable-remote-query') disableRemoteQuery = true;
    else if (arg === '--enable-remote-query') disableRemoteQuery = false;
    else if (arg === '--machine-name') machineName = nextVal();
    else if (arg === '--no-local-watch') localWatch = false;
    else if (arg === '--local-watch') localWatch = true;
    else if (arg === '--no-autostart') autostart = false;
    else if (arg === '--json') json = true;
    else if (arg === '--public') {
      throw new Error(
        'Public Internet Bastion mode (--public) is not enabled in Layer 1; bind to loopback, --tailscale, or a private LAN IP instead',
      );
    } else {
      throw new Error(`Unknown obelisk serve option: ${arg}; run "obelisk serve --help"`);
    }
  }

  if (tailscale && host !== undefined) {
    throw new Error('Cannot combine --tailscale with explicit --host');
  }

  return {
    tailscale,
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(queryConcurrency !== undefined ? { queryConcurrency } : {}),
    ...(queryTimeoutSec !== undefined ? { queryTimeoutSec } : {}),
    ...(explicitToken !== undefined ? { explicitToken } : {}),
    rotateToken,
    ...(disableRemoteQuery !== undefined ? { disableRemoteQuery } : {}),
    ...(machineName !== undefined ? { machineName } : {}),
    ...(localWatch !== undefined ? { localWatch } : {}),
    autostart,
    json,
  };
}

export async function runDaemonServe(
  subArgs: readonly string[],
  {
    cliEntryPath,
    version,
  }: {
    readonly cliEntryPath: string;
    readonly version: string;
  },
): Promise<void> {
  const flags = parseServeFlags(subArgs);
  const dataDir = resolveObeliskPaths().dataDir;
  const server = await startObeliskServer({
    dataDir,
    tailscale: flags.tailscale,
    ...(flags.host !== undefined ? { host: flags.host } : {}),
    ...(flags.port !== undefined ? { port: flags.port } : {}),
    ...(flags.queryConcurrency !== undefined ? { queryConcurrency: flags.queryConcurrency } : {}),
    ...(flags.queryTimeoutSec !== undefined ? { queryTimeoutSec: flags.queryTimeoutSec } : {}),
    ...(flags.disableRemoteQuery !== undefined
      ? { disableRemoteQuery: flags.disableRemoteQuery }
      : {}),
    ...(flags.machineName !== undefined ? { machineName: flags.machineName } : {}),
    ...(flags.localWatch !== undefined ? { localWatch: flags.localWatch } : {}),
    prewarmQueryPool: true,
    version,
  });

  writeDaemonPidRecord('serve', version, dataDir, {
    pid: process.pid,
    nodePath: process.execPath,
    cliEntryPath,
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    removeDaemonPidRecord('serve', process.pid, dataDir);
    void server.close().finally(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

export async function runServeCommand(
  subArgs: readonly string[],
  {
    cliEntryPath,
    version,
  }: {
    readonly cliEntryPath: string;
    readonly version: string;
  },
): Promise<void> {
  const first = subArgs[0];
  if (isHelpFlag(first) || subArgs.some(isHelpFlag)) {
    process.stdout.write(SERVE_HELP);
    return;
  }

  const dataDir = resolveObeliskPaths().dataDir;

  if (first === 'pair') {
    throw new Error(
      '"obelisk serve pair" belongs to Layer 2 (--public) Bastion mode; for Layer 1 private/Tailscale servers, use the onboarding command printed by "obelisk serve start"',
    );
  }

  if (first === 'stop') {
    if (subArgs.length > 1) {
      throw new Error(`Unexpected extra argument "${subArgs[1]}"; usage: obelisk serve stop`);
    }
    await stopAutostartService({ kind: 'serve', dataDir });
    process.stdout.write('Stopped Obelisk server.\n');
    return;
  }

  if (first === 'status') {
    let json = false;
    for (let i = 1; i < subArgs.length; i++) {
      if (subArgs[i] === '--json') json = true;
      else throw new Error(`Unknown serve status option: ${subArgs[i]}; run "obelisk serve --help"`);
    }
    const active = await probeActiveServerForDataDir(dataDir);
    const autostart = getAutostartStatus({ kind: 'serve', dataDir });
    const authCfg = readServerAuthConfig(dataDir);
    const statusPayload = {
      running: active !== null,
      pid: active?.lock.pid ?? autostart.pid,
      base_url: active?.lock.base_url ?? null,
      host: active?.lock.host ?? authCfg?.default_host ?? DEFAULT_SERVE_HOST,
      port: active?.lock.port ?? authCfg?.default_port ?? DEFAULT_SERVE_PORT,
      autostart,
      token_hint: authCfg?.token_hint ?? null,
      registered_machines: authCfg ? Object.values(authCfg.machines) : [],
      health: active?.health ?? null,
    };
    if (json) {
      process.stdout.write(`${JSON.stringify(statusPayload, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Obelisk server: ${statusPayload.running ? `running at ${statusPayload.base_url} (PID ${statusPayload.pid})` : 'stopped'}\n`
          + `Autostart: ${autostart.enabled ? `${autostart.backend} (enabled)` : 'disabled'}\n`
          + `Token hint: ${statusPayload.token_hint ?? 'not initialized'}\n`
          + `Registered machines: ${statusPayload.registered_machines.length}\n`,
      );
    }
    return;
  }

  if (first === 'revoke') {
    const targetMachineId = subArgs[1];
    if (!targetMachineId || subArgs.length > 2) {
      throw new Error('Usage: obelisk serve revoke <machine_id>');
    }
    if (!isValidMachineId(targetMachineId)) {
      throw new Error(`Invalid machine_id "${targetMachineId}"; expected m_<32-hex>`);
    }
    const revoked = revokeRegisteredMachine({ dataDir, machineId: targetMachineId });
    if (!revoked) {
      throw new Error(`Machine "${targetMachineId}" is not registered on this server`);
    }
    process.stdout.write(`Revoked machine ${targetMachineId}.\n`);
    return;
  }

  if (first === 'start') {
    const flags = parseServeFlags(subArgs.slice(1));
    const serverMachine = flags.machineName
      ? updateMachineName(flags.machineName, { dataDir })
      : loadOrCreateMachineIdentity({ dataDir });

    const existingCfg = readServerAuthConfig(dataDir);
    const requestedHost = flags.tailscale
      ? discoverTailscaleHost()
      : (flags.host ?? existingCfg?.default_host ?? DEFAULT_SERVE_HOST);
    const { normalizedHost } = assertLayer1BindHost(requestedHost);
    const requestedPort = flags.port ?? existingCfg?.default_port ?? DEFAULT_SERVE_PORT;
    const queryConcurrency = parseQueryConcurrency(
      flags.queryConcurrency ?? existingCfg?.query_concurrency,
    );
    const queryTimeoutSec = parseQueryTimeoutSec(
      flags.queryTimeoutSec ?? existingCfg?.query_timeout_sec,
    );
    const disableRemoteQuery =
      flags.disableRemoteQuery ?? existingCfg?.disable_remote_query ?? false;
    const localWatch = flags.localWatch ?? existingCfg?.local_watch ?? true;

    // Persist hashed token + non-secret defaults to 0600 `server.json` BEFORE spawning daemon
    // so zero secrets ever appear in `ps aux`, plist, systemd unit, or schtasks!
    const { config: authConfig, issuedToken } = ensureServerAuthConfig({
      dataDir,
      ...(flags.explicitToken !== undefined ? { explicitToken: flags.explicitToken } : {}),
      ...(flags.rotateToken ? { rotateToken: true } : {}),
      serverMachine: {
        machineId: serverMachine.machine_id,
        machineSecret: serverMachine.machine_secret,
        machineName: serverMachine.machine_name,
      },
      defaults: {
        default_host: normalizedHost,
        ...(requestedPort > 0 ? { default_port: requestedPort } : {}),
        query_concurrency: queryConcurrency,
        query_timeout_sec: queryTimeoutSec,
        disable_remote_query: disableRemoteQuery,
        local_watch: localWatch,
      },
    });

    const extraArgs = requestedPort === 0 ? ['--port', '0'] : [];
    const autostartStatus = await startAutostartService({
      kind: 'serve',
      cliEntryPath,
      version,
      dataDir,
      autostart: flags.autostart,
      ...(extraArgs.length > 0 ? { extraArgs } : {}),
    });

    const active = await probeActiveServerForDataDir(dataDir);
    if (!active) {
      throw new Error('Obelisk server started but health check did not respond');
    }

    if (flags.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            base_url: active.lock.base_url,
            pid: active.lock.pid,
            server_machine_id: serverMachine.machine_id,
            server_machine_name: serverMachine.machine_name,
            autostart: autostartStatus,
            token_hint: authConfig.token_hint,
            ...(issuedToken !== null
              ? {
                  issued_token: issuedToken,
                  onboarding_command: `obelisk remote set ${active.lock.base_url} --token ${issuedToken}`,
                }
              : {}),
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    process.stdout.write(
      `Obelisk server listening at ${active.lock.base_url}\n`
        + `  Machine:   ${serverMachine.machine_name} (${serverMachine.machine_id})\n`
        + `  Autostart: ${autostartStatus.backend} (PID ${active.lock.pid})\n`,
    );
    if (autostartStatus.backend === 'systemd' && autostartStatus.lingerEnabled === false) {
      process.stdout.write(
        '  Tip:       Run "loginctl enable-linger $USER" so the server stays running after SSH logout.\n',
      );
    }
    if (issuedToken !== null) {
      process.stdout.write(
        '\nConnect another machine (token shown once; only SHA-256 is stored in server.json):\n'
          + `  obelisk remote set ${active.lock.base_url} --token ${issuedToken}\n`,
      );
    } else {
      process.stdout.write(
        `\nActive token hint: ${authConfig.token_hint} (pass --rotate-token to mint a new token)\n`
          + `  obelisk remote set ${active.lock.base_url} --token <your-server-token>\n`,
      );
    }
    return;
  }

  if (first !== undefined && !first.startsWith('--')) {
    throw new Error(
      `Unknown serve subcommand "${first}"; expected start, stop, status, revoke, or options; run "obelisk serve --help"`,
    );
  }

  // Foreground `obelisk serve [options]`
  const flags = parseServeFlags(subArgs);
  let server;
  try {
    server = await startObeliskServer({
      dataDir,
      tailscale: flags.tailscale,
      ...(flags.host !== undefined ? { host: flags.host } : {}),
      ...(flags.port !== undefined ? { port: flags.port } : {}),
      ...(flags.queryConcurrency !== undefined ? { queryConcurrency: flags.queryConcurrency } : {}),
      ...(flags.queryTimeoutSec !== undefined ? { queryTimeoutSec: flags.queryTimeoutSec } : {}),
      ...(flags.explicitToken !== undefined ? { explicitToken: flags.explicitToken } : {}),
      rotateToken: flags.rotateToken,
      ...(flags.disableRemoteQuery !== undefined
        ? { disableRemoteQuery: flags.disableRemoteQuery }
        : {}),
      ...(flags.machineName !== undefined ? { machineName: flags.machineName } : {}),
      ...(flags.localWatch !== undefined ? { localWatch: flags.localWatch } : {}),
      prewarmQueryPool: true,
      version,
    });
  } catch (err) {
    if (err instanceof ObeliskServerAlreadyRunningError) {
      const authCfg = readServerAuthConfig(dataDir);
      process.stdout.write(
        `Obelisk server is already running at ${err.baseUrl} (PID ${err.lock.pid})\n`
          + `  Active token hint: ${authCfg?.token_hint ?? 'configured'} (pass --rotate-token to mint a new token)\n`
          + `  obelisk remote set ${err.baseUrl} --token <your-server-token>\n`,
      );
      return;
    }
    throw err;
  }

  process.stdout.write(
    `Obelisk server listening at ${server.baseUrl} (foreground, PID ${process.pid})\n`
      + `  Machine: ${server.serverMachine.machine_name} (${server.serverMachine.machine_id})\n`
      + (server.issuedToken !== null
        ? `\nConnect another machine (token shown once; only SHA-256 is stored in server.json):\n  ${server.onboardingCommand}\n`
        : `\nActive token hint: ${server.tokenHint} (pass --rotate-token to mint a new token)\n  ${server.onboardingCommand}\n`),
  );

  await new Promise<void>((resolveStop) => {
    let stopping = false;
    const onSignal = () => {
      if (stopping) return;
      stopping = true;
      void server.close().finally(() => resolveStop());
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });
}
