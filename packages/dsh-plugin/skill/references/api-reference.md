# Obelisk -- Helper API Reference

Detailed reference for globals available inside `obelisk --query` and
`obelisk --attune` scripts.

- Use `references/schema.md` for raw SQL table/field/join checks.
- Use `references/query-patterns.md` for copyable retrieval plans.
- Use `references/retrieval-semantics.md` for query design and scope choices.
- Use `references/pitfalls.md` after runtime errors or confusing row shapes.

Query scripts run inside an async IIFE with a 30-second timeout. Use `return` to
emit JSON. The `--query` helper API is read-only, but the script itself runs
with the privileges of the CLI process — see the security note in `SKILL.md`.
`--attune` scripts expose only memory mutation helpers.

## Invocation Identity

Obelisk refreshes the index before each query, so the invoking agent's own live
session appears in results. The CLI carries an invocation nonce to identify it:

- `obelisk --search "text" --nonce <token>` — pass a unique token, for example
  `--nonce "$(uuidgen 2>/dev/null || echo "$$.$RANDOM.$RANDOM")"` (prefers
  `uuidgen`, falls back to shell builtins). The nonce is never part of the FTS
  search text.
- `obelisk --query <file>` — the nonce is the query file path as typed, so use
  unique temp names such as
  `qdir=$(mktemp -d /tmp/obq.XXXXXX 2>/dev/null || { d="/tmp/obq.$$.$RANDOM"; mkdir "$d"; echo "$d"; }) && qfile="$qdir/query.mjs"`
  (a unique directory per query; the `mktemp` template always ends in the `X` run).

Resolution is newest-wins within a ~15-minute recency window (both the
message-text and tool-call legs are bounded to it, which keeps weeks-old
fixed-path reuse such as `/tmp/q.mjs` out of the candidate set). The session
whose newest matching record is the overall newest is the invoking session:
`search()` hit sessions and `sessions()` rows for it carry
`is_invoking: true`, and `overview().current.session_id` holds its id. Treat
an `is_invoking` session as your own current context, not independent
historical evidence. Matches far apart in time are unrelated history (an old
session quoting the same command line loses naturally); only two newest
records within ~10 seconds of each other count as a genuine concurrent
collision.

A nonce-carrying query may take a moment to resolve: if the nonce is not yet
indexed, the runtime runs one incremental recovery build (bypassing the
recent-build debounce and, as a narrow carve-out, daemon ownership — the writer
lease stays the sole write arbitrator), then re-checks. Typical recovery is a
fast incremental build, whether or not the app daemon owns the index. Only when
the recovery build loses the lease to a concurrent writer does the runtime fall
back to polling freshly published snapshots, about every 300ms up to a ~4s cap.
This latency applies only to nonce-carrying queries whose first lookup misses;
other queries are unaffected. When nothing matches after the cap — or the
newest records collide within the ~10s epsilon — nothing is marked and
`current.session_id` is null: invocation identity is honestly unknown, with no
further fallback.

## Query API Reference

### Read Helpers

`sessions`, `recent`, `memories`, `overview`, `subagents`, `workflows`,
`failures`, `summaries`, `context`, `trace`, and `raw` reject unsupported
string option names, including inherited and non-enumerable names, and reject
arrays as options. Supported inherited and non-enumerable options are read.
List helpers accept a session ID string or numeric limit; `overview` accepts a
project string or numeric limit. `recent` shares the `sessions` option names.

The shared list options are `sessionId`, `sessions`, `project`, `after`,
`before`, `branch`, `source`, and `limit`. `memories` also accepts `query`;
`failures` and `summaries` also accept `includeInactive`. `overview` accepts
`project`, `limit`, `projectLimit`, and `memoryLimit`. `context` and `trace`
accept `includeInactive`; `raw` accepts `offset`, `limit`, and `includeInactive`.

These globals are available only in `obelisk --query` scripts:

```js
sql, search, context, trace, thread, raw,
overview, sessions, summaries, memories,
subagents, workflows, workflowTree, fileHistory, failures
```

See each helper's reference section for its supported options and shorthand forms.
`search()`, `fileHistory()`, and `thread()` throw a `TypeError` for unsupported
options. Deprecated compatibility alias `recent` remains exported; use
`sessions()` directly in new scripts.

### Mutation Helpers

These globals are available only in `obelisk --attune` scripts:

```js
remember, forget
```

`--attune` does not expose `search()`, `sql()`, `memories()`, or other read
helpers. If you need IDs, discover them first with a normal `--query` script.

Memory writes are independent of index writes: `--attune` does not refresh the
index, does not read provider settings, and works while the app daemon owns
index writes. It requires an already-initialized index (run any query or
`obelisk --build` once first) and fails honestly otherwise.

---

## Core Helpers

#### `search(text, opts?)`

Full-text search across all indexed message text using FTS5.

| Param | Type | Description |
| --- | --- | --- |
| `text` | `string` | FTS5 query string |
| `opts.limit` | `number` | Max results, default 20 |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.project` | `string` | SQL `LIKE` pattern over `sessions.project` |
| `opts.projectPath` | `string` | Exact match on `sessions.project_path` |
| `opts.contextLimit` | `number` | Temporal neighbors per hit, integer 0–6; default 6. Zero skips neighbor lookup |
| `opts.snippetTokens` | `number` | Return a matched FTS excerpt instead of the full hit text, integer 1–64; omitted by default |
| `opts.after` | `string` | ISO lower bound on message timestamp |
| `opts.before` | `string` | ISO upper bound on message timestamp |
| `opts.cwd` | `string` | SQL `LIKE` filter over `messages.cwd` |
| `opts.source` | `string` | Provider ID such as `"claude"`, `"codex"`, `"deepseek"`, `"kimi"`, or `"pi"` |
| `opts.includeMeta` | `boolean` | Include `is_meta=1` rows, default false |
| `opts.includeInactive` | `boolean` | Include provider-attested superseded rows, default false |

Returns:

```js
Array<{
  message: { uuid, text, content_type, is_meta, role, timestamp, model, cwd, visibility, source },
  session: { id, title, project, started_at, source, is_invoking? },
  rank,
  context
}>
```

`session.is_invoking` is `true` when the hit belongs to the invoking session
(see Invocation Identity) and omitted otherwise.

`context` is temporal neighbor context in the same session, not a parent chain.
Hits and neighbors carry `visibility`.
Use `context(uuid)` or `trace(uuid)` for causal/parent-chain expansion. Lower
FTS rank sorts earlier; prefer returned order unless deliberately inspecting
FTS ranking.

For a compact first pass, use `search(topic, { projectPath, limit: 30,
snippetTokens: 16, contextLimit: 0 })`; promising hits retain their UUID and
session ID. When `snippetTokens` is set, `message.text` is a matched excerpt and
`message.isSnippet` plus `message.textLength` mark that the full text was not
returned. Expand selected UUIDs with `context(uuid)` or `raw(uuid)`; do not treat
the excerpt as complete evidence. The CLI exposes the same controls as
`--project-path`, `--limit`, `--snippet-tokens`, and `--context-limit`.
The first argument after `--search` is search text, even when it begins with
`--`; options follow that argument. A standalone `--` ends option parsing and
treats everything after it as text: `obelisk --search -- --limit` searches for
the literal flag name, and `obelisk --search needle -- --help` searches both terms.

Valid FTS5 syntax in `text` is honored. Input that FTS5 would reject as
malformed (for example a hyphenated term like `foo-bar`) does not error: it
falls back to safe per-token quoting — the same tokenization `memories()` uses —
so ordinary text never crashes the query.

#### `context(uuid, opts?)`

Full indexed context around one message.

| Param | Type | Description |
| --- | --- | --- |
| `uuid` | `string` | Message UUID |
| `opts.includeInactive` | `boolean` | Include a superseded target and ancestors, default false |

Returns:

```js
{ message, parentChain, session, subagent, workflow } | null
```

`message` and every returned ancestor carry `visibility`. `parentChain`
contains ancestors, not temporal neighbors. If the message belongs
to a subagent or workflow agent, `subagent` or `workflow` is populated when the
metadata exists. Hidden targets always return `null`, and hidden ancestors are
always omitted.

Traversal stops before a repeated UUID or a missing parent.

#### `sql(query, ...params)`

Read-only SQL helper with positional `?` bindings.

| Param | Type | Description |
| --- | --- | --- |
| `query` | `string` | `SELECT` or `WITH` statement |
| `...params` | `any` | Bind values |

Returns `Array<object>`.

Write statements are rejected. Use `references/schema.md` before non-trivial SQL
joins, and use `--attune` with `remember()` / `forget()` for memory mutation.

---

## Orientation And Lists

#### `overview(opts?)`

Compact orientation map for choosing retrieval scope. It is not evidence: it
does not return snippets, full messages, or markdown memory contents.

Passing a string is treated as `project`. Passing a number is treated as
`limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.project` | `string` | Project slug or SQL `LIKE` pattern to use as current scope |
| `opts.limit` | `number` | Max recent sessions in `current_project.sessions`, default 8 |
| `opts.projectLimit` | `number` | Max global project rows, default 20 |
| `opts.memoryLimit` | `number` | Max memories in `current_project.memories`, default 100 |

If `opts.project` is absent, `overview()` tries to identify the current project
from `process.cwd()` against `sessions.project_path`, then from exact
`messages.cwd` matches. The current session is identified only through the
invocation nonce (see Invocation Identity), never guessed from recency.

Returns:

```js
{
  current: {
    cwd,
    project: {
      project,
      project_path,
      source: 'opts' | 'cwd_project_path' | 'cwd_messages',
      confidence: 'exact' | 'inferred' | 'unknown'
    } | null,
    session_id: string | null
  },
  current_project: {
    project,
    project_path,
    session_total,
    sessions: [
      { id, title, project, project_path, started_at, ended_at, git_branch, message_count, source }
    ],
    memory_total,
    memories: [
      { id, path, anchors, summary, session_id, project, created_at }
    ]
  } | null,
  projects: [
    {
      project,
      project_path,
      session_count,
      memory_count,
      last_session_at,
      last_memory_at,
      recent_branches
    }
  ],
  totals: {
    projects,
    sessions,
    memories,
    sources: [{ source: 'claude' | 'codex' | 'deepseek' | 'kimi' | 'kiro' | 'pi', session_count, last_session_at }]
  }
}
```

Confirm facts with `memories()`, `search()`, other helpers, or `sql()`.

#### `sessions(opts?)`

Session rows ordered by `ended_at` descending. Passing a number is treated as
`limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.project` | `string` | SQL `LIKE` pattern over `sessions.project` |
| `opts.after` | `string` | ISO lower bound on `started_at` |
| `opts.before` | `string` | ISO upper bound on `started_at` |
| `opts.limit` | `number` | Max rows, default 50 |
| `opts.branch` | `string` | Exact git branch |
| `opts.source` | `string` | Provider ID such as `"claude"`, `"codex"`, `"codexhost-antigravity"`, `"copilot"`, `"deepseek"`, `"hermes"`, `"kimi"`, `"kiro"`, `"omp"`, `"opencode"`, `"pi"`, or `"zcode"`; omit for all |
| `opts.sessionId` | `string` | Canonical session ID; a non-exact ref resolves as a literal fragment, capped at the 10 newest matches |
| `opts.sessions` | `string[]` | Same resolution per entry; union of matches |

Returns `Array<session_row>`.
Only `sessions()` (and its deprecated `recent()` alias) resolves fragments; every other helper matches `sessionId`
exactly. Fragments match literally, so `%` and `_` in them are not SQL
wildcards, and expand to at most the 10 newest containing sessions within the
requested project/source/time/branch filters; entries
from `sessionId` and `sessions` union. A raw native id normally resolves to
exactly one session; several rows mean the id is not unique (for example a
copied session file), so narrow with `project` or `source`.
For `codexhost-antigravity`, the fragment identifier is the CodexHost
`hostThreadId`; its canonical ID also scopes that thread by cwd. The upstream
Antigravity `nativeSessionRef.nativeSessionId` is a separate source identifier.
`message_count` describes the visible canonical transcript; inactive and hidden
records do not increase it. The invoking session row carries
`is_invoking: true` (see Invocation Identity); other rows omit the field.

Passing a string is treated as `sessionId`. An exact canonical ID takes priority
globally, even if other filters exclude it; no containing session is substituted.
Unknown references and empty entries in the `sessions` array match nothing.

#### `recent(optsOrN?)` — deprecated compatibility alias

Compatibility alias for `sessions(optsOrN?)`, accepting the same options object,
string `sessionId`, or numeric `limit`, with `limit` defaulting to 10.
Use `sessions()` directly in new scripts.

Returns `Array<session_row>`.

#### `summaries(opts?)`

Session summary rows ordered by summary `timestamp` descending. Passing a string
is treated as `sessionId`; passing a number is treated as `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.sessions` | `string[]` | Restrict to session IDs |
| `opts.project` | `string` | SQL `LIKE` pattern over source session project |
| `opts.after` | `string` | ISO lower bound on summary timestamp |
| `opts.before` | `string` | ISO upper bound on summary timestamp |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter through joined session |
| `opts.limit` | `number` | Max rows, default 100 |
| `opts.includeInactive` | `boolean` | Include superseded summaries, default false |

Returns:

```js
Array<summary_row & { session_title, project }>
```

`summaries.source` is the summary kind, such as `away_summary`; it is not the
provider source. `input_tokens` and `output_tokens` contain normalized usage
when the provider performed a separate model call for that summary.
Rows carry `visibility`. Inactive summaries describe work that was tried and
then superseded. Hidden summaries are never returned.

#### `memories(opts?)`

Active registered markdown memory records. Passing a string is treated as
`sessionId`; passing a number is treated as `limit`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.query` | `string` | English recall query over `summary` and `path` |
| `opts.project` | `string` | SQL `LIKE` pattern over `memories.project` |
| `opts.sessionId` | `string` | Restrict to one source session |
| `opts.sessions` | `string[]` | Restrict to source session IDs |
| `opts.after` | `string` | ISO lower bound on `created_at` |
| `opts.before` | `string` | ISO upper bound on `created_at` |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter through the source session |
| `opts.limit` | `number` | Max rows, default 50 |

Returns:

```js
Array<memory_row & { rank?: number }>
```

Archived memories are omitted. Without `query`, rows are newest first. With
`query`, rows are ordered by safe FTS rank first, then `created_at` descending.
Lower rank sorts earlier. Translate non-English requests into concise English
query terms before calling `memories()`. Read the markdown file at `path` for
full content.

---

## Structural Expansion Helpers

#### `trace(uuid, opts?)`

Walk the `parent_uuid` chain from a message to the conversation root.

Pass `{ includeInactive: true }` to follow a superseded path. Returns labeled
messages ordered root-first. A hidden target returns an empty array, and hidden
ancestors are omitted. Traversal stops before a repeated UUID or a missing
parent.

#### `thread(sessionId, opts?)`

Messages in a session ordered by timestamp.

| Param | Type | Description |
| --- | --- | --- |
| `sessionId` | `string` | Session ID |
| `opts.includeMeta` | `boolean` | Include injected/control-plane rows, default false |
| `opts.includeInactive` | `boolean` | Include superseded messages, default false |

Returns `Array<message>` for the complete session. `thread()` rejects `limit`,
`after`, and `before`. Use `search()` or `sql()` with a limit for bounded
retrieval.

#### `raw(uuid, opts?)`

Windowed access to the source record for one indexed message, normally its
original JSONL line. Use this when indexed text, tool inputs, or tool results
were truncated and you need the raw source. Pi returns the selected source
message object for both direct and retained-tail storage, so one physical
compaction line never exposes other retained messages.

| Param | Type | Description |
| --- | --- | --- |
| `uuid` | `string` | Message UUID |
| `opts.offset` | `number` | Character offset into the JSONL line, default 0 |
| `opts.limit` | `number` | Max characters, default 10000 |
| `opts.includeInactive` | `boolean` | Allow a superseded target, default false |

Returns:

```js
{ text, totalLength, offset, limit, hasMore, visibility } | null
```

`raw()` resolves main-session, subagent, workflow-agent, and Codex JSONL paths
from indexed metadata. Hidden targets always return `null`.

---

## Agent And Workflow Helpers

#### `subagents(opts?)`

Subagent metadata plus message counts. Passing a string is treated as
`sessionId`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.sessions` | `string[]` | Restrict to exact session IDs |
| `opts.project` | `string` | SQL `LIKE` pattern over source session project |
| `opts.after` | `string` | ISO lower bound; matches subagents still active past it (latest message) |
| `opts.before` | `string` | ISO upper bound; matches subagents already started by it (earliest message) |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter |
| `opts.limit` | `number` | Max rows, default 100 |

Returns:

```js
Array<{ ...subagent_row, messageCount }>
```

#### `workflows(opts?)`

Workflow run rows ordered newest first. Passing a string is treated as
`sessionId`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.sessions` | `string[]` | Restrict to exact session IDs |
| `opts.project` | `string` | SQL `LIKE` pattern over source session project |
| `opts.after` | `string` | ISO lower bound on workflow timestamp |
| `opts.before` | `string` | ISO upper bound on workflow timestamp |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter |
| `opts.limit` | `number` | Max rows, default 100 |

Returns `Array<workflow_row>`.

#### `workflowTree(runId)`

Lightweight execution tree for one workflow run. It parses `result_json` and
adds per-agent message counts. It does not load agent messages.

Returns:

```js
{ ...workflow_row, result: object | null, agents: Array<{ ...workflow_agent_row, messageCount }> } | null
```

---

## Evidence Helpers

#### `fileHistory(filePath, opts?)`

Tool calls that touched one file, ordered oldest first. Includes `Read` rows as
well as `Edit`/`Write`.

| Param | Type | Description |
| --- | --- | --- |
| `filePath` | `string` | Absolute file path |
| `opts.after` | `string` | ISO lower bound |
| `opts.before` | `string` | ISO upper bound |
| `opts.source` | `string` | Provider filter |
| `opts.limit` | `number` | Max rows, default 200 |
| `opts.includeInactive` | `boolean` | Include superseded tool evidence, default false |

Returns:

```js
Array<{
  toolCall: { id, message_uuid, name, input_json },
  session: { id, title, project },
  timestamp,
  visibility
}>
```

Use raw SQL with `ORDER BY m.timestamp DESC` when you need newest-first file
history.

#### `failures(opts?)`

Failed tool results with tool/session context and the next three messages after
the failure. Passing a string is treated as `sessionId`.

| Param | Type | Description |
| --- | --- | --- |
| `opts.sessionId` | `string` | Restrict to one session |
| `opts.sessions` | `string[]` | Restrict to exact session IDs |
| `opts.project` | `string` | SQL `LIKE` pattern over source session project |
| `opts.after` | `string` | ISO lower bound on result message timestamp |
| `opts.before` | `string` | ISO upper bound on result message timestamp |
| `opts.branch` | `string` | Exact source session branch |
| `opts.source` | `string` | Provider filter |
| `opts.limit` | `number` | Max rows, default 50 |
| `opts.includeInactive` | `boolean` | Include superseded failures and neighbors, default false |

Returns:

```js
Array<{ toolCall, result, session, nextMessages, visibility }>
```

Use SQL for precise counts and grouping; treat `failures()` as compact evidence,
not a counting primitive.

---

## Memory Mutation Helpers

#### `remember(record)`

Register a human-approved markdown memory file. Available only in
`obelisk --attune` scripts.

| Param | Type | Description |
| --- | --- | --- |
| `record.path` | `string` | Existing markdown file path |
| `record.summary` | `string` | Required English retrieval summary |
| `record.session_id` | `string` | Source session ID, if known |
| `record.message_start` | `string` | First relevant source message UUID |
| `record.message_end` | `string` | Last relevant source message UUID |
| `record.project` | `string` | Project slug override |
| `record.anchors` | `array` or JSON `string` | Optional recall anchors |

Relative paths resolve against the source session `project_path` when
`session_id` is provided, otherwise against the runtime cwd. `remember()`
validates that `path` exists and is a regular file, rejects obvious CJK text in
`summary`, stores the normalized absolute path, and accepts nullable `anchors`.

Returns:

```js
{ id, path, project, anchors, created_at }
```

#### `forget(record)`

Archive a human-approved memory record. Available only in
`obelisk --attune` scripts.

| Param | Type | Description |
| --- | --- | --- |
| `record.id` | `string` | Exact memory ID |
| `record.reason` | `string` | Required archive reason |

`forget()` sets `deleted_at` and `deleted_reason`. It does not delete the
markdown file at `path`. Active recall helpers omit archived rows.

Returns:

```js
{ id, deleted_at, deleted_reason } |
{ id, deleted_at, deleted_reason, already_deleted: true }
```

### Memory Mutation Approval

Agents may decide whether to use, ignore, or verify memory in a single answer
without approval. Approval is required only for persistent memory mutations.

When the user explicitly says a memory is wrong, outdated, should be forgotten,
or should say something else, that utterance is approval to mutate the exact
matching memory. If multiple memories could match, ask the user to choose.

Updating is not in-place: archive the old record with `forget()`, then write and
register a replacement markdown file with `remember()` under the same approval.
