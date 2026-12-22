// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import type { UsfSession } from '@obelisk/core/usf-interop';
import { contentText, type ResolvedEnvelope } from '../usf-adapter.ts';

function firstUserText(session: UsfSession): string {
  for (const turn of session.turns) {
    for (const item of turn.items) {
      if (item.type === 'user' && !item.state) {
        const text = contentText(item.content).trim();
        if (text) return text;
      }
    }
  }
  return '';
}

/** The session's title, else its first prompt, else its id. */
export function sessionTitle(session: UsfSession): string {
  const title = session.title?.trim();
  if (title) return title;
  const prompt = firstUserText(session).split('\n')[0];
  if (prompt) return prompt.length > 90 ? `${prompt.slice(0, 89)}…` : prompt;
  return session.id;
}

function firstTimestamp(session: UsfSession): string | undefined {
  for (const turn of session.turns) {
    for (const item of turn.items) {
      if (item.at) return item.at;
    }
  }
  return undefined;
}

export interface ProvenancePart {
  readonly kind: 'harness' | 'project' | 'branch' | 'date';
  readonly text: string;
}

/** One quiet provenance line: harness, project, branch, date. */
export function provenance(envelope: ResolvedEnvelope): ProvenancePart[] {
  const { session, workspace } = envelope;
  const at = firstTimestamp(session);
  const parts: (ProvenancePart | null)[] = [
    { kind: 'harness', text: session.harness.name },
    workspace?.project ? { kind: 'project', text: workspace.project } : null,
    workspace?.branch ? { kind: 'branch', text: workspace.branch } : null,
    at ? { kind: 'date', text: new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) } : null,
  ];
  return parts.filter((part): part is ProvenancePart => part !== null && part.text.length > 0);
}
