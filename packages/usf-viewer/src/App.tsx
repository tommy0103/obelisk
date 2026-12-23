// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type WheelEvent } from 'react';
import type { UsfProfile, UsfTurn } from '@obelisk/core/usf-interop';
import { DocHead } from './components/DocHead.tsx';
import { InspectorPanel } from './components/Inspector.tsx';
import { StartPage, TraceExtensions } from './components/StartPage.tsx';
import { ThreadView } from './components/ThreadView.tsx';
import { TopBar, type Selection } from './components/TopBar.tsx';
import { itemTarget, type InspectTarget } from './components/viewer-context.ts';
import { CloseIcon } from './icons.tsx';
import { SAMPLE_TRACES } from './samples.ts';
import { useTheme } from './theme.ts';
import { fetchPreload, loadTraceText, type LoadedTrace } from './trace-source.ts';
import { pickCandidates, type ItemRef } from './composition.ts';
import { projectEnvelope, type ViewMode } from './usf-adapter.ts';

const ACCEPT = '.json,.jsonl,application/json,application/x-ndjson,text/plain';

function loadSamples(): LoadedTrace[] {
  return SAMPLE_TRACES.map((sample) => loadTraceText(sample.text, sample.filename, 'sample'));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The overview lies over the page, so where it has nothing to scroll itself the wheel moves the page. */
function scrollPage(event: WheelEvent<HTMLElement>) {
  const { currentTarget: pane, target, deltaY, deltaMode, ctrlKey } = event;
  if (ctrlKey) return; // a pinch, which zooms
  if (pane.scrollHeight > pane.clientHeight) return;
  if (target instanceof Element && target.closest('.code')) return;
  if (window.matchMedia('(max-width: 980px)').matches) return;
  const viewport = document.querySelector('.viewport');
  if (!viewport) return;
  const step = deltaMode === 1 ? deltaY * 20 : deltaMode === 2 ? deltaY * viewport.clientHeight : deltaY;
  viewport.scrollBy({ top: step });
}

/** Where an item is on the page, or the nearest shown item of its turn: reading leaves some out. */
function shownElement(turns: readonly UsfTurn[], ref: ItemRef): HTMLElement | null {
  for (const id of pickCandidates(turns, ref)) {
    const el = document.querySelector<HTMLElement>(`[data-usf-items~="${CSS.escape(id)}"]`);
    if (el) return el;
  }
  return null;
}

interface Toast {
  readonly title: string;
  readonly detail: string;
}

export function App() {
  const [traces, setTraces] = useState<LoadedTrace[]>([]);
  const [samples] = useState(loadSamples);
  // Until it is known whether a trace came with the page, neither it nor the start page shows.
  const [ready, setReady] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [mode, setMode] = useState<ViewMode>('reader');
  const [sideOpen, setSideOpen] = useState(false);
  const [profile, setProfile] = useState<UsfProfile>('local');
  const [target, setTarget] = useState<InspectTarget | null>(null);
  const [toast, setToast] = useState<Toast | null>(null);
  const [dragging, setDragging] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const fileInput = useRef<HTMLInputElement>(null);

  const select = useCallback((next: Selection) => {
    setSelection(next);
    setTarget(null);
  }, []);

  const addTraces = useCallback((loaded: LoadedTrace[], replaceSamples: boolean) => {
    if (loaded.length === 0) return;
    setTraces((prev) => [...loaded, ...prev.filter((t) => !(replaceSamples && t.origin === 'sample'))]);
    select({ traceKey: loaded[0].key, index: 0 });
  }, [select]);

  useEffect(() => {
    let cancelled = false;
    fetchPreload().then(
      (preload) => {
        if (!cancelled && preload) addTraces([preload], true);
      },
      (err: unknown) => {
        if (!cancelled) setToast({ title: 'Could not load the preloaded trace', detail: errorMessage(err) });
      },
    ).finally(() => {
      if (!cancelled) setReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [addTraces]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 9000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const openFiles = useCallback(async (files: readonly File[]) => {
    const loaded: LoadedTrace[] = [];
    if (files.length > 0) setToast(null);
    for (const file of files) {
      try {
        loaded.push(loadTraceText(await file.text(), file.name, 'file'));
      } catch (err) {
        setToast({ title: `Could not open ${file.name}`, detail: errorMessage(err) });
      }
    }
    addTraces(loaded, true);
  }, [addTraces]);

  // Whole-window drop target. The counter keeps the overlay up while the
  // pointer crosses child elements, which fire their own enter/leave pairs.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
    const onEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth += 1;
      setDragging(true);
    };
    const onOver = (event: DragEvent) => {
      if (hasFiles(event)) event.preventDefault();
    };
    const onLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      void openFiles([...(event.dataTransfer?.files ?? [])]);
    };
    window.addEventListener('dragenter', onEnter);
    window.addEventListener('dragover', onOver);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onEnter);
      window.removeEventListener('dragover', onOver);
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [openFiles]);

  const loaded = traces.find((t) => t.key === selection?.traceKey);
  const base = selection ? loaded?.envelopes[selection.index] : undefined;
  // The controls and the panel follow a click at once; a long conversation catches up right after.
  const shownMode = useDeferredValue(mode);
  const shownProfile = useDeferredValue(profile);
  const view = useMemo(
    () => (base ? projectEnvelope(base, shownProfile) : undefined),
    [base, shownProfile],
  );

  const inspect = useCallback((next: InspectTarget) => {
    setTarget(next);
    setSideOpen(true);
  }, []);

  // The overview brings an item's message into view, and among the raw records opens its record too.
  const pick = useCallback((ref: ItemRef) => {
    if (mode === 'inspector') setTarget(itemTarget(ref.item, ref.turnIndex));
    const el = view && shownElement(view.session.turns, ref);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
  }, [mode, view]);

  const toggleRecords = useCallback(() => {
    setMode((now) => (now === 'reader' ? 'inspector' : 'reader'));
    setTarget(null);
  }, []);

  const changeProfile = (next: UsfProfile) => {
    setProfile(next);
    setTarget(null);
  };

  const openPicker = () => fileInput.current?.click();

  const openSample = (key: string) => {
    setTraces(samples);
    select({ traceKey: key, index: 0 });
  };

  const clearTarget = useCallback(() => setTarget(null), []);

  const header = useMemo(
    () => view && <DocHead envelope={view} records={mode === 'inspector'} onRecords={toggleRecords} />,
    [view, mode, toggleRecords],
  );

  return (
    <div className="shell">
      <TopBar
        traces={traces}
        selection={selection}
        onSelect={select}
        onOpen={openPicker}
        sideOpen={sideOpen}
        onSideOpen={setSideOpen}
        theme={theme}
        onToggleTheme={toggleTheme}
      />
      <input
        ref={fileInput}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          void openFiles(files);
        }}
      />
      <main className={view ? `body with-inspector${sideOpen ? ' side-open' : ''}` : 'body'}>
        {view && base && loaded && selection ? (
          <>
            <ThreadView
              key={`${selection.traceKey}:${selection.index}`}
              envelope={view}
              mode={shownMode}
              header={header}
              selectedKey={target?.key ?? null}
              onSelect={inspect}
            />
            <aside className="inspector" aria-label="Overview" onWheel={scrollPage}>
              <InspectorPanel
                base={base}
                view={view}
                profile={profile}
                onProfile={changeProfile}
                target={target}
                onClearTarget={clearTarget}
                onPick={pick}
              />
            </aside>
          </>
        ) : ready && (
          <StartPage samples={samples} onOpen={openPicker} onSample={openSample} />
        )}
      </main>
      {dragging && (
        <div className="drop" role="status">
          <div className="drop-card">
            <strong>Drop to open</strong>
            <span className="drop-formats">
              <TraceExtensions />
            </span>
          </div>
        </div>
      )}
      {toast && (
        <div className="toast" role="alert">
          <div className="toast-msg">
            <b>{toast.title}</b>
            {toast.detail}
          </div>
          <button type="button" className="btn btn-icon" aria-label="Dismiss" onClick={() => setToast(null)}>
            <CloseIcon />
          </button>
        </div>
      )}
    </div>
  );
}
