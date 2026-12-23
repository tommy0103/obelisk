// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Tool calls, rendered from assistant-ui tool-call parts. A call is a row;
// opening it adds one block of a single tone under the row. What the tool was
// given leads in full ink, what it gave back follows below a short rule in a
// quieter one, and nothing the row already says is repeated. Subagents and
// workflows are in run-card.tsx.

import { useId, useMemo, useState, type ReactNode } from 'react';
import type { UsfToolCallPart } from '@obelisk/core/usf-interop';
import { CopyButton } from '../copy.tsx';
import { ChevronRight, CodeIcon, FileIcon, FolderIcon, GlobeIcon, ListIcon, PencilIcon, SearchIcon, SpeechIcon, TerminalIcon, ToolIcon } from '../icons.tsx';
import { summarizeToolCall } from '../usf-adapter.ts';
import { cleanOutput, type CleanOutput } from '../tool-output.ts';
import { diffStat, matchGroups, numberedLines, parseJsonBlock, type DiffLine, type NumberedLine } from '../tool-render.ts';
import { diffFiles, liftDiffFile, mcpName, shortCommand, todoItems, toolShape, type TodoItem, type ToolShape } from '../tool-shapes.ts';

/** The fields of an assistant-ui tool-call part this card reads. */
export interface ToolPart {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args?: unknown;
  readonly result?: unknown;
  readonly isError?: boolean;
}

const PREVIEW_LINES = 20;
const TEXT_LIMIT = 60_000;

function clipText(text: string): string {
  return text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT)}\n… ${(text.length - TEXT_LIMIT).toLocaleString()} more characters`;
}

export function plural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

// ── The surface ────────────────────────────────────────────────────────────

/** A row that opens a block under it. The row only opens and closes; the raw JSON switch is in the block. */
function Fold({
  icon,
  label,
  trail,
  raw: rawValue,
  children,
}: {
  icon: ReactNode;
  label: (open: boolean) => ReactNode;
  trail?: ReactNode;
  raw?: unknown;
  children: () => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState(false);
  const bodyId = useId();
  return (
    <div className={open ? 'tool is-open' : 'tool'}>
      <button type="button" className="row row-full" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
        {icon}
        <span className="row-label">{label(open)}</span>
        {trail && <span className="row-trail">{trail}</span>}
        <ChevronRight className="chev" />
      </button>
      {open && (
        <div id={bodyId} className="tool-body">
          {raw ? <RawJson value={rawValue} /> : children()}
          {rawValue !== undefined && <RawSwitch raw={raw} onRaw={setRaw} />}
        </div>
      )}
    </div>
  );
}

/** Swaps a block between its rendering and the JSON it came from. */
export function RawSwitch({ raw, onRaw }: { raw: boolean; onRaw: (raw: boolean) => void }) {
  return (
    <button
      type="button"
      className={raw ? 'raw-switch is-raw' : 'raw-switch'}
      title={raw ? 'Back to rendered' : 'View raw JSON'}
      onClick={() => onRaw(!raw)}
    >
      {raw ? 'Rendered' : 'JSON'}
    </button>
  );
}

export function RawJson({ value }: { value: unknown }) {
  return <Band tone="out" copy={JSON.stringify(value, null, 2)}><JsonBlock value={value} /></Band>;
}

/** One full-width band of a tool's body: what went in, or what came out. */
function Band({ tone, label, copy, children }: { tone: 'in' | 'out' | 'err'; label?: string; copy: string; children: ReactNode }) {
  return (
    <div className={`band band-${tone} copyable`}>
      {label && <div className="band-label">{label}</div>}
      {children}
      <CopyButton text={copy} label={tone === 'in' ? 'Copy input' : 'Copy output'} />
    </div>
  );
}

// ── Text, code and JSON ────────────────────────────────────────────────────

/** Shows the first lines of a long list and a button for the rest. */
function Clamped<T>({ lines, children }: { lines: readonly T[]; children: (shown: readonly T[]) => ReactNode }) {
  const [all, setAll] = useState(false);
  // A handful of extra lines is shorter than the button that would hide them.
  const long = lines.length > PREVIEW_LINES + 4;
  return (
    <>
      <pre className={all ? 'tool-code is-all' : 'tool-code'}>{children(long && !all ? lines.slice(0, PREVIEW_LINES) : lines)}</pre>
      {long && (
        <button type="button" className="tool-more" onClick={() => setAll((v) => !v)}>
          {all ? 'Show less' : `Show all ${lines.length.toLocaleString()} lines`}
        </button>
      )}
    </>
  );
}

function TextLines({ text }: { text: string }) {
  return <Clamped lines={clipText(text).split('\n')}>{(shown) => shown.join('\n') || ' '}</Clamped>;
}

function Numbered({ lines }: { lines: readonly NumberedLine[] }) {
  return (
    <Clamped lines={lines}>
      {(shown) => shown.map((line, i) => (
        <span key={i} className="n-line">
          <span className="n-no" aria-hidden="true">{line.no ?? ''}</span>
          {line.text || ' '}
        </span>
      ))}
    </Clamped>
  );
}

/** Keys, strings and numbers of printed JSON tinted; built from React text nodes only. */
function tintJson(text: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (match.index > last) tokens.push(text.slice(last, match.index));
    if (match[1]) {
      tokens.push(<span key={match.index} className={match[2] ? 'j-key' : 'j-str'}>{match[1]}</span>);
      if (match[2]) tokens.push(match[2]);
    } else if (match[3]) {
      tokens.push(<span key={match.index} className="j-lit">{match[3]}</span>);
    } else {
      tokens.push(<span key={match.index} className="j-num">{match[4]}</span>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) tokens.push(text.slice(last));
  return tokens;
}

function JsonBlock({ value }: { value: unknown }) {
  const text = clipText(JSON.stringify(value, null, 2) ?? String(value));
  return <Clamped lines={text.split('\n')}>{(shown) => tintJson(shown.join('\n'))}</Clamped>;
}

const DIFF_CLASS = { '+': 'd-line d-add', '-': 'd-line d-del', ' ': 'd-line', '@': 'd-line d-hunk' } as const;

function Diff({ lines }: { lines: readonly DiffLine[] }) {
  // A bare `@@` right under a file name separates nothing.
  const drawn = lines.filter((line, i) => line.text !== '@@' || line.sign !== '@' || lines[i - 1]?.sign !== '@');
  return (
    <Clamped lines={drawn}>
      {(shown) => shown.map((line, i) => (
        <span key={i} className={DIFF_CLASS[line.sign]}>
          {line.sign !== '@' && <span className="d-sign">{line.sign}</span>}
          {line.text || ' '}
        </span>
      ))}
    </Clamped>
  );
}

function diffText(lines: readonly DiffLine[]): string {
  return lines.map((l) => (l.sign === '@' ? l.text : `${l.sign}${l.text}`)).join('\n');
}

/** A path that gives way from its root, so the file name and nearest folders stay readable. */
function Path({ path }: { path: string }) {
  const cut = path.replace(/\/+$/, '').lastIndexOf('/') + 1;
  return (
    <span className="path" title={path}>
      {cut > 0 && <span className="path-dir"><bdi dir="ltr">{path.slice(0, cut)}</bdi></span>}
      <span className="path-base">{path.slice(cut)}</span>
    </span>
  );
}

// ── Tool calls ─────────────────────────────────────────────────────────────

const SHAPE_ICONS = {
  shell: TerminalIcon,
  code: CodeIcon,
  calls: TerminalIcon,
  read: FileIcon,
  list: FolderIcon,
  write: PencilIcon,
  edit: PencilIcon,
  file: FileIcon,
  search: SearchIcon,
  fetch: GlobeIcon,
  todo: ListIcon,
  ask: SpeechIcon,
  message: SpeechIcon,
  task: ToolIcon,
  note: ToolIcon,
  generic: ToolIcon,
} as const;

const firstLine = (text: string): string => text.trim().split('\n')[0];

/** The first line of a program that does something. */
function codeGist(code: string): string {
  const lines = code.split('\n').map((l) => l.trim());
  return lines.find((l) => l && !/^(\/\/|#|\/\*|\*|import |from |['"]use )/.test(l)) ?? firstLine(code);
}

/** What a closed row says next to the tool's name, for calls that have no path, pattern or address. */
function gist(shape: ToolShape, name: string, call?: UsfToolCallPart): string {
  switch (shape.kind) {
    case 'code': return shape.about ?? shape.lead ?? codeGist(shape.code);
    case 'todo': {
      const now = shape.items.find((item) => item.status === 'active');
      return now?.text ?? shape.about ?? plural(shape.items.filter((item) => item.status !== 'heading').length, 'item', 'items');
    }
    case 'ask': return shape.questions[0].text;
    case 'message': return firstLine(shape.text);
    case 'task': return shape.about ?? firstLine(shape.prompt);
    default: {
      const summary = call ? summarizeToolCall(shape.kind === 'generic' && shape.input !== undefined ? { ...call, name, input: shape.input } : call) : name;
      return summary.startsWith(`${name} `) ? summary.slice(name.length + 1) : summary === name ? '' : summary;
    }
  }
}

function ToolLabel({ shape, name: called, call, open, told }: { shape: ToolShape; name: string; call?: UsfToolCallPart; open: boolean; told?: string }) {
  const mcp = mcpName(shape.name ?? called);
  const server = shape.server ?? mcp?.server;
  const tool = (
    <>
      <span className="tool-name">{mcp?.tool ?? shape.name ?? called}</span>
      {server && <span className="tool-scope">{server}</span>}
    </>
  );
  switch (shape.kind) {
    case 'shell':
      // What the agent said it was doing reads better than the command, which is in the body.
      if (open) return <>{tool}{shape.about && <span className="tool-gist">{shape.about}</span>}</>;
      return shape.about ? <span className="tool-about">{shape.about}</span> : <span className="tool-target">{shortCommand(shape.command)}</span>;
    case 'calls':
      if (open) return <>{tool}<span className="tool-gist">{plural(shape.calls.length, 'call', 'calls')}</span></>;
      return (
        <>
          <ToolLabel shape={shape.calls[0]} name={shape.calls[0].name} call={call} open={false} />
          <span className="tool-scope tool-rest">+ {plural(shape.calls.length - 1, 'call', 'calls')}</span>
        </>
      );
    case 'read':
    case 'list':
    case 'file':
    case 'write':
    case 'edit': {
      const files = shape.kind === 'edit' && !shape.path ? diffFiles(shape.diff) : [];
      const path = shape.path ?? files[0] ?? call?.file;
      return <>{tool}{path && <Path path={path} />}{files.length > 1 && <span className="tool-scope tool-rest">{plural(files.length, 'file', 'files')}</span>}</>;
    }
    case 'search':
      return (
        <>
          {tool}
          <span className="tool-target">{shape.pattern}</span>
          {shape.scope && <span className="tool-scope">in {shape.scope}</span>}
        </>
      );
    case 'fetch':
      return <>{tool}<span className="tool-target">{shape.url}</span></>;
    case 'note':
      return <>{tool}{shape.about && <span className="tool-gist">{shape.about}</span>}</>;
    case 'message':
      return <>{tool}{shape.to && <span className="tool-scope">to {shape.to}</span>}{!open && <span className="tool-gist">{gist(shape, called, call)}</span>}</>;
    default: {
      // Open, only words the body does not have stay in the row.
      const text = !open ? gist(shape, called, call) || told : shape.kind === 'generic' || shape.kind === 'ask' ? '' : shape.about;
      return <>{tool}{text && <span className="tool-gist">{text}</span>}</>;
    }
  }
}

function ToolTrail({ shape, failed, output }: { shape: ToolShape; failed: boolean; output?: CleanOutput }) {
  if (output?.exitCode) return <span className="is-err">Exit {output.exitCode}</span>;
  if (failed) return <span className="is-err">Failed</span>;
  if (!output) return <span>No result</span>;
  if (output.running) return <span>Still running</span>;
  if (shape.kind === 'read') {
    if (shape.also?.length) return <span>{plural(shape.also.length + 1, 'file', 'files')}</span>;
    const range = shape.range ?? output.range;
    return range && <span>{range}</span>;
  }
  if (shape.kind === 'write') {
    const lines = shape.content.replace(/\n$/, '').split('\n').length;
    return shape.mode === 'append' ? <span className="stat-add">+{lines}</span> : <span>{plural(lines, 'line', 'lines')}</span>;
  }
  if (shape.kind === 'edit' && !shape.uncounted) {
    const { added, removed } = diffStat(shape.diff);
    return (
      <>
        {added > 0 && <span className="stat-add">+{added}</span>}
        {removed > 0 && <span className="stat-del">−{removed}</span>}
      </>
    );
  }
  if (shape.kind === 'todo') {
    const items = shape.items.filter((item) => item.status !== 'heading');
    return items.length > 0 && <span>{items.filter((item) => item.status === 'done').length} of {items.length} done</span>;
  }
  return undefined;
}

const TODO_WORD = { pending: 'To do', active: 'In progress', done: 'Done', dropped: 'Dropped' } as const;

function TodoList({ items }: { items: readonly TodoItem[] }) {
  return (
    <ul className="todo">
      {items.map((item, i) => (
        <li key={i} className={`todo-${item.status}`}>
          {item.status !== 'heading' && <span className="todo-mark" role="img" aria-label={TODO_WORD[item.status]} />}
          <span>{item.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** Arguments the rendering has no place for: short ones on a line, long ones as JSON. */
function Extras({ shape }: { shape: ToolShape }) {
  const entries = Object.entries(shape.rest ?? {});
  const words = entries.map(([key, value]) => (value === true ? key : `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`));
  const short = words.filter((word) => word.length <= 120 && !word.includes('\n'));
  if (shape.kind === 'shell' && shape.cwd) short.unshift(`in ${shape.cwd}`);
  const long = entries.filter((_, i) => words[i].length > 120 || words[i].includes('\n'));
  return (
    <>
      {short.length > 0 && <div className="tool-extra">{short.map((word, i) => <span key={i}>{word}</span>)}</div>}
      {long.length > 0 && <JsonBlock value={Object.fromEntries(long)} />}
    </>
  );
}

function hasExtras(shape: ToolShape): boolean {
  return Boolean(shape.rest) || (shape.kind === 'shell' && Boolean(shape.cwd));
}

/** What the call was given, as text to copy and as it is drawn; nothing when the row says it all. */
function inputView(shape: ToolShape, input: unknown): { copy: string; label?: string; body: ReactNode } | undefined {
  const prose = (text: string) => ({ copy: text, body: <div className="prose">{text}</div> });
  switch (shape.kind) {
    case 'calls':
    case 'list':
    case 'file':
    case 'search':
      return undefined;
    case 'read':
      return shape.also?.length ? { copy: [shape.path, ...shape.also].join('\n'), body: <TextLines text={[shape.path, ...shape.also].join('\n')} /> } : undefined;
    case 'shell':
      return {
        copy: shape.command,
        body: (
          <Clamped lines={clipText(shape.command).split('\n')}>
            {(shown) => <><span className="prompt" aria-hidden="true">$</span>{shown.join('\n')}</>}
          </Clamped>
        ),
      };
    case 'code':
      return { copy: shape.code, body: <>{shape.why && <div className="prose is-quiet">{shape.why}</div>}<TextLines text={shape.code} /></> };
    case 'write':
      return { copy: shape.content, body: <TextLines text={shape.content.replace(/\n$/, '')} /> };
    case 'edit':
      return { copy: diffText(shape.diff), body: <Diff lines={shape.diff} /> };
    case 'fetch': {
      const text = [...(shape.also ?? []), shape.prompt].filter(Boolean).join('\n');
      return text ? prose(text) : undefined;
    }
    case 'todo':
      return shape.items.length ? { copy: shape.items.map((item) => item.text).join('\n'), body: <TodoList items={shape.items} /> } : undefined;
    case 'ask':
      return {
        copy: shape.questions.map((q) => [q.text, ...q.options.map((o) => `- ${o.label}`)].join('\n')).join('\n\n'),
        body: shape.questions.map((question, i) => (
          <div key={i} className="ask">
            <p>{question.text}</p>
            {question.options.length > 0 && (
              <ul>{question.options.map((option, k) => <li key={k}>{option.label}{option.detail && <span>{option.detail}</span>}</li>)}</ul>
            )}
          </div>
        )),
      };
    case 'task':
      return prose(shape.prompt);
    case 'message':
      return prose(shape.text);
    case 'note':
      return shape.text ? prose(shape.text) : undefined;
    case 'generic': {
      const value = shape.input ?? input;
      const empty = value === undefined || value === null || (typeof value === 'object' && Object.keys(value).length === 0);
      if (empty) return undefined;
      return typeof value === 'string'
        ? { label: 'Input', copy: value, body: <TextLines text={value} /> }
        : { label: 'Input', copy: JSON.stringify(value, null, 2), body: <JsonBlock value={value} /> };
    }
  }
}

function ToolInput({ shape, input }: { shape: ToolShape; input: unknown }) {
  const view = inputView(shape, input);
  if (!view && !hasExtras(shape)) return null;
  return (
    <Band tone="in" label={view?.label} copy={view?.copy ?? JSON.stringify(shape.rest, null, 2)}>
      {view?.body}
      <Extras shape={shape} />
    </Band>
  );
}

/** The list a to-do tool answers with, when the call itself did not carry one. */
function answeredTodos(shape: ToolShape | undefined, json: unknown): TodoItem[] | undefined {
  if (shape?.kind !== 'todo' || shape.items.length || !json || typeof json !== 'object') return undefined;
  return todoItems(Array.isArray(json) ? json : (json as { todos?: unknown }).todos);
}

export function ToolOutput({ text, shape, failed }: { text: string; shape?: ToolShape; failed: boolean }) {
  const label = shape?.kind === 'generic' ? (failed ? 'Error' : 'Output') : undefined;
  let body: ReactNode;
  if (!text.trim()) {
    body = <div className="prose is-quiet">No output</div>;
  } else if (failed) {
    body = <TextLines text={text} />;
  } else {
    const numbered = shape?.kind === 'read' ? numberedLines(clipText(text)) : undefined;
    const groups = shape?.kind === 'search' ? matchGroups(clipText(text)) : undefined;
    const json = numbered || groups ? undefined : parseJsonBlock(text);
    const todos = answeredTodos(shape, json);
    if (todos) body = <TodoList items={todos} />;
    else if (numbered) body = <Numbered lines={numbered} />;
    else if (groups) {
      body = groups.map((group, i) => (
        <div key={i} className="match-group">
          {group.path && <div className="match-file"><Path path={group.path} /></div>}
          {group.lines.some((line) => line.no !== undefined)
            ? <Numbered lines={group.lines} />
            : <TextLines text={group.lines.map((line) => line.text).join('\n')} />}
        </div>
      ));
    } else if (json !== undefined) body = <JsonBlock value={json} />;
    else body = <TextLines text={text} />;
  }
  return <Band tone={failed ? 'err' : 'out'} label={label} copy={text}>{body}</Band>;
}

export function resultText(part: ToolPart): string | undefined {
  if (part.result === undefined || part.result === null) return undefined;
  return typeof part.result === 'string' ? part.result : JSON.stringify(part.result, null, 2);
}

/**
 * The opened body of a tool call.
 * @internal Exported for tests.
 */
export function ToolBody({ shape, input, output, failed }: { shape: ToolShape; input: unknown; output?: CleanOutput; failed: boolean }) {
  // A change that worked answers "OK"; the change above already says so.
  if (shape.kind === 'calls') {
    // Each call with what it printed, when the program printed one thing per call.
    const parts = output?.parts?.length === shape.calls.length ? output.parts : undefined;
    return (
      <>
        {shape.calls.map((one, i) => (
          <div key={i} className="call">
            {one.kind !== 'shell' && <div className="call-head tool-label"><ToolLabel shape={one} name={one.name} open /></div>}
            <ToolBody shape={one} input={undefined} output={parts?.[i]} failed={failed} />
          </div>
        ))}
        {!parts && output && <ToolOutput text={output.text} failed={failed} />}
      </>
    );
  }
  const bare = !failed && /^(edit|write|todo|note)$/.test(shape.kind) && /^\s*(ok|done|success|\{\})[.!]?\s*$/i.test(output?.text ?? '');
  return (
    <>
      <ToolInput shape={shape} input={input} />
      {output !== undefined && !bare && <ToolOutput text={output.text} shape={shape} failed={failed} />}
    </>
  );
}

export function ToolCallCard({ part, call }: { part: ToolPart; call?: UsfToolCallPart }) {
  const input = call ? call.input : part.args;
  const shape = useMemo(() => liftDiffFile(toolShape(part.toolName, input)), [part.toolName, input]);
  const result = resultText(part);
  const output = useMemo(() => (result === undefined ? undefined : cleanOutput(result)), [result]);
  const failed = part.isError === true;
  const lead = shape.kind === 'calls' ? shape.calls[0] : shape;
  const Icon = lead.kind === 'search' && lead.web ? GlobeIcon : SHAPE_ICONS[lead.kind];
  // A call whose arguments say nothing readable is named by its answer, when that is one line.
  const told = output && /^[^\s[{<][^\n]{0,160}$/.test(output.text.trim()) ? output.text.trim() : undefined;
  return (
    <Fold
      icon={<Icon className="row-icon" />}
      label={(open) => <span className="tool-label"><ToolLabel shape={shape} name={part.toolName} call={call} open={open} told={told} /></span>}
      trail={<ToolTrail shape={shape} failed={failed} output={output} />}
      raw={call ?? part}
    >
      {() => <ToolBody shape={shape} input={input} output={output} failed={failed} />}
    </Fold>
  );
}

/** Tool output whose call is not in the trace: the same surface with only the result. */
export function OrphanOutputCard({ text, file, failed }: { text: string; file?: string; failed: boolean }) {
  return (
    <Fold
      icon={<ToolIcon className="row-icon" />}
      label={() => <span className="tool-label"><span className="tool-name">Tool output</span>{file && <Path path={file} />}</span>}
      trail={failed ? <span className="is-err">Failed</span> : undefined}
    >
      {() => <ToolOutput text={cleanOutput(text).text} failed={failed} />}
    </Fold>
  );
}
