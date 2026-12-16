#!/usr/bin/env node
// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only


import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { types as utilTypes } from 'node:util';

import {
  DB_PATH,
  SESSION_SNAPSHOT_EXTENSION,
  buildIndex,
  searchText,
  executeQuery,
  executeAttune,
  flushFastLaneBeforeQuery,
  importExternalTraceIntoDb,
  isValidSessionStorageMode,
  parseTraceInputFormatFlag,
  parseTraceInputSource,
  readPersistedProviderSettings,
  remoteAttune,
  remoteQuery,
  remoteSearch,
  remoteTraceExport,
  remoteTraceImport,
  resolveActiveRemoteTarget,
  resolveObeliskPaths,
  resolveSessionStorageMode,
  runRemoteSyncOnce,
  runTraceExportFromDefaultDb,
  sanitizeTraceFilenameBase,
  serializeTrace,
  toAtif,
  traceFileExtensionForFormat,
  writePersistedSessionStorageMode,
  writeTextFileAtomic,
  type ResolvedRemoteTarget,
  type TraceInputFormat,
  type TraceInputTarget,
  type UsfTraceFormat,
  shareSession,
} from '../../core/src/core.ts';
import type { TraceSessionFilter } from '../../core/src/trace-io.ts';
import type { UsfEnvelope, UsfProfile } from '../../core/src/usf-model.ts';
import { fileURLToPath } from 'node:url';
import { checkStaticTarget, exportStaticViewer, serveViewer, tracePreload } from './trace-view.ts';
import { ensureLazyServeDaemonAlive, ensureLazySyncDaemonAlive } from './autostart.ts';
import { runDaemonServe, runServeCommand } from './serve-cli.ts';
import { runDaemonSync, runRemoteCommand } from './remote-cli.ts';
import { runCompactCommand } from './compact-cli.ts';
import {
  CONFIG_HELP,
  CONFIG_SESSION_STORAGE_MODE_HELP,
  QUERY_HELP,
  SHARE_HELP,
  SHORT_USAGE,
  TOP_LEVEL_HELP,
  TRACE_CONVERT_HELP,
  TRACE_EXPORT_HELP,
  TRACE_HELP,
  TRACE_IMPORT_HELP,
  TRACE_VIEW_HELP,
  isHelpFlag,
} from './cli-help.ts';

type SessionFilter = { -readonly [K in keyof TraceSessionFilter]: TraceSessionFilter[K] };

/** Reads one of the options that choose indexed sessions; false when `arg` is another option. */
function takeSessionFilter(arg: string, nextVal: () => string, filter: SessionFilter): boolean {
  if (arg === '--session-id') filter.sessionIds = [...(filter.sessionIds ?? []), nextVal()];
  else if (arg === '--project-path') filter.projectPath = nextVal();
  else if (arg === '--source') filter.source = nextVal();
  else if (arg === '--after') filter.after = nextVal();
  else if (arg === '--before') filter.before = nextVal();
  else if (arg === '--limit') {
    const n = Number(nextVal());
    if (!Number.isInteger(n) || n < 0) throw new Error('--limit requires a non-negative integer');
    filter.limit = n;
  } else return false;
  return true;
}

function inferFormatFromPath(outPath?: string): UsfTraceFormat {
  if (!outPath) return 'usf';
  const lower = outPath.toLowerCase();
  if (lower.endsWith('.atif.json') || lower.endsWith('.atif')) return 'atif';
  if (lower.endsWith('.sts.jsonl') || lower.endsWith('.sts')) return 'sts';
  return 'usf';
}

function parseOutputTraceFormatValue(raw: string, flagName: string): UsfTraceFormat {
  if (raw === 'usf' || raw === 'atif' || raw === 'sts') return raw;
  throw new Error(`Invalid ${flagName} "${raw}"; expected usf, atif, or sts`);
}

function parseProfileValue(raw: string): UsfProfile {
  if (raw === 'published' || raw === 'local') return raw;
  throw new Error(`Invalid --profile "${raw}"; expected published or local`);
}

function readTraceTarget(pathOrDash: string): TraceInputTarget {
  if (pathOrDash === '-') {
    return { kind: 'stdin', bytes: readFileSync(0) };
  }
  return { kind: 'path', path: resolve(pathOrDash) };
}

function emitSerializedTraces(params: {
  readonly envelopes: readonly UsfEnvelope[];
  readonly format: UsfTraceFormat;
  readonly profile: UsfProfile;
  readonly outFile?: string;
  readonly outDir?: string;
  readonly allowSkipEmptyAtif: boolean;
}): void {
  const { envelopes, format, profile, outFile, outDir, allowSkipEmptyAtif } = params;
  if (outFile && outDir) {
    throw new Error('Cannot specify both --out and --out-dir');
  }

  let effectiveEnvelopes = [...envelopes];
  if (format === 'atif' && allowSkipEmptyAtif) {
    const kept: UsfEnvelope[] = [];
    for (const env of effectiveEnvelopes) {
      try {
        toAtif(env, { profile });
        kept.push(env);
      } catch (err) {
        if (err instanceof Error && /no exportable steps/.test(err.message)) {
          process.stderr.write(`Warning: skipped empty session "${env.session.id}" (${err.message})\n`);
        } else {
          throw err;
        }
      }
    }
    effectiveEnvelopes = kept;
  }

  if (outDir) {
    const absDir = resolve(outDir);
    mkdirSync(absDir, { recursive: true });
    const usedNames = new Set<string>();
    const ext = traceFileExtensionForFormat(format);
    for (const env of effectiveEnvelopes) {
      const safeBase = sanitizeTraceFilenameBase(env.session.id, usedNames);
      const body = serializeTrace([env], { format, profile, pretty: format !== 'sts' });
      writeTextFileAtomic(join(absDir, `${safeBase}${ext}`), body);
    }
    return;
  }

  const content = serializeTrace(effectiveEnvelopes, {
    format,
    profile,
    pretty: effectiveEnvelopes.length === 1 && format !== 'sts',
  });
  if (outFile) {
    writeTextFileAtomic(outFile, content);
  } else {
    process.stdout.write(content);
  }
}

function extractLocalFlag(rawArgs: readonly string[]): {
  readonly useLocal: boolean;
  readonly args: string[];
} {
  let useLocal = false;
  const out: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i]!;
    if (token === '--') {
      out.push(...rawArgs.slice(i));
      break;
    }
    if (token === '--local' && !(out.length === 1 && out[0] === '--search')) {
      useLocal = true;
      continue;
    }
    out.push(token);
  }
  return { useLocal, args: out };
}

const VIEW_DEFAULT_LIMIT = 20;
const CLI_ENTRY_PATH = resolve(process.argv[1] ?? fileURLToPath(import.meta.url));

function readCliVersion(): string {
  const packageJson = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
  ) as { version?: string };
  if (typeof packageJson.version === 'string') return packageJson.version;
  return '1.0.0-rc.1';
}

function maybeReviveBackgroundSync(target: ResolvedRemoteTarget | null): void {
  if (target !== null && target.source === 'file' && target.autostart) {
    ensureLazySyncDaemonAlive({
      cliEntryPath: CLI_ENTRY_PATH,
      version: readCliVersion(),
    });
  }
}

async function maybeReviveLocalServe(): Promise<void> {
  await ensureLazyServeDaemonAlive({
    cliEntryPath: CLI_ENTRY_PATH,
    version: readCliVersion(),
  });
}

async function flushAndReviveBeforeRemoteRpc(target: ResolvedRemoteTarget): Promise<void> {
  await maybeReviveLocalServe();
  maybeReviveBackgroundSync(target);
  await flushFastLaneBeforeQuery({ target });
}

/** The sessions `trace view` was asked for, newest first, with the name and format they came from. */
async function readTracesToView(
  inputTarget: string | undefined,
  inputFormat: TraceInputFormat | 'auto',
  filter: SessionFilter,
  remoteTarget: ResolvedRemoteTarget | null,
): Promise<{ envelopes: readonly UsfEnvelope[]; filename: string; format: TraceInputFormat }> {
  if (inputTarget !== undefined) {
    const target = readTraceTarget(inputTarget);
    const parsed = parseTraceInputSource(target, { format: inputFormat });
    const filename = target.kind === 'path' ? basename(target.path) : 'stdin';
    if (parsed.envelopes.length === 0) throw new Error(`${filename} contains no sessions`);
    for (const w of parsed.report.warnings) process.stderr.write(`Warning: ${w}\n`);
    return { envelopes: parsed.envelopes, filename, format: parsed.report.format };
  }

  const effectiveFilter: TraceSessionFilter = {
    ...filter,
    order: 'desc',
    ...(filter.sessionIds || filter.limit !== undefined ? {} : { limit: VIEW_DEFAULT_LIMIT }),
  };

  if (remoteTarget !== null) {
    await flushAndReviveBeforeRemoteRpc(remoteTarget);
    const envelopes = await remoteTraceExport({
      target: remoteTarget,
      filter: effectiveFilter,
      allowUnavailable: !filter.sessionIds,
    });
    if (envelopes.length === 0) {
      throw new Error('No remote indexed session matches; run "obelisk remote sync" or widen the filters');
    }
    return {
      envelopes,
      filename: envelopes.length === 1 ? `${envelopes[0]!.session.id}.usf.json` : 'recent.usf.jsonl',
      format: 'usf',
    };
  }

  // A session asked for by id must be there; one that only came up while browsing may be gone.
  let skipped = 0;
  const envelopes = runTraceExportFromDefaultDb(
    effectiveFilter,
    filter.sessionIds ? {} : {
      onUnavailable: (session, reason) => {
        skipped += 1;
        process.stderr.write(`Warning: skipped session "${session.id}": ${reason}\n`);
      },
    },
  );
  if (envelopes.length === 0) {
    throw new Error(skipped > 0
      ? `None of the ${skipped} matching sessions can be read; widen the filters`
      : 'No indexed session matches; run "obelisk --build" or widen the filters');
  }
  return { envelopes, filename: envelopes.length === 1 ? `${envelopes[0].session.id}.usf.json` : 'recent.usf.jsonl', format: 'usf' };
}

async function runTraceView(
  args: readonly string[],
  remoteTarget: ResolvedRemoteTarget | null,
): Promise<void> {
  const filter: SessionFilter = {};
  let inputTarget: string | undefined;
  let inputFormat: TraceInputFormat | 'auto' = 'auto';
  let profile: UsfProfile | undefined;
  let port: number | undefined;
  let open = true;
  let staticDir: string | undefined;
  let withPreload = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (isHelpFlag(arg)) {
      process.stdout.write(TRACE_VIEW_HELP);
      return;
    }
    const nextVal = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${arg} requires a value`);
      return v;
    };
    if (takeSessionFilter(arg, nextVal, filter)) continue;
    if (arg === '--format') inputFormat = parseTraceInputFormatFlag(nextVal(), '--format');
    else if (arg === '--profile') profile = parseProfileValue(nextVal());
    else if (arg === '--port') {
      const raw = nextVal();
      port = Number(raw);
      if (!/^\d+$/.test(raw) || port > 65535) throw new Error('--port requires an integer from 0 to 65535');
    } else if (arg === '--no-open') open = false;
    else if (arg === '--export-static') staticDir = nextVal();
    else if (arg === '--no-preload') withPreload = false;
    else if (arg === '-' || !arg.startsWith('--')) {
      if (inputTarget !== undefined) throw new Error(`Unexpected extra input argument "${arg}"`);
      inputTarget = arg;
    } else throw new Error(`Unknown trace view option: ${arg}; run "obelisk trace view --help"`);
  }

  const filtered = Object.keys(filter).length > 0;
  if (inputTarget !== undefined && filtered) {
    throw new Error('trace view reads either a trace file or indexed sessions; drop the file or the session filters');
  }
  if (inputTarget === undefined && inputFormat !== 'auto') throw new Error('--format describes a trace file; trace view was given none');
  if (staticDir === undefined && !withPreload) throw new Error('--no-preload requires --export-static <dir>');
  if (staticDir !== undefined && (port !== undefined || !open)) throw new Error('--export-static starts no server; drop --port and --no-open');
  if (!withPreload && (inputTarget !== undefined || filtered || profile !== undefined)) {
    throw new Error('--no-preload exports the viewer without sessions; drop the trace file, session filters and --profile');
  }

  if (staticDir !== undefined) checkStaticTarget(staticDir);
  if (staticDir !== undefined && !withPreload) {
    exportStaticViewer(staticDir, null);
    process.stdout.write(`Exported the viewer to ${resolve(staticDir)}\n`);
    return;
  }

  const { envelopes, filename, format } = await readTracesToView(
    inputTarget,
    inputFormat,
    filter,
    remoteTarget,
  );
  const label = `${envelopes.length} session${envelopes.length === 1 ? '' : 's'}`;
  // What stays on this computer is shown whole; what is written to be hosted is not, unless asked.
  const preload = tracePreload(envelopes, { filename, format, profile: profile ?? (staticDir === undefined ? 'local' : 'published') });
  if (staticDir === undefined) return serveViewer(preload, { port: port ?? 0, open, label });
  exportStaticViewer(staticDir, preload);
  process.stdout.write(`Exported ${label} to ${resolve(staticDir)}\n`);
  process.stderr.write('Note: message and tool text is exported as written; check it before publishing\n');
}

async function runTraceCommand(
  subArgs: readonly string[],
  remoteTarget: ResolvedRemoteTarget | null,
): Promise<void> {
  const sub = subArgs[0];
  if (isHelpFlag(sub)) {
    process.stdout.write(TRACE_HELP);
    return;
  }
  if (sub === 'export') {
    const filter: SessionFilter = {};
    let formatFlag: UsfTraceFormat | undefined;
    let profile: UsfProfile = 'published';
    let outFile: string | undefined;
    let outDir: string | undefined;

    for (let i = 1; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (isHelpFlag(arg)) {
        process.stdout.write(TRACE_EXPORT_HELP);
        return;
      }
      const nextVal = () => {
        const v = subArgs[++i];
        if (v === undefined) throw new Error(`${arg} requires a value`);
        return v;
      };
      if (takeSessionFilter(arg, nextVal, filter)) continue;
      if (arg === '--all') filter.all = true;
      else if (arg === '--format') formatFlag = parseOutputTraceFormatValue(nextVal(), '--format');
      else if (arg === '--profile') profile = parseProfileValue(nextVal());
      else if (arg === '--out') outFile = nextVal();
      else if (arg === '--out-dir') outDir = nextVal();
      else throw new Error(`Unknown trace export option: ${arg}; run "obelisk trace export --help"`);
    }

    const format = formatFlag ?? inferFormatFromPath(outFile);
    let envelopes: UsfEnvelope[];
    if (remoteTarget !== null) {
      if (
        !filter.all
        && !filter.sessionIds?.length
        && !filter.projectPath
        && !filter.source
        && !filter.after
        && !filter.before
        && filter.limit === undefined
      ) {
        throw new Error(
          'trace export requires at least one filter (--session-id, --project-path, --source, --after, --before, --limit) or --all',
        );
      }
      await flushAndReviveBeforeRemoteRpc(remoteTarget);
      envelopes = await remoteTraceExport({ target: remoteTarget, filter });
    } else {
      envelopes = runTraceExportFromDefaultDb(filter);
    }

    emitSerializedTraces({
      envelopes,
      format,
      profile,
      outFile,
      outDir,
      allowSkipEmptyAtif: !filter.sessionIds,
    });
    return;
  }

  if (sub === 'convert') {
    let inputTarget: string | undefined;
    let toFormat: UsfTraceFormat | undefined;
    let fromFormat: TraceInputFormat | 'auto' = 'auto';
    let profile: UsfProfile = 'published';
    let outFile: string | undefined;
    let outDir: string | undefined;

    for (let i = 1; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (isHelpFlag(arg)) {
        process.stdout.write(TRACE_CONVERT_HELP);
        return;
      }
      const nextVal = () => {
        const v = subArgs[++i];
        if (v === undefined) throw new Error(`${arg} requires a value`);
        return v;
      };
      if (arg === '--to') toFormat = parseOutputTraceFormatValue(nextVal(), '--to');
      else if (arg === '--from') fromFormat = parseTraceInputFormatFlag(nextVal(), '--from');
      else if (arg === '--profile') profile = parseProfileValue(nextVal());
      else if (arg === '--out') outFile = nextVal();
      else if (arg === '--out-dir') outDir = nextVal();
      else if (arg === '-' || !arg.startsWith('--')) {
        if (inputTarget !== undefined) throw new Error(`Unexpected extra input argument "${arg}"`);
        inputTarget = arg;
      } else {
        throw new Error(`Unknown trace convert option: ${arg}; run "obelisk trace convert --help"`);
      }
    }

    if (!inputTarget) throw new Error('trace convert requires <input-path | ->');
    const format = toFormat ?? (outFile ? inferFormatFromPath(outFile) : undefined);
    if (!format) throw new Error('trace convert requires --to <usf|atif|sts>');

    const parsed = parseTraceInputSource(readTraceTarget(inputTarget), { format: fromFormat });
    for (const w of parsed.report.warnings) {
      process.stderr.write(`Warning: ${w}\n`);
    }

    emitSerializedTraces({
      envelopes: parsed.envelopes,
      format,
      profile,
      outFile,
      outDir,
      allowSkipEmptyAtif: parsed.envelopes.length > 1,
    });
    return;
  }

  if (sub === 'import') {
    let inputTarget: string | undefined;
    let fromFormat: TraceInputFormat | 'auto' = 'auto';
    let machineId: string | undefined;
    let machineName: string | undefined;

    for (let i = 1; i < subArgs.length; i++) {
      const arg = subArgs[i];
      if (isHelpFlag(arg)) {
        process.stdout.write(TRACE_IMPORT_HELP);
        return;
      }
      const nextVal = () => {
        const v = subArgs[++i];
        if (v === undefined) throw new Error(`${arg} requires a value`);
        return v;
      };
      if (arg === '--from') fromFormat = parseTraceInputFormatFlag(nextVal(), '--from');
      else if (arg === '--machine-id') machineId = nextVal();
      else if (arg === '--machine-name') machineName = nextVal();
      else if (arg === '-' || !arg.startsWith('--')) {
        if (inputTarget !== undefined) throw new Error(`Unexpected extra input argument "${arg}"`);
        inputTarget = arg;
      } else {
        throw new Error(`Unknown trace import option: ${arg}; run "obelisk trace import --help"`);
      }
    }

    if (!inputTarget) throw new Error('trace import requires <input-path | ->');
    if (remoteTarget !== null) {
      maybeReviveBackgroundSync(remoteTarget);
    }
    const res =
      remoteTarget !== null
        ? await remoteTraceImport({
            target: remoteTarget,
            input: readTraceTarget(inputTarget),
            format: fromFormat,
            ...(machineId !== undefined ? { machineId } : {}),
            ...(machineName !== undefined ? { machineName } : {}),
          })
        : importExternalTraceIntoDb(readTraceTarget(inputTarget), {
            format: fromFormat,
            ...(machineId !== undefined ? { machineId } : {}),
            ...(machineName !== undefined ? { machineName } : {}),
          });
    for (const w of res.warnings) {
      process.stderr.write(`Warning: ${w}\n`);
    }
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (sub === 'view') return runTraceView(subArgs.slice(1), remoteTarget);

  throw new Error(
    'Usage: obelisk trace <export | convert | import | view> [options]',
  );
}

function runConfigCommand(subArgs: readonly string[]): void {
  const key = subArgs[0];
  if (isHelpFlag(key)) {
    process.stdout.write(CONFIG_HELP);
    return;
  }
  if (key === 'session-storage-mode') {
    if (subArgs.slice(1).some(isHelpFlag)) {
      process.stdout.write(CONFIG_SESSION_STORAGE_MODE_HELP);
      return;
    }
    if (subArgs.length > 2) {
      throw new Error(
        `Unexpected extra argument "${subArgs[2]}"; usage: obelisk config session-storage-mode [external | self-contained]`,
      );
    }
    const settingsPath = resolveObeliskPaths().settingsPath;
    if (subArgs.length === 1) {
      const readRes = readPersistedProviderSettings(settingsPath);
      if (!readRes.ok) {
        throw new Error(readRes.error ?? `Unable to read Obelisk settings at ${settingsPath}`);
      }
      process.stdout.write(`${resolveSessionStorageMode(readRes.settings)}\n`);
      return;
    }
    const rawMode = subArgs[1];
    if (!isValidSessionStorageMode(rawMode)) {
      throw new Error(
        `Invalid session-storage-mode "${rawMode}"; expected "external" or "self-contained"`,
      );
    }
    const written = writePersistedSessionStorageMode(rawMode, settingsPath);
    process.stdout.write(`${written}\n`);
    return;
  }
  if (!key) {
    throw new Error(
      'Usage: obelisk config session-storage-mode [external | self-contained]',
    );
  }
  throw new Error(
    `Unknown config setting "${key}"; supported settings: session-storage-mode`,
  );
}

function readScriptFile(verb: '--query' | '--attune', fileArg: string): string {
  try {
    return readFileSync(resolve(fileArg), 'utf8');
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      const stack = error.stack;
      const looksInline = /\s|\(|^(?:SELECT|WITH|return|const|let|var)\b/i.test(fileArg);
      error.message += looksInline
        ? `; ${verb} expects a path to a JS script file, not inline code or SQL`
        : `; ${verb} expects an existing JS script file path`;
      error.stack = stack;
    }
    throw error;
  }
}

async function main() {
  const { useLocal, args } = extractLocalFlag(process.argv.slice(2));
  const fail = (value: unknown): void => {
    const error = value instanceof Error || ((args[0] === '--query' || args[0] === '--attune') && utilTypes.isNativeError(value))
      ? value : new Error(String(value));
    process.stdout.write(JSON.stringify({ error: error.message, stack: error.stack }) + '\n');
    process.exitCode = 1;
  };
  const emit = (value: unknown): void => {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  };
  const resolveTargetOrNull = (): ResolvedRemoteTarget | null =>
    useLocal ? null : resolveActiveRemoteTarget();

  if (isHelpFlag(args[0])) {
    process.stdout.write(TOP_LEVEL_HELP);
    return;
  }
  if (args[0] === '--version' || args[0] === '-v') {
    process.stdout.write(`${readCliVersion()}\n`);
    return;
  }
  if (args[0] === '__daemon-serve') {
    try {
      await runDaemonServe(args.slice(1), {
        cliEntryPath: CLI_ENTRY_PATH,
        version: readCliVersion(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === '__daemon-sync') {
    try {
      await runDaemonSync({
        cliEntryPath: CLI_ENTRY_PATH,
        version: readCliVersion(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === 'serve') {
    try {
      if (args[1] === 'status' || args[1] === 'revoke') {
        await maybeReviveLocalServe();
      }
      await runServeCommand(args.slice(1), {
        cliEntryPath: CLI_ENTRY_PATH,
        version: readCliVersion(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === 'remote') {
    try {
      await maybeReviveLocalServe();
      await runRemoteCommand(args.slice(1), {
        cliEntryPath: CLI_ENTRY_PATH,
        version: readCliVersion(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === 'compact') {
    try {
      runCompactCommand(args.slice(1));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === '--build') {
    if (args.slice(1).some(isHelpFlag)) {
      process.stdout.write(TOP_LEVEL_HELP);
      return;
    }
    try {
      await maybeReviveLocalServe();
      const remoteTarget = resolveTargetOrNull();
      if (remoteTarget !== null) {
        const stats = await runRemoteSyncOnce({ target: remoteTarget, full: true });
        maybeReviveBackgroundSync(remoteTarget);
        process.stdout.write(
          JSON.stringify({
            ok: true,
            remote: remoteTarget.url,
            sessionsSynced: stats.sessionsSynced,
            turnsWritten: stats.turnsWritten,
          }) + '\n',
        );
        return;
      }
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
  if (args[0] === '--search') {
    try {
      if (!args[1]) throw new Error('--search requires text');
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
      const supportedSearchFlags = '--limit, --project-path, --session-id, --snippet-tokens, --context-limit, --after, --before, --source, --nonce';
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
        } else if (arg.startsWith('--')) {
          const projectHint = arg === '--project'
            ? ' (use --project-path for exact path, or --query for fuzzy project slug)'
            : '';
          throw new Error(`Unknown --search option: ${arg}${projectHint}; supported: ${supportedSearchFlags}`);
        } else textParts.push(arg);
      }
      if (!textParts.length) throw new Error('--search requires text');
      const remoteTarget = resolveTargetOrNull();
      if (remoteTarget !== null) {
        await flushAndReviveBeforeRemoteRpc(remoteTarget);
        emit(
          await remoteSearch({
            target: remoteTarget,
            text: textParts.join(' '),
            opts: searchOpts,
            ...(nonce !== undefined ? { invocationNonce: nonce } : {}),
          }),
        );
      } else {
        await maybeReviveLocalServe();
        emit(searchText(textParts.join(' '), searchOpts, { invocationNonce: nonce }));
      }
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === '--query') {
    if (!args[1]) {
      fail(new Error('--query requires a script file path (usage: obelisk --query <file.js>)'));
      return;
    }
    if (isHelpFlag(args[1])) {
      process.stdout.write(QUERY_HELP);
      return;
    }
    if (args.length > 2) {
      fail(new Error(`Unexpected extra argument "${args[2]}" for --query; --query accepts only <file.js> (pass options inside the script)`));
      return;
    }
    try {
      const script = readScriptFile('--query', args[1]);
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
      const remoteTarget = resolveTargetOrNull();
      let result: unknown;
      if (remoteTarget !== null) {
        await flushAndReviveBeforeRemoteRpc(remoteTarget);
        result = await remoteQuery({
          target: remoteTarget,
          script,
          cwd: process.cwd(),
          invocationNonce: nonceCandidates,
        });
      } else {
        await maybeReviveLocalServe();
        result = await executeQuery(script, { invocationNonce: nonceCandidates });
      }
      if (result === undefined) {
        throw new Error('Query script returned undefined; use "return <value>" to emit JSON (console.log writes to stderr, not the JSON result)');
      }
      emit(result);
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === '--attune') {
    if (!args[1]) {
      fail(new Error('--attune requires a script file path (usage: obelisk --attune <file.js>)'));
      return;
    }
    if (isHelpFlag(args[1])) {
      process.stdout.write(TOP_LEVEL_HELP);
      return;
    }
    if (args.length > 2) {
      fail(new Error(`Unexpected extra argument "${args[2]}" for --attune; --attune accepts only <file.js>`));
      return;
    }
    try {
      const script = readScriptFile('--attune', args[1]);
      const remoteTarget = resolveTargetOrNull();
      let result: unknown;
      if (remoteTarget !== null) {
        await flushAndReviveBeforeRemoteRpc(remoteTarget);
        result = await remoteAttune({ target: remoteTarget, script, cwd: process.cwd() });
      } else {
        await maybeReviveLocalServe();
        result = await executeAttune(script);
      }
      if (result === undefined) {
        // Mutations may already have committed; do not fail and trigger duplicate writes.
        process.stderr.write('Warning: --attune script returned undefined; use "return <value>" to emit JSON results\n');
        emit(null);
      } else {
        emit(result);
      }
    } catch (error) { fail(error); }
    return;
  }
  if (args[0] === 'config') {
    try {
      runConfigCommand(args.slice(1));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args[0] === 'trace') {
    try {
      await runTraceCommand(args.slice(1), resolveTargetOrNull());
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      process.exitCode = 1;
    }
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
    if (isHelpFlag(args[1])) {
      process.stdout.write(SHARE_HELP);
      return;
    }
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
  process.stderr.write(SHORT_USAGE);
  process.exitCode = 1;
}

void main();
