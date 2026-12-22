// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The Inspector's at-a-glance card: where a session's text goes, in timeline
// order, then the few ratios worth checking. Every slice of the bar is a
// button that jumps to its message.

import { useState, type ReactNode } from 'react';
import type { UsfProfile } from '@obelisk/core/usf-interop';
import {
  CONTENT_CATEGORIES,
  formatTokens,
  type CompositionSlice,
  type ContentCategory,
  type ResolvedEnvelope,
  type TraceComposition,
} from '../usf-adapter.ts';

const CATEGORY_LABELS: Record<ContentCategory, string> = {
  prompt: 'Prompts',
  reply: 'Replies',
  thinking: 'Thinking',
  tool: 'Tool calls',
  subagent: 'Subagents',
  context: 'Context',
};

function percent(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0;
}

function Meter({
  label,
  value,
  aside,
  fill,
  tone = 'accent',
}: {
  label: string;
  value: ReactNode;
  aside: ReactNode;
  fill: number;
  tone?: 'accent' | 'warn';
}) {
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">
          {label}
          <b>{value}</b>
        </span>
        <span className="meter-aside">{aside}</span>
      </div>
      <div className="meter-track">
        <div className={`meter-fill tone-${tone}`} style={{ width: `${Math.max(0, Math.min(100, fill))}%` }} />
      </div>
    </div>
  );
}

function ToolMeter({ total, failed }: { total: number; failed: number }) {
  const ok = total - failed;
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">
          Tool calls
          <b>{total}</b>
        </span>
        <span className={failed ? 'meter-aside is-err' : 'meter-aside'}>{failed ? `${failed} failed` : 'All succeeded'}</span>
      </div>
      <div className="meter-track meter-split">
        <div className="meter-fill tone-accent" style={{ flexGrow: ok }} />
        {failed > 0 && <div className="meter-fill tone-err" style={{ flexGrow: failed }} />}
      </div>
    </div>
  );
}

export function Overview({
  envelope,
  composition,
  profile,
  onProfile,
  onPick,
}: {
  envelope: ResolvedEnvelope;
  composition: TraceComposition;
  profile: UsfProfile;
  onProfile: (profile: UsfProfile) => void;
  onPick: (slice: CompositionSlice) => void;
}) {
  const [hovered, setHovered] = useState<ContentCategory | null>(null);
  const { slices, totals, total, usage, tools, items, rolledBack } = composition;
  const present = CONTENT_CATEGORIES.filter((c) => totals[c] > 0);
  const { session, origin, workspace } = envelope;
  const turns = session.turns.length;

  return (
    <section className="card overview" aria-label="Session overview">
      <div className="ov-head">
        <div className="ov-figure">
          <span className="ov-caption">Content</span>
          <span className="ov-number">≈ {formatTokens(total)}</span>
          <span className="ov-unit">tokens in {turns === 1 ? '1 turn' : `${turns} turns`}</span>
        </div>
        <div className="seg" role="group" aria-label="Profile">
          <button type="button" aria-pressed={profile === 'local'} onClick={() => onProfile('local')}>
            Local
          </button>
          <button type="button" aria-pressed={profile === 'published'} onClick={() => onProfile('published')}>
            Published
          </button>
        </div>
      </div>

      {slices.length > 0 && (
        <div className={slices.length > 48 ? 'ov-bar is-dense' : 'ov-bar'} onPointerLeave={() => setHovered(null)}>
          {slices.map((slice, i) => (
            <button
              key={`${slice.item.id}:${slice.category}:${i}`}
              type="button"
              className={[
                'ov-slice',
                `cat-${slice.category}`,
                slice.rolledBack ? 'is-rolled-back' : '',
                hovered && hovered !== slice.category ? 'is-dimmed' : '',
              ].filter(Boolean).join(' ')}
              style={{ flexGrow: slice.weight }}
              title={`${CATEGORY_LABELS[slice.category]}, turn ${slice.turnIndex}, ≈ ${formatTokens(slice.weight)} tokens`}
              aria-label={`${CATEGORY_LABELS[slice.category]} in turn ${slice.turnIndex}`}
              onPointerEnter={() => setHovered(slice.category)}
              onFocus={() => setHovered(slice.category)}
              onBlur={() => setHovered(null)}
              onClick={() => onPick(slice)}
            />
          ))}
        </div>
      )}

      <dl className="ov-legend">
        {present.map((category) => (
          <div
            key={category}
            className={hovered && hovered !== category ? 'ov-legend-row is-dimmed' : 'ov-legend-row'}
            onPointerEnter={() => setHovered(category)}
            onPointerLeave={() => setHovered(null)}
          >
            <dt>
              <i className={`swatch cat-${category}`} aria-hidden="true" />
              {CATEGORY_LABELS[category]}
            </dt>
            <dd>{formatTokens(totals[category])}</dd>
          </div>
        ))}
      </dl>

      {(usage.input > 0 || tools.total > 0 || rolledBack > 0) && (
        <div className="ov-meters">
          {usage.input > 0 && (
            <Meter
              label="Cache hit"
              value={`${percent(usage.cached, usage.input)}%`}
              aside={`${formatTokens(usage.cached)} of ${formatTokens(usage.input)} input`}
              fill={percent(usage.cached, usage.input)}
            />
          )}
          {tools.total > 0 && <ToolMeter total={tools.total} failed={tools.failed} />}
          {rolledBack > 0 && (
            <Meter
              label="Rolled back"
              value={rolledBack}
              aside={`of ${items} items`}
              fill={percent(rolledBack, items)}
              tone="warn"
            />
          )}
        </div>
      )}

      <dl className="ov-facts">
        <div className="kv-row">
          <dt>Session</dt>
          <dd>{session.id}</dd>
        </div>
        {origin && (
          <div className="kv-row">
            <dt>Machine</dt>
            <dd>{origin.machine_name || origin.machine_id}</dd>
          </div>
        )}
        {workspace?.cwd && (
          <div className="kv-row">
            <dt>CWD</dt>
            <dd>{workspace.cwd}</dd>
          </div>
        )}
        {usage.output > 0 && (
          <div className="kv-row">
            <dt>Output</dt>
            <dd>{formatTokens(usage.output)} tokens</dd>
          </div>
        )}
      </dl>
    </section>
  );
}
