// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Regression tests for issue #459: streaming JCS turn hashing and streaming atomic
// trace serialization must handle sessions exceeding V8's maximum string length.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { writeFileAtomicStream } from '../packages/core/src/trace-io.ts';
import { canonicalizeUsfJson, computeUsfTurnId, sha256Hex } from '../packages/core/src/usf-hash.ts';
import { serializeTrace, writeSerializedTrace } from '../packages/core/src/usf-interop.ts';
import { makeTempDir } from './temp-dirs.mjs';

const nodeSha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

test('streaming sha256Hex matches node:crypto across block, slice, and surrogate boundaries', () => {
  const cases = [
    '',
    'a',
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(63),
    'x'.repeat(64),
    'x'.repeat(65),
    'x'.repeat(119),
    'x'.repeat(120),
    'x'.repeat(128),
    'héllo 世界 🚀',
    // High/low surrogate pair straddling the 16,384 UTF-16 code unit slice boundary
    `${'a'.repeat(16_383)}🚀${'b'.repeat(200)}`,
    'z'.repeat(70_000),
    '😀'.repeat(20_000),
  ];
  for (const text of cases) {
    assert.equal(sha256Hex(text), nodeSha256(text));
  }
});

test('streaming computeUsfTurnId preserves JCS digest contract', () => {
  const turn = {
    duration_ms: 42,
    items: [
      {
        kind: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'héllo 🚀' }],
      },
    ],
  };
  const expectedLocal = `lt1_${nodeSha256(canonicalizeUsfJson(turn))}`;
  const expectedPublished = `pt1_${nodeSha256(canonicalizeUsfJson(turn))}`;
  assert.equal(computeUsfTurnId(turn, 'local'), expectedLocal);
  assert.equal(computeUsfTurnId(turn, 'published'), expectedPublished);
});

test('writeSerializedTrace matches JSON.stringify output byte-for-byte', () => {
  const env = {
    session: {
      id: '12345678-abcd-4000-8000-123456789abc',
      schema_version: '1.0',
      profile: 'local',
      provider: 'codex',
      turns: [
        {
          id: 'lt1_' + '0'.repeat(64),
          items: [
            {
              kind: 'message',
              role: 'assistant',
              content: [{ type: 'text', text: 'line1\n"quoted"\t🚀' }],
              extra: {
                emptyArr: [],
                emptyObj: {},
                onlyUndef: { a: undefined, b: () => {} },
                arrWithGaps: [1, undefined, Number.NaN, Infinity, -0, null, true, false],
              },
            },
          ],
        },
      ],
    },
  };

  assert.equal(
    serializeTrace([env], { format: 'usf', profile: 'local', pretty: true }),
    `${JSON.stringify(env, null, 2)}\n`,
  );
  assert.equal(
    serializeTrace([env], { format: 'usf', profile: 'local', pretty: false }),
    `${JSON.stringify(env)}\n`,
  );
  assert.equal(
    serializeTrace([env, env], { format: 'usf', profile: 'local' }),
    `${JSON.stringify(env)}\n${JSON.stringify(env)}\n`,
  );
  assert.equal(serializeTrace([], { format: 'usf', profile: 'local' }), '');
});

test('writeFileAtomicStream preserves existing output and removes temp files on error', () => {
  const dir = makeTempDir('obelisk-atomic-stream-');
  const target = join(dir, 'trace.usf.json');
  writeFileSync(target, '{"original":true}\n', 'utf8');

  assert.throws(
    () =>
      writeFileAtomicStream(target, (emit) => {
        emit('{"partial":');
        throw new Error('simulated mid-stream failure');
      }),
    /simulated mid-stream failure/,
  );

  assert.equal(readFileSync(target, 'utf8'), '{"original":true}\n');
  assert.deepEqual(readdirSync(dir), ['trace.usf.json']);
});

test('large USF conversions beyond V8 max string length hash and write atomically', () => {
  const oneMiB = 'x'.repeat(1024 * 1024);

  // One turn with 540 x 1 MiB items (> 536,870,888 UTF-16 code units).
  const oneTurnItems = [];
  for (let i = 0; i < 540; i++) {
    oneTurnItems.push({
      kind: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: oneMiB }],
    });
  }
  const turnId = computeUsfTurnId({ items: oneTurnItems }, 'local');
  assert.match(turnId, /^lt1_[0-9a-f]{64}$/);

  // Many turns (540 x 1 MiB) streamed atomically to disk (> 540 MiB output).
  const manyTurns = [];
  for (let i = 0; i < 540; i++) {
    manyTurns.push({
      id: `lt1_${String(i).padStart(64, '0')}`,
      items: [
        {
          kind: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: oneMiB }],
        },
      ],
    });
  }
  const env = {
    session: {
      id: '12345678-abcd-4000-8000-123456789abc',
      schema_version: '1.0',
      profile: 'local',
      provider: 'codex',
      turns: manyTurns,
    },
  };

  const dir = makeTempDir('obelisk-large-usf-');
  const outPath = join(dir, 'many.usf.json');
  writeFileAtomicStream(outPath, (emit) => {
    writeSerializedTrace([env], { format: 'usf', profile: 'local', pretty: true }, emit);
  });

  const size = statSync(outPath).size;
  assert.ok(size > 536_870_888, `expected output > V8 max string length, got ${size}`);
  assert.deepEqual(readdirSync(dir), ['many.usf.json']);
});
