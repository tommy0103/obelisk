// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { hashZstdDecompressedFile, readCodexRolloutInfo } from '../packages/core/src/parsing.ts';
import { RetryableSourceReadError } from '../packages/core/src/providers/source-read-error.ts';
import { makeTempDir } from './temp-dirs.mjs';

function makeRolloutPayload(id, extraMeta = {}, trailingLines = []) {
  const lines = [
    JSON.stringify({
      timestamp: '2026-06-10T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        id,
        cwd: '/proj',
        cli_version: '1.2',
        timestamp: '2026-06-10T10:00:00Z',
        ...extraMeta,
      },
    }),
    JSON.stringify({
      timestamp: '2026-06-10T10:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `hello from ${id}` }],
      },
    }),
    ...trailingLines,
  ];
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function writeZstRollout(filePath, payload) {
  writeFileSync(filePath, zstdCompressSync(payload));
}

test('readCodexRolloutInfo and hashZstdDecompressedFile return isolated clones and invalidate on rewrite or rename', () => {
  const dir = makeTempDir('codex-zst-cache-');
  const filePath = join(dir, 'rollout-2026-06-10T10-00-00-019e8951-3e7d-7343-a3e3-05bff48a317d.jsonl.zst');
  const idA = '019e8951-3e7d-7343-a3e3-05bff48a317d';
  const idB = '019e8951-3e7d-7343-a3e3-05bff48a317e';
  const idC = '019e8951-3e7d-7343-a3e3-05bff48a317f';

  const payloadA = makeRolloutPayload(idA);
  writeZstRollout(filePath, payloadA);
  const expectedHashA = createHash('sha256').update(payloadA).digest('hex');

  const first = readCodexRolloutInfo(filePath);
  assert.equal(first.meta?.id, idA);
  assert.equal(first.guardian, null);
  // Mutating a returned object must never pollute the cache.
  first.meta.id = 'mutated-id';
  first.meta.cwd = '/corrupted';

  const second = readCodexRolloutInfo(filePath);
  assert.equal(second.meta?.id, idA);
  assert.equal(second.meta?.cwd, '/proj');
  assert.equal(hashZstdDecompressedFile(filePath), expectedHashA);
  assert.equal(hashZstdDecompressedFile(filePath), expectedHashA);

  // Overwriting in place with same mtime still changes ctime/size and invalidates both caches.
  const origStat = statSync(filePath);
  const payloadB = makeRolloutPayload(idB);
  writeZstRollout(filePath, payloadB);
  utimesSync(filePath, origStat.atime, origStat.mtime);
  const expectedHashB = createHash('sha256').update(payloadB).digest('hex');

  assert.equal(readCodexRolloutInfo(filePath).meta?.id, idB);
  assert.equal(hashZstdDecompressedFile(filePath), expectedHashB);

  // Atomic rename replacement changes inode and invalidates both caches.
  const tmpPath = join(dir, 'replacement.jsonl.zst');
  const payloadC = makeRolloutPayload(idC);
  writeZstRollout(tmpPath, payloadC);
  renameSync(tmpPath, filePath);
  const expectedHashC = createHash('sha256').update(payloadC).digest('hex');

  assert.equal(readCodexRolloutInfo(filePath).meta?.id, idC);
  assert.equal(hashZstdDecompressedFile(filePath), expectedHashC);
});

test('warm .jsonl.zst caches still enforce verifyFd, EACCES readability, and byte/chunk callbacks', () => {
  const dir = makeTempDir('codex-zst-cache-guard-');
  const filePath = join(dir, 'rollout-2026-06-10T10-00-00-019e8951-3e7d-7343-a3e3-05bff48a3180.jsonl.zst');
  const id = '019e8951-3e7d-7343-a3e3-05bff48a3180';
  const payload = makeRolloutPayload(id);
  writeZstRollout(filePath, payload);
  const expectedHash = createHash('sha256').update(payload).digest('hex');

  // Populate both caches.
  assert.equal(readCodexRolloutInfo(filePath).meta?.id, id);
  assert.equal(hashZstdDecompressedFile(filePath), expectedHash);

  // verifyFd must still run against the opened fd on cache hits.
  let verifyInfoCalls = 0;
  assert.throws(
    () => readCodexRolloutInfo(filePath, {
      verifyFd: () => {
        verifyInfoCalls += 1;
        throw new Error('rejected descriptor for rollout info');
      },
    }),
    /rejected descriptor for rollout info/,
  );
  assert.equal(verifyInfoCalls, 1);

  let verifyHashCalls = 0;
  assert.throws(
    () => hashZstdDecompressedFile(filePath, {
      verifyFd: () => {
        verifyHashCalls += 1;
        throw new Error('rejected descriptor for digest');
      },
    }),
    /rejected descriptor for digest/,
  );
  assert.equal(verifyHashCalls, 1);

  // Callers passing onBytesRead or onDecodedChunk bypass the cache so callbacks always observe bytes.
  let bytesRead = 0;
  let decodedBytes = 0;
  const observed = readCodexRolloutInfo(filePath, {
    onBytesRead: (n) => { bytesRead += n; },
    onDecodedChunk: (chunk) => { decodedBytes += chunk.length; },
  });
  assert.equal(observed.meta?.id, id);
  assert.ok(bytesRead > 0);
  assert.equal(decodedBytes, payload.length);

  // Making a cached file unreadable must throw instead of returning stale cache data.
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    chmodSync(filePath, 0o000);
    try {
      assert.throws(() => readCodexRolloutInfo(filePath), { code: 'EACCES' });
      assert.throws(() => hashZstdDecompressedFile(filePath), { code: 'EACCES' });
    } finally {
      chmodSync(filePath, 0o644);
    }
    assert.equal(readCodexRolloutInfo(filePath).meta?.id, id);
    assert.equal(hashZstdDecompressedFile(filePath), expectedHash);
  }
});

test('corrupt .jsonl.zst archives are never cached and oversized metadata bypasses cache safely', () => {
  const dir = makeTempDir('codex-zst-cache-bounds-');
  const corruptPath = join(dir, 'corrupt.jsonl.zst');
  writeFileSync(corruptPath, Buffer.from('not-a-zstd-frame', 'utf8'));

  assert.throws(() => readCodexRolloutInfo(corruptPath));
  assert.throws(() => readCodexRolloutInfo(corruptPath));
  assert.throws(() => hashZstdDecompressedFile(corruptPath));

  // Oversized session_meta (> 256 KiB serialized) skips caching without failing.
  const bigId = '019e8951-3e7d-7343-a3e3-05bff48a3181';
  const bigPath = join(dir, 'oversized-meta.jsonl.zst');
  const bigPad = 'x'.repeat(180 * 1024);
  const bigPayload = makeRolloutPayload(bigId, { bigPad });
  writeZstRollout(bigPath, bigPayload);

  const firstBig = readCodexRolloutInfo(bigPath);
  const secondBig = readCodexRolloutInfo(bigPath);
  assert.equal(firstBig.meta?.id, bigId);
  assert.equal(secondBig.meta?.bigPad, bigPad);
  assert.notEqual(firstBig.meta, secondBig.meta);
});

test('in-place mutation during verifyFd still throws RetryableSourceReadError on warm cache hits', () => {
  const dir = makeTempDir('codex-zst-cache-race-');
  const idA = '019e8951-3e7d-7343-a3e3-05bff48a3182';
  const idB = '019e8951-3e7d-7343-a3e3-05bff48a3183';
  const filePath = join(dir, 'race.jsonl.zst');
  const payloadA = makeRolloutPayload(idA);
  const payloadB = makeRolloutPayload(idB, { note: 'rewritten-mid-read' });
  writeZstRollout(filePath, payloadA);

  // Warm both caches.
  assert.equal(readCodexRolloutInfo(filePath).meta?.id, idA);
  const hashA = hashZstdDecompressedFile(filePath);
  assert.equal(hashA, createHash('sha256').update(payloadA).digest('hex'));

  // Mutating the opened file inside verifyFd must raise RetryableSourceReadError on readCodexRolloutInfo.
  assert.throws(
    () => readCodexRolloutInfo(filePath, {
      verifyFd: () => {
        writeZstRollout(filePath, payloadB);
      },
    }),
    (error) => error instanceof RetryableSourceReadError,
  );

  // Re-warm with payloadB and verify hashZstdDecompressedFile also rejects in-place mutation during verifyFd.
  const hashB = hashZstdDecompressedFile(filePath);
  assert.equal(hashB, createHash('sha256').update(payloadB).digest('hex'));
  assert.throws(
    () => hashZstdDecompressedFile(filePath, {
      verifyFd: () => {
        writeZstRollout(filePath, payloadA);
      },
    }),
    (error) => error instanceof RetryableSourceReadError,
  );
});
