// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// CLI handler for `obelisk compact [--incremental] [--json]`.
// Strictly operates on the local host SQLite database even when `remote.json` is configured.

import {
  compactDatabase,
  resolveObeliskPaths,
  type CompactDatabaseResult,
} from '../../core/src/core.ts';
import { COMPACT_HELP, isHelpFlag } from './cli-help.ts';

function formatBytesHuman(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${bytes} B`;
}

export function runCompactCommand(args: readonly string[]): CompactDatabaseResult | null {
  let incremental = false;
  let json = false;

  for (const arg of args) {
    if (isHelpFlag(arg)) {
      process.stdout.write(COMPACT_HELP);
      return null;
    }
    if (arg === '--incremental') {
      incremental = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown "obelisk compact" option: ${arg}; run "obelisk compact --help"`);
    }
  }

  const { dbPath } = resolveObeliskPaths();
  const result = compactDatabase({
    dbPath,
    incremental,
    onNotice: (msg) => {
      process.stderr.write(`${msg}\n`);
    },
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(
      `Compacted ${result.dbPath} (${result.mode}, auto_vacuum=${result.autoVacuum}) in ${(result.durationMs / 1000).toFixed(2)}s: `
        + `${formatBytesHuman(result.beforeBytes)} -> ${formatBytesHuman(result.afterBytes)} `
        + `(reclaimed ${formatBytesHuman(result.reclaimedBytes)}, freelist ${result.freelistBefore} -> ${result.freelistAfter} pages)\n`,
    );
  }
  return result;
}
