// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Regression suite for 64-bit unsigned inode / NTFS File ID precision (> 2^53 - 1)
// across @obelisk/adaptive-watcher and all stat-fingerprinted built-in providers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createAdaptiveWatcher } from '../packages/adaptive-watcher/src/index.ts';
import { persist } from '../packages/core/src/persist.ts';
import { createAntigravityProvider } from '../packages/core/src/providers/antigravity.ts';
import { createClaudeProvider, rootTagFor } from '../packages/core/src/providers/claude.ts';
import { createCodexHostAntigravityProvider } from '../packages/core/src/providers/codexhost-antigravity.ts';
import { createCopilotProvider } from '../packages/core/src/providers/copilot.ts';
import { createDeepseekProvider } from '../packages/core/src/providers/deepseek.ts';
import {
  exactStatSync,
  storedStatIdMatches,
  withExactStatOverrideForTests,
} from '../packages/core/src/providers/exact-stat.ts';
import { createHermesProvider } from '../packages/core/src/providers/hermes.ts';
import { createKiroProvider } from '../packages/core/src/providers/kiro.ts';
import { createPiProvider } from '../packages/core/src/providers/pi.ts';
import { makeTempDir } from './temp-dirs.mjs';

// Adjacent Windows NTFS File IDs in MFT sequence 33 (`(33 << 48) | record`):
// Both exceed Number.MAX_SAFE_INTEGER (9,007,199,254,740,991) and round to the
// IDENTICAL IEEE-754 double `9288674231451652` when converted via `Number(...)`.
const NTFS_HIGH_INO_A = (33n << 48n) + 3n; // 9288674231451651n
const NTFS_HIGH_INO_B = (33n << 48n) + 4n; // 9288674231451652n
assert.equal(
  Number(NTFS_HIGH_INO_A),
  Number(NTFS_HIGH_INO_B),
  'precondition: adjacent high-sequence NTFS File IDs collide in 53-bit Number',
);

const SCHEMA_SQL = new URL('../packages/core/src/schema.sql', import.meta.url);

async function freshDb() {
  const { readFileSync } = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(SCHEMA_SQL, 'utf8'));
  return db;
}

test('exactStatSync preserves full 64-bit decimal ino/dev, safe JSON types, and legacy rounded double matching', () => {
  const dir = makeTempDir('obelisk-exact-stat-');
  const file = join(dir, 'probe.txt');
  writeFileSync(file, 'hello');

  const real = exactStatSync(file);
  assert.equal(typeof real.ino, 'string');
  assert.equal(typeof real.dev, 'string');
  assert.equal(real.size, 5);
  assert.equal(typeof real.inoJson, BigInt(real.ino) <= BigInt(Number.MAX_SAFE_INTEGER) ? 'number' : 'string');

  withExactStatOverrideForTests(
    () => ({ dev: 77n, ino: NTFS_HIGH_INO_A }),
    () => {
      const high = exactStatSync(file);
      assert.equal(high.ino, '9288674231451651');
      assert.equal(high.inoCursor, '9288674231451651u');
      assert.equal(high.inoJson, '9288674231451651');
      assert.equal(high.dev, '77');
      assert.equal(high.devCursor, '77');
      assert.equal(high.devJson, 77);
    },
  );

  // Exact `u`-tagged post-upgrade IDs vs pre-upgrade untagged rounded float match
  const roundedLegacy = String(Number(NTFS_HIGH_INO_A)); // "9288674231451652" (untagged!)
  assert.equal(storedStatIdMatches('77', '77'), true);
  assert.equal(storedStatIdMatches('9288674231451651u', '9288674231451651'), true);
  assert.equal(storedStatIdMatches('9288674231451652u', '9288674231451651'), false);
  // Post-upgrade even `u`-tagged ID ("9288674231451652u") NEVER matches adjacent odd ID ("9288674231451651") even with allowLegacyRoundedDouble!
  assert.equal(storedStatIdMatches('9288674231451652u', '9288674231451651', { allowLegacyRoundedDouble: true }), false);
  // Untagged >2^53 IDs are strictly pre-upgrade rounded doubles: rejected when false, accepted only when allowLegacyRoundedDouble is true
  assert.equal(storedStatIdMatches(roundedLegacy, '9288674231451651', { allowLegacyRoundedDouble: false }), false);
  assert.equal(storedStatIdMatches('9288674231451652', '9288674231451652', { allowLegacyRoundedDouble: false }), false);
  assert.equal(storedStatIdMatches(roundedLegacy, '9288674231451651', { allowLegacyRoundedDouble: true }), true);
  assert.equal(storedStatIdMatches('9288674231451653', '9288674231451651', { allowLegacyRoundedDouble: true }), false);
});

test('adaptive-watcher polling detects same-size same-mtime replacement across adjacent >2^53 bigint inodes', async () => {
  const dir = makeTempDir('obelisk-watcher-bigint-');
  const target = join(dir, 'state.db');
  writeFileSync(target, '1234');

  let currentIno = NTFS_HIGH_INO_A;
  const fixedNs = 1_750_000_000_123_456_000n;
  const invalidations = [];
  let scheduledPoll = null;

  const watcher = createAdaptiveWatcher({
    targets: [{ kind: 'file', path: target }],
    onInvalidate: (inv) => invalidations.push(inv),
    stat: async () => ({
      dev: 1n,
      ino: currentIno,
      size: 4n,
      mtimeMs: 1_750_000_000_123n,
      mtimeNs: fixedNs,
      isDirectory: () => false,
    }),
    timers: {
      setTimeout: (fn) => {
        scheduledPoll = fn;
        return 1;
      },
      clearTimeout: () => {
        scheduledPoll = null;
      },
    },
  });

  try {
    assert.ok(scheduledPoll, 'initial poll scheduled');
    const firstTick = scheduledPoll;
    scheduledPoll = null;
    await firstTick();
    assert.equal(invalidations.length, 1, 'initial baseline emits first observation');

    // Poll again with identical 64-bit inode -> no spurious invalidation
    const secondTick = scheduledPoll;
    scheduledPoll = null;
    await secondTick();
    assert.equal(invalidations.length, 1);

    // Replace file at exact same size and nanosecond mtime with adjacent 64-bit inode (collides in Number!)
    currentIno = NTFS_HIGH_INO_B;
    const thirdTick = scheduledPoll;
    scheduledPoll = null;
    await thirdTick();
    assert.equal(invalidations.length, 2, 'must detect >2^53 adjacent inode change without Number rounding loss');
  } finally {
    await watcher.close();
  }
});

test('all 8 upgraded providers detect same-size same-timestamp replacements across >2^53 adjacent inodes and heal legacy Claude cursors', async () => {
  const root = makeTempDir('obelisk-providers-bigint-');
  const fixedDate = new Date('2026-07-15T12:00:00.000Z');

  // 1. Claude: discover(), parse() full replay (not stale line-skip!), and legacy rounded-double rawClaude/self-heal
  {
    const db = await freshDb();
    const claudeDir = join(root, 'claude');
    const projDir = join(claudeDir, 'projects', '-work-b');
    mkdirSync(projDir, { recursive: true });
    const file = join(projDir, 'c1.jsonl');
    const lineA = JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'c1',
      timestamp: '2026-07-15T12:00:00.000Z',
      cwd: '/work/b',
      message: { role: 'user', content: 'ALPHA_MSG' },
    }) + '\n';
    const lineB = JSON.stringify({
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId: 'c1',
      timestamp: '2026-07-15T12:00:00.000Z',
      cwd: '/work/b',
      message: { role: 'user', content: 'BRAVO_MSG' },
    }) + '\n';
    assert.equal(Buffer.byteLength(lineA), Buffer.byteLength(lineB));
    writeFileSync(file, lineA);
    utimesSync(file, fixedDate, fixedDate);

    const claude = createClaudeProvider({ rootDir: claudeDir, defaultRoot: claudeDir });
    let cursorA;
    const fixedOverrideA = (p) => p === file
      ? { dev: 9n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime(), birthtimeMs: fixedDate.getTime() }
      : null;
    const fixedOverrideB = (p) => p === file
      ? { dev: 9n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime(), birthtimeMs: fixedDate.getTime() }
      : null;

    withExactStatOverrideForTests(fixedOverrideA, () => {
      const units = claude.discover({ lastCursor: () => null });
      assert.equal(units.length, 1);
      cursorA = persist(db, units[0], claude.parse(units[0], null));
    });
    assert.ok(cursorA.includes(`${NTFS_HIGH_INO_A}u`), `expected u-tagged exact 64-bit inode in Claude cursor: ${cursorA}`);

    // Legacy untagged rounded-double cursor ("9288674231451652") still allows rawClaude before refresh, AND schedules 1 self-healing refresh
    const legacyRoundedCursor = cursorA.replace(`${NTFS_HIGH_INO_A}u`, String(Number(NTFS_HIGH_INO_A)));
    withExactStatOverrideForTests(fixedOverrideA, () => {
      const rawHit = claude.raw({
        session: { id: 'c1', jsonl_path: file },
        messageUuid: 'u1',
        agentId: null,
        cursor: legacyRoundedCursor,
      });
      assert.ok(rawHit?.messageText?.includes('ALPHA_MSG'), 'legacy rounded double cursor must remain readable in rawClaude');
      const healUnits = claude.discover({ lastCursor: (k) => (k === file ? legacyRoundedCursor : null) });
      assert.equal(healUnits.length, 1, 'legacy rounded cursor must self-heal to u-tagged exact decimal on next discovery');
    });

    // Atomic replacement at identical size & timestamps with adjacent 64-bit inode B (even 9288674231451652n!) -> must re-discover AND re-parse line 1!
    writeFileSync(file, lineB);
    utimesSync(file, fixedDate, fixedDate);
    let cursorB;
    withExactStatOverrideForTests(fixedOverrideB, () => {
      const unitsB = claude.discover({ lastCursor: (k) => (k === file ? cursorA : null) });
      assert.equal(unitsB.length, 1, 'Claude must detect adjacent >2^53 inode replacement');
      cursorB = persist(db, unitsB[0], claude.parse(unitsB[0], cursorA));
    });
    assert.ok(cursorB.includes(`${NTFS_HIGH_INO_B}u`), `expected u-tagged exact 64-bit inode B in Claude cursor: ${cursorB}`);
    assert.equal(db.prepare("SELECT text FROM messages WHERE session_id = 'c1' AND uuid = 'u1'").get().text, 'BRAVO_MSG');

    // Post-upgrade `rawClaude` with even `INO_B` (`9288674231451652u`) MUST return null (never serve unindexed replacement!) if file is replaced by odd `INO_A` (`9288674231451651`)
    writeFileSync(file, lineA);
    utimesSync(file, fixedDate, fixedDate);
    withExactStatOverrideForTests(fixedOverrideA, () => {
      const unindexedRaw = claude.raw({
        session: { id: 'c1', jsonl_path: file },
        messageUuid: 'u1',
        agentId: null,
        cursor: cursorB,
      });
      assert.equal(unindexedRaw, null, 'post-upgrade u-tagged even inode cursor must never match adjacent odd replacement in rawClaude');
    });

    // Cross-store relocation check: post-upgrade store1 (`INO_B = ...652u`) must NEVER hijack unrelated store2 (`INO_A = ...651`)
    const store1 = join(root, 'claude-store1');
    const store2 = join(root, 'claude-store2');
    const store1File = join(store1, 'projects', '-work-b', 's1.jsonl');
    const store2File = join(store2, 'projects', '-work-b', 's1.jsonl');
    mkdirSync(join(store1, 'projects', '-work-b'), { recursive: true });
    mkdirSync(join(store2, 'projects', '-work-b'), { recursive: true });
    writeFileSync(store1File, lineB.replaceAll('"c1"', '"s1"'));
    writeFileSync(store2File, lineA.replaceAll('"c1"', '"s1"'));
    utimesSync(store1File, fixedDate, fixedDate);
    utimesSync(store2File, fixedDate, fixedDate);
    const defaultClaude = join(root, 'claude-default-unused');
    const store1Tag = rootTagFor(store1, defaultClaude);
    const store2Tag = rootTagFor(store2, defaultClaude);
    const pStore1 = createClaudeProvider({ rootDir: defaultClaude, defaultRoot: defaultClaude, sourceRoots: [store1] });
    let store1Cursor;
    withExactStatOverrideForTests(
      (p) => (p === store1File ? { dev: 9n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime(), birthtimeMs: fixedDate.getTime() } : null),
      () => {
        const [u1] = pStore1.discover({ lastCursor: () => null }).filter((u) => u.sessionId !== '');
        const gen = pStore1.parse(u1, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        store1Cursor = step.value;
      },
    );
    const pStore2 = createClaudeProvider({ rootDir: defaultClaude, defaultRoot: defaultClaude, sourceRoots: [store2] });
    withExactStatOverrideForTests(
      (p) => (p === store2File ? { dev: 9n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime(), birthtimeMs: fixedDate.getTime() } : null),
      () => {
        const s2Units = pStore2.discover({
          lastCursor: (k) => (k === store1File ? store1Cursor : null),
          previousCursor: (k) => (k === store1File ? store1Cursor : null),
          indexedSessions: () => [{ sessionId: `${store1Tag}:s1`, jsonlPath: store1File }],
        }).filter((u) => u.sessionId !== '');
        assert.equal(s2Units.length, 1);
        assert.equal(s2Units[0].sessionId, `${store2Tag}:s1`, 'store2 must get its own root tag, never store1 hijack');
      },
    );

    // Orphan subagent family (`mainPath` missing) with pre-upgrade rounded >2^53 `rootIdentity` verifies across alias relocation
    const orphanRealRoot = join(root, 'claude-orphan-real');
    const orphanAliasRoot = join(root, 'claude-orphan-alias');
    const orphanSubDir = join(orphanRealRoot, 'projects', '-work-b', 'orph1', 'subagents');
    mkdirSync(orphanSubDir, { recursive: true });
    symlinkSync(orphanRealRoot, orphanAliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const orphanMainAlias = join(orphanAliasRoot, 'projects', '-work-b', 'orph1.jsonl');
    const orphanMainReal = join(orphanRealRoot, 'projects', '-work-b', 'orph1.jsonl');
    writeFileSync(orphanMainReal, lineA.replaceAll('"c1"', '"orph1"'));
    writeFileSync(
      join(orphanSubDir, 'agent-1.jsonl'),
      JSON.stringify({
        type: 'user', uuid: 'ou1', parentUuid: null, sessionId: 'orph1', isSidechain: true, agentId: 'agent-1',
        timestamp: '2026-07-15T12:00:00.000Z', cwd: '/work/b', message: { role: 'user', content: 'orphan hi' },
      }) + '\n',
    );
    unlinkSync(orphanMainReal);
    const legacyRoundedRootId = `9:${String(Number(NTFS_HIGH_INO_A))}:${fixedDate.getTime()}`;
    const legacyOrphanMainCursor = `${fixedDate.getTime()}:1:100:${fixedDate.getTime()}:${String(Number(NTFS_HIGH_INO_A))}:9:${fixedDate.getTime()}:${legacyRoundedRootId}`;
    const orphanIssues = [];
    const pOrphan = createClaudeProvider({ rootDir: defaultClaude, defaultRoot: defaultClaude, sourceRoots: [orphanRealRoot] });
    withExactStatOverrideForTests(
      (p) => (typeof p === 'string' && p.endsWith('claude-orphan-real')
        ? { dev: 9n, ino: NTFS_HIGH_INO_A, birthtimeMs: fixedDate.getTime() }
        : null),
      () => {
        const orphanUnits = pOrphan.discover({
          lastCursor: (k) => (k === orphanMainAlias ? legacyOrphanMainCursor : null),
          previousCursor: (k) => (k === orphanMainAlias ? legacyOrphanMainCursor : null),
          indexedSessions: () => [{ sessionId: 'prior-alias-112233:orph1', jsonlPath: orphanMainAlias }],
          reportIncompleteInventory: (issue) => orphanIssues.push(issue),
        }).filter((u) => u.sessionId !== '');
        assert.deepEqual(orphanIssues, [], 'legacy rounded rootIdentity on orphan family must verify cleanly');
        assert.equal(orphanUnits.length, 1);
        assert.equal(orphanUnits[0].sessionId, 'prior-alias-112233:orph1');
      },
    );

    db.close();
  }

  // 2. DeepSeek (`fstatSync(fd, { bigint: true })`): detects replacement across adjacent >2^53 inodes
  {
    const db = await freshDb();
    const dshDir = join(root, 'dsh');
    const sesDir = join(dshDir, '--work-dsh--', 'd1');
    mkdirSync(sesDir, { recursive: true });
    const file = join(sesDir, 'session.jsonl');
    const makeDsh = (word) => [
      { type: 'session', version: 1, id: 'd1', createdAt: 1752580800000, cwd: '/work/dsh' },
      { type: 'user/message', seq: 1, time: 1752580801000, data: { id: 'du1', turn: 1, source: { kind: 'user' }, content: [{ type: 'text', text: word }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFileSync(file, makeDsh('DSH_SAME'));
    const dsh = createDeepseekProvider({ rootDir: dshDir, homeDir: root });
    let cursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 5n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const units = dsh.discover({ lastCursor: () => null });
        assert.equal(units.length, 1);
        cursorA = persist(db, units[0], dsh.parse(units[0], null));
      },
    );
    withExactStatOverrideForTests(
      () => ({ dev: 5n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const unitsB = dsh.discover({ lastCursor: () => cursorA });
        assert.equal(unitsB.length, 1, 'DeepSeek must detect adjacent >2^53 fstat inode change even when content/mtime match');
      },
    );
    // Pre-upgrade lossy JSON `number` inode (`!Number.isSafeInteger`) is rejected by `asMemberState` and heals to exact string
    const cursorParts = cursorA.split(':');
    const decodedState = JSON.parse(Buffer.from(cursorParts[2], 'base64url').toString('utf8'));
    for (const member of Object.values(decodedState.members)) {
      member.inode = Number(NTFS_HIGH_INO_A); // 9288674231451652 (unsafe JSON number!)
    }
    const legacyLossyDshCursor = `${cursorParts[0]}:${cursorParts[1]}:${Buffer.from(JSON.stringify(decodedState)).toString('base64url')}`;
    withExactStatOverrideForTests(
      () => ({ dev: 5n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const healDsh = dsh.discover({ lastCursor: () => legacyLossyDshCursor });
        assert.equal(healDsh.length, 1, 'DeepSeek must self-heal pre-upgrade unsafe number inode cursor');
      },
    );
    db.close();
  }

  // 3. Pi: snapshotCursor detects adjacent >2^53 inode replacement
  {
    const piDir = join(root, 'pi');
    mkdirSync(piDir, { recursive: true });
    const file = join(piDir, 'p1.jsonl');
    writeFileSync(
      file,
      [
        { type: 'session', version: 3, id: 'p1', timestamp: '2026-07-15T12:00:00.000Z', cwd: '/work/pi' },
        { type: 'message', id: 'm1', parentId: null, timestamp: '2026-07-15T12:00:01.000Z', message: { role: 'user', content: 'Pi hi' } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );
    const pi = createPiProvider({ rootDir: piDir, homeDir: root });
    let cursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 3n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const [u] = pi.discover({ lastCursor: () => null });
        const gen = pi.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        cursorA = step.value;
      },
    );
    assert.ok(cursorA.endsWith(`:${NTFS_HIGH_INO_A}`), `Pi cursor must carry exact 64-bit inode: ${cursorA}`);
    withExactStatOverrideForTests(
      () => ({ dev: 3n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const unitsB = pi.discover({ lastCursor: () => cursorA });
        assert.equal(unitsB.length, 1, 'Pi must re-discover on adjacent >2^53 inode replacement');
      },
    );
  }

  // 4. Antigravity: cursorFor & sameFile distinguish adjacent >2^53 inodes
  {
    const agDir = join(root, 'ag');
    const convId = '11111111-2222-3333-4444-555555555555';
    const logsDir = join(agDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'transcript.jsonl');
    writeFileSync(
      file,
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, timestamp: '2026-07-15T12:00:00.000Z', content: '<USER_REQUEST>\nAG\n</USER_REQUEST>' }) + '\n',
    );
    const ag = createAntigravityProvider({ rootDir: agDir, openDatabase: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
    let cursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 4n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const [u] = ag.discover({ lastCursor: () => null });
        const gen = ag.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        cursorA = step.value;
      },
    );
    assert.ok(cursorA.includes(`:${NTFS_HIGH_INO_A}:`), `Antigravity cursor must carry exact 64-bit inode: ${cursorA}`);
    withExactStatOverrideForTests(
      () => ({ dev: 4n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const unitsB = ag.discover({ lastCursor: () => cursorA });
        assert.equal(unitsB.length, 1, 'Antigravity must re-discover on adjacent >2^53 inode replacement');
      },
    );
  }

  // 5, 6, 7, 8. CodexHost-Antigravity, Kiro, Copilot, and Hermes signatures distinguish adjacent >2^53 inodes
  {
    // CodexHost-Antigravity
    const chRoot = join(root, 'ch');
    mkdirSync(join(chRoot, 'mapping-store', 'threads'), { recursive: true });
    mkdirSync(join(chRoot, 'antigravity-history'), { recursive: true });
    writeFileSync(
      join(chRoot, 'mapping-store', 'threads', 't1.json'),
      JSON.stringify({
        formatVersion: 1,
        harnessId: 'antigravity',
        state: 'ready',
        hostThreadId: 't1',
        nativeSessionRef: { harnessId: 'antigravity', nativeSessionId: 'n1' },
        cwd: '/work/ch',
        updatedAt: '2026-07-15T12:00:00.000Z',
      }),
    );
    writeFileSync(
      join(chRoot, 'antigravity-history', 't1.json'),
      JSON.stringify({ formatVersion: 1, nativeSessionId: 'n1', turns: [{ input: [{ type: 'text', text: 'hi' }], items: [], outcome: { status: 'succeeded' } }] }),
    );
    const ch = createCodexHostAntigravityProvider({ rootDir: chRoot });
    let chCursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 6n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const [u] = ch.discover({ lastCursor: () => null });
        const gen = ch.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        chCursorA = step.value;
      },
    );
    withExactStatOverrideForTests(
      () => ({ dev: 6n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        assert.equal(ch.discover({ lastCursor: () => chCursorA }).length, 1, 'CodexHost must detect >2^53 inode replacement');
      },
    );

    // Kiro
    const kiroRoot = join(root, 'kiro');
    mkdirSync(join(kiroRoot, 'sessions', 'cli'), { recursive: true });
    writeFileSync(
      join(kiroRoot, 'sessions', 'cli', 'k1.json'),
      JSON.stringify({ session_id: 'k1', cwd: '/work/kiro', session_state: { version: 'v1' } }),
    );
    writeFileSync(
      join(kiroRoot, 'sessions', 'cli', 'k1.jsonl'),
      JSON.stringify({ version: 'v1', kind: 'Prompt', data: { message_id: 'm1', meta: { timestamp: 1752580800000 }, content: [{ kind: 'text', data: 'hi' }] } }) + '\n',
    );
    const kiro = createKiroProvider({ rootDir: kiroRoot, dbPath: join(kiroRoot, 'none.sqlite3'), openDatabase: () => { throw new Error('unused'); } });
    let kiroCursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 7n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const [u] = kiro.discover({ lastCursor: () => null });
        const gen = kiro.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        kiroCursorA = step.value;
      },
    );
    withExactStatOverrideForTests(
      () => ({ dev: 7n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        assert.equal(kiro.discover({ lastCursor: () => kiroCursorA }).length, 1, 'Kiro must detect >2^53 inode replacement');
      },
    );

    // Copilot
    const cpRoot = join(root, 'copilot');
    const cpWs = join(cpRoot, 'workspaceStorage', 'ws1', 'GitHub.copilot-chat', 'transcripts');
    mkdirSync(cpWs, { recursive: true });
    writeFileSync(
      join(cpWs, 'cp1.jsonl'),
      JSON.stringify({ type: 'session.start', id: 'e0', timestamp: '2026-07-15T12:00:00.000Z', data: { sessionId: 'cp1', version: 1, context: { cwd: '/work/cp' } } }) + '\n',
    );
    const copilot = createCopilotProvider({ rootDir: cpRoot, chronicleDbPath: join(cpRoot, 'none.db') });
    let cpCursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 8n, ino: NTFS_HIGH_INO_A, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        const [u] = copilot.discover({ lastCursor: () => null });
        const gen = copilot.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        cpCursorA = step.value;
      },
    );
    withExactStatOverrideForTests(
      () => ({ dev: 8n, ino: NTFS_HIGH_INO_B, mtimeMs: fixedDate.getTime(), ctimeMs: fixedDate.getTime() }),
      () => {
        assert.equal(copilot.discover({ lastCursor: () => cpCursorA }).length, 1, 'Copilot must detect >2^53 inode replacement');
      },
    );

    // Hermes
    const hmRoot = join(root, 'hermes');
    mkdirSync(hmRoot, { recursive: true });
    const hmDbPath = join(hmRoot, 'state.db');
    const hmDb = new DatabaseSync(hmDbPath, { enableForeignKeyConstraints: false });
    hmDb.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version VALUES (32);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT, model_config TEXT,
        system_prompt TEXT, parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL,
        end_reason TEXT, message_count INTEGER DEFAULT 0, tool_call_count INTEGER DEFAULT 0,
        input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0, reasoning_tokens INTEGER DEFAULT 0, billing_provider TEXT,
        billing_base_url TEXT, billing_mode TEXT, estimated_cost_usd REAL, actual_cost_usd REAL,
        cost_status TEXT, cost_source TEXT, pricing_version TEXT, title TEXT, api_call_count INTEGER DEFAULT 0,
        handoff_state TEXT, handoff_platform TEXT, handoff_error TEXT, cwd TEXT,
        rewind_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, session_key TEXT,
        chat_id TEXT, chat_type TEXT, thread_id TEXT, git_branch TEXT, git_repo_root TEXT,
        compression_failure_cooldown_until REAL, compression_failure_error TEXT, display_name TEXT,
        origin_json TEXT, expiry_finalized INTEGER DEFAULT 0, compression_fallback_streak INTEGER NOT NULL DEFAULT 0,
        profile_name TEXT, system_prompt_hash TEXT, title_source TEXT, last_activity_at REAL,
        last_activity_description TEXT, last_activity_provenance TEXT,
        compression_ineffective_count INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        last_read_at REAL, git_metadata_generation INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
        compression_recovery_deadline REAL, tool_names TEXT, created_source TEXT,
        compression_overload_streak INTEGER NOT NULL DEFAULT 0, auto_archived INTEGER NOT NULL DEFAULT 0,
        runtime_revision INTEGER NOT NULL DEFAULT 0, runtime_generation INTEGER NOT NULL DEFAULT 0,
        transcript_revision INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (parent_session_id) REFERENCES sessions(id)
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id),
        role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
        timestamp REAL NOT NULL, token_count INTEGER, finish_reason TEXT, reasoning TEXT,
        reasoning_content TEXT, reasoning_details TEXT, codex_reasoning_items TEXT, codex_message_items TEXT,
        platform_message_id TEXT, observed INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
        compacted INTEGER NOT NULL DEFAULT 0, effect_disposition TEXT, api_content TEXT, display_kind TEXT,
        display_metadata TEXT, _compressed_summary INTEGER NOT NULL DEFAULT 0,
        display_identity BLOB, display_order INTEGER,
        message_uid TEXT, absorbed_message_uids TEXT, tool_call_uids TEXT, tool_call_uid TEXT
      );
      INSERT INTO sessions (id, source, model, title, started_at, ended_at, message_count, input_tokens, output_tokens, cwd)
        VALUES ('hm1', 'cli', 'claude-sonnet-4-6', 'Hermes Test', 1752580800, 1752580801, 1, 10, 5, '/work/hm');
      INSERT INTO messages (id, session_id, role, content, timestamp, token_count)
        VALUES (1, 'hm1', 'user', 'hi hermes', 1752580800, 10);
    `);
    hmDb.close();
    const hermes = createHermesProvider({ rootDir: hmRoot, openStore: (p) => new DatabaseSync(p, { readOnly: true }) });
    let hmCursorA;
    withExactStatOverrideForTests(
      () => ({ dev: 10n, ino: NTFS_HIGH_INO_A, mtimeMs: 1_700_000_000_000, ctimeMs: 1_700_000_000_000 }),
      () => {
        const [u] = hermes.discover({ lastCursor: () => null });
        const gen = hermes.parse(u, null);
        let step = gen.next();
        while (!step.done) step = gen.next();
        hmCursorA = step.value;
      },
    );
    withExactStatOverrideForTests(
      () => ({ dev: 10n, ino: NTFS_HIGH_INO_B, mtimeMs: 1_700_000_000_000, ctimeMs: 1_700_000_000_000 }),
      () => {
        assert.equal(hermes.discover({ lastCursor: () => hmCursorA }).length, 1, 'Hermes must detect >2^53 store inode replacement');
      },
    );
  }
});
