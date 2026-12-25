// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import type { UsfSession, UsfWorkspace } from '@obelisk/core/usf-interop';
import { spokenText } from '../spoken-text.ts';
import { contentText, type ResolvedEnvelope } from '../usf-adapter.ts';

function firstUserText(session: UsfSession): string {
  for (const turn of session.turns) {
    for (const item of turn.items) {
      if (item.type === 'user' && !item.state) {
        const text = spokenText(contentText(item.content)).trim();
        if (text) return text;
      }
    }
  }
  return '';
}

export const FORMAT_NAMES = { usf: 'USF', atif: 'ATIF', sts: 'HF STS' } as const;

/** The session's title, else its first prompt, else its id. */
export function sessionTitle(session: UsfSession): string {
  // Some harnesses record the whole first prompt as the title.
  const line = (session.title?.trim() || firstUserText(session)).split('\n')[0];
  const chars = [...line];
  if (chars.length > 80) return `${chars.slice(0, 79).join('').trimEnd()}…`;
  return line || session.id;
}

/**
 * The project's folder name. Several harnesses name a project after its path
 * with dashes for slashes, which cannot be undone; the working directory
 * settles it when it is the same path, otherwise the home folder is left out.
 */
function projectName(workspace: UsfWorkspace | undefined): string | undefined {
  const project = workspace?.project;
  if (!project?.startsWith('-')) return project;
  const cwd = workspace?.cwd?.replace(/\/+$/, '');
  if (cwd && cwd.replace(/[^a-zA-Z0-9]/g, '-') === project) return cwd.slice(cwd.lastIndexOf('/') + 1);
  return project.replace(/^-(?:Users|home)-[^-]+-/, '').replace(/^-/, '');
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
  /** What the text stands for in full. */
  readonly title?: string;
}

/** One quiet provenance line: harness, project, branch, date. The machine and the full path are a hover away. */
export function provenance(envelope: ResolvedEnvelope): ProvenancePart[] {
  const { session, origin, workspace } = envelope;
  const { name, version } = session.harness;
  const machine = origin && (origin.machine_name || origin.machine_id);
  const project = projectName(workspace) || workspace?.cwd?.split(/[\\/]+/).filter(Boolean).at(-1);
  const at = firstTimestamp(session);
  const parts: (ProvenancePart | null)[] = [
    { kind: 'harness', text: name, title: [name, version, machine && `on ${machine}`].filter(Boolean).join(' ') },
    project ? { kind: 'project', text: project, title: workspace?.cwd ?? project } : null,
    // A detached checkout is on no branch.
    workspace?.branch && workspace.branch !== 'HEAD' ? { kind: 'branch', text: workspace.branch, title: 'Branch' } : null,
    at ? { kind: 'date', text: new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) } : null,
  ];
  return parts.filter((part): part is ProvenancePart => part !== null && part.text.length > 0);
}
