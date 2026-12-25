// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Cross-platform zero-root OS autostart & background daemon supervisor for
// `obelisk serve` (`serve`) and `obelisk remote set` (`sync`):
//   - macOS: `~/Library/LaunchAgents/com.obelisk.<kind>.plist` (`launchctl`)
//   - Linux: `~/.config/systemd/user/obelisk-<kind>.service` (`systemctl --user`)
//   - Windows: Task Scheduler (`schtasks /SC ONLOGON /RL LIMITED`, `windowsHide`)
//   - Custom `HOME` / `OBELISK_HOME` / XDG / containers / headless SSH:
//     `dataDir`-scoped detached background daemon + `< 1ms` CLI lazy PID/version
//     self-revive (`daemon-<kind>.pid.json`), ensuring `npm test` and isolated
//     environments NEVER touch host OS LaunchAgents, systemd units, or Task Scheduler.
//   - Zero plaintext tokens or secrets are ever placed in argv or unit files.

import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  probeActiveServerForDataDir,
  readServerAuthConfig,
  readServerLockRecord,
  resolveObeliskPaths,
} from '../../core/src/core.ts';

export type AutostartServiceKind = 'serve' | 'sync';
export type AutostartBackend = 'launchd' | 'systemd' | 'schtasks' | 'daemon';

export interface DaemonPidRecord {
  readonly pid: number;
  readonly version: string;
  readonly kind: AutostartServiceKind;
  readonly started_at: string;
  readonly node_path: string;
  readonly cli_entry_path: string;
  readonly cli_entry_mtime_ms?: number;
}

export interface AutostartStatus {
  readonly kind: AutostartServiceKind;
  readonly backend: AutostartBackend;
  readonly enabled: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly version: string | null;
  readonly servicePath: string | null;
  readonly lingerEnabled?: boolean;
}

function escapeXml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function escapeSystemdArg(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function daemonSubcommandForKind(kind: AutostartServiceKind): string {
  return kind === 'serve' ? '__daemon-serve' : '__daemon-sync';
}

/** @internal Exported for tests. */
export function renderLaunchAgentPlist(params: {
  readonly kind: AutostartServiceKind;
  readonly nodePath: string;
  readonly cliEntryPath: string;
  readonly dataDir: string;
  readonly logDir?: string;
  readonly extraArgs?: readonly string[];
}): string {
  const label = `com.obelisk.${params.kind}`;
  const logDir = params.logDir ?? join(params.dataDir, 'logs');
  const outLog = join(logDir, `${params.kind}.out.log`);
  const errLog = join(logDir, `${params.kind}.err.log`);
  const argv = [
    params.nodePath,
    '--disable-warning=ExperimentalWarning',
    params.cliEntryPath,
    daemonSubcommandForKind(params.kind),
    ...(params.extraArgs ?? []),
  ];
  const nodeDir = dirname(params.nodePath);
  const safePath = `${nodeDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
  const envEntries: Array<readonly [string, string]> = [['PATH', safePath]];
  for (const key of ['OBELISK_USE_XDG', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const) {
    const val = process.env[key]?.trim();
    if (val) envEntries.push([key, val]);
  }
  const envXml = envEntries
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');
  const argsXml = argv.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(params.dataDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${escapeXml(outLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(errLog)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
</dict>
</plist>
`;
}

/** @internal Exported for tests. */
export function renderSystemdUserService(params: {
  readonly kind: AutostartServiceKind;
  readonly nodePath: string;
  readonly cliEntryPath: string;
  readonly dataDir: string;
  readonly extraArgs?: readonly string[];
}): string {
  const argv = [
    params.nodePath,
    '--disable-warning=ExperimentalWarning',
    params.cliEntryPath,
    daemonSubcommandForKind(params.kind),
    ...(params.extraArgs ?? []),
  ];
  const execStart = argv.map((a) => `"${escapeSystemdArg(a)}"`).join(' ');
  const desc =
    params.kind === 'serve'
      ? 'Obelisk Headless Turn Server (obelisk serve)'
      : 'Obelisk Remote Sync Watcher (obelisk remote)';
  const envLines: string[] = [];
  for (const key of ['OBELISK_USE_XDG', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const) {
    const val = process.env[key]?.trim();
    if (val) envLines.push(`Environment="${key}=${escapeSystemdArg(val)}"`);
  }

  return `[Unit]
Description=${desc}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${params.dataDir}
${envLines.length > 0 ? `${envLines.join('\n')}\n` : ''}ExecStart=${execStart}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
}

/** @internal Exported for tests. */
export function buildWindowsSchtasksCommand(params: {
  readonly kind: AutostartServiceKind;
  readonly nodePath: string;
  readonly cliEntryPath: string;
  readonly extraArgs?: readonly string[];
  readonly vbsLauncherPath?: string;
}): {
  readonly taskName: string;
  readonly createArgs: readonly string[];
  readonly runArgs: readonly string[];
  readonly endArgs: readonly string[];
  readonly deleteArgs: readonly string[];
  readonly vbsContent?: string;
} {
  const taskName = params.kind === 'serve' ? 'Obelisk\\Serve' : 'Obelisk\\Sync';
  const extra = (params.extraArgs ?? []).map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
  const nodeCmd = `"${params.nodePath}" --disable-warning=ExperimentalWarning "${params.cliEntryPath}" ${daemonSubcommandForKind(params.kind)}${extra ? ` ${extra}` : ''}`;

  if (params.vbsLauncherPath) {
    const escapedForVbs = nodeCmd.replaceAll('"', '""');
    const vbsContent =
      `Set WshShell = CreateObject("WScript.Shell")\r\n`
      + `WshShell.Run "${escapedForVbs}", 0, False\r\n`;
    const tr = `wscript.exe //B //Nologo "${params.vbsLauncherPath}"`;
    return {
      taskName,
      createArgs: ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN', taskName, '/TR', tr],
      runArgs: ['/Run', '/TN', taskName],
      endArgs: ['/End', '/TN', taskName],
      deleteArgs: ['/Delete', '/F', '/TN', taskName],
      vbsContent,
    };
  }

  return {
    taskName,
    createArgs: ['/Create', '/F', '/SC', 'ONLOGON', '/RL', 'LIMITED', '/TN', taskName, '/TR', nodeCmd],
    runArgs: ['/Run', '/TN', taskName],
    endArgs: ['/End', '/TN', taskName],
    deleteArgs: ['/Delete', '/F', '/TN', taskName],
  };
}

function normalizeComparableOsPath(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSubpathOrSame(parentDir: string, candidatePath: string): boolean {
  const p = normalizeComparableOsPath(parentDir);
  const c = normalizeComparableOsPath(candidatePath);
  if (p === c) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return p.endsWith(sep) ? c.startsWith(p) : c.startsWith(`${p}${sep}`);
}

/** @internal Exported for tests. */
export function isIsolatedOrCustomEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  explicitDataDir?: string,
): boolean {
  const forced = env['OBELISK_AUTOSTART_BACKEND']?.trim();
  if (forced === 'daemon') return true;
  if (forced === 'os') return false;

  if (env['OBELISK_HOME']?.trim()) return true;
  if (env['NODE_TEST_CONTEXT']?.trim()) return true;

  let osAccountHome: string;
  try {
    osAccountHome = resolve(userInfo().homedir);
    const activeHome = resolve(env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir());
    if (normalizeComparableOsPath(activeHome) !== normalizeComparableOsPath(osAccountHome)) {
      return true;
    }
  } catch {
    return true;
  }

  // Standard XDG_CONFIG_HOME / XDG_DATA_HOME inside the user's real HOME (e.g. ~/.config, ~/.local/share)
  // is normal on Linux desktops; only treat XDG overrides pointing OUTSIDE the user's HOME as isolated!
  for (const xdgKey of ['XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const) {
    const rawXdg = env[xdgKey]?.trim();
    if (rawXdg && !isSubpathOrSame(osAccountHome, rawXdg)) {
      return true;
    }
  }

  if (explicitDataDir !== undefined) {
    const defaultDotObelisk = join(osAccountHome, '.obelisk');
    const xdgDataBase = env['XDG_DATA_HOME']?.trim() || join(osAccountHome, '.local', 'share');
    const defaultXdgObelisk = join(xdgDataBase, 'obelisk');
    const normExplicit = normalizeComparableOsPath(explicitDataDir);
    if (
      normExplicit !== normalizeComparableOsPath(defaultDotObelisk)
      && normExplicit !== normalizeComparableOsPath(defaultXdgObelisk)
    ) {
      return true;
    }
  }

  if (process.platform === 'linux') {
    if (existsSync('/.dockerenv') || existsSync('/run/.containerenv')) return true;
  }

  return false;
}

function pidFilePath(kind: AutostartServiceKind, dataDir: string): string {
  return join(dataDir, `daemon-${kind}.pid.json`);
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function readDaemonPidRecord(
  kind: AutostartServiceKind,
  dataDir = resolveObeliskPaths().dataDir,
): DaemonPidRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(pidFilePath(kind, dataDir), 'utf8')) as Partial<DaemonPidRecord> | null;
    if (
      !parsed
      || typeof parsed !== 'object'
      || typeof parsed.pid !== 'number'
      || typeof parsed.version !== 'string'
    ) {
      return null;
    }
    return parsed as DaemonPidRecord;
  } catch {
    return null;
  }
}

function readCliEntryMtimeMs(cliEntryPath: string): number | undefined {
  if (!cliEntryPath) return undefined;
  try {
    return statSync(cliEntryPath).mtimeMs;
  } catch {
    return undefined;
  }
}

export function writeDaemonPidRecord(
  kind: AutostartServiceKind,
  version: string,
  dataDir = resolveObeliskPaths().dataDir,
  {
    pid = process.pid,
    nodePath = process.execPath,
    cliEntryPath = process.argv[1] ?? '',
  }: {
    readonly pid?: number;
    readonly nodePath?: string;
    readonly cliEntryPath?: string;
  } = {},
): DaemonPidRecord {
  mkdirSync(dataDir, { recursive: true });
  const cliMtimeMs = readCliEntryMtimeMs(cliEntryPath);
  const record: DaemonPidRecord = {
    pid,
    version,
    kind,
    started_at: new Date().toISOString(),
    node_path: nodePath,
    cli_entry_path: cliEntryPath,
    ...(cliMtimeMs !== undefined ? { cli_entry_mtime_ms: cliMtimeMs } : {}),
  };
  const target = pidFilePath(kind, dataDir);
  const tmp = join(dataDir, `.daemon-${kind}-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows ACLs
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary exception.
    }
    throw err;
  }
  return record;
}

export function removeDaemonPidRecord(
  kind: AutostartServiceKind,
  expectedPid?: number,
  dataDir = resolveObeliskPaths().dataDir,
): void {
  const existing = readDaemonPidRecord(kind, dataDir);
  if (expectedPid !== undefined && existing && existing.pid !== expectedPid) return;
  try {
    rmSync(pidFilePath(kind, dataDir), { force: true });
  } catch {
    // Best effort.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function terminatePid(pid: number, graceMs = 2000): Promise<void> {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(40);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      return;
    }
    const hardDeadline = Date.now() + 500;
    while (Date.now() < hardDeadline && isPidAlive(pid)) {
      await sleep(25);
    }
  }
}

async function requestAdminShutdownIfServing(dataDir: string): Promise<number | null> {
  const lock = readServerLockRecord(dataDir);
  if (!lock) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  timer.unref?.();
  try {
    await fetch(`${lock.base_url}/v1/admin/shutdown`, {
      method: 'POST',
      headers: {
        'x-obelisk-local-admin': lock.local_admin_token,
      },
      signal: controller.signal,
    });
  } catch {
    // Process may already be down; fall back to PID termination.
  } finally {
    clearTimeout(timer);
  }
  return lock.pid;
}

function spawnDetachedDaemonProcess(params: {
  readonly kind: AutostartServiceKind;
  readonly cliEntryPath: string;
  readonly version: string;
  readonly dataDir: string;
  readonly extraArgs?: readonly string[];
}): number {
  const logDir = join(params.dataDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const outFd = openSync(join(logDir, `${params.kind}.out.log`), 'a', 0o600);
  const errFd = openSync(join(logDir, `${params.kind}.err.log`), 'a', 0o600);
  let childPid: number | undefined;
  try {
    const child = spawn(
      process.execPath,
      [
        '--disable-warning=ExperimentalWarning',
        params.cliEntryPath,
        daemonSubcommandForKind(params.kind),
        ...(params.extraArgs ?? []),
      ],
      {
        cwd: params.dataDir,
        env: process.env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      },
    );
    childPid = child.pid;
    child.unref();
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
  if (!childPid) {
    throw new Error(`Failed to spawn background Obelisk ${params.kind} daemon`);
  }
  writeDaemonPidRecord(params.kind, params.version, params.dataDir, {
    pid: childPid,
    nodePath: process.execPath,
    cliEntryPath: params.cliEntryPath,
  });
  return childPid;
}

function launchAgentPlistPath(kind: AutostartServiceKind): string {
  return join(homedir(), 'Library', 'LaunchAgents', `com.obelisk.${kind}.plist`);
}

function systemdUnitPath(kind: AutostartServiceKind): string {
  return join(homedir(), '.config', 'systemd', 'user', `obelisk-${kind}.service`);
}

function checkLinuxLingerEnabled(): boolean {
  try {
    const username = userInfo().username;
    return existsSync(`/var/lib/systemd/linger/${username}`);
  } catch {
    return false;
  }
}

function tryInstallOsAutostart(params: {
  readonly kind: AutostartServiceKind;
  readonly cliEntryPath: string;
  readonly dataDir: string;
  readonly extraArgs?: readonly string[];
}): { readonly ok: boolean; readonly backend: AutostartBackend; readonly servicePath: string | null } {
  if (process.platform === 'darwin') {
    const plistPath = launchAgentPlistPath(params.kind);
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid === null) return { ok: false, backend: 'daemon', servicePath: null };
    mkdirSync(dirname(plistPath), { recursive: true });
    mkdirSync(join(params.dataDir, 'logs'), { recursive: true });
    const plist = renderLaunchAgentPlist({
      kind: params.kind,
      nodePath: process.execPath,
      cliEntryPath: params.cliEntryPath,
      dataDir: params.dataDir,
      ...(params.extraArgs ? { extraArgs: params.extraArgs } : {}),
    });
    writeFileSync(plistPath, plist, { encoding: 'utf8', mode: 0o644 });

    const domain = `gui/${uid}`;
    const serviceTarget = `${domain}/com.obelisk.${params.kind}`;
    spawnSync('launchctl', ['bootout', domain, plistPath], { stdio: 'ignore' });
    const boot = spawnSync('launchctl', ['bootstrap', domain, plistPath], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    if (boot.status !== 0) {
      const legacy = spawnSync('launchctl', ['load', '-w', plistPath], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      if (legacy.status !== 0) {
        rmSync(plistPath, { force: true });
        return { ok: false, backend: 'daemon', servicePath: null };
      }
    }
    spawnSync('launchctl', ['kickstart', '-k', serviceTarget], { stdio: 'ignore' });
    return { ok: true, backend: 'launchd', servicePath: plistPath };
  }

  if (process.platform === 'linux') {
    const probe = spawnSync('systemctl', ['--user', 'show-environment'], {
      stdio: 'ignore',
    });
    if (probe.status !== 0) {
      return { ok: false, backend: 'daemon', servicePath: null };
    }
    const unitName = `obelisk-${params.kind}.service`;
    const unitPath = systemdUnitPath(params.kind);
    mkdirSync(dirname(unitPath), { recursive: true });
    writeFileSync(
      unitPath,
      renderSystemdUserService({
        kind: params.kind,
        nodePath: process.execPath,
        cliEntryPath: params.cliEntryPath,
        dataDir: params.dataDir,
        ...(params.extraArgs ? { extraArgs: params.extraArgs } : {}),
      }),
      { encoding: 'utf8', mode: 0o644 },
    );
    const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
    const enable = spawnSync('systemctl', ['--user', 'enable', '--now', unitName], {
      stdio: 'pipe',
    });
    spawnSync('systemctl', ['--user', 'restart', unitName], { stdio: 'ignore' });
    if (reload.status !== 0 || enable.status !== 0) {
      rmSync(unitPath, { force: true });
      return { ok: false, backend: 'daemon', servicePath: null };
    }
    if (!checkLinuxLingerEnabled()) {
      try {
        const username = userInfo().username;
        spawnSync('loginctl', ['enable-linger', username], {
          stdio: 'ignore',
          timeout: 2000,
        });
      } catch {
        // Non-fatal: `serve start` prints a tip if linger remains disabled.
      }
    }
    return { ok: true, backend: 'systemd', servicePath: unitPath };
  }

  if (process.platform === 'win32') {
    mkdirSync(params.dataDir, { recursive: true });
    const vbsLauncherPath = join(params.dataDir, `autostart-${params.kind}.vbs`);
    const cmds = buildWindowsSchtasksCommand({
      kind: params.kind,
      nodePath: process.execPath,
      cliEntryPath: params.cliEntryPath,
      vbsLauncherPath,
      ...(params.extraArgs ? { extraArgs: params.extraArgs } : {}),
    });
    if (cmds.vbsContent) {
      writeFileSync(vbsLauncherPath, cmds.vbsContent, { encoding: 'utf8', mode: 0o600 });
    }
    const created = spawnSync('schtasks.exe', [...cmds.createArgs], {
      stdio: 'pipe',
      windowsHide: true,
    });
    if (created.status !== 0) {
      rmSync(vbsLauncherPath, { force: true });
      return { ok: false, backend: 'daemon', servicePath: null };
    }
    spawnSync('schtasks.exe', [...cmds.runArgs], { stdio: 'ignore', windowsHide: true });
    return { ok: true, backend: 'schtasks', servicePath: cmds.taskName };
  }

  return { ok: false, backend: 'daemon', servicePath: null };
}

function uninstallOsAutostartIfPresent(kind: AutostartServiceKind, dataDir: string): void {
  if (isIsolatedOrCustomEnvironment(process.env, dataDir)) return;

  if (process.platform === 'darwin') {
    const plistPath = launchAgentPlistPath(kind);
    if (!existsSync(plistPath)) return;
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null) {
      spawnSync('launchctl', ['bootout', `gui/${uid}`, plistPath], { stdio: 'ignore' });
    }
    spawnSync('launchctl', ['unload', '-w', plistPath], { stdio: 'ignore' });
    rmSync(plistPath, { force: true });
    return;
  }

  if (process.platform === 'linux') {
    const unitPath = systemdUnitPath(kind);
    if (!existsSync(unitPath)) return;
    const unitName = `obelisk-${kind}.service`;
    spawnSync('systemctl', ['--user', 'disable', '--now', unitName], { stdio: 'ignore' });
    rmSync(unitPath, { force: true });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    return;
  }

  if (process.platform === 'win32') {
    const cmds = buildWindowsSchtasksCommand({
      kind,
      nodePath: process.execPath,
      cliEntryPath: process.argv[1] ?? '',
    });
    spawnSync('schtasks.exe', [...cmds.endArgs], { stdio: 'ignore', windowsHide: true });
    spawnSync('schtasks.exe', [...cmds.deleteArgs], { stdio: 'ignore', windowsHide: true });
    rmSync(join(dataDir, `autostart-${kind}.vbs`), { force: true });
  }
}

function readErrLogTail(kind: AutostartServiceKind, dataDir: string): string {
  const errPath = join(dataDir, 'logs', `${kind}.err.log`);
  try {
    const text = readFileSync(errPath, 'utf8').trim();
    if (!text) return '';
    const lines = text.split('\n');
    return lines.slice(-12).join('\n');
  } catch {
    return '';
  }
}

export async function stopAutostartService(params: {
  readonly kind: AutostartServiceKind;
  readonly dataDir?: string;
}): Promise<void> {
  const dataDir = resolve(params.dataDir ?? resolveObeliskPaths().dataDir);
  uninstallOsAutostartIfPresent(params.kind, dataDir);

  const pids = new Set<number>();
  if (params.kind === 'serve') {
    const lockPid = await requestAdminShutdownIfServing(dataDir);
    if (lockPid) pids.add(lockPid);
  }
  const pidRec = readDaemonPidRecord(params.kind, dataDir);
  if (pidRec?.pid) pids.add(pidRec.pid);

  for (const pid of pids) {
    await terminatePid(pid);
  }

  removeDaemonPidRecord(params.kind, undefined, dataDir);
  if (params.kind === 'serve') {
    const staleLock = readServerLockRecord(dataDir);
    if (staleLock && !isPidAlive(staleLock.pid)) {
      try {
        rmSync(join(dataDir, 'server.lock.json'), { force: true });
      } catch {
        // Best effort.
      }
    }
  }
}

export async function startAutostartService(params: {
  readonly kind: AutostartServiceKind;
  readonly cliEntryPath: string;
  readonly version: string;
  readonly dataDir?: string;
  readonly autostart?: boolean;
  readonly extraArgs?: readonly string[];
}): Promise<AutostartStatus> {
  const dataDir = resolve(params.dataDir ?? resolveObeliskPaths().dataDir);
  const cliEntryPath = resolve(params.cliEntryPath);
  const useOsService =
    params.autostart !== false && !isIsolatedOrCustomEnvironment(process.env, dataDir);

  await stopAutostartService({ kind: params.kind, dataDir });

  let backend: AutostartBackend = 'daemon';
  let spawnedPid: number | null = null;

  if (useOsService) {
    const osRes = tryInstallOsAutostart({
      kind: params.kind,
      cliEntryPath,
      dataDir,
      ...(params.extraArgs ? { extraArgs: params.extraArgs } : {}),
    });
    if (osRes.ok) {
      backend = osRes.backend;
    }
  }

  if (backend === 'daemon') {
    spawnedPid = spawnDetachedDaemonProcess({
      kind: params.kind,
      cliEntryPath,
      version: params.version,
      dataDir,
      ...(params.extraArgs ? { extraArgs: params.extraArgs } : {}),
    });
  }

  if (params.kind === 'serve') {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const active = await probeActiveServerForDataDir(dataDir);
      if (active) {
        return getAutostartStatus({ kind: 'serve', dataDir });
      }
      if (spawnedPid !== null && !isPidAlive(spawnedPid)) {
        const tail = readErrLogTail('serve', dataDir);
        throw new Error(
          tail
            ? `Obelisk server failed to start:\n${tail}`
            : 'Obelisk server daemon exited prematurely during startup',
        );
      }
      await sleep(40);
    }
    const tail = readErrLogTail('serve', dataDir);
    if (spawnedPid !== null) {
      await terminatePid(spawnedPid);
      removeDaemonPidRecord('serve', spawnedPid, dataDir);
    }
    throw new Error(
      tail
        ? `Timed out waiting for Obelisk server startup:\n${tail}`
        : 'Timed out waiting for Obelisk server startup',
    );
  }

  // kind === 'sync': wait briefly for daemon PID registration & check it stays alive.
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const rec = readDaemonPidRecord('sync', dataDir);
    if (rec && isPidAlive(rec.pid)) {
      return getAutostartStatus({ kind: 'sync', dataDir });
    }
    if (spawnedPid !== null && !isPidAlive(spawnedPid)) {
      const tail = readErrLogTail('sync', dataDir);
      throw new Error(
        tail
          ? `Obelisk sync daemon failed to start:\n${tail}`
          : 'Obelisk sync daemon exited prematurely during startup',
      );
    }
    await sleep(25);
  }
  return getAutostartStatus({ kind: 'sync', dataDir });
}

export function getAutostartStatus(params: {
  readonly kind: AutostartServiceKind;
  readonly dataDir?: string;
}): AutostartStatus {
  const dataDir = resolve(params.dataDir ?? resolveObeliskPaths().dataDir);
  const isolated = isIsolatedOrCustomEnvironment(process.env, dataDir);
  const pidRec = readDaemonPidRecord(params.kind, dataDir);
  const srvLock = params.kind === 'serve' ? readServerLockRecord(dataDir) : null;

  const candidatePid =
    pidRec && isPidAlive(pidRec.pid)
      ? pidRec.pid
      : srvLock && isPidAlive(srvLock.pid)
        ? srvLock.pid
        : null;

  let backend: AutostartBackend = 'daemon';
  let servicePath: string | null = null;
  let enabled = candidatePid !== null;

  if (!isolated) {
    if (process.platform === 'darwin') {
      const p = launchAgentPlistPath(params.kind);
      if (existsSync(p)) {
        backend = 'launchd';
        servicePath = p;
        enabled = true;
      }
    } else if (process.platform === 'linux') {
      const p = systemdUnitPath(params.kind);
      if (existsSync(p)) {
        backend = 'systemd';
        servicePath = p;
        enabled = true;
      }
    } else if (process.platform === 'win32') {
      const taskName = params.kind === 'serve' ? 'Obelisk\\Serve' : 'Obelisk\\Sync';
      const q = spawnSync('schtasks.exe', ['/Query', '/TN', taskName], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (q.status === 0) {
        backend = 'schtasks';
        servicePath = taskName;
        enabled = true;
      }
    }
  }

  return {
    kind: params.kind,
    backend,
    enabled,
    running: candidatePid !== null,
    pid: candidatePid,
    version: pidRec?.version ?? srvLock?.version ?? null,
    servicePath,
    ...(backend === 'systemd' ? { lingerEnabled: checkLinuxLingerEnabled() } : {}),
  };
}

export function ensureLazySyncDaemonAlive(params: {
  readonly cliEntryPath: string;
  readonly version: string;
  readonly dataDir?: string;
}): void {
  const dataDir = resolve(params.dataDir ?? resolveObeliskPaths().dataDir);
  const resolvedEntry = resolve(params.cliEntryPath);
  const currentMtimeMs = readCliEntryMtimeMs(resolvedEntry);
  const rec = readDaemonPidRecord('sync', dataDir);
  const mtimeMatches =
    currentMtimeMs === undefined
    || (typeof rec?.cli_entry_mtime_ms === 'number'
      && Math.abs(rec.cli_entry_mtime_ms - currentMtimeMs) < 1);
  if (rec && rec.version === params.version && mtimeMatches && isPidAlive(rec.pid)) {
    return;
  }

  // When an OS login service (`launchd`, `systemd`, `schtasks`) owns `sync`, never spawn an
  // untracked duplicate detached process alongside the OS supervisor; kick the OS supervisor instead!
  const status = getAutostartStatus({ kind: 'sync', dataDir });
  if (status.enabled && status.backend !== 'daemon') {
    if (status.backend === 'launchd') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      if (uid !== null) {
        spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/com.obelisk.sync`], {
          stdio: 'ignore',
        });
      }
    } else if (status.backend === 'systemd') {
      spawnSync('systemctl', ['--user', 'restart', 'obelisk-sync.service'], {
        stdio: 'ignore',
      });
    } else if (status.backend === 'schtasks') {
      if (rec && isPidAlive(rec.pid)) {
        try {
          process.kill(rec.pid, 'SIGTERM');
        } catch {
          // Ignore
        }
      }
      spawnSync('schtasks.exe', ['/Run', '/TN', 'Obelisk\\Sync'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    }
    return;
  }

  if (rec && isPidAlive(rec.pid)) {
    try {
      process.kill(rec.pid, 'SIGTERM');
    } catch {
      // Best effort rotation on CLI version upgrade.
    }
  }
  try {
    spawnDetachedDaemonProcess({
      kind: 'sync',
      cliEntryPath: resolve(params.cliEntryPath),
      version: params.version,
      dataDir,
    });
  } catch {
    // Do not fail foreground retrieval queries if background daemon spawn is blocked by a sandbox.
  }
}

interface LazyServeTestOverrides {
  readonly status?: AutostartStatus;
  readonly uid?: number | null;
  readonly skipPidTerminate?: boolean;
  readonly skipWaitForReady?: boolean;
  readonly runSyncCommand?: (
    cmd: string,
    args: readonly string[],
  ) => { readonly status: number | null };
}

export async function ensureLazyServeDaemonAlive(params: {
  readonly cliEntryPath: string;
  readonly version: string;
  readonly dataDir?: string;
  readonly _testOverrides?: LazyServeTestOverrides;
}): Promise<boolean> {
  try {
    const dataDir = resolve(params.dataDir ?? resolveObeliskPaths().dataDir);
    const overrides = params._testOverrides;
    if (
      !overrides?.status
      && !existsSync(pidFilePath('serve', dataDir))
      && !existsSync(join(dataDir, 'server.json'))
    ) {
      return false;
    }

    const rec = readDaemonPidRecord('serve', dataDir);
    const lock = readServerLockRecord(dataDir);
    const status = overrides?.status ?? getAutostartStatus({ kind: 'serve', dataDir });
    const isOsManaged = status.backend !== 'daemon' && status.enabled;
    const isDaemonManaged = status.backend === 'daemon' && rec !== null;
    if (!isOsManaged && !isDaemonManaged) {
      return false;
    }

    const resolvedEntry = resolve(params.cliEntryPath);
    const currentMtimeMs = readCliEntryMtimeMs(resolvedEntry);
    const mtimeMatches =
      rec === null
      || currentMtimeMs === undefined
      || typeof rec.cli_entry_mtime_ms !== 'number'
      || Math.abs(rec.cli_entry_mtime_ms - currentMtimeMs) < 1;

    const activePid = overrides?.status
      ? (overrides.status.running ? overrides.status.pid : null)
      : rec && isPidAlive(rec.pid)
        ? rec.pid
        : lock && isPidAlive(lock.pid)
          ? lock.pid
          : null;

    const runningVersion = lock?.version ?? rec?.version ?? status.version;
    const pidVersionMatches = rec === null || rec.version === params.version;
    if (
      activePid !== null
      && runningVersion === params.version
      && pidVersionMatches
      && mtimeMatches
    ) {
      return false;
    }

    const previousPort = lock?.port;
    const authCfg = readServerAuthConfig(dataDir);

    // Drain active Writer Worker transactions and release the listening TCP socket
    // cleanly across all platforms (critical on Windows where SIGTERM is TerminateProcess).
    if (lock !== null && (overrides?.status?.running || isPidAlive(lock.pid))) {
      const lockPid = await requestAdminShutdownIfServing(dataDir);
      if (lockPid !== null && !overrides?.skipPidTerminate) {
        const drainDeadline = Date.now() + 1500;
        while (Date.now() < drainDeadline && isPidAlive(lockPid)) {
          await sleep(30);
        }
        if (isPidAlive(lockPid)) {
          await terminatePid(lockPid, 1000);
        }
      }
    }
    if (
      !overrides?.skipPidTerminate
      && rec !== null
      && isPidAlive(rec.pid)
      && rec.pid !== lock?.pid
    ) {
      await terminatePid(rec.pid, 1000);
    }

    const execCmd =
      overrides?.runSyncCommand
      ?? ((cmd: string, args: readonly string[]) =>
        spawnSync(cmd, [...args], { stdio: 'ignore', windowsHide: true }));

    if (isOsManaged) {
      if (status.backend === 'launchd') {
        const uid =
          overrides?.uid !== undefined
            ? overrides.uid
            : typeof process.getuid === 'function'
              ? process.getuid()
              : null;
        if (uid !== null) {
          execCmd('launchctl', ['kickstart', '-k', `gui/${uid}/com.obelisk.serve`]);
        }
      } else if (status.backend === 'systemd') {
        execCmd('systemctl', ['--user', 'restart', 'obelisk-serve.service']);
      } else if (status.backend === 'schtasks') {
        execCmd('schtasks.exe', ['/Run', '/TN', 'Obelisk\\Serve']);
      }
    } else {
      const extraArgs =
        authCfg?.default_port === undefined
        && typeof previousPort === 'number'
        && previousPort > 0
          ? ['--port', String(previousPort)]
          : [];
      spawnDetachedDaemonProcess({
        kind: 'serve',
        cliEntryPath: resolvedEntry,
        version: params.version,
        dataDir,
        ...(extraArgs.length > 0 ? { extraArgs } : {}),
      });
    }

    if (!overrides?.skipWaitForReady && !overrides?.runSyncCommand) {
      const readyDeadline = Date.now() + 3000;
      while (Date.now() < readyDeadline) {
        const active = await probeActiveServerForDataDir(dataDir);
        if (active && active.lock.version === params.version) {
          break;
        }
        await sleep(40);
      }
    }

    return true;
  } catch {
    // Best-effort rotation: never block foreground CLI queries inside restricted sandboxes.
    return false;
  }
}
