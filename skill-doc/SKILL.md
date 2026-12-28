---
name: obelisk
description: >
  Search and query local or remote-synced coding-agent session history (Claude Code, Codex, Kimi Code, Kiro, OMP, and Pi, plus Antigravity, OpenCode, DeepSeek, Copilot, Devin, Hermes, MiniMax, ZCode), manage durable memories, sync across machines, and export/convert/import/view traces via the `obelisk` CLI.
  Reactive: when the user asks "how did I fix X", "what did we do last time", "find the session where", "上次怎么修的", "之前的session", "历史记录".
  Proactive: when the user references past work you lack context for, before modifying a file with complex edit history, when continuing prior work ("继续之前的"), or when prior decisions would improve the response.
  Memory: when the user asks to remember/save/forget a conclusion ("记住这个", "remember this", "写入记忆"), or when retrieval yields a durable conclusion worth persisting.
  Operations: when the user asks to set up or manage multi-machine sync (`obelisk serve` / `obelisk remote`), export/convert/import/view USF/ATIF/STS traces (`obelisk trace`), change storage mode (`obelisk config session-storage-mode`), or compact `obelisk.sqlite` (`obelisk compact`).
allowed-tools:
  - Read
  - Bash(obelisk --search *)
  - Bash(obelisk --build)
  - Bash(obelisk --version)
---

# obelisk

Query local or remote-synced coding-agent history (`~/.obelisk/obelisk.sqlite` + FTS5), manage durable markdown memories, and operate Obelisk CLI tools (`serve`, `remote`, `trace`, `config`, `compact`). For retrieval, write a bounded JS query script, read JSON stdout, and answer concisely from evidence.

## 1. Core Boundaries & Semantics

- **Fresh Index & Permissions**: Every CLI query refreshes `~/.obelisk/obelisk.sqlite` first — never fall back to a stale, read-only index or direct SQLite/JSONL reads. Escalate write permissions (`sandbox_permissions: "require_escalated"` or host equivalent) **only when the command exits non-zero** due to DB write errors (`SQLITE_READONLY`, `EROFS`, or `EACCES`/`EPERM` on `~/.obelisk`); do **not** escalate on exit-0 stderr warnings (e.g. `Warning: incomplete ... source inventory: EPERM`). If escalated access is denied, report the blocker and stop.
- **Self-Session (`is_invoking`)**: Pre-query refresh indexes your live session and marks it `is_invoking: true` (`overview().current.session_id`). Never treat `is_invoking: true` as historical evidence.
- **Evidence Surfaces**:
  - `content_type`: `text` (visible claims), `thinking` (reasoning trace, not visible output), `tool_use`/`tool_result` (markers — payloads live in `tool_calls`/`tool_results`), `unknown`.
  - `is_meta=1`: harness/injected control-plane text. Helpers exclude it by default; raw `sql()` for ordinary conversation must include `COALESCE(m.is_meta, 0) = 0`.
  - `visibility`: `visible` (default), `inactive` (Pi/OMP superseded branches — opt in via `includeInactive: true` and explicitly label as tried-then-superseded), `hidden` (never returned).
  - **10k Truncation**: Indexed `messages.text`, `tool_calls.input_json`, and `tool_results.content` truncate at 10,000 chars; call `raw(id, { offset, limit, includeInactive? })` for full payloads (reads compressed in-DB USF turns when stored, else local files; returns `{ text, totalLength, offset, limit, hasMore, visibility } | null`).
- **Scope & Identity**:
  - `opts.project` (`sessions.project`) is a fuzzy SQL `LIKE` slug (`'%quiet-zero%'`); `opts.projectPath` (`sessions.project_path`) is exact.
  - Only `sessions()` resolves raw native session-ID fragments; all other helpers require exact canonical `sessionId`.
  - Omit `source` unless provenance matters (`antigravity`, `antigravity-cli`, `claude`, `codex`, `codexhost-antigravity`, `copilot`, `deepseek`, `devin`, `dsbot`, `hermes`, `kimi`, `kiro`, `minimax`, `omp`, `opencode`, `pi`, `zcode`).
  - Empty scoped results are valid — report no match rather than broadening or fabricating.

## 2. Running Queries & Helper Surface

Write a bounded JS query to a unique literal `/tmp/obq-<unique-id>/query.mjs` via shell (use a random suffix like 6–8 hex chars so concurrent queries never collide; always single-quote `<<'OBQ_EOF'` so JS `$`/backticks/backslashes are never shell-expanded; keep the script as a temp file so follow-up passes can reuse or tweak it; avoid `$(mktemp ...)` command substitution and avoid out-of-workspace file-write tools on `/tmp`):

```bash
mkdir -p /tmp/obq-<unique-id> && cat > /tmp/obq-<unique-id>/query.mjs <<'OBQ_EOF'
const map = overview({ limit: 6 });
const project = map.current.project?.project;
const scoped = project ? { project } : {};
const prior = memories({ ...scoped, query: 'English topic terms', limit: 5 });
const hits = search('auth fix', { ...scoped, limit: 20, snippetTokens: 16, contextLimit: 0 })
  .filter(h => !h.session?.is_invoking);
const ctx = hits[0] ? messages({ around: hits[0].message.uuid, relation: 'parents', beforeCount: 3, afterCount: 0, contentTypes: ['text'] }) : null;
return { project, prior: prior.map(m => ({ id: m.id, path: m.path, summary: m.summary?.slice(0, 220) })), hits: hits.slice(0, 8).map(h => ({ sid: h.session.id, uuid: h.message.uuid, snippet: h.message.text })), ctx: ctx?.messages.map(m => ({ uuid: m.uuid, role: m.role, text: m.text?.slice(0, 220) })) };
OBQ_EOF
obelisk --query /tmp/obq-<unique-id>/query.mjs
```

Scripts run in a 30s async wrapper (`return` emits JSON; CLI privileges — trusted scripts only). Filter, group, and slice inside JS so stdout stays compact (~10–12k chars). Quick keyword lookup (literal unique nonce, never shell substitution):

```bash
obelisk --search "keyword" --limit 10 --snippet-tokens 20 --context-limit 0 --nonce "obq-<unique-token>"
```

Helpers reject unknown option keys (`TypeError`) and out-of-range limits (`RangeError`). List helpers also accept a scalar string (`sessionId`, or `project` for `overview`) or number (`limit`).

| Helper | Purpose & Exact Option Keys |
|---|---|
| `overview(opts?)` | Cwd/project map, recent sessions, totals (navigation map, not evidence). Opts: `project`, `limit`, `projectLimit`, `memoryLimit`. |
| `sessions(opts?)` | Sessions newest first (`ended_at` DESC); **only** helper resolving native-ID fragments. Opts: `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`. |
| `search(text, opts?)` | FTS5 search (`rank` ASC; auto-quotes malformed syntax; `fallback: 'or'` retries on zero hits; `{ snippetTokens, contextLimit: 0 }` for compact scans). Opts: `limit`, `sessionId`, `project`, `projectPath`, `after`, `before`, `cwd`, `source`, `includeMeta`, `includeInactive`, `contextLimit` (`0..6`), `snippetTokens` (`1..64`), `fallback`. |
| `messages(optsOrUuid)` | Pass one locator: `uuid` (or string shorthand), `around`, or `sessionId`. `around`: `relation` (`'timeline'\|'parents'`), `beforeCount`, `afterCount` (`0..500`, window ≤ 500; `parents` requires `afterCount: 0`); `sessionId`: `after`, `before`, `limit` (`0..500`), `cursor`, `agentId`; shared: `contentTypes`, `includeMeta`, `includeInactive`, `includeSession`. Returns `{ anchor, messages, session, hasMore, nextCursor } \| null`. |
| `memories(opts?)` | Active saved markdown conclusions (`deleted_at IS NULL`; `query` is **English-indexed**; `includeContent: true` inlines file text). Opts: `query`, `includeContent`, `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`. |
| `summaries(opts?)` | Session summaries newest first (`summaries.source` is summary kind, not provider). Opts: `sessionId`, `sessions`, `project`, `after`, `before`, `branch`, `source`, `limit`, `includeInactive`. |
| `sql(stmt, ...params)` | Read-only `SELECT`/`WITH` (`?` bindings) for exact counts, joins, or aggregations (**read `references/schema.md` first** before writing raw SQL). |

**Specialized**:
- `fileHistory(absPath, { limit, after, before, source, includeInactive }?)` — oldest first, includes `Read`/`Edit`/`Write`.
- `failures({ sessionId, sessions, project, after, before, branch, source, limit, includeInactive }?)` — errored calls + next 3 msgs (use `sql()` for exact counts).
- `subagents({ sessionId, sessions, project, after, before, branch, source, limit }?)` — subagent metadata + `messageCount`.
- `raw(id, { offset, limit, includeInactive }?)` — untruncated payload window (`messages.uuid`, `memories.id`, `tool_use_id`, `summaries.id`).
- Compatibility globals (`context`, `thread`, `trace`, `workflows`, `workflowTree`) and metadata inspection (`help()`, `help('<name>')`, `help('tables')`, `help('table:<name>')`) remain callable.

**SQL caveats**: `tool_calls` and `tool_results` have **no timestamp column** (join `messages m ON m.uuid = tc.message_uuid` / `tr.message_uuid`); filter `COALESCE(m.visibility, 'visible') = 'visible'`, `COALESCE(m.is_meta, 0) = 0`, and `memories.deleted_at IS NULL`; `summaries.source` is summary kind, not provider (provider lives on `sessions.source` / `messages.source`).

## 3. Durable Memory (`--attune`)

- **Recall & Verify**: Treat `memories()` as prior notes to verify against raw sessions (pass `includeContent: true` or call `raw(memory.id)` to read the markdown body directly, especially across synced machines); cite naturally when they inform an answer.
- **English-Only**: Translate non-English topics to English for `memories({ query })` and write `remember().summary` in English (runtime rejects CJK).
- **Approval Gate**: Offer briefly for reusable, uncovered conclusions; **wait for user approval** before writing a markdown file or running `--attune` (an explicit user request to save/forget/correct one clear memory counts as approval).
- **Mutation**: Find source/memory IDs via `--query` → write file (prefer `.obelisk/memories/<slug>.md`) → run `obelisk --attune <script>` (exposes only `remember({ path, summary, session_id?, message_start?, message_end?, project?, anchors? })` and `forget({ id, reason })`). `forget()` archives the DB row (`deleted_at`, `deleted_reason`) and leaves the file intact; updating = `forget()` old + write & `remember()` new.

## 4. CLI Operations (`serve`, `remote`, `trace`, `config`, `compact`)

Inspect exact flags with `obelisk <cmd> --help` (or `obelisk trace <subcmd> --help`) before first use; prefer `--json` where supported (`serve status/start`, `remote status`, `compact`).

- **Multi-machine sync**: `obelisk serve [start|stop|status|revoke]` and `obelisk remote <set|status|sync|clear>`. Once `remote set` is configured, `--search`/`--query`/`--attune`/`--build` (full remote sync) and `trace export|import|view` transparently target the remote server; pass `--local` for local `obelisk.sqlite` (`config`, `compact`, and `trace convert` are always local).
- **Never run foreground-blocking commands synchronously**: bare `obelisk serve` (without `start`) and `obelisk trace view` (without `--export-static <dir>`) run HTTP servers until Ctrl+C. Use `obelisk serve start` for background hosting, and `--export-static <dir>` or a background/daemon task with `--no-open` for `trace view`.
- **Traces & storage**: `obelisk trace <export|convert|import|view>` (pass `--out <file>` or `--out-dir <dir>` on `export`/`convert` so full lossless traces do not flood stdout), `obelisk config session-storage-mode [external|self-contained]`, `obelisk compact [--incremental] [--json]` (refuses while Desktop `Obelisk.app` is open; full compact requires ~2× DB size + 256 MiB free disk).
- **Confirmation & secret hygiene**: Ask before opening listeners or OS autostart daemons (`serve start`, `remote set` — use `--no-autostart` if non-persistent), revoking machines (`serve revoke`), clearing remotes (`remote clear`), changing storage mode, or compacting. `serve start` prints the Bearer token once (only SHA-256 is stored in `server.json`); never copy tokens into memories, logs, or commits.

## 5. On-Demand References

| Need | Read |
|---|---|
| Detailed return row shapes, legacy/workflow helpers (`context`, `thread`, `trace`, `workflows`, `workflowTree`), or full `--attune` contracts | [API reference](references/api-reference.md) |
| Full SQLite tables, columns, foreign keys, and indexes for `sql()` | [Schema](references/schema.md) |
| Explicit `/obelisk recap ...` (only when the first word after `/obelisk` is `recap`; ordinary weekly/monthly summaries do not select that workflow) | [Recap overview](references/recap/overview.md) before the first query |
