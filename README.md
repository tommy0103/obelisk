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

Past Antigravity, Antigravity CLI, Claude Code, Codex, GitHub Copilot, DeepSeek Harness, Devin, Dim, DS Bot, Hermes Agent, Kiro, Kimi Code, OMP, OpenCode, Pi, and ZCode sessions -- queryable by your agent, browsable by you.

**English** · [中文](README.zh-CN.md)

</div>

<br />

Obelisk indexes your local coding-agent history into one SQLite database and
serves it to two audiences:

- **Agents** — the `obelisk` CLI plus an agent skill that teaches coding agents
  to search their own session history. The agent writes JS queries, runs them
  locally, and answers in plain language.
- **Humans** — an Electron desktop app to browse sessions, manage memories,
  view usage stats, and see weekly recap cards.

Both read the same `~/.obelisk/obelisk.sqlite`, kept fresh by watching every
configured provider directory.

20K lines of scattered JSONL → something your agent can `search()` and `sql()`
against in milliseconds.

## Use it from your agent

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

### Install

#### Install with your agent (recommended)

The shortest path is to give the bootstrap guide directly to a coding agent
with shell access. Paste this as a prompt into Claude Code, Codex, or another
agent — not into your terminal:

```text
Install Obelisk by fetching and following this guide:
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/SKILL.md
```

The agent will ask before changing your machine, install and verify the CLI,
then ask whether the formal `/obelisk` skill should be installed for the current
project or globally. The bootstrap guide is only for one-time setup; it is not
the query skill itself.

#### Install manually

Obelisk requires Node.js 22.13 or newer. Install the platform-neutral CLI
(zero runtime npm dependencies — it uses Node's built-in SQLite):

```bash
npm install --global @obelisk-apps/cli
obelisk --version
```

On macOS, Linux, or WSL, the CLI-only installer is equivalent:

```bash
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/install.sh | sh
```

Then install the agent skill:

```bash
obelisk install
```

`obelisk install` delegates to the standard skills installer for
`tommy0103/obelisk-skill`. Then in any agent session: `/obelisk <your question>`.
First run builds the index (~5 seconds for 100 sessions); after that it
rebuilds incrementally.

#### Install with Nix

Add `inputs.obelisk.url = "github:tommy0103/obelisk";` to your flake.
The `cli` package (also `default`) provides `obelisk`, `skill` contains the
retrieval docs, and `app` provides the `obelisk-app` desktop launcher. All
three use the revision in your `flake.lock`.

| Nix system | Packages |
| --- | --- |
| `x86_64-linux`, `aarch64-darwin`, `x86_64-darwin` | `app`, `cli`, `skill` |
| `aarch64-linux` | `cli`, `skill` |

On Windows, install the native CLI with npm as shown above. Nix inside WSL
uses the corresponding Linux packages.

For a one-option installation, see the [Obelisk Home Manager module](nix/README.md).

This Home Manager example installs the CLI, links the retrieval skill into
Pi's skill directory, and adds the desktop app where available. It assumes
`inputs` and `pkgs` are in scope.

```nix
let
  obelisk = inputs.obelisk.packages.${pkgs.stdenv.hostPlatform.system};
in {
  home.packages = [ obelisk.cli ] ++ pkgs.lib.optional (obelisk ? app) obelisk.app;
  home.file.".pi/agent/skills/obelisk".source =
    "${obelisk.cli}/share/skills/obelisk/obelisk";
}
```

For another agent, change the link destination to its skill directory.
To update all three together, run `nix flake update obelisk` in your
configuration and apply it again.

### How it works

```text
You ask a question
  ↓
Agent writes a JS query against the SQLite index
  ↓
Runs it via obelisk --query <script>
  ↓
Reads the JSON result, answers in natural language
```

Default query surface (CLI 0.3.0+): `overview()`, `sessions()`, `search()`,
`messages()`, `memories()`, `summaries()`, and `sql()`.
Specialized helpers and legacy script globals remain available.
Signatures, options, and query patterns live in the
[API reference](skill-doc/references/api-reference.md).

### Memory layer

When a retrieval produces a conclusion worth keeping, the agent proposes a
markdown memory file. After your approval, it registers the file with
`obelisk --attune <script>`. Memories are recalled via `memories()` in future
sessions — a synthesis cache, not a replacement for raw evidence.

### Recap

The optional `/obelisk recap` flow turns a period of sessions into shareable
weekly/monthly recap cards. It loads its references only for explicit recap
intent, starting at
[skill-doc/references/recap/overview.md](skill-doc/references/recap/overview.md)
and proceeding card by card.

## Browse it in the app

<div align="center">
  <img src=".github/assets/app-screenshot.png" alt="Obelisk app" width="720">
</div>

- **Sessions** — browse all sessions with search, project filtering, readable tool calls (diffs, terminal output, file viewers)
- **Memory** — list and detail views for registered memory files
- **Activity** — GitHub-style heatmap, weekly/cumulative token charts
- **Recap** — shareable weekly/monthly recap cards with archetype theming
- **Settings** — data source configuration, auto-refresh, rebuild index

Prebuilt releases are available for macOS and Linux amd64 from
[Releases](https://github.com/tommy0103/obelisk/releases), with in-app updates
(Sparkle on macOS, `DebUpdater` on Debian installations). On macOS, Windows,
and Linux you can also run the app from source — Node.js 22.13+ for the build
tools; the app itself runs on Electron's embedded Node:

```bash
git clone https://github.com/tommy0103/obelisk.git
cd obelisk/app
npm ci
npx --no-install electron-builder install-app-deps
npm run dev
```

Debugging, packaging, and the release workflow are maintainer docs; they live
in [CONTRIBUTING.md](CONTRIBUTING.md#desktop-app-development-and-release).

Note: while the desktop app is running it owns index writes, so CLI invocations
stay read-only.

## What gets indexed

Every provider projects into the same shared layers; a few layers exist only
where the source tool has the concept:

| Layer | What's captured | Availability |
|-------|-----------------|--------------|
| **Sessions** | Title, project, timestamps, git branch, source | all providers |
| **Messages** | Full text, model, token usage, parent chain | all providers |
| **Tool calls** | Tool name, input, file paths | all providers |
| **Subagents** | Agent type, description, full conversation | Claude Code, Codex, DeepSeek Harness, Devin, Dim, DS Bot, Hermes Agent, Kiro V3, Kimi Code, OpenCode, ZCode |
| **Summaries** | Session summaries emitted by the provider | Devin, Dim, Kiro V3, Kimi Code, MiniMax Code, OpenCode |
| **Workflows** | Workflow script, result, and per-agent transcripts | Claude Code |
| **Memories** | Conclusions linked to source sessions | registered markdown files |

Full-text search via FTS5 covers all layers. Per-provider source locations are
listed under [Provider coverage](#provider-coverage).

## Provider coverage

Every provider indexes into the same schema; rows carry a `source` value and
non-Claude IDs are provider-prefixed so they cannot collide.

| Provider | Default source |
| --- | --- |
| Antigravity | `~/.gemini/antigravity/brain` (`transcript_full.jsonl` / `transcript.jsonl`) + `conversation_summaries.db` |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain` (`transcript_full.jsonl` / `transcript.jsonl`) + `conversation_summaries.db` |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` |
| GitHub Copilot | VS Code `User` data roots (Chronicle store + workspace transcripts) |
| DeepSeek Harness | `~/.dsh/sessions` (or `$DSH_HOME/sessions`) |
| Devin | `~/.local/share/devin/cli/sessions.db` (or `$XDG_DATA_HOME/devin/cli`; `%APPDATA%\devin\cli` on Windows), shared by Devin CLI and Desktop |
| Dim | `~/.dimcode/rust/dimcode.sqlite` (or `$DIMCODE_HOME/rust/dimcode.sqlite`) |
| DS Bot | `~/.ds-bot/sessions` (override via `providerRoots.dsbot` in `settings.json`) |
| Hermes Agent | `~/.hermes/state.db` (or `$HERMES_HOME/state.db`) |
| Kiro | `~/.kiro/sessions` and the platform `kiro-cli/data.sqlite3` store |
| Kimi Code | `~/.kimi-code/sessions` (or `$KIMI_CODE_HOME/sessions`) |
| MiniMax Code | `~/.minimax/v2/sessions` (or `$MINIMAX_DATA_DIR`, `$MAVIS_DATA_DIR`) |
| OMP | `~/.omp/agent/sessions` |
| OpenCode | `~/.local/share/opencode/opencode.db` (or `$XDG_DATA_HOME/opencode`, `$OPENCODE_DB`, channel stores; V1/V2 SQLite, earlier JSON formats are not indexed) |
| Pi | `~/.pi/agent/sessions` |
| ZCode | `~/.zcode/cli/db/db.sqlite` |

Where a provider attests superseded history, Obelisk preserves it as inactive
rows that normal queries omit; supported query helpers can opt in with
`includeInactive: true`.

| Provider | Superseded-history support |
| --- | --- |
| Pi | Branch, leaf, and compaction state attests inactive history |
| OMP | Branch, leaf, and compaction state attests inactive history |
| ZCode | Rewind retention and compaction attest inactive history |
| Kimi Code | Undo/clear can attest supersession; preservation is a follow-up |
| Hermes Agent | Superseded history is not split: compaction-archived and rewound rows are both stored as `inactive` |
| OpenCode | Session revert state attests inactive history |
| Devin | Messages no live chain reaches (rewound turns, compacted history) are inactive |
| Dim | Non-default timeline branches are inactive; pre-compaction history stays visible |
| Claude Code | The source does not attest rewind or current-leaf state |
| Codex | Sessions have no branching semantics |

Non-default locations — a Pi `--session-dir`, an OMP custom root, a DS Bot
directory (`providerRoots.dsbot`), an OpenCode data root (an explicit
configured root overrides `$OPENCODE_DB`), the VS Code Insiders `User`
directory — can be selected in the app's **Settings**.

To index multiple Claude Code configuration directories (for example,
separate `CLAUDE_CONFIG_DIR` profiles), set `providerRoots.claude` in
`settings.json` to an array of absolute or `~`-prefixed paths:

```json
{
  "providerRoots": {
    "claude": ["~/.claude", "~/profiles/claude-work"]
  }
}
```

When an array is configured, it is the complete set of Claude Code roots (the
default `~/.claude` directory is included only if listed). Ordinary refreshes
retain cached history if a root is removed from the list; a full rebuild
(`obelisk --build` or **Rebuild index** in **Settings**) publishes only the
currently configured set. Existing Settings actions preserve the configured
array rather than replacing it with a single folder.

Adapter internals (identity hashing, supersession replay, per-provider root
discovery) are documented in
[retrieval semantics](skill-doc/references/retrieval-semantics.md) and the
[ADRs](docs/adr/).

## Advanced configuration

Storage customization is opt-in. `OBELISK_HOME` has highest precedence, expands
a leading `~`, and must resolve to an absolute path; otherwise an existing
`~/.obelisk` keeps precedence. With `OBELISK_USE_XDG=1`, settings use
`$XDG_CONFIG_HOME/obelisk` (fallback `~/.config/obelisk`) and the database,
writer lock, and `recap/` use `$XDG_DATA_HOME/obelisk` (fallback
`~/.local/share/obelisk`). An `OBELISK_HOME` root contains `settings.json`,
`obelisk.sqlite`, `writer.lock.sqlite`, and `recap/`. Without either option,
Obelisk uses `~/.obelisk`.

Custom and XDG layouts do not automatically migrate existing data, including
`~/.claude/obelisk.sqlite`; move files manually if needed. Obelisk emits a
one-time warning with a link to this section when that legacy database is found.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening
a PR — it is short, and it is written from what actually blocked past PRs rather
than from generic style rules. The parts worth knowing up front:

- **Run every claim in your PR description end to end.** The most common reason a
  PR stalls here is a capability that is advertised but unreachable — including
  inputs shown in screenshots.
- **Assert the requirement, not the implementation.** Copy the sentence from the
  issue into your test name.
- **Transcript content is attacker-controlled.** Obelisk indexes third-party
  agent logs; anything reaching `shell.*`, `fs.*`, `innerHTML`, or DDL is
  deny-by-default.
- **Re-run verification after merging main.** A merge voids every result above
  it, including your own noted limitations.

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

Obelisk is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-only); see [LICENSE](LICENSE). Derivative works are welcome: if you distribute a modified version, please keep the per-file copyright notices intact and mark your modifications prominently with a date, as AGPL-3.0 §5 requires.
