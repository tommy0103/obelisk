// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Rebuild the sanitized fixture of a paginated Codex thread. Companion of
// sanitize-codex-fixture.mjs, which zeroes the numbers a page chain depends on.
// The original pages are never committed; only the sanitized output is.
//
// - Parser branch fields keep their strings; every other string becomes `p-NNNN`.
//   Text inside a harness context envelope keeps the tag the parser hides it by.
// - Thread and rollout IDs map to fixed UUIDs, in file names and in records.
// - Timestamps become one second per record, in order. `ordinal` and
//   `end_ordinal_exclusive` are kept; every other number becomes 0.
// - `end_byte_offset` is moved to the same record boundary in the sanitized page.
//
//   node --experimental-strip-types scripts/sanitize-codex-pages.mjs \
//     --root <CODEX_HOME> --thread <thread id> --out tests/fixtures/codex/pages

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { readCodexLines } from '../packages/core/src/parsing.ts';
import { parseCodexRolloutName } from '../packages/core/src/providers/codex-pages.ts';

const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(`--${name}`) + 1];
const [root, thread, out] = ['root', 'thread', 'out'].map((name) => (args.includes(`--${name}`) ? flag(name) : undefined));
if (!root || !thread || !out) throw new Error('usage: --root <CODEX_HOME> --thread <id> --out <dir>');

const KEPT_STRINGS = new Set(['type', 'role', 'source', 'thread_source', 'history_mode', 'phase']);
const KEPT_NUMBERS = new Set(['ordinal', 'end_ordinal_exclusive']);
const pages = ['sessions', 'archived_sessions']
  .flatMap((dir) => {
    try { return readdirSync(join(root, dir), { recursive: true }).map((name) => join(root, dir, name)); } catch { return []; }
  })
  .map((path) => ({ path, name: parseCodexRolloutName(path) }))
  .filter(({ name }) => name?.threadRawId === thread)
  .sort((a, b) => (basename(a.path) < basename(b.path) ? -1 : 1));
if (pages.length < 2) throw new Error(`Thread ${thread} has ${pages.length} page(s); a page fixture needs at least two`);

const ids = new Map([[thread, '01a00000-0000-7000-8000-000000000000']]);
for (const { name } of pages) {
  if (!ids.has(name.rolloutId)) ids.set(name.rolloutId, `01a00000-0000-7000-8000-${String(ids.size).padStart(12, '0')}`);
}
const ENVELOPE = /^\s*<(environment_context|codex_internal_context)\b[^>]*>[\s\S]*<\/\1>\s*$/;
const placeholders = new Map();
const placeholder = (value) => {
  if (!placeholders.has(value)) placeholders.set(value, `p-${String(placeholders.size + 1).padStart(4, '0')}`);
  return placeholders.get(value);
};
let second = 0;
const time = (offset) => new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString();
const sanitize = (value, key) => {
  if (typeof value === 'string') {
    if (ids.has(value)) return ids.get(value);
    if (key === 'timestamp') return time(second);
    if (KEPT_STRINGS.has(key)) return value;
    const tag = ENVELOPE.exec(value)?.[1];
    return tag === undefined ? placeholder(value) : `<${tag}>${placeholder(value)}</${tag}>`;
  }
  if (typeof value === 'number') return KEPT_NUMBERS.has(key) ? value : 0;
  if (Array.isArray(value)) return value.map((item) => sanitize(item, key));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, sanitize(item, name)]));
};

mkdirSync(out, { recursive: true });
/** rollout ID → original end offset → sanitized end offset */
const boundaries = new Map();
for (const { path, name } of pages) {
  const started = time(second).slice(0, 19).replaceAll(':', '-');
  const moved = new Map();
  const lines = [];
  let size = 0;
  readCodexLines(path, (line, terminated, endOffset) => {
    if (!terminated) return;
    const original = JSON.parse(line);
    const record = sanitize(original);
    const base = original.type === 'session_meta' ? original.payload?.history_base : undefined;
    if (base) {
      const offset = boundaries.get(base.thread_id)?.get(base.end_byte_offset);
      if (offset === undefined) throw new Error('The thread continues another thread; choose one that is not a fork');
      record.payload.history_base.end_byte_offset = offset;
    }
    const sanitized = `${JSON.stringify(record)}\n`;
    lines.push(sanitized);
    size += Buffer.byteLength(sanitized);
    moved.set(endOffset, size);
    second++;
  });
  boundaries.set(name.rolloutId, moved);
  const suffix = name.rolloutId === name.threadRawId ? '' : `_${ids.get(name.rolloutId)}`;
  writeFileSync(join(out, `rollout-${started}-${ids.get(thread)}${suffix}.jsonl`), lines.join(''));
}
