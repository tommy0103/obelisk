# Obelisk Retrieval Semantics

Read this before designing a non-trivial query. This is the query design frame;
`pitfalls.md` is only the debug checklist.

## Four Principles

### Scope First

Classify the user's request before choosing tools.

| User signal | Locator mode | Start with | Avoid first |
|-------------|--------------|------------|-------------|
| unclear project/session landscape | orientation | `overview()` | treating overview rows as evidence |
| project name/path, session, cwd, file, time range | scope | `sessions()`, exact SQL on `project_path`, `sessionId`, `fileHistory()` | broad FTS |
| workflow, subagent, tool call, summary, edit | artifact | `workflows()`, `subagents()`, `summaries()`, `tool_calls`, `tool_results` | all-session search |
| concept, conclusion, design history, vague memory | semantic | `memories({ query })`, `search()`, summaries, bounded facet sweep | session dumps |

`overview()` is a navigation map: current cwd/project if knowable, global
project counts, and recent current-project session/memory entry points. Use it
when scope is unclear, then query the memory or raw session layer for evidence.
It does not guess the current session.

For a new task, the first pass normally starts with `overview({ limit: 6 })`
unless the user gave an exact session ID, message UUID, or absolute file path.
Broad synthesis and progress-summary tasks should start from
`references/query-patterns.md`, not raw SQL.

One-shot retrieval is not all-shot retrieval. A query script may perform
multiple steps, but the first locator should be the narrowest semantic fit. If a
scope locator finds the relevant project/session/file, do not also run broad FTS
unless scoped evidence is insufficient and `query_plan` says why.

Session references resolve through `sessions()`: a raw provider uuid (pi-family
canonical ids are `source:uuid:project-scope`, so the uuid is only a fragment)
resolves to the containing sessions, capped at the 10 newest matches within the requested filters — a raw
uuid normally resolves to exactly one session. All other helpers match
`sessionId` exactly; feed them the canonical `id` from the `sessions()` row,
never the raw uuid.

Project-like fields are distinct:

- `sessions.project`: provider-normalized project slug.
- `memories.project`: stored project slug copied onto registered memory records.
- `sessions.project_path`: absolute session path derived from message `cwd` when available; slug decoding is only a fallback.
- `messages.cwd`: working directory at message time.
- `sessions.source` / `messages.source`: transcript provider: `claude`, `codex`, `kimi`, `kiro`, `minimax`, `omp`, `opencode`, or `pi`.
- helper `project`: SQL `LIKE` over `sessions.project`, not exact membership.
- helper `source`: optional provider filter. Omit it unless provenance matters.

For exact project membership, prefer helper filters or a scoped first pass when
they are expressive enough; use `sql()` with `s.project = ?` or
`s.project_path = ?` when you need exact membership across a join or
aggregation. Empty or tiny scoped results are valid results; do not broaden
unless the user asks or your `query_plan` explicitly marks a fallback.

### Plan Before Probe

For conclusion, broad history, failure investigation, or file evolution tasks,
prefer a retrieval script over interactive probing.

Good shape:

1. locate candidates with scope/artifact/semantic locators;
2. expand only selected hits;
3. dedupe and group in the script;
4. return compact evidence rows plus counts and limits.

If a second detail pass is needed, derive filters or facets from the first pass:
candidate sessions, discovered vocabulary, files, tools, timestamps, or
decisions. Prefer a learned faceted detail pass over `LIMIT 25` session windows.
If vocabulary is still unclear, use a small filtered window and say so in
`query_plan`.

For correlation questions such as "while implementing X, did we discuss Y?",
build the candidate session set from X first, then search for Y only inside that
set. Independent global searches for X and Y do not establish that the topics
belonged to the same work. Start with visible user/assistant text; use tool
results to locate artifacts, not as conversation conclusions. Run an explicit
inactive second pass only when superseded reasoning matters, and label it as
historical rather than final.

### Structure Before Text

Use the database shape before asking the model to read text. This means
structured helpers and compact JS shaping first; raw SQL only when it expresses
the needed join, grouping, or exact schema-level check better than helpers.

- Count and aggregate in SQL or JS (`GROUP BY`, `COUNT`, `MAX`, `ORDER BY`, `LIMIT`).
- Join metadata from the owner table instead of inventing fields.
- Project compact rows; do not return whole sessions, complete workflow trees, full raw messages, or entire tool results.
- Keep synthesis runtime JSON around 10k-12k chars when possible.
- For recent failures, aggregate by session/task and return sparse examples.
- For file evolution, filter `fileHistory()` to `Edit`/`Write`, group by session or phase, and return short deltas.

Ordering and context are semantic:

- `sessions()`, `summaries()`, `workflows()`, and `failures()` are newest first.
- `memories()` without `query` is newest first; `memories({ query })` is FTS-ranked over memory `summary`/`path`, with lower rank sorting earlier.
- `fileHistory()` is oldest first.
- `search().context` is temporal neighbors in one session, not causal context.
- `messages({ around: uuid })` is a bounded temporal window in one session and
  agent, ordered by timestamp then UUID; it does not establish branch ancestry.
- `messages({ around: uuid, relation: 'parents', beforeCount: 3 })` selects a
  bounded ancestor tail in parent order. It counts after content/meta filtering
  and does not infer a forward path across branches. Full-chain context/trace
  remain compatibility capabilities, not the default retrieval surface.
  They return only current evidence by default. Use `includeInactive: true` for
  a Pi or OMP path that was tried and then superseded; hidden records remain
  unavailable.
- `recentMessages({ sessionId, before, ... })` selects a bounded chronological
  tail (`limit` 1–20, default 8; `contentTypes` default `['text']`) of visible,
  non-meta, non-sidechain mainline messages strictly before `before`. Keep
  `overview → memories → search` as the default primary retrieval path; use
  `recentMessages()` only as an explicit second stage when `search()` misses in
  an active long session with conversational reference/context dependency, and
  abstain when the bounded window lacks sufficient evidence.

### Evidence Before Conclusion

Obelisk's raw session layer stores original structure, not precompiled claims:
sessions, messages, summaries, tool calls/results, files, subagents, workflows,
parent chains, and raw JSONL/store windows. The memory layer can store
human-approved markdown conclusions, but treat them as prior notes to compare
against raw evidence when correctness matters.

Providers fold native token breakdowns into canonical `input_tokens` and
`output_tokens`: for example, OpenCode V2 folds input plus cache read/write into
`input_tokens` and output plus reasoning into `output_tokens`, while V1 uses
per-step `step-finish` accounting. When raw payloads are needed, `raw()` accesses
the underlying transcript line or SQLite row projection (`opencode`).

Pi and OMP can preserve a branch that was tried and later superseded as
`visibility='inactive'`. Other sources either do not record supersession or
discard it while indexing; an empty inactive result does not establish that
nothing was abandoned. Default helpers return visible evidence. Opt into
inactive evidence only when abandoned reasoning matters and label it as tried
then superseded. Hidden records remain unavailable even with that option.

For semantic questions, build a task-local evidence view:

```js
{
  query_plan: { mode, scope, facets, limits },
  prior_memories: [
    { id, path, anchors, session_id, created_at, summary }
  ],
  evidence: [
    { type, id, session_id, timestamp, content_type, is_meta, facet, snippet }
  ],
  omitted: 0
}
```

For message evidence, preserve `content_type` when projecting snippets.
`text` can support user-visible claims; `thinking` is only trace/debug context;
`tool_use` means follow `tool_calls` for structured details; `tool_result`
means follow `tool_results` for structured output. Mixed or unfamiliar message
surfaces remain `unknown`.

Preserve `is_meta` separately from `content_type`. Default message evidence
should exclude `is_meta=1` rows because they are transcript control-plane
content, not ordinary user intent or assistant conclusions. Include them only
when investigating injected caveats, command envelopes, or transcript structure.
When writing raw SQL for ordinary conversation evidence, add
`COALESCE(m.is_meta,0)=0` to message filters unless meta rows are the subject of
the investigation.

Memory recall is English-indexed: translate non-English user requests into
concise English query terms before calling `memories({ query })`. Memory
summaries registered with `remember()` are also English, regardless of the
conversation language.
`memories({ query })` uses safe FTS5 tokenization over memory `summary` and
`path`, so hyphens and punctuation do not need raw `MATCH` escaping.
`memories()` returns active memories only. For raw SQL memory recall, include
`deleted_at IS NULL`; archived memory records are management/audit data.

Then synthesize the conclusion in the final answer. Identify prior memories
naturally when they influence it; the task-local evidence view is not itself a
stored Obelisk entity.

If the conclusion may deserve persistent memory, read the
[memory workflow](memory-workflow.md) for candidate selection and write steps.
It links the authorization contract and mutation recipes; retrieval itself
never changes memory state.

## Text Search Semantics

`search(text)` passes text to SQLite FTS5 `MATCH`.

- Hyphens tokenize: for `workflow-script`, use `"workflow script"` or SQL `LIKE` for literal punctuation.
- Special characters may produce FTS syntax errors; simplify or quote the FTS query under the same scope.
- Exact phrase, token search, and literal punctuation are different semantics.
- Results are ordered by `ORDER BY rank`; lower rank sorts earlier. Prefer returned order over "closer to zero" comparisons.
