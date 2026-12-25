// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Shared database-finalize policies for the passive CLI indexer and the app
// daemon. Callers keep ownership of discovery, retries, watcher state, and
// transactions; this module owns the invariants that must not diverge between
// the two indexing modes.

import { statSync } from 'node:fs';
import { inferProjectPath, normalizeTranscriptTimestamp } from './parsing.ts';
import type { SqliteDb, SqliteRow } from './sqlite-types.ts';

const FTS_TRIGGERS_READY_MARKER = '__fts_triggers_ready__';
const TOOL_ERRORS_FTS_READY_MARKER = '__tool_errors_fts_ready__';
const PROJECT_PATH_BACKFILL_MARKER = '__project_path_backfill_v1__';
const MESSAGE_FTS_TRIGGERS = [
  'messages_fts_ai',
  'messages_fts_ad',
  'messages_fts_au',
] as const;
const TOOL_ERRORS_FTS_TRIGGERS = [
  'tool_errors_fts_ai',
  'tool_errors_fts_ad',
  'tool_errors_fts_au',
] as const;

/** Remove message FTS triggers before a caller-owned bulk replacement. */
export function dropMessageFtsTriggers(db: SqliteDb): void {
  for (const trigger of MESSAGE_FTS_TRIGGERS) {
    db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
}

/** Remove tool-error FTS triggers before a caller-owned bulk replacement. */
export function dropToolErrorsFtsTriggers(db: SqliteDb): void {
  for (const trigger of TOOL_ERRORS_FTS_TRIGGERS) {
    db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
}

/**
 * Repopulate the contentful `tool_errors_fts` table from failed `tool_results`
 * rows (`is_error = 1`) once on upgrade or whenever a force repair runs. Never
 * invoke FTS5 `'rebuild'` on this table because it stores its own filtered
 * content rather than mirroring every row of `tool_results`. Runs inside the
 * caller's transaction so an interrupted backfill rolls back readiness.
 */
export function ensureToolErrorsFtsReady(db: SqliteDb, { force = false }: { force?: boolean } = {}): boolean {
  const ready = db.prepare('SELECT jsonl_path FROM index_state WHERE jsonl_path = ?')
    .get(TOOL_ERRORS_FTS_READY_MARKER);
  if (ready && !force) return false;
  db.exec('DELETE FROM tool_errors_fts');
  db.exec(`
    INSERT INTO tool_errors_fts(rowid, tool_use_id, session_id, content)
    SELECT rowid, tool_use_id, session_id, content
    FROM tool_results
    WHERE is_error = 1
  `);
  db.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)',
  ).run(TOOL_ERRORS_FTS_READY_MARKER, Date.now());
  return true;
}

/**
 * Rebuild both external-content FTS indexes only when the index has not yet
 * recorded trigger readiness, or when a force snapshot explicitly requests a
 * complete repair. Trigger-only maintenance is safe because persist writes
 * messages and tool results with INSERT ... ON CONFLICT DO UPDATE (fires `_au`)
 * and removes them with plain DELETE (fires `_ad`); it never uses INSERT OR
 * REPLACE for those tables. `tool_errors_fts` uses its own readiness marker so
 * existing databases backfill failed tool output once without rebuilding
 * `messages_fts` or replaying providers.
 */
export function ensureFtsReady(db: SqliteDb, { force = false }: { force?: boolean } = {}): boolean {
  let rebuilt = false;
  const ready = db.prepare('SELECT jsonl_path FROM index_state WHERE jsonl_path = ?')
    .get(FTS_TRIGGERS_READY_MARKER);
  if (!ready || force) {
    db.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
    db.exec("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')");
    db.prepare(
      'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)',
    ).run(FTS_TRIGGERS_READY_MARKER, Date.now());
    rebuilt = true;
  }
  if (ensureToolErrorsFtsReady(db, { force })) rebuilt = true;
  return rebuilt;
}

/**
 * Derive stable project roots for sessions that need a path.
 *
 * Scoped refreshes are used by ordinary incremental indexing and only select
 * unresolved sessions. A non-empty path is intentionally stable: nested cwd
 * values in later messages must not turn a project root into a subdirectory,
 * and an affected long session must not be rescanned on every delta. A null
 * session set is reserved for complete force/repair passes and recomputes all
 * sessions.
 */
export function refreshSessionProjectPaths(
  db: SqliteDb,
  sessionIds: ReadonlySet<string> | null = null,
  { recompute = false }: { recompute?: boolean } = {},
): void {
  let sessions: SqliteRow[];
  const hasUsfSessions = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usf_sessions'").get(),
  );
  if (sessionIds === null) {
    sessions = db.prepare(
      hasUsfSessions
        ? 'SELECT id, project FROM sessions WHERE id NOT IN (SELECT session_id FROM usf_sessions)'
        : 'SELECT id, project FROM sessions',
    ).all();
  } else {
    const usfFilter = hasUsfSessions ? 'AND id NOT IN (SELECT session_id FROM usf_sessions)' : '';
    const sessionById = db.prepare(
      recompute
        ? `SELECT id, project FROM sessions WHERE id = ? ${usfFilter}`
        : `SELECT id, project FROM sessions
           WHERE id = ? AND (project_path IS NULL OR project_path = '') ${usfFilter}`,
    );
    sessions = [...sessionIds]
      .map(sessionId => sessionById.get(sessionId))
      .filter((session): session is SqliteRow => session !== undefined);
  }

  const cwdStmt = db.prepare(`
    SELECT cwd
    FROM messages
    WHERE session_id = ? AND cwd IS NOT NULL AND cwd != ''
    ORDER BY timestamp IS NULL, timestamp
  `);
  const update = db.prepare('UPDATE sessions SET project_path = ? WHERE id = ?');
  for (const session of sessions) {
    const cwds = cwdStmt.all(session.id).map((row: SqliteRow) => row.cwd);
    const projectPath = inferProjectPath(session.project, cwds);
    if (projectPath) update.run(projectPath, session.id);
  }
}

const SESSION_TITLE_MAX_CHARS = 80;
// How many opening user messages to inspect before giving up on a title: the
// first few records of a transcript are frequently runtime wrappers rather
// than anything the person typed.
const SESSION_TITLE_CANDIDATES = 5;

// Blocks that describe the harness, not the session. `<command-name>/clear</command-name>`
// is a slash command, `<user_info>` is the runtime's environment preamble, and
// the rest are local-command plumbing.
const WRAPPER_BLOCKS = [
  'system-reminder', 'user_info', 'command-name', 'command-message', 'command-args',
  'local-command-stdout', 'local-command-stderr',
] as const;
const AGENT_TYPE_PREFIX = /^\[[^\]]{1,40}\]\s*/;
const WARMUP_PROMPT = /^warm ?up$/i;
const HAS_WORD = /[\p{L}\p{N}]/u;

/** A catalogue-sized title taken from a message body, or null when it is all plumbing. */
function titleFromMessageText(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  let cleaned = text.trim().replace(AGENT_TYPE_PREFIX, '');
  for (const tag of WRAPPER_BLOCKS) {
    cleaned = cleaned.replace(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`, 'gi'), ' ');
  }
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('<') || WARMUP_PROMPT.test(line)) continue;
    if (line.length < 3 || !HAS_WORD.test(line)) continue;
    // Slice by code point: a UTF-16 cut can split an emoji or a rare CJK
    // character and leave a lone surrogate in the catalogue.
    const chars = [...line];
    return chars.length > SESSION_TITLE_MAX_CHARS
      ? `${chars.slice(0, SESSION_TITLE_MAX_CHARS - 1).join('').trimEnd()}…`
      : line;
  }
  return null;
}

/**
 * Fill a missing catalogue title from the session's own first usable user message.
 *
 * Two kinds of session reach the index without a title: older Claude
 * transcripts that never wrote a custom/ai title, and sessions reconstructed
 * from orphaned subagent logs, which have no title source at all (see the
 * claude adapter). They are browsable by id but indistinguishable in a list.
 *
 * Wrapper records are skipped rather than titled (`<command-name>/clear</command-name>`,
 * `<user_info>` preambles, `Warmup` probes), and a session whose opening records
 * are all plumbing stays untitled — a made-up title is worse than none. Only
 * NULL/blank titles are filled, so a real title learned later still wins:
 * persist writes provider titles with `r.title ?? prev?.title`.
 */
export function backfillSessionTitles(db: SqliteDb): number {
  const untitled = db.prepare(
    "SELECT id FROM sessions WHERE title IS NULL OR trim(title) = ''",
  ).all();
  if (untitled.length === 0) return 0;
  // Seek opening candidates by session instead of a whole-history windowed
  // join, so ordinary incremental finalization stays scoped to untitled rows.
  const opening = db.prepare(`
    SELECT text FROM messages
    WHERE session_id = ?
      AND role = 'user'
      AND text IS NOT NULL AND trim(text) <> ''
      AND COALESCE(is_meta, 0) = 0
      AND agent_id IS NULL
      AND COALESCE(visibility, 'visible') = 'visible'
    ORDER BY timestamp IS NULL, timestamp, uuid
    LIMIT ${SESSION_TITLE_CANDIDATES}
  `);
  // A session rebuilt from an orphaned subagent log has nothing but subagent
  // turns, so the main-agent filter would leave it untitled forever. Fall back
  // to any user record — `titleFromMessageText` still rejects plumbing.
  const openingFallback = db.prepare(`
    SELECT text FROM messages
    WHERE session_id = ?
      AND role = 'user'
      AND COALESCE(is_meta, 0) = 0
      AND text IS NOT NULL AND trim(text) <> ''
      AND COALESCE(visibility, 'visible') = 'visible'
    ORDER BY timestamp IS NULL, timestamp, uuid
    LIMIT ${SESSION_TITLE_CANDIDATES}
  `);
  // Re-check the precondition in the UPDATE: a provider that learned a real
  // title between the SELECT and this write must keep it.
  const update = db.prepare(
    "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR trim(title) = '')",
  );
  const firstTitle = (rows: readonly { text?: unknown }[]): string | null => {
    for (const row of rows) {
      const title = titleFromMessageText(row.text);
      if (title !== null) return title;
    }
    return null;
  };
  let filled = 0;
  for (const session of untitled) {
    const id = String(session.id);
    const title = firstTitle(opening.all(id)) ?? firstTitle(openingFallback.all(id));
    if (title === null) continue;
    update.run(title, id);
    filled++;
  }
  return filled;
}

/**
 * Repair retained counts and timestamps only for Claude sessions with subagent rows or
 * a source-proven family supplied by the current index plan, and a main
 * transcript proved absent. Other providers own their count semantics
 * and may store logical provenance such as database paths with fragments.
 *
 * Fresh orphan units publish per-unit totals and appends publish deltas.
 * Several subagent files share a session id, so finalization reconciles their
 * combined count after all committed units, including replay/retry paths. Nothing can correct it from the
 * provider side, because the main transcript that used to own the total is
 * exactly what is missing.
 *
 * Rows are the authority here, including previously indexed main/child
 * history whose source file has disappeared. Absence does not retract that
 * evidence. Idempotent by construction — after the first pass the
 * stored count equals `COUNT(*)` and canonical timestamp updates are no-ops.
 * Returns the number of sessions whose retained metadata changed.
 */
export function repairOrphanedSessionMetadata(db: SqliteDb, familySessionIds: Iterable<string> = []): number {
  const hasUsfSessions = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usf_sessions'").get(),
  );
  const usfExclusion = hasUsfSessions ? 'AND s.id NOT IN (SELECT session_id FROM usf_sessions)' : '';
  const sessions = db.prepare(`
    SELECT s.id, s.jsonl_path, s.message_count, s.started_at, s.ended_at FROM sessions s
    WHERE COALESCE(s.source, 'claude') = 'claude'
      AND s.jsonl_path IS NOT NULL AND s.jsonl_path <> ''
      ${usfExclusion}
      AND s.id IN (SELECT m.session_id FROM messages m INDEXED BY idx_messages_agent
                   WHERE m.agent_id IS NOT NULL)
  `).all();
  // A valid child transcript may contain metadata only. It proves the family
  // exists without producing an agent_id message row; cached main history must
  // still contribute to its count. Keep that source evidence in the plan,
  // rather than interpreting provider-private paths or cursors here.
  const knownIds = new Set(sessions.map(session => String(session.id)));
  const familyUsfExclusion = hasUsfSessions ? 'AND id NOT IN (SELECT session_id FROM usf_sessions)' : '';
  const familySession = db.prepare(`
    SELECT id, jsonl_path, message_count, started_at, ended_at FROM sessions
    WHERE id = ? AND COALESCE(source, 'claude') = 'claude'
      AND jsonl_path IS NOT NULL AND jsonl_path <> ''
      ${familyUsfExclusion}
  `);
  for (const id of familySessionIds) {
    if (knownIds.has(id)) continue;
    const session = familySession.get(id);
    if (session === undefined) continue;
    sessions.push(session);
    knownIds.add(id);
  }
  if (sessions.length === 0) return 0;
  const count = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?');
  const update = db.prepare('UPDATE sessions SET message_count = ?, started_at = ?, ended_at = ? WHERE id = ?');
  let repaired = 0;
  for (const session of sessions) {
    // A readable transcript stays authoritative: it can be re-parsed, and
    // `message_count` may legitimately cover rows the adapter chose to fold.
    try {
      statSync(String(session.jsonl_path));
      continue;
    } catch (error) {
      // Denied or unstable source access is not evidence that the main file
      // disappeared. Leave the provider's last-good count alone in that case.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
    }
    const actual = Number(count.get(String(session.id))?.n ?? 0);
    // Source-gone legacy rows cannot pass through the provider parser again.
    // Retention must still honor the already-established UTC query contract.
    let changed = repairRetainedTimestamps(db, String(session.id));
    const startedAt = normalizeTranscriptTimestamp(session.started_at);
    const endedAt = normalizeTranscriptTimestamp(session.ended_at);
    if (actual !== Number(session.message_count ?? 0)
      || startedAt !== session.started_at || endedAt !== session.ended_at) {
      update.run(actual, startedAt, endedAt, String(session.id));
      changed = true;
    }
    if (changed) repaired++;
  }
  return repaired;
}

function repairRetainedTimestamps(db: SqliteDb, sessionId: string): boolean {
  let changed = false;
  // Table/column names are schema constants. Bound the migration's memory and
  // avoid rewriting canonical rows (and their FTS entries) on later refreshes.
  for (const table of ['messages', 'summaries', 'workflows']) {
    const selection = `FROM ${table} WHERE session_id = ? AND timestamp IS NOT NULL
      AND timestamp NOT GLOB '????-??-??T??:??:??.???Z'`;
    const first = db.prepare(`SELECT rowid, timestamp ${selection} ORDER BY rowid LIMIT 256`);
    const next = db.prepare(`SELECT rowid, timestamp ${selection} AND rowid > ? ORDER BY rowid LIMIT 256`);
    const update = db.prepare(`UPDATE ${table} SET timestamp = ? WHERE rowid = ?`);
    let rows = first.all(sessionId);
    while (rows.length > 0) {
      for (const row of rows) {
        const timestamp = normalizeTranscriptTimestamp(row.timestamp);
        if (timestamp === row.timestamp) continue;
        update.run(timestamp, row.rowid);
        changed = true;
      }
      if (rows.length < 256) break;
      rows = next.all(sessionId, rows[rows.length - 1]!.rowid);
    }
  }
  return changed;
}

/** Repair legacy unresolved project paths once; new/changed sessions use their unit transaction. */
export function backfillUnresolvedSessionProjectPathsOnce(db: SqliteDb): boolean {
  const done = db.prepare('SELECT jsonl_path FROM index_state WHERE jsonl_path = ?')
    .get(PROJECT_PATH_BACKFILL_MARKER);
  if (done) return false;
  const hasUsfSessions = Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usf_sessions'").get(),
  );
  const unresolved = new Set(db.prepare(
    hasUsfSessions
      ? "SELECT id FROM sessions WHERE (project_path IS NULL OR project_path = '') AND id NOT IN (SELECT session_id FROM usf_sessions)"
      : "SELECT id FROM sessions WHERE project_path IS NULL OR project_path = ''",
  ).all().map((session: SqliteRow) => String(session.id)));
  refreshSessionProjectPaths(db, unresolved);
  db.prepare(
    'INSERT OR REPLACE INTO index_state (jsonl_path, mtime, lines_processed) VALUES (?, ?, 0)',
  ).run(PROJECT_PATH_BACKFILL_MARKER, Date.now());
  return true;
}

export { FTS_TRIGGERS_READY_MARKER, TOOL_ERRORS_FTS_READY_MARKER, PROJECT_PATH_BACKFILL_MARKER };
