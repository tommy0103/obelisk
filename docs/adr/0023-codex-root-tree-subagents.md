# Codex provider: root-tree subagent units, dual-format `spawn_agent` linking, and multi-turn task boundaries

**Status: accepted.**

Builds on [ADR-0011](0011-deepseek-root-tree-units.md),
[ADR-0013](0013-codex-cooperative-offset-read-plans.md), and
[ADR-0019](0019-usf-canonical-waist-and-lossless-turn-persistence.md).

**Context.** Codex persists every subagent thread as its own rollout file
(`rollout-<timestamp>-<thread_id>.jsonl` or `.jsonl.zst`) across date-partitioned
`sessions/YYYY/MM/DD/` and `archived_sessions/` directories. Line 1
(`session_meta`) identifies child threads via
`payload.source.subagent.thread_spawn` (`{ parent_thread_id, depth, agent_path,
agent_nickname, agent_role }`), `payload.source.subagent.parent_thread_id`, or
subagent `payload.forked_from_id`. Child threads can themselves call
`spawn_agent`, forming arbitrary-depth `Root R -> Child C -> Grandchild G` trees
spanning multiple calendar days.

Although ADR-0011 noted that a root session and its subagent files logically form
one tree, `packages/core/src/providers/codex.ts` kept a **one-file-per-`IndexUnit`**
model with a **single-hop** parent lookup (`sessionId = codexDbId(parentId || rawId)`).
Auditing real multi-agent Codex transcripts (`0.166` through `0.179+`) alongside
USF `self-contained` persistence (ADR-0019) and multi-machine `remote-sync`
exposed four structural failures:

1. **Depth >= 2 grandchild orphaning, USF black-holing, and `source = 'unknown'`
   phantom sessions.** For `R -> C -> G` (`depth >= 2`), single-hop `parentId`
   assigns `G` to `session_id = codex:<C>`. Because `C` is a subagent and emits
   no `SessionRecord` in `sessions`:
   - in `external` SQLite mode, `G`'s messages and `subagents` row sit under a
     nonexistent `session_id` and disappear from `R`;
   - in batch `assembleUsf([R, C, G])`, `agentsOf(R)` (`packages/core/src/usf.ts`)
     only recurses into `agentsOf(C)` when `lists.get(agentKey(R, C))` is empty
     (`!own`), while marking `C` in `placed`, silently dropping `G` from both
     `R`'s nested runs and top-level output;
   - in per-session `self-contained` / `remote-sync` assembly, `G` (as well as
     any rootless depth-1 `.jsonl.zst` child whose parent `.jsonl` was deleted)
     is assembled without a `SessionRecord` or main-thread messages, hitting
     `assembleSession()`'s `'unknown'` harness fallback and publishing a phantom
     `source = 'unknown'`, `message_count = 0` root session.
2. **Multi-unit tearing in `self-contained` incremental indexing and downstream
   USF synchronization.** `usf-incremental.ts` only expands sibling units when
   `provider.name === 'claude'`. Re-snapshotting a Codex root unit alone erases
   previously persisted child `UsfAgentRun`s; syncing a child unit alone
   overwrites the parent with a rootless `'unknown'` snapshot. In addition, when
   `codex.parse(unit, nonNullCursor)` takes its ADR-0013 `cooperative-append` or
   `verified-append` fast path, it yields only newly appended delta records
   followed by `{ kind: 'session', countMode: 'total' }`; `classifyUnitRecords()`
   in `usf-incremental.ts` treats `countMode === 'total'` as a full-session
   replay and replaces all prior turns with just the tail delta.
3. **Unlinked `spawn_agent` tool calls (`parent_tool_use_id = NULL` on 100% of
   real CLI subagents).** `codex.ts` only populates `parent_tool_use_id` on
   `event_msg` `collab_agent_spawn_end` (synthesizing a `'Agent'` tool call).
   Real Codex CLI rollouts instead record `response_item` `function_call` /
   `function_call_output` pairs for `spawn_agent` in two upstream formats:
   - **Direct-UUID output** (earlier Codex CLI): `function_call_output` JSON
     carries `{"agent_id": "<child_raw_uuid>", "nickname"?: "..."}`, directly
     matching the child rollout's `session_meta.payload.id`.
   - **Task-path output** (Codex CLI `0.171+`): `spawn_agent` input passes
     `{"task_name": "<slug>", ...}` and `function_call_output` returns only
     `{"task_name": "/root/.../<slug>"}` — **no child UUID appears anywhere in
     the parent rollout**. The matching key lives exclusively in the child
     rollout's line-1 `session_meta.payload.source.subagent.thread_spawn.agent_path`
     (`"/root/.../<slug>"`, previously omitted by `checkpointMeta()`). When
     parent and child are parsed as isolated blind `IndexUnit`s, neither side
     possesses both the parent `call_id` and the child `agent_id`.
4. **Incomplete multi-turn subagent task boundaries (`send_input` and post-turn
   `send_message`).** PR #427 (`__codex_canonical_transcript_v7__`) mapped a
   subagent's initial instruction and `response_item: agent_message` headers with
   `Message Type: NEW_TASK` (`spawn_agent` / `followup_task`) to
   `harness_kind: 'task'`, allowing USF Viewer Reader mode to split multi-turn
   subagents. However, follow-up instructions delivered to an existing subagent
   via `send_input` (a non-inherited user-role `response_item` after the initial
   task, currently falling through to `is_meta: 1, harness_kind: 'other'`) or
   via `send_message` (`Message Type: MESSAGE` arriving after the subagent's
   previous turn settled via `task_complete` / `final_answer`, currently mapped
   to `'notification'`) do not emit `harness_kind: 'task'`, causing subsequent
   turns' `final_answer` replies to collapse into the prior turn's process rail.

**Decision.** Refactor Codex subagent discovery and projection onto **DSH-style
root-tree `IndexUnit`s** (ADR-0011) while preserving **per-member ADR-0013
`O(delta)` read plans**, keeping Codex's existing Topology A relational contract
(one `sessions` row per root thread; descendants represented in `subagents` and
sidechain `messages` under the root `session_id`):

1. **Transitive ancestry closure, rootless-orphan suppression, and root-tree
   `IndexUnit`s (`codex.ts` discovery).**
   - Discovery builds a root-scoped parent map `(rawId -> immediateParentRawId)`
     across all readable rollout headers and valid cached member checkpoints in
     `unchangedInventory`, walking `resolveCodexRootRawId(rawId)` via a
     cycle-guarded `while` loop (`G -> C -> R`).
   - **Rootless orphan suppression:** Following ADR-0011 (`deepseek.ts`), a
     subagent component whose resolved root rollout is absent from the readable
     inventory emits **no** live `IndexUnit` (never promoting a child or
     grandchild rollout into a headless session). Consistent with Codex's
     existing non-force retention contract, absent roots are pruned only on
     explicit `force` rebuilds (or `v7 -> v8` marker migration), while incomplete
     or unreadable inventories quarantine and `retainSession` fail-closed.
   - **One `IndexUnit` = one root session tree:** Each live root rollout and all
     its readable descendants (`depth = 1..K`, ordered root-first then
     deterministically by `(depth, rawId, path)`) are grouped into a single
     `IndexUnit` (`key = rootPath`, `sessionId = codexDbId(rootRawId, rootScope)`).
     Discovery attaches the tree's member list (`rawId`, `parentRawId`, `depth`,
     `agentPath`, `agentRole`, `agentNickname`, `guardian`, file identity) directly
     on `unit.meta`.
   - **One file per rollout:** A restored or copied folder can leave the same
     rollout in `sessions/` and in `archived_sessions/`. Both copies give the
     same message IDs, so a tree reads only the copy with the most complete
     lines; on a tie, the one that is already indexed. The other copies emit no
     records and get a `codex-copy-v1` cursor, so they are read again only after
     they change. Lines that only a shorter copy has are not indexed. A copy
     replaces another one as the source of a thread only after the session is
     stored under it. Until then the old copy keeps its tree cursor, because
     remote sync stores copy cursors even when it cannot send the session, and
     that tree cursor alone tells which files the session was built from. Indexes
     of earlier versions can have both copies in one tree, so a tree that has the
     copy that is out of reach does not count as a hand-over. Compressed
     copies of a root are compared by content instead: copies that differ are
     reported and not indexed, and of equal ones the tree reads one. Every copy's
     cursor then holds the proof (`duplicateProof`), which a parse without the
     previous cursor, as in remote sync, has to carry over.
     `discoverStandalone(targetPath)` on a directory reads one copy by the same
     rule, without cursors: on a tie, the first one found. There it also covers
     compressed root copies that differ, because a single read cannot wait until
     they match, and leaving the thread out would go unnoticed.
   - **Rollouts out of reach:** A source folder that is missing or cannot be read
     is not a deletion, and discovery cannot tell a folder that is away from one
     that was deleted. One rule covers both: the server waits and the local index
     goes on. They differ in what a unit means to them. The server takes the
     records of a unit as the whole session, so it keeps the last complete state of
     the thread, without new messages or a new title, until every rollout of the
     tree can be listed, itself or as a copy with at least as many lines. The local
     index keeps the rows that a unit does not repeat
     (`DiscoverContext.keepsStoredRows`), so it reads what can be listed and keeps
     the rows and the cursor of each subagent that is out of reach. This also holds
     when the thread itself goes on in the other folder, and when a file that can be
     listed was replaced, moved or, for a subagent, compressed. Discovery reports the
     folder on every pass.

     The local index waits too where going on would lose or mix up messages:
     - the only copy of the thread that can be listed has fewer lines than the one
       that is out of reach;
     - a listed file was replaced by one that does not begin with what was read
       before. Rows are replaced line by line, so old ones would stay. The cursor of
       a compressed file has no fingerprint of its content, and Codex does not change
       such a file, so there the new file only needs at least as many lines. The
       cursor of a file that grew may have a fingerprint of its first part only, so a
       file that differs after that part is not noticed;
     - the index is rebuilt or the session changes to self-contained storage,
       because both write the session as a whole. After a rebuild the next pass
       goes on;
     - the thread itself was compressed, which replaces the session;
     - a self-contained session whose own file is missing, which the storage layer
       keeps as it is whatever provider it is from.

     When the folder exists and does not have the file, the file is deleted and
     nothing waits, so an empty folder ends the wait after a folder was removed on
     purpose. The server then drops the subagent with the next change of the thread;
     the local index keeps its rows.
   - **Per-member ADR-0013 read plans inside a tree checkpoint cursor:** The
     tree cursor stores a versioned map `treeMembers: Record<memberPath, CodexMemberCursor>`
     carrying each file's existing ADR-0013 v4/v8 offset, `dev`/`inoExact`,
     `birthtimeNs`, prefix hashes, Bloom dedup state, and open-call continuation,
     plus the tree's `(parentRawId, agentPath) -> childRawId` directory:
     - *Incremental tree delta (`countMode: 'delta'`)*: When the live member set
       and spawn-directory mappings are compatible (preserving cached
       `treeMembers` checkpoints when an already-indexed child rollout is
       temporarily `ENOENT` or out of reach during a non-force refresh, matching
       Codex's offline child retention contract), unchanged members (including
       compressed `.jsonl.zst` children) perform **zero file reads or Zstandard
       decompression**; newly appended or newly spawned members run their
       per-file `cooperative-append`, `verified-append`, or first-sight scan,
       and the unit's `SessionRecord` emits **`countMode: 'delta'`**. Because
       `countMode` is `'delta'`, `usf-incremental.ts` folds appended main-thread
       and background subagent records in `O(\text{delta} + |T_{\text{affected}}|)`
       without misclassifying partial appends as full-session replacements.
     - *Full-tree snapshot fallback (`delete-session` + `countMode: 'total'`)*:
       When a `force` rebuild runs or a member transitions representation
       (`.jsonl -> .jsonl.zst`), fails prefix/identity verification, flips to
       `guardian`, changes spawn-directory ambiguity, or lacks a compatible tree
       cursor, `parse()` emits a root `delete-session` followed by a full
       deterministic parse of all live tree members (`countMode: 'total'`).
       Because the entire tree lives in one `IndexUnit`, `external`,
       `self-contained`, `trace export`, and downstream synchronization consumers
       all observe atomic whole-tree snapshots with zero sibling tearing.
   - **Changed-path routing & `watchHints`:** Watcher paths across any
     `sessions/YYYY/MM/DD/` or `archived_sessions/` directory route through a
     lookup table built from current member paths, checkpointed member paths (so
     deleted child rollouts route to their owning tree), and `indexedSessions`
     root paths. `watchHints(unitKey)` expands active member paths from the tree
     cursor for bounded hot-file polling.

2. **Exact dual-format `spawn_agent` -> `parent_tool_use_id` linking (zero
   heuristics).**
   - `checkpointMeta()` preserves `thread_spawn.agent_path` and
     `thread_spawn.depth` alongside `parent_thread_id`, `agent_nickname`, and
     `agent_role`.
   - When parsing a non-error `spawn_agent` `function_call_output` inside any
     tree member `P` (root `R` or intermediate subagent `C`, with canonical tool
     ID `toolId = codexCallId(P, call_id, rootScope)`):
     1. *Direct UUID (`{"agent_id": "<uuid>"}`)*: resolves
        `childDbId = codexDbId(agent_id, rootScope)` and sets
        `parent_tool_use_id = toolId` (subject to existing `protectedThreadIds`
        guards).
     2. *Task path (`{"task_name": "/root/..."}`, Codex `0.171+`)*: looks up
        `(P, task_name)` in the tree's discovered `(parentRawId, agentPath)`
        index. When exactly one child member in the tree attests
        `parent_thread_id === P` and `agent_path === task_name`, links that
        child's `SubagentRecord.parent_tool_use_id = toolId`. Ambiguous duplicate
        `(P, agentPath)` claims remain unlinked (`null`) rather than guessed.
   - If a rollout contains both a `response_item` `function_call` (`spawn_agent`)
     and a legacy `event_msg` `collab_agent_spawn_end` sharing the same raw
     `call_id`, `codex.ts` merges the spawn link onto the already-emitted
     `tool_call` instead of emitting a duplicate `tool_call.id`.

3. **Recursive multi-depth USF assembly & `parent_agent_id` fallback (`types.ts`,
   `usf.ts`, `codex.ts`).**
   - Every descendant member (`depth >= 1`) emits `session_id = rootSessionId`
     (`R`) and `agent_id = codexDbId(memberRawId, rootScope)`. When
     `G.parent_tool_use_id` matches `C`'s `spawn_agent` `tool_call.id`, `usf.ts`
     (`resolveSpawnedRuns`) already nests `G` inside `C`'s `tool_call.runs[]`
     (`R -> C.runs[] -> G`).
   - Add optional `parent_agent_id?: string | null` to `SubagentRecord` (populated
     with `codexDbId(parentRawId, rootScope)` when `depth >= 2`, and available to
     DSH / other nested-tree adapters). When `G.parent_tool_use_id` is `null`
     (e.g. an unsettled/aborted spawn call), `usf.ts` places the detached
     `UsfRunItem` inside `owner === (note.parent_agent_id ?? note.session_id)`
     (`C`'s item stream) rather than flattening `G` to root `R`, and `agentsOf()`
     collects cross-keyed descendants without being blocked by `!own`.
   - Harden `usf.ts` `assembleSession()` so `harness.name` falls back to sidechain
     agent/workflow message `source` before `'unknown'`.
   - In `discoverStandalone(targetPath)`: when pointed at a directory, group
     discovered parent/child/grandchild rollouts into their root trees; when
     pointed directly at a single standalone child rollout file whose parent file
     is not in the target, project that rollout as a standalone
     `started_by: 'agent'` `UsfSession` carrying its line-1 `parent_thread_id` in
     local `origin` provenance rather than wrapping it in a hollow `'unknown'`
     parent shell.

4. **Multi-turn subagent task boundaries (`send_input` and post-turn
   `send_message`).**
   - Track per-subagent turn settlement state (`subagentTurnSettled`, initialized
     `false` after the initial task prompt and set `true` upon `event_msg:
     task_complete`, `turn_aborted`, or an assistant message with
     `phase === 'final_answer'`, resetting to `false` once the next assistant
     generation step or tool call starts):
     - A non-inherited user-role `response_item` inside a subagent rollout after
       the initial prompt (injected by `send_input`, excluding `<turn_aborted>`,
       `<subagent_notification>`, and skill envelopes) emits
       `harness_kind: 'task'` (`is_meta: 1`) and starts a new subagent turn.
     - A non-inherited `response_item: agent_message` with `Message Type: MESSAGE`
       inside a subagent rollout when `subagentTurnSettled === true` emits
       `harness_kind: 'task'`, whereas mid-turn `MESSAGE` deliveries inside an
       active turn and all `MESSAGE` deliveries in root sessions remain
       `harness_kind: 'notification'`.

5. **Canonical marker & migration cleanup.**
   - Bump `CODEX_CANONICAL_TRANSCRIPT_MARKER` from
     `__codex_canonical_transcript_v7__` to `__codex_canonical_transcript_v8__`
     and require `rootTreeV1: true` on tree cursors so pre-v8 per-file cursors
     cleanly rebuild once into root-tree cursors while atomically purging stale
     `v7` headless child/orphan sessions and per-child `index_state` rows (and
     remaining compatible with background daemon replay).
   - `raw()` continues resolving subagent message UUIDs (`codex:<memberRawId>:<line>`)
     to the exact member rollout path recorded in the tree cursor or rollout
     inventory.

**Verification.**

- Direct canonical assembly equals the SQLite round-trip (ADR-0007) across a
  3-level `R -> C -> G` tree covering both `spawn_agent` output formats (`agent_id`
  UUID and `0.171+` `task_name` / `agent_path`), forked `inherited_user_message`
  filtering, `NEW_TASK`, post-turn `MESSAGE`, mid-turn `MESSAGE`, and `send_input`.
- Two-phase incremental convergence (`cooperative-append` and `verified-append`
  appending to `R`, `C`, and `G`, plus late child spawn) produces identical
  SQLite rows and identical `lt1_` USF turn digests as a single full `cursor = null`
  parse in both `external` and `self-contained` storage modes.
- Unchanged `.jsonl.zst` child members incur zero Zstandard decompression passes
  during root or sibling incremental appends (verified via parse metrics probe).
- Rootless orphan child/grandchild rollouts (deleted root file) emit zero
  `source = 'unknown'` sessions, and `assertHarnessConformance()` passes across
  all Codex fixtures.

**Consequences.**

- Codex, DeepSeek Harness, and Claude now share a clean guarantee across
  `usf-incremental` and `remote-sync`: a root session and its sidechain subagents
  never tear across uncoordinated single-file snapshots.
- All 1,200+ real Codex subagents (across pre-0.171 UUID spawns and 0.171+
  `agent_path` spawns, including `depth >= 2` grandchildren) link deterministically
  into `tool_call.runs[]` for USF Viewer structure visualization and downstream
  delegation audits without changing `schema.sql` or inflating `sessions` with
  sidechain rows.
