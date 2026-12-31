// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// The private zstd handle is a Node implementation detail. When its shape is
// gone, createZstdFrameDecoder() falls back to a one-shot decoder that
// materializes one frame at a time — the path a Node upgrade would silently
// select, and the one whose memory bound is per frame rather than per buffer.
// Node pinning means no real Node build reaches it, so it is forced here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as zlib from 'node:zlib';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeTempDir } from './temp-dirs.mjs';
import { namedExportsOf } from './module-namespace.mjs';

test('the one-shot fallback reads the same lines when the private handle is unavailable', async (t) => {
  const decoded = [];
  t.mock.module('node:zlib', {
    namedExports: {
      ...namedExportsOf(zlib),
      createZstdDecompress: (options) => {
        const stream = zlib.createZstdDecompress(options);
        Object.defineProperty(stream, '_handle', { value: undefined, configurable: true });
        return stream;
      },
      zstdDecompressSync: (input, options) => {
        decoded.push(input.length);
        return zlib.zstdDecompressSync(input, options);
      },
    },
  });

  const { readCodexLines } = await import('../packages/core/src/parsing.ts');
  const dir = makeTempDir('obelisk-codex-zst-fallback-');
  const parts = ['alpha\n', 'beta\n', `long: ${'z'.repeat(4096)}\n`, 'tail'];
  const path = join(dir, 'rollout.jsonl.zst');
  writeFileSync(path, Buffer.concat(parts.map((part) => zlib.zstdCompressSync(Buffer.from(part, 'utf8')))));

  const lines = [];
  readCodexLines(path, (line, terminated) => { lines.push([line, terminated]); });

  // The one-shot decoder is what the fallback uses, so it saw every frame.
  assert.equal(decoded.length, parts.length, 'the fallback decoded each frame with zstdDecompressSync');
  assert.deepEqual(lines, [
    ['alpha', true],
    ['beta', true],
    [`long: ${'z'.repeat(4096)}`, true],
    ['tail', false],
  ]);
});
