// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { registerSessionQueryHandlers } from '../app/src/main/session-queries.ts';
import {
  MAX_SESSION_REF_CANDIDATES,
  normalizeSessionReferenceCandidate,
  normalizeSessionReferenceIds,
} from '../app/src/shared/session-references.ts';
import {
  collectSessionReferenceCandidatesFromRoot,
  markSessionReferences,
  mayContainSessionReference,
} from '../app/src/renderer/src/session-references.mjs';

const schemaSql = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const preloadUrl = new URL('../app/src/preload/index.ts', import.meta.url);
const req = createRequire(preloadUrl);
const electronHref = pathToFileURL(req.resolve('electron')).href;

class StubElement {
  constructor(tag, children = []) {
    this.tag = tag.toLowerCase();
    this.children = [];
    this.parent = null;
    this.attrs = new Map();
    this.dataset = {};
    this.className = '';
    this.type = '';
    this.title = '';
    for (const child of children) this.appendChild(child);
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value));
  }

  getAttribute(name) {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child) {
    if (child instanceof StubElement) {
      child.parent = this;
      this.children.push(child);
    } else if (child != null) {
      this.children.push(String(child));
    }
    return child;
  }

  get textContent() {
    return this.children
      .map(child => (child instanceof StubElement ? child.textContent : child))
      .join('');
  }

  set textContent(value) {
    this.children = value == null || value === '' ? [] : [String(value)];
  }

  matches(selector) {
    const tags = selector.split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
    return tags.includes(this.tag);
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parent;
    }
    return null;
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (!(child instanceof StubElement)) continue;
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    for (const child of this.children) {
      if (!(child instanceof StubElement)) continue;
      if (child.matches(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }

  replaceWith(replacement) {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx === -1) return;
    if (replacement instanceof StubElement) replacement.parent = this.parent;
    this.parent.children.splice(idx, 1, replacement);
    this.parent = null;
  }
}

function el(tag, ...children) {
  return new StubElement(tag, children);
}

function withStubDocument(fn) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement: (tag) => new StubElement(tag),
      createElementNS: (_ns, tag) => new StubElement(tag),
    },
  });
  try {
    return fn();
  } finally {
    if (prevDescriptor) Object.defineProperty(globalThis, 'document', prevDescriptor);
    else delete globalThis.document;
  }
}

function createMemoryDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return db;
}

function registerResolveHandler(getDb) {
  const handlers = new Map();
  registerSessionQueryHandlers({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    getDb,
    getRuntimePaths: () => ({ providerRegistry: null, providerRoots: {} }),
    getIndexerWorker: () => null,
    runAppDbWrite: () => false,
  });
  const handler = handlers.get('db:resolveSessionReferences');
  assert.equal(typeof handler, 'function');
  return (ids) => handler(null, ids);
}

test('normalizes single session reference candidates and ID lists', () => {
  const maxLen = 'a'.repeat(512);
  const tooLong = 'b'.repeat(513);

  assert.equal(normalizeSessionReferenceCandidate(null), null);
  assert.equal(normalizeSessionReferenceCandidate(42), null);
  assert.equal(normalizeSessionReferenceCandidate(''), null);
  assert.equal(normalizeSessionReferenceCandidate('   '), null);
  assert.equal(normalizeSessionReferenceCandidate('line1\nline2'), null);
  assert.equal(normalizeSessionReferenceCandidate('line1\rline2'), null);
  assert.equal(normalizeSessionReferenceCandidate(tooLong), null);
  assert.equal(normalizeSessionReferenceCandidate('  codex:abc  '), 'codex:abc');
  assert.equal(normalizeSessionReferenceCandidate(maxLen), maxLen);

  assert.deepEqual(normalizeSessionReferenceIds(null), []);
  assert.deepEqual(
    normalizeSessionReferenceIds(['  codex:abc  ', 'codex:abc', '', 'a\nb', tooLong, maxLen]),
    ['codex:abc', maxLen],
  );

  const overCap = Array.from({ length: MAX_SESSION_REF_CANDIDATES + 25 }, (_, i) => `sess-${i}`);
  const capped = normalizeSessionReferenceIds(overCap);
  assert.equal(capped.length, MAX_SESSION_REF_CANDIDATES);
  assert.equal(capped[0], 'sess-0');
  assert.equal(capped.at(-1), `sess-${MAX_SESSION_REF_CANDIDATES - 1}`);
});

test('collectSessionReferenceCandidatesFromRoot collects linkable code, excludes pre/a/button, and enforces bounds', () => {
  assert.deepEqual(collectSessionReferenceCandidatesFromRoot(null), []);

  const maxLen = 'a'.repeat(512);
  const tooLong = 'b'.repeat(513);
  const root = el(
    'div',
    el('h1', el('code', '  codex:head-1  ')),
    el('ul', el('li', el('strong', el('code', '550e8400-e29b-41d4-a716-446655440000')))),
    el('blockquote', el('code', 'deepseek:chat%20session')),
    el('table', el('tr', el('td', el('code', 'pi:row-1')), el('td', el('code', 'codex:head-1')))),
    el('p', el('code', ''), el('code', '   '), el('code', 'has\nnewline'), el('code', maxLen), el('code', tooLong)),
    el('pre', el('code', 'inside-pre')),
    el('a', el('strong', el('code', 'inside-a'))),
    el('button', el('p', el('code', 'inside-button'))),
    el('p', el('code', 'with-child-a ', el('a', 'link'))),
    el('p', el('code', 'with-child-button ', el('button', 'btn'))),
  );

  assert.deepEqual(collectSessionReferenceCandidatesFromRoot(root), [
    'codex:head-1',
    '550e8400-e29b-41d4-a716-446655440000',
    'deepseek:chat%20session',
    'pi:row-1',
    maxLen,
  ]);

  const manyRoot = el(
    'div',
    ...Array.from({ length: 5 }, () => el('code', 'dup-id')),
    ...Array.from({ length: MAX_SESSION_REF_CANDIDATES + 10 }, (_, i) => el('code', `cap-${i}`)),
  );
  const capped = collectSessionReferenceCandidatesFromRoot(manyRoot);
  assert.equal(capped.length, MAX_SESSION_REF_CANDIDATES);
  assert.equal(capped[0], 'dup-id');
  assert.ok(!capped.includes(`cap-${MAX_SESSION_REF_CANDIDATES}`));
});

test('markSessionReferences replaces only linkable resolved code elements', () => {
  const linkableResolved = el('code', '  codex:abc  ');
  const untitledResolved = el('code', 'pi:blank');
  const unmatched = el('code', 'unknown-id');
  const insidePre = el('code', 'codex:abc');
  const insideAnchor = el('code', 'codex:abc');
  const insideButton = el('code', 'codex:abc');
  const withChildAnchor = el('code', 'codex:abc', el('a', 'nested'));
  const withChildButton = el('code', 'codex:abc', el('button', 'nested'));

  const root = el(
    'div',
    el('p', linkableResolved, ' and ', untitledResolved, ' and ', unmatched),
    el('pre', insidePre),
    el('a', insideAnchor),
    el('button', el('p', insideButton)),
    el('p', withChildAnchor),
    el('p', withChildButton),
  );

  const refs = new Map([
    ['codex:abc', { id: 'codex:abc', title: 'Codex Title' }],
    ['pi:blank', { id: 'pi:blank', title: '   ' }],
  ]);

  assert.equal(markSessionReferences(root, new Map()), root);

  withStubDocument(() => {
    markSessionReferences(root, refs);
  });

  const buttons = root.querySelectorAll('button').filter(b => b.className === 'session-link');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].type, 'button');
  assert.equal(buttons[0].dataset.sessionId, 'codex:abc');
  assert.equal(buttons[0].title, 'codex:abc');
  assert.equal(buttons[0].textContent, 'Codex Title');
  assert.ok(buttons[0].querySelector('svg'));
  assert.equal(buttons[0].querySelector('span')?.textContent, 'Codex Title');

  assert.equal(buttons[1].dataset.sessionId, 'pi:blank');
  assert.equal(buttons[1].title, 'pi:blank');
  assert.equal(buttons[1].textContent, 'pi:blank');

  const remainingCodes = root.querySelectorAll('code');
  assert.deepEqual(
    remainingCodes,
    [unmatched, insidePre, insideAnchor, insideButton, withChildAnchor, withChildButton],
  );
});

test('mayContainSessionReference pre-filter detects code elements only', () => {
  assert.equal(mayContainSessionReference(null), false);
  assert.equal(mayContainSessionReference(''), false);
  assert.equal(mayContainSessionReference('<p>plain text</p>'), false);
  assert.equal(mayContainSessionReference('<p><codegen>id-1</codegen></p>'), false);
  assert.equal(mayContainSessionReference('<p><code>id-1</code></p>'), true);
  assert.equal(mayContainSessionReference('<p><CODE>id-1</CODE></p>'), true);
  assert.equal(mayContainSessionReference('<p><code class="x">id-1</code></p>'), true);
});

test('db:resolveSessionReferences resolves across all providers, untitled sessions, and batches >200', () => {
  const db = createMemoryDb();
  try {
    const insert = db.prepare('INSERT INTO sessions (id, title, source) VALUES (?, ?, ?)');
    insert.run('codex:abc', 'Codex session title', 'codex');
    insert.run('550e8400-e29b-41d4-a716-446655440000', 'Claude UUID session', 'claude');
    insert.run('deepseek:with%20space', null, 'deepseek');
    insert.run('pi:blank-title', '   ', 'pi');
    for (let i = 0; i < 250; i++) {
      insert.run(`batch-session-${i}`, `Batch ${i}`, i % 2 === 0 ? 'codex' : 'claude');
    }

    const resolve = registerResolveHandler(() => db);

    assert.deepEqual(resolve(null), []);
    assert.deepEqual(resolve([]), []);
    assert.deepEqual(resolve(['', '   ', 'has\nnewline', 'has\rreturn', 'x'.repeat(513), 42]), []);

    const multiProvider = resolve([
      '  codex:abc  ',
      'codex:abc',
      '550e8400-e29b-41d4-a716-446655440000',
      'deepseek:with%20space',
      'pi:blank-title',
      'unknown-session',
    ]);
    assert.deepEqual(
      new Map(multiProvider.map(row => [row.id, row.title])),
      new Map([
        ['codex:abc', 'Codex session title'],
        ['550e8400-e29b-41d4-a716-446655440000', 'Claude UUID session'],
        ['deepseek:with%20space', null],
        ['pi:blank-title', '   '],
      ]),
    );

    const largeBatchIds = [
      ...Array.from({ length: 250 }, (_, i) => `batch-session-${i}`),
      ...Array.from({ length: 300 }, (_, i) => `missing-${i}`),
    ];
    const largeBatchRows = resolve(largeBatchIds);
    assert.equal(largeBatchRows.length, 250);
    assert.ok(largeBatchRows.some(row => row.id === 'batch-session-0' && row.title === 'Batch 0'));
    assert.ok(largeBatchRows.some(row => row.id === 'batch-session-249' && row.title === 'Batch 249'));

    const cappedIds = Array.from({ length: 550 }, (_, i) => (
      i < 250 ? `batch-session-${i}` : `extra-${i}`
    ));
    assert.equal(resolve(cappedIds).length, 250);
    const overflowIds = [
      ...Array.from({ length: 500 }, (_, i) => `extra-${i}`),
      'codex:abc',
    ];
    assert.deepEqual(resolve(overflowIds), []);
  } finally {
    db.close();
  }
});

test('db:resolveSessionReferences returns empty for null db and propagates SQLite errors', () => {
  const resolveNull = registerResolveHandler(() => null);
  assert.deepEqual(resolveNull(['codex:abc']), []);

  const brokenDb = new DatabaseSync(':memory:');
  try {
    const resolveBroken = registerResolveHandler(() => brokenDb);
    assert.throws(() => resolveBroken(['codex:abc']), /no such table: sessions/);
  } finally {
    brokenDb.close();
  }
});

test('preload forwards resolveSessionReferences to db:resolveSessionReferences', async () => {
  const calls = [];
  let api;
  const electron = mock.module(electronHref, {
    namedExports: {
      contextBridge: {
        exposeInMainWorld(_name, exposedApi) {
          api = exposedApi;
        },
      },
      ipcRenderer: {
        invoke(...args) {
          calls.push(args);
          return Promise.resolve([{ id: 'codex:abc', title: 'Codex session' }]);
        },
        on() {},
        removeListener() {},
      },
    },
  });

  try {
    await import(`${preloadUrl.href}?session-refs=${Date.now()}`);
    const result = await api.resolveSessionReferences(['codex:abc', 'uuid-1']);
    assert.deepEqual(calls.at(-1), ['db:resolveSessionReferences', ['codex:abc', 'uuid-1']]);
    assert.deepEqual(result, [{ id: 'codex:abc', title: 'Codex session' }]);
  } finally {
    electron.restore();
    mock.reset();
  }
});
