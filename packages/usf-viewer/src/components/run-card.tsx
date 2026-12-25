// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Subagents and workflows. In the thread a run is a title and a summary; its
// conversation, which can be longer than the one around it, opens in a window.
// A run opened from inside a window covers it exactly and adds a step to the
// path in the header, so any depth reads as one window.

import { useContext, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { UsfRun, UsfToolCallPart } from '@obelisk/core/usf-interop';
import { CopyButton } from '../copy.tsx';
import { CloseIcon, ExpandIcon, RunIcon } from '../icons.tsx';
import { MarkdownText } from '../markdown.tsx';
import { parseJsonBlock } from '../tool-render.ts';
import { toolShape } from '../tool-shapes.ts';
import { AGENT_TOOL, WORKFLOW_TOOL, closingText, formatDuration, runArgs, runSummary, summarizeToolCall, type RunArgs } from '../usf-adapter.ts';
import { RawJson, RawSwitch, ToolOutput, plural, resultText, type ToolPart } from './tool-card.tsx';
import { RunPathContext } from './viewer-context.ts';

/** Whether a tool-call part stands for a subagent or workflow rather than a plain tool. */
export function isRunPart(part: ToolPart, call: UsfToolCallPart | undefined): boolean {
  return part.toolName === AGENT_TOOL || part.toolName === WORKFLOW_TOOL || Boolean(call?.runs?.length);
}

function runTask(call: UsfToolCallPart): string | undefined {
  const shape = toolShape(call.name, call.input);
  if (shape.kind === 'task') return shape.prompt;
  return typeof call.input === 'string' ? call.input : undefined;
}

function runFacts(args: RunArgs): string[] {
  return [
    args.agents ? plural(args.agents, 'agent', 'agents') : '',
    args.toolCalls ? plural(args.toolCalls, 'tool', 'tools') : '',
    formatDuration(args.durationMs),
  ].filter(Boolean);
}

function RunResult({ text, failed }: { text: string; failed: boolean }) {
  if (failed || parseJsonBlock(text) !== undefined) {
    return <div className="run-output"><ToolOutput text={text} failed={failed} /></div>;
  }
  return (
    <div className="run-result copyable">
      <div className="run-note">Returned</div>
      <MarkdownText text={text} />
      <CopyButton text={text} label="Copy result" />
    </div>
  );
}

/**
 * A run's window content: the task as the prompt it was, the conversation,
 * then the result unless the conversation ended with it.
 * @internal Exported for tests.
 */
export function RunBody({ run, task, result, failed, nested }: { run?: UsfRun; task?: string; result?: string; failed: boolean; nested: ReactNode }) {
  return (
    <>
      {task && (
        <div className="run-task copyable">
          <div className="bubble"><div className="bubble-text">{task}</div></div>
        </div>
      )}
      <div className="run-thread">{nested}</div>
      {result?.trim() && result.trim() !== closingText(run) && <RunResult text={result} failed={failed} />}
    </>
  );
}

function RunWindow({ name, model, facts, raw: rawValue, onClose, children }: {
  name: string;
  model?: string;
  facts: ReactNode;
  raw: unknown;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [raw, setRaw] = useState(false);
  const above = useContext(RunPathContext);
  const path = [...above, { name, close: onClose }];

  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    // Closing before the element goes away hands focus back to the row.
    return () => dialog?.close();
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  return (
    <dialog
      ref={ref}
      className={above.length ? 'run-window is-nested' : 'run-window'}
      aria-label={name}
      onKeyDown={onKeyDown}
      onClose={(event) => {
        // The browser can close a dialog on its own; keep the state in step.
        if (event.target === event.currentTarget && !event.currentTarget.open) onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) path[0].close();
      }}
    >
      <div className="run-frame">
        <header className="run-head">
          <RunIcon className="row-icon run-icon" />
          <nav className="run-path" aria-label="Runs">
            {above.map((level, i) => (
              <span key={i} className="run-crumb">
                <button type="button" title={`Back to ${level.name}`} onClick={() => path[i + 1].close()}>{level.name}</button>
                <span aria-hidden="true">/</span>
              </span>
            ))}
            <h2>{name}</h2>
            {model && <span className="tool-scope">{model}</span>}
          </nav>
          <span className="row-trail">{facts}</span>
          <button type="button" className="run-close" aria-label="Close" title="Close" onClick={() => path[0].close()}>
            <CloseIcon />
          </button>
        </header>
        <div className="run-scroll" tabIndex={-1}>
          <div className="run-column">
            {raw ? <div className="run-output"><RawJson value={rawValue} /></div> : (
              <RunPathContext.Provider value={path}>{children}</RunPathContext.Provider>
            )}
          </div>
        </div>
        <RawSwitch raw={raw} onRaw={setRaw} />
      </div>
    </dialog>
  );
}

/**
 * Renders the tool-call part of a subagent or workflow. `nested` is the part's
 * nested thread (`MessagePartPrimitive.Messages`), supplied by the message
 * component so the same message components render every level. `run` is the run
 * behind a synthetic part.
 */
export function RunCard({ part, call, run, nested }: { part: ToolPart; call?: UsfToolCallPart; run?: UsfRun; nested: ReactNode }) {
  const [open, setOpen] = useState(false);
  const runs = call?.runs ?? [];
  const only = call ? (runs.length === 1 ? runs[0] : undefined) : run;
  const args: RunArgs = !call ? (part.args as RunArgs) : only ? runArgs(only) : { name: summarizeToolCall(call) };
  const rawTask = call ? runTask(call) : args.description;
  const task = rawTask?.trim() === args.name.trim() ? undefined : rawTask;
  const result = resultText(part);
  const failed = part.isError === true || args.status === 'failed' || args.status === 'error';
  const told = runSummary(only, result, task);
  const summary = told === args.name ? undefined : told;
  const facts = (
    <>
      {failed && <span className="is-err">Failed</span>}
      {(runs.length > 1 ? [plural(runs.length, 'run', 'runs')] : runFacts(args)).map((fact) => <span key={fact}>{fact}</span>)}
    </>
  );
  return (
    <div className="run">
      {args.phaseStart && args.phase && <div className="phase">{args.phase}</div>}
      <button type="button" className="run-card" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <RunIcon className="row-icon run-icon" />
        <span className="run-line">
          <span className="run-name">{args.name}</span>
          {args.model && <span className="tool-scope">{args.model}</span>}
          <span className="row-trail">{facts}</span>
        </span>
        <ExpandIcon className="run-open" />
        {summary && <span className={part.isError ? 'run-summary is-err' : 'run-summary'}>{summary}</span>}
      </button>
      {open && (
        <RunWindow name={args.name} model={args.model} facts={facts} raw={call ?? run} onClose={() => setOpen(false)}>
          <RunBody run={only} task={task} result={result} failed={part.isError === true} nested={nested} />
        </RunWindow>
      )}
    </div>
  );
}
