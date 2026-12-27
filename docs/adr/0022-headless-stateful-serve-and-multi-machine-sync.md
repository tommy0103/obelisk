# Headless stateful turn server (`obelisk serve`) and zero-ops multi-machine sync (`obelisk remote`)

**Context.** Obelisk users increasingly run coding agents across multiple
machines — a laptop, a desktop workstation, and headless devboxes — while
wanting every agent and the Desktop UI to query one unified session and memory
index without deploying Postgres, Redis, or a separate `@obelisk/server`
package. At the same time, [ADR-0002](0002-two-tier-runtime-contract.md) fixes
the agent-facing Tier 1 retrieval contract at four verbs (`--build`, `--search`,
`--query`, `--attune`), [ADR-0006](0006-write-transaction-rollback-and-concurrency.md)
establishes `writer.lock.sqlite` and daemon heartbeat deference, and
[ADR-0019](0019-usf-canonical-waist-and-lossless-turn-persistence.md)
establishes USF v1 (`usf_sessions` + `usf_turns`) as Obelisk's lossless
self-contained turn store.

Building a multi-machine store inside `@obelisk-apps/cli` must solve six
structural problems:

1. **Multi-machine identity and VM-clone safety:** Two machines (or a cloned
   VM/backup directory) can share raw provider session IDs (`ses-1`) or a copied
   `~/.obelisk/machine.json` without silently overwriting each other's turns,
   while the server's own local transcripts must continue live discovery and
   unprefixed primary keys.
2. **Stateful incremental turn sync and giant-turn OOM resistance:** Re-uploading
   multi-megabyte transcripts on every turn wastes bandwidth and memory, while
   buffering oversized base64/tool-output turns or concurrent sync batches in the
   HTTP process risks heap OOM.
3. **Concurrent single-writer SQLite throughput and Desktop coexistence:** Ten
   active agent sessions pushing concurrently must not thrash SQLite `BUSY` locks
   or block Electron `Obelisk.app` atomic database replacement (`rename`) on
   POSIX or Windows.
4. **Remote CodeAct `--query` isolation and memory bounds:** Executing arbitrary
   `--query` scripts inside the primary HTTP event loop would let an infinite
   loop or giant result stall or crash the server.
5. **Cross-machine memory portability:** `remember()` files written on Machine B
   do not exist at Machine B's local path on Server A's filesystem when Machine C
   calls `raw(memoryId)` or `memories({ includeContent: true })`.
6. **Zero-ops survivability across reboots:** After running `obelisk remote set`
   once, background transcript syncing and server hosting must survive reboots
   without root privileges or polluting `npm test` host environments.

**Decision.** Embed a peer-capable, Layer-tiered **Headless Stateful Turn
Server** (`obelisk serve`) and **Remote-Primary Client Runtime**
(`obelisk remote`) directly into `@obelisk/core` and `@obelisk-apps/cli`:

1. **Two-tier network security boundary (Layer 1 Private vs Layer 2 Public Bastion).**
   - Layer 1 (`obelisk serve`, landed in PR 1) fails closed on wildcard
     (`0.0.0.0`, `::`), public Internet IPs (including IPv4-mapped IPv6
     `::ffff:<public>`), and arbitrary hostnames, permitting only loopback,
     Tailscale CGNAT/ULA (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`, auto-detected
     via `--tailscale`), and RFC1918/IPv6-ULA private LAN interfaces.
   - `<dataDir>/server.json` (`0600`) stores only SHA-256 digests (`token_sha256`
     and per-machine `secret_sha256`), never plaintext credentials. Every HTTP
     endpoint validates authentication headers in constant time
     (`crypto.timingSafeEqual`) before reading a single request body byte and
     sets `X-Content-Type-Options: nosniff` + `Cache-Control: no-store` while
     rejecting `OPTIONS` CORS preflights (`405`).
   - Both Layer 1 and Layer 2 execute all remote `/v1/rpc/query` and
     `/v1/rpc/attune` CodeAct scripts inside the 4-layer **QuickJS-NG WASM**
     sandbox (`packages/core/src/quickjs-runner.ts`, bundled offline into
     `packages/cli/dist/quickjs/` with zero runtime npm dependencies), completely
     eliminating server-side V8 `node:vm` execution. Layer 2 (`--public` Bastion
     mode) adds TLS (`ECDSA P-384`), 5-minute single-use `obelisk serve pair
     [--role full|ingest-only]` tokens, and client Ed25519 request signing in PR 3.

2. **Machine identity (`machine.json`), `<machine_id>@<session_id>` remote scoping, and local unfencing.**
   - `<dataDir>/machine.json` (`0600`) persists `{ machine_id: "m_<32-hex>", machine_secret, machine_name, host_fingerprint }`.
   - If a non-null OS `host_fingerprint` (`IOPlatformUUID`, `/etc/machine-id`,
     or Windows `MachineGuid`) mismatches on startup — or if the server returns
     `409 machine_id_conflict` during registration — the client automatically
     rotates `machine.json` and resets `sync-state.sqlite` cursors so cloned VMs
     never collide.
   - Remote sessions pushed to `obelisk serve` are persisted as `'self-contained'`
     with deterministic primary key `<authenticated_machine_id>@<raw_session_id>`
     (`scopeSessionId: 'remote-machine'`), preventing cross-machine session
     overwrites and restricting `deletions` to each machine's own namespace.
   - Local sessions indexed on the server host stamp `sessions.machine_id = localMachine.machine_id`
     while keeping raw unprefixed session IDs; `classifyUsfSessions(db, schema, { localMachineId })`
     unfences `machine_id === localMachineId` so first-party SQL filters
     (`WHERE machine_id = ?`) and live local transcript watching work together.

3. **Floway-inspired `previous_head` delta sync and `64 KiB` streaming CAS (`blobs/`).**
   - Each session's turn vector defines a deterministic head digest
     `head_1_<sha256(turn_ids)>`. Clients push `{ mode: "patch", previous_head, replace_from, turns }`
     over `zstd` or `deflate` (`maxOutputLength = 32 MiB` zip-bomb cap); the
     server maintains a 512-entry LRU head cache (`SessionHeadsLru`) and falls
     back cleanly to `{ mode: "envelope" }` turn-digest reconciliation on cache
     or compaction divergence without duplicating unchanged turns.
   - Oversized turns (`> 4 MiB` raw JCS or `> 2 MiB` compressed) spill out
     of SQLite B-tree pages into `<dataDir>/blobs/<sha256>.<zst|deflate>` via
     `HEAD / PUT /v1/blobs/:sha256` (`64 KiB` streaming SHA-256 verification to
     `.staging/*.tmp` + atomic rename) and store compact JSON pointers under
     `codec IN ('zstd+cas', 'deflate+cas')` in `usf_turns`, decoded transparently
     by `persist-usf`, `raw()`, and `trace export`.

4. **Dedicated `Writer Worker` Group Commit, lease-scoped SQLite handles, and read-only `QueryPool`.**
   - `/v1/sync/push` is gated by an HTTP-layer backpressure semaphore
     (`<= 2` inflight bodies and `<= 16 MiB` compressed bytes) and transfers
     `ArrayBuffer` payloads zero-copy into a dedicated `node:worker_threads`
     `Writer Worker` that coalesces queued machine batches into a single
     `BEGIN IMMEDIATE ... COMMIT` Group Commit with per-session `SAVEPOINT`
     fault isolation.
   - `Writer Worker` opens and closes its writable `DatabaseSync` strictly
     inside `writer.lock.sqlite` (releasing both `db.close()` and the lease
     before posting responses) and publishes `__serve_heartbeat__`, yielding
     gracefully whenever Desktop `Obelisk.app`'s `__app_heartbeat__` is fresh so
     POSIX/Windows atomic database replacement (`replaceDbWithTemp`) never hits
     held file handles or orphaned WAL sidecars.
   - Remote `--query` and `--attune` scripts execute inside a pooled read-only
     child-process `QueryPool` (`low=2`, `medium=4` default, `high=8`, `1..32`,
     `60s` idle reap, Node `--permission` read-only allowlist excluding
     `<dataDir>/server.json` and `machine.json` with zero `fs.write` /
     `child_process` / `worker_threads` permissions, `enableDefensive(true)`,
     `16 MiB` streaming serialized response cap, `30s` per-step JS interrupt /
     `SIGKILL` watchdog + `120s` total timeout). Each execution instantiates a
     fresh ephemeral QuickJS-NG `WebAssembly.Instance` capped at `512` pages
     (`32 MiB` hard linear memory ceiling, discarded on return) communicating
     with the host exclusively via pure JSON strings (`__obelisk_host_call`) and
     brokering `--attune` mutations over synchronous frame IPC to the parent
     HTTP server.

5. **Cross-machine hosted memories (`memories/<machine_id>/`) and dual-lane client sync.**
   - Remote `--attune` `remember()` calls bundle referenced local Markdown files
     (`<= 1 MiB`) and persist them atomically under
     `<dataDir>/memories/<authenticated_machine_id>/<project_slug>/<memory_id>.md`;
     `query.raw(memoryId)` and `memories({ includeContent: true })` read full
     memory Markdown directly across machines without filesystem coupling.
   - Once `obelisk remote set <url> --token <tok>` writes `<dataDir>/remote.json`
     (`0600`), the existing agent CLI verbs (`--search`, `--query`, `--attune`,
     `--build`, `trace export|import|view`) transparently route to the remote
     primary (overridable via `OBELISK_REMOTE_URL`/`OBELISK_REMOTE_TOKEN` or
     `--local`). Pre-query Fast-Lane flushes (`< 512 KiB`, `1500ms` budget)
     keep live turns fresh without blocking on multi-megabyte Bulk-Lane
     backfills (`4 MiB` progressive turn-prefix chunks in `sync-state.sqlite`),
     and local `.jsonl` cleanup tombstones never delete remote sessions
     ([ADR-0019 §3](0019-usf-canonical-waist-and-lossless-turn-persistence.md)).

6. **Zero-root cross-platform autostart, test isolation, and optional `@parcel/watcher`.**
   - `obelisk serve start` and `obelisk remote set` register user-level login
     services (`~/Library/LaunchAgents/com.obelisk.<kind>.plist`,
     `~/.config/systemd/user/obelisk-<kind>.service`, or Windows
     `schtasks /SC ONLOGON /RL LIMITED` with `windowsHide`) pinning
     `[process.execPath, obeliskEntryPath]` with zero secrets on `argv`.
   - Custom `HOME`, `OBELISK_HOME`, XDG overrides, test runners, and headless
     containers automatically switch to a `dataDir`-scoped detached background
     daemon (`daemon-<kind>.pid.json`) with `< 1ms` CLI lazy PID/version
     self-revive, guaranteeing `npm test` never modifies host OS services.
   - `@obelisk-apps/cli` declares `@parcel/watcher` under `optionalDependencies`
     so normal installs get low-overhead native filesystem events while
     `--omit=optional` or minimal environments degrade seamlessly to
     `@obelisk/adaptive-watcher`'s pure-Node polling loop.

**Consequences.** Any machine with `@obelisk-apps/cli` installed can act as a
private/Tailscale Obelisk server or sync client without changing `SKILL.md` or
agent invocation habits, without opening a public port by accident, and without
contending with `Obelisk.app` on shared hosts.
