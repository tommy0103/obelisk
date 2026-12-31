// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

import {
  CAS_RAW_TURN_SPILL_BYTES,
  hasCasBlob,
  readCasBlobBytes,
  shouldSpillTurnToCas,
  writeCasBlobFromBuffer,
  writeCasBlobFromStream,
  writeHostedMemoryMarkdown,
} from '../packages/core/src/cas-blobs.ts';
import { encodeUsfTurnPayload, preferredUsfCodec } from '../packages/core/src/usf-codec.ts';
import { persistUsf, readSelfContainedMessageText } from '../packages/core/src/persist-usf.ts';
import { createQueryApi } from '../packages/core/src/query.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');

function makeLargeTurn(itemId, text, at) {
  const draft = {
    items: [
      { type: 'user', id: `${itemId}-u`, at, content: 'Inspect giant payload' },
      { type: 'assistant', id: itemId, parent: `${itemId}-u`, at, content: text },
    ],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

test('streaming 64 KiB CAS blob writer verifies SHA-256 atomically and cleans up .staging on mismatch', async () => {
  const dataDir = makeTempDir('obelisk-cas-stream-');
  const blobsDir = join(dataDir, 'blobs');

  const turn = makeLargeTurn('a-1', 'X'.repeat(128 * 1024), '2026-12-25T04:00:00.000Z');
  const codec = preferredUsfCodec();
  const compressed = encodeUsfTurnPayload(turn, codec);
  const sha256 = createHash('sha256').update(compressed).digest('hex');

  assert.equal(hasCasBlob(blobsDir, sha256), null);

  // Split compressed payload into small uneven chunks to exercise streaming pipeline.
  async function* chunks(buf, step) {
    for (let offset = 0; offset < buf.length; offset += step) {
      yield buf.subarray(offset, Math.min(buf.length, offset + step));
    }
  }

  const stored = await writeCasBlobFromStream({
    blobsDir,
    expectedSha256: sha256,
    codec,
    stream: Readable.from(chunks(compressed, 7000)),
  });
  assert.equal(stored.sha256, sha256);
  assert.equal(stored.bytes, compressed.length);
  assert.equal(stored.codec, codec);
  assert.notEqual(hasCasBlob(blobsDir, sha256), null);
  assert.deepEqual(readCasBlobBytes(blobsDir, sha256, codec), compressed);

  // Wrong expectedSha256 must fail closed and leave zero leftover files in `.staging/`.
  const wrongSha = 'f'.repeat(64);
  await assert.rejects(
    () =>
      writeCasBlobFromStream({
        blobsDir,
        expectedSha256: wrongSha,
        codec,
        stream: Readable.from(chunks(compressed, 4096)),
      }),
    /SHA-256 mismatch/i,
  );
  assert.equal(hasCasBlob(blobsDir, wrongSha), null);
  const stagingDir = join(blobsDir, '.staging');
  if (existsSync(stagingDir)) {
    assert.deepEqual(readdirSync(stagingDir), []);
  }

  // Invalid path-traversal sha256 parameter must reject before touching disk.
  await assert.rejects(
    () =>
      writeCasBlobFromStream({
        blobsDir,
        expectedSha256: '../evil',
        codec,
        stream: Readable.from([Buffer.from('bad')]),
      }),
    /Invalid CAS blob SHA-256/i,
  );

  // Spill threshold helper identifies turns > 4 MiB raw or > 2 MiB compressed.
  assert.equal(CAS_RAW_TURN_SPILL_BYTES, 4 * 1024 * 1024);
  assert.equal(shouldSpillTurnToCas({ rawBytes: 4 * 1024 * 1024 + 1, compressedBytes: 1024 }), true);
  assert.equal(shouldSpillTurnToCas({ rawBytes: 512 * 1024, compressedBytes: 2 * 1024 * 1024 + 1 }), true);
  assert.equal(shouldSpillTurnToCas({ rawBytes: 100 * 1024, compressedBytes: 20 * 1024 }), false);
});

test('persistUsf stores zstd+cas / deflate+cas pointers and transparently serves raw(), readSelfContainedMessageText(), and trace export', () => {
  const dataDir = makeTempDir('obelisk-cas-db-');
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const blobsDir = join(dataDir, 'blobs');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  const longBody = 'Lossless-CAS-Segment-'.repeat(1200); // > 24,000 chars (truncated to 10,000 in messages table)
  const turn1 = makeLargeTurn('msg-cas-1', longBody, '2026-12-25T05:00:00.000Z');
  const codec = preferredUsfCodec();
  const compressed = encodeUsfTurnPayload(turn1, codec);
  const casEntry = writeCasBlobFromBuffer({ blobsDir, payload: compressed, codec });

  const res = persistUsf(
    db,
    {
      origin: { machine_id: 'm_1234567890abcdef1234567890abcdef', machine_name: 'Remote Dev' },
      workspace: { project: 'quiet-zero', cwd: '/workspace/quiet-zero' },
      session: {
        usf: 1,
        id: 'cas-ses-1',
        harness: { name: 'codex' },
        turns: [turn1],
      },
    },
    {
      storeTurns: true,
      codec,
      scopeSessionId: 'remote-machine',
      casBlobs: new Map([[turn1.id, casEntry]]),
    },
  );
  assert.equal(res.ok, true);
  const storedSessionId = res.sessionId;

  // Verify SQLite usf_turns row stores `<codec>+cas` and tiny JSON pointer rather than raw compressed blob!
  const turnRow = db
    .prepare('SELECT codec, payload FROM usf_turns WHERE session_id = ? AND turn_id = ?')
    .get(storedSessionId, turn1.id);
  assert.equal(turnRow.codec, `${codec}+cas`);
  const pointer = JSON.parse(Buffer.from(turnRow.payload).toString('utf8'));
  assert.deepEqual(pointer, { sha256: casEntry.sha256, bytes: compressed.length });

  // 1. Desktop / Core full-text reader resolves CAS blob via db's pragma_database_list directory automatically!
  const fullPlain = readSelfContainedMessageText(
    db,
    storedSessionId,
    `${storedSessionId}:msg-cas-1`,
    '2026-12-25T05:00:00.000Z',
  );
  assert.equal(fullPlain, longBody);

  // 2. Query API raw() decompresses CAS blob losslessly!
  const api = createQueryApi(db);
  const rawHit = api.raw(`${storedSessionId}:msg-cas-1`, { offset: 0, limit: 50000 });
  assert.notEqual(rawHit, null);
  assert.equal(JSON.parse(rawHit.text).content, longBody);

  // 3. Lossless USF trace export reconstructs the full turn from CAS blob!
  const selected = selectIndexedSessions(db, { sessionIds: [storedSessionId] });
  const exported = exportIndexedSessionsAsUsf(db, selected);
  assert.equal(exported.length, 1);
  assert.equal(exported[0].session.turns[0].id, turn1.id);
  assert.equal(exported[0].session.turns[0].items[1].content, longBody);

  db.close();
});

test('hosted cross-machine memories isolate by <machine_id>/<project_slug>/<memory_id>.md and expose raw(memoryId) & memories({ includeContent: true })', () => {
  const dataDir = makeTempDir('obelisk-hosted-mem-');
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);

  const machineA = 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const machineB = 'm_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const mdA = '# Memory from Machine A\n\nAlways verify CAS SHA-256 before rename.\n';
  const mdB = '# Memory from Machine B\n\nSame project slug on another host never collides.\n';

  const pathA = writeHostedMemoryMarkdown({
    dataDir,
    machineId: machineA,
    projectSlug: '../quiet-zero/sub',
    memoryId: 'mem-1111',
    content: mdA,
  });
  const pathB = writeHostedMemoryMarkdown({
    dataDir,
    machineId: machineB,
    projectSlug: '../quiet-zero/sub',
    memoryId: 'mem-1111',
    content: mdB,
  });

  assert.notEqual(pathA, pathB);
  assert.ok(pathA.startsWith(join(dataDir, 'memories', machineA)));
  assert.ok(pathB.startsWith(join(dataDir, 'memories', machineB)));
  assert.equal(readFileSync(pathA, 'utf8'), mdA);
  assert.equal(readFileSync(pathB, 'utf8'), mdB);

  db.prepare(
    'INSERT INTO memories (id, session_id, project, path, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('mem-a1', null, 'quiet-zero', pathA, 'Verify CAS SHA-256 before atomic rename', '2026-12-25T06:00:00.000Z');
  db.prepare(
    'INSERT INTO memories (id, session_id, project, path, summary, created_at, deleted_at, deleted_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    'mem-b1',
    null,
    'quiet-zero',
    pathB,
    'Archived cross-machine memory note',
    '2026-12-25T06:01:00.000Z',
    '2026-12-25T06:02:00.000Z',
    'superseded',
  );

  const api = createQueryApi(db);

  // Default memories() omits content to keep rows compact & backward-compatible.
  const defaultRows = api.memories({ project: 'quiet-zero' });
  assert.equal(defaultRows.length, 1);
  assert.equal('content' in defaultRows[0], false);

  // memories({ includeContent: true }) inlines full markdown text!
  const withContent = api.memories({ project: 'quiet-zero', includeContent: true });
  assert.equal(withContent.length, 1);
  assert.equal(withContent[0].id, 'mem-a1');
  assert.equal(withContent[0].content, mdA);

  const ftsWithContent = api.memories({ query: 'SHA 256 atomic rename', includeContent: true });
  assert.equal(ftsWithContent.length, 1);
  assert.equal(ftsWithContent[0].content, mdA);
  assert.equal(typeof ftsWithContent[0].rank, 'number');

  // raw(memoryId) reads windowed full text and honors includeInactive for forgotten memories!
  const rawActive = api.raw('mem-a1', { offset: 0, limit: 24 });
  assert.deepEqual(rawActive, {
    text: mdA.slice(0, 24),
    totalLength: mdA.length,
    offset: 0,
    limit: 24,
    hasMore: true,
    visibility: 'visible',
  });

  assert.equal(api.raw('mem-b1'), null);
  const rawArchived = api.raw('mem-b1', { includeInactive: true });
  assert.deepEqual(rawArchived, {
    text: mdB,
    totalLength: mdB.length,
    offset: 0,
    limit: 10000,
    hasMore: false,
    visibility: 'inactive',
  });

  // Pathological delimiter runs must sanitize in linear O(N) time (no polynomial regex backtracking).
  const evilSlug = `a${'-'.repeat(40_000)}b`;
  const t0 = performance.now();
  const pathEvil = writeHostedMemoryMarkdown({
    dataDir,
    machineId: machineA,
    projectSlug: evilSlug,
    memoryId: `---mem-${'-'.repeat(40_000)}end.md`,
    content: mdA,
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `expected linear O(N) sanitization (< 50ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(readFileSync(pathEvil, 'utf8'), mdA);

  db.close();
});
