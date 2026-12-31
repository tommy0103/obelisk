// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// 4-Layer QuickJS-NG WASM zero-RCE ScriptRunner for `obelisk serve`.
//   - Singleton per-process `WebAssembly.Module` compilation cache (with transient-error recovery)
//   - Per-request ephemeral `WebAssembly.Memory({ initial: 256, maximum: 512 })`
//     (hard 32 MiB WASM linear memory ceiling, discarded immediately after return)
//   - Pure JSON string host bridge (`__obelisk_host_call(name, payloadJson) -> replyJson`,
//     zero object handles crossing the WASM boundary, hidden from user scripts,
//     primordial intrinsics captured before user evaluation)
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
import {
  formatQueryTimeoutDuration,
  MAX_QUERY_RESPONSE_BYTES,
  normalizeQueryTimeouts,
  type ScriptRunner,
} from './script-runner.ts';

/** 256 * 64 KiB = 16 MiB (minimum initial pages declared by QuickJS-NG WASM memory import). */
const QUICKJS_WASM_INITIAL_PAGES = 256;
/** 512 * 64 KiB = 32 MiB hard WebAssembly linear memory ceiling per request. */
const QUICKJS_WASM_MAX_PAGES = 512;
/** 28 MiB QuickJS JS allocator cap inside the 32 MiB WASM linear memory envelope. */
const QUICKJS_RUNTIME_MEMORY_LIMIT_BYTES = 28 * 1024 * 1024;
/**
 * 192 KiB QuickJS evaluation stack ceiling — small enough to trip QuickJS's own
 * JS `RangeError` stack guard cleanly before overflowing V8's host WASM call stack.
 */
const QUICKJS_MAX_STACK_SIZE_BYTES = 192 * 1024;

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

export interface QuickJsWasmRunnerOptions {
  readonly readWasmBytes?: (wasmPath: string) => ArrayBufferView | ArrayBuffer;
}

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

async function loadQuickJsEngineUncached(
  readWasmBytes: (wasmPath: string) => ArrayBufferView | ArrayBuffer,
): Promise<LoadedQuickJsEngine> {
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
    const compiledModule = new HostWebAssembly.Module(readWasmBytes(wasmPath));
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
  const unwrappedVariant =
    (variantMod as unknown as { default?: { default?: QuickJSSyncVariant } | QuickJSSyncVariant })
      .default && 'importFFI' in (variantMod as unknown as { default: object }).default
      ? (variantMod as unknown as { default: QuickJSSyncVariant }).default
      : (variantMod as unknown as { default: { default: QuickJSSyncVariant } }).default.default;
  const unwrappedEmscripten =
    typeof (emscriptenMod as unknown as { default?: unknown }).default === 'function'
      ? (emscriptenMod as unknown as { default: (m?: Record<string, unknown>) => Promise<unknown> })
          .default
      : (
          emscriptenMod as unknown as {
            default: { default: (m?: Record<string, unknown>) => Promise<unknown> };
          }
        ).default.default;
  const compiledModule = new HostWebAssembly.Module(readWasmBytes(wasmPath));
  return {
    compiledModule,
    baseVariant: unwrappedVariant,
    quickJsRawLoader: unwrappedEmscripten,
    newQuickJSWASMModuleFromVariant: coreMod.newQuickJSWASMModuleFromVariant,
  };
}

function createQuickJsEngineLoader(
  readWasmBytes: (wasmPath: string) => ArrayBufferView | ArrayBuffer = readFileSync,
): () => Promise<LoadedQuickJsEngine> {
  let cachedPromise: Promise<LoadedQuickJsEngine> | null = null;
  return () => {
    if (cachedPromise !== null) return cachedPromise;
    const loading = loadQuickJsEngineUncached(readWasmBytes).catch((err: unknown) => {
      if (cachedPromise === loading) {
        cachedPromise = null;
      }
      throw err;
    });
    cachedPromise = loading;
    return loading;
  };
}

const defaultEngineLoader = createQuickJsEngineLoader();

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
  const {
    Object: PObject,
    Array: PArray,
    Function: PFunction,
    Set: PSet,
    Map: PMap,
    Number: PNumber,
    String: PString,
    Boolean: PBoolean,
    Date: PDate,
    Math: PMath,
    JSON: PJSON,
    Reflect: PReflect,
    Error: PError,
    TypeError: PTypeError,
    RangeError: PRangeError,
    SyntaxError: PSyntaxError,
    ReferenceError: PReferenceError,
    URIError: PURIError,
    EvalError: PEvalError,
  } = globalThis;

  const ObjectKeys = PObject.keys;
  const ObjectCreate = PObject.create;
  const ObjectHasOwn = PObject.hasOwn;
  const ObjectGetPrototypeOf = PObject.getPrototypeOf;
  const ObjectGetOwnPropertyNames = PObject.getOwnPropertyNames;
  const ObjectGetOwnPropertyDescriptor = PObject.getOwnPropertyDescriptor;
  const ArrayIsArray = PArray.isArray;
  const NumberIsFinite = PNumber.isFinite;
  const MathMin = PMath.min;
  const MathMax = PMath.max;
  const MathFloor = PMath.floor;
  const JSONStringify = PJSON.stringify;
  const JSONParse = PJSON.parse;
  const ReflectApply = PReflect.apply;

  const FunctionCall = PFunction.prototype.call;
  const FunctionBind = PFunction.prototype.bind;
  const bindCall = (fn) => ReflectApply(FunctionBind, FunctionCall, [fn]);
  const propIsEnumerable = bindCall(PObject.prototype.propertyIsEnumerable);
  const arraySlice = bindCall(PArray.prototype.slice);
  const arrayPush = bindCall(PArray.prototype.push);
  const strSlice = bindCall(PString.prototype.slice);
  const strCharCodeAt = bindCall(PString.prototype.charCodeAt);
  const numValueOf = bindCall(PNumber.prototype.valueOf);
  const strValueOf = bindCall(PString.prototype.valueOf);
  const boolValueOf = bindCall(PBoolean.prototype.valueOf);
  const dateToJson = bindCall(PDate.prototype.toJSON);
  const setAdd = bindCall(PSet.prototype.add);
  const setHas = bindCall(PSet.prototype.has);
  const setDelete = bindCall(PSet.prototype.delete);
  const mapGet = bindCall(PMap.prototype.get);
  const mapSet = bindCall(PMap.prototype.set);
  const mapDelete = bindCall(PMap.prototype.delete);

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

  const timerCallbacks = new PMap();
  let nextTimerId = 1;
  globalThis.setTimeout = function setTimeout(cb, delayMs, ...timerArgs) {
    if (typeof cb !== 'function') {
      throw new PTypeError('setTimeout callback must be a function');
    }
    const id = nextTimerId++;
    const numDelay = PNumber(delayMs);
    const ms = NumberIsFinite(numDelay) ? MathMax(0, MathFloor(numDelay)) : 0;
    mapSet(timerCallbacks, id, () => ReflectApply(cb, undefined, timerArgs));
    hostScheduleTimer(id, ms);
    return id;
  };
  globalThis.clearTimeout = function clearTimeout(id) {
    const numId = PNumber(id);
    if (mapDelete(timerCallbacks, numId)) {
      hostCancelTimer(numId);
    }
  };

  const errorConstructors = ObjectCreate(null);
  errorConstructors.Error = PError;
  errorConstructors.TypeError = PTypeError;
  errorConstructors.RangeError = PRangeError;
  errorConstructors.SyntaxError = PSyntaxError;
  errorConstructors.ReferenceError = PReferenceError;
  errorConstructors.URIError = PURIError;
  errorConstructors.EvalError = PEvalError;

  const makeSet = (items) => {
    const s = new PSet();
    for (let i = 0; i < items.length; i++) setAdd(s, items[i]);
    return s;
  };

  const genProto = ObjectGetPrototypeOf(function* () {});
  const asyncGenProto = ObjectGetPrototypeOf(async function* () {});
  const intrinsicProtoInitialProps = new PMap();
  const seedProtos = [PObject.prototype, PFunction.prototype, genProto, asyncGenProto];
  for (let i = 0; i < seedProtos.length; i++) {
    mapSet(
      intrinsicProtoInitialProps,
      seedProtos[i],
      makeSet(ObjectGetOwnPropertyNames(seedProtos[i])),
    );
  }

  const allowedOptionSets = new PMap();
  const allowedOptionLists = new PMap();
  const allowedOptionSuffixes = new PMap();
  const contractHelperNames = ObjectKeys(cfg.contractOptions);
  for (let i = 0; i < contractHelperNames.length; i++) {
    const hName = contractHelperNames[i];
    const list = cfg.contractOptions[hName];
    mapSet(allowedOptionLists, hName, list);
    mapSet(allowedOptionSets, hName, makeSet(list));
    let joined = '';
    for (let j = 0; j < list.length; j++) {
      joined += (j > 0 ? ', ' : '') + list[j];
    }
    mapSet(allowedOptionSuffixes, hName, joined ? ' (supported: ' + joined + ')' : '');
  }

  const callableMetadataNames = makeSet(['name', 'length', 'prototype', 'arguments', 'caller']);
  const optsAtSecondArg = makeSet(['search', 'context', 'trace', 'thread', 'fileHistory', 'raw']);
  const optsAtFirstArg = makeSet([
    'messages', 'subagents', 'workflows', 'failures',
    'sessions', 'recent', 'summaries', 'memories', 'overview',
  ]);
  const attuneObjectArg = makeSet(['remember', 'forget']);
  const attuneKeys = ['path', 'session_id', 'message_start', 'message_end', 'summary', 'project', 'anchors', 'id', 'reason'];

  function unwrapBoxedPrimitive(obj) {
    try { return numValueOf(obj); } catch {}
    try { return strValueOf(obj); } catch {}
    try { return boolValueOf(obj); } catch {}
    return obj;
  }

  function collectOptionNames(opts) {
    const names = [];
    const visited = new PSet();
    for (let owner = opts; owner !== null; owner = ObjectGetPrototypeOf(owner)) {
      if (setHas(visited, owner)) {
        throw new PTypeError('Query options have a cyclic prototype chain');
      }
      setAdd(visited, owner);
      const ctorDesc = ObjectGetOwnPropertyDescriptor(owner, 'constructor');
      const ctor = ctorDesc ? ctorDesc.value : undefined;
      const isCtorProto =
        owner !== opts
        && typeof ctor === 'function'
        && ObjectGetOwnPropertyDescriptor(ctor, 'prototype')?.value === owner;
      const intrinsicNames = isCtorProto ? mapGet(intrinsicProtoInitialProps, owner) : undefined;
      const propNames = ObjectGetOwnPropertyNames(owner);
      for (let i = 0; i < propNames.length; i++) {
        const propName = propNames[i];
        if (isCtorProto && propName === 'constructor') continue;
        const isMeta =
          (intrinsicNames !== undefined && setHas(intrinsicNames, propName))
          || (typeof owner === 'function' && setHas(callableMetadataNames, propName));
        if (isMeta && !propIsEnumerable(owner, propName)) continue;
        arrayPush(names, propName);
      }
    }
    return names;
  }

  function sanitizeContractOptions(helperName, rawOpts) {
    if (helperName === 'messages') {
      if (!rawOpts || typeof rawOpts !== 'object' || ArrayIsArray(rawOpts)) {
        throw new PTypeError("messages() requires uuid, around, or sessionId; see help('messages')");
      }
    }
    if (rawOpts === undefined || rawOpts === null) {
      return { value: rawOpts, undefOptKeys: null };
    }
    if (typeof rawOpts !== 'object' && typeof rawOpts !== 'function') {
      return { value: rawOpts, undefOptKeys: null };
    }
    const suffix = mapGet(allowedOptionSuffixes, helperName) || '';
    if (ArrayIsArray(rawOpts)) {
      throw new PTypeError(
        helperName + "() does not support array options" + suffix + "; see help('" + helperName + "') for supported options",
      );
    }
    const allowedList = mapGet(allowedOptionLists, helperName) || [];
    const allowedSet = mapGet(allowedOptionSets, helperName);
    const foundNames = collectOptionNames(rawOpts);
    for (let i = 0; i < foundNames.length; i++) {
      const k = foundNames[i];
      if (!allowedSet || !setHas(allowedSet, k)) {
        const keySuffix = suffix || ' (takes no options)';
        throw new PTypeError(
          helperName + "() does not support option " + k + keySuffix + "; see help('" + helperName + "') for supported options",
        );
      }
    }
    const plain = ObjectCreate(null);
    const undefOptKeys = [];
    for (let i = 0; i < allowedList.length; i++) {
      const k = allowedList[i];
      if (k in rawOpts) {
        const v = rawOpts[k];
        if (v === undefined) {
          arrayPush(undefOptKeys, k);
        } else {
          plain[k] = v;
        }
      }
    }
    return {
      value: plain,
      undefOptKeys: undefOptKeys.length > 0 ? undefOptKeys : null,
    };
  }

  function sanitizeAttuneObject(rawObj) {
    if (rawObj === undefined || rawObj === null) return rawObj;
    if (typeof rawObj !== 'object' && typeof rawObj !== 'function') return rawObj;
    if (ArrayIsArray(rawObj)) return rawObj;
    const plain = ObjectCreate(null);
    const own = ObjectKeys(rawObj);
    for (let i = 0; i < own.length; i++) {
      const k = own[i];
      plain[k] = rawObj[k];
    }
    for (let i = 0; i < attuneKeys.length; i++) {
      const k = attuneKeys[i];
      if (!(k in plain) && k in rawObj) {
        plain[k] = rawObj[k];
      }
    }
    return plain;
  }

  function prepareBridgeValue(val, key) {
    if (val !== null && typeof val === 'object') {
      try { return dateToJson(val); } catch {}
      if (ObjectHasOwn(val, 'toJSON') && typeof val.toJSON === 'function') {
        val = ReflectApply(val.toJSON, val, [key]);
      }
      if (val !== null && typeof val === 'object') {
        val = unwrapBoxedPrimitive(val);
      }
    }
    return val;
  }

  function safeBridgeStringify(rootVal) {
    const seen = new PSet();
    const encode = (raw, key, isEnvelope) => {
      const val = isEnvelope ? raw : prepareBridgeValue(raw, key);
      if (val === null || val === undefined || typeof val === 'function' || typeof val === 'symbol') {
        return 'null';
      }
      if (typeof val === 'boolean') return val ? 'true' : 'false';
      if (typeof val === 'number') return NumberIsFinite(val) ? PString(val) : 'null';
      if (typeof val === 'bigint') throw new PTypeError('Do not know how to serialize a BigInt');
      if (typeof val === 'string') return JSONStringify(val);
      if (setHas(seen, val)) throw new PTypeError('Converting circular structure to JSON');
      setAdd(seen, val);
      try {
        if (ArrayIsArray(val)) {
          let out = '[';
          for (let i = 0; i < val.length; i++) {
            if (i > 0) out += ',';
            out += encode(val[i], PString(i), false);
          }
          return out + ']';
        }
        const keys = ObjectKeys(val);
        let out = '{';
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const propVal = isEnvelope ? val[k] : prepareBridgeValue(val[k], k);
          if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
            continue;
          }
          if (!first) out += ',';
          first = false;
          out += JSONStringify(k) + ':' + encode(propVal, k, false);
        }
        return out + '}';
      } finally {
        setDelete(seen, val);
      }
    };
    return encode(rootVal, '', true);
  }

  for (let idx = 0; idx < cfg.apiNames.length; idx++) {
    const fnName = cfg.apiNames[idx];
    globalThis[fnName] = function (...rawArgs) {
      const args = arraySlice(rawArgs, 0);
      const undefKeys = [];
      if (setHas(optsAtSecondArg, fnName) && args.length >= 2) {
        const sanitized = sanitizeContractOptions(fnName, args[1]);
        args[1] = sanitized.value;
        if (sanitized.undefOptKeys) arrayPush(undefKeys, [1, sanitized.undefOptKeys]);
      } else if (
        setHas(optsAtFirstArg, fnName)
        && args.length >= 1
        && (fnName === 'messages'
          ? typeof args[0] !== 'string'
          : args[0] !== null && (typeof args[0] === 'object' || typeof args[0] === 'function'))
      ) {
        const sanitized = sanitizeContractOptions(fnName, args[0]);
        args[0] = sanitized.value;
        if (sanitized.undefOptKeys) arrayPush(undefKeys, [0, sanitized.undefOptKeys]);
      } else if (setHas(attuneObjectArg, fnName) && args.length >= 1) {
        args[0] = sanitizeAttuneObject(args[0]);
      }

      const undef = [];
      for (let i = 0; i < args.length; i++) {
        if (args[i] === undefined) arrayPush(undef, i);
      }

      const envelope = ObjectCreate(null);
      envelope.args = args;
      envelope.undef = undef;
      if (undefKeys.length > 0) envelope.undefKeys = undefKeys;

      const replyJson = hostCall(fnName, safeBridgeStringify(envelope));
      const reply = JSONParse(replyJson);
      if (!reply.ok) {
        const Ctor = errorConstructors[reply.name] || PError;
        throw new Ctor(reply.message);
      }
      return reply.value;
    };
  }

  const STR_CHUNK = 32768;
  function emitChunkChecked(chunk) {
    if (hostEmitChunk(chunk) === false) {
      throw new PRangeError('Query result exceeds 16 MiB response limit');
    }
  }

  function emitJsonString(str) {
    emitChunkChecked('"');
    for (let off = 0; off < str.length; ) {
      let end = MathMin(str.length, off + STR_CHUNK);
      if (end < str.length) {
        const hi = strCharCodeAt(str, end - 1);
        if (hi >= 0xd800 && hi <= 0xdbff) {
          const lo = strCharCodeAt(str, end);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            end += 1;
          }
        }
      }
      const esc = JSONStringify(strSlice(str, off, end));
      emitChunkChecked(strSlice(esc, 1, -1));
      off = end;
    }
    emitChunkChecked('"');
  }

  function prepareJsonValue(val, key) {
    if (val !== null && (typeof val === 'object' || typeof val === 'function')) {
      const toJsonFn = val.toJSON;
      if (typeof toJsonFn === 'function') {
        val = ReflectApply(toJsonFn, val, [key]);
      }
    }
    if (val !== null && typeof val === 'object') {
      val = unwrapBoxedPrimitive(val);
    }
    return val;
  }

  function emitPreparedJsonValue(val, seen) {
    if (val === null || val === undefined || typeof val === 'function' || typeof val === 'symbol') {
      emitChunkChecked('null');
      return;
    }
    if (typeof val === 'boolean') {
      emitChunkChecked(val ? 'true' : 'false');
      return;
    }
    if (typeof val === 'number') {
      emitChunkChecked(NumberIsFinite(val) ? PString(val) : 'null');
      return;
    }
    if (typeof val === 'bigint') {
      throw new PTypeError('Do not know how to serialize a BigInt');
    }
    if (typeof val === 'string') {
      emitJsonString(val);
      return;
    }
    if (setHas(seen, val)) {
      throw new PTypeError('Converting circular structure to JSON');
    }
    setAdd(seen, val);
    try {
      if (ArrayIsArray(val)) {
        emitChunkChecked('[');
        for (let i = 0; i < val.length; i++) {
          if (i > 0) emitChunkChecked(',');
          emitPreparedJsonValue(prepareJsonValue(val[i], PString(i)), seen);
        }
        emitChunkChecked(']');
      } else {
        emitChunkChecked('{');
        const keys = ObjectKeys(val);
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const propVal = prepareJsonValue(val[k], k);
          if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
            continue;
          }
          if (!first) emitChunkChecked(',');
          first = false;
          emitJsonString(k);
          emitChunkChecked(':');
          emitPreparedJsonValue(propVal, seen);
        }
        emitChunkChecked('}');
      }
    } finally {
      setDelete(seen, val);
    }
  }

  return {
    fireTimer(id) {
      const cb = mapGet(timerCallbacks, id);
      if (!cb) return;
      mapDelete(timerCallbacks, id);
      cb();
    },
    serializeResult(v) {
      emitPreparedJsonValue(prepareJsonValue(v, ''), new PSet());
    },
  };
})()`;
}

function reconstructHostError(dumped: unknown, timedOutMessage?: string): Error {
  if (timedOutMessage) {
    return new Error(timedOutMessage);
  }
  if (dumped === null) {
    const err = new Error('QuickJS WASM sandbox out of memory (32 MiB limit exceeded)');
    err.name = 'InternalError';
    return err;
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
    try {
      if (errHandle.alive) errHandle.dispose();
    } catch {
      // Ignore disposal failure after OOM or runtime abort.
    }
  }
}

function safeDispose(target: { readonly alive: boolean; dispose(): void } | null): void {
  if (!target) return;
  try {
    if (target.alive) target.dispose();
  } catch {
    // Ephemeral WASM instance is discarded immediately on request completion;
    // never let a C GC-list assertion after OOM overwrite the primary error/result.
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

export function createQuickJsWasmScriptRunner(
  options?: QuickJsWasmRunnerOptions,
): ScriptRunner {
  const loadEngine = options?.readWasmBytes
    ? createQuickJsEngineLoader(options.readWasmBytes)
    : defaultEngineLoader;

  const runScriptJson: ScriptRunner['runScriptJson'] = async ({
    api,
    script,
    stepTimeoutMs,
    totalTimeoutMs,
    onScriptStart,
  }) => {
    const { stepTimeoutMs: effectiveStepMs, totalTimeoutMs: effectiveTotalMs } =
      normalizeQueryTimeouts({
        stepTimeoutMs,
        totalTimeoutMs,
        minTimeoutMs: 20,
      });

    const engine = await loadEngine();
    const { qjs } = await instantiateIsolatedQuickJsModule(engine);
    const rt = qjs.newRuntime();
    rt.setMemoryLimit(QUICKJS_RUNTIME_MEMORY_LIMIT_BYTES);
    rt.setMaxStackSize(QUICKJS_MAX_STACK_SIZE_BYTES);

    const startMs = Date.now();
    const totalDeadline = startMs + effectiveTotalMs;
    let jsStepDeadline = Date.now() + effectiveStepMs;
    let trippedReason: string | undefined;

    const totalTimeoutLabel = formatQueryTimeoutDuration(effectiveTotalMs);

    rt.setInterruptHandler(() => {
      const now = Date.now();
      if (now >= totalDeadline) {
        trippedReason ??= `Query script timed out after ${totalTimeoutLabel} total execution limit`;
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

          let parsedPayload: {
            args?: unknown[];
            undef?: number[];
            undefKeys?: [number, string[]][];
          };
          try {
            parsedPayload = JSON.parse(payloadStr) as {
              args?: unknown[];
              undef?: number[];
              undefKeys?: [number, string[]][];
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
          if (Array.isArray(parsedPayload.undefKeys)) {
            for (const entry of parsedPayload.undefKeys) {
              if (!Array.isArray(entry) || entry.length !== 2) continue;
              const [argIdx, keys] = entry;
              if (
                Number.isInteger(argIdx)
                && argIdx >= 0
                && argIdx < callArgs.length
                && callArgs[argIdx] !== null
                && typeof callArgs[argIdx] === 'object'
                && Array.isArray(keys)
              ) {
                const targetObj = callArgs[argIdx] as Record<string, unknown>;
                for (const k of keys) {
                  if (typeof k === 'string') targetObj[k] = undefined;
                }
              }
            }
          }

          try {
            const targetFn = api[fnName] as (...a: unknown[]) => unknown;
            const result = targetFn(...callArgs);
            jsStepDeadline = Date.now() + effectiveStepMs;
            const replyJson = hostJsonStringify({ ok: true, value: result });
            const replyBytes = Buffer.byteLength(replyJson, 'utf8');
            if (replyBytes > MAX_QUERY_RESPONSE_BYTES) {
              return ctx.newString(
                JSON.stringify({
                  ok: false,
                  name: 'RangeError',
                  message: `${fnName}() result (${replyBytes} bytes) exceeds 16 MiB bridge limit; narrow your query with limit, messages(), or snippetTokens`,
                }),
              );
            }
            try {
              return ctx.newString(replyJson);
            } catch {
              return ctx.newString(
                JSON.stringify({
                  ok: false,
                  name: 'RangeError',
                  message: `${fnName}() result (${replyBytes} bytes) exhausted QuickJS 32 MiB WASM memory; narrow your query with limit, messages(), or snippetTokens`,
                }),
              );
            }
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
          if (!Number.isFinite(id)) return;
          const clampedMs = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
          scheduledTimers.set(id, Date.now() + clampedMs);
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

      onScriptStart?.();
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
                if (serRes.error) safeDispose(serRes.error);
                else safeDispose(serRes.value);
                throw new Error(
                  `Query result (${oversizeBytes} bytes) exceeds 16 MiB response limit; narrow your query with limit, messages(), or snippetTokens`,
                );
              }
              if (serRes.error) {
                throw dumpAndDisposeError(ctx, serRes.error, () => trippedReason);
              }
              safeDispose(serRes.value);
              return emittedChunks.join('');
            } finally {
              safeDispose(valHandle);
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
              `Query script timed out after ${totalTimeoutLabel} total execution limit`,
            );
          }
          const waitMs = Math.max(0, earliestDue - now);
          if (waitMs > 0) {
            await sleepMs(Math.min(waitMs, Math.max(1, totalDeadline - now)));
          }
          if (Date.now() >= totalDeadline) {
            throw new Error(
              `Query script timed out after ${totalTimeoutLabel} total execution limit`,
            );
          }

          scheduledTimers.delete(earliestId);
          jsStepDeadline = Date.now() + effectiveStepMs;
          const idHandle = ctx.newNumber(earliestId);
          let timerRes;
          try {
            timerRes = ctx.callFunction(fireTimerHandle, ctx.undefined, idHandle);
          } finally {
            safeDispose(idHandle);
          }
          if (timerRes.error) {
            throw dumpAndDisposeError(ctx, timerRes.error, () => trippedReason);
          }
          safeDispose(timerRes.value);

          drainMicrotasks();
        }
      } finally {
        safeDispose(promiseHandle);
      }
    } finally {
      scheduledTimers.clear();
      safeDispose(serializeFnHandle);
      safeDispose(fireTimerHandle);
      safeDispose(preludeObjHandle);
      safeDispose(ctx);
      safeDispose(rt);
    }
  };

  return {
    kind: 'quickjs-wasm',
    async warmup() {
      await loadEngine();
    },
    runScriptJson,
    async runScript(params) {
      const json = await runScriptJson(params);
      return JSON.parse(json) as unknown;
    },
  };
}
