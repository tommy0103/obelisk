// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, rmdirSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { discoverCodexJsonlFiles, readZstdLines } from '../packages/core/src/parsing.ts';
import { projectionPathKey } from '../packages/core/src/providers/codex-page-projection.ts';

const TIMESTAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}';
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const ROLLOUT = new RegExp(`^(rollout-${TIMESTAMP}-)(${UUID})(?:_(${UUID}))?\\.jsonl(?:\\.zst)?$`, 'i');

function inside(root, path) {
  const tail = relative(root, path);
  return tail === '' || (!tail.startsWith('..') && !isAbsolute(tail));
}

function signature(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error(`Expected an ordinary file: ${path}`);
  return { path, ...Object.fromEntries(['size', 'mtimeNs', 'ctimeNs', 'dev', 'ino'].map(key => [key, stat[key].toString()])) };
}

function archiveKey(path) {
  return projectionPathKey(path).replace(/\.zst$/, '');
}

function headFor(root, threadId) {
  const db = new DatabaseSync(join(root, 'state_5.sqlite'), { readOnly: true });
  try {
    const path = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(threadId)?.rollout_path;
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Codex has no selected rollout for this thread');
    return path;
  } finally {
    db.close();
  }
}

function headerFor(path, threadId) {
  let header;
  readZstdLines(path, line => { header = JSON.parse(line); return false; });
  if (header?.type !== 'session_meta' || header.payload?.id !== threadId || header.payload?.session_id !== threadId
    || header.payload?.history_mode !== 'paginated' || !Number.isSafeInteger(header.ordinal) || header.ordinal < 0) {
    throw new Error(`Expected paginated Codex session metadata: ${path}`);
  }
  return header;
}

function emitPage(page, fd, nextOrdinal) {
  const { path, header, limit } = page;
  if (header.ordinal !== nextOrdinal) throw new Error(`Noncontiguous Codex page: ${path}`);
  let bytes = 0;
  let validatedBytes = 0;
  readZstdLines(path, (line, terminated, endOffset) => {
    if (limit && validatedBytes === limit.end_byte_offset) return false;
    if (!terminated || JSON.parse(line).ordinal !== nextOrdinal || (limit && endOffset > limit.end_byte_offset)) {
      throw new Error(`Invalid ordinal or cut boundary in ${path}`);
    }
    nextOrdinal++;
    validatedBytes = endOffset;
  }, { onDecodedChunk: chunk => {
    const retained = limit ? Math.max(0, Math.min(chunk.length, limit.end_byte_offset - bytes)) : chunk.length;
    for (let written = 0; written < retained;) written += writeSync(fd, chunk, written, retained - written);
    bytes += chunk.length;
  } });
  if (limit ? validatedBytes !== limit.end_byte_offset || nextOrdinal !== limit.end_ordinal_exclusive : bytes !== validatedBytes) {
    throw new Error(`Codex byte and ordinal bounds disagree: ${path}`);
  }
  return nextOrdinal;
}

function project(root, threadId, destination) {
  const activeHead = headFor(root, threadId);
  const selected = archiveKey(activeHead);
  const physicalPages = new Map();
  const owners = new Map();
  const archiveDirs = ['sessions', 'archived_sessions'].map(part => join(root, part));
  for (const directory of archiveDirs) {
    if (!existsSync(directory)) continue;
    for (const {path} of discoverCodexJsonlFiles(directory, issue => { throw new Error(issue.error); })) {
      const match = ROLLOUT.exec(basename(path));
      if (!match) continue;
      const id = match[3] ?? match[2];
      const previous = owners.get(id);
      owners.set(id, previous === undefined || previous === match[2] ? match[2] : null);
      if (match[2] !== threadId) continue;
      if (!path.endsWith('.jsonl.zst') || physicalPages.has(id) || !inside(directory, realpathSync(path))) {
        throw new Error(`Ambiguous or mutable Codex page: ${path}`);
      }
      const fingerprint = signature(path);
      physicalPages.set(id, { path, fingerprint, header: headerFor(path, threadId) });
    }
  }
  let pageId = [...physicalPages].find(([, page]) => archiveKey(page.path) === selected)?.[0];
  if (pageId === undefined || physicalPages.size < 2) throw new Error('Expected a selected head and overlapping archived pages');
  const inputs = [...physicalPages.values()].map(page => page.fingerprint);
  const chain = [];
  const seen = new Set();
  let limit = null;
  for (;;) {
    if (seen.has(pageId)) throw new Error('Cycle in Codex page ancestry');
    seen.add(pageId);
    const page = physicalPages.get(pageId);
    chain.push({ ...page, limit });
    const base = page.header.payload.history_base;
    if (base == null) {
      if (page.header.ordinal !== 0) throw new Error('Initial page has no history base');
      break;
    }
    if (page.header.ordinal !== base.end_ordinal_exclusive || !Number.isSafeInteger(base.end_byte_offset)
      || base.end_byte_offset <= 0 || typeof base.thread_id !== 'string') throw new Error('Invalid Codex history base');
    pageId = base.thread_id;
    if (!physicalPages.has(pageId)) {
      // A fork's inherited portion remains under its independently indexed parent.
      if (!owners.get(pageId) || owners.get(pageId) === threadId) throw new Error('Missing or ambiguous Codex parent');
      break;
    }
    limit = base;
  }
  chain.reverse();
  const directory = join(destination, 'sessions');
  if (!existsSync(directory)) mkdirSync(directory);
  if (projectionPathKey(realpathSync(directory)) !== projectionPathKey(directory)) {
    throw new Error('Projection sessions directory must be a physical directory');
  }
  const output = join(directory, ROLLOUT.exec(basename(chain[0].path))[1] + threadId + '.jsonl');
  const scratch = mkdtempSync(join(destination, 'projecting-'));
  const pending = join(scratch, 'rollout');
  try {
    const fd = openSync(pending, 'wx');
    try {
      let ordinal = chain[0].header.ordinal;
      for (const page of chain) ordinal = emitPage(page, fd, ordinal);
    } finally {
      closeSync(fd);
    }
    if (archiveKey(headFor(root, threadId)) !== selected || inputs.some(input =>
      JSON.stringify(signature(input.path)) !== JSON.stringify(input))) throw new Error('Codex changed during projection');
    linkSync(pending, output);
  } finally {
    rmSync(pending, { force: true });
    rmdirSync(scratch);
  }
  return { sourceRoot: root, threadId, activeHead, inputs, projection: signature(output) };
}

const [rootArg, threadId, destinationArg] = process.argv.slice(2);
if (!rootArg || !destinationArg || !new RegExp(`^${UUID}$`, 'i').test(threadId)) {
  throw new Error('Usage: node scripts/project-codex-pages.mjs <codex-root> <thread-id> <existing-output-directory>');
}
const root = realpathSync(rootArg);
const destination = realpathSync(destinationArg);
if (inside(root, destination)) throw new Error('Projection directory must be outside the native Codex root');
console.log(JSON.stringify(project(root, threadId, destination), null, 2));
