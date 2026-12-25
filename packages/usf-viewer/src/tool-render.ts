// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The text of tool calls turned into lines a card can draw: patches and edits
// as diffs, file reads with their line numbers, search results by file. What a
// call does is decided in tool-shapes.ts, and what its harness wrapped around
// the output is taken off in tool-output.ts. Pure functions; no React.

export interface DiffLine {
  readonly sign: '+' | '-' | ' ' | '@';
  readonly text: string;
}

export function isPatch(text: string): boolean {
  return /^\*\*\* Begin Patch/m.test(text) || /^diff --git /m.test(text) || /^@@ .* @@/m.test(text);
}

/** Lines of an apply_patch envelope or a unified diff. */
export function patchLines(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(\*\*\* (Begin|End) Patch|diff --git |index [0-9a-f]+\.\.)/.test(line)) continue;
    // Only a `---`/`+++` pair in front of a hunk is a file header; elsewhere
    // the same prefix is a changed line such as a removed SQL comment.
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ') && lines[i + 2]?.startsWith('@@')) {
      const [from, to] = [line, lines[i + 1]].map((l) => l.slice(4).split('\t')[0].replace(/^[ab]\//, ''));
      out.push({ sign: '@', text: to === '/dev/null' ? from : to });
      i++;
      continue;
    }
    if (line.startsWith('*** ') || line.startsWith('@@')) out.push({ sign: '@', text: line.replace(/^\*\*\* /, '') });
    else if (line.startsWith('+')) out.push({ sign: '+', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ sign: '-', text: line.slice(1) });
    else out.push({ sign: ' ', text: line.startsWith(' ') ? line.slice(1) : line });
  }
  while (out.length && out[out.length - 1].sign === ' ' && out[out.length - 1].text === '') out.pop();
  return out;
}

/**
 * Line diff of an edit's old and new text: shared lines as context, the rest
 * as removals then additions. Longest-common-subsequence for edits up to a few
 * hundred lines; larger ones show the old text removed and the new added.
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  if (a.length * b.length > 250_000) {
    return [...a.map((text) => ({ sign: '-' as const, text })), ...b.map((text) => ({ sign: '+' as const, text }))];
  }
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ sign: ' ', text: a[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      out.push({ sign: '-', text: a[i++] });
    } else {
      out.push({ sign: '+', text: b[j++] });
    }
  }
  while (i < a.length) out.push({ sign: '-', text: a[i++] });
  while (j < b.length) out.push({ sign: '+', text: b[j++] });
  return out;
}

/**
 * OMP's line-anchored edits: `[path#TAG]`, then `PUT`/`CUT` operations with
 * `+` rows. The lines they replace are not in the call.
 */
export function anchoredLines(text: string): DiffLine[] | undefined {
  if (!/^\[[^\]\n]+#[0-9A-Fa-f]{4}\]$/m.test(text)) return undefined;
  return text.replace(/\n$/, '').split('\n').map((line) => {
    const file = /^\[(.+)#[0-9A-Fa-f]{4}\]$/.exec(line);
    if (file) return { sign: '@', text: file[1] };
    return line.startsWith('+') ? { sign: '+', text: line.slice(1) } : { sign: '@', text: `@@ ${line}` };
  });
}

export function diffStat(diff: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const { sign } of diff) {
    if (sign === '+') added++;
    else if (sign === '-') removed++;
  }
  return { added, removed };
}

export interface NumberedLine {
  readonly no?: number;
  readonly text: string;
}

/**
 * Lines of a file read whose harness numbered them: `12→text` and `12<tab>text`
 * (Claude Code, Kimi Code), `12: text` (Antigravity, OpenCode, DeepSeek
 * Harness), `12:text` (OMP), `12|text` (Hermes). Text after the numbered
 * block, such as a truncation note, keeps no number.
 */
export function numberedLines(text: string): NumberedLine[] | undefined {
  const lines = text.replace(/\n$/, '').split('\n');
  const mark = /^\s*\d+(→|\t|:|\|)/.exec(lines[0])?.[1];
  if (!mark) return undefined;
  // `:` and `|` also follow numbers in plain files, so there the count must run on.
  const strict = mark === ':' || mark === '|';
  const out: { no?: number; text: string }[] = [];
  let last = -1;
  let numbered = 0;
  for (const line of lines) {
    const match = /^\s*(\d+)(→|\t|:|\|)(.*)$/.exec(line);
    const no = match ? Number(match[1]) : -1;
    if (match && match[2] === mark && no > last && (!strict || last === -1 || no === last + 1)) {
      last = no;
      numbered++;
      out.push({ no, text: match[3] });
    } else {
      out.push({ text: line });
    }
  }
  if (strict && numbered < 2 && lines.length > 1) return undefined;
  if (mark === ':' && out.every((l) => l.no === undefined || l.text === '' || l.text.startsWith(' '))) {
    for (const line of out) if (line.no !== undefined) line.text = line.text.slice(1);
  }
  return out;
}

export interface MatchGroup {
  readonly path?: string;
  readonly lines: readonly NumberedLine[];
}

type OpenGroup = { path?: string; lines: NumberedLine[] };

/** `path:line:text`, with `path-line-text` context rows and `--` between hunks. */
function flatGroups(lines: readonly string[]): OpenGroup[] | undefined {
  const matched = lines.map((line) => /^(?:([^:\s][^:]*):)?(\d+):(.*)$/.exec(line));
  const paths = [...new Set(matched.flatMap((m) => (m?.[1] ? [m[1]] : [])))];
  const groups: OpenGroup[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim() || line === '--') continue;
    let path = matched[i]?.[1];
    let row = matched[i]?.slice(2);
    if (!row) {
      path = paths.find((p) => line.startsWith(`${p}-`));
      row = path === undefined ? undefined : /^(\d+)-(.*)$/.exec(line.slice(path.length + 1))?.slice(1);
    }
    if (!row) return undefined;
    const entry = { no: Number(row[0]), text: row[1] };
    const current = groups.at(-1);
    if (current && current.path === path) current.lines.push(entry);
    else groups.push({ ...(path ? { path } : {}), lines: [entry] });
  }
  return groups;
}

/** A file name, then its `Line 12: text` or `  12: text` rows (OpenCode, DeepSeek Harness, Hermes). */
function headedGroups(lines: readonly string[]): OpenGroup[] | undefined {
  const groups: OpenGroup[] = [];
  let rows = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = /^(?:\s*Line |\s+)(\d+): ?(.*)$/.exec(line);
    const current = groups.at(-1);
    if (row && current?.path) {
      current.lines.push({ no: Number(row[1]), text: row[2] });
      rows++;
    } else if (/^(Found \d|\()/.test(line)) {
      groups.push({ lines: [{ text: line }] });
    } else if (!/^\s/.test(line)) {
      groups.push({ path: line.replace(/:$/, ''), lines: [] });
    } else {
      return undefined;
    }
  }
  return rows && groups.every((g) => g.lines.length) ? groups : undefined;
}

/** Search output grouped by file; `undefined` when any line has another form. */
export function matchGroups(text: string): MatchGroup[] | undefined {
  const lines = text.split('\n');
  const groups = flatGroups(lines) ?? headedGroups(lines);
  return groups?.length ? groups : undefined;
}

/** Parsed JSON when `text` is a JSON object or array, otherwise `undefined`. */
export function parseJsonBlock(text: string): unknown {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Not JSON after all; the caller shows it as text.
    return undefined;
  }
}
