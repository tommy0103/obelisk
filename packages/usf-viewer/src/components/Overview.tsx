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
  type ContentCategory,
  type ItemRef,
  type ResolvedEnvelope,
  type TraceComposition,
} from '../usf-adapter.ts';
import { useCopyText } from '../copy.tsx';
import { ChevronRight, FolderIcon, HashIcon, LaptopIcon } from '../icons.tsx';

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
  foot,
  children,
}: {
  label: string;
  value: ReactNode;
  aside?: ReactNode;
  foot?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">
          {label}
          <b>{value}</b>
        </span>
        {aside}
      </div>
      <div className="meter-track">{children}</div>
      {foot}
    </div>
  );
}

function Fill({ grow, tone }: { grow: number; tone: string }) {
  return grow > 0 ? <div className={`meter-fill ${tone}`} style={{ flexGrow: grow }} /> : null;
}

/** Model-reported tokens: cached input, fresh input and output side by side. */
function TokenMeter({ input, cached, output }: { input: number; cached: number; output: number }) {
  const fresh = Math.max(0, input - cached);
  return (
    <Meter
      label="Model tokens"
      value={formatTokens(input + output)}
      aside={<span className="meter-aside">{percent(cached, input)}% cached</span>}
      foot={
        <div className="meter-key">
          {cached > 0 && <span><i className="dot tone-cached" />{formatTokens(cached)} cached</span>}
          {fresh > 0 && <span><i className="dot tone-fresh" />{formatTokens(fresh)} fresh</span>}
          {output > 0 && <span><i className="dot tone-output" />{formatTokens(output)} out</span>}
        </div>
      }
    >
      <Fill grow={cached} tone="tone-cached" />
      <Fill grow={fresh} tone="tone-fresh" />
      <Fill grow={output} tone="tone-output" />
    </Meter>
  );
}

/** A clickable line that jumps to the first item it counts. */
function Note({ dot, onClick, children }: { dot: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="ov-note" onClick={onClick}>
      <i className={`dot ${dot}`} aria-hidden="true" />
      <span>{children}</span>
      <ChevronRight className="ov-note-chev" />
    </button>
  );
}

function shortId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

function shortPath(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}

/** Where the session came from, as quiet chips; the session id copies on click. */
function Identity({ envelope }: { envelope: ResolvedEnvelope }) {
  const { session, origin, workspace } = envelope;
  const [copied, copy] = useCopyText();
  const copyId = () => copy(session.id);
  return (
    <div className="ov-identity">
      {origin && (
        <span className="id-item" title={origin.machine_id}>
          <LaptopIcon />
          {origin.machine_name || origin.machine_id}
        </span>
      )}
      {workspace?.cwd && (
        <span className="id-item" title={workspace.cwd}>
          <FolderIcon />
          {shortPath(workspace.cwd)}
        </span>
      )}
      <button type="button" className="id-item id-copy" title={`Copy ${session.id}`} onClick={copyId}>
        <HashIcon />
        <span className="id-mono">{copied ? 'Copied' : shortId(session.id)}</span>
      </button>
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
  onPick: (ref: ItemRef) => void;
}) {
  const [hovered, setHovered] = useState<ContentCategory | null>(null);
  const { slices, totals, total, usage, tools, rolledBack, firstRolledBack } = composition;
  const present = CONTENT_CATEGORIES.filter((c) => totals[c] > 0);
  const turns = envelope.session.turns.length;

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
                hovered === slice.category ? 'is-lit' : '',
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
              <i className={`dot cat-${category}`} aria-hidden="true" />
              {CATEGORY_LABELS[category]}
            </dt>
            <dd>{formatTokens(totals[category])}</dd>
          </div>
        ))}
      </dl>

      {(tools.firstFailed || firstRolledBack) && (
        <div className="ov-notes">
          {tools.firstFailed && (
            <Note dot="tone-err" onClick={() => tools.firstFailed && onPick(tools.firstFailed)}>
              {tools.failed === 1 ? '1 tool call failed' : `${tools.failed} tool calls failed`}
            </Note>
          )}
          {firstRolledBack && (
            <Note dot="dot-hatched" onClick={() => onPick(firstRolledBack)}>
              {rolledBack === 1 ? '1 item rolled back' : `${rolledBack} items rolled back`}
            </Note>
          )}
        </div>
      )}

      {usage.input > 0 && (
        <div className="ov-meters">
          <TokenMeter input={usage.input} cached={usage.cached} output={usage.output} />
        </div>
      )}

      <Identity envelope={envelope} />
    </section>
  );
}
