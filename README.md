<div align="center">

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/obelisk-horizon-dark.svg">
    <img src=".github/assets/obelisk-horizon-satin.svg" alt="Obelisk — Sessions Fade. Context Stands." width="760">
  </picture>
</p>

[![stars](https://img.shields.io/github/stars/tommy0103/obelisk?style=flat-square)](https://github.com/tommy0103/obelisk/stargazers)
[![Desktop version](https://img.shields.io/github/v/release/tommy0103/obelisk?label=Desktop&style=flat-square)](https://github.com/tommy0103/obelisk/releases)
[![CLI version](https://img.shields.io/npm/v/%40obelisk-apps%2Fcli?label=CLI&style=flat-square)](https://www.npmjs.com/package/@obelisk-apps/cli)
[![license](https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square)](LICENSE)

Local-first coding-agent memory and multi-machine session archive — index 17 harnesses into one SQLite store, sync across machines over Tailscale or LAN, query from any agent, or export lossless traces.

**English** · [中文](README.zh-CN.md)

</div>

<br />

Obelisk turns scattered coding-agent transcripts (Antigravity, Antigravity CLI,
Claude Code, Codex, CodexHost Antigravity, GitHub Copilot, DeepSeek Harness,
Devin, DS Bot, Hermes Agent, Kiro, Kimi Code, MiniMax Code, OMP, OpenCode, Pi,
and ZCode) into one queryable SQLite + FTS5 archive:

- **Multi-machine sync** — run a headless `obelisk serve` store on one host and
  sync laptops or devboxes continuously via zero-root background daemons, so
  every machine queries the same unified history.
- **Agent retrieval & memory** — give any coding agent `/obelisk <question>` to
  run millisecond JS/SQL queries over past sessions and maintain human-approved
  durable memories.
- **Lossless traces & desktop app** — export, convert, import, and inspect
  sessions across USF v1, Harbor ATIF 1.8, Hugging Face STS, and raw
  transcripts (`obelisk trace`), or browse them in the Electron app.

## Quick start

### Ask your agent

<div align="center">
  <img src=".github/assets/demo.png" alt="Obelisk skill demo" width="720">
</div>

```text
/obelisk 上次 auth bug 最后到底改了哪些文件，为什么这么改
/obelisk 这个文件最近在哪些 sessions 里被反复修改
/obelisk 找出最近失败的 tool calls，它们分别发生在哪些任务里
/obelisk 那个 review workflow 的 subagents 各自结论是什么
/obelisk recap this week
```

### Sync across machines

```bash
# 1. On your hub machine (binds Tailscale IP, loopback, or private LAN)
obelisk serve start --tailscale --machine-name Studio-Hub

# 2. On each laptop or devbox (uses the onboarding command printed above)
obelisk remote set http://100.x.y.z:7432 --token obk_... --name Travel-MBP

# 3. Existing CLI and /obelisk queries now search every machine transparently
obelisk --search "auth token refresh"
obelisk --local --search "local-only check"
```

### Install

#### Install with your agent (recommended)

Paste this prompt into Claude Code, Codex, or another coding agent with shell
access — not into your terminal:

```text
Install Obelisk by fetching and following this guide:
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/SKILL.md
```

The agent asks before modifying your machine, installs and verifies the CLI,
then asks whether to install the `/obelisk` skill globally or for the current
project.

#### Install manually

Requires **Node.js 22.13+** (uses Node's built-in `node:sqlite`; zero required
runtime dependencies, with optional `@parcel/watcher` for native file watching
and automatic polling fallback):

```bash
npm install --global @obelisk-apps/cli
obelisk --version
obelisk install
```

On npm 11+, you can safely ignore the `allowScripts` warning for
`@parcel/watcher` (`build-from-source.js`): prebuilt native binaries are
already installed for common platforms, so no `--allow-scripts` override is
needed.

On macOS, Linux, or WSL, the shell installer is equivalent to `npm install`:

```bash
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/install.sh | sh
```

`obelisk install` delegates to the skills installer for
`tommy0103/obelisk-skill`. First run builds `~/.obelisk/obelisk.sqlite` (~5s
for 100 sessions); later runs update incrementally.

#### Install with Nix

Add `inputs.obelisk.url = "github:tommy0103/obelisk";` to your flake (see the
[Home Manager module](nix/README.md) for a one-option setup):

| Nix system | Packages |
| --- | --- |
| `x86_64-linux`, `aarch64-darwin`, `x86_64-darwin` | `app`, `cli` (`default`), `skill` |
| `aarch64-linux` | `cli` (`default`), `skill` |

```nix
let
  obelisk = inputs.obelisk.packages.${pkgs.stdenv.hostPlatform.system};
in {
  home.packages = [ obelisk.cli ] ++ pkgs.lib.optional (obelisk ? app) obelisk.app;
  home.file.".pi/agent/skills/obelisk".source =
    "${obelisk.cli}/share/skills/obelisk/obelisk";
}
```

Change the target path for another agent; run `nix flake update obelisk` to
update all three together.

## Multi-machine sync & headless server

`obelisk serve` and `obelisk remote` turn any machine with the CLI into a
shared private archive without changing the agent query protocol:

```text
Laptop / Devbox (background sync daemon)  ──▶  obelisk serve (Tailscale / LAN)
  └─ obelisk --search / --query / --attune       ├─ unified obelisk.sqlite + CAS
     flushes recent turns, queries hub           └─ QuickJS-NG WASM query sandbox
```

| Command | Purpose |
| --- | --- |
| `obelisk serve [start \| stop \| status \| revoke]` | Run in foreground or install a background server (`--tailscale`, `--host`, `--port`), inspect registered machines, or revoke a client (`m_<32-hex>`) |
| `obelisk remote <set \| status \| sync \| clear>` | Pair a client with a server, start background transcript sync, trigger a foreground sync, or return to local-only mode |
| `obelisk --local <command>` | Bypass `remote.json` for a single invocation and target local `~/.obelisk/obelisk.sqlite` |

Key guarantees and boundaries:

- **Private network only (Layer 1)** — `obelisk serve` refuses wildcard
  (`0.0.0.0` / `::`) and public Internet binds, and stores only SHA-256 token
  digests in `0600` `~/.obelisk/server.json`.
- **Zero-root background daemons** — `serve start` and `remote set` register
  user-level autostart services (`LaunchAgents` on macOS, `systemd --user` on
  Linux, Task Scheduler `ONLOGON` on Windows), falling back to an isolated
  daemon with lazy CLI self-revive.
- **Sandboxed remote queries** — remote `--query` scripts run inside a
  QuickJS-NG WASM sandbox backed by a Node `--permission` read worker pool.
  Remote sessions are namespaced as `<machine_id>@<session_id>`.

Full options and operational details live in
[packages/cli/README.md](packages/cli/README.md#headless-multi-machine-server--remote-sync-obelisk-serve--obelisk-remote)
and [ADR-0022](docs/adr/0022-headless-stateful-serve-and-multi-machine-sync.md).

## Agent retrieval, memory, and recap

### Query runtime

```text
You ask a question → Agent writes a JS query → obelisk --query <file.mjs> → JSON → Natural-language answer
```

Default query surface (CLI 0.3.0+): `overview()`, `sessions()`, `search()`,
`messages()`, `memories()`, `summaries()`, and `sql()`, alongside specialized
helpers (`fileHistory()`, `failures()`, `subagents()`, `raw()`). Boundaries and
full contracts live in [skill-doc/SKILL.md](skill-doc/SKILL.md) and the
[API reference](skill-doc/references/api-reference.md).

### Durable memory

When retrieval surfaces a conclusion worth keeping, the agent proposes a
markdown memory file and waits for your approval before registering it via
`obelisk --attune <file.mjs>`. Future sessions recall it with `memories()` (pass
`{ includeContent: true }` or call `raw(memory.id)` to read the full markdown
body directly, including across machines).

### Recap

The optional `/obelisk recap` flow turns a period of sessions into shareable
weekly/monthly recap cards. It loads its references only for explicit recap
intent, starting at
[skill-doc/references/recap/overview.md](skill-doc/references/recap/overview.md)
and proceeding card by card.

## Lossless traces & viewer

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/trace-viewer-dark.png">
    <img src=".github/assets/trace-viewer-light.png" alt="Obelisk USF trace viewer" width="720">
  </picture>
</div>

`obelisk trace` moves full, untruncated sessions between **USF v1**
(`.usf.json` / `.usf.jsonl`), **Harbor ATIF 1.8** (`.atif.json`),
**Hugging Face STS-Format** (`.sts.jsonl`), and 13 standalone raw provider
formats (single files, session directories, `.jsonl.zst` archives, or `-` for
stdin):

```bash
# Browse the 20 most recent indexed sessions, or any trace / raw transcript, in the browser
obelisk trace view
obelisk trace view ./trajectory.atif.json

# Export indexed sessions (defaults to --profile published, stripping host paths & inactive branches)
obelisk trace export --source claude --after 2026-01-01T00:00:00Z --format atif --out-dir ./atif-traces

# Convert between formats or raw transcripts without touching obelisk.sqlite
obelisk trace convert ./archived-rollout.jsonl.zst --to usf --out ./rollout.usf.json

# Import external traces or relocated transcripts as queryable self-contained sessions
obelisk trace import ./relocated-claude-session.jsonl

# Export a self-contained static viewer bundle for hosting
obelisk trace view --session-id <id> --export-static ./site
```

| Subcommand | What it does |
| --- | --- |
| `obelisk trace export` | Export indexed sessions losslessly (reads in-DB `usf_turns` for `self-contained` sessions, re-parses disk sources for `external` sessions) |
| `obelisk trace convert` | Convert external traces or standalone raw transcripts across `usf`, `atif`, and `sts` without reading or writing `obelisk.sqlite` |
| `obelisk trace import` | Ingest external traces or relocated raw transcripts into `obelisk.sqlite` as `self-contained` sessions immediately queryable via `--search`, `--query`, and `raw()` |
| `obelisk trace view` | Serve the bundled USF trace viewer on `127.0.0.1`, or write a static viewer site via `--export-static <dir>` |

Format details and flags are documented in the
[USF v1 specification](docs/usf-spec.md) and
[packages/cli/README.md](packages/cli/README.md#trace-interoperability--standalone-raw-ingestion-obelisk-trace).

## Desktop app

<div align="center">
  <img src=".github/assets/app-screenshot.png" alt="Obelisk app" width="720">
</div>

- **Sessions** — search and filter sessions across providers, with structured tool-call views (diffs, terminal output, file viewers)
- **Memory** — browse and manage registered memory files
- **Activity** — GitHub-style heatmap and weekly/cumulative token charts
- **Recap** — shareable weekly/monthly recap cards with archetype theming
- **Settings** — source roots, auto-refresh, index rebuild

Prebuilt releases for macOS and Linux amd64 live on
[Releases](https://github.com/tommy0103/obelisk/releases) with in-app updates
(Sparkle on macOS, `DebUpdater` on Debian). To run from source (the app uses
Electron's embedded Node):

```bash
git clone https://github.com/tommy0103/obelisk.git
cd obelisk/app
npm ci
npx --no-install electron-builder install-app-deps
npm run dev
```

Maintainer debugging, packaging, and release docs live in
[CONTRIBUTING.md](CONTRIBUTING.md#desktop-app-development-and-release).

## Provider coverage

Every provider indexes into the same shared schema; rows carry a `source` value
and non-Claude IDs are provider-prefixed so they cannot collide.

| Layer | What's captured | Availability |
| --- | --- | --- |
| **Sessions** | Title, project, timestamps, git branch, source | All 17 providers |
| **Messages** | Text, thinking, model, token usage, parent chain | All 17 providers |
| **Tool calls** | Tool name, input, file paths, error results | All 17 providers |
| **Subagents** | Agent type, description, full conversation | Claude Code, Codex, DeepSeek Harness, Devin, DS Bot, Hermes Agent, Kiro, Kimi Code, OpenCode, ZCode |
| **Summaries** | Compaction and session summaries emitted by the provider | Claude Code, GitHub Copilot, Devin, Hermes Agent, Kimi Code, Kiro, MiniMax Code, OMP, OpenCode, Pi, ZCode |
| **Workflows** | Workflow script, result, and per-agent transcripts | Claude Code |
| **Memories** | Human-approved conclusions linked to source sessions | Registered markdown files |

| Provider | Default source |
| --- | --- |
| Antigravity | `~/.gemini/antigravity/brain` (`transcript_full.jsonl` / `transcript.jsonl`) + `conversation_summaries.db` |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain` (`transcript_full.jsonl` / `transcript.jsonl`) + `conversation_summaries.db` |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` (or `$CODEX_HOME`) |
| CodexHost Antigravity | `~/.codexhost` (or `$CODEXHOST_DATA_DIR`) |
| GitHub Copilot | VS Code `User` data roots (Chronicle store + workspace transcripts) |
| DeepSeek Harness | `~/.dsh/sessions` (or `$DSH_HOME/sessions`) |
| Devin | `~/.local/share/devin/cli/sessions.db` (or `$XDG_DATA_HOME/devin/cli`; `%APPDATA%\devin\cli` on Windows) |
| DS Bot | `~/.ds-bot/sessions` (override via `providerRoots.dsbot`) |
| Hermes Agent | `~/.hermes/state.db` (or `$HERMES_HOME/state.db`) |
| Kiro | `~/.kiro/sessions` and platform `kiro-cli/data.sqlite3` |
| Kimi Code | `~/.kimi-code/sessions` (or `$KIMI_CODE_HOME/sessions`) |
| MiniMax Code | `~/.minimax/v2/sessions` (or `$MINIMAX_DATA_DIR`, `$MAVIS_DATA_DIR`) |
| OMP | `~/.omp/agent/sessions` |
| OpenCode | `~/.local/share/opencode/opencode.db` (or `$XDG_DATA_HOME/opencode`, `$OPENCODE_DB`; V1/V2 SQLite) |
| Pi | `~/.pi/agent/sessions` |
| ZCode | `~/.zcode/cli/db/db.sqlite` |

Where a provider attests superseded history (rewinds, branch switches,
compaction), Obelisk preserves those rows as `inactive` — omitted by default,
opt-in via `includeInactive: true`:

| Provider | Superseded-history support |
| --- | --- |
| Pi, OMP | Branch, leaf, and compaction state attest `inactive` history |
| ZCode | Rewind retention and compaction attest `inactive` history |
| OpenCode | Session revert state attests `inactive` history |
| Devin | Messages unreachable from any live chain (rewinds, pre-compaction) are `inactive` |
| Hermes Agent | Compaction-archived and rewound rows are stored as `inactive` |
| Kimi Code | Undo/clear can attest supersession; preservation is a follow-up |
| Claude Code, Codex | Source does not attest rewind or branch state |

Custom roots (including multi-root arrays for `providerRoots.claude` and
`providerRoots.codex`) and `retiredProviders` can be configured in the app's
**Settings** or `~/.obelisk/settings.json`; see
[packages/cli/README.md](packages/cli/README.md) and the [ADRs](docs/adr/).

## Storage, maintenance, and caveats

- **Self-contained lossless storage** — default `external` mode truncates
  indexed text at 10,000 chars and reads full `raw()` payloads from disk. Run
  `obelisk config session-storage-mode self-contained` (followed by optional
  `obelisk --build`) to store compressed USF turns inside `obelisk.sqlite` so
  history survives deleted raw `.jsonl` files.
- **Database compaction** — fresh 1.0 databases use `auto_vacuum = INCREMENTAL`.
  For older `0.x` databases, run `obelisk compact` once to defragment pages,
  reclaim freelist space, and enable incremental auto-vacuum permanently (or
  `obelisk compact --incremental` for online zero-copy cleanup).
- **Custom data directories** — `OBELISK_HOME` (highest precedence, expands `~`,
  must resolve absolute) or `OBELISK_USE_XDG=1` (`$XDG_CONFIG_HOME/obelisk` for
  settings, `$XDG_DATA_HOME/obelisk` for DB/lock/`recap/`). Custom layouts do
  not auto-migrate `~/.claude/obelisk.sqlite`.
- **Write-ownership arbitration** — while Desktop `Obelisk.app` is open, it
  owns local index writes; CLI commands stay read-only, a same-host
  `obelisk serve` yields writes automatically, and `obelisk compact` refuses to
  run until the app closes.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before
opening a PR — it is short and captures what actually blocks PRs here:

- **Run every claim in your PR description end to end** from the outermost
  entry point.
- **Assert the requirement, not the implementation** — copy the sentence from
  the issue into your test name.
- **Treat transcript content as attacker-controlled** — anything reaching
  `shell.*`, `fs.*`, `innerHTML`, or DDL is deny-by-default.
- **Re-run verification after merging main** — a merge voids every prior check.

---

## Star History

<a href="https://www.star-history.com/?repos=tommy0103%2Fobelisk&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&legend=top-left" />
 </picture>
</a>

## License

Copyright (C) 2026 tommy0103 and contributors.

Obelisk is licensed under the GNU Affero General Public License v3.0
(AGPL-3.0-only); see [LICENSE](LICENSE). Derivative works are welcome: if you
distribute a modified version, keep per-file copyright notices intact and mark
your modifications prominently with a date, as AGPL-3.0 §5 requires.
