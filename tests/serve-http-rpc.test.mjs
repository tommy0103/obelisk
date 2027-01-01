// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';

import { parseQueryConcurrency } from '../packages/core/src/query-pool.ts';
import {
  registerRemoteMachine,
  remoteTraceImport,
} from '../packages/core/src/remote-client.ts';
import {
  ObeliskServerAlreadyRunningError,
  startObeliskServer,
} from '../packages/core/src/serve-http.ts';
import {
  decodeSyncPushBody,
  encodeSyncPushBody,
  MAX_TRACE_IMPORT_BODY_BYTES,
} from '../packages/core/src/sync-protocol.ts';
import { encodeUsfTurnPayload, preferredUsfCodec } from '../packages/core/src/usf-codec.ts';
import { computeUsfTurnId } from '../packages/core/src/usf.ts';
import { cliEntry, cliEnv, repoRoot } from './cli-test-helpers.mjs';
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

function runCliAsync(args, { home, env = {}, cwd = repoRoot } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', cliEntry, ...args],
      {
        cwd,
        env: cliEnv({ home, env }),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (status) => {
      resolvePromise({ status, stdout, stderr });
    });
  });
}

function makeUsfEnvelope(sessionId, userText, assistantText, at, origin) {
  const turn = makeTurn(`${sessionId}-u`, userText, `${sessionId}-a`, assistantText, at);
  return {
    ...(origin ? { origin } : {}),
    session: {
      usf: 1,
      id: sessionId,
      harness: { name: 'pi' },
      turns: [turn],
    },
  };
}

async function startTraceImportProxy(targetBaseUrl, { onTraceImport } = {}) {
  const imports = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks);
      const isTraceImport = req.method === 'POST' && req.url === '/v1/rpc/trace-import';
      let record = null;
      if (isTraceImport) {
        const parsed = JSON.parse(rawBody.toString('utf8'));
        record = {
          index: imports.length,
          byteLength: rawBody.byteLength,
          charLength: rawBody.toString('utf8').length,
          sessionIds: Array.isArray(parsed.envelopes)
            ? parsed.envelopes.map((e) => e?.session?.id)
            : [],
          format: parsed.format,
          machineId: parsed.machineId,
          machineName: parsed.machineName,
        };
        imports.push(record);
        if (onTraceImport) {
          const override = await onTraceImport(record, req, res);
          if (override === true) return;
        }
      }

      const fwdHeaders = {};
      for (const name of [
        'authorization',
        'content-type',
        'x-obelisk-machine-id',
        'x-obelisk-machine-secret',
        'x-obelisk-local-admin',
      ]) {
        const val = req.headers[name];
        if (typeof val === 'string') fwdHeaders[name] = val;
      }
      const upstream = await fetch(`${targetBaseUrl}${req.url ?? '/'}`, {
        method: req.method,
        headers: fwdHeaders,
        ...(rawBody.byteLength > 0 && req.method !== 'GET' && req.method !== 'HEAD'
          ? { body: rawBody }
          : {}),
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      res.statusCode = upstream.status;
      const contentType = upstream.headers.get('content-type');
      if (contentType) res.setHeader('content-type', contentType);
      res.end(respBuf);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      } else {
        res.destroy();
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    imports,
    close: async () => {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

async function querySessionsMeta(baseUrl, token, machine) {
  const res = await fetch(`${baseUrl}/v1/rpc/query`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-obelisk-machine-id': machine.machine_id,
      'x-obelisk-machine-secret': machine.machine_secret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      script: 'return sessions().map(s => ({ id: s.id, machine_id: s.machine_id, machine_name: s.machine_name })).sort((a, b) => a.id.localeCompare(b.id));',
    }),
  });
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

test('Issue #513: remoteTraceImport auto-batches multibyte UTF-8 USF JSONL by exact byte budget, preserves metadata and order, and isolates single envelopes between maxBatchBytes and maxBodyBytes', async () => {
  const srvDir = makeTempDir('obelisk-513-srv-');
  const cliDir = makeTempDir('obelisk-513-cli-');
  const localHome = makeTempDir('obelisk-513-local-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const proxy = await startTraceImportProxy(srv.baseUrl);
  try {
    const target = {
      source: 'env',
      url: proxy.baseUrl,
      authMode: 'token',
      token: srv.issuedToken,
      autostart: false,
    };
    const { identity: machine } = await registerRemoteMachine({
      target: { ...target, url: srv.baseUrl },
      dataDir: cliDir,
    });

    // 4 sessions x ~4 KiB UTF-8 (~1.6K UTF-16 chars each): total UTF-16 length < 10 KiB,
    // while total UTF-8 byte length > 16 KiB, forcing splits only when measuring UTF-8 bytes.
    const multibyteUnit = '中文🚀'; // 4 UTF-16 code units, 10 UTF-8 bytes
    const envelopes = [0, 1, 2, 3].map((idx) =>
      makeUsfEnvelope(
        `mb-ses-${idx}`,
        `prompt-${idx}`,
        multibyteUnit.repeat(400),
        `2026-12-26T00:0${idx}:00.000Z`,
      ),
    );
    const archivePath = join(cliDir, 'multibyte.usf.jsonl');
    writeFileSync(archivePath, `${envelopes.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const localFirst = await runCliAsync(
      ['trace', 'import', archivePath, '--from', 'usf', '--machine-id', 'archive-batch-test', '--machine-name', 'Batch-Archive-Host'],
      { home: localHome },
    );
    assert.equal(localFirst.status, 0, localFirst.stderr || localFirst.stdout);
    const localFirstJson = JSON.parse(localFirst.stdout);

    const maxBatchBytes = 10 * 1024;
    const maxBodyBytes = 32 * 1024;
    const remoteFirst = await remoteTraceImport({
      target,
      dataDir: cliDir,
      input: { kind: 'path', path: archivePath },
      format: 'usf',
      machineId: 'archive-batch-test',
      machineName: 'Batch-Archive-Host',
      maxBatchBytes,
      maxBodyBytes,
    });

    assert.ok(proxy.imports.length > 1, `expected > 1 batch POSTs, got ${proxy.imports.length}`);
    const totalCharLen = proxy.imports.reduce((sum, r) => sum + r.charLength, 0);
    const totalByteLen = proxy.imports.reduce((sum, r) => sum + r.byteLength, 0);
    assert.ok(totalCharLen < maxBatchBytes, `expected UTF-16 char total (${totalCharLen}) < ${maxBatchBytes}`);
    assert.ok(totalByteLen > maxBatchBytes, `expected UTF-8 byte total (${totalByteLen}) > ${maxBatchBytes}`);
    for (const rec of proxy.imports) {
      assert.ok(rec.byteLength <= maxBatchBytes, `batch ${rec.index} (${rec.byteLength} bytes) exceeded ${maxBatchBytes}`);
      assert.equal(rec.machineId, 'archive-batch-test');
      assert.equal(rec.machineName, 'Batch-Archive-Host');
    }

    assert.deepEqual(remoteFirst.importedSessions, localFirstJson.importedSessions);
    assert.equal(remoteFirst.turnsWritten, localFirstJson.turnsWritten);
    assert.equal(remoteFirst.turnsReused, localFirstJson.turnsReused);
    assert.equal(remoteFirst.format, localFirstJson.format);

    // Second import verifies turnsReused aggregation matches local importExternalTraceIntoDb.
    const localSecond = await runCliAsync(
      ['trace', 'import', archivePath, '--from', 'usf', '--machine-id', 'archive-batch-test', '--machine-name', 'Batch-Archive-Host'],
      { home: localHome },
    );
    assert.equal(localSecond.status, 0, localSecond.stderr || localSecond.stdout);
    const localSecondJson = JSON.parse(localSecond.stdout);
    assert.ok(localSecondJson.turnsReused > 0);

    const remoteSecond = await remoteTraceImport({
      target,
      dataDir: cliDir,
      input: { kind: 'path', path: archivePath },
      format: 'usf',
      machineId: 'archive-batch-test',
      machineName: 'Batch-Archive-Host',
      maxBatchBytes,
      maxBodyBytes,
    });
    assert.deepEqual(remoteSecond.importedSessions, localSecondJson.importedSessions);
    assert.equal(remoteSecond.turnsWritten, localSecondJson.turnsWritten);
    assert.equal(remoteSecond.turnsReused, localSecondJson.turnsReused);

    // Every batch's sessions preserve machineId and machineName in SQLite.
    const stored = await querySessionsMeta(srv.baseUrl, srv.issuedToken, machine);
    assert.deepEqual(
      stored,
      [0, 1, 2, 3].map((idx) => ({
        id: `mb-ses-${idx}`,
        machine_id: 'archive-batch-test',
        machine_name: 'Batch-Archive-Host',
      })),
    );

    // Single envelope strictly between maxBatchBytes and maxBodyBytes succeeds in its own batch.
    proxy.imports.length = 0;
    const mixedEnvelopes = [
      makeUsfEnvelope('mix-small-0', 'u0', 'small-0', '2026-12-26T01:00:00.000Z'),
      makeUsfEnvelope('mix-mid-1', 'u1', multibyteUnit.repeat(1800), '2026-12-26T01:01:00.000Z'),
      makeUsfEnvelope('mix-small-2', 'u2', 'small-2', '2026-12-26T01:02:00.000Z'),
    ];
    const mixedPath = join(cliDir, 'mixed.usf.jsonl');
    writeFileSync(mixedPath, `${mixedEnvelopes.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    const mixedRes = await remoteTraceImport({
      target,
      dataDir: cliDir,
      input: { kind: 'path', path: mixedPath },
      format: 'usf',
      maxBatchBytes,
      maxBodyBytes,
    });
    assert.deepEqual(mixedRes.importedSessions, ['mix-small-0', 'mix-mid-1', 'mix-small-2']);
    assert.equal(proxy.imports.length, 3);
    assert.deepEqual(proxy.imports[0].sessionIds, ['mix-small-0']);
    assert.deepEqual(proxy.imports[1].sessionIds, ['mix-mid-1']);
    assert.ok(proxy.imports[1].byteLength > maxBatchBytes);
    assert.ok(proxy.imports[1].byteLength <= maxBodyBytes);
    assert.deepEqual(proxy.imports[2].sessionIds, ['mix-small-2']);
  } finally {
    await proxy.close();
    await srv.close();
  }
});

test('Issue #513: remoteTraceImport fails fast client-side before any HTTP POST when an envelope exceeds maxBodyBytes', async () => {
  const srvDir = makeTempDir('obelisk-513-over-srv-');
  const cliDir = makeTempDir('obelisk-513-over-cli-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const proxy = await startTraceImportProxy(srv.baseUrl);
  try {
    const target = {
      source: 'env',
      url: proxy.baseUrl,
      authMode: 'token',
      token: srv.issuedToken,
      autostart: false,
    };
    const { identity: machine } = await registerRemoteMachine({
      target: { ...target, url: srv.baseUrl },
      dataDir: cliDir,
    });

    const small = (id) => makeUsfEnvelope(id, 'u', 'ok', '2026-12-26T02:00:00.000Z');
    const oversizedNonMibEnv = makeUsfEnvelope(
      'oversized-ses-2',
      'u2',
      '中文🚀'.repeat(900),
      '2026-12-26T02:02:00.000Z',
    );
    const nonMibLimit = 8 * 1024;
    const expectedNonMibBytes = Buffer.byteLength(
      JSON.stringify({ envelopes: [oversizedNonMibEnv], format: 'usf' }),
      'utf8',
    );
    assert.ok(expectedNonMibBytes > nonMibLimit);

    const archivePath = join(cliDir, 'oversized-non-mib.usf.jsonl');
    writeFileSync(
      archivePath,
      `${[small('ok-ses-0'), small('ok-ses-1'), oversizedNonMibEnv].map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );

    await assert.rejects(
      () =>
        remoteTraceImport({
          target,
          dataDir: cliDir,
          input: { kind: 'path', path: archivePath },
          format: 'usf',
          maxBatchBytes: 4 * 1024,
          maxBodyBytes: nonMibLimit,
        }),
      (err) => {
        assert.match(err.message, /index 2/i);
        assert.match(err.message, /oversized-ses-2/);
        assert.ok(err.message.includes(`${expectedNonMibBytes} bytes`), `missing exact byte size in: ${err.message}`);
        assert.ok(err.message.includes(`${nonMibLimit} bytes`), `missing limit in: ${err.message}`);
        assert.doesNotMatch(err.message, /MiB/);
        return true;
      },
    );

    assert.equal(proxy.imports.length, 0, 'oversized preflight failure must send 0 HTTP POSTs');
    const stored = await querySessionsMeta(srv.baseUrl, srv.issuedToken, machine);
    assert.equal(stored.length, 0, 'oversized preflight failure must import 0 sessions');

    // Exact MiB multiple limit includes "(1 MiB)".
    const mibLimit = 1024 * 1024;
    const oversizedMibEnv = makeUsfEnvelope(
      'oversized-mib-2',
      'u2',
      'x'.repeat(mibLimit + 1024),
      '2026-12-26T02:03:00.000Z',
    );
    const mibPath = join(cliDir, 'oversized-mib.usf.jsonl');
    writeFileSync(
      mibPath,
      `${[small('m-0'), small('m-1'), oversizedMibEnv].map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );
    await assert.rejects(
      () =>
        remoteTraceImport({
          target,
          dataDir: cliDir,
          input: { kind: 'path', path: mibPath },
          format: 'usf',
          maxBatchBytes: 512 * 1024,
          maxBodyBytes: mibLimit,
        }),
      (err) => {
        assert.match(err.message, /index 2/i);
        assert.match(err.message, /oversized-mib-2/);
        assert.ok(err.message.includes(`${mibLimit} bytes (1 MiB)`), `missing MiB label in: ${err.message}`);
        return true;
      },
    );
    assert.equal(proxy.imports.length, 0);
  } finally {
    await proxy.close();
    await srv.close();
  }
});

test('Issue #513: mid-import failure on batch 2/3 reports committed batch/session progress while preserving underlying error, cause, and stack', async () => {
  const srvDir = makeTempDir('obelisk-513-mid-srv-');
  const cliDir = makeTempDir('obelisk-513-mid-cli-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  let failBatchIndex = 1;
  const proxy = await startTraceImportProxy(srv.baseUrl, {
    onTraceImport: (rec, _req, res) => {
      if (rec.index === failBatchIndex) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            error: 'injected batch failure',
            stack: 'Error: injected batch failure\n    at recordingProxy',
          }),
        );
        return true;
      }
      return false;
    },
  });
  try {
    const target = {
      source: 'env',
      url: proxy.baseUrl,
      authMode: 'token',
      token: srv.issuedToken,
      autostart: false,
    };
    const { identity: machine } = await registerRemoteMachine({
      target: { ...target, url: srv.baseUrl },
      dataDir: cliDir,
    });

    // 6 sessions (~2.3 KiB each) with maxBatchBytes = 5 KiB -> 3 batches of 2 sessions each.
    const envelopes = [0, 1, 2, 3, 4, 5].map((idx) =>
      makeUsfEnvelope(`mid-ses-${idx}`, `u-${idx}`, 'p'.repeat(2000), `2026-12-26T03:0${idx}:00.000Z`),
    );
    const archivePath = join(cliDir, 'midfail.usf.jsonl');
    writeFileSync(archivePath, `${envelopes.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');

    // Failure on batch 1 (completedBatches === 0) preserves the exact underlying error message.
    failBatchIndex = 0;
    await assert.rejects(
      () =>
        remoteTraceImport({
          target,
          dataDir: cliDir,
          input: { kind: 'path', path: archivePath },
          format: 'usf',
          maxBatchBytes: 5 * 1024,
          maxBodyBytes: 64 * 1024,
        }),
      (err) => {
        assert.equal(err.message, 'injected batch failure');
        assert.match(err.stack ?? '', /at recordingProxy/);
        return true;
      },
    );
    assert.equal((await querySessionsMeta(srv.baseUrl, srv.issuedToken, machine)).length, 0);

    // Failure on batch 2/3 reports batch index + committed batches/sessions and preserves cause/stack.
    proxy.imports.length = 0;
    failBatchIndex = 1;
    await assert.rejects(
      () =>
        remoteTraceImport({
          target,
          dataDir: cliDir,
          input: { kind: 'path', path: archivePath },
          format: 'usf',
          maxBatchBytes: 5 * 1024,
          maxBodyBytes: 64 * 1024,
        }),
      (err) => {
        assert.equal(
          err.message,
          'Remote trace import failed on batch 2/3 after committing 1/3 batches (2/6 sessions): injected batch failure',
        );
        assert.match(err.cause?.message ?? '', /injected batch failure/);
        assert.match(err.stack ?? '', /at recordingProxy/);
        return true;
      },
    );

    const stored = await querySessionsMeta(srv.baseUrl, srv.issuedToken, machine);
    assert.deepEqual(
      stored.map((s) => s.id),
      ['mid-ses-0', 'mid-ses-1'],
    );
  } finally {
    await proxy.close();
    await srv.close();
  }
});

test('Issue #513: built CLI imports >64 MiB multi-session USF JSONL end-to-end against unmodified server under 16 MiB batches', async () => {
  const srvDir = makeTempDir('obelisk-513-e2e-srv-');
  const cliHome = makeTempDir('obelisk-513-e2e-cli-');
  const localHome = makeTempDir('obelisk-513-e2e-local-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });
  const proxy = await startTraceImportProxy(srv.baseUrl);
  try {
    // 22 sessions x ~3.0 MiB UTF-8 (CJK + 4-byte emoji) -> ~66 MiB (>64 MiB) archive on disk.
    const sessionCount = 22;
    const filler = '中文🚀obelisk-batch-'.repeat(130_000); // ~3.0 MiB UTF-8 per session
    const lines = [];
    const expectedIds = [];
    for (let i = 0; i < sessionCount; i++) {
      const id = `bulk-ses-${String(i).padStart(2, '0')}`;
      expectedIds.push(id);
      lines.push(JSON.stringify(makeUsfEnvelope(id, `u-${i}`, `${id}:${filler}`, '2026-12-26T04:00:00.000Z')));
    }
    const archivePath = join(cliHome, 'over-64mib.usf.jsonl');
    writeFileSync(archivePath, `${lines.join('\n')}\n`, 'utf8');
    lines.length = 0;
    const archiveBytes = statSync(archivePath).size;
    assert.ok(
      archiveBytes > MAX_TRACE_IMPORT_BODY_BYTES,
      `expected archive (${archiveBytes} bytes) > ${MAX_TRACE_IMPORT_BODY_BYTES} bytes`,
    );

    const localRes = await runCliAsync(
      ['trace', 'import', archivePath, '--from', 'usf'],
      { home: localHome },
    );
    assert.equal(localRes.status, 0, localRes.stderr || localRes.stdout);
    const localJson = JSON.parse(localRes.stdout);

    // Pre-register the client machine identity (matching `obelisk remote set`) so
    // the server accepts the first ~13 MiB batch without `rejectBeforeBody` tearing
    // down the socket on 403 `machine_not_registered` mid-upload.
    await registerRemoteMachine({
      target: {
        source: 'env',
        url: srv.baseUrl,
        authMode: 'token',
        token: srv.issuedToken,
        autostart: false,
      },
      dataDir: join(cliHome, '.obelisk'),
    });

    const cliRes = await runCliAsync(
      ['trace', 'import', archivePath, '--from', 'usf'],
      {
        home: cliHome,
        env: {
          OBELISK_REMOTE_URL: proxy.baseUrl,
          OBELISK_REMOTE_TOKEN: srv.issuedToken,
        },
      },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
    const remoteJson = JSON.parse(cliRes.stdout);

    assert.ok(proxy.imports.length > 1, `expected > 1 batch POSTs, got ${proxy.imports.length}`);
    for (const rec of proxy.imports) {
      assert.ok(rec.byteLength <= 16 * 1024 * 1024, `batch ${rec.index} (${rec.byteLength} bytes) exceeded 16 MiB`);
      assert.ok(rec.byteLength < MAX_TRACE_IMPORT_BODY_BYTES);
    }

    assert.deepEqual(remoteJson.importedSessions, expectedIds);
    assert.deepEqual(remoteJson.importedSessions, localJson.importedSessions);
    assert.equal(remoteJson.turnsWritten, localJson.turnsWritten);
    assert.equal(remoteJson.turnsReused, localJson.turnsReused);
    assert.equal(remoteJson.format, 'usf');

    // Confirm all 22 sessions are queryable on the server.
    const queryRes = await fetch(`${srv.baseUrl}/v1/rpc/query`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${srv.issuedToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        script: 'return sessions().map(s => s.id).sort();',
      }),
    });
    assert.equal(queryRes.status, 200);
    const queriedIds = (await queryRes.json()).result;
    assert.deepEqual(queriedIds, expectedIds);
  } finally {
    await proxy.close();
    await srv.close();
  }
});
