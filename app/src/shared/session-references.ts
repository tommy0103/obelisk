// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

const MAX_SESSION_REF_LENGTH = 512;
export const MAX_SESSION_REF_CANDIDATES = 500;

export function normalizeSessionReferenceCandidate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SESSION_REF_LENGTH || /[\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeSessionReferenceIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const normalized = normalizeSessionReferenceCandidate(raw);
    if (!normalized) continue;
    seen.add(normalized);
    if (seen.size >= MAX_SESSION_REF_CANDIDATES) break;
  }
  return [...seen];
}
