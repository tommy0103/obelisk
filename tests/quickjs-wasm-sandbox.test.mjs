// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createQuickJsWasmScriptRunner } from '../packages/core/src/quickjs-runner.ts';
import { registerRemoteMachine, remoteAttune, remoteQuery } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { createBuiltinProviderRegistry } from '../packages/core/src/providers/builtins.ts';
import { seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function createIsolatedRegistryForHome(home) {
  return createBuiltinProviderRegistry(
    {
      claude: join(home, '.claude'),
      codex: join(home, '.codex'),
      pi: join(home, '.pi', 'agent', 'sessions'),
      omp: join(home, '.omp', 'agent', 'sessions'),
      deepseek: join(home, '.dsh', 'sessions'),
      dsbot: join(home, '.dsbot', 'sessions'),
      kimi: join(home, '.kimi'),
      antigravity: join(home, '.gemini', 'antigravity'),
      'antigravity-cli': join(home, '.ag-cli'),
      'codexhost-antigravity': join(home, '.codexhost'),
      copilot: join(home, '.copilot'),
      hermes: join(home, '.hermes'),
      opencode: join(home, '.opencode'),
      kiro: join(home, '.kiro'),
      minimax: join(home, '.minimax'),
      devin: join(home, '.devin'),
      zcode: join(home, '.zcode'),
    },
    { homeDir: home, cwd: home },
  );
}

test('QuickJS-NG WASM ScriptRunner enforces per-request 32 MiB linear memory isolation, zero host globals, ES2023+, async/timers, deadlock detection, and JS interrupt deadlines', async () => {
  const runner = createQuickJsWasmScriptRunner();
  assert.equal(runner.kind, 'quickjs-wasm');

  // 1. ES2023+ intrinsics (`toSorted`, `Object.groupBy`), async/await, setTimeout, and zero host leakage.
  const basic = await runner.runScript({
    api: {
      echo: (a, b) => ({ aType: typeof a, aVal: a ?? 'was-nullish', aIsUndef: a === undefined, b }),
    },
    script: `
      await new Promise((resolve) => setTimeout(resolve, 10));
      const sorted = [3, 1, 2].toSorted();
      const grouped = Object.groupBy([{ k: 'a', v: 1 }, { k: 'b', v: 2 }, { k: 'a', v: 3 }], (x) => x.k);
      Object.prototype.pollutedByReq1 = 'leaked';
      const globalRef = Function('return this')();
      return {
        sorted,
        groupedA: grouped.a.map((x) => x.v),
        processType: typeof process,
        requireType: typeof require,
        fetchType: typeof fetch,
        wasmBridgeHidden: typeof __obelisk_host_call,
        globalProcessType: typeof globalRef.process,
        undefPreserved: echo(undefined, 'ok'),
      };
    `,
    stepTimeoutMs: 2_000,
    totalTimeoutMs: 5_000,
  });

  assert.deepEqual(basic, {
    sorted: [1, 2, 3],
    groupedA: [1, 3],
    processType: 'undefined',
    requireType: 'undefined',
    fetchType: 'undefined',
    wasmBridgeHidden: 'undefined',
    globalProcessType: 'undefined',
    undefPreserved: { aType: 'undefined', aVal: 'was-nullish', aIsUndef: true, b: 'ok' },
  });

  // 2. Ephemeral per-request WASM instance: prototype pollution from request 1 MUST NOT persist into request 2!
  const cleanAfterPollution = await runner.runScript({
    api: {},
    script: 'return ({}).pollutedByReq1 === undefined;',
    stepTimeoutMs: 2_000,
    totalTimeoutMs: 5_000,
  });
  assert.equal(cleanAfterPollution, true);

  // 3. Hard 32 MiB WASM linear memory ceiling catches > 32 MiB allocations cleanly without crashing the host process!
  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: 'const big = "x".repeat(40 * 1024 * 1024); return big.length;',
        stepTimeoutMs: 5_000,
        totalTimeoutMs: 5_000,
      }),
    /out of memory|memory limit/i,
  );

  // Subsequent runs on the same runner succeed cleanly after an OOM throw.
  assert.equal(
    await runner.runScript({
      api: {},
      script: 'return 6 * 7;',
      stepTimeoutMs: 2_000,
      totalTimeoutMs: 5_000,
    }),
    42,
  );

  // 4. Single-step JS infinite loop is interrupted by QuickJS `JS_SetInterruptHandler` within stepTimeoutMs!
  const spinStart = performance.now();
  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: 'while (true) {}',
        stepTimeoutMs: 120,
        totalTimeoutMs: 5_000,
      }),
    /interrupted|timed out|stalled/i,
  );
  const spinElapsed = performance.now() - spinStart;
  assert.ok(spinElapsed < 1_500, `Expected fast WASM interrupt (< 1500ms), got ${spinElapsed.toFixed(1)}ms`);

  // 5. Unresolvable deadlocked Promise (`await new Promise(() => {})` with no pending timers) fails immediately!
  const deadlockStart = performance.now();
  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: 'return await new Promise(() => {});',
        stepTimeoutMs: 5_000,
        totalTimeoutMs: 10_000,
      }),
    /unresolved Promise/i,
  );
  assert.ok(performance.now() - deadlockStart < 500);
});

test('obelisk serve /v1/rpc/query and /v1/rpc/attune execute on QuickJS-NG WASM with full prototype-chain option validation, poison-getter safety, error-class fidelity, typo hints, and cross-machine memory writes', async () => {
  const srvDir = makeTempDir('obelisk-qjs-srv-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
  });

  const cliHome = makeTempDir('obelisk-qjs-cli-');
  const cliDataDir = join(cliHome, '.obelisk');
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };

  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'WASM-Client' });
    seedLocalClaudeSession(cliHome, {
      sessionId: 'wasm-ses-1',
      replyText: 'QuickJS WASM needle response',
    });
    await runRemoteSyncOnce({
      target,
      dataDir: cliDataDir,
      homeDir: cliHome,
      providerRegistry: createIsolatedRegistryForHome(cliHome),
    });

    // 1. Verify server is NOT running V8 (`process` / `WebAssembly` / `Buffer` absent inside remote query!)
    //    and supported scope options work across class getters, null-prototype objects, and callables!
    const parity = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `
        const all = sessions();
        const sid = all[0].id;
        const classOpts = new class { get sessionId() { return sid; } };
        const bareOpts = Object.assign(Object.create(null), { sessionId: sid });
        function* gen() {}
        const callableOpts = [function () {}, async function () {}, gen, async function* () {}, gen.bind(null)]
          .map((fn) => Object.assign(fn, { sessionId: sid }));
        const hitsPerVariant = [classOpts, bareOpts, ...callableOpts].map(
          (opts) => search('needle', opts).length,
        );
        return {
          noNodeBuffer: typeof Buffer === 'undefined',
          noNodeProcess: typeof process === 'undefined',
          hitsPerVariant,
          helpHelpers: help().helpers,
          sqlCount: sql('SELECT COUNT(*) AS c FROM sessions')[0].c,
        };
      `,
    });
    assert.equal(parity.noNodeBuffer, true, 'Remote query must run in QuickJS WASM, not Node V8');
    assert.equal(parity.noNodeProcess, true);
    assert.deepEqual(parity.hitsPerVariant, [1, 1, 1, 1, 1, 1, 1]);
    assert.ok(parity.helpHelpers.includes('search'));
    assert.equal(parity.sqlCount, 1);

    // 2. Unsupported option rejection across prototype chain, non-enumerable properties, callables, and poison getters
    //    (getter on unsupported option MUST NOT be invoked before rejection!).
    for (const [helper, option, expr] of [
      ['search', 'sessions', "search('needle', { sessions: ['x'], limit: 10 })"],
      ['search', 'branch', "search('needle', Object.create({ branch: 'main' }))"],
      ['search', 'branch', "search('needle', Object.defineProperty({}, 'branch', { value: 'main' }))"],
      ['search', 'branch', "search('needle', Object.defineProperty(() => {}, 'branch', { value: 'main' }))"],
      ['search', 'branch', "search('needle', Object.setPrototypeOf(() => {}, { branch: 'main' }))"],
      ['search', 'branch', "search('needle', Object.defineProperty(function* () {}, 'branch', { value: 'main' }))"],
      ['thread', 'limit', "thread('x', new class { get limit() { throw new Error('POISON_GETTER_CALLED'); } })"],
    ]) {
      await assert.rejects(
        () => remoteQuery({ target, dataDir: cliDataDir, script: `return ${expr};` }),
        (err) => {
          assert.equal(
            err.message,
            `${helper}() does not support option ${option}; see help('${helper}') for supported options`,
          );
          return true;
        },
      );
    }

    // 3. Error class fidelity inside script (`try { sessions({ limit: -1 }) } catch (e) { e instanceof RangeError }`)
    //    and top-level typo hint (`searhc('needle')`).
    const errClasses = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `
        let rangeOk = false;
        let typeOk = false;
        try { sessions({ limit: -1 }); } catch (e) { rangeOk = e instanceof RangeError && e.name === 'RangeError'; }
        try { search('needle', { bogusOpt: 1 }); } catch (e) { typeOk = e instanceof TypeError && e.name === 'TypeError'; }
        return { rangeOk, typeOk };
      `,
    });
    assert.deepEqual(errClasses, { rangeOk: true, typeOk: true });

    await assert.rejects(
      () => remoteQuery({ target, dataDir: cliDataDir, script: "return searhc('needle');" }),
      /if you meant search\(\), see help\('search'\)/,
    );

    // 4. Remote `/v1/rpc/attune` runs inside QuickJS-NG WASM, persists hosted Markdown, and returns full record!
    const projDir = join(cliHome, 'proj');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(projDir, 'wasm-note.md'), '# QuickJS WASM Memory\n\nZero host V8 RCE.\n');

    const attuneOut = await remoteAttune({
      target,
      dataDir: cliDataDir,
      cwd: projDir,
      script: `
        const rec = remember({
          path: 'wasm-note.md',
          project: 'wasm-proj',
          summary: 'Server attune runs inside QuickJS-NG WASM linear memory',
        });
        return {
          noNodeProcess: typeof process === 'undefined',
          noSearchInAttune: typeof search === 'undefined',
          id: rec.id,
          summary: rec.summary,
        };
      `,
    });
    assert.equal(attuneOut.noNodeProcess, true);
    assert.equal(attuneOut.noSearchInAttune, true);
    assert.equal(typeof attuneOut.id, 'string');

    const recalled = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `return raw(${JSON.stringify(attuneOut.id)}).text;`,
    });
    assert.match(recalled, /Zero host V8 RCE/);
  } finally {
    await srv.close();
  }
});
