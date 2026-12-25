// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// `<dataDir>/server.json` (0600) zero-plaintext credential store, constant-time
// Layer 1 Bearer token verification, device registration with 409 conflict
// detection, and per-machine revocation.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { isValidMachineId } from './machine-identity.ts';
import { resolveObeliskPaths } from './paths.ts';
import { sha256Hex } from './usf-hash.ts';

export type ServerAuthMode = 'private' | 'public';
export type RegisteredMachineRole = 'full' | 'ingest-only';

export interface RegisteredMachineRecord {
  readonly machine_id: string;
  readonly machine_name: string;
  readonly auth_mode: ServerAuthMode;
  readonly role: RegisteredMachineRole;
  readonly secret_sha256?: string;
  readonly public_key_spki?: string;
  readonly registered_at: string;
  readonly last_seen_at: string;
  readonly revoked_at: string | null;
}

export interface ServerPersistedDefaults {
  readonly default_host?: string;
  readonly default_port?: number;
  readonly query_concurrency?: number;
  readonly query_timeout_sec?: number;
  readonly disable_remote_query?: boolean;
  readonly local_watch?: boolean;
}

export interface ServerAuthConfig extends ServerPersistedDefaults {
  readonly version: 1;
  readonly token_sha256: string;
  readonly token_hint: string;
  readonly machines: Readonly<Record<string, RegisteredMachineRecord>>;
  readonly created_at: string;
  readonly updated_at: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function generateLayer1BearerToken(): string {
  return `obk_${randomBytes(32).toString('base64url')}`;
}

function makeTokenHint(token: string): string {
  if (token.length <= 12) return 'obk_***';
  return `${token.slice(0, 8)}...${token.slice(-4)}`;
}

function timingSafeEqualHex(hexA: string, hexB: string): boolean {
  if (!SHA256_HEX_RE.test(hexA) || !SHA256_HEX_RE.test(hexB)) return false;
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function writeServerConfigAtomic(serverPath: string, config: ServerAuthConfig): void {
  const abs = resolve(serverPath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(
    dir,
    `.obelisk-srv-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Windows ACLs do not use POSIX mode bits.
    }
    renameSync(tmp, abs);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary write exception.
    }
    throw err;
  }
}

export function readServerAuthConfig(dataDir = resolveObeliskPaths().dataDir): ServerAuthConfig | null {
  const serverPath = join(dataDir, 'server.json');
  let raw: string;
  try {
    raw = readFileSync(serverPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<ServerAuthConfig> | null;
  if (
    !parsed
    || typeof parsed !== 'object'
    || typeof parsed.token_sha256 !== 'string'
    || !SHA256_HEX_RE.test(parsed.token_sha256)
  ) {
    throw new Error(`Corrupt server.json at ${serverPath}`);
  }
  const machines: Record<string, RegisteredMachineRecord> = {};
  if (parsed.machines && typeof parsed.machines === 'object') {
    for (const [id, entry] of Object.entries(parsed.machines)) {
      if (entry && typeof entry === 'object' && isValidMachineId(id)) {
        machines[id] = entry;
      }
    }
  }
  return {
    version: 1,
    token_sha256: parsed.token_sha256,
    token_hint: typeof parsed.token_hint === 'string' ? parsed.token_hint : 'obk_***',
    ...(typeof parsed.default_host === 'string' ? { default_host: parsed.default_host } : {}),
    ...(typeof parsed.default_port === 'number' ? { default_port: parsed.default_port } : {}),
    ...(typeof parsed.query_concurrency === 'number' ? { query_concurrency: parsed.query_concurrency } : {}),
    ...(typeof parsed.query_timeout_sec === 'number' ? { query_timeout_sec: parsed.query_timeout_sec } : {}),
    ...(typeof parsed.disable_remote_query === 'boolean' ? { disable_remote_query: parsed.disable_remote_query } : {}),
    ...(typeof parsed.local_watch === 'boolean' ? { local_watch: parsed.local_watch } : {}),
    machines,
    created_at: typeof parsed.created_at === 'string' ? parsed.created_at : new Date().toISOString(),
    updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
  };
}

export function ensureServerAuthConfig({
  dataDir = resolveObeliskPaths().dataDir,
  explicitToken,
  rotateToken = false,
  defaults,
  serverMachine,
}: {
  readonly dataDir?: string;
  readonly explicitToken?: string;
  readonly rotateToken?: boolean;
  readonly defaults?: ServerPersistedDefaults;
  readonly serverMachine?: {
    readonly machineId: string;
    readonly machineSecret: string;
    readonly machineName: string;
  };
} = {}): { readonly config: ServerAuthConfig; readonly issuedToken: string | null } {
  if (explicitToken !== undefined && explicitToken.trim().length < 24) {
    throw new Error('--token must be at least 24 characters of high-entropy secret material');
  }
  const serverPath = join(dataDir, 'server.json');
  const existing = readServerAuthConfig(dataDir);
  const nowIso = new Date().toISOString();

  let issuedToken: string | null = null;
  let tokenSha256: string;
  let tokenHint: string;

  if (existing === null || rotateToken || explicitToken !== undefined) {
    issuedToken = explicitToken !== undefined ? explicitToken.trim() : generateLayer1BearerToken();
    tokenSha256 = sha256Hex(issuedToken);
    tokenHint = makeTokenHint(issuedToken);
  } else {
    tokenSha256 = existing.token_sha256;
    tokenHint = existing.token_hint;
  }

  const mergedDefaults: ServerPersistedDefaults = {
    ...(existing?.default_host !== undefined ? { default_host: existing.default_host } : {}),
    ...(existing?.default_port !== undefined ? { default_port: existing.default_port } : {}),
    ...(existing?.query_concurrency !== undefined ? { query_concurrency: existing.query_concurrency } : {}),
    ...(existing?.query_timeout_sec !== undefined ? { query_timeout_sec: existing.query_timeout_sec } : {}),
    ...(existing?.disable_remote_query !== undefined ? { disable_remote_query: existing.disable_remote_query } : {}),
    ...(existing?.local_watch !== undefined ? { local_watch: existing.local_watch } : {}),
    ...(defaults?.default_host !== undefined ? { default_host: defaults.default_host } : {}),
    ...(defaults?.default_port !== undefined && defaults.default_port > 0
      ? { default_port: defaults.default_port }
      : {}),
    ...(defaults?.query_concurrency !== undefined ? { query_concurrency: defaults.query_concurrency } : {}),
    ...(defaults?.query_timeout_sec !== undefined ? { query_timeout_sec: defaults.query_timeout_sec } : {}),
    ...(defaults?.disable_remote_query !== undefined ? { disable_remote_query: defaults.disable_remote_query } : {}),
    ...(defaults?.local_watch !== undefined ? { local_watch: defaults.local_watch } : {}),
  };

  const mergedMachines: Record<string, RegisteredMachineRecord> = {
    ...(existing?.machines ?? {}),
  };
  let serverMachineChanged = false;
  if (serverMachine && isValidMachineId(serverMachine.machineId)) {
    const serverSecretSha = sha256Hex(serverMachine.machineSecret.trim());
    const prevSrv = mergedMachines[serverMachine.machineId];
    if (
      !prevSrv
      || prevSrv.secret_sha256 !== serverSecretSha
      || prevSrv.machine_name !== serverMachine.machineName
      || prevSrv.revoked_at !== null
    ) {
      serverMachineChanged = true;
      mergedMachines[serverMachine.machineId] = {
        machine_id: serverMachine.machineId,
        machine_name: serverMachine.machineName,
        auth_mode: 'private',
        role: 'full',
        secret_sha256: serverSecretSha,
        registered_at: prevSrv?.registered_at ?? nowIso,
        last_seen_at: nowIso,
        revoked_at: null,
      };
    }
  }

  const next: ServerAuthConfig = {
    version: 1,
    token_sha256: tokenSha256,
    token_hint: tokenHint,
    ...mergedDefaults,
    machines: mergedMachines,
    created_at: existing?.created_at ?? nowIso,
    updated_at: nowIso,
  };

  const needsWrite =
    existing === null
    || issuedToken !== null
    || defaults !== undefined
    || serverMachineChanged;
  if (needsWrite) {
    writeServerConfigAtomic(serverPath, next);
  }
  return { config: next, issuedToken };
}

export function verifyLayer1BearerToken(
  config: ServerAuthConfig,
  authorizationHeader: string | undefined,
): boolean {
  if (typeof authorizationHeader !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match?.[1]) return false;
  const incomingSha = sha256Hex(match[1]);
  return timingSafeEqualHex(incomingSha, config.token_sha256);
}

export type MachineRegistrationOutcome =
  | { readonly ok: true; readonly machine: RegisteredMachineRecord }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 409;
      readonly code: 'invalid_machine_credentials' | 'machine_revoked' | 'machine_id_conflict';
      readonly message: string;
    };

export function registerLayer1Machine({
  dataDir = resolveObeliskPaths().dataDir,
  machineId,
  machineSecret,
  machineName,
  role = 'full',
}: {
  readonly dataDir?: string;
  readonly machineId: string;
  readonly machineSecret: string;
  readonly machineName?: string;
  readonly role?: RegisteredMachineRole;
}): MachineRegistrationOutcome {
  if (!isValidMachineId(machineId) || typeof machineSecret !== 'string' || machineSecret.trim().length < 32) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_machine_credentials',
      message: 'Valid m_<32-hex> machine_id and >= 256-bit machine_secret are required',
    };
  }
  const serverPath = join(dataDir, 'server.json');
  const { config } = ensureServerAuthConfig({ dataDir });
  const existing = config.machines[machineId];
  if (existing?.revoked_at) {
    return {
      ok: false,
      status: 403,
      code: 'machine_revoked',
      message: `Machine "${machineId}" has been revoked on this server`,
    };
  }
  const secretSha = sha256Hex(machineSecret.trim());
  if (
    existing !== undefined
    && (!existing.secret_sha256 || !timingSafeEqualHex(secretSha, existing.secret_sha256))
  ) {
    return {
      ok: false,
      status: 409,
      code: 'machine_id_conflict',
      message: `Machine ID "${machineId}" is already registered with a different secret`,
    };
  }

  const nowIso = new Date().toISOString();
  const record: RegisteredMachineRecord = {
    machine_id: machineId,
    machine_name: (machineName ?? existing?.machine_name ?? machineId).trim() || machineId,
    auth_mode: 'private',
    role: existing?.role ?? role,
    secret_sha256: secretSha,
    registered_at: existing?.registered_at ?? nowIso,
    last_seen_at: nowIso,
    revoked_at: null,
  };
  const updated: ServerAuthConfig = {
    ...config,
    machines: {
      ...config.machines,
      [machineId]: record,
    },
    updated_at: nowIso,
  };
  writeServerConfigAtomic(serverPath, updated);
  return { ok: true, machine: record };
}

export type MachineVerificationOutcome =
  | { readonly ok: true; readonly machine: RegisteredMachineRecord }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly code:
        | 'missing_machine_credentials'
        | 'machine_not_registered'
        | 'machine_revoked'
        | 'invalid_machine_secret';
      readonly message: string;
    };

export function verifyRegisteredMachineSecret(
  config: ServerAuthConfig,
  machineId: string | undefined,
  machineSecret: string | undefined,
): MachineVerificationOutcome {
  if (!machineId || !machineSecret) {
    return {
      ok: false,
      status: 401,
      code: 'missing_machine_credentials',
      message: 'X-Obelisk-Machine-Id and X-Obelisk-Machine-Secret headers are required',
    };
  }
  if (!isValidMachineId(machineId)) {
    return {
      ok: false,
      status: 401,
      code: 'invalid_machine_secret',
      message: `Invalid machine_id format "${machineId}"`,
    };
  }
  const existing = config.machines[machineId];
  if (!existing) {
    return {
      ok: false,
      status: 403,
      code: 'machine_not_registered',
      message: `Machine "${machineId}" is not registered on this server`,
    };
  }
  if (existing.revoked_at) {
    return {
      ok: false,
      status: 403,
      code: 'machine_revoked',
      message: `Machine "${machineId}" has been revoked on this server`,
    };
  }
  if (!existing.secret_sha256) {
    return {
      ok: false,
      status: 403,
      code: 'invalid_machine_secret',
      message: `Machine "${machineId}" does not use Layer 1 symmetric secret authentication`,
    };
  }
  const incomingSha = sha256Hex(machineSecret.trim());
  if (!timingSafeEqualHex(incomingSha, existing.secret_sha256)) {
    return {
      ok: false,
      status: 403,
      code: 'invalid_machine_secret',
      message: `Invalid machine secret for "${machineId}"`,
    };
  }
  return { ok: true, machine: existing };
}

export function revokeRegisteredMachine({
  dataDir = resolveObeliskPaths().dataDir,
  machineId,
}: {
  readonly dataDir?: string;
  readonly machineId: string;
}): boolean {
  const existingConfig = readServerAuthConfig(dataDir);
  if (!existingConfig) return false;
  const target = existingConfig.machines[machineId];
  if (!target) return false;
  if (target.revoked_at) return true;
  const nowIso = new Date().toISOString();
  const updated: ServerAuthConfig = {
    ...existingConfig,
    machines: {
      ...existingConfig.machines,
      [machineId]: {
        ...target,
        revoked_at: nowIso,
      },
    },
    updated_at: nowIso,
  };
  writeServerConfigAtomic(join(dataDir, 'server.json'), updated);
  return true;
}
