// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useContext, useId, useState, type ReactNode } from 'react';
import { ChevronRight } from '../icons.tsx';
import { RunPathContext, SelectedKeyContext, useViewer, type InspectTarget } from './viewer-context.ts';

/**
 * The one disclosure grammar used for process, thinking, tool calls, runs,
 * summaries and system events: a quiet row that opens a hairline rail.
 */
export function Disclosure({
  label,
  icon,
  trail,
  defaultOpen = false,
  full = false,
  railClassName = 'rail',
  extra,
  children,
}: {
  label: ReactNode;
  icon?: ReactNode;
  trail?: ReactNode;
  defaultOpen?: boolean;
  full?: boolean;
  railClassName?: string;
  extra?: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const railId = useId();
  const button = (
    <button
      type="button"
      className={full ? 'row row-full' : 'row'}
      aria-expanded={open}
      aria-controls={railId}
      onClick={() => setOpen((v) => !v)}
    >
      {icon}
      <span className="row-label">{label}</span>
      {trail}
      <ChevronRight className="chev" />
    </button>
  );
  return (
    <div className="disclosure">
      {extra ? (
        <div className="row-line">
          {button}
          {extra}
        </div>
      ) : (
        button
      )}
      {open && (
        <div id={railId} className={railClassName}>
          {children}
        </div>
      )}
    </div>
  );
}

/** Inspector-only chip that shows a node of the trace in the side panel. */
export function InspectChip({ target, label, facts }: { target: InspectTarget; label: ReactNode; facts?: string }) {
  const { select } = useViewer();
  const selectedKey = useContext(SelectedKeyContext);
  const windows = useContext(RunPathContext);
  return (
    <button
      type="button"
      className="chip"
      aria-pressed={selectedKey === target.key}
      title={facts ? `${target.id}\n${facts}` : target.id}
      onClick={(event) => {
        event.stopPropagation();
        select(target);
        // The Inspector is behind an open run window, so make way for it.
        windows[0]?.close();
      }}
    >
      {label}
    </button>
  );
}
