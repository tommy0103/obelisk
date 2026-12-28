# Obelisk -- Helper API Reference

Authoritative contract for globals inside `obelisk --query` (read-only, 30s async IIFE, `return` emits JSON) and `obelisk --attune` (memory mutations only). See `references/schema.md` for raw SQL tables/joins.

## Invocation Identity

The CLI refreshes the index before querying, so the invoking session appears in results. Nonce sources:
- `--search "text" --nonce "<literal-token>"` (literal token, never shell substitution; excluded from FTS text).
- `--query <file>` — typed path first, then strict script-content fallback (`>= 40` chars).

Resolution is newest-wins within ~15 min (collisions within ~10s or misses leave identity unknown / `current.session_id = null`). Matched sessions carry `is_invoking: true`.

## Query API Reference

### Globals & Option Rules

- Default surface (`--query`): `overview`, `sessions`, `search`, `messages`, `memories`, `summaries`, `sql`.
- Specialized: `fileHistory`, `failures`, `subagents`, `raw`.
- Compatibility: `context`, `thread`, `recent` (deprecated `sessions` alias), `trace`, `workflows`, `workflowTree`.
- Discovery: `help()`, `help('<helper>')`, `help('tables')`, `help('table:<name>')` (metadata only, no rows).
- Mutations (`--attune` only; no index refresh, no read helpers): `remember`, `forget`.
- Strict options: helpers reject unknown option keys, array options, and negative limits (`RangeError`). List helpers accept a scalar string (`sessionId`, or `project` for `overview`) or number (`limit`).

<!-- query-help-options:start -->
| Helper | Signature | Options |
| --- | --- | --- |
| `help` | `help(target?)` | — |
| `sql` | `sql(statement, ...params)` | — |
| `search` | `search(text, opts?)` | `limit`, `sessionId`, `project`, `projectPath`, `after`, `before`, `cwd`, `source`, `includeMeta`, `includeInactive`, `contextLimit`, `snippetTokens`, `fallback` |
| `messages` | `messages(optsOrUuid)` | `uuid`, `around`, `sessionId`, `relation`, `beforeCount`, `afterCount`, `after`, `before`, `limit`, `cursor`, `agentId`, `contentTypes`, `includeMeta`, `includeInactive`, `includeSession` |
| `context` | `context(uuid, opts?)` | `includeInactive` |
| `trace` | `trace(uuid, opts?)` | `includeInactive` |
| `thread` | `thread(sessionId, opts?)` | `includeMeta`, `includeInactive` |
| `subagents` | `subagents(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit` |
| `workflows` | `workflows(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit` |
| `workflowTree` | `workflowTree(runId)` | — |
| `fileHistory` | `fileHistory(filePath, opts?)` | `limit`, `after`, `before`, `source`, `includeInactive` |
| `failures` | `failures(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`, `includeInactive` |
| `sessions` | `sessions(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit` |
| `recent` | `recent(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit` |
| `summaries` | `summaries(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`, `includeInactive` |
| `raw` | `raw(uuid, opts?)` | `offset`, `limit`, `includeInactive` |
| `memories` | `memories(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`, `query`, `includeContent` |
| `overview` | `overview(optsOrProjectOrLimit?)` | `project`, `limit`, `projectLimit`, `memoryLimit` |
<!-- query-help-options:end -->

Provider IDs for `source`: `'antigravity'`, `'antigravity-cli'`, `'claude'`, `'codex'`, `'codexhost-antigravity'`, `'copilot'`, `'deepseek'`, `'devin'`, `'dsbot'`, `'hermes'`, `'kimi'`, `'kiro'`, `'minimax'`, `'omp'`, `'opencode'`, `'pi'`, `'zcode'` (omit for all).

---

## Default Helpers

#### `overview(opts?)`

Orientation map (not evidence). String → `project`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.project` | `string` | Project slug or SQL `LIKE` pattern (default: inferred from `process.cwd()`) |
| `opts.limit` | `number` | Max recent sessions in `current_project.sessions`, default 8 |
| `opts.projectLimit` | `number` | Max rows in `projects`, default 20 |
| `opts.memoryLimit` | `number` | Max rows in `current_project.memories`, default 100 |

Returns `{ current: { cwd, project: { project, project_path, source: 'opts'|'cwd_project_path'|'cwd_messages', confidence } | null, session_id: string | null }, current_project: { project, project_path, session_total, sessions, memory_total, memories } | null, projects: [{ project, project_path, session_count, memory_count, last_session_at, last_memory_at, recent_branches }], totals: { projects, sessions, memories, sources: [{ source: 'claude' | 'codex' | 'deepseek' | 'kimi' | 'kiro' | 'omp' | 'pi' | 'opencode' | 'zcode' | 'dsbot', session_count, last_session_at }] } }`.

#### `sessions(opts?)`

Sessions ordered by `ended_at` DESC. String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Canonical ID or literal native-ID fragment (expands to at most 10 newest matches) |
| `opts.sessions` | `string[]` | Union of resolved session IDs/fragments |
| `opts.project` | `string` | SQL `LIKE` over `sessions.project` |
| `opts.after` | `string` | ISO lower bound on `started_at` |
| `opts.before` | `string` | ISO upper bound on `started_at` |
| `opts.branch` | `string` | Exact `git_branch` |
| `opts.source` | `string` | Provider ID |
| `opts.limit` | `number` | Max rows, default 50 |

Returns `Array<session_row>` (`message_count` counts visible canonical messages; invoking session carries `is_invoking: true`). Only `sessions()`/`recent()` resolve native fragments (`%`/`_` are literal); all other helpers match canonical `id` exactly.

#### `search(text, opts?)`

FTS5 full-text search ordered by `rank` ASC (lower sorts earlier). Malformed FTS5 input (e.g. hyphens) falls back automatically to safe per-token quoting.

| Param | Type | Description |
| --- | --- | --- |
| `opts.limit` | `number` | Max hits, default 20 |
| `opts.sessionId` | `string` | Exact canonical session ID |
| `opts.project` | `string` | SQL `LIKE` over `sessions.project` |
| `opts.projectPath` | `string` | Exact `sessions.project_path` |
| `opts.after` | `string` | ISO lower bound on message timestamp |
| `opts.before` | `string` | ISO upper bound on message timestamp |
| `opts.cwd` | `string` | SQL `LIKE` over `messages.cwd` |
| `opts.source` | `string` | Provider ID |
| `opts.includeMeta` | `boolean` | Include `is_meta=1` rows, default false |
| `opts.includeInactive` | `boolean` | Include superseded rows, default false |
| `opts.contextLimit` | `number` | Temporal neighbors per hit (`0..6`), default 6 |
| `opts.snippetTokens` | `number` | Matched FTS excerpt budget (`1..64`); adds `isSnippet` & `textLength` on `message` |
| `opts.fallback` | `'or'` | On zero hits only, retry tokens joined by `OR` (omit for exact scopes/sentinels) |

Returns `Array<{ message: { uuid, text, content_type, is_meta, role, timestamp, model, cwd, visibility, source }, session: { id, title, project, started_at, source, is_invoking? }, rank, context }>`. `context` is same-session temporal neighbors, not parent chain. CLI `--search` exposes matching flags (`--limit`, `--project-path`, `--session-id`, `--snippet-tokens`, `--context-limit`, `--after`, `--before`, `--source`, `--nonce`, `-- <literal>`).

#### `messages(optsOrUuid)`

Bounded message retrieval (CLI 0.3.0+). Pass exactly one locator: `uuid` (or string shorthand), `around`, or `sessionId`.

| Option | Description |
| --- | --- |
| `uuid` | Exact message lookup (string shorthand = `{ uuid }`) |
| `around` | Anchor UUID for bounded window |
| `sessionId` | Session page/interval (exclusive with `uuid`/`around`) |
| `relation` | `around` only: `'timeline'` (default, same session & agent, `timestamp, uuid` ASC) or `'parents'` (`parent_uuid` ancestor tail, oldest first, requires `afterCount: 0`) |
| `beforeCount`, `afterCount` | Around only; integers `0..500` (window total ≤ 500); defaults `3/3` (`timeline`) or `3/0` (`parents`) |
| `after`, `before` | `sessionId` only; exclusive ISO timestamp bounds |
| `limit` | `sessionId` only; integer `0..500`, default 20 |
| `cursor` | `sessionId` only; `{ timestamp, uuid }` from previous `nextCursor` with same filters |
| `agentId` | `sessionId` only; string for one agent, `null` for main-agent rows, omitted for all |
| `contentTypes` | Non-empty `string[]` filter applied to neighbors/pages (never hides explicit anchor) |
| `includeMeta` | Include `is_meta=1` neighbors/pages, default false |
| `includeInactive` | Include `visibility='inactive'` rows, default false (`hidden` never returned) |
| `includeSession` | Attach `session` row, default false |

Returns `{ anchor, messages, session, hasMore, nextCursor } | null`. Missing/hidden/unopted-inactive anchors return `null`. Parent cycles or scans >10,000 rows fail explicitly.

#### `memories(opts?)`

Active registered markdown memories (`deleted_at IS NULL`). Without `query`: `created_at` DESC; with `query`: safe FTS5 rank ASC over English `summary`/`path`, then `created_at` DESC. String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.query` | `string` | English recall query (translate non-English requests) |
| `opts.sessionId` | `string` | Source session ID |
| `opts.sessions` | `string[]` | Source session IDs |
| `opts.project` | `string` | SQL `LIKE` over `memories.project` |
| `opts.after` | `string` | ISO lower bound on `created_at` |
| `opts.before` | `string` | ISO upper bound on `created_at` |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider ID via source session |
| `opts.limit` | `number` | Max rows, default 50 |
| `opts.includeContent` | `boolean` | Inline full markdown text from `path` as `content` (`null` if unavailable), default false |

Returns `Array<memory_row & { rank?: number, content?: string | null }>`. Pass `{ includeContent: true }` (or call `raw(memory.id)`) to read the full markdown body directly through Obelisk.

#### `summaries(opts?)`

Session summary rows ordered by `timestamp` DESC. String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.sessions` | `string[]` | Restrict to session IDs |
| `opts.project` | `string` | SQL `LIKE` over session project |
| `opts.after` | `string` | ISO lower bound on summary timestamp |
| `opts.before` | `string` | ISO upper bound on summary timestamp |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter via joined session |
| `opts.limit` | `number` | Max rows, default 100 |
| `opts.includeInactive` | `boolean` | Include superseded summaries, default false |

Returns `Array<summary_row & { session_title, project }>`. `summaries.source` is the summary kind (e.g. `away_summary`), not provider. Inactive summaries describe work that was tried and then superseded.

#### `sql(query, ...params)`

Read-only `SELECT` or `WITH` with positional `?` bindings. Returns `Array<object>`.

---

## Specialized & Compatibility Helpers

#### `raw(uuid, opts?)`

Lossless windowed access for truncated payloads. On USF-stored sessions (`usf_sessions.turns_stored = 1`), reads compressed in-DB turns for `messages.uuid` (incl. `:think`), `tool_use_id`, or `summaries.id`; also resolves `memories.id`. Otherwise reads the original JSONL line or provider SQLite row on disk. Hidden targets return `null`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.offset` | `number` | Character offset, default 0 |
| `opts.limit` | `number` | Max chars, default 10000 |
| `opts.includeInactive` | `boolean` | Allow superseded target, default false |

Returns `{ text, totalLength, offset, limit, hasMore, visibility } | null`.

#### `fileHistory(filePath, opts?)`

Tool calls touching one absolute `filePath`, oldest first (includes `Read`, `Edit`, `Write`).

| Param | Type | Description |
| --- | --- | --- |
| `opts.limit` | `number` | Max rows, default 200 |
| `opts.after` | `string` | ISO lower bound |
| `opts.before` | `string` | ISO upper bound |
| `opts.source` | `string` | Provider ID |
| `opts.includeInactive` | `boolean` | Include superseded tool calls, default false |

Returns `Array<{ toolCall: { id, message_uuid, name, input_json }, session: { id, title, project }, timestamp, visibility }>`.

#### `failures(opts?)`

Errored tool results newest first with next 3 messages (evidence helper; use `sql()` for exact counts). String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Exact session ID |
| `opts.sessions` | `string[]` | Exact session IDs |
| `opts.project` | `string` | SQL `LIKE` over project |
| `opts.after` | `string` | ISO lower bound on result message timestamp |
| `opts.before` | `string` | ISO upper bound on result message timestamp |
| `opts.branch` | `string` | Exact branch |
| `opts.source` | `string` | Provider ID |
| `opts.limit` | `number` | Max rows, default 50 |
| `opts.includeInactive` | `boolean` | Include superseded failures, default false |

Returns `Array<{ toolCall, result, session, nextMessages, visibility }>`.

#### `subagents(opts?)`

Subagent metadata plus `messageCount`. String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Exact session ID |
| `opts.sessions` | `string[]` | Exact session IDs |
| `opts.project` | `string` | SQL `LIKE` over project |
| `opts.after` | `string` | Active past ISO timestamp (latest message) |
| `opts.before` | `string` | Started by ISO timestamp (earliest message) |
| `opts.branch` | `string` | Exact branch |
| `opts.source` | `string` | Provider ID |
| `opts.limit` | `number` | Max rows, default 100 |

Returns `Array<{ ...subagent_row, messageCount }>`.

#### `context(uuid, opts?)` — compatibility

Full parent chain around one message (prefer `messages({ around, relation: 'parents' })` for bounded reads).

| Param | Type | Description |
| --- | --- | --- |
| `opts.includeInactive` | `boolean` | Include superseded target/ancestors, default false |

Returns `{ message, parentChain, session, subagent, workflow } | null`.

#### `trace(uuid, opts?)` — advanced compatibility

Root-first `parent_uuid` chain. Pass `{ includeInactive: true }` for superseded paths. Returns `Array<message>`.

#### `thread(sessionId, opts?)` — compatibility

Complete session messages by timestamp (rejects `limit`/`after`/`before`; prefer `messages({ sessionId, ... })`).

| Param | Type | Description |
| --- | --- | --- |
| `opts.includeMeta` | `boolean` | Include `is_meta=1`, default false |
| `opts.includeInactive` | `boolean` | Include superseded messages, default false |

Returns `Array<message>`.

#### `recent(optsOrN?)` — deprecated compatibility alias

Compatibility alias for `sessions(optsOrN?)` (default `limit: 10`). Deprecated compatibility alias `recent` remains exported; use `sessions()` directly.

#### `workflows(opts?)` — advanced compatibility

Workflow runs newest first. String → `sessionId`; number → `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Exact session ID |
| `opts.sessions` | `string[]` | Exact session IDs |
| `opts.project` | `string` | SQL `LIKE` over project |
| `opts.after` | `string` | ISO lower bound |
| `opts.before` | `string` | ISO upper bound |
| `opts.branch` | `string` | Exact branch |
| `opts.source` | `string` | Provider ID |
| `opts.limit` | `number` | Max rows, default 100 |

Returns `Array<workflow_row>`.

#### `workflowTree(runId)` — advanced compatibility

Returns `{ ...workflow_row, result: object | null, agents: Array<{ ...workflow_agent_row, messageCount }> } | null`.

---

## Memory Mutation Helpers (`obelisk --attune`)

Only `remember()` and `forget()` exist in `--attune`. No index refresh occurs; requires an initialized DB. Persistent mutations require user approval (an explicit user request to forget/correct one clear memory counts as approval; disambiguate if several match).

#### `remember(record)`

Register an existing markdown file. Relative paths resolve against source session `project_path` (when `session_id` is given) else cwd; rejects CJK in `summary`.

| Param | Type | Description |
| --- | --- | --- |
| `record.path` | `string` | Existing regular markdown file path |
| `record.summary` | `string` | Required English retrieval summary |
| `record.session_id` | `string` | Source session ID |
| `record.message_start`, `record.message_end` | `string` | Source message UUID range |
| `record.project` | `string` | Project slug override |
| `record.anchors` | `array\|string` | Optional recall anchors |

Returns `{ id, path, project, anchors, created_at }`.

#### `forget(record)`

Archive memory row (`deleted_at`, `deleted_reason`); leaves markdown file intact.

| Param | Type | Description |
| --- | --- | --- |
| `record.id` | `string` | Exact memory ID |
| `record.reason` | `string` | Required archive reason |

Returns `{ id, deleted_at, deleted_reason, already_deleted? }`.
