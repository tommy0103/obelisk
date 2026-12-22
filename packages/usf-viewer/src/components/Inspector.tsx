// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The Inspector side panel: the whole session re-serialized as USF, ATIF or
// HF STS under the Local or Published profile, or one selected node of the
// trace in full.

import { useEffect, useMemo, useRef, useState } from 'react';
import { serializeTrace, type UsfProfile, type UsfTraceFormat } from '@obelisk/core/usf-interop';
import { BackIcon } from '../icons.tsx';
import { formatBytes, formatTokens, traceStats, type ResolvedEnvelope } from '../usf-adapter.ts';
import type { InspectTarget } from './viewer-context.ts';

const FORMATS: readonly { id: UsfTraceFormat; label: string; ext: string }[] = [
  { id: 'usf', label: 'USF v1', ext: '.usf.json' },
  { id: 'atif', label: 'ATIF 1.8', ext: '.atif.json' },
  { id: 'sts', label: 'HF STS', ext: '.sts.jsonl' },
];

const FORMAT_NAMES: Record<UsfTraceFormat, string> = { usf: 'USF v1', atif: 'ATIF 1.8', sts: 'HF STS' };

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
  sourceFormat,
  profile,
  onProfile,
  target,
  onClearTarget,
}: {
  base: ResolvedEnvelope;
  view: ResolvedEnvelope;
  sourceFormat: UsfTraceFormat;
  profile: UsfProfile;
  onProfile: (profile: UsfProfile) => void;
  target: InspectTarget | null;
  onClearTarget: () => void;
}) {
  const [format, setFormat] = useState<UsfTraceFormat>('usf');
  const [copied, copy] = useCopy();

  const serialized = useMemo((): { text: string; error?: undefined } | { text?: undefined; error: string } => {
    try {
      return { text: serializeTrace([base], { format, profile, pretty: true }) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [base, format, profile]);
  const stats = useMemo(() => traceStats(view.session), [view]);
  const bytes = useMemo(() => (serialized.text ? new TextEncoder().encode(serialized.text).length : 0), [serialized]);

  if (target) {
    const json = JSON.stringify(target.payload, null, 2) ?? 'undefined';
    return (
      <div className="panel" role="region" aria-label="Selected trace node">
        <div className="panel-head">
          <button type="button" className="btn" onClick={onClearTarget}>
            <BackIcon />
            <span>Session</span>
          </button>
          <button type="button" className="mini" onClick={() => copy('target', json)}>
            {copied === 'target' ? 'Copied' : 'Copy JSON'}
          </button>
        </div>
        <div className="panel-title">{target.title}</div>
        <dl className="panel-kv">
          {target.facts.map(([k, v]) => (
            <div key={k} className="kv-row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <pre className="code">{json}</pre>
      </div>
    );
  }

  const { session, origin, workspace } = view;
  const ext = FORMATS.find((f) => f.id === format)?.ext ?? '.json';
  return (
    <div className="panel" role="region" aria-label="Session inspector">
      <div className="panel-head">
        <div className="seg seg-mono" role="tablist" aria-label="Output format">
          {FORMATS.map((f) => (
            <button key={f.id} type="button" role="tab" aria-selected={format === f.id} onClick={() => setFormat(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="Profile">
          <button type="button" aria-pressed={profile === 'local'} onClick={() => onProfile('local')} title="As recorded on this machine">
            Local
          </button>
          <button type="button" aria-pressed={profile === 'published'} onClick={() => onProfile('published')} title="As shared: no machine, no paths, no rolled-back drafts">
            Published
          </button>
        </div>
      </div>

      <dl className="panel-kv">
        <div className="kv-row">
          <dt>Session</dt>
          <dd>{session.id}</dd>
        </div>
        <div className="kv-row">
          <dt>Format</dt>
          <dd>
            {FORMAT_NAMES[sourceFormat]} → {FORMAT_NAMES[format]}
            {serialized.text ? ` · ${formatBytes(bytes)}` : ''}
          </dd>
        </div>
        <div className="kv-row">
          <dt>Machine</dt>
          <dd className={origin ? undefined : 'muted'}>{origin ? origin.machine_name || origin.machine_id : profile === 'published' ? 'Removed when published' : 'Not recorded'}</dd>
        </div>
        <div className="kv-row">
          <dt>CWD</dt>
          <dd className={workspace?.cwd ? undefined : 'muted'}>{workspace?.cwd || (profile === 'published' ? 'Removed when published' : 'Not recorded')}</dd>
        </div>
      </dl>

      {serialized.error !== undefined ? (
        <div className="notice is-err">{serialized.error}</div>
      ) : (
        <pre className="code">{serialized.text}</pre>
      )}

      <div className="panel-foot">
        <div className="panel-stats">
          <span>
            {stats.turns === 1 ? '1 turn' : `${stats.turns} turns`} · {stats.items} items · {stats.toolCalls} tool calls
          </span>
          {(stats.tokensIn > 0 || stats.tokensOut > 0) && (
            <span>
              {formatTokens(stats.tokensIn)} tokens in · {formatTokens(stats.tokensOut)} out
            </span>
          )}
        </div>
        <div className="panel-actions">
          <button type="button" className="mini" disabled={!serialized.text} onClick={() => serialized.text && copy('trace', serialized.text)}>
            {copied === 'trace' ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            className="mini"
            disabled={!serialized.text}
            onClick={() => serialized.text && download(`${safeFilePart(session.id)}.${profile}${ext}`, serialized.text)}
          >
            Export
          </button>
        </div>
      </div>
    </div>
  );
}
