// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Streaming 64 KiB content-addressed blob storage (`<dataDir>/blobs/`) for
// oversized USF turns (`zstd+cas` / `deflate+cas`), plus cross-machine hosted
// memory Markdown persistence (`<dataDir>/memories/<machine_id>/<project_slug>/<memory_id>.md`).

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { resolveObeliskPaths } from './paths.ts';
import type { SqliteDb } from './sqlite-types.ts';
import {
  decodeUsfTurnPayload,
  type UsfCompressionCodec,
  type UsfStoredTurnCodec,
} from './usf-codec.ts';
import type { UsfTurn } from './usf-model.ts';

export const CAS_RAW_TURN_SPILL_BYTES = 4 * 1024 * 1024;
export const CAS_COMPRESSED_TURN_SPILL_BYTES = 2 * 1024 * 1024;
export const CAS_STREAM_CHUNK_BYTES = 64 * 1024;
const CAS_MAX_BLOB_BYTES = 256 * 1024 * 1024;
export const MAX_CLIENT_MEMORY_FILE_BYTES = 1024 * 1024;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const DB_DATA_DIR_CACHE = new WeakMap<SqliteDb, string>();

export interface CasBlobRecord {
  readonly sha256: string;
  readonly codec: UsfCompressionCodec;
  readonly bytes: number;
  readonly path: string;
}

export interface CasTurnPointer {
  readonly sha256: string;
  readonly bytes: number;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_RE.test(value);
}

export function shouldSpillTurnToCas({
  rawBytes,
  compressedBytes,
}: {
  readonly rawBytes: number;
  readonly compressedBytes: number;
}): boolean {
  return rawBytes > CAS_RAW_TURN_SPILL_BYTES || compressedBytes > CAS_COMPRESSED_TURN_SPILL_BYTES;
}

function casBlobExtension(codec: UsfCompressionCodec): 'zst' | 'deflate' {
  return codec === 'zstd' ? 'zst' : 'deflate';
}

function casBlobPathFor(blobsDir: string, sha256: string, codec: UsfCompressionCodec): string {
  if (!isValidSha256Hex(sha256)) {
    throw new Error(`Invalid CAS blob SHA-256 "${String(sha256)}"; expected 64 lowercase hex characters`);
  }
  return join(resolve(blobsDir), `${sha256}.${casBlobExtension(codec)}`);
}

function detectCodecFromMagic(firstBytes: Uint8Array): UsfCompressionCodec {
  if (
    firstBytes.length >= 4
    && ((firstBytes[0] === 0x28
      && firstBytes[1] === 0xb5
      && firstBytes[2] === 0x2f
      && firstBytes[3] === 0xfd)
      || ((firstBytes[0]! & 0xf0) === 0x50
        && firstBytes[1] === 0x2a
        && firstBytes[2] === 0x4d
        && firstBytes[3] === 0x18))
  ) {
    return 'zstd';
  }
  return 'deflate';
}

function validateDeclaredCasCodec(
  explicitCodec: UsfCompressionCodec | undefined,
  headBytes: Uint8Array,
  totalBytes: number,
): UsfCompressionCodec {
  if (totalBytes < 2) {
    throw new Error('CAS blob payload is empty or truncated');
  }
  const magicCodec = detectCodecFromMagic(headBytes);
  if (explicitCodec !== undefined && explicitCodec !== magicCodec) {
    throw new Error(
      `CAS blob codec mismatch: declared "${explicitCodec}" does not match payload magic "${magicCodec}"`,
    );
  }
  return magicCodec;
}

export function hasCasBlob(blobsDir: string, sha256: string): CasBlobRecord | null {
  if (!isValidSha256Hex(sha256)) return null;
  const absDir = resolve(blobsDir);
  for (const codec of ['zstd', 'deflate'] as const) {
    const candidate = join(absDir, `${sha256}.${casBlobExtension(codec)}`);
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        return { sha256, codec, bytes: st.size, path: candidate };
      }
    } catch {
      // Check next extension.
    }
  }
  return null;
}

export async function writeCasBlobFromStream({
  blobsDir,
  expectedSha256,
  codec: explicitCodec,
  stream,
  maxBytes = CAS_MAX_BLOB_BYTES,
}: {
  readonly blobsDir: string;
  readonly expectedSha256: string;
  readonly codec?: UsfCompressionCodec;
  readonly stream: AsyncIterable<Uint8Array | Buffer>;
  readonly maxBytes?: number;
}): Promise<CasBlobRecord> {
  if (!isValidSha256Hex(expectedSha256)) {
    throw new Error(
      `Invalid CAS blob SHA-256 "${String(expectedSha256)}"; expected 64 lowercase hex characters`,
    );
  }
  const existing = hasCasBlob(blobsDir, expectedSha256);
  if (existing !== null) {
    // Drain remaining stream boundedly to keep HTTP connection clean if reused.
    let drained = 0;
    for await (const chunk of stream) {
      drained += chunk.byteLength;
      if (drained > maxBytes) {
        throw new Error(`CAS blob stream exceeded maximum size (${maxBytes} bytes)`);
      }
    }
    return existing;
  }

  const absDir = resolve(blobsDir);
  const stagingDir = join(absDir, '.staging');
  mkdirSync(stagingDir, { recursive: true });
  const stagingPath = join(
    stagingDir,
    `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}.tmp`,
  );

  const hash = createHash('sha256');
  const headSample = Buffer.alloc(4);
  let headFilled = 0;
  let totalBytes = 0;
  let fd: number | null = openSync(stagingPath, 'w', 0o600);

  try {
    for await (const rawChunk of stream) {
      const buf = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
      if (buf.length === 0) continue;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw new Error(`CAS blob stream exceeded maximum size (${maxBytes} bytes)`);
      }
      if (headFilled < 4) {
        const copyLen = Math.min(4 - headFilled, buf.length);
        buf.copy(headSample, headFilled, 0, copyLen);
        headFilled += copyLen;
      }
      for (let offset = 0; offset < buf.length; offset += CAS_STREAM_CHUNK_BYTES) {
        const slice = buf.subarray(offset, Math.min(buf.length, offset + CAS_STREAM_CHUNK_BYTES));
        hash.update(slice);
        writeSync(fd, slice);
      }
    }
    closeSync(fd);
    fd = null;

    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `CAS blob SHA-256 mismatch: expected ${expectedSha256}, computed ${actualSha256}`,
      );
    }

    const resolvedCodec = validateDeclaredCasCodec(
      explicitCodec,
      headSample.subarray(0, headFilled),
      totalBytes,
    );
    const finalPath = casBlobPathFor(absDir, expectedSha256, resolvedCodec);
    renameSync(stagingPath, finalPath);
    return {
      sha256: expectedSha256,
      codec: resolvedCodec,
      bytes: totalBytes,
      path: finalPath,
    };
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error on failed stream.
      }
    }
    try {
      rmSync(stagingPath, { force: true });
    } catch {
      // Preserve primary exception.
    }
    throw err;
  }
}

export function writeCasBlobFromBuffer({
  blobsDir,
  payload,
  codec,
}: {
  readonly blobsDir: string;
  readonly payload: Uint8Array;
  readonly codec: UsfCompressionCodec;
}): CasBlobRecord {
  const validatedCodec = validateDeclaredCasCodec(
    codec,
    payload.subarray(0, Math.min(4, payload.byteLength)),
    payload.byteLength,
  );
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const existing = hasCasBlob(blobsDir, sha256);
  if (existing !== null) return existing;

  const absDir = resolve(blobsDir);
  const stagingDir = join(absDir, '.staging');
  mkdirSync(stagingDir, { recursive: true });
  const stagingPath = join(
    stagingDir,
    `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}.tmp`,
  );
  const finalPath = casBlobPathFor(absDir, sha256, validatedCodec);
  try {
    writeFileSync(stagingPath, payload, { mode: 0o600 });
    renameSync(stagingPath, finalPath);
    return { sha256, codec: validatedCodec, bytes: payload.byteLength, path: finalPath };
  } catch (err) {
    try {
      rmSync(stagingPath, { force: true });
    } catch {
      // Preserve primary write failure.
    }
    throw err;
  }
}

export function readCasBlobBytes(
  blobsDir: string,
  sha256: string,
  expectedCodec?: UsfCompressionCodec,
): Buffer {
  if (!isValidSha256Hex(sha256)) {
    throw new Error(`Invalid CAS blob SHA-256 "${String(sha256)}"`);
  }
  const absDir = resolve(blobsDir);
  const codecs: readonly UsfCompressionCodec[] = expectedCodec
    ? [expectedCodec]
    : ['zstd', 'deflate'];
  for (const codec of codecs) {
    const candidate = join(absDir, `${sha256}.${casBlobExtension(codec)}`);
    if (existsSync(candidate)) {
      return readFileSync(candidate);
    }
  }
  throw new Error(`Missing CAS turn blob "${sha256}" in ${absDir}`);
}

export function resolveDbDataDir(db: SqliteDb): string {
  const cached = DB_DATA_DIR_CACHE.get(db);
  if (cached !== undefined) return cached;
  let resolved = resolveObeliskPaths().dataDir;
  try {
    const row = db
      .prepare("SELECT file FROM pragma_database_list WHERE name = 'main'")
      .get() as { file?: unknown } | undefined;
    if (row && typeof row.file === 'string' && row.file.trim().length > 0) {
      resolved = dirname(resolve(row.file));
    }
  } catch {
    // Minimal test proxies without pragma_database_list fall back to default dataDir.
  }
  DB_DATA_DIR_CACHE.set(db, resolved);
  return resolved;
}

export function encodeCasTurnPointer(pointer: CasTurnPointer): Buffer {
  return Buffer.from(
    JSON.stringify({ sha256: pointer.sha256, bytes: pointer.bytes }),
    'utf8',
  );
}

export function decodeStoredUsfTurnRow(
  db: SqliteDb,
  codecRaw: string,
  payload: Uint8Array,
  explicitBlobsDir?: string,
): UsfTurn {
  const codec = codecRaw as UsfStoredTurnCodec;
  if (codec === 'zstd+cas' || codec === 'deflate+cas') {
    const baseCodec: UsfCompressionCodec = codec === 'zstd+cas' ? 'zstd' : 'deflate';
    const text = Buffer.isBuffer(payload)
      ? payload.toString('utf8')
      : Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength).toString('utf8');
    let parsed: { sha256?: unknown; bytes?: unknown };
    try {
      parsed = JSON.parse(text) as { sha256?: unknown; bytes?: unknown };
    } catch (err) {
      throw new Error(`Corrupt CAS turn pointer JSON: ${(err as Error).message}`, { cause: err });
    }
    if (!parsed || !isValidSha256Hex(parsed.sha256)) {
      throw new Error('Corrupt CAS turn pointer: invalid sha256');
    }
    const blobsDir = explicitBlobsDir ?? join(resolveDbDataDir(db), 'blobs');
    const compressedBytes = readCasBlobBytes(blobsDir, parsed.sha256, baseCodec);
    return decodeUsfTurnPayload(compressedBytes, baseCodec);
  }
  return decodeUsfTurnPayload(payload, codec);
}

function isAllowedHostedSegmentChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 46 // .
    || code === 95 // _
    || code === 45 // -
  );
}

function isTrimmedHostedDelimiter(code: number): boolean {
  return code === 46 || code === 95 || code === 45;
}

function sanitizeHostedSegment(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  const normalized: string[] = [];
  let prevUnderscore = false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (isAllowedHostedSegmentChar(code)) {
      normalized.push(trimmed[i]!);
      prevUnderscore = false;
    } else if (!prevUnderscore) {
      normalized.push('_');
      prevUnderscore = true;
    }
  }
  let start = 0;
  let end = normalized.length;
  while (start < end && isTrimmedHostedDelimiter(normalized[start]!.charCodeAt(0))) {
    start++;
  }
  while (end > start && isTrimmedHostedDelimiter(normalized[end - 1]!.charCodeAt(0))) {
    end--;
  }
  const cleaned = normalized.slice(start, Math.min(end, start + 80)).join('');
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

export function writeHostedMemoryMarkdown({
  dataDir,
  machineId,
  projectSlug,
  memoryId,
  content,
}: {
  readonly dataDir: string;
  readonly machineId: string;
  readonly projectSlug?: string | null;
  readonly memoryId: string;
  readonly content: string;
}): string {
  const byteLen = Buffer.byteLength(content, 'utf8');
  if (byteLen > MAX_CLIENT_MEMORY_FILE_BYTES) {
    throw new Error(
      `Memory markdown file "${memoryId}" exceeds maximum size (${MAX_CLIENT_MEMORY_FILE_BYTES} bytes)`,
    );
  }
  const memoriesRoot = resolve(dataDir, 'memories');
  const safeMachine = sanitizeHostedSegment(machineId, 'unknown-machine');
  const safeProject = sanitizeHostedSegment(projectSlug || 'default', 'default');
  const strippedMemId = memoryId.toLowerCase().endsWith('.md')
    ? memoryId.slice(0, -3)
    : memoryId;
  const safeMemId = sanitizeHostedSegment(strippedMemId, 'memory');
  const targetDir = join(memoriesRoot, safeMachine, safeProject);
  const targetPath = resolve(targetDir, `${safeMemId}.md`);
  const rel = relative(memoriesRoot, targetPath);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Invalid hosted memory target path');
  }

  mkdirSync(targetDir, { recursive: true });
  const tmpPath = join(
    targetDir,
    `.mem-${process.pid}-${Date.now()}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
    return targetPath;
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Preserve primary write failure.
    }
    throw err;
  }
}

export function readMemoryMarkdownContent(
  memoryPath: string,
  dataDir?: string,
): string | null {
  if (!memoryPath || typeof memoryPath !== 'string') return null;
  const tryRead = (candidate: string): string | null => {
    try {
      const st = statSync(candidate);
      if (!st.isFile()) return null;
      return readFileSync(candidate, 'utf8');
    } catch {
      return null;
    }
  };

  const direct = tryRead(memoryPath);
  if (direct !== null) return direct;

  if (dataDir) {
    const normalized = memoryPath.replace(/\\/g, '/');
    const marker = '/memories/';
    const idx = normalized.lastIndexOf(marker);
    if (idx !== -1) {
      const suffix = normalized.slice(idx + marker.length);
      const parts = suffix.split('/').filter(Boolean);
      if (parts.length === 3 && parts.every((p) => p !== '.' && p !== '..')) {
        const relocated = resolve(dataDir, 'memories', parts[0]!, parts[1]!, parts[2]!);
        const rel = relative(resolve(dataDir, 'memories'), relocated);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          return tryRead(relocated);
        }
      }
    }
  }
  return null;
}
