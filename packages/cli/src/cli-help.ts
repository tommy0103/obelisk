// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

export function isHelpFlag(arg: string | undefined): boolean {
  return arg === '--help' || arg === '-h';
}

export const SHORT_USAGE = `Usage:
  obelisk --help | -h
  obelisk --version | -v
  obelisk install [skills options]
  obelisk trace <export | convert | import> [options]
  obelisk --build
  obelisk --search "text" [--limit N] [--project-path PATH] [--session-id ID] [--snippet-tokens N] [--context-limit 0..6] [--after ISO] [--before ISO] [--source ID] [--nonce TOKEN] [-- literal text...]
  obelisk --query <file.js>
  obelisk --attune <file.js>
`;

export const TOP_LEVEL_HELP = `Obelisk CLI — local coding-agent session index, retrieval runtime, and trace tools.

${SHORT_USAGE}
Commands & Options:
  --help, -h               Show this help message and exit
  --version, -v            Print installed CLI version
  install [options]        Install the Obelisk agent skill (forwards options to "npx skills add")
  trace <subcommand>       Export, convert, or import agent traces (USF v1, ATIF 1.8, HF STS)
                           Run "obelisk trace --help" or "obelisk trace <subcommand> --help"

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

export const QUERY_HELP = `Usage:
  obelisk --query <file.js>

Run a JavaScript file against the index. The file is the body of an async
function, and its return value is printed as JSON. The helpers only read the
index, but the script runs with your privileges, so run only scripts you trust.

To see what a script can call, run one of these as the script:
  return help();                  List the helpers
  return help('search');          Show one helper's signature, options and result
  return help('tables');          List the public tables
  return help('table:messages');  Show one table's columns

Example (tools.js, run with "obelisk --query tools.js"):
  return sql('SELECT name, COUNT(*) AS calls FROM tool_calls GROUP BY name ORDER BY calls DESC LIMIT 3');

Options:
  --help, -h  Show this help message and exit
`;

export const TRACE_HELP = `Usage:
  obelisk trace <subcommand> [options]

Lossless interoperability across USF v1 (.usf.json / .usf.jsonl),
Harbor ATIF 1.8 (.atif.json), and Hugging Face STS-Format (.sts.jsonl).

Subcommands:
  export    Export indexed sessions from obelisk.sqlite / local provider artifacts
  convert   Convert trace files or stdin (-) across usf, atif, and sts without DB access
  import    Import external USF / ATIF 1.8 / HF STS traces into obelisk.sqlite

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
  obelisk trace convert <input-file | -> --to <usf|atif|sts> [options]

Convert agent traces across USF v1, Harbor ATIF 1.8, and Hugging Face STS-Format
without reading or modifying obelisk.sqlite. Pass "-" to read from stdin.

Options:
  --to <fmt>             Target format: usf, atif, or sts (inferred when --out has .atif.json / .sts.jsonl)
  --from <fmt>           Source format: auto (default), usf, atif, or sts
  --profile <profile>    published (default; strips host paths, origin & inactive branches) or local
  --out <file>           Write output to a single file instead of stdout
  --out-dir <dir>        Write one file per session into <dir> (mutually exclusive with --out)
  --help, -h             Show this help message and exit
`;

export const TRACE_IMPORT_HELP = `Usage:
  obelisk trace import <input-file | -> [options]

Import external USF v1, Harbor ATIF 1.8, or Hugging Face STS-Format traces into
obelisk.sqlite as self-contained sessions (queryable via sql(), --search, --query,
and raw()). Respects Desktop daemon heartbeat ownership and writer lease locking.

Options:
  --from <fmt>           Source format: auto (default), usf, atif, or sts
  --machine-id <id>      Origin machine identifier (default: trace origin or "imported")
  --machine-name <name>  Human-readable origin machine label
  --help, -h             Show this help message and exit
`;
