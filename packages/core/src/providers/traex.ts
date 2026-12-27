// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';

import { discoverCodexJsonlFiles, readLinesIter, sourceInventoryIssue } from '../parsing.ts';
import type { SqliteDb } from '../sqlite-types.ts';
import { codexRecordText, parseCodexFamilySnapshot, readCodexSessionIndex } from './codex.ts';
import { exactStatSync } from './exact-stat.ts';
import { RetryableSourceReadError } from './source-read-error.ts';
import type { Cursor, DiscoverContext, IndexUnit, ProviderAdapter, TranscriptRecord } from './types.ts';

const source = 'traex';
const rollout = /^rollout-.*?-([0-9a-f-]{36})(?:_([0-9a-f-]{36}))?\.jsonl$/i;
type Event = Record<string, any>;
export type TraexDatabaseOpener = (path: string) => SqliteDb;

interface Segment {
  path: string;
  signature: string;
  thread: string;
  sessionId?: string;
  window: string;
  parent?: string;
  base?: { thread_id: string; end_byte_offset: number; end_ordinal_exclusive: number };
  fork?: string;
  format?: string;
}

interface Member {
  leaf: Segment;
  chain: { segment: Segment; end?: number; ordinal?: number }[];
}

interface Family {
  members: Member[];
  cursor: string;
  indexedTitle?: string;
  indexedUpdatedAt?: string | null;
}

/** @internal Exported for tests. */
export function traexSessionId(root: string, id: string): string {
  const scope = createHash('sha256').update(resolve(root)).digest('hex');
  return `${source}:${scope}:${id}`;
}

function signature(path: string): string {
  const stat = exactStatSync(path);
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function header(path: string, stamp: string): Segment | null {
  const match = rollout.exec(basename(path));
  if (!match) return null;
  for (const { line, terminated } of readLinesIter(path)) {
    if (!terminated) break;
    const event = JSON.parse(line);
    const p = event.payload;
    if (event.type !== 'session_meta' || p?.id !== match[1]) break;
    return {
      path, signature: stamp, thread: p.id, window: match[2] ?? p.id,
      sessionId: typeof p.session_id === 'string' ? p.session_id : undefined,
      parent: p.source?.subagent?.thread_spawn?.parent_thread_id,
      base: p.history_base, fork: p.forked_from_id, format: p.history_format,
    };
  }
  throw new RetryableSourceReadError(path, 'Missing or mismatched TRAE rollout header');
}

// Never open a path supplied by the database or a history_base reference.
// Both select among files we independently enumerated below the configured root.
function activeWindows(root: string, open?: TraexDatabaseOpener): Map<string, string> {
  const result = new Map<string, string>();
  if (!open) return result;
  const file = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
    .map(entry => entry.name).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  if (!file) return result;
  const db = open(join(root, file));
  try {
    for (const row of db.prepare('SELECT id, rollout_path FROM threads').all()) {
      if (typeof row.rollout_path === 'string') result.set(row.id, basename(row.rollout_path));
    }
  } finally { db.close(); }
  return result;
}

function lineage(leaf: Segment, windows: Map<string, Segment>): Member {
  const chain: Member['chain'] = [{ segment: leaf }];
  const seen = new Set([leaf.window]);
  let current = leaf;
  while (current.base) {
    const { thread_id, end_byte_offset, end_ordinal_exclusive } = current.base;
    const parent = windows.get(thread_id);
    if (!parent || seen.has(thread_id) || (parent.thread !== current.thread && parent.thread !== current.fork)
      || !Number.isSafeInteger(end_byte_offset) || end_byte_offset < 1 || !Number.isSafeInteger(end_ordinal_exclusive)) {
      throw new Error('Incomplete or invalid TRAE window ancestry');
    }
    seen.add(thread_id);
    chain.push({ segment: parent, end: end_byte_offset, ordinal: end_ordinal_exclusive });
    current = parent;
  }
  return { leaf, chain: chain.reverse() };
}

// Both generations advertise canonical_v1. Expand only append operations;
// replace/compacted contain model context, and item_completed mirrors UI events.
function* records(member: Member) {
  // The active chain already cuts overlapping windows at their byte
  // boundaries. A provider item ID (e.g. chatcmpl_reasoning) can recur
  // on distinct events even within one append stream.
  for (const { segment, end, ordinal } of member.chain) {
    let first = true;
    let offset = 0;
    let lastOrdinal: number | undefined;
    for (const { line, endOffset, terminated } of readLinesIter(segment.path)) {
      if (!terminated || (end !== undefined && endOffset! > end)) break;
      offset = endOffset!;
      const event: Event = JSON.parse(line);
      lastOrdinal = event.ordinal;
      const p = event.payload;
      if (event.type === 'session_meta') {
        if (first && segment === member.chain[0]!.segment) {
          yield { event: { ...event, payload: { ...p, id: member.leaf.thread } }, line };
        }
        first = false;
        continue;
      }
      if (event.type === 'history_mutation') {
        if (p.operation === 'replace') continue;
        if (p.operation !== 'append' || !Array.isArray(p.items)) throw new Error('Unsupported TRAE history operation');
        for (const item of p.items) {
          yield { event: { type: 'response_item', timestamp: event.timestamp, payload: item }, line };
        }
      } else if (event.type === 'response_item') {
        yield { event, line };
      } else if (event.type === 'event_msg' || event.type === 'turn_context') {
        yield { event, line };
      }
    }
    if (end !== undefined && (offset !== end || lastOrdinal! + 1 !== ordinal)) {
      throw new RetryableSourceReadError(segment.path, 'TRAE history boundary changed');
    }
  }
}

function verify(family: Family): void {
  for (const { chain } of family.members) {
    for (const { segment } of chain) {
      if (signature(segment.path) !== segment.signature) {
        throw new RetryableSourceReadError(segment.path, 'TRAE rollout changed during indexing');
      }
    }
  }
}

export function createTraexProvider({
  homeDir = homedir(), rootDir = join(homeDir, '.trae', 'cli'), openDatabase,
}: { homeDir?: string; rootDir?: string; openDatabase?: TraexDatabaseOpener } = {}): ProviderAdapter {
  const prefix = traexSessionId(rootDir, '');
  const id = (raw: string) => prefix + raw;
  const cache = new Map<string, Segment>();

  function discover(ctx: DiscoverContext): IndexUnit[] {
    const prior = ctx.indexedSessions?.() ?? [];
    const units: IndexUnit[] = [];
    const previousPaths = new Map(prior.map(row => [row.sessionId, row.jsonlPath]));
    const sessions = join(rootDir, 'sessions');
    const root = resolve(rootDir);
    if (ctx.changedPaths && !ctx.changedPaths.some(path => resolve(path) === root || resolve(path).startsWith(root + sep))) return [];
    if (!existsSync(sessions)) {
      for (const row of prior) ctx.retainSession?.(row.sessionId);
      return [];
    }
    const windows = new Map<string, Segment>();
    const threads = new Map<string, Segment[]>();
    const active = new Map<string, Segment>();
    const ambiguous = new Set<string>();
    let titles: ReturnType<typeof readCodexSessionIndex>;
    try {
      const files = discoverCodexJsonlFiles(sessions, issue => { throw new Error(issue.error); });
      const paths = new Set(files.map(file => file.path));
      for (const path of cache.keys()) if (!paths.has(path)) cache.delete(path);
      for (const { path } of files) {
        const stamp = signature(path);
        const cached = cache.get(path);
        const segment = cached?.signature === stamp ? cached : header(path, stamp);
        if (!segment) continue;
        cache.set(path, segment);
        if (windows.has(segment.window)) throw new Error('Ambiguous TRAE window identity');
        windows.set(segment.window, segment);
        const group = threads.get(segment.thread) ?? [];
        group.push(segment);
        threads.set(segment.thread, group);
      }
      const selected = activeWindows(rootDir, openDatabase);
      titles = readCodexSessionIndex(join(rootDir, 'session_index.jsonl'));
      for (const [thread, group] of threads) {
        const name = selected.get(thread);
        const parents = new Set(group.map(s => s.base?.thread_id));
        const candidates = group.filter(s => name ? basename(s.path) === name : !parents.has(s.window));
        // Keep a placeholder for grouping only. Withhold the ambiguous
        // thread's entire tree without blocking unrelated sessions.
        if (candidates.length !== 1) ambiguous.add(thread);
        active.set(thread, candidates[0] ?? group[0]!);
      }
    } catch (error) {
      ctx.reportIncompleteInventory?.(sourceInventoryIssue(rootDir, error));
      for (const row of prior) ctx.retainSession?.(row.sessionId);
      return [];
    }
    const trees = new Map<string, Segment[]>();
    const incomplete = new Set<string>();
    for (const leaf of active.values()) {
      let root = leaf;
      const visited = new Set<string>();
      while (root.parent && active.has(root.parent) && !visited.has(root.thread)) {
        visited.add(root.thread);
        root = active.get(root.parent)!;
      }
      if (root.parent) {
        // A missing intermediate thread must not turn the remaining
        // members into a replacement snapshot of the indexed root.
        const owner = leaf.sessionId ?? root.sessionId ?? root.parent;
        incomplete.add(owner);
        ctx.retainSession?.(id(owner));
        ctx.reportSkippedArtifact?.({ path: leaf.path, error: 'Missing or cyclic TRAE parent' });
        continue;
      }
      const tree = trees.get(root.thread) ?? [];
      tree.push(leaf);
      trees.set(root.thread, tree);
    }
    for (const [thread, tree] of trees) {
      if (incomplete.has(thread)) continue;
      const key = active.get(thread)!.path;
      const sessionId = id(thread);
      try {
        if (tree.some(member => ambiguous.has(member.thread))) throw new Error('Cannot determine the active TRAE window');
        tree.sort((a, b) => a.thread.localeCompare(b.thread));
        const members = tree.map(leaf => lineage(leaf, windows));
        if (members.some(m => m.chain.some(({ segment: s }) => s.format && s.format !== 'canonical_v1'))) {
          throw new Error('Unsupported TRAE history format');
        }
        const title = titles.get(thread);
        const cursor = `0:0:${source}:` + createHash('sha256').update(JSON.stringify([members, title])).digest('hex');
        // An earlier window can become active again with an unchanged
        // cursor after a rewind. Its rows may have been replaced meanwhile.
        if (!ctx.force && ctx.lastCursor(key) === cursor
          && (!ctx.indexedSessions || previousPaths.get(sessionId) === key)) continue;
        const meta: Family = { members, cursor, indexedTitle: title?.title, indexedUpdatedAt: title?.updatedAt };
        units.push({ key, sessionId, retractSessionIds: [sessionId], meta });
      } catch (error) {
        ctx.retainSession?.(sessionId);
        ctx.reportSkippedArtifact?.(sourceInventoryIssue(key, error));
      }
    }
    for (const row of prior) {
      if (!row.sessionId.startsWith(prefix)) continue;
      const thread = row.sessionId.slice(prefix.length);
      if (!threads.has(thread) && !incomplete.has(thread)) {
        units.push({ key: row.jsonlPath, sessionId: row.sessionId, retractSessionIds: [row.sessionId], meta: { tombstone: true } });
      }
    }
    return units;
  }

  function* parse(unit: IndexUnit): Generator<TranscriptRecord, Cursor> {
    const family = unit.meta as Family & { tombstone?: boolean };
    if (family.tombstone) return '0:0:deleted';
    verify(family);
    const links = new Map<string, string>();
    const calls = new Set<string>();
    const agents = new Map<string, Extract<TranscriptRecord, { kind: 'subagent' }>>();
    let hasRoot = false;
    for (const member of family.members) {
      const threadId = id(member.leaf.thread);
      const callId = (raw: string) => `${threadId}:call:${raw}`;
      const snapshot = {
        source,
        agentId: member.leaf.parent ? threadId : null,
        messageId: (line: number) => `${threadId}:${String(line).padStart(6, '0')}`,
        callId,
        threadId: id,
        *events() {
          for (const { event } of records(member)) {
            const item = event.payload?.item;
            if (event.type === 'event_msg' && item?.type === 'CollabAgentToolCall' && item.tool === 'spawn_agent'
              && item.status === 'completed' && item.sender_thread_id === member.leaf.thread && Array.isArray(item.receiver_thread_ids)) {
              for (const child of item.receiver_thread_ids) {
                if (family.members.some(m => m.leaf.thread === child && m.leaf.parent === member.leaf.thread)) {
                  // Older code-mode tasks carry the outer exec call inside the nested dispatch ID.
                  const outer = /^code-mode-nested:\d+:([^:]+):/.exec(item.id)?.[1];
                  links.set(id(child), callId(outer ?? item.id));
                }
              }
            }
            yield event;
          }
        },
      };
      for (const record of parseCodexFamilySnapshot({ ...unit, key: member.leaf.path }, snapshot)) {
        if (record.kind === 'subagent') {
          agents.set(record.agent_id, { ...agents.get(record.agent_id), ...record });
        } else {
          if (record.kind === 'session') hasRoot = true;
          if (record.kind === 'tool_call') calls.add(record.id);
          yield record;
        }
      }
    }
    if (!hasRoot) throw new RetryableSourceReadError(unit.key, 'TRAE root snapshot unavailable');
    for (const agent of agents.values()) {
      const link = links.get(agent.agent_id);
      yield link && calls.has(link) ? { ...agent, parent_tool_use_id: link } : agent;
    }
    verify(family);
    return family.cursor;
  }

  return {
    name: source,
    descriptor: { id: source, name: 'TRAE CLI', vendor: 'ByteDance', defaultRoot: rootDir, color: '#13b981' },
    // Replay early preview indexes which dropped repeated reasoning IDs.
    indexVersionMarker: '__traex_canonical_transcript_v2__',
    watchTargets: root => [
      { kind: 'tree', path: join(root, 'sessions'), filter: /\.jsonl$/ },
      { kind: 'file', path: join(root, 'session_index.jsonl') },
      { kind: 'tree', path: root, filter: /^state_\d+\.sqlite(?:-wal)?$/ },
    ],
    discover, parse,
    raw(input) {
      try {
        const unit = discover({ lastCursor: () => null }).find(u => u.sessionId === input.session?.id);
        if (!unit) return null;
        const family = unit.meta as Family;
        if (input.cursor && family.cursor !== input.cursor) return null;
        const thread = input.agentId ?? unit.sessionId;
        const member = family.members.find(m => id(m.leaf.thread) === thread);
        if (!member || !input.messageUuid.startsWith(thread + ':')) return null;
        let n = Number(input.messageUuid.slice(thread.length + 1));
        for (const { event, line } of records(member)) {
          if (--n !== 0) continue;
          verify(family);
          const messageText = codexRecordText(event);
          return { text: line, totalLength: line.length, messageText };
        }
      } catch { return null; }
      return null;
    },
  };
}
