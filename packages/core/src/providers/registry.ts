// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import type {
  ProviderAdapter,
  ProviderDescriptor,
  RawLookup,
  RawRecord,
  WatchTarget,
} from './types.ts';

export interface ProviderRegistry {
  catalog(): ProviderDescriptor[];
  get(source: string): ProviderAdapter | undefined;
  list(): ProviderAdapter[];
  watchTargets(configuredRoots?: Readonly<Record<string, string>>): WatchTarget[];
  raw(input: RawLookup): RawRecord | null;
}

type TreeWatchTarget = Extract<WatchTarget, { readonly kind: 'tree' }>;

function mergeTreeFilters(a: RegExp | undefined, b: RegExp | undefined): RegExp | undefined {
  if (a === undefined || b === undefined) return undefined;
  const aFlags = a.flags.replace(/[gy]/g, '');
  const bFlags = b.flags.replace(/[gy]/g, '');
  if (a.source === b.source && aFlags === bFlags) {
    return a.flags === aFlags ? a : new RegExp(a.source, aFlags);
  }
  const unionFlags = [...new Set([...aFlags, ...bFlags])].sort().join('');
  return new RegExp(`(?:${a.source})|(?:${b.source})`, unionFlags);
}

function mergeTreeTargets(previous: TreeWatchTarget, next: TreeWatchTarget): TreeWatchTarget {
  const filter = mergeTreeFilters(previous.filter, next.filter);
  const hasExplicitHot = previous.hot !== undefined || next.hot !== undefined;
  const hot = (previous.hot ?? true) || (next.hot ?? true);
  return {
    kind: 'tree',
    path: previous.path,
    ...(filter !== undefined ? { filter } : {}),
    ...(hasExplicitHot ? { hot } : {}),
  };
}

export function createProviderRegistry(providers: readonly ProviderAdapter[]): ProviderRegistry {
  const byId = new Map<string, ProviderAdapter>();
  for (const provider of providers) {
    const id = provider.descriptor.id;
    if (provider.name !== id) {
      throw new Error(`Provider name "${provider.name}" must match descriptor id "${id}"`);
    }
    if (byId.has(id)) throw new Error(`Duplicate provider id: ${id}`);
    byId.set(id, provider);
  }

  const list = (): ProviderAdapter[] => [...byId.values()];
  return {
    catalog: () => list().map((provider) => ({ ...provider.descriptor })),
    get: (source) => byId.get(source),
    list,
    watchTargets: (configuredRoots = {}) => {
      const byKey = new Map<string, WatchTarget>();
      for (const provider of list()) {
        for (const target of provider.watchTargets(configuredRoots[provider.name] ?? provider.descriptor.defaultRoot)) {
          const key = `${target.kind}:${target.path}`;
          const previous = byKey.get(key);
          if (previous === undefined) {
            byKey.set(key, target);
          } else if (previous.kind === 'tree' && target.kind === 'tree') {
            byKey.set(key, mergeTreeTargets(previous, target));
          }
        }
      }
      return [...byKey.values()];
    },
    raw: (input) => byId.get(input.source)?.raw(input) ?? null,
  };
}
