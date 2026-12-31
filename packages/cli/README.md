# Obelisk CLI

The local Obelisk runtime used by coding agents. It indexes 17 coding-agent
harnesses (Antigravity, Antigravity CLI, Claude Code, Codex, CodexHost
Antigravity, GitHub Copilot, DeepSeek Harness, Devin, DS Bot, Hermes Agent,
Kimi Code, Kiro, MiniMax Code, OMP, OpenCode, Pi, and ZCode) into
`~/.obelisk/obelisk.sqlite` and exposes the stable `build`, `search`, `query`,
and `attune` process interface alongside `serve`, `remote`, `trace`, `compact`,
and `config`.

CLI 0.3.0 adds bounded `messages` retrieval. The default query surface is
`overview`, `sessions`, `search`, `messages`, `memories`, `summaries`, and `sql`.
Specialized helpers and older script globals remain callable; see the
[authoritative query contract](../../skill-doc/references/api-reference.md).

Requires **Node.js >=22.13.0** on the host. The CLI uses built-in `node:sqlite`;
the desktop app separately runs on Electron's embedded Node 24 and uses
`better-sqlite3`. See the
[runtime explanation](../../docs/adr/0005-app-electron-vite-ts-esm.md).

```bash
npm install --global @obelisk-apps/cli
obelisk --version
obelisk install
obelisk --query --help   # how to write a query script
obelisk --query /tmp/query.mjs
```

On npm 11+, you can safely ignore the `allowScripts` warning for
`@parcel/watcher` (`build-from-source.js`): prebuilt native binaries are
already installed for common platforms, and Obelisk falls back to pure-Node
polling when native watching is unavailable.

### Multiple Claude Code roots

To index multiple Claude Code configuration directories (such as separate
`CLAUDE_CONFIG_DIR` profiles), set `providerRoots.claude` in `settings.json`
to a non-empty array of absolute or `~`-prefixed paths:

```json
{
  "providerRoots": {
    "claude": ["~/.claude", "~/profiles/claude-work"]
  }
}
```

An explicit array replaces the default `~/.claude` root; include `"~/.claude"`
in the array if you want both indexed. A missing or unreadable root that was
previously indexed aborts destructive full rebuilds (`obelisk --build`) to
preserve cached history. A root deliberately removed from `providerRoots.claude`
retains its cached sessions on ordinary incremental refreshes and is dropped
on a full rebuild (`obelisk --build`).

### Unreadable provider settings

Only a missing settings file (`ENOENT` when read) selects default provider
roots. This uses the resolved settings location: `OBELISK_HOME/settings.json`
when overridden, the config location when XDG storage is enabled, or
`~/.obelisk/settings.json` by default. Access-denied, I/O and invalid-path
failures are reported as
unavailable settings, not as an absent configuration. A force build then fails
without publishing a snapshot. Existing indexed queries remain available with
an explicit refresh-skipped warning, but invocation-nonce recovery cannot write
or index default source roots while the settings are unknown. Correct the
reported settings read failure, then retry; no permission or configuration is
changed automatically.

### Retiring providers

Set `"retiredProviders": ["hermes"]` (or any list of built-in provider IDs) in
the same `settings.json` to stop indexing and watching those providers' source
directories. Already indexed sessions for retired providers remain searchable,
including after `obelisk --build` or a desktop rebuild. Messages that were never
indexed are not preserved, and `raw()` cannot read a source that has been
removed. Remove a provider ID from `retiredProviders` (or set it to `[]` or
remove the key) to resume indexing and missing-source diagnostics. Start a new
CLI process or restart the desktop background service after changing the
setting.

### Agent skill

`obelisk install` installs the separate docs-only agent skill from
`tommy0103/obelisk-skill`. In local-only mode, each query command refreshes the
local index when write ownership is available and exits; for continuous
background syncing or multi-machine hosting, use `obelisk serve start` and
`obelisk remote set` below.

### Headless multi-machine server & remote sync (`obelisk serve` / `obelisk remote`)

Any machine with `@obelisk-apps/cli` installed can host a shared private or
Tailscale Obelisk store (`obelisk serve`) so laptops, desktops, and headless
devboxes sync their transcripts and query a unified multi-machine history
without changing the four-verb agent runtime (`--build`, `--search`, `--query`,
`--attune`; see [ADR-0022](../../docs/adr/0022-headless-stateful-serve-and-multi-machine-sync.md)):

```bash
# On the server machine (binds Tailscale IP, loopback 127.0.0.1, or private LAN IP)
obelisk serve start --tailscale --machine-name Studio-Hub
obelisk serve status

# On each client machine (runs the exact onboarding command printed by "serve start")
obelisk remote set http://100.x.y.z:7432 --token obk_... --name Travel-MBP
obelisk remote status

# Existing agent commands now flush recent turns and query the remote store transparently;
# pass --local to force local ~/.obelisk/obelisk.sqlite on a single invocation:
obelisk --search "auth token refresh"
obelisk --local --search "local-only check"

# Manual foreground sync, machine revocation, or returning to local-only mode
obelisk remote sync
obelisk serve revoke m_<32-hex>
obelisk remote clear
obelisk serve stop
```

- Layer 1 `obelisk serve` refuses wildcard (`0.0.0.0` / `::`) and public
  Internet binds, stores only SHA-256 credential digests in `0600`
  `~/.obelisk/server.json`, scopes remote sessions as `<machine_id>@<session_id>`,
  and yields write ownership when Desktop `Obelisk.app` is active on the same host.
- `obelisk serve start` and `obelisk remote set` register zero-root user-level
  autostart services (macOS `LaunchAgents`, Linux `systemd --user`, Windows Task
  Scheduler `ONLOGON`), falling back to a `dataDir`-scoped detached background
  daemon with lazy CLI self-revive in custom `OBELISK_HOME` or container
  environments.
- `@parcel/watcher` is installed as an optional dependency for native directory
  watching and degrades automatically to pure-Node polling when omitted
  (`npm install --omit=optional`).

### Local session storage mode (`sessionStorageMode`)

By default (`"sessionStorageMode": "external"`), local indexing stores bounded
10,000-character rows in `obelisk.sqlite` and reads untruncated `raw()` text on
demand from provider files on disk. Switching to `"self-contained"` stores
lossless compressed USF turns inside `obelisk.sqlite` so sessions remain
searchable, inspectable via `raw()`, and exportable via `obelisk trace export`
even after raw `.jsonl` transcripts are cleaned up on disk:

```bash
# Inspect or update sessionStorageMode in ~/.obelisk/settings.json
obelisk config session-storage-mode
obelisk config session-storage-mode self-contained

# Optional: upgrade readable historical external sessions in bulk
obelisk --build
```

- Switching to `self-contained` applies immediately to new and newly appended
  sessions using cursor-preserving incremental USF turn folding; while a
  watched transcript still exists on disk, live edits and rewinds continue to
  sync, and once the raw transcript is removed on disk, the self-contained
  session is retained across incremental refreshes and `obelisk --build`.
- Switching back to `external` leaves existing `self-contained` sessions intact.

### Local database compaction (`obelisk compact`)

Fresh 1.0 databases initialize SQLite with `auto_vacuum = INCREMENTAL` and reclaim
freed pages automatically in bounded idle slices. Existing `0.x` databases keep
`auto_vacuum = NONE` across automatic index upgrades so startup never requires
temporary disk space; run `obelisk compact` once on demand (requiring at least
`2x` DB size + `256 MiB` free disk space when the database and system temp
directory share a volume, or `1x` + `256 MiB` on each volume when `SQLITE_TMPDIR`
points to a separate disk) to defragment cold B-tree pages, reclaim
historical freelist pages, and permanently enable incremental auto-vacuum:

```bash
# Full defragmentation + one-time upgrade to auto_vacuum=INCREMENTAL
obelisk compact

# Zero-copy online freelist reclamation on an already-incremental database
obelisk compact --incremental
```

- `obelisk compact` always targets the local host database (ignoring `remote.json`)
  and refuses to run while Desktop `Obelisk.app` owns index writes.

### Trace interoperability & standalone raw ingestion (`obelisk trace`)

`obelisk trace` exports, converts, imports, and shows lossless sessions across **USF v1**
(`.usf.json` / `.usf.jsonl`), **Harbor ATIF 1.8** (`.atif.json`),
**Hugging Face `STS-Format`** (`.sts.jsonl`), and **standalone raw provider
transcripts** (relocated `.jsonl` / `.json` files, multi-file session
directories, `.jsonl.zst` / `.jsonl.zstd` compressed archives, or `-` for
`stdin`) without altering the four-verb agent retrieval contract (`--build`,
`--search`, `--query`, `--attune`):

```bash
# Export indexed sessions (defaults to --profile published, stripping host paths & inactive branches)
obelisk trace export --session-id <id> --out session.atif.json
obelisk trace export --source claude --after 2026-01-01T00:00:00Z --format sts --out traces.sts.jsonl
obelisk trace export --all --format atif --out-dir ./atif-traces

# Convert external traces or standalone raw transcripts/directories/archives without touching obelisk.sqlite
obelisk trace convert ./trajectory.atif.json --to sts --out ./trajectory.sts.jsonl
obelisk trace convert ./archived-rollout.jsonl.zst --to atif --out ./rollout.atif.json
cat ./trajectory.sts.jsonl | obelisk trace convert - --to usf --profile local

# Import external USF / ATIF 1.8 / HF STS or relocated raw provider transcripts/directories as self-contained sessions
obelisk trace import ./trajectory.atif.json
obelisk trace import ./relocated-claude-session.jsonl
obelisk trace import ./kimi-session-dir --from kimi

# Read traces in the browser: the 20 most recent indexed sessions, chosen ones, or any trace/raw transcript path
obelisk trace view
obelisk trace view --session-id <id>
obelisk trace view ./trajectory.atif.json
obelisk trace view ./relocated-claude-session.jsonl

# Write the viewer and the traces to a directory for a static host
obelisk trace view --session-id <id> --export-static ./site
```

- `export` reads `'self-contained'` sessions directly from in-DB `usf_turns` and
  re-parses `'external'` sessions from their provider source without the
  10,000-character hot-table truncation limit. If an `'external'` session's
  source artifact is unavailable, export fails closed with a nonzero exit code.
- `convert`, `import`, and `view` auto-detect USF v1, ATIF 1.8, HF STS, and all
  13 standalone file/directory built-in providers (`claude`, `codex`, `pi`,
  `omp`, `deepseek`, `dsbot`, `kimi`, `antigravity`, `antigravity-cli`,
  `codexhost-antigravity`, `copilot`, `kiro`, `minimax`). Pass `--from <id>`
  (or `--format <id>` in `trace view`) to select a specific wire-compatible
  fork (`omp`, `dsbot`, `antigravity-cli`). Multi-session SQLite store
  providers (`opencode`, `hermes`, `devin`, `zcode`) fail closed on standalone
  file flags; index the store and run `obelisk trace export --source <id>`
  instead.
- `import` respects the desktop daemon's `__app_heartbeat__` ownership and
  acquires `writer.lock.sqlite` before persisting imported sessions as
  `'self-contained'` (`origin.machine_id` defaults to `'imported'` unless
  `--machine-id` is supplied). Importing a relocated backup of an already
  indexed local `'external'` session upgrades it in-place to `'self-contained'`
  without creating a duplicate row. Imported sessions are immediately queryable
  via `sql()`, `--search`, `--query`, `raw()`, and the Desktop app.
- `view` serves the bundled viewer on `127.0.0.1` until Ctrl+C and opens the
  browser (`--no-open` only prints the address, `--port <n>` fixes the port).
  While it runs, any user of this computer can open the address. It takes a
  trace file, `-` for stdin (`--format` when the format cannot be detected), or
  the same session filters as `export`. Browsing skips sessions whose source
  artifact is gone, with a warning; a session named by `--session-id` fails
  closed as in `export`.
- `view --export-static <dir>` starts no server. It writes to a new or empty
  directory and defaults to `--profile published`, which removes machine and
  source identity, working directories and inactive branches before anything is
  written. Message and tool text is kept as written, so check it before
  publishing. Open the result through a web server, not as a `file://` page.
  `--no-preload` writes the viewer alone, without reading the index.
- All `obelisk trace` warnings and errors are written to `stderr`, leaving
  `stdout` empty on failure so pipeline redirects are never polluted.

DeepSeek Harness history defaults to `$DSH_HOME/sessions`, or
`~/.dsh/sessions` when `DSH_HOME` is unset or blank. Like DSH, Obelisk expands
bare `~`, `~/` and `~\` home prefixes and resolves relative `DSH_HOME` values
against the process working directory. An explicitly configured DeepSeek
source directory takes precedence and already names the sessions directory.

Codex history defaults to `$CODEX_HOME`, or `~/.codex` when `CODEX_HOME` is
unset or blank (expanding bare `~`, `~/` and `~\` and resolving relative values
against the process working directory). An explicit `providerRoots.codex`
setting in `settings.json` takes precedence and accepts either a single root
string or a non-empty array of absolute or `~`-prefixed root paths as the
complete set of Codex roots (include `~/.codex` explicitly if you want it
indexed alongside additional roots). Removing a root from `providerRoots.codex`
retains cached sessions during ordinary refresh and publishes only the
configured roots on a deliberate `--build` rebuild; an unavailable previously
indexed root that remains configured blocks destructive rebuilds.

### Archived Codex pages

For a single configured Codex root, the repository utility can materialize the
history selected in `state_5.sqlite` from overlapping, compressed rollout pages.
Supply an existing destination directory outside the Codex root:

```sh
node --experimental-strip-types scripts/project-codex-pages.mjs <codex-root> <thread-id> <projection-directory> > projection-entry.json
```

Install the resulting entry as `codex-page-projection.json` next to `settings.json`.
To configure several threads, place the entries in a `projections` array inside
a JSON object. Run `obelisk --build` to reindex the selected histories.
The native archives remain read-only. If Codex changes the selected head or
one of the validated files changes, rebuild reports the conflict and retains
the last published index. The projection directory must remain available for
raw lookup and future rebuilds.

### Index access errors

Search and query read from SQLite, but their pre-query refresh also needs write
access to `~/.obelisk/obelisk.sqlite`, its directory (including SQLite sidecars),
and the writer-lease file. A sandbox that permits reading the index but denies
these writes can therefore block a query before its script runs.

The CLI checks index writability before source discovery and stops on a shared
read-only writer failure instead of retrying every transcript. It reports the
index path and preserves the original error for SQLite read-only/cannot-open
failures and filesystem `EACCES`, `EPERM`, or `EROFS` at index access boundaries.
A source database's read-only error is not enough to blame the index: after a
safe rollback the CLI checks the writer again, and a readable sibling can still
index when only that source failed. No stale-result fallback,
automatic permission change, or alternative index is selected. If a host
sandbox is responsible, request host-approved permissions and retry the same
command with the same retrieval scope; persistent failures still exit nonzero.
