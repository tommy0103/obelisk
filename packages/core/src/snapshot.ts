// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { PENDING_ORIGIN_PARENT_KEY_PREFIX } from './persist-usf.ts';
import type { RetainedSession } from './provider-indexing.ts';
import type { SqliteDb } from './sqlite-types.ts';

// Memories have their own lifecycle and are never part of transcript cleanup.
const TABLES = [
  'messages',
  'tool_calls',
  'tool_results',
  'sessions',
  'summaries',
  'subagents',
  'workflows',
  'workflow_agents',
  'usf_sessions',
  'usf_turns',
] as const;
const PRIOR_USF_TABLES = [
  'sessions',
  'turns',
  'subagents',
  'workflows',
] as const;
const COPY_BATCH = 200;
const ROW_BATCH = 256;

/**
 * Stage last-good sessions while the caller holds the writer lease. A desktop
 * replacement supplies a separate read-only source connection. reset() runs in
 * the caller's retryable publication transaction; staged rows survive rollback.
 * Both bindings use the same bounded reads/inserts, without URI/ATTACH options.
 */
export function prepareRetainedSnapshot(db: SqliteDb, retained: readonly RetainedSession[], source: SqliteDb = db) {
  const staged: string[] = [];
  const priorUsfStaged: string[] = [];
  const pendingOriginEntries: Array<readonly [string, string]> = [];
  const clean = () => {
    for (const table of staged) db.exec(`DROP TABLE IF EXISTS temp.obelisk_retained_${table}`);
    for (const name of priorUsfStaged) db.exec(`DROP TABLE IF EXISTS temp.obelisk_prior_usf_${name}`);
  };
  try {
    const ids = [...new Set(retained.map(session => session.sessionId))];
    const retainedIdSet = new Set(ids);
    if (
      retainedIdSet.size > 0
      && Boolean(source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='index_state'").get())
    ) {
      const upperBound = `${PENDING_ORIGIN_PARENT_KEY_PREFIX.slice(0, -1)};`;
      const pendingRows = source
        .prepare('SELECT jsonl_path, cursor FROM main.index_state WHERE jsonl_path >= ? AND jsonl_path < ?')
        .all(PENDING_ORIGIN_PARENT_KEY_PREFIX, upperBound);
      for (const row of pendingRows) {
        const key = typeof row.jsonl_path === 'string' ? row.jsonl_path : '';
        if (retainedIdSet.has(key.slice(PENDING_ORIGIN_PARENT_KEY_PREFIX.length)) && typeof row.cursor === 'string') {
          pendingOriginEntries.push([key, row.cursor]);
        }
      }
    }
    for (const table of TABLES) {
      // Identifiers/defaults come from the installed target schema, never from
      // transcripts. Additive fields missing in an old source use that default.
      const columns = db.prepare(`PRAGMA main.table_info(${table})`).all();
      const names = columns.map(column => column.name);
      const sourceHasTable = Boolean(
        source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name=?").get(table),
      );
      const sourceColumns = sourceHasTable
        ? new Set(source.prepare(`PRAGMA main.table_info(${table})`).all().map(column => column.name))
        : new Set<string>();
      const selection = columns.map(column => sourceColumns.has(column.name)
        ? column.name : `${column.dflt_value ?? 'NULL'} AS ${column.name}`).join(',');
      db.exec(`CREATE TEMP TABLE obelisk_retained_${table} AS SELECT rowid AS obelisk_rowid, * FROM main.${table} WHERE 0`);
      staged.push(table);
      db.exec(`CREATE UNIQUE INDEX temp.obelisk_retained_${table}_rowid ON obelisk_retained_${table}(obelisk_rowid)`);
      if (!sourceHasTable) continue;
      const insert = db.prepare(`INSERT OR IGNORE INTO temp.obelisk_retained_${table} VALUES (${Array(names.length + 1).fill('?').join(',')})`);
      for (let offset = 0; offset < ids.length; offset += COPY_BATCH) {
        const batch = ids.slice(offset, offset + COPY_BATCH);
        const placeholders = batch.map(() => '?').join(',');
        const memberMessages = `session_id IN (${placeholders}) OR agent_id IN (${placeholders})`;
        const predicates: Record<(typeof TABLES)[number], [string, number]> = {
          sessions: [`id IN (${placeholders})`, 1],
          messages: [memberMessages, 2],
          tool_calls: [`session_id IN (${placeholders}) OR message_uuid IN (SELECT uuid FROM main.messages WHERE ${memberMessages})`, 3],
          tool_results: [`session_id IN (${placeholders}) OR message_uuid IN (SELECT uuid FROM main.messages WHERE ${memberMessages})`, 3],
          summaries: [`session_id IN (${placeholders})`, 1],
          subagents: [`session_id IN (${placeholders}) OR agent_id IN (${placeholders})`, 2],
          workflows: [`session_id IN (${placeholders})`, 1],
          workflow_agents: [`session_id IN (${placeholders})`, 1],
          usf_sessions: [`session_id IN (${placeholders})`, 1],
          usf_turns: [`session_id IN (${placeholders})`, 1],
        };
        const [predicate, copies] = predicates[table];
        const bindings = Array.from({ length: copies }, () => batch).flat();
        let lastRowid: number | undefined;
        for (;;) {
          const rows = source.prepare(`SELECT rowid AS obelisk_rowid, ${selection} FROM main.${table} WHERE (${predicate})${lastRowid === undefined ? '' : ' AND rowid > ?'} ORDER BY rowid LIMIT ${ROW_BATCH}`)
            .all(...bindings, ...(lastRowid === undefined ? [] : [lastRowid]));
          for (const row of rows) insert.run(row.obelisk_rowid, ...names.map(name => row[name]));
          if (rows.length < ROW_BATCH) break;
          lastRowid = Number(rows[rows.length - 1]!.obelisk_rowid);
        }
      }
    }

    // ADR-0024: Stage prior `turns_stored = 1` state for re-indexed local self-contained
    // sessions into read-only temp lookup tables so `persistSelfContainedUnit()` can preserve
    // archived child subagent/workflow runs whose individual files were deleted while the root
    // transcript remains on disk. Sessions already in fenced `__usf__:` retention are restored
    // directly into `main.*` by `reset()`, and unreferenced sessions never re-enter `main.*`.
    db.exec(`
      CREATE TEMP TABLE obelisk_prior_usf_sessions (
        session_id TEXT PRIMARY KEY,
        turns_stored INTEGER NOT NULL,
        turn_ids_json TEXT NOT NULL,
        tail_msg_uuid TEXT,
        tail_cwd TEXT
      )
    `);
    priorUsfStaged.push(PRIOR_USF_TABLES[0]);
    db.exec(`
      CREATE TEMP TABLE obelisk_prior_usf_turns (
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        codec TEXT NOT NULL,
        min_at TEXT,
        max_at TEXT,
        payload BLOB NOT NULL,
        PRIMARY KEY (session_id, turn_id)
      )
    `);
    priorUsfStaged.push(PRIOR_USF_TABLES[1]);
    db.exec(`
      CREATE TEMP TABLE obelisk_prior_usf_subagents (
        session_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        parent_tool_use_id TEXT,
        agent_type TEXT,
        description TEXT,
        duration_ms INTEGER,
        total_tokens INTEGER,
        PRIMARY KEY (session_id, agent_id)
      )
    `);
    priorUsfStaged.push(PRIOR_USF_TABLES[2]);
    db.exec(`
      CREATE TEMP TABLE obelisk_prior_usf_workflows (
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        parent_tool_use_id TEXT,
        PRIMARY KEY (session_id, run_id)
      )
    `);
    priorUsfStaged.push(PRIOR_USF_TABLES[3]);

    const sourceHasUsfSessions = Boolean(
      source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='usf_sessions'").get(),
    );
    const sourceHasUsfTurns = Boolean(
      source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='usf_turns'").get(),
    );
    if (sourceHasUsfSessions && sourceHasUsfTurns) {
      const fencedUsfIds = new Set(
        retained.filter((s) => s.unitKey.startsWith('__usf__:')).map((s) => s.sessionId),
      );
      const usfSesCols = new Set(
        source.prepare('PRAGMA main.table_info(usf_sessions)').all().map((c) => String(c.name)),
      );
      if (usfSesCols.has('session_id') && usfSesCols.has('turns_stored') && usfSesCols.has('turn_ids_json')) {
        const tailMsgExpr = usfSesCols.has('tail_msg_uuid') ? 'tail_msg_uuid' : 'NULL AS tail_msg_uuid';
        const tailCwdExpr = usfSesCols.has('tail_cwd') ? 'tail_cwd' : 'NULL AS tail_cwd';
        const insSession = db.prepare(
          'INSERT OR IGNORE INTO temp.obelisk_prior_usf_sessions (session_id, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd) VALUES (?, ?, ?, ?, ?)',
        );
        const stagedPriorSessionIds: string[] = [];
        let lastRowid: number | undefined;
        for (;;) {
          const rows = source
            .prepare(
              `SELECT rowid AS obelisk_rowid, session_id, turns_stored, turn_ids_json, ${tailMsgExpr}, ${tailCwdExpr}
               FROM main.usf_sessions
               WHERE turns_stored = 1${lastRowid === undefined ? '' : ' AND rowid > ?'}
               ORDER BY rowid LIMIT ${ROW_BATCH}`,
            )
            .all(...(lastRowid === undefined ? [] : [lastRowid]));
          for (const row of rows) {
            const sid = String(row.session_id);
            if (fencedUsfIds.has(sid)) continue;
            insSession.run(sid, Number(row.turns_stored), String(row.turn_ids_json), row.tail_msg_uuid ?? null, row.tail_cwd ?? null);
            stagedPriorSessionIds.push(sid);
          }
          if (rows.length < ROW_BATCH) break;
          lastRowid = Number(rows[rows.length - 1]!.obelisk_rowid);
        }

        if (stagedPriorSessionIds.length > 0) {
          const insTurn = db.prepare(
            'INSERT OR IGNORE INTO temp.obelisk_prior_usf_turns (session_id, turn_id, codec, min_at, max_at, payload) VALUES (?, ?, ?, ?, ?, ?)',
          );
          const sourceHasSubagents = Boolean(
            source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='subagents'").get(),
          );
          const subCols = sourceHasSubagents
            ? new Set(source.prepare('PRAGMA main.table_info(subagents)').all().map((c) => String(c.name)))
            : new Set<string>();
          const canCopySubs = subCols.has('session_id') && subCols.has('agent_id');
          const subSel = [
            'session_id',
            'agent_id',
            subCols.has('parent_tool_use_id') ? 'parent_tool_use_id' : 'NULL AS parent_tool_use_id',
            subCols.has('agent_type') ? 'agent_type' : 'NULL AS agent_type',
            subCols.has('description') ? 'description' : 'NULL AS description',
            subCols.has('duration_ms') ? 'duration_ms' : 'NULL AS duration_ms',
            subCols.has('total_tokens') ? 'total_tokens' : 'NULL AS total_tokens',
          ].join(',');
          const insSub = db.prepare(
            'INSERT OR IGNORE INTO temp.obelisk_prior_usf_subagents (session_id, agent_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)',
          );

          const sourceHasWorkflows = Boolean(
            source.prepare("SELECT name FROM main.sqlite_master WHERE type='table' AND name='workflows'").get(),
          );
          const wfCols = sourceHasWorkflows
            ? new Set(source.prepare('PRAGMA main.table_info(workflows)').all().map((c) => String(c.name)))
            : new Set<string>();
          const canCopyWfs = wfCols.has('session_id') && wfCols.has('run_id');
          const wfParentExpr = wfCols.has('parent_tool_use_id') ? 'parent_tool_use_id' : 'NULL AS parent_tool_use_id';
          const insWf = db.prepare(
            'INSERT OR IGNORE INTO temp.obelisk_prior_usf_workflows (session_id, run_id, parent_tool_use_id) VALUES (?, ?, ?)',
          );

          for (let offset = 0; offset < stagedPriorSessionIds.length; offset += COPY_BATCH) {
            const batch = stagedPriorSessionIds.slice(offset, offset + COPY_BATCH);
            const placeholders = batch.map(() => '?').join(',');

            let lastTurnRowid: number | undefined;
            for (;;) {
              const turnRows = source
                .prepare(
                  `SELECT rowid AS obelisk_rowid, session_id, turn_id, codec, min_at, max_at, payload
                   FROM main.usf_turns
                   WHERE session_id IN (${placeholders})${lastTurnRowid === undefined ? '' : ' AND rowid > ?'}
                   ORDER BY rowid LIMIT ${ROW_BATCH}`,
                )
                .all(...batch, ...(lastTurnRowid === undefined ? [] : [lastTurnRowid]));
              for (const r of turnRows) {
                insTurn.run(r.session_id, r.turn_id, r.codec, r.min_at ?? null, r.max_at ?? null, r.payload);
              }
              if (turnRows.length < ROW_BATCH) break;
              lastTurnRowid = Number(turnRows[turnRows.length - 1]!.obelisk_rowid);
            }

            if (canCopySubs) {
              let lastSubRowid: number | undefined;
              for (;;) {
                const subRows = source
                  .prepare(
                    `SELECT rowid AS obelisk_rowid, ${subSel}
                     FROM main.subagents
                     WHERE session_id IN (${placeholders})${lastSubRowid === undefined ? '' : ' AND rowid > ?'}
                     ORDER BY rowid LIMIT ${ROW_BATCH}`,
                  )
                  .all(...batch, ...(lastSubRowid === undefined ? [] : [lastSubRowid]));
                for (const r of subRows) {
                  insSub.run(
                    r.session_id,
                    r.agent_id,
                    r.parent_tool_use_id ?? null,
                    r.agent_type ?? null,
                    r.description ?? null,
                    r.duration_ms ?? null,
                    r.total_tokens ?? null,
                  );
                }
                if (subRows.length < ROW_BATCH) break;
                lastSubRowid = Number(subRows[subRows.length - 1]!.obelisk_rowid);
              }
            }

            if (canCopyWfs) {
              let lastWfRowid: number | undefined;
              for (;;) {
                const wfRows = source
                  .prepare(
                    `SELECT rowid AS obelisk_rowid, session_id, run_id, ${wfParentExpr}
                     FROM main.workflows
                     WHERE session_id IN (${placeholders})${lastWfRowid === undefined ? '' : ' AND rowid > ?'}
                     ORDER BY rowid LIMIT ${ROW_BATCH}`,
                  )
                  .all(...batch, ...(lastWfRowid === undefined ? [] : [lastWfRowid]));
                for (const r of wfRows) {
                  insWf.run(r.session_id, r.run_id, r.parent_tool_use_id ?? null);
                }
                if (wfRows.length < ROW_BATCH) break;
                lastWfRowid = Number(wfRows[wfRows.length - 1]!.obelisk_rowid);
              }
            }
          }
        }
      }
    }
  } catch (error) {
    clean();
    throw error;
  }
  return {
    reset() {
      db.prepare('DELETE FROM index_state').run();
      for (const table of TABLES) db.prepare(`DELETE FROM ${table}`).run();
      for (const table of TABLES) {
        const columns = db.prepare(`PRAGMA main.table_info(${table})`).all().map(column => column.name).join(',');
        db.exec(`INSERT INTO main.${table} (rowid,${columns}) SELECT obelisk_rowid,${columns} FROM temp.obelisk_retained_${table}`);
      }
      const restore = db.prepare('INSERT OR REPLACE INTO index_state (jsonl_path,mtime,lines_processed,cursor,replay_required) VALUES (?,?,?,?,1)');
      for (const session of retained) {
        const state = session.checkpoint;
        if (state !== undefined) restore.run(session.unitKey, state.mtime, state.linesProcessed, state.cursor);
      }
      if (pendingOriginEntries.length > 0) {
        const restorePending = db.prepare(
          'INSERT OR REPLACE INTO index_state (jsonl_path,mtime,lines_processed,cursor,replay_required) VALUES (?,0,0,?,0)',
        );
        for (const [key, cursor] of pendingOriginEntries) {
          restorePending.run(key, cursor);
        }
      }
    },
    close: clean,
  };
}
