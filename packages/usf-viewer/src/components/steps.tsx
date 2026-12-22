// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The pieces of an agent's process: thoughts, tool calls, nested subagent and
// workflow runs, compaction summaries and system events. They take USF values
// directly, so the same components render a top-level assistant message (via
// assistant-ui parts) and the items inside a nested run.

import { useState, type ReactNode } from 'react';
import type {
  UsfAgentRun,
  UsfItem,
  UsfOrphanToolResultItem,
  UsfRun,
  UsfSummaryItem,
  UsfSystemItem,
  UsfToolCallPart,
  UsfWorkflowRun,
} from '@obelisk/core/usf-interop';
import {
  ChevronRight,
  FileIcon,
  InfoIcon,
  RunIcon,
  TerminalIcon,
  ToolIcon,
} from '../icons.tsx';
import { CopyButton } from '../copy.tsx';
import { MarkdownText } from '../markdown.tsx';
import { contentText, formatDuration, summarizeToolCall, toolCommand } from '../usf-adapter.ts';
import { Disclosure, InspectChip } from './Disclosure.tsx';
import { useViewer } from './viewer-context.ts';

const OUTPUT_LIMIT = 40_000;

function clip(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  return `${text.slice(0, OUTPUT_LIMIT)}\n… ${(text.length - OUTPUT_LIMIT).toLocaleString()} more characters`;
}

function firstLine(text: string, max = 96): string {
  const line = text.trim().split('\n').find((l) => l.trim()) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function isFlatRecord(value: unknown): value is Record<string, string | number | boolean | null> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.length <= 8
    && entries.every(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v));
}

/** A block with a copy button that appears on hover. */
function Copyable({ text, className, children }: { text: string; className?: string; children: ReactNode }) {
  return (
    <div className={className ? `copyable ${className}` : 'copyable'}>
      {children}
      <CopyButton text={text} />
    </div>
  );
}

/** Trailing facts of a row, separated by space rather than punctuation. */
function Trail({ bits, error = false }: { bits: readonly string[]; error?: boolean }) {
  const shown = bits.filter(Boolean);
  if (shown.length === 0) return null;
  return (
    <span className={error ? 'row-trail is-err' : 'row-trail'}>
      {shown.map((bit) => <span key={bit}>{bit}</span>)}
    </span>
  );
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

function toolIcon(call: UsfToolCallPart) {
  if (call.runs?.length) return <RunIcon className="row-icon run-icon" />;
  if (toolCommand(call) !== undefined) return <TerminalIcon className="row-icon" />;
  const input = call.input as Record<string, unknown> | null;
  if (call.file || (input && typeof input === 'object' && typeof input.file_path === 'string')) {
    return <FileIcon className="row-icon" />;
  }
  return <ToolIcon className="row-icon" />;
}

export function ThinkingView({ text }: { text: string }) {
  return (
    <Disclosure label={<span className="thought-label">Thought<span className="thought-preview">{firstLine(text)}</span></span>} railClassName="thinking">
      <Copyable text={text}>{text}</Copyable>
    </Disclosure>
  );
}

export function ToolCallView({ call }: { call: UsfToolCallPart }) {
  const { mode } = useViewer();
  const failed = call.result?.error === true;
  const command = toolCommand(call);
  const fullOutput = call.result ? contentText(call.result.content) : '';
  const output = clip(fullOutput);
  const inputText = typeof call.input === 'string' ? call.input : JSON.stringify(call.input, null, 2) ?? '';
  const agents = call.runs?.filter((r) => r.kind === 'agent').length ?? 0;
  const workflows = (call.runs?.length ?? 0) - agents;

  const trail = failed
    ? <Trail bits={['Failed']} error />
    : agents || workflows
      ? <Trail bits={[agents ? plural(agents, 'subagent', 'subagents') : '', workflows ? plural(workflows, 'workflow', 'workflows') : '']} />
      : !call.result
        ? <Trail bits={['No result']} />
        : null;

  return (
    <Disclosure
      full
      icon={toolIcon(call)}
      label={<span className="row-label-mono">{summarizeToolCall(call)}</span>}
      trail={trail}
      extra={mode === 'inspector' ? (
        <InspectChip target={{ key: `call:${call.id}`, kind: call.name, id: call.id, payload: call }} label="JSON" />
      ) : undefined}
      railClassName="tool-detail"
    >
      <div className={failed ? 'term is-err' : 'term'}>
        {command !== undefined ? (
          <Copyable text={command}>
            <pre className="term-pre">{`$ ${command}`}</pre>
          </Copyable>
        ) : isFlatRecord(call.input) ? (
          <Copyable text={JSON.stringify(call.input, null, 2)}>
            <dl className="kv">
              {Object.entries(call.input).map(([k, v]) => (
                <div key={k} className="kv-row">
                  <dt>{k}</dt>
                  <dd>{String(v)}</dd>
                </div>
              ))}
            </dl>
          </Copyable>
        ) : (
          <Copyable text={inputText}>
            <pre className="term-pre">{inputText}</pre>
          </Copyable>
        )}
        {output && (
          <Copyable text={fullOutput} className="term-out">
            <pre className={failed ? 'term-pre is-err' : 'term-pre'}>{output}</pre>
          </Copyable>
        )}
      </div>
      {call.runs?.map((run) => <RunView key={run.id} run={run} />)}
    </Disclosure>
  );
}

function AgentRunView({ run }: { run: UsfAgentRun }) {
  const { mode } = useViewer();
  const label = run.name || run.label || run.description || 'Subagent';
  return (
    <Disclosure
      full
      icon={<RunIcon className="row-icon run-icon" />}
      label={label}
      trail={<Trail bits={[run.tool_calls ? plural(run.tool_calls, 'tool', 'tools') : '', formatDuration(run.duration_ms)]} />}
      extra={mode === 'inspector' ? (
        <InspectChip target={{ key: `run:${run.id}`, kind: 'Subagent', id: run.id, payload: run }} label="JSON" />
      ) : undefined}
      railClassName="rail rail-run"
    >
      {run.description && run.description !== label && <p className="run-task">{run.description}</p>}
      <NestedItems items={run.items} />
    </Disclosure>
  );
}

function WorkflowRunView({ run }: { run: UsfWorkflowRun }) {
  const { mode } = useViewer();
  const label = run.name || 'Workflow';
  const phases = new Map<string, UsfAgentRun[]>();
  for (const agent of run.agents) {
    const phase = agent.phase || '';
    phases.set(phase, [...(phases.get(phase) ?? []), agent]);
  }
  return (
    <Disclosure
      full
      icon={<RunIcon className="row-icon run-icon" />}
      label={label}
      trail={<Trail bits={[plural(run.agents.length, 'agent', 'agents'), formatDuration(run.duration_ms)]} />}
      extra={mode === 'inspector' ? (
        <InspectChip target={{ key: `run:${run.id}`, kind: 'Workflow', id: run.id, payload: run }} label="JSON" />
      ) : undefined}
      railClassName="rail rail-run"
    >
      {[...phases.entries()].map(([phase, agents]) => (
        <div key={phase || '_'} className="phase-group">
          {phase && phases.size > 0 && <div className="phase">{phase}</div>}
          {agents.map((agent) => <AgentRunView key={agent.id} run={agent} />)}
        </div>
      ))}
    </Disclosure>
  );
}

export function RunView({ run }: { run: UsfRun }) {
  return run.kind === 'agent' ? <AgentRunView run={run} /> : <WorkflowRunView run={run} />;
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

const SUMMARY_LABELS: Record<string, string> = {
  compaction: 'Earlier context summarized',
  recap: 'Recap',
};

export function SummaryView({ item }: { item: UsfSummaryItem }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="divider">
      <div className="divider-line">
        <button type="button" className="row" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <span className="row-label">{SUMMARY_LABELS[item.kind] ?? `${capitalize(item.kind)} summary`}</span>
          <ChevronRight className="chev" />
        </button>
      </div>
      {open && (
        <Copyable text={contentText(item.content)} className="divider-body">
          <MarkdownText text={contentText(item.content)} />
        </Copyable>
      )}
    </div>
  );
}

export function SystemView({ item }: { item: UsfSystemItem }) {
  const text = contentText(item.content);
  return (
    <Disclosure
      icon={<InfoIcon className="row-icon" />}
      label={<span className="thought-label">System {item.kind}<span className="thought-preview">{firstLine(text, 72)}</span></span>}
      railClassName="thinking"
    >
      <Copyable text={text}>{clip(text)}</Copyable>
    </Disclosure>
  );
}

export function OrphanResultView({ item }: { item: UsfOrphanToolResultItem }) {
  const failed = item.error === true;
  return (
    <Disclosure
      full
      icon={<TerminalIcon className="row-icon" />}
      label={<span className="thought-label">Tool output{item.file && <span className="thought-preview row-label-mono">{item.file}</span>}</span>}
      trail={failed ? <Trail bits={['Failed']} error /> : undefined}
      railClassName="tool-detail"
    >
      <div className={failed ? 'term is-err' : 'term'}>
        <Copyable text={contentText(item.content)}>
          <pre className={failed ? 'term-pre is-err' : 'term-pre'}>{clip(contentText(item.content))}</pre>
        </Copyable>
      </div>
    </Disclosure>
  );
}

/** Items inside a subagent or workflow agent, rendered with the top-level grammar. */
function NestedItems({ items }: { items: readonly UsfItem[] }) {
  const { mode } = useViewer();
  const visible = mode === 'reader' ? items.filter((it) => !it.state && it.type !== 'system') : items;
  return (
    <>
      {visible.map((item, i) => {
        const key = `${item.id}:${i}`;
        switch (item.type) {
          case 'user':
            return (
              <Copyable key={key} text={contentText(item.content)} className={item.state ? 'nested-prompt rolled-back' : 'nested-prompt'}>
                <MarkdownText text={contentText(item.content)} />
              </Copyable>
            );
          case 'assistant': {
            const parts = typeof item.content === 'string' ? [{ type: 'text' as const, text: item.content }] : item.content;
            return (
              <div key={key} className={item.state ? 'nested-turn rolled-back' : 'nested-turn'}>
                {parts.map((part, j) => {
                  if (part.type === 'reasoning') return part.text.trim() ? <ThinkingView key={j} text={part.text} /> : null;
                  if (part.type === 'text') return part.text.trim() ? <MarkdownText key={j} className="nested-text" text={part.text} /> : null;
                  return <ToolCallView key={j} call={part} />;
                })}
              </div>
            );
          }
          case 'summary':
            return <SummaryView key={key} item={item} />;
          case 'system':
            return <SystemView key={key} item={item} />;
          case 'run':
            return <RunView key={key} run={item.run} />;
          case 'tool_result':
            return <OrphanResultView key={key} item={item} />;
          default:
            return null;
        }
      })}
    </>
  );
}
