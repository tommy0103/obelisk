// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Shared leaf contract between `quickjs-runner`, `query-worker`, and `query-pool`
// so none of them form a circular ESM import graph.

export const MAX_QUERY_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_QUERY_STEP_TIMEOUT_MS = 30_000;
export const DEFAULT_QUERY_TOTAL_TIMEOUT_SEC = 120;

export function normalizeQueryTimeouts(params: {
  readonly stepTimeoutMs?: number | undefined;
  readonly totalTimeoutMs?: number | undefined;
  readonly minTimeoutMs: number;
}): { readonly stepTimeoutMs: number; readonly totalTimeoutMs: number } {
  const rawTotalMs =
    typeof params.totalTimeoutMs === 'number'
    && Number.isFinite(params.totalTimeoutMs)
    && params.totalTimeoutMs > 0
      ? params.totalTimeoutMs
      : DEFAULT_QUERY_TOTAL_TIMEOUT_SEC * 1000;
  const rawStepMs =
    typeof params.stepTimeoutMs === 'number'
    && Number.isFinite(params.stepTimeoutMs)
    && params.stepTimeoutMs > 0
      ? params.stepTimeoutMs
      : DEFAULT_QUERY_STEP_TIMEOUT_MS;
  const totalTimeoutMs = Math.max(params.minTimeoutMs, rawTotalMs);
  const stepTimeoutMs = Math.min(Math.max(params.minTimeoutMs, rawStepMs), totalTimeoutMs);
  return { stepTimeoutMs, totalTimeoutMs };
}

export function formatQueryTimeoutDuration(ms: number): string {
  const roundedMs = Math.max(1, Math.round(ms));
  if (roundedMs >= 1000 && roundedMs % 1000 === 0) {
    return `${roundedMs / 1000}s`;
  }
  return `${roundedMs}ms`;
}

export interface ScriptRunner {
  readonly kind: 'quickjs-wasm';
  warmup(): Promise<void>;
  runScriptJson(params: {
    readonly api: Record<string, unknown>;
    readonly script: string;
    readonly stepTimeoutMs: number;
    readonly totalTimeoutMs: number;
    readonly onScriptStart?: () => void;
  }): Promise<string>;
  runScript(params: {
    readonly api: Record<string, unknown>;
    readonly script: string;
    readonly stepTimeoutMs: number;
    readonly totalTimeoutMs: number;
    readonly onScriptStart?: () => void;
  }): Promise<unknown>;
}
