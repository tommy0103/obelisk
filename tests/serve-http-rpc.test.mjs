// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadOrCreateMachineIdentity } from '../packages/core/src/machine-identity.ts';
import { parseQueryConcurrency } from '../packages/core/src/query-pool.ts';
import { registerRemoteMachine } from '../packages/core/src/remote-client.ts';
import {
  ObeliskServerAlreadyRunningError,
  startObeliskServer,
} from '../packages/core/src/serve-http.ts';
import { encodeSyncPushBody } from '../packages/core/src/sync-protocol.ts';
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
  } finally {
    await srv.close();
  }
});

function makeAgentTurn(asstId, asstText, at) {
  const draft = {
    items: [
      { type: 'assistant', id: asstId, at, content: asstText },
    ],
  };
  return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
}

test('POST /v1/rpc/trace-import preserves origin.parent, rejects malformed payloads with 400, enforces cross-tenant isolation, and round-trips literal tool IDs (#463)', async () => {
  const dataDir = makeTempDir('obelisk-463-rpc-');
  const srv = await startObeliskServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const makeToolTurn = (userId, asstId, tcId, at) => {
    const draft = {
      items: [
        { type: 'user', id: userId, at, content: 'delegate' },
        {
          type: 'assistant',
          id: asstId,
          parent: userId,
          at,
          content: [{ type: 'tool_call', id: tcId, name: 'task', input: {} }],
        },
      ],
    };
    return { id: computeUsfTurnId(draft, 'local'), items: draft.items };
  };

  const registerFull = async (name) => {
    const reg = await registerRemoteMachine({
      target: {
        source: 'file',
        url: srv.baseUrl,
        authMode: 'private',
        token: srv.issuedToken,
        autostart: false,
      },
      dataDir: makeTempDir(`obelisk-463-reg-${name}-`),
      machineName: name,
    });
    return {
      machineId: reg.identity.machine_id,
      headers: {
        authorization: `Bearer ${srv.issuedToken}`,
        'x-obelisk-machine-id': reg.identity.machine_id,
        'x-obelisk-machine-secret': reg.identity.machine_secret,
        'content-type': 'application/json',
      },
    };
  };

  const postImport = (headers, body) =>
    fetch(`${srv.baseUrl}/v1/rpc/trace-import`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

  try {
    const serverIdentity = loadOrCreateMachineIdentity({ dataDir });
    const localHeaders = {
      authorization: `Bearer ${srv.issuedToken}`,
      'x-obelisk-machine-id': serverIdentity.machine_id,
      'x-obelisk-machine-secret': serverIdentity.machine_secret,
      'content-type': 'application/json',
    };
    const peerA = await registerFull('Peer-A');
    const peerB = await registerFull('Peer-B');

    // 1. Reject malformed origin.parent with HTTP 400 (envelopes & text paths)
    for (const badParent of [
      'bad',
      { session_id: '' },
      { session_id: '   ' },
      { session_id: 'p'.repeat(513) },
      { session_id: 'p\x07bad' },
      { session_id: 'p', tool_call_id: '   ' },
      { session_id: 'p\u0085c1' },
      { session_id: `${peerA.machineId}@${peerA.machineId}@x` },
      { session_id: 'p', extra: true },
    ]) {
      const rEnv = await postImport(peerA.headers, {
        envelopes: [{
          origin: { machine_id: peerA.machineId, parent: badParent },
          session: {
            usf: 1,
            id: 'bad-env',
            harness: { name: 'opencode' },
            started_by: 'agent',
            turns: [makeAgentTurn('ba', 'y', '2026-12-27T01:00:00.000Z')],
          },
        }],
      });
      assert.equal(rEnv.status, 400, `Expected 400 for ${JSON.stringify(badParent)}`);
    }

    const rTextBad = await postImport(peerA.headers, {
      format: 'usf',
      text: JSON.stringify({
        origin: { machine_id: peerA.machineId, parent: { session_id: '' } },
        session: {
          usf: 1,
          id: 'bad-txt',
          harness: { name: 'opencode' },
          started_by: 'agent',
          turns: [makeAgentTurn('ta', 'y', '2026-12-27T01:00:00.000Z')],
        },
      }),
    });
    assert.equal(rTextBad.status, 400);

    // 2. Parent-first and child-first preserve origin.parent via envelopes and text
    const p1Turn = makeToolTurn('p1-u', 'p1-a', 'p1:task@1', '2026-12-27T02:00:00.000Z');
    const c1Turn = makeAgentTurn('c1-a', 'ok', '2026-12-27T02:01:00.000Z');
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId },
        session: { usf: 1, id: 'rpc_pf', harness: { name: 'opencode' }, turns: [p1Turn] },
      }],
    })).status, 200);
    assert.equal((await postImport(peerA.headers, {
      format: 'usf',
      text: JSON.stringify({
        origin: { machine_id: peerA.machineId, parent: { session_id: 'rpc_pf', tool_call_id: 'p1:task@1' } },
        session: { usf: 1, id: 'rpc_cs', harness: { name: 'opencode' }, started_by: 'agent', turns: [c1Turn] },
      }),
    })).status, 200);

    const p2Turn = makeToolTurn('p2-u', 'p2-a', 'tc_cf', '2026-12-27T03:00:00.000Z');
    const c2Turn = makeAgentTurn('c2-a', 'ok', '2026-12-27T03:01:00.000Z');
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId, parent: { session_id: 'rpc_pl', tool_call_id: 'tc_cf' } },
        session: { usf: 1, id: 'rpc_ce', harness: { name: 'opencode' }, started_by: 'agent', turns: [c2Turn] },
      }],
    })).status, 200);
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId },
        session: { usf: 1, id: 'rpc_pl', harness: { name: 'opencode' }, turns: [p2Turn] },
      }],
    })).status, 200);

    // 3. Cross-tenant isolation: Peer-A, Peer-B, and server-local cannot link via shared "imported"
    const sharedP = makeToolTurn('sp-u', 'sp-a', 'sp-tc', '2026-12-27T04:00:00.000Z');
    const sharedC = makeAgentTurn('sc-a', 'ok', '2026-12-27T04:01:00.000Z');
    assert.equal((await postImport(localHeaders, {
      envelopes: [{
        origin: { machine_id: 'imported' },
        session: { usf: 1, id: 'shared_p', harness: { name: 'opencode' }, turns: [sharedP] },
      }],
    })).status, 200);
    const peerBChildRes = await postImport(peerB.headers, {
      envelopes: [{
        origin: { machine_id: 'imported', parent: { session_id: 'shared_p', tool_call_id: 'sp-tc' } },
        session: { usf: 1, id: 'shared_c_b', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    });
    assert.equal(peerBChildRes.status, 200);
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: 'imported' },
        session: { usf: 1, id: 'shared_p_ab', harness: { name: 'opencode' }, turns: [sharedP] },
      }],
    })).status, 200);
    assert.equal((await postImport(peerB.headers, {
      envelopes: [{
        origin: { machine_id: 'imported', parent: { session_id: 'shared_p_ab', tool_call_id: 'sp-tc' } },
        session: { usf: 1, id: 'shared_c_ab', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    })).status, 200);

    const db = new DatabaseSync(join(dataDir, 'obelisk.sqlite'));
    try {
      assert.deepEqual(
        { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get('rpc_cs') },
        { session_id: 'rpc_pf', parent_tool_use_id: 'p1:task@1' },
      );
      assert.deepEqual(
        { ...db.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get('rpc_ce') },
        { session_id: 'rpc_pl', parent_tool_use_id: 'tc_cf' },
      );
      // Peer-B must be bound to peerB.machineId and NOT linked to server-local 'shared_p' or Peer-A 'shared_p_ab'
      assert.equal(
        db.prepare('SELECT machine_id FROM sessions WHERE id = ?').get('shared_c_b')?.machine_id,
        peerB.machineId,
      );
      assert.equal(
        db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get('shared_c_b')?.session_id,
        `${peerB.machineId}@shared_p`,
      );
      assert.equal(
        db.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get('shared_c_ab')?.session_id,
        `${peerB.machineId}@shared_p_ab`,
      );
    } finally {
      db.close();
    }

    // 4. trace-export round-trips literal ':' and '@' tool_call_id
    const expRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST',
      headers: peerA.headers,
      body: JSON.stringify({ filter: { sessionIds: ['rpc_cs'] } }),
    });
    assert.equal(expRes.status, 200);
    const exported = JSON.parse((await expRes.text()).trim());
    assert.deepEqual(exported.origin?.parent, { session_id: 'rpc_pf', tool_call_id: 'p1:task@1' });

    // 5. Review #1 & #2 over HTTP: archived imported parent refused; collided & uncollided children match unscoped-p
    assert.equal((await postImport(localHeaders, {
      envelopes: [{
        origin: { machine_id: 'imported' },
        session: { usf: 1, id: `${peerA.machineId}@arch_p_http`, harness: { name: 'opencode' }, turns: [sharedP] },
      }],
    })).status, 200);
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId, parent: { session_id: 'arch_p_http', tool_call_id: 'sp-tc' } },
        session: { usf: 1, id: 'arch_c_http', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    })).status, 200);

    const unscopedTurn = makeToolTurn('up-u', 'up-a', 'unscoped_tc', '2026-12-27T05:00:00.000Z');
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId },
        session: { usf: 1, id: 'unscoped_p', harness: { name: 'opencode' }, turns: [unscopedTurn] },
      }],
    })).status, 200);
    assert.equal((await postImport(localHeaders, {
      envelopes: [{
        origin: { machine_id: 'imported' },
        session: { usf: 1, id: 'coll_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    })).status, 200);
    assert.equal((await postImport(peerA.headers, {
      envelopes: [
        {
          origin: { machine_id: peerA.machineId, parent: { session_id: 'unscoped_p', tool_call_id: 'unscoped_tc' } },
          session: { usf: 1, id: 'ok_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
        },
        {
          origin: { machine_id: peerA.machineId, parent: { session_id: 'unscoped_p', tool_call_id: 'unscoped_tc' } },
          session: { usf: 1, id: 'coll_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
        },
      ],
    })).status, 200);

    // 6. Review #6: partial parent without tool projection yet retains raw literal tool_call_id on export
    const partialTurn = makeTurn('pp-u', 'hello', 'pp-a', 'world', '2026-12-27T06:00:00.000Z');
    const rawLitTc = `${peerA.machineId}@tool:raw`;
    assert.equal((await postImport(peerA.headers, {
      envelopes: [
        {
          origin: { machine_id: peerA.machineId },
          session: { usf: 1, id: 'partial_p', harness: { name: 'opencode' }, turns: [partialTurn] },
        },
        {
          origin: { machine_id: peerA.machineId, parent: { session_id: 'partial_p', tool_call_id: rawLitTc } },
          session: { usf: 1, id: 'partial_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
        },
      ],
    })).status, 200);

    const db2 = new DatabaseSync(join(dataDir, 'obelisk.sqlite'));
    try {
      assert.equal(db2.prepare('SELECT * FROM subagents WHERE agent_id = ?').get('arch_c_http'), undefined);
      assert.deepEqual(
        { ...db2.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get('ok_c') },
        { session_id: 'unscoped_p', parent_tool_use_id: 'unscoped_tc' },
      );
      assert.deepEqual(
        { ...db2.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(`${peerA.machineId}@coll_c`) },
        { session_id: 'unscoped_p', parent_tool_use_id: 'unscoped_tc' },
      );
    } finally {
      db2.close();
    }

    const partialExpRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST',
      headers: peerA.headers,
      body: JSON.stringify({ filter: { sessionIds: ['partial_c'] } }),
    });
    assert.equal(partialExpRes.status, 200);
    const partialExp = JSON.parse((await partialExpRes.text()).trim());
    assert.deepEqual(partialExp.origin?.parent, { session_id: 'partial_p', tool_call_id: rawLitTc });

    // 7. Review #4: internal parser Error returns HTTP 500 while bad format/JSON returns HTTP 400
    assert.equal((await postImport(peerA.headers, { format: 'nope', text: '{}' })).status, 400);
    assert.equal((await postImport(peerA.headers, { format: 'usf', text: '{bad json' })).status, 400);
    const origTest = RegExp.prototype.test;
    RegExp.prototype.test = function patchedTest(str) {
      if (str === '__internal_parser_boom__') throw new Error('simulated internal parser error');
      return origTest.call(this, str);
    };
    try {
      const r500 = await postImport(peerA.headers, {
        format: 'usf',
        text: JSON.stringify({
          origin: { machine_id: peerA.machineId, parent: { session_id: '__internal_parser_boom__' } },
          session: { usf: 1, id: 'boom_c', harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
        }),
      });
      assert.equal(r500.status, 500);
    } finally {
      RegExp.prototype.test = origTest;
    }

    // 8. Review R3 #2: non-SyntaxError from JSON.parse returns HTTP 500 across auto, usf, atif, sts
    const origJsonParse = JSON.parse;
    JSON.parse = function patchedJsonParse(text, reviver) {
      if (
        typeof text === 'string'
        && text.startsWith('{"session"')
        && text.includes('__json_parse_boom__')
      ) {
        throw new Error('simulated JSON.parse internal failure');
      }
      return origJsonParse.call(this, text, reviver);
    };
    try {
      for (const fmt of [undefined, 'usf', 'atif', 'sts']) {
        const r = await postImport(peerA.headers, {
          ...(fmt ? { format: fmt } : {}),
          text: '{"session":{"usf":1,"id":"__json_parse_boom__"}}',
        });
        assert.equal(r.status, 500, `Expected 500 for non-SyntaxError in JSON.parse (format=${fmt ?? 'auto'})`);
      }
    } finally {
      JSON.parse = origJsonParse;
    }

    // 9. Review R3 #1: child-first pending key occupied by mismatched imported or wrong-source parent stays detached, then heals
    for (const [label, parentHeaders, parentHarness] of [
      ['imported', localHeaders, 'opencode'],
      ['wrong_source', peerA.headers, 'codex'],
    ]) {
      const pRaw = `late_arch_${label}`;
      const cRaw = `late_child_${label}`;
      assert.equal((await postImport(peerA.headers, {
        envelopes: [{
          origin: { machine_id: peerA.machineId, parent: { session_id: pRaw, tool_call_id: `tc_${label}` } },
          session: { usf: 1, id: cRaw, harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
        }],
      })).status, 200);
      assert.equal((await postImport(parentHeaders, {
        envelopes: [{
          origin: { machine_id: label === 'imported' ? 'imported' : peerA.machineId },
          session: { usf: 1, id: `${peerA.machineId}@${pRaw}`, harness: { name: parentHarness }, turns: [sharedP] },
        }],
      })).status, 200);

      const pendingExpRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
        method: 'POST',
        headers: peerA.headers,
        body: JSON.stringify({ filter: { sessionIds: [cRaw] } }),
      });
      assert.equal(pendingExpRes.status, 200);
      const pendingExp = JSON.parse((await pendingExpRes.text()).trim());
      assert.deepEqual(pendingExp.origin?.parent, { session_id: pRaw, tool_call_id: `tc_${label}` });

      const dbMid = new DatabaseSync(join(dataDir, 'obelisk.sqlite'));
      try {
        assert.notEqual(
          dbMid.prepare('SELECT session_id FROM subagents WHERE agent_id = ?').get(cRaw)?.session_id,
          `${peerA.machineId}@${pRaw}`,
          `${label}: pending child must detach from mismatched occupied parent`,
        );
      } finally {
        dbMid.close();
      }

      const trueParentTurn = makeToolTurn(`tp-u-${label}`, `tp-a-${label}`, `tc_${label}`, '2026-12-27T07:00:00.000Z');
      assert.equal((await postImport(peerA.headers, {
        envelopes: [{
          origin: { machine_id: peerA.machineId },
          session: { usf: 1, id: pRaw, harness: { name: 'opencode' }, turns: [trueParentTurn] },
        }],
      })).status, 200);

      const dbAfter = new DatabaseSync(join(dataDir, 'obelisk.sqlite'));
      try {
        assert.deepEqual(
          { ...dbAfter.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(cRaw) },
          { session_id: pRaw, parent_tool_use_id: `tc_${label}` },
        );
      } finally {
        dbAfter.close();
      }

      const healedExpRes = await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
        method: 'POST',
        headers: peerA.headers,
        body: JSON.stringify({ filter: { sessionIds: [cRaw] } }),
      });
      assert.equal(healedExpRes.status, 200);
      const healedExp = JSON.parse((await healedExpRes.text()).trim());
      assert.deepEqual(healedExp.origin?.parent, { session_id: pRaw, tool_call_id: `tc_${label}` });
    }

    // 10. Review R4 #1: later local archive occupying A:pending:opencode:<raw> must NOT claim detached pending child
    const r4p1 = 'late:archive:occupied-later';
    const r4c1 = 'r4_child_occupied_later';
    const r4tc1 = 'r4_tc_1';
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{
        origin: { machine_id: peerA.machineId, parent: { session_id: r4p1, tool_call_id: r4tc1 } },
        session: { usf: 1, id: r4c1, harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    })).status, 200);
    assert.equal((await postImport(localHeaders, {
      envelopes: [
        { origin: { machine_id: 'imported' }, session: { usf: 1, id: `${peerA.machineId}@${r4p1}`, harness: { name: 'opencode' }, turns: [sharedP] } },
        { origin: { machine_id: 'imported' }, session: { usf: 1, id: `${peerA.machineId}:pending:opencode:${r4p1}`, harness: { name: 'opencode' }, turns: [sharedP] } },
      ],
    })).status, 200);
    const r4Mid1 = JSON.parse((await (await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST', headers: peerA.headers, body: JSON.stringify({ filter: { sessionIds: [r4c1] } }),
    })).text()).trim());
    assert.deepEqual(r4Mid1.origin?.parent, { session_id: r4p1, tool_call_id: r4tc1 });
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{ origin: { machine_id: peerA.machineId }, session: { usf: 1, id: r4p1, harness: { name: 'opencode' }, turns: [makeToolTurn('r4-u1', 'r4-a1', r4tc1, '2026-12-27T08:00:00.000Z')] } }],
    })).status, 200);
    const dbR4 = new DatabaseSync(join(dataDir, 'obelisk.sqlite'));
    try {
      assert.deepEqual(
        { ...dbR4.prepare('SELECT session_id, parent_tool_use_id FROM subagents WHERE agent_id = ?').get(r4c1) },
        { session_id: r4p1, parent_tool_use_id: r4tc1 },
      );
    } finally {
      dbR4.close();
    }

    // 11. Review R4 #2: preoccupied A:pending:opencode:<raw> must NOT produce #2 or block healing (unscoped OR scoped)
    const r4p2 = 'late:archive:preoccupied';
    const r4c2 = 'r4_child_preoccupied';
    const r4tc2 = 'r4_tc_2';
    assert.equal((await postImport(localHeaders, {
      envelopes: [{ origin: { machine_id: 'imported' }, session: { usf: 1, id: `${peerA.machineId}:pending:opencode:${r4p2}`, harness: { name: 'opencode' }, turns: [sharedP] } }],
    })).status, 200);
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{ origin: { machine_id: peerA.machineId, parent: { session_id: r4p2, tool_call_id: r4tc2 } }, session: { usf: 1, id: r4c2, harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] } }],
    })).status, 200);
    assert.equal((await postImport(localHeaders, {
      envelopes: [{ origin: { machine_id: 'imported' }, session: { usf: 1, id: `${peerA.machineId}@${r4p2}`, harness: { name: 'opencode' }, turns: [sharedP] } }],
    })).status, 200);
    const r4Mid2 = JSON.parse((await (await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST', headers: peerA.headers, body: JSON.stringify({ filter: { sessionIds: [r4c2] } }),
    })).text()).trim());
    assert.deepEqual(r4Mid2.origin?.parent, { session_id: r4p2, tool_call_id: r4tc2 });
    assert.equal((await postImport(peerA.headers, {
      envelopes: [{ origin: { machine_id: peerA.machineId }, session: { usf: 1, id: r4p2, harness: { name: 'opencode' }, turns: [makeToolTurn('r4-u2', 'r4-a2', r4tc2, '2026-12-27T08:01:00.000Z')] } }],
    })).status, 200);
    const r4Heal2 = JSON.parse((await (await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST', headers: peerA.headers, body: JSON.stringify({ filter: { sessionIds: [r4c2] } }),
    })).text()).trim());
    assert.deepEqual(r4Heal2.origin?.parent, { session_id: r4p2, tool_call_id: r4tc2 });

    // 12. Review R4 #3: server-local literal parent ID imported:pending:opencode:actual:raw-parent exports verbatim
    const litPendingParent = 'imported:pending:opencode:actual:raw-parent';
    const litPendingChild = 'r4_lit_pending_child';
    assert.equal((await postImport(localHeaders, {
      envelopes: [{
        origin: { machine_id: 'imported', parent: { session_id: litPendingParent, tool_call_id: 'r4_lit_tc' } },
        session: { usf: 1, id: litPendingChild, harness: { name: 'opencode' }, started_by: 'agent', turns: [sharedC] },
      }],
    })).status, 200);
    const r4LitExp = JSON.parse((await (await fetch(`${srv.baseUrl}/v1/rpc/trace-export`, {
      method: 'POST', headers: localHeaders, body: JSON.stringify({ filter: { sessionIds: [litPendingChild] } }),
    })).text()).trim());
    assert.deepEqual(r4LitExp.origin?.parent, { session_id: litPendingParent, tool_call_id: 'r4_lit_tc' });
  } finally {
    await srv.close();
  }
});
