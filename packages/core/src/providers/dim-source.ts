// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';

import type { SqliteDb, SqliteRow } from '../sqlite-types.ts';
import { decodeRowBody, extractAgentProfileName, type DecodedWireEvent } from './dim-decode.ts';

export type DimDatabaseOpener = (dbPath: string) => SqliteDb;

const BUSY_TIMEOUT_MS = 500;
const require = createRequire(import.meta.url);

export function defaultOpenDimDatabase(dbPath: string): SqliteDb {
  // Keep node:sqlite dynamically loaded so Electron/Rollup bundles never hoist it.
  const specifier = ['node', 'sqlite'].join(':');
  const { DatabaseSync } = require(specifier) as {
    DatabaseSync: new (path: string, options: { readOnly: boolean; timeout: number }) => SqliteDb;
  };
  return new DatabaseSync(dbPath, { readOnly: true, timeout: BUSY_TIMEOUT_MS });
}

export function openDimSource(dbPath: string, opener: DimDatabaseOpener): SqliteDb | null {
  try {
    return opener(dbPath);
  } catch {
    return null;
  }
}

export type PathPresence = 'present' | 'missing' | 'inaccessible';

export function checkCutoverSentinel(dbPath: string): PathPresence {
  try {
    statSync(`${dbPath}.migrate-commit`);
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'inaccessible';
  }
}

export function checkStoreFile(dbPath: string): PathPresence {
  try {
    const st = statSync(dbPath);
    return st.isFile() ? 'present' : 'inaccessible';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'inaccessible';
  }
}

export interface StorePhysicalState {
  identity: string;
  stamp: string;
}

function sha256(parts: readonly (string | number | bigint | null | undefined)[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const text = part === null || part === undefined ? '' : String(part);
    hash.update(String(text.length));
    hash.update(':');
    hash.update(text);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function sampleStorePhysicalState(dbPath: string): StorePhysicalState {
  const dbStat = statSync(dbPath, { bigint: true });
  let walParts: (string | bigint)[] = ['missing'];
  try {
    const walStat = statSync(`${dbPath}-wal`, { bigint: true });
    walParts = ['present', walStat.dev, walStat.ino, walStat.size, walStat.mtimeNs, walStat.ctimeNs];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }
  return {
    identity: sha256(['dim-id-v1', dbStat.dev, dbStat.ino, dbStat.birthtimeNs]),
    stamp: sha256([
      'dim-stamp-v1',
      dbStat.size,
      dbStat.mtimeNs,
      dbStat.ctimeNs,
      ...walParts,
    ]),
  };
}

export interface DimSchemaProbe {
  schemaHash: string;
  formatVersion: number | null;
  hasLeaderColumn: boolean;
  hasOriginColumn: boolean;
  hasMetadata: boolean;
  hasCatalog: boolean;
  hasWorktrees: boolean;
  hasOwners: boolean;
  hasAgents: boolean;
}

function tableColumns(db: SqliteDb, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as SqliteRow[];
  const cols = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') cols.add(row.name);
  }
  return cols;
}

function hasAll(cols: ReadonlySet<string>, required: readonly string[]): boolean {
  return required.every(col => cols.has(col));
}

export function probeDimSchema(db: SqliteDb): { ok: true; schema: DimSchemaProbe } | { ok: false; error: string } {
  const sessionsCols = tableColumns(db, 'agent_sessions');
  const branchesCols = tableColumns(db, 'timeline_branches');
  const eventsCols = tableColumns(db, 'timeline_events');

  if (!hasAll(sessionsCols, ['session_id', 'config', 'created_at_ms'])) {
    return { ok: false, error: 'Dim store is missing required agent_sessions columns' };
  }
  if (!hasAll(branchesCols, ['session_id', 'branch_id', 'info', 'sequence'])) {
    return { ok: false, error: 'Dim store is missing required timeline_branches columns' };
  }
  if (!hasAll(eventsCols, ['session_id', 'branch_id', 'sequence', 'last_sequence', 'kind', 'body'])) {
    return { ok: false, error: 'Dim store is missing required timeline_events columns' };
  }

  const metaCols = tableColumns(db, 'session_metadata');
  const catalogCols = tableColumns(db, 'session_catalog');
  const wtCols = tableColumns(db, 'session_worktrees');
  const ownerCols = tableColumns(db, 'session_owners');
  const agentCols = tableColumns(db, 'agents');
  const formatCols = tableColumns(db, 'agent_store_format');

  let formatVersion: number | null = null;
  if (formatCols.has('version')) {
    const row = db.prepare('SELECT version FROM agent_store_format LIMIT 1').get() as SqliteRow | undefined;
    if (typeof row?.version === 'number' && Number.isFinite(row.version)) {
      formatVersion = row.version;
    }
  }

  const hasLeaderColumn = sessionsCols.has('leader_session_id');
  const hasOriginColumn = sessionsCols.has('origin');
  const hasMetadata = hasAll(metaCols, ['session_id', 'revision', 'title']);
  const hasCatalog = hasAll(catalogCols, ['session_id', 'updated_at_ms', 'preview', 'cwd']);
  const hasWorktrees = hasAll(wtCols, ['session_id', 'repository', 'root', 'source_cwd']);
  const hasOwners = hasAll(ownerCols, ['session_id', 'agent_id']);
  const hasAgents = hasAll(agentCols, ['agent_id', 'profile']);

  const schemaHash = sha256([
    'dim-schema-v1',
    formatVersion,
    hasLeaderColumn ? 1 : 0,
    hasOriginColumn ? 1 : 0,
    hasMetadata ? 1 : 0,
    hasCatalog ? 1 : 0,
    hasWorktrees ? 1 : 0,
    hasOwners ? 1 : 0,
    hasAgents ? 1 : 0,
  ]);

  return {
    ok: true,
    schema: {
      schemaHash,
      formatVersion,
      hasLeaderColumn,
      hasOriginColumn,
      hasMetadata,
      hasCatalog,
      hasWorktrees,
      hasOwners,
      hasAgents,
    },
  };
}

export interface SessionHeaderRow {
  sessionId: string;
  config: string;
  createdAtMs: number;
  leaderSessionId: string | null;
  origin: string;
  metadataRevision: number | null;
  metadataTitle: string | null;
  catalogUpdatedAtMs: number | null;
  catalogPreview: string | null;
  catalogCwd: string | null;
  worktreeSourceCwd: string | null;
  ownerAgentId: string | null;
  agentProfileRaw: string | null;
}

export interface CensusSessionEntry {
  header: SessionHeaderRow;
  fastFingerprint: string;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function buildHeaderSelectSql(schema: DimSchemaProbe, whereClause = ''): string {
  const leaderExpr = schema.hasLeaderColumn ? 's.leader_session_id' : 'NULL';
  const originExpr = schema.hasOriginColumn ? 's.origin' : "'unknown'";
  const metaJoin = schema.hasMetadata ? 'LEFT JOIN session_metadata m ON m.session_id = s.session_id' : '';
  const metaCols = schema.hasMetadata ? 'm.revision AS metadata_revision, m.title AS metadata_title' : 'NULL AS metadata_revision, NULL AS metadata_title';
  const catJoin = schema.hasCatalog ? 'LEFT JOIN session_catalog c ON c.session_id = s.session_id' : '';
  const catCols = schema.hasCatalog
    ? 'c.updated_at_ms AS catalog_updated_at_ms, c.preview AS catalog_preview, c.cwd AS catalog_cwd'
    : 'NULL AS catalog_updated_at_ms, NULL AS catalog_preview, NULL AS catalog_cwd';
  const ownerJoin = schema.hasOwners ? 'LEFT JOIN session_owners o ON o.session_id = s.session_id' : '';
  const ownerCol = schema.hasOwners ? 'o.agent_id AS owner_agent_id' : 'NULL AS owner_agent_id';
  const agentJoin = schema.hasOwners && schema.hasAgents ? 'LEFT JOIN agents a ON a.agent_id = o.agent_id' : '';
  const agentCol = schema.hasOwners && schema.hasAgents ? 'a.profile AS agent_profile' : 'NULL AS agent_profile';

  return `
    SELECT
      s.session_id,
      s.config,
      s.created_at_ms,
      ${leaderExpr} AS leader_session_id,
      ${originExpr} AS origin,
      ${metaCols},
      ${catCols},
      ${ownerCol},
      ${agentCol}
    FROM agent_sessions s
    ${metaJoin}
    ${catJoin}
    ${ownerJoin}
    ${agentJoin}
    ${whereClause}
  `;
}

function rowToHeader(row: SqliteRow, worktreeSourceCwd: string | null): SessionHeaderRow {
  return {
    sessionId: String(row.session_id),
    config: typeof row.config === 'string' ? row.config : '{}',
    createdAtMs: numOrNull(row.created_at_ms) ?? 0,
    leaderSessionId: strOrNull(row.leader_session_id),
    origin: strOrNull(row.origin) ?? 'unknown',
    metadataRevision: numOrNull(row.metadata_revision),
    metadataTitle: strOrNull(row.metadata_title),
    catalogUpdatedAtMs: numOrNull(row.catalog_updated_at_ms),
    catalogPreview: strOrNull(row.catalog_preview),
    catalogCwd: strOrNull(row.catalog_cwd),
    worktreeSourceCwd,
    ownerAgentId: strOrNull(row.owner_agent_id),
    agentProfileRaw: strOrNull(row.agent_profile),
  };
}

export function readStoreCensus(db: SqliteDb, schema: DimSchemaProbe): Map<string, CensusSessionEntry> {
  const worktreesBySession = new Map<string, string[]>();
  if (schema.hasWorktrees) {
    const wtRows = db.prepare(
      'SELECT session_id, source_cwd FROM session_worktrees WHERE source_cwd IS NOT NULL ORDER BY session_id, repository, root',
    ).all() as SqliteRow[];
    for (const row of wtRows) {
      const sid = strOrNull(row.session_id);
      const src = strOrNull(row.source_cwd);
      if (!sid || !src) continue;
      const list = worktreesBySession.get(sid) ?? [];
      list.push(src);
      worktreesBySession.set(sid, list);
    }
  }

  const branchSigBySession = new Map<string, string[]>();
  const brRows = db.prepare(
    'SELECT session_id, branch_id, sequence, octet_length(info) AS info_bytes FROM timeline_branches ORDER BY session_id, branch_id',
  ).all() as SqliteRow[];
  for (const row of brRows) {
    const sid = strOrNull(row.session_id);
    if (!sid) continue;
    const list = branchSigBySession.get(sid) ?? [];
    list.push(`${String(row.branch_id)}:${String(row.sequence)}:${String(row.info_bytes ?? 0)}`);
    branchSigBySession.set(sid, list);
  }

  const aggBySession = new Map<string, string>();
  const aggRows = db.prepare(
    'SELECT session_id, COUNT(*) AS row_count, MAX(sequence) AS max_seq, MAX(last_sequence) AS max_last_seq, SUM(octet_length(body)) AS body_bytes FROM timeline_events GROUP BY session_id',
  ).all() as SqliteRow[];
  for (const row of aggRows) {
    const sid = strOrNull(row.session_id);
    if (!sid) continue;
    aggBySession.set(
      sid,
      `${String(row.row_count)}:${String(row.max_seq ?? 0)}:${String(row.max_last_seq ?? 0)}:${String(row.body_bytes ?? 0)}`,
    );
  }

  const rawRows = db.prepare(buildHeaderSelectSql(schema, 'ORDER BY s.session_id')).all() as SqliteRow[];
  const baseMap = new Map<string, { header: SessionHeaderRow; baseFingerprint: string }>();

  for (const row of rawRows) {
    const sid = strOrNull(row.session_id);
    if (!sid) continue;
    const wtList = worktreesBySession.get(sid) ?? [];
    const header = rowToHeader(row, wtList[0] ?? null);
    const baseFingerprint = sha256([
      'dim-fp-v1',
      header.sessionId,
      header.config,
      header.createdAtMs,
      header.leaderSessionId,
      header.origin,
      header.metadataRevision,
      header.metadataTitle,
      header.catalogUpdatedAtMs,
      header.catalogPreview,
      header.catalogCwd,
      wtList.join('\u001f'),
      header.ownerAgentId,
      header.agentProfileRaw,
      (branchSigBySession.get(sid) ?? []).join('\u001f'),
      aggBySession.get(sid) ?? '0:0:0:0',
    ]);
    baseMap.set(sid, { header, baseFingerprint });
  }

  // Fold parentSignature into member sessions so leader edits/deletes/restores refresh member SubagentRecord.
  const out = new Map<string, CensusSessionEntry>();
  for (const [sid, { header, baseFingerprint }] of baseMap) {
    const parentSig = header.leaderSessionId
      ? (baseMap.get(header.leaderSessionId)?.baseFingerprint ?? 'missing-leader')
      : '';
    const fastFingerprint = parentSig
      ? sha256(['dim-member-fp-v1', baseFingerprint, parentSig])
      : baseFingerprint;
    out.set(sid, { header, fastFingerprint });
  }
  return out;
}

export interface RawBranchRow {
  branchId: string;
  info: string;
  sequence: number;
}

export interface RawEventRow {
  branchId: string;
  sequence: number;
  lastSequence: number;
  kind: string;
  body: string;
}

export interface LeaderCollaborationLink {
  leaderExists: boolean;
  branchId: string | null;
  callId: string | null;
  agentType: string | null;
  description: string | null;
}

export interface DimSessionSnapshot {
  header: SessionHeaderRow;
  formatVersion: number | null;
  branches: RawBranchRow[];
  events: RawEventRow[];
  leaderLink: LeaderCollaborationLink | null;
  contentDigest: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveLeaderCollaborationLink(
  db: SqliteDb,
  leaderSessionId: string,
  memberSessionId: string,
  memberAgentProfileRaw: string | null,
): { link: LeaderCollaborationLink; digestParts: string[] } {
  const leaderExists = db.prepare('SELECT 1 FROM agent_sessions WHERE session_id = ? LIMIT 1').get(leaderSessionId) !== undefined;
  const fallbackAgentType = extractAgentProfileName(memberAgentProfileRaw);
  if (!leaderExists) {
    return {
      link: { leaderExists: false, branchId: null, callId: null, agentType: fallbackAgentType, description: null },
      digestParts: ['leader-missing'],
    };
  }

  const rows = db.prepare(
    `SELECT branch_id, sequence, kind, body
     FROM timeline_events
     WHERE session_id = ? AND kind IN ('collaboration/request', 'collaboration/delivered', 'collaboration/result')
     ORDER BY branch_id, sequence`,
  ).all(leaderSessionId) as SqliteRow[];

  interface ReqInfo {
    branchId: string;
    sequence: number;
    createAt: number | null;
    isReuse: boolean;
    callId: string | null;
    description: string | null;
    targetProfileName: string | null;
  }

  const requestsByEventId = new Map<string, ReqInfo>();
  const matchedReqIds: { reqEventId: string; branchId: string; sequence: number }[] = [];
  const digestParts: string[] = ['leader-present'];

  for (const row of rows) {
    const branchId = strOrNull(row.branch_id) ?? 'main';
    const body = typeof row.body === 'string' ? row.body : '';
    digestParts.push(branchId, String(row.sequence), body);
    const events: DecodedWireEvent[] = decodeRowBody(body);
    for (const ev of events) {
      if (ev.kind === 'collaboration/request') {
        const target = isRecord(ev.data.target) ? ev.data.target : null;
        const targetProfile = target && isRecord(target.profile) ? target.profile : null;
        requestsByEventId.set(ev.id, {
          branchId,
          sequence: ev.sequence,
          createAt: ev.createAt,
          isReuse: target?.kind === 'member',
          callId: strOrNull(ev.data.call_id),
          description: strOrNull(ev.data.title) ?? strOrNull(ev.data.prompt),
          targetProfileName: strOrNull(targetProfile?.name),
        });
      } else if (ev.kind === 'collaboration/delivered') {
        if (ev.data.status === 'ok' && ev.data.session_id === memberSessionId) {
          const opId = strOrNull(ev.data.op_event_id);
          if (opId) matchedReqIds.push({ reqEventId: opId, branchId, sequence: ev.sequence });
        }
      } else if (ev.kind === 'collaboration/result') {
        if (ev.data.session_id === memberSessionId) {
          const reqId = strOrNull(ev.data.request_event_id);
          if (reqId) matchedReqIds.push({ reqEventId: reqId, branchId, sequence: ev.sequence });
        }
      }
    }
  }

  // Prefer initial spawn requests (target.kind !== 'member') over member-reuse requests,
  // then earliest event create_at across branches (tie-breaking on branchId, sequence).
  const isBetterReq = (candidate: ReqInfo, current: ReqInfo): boolean => {
    if (candidate.isReuse !== current.isReuse) return !candidate.isReuse;
    const ca = candidate.createAt ?? Number.POSITIVE_INFINITY;
    const cb = current.createAt ?? Number.POSITIVE_INFINITY;
    if (ca !== cb) return ca < cb;
    if (candidate.branchId !== current.branchId) return candidate.branchId < current.branchId;
    return candidate.sequence < current.sequence;
  };

  let chosen: ReqInfo | null = null;
  for (const match of matchedReqIds) {
    const req = requestsByEventId.get(match.reqEventId);
    if (!req) continue;
    if (chosen === null || isBetterReq(req, chosen)) {
      chosen = req;
    }
  }

  return {
    link: {
      leaderExists: true,
      branchId: chosen?.branchId ?? null,
      callId: chosen?.callId ?? null,
      agentType: fallbackAgentType ?? chosen?.targetProfileName ?? null,
      description: chosen?.description ?? null,
    },
    digestParts,
  };
}

export function readSessionSnapshot(
  db: SqliteDb,
  schema: DimSchemaProbe,
  rawSessionId: string,
): DimSessionSnapshot | null {
  const row = db.prepare(buildHeaderSelectSql(schema, 'WHERE s.session_id = ?')).get(rawSessionId) as SqliteRow | undefined;
  if (!row) return null;

  let worktreeSourceCwd: string | null = null;
  const wtParts: string[] = [];
  if (schema.hasWorktrees) {
    const wtRows = db.prepare(
      'SELECT source_cwd FROM session_worktrees WHERE session_id = ? AND source_cwd IS NOT NULL ORDER BY repository, root',
    ).all(rawSessionId) as SqliteRow[];
    for (const wt of wtRows) {
      const src = strOrNull(wt.source_cwd);
      if (src) wtParts.push(src);
    }
    worktreeSourceCwd = wtParts[0] ?? null;
  }

  const header = rowToHeader(row, worktreeSourceCwd);
  const brRows = db.prepare(
    'SELECT branch_id, info, sequence FROM timeline_branches WHERE session_id = ? ORDER BY branch_id',
  ).all(rawSessionId) as SqliteRow[];
  const branches: RawBranchRow[] = brRows.map(br => ({
    branchId: String(br.branch_id),
    info: typeof br.info === 'string' ? br.info : '{}',
    sequence: numOrNull(br.sequence) ?? 0,
  }));

  const evRows = db.prepare(
    'SELECT branch_id, sequence, last_sequence, kind, body FROM timeline_events WHERE session_id = ? ORDER BY branch_id, sequence',
  ).all(rawSessionId) as SqliteRow[];
  const events: RawEventRow[] = evRows.map(ev => ({
    branchId: String(ev.branch_id),
    sequence: numOrNull(ev.sequence) ?? 0,
    lastSequence: numOrNull(ev.last_sequence) ?? 0,
    kind: typeof ev.kind === 'string' ? ev.kind : '',
    body: typeof ev.body === 'string' ? ev.body : '',
  }));

  let leaderLink: LeaderCollaborationLink | null = null;
  let leaderDigestParts: string[] = [];
  if (header.leaderSessionId) {
    const resolved = resolveLeaderCollaborationLink(
      db,
      header.leaderSessionId,
      rawSessionId,
      header.agentProfileRaw,
    );
    leaderLink = resolved.link;
    leaderDigestParts = resolved.digestParts;
  }

  const hash = createHash('sha256');
  const feed = (value: string | number | null | undefined) => {
    const text = value === null || value === undefined ? '' : String(value);
    hash.update(String(text.length));
    hash.update(':');
    hash.update(text);
    hash.update('\0');
  };

  feed('dim-content-v1');
  feed(header.sessionId);
  feed(header.config);
  feed(header.createdAtMs);
  feed(header.leaderSessionId);
  feed(header.origin);
  feed(header.metadataRevision);
  feed(header.metadataTitle);
  feed(header.catalogUpdatedAtMs);
  feed(header.catalogPreview);
  feed(header.catalogCwd);
  feed(wtParts.join('\u001f'));
  feed(header.ownerAgentId);
  feed(header.agentProfileRaw);
  for (const br of branches) {
    feed(br.branchId);
    feed(br.sequence);
    feed(br.info);
  }
  for (const ev of events) {
    feed(ev.branchId);
    feed(ev.sequence);
    feed(ev.lastSequence);
    feed(ev.kind);
    feed(ev.body);
  }
  for (const part of leaderDigestParts) {
    feed(part);
  }

  return {
    header,
    formatVersion: schema.formatVersion,
    branches,
    events,
    leaderLink,
    contentDigest: hash.digest('hex'),
  };
}
