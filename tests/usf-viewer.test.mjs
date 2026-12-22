// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// packages/usf-viewer: the USF -> assistant-ui projection, trace loading, the
// rendered thread (through the viewer's own Vite config), and the static build.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { computeUsfTurnId } from '../packages/core/src/usf-hash.ts';
import {
  ANSWER,
  PROCESS,
  estimateTokens,
  projectEnvelope,
  readUsfMeta,
  toThreadMessages,
  traceComposition,
} from '../packages/usf-viewer/src/usf-adapter.ts';
import { fetchPreload, loadTraceText } from '../packages/usf-viewer/src/trace-source.ts';
import { SAMPLE_TRACES } from '../packages/usf-viewer/src/samples.ts';
import { makeTempDir } from './temp-dirs.mjs';

const viewerDir = fileURLToPath(new URL('../packages/usf-viewer/', import.meta.url));
const ssrEntry = fileURLToPath(new URL('./fixtures/usf-viewer/ssr-entry.tsx', import.meta.url));
const builtinEntry = fileURLToPath(new URL('./fixtures/usf-viewer/node-builtin-entry.ts', import.meta.url));

function turn(items, duration_ms) {
  const body = duration_ms === undefined ? { items } : { duration_ms, items };
  return { id: computeUsfTurnId(body, 'local'), ...body };
}

function envelope(turns) {
  return {
    origin: { machine_id: 'm-1', machine_name: 'dev-box' },
    workspace: { project: 'demo', branch: 'main', cwd: '/home/dev/demo' },
    session: { usf: 1, id: 'sess-1', harness: { name: 'claude-code' }, title: 'Demo session', turns },
  };
}

// One turn: prompt, a rolled-back draft, an interruption event, then three
// assistant items that narrate, call tools (one with a subagent) and answer.
const richTurns = [
  turn([
    { type: 'user', id: 'u1', cwd: '/home/dev/demo', content: 'Find the flaky test' },
    { type: 'assistant', id: 'draft', state: 'inactive', content: 'Abandoned draft answer' },
    { type: 'system', id: 'sys1', kind: 'event', content: '[Request interrupted by user]' },
    {
      type: 'assistant', id: 'a1', model: 'model-x', usage: { input: 1200, output: 80 },
      content: [
        { type: 'reasoning', text: 'Look at the CI log first.' },
        { type: 'text', text: 'Let me check the log.' },
        { type: 'tool_call', id: 'c1', name: 'Bash', input: { command: 'npm test' }, result: { content: 'TOOL-OUTPUT-1 1 failing', error: true } },
      ],
    },
    {
      type: 'assistant', id: 'a2',
      content: [
        {
          type: 'tool_call', id: 'c2', name: 'Task', input: { description: 'Bisect' },
          runs: [{ kind: 'agent', id: 'r1', name: 'Bisector', items: [{ type: 'assistant', id: 'r1a', content: 'Commit abc broke it.' }] }],
          result: { content: 'abc' },
        },
      ],
    },
    { type: 'assistant', id: 'a3', content: [{ type: 'text', text: 'FINAL-ANSWER: commit abc made the test flaky.' }] },
  ], 8400),
  turn([
    { type: 'user', id: 'u2', content: 'Thanks' },
    { type: 'assistant', id: 'a4', content: 'You are welcome.' },
  ]),
];

const richText = JSON.stringify(envelope(richTurns));

function metas(messages) {
  return messages.map((m) => readUsfMeta(m.metadata));
}

function itemIds(messages) {
  return metas(messages).flatMap((meta) => (meta.kind === 'assistant' ? meta.items.map((i) => i.id) : [meta.item.id]));
}

test('Reader mode leaves rolled-back drafts and system events out; Inspector mode shows every item', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  assert.deepEqual(itemIds(toThreadMessages(env.session, 'reader')), ['u1', 'a1', 'a2', 'a3', 'u2', 'a4']);
  assert.deepEqual(itemIds(toThreadMessages(env.session, 'inspector')), ['u1', 'draft', 'sys1', 'a1', 'a2', 'a3', 'u2', 'a4']);
});

test("Reader mode folds a turn's thoughts, tool calls and narration into one process and keeps the final text as the answer", () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const reader = toThreadMessages(env.session, 'reader');
  const assistant = reader.filter((m) => m.role === 'assistant');
  assert.equal(assistant.length, 2, 'a1..a3 merge into one message; a4 is the second turn');
  assert.deepEqual(
    assistant[0].content.map((p) => [p.type, p.parentId]),
    [
      ['reasoning', PROCESS],
      ['text', PROCESS],
      ['tool-call', PROCESS],
      ['tool-call', PROCESS],
      ['text', ANSWER],
    ],
  );
  const failed = assistant[0].content.find((p) => p.type === 'tool-call' && p.toolCallId === 'c1');
  assert.equal(failed.isError, true);
  assert.equal(failed.result, 'TOOL-OUTPUT-1 1 failing');
  // A plain-text assistant item with no process is all answer.
  assert.deepEqual(assistant[1].content.map((p) => [p.type, p.parentId]), [['text', ANSWER]]);

  const inspector = toThreadMessages(env.session, 'inspector').filter((m) => m.role === 'assistant');
  assert.equal(inspector.length, 6, 'one message per assistant, system and draft item');
});

test('the process summary counts steps and subagents and carries the turn duration once', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const inspector = metas(toThreadMessages(env.session, 'inspector')).filter((m) => m.kind === 'assistant');
  // Inspector splits the turn: only the first assistant message of the turn carries its 8.4s.
  assert.deepEqual(inspector.map((m) => m.process.durationMs), [8400, undefined, undefined, undefined, undefined]);

  const reader = metas(toThreadMessages(env.session, 'reader')).filter((m) => m.kind === 'assistant');
  assert.deepEqual(reader[0].process, { durationMs: 8400, steps: 2, subagents: 1, workflows: 0, thoughts: 1 });
  assert.equal(reader[0].calls.c2.runs[0].name, 'Bisector', 'nested runs stay reachable from the tool-call part');
});

test('Inspector numbers turns from the session and marks only the first message of each turn as its start', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const turns = metas(toThreadMessages(env.session, 'inspector')).map((m) => [m.turn.index, m.turn.isStart]);
  assert.deepEqual(turns, [
    [1, true], [1, false], [1, false], [1, false], [1, false], [1, false],
    [2, true], [2, false],
  ]);
});

test('the Published profile removes the machine, working directories and rolled-back items and re-hashes turns as pt1_', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  assert.match(env.session.turns[0].id, /^lt1_/);
  const published = projectEnvelope(env, 'published');
  assert.equal(published.origin, undefined);
  assert.deepEqual(published.workspace, { project: 'demo', branch: 'main' });
  assert.ok(published.session.turns.every((t) => t.id.startsWith('pt1_')));
  const items = published.session.turns.flatMap((t) => t.items);
  assert.ok(!items.some((it) => it.id === 'draft'), 'rolled-back draft is not published');
  assert.ok(!items.some((it) => 'cwd' in it), 'no item keeps a working directory');
  assert.equal(projectEnvelope(env, 'local'), env, 'Local is the trace as recorded');
});

test('every built-in sample opens in its own format: USF, ATIF 1.8 and HF STS', () => {
  const formats = SAMPLE_TRACES.map((sample) => {
    const trace = loadTraceText(sample.text, sample.filename, 'sample');
    const reader = toThreadMessages(trace.envelopes[0].session, 'reader');
    assert.ok(reader.some((m) => m.role === 'user'), `${sample.filename} shows a prompt`);
    assert.ok(reader.some((m) => m.role === 'assistant'), `${sample.filename} shows a reply`);
    return trace.format;
  });
  assert.deepEqual(formats, ['usf', 'atif', 'sts']);
});

test('the composition bar follows the timeline: one slice per kind of text, with usage and tool outcomes', () => {
  const { envelopes: [env] } = loadTraceText(richText, 'demo.usf.json', 'file');
  const c = traceComposition(env.session);
  assert.deepEqual(
    c.slices.map((s) => [s.category, s.item.id, s.rolledBack]),
    [
      ['prompt', 'u1', false],
      ['reply', 'draft', true],
      ['context', 'sys1', false],
      ['thinking', 'a1', false],
      ['reply', 'a1', false],
      ['tool', 'a1', false],
      ['tool', 'a2', false],
      ['subagent', 'a2', false],
      ['reply', 'a3', false],
      ['prompt', 'u2', false],
      ['reply', 'a4', false],
    ],
  );
  assert.equal(c.slices[0].weight, 5, '"Find the flaky test" is 19 characters, about 5 tokens');
  assert.equal(c.tools.total, 2);
  assert.equal(c.tools.failed, 1);
  assert.equal(c.tools.firstFailed.item.id, 'a1', 'the failure note jumps to the message with the failed call');
  assert.equal(c.firstRolledBack.item.id, 'draft');
  assert.deepEqual(c.usage, { input: 1200, cached: 0, output: 80 });
  assert.equal(c.items, 8);
  assert.equal(c.rolledBack, 1);
  assert.equal(c.total, Object.values(c.totals).reduce((a, b) => a + b, 0));
});

test('token estimates count CJK characters one each and other text four characters a token', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('你好abcd'), 3);
});

test('a long run of the same kind folds into one slice so the bar stays legible', () => {
  const calls = Array.from({ length: 120 }, (_, i) => ({
    type: 'assistant', id: `a${i}`,
    content: [{ type: 'tool_call', id: `c${i}`, name: 'Read', input: { file_path: `f${i}.ts` }, result: { content: 'x'.repeat(40) } }],
  }));
  const { envelopes: [env] } = loadTraceText(
    JSON.stringify(envelope([turn([{ type: 'user', id: 'u', content: 'read everything' }, ...calls])])),
    'long.usf.json',
    'file',
  );
  const c = traceComposition(env.session);
  assert.deepEqual(c.slices.map((s) => s.category), ['prompt', 'tool']);
  assert.equal(c.tools.total, 120);
});

test('opening an empty or unreadable file fails with a message naming the file', () => {
  assert.throws(() => loadTraceText('  \n', 'empty.usf.json', 'file'), /empty\.usf\.json is empty/);
  assert.throws(() => loadTraceText('{"schema_version":"ATIF-v1.8",', 'broken.atif.json', 'file'), /ATIF|JSON/);
});

test('a CLI preload is validated like an opened file', async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const respond = (body, ok = true, type = 'application/json') => {
    globalThis.fetch = async () => ({ ok, headers: new Headers({ 'content-type': type }), json: async () => body });
  };

  respond({ filename: 'recent.usf.jsonl', envelopes: [envelope(richTurns)] });
  const loaded = await fetchPreload();
  assert.equal(loaded.origin, 'preload');
  assert.equal(loaded.filename, 'recent.usf.jsonl');
  assert.equal(loaded.envelopes[0].session.id, 'sess-1');

  respond({ envelopes: [{ session: { usf: 1, id: 'x', harness: { name: 'h' }, turns: [{ id: 'lt1_bogus', items: 'nope' }] } }] });
  await assert.rejects(fetchPreload());

  respond({}, false);
  assert.equal(await fetchPreload(), null, 'no preload next to the viewer: samples stand in');

  respond('<!doctype html>', true, 'text/html');
  assert.equal(await fetchPreload(), null, 'an index.html fallback is not a preload');
});

let rendererPromise;
function renderer() {
  rendererPromise ??= (async () => {
    const { build } = await import('vite');
    const outDir = makeTempDir('obelisk-usf-viewer-ssr-');
    await build({
      configFile: join(viewerDir, 'vite.config.ts'),
      root: viewerDir,
      logLevel: 'silent',
      ssr: { noExternal: true },
      build: {
        ssr: ssrEntry,
        outDir,
        emptyOutDir: true,
        copyPublicDir: false,
        rollupOptions: { output: { entryFileNames: 'ssr-entry.mjs' } },
      },
    });
    return import(pathToFileURL(join(outDir, 'ssr-entry.mjs')).href);
  })();
  return rendererPromise;
}

test('Reader shows the prompt and the answer, and keeps tool output folded away until opened', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const html = renderTrace(richText, 'demo.usf.json', 'reader');
  assert.match(html, /Find the flaky test/);
  assert.match(html, /FINAL-ANSWER: commit abc made the test flaky\./);
  assert.match(html, /<span>Worked for 8\.4s<\/span><span class="process-detail">2 steps, 1 subagent<\/span>/);
  assert.doesNotMatch(html, /TOOL-OUTPUT-1/, 'tool output is inside the closed process fold');
  assert.doesNotMatch(html, /Abandoned draft answer/);
  assert.doesNotMatch(html, /lt1_/, 'Reader shows no content hashes');

  const inspector = renderTrace(richText, 'demo.usf.json', 'inspector');
  assert.match(inspector, /Abandoned draft answer/);
  assert.match(inspector, /Rolled back/);
  assert.match(inspector, /lt1_/);
  assert.match(renderTrace(richText, 'demo.usf.json', 'inspector', 'published'), /pt1_/);
});

test('every message and every code block offers one-click copy', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const reader = renderTrace(richText, 'demo.usf.json', 'reader');
  assert.equal(reader.match(/aria-label="Copy message"/g)?.length, 4, 'two prompts and two replies');
  const atif = SAMPLE_TRACES.find((t) => t.filename.endsWith('.atif.json'));
  const html = renderTrace(atif.text, atif.filename, 'reader');
  assert.match(html, /<div class="code-head"><span>python<\/span><button[^>]*aria-label="Copy code"/);
});

test('the page separates facts with space and commas, never a middle dot', { timeout: 120_000 }, async () => {
  const { renderTrace, renderInspector } = await renderer();
  for (const sample of SAMPLE_TRACES) {
    for (const html of [
      renderTrace(sample.text, sample.filename, 'reader'),
      renderTrace(sample.text, sample.filename, 'inspector'),
      renderInspector(sample.text, sample.filename, 'local'),
      renderInspector(sample.text, sample.filename, 'published'),
    ]) {
      assert.doesNotMatch(html, /\u00b7/, `${sample.filename} renders a middle dot`);
    }
  }
});

test('the Inspector shows machine and working directory only while they exist', { timeout: 120_000 }, async () => {
  const { renderInspector } = await renderer();
  const local = renderInspector(richText, 'demo.usf.json', 'local');
  assert.match(local, /dev-box/);
  assert.match(local, /title="\/home\/dev\/demo"/, 'the full working directory is one hover away');
  const published = renderInspector(richText, 'demo.usf.json', 'published');
  assert.doesNotMatch(published, /dev-box|m-1|\/home\/dev/, 'nothing about the machine survives publishing');
  assert.match(published, /pt1_/);
});

test('trace text renders as text: HTML, javascript: links and remote images in a trace never become markup', { timeout: 120_000 }, async () => {
  const { renderTrace } = await renderer();
  const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  const doc = envelope([
    turn([
      { type: 'user', id: 'u1', content: `prompt ${payload}` },
      { type: 'assistant', id: 'a1', content: `answer ${payload}\n\n[click](javascript:alert(3)) ![tracker](https://evil.example/pixel.png)` },
    ]),
  ]);
  doc.session.title = `title ${payload}`;
  const html = renderTrace(JSON.stringify(doc), 'xss.usf.json', 'reader');
  assert.doesNotMatch(html, /<img/i, 'no image element from trace text');
  assert.doesNotMatch(html, /<script/i, 'no script element from trace text');
  assert.doesNotMatch(html, /javascript:/i, 'unsafe link target is dropped');
  assert.doesNotMatch(html, /evil\.example/, 'remote image URL is not requested');
  assert.match(html, /prompt &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, 'the prompt shows the payload as text');
  assert.match(html, /answer &lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/, 'the answer shows the payload as text');
  assert.match(html, /\[image: tracker\]/);
  assert.match(html, /title &lt;img/);
});

test('the built viewer is a relative-path static bundle with no inline script', () => {
  const dist = join(viewerDir, 'dist');
  assert.ok(existsSync(join(dist, 'index.html')), 'run `npm run build:viewer` first');
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.match(ref, /^\.\/(?!\.)/, `${ref} must be relative so the viewer works under any path`);
    assert.ok(existsSync(join(dist, ref)), `${ref} is part of the build`);
  }
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script: the CLI serves the viewer with script-src \'self\'');

  const scripts = readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js'));
  assert.ok(scripts.length > 0);
});

test('the viewer build refuses a Node builtin instead of shipping an empty stand-in', { timeout: 120_000 }, async () => {
  const { build } = await import('vite');
  await assert.rejects(
    build({
      configFile: join(viewerDir, 'vite.config.ts'),
      root: viewerDir,
      logLevel: 'silent',
      build: {
        outDir: makeTempDir('obelisk-usf-viewer-builtin-'),
        emptyOutDir: true,
        copyPublicDir: false,
        rollupOptions: { input: builtinEntry },
      },
    }),
    /imports the Node builtin "node:path"/,
  );
});
