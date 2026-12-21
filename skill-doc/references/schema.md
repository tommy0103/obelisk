# Obelisk -- Raw SQL Quick Reference

Compact field, join, and index map for `sql()` inside `obelisk --query`.
Canonical DDL: [`packages/core/src/schema.sql`](https://github.com/tommy0103/obelisk/blob/main/packages/core/src/schema.sql).
Helper contracts: `references/api-reference.md`. DB path: `~/.obelisk/obelisk.sqlite`.

## Critical SQL Invariants

- `sql()` allows read-only `SELECT`/`WITH` with positional `?` bindings only.
- Ordinary conversation filter: `COALESCE(m.is_meta, 0) = 0 AND COALESCE(m.visibility, 'visible') = 'visible'`.
- `tool_calls` **does not have timestamps** (nor does `tool_results`) — join `messages m ON m.uuid = tc.message_uuid` (or `tr.message_uuid`).
- `summaries.source` is the summary kind (e.g. `away_summary`), **not** the provider. Provider ID lives on `sessions.source` and `messages.source`.
- Active memories require `memories.deleted_at IS NULL`.
- `sessions.project` is a fuzzy slug (`LIKE ?`); `sessions.project_path` is exact absolute path; `messages.cwd` is per-message cwd.
- Indexed text/JSON columns truncate at 10,000 chars; call `raw(id)` for full payloads.

## Providers (`source`)

Obelisk indexes Claude Code, Codex, DeepSeek Harness, Kimi Code, OMP, and Pi alongside Antigravity (`antigravity`, `antigravity-cli`, `codexhost-antigravity`), Copilot (`copilot`), Devin (`devin`), DS Bot (`dsbot`), Hermes (`hermes`), Kiro (`kiro`), MiniMax (`minimax`), OpenCode (`opencode`), and ZCode (`zcode`) into one schema. Omit `source` filters unless provenance matters.

## Tables

| Table | Key Columns | Notes |
|---|---|---|
| `sessions` | `id` (PK), `title`, `project`, `project_path`, `started_at`, `ended_at`, `git_branch`, `version`, `message_count`, `jsonl_path`, `source`, `started_by`, `machine_id`, `machine_name`, `repo` | Provider ID: `claude`, `codex`, `deepseek`, `kimi`, `omp`, or `pi` (plus other built-in providers). `message_count` counts visible canonical rows only. `started_by='agent'` marks subagent-started sessions. |
| `messages` | `uuid` (PK), `session_id`, `type`, `role`, `parent_uuid`, `timestamp`, `text`, `content_type`, `is_meta`, `harness_kind`, `visibility`, `model`, `is_sidechain`, `agent_id`, `input_tokens`, `output_tokens`, `cwd`, `skill`, `turn_duration_ms`, `source` | Provider ID: `claude`, `codex`, `deepseek`, `kimi`, `omp`, or `pi` (plus other built-in providers). `content_type`: `text\|thinking\|tool_use\|tool_result\|unknown`. `visibility`: `visible` (current), `inactive` (provider-attested superseded history, e.g. Pi/OMP), `hidden` (never exposed). `harness_kind`: `compaction\|recap\|interruption\|command\|reminder\|skill\|attachment\|task\|error\|result\|notification\|other`. |
| `tool_calls` | `id` (PK), `message_uuid`, `session_id`, `name`, `input_json`, `file_path` | No timestamp column — join `messages`. |
| `tool_results` | `tool_use_id`, `message_uuid`, `session_id`, `content`, `file_path`, `is_error` | No timestamp column — join `messages`. `is_error=1` marks failed calls. |
| `summaries` | `id` (PK), `session_id`, `timestamp`, `source`, `content`, `visibility`, `input_tokens`, `output_tokens` | `source` is summary kind (not provider). |
| `subagents` | `agent_id` (PK), `session_id`, `parent_tool_use_id`, `agent_type`, `description`, `duration_ms`, `total_tokens` | Non-workflow subagent metadata (`deepseek` `total_tokens` derived at query time). |
| `workflows` | `run_id` (PK), `session_id`, `task_id`, `script`, `result_json`, `timestamp`, `agent_count`, `duration_ms`, `total_tokens`, `status`, `workflow_name` | Workflow execution runs. |
| `workflow_agents` | `agent_id` (PK), `run_id`, `session_id`, `agent_type`, `description`, `phase`, `label`, `model`, `state`, `duration_ms`, `tokens`, `tool_calls` | Agents inside a workflow run. |
| `memories` | `id` (PK), `session_id`, `project`, `message_start`, `message_end`, `path`, `anchors`, `summary`, `created_at`, `deleted_at`, `deleted_reason` | Active = `deleted_at IS NULL`. `summary` is English. |
| `index_state` | `jsonl_path` (PK), `mtime`, `lines_processed`, `cursor` | Exact opaque provider cursor plus sentinel keys (`__last_build__`, `__app_heartbeat__`, etc.). |
| `messages_fts`, `memories_fts`, `tool_errors_fts` | FTS5 virtual tables over `messages.text`, `memories.(path, summary)`, and failed `tool_results.content` (`is_error=1`) | Prefer `search()` and `memories({ query })` over raw `MATCH`; join `tool_errors_fts` on `tool_results.rowid`. |

## Key Relationships

```text
sessions.id        <--  messages.session_id, tool_calls.session_id, tool_results.session_id,
                        summaries.session_id, subagents.session_id, workflows.session_id, memories.session_id
messages.uuid      <--  tool_calls.message_uuid, tool_results.message_uuid,
                        memories.message_start / memories.message_end
messages.agent_id  -->  subagents.agent_id | workflow_agents.agent_id
tool_calls.id      <--  tool_results.tool_use_id
workflows.run_id   <--  workflow_agents.run_id
```

## Indexed Filters

`messages(session_id)`, `messages(agent_id)`, `messages(session_id, timestamp)`, `sessions(source)`, `messages(source)`, `tool_calls(session_id, name)`, `tool_calls(file_path)`, `subagents(session_id)`, `workflows(session_id)`, `workflow_agents(run_id)`, `summaries(session_id)`, `memories(project)`, `memories(session_id)`, `memories(created_at)`.
