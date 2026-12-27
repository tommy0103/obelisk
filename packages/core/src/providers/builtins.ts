// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { createAntigravityCliProvider, createAntigravityProvider, type AntigravityDatabaseOpener } from './antigravity.ts';
import { createClaudeProvider } from './claude.ts';
import { createCodexProvider } from './codex.ts';
import { createCodexHostAntigravityProvider } from './codexhost-antigravity.ts';
import { createCopilotProvider, type CopilotChronicleOpener } from './copilot.ts';
import { createDeepseekProvider } from './deepseek.ts';
import { createDevinProvider, type DevinDatabaseOpener } from './devin.ts';
import { createDsBotProvider } from './dsbot.ts';
import { createHermesProvider, type HermesStoreOpener } from './hermes.ts';
import { createKimiProvider } from './kimi.ts';
import { createKiroProvider, type KiroDatabaseOpener } from './kiro.ts';
import { createMinimaxProvider, type MinimaxDatabaseOpener } from './minimax.ts';
import { createOmpProvider } from './omp.ts';
import { createOpencodeProvider, type OpencodeDatabaseOpener } from './opencode.ts';
import { createPiProvider } from './pi.ts';
import { createTraexProvider, type TraexDatabaseOpener } from './traex.ts';
import { createZcodeProvider, type ZcodeDatabaseOpener } from './zcode.ts';
import { createProviderRegistry, type ProviderRegistry } from './registry.ts';

import type { ProviderAdapter } from './types.ts';

export type CanonicalRootResolver = (rootDir: string) => string;

export function canonicalProviderRoot(rootDir: string): string {
  try {
    return realpathSync(rootDir);
  } catch {
    return resolve(rootDir);
  }
}

export type BuiltinProviderRoots = Readonly<Record<string, string | undefined>>;

export function createBuiltinProviderRegistry(
  roots: BuiltinProviderRoots = {},
  {
    homeDir,
    codexHomeDir = homeDir,
    cwd,
    copilotUserDataRoots,
    claudeSourceRoots,
    claudeDefaultRoot,
    codexRoots,
    openCopilotChronicle,
    openHermesStore,
    openZcodeDatabase,
    openKiroDatabase,
    openMinimaxDatabase,
    openOpencodeDatabase,
    openTraexDatabase,
    openDevinDatabase,
    openAntigravityDatabase,
    dedupeDsbotRoot = true,
    resolveCanonicalRoot = canonicalProviderRoot,
  }: {
    homeDir?: string;
    codexHomeDir?: string;
    cwd?: string;
    copilotUserDataRoots?: readonly string[];
    claudeSourceRoots?: readonly string[];
    claudeDefaultRoot?: string;
    codexRoots?: readonly string[];
    openCopilotChronicle?: CopilotChronicleOpener;
    openHermesStore?: HermesStoreOpener;
    openZcodeDatabase?: ZcodeDatabaseOpener;
    openKiroDatabase?: KiroDatabaseOpener;
    openMinimaxDatabase?: MinimaxDatabaseOpener;
    openOpencodeDatabase?: OpencodeDatabaseOpener;
    openTraexDatabase?: TraexDatabaseOpener;
    openDevinDatabase?: DevinDatabaseOpener;
    openAntigravityDatabase?: AntigravityDatabaseOpener;
    dedupeDsbotRoot?: boolean;
    resolveCanonicalRoot?: CanonicalRootResolver;
  } = {},
): ProviderRegistry {
  const fallbackClaudeDefault = homeDir ? join(homeDir, '.claude') : undefined;
  const claudeRootDir = claudeSourceRoots !== undefined
    ? (claudeDefaultRoot ?? fallbackClaudeDefault ?? roots['claude'])
    : (roots['claude'] ?? claudeDefaultRoot ?? fallbackClaudeDefault);
  const deepseekProvider = createDeepseekProvider({ rootDir: roots['deepseek'], homeDir });
  const dsbotProvider = createDsBotProvider({ rootDir: roots['dsbot'], homeDir });
  const duplicateDsbotRoot = dedupeDsbotRoot
    && resolveCanonicalRoot(deepseekProvider.descriptor.defaultRoot)
      === resolveCanonicalRoot(dsbotProvider.descriptor.defaultRoot);
  const effectiveDsbotProvider: ProviderAdapter = duplicateDsbotRoot
    ? {
      ...dsbotProvider,
      descriptor: {
        ...dsbotProvider.descriptor,
        requiresExplicitRoot: true,
        rootResolutionReason: `DS Bot root resolves to the same directory as DeepSeek Harness (${deepseekProvider.descriptor.defaultRoot})`,
      },
      watchHints: () => [],
      watchTargets: () => [],
      discover: () => [],
    }
    : dsbotProvider;
  return createProviderRegistry([
    createAntigravityProvider({ rootDir: roots['antigravity'], homeDir, openDatabase: openAntigravityDatabase }),
    createAntigravityCliProvider({ rootDir: roots['antigravity-cli'], homeDir, openDatabase: openAntigravityDatabase }),
    createClaudeProvider({
      rootDir: claudeRootDir,
      sourceRoots: claudeSourceRoots,
    }),
    createCodexProvider({ rootDir: roots['codex'], roots: codexRoots, homeDir: codexHomeDir, cwd }),
    createCodexHostAntigravityProvider({ rootDir: roots['codexhost-antigravity'] }),
    createCopilotProvider({ rootDir: roots['copilot'], userDataRoots: copilotUserDataRoots, openChronicle: openCopilotChronicle }),
    deepseekProvider,
    createDevinProvider({ rootDir: roots['devin'], homeDir, openDatabase: openDevinDatabase }),
    effectiveDsbotProvider,
    createHermesProvider({ rootDir: roots['hermes'], openStore: openHermesStore }),
    createKimiProvider({ rootDir: roots['kimi'] }),
    createKiroProvider({ rootDir: roots['kiro'], openDatabase: openKiroDatabase }),
    createMinimaxProvider({ rootDir: roots['minimax'], homeDir, openDatabase: openMinimaxDatabase }),
    createOmpProvider({ rootDir: roots['omp'] }),
    createOpencodeProvider({ rootDir: roots['opencode'], homeDir, openDatabase: openOpencodeDatabase }),
    createPiProvider({ rootDir: roots['pi'], cwd }),
    createTraexProvider({ rootDir: roots['traex'], homeDir, openDatabase: openTraexDatabase }),
    createZcodeProvider({ rootDir: roots['zcode'], openDatabase: openZcodeDatabase }),
  ]);
}
