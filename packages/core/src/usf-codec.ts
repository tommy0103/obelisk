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

import * as zlib from 'node:zlib';

import { canonicalizeUsfJson, computeUsfTurnId } from './usf-hash.ts';
import type { UsfTurn } from './usf-model.ts';

export { canonicalizeUsfJson, computeUsfTurnId };

export type UsfCompressionCodec = 'deflate' | 'zstd';
export type UsfStoredTurnCodec = UsfCompressionCodec | 'deflate+cas' | 'zstd+cas';

const MAX_USF_TURN_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

/** Return `'zstd'` when native `node:zlib` zstd support is available (Node >= 22.15), else `'deflate'`. */
export function preferredUsfCodec(): UsfCompressionCodec {
  return typeof (zlib as Record<string, unknown>).zstdCompressSync === 'function'
    ? 'zstd'
    : 'deflate';
}

/** Compress raw bytes using `'deflate'` or `'zstd'` (Node >= 22.15). */
export function compressUsfBytes(
  raw: Uint8Array,
  codec: UsfCompressionCodec = 'deflate',
): Buffer {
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

/** Decompress a `'deflate'` or `'zstd'` binary BLOB with a bounded output cap. */
export function decompressUsfBytes(
  payload: Uint8Array,
  codec: UsfCompressionCodec,
  maxOutputLength = MAX_USF_TURN_DECOMPRESSED_BYTES,
): Buffer {
  if (codec === 'deflate') {
    return zlib.inflateSync(payload, { maxOutputLength });
  }
  if (codec === 'zstd') {
    const decompress = (zlib as Record<string, unknown>).zstdDecompressSync;
    if (typeof decompress !== 'function') {
      throw new Error('zstd decompression requires Node >= 22.15.0');
    }
    return (
      decompress as (buf: Uint8Array, opts?: { maxOutputLength?: number }) => Buffer
    )(payload, { maxOutputLength });
  }
  throw new RangeError(`Unsupported USF turn compression codec: ${String(codec)}`);
}

/** Compress a `UsfTurn` into a binary BLOB using `deflate` (default) or `zstd`. */
export function encodeUsfTurnPayload(turn: UsfTurn, codec: UsfCompressionCodec = 'deflate'): Buffer {
  const raw = Buffer.from(canonicalizeUsfJson(turn), 'utf8');
  return compressUsfBytes(raw, codec);
}

/** Decompress a binary BLOB stored in `usf_turns` back into a `UsfTurn`. */
export function decodeUsfTurnPayload(
  payload: Uint8Array,
  codec: UsfCompressionCodec,
  maxOutputLength = MAX_USF_TURN_DECOMPRESSED_BYTES,
): UsfTurn {
  const bytes = decompressUsfBytes(payload, codec, maxOutputLength);
  return JSON.parse(bytes.toString('utf8')) as UsfTurn;
}
