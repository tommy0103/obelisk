// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';

import {
  MAX_USF_TURN_UNCOMPRESSED_BYTES,
  decodeUsfTurnPayload,
} from '../packages/core/src/usf-codec.ts';
import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
import { validateUsf } from '../packages/core/src/usf-model.ts';
import { sanitizeTraceFilenameBase } from '../packages/core/src/trace-io.ts';
import { isUntaggedUnsafeStatId } from '../packages/core/src/providers/exact-stat.ts';

test('decodeUsfTurnPayload enforces maxOutputLength against deflate and zstd bombs', () => {
  const payload = Buffer.alloc(128 * 1024, 0x20);
  const deflated = zlib.deflateSync(payload);
  assert.throws(
    () => decodeUsfTurnPayload(deflated, 'deflate', 4096),
    (err) => err instanceof Error && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE',
  );
  if (typeof zlib.zstdCompressSync === 'function') {
    const zstd = zlib.zstdCompressSync(payload);
    assert.throws(
      () => decodeUsfTurnPayload(zstd, 'zstd', 4096),
      (err) => err instanceof Error && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE',
    );
  }
  assert.ok(MAX_USF_TURN_UNCOMPRESSED_BYTES >= 64 * 1024 * 1024);
  assert.throws(() => decodeUsfTurnPayload(deflated, 'deflate', 0), RangeError);
});

test('validateUsf enforces permutation-invariant ID uniqueness and allows own assistant tool_call id', () => {
  const mk = (items) => ({
    usf: 1,
    id: 's1',
    harness: { name: 'test' },
    turns: [{ id: computeUsfTurnId({ items }, 'local'), items }],
  });

  const itemThenTool = mk([
    { type: 'user', id: 'COLLIDE', content: 'hi' },
    { type: 'assistant', id: 'a1', content: [{ type: 'tool_call', id: 'COLLIDE', name: 'x', input: {} }] },
  ]);
  const toolThenItem = mk([
    { type: 'assistant', id: 'a1', content: [{ type: 'tool_call', id: 'COLLIDE', name: 'x', input: {} }] },
    { type: 'user', id: 'COLLIDE', content: 'hi' },
  ]);
  const toolThenAssistant = mk([
    { type: 'assistant', id: 'A', content: [{ type: 'tool_call', id: 'B', name: 'x', input: {} }] },
    { type: 'assistant', id: 'B', content: 'ok' },
  ]);
  const ownToolId = mk([
    { type: 'assistant', id: 'A', content: [{ type: 'tool_call', id: 'A', name: 'x', input: {} }] },
  ]);

  assert.equal(validateUsf(itemThenTool, { profile: 'local', verifyTurnIds: true }).length, 1);
  assert.equal(validateUsf(toolThenItem, { profile: 'local', verifyTurnIds: true }).length, 1);
  assert.equal(validateUsf(toolThenAssistant, { profile: 'local', verifyTurnIds: true }).length, 1);
  assert.deepEqual(validateUsf(ownToolId, { profile: 'local', verifyTurnIds: true }), []);
});

test('validateUsf rejects deeply nested JSON and run trees cleanly instead of overflowing the stack', () => {
  const mkDeep = (depth) => {
    let inner = [{ type: 'assistant', id: 'leaf', content: 'ok' }];
    for (let d = 0; d < depth; d++) {
      inner = [{ type: 'run', id: `r${d}`, run: { kind: 'agent', id: `ag${d}`, items: inner } }];
    }
    return {
      usf: 1,
      id: 'deep',
      harness: { name: 'test' },
      turns: [{ id: `lt1_${'0'.repeat(64)}`, items: inner }],
    };
  };
  // Semantic run-depth bound (well below JSON depth limit):
  const runProblems = validateUsf(mkDeep(65), { profile: 'local', verifyTurnIds: false });
  assert.ok(runProblems.some((p) => p.includes('nested run depth exceeds limit')));
  // Raw JSON nesting bound (prevents RangeError stack overflow in checkJsonModel):
  const jsonProblems = validateUsf(mkDeep(3200), { profile: 'local', verifyTurnIds: false });
  assert.ok(jsonProblems.some((p) => p.includes('JSON nesting depth exceeds limit')));
});

test('sanitizeTraceFilenameBase guards CONIN$/CONOUT$ and Unicode bidi controls', () => {
  const used = new Set();
  assert.match(sanitizeTraceFilenameBase('CONIN$', used), /^session_CONIN\$-[0-9a-f]{8}$/);
  assert.match(sanitizeTraceFilenameBase('CONOUT$', used), /^session_CONOUT\$-[0-9a-f]{8}$/);
  const bidi = sanitizeTraceFilenameBase('x\u202Etxt', used);
  assert.ok(!bidi.includes('\u202E'), 'bidi override must be stripped');
  assert.match(bidi, /^x_txt-[0-9a-f]{8}$/);
});

test('isUntaggedUnsafeStatId compares numeric value instead of raw string length', () => {
  assert.equal(isUntaggedUnsafeStatId('00000000000000042'), false);
  assert.equal(isUntaggedUnsafeStatId(String(Number.MAX_SAFE_INTEGER)), false);
  assert.equal(isUntaggedUnsafeStatId(String(BigInt(Number.MAX_SAFE_INTEGER) + 1n)), true);
});
