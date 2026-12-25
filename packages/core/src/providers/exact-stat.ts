// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Lossless 64-bit unsigned filesystem identity (`BigIntStats`) for provider
// cursors and snapshot signatures. Prevents IEEE-754 53-bit `Number` rounding
// collisions on Windows NTFS 64-bit File IDs (`(sequence << 48) | mft_record`)
// when MFT reuse sequence >= 32 (`ino > Number.MAX_SAFE_INTEGER`), while
// keeping `<= 2^53 - 1` cursor strings and JSON signatures byte-identical.

import { fstatSync, statSync, type BigIntStats } from 'node:fs';

export interface ExactFileStats {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
  readonly nlink: number;
  /** Exact unsigned 64-bit decimal device ID. */
  readonly dev: string;
  /** Exact unsigned 64-bit decimal inode / Windows NTFS File ID. */
  readonly ino: string;
  /**
   * Colon-cursor representation: bare decimal when `<= 2^53 - 1`, or `${decimal}u`
   * when `> 2^53 - 1` so exact 64-bit IDs never collide with pre-upgrade untagged
   * IEEE-754 53-bit rounded doubles.
   */
  readonly devCursor: string;
  readonly inoCursor: string;
  /** JSON-safe representation: `number` when `<= 2^53 - 1`, exact decimal `string` above `2^53 - 1`. */
  readonly devJson: number | string;
  readonly inoJson: number | string;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** @internal Exported for tests. */
export interface ExactStatOverridePatch {
  readonly dev?: bigint;
  readonly ino?: bigint;
  readonly mtimeMs?: number;
  readonly ctimeMs?: number;
  readonly birthtimeMs?: number;
}

/** @internal Exported for tests. */
export type ExactStatTestOverride = (target: string | number) => ExactStatOverridePatch | null;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

let activeTestOverride: ExactStatTestOverride | null = null;

/** @internal Exported for tests. */
export function withExactStatOverrideForTests<T>(
  override: ExactStatTestOverride,
  fn: () => T,
): T {
  const previous = activeTestOverride;
  activeTestOverride = override;
  try {
    return fn();
  } finally {
    activeTestOverride = previous;
  }
}

function nsToMillis(ns: bigint): number {
  return Number(ns / 1_000_000_000n) * 1000 + Number(ns % 1_000_000_000n) / 1_000_000;
}

function toSafeJsonUint64(u64: bigint): number | string {
  return u64 <= MAX_SAFE_BIGINT ? Number(u64) : String(u64);
}

function toCursorUint64(u64: bigint): string {
  return u64 <= MAX_SAFE_BIGINT ? String(u64) : `${String(u64)}u`;
}

function toExactFileStats(exact: BigIntStats, target: string | number): ExactFileStats {
  const patch = activeTestOverride ? activeTestOverride(target) : null;
  const dev = BigInt.asUintN(64, patch?.dev ?? exact.dev);
  const ino = BigInt.asUintN(64, patch?.ino ?? exact.ino);
  return {
    size: Number(exact.size),
    mtimeMs: patch?.mtimeMs ?? nsToMillis(exact.mtimeNs),
    ctimeMs: patch?.ctimeMs ?? nsToMillis(exact.ctimeNs),
    birthtimeMs: patch?.birthtimeMs ?? nsToMillis(exact.birthtimeNs),
    nlink: Number(exact.nlink),
    dev: String(dev),
    ino: String(ino),
    devCursor: toCursorUint64(dev),
    inoCursor: toCursorUint64(ino),
    devJson: toSafeJsonUint64(dev),
    inoJson: toSafeJsonUint64(ino),
    isFile: () => exact.isFile(),
    isDirectory: () => exact.isDirectory(),
  };
}

export function exactStatSync(path: string): ExactFileStats {
  return toExactFileStats(statSync(path, { bigint: true }), path);
}

export function exactFstatSync(fd: number): ExactFileStats {
  return toExactFileStats(fstatSync(fd, { bigint: true }), fd);
}

export function isUntaggedUnsafeStatId(stored: string): boolean {
  if (!/^\d+$/.test(stored)) return false;
  if (stored.length < 16) return false;
  return stored.length > 16 || BigInt(stored) > MAX_SAFE_BIGINT;
}

/**
 * Compare a stored cursor device/inode field against a live exact 64-bit decimal string.
 * - Post-upgrade `> 2^53 - 1` cursor IDs carry a trailing `'u'` (`"9288674231451652u"`)
 *   and ALWAYS compare strictly against `exactDec`, even when `allowLegacyRoundedDouble`
 *   is enabled.
 * - Safe integers (`<= 2^53 - 1`, bare decimal) ALWAYS compare strictly against `exactDec`.
 * - Untagged integers `> 2^53 - 1` can only originate from pre-upgrade `String(Number(u64))`
 *   cursors; they fail closed unless `allowLegacyRoundedDouble` is true, in which case they
 *   match iff `String(Number(exactDec)) === stored`.
 */
export function storedStatIdMatches(
  stored: string | number,
  exactDec: string,
  { allowLegacyRoundedDouble = false }: { allowLegacyRoundedDouble?: boolean } = {},
): boolean {
  const storedStr = String(stored);
  if (storedStr.endsWith('u')) {
    const exactStored = storedStr.slice(0, -1);
    return /^\d+$/.test(exactStored) && exactStored === exactDec;
  }
  if (!/^\d+$/.test(storedStr)) return false;
  if (!isUntaggedUnsafeStatId(storedStr)) {
    return storedStr === exactDec;
  }
  if (!allowLegacyRoundedDouble) return false;
  const approx = Number(exactDec);
  return Number.isFinite(approx) && !Number.isSafeInteger(approx) && String(approx) === storedStr;
}
