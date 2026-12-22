// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// RFC 8785 (JSON Canonicalization Scheme) serialization, deterministic content-
// addressed turn digests (`lt1_<sha256>` / `pt1_<sha256>`), and lossless binary
// turn payload compression (`deflate` default + runtime-detected `zstd`).
//
// Namespace import on `node:zlib` is deliberate: `packages/cli` supports
// Node >= 22.13.0, whereas `zstdCompressSync` / `zstdDecompressSync` landed in
// Node 22.15.0. Avoiding top-level named imports keeps module linking valid on
// Node 22.13–22.14 while using native C zstd whenever available (Node >= 22.15
// and Electron 43 / Node 24).

import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';

import type { UsfItem, UsfProfile, UsfTurn } from './usf.ts';

export type UsfCompressionCodec = 'deflate' | 'zstd';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeJcs(value: unknown, ancestors: Set<object>): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite number ${String(value)} cannot be canonicalized under RFC 8785 JCS`);
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) {
      throw new TypeError('String containing a lone UTF-16 surrogate is not well-formed Unicode JSON');
    }
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new TypeError(`Unsupported non-JSON value of type ${typeof value}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError('Cyclic object cannot be canonicalized as JSON');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const elements: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const entry = value[i];
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
          throw new TypeError(`Array element at index ${i} is not a JSON value`);
        }
        elements.push(serializeJcs(entry, ancestors));
      }
      return `[${elements.join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('Non-plain object instance is not a JSON object');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const members: string[] = [];
    for (const key of keys) {
      const memberValue = record[key];
      if (memberValue === undefined) continue;
      if (LONE_SURROGATE.test(key)) {
        throw new TypeError('Object key containing a lone UTF-16 surrogate is not well-formed Unicode JSON');
      }
      members.push(`${JSON.stringify(key)}:${serializeJcs(memberValue, ancestors)}`);
    }
    return `{${members.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/** Serialize any JSON-compatible value into deterministic RFC 8785 JCS text. */
export function canonicalizeUsfJson(value: unknown): string {
  return serializeJcs(value, new Set<object>());
}

/** Compute the content-addressed turn identifier (`lt1_<sha256>` or `pt1_<sha256>`). */
export function computeUsfTurnId(
  turn: { readonly items: readonly UsfItem[]; readonly duration_ms?: number },
  profile: UsfProfile = 'local',
): string {
  const material = turn.duration_ms !== undefined
    ? { duration_ms: turn.duration_ms, items: turn.items }
    : { items: turn.items };
  const digest = createHash('sha256').update(canonicalizeUsfJson(material), 'utf8').digest('hex');
  return `${profile === 'published' ? 'pt1' : 'lt1'}_${digest}`;
}

/** Compress a `UsfTurn` into a binary BLOB using `deflate` (default) or `zstd`. */
export function encodeUsfTurnPayload(turn: UsfTurn, codec: UsfCompressionCodec = 'deflate'): Buffer {
  const raw = Buffer.from(canonicalizeUsfJson(turn), 'utf8');
  if (codec === 'deflate') {
    return zlib.deflateSync(raw);
  }
  if (codec === 'zstd') {
    const compress = (zlib as Record<string, unknown>).zstdCompressSync;
    if (typeof compress !== 'function') {
      throw new Error("zstd compression requires Node >= 22.15.0; use default 'deflate' codec on older runtimes");
    }
    return (compress as (buf: Uint8Array) => Buffer)(raw);
  }
  throw new RangeError(`Unsupported USF turn compression codec: ${String(codec)}`);
}

/** Decompress a binary BLOB stored in `usf_turns` back into a `UsfTurn`. */
export function decodeUsfTurnPayload(payload: Uint8Array, codec: UsfCompressionCodec): UsfTurn {
  let bytes: Buffer;
  if (codec === 'deflate') {
    bytes = zlib.inflateSync(payload);
  } else if (codec === 'zstd') {
    const decompress = (zlib as Record<string, unknown>).zstdDecompressSync;
    if (typeof decompress !== 'function') {
      throw new Error('zstd decompression requires Node >= 22.15.0');
    }
    bytes = (decompress as (buf: Uint8Array) => Buffer)(payload);
  } else {
    throw new RangeError(`Unsupported USF turn compression codec: ${String(codec)}`);
  }
  return JSON.parse(bytes.toString('utf8')) as UsfTurn;
}
