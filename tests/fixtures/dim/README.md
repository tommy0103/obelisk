# Dim (`dim`) Fixtures

Upstream commit: `arcships/dim` @ `9a24b6d9c9396f61884c928b1c52924aefc87aee` (native SQLite store format `v65`).

## Files

- `upstream-v65-schema.sql`: Literal DDL statements extracted verbatim from upstream `crates/dim-app-server/src/storage/{sqlite,text,members,arrays,identities}.rs` (65 DDL statements + `INSERT INTO agent_store_format VALUES (65)`), retaining all upstream `CHECK`, `FOREIGN KEY`, `INDEX`, `TRIGGER`, and FTS5 definitions.
- `captured-rows.sql`: Authentic format-`v65` rows serialized and written by the real upstream `dim_app_server::storage::{SqliteStorage, SessionStore, SqliteTimelineStore}` Rust writer. Temporary capture workspace paths were scrubbed to `/workspace/acme-app` and `/workspace/acme-wt`, and wall-clock creation timestamps were pinned to deterministic `1760000000000`-based values.

## Captured Scenarios

1. `sess-leader-01` (`origin = 'client'`, managed worktree with `session_worktrees.source_cwd = '/workspace/acme-app'`, manual title `'Audit retry queue'`):
   - Operator input with sibling `<dim-skill name="test-triage">` and `<dim-rule>` runtime blocks plus `input.blocks` (`<dim-state>`).
   - `model/call` (`providerId`/`modelId` kept inline by `codec.rs` while `messages` is externalized via `refs.list`), coalesced `Row::Output` (`step/thinking` and `step/text` deltas with `turn_id`/`request_id` hoisted onto the outer `Row::Output`), settled `step/model-content` overriding deltas, and repeated `model/usage` (overwrite + non-additive cache/reasoning tokens).
   - Mid-session model switch (`anthropic/claude-sonnet-4-5` -> `openai/gpt-5.2`), tool-only reply (`edit` + `delegate`), `step/tool-result` with `ToolEffect::FileWritten` and `contextMessages`, and a `parent_call_id`-scoped nested sub-step event.
   - `collaboration/request` -> `collaboration/delivered` -> `collaboration/result` linked to `sess-member-01`.
   - Completed `context/compaction` with `<dim-summary>` replacement and `diagnostics.modelUsage`.
   - Non-default `BranchSource::Tool` branch (`branch-alt`), cancelled partial streaming turn without `step/model-content` + `stop/interrupt`, failed request (`step/model-output-end`), and withdrawn input (`input/withdraw`).
2. `sess-member-01` (`origin = 'internal'`, `leader_session_id = 'sess-leader-01'`, `collaborationRole = 'member'`, owned `agent-reviewer-1` with JSON `AgentProfile` `name = "reviewer"`).
3. `sess-switched-01` (`branch/default` switched from `main` to `branch-active`, leaving post-cut `main` events inactive).
4. `sess-forked-01` (produced via `SessionStore::fork_session`, carrying `session/forked` which resets the default branch back to `main`).
