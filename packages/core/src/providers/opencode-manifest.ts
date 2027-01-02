// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import type { Cursor } from './types.ts';

export const digest = (value: unknown): string => createHash('sha256')
  .update(JSON.stringify(value)).digest('hex');

export interface StoreObservation {
  /** Physical DB identity plus relevant SQL schema; WAL generation is not DB identity. */
  identity: string;
  stamp: string;
  schema: string;
}

export interface OpencodeCursorState {
  manifest: string;
  revision: number;
  store: StoreObservation;
  fingerprint: string;
}

export function storePhysicalState(dbPath: string): { identity: string; stamp: string } {
  const main = statSync(dbPath, { bigint: true });
  let wal;
  try { wal = statSync(`${dbPath}-wal`, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const fields = (s: typeof main | undefined) => s === undefined ? null :
    [s.dev, s.ino, s.birthtimeNs, s.mtimeNs, s.ctimeNs, s.size].map(String);
  return {
    identity: digest([String(main.dev), String(main.ino), String(main.birthtimeNs)]),
    stamp: digest([fields(main), fields(wal)]),
  };
}

const SQLITE_CHANGE_COUNTER_OFFSET = 24;
const SQLITE_CHANGE_COUNTER_BYTES = 4;
const SQLITE_WAL_HEADER_BYTES = 32;
const SQLITE_SHM_HEADER_HALF_BYTES = 48;
const SQLITE_SHM_HEADER_BYTES = SQLITE_SHM_HEADER_HALF_BYTES * 2;

function readFixedSlice(path: string, offset: number, length: number): Buffer | 'missing' | 'invalid' {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
      if (n <= 0) return 'invalid';
      totalRead += n;
    }
    return buf;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'invalid';
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Descriptor close failure after read does not affect the bytes already read.
      }
    }
  }
}

/**
 * Snapshot validation token for process-local read caches. Combines filesystem
 * physical state with SQLite's main-DB change counter (offset 24..27), WAL
 * header (bytes 0..31 when non-empty), and WAL-index mirrored headers
 * (`-shm` bytes 0..95) so same-tick in-place updates in both rollback-journal
 * and WAL modes (including post-checkpoint WAL reuse) invalidate reliably.
 * Returns null to fail closed whenever files are missing, truncated, unreadable,
 * or mid-commit (torn WalIndexHdr).
 */
export function sourceSnapshotToken(
  dbPath: string,
  physical?: { identity: string; stamp: string },
): string | null {
  let state: { identity: string; stamp: string };
  try {
    state = physical ?? storePhysicalState(dbPath);
  } catch {
    return null;
  }

  const changeCounter = readFixedSlice(dbPath, SQLITE_CHANGE_COUNTER_OFFSET, SQLITE_CHANGE_COUNTER_BYTES);
  if (changeCounter === 'missing' || changeCounter === 'invalid') return null;

  let walSize: bigint | null = null;
  try {
    walSize = statSync(`${dbPath}-wal`, { bigint: true }).size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
  }

  let walHeader: string | null = null;
  if (walSize !== null && walSize > 0n) {
    const wal = readFixedSlice(`${dbPath}-wal`, 0, SQLITE_WAL_HEADER_BYTES);
    if (wal === 'missing' || wal === 'invalid') return null;
    walHeader = wal.toString('hex');
  }

  const shm = readFixedSlice(`${dbPath}-shm`, 0, SQLITE_SHM_HEADER_BYTES);
  if (shm === 'invalid') return null;
  // A non-empty WAL without a readable -shm WalIndexHdr cannot attest WAL frame reuse.
  if (shm === 'missing' && walSize !== null && walSize > 0n) return null;

  let shmHeader: string | null = null;
  if (shm !== 'missing') {
    const first = shm.subarray(0, SQLITE_SHM_HEADER_HALF_BYTES);
    const second = shm.subarray(SQLITE_SHM_HEADER_HALF_BYTES, SQLITE_SHM_HEADER_BYTES);
    // Reject torn WalIndexHdr while a writer is updating the mirrored copies.
    if (!first.equals(second)) return null;
    shmHeader = first.toString('hex');
  }

  return digest([
    state.identity,
    state.stamp,
    changeCounter.toString('hex'),
    walHeader,
    shmHeader,
  ]);
}

// The first two slots are shared index_state compatibility fields. Everything
// after the tag belongs to this adapter. Never interpret an old/unknown cursor
// as evidence that a source is unchanged.
export function encodeCursor(timeUpdated: number, state: OpencodeCursorState): string {
  return `${timeUpdated}:0:opencode-manifest-v1:${Buffer.from(JSON.stringify(state)).toString('base64url')}`;
}

export function decodeCursor(cursor: Cursor): OpencodeCursorState | null {
  if (cursor === null) return null;
  const parts = cursor.split(':');
  if (parts.length !== 4 || parts[2] !== 'opencode-manifest-v1') return null;
  try {
    const value = JSON.parse(Buffer.from(parts[3]!, 'base64url').toString('utf8'));
    const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
    if (!Number.isSafeInteger(value?.revision) || value.revision < 0 || !hash(value?.manifest) || !hash(value?.store?.identity) || !hash(value?.store?.stamp)
      || !hash(value?.store?.schema) || typeof value?.fingerprint !== 'string'
      || !/^[a-f0-9]{24}$/.test(value.fingerprint)) return null;
    return value as OpencodeCursorState;
  } catch { return null; }
}

export interface PendingSession {
  id: string;
  revision: number;
  mode: 'replay' | 'reconcile';
}
export interface StoreCursorState {
  store: StoreObservation;
  inventory: string;
  revision: number;
  pending: PendingSession[];
}

export function encodeStoreCursor(state: StoreCursorState): string {
  return `0:0:opencode-observation-v1:${Buffer.from(JSON.stringify(state)).toString('base64url')}`;
}

export function decodeStoreCursor(cursor: Cursor): StoreCursorState | null {
  if (cursor === null) return null;
  const parts = cursor.split(':');
  if (parts.length !== 4 || parts[2] !== 'opencode-observation-v1') return null;
  try {
    const v = JSON.parse(Buffer.from(parts[3]!, 'base64url').toString('utf8'));
    const hash = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
    if (!hash(v?.inventory) || !hash(v?.store?.identity) || !hash(v?.store?.schema) || !hash(v?.store?.stamp)
      || !Number.isSafeInteger(v?.revision) || v.revision < 1 || !Array.isArray(v.pending)) return null;
    const ids = new Set<string>();
    for (const p of v.pending) {
      if (typeof p?.id !== 'string' || p.id.length === 0 || ids.has(p.id)
        || !Number.isSafeInteger(p.revision) || p.revision < 1 || p.revision > v.revision
        || (p.mode !== 'replay' && p.mode !== 'reconcile')) return null;
      ids.add(p.id);
    }
    return v as StoreCursorState;
  } catch { return null; }
}
