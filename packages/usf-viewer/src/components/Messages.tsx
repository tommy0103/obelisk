// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Message components rendered by `ThreadPrimitive.Messages`. Each reads the
// USF metadata the adapter attached to its message; assistant parts are laid
// out by `MessagePrimitive.GroupedParts`, which folds every part marked as
// process into one quiet disclosure and leaves the answer on the page.

import { MessagePrimitive, useAuiState } from '@assistant-ui/react';
import { useState, type ReactNode } from 'react';
import type { UsfItem } from '@obelisk/core/usf-interop';
import { FileIcon, ImageIcon } from '../icons.tsx';
import { MarkdownText } from '../markdown.tsx';
import {
  PROCESS,
  formatBytes,
  formatDuration,
  formatTokens,
  readUsfMeta,
  type ProcessSummary,
  type TurnMeta,
  type UsfMessageMeta,
} from '../usf-adapter.ts';
import { Disclosure, InspectChip } from './Disclosure.tsx';
import { OrphanResultView, RunView, SummaryView, SystemView, ThinkingView, ToolCallView } from './steps.tsx';
import { useViewer, type InspectTarget } from './viewer-context.ts';

function useUsfMeta(): UsfMessageMeta | undefined {
  return useAuiState((s) => readUsfMeta(s.message.metadata));
}

function processLabel(p: ProcessSummary): string {
  const dur = formatDuration(p.durationMs);
  const bits: string[] = [];
  if (p.steps > 0) bits.push(p.steps === 1 ? '1 step' : `${p.steps} steps`);
  if (p.subagents > 0) bits.push(p.subagents === 1 ? '1 subagent' : `${p.subagents} subagents`);
  if (p.workflows > 0) bits.push(p.workflows === 1 ? '1 workflow' : `${p.workflows} workflows`);
  if (bits.length === 0) return dur ? `Thought for ${dur}` : 'Thought';
  return dur ? `Worked for ${dur} · ${bits.join(' · ')}` : bits.join(' · ');
}

function itemTarget(item: UsfItem, turn: TurnMeta): InspectTarget {
  const facts: (readonly [string, string])[] = [
    ['Type', item.type],
    ['Item ID', item.id],
    ['Turn', `#${turn.index}`],
  ];
  if (item.state) facts.push(['State', item.state]);
  if ('cwd' in item && item.cwd) facts.push(['CWD', item.cwd]);
  if ('model' in item && item.model) facts.push(['Model', item.model]);
  if ('usage' in item && item.usage) {
    const u = item.usage;
    facts.push(['Usage', `${u.input ?? 0} in · ${u.cached ?? 0} cached · ${u.output ?? 0} out`]);
  }
  if (item.at) facts.push(['At', item.at]);
  return { key: `item:${turn.index}:${item.id}`, title: `${item.type} item`, facts, payload: item };
}

function shortHash(id: string): string {
  return id.length > 18 ? `${id.slice(0, 16)}…` : id;
}

function TurnStrip({ turn }: { turn: TurnMeta }) {
  const { mode, turns } = useViewer();
  if (mode !== 'inspector' || !turn.isStart) return null;
  const payload = turns[turn.index - 1];
  return (
    <div className="turn-strip">
      <span>Turn {turn.index}</span>
      <InspectChip
        target={{
          key: `turn:${turn.index}`,
          title: `Turn ${turn.index}`,
          facts: [
            ['Turn ID', turn.id],
            ['Items', String(turn.itemCount)],
            ...(turn.durationMs !== undefined ? [['Duration', formatDuration(turn.durationMs)] as const] : []),
          ],
          payload,
        }}
        label={shortHash(turn.id)}
      />
      {turn.durationMs !== undefined && <span>{formatDuration(turn.durationMs)}</span>}
    </div>
  );
}

function RolledBackTag({ state }: { state: string | undefined }) {
  if (!state) return null;
  return <span className="rolled-back-tag">{state === 'hidden' ? 'Hidden' : 'Rolled back'}</span>;
}

function msgClass(base: string, turn: TurnMeta | undefined, extra?: string | false): string {
  return [base, turn?.isStart ? 'turn-start' : '', extra || ''].filter(Boolean).join(' ');
}

function UserText({ text }: { text: string }) {
  const lines = text.split('\n').length;
  const long = lines > 14 || text.length > 1400;
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <div className={long && !expanded ? 'bubble-text bubble-clamp' : 'bubble-text'}>{text}</div>
      {long && (
        <button type="button" className="link-btn" onClick={() => setExpanded((v) => !v)}>
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}

export function UserMessage() {
  const meta = useUsfMeta();
  const { mode } = useViewer();
  if (meta?.kind !== 'user') return null;
  const { item, turn, media } = meta;
  return (
    <MessagePrimitive.Root className={msgClass('msg msg-user', turn, item.state && 'rolled-back')}>
      <TurnStrip turn={turn} />
      <RolledBackTag state={item.state} />
      {media.length > 0 && (
        <div className="attachments">
          {media.map((m) => (
            <span key={m.sha256} className="attachment" title={`sha256 ${m.sha256}`}>
              {m.kind === 'image' ? <ImageIcon /> : <FileIcon />}
              <span>{m.mediaType}</span>
              <span className="attachment-size">{formatBytes(m.bytes)}</span>
            </span>
          ))}
        </div>
      )}
      <MessagePrimitive.If hasContent>
        <div className="bubble">
          <MessagePrimitive.Parts components={{ Text: UserText }} />
        </div>
      </MessagePrimitive.If>
      {mode === 'inspector' && (
        <div className="chip-row chip-row-end">
          <InspectChip target={itemTarget(item, turn)} label={item.id} />
        </div>
      )}
    </MessagePrimitive.Root>
  );
}

function ProcessFold({ summary, children }: { summary: ProcessSummary; children: ReactNode }) {
  return (
    <Disclosure label={processLabel(summary)} railClassName="rail process-rail">
      {children}
    </Disclosure>
  );
}

const groupByProcess = (part: object) =>
  ('parentId' in part && part.parentId === PROCESS ? (['group-process'] as const) : null);

function AssistantParts({ meta }: { meta: Extract<UsfMessageMeta, { kind: 'assistant' }> }) {
  return (
    <MessagePrimitive.GroupedParts groupBy={groupByProcess} indicator="never">
      {({ part, children }) => {
        switch (part.type) {
          case 'group-process':
            return <ProcessFold summary={meta.process}>{children}</ProcessFold>;
          case 'text':
            return part.parentId === PROCESS
              ? <MarkdownText className="narration" text={part.text} />
              : <MarkdownText className="answer" text={part.text} />;
          case 'reasoning':
            return <ThinkingView text={part.text} />;
          case 'tool-call': {
            const call = meta.calls[part.toolCallId];
            return call ? <ToolCallView call={call} /> : <></>;
          }
          default:
            return <></>;
        }
      }}
    </MessagePrimitive.GroupedParts>
  );
}

function AssistantChips({ meta }: { meta: Extract<UsfMessageMeta, { kind: 'assistant' }> }) {
  return (
    <div className="chip-row">
      {meta.items.map((item) => {
        const usage = item.type === 'assistant' && item.usage
          ? ` · ${formatTokens(item.usage.input)} in / ${formatTokens(item.usage.output)} out`
          : '';
        const model = item.type === 'assistant' && item.model ? ` · ${item.model}` : '';
        return <InspectChip key={item.id} target={itemTarget(item, meta.turn)} label={`${item.id}${model}${usage}`} />;
      })}
    </div>
  );
}

function SpecialItemView({ meta }: { meta: Extract<UsfMessageMeta, { kind: 'special' }> }) {
  const { item } = meta;
  switch (item.type) {
    case 'summary':
      return <SummaryView item={item} />;
    case 'system':
      return <SystemView item={item} />;
    case 'run':
      return <RunView run={item.run} />;
    case 'tool_result':
      return <OrphanResultView item={item} />;
    default:
      return null;
  }
}

export function AssistantMessage() {
  const meta = useUsfMeta();
  const { mode } = useViewer();
  if (!meta || meta.kind === 'user') return null;

  if (meta.kind === 'special') {
    const { item, turn } = meta;
    return (
      <MessagePrimitive.Root className={msgClass('msg msg-special', turn, item.state && 'rolled-back')}>
        <TurnStrip turn={turn} />
        <RolledBackTag state={item.state} />
        <SpecialItemView meta={meta} />
        {mode === 'inspector' && (
          <div className="chip-row">
            <InspectChip target={itemTarget(item, turn)} label={item.id} />
          </div>
        )}
      </MessagePrimitive.Root>
    );
  }

  const state = meta.items.find((it) => it.state)?.state;
  return (
    <MessagePrimitive.Root className={msgClass('msg msg-assistant', meta.turn, state && 'rolled-back')}>
      <TurnStrip turn={meta.turn} />
      <RolledBackTag state={state} />
      <AssistantParts meta={meta} />
      {mode === 'inspector' && <AssistantChips meta={meta} />}
    </MessagePrimitive.Root>
  );
}
