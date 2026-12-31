// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Tier 1 contract golden tests (see docs/adr/0002-two-tier-runtime-contract.md).
//
// These lock the four-verb CLI I/O envelope at the process boundary so the
// upcoming TypeScript / runtime-core refactor cannot silently change what an
// agent (through the CLI or a future MCP transport) observes on stdout:
//   --build   -> { ok: true, db }
//   --search  -> JSON array
//   --query   -> pretty-printed JSON result, or { error, stack } + exit 1 on throw
//   --attune  -> pretty-printed JSON result, or { error, stack } + exit 1 on throw
//
// The sandbox contract (query cannot call attune helpers, attune exposes only
// remember/forget, etc.) is covered separately in runtime.test.mjs; this file is
// only about the transport envelope.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { QUERY_CONTRACT } from '../packages/core/src/query-contract.ts';
import { runCli as runRuntime } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

function tempHome() {
  const home = makeTempDir('obelisk-cli-envelope-');
  mkdirSync(join(home, '.claude'), { recursive: true });
  return home;
}

function populatedSearchHome() {
  const home = tempHome();
  // Adapt the captured Claude user-record shape; content, IDs and cwd are
  // controlled test data, indexed by the real CLI rather than inserted mocks.
  const captured = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).find(row => row.type === 'user');
  const projectPath = join(home, 'project_%');
  const fullText = `${'prefix '.repeat(20)}needle ${'suffix '.repeat(20)}constructor toString __proto__ --help --limit --nonce --context-limit`;
  for (const [id, cwd] of [['target', projectPath], ['other', join(home, 'project_X')]]) {
    const dir = join(home, '.claude', 'projects', id);
    mkdirSync(dir, { recursive: true });
    const rows = ['context before', fullText, 'context after'].map((content, index) => ({
      ...captured,
      sessionId: `${id}-session`, uuid: `${id}-${index}`, cwd,
      parentUuid: index === 0 ? null : `${id}-${index - 1}`,
      timestamp: `2026-09-28T10:00:0${index}.000Z`,
      message: { role: 'user', content },
    }));
    writeFileSync(join(dir, `${id}-session.jsonl`), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  }
  return { home, projectPath, fullText };
}

test('--build emits { ok: true, db } pointing at the resolved db path', () => {
  const home = tempHome();
  const result = runRuntime(['--build'], { home });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(typeof payload.db, 'string');
  assert.ok(
    payload.db.endsWith(join('.obelisk', 'obelisk.sqlite')),
    `db path should resolve under HOME/.obelisk, got ${payload.db}`,
  );
});

test('--search emits a JSON array envelope', () => {
  const home = tempHome();
  const result = runRuntime(['--search', 'zzznomatchzzz'], { home });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.ok(Array.isArray(payload), 'search must return a JSON array');
});

test('--query returns a pretty-printed JSON result on success', () => {
  const home = tempHome();
  const scriptPath = join(home, 'ok.mjs');
  writeFileSync(scriptPath, 'return { answer: 42 };');

  const result = runRuntime(['--query', scriptPath], { home });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { answer: 42 });
  // Pretty-printed with two-space indentation (JSON.stringify(r, null, 2)).
  assert.match(result.stdout, /\n {2}"answer": 42/);
});

test('--query surfaces a throw as { error, stack } and exits 1', () => {
  const home = tempHome();
  const scriptPath = join(home, 'boom.mjs');
  writeFileSync(scriptPath, "throw new Error('boom-envelope');");

  const result = runRuntime(['--query', scriptPath], { home });

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.error, 'boom-envelope');
  assert.equal(typeof payload.stack, 'string');
});

test('--query --help says the file is JavaScript, return prints the result, and help() lists what a script can call', () => {
  const { home } = populatedSearchHome();
  const top = runRuntime(['--help'], { home });
  assert.equal(top.status, 0, top.stderr || top.stdout);
  assert.match(top.stdout, /return help\(\)/, 'agents start from --help, so it must lead to help()');
  assert.match(top.stdout, /obelisk --query --help/);

  const result = runRuntime(['--query', '--help'], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /JavaScript/);
  assert.match(result.stdout, /return value is printed as JSON/);
  assert.equal(runRuntime(['--query', '-h'], { home }).stdout, result.stdout);

  // Everything the help tells an agent to write must run as printed.
  const scripts = result.stdout.match(/^ {2}return .*?;/gm);
  assert.equal(scripts?.length, 5, 'four help() forms and the example');
  const scriptPath = join(home, 'from-help.js');
  const outputs = scripts.map(script => {
    writeFileSync(scriptPath, script);
    const run = runRuntime(['--query', scriptPath], { home });
    assert.equal(run.status, 0, `${script}: ${run.stderr || run.stdout}`);
    return JSON.parse(run.stdout);
  });
  assert.ok(outputs[0].helpers.includes('sql'), 'help() lists the helpers');
  assert.ok(Array.isArray(outputs.at(-1)), 'the example returns rows');
});

test('--query rejects a negative helper limit instead of returning unbounded results', () => {
  const home = tempHome();
  const scriptPath = join(home, 'negative-limit.mjs');
  writeFileSync(scriptPath, 'return sessions({ limit: -1 });');

  const result = runRuntime(['--query', scriptPath], { home });

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.error, 'sessions() limit must be non-negative (got -1)');
  assert.equal(typeof payload.stack, 'string');
});

test('--query rejects unsupported scope and bounds before returning broader data', async t => {
  const { home } = populatedSearchHome();
  const scriptPath = join(home, 'unsupported-helper-option.mjs');

  for (const [helper, option, script] of [
    ['search', 'sessions', "search('needle', { sessions: ['target-session'], limit: 10 })"],
    ['search', 'branch', "search('needle', { branch: 'main', limit: 10 })"],
    ['search', 'branch', "search('needle', Object.create({ branch: 'main' }))"],
    ['search', 'branch', "search('needle', Object.defineProperty({}, 'branch', { value: 'main' }))"],
    ['search', 'branch', "search('needle', Object.defineProperty(() => {}, 'branch', { value: 'main' }))"],
    ['search', 'branch', "search('needle', Object.setPrototypeOf(() => {}, { branch: 'main' }))"],
    ['search', 'branch', "search('needle', Object.defineProperty(function* () {}, 'branch', { value: 'main' }))"],
    ['fileHistory', 'sessionId', "fileHistory('/repo/app.py', { sessionId: 'target-session' })"],
    ['fileHistory', 'project', "fileHistory('/repo/app.py', { project: '%target%' })"],
    ['fileHistory', 'project', "fileHistory('/repo/app.py', Object.assign(Object.create(null), { project: '%target%' }))"],
    ['thread', 'limit', "thread('target-session', { limit: 1 })"],
    ['thread', 'after', "thread('target-session', { after: '2026-09-28T10:00:00Z' })"],
    ['thread', 'unknown', "thread('target-session', { unknown: true })"],
    ['thread', 'limit', "thread('target-session', new class { get limit() { return 1; } })"],
  ]) {
    await t.test(script, () => {
      writeFileSync(scriptPath, `return ${script};`);
      const result = runRuntime(['--query', scriptPath], { home });

      assert.equal(result.status, 1, 'unsupported options must fail the query');
      const payload = JSON.parse(result.stdout);
      const supported = QUERY_CONTRACT[helper].options.join(', ');
      assert.equal(payload.error, `${helper}() does not support option ${option} (supported: ${supported}); see help('${helper}') for supported options`);
      assert.equal(typeof payload.stack, 'string');
    });
  }
});

test('--query applies supported scope from class, null-prototype, and callable options', () => {
  const { home } = populatedSearchHome();
  const scriptPath = join(home, 'inherited-search-scope.mjs');
  writeFileSync(scriptPath, `
    const classOptions = new class { get sessionId() { return 'target-session'; } };
    const bareOptions = Object.assign(Object.create(null), { sessionId: 'target-session' });
    function* generator() {}
    const callables = [function () {}, async function () {}, generator, async function* () {}, generator.bind(null)];
    const callableOptions = callables.map(fn => Object.assign(fn, { sessionId: 'target-session' }));
    return [classOptions, bareOptions, ...callableOptions].map(opts => search('needle', opts).map(hit => hit.message.uuid));
  `);
  const result = runRuntime(['--query', scriptPath], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), Array.from({ length: 7 }, () => ['target-1']));
});

test('--query exposes bounded messages and preserves compatibility globals in the built CLI', () => {
  const home = tempHome();
  const scriptPath = join(home, 'message-page.mjs');
  writeFileSync(scriptPath, `return {
    page: messages({ sessionId: 'missing', limit: 2 }),
    missing: messages('missing'),
    compatibility: [typeof context, typeof thread, typeof recent, typeof trace, typeof workflows, typeof workflowTree],
    rememberType: typeof remember
  };`);
  const result = runRuntime(['--query', scriptPath], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), {
    page: { anchor: null, messages: [], session: null, hasMore: false, nextCursor: null },
    missing: null, compatibility: Array(6).fill('function'), rememberType: 'undefined',
  });
});

test('--query keeps recent() compatibility global with sessions() option grammar and default limit 10', () => {
  const home = tempHome();
  const captured = readFileSync(new URL('./fixtures/claude/custom-title-session.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).find(row => row.type === 'user');
  const targetProject = join(home, 'project_target');
  const otherProject = join(home, 'project_other');
  const targetDir = join(home, '.claude', 'projects', 'project_target');
  const otherDir = join(home, '.claude', 'projects', 'project_other');
  mkdirSync(targetDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  for (let i = 0; i < 12; i++) {
    const sid = `target-${String(i).padStart(2, '0')}`;
    writeFileSync(join(targetDir, `${sid}.jsonl`), `${JSON.stringify({
      ...captured,
      sessionId: sid,
      uuid: `${sid}-msg`,
      cwd: targetProject,
      parentUuid: null,
      timestamp: `2026-09-10T10:${String(i).padStart(2, '0')}:00.000Z`,
      message: { role: 'user', content: `target ${sid}` },
    })}\n`);
  }
  for (let i = 0; i < 2; i++) {
    const sid = `other-${String(i).padStart(2, '0')}`;
    writeFileSync(join(otherDir, `${sid}.jsonl`), `${JSON.stringify({
      ...captured,
      sessionId: sid,
      uuid: `${sid}-msg`,
      cwd: otherProject,
      parentUuid: null,
      timestamp: `2026-09-20T10:${String(i).padStart(2, '0')}:00.000Z`,
      message: { role: 'user', content: `other ${sid}` },
    })}\n`);
  }

  const scriptPath = join(home, 'recent-compat.mjs');
  writeFileSync(scriptPath, `return {
    type: typeof recent,
    defaultIds: recent().map(row => row.id),
    numericIds: recent(2).map(row => row.id),
    scopedDefaultIds: recent({ project: '%project_target%' }).map(row => row.id),
    scopedAllIds: recent({ project: '%project_target%', limit: 12 }).map(row => row.id),
    stringIds: recent('target-01').map(row => row.id),
  };`);
  const result = runRuntime(['--query', scriptPath], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.type, 'function');
  assert.equal(payload.defaultIds.length, 10);
  assert.deepEqual(payload.numericIds, ['other-01', 'other-00']);
  assert.equal(payload.scopedDefaultIds.length, 10);
  assert.ok(payload.scopedDefaultIds.every(id => id.startsWith('target-')));
  assert.equal(payload.scopedAllIds.length, 12);
  assert.deepEqual(payload.stringIds, ['target-01']);

  writeFileSync(scriptPath, "return recent({ project: '%project_target%', limit: -1 });");
  const invalid = runRuntime(['--query', scriptPath], { home });
  assert.equal(invalid.status, 1);
  assert.equal(JSON.parse(invalid.stdout).error, 'sessions() limit must be non-negative (got -1)');
});

test('--query surfaces an invalid messages mode through the existing error envelope', () => {
  const home = tempHome();
  const scriptPath = join(home, 'invalid-message-window.mjs');
  writeFileSync(scriptPath, "return messages({ around: 'missing', relation: 'parents', afterCount: 1 });");
  const result = runRuntime(['--query', scriptPath], { home });
  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.error, 'messages() parents relation requires afterCount: 0');
  assert.equal(typeof payload.stack, 'string');
});

test('--attune surfaces a throw as { error, stack } and exits 1', () => {
  const home = tempHome();
  // Attune requires an initialized index; bring one up so the script's own
  // throw is what surfaces.
  const initPath = join(home, 'init.mjs');
  writeFileSync(initPath, "return 'init';");
  const init = runRuntime(['--query', initPath], { home });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  const scriptPath = join(home, 'attune-boom.mjs');
  writeFileSync(scriptPath, "throw new Error('attune-envelope');");

  const result = runRuntime(['--attune', scriptPath], { home });

  assert.equal(result.status, 1);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.error, 'attune-envelope');
  assert.equal(typeof payload.stack, 'string');
});

test('unknown verb prints usage to stderr and exits non-zero', () => {
  const home = tempHome();
  const result = runRuntime(['--nonsense'], { home });

  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage:/);
  assert.match(result.stderr, /--build/);
});

test('--search tolerates FTS-special input via safe tokenization', () => {
  // A hyphenated term is FTS5 operator syntax. search() falls back to safe
  // per-token quoting instead of crashing, so the CLI returns an array, not an
  // error. (The uniform { error, stack } envelope is exercised via --query/--attune.)
  const home = tempHome();
  const result = runRuntime(['--search', 'foo-bar'], { home });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(Array.isArray(JSON.parse(result.stdout)), 'search must return a JSON array');
});

test('--search accepts bounded compact-result and exact-scope options', () => {
  const { home, projectPath, fullText } = populatedSearchHome();
  const baseline = runRuntime(['--search', 'needle'], { home });
  assert.equal(baseline.status, 0, baseline.stderr || baseline.stdout);
  const full = JSON.parse(baseline.stdout);
  assert.deepEqual(full.map(row => row.message.uuid).sort(), ['other-1', 'target-1']);
  const target = full.find(row => row.message.uuid === 'target-1');
  assert.equal(target.message.text, fullText);
  assert.equal(target.message.isSnippet, undefined);
  assert.deepEqual(target.context.map(row => row.uuid), ['target-0', 'target-2']);

  const result = runRuntime([
    '--search', 'needle', '--limit', '10', '--project-path', projectPath,
    '--snippet-tokens', '1', '--context-limit', '0',
  ], { home });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const compact = JSON.parse(result.stdout);
  assert.equal(compact.length, 1, 'exact project scope excludes the SQL-LIKE-shaped sibling path');
  assert.deepEqual(compact[0].message, {
    ...target.message, text: '…needle…', textLength: fullText.length, isSnippet: true,
  });
  assert.deepEqual(compact[0].session, target.session);
  assert.deepEqual(compact[0].context, []);

  const invalid = runRuntime(['--search', 'needle', '--context-limit', '7'], { home });
  assert.equal(invalid.status, 1);
  assert.match(JSON.parse(invalid.stdout).error, /contextLimit/u);
});

test('--search keeps prototype property names as ordinary search text', () => {
  const { home } = populatedSearchHome();
  for (const parts of [['constructor'], ['constructor', 'needle'], ['needle', 'constructor'],
    ['toString'], ['needle', 'toString'], ['__proto__'], ['needle', '__proto__']]) {
    const result = runRuntime(['--search', ...parts], { home });
    assert.equal(result.status, 0, `${parts.join(' ')}: ${result.stderr || result.stdout}`);
    assert.deepEqual(JSON.parse(result.stdout).map(row => row.message.uuid).sort(), ['other-1', 'target-1']);
  }
});

test('--search preserves option-like positional text and supports the -- delimiter', () => {
  const { home, projectPath } = populatedSearchHome();
  for (const parts of [['--help'], ['--limit'], ['--nonce'], ['--context-limit'],
    ['--', '--help'], ['--', '--limit'], ['--', '--nonce'],
    ['needle', '--', '--limit', '--help'], ['needle', '--', '--nonce']]) {
    const result = runRuntime(['--search', ...parts], { home });
    assert.equal(result.status, 0, `${parts.join(' ')}: ${result.stderr || result.stdout}`);
    assert.deepEqual(JSON.parse(result.stdout).map(row => row.message.uuid).sort(), ['other-1', 'target-1']);
  }
  const scoped = runRuntime(['--search', '--limit', '--project-path', projectPath], { home });
  assert.equal(scoped.status, 0, scoped.stderr || scoped.stdout);
  assert.deepEqual(JSON.parse(scoped.stdout).map(row => row.message.uuid), ['target-1']);

  for (const [parts, error] of [
    [['--'], '--search requires text'],
    [['needle', '--limit'], '--limit requires a value'],
    [['needle', '--typo'], 'Unknown --search option: --typo; supported: --limit, --project-path, --session-id, --snippet-tokens, --context-limit, --after, --before, --source, --nonce'],
    [['needle', '--project', 'quiet-zero'], 'Unknown --search option: --project (use --project-path for exact path, or --query for fuzzy project slug); supported: --limit, --project-path, --session-id, --snippet-tokens, --context-limit, --after, --before, --source, --nonce'],
  ]) {
    const invalid = runRuntime(['--search', ...parts], { home });
    assert.equal(invalid.status, 1);
    assert.equal(JSON.parse(invalid.stdout).error, error);
  }
});

test('--query rejects missing return value, missing/extra CLI args, and inline SQL paths with actionable context', () => {
  const home = tempHome();
  const scriptPath = join(home, 'no-return.mjs');
  writeFileSync(scriptPath, 'const x = 42; console.log(x);');

  const noReturn = runRuntime(['--query', scriptPath], { home });
  assert.equal(noReturn.status, 1);
  assert.match(JSON.parse(noReturn.stdout).error, /returned undefined.*return <value>/i);
  assert.match(noReturn.stderr, /\b42\b/);

  // console.log with return must not corrupt JSON stdout
  const withReturnPath = join(home, 'with-log.mjs');
  writeFileSync(withReturnPath, 'console.log("debug-line"); return { ok: true };');
  const withLog = runRuntime(['--query', withReturnPath], { home });
  assert.equal(withLog.status, 0, withLog.stderr || withLog.stdout);
  assert.deepEqual(JSON.parse(withLog.stdout), { ok: true });
  assert.match(withLog.stderr, /debug-line/);

  // --attune without return must not fail after a committed write, emitting valid JSON null + stderr warning
  const memFile = join(home, 'note.md');
  writeFileSync(memFile, '# Note\n');
  const attuneNoReturn = join(home, 'attune-no-return.mjs');
  writeFileSync(attuneNoReturn, `remember({ path: ${JSON.stringify(memFile)}, project: 'p', summary: 'Decision: keep stdout valid JSON.' });`);
  const attuneRes = runRuntime(['--attune', attuneNoReturn], { home });
  assert.equal(attuneRes.status, 0, attuneRes.stderr || attuneRes.stdout);
  assert.equal(JSON.parse(attuneRes.stdout), null);
  assert.match(attuneRes.stderr, /--attune script returned undefined/);

  const missingQuery = runRuntime(['--query'], { home });
  assert.equal(missingQuery.status, 1);
  assert.match(JSON.parse(missingQuery.stdout).error, /--query requires a script file path/);

  const missingAttune = runRuntime(['--attune'], { home });
  assert.equal(missingAttune.status, 1);
  assert.match(JSON.parse(missingAttune.stdout).error, /--attune requires a script file path/);

  const missingSearch = runRuntime(['--search'], { home });
  assert.equal(missingSearch.status, 1);
  assert.equal(JSON.parse(missingSearch.stdout).error, '--search requires text');

  const extraQuery = runRuntime(['--query', scriptPath, '--limit', '5'], { home });
  assert.equal(extraQuery.status, 1);
  assert.match(JSON.parse(extraQuery.stdout).error, /Unexpected extra argument "--limit" for --query/);

  const extraAttune = runRuntime(['--attune', scriptPath, '--force'], { home });
  assert.equal(extraAttune.status, 1);
  assert.match(JSON.parse(extraAttune.stdout).error, /Unexpected extra argument "--force" for --attune/);

  const inlineSql = runRuntime(['--query', 'SELECT id FROM sessions LIMIT 5'], { home });
  assert.equal(inlineSql.status, 1);
  assert.match(JSON.parse(inlineSql.stdout).error, /ENOENT.*not inline code or SQL/i);
});

test('non-query subcommands point unknown options to a working --help command', () => {
  const home = tempHome();
  const cases = [
    [['serve', '--bogus'], 'obelisk serve --help'],
    [['serve', 'status', '--bogus'], 'obelisk serve --help'],
    [['serve', 'bogus-subcmd'], 'obelisk serve --help'],
    [['remote', 'set', 'http://127.0.0.1:7432', '--bogus'], 'obelisk remote --help'],
    [['remote', 'status', '--bogus'], 'obelisk remote --help'],
    [['remote', 'sync', '--bogus'], 'obelisk remote --help'],
    [['compact', '--bogus'], 'obelisk compact --help'],
    [['trace', 'export', '--bogus'], 'obelisk trace export --help'],
    [['trace', 'convert', '--bogus'], 'obelisk trace convert --help'],
    [['trace', 'import', '--bogus'], 'obelisk trace import --help'],
    [['trace', 'view', '--bogus'], 'obelisk trace view --help'],
  ];

  const verifiedHelpCommands = new Set();
  for (const [argv, expectedHelp] of cases) {
    const res = runRuntime(argv, { home });
    assert.equal(res.status, 1, `expected exit 1 for "obelisk ${argv.join(' ')}", got ${res.status}`);
    assert.ok(
      res.stderr.includes(`run "${expectedHelp}"`),
      `expected stderr for "obelisk ${argv.join(' ')}" to include 'run "${expectedHelp}"', got: ${res.stderr}`,
    );

    if (!verifiedHelpCommands.has(expectedHelp)) {
      const helpArgs = expectedHelp.split(' ').slice(1);
      const helpRes = runRuntime(helpArgs, { home });
      assert.equal(helpRes.status, 0, `expected "${expectedHelp}" to succeed, stderr: ${helpRes.stderr}`);
      assert.match(helpRes.stdout, /^Usage:/m);
      verifiedHelpCommands.add(expectedHelp);
    }
  }
});
