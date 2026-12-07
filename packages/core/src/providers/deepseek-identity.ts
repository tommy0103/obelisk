// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto'
import { isAbsolute, normalize } from 'node:path'

export type DeepseekAssistantMessageKind = 'reasoning' | 'text' | 'tool_use'

function normalizeObservedCwd(cwd: unknown): string | null {
  if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) return null
  return normalize(cwd)
}

/** Return the deterministic project discriminator used by every DeepSeek identity. */
export function deepseekProjectScope(cwd: unknown): string {
  const normalized = normalizeObservedCwd(cwd) ?? (typeof cwd === 'string' ? cwd : '')
  return createHash('sha256').update('deepseek-cwd-v1\0').update(normalized).digest('hex')
}

/**
 * Return the canonical Obelisk session/member id inside one DeepSeek-family
 * project scope. `source` names a sibling provider in the same DSH format
 * family (DS Bot passes `dsbot`); the default keeps DSH plugin ids unchanged.
 */
export function canonicalDeepseekTreeSessionId(nativeSessionId: string, scope: string, source = 'deepseek'): string {
  return `${source}:${encodeURIComponent(nativeSessionId)}:${scope}`
}

/** Return one assistant uuid from an already-canonical DeepSeek member id. */
export function canonicalDeepseekAssistantMessageUuid(
  memberId: string,
  turn: unknown,
  step: unknown,
  kind: DeepseekAssistantMessageKind,
): string {
  return `${memberId}:t${turn}:s${step}:${kind}`
}

/** Return the canonical Obelisk assistant uuid for one DeepSeek-family tree member. */
export function canonicalDeepseekMemberAssistantMessageUuid(
  memberNativeSessionId: string,
  scope: string,
  turn: unknown,
  step: unknown,
  kind: DeepseekAssistantMessageKind,
  source = 'deepseek',
): string {
  return canonicalDeepseekAssistantMessageUuid(
    canonicalDeepseekTreeSessionId(memberNativeSessionId, scope, source),
    turn,
    step,
    kind,
  )
}
