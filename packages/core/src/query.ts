// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Query and attune sandbox helpers for the Core package.
import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { constants as sqliteConstants } from 'node:sqlite';
import { storedRawCursor, storedSessionCursor } from './provider-indexing.ts';
import { createBuiltinProviderRegistry } from './providers/builtins.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type { SqliteDb, SqliteRow, SqliteStatement } from './sqlite-types.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { PUBLIC_TABLES, QUERY_CONTRACT } from './query-contract.ts';
import {
  getSessionStorageMode,
  readSelfContainedMessageText,
  readSelfContainedRawPayload,
  type SessionStorageMode,
} from './persist-usf.ts';
import { readMemoryMarkdownContent, resolveDbDataDir } from './cas-blobs.ts';

export { getSessionStorageMode, readSelfContainedMessageText, type SessionStorageMode };

type DbRow = SqliteRow;

// SQLite extended result code for a primary-key uniqueness violation.
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;

interface QueryOptions extends Record<string, any> {
  limit?: number;
  sessionId?: string;
  sessions?: string[];
  project?: string;
  projectPath?: string;
  after?: string;
  before?: string;
  cwd?: string;
  branch?: string;
  source?: string;
  includeMeta?: boolean;
  includeInactive?: boolean;
  includeContent?: boolean;
  fallback?: 'or';
  query?: string;
  projectLimit?: number;
  memoryLimit?: number;
  contextLimit?: number;
  snippetTokens?: number;
}

interface MessageQueryOptions {
  uuid?: string;
  around?: string;
  sessionId?: string;
  relation?: 'timeline' | 'parents';
  beforeCount?: number;
  afterCount?: number;
  after?: string;
  before?: string;
  limit?: number;
  cursor?: { timestamp: string | null; uuid: string };
  agentId?: string | null;
  contentTypes?: string[];
  includeMeta?: boolean;
  includeInactive?: boolean;
  includeSession?: boolean;
}

interface ColumnAliases {
  sessionId: string;
  project: string;
  timestamp: string;
  /** Optional per-direction overrides for range-typed rows (activity intervals). */
  timestampAfter?: string;
  timestampBefore?: string;
  branch: string;
  source?: string;
}

interface RememberInput {
  path: string;
  session_id?: string;
  message_start?: string;
  message_end?: string;
  summary: string;
  project?: string;
  anchors?: unknown;
}

interface ForgetInput {
  id: string;
  reason: string;
}

function normalizeOpts(optsOrScalar: QueryOptions | string | number | null | undefined, scalarKey = 'sessionId'): QueryOptions {
  if (optsOrScalar == null) return {};
  if (typeof optsOrScalar === 'string') return { [scalarKey]: optsOrScalar };
  if (typeof optsOrScalar === 'number') return { limit: optsOrScalar };
  return optsOrScalar;
}

// A CLI query runs in a VM with separate intrinsic prototypes.
const intrinsicOptionPrototypeNames = new Map([
  Object.prototype,
  Function.prototype,
  Object.getPrototypeOf(function* () {}),
  Object.getPrototypeOf(async function* () {}),
].map(prototype => [
  Function.prototype.toString.call(prototype.constructor),
  new Set(Object.getOwnPropertyNames(prototype)),
]));
const callableMetadataNames = new Set(['name', 'length', 'prototype', 'arguments', 'caller']);

function* queryOptionNames(opts: object | null): Iterable<string> {
  if (opts === null || (typeof opts !== 'object' && typeof opts !== 'function')) {
    yield* Object.keys(opts ?? {});
    return;
  }

  const visited = new Set<object>();
  for (let owner: object | null = opts; owner !== null;) {
    if (visited.has(owner)) throw new TypeError('Query options have a cyclic prototype chain');
    visited.add(owner);
    const parent: object | null = Object.getPrototypeOf(owner);
    const constructor = Object.getOwnPropertyDescriptor(owner, 'constructor')?.value;
    const isConstructorPrototype = owner !== opts && typeof constructor === 'function'
      && Object.getOwnPropertyDescriptor(constructor, 'prototype')?.value === owner;
    const intrinsicNames = isConstructorPrototype
      ? intrinsicOptionPrototypeNames.get(Function.prototype.toString.call(constructor))
      : undefined;
    for (const name of Object.getOwnPropertyNames(owner)) {
      if (isConstructorPrototype && name === 'constructor') continue;
      const isMetadata = intrinsicNames?.has(name) || (typeof owner === 'function' && callableMetadataNames.has(name));
      if (isMetadata && !Object.prototype.propertyIsEnumerable.call(owner, name)) continue;
      yield name;
    }
    owner = parent;
  }
}

function assertSupportedOptions(helper: keyof typeof QUERY_CONTRACT, keys: Iterable<string>): void {
  const allowed: readonly string[] = QUERY_CONTRACT[helper].options;
  const supported = allowed.length ? ` (supported: ${allowed.join(', ')})` : ' (takes no options)';
  for (const key of keys) {
    if (!allowed.includes(key)) throw new TypeError(`${helper}() does not support option ${key}${supported}; see help('${helper}') for supported options`);
  }
}

function assertHelperOptions(helper: keyof typeof QUERY_CONTRACT, opts: object | null): void {
  if (Array.isArray(opts)) {
    const allowed: readonly string[] = QUERY_CONTRACT[helper].options;
    const supported = allowed.length ? ` (supported: ${allowed.join(', ')})` : '';
    throw new TypeError(`${helper}() does not support array options${supported}; see help('${helper}') for supported options`);
  }
  assertSupportedOptions(helper, queryOptionNames(opts));
}

function assertNonNegativeLimit(value: number, label: string): void {
  if (value < 0) throw new RangeError(`${label} must be non-negative (got ${value})`);
}

function rethrowArgumentError(error: unknown, name: string, nullOptions: boolean, missingArgument: boolean): never {
  const knownNull = nullOptions && error instanceof TypeError && /^Cannot (?:read|destructure)/.test(error.message);
  const knownMissing = missingArgument && error instanceof Error && /cannot be bound to SQLite parameter 1/i.test(error.message);
  if ((knownNull || knownMissing) && error instanceof Error) {
    const stack = error.stack;
    error.message += `; see help('${name}')`;
    error.stack = stack;
  }
  throw error;
}

function buildWhere(opts: QueryOptions, aliases: ColumnAliases) {
  const clauses: string[] = [];
  const params: any[] = [];
  if (opts.sessionId) { clauses.push(`${aliases.sessionId} = ?`); params.push(opts.sessionId); }
  if (opts.sessions?.length) {
    clauses.push(`${aliases.sessionId} IN (${opts.sessions.map(() => '?').join(',')})`);
    params.push(...opts.sessions);
  }
  if (opts.project) { clauses.push(`${aliases.project} LIKE ?`); params.push(opts.project); }
  if (opts.after) { clauses.push(`${aliases.timestampAfter ?? aliases.timestamp} > ?`); params.push(opts.after); }
  if (opts.before) { clauses.push(`${aliases.timestampBefore ?? aliases.timestamp} < ?`); params.push(opts.before); }
  if (opts.branch) { clauses.push(`${aliases.branch} = ?`); params.push(opts.branch); }
  if (opts.source && opts.source !== 'all' && aliases.source) {
    clauses.push(`COALESCE(${aliases.source}, 'claude') = ?`);
    params.push(opts.source);
  }
  return { where: clauses.length ? clauses.join(' AND ') : '1=1', params };
}

const BASH_EXIT_PAT = 'Exit code %';

type QueryVisibility = 'visible' | 'inactive' | 'hidden';

function normalizedVisibility(value: unknown): QueryVisibility {
  if (value === null || value === undefined || value === 'visible') return 'visible';
  if (value === 'inactive') return 'inactive';
  return 'hidden';
}

function withVisibility(row: DbRow): DbRow {
  return { ...row, visibility: normalizedVisibility(row.visibility) };
}

// Subagent total tokens (ADR-0010): a provider-stored value wins; when the
// provider did not store one (deepseek's incremental adapter cannot), derive
// it from the sidechain messages' usage as a presentation-layer null-fill.
function deriveSubagentTokens(db: SqliteDb, agentId: unknown, parentSessionId?: unknown): number | null {
  // Null only means "no usage-bearing messages"; a legitimate 0 stays 0.
  const crossSession =
    typeof parentSessionId === 'string' && parentSessionId.length > 0 && agentId !== parentSessionId;
  const row = crossSession
    ? db
        .prepare(
          'SELECT SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS t, COUNT(*) AS n FROM messages WHERE (agent_id = ? OR (session_id = ? AND agent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.agent_id = ?))) AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)',
        )
        .get(agentId, agentId, agentId)
    : db
        .prepare(
          'SELECT SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)) AS t, COUNT(*) AS n FROM messages WHERE agent_id = ? AND (input_tokens IS NOT NULL OR output_tokens IS NOT NULL)',
        )
        .get(agentId);
  return row && typeof row.n === 'number' && row.n > 0 && typeof row.t === 'number' ? row.t : null;
}

function isQueryableMessage(
  row: DbRow | undefined,
  includeInactive = false,
): row is DbRow {
  if (row === undefined) return false;
  const visibility = normalizedVisibility(row.visibility);
  return visibility === 'visible' || (includeInactive && visibility === 'inactive');
}

function walkParentChain(
  db: SqliteDb,
  start: DbRow,
  { includeInactive = false, includeStart = false } = {},
): DbRow[] {
  const findMessage = db.prepare('SELECT * FROM messages WHERE uuid=?');
  const chain: DbRow[] = [];
  const visited = new Set<string>();
  let current: DbRow | undefined = start;
  let isStart = true;

  while (current) {
    const currentUuid = String(current.uuid);
    if (visited.has(currentUuid)) break;
    visited.add(currentUuid);
    if ((!isStart || includeStart) && isQueryableMessage(current, includeInactive)) {
      chain.push(withVisibility(current));
    }
    isStart = false;

    if (!current.parent_uuid) break;
    const parentUuid = String(current.parent_uuid);
    if (visited.has(parentUuid)) break;
    current = findMessage.get(parentUuid);
  }
  return chain.reverse();
}

function visibilitySql(alias: string, includeInactive = false): string {
  const column = `${alias}.visibility`;
  return includeInactive
    ? `COALESCE(${column},'visible') IN ('visible','inactive')`
    : `COALESCE(${column},'visible')='visible'`;
}

// #107: the read-only contract follows the statement's actual database
// effects instead of scanning the SQL text for mutation keywords (which
// false-positive on literals, comments, and quoted identifiers).
const READ_ONLY_SQL_MESSAGE = 'sql() only supports read-only SELECT/WITH queries';
const MULTI_STATEMENT_SQL_MESSAGE =
  'sql() accepts exactly one SQL statement per call; split multiple statements into separate sql() calls';

// The lexical prefix check stays: it is the cheap, stable entry contract and
// it keeps statement-level PRAGMA (allowed by the authorizer for pragma
// table-valued functions) out of the sandbox.
function assertReadOnlySqlPrefix(text: string): void {
  if (!/^\s*(SELECT|WITH)\b/i.test(text)) {
    throw new Error(READ_ONLY_SQL_MESSAGE);
  }
}

// Write and schema-mutation action codes from SQLite's authorizer API
// (sqlite3_set_authorizer). Everything not listed — SELECT, READ, FUNCTION,
// TRANSACTION, PRAGMA, RECURSIVE, and any future read action — is allowed by
// default: a denylist cannot false-positive on read syntax the way the old
// keyword scan did, and the read-only connection opened by openReadDb()
// remains the final mutation boundary for anything missed here. DENY is the
// only correct rejection code: SQLITE_IGNORE on SQLITE_READ would silently
// null out columns instead of failing.
const DENIED_SQLITE_ACTIONS: ReadonlySet<number> = new Set([
  sqliteConstants.SQLITE_INSERT,
  sqliteConstants.SQLITE_UPDATE,
  sqliteConstants.SQLITE_DELETE,
  sqliteConstants.SQLITE_CREATE_INDEX,
  sqliteConstants.SQLITE_CREATE_TABLE,
  sqliteConstants.SQLITE_CREATE_TEMP_INDEX,
  sqliteConstants.SQLITE_CREATE_TEMP_TABLE,
  sqliteConstants.SQLITE_CREATE_TEMP_TRIGGER,
  sqliteConstants.SQLITE_CREATE_TEMP_VIEW,
  sqliteConstants.SQLITE_CREATE_TRIGGER,
  sqliteConstants.SQLITE_CREATE_VIEW,
  sqliteConstants.SQLITE_CREATE_VTABLE,
  sqliteConstants.SQLITE_DROP_INDEX,
  sqliteConstants.SQLITE_DROP_TABLE,
  sqliteConstants.SQLITE_DROP_TEMP_INDEX,
  sqliteConstants.SQLITE_DROP_TEMP_TABLE,
  sqliteConstants.SQLITE_DROP_TEMP_TRIGGER,
  sqliteConstants.SQLITE_DROP_TEMP_VIEW,
  sqliteConstants.SQLITE_DROP_TRIGGER,
  sqliteConstants.SQLITE_DROP_VIEW,
  sqliteConstants.SQLITE_DROP_VTABLE,
  sqliteConstants.SQLITE_ALTER_TABLE,
  sqliteConstants.SQLITE_REINDEX,
  sqliteConstants.SQLITE_ANALYZE,
  sqliteConstants.SQLITE_ATTACH,
  sqliteConstants.SQLITE_DETACH,
  sqliteConstants.SQLITE_SAVEPOINT,
]);

// Prepare-time semantic classification. node:sqlite exposes the authorizer
// (setAuthorizer, Node 24.10+); on older supported runtimes and on drivers
// without it, classification degrades to the read-only connection, which
// still fails every write at execute time — the boundary never fails open.
// better-sqlite3 has no authorizer either; there statement classification
// happens through the statement's readonly flag in assertReadOnlyStatement.
function installWriteDenylist(db: SqliteDb): void {
  if (typeof db.setAuthorizer !== 'function') return;
  db.setAuthorizer((action) =>
    DENIED_SQLITE_ACTIONS.has(action) ? sqliteConstants.SQLITE_DENY : sqliteConstants.SQLITE_OK);
}

// better-sqlite3 path: no authorizer, but prepare() already rejected
// multi-statement input and the readonly flag classifies write effects.
function assertReadOnlyStatement(stmt: SqliteStatement): void {
  if (stmt.readonly === false) throw new Error(READ_ONLY_SQL_MESSAGE);
}

// A tail is inert only when it is whitespace and comments — no quotes to
// track, because anything else is a second statement SQLite never compiled
// (node:sqlite prepare compiles the first statement and silently ignores the
// rest, so this check is what makes multi-statement input fail clearly).
function isBlankOrCommentTail(text: string): boolean {
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') { i += 1; continue; }
    if (ch === '-' && text[i + 1] === '-') {
      const end = text.indexOf('\n', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return false;
      i = end + 2;
      continue;
    }
    return false;
  }
  return true;
}

function assertSingleStatement(sqlText: string, stmt: SqliteStatement): void {
  if (typeof stmt.sourceSQL !== 'string') return;
  if (!isBlankOrCommentTail(sqlText.slice(stmt.sourceSQL.length))) {
    throw new Error(MULTI_STATEMENT_SQL_MESSAGE);
  }
}

function prepareReadOnlyStatement(db: SqliteDb, sqlText: string): SqliteStatement {
  let stmt: SqliteStatement;
  try {
    stmt = db.prepare(sqlText);
  } catch (error) {
    // node:sqlite reports an authorizer denial as SQLITE_AUTH ("not
    // authorized"); surface the sandbox contract instead of the raw code.
    if (error instanceof Error && /not authorized/i.test(error.message)) {
      throw new Error(READ_ONLY_SQL_MESSAGE, { cause: error });
    }
    throw error;
  }
  assertReadOnlyStatement(stmt);
  assertSingleStatement(sqlText, stmt);
  return stmt;
}

const CJK_TEXT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_SEGMENT_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)|([^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)/gu;
const MAX_SEARCH_TERMS = 12;

function assertEnglishMemoryText(value: unknown, label: string): void {
  const text = String(value || '');
  if (!text.trim()) return;
  if (CJK_TEXT_RE.test(text)) {
    const requirement = label.includes('query') ? 'must use English terms' : 'must be written in English';
    throw new Error(`${label} ${requirement}; translate user-language terms before using the memory layer`);
  }
}

function buildSafeFtsQuery(text: unknown, separator = ' '): string {
  const tokens = String(text || '').match(/[\p{Letter}\p{Number}]+/gu) || [];
  return tokens
    .slice(0, MAX_SEARCH_TERMS)
    .map(token => `"${token}"`)
    .join(separator);
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&');
}

function extractCjkSearchTerms(text: string): { cjkTerms: string[]; nonCjkTerms: string[] } {
  const cjkTerms: string[] = [];
  const nonCjkTerms: string[] = [];
  const seenCjk = new Set<string>();
  const seenNonCjk = new Set<string>();
  let total = 0;

  for (const match of text.matchAll(CJK_SEGMENT_RE)) {
    if (total >= MAX_SEARCH_TERMS) break;
    if (match[1]) {
      const term = match[1];
      if (!seenCjk.has(term)) {
        seenCjk.add(term);
        cjkTerms.push(term);
        total++;
      }
      continue;
    }
    const nonCjkTokens = match[2]?.match(/[\p{Letter}\p{Number}]+/gu) || [];
    for (const token of nonCjkTokens) {
      if (total >= MAX_SEARCH_TERMS) break;
      const key = token.toLowerCase();
      if (!seenNonCjk.has(key)) {
        seenNonCjk.add(key);
        nonCjkTerms.push(token);
        total++;
      }
    }
  }
  return { cjkTerms, nonCjkTerms };
}

function buildSubstringSnippet(fullText: unknown, terms: readonly string[], snippetTokens: number): unknown {
  if (typeof fullText !== 'string') return fullText;
  const lower = fullText.toLowerCase();
  let matchIdx = -1;
  let matchLen = 0;
  for (const term of terms) {
    if (!term) continue;
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
      matchLen = term.length;
    }
  }
  const budget = Math.max(matchLen || 1, snippetTokens * 12);
  if (fullText.length <= budget) return fullText;

  let start = 0;
  let end = budget;
  if (matchIdx !== -1) {
    const context = Math.max(0, Math.floor((budget - matchLen) / 2));
    start = Math.max(0, matchIdx - context);
    end = Math.min(fullText.length, start + Math.max(budget, matchLen));
    if (end - start < budget) start = Math.max(0, end - budget);
  }
  // Never bisect UTF-16 surrogate pairs (e.g. CJK Extension B or emoji).
  if (start > 0) {
    const code = fullText.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start--;
  }
  if (end < fullText.length && end > 0) {
    const code = fullText.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end++;
  }
  return `${start > 0 ? '…' : ''}${fullText.slice(start, end)}${end < fullText.length ? '…' : ''}`;
}

function isSameOrChildPath(candidateCwd: string, projectPath: string): boolean {
  if (candidateCwd === projectPath) return true;
  const trimmedProj = projectPath.replace(/[\\/]+$/, '');
  if (!trimmedProj) return false;
  if (candidateCwd === trimmedProj) return true;
  return (
    candidateCwd.startsWith(`${trimmedProj}/`)
    || candidateCwd.startsWith(`${trimmedProj}\\`)
    || candidateCwd.startsWith(`${projectPath}${sep}`)
  );
}

const SQL_CLAUSE_KEYWORDS = new Set([
  'on', 'where', 'left', 'right', 'inner', 'outer', 'full', 'cross', 'natural',
  'join', 'using', 'group', 'order', 'limit', 'offset', 'union', 'except',
  'intersect', 'having', 'select', 'set', 'values', 'and', 'or', 'as',
]);

function stripSqlLiteralsAndComments(sqlText: string): string {
  return sqlText
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:''|[^'])*'/g, "''");
}

function extractReferencedPublicTables(
  sqlText: string,
  availableTables: readonly string[],
): { tables: string[]; aliasToTable: Map<string, string> } {
  const availableSet = new Set(availableTables);
  const cleaned = stripSqlLiteralsAndComments(sqlText);
  const tables: string[] = [];
  const seen = new Set<string>();
  const aliasToTable = new Map<string, string>();
  const re = /\b(?:FROM|JOIN)\s+["`[]?([A-Za-z_]\w*)["`\]]?(?:\s+(?:AS\s+)?["`[]?([A-Za-z_]\w*)["`\]]?)?/gi;
  for (const match of cleaned.matchAll(re)) {
    const rawTable = match[1];
    if (!availableSet.has(rawTable)) continue;
    if (!seen.has(rawTable)) {
      seen.add(rawTable);
      tables.push(rawTable);
    }
    aliasToTable.set(rawTable.toLowerCase(), rawTable);
    const maybeAlias = match[2];
    if (maybeAlias && !SQL_CLAUSE_KEYWORDS.has(maybeAlias.toLowerCase())) {
      aliasToTable.set(maybeAlias.toLowerCase(), rawTable);
    }
  }
  return { tables, aliasToTable };
}

function getAvailablePublicTables(db: SqliteDb): string[] {
  const rows = db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all();
  const names = new Set(rows.map(row => row.name));
  return PUBLIC_TABLES.filter(name => names.has(name));
}

function getPublicTableColumns(db: SqliteDb, table: string): string[] {
  const cols = db.prepare('SELECT name FROM pragma_table_info(?, ?)').all(table, 'main');
  return cols.map(row => String(row.name));
}

function createQueryApi(
  db: SqliteDb,
  {
    providerRegistry = createBuiltinProviderRegistry({}, {
      openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
      openHermesStore: openHermesStoreWithNodeSqlite,
      openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
    }),
    invokingSessionId = null,
    cwd: explicitCwd,
  }: { providerRegistry?: ProviderRegistry; invokingSessionId?: string | null; cwd?: string } = {},
) {
  installWriteDenylist(db);
  const q = (sql: string, ...p: any[]) => {
    const text = String(sql || '');
    assertReadOnlySqlPrefix(text);
    try {
      return prepareReadOnlyStatement(db, text).all(...p);
    } catch (error) {
      if (error instanceof Error) {
        const stack = error.stack;
        if (/^no such table: /.test(error.message)) {
          const available = getAvailablePublicTables(db);
          const tableHint = available.length ? `; available tables: ${available.join(', ')}` : '';
          error.message += `${tableHint}; inspect help('tables') and help('table:<name>')`;
          error.stack = stack;
        } else if (/^no such column: /.test(error.message)) {
          const hints: string[] = [];
          if (!/should this be a string literal/i.test(error.message)) {
            const colRef = error.message.slice('no such column: '.length).trim();
            const available = getAvailablePublicTables(db);
            const { tables, aliasToTable } = extractReferencedPublicTables(text, available);
            const dotIndex = colRef.indexOf('.');
            const qualifier = dotIndex > 0 ? colRef.slice(0, dotIndex).toLowerCase() : null;
            const colName = (dotIndex > 0 ? colRef.slice(dotIndex + 1) : colRef).toLowerCase();
            const resolvedQualified = qualifier ? aliasToTable.get(qualifier) : undefined;
            const targetTables = resolvedQualified ? [resolvedQualified] : tables.slice(0, 3);
            for (const table of targetTables) {
              const cols = getPublicTableColumns(db, table);
              if (cols.length) hints.push(`${table} columns: ${cols.join(', ')}`);
            }
            if (colName === 'timestamp' && targetTables.some(t => t === 'tool_calls' || t === 'tool_results')) {
              hints.push('tool_calls/tool_results have no timestamp column (join messages m ON m.uuid = message_uuid)');
            }
          }
          const detail = hints.length ? `; ${hints.join('; ')}` : '';
          error.message += `${detail}; inspect help('tables') and help('table:<name>')`;
          error.stack = stack;
        } else if (/^Unknown named parameter /i.test(error.message)) {
          error.message += '; sql(statement, ...params) binds positional ? parameters as separate arguments (e.g. sql(q, a, b)), not an array or object';
          error.stack = stack;
        }
      }
      throw error;
    }
  };

  const help = (target?: string) => {
    if (target === undefined) return { helpers: Object.keys(QUERY_CONTRACT), usage: ["help('<helper>')", "help('tables')", "help('table:<name>')"] };
    if (target === 'tables') {
      return getAvailablePublicTables(db);
    }
    if (typeof target === 'string' && target.startsWith('table:')) {
      const name = target.slice(6);
      if (!PUBLIC_TABLES.includes(name) || !db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(name)) {
        throw new Error("Unknown or unavailable public table; see help('tables')");
      }
      const columns = db.prepare('SELECT name, type, "notnull", pk FROM pragma_table_info(?, ?)').all(name, 'main');
      return { name, columns };
    }
    if (typeof target === 'string' && Object.hasOwn(QUERY_CONTRACT, target)) {
      const contract = QUERY_CONTRACT[target as keyof typeof QUERY_CONTRACT];
      return { name: target, ...contract, options: [...contract.options] };
    }
    throw new Error("Unknown help target; see help() or help('tables')");
  };

  const normalizeOverviewOpts = (optsOrScalar: QueryOptions | string | number | null | undefined): QueryOptions => {
    if (optsOrScalar == null) return {};
    if (typeof optsOrScalar === 'string') return { project: optsOrScalar };
    if (typeof optsOrScalar === 'number') return { limit: optsOrScalar };
    return optsOrScalar;
  };

  const search = (text: string, opts: QueryOptions = {}) => {
    try {
    assertSupportedOptions('search', queryOptionNames(opts));
    const {
      limit = 20,
      sessionId,
      project,
      projectPath,
      after,
      before,
      cwd,
      source,
      includeMeta = false,
      includeInactive = false,
      contextLimit = 6,
      snippetTokens,
      fallback,
    } = opts;
    assertNonNegativeLimit(limit, 'search() limit');
    if (!Number.isInteger(contextLimit) || contextLimit < 0 || contextLimit > 6) {
      throw new RangeError('search() contextLimit must be an integer from 0 to 6');
    }
    if (snippetTokens !== undefined && (!Number.isInteger(snippetTokens) || snippetTokens < 1 || snippetTokens > 64)) {
      throw new RangeError('search() snippetTokens must be an integer from 1 to 64');
    }
    const sharedFilters: string[] = [];
    const filterParams: any[] = [];
    if (sessionId) { sharedFilters.push('m.session_id=?'); filterParams.push(sessionId); }
    if (project)   { sharedFilters.push('s.project LIKE ?'); filterParams.push(project); }
    if (projectPath) { sharedFilters.push('s.project_path=?'); filterParams.push(projectPath); }
    if (after)     { sharedFilters.push('m.timestamp>?');    filterParams.push(after); }
    if (before)    { sharedFilters.push('m.timestamp<?');    filterParams.push(before); }
    if (cwd)       { sharedFilters.push('m.cwd LIKE ?');     filterParams.push(cwd); }
    if (source && source !== 'all') { sharedFilters.push("COALESCE(m.source, s.source, 'claude')=?"); filterParams.push(source); }
    if (!includeMeta) sharedFilters.push('COALESCE(m.is_meta,0)=0');
    sharedFilters.push(visibilitySql('m', includeInactive));

    const ftsFilters = sessionId
      ? ['mf.session_id=?', ...sharedFilters.slice(1)]
      : sharedFilters;
    const where = `WHERE mf.text MATCH ? AND ${ftsFilters.join(' AND ')}`;
    const hitText = snippetTokens === undefined ? 'm.text' : `snippet(messages_fts, 2, '', '', '…', ${snippetTokens})`;
    const stmt = db.prepare(`
      SELECT m.uuid,m.session_id,${hitText} AS text,
             ${snippetTokens === undefined ? 'NULL' : 'length(m.text)'} AS text_length,
             m.content_type,m.is_meta,m.role,m.timestamp,m.model,m.cwd,
             COALESCE(m.visibility,'visible') AS visibility,m.source as m_source,
             s.id as s_id,s.title as s_title,s.project as s_project,s.started_at as s_started,
             s.source as s_source,
             rank
      FROM messages_fts mf JOIN messages m ON m.uuid=mf.uuid LEFT JOIN sessions s ON s.id=m.session_id
      ${where} ORDER BY rank LIMIT ?`);
    const runMatch = (matchText: string): DbRow[] => stmt.all(matchText, ...filterParams, limit);
    // Honor raw FTS5 syntax when the query is valid, but never crash on ordinary
    // input (hyphens, punctuation) that FTS5 would parse as operators: fall back
    // to safe per-token quoting, the same tokenization memories() uses.
    let rows: DbRow[];
    try {
      rows = runMatch(text);
    } catch {
      const safe = buildSafeFtsQuery(text);
      rows = safe ? runMatch(safe) : [];
    }
    const hasCjk = typeof text === 'string' && CJK_TEXT_RE.test(text);
    if (hasCjk && limit > 0) {
      const { cjkTerms, nonCjkTerms } = extractCjkSearchTerms(text);
      const allTerms = [...cjkTerms, ...nonCjkTerms];
      const applySubstringSnippet = (batch: DbRow[], snippetTerms: readonly string[]): DbRow[] => (
        snippetTokens === undefined
          ? batch
          : batch.map(row => ({ ...row, text: buildSubstringSnippet(row.text, snippetTerms, snippetTokens) }))
      );
      const runAnchoredCjk = (remaining: number, excludeUuids: string[]): DbRow[] => {
        if (remaining <= 0 || nonCjkTerms.length === 0 || cjkTerms.length === 0) return [];
        const anchorFts = nonCjkTerms.map(token => `"${token}"`).join(' ');
        const clauses = ['mf.text MATCH ?', ...ftsFilters];
        const params: any[] = [anchorFts, ...filterParams];
        for (const term of cjkTerms) {
          clauses.push("m.text LIKE ? ESCAPE '\\'");
          params.push(`%${escapeLikePattern(term)}%`);
        }
        if (excludeUuids.length > 0) {
          clauses.push(`m.uuid NOT IN (${excludeUuids.map(() => '?').join(',')})`);
          params.push(...excludeUuids);
        }
        const anchoredRows = db.prepare(`
          SELECT m.uuid,m.session_id,m.text AS text,
                 ${snippetTokens === undefined ? 'NULL' : 'length(m.text)'} AS text_length,
                 m.content_type,m.is_meta,m.role,m.timestamp,m.model,m.cwd,
                 COALESCE(m.visibility,'visible') AS visibility,m.source as m_source,
                 s.id as s_id,s.title as s_title,s.project as s_project,s.started_at as s_started,
                 s.source as s_source,
                 rank
          FROM messages_fts mf JOIN messages m ON m.uuid=mf.uuid LEFT JOIN sessions s ON s.id=m.session_id
          WHERE ${clauses.join(' AND ')} ORDER BY rank LIMIT ?
        `).all(...params, remaining);
        return applySubstringSnippet(anchoredRows, cjkTerms);
      };
      const runLikeCjk = (terms: readonly string[], mode: 'AND' | 'OR', remaining: number, excludeUuids: string[]): DbRow[] => {
        if (remaining <= 0 || terms.length === 0) return [];
        // When scoped to project/projectPath without sessionId, drive from
        // sessions so SQLite probes idx_messages_ts per matching session
        // instead of walking idx_messages_time across unrelated projects.
        const fromSql = !sessionId && (project || projectPath)
          ? 'FROM sessions s CROSS JOIN messages m ON m.session_id=s.id'
          : 'FROM messages m LEFT JOIN sessions s ON s.id=m.session_id';
        const likeExpr = terms.map(() => "m.text LIKE ? ESCAPE '\\'").join(` ${mode} `);
        const clauses = [...sharedFilters, terms.length > 1 ? `(${likeExpr})` : likeExpr];
        const params: any[] = [...filterParams, ...terms.map(term => `%${escapeLikePattern(term)}%`)];
        if (excludeUuids.length > 0) {
          clauses.push(`m.uuid NOT IN (${excludeUuids.map(() => '?').join(',')})`);
          params.push(...excludeUuids);
        }
        const likeRows = db.prepare(`
          SELECT m.uuid,m.session_id,m.text AS text,
                 ${snippetTokens === undefined ? 'NULL' : 'length(m.text)'} AS text_length,
                 m.content_type,m.is_meta,m.role,m.timestamp,m.model,m.cwd,
                 COALESCE(m.visibility,'visible') AS visibility,m.source as m_source,
                 s.id as s_id,s.title as s_title,s.project as s_project,s.started_at as s_started,
                 s.source as s_source,
                 0 AS rank
          ${fromSql}
          WHERE ${clauses.join(' AND ')} ORDER BY m.timestamp DESC LIMIT ?
        `).all(...params, remaining);
        return applySubstringSnippet(likeRows, terms);
      };

      // FTS5 unicode61 tokenizes unspaced CJK runs as single tokens, so
      // substring matches miss unless space-delimited. Keep FTS5 hits first,
      // then supplement via FTS-anchored LIKE (mixed queries) or newest-first
      // LIKE (pure CJK or unspaced CJK+ASCII runs).
      if (rows.length < limit) {
        const excludeUuids = rows.map(row => String(row.uuid));
        if (nonCjkTerms.length > 0) {
          const anchored = runAnchoredCjk(limit - rows.length, excludeUuids);
          if (anchored.length > 0) rows = [...rows, ...anchored];
          if (rows.length === 0) rows = runLikeCjk(allTerms, 'AND', limit, []);
        } else {
          const likeRows = runLikeCjk(cjkTerms, 'AND', limit - rows.length, excludeUuids);
          if (likeRows.length > 0) rows = [...rows, ...likeRows];
        }
      }
      if (rows.length === 0 && fallback === 'or' && allTerms.length > 1) {
        rows = runLikeCjk(allTerms, 'OR', limit, []);
      }
    } else if (rows.length === 0 && fallback === 'or') {
      const broad = buildSafeFtsQuery(text, ' OR ');
      rows = broad ? runMatch(broad) : [];
    }
    const metaClause = includeMeta ? '' : 'AND COALESCE(is_meta,0)=0';
    const contextWhere = `
      session_id=$sessionId AND uuid!=$messageUuid ${metaClause}
        AND ${visibilitySql('messages', includeInactive)}
    `;
    // Correctness relies on an ingest-convention invariant: every timestamp in
    // the session is canonical YYYY-MM-DDTHH:mm:ss.sssZ, so text order is
    // chronological. pi/kimi/deepseek normalize via toISOString(); claude and
    // codex pass provider strings through, which are canonical in practice.
    // Only the hit's own format is verified (below); neighbor rows are
    // trusted. Pull at most six candidates from each side via idx_messages_ts,
    // then preserve the old JULIANDAY distance ordering.
    const indexedContext = db.prepare(`
      WITH
        null_rows AS (
          SELECT rowid AS message_rowid FROM messages
          WHERE ${contextWhere} AND timestamp IS NULL
          ORDER BY rowid LIMIT 6
        ),
        before_rows AS (
          SELECT rowid AS message_rowid FROM messages
          WHERE ${contextWhere} AND timestamp<=$timestamp
          ORDER BY timestamp DESC, rowid ASC LIMIT 6
        ),
        after_rows AS (
          SELECT rowid AS message_rowid FROM messages
          WHERE ${contextWhere} AND timestamp>$timestamp
          ORDER BY timestamp ASC, rowid ASC LIMIT 6
        ),
        candidates AS (
          SELECT * FROM null_rows UNION ALL SELECT * FROM before_rows
          UNION ALL SELECT * FROM after_rows
        )
      SELECT uuid,text,content_type,is_meta,role,timestamp,model,
             COALESCE(visibility,'visible') AS visibility,
             COALESCE(source, 'claude') AS source
      FROM candidates JOIN messages ON messages.rowid=candidates.message_rowid
      ORDER BY ABS(JULIANDAY(timestamp)-JULIANDAY($timestamp)), message_rowid
      LIMIT 6
    `);
    // Null or non-canonical hits have no safe lexical ordering; retain the
    // original scan instead of forcing them through the indexed path. A null
    // hit makes every distance NULL, so rowid decides, as in the indexed path:
    // without it the six rows kept depend on the plan SQLite happens to pick.
    const scanContext = db.prepare(`
      SELECT uuid,text,content_type,is_meta,role,timestamp,model,
             COALESCE(visibility,'visible') AS visibility,
             COALESCE(source, 'claude') AS source
      FROM messages
      WHERE ${contextWhere}
      ORDER BY ABS(JULIANDAY(timestamp)-JULIANDAY($timestamp)), rowid
      LIMIT 6
    `);
    return rows.map((r: DbRow) => {
      const contextParams = {
        $sessionId: r.session_id,
        $messageUuid: r.uuid,
        $timestamp: r.timestamp,
      };
      const indexedTimestamp = typeof r.timestamp === 'string'
        && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(r.timestamp);
      const ctx = contextLimit === 0 ? [] : (indexedTimestamp ? indexedContext : scanContext)
        .all(contextParams)
        .slice(0, contextLimit)
        .map(withVisibility)
        .sort((a: DbRow, b: DbRow) => {
          if (a.timestamp === b.timestamp) return 0;
          if (a.timestamp == null) return -1;
          if (b.timestamp == null) return 1;
          return a.timestamp < b.timestamp ? -1 : 1;
        });
      const sourceValue = r.m_source || r.s_source || 'claude';
      const session: DbRow = { id: r.s_id, title: r.s_title, project: r.s_project, started_at: r.s_started, source: r.s_source || sourceValue };
      // is_invoking marks the session that ran this query; it is the agent's
      // own live context, not independent historical evidence.
      if (invokingSessionId && r.s_id === invokingSessionId) session.is_invoking = true;
      return {
        message: {
          uuid: r.uuid,
          text: r.text,
          ...(snippetTokens === undefined ? {} : { textLength: r.text_length, isSnippet: true }),
          content_type: r.content_type,
          is_meta: r.is_meta || 0,
          role: r.role,
          timestamp: r.timestamp,
          model: r.model,
          cwd: r.cwd,
          visibility: normalizedVisibility(r.visibility),
          source: sourceValue,
        },
        session,
        rank: r.rank,
        context: ctx,
      };
    });
    } catch (error) {
      return rethrowArgumentError(error, 'search', opts === null, false);
    }
  };

  const messages = (input: MessageQueryOptions | string) => {
    const opts = typeof input === 'string' ? { uuid: input } : input;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new TypeError("messages() requires uuid, around, or sessionId; see help('messages')");
    }
    assertSupportedOptions('messages', Object.keys(opts));
    const locators = ['uuid', 'around', 'sessionId'].filter(key => key in opts);
    if (locators.length !== 1) throw new TypeError("messages() requires exactly one of uuid, around, or sessionId; see help('messages')");
    const mode = locators[0];
    const locator = opts[mode as 'uuid' | 'around' | 'sessionId'];
    if (typeof locator !== 'string' || !locator.trim()) throw new TypeError(`messages() ${mode} must be a non-empty string`);
    for (const key of ['includeMeta', 'includeInactive', 'includeSession'] as const) {
      if (opts[key] !== undefined && typeof opts[key] !== 'boolean') throw new TypeError(`messages() ${key} must be boolean`);
    }
    const rangeKeys = ['after', 'before', 'limit', 'cursor', 'agentId'];
    const windowKeys = ['relation', 'beforeCount', 'afterCount'];
    for (const key of [...(mode !== 'sessionId' ? rangeKeys : []), ...(mode !== 'around' ? windowKeys : [])]) {
      if (key in opts) {
        const guidance = mode === 'around'
          ? `(around supports relation, beforeCount, afterCount; ${key} requires sessionId)`
          : mode === 'sessionId'
            ? `(sessionId supports after, before, limit, cursor, agentId; ${key} requires around)`
            : '(use around for windows or sessionId for pages/ranges)';
        throw new TypeError(`messages() ${key} is not supported with ${mode} ${guidance}; see help('messages')`);
      }
    }
    const boundedCount = (value: number | undefined, fallback: number, key: string) => {
      const count = value === undefined ? fallback : value;
      if (!Number.isSafeInteger(count) || count < 0 || count > 500) {
        const pageHint = key === 'limit' && typeof count === 'number' && Number.isSafeInteger(count) && count > 500
          ? ` (got ${count}); use nextCursor to paginate`
          : '';
        throw new RangeError(`messages() ${key} must be an integer from 0 to 500${pageHint}`);
      }
      return count;
    };
    const relation = opts.relation === undefined ? 'timeline' : opts.relation;
    if (relation !== 'timeline' && relation !== 'parents') throw new TypeError('messages() relation must be timeline or parents');
    const beforeCount = mode === 'around' ? boundedCount(opts.beforeCount, 3, 'beforeCount') : 0;
    const afterCount = mode === 'around' ? boundedCount(opts.afterCount, relation === 'parents' ? 0 : 3, 'afterCount') : 0;
    if (relation === 'parents' && afterCount !== 0) throw new RangeError('messages() parents relation requires afterCount: 0');
    if (beforeCount + afterCount + 1 > 500) throw new RangeError('messages() window must contain at most 500 messages including the anchor');
    const limit = mode === 'sessionId' ? boundedCount(opts.limit, 20, 'limit') : 0;
    if (opts.contentTypes !== undefined && (!Array.isArray(opts.contentTypes) || !opts.contentTypes.length
      || opts.contentTypes.some(value => typeof value !== 'string' || !value.trim()))) {
      throw new TypeError('messages() contentTypes must be a non-empty array of strings');
    }
    for (const key of ['after', 'before'] as const) {
      if (opts[key] !== undefined && (typeof opts[key] !== 'string' || !opts[key].trim())) throw new TypeError(`messages() ${key} must be a non-empty timestamp string`);
    }
    if (opts.agentId !== undefined && opts.agentId !== null && typeof opts.agentId !== 'string') throw new TypeError('messages() agentId must be a string or null');
    const cursor = opts.cursor;
    if (cursor !== undefined && (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)
      || typeof cursor.uuid !== 'string' || !cursor.uuid.trim() || (cursor.timestamp !== null && typeof cursor.timestamp !== 'string'))) {
      throw new TypeError('messages() cursor requires timestamp (string or null) and uuid');
    }
    const predicate = `${visibilitySql('m', opts.includeInactive === true)}${opts.includeMeta === true ? '' : ' AND COALESCE(m.is_meta,0)=0'}${opts.contentTypes ? ` AND m.content_type IN (${opts.contentTypes.map(() => '?').join(',')})` : ''}`;
    const filterParams = opts.contentTypes ?? [];
    const sessionFor = (id: unknown) => opts.includeSession === true
      ? db.prepare('SELECT * FROM sessions WHERE id=?').get(id) ?? null : null;
    if (mode === 'sessionId') {
      const clauses: string[] = [];
      const params: any[] = [];
      if (opts.agentId === undefined) {
        clauses.push('m.session_id=?', predicate);
        params.push(locator, ...filterParams);
      } else if (opts.agentId === null) {
        clauses.push('m.session_id=?', '(m.agent_id IS NULL OR m.agent_id = m.session_id)', predicate);
        params.push(locator, ...filterParams);
      } else {
        const isCrossChild =
          opts.agentId !== locator
            ? Boolean(
                db
                  .prepare('SELECT 1 FROM subagents WHERE agent_id = ? AND session_id = ? AND agent_id != session_id')
                  .get(opts.agentId, locator),
              )
            : Boolean(
                db
                  .prepare('SELECT 1 FROM subagents WHERE agent_id = ? AND session_id != agent_id')
                  .get(opts.agentId),
              );
        if (isCrossChild) {
          clauses.push(
            '((m.session_id = ? AND m.agent_id = ?) OR (m.session_id = ? AND (m.agent_id = ? OR (m.agent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.agent_id = ? AND m2.session_id = ?)))))',
            predicate,
          );
          params.push(locator, opts.agentId, opts.agentId, opts.agentId, opts.agentId, locator, ...filterParams);
        } else {
          clauses.push('m.session_id=?', 'm.agent_id IS ?', predicate);
          params.push(locator, opts.agentId, ...filterParams);
        }
      }
      if (opts.after !== undefined) { clauses.push('m.timestamp > ?'); params.push(opts.after); }
      if (opts.before !== undefined) { clauses.push('m.timestamp < ?'); params.push(opts.before); }
      if (cursor) {
        clauses.push("(COALESCE(m.timestamp,'') > ? OR (COALESCE(m.timestamp,'')=? AND m.uuid > ?))");
        params.push(cursor.timestamp ?? '', cursor.timestamp ?? '', cursor.uuid);
      }
      const rows = db.prepare(`SELECT m.* FROM messages m WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(m.timestamp,''),m.uuid LIMIT ?`).all(...params, limit + 1);
      const hasMore = rows.length > limit;
      const selected = rows.slice(0, limit).map(withVisibility);
      const last = selected[selected.length - 1];
      return { anchor: null, messages: selected, session: sessionFor(locator), hasMore,
        nextCursor: hasMore && last ? { timestamp: last.timestamp as string | null, uuid: last.uuid as string } : null };
    }
    // An explicit anchor is selected by visibility, independently of neighbor content/meta filters.
    const row = db.prepare(`SELECT * FROM messages WHERE uuid=? AND ${visibilitySql('messages', opts.includeInactive === true)}`).get(locator);
    if (!isQueryableMessage(row, opts.includeInactive === true)) return null;
    const anchor = withVisibility(row);
    let preceding: DbRow[] = [];
    let following: DbRow[] = [];
    let hasMore = false;
    if (mode === 'around' && relation === 'parents' && beforeCount > 0) {
      // Traverse only structure until N+1 qualifying ancestors; load body fields at the final join.
      // Hidden/inactive bridge rows are traversable, but never projected unless eligible.
      const ancestors = db.prepare(`WITH RECURSIVE path(uuid,parent_uuid,depth,n,eligible,visited,cycle) AS (
        SELECT uuid,parent_uuid,0,0,0,json_array(uuid),0 FROM messages WHERE uuid=?
        UNION ALL
        SELECT m.uuid,m.parent_uuid,p.depth+1,p.n+CASE WHEN ${predicate} THEN 1 ELSE 0 END,
          CASE WHEN ${predicate} THEN 1 ELSE 0 END,json_insert(p.visited,'$[#]',m.uuid),
          EXISTS(SELECT 1 FROM json_each(p.visited) WHERE value=m.uuid)
        FROM path p JOIN messages m ON m.uuid=p.parent_uuid
        WHERE p.n < ? AND p.depth < 10000 AND p.cycle=0
      ) SELECT m.*,p.depth AS __depth,p.cycle AS __cycle,p.n AS __n,
        EXISTS(SELECT 1 FROM messages parent WHERE parent.uuid=p.parent_uuid) AS __continues
        FROM path p LEFT JOIN messages m ON m.uuid=p.uuid AND p.eligible=1 AND p.cycle=0
        WHERE p.depth>0 AND (p.eligible=1 OR p.cycle=1 OR p.depth=10000) ORDER BY p.depth`)
        .all(locator, ...filterParams, ...filterParams, beforeCount + 1);
      if (ancestors.some(value => value.__cycle === 1)) throw new Error('messages() found a cyclic parent path');
      if (ancestors.some(value => value.__depth === 10000 && value.__continues === 1 && Number(value.__n) < beforeCount + 1)) {
        throw new Error('messages() parent traversal exceeded 10000 records');
      }
      const eligible = ancestors.filter(value => value.uuid !== null);
      hasMore = eligible.length > beforeCount;
      preceding = eligible.slice(0, beforeCount).reverse().map(value => {
        const { __depth, __cycle, __n, __continues, ...message } = value;
        return withVisibility(message);
      });
    } else if (mode === 'around' && relation === 'timeline') {
      const neighbors = (count: number, direction: 'before' | 'after') => {
        if (count === 0) return [];
        const comparison = direction === 'before' ? '<' : '>';
        const order = direction === 'before' ? 'DESC' : 'ASC';
        const rows = db.prepare(`SELECT m.* FROM messages m WHERE m.session_id=? AND m.agent_id IS ? AND ${predicate}
          AND (COALESCE(m.timestamp,'') ${comparison} ? OR (COALESCE(m.timestamp,'')=? AND m.uuid ${comparison} ?))
          ORDER BY COALESCE(m.timestamp,'') ${order},m.uuid ${order} LIMIT ?`)
          .all(row.session_id, row.agent_id, ...filterParams, row.timestamp ?? '', row.timestamp ?? '', row.uuid, count + 1);
        hasMore = hasMore || rows.length > count;
        const selected = rows.slice(0, count).map(withVisibility);
        return direction === 'before' ? selected.reverse() : selected;
      };
      preceding = neighbors(beforeCount, 'before');
      following = neighbors(afterCount, 'after');
    }
    return { anchor, messages: [...preceding, anchor, ...following], session: sessionFor(row.session_id), hasMore, nextCursor: null };
  };

  // Compatibility helpers retain their full-chain/full-session behavior.
  const context = (uuid: string, opts: QueryOptions = {}) => {
    assertHelperOptions('context', opts);
    let includeInactive: boolean;
    try {
      includeInactive = opts.includeInactive === true;
    } catch (error) {
      return rethrowArgumentError(error, 'context', opts === null, false);
    }
    const statement = db.prepare('SELECT * FROM messages WHERE uuid=?');
    let msg: DbRow | undefined;
    try {
      msg = statement.get(uuid);
    } catch (error) {
      return rethrowArgumentError(error, 'context', false, uuid === undefined);
    }

    if (!isQueryableMessage(msg, includeInactive)) return null;
    const message = withVisibility(msg);
    const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(msg.session_id);
    const chain = walkParentChain(db, msg, { includeInactive });
    const subagent = msg.agent_id
      ? db.prepare('SELECT * FROM subagents WHERE agent_id=?').get(msg.agent_id)
      : (db.prepare('SELECT * FROM subagents WHERE agent_id=? AND session_id!=?').get(msg.session_id, msg.session_id) ?? null);
    if (subagent) {
      subagent.total_tokens = subagent.total_tokens ?? deriveSubagentTokens(db, subagent.agent_id, subagent.session_id);
    }
    let workflow = null;
    if (msg.agent_id) {
      const wa = db.prepare('SELECT * FROM workflow_agents WHERE agent_id=?').get(msg.agent_id);
      if (wa) workflow = db.prepare('SELECT * FROM workflows WHERE run_id=?').get(wa.run_id);
    }
    return { message, parentChain: chain, session, subagent, workflow };
  };

  const trace = (uuid: string, opts: QueryOptions = {}) => {
    assertHelperOptions('trace', opts);
    let includeInactive: boolean;
    try {
      includeInactive = opts.includeInactive === true;
    } catch (error) {
      return rethrowArgumentError(error, 'trace', opts === null, false);
    }
    const statement = db.prepare('SELECT * FROM messages WHERE uuid=?');
    let message: DbRow | undefined;
    try {
      message = statement.get(uuid);
    } catch (error) {
      return rethrowArgumentError(error, 'trace', false, uuid === undefined);
    }

    if (!isQueryableMessage(message, includeInactive)) return [];
    return walkParentChain(db, message, { includeInactive, includeStart: true });
  };

  const thread = (sid: string, opts: QueryOptions = {}) => {
    assertSupportedOptions('thread', queryOptionNames(opts));
    const includeMeta = opts?.includeMeta === true;
    const includeInactive = opts?.includeInactive === true;
    const metaClause = includeMeta ? '' : 'AND COALESCE(is_meta,0)=0';
    const statement = db.prepare(`
      SELECT * FROM messages
      WHERE session_id=? ${metaClause}
        AND ${visibilitySql('messages', includeInactive)}
      ORDER BY timestamp
    `);
    let rows: DbRow[];
    try {
      rows = statement.all(sid);
    } catch (error) {
      return rethrowArgumentError(error, 'thread', false, sid === undefined);
    }
    return rows.map(withVisibility);
  };

  const subagents = (optsOrSid?: QueryOptions | string) => {
    const opts = normalizeOpts(optsOrSid);
    assertHelperOptions('subagents', opts);
    const { limit = 100 } = opts;
    assertNonNegativeLimit(limit, 'subagents() limit');
    const needsJoin = opts.project || opts.branch || opts.source;
    // The subagents table has no timestamp column; scope time filters by the
    // subagent's activity interval instead of comparing session IDs. `after`
    // matches agents still active past the bound (latest message), `before`
    // matches agents already started by the bound (earliest message), so
    // combined bounds select every agent active during the window.
    const subagentMsgWhere =
      'm.agent_id = sa.agent_id OR (sa.agent_id != sa.session_id AND m.session_id = sa.agent_id AND m.agent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.agent_id = sa.agent_id))';
    const firstMessageAt = `(SELECT MIN(m.timestamp) FROM messages m WHERE ${subagentMsgWhere})`;
    const lastMessageAt = `(SELECT MAX(m.timestamp) FROM messages m WHERE ${subagentMsgWhere})`;
    const { where, params } = buildWhere(opts, { sessionId: 'sa.session_id', project: 's.project', timestamp: firstMessageAt, timestampAfter: lastMessageAt, timestampBefore: firstMessageAt, branch: 's.git_branch', source: 's.source' });
    params.push(limit);
    const join = needsJoin ? 'LEFT JOIN sessions s ON s.id=sa.session_id' : '';
    const countCrossStmt = db.prepare(
      'SELECT COUNT(*) as c FROM messages WHERE agent_id = ? OR (session_id = ? AND agent_id IS NULL AND NOT EXISTS (SELECT 1 FROM messages m2 WHERE m2.agent_id = ?))',
    );
    const countInlineStmt = db.prepare('SELECT COUNT(*) as c FROM messages WHERE agent_id = ?');
    return db.prepare(`SELECT sa.* FROM subagents sa ${join} WHERE ${where} LIMIT ?`).all(...params).map((r: DbRow) => {
      const cross = typeof r.session_id === 'string' && r.session_id.length > 0 && r.agent_id !== r.session_id;
      const c = cross ? countCrossStmt.get(r.agent_id, r.agent_id, r.agent_id) : countInlineStmt.get(r.agent_id);
      return {
        ...r,
        messageCount: c?.c || 0,
        total_tokens: r.total_tokens ?? deriveSubagentTokens(db, r.agent_id, r.session_id),
      };
    });
  };

  const workflows = (optsOrSid?: QueryOptions | string) => {
    const opts = normalizeOpts(optsOrSid);
    assertHelperOptions('workflows', opts);
    const { limit = 100 } = opts;
    assertNonNegativeLimit(limit, 'workflows() limit');
    const needsJoin = opts.project || opts.branch || opts.source;
    const { where, params } = buildWhere(opts, { sessionId: 'w.session_id', project: 's.project', timestamp: 'w.timestamp', branch: 's.git_branch', source: 's.source' });
    params.push(limit);
    const join = needsJoin ? 'LEFT JOIN sessions s ON s.id=w.session_id' : '';
    return db.prepare(`SELECT w.* FROM workflows w ${join} WHERE ${where} ORDER BY w.timestamp DESC LIMIT ?`).all(...params);
  };

  const workflowTree = (runId: string) => {
    let wf: DbRow | undefined;
    try {
      wf = db.prepare('SELECT * FROM workflows WHERE run_id=?').get(runId);
    } catch (error) {
      return rethrowArgumentError(error, 'workflowTree', false, runId === undefined);
    }
    if (!wf) return null;
    let result = null;
    try { result = JSON.parse(wf.result_json); } catch { /* keep the raw result nullable */ }
    const agents = db.prepare('SELECT * FROM workflow_agents WHERE run_id=?').all(runId).map((a: DbRow) => {
      const mc = db.prepare('SELECT COUNT(*) as c FROM messages WHERE agent_id=?').get(a.agent_id);
      return { ...a, messageCount: mc?.c || 0 };
    });
    return { ...wf, result, agents };
  };

  const fileHistory = (fp: string, opts: QueryOptions = {}) => {
    try {
    assertSupportedOptions('fileHistory', queryOptionNames(opts));
    const { limit = 200, after, before, source, includeInactive = false } = opts;
    assertNonNegativeLimit(limit, 'fileHistory() limit');
    let where = `tc.file_path=? AND ${visibilitySql('m', includeInactive)}`;
    const params: any[] = [fp];
    if (after)  { where += ' AND m.timestamp > ?'; params.push(after); }
    if (before) { where += ' AND m.timestamp < ?'; params.push(before); }
    if (source && source !== 'all') { where += " AND COALESCE(s.source, 'claude') = ?"; params.push(source); }
    params.push(limit);
    const statement = db.prepare(
      `SELECT tc.*,s.title as s_title,s.project as s_project,m.timestamp as ts,
              COALESCE(m.visibility,'visible') AS visibility
       FROM tool_calls tc
       LEFT JOIN sessions s ON s.id=tc.session_id
       LEFT JOIN messages m ON m.uuid=tc.message_uuid
       WHERE ${where}
       ORDER BY m.timestamp, m.uuid, tc.rowid
       LIMIT ?`
    );
    let rows: DbRow[];
    try {
      rows = statement.all(...params);
    } catch (error) {
      return rethrowArgumentError(error, 'fileHistory', false, fp === undefined);
    }
    return rows.map((r: DbRow) => ({
      toolCall: { id: r.id, message_uuid: r.message_uuid, name: r.name, input_json: r.input_json },
      session: { id: r.session_id, title: r.s_title, project: r.s_project },
      timestamp: r.ts,
      visibility: normalizedVisibility(r.visibility),
    }));
    } catch (error) {
      return rethrowArgumentError(error, 'fileHistory', opts === null, false);
    }
  };

  const failures = (optsOrSid?: QueryOptions | string) => {
    const opts = normalizeOpts(optsOrSid);
    assertHelperOptions('failures', opts);
    const { limit = 50 } = opts;
    assertNonNegativeLimit(limit, 'failures() limit');
    const includeInactive = opts.includeInactive === true;
    const needsJoin = opts.project || opts.branch || opts.source;
    const { where, params: filterParams } = buildWhere(opts, { sessionId: 'tr.session_id', project: 's.project', timestamp: 'rm.timestamp', branch: 's.git_branch', source: 's.source' });
    const join = needsJoin ? 'LEFT JOIN sessions s ON s.id=tr.session_id' : '';
    const errorCond = [
      `(tr.is_error = 1 OR tr.content LIKE '${BASH_EXIT_PAT}')`,
      visibilitySql('rm', includeInactive),
      visibilitySql('cm', includeInactive),
    ].join(' AND ');
    const allParams = [...filterParams, limit];
    const rows = db.prepare(`
      WITH matched_failures AS (
        SELECT tr.tool_use_id,
          CASE
            WHEN COALESCE(rm.visibility,'visible') = 'inactive'
              OR COALESCE(cm.visibility,'visible') = 'inactive'
            THEN 'inactive'
            ELSE 'visible'
          END AS visibility
        FROM tool_results tr
        LEFT JOIN messages rm ON rm.uuid=tr.message_uuid
        LEFT JOIN tool_calls tc ON tc.id=tr.tool_use_id
        LEFT JOIN messages cm ON cm.uuid=tc.message_uuid
        ${join}
        WHERE ${errorCond} AND ${where}
        ORDER BY rm.timestamp DESC
        LIMIT ?
      )
      SELECT tr.*, mf.visibility
      FROM matched_failures mf
      CROSS JOIN tool_results tr ON tr.tool_use_id = mf.tool_use_id
    `).all(...allParams);
    return rows.map((r: DbRow) => {
      const tc = db.prepare('SELECT * FROM tool_calls WHERE id=?').get(r.tool_use_id);
      const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(r.session_id);
      const rmRow = db.prepare('SELECT * FROM messages WHERE uuid=?').get(r.message_uuid);
      const rm = rmRow === undefined ? undefined : withVisibility(rmRow);
      const next = rm?.timestamp ? db.prepare(`
        SELECT * FROM messages
        WHERE session_id=? AND timestamp>?
          AND ${visibilitySql('messages', includeInactive)}
        ORDER BY timestamp
        LIMIT 3
      `).all(r.session_id, rm.timestamp).map(withVisibility) : [];
      return {
        toolCall: tc,
        result: withVisibility(r),
        session,
        nextMessages: next,
        visibility: normalizedVisibility(r.visibility),
      };
    });
  };

  const querySessions = (optsOrN?: QueryOptions | number | string, defaultLimit = 50, helper: 'sessions' | 'recent' = 'sessions') => {
    const opts = normalizeOpts(optsOrN, 'sessionId');
    assertHelperOptions(helper, opts);
    const { limit = defaultLimit, sessionId, sessions: sessionIds, project, after, before, branch, source } = opts;
    assertNonNegativeLimit(limit, 'sessions() limit');
    const { where, params } = buildWhere({ project, after, before, branch, source }, { sessionId: 's.id', project: 's.project', timestamp: 's.started_at', branch: 's.git_branch', source: 's.source' });
    const refs = [...(sessionId ? [sessionId] : []), ...(sessionIds ?? [])];
    // Resolve within the requested scope, retaining exact-ID precedence globally.
    const resolvedWhere = refs.length ? `${where} AND s.id IN (
      WITH refs(id) AS (VALUES ${refs.map(() => '(?)').join(',')})
      SELECT id FROM refs UNION ALL
      SELECT hit.id FROM refs JOIN sessions hit ON hit.id IN (
        SELECT s.id FROM sessions s WHERE ${where} AND instr(s.id, refs.id) > 0
        ORDER BY s.ended_at DESC LIMIT 10)
      WHERE refs.id <> '' AND NOT EXISTS (SELECT 1 FROM sessions WHERE id = refs.id))` : where;
    if (refs.length) params.push(...refs, ...params);
    params.push(limit);
    return db.prepare(`SELECT * FROM sessions s WHERE ${resolvedWhere} ORDER BY ended_at DESC LIMIT ?`).all(...params)
      .map((row: DbRow) => invokingSessionId && row.id === invokingSessionId ? { ...row, is_invoking: true } : row);
  };

  const sessions = (optsOrN?: QueryOptions | number | string) => querySessions(optsOrN, 50);

  // Deprecated compatibility alias: shares sessions() option grammar with a 10-row default.
  const recent = (optsOrN: QueryOptions | number | string = 10) => querySessions(optsOrN, 10, 'recent');

  const summaries = (optsOrSid?: QueryOptions | string) => {
    const opts = normalizeOpts(optsOrSid);
    assertHelperOptions('summaries', opts);
    const { limit = 100 } = opts;
    assertNonNegativeLimit(limit, 'summaries() limit');
    const includeInactive = opts.includeInactive === true;
    const { where, params } = buildWhere(opts, { sessionId: 'su.session_id', project: 's.project', timestamp: 'su.timestamp', branch: 's.git_branch', source: 's.source' });
    params.push(limit);
    return db.prepare(`
      SELECT su.*, s.title as session_title, s.project
      FROM summaries su
      LEFT JOIN sessions s ON s.id=su.session_id
      WHERE ${where} AND ${visibilitySql('su', includeInactive)}
      ORDER BY su.timestamp DESC
      LIMIT ?
    `).all(...params).map(withVisibility);
  };

  const overview = (optsOrScalar?: QueryOptions | string | number) => {
    const opts = normalizeOverviewOpts(optsOrScalar);
    assertHelperOptions('overview', opts);
    const cwd = explicitCwd && explicitCwd.trim().length > 0 ? explicitCwd : process.cwd();
    const sessionLimit = opts.limit ?? 8;
    const projectLimit = opts.projectLimit ?? 20;
    const memoryLimit = opts.memoryLimit ?? 100;
    assertNonNegativeLimit(sessionLimit, 'overview() limit');
    assertNonNegativeLimit(projectLimit, 'overview() projectLimit');
    assertNonNegativeLimit(memoryLimit, 'overview() memoryLimit');

    const projectDescriptor = (row: DbRow | null, source: string, confidence: string) => row ? ({
      project: row.project,
      project_path: row.project_path || null,
      source,
      confidence,
    }) : null;

    const latestProjectByPattern = (pattern: string): DbRow | undefined => {
      const fromSessions = db.prepare(`
        SELECT project, project_path
        FROM sessions
        WHERE project LIKE ?
        ORDER BY COALESCE(ended_at, started_at) DESC
        LIMIT 1
      `).get(pattern);
      if (fromSessions) return fromSessions;
      return db.prepare(`
        SELECT project, NULL AS project_path
        FROM memories
        WHERE project LIKE ?
        ORDER BY created_at DESC
        LIMIT 1
      `).get(pattern);
    };

    const resolveCurrentProject = () => {
      if (opts.project) {
        const row = latestProjectByPattern(opts.project);
        const confidence = row ? (/[%_]/.test(opts.project) ? 'inferred' : 'exact') : 'unknown';
        return projectDescriptor(row || { project: opts.project, project_path: null }, 'opts', confidence);
      }

      const paths = db.prepare(`
        SELECT project, project_path, MAX(COALESCE(ended_at, started_at)) AS last_seen
        FROM sessions
        WHERE project IS NOT NULL AND project_path IS NOT NULL AND project_path != ''
        GROUP BY project, project_path
      `).all();
      const byProjectPath = paths
        .filter((r: DbRow) => typeof r.project_path === 'string' && isSameOrChildPath(cwd, r.project_path))
        .sort((a: DbRow, b: DbRow) => b.project_path.length - a.project_path.length || String(b.last_seen || '').localeCompare(String(a.last_seen || '')))[0];
      if (byProjectPath) return projectDescriptor(byProjectPath, 'cwd_project_path', 'exact');

      const byMessageCwd = cwd !== '' ? db.prepare(`
        SELECT s.project, s.project_path, MAX(m.timestamp) AS last_seen
        FROM messages m
        LEFT JOIN sessions s ON s.id=m.session_id
        WHERE m.cwd = ? AND m.cwd != '' AND s.project IS NOT NULL
        GROUP BY s.project, s.project_path
        ORDER BY last_seen DESC
        LIMIT 1
      `).get(cwd) : undefined;
      if (byMessageCwd) return projectDescriptor(byMessageCwd, 'cwd_messages', 'inferred');

      return null;
    };

    const projects = db.prepare(`
      WITH names AS (
        SELECT project FROM sessions WHERE project IS NOT NULL GROUP BY project
        UNION
        SELECT project FROM memories WHERE project IS NOT NULL AND deleted_at IS NULL GROUP BY project
      ),
      session_stats AS (
        SELECT project, COUNT(*) AS session_count, MAX(COALESCE(ended_at, started_at)) AS last_session_at
        FROM sessions
        WHERE project IS NOT NULL
        GROUP BY project
      ),
      memory_stats AS (
        SELECT project, COUNT(*) AS memory_count, MAX(created_at) AS last_memory_at
        FROM memories
        WHERE project IS NOT NULL AND deleted_at IS NULL
        GROUP BY project
      )
      SELECT
        n.project,
        (
          SELECT s2.project_path
          FROM sessions s2
          WHERE s2.project = n.project AND s2.project_path IS NOT NULL
          ORDER BY COALESCE(s2.ended_at, s2.started_at) DESC
          LIMIT 1
        ) AS project_path,
        COALESCE(ss.session_count, 0) AS session_count,
        COALESCE(ms.memory_count, 0) AS memory_count,
        ss.last_session_at,
        ms.last_memory_at
      FROM names n
      LEFT JOIN session_stats ss ON ss.project = n.project
      LEFT JOIN memory_stats ms ON ms.project = n.project
      ORDER BY COALESCE(ss.last_session_at, ms.last_memory_at) DESC
      LIMIT ?
    `).all(projectLimit).map((row: DbRow) => {
      const branches = db.prepare(`
        SELECT git_branch
        FROM sessions
        WHERE project = ? AND git_branch IS NOT NULL AND git_branch != ''
        GROUP BY git_branch
        ORDER BY MAX(COALESCE(ended_at, started_at)) DESC
        LIMIT 5
      `).all(row.project).map((r: DbRow) => r.git_branch);
      return { ...row, recent_branches: branches };
    });

    const currentProject = resolveCurrentProject();
    let current_project = null;
    if (currentProject?.project) {
      const sessionTotal = db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE project = ?').get(currentProject.project)?.c || 0;
      const sessionsForProject = db.prepare(`
        SELECT id, title, project, project_path, started_at, ended_at, git_branch, message_count, COALESCE(source, 'claude') AS source
        FROM sessions
        WHERE project = ?
        ORDER BY COALESCE(ended_at, started_at) DESC
        LIMIT ?
      `).all(currentProject.project, sessionLimit);
      const memoryTotal = db.prepare('SELECT COUNT(*) AS c FROM memories WHERE project = ? AND deleted_at IS NULL').get(currentProject.project)?.c || 0;
      const memoriesForProject = db.prepare(`
        SELECT id, path, anchors, summary, session_id, project, created_at
        FROM memories
        WHERE project = ? AND deleted_at IS NULL
        ORDER BY created_at DESC
        LIMIT ?
      `).all(currentProject.project, memoryLimit);
      current_project = {
        project: currentProject.project,
        project_path: currentProject.project_path,
        session_total: sessionTotal,
        sessions: sessionsForProject,
        memory_total: memoryTotal,
        memories: memoriesForProject,
      };
    }

    const totalProjects = db.prepare(`
      SELECT COUNT(*) AS c
      FROM (
        SELECT project FROM sessions WHERE project IS NOT NULL GROUP BY project
        UNION
        SELECT project FROM memories WHERE project IS NOT NULL AND deleted_at IS NULL GROUP BY project
      )
    `).get()?.c || 0;
    const totalSessions = db.prepare('SELECT COUNT(*) AS c FROM sessions').get()?.c || 0;
    const totalMemories = db.prepare('SELECT COUNT(*) AS c FROM memories WHERE deleted_at IS NULL').get()?.c || 0;
    const sources = db.prepare(`
      SELECT COALESCE(source, 'claude') AS source,
             COUNT(*) AS session_count,
             MAX(COALESCE(ended_at, started_at)) AS last_session_at
      FROM sessions
      GROUP BY COALESCE(source, 'claude')
      ORDER BY last_session_at DESC
    `).all();

    return {
      current: {
        cwd,
        project: currentProject,
        // The session that invoked this query, when the invocation nonce
        // resolved to exactly one indexed session; null when unknown.
        session_id: invokingSessionId || null,
      },
      current_project,
      projects,
      totals: {
        projects: totalProjects,
        sessions: totalSessions,
        memories: totalMemories,
        sources,
      },
    };
  };

  const raw = (
    messageUuid: string,
    opts: { offset?: number; limit?: number; includeInactive?: boolean } = {},
  ) => {
    assertHelperOptions('raw', opts);
    try {
    const { offset = 0, limit = 10000, includeInactive = false } = opts;
    assertNonNegativeLimit(limit, 'raw() limit');
    assertNonNegativeLimit(offset, 'raw() offset');
    const sliceRawResult = (fullText: string, visibility: QueryVisibility, explicitTotal?: number) => {
      const totalLength = explicitTotal ?? fullText.length;
      return {
        text: fullText.slice(offset, offset + limit),
        totalLength,
        offset,
        limit,
        hasMore: offset + limit < totalLength,
        visibility,
      };
    };
    const hasTable = (name: string): boolean =>
      Boolean(db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(name));

    const statement = db.prepare('SELECT * FROM messages WHERE uuid=?');
    let message: DbRow | undefined;
    try {
      message = statement.get(messageUuid);
    } catch (error) {
      return rethrowArgumentError(error, 'raw', false, messageUuid === undefined);
    }

    if (message !== undefined) {
      if (!isQueryableMessage(message, includeInactive)) return null;
      const vis = normalizedVisibility(message.visibility);
      const sessionId = typeof message.session_id === 'string' ? message.session_id : '';
      if (getSessionStorageMode(db, sessionId) === 'self-contained') {
        const usfHit = readSelfContainedRawPayload(
          db,
          sessionId,
          messageUuid,
          'message',
          typeof message.timestamp === 'string' ? message.timestamp : null,
        );
        return usfHit !== null ? sliceRawResult(usfHit, vis) : null;
      }

      const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(message.session_id) ?? null;
      const subagent = message.agent_id
        ? db.prepare('SELECT * FROM subagents WHERE agent_id=?').get(message.agent_id) ?? null
        : null;
      const workflowAgent = message.agent_id
        ? db.prepare('SELECT * FROM workflow_agents WHERE agent_id=?').get(message.agent_id) ?? null
        : null;
      const source = message.source || session?.source || 'claude';
      const record = providerRegistry.raw({
        source,
        messageUuid,
        session,
        agentId: message.agent_id || null,
        cursor: storedSessionCursor(db, providerRegistry, session),
        cursorForPath: path => storedRawCursor(db, path),
        subagent,
        workflowAgent,
      });
      if (record === null) return null;
      return sliceRawResult(record.text, vis, record.totalLength);
    }

    // Probe tool_calls / tool_results by tool_use_id for USF-managed sessions.
    const tc = hasTable('tool_calls')
      ? db.prepare('SELECT * FROM tool_calls WHERE id=?').get(messageUuid)
      : undefined;
    const tr = hasTable('tool_results')
      ? db.prepare('SELECT * FROM tool_results WHERE tool_use_id=?').get(messageUuid)
      : undefined;
    if (tc !== undefined || tr !== undefined) {
      const cm = tc?.message_uuid ? statement.get(tc.message_uuid) : undefined;
      const rm = tr?.message_uuid && tr.message_uuid !== tc?.message_uuid
        ? statement.get(tr.message_uuid)
        : cm;
      if (cm !== undefined && !isQueryableMessage(cm, includeInactive)) return null;
      if (rm !== undefined && !isQueryableMessage(rm, includeInactive)) return null;
      const toolVis: QueryVisibility =
        normalizedVisibility(cm?.visibility) === 'inactive'
        || normalizedVisibility(rm?.visibility) === 'inactive'
          ? 'inactive'
          : 'visible';
      const sessionId = String(tc?.session_id ?? tr?.session_id ?? cm?.session_id ?? rm?.session_id ?? '');
      if (getSessionStorageMode(db, sessionId) !== 'self-contained') return null;
      const ts = (typeof cm?.timestamp === 'string' ? cm.timestamp : null)
        ?? (typeof rm?.timestamp === 'string' ? rm.timestamp : null);
      const usfToolHit = readSelfContainedRawPayload(db, sessionId, messageUuid, 'tool', ts);
      if (usfToolHit !== null) {
        return sliceRawResult(usfToolHit, toolVis);
      }
      return null;
    }

    // Probe summaries by summary id for USF-managed sessions.
    const summary = hasTable('summaries')
      ? db.prepare('SELECT * FROM summaries WHERE id=?').get(messageUuid)
      : undefined;
    if (summary !== undefined) {
      if (!isQueryableMessage(summary, includeInactive)) return null;
      const sumVis = normalizedVisibility(summary.visibility);
      const sessionId = typeof summary.session_id === 'string' ? summary.session_id : '';
      if (getSessionStorageMode(db, sessionId) !== 'self-contained') return null;
      const ts = typeof summary.timestamp === 'string' ? summary.timestamp : null;
      const usfSumHit = readSelfContainedRawPayload(db, sessionId, messageUuid, 'summary', ts);
      if (usfSumHit !== null) {
        return sliceRawResult(usfSumHit, sumVis);
      }
      return null;
    }

    // Probe memories by memory id (e.g. mem-...) for local or server-hosted Markdown content.
    const memory = hasTable('memories')
      ? db.prepare('SELECT * FROM memories WHERE id=?').get(messageUuid)
      : undefined;
    if (memory !== undefined) {
      const isArchived = memory.deleted_at !== null && memory.deleted_at !== undefined;
      if (isArchived && !includeInactive) return null;
      const memVis: QueryVisibility = isArchived ? 'inactive' : 'visible';
      const memPath = typeof memory.path === 'string' ? memory.path : '';
      const mdText = readMemoryMarkdownContent(memPath, resolveDbDataDir(db));
      return mdText !== null ? sliceRawResult(mdText, memVis) : null;
    }

    return null;
    } catch (error) {
      return rethrowArgumentError(error, 'raw', opts === null, false);
    }
  };

  const memories = (optsOrSid?: QueryOptions | string) => {
    const opts = normalizeOpts(optsOrSid);
    assertHelperOptions('memories', opts);
    const { limit = 50, query, includeContent = false } = opts;
    if (typeof includeContent !== 'boolean') {
      throw new TypeError('memories() includeContent must be boolean');
    }
    assertNonNegativeLimit(limit, 'memories() limit');
    assertEnglishMemoryText(query, 'memories() query');
    const needsJoin = opts.branch || opts.source;
    const { where: baseWhere, params } = buildWhere(opts, {
      sessionId: 'mem.session_id',
      project: 'mem.project',
      timestamp: 'mem.created_at',
      branch: 's.git_branch',
      source: 's.source',
    });
    const where = baseWhere + ' AND mem.deleted_at IS NULL';
    const join = needsJoin ? 'LEFT JOIN sessions s ON s.id=mem.session_id' : '';
    const hasQuery = String(query || '').trim().length > 0;
    const ftsQuery = buildSafeFtsQuery(query);
    const attachContent = (rows: DbRow[]): DbRow[] => {
      if (!includeContent) return rows;
      const dataDir = resolveDbDataDir(db);
      return rows.map((row) => ({
        ...row,
        content: readMemoryMarkdownContent(typeof row.path === 'string' ? row.path : '', dataDir),
      }));
    };
    if (!hasQuery) {
      params.push(limit);
      return attachContent(
        db.prepare(`SELECT mem.* FROM memories mem ${join} WHERE ${where} ORDER BY mem.created_at DESC LIMIT ?`).all(...params),
      );
    }
    if (!ftsQuery) return [];
    params.unshift(ftsQuery);
    params.push(limit);
    return attachContent(
      db.prepare(`
        SELECT mem.*, mf.rank AS rank
        FROM memories_fts mf
        JOIN memories mem ON mem.rowid = mf.rowid
        ${join}
        WHERE memories_fts MATCH ? AND ${where}
        ORDER BY mf.rank, mem.created_at DESC
        LIMIT ?
      `).all(...params),
    );
  };

  return { help, sql: q, search, messages, context, trace, thread, subagents, workflows, workflowTree, fileHistory, failures, sessions, recent, summaries, raw, memories, overview };
}

function createAttuneApi(db: SqliteDb, runMutation: <T>(work: () => T) => T = (work) => work()) {
  const resolveMemoryPath = (memoryPath: string, sessionId?: string): string => {
    let base = null;
    if (sessionId) {
      base = db.prepare('SELECT project_path FROM sessions WHERE id=?').get(sessionId)?.project_path || null;
    }
    const resolved = isAbsolute(memoryPath)
      ? normalize(memoryPath)
      : resolve(base || process.cwd(), memoryPath);
    let stat;
    try {
      stat = statSync(resolved);
    } catch {
      throw new Error(`remember() memory file does not exist: ${resolved}`);
    }
    if (!stat.isFile()) throw new Error(`remember() memory path is not a file: ${resolved}`);
    return resolved;
  };

  const normalizeAnchors = (anchors: unknown): string | null => {
    if (anchors == null) return null;
    let parsed = anchors;
    if (typeof anchors === 'string') {
      const trimmed = anchors.trim();
      if (!trimmed) return null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error('remember() anchors must be a JSON array');
      }
    }
    if (!Array.isArray(parsed)) throw new Error('remember() anchors must be an array');
    for (const anchor of parsed) {
      if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) {
        throw new Error('remember() anchors entries must be objects');
      }
    }
    return parsed.length ? JSON.stringify(parsed) : null;
  };

  const remember = ({ path: memoryPath, session_id, message_start, message_end, summary, project, anchors }: RememberInput) => {
    if (!memoryPath || !summary) throw new Error('remember() requires path and summary');
    assertEnglishMemoryText(summary, 'remember() summary');
    const normalizedPath = resolveMemoryPath(memoryPath, session_id);
    const normalizedAnchors = normalizeAnchors(anchors);
    const proj = project || db.prepare('SELECT project FROM sessions WHERE id=?').get(session_id)?.project || null;
    const created_at = new Date().toISOString();
    // Plain INSERT, never OR REPLACE: a memory id must not silently overwrite
    // an existing memory. Collisions regenerate instead of losing data.
    let id = `mem-${randomUUID()}`;
    runMutation(() => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          db.prepare('INSERT INTO memories (id, session_id, project, message_start, message_end, path, anchors, summary, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
            id, session_id || null, proj, message_start || null, message_end || null, normalizedPath, normalizedAnchors, summary, created_at);
          return;
        } catch (error) {
          // Primary-key collision: regenerate the id and retry. Any other
          // constraint or error propagates unchanged.
          const errcode = (error as { errcode?: unknown })?.errcode;
          if (attempt < 2 && errcode === SQLITE_CONSTRAINT_PRIMARYKEY) {
            id = `mem-${randomUUID()}`;
            continue;
          }
          throw error;
        }
      }
    });
    return { id, path: normalizedPath, project: proj, anchors: normalizedAnchors, created_at };
  };

  const forget = ({ id, reason }: ForgetInput) => {
    const deletionReason = String(reason || '').trim();
    if (!id || !deletionReason) throw new Error('forget() requires id and reason');
    // Read, decide, and update in one write transaction: a concurrent forget
    // must observe the deleted state, not overwrite another forget's reason.
    return runMutation(() => {
      const row = db.prepare('SELECT id, deleted_at, deleted_reason FROM memories WHERE id=?').get(id);
      if (!row) throw new Error(`forget() memory not found: ${id}`);
      if (row.deleted_at) {
        return { id, deleted_at: row.deleted_at, deleted_reason: row.deleted_reason, already_deleted: true };
      }
      const deleted_at = new Date().toISOString();
      db.prepare('UPDATE memories SET deleted_at=?, deleted_reason=? WHERE id=?').run(deleted_at, deletionReason, id);
      return { id, deleted_at, deleted_reason: deletionReason };
    });
  };

  return { remember, forget };
}

export { createQueryApi, createAttuneApi };
export type { MessageQueryOptions };
