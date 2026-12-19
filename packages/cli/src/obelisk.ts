#!/usr/bin/env node
// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only


import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { types as utilTypes } from 'node:util';

import {
  DB_PATH,
  SESSION_SNAPSHOT_EXTENSION,
  buildIndex,
  searchText,
  executeQuery,
  executeAttune,
  shareSession,
} from '../../core/src/core.ts';

async function main() {
  const args = process.argv.slice(2);
  const fail = (value: unknown): void => {
    const error = value instanceof Error || (args[0] === '--query' && utilTypes.isNativeError(value))
      ? value : new Error(String(value));
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack }) + '\n');
    process.exitCode = 1;
  };
  const emit = (value: unknown): void => {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  };

  if (args[0] === '--version' || args[0] === '-v') {
    const packageJson = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    process.stdout.write(`${packageJson.version}\n`);
    return;
  }
  if (args[0] === '--build') {
    try {
      const result = buildIndex({ force: true });
      if (!('complete' in result) || result.complete !== true) {
        const reason = 'reason' in result && typeof result.reason === 'string'
          ? result.reason
          : 'incomplete_snapshot';
        const issue = 'inventoryIssues' in result && Array.isArray(result.inventoryIssues)
          ? result.inventoryIssues[0] as { provider?: unknown; path?: unknown; error?: unknown } | undefined
          : undefined;
        let detail = '';
        if ('error' in result && typeof result.error === 'string') {
          detail = ` (${result.error})`;
        } else if (
          issue
          && typeof issue.provider === 'string'
          && typeof issue.path === 'string'
          && typeof issue.error === 'string'
        ) {
          detail = ` (${issue.provider} at ${issue.path}: ${issue.error})`;
        }
        throw new Error(`Index rebuild was not published: ${reason}${detail}`);
      }
      if ('skippedFiles' in result) {
        for (const issue of result.skippedFiles) {
          process.stderr.write(`Warning: skipped ${issue.provider} artifact ${issue.path}: ${issue.error}\n`);
        }
      }
      process.stdout.write(JSON.stringify({ ok: true, db: DB_PATH }) + '\n');
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === '--search' && args[1]) {
    try {
      // --nonce <token> marks this invocation in the transcript so the query
      // layer can identify the invoking session; it is not part of the FTS text.
      let nonce: string | undefined;
      const textParts: string[] = [];
      const searchOpts: Record<string, unknown> = {};
      const valueFlags: Record<string, string> = {
        '--limit': 'limit', '--context-limit': 'contextLimit', '--snippet-tokens': 'snippetTokens',
        '--project-path': 'projectPath', '--session-id': 'sessionId',
        '--after': 'after', '--before': 'before', '--source': 'source',
      };
      const rest = args.slice(1);
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--') {
          textParts.push(...rest.slice(i + 1));
          break;
        }
        // Preserve the positional text argument, even when it names a flag.
        if (i === 0) { textParts.push(arg); continue; }
        if (arg === '--nonce' || Object.hasOwn(valueFlags, arg)) {
          const value = rest[++i];
          if (!value) throw new Error(`${arg} requires a value`);
          if (arg === '--nonce') nonce = value;
          else if (['--limit', '--context-limit', '--snippet-tokens'].includes(arg)) {
            const parsed = Number(value);
            if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${arg} requires a non-negative integer`);
            searchOpts[valueFlags[arg]] = parsed;
          } else searchOpts[valueFlags[arg]] = value;
        } else if (arg.startsWith('--')) throw new Error(`Unknown --search option: ${arg}`);
        else textParts.push(arg);
      }
      if (!textParts.length) throw new Error('--search requires text');
      emit(searchText(textParts.join(' '), searchOpts, { invocationNonce: nonce }));
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === '--query' && args[1]) {
    try {
      const script = readFileSync(resolve(args[1]), 'utf8');
      // Nonce candidates, tried in order: the file path as typed (not
      // resolved), then the script content itself. The transcript records the
      // content verbatim (Write input, heredoc command text) even when the
      // path sits behind a shell variable — the documented mktemp flow — and
      // never reaches the transcript. Short scripts are not distinctive enough
      // to safely identify a session, so the path stands alone there. Content
      // is not unique by construction, so it resolves in strict mode: exactly
      // one recent matching session that itself invoked the CLI, else null.
      const CONTENT_NONCE_MIN_CHARS = 40;
      const trimmed = script.trim();
      const nonceCandidates = trimmed.length >= CONTENT_NONCE_MIN_CHARS
        ? [args[1], { value: trimmed, strict: true }]
        : [args[1]];
      emit(await executeQuery(script, { invocationNonce: nonceCandidates }));
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === '--attune' && args[1]) {
    try { emit(await executeAttune(readFileSync(resolve(args[1]), 'utf8'))); } catch (error) { fail(error); }
    return;
  }
  if (args[0] === 'install') {
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    const child = spawnSync(
      npx,
      ['--yes', 'skills', 'add', 'tommy0103/obelisk-skill', ...args.slice(1)],
      { stdio: 'inherit', shell: process.platform === 'win32' },
    );
    if (child.error) {
      process.stderr.write(`Unable to run the skills installer: ${child.error.message}\n`);
      process.exitCode = 1;
    } else {
      process.exitCode = child.status ?? 1;
    }
    return;
  }
  if (args[0] === 'share') {
    try {
      const rest = args.slice(1);
      let sessionId: string | undefined;
      let outArg: string | undefined;
      let redact = true;
      let yes = false;
      let htmlOnly = false;
      let jsonlOnly = false;
      let dryRun = false;

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--out') {
          if (!rest[i + 1]) throw new Error('--out requires a path or directory');
          outArg = rest[++i];
        } else if (arg === '--redact') {
          redact = true;
        } else if (arg === '--no-redact') {
          redact = false;
        } else if (arg === '--yes' || arg === '-y') {
          yes = true;
        } else if (arg === '--html-only') {
          htmlOnly = true;
        } else if (arg === '--jsonl-only') {
          jsonlOnly = true;
        } else if (arg === '--dry-run' || arg === '--preview') {
          dryRun = true;
        } else if (arg.startsWith('-')) {
          throw new Error(`Unknown option for share: ${arg}`);
        } else if (!sessionId) {
          sessionId = arg;
        } else {
          throw new Error(`Unexpected extra argument for share: ${arg}`);
        }
      }

      if (!sessionId) {
        throw new Error('share requires <session-id>');
      }
      if (htmlOnly && jsonlOnly) {
        throw new Error('--html-only and --jsonl-only cannot be used together');
      }

      const packageJson = JSON.parse(
        readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
      ) as { version: string };

      const result = shareSession(sessionId, {
        redact,
        surface: 'cli',
        exporterVersion: packageJson.version,
      });

      const safeStem = sessionId.replace(/[^A-Za-z0-9._-]+/g, '_');
      let prefix: string;
      if (!outArg) {
        prefix = resolve(process.cwd(), safeStem);
      } else {
        const endsWithSep = outArg.endsWith('/') || outArg.endsWith('\\');
        const resolvedOut = resolve(outArg);
        const isExistingDir = existsSync(resolvedOut) && statSync(resolvedOut).isDirectory();
        if (endsWithSep || isExistingDir) {
          prefix = join(resolvedOut, safeStem);
        } else if (resolvedOut.endsWith(SESSION_SNAPSHOT_EXTENSION)) {
          prefix = resolvedOut.slice(0, -SESSION_SNAPSHOT_EXTENSION.length);
        } else if (resolvedOut.endsWith('.jsonl')) {
          prefix = resolvedOut.slice(0, -'.jsonl'.length);
        } else if (resolvedOut.endsWith('.html')) {
          prefix = resolvedOut.slice(0, -'.html'.length);
        } else {
          prefix = resolvedOut;
        }
      }

      const htmlPath = htmlOnly || !jsonlOnly ? `${prefix}.html` : null;
      const jsonlPath = jsonlOnly || !htmlOnly ? `${prefix}${SESSION_SNAPSHOT_EXTENSION}` : null;

      if (!dryRun && !redact && result.privacy.highRiskCount > 0 && !yes) {
        process.stderr.write(
          `Warning: detected ${result.privacy.highRiskCount} high-risk secret(s) with --no-redact; pass --yes to export unredacted.\n`,
        );
        const err = new Error(
          `Refusing to write unredacted snapshot with ${result.privacy.highRiskCount} high-risk secret(s); re-run with --redact or pass --yes`,
        );
        process.stdout.write(JSON.stringify({
          error: err.message,
          stack: err.stack,
          high_risk_count: result.privacy.highRiskCount,
          findings: result.privacy.findings,
        }, null, 2) + '\n');
        process.exitCode = 1;
        return;
      }

      if (!dryRun) {
        const writes: Array<{ target: string; tmp: string; content: string }> = [];
        if (jsonlPath) {
          writes.push({
            target: jsonlPath,
            tmp: `${jsonlPath}.${process.pid}.tmp`,
            content: result.jsonl,
          });
        }
        if (htmlPath) {
          writes.push({
            target: htmlPath,
            tmp: `${htmlPath}.${process.pid}.tmp`,
            content: result.html,
          });
        }

        const committed: Array<{ target: string; backup?: string }> = [];
        try {
          for (const w of writes) {
            mkdirSync(dirname(w.target), { recursive: true });
            writeFileSync(w.tmp, w.content, 'utf8');
          }
          for (const w of writes) {
            let backup: string | undefined;
            if (existsSync(w.target) && !statSync(w.target).isDirectory()) {
              backup = `${w.target}.${process.pid}.bak.tmp`;
              renameSync(w.target, backup);
            }
            try {
              renameSync(w.tmp, w.target);
            } catch (renameErr) {
              if (backup) {
                try { renameSync(backup, w.target); } catch { /* best-effort restore */ }
              }
              throw renameErr;
            }
            committed.push({ target: w.target, backup });
          }
          for (const c of committed) {
            if (c.backup) {
              try { unlinkSync(c.backup); } catch { /* best-effort cleanup */ }
            }
          }
        } catch (writeErr) {
          for (const c of committed.reverse()) {
            try {
              if (c.backup) {
                renameSync(c.backup, c.target);
              } else {
                unlinkSync(c.target);
              }
            } catch { /* best-effort rollback */ }
          }
          for (const w of writes) {
            try { unlinkSync(w.tmp); } catch { /* best-effort cleanup */ }
          }
          throw writeErr;
        }
      }

      emit({
        ok: true,
        dry_run: dryRun,
        session_id: sessionId,
        snapshot_id: result.snapshot.header.snapshot_id,
        format: result.snapshot.header.format,
        files: {
          html: dryRun ? null : htmlPath,
          jsonl: dryRun ? null : jsonlPath,
        },
        planned_files: {
          html: htmlPath,
          jsonl: jsonlPath,
        },
        boundary: result.snapshot.header.boundary,
        omitted: result.snapshot.header.omitted,
        redaction: result.snapshot.header.redaction,
        privacy_findings: result.privacy.findings,
      });
    } catch (error) { fail(error); }
    return;
  }
  process.stderr.write('Usage:\n  obelisk install [skills options]\n  obelisk --build\n  obelisk --search "text" [--limit N] [--project-path PATH] [--session-id ID] [--snippet-tokens N] [--context-limit 0..6] [--after ISO] [--before ISO] [--source ID] [--nonce TOKEN] [-- literal text...]\n  obelisk --query <file.js>\n  obelisk --attune <file.js>\n  obelisk share <session-id> [--out <path-or-dir>] [--redact|--no-redact] [--yes] [--html-only|--jsonl-only] [--dry-run]\n');
  process.exitCode = 1;
}

void main();
