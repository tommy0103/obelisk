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
     carrying `model` and `usage` (`{ input?, cached?, output?, reasoning? }`,
     with symmetric subset invariants `0 <= cached <= input` and
     `0 <= reasoning <= output`) once over ordered `text`, `reasoning`, and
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

3. **Provenance-aware USF ownership and deleted-source retention across `buildIndex`.**
   - `usf_sessions` separates sessions ingested through explicit import or remote
     push (`sessions.machine_id IS NOT NULL` or synthetic `usf://...` `jsonl_path`)
     from locally watched `'self-contained'` sessions (`sessions.machine_id IS NULL`
     with a host filesystem `jsonl_path`):
     - Imported and remote sessions stay strictly fenced from passive local
       provider discovery (`readProviderSessionProvenance()`,
       `repairOrphanedSessionMetadata()`, and full-table
       `refreshSessionProjectPaths(db, null)` exclude them).
     - Locally watched `'self-contained'` sessions participate in live provider
       discovery while their backing file or session directory exists on disk so
       in-place edits, compactions, and active rewinds continue to reconcile, and
       are automatically retained (suppressing `delete-session` tombstones and
       preserving `usf_sessions` + `usf_turns` across incremental refreshes,
       `obelisk --build`, and Desktop `preserveDbPath` replacement snapshots) once
       nothing is left at their stored transcript path.
     - An absent path does not say whether the transcript was deleted or moved
       (`codex unarchive`, a renamed Claude project directory, a renamed Pi
       session file). When the same provider discovers the retained session's own
       transcript at another path, that file is read from its start and takes over
       only if it still holds every stored item with its stored timestamp. Item
       IDs alone are not proof: Codex and Pi number lines, so a copy that was
       continued separately reuses them. Any other copy leaves the stored history
       unchanged and is reported as a skipped file without failing the build; it
       is checked again when it changes. Surviving subagent files alone never take
       a session over.

4. **Explicit `SessionStorageMode` (`'self-contained' | 'external'`), local mode switch, and `O(\text{delta} + |T_{\text{affected}}|)` incremental write path.**
   - `getSessionStorageMode(db, sessionId)` classifies each indexed session into
     `'self-contained'` (`usf_sessions.turns_stored = 1`) or `'external'`
     (`turns_stored = 0` or absent from `usf_sessions`), decoupling per-session
     storage truth from how the session was ingested or what global indexing
     mode is currently active.
   - `~/.obelisk/settings.json` exposes `"sessionStorageMode": "external" | "self-contained"`
     (default `"external"`, managed via `obelisk config session-storage-mode`):
     - `"external"` keeps local indexing on the lightweight `persist()` hot-table
       path with zero `usf_turns` BLOB storage overhead.
     - `"self-contained"` routes local indexing through `persistSelfContainedUnit()`
       (`@obelisk/core/usf-incremental`), running `provider.parse(unit, prevCursor)`
       under `withTextLimit(Infinity)` and folding delta records against a tiny
       `index_state` tail checkpoint (`__usf_tail__:<unit.key>`) so steady-state
       appends touch only the active tail turn and non-causal background subagent
       or workflow updates patch only affected interior turns in
       `O(|T_j|)` without rewriting suffix turns or changing `PUBLIC_TABLES`.
     - Importing a relocated raw backup of an already indexed local `'external'`
       session matches its opening causal message identity in
       `resolveCollisionScopedSessionId()` and upgrades the session in-place to
       `'self-contained'` without minting a duplicate `<machine_id>:<id>` row.
   - `query.raw(id, opts)` (maintaining `{ text, totalLength, offset, limit, hasMore, visibility } | null`),
     Electron Desktop `db:getMessageFullText`, and `obelisk trace export`
     dispatch strictly on `getSessionStorageMode(db, sessionId)`:
     - `'self-contained'` sessions read exclusively from in-DB `usf_turns`
       (covering `messages.uuid`, `:think` rows, `tool_use_id`, and
       `summaries.id`, plus cross-session child subagent turn stitching on
       export), never falling through to probe `sessions.jsonl_path` on the local
       filesystem or spawning Desktop store-reader workers.
     - `'external'` sessions skip `usf_turns` and read their external provider
       transcript file or store (`providerRegistry.raw()` / targeted
       `withTextLimit(Infinity)` unit re-parse).

5. **Browser-pure external trace interoperability (`@obelisk/core/usf-interop`), standalone raw transcript discovery (`ProviderAdapter.discoverStandalone`), and lossless CLI trace I/O (`@obelisk/core/trace-io`).**
   - Pure RFC 8785 JCS + synchronous FIPS 180-4 SHA-256 (`usf-hash.ts`) and USF
     model/validation (`usf-model.ts`) have zero `node:*` imports so
     `@obelisk/core/usf-interop` (`toAtif`/`fromAtif` for Harbor `ATIF-v1.8` and
     `toHfSts`/`fromHfSts` for Hugging Face streaming `STS-Format`) bundles
     directly in browser viewers as well as Node and Electron.
   - All 13 file- and directory-backed built-in providers (`claude`, `codex`,
     `pi`, `omp`, `deepseek`, `dsbot`, `kimi`, `antigravity`, `antigravity-cli`,
     `codexhost-antigravity`, `copilot`, `kiro`, `minimax`) implement optional
     `ProviderAdapter.discoverStandalone(targetPath)` inside their respective
     provider modules (including sibling Claude `<id>/subagents/` and
     `<id>/workflows/`, Codex `.jsonl.zst` and parent/child rollouts, DeepSeek
     multi-frame `.jsonl.zstd`, Kimi `state.json` + `agents/*/wire.jsonl`, Kiro
     sidecars, and MiniMax compaction `snapshots/`). The four multi-session
     SQLite store providers (`opencode`, `hermes`, `devin`, `zcode`) omit
     `discoverStandalone` and fail closed on standalone file flags with guidance
     to index the store and run `obelisk trace export --source <id>`.
   - `obelisk trace <export | convert | import | view>` supports both external
     interchange formats (`usf`, `atif`, `sts`) and standalone raw provider
     targets (files, session directories, compressed archives, and `stdin (-)`),
     with deterministic `auto` signature detection (defaulting unhinted
     wire-identical clone pairs to upstream `pi`, `deepseek`, and `antigravity`,
     honoring `.omp` / `.dsbot` / `antigravity-cli` path hints, and allowing
     explicit `--from` / `--format` overrides). All non-query CLI additions are
     self-documented via layered `--help` / `-h` without expanding the agent
     retrieval `SKILL.md` surface.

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
