// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createContext, useContext } from 'react';
import type { UsfTurn } from '@obelisk/core/usf-interop';
import type { ViewMode } from '../usf-adapter.ts';

/** A node of the trace the Inspector can show in full. */
export interface InspectTarget {
  readonly key: string;
  readonly title: string;
  readonly facts: readonly (readonly [string, string])[];
  readonly payload: unknown;
}

interface ViewerState {
  readonly mode: ViewMode;
  readonly turns: readonly UsfTurn[];
  readonly selectedKey: string | null;
  readonly select: (target: InspectTarget) => void;
}

export const ViewerContext = createContext<ViewerState>({
  mode: 'reader',
  turns: [],
  selectedKey: null,
  select: () => {},
});

export function useViewer(): ViewerState {
  return useContext(ViewerContext);
}
