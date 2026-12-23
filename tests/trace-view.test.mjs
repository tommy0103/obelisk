// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// End-to-end tests for `obelisk trace view`, through the built CLI.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { exportStaticViewer } from '../packages/cli/src/trace-view.ts';
import { createConfiguredBuiltinProviderRuntime } from '../packages/core/src/provider-settings.ts';
import { exportIndexedSessionsAsUsf, selectIndexedSessions } from '../packages/core/src/trace-io.ts';
import { SAMPLE_TRACES } from '../packages/usf-viewer/src/samples.ts';
import { cliEntry, cliEnv, repoRoot, runCli, seedLocalClaudeSession } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const usfSample = SAMPLE_TRACES.find((sample) => sample.filename.endsWith('.usf.json'));
const atifSample = SAMPLE_TRACES.find((sample) => sample.filename.endsWith('.atif.json'));

/** Runs `trace view` until the test ends; resolves once it has printed its address. */
async function startView(t, args, { home, input } = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'trace', 'view', '--no-open', ...args], {
    cwd: repoRoot,
    env: cliEnv({ home }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGKILL');
    await exited;
  });
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  child.stdin.end(input ?? '');
  const port = await new Promise((resolve, reject) => {
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/\n/);
      if (match) resolve(Number(match[1]));
    });
    exited.then(([code]) => reject(new Error(`trace view exited with ${code}: ${stderr}`)));
  });
  return { child, exited, port, stdout: () => stdout, stderr: () => stderr };
}

/** A request with the path sent exactly as given; fetch() would tidy `..` away. */
function get(port, path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method, headers: { host }, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8').on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });
}

const sessionIds = (preload) => preload.envelopes.map((env) => env.session.id);

test('trace view serves a trace file to this computer only, with the viewer around it', async (t) => {
  const dir = makeTempDir('obelisk-trace-view-');
  const file = join(dir, atifSample.filename);
  writeFileSync(file, atifSample.text);
  const { child, exited, port, stdout } = await startView(t, [file]);
  assert.match(stdout(), /^Viewing 1 session at http/);

  const page = await get(port, '/');
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.doesNotMatch(page.headers['content-security-policy'], /unsafe|\*|https?:/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  const refs = [...page.body.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map((match) => match[1]);
  assert.ok(refs.some((ref) => ref.endsWith('.js')) && refs.some((ref) => ref.endsWith('.css')));
  for (const ref of refs) assert.equal((await get(port, `/${ref}`)).status, 200, ref);

  const preload = JSON.parse((await get(port, '/trace-preload.json')).body);
  assert.equal(preload.filename, atifSample.filename);
  assert.equal(preload.format, 'atif');
  assert.deepEqual(sessionIds(preload), ['harbor-swebench-django-16527']);

  for (const path of ['/../../package.json', '/..%2f..%2fpackage.json', '/assets/../../cli/src/obelisk.js', '//etc/passwd', '/nope']) {
    assert.equal((await get(port, path)).status, 404, path);
  }
  assert.equal((await get(port, '/trace-preload.json', { host: `evil.example:${port}` })).status, 403, 'another name for this address');
  assert.equal((await get(port, '/', { host: `LOCALHOST:${port}` })).status, 200, 'host names are case-insensitive');
  assert.equal((await get(port, '/', { method: 'POST' })).status, 405);
  const head = await get(port, '/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, '']);

  // Windows has no signals to deliver: kill() ends the process there.
  if (process.platform !== 'win32') {
    child.kill('SIGTERM');
    assert.deepEqual(await exited, [0, null]);
  }
});

test('trace view reads stdin, and removes what the published profile removes before serving it', async (t) => {
  const whole = await startView(t, ['-'], { input: usfSample.text });
  const local = JSON.parse((await get(whole.port, '/trace-preload.json')).body);
  assert.equal(local.envelopes[0].workspace.cwd, '/Users/dev/Code/obelisk');

  const published = await startView(t, ['-', '--profile', 'published'], { input: usfSample.text });
  const [envelope] = JSON.parse((await get(published.port, '/trace-preload.json')).body).envelopes;
  assert.equal(envelope.origin, undefined);
  assert.equal(envelope.workspace.cwd, undefined);
  assert.ok(envelope.session.turns.every((turn) => turn.id.startsWith('pt1_')));
});

test('trace view fails on a trace it cannot read instead of opening an empty page', () => {
  const dir = makeTempDir('obelisk-trace-view-bad-');
  const bad = join(dir, 'broken.usf.json');
  writeFileSync(bad, '{"hello": 1}');
  for (const [args, message] of [
    [[bad], /Unsupported or ambiguous trace format/],
    [[join(dir, 'missing.usf.json')], /ENOENT/],
    [[bad, '--limit', '3'], /either a trace file or indexed sessions/],
    [['--format', 'atif'], /--format describes a trace file/],
    [['--no-preload'], /--no-preload requires --export-static/],
    [['--port', '70000', bad], /--port requires an integer from 0 to 65535/],
    [['--host', '0.0.0.0'], /Unknown trace view option: --host/],
  ]) {
    const result = runCli(['trace', 'view', '--no-open', ...args], { home: dir });
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }
});

test('trace view shows the most recent indexed sessions first and passes over those whose source is gone', async (t) => {
  const home = makeTempDir('obelisk-trace-view-index-');
  const paths = [];
  for (let day = 1; day <= 22; day += 1) {
    const dd = String(day).padStart(2, '0');
    paths.push(seedLocalClaudeSession(home, { sessionId: `view-${dd}`, day: `2026-07-${dd}` }));
  }
  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const recent = await startView(t, [], { home });
  const ids = sessionIds(JSON.parse((await get(recent.port, '/trace-preload.json')).body));
  assert.deepEqual([ids.length, ids[0], ids.at(-1)], [20, 'view-22', 'view-03']);

  rmSync(paths[21]);
  const browsing = await startView(t, ['--limit', '2'], { home });
  assert.deepEqual(sessionIds(JSON.parse((await get(browsing.port, '/trace-preload.json')).body)), ['view-21']);
  assert.match(browsing.stderr(), /skipped session "view-22": source artifact .* is unavailable/);

  const asked = runCli(['trace', 'view', '--no-open', '--session-id', 'view-21', '--session-id', 'view-22'], { home });
  assert.equal(asked.status, 1);
  assert.equal(asked.stdout, '');
  assert.match(asked.stderr, /Cannot export session "view-22" losslessly/);

  const allGone = runCli(['trace', 'view', '--no-open', '--limit', '1'], { home });
  assert.equal(allGone.status, 1);
  assert.match(allGone.stderr, /None of the 1 matching sessions can be read/);

  const none = runCli(['trace', 'view', '--no-open', '--source', 'codex'], { home });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No indexed session matches/);
});

test('a session whose source cannot be parsed is passed over while browsing, and the others still open', (t) => {
  const home = makeTempDir('obelisk-trace-view-unreadable-');
  const broken = seedLocalClaudeSession(home, { sessionId: 'view-broken', day: '2026-07-02' });
  seedLocalClaudeSession(home, { sessionId: 'view-fine', day: '2026-07-01' });
  const build = runCli(['--build'], { home });
  assert.equal(build.status, 0, build.stderr || build.stdout);

  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const claude = createConfiguredBuiltinProviderRuntime({}, { homeDir: home }).registry.get('claude');
  const provider = Object.assign(Object.create(claude), {
    parse(unit, cursor) {
      if (unit.key === broken) throw new Error('unreadable transcript');
      return claude.parse(unit, cursor);
    },
  });
  const providerRegistry = { get: () => provider };
  const sessions = selectIndexedSessions(db, { limit: 2, order: 'desc' });
  assert.deepEqual(sessions.map((session) => session.id), ['view-broken', 'view-fine']);

  const skipped = [];
  const envelopes = exportIndexedSessionsAsUsf(db, sessions, {
    providerRegistry,
    onUnavailable: (session, reason) => skipped.push([session.id, reason]),
  });
  assert.deepEqual(envelopes.map((env) => env.session.id), ['view-fine']);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0][0], 'view-broken');
  assert.match(skipped[0][1], /unreadable transcript/);
  assert.throws(() => exportIndexedSessionsAsUsf(db, sessions, { providerRegistry }), /unreadable transcript/);
});

test('--export-static writes a site to host, published unless asked, and never over existing files', () => {
  const dir = makeTempDir('obelisk-trace-view-static-');
  const file = join(dir, usfSample.filename);
  writeFileSync(file, usfSample.text);
  const view = (...args) => runCli(['trace', 'view', ...args], { home: dir });

  const site = join(dir, 'out', 'site');
  const exported = view(file, '--export-static', site);
  assert.equal(exported.status, 0, exported.stderr);
  assert.ok(existsSync(join(site, 'index.html')));
  assert.ok(existsSync(join(site, 'THIRD_PARTY_LICENSES.md')));
  const [envelope] = JSON.parse(readFileSync(join(site, 'trace-preload.json'), 'utf8')).envelopes;
  assert.deepEqual([envelope.origin, envelope.workspace.cwd], [undefined, undefined]);
  assert.match(exported.stderr, /text is exported as written/);
  assert.deepEqual(readdirSync(join(dir, 'out')), ['site'], 'nothing left beside the site');

  const again = view(file, '--export-static', site);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /is not empty/);

  const whole = join(dir, 'whole');
  mkdirSync(whole);
  assert.equal(view(file, '--export-static', whole, '--profile', 'local').status, 0, 'an empty directory is fine');
  assert.equal(JSON.parse(readFileSync(join(whole, 'trace-preload.json'), 'utf8')).envelopes[0].workspace.cwd, '/Users/dev/Code/obelisk');

  const empty = join(dir, 'viewer-only');
  assert.equal(view('--export-static', empty, '--no-preload').status, 0);
  assert.ok(existsSync(join(empty, 'index.html')));
  assert.equal(existsSync(join(empty, 'trace-preload.json')), false);
  assert.equal(existsSync(join(dir, '.obelisk')), false, 'the index is not read or created');

  const existingFile = join(dir, 'not-a-dir');
  writeFileSync(existingFile, 'occupied');
  const overFile = view(file, '--export-static', existingFile);
  assert.equal(overFile.status, 1);
  assert.match(overFile.stderr, /is not a directory/);

  if (process.platform !== 'win32') {
    const emptyTarget = join(dir, 'real-empty');
    const linkTarget = join(dir, 'link-to-empty');
    mkdirSync(emptyTarget);
    symlinkSync(emptyTarget, linkTarget);
    const overLink = view(file, '--export-static', linkTarget);
    assert.equal(overLink.status, 1);
    assert.match(overLink.stderr, /is not a directory/);
  }
});

test('exportStaticViewer succeeds with preload when the source viewer directory is read-only', (t) => {
  const dir = makeTempDir('obelisk-trace-view-ro-');
  const roViewer = join(dir, 'nix-viewer');
  const roAssets = join(roViewer, 'assets');
  mkdirSync(roAssets, { recursive: true });
  writeFileSync(join(roViewer, 'index.html'), '<!doctype html><div id="root"></div>');
  writeFileSync(join(roAssets, 'app.js'), 'console.log(1);');
  chmodSync(join(roAssets, 'app.js'), 0o444);
  chmodSync(roAssets, 0o555);
  chmodSync(join(roViewer, 'index.html'), 0o444);
  chmodSync(roViewer, 0o555);
  t.after(() => {
    chmodSync(roViewer, 0o755);
    chmodSync(roAssets, 0o755);
    chmodSync(join(roViewer, 'index.html'), 0o644);
    chmodSync(join(roAssets, 'app.js'), 0o644);
  });

  const outParent = join(dir, 'export');
  const site = join(outParent, 'site');
  const preload = '{"filename":"demo.usf.json","format":"usf","envelopes":[]}\n';
  exportStaticViewer(site, preload, roViewer);

  assert.equal(readFileSync(join(site, 'trace-preload.json'), 'utf8'), preload);
  assert.ok(existsSync(join(site, 'assets', 'app.js')));
  assert.deepEqual(readdirSync(outParent), ['site'], 'no leftover staging directory');
  accessSync(site, constants.W_OK);
  accessSync(join(site, 'index.html'), constants.W_OK);
});

test('a self-contained session with missing stored turns is skipped when onUnavailable is set', (t) => {
  const home = makeTempDir('obelisk-trace-view-self-contained-');
  const file1 = join(home, 'one.usf.json');
  const file2 = join(home, 'two.usf.json');
  const parsed = JSON.parse(usfSample.text);
  writeFileSync(file1, JSON.stringify({ ...parsed, session: { ...parsed.session, id: 'sc-good' } }));
  writeFileSync(file2, JSON.stringify({ ...parsed, session: { ...parsed.session, id: 'sc-corrupt' } }));
  assert.equal(runCli(['trace', 'import', file1], { home }).status, 0);
  assert.equal(runCli(['trace', 'import', file2], { home }).status, 0);

  const rw = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'));
  rw.prepare('DELETE FROM usf_turns WHERE session_id = ?').run('sc-corrupt');
  rw.close();

  const db = new DatabaseSync(join(home, '.obelisk', 'obelisk.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const sessions = selectIndexedSessions(db, { all: true });
  const skipped = [];
  const envelopes = exportIndexedSessionsAsUsf(db, sessions, {
    onUnavailable: (session, reason) => skipped.push([session.id, reason]),
  });
  assert.deepEqual(envelopes.map((env) => env.session.id), ['sc-good']);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0][0], 'sc-corrupt');
  assert.match(skipped[0][1], /missing stored turn/);
  assert.throws(() => exportIndexedSessionsAsUsf(db, sessions), /missing stored turn/);
});

test('trace view --help and trace --help document view options on stdout with exit 0 and start no server or DB', () => {
  const home = makeTempDir('obelisk-trace-view-help-');

  const cases = [
    {
      args: ['--help'],
      tokens: ['obelisk trace <export | convert | import | view>'],
    },
    {
      args: ['trace', '--help'],
      tokens: ['export', 'convert', 'import', 'view'],
    },
    {
      args: ['trace', 'view', '--help'],
      tokens: [
        'obelisk trace view',
        '--session-id',
        '--project-path',
        '--source',
        '--after',
        '--before',
        '--limit',
        '--format',
        '--profile',
        '--port',
        '--no-open',
        '--export-static',
        '--no-preload',
      ],
    },
    {
      args: ['trace', 'view', '--no-open', '-h'],
      tokens: ['obelisk trace view', '--export-static'],
    },
  ];

  for (const { args, tokens } of cases) {
    const res = runCli(args, { home });
    assert.equal(res.status, 0, `${args.join(' ')} exited ${res.status}: ${res.stderr}`);
    assert.equal(res.stderr, '', `${args.join(' ')} must not write to stderr`);
    for (const token of tokens) {
      assert.ok(res.stdout.includes(token), `${args.join(' ')} stdout missing "${token}"`);
    }
  }

  assert.equal(existsSync(join(home, '.obelisk')), false, 'trace view --help must not touch ~/.obelisk');
});
