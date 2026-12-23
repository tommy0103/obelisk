// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Harnesses wrap what a tool printed in lines of their own: Antigravity puts
// timestamps on top, Codex a chunk id and the wall time, OpenCode XML-like
// tags, Hermes a JSON object. This takes the wrapping off, so a card shows what
// the tool said, and keeps the parts worth a word: the exit code, whether the
// command still runs, which lines a read returned. Text in no known wrapping
// comes back as it was. The raw JSON view always has the original.

import { parseJsonBlock } from './tool-render.ts';

export interface CleanOutput {
  readonly text: string;
  readonly exitCode?: number;
  readonly running?: true;
  readonly range?: string;
  /** What each call of a Codex program printed, when it printed more than one thing. */
  readonly parts?: readonly CleanOutput[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The strings of a `[{"type":"input_text","text":"…"}, …` list, even when the list was cut off. */
function blockTexts(text: string): string[] | undefined {
  if (!/^\s*\[\s*\{\s*"type"\s*:\s*"(?:input_|output_)?(?:text|image)"/.test(text)) return undefined;
  const whole = parseJsonBlock(text);
  if (Array.isArray(whole)) {
    const parts = whole.map((block) => {
      if (!isObj(block)) return undefined;
      if (typeof block.text === 'string') return block.text;
      return /image/.test(String(block.type)) ? '[image]' : undefined;
    });
    return parts.every((p) => p !== undefined) ? parts : undefined;
  }
  const parts: string[] = [];
  for (const match of text.matchAll(/"type"\s*:\s*"(?:input_|output_)?text"\s*,\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)/g)) {
    try {
      parts.push(JSON.parse(`"${match[1].replace(/\\u[0-9a-fA-F]{0,3}$/, '')}"`));
    } catch {
      // Not a string after all: leave the whole output as it is.
      return undefined;
    }
  }
  // A picture's data is what usually gets cut.
  if (/"type"\s*:\s*"input_image"/.test(text)) parts.push('[image]');
  return parts.length ? parts : undefined;
}

/** Codex: `Script completed`, `Chunk ID: …` or `Exit code: …`, some facts, then `Output:`. */
function codexHeader(text: string): CleanOutput | undefined {
  const header = /^(?:Script (?:completed|failed|terminated|running with cell ID [^\n]*)|Chunk ID: [^\n]*|Exit code: -?\d+|Wall time: [^\n]*)\n(?:[A-Z][^\n]*\n){0,5}?Output:(?:\n|$)/.exec(text);
  if (!header) return undefined;
  const code = /^(?:Process exited with code|Exit code:) (-?\d+)$/m.exec(header[0]);
  const running = /^(?:Script running|Process running) with /m.test(header[0]);
  return { text: text.slice(header[0].length), ...(code ? { exitCode: Number(code[1]) } : {}), ...(running ? { running: true } : {}) };
}

/** Antigravity: one or two rounds of timestamps, then a line on how it went. */
function antigravity(text: string): CleanOutput | undefined {
  const stamps = /^(?:(?:Created|Completed) At: [^\n]*(?:\n|$))+(?:Duration: [^\n]*(?:\n|$))?/.exec(text);
  if (!stamps) return undefined;
  const body = text.slice(stamps[0].length);
  const command = /^Command exited with code (-?\d+)\.\s*(?:\n+Command output:\n?|$)/.exec(body);
  if (command) return { text: body.slice(command[0].length).replace(/\r\n/g, '\n'), exitCode: Number(command[1]) };
  const background = /^Tool is running as a background task with task id: [^\n]*\nTask Description: [\s\S]*?\nTask logs are available at: [^\n]*(?:\n|$)(?:Log output:\n)?/.exec(body);
  if (background) return { text: body.slice(background[0].length), running: true };
  const lines = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(body);
  if (lines) return { text: body.slice(lines[0].length), range: `lines ${lines[1]}–${lines[2]} of ${lines[3]}` };
  return { text: body };
}

/** OpenCode and DeepSeek Harness reads: `<path>…</path><type>…</type><content>…</content>`. */
function taggedFile(text: string): CleanOutput | undefined {
  const head = /^<path>[^\n]*<\/path>\n<type>[^\n]*<\/type>\n<(content|entries)>\n?/.exec(text);
  if (!head) return undefined;
  const body = text.slice(head[0].length);
  const end = body.lastIndexOf(`</${head[1]}>`);
  if (end < 0) return { text: body };
  // What follows the closing tag, such as a reminder, is still output.
  return { text: `${body.slice(0, end).trimEnd()}${body.slice(end + head[1].length + 3).trimEnd()}` };
}

const count = (v: unknown): number | undefined =>
  typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : undefined;

/** Commands, reads and searches answered as a JSON object: Hermes, Kiro CLI, OpenCode 2, older Codex. */
function jsonResult(value: Obj): CleanOutput | undefined {
  const meta = isObj(value.metadata) ? value.metadata : value;
  const exitCode = count(meta.exit_code) ?? count(value.exit_status);
  const streams = [value.output, value.stdout, value.stderr, value.error].filter((v): v is string => typeof v === 'string' && v !== '');
  if (exitCode !== undefined && [value.output, value.stdout].some((v) => typeof v === 'string')) {
    return { text: streams.join('\n'), exitCode };
  }
  // Codex: no exit code while the command still runs.
  if ('chunk_id' in value && typeof value.output === 'string') return { text: value.output, ...(value.session_id === undefined ? {} : { running: true }) };
  if (typeof value.error === 'string' && value.error) return undefined;
  if (typeof value.content === 'string' && (value.type === 'text-page' || 'total_lines' in value)) {
    const notes = [value.hint, value._hint].filter((v): v is string => typeof v === 'string');
    return { text: [value.content, ...notes].join('\n') };
  }
  if (typeof value.matches_text === 'string') return { text: value.matches_text };
  if (Array.isArray(value.matches) && value.matches.length && value.matches.every((m) => isObj(m) && typeof m.path === 'string' && typeof m.line === 'number')) {
    return { text: (value.matches as Obj[]).map((m) => `${m.path}:${m.line}:${m.content ?? ''}`).join('\n') };
  }
  return undefined;
}

/** The results of `Promise.all` and `Promise.allSettled`, when every one is a tool's result. */
function settled(text: string): CleanOutput[] | undefined {
  const list = parseJsonBlock(text);
  if (!Array.isArray(list) || !list.length) return undefined;
  const parts = list.map((entry): CleanOutput | undefined => {
    if (!isObj(entry)) return undefined;
    if (entry.status === 'rejected') return { text: typeof entry.reason === 'string' ? entry.reason : JSON.stringify(entry.reason ?? 'Failed') };
    const value = entry.status === 'fulfilled' ? entry.value : entry;
    if (typeof value === 'string') return { text: value };
    return isObj(value) ? jsonResult(value) ?? (entry.status === 'fulfilled' ? { text: JSON.stringify(value) } : undefined) : undefined;
  });
  return parts.every((part) => part !== undefined) ? parts : undefined;
}

/** One output made of the several things a program printed. */
function joined(head: CleanOutput, blocks: readonly string[]): CleanOutput {
  const printed = [head.text, ...blocks].filter((text) => text !== '');
  const parts = printed.flatMap((text) => settled(text) ?? [cleanOutput(text)]);
  if (parts.length === 1) return { ...head, ...parts[0] };
  const codes = parts.flatMap((part) => part.exitCode ?? []);
  return {
    ...head,
    text: parts.map((part) => part.text).join('\n'),
    ...(codes.length ? { exitCode: codes.find((code) => code !== 0) ?? 0 } : {}),
    ...(parts.some((part) => part.running) ? { running: true } : {}),
    ...(parts.length ? { parts } : {}),
  };
}

export function cleanOutput(raw: string): CleanOutput {
  let out: CleanOutput = { text: raw };
  // A wrapping can hold another: a Codex program prints what a command returned.
  for (let depth = 0; depth < 4; depth++) {
    const { text } = out;
    const blocks = blockTexts(text);
    let next: CleanOutput | undefined;
    if (blocks) {
      const head = codexHeader(blocks[0]);
      // `input_text` is Codex's own wrapping. A plain `text` list without its
      // header may be what the tool printed, so that stays as it is.
      if (head) return { ...out, ...joined(head, blocks.slice(1)) };
      if (/^\s*\[\s*\{\s*"type"\s*:\s*"input_/.test(text)) return { ...out, ...joined({ text: '' }, blocks) };
      break;
    } else {
      next = codexHeader(text) ?? antigravity(text) ?? taggedFile(text);
      if (!next) {
        const json = parseJsonBlock(text);
        next = isObj(json) ? jsonResult(json) : undefined;
      }
    }
    if (!next) break;
    out = { ...out, ...next };
  }
  return out;
}
