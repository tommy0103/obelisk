// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Prepares pure Markdown prose for remark-math + rehype-katex in coding-agent
// traces:
// 1. Protects non-math single `$` tokens (currency, shell/env variables,
//    positional args, embedded identifiers, bare URLs) before delimiter
//    normalization, while leaving code fences, indented code, inline code,
//    `$$...$$`, `\(...\)` and `\[...\]` untouched.
// 2. Normalizes LaTeX bracket delimiters (`\(...\)`, `\[...\]`) through
//    @assistant-ui/react-markdown's CommonMark-aware normalizer.
// 3. Promotes standalone single-line `$$...$$` (including normalized `\[...\]`)
//    into fenced display blocks so remark-math renders them in display mode.

import { normalizeMathDelimiters } from '@assistant-ui/react-markdown';

const ASCII_WORD = /[A-Za-z0-9_]/;
const WHITESPACE = /[ \t\r\n]/;
const BLANK_LINE = /\n[ \t\r]*\n/;
const MATH_SYNTAX = /[\\_^=<>+\-*/{}()[\]|~]/;
const ADJACENT_WORDS = /[A-Za-z]{3,}\s+[A-Za-z]{3,}/;
const TRAILING_SEPARATOR = /(?:[*/=<>,;:([{\u2013\u2014\u2212]|(?<![_^])[+-])$/;
const ORDINAL_OR_PLURAL_SUFFIX = /(?:th|st|nd|rd|s)(?![A-Za-z0-9_])/y;
const BARE_URL = /https?:\/\/[^\s<>()]+/y;
const STANDALONE_DOUBLE_DOLLAR = /^([ \t]*(?:>[ \t]*)*)\$\$([^\n$]+)\$\$[ \t]*$/;

interface FenceState {
  readonly char: '`' | '~';
  readonly length: number;
}

function runLength(text: string, start: number, char: string): number {
  let len = 0;
  while (text[start + len] === char) len += 1;
  return len;
}

function leadingColumns(line: string): { columns: number; index: number } {
  let columns = 0;
  let index = 0;
  while (index < line.length) {
    const ch = line[index];
    if (ch === ' ') columns += 1;
    else if (ch === '\t') columns += 4 - (columns % 4);
    else break;
    index += 1;
  }
  return { columns, index };
}

function stripQuotePrefix(line: string): { rest: string; hasQuote: boolean } {
  const match = /^[ \t]*(?:>[ \t]*)+/.exec(line);
  return match ? { rest: line.slice(match[0].length), hasQuote: true } : { rest: line, hasQuote: false };
}

function matchFenceOpen(line: string): FenceState | null {
  const { rest } = stripQuotePrefix(line);
  const { columns, index } = leadingColumns(rest);
  if (columns > 3) return null;
  const ch = rest[index];
  if (ch !== '`' && ch !== '~') return null;
  const length = runLength(rest, index, ch);
  if (length < 3) return null;
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (ch === '`' && rest.slice(index + length).includes('`')) return null;
  return { char: ch, length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  const { rest } = stripQuotePrefix(line);
  const { columns, index } = leadingColumns(rest);
  if (columns > 3) return false;
  if (rest[index] !== fence.char) return false;
  const length = runLength(rest, index, fence.char);
  if (length < fence.length) return false;
  return /^[ \t]*$/.test(rest.slice(index + length));
}

function isDisplayMathFenceLine(line: string): boolean {
  const { rest } = stripQuotePrefix(line);
  const { columns, index } = leadingColumns(rest);
  if (columns > 3) return false;
  return rest.startsWith('$$', index) && /^[ \t]*$/.test(rest.slice(index + 2));
}

function isIndentedCodeLine(line: string): boolean {
  if (/^[ \t]*$/.test(line)) return false;
  return leadingColumns(line).columns >= 4;
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed) return true;
  if (matchFenceOpen(line)) return true;
  return /^(?:#{1,6}(?:\s|$)|>|[-*+]\s|\d{1,9}[.)]\s|\$\$[ \t]*$)/.test(trimmed);
}

function codeSpanEnd(text: string, start: number, limit: number): number {
  const len = runLength(text, start, '`');
  const delim = '`'.repeat(len);
  let pos = text.indexOf(delim, start + len);
  while (pos !== -1 && pos < limit) {
    const closeLen = runLength(text, pos, '`');
    if (closeLen === len) return pos + closeLen;
    pos = text.indexOf(delim, pos + closeLen);
  }
  return -1;
}

function paragraphLimit(text: string, from: number): number {
  let pos = from;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) return text.length;
    const nextStart = nl + 1;
    const nextNl = text.indexOf('\n', nextStart);
    const nextLine = text.slice(nextStart, nextNl === -1 ? text.length : nextNl);
    if (/^[ \t\r]*$/.test(nextLine) || isBlockStarter(nextLine)) return nl;
    pos = nextStart;
  }
  return text.length;
}

function findInlineBracketEnd(text: string, start: number, limit: number): number {
  // Matches `\(...\)` or `\\(...\\)` within the current paragraph.
  const doubled = text.startsWith('\\\\(', start);
  const openLen = doubled ? 3 : 2;
  const close = doubled ? '\\\\)' : '\\)';
  let i = start + openLen;
  while (i < limit) {
    if (text.startsWith(close, i)) return i + close.length;
    if (text[i] === '`') {
      const end = codeSpanEnd(text, i, limit);
      i = end === -1 ? i + runLength(text, i, '`') : end;
      continue;
    }
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findDisplayBracketEnd(text: string, start: number): number {
  // Matches `\[...\]` or `\\[...\\]` without crossing blank lines.
  const doubled = text.startsWith('\\\\[', start);
  const openLen = doubled ? 3 : 2;
  const close = doubled ? '\\\\]' : '\\]';
  let i = start + openLen;
  while (i < text.length) {
    if (text.startsWith(close, i)) return i + close.length;
    if (text[i] === '\n') {
      const nextStart = i + 1;
      const nextNl = text.indexOf('\n', nextStart);
      const nextLine = text.slice(nextStart, nextNl === -1 ? text.length : nextNl);
      if (/^[ \t\r]*$/.test(nextLine)) return -1;
    }
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingSingleDollar(text: string, open: number, limit: number): number {
  let i = open + 1;
  while (i < limit) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = codeSpanEnd(text, i, limit);
      i = end === -1 ? i + runLength(text, i, '`') : end;
      continue;
    }
    if (ch === '$') {
      const count = runLength(text, i, '$');
      if (count === 1) return i;
      i += count;
      continue;
    }
    i += 1;
  }
  return -1;
}

function findClosingDoubleDollar(text: string, open: number, limit: number): number {
  let i = open + 2;
  while (i < limit) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = codeSpanEnd(text, i, limit);
      i = end === -1 ? i + runLength(text, i, '`') : end;
      continue;
    }
    if (ch === '$' && text[i + 1] === '$') return i + 2;
    i += 1;
  }
  return -1;
}

function isPlausibleInlineMathBody(body: string): boolean {
  if (!body || BLANK_LINE.test(body)) return false;
  if (WHITESPACE.test(body[0]) || WHITESPACE.test(body[body.length - 1])) return false;
  if (TRAILING_SEPARATOR.test(body)) return false;
  if (MATH_SYNTAX.test(body)) return true;
  return !ADJACENT_WORDS.test(body);
}

function isAllowedAfterClosingDollar(text: string, closeIndex: number): boolean {
  const after = text[closeIndex + 1];
  if (!after) return true;
  if (after === '$' || (after >= '0' && after <= '9')) return false;
  if (!ASCII_WORD.test(after)) return true;
  ORDINAL_OR_PLURAL_SUFFIX.lastIndex = closeIndex + 1;
  return ORDINAL_OR_PLURAL_SUFFIX.test(text);
}

function escapeNonMathDollarsInProse(block: string): string {
  if (!block.includes('$')) return block;
  let out = '';
  let copied = 0;
  let i = 0;
  let paraEnd = -1;
  const getParaEnd = (at: number): number => {
    if (at >= paraEnd) paraEnd = paragraphLimit(block, at);
    return paraEnd;
  };

  while (i < block.length) {
    const ch = block[i];

    // Skip `\\(...\\)` / `\(...\)` and `\\[...\\]` / `\[...\]` verbatim so
    // normalizeMathDelimiters handles them without double-escaping inner `\$`.
    if (ch === '\\') {
      if (block.startsWith('\\(', i) || block.startsWith('\\\\(', i)) {
        const end = findInlineBracketEnd(block, i, getParaEnd(i));
        if (end !== -1) {
          i = end;
          continue;
        }
      } else if (block.startsWith('\\[', i) || block.startsWith('\\\\[', i)) {
        const end = findDisplayBracketEnd(block, i);
        if (end !== -1) {
          i = end;
          continue;
        }
      }
      i = Math.min(i + 2, block.length);
      continue;
    }

    // Skip inline code spans verbatim.
    if (ch === '`') {
      const end = codeSpanEnd(block, i, getParaEnd(i));
      i = end === -1 ? i + runLength(block, i, '`') : end;
      continue;
    }

    // Skip bare HTTP(S) URLs so query/path `$` tokens stay untouched.
    if ((ch === 'h' || ch === 'H') && (block.startsWith('http://', i) || block.startsWith('https://', i))) {
      BARE_URL.lastIndex = i;
      const urlMatch = BARE_URL.exec(block);
      if (urlMatch) {
        i += urlMatch[0].length;
        continue;
      }
    }

    // Skip markdown link destinations `](...)` verbatim.
    if (ch === ']' && block[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < block.length && depth > 0 && block[j] !== '\n') {
        if (block[j] === '\\') j += 2;
        else {
          if (block[j] === '(') depth += 1;
          else if (block[j] === ')') depth -= 1;
          j += 1;
        }
      }
      if (depth === 0) {
        i = j;
        continue;
      }
    }

    if (ch !== '$') {
      i += 1;
      continue;
    }

    const dollars = runLength(block, i, '$');
    if (dollars >= 2) {
      if (dollars === 2) {
        const end = findClosingDoubleDollar(block, i, getParaEnd(i));
        if (end !== -1) {
          i = end;
          continue;
        }
      }
      i += dollars;
      continue;
    }

    // Single `$`: keep untouched only when it opens a plausible inline math span.
    const prev = i > 0 ? block[i - 1] : '';
    const next = block[i + 1] ?? '';
    const canOpen = (!prev || (!ASCII_WORD.test(prev) && prev !== '$')) && Boolean(next) && !WHITESPACE.test(next) && next !== '$';
    if (canOpen) {
      const close = findClosingSingleDollar(block, i, getParaEnd(i));
      if (close !== -1 && isAllowedAfterClosingDollar(block, close) && isPlausibleInlineMathBody(block.slice(i + 1, close))) {
        i = close + 1;
        continue;
      }
    }

    out += `${block.slice(copied, i)}\\$`;
    copied = i + 1;
    i += 1;
  }

  return copied === 0 ? block : out + block.slice(copied);
}

/**
 * Splits text into verbatim block regions (fenced code, indented code, fenced
 * `$$` display math) and prose regions, invoking `transformProse` only on prose.
 */
function transformProseBlocks(text: string, transformProse: (prose: string) => string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let proseLines: string[] = [];
  let fence: FenceState | null = null;
  let inMathFence = false;
  let prevBlank = true;
  let inIndentedCode = false;

  const flushProse = () => {
    if (proseLines.length === 0) return;
    out.push(transformProse(proseLines.join('\n')));
    proseLines = [];
  };

  for (const line of lines) {
    const blank = /^[ \t\r]*$/.test(line);

    if (fence) {
      out.push(line);
      if (isFenceClose(line, fence)) fence = null;
      prevBlank = false;
      continue;
    }

    if (inMathFence) {
      out.push(line);
      if (isDisplayMathFenceLine(line)) inMathFence = false;
      prevBlank = false;
      continue;
    }

    if (inIndentedCode) {
      if (blank || isIndentedCodeLine(line)) {
        out.push(line);
        prevBlank = blank;
        continue;
      }
      inIndentedCode = false;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence) {
      flushProse();
      fence = openedFence;
      out.push(line);
      prevBlank = false;
      continue;
    }

    if (isDisplayMathFenceLine(line)) {
      flushProse();
      inMathFence = true;
      out.push(line);
      prevBlank = false;
      continue;
    }

    if (prevBlank && isIndentedCodeLine(line)) {
      flushProse();
      inIndentedCode = true;
      out.push(line);
      prevBlank = false;
      continue;
    }

    proseLines.push(line);
    prevBlank = blank;
  }

  flushProse();
  return out.join('\n');
}

function promoteStandaloneDisplayMath(prose: string): string {
  if (!prose.includes('$$')) return prose;
  return prose
    .split('\n')
    .map((line) => {
      const match = STANDALONE_DOUBLE_DOLLAR.exec(line);
      if (!match) return line;
      const [, prefix, rawBody] = match;
      // Avoid touching 4+ space indented lines without a blockquote prefix.
      if (!prefix.includes('>') && leadingColumns(prefix).columns >= 4) return line;
      const body = rawBody.trim();
      if (!body) return line;
      return `${prefix}$$\n${prefix}${body}\n${prefix}$$`;
    })
    .join('\n');
}

/** Normalizes LaTeX math delimiters in pure Markdown prose while guarding shell/currency `$`. */
export function preprocessMath(text: string): string {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[') && !text.includes('[/math]') && !text.includes('[/inline]')) {
    return text;
  }
  const guarded = transformProseBlocks(text, escapeNonMathDollarsInProse);
  const normalized = normalizeMathDelimiters(guarded);
  return transformProseBlocks(normalized, promoteStandaloneDisplayMath);
}
