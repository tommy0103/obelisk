// Real Electron/better-sqlite3 concurrency test (docs/adr/0006 Phase 2).
// Run: cd app && npx electron tests/electron-concurrency.mjs
//
// Exercises actual dual-connection contention against a WAL database using the
// Electron-ABI better-sqlite3 that the app uses in production.
import { app } from 'electron';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { buildIndex } from '../out/main/indexer.js';

let failures = 0;
const childScript = join(dirname(fileURLToPath(import.meta.url)), 'electron-concurrency-child.mjs');
function assert(condition, msg) {
  if (!condition) { console.error('FAIL:', msg); failures++; }
  else console.log('PASS:', msg);
}

function spawnChild(mode, payload) {
  return spawn(process.execPath, [childScript, mode, JSON.stringify(payload)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

function lineReader(child) {
  const lines = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on('line', line => {
    lines.push(line);
    for (const waiter of [...waiters]) {
      if (!line.startsWith(waiter.prefix)) continue;
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(line);
    }
  });
  return {
    waitFor(prefix) {
      const existing = lines.find(line => line.startsWith(prefix));
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => waiters.push({ prefix, resolve }));
    },
  };
}

async function waitForSuccess(child) {
  let code = child.exitCode;
  if (code === null) [code] = await once(child, 'exit');
  assert(code === 0, `child exited successfully, code=${code}`);
}

async function run() {
  const home = mkdtempSync(join(tmpdir(), 'obelisk-electron-concurrency-'));
  const dbPath = join(home, '.obelisk', 'obelisk.sqlite');
  const projectsDir = join(home, '.claude', 'projects');
  const projDir = join(projectsDir, '-proj');
  mkdirSync(join(home, '.obelisk'), { recursive: true });
  mkdirSync(projDir, { recursive: true });

  function msg(uuid) {
    return JSON.stringify({
      uuid, type: 'user', timestamp: '2026-06-10T10:00:00Z', cwd: '/tmp',
      message: { role: 'user', content: `concurrent ${uuid}` },
    }) + '\n';
  }
  for (let i = 0; i < 20; i++) {
    writeFileSync(join(projDir, `s${i}.jsonl`), msg(`m${i}`));
  }

  console.log('--- Test 1: buildIndex with real better-sqlite3 ---');
  const result = buildIndex({
    force: true,
    claudeDir: join(home, '.claude'),
    codexDir: join(home, '.codex'),
    projectsDir,
    dbPath,
    DatabaseImpl: Database,
  });
  assert(result.files === 20, `indexed 20 files, got ${result.files}`);
  assert(result.skipped === 0, `no files skipped, got ${result.skipped}`);

  console.log('--- Test 2: concurrent reader during write ---');
  const reader = new Database(dbPath, { readonly: true });
  reader.pragma('journal_mode = WAL');
  const readStmt = reader.prepare('SELECT COUNT(*) AS c FROM sessions');
  const beforeCount = readStmt.get().c;
  assert(beforeCount === 20, `reader sees 20 sessions, got ${beforeCount}`);
  // Incremental build concurrent with open reader
  const result2 = buildIndex({
    force: false,
    claudeDir: join(home, '.claude'),
    codexDir: join(home, '.codex'),
    projectsDir,
    dbPath,
    DatabaseImpl: Database,
  });
  assert(result2.skipped === 0, `concurrent build no skips, got ${result2.skipped}`);
  const duringCount = readStmt.get().c;
  assert(duringCount === 20, `reader snapshot stable, got ${duringCount}`);
  reader.close();

  console.log('--- Test 3: a real concurrent writer releases within the lease budget ---');
  const lockPath = join(dirname(dbPath), 'writer.lock.sqlite');
  const buildOptions = {
    force: false,
    claudeDir: join(home, '.claude'),
    codexDir: join(home, '.codex'),
    projectsDir,
    dbPath,
    writerLeaseWaitMs: 1500,
  };
  const holder = spawnChild('holder', { lockPath });
  const holderLines = lineReader(holder);
  await holderLines.waitFor('READY');
  const contendedBuild = spawnChild('build', { options: buildOptions });
  const buildLines = lineReader(contendedBuild);
  await buildLines.waitFor('STARTING');
  const startedAt = Date.now();
  await delay(200);
  holder.stdin.write('release\n');
  const resultLine = await buildLines.waitFor('RESULT ');
  const result3 = JSON.parse(resultLine.slice('RESULT '.length));
  const waitedMs = Date.now() - startedAt;
  assert(result3.deferred === false, `contended build completed, reason=${result3.reason}`);
  assert(result3.skipped === 0, `contended build skipped no files, got ${result3.skipped}`);
  assert(waitedMs >= 150, `build overlapped the held lease for ${waitedMs}ms`);
  await Promise.all([waitForSuccess(holder), waitForSuccess(contendedBuild)]);

  console.log('--- Test 4: persistent writer contention is bounded ---');
  const persistentHolder = spawnChild('holder', { lockPath });
  const persistentHolderLines = lineReader(persistentHolder);
  await persistentHolderLines.waitFor('READY');
  const boundedBuild = spawnChild('build', { options: { ...buildOptions, writerLeaseWaitMs: 200 } });
  const boundedLines = lineReader(boundedBuild);
  await boundedLines.waitFor('STARTING');
  const boundedStartedAt = Date.now();
  const boundedResultLine = await boundedLines.waitFor('RESULT ');
  const boundedResult = JSON.parse(boundedResultLine.slice('RESULT '.length));
  const boundedMs = Date.now() - boundedStartedAt;
  assert(boundedResult.deferred === true, 'persistent contention returns deferred');
  assert(boundedResult.reason === 'writer_busy', `persistent contention reason=${boundedResult.reason}`);
  assert(boundedMs < 1000, `persistent contention returned within budget (${boundedMs}ms)`);
  persistentHolder.stdin.write('release\n');
  await Promise.all([waitForSuccess(persistentHolder), waitForSuccess(boundedBuild)]);

  console.log('--- Test 5: ZCode source opens through the Electron SQLite binding ---');
  const zcodeRoot = join(home, '.zcode', 'cli');
  mkdirSync(join(zcodeRoot, 'db'), { recursive: true });
  copyFileSync(new URL('../../tests/fixtures/zcode/zcode-real-aggregate.sqlite', import.meta.url),
    join(zcodeRoot, 'db', 'db.sqlite'));
  const zcodeIndexPath = join(home, 'zcode-index.sqlite');
  const zcodeResult = buildIndex({
    force: true,
    claudeDir: join(home, '.missing-claude'),
    codexDir: join(home, '.missing-codex'),
    projectsDir: join(home, '.missing-claude', 'projects'),
    providerRoots: { zcode: zcodeRoot },
    dbPath: zcodeIndexPath,
    DatabaseImpl: Database,
  });
  const zcodeIndex = new Database(zcodeIndexPath, { readonly: true });
  const zcodeSessions = zcodeIndex.prepare("SELECT COUNT(*) c FROM sessions WHERE source='zcode'").get().c;
  assert(zcodeResult.complete === true, 'the Electron ZCode inventory is complete');
  assert(zcodeSessions === 17, `the Electron binding indexes all 17 ZCode sessions, got ${zcodeSessions}`);
  zcodeIndex.close();

  console.log('--- Test 6: Devin store opens through the Electron SQLite binding ---');
  const devinRoot = join(home, 'devin', 'cli');
  mkdirSync(devinRoot, { recursive: true });
  const devinStore = new Database(join(devinRoot, 'sessions.db'));
  devinStore.pragma('journal_mode = WAL');
  devinStore.exec(readFileSync(new URL('../../tests/fixtures/devin/schema.sql', import.meta.url), 'utf8'));
  devinStore.prepare(`INSERT INTO sessions (id, working_directory, backend_type, model, agent_mode, created_at, last_activity_at, title, main_chain_id)
    VALUES ('electron-otter', '/work', 'windsurf', 'model', 'bypass', 1794000000, 1794000001, 'Electron', 2)`).run();
  const devinNode = devinStore.prepare('INSERT INTO message_nodes (session_id, node_id, parent_node_id, chat_message, created_at) VALUES (?, ?, ?, ?, ?)');
  devinNode.run('electron-otter', 1, null, JSON.stringify({ message_id: 'u1', role: 'user', content: 'hello', metadata: { is_user_input: true, created_at: '2026-11-06T20:00:00Z' } }), 1794000000);
  devinNode.run('electron-otter', 2, 1, JSON.stringify({ message_id: 'a1', role: 'assistant', content: 'hi', tool_calls: [], metadata: { created_at: '2026-11-06T20:00:01Z' } }), 1794000001);
  const devinIndexPath = join(home, 'devin-index.sqlite');
  const devinResult = buildIndex({
    force: true,
    claudeDir: join(home, '.missing-claude'),
    codexDir: join(home, '.missing-codex'),
    projectsDir: join(home, '.missing-claude', 'projects'),
    providerRoots: { devin: devinRoot },
    dbPath: devinIndexPath,
    DatabaseImpl: Database,
  });
  devinStore.close();
  const devinIndex = new Database(devinIndexPath, { readonly: true });
  const devinMessages = devinIndex.prepare("SELECT COUNT(*) c FROM messages WHERE source='devin' AND visibility='visible'").get().c;
  assert(devinResult.complete === true, 'the Electron Devin inventory is complete');
  assert(devinMessages === 2, `the Electron binding indexes both Devin messages while the store is open, got ${devinMessages}`);
  devinIndex.close();

  console.log('--- Test 7: MiniMax store opens through the Electron SQLite binding ---');
  const minimaxRoot = join(home, 'minimax');
  const minimaxSessionDir = join(minimaxRoot, 'v2', 'sessions', '2026', '11', '27', '20-00-00-000-session_bXZzX2VsZWN0cm9u');
  mkdirSync(minimaxSessionDir, { recursive: true });
  mkdirSync(join(minimaxRoot, 'v2', 'sqlite'), { recursive: true });
  writeFileSync(join(minimaxSessionDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    sessionId: 'mvs_electron',
    createdAtMs: 1795810000000,
    updatedAtMs: 1795810002000,
    source: 'local-runtime',
    layout: 'v2-final-dated-session',
  }));
  writeFileSync(join(minimaxSessionDir, 'messages.jsonl'), [
    JSON.stringify({
      message_id: 'msg-user-v1-e1',
      turn_id: 't1',
      message: { role: 'user', content: [{ type: 'text', text: 'hello minimax' }], timestamp: 1795810000000 },
    }),
    JSON.stringify({
      message_id: 'msg-e2',
      turn_id: 't1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'hi from minimax' }], timestamp: 1795810001000 },
    }),
  ].join('\n') + '\n');
  const minimaxStore = new Database(join(minimaxRoot, 'v2', 'sqlite', 'runtime-state.sqlite'));
  minimaxStore.pragma('journal_mode = WAL');
  minimaxStore.exec(readFileSync(new URL('../../tests/fixtures/minimax/schema.sql', import.meta.url), 'utf8'));
  minimaxStore.prepare(`INSERT INTO local_runtime_sessions
    (session_id, record_json, updated_at_ms, columnar_version, session_kind, visibility, workspace_dir, title, created_at_ms)
    VALUES ('mvs_electron', '{}', 1795810002000, 3, 'conversation', 'visible', '/work', 'Electron MiniMax', 1795810000000)`).run();
  const minimaxIndexPath = join(home, 'minimax-index.sqlite');
  const minimaxResult = buildIndex({
    force: true,
    claudeDir: join(home, '.missing-claude'),
    codexDir: join(home, '.missing-codex'),
    projectsDir: join(home, '.missing-claude', 'projects'),
    providerRoots: { minimax: minimaxRoot },
    dbPath: minimaxIndexPath,
    DatabaseImpl: Database,
  });
  minimaxStore.close();
  const minimaxIndex = new Database(minimaxIndexPath, { readonly: true });
  const minimaxSessions = minimaxIndex.prepare("SELECT title FROM sessions WHERE source='minimax'").all();
  const minimaxMessages = minimaxIndex.prepare("SELECT COUNT(*) c FROM messages WHERE source='minimax' AND visibility='visible'").get().c;
  assert(minimaxResult.complete === true, 'the Electron MiniMax inventory is complete');
  assert(minimaxSessions.length === 1 && minimaxSessions[0].title === 'Electron MiniMax', 'the Electron binding enriches MiniMax session title while the store is open');
  assert(minimaxMessages === 2, `the Electron binding indexes both MiniMax messages, got ${minimaxMessages}`);
  minimaxIndex.close();

  console.log('--- Test 8: Dim store opens through the Electron SQLite binding ---');
  const dimRoot = join(home, 'dim');
  mkdirSync(join(dimRoot, 'rust'), { recursive: true });
  const dimStore = new Database(join(dimRoot, 'rust', 'dimcode.sqlite'));
  dimStore.pragma('journal_mode = WAL');
  dimStore.exec(readFileSync(new URL('../../tests/fixtures/dim/upstream-v65-schema.sql', import.meta.url), 'utf8'));
  dimStore.exec(readFileSync(new URL('../../tests/fixtures/dim/captured-rows.sql', import.meta.url), 'utf8'));
  const dimIndexPath = join(home, 'dim-index.sqlite');
  const dimResult = buildIndex({
    force: true,
    claudeDir: join(home, '.missing-claude'),
    codexDir: join(home, '.missing-codex'),
    projectsDir: join(home, '.missing-claude', 'projects'),
    providerRoots: { dim: dimRoot },
    dbPath: dimIndexPath,
    DatabaseImpl: Database,
  });
  dimStore.close();
  const dimIndex = new Database(dimIndexPath, { readonly: true });
  const dimSessions = dimIndex.prepare("SELECT COUNT(*) c FROM sessions WHERE source='dim'").get().c;
  const dimSubagents = dimIndex.prepare("SELECT COUNT(*) c FROM subagents WHERE agent_id LIKE 'dim:%'").get().c;
  assert(dimResult.complete === true, 'the Electron Dim inventory is complete');
  assert(dimSessions === 4, `the Electron binding indexes all 4 Dim sessions while the WAL store is open, got ${dimSessions}`);
  assert(dimSubagents === 1, `the Electron binding preserves the Dim collaborative member subagent, got ${dimSubagents}`);
  dimIndex.close();

  rmSync(home, { recursive: true, force: true });
  console.log('---');
  console.log(failures ? `${failures} TEST(S) FAILED` : 'ALL TESTS PASSED');
  process.exitCode = failures ? 1 : 0;
}

app.whenReady().then(run).finally(() => app.quit());
