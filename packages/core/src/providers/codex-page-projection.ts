// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, relative } from 'node:path';
import { resolveObeliskPaths } from '../paths.ts';
import type { DiscoverContext } from './types.ts';

interface PageFile {
  path: string;
  size: string;
  mtimeNs: string;
  ctimeNs?: string;
  dev?: string;
  ino?: string;
}

interface PageProjection {
  sourceRoot: string;
  threadId: string;
  activeHead: string;
  inputs: PageFile[];
  projection: PageFile;
}

export interface CodexPageInventory {
  projections: ReadonlyMap<string, PageProjection>;
  inputs: ReadonlySet<string>;
}

export function projectionPathKey(path: string): string {
  const withoutDevicePrefix = path.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '');
  const key = normalize(withoutDevicePrefix);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

function isInside(directory: string, file: string): boolean {
  const tail = relative(projectionPathKey(directory), projectionPathKey(file));
  return tail !== '' && !tail.startsWith('..') && !isAbsolute(tail);
}

function archiveKey(path: string): string {
  return projectionPathKey(path).replace(/\.zst$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPageFile(value: unknown): value is PageFile {
  return isRecord(value) && typeof value.path === 'string' && isAbsolute(value.path)
    && typeof value.size === 'string' && typeof value.mtimeNs === 'string';
}

function isPageProjection(value: unknown): value is PageProjection {
  return isRecord(value) && typeof value.sourceRoot === 'string' && isAbsolute(value.sourceRoot)
    && typeof value.threadId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.threadId)
    && typeof value.activeHead === 'string' && isAbsolute(value.activeHead)
    && Array.isArray(value.inputs) && value.inputs.length >= 2 && value.inputs.every(isPageFile)
    && isPageFile(value.projection);
}

export function readCodexPageProjections(homeDir: string): PageProjection[] {
  const manifest = join(resolveObeliskPaths({ homeDir }).configDir, 'codex-page-projection.json');
  let document: unknown;
  try {
    document = JSON.parse(readFileSync(manifest, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const entries = isRecord(document) && Array.isArray(document.projections) ? document.projections : [document];
  if (!entries.every(isPageProjection)) throw new Error(`Invalid Codex page projection manifest: ${manifest}`);
  return entries;
}

function verifyFile(file: PageFile): void {
  const stat = lstatSync(file.path, { bigint: true });
  if (!stat.isFile() || stat.size.toString() !== file.size || stat.mtimeNs.toString() !== file.mtimeNs
    || (file.ctimeNs !== undefined && stat.ctimeNs.toString() !== file.ctimeNs)
    || (file.dev !== undefined && stat.dev.toString() !== file.dev)
    || (file.ino !== undefined && stat.ino.toString() !== file.ino)) {
    throw new Error('Archive differs from the validated projection manifest');
  }
}

function selectedHead(root: string, threadId: string): unknown {
  // The provider only opens the native state database when a projection is configured.
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (sqlite === undefined) throw new Error('A read-only SQLite connection is required for Codex page projections');
  const db = new sqlite.DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId)?.rollout_path;
  } finally {
    db.close();
  }
}

function verifyProjection(entry: PageProjection, root: string): Set<string> {
  const { activeHead, threadId, inputs, projection } = entry;
  const directories = [join(root, 'sessions'), join(root, 'archived_sessions')];
  const physicalSource = realpathSync(root);
  const physicalDirectories = ['sessions', 'archived_sessions'].map(name => join(physicalSource, name));
  const inputKeys = new Set<string>();
  for (const file of inputs) {
    if (!file.path.endsWith('.jsonl.zst') || !directories.some(dir => isInside(dir, file.path))
      || !physicalDirectories.some(dir => isInside(dir, realpathSync(file.path)))) {
      throw new Error('Input is outside the Codex archive directories');
    }
    verifyFile(file);
    if (existsSync(file.path.slice(0, -4))) throw new Error('A live copy of an archived page has appeared');
    inputKeys.add(projectionPathKey(file.path));
  }
  if (inputKeys.size !== inputs.length || !inputs.some(file => archiveKey(file.path) === archiveKey(activeHead))) {
    throw new Error('Ambiguous active head in Codex page projection');
  }
  const actual = selectedHead(root, threadId);
  if (typeof actual !== 'string' || archiveKey(actual) !== archiveKey(activeHead)) {
    throw new Error('Codex has selected a different rollout');
  }
  const physicalProjection = realpathSync(projection.path);
  if (!/\.jsonl(?:\.zst)?$/.test(projection.path) || isInside(root, projection.path)
    || isInside(physicalSource, physicalProjection)
    || projectionPathKey(physicalProjection) !== projectionPathKey(projection.path)
    || !projectionPathKey(projection.path).split(/[\\/]/).slice(0, -1).includes('sessions')) {
    throw new Error('Projection must be in an independent Codex-shaped directory');
  }
  verifyFile(projection);
  return inputKeys;
}

export function loadCodexPageInventory(entries: readonly PageProjection[], root: string, ctx: DiscoverContext): CodexPageInventory | null {
  const projections = new Map<string, PageProjection>();
  const inputs = new Set<string>();
  for (const entry of entries) {
    if (projectionPathKey(entry.sourceRoot) !== projectionPathKey(root)) continue;
    try {
      const sourceKeys = verifyProjection(entry, root);
      const key = projectionPathKey(entry.projection.path);
      if (projections.has(key) || [...sourceKeys].some(source => inputs.has(source))) {
        throw new Error('A source archive belongs to more than one projection');
      }
      projections.set(key, entry);
      for (const source of sourceKeys) inputs.add(source);
    } catch (error) {
      ctx.retainSession?.(`codex:${entry.threadId}`);
      ctx.reportIncompleteInventory?.({ path: entry.projection.path, error: `Codex page projection unavailable: ${String(error)}` });
    }
  }
  return projections.size === 0 ? null : { projections, inputs };
}
