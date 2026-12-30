// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Read-only developer diagnostic ("roofline & invariant doctor") for Obelisk
// SQLite databases. Opens the target database strictly read-only (ADR-0006
// safe: zero writes, zero WAL mutations, zero schema changes) and reports:
//   1. Storage & index footprint (`dbstat` when available, schema diff, high-NULL non-partial indexes)
//   2. Query planner & `sqlite_stat1` skew audit (`EXPLAIN QUERY PLAN` on canonical core queries)
//   3. `index_state` cursor size distribution & top oversized cursor field breakdown
//   4. Logical schema/trigger/row invariants
//   5. Optional read-only steady-state discovery roofline (per-provider timing & cursor query amplification)
//
// Usage:
//   node --experimental-strip-types --experimental-sqlite scripts/doctor.mjs [--db <path>] [--json] [--top N] [--discover | --skip-discover]

import { readFileSync, realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { DB_PATH } from '../packages/core/src/db.ts';
import { createProviderIndexPlan, readProviderSessionProvenance } from '../packages/core/src/provider-indexing.ts';
import { createConfiguredBuiltinProviderRuntime } from '../packages/core/src/provider-settings.ts';
import { configureReadConnection } from '../packages/core/src/tx.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL_PATH = resolve(HERE, '../packages/core/src/schema.sql');

const CORE_TABLES = [
  'sessions',
  'messages',
  'tool_calls',
  'tool_results',
  'subagents',
  'workflows',
  'summaries',
  'index_state',
  'memories',
  'usf_sessions',
  'usf_turns',
];

const CANONICAL_PLANNER_PROBES = [
  {
    name: 'backfillSessionTitles_opening',
    sql: `SELECT text FROM messages
      WHERE session_id = ? AND role = 'user' AND text IS NOT NULL AND trim(text) <> ''
        AND COALESCE(is_meta, 0) = 0 AND agent_id IS NULL AND COALESCE(visibility, 'visible') = 'visible'
      ORDER BY timestamp IS NULL, timestamp, uuid LIMIT 64`,
    params: ['probe-sid'],
    forbidIndex: 'idx_messages_agent',
  },
  {
    name: 'persistUsf_countMainVisible',
    sql: `SELECT COUNT(*) AS n FROM messages
      WHERE session_id = ? AND agent_id IS NULL
        AND COALESCE(visibility, 'visible') = 'visible' AND COALESCE(is_meta, 0) = 0`,
    params: ['probe-sid'],
    forbidIndex: 'idx_messages_agent',
  },
  {
    name: 'messages_agentId_null',
    sql: `SELECT m.* FROM messages m
      WHERE m.session_id = ? AND (m.agent_id IS NULL OR m.agent_id = m.session_id)
        AND COALESCE(m.visibility, 'visible') = 'visible' AND COALESCE(m.is_meta, 0) = 0
      ORDER BY COALESCE(m.timestamp, ''), m.uuid LIMIT ?`,
    params: ['probe-sid', 50],
    forbidIndex: 'idx_messages_agent',
  },
  {
    name: 'messages_around_timeline',
    sql: `SELECT m.* FROM messages m
      WHERE m.session_id = ? AND m.agent_id IS ?
        AND COALESCE(m.visibility, 'visible') = 'visible' AND COALESCE(m.is_meta, 0) = 0
        AND (COALESCE(m.timestamp, '') < ? OR (COALESCE(m.timestamp, '') = ? AND m.uuid < ?))
      ORDER BY COALESCE(m.timestamp, '') DESC, m.uuid DESC LIMIT ?`,
    params: ['probe-sid', null, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'u1', 6],
    forbidIndex: 'idx_messages_agent',
  },
  {
    name: 'sessions_default_order',
    sql: 'SELECT * FROM sessions s ORDER BY ended_at DESC LIMIT ?',
    params: [50],
    flagTempBtree: true,
  },
  {
    name: 'failures_default_order',
    sql: `SELECT tr.tool_use_id FROM tool_results tr
      LEFT JOIN messages rm ON rm.uuid = tr.message_uuid
      LEFT JOIN tool_calls tc ON tc.id = tr.tool_use_id
      LEFT JOIN messages cm ON cm.uuid = tc.message_uuid
      WHERE (tr.is_error = 1 OR tr.content LIKE 'Exit code %')
        AND COALESCE(rm.visibility, 'visible') = 'visible'
        AND COALESCE(cm.visibility, 'visible') = 'visible'
      ORDER BY rm.timestamp DESC LIMIT ?`,
    params: [50],
    flagTempBtree: true,
  },
];

function schemaDeclaredIndexes(schemaSql) {
  const names = new Set();
  for (const match of schemaSql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/gi)) {
    names.add(match[1]);
  }
  return names;
}

function classifyCursorBucket(pathKey) {
  if (pathKey.startsWith('__')) return 'marker';
  const lower = pathKey.toLowerCase();
  if (lower.includes('.codex') || lower.includes('codex')) return 'codex';
  if (lower.includes('.gemini') || lower.includes('antigravity')) return 'antigravity';
  if (lower.includes('.claude') || lower.includes('claude')) return 'claude';
  if (lower.includes('.dsh') || lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('opencode')) return 'opencode';
  if (lower.includes('kimi')) return 'kimi';
  if (lower.includes('copilot')) return 'copilot';
  return 'other';
}

function decodeBase64UrlJsonFields(raw) {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.entries(parsed)
      .map(([key, value]) => ({
        key,
        bytes: Buffer.byteLength(JSON.stringify(value), 'utf8'),
        ...(Array.isArray(value)
          ? { count: value.length }
          : value && typeof value === 'object'
            ? { count: Object.keys(value).length }
            : {}),
      }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5);
  } catch {
    // Non-JSON or corrupt payload; report raw byte length without failing doctor.
    return null;
  }
}

function inspectCursorPayloadFields(cursor) {
  const sections = [];
  const tags = [':codex-zst-meta-v1:', ':codex-store-v1:'];
  for (const tag of tags) {
    const idx = cursor.indexOf(tag);
    if (idx === -1) continue;
    let payload = cursor.slice(idx + tag.length);
    for (const other of tags) {
      const next = payload.indexOf(other);
      if (next !== -1) payload = payload.slice(0, next);
    }
    const fields = decodeBase64UrlJsonFields(payload);
    if (fields) sections.push({ section: tag.slice(1, -1), rawBytes: payload.length, topFields: fields });
  }
  let base = cursor;
  for (const tag of tags) {
    const idx = base.indexOf(tag);
    if (idx !== -1) base = base.slice(0, idx);
  }
  for (const part of base.split(':')) {
    if (part.length < 128) continue;
    const fields = decodeBase64UrlJsonFields(part);
    if (fields) {
      sections.push({ section: 'base', rawBytes: part.length, topFields: fields });
      break;
    }
  }
  sections.sort((a, b) => b.rawBytes - a.rawBytes);
  return sections;
}

function auditStorage(db, topN, findings) {
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
  const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  const totalBytes = pageSize * pageCount;
  const freelistBytes = pageSize * freelistCount;
  const freelistPct = pageCount > 0 ? Number(((freelistCount / pageCount) * 100).toFixed(2)) : 0;

  if (freelistPct >= 15 && freelistBytes >= 32 * 1024 * 1024) {
    findings.push({
      severity: 'warn',
      code: 'HIGH_FREELIST',
      message: `Database freelist is ${freelistPct}% (${(freelistBytes / 1e6).toFixed(1)} MB); consider running \`obelisk compact\`.`,
    });
  }

  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)),
  );
  const tableRowCounts = {};
  for (const table of CORE_TABLES) {
    if (!existingTables.has(table)) continue;
    tableRowCounts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);
  }

  let dbstatAvailable = false;
  let topObjects = [];
  try {
    topObjects = db.prepare(`
      SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages
      FROM dbstat
      GROUP BY name
      ORDER BY bytes DESC
      LIMIT ?
    `).all(topN).map((r) => ({
      name: String(r.name),
      bytes: Number(r.bytes),
      mb: Number((Number(r.bytes) / 1e6).toFixed(2)),
      pages: Number(r.pages),
    }));
    dbstatAvailable = true;
  } catch {
    // SQLite build without SQLITE_ENABLE_DBSTAT_VTAB; keep dbstatAvailable = false.
  }

  const declaredIndexes = schemaDeclaredIndexes(readFileSync(SCHEMA_SQL_PATH, 'utf8'));
  const liveIndexes = db.prepare(
    "SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name",
  ).all();
  const liveByName = new Map(liveIndexes.map((r) => [String(r.name), { table: String(r.tbl_name), sql: String(r.sql) }]));

  const extraIndexes = [...liveByName.keys()].filter((name) => !declaredIndexes.has(name));
  const missingIndexes = [...declaredIndexes].filter((name) => !liveByName.has(name));
  if (extraIndexes.length > 0) {
    findings.push({
      severity: 'info',
      code: 'EXTRA_LEGACY_INDEX',
      message: `Live DB contains ${extraIndexes.length} index(es) not declared in schema.sql: ${extraIndexes.join(', ')}`,
    });
  }
  if (missingIndexes.length > 0) {
    findings.push({
      severity: 'warn',
      code: 'MISSING_SCHEMA_INDEX',
      message: `Live DB is missing ${missingIndexes.length} index(es) declared in schema.sql: ${missingIndexes.join(', ')}`,
    });
  }

  const highNullIndexes = [];
  for (const [idxName, table, column] of [
    ['idx_messages_agent', 'messages', 'agent_id'],
    ['idx_tc_file', 'tool_calls', 'file_path'],
  ]) {
    const def = liveByName.get(idxName);
    if (!def || /\bWHERE\b/i.test(def.sql) || !existingTables.has(table)) continue;
    const stats = db.prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN ${column} IS NULL THEN 1 ELSE 0 END) AS nulls FROM ${table}`,
    ).get();
    const total = Number(stats?.total ?? 0);
    const nulls = Number(stats?.nulls ?? 0);
    if (total > 0 && nulls / total >= 0.5) {
      const nullPct = Number(((nulls / total) * 100).toFixed(1));
      highNullIndexes.push({ index: idxName, table, column, nullRows: nulls, totalRows: total, nullPct });
      findings.push({
        severity: 'warn',
        code: 'HIGH_NULL_NON_PARTIAL_INDEX',
        message: `${idxName} on ${table}(${column}) is non-partial with ${nullPct}% NULL rows (${nulls}/${total}).`,
      });
    }
  }

  return {
    pageSize,
    pageCount,
    freelistCount,
    totalBytes,
    freelistBytes,
    freelistPct,
    tableRowCounts,
    dbstatAvailable,
    topObjects,
    indexAudit: {
      liveCount: liveByName.size,
      extraIndexes,
      missingIndexes,
      highNullIndexes,
    },
  };
}

function auditPlanner(db, findings) {
  const hasStat1 = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_stat1'").get(),
  );
  const stat1 = hasStat1
    ? db.prepare("SELECT tbl, idx, stat FROM sqlite_stat1 WHERE tbl IN ('messages', 'sessions', 'tool_calls') ORDER BY tbl, idx").all()
        .map((r) => ({ table: String(r.tbl), index: String(r.idx), stat: String(r.stat) }))
    : [];

  const msgStatByIdx = new Map(stat1.filter((r) => r.table === 'messages').map((r) => [r.index, r.stat]));
  const agentFanout = msgStatByIdx.has('idx_messages_agent')
    ? Number(msgStatByIdx.get('idx_messages_agent').split(' ')[1])
    : null;
  const tsFanout = msgStatByIdx.has('idx_messages_ts')
    ? Number(msgStatByIdx.get('idx_messages_ts').split(' ')[1])
    : null;
  const agentNullSkewRisk = agentFanout !== null && tsFanout !== null && agentFanout < tsFanout;
  if (agentNullSkewRisk) {
    findings.push({
      severity: 'warn',
      code: 'STAT1_AGENT_NULL_SKEW',
      message: `sqlite_stat1 estimates idx_messages_agent fanout (${agentFanout}) < idx_messages_ts (${tsFanout}); unguarded agent_id IS NULL predicates risk full NULL-bucket scans.`,
    });
  }

  const probes = [];
  for (const probe of CANONICAL_PLANNER_PROBES) {
    try {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${probe.sql}`).all(...probe.params).map((r) => String(r.detail));
      const warnings = [];
      if (probe.forbidIndex && plan.some((d) => d.includes(probe.forbidIndex))) {
        warnings.push(`selected ${probe.forbidIndex} under NULL predicate`);
        findings.push({
          severity: 'warn',
          code: 'NULL_SKEW_PLANNER_REGRESSION',
          message: `Canonical query ${probe.name} picked ${probe.forbidIndex}: ${plan.join(' | ')}`,
        });
      }
      if (probe.flagTempBtree && plan.some((d) => d.includes('USE TEMP B-TREE FOR ORDER BY'))) {
        warnings.push('uses TEMP B-TREE for ORDER BY');
      }
      probes.push({ name: probe.name, plan, warnings });
    } catch (error) {
      probes.push({ name: probe.name, plan: [], warnings: [`EXPLAIN failed: ${error instanceof Error ? error.message : String(error)}`] });
    }
  }

  return { hasStat1, agentFanout, tsFanout, agentNullSkewRisk, stat1, probes };
}

function auditCursors(db, topN, findings) {
  const hasIndexState = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'index_state'").get(),
  );
  if (!hasIndexState) {
    return { totalRows: 0, totalBytes: 0, replayRequiredCount: 0, byProvider: [], topLargest: [] };
  }
  const rows = db.prepare('SELECT jsonl_path, LENGTH(COALESCE(cursor, \'\')) AS len, replay_required FROM index_state').all();
  let totalBytes = 0;
  let replayRequiredCount = 0;
  const bucketMap = new Map();
  for (const row of rows) {
    const key = String(row.jsonl_path);
    const len = Number(row.len ?? 0);
    totalBytes += len;
    if (Number(row.replay_required ?? 0) === 1) replayRequiredCount++;
    const bucket = classifyCursorBucket(key);
    const agg = bucketMap.get(bucket) ?? { provider: bucket, rows: 0, totalBytes: 0, maxBytes: 0 };
    agg.rows++;
    agg.totalBytes += len;
    if (len > agg.maxBytes) agg.maxBytes = len;
    bucketMap.set(bucket, agg);
  }
  const byProvider = [...bucketMap.values()]
    .map((b) => ({ ...b, totalMb: Number((b.totalBytes / 1e6).toFixed(2)) }))
    .sort((a, b) => b.totalBytes - a.totalBytes);

  const topRows = db.prepare(`
    SELECT jsonl_path, LENGTH(cursor) AS len, lines_processed, replay_required, cursor
    FROM index_state
    WHERE cursor IS NOT NULL
    ORDER BY LENGTH(cursor) DESC
    LIMIT ?
  `).all(Math.min(topN, 10));

  const topLargest = topRows.map((r) => {
    const len = Number(r.len ?? 0);
    const path = String(r.jsonl_path);
    return {
      path,
      bytes: len,
      linesProcessed: Number(r.lines_processed ?? 0),
      replayRequired: Number(r.replay_required ?? 0) === 1,
      sections: len >= 1024 ? inspectCursorPayloadFields(String(r.cursor)) : [],
    };
  });

  const oversized = topLargest.filter((c) => c.bytes >= 256 * 1024);
  if (oversized.length > 0) {
    findings.push({
      severity: 'warn',
      code: 'OVERSIZED_CURSOR',
      message: `${oversized.length} cursor(s) exceed 256 KiB (max ${(oversized[0].bytes / 1024).toFixed(1)} KiB at ${oversized[0].path}).`,
    });
  }
  if (replayRequiredCount > 0) {
    findings.push({
      severity: 'info',
      code: 'PENDING_REPLAY_CURSORS',
      message: `${replayRequiredCount} index_state row(s) have replay_required = 1.`,
    });
  }

  return {
    totalRows: rows.length,
    totalBytes,
    replayRequiredCount,
    byProvider,
    topLargest,
  };
}

function auditInvariants(db, findings) {
  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name)),
  );
  const messagesCount = existingTables.has('messages')
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM messages').get()?.n ?? 0)
    : 0;
  let messagesFtsDocsizeCount = null;
  if (existingTables.has('messages_fts_docsize')) {
    messagesFtsDocsizeCount = Number(db.prepare('SELECT COUNT(*) AS n FROM messages_fts_docsize').get()?.n ?? 0);
    if (messagesFtsDocsizeCount !== messagesCount) {
      findings.push({
        severity: 'warn',
        code: 'FTS_COUNT_MISMATCH',
        message: `messages_fts_docsize (${messagesFtsDocsizeCount}) != messages (${messagesCount}).`,
      });
    }
  }

  const ftsUpdateTriggerSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_fts_au'",
  ).get()?.sql;
  const ftsUpdateTriggerGuarded = typeof ftsUpdateTriggerSql === 'string'
    ? /\bWHEN\b/i.test(ftsUpdateTriggerSql)
    : null;
  if (ftsUpdateTriggerGuarded === false) {
    findings.push({
      severity: 'info',
      code: 'UNCONDITIONAL_FTS_UPDATE_TRIGGER',
      message: 'messages_fts_au has no WHEN guard; metadata-only UPDATEs on messages rewrite FTS entries.',
    });
  }

  const untitledSessions = existingTables.has('sessions')
    ? Number(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE title IS NULL OR trim(title) = ''").get()?.n ?? 0)
    : 0;
  const orphanedToolCalls = existingTables.has('tool_calls') && existingTables.has('sessions')
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM tool_calls tc WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = tc.session_id)').get()?.n ?? 0)
    : 0;
  const orphanedSubagents = existingTables.has('subagents') && existingTables.has('sessions')
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM subagents sa WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = sa.session_id)').get()?.n ?? 0)
    : 0;

  if (orphanedToolCalls > 0 || orphanedSubagents > 0) {
    findings.push({
      severity: 'warn',
      code: 'ORPHANED_CHILD_ROWS',
      message: `Found orphaned rows without parent session: tool_calls=${orphanedToolCalls}, subagents=${orphanedSubagents}.`,
    });
  }

  return {
    messagesCount,
    messagesFtsDocsizeCount,
    ftsCountMatch: messagesFtsDocsizeCount === null ? null : messagesFtsDocsizeCount === messagesCount,
    ftsUpdateTriggerGuarded,
    untitledSessions,
    orphanedToolCalls,
    orphanedSubagents,
  };
}

function auditDiscovery(db, findings) {
  const runtime = createConfiguredBuiltinProviderRuntime();
  const provenance = readProviderSessionProvenance(db);
  let indexStateQueries = 0;
  const distinctKeys = new Set();

  const trackedDb = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          const stmt = target.prepare(sql);
          if (!sql.includes('index_state')) return stmt;
          return new Proxy(stmt, {
            get(st, sp) {
              if (sp === 'get' || sp === 'all') {
                return (...args) => {
                  indexStateQueries++;
                  if (typeof args[0] === 'string') distinctKeys.add(args[0]);
                  return st[sp](...args);
                };
              }
              const value = Reflect.get(st, sp, st);
              return typeof value === 'function' ? value.bind(st) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  const t0 = performance.now();
  const plan = createProviderIndexPlan(trackedDb, runtime.registry, { force: false });
  const totalMs = Number((performance.now() - t0).toFixed(1));

  const perProvider = [];
  const cursorStmt = db.prepare('SELECT cursor, mtime, lines_processed, replay_required FROM index_state WHERE jsonl_path = ?');
  for (const provider of runtime.registry.list()) {
    const pSessions = provenance.filter((s) => s.source === provider.name);
    let cursorCalls = 0;
    let units = 0;
    let error = null;
    const p0 = performance.now();
    try {
      const out = provider.discover({
        force: false,
        readMode: 'normal',
        snapshotRequired: false,
        lastCursor(key) {
          cursorCalls++;
          const row = cursorStmt.get(key);
          if (!row || Number(row.replay_required ?? 0) === 1) return null;
          return typeof row.cursor === 'string' ? row.cursor : `${row.mtime}:${row.lines_processed}`;
        },
        previousCursor(key) {
          cursorCalls++;
          const row = cursorStmt.get(key);
          if (!row) return null;
          return typeof row.cursor === 'string' ? row.cursor : `${row.mtime}:${row.lines_processed}`;
        },
        indexedSessions: () => pSessions,
        retainSession: () => {},
        reportIncompleteInventory: () => {},
        reportSkippedArtifact: () => {},
      });
      units = out.length;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const ms = Number((performance.now() - p0).toFixed(1));
    if (ms >= 1 || pSessions.length > 0 || units > 0 || cursorCalls > 0 || error !== null) {
      perProvider.push({ provider: provider.name, ms, sessions: pSessions.length, units, cursorCalls, ...(error ? { error } : {}) });
    }
  }
  perProvider.sort((a, b) => b.ms - a.ms);

  if (indexStateQueries > 500 && distinctKeys.size > 0 && indexStateQueries / distinctKeys.size >= 2) {
    findings.push({
      severity: 'warn',
      code: 'DISCOVERY_CURSOR_AMPLIFICATION',
      message: `createProviderIndexPlan() issued ${indexStateQueries} index_state queries across ${distinctKeys.size} distinct keys (${(indexStateQueries / distinctKeys.size).toFixed(1)}x amplification).`,
    });
  }
  if (plan.inventoryIssues.length > 0) {
    findings.push({
      severity: 'warn',
      code: 'INVENTORY_INCOMPLETE',
      message: `${plan.inventoryIssues.length} provider inventory issue(s): ${[...plan.incompleteProviders].join(', ')}`,
    });
  }

  return {
    totalMs,
    indexStateQueries,
    distinctIndexStateKeys: distinctKeys.size,
    emittedItems: plan.items.length,
    retainedSessions: plan.retainedSessions.length,
    incompleteProviders: [...plan.incompleteProviders],
    inventoryIssues: plan.inventoryIssues,
    perProvider,
  };
}

export function runDoctor({
  dbPath = DB_PATH,
  discover = false,
  top = 10,
} = {}) {
  const topN = Math.max(1, Math.min(50, Number.isFinite(top) ? Math.trunc(top) : 10));
  const startedAt = performance.now();
  const findings = [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    configureReadConnection(db, { busyTimeoutMs: 500 });
    const storage = auditStorage(db, topN, findings);
    const planner = auditPlanner(db, findings);
    const cursors = auditCursors(db, topN, findings);
    const invariants = auditInvariants(db, findings);
    const discovery = discover ? auditDiscovery(db, findings) : null;
    return {
      dbPath,
      readOnly: true,
      elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
      storage,
      planner,
      cursors,
      invariants,
      discovery,
      findings,
    };
  } finally {
    db.close();
  }
}

function formatTextReport(report) {
  const lines = [];
  lines.push(`Obelisk Doctor (read-only) — ${report.dbPath} (${report.elapsedMs} ms)`);
  lines.push(
    `Storage: ${(report.storage.totalBytes / 1e6).toFixed(1)} MB`
    + ` | freelist=${report.storage.freelistPct}% (${(report.storage.freelistBytes / 1e6).toFixed(1)} MB)`
    + ` | indexes=${report.storage.indexAudit.liveCount}`,
  );
  if (report.storage.topObjects.length > 0) {
    lines.push('Top storage objects:');
    for (const obj of report.storage.topObjects.slice(0, 8)) {
      lines.push(`  ${obj.name.padEnd(36)} ${String(obj.mb).padStart(8)} MB (${obj.pages} pages)`);
    }
  }
  lines.push(
    `Planner: sqlite_stat1=${report.planner.hasStat1}`
    + ` | agent_fanout=${report.planner.agentFanout ?? 'n/a'}`
    + ` | ts_fanout=${report.planner.tsFanout ?? 'n/a'}`
    + ` | null_skew_risk=${report.planner.agentNullSkewRisk}`,
  );
  for (const probe of report.planner.probes) {
    const tag = probe.warnings.length > 0 ? `WARN(${probe.warnings.join('; ')})` : 'ok';
    lines.push(`  [${tag}] ${probe.name}: ${probe.plan.join(' -> ')}`);
  }
  lines.push(
    `Cursors: ${report.cursors.totalRows} rows (${(report.cursors.totalBytes / 1e6).toFixed(2)} MB)`
    + ` | replay_required=${report.cursors.replayRequiredCount}`,
  );
  for (const c of report.cursors.topLargest.slice(0, 5)) {
    const topField = c.sections[0]?.topFields?.[0];
    const detail = topField ? ` [top: ${topField.key}=${(topField.bytes / 1024).toFixed(1)} KiB]` : '';
    lines.push(`  ${(c.bytes / 1024).toFixed(1).padStart(8)} KiB | ${c.path}${detail}`);
  }
  lines.push(
    `Invariants: messages=${report.invariants.messagesCount}`
    + ` fts_match=${report.invariants.ftsCountMatch}`
    + ` fts_au_guarded=${report.invariants.ftsUpdateTriggerGuarded}`
    + ` untitled=${report.invariants.untitledSessions}`
    + ` orphans(tc=${report.invariants.orphanedToolCalls},sa=${report.invariants.orphanedSubagents})`,
  );
  if (report.discovery) {
    lines.push(
      `Discovery: ${report.discovery.totalMs} ms`
      + ` | index_state_queries=${report.discovery.indexStateQueries} (${report.discovery.distinctIndexStateKeys} distinct)`
      + ` | items=${report.discovery.emittedItems}`
      + ` | issues=${report.discovery.inventoryIssues.length}`,
    );
    for (const p of report.discovery.perProvider.slice(0, 6)) {
      lines.push(`  ${p.provider.padEnd(22)} ${String(p.ms).padStart(7)} ms | sessions=${p.sessions} units=${p.units} cursorCalls=${p.cursorCalls}`);
    }
  }
  lines.push(`Findings (${report.findings.length}):`);
  if (report.findings.length === 0) {
    lines.push('  (none)');
  } else {
    for (const f of report.findings) {
      lines.push(`  [${f.severity.toUpperCase()}] ${f.code}: ${f.message}`);
    }
  }
  return lines.join('\n');
}

function parseCliArgs(argv) {
  let dbPath = null;
  let json = false;
  let top = 10;
  let discoverFlag = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--json') {
      json = true;
    } else if (arg === '--discover') {
      discoverFlag = true;
    } else if (arg === '--skip-discover') {
      discoverFlag = false;
    } else if (arg === '--db') {
      if (i + 1 >= argv.length) throw new Error('--db requires a path argument');
      dbPath = argv[++i];
    } else if (arg === '--top') {
      if (i + 1 >= argv.length) throw new Error('--top requires a positive integer');
      top = Number(argv[++i]);
      if (!Number.isInteger(top) || top < 1) throw new Error('--top must be a positive integer');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    help: false,
    dbPath: dbPath ?? DB_PATH,
    // Default to running live discovery only against the default DB so
    // inspecting a fixture/backup DB never scans the host's provider dirs.
    discover: discoverFlag ?? (dbPath === null),
    json,
    top,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    // Fallback when argv[1] cannot be realpath-resolved.
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isMainModule()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log('Usage: node --experimental-strip-types --experimental-sqlite scripts/doctor.mjs [--db <path>] [--json] [--top N] [--discover | --skip-discover]');
      process.exit(0);
    }
    const report = runDoctor(opts);
    console.log(opts.json ? JSON.stringify(report, null, 2) : formatTextReport(report));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
