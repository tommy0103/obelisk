// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The Inspector's at-a-glance card: where a session's text goes, in timeline
// order, then the few ratios worth checking. Every slice of the bar is a
// button that jumps to its message.

import { useState, type ReactNode } from 'react';
import type { UsfProfile } from '@obelisk/core/usf-interop';
import { seriesWeight, type CompositionColumn, type CompositionSlice, type Dimension, type ItemRef, type Series, type TraceComposition } from '../composition.ts';
import { formatTokens, type ResolvedEnvelope } from '../usf-adapter.ts';
import { useCopyText } from '../copy.tsx';
import { ChevronRight, FolderIcon, HashIcon, LaptopIcon } from '../icons.tsx';

const DIMENSIONS: readonly (readonly [Dimension, string])[] = [
  ['kind', 'Kind'],
  ['model', 'Model'],
  ['action', 'Action'],
];

function percent(part: number, whole: number): string {
  const share = whole > 0 ? (part / whole) * 100 : 0;
  return share > 0 && share < 1 ? '<1%' : `${Math.round(share)}%`;
}

/**
 * Tokens the models reported. The input dwarfs the output in every session, so
 * a bar of the two says nothing: the bar shows what can differ, which is how
 * much each model took, or with one model how much came from the cache.
 */
function TokenMeter({ composition }: { composition: TraceComposition }) {
  const { usage, models, cacheReported } = composition;
  const whole = usage.input + usage.output;
  const several = models.length > 1;
  const thinks = models.some((model) => model.thinking && model.thinking.tokens > 0);
  const fills = several
    ? models.map((model) => ({ tone: model.tone, grow: model.input + model.output, title: `${model.label}, ${percent(model.input + model.output, whole)}` }))
    : cacheReported
      ? [
          { tone: 'tone-cached', grow: usage.cached, title: `${formatTokens(usage.cached)} from the cache` },
          { tone: 'tone-fresh', grow: usage.input - usage.cached, title: `${formatTokens(usage.input - usage.cached)} not from the cache` },
        ]
      : [];
  return (
    <div className="meter">
      <div className="meter-head">
        <span className="meter-label">
          Model tokens
          <b>{formatTokens(whole)}</b>
        </span>
        {cacheReported && <span className="meter-aside">{percent(usage.cached, usage.input)} of input cached</span>}
      </div>
      {fills.length > 0 && (
        <div className="meter-track">
          {fills.map(({ tone, grow, title }) => grow > 0 && <div key={tone} className={`meter-fill ${tone}`} style={{ flexGrow: grow }} title={title} />)}
        </div>
      )}
      <table className="model-table">
        <thead>
          <tr>
            <th scope="col"><span className="sr-only">Model</span></th>
            <th scope="col">In</th>
            <th scope="col">Out</th>
            {thinks && <th scope="col" className="is-thinking" title="Part of out">Thinking</th>}
            {several && <th scope="col">Share</th>}
          </tr>
        </thead>
        <tbody>
          {models.map(({ label, tone, input, output, thinking }) => (
            <tr key={label}>
              <th scope="row" className={several ? 'has-dot' : undefined}>
                {several && <i className={`dot ${tone}`} aria-hidden="true" />}
                {label}
              </th>
              <td>{formatTokens(input)}</td>
              <td>{formatTokens(output)}</td>
              {thinks && (
                <td title={!thinking ? 'Not reported' : thinking.partial ? 'At least this much: some calls did not report it' : `${percent(thinking.tokens, output)} of out`}>
                  {thinking ? `${thinking.partial ? '≥ ' : ''}${formatTokens(thinking.tokens)}` : '–'}
                </td>
              )}
              {several && <td>{percent(input + output, whole)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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
          <span className="id-path">{shortPath(workspace.cwd)}</span>
        </span>
      )}
      <button type="button" className="id-item id-copy" title={`Copy ${session.id}`} onClick={copyId}>
        <HashIcon />
        <span className="id-mono">{copied ? 'Copied' : shortId(session.id)}</span>
      </button>
    </div>
  );
}

/** The largest part of a stretch, for its tooltip. */
function mostly(by: Readonly<Record<string, number>>, series: readonly Series[]): string {
  return series.reduce((a, b) => (seriesWeight(by, b) > seriesWeight(by, a) ? b : a)).label;
}

interface ChartProps {
  readonly dimension: Dimension;
  readonly series: readonly Series[];
  readonly hovered: string | null;
  readonly onPick: (ref: ItemRef) => void;
}

/** The parts of one mark, in the order of the legend. */
function Parts({ by, series, hovered }: { by: Readonly<Record<string, number>>; series: readonly Series[]; hovered: string | null }) {
  return series.map((s) => {
    const weight = seriesWeight(by, s);
    return weight > 0 && <span key={s.label} className={hovered && hovered !== s.label ? `${s.tone} is-dimmed` : s.tone} style={{ flexGrow: weight }} />;
  });
}

/**
 * A long session's timeline as columns of equal stretches: height is how much
 * text a stretch holds, colour what it is. Heights grow with the square root,
 * so one huge tool output does not flatten the rest.
 */
function Columns({ columns, dimension, series, hovered, onPick }: ChartProps & { columns: readonly CompositionColumn[] }) {
  const most = Math.max(...columns.map((column) => column.weight));
  return (
    <div className="ov-columns">
      {columns.map((column, i) => {
        const { firstTurn, lastTurn, heaviest, weight } = column;
        const where = firstTurn === lastTurn ? `Turn ${firstTurn}` : `Turns ${firstTurn} to ${lastTurn}`;
        const what = `mostly ${mostly(column.by[dimension], series)}`;
        return (
          <button
            key={i}
            type="button"
            className="ov-column"
            title={`${where}, ≈ ${formatTokens(weight)} tokens of text, ${what}`}
            aria-label={`${where}, ${what}`}
            onClick={() => onPick(heaviest)}
          >
            <span className="ov-stack" style={{ height: `${Math.round(100 * Math.sqrt(weight / most))}%` }}>
              <Parts by={column.by[dimension]} series={series} hovered={hovered} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** A short session's timeline as one slice per piece of text, as wide as it is long. */
function Bar({ slices, dimension, series, hovered, onPick }: ChartProps & { slices: readonly CompositionSlice[] }) {
  return (
    <div className={slices.length > 32 ? 'ov-bar is-dense' : 'ov-bar'}>
      {slices.map((slice, i) => {
        const what = mostly(slice.by[dimension], series);
        return (
          <button
            key={`${slice.item.id}:${slice.category}:${i}`}
            type="button"
            className={slice.rolledBack ? 'ov-slice is-rolled-back' : 'ov-slice'}
            style={{ flexGrow: slice.weight }}
            title={`${what}, turn ${slice.turnIndex}, ≈ ${formatTokens(slice.weight)} tokens of text`}
            aria-label={`${what} in turn ${slice.turnIndex}`}
            onClick={() => onPick(slice)}
          >
            <Parts by={slice.by[dimension]} series={series} hovered={hovered} />
          </button>
        );
      })}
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
  const [chosen, setDimension] = useState<Dimension>('kind');
  const [hovered, setHovered] = useState<string | null>(null);
  const { slices, columns, dimensions, total, usage, tools, rolledBack, firstRolledBack } = composition;
  // Another profile or session may not have the dimension that was chosen.
  const dimension = dimensions[chosen] ? chosen : 'kind';
  const series = dimensions[dimension] ?? dimensions.kind;
  const choices = DIMENSIONS.filter(([id]) => dimensions[id]);
  const turns = envelope.session.turns.length;
  const firstTurn = slices[0]?.turnIndex;
  const lastTurn = slices.at(-1)?.turnIndex;

  return (
    <section className="card overview" aria-label="Session overview">
      <div className="ov-head">
        <div className="ov-figure">
          <span className="ov-caption">Content tokens</span>
          <span className="ov-number">≈ {formatTokens(total)}</span>
          <span className="ov-unit">in {turns === 1 ? '1 turn' : `${turns} turns`}</span>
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
        <div className="ov-chart">
          {columns
            ? <Columns columns={columns} dimension={dimension} series={series} hovered={hovered} onPick={onPick} />
            : <Bar slices={slices} dimension={dimension} series={series} hovered={hovered} onPick={onPick} />}
          {firstTurn !== lastTurn && (
            <div className="ov-ends">
              <span>Turn {firstTurn}</span>
              <span>Turn {lastTurn}</span>
            </div>
          )}
          {choices.length > 1 && (
            <div className="ov-tabs" role="group" aria-label="Colour by">
              {choices.map(([id, label]) => (
                <button key={id} type="button" aria-pressed={dimension === id} onClick={() => setDimension(id)}>{label}</button>
              ))}
            </div>
          )}
        </div>
      )}

      <dl className={dimension === 'kind' ? 'ov-legend' : 'ov-legend is-single'}>
        {series.map(({ label, tone, weight, drawn }) => (
          <div
            key={label}
            className={hovered && hovered !== label ? 'ov-legend-row is-dimmed' : 'ov-legend-row'}
            onPointerEnter={() => setHovered(label)}
            onPointerLeave={() => setHovered(null)}
            title={weight > drawn ? `Includes thinking the trace does not show. The chart draws the ≈ ${formatTokens(drawn)} it does.` : undefined}
          >
            <dt>
              <i className={`dot ${tone}`} aria-hidden="true" />
              <span>{label}</span>
            </dt>
            <dd>
              {formatTokens(weight)}
              <span className="share">{percent(weight, total)}</span>
            </dd>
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

      {usage.input + usage.output > 0 && (
        <div className="ov-meters">
          <TokenMeter composition={composition} />
        </div>
      )}

      <Identity envelope={envelope} />
    </section>
  );
}
