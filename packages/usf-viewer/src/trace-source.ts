// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Turning trace text from a file, a drop, the built-in samples or a CLI
// preload into resolved USF envelopes. Everything here treats its input as
// untrusted: it goes through the same `parseTraceText` validation either way.

import { parseTraceText, type UsfTraceFormat } from '@obelisk/core/usf-interop';
import { isResolvedEnvelope, type ResolvedEnvelope } from './usf-adapter.ts';

export type TraceOrigin = 'sample' | 'file' | 'preload';

export interface LoadedTrace {
  readonly key: string;
  readonly filename: string;
  readonly format: UsfTraceFormat;
  readonly origin: TraceOrigin;
  readonly envelopes: readonly ResolvedEnvelope[];
  readonly warnings: readonly string[];
}

let sequence = 0;

export function loadTraceText(text: string, filename: string, origin: TraceOrigin): LoadedTrace {
  if (!text.trim()) throw new Error(`${filename} is empty`);
  const parsed = parseTraceText(text, { filenameHint: filename });
  const envelopes = parsed.envelopes.filter(isResolvedEnvelope);
  if (envelopes.length === 0) throw new Error(`${filename} contains no sessions`);
  sequence += 1;
  return {
    key: `${origin}-${sequence}`,
    filename,
    format: parsed.report.format,
    origin,
    envelopes,
    warnings: parsed.report.warnings,
  };
}

/** Payload `obelisk trace view` puts next to the static viewer (packages/cli/src/trace-view.ts). */
interface PreloadPayload {
  readonly filename?: unknown;
  /** What the envelopes were read from. */
  readonly format?: unknown;
  readonly envelopes?: unknown;
}

const PRELOAD_URL = './trace-preload.json';

/**
 * Loads the trace the CLI placed next to the viewer, if any. The envelopes are
 * re-serialized and parsed as USF JSONL, so a preload is validated exactly like
 * a file the reader opened.
 */
export async function fetchPreload(): Promise<LoadedTrace | null> {
  let response: Response;
  try {
    response = await fetch(PRELOAD_URL, { cache: 'no-store' });
  } catch {
    // Opened from file:// or a host without a preload: the samples stand in.
    return null;
  }
  // Hosts that answer unknown paths with index.html (SPA fallback, Vite dev)
  // have no preload either.
  if (!response.ok || !/\bjson\b/i.test(response.headers.get('content-type') ?? '')) return null;
  const payload = (await response.json()) as PreloadPayload;
  if (!Array.isArray(payload.envelopes) || payload.envelopes.length === 0) return null;
  const filename = typeof payload.filename === 'string' && payload.filename ? payload.filename : 'trace.usf.jsonl';
  const text = payload.envelopes.map((env) => JSON.stringify(env)).join('\n');
  const loaded = loadTraceText(text, filename, 'preload');
  return payload.format === 'atif' || payload.format === 'sts' ? { ...loaded, format: payload.format } : loaded;
}
