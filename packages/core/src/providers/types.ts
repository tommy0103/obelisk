// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Core provider contract (see docs/adr/0001).
//
// The indexing layer splits along two orthogonal axes:
//   - Provider axis: pure per-source adapters (claude, codex, later opencode,
//     pi, …) that discover their own work and parse it into records. A source is
//     NOT assumed to be a single JSONL file — an adapter may read a SQLite store,
//     a directory tree, etc. So discovery, change-detection, and resume cursoring
//     are all adapter-owned and format-specific.
//   - Consumer axis: shared, provider-agnostic modules consume the canonical
//     transcript for persistence and session-detail presentation.
//
// This file defines only the shapes crossing that seam. Many fields mirror the
// SQLite schema, but the database is a serialization adapter rather than the
// source of transcript semantics. Types only — no runtime code — so consumers
// must import with `import type`.

// Opaque per-unit resume/watermark token. The orchestration stores it verbatim
// (in index_state) and hands it back on the next run; ONLY the adapter that
// produced it interprets it. A JSONL adapter might encode `"${mtime}:${lines}"`;
// a SQLite-backed adapter might encode a rowid or timestamp high-water mark.
export type Cursor = string | null;

// One unit of work an adapter has discovered. It is not necessarily a file: for
// a file-based source `key` is the path; for a DB-backed source it might be
// `"${dbPath}#${internalId}"`. `meta` carries adapter-private data (e.g. the
// resolved file path or source handle) that the orchestration passes back to
// parse() untouched.
export interface IndexUnit {
  /** Stable identity used as the index_state cursor key. */
  key: string;
  /** Session id this unit indexes into; empty for recordless source-control units. */
  sessionId: string;
  /** Project slug (dash-encoded path), when the source exposes one. */
  project?: string;
  /** Set for subagent transcripts, whose messages carry an agent id. */
  isSubagent?: boolean;
  agentId?: string;
  /** Parse-time notification when a child transcript restarts from the beginning despite a saved cursor. */
  onFullRead?: () => void;
  /** Optional aggregate mtime (ms) written to index_state.mtime when descendants are newer than the root file. */
  indexMtime?: number;
  /** Adapter-private payload, opaque to the orchestration. */
  meta?: unknown;
  /** Previously indexed sessions atomically retracted by persist before this unit is written. */
  retractSessionIds?: readonly string[];
  /** The retracted sessions are proven aliases of this unit's session. Move their
   * durable memory links to the surviving identity in the same transaction. */
  redirectRetractedSessionMemories?: {
    newMessagePrefix: string;
    oldMessagePrefixes: ReadonlyMap<string, string>;
  };
  /** Preserve this session's cached canonical history across force cleanup,
   * then upsert this unit's readable records. Unlike retainSession, this does
   * not withhold projection; unavailable historical sources remain evidence. */
  preserveSessionHistory?: boolean;
  /** Threads of this session, itself or its subagents, whose earlier history the source has
   * lost. The unit gives only what comes after that; the rest must be kept as indexed. */
  lostHistoryOf?: readonly string[];
  /** Cursor prerequisites checked inside this unit's destination transaction.
   * Used when source observation/pending work must be durable before replacement.
   * A prerequisite is observed state, not proof that its dependent units finished. */
  requiresCursors?: readonly { key: string; cursor: string }[];
  /** Provider-scoped publication set. Every planned unit with this key commits
   * together; the adapter must withhold the set if discovery cannot supply it. */
  atomicGroup?: string;
}

/** Read-only source provenance exposed to one provider during discovery. */
export interface IndexedSession {
  sessionId: string;
  jsonlPath: string;
  /** Canonical subagent identities previously owned by this session. */
  memberSessionIds?: readonly string[];
  /** Subset with a parent tool link but no stored messages, duration or tokens. */
  linkOnlyMemberSessionIds?: ReadonlySet<string>;
}

/** One source location that prevented a provider from certifying its inventory. */
export interface InventoryIssue {
  readonly path: string;
  readonly error: string;
}

/** Context the orchestration provides to discovery. */
export interface DiscoverContext {
  /** A user-requested full rebuild, distinct from marker-migration replay. */
  force?: boolean;
  /** Requested source read mode for planning family-safe replays. */
  readMode?: 'normal' | 'strict';
  /** Require a complete projection: an unstable unit must fail, not return a no-op. */
  snapshotRequired?: boolean;
  /** Look up the cursor persisted for a unit key on a previous run. */
  lastCursor(key: string): Cursor;
  /** When set (daemon changed-path mode), restrict discovery to these paths. */
  changedPaths?: string[];
  /** Sessions already indexed for this provider, keyed by their canonical source path. */
  indexedSessions?(): readonly IndexedSession[];
  /** Historical checkpoint for identity/membership evidence, even during replay.
   * Unlike lastCursor, this must never be used to skip or resume projection. */
  previousCursor?(key: string): Cursor;
  /** Set by a caller that replays whole sessions and can add a unit with `lostHistoryOf` to
   * the turns the index has. Without it, such a thread can only go on from its cursor. */
  joinsLostHistory?: boolean;
  /** Keep this indexed canonical session unchanged when it cannot be rebuilt. */
  retainSession?(sessionId: string): void;
  /** Report that the source inventory could not be enumerated completely. */
  reportIncompleteInventory?(issue?: InventoryIssue): void;
  /**
   * Report an artifact whose identity is known but whose content this adapter
   * version cannot project (for example a session file carrying a format
   * version newer than the adapter supports).
   *
   * This records diagnostics without withholding unrelated publication. The
   * adapter must also retainSession for affected indexed trees and withhold
   * their projection/retraction; a diagnostic alone never protects old rows.
   */
  reportSkippedArtifact?(issue?: InventoryIssue): void;
}

/** Canonical language emitted by every provider adapter. Persist serializes it;
 * session-detail assembly consumes it directly. Most record kinds map to one
 * schema table; update/retraction records encode canonical state transitions. */
export type TranscriptRecord =
  | SessionRecord
  | MessageRecord
  | ToolCallRecord
  | ToolResultRecord
  | SummaryRecord
  | SubagentRecord
  | WorkflowRecord
  | WorkflowAgentRecord
  | MessageTurnDurationRecord
  | DeleteSessionRecord;

export type MessageVisibility = 'visible' | 'inactive' | 'hidden';

/**
 * What a message the harness wrote is. The values are the kinds of a USF
 * harness step (docs/usf-spec.md, 3.3).
 */
export type HarnessKind =
  | 'compaction' | 'recap' | 'interruption' | 'command' | 'reminder' | 'skill'
  | 'attachment' | 'task' | 'error' | 'result' | 'notification' | 'other';

export interface MessageRecord {
  kind: 'message';
  uuid: string;
  session_id: string;
  type: string;
  parent_uuid: string | null;
  timestamp: string | null;
  role: string | null;
  text: string | null;
  content_type: string | null;
  /** Excluded from default retrieval and title derivation. Says nothing more than that. */
  is_meta: 0 | 1;
  /**
   * Set when the harness wrote this message, whatever its role and whether or
   * not it is `is_meta`: a provider may keep harness-written text retrievable.
   * Null or absent: the provider does not say. Rows stored before the field
   * existed are null as well, until their session is parsed again.
   */
  harness_kind?: HarnessKind | null;
  /**
   * Provider-attested evidence state. `inactive` requires an explicit source
   * supersession signal; assemblers never infer it from text or tree shape.
   */
  visibility: MessageVisibility;
  model: string | null;
  is_sidechain: 0 | 1;
  agent_id: string | null;
  /** Provider-normalized total input, including provider-reported cached input. */
  input_tokens: number | null;
  /** Optional subset of `input_tokens` served from prompt cache (`0 <= cached_tokens <= input_tokens`). */
  cached_tokens?: number | null;
  /** Provider-normalized total generated output, including reasoning/thinking tokens. */
  output_tokens: number | null;
  /** Optional subset of `output_tokens` spent on reasoning/thinking (`0 <= reasoning_tokens <= output_tokens`). */
  reasoning_tokens?: number | null;
  cwd: string | null;
  skill: string | null;
  source: string;
  /** Optional provider API generation/call id grouping split message records from one model call. */
  call_id?: string | null;
}

export interface ToolCallRecord {
  kind: 'tool_call';
  id: string;
  message_uuid: string;
  session_id: string;
  name: string;
  presentation: 'default' | 'skill';
  input_json: string;
  file_path: string | null;
}

export interface ToolResultRecord {
  kind: 'tool_result';
  tool_use_id: string;
  message_uuid: string;
  session_id: string;
  content: string;
  file_path: string | null;
  is_error: 0 | 1;
  /** Time the result event appeared when it differs from the carrier message's timestamp. */
  timestamp?: string | null;
}

export interface SummaryRecord {
  kind: 'summary';
  id: string;
  session_id: string;
  /** Owning subagent for non-causal checkpoints emitted inside a child execution; omitted or null for the main session. */
  agent_id?: string | null;
  timestamp: string | null;
  source: string;
  content: string;
  /** Provider-attested evidence state. Aggregate accounting may include non-visible usage. */
  visibility?: MessageVisibility;
  /** Provider-normalized total input, including provider-reported cached input. */
  input_tokens?: number | null;
  /** Optional subset of `input_tokens` served from prompt cache (`0 <= cached_tokens <= input_tokens`). */
  cached_tokens?: number | null;
  /** Provider-normalized total generated output, including reasoning/thinking tokens. */
  output_tokens?: number | null;
  /** Optional subset of `output_tokens` spent on reasoning/thinking (`0 <= reasoning_tokens <= output_tokens`). */
  reasoning_tokens?: number | null;
}

// One codex subagent. Like workflow_agent, a row can be contributed by more than
// one point in the parse (the spawn event vs the agent's own thread), so non-key
// fields are optional and persist merges them column-wise with COALESCE.
export interface SubagentRecord {
  kind: 'subagent';
  agent_id: string;
  session_id: string;
  parent_tool_use_id?: string | null;
  /** Immediate parent subagent canonical id for nested depth >= 2 runs under root `session_id`. */
  parent_agent_id?: string | null;
  agent_type?: string | null;
  description?: string | null;
  duration_ms?: number | null;
  total_tokens?: number | null;
}

// A workflow run. `agent_count` is optional presentation metadata; persist still
// computes the authoritative aggregate because agents may arrive on other runs.
export interface WorkflowRecord {
  kind: 'workflow';
  run_id: string;
  session_id: string;
  parent_tool_use_id?: string | null;
  task_id: string | null;
  script: string | null;
  result_json: string | null;
  timestamp: string | null;
  agent_count: number;
  duration_ms: number | null;
  total_tokens: number | null;
  status: string | null;
  workflow_name: string | null;
}

// One workflow agent. A single row is contributed by TWO independent units, in
// any order: the subagent .meta.json unit fills agent_type/description; the
// workflow run json unit fills phase/label/model/state/duration_ms/tokens/
// tool_calls. So every optional field a unit does not know is omitted, and
// persist merges column-wise (ON CONFLICT(agent_id) DO UPDATE SET
// col=COALESCE(excluded.col, col)). All contributors MUST use the same unified
// agent_id key so the merge lands on the same row.
export interface WorkflowAgentRecord {
  kind: 'workflow_agent';
  agent_id: string;
  run_id: string;
  session_id: string;
  agent_type?: string | null;
  description?: string | null;
  phase?: string | null;
  label?: string | null;
  model?: string | null;
  state?: string | null;
  duration_ms?: number | null;
  tokens?: number | null;
  tool_calls?: number | null;
}

// Update op (not a table): sets messages.turn_duration_ms for a message that was
// (or will be) inserted by a separate line, possibly on a different run. Persist
// applies it as a targeted UPDATE, so it never clobbers other message columns.
export interface MessageTurnDurationRecord {
  kind: 'message-turn-duration';
  uuid: string;
  turn_duration_ms: number | null;
}

// Retraction op (not a table). An adapter emits this when removal is discovered
// during parsing, e.g. a Codex guardian thread. Discovery-known retractions use
// IndexUnit.retractSessionIds instead. Persist cascades either form.
export interface DeleteSessionRecord {
  kind: 'delete-session';
  sessionId: string;
}

// Session-level aggregate. Emitted once, after the unit's records are produced,
// because started_at/ended_at/message_count are computed across the stream.
// title/ended_at may be enriched by the adapter from source-specific auxiliary
// files (claude history.jsonl, codex session_index.jsonl); persist upserts with
// fill-if-null (COALESCE) so those never clobber a value already present.
// project_path is NOT set here — the orchestration derives it from persisted
// message cwds when a session is first created or still unresolved
// (refreshSessionProjectPaths). Resolved paths remain stable during ordinary
// incremental indexing; explicit force/repair passes may recompute them.
//
// countMode tells persist how to treat message_count, because providers differ:
// a line-incremental adapter (claude) yields only new messages ('delta', persist
// accumulates onto the existing row); a full-reparse adapter (codex) yields every
// message each run ('total', persist replaces). A 'delta' parse from an empty
// cursor is equivalent to 'total'. The count describes the standard visible
// transcript surface; records behind inactive/hidden visibility do not contribute.
export interface SessionRecord {
  kind: 'session';
  id: string;
  title: string | null;
  project: string | null;
  started_at: string | null;
  ended_at: string | null;
  git_branch: string | null;
  version: string | null;
  message_count: number;
  countMode: 'total' | 'delta';
  jsonl_path: string;
  source: string;
  /**
   * `agent` when the source attests that a sub-agent created this session and
   * it is emitted as a session of its own. Its user messages are then tasks
   * from the agent that started it, not a person's submissions. Null or absent:
   * the source does not say.
   */
  started_by?: 'agent' | null;
}

// A transcript source. Pure: it never touches the Obelisk database. It owns its
// own discovery, change-detection, and resume cursoring, because those are
// format-specific (file mtime, DB watermark, …). `parse` is a generator that
// yields records for one unit and RETURNS the new cursor to persist.
export interface Provider {
  /** Stable source tag stored on rows, e.g. 'claude' | 'codex'. */
  readonly name: string;
  /** Discover units needing (re)indexing, using stored cursors to detect change. */
  discover(ctx: DiscoverContext): IndexUnit[];
  /** Yield records for one unit resuming from `cursor`; return the new cursor. */
  parse(unit: IndexUnit, cursor: Cursor): Generator<TranscriptRecord, Cursor>;
}

/** Serializable source metadata consumed by settings and renderer surfaces. */
export interface ProviderDescriptor {
  readonly id: string;
  readonly name: string;
  readonly vendor: string;
  readonly defaultRoot: string;
  readonly color: string;
  /** The automatic root is ambiguous; callers must preserve omission until the user chooses one. */
  readonly requiresExplicitRoot?: boolean;
  /** User-facing explanation for an unavailable automatic root. */
  readonly rootResolutionReason?: string;
}

export interface RawLookup {
  readonly source: string;
  readonly messageUuid: string;
  readonly session: Record<string, unknown> | null;
  readonly agentId: string | null;
  /** Cursor committed for this session's source unit, when available. */
  readonly cursor?: Cursor;
  /** Cursor for a separate source unit contributing records to the session. */
  readonly cursorForPath?: (path: string) => Cursor;
  readonly subagent?: Record<string, unknown> | null;
  readonly workflowAgent?: Record<string, unknown> | null;
}

export interface RawRecord {
  readonly text: string;
  readonly totalLength?: number;
  readonly offset?: number;
  readonly limit?: number;
  readonly hasMore?: boolean;
  /** Provider-projected full message body for renderer expansion. */
  readonly messageText?: string | null;
}

import type { WatchTarget } from '../../../adaptive-watcher/src/types.ts';

export type { WatchTarget };

/** Complete adapter interface used by every indexing and presentation caller. */
export interface ProviderAdapter extends Provider {
  readonly descriptor: ProviderDescriptor;
  /** True when the provider is explicitly retired via settings.retiredProviders. */
  readonly retired?: boolean;
  /** Configured watch paths captured before retirement suppresses watchTargets(). */
  readonly retiredWatchPaths?: readonly string[];
  /** Optional index semantics marker; absence forces one provider-owned replay. */
  readonly indexVersionMarker?: string;
  /**
   * Recover the IndexUnit key for a persisted session when it differs from the
   * canonical source path. File-backed providers normally omit this.
   */
  sessionUnitKey?(session: IndexedSession): string;
  /**
   * Expand a provider-owned virtual unit key into real files for bounded
   * startup/reconcile hot polling. Return [] for keys this adapter does not own.
   * Called in the indexing worker; no source reads belong in the main process.
   * Files may be absent temporarily (for example, a checkpointed WAL).
   */
  watchHints?(unitKey: string, cursor?: Cursor): readonly string[];
  /**
   * Inspect a standalone file or directory outside configured roots and return
   * self-contained `IndexUnit`s ready for `parse(unit, null)` when it matches
   * this provider's wire format, or `null` when the target is not recognized.
   */
  discoverStandalone?(targetPath: string): IndexUnit[] | null;
  watchTargets(configuredRoot: string): WatchTarget[];
  raw(input: RawLookup): RawRecord | null;
}
