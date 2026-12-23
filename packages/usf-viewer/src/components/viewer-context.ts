// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createContext, useContext } from 'react';
import type { UsfItem, UsfTurn } from '@obelisk/core/usf-interop';
import type { ViewMode } from '../usf-adapter.ts';

/** A node of the trace the Inspector can show in full. */
export interface InspectTarget {
  readonly key: string;
  /** What the node is, e.g. "Turn 2", "Bash", "Subagent". */
  readonly kind: string;
  readonly id: string;
  readonly payload: unknown;
}

const ITEM_KINDS: Record<UsfItem['type'], string> = {
  user: 'User message',
  assistant: 'Assistant message',
  system: 'System event',
  summary: 'Summary',
  run: 'Run',
  tool_result: 'Tool output',
};

export function itemTarget(item: UsfItem, turnIndex: number): InspectTarget {
  return { key: `item:${turnIndex}:${item.id}`, kind: ITEM_KINDS[item.type], id: item.id, payload: item };
}

/**
 * The part of an item's id that tells it from its neighbours. Most harness ids
 * repeat the session's id and can run to 180 characters.
 */
export function itemLabel(id: string, sessionId: string): string {
  const own = sessionId && id.startsWith(`${sessionId}:`) ? id.slice(sessionId.length + 1) : id;
  if (own.length <= 12) return own;
  // `3-tools` says no more than its number: the row itself shows it is a tool call.
  const parts = own.split(':').map((part) => (/^[0-9a-f-]{20,}$/i.test(part) ? part.slice(0, 8) : part.replace(/^(\d+)-[a-z]+$/, '$1')));
  const telling = parts.filter((part) => /\d/.test(part));
  const label = (telling.length ? telling : parts).slice(-2).join(':');
  return label.length <= 20 ? label : `${label.slice(0, 8)}…${label.slice(-8)}`;
}

/** The open run windows around a component, outermost first; empty in the page's own thread. */
export const RunPathContext = createContext<readonly { readonly name: string; readonly close: () => void }[]>([]);

/** What every message reads, so it holds only what rarely changes. */
interface ViewerState {
  readonly mode: ViewMode;
  readonly sessionId: string;
  readonly select: (target: InspectTarget) => void;
}

export const ViewerContext = createContext<ViewerState>({
  mode: 'reader',
  sessionId: '',
  select: () => {},
});

/** The shown session's turns. They change with the profile, and only the turn headings need them. */
export const TurnsContext = createContext<readonly UsfTurn[]>([]);

/** The node open in the Inspector, for the chips. */
export const SelectedKeyContext = createContext<string | null>(null);

export function useViewer(): ViewerState {
  return useContext(ViewerContext);
}
