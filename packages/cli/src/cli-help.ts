// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === '--help' || arg === '-h';
}

export const SHORT_USAGE = `Usage:
  obelisk --help | -h
  obelisk --version | -v
  obelisk install [skills options]
  obelisk config session-storage-mode [external | self-contained]
  obelisk serve [start | stop | status | revoke] [options]
  obelisk remote <set | status | clear | sync> [options]
  obelisk compact [--incremental] [--json]
  obelisk trace <export | convert | import | view> [--local] [options]
  obelisk share <session-id> [options]
  obelisk [--local] --build
  obelisk [--local] --search "text" [--limit N] [--project-path PATH] [--session-id ID] [--snippet-tokens N] [--context-limit 0..6] [--after ISO] [--before ISO] [--source ID] [--nonce TOKEN] [-- literal text...]
  obelisk [--local] --query <file.js>
  obelisk [--local] --attune <file.js>
`;

export const TOP_LEVEL_HELP = `Obelisk CLI — local coding-agent session index, retrieval runtime, and trace tools.

${SHORT_USAGE}
Commands & Options:
  --help, -h               Show this help message and exit
  --version, -v            Print installed CLI version
  --local                  Force local ~/.obelisk/obelisk.sqlite even when a remote server is configured
  install [options]        Install the Obelisk agent skill (forwards options to "npx skills add")
  config <setting>         Inspect or update local Obelisk settings in ~/.obelisk/settings.json
                           Run "obelisk config --help" for available settings
  serve [subcommand]       Run or manage the headless multi-machine Obelisk server (loopback / Tailscale / LAN)
                           Run "obelisk serve --help" for server options and autostart commands
  remote <subcommand>      Connect this machine to a remote Obelisk server with automatic background sync
                           Run "obelisk remote --help" for remote primary configuration
  compact [options]        Defragment local obelisk.sqlite, reclaim freelist pages, and enable incremental auto-vacuum
                           Run "obelisk compact --help" for options
  trace <subcommand>       Export, convert, import, or view agent traces (USF v1, ATIF 1.8, HF STS,
                           or standalone raw provider transcripts)
                           Run "obelisk trace --help" or "obelisk trace <subcommand> --help"
  share <session-id>       Create a redacted, readable session snapshot for sharing
                           Run "obelisk share --help" for options and privacy behavior

Retrieval & Index Runtime:
  --build                  Force a full index rebuild of ~/.obelisk/obelisk.sqlite
  --search <text>          Full-text search across indexed messages (emits JSON array)
    --limit <n>            Maximum search hits
    --project-path <path>  Filter by project path
    --session-id <id>      Filter by session ID
    --snippet-tokens <n>   Bounded excerpt token budget
    --context-limit <0..6> Surrounding context messages per hit
    --after <iso>          Include messages at or after ISO-8601 timestamp
    --before <iso>         Include messages at or before ISO-8601 timestamp
    --source <id>          Filter by provider ID (e.g. claude, codex, pi)
    --nonce <token>        Invocation nonce for self-session detection
    -- <text...>           Treat remaining tokens as literal search text
  --query <file.js>        Execute a read-only Obelisk query script (emits JSON)
                           "return help()" in the script lists the helpers it can call;
                           run "obelisk --query --help" for details and an example
  --attune <file.js>       Execute a memory mutation script (remember / forget; emits JSON)
`;

export const SHARE_HELP = `Usage:
  obelisk share <session-id> [options]

Create a readable, versioned snapshot of one locally indexed session. This command
writes only the requested HTML and JSONL files and does not modify the Obelisk index.

Options:
  --out <path-or-dir>  Output file prefix or directory (default: current directory)
  --redact             Redact secrets and local home paths (default)
  --no-redact          Keep detected content; requires --yes for high-risk secrets
  --yes, -y            Confirm an unredacted export containing high-risk secrets
  --html-only          Write only the offline HTML artifact
  --jsonl-only         Write only the versioned JSONL artifact
  --dry-run, --preview Show export metadata and privacy findings without writing files
  --help, -h           Show this help message and exit
`;

export const QUERY_HELP = `Usage:
  obelisk [--local] --query <file.js>

Run a JavaScript file against the index. The file is the body of an async
function, and its return value is printed as JSON. The helpers only read the
index, but a local script runs with your privileges, so run only scripts you
trust.

To see what a script can call, run one of these as the script:
  return help();                  List the helpers
  return help('search');          Show one helper's signature, options and result
  return help('tables');          List the public tables
  return help('table:messages');  Show one table's columns

Example (tools.js, run with "obelisk --query tools.js"):
  return sql('SELECT name, COUNT(*) AS calls FROM tool_calls GROUP BY name ORDER BY calls DESC LIMIT 3');

Options:
  --local     Query local ~/.obelisk/obelisk.sqlite even when a remote server is configured
  --help, -h  Show this help message and exit
`;

export const TRACE_HELP = `Usage:
  obelisk trace <subcommand> [options]

Lossless interoperability across USF v1 (.usf.json / .usf.jsonl),
Harbor ATIF 1.8 (.atif.json), Hugging Face STS-Format (.sts.jsonl),
and standalone raw coding-agent transcripts (files, session directories,
.jsonl.zst / .jsonl.zstd archives, or stdin).

Subcommands:
  export    Export indexed sessions from obelisk.sqlite / local provider artifacts
  convert   Convert external or standalone raw transcripts across usf, atif, and sts without DB access
  import    Import external or standalone raw transcripts into obelisk.sqlite as self-contained sessions
  view      Serve the bundled USF trace viewer locally or export a static site

Options:
  --help, -h  Show help for "obelisk trace" or a subcommand

Run "obelisk trace <subcommand> --help" for subcommand options and defaults.
`;

export const TRACE_EXPORT_HELP = `Usage:
  obelisk trace export [selection options] [output options]

Export indexed sessions losslessly. Self-contained sessions read from in-DB
usf_turns; external sessions re-parse provider source files without truncation
(failing closed if a source artifact is missing).

At least one selection filter or --all is required.

Selection Options:
  --session-id <id>      Export specific session ID (repeatable)
  --project-path <path>  Filter by project path
  --source <id|all>      Filter by provider ID (e.g. claude, codex, pi, or all)
  --after <iso>          Keep sessions active at or after ISO-8601 timestamp
  --before <iso>         Keep sessions started at or before ISO-8601 timestamp
  --limit <n>            Maximum number of sessions to export
  --all                  Export all matching indexed sessions

Output Options:
  --format <fmt>         Output format: usf, atif, or sts (default: inferred from --out, else usf)
  --profile <profile>    published (default; strips host paths, origin & inactive branches) or local
  --out <file>           Write serialized output to a single file instead of stdout
  --out-dir <dir>        Write one file per session into <dir> (mutually exclusive with --out)
  --help, -h             Show this help message and exit
`;

export const TRACE_CONVERT_HELP = `Usage:
  obelisk trace convert <input-path | -> --to <usf|atif|sts> [options]

Convert external traces (USF v1, Harbor ATIF 1.8, Hugging Face STS-Format) or
standalone raw provider transcripts (files, session directories, .jsonl.zst /
.jsonl.zstd archives, or "-" for stdin) to USF v1, ATIF 1.8, or HF STS without
reading or modifying obelisk.sqlite.

Options:
  --to <fmt>             Target format: usf, atif, or sts (inferred when --out has .atif.json / .sts.jsonl)
  --from <fmt>           Source format: auto (default), usf, atif, sts, or standalone provider ID
                         (claude, codex, pi, omp, deepseek, dsbot, kimi, antigravity,
                         antigravity-cli, codexhost-antigravity, copilot, kiro, minimax)
  --profile <profile>    published (default; strips host paths, origin & inactive branches) or local
  --out <file>           Write output to a single file instead of stdout
  --out-dir <dir>        Write one file per session into <dir> (mutually exclusive with --out)
  --help, -h             Show this help message and exit
`;

export const TRACE_IMPORT_HELP = `Usage:
  obelisk trace import <input-path | -> [options]

Import external traces (USF v1, Harbor ATIF 1.8, Hugging Face STS-Format) or
standalone raw provider transcripts (files, session directories, .jsonl.zst /
.jsonl.zstd archives, or "-" for stdin) into obelisk.sqlite as self-contained
sessions (queryable via sql(), --search, --query, and raw()). Respects Desktop
daemon heartbeat ownership and writer lease locking.

Multi-session SQLite store providers (opencode, hermes, devin, zcode) must be
indexed first and exported via "obelisk trace export --source <id>".

Options:
  --from <fmt>           Source format: auto (default), usf, atif, sts, or standalone provider ID
                         (claude, codex, pi, omp, deepseek, dsbot, kimi, antigravity,
                         antigravity-cli, codexhost-antigravity, copilot, kiro, minimax)
  --machine-id <id>      Origin machine identifier (default: trace origin or "imported")
  --machine-name <name>  Human-readable origin machine label
  --help, -h             Show this help message and exit
`;

export const TRACE_VIEW_HELP = `Usage:
  obelisk trace view [<trace-path | ->] [options]

Inspect USF v1, Harbor ATIF 1.8, Hugging Face STS-Format, or standalone raw
provider transcripts (files, session directories, .jsonl.zst / .jsonl.zstd
archives, or "-" for stdin) in the bundled browser viewer. With no input path,
loads the 20 most recent readable indexed sessions (or sessions matching the
selection filters).

Input & Selection Options (mutually exclusive with <trace-path | ->):
  --session-id <id>      View specific indexed session ID (repeatable; fails closed if missing)
  --project-path <path>  Filter indexed sessions by project path
  --source <id|all>      Filter indexed sessions by provider ID (e.g. claude, codex, pi, or all)
  --after <iso>          Keep sessions active at or after ISO-8601 timestamp
  --before <iso>         Keep sessions started at or before ISO-8601 timestamp
  --limit <n>            Maximum indexed sessions to load (default: 20 when browsing)

Trace File & Profile Options:
  --format <fmt>         Input format: auto (default), usf, atif, sts, or standalone provider ID
                         (claude, codex, pi, omp, deepseek, dsbot, kimi, antigravity,
                         antigravity-cli, codexhost-antigravity, copilot, kiro, minimax)
  --profile <profile>    local (default when serving on 127.0.0.1) or published (default for --export-static)

Server & Static Export Options:
  --port <0..65535>      Loopback port on 127.0.0.1 (default: 0 for an ephemeral free port)
  --no-open              Print the local viewer URL without opening a browser
  --export-static <dir>  Write a self-contained static viewer directory instead of starting a server
  --no-preload           With --export-static <dir>, export the viewer shell alone without trace data
  --help, -h             Show this help message and exit
`;

export const CONFIG_SESSION_STORAGE_MODE_HELP = `Usage:
  obelisk config session-storage-mode [external | self-contained]

Inspect or update how local indexing persists session transcripts in settings.json
(honors OBELISK_HOME and XDG config layout):

  external        Default. Store bounded 10,000-char index rows in obelisk.sqlite
                  and read untruncated raw() text from provider files on disk.
  self-contained  Store lossless compressed USF turns inside obelisk.sqlite so
                  sessions remain fully queryable and exportable even after raw
                  provider JSONL transcripts are cleaned up on disk.

Switching to self-contained applies to new and newly modified sessions immediately;
run "obelisk --build" to upgrade readable historical external sessions in bulk.
Switching back to external keeps existing self-contained sessions intact.

Options:
  --help, -h      Show this help message and exit
`;

export const CONFIG_HELP = `Usage:
  obelisk config <setting> [value]

Inspect or atomically update local Obelisk settings (~/.obelisk/settings.json).

Settings:
  session-storage-mode [external | self-contained]
      Print the active session storage mode when omitted, or update it in settings.json.

Options:
  --help, -h  Show help for "obelisk config" or a specific setting
`;

export const SERVE_HELP = `Usage:
  obelisk serve [options]
  obelisk serve start [options]
  obelisk serve stop
  obelisk serve status [--json]
  obelisk serve revoke <machine_id>

Run a headless stateful Obelisk turn server over loopback (127.0.0.1), Tailscale
(100.64.0.0/10 or fd7a:115c:a1e0::/48), or a private LAN interface. Refuses
wildcard (0.0.0.0 / ::) and public Internet binds in Layer 1.

Subcommands:
  (none)               Run the server in the foreground until Ctrl+C
  start                Install & start background user-level autostart service (LaunchAgent /
                       systemd --user / Windows Task Scheduler, or isolated daemon)
  stop                 Stop the background server and remove its autostart registration
  status [--json]      Show live server health, autostart state, and registered client machines
  revoke <machine_id>  Immediately revoke a registered client machine (m_<32-hex>)

Server Options:
  --tailscale                        Auto-detect and bind to the active Tailscale interface IP
  --host <ip>                        Bind to a specific loopback, Tailscale, or RFC1918/ULA IP (default: 127.0.0.1)
  --port <0..65535>                  TCP port to listen on (default: 7432; 0 selects an ephemeral free port)
  --query-concurrency <n|low|medium|high>
                                     Read-only query worker pool concurrency (low=2, medium=4, high=8, or 1..32)
  --query-timeout <sec>              Hard wall-clock timeout per remote --query script (default: 120)
  --token <secret>                   Set an explicit >= 24-char Bearer token (stored only as SHA-256 in server.json)
  --rotate-token                     Generate and activate a new 256-bit Bearer token
  --disable-remote-query             Accept sync/search/attune while disabling remote --query script execution
  --enable-remote-query              Re-enable remote --query script execution in server.json
  --machine-name <name>              Set this server's human-readable machine name in machine.json
  --no-local-watch                   Disable local provider file watching on the server host
  --local-watch                      Re-enable local provider file watching in server.json
  --no-autostart                     With "serve start", run a background daemon without registering OS login autostart
  --json                             With "serve start" or "serve status", emit machine-readable JSON
  --help, -h                         Show this help message and exit
`;

export const REMOTE_HELP = `Usage:
  obelisk remote set <url> --token <token> [--name <machine_name>] [--no-autostart] [--allow-insecure-http]
  obelisk remote status [--json]
  obelisk remote sync [--full]
  obelisk remote clear

Configure this machine as a remote-primary client of an "obelisk serve" host.
Once set, existing agent commands (--search, --query, --attune, --build, trace)
transparently flush recent turns and execute against the remote store while a
zero-root background watcher continuously syncs local transcripts. Pass --local
to any command to query or build local ~/.obelisk/obelisk.sqlite instead.

Subcommands:
  set <url>            Verify health, register this machine, persist ~/.obelisk/remote.json (0600),
                       and start automatic background transcript sync
  status [--json]      Inspect remote connectivity, local machine_id, sync cursors, and daemon PID
  sync [--full]        Run an explicit foreground sync pass (--full re-verifies all local sessions)
  clear                Stop background sync, remove ~/.obelisk/remote.json, and revert to local mode

Options for "remote set":
  --token <token>          Server Bearer token printed by "obelisk serve start"
  --name <machine_name>    Human-readable name for this client machine (default: OS hostname)
  --no-autostart           Do not register/start the background sync watcher daemon
  --allow-insecure-http    Permit plaintext http:// to a non-private hostname (testing/tunnels only)
  --help, -h               Show this help message and exit
`;

export const COMPACT_HELP = `Usage:
  obelisk compact [--incremental] [--json]

Defragment the local obelisk.sqlite database, reclaim unused freelist pages,
refresh planner statistics, and permanently enable SQLite incremental auto-vacuum
on existing 0.x databases.

Always operates on this machine's local database (even when "obelisk remote" is
configured). Refuses to run while Desktop Obelisk.app owns writes.

Options:
  --incremental  Reclaim freelist pages in bounded zero-copy slices without a full
                 table rewrite (requires auto_vacuum=INCREMENTAL from a fresh 1.0
                 database or one prior full "obelisk compact")
  --json         Emit machine-readable JSON summary
  --help, -h     Show this help message and exit
`;


