// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

const PART_LINES = 80;
const PART_CHARS = 4000;

/** Whole lines, or a single line too long to lay out at once, in pieces. */
interface CodePart {
  readonly lines: number;
  readonly pieces: readonly string[];
}

/** Cuts one line, never through a surrogate pair. */
function cutLine(line: string): string[] {
  const pieces: string[] = [];
  for (let from = 0; from < line.length;) {
    let to = Math.min(from + PART_CHARS, line.length);
    if (to < line.length && /[\uD800-\uDBFF]/.test(line[to - 1])) to--;
    pieces.push(line.slice(from, to));
    from = to;
  }
  return pieces;
}

/** Splits text into parts small enough to lay out one at a time. Joined by newlines they are the text again. */
export function codeParts(text: string): CodePart[] {
  const parts: CodePart[] = [];
  let from = 0; // where the open part starts
  let lines = 0;
  const close = (end: number) => {
    if (lines > 0) parts.push({ lines, pieces: [text.slice(from, end)] });
    lines = 0;
  };
  for (let start = 0; start <= text.length;) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    if (end - start > PART_CHARS) {
      close(start - 1);
      parts.push({ lines: 1, pieces: cutLine(text.slice(start, end)) });
      from = end + 1;
    } else {
      if (lines === PART_LINES || (lines > 0 && end - from > PART_CHARS)) {
        close(start - 1);
        from = start;
      }
      lines++;
    }
    start = end + 1;
  }
  close(text.length);
  return parts;
}
