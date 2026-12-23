// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react';
import { BrandMark, ChevronDown, MoonIcon, OpenIcon, PanelIcon, SunIcon } from '../icons.tsx';
import type { LoadedTrace } from '../trace-source.ts';
import type { Theme } from '../theme.ts';
import { sessionTitle } from './session-info.ts';

export interface Selection {
  readonly traceKey: string;
  readonly index: number;
}

const FORMAT_NAMES = { usf: 'USF', atif: 'ATIF', sts: 'HF STS' } as const;

/** The session title is the menu: switch sessions or open another trace. */
function SessionMenu({
  traces,
  selection,
  onSelect,
  onOpen,
}: {
  traces: readonly LoadedTrace[];
  selection: Selection;
  onSelect: (selection: Selection) => void;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const current = traces.find((t) => t.key === selection.traceKey)?.envelopes[selection.index];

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
  return (
    <div className="picker" ref={wrap}>
      <button
        type="button"
        className="btn picker-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={label}
      >
        <span>{label}</span>
        <ChevronDown className="chev-down" />
      </button>
      {open && (
        <div className="menu" role="menu" aria-label="Sessions">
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
                    role="menuitemradio"
                    aria-checked={selected}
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
          <div className="menu-group">
            <button
              type="button"
              role="menuitem"
              className="menu-action"
              onClick={() => {
                setOpen(false);
                onOpen();
              }}
            >
              <OpenIcon />
              <span>Open trace file</span>
              <kbd>.usf .atif .sts</kbd>
            </button>
          </div>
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
  sideOpen,
  onSideOpen,
  theme,
  onToggleTheme,
}: {
  traces: readonly LoadedTrace[];
  selection: Selection | null;
  onSelect: (selection: Selection) => void;
  onOpen: () => void;
  sideOpen: boolean;
  onSideOpen: (open: boolean) => void;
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
        <span className="bar-slash" aria-hidden="true">/</span>
        {selection ? (
          <SessionMenu traces={traces} selection={selection} onSelect={onSelect} onOpen={onOpen} />
        ) : (
          <button type="button" className="btn" onClick={onOpen}>
            <OpenIcon />
            <span>Open trace file</span>
          </button>
        )}
      </div>
      <div className="bar-group">
        <button
          type="button"
          className="btn btn-icon"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Light theme' : 'Dark theme'}
          title={theme === 'dark' ? 'Light theme' : 'Dark theme'}
        >
          {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
        </button>
        {/* Beside the conversation the overview is always there; only a narrow window has to call it up. */}
        <button
          type="button"
          className="btn btn-icon btn-toggle only-stacked"
          aria-pressed={sideOpen}
          aria-label="Overview"
          title="Overview"
          onClick={() => onSideOpen(!sideOpen)}
        >
          <PanelIcon />
        </button>
      </div>
    </header>
  );
}
