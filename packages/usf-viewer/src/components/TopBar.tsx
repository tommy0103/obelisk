// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react';
import { BrandMark, ChevronDown, MoonIcon, OpenIcon, SunIcon } from '../icons.tsx';
import type { LoadedTrace } from '../trace-source.ts';
import type { ViewMode } from '../usf-adapter.ts';
import type { Theme } from '../theme.ts';
import { sessionTitle } from './session-info.ts';

export interface Selection {
  readonly traceKey: string;
  readonly index: number;
}

const FORMAT_NAMES = { usf: 'USF', atif: 'ATIF', sts: 'HF STS' } as const;

function SessionPicker({
  traces,
  selection,
  onSelect,
}: {
  traces: readonly LoadedTrace[];
  selection: Selection;
  onSelect: (selection: Selection) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const current = traces.find((t) => t.key === selection.traceKey)?.envelopes[selection.index];
  const total = traces.reduce((n, t) => n + t.envelopes.length, 0);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (wrap.current && !wrap.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const label = current ? sessionTitle(current.session) : 'No session';
  if (total <= 1) {
    return <span className="bar-title" title={label}>{label}</span>;
  }

  return (
    <div className="picker" ref={wrap}>
      <button
        type="button"
        className="btn picker-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={label}
      >
        <span>{label}</span>
        <ChevronDown className="chev-down" />
      </button>
      {open && (
        <div className="menu" role="listbox" aria-label="Sessions">
          {traces.map((trace) => (
            <div key={trace.key} className="menu-group">
              <div className="menu-label">
                <span className="menu-label-text">{trace.filename}</span>
                {trace.origin === 'sample' && <span className="menu-tag">Sample</span>}
              </div>
              {trace.envelopes.map((env, index) => {
                const selected = trace.key === selection.traceKey && index === selection.index;
                const turns = env.session.turns.length;
                return (
                  <button
                    key={`${env.session.id}:${index}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="menu-item"
                    onClick={() => {
                      onSelect({ traceKey: trace.key, index });
                      setOpen(false);
                    }}
                  >
                    <span className="menu-item-title">{sessionTitle(env.session)}</span>
                    {selected ? <span className="menu-item-dot" aria-hidden="true" /> : <span />}
                    <span className="menu-item-meta">
                      <span>{env.session.harness.name}</span>
                      <span>{FORMAT_NAMES[trace.format]}</span>
                      <span>{turns === 1 ? '1 turn' : `${turns} turns`}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function TopBar({
  traces,
  selection,
  onSelect,
  onOpen,
  mode,
  onMode,
  theme,
  onToggleTheme,
}: {
  traces: readonly LoadedTrace[];
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
  onOpen: () => void;
  mode: ViewMode;
  onMode: (mode: ViewMode) => void;
  theme: Theme;
  onToggleTheme: () => void;
}) {
  return (
    <header className="bar">
      <div className="bar-group bar-start">
        <span className="brand">
          <BrandMark />
          <span>Obelisk</span>
        </span>
        {selection && (
          <>
            <span className="bar-slash" aria-hidden="true">/</span>
            <SessionPicker traces={traces} selection={selection} onSelect={onSelect} />
          </>
        )}
      </div>
      <div className="bar-group">
        <button type="button" className="btn" onClick={onOpen} title="Open a .usf.json, .usf.jsonl, .atif.json or .sts.jsonl file">
          <OpenIcon />
          <span className="hide-narrow">Open</span>
        </button>
        <button
          type="button"
          className="btn btn-icon"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
        >
          {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
        </button>
        <div className="seg" role="group" aria-label="View mode">
          <button type="button" aria-pressed={mode === 'reader'} onClick={() => onMode('reader')}>
            Reader
          </button>
          <button type="button" aria-pressed={mode === 'inspector'} onClick={() => onMode('inspector')}>
            Inspector
          </button>
        </div>
      </div>
    </header>
  );
}
