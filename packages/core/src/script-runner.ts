// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Shared leaf contract between `quickjs-runner`, `query-worker`, and `query-pool`
// so none of them form a circular ESM import graph.

export const MAX_QUERY_RESPONSE_BYTES = 16 * 1024 * 1024;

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
