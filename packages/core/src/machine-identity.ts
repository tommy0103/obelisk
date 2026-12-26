// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Three-layer machine identity (`<dataDir>/machine.json`, 0600):
// 1. 128-bit CSPRNG `machine_id` (`m_<32-hex>`, decoupled from `machine_name` & `settings.json`)
// 2. Host hardware UUID fingerprint (`host_fingerprint`) to auto-rotate cloned `~/.obelisk` dirs
// 3. Per-machine 256-bit `machine_secret` verified against server registrations

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { resolveObeliskPaths } from './paths.ts';
import { sha256Hex } from './usf-hash.ts';

export interface LocalMachineStamp {
  readonly machineId: string;
  readonly machineName?: string | null;
}

export interface MachineIdentity {
  readonly version: 1;
  readonly machine_id: string;
  readonly machine_secret: string;
  readonly machine_name: string;
  readonly host_fingerprint: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface MachineIdentityOptions {
  readonly dataDir?: string;
  readonly hostname?: string;
  readonly detectHostUuid?: () => string | null;
}

const MACHINE_ID_RE = /^m_[0-9a-f]{32}$/;

let cachedSystemHostUuid: string | null | undefined;

export function isValidMachineId(value: unknown): value is string {
  return typeof value === 'string' && MACHINE_ID_RE.test(value);
}

function generateMachineId(): string {
  return `m_${randomBytes(16).toString('hex')}`;
}

function generateMachineSecret(): string {
  return randomBytes(32).toString('base64url');
}

function detectSystemHostUuid(): string | null {
  if (cachedSystemHostUuid !== undefined) return cachedSystemHostUuid;
  try {
    if (process.platform === 'linux') {
      for (const candidate of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const id = readFileSync(candidate, 'utf8').trim();
          if (id.length >= 8) {
            cachedSystemHostUuid = `linux:${id}`;
            return cachedSystemHostUuid;
          }
        } catch {
          // Try fallback path.
        }
      }
      cachedSystemHostUuid = null;
      return null;
    }

    if (process.platform === 'darwin') {
      const res = spawnSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
        encoding: 'utf8',
        timeout: 1500,
      });
      if (res.status === 0 && typeof res.stdout === 'string') {
        const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(res.stdout);
        if (match?.[1]?.trim()) {
          cachedSystemHostUuid = `darwin:${match[1].trim()}`;
          return cachedSystemHostUuid;
        }
      }
      cachedSystemHostUuid = null;
      return null;
    }

    if (process.platform === 'win32') {
      const res = spawnSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 1500, windowsHide: true },
      );
      if (res.status === 0 && typeof res.stdout === 'string') {
        const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(res.stdout);
        if (match?.[1]?.trim()) {
          cachedSystemHostUuid = `win32:${match[1].trim().toLowerCase()}`;
          return cachedSystemHostUuid;
        }
      }
      cachedSystemHostUuid = null;
      return null;
    }
  } catch {
    // Non-fatal: headless/sandboxed containers without hardware UUID fall back to null.
  }
  cachedSystemHostUuid = null;
  return null;
}

function computeHostFingerprint(rawUuid: string | null): string | null {
  if (typeof rawUuid !== 'string') return null;
  const trimmed = rawUuid.trim();
  return trimmed.length > 0 ? sha256Hex(trimmed) : null;
}

function writePrivateJsonAtomic(targetPath: string, value: unknown): void {
  const abs = resolve(targetPath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.obelisk-priv-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows ACLs do not support POSIX mode bits.
    }
    renameSync(tmp, abs);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary write error.
    }
    throw err;
  }
}

function resetLocalSyncStateAndDeviceKeys(dataDir: string, clearDeviceKeys: boolean): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      rmSync(join(dataDir, `sync-state.sqlite${suffix}`), { force: true });
    } catch {
      // Best-effort cleanup of local sync cursor state.
    }
  }
  if (!clearDeviceKeys) return;
  const remotePath = join(dataDir, 'remote.json');
  if (!existsSync(remotePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(remotePath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = { ...(parsed as Record<string, unknown>) };
      let changed = false;
      for (const key of ['private_key_pkcs8', 'public_key_spki', 'registered_machine_id']) {
        if (key in record) {
          delete record[key];
          changed = true;
        }
      }
      if (changed) writePrivateJsonAtomic(remotePath, record);
    }
  } catch {
    // Corrupted remote.json is handled when remote configuration is read.
  }
}

function readExistingMachineIdentity(machinePath: string): MachineIdentity | null {
  let raw: string;
  try {
    raw = readFileSync(machinePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<MachineIdentity> | null;
    if (
      !parsed
      || typeof parsed !== 'object'
      || !isValidMachineId(parsed.machine_id)
      || typeof parsed.machine_secret !== 'string'
      || parsed.machine_secret.trim().length < 32
      || typeof parsed.machine_name !== 'string'
      || parsed.machine_name.trim().length === 0
    ) {
      return null;
    }
    return {
      version: 1,
      machine_id: parsed.machine_id,
      machine_secret: parsed.machine_secret,
      machine_name: parsed.machine_name.trim(),
      host_fingerprint: typeof parsed.host_fingerprint === 'string' && parsed.host_fingerprint.length > 0
        ? parsed.host_fingerprint
        : null,
      created_at: typeof parsed.created_at === 'string' ? parsed.created_at : new Date().toISOString(),
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function resolveDefaultMachineName(overrideHostname?: string): string {
  const candidate = (overrideHostname ?? osHostname() ?? '').trim();
  return candidate.length > 0 ? candidate : 'obelisk-host';
}

export function loadOrCreateMachineIdentity(options: MachineIdentityOptions = {}): MachineIdentity {
  const dataDir = options.dataDir ?? resolveObeliskPaths().dataDir;
  const machinePath = join(dataDir, 'machine.json');
  const detectUuid = options.detectHostUuid ?? detectSystemHostUuid;
  const currentFingerprint = computeHostFingerprint(detectUuid());
  const existing = readExistingMachineIdentity(machinePath);
  const nowIso = new Date().toISOString();

  if (existing !== null) {
    // Cloned `~/.obelisk` directory onto a different physical/VM host: rotate identity cleanly.
    if (
      existing.host_fingerprint !== null
      && currentFingerprint !== null
      && existing.host_fingerprint !== currentFingerprint
    ) {
      resetLocalSyncStateAndDeviceKeys(dataDir, true);
      const rotated: MachineIdentity = {
        version: 1,
        machine_id: generateMachineId(),
        machine_secret: generateMachineSecret(),
        machine_name: resolveDefaultMachineName(options.hostname),
        host_fingerprint: currentFingerprint,
        created_at: nowIso,
        updated_at: nowIso,
      };
      writePrivateJsonAtomic(machinePath, rotated);
      return rotated;
    }

    // Upgrade null fingerprint in place once hardware UUID becomes readable, preserving machine_id.
    if (existing.host_fingerprint === null && currentFingerprint !== null) {
      const upgraded: MachineIdentity = {
        ...existing,
        host_fingerprint: currentFingerprint,
        updated_at: nowIso,
      };
      writePrivateJsonAtomic(machinePath, upgraded);
      return upgraded;
    }

    return existing;
  }

  const created: MachineIdentity = {
    version: 1,
    machine_id: generateMachineId(),
    machine_secret: generateMachineSecret(),
    machine_name: resolveDefaultMachineName(options.hostname),
    host_fingerprint: currentFingerprint,
    created_at: nowIso,
    updated_at: nowIso,
  };
  writePrivateJsonAtomic(machinePath, created);
  return created;
}

export function updateMachineName(
  machineName: string,
  options: MachineIdentityOptions = {},
): MachineIdentity {
  const trimmed = machineName.trim();
  if (!trimmed) {
    throw new Error('Machine name must be a non-empty string');
  }
  const dataDir = options.dataDir ?? resolveObeliskPaths().dataDir;
  const machinePath = join(dataDir, 'machine.json');
  const current = loadOrCreateMachineIdentity(options);
  if (current.machine_name === trimmed) return current;
  const updated: MachineIdentity = {
    ...current,
    machine_name: trimmed,
    updated_at: new Date().toISOString(),
  };
  writePrivateJsonAtomic(machinePath, updated);
  return updated;
}

export function rotateMachineIdentity(options: MachineIdentityOptions = {}): MachineIdentity {
  const dataDir = options.dataDir ?? resolveObeliskPaths().dataDir;
  const machinePath = join(dataDir, 'machine.json');
  const current = loadOrCreateMachineIdentity(options);
  resetLocalSyncStateAndDeviceKeys(dataDir, false);
  const nowIso = new Date().toISOString();
  const rotated: MachineIdentity = {
    version: 1,
    machine_id: generateMachineId(),
    machine_secret: generateMachineSecret(),
    machine_name: options.hostname?.trim() || current.machine_name,
    host_fingerprint: current.host_fingerprint,
    created_at: nowIso,
    updated_at: nowIso,
  };
  writePrivateJsonAtomic(machinePath, rotated);
  return rotated;
}

/**
 * Read `<dataDir>/machine.json` if already present on disk without creating files or
 * spawning OS hardware-UUID subprocesses. Used by local & Desktop indexers to unfence
 * local self-contained sessions previously stamped by `obelisk serve`.
 */
export function readExistingMachineStamp(
  dataDir = resolveObeliskPaths().dataDir,
): LocalMachineStamp | undefined {
  const existing = readExistingMachineIdentity(join(dataDir, 'machine.json'));
  if (!existing) return undefined;
  return {
    machineId: existing.machine_id,
    machineName: existing.machine_name,
  };
}
