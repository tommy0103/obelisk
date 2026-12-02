# Compressed rollouts are validated end to end; only their memory footprint changes

**Status: proposed.**

**Context.** `--search` runs a pre-query refresh that calls `provider.discover()` for every
adapter. For Codex archives this materializes the artifact: `readCodexCompressedBytes()`
(`parsing.ts:226`) does `readFileSync`, decodes every frame into an array, and
`Buffer.concat`s the result, so peak memory is compressed size + 2× decompressed size.
#341 measures the consequence on 578 archived rollouts (1.18 GiB compressed, 3.20 GiB
decompressed, largest 416 MiB → 763 MiB, zero stored cursors): `codex.discover()` alone
reaches 8.1 GB and is OOM-killed, and `--search` never reaches the query.

The reader is not the only thing that grows. The decoder returns one buffer per frame and,
when a frame's output exceeds its 1 MiB block, concatenates the blocks first
(`vendor/dsh-zstd.ts:262-315`, `Buffer.concat` at 309). A single-frame archive is therefore
held as its 416 MiB compressed bytes, a 763 MiB output buffer, and the blocks being copied
into it. Measured on that archive with the file already in memory: `decode()` alone peaks
at 2023 MB in 2135 ms.

The obvious repair, decoding only as far as the first `session_meta` line, changes an
observable contract. Today every byte of an archive is decoded before a single line is
handed to any consumer, so damage anywhere in the file fails the unit. Measured on
`a5f877f` with the repository's own decoder (Node 22.22.2):

| input | today, `readCodexCompressedBytes()` | head-only read |
| --- | --- | --- |
| two valid frames | ok | ok |
| valid first frame, second frame with a checksum error | throws `frame at byte 56 failed validation` | ok |
| valid first frame, second frame missing its last byte | throws `Incomplete Zstandard Codex rollout` | ok |

That failure is not cosmetic. Today the archive is never planned: discovery reports it
through `ctx.reportIncompleteInventory` (`codex.ts:752-783`), the provider's version marker
then advances only when the inventory is complete or something of that provider is already
indexed (`provider-indexing.ts:368-374`), and the user sees
`Warning: incomplete codex source inventory …` (`core.ts:54-74`). Parse and raw lookup see
the same whole-file failure instead of partial content. A head-only read would turn all
three into silent success on an archive that is damaged after its first record.

Two properties of the actual source set decide the shape of the fix:

- All 578 archives are single-frame (`zstd -l`: `Frames = 1` for every file). "Decode one
  frame at a time" is therefore "decode the whole file"; only decoding slices *of a frame*
  bounds memory.
- Sliced decoding needs a synchronous stream, which Node exposes only through the private
  handle already used by `vendor/dsh-zstd.ts:207-323`. The indexer is synchronous too
  (`buildIndex()` and `provider.discover()` return values, not promises), so an async
  stream API would change every adapter contract.

**Decision.** Keep whole-archive validation; change only how the bytes are held.

1. **The decoder reads a scanned frame through a source function and emits output per
   block.** `ZstdFrameDecoder` gains `streamFrame(frame, read, onChunk)`: `read(offset,
   length)` supplies bytes of that frame, `onChunk` receives ~1 MiB output blocks valid for
   the duration of the call. The private backend keeps one handle across frames and
   re-offers whatever the handle did not consume — on Node 22.22.2 a 19-byte frame
   expanding to 4 KiB gives `(consumed, produced, pending)` = `(18, 1024, 1)`, then
   `(0, 1024, 1)` twice, then `(1, 1024, 0)`, so zero consumed is normal progress and the
   tail has to be presented again. The public backend collects the frame's range and
   decodes it once. Neither backend decides where a frame ends; the scanned range does, and
   only a native failure is reported as `frame at byte N failed validation` — a read error
   or an exception from the consumer propagates unchanged. `decode(source, frames)` stays as it
   is, for its callers (DeepSeek's checkpoint decoder, `tests/deepseek-tree.test.mjs`,
   `scripts/context-window-ab-eval.mjs`).
2. **The structural scanner becomes one state machine with two drivers.**
   `scanZstdFrames(buffer)` drives it over a buffer, `scanZstdFile(path)` over read windows
   from a file descriptor. Both must accept and reject identically, because the scanner
   alone decides whether the frame structure is complete; a differential test over synthetic
   and real archives holds them together.
3. **`readZstdLines(path, cb)`** scans the file, rejects a torn or empty one
   (`Incomplete Zstandard Codex rollout`), then feeds each frame exactly the bytes the scan
   bounded for it, in ≤1 MiB slices, and splits the decoded blocks with the same splitter
   `readLines()` uses. A short read only means this read was short: the range is filled
   before EOF is treated as truncation, as `codex.ts:1303-1309` already does, and EOF before
   a scanned range ends is the incomplete error, not a partial result. A callback `false`
   stops delivery — no further line is converted or handed out — while the artifact is still
   decoded to its end, so validation is unchanged.
4. **`readCodexLines()`** keeps its name and its `.jsonl.zst` boundary. Its compressed
   branch calls `readZstdLines`; its plaintext branch keeps `readLines()`, whose `false`
   still ends the read. No cross-provider dispatcher is introduced: DeepSeek's
   `.jsonl.zstd` checkpoints hash committed frame bytes (`deepseek.ts:1140-1144`,
   `:1164-1173`; ADR 0011) and Pi hashes raw file bytes (`pi.ts:472-477`), so outside Codex
   the requirement is bytes, not lines.
5. **`readCodexRolloutInfo(path)` replaces `readCodexGuardianThreadInfo()`.** One pass
   returns `{ meta, guardian }`: `meta` is the first `session_meta` payload, `guardian`
   comes from the existing classifier, which keeps its own `metaRecord` and its own stop
   rules. The two are not derivable from each other — with `subagent` meta A, then meta B,
   then an auto-review record, the session identity is A while the guardian id is B. Both
   call sites use it: `matchesLegacyGuardian` (`codex.ts:463`) reads only `guardian`,
   discovery reads both.
6. `readCodexCompressedBytes()` is deleted. `readCodexBufferLines()` stays, with its
   production caller for an already-bounded plaintext chunk (`codex.ts:2122`).

**Invariants.**

- **Publication waits for the read, not for each line.** A read may fill the caller's
  staging as it goes; nothing leaves the call before it returns normally. Discovery emits
  no unit, raw lookup returns nothing, parse yields nothing, and no cursor advances. On
  failure the staging is discarded. Today's materialize-then-scan gives this for free; the
  streaming form has to state it.
- **Error priority is today's.** The structural decision is complete before the first
  decode, and a decode error surfaces at its own frame. A doubly damaged archive (corrupt
  frame, then a torn tail) still reports `Incomplete Zstandard Codex rollout`; a corrupt
  second frame still reports `frame at byte N failed validation`.
- **One generation.** The scan and the decode read from the same open descriptor, and each
  frame is decoded from the ranges the scan produced. A rename during the read cannot mix
  two files; a truncation below a scanned frame raises the incomplete-rollout error instead
  of returning partial lines. A reader that needs several passes over one artifact reopens
  it and compares the descriptor's device, inode, size and birth time with the identity its
  caller started from, so a second pass cannot land on a different file — except on a
  filesystem that reports no birth time, where a recycled inode with the same device and
  size passes. That comparison covers parse's two passes. One open descriptor is not a
  snapshot, though: the content can be rewritten in place between the scan and the decode,
  and discovery classifies one artifact from its first session record and a later guardian
  marker, so a mixed read would publish a class that never existed. The read therefore
  compares the descriptor's size, mtime and ctime from open with the same fields after the
  last frame, and rejects an artifact that changed while it was read — as a
  `RetryableSourceReadError`, so the indexers keep the unit and reuse their bounded inventory
  backoff instead of dropping the archive. A filesystem that leaves all three fields unchanged
  for an in-place rewrite cannot be caught this way; what the check guarantees is that a change
  the filesystem reports cannot turn into a mixed read. Without the pass-to-pass comparison a
  link swapped between passes published one archive's records under the other's cursor.
- **One reader at a time owns its workspace.** Buffers and the decoder are borrowed for the
  duration of a read and returned when it ends, so a callback that starts another read gets
  its own. With one shared instance the inner read overwrote the outer one's output block,
  and the outer read returned `['1', 'INNER']` for a source of `1\nOUTER\n` without an error.
- **A reused decoder starts at a frame boundary.** A range that no longer matches its file —
  rewritten in place after the scan — can end mid-frame without an error, and a handle left
  in that state fails the next artifact, or returns its bytes, which is not the file that
  caused it. The handle is reset before it returns to the pool and closed if it cannot be
  reset, including when the native reset reports failure through the stream's error channel
  rather than throwing. This buys isolation between artifacts, not a proof about the current
  one: the scan cannot say a range was exactly one frame, because a frame missing its last
  checksum byte looks finished at the handle. The changed-file check above is what rejects
  the current artifact.
- **Line semantics** are `readLines()`'s: `\r` preserved, empty lines not delivered, an
  unterminated tail delivered with `terminated: false`, offsets in plaintext bytes.
- **Memory.** Peak growth is O(scan window + input slice + decoder window + longest line +
  frame count + what the consumer retains), with the two reader windows at 1 MiB and the
  decoder's own window measured at 2 MiB on the largest archive. These terms are not
  constants to sum: the line splitter can hold a remainder, a concatenated line and the
  delivered string at once, and the range table is an array of objects. The claim is about
  direction — with the fixed terms held, a larger decoded frame does not raise the peak.
  A line can be as large as the artifact. The public fallback holds one frame's compressed
  input together with its whole decoded output.

**Consequences.**

- Discovery opens each artifact once and reads it twice, in fixed pieces: a structural
  scan, then the decode — two sequential reads of one artifact. A full parse does that for
  each of its two passes, so four; the legacy-guardian path opens the artifact again to
  classify it. Every archive without a usable cursor still has all its lines decoded, so the
  work is unchanged; what disappears is holding the decompressed artifact and its copy at
  the same time. Measured on the 578-archive tree with a warm page cache: 23.8 s, peak
  resident set 179 MB, 1908 units, against an OOM kill at 8.1 GB before.
- Parse decompresses a compressed snapshot **twice** where it decompressed once
  (`codex.ts:1402-1416`): the first pass builds the dedupe and user-event state that
  classifies earlier messages (`:1538-1598`), the second projects records (`:1922-1942`),
  and they shared one decoded buffer only because it was materialized. Keeping both passes
  without the buffer trades time for space. On the largest archive (416 MiB → 763 MiB, 57k
  records) the peak fell from 4118 MB to 702 MB with the same 8.1 s of parse time, so the
  extra decode is small next to JSON parsing. Staging stays (`codex.ts:2012-2013`,
  `opencode.ts:583-589`); how much of that peak it accounts for is still an open
  measurement.
- The action that failed for the user now completes: `--search` against an isolated index
  copy took 5 m 19 s peaking at 1.9 GB (the whole refresh, every provider) where it used to
  be killed. Discovery over the same tree peaks at 179 MB; the two numbers are reported
  separately because nothing sampled the refresh per stage, so the rest of that peak is
  unattributed. A second discovery against that index returns 0 units in 0.1 s at 83 MB —
  the unchanged-source skip working; the 1904 Codex rows written to `index_state` are what
  the gate at `codex.ts:749` reads.
- The public fallback decodes with `zstdDecompressSync`, which is one-shot: it collects a
  frame's compressed bytes and then its whole decoded output, so its bound is the largest
  frame, not the reader's buffers. The bounded claim is about the private-handle path:
  `createZstdFrameDecoder()` returns `NodePrivateZstdFrameDecoder` on the Node 22.22.2 this
  was measured on, checked against the built `packages/core/dist/vendor/dsh-zstd.js`. That
  version reaches the fallback only if the handle shape changes, so a test hides the private
  handle to force the selection and asserts the same lines; that covers correctness once the
  fallback is selected, not the selection a future Node makes.
- Both changes land in `vendor/dsh-zstd.ts`, a verbatim port with a documented sync
  procedure (`vendor/README.md`). The scanner class and `streamFrame` are local additions
  that the port does not carry, so the README's adaptation notes have to record them and a
  future sync has to keep them beside the ported functions.
- **Rejected:** head-only decode (changes the rejection table above); async streams (sync
  indexer and adapter contracts); keeping `readFileSync` and freeing earlier (the peak has
  already happened); a shared cross-provider line reader (DeepSeek and Pi need bytes).

**Verification.**

- `tests/codex-zst.test.mjs` keeps its parity assertions at equal strength: exact line
  content, `terminated`, offsets, not line counts.
- The reader is checked against an oracle it shares no code with: the scanner's frame ranges
  handed to `zstdDecompressSync`, the results concatenated and compared byte for byte with
  the source, and the same artifact's lines compared with the expected ones. Comparing the
  reader with itself would hide a dropped block. The fixture frames are a few KB, so this
  pins frame boundaries and line delivery rather than multi-block decoding: the 64 MiB
  fixture below is compared by hash instead, a frame whose plaintext is exactly one output
  block is checked for a complete line set, and the largest real archive was decoded the
  same way by hand.
- A valid head with a corrupt or torn tail through discover, parse and raw, plus the double
  damage case (corrupt second frame followed by a torn third) to pin the structural error's
  priority over the decode error; a zero-byte archive against a legal zero-output frame;
  frames smaller than the slice; a line and a UTF-8 sequence split across block boundaries;
  CRLF; an unterminated tail. The suite carries the tail and damage cases; the cross-block
  UTF-8, CRLF and short-read cases were run by hand as well, and not all of them are in it.
- An artifact rewritten in place from inside its own callback, so the scanned range no longer
  matches the file: the read rejects it as changed, and the next untouched artifact must still
  deliver exactly its own lines on the first attempt — that second half fails when a decoder
  is pooled without being reset. Two inputs: a longer second frame, which leaves the decoder
  part-way through a frame and is what the reset protects against; and a same-size rewrite
  with the same frame boundaries, where only the version fields differ (the test sets an
  mtime explicitly, because the filesystem's own timestamp resolution decides whether a
  same-size write moves it). The same read backs
  discovery's classification, so a mixed session-identity/guardian combination cannot leave
  it; nothing pauses inside discovery's one read to trigger the rewrite deterministically, so
  that assertion lives at the reader.
- Three different source conditions: a read that comes back short and then completes (must
  succeed), the file truncated below a scanned range (incomplete), and the path replaced by
  a different valid archive between scan and decode — the read returns the original
  descriptor's content, or rejects it when the version fields changed; what it cannot do is
  return a mix of the two.
- A first-line callback returning `false` with a checksum error behind it: one delivery,
  and the read still fails. A consumer that throws is not reported as a frame-validation
  failure — and it surfaces instead of a later frame's error, because the read stops at that
  callback. A read started from inside another read's callback keeps its own workspace and
  both return their own lines.
- A read to EOF with a discarding callback, in a subprocess, on one 64 MiB frame and on the
  same bytes as 64 frames: delivered bytes are compared with a hash of the source, and the
  resident set may grow by less than 120 MB over the read. Growth rather than an absolute
  high-water mark, so a Node build with a different module graph does not move the line.
  Chosen to discriminate: the previous reader grew by about 240 MB on the same fixture, this
  one by about 47 MB. A first-line test cannot see accumulation.
- The action that failed for the user: `--search` against an isolated copy of the index and
  the real archive tree completes, and a second run takes the unchanged-source skip.
- Same-workload before/after for discover, and for a full parse of the largest archive with
  the extra decode stated: wall time, peak RSS, unit classification, cache conditions.

**Out of scope.** Other providers' whole-file reads (kimi, copilot, minimax, pi,
antigravity-cli, and DeepSeek's header and checkpoint hashing) are listed in #341. Each
carries its own correctness constraint, such as raw-byte hashing or tree checkpoints, so
none of them is served by this reader. Record staging in Codex and OpenCode stays.
