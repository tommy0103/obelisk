// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Message components rendered by `ThreadPrimitive.Messages`. Each reads the
// USF metadata the adapter attached to its message; assistant parts are laid
// out by `MessagePrimitive.GroupedParts`, which folds every part marked as
// process into one quiet disclosure and leaves the answer on the page.

import { ActionBarPrimitive, MessagePartPrimitive, MessagePrimitive, useAuiState } from '@assistant-ui/react';
import { useContext, useState, type CSSProperties, type ReactNode } from 'react';
import type { UsfItem } from '@obelisk/core/usf-interop';
import { CheckIcon, CopyIcon, FileIcon, ImageIcon } from '../icons.tsx';
import { MarkdownPart } from '../markdown.tsx';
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
import { OrphanResultView, SummaryView, SystemView, ThinkingView } from './steps.tsx';
import { RunCard, isRunPart } from './run-card.tsx';
import { ToolCallCard } from './tool-card.tsx';
import { TurnsContext, itemLabel, itemTarget, useViewer } from './viewer-context.ts';

function useUsfMeta(): UsfMessageMeta | undefined {
  return useAuiState((s) => readUsfMeta(s.message.metadata));
}

/** "Worked for 8.4s" leads; the counts follow in a quieter tone. */
function processLabel(p: ProcessSummary): { lead: string; detail?: string } {
  const dur = formatDuration(p.durationMs);
  const counts: string[] = [];
  if (p.steps > 0) counts.push(p.steps === 1 ? '1 step' : `${p.steps} steps`);
  if (p.subagents > 0) counts.push(p.subagents === 1 ? '1 subagent' : `${p.subagents} subagents`);
  if (p.workflows > 0) counts.push(p.workflows === 1 ? '1 workflow' : `${p.workflows} workflows`);
  if (p.failed > 0) counts.push(`${p.failed} failed`);
  if (counts.length === 0) return { lead: dur ? `Thought for ${dur}` : 'Thought' };
  if (!dur) return { lead: counts.join(', ') };
  return { lead: `Worked for ${dur}`, detail: counts.join(', ') };
}

function shortHash(id: string): string {
  return id.length > 18 ? `${id.slice(0, 16)}…` : id;
}

function TurnStrip({ turn }: { turn: TurnMeta }) {
  const { mode } = useViewer();
  return mode === 'inspector' && turn.isStart ? <TurnHeading turn={turn} /> : null;
}

function TurnHeading({ turn }: { turn: TurnMeta }) {
  const payload = useContext(TurnsContext)[turn.index - 1];
  if (!payload) return null;
  const models = [...new Set(payload.items.flatMap((item) => (item.type === 'assistant' && item.model ? [item.model] : [])))];
  return (
    <div className="turn-strip">
      <span>Turn {turn.index}</span>
      <InspectChip
        target={{ key: `turn:${turn.index}`, kind: `Turn ${turn.index}`, id: payload.id, payload }}
        label={shortHash(payload.id)}
      />
      {models.map((model) => <span key={model}>{model}</span>)}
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

/** assistant-ui's copy action for the whole message, revealed on hover. */
function CopyMessage() {
  const copied = useAuiState((s) => s.message.isCopied);
  const hasText = useAuiState((s) => s.message.content.some((part) => part.type === 'text'));
  if (!hasText) return null;
  return (
    <ActionBarPrimitive.Root className="msg-actions" autohide="never">
      <ActionBarPrimitive.Copy
        className={copied ? 'copy-btn is-copied' : 'copy-btn'}
        copiedDuration={1400}
        aria-label={copied ? 'Copied' : 'Copy message'}
        title={copied ? 'Copied' : 'Copy message'}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
  );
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

function UserMessage() {
  const meta = useUsfMeta();
  const { mode, sessionId } = useViewer();
  if (meta?.kind !== 'user') return null;
  const { item, turn, media } = meta;
  return (
    <MessagePrimitive.Root className={msgClass('msg msg-user', turn, item.state && 'rolled-back')} data-usf-items={item.id}>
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
      <div className="msg-foot msg-foot-end">
        <CopyMessage />
        {mode === 'inspector' && <InspectChip target={itemTarget(item, turn.index)} label={itemLabel(item.id, sessionId)} />}
      </div>
    </MessagePrimitive.Root>
  );
}

function ProcessFold({ summary, children }: { summary: ProcessSummary; children: ReactNode }) {
  const { lead, detail } = processLabel(summary);
  return (
    <Disclosure
      label={
        <span className="process-label">
          <span>{lead}</span>
          {detail && <span className="process-detail">{detail}</span>}
        </span>
      }
      railClassName="rail process-rail"
    >
      {children}
    </Disclosure>
  );
}

const groupByProcess = (part: object) =>
  ('parentId' in part && part.parentId === PROCESS ? (['group-process'] as const) : null);

function AssistantParts({ meta }: { meta: Extract<UsfMessageMeta, { kind: 'assistant' }> }) {
  const { mode } = useViewer();
  return (
    <MessagePrimitive.GroupedParts groupBy={groupByProcess} indicator="never">
      {({ part, children }) => {
        switch (part.type) {
          case 'group-process':
            // The Inspector shows item by item, so there is nothing to fold away.
            if (mode === 'inspector') return <div className="steps-flat">{children}</div>;
            return <ProcessFold summary={meta.process}>{children}</ProcessFold>;
          case 'text':
            return <MarkdownPart className={part.parentId === PROCESS ? 'narration' : 'answer'} />;
          case 'reasoning':
            return <ThinkingView text={part.text} />;
          case 'tool-call': {
            const call = meta.calls[part.toolCallId];
            if (!isRunPart(part, call)) return <ToolCallCard part={part} call={call} />;
            return (
              <RunCard
                part={part}
                call={call}
                run={meta.runs?.[part.toolCallId]}
                nested={<MessagePartPrimitive.Messages components={messageComponents} />}
              />
            );
          }
          default:
            return <></>;
        }
      }}
    </MessagePrimitive.GroupedParts>
  );
}

function itemFacts(item: UsfItem): string | undefined {
  if (item.type !== 'assistant') return undefined;
  const usage = item.usage && `${formatTokens(item.usage.input)} in, ${formatTokens(item.usage.output)} out`;
  return [item.model, usage].filter(Boolean).join('\n') || undefined;
}

/** Whether a message is only thoughts and tool calls, with no answer under them. */
function isStepsOnly(items: readonly UsfItem[]): boolean {
  return items.every((item) => item.type === 'assistant' && typeof item.content !== 'string' && item.content.length > 0 && item.content[item.content.length - 1].type !== 'text');
}

/** Rows with the chips of their items at the end of the first line; the rows leave room for them. */
function StepsLine({ items, chips, children }: { items: readonly UsfItem[]; chips: ReactNode; children: ReactNode }) {
  const { sessionId } = useViewer();
  const room = items.reduce((n, item) => n + itemLabel(item.id, sessionId).length + 3, 0);
  return (
    <div className="steps-line" style={{ '--chip-room': room } as CSSProperties}>
      {children}
      <div className="steps-chips">{chips}</div>
    </div>
  );
}

/** `bare` leaves the usage to the chip's tooltip, for chips that share a line with a step. */
function AssistantChips({ meta, bare = false }: { meta: Extract<UsfMessageMeta, { kind: 'assistant' }>; bare?: boolean }) {
  const { sessionId } = useViewer();
  return (
    <>
      {meta.items.map((item) => (
        <span key={item.id} className="chip-group">
          <InspectChip target={itemTarget(item, meta.turn.index)} label={itemLabel(item.id, sessionId)} facts={itemFacts(item)} />
          {!bare && item.type === 'assistant' && item.usage && (
            <>
              <span className="chip-meta">{formatTokens(item.usage.input)} in</span>
              <span className="chip-meta">{formatTokens(item.usage.output)} out</span>
            </>
          )}
        </span>
      ))}
    </>
  );
}

function SpecialItemView({ meta }: { meta: Extract<UsfMessageMeta, { kind: 'special' }> }) {
  const { item } = meta;
  switch (item.type) {
    case 'summary':
      return <SummaryView item={item} />;
    case 'system':
      return <SystemView item={item} />;
    case 'tool_result':
      return <OrphanResultView item={item} />;
    default:
      return null;
  }
}

function AssistantMessage() {
  const meta = useUsfMeta();
  const { mode, sessionId } = useViewer();
  if (!meta || meta.kind === 'user') return null;

  if (meta.kind === 'special') {
    const { item, turn } = meta;
    return (
      <MessagePrimitive.Root className={msgClass(mode === 'inspector' ? 'msg msg-special msg-steps' : 'msg msg-special', turn, item.state && 'rolled-back')} data-usf-items={item.id}>
        <TurnStrip turn={turn} />
        <RolledBackTag state={item.state} />
        {mode === 'inspector' ? (
          <StepsLine items={[item]} chips={<InspectChip target={itemTarget(item, turn.index)} label={itemLabel(item.id, sessionId)} />}>
            <div className="steps-flat"><SpecialItemView meta={meta} /></div>
          </StepsLine>
        ) : (
          <SpecialItemView meta={meta} />
        )}
      </MessagePrimitive.Root>
    );
  }

  const state = meta.items.find((it) => it.state)?.state;
  const stepsOnly = mode === 'inspector' && isStepsOnly(meta.items);
  return (
    <MessagePrimitive.Root
      className={msgClass(stepsOnly ? 'msg msg-assistant msg-steps' : 'msg msg-assistant', meta.turn, state && 'rolled-back')}
      data-usf-items={meta.items.map((it) => it.id).join(' ')}
    >
      <TurnStrip turn={meta.turn} />
      <RolledBackTag state={state} />
      {stepsOnly ? (
        <StepsLine items={meta.items} chips={<AssistantChips meta={meta} bare />}>
          <AssistantParts meta={meta} />
        </StepsLine>
      ) : (
        <>
          <AssistantParts meta={meta} />
          <div className="msg-foot">
            {mode === 'inspector' && <AssistantChips meta={meta} />}
            <CopyMessage />
          </div>
        </>
      )}
    </MessagePrimitive.Root>
  );
}

/** User and assistant message components, shared by the thread and every nested run thread. */
export const messageComponents = { UserMessage, AssistantMessage };
