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
  obelisk trace <export | convert | import | view> [options]
  obelisk build
  obelisk search "text" [--limit N] [--project-path PATH] [--session-id ID] [--snippet-tokens N] [--context-limit 0..6] [--after ISO] [--before ISO] [--source ID] [--nonce TOKEN] [-- literal text...]
  obelisk query <file.js>
  obelisk attune <file.js>

Compatibility aliases: --build, --search <text>, --query <file.js>, --attune <file.js>
`;

export const TOP_LEVEL_HELP = `Obelisk CLI — local coding-agent session index, retrieval runtime, and trace tools.

${SHORT_USAGE}
Commands & Options:
  --help, -h               Show this help message and exit
  --version, -v            Print installed CLI version
  install [options]        Install the Obelisk agent skill (forwards options to "npx skills add")
  config <setting>         Inspect or update local Obelisk settings in ~/.obelisk/settings.json
                           Run "obelisk config --help" for available settings
  trace <subcommand>       Export, convert, import, or view agent traces (USF v1, ATIF 1.8, HF STS,
                           or standalone raw provider transcripts)
                           Run "obelisk trace --help" or "obelisk trace <subcommand> --help"

Retrieval & Index Runtime:
  build                    Force a full index rebuild of ~/.obelisk/obelisk.sqlite
  search <text>            Full-text search across indexed messages (emits JSON array)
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
                           Use "obelisk search -- --help" to search for "--help"
  query <file.js>          Run a JavaScript query and print its return value as JSON
                           Use "return help()" in the script to list read helpers
  attune <file.js>         Execute a memory mutation script (remember / forget; emits JSON)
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
sessions (queryable via sql(), search, query, and raw()). Respects Desktop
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
run "obelisk build" to upgrade readable historical external sessions in bulk.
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

