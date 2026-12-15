# Dim (`dim`) Provider Adapter Design Spec

- **Status:** Approved for implementation (D1–D4 and Fixture Path A confirmed).
- **Upstream target:** [`arcships/dim`](https://github.com/arcships/dim) pinned at commit `9a24b6d9c9396f61884c928b1c52924aefc87aee` (native SQLite store format `v65`).
- **Governing Obelisk contracts:** [ADR-0001](adr/0001-parse-core-and-persist-layers.md), [ADR-0007](adr/0007-canonical-transcript-session-detail-seam.md), [USF Spec](usf-spec.md), [CONTRIBUTING.md](../CONTRIBUTING.md), [Adapter Review Gate](../maintainer-skills/adapter-review/SKILL.md).
- **Reference adapters modeled after:** `opencode` (modular read-only SQLite + incremental observation + `requiresCursors`), `hermes` (store gate settle window + column-based schema tolerance + `started_by: 'agent'`), `devin` (branch forest `visible`/`inactive` projection + SQL aggregate fingerprint + hinted exact digest), `pi` & `zcode` (branch/compaction projection + parent-before-child ordering).

---

## 1. Intent, Goals, Non-Goals, and Anti-Goals

### Intent & Why
Dim (`dimcode`) persists every session, timeline branch, tool execution, compaction, and collaborative subagent run in a single local WAL-mode SQLite database (`dimcode.sqlite`) managed by a live Rust daemon (`dim-app-server`). This adapter brings Dim transcripts into Obelisk's canonical store, search index, CLI, and Electron desktop UI while strictly respecting read-only source ownership and zero interference with a running Dim daemon.

### Goals
1. **Pure, read-only SQLite indexing** across both Obelisk runtimes (`node:sqlite` in CLI, `better-sqlite3` in the Electron indexer worker) with zero writes, triggers, pragmas that mutate journal mode, or source-DB locks.
2. **Accurate canonical projection (ADR-0007 + USF)**: direct parse stream and SQLite round-trip produce byte-equivalent `SessionDetail` assemblies, with complete harness attribution (`is_meta` + `harness_kind`), non-lossy textless/cancelled turn handling, accurate token accounting, multi-branch visibility, compaction summaries, and linked collaborative subagent trees.
3. **Incremental, fault-safe discovery**: unchanged stores read zero transcript event payloads; active writes, `SQLITE_BUSY`, permission errors, or interrupted Dim offline migrations fail closed and retain last-good indexed rows without false tombstones.
4. **Full-text `raw()` expansion** backed by `timeline_events.body` inside the Electron indexing worker (never on the main thread).

### Non-Goals
- **PostgreSQL session backend** (`DIM_SESSION_POSTGRES_URL_FILE`): out of scope for local filesystem/SQLite indexing.
- **Decompressing `timeline_content` zstd blobs**: upstream `storage/codec.rs` (`bare_with_snapshot` / `strip`, L894–934) keeps `request.providerId`, `request.modelId`, `request.config`, and `request.metadata` **inline** on `model/call` / `context/prepare`, and only externalizes `request.messages`, `request.tools`, `request.system`, `request.capability_snapshot`, raw provider `response_output` (> 1 KiB on `step/model-content`), and large `data.changes` arrays (> 4 KiB via `storage/arrays.rs`). All conversational events, per-turn model identifiers, streamed/settled assistant parts, tool calls, tool results, compaction replacements, and collaboration events live inline as plain JSON in `timeline_events.body`. The adapter MUST NOT read `timeline_content` or add a zstd dependency.
- **Reconstructing Dim's live prompt/context-window estimator or interactive approval UI**: Obelisk indexes persisted session history, not ephemeral prompt-assembly cache state (`timeline_snapshots`, `provider_*`, `settings_documents`).

### Anti-Goals
- **Never hard-fail on `agent_store_format.version > 65`** when required tables/columns remain readable (per `CONTRIBUTING.md`, version gates must tolerate unknown newer revisions).
- **Never watch `-shm` files** (`dimcode.sqlite-shm` churns on read-only opens and causes feedback loops).
- **Never emit tombstones (`delete-session` / `retractSessionIds`)** when inventory is incomplete, permissions fail (`EACCES`), the store is busy, or an offline cutover journal is present.
- **Never ship hand-crafted synthetic SQLite fixtures** guessing upstream JSON output (see Section 11).

---

## 2. Confirmed Behavioral Decisions

Four behavioral decisions affect canonical IDs, visibility, or indexing scope. All four defaults were reviewed and confirmed prior to implementation.

| # | Decision | Confirmed Behavior | Rejected Alternative(s) | Practical Impact |
| --- | --- | --- | --- | --- |
| D1 | Provider ID, label & default root | **`[Confirmed]`** `id: 'dim'`, `name: 'Dim'`, `vendor: 'Arcships'`, default root = `DIMCODE_HOME` if set, else `~/.dimcode` (stable channel). | `id: 'dimcode'`, or auto-discovering `.dimcode`, `.dimcode-alpha`, and `.dimcode-nightly` together. | Locks `sessions.source`, `dim:...` session ID prefix, and `--provider dim`. Alpha/nightly users can still configure an explicit root override (or multi-root can be added later without changing IDs). |
| D2 | Multi-branch (`timeline_branches`) visibility | **`[Confirmed]`** Active default branch chain (root `main` through current default branch) projects as `visibility: 'visible'`; non-default branch-local events (including `BranchSource::Tool` branches) project as `visibility: 'inactive'`. Only `leader_session_id` collaborative members emit `SubagentRecord`. | Mapping `BranchSource::Tool` branches as inline `SubagentRecord`s attached to `BranchSource::Tool.call_id`. | Aligns with `pi` and `devin`: keeps `message_count` and default transcript focused on the active conversation line while preserving non-default branch tokens and searchable history. |
| D3 | Pre-compaction event visibility | **`[Confirmed]`** Events prior to `context/compaction.retain_from` remain `visibility: 'visible'`; completed compaction emits a `SummaryRecord` (`source: 'compaction'`). | Marking pre-`retain_from` events as `visibility: 'inactive'` (like `pi` / `zcode`). | Matches Dim's own documented Recall contract (`docs/decisions/harness-and-events.md` §2: compaction rewrites model context only, not user/recall history) and matches Obelisk's `claude` / `deepseek` adapters. |
| D4 | `agent_sessions.origin` indexing scope | **`[Confirmed]`** Index all origins (`client`, `acp`, `automation`, `unknown`, `internal`). Member sessions (`leader_session_id IS NOT NULL` or `config.collaborationRole === 'member'`) set `started_by: 'agent'`; leaderless `internal` / `automation` sessions are retained as standalone sessions (`started_by: null`). | Skipping leaderless `origin = 'internal'` sessions (e.g., internal workflow stages without a leader). | Avoids silently hiding real work done in Dim automations or workflow stages; easy to narrow later if noisy in real usage. |

---

## 3. Upstream Ground Truth (`arcships/dim` @ `9a24b6d`)

All paths, table schemas, and JSON field casings below were verified directly against `arcships/dim` commit `9a24b6d9c9396f61884c928b1c52924aefc87aee`.

### 3.1 Storage Layout & Offline Cutover Journal
- **Home directory (`crates/dim-cli/src/args.rs` `default_home()`):**
  1. `DIMCODE_HOME` env var if set and non-empty.
  2. Otherwise `HOME` (POSIX) or `USERPROFILE` (Windows) joined with `.dimcode` (stable), `.dimcode-alpha` (alpha), or `.dimcode-nightly` (nightly).
- **Database file:** `<home>/rust/dimcode.sqlite` (WAL mode, `wal_autocheckpoint=0`, checkpointed explicitly by `dim-app-server`).
- **Offline migration cutover sentinel (`crates/dim-app-server/src/storage/migrate.rs`):** `<dbPath>.migrate-commit` (`dimcode.sqlite.migrate-commit`). When present as a regular file, Dim itself refuses to open the database (`interrupted_cutover`). The Obelisk adapter MUST treat its presence as an active/interrupted migration and fail closed (`RetryableSourceReadError` + `retainSession` + `reportIncompleteInventory`).

### 3.2 Relevant SQLite Tables (Format `v65`, `storage/sqlite.rs`)

Required core tables (adapter cannot project if missing):
- **`agent_sessions`**:
  - `session_id TEXT PRIMARY KEY`
  - `config TEXT NOT NULL` — JSON `SessionConfig`
  - `created_at_ms INTEGER NOT NULL`
  - `leader_session_id TEXT` (nullable FK to `agent_sessions.session_id`; 1-level collaborative team hierarchy)
  - `origin TEXT NOT NULL DEFAULT 'unknown'` (`'client' | 'acp' | 'internal' | 'unknown' | 'automation'`)
- **`timeline_branches`**:
  - `session_id TEXT NOT NULL`, `branch_id TEXT NOT NULL` (`'main'` is root), `info TEXT NOT NULL` (JSON `BranchRecord`), `sequence INTEGER NOT NULL` (branch head)
  - `PRIMARY KEY (session_id, branch_id)`
- **`timeline_events`**:
  - `session_id TEXT NOT NULL`, `branch_id TEXT NOT NULL`, `sequence INTEGER NOT NULL` (> 0), `last_sequence INTEGER NOT NULL` (>= `sequence`), `batch_end INTEGER NOT NULL`, `kind TEXT NOT NULL`, `body TEXT NOT NULL` (plain JSON `Row`), plus indexed metadata columns (`uuid_id`, `event_id`, `request_id`, `turn_id`, `input_id`, `submission_id`, `has_user`, etc.)
  - `PRIMARY KEY (session_id, branch_id, sequence)`

Optional enrichment tables (degrade gracefully if absent in older or future schemas):
- **`session_metadata`**: `(session_id PK, revision INTEGER, title TEXT, title_source TEXT CHECK ('auto'|'manual'))`
- **`session_catalog`**: `(session_id PK, updated_at_ms INTEGER, preview TEXT, cwd TEXT)`
- **`session_worktrees`**: `(session_id, repository, root, subtree, source_cwd)` — `source_cwd` holds the original repository workspace path for managed git worktrees.
- **`session_owners`**: `(session_id PK, agent_id, protocol_version)`
- **`agents`**: `(agent_id PK, profile TEXT, is_default INTEGER, owner_session_id TEXT)` — `profile` stores JSON-serialized `AgentProfile` (`{ "name": "...", "description": "...", ... }`; extract `.name` for `SubagentRecord.agent_type`, falling back to raw text if non-JSON).
- **`agent_store_format`**: `(version INTEGER PRIMARY KEY)` — informational only (currently `65`); NEVER used as a hard upper bound.

### 3.3 Exact JSON Wire Shapes (Watch Serde Casing!)

Dim mixes `camelCase` and `snake_case` across structs. Decoders MUST match the verified casings below:

1. **`agent_sessions.config` (`SessionConfig`, `crates/dim-agent-runtime/src/config.rs` — `camelCase`):**
   ```json
   {
     "cwd": "/path/to/workspace",
     "model": { "providerId": "anthropic", "modelId": "claude-sonnet-4-5" },
     "collaborationRole": "leader",
     "initialTitle": "Optional initial title",
     "interactive": true
   }
   ```
   `collaborationRole` is `"leader"` (default) or `"member"`.

2. **`timeline_branches.info` (`BranchRecord`, `crates/dim-agent-runtime/src/contracts.rs` — `snake_case`):**
   ```json
   {
     "id": "branch-1",
     "parent": "main",
     "branch_point": 14,
     "create_anchor": 15,
     "title": "Investigate timeout"
   }
   ```
   Root branch `"main"` omits `parent`, `branch_point`, `create_anchor`, and `title`.

3. **`timeline_events.body` (`Row` & `WireEvent`, `storage/timeline.rs` & `storage/codec.rs`):**
   - Single event row:
     ```json
     {
       "encoding": "event",
       "record": {
         "event": {
           "id": "...",
           "sequence": 7,
           "create_at": 1730000000000,
           "tags": ["..."],
           "parent_call_id": null,
           "type": "input",
           "name": "message",
           "data": { ... }
         },
         "batch_end": 7
       }
     }
     ```
   - Batched streaming output row (`step/text` or `step/thinking` deltas spanning `sequence..=last_sequence`; **note:** upstream `storage/timeline.rs` hoists `turn_id` and `request_id` out of each inner `records[].event.data` onto the outer `Row::Output` object, so decoders MUST inherit `row.turn_id` and `row.request_id` when unpacking `Row::Output`!):
     ```json
     {
       "encoding": "output",
       "turn_id": "...",
       "request_id": "...",
       "started_at": 1730000000000,
       "records": [
         { "event": { "id": "...", "sequence": 10, "create_at": 1730000000100, "type": "step", "name": "text", "data": { "delta": "Hello" } }, "batch_end": 12 }
       ]
     }
     ```
   - `event.type + "/" + event.name` equals the `timeline_events.kind` column (e.g., `"input/message"`, `"step/model-content"`, `"context/compaction"`).

4. **Event payload casings (`crates/dim-agent-types/src/{events,content,tool,model}.rs`):**
   - **Outer event payloads** (`InputMessageData`, `ModelCallData`, `ModelUsageData`, `ModelContentData`, `ModelOutputEndData`, `ToolUseData`, `ToolResultData`, `ContextCompactionData`, `StopInterruptData`, `BranchCreateData`, `BranchDefaultData`, `CollaborationRequestData`, `CollaborationDeliveredData`, `CollaborationResultData`) are **`snake_case`**.
   - **Nested typed records** are **`camelCase`**:
     - `ModelRequest` (kept inline on `model/call` by `codec.rs` `bare_sqlite`): `providerId`, `modelId` (only `messages`, `tools`, `system`, `capabilitySnapshot` are stripped/externalized into `timeline_content`)
     - `Usage`: `promptTokens`, `completionTokens`, `totalTokens`, `cacheReadTokens?`, `cacheWriteTokens?`, `reasoningTokens?`, `cost?`, `currency?`
     - `CompactionDiagnosticsRecord`: `modelUsage?`, `entriesReplaced`, `durationMs`, `trigger`, `reason`
     - `ToolResult`: `content` (`string | Array<{ type: 'text', text } | { type: 'image', source }>`), `structuredContent?`, `isError?`, `blobRefs?`, `backgroundTask?`, `contextMessages?`, `effects?`
     - `ToolEffect`: `{ kind: 'fileWritten', path }` | `{ kind: 'commandRun', command, exitCode?, signal? }`
     - `ImageSource`: `type` (`'base64' | 'url' | 'file'`), `mediaType`, `fileId?`, `data?`, `url?`
     - `ContentBlock`: `{ type: 'text', text }` | `{ type: 'attachment', text, fileId, name, mediaType?, bytes }` | `{ type: 'image', source }`
     - `MessagePart`: `type` is `snake_case` (`'text' | 'image' | 'tool_use' | 'tool_result' | 'thinking'`), with `tool_use_id` / `is_error` in `snake_case` and `providerMetadata` / `startTime` / `endTime` / `structuredContent` in `camelCase`.
     - `InputBlock`: `{ type: 'raw', text, key?, retire? }` (`kebab-case` tag).

5. **Token Accounting Invariant (`crates/dim-agent-aimux/src/stream.rs` L634–647 & `docs/decisions/context-usage.md`):**
   - `usage.promptTokens` is **already `input_tokens.total`** (inclusive of `cacheReadTokens` and `cacheWriteTokens`).
   - `usage.completionTokens` is **already `output_tokens.total`** (inclusive of `reasoningTokens`).
   - **NEVER add `cacheReadTokens`, `cacheWriteTokens`, or `reasoningTokens` onto `promptTokens` / `completionTokens`** (doing so would double-count; unlike OpenCode's v2 token schema).
   - If multiple `model/usage` events appear for the same `request_id`, **the last event supersedes earlier ones** (never sum within one `request_id`).

6. **Runtime Markup Invariant (`crates/dim-agent-types/src/markup.rs`):**
   - Exact 24 tag names:
     `dim-agent-approval`, `dim-agent-approval-ended`, `dim-agent-message`, `dim-agent-report`, `dim-branch-ended`, `dim-branch-idle`, `dim-branch-line`, `dim-branch-lines`, `dim-branch-message`, `dim-branch-parent`, `dim-digest`, `dim-event`, `dim-event-guide`, `dim-goal`, `dim-hooks`, `dim-notification`, `dim-rule`, `dim-scheduler`, `dim-shell-input`, `dim-skill`, `dim-state`, `dim-summary`, `dim-thread`, `dim-workflow`.
   - A text block matches a marker iff it starts with `<${marker}` immediately followed by `>` or Unicode whitespace (`/\s/` — matching Rust's `char::is_whitespace`, noting U+FEFF is NOT whitespace while U+0085 IS).
   - Inside `input.user.content`: **index `0` is NEVER runtime context** even if the user literally typed `<dim-skill ...>`; only blocks at `index > 0` are checked (`runtime_element(index, text)`).
   - Inside `input.blocks` (`InputBlock::Raw`): **every block is ALWAYS harness-injected** (`operator: false`) at any index; `element(text)` classifies which `<dim-*>` marker it carries.

---

## 4. Module Architecture & Public Contract

Split the adapter into 5 cohesive modules under `packages/core/src/providers/` following `opencode`'s separation of concerns, with `dim.ts` as the sole public facade:

| File | Responsibility |
| --- | --- |
| `packages/core/src/providers/dim.ts` | Public facade (`createDimProvider`, `DimDatabaseOpener`, `defaultDimRoot`). Wires `discover()`, `parse()`, `watchTargets()`, `watchHints()`, `sessionUnitKey()`, `raw()`. |
| `packages/core/src/providers/dim-identity.ts` | Root & DB path resolution (`DIMCODE_HOME`, `~/.dimcode`, `~` expansion), `storeHash`, canonical session IDs, unit key encoding/decoding (`lastIndexOf('#dim:')`), store control unit key. |
| `packages/core/src/providers/dim-source.ts` | Read-only SQLite opening (`node:sqlite` lazy dynamic import + injected opener), `.migrate-commit` guard, `PRAGMA table_info` schema probe, `BEGIN ... COMMIT` snapshot helper, physical stat + settle-window store gate, session inventory & lightweight SQL fingerprints, exact content digest verification, parent-before-child topological ordering. |
| `packages/core/src/providers/dim-decode.ts` | Decoding `SessionConfig`, `BranchRecord`, `Row::Event`/`Row::Output`, default branch resolution, branch ancestor chain assembly, input lifecycle state resolution (`consumed`/`withdraw`/`deleted`), model request folding (`foldOutputParts` with `step/model-content` override), `<dim-*>` markup classification. |
| `packages/core/src/providers/dim-project.ts` | Pure projection of decoded session timelines into `TranscriptRecord` streams (`SessionRecord`, `MessageRecord`, `ToolCallRecord`, `ToolResultRecord`, `SummaryRecord`, `SubagentRecord`), deterministic UUID/ID generation, token normalization, `raw()` body formatting. |

### Public Adapter Descriptor & Opener
```ts
export type DimDatabaseOpener = (dbPath: string) => DimSqliteDb;

export interface DimProviderOptions {
  rootDir?: string;
  homeDir?: string;
  openDatabase?: DimDatabaseOpener;
}
```
- **Descriptor** (`[Proposed Default]` for D1):
  - `id: 'dim'`
  - `name: 'Dim'`
  - `vendor: 'Arcships'`
  - `defaultRoot: defaultDimRoot(homeDir)` (`DIMCODE_HOME` if non-empty, else `join(resolvedHome, '.dimcode')`)
  - `color`: unused hex color in palette (builder chooses e.g. `#ec4899` or `#22c55e`; none of the 17 existing providers use either)
- **`indexVersionMarker`**: `'__dim_canonical_transcript_v1__'`
- **Default CLI opener**: lazy dynamic `require` / `import` of `['node', 'sqlite'].join(':')` (`DatabaseSync` with `{ readOnly: true, timeout: 500 }`) so Electron/Rollup bundlers never statically hoist `node:sqlite` (matching `devin.ts`, `zcode.ts`, `opencode-source.ts`).

---

## 5. Root Resolution, Identity, Unit Keys, and Watching

### 5.1 Root & Store Resolution
- Precedence: explicit `rootDir` option -> `process.env.DIMCODE_HOME` (trimmed, non-empty) -> `join(homeDir ?? homedir(), '.dimcode')`.
- Expand leading `~` and normalize via `path.resolve(...)`; persisted settings reject relative paths via existing `provider-settings.ts` validation.
- Resolve the SQLite path as `normalize(resolve(rootDir, 'rust', 'dimcode.sqlite'))` (if `rootDir` itself ends with `dimcode.sqlite`, accept `normalize(resolve(rootDir))` directly).
- **Logical normalized path (no `realpathSync` in identity or watch targets)**: matching all four sibling SQLite adapters (`opencode`, `hermes`, `devin`, `zcode` — see `zcode.ts:260–264`), `canonicalDbPath` and `storeHash` MUST use the normalized configured path (`normalize(resolve(dbPath))`), NOT `realpathSync`. This keeps `watchTargets()` free of synchronous I/O on Electron's main thread (`app/src/main/index.ts`), keeps `changedPaths` matching consistent across symlinked roots, and prevents symlink retargets from tombstoning old session IDs while suppressing re-indexing.
- **File validation**: inside worker/CLI `discover()`, `parse()`, and `raw()`, validate `dbPath` via `statSync` (rejecting directories/non-regular targets as inaccessible).

### 5.2 Canonical Identity & Unit Keys
- **`storeHash`**: first 12 hex chars of `SHA-256(canonicalDbPath)` (matching `opencode` / `zcode` store scoping so separate `DIMCODE_HOME` stores never collide).
- **Canonical Session ID**: `dim:${encodeURIComponent(rawSessionId)}:${storeHash}`.
- **Session Unit Key**: `${canonicalDbPath}#dim:${encodeURIComponent(rawSessionId)}`.
  - Decoding MUST use `unitKey.lastIndexOf('#dim:')` so directory paths containing `#` decode unambiguously.
- **Store Observation Control Unit Keys** (recordless, `sessionId: ''`, matching `opencode-identity.ts` so `readRecentTranscriptHints`'s `NOT LIKE '__%'` filter skips control rows):
  - Observation key: `__dim_observation_v1__:${storeHash}` — stores `{ store, inventory, revision, observedAtMs, pending }`.
  - Bounded proof key: `__dim_observation_proof_v1__:${storeHash}` — stores `0:0:dim-observation-proof-v1:${sha256(observationCursor)}` with `requiresCursors: [{ key: observationKey, cursor: observationCursor }]`.
- **`sessionUnitKey(session)`**: returns `${canonicalDbPath}#dim:${encodeURIComponent(rawSessionId)}` derived from `session.jsonlPath` (which stores the session unit key `${canonicalDbPath}#dim:${encodeURIComponent(rawSessionId)}` matching `opencode` and `devin`, so `sessionUnitKey` is identity and `raw()` parses and scopes `dbPath` via `decodeDimUnitKey`).

### 5.3 Watch Targets & Watch Hints
- **`watchTargets(configuredRoot)`**:
  ```ts
  [
    { kind: 'file', path: dbPath },
    { kind: 'file', path: `${dbPath}-wal` },
  ]
  ```
  - **NEVER** watch `${dbPath}-shm`.
- **`watchHints(unitKey)`**: for any session unit key belonging to this provider's configured `dbPath` (`decodeDimUnitKey(unitKey)?.dbPath === dbPath`), return `[dbPath, `${dbPath}-wal`]`; otherwise `[]`.

---

## 6. Discovery, Schema Tolerance, Incremental Fingerprinting, and Fault Safety

### 6.1 Fail-Closed Guards
Before querying SQLite:
1. Check `${dbPath}.migrate-commit` via `statSync`:
   - If present -> call `ctx.reportIncompleteInventory({ path: dbPath, error: 'dim offline migration cutover in progress' })`, call `ctx.retainSession(id)` for every indexed session belonging to `dbPath`, and return `[]`. (In `parse()`, throw `RetryableSourceReadError`.)
   - If `statSync` fails with anything other than `ENOENT` (e.g. `EACCES`) -> fail closed the same way.
2. Check `dbPath` via `statSync`:
   - `ENOENT` / `ENOTDIR` -> matching all sibling SQLite adapters (`devin.ts:273–279`, `opencode.ts:208–214`, `hermes.ts:1253`, `zcode.ts:300–305`), **never tombstone from a missing database file**. If any indexed sessions already exist for `dbPath`, call `ctx.reportIncompleteInventory({ path: dbPath, error: 'Dim store is unavailable' })`, call `ctx.retainSession(id)` for each scoped session, and return `[]`; if no indexed sessions exist for `dbPath`, return `[]` silently.
   - `EACCES` / non-regular file -> fail closed (`reportIncompleteInventory` + `retainSession` all scoped sessions + return `[]`).
   - Individual session tombstones are ONLY emitted when `dbPath` opens cleanly with a complete inventory and a previously indexed `session_id` is absent from `agent_sessions` (and re-verified absent inside `parse()`).

### 6.2 Shape-Based Schema Validation (Forward Tolerance)
Inside a read-only `BEGIN` transaction:
- Inspect tables and columns via `PRAGMA table_info(<table>)`.
- **Required tables & columns**:
  - `agent_sessions`: `session_id`, `config`, `created_at_ms` (`leader_session_id`, `origin` optional-tolerated for older snapshots, default `null` / `'unknown'`).
  - `timeline_branches`: `session_id`, `branch_id`, `info`, `sequence`.
  - `timeline_events`: `session_id`, `branch_id`, `sequence`, `last_sequence`, `kind`, `body`.
- **Optional enrichment tables**: `session_metadata`, `session_catalog`, `session_worktrees`, `session_owners`, `agents`. Each is probed independently and queried only when its expected columns exist.
- **Format version policy**: `agent_store_format.version` may be recorded in diagnostics/cursor metadata, but **versions > 65 are accepted** so long as required tables/columns exist and rows decode cleanly. If required tables are missing (e.g. 0-byte or uninitialized DB), fail closed (`reportIncompleteInventory` + `retainSession`).

### 6.3 Physical Store Gate & Settle Window (Hermes + OpenCode Pattern)
- Open the read-only DB and run a cheap read query (`SELECT 1 FROM sqlite_master LIMIT 1`) **before** sampling physical file stats (`statSync` on `dbPath` and `${dbPath}-wal`), ensuring SQLite's read-only WAL coordination is initialized before observing `mtimeNs`/`size` (preventing false change loops on first open; matching `opencode.ts:223–228`).
- Capture `StorePhysicalStat` (`identity`: `dev`/`ino`/`birthtimeNs` of `dbPath`; `stamp`: `size`/`mtimeNs`/`ctimeNs` of `dbPath` + optional `${dbPath}-wal`).
- **Settle window (`STORE_GATE_SETTLE_MS = 2000`)**: the store gate short-circuits discovery before scanning `agent_sessions` / `timeline_events` aggregates ONLY when:
  1. `!ctx.force && ctx.readMode !== 'strict' && !ctx.snapshotRequired`
  2. `ctx.changedPaths` does not mention `dbPath` or `${dbPath}-wal`
  3. Prior `#dim-store` cursor exists with `pending.length === 0`, matches `StorePhysicalStat` (`identity` + `stamp`), AND `now - prior.observedAtMs >= STORE_GATE_SETTLE_MS` (prevents certifying coarse-clock same-tick in-place rewrites)
  4. All currently indexed sessions for `dbPath` have intact cursors with `state.revision >= prior.revision`.
- When the store gate hits -> return `[]` (**zero SQL queries against session or event tables**).

### 6.4 Per-Session Incremental Fingerprinting & Observation-First Proof (OpenCode + Devin Pattern)
When the store gate misses (or `changedPaths` / `strict` / `force` / unsettled stamp applies):
1. In a single read-only `BEGIN ... COMMIT` transaction, read lightweight session inventory & aggregate stats (**zero `timeline_events.body` reads**):
   - Session headers (`agent_sessions` LEFT JOIN `session_metadata`, `session_catalog`, `session_worktrees`, `session_owners`, `agents`).
   - Branch heads (`SELECT session_id, branch_id, sequence, octet_length(info) FROM timeline_branches ORDER BY session_id, branch_id`).
   - Per-session event aggregates (`SELECT session_id, COUNT(*), MAX(sequence), MAX(last_sequence), SUM(octet_length(body)) FROM timeline_events GROUP BY session_id`).
2. Compute `fastFingerprint` per session from:
   - `config`, `created_at_ms`, `leader_session_id`, `origin`
   - `metadata.revision`, `metadata.title`, `catalog.updated_at_ms`, `catalog.cwd`, `worktrees` (`source_cwd` list), `owner.agent_id`, `agent.profile`
   - Sorted `(branch_id, sequence, infoBytes)` tuples
   - Event aggregate `(count, maxSeq, maxLastSeq, sumBodyBytes)`
   - **`parentSignature`** (for member sessions): whether `leader_session_id` exists in the current inventory + leader's `fastFingerprint` (so any leader edit, deletion, restoration, or new `collaboration/*` delivery forces member replay to refresh the member-owned `SubagentRecord`!).
3. **Observation-first schedule & `pending` durability (`opencode.ts:265–366`)**:
   - Compute `inventory = sha256(sorted [session_id, fastFingerprint])`, `store = { identity, stamp, schema }`, and `observationChanged = prior === null || prior.inventory !== inventory || store differs`.
   - Compute monotonic `revision = max(prior?.revision ?? 0, maxSessionStateRevision) + (observationChanged ? 1 : 0)`.
   - Carry forward any unfinished `prior.pending` entries whose session cursor still has `state.revision < work.revision`.
   - Detect **`unexplainedWrite`**: `prior !== null && prior.inventory === inventory && prior.store.identity === store.identity && prior.store.schema === store.schema && prior.store.stamp !== store.stamp` (e.g., an equal-length in-place mutation that kept `fastFingerprint` identical).
   - For each session sorted **topologically (leaders before members)**:
     - Mark `changed` if `state === null`, `store.identity`/`schema` changed, `state.fastFingerprint !== fastFingerprint`, `outstanding?.mode === 'replay'`, `ctx.force`, OR (`isMember && changedRawIds.has(leaderSessionId)` — **leader-triggered member cascade**, ensuring `persist.ts:237` `DELETE FROM subagents WHERE session_id = leader` is immediately repopulated by the member!).
     - Mark `reconcile` if `!changed && (unexplainedWrite || outstanding?.mode === 'reconcile' || ctx.readMode === 'strict' || prior === null)`.
     - Record `{ id, revision, mode: reconcile ? 'reconcile' : 'replay' }` in `pending`.
     - `changed` units carry `retractSessionIds: [sessionId]` (full replay). `reconcile` units omit `retractSessionIds`: inside `parse()`, they compute the exact byte-framed SHA-256 `contentDigest` across the session's rows; if `contentDigest === state.contentDigest`, they yield **zero records** and only advance the cursor's `revision`/`store`; if `contentDigest` differs, they emit `{ kind: 'delete-session', sessionId }` followed by the full re-projected transcript!
   - Append verified **tombstone units** (`retractSessionIds: [indexed.sessionId]`) for previously indexed sessions belonging to `dbPath` that are absent from the complete `liveSessionIds` inventory. Inside `parse()`, each tombstone re-opens `dbPath` read-only, verifies `.migrate-commit` is absent, verifies the session row is still absent from `agent_sessions`, and throws `RetryableSourceReadError` if the session reappeared or the DB is busy/unreadable.
   - **Prepend recordless observation units (compatible with `provider-indexing.ts:449–453` exact-equality `requiresCursors`):**
     - Whenever `observationChanged || units.length > 0`, serialize `observationCursor` (`{ store, inventory, revision, observedAtMs, pending }`) and compute `proofCursor = '0:0:dim-observation-proof-v1:' + sha256(observationCursor)` — both known deterministically inside `discover()`!
     - Attach `requiresCursors: [{ key: proofKey, cursor: proofCursor }]` to every session and tombstone unit.
     - Prepend `[observationUnit (#dim-store), proofUnit (#dim-store-proof, requiresCursors: [{ key: observationKey, cursor: observationCursor }])]` to the front of `units`.
4. **Contention & Mid-Flight Changes**:
   - Any `SQLITE_BUSY`, `SQLITE_LOCKED`, `SQLITE_IOERR`, `.migrate-commit` appearance, or mid-parse `fastFingerprint` / `StorePhysicalStat` mismatch throws `RetryableSourceReadError(dbPath, reason)` so Obelisk retries on the next pass (via persisted `pending`) without dropping indexed rows.

---

## 7. Branch Resolution & Timeline Decoding (`dim-decode.ts`)

### 7.1 Default Branch & Active Chain Resolution
Mirrors `storage/catalog.rs` (`SQLITE_THREAD_DEFAULT_PROBE_SQL`) and `dim-agent-capabilities/src/narrative.rs`:
1. Parse all `timeline_branches` rows for the session into a map `branchId -> { info: BranchRecord, head: sequence }`.
2. Determine `defaultBranchId`:
   - Scan `main` events for the highest `sequence` with `kind === 'branch/default'` (`defaultSeq`) and the highest `sequence` with `kind === 'session/forked'` (`forkSeq`).
   - If `defaultSeq > (forkSeq ?? 0)` and `event.data.branch` exists in the branch map, `defaultBranchId = event.data.branch`; otherwise `defaultBranchId = 'main'`.
3. Reconstruct the **active chain** from `defaultBranchId` back to `'main'`:
   - Start at `(branch = defaultBranchId, maxSeq = branches[defaultBranchId].head)`.
   - Follow `parent = info.parent`, `maxSeq = info.branch_point ?? branches[parent].head` until `branch === 'main'` or `parent` is missing (guard with a `visited` set against corrupt cycles).
   - Reverse to produce ordered segments `[(main, 1..=cut_1), (b_1, 1..=cut_2), ..., (defaultBranchId, 1..=head)]`.
4. **Visibility classification** (`[Proposed Default]` for D2):
   - Every event inside an active-chain segment has base visibility `'visible'`.
   - Every remaining event stored in any branch outside the active-chain segments (including events on `main` after `cut_1` when `defaultBranchId !== 'main'`, and all non-default branches) has base visibility `'inactive'`.
   - Deterministic branch traversal order for projection: active-chain segments in causal order first, followed by remaining non-default branch segments ordered by `(create_anchor ?? Infinity, branch_id)`.

### 7.2 Unpacking `timeline_events.body` & `parent_call_id`
- For each row ordered by `(branch_id, sequence ASC)`:
  - Parse JSON `body`:
    - `encoding === 'event'` -> yield `[row.record.event]`.
    - `encoding === 'output'` -> yield `row.records.map(r => r.event)` in array order.
    - Unknown encoding or malformed JSON -> skip row gracefully (do not crash the entire session) unless the entire session has zero decodable events and corrupt rows, in which case record diagnostic.
- **`parent_call_id` scoping (`events.rs` L1408–1414)**:
  - Events with non-null `parent_call_id` are sub-step telemetry emitted inside a parent tool call (e.g., codemode inner steps); Dim's own `context_flags()` explicitly excludes them from branch context `(false, false)`.
  - `[Proposed Default]`: Ignore `parent_call_id != null` events for top-level message/tool projection so they do not duplicate or pollute top-level turns (their final effect surfaces through the enclosing tool's `step/tool-result`). Still preserve them verbatim if ever queried via `raw()` by exact sequence.

### 7.3 Input Lifecycle (`input/message`, `consumed`, `withdraw`, `deleted`)
- Track per-branch `input_id` (the `event.id` of an `input/message`):
  - `input/consumed { input_id }` -> marks input as consumed (active).
  - `input/deleted { input_id }` -> marks unconsumed input as deleted.
  - `input/withdraw { input_id, steer? }` -> marks original `input_id` as withdrawn. Note: if `steer` is present and later materialized as its own `input/message`, avoid duplicating; if a withdrawn input was never consumed before withdrawal/deletion, project it with `visibility: 'inactive'` (never silently drop operator-typed text, but keep it off the active `visible` transcript and `message_count`).
  - Inputs without a matching `input/withdraw` or `input/deleted` (including in-flight queued inputs at the tail of an active session) inherit the branch's base visibility (`'visible'` on active chain).

### 7.4 Model Request Folding (`foldOutputParts` Semantics)
Within each branch, group model output events by `request_id` (ordered by first appearance sequence):
1. `model/call`: capture `model` directly from the inline `data.request.providerId` / `data.request.modelId` fields (verified inline in `codec.rs` `bare_sqlite`, L894–934; see Section 12 on exact `model` string normalization aligned with `opencode` / `pi` / `devin`).
2. Streaming deltas (`step/thinking`, `step/text`, `step/tool-use`): accumulate ordered parts (`thinking` chunks merged across adjacent thinking deltas, `text` chunks merged across adjacent text deltas, `tool_use` calls recorded by `call.id`).
3. **`step/model-content`**: when present for `request_id`, **replaces** all earlier streamed `thinking` / `text` / `tool_use` parts for that `request_id` with `data.content: MessagePart[]` (exact match to `history.rs` `fold_output_parts`).
4. **`model/usage`**: store `{ inputTokens: Math.round(usage.promptTokens), outputTokens: Math.round(usage.completionTokens) }`, overwriting any earlier `model/usage` for the same `request_id` (per `context-usage.md`).
5. **`step/model-output-end`**: record terminal outcome (`completed`, `failed`, `cancelled`).
   - If `status === 'failed'` or `'cancelled'` and `step/model-content` never arrived, keep the folded streaming deltas (and even if zero deltas arrived, if `model/usage` exists, still emit a textless assistant `MessageRecord` with `text: null, content_type: 'unknown'` so token usage is never lost!).
   - If `status === 'failed'`, also emit a companion harness error message (`is_meta: 1, harness_kind: 'error'`) with the failure summary (`failure?.reason ?? error`, falling back to `presentation?.reason`).

---

## 8. Canonical Transcript Projection & USF Mapping (`dim-project.ts`)

### 8.1 Deterministic Identifiers (Global PK Safety)
Because Obelisk's `messages.uuid`, `tool_calls.id`, `tool_results.tool_use_id`, `summaries.id`, and `subagents.agent_id` are **table-wide `PRIMARY KEY`s**:
- Zero-pad sequence numbers with `String(seq).padStart(6, '0')` (or wider if `seq >= 1_000_000`) so lexical order matches causal order.
- **Message UUID**: `${sessionId}:b:${encodeURIComponent(branchId)}:s:${pad6(seq)}:${partTag}`
  - Examples of `partTag`: `user`, `meta:${idx}`, `asst`, `asst:thinking` (attached reasoning sibling of `asst` — see `session-detail.ts:273`), `toolres:${idx}`, `err`, `int`.
- **Tool Call ID**: `${sessionId}:b:${encodeURIComponent(branchId)}:tc:${encodeURIComponent(rawCallId)}` (append `:${dupIndex}` only if the same `rawCallId` repeats within the same branch).
- **Tool Result `tool_use_id`**: resolves to the exact scoped Tool Call ID in the same branch (or ancestor segment on the same chain); if an orphan `step/tool-result` has no prior call, synthesize `${sessionId}:b:${encodeURIComponent(branchId)}:tc:${encodeURIComponent(rawCallId)}`.
- **Summary ID**: `${sessionId}:b:${encodeURIComponent(branchId)}:summary:${pad6(seq)}`.
- **Subagent `agent_id`**: canonical child session ID `dim:${encodeURIComponent(memberSessionId)}:${storeHash}`.

### 8.2 Event-to-Record Mapping Table

| Dim Event / Data | Obelisk Record(s) | Key Field Rules |
| --- | --- | --- |
| `input/message` — operator blocks in `user.content` (index `0`, plus any `index > 0` NOT matching `<dim-*>`) | `MessageRecord` | `role: 'user'`, `type: 'user'`, `is_meta: 0`, `harness_kind: null`. Join `text` and `attachment` texts with `\n`; if only `image` block(s) exist -> `text: null, content_type: 'unknown'`; else `content_type: 'text'`. |
| `input/message` — `<dim-*>` runtime blocks in `user.content` (`index > 0`) AND every block in `input.blocks` (`InputBlock::Raw`) | One `MessageRecord` per block (or grouped by tag) | `role: 'user'`, `type: 'user'`, `is_meta: 1`, `harness_kind` from Section 8.3 table, `skill` extracted from `<dim-skill name="...">` when present. |
| Folded model request (`model/call` .. `step/model-content` / deltas + `model/usage`) | 0..1 thinking `MessageRecord` + 0..1 response `MessageRecord` + 0..N `ToolCallRecord` | Preserves reasoning on mixed turns (`session-detail.ts:263–309`, matching `devin` / `opencode` / `zcode`):<br>1. **Thinking + (text or tool calls)**: emit a separate `MessageRecord` with `uuid: `${asstUuid}:thinking``, `parent_uuid: asstUuid` (so `session-detail.ts:271–277` deterministically attaches `_thinking` even under equal timestamps), `type: 'assistant'`, `role: 'assistant'`, `content_type: 'thinking'`, `text: trunc(joinedThinking)`, `input_tokens: null`, `output_tokens: null`, plus the main `asstUuid` `MessageRecord` carrying `model`, `input_tokens`, `output_tokens`, and `content_type: 'text'` (if text parts exist, `text: trunc(joinedText)`) or `'tool_use'` (if tool-only, `text: null`).<br>2. **Thinking-only** (no text, no tool calls): emit ONE `MessageRecord` (`uuid: asstUuid`, `content_type: 'thinking'`, `text: trunc(joinedThinking)`) carrying `model`, `input_tokens`, `output_tokens`.<br>3. **No thinking**: emit ONE `MessageRecord` (`uuid: asstUuid`) with `content_type: 'text'` / `'tool_use'` / `'unknown'` (when cancelled/empty with `model/usage`, `text: null`) carrying `model`, `input_tokens`, `output_tokens`.<br>Emit one `ToolCallRecord` per `tool_use` part (`message_uuid: asstUuid`, `input_json: truncJson(call.input) ?? '{}'`, `presentation: 'default'`). |
| `step/tool-result` (`results[]`) | `MessageRecord` (`content_type: 'tool_result'`) + 1 `ToolResultRecord` per entry (+ optional `is_meta: 1` for `contextMessages`) | `MessageRecord`: `role: 'user'`, `type: 'user'`, `text: null`, `content_type: 'tool_result'`, `is_meta: 0`, `harness_kind: null` (matches `assertHarnessConformance()` exemption for `content_type === 'tool_result'`). `ToolResultRecord`: `content: trunc(flattenToolContent(result.content))`, `is_error: result.isError ? 1 : 0`, `file_path`: first `ToolEffect::FileWritten.path` if present, else `null`. If `result.contextMessages` is non-empty, emit companion `MessageRecord` (`is_meta: 1`, `harness_kind: 'attachment'`). |
| `context/compaction` (`status === 'completed'`) | `SummaryRecord` | `source: 'compaction'`, `content: trunc(extractCompactionSummary(replacement))`, `visibility: branchBaseVisibility`, `input_tokens: usage?.input ?? null`, `output_tokens: usage?.output ?? null` (explicit `null` when absent for ADR-0007 round-trip parity!). |
| `stop/interrupt` | `MessageRecord` | `role: 'system'`, `type: 'system'`, `is_meta: 1`, `harness_kind: 'interruption'`, `text: trunc(reason)` (or `'[interrupted]'`), `content_type: 'text'`. |
| `step/model-output-end` (`status === 'failed'`) | `MessageRecord` | `role: 'system'`, `type: 'system'`, `is_meta: 1`, `harness_kind: 'error'`, `text: trunc(failureSummary)`, `content_type: 'text'`. |
| `collaboration/request` + `collaboration/delivered` (`status: 'ok'`) + `collaboration/result` | `SubagentRecord` (owned and emitted completely by the member session unit — see Section 8.4) | `agent_id = canonicalMemberSessionId`, `session_id = canonicalLeaderSessionId`, `parent_tool_use_id = scopedLeaderToolCallId` (from the **first** `collaboration/request` that spawned/bound that `memberSessionId`, so multi-turn reuse via `target.kind === 'member'` stays pinned to the spawn call), `agent_type = agentProfile`, `description = trunc(title ?? prompt)`, `duration_ms`, `total_tokens`. |
| Pure telemetry / lifecycle events (`turn/start`, `turn/end`, `context/prepare`, `context/budget`, `context/configured`, `context/scope`, `step/model-start`, `step/tool-use-start`, `step/tool-call`, `step/tool-start`, `step/tool-completed`, `branch/start`, `branch/resume`, `approval/*`, `permission/changed`, `exec/*`, `prompt/*`) | No standalone record | Used only as timestamp / state signals (`turn/end` can populate `MessageTurnDurationRecord` if paired cleanly with `turn/start`, optional for builder). |

### 8.3 Complete `<dim-*>` Runtime Tag -> `HarnessKind` Mapping

Every runtime block (`user.content[index > 0]` matching `markup::runtime_element`, and every `input.blocks[]` entry) emits `is_meta: 1` with `harness_kind` assigned deterministically:

| `<dim-*>` Tag(s) | `harness_kind` | Notes |
| --- | --- | --- |
| `dim-skill` | `'skill'` | Parse `name="..."` attribute (unescaping XML entities) into `MessageRecord.skill`. |
| `dim-summary`, `dim-digest` | `'compaction'` | Compaction digest/summary blocks when injected as input blocks. |
| `dim-shell-input` | `'command'` | User/runtime shell command injection (`!cmd`). |
| `dim-notification`, `dim-event`, `dim-event-guide`, `dim-scheduler`, `dim-branch-idle`, `dim-branch-ended` | `'notification'` | Background exec completion, IM/external events, scheduled runs, branch status notices. |
| `dim-agent-report`, `dim-agent-message`, `dim-branch-message` | `'result'` | Subagent/branch reports and cross-agent messages delivered back into context. |
| `dim-hooks`, `dim-rule`, `dim-state`, `dim-goal`, `dim-branch-line`, `dim-branch-lines`, `dim-branch-parent`, `dim-agent-approval`, `dim-agent-approval-ended` | `'reminder'` | Hooks, project rules, date/env state, goals, branch roster/context reminders. |
| `dim-thread` | `'attachment'` | Cross-session thread reference injected into context. |
| `dim-workflow` | `'task'` | Workflow stage / run instruction or report injection. |
| Unrecognized `InputBlock::Raw` (no `<dim-*>` prefix) | `'other'` | Guaranteed non-null `harness_kind` for `assertHarnessConformance()`. |

### 8.4 Collaborative Subagents (`leader_session_id` & `started_by`)
Because `persist.ts:237` executes `DELETE FROM subagents WHERE agent_id=? OR session_id=?` on every `retractSessionIds` full-session replacement, splitting `SubagentRecord` fields across leader and member parses would cause either replay to wipe the other side's columns to `NULL`. Instead, matching `opencode` and `hermes`, **the member session unit owns the complete `SubagentRecord`**:
- **Leader session parse**:
  - Projects the leader's own timeline and tool calls (including the collaboration tool call whose scoped ID is `${leaderSessionId}:b:${branchId}:tc:${encodeURIComponent(callId)}`).
  - Does **not** emit `SubagentRecord` (preserving standalone leader ADR-0007 direct-vs-persisted parity).
- **Member session parse** (`leader_session_id != null` or `config.collaborationRole === 'member'`):
  - Emits its own standalone `SessionRecord` with `started_by: 'agent'`, and sets `is_sidechain: 1` and `agent_id: canonicalMemberSessionId` on all of its `MessageRecord`s (matching `opencode-project.ts`).
  - When `leader_session_id` exists in the same SQLite snapshot, queries the leader's `collaboration/request`, `collaboration/delivered` (`status === 'ok'`), and `collaboration/result` rows (using `WHERE session_id = ? AND kind IN (...)`, zero full-leader scan) plus `session_owners`/`agents` in the same read-only transaction to resolve the **first** spawn `call_id` (preserving spawn link on multi-turn `target.kind === 'member'` reuse), `agent_type` (`agents.profile` / target profile), and `description` (`title ?? prompt`).
  - Emits ONE complete `SubagentRecord` carrying `agent_id = canonicalMemberSessionId`, `session_id = canonicalLeaderSessionId`, `parent_tool_use_id = leaderScopedToolCallId`, `agent_type`, `description`, `duration_ms` (from member `started_at`..`ended_at` when non-negative), and `total_tokens` (sum of member `input_tokens + output_tokens`).
- **Leader-triggered member cascade** (Section 6.4): whenever a leader session replays, `discover()` forces every live member with `leader_session_id === leader` to replay after it in the same pass (and includes leader `fastFingerprint` in `parentSignature`), so `retractSessionIds: [leaderSessionId]` never leaves a leader missing its `subagents` rows.

### 8.5 Tool `file_path` Extraction
- For `ToolCallRecord`:
  - Built-in Dim workspace tools (`read`, `write`, `edit`, `glob`, `grep`): extract string `input.path` (resolving relative paths against session `cwd` only if Obelisk's shared `extractToolFilePath` does so — reuse `extractToolFilePath` from `packages/core/src/parsing.ts` plus explicit `path` check for `read`/`write`/`edit`/`glob`/`grep`).
  - For `ToolResultRecord`: if `result.effects` contains `{ kind: 'fileWritten', path }`, populate `file_path` with `path`.

### 8.6 `SessionRecord` Precedence & ADR-0007 Parity
- `id`: `dim:${encodeURIComponent(rawSessionId)}:${storeHash}`
- `title`: first non-empty trimmed string among:
  1. `session_metadata.title`
  2. `config.initialTitle`
  3. `session_catalog.preview`
  4. First `'visible'`, `is_meta === 0`, `role === 'user'` message text (truncated to title length)
  5. `null`
- `cwd` (placed on every `MessageRecord.cwd` so Obelisk's `refreshSessionProjectPaths` derives `sessions.project_path` canonically):
  1. `session_worktrees.source_cwd` (first non-empty `source_cwd` for `session_id`, ordered deterministically by `(repository, root)`)
  2. `config.cwd`
  3. `session_catalog.cwd`
  4. `null`
- `project`: `null` (or slug derived only when standard; `project_path` is owned by `persist.ts` via `MessageRecord.cwd`).
- `started_at`: ISO-8601 UTC from `created_at_ms` (falling back to earliest event `create_at`).
- `ended_at`: ISO-8601 UTC from `max(session_catalog.updated_at_ms, latestEvent.create_at, created_at_ms)`.
- `git_branch`: `null` (Dim does not store git branch name in SQLite; verified across all tables).
- `version`: `agent_store_format.version != null ? `format-${version}` : null` (or `null` if table absent).
- `message_count`: exact count of emitted `MessageRecord`s with `visibility === 'visible'` (including visible `content_type: 'thinking'` records, matching `devin.ts:540`, `opencode-project.ts`, and `zcode.ts`; excluding `'inactive'` and `'hidden'`).
- `countMode`: `'total'` (every parse replays the complete session).
- `jsonl_path`: `${canonicalDbPath}#dim:${encodeURIComponent(rawSessionId)}` (unit key, matching `opencode` and `devin`).
- `source`: `'dim'`.
- `started_by`: `'agent'` when `leader_session_id != null || config.collaborationRole === 'member'`, else `null`.
- **ADR-0007 parity checklist**:
  - Use `trunc()` / `truncJson()` (`sliceText`) everywhere so lone UTF-16 surrogates are never introduced.
  - Every `SummaryRecord` explicitly sets `visibility`, `input_tokens` (`number | null`), and `output_tokens` (`number | null`).
  - Every `MessageRecord` explicitly sets `harness_kind` (`HarnessKind | null`) and `is_sidechain` (`0 | 1`).
  - `parent_uuid` forms a valid causal chain within each branch (and connects branch root to the parent branch's `branch_point` message when projected).

---

## 9. `raw()` Full-Text Expansion & Electron Worker Wiring

### 9.1 `raw(input: RawLookup)`
- Resolve `dbPath` and `rawSessionId` via `decodeDimUnitKey(input.session?.jsonl_path)` (validated via `statSync` and `.migrate-commit` check; no `realpathSync`).
- Parse `input.messageUuid` (`dim:<sid>:<hash>:b:<branch>:s:<seq>:<partTag>`):
  - Reject malformed UUIDs or mismatched session IDs by returning `null`.
  - Query `timeline_events` by exact `(session_id, branch_id, sequence)` (or all rows for that `(branch_id, request_id)` when `partTag` is `'asst'` or `'asst:thinking'`) inside a short read-only `BEGIN ... COMMIT` transaction.
  - Return:
    - `text`: raw serialized event JSON (respecting pagination if applicable, with `totalLength`).
    - `messageText`: untruncated re-projected text for that specific message (`string | null`; untruncated reasoning text for `asst:thinking`, `null` for tool-call-only or image-only rows).
- On busy/unreadable DB, return `null` safely (never crash UI expansion).

### 9.2 Electron App Wiring
Mirror `devin` / `minimax` / `opencode` across the 4 Electron main/worker files:
1. [`app/src/main/indexer.ts`](../app/src/main/indexer.ts):
   - Add `hasDimEnv` (`process.env.DIMCODE_HOME?.trim().length > 0`) to `relocatedDefaults` (matching `hasCodexEnv` / `hasMinimaxEnv`).
   - Pass `openDimDatabase: (sourcePath) => new DatabaseImpl(sourcePath, { readonly: true, fileMustExist: true, timeout: 500 })` into `createConfiguredBuiltinProviderRuntime` / `createBuiltinProviderRegistry`.
2. [`app/src/main/indexer-worker.ts`](../app/src/main/indexer-worker.ts) & [`app/src/main/indexer-worker-client.ts`](../app/src/main/indexer-worker-client.ts):
   - Pass `openDimDatabase` into the worker's provider registry so store-backed `raw()` runs off the main thread.
3. [`app/src/main/session-queries.ts`](../app/src/main/session-queries.ts):
   - Include `'dim'` in the store-backed worker `raw()` dispatch list (alongside `opencode`, `devin`, `hermes`, `kiro`, `zcode`, `minimax`, `antigravity`).

---

## 10. Full Integration Checklist

When approved for implementation, changes touch:
- **Core**:
  - `packages/core/src/providers/dim.ts`, `dim-identity.ts`, `dim-source.ts`, `dim-decode.ts`, `dim-project.ts`
  - `packages/core/src/providers/builtins.ts` (register `createDimProvider` + `openDimDatabase` option)
  - `packages/core/src/provider-settings.ts` (forward `openDimDatabase`)
- **Electron App**:
  - `app/src/main/indexer.ts`, `app/src/main/indexer-worker.ts`, `app/src/main/indexer-worker-client.ts`, `app/src/main/session-queries.ts`
- **Tests & Fixtures**:
  - `tests/fixtures/dim/` (real scrubbed SQLite / SQL dumps generated by upstream `dimcode` — see Section 11)
  - `tests/provider-dim.test.mjs` (unit + integration + incremental + fault-injection + round-trip parity)
  - Update `tests/provider-harness-conformance.test.mjs` (add `'dim'` fixture assertions)
  - Update `tests/provider-session-detail.test.mjs` (Direct vs SQLite round-trip parity for `'dim'`)
  - Update `tests/provider-registry.test.mjs`, `tests/query.test.mjs`, `tests/app-main-settings.test.mjs`, `tests/cli-test-helpers.mjs`
- **CI & Docs**:
  - `.github/workflows/cli.yml` (add `tests/provider-dim.test.mjs` to explicit test list)
  - `README.md`, `README.zh-CN.md`, `skill-doc/references/api-reference.md`, `skill-doc/references/retrieval-semantics.md`

---

## 11. Real Fixture Acquisition & Verification Gate

> **Current blocker for implementation:** `dimcode` is not yet installed on the developer machine. Per `CONTRIBUTING.md` ("Real fixtures, not synthetic approximations"), implementation MUST NOT rely solely on hand-typed mock SQLite rows.

### Selected Path to Acquire Real Scrubbed Fixtures (`[Confirmed]: Path A`)
1. **Path A (`[Confirmed]`) — Build/run upstream `arcships/dim` locally in deterministic offline mode (no LLM API key required):**
   - Upstream includes `crates/dim-agent-aimux/examples/offline.json` and full Rust storage/runtime integration tests (`dim-app-server`) that initialize real format-`v65` `dimcode.sqlite` databases via the real `SqliteStorage` writer.
   - Running `dimcode` (or a small driver against upstream `SqliteStorage` / offline aimux) in a temp `DIMCODE_HOME` produces 100% genuine SQLite schema, `Row::Event` / `Row::Output`, `BranchRecord`, `SessionConfig`, `context/compaction`, and `collaboration/*` rows, which can then be scrubbed and exported as checked-in `.sql` fixtures (following `tests/fixtures/opencode/`).
2. **Path B (optional supplement later) — Capture from a live `dimcode` installation:**
   - Once `dimcode` is installed and exercised on a throwaway workspace (covering branching, tool edits, compaction, and a collaborative subagent), additional real-world captures can supplement `tests/fixtures/dim/`.

### Required Test Coverage Matrix
1. **Canonical transcript & ADR-0007 parity**: direct `parse()` vs SQLite persist -> `assembleSessionDetail()` deep equality across every fixture scenario.
2. **Event & edge-case coverage**:
   - Multi-turn user/assistant with `Row::Output` streaming deltas overridden by `step/model-content`, plus a cancelled/failed mid-stream request without `step/model-content`.
   - Textless inputs (image-only) and textless assistant replies (tool-only; cancelled with `model/usage` only).
   - All `<dim-*>` runtime tags (verifying `index === 0` stays operator speech, `index > 0` and `input.blocks` become `is_meta: 1` + expected `harness_kind`, `<dim-skill name="...">` sets `skill`).
   - `input/withdraw` and `input/deleted` unconsumed inputs marked `'inactive'`.
   - Token accounting invariant: `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens` NOT double-counted; repeated `model/usage` for same `request_id` overwrites rather than sums.
   - Multi-branch session with `branch/default` switch + `session/forked` reset back to `main`; active chain `'visible'`, off-chain `'inactive'`; globally unique `tool_calls.id` across branches and forked sessions.
   - Completed `context/compaction` emitting `SummaryRecord` with explicit `input_tokens`/`output_tokens` (including `null` case).
   - Collaborative member session (`leader_session_id` + `collaboration/request` / `delivered` / `result` + multi-turn reuse via `target.kind === 'member'`), verifying `started_by: 'agent'`, `SubagentRecord.parent_tool_use_id`, and parent-retraction/restore replay.
   - `session_worktrees.source_cwd` workspace resolution taking precedence over worktree `config.cwd`.
   - `parent_call_id != null` nested sub-step events excluded from top-level messages.
3. **Incremental & fault safety**:
   - Store gate short-circuit (zero `timeline_events` payload reads on settled unchanged store) vs settle-window bypass on fresh writes.
   - Hinted equal-length body rewrite detected via exact `contentDigest`.
   - `.migrate-commit` presence -> `RetryableSourceReadError` + `retainSession` + zero tombstones.
   - `EACCES`, `SQLITE_BUSY`, and missing core tables -> fail closed without dropping indexed sessions.
   - Forward schema tolerance: DB with `agent_store_format.version = 99` + extra columns on `agent_sessions` and `timeline_events` still indexes cleanly.
   - Paths containing `#dim:` in directory names decode cleanly.
   - `raw()` returns untruncated text and `null` on missing/mismatched UUIDs.
4. **Repository verification gates**:
   - `npm run lint` (ESLint + `knip` + `knip --production`, zero unused exports or dead code).
   - `npm test` + `node --test tests/provider-dim.test.mjs tests/provider-harness-conformance.test.mjs tests/provider-session-detail.test.mjs tests/provider-registry.test.mjs`.
   - `npm --prefix app run build` + relevant Electron suites.
   - Clean-session review against [`maintainer-skills/adapter-review/SKILL.md`](../maintainer-skills/adapter-review/SKILL.md).

---

## 12. Left to the Builder

The following implementation details are intentionally left to the builder (no behavioral or compatibility impact):
- Exact internal SQL statement structure, CTEs, and prepared-statement caching inside `dim-source.ts`.
- Exact binary/text framing format for `fastFingerprint` and `contentDigest` SHA-256 inputs (provided delimiters prevent field-boundary collisions).
- Exact hex color selection for `descriptor.color` from unused palette values (e.g., `#ec4899` or `#22c55e`).
- Model string normalization (`providerId/modelId` vs `modelId`) aligned with the prevailing convention in `opencode-project.ts` and `pi.ts` at implementation time.
- Whether `turn/start` + `turn/end` timestamps also emit `MessageTurnDurationRecord` when paired unambiguously on a single assistant reply.
