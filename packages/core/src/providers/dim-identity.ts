// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, resolve } from 'node:path';

const UNIT_DELIMITER = '#dim:';

function expandHome(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/** @internal Exported for tests. */
export function defaultDimRoot({
  homeDir = homedir(),
  env = process.env,
}: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const override = env.DIMCODE_HOME?.trim();
  if (override) {
    const expanded = expandHome(override, homeDir);
    if (isAbsolute(expanded)) return normalize(expanded);
  }
  return normalize(join(homeDir, '.dimcode'));
}

export function normalizeDimRoot(
  rootDir: string | undefined,
  homeDir = homedir(),
  env = process.env,
): string {
  const trimmed = rootDir?.trim() ?? '';
  if (trimmed.length === 0) return defaultDimRoot({ homeDir, env });
  return normalize(expandHome(trimmed, homeDir));
}

export function resolveDimDbPath(configuredRoot: string, homeDir = homedir()): string {
  const resolved = normalize(resolve(expandHome(configuredRoot, homeDir)));
  if (basename(resolved) === 'dimcode.sqlite') return resolved;
  return normalize(join(resolved, 'rust', 'dimcode.sqlite'));
}

// Stable logical-path store hash (never realpathSync; see spec Section 5.1 & zcode.ts).
/** @internal Exported for tests. */
export function dimStoreHash(dbPath: string): string {
  return createHash('sha256')
    .update(`dim-store-v1\0${normalize(resolve(dbPath))}`)
    .digest('hex')
    .slice(0, 12);
}

/** @internal Exported for tests. */
export function dimSessionId(nativeId: string, dbPath: string): string {
  return `dim:${encodeURIComponent(nativeId)}:${dimStoreHash(dbPath)}`;
}

export function dimUnitKey(dbPath: string, nativeId: string): string {
  return `${normalize(resolve(dbPath))}${UNIT_DELIMITER}${encodeURIComponent(nativeId)}`;
}

export function decodeDimUnitKey(key: string): { dbPath: string; nativeId: string } | null {
  const at = key.lastIndexOf(UNIT_DELIMITER);
  if (at < 1) return null;
  try {
    const dbPath = normalize(resolve(key.slice(0, at)));
    const nativeId = decodeURIComponent(key.slice(at + UNIT_DELIMITER.length));
    if (!nativeId || dimUnitKey(dbPath, nativeId) !== key) return null;
    return { dbPath, nativeId };
  } catch {
    return null;
  }
}

export function dimObservationKey(dbPath: string): string {
  return `__dim_observation_v1__:${dimStoreHash(dbPath)}`;
}

export function dimObservationProofKey(dbPath: string): string {
  return `__dim_observation_proof_v1__:${dimStoreHash(dbPath)}`;
}
