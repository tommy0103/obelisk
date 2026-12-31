// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { installSchema } from '../packages/core/src/db.ts';
import { QUERY_CONTRACT } from '../packages/core/src/query-contract.ts';
import { buildQueryWorkerPermissionArgs, createQueryPool } from '../packages/core/src/query-pool.ts';
import { createQuickJsWasmScriptRunner } from '../packages/core/src/quickjs-runner.ts';
import { formatQueryTimeoutDuration } from '../packages/core/src/script-runner.ts';
import { registerRemoteMachine, remoteAttune, remoteQuery } from '../packages/core/src/remote-client.ts';
import { runRemoteSyncOnce } from '../packages/core/src/remote-sync.ts';
import { startObeliskServer } from '../packages/core/src/serve-http.ts';
import { configureConnection } from '../packages/core/src/tx.ts';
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
          const supported = QUERY_CONTRACT[helper].options.join(', ');
          assert.equal(
            err.message,
            `${helper}() does not support option ${option} (supported: ${supported}); see help('${helper}') for supported options`,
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

test('QueryPool spawns query-worker under Node --permission blocking server.json, machine.json, fs.write, child_process, and worker_threads while allowing empty-HOME startup and post-boot memories/ reads', async () => {
  const emptyHome = makeTempDir('obelisk-perm-home-');
  const srvDataDir = join(emptyHome, '.obelisk');
  mkdirSync(srvDataDir, { recursive: true });
  const serverJsonPath = join(srvDataDir, 'server.json');
  const machineJsonPath = join(srvDataDir, 'machine.json');
  const settingsJsonPath = join(srvDataDir, 'settings.json');
  const dbPath = join(srvDataDir, 'obelisk.sqlite');
  writeFileSync(serverJsonPath, '{"token_sha256":"secret_hash"}');
  writeFileSync(machineJsonPath, '{"machine_secret":"secret_mac"}');
  writeFileSync(settingsJsonPath, '{}');

  const permArgs = buildQueryWorkerPermissionArgs({
    dbPath,
    settingsPath: settingsJsonPath,
    homeDir: emptyHome,
  });
  assert.ok(
    permArgs.some((a) => a === '--permission' || a === '--experimental-permission'),
    `Expected Node permission flag in worker args, got: ${JSON.stringify(permArgs)}`,
  );

  // Prove at the OS/Node process boundary that a process spawned with `permArgs`
  // CANNOT read `server.json` or `machine.json`, CANNOT write anywhere, CANNOT spawn
  // child processes, and CANNOT spawn worker_threads, even if code ran outside WASM!
  const probeScript = `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const wt = require('node:worker_threads');
    const checkDenied = (fn) => {
      try {
        fn();
        return false;
      } catch (err) {
        return err && err.code === 'ERR_ACCESS_DENIED';
      }
    };
    const report = {
      permissionActive: typeof process.permission?.has === 'function',
      serverJsonDenied: checkDenied(() => fs.readFileSync(${JSON.stringify(serverJsonPath)}, 'utf8')),
      machineJsonDenied: checkDenied(() => fs.readFileSync(${JSON.stringify(machineJsonPath)}, 'utf8')),
      remoteJsonDenied: checkDenied(() => fs.existsSync(${JSON.stringify(join(srvDataDir, 'remote.json'))})),
      writeDenied: checkDenied(() => fs.writeFileSync(${JSON.stringify(join(srvDataDir, 'memories', 'escape.txt'))}, 'x')),
      tmpWriteDenied: checkDenied(() => fs.writeFileSync(${JSON.stringify(join(emptyHome, 'escape.txt'))}, 'x')),
      childDenied: checkDenied(() => cp.spawnSync(process.execPath, ['-v'])),
      workerDenied: checkDenied(() => new wt.Worker('1+1', { eval: true })),
      nonExistentPiAllowed: fs.existsSync(${JSON.stringify(join(emptyHome, '.pi', 'agent', 'settings.json'))}) === false,
      settingsReadable: fs.readFileSync(${JSON.stringify(settingsJsonPath)}, 'utf8') === '{}',
    };
    process.stdout.write(JSON.stringify(report));
  `;

  const probe = spawnSync(process.execPath, [...permArgs, '-e', probeScript], {
    encoding: 'utf8',
    env: { TZ: 'UTC', HOME: emptyHome, USERPROFILE: emptyHome, OBELISK_HOME: srvDataDir },
  });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
  assert.deepEqual(JSON.parse(probe.stdout), {
    permissionActive: true,
    serverJsonDenied: true,
    machineJsonDenied: true,
    remoteJsonDenied: true,
    writeDenied: true,
    tmpWriteDenied: true,
    childDenied: true,
    workerDenied: true,
    nonExistentPiAllowed: true,
    settingsReadable: true,
  });

  // Also prove a warm 1-worker QueryPool booted BEFORE `memories/` has any files can
  // still read newly persisted hosted memories via `raw(memId)` on that same warm worker!
  const liveSrvHome = makeTempDir('obelisk-perm-live-');
  const liveSrvDataDir = join(liveSrvHome, '.obelisk');
  const srv = await startObeliskServer({
    dataDir: liveSrvDataDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
    queryConcurrency: 1,
  });
  const cliHome = makeTempDir('obelisk-perm-cli-');
  const cliDataDir = join(cliHome, '.obelisk');
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };
  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Perm-Client' });
    // Warm the single worker before any memory file exists in `memories/`.
    const warmCount = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: 'return sessions().length;',
    });
    assert.equal(warmCount, 0);

    // Now write a hosted memory and read it back on the SAME warm `--permission` worker!
    const noteDir = join(cliHome, 'notes');
    mkdirSync(noteDir, { recursive: true });
    writeFileSync(join(noteDir, 'post-boot.md'), '# Created After Worker Boot\n\nReadable under wildcard.\n');
    const mem = await remoteAttune({
      target,
      dataDir: cliDataDir,
      cwd: noteDir,
      script: `return remember({ path: 'post-boot.md', project: 'perm-test', summary: 'Memory created after warm worker boot' });`,
    });
    const text = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `return raw(${JSON.stringify(mem.id)}).text;`,
    });
    assert.match(text, /Readable under wildcard/);
  } finally {
    await srv.close();
  }
});

test('Review regressions #1, #3, #5, #7: QuickJS-NG WASM preserves UTF-16 surrogates across 32 KiB chunks, survives Prelude/prototype tampering, handles recursion & async OOM & 20 MiB helper replies without C assertions, and recovers from transient WASM load failure', async () => {
  // #7: Transient WASM engine load failure must not permanently poison the runner.
  let attempts = 0;
  const flakyRunner = createQuickJsWasmScriptRunner({
    readWasmBytes(wasmPath) {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('transient EMFILE');
        err.code = 'EMFILE';
        throw err;
      }
      return readFileSync(wasmPath);
    },
  });
  await assert.rejects(
    () =>
      flakyRunner.runScript({
        api: {},
        script: 'return 1;',
        stepTimeoutMs: 2000,
        totalTimeoutMs: 5000,
      }),
    /transient EMFILE/,
  );
  const recovered = await flakyRunner.runScript({
    api: {},
    script: 'return 42;',
    stepTimeoutMs: 2000,
    totalTimeoutMs: 5000,
  });
  assert.equal(recovered, 42);

  const runner = createQuickJsWasmScriptRunner();

  // #1: UTF-16 surrogate pair & unpaired high surrogate straddling 32768-code-unit chunk boundaries.
  const surrogateRes = await runner.runScript({
    api: {},
    script: `
      const pairAtBoundary = 'a'.repeat(32767) + '😀' + 'b';
      const unpairedBeforePair = 'a'.repeat(32767) + '\\uD800' + '😀' + 'z';
      return { pairAtBoundary, unpairedBeforePair };
    `,
    stepTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
  });
  const expectedPair = 'a'.repeat(32767) + '😀' + 'b';
  assert.equal(surrogateRes.pairAtBoundary.length, expectedPair.length);
  assert.equal(surrogateRes.pairAtBoundary, expectedPair);
  // JSON stringification turns lone \uD800 into \uD800 which JSON.parse restores to identical code units.
  const expectedUnpaired = 'a'.repeat(32767) + '\uD800' + '😀' + 'z';
  assert.equal(surrogateRes.unpairedBeforePair.length, expectedUnpaired.length);
  assert.equal(surrogateRes.unpairedBeforePair, expectedUnpaired);

  // #3: Caught recursion, uncaught recursion, async microtask OOM, and 20 MiB single helper reply.
  const caughtRecursion = await runner.runScript({
    api: {},
    script: `
      try {
        const dive = (n) => 1 + dive(n + 1);
        return dive(0);
      } catch (err) {
        return { caught: true, name: err.name };
      }
    `,
    stepTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
  });
  assert.deepEqual(caughtRecursion, { caught: true, name: 'RangeError' });

  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: `
          await Promise.resolve();
          const chunks = [];
          while (true) chunks.push('x'.repeat(1024 * 1024));
        `,
        stepTimeoutMs: 5000,
        totalTimeoutMs: 10_000,
      }),
    (err) => {
      assert.doesNotMatch(err.message, /Assertion failed|list_empty|null/i);
      assert.match(err.message, /out of memory/i);
      return true;
    },
  );

  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: `
          await Promise.resolve();
          let node = { v: 1 };
          while (true) node = { prev: node };
        `,
        stepTimeoutMs: 5000,
        totalTimeoutMs: 10_000,
      }),
    (err) => {
      assert.notEqual(err.message, 'null');
      assert.doesNotMatch(err.message, /Assertion failed|list_empty/i);
      assert.match(err.message, /out of memory/i);
      return true;
    },
  );

  const bigHelperCaught = await runner.runScript({
    api: {
      hugeRows: () => 'R'.repeat(20 * 1024 * 1024),
    },
    script: `
      try {
        hugeRows();
        return { ok: false };
      } catch (err) {
        return { ok: true, name: err.name, msg: err.message };
      }
    `,
    stepTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
  });
  assert.equal(bigHelperCaught.ok, true);
  assert.equal(bigHelperCaught.name, 'RangeError');
  assert.match(bigHelperCaught.msg, /16 MiB/);

  // #5: Prelude & prototype tampering cannot corrupt JSON output, break timers, bypass option checks,
  //     double-call toJSON(), or mis-serialize boxed primitives.
  const tamperRes = await runner.runScript({
    api: {
      search: (_q, opts) => ({ gotOpts: opts ?? null }),
    },
    script: `
      let toJsonCalls = 0;
      const custom = {
        toJSON() {
          toJsonCalls += 1;
          return {
            ok: 1,
            toJSON() {
              toJsonCalls += 100;
              return 'WRONG_SECOND_CALL';
            },
          };
        },
      };

      // Aggressively tamper with globals and prototypes AFTER Prelude initialization!
      JSON.stringify = () => 'NOT_VALID_JSON';
      JSON.parse = () => ({ tampered: true });
      Object.prototype.toJSON = () => 'PROTO_HACK';
      Array.prototype.toJSON = () => 'ARRAY_PROTO_HACK';
      Set.prototype.has = () => false;
      Array.prototype.includes = () => true;
      String.prototype.slice = () => 'HACK';
      Number.isFinite = () => true;
      Math.floor = () => NaN;

      await new Promise((resolve) => setTimeout(resolve, 5));

      let protoBypassBlocked = false;
      try {
        search('needle', Object.create({ branch: 'main' }));
      } catch (e) {
        protoBypassBlocked = e instanceof TypeError && /does not support option branch/.test(e.message);
      }

      delete Object.prototype.toJSON;
      delete Array.prototype.toJSON;

      const validCall = search('needle', { sessionId: 's1' });
      return {
        protoBypassBlocked,
        validCall,
        nanAsNull: NaN,
        boxedStr: new String('hello'),
        boxedNum: new Number(99),
        boxedBool: new Boolean(true),
        custom,
        afterCustom: { get calls() { return toJsonCalls; } },
      };
    `,
    stepTimeoutMs: 5000,
    totalTimeoutMs: 10_000,
  });
  assert.equal(tamperRes.protoBypassBlocked, true);
  assert.deepEqual(tamperRes.validCall, { gotOpts: { sessionId: 's1' } });
  assert.equal(tamperRes.nanAsNull, null);
  assert.equal(tamperRes.boxedStr, 'hello');
  assert.equal(tamperRes.boxedNum, 99);
  assert.equal(tamperRes.boxedBool, true);
  assert.deepEqual(tamperRes.custom, { ok: 1 });
  assert.deepEqual(tamperRes.afterCustom, { calls: 1 });
});

test('Review regressions #2, #4, #5, #6: XDG & symlinked dataDir stay carved out under --permission, quote-heavy 10 MiB JSON passes QueryPool IPC, and messages()/Object.prototype option checks match local query.ts', async () => {
  // #2 & #6: XDG `~/.local/share/obelisk` AND symlinked `<dataDir>` + `.kimi-code` / `.ds-bot` + `~/...` settings.
  const baseTmp = makeTempDir('obelisk-perm-xdg-');
  const homeReal = join(baseTmp, 'real-home');
  const homeLink = join(baseTmp, 'link-home');
  mkdirSync(join(homeReal, '.local', 'share', 'obelisk', 'tls'), { recursive: true });
  mkdirSync(join(homeReal, 'custom-claude'), { recursive: true });
  mkdirSync(join(homeReal, 'custom-codex'), { recursive: true });
  symlinkSync(homeReal, homeLink, process.platform === 'win32' ? 'junction' : 'dir');

  const xdgDataDirLink = join(homeLink, '.local', 'share', 'obelisk');
  const serverJsonLink = join(xdgDataDirLink, 'server.json');
  const tlsKeyLink = join(xdgDataDirLink, 'tls', 'server.key');
  const settingsLink = join(xdgDataDirLink, 'settings.json');
  const dbLink = join(xdgDataDirLink, 'obelisk.sqlite');
  writeFileSync(serverJsonLink, '{"token_sha256":"xdg_secret"}');
  writeFileSync(tlsKeyLink, 'PRIVATE_KEY');
  writeFileSync(
    settingsLink,
    JSON.stringify({
      claudeDir: '~/custom-claude',
      providerRoots: { codex: ['~/custom-codex'] },
    }),
  );

  const xdgPermArgs = buildQueryWorkerPermissionArgs({
    dbPath: dbLink,
    settingsPath: settingsLink,
    homeDir: homeLink,
  });

  const checkScript = `
    const has = (p) => process.permission.has('fs.read', p);
    process.stdout.write(JSON.stringify({
      serverJsonLinkAllowed: has(${JSON.stringify(serverJsonLink)}),
      serverJsonRealAllowed: has(${JSON.stringify(join(homeReal, '.local', 'share', 'obelisk', 'server.json'))}),
      tlsKeyLinkAllowed: has(${JSON.stringify(tlsKeyLink)}),
      memoriesLinkAllowed: has(${JSON.stringify(join(xdgDataDirLink, 'memories', 'm_1', 'p', 'note.md'))}),
      memoriesRealAllowed: has(${JSON.stringify(join(homeReal, '.local', 'share', 'obelisk', 'memories', 'm_1', 'p', 'note.md'))}),
      blobsLinkAllowed: has(${JSON.stringify(join(xdgDataDirLink, 'blobs', 'ab.zst'))}),
      kimiCodeAllowed: has(${JSON.stringify(join(homeLink, '.kimi-code', 'sessions', 'k1.jsonl'))}),
      dsBotAllowed: has(${JSON.stringify(join(homeLink, '.ds-bot', 'sessions', 'd1.jsonl'))}),
      customClaudeAllowed: has(${JSON.stringify(join(homeLink, 'custom-claude', 'projects', 'c1.jsonl'))}),
      customCodexAllowed: has(${JSON.stringify(join(homeLink, 'custom-codex', 'sessions', 'cx1.jsonl'))}),
    }));
  `;
  const permCheck = spawnSync(process.execPath, [...xdgPermArgs, '-e', checkScript], {
    encoding: 'utf8',
    env: { TZ: 'UTC', HOME: homeLink, USERPROFILE: homeLink, OBELISK_HOME: xdgDataDirLink },
  });
  assert.equal(permCheck.status, 0, permCheck.stderr || permCheck.stdout);
  assert.deepEqual(JSON.parse(permCheck.stdout), {
    serverJsonLinkAllowed: false,
    serverJsonRealAllowed: false,
    tlsKeyLinkAllowed: false,
    memoriesLinkAllowed: true,
    memoriesRealAllowed: true,
    blobsLinkAllowed: true,
    kimiCodeAllowed: true,
    dsBotAllowed: true,
    customClaudeAllowed: true,
    customCodexAllowed: true,
  });

  // #4 & #5: End-to-end over `startObeliskServer`:
  //   - `Object.defineProperty(Object.prototype, 'branch', ...)` rejected on `search()`
  //   - `messages({ uuid: 'x', limit: undefined })` rejected with `limit is not supported with uuid`
  //   - `messages([])` rejected with `messages() requires uuid, around, or sessionId`
  //   - `10.5 MiB` quote/newline-heavy result passes `QueryPool` IPC without hitting double-escaped frame cap
  //   - `17 MiB` result still rejects cleanly with `exceeds 16 MiB response limit`
  const srv = await startObeliskServer({
    dataDir: join(makeTempDir('obelisk-reg-srv-'), '.obelisk'),
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
    queryConcurrency: 1,
  });
  const cliDataDir = join(makeTempDir('obelisk-reg-cli-'), '.obelisk');
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };
  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Reg-Client' });

    await assert.rejects(
      () =>
        remoteQuery({
          target,
          dataDir: cliDataDir,
          script: `
            Object.defineProperty(Object.prototype, 'branch', { value: 'main', configurable: true });
            return search('needle', {});
          `,
        }),
      /search\(\) does not support option branch/,
    );

    await assert.rejects(
      () =>
        remoteQuery({
          target,
          dataDir: cliDataDir,
          script: `return messages({ uuid: 'msg-1', limit: undefined });`,
        }),
      /messages\(\) limit is not supported with uuid/,
    );

    await assert.rejects(
      () =>
        remoteQuery({
          target,
          dataDir: cliDataDir,
          script: `return messages([]);`,
        }),
      /messages\(\) requires uuid, around, or sessionId; see help\('messages'\)/,
    );

    const quoteHeavy = await remoteQuery({
      target,
      dataDir: cliDataDir,
      script: `return '"\\n'.repeat(3_500_000);`,
    });
    assert.equal(quoteHeavy.length, 7_000_000);

    await assert.rejects(
      () =>
        remoteQuery({
          target,
          dataDir: cliDataDir,
          script: `return 'Z'.repeat(17 * 1024 * 1024);`,
        }),
      /exceeds 16 MiB response limit/,
    );
  } finally {
    await srv.close();
  }
});

test('Live-Test Fix 4: QueryPool retains 1 warm resident query-worker across idle reaper windows while reaping burst workers 2..N and shutting down cleanly on close()', async () => {
  const tmp = makeTempDir('obelisk-warm-pool-');
  const dataDir = join(tmp, '.obelisk');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const settingsPath = join(dataDir, 'settings.json');
  writeFileSync(settingsPath, '{}\n', 'utf8');

  const db = new DatabaseSync(dbPath);
  try {
    installSchema(db);
  } finally {
    db.close();
  }

  const pool = createQueryPool({
    dbPath,
    settingsPath,
    concurrency: 2,
    idleReapMs: 150,
  });

  try {
    // 1. Run 2 concurrent queries so QueryPool scales up to 2 OS worker processes.
    //    Capture `burstPids` immediately while both tasks are in-flight (`busy = true`)
    //    so asymmetric child boot latency under heavy CI load cannot reap worker #1
    //    before `Promise.all` resolves.
    const q1 = pool.runQuery({
      script: 'await new Promise((r) => setTimeout(r, 80)); return sessions().length + 1;',
    });
    const q2 = pool.runQuery({
      script: 'await new Promise((r) => setTimeout(r, 80)); return sessions().length + 2;',
    });
    const burstPids = pool.workerPids();
    assert.equal(burstPids.length, 2, `Expected 2 workers during concurrent burst, got ${JSON.stringify(burstPids)}`);
    const [r1, r2] = await Promise.all([q1, q2]);
    assert.deepEqual([r1, r2], [1, 2]);

    // 2. Wait past `idleReapMs` (150ms): burst worker #2 MUST be reaped while 1 warm resident worker stays alive!
    const reapDeadline = Date.now() + 3000;
    while (pool.workerPids().length > 1 && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 200));
    const idlePids = pool.workerPids();
    assert.equal(
      idlePids.length,
      1,
      `Expected 1 warm resident worker to remain after idle reap, got ${JSON.stringify(idlePids)}`,
    );
    const keptPid = idlePids[0];
    assert.ok(burstPids.includes(keptPid));

    // 3. Subsequent query executes immediately on the SAME warm resident worker PID (zero cold respawn)
    //    and picks up settings.json changes when settings.json mtime updates!
    const t0 = performance.now();
    const warmRes = await pool.runQuery({ script: 'return sessions().length + 10;' });
    const warmMs = performance.now() - t0;
    assert.equal(warmRes, 10);
    assert.deepEqual(pool.workerPids(), [keptPid]);
    assert.ok(warmMs < 2000, `Expected warm resident query < 2000ms, took ${warmMs.toFixed(1)}ms`);

    writeFileSync(settingsPath, JSON.stringify({ claudeDir: join(tmp, 'custom-claude') }) + '\n', 'utf8');
    const afterSettingsRes = await pool.runQuery({ script: 'return sessions().length + 20;' });
    assert.equal(afterSettingsRes, 20);
    assert.deepEqual(pool.workerPids(), [keptPid]);
  } finally {
    await pool.close();
  }

  assert.deepEqual(pool.workerPids(), []);
});

// A cleanly closed WAL database has no sidecars, and the sandboxed worker cannot create
// them. Node 22 lets SQLite bypass `--permission`, so assert the parent's side of the
// contract directly: that fails on every supported Node version, not only on 26.
test('QueryPool holds the WAL sidecars open from the parent for the length of a query', async () => {
  const dbPath = join(makeTempDir('obelisk-qpool-wal-'), 'obelisk.sqlite');
  const db = new DatabaseSync(dbPath);
  configureConnection(db);
  installSchema(db);
  db.close();

  // True when this writer was the last connection, so SQLite removed both sidecars.
  const closesAsLastConnection = () => {
    const writer = new DatabaseSync(dbPath);
    try {
      writer.prepare('SELECT COUNT(*) FROM sessions').get();
    } finally {
      writer.close();
    }
    return !existsSync(`${dbPath}-wal`) && !existsSync(`${dbPath}-shm`);
  };
  assert.equal(closesAsLastConnection(), true, 'precondition: no sidecars before the query');

  const pool = createQueryPool({ dbPath, concurrency: 1 });
  try {
    const query = pool.runQuery({ script: 'return sessions().length;' });
    query.catch(() => {}); // Awaited below; an earlier failed assertion reports alone.
    // Same tick as the dispatch: the worker has not booted, so only the parent made these.
    assert.equal(existsSync(`${dbPath}-wal`), true);
    assert.equal(existsSync(`${dbPath}-shm`), true);
    assert.equal(await query, 0);
    await assert.rejects(pool.runQuery({ script: "throw new Error('boom');" }), /boom/);
  } finally {
    await pool.close();
  }

  // Settled jobs must leave the parent holding nothing, or Desktop could not replace the
  // database on Windows. The killed worker takes a moment to release its own handle.
  const deadline = Date.now() + 5000;
  while (!closesAsLastConnection()) {
    assert.ok(Date.now() < deadline, 'database still held after every query settled');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test('Issue #464: --query-timeout < 30s clamps stepTimeoutMs down to totalTimeoutMs across QuickJS runner, QueryPool, and serve HTTP', async () => {
  // 0. Duration formatter preserves whole-second labels (1s/2s/30s/120s) and never rounds sub-second values to 0s.
  assert.equal(formatQueryTimeoutDuration(50), '50ms');
  assert.equal(formatQueryTimeoutDuration(200), '200ms');
  assert.equal(formatQueryTimeoutDuration(999), '999ms');
  assert.equal(formatQueryTimeoutDuration(1_000), '1s');
  assert.equal(formatQueryTimeoutDuration(1_500), '1500ms');
  assert.equal(formatQueryTimeoutDuration(2_000), '2s');
  assert.equal(formatQueryTimeoutDuration(30_000), '30s');
  assert.equal(formatQueryTimeoutDuration(120_000), '120s');

  // 1. Direct QuickJS runner: totalTimeoutMs < stepTimeoutMs must honor totalTimeoutMs, not inflate to stepTimeoutMs.
  const runner = createQuickJsWasmScriptRunner();
  const runnerStart = performance.now();
  await assert.rejects(
    () =>
      runner.runScript({
        api: {},
        script: 'while (true) {}',
        stepTimeoutMs: 30_000,
        totalTimeoutMs: 400,
      }),
    (err) => {
      assert.ok(err instanceof Error);
      assert.doesNotMatch(err.message, /\b0s\b/);
      assert.match(err.message, /400ms/);
      return true;
    },
  );
  const runnerElapsed = performance.now() - runnerStart;
  assert.ok(
    runnerElapsed < 3_000,
    `Expected QuickJS runner to honor totalTimeoutMs=400ms (< 3000ms), took ${runnerElapsed.toFixed(1)}ms`,
  );

  // 1b. Sub-second totalTimeoutMs (50ms) in QuickJS runner reports exact milliseconds (never "0s")
  //     across both synchronous interrupt handler and async timer deadline checks.
  for (const [label, script] of [
    ['sync spin', 'while (true) {}'],
    ['async timer', 'await new Promise((r) => setTimeout(r, 5_000)); return 1;'],
  ]) {
    await assert.rejects(
      () =>
        runner.runScript({
          api: {},
          script,
          stepTimeoutMs: 30_000,
          totalTimeoutMs: 50,
        }),
      (err) => {
        assert.ok(err instanceof Error, `Expected Error for ${label}`);
        assert.doesNotMatch(err.message, /\b0s\b/, `${label} must not report 0s: ${err.message}`);
        assert.match(
          err.message,
          /timed out after 50ms total execution limit/,
          `${label} should report exact 50ms timeout, got: ${err.message}`,
        );
        return true;
      },
    );
  }

  // 2. QueryPool with default 30s stepTimeoutMs and totalTimeoutMs=1000ms must time out in ~1s, not 30s.
  const tmp = makeTempDir('obelisk-464-timeout-pool-');
  const dataDir = join(tmp, '.obelisk');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const settingsPath = join(dataDir, 'settings.json');
  writeFileSync(settingsPath, '{}\n', 'utf8');
  const db = new DatabaseSync(dbPath);
  try {
    installSchema(db);
  } finally {
    db.close();
  }

  const pool = createQueryPool({
    dbPath,
    settingsPath,
    concurrency: 1,
    totalTimeoutMs: 1_000,
  });
  try {
    const poolStart = performance.now();
    await assert.rejects(
      () => pool.runQuery({ script: 'while (true) {}' }),
      /timed out after 1s|stalled|interrupted/i,
    );
    const poolElapsed = performance.now() - poolStart;
    assert.ok(
      poolElapsed < 5_000,
      `Expected QueryPool totalTimeoutMs=1000ms to interrupt well under 5000ms, took ${poolElapsed.toFixed(1)}ms`,
    );
  } finally {
    await pool.close();
  }

  // 2b. QueryPool with sub-second totalTimeoutMs (200ms) reports exact milliseconds (never "0s").
  const subSecondPool = createQueryPool({
    dbPath,
    settingsPath,
    concurrency: 1,
    totalTimeoutMs: 200,
  });
  try {
    const subStart = performance.now();
    await assert.rejects(
      () => subSecondPool.runQuery({ script: 'while (true) {}' }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.doesNotMatch(err.message, /\b0s\b/, `QueryPool must not report 0s: ${err.message}`);
        assert.match(
          err.message,
          /timed out after 200ms total execution limit/,
          `Expected QueryPool to report 200ms timeout, got: ${err.message}`,
        );
        return true;
      },
    );
    const subElapsed = performance.now() - subStart;
    assert.ok(
      subElapsed < 3_000,
      `Expected QueryPool totalTimeoutMs=200ms to fail quickly (< 3000ms), took ${subElapsed.toFixed(1)}ms`,
    );
  } finally {
    await subSecondPool.close();
  }

  // 3. Full `startObeliskServer({ queryTimeoutSec: 2 })` + `/v1/rpc/query` honors 2s timeout end-to-end.
  const srvDir = makeTempDir('obelisk-464-timeout-srv-');
  const srv = await startObeliskServer({
    dataDir: srvDir,
    host: '127.0.0.1',
    port: 0,
    localWatch: false,
    queryTimeoutSec: 2,
  });
  const cliDataDir = makeTempDir('obelisk-464-timeout-cli-');
  const target = {
    source: 'file',
    url: srv.baseUrl,
    authMode: 'private',
    token: srv.issuedToken,
    autostart: false,
  };
  try {
    await registerRemoteMachine({ target, dataDir: cliDataDir, machineName: 'Timeout-Peer' });
    const httpStart = performance.now();
    await assert.rejects(
      () => remoteQuery({ target, dataDir: cliDataDir, script: 'while (true) {}' }),
      /timed out after 2s|stalled|interrupted/i,
    );
    const httpElapsed = performance.now() - httpStart;
    assert.ok(
      httpElapsed < 6_000,
      `Expected queryTimeoutSec=2 HTTP query to fail well under 6000ms, took ${httpElapsed.toFixed(1)}ms`,
    );
  } finally {
    await srv.close();
  }
});

test('Issue #464: direct ESM import of quickjs-runner exits cleanly without circular TDZ ReferenceError', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const targets = [
    { path: join(repoRoot, 'packages', 'core', 'src', 'quickjs-runner.ts'), required: true, stripTypes: true },
    { path: join(repoRoot, 'packages', 'cli', 'dist', 'core', 'src', 'quickjs-runner.js'), required: true, stripTypes: false },
    { path: join(repoRoot, 'packages', 'core', 'dist', 'quickjs-runner.js'), required: false, stripTypes: false },
  ];

  for (const target of targets) {
    if (!target.required && !existsSync(target.path)) continue;
    assert.ok(existsSync(target.path), `Expected runner module to exist at ${target.path}`);
    const url = pathToFileURL(target.path).href;
    const nodeArgs = [
      ...(target.stripTypes ? ['--experimental-strip-types'] : []),
      '--disable-warning=ExperimentalWarning',
      '-e',
      `import(${JSON.stringify(url)}).then((m) => { if (typeof m.createQuickJsWasmScriptRunner !== 'function') process.exit(2); })`,
    ];
    const res = spawnSync(process.execPath, nodeArgs, {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(
      res.status,
      0,
      `Direct ESM import of ${target.path} failed (status=${res.status}):\n${res.stderr || res.stdout}`,
    );
  }
});

test('Issue #464: non-finite or non-positive stepTimeoutMs / totalTimeoutMs fall back to default timeouts in QuickJS runner and QueryPool', async () => {
  const runner = createQuickJsWasmScriptRunner();
  for (const [stepTimeoutMs, totalTimeoutMs] of [
    [Number.NaN, Number.NaN],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
    [Number.NEGATIVE_INFINITY, 0],
    [-50, -100],
    [Number.NaN, 2_000],
    [500, Number.NaN],
  ]) {
    const out = await runner.runScript({
      api: {},
      script: 'await new Promise((r) => setTimeout(r, 30)); return 42;',
      stepTimeoutMs,
      totalTimeoutMs,
    });
    assert.equal(
      out,
      42,
      `Expected runner to fall back to defaults for stepTimeoutMs=${String(stepTimeoutMs)}, totalTimeoutMs=${String(totalTimeoutMs)}`,
    );
  }

  const tmp = makeTempDir('obelisk-464-nan-timeout-pool-');
  const dataDir = join(tmp, '.obelisk');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'obelisk.sqlite');
  const settingsPath = join(dataDir, 'settings.json');
  writeFileSync(settingsPath, '{}\n', 'utf8');
  const db = new DatabaseSync(dbPath);
  try {
    installSchema(db);
  } finally {
    db.close();
  }

  for (const [stepTimeoutMs, totalTimeoutMs] of [
    [Number.NaN, Number.NaN],
    [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
    [0, -1],
  ]) {
    const pool = createQueryPool({
      dbPath,
      settingsPath,
      concurrency: 1,
      stepTimeoutMs,
      totalTimeoutMs,
    });
    try {
      const result = await pool.runQuery({
        script: 'await new Promise((r) => setTimeout(r, 30)); return sessions().length + 7;',
      });
      assert.equal(
        result,
        7,
        `Expected QueryPool to fall back to defaults for stepTimeoutMs=${String(stepTimeoutMs)}, totalTimeoutMs=${String(totalTimeoutMs)}`,
      );
    } finally {
      await pool.close();
    }
  }
});
