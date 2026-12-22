// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The pieces of an agent's process: thoughts, tool calls, nested subagent and
// workflow runs, compaction summaries and system events. They take USF values
// directly, so the same components render a top-level assistant message (via
// assistant-ui parts) and the items inside a nested run.

import { useState } from 'react';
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
  BranchIcon,
  ChevronRight,
  FileIcon,
  SparkIcon,
  TerminalIcon,
  ToolIcon,
} from '../icons.tsx';
import { MarkdownText } from '../markdown.tsx';
import { contentText, formatDuration, formatTokens, summarizeToolCall, toolCommand } from '../usf-adapter.ts';
import { Disclosure, InspectChip } from './Disclosure.tsx';
import { useViewer } from './viewer-context.ts';

const OUTPUT_LIMIT = 40_000;

function clip(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  return `${text.slice(0, OUTPUT_LIMIT)}\n… ${(text.length - OUTPUT_LIMIT).toLocaleString()} more characters (full text in Inspector)`;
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

function toolIcon(call: UsfToolCallPart) {
  if (call.runs?.length) return <BranchIcon className="row-icon" />;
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
      {text}
    </Disclosure>
  );
}

export function ToolCallView({ call }: { call: UsfToolCallPart }) {
  const { mode } = useViewer();
  const failed = call.result?.error === true;
  const command = toolCommand(call);
  const output = call.result ? clip(contentText(call.result.content)) : '';
  const agents = call.runs?.filter((r) => r.kind === 'agent').length ?? 0;
  const workflows = (call.runs?.length ?? 0) - agents;
  const runLabel = [
    agents ? (agents === 1 ? '1 subagent' : `${agents} subagents`) : '',
    workflows ? (workflows === 1 ? '1 workflow' : `${workflows} workflows`) : '',
  ].filter(Boolean).join(' · ');

  const trail = failed
    ? <span className="row-trail is-err">Failed</span>
    : runLabel
      ? <span className="row-trail">{runLabel}</span>
      : !call.result
        ? <span className="row-trail">No result</span>
        : null;

  return (
    <Disclosure
      full
      icon={toolIcon(call)}
      label={<span className="row-label-mono">{summarizeToolCall(call)}</span>}
      trail={trail}
      extra={mode === 'inspector' ? (
        <InspectChip
          target={{
            key: `call:${call.id}`,
            title: `${call.name} call`,
            facts: [
              ['Tool', call.name],
              ['Call ID', call.id],
              ['Status', failed ? 'error' : call.result ? 'ok' : 'no result'],
              ...(call.file ? [['File', call.file] as const] : []),
            ],
            payload: call,
          }}
          label="JSON"
        />
      ) : undefined}
      railClassName="tool-detail"
    >
      <div className={failed ? 'term is-err' : 'term'}>
        {mode === 'inspector' && (
          <div className="term-head">
            <span>{call.name}</span>
            <span>{call.id}</span>
          </div>
        )}
        {command !== undefined ? (
          <pre className="term-pre">{`$ ${command}`}</pre>
        ) : isFlatRecord(call.input) ? (
          <dl className="kv">
            {Object.entries(call.input).map(([k, v]) => (
              <div key={k} className="kv-row">
                <dt>{k}</dt>
                <dd>{String(v)}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <pre className="term-pre">{typeof call.input === 'string' ? call.input : JSON.stringify(call.input, null, 2)}</pre>
        )}
        {output && <pre className={failed ? 'term-pre is-err' : 'term-pre'}>{output}</pre>}
      </div>
      {call.runs?.map((run) => <RunView key={run.id} run={run} />)}
    </Disclosure>
  );
}

function runFacts(run: UsfRun): (readonly [string, string])[] {
  const facts: (readonly [string, string])[] = [
    ['Kind', run.kind === 'agent' ? 'Subagent' : 'Workflow'],
    ['ID', run.id],
  ];
  if (run.kind === 'agent' && run.model) facts.push(['Model', run.model]);
  if (run.status) facts.push(['Status', run.status]);
  if (run.duration_ms !== undefined) facts.push(['Duration', formatDuration(run.duration_ms)]);
  if (run.tokens !== undefined) facts.push(['Tokens', formatTokens(run.tokens)]);
  return facts;
}

function AgentRunView({ run }: { run: UsfAgentRun }) {
  const { mode } = useViewer();
  const label = run.name || run.label || run.description || 'Subagent';
  const bits = [formatDuration(run.duration_ms), run.tool_calls ? `${run.tool_calls} tools` : ''].filter(Boolean);
  return (
    <Disclosure
      full
      icon={<BranchIcon className="row-icon run-icon" />}
      label={label}
      trail={bits.length ? <span className="row-trail">{bits.join(' · ')}</span> : undefined}
      extra={mode === 'inspector' ? (
        <InspectChip target={{ key: `run:${run.id}`, title: label, facts: runFacts(run), payload: run }} label="JSON" />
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
  const bits = [
    run.agents.length === 1 ? '1 agent' : `${run.agents.length} agents`,
    formatDuration(run.duration_ms),
  ].filter(Boolean);
  return (
    <Disclosure
      full
      icon={<BranchIcon className="row-icon run-icon" />}
      label={label}
      trail={<span className="row-trail">{bits.join(' · ')}</span>}
      extra={mode === 'inspector' ? (
        <InspectChip target={{ key: `run:${run.id}`, title: label, facts: runFacts(run), payload: run }} label="JSON" />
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
          <span className="row-label">{SUMMARY_LABELS[item.kind] ?? `Summary · ${item.kind}`}</span>
          <ChevronRight className="chev" />
        </button>
      </div>
      {open && (
        <div className="divider-body">
          <MarkdownText text={contentText(item.content)} />
        </div>
      )}
    </div>
  );
}

export function SystemView({ item }: { item: UsfSystemItem }) {
  const text = contentText(item.content);
  return (
    <Disclosure
      icon={<SparkIcon className="row-icon" />}
      label={<span className="thought-label">System · {item.kind}<span className="thought-preview">{firstLine(text, 72)}</span></span>}
      railClassName="thinking"
    >
      {clip(text)}
    </Disclosure>
  );
}

export function OrphanResultView({ item }: { item: UsfOrphanToolResultItem }) {
  const failed = item.error === true;
  return (
    <Disclosure
      full
      icon={<TerminalIcon className="row-icon" />}
      label={<span className="row-label-mono">{item.file ? `Tool output · ${item.file}` : 'Tool output'}</span>}
      trail={failed ? <span className="row-trail is-err">Failed</span> : undefined}
      railClassName="tool-detail"
    >
      <div className={failed ? 'term is-err' : 'term'}>
        <pre className={failed ? 'term-pre is-err' : 'term-pre'}>{clip(contentText(item.content))}</pre>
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
              <div key={key} className={item.state ? 'nested-prompt rolled-back' : 'nested-prompt'}>
                <MarkdownText text={contentText(item.content)} />
              </div>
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
