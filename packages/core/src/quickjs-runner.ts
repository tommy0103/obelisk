// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// 4-Layer QuickJS-NG WASM zero-RCE ScriptRunner for `obelisk serve`.
//   - Singleton per-process `WebAssembly.Module` compilation cache
//   - Per-request ephemeral `WebAssembly.Memory({ initial: 256, maximum: 512 })`
//     (hard 32 MiB WASM linear memory ceiling, discarded immediately after return)
//   - Pure JSON string host bridge (`__obelisk_host_call(name, payloadJson) -> replyJson`,
//     zero object handles crossing the WASM boundary, hidden from user scripts)
//   - Prototype-chain / non-enumerable / null-prototype / callable option validation
//     & error-class fidelity Prelude (`TypeError`, `RangeError`, `ReferenceError`, etc.)
//   - Dual-timer enforcement via `JS_SetInterruptHandler` (single-step JS stall
//     deadline reset on each host step + total script execution deadline)

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSSyncVariant,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';

import { QUERY_CONTRACT } from './query-contract.ts';
import { MAX_QUERY_RESPONSE_BYTES, type ScriptRunner } from './query-worker.ts';

/** 256 * 64 KiB = 16 MiB (minimum initial pages declared by QuickJS-NG WASM memory import). */
const QUICKJS_WASM_INITIAL_PAGES = 256;
/** 512 * 64 KiB = 32 MiB hard WebAssembly linear memory ceiling per request. */
const QUICKJS_WASM_MAX_PAGES = 512;
/** 28 MiB QuickJS JS allocator cap inside the 32 MiB WASM linear memory envelope. */
const QUICKJS_RUNTIME_MEMORY_LIMIT_BYTES = 28 * 1024 * 1024;
/** 512 KiB C/JS evaluation stack ceiling. */
const QUICKJS_MAX_STACK_SIZE_BYTES = 512 * 1024;

// `@obelisk/core` compiles with `lib: ["ES2023"]` (intentionally omitting DOM types);
// declare the narrow standard WebAssembly runtime surface used on Node >= 22.13.
interface WasmCompiledModule {
  readonly __brand?: 'WebAssembly.Module';
}
interface WasmLinearMemory {
  readonly buffer: ArrayBuffer;
}
interface WasmRuntimeInstance {
  readonly exports: Record<string, unknown>;
}
const HostWebAssembly = (
  globalThis as unknown as {
    WebAssembly: {
      Module: new (bytes: ArrayBufferView | ArrayBuffer) => WasmCompiledModule;
      Memory: new (descriptor: { initial: number; maximum?: number }) => WasmLinearMemory;
      Instance: new (
        mod: WasmCompiledModule,
        imports?: Record<string, Record<string, unknown>>,
      ) => WasmRuntimeInstance;
    };
  }
).WebAssembly;

interface LoadedQuickJsEngine {
  readonly compiledModule: WasmCompiledModule;
  readonly baseVariant: QuickJSSyncVariant;
  readonly quickJsRawLoader: (moduleArg?: Record<string, unknown>) => Promise<unknown>;
  readonly newQuickJSWASMModuleFromVariant: (
    variant: QuickJSSyncVariant,
  ) => Promise<QuickJSWASMModule>;
}

let cachedEnginePromise: Promise<LoadedQuickJsEngine> | null = null;

function resolveBundledQuickJsDir(): string | null {
  const hereDir = dirname(fileURLToPath(import.meta.url));
  // 1. Packaged `@obelisk-apps/cli`: `dist/core/src/quickjs-runner.js` -> `dist/quickjs/`
  const cliBundled = join(hereDir, '..', '..', 'quickjs');
  if (
    existsSync(
      join(cliBundled, 'quickjs-ng-wasmfile-release-sync', 'emscripten-module.wasm'),
    )
  ) {
    return cliBundled;
  }
  // 2. Built `@obelisk/core`: `dist/quickjs-runner.js` -> `dist/_quickjs/`
  const coreBundled = join(hereDir, '_quickjs');
  if (
    existsSync(
      join(coreBundled, 'quickjs-ng-wasmfile-release-sync', 'emscripten-module.wasm'),
    )
  ) {
    return coreBundled;
  }
  return null;
}

async function loadQuickJsEngine(): Promise<LoadedQuickJsEngine> {
  if (cachedEnginePromise !== null) return cachedEnginePromise;
  const loading: Promise<LoadedQuickJsEngine> = (async () => {
    const bundledDir = resolveBundledQuickJsDir();
    if (bundledDir !== null) {
      const coreUrl = pathToFileURL(
        join(bundledDir, 'quickjs-emscripten-core', 'index.mjs'),
      ).href;
      const variantUrl = pathToFileURL(
        join(bundledDir, 'quickjs-ng-wasmfile-release-sync', 'index.mjs'),
      ).href;
      const emscriptenUrl = pathToFileURL(
        join(bundledDir, 'quickjs-ng-wasmfile-release-sync', 'emscripten-module.mjs'),
      ).href;
      const wasmPath = join(
        bundledDir,
        'quickjs-ng-wasmfile-release-sync',
        'emscripten-module.wasm',
      );

      const [coreMod, variantMod, emscriptenMod] = await Promise.all([
        import(coreUrl) as Promise<{
          newQuickJSWASMModuleFromVariant: (
            variant: QuickJSSyncVariant,
          ) => Promise<QuickJSWASMModule>;
        }>,
        import(variantUrl) as Promise<{ default: QuickJSSyncVariant }>,
        import(emscriptenUrl) as Promise<{
          default: (moduleArg?: Record<string, unknown>) => Promise<unknown>;
        }>,
      ]);
      const compiledModule = new HostWebAssembly.Module(readFileSync(wasmPath));
      return {
        compiledModule,
        baseVariant: variantMod.default,
        quickJsRawLoader: emscriptenMod.default,
        newQuickJSWASMModuleFromVariant: coreMod.newQuickJSWASMModuleFromVariant,
      };
    }

    // Development `.ts` workspace execution from `node_modules`.
    const req = createRequire(import.meta.url);
    const wasmPath = req.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm');
    const [coreMod, variantMod, emscriptenMod] = await Promise.all([
      import('quickjs-emscripten-core'),
      import('@jitl/quickjs-ng-wasmfile-release-sync'),
      import('@jitl/quickjs-ng-wasmfile-release-sync/emscripten-module'),
    ]);
    const unwrappedVariant = (
      (variantMod as unknown as { default?: { default?: QuickJSSyncVariant } | QuickJSSyncVariant })
        .default && 'importFFI' in ((variantMod as unknown as { default: object }).default)
        ? (variantMod as unknown as { default: QuickJSSyncVariant }).default
        : ((variantMod as unknown as { default: { default: QuickJSSyncVariant } }).default.default)
    );
    const unwrappedEmscripten = (
      typeof (emscriptenMod as unknown as { default?: unknown }).default === 'function'
        ? (emscriptenMod as unknown as { default: (m?: Record<string, unknown>) => Promise<unknown> }).default
        : (emscriptenMod as unknown as { default: { default: (m?: Record<string, unknown>) => Promise<unknown> } }).default.default
    );
    const compiledModule = new HostWebAssembly.Module(readFileSync(wasmPath));
    return {
      compiledModule,
      baseVariant: unwrappedVariant,
      quickJsRawLoader: unwrappedEmscripten,
      newQuickJSWASMModuleFromVariant: coreMod.newQuickJSWASMModuleFromVariant,
    };
  })();
  cachedEnginePromise = loading;
  return loading;
}

async function instantiateIsolatedQuickJsModule(engine: LoadedQuickJsEngine): Promise<{
  readonly qjs: QuickJSWASMModule;
  readonly wasmMemory: WasmLinearMemory;
}> {
  const wasmMemory = new HostWebAssembly.Memory({
    initial: QUICKJS_WASM_INITIAL_PAGES,
    maximum: QUICKJS_WASM_MAX_PAGES,
  });

  const customLoader = ((moduleArg: Record<string, unknown> = {}) =>
    engine.quickJsRawLoader({
      ...moduleArg,
      wasmMemory,
      noExitRuntime: true,
      print: () => {},
      printErr: () => {},
      instantiateWasm(
        imports: Record<string, Record<string, unknown>>,
        successCallback: (
          instance: WasmRuntimeInstance,
          mod: WasmCompiledModule,
        ) => void,
      ) {
        const instance = new HostWebAssembly.Instance(engine.compiledModule, imports);
        successCallback(instance, engine.compiledModule);
        return instance.exports;
      },
    })) as unknown as Awaited<ReturnType<QuickJSSyncVariant['importModuleLoader']>>;

  const isolatedVariant: QuickJSSyncVariant = {
    type: 'sync',
    importFFI: engine.baseVariant.importFFI,
    importModuleLoader: () => Promise.resolve(customLoader),
  };

  const qjs = await engine.newQuickJSWASMModuleFromVariant(isolatedVariant);
  return { qjs, wasmMemory };
}

function buildContractOptionMap(): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  for (const [name, spec] of Object.entries(QUERY_CONTRACT)) {
    out[name] = spec.options;
  }
  return out;
}

const CONTRACT_OPTION_MAP = buildContractOptionMap();

function buildQuickJsPreludeSource(apiNames: readonly string[]): string {
  const configJson = JSON.stringify({
    apiNames,
    contractOptions: CONTRACT_OPTION_MAP,
  });

  return `(function() {
  const cfg = ${configJson};
  const hostCall = globalThis.__obelisk_host_call;
  const hostScheduleTimer = globalThis.__obelisk_set_timer;
  const hostCancelTimer = globalThis.__obelisk_clear_timer;
  const hostEmitChunk = globalThis.__obelisk_emit_chunk;
  delete globalThis.__obelisk_host_call;
  delete globalThis.__obelisk_set_timer;
  delete globalThis.__obelisk_clear_timer;
  delete globalThis.__obelisk_emit_chunk;

  const noop = () => {};
  globalThis.console = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

  const timerCallbacks = new Map();
  let nextTimerId = 1;
  globalThis.setTimeout = function setTimeout(cb, delayMs, ...timerArgs) {
    if (typeof cb !== 'function') {
      throw new TypeError('setTimeout callback must be a function');
    }
    const id = nextTimerId++;
    const ms = Number.isFinite(Number(delayMs)) ? Math.max(0, Math.floor(Number(delayMs))) : 0;
    timerCallbacks.set(id, () => cb(...timerArgs));
    hostScheduleTimer(id, ms);
    return id;
  };
  globalThis.clearTimeout = function clearTimeout(id) {
    const numId = Number(id);
    if (timerCallbacks.delete(numId)) {
      hostCancelTimer(numId);
    }
  };

  const errorConstructors = {
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    ReferenceError,
    URIError,
    EvalError,
  };

  const intrinsicPrototypes = new Set([
    Object.prototype,
    Function.prototype,
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ]);
  const callableMetadataNames = new Set(['name', 'length', 'prototype', 'arguments', 'caller']);
  const optsAtSecondArg = new Set(['search', 'context', 'trace', 'thread', 'fileHistory', 'raw']);
  const optsAtFirstArg = new Set([
    'messages', 'subagents', 'workflows', 'failures',
    'sessions', 'recent', 'summaries', 'memories', 'overview',
  ]);
  const attuneObjectArg = new Set(['remember', 'forget']);

  function collectOptionNames(opts) {
    const names = [];
    const visited = new Set();
    for (let owner = opts; owner !== null; owner = Object.getPrototypeOf(owner)) {
      if (visited.has(owner)) {
        throw new TypeError('Query options have a cyclic prototype chain');
      }
      visited.add(owner);
      const ctorDesc = Object.getOwnPropertyDescriptor(owner, 'constructor');
      const ctor = ctorDesc ? ctorDesc.value : undefined;
      const isCtorProto =
        owner !== opts
        && typeof ctor === 'function'
        && Object.getOwnPropertyDescriptor(ctor, 'prototype')?.value === owner;
      const isIntrinsic = isCtorProto && intrinsicPrototypes.has(owner);
      for (const propName of Object.getOwnPropertyNames(owner)) {
        if (isCtorProto && propName === 'constructor') continue;
        const isMeta =
          isIntrinsic || (typeof owner === 'function' && callableMetadataNames.has(propName));
        if (isMeta && !Object.prototype.propertyIsEnumerable.call(owner, propName)) continue;
        names.push(propName);
      }
    }
    return names;
  }

  function sanitizeContractOptions(helperName, rawOpts) {
    if (rawOpts === undefined || rawOpts === null) return rawOpts;
    if (typeof rawOpts !== 'object' && typeof rawOpts !== 'function') return rawOpts;
    if (Array.isArray(rawOpts)) {
      throw new TypeError(
        helperName + "() does not support array options; see help('" + helperName + "') for supported options",
      );
    }
    const allowed = cfg.contractOptions[helperName] || [];
    const foundNames = collectOptionNames(rawOpts);
    for (let i = 0; i < foundNames.length; i++) {
      const k = foundNames[i];
      if (!allowed.includes(k)) {
        throw new TypeError(
          helperName + "() does not support option " + k + "; see help('" + helperName + "') for supported options",
        );
      }
    }
    const plain = {};
    for (let i = 0; i < allowed.length; i++) {
      const k = allowed[i];
      if (k in rawOpts) {
        const v = rawOpts[k];
        if (v !== undefined) plain[k] = v;
      }
    }
    return plain;
  }

  function sanitizeAttuneObject(rawObj) {
    if (rawObj === undefined || rawObj === null) return rawObj;
    if (typeof rawObj !== 'object' && typeof rawObj !== 'function') return rawObj;
    if (Array.isArray(rawObj)) return rawObj;
    const keys = ['path', 'session_id', 'message_start', 'message_end', 'summary', 'project', 'anchors', 'id', 'reason'];
    const plain = {};
    for (const k of Object.keys(rawObj)) {
      plain[k] = rawObj[k];
    }
    for (const k of keys) {
      if (!(k in plain) && k in rawObj) {
        plain[k] = rawObj[k];
      }
    }
    return plain;
  }

  for (const fnName of cfg.apiNames) {
    globalThis[fnName] = function (...rawArgs) {
      const args = rawArgs.slice();
      if (optsAtSecondArg.has(fnName) && args.length >= 2) {
        args[1] = sanitizeContractOptions(fnName, args[1]);
      } else if (
        optsAtFirstArg.has(fnName)
        && args.length >= 1
        && args[0] !== null
        && (typeof args[0] === 'object' || typeof args[0] === 'function')
      ) {
        args[0] = sanitizeContractOptions(fnName, args[0]);
      } else if (attuneObjectArg.has(fnName) && args.length >= 1) {
        args[0] = sanitizeAttuneObject(args[0]);
      }

      const undef = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === undefined) undef.push(i);
      }

      const replyJson = hostCall(fnName, JSON.stringify({ args, undef }));
      const reply = JSON.parse(replyJson);
      if (!reply.ok) {
        const Ctor = errorConstructors[reply.name] || Error;
        const err = new Ctor(reply.message);
        throw err;
      }
      return reply.value;
    };
  }

  const STR_CHUNK = 32768;
  function emitChunkChecked(chunk) {
    if (hostEmitChunk(chunk) === false) {
      throw new RangeError('Query result exceeds 16 MiB response limit');
    }
  }

  function emitJsonString(str) {
    emitChunkChecked('"');
    for (let off = 0; off < str.length; off += STR_CHUNK) {
      let end = Math.min(str.length, off + STR_CHUNK);
      if (end < str.length) {
        const code = str.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end += 1;
      }
      const esc = JSON.stringify(str.slice(off, end));
      emitChunkChecked(esc.slice(1, -1));
    }
    emitChunkChecked('"');
  }

  function streamJsonValue(val, key, seen) {
    if (val !== null && (typeof val === 'object' || typeof val === 'function') && typeof val.toJSON === 'function') {
      val = val.toJSON(key);
    }
    if (val === null || val === undefined || typeof val === 'function' || typeof val === 'symbol') {
      emitChunkChecked('null');
      return;
    }
    if (typeof val === 'boolean') {
      emitChunkChecked(val ? 'true' : 'false');
      return;
    }
    if (typeof val === 'number') {
      emitChunkChecked(Number.isFinite(val) ? String(val) : 'null');
      return;
    }
    if (typeof val === 'bigint') {
      throw new TypeError('Do not know how to serialize a BigInt');
    }
    if (typeof val === 'string') {
      emitJsonString(val);
      return;
    }
    if (seen.has(val)) {
      throw new TypeError('Converting circular structure to JSON');
    }
    seen.add(val);
    try {
      if (Array.isArray(val)) {
        emitChunkChecked('[');
        for (let i = 0; i < val.length; i++) {
          if (i > 0) emitChunkChecked(',');
          streamJsonValue(val[i], String(i), seen);
        }
        emitChunkChecked(']');
      } else {
        emitChunkChecked('{');
        const keys = Object.keys(val);
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          let propVal = val[k];
          if (propVal !== null && (typeof propVal === 'object' || typeof propVal === 'function') && typeof propVal.toJSON === 'function') {
            propVal = propVal.toJSON(k);
          }
          if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
            continue;
          }
          if (!first) emitChunkChecked(',');
          first = false;
          emitJsonString(k);
          emitChunkChecked(':');
          streamJsonValue(propVal, k, seen);
        }
        emitChunkChecked('}');
      }
    } finally {
      seen.delete(val);
    }
  }

  return {
    fireTimer(id) {
      const cb = timerCallbacks.get(id);
      if (!cb) return;
      timerCallbacks.delete(id);
      cb();
    },
    serializeResult(v) {
      streamJsonValue(v, '', new Set());
    },
  };
})()`;
}

function reconstructHostError(dumped: unknown, timedOutMessage?: string): Error {
  if (timedOutMessage) {
    return new Error(timedOutMessage);
  }
  if (dumped && typeof dumped === 'object') {
    const rec = dumped as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof rec.name === 'string' ? rec.name : 'Error';
    const message = typeof rec.message === 'string' ? rec.message : String(dumped);
    let err: Error;
    if (name === 'TypeError') err = new TypeError(message);
    else if (name === 'RangeError') err = new RangeError(message);
    else if (name === 'ReferenceError') err = new ReferenceError(message);
    else if (name === 'SyntaxError') err = new SyntaxError(message);
    else if (name === 'URIError') err = new URIError(message);
    else if (name === 'EvalError') err = new EvalError(message);
    else {
      err = new Error(message);
      err.name = name;
    }
    if (typeof rec.stack === 'string' && rec.stack.trim()) {
      err.stack = `${name}: ${message}\n${rec.stack}`;
    }
    return err;
  }
  return new Error(String(dumped));
}

function dumpAndDisposeError(
  ctx: QuickJSContext,
  errHandle: QuickJSHandle,
  interruptReason: () => string | undefined,
): Error {
  try {
    const dumped = ctx.dump(errHandle);
    const reason =
      interruptReason()
      ?? (typeof (dumped as { message?: unknown } | null)?.message === 'string'
      && (dumped as { message: string }).message === 'interrupted'
        ? 'Query script interrupted after exceeding execution time budget'
        : undefined);
    return reconstructHostError(dumped, reason);
  } finally {
    if (errHandle.alive) errHandle.dispose();
  }
}

function hostJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (typeof val === 'bigint') return Number(val);
    if (val instanceof Uint8Array) return Array.from(val);
    return val;
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createQuickJsWasmScriptRunner(): ScriptRunner {
  const runScriptJson: ScriptRunner['runScriptJson'] = async ({
    api,
    script,
    stepTimeoutMs,
    totalTimeoutMs,
  }) => {
    const effectiveStepMs = Math.max(20, stepTimeoutMs);
    const effectiveTotalMs = Math.max(effectiveStepMs, totalTimeoutMs);

    const engine = await loadQuickJsEngine();
    const { qjs } = await instantiateIsolatedQuickJsModule(engine);
    const rt = qjs.newRuntime();
    rt.setMemoryLimit(QUICKJS_RUNTIME_MEMORY_LIMIT_BYTES);
    rt.setMaxStackSize(QUICKJS_MAX_STACK_SIZE_BYTES);

    const startMs = Date.now();
    const totalDeadline = startMs + effectiveTotalMs;
    let jsStepDeadline = Date.now() + effectiveStepMs;
    let trippedReason: string | undefined;

    rt.setInterruptHandler(() => {
      const now = Date.now();
      if (now >= totalDeadline) {
        trippedReason ??= `Query script timed out after ${Math.round(effectiveTotalMs / 1000)}s total execution limit`;
        return true;
      }
      if (now >= jsStepDeadline) {
        trippedReason ??= `Query script stalled for more than ${effectiveStepMs}ms in a single synchronous JS step`;
        return true;
      }
      return false;
    });

    const ctx = rt.newContext();
    const scheduledTimers = new Map<number, number>();
    const emittedChunks: string[] = [];
    let emittedUtf8Bytes = 0;
    let oversizeBytes: number | null;
    let preludeObjHandle: QuickJSHandle | null = null;
    let fireTimerHandle: QuickJSHandle | null = null;
    let serializeFnHandle: QuickJSHandle | null = null;

    try {
      const hostCallFn = ctx.newFunction(
        '__obelisk_host_call',
        (nameHandle: QuickJSHandle, payloadHandle: QuickJSHandle) => {
          const fnName = ctx.getString(nameHandle);
          const payloadStr = ctx.getString(payloadHandle);

          if (!Object.hasOwn(api, fnName) || typeof api[fnName] !== 'function') {
            return ctx.newString(
              JSON.stringify({
                ok: false,
                name: 'ReferenceError',
                message: `${fnName} is not defined`,
              }),
            );
          }

          let parsedPayload: { args?: unknown[]; undef?: number[] };
          try {
            parsedPayload = JSON.parse(payloadStr) as {
              args?: unknown[];
              undef?: number[];
            };
          } catch (err) {
            return ctx.newString(
              JSON.stringify({
                ok: false,
                name: 'TypeError',
                message: `Malformed bridge arguments: ${(err as Error).message}`,
              }),
            );
          }

          const callArgs = Array.isArray(parsedPayload.args) ? [...parsedPayload.args] : [];
          if (Array.isArray(parsedPayload.undef)) {
            for (const idx of parsedPayload.undef) {
              if (Number.isInteger(idx) && idx >= 0 && idx < callArgs.length) {
                callArgs[idx] = undefined;
              }
            }
          }

          try {
            const targetFn = api[fnName] as (...a: unknown[]) => unknown;
            const result = targetFn(...callArgs);
            jsStepDeadline = Date.now() + effectiveStepMs;
            return ctx.newString(hostJsonStringify({ ok: true, value: result }));
          } catch (err) {
            jsStepDeadline = Date.now() + effectiveStepMs;
            const e = err instanceof Error ? err : new Error(String(err));
            return ctx.newString(
              JSON.stringify({
                ok: false,
                name: e.name || 'Error',
                message: e.message,
              }),
            );
          }
        },
      );
      ctx.setProp(ctx.global, '__obelisk_host_call', hostCallFn);
      hostCallFn.dispose();

      const setTimerFn = ctx.newFunction(
        '__obelisk_set_timer',
        (idHandle: QuickJSHandle, msHandle: QuickJSHandle) => {
          const id = ctx.getNumber(idHandle);
          const ms = ctx.getNumber(msHandle);
          scheduledTimers.set(id, Date.now() + Math.max(0, ms));
        },
      );
      ctx.setProp(ctx.global, '__obelisk_set_timer', setTimerFn);
      setTimerFn.dispose();

      const clearTimerFn = ctx.newFunction(
        '__obelisk_clear_timer',
        (idHandle: QuickJSHandle) => {
          const id = ctx.getNumber(idHandle);
          scheduledTimers.delete(id);
        },
      );
      ctx.setProp(ctx.global, '__obelisk_clear_timer', clearTimerFn);
      clearTimerFn.dispose();

      const emitChunkFn = ctx.newFunction(
        '__obelisk_emit_chunk',
        (chunkHandle: QuickJSHandle) => {
          const chunk = ctx.getString(chunkHandle);
          emittedUtf8Bytes += Buffer.byteLength(chunk, 'utf8');
          if (emittedUtf8Bytes > MAX_QUERY_RESPONSE_BYTES) {
            oversizeBytes = emittedUtf8Bytes;
            return ctx.false;
          }
          emittedChunks.push(chunk);
          return ctx.true;
        },
      );
      ctx.setProp(ctx.global, '__obelisk_emit_chunk', emitChunkFn);
      emitChunkFn.dispose();

      const apiNames = Object.keys(api).filter((k) => typeof api[k] === 'function');
      const preludeEval = ctx.evalCode(buildQuickJsPreludeSource(apiNames), '<prelude>');
      if (preludeEval.error) {
        throw dumpAndDisposeError(ctx, preludeEval.error, () => trippedReason);
      }
      preludeObjHandle = preludeEval.value;
      fireTimerHandle = ctx.getProp(preludeObjHandle, 'fireTimer');
      serializeFnHandle = ctx.getProp(preludeObjHandle, 'serializeResult');

      jsStepDeadline = Date.now() + effectiveStepMs;
      const wrappedScript = `(async () => {\n${script}\n})()`;
      const evalRes = ctx.evalCode(wrappedScript, 'query.js');
      if (evalRes.error) {
        throw dumpAndDisposeError(ctx, evalRes.error, () => trippedReason);
      }

      const promiseHandle = evalRes.value;
      try {
        const drainMicrotasks = () => {
          while (rt.hasPendingJob()) {
            const jobRes = rt.executePendingJobs();
            if (jobRes.error) {
              throw dumpAndDisposeError(ctx, jobRes.error, () => trippedReason);
            }
          }
        };

        drainMicrotasks();

        while (true) {
          const state = ctx.getPromiseState(promiseHandle);
          if (state.type === 'fulfilled') {
            const valHandle = state.value;
            try {
              emittedChunks.length = 0;
              emittedUtf8Bytes = 0;
              oversizeBytes = null;
              const serRes = ctx.callFunction(
                serializeFnHandle,
                ctx.undefined,
                valHandle,
              );
              if (oversizeBytes !== null) {
                if (serRes.error && serRes.error.alive) serRes.error.dispose();
                if (!serRes.error && serRes.value.alive) serRes.value.dispose();
                throw new Error(
                  `Query result (${oversizeBytes} bytes) exceeds 16 MiB response limit; narrow your query with limit, messages(), or snippetTokens`,
                );
              }
              if (serRes.error) {
                throw dumpAndDisposeError(ctx, serRes.error, () => trippedReason);
              }
              if (serRes.value.alive) serRes.value.dispose();
              return emittedChunks.join('');
            } finally {
              if (valHandle.alive) valHandle.dispose();
            }
          }

          if (state.type === 'rejected') {
            throw dumpAndDisposeError(ctx, state.error, () => trippedReason);
          }

          if (scheduledTimers.size === 0) {
            throw new Error(
              'Query script returned an unresolved Promise with no pending timers',
            );
          }

          let earliestId = -1;
          let earliestDue = Infinity;
          for (const [tId, dueMs] of scheduledTimers) {
            if (dueMs < earliestDue) {
              earliestDue = dueMs;
              earliestId = tId;
            }
          }

          const now = Date.now();
          if (earliestDue > totalDeadline) {
            throw new Error(
              `Query script timed out after ${Math.round(effectiveTotalMs / 1000)}s total execution limit`,
            );
          }
          const waitMs = Math.max(0, earliestDue - now);
          if (waitMs > 0) {
            await sleepMs(Math.min(waitMs, Math.max(1, totalDeadline - now)));
          }
          if (Date.now() >= totalDeadline) {
            throw new Error(
              `Query script timed out after ${Math.round(effectiveTotalMs / 1000)}s total execution limit`,
            );
          }

          scheduledTimers.delete(earliestId);
          jsStepDeadline = Date.now() + effectiveStepMs;
          const idHandle = ctx.newNumber(earliestId);
          let timerRes;
          try {
            timerRes = ctx.callFunction(fireTimerHandle, ctx.undefined, idHandle);
          } finally {
            if (idHandle.alive) idHandle.dispose();
          }
          if (timerRes.error) {
            throw dumpAndDisposeError(ctx, timerRes.error, () => trippedReason);
          }
          if (timerRes.value.alive) timerRes.value.dispose();

          drainMicrotasks();
        }
      } finally {
        if (promiseHandle.alive) promiseHandle.dispose();
      }
    } finally {
      scheduledTimers.clear();
      if (serializeFnHandle && serializeFnHandle.alive) serializeFnHandle.dispose();
      if (fireTimerHandle && fireTimerHandle.alive) fireTimerHandle.dispose();
      if (preludeObjHandle && preludeObjHandle.alive) preludeObjHandle.dispose();
      if (ctx.alive) ctx.dispose();
      if (rt.alive) rt.dispose();
    }
  };

  return {
    kind: 'quickjs-wasm',
    runScriptJson,
    async runScript(params) {
      const json = await runScriptJson(params);
      return JSON.parse(json) as unknown;
    },
  };
}
