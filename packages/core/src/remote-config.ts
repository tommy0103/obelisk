// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Client `<dataDir>/remote.json` (0600) persistence, `OBELISK_REMOTE_URL` /
// `OBELISK_REMOTE_TOKEN` precedence resolution, and transport security validation
// (enforcing `https://` for public hosts while allowing `http://` on Tailscale,
// loopback, and RFC1918 / ULA private LANs).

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
import { dirname, join, resolve } from 'node:path';

import { classifyBindHost } from './network-boundary.ts';
import { resolveObeliskPaths } from './paths.ts';
import type { ServerAuthMode } from './server-auth.ts';

export interface PersistedRemoteConfig {
  readonly version: 1;
  readonly url: string;
  readonly auth_mode: ServerAuthMode;
  readonly token?: string;
  readonly allow_insecure_http?: boolean;
  readonly autostart: boolean;
  readonly server_machine_id?: string;
  readonly server_machine_name?: string;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ResolvedRemoteTarget {
  readonly source: 'env' | 'file';
  readonly url: string;
  readonly authMode: ServerAuthMode;
  readonly token: string;
  readonly autostart: boolean;
}

export function normalizeAndValidateRemoteUrl(
  rawUrl: string,
  { allowInsecureHttp = false }: { readonly allowInsecureHttp?: boolean } = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Remote URL must not be empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid remote URL "${rawUrl}": ${(err as Error).message}`, { cause: err });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported remote URL protocol "${parsed.protocol}"; expected http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Remote URL must not embed credentials; pass --token or OBELISK_REMOTE_TOKEN');
  }
  if (parsed.protocol === 'http:' && !allowInsecureHttp) {
    const hostCheck = classifyBindHost(parsed.hostname);
    if (!hostCheck.allowedInLayer1) {
      throw new Error(
        `Refusing plaintext http:// connection to non-private public host "${parsed.hostname}"; use https://, connect over Tailscale/private LAN, or pass --allow-insecure-http explicitly`,
      );
    }
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

function writeRemoteJsonAtomic(remotePath: string, config: PersistedRemoteConfig): void {
  const abs = resolve(remotePath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.obelisk-rem-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows ACLs
    }
    renameSync(tmp, abs);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary exception.
    }
    throw err;
  }
}

export function readPersistedRemoteConfig(
  dataDir = resolveObeliskPaths().dataDir,
): PersistedRemoteConfig | null {
  const remotePath = join(dataDir, 'remote.json');
  let raw: string;
  try {
    raw = readFileSync(remotePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<PersistedRemoteConfig> | null;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.url !== 'string') {
    throw new Error(`Invalid remote configuration at ${remotePath}`);
  }
  return {
    version: 1,
    url: normalizeAndValidateRemoteUrl(parsed.url, {
      allowInsecureHttp: parsed.allow_insecure_http === true,
    }),
    auth_mode: parsed.auth_mode === 'public' ? 'public' : 'private',
    ...(typeof parsed.token === 'string' ? { token: parsed.token } : {}),
    ...(parsed.allow_insecure_http ? { allow_insecure_http: true } : {}),
    autostart: parsed.autostart !== false,
    ...(typeof parsed.server_machine_id === 'string'
      ? { server_machine_id: parsed.server_machine_id }
      : {}),
    ...(typeof parsed.server_machine_name === 'string'
      ? { server_machine_name: parsed.server_machine_name }
      : {}),
    created_at: typeof parsed.created_at === 'string' ? parsed.created_at : new Date().toISOString(),
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
  };
}

export function writePersistedRemoteConfig(
  input: {
    readonly url: string;
    readonly auth_mode?: ServerAuthMode;
    readonly token?: string;
    readonly allow_insecure_http?: boolean;
    readonly autostart?: boolean;
    readonly server_machine_id?: string;
    readonly server_machine_name?: string;
  },
  dataDir = resolveObeliskPaths().dataDir,
): PersistedRemoteConfig {
  const existing = existsSync(join(dataDir, 'remote.json'))
    ? (() => {
        try {
          return readPersistedRemoteConfig(dataDir);
        } catch {
          return null;
        }
      })()
    : null;
  const nowIso = new Date().toISOString();
  const normalizedUrl = normalizeAndValidateRemoteUrl(input.url, {
    allowInsecureHttp: input.allow_insecure_http === true,
  });
  const next: PersistedRemoteConfig = {
    version: 1,
    url: normalizedUrl,
    auth_mode: input.auth_mode ?? existing?.auth_mode ?? 'private',
    ...(input.token !== undefined
      ? { token: input.token }
      : existing?.token !== undefined
        ? { token: existing.token }
        : {}),
    ...(input.allow_insecure_http ? { allow_insecure_http: true } : {}),
    autostart: input.autostart ?? existing?.autostart ?? true,
    ...(input.server_machine_id !== undefined
      ? { server_machine_id: input.server_machine_id }
      : existing?.server_machine_id !== undefined
        ? { server_machine_id: existing.server_machine_id }
        : {}),
    ...(input.server_machine_name !== undefined
      ? { server_machine_name: input.server_machine_name }
      : existing?.server_machine_name !== undefined
        ? { server_machine_name: existing.server_machine_name }
        : {}),
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };
  writeRemoteJsonAtomic(join(dataDir, 'remote.json'), next);
  return next;
}

export function clearPersistedRemoteConfig(dataDir = resolveObeliskPaths().dataDir): boolean {
  const remotePath = join(dataDir, 'remote.json');
  if (!existsSync(remotePath)) return false;
  rmSync(remotePath, { force: true });
  return true;
}

export function resolveActiveRemoteTarget({
  dataDir = resolveObeliskPaths().dataDir,
  env = process.env,
}: {
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): ResolvedRemoteTarget | null {
  const envUrl = env['OBELISK_REMOTE_URL']?.trim();
  if (envUrl) {
    const envToken = env['OBELISK_REMOTE_TOKEN']?.trim();
    if (!envToken) {
      throw new Error(
        'OBELISK_REMOTE_URL is set without OBELISK_REMOTE_TOKEN; provide OBELISK_REMOTE_TOKEN for Layer 1 remote authentication',
      );
    }
    const allowInsecure = env['OBELISK_REMOTE_ALLOW_INSECURE_HTTP'] === '1';
    return {
      source: 'env',
      url: normalizeAndValidateRemoteUrl(envUrl, { allowInsecureHttp: allowInsecure }),
      authMode: 'private',
      token: envToken,
      autostart: false,
    };
  }

  const persisted = readPersistedRemoteConfig(dataDir);
  if (!persisted) return null;
  if (!persisted.token) {
    throw new Error(
      `Remote target "${persisted.url}" in ${join(dataDir, 'remote.json')} is missing authentication credentials; re-run "obelisk remote set"`,
    );
  }
  return {
    source: 'file',
    url: persisted.url,
    authMode: persisted.auth_mode,
    token: persisted.token,
    autostart: persisted.autostart,
  };
}
