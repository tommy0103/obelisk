# USF v1 is the canonical session waist and lossless turn persistence format

**Context.** Obelisk indexes 17+ coding-agent harnesses into a local SQLite
retrieval store (`obelisk.sqlite`) whose public tables (`messages`,
`messages_fts`, `tool_calls`, `tool_results`, `summaries`, `workflows`) truncate
text and JSON string values at `TEXT_LIMIT = 10,000` UTF-16 code units so
full-text search and bounded retrieval helpers stay fast and predictable. When
an agent needs untruncated evidence, `query.raw()` historically opened the
original transcript file on the local disk via `providerRegistry.raw()`.

Supporting a personal multi-machine, self-hosted, single-server Obelisk Store
breaks that assumption: a headless server holding one shared `obelisk.sqlite`
does not have the client machines' raw `.jsonl` or `.sqlite` transcript files,
and mirroring gigabytes of raw provider files across machines wastes storage and
couples the server to every provider's on-disk layout. At the same time, the
repository's earlier unshipped USF draft (`packages/core/src/usf.ts`) flattened
each model generation call into separate text/reasoning/tool steps (duplicating
`model` and `usage` across blocks), mixed causal messages with non-causal
summaries and orphan tool results under a 12-kind `harness` catch-all, and had
no persistence or incremental turn-delta engine.

**Decision.** Establish a four-layer orthogonal **USF v1** (`USF_VERSION = 1`,
specified in [docs/usf-spec.md](../usf-spec.md)) and a Floway-inspired
two-table lossless turn store inside `obelisk.sqlite`:

1. **Four-layer orthogonal USF v1 (`@obelisk/core/usf` and `@obelisk/core/usf-codec`).**
   - `UsfEnvelope` separates transport provenance (`origin: { machine_id, machine_name?, source_ref? }`),
     workspace baseline (`workspace: { project?, repo?, cwd?, branch? }`), and
     incremental `{ ref: turn_id }` turn references from the portable session body.
   - `UsfSession` is a pure 6-field trajectory (`usf`, `id`, `harness`,
     `title?`, `started_by?`, `turns`).
   - `UsfTurn` is a 3-field RFC 8785 JCS content-addressed interaction cycle
     (`id` prefixed `lt1_` in local profile and `pt1_` in published profile,
     optional `duration_ms`, and `items`).
   - `UsfItem` uses a single `type` discriminant (`user | assistant | system | summary | run | tool_result`).
     `UsfAssistantItem` elevates one model generation call to a first-class unit
     carrying `model` and `usage` once over ordered `text`, `reasoning`, and
     `tool_call` parts (with `raw: true` preserving interrupted malformed tool
     JSON injectively, inline `result`, and 1..N child `runs`). Provider
     `harness_kind` values map deterministically into five orthogonal
     `UsfSystemKind` categories (`task | context | command | event | error`),
     while `UsfRun` (`agent | workflow`) models both subagent trajectories and
     multi-agent workflow runs. Causal `parent` (the sole field permitting
     `null`) and `cwd` are encoded sparsely against the preceding causal item
     and `workspace.cwd`.
   - `@obelisk/core/parsing` provides an `AsyncLocalStorage`-backed
     `withTextLimit(Infinity, fn)` so lossless USF extraction runs concurrently
     without mutating process-wide `TEXT_LIMIT` state.

2. **Two-table lossless turn store plus `10,000`-char hot projection (`@obelisk/core/persist-usf`).**
   - `schema.sql` adds nullable provenance columns `sessions.{machine_id, machine_name, repo}`
     (`idx_sessions_repo`) and two internal tables excluded from `PUBLIC_TABLES`:
     - `usf_sessions (session_id PRIMARY KEY, turns_stored INTEGER NOT NULL DEFAULT 1, turn_ids_json TEXT NOT NULL, tail_msg_uuid TEXT, tail_cwd TEXT)`
     - `usf_turns (session_id, turn_id, codec, min_at, max_at, payload BLOB NOT NULL, PRIMARY KEY (session_id, turn_id))`
   - Turn payloads default to native `deflate` (`node:zlib`) so every supported
     runtime (`Node >= 22.13.0` and Electron's Node 24) works identically, while
     runtime feature detection (`typeof zlib.zstdCompressSync === 'function'`)
     enables native `zstd` without static named-import link failures on Node
     22.13–22.14.
   - `persistUsf(db, envelope, options)` pre-validates incoming full turns and
     verifies all `{ ref }` turn digests against `usf_turns` before mutating
     state (returning `{ ok: false, reason: 'missing_turn_refs', missingTurnRefs }`
     with zero write side effects when any reference is unknown).
   - Pure tail appends match `prevTurnIds` as a prefix of `nextTurnIds`, read
     `(tail_msg_uuid, tail_cwd)` from `usf_sessions`, and write only newly
     appended turns without decompressing prior turns. Mid-session rewinds or
     compactions (`replace`) never shift or rewrite surviving `usf_turns` BLOBs;
     they inflate only dropped `turn_id`s to delete orphaned child keys scoped
     by `WHERE session_id = ?`.
   - Cross-machine session collisions follow `preserve-with-collision-scope`:
     same-source sessions sharing a first-turn JCS digest (cross-machine session
     migration) or matching machine identity reuse `session.id`, whereas
     distinct colliding sessions isolate as `<machine_id>:<session_id>` and
     colliding child primary keys isolate algebraically as
     `<storedSessionId>:<rawId>` (reversible without a sidecar key-map table).

3. **USF ownership fence across local `buildIndex`.**
   - Every `session_id` present in `usf_sessions` is owned by the USF persistence
     funnel: `readProviderSessionProvenance()`, `repairOrphanedSessionMetadata()`,
     and full-table `refreshSessionProjectPaths(db, null)` exclude it, and
     `createProviderIndexPlan(..., { force: true })` (including Electron Desktop
     `preserveDbPath` replacement builds and `snapshot.ts`) automatically
     retains `usf_sessions` and `usf_turns` rows so missing remote `source_ref`
     paths are never tombstoned or overwritten by passive local indexing.

4. **Disk-free `query.raw(id, opts)` and two-PR single-funnel convergence.**
   - `query.raw(id, opts)` keeps its signature and `{ text, totalLength, offset, limit, hasMore, visibility } | null`
     envelope unchanged. When the target row belongs to a session with
     `usf_sessions.turns_stored = 1`, `raw()` resolves `messages.uuid`
     (including auxiliary `:think` rows), `tool_use_id` (`tool_calls.id` /
     `tool_results.tool_use_id`), and `summaries.id` by narrowing `usf_turns`
     through `(min_at, max_at)`, decompressing the matching turn, and slicing
     the lossless USF JSON.
   - To keep review scope bounded while converging local and remote behavior onto
     one canonical funnel: this first step (**PR 2a**) lands USF v1,
     `persistUsf` (including `storeTurns?: boolean`), the ownership fence, and
     `usf_turns`-backed `query.raw()` with fallback to `providerRegistry.raw()`
     for non-BLOB local sessions; the immediate follow-up (**PR 2b**, prior to
     the headless server module) switches local `buildIndex`, the Desktop
     indexer worker, and local non-BLOB `query.raw()` onto
     `Adapter -> USF v1 -> persistUsf({ storeTurns: false })` so local and
     server Obelisk instances share identical projection and `raw()` semantics.

**Consequences.** A single `obelisk.sqlite` file is now self-contained for both
fast `10,000`-char FTS/relational queries and lossless on-demand `raw()`
inspection of messages, tool calls/results, and summaries without external
sidecar directories or mirrored raw transcript files. Hot-table detail assembly
satisfies the **USF Waist Round-Trip Invariant**:
`assembleSessionDetail(projectUsfRecords(envelope))` equals
`assembleSessionDetail(persistedSqliteRows)` while preserving `_thinking`,
`_skillMd`, tool call/result pairing, subagents, workflows, `turn_duration_ms`,
and visibility gating. Prepared statements in `persist-usf.ts` are cached per
database handle via `WeakMap<SqliteDb, PreparedStatements>`, keeping per-delta
ingestion overhead minimal across both `node:sqlite` and `better-sqlite3`.
