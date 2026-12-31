// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Runtime-agnostic RFC 8785 (JSON Canonicalization Scheme), synchronous FIPS 180-4
// SHA-256, and USF v1 content-addressed turn digests (`lt1_<sha256>` / `pt1_<sha256>`).
// Zero `node:*` imports so `@obelisk/core/usf-interop` bundles directly in browsers.

import type { UsfItem, UsfProfile } from './usf-model.ts';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const UTF8_ENCODER = new TextEncoder();
const HASH_TEXT_FLUSH_CHARS = 32 * 1024;

class Sha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly block = new Uint8Array(64);
  private readonly blockView = new DataView(this.block.buffer);
  private readonly w = new Uint32Array(64);
  private blockLength = 0;
  private lengthBytes = 0;

  update(text: string): void {
    const bytes = UTF8_ENCODER.encode(text);
    this.lengthBytes += bytes.length;
    let offset = 0;
    if (this.blockLength > 0) {
      offset = Math.min(64 - this.blockLength, bytes.length);
      this.block.set(bytes.subarray(0, offset), this.blockLength);
      this.blockLength += offset;
      if (this.blockLength < 64) return;
      this.compress(this.blockView, 0);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    while (offset + 64 <= bytes.length) {
      this.compress(view, offset);
      offset += 64;
    }
    this.blockLength = bytes.length - offset;
    if (this.blockLength) this.block.set(bytes.subarray(offset));
  }

  private compress(view: DataView, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const w2 = w[i - 2];
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }

  digestHex(): string {
    const totalBytes = this.lengthBytes;
    this.block[this.blockLength] = 0x80;
    if (this.blockLength >= 56) {
      this.block.fill(0, this.blockLength + 1);
      this.compress(this.blockView, 0);
      this.block.fill(0, 0, 56);
    } else {
      this.block.fill(0, this.blockLength + 1, 56);
    }
    this.blockView.setUint32(56, Math.floor(totalBytes / 0x20000000), false);
    this.blockView.setUint32(60, (totalBytes % 0x20000000) * 8, false);
    this.compress(this.blockView, 0);

    return (
      this.h0.toString(16).padStart(8, '0')
      + this.h1.toString(16).padStart(8, '0')
      + this.h2.toString(16).padStart(8, '0')
      + this.h3.toString(16).padStart(8, '0')
      + this.h4.toString(16).padStart(8, '0')
      + this.h5.toString(16).padStart(8, '0')
      + this.h6.toString(16).padStart(8, '0')
      + this.h7.toString(16).padStart(8, '0')
    );
  }
}

/** Compute lowercase 64-character hexadecimal SHA-256 of UTF-8 text (FIPS 180-4). */
export function sha256Hex(text: string): string {
  const hasher = new Sha256();
  hasher.update(text);
  return hasher.digestHex();
}

function serializeJcs(value: unknown, ancestors: Set<object>, emit: (chunk: string) => void): void {
  if (value === null) {
    emit('null');
    return;
  }
  if (typeof value === 'boolean') {
    emit(value ? 'true' : 'false');
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Non-finite number ${String(value)} cannot be canonicalized under RFC 8785 JCS`);
    }
    emit(Object.is(value, -0) ? '0' : JSON.stringify(value));
    return;
  }
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) {
      throw new TypeError('String containing a lone UTF-16 surrogate is not well-formed Unicode JSON');
    }
    emit(JSON.stringify(value));
    return;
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
      emit('[');
      for (let i = 0; i < value.length; i++) {
        const entry = value[i];
        if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
          throw new TypeError(`Array element at index ${i} is not a JSON value`);
        }
        if (i > 0) emit(',');
        serializeJcs(entry, ancestors, emit);
      }
      emit(']');
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError('Non-plain object instance is not a JSON object');
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    emit('{');
    let first = true;
    for (const key of keys) {
      const memberValue = record[key];
      if (memberValue === undefined) continue;
      if (LONE_SURROGATE.test(key)) {
        throw new TypeError('Object key containing a lone UTF-16 surrogate is not well-formed Unicode JSON');
      }
      if (!first) emit(',');
      first = false;
      emit(JSON.stringify(key));
      emit(':');
      serializeJcs(memberValue, ancestors, emit);
    }
    emit('}');
  } finally {
    ancestors.delete(value);
  }
}

/** Serialize any JSON-compatible value into deterministic RFC 8785 JCS text. */
export function canonicalizeUsfJson(value: unknown): string {
  const chunks: string[] = [];
  serializeJcs(value, new Set<object>(), (chunk) => { chunks.push(chunk); });
  return chunks.join('');
}

/** Compute the content-addressed turn identifier (`lt1_<sha256>` or `pt1_<sha256>`). */
export function computeUsfTurnId(
  turn: { readonly items: readonly UsfItem[]; readonly duration_ms?: number },
  profile: UsfProfile = 'local',
): string {
  const material = turn.duration_ms !== undefined
    ? { duration_ms: turn.duration_ms, items: turn.items }
    : { items: turn.items };
  const hasher = new Sha256();
  // Batch complete JCS tokens so a UTF-16 surrogate pair never straddles encodes.
  let pending = '';
  serializeJcs(material, new Set<object>(), (chunk) => {
    pending += chunk;
    if (pending.length >= HASH_TEXT_FLUSH_CHARS) {
      hasher.update(pending);
      pending = '';
    }
  });
  if (pending) hasher.update(pending);
  const digest = hasher.digestHex();
  return `${profile === 'published' ? 'pt1' : 'lt1'}_${digest}`;
}
