// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The Inspector side panel: an overview of the session, the session
// re-serialized as USF, ATIF or HF STS under the Local or Published profile,
// or one selected node of the trace in full.

import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { serializeTrace, type UsfProfile, type UsfTraceFormat } from '@obelisk/core/usf-interop';
import { BackIcon } from '../icons.tsx';
import { traceComposition, type ItemRef } from '../composition.ts';
import { formatBytes, type ResolvedEnvelope } from '../usf-adapter.ts';
import { CodeText } from './CodeText.tsx';
import { Overview } from './Overview.tsx';
import type { InspectTarget } from './viewer-context.ts';

const FORMATS: readonly { id: UsfTraceFormat; label: string; ext: string }[] = [
  { id: 'usf', label: 'USF v1', ext: '.usf.json' },
  { id: 'atif', label: 'ATIF 1.8', ext: '.atif.json' },
  { id: 'sts', label: 'HF STS', ext: '.sts.jsonl' },
];

function useCopy(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = (key: string, text: string) => {
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(key);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(null), 1400);
      },
      () => setCopied(null),
    );
  };
  return [copied, copy];
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function safeFilePart(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'session';
}

export function InspectorPanel({
  base,
  view,
  profile,
  onProfile,
  target,
  onClearTarget,
  onPick,
}: {
  base: ResolvedEnvelope;
  view: ResolvedEnvelope;
  profile: UsfProfile;
  onProfile: (profile: UsfProfile) => void;
  target: InspectTarget | null;
  onClearTarget: () => void;
  onPick: (ref: ItemRef) => void;
}) {
  const [format, setFormat] = useState<UsfTraceFormat>('usf');
  const [copied, copy] = useCopy();

  // Serializing a long session takes a moment, so the switch itself shows first.
  // Copy and Export go by `asked`, the choice the shown text was made for.
  const asked = useDeferredValue(useMemo(() => ({ base, format, profile }), [base, format, profile]));
  const serialized = useMemo((): { text: string; error?: undefined } | { text?: undefined; error: string } => {
    try {
      return { text: serializeTrace([asked.base], { format: asked.format, profile: asked.profile, pretty: true }) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [asked]);
  const composition = useMemo(() => traceComposition(view.session), [view]);
  const bytes = useMemo(() => (serialized.text ? new TextEncoder().encode(serialized.text).length : 0), [serialized]);

  if (target) {
    const json = JSON.stringify(target.payload, null, 2) ?? 'undefined';
    return (
      <div className="inspector-stack">
        <section className="card card-fill" aria-label={`${target.kind} ${target.id}`}>
          <div className="card-head">
            <button type="button" className="btn btn-icon" aria-label="Back to session" onClick={onClearTarget}>
              <BackIcon />
            </button>
            <div className="target-title">
              <span>{target.kind}</span>
              <code title={target.id}>{target.id}</code>
            </div>
            <button type="button" className="mini" onClick={() => copy('target', json)}>
              {copied === 'target' ? 'Copied' : 'Copy'}
            </button>
          </div>
          <CodeText text={json} />
        </section>
      </div>
    );
  }

  const ext = FORMATS.find((f) => f.id === asked.format)?.ext ?? '.json';
  return (
    <div className="inspector-stack">
      <Overview envelope={view} composition={composition} profile={profile} onProfile={onProfile} onPick={onPick} />
      <section className="card card-fill" aria-label="Serialized trace">
        <div className="card-head">
          <div className="seg seg-mono" role="tablist" aria-label="Output format">
            {FORMATS.map((f) => (
              <button key={f.id} type="button" role="tab" aria-selected={format === f.id} onClick={() => setFormat(f.id)}>
                {f.label}
              </button>
            ))}
          </div>
          <span className="panel-size">{serialized.text ? formatBytes(bytes) : ''}</span>
        </div>
        {serialized.error !== undefined ? (
          <div className="notice is-err">{serialized.error}</div>
        ) : (
          <CodeText text={serialized.text} />
        )}
        <div className="card-foot">
          <button type="button" className="mini" disabled={!serialized.text} onClick={() => serialized.text && copy('trace', serialized.text)}>
            {copied === 'trace' ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            className="mini"
            disabled={!serialized.text}
            onClick={() => serialized.text && download(`${safeFilePart(asked.base.session.id)}.${asked.profile}${ext}`, serialized.text)}
          >
            Export
          </button>
        </div>
      </section>
    </div>
  );
}
