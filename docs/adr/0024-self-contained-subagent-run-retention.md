# Provider-agnostic subagent and workflow run retention for `self-contained` sessions

**Status: accepted.**

Builds on [ADR-0001](0001-parse-core-and-persist-layers.md),
[ADR-0019](0019-usf-canonical-waist-and-lossless-turn-persistence.md), and
[ADR-0023](0023-codex-root-tree-subagents.md).

**Context.** ADR-0019 introduced `sessionStorageMode = 'self-contained'`,
persisting lossless RFC 8785 JCS content-addressed `UsfTurn` payloads inside
`usf_sessions` and `usf_turns` so that once a local session is archived in
`obelisk.sqlite`, later deletion of raw transcript files on disk does not erase
the user's stored history across incremental refreshes, `obelisk --build`, or
Electron Desktop `preserveDbPath` database replacements.

Auditing `obelisk --build` (`force: true`) and version-marker snapshot replays
exposed a **partial-tree deletion gap** across multi-file harnesses (such as
Codex root + subagent `rollout-*.jsonl` trees, Claude `<id>.jsonl` +
`<id>/subagents/agent-*.jsonl` + `<id>/workflows/*.json`, Kimi `state.json` +
`agents/*/wire.jsonl`, and DeepSeek Harness root + subagent logs):

1. `classifyUsfSessions()` (`packages/core/src/provider-indexing.ts`) checks
   only whether the root session's `sessions.jsonl_path` is missing on disk
   (`isLocalBackingPathMissing(jsonlPath)`). When the entire session's root
   transcript is deleted, the session enters `fencedRetained` and survives
   `obelisk --build` intact. When the **root transcript still exists on disk**
   but one or more child subagent or workflow files were deleted or cleaned up,
   `classifyUsfSessions()` classifies the session as `liveLocalSelfContained`
   rather than `fencedRetained`.
2. During `obelisk --build` (and Desktop `force` rebuilds),
   `prepareRetainedSnapshot().reset()` (`packages/core/src/snapshot.ts`) wipes
   `main.usf_sessions` and `main.usf_turns` for all non-`fencedRetained`
   sessions before `indexProviderPlanStrict()` re-parses the surviving root
   file, permanently destroying previously archived subagent `UsfAgentRun` and
   `UsfWorkflowRun` trajectories.
3. Even during non-`force` full-unit snapshots (`cursor = null`, such as an
   `indexVersionMarker` backfill or `.jsonl -> .jsonl.zst` root transition),
   `persistSelfContainedUnit()` Case D (`packages/core/src/usf-incremental.ts`)
   gated `harvestAheadOfMainRuns()` on `provider.name === 'claude'` at top-level
   depth only, and treated a 0-item link-only `UsfAgentRun` stub (emitted when a
   parent tool output carries a child `agent_id` whose rollout file is gone) as
   already placed.

Implementing deleted-child retention inside individual `ProviderAdapter`s would
violate ADR-0001's parse/persist boundary: adapters are pure source readers and
must not inspect `usf_turns` or branch on `SessionStorageMode`.

**Decision.** Guarantee lossless subagent and workflow run retention for
`'self-contained'` sessions **entirely in the shared snapshot, indexing, and USF
persistence layers** (`packages/core/src/snapshot.ts`,
`packages/core/src/provider-indexing.ts`,
`packages/core/src/usf-incremental.ts`, and `app/src/main/indexer.ts`), without
modifying any `ProviderAdapter`:

1. **Pre-reset staging of prior `self-contained` turn state (`snapshot.ts`,
   `app/src/main/indexer.ts`).**
   - Before `reset()` clears `main.*`, `prepareRetainedSnapshot(db, retained,
     source = db)` stages prior `turns_stored = 1` rows from `source` into
     read-only temporary tables (`temp.obelisk_prior_usf_sessions`,
     `temp.obelisk_prior_usf_turns`, `temp.obelisk_prior_subagents`, and
     `temp.obelisk_prior_workflows`), dropped on `snapshot.close()`.
   - Electron Desktop `buildIndex({ force: true, preserveDbPath })` opens
     `previousDb` whenever `retainedSessions.length > 0` or
     `preExistingSelfContainedIds.size > 0`, giving Desktop force replacements
     the same prior `usf_turns` baseline as CLI `obelisk --build`.
   - When `persistSelfContainedUnit()` re-indexes a session whose `main.usf_sessions`
     row was cleared by `snapshot.reset()`, it reads the session's prior turn
     list, compressed turn payloads, and `parent_tool_use_id` mappings from
     `temp.obelisk_prior_usf_*`. Sessions that were neither `fencedRetained` nor
     re-discovered do not re-enter `main.*`.

2. **Provider-agnostic recursive run harvesting (`usf-incremental.ts` Case D).**
   - Remove the `provider.name === 'claude'` gate in Case D and harvest prior
     `UsfAgentRun` and `UsfWorkflowRun` trajectories recursively across all
     nesting depths (`depth = 1..K`) under three protocol-level invariants:
     - **Live source precedence:** Whenever the current `parse()` produces a
       non-empty run (`items.length > 0` for `agent`, or `agents.length > 0` /
       emitted `WorkflowRecord` for `workflow`) for `run.id`, the freshly parsed
       run takes precedence—so `indexVersionMarker` upgrades re-project any
       subagent file that still exists on disk, while still recursing inside
       that live run to restore any missing deeper `depth >= 2` descendant runs.
       When `run.id` is absent from the new assembly, or present only as a
       0-item link-only `UsfAgentRun` stub (`items.length === 0`) while the
       prior stored run holds `items.length > 0`, the stored prior run (merging
       any newly discovered `name` / `description` link metadata) is restored.
     - **Anchor liveness (no resurrection across rewinds):**
       - A tool-linked prior run (`parentToolUseId != null`) is restored if and
         only if `parentToolUseId` still exists as a `tool_call.id` in the newly
         assembled turns (at root or inside a live parent agent's items). If the
         user rewound, truncated, or compacted away the spawning `tool_call`,
         the child run is dropped.
       - An unlinked prior `{ type: 'run' }` item (`parentToolUseId == null`) is
         restored only when its owning `parentAgentId` (if nested inside a
         parent subagent) or at least one causal `user | assistant | system`
         `item.id` from its prior owning turn still exists in the newly
         assembled turns.
     - **Protocol retraction (`delete-session`):** Any `run.id` present in
       `retractedIds` (`unit.retractSessionIds` or `{ kind: 'delete-session',
       sessionId }` emitted by `parse()`) is excluded from restoration. When a
       live non-tombstone unit or a standalone control unit (`unit.sessionId ===
       ''`, routed through `persistSelfContainedUnit()` whenever self-contained
       sessions are active) emits `{ kind: 'delete-session', sessionId: X }`,
       `persistSelfContainedUnit()` strips any nested `run.id === X` from
       owning `self-contained` sessions in `usf_sessions` / `usf_turns` before
       delegating `deleteSession(db, X)` to `persist()`.

3. **`external` storage mode unchanged.**
   - Sessions with `sessionStorageMode === 'external'` (`turns_stored = 0` or
     absent from `usf_sessions`) continue to act as a pure derived index of
     current on-disk source files.

**Verification.**

- In `'self-contained'` mode, deleting a child subagent or workflow file on disk
  (across Codex Format-A UUID spawns, Codex `0.171+` `task_name` spawns,
  `depth = 2` grandchildren under a live depth-1 child, unlinked subagent runs,
  and Claude `<id>/subagents/` + `<id>/workflows/`) while keeping the root
  transcript on disk preserves 100% of the subagent's turns, items, relational
  `subagents` / `messages` projections, `query.raw()` lookups, and `obelisk
  trace export` output across both `obelisk --build` and `cursor = null`
  marker-backfill replays.
- Rewinding/truncating the parent transcript to remove the spawning `tool_call`
  (or rewriting a child file into an explicit `delete-session` / `guardian`
  retraction) cleanly removes the subagent run on `obelisk --build` without
  stale resurrection.
- When the child file remains on disk, an `indexVersionMarker` replay re-parses
  the live child file rather than serving stale stored items.

**Consequences.**

- `'self-contained'` mode now upholds a uniform retention guarantee across every
  provider adapter without leaking storage-mode branches into `providers/*.ts`:
  archived trajectories survive both whole-session file deletion and partial
  subagent/workflow file cleanup, while genuine parent rewinds and explicit
  protocol retractions still converge cleanly.
