// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import fs from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { splitMemoryFileHref } from '../shared/memory-file-href.mjs';

const MAX_MEMORY_FILE_REFS = 100;

interface MemoryRow { path: string | null; project: string | null; session_id: string | null; }
interface SessionRow { project: string | null; project_path: string | null; }
type MemoryDb = Pick<Database.Database, 'prepare'>;

function within(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function memoryRoot(memoryPath: string): string | null {
  let directory = path.dirname(path.resolve(memoryPath));
  while (true) {
    if (path.basename(directory) === 'memories' && path.basename(path.dirname(directory)) === '.obelisk') {
      return path.dirname(path.dirname(directory));
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function parseRelativeHref(href: unknown): { path: string; line: number | null } | null {
  if (typeof href !== 'string') return null;
  const parsed = splitMemoryFileHref(href);
  if (!parsed) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(parsed.target); } catch { return null; }
  if (!decoded || decoded.includes('\\') || decoded.includes(':') || path.isAbsolute(decoded)
    || decoded.split('/').some(part => part === '')) return null;
  return { path: decoded, line: parsed.line };
}

async function resolveTarget(context: { memoryPath: string; root: string; lexicalRoot: string }, href: unknown) {
  const parsed = parseRelativeHref(href);
  if (!parsed) return null;
  const candidate = path.resolve(path.dirname(context.memoryPath), parsed.path);
  if (!within(candidate, context.lexicalRoot)) return null;
  try {
    const filePath = await fs.realpath(candidate);
    if (!within(filePath, context.root) || !(await fs.stat(filePath)).isFile()) return null;
    return { filePath, line: parsed.line };
  } catch { return null; }
}

function realPath(candidate: string) {
  return fs.realpath(candidate).catch(() => null);
}

async function isIndexedProjectRoot(db: MemoryDb, lexicalRoot: string, root: string) {
  if (db.prepare<[string, string]>('SELECT 1 FROM sessions WHERE project_path = ? OR project_path = ? LIMIT 1').get(lexicalRoot, root)) {
    return true;
  }
  // Older rows can record a different spelling of the same directory.
  const projects = db.prepare<[], Pick<SessionRow, 'project_path'>>(
    'SELECT DISTINCT project_path FROM sessions WHERE project_path IS NOT NULL',
  ).all();
  for (const { project_path: candidate } of projects) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    const indexedRoot = await realPath(candidate);
    if (indexedRoot && path.relative(root, indexedRoot) === '') return true;
  }
  return false;
}

async function findLexicalRoot(memoryPath: string, root: string) {
  let directory = path.dirname(memoryPath);
  while (true) {
    const canonical = await realPath(directory);
    if (canonical && path.relative(root, canonical) === '') return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function memoryContext(db: MemoryDb | null, memoryId: unknown) {
  if (!db || typeof memoryId !== 'string' || !memoryId || memoryId.length > 512) return null;
  const memory = db.prepare<[string], MemoryRow>('SELECT path, project, session_id FROM memories WHERE id = ?').get(memoryId);
  if (!memory || typeof memory.path !== 'string' || !path.isAbsolute(memory.path)) return null;
  let filePath: string, realMemory: string;
  try {
    filePath = path.resolve(memory.path);
    realMemory = await fs.realpath(filePath);
    if (!(await fs.stat(realMemory)).isFile()) return null;
  } catch { return null; }

  const conventionalRoot = memoryRoot(filePath);
  if (conventionalRoot) {
    const root = await realPath(conventionalRoot);
    if (root && within(realMemory, root) && await isIndexedProjectRoot(db, conventionalRoot, root)) {
      return { memoryPath: filePath, root, lexicalRoot: conventionalRoot };
    }
  }

  if (!memory.session_id) return null;
  const session = db.prepare<[string], SessionRow>('SELECT project, project_path FROM sessions WHERE id = ?').get(memory.session_id);
  if (!session || typeof session.project_path !== 'string' || !path.isAbsolute(session.project_path)) return null;
  if (memory.project && session.project && memory.project !== session.project) return null;
  const root = await realPath(session.project_path);
  if (!root || !within(realMemory, root)) return null;
  const lexicalRoot = await findLexicalRoot(filePath, root);
  return lexicalRoot ? { memoryPath: filePath, root, lexicalRoot } : null;
}

export async function resolveMemoryFileReferences(db: MemoryDb | null, memoryId: unknown, hrefs: unknown): Promise<string[]> {
  if (!Array.isArray(hrefs)) return [];
  const context = await memoryContext(db, memoryId);
  if (!context) return [];
  const allowed = new Set<string>();
  for (const href of hrefs.slice(0, MAX_MEMORY_FILE_REFS)) {
    if (await resolveTarget(context, href)) allowed.add(String(href));
  }
  return [...allowed];
}

export async function resolveMemoryFileReference(db: MemoryDb | null, memoryId: unknown, href: unknown) {
  const context = await memoryContext(db, memoryId);
  return context ? resolveTarget(context, href) : null;
}
