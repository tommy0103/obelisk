// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import { parseQueryConcurrency } from '../packages/core/src/query-pool.ts';
import {
  ObeliskServerAlreadyRunningError,
  startObeliskServer,
} from '../packages/core/src/serve-http.ts';
import {
  decodeSyncPushBody,
  encodeSyncPushBody,
} from '../packages/core/src/sync-protocol.ts';
import { encodeUsfTurnPayload, preferredUsfCodec } from '../packages/core/src/usf-codec.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { makeTempDir } from './temp-dirs.mjs';

function makeTurn(userId, userText, asstId, asstText, at) {
  const draft = {
    items: [
      { type: 'user', id: userId, at, content: userText },
      { type: 'assistant', id: asstId, parent: userId, at, content: asstText },
    ],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

test('parseQueryConcurrency resolves low/medium/high presets and enforces 1..32 integer bounds', () => {
  assert.equal(parseQueryConcurrency(undefined), 4);
  assert.equal(parseQueryConcurrency('low'), 2);
  assert.equal(parseQueryConcurrency('medium'), 4);
  assert.equal(parseQueryConcurrency('high'), 8);
  assert.equal(parseQueryConcurrency('6'), 6);
  assert.equal(parseQueryConcurrency(12), 12);
  assert.throws(() => parseQueryConcurrency('0'), /concurrency/i);
  assert.throws(() => parseQueryConcurrency('33'), /concurrency/i);
  assert.throws(() => parseQueryConcurrency('ultra'), /concurrency/i);
});

test('ObeliskServer enforces header-first auth, anti-browser headers, EADDRINUSE self vs foreign port handling, CAS streaming, query pool watchdog, attune hosted memories, and NDJSON trace export', async () => {
  const dataDir = makeTempDir('obelisk-http-srv-');
  const srv = await startObeliskServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
    queryConcurrency: 2,
    queryStepTimeoutMs: 2500,
    queryTimeoutSec: 15,
  });

  try {
    assert.ok(srv.issuedToken && srv.issuedToken.startsWith('obk_'));
    const baseUrl = srv.baseUrl;
    const authHeaders = {
      authorization: `Bearer ${srv.issuedToken}`,
    };

    // 1. Unauthenticated request is rejected 401 with anti-browser security headers and zero CORS.
    const unauthRes = await fetch(`${baseUrl}/v1/health`);
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(unauthRes.headers.get('cache-control'), 'no-store');
    assert.equal(unauthRes.headers.get('access-control-allow-origin'), null);

    // 2. Authenticated health check succeeds.
    const healthRes = await fetch(`${baseUrl}/v1/health`, { headers: authHeaders });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.security_mode, 'private');
    assert.equal(health.server_machine_id, srv.serverMachine.machine_id);

    // 3. EADDRINUSE handling:
    //    (a) Same dataDir attempting to bind same port detects its own active server via server.lock.json + /v1/health!
    await assert.rejects(
      () =>
        startObeliskServer({
          dataDir,
          host: '127.0.0.1',
          port: srv.port,
          localWatch: false,
        }),
      (err) => err instanceof ObeliskServerAlreadyRunningError && err.port === srv.port,
    );

    //    (b) Foreign process occupying a port fails closed without drifting to another port!
    const foreignServer = createServer((_req, res) => {
      res.writeHead(200);
      res.end('not obelisk');
    });
    await new Promise((resolve) => foreignServer.listen(0, '127.0.0.1', resolve));
    const foreignPort = foreignServer.address().port;
    const otherDataDir = makeTempDir('obelisk-http-other-');
    try {
      await assert.rejects(
        () =>
          startObeliskServer({
            dataDir: otherDataDir,
            host: '127.0.0.1',
            port: foreignPort,
            localWatch: false,
          }),
        /already in use|never silently shifts/i,
      );
    } finally {
      await new Promise((resolve) => foreignServer.close(resolve));
    }

    // 4. Register Client Machine A & upload a streaming CAS blob + push session with invocation nonce!
    const machineA = {
      machine_id: 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      machine_secret: 'machine_A_high_entropy_secret_value_0123456789abcdef',
      machine_name: 'Laptop-A',
    };
    const regRes = await fetch(`${baseUrl}/v1/machines/register`, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(machineA),
    });
    assert.equal(regRes.status, 200);

    const machineHeaders = {
      ...authHeaders,
      'x-obelisk-machine-id': machineA.machine_id,
      'x-obelisk-machine-secret': machineA.machine_secret,
    };

    const codec = preferredUsfCodec();
    const casTurn = makeTurn(
      'u-cas',
      'obelisk --search "cas-needle" --nonce obq-remote-nonce-99',
      'a-cas',
      'CAS-Answer-'.repeat(2000),
      new Date().toISOString(),
    );
    const compressedTurn = encodeUsfTurnPayload(casTurn, codec);
    const blobSha = createHash('sha256').update(compressedTurn).digest('hex');

    const headMiss = await fetch(`${baseUrl}/v1/blobs/${blobSha}`, {
      method: 'HEAD',
      headers: machineHeaders,
    });
    assert.equal(headMiss.status, 404);

    // SHA-256 mismatch on PUT fails 400
    const badPut = await fetch(`${baseUrl}/v1/blobs/${'0'.repeat(64)}`, {
      method: 'PUT',
      headers: { ...machineHeaders, 'x-obelisk-blob-codec': codec },
      body: compressedTurn,
    });
    assert.equal(badPut.status, 400);

    const goodPut = await fetch(`${baseUrl}/v1/blobs/${blobSha}`, {
      method: 'PUT',
      headers: { ...machineHeaders, 'x-obelisk-blob-codec': codec },
      body: compressedTurn,
    });
    assert.equal(goodPut.status, 200);

    const headHit = await fetch(`${baseUrl}/v1/blobs/${blobSha}`, {
      method: 'HEAD',
      headers: machineHeaders,
    });
    assert.equal(headHit.status, 200);

    const clientCwd = '/Users/alice/projects/quiet-zero';
    const pushEncoded = encodeSyncPushBody(
      {
        patches: [
          {
            mode: 'patch',
            session_id: 'ses-remote-1',
            workspace: { project: 'quiet-zero', cwd: clientCwd, branch: 'feat/serve' },
            harness: { name: 'claude' },
            title: 'Remote Stateful Sync Session',
            previous_head: null,
            replace_from: 0,
            turns: [
              {
                cas_ref: {
                  turn_id: casTurn.id,
                  sha256: blobSha,
                  codec,
                  bytes: compressedTurn.byteLength,
                },
              },
            ],
          },
        ],
      },
      codec,
    );

    const pushRes = await fetch(`${baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: {
        ...machineHeaders,
        'content-type': 'application/octet-stream',
        'content-encoding': pushEncoded.encoding,
      },
      body: new Uint8Array(pushEncoded.buffer),
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.results[0].ok, true);
    const scopedSid = `${machineA.machine_id}@ses-remote-1`;
    assert.equal(pushJson.results[0].stored_session_id, scopedSid);

    // 5. /v1/rpc/search resolves cross-machine invocationNonce (`is_invoking: true`)!
    const searchRes = await fetch(`${baseUrl}/v1/rpc/search`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'CAS Answer',
        opts: { limit: 5 },
        invocationNonce: 'obq-remote-nonce-99',
      }),
    });
    assert.equal(searchRes.status, 200);
    const hits = await searchRes.json();
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, scopedSid);
    assert.equal(hits[0].session.is_invoking, true);

    // 6. /v1/rpc/query injects client cwd into overview() and reads lossless CAS turn via raw()!
    const queryRes = await fetch(`${baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: `${clientCwd}/packages/core`,
        invocationNonce: 'obq-remote-nonce-99',
        script: `
          const ov = overview();
          const full = raw(${JSON.stringify(`${scopedSid}:a-cas`)}, { limit: 50000 });
          return {
            cwd: ov.current.cwd,
            project: ov.current.project?.project,
            invoking: ov.current.session_id,
            rawLen: JSON.parse(full.text).content.length,
          };
        `,
      }),
    });
    assert.equal(queryRes.status, 200);
    const queryPayload = await queryRes.json();
    assert.deepEqual(queryPayload.result, {
      cwd: `${clientCwd}/packages/core`,
      project: 'quiet-zero',
      invoking: scopedSid,
      rawLen: 'CAS-Answer-'.repeat(2000).length,
    });

    // 7. Step stall watchdog kills an infinite loop / stalled query child via SIGKILL and recovers pool for next query!
    const stallRes = await fetch(`${baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        script: 'while (true) {}',
      }),
    });
    assert.equal(stallRes.status, 400);
    const stallErr = await stallRes.json();
    assert.match(stallErr.error, /timed out|timeout|stalled/i);

    // Oversized > 16 MiB query response fails closed!
    const hugeRes = await fetch(`${baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        script: 'return "Z".repeat(17 * 1024 * 1024);',
      }),
    });
    assert.equal(hugeRes.status, 400);
    const hugeErr = await hugeRes.json();
    assert.match(hugeErr.error, /16 MiB/i);

    // Pool recovers cleanly for subsequent queries!
    const afterStallRes = await fetch(`${baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ script: 'return sessions().length;' }),
    });
    assert.equal(afterStallRes.status, 200);
    assert.equal((await afterStallRes.json()).result, 1);

    // 8. /v1/rpc/attune executes server-side against SQLite, persists client_files into memories/<machine_id>/<project>/<id>.md,
    //    allows reading via raw(memId) & memories({ includeContent: true }), and supports forget()!
    const mdText = '# Remote Sync Architecture\n\nAlways verify CAS digests before atomic rename.\n';
    const attuneRememberRes = await fetch(`${baseUrl}/v1/rpc/attune`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: clientCwd,
        client_files: {
          'notes/cas-rule.md': mdText,
        },
        script: `
          const created = remember({
            path: 'notes/cas-rule.md',
            session_id: 'ses-remote-1',
            summary: 'Verify CAS digests before atomic rename in remote sync',
          });
          return created;
        `,
      }),
    });
    assert.equal(attuneRememberRes.status, 200);
    const remembered = (await attuneRememberRes.json()).result;
    assert.match(remembered.id, /^mem-/);
    assert.equal(remembered.project, 'quiet-zero');
    assert.equal(readFileSync(remembered.path, 'utf8'), mdText);
    assert.ok(remembered.path.startsWith(join(dataDir, 'memories', machineA.machine_id, 'quiet-zero')));

    const recallRes = await fetch(`${baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        script: `
          const list = memories({ includeContent: true });
          const full = raw(${JSON.stringify(remembered.id)});
          return { count: list.length, inline: list[0].content, rawText: full.text, sesId: list[0].session_id };
        `,
      }),
    });
    assert.equal(recallRes.status, 200);
    assert.deepEqual((await recallRes.json()).result, {
      count: 1,
      inline: mdText,
      rawText: mdText,
      sesId: scopedSid,
    });

    const attuneForgetRes = await fetch(`${baseUrl}/v1/rpc/attune`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        script: `
          const first = forget({ id: ${JSON.stringify(remembered.id)}, reason: 'superseded by ADR-0022' });
          const second = forget({ id: ${JSON.stringify(remembered.id)}, reason: 'duplicate call' });
          return { first, second };
        `,
      }),
    });
    assert.equal(attuneForgetRes.status, 200);
    const forgotten = (await attuneForgetRes.json()).result;
    assert.equal(forgotten.first.already_deleted, undefined);
    assert.equal(forgotten.second.already_deleted, true);

    // 9. /v1/rpc/trace-export streams NDJSON line-by-line & /v1/rpc/trace-import imports sessions!
    const exportRes = await fetch(`${baseUrl}/v1/rpc/trace-export`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ filter: { all: true } }),
    });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-type') ?? '', /application\/x-ndjson/i);
    const ndjsonText = await exportRes.text();
    const lines = ndjsonText.trim().split('\n');
    assert.equal(lines.length, 1);
    const exportedEnv = JSON.parse(lines[0]);
    assert.equal(exportedEnv.session.id, scopedSid);

    const importTurn = makeTurn('u-imp', 'imported over rpc', 'a-imp', 'imported reply', '2026-12-25T08:00:00.000Z');
    const importRes = await fetch(`${baseUrl}/v1/rpc/trace-import`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        envelopes: [
          {
            origin: { machine_id: 'imported-archive', machine_name: 'Archive' },
            session: {
              usf: 1,
              id: 'ext-trace-1',
              harness: { name: 'pi' },
              turns: [importTurn],
            },
          },
        ],
      }),
    });
    assert.equal(importRes.status, 200);
    const importJson = await importRes.json();
    assert.equal(importJson.ok, true);
    assert.deepEqual(importJson.importedSessions, ['ext-trace-1']);

    // Both bounds name the imported turn's instant, 08:00 UTC.
    const bounded = await fetch(`${baseUrl}/v1/rpc/trace-export`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ filter: {
        sessionIds: ['ext-trace-1'],
        after: '2026-12-25T16:00:00+08:00',
        before: '2026-12-25T03:00:00-05:00',
      } }),
    });
    assert.equal(bounded.status, 200);
    const ids = (await bounded.text()).split('\n').filter(Boolean).map(line => JSON.parse(line).session.id);
    assert.deepEqual(ids, ['ext-trace-1']);
  } finally {
    await srv.close();
  }
});

test('Issue #464: POST /v1/sync/push and decodeSyncPushBody return HTTP 400 on malformed JSON or corrupt compressed payloads while preserving 413 on >32 MiB overflow', async () => {
  const toArrayBuffer = (buf) => {
    const ab = new ArrayBuffer(buf.byteLength);
    new Uint8Array(ab).set(buf);
    return ab;
  };

  // 1. Direct `decodeSyncPushBody` contract assertions.
  assert.throws(
    () => decodeSyncPushBody(toArrayBuffer(Buffer.from('{corrupt json', 'utf8')), 'identity'),
    (err) => err instanceof Error && err.statusCode === 400,
  );
  assert.throws(
    () => decodeSyncPushBody(toArrayBuffer(Buffer.from('not-valid-deflate-stream', 'utf8')), 'deflate'),
    (err) => err instanceof Error && err.statusCode === 400,
  );
  if (typeof zlib.zstdDecompressSync === 'function') {
    assert.throws(
      () => decodeSyncPushBody(toArrayBuffer(Buffer.from('not-valid-zstd-stream', 'utf8')), 'zstd'),
      (err) => err instanceof Error && err.statusCode === 400,
    );
  }
  // > 32 MiB decompressed zip-bomb MUST still return statusCode 413 (not downgraded to 400).
  const zipBomb = zlib.deflateSync(
    Buffer.from(JSON.stringify({ patches: [], pad: 'A'.repeat(33 * 1024 * 1024) }), 'utf8'),
  );
  assert.throws(
    () => decodeSyncPushBody(toArrayBuffer(zipBomb), 'deflate'),
    (err) => err instanceof Error && err.statusCode === 413,
  );

  // 2. HTTP end-to-end against `startObeliskServer` (`POST /v1/sync/push`).
  const dataDir = makeTempDir('obelisk-464-push-400-');
  const srv = await startObeliskServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  try {
    const machine = {
      machine_id: 'm_46446446446446446446446446446446',
      machine_secret: 'machine_464_high_entropy_secret_value_0123456789abcdef',
      machine_name: 'Push-400-Peer',
    };
    const regRes = await fetch(`${srv.baseUrl}/v1/machines/register`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${srv.issuedToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(machine),
    });
    assert.equal(regRes.status, 200);

    const machineHeaders = {
      authorization: `Bearer ${srv.issuedToken}`,
      'x-obelisk-machine-id': machine.machine_id,
      'x-obelisk-machine-secret': machine.machine_secret,
      'content-type': 'application/json',
    };

    const badJsonRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-encoding': 'identity' },
      body: '{corrupt json',
    });
    assert.equal(badJsonRes.status, 400, `Expected 400 for malformed JSON, got ${badJsonRes.status}`);

    const badDeflateRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-encoding': 'deflate' },
      body: Buffer.from('not-valid-deflate-stream', 'utf8'),
    });
    assert.equal(
      badDeflateRes.status,
      400,
      `Expected 400 for corrupt deflate payload, got ${badDeflateRes.status}`,
    );

    if (typeof zlib.zstdDecompressSync === 'function') {
      const badZstdRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
        method: 'POST',
        headers: { ...machineHeaders, 'content-encoding': 'zstd' },
        body: Buffer.from('not-valid-zstd-stream', 'utf8'),
      });
      assert.equal(
        badZstdRes.status,
        400,
        `Expected 400 for corrupt zstd payload, got ${badZstdRes.status}`,
      );
    }

    const zipBombRes = await fetch(`${srv.baseUrl}/v1/sync/push`, {
      method: 'POST',
      headers: { ...machineHeaders, 'content-encoding': 'deflate' },
      body: zipBomb,
    });
    assert.equal(
      zipBombRes.status,
      413,
      `Expected 413 for >32 MiB zip-bomb payload, got ${zipBombRes.status}`,
    );
  } finally {
    await srv.close();
  }
});

test('Issue #464: decodeSyncPushBody classifies only known client format/corruption errors as 400 and preserves 500 for Z_MEM_ERROR / ZSTD_error_memory_allocation / internal errors', async (t) => {
  let inflateErrorToThrow = null;
  let zstdErrorToThrow = null;

  t.mock.module('node:zlib', {
    namedExports: {
      inflateSync: (input, options) => {
        if (inflateErrorToThrow) throw inflateErrorToThrow;
        return zlib.inflateSync(input, options);
      },
      zstdDecompressSync: (input, options) => {
        if (zstdErrorToThrow) throw zstdErrorToThrow;
        return zlib.zstdDecompressSync(input, options);
      },
    },
  });

  const { decodeSyncPushBody: mockedDecode } = await import(
    `../packages/core/src/sync-protocol.ts?issue464-err-class=${Date.now()}`
  );

  const sampleAb = () => {
    const buf = Buffer.from('payload', 'utf8');
    const ab = new ArrayBuffer(buf.byteLength);
    new Uint8Array(ab).set(buf);
    return ab;
  };

  // 1. Server-side memory / decoder-state / internal errors MUST NOT be downgraded to 400 (no statusCode -> HTTP 500).
  for (const code of ['Z_MEM_ERROR', 'ERR_OUT_OF_MEMORY', 'Z_STREAM_ERROR']) {
    inflateErrorToThrow = Object.assign(new Error(`server deflate error (${code})`), { code });
    assert.throws(
      () => mockedDecode(sampleAb(), 'deflate'),
      (err) => err instanceof Error && err.code === code && err.statusCode === undefined,
      `Expected ${code} to remain unmapped (HTTP 500)`,
    );
  }

  inflateErrorToThrow = new Error('unexpected internal zlib failure');
  assert.throws(
    () => mockedDecode(sampleAb(), 'deflate'),
    (err) => err instanceof Error && err.statusCode === undefined,
  );
  inflateErrorToThrow = null;

  for (const code of [
    'ZSTD_error_memory_allocation',
    'ZSTD_error_parameter_unsupported',
    'ZSTD_error_dstSize_tooSmall',
  ]) {
    zstdErrorToThrow = Object.assign(new Error(`server zstd error (${code})`), { code });
    assert.throws(
      () => mockedDecode(sampleAb(), 'zstd'),
      (err) => err instanceof Error && err.code === code && err.statusCode === undefined,
      `Expected ${code} to remain unmapped (HTTP 500)`,
    );
  }

  zstdErrorToThrow = new Error('unexpected internal zstd failure');
  assert.throws(
    () => mockedDecode(sampleAb(), 'zstd'),
    (err) => err instanceof Error && err.statusCode === undefined,
  );
  zstdErrorToThrow = null;

  // 2. Oversized decompressed outputs stay 413 for both deflate and zstd.
  inflateErrorToThrow = Object.assign(new RangeError('Cannot create a Buffer larger than limit'), {
    code: 'ERR_BUFFER_TOO_LARGE',
  });
  assert.throws(
    () => mockedDecode(sampleAb(), 'deflate'),
    (err) => err instanceof Error && err.statusCode === 413,
  );
  inflateErrorToThrow = null;

  zstdErrorToThrow = Object.assign(new RangeError('Cannot create a Buffer larger than limit'), {
    code: 'ERR_BUFFER_TOO_LARGE',
  });
  assert.throws(
    () => mockedDecode(sampleAb(), 'zstd'),
    (err) => err instanceof Error && err.statusCode === 413,
  );
  zstdErrorToThrow = null;

  // 3. Strictly client payload format/corruption error codes map to 400.
  for (const code of ['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT']) {
    inflateErrorToThrow = Object.assign(new Error(`bad deflate (${code})`), { code });
    assert.throws(
      () => mockedDecode(sampleAb(), 'deflate'),
      (err) => err instanceof Error && err.statusCode === 400,
      `Expected ${code} to map to statusCode 400`,
    );
  }
  inflateErrorToThrow = null;

  for (const code of [
    'ZSTD_error_prefix_unknown',
    'ZSTD_error_version_unsupported',
    'ZSTD_error_corruption_detected',
    'ZSTD_error_checksum_wrong',
    'ZSTD_error_literals_headerWrong',
    'ZSTD_error_srcSize_wrong',
    'ZSTD_error_frameParameter_unsupported',
    'ZSTD_error_frameParameter_windowTooLarge',
    'ZSTD_error_dictionary_corrupted',
    'ZSTD_error_dictionary_wrong',
  ]) {
    zstdErrorToThrow = Object.assign(new Error(`bad zstd (${code})`), { code });
    assert.throws(
      () => mockedDecode(sampleAb(), 'zstd'),
      (err) => err instanceof Error && err.statusCode === 400,
      `Expected ${code} to map to statusCode 400`,
    );
  }
  zstdErrorToThrow = null;

  // 4. Malformed JSON maps to 400 (SyntaxError) and unsupported encoding stays 415.
  assert.throws(
    () => mockedDecode(sampleAb(), 'identity'),
    (err) => err instanceof SyntaxError && err.statusCode === 400,
  );
  assert.throws(
    () => mockedDecode(sampleAb(), /** @type {any} */ ('br')),
    (err) => err instanceof Error && err.statusCode === 415,
  );
});
