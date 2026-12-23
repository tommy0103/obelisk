// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Codex runs its tools from small JavaScript programs, most of which do
// nothing but call a few tools and print what came back:
//
//   const w="/repo"; text(await tools.exec_command({cmd:"npm test",workdir:w}))
//
// This finds those calls by reading the text; the program is never evaluated.
// `whole` says that calls and printing are all there is. When anything else
// is in it, or anything cannot be read, `whole` is false and the program has
// to be shown as it was written.

export interface ProgramCall {
  readonly name: string;
  readonly input: unknown;
}

type Names = Map<string, string>;
type Found<T> = { readonly value: T; readonly end: number };

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0', '\n': '' };
/** Nesting cap for untrusted trace inputs so deep brackets or template holes cannot overflow the stack. */
const MAX_DEPTH = 64;

const anchored = new Map<string, RegExp>();

/** Matches `re` exactly at `at`. */
function sticky(re: RegExp, source: string, at: number): RegExpExecArray | null {
  let own = anchored.get(re.source);
  if (!own) anchored.set(re.source, own = new RegExp(re.source, 'y'));
  own.lastIndex = at;
  return own.exec(source);
}

/** The string literal at `at`. A `${name}` whose value is known is filled in; any other stays as written. */
function literalAt(source: string, at: number, names: Names, depth = 0): Found<string> | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const raw = source.startsWith('String.raw`', at);
  const open = raw ? at + 'String.raw'.length : at;
  const quote = source[open];
  if (quote !== '"' && quote !== "'" && quote !== '`') return undefined;
  let value = '';
  for (let i = open + 1; i < source.length; i++) {
    const c = source[i];
    if (c === quote) return { value, end: i + 1 };
    if (c === '\\') {
      const next = source[++i];
      if (next === undefined) return undefined;
      if (raw) {
        value += c + next;
      } else if (next === 'x' || next === 'u') {
        const code = sticky(/x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\}/, source, i);
        const point = code ? Number.parseInt(code[1] ?? code[2] ?? code[3], 16) : Infinity;
        if (!code || point > 0x10ffff) return undefined;
        value += String.fromCodePoint(point);
        i += code[0].length - 1;
      } else {
        value += ESCAPES[next] ?? next;
      }
    } else if (quote === '`' && c === '$' && source[i + 1] === '{') {
      const end = holeEnd(source, i + 2, names, depth + 1);
      if (end === undefined) return undefined;
      const written = source.slice(i, end);
      value += names.get(written.slice(2, -1).trim()) ?? written;
      i = end - 1;
    } else if (c === '\n' && quote !== '`') {
      return undefined;
    } else {
      value += c;
    }
  }
  return undefined;
}

/** Where the `${…}` whose inside starts at `at` ends. */
function holeEnd(source: string, at: number, names: Names, depth = 0): number | undefined {
  if (depth > MAX_DEPTH) return undefined;
  let braces = 1;
  for (let i = at; i < source.length; i++) {
    const c = source[i];
    if (c === '{') braces++;
    else if (c === '}' && --braces === 0) return i + 1;
    else if (c === '"' || c === "'" || c === '`') {
      const inner = literalAt(source, i, names, depth + 1);
      if (!inner) return undefined;
      i = inner.end - 1;
    }
  }
  return undefined;
}

/** A string, number, boolean, known name or stored value (`load("dir")`). */
function valueAt(source: string, at: number, names: Names, depth = 0): Found<unknown> | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const text = literalAt(source, at, names, depth + 1);
  if (text) return text;
  const plain = sticky(/(?:-?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?|true|false|null)(?![\w.])/, source, at);
  if (plain) {
    try {
      return { value: JSON.parse(plain[0].replaceAll('_', '')), end: at + plain[0].length };
    } catch {
      // Malformed numeric literal (such as `1._0`): treat as unreadable so the program stays as written.
      return undefined;
    }
  }
  const stored = sticky(/load\(\s*["'][\w.-]+["']\s*\)/, source, at);
  if (stored) return { value: `\${${stored[0]}}`, end: at + stored[0].length };
  const name = sticky(/[A-Za-z_$][\w$]*(?![\w$.([])/, source, at);
  const known = name && names.get(name[0]);
  return name && known !== undefined
    ? { value: known, end: at + name[0].length }
    : objectAt(source, at, names, depth + 1) ?? listAt(source, at, names, depth + 1);
}

const skipSpace = (source: string, at: number): number => at + (sticky(/\s*/, source, at)?.[0].length ?? 0);

function listAt(source: string, at: number, names: Names, depth = 0): Found<unknown[]> | undefined {
  if (depth > MAX_DEPTH || source[at] !== '[') return undefined;
  const value: unknown[] = [];
  let i = skipSpace(source, at + 1);
  while (source[i] !== ']') {
    const item = valueAt(source, i, names, depth + 1);
    if (!item) return undefined;
    value.push(item.value);
    i = skipSpace(source, item.end);
    if (source[i] === ',') i = skipSpace(source, i + 1);
    else if (source[i] !== ']') return undefined;
  }
  return { value, end: i + 1 };
}

function objectAt(source: string, at: number, names: Names, depth = 0): Found<Record<string, unknown>> | undefined {
  if (depth > MAX_DEPTH || source[at] !== '{') return undefined;
  const entries: [string, unknown][] = [];
  let i = skipSpace(source, at + 1);
  while (source[i] !== '}') {
    const key = sticky(/(?:([\w$]+)|"([\w$-]+)"|'([\w$-]+)')\s*(:?)\s*/, source, i);
    if (!key) return undefined;
    const name = key[1] ?? key[2] ?? key[3];
    // `{cmd}` is short for `{cmd: cmd}`.
    const item = key[4] ? valueAt(source, i + key[0].length, names, depth + 1) : names.has(name) ? { value: names.get(name), end: i + key[0].length } : undefined;
    if (!item) return undefined;
    entries.push([name, item.value]);
    i = skipSpace(source, item.end);
    if (source[i] === ',') i = skipSpace(source, i + 1);
    else if (source[i] !== '}') return undefined;
  }
  return { value: Object.fromEntries(entries), end: i + 1 };
}

/** Words of a program that only waits for calls and prints their results. */
const PRINTING = new Set([
  'text', 'await', 'Promise', 'all', 'allSettled', 'const', 'let', 'var', 'for', 'of', 'map', 'forEach', 'JSON', 'stringify',
  'output', 'value', 'status', 'reason', 'null',
]);

function onlyPrints(rest: string): boolean {
  if (!/^[\w$\s()[\]{}.,;=>?§]*$/.test(rest)) return false;
  const own = new Set([...rest.matchAll(/(?:\b(?:const|let|var)\s+|\bof\s+)([\w$]+)|\b(?:const|let|var)\s*\[([\w$,\s]+)\]|([\w$]+)\s*=>/g)]
    .flatMap((m) => (m[1] ?? m[2] ?? m[3]).split(',').map((name) => name.trim())));
  return [...rest.matchAll(/[A-Za-z_$][\w$]*/g)].every(([word]) => PRINTING.has(word) || own.has(word));
}

export function programCalls(source: string): { readonly calls: readonly ProgramCall[]; readonly whole: boolean } {
  const names: Names = new Map();
  const calls: ProgramCall[] = [];
  let rest = '';
  let i = 0;
  while (i < source.length) {
    const comment = sticky(/\/\/[^\n]*|\/\*[\s\S]*?\*\//, source, i);
    if (comment) {
      // The `// @exec:` line sets limits; any other comment is worth reading.
      if (!comment[0].startsWith('// @exec')) rest += '#';
      i += comment[0].length;
      continue;
    }
    const call = sticky(/tools\.(\w+)\(\s*/, source, i);
    if (call) {
      const from = i + call[0].length;
      const input = source[from] === ')' ? { value: {}, end: from } : valueAt(source, from, names);
      const close = input && sticky(/\s*,?\s*\)/, source, input.end);
      if (input && close) {
        calls.push({ name: call[1], input: input.value });
        rest += '§';
        i = input.end + close[0].length;
        continue;
      }
    }
    const named = sticky(/(const|let|var)\s+(?=[\w$]+\s*=)/, source, i);
    if (named) {
      let at = i + named[0].length;
      let last = -1;
      for (;;) {
        const name = sticky(/([\w$]+)\s*=\s*/, source, at);
        const value = name && valueAt(source, at + name[0].length, names);
        const after = value && sticky(/\s*([,;\n])\s*|\s*$/, source, value.end);
        if (!name || !value || !after || typeof value.value !== 'string') break;
        names.set(name[1], value.value);
        last = value.end + after[0].length;
        at = last;
        if (after[1] !== ',') break;
      }
      if (last >= 0) {
        // `const a="x", r=await …`: what follows the names read is still a declaration.
        if (sticky(/[\w$]+\s*=[^=>]/, source, last) && /,\s*$/.test(source.slice(i, last))) rest += `;${named[1]} `;
        i = last;
        continue;
      }
    }
    const text = literalAt(source, i, names);
    if (text) {
      rest += '#';
      i = text.end;
      continue;
    }
    const word = sticky(/[\w$]+/, source, i)?.[0] ?? source[i];
    rest += word;
    i += word.length;
  }
  return { calls, whole: calls.length > 0 && onlyPrints(rest) };
}
