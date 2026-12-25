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

- `obelisk --search "text" --nonce <token>` — type a unique literal token,
  for example `--nonce "obq-<unique-token-you-invent>"`. Shell substitutions
  are recorded as typed in the transcript, so their expanded values cannot
  identify the invocation. The nonce is never part of the FTS search text.
- `obelisk --query <file>` — the nonce is the query file path as typed, so use
  unique temp names such as
  `qdir=$(mktemp -d /tmp/obq.XXXXXX 2>/dev/null || { d="/tmp/obq.$$.$RANDOM"; mkdir "$d"; echo "$d"; }) && qfile="$qdir/query.mjs"`
  (a unique directory per query; the `mktemp` template always ends in the `X` run).
  When the path is not recorded literally, script content of at least 40
  characters is a fallback candidate; it must uniquely identify a recent
  CLI-invoking session.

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

Use `help()` for compact runtime orientation or recovery, `help('search')` for
a helper contract, `help('tables')` for public tables present in the index, and
`help('table:messages')` for column metadata. This reads schema metadata, not
rows. The CLI may refresh the index before running the script. The full contracts
below remain authoritative; discovery does not replace JavaScript queries.

The default retrieval surface in CLI 0.3.0+ is available only in
`obelisk --query` scripts:

```js
overview, sessions, search, messages, memories, summaries, sql
```

Specialized globals remain available: `fileHistory`, `failures`, `subagents`,
and `raw`. Compatibility globals remain available (`context`, `thread`,
`recent`, `trace`, `workflows`, and `workflowTree`; the structural and workflow
helpers keep their previous behavior). They are not part of the default
teaching surface. Deprecated compatibility alias `recent` remains exported; use
`sessions()` directly instead.

Use each list helper's documented `limit` option. Compatibility thread/trace
return complete sequences; their signatures do not accept a limit. Many helpers also accept
`project`, `sessionId`, `sessions`, `after`, `before`, `branch`, and `source`
when the underlying table can express that scope. Passing a string to many list
helpers is treated as `sessionId`; passing a number is treated as `limit`.
Limits must be non-negative; passing a negative limit throws a `RangeError`
whose message names the helper and the offending value.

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
| `memories` | `memories(optsOrSessionIdOrLimit?)` | `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`, `query` |
| `overview` | `overview(optsOrProjectOrLimit?)` | `project`, `limit`, `projectLimit`, `memoryLimit` |
<!-- query-help-options:end -->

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
`search()` throws a `TypeError` for unsupported options.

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
| `opts.source` | `string` | Provider ID such as `"antigravity"`, `"antigravity-cli"`, `"claude"`, `"codex"`, `"codexhost-antigravity"`, `"copilot"`, `"deepseek"`, `"devin"`, `"dsbot"`, `"hermes"`, `"kimi"`, `"kiro"`, `"minimax"`, `"omp"`, `"opencode"`, `"pi"`, or `"zcode"` |
| `opts.includeMeta` | `boolean` | Include `is_meta=1` rows, default false |
| `opts.includeInactive` | `boolean` | Include provider-attested superseded rows, default false |
| `opts.fallback` | `'or'` | On zero hits only, retry safe tokens joined by OR |

Returns:

```js
Array<{
  message: { uuid, text, content_type, is_meta, role, timestamp, model, cwd, visibility, source },
  session: { id, title, project, started_at, source, is_invoking? },
  rank,
  context,
  snippet?,
  degraded?
}>
```

`session.is_invoking` is `true` when the hit belongs to the invoking session
(see Invocation Identity) and omitted otherwise.

`snippet` is a hit-centered window into `message.text`: long messages often
match far past the head, so read `snippet` first and fall back to `text` when
it is absent (a raw-syntax query whose terms do not appear literally).

`context` is temporal neighbor context in the same session, not a parent chain.
Hits and neighbors carry `visibility`.
Use `messages({ around: uuid, relation: 'parents', beforeCount: 3 })` for
bounded parent-path expansion. Lower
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

When `messages_fts` is built with the trigram tokenizer, terms shorter than
three code points cannot go through MATCH (alone they match nothing; next to
longer terms they silently match everything). `search()` routes around this and
says so via `degraded`:

| `degraded` | Meaning | `rank` |
| --- | --- | --- |
| `"short-token-post-filter"` | The indexable terms were MATCHed and the short ones enforced as literal substrings. | preserved |
| `"like-scan"` | All terms were short, or opt-in OR fallback included a short term; the content table was scanned directly and recency orders the hits. | `null` |
| `"short-token-unguarded"` | The short terms could not be enforced and did **not** constrain the result. | preserved |

`"short-token-unguarded"` happens only with raw FTS5 syntax, in the two cases
where an added substring condition would answer a different question than the
one asked: when `OR`, `NOT`, or `NEAR` is present, and when no term is long
enough to MATCH. Rewrite the query as plain terms to get the guard back.

LIKE fallback honors `projectPath` and compact controls too. Its `snippetTokens`
budget counts code points (the trigram unit) around the earliest literal match.

Two limits worth knowing. A query that returns no rows carries no `degraded`
marker at all, because the marker rides on each hit — an empty result for a
query containing a sub-3-code-point term may be a dropped term rather than an
absent one, so retry it as plain terms before concluding the history lacks it.
And `sql()` is not covered: a hand-written `MATCH` there gets FTS5's raw
behavior, short terms included.

`fallback: 'or'` is opt-in and does not alter a non-empty primary result. Use it
for semantic-history recall, not exact scopes or sentinels where zero hits carry
meaning. The retry retains all structural, visibility, and meta filters.

#### `messages(optsOrUuid)`

Bounded message retrieval (CLI 0.3.0+). Choose exactly one locator:

```js
messages(uuid) // exact lookup; equivalent to { uuid }
messages({ around: uuid, beforeCount: 3, afterCount: 3 }) // temporal neighbors
messages({ around: uuid, relation: 'parents', beforeCount: 3 }) // ancestor tail
messages({ sessionId, after, before, limit: 20, cursor }) // session page
```

Returns:

```js
{ anchor, messages, session, hasMore, nextCursor } | null
// anchor: message row for uuid/around, otherwise null
// messages: Array<message>, including an explicitly selected anchor
// session: session row only with includeSession: true, otherwise null
// nextCursor: { timestamp, uuid } for a non-final session page, otherwise null
```

| Option | Description |
| --- | --- |
| `uuid` | Exact message lookup; string shorthand has this meaning |
| `around` | Anchor for a finite window |
| `sessionId` | Session interval/page; cannot combine with uuid/around |
| `relation` | Around only: `timeline` (default) or `parents` |
| `beforeCount`, `afterCount` | Around only; default 3/3 for timeline, 3/0 for parents |
| `after`, `before` | Session only; exclusive timestamp bounds |
| `limit` | Session only; default 20, integer 0–500 |
| `cursor` | Session only; continue after timestamp+UUID from nextCursor with the same filters |
| `agentId` | Session only; string for one agent, null for main-agent rows; omitted includes all agents |
| `contentTypes` | Non-empty array of content-type strings; omitted includes all types |
| `includeMeta` | Include control-plane neighbors/page rows; default false |
| `includeInactive` | Include inactive anchors/neighbors/page rows; default false |
| `includeSession` | Attach session metadata; default false |

All returned messages carry normalized `visibility`. Hidden messages never
appear, even with includeInactive. An explicit anchor is selected by visibility
and remains included regardless of contentTypes/includeMeta; those filters apply
to neighbors and session pages. Missing, hidden, or non-opted-in inactive anchors
return null. Sessions with no matching indexed messages return an empty page.
If indexed messages exist but their session metadata is missing, the messages
remain available and attached session is null.

Timeline windows stay in the anchor's session and agent. Timeline windows and
session pages sort ascending by `COALESCE(timestamp,'')`, then UUID. This is a
deterministic temporal order, **not provider entry order or branch ancestry**;
same-time UUID ties may disagree with parent order. A timeline window does not
assert that all returned messages belong to one causal branch.

Parents mode follows parent_uuid, omits the anchor from the ancestor count, and
returns oldest selected ancestor first, followed by the anchor. It preserves
parent order, including equal timestamps. Filtering happens before counting,
and hidden/inactive bridge records may be traversed without being exposed.
Missing parents terminate the path without temporal stitching. Parents mode
requires afterCount=0: descendants can be ambiguous across branches, so this
interface does not invent a forward causal path.

Counts are integers 0–500; an around window, including its anchor, cannot exceed
500 returned messages. hasMore indicates additional eligible rows beyond a
requested direction/page; zero-count directions are not traversed. A zero-limit
session page has no continuation cursor. No full ancestor count is computed.
Detected parent cycles and scans exceeding 10,000 structural records fail
explicitly, without returning partial evidence. Unknown options or options for
the wrong locator mode are rejected. No schema change or re-index is required.

#### `context(uuid, opts?)` — compatibility

Full indexed context around one message.
Existing behavior is retained. New retrieval should use a bounded messages
window; an ordinary time window does not reproduce this full-chain contract.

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
    sources: [{ source: 'claude' | 'codex' | 'deepseek' | 'kimi' | 'kiro' | 'omp' | 'pi' | 'opencode' | 'zcode' | 'dsbot', session_count, last_session_at }]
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
| `opts.source` | `string` | Provider ID such as `"antigravity"`, `"antigravity-cli"`, `"claude"`, `"codex"`, `"codexhost-antigravity"`, `"copilot"`, `"deepseek"`, `"devin"`, `"dsbot"`, `"hermes"`, `"kimi"`, `"kiro"`, `"minimax"`, `"omp"`, `"opencode"`, `"pi"`, or `"zcode"`; omit for all |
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

## Specialized and Compatibility Helpers

#### `trace(uuid, opts?)` — advanced compatibility

Walk the `parent_uuid` chain from a message to the conversation root.

Pass `{ includeInactive: true }` to follow a superseded path. Returns labeled
messages ordered root-first. A hidden target returns an empty array, and hidden
ancestors are omitted. Traversal stops before a repeated UUID or a missing
parent.

#### `thread(sessionId, opts?)` — compatibility

Messages in a session ordered by timestamp.

| Param | Type | Description |
| --- | --- | --- |
| `sessionId` | `string` | Session ID |
| `opts.includeMeta` | `boolean` | Include injected/control-plane rows, default false |
| `opts.includeInactive` | `boolean` | Include superseded messages, default false |

Returns `Array<message>` for the complete session. `thread()` throws a `TypeError`
for unsupported options, including `limit`, `after`, and `before`. Use
`messages({ sessionId, limit, after, before })` for bounded queries and
`nextCursor` for paging.

#### `raw(uuid, opts?)`

Windowed access to the lossless source record for one indexed item. Use this
when indexed text, tool inputs, tool results, or summaries were truncated to
10,000 characters and you need the complete payload.

For sessions backed by stored USF turns (`usf_sessions.turns_stored = 1`),
`raw()` decompresses the matching turn directly from SQLite (no local transcript
file required) and accepts a message `uuid` (including `:think` reasoning rows),
a tool call/result `tool_use_id` (`tool_calls.id` / `tool_results.tool_use_id`),
or a summary `id` (`summaries.id`). For local sessions without stored USF turn
blobs, `raw()` looks up `messages.uuid` in the local transcript source via the
provider adapter (for example, the original JSONL line or OpenCode SQLite row;
Pi returns only the selected message object even on retained-tail compaction
lines).

| Param | Type | Description |
| --- | --- | --- |
| `uuid` | `string` | `messages.uuid` (or `tool_use_id` / `summaries.id` on USF-stored sessions) |
| `opts.offset` | `number` | Character offset into the raw payload, default 0 |
| `opts.limit` | `number` | Max characters, default 10000 |
| `opts.includeInactive` | `boolean` | Allow a superseded target, default false |

Returns:

```js
{ text, totalLength, offset, limit, hasMore, visibility } | null
```

`raw()` resolves main-session, subagent, workflow-agent, and Codex JSONL paths
from indexed metadata. OpenCode resolves projected SQLite store rows (V2
`session_message` or V1 `message`/`part`) with extracted message text. Hidden
targets always return `null`.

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

#### `workflows(opts?)` — advanced compatibility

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

#### `workflowTree(runId)` — advanced compatibility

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
well as `Edit`/`Write`. `fileHistory()` throws a `TypeError` for unsupported
options.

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
