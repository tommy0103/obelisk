// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';

import type { SessionStorageMode } from './persist-usf.ts';

import {
  canonicalProviderRoot,
  createBuiltinProviderRegistry,
  type BuiltinProviderRoots,
  type CanonicalRootResolver,
} from './providers/builtins.ts';
import {
  createProviderRegistry,
  type ProviderRegistry,
} from './providers/registry.ts';
import { resolveObeliskPaths } from './paths.ts';
import type { CopilotChronicleOpener } from './providers/copilot.ts';
import { defaultCopilotUserDataRoots } from './providers/copilot.ts';
import { canonicalRootPath } from './providers/claude.ts';
import type { HermesStoreOpener } from './providers/hermes.ts';
import type { ZcodeDatabaseOpener } from './providers/zcode.ts';
import type { KiroDatabaseOpener } from './providers/kiro.ts';
import type { MinimaxDatabaseOpener } from './providers/minimax.ts';
import type { TraexDatabaseOpener } from './providers/traex.ts';
import type { OpencodeDatabaseOpener } from './providers/opencode.ts';
import type { DevinDatabaseOpener } from './providers/devin.ts';
import type { AntigravityDatabaseOpener } from './providers/antigravity.ts';

export type PersistedProviderSettings = Record<string, unknown> & {
  providerRoots?: Record<string, unknown>;
  copilotEditions?: Record<string, unknown>;
  retiredProviders?: readonly string[];
  sessionStorageMode?: SessionStorageMode;
};

export function isValidSessionStorageMode(value: unknown): value is SessionStorageMode {
  return value === 'external' || value === 'self-contained';
}

export function resolveSessionStorageMode(
  persisted: PersistedProviderSettings = {},
): SessionStorageMode {
  return isValidSessionStorageMode(persisted.sessionStorageMode)
    ? persisted.sessionStorageMode
    : 'external';
}

export function getCopilotEditions(persisted: PersistedProviderSettings) {
  const [stable, insiders] = defaultCopilotUserDataRoots();
  const settings = persisted.copilotEditions;
  return [
    { id: 'stable', name: 'VS Code', path: stable!, enabled: settings?.stable !== false },
    { id: 'insiders', name: 'VS Code Insiders', path: insiders!, enabled: settings?.insiders !== false },
  ];
}

export interface ProviderSettingsReadResult {
  readonly ok: boolean;
  readonly settings: PersistedProviderSettings;
  readonly error?: string;
}

export function hasExplicitProviderRoot(
  persisted: PersistedProviderSettings,
  providerId: string,
): boolean {
  const configured = (
    persisted.providerRoots !== null
    && typeof persisted.providerRoots === 'object'
    && !Array.isArray(persisted.providerRoots)
  ) ? persisted.providerRoots : {};
  return (
    Object.prototype.hasOwnProperty.call(configured, providerId)
    && configured[providerId] !== null
  ) || (
    Object.prototype.hasOwnProperty.call(persisted, `${providerId}Dir`)
    && persisted[`${providerId}Dir`] !== null
  );
}

function configuredPath(value: unknown, homeDir: string): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const trimmed = value.trim();
  const expanded = trimmed === '~'
    ? homeDir
    : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
      ? join(homeDir, trimmed.slice(2))
      : trimmed;
  return isAbsolute(expanded) ? canonicalRootPath(expanded) : null;
}

export function resolveConfiguredClaudeRoots(
  persisted: PersistedProviderSettings = {},
  { homeDir = homedir() }: { homeDir?: string } = {},
): { configured: boolean; roots: string[] | undefined; invalidReason?: string } {
  if (!hasExplicitProviderRoot(persisted, 'claude')) {
    return { configured: false, roots: undefined };
  }
  const persistedRootsObj = (
    persisted.providerRoots !== null
    && typeof persisted.providerRoots === 'object'
    && !Array.isArray(persisted.providerRoots)
  ) ? persisted.providerRoots : {};
  const hasModernClaude = Object.prototype.hasOwnProperty.call(persistedRootsObj, 'claude')
    && persistedRootsObj['claude'] !== null;
  const rawValue = hasModernClaude ? persistedRootsObj['claude'] : persisted.claudeDir;
  if (Array.isArray(rawValue)) {
    if (rawValue.length === 0) {
      return { configured: true, roots: undefined, invalidReason: 'Configured claude root list must not be empty' };
    }
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const item of rawValue) {
      const path = configuredPath(item, homeDir);
      if (path === null) {
        return { configured: true, roots: undefined, invalidReason: 'Configured claude root must be absolute or start with ~' };
      }
      const dedupeKey = process.platform === 'win32' ? path.toLowerCase() : path;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        resolved.push(path);
      }
    }
    return { configured: true, roots: resolved };
  }
  const single = configuredPath(rawValue, homeDir);
  if (single === null) {
    return { configured: true, roots: undefined, invalidReason: 'Configured claude root must be absolute or start with ~' };
  }
  return { configured: true, roots: [single] };
}

function configuredPaths(value: unknown, homeDir: string): string[] | undefined {
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    const seen = new Set<string>();
    const resolved: string[] = [];
    for (const item of value) {
      const path = configuredPath(item, homeDir);
      if (path === null) return undefined;
      const dedupeKey = process.platform === 'win32' ? path.toLowerCase() : path;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        resolved.push(path);
      }
    }
    return resolved;
  }
  const single = configuredPath(value, homeDir);
  return single !== null ? [single] : undefined;
}

function configuredPathList(value: unknown, homeDir: string): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const path = configuredPath(item, homeDir);
    if (path === null) return null;
    const canonical = normalize(resolve(path));
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(path);
  }
  return resolved.length > 0 ? resolved : null;
}

export function resolveCodexConfiguredRoots(
  persisted: PersistedProviderSettings = {},
  { homeDir = homedir() }: { homeDir?: string } = {},
): string[] | undefined {
  const configured = (
    persisted.providerRoots !== null
    && typeof persisted.providerRoots === 'object'
    && !Array.isArray(persisted.providerRoots)
  ) ? persisted.providerRoots : {};
  if (!Object.prototype.hasOwnProperty.call(configured, 'codex') || !Array.isArray(configured['codex'])) {
    return undefined;
  }
  return configuredPathList(configured['codex'], homeDir) ?? undefined;
}

/** @internal Exported for tests. */
export function resolveProviderRoots(
  registry: ProviderRegistry,
  persisted: PersistedProviderSettings = {},
  { homeDir = homedir(), codexHomeDir = homeDir }: { homeDir?: string; codexHomeDir?: string } = {},
): Record<string, string> {
  if (
    persisted.providerRoots !== undefined
    && persisted.providerRoots !== null
    && (typeof persisted.providerRoots !== 'object' || Array.isArray(persisted.providerRoots))
  ) return {};
  const configured = (
    persisted.providerRoots !== null
    && typeof persisted.providerRoots === 'object'
    && !Array.isArray(persisted.providerRoots)
  ) ? persisted.providerRoots : {};
  return Object.fromEntries(registry.catalog().flatMap((descriptor) => {
    const modernKey = descriptor.id;
    const legacyKey = `${descriptor.id}Dir`;
    const hasModern = Object.prototype.hasOwnProperty.call(configured, modernKey)
      && configured[modernKey] !== null;
    const hasLegacy = Object.prototype.hasOwnProperty.call(persisted, legacyKey)
      && persisted[legacyKey] !== null;
    if (hasModern || hasLegacy) {
      const targetHome = descriptor.id === 'codex' ? codexHomeDir : homeDir;
      const rawValue = hasModern ? configured[modernKey] : persisted[legacyKey];
      if (hasModern && descriptor.id === 'codex' && Array.isArray(rawValue)) {
        const list = configuredPathList(rawValue, targetHome);
        return list === null ? [] : [[descriptor.id, list[0]!]];
      }
      const explicit = descriptor.id === 'claude' && Array.isArray(rawValue)
        ? configuredPaths(rawValue, homeDir)?.[0] ?? null
        : configuredPath(rawValue, targetHome);
      return explicit === null ? [] : [[descriptor.id, explicit]];
    }
    return descriptor.requiresExplicitRoot ? [] : [[descriptor.id, descriptor.defaultRoot]];
  }));
}

export function isValidRetiredProviders(value: unknown): value is readonly string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) {
    if (!(i in value)) return false;
    const entry = value[i];
    if (typeof entry !== 'string' || entry.trim().length === 0) return false;
  }
  return true;
}

export function readPersistedProviderSettings(
  settingsPath = resolveObeliskPaths().settingsPath,
): ProviderSettingsReadResult {
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, settings: {}, error: `Obelisk settings are not an object: ${settingsPath}` };
    }
    const roots = (parsed as PersistedProviderSettings).providerRoots;
    const retired = (parsed as PersistedProviderSettings).retiredProviders;
    const storageMode = (parsed as PersistedProviderSettings).sessionStorageMode;
    if (retired !== undefined && !isValidRetiredProviders(retired)) {
      return { ok: false, settings: {}, error: `Obelisk retiredProviders must be an array of non-empty strings: ${settingsPath}` };
    }
    if (storageMode !== undefined && !isValidSessionStorageMode(storageMode)) {
      return {
        ok: false,
        settings: {},
        error: `Obelisk sessionStorageMode must be "external" or "self-contained": ${settingsPath}`,
      };
    }
    if (
      roots !== undefined
      && roots !== null
      && (typeof roots !== 'object' || Array.isArray(roots))
    ) {
      return { ok: false, settings: {}, error: `Obelisk providerRoots are not an object: ${settingsPath}` };
    }
    return { ok: true, settings: parsed as PersistedProviderSettings };
  } catch (error) {
    // existsSync also returns false for denied/uninspectable paths. Only an
    // actual missing-file read can safely select the no-settings defaults.
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { ok: true, settings: {} };
    }
    return {
      ok: false,
      settings: {},
      error: `Unable to read Obelisk settings at ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function writePersistedSessionStorageMode(
  mode: SessionStorageMode,
  settingsPath = resolveObeliskPaths().settingsPath,
): SessionStorageMode {
  if (!isValidSessionStorageMode(mode)) {
    throw new Error(
      `Invalid sessionStorageMode "${String(mode)}"; expected "external" or "self-contained"`,
    );
  }
  let current: Record<string, unknown> = {};
  try {
    const raw = readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Obelisk settings are not an object: ${settingsPath}`);
    }
    current = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      if (error instanceof Error && error.message.startsWith('Obelisk settings are not an object:')) {
        throw error;
      }
      throw new Error(
        `Unable to read Obelisk settings at ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  const next: Record<string, unknown> = {
    ...current,
    sessionStorageMode: mode,
  };
  const abs = resolve(settingsPath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.obelisk-settings-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, abs);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary write/rename exception.
    }
    throw error;
  }
  return mode;
}

function resolveRetiredProviders(persisted: PersistedProviderSettings): Set<string> {
  const retired = persisted.retiredProviders;
  if (!Array.isArray(retired)) return new Set();
  const names = new Set<string>();
  for (let i = 0; i < retired.length; i++) {
    if (!(i in retired)) continue;
    const entry = retired[i];
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) names.add(trimmed);
  }
  return names;
}

export function createConfiguredBuiltinProviderRuntime(
  persisted: PersistedProviderSettings = {},
  {
    homeDir = homedir(),
    codexHomeDir = homeDir,
    cwd = process.cwd(),
    baseRoots = {},
    openCopilotChronicle,
    openHermesStore,
    openZcodeDatabase,
    openKiroDatabase,
    openMinimaxDatabase,
    openOpencodeDatabase,
    openTraexDatabase,
    openDevinDatabase,
    openAntigravityDatabase,
    resolveCanonicalRoot = canonicalProviderRoot,
  }: {
    homeDir?: string;
    codexHomeDir?: string;
    cwd?: string;
    baseRoots?: BuiltinProviderRoots;
    openCopilotChronicle?: CopilotChronicleOpener;
    openHermesStore?: HermesStoreOpener;
    openZcodeDatabase?: ZcodeDatabaseOpener;
    openKiroDatabase?: KiroDatabaseOpener;
    openMinimaxDatabase?: MinimaxDatabaseOpener;
    openOpencodeDatabase?: OpencodeDatabaseOpener;
    openTraexDatabase?: TraexDatabaseOpener;
    openDevinDatabase?: DevinDatabaseOpener;
    openAntigravityDatabase?: AntigravityDatabaseOpener;
    resolveCanonicalRoot?: CanonicalRootResolver;
  } = {},
): { roots: Record<string, string>; registry: ProviderRegistry } {
  const defaults = createBuiltinProviderRegistry(baseRoots, { cwd, homeDir, codexHomeDir, openCopilotChronicle, openHermesStore, openZcodeDatabase, openKiroDatabase, openMinimaxDatabase, openOpencodeDatabase, openTraexDatabase, openDevinDatabase, openAntigravityDatabase, resolveCanonicalRoot });
  const roots = resolveProviderRoots(defaults, persisted, { homeDir, codexHomeDir });
  const codexConfiguredRoots = resolveCodexConfiguredRoots(persisted, { homeDir: codexHomeDir });
  const codexInvalidArray = (
    persisted.providerRoots !== null
    && typeof persisted.providerRoots === 'object'
    && !Array.isArray(persisted.providerRoots)
    && Array.isArray(persisted.providerRoots['codex'])
    && codexConfiguredRoots === undefined
  );
  const copilotUsesAutomaticRoots = baseRoots.copilot === undefined
    && !hasExplicitProviderRoot(persisted, 'copilot');
  const copilotUserDataRoots = copilotUsesAutomaticRoots
    ? getCopilotEditions(persisted).filter((edition) => edition.enabled).map((edition) => edition.path)
    : undefined;
  if (copilotUserDataRoots?.[0]) roots.copilot = copilotUserDataRoots[0];
  const opencodeUsesAutomaticRoots = baseRoots.opencode === undefined
    && !hasExplicitProviderRoot(persisted, 'opencode');
  const claudeConfig = resolveConfiguredClaudeRoots(persisted, { homeDir });
  const claudeSourceRoots = claudeConfig.roots;
  const claudeDefaultRoot = defaults.get('claude')?.descriptor.defaultRoot;
  if (claudeSourceRoots?.[0]) roots.claude = claudeSourceRoots[0];
  const configured = createBuiltinProviderRegistry(
    {
      ...baseRoots,
      ...roots,
      ...(copilotUsesAutomaticRoots ? { copilot: undefined } : {}),
      ...(opencodeUsesAutomaticRoots ? { opencode: undefined } : {}),
    },
    {
      cwd, homeDir, codexHomeDir, openCopilotChronicle, openHermesStore, openZcodeDatabase, openKiroDatabase, openMinimaxDatabase, openOpencodeDatabase, openTraexDatabase, openDevinDatabase, openAntigravityDatabase,
      copilotUserDataRoots,
      claudeSourceRoots,
      claudeDefaultRoot,
      codexRoots: codexConfiguredRoots,
      dedupeDsbotRoot: false,
      resolveCanonicalRoot,
    },
  );
  const retiredProviders = resolveRetiredProviders(persisted);
  const dsbotExplicitRoot = hasExplicitProviderRoot(persisted, 'dsbot');
  const deepseekRoot = roots['deepseek'];
  const dsbotRoot = roots['dsbot']
    ?? (dsbotExplicitRoot ? undefined : defaults.get('dsbot')?.descriptor.defaultRoot);
  const dsbotDuplicatesDeepseekRoot = deepseekRoot !== undefined
    && dsbotRoot !== undefined
    && resolveCanonicalRoot(deepseekRoot) === resolveCanonicalRoot(dsbotRoot);
  const duplicateDsbotReason = `DS Bot root resolves to the same directory as DeepSeek Harness (${deepseekRoot})`;
  return {
    roots,
    registry: createProviderRegistry(configured.list().map((provider) => {
      if (retiredProviders.has(provider.name)) {
        const retiredRoot = roots[provider.name] ?? provider.descriptor.defaultRoot;
        const retiredWatchPaths = retiredRoot
          ? provider.watchTargets(retiredRoot).map((target) => target.path)
          : [];
        return {
          ...provider,
          retired: true,
          retiredWatchPaths,
          watchHints: () => [],
          watchTargets: () => [],
          discover: (ctx) => {
            for (const session of ctx.indexedSessions?.() ?? []) ctx.retainSession?.(session.sessionId);
            return [];
          },
        };
      }
      const explicitRoot = hasExplicitProviderRoot(persisted, provider.name);
      if (provider.name === 'dsbot') {
        if (dsbotDuplicatesDeepseekRoot) {
          return {
            ...provider,
            descriptor: {
              ...provider.descriptor,
              requiresExplicitRoot: true,
              rootResolutionReason: duplicateDsbotReason,
            },
            watchHints: () => [],
            watchTargets: () => [],
            discover: () => [],
          };
        }
        if (roots['dsbot'] !== undefined || !dsbotExplicitRoot) return provider;
      } else if (roots[provider.name] !== undefined) {
        return provider;
      }
      const reason = (provider.name === 'claude' ? claudeConfig.invalidReason : undefined)
        ?? (explicitRoot && provider.name === 'dsbot' ? undefined : provider.descriptor.rootResolutionReason)
        ?? (provider.name === 'codex' && codexInvalidArray
          ? 'Configured codex roots must be a non-empty list of absolute or ~-prefixed paths'
          : `Configured ${provider.name} root must be absolute or start with ~`);
      return {
        ...provider,
        descriptor: {
          ...provider.descriptor,
          requiresExplicitRoot: true,
          rootResolutionReason: reason,
        },
        watchHints: () => [],
        watchTargets: () => [],
        discover: (ctx) => {
          const indexed = ctx.indexedSessions?.()[0];
          if (indexed) {
            ctx.reportIncompleteInventory?.({
              path: indexed.jsonlPath,
              error: reason,
            });
          }
          return [];
        },
      };
    })),
  };
}
