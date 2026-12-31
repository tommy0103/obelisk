// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Lossless USF session extraction from `obelisk.sqlite` / local provider sources,
// cross-platform safe trace file naming, and writer-arbitrated external trace import.

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DB_PATH, openDb, openReadDb, openWriterLeaseDb } from './db.ts';
import { backfillSessionTitles } from './index-finalize.ts';
import { buildIndex } from './indexer.ts';
import { withTextLimit } from './parsing.ts';
import {
  PENDING_ORIGIN_PARENT_KEY_PREFIX,
  getSessionStorageMode,
  parsePendingOriginParent,
  persistUsf,
} from './persist-usf.ts';
import { readProviderSessionProvenance, storedRawCursor } from './provider-indexing.ts';
import {
  createConfiguredBuiltinProviderRuntime,
  readPersistedProviderSettings,
  resolveSessionStorageMode,
} from './provider-settings.ts';
import { openCopilotChronicleWithNodeSqlite } from './providers/copilot-node.ts';
import { openHermesStoreWithNodeSqlite } from './providers/hermes-node.ts';
import { openOpencodeDatabaseWithNodeSqlite } from './providers/opencode-node.ts';
import { createBuiltinProviderRegistry } from './providers/builtins.ts';
import type { ProviderRegistry } from './providers/registry.ts';
import type { IndexUnit, ProviderAdapter, SubagentRecord, TranscriptRecord } from './providers/types.ts';
import type { SqliteDb, SqliteRow } from './sqlite-types.ts';
import { nodeSqliteTransactionAdapter } from './tx.ts';
import {
  assembleUsf,
  placeUsfItemByTime,
  type UsfAgentRun,
  type UsfAssistantPart,
  type UsfItem,
  type UsfRunItem,
} from './usf.ts';
import { decodeStoredUsfTurnRow } from './cas-blobs.ts';
import { computeUsfTurnId, sha256Hex } from './usf-hash.ts';
import {
  detectTraceFormat,
  parseTraceText,
  type UsfTraceFormat,
} from './usf-interop.ts';
import {
  TraceInputError,
  USF_VERSION,
  normalizeUsfCwd,
  validateUsf,
  type UsfEnvelope,
  type UsfOrigin,
  type UsfOriginParent,
  type UsfSession,
  type UsfTurn,
  type UsfWorkspace,
} from './usf-model.ts';
import { runRetryableWriteTransaction } from './write-coordinator.ts';
import { acquireWriterLease, writerLockPathFor } from './writer-lease.ts';

const APP_HEARTBEAT_FRESH_MS = 60_000;
const WINDOWS_RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\.|$)/i;

export interface TraceSessionFilter {
  readonly sessionIds?: readonly string[];
  readonly projectPath?: string;
  readonly source?: string;
  readonly after?: string;
  readonly before?: string;
  readonly limit?: number;
  readonly all?: boolean;
  /** By start time; `limit` keeps the first of them. Defaults to `'asc'`. */
  readonly order?: 'asc' | 'desc';
}

/** Called for a session whose lossless source is gone; the export then goes on without it. */
type OnUnavailableSession = (session: IndexedSessionRow, reason: string) => void;

export interface IndexedSessionRow {
  readonly id: string;
  readonly title: string | null;
  readonly project: string | null;
  readonly project_path: string | null;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly git_branch: string | null;
  readonly version: string | null;
  readonly jsonl_path: string | null;
  readonly source: string;
  readonly started_by: string | null;
  readonly machine_id: string | null;
  readonly machine_name: string | null;
  readonly repo: string | null;
}

const STANDALONE_TRACE_PROVIDER_IDS = [
  'claude',
  'codex',
  'pi',
  'omp',
  'deepseek',
  'dsbot',
  'kimi',
  'antigravity',
  'antigravity-cli',
  'codexhost-antigravity',
  'copilot',
  'kiro',
  'minimax',
] as const;

export type StandaloneTraceProviderId = (typeof STANDALONE_TRACE_PROVIDER_IDS)[number];

export type TraceInputFormat = UsfTraceFormat | StandaloneTraceProviderId;

export type TraceInputTarget =
  | { readonly kind: 'path'; readonly path: string }
  | { readonly kind: 'stdin'; readonly bytes: Uint8Array };

export interface ParsedTraceInputResult {
  readonly envelopes: UsfEnvelope[];
  readonly report: {
    readonly format: TraceInputFormat;
    readonly warnings: string[];
    readonly droppedFields: string[];
  };
}

const STANDALONE_TRACE_PROVIDER_SET = new Set<string>(STANDALONE_TRACE_PROVIDER_IDS);
const SQLITE_ONLY_TRACE_PROVIDER_SET = new Set<string>(['opencode', 'hermes', 'devin', 'zcode']);

/** Validate `--from` / `--format` values for `trace convert`, `trace import`, and `trace view`. */
export function parseTraceInputFormatFlag(raw: string, flagName: string): TraceInputFormat | 'auto' {
  if (raw === 'auto' || raw === 'usf' || raw === 'atif' || raw === 'sts') {
    return raw;
  }
  if (STANDALONE_TRACE_PROVIDER_SET.has(raw)) {
    return raw as StandaloneTraceProviderId;
  }
  if (SQLITE_ONLY_TRACE_PROVIDER_SET.has(raw)) {
    throw new TraceInputError(
      `Provider "${raw}" stores multi-session history in a SQLite database rather than standalone transcript files; index it and run "obelisk trace export --source ${raw}" instead`,
    );
  }
  throw new TraceInputError(
    `Invalid ${flagName} "${raw}"; expected auto, usf, atif, sts, or a standalone provider ID (${STANDALONE_TRACE_PROVIDER_IDS.join(', ')})`,
  );
}

export interface TraceImportDbResult {
  readonly ok: true;
  readonly db: string;
  readonly format: TraceInputFormat;
  readonly importedSessions: string[];
  readonly turnsWritten: number;
  readonly turnsReused: number;
  readonly warnings: string[];
  readonly droppedFields: string[];
}

function createStandaloneProviderRegistry(): ProviderRegistry {
  return createBuiltinProviderRegistry({}, { dedupeDsbotRoot: false });
}

function readHeadBytes(filePath: string, maxBytes = 256 * 1024): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Distinct wire-format families for directory `auto` probing (collapsing wire-identical
 * clone pairs `pi`/`omp`, `deepseek`/`dsbot`, and `antigravity`/`antigravity-cli` to their
 * path-hinted or primary representative so mixed multi-provider directories fail closed).
 */
function distinctStandaloneFamiliesForDirectory(pathHint: string): StandaloneTraceProviderId[] {
  const preferOmp = /(?:^|[\\/])\.omp(?:[\\/]|$)/i.test(pathHint);
  const preferDsbot = /(?:^|[\\/])\.dsbot(?:[\\/]|$)/i.test(pathHint);
  const preferAgCli = /(?:^|[\\/._-])antigravity-cli(?:[\\/._-]|$)/i.test(pathHint);

  return [
    'claude',
    'codex',
    'kimi',
    'minimax',
    'kiro',
    'copilot',
    'codexhost-antigravity',
    preferAgCli ? 'antigravity-cli' : 'antigravity',
    preferDsbot ? 'dsbot' : 'deepseek',
    preferOmp ? 'omp' : 'pi',
  ];
}
function hasZstdMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd)
    || ((bytes[0]! & 0xf0) === 0x50 && bytes[1] === 0x2a && bytes[2] === 0x4d && bytes[3] === 0x18)
  );
}

function orderedStandaloneProvidersForPath(pathHint?: string): StandaloneTraceProviderId[] {
  const hint = pathHint ?? '';
  const preferOmp = /(?:^|[\\/])\.omp(?:[\\/]|$)/i.test(hint);
  const preferDsbot = /(?:^|[\\/])\.dsbot(?:[\\/]|$)/i.test(hint);
  const preferAgCli = /(?:^|[\\/._-])antigravity-cli(?:[\\/._-]|$)/i.test(hint);

  const agPair: StandaloneTraceProviderId[] = preferAgCli
    ? ['antigravity-cli', 'antigravity']
    : ['antigravity', 'antigravity-cli'];
  const dsPair: StandaloneTraceProviderId[] = preferDsbot
    ? ['dsbot', 'deepseek']
    : ['deepseek', 'dsbot'];
  const piPair: StandaloneTraceProviderId[] = preferOmp
    ? ['omp', 'pi']
    : ['pi', 'omp'];

  return [
    'claude',
    'codex',
    'kimi',
    'minimax',
    'kiro',
    'copilot',
    'codexhost-antigravity',
    ...agPair,
    ...dsPair,
    ...piPair,
  ];
}

function assembleStandaloneUnits(
  provider: ProviderAdapter,
  units: readonly IndexUnit[],
  options: { readonly allowSourceRef: boolean; readonly fallbackSourceRef?: string },
): ParsedTraceInputResult {
  const records: TranscriptRecord[] = withTextLimit(Infinity, () => {
    const collected: TranscriptRecord[] = [];
    for (const unit of units) {
      for (const rec of provider.parse(unit, null)) {
        collected.push(rec);
      }
    }
    return collected;
  });
  const assembled = assembleUsf(records);
  const envelopes: UsfEnvelope[] = assembled.sessions.map((item) => {
    const sourceRef = options.allowSourceRef
      ? (item.source_ref ?? options.fallbackSourceRef)
      : undefined;
    const parent = item.detached ? item.parent : undefined;
    const origin: UsfOrigin | undefined = sourceRef || parent
      ? {
          machine_id: 'imported',
          ...(sourceRef ? { source_ref: sourceRef } : {}),
          ...(parent ? { parent } : {}),
        }
      : undefined;
    return {
      ...(origin ? { origin } : {}),
      ...(item.workspace ? { workspace: item.workspace } : {}),
      session: item.session,
    };
  });
  return {
    envelopes,
    report: {
      format: provider.name as StandaloneTraceProviderId,
      warnings: [],
      droppedFields: [],
    },
  };
}

function probeProvidersOnBytes(
  bytes: Uint8Array,
  candidates: readonly StandaloneTraceProviderId[],
  registry: ProviderRegistry,
  sourceOpts: { readonly allowSourceRef: boolean; readonly fallbackSourceRef?: string },
): ParsedTraceInputResult | null {
  if (bytes.length === 0) return null;
  const isZstd = hasZstdMagic(bytes);
  const digest12 = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
  const stem = `stdin-${digest12}`;
  const stageDir = mkdtempSync(join(tmpdir(), 'obelisk-trace-stdin-'));
  try {
    let stagedJsonl: string | null = null;
    let stagedJson: string | null = null;
    let stagedZst: string | null = null;
    let stagedZstd: string | null = null;

    const getStagedPathFor = (pid: StandaloneTraceProviderId): string | null => {
      if (isZstd) {
        if (pid === 'codex') {
          if (stagedZst === null) {
            stagedZst = join(stageDir, `${stem}.jsonl.zst`);
            writeFileSync(stagedZst, bytes);
          }
          return stagedZst;
        }
        if (pid === 'deepseek' || pid === 'dsbot') {
          if (stagedZstd === null) {
            stagedZstd = join(stageDir, `${stem}.jsonl.zstd`);
            writeFileSync(stagedZstd, bytes);
          }
          return stagedZstd;
        }
        return null;
      }
      if (pid === 'codexhost-antigravity') {
        if (stagedJson === null) {
          stagedJson = join(stageDir, `${stem}.json`);
          writeFileSync(stagedJson, bytes);
        }
        return stagedJson;
      }
      if (stagedJsonl === null) {
        stagedJsonl = join(stageDir, `${stem}.jsonl`);
        writeFileSync(stagedJsonl, bytes);
      }
      return stagedJsonl;
    };

    for (const pid of candidates) {
      const provider = registry.get(pid);
      if (!provider?.discoverStandalone) continue;
      const stagedPath = getStagedPathFor(pid);
      if (stagedPath === null) continue;
      const units = provider.discoverStandalone(stagedPath);
      if (units && units.length > 0) {
        return assembleStandaloneUnits(provider, units, sourceOpts);
      }
    }
    return null;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Parse a trace input target (regular file, compressed `.jsonl.zst`/`.jsonl.zstd`,
 * multi-file session directory, or `stdin (-)`) across external interchange formats
 * (`usf`, `atif`, `sts`) and all 13 standalone file/directory built-in providers.
 */
export function parseTraceInputSource(
  target: TraceInputTarget,
  options: {
    readonly format?: TraceInputFormat | 'auto';
    readonly providerRegistry?: ProviderRegistry;
  } = {},
): ParsedTraceInputResult {
  const requestedFormat = options.format !== undefined
    ? parseTraceInputFormatFlag(options.format, '--from')
    : 'auto';

  if (requestedFormat === 'usf' || requestedFormat === 'atif' || requestedFormat === 'sts') {
    if (target.kind === 'path') {
      const absPath = resolve(target.path);
      const st = statSync(absPath);
      if (st.isDirectory()) {
        throw new Error(
          `Cannot parse directory "${absPath}" as ${requestedFormat.toUpperCase()}; expected a JSON or JSONL file`,
        );
      }
      const bytes = readFileSync(absPath);
      if (hasZstdMagic(bytes)) {
        throw new Error(
          `Cannot parse Zstandard-compressed input "${absPath}" as ${requestedFormat.toUpperCase()}; use --from auto, codex, or deepseek`,
        );
      }
      return parseTraceText(bytes.toString('utf8'), { format: requestedFormat, filenameHint: absPath });
    }
    if (hasZstdMagic(target.bytes)) {
      throw new Error(
        `Cannot parse Zstandard-compressed stdin as ${requestedFormat.toUpperCase()}; use --from auto, codex, or deepseek`,
      );
    }
    return parseTraceText(Buffer.from(target.bytes).toString('utf8'), { format: requestedFormat });
  }

  const registry = options.providerRegistry ?? createStandaloneProviderRegistry();

  if (requestedFormat !== 'auto') {
    const provider = registry.get(requestedFormat);
    if (!provider?.discoverStandalone) {
      throw new Error(`Standalone discovery is unavailable for provider "${requestedFormat}"`);
    }
    if (target.kind === 'path') {
      const absPath = resolve(target.path);
      const st = statSync(absPath);
      const directUnits = provider.discoverStandalone(absPath);
      if (directUnits && directUnits.length > 0) {
        return assembleStandaloneUnits(provider, directUnits, {
          allowSourceRef: true,
          fallbackSourceRef: absPath,
        });
      }
      if (st.isFile()) {
        const bytes = readFileSync(absPath);
        if (hasZstdMagic(bytes)) {
          const zstdHit = probeProvidersOnBytes(bytes, [requestedFormat], registry, {
            allowSourceRef: true,
            fallbackSourceRef: absPath,
          });
          if (zstdHit) return zstdHit;
        }
      }
      throw new Error(
        `Input "${absPath}" is not a recognized ${requestedFormat} standalone transcript or session directory`,
      );
    }
    if (target.bytes.length === 0) {
      throw new Error('Invalid JSON trace input: input is empty');
    }
    const stdinHit = probeProvidersOnBytes(target.bytes, [requestedFormat], registry, {
      allowSourceRef: false,
    });
    if (!stdinHit) {
      throw new Error(`Stdin input is not a recognized ${requestedFormat} standalone transcript`);
    }
    return stdinHit;
  }

  // `auto` detection across directories, Zstandard archives, external interchange formats, and 13 providers
  if (target.kind === 'path') {
    const absPath = resolve(target.path);
    const st = statSync(absPath);
    const orderedProviders = orderedStandaloneProvidersForPath(absPath);

    if (st.isDirectory()) {
      const families = distinctStandaloneFamiliesForDirectory(absPath);
      const matches: { readonly provider: ProviderAdapter; readonly units: readonly IndexUnit[] }[] = [];
      for (const pid of families) {
        const provider = registry.get(pid);
        const units = provider?.discoverStandalone?.(absPath);
        if (provider && units && units.length > 0) {
          matches.push({ provider, units });
        }
      }
      if (matches.length > 1) {
        throw new Error(
          `Directory "${absPath}" contains transcripts from multiple providers (${matches.map((m) => m.provider.name).join(', ')}); pass --from <provider> to select one`,
        );
      }
      if (matches.length === 1) {
        return assembleStandaloneUnits(matches[0]!.provider, matches[0]!.units, {
          allowSourceRef: true,
          fallbackSourceRef: absPath,
        });
      }
      throw new Error(
        `No supported standalone provider session transcripts were found in directory "${absPath}"`,
      );
    }

    const head = readHeadBytes(absPath);
    if (hasZstdMagic(head)) {
      for (const pid of orderedProviders) {
        const provider = registry.get(pid);
        const units = provider?.discoverStandalone?.(absPath);
        if (provider && units && units.length > 0) {
          return assembleStandaloneUnits(provider, units, {
            allowSourceRef: true,
            fallbackSourceRef: absPath,
          });
        }
      }
      const bytes = readFileSync(absPath);
      const stagedZstdHit = probeProvidersOnBytes(bytes, orderedProviders, registry, {
        allowSourceRef: true,
        fallbackSourceRef: absPath,
      });
      if (stagedZstdHit) return stagedZstdHit;
      throw new Error(
        `Unsupported Zstandard-compressed trace file "${absPath}"; expected Codex (.jsonl.zst) or DeepSeek (.jsonl.zstd)`,
      );
    }

    // Sniff external interchange format from bounded 256 KB head first (only reading full file into a V8 string
    // if it matches `usf`/`atif`/`sts` or is a <=32 MB multi-line JSON document).
    const headEnd = head.length === 256 * 1024 ? head.lastIndexOf(0x0a) : head.length;
    const headText = (headEnd > 0 ? head.subarray(0, headEnd) : head).toString('utf8');
    let detectedExternal: UsfTraceFormat | null = null;
    let detectError: unknown = null;
    try {
      detectedExternal = detectTraceFormat(headText, absPath);
    } catch (err) {
      if (head.length < st.size && st.size <= 32 * 1024 * 1024 && err instanceof Error && err.message.startsWith('Invalid JSON trace input:')) {
        try {
          detectedExternal = detectTraceFormat(readFileSync(absPath, 'utf8'), absPath);
        } catch (fullErr) {
          detectError = fullErr;
        }
      } else {
        detectError = err;
      }
    }
    if (detectedExternal !== null) {
      return parseTraceText(readFileSync(absPath, 'utf8'), { format: detectedExternal, filenameHint: absPath });
    }
    if (st.size === 0 || !headText.trim()) {
      throw detectError instanceof Error ? detectError : new Error('Invalid JSON trace input: input is empty');
    }

    for (const pid of orderedProviders) {
      const provider = registry.get(pid);
      const units = provider?.discoverStandalone?.(absPath);
      if (provider && units && units.length > 0) {
        return assembleStandaloneUnits(provider, units, {
          allowSourceRef: true,
          fallbackSourceRef: absPath,
        });
      }
    }

    if (detectError instanceof Error && detectError.message.startsWith('Invalid JSON trace input:')) {
      throw detectError;
    }
    throw new Error(
      'Unsupported or ambiguous trace format; expected USF v1, Harbor ATIF-v1.x, Hugging Face STS-Format, or a supported standalone provider transcript',
    );
  }

  // `auto` on `stdin (-)`
  const orderedStdinProviders = orderedStandaloneProvidersForPath();
  if (hasZstdMagic(target.bytes)) {
    const zstdStdinHit = probeProvidersOnBytes(target.bytes, orderedStdinProviders, registry, {
      allowSourceRef: false,
    });
    if (zstdStdinHit) return zstdStdinHit;
    throw new Error(
      'Unsupported Zstandard-compressed stdin stream; expected Codex (.jsonl.zst) or DeepSeek (.jsonl.zstd)',
    );
  }

  const stdinText = Buffer.from(target.bytes).toString('utf8');
  let detectedStdinExternal: UsfTraceFormat | null = null;
  let stdinDetectError: unknown = null;
  try {
    detectedStdinExternal = detectTraceFormat(stdinText);
  } catch (err) {
    stdinDetectError = err;
  }
  if (detectedStdinExternal !== null) {
    return parseTraceText(stdinText, { format: detectedStdinExternal });
  }
  if (!stdinText.trim()) {
    throw stdinDetectError instanceof Error
      ? stdinDetectError
      : new Error('Invalid JSON trace input: input is empty');
  }

  const rawStdinHit = probeProvidersOnBytes(target.bytes, orderedStdinProviders, registry, {
    allowSourceRef: false,
  });
  if (rawStdinHit) return rawStdinHit;

  if (stdinDetectError instanceof Error && stdinDetectError.message.startsWith('Invalid JSON trace input:')) {
    throw stdinDetectError;
  }
  throw new Error(
    'Unsupported or ambiguous trace format; expected USF v1, Harbor ATIF-v1.x, Hugging Face STS-Format, or a supported standalone provider transcript',
  );
}

function createDefaultProviderRegistry(): ProviderRegistry {
  const settings = readPersistedProviderSettings();
  const effective = settings.ok ? settings.settings : { providerRoots: {}, retiredProviders: [] };
  return createConfiguredBuiltinProviderRuntime(effective, {
    openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
    openHermesStore: openHermesStoreWithNodeSqlite,
    openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
  }).registry;
}

function hasAnyFilter(filter: TraceSessionFilter): boolean {
  return Boolean(
    (filter.sessionIds && filter.sessionIds.length > 0)
    || filter.projectPath !== undefined
    || filter.source !== undefined
    || filter.after !== undefined
    || filter.before !== undefined
    || filter.limit !== undefined
    || filter.all === true,
  );
}

/** Select indexed sessions from a read-only `obelisk.sqlite` handle matching `filter`. */
export function selectIndexedSessions(db: SqliteDb, filter: TraceSessionFilter): IndexedSessionRow[] {
  if (!hasAnyFilter(filter)) {
    throw new Error(
      'trace export requires at least one filter (--session-id, --project-path, --source, --after, --before, --limit) or --all',
    );
  }
  if (filter.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit < 0)) {
    throw new Error('--limit requires a non-negative integer');
  }

  const hasSessionsTable = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'sessions'").get(),
  );
  const explicitIds = filter.sessionIds && filter.sessionIds.length > 0 ? [...filter.sessionIds] : null;
  if (!hasSessionsTable) {
    if (explicitIds && explicitIds.length > 0) {
      throw new Error(`Indexed session "${explicitIds[0]}" was not found in obelisk.sqlite`);
    }
    return [];
  }

  if (explicitIds) {
    const checkStmt = db.prepare('SELECT 1 FROM sessions WHERE id = ?');
    for (const reqId of explicitIds) {
      if (!checkStmt.get(reqId)) {
        throw new Error(`Indexed session "${reqId}" was not found in obelisk.sqlite`);
      }
    }
  }

  const clauses: string[] = ['1=1'];
  const params: unknown[] = [];

  if (explicitIds) {
    const placeholders = explicitIds.map(() => '?').join(',');
    clauses.push(`s.id IN (${placeholders})`);
    params.push(...explicitIds);
  } else {
    const hasSubagents = Boolean(
      db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'subagents'").get(),
    );
    if (hasSubagents) {
      clauses.push(
        `NOT EXISTS (
          SELECT 1
          FROM subagents sa
          JOIN sessions ps ON ps.id = sa.session_id
          WHERE sa.agent_id = s.id AND sa.agent_id != sa.session_id
        )`,
      );
    }
  }

  const sessionColumns = new Set(
    db.prepare('PRAGMA table_info(sessions)').all().map((c) => String(c.name)),
  );
  const colExpr = (name: string) => (sessionColumns.has(name) ? `s.${name}` : `NULL AS ${name}`);
  const sourceExpr = sessionColumns.has('source') ? "COALESCE(s.source, 'claude')" : "'claude'";

  if (filter.projectPath !== undefined) {
    if (!sessionColumns.has('project_path')) return [];
    const candidates = new Set<string>([filter.projectPath]);
    const norm = normalizeUsfCwd(filter.projectPath);
    if (norm) candidates.add(norm);
    try {
      const resolved = resolve(filter.projectPath);
      candidates.add(resolved);
      const normResolved = normalizeUsfCwd(resolved);
      if (normResolved) candidates.add(normResolved);
    } catch {
      // Non-host path flavor; keep normalized candidates.
    }
    const list = [...candidates];
    clauses.push(`s.project_path IN (${list.map(() => '?').join(',')})`);
    params.push(...list);
  }

  if (filter.source !== undefined && filter.source !== 'all') {
    clauses.push(`${sourceExpr} = ?`);
    params.push(filter.source);
  }

  if (filter.after !== undefined) {
    clauses.push('COALESCE(s.ended_at, s.started_at) >= ?');
    params.push(filter.after);
  }

  if (filter.before !== undefined) {
    clauses.push('COALESCE(s.started_at, s.ended_at) <= ?');
    params.push(filter.before);
  }

  const direction = filter.order === 'desc' ? 'DESC' : 'ASC';
  let sql = `
    SELECT
      s.id,
      ${colExpr('title')},
      ${colExpr('project')},
      ${colExpr('project_path')},
      ${colExpr('started_at')},
      ${colExpr('ended_at')},
      ${colExpr('git_branch')},
      ${colExpr('version')},
      ${colExpr('jsonl_path')},
      ${sourceExpr} AS source,
      ${colExpr('started_by')},
      ${colExpr('machine_id')},
      ${colExpr('machine_name')},
      ${colExpr('repo')}
    FROM sessions s
    WHERE ${clauses.join(' AND ')}
    ORDER BY COALESCE(s.started_at, s.ended_at) ${direction}, s.id ${direction}
  `;
  if (filter.limit !== undefined) {
    sql += ' LIMIT ?';
    params.push(filter.limit);
  }

  const rows = db.prepare(sql).all(...params) as SqliteRow[];
  const mapped: IndexedSessionRow[] = rows.map((r) => ({
    id: String(r.id),
    title: typeof r.title === 'string' ? r.title : null,
    project: typeof r.project === 'string' ? r.project : null,
    project_path: typeof r.project_path === 'string' ? r.project_path : null,
    started_at: typeof r.started_at === 'string' ? r.started_at : null,
    ended_at: typeof r.ended_at === 'string' ? r.ended_at : null,
    git_branch: typeof r.git_branch === 'string' ? r.git_branch : null,
    version: typeof r.version === 'string' ? r.version : null,
    jsonl_path: typeof r.jsonl_path === 'string' ? r.jsonl_path : null,
    source: typeof r.source === 'string' && r.source ? r.source : 'claude',
    started_by: typeof r.started_by === 'string' ? r.started_by : null,
    machine_id: typeof r.machine_id === 'string' ? r.machine_id : null,
    machine_name: typeof r.machine_name === 'string' ? r.machine_name : null,
    repo: typeof r.repo === 'string' ? r.repo : null,
  }));

  if (explicitIds) {
    const orderMap = new Map(explicitIds.map((id, index) => [id, index]));
    mapped.sort((a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0));
  }
  return mapped;
}

function buildWorkspaceFromRow(row: IndexedSessionRow, fallback?: UsfWorkspace): UsfWorkspace | undefined {
  const project = fallback?.project ?? (row.project || undefined);
  const repo = fallback?.repo ?? (row.repo || undefined);
  const cwd = fallback?.cwd ?? (row.project_path ? (normalizeUsfCwd(row.project_path) ?? row.project_path) : undefined);
  const branch = fallback?.branch ?? (row.git_branch || undefined);
  if (!project && !repo && !cwd && !branch) return undefined;
  return {
    ...(project ? { project } : {}),
    ...(repo ? { repo } : {}),
    ...(cwd ? { cwd } : {}),
    ...(branch ? { branch } : {}),
  };
}

function collectToolCallIdsInStoredUsfTurns(db: SqliteDb, sessionId: string): Set<string> | null {
  if (getSessionStorageMode(db, sessionId) !== 'self-contained') return null;
  const usfMeta = db.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(sessionId);
  if (!usfMeta || typeof usfMeta.turn_ids_json !== 'string') return null;
  let turnIds: unknown;
  try {
    turnIds = JSON.parse(usfMeta.turn_ids_json);
  } catch {
    return null;
  }
  if (!Array.isArray(turnIds)) return null;
  const ids = new Set<string>();
  const getTurnStmt = db.prepare('SELECT codec, payload FROM usf_turns WHERE session_id = ? AND turn_id = ?');
  const visitItems = (items: readonly UsfItem[]) => {
    for (const item of items) {
      if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call') {
            ids.add(part.id);
            for (const r of part.runs ?? []) {
              if (r.kind === 'agent') visitItems(r.items);
              else for (const ag of r.agents) visitItems(ag.items);
            }
          }
        }
      } else if (item.type === 'run') {
        if (item.run.kind === 'agent') visitItems(item.run.items);
        else for (const ag of item.run.agents) visitItems(ag.items);
      }
    }
  };
  for (const rawTurnId of turnIds) {
    const turnRow = getTurnStmt.get(sessionId, String(rawTurnId));
    if (!turnRow) continue;
    try {
      const turn = decodeStoredUsfTurnRow(db, String(turnRow.codec), turnRow.payload as Uint8Array);
      visitItems(turn.items);
    } catch {
      // Ignore corrupt turn BLOBs during optional tool_call_id unprefixing; export validation handles errors on parent export.
    }
  }
  return ids;
}

function resolveOriginParent(
  db: SqliteDb,
  row: IndexedSessionRow,
  fallbackSubagent?: SubagentRecord,
): UsfOriginParent | undefined {
  if (row.started_by !== 'agent') return undefined;
  const hasSubagents = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'subagents'").get(),
  );
  let parentSessionId: string | null = null;
  let rawToolCallId: string | null = null;
  let fromDetachedPending = false;

  if (hasSubagents) {
    const subRow = db
      .prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ? AND session_id != ?')
      .get(row.id, row.id);
    if (subRow && typeof subRow.session_id === 'string' && subRow.session_id.length > 0) {
      parentSessionId = subRow.session_id;
      rawToolCallId =
        typeof subRow.parent_tool_use_id === 'string' && subRow.parent_tool_use_id.length > 0
          ? subRow.parent_tool_use_id
          : null;
    }
  }
  if (!parentSessionId) {
    const hasIndexState = Boolean(
      db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'index_state'").get(),
    );
    if (hasIndexState) {
      const pendingRow = db
        .prepare('SELECT cursor FROM index_state WHERE jsonl_path = ?')
        .get(`${PENDING_ORIGIN_PARENT_KEY_PREFIX}${row.id}`);
      const rec = parsePendingOriginParent(pendingRow?.cursor);
      if (rec && rec.machineId === (row.machine_id ?? '') && rec.source === row.source && rec.parentSessionId !== row.id) {
        parentSessionId = rec.parentSessionId;
        rawToolCallId = rec.toolCallId ?? null;
        fromDetachedPending = true;
      }
    }
  }
  if (!parentSessionId && fallbackSubagent && fallbackSubagent.session_id && fallbackSubagent.session_id !== row.id) {
    parentSessionId = fallbackSubagent.session_id;
    rawToolCallId =
      typeof fallbackSubagent.parent_tool_use_id === 'string' && fallbackSubagent.parent_tool_use_id.length > 0
        ? fallbackSubagent.parent_tool_use_id
        : null;
  } else if (
    parentSessionId
    && !rawToolCallId
    && fallbackSubagent
    && fallbackSubagent.session_id === parentSessionId
    && typeof fallbackSubagent.parent_tool_use_id === 'string'
    && fallbackSubagent.parent_tool_use_id.length > 0
  ) {
    rawToolCallId = fallbackSubagent.parent_tool_use_id;
  }

  if (!parentSessionId || parentSessionId === row.id) return undefined;

  const sessionColumns = new Set(
    db.prepare('PRAGMA table_info(sessions)').all().map((c) => String(c.name)),
  );
  const parentSourceExpr = sessionColumns.has('source') ? "COALESCE(source, 'claude')" : "'claude'";
  const parentMachineExpr = sessionColumns.has('machine_id') ? 'machine_id' : 'NULL AS machine_id';
  const parentRow = db
    .prepare(`SELECT id, ${parentSourceExpr} AS source, ${parentMachineExpr} FROM sessions WHERE id = ?`)
    .get(parentSessionId);

  const hasToolCalls = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'tool_calls'").get(),
  );

  const isOwnedElsewhere = () => (
    rawToolCallId && hasToolCalls
      ? (sessionColumns.has('machine_id')
          ? db
              .prepare(
                "SELECT 1 FROM tool_calls tc JOIN sessions ps ON ps.id = tc.session_id WHERE tc.id = ? AND tc.session_id != ? AND COALESCE(ps.machine_id, '') = ?",
              )
              .get(rawToolCallId, parentSessionId, row.machine_id ?? '')
          : db
              .prepare('SELECT 1 FROM tool_calls WHERE id = ? AND session_id != ?')
              .get(rawToolCallId, parentSessionId))
      : undefined
  );

  let verifiedToolCallId: string | undefined;
  if (!fromDetachedPending && parentRow) {
    const parentSource = typeof parentRow.source === 'string' && parentRow.source ? parentRow.source : 'claude';
    const parentMachine = typeof parentRow.machine_id === 'string' ? parentRow.machine_id : '';
    const childMachine = row.machine_id ?? '';
    if (parentSource !== row.source || parentMachine !== childMachine) {
      return undefined;
    }
    if (rawToolCallId) {
      const owned = hasToolCalls
        ? db
            .prepare('SELECT 1 FROM tool_calls WHERE id = ? AND session_id = ?')
            .get(rawToolCallId, parentSessionId)
        : undefined;
      if (owned) {
        verifiedToolCallId = rawToolCallId;
        const parentPrefix = `${parentSessionId}:`;
        if (rawToolCallId.startsWith(parentPrefix)) {
          const unprefixed = rawToolCallId.slice(parentPrefix.length);
          const storedTurnToolIds = collectToolCallIdsInStoredUsfTurns(db, parentSessionId);
          if (storedTurnToolIds && !storedTurnToolIds.has(rawToolCallId) && storedTurnToolIds.has(unprefixed)) {
            verifiedToolCallId = unprefixed;
          }
        }
      } else if (!isOwnedElsewhere()) {
        const parentHasToolCalls = hasToolCalls
          ? Boolean(db.prepare('SELECT 1 FROM tool_calls WHERE session_id = ? LIMIT 1').get(parentSessionId))
          : false;
        if (!parentHasToolCalls) {
          verifiedToolCallId = rawToolCallId;
        }
      }
    }
  } else if (rawToolCallId && !isOwnedElsewhere()) {
    verifiedToolCallId = rawToolCallId;
  }

  return {
    session_id: parentSessionId,
    ...(verifiedToolCallId ? { tool_call_id: verifiedToolCallId } : {}),
  };
}

function buildOriginFromRow(
  row: IndexedSessionRow,
  fallbackSourceRef?: string,
  parent?: UsfOriginParent,
): UsfOrigin | undefined {
  const sourceRef = fallbackSourceRef ?? (row.jsonl_path || undefined);
  if (!row.machine_id && !sourceRef && !parent) return undefined;
  return {
    machine_id: row.machine_id || 'local',
    ...(row.machine_name ? { machine_name: row.machine_name } : {}),
    ...(sourceRef ? { source_ref: sourceRef } : {}),
    ...(parent ? { parent } : {}),
  };
}

function collectPlacedRunIdsInExportTurns(turns: readonly UsfTurn[]): Set<string> {
  const placed = new Set<string>();
  const visit = (items: readonly UsfItem[]) => {
    for (const item of items) {
      if (item.type === 'run') {
        placed.add(item.run.id);
        if (item.run.kind === 'agent') visit(item.run.items);
        else for (const ag of item.run.agents) { placed.add(ag.id); visit(ag.items); }
      } else if (item.type === 'assistant' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === 'tool_call' && part.runs) {
            for (const r of part.runs) {
              placed.add(r.id);
              if (r.kind === 'agent') visit(r.items);
              else for (const ag of r.agents) { placed.add(ag.id); visit(ag.items); }
            }
          }
        }
      }
    }
  };
  for (const turn of turns) visit(turn.items);
  return placed;
}

function decodeSelfContainedTurnsWithChildren(
  db: SqliteDb,
  sessionId: string,
  seen: Set<string>,
): UsfTurn[] {
  seen.add(sessionId);
  const usfMeta = db.prepare('SELECT turn_ids_json FROM usf_sessions WHERE session_id = ?').get(sessionId);
  if (!usfMeta || typeof usfMeta.turn_ids_json !== 'string') {
    throw new Error(
      `Cannot export self-contained session "${sessionId}": missing usf_sessions manifest in obelisk.sqlite`,
    );
  }
  const turnIds = JSON.parse(usfMeta.turn_ids_json) as unknown;
  if (!Array.isArray(turnIds)) {
    throw new Error(`Cannot export self-contained session "${sessionId}": invalid turn_ids_json manifest`);
  }

  const getTurnStmt = db.prepare('SELECT codec, payload FROM usf_turns WHERE session_id = ? AND turn_id = ?');
  let turns: UsfTurn[] = [];
  for (const rawTurnId of turnIds) {
    const turnId = String(rawTurnId);
    const turnRow = getTurnStmt.get(sessionId, turnId);
    if (!turnRow) {
      throw new Error(
        `Cannot export self-contained session "${sessionId}": missing stored turn "${turnId}" in usf_turns`,
      );
    }
    turns.push(
      decodeStoredUsfTurnRow(db, String(turnRow.codec), turnRow.payload as Uint8Array),
    );
  }

  const hasSubagents = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'subagents'").get(),
  );
  if (!hasSubagents) return turns;

  const crossChildren = db
    .prepare(`
      SELECT agent_id, parent_tool_use_id, agent_type, description, duration_ms, total_tokens
      FROM subagents
      WHERE session_id = ? AND agent_id != session_id
      ORDER BY rowid ASC
    `)
    .all(sessionId);
  if (crossChildren.length === 0) return turns;

  const placedIds = collectPlacedRunIdsInExportTurns(turns);
  for (const childRow of crossChildren) {
    const childId = typeof childRow.agent_id === 'string' ? childRow.agent_id : '';
    if (!childId || placedIds.has(childId) || seen.has(childId)) continue;
    if (getSessionStorageMode(db, childId) !== 'self-contained') continue;

    const childTurns = decodeSelfContainedTurnsWithChildren(db, childId, seen);
    const childItems = childTurns.flatMap((t) => t.items);
    const agentType = typeof childRow.agent_type === 'string' && childRow.agent_type ? childRow.agent_type : undefined;
    const description = typeof childRow.description === 'string' && childRow.description ? childRow.description : undefined;
    const durationMs = typeof childRow.duration_ms === 'number' && Number.isSafeInteger(childRow.duration_ms) && childRow.duration_ms >= 0
      ? childRow.duration_ms
      : undefined;
    const totalTokens = typeof childRow.total_tokens === 'number' && Number.isSafeInteger(childRow.total_tokens) && childRow.total_tokens >= 0
      ? childRow.total_tokens
      : undefined;

    const agentRun: UsfAgentRun = {
      kind: 'agent',
      id: childId,
      ...(agentType ? { name: agentType } : {}),
      ...(description ? { description } : {}),
      ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      ...(totalTokens !== undefined ? { tokens: totalTokens } : {}),
      items: childItems,
    };
    placedIds.add(childId);

    const parentTcId = typeof childRow.parent_tool_use_id === 'string' && childRow.parent_tool_use_id
      ? childRow.parent_tool_use_id
      : null;

    let attachedToToolCall = false;
    if (parentTcId) {
      const candidateTcIds = parentTcId.startsWith(`${sessionId}:`)
        ? [parentTcId, parentTcId.slice(sessionId.length + 1)]
        : [parentTcId];
      for (const targetTcId of candidateTcIds) {
        if (attachedToToolCall) break;
        for (let tIdx = 0; tIdx < turns.length; tIdx++) {
          const turn = turns[tIdx]!;
          let hitTurn = false;
          const nextItems = turn.items.map((item): UsfItem => {
            if (item.type !== 'assistant' || !Array.isArray(item.content)) return item;
            let hitItem = false;
            const nextParts = item.content.map((part): UsfAssistantPart => {
              if (part.type !== 'tool_call' || part.id !== targetTcId) return part;
              hitItem = true;
              hitTurn = true;
              return { ...part, runs: [...(part.runs ?? []), agentRun] };
            });
            return hitItem ? { ...item, content: nextParts } : item;
          });
          if (hitTurn) {
            const draft = {
              items: nextItems,
              ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
            };
            const updatedTurn: UsfTurn = {
              id: computeUsfTurnId(draft, 'local'),
              ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}),
              items: nextItems,
            };
            turns = turns.map((t, idx) => (idx === tIdx ? updatedTurn : t));
            attachedToToolCall = true;
            break;
          }
        }
      }
    }

    if (!attachedToToolCall) {
      const firstAt = childItems.find((it) => it.at !== undefined)?.at;
      const runItem: UsfRunItem = {
        type: 'run',
        id: childId,
        ...(firstAt ? { at: firstAt } : {}),
        run: agentRun,
      };
      if (turns.length === 0) {
        const draft = { items: [runItem] };
        turns = [{ id: computeUsfTurnId(draft, 'local'), items: draft.items }];
      } else {
        let targetIdx = turns.length - 1;
        if (firstAt !== undefined) {
          const firstMs = Date.parse(firstAt);
          for (let i = turns.length - 1; i >= 0; i--) {
            const leadAt = turns[i]!.items.find((it) => it.at !== undefined)?.at;
            if (leadAt !== undefined && Date.parse(leadAt) <= firstMs) {
              targetIdx = i;
              break;
            }
          }
        }
        const targetTurn = turns[targetIdx]!;
        const nextItems = [...targetTurn.items];
        if (targetIdx > 0 && nextItems.length > 0 && nextItems[0]!.type === 'user' && !nextItems[0]!.state) {
          const rest = nextItems.slice(1);
          placeUsfItemByTime(rest, runItem);
          nextItems.splice(1, nextItems.length - 1, ...rest);
        } else {
          placeUsfItemByTime(nextItems, runItem);
        }
        const draft = {
          items: nextItems,
          ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
        };
        const updatedTurn: UsfTurn = {
          id: computeUsfTurnId(draft, 'local'),
          ...(targetTurn.duration_ms !== undefined ? { duration_ms: targetTurn.duration_ms } : {}),
          items: nextItems,
        };
        turns = turns.map((t, idx) => (idx === targetIdx ? updatedTurn : t));
      }
    }
  }

  return turns;
}

function exportSelfContainedSession(db: SqliteDb, row: IndexedSessionRow): UsfEnvelope {
  const turns = decodeSelfContainedTurnsWithChildren(db, row.id, new Set<string>());
  const workspace = buildWorkspaceFromRow(row);
  const origin = buildOriginFromRow(row, undefined, resolveOriginParent(db, row));

  return {
    ...(origin ? { origin } : {}),
    ...(workspace ? { workspace } : {}),
    session: {
      usf: USF_VERSION,
      id: row.id,
      harness: {
        name: row.source,
        ...(row.version ? { version: row.version } : {}),
      },
      ...(row.title ? { title: row.title } : {}),
      ...(row.started_by === 'agent' ? { started_by: 'agent' as const } : {}),
      turns,
    },
  };
}

function collectTransitiveChildAgentIds(db: SqliteDb, rootIds: readonly string[]): Set<string> {
  const needed = new Set<string>(rootIds);
  const hasSubagents = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'subagents'").get(),
  );
  const hasWorkflowAgents = Boolean(
    db.prepare("SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = 'workflow_agents'").get(),
  );
  if (!hasSubagents && !hasWorkflowAgents) return needed;

  const subStmt = hasSubagents ? db.prepare('SELECT agent_id FROM subagents WHERE session_id = ?') : null;
  const wfStmt = hasWorkflowAgents ? db.prepare('SELECT agent_id FROM workflow_agents WHERE session_id = ?') : null;
  const queue = [...rootIds];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    if (subStmt) {
      for (const r of subStmt.all(cur)) {
        if (typeof r.agent_id === 'string' && r.agent_id && !needed.has(r.agent_id)) {
          needed.add(r.agent_id);
          queue.push(r.agent_id);
        }
      }
    }
    if (wfStmt) {
      for (const r of wfStmt.all(cur)) {
        if (typeof r.agent_id === 'string' && r.agent_id && !needed.has(r.agent_id)) {
          needed.add(r.agent_id);
          queue.push(r.agent_id);
        }
      }
    }
  }
  return needed;
}

/**
 * Losslessly reconstruct `UsfEnvelope`s for selected indexed sessions:
 * - `'self-contained'` sessions decompress directly from `usf_turns` (zero disk read).
 * - `'external'` sessions re-parse only the matching provider units under `withTextLimit(Infinity)`.
 * - Fails closed if neither lossless source is available, unless `onUnavailable` takes the session.
 */
export function exportIndexedSessionsAsUsf(
  db: SqliteDb,
  sessions: readonly IndexedSessionRow[],
  options: { readonly providerRegistry?: ProviderRegistry; readonly onUnavailable?: OnUnavailableSession } = {},
): UsfEnvelope[] {
  if (sessions.length === 0) return [];
  const unavailable = (row: IndexedSessionRow, cause?: unknown): void => {
    const reason = `source artifact "${row.jsonl_path ?? 'unknown'}" is unavailable and lossless turns are not stored in obelisk.sqlite${
      cause === undefined ? '' : ` (${cause instanceof Error ? cause.message : String(cause)})`}`;
    if (options.onUnavailable) return options.onUnavailable(row, reason);
    throw new Error(`Cannot export session "${row.id}" losslessly: ${reason}`, cause === undefined ? undefined : { cause });
  };
  const outById = new Map<string, UsfEnvelope>();
  const externalBySource = new Map<string, IndexedSessionRow[]>();

  for (const row of sessions) {
    if (getSessionStorageMode(db, row.id) === 'self-contained') {
      try {
        outById.set(row.id, exportSelfContainedSession(db, row));
      } catch (err) {
        if (!options.onUnavailable) throw err;
        options.onUnavailable(row, err instanceof Error ? err.message : String(err));
      }
    } else {
      const bucket = externalBySource.get(row.source);
      if (bucket) bucket.push(row);
      else externalBySource.set(row.source, [row]);
    }
  }

  if (externalBySource.size > 0) {
    const registry = options.providerRegistry ?? createDefaultProviderRegistry();
    const allProvenance = readProviderSessionProvenance(db);
    for (const [source, group] of externalBySource) {
      const provider = registry.get(source);
      if (!provider) {
        for (const row of group) unavailable(row);
        continue;
      }

      const indexedSessions = allProvenance
        .filter((entry) => entry.source === source)
        .map(({ sessionId, jsonlPath, memberSessionIds }) => ({ sessionId, jsonlPath, memberSessionIds }));

      const neededIds = collectTransitiveChildAgentIds(
        db,
        group.map((r) => r.id),
      );
      const neededPaths = new Set<string>(
        group.map((r) => r.jsonl_path).filter((p): p is string => typeof p === 'string' && p.length > 0),
      );

      let units;
      try {
        units = provider.discover({
          force: true,
          readMode: 'strict',
          snapshotRequired: true,
          lastCursor: () => null,
          previousCursor: (key) => storedRawCursor(db, key),
          indexedSessions: () => indexedSessions,
        });
      } catch (err) {
        for (const row of group) unavailable(row, err);
        continue;
      }

      const matchedUnits = units.filter(
        (u) =>
          u.sessionId !== ''
          && (neededIds.has(u.sessionId)
            || (u.agentId != null && neededIds.has(u.agentId))
            || neededPaths.has(u.key)),
      );
      const isPartOf = (unit: typeof matchedUnits[number], row: IndexedSessionRow, subtreeIds: ReadonlySet<string>) =>
        subtreeIds.has(unit.sessionId)
        || (unit.agentId != null && subtreeIds.has(unit.agentId))
        || (row.jsonl_path != null && unit.key === row.jsonl_path);

      const recordsByUnit = new Map<typeof matchedUnits[number], TranscriptRecord[]>();
      const unreadable = new Map<typeof matchedUnits[number], unknown>();
      const allRecords: TranscriptRecord[] = withTextLimit(Infinity, () => {
        const collected: TranscriptRecord[] = [];
        for (const unit of matchedUnits) {
          let unitRecords: TranscriptRecord[];
          try {
            unitRecords = [...provider.parse(unit, null)];
          } catch (err) {
            if (!options.onUnavailable) throw err;
            unreadable.set(unit, err);
            continue;
          }
          recordsByUnit.set(unit, unitRecords);
          for (const rec of unitRecords) collected.push(rec);
        }
        return collected;
      });

      const assembled = assembleUsf(allRecords);
      const assembledById = new Map(assembled.sessions.map((s) => [s.session.id, s]));

      for (const row of group) {
        if (unreadable.size > 0) {
          // Without one of its files a session would look whole and not be.
          const subtreeIds = collectTransitiveChildAgentIds(db, [row.id]);
          const broken = [...unreadable].find(([unit]) => isPartOf(unit, row, subtreeIds));
          if (broken) {
            unavailable(row, broken[1]);
            continue;
          }
        }
        let hit = assembledById.get(row.id);
        // When both a parent session and its standalone child subagent session are explicitly
        // requested together (`--session-id <parent> --session-id <child>`), batch `assembleUsf`
        // embeds `<child>` inside `<parent>`. Re-assemble `<child>`'s subtree standalone.
        if (!hit) {
          const rowSubtreeIds = collectTransitiveChildAgentIds(db, [row.id]);
          const singleRecords: TranscriptRecord[] = [];
          for (const [u, unitRecs] of recordsByUnit) {
            if (isPartOf(u, row, rowSubtreeIds)) {
              for (const rec of unitRecs) singleRecords.push(rec);
            }
          }
          if (singleRecords.length > 0) {
            hit = assembleUsf(singleRecords).sessions.find((s) => s.session.id === row.id);
          }
        }
        if (!hit) {
          unavailable(row);
          continue;
        }
        const parsedSubagent = allRecords.find(
          (r): r is SubagentRecord => r.kind === 'subagent' && r.agent_id === row.id && r.session_id !== row.id,
        );
        const workspace = buildWorkspaceFromRow(row, hit.workspace);
        const origin = buildOriginFromRow(row, hit.source_ref, resolveOriginParent(db, row, parsedSubagent));
        const title = hit.session.title ?? (row.title || undefined);
        outById.set(row.id, {
          ...(origin ? { origin } : {}),
          ...(workspace ? { workspace } : {}),
          session: {
            ...hit.session,
            ...(title ? { title } : {}),
          },
        });
      }
    }
  }

  return sessions.flatMap((row) => outById.get(row.id) ?? []);
}

/** Run lightweight pre-export index refresh when writable & not daemon-owned, then export USF envelopes. */
export function runTraceExportFromDefaultDb(
  filter: TraceSessionFilter,
  options: { readonly onUnavailable?: OnUnavailableSession } = {},
): UsfEnvelope[] {
  const settings = readPersistedProviderSettings();
  const registry = createConfiguredBuiltinProviderRuntime(
    settings.ok ? settings.settings : { providerRoots: {}, retiredProviders: [] },
    {
      openCopilotChronicle: openCopilotChronicleWithNodeSqlite,
      openHermesStore: openHermesStoreWithNodeSqlite,
      openOpencodeDatabase: openOpencodeDatabaseWithNodeSqlite,
    },
  ).registry;

  if (settings.ok) {
    try {
      buildIndex({
        providerRegistry: registry,
        readMode: 'strict',
        sessionStorageMode: resolveSessionStorageMode(settings.settings),
      });
    } catch {
      // Read-only sandboxes or daemon-owned indexes fall back to exporting the current snapshot.
    }
  }

  if (!existsSync(DB_PATH)) {
    if (!hasAnyFilter(filter)) {
      throw new Error(
        'trace export requires at least one filter (--session-id, --project-path, --source, --after, --before, --limit) or --all',
      );
    }
    if (filter.sessionIds && filter.sessionIds.length > 0) {
      throw new Error(`Indexed session "${filter.sessionIds[0]}" was not found in obelisk.sqlite`);
    }
    return [];
  }

  const db = openReadDb();
  try {
    const selected = selectIndexedSessions(db, filter);
    return exportIndexedSessionsAsUsf(db, selected, { providerRegistry: registry, ...options });
  } finally {
    db.close();
  }
}

function assertDaemonNotOwningWritesReadOnly(dbPath: string, nowMs = Date.now()): void {
  if (!existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=250');
    const row = db.prepare("SELECT mtime FROM index_state WHERE jsonl_path='__app_heartbeat__'").get();
    if (row && typeof row.mtime === 'number' && nowMs - row.mtime < APP_HEARTBEAT_FRESH_MS) {
      throw new Error(
        `Cannot import traces into ${dbPath} while the Obelisk desktop daemon owns writes (daemon_active); close the desktop app and retry, or use "obelisk trace convert"`,
      );
    }
  } catch (err) {
    if (err instanceof Error && /no such table:\s*(?:main\.)?index_state\b/i.test(err.message)) {
      return;
    }
    throw err;
  } finally {
    db.close();
  }
}

/**
 * Parse an external trace (`usf` / `atif` / `sts`) or standalone raw harness transcript
 * (file, directory, `.jsonl.zst`/`.jsonl.zstd`, or `stdin`), verify write ownership
 * (`__app_heartbeat__` read-only check + `writer.lock.sqlite` lease), and persist all
 * sessions as `'self-contained'` (`storeTurns: true`) into `obelisk.sqlite`.
 */
export function importExternalTraceIntoDb(
  input: string | TraceInputTarget,
  options: {
    readonly format?: TraceInputFormat | 'auto';
    readonly filenameHint?: string;
    readonly machineId?: string;
    readonly machineName?: string;
    readonly providerRegistry?: ProviderRegistry;
  } = {},
): TraceImportDbResult {
  let parsed: ParsedTraceInputResult;
  if (typeof input === 'string') {
    const requested = options.format !== undefined
      ? parseTraceInputFormatFlag(options.format, '--from')
      : 'auto';
    if (requested === 'usf' || requested === 'atif' || requested === 'sts') {
      const extParsed = parseTraceText(input, {
        format: requested,
        ...(options.filenameHint ? { filenameHint: options.filenameHint } : {}),
      });
      parsed = { envelopes: extParsed.envelopes, report: extParsed.report };
    } else if (requested === 'auto' && !options.filenameHint) {
      parsed = parseTraceInputSource(
        { kind: 'stdin', bytes: Buffer.from(input, 'utf8') },
        { format: 'auto', ...(options.providerRegistry ? { providerRegistry: options.providerRegistry } : {}) },
      );
    } else {
      parsed = parseTraceInputSource(
        options.filenameHint && existsSync(options.filenameHint)
          ? { kind: 'path', path: options.filenameHint }
          : { kind: 'stdin', bytes: Buffer.from(input, 'utf8') },
        {
          format: requested,
          ...(options.providerRegistry ? { providerRegistry: options.providerRegistry } : {}),
        },
      );
    }
  } else {
    parsed = parseTraceInputSource(input, {
      ...(options.format !== undefined ? { format: options.format } : {}),
      ...(options.providerRegistry ? { providerRegistry: options.providerRegistry } : {}),
    });
  }
  const report: { readonly format: TraceInputFormat; readonly warnings: string[]; readonly droppedFields: string[] } =
    parsed.report;

  // Validate and normalize every envelope up front before acquiring locks or mutating SQLite
  const preparedEnvelopes: {
    readonly origin: UsfOrigin;
    readonly workspace?: UsfWorkspace;
    readonly session: UsfSession;
  }[] = parsed.envelopes.map((env) => {
    const concreteTurns: UsfTurn[] = env.session.turns.map((t, idx) => {
      if ('ref' in t && !('items' in t)) {
        throw new Error(
          `Cannot import delta turn reference "${t.ref}" at turns[${idx}] in session "${env.session.id}" without full turn items`,
        );
      }
      const ct = t as UsfTurn;
      const expectedId = computeUsfTurnId(ct, 'local');
      return ct.id === expectedId ? ct : { ...ct, id: expectedId };
    });
    const normalizedSession: UsfSession = {
      ...env.session,
      turns: concreteTurns,
    };
    const problems = validateUsf(normalizedSession, { profile: 'local', verifyTurnIds: true });
    if (problems.length > 0) {
      throw new Error(`Invalid USF v1 session "${normalizedSession.id}": ${problems[0]}`);
    }
    const effectiveMachineId = options.machineId ?? env.origin?.machine_id ?? 'imported';
    const effectiveMachineName = options.machineName ?? env.origin?.machine_name;
    const origin: UsfOrigin = {
      machine_id: effectiveMachineId,
      ...(effectiveMachineName ? { machine_name: effectiveMachineName } : {}),
      ...(env.origin?.source_ref ? { source_ref: env.origin.source_ref } : {}),
      ...(env.origin?.parent ? { parent: env.origin.parent } : {}),
    };
    return {
      origin,
      ...(env.workspace ? { workspace: env.workspace } : {}),
      session: normalizedSession,
    };
  });

  assertDaemonNotOwningWritesReadOnly(DB_PATH);

  const lease = acquireWriterLease({
    lockPath: writerLockPathFor(DB_PATH),
    openDb: openWriterLeaseDb,
    waitMs: 2000,
  });
  if (!lease) {
    throw new Error(
      `Cannot import traces into ${DB_PATH}: another Obelisk writer holds the writer lease (writer_busy)`,
    );
  }

  try {
    assertDaemonNotOwningWritesReadOnly(DB_PATH);
    const db = openDb();
    try {
      const txDb = nodeSqliteTransactionAdapter(db);
      return runRetryableWriteTransaction(
        txDb,
        () => {
          const importedSessions: string[] = [];
          let turnsWritten = 0;
          let turnsReused = 0;

          for (const prepared of preparedEnvelopes) {
            const res = persistUsf(db, prepared, { storeTurns: true });
            if (!res.ok) {
              throw new Error(
                `Failed to persist imported session "${prepared.session.id}": missing turn refs ${res.missingTurnRefs.join(', ')}`,
              );
            }
            importedSessions.push(res.sessionId);
            turnsWritten += res.turnsWritten;
            turnsReused += res.turnsReused;
          }

          // Derive fallback titles from the first visible user prompt for untitled external traces (e.g. Harbor ATIF)
          backfillSessionTitles(db);

          return {
            ok: true as const,
            db: DB_PATH,
            format: report.format,
            importedSessions,
            turnsWritten,
            turnsReused,
            warnings: report.warnings,
            droppedFields: report.droppedFields,
          };
        },
        { label: 'trace-import' },
      );
    } finally {
      db.close();
    }
  } finally {
    lease.release();
  }
}

function isDotOrWhitespaceChar(ch: string): boolean {
  return ch === '.' || /\s/.test(ch);
}

function trimDotsAndWhitespace(value: string): string {
  let start = 0;
  while (start < value.length && isDotOrWhitespaceChar(value[start]!)) {
    start++;
  }
  let end = value.length;
  while (end > start && isDotOrWhitespaceChar(value[end - 1]!)) {
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Produce a cross-platform safe, path-traversal-proof file basename for `--out-dir` trace exports. */
export function sanitizeTraceFilenameBase(sessionId: string, usedLowerNames: Set<string>): string {
  // eslint-disable-next-line no-control-regex -- intentionally strips ASCII control characters from untrusted session IDs
  let clean = trimDotsAndWhitespace(sessionId.replace(/[\\/:*?"<>|\x00-\x1f\x7f]+/g, '_'));
  let wasReserved = false;
  if (!clean || clean === '.' || clean === '..' || WINDOWS_RESERVED_NAME_RE.test(clean)) {
    wasReserved = true;
    clean = `session_${clean || 'unnamed'}`;
  }
  const codePoints = [...clean];
  if (codePoints.length > 100) {
    clean = codePoints.slice(0, 100).join('');
  }
  const hash8 = sha256Hex(sessionId).slice(0, 8);
  let candidate = wasReserved || clean !== sessionId ? `${clean}-${hash8}` : clean;
  if (usedLowerNames.has(candidate.toLowerCase())) {
    candidate = `${clean}-${hash8}`;
    let counter = 2;
    while (usedLowerNames.has(candidate.toLowerCase())) {
      candidate = `${clean}-${hash8}-${counter}`;
      counter++;
    }
  }
  usedLowerNames.add(candidate.toLowerCase());
  return candidate;
}

export function traceFileExtensionForFormat(format: UsfTraceFormat): string {
  if (format === 'atif') return '.atif.json';
  if (format === 'sts') return '.sts.jsonl';
  return '.usf.json';
}

/** Write UTF-8 text atomically via a temporary sibling file so failed runs never corrupt outputs. */
export function writeTextFileAtomic(targetPath: string, content: string): void {
  const abs = resolve(targetPath);
  const dir = dirname(abs);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.obelisk-trace-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, abs);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve primary write/rename exception.
    }
    throw err;
  }
}
