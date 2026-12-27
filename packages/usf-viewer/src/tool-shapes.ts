// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// What a tool call does, from its name and input. Every harness names its
// tools and arguments its own way: a shell command is `Bash {command}` in
// Claude Code, `run_command {CommandLine}` in Antigravity and `exec_command
// {cmd}` in Codex. `TOOLS` maps the names each supported harness uses to one
// reader per action, and a reader accepts every spelling of its arguments.
//
// The same name can mean two things (`exec` is a JavaScript program in Codex
// and a shell command in Devin; `task` is a subagent in OpenCode and a to-do
// list in Kiro CLI 2), so a reader answers only when the arguments fit. A name
// not listed, or arguments no reader accepts, fall back to `guess()`.
//
// tests/usf-viewer.test.mjs has the calls of each harness and their sources.

import { programCalls } from './codex-program.ts';
import { anchoredLines, diffLines, isPatch, patchLines, type DiffLine } from './tool-render.ts';

type Obj = Record<string, unknown>;

export interface TodoItem {
  readonly text: string;
  readonly status: 'pending' | 'active' | 'done' | 'dropped' | 'heading';
}

export interface Question {
  readonly text: string;
  readonly options: readonly { readonly label: string; readonly detail?: string }[];
}

type Action =
  | { readonly kind: 'shell'; readonly command: string; readonly cwd?: string; readonly about?: string }
  | { readonly kind: 'code'; readonly code: string; readonly about?: string; readonly why?: string; readonly lead?: string }
  | { readonly kind: 'calls'; readonly calls: readonly NamedShape[] }
  | { readonly kind: 'read'; readonly path: string; readonly range?: string; readonly also?: readonly string[] }
  | { readonly kind: 'list'; readonly path: string }
  | { readonly kind: 'write'; readonly path: string; readonly content: string; readonly mode?: 'append' | 'part' }
  | { readonly kind: 'edit'; readonly path?: string; readonly diff: readonly DiffLine[]; readonly uncounted?: true }
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'search'; readonly pattern: string; readonly scope?: string; readonly web?: true }
  | { readonly kind: 'fetch'; readonly url: string; readonly prompt?: string; readonly also?: readonly string[] }
  | { readonly kind: 'todo'; readonly items: readonly TodoItem[]; readonly about?: string }
  | { readonly kind: 'ask'; readonly questions: readonly Question[] }
  | { readonly kind: 'task'; readonly prompt: string; readonly about?: string }
  | { readonly kind: 'message'; readonly text: string; readonly to?: string }
  | { readonly kind: 'note'; readonly about: string; readonly text?: string }
  | { readonly kind: 'generic'; readonly input?: unknown };

export type ToolShape = Action & {
  /** The tool behind a wrapper such as `call_mcp_tool` or a one-call Codex program. */
  readonly name?: string;
  readonly server?: string;
  /** Arguments the card does not otherwise show. */
  readonly rest?: Obj;
};

export type NamedShape = ToolShape & { readonly name: string };

const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const squash = (name: string): string => name.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

/** Limits and timeouts: they shape how a call runs, not what it does. The raw JSON still has them. */
const PLUMBING = new Set([
  'timeout', 'timeoutms', 'timeoutseconds', 'yieldtimems', 'maxoutputtokens', 'maxtokens', 'maxchars', 'waitmsbeforeasync',
  'notificationtimeoutseconds', 'limit', 'headlimit', 'maxresults', 'numresults', 'outputmode', 'n', 'format',
]);

/**
 * A call's arguments, read by name whatever the spelling: `file_path`,
 * `filePath` and `FilePath` are the same argument. Remembers what was read.
 */
class Args {
  readonly #entries = new Map<string, { key: string; value: unknown }>();
  readonly #used = new Set<string>();

  constructor(input: Obj) {
    for (const [key, value] of Object.entries(input)) {
      if (!this.#entries.has(squash(key))) this.#entries.set(squash(key), { key, value });
    }
  }

  #take<T>(names: readonly string[], fits: (v: unknown) => v is T): T | undefined {
    for (const name of names) {
      const value = this.#entries.get(name)?.value;
      if (fits(value)) {
        this.#used.add(name);
        return value;
      }
    }
    return undefined;
  }

  str(...names: string[]): string | undefined {
    return this.#take(names, (v): v is string => typeof v === 'string' && v !== '');
  }

  /** Like `str`, but an empty string counts: an edit may delete its text. */
  text(...names: string[]): string | undefined {
    return this.#take(names, (v): v is string => typeof v === 'string');
  }

  num(...names: string[]): number | undefined {
    return this.#take(names, (v): v is number => typeof v === 'number' && Number.isFinite(v));
  }

  list(...names: string[]): unknown[] | undefined {
    return this.#take(names, (v): v is unknown[] => Array.isArray(v) && v.length > 0);
  }

  obj(...names: string[]): Obj | undefined {
    return this.#take(names, isObj);
  }

  yes(...names: string[]): boolean {
    return this.#take(names, (v): v is true => v === true) === true;
  }

  rest(): Obj | undefined {
    const left = [...this.#entries].filter(([name, { value }]) =>
      !this.#used.has(name) && !PLUMBING.has(name)
      && value !== null && value !== undefined && value !== false && value !== '' && !(Array.isArray(value) && !value.length));
    return left.length ? Object.fromEntries(left.map(([, { key, value }]) => [key, value])) : undefined;
  }
}

const PATH = ['filepath', 'path', 'absolutepath', 'targetfile', 'notebookpath', 'dirpath', 'targetdirectory', 'imagepath'];
const ABOUT = ['description', 'toolsummary', 'explanation', 'summary', 'title', 'intention', 'intro'];

/** Drops the fields that are undefined, so shapes compare and spread cleanly. */
function shape<T extends Action>(fields: { [K in keyof T]: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as T;
}

type Reader = (args: Args, name: string) => ToolShape | undefined;

// ── Commands and programs ──────────────────────────────────────────────────

function commandLine(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  if (!Array.isArray(value) || !value.length || !value.every((c) => typeof c === 'string')) return undefined;
  // Codex once passed argv: `["bash", "-lc", "npm test"]`.
  if (value.length === 3 && /(^|\/)(ba|z)?sh$/.test(value[0]) && /^-l?c$/.test(value[1])) return value[2];
  return value.join(' ');
}

const shell: Reader = (args) => {
  const command = commandLine(args.str('command', 'cmd', 'commandline') ?? args.list('command', 'cmd'));
  return command === undefined ? undefined : shape({
    kind: 'shell', command, cwd: args.str('cwd', 'workdir', 'workingdirectory'), about: args.str(...ABOUT),
  });
};

const code: Reader = (args) => {
  const source = args.str('code', 'script', 'program');
  // Antigravity's browser tool says what it saw before it says what to run.
  return source ? shape({ kind: 'code', code: source, about: args.str(...ABOUT), why: args.str('observation') }) : undefined;
};

/**
 * A Codex program that only calls tools is shown as those calls; any other as
 * the program it is, led by the first command found in it.
 */
function program(source: string): ToolShape {
  const { calls, whole } = programCalls(source);
  const shapes = calls.map(({ name, input }): NamedShape => {
    const found = liftDiffFile(toolShape(name, input));
    return { ...(found.kind === 'generic' ? { ...found, input: found.input ?? input } : found), name: found.name ?? name };
  });
  if (whole && shapes.length === 1) return shapes[0];
  if (whole) return { kind: 'calls', calls: shapes };
  const lead = shapes.find((found) => found.kind === 'shell');
  return shape({ kind: 'code', code: source.trim(), lead: lead?.kind === 'shell' ? shortCommand(lead.command) : undefined });
}

/** A command's first telling line: without the `cd` and the variables in front of it. */
export function shortCommand(command: string): string {
  const setup = /^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)|(?:export\s+)?\w+=(?:"[^"]*"|'[^']*'|[^\s;&|"'$(]*))\s*(?:&&|;|\n)\s*|^\s*\w+=(?:"[^"]*"|'[^']*'|[^\s;&|"'(]+)[ \t]+(?=\w)/;
  let rest = command;
  for (let next = rest.replace(setup, ''); next !== rest; next = rest.replace(setup, '')) rest = next;
  return (rest.trim() || command.trim()).split('\n')[0];
}

// ── Files ──────────────────────────────────────────────────────────────────

function lineRange(args: Args): string | undefined {
  const view = args.list('viewrange');
  if (view?.length === 2 && typeof view[0] === 'number') return `lines ${view[0]}–${view[1] === -1 ? 'end' : view[1]}`;
  const from = args.num('offset', 'startline', 'lineoffset', 'line');
  const count = args.num('limit', 'nlines');
  const to = args.num('endline');
  if (from !== undefined && from < 0) return `last ${-from} lines`;
  if (from !== undefined && count !== undefined) return `lines ${from}–${from + count - 1}`;
  if (from !== undefined && to !== undefined && to >= from) return `lines ${from}–${to}`;
  if (from !== undefined) return `from line ${from}`;
  if (count !== undefined) return `first ${count} lines`;
  if (to !== undefined) return `to line ${to}`;
  const pages = args.str('pages');
  return pages && `pages ${pages}`;
}

const read: Reader = (args, name) => {
  // Kiro CLI and Amazon Q batch reads: `{operations: [{mode, path, …}]}`.
  const ops = args.list('operations', 'ops')?.filter(isObj);
  if (ops?.length) {
    if (ops.length === 1) {
      const op = new Args(ops[0]);
      const mode = op.str('mode')?.toLowerCase();
      const one = mode === 'search' ? search(op, 'grep') : mode === 'directory' ? list(op, name) : read(op, name);
      return one && withRest(one, op);
    }
    const paths = ops.map((op) => new Args(op).str(...PATH));
    if (!paths.every((p) => p !== undefined)) return undefined;
    return { kind: 'read', path: paths[0], also: paths.slice(1) };
  }
  let path = args.str(...PATH);
  if (!path) return undefined;
  let range = lineRange(args);
  // OMP writes the lines into the path: `notes.txt:450-455`.
  const selector = /^(.*[^:/\\]):(-?\d[\d,+-]*)$/.exec(path);
  if (!range && selector && name === 'read' && !/^\w+:\/\//.test(path)) {
    path = selector[1];
    range = `lines ${selector[2].replace(/(\d)-(?=\d)/g, '$1–')}`;
  }
  return shape({ kind: 'read', path, range });
};

const list: Reader = (args) => ({ kind: 'list', path: args.str(...PATH) ?? '.' });

const file: Reader = (args) => {
  const path = args.str(...PATH);
  return path ? { kind: 'file', path } : undefined;
};

const write: Reader = (args, name) => {
  const command = args.str('command');
  if (command && command !== 'create' && command !== 'append') return edit(args, name, command);
  const path = args.str(...PATH);
  const value = args.text('content', 'contents', 'filetext', 'text', ...(command === 'append' ? ['newstr'] : [])) ?? args.obj('content');
  if (!path || value === undefined) return undefined;
  const append = command === 'append' || /append/.test(name) || args.yes('append') || args.str('mode') === 'append';
  return shape({
    kind: 'write', path, content: typeof value === 'string' ? value : JSON.stringify(value, null, 2), mode: append ? 'append' : undefined,
  });
};

const OLD = ['oldstring', 'oldstr', 'oldtext', 'target'];
const NEW = ['newstring', 'newstr', 'newtext', 'replacement'];

function patchShape(text: string, path?: string): ToolShape | undefined {
  if (isPatch(text)) return shape({ kind: 'edit', path, diff: patchLines(text) });
  const anchored = anchoredLines(text);
  return anchored && shape({ kind: 'edit', path, diff: anchored, uncounted: true });
}

const edit = (args: Args, name: string, command = args.str('command')): ToolShape | undefined => {
  const path = args.str(...PATH);
  if (command === 'view') return read(args, name) ?? (path ? shape({ kind: 'read', path, range: lineRange(args) }) : undefined);
  if (command === 'create') {
    const content = args.text('filetext', 'content');
    return path && content !== undefined ? { kind: 'write', path, content } : undefined;
  }
  if (command === 'insert') {
    const after = args.num('insertline');
    const added = args.text('newstr', 'inserttext');
    if (!path || added === undefined) return undefined;
    return {
      kind: 'edit',
      path,
      diff: [
        ...(after === undefined ? [] : [{ sign: '@' as const, text: `@@ after line ${after}` }]),
        ...added.replace(/\n$/, '').split('\n').map((text) => ({ sign: '+' as const, text })),
      ],
    };
  }

  const patch = args.str('patch', 'patchtext', 'input', 'diff');
  const patched = patch && patchShape(patch, path);
  if (patched) return patched;

  const before = args.text(...OLD);
  const after = args.text(...NEW);
  if (before !== undefined && after !== undefined) return shape({ kind: 'edit', path, diff: diffLines(before, after) });

  const edits = args.list('edits', 'replacements', 'replacementchunks', 'ops');
  if (edits) {
    const diff: DiffLine[] = [];
    let at = path;
    for (const entry of edits) {
      if (!isObj(entry)) return undefined;
      const one = new Args(entry);
      const own = one.str(...PATH);
      const from = one.text(...OLD, 'pat');
      const to = one.text(...NEW, 'out');
      const body = one.str('diff');
      if (own && own !== at) diff.push({ sign: '@', text: own });
      else if (diff.length) diff.push({ sign: '@', text: '' });
      at = own ?? at;
      if (from !== undefined && to !== undefined) diff.push(...diffLines(from, to));
      else if (body) diff.push(...patchLines(body));
      else return undefined;
    }
    return shape({ kind: 'edit', path, diff });
  }

  // A notebook cell, or new code for the harness to place: not the whole file.
  const part = args.text('newsource', 'newcode', 'code');
  return path && part !== undefined ? { kind: 'write', path, content: part, mode: 'part' } : undefined;
};

// ── Finding things ─────────────────────────────────────────────────────────

const strings = (v: unknown[] | undefined): string[] => (v ?? []).filter((x): x is string => typeof x === 'string');

const search: Reader = (args, name) => {
  let pattern = args.str('pattern', 'query', 'regex', 'pat', 'q', 'search', 'symbolname');
  const path = args.str('path', 'directory', 'dirpath', 'searchdirectory') ?? strings(args.list('paths')).join(' ');
  // OMP's glob puts the pattern in `path`.
  const only = !pattern && name === 'glob' ? path : undefined;
  pattern ??= only || args.str('glob');
  if (!pattern) return undefined;
  const filter = args.str('glob', 'include', 'fileglob', 'includepattern', 'type', 'lang');
  const loose = args.yes('i', 'ignorecase') ? 'ignoring case' : '';
  const scope = [[only ? '' : path, filter].filter((s) => s && s !== pattern).join(' '), loose].filter(Boolean).join(', ');
  return shape({ kind: 'search', pattern, scope: scope || undefined });
};

const webSearch: Reader = (args) => {
  const query = args.str('query', 'q', 'searchquery') ?? strings(args.list('queries')).join(', ');
  if (!query) return undefined;
  const sites = args.str('domain') ?? strings(args.list('alloweddomains')).join(' ');
  return shape({ kind: 'search', pattern: query, scope: sites || undefined, web: true });
};

const fetchUrl: Reader = (args) => {
  const urls = strings(args.list('urls'));
  const url = args.str('url', 'uri') ?? urls[0];
  if (!url) return undefined;
  return shape({ kind: 'fetch', url, prompt: args.str('prompt', 'query'), also: urls.length > 1 ? urls.slice(1) : undefined });
};

// ── Plans, questions and other agents ──────────────────────────────────────

const STATUS = new Map<string, TodoItem['status']>([
  ['completed', 'done'],
  ['complete', 'done'],
  ['done', 'done'],
  ['inprogress', 'active'],
  ['active', 'active'],
  ['cancelled', 'dropped'],
  ['abandoned', 'dropped'],
]);

/** To-do entries in any harness's form, or `undefined` when they are something else. */
export function todoItems(list: unknown): TodoItem[] | undefined {
  if (!Array.isArray(list) || !list.length) return undefined;
  const items: TodoItem[] = [];
  for (const entry of list) {
    if (typeof entry === 'string') {
      items.push({ text: entry, status: 'pending' });
      continue;
    }
    if (!isObj(entry)) return undefined;
    const args = new Args(entry);
    const phase = args.str('phase');
    const nested = phase ? todoItems(args.list('items', 'tasks')) : undefined;
    if (phase && nested) {
      items.push({ text: phase, status: 'heading' }, ...nested);
      continue;
    }
    const text = args.str('content', 'step', 'title', 'text', 'task', 'subject');
    if (!text) return undefined;
    items.push({ text, status: args.yes('done', 'completed') ? 'done' : STATUS.get(squash(args.str('status') ?? '')) ?? 'pending' });
  }
  return items;
}

const todo: Reader = (args) => {
  const items = todoItems(args.list('todos', 'plan', 'steps', 'todolist', 'list', 'items', 'tasks'));
  const id = args.num('id');
  const about = [args.str('action', 'op', 'command', 'operation'), args.str('text', 'task', 'phase'), id === undefined ? '' : `#${id}`].filter(Boolean).join(' ');
  return items || about ? shape({ kind: 'todo', items: items ?? [], about: about || args.str(...ABOUT) }) : undefined;
};

const ask: Reader = (args) => {
  const single = args.str('question');
  const list = args.list('questions', 'steps') ?? (single ? [{ question: single, options: args.list('options', 'choices') ?? [] }] : undefined);
  if (!list) return undefined;
  const questions: Question[] = [];
  for (const entry of list) {
    const one = isObj(entry) ? new Args(entry) : undefined;
    const text = typeof entry === 'string' ? entry : one?.str('question', 'title', 'header');
    if (!text) return undefined;
    const options = (one?.list('options', 'choices') ?? []).flatMap((option) => {
      if (typeof option === 'string') return [{ label: option }];
      const o = isObj(option) ? new Args(option) : undefined;
      const label = o?.str('label', 'title', 'value');
      const detail = o?.str('description');
      return label ? [{ label, ...(detail ? { detail } : {}) }] : [];
    });
    questions.push({ text, options });
  }
  return { kind: 'ask', questions };
};

/** Codex encrypts what its agents tell each other; the ciphertext says nothing to a reader. */
const readable = (text: string): string => (/^gAAAA[\w-]{40,}={0,2}$/.test(text) ? 'Encrypted by Codex' : text);

const PROMPT = ['prompt', 'message', 'prompttemplate', 'task', 'instructions', 'goal'];

const task: Reader = (args) => {
  // Kiro CLI 2 calls its to-do list `task`: `{command: "create", tasks: […]}`.
  const command = args.str('command');
  if (command) return todo(args, 'todo');
  const about = args.str('description', 'taskname', 'role', 'name', 'title');
  const many = args.list('tasks', 'stages', 'subagents', 'items');
  const own = args.str(...PROMPT);
  const parts = [own, ...(many ?? []).map((entry) => {
    const one = isObj(entry) ? new Args(entry) : undefined;
    return typeof entry === 'string' ? entry : one?.str(...PROMPT, 'description', 'query');
  })].filter(Boolean);
  const prompt = parts.join('\n\n') || about;
  return prompt ? shape({ kind: 'task', prompt: readable(prompt), about }) : undefined;
};

const message: Reader = (args) => {
  const value = args.str('message', 'text', 'content', 'input', 'prompt', 'result') ?? args.obj('message');
  if (value === undefined) return undefined;
  return shape({
    kind: 'message', text: typeof value === 'string' ? readable(value) : JSON.stringify(value, null, 2), to: args.str('target', 'recipient', 'to', 'agentid', 'taskid'),
  });
};

const skill: Reader = (args) => {
  const name = args.str('skill', 'name', 'id');
  return name ? shape({ kind: 'note', about: name, text: args.str('args', 'arguments') }) : undefined;
};

function duration(ms: number): string {
  return ms < 60_000 ? `${Math.round(ms / 100) / 10}s` : `${Math.round(ms / 6_000) / 10}m`;
}

/** Waiting, polling and bookkeeping: one line says it all. */
const note: Reader = (args) => {
  const ms = args.num('durationms', 'delayms');
  const seconds = args.num('durationseconds', 'delayseconds', 'seconds');
  const id = args.str('taskid', 'cellid', 'jobid', 'bashid', 'shellid', 'agentid', 'processid', 'target', 'sessionid') ?? args.num('sessionid')?.toString();
  const about = [
    // Antigravity puts the session in front of its task ids.
    args.str('action'), id?.replace(/^[0-9a-f]{8}-[0-9a-f-]{27}\//, ''), args.str('focus', 'query'), ms === undefined ? '' : duration(ms), seconds === undefined ? '' : duration(seconds * 1000),
  ].filter(Boolean).join(' ');
  return shape({ kind: 'note', about, text: args.str('chars', 'prompt', 'thought', 'thoughts', 'data') });
};

/** One MCP tool called through another: the inner call is what happened. */
const mcp: Reader = (args) => {
  const name = args.str('toolname', 'tool', 'name');
  if (!name) return undefined;
  const input = args.obj('arguments', 'args', 'input', 'toolinput') ?? {};
  const inner = guess(input);
  return { ...(inner.kind === 'generic' ? { kind: 'generic', input } : inner), name, server: args.str('servername', 'server') } as ToolShape;
};

/** Tool names without case and punctuation, so `WebFetch` and `web_fetch` are one entry. */
const TOOLS = new Map<string, Reader>(Object.entries({
  shell: [shell, 'bash shell exec exec_command run_command terminal execute_bash execute_pwsh execute_cmd run_in_terminal commandExecution local_shell powershell pwsh'],
  code: [code, 'js execute_code eval run_code cua_run_code execute node_repl webview_browser browser_exec'],
  read: [read, 'read read_file fs_read view view_file read_image view_image ReadMediaFile read_pdf notebook_read read_code'],
  list: [list, 'ls list list_dir list_directory'],
  write: [write, 'write write_file create_file fs_write fs_append'],
  edit: [edit, 'edit MultiEdit edit_file patch apply_patch str_replace str_replace_editor str_replace_based_edit_tool replace_string_in_file multi_replace_string_in_file insert_edit_into_file edit_notebook_file NotebookEdit ast_edit replaceString multiReplaceString insertEdit editNotebook'],
  file: [file, 'delete_file create_directory'],
  search: [search, 'grep grep_search search_files glob file_search find ast_grep semantic_search search_workspace_symbols findFiles findTextInFiles searchCodebase searchWorkspaceSymbols'],
  webSearch: [webSearch, 'web_search websearch search_web remote_web_search'],
  fetch: [fetchUrl, 'web_fetch webfetch FetchURL fetch_webpage fetchWebPage web_extract'],
  todo: [todo, 'todo TodoWrite TodoList todo_list update_plan update_steps manage_todo_list'],
  ask: [ask, 'ask AskUserQuestion ask_question ask_user question request_user_input request_user_input_async clarify vscode_askQuestions questionnaire'],
  task: [task, 'task Agent subagent spawn_agent collaboration__spawn_agent invoke_subagent invoke_sub_agent delegate delegate_task run_subagent runSubagent AgentSwarm orchestrate_subagent search_subagent execution_subagent'],
  message: [message, 'send_message followup_task task_append send_input send_message_to_user_async SubagentHandback finish'],
  skill: [skill, 'skill skill_view'],
  note: [note, 'wait sleep wait_agent WaitFor write_stdin write_to_process manage_task manage_subagents update_focus schedule TaskOutput TaskStop task_output task_stop task_query BashOutput KillShell kill_shell get_output get_process_output job_output job_kill job_cancel process_manage read_subagent interrupt_agent close_agent ToolSearch tool_search think thinking'],
  mcp: [mcp, 'call_mcp_tool mcp_call_tool mcp_invoke'],
} satisfies Record<string, [Reader, string]>).flatMap(([, [reader, names]]) => names.split(' ').map((name): [string, Reader] => [squash(name), reader])));

function withRest(found: ToolShape, args: Args): ToolShape {
  const rest = args.rest();
  return rest ? { ...found, rest } : found;
}

const READ_KEYS = new Set([...PATH, 'command', 'offset', 'limit', 'line', 'startline', 'endline', 'viewrange']);

/** What arguments alone say about a tool nobody listed. */
function guess(input: Obj, name = ''): ToolShape {
  const path = new Args(input).str(...PATH);
  // Editor tools name their action in `command` next to the file it applies to.
  const readers: Reader[] = [...(path ? [] : [shell]), edit, write];
  for (const reader of readers) {
    const args = new Args(input);
    const found = reader(args, name);
    if (found) return withRest(found, args);
  }
  const pattern = new Args(input).str('pattern', 'query', 'regex', 'glob', 'q', 'search');
  if (pattern) {
    const args = new Args(input);
    const found = search(args, name);
    if (found) return withRest(found, args);
  }
  // Any other argument would be lost behind a bare path, so it stays generic.
  if (path && Object.keys(input).every((key) => READ_KEYS.has(squash(key)))) return read(new Args(input), name) ?? { kind: 'generic' };
  if (new Args(input).str('url', 'uri')) {
    const args = new Args(input);
    const found = fetchUrl(args, name);
    if (found) return withRest(found, args);
  }
  const listed = Object.values(input).find((v) => Array.isArray(v) && v.length > 0 && v.every((x) => isObj(x) && ('status' in x || 'done' in x || /goal|plan|todo|step/i.test(name))));
  if (listed && todoItems(listed)) {
    const args = new Args(input);
    const found = todo(args, name);
    if (found?.kind === 'todo' && found.items.length) return withRest(found, args);
  }
  if (/say|message|reply|comment|notify/i.test(name)) {
    const args = new Args(input);
    const found = message(args, name);
    if (found) return withRest(found, args);
  }
  if (/task|agent|delegate|workflow/i.test(name)) {
    const args = new Args(input);
    const found = task(args, name);
    if (found) return withRest(found, args);
  }
  return { kind: 'generic' };
}

/** `server` and `tool` of an `mcp__server__tool` name. */
export function mcpName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : undefined;
}

export function toolShape(name: string, input: unknown): ToolShape {
  // `functions.exec_command` and CodexHost's `namespace.tool`; VS Code also
  // records its tools under a `copilot_` prefix.
  const key = squash(name.replace(/^.*\./, '').replace(/^copilot_/, ''));
  if (typeof input === 'string') {
    if (key === 'exec') return isPatch(input) && /^\s*\*\*\* Begin Patch/.test(input) ? patchShape(input)! : program(input);
    const patched = patchShape(input);
    if (patched) return patched;
    return /bash|shell|exec|terminal|command/i.test(name) && input ? { kind: 'shell', command: input } : { kind: 'generic' };
  }
  if (!isObj(input)) return { kind: 'generic' };
  // An MCP server's `read` can be anything; only its arguments speak for it.
  const reader = mcpName(name) ? undefined : TOOLS.get(key);
  if (reader) {
    const args = new Args(input);
    const found = reader(args, key);
    if (found) return withRest(found, args);
  }
  return guess(input, name);
}

const isFileLine = (l: DiffLine): boolean =>
  l.sign === '@' && l.text !== '' && !l.text.startsWith('@@') && !/^(Move to: |End of File)/.test(l.text);

/** The files a patch names. */
export function diffFiles(diff: readonly DiffLine[]): string[] {
  return diff.filter(isFileLine).map((l) => l.text.replace(/^(Update|Add|Delete) File: /, ''));
}

/** Moves the file name of a one-file patch from its diff to `path`, where the header shows it. */
export function liftDiffFile(shape: ToolShape): ToolShape {
  if (shape.kind !== 'edit') return shape;
  const files = shape.diff.filter(isFileLine);
  if (files.length !== 1) return shape;
  const path = shape.path ?? diffFiles(files)[0];
  // Adding or deleting a file is a fact of its own, so that line stays.
  if (/^(Add|Delete) File: /.test(files[0].text)) return { ...shape, path };
  const diff = shape.diff.filter((l) => !isFileLine(l));
  // A bare `@@` on top separates nothing.
  return { ...shape, path, diff: diff[0]?.text === '@@' ? diff.slice(1) : diff };
}
