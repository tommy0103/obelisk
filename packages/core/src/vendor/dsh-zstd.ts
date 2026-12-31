// Vendored from DeepSeek Harness — github.com/deepseek-ai/deepseek-harness.
//
// Upstream source files (MIT License, Copyright (c) DeepSeek AI):
//   packages/session/session-persistence-jsonl/src/zstd.ts
//   packages/session/session-persistence-jsonl/src/zstd-public-decoder.ts
//   packages/session/session-persistence-jsonl/src/zstd-private-decoder.ts
// Vendored at commit 99f6f02fecdb7dff40c3fbc9470f5907c29f74ca
// (last touch 25dcd7293c "docs: purge chain-of-thought leakage from prose").
//
// Adapted for Obelisk: this is a read-only port. The upstream write-side
// helpers (compressZstdFrame, decompressZstdPrefix) and the `@deepseek-ai/*`
// type imports are omitted; the local types are re-declared so the module is
// self-contained. Logic follows upstream verbatim. See vendor/README.md for
// the sync procedure.
//
// DeepSeek Harness stores a session log as a concatenation of independent
// Zstandard frames (one checksummed frame per append batch). Node's one-shot
// `zstdDecompressSync` stops at the first frame boundary, so callers must scan
// the structural frame ranges first, then decode each complete frame.

import { constants as bufferConstants } from 'node:buffer';
import * as zlib from 'node:zlib';

const ZSTD_MAGIC = 0xFD2FB528;

/** Byte range occupied by one structurally complete Zstandard frame. */
export interface ZstdFrameRange {
  /** Inclusive frame start. */
  start: number;
  /** Exclusive frame end. */
  end: number;
}

/** Structural scan result for a concatenated Zstandard stream. */
export interface ZstdFrameScan {
  /** Complete frames in file order. */
  frames: ZstdFrameRange[];
  /** Start of an incomplete final frame, when EOF interrupts one. */
  tornStart?: number;
}

/**
 * Incremental structural scanner for a concatenated Zstandard stream.
 * `scanZstdFrames` drives it over one buffer, the transcript reader over successive
 * reads; both must accept and reject identically.
 */
export class ZstdFrameScanner {
  private readonly frames: ZstdFrameRange[] = [];
  private readonly head = Buffer.allocUnsafe(16);
  private headBytes = 0;
  private state: 'magic' | 'descriptor' | 'rest' | 'block' | 'payload' | 'checksum' = 'magic';
  private position = 0;
  private frameStart = 0;
  private payloadBytes = 0;
  private lastBlock = false;
  private restBytes = 0;
  private checksum = false;
  private complete = false;

  private readonly maxFrames: number;

  /** @param maxFrames - stop after this many complete frames, leaving later bytes unscanned. */
  constructor(maxFrames = Number.POSITIVE_INFINITY) {
    this.maxFrames = maxFrames;
  }

  /** Feed the next bytes of the stream. */
  push(chunk: Buffer): void {
    let cursor = 0;
    while (cursor < chunk.length && !this.complete) {
      if (this.state === 'payload') {
        const take = Math.min(this.payloadBytes, chunk.length - cursor);
        this.payloadBytes -= take;
        this.position += take;
        cursor += take;
        if (this.payloadBytes === 0) this.finishBlock();
        continue;
      }
      const needed = this.headBytesNeeded();
      if (this.headBytes < needed) {
        const take = Math.min(needed - this.headBytes, chunk.length - cursor);
        chunk.copy(this.head, this.headBytes, cursor, cursor + take);
        this.headBytes += take;
        this.position += take;
        cursor += take;
        if (this.headBytes < needed) return;
      }
      this.consumeHead();
    }
  }

  /** Close the scan, reporting the start of a frame that EOF left incomplete. */
  finish(): ZstdFrameScan {
    if (this.complete) return { frames: this.frames };
    if (this.state === 'magic' && this.headBytes === 0) return { frames: this.frames };
    return { frames: this.frames, tornStart: this.frameStart };
  }

  private headBytesNeeded(): number {
    switch (this.state) {
      case 'magic': return 4;
      case 'descriptor': return 1;
      case 'rest': return this.restBytes;
      case 'block': return 3;
      case 'checksum': return 4;
      default: return 0;
    }
  }

  private consumeHead(): void {
    const absolute = this.position - this.headBytes;
    const head = this.head;
    this.headBytes = 0;
    switch (this.state) {
      case 'magic': {
        if (head.readUInt32LE(0) !== ZSTD_MAGIC) {
          throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${absolute}`);
        }
        this.frameStart = absolute;
        this.state = 'descriptor';
        return;
      }
      case 'descriptor': {
        const descriptor = head.readUInt8(0);
        if ((descriptor & 0x18) !== 0) {
          throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${absolute}`);
        }
        const contentSizeFlag = descriptor >>> 6;
        const singleSegment = (descriptor & 0x20) !== 0;
        this.checksum = (descriptor & 0x04) !== 0;
        const dictionaryFlag = descriptor & 0x03;
        const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
        const contentSizeBytes = contentSizeFlag === 0
          ? (singleSegment ? 1 : 0)
          : 1 << contentSizeFlag;
        this.restBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
        this.state = 'rest';
        return;
      }
      case 'rest':
        this.state = 'block';
        return;
      case 'block': {
        const blockHeader = head.readUIntLE(0, 3);
        const lastBlock = (blockHeader & 1) !== 0;
        const blockType = (blockHeader >>> 1) & 0x03;
        const blockSize = blockHeader >>> 3;
        if (blockType === 0x03) {
          throw new Error(`corrupt Zstandard session log: reserved block type at byte ${absolute}`);
        }
        this.lastBlock = lastBlock;
        this.payloadBytes = blockType === 0x01 ? 1 : blockSize;
        if (this.payloadBytes > 0) {
          this.state = 'payload';
          return;
        }
        this.finishBlock();
        return;
      }
      case 'checksum':
        this.completeFrame();
        return;
      default:
        return;
    }
  }

  private finishBlock(): void {
    if (!this.lastBlock) {
      this.state = 'block';
      return;
    }
    if (this.checksum) {
      this.state = 'checksum';
      return;
    }
    this.completeFrame();
  }

  private completeFrame(): void {    const end = this.position;
    this.frames.push({ start: this.frameStart, end });
    if (this.frames.length === this.maxFrames) {
      this.complete = true;
      return;
    }
    this.frameStart = end;
    this.state = 'magic';
  }
}

/**
 * Locate complete frames without decompressing their blocks. Invalid complete
 * structure rejects; EOF inside the final frame returns its start for repair.
 * @param buffer - complete bytes currently present in the session artifact.
 * @param maxFrames - optional complete-frame limit for metadata-only readers.
 * @returns complete frame ranges and an optional incomplete-final-frame start.
 */
export function scanZstdFrames(buffer: Buffer, maxFrames = Number.POSITIVE_INFINITY): ZstdFrameScan {
  const scanner = new ZstdFrameScanner(maxFrames);
  scanner.push(buffer);
  return scanner.finish();
}

/** Supplies the bytes of one scanned frame; the returned view stays valid until the next call. */
export type ZstdFrameSource = (offset: number, length: number) => Buffer;

/** Common lifecycle for interchangeable synchronous multi-frame decoders. */
export interface ZstdFrameDecoder {
  /**
   * Decode and checksum complete frames in source order. Each yielded buffer
   * remains valid only until the iterator advances to the next frame.
   * @param source - concatenated Zstandard frame bytes.
   * @param frames - structurally complete ranges within `source`.
   * @returns one plaintext buffer per frame.
   */
  decode(source: Buffer, frames: readonly ZstdFrameRange[]): Generator<Buffer, void, void>;
  /**
   * Decode one structurally complete frame from a source the caller reads in pieces,
   * without holding the frame or its output. Repeated calls on one decoder reuse its
   * native context; `decode` and `streamFrame` do not share a start guard.
   * @param frame - the scanned range to decode.
   * @param read - supplies up to `length` bytes at `offset`; an empty result means the source ended early.
   * @param onChunk - receives decoded plaintext; each view is valid only until the next chunk is emitted.
   */
  streamFrame(frame: ZstdFrameRange, read: ZstdFrameSource, onChunk: (chunk: Buffer) => void): void;
  /**
   * Discard a partly decoded frame. Without it a range that no longer matches its
   * file leaves the handle mid-frame, and the next artifact decoded on that handle
   * fails or returns another file's bytes.
   */
  reset(): void;
  /** Release decoder-owned resources; repeated calls are harmless. */
  close(): void;
}

/** A missing runtime capability is neither a corrupt frame nor a format mismatch. */
export class ZstdUnavailableError extends Error {}

function requireZstdDecompressSync(): typeof zlib.zstdDecompressSync {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new ZstdUnavailableError(
      'Zstd support is unavailable. To read .jsonl.zst or .jsonl.zstd archives, use Node.js 22.15.0 or later.',
    );
  }
  return zlib.zstdDecompressSync;
}

/** Multi-frame adapter built exclusively from Node's supported one-shot API. */
class PublicZstdFrameDecoder implements ZstdFrameDecoder {
  private started = false;
  private closed = false;

  /** @inheritdoc */
  public *decode(source: Buffer, frames: readonly ZstdFrameRange[]): Generator<Buffer, void, void> {
    if (this.started) throw new Error('Zstandard frame decoder was already started');
    if (this.closed) throw new Error('cannot start a closed Zstandard frame decoder');
    this.started = true;
    try {
      for (const { start, end } of frames) {
        const decompress = requireZstdDecompressSync();
        let decoded: Buffer;
        try {
          decoded = decompress(source.subarray(start, end));
        } catch (error) {
          throw new Error(`corrupt Zstandard session log: frame at byte ${start} failed validation`, {
            cause: error,
          });
        }
        yield decoded;
      }
    } finally {
      this.close();
    }
  }

  /**
   * @inheritdoc
   * The one-shot API cannot stream, so this collects the frame before decoding it.
   */
  public streamFrame(frame: ZstdFrameRange, read: ZstdFrameSource, onChunk: (chunk: Buffer) => void): void {
    if (this.closed) throw new Error('cannot start a closed Zstandard frame decoder');
    const decompress = requireZstdDecompressSync();
    const parts: Buffer[] = [];
    let offset = frame.start;
    while (offset < frame.end) {
      const piece = read(offset, frame.end - offset);
      if (piece.length === 0) throw new Error('Zstandard frame source ended early');
      parts.push(Buffer.from(piece));
      offset += piece.length;
    }
    let decoded: Buffer;
    try {
      decoded = decompress(Buffer.concat(parts));
    } catch (error) {
      throw new Error(`corrupt Zstandard session log: frame at byte ${frame.start} failed validation`, {
        cause: error,
      });
    }
    onChunk(decoded);
  }

  /** @inheritdoc */
  reset(): void {}

  /** @inheritdoc */
  close(): void {
    this.closed = true;
  }
}

const DECODE_CHUNK_SIZE = 1024 * 1024;
const EMPTY_INPUT = Buffer.alloc(0);

interface NodeZstdPrivateHandle {
  writeSync(
    flushFlag: number,
    input: Buffer,
    inputOffset: number,
    inputLength: number,
    output: Buffer,
    outputOffset: number,
    outputLength: number,
  ): void;
}

type NodeZstdPrivateWriteState = Uint32Array & { 0: number; 1: number };

interface NodeZstdPrivateState {
  [key: symbol]: unknown;
  _handle: NodeZstdPrivateHandle | null;
  _writeState: NodeZstdPrivateWriteState;
  _defaultFlushFlag: number;
  /** Present on the stream's prototype; the shape check below does not require it. */
  reset?: () => void;
}

type NodeZstdPrivateStream = ReturnType<typeof zlib.createZstdDecompress> & NodeZstdPrivateState;

/** Return the stream with its observed private Node contract, or reject that optimization. */
function privateZstdStream(
  stream: ReturnType<typeof zlib.createZstdDecompress>,
): { stream: NodeZstdPrivateStream; errorKey: symbol } | undefined {
  const candidate = stream as unknown as Partial<NodeZstdPrivateState>;
  const handle = candidate._handle;
  const errorKey = Reflect.ownKeys(stream).find((key): key is symbol => (
    typeof key === 'symbol' && key.description === 'kError'
  ));
  /* v8 ignore next -- one test runtime exposes one Node-private shape; the Node 22/24/26 matrix checks compatibility. */
  if (
    typeof handle !== 'object' || handle === null
    || typeof (handle as { writeSync?: unknown }).writeSync !== 'function'
    || !(candidate._writeState instanceof Uint32Array)
    || candidate._writeState.length < 2
    || typeof candidate._defaultFlushFlag !== 'number'
    || errorKey === undefined
    || candidate[errorKey] !== null
  ) return undefined;
  return { stream: stream as NodeZstdPrivateStream, errorKey };
}

/**
 * Synchronous multi-frame decoder backed by one Node Zstd stream handle. Node
 * exposes synchronous decoding only as a one-shot API, so this adapter uses
 * the stream's private handle contract to reuse its native context and output
 * chunks across frames.
 */
class NodePrivateZstdFrameDecoder implements ZstdFrameDecoder {
  private readonly output = Buffer.allocUnsafe(DECODE_CHUNK_SIZE);
  private readonly stream: NodeZstdPrivateStream;
  private readonly errorKey: symbol;
  private decoderError?: Error;
  private started = false;
  private closed = false;

  private constructor(stream: NodeZstdPrivateStream, errorKey: symbol) {
    this.stream = stream;
    this.errorKey = errorKey;
    this.stream.on('error', (error: Error) => {
      this.decoderError ??= error;
    });
  }

  /**
   * Create the optimized decoder when this Node release exposes the expected
   * private stream shape.
   * @returns a shared decoder, or `undefined` when callers must use the public fallback.
   */
  static create(): NodePrivateZstdFrameDecoder | undefined {
    if (typeof zlib.createZstdDecompress !== 'function') return undefined;
    const stream = zlib.createZstdDecompress({ chunkSize: DECODE_CHUNK_SIZE });
    const privateAccess = privateZstdStream(stream);
    /* v8 ignore next -- reached only when a supported Node release changes its private stream shape. */
    if (privateAccess !== undefined) {
      return new NodePrivateZstdFrameDecoder(privateAccess.stream, privateAccess.errorKey);
    }
    /* v8 ignore next -- the active Node runtime passed the private-shape probe above. */
    stream.close();
    /* v8 ignore next -- the active Node runtime passed the private-shape probe above. */
    return undefined;
  }

  /** @inheritdoc */
  public *decode(source: Buffer, frames: readonly ZstdFrameRange[]): Generator<Buffer, void, void> {
    if (this.started) throw new Error('Zstandard frame decoder was already started');
    if (this.closed) throw new Error('cannot start a closed Zstandard frame decoder');
    this.started = true;
    try {
      for (const frame of frames) {
        try {
          yield this.decodeFrame(source.subarray(frame.start, frame.end));
        } catch (error) {
          throw new Error(`corrupt Zstandard session log: frame at byte ${frame.start} failed validation`, {
            cause: error,
          });
        }
      }
    } finally {
      this.close();
    }
  }

  /** Decode one frame; its returned scratch view remains valid until the next call. */
  private decodeFrame(input: Buffer): Buffer {
    const handle = this.stream._handle;
    /* v8 ignore next -- decode() rejects closed instances before entering this private frame operation. */
    if (this.closed || handle === null) throw new Error('cannot decode with a closed Zstandard frame decoder');

    let inputOffset = 0;
    let inputRemaining = input.length;
    let outputBytes = 0;
    const fullChunks: Buffer[] = [];
    for (;;) {
      handle.writeSync(
        this.stream._defaultFlushFlag,
        input,
        inputOffset,
        inputRemaining,
        this.output,
        0,
        this.output.length,
      );
      if (this.decoderError !== undefined) throw this.decoderError;
      const internalError = this.stream[this.errorKey];
      if (internalError !== null) {
        if (internalError instanceof Error) throw internalError;
        throw new Error('Zstandard decoder exposed a non-Error internal failure');
      }

      const outputAfter = this.stream._writeState[0];
      const inputAfter = this.stream._writeState[1];
      const consumed = inputRemaining - inputAfter;
      const produced = this.output.length - outputAfter;
      if (produced > 0) {
        outputBytes += produced;
        /* v8 ignore next -- Buffer cannot materialize a frame beyond its own process-wide maximum length. */
        if (outputBytes > bufferConstants.MAX_LENGTH) {
          throw new Error(`Zstandard frame output exceeds ${bufferConstants.MAX_LENGTH} bytes`);
        }
      }

      if (outputAfter !== 0) {
        /* v8 ignore next -- structurally scanned ranges contain exactly one complete frame and no trailing bytes. */
        if (inputAfter !== 0) throw new Error('Zstandard frame decoder left trailing input');
        const finalChunk = this.output.subarray(0, produced);
        if (fullChunks.length === 0) return finalChunk;
        if (produced > 0) fullChunks.push(Buffer.from(finalChunk));
        const onlyChunk = fullChunks[0] as Buffer;
        return fullChunks.length === 1
          ? onlyChunk
          : Buffer.concat(fullChunks, outputBytes);
      }
      fullChunks.push(Buffer.from(this.output));
      inputOffset += consumed;
      inputRemaining = inputAfter;
    }
  }

  /**
   * @inheritdoc
   * One handle serves consecutive frames; a slice the handle did not consume is
   * presented again before the next read, and a filled output block that ends the
   * frame is released with one zero-length write.
   */
  public streamFrame(frame: ZstdFrameRange, read: ZstdFrameSource, onChunk: (chunk: Buffer) => void): void {
    const handle = this.stream._handle;
    /* v8 ignore next -- the reader rejects closed instances before framing a range. */
    if (this.closed || handle === null) throw new Error('cannot decode with a closed Zstandard frame decoder');

    let offset = frame.start;
    let chunk: Buffer | null = null;
    let chunkOffset = 0;
    let free = this.output.length;
    /** Only the native side's failures are frame-validation failures; source and consumer errors pass through. */
    const invalid = (error: unknown): never => {
      throw new Error(`corrupt Zstandard session log: frame at byte ${frame.start} failed validation`, {
        cause: error,
      });
    };
    const write = (input: Buffer, inputOffset: number, inputLength: number): void => {
      try {
        handle.writeSync(
          this.stream._defaultFlushFlag,
          input,
          inputOffset,
          inputLength,
          this.output,
          0,
          this.output.length,
        );
      } catch (error) {
        invalid(error);
      }
    };
    const flush = (): number => {
      if (this.decoderError !== undefined) invalid(this.decoderError);
      const internalError = this.stream[this.errorKey];
      if (internalError !== null) {
        invalid(internalError instanceof Error
          ? internalError
          : new Error('Zstandard decoder exposed a non-Error internal failure'));
      }
      return this.stream._writeState[0];
    };
    for (;;) {
      if (offset >= frame.end && (chunk === null || chunkOffset >= chunk.length)) {
        if (free !== 0) return;
        // A block that ended exactly with the frame still holds the write state.
        write(EMPTY_INPUT, 0, 0);
        const drained = flush();
        const released = this.output.length - drained;
        if (released > 0) onChunk(this.output.subarray(0, released));
        if (drained === 0) invalid(new Error('Zstandard frame decoder did not drain the final block'));
        return;
      }
      if (chunk === null || chunkOffset >= chunk.length) {
        chunk = read(offset, Math.min(frame.end - offset, DECODE_CHUNK_SIZE));
        chunkOffset = 0;
        if (chunk.length === 0) throw new Error('Zstandard frame source ended early');
      }
      const presented = chunk.length - chunkOffset;
      write(chunk, chunkOffset, presented);
      free = flush();
      const consumed = presented - this.stream._writeState[1];
      chunkOffset += consumed;
      offset += consumed;
      if (free !== this.output.length) onChunk(this.output.subarray(0, this.output.length - free));
    }
  }

  /** @inheritdoc */
  reset(): void {
    if (this.closed) return;
    const reset = this.stream.reset;
    if (typeof reset !== 'function') throw new Error('Zstandard frame decoder cannot discard a partial frame');
    reset.call(this.stream);
    // A native reset failure is reported through the stream's error channel, not by
    // throwing; a decoder in that state is destroyed and must not be pooled.
    if (this.stream._handle === null || this.stream[this.errorKey] !== null) {
      throw new Error('Zstandard frame decoder failed to reset');
    }
  }

  /** @inheritdoc */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.close();
  }
}

/**
 * Select the shared private decoder when the running Node shape is compatible,
 * otherwise preserve correctness with the public one-shot API.
 * @returns a synchronous decoder with an implementation-independent lifecycle.
 */
export function createZstdFrameDecoder(): ZstdFrameDecoder {
  return NodePrivateZstdFrameDecoder.create() ?? new PublicZstdFrameDecoder();
}
