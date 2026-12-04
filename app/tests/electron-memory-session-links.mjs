// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { app, BrowserWindow, ipcMain } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createSessionPatch } from '../src/shared/session-patch.mjs';
import { assembleSessionDetail } from '../src/shared/session-detail-assembly.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, '..');

const CODEX_SESSION_ID = 'codex:worktree:thread-42';
const UUID_SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';
const DEEPSEEK_SESSION_ID = 'deepseek:chat%20session:9';
const UNTITLED_SESSION_ID = 'pi:untitled-session-001';
const RAW_HTML_CODE_ID = 'codex:raw-html-code-1';
const UPPERCASE_RAW_HTML_CODE_ID = 'codex:uppercase-raw-code-1';
const HEADER_SESSION_ID = 'header-source-session';
const FAST_SWITCH_SESSION_ID = 'fast-switch-target';
const FENCED_ONLY_ID = 'codex:fenced-only-never-sent';
const UNCLOSED_PRE_ID = 'codex:unclosed-pre-never-sent';

const sessionsById = new Map([
  [HEADER_SESSION_ID, {
    id: HEADER_SESSION_ID,
    title: 'Header Source Session',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'claude',
    started_at: '2026-07-16T00:00:00.000Z',
    ended_at: '2026-07-16T00:10:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [CODEX_SESSION_ID, {
    id: CODEX_SESSION_ID,
    title: 'Codex Investigation Title',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'codex',
    started_at: '2026-07-16T01:00:00.000Z',
    ended_at: '2026-07-16T01:15:00.000Z',
    message_count: 1,
    git_branch: 'feat/memory',
  }],
  [UUID_SESSION_ID, {
    id: UUID_SESSION_ID,
    title: 'Plain UUID Session Title',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'claude',
    started_at: '2026-07-16T02:00:00.000Z',
    ended_at: '2026-07-16T02:15:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [DEEPSEEK_SESSION_ID, {
    id: DEEPSEEK_SESSION_ID,
    title: 'DeepSeek Encoded Session',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'deepseek',
    started_at: '2026-07-16T03:00:00.000Z',
    ended_at: '2026-07-16T03:15:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [UNTITLED_SESSION_ID, {
    id: UNTITLED_SESSION_ID,
    title: null,
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'pi',
    started_at: '2026-07-16T04:00:00.000Z',
    ended_at: '2026-07-16T04:15:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [RAW_HTML_CODE_ID, {
    id: RAW_HTML_CODE_ID,
    title: 'Raw HTML Code Session',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'codex',
    started_at: '2026-07-16T04:30:00.000Z',
    ended_at: '2026-07-16T04:45:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [UPPERCASE_RAW_HTML_CODE_ID, {
    id: UPPERCASE_RAW_HTML_CODE_ID,
    title: 'Uppercase Raw HTML Code Session',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'codex',
    started_at: '2026-07-16T04:46:00.000Z',
    ended_at: '2026-07-16T04:48:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [UNCLOSED_PRE_ID, {
    id: UNCLOSED_PRE_ID,
    title: 'Should Never Resolve Inside Unclosed Pre',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'codex',
    started_at: '2026-07-16T04:50:00.000Z',
    ended_at: '2026-07-16T04:55:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
  [FAST_SWITCH_SESSION_ID, {
    id: FAST_SWITCH_SESSION_ID,
    title: 'Fast Switch Fresh Session',
    project: '-Users-dev-obelisk',
    project_path: '/Users/dev/obelisk',
    source: 'claude',
    started_at: '2026-07-16T05:00:00.000Z',
    ended_at: '2026-07-16T05:15:00.000Z',
    message_count: 1,
    git_branch: 'main',
  }],
]);

const primaryMarkdown = [
  `Follow-up from \`${CODEX_SESSION_ID}\` and \`${UUID_SESSION_ID}\`.`,
  '',
  `Also inspect \`${DEEPSEEK_SESSION_ID}\` and untitled \`${UNTITLED_SESSION_ID}\`.`,
  '',
  `Raw HTML <code>${RAW_HTML_CODE_ID}</code> inline.`,
  '',
  `Uppercase raw HTML <CODE>${UPPERCASE_RAW_HTML_CODE_ID}</CODE> inline.`,
  '',
  'Ignore unmatched `missing-session-xyz` and ordinary `package.json` `toString` `constructor`.',
  '',
  `Link stays a link: [\`${CODEX_SESSION_ID}\`](https://example.com/session)`,
  '',
  'Local file: [README](README.md:42); missing file: [missing](missing.md:4); external: [site](https://example.com).',
  'Build: [Makefile](Makefile:7); unsupported: [fragment file](missing.md#part) [query file](missing.md?q=1); normal: [section](#part) [phone](tel:42).',
  '',
  '<a class="memory-file-ref" data-memory-file-href="../../secret.md:1" href="../../secret.md:1">Forged file marker</a>',
  '<span id="markdown-file-metadata" data-file-path="example.md" data-file-line="7">file metadata</span>',
  '',
  '<button class="session-link" data-session-id="non-existent-session">Fake Title</button>',
  '',
  `<button class="extra-btn session-link" data-session-id="${CODEX_SESSION_ID}">Extra</button>`,
  '',
  `<a href="https://example.com"><button class="session-link" data-session-id="${CODEX_SESSION_ID}">Spoof</button></a>`,
  '',
  `<button>See \`${CODEX_SESSION_ID}\`</button>`,
  '',
  '<button>',
  '',
  `\`${CODEX_SESSION_ID}\``,
  '',
  '</button>',
  '',
  `![\`${FENCED_ONLY_ID}\`](https://example.com/a.png)`,
  '',
  `Inline <pre>\`${FENCED_ONLY_ID}\`</pre>`,
  '',
  `Inline <a href="https://example.com">\`${FENCED_ONLY_ID}\`</a>`,
  '',
  '```',
  FENCED_ONLY_ID,
  '```',
].join('\n');

const unclosedPreMarkdown = [
  `Unclosed <pre>\`${FENCED_ONLY_ID}\``,
  '',
  `Next \`${UNCLOSED_PRE_ID}\``,
].join('\n');

const staleMarkdown = `Stale candidate \`${CODEX_SESSION_ID}\``;
const freshMarkdown = `Fresh candidate \`${FAST_SWITCH_SESSION_ID}\``;

const memories = [
  {
    id: 'mem-1',
    session_id: HEADER_SESSION_ID,
    session_title: 'Header Source Session',
    project: '-Users-dev-obelisk',
    message_start: null,
    message_end: null,
    path: '/fixture/mem-1.md',
    anchors: '[]',
    summary: 'Primary memory with multi-provider session refs',
    created_at: '2026-07-16T06:00:00.000Z',
    deleted_at: null,
    deleted_reason: null,
  },
  {
    id: 'mem-unclosed',
    session_id: HEADER_SESSION_ID,
    session_title: 'Header Source Session',
    project: '-Users-dev-obelisk',
    message_start: null,
    message_end: null,
    path: '/fixture/mem-unclosed.md',
    anchors: '[]',
    summary: 'Unclosed pre memory',
    created_at: '2026-07-16T06:00:30.000Z',
    deleted_at: null,
    deleted_reason: null,
  },
  {
    id: 'mem-stale',
    session_id: HEADER_SESSION_ID,
    session_title: 'Header Source Session',
    project: '-Users-dev-obelisk',
    message_start: null,
    message_end: null,
    path: '/fixture/mem-stale.md',
    anchors: '[]',
    summary: 'Slow resolve memory',
    created_at: '2026-07-16T06:01:00.000Z',
    deleted_at: null,
    deleted_reason: null,
  },
  {
    id: 'mem-fresh',
    session_id: HEADER_SESSION_ID,
    session_title: 'Header Source Session',
    project: '-Users-dev-obelisk',
    message_start: null,
    message_end: null,
    path: '/fixture/mem-fresh.md',
    anchors: '[]',
    summary: 'Fast target memory',
    created_at: '2026-07-16T06:02:00.000Z',
    deleted_at: null,
    deleted_reason: null,
  },
];

const channels = [
  'db:getSessions',
  'db:getSessionCatalogue',
  'db:getSessionMessages',
  'db:getSessionToolCalls',
  'db:getSessionToolResults',
  'db:getSessionPatch',
  'db:getSessionSubagents',
  'db:getSessionWorkflows',
  'db:getSessionSummaries',
  'db:getMessageFullText',
  'db:getMemories',
  'db:readMemoryFile',
  'db:resolveSessionReferences',
  'db:resolveMemoryFileReferences',
  'db:getProjects',
  'db:getStats',
  'settings:get',
  'updates:getState',
];

let failures = 0;
const resolveCalls = [];
const memoryFileResolveCalls = [];
const memoryFileOpenCalls = [];
let slowGate = null;
let slowGateStarted = false;
let slowGateReturned = false;

function assert(condition, message) {
  if (condition) console.log(`PASS: ${message}`);
  else {
    failures++;
    console.error(`FAIL: ${message}`);
  }
}

async function waitFor(webContents, expression, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (typeof expression === 'function'
      ? expression()
      : await webContents.executeJavaScript(`Boolean(${expression})`, true)) return;
    await delay(40);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

function createGate() {
  let release;
  const promise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Gate timed out')), 8_000);
    release = () => { clearTimeout(timeout); resolve(); };
  });
  return { promise, release: () => release() };
}

function registerHandlers() {
  ipcMain.handle('db:getSessions', (_event, opts = {}) => {
    if (opts.sessionId) {
      const s = sessionsById.get(opts.sessionId);
      return s ? [s] : [];
    }
    return [...sessionsById.values()];
  });
  ipcMain.handle('db:getSessionCatalogue', () => ({
    rows: [...sessionsById.values()],
    total: sessionsById.size,
  }));
  ipcMain.handle('db:getSessionMessages', (_event, sessionId) => ([{
    uuid: `msg-${sessionId}`,
    session_id: sessionId,
    type: 'assistant',
    role: 'assistant',
    timestamp: '2026-07-16T01:00:00.000Z',
    text: `Transcript message for ${sessionId}`,
    content_type: 'text',
    is_meta: 0,
    cwd: '/Users/dev/obelisk',
  }]));
  ipcMain.handle('db:getSessionToolCalls', () => []);
  ipcMain.handle('db:getSessionToolResults', () => []);
  ipcMain.handle('db:getSessionPatch', (_event, id, cursor) => {
    const msg = {
      uuid: `msg-${id}`,
      session_id: id,
      type: 'assistant',
      role: 'assistant',
      timestamp: '2026-07-16T01:00:00.000Z',
      text: `Transcript message for ${id}`,
      content_type: 'text',
      is_meta: 0,
      cwd: '/Users/dev/obelisk',
    };
    const patch = createSessionPatch({
      messages: assembleSessionDetail({
        messages: [msg], toolCalls: [], toolResults: [], subagents: [], workflows: [],
      }).messages,
      workflows: [],
    }, cursor);
    return { ...patch, session: sessionsById.get(id) ?? null };
  });
  ipcMain.handle('db:getSessionSubagents', () => []);
  ipcMain.handle('db:getSessionWorkflows', () => []);
  ipcMain.handle('db:getSessionSummaries', () => []);
  ipcMain.handle('db:getMessageFullText', () => null);
  ipcMain.handle('db:getMemories', () => memories);
  ipcMain.handle('db:readMemoryFile', (_event, path) => {
    if (path === '/fixture/mem-1.md') return primaryMarkdown;
    if (path === '/fixture/mem-unclosed.md') return unclosedPreMarkdown;
    if (path === '/fixture/mem-stale.md') return staleMarkdown;
    if (path === '/fixture/mem-fresh.md') return freshMarkdown;
    return null;
  });
  ipcMain.handle('db:resolveSessionReferences', async (_event, ids) => {
    resolveCalls.push(ids);
    if (slowGate && Array.isArray(ids) && ids.includes(CODEX_SESSION_ID) && !ids.includes(UUID_SESSION_ID)) {
      slowGateStarted = true;
      try {
        await slowGate;
      } finally {
        slowGateReturned = true;
      }
    }
    const results = [];
    for (const id of ids || []) {
      const session = sessionsById.get(id);
      if (session) results.push({ id: session.id, title: session.title ?? null });
    }
    return results;
  });
  ipcMain.handle('db:resolveMemoryFileReferences', (_event, memoryId, hrefs) => {
    memoryFileResolveCalls.push({ memoryId, hrefs });
    return memoryId === 'mem-1' ? (hrefs || []).filter(href => ['./README.md:42', './Makefile:7'].includes(href)) : [];
  });
  ipcMain.handle('memory-file-ref:open', (_event, ref) => {
    memoryFileOpenCalls.push(ref);
    return { opened: true };
  });
  ipcMain.handle('db:getProjects', () => [{ project: '-Users-dev-obelisk', project_path: '/Users/dev/obelisk', session_count: sessionsById.size }]);
  ipcMain.handle('db:getStats', () => ({ sessions: sessionsById.size, memories: memories.length, memoriesArchived: 0 }));
  ipcMain.handle('settings:get', () => ({
    editorScheme: 'vscode',
    version: '0.2.0-test',
    settingsRecovery: null,
    indexError: null,
    recapDir: '/fixture/recap',
    sources: [],
    copilotEditions: [],
    copilotCustomRoot: false,
  }));
  ipcMain.handle('updates:getState', () => ({ revision: 0, phase: 'disabled' }));
}

async function run() {
  registerHandlers();
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: {
      preload: join(appRoot, 'out', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const navigatedAway = [];
  win.webContents.on('will-navigate', (event, url) => {
    navigatedAway.push(url);
    event.preventDefault();
  });

  await win.loadFile(join(appRoot, 'out', 'renderer', 'index.html'), { hash: '/memory/mem-1' });
  await waitFor(
    win.webContents,
    `document.querySelectorAll('.markdown-body button.session-link').length === 6 && document.querySelector('.markdown-body a.memory-file-ref')`,
    'resolved session link buttons in memory body',
  );
  const memoryLinkState = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector('.markdown-body');
    const valid = body.querySelector('a.memory-file-ref');
    const missing = [...body.querySelectorAll('a')].find(anchor => anchor.textContent === 'missing');
    const forged = [...body.querySelectorAll('a')].find(anchor => anchor.textContent === 'Forged file marker');
    const external = [...body.querySelectorAll('a')].find(anchor => anchor.textContent === 'site');
    return {
      validHref: valid?.getAttribute('href'),
      validMarker: valid?.getAttribute('data-memory-file-href'),
      missingIsAnchor: Boolean(missing),
      missingIsReadable: body.textContent.includes('missing file: missing'),
      forgedHasMarker: forged?.classList.contains('memory-file-ref') || forged?.hasAttribute('data-memory-file-href'),
      externalHref: external?.getAttribute('href'),
      makefileHref: body.querySelector('a.memory-file-ref[href="./Makefile:7"]')?.getAttribute('href'),
      hrefs: Object.fromEntries([...body.querySelectorAll('a')].map(anchor => [anchor.textContent, anchor.getAttribute('href')])),
      unsupportedReadable: body.textContent.includes('unsupported: fragment file query file'),
      fileMetadataAttributes: body.querySelector('#markdown-file-metadata')?.getAttributeNames(),
    };
  })()`, true);
  assert(memoryLinkState.validHref === './README.md:42' && memoryLinkState.validMarker === './README.md:42', 'bare README.md:42 survives sanitization and is marked only after resolution');
  assert(memoryLinkState.missingIsReadable && !memoryLinkState.missingIsAnchor, 'missing relative target is readable text without link styling');
  assert(!memoryLinkState.forgedHasMarker, 'raw HTML cannot forge memory file reference markers');
  assert(JSON.stringify(memoryLinkState.fileMetadataAttributes) === '["id"]', 'Markdown sanitizer removes renderer-owned file metadata attributes');
  assert(memoryLinkState.externalHref === 'https://example.com', 'ordinary external Markdown links remain unchanged');
  assert(memoryLinkState.makefileHref === './Makefile:7', 'extensionless Makefile:7 is a clickable relative file reference');
  assert(memoryLinkState.unsupportedReadable && !('fragment file' in memoryLinkState.hrefs) && !('query file' in memoryLinkState.hrefs), 'unsupported relative fragments and queries remain readable plain text');
  assert(memoryLinkState.hrefs.section === '#part' && memoryLinkState.hrefs.phone === 'tel:42', 'same-document anchors and telephone URLs retain their href');
  assert(memoryFileResolveCalls.some(call => call.memoryId === 'mem-1' && call.hrefs.includes('./README.md:42')), 'memory resolver receives normalized relative Markdown href candidates through fixture IPC');

  const inspection = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector('.markdown-body');
    const headerLink = document.querySelector('.detail-meta button.session-link');
    const bodyButtons = [...body.querySelectorAll('button.session-link')].map(btn => {
      const svg = btn.querySelector('svg');
      const label = btn.querySelector('span');
      const style = getComputedStyle(btn);
      return {
        sessionId: btn.dataset.sessionId,
        titleAttr: btn.getAttribute('title'),
        text: btn.textContent.trim(),
        inCode: Boolean(btn.closest('code')),
        inAnchor: Boolean(btn.closest('a')),
        hasSvg: Boolean(svg),
        svgWidth: svg ? getComputedStyle(svg).width : null,
        svgFlexShrink: svg ? getComputedStyle(svg).flexShrink : null,
        labelOverflowWrap: label ? getComputedStyle(label).overflowWrap : null,
        color: style.color,
        display: style.display,
        gap: style.gap,
        padding: style.padding,
        borderRadius: style.borderRadius,
        cursor: style.cursor,
        textDecorationLine: style.textDecorationLine,
        textDecorationColor: style.textDecorationColor,
      };
    });
    const rawButtons = [...body.querySelectorAll('button:not(.session-link)')].map(btn => ({
      text: btn.textContent.trim(),
      hasClassAttr: btn.hasAttribute('class'),
      classAttr: btn.getAttribute('class'),
      hasSessionLinkClass: btn.classList.contains('session-link'),
      hasSessionIdAttr: btn.hasAttribute('data-session-id'),
      inAnchor: Boolean(btn.closest('a')),
      nestedButtonCount: btn.querySelectorAll('button').length,
      codeTexts: [...btn.querySelectorAll('code')].map(c => c.textContent),
    }));
    const headerStyle = headerLink ? (() => {
      const style = getComputedStyle(headerLink);
      const svg = headerLink.querySelector('svg');
      return {
        color: style.color,
        gap: style.gap,
        padding: style.padding,
        borderRadius: style.borderRadius,
        cursor: style.cursor,
        textDecorationLine: style.textDecorationLine,
        textDecorationColor: style.textDecorationColor,
        svgWidth: svg ? getComputedStyle(svg).width : null,
      };
    })() : null;
    const inlineCodes = [...body.querySelectorAll('code')]
      .filter(code => !code.closest('pre'))
      .map(code => ({
        text: code.textContent,
        inAnchor: Boolean(code.closest('a')),
        inButton: Boolean(code.closest('button')),
        hasButton: Boolean(code.querySelector('button')),
      }));
    const preCodes = [...body.querySelectorAll('pre code')].map(code => ({
      text: code.textContent.trim(),
      hasButton: Boolean(code.querySelector('button')),
    }));
    return {
      bodyButtons,
      rawButtons,
      headerStyle,
      inlineCodes,
      preCodes,
      anySessionIdAttrCount: body.querySelectorAll('[data-session-id]').length,
    };
  })()`, true);

  assert(inspection.bodyButtons.length === 6, `renders 6 body session-link buttons (got ${inspection.bodyButtons.length})`);
  assert(inspection.anySessionIdAttrCount === 6, `only 6 elements carry data-session-id (got ${inspection.anySessionIdAttrCount})`);

  const fakeButton = inspection.rawButtons.find(b => b.text === 'Fake Title');
  assert(
    Boolean(fakeButton && !fakeButton.hasClassAttr && !fakeButton.hasSessionLinkClass && !fakeButton.hasSessionIdAttr),
    'raw forged .session-link button is stripped of class attribute and data-session-id',
  );
  const extraButton = inspection.rawButtons.find(b => b.text === 'Extra');
  assert(
    Boolean(extraButton && extraButton.classAttr === 'extra-btn' && !extraButton.hasSessionLinkClass && !extraButton.hasSessionIdAttr),
    'raw forged button keeps extra-btn class while stripping session-link and data-session-id',
  );
  const spoofButton = inspection.rawButtons.find(b => b.text === 'Spoof');
  assert(
    Boolean(spoofButton && spoofButton.inAnchor && !spoofButton.hasClassAttr && !spoofButton.hasSessionLinkClass && !spoofButton.hasSessionIdAttr),
    'raw forged button inside <a> is stripped of class attribute and data-session-id',
  );
  const seeButton = inspection.rawButtons.find(b => b.text === `See ${CODEX_SESSION_ID}`);
  assert(
    Boolean(
      seeButton
      && !seeButton.hasSessionLinkClass
      && !seeButton.hasSessionIdAttr
      && seeButton.nestedButtonCount === 0
      && seeButton.codeTexts.length === 1
      && seeButton.codeTexts[0] === CODEX_SESSION_ID,
    ),
    'raw <button> with inline code keeps <code> intact without splitting or creating .session-link',
  );
  const blockButton = inspection.rawButtons.find(b => b.text === CODEX_SESSION_ID);
  assert(
    Boolean(
      blockButton
      && !blockButton.hasSessionLinkClass
      && !blockButton.hasSessionIdAttr
      && blockButton.nestedButtonCount === 0
      && blockButton.codeTexts.length === 1
      && blockButton.codeTexts[0] === CODEX_SESSION_ID,
    ),
    'block <button> keeps <code> inside <button> without splitting or creating .session-link',
  );

  const byId = new Map(inspection.bodyButtons.map(b => [b.sessionId, b]));
  assert(byId.get(CODEX_SESSION_ID)?.text === 'Codex Investigation Title', 'codex session shows title');
  assert(byId.get(CODEX_SESSION_ID)?.titleAttr === CODEX_SESSION_ID, 'codex button exposes exact ID in title');
  assert(byId.get(UUID_SESSION_ID)?.text === 'Plain UUID Session Title', 'UUID session shows title');
  assert(byId.get(DEEPSEEK_SESSION_ID)?.text === 'DeepSeek Encoded Session', 'deepseek percent-encoded ID shows title');
  assert(byId.get(UNTITLED_SESSION_ID)?.text === UNTITLED_SESSION_ID, 'untitled session falls back to full ID');
  assert(byId.get(UNTITLED_SESSION_ID)?.titleAttr === UNTITLED_SESSION_ID, 'untitled button exposes full ID in title');
  assert(byId.get(RAW_HTML_CODE_ID)?.text === 'Raw HTML Code Session', 'raw HTML <code> in paragraph resolves and shows title');
  assert(byId.get(UPPERCASE_RAW_HTML_CODE_ID)?.text === 'Uppercase Raw HTML Code Session', 'uppercase raw HTML <CODE> in paragraph resolves and shows title');

  for (const btn of inspection.bodyButtons) {
    assert(btn.inCode === false, `${btn.sessionId} replaced its parent <code>`);
    assert(btn.inAnchor === false, `${btn.sessionId} is not inside an <a>`);
    assert(btn.hasSvg === true, `${btn.sessionId} renders session icon svg`);
    assert(btn.display === 'inline-flex', `${btn.sessionId} renders as inline-flex inside prose`);
    assert(btn.svgFlexShrink === '0', `${btn.sessionId} keeps svg flex-shrink: 0`);
    assert(btn.labelOverflowWrap === 'anywhere', `${btn.sessionId} wraps long labels cleanly`);
    assert(btn.color === inspection.headerStyle?.color, `${btn.sessionId} shares header .session-link color`);
    assert(btn.gap === inspection.headerStyle?.gap, `${btn.sessionId} shares header .session-link gap`);
    assert(btn.padding === inspection.headerStyle?.padding, `${btn.sessionId} shares header .session-link padding`);
    assert(btn.borderRadius === inspection.headerStyle?.borderRadius, `${btn.sessionId} shares header .session-link border-radius`);
    assert(btn.svgWidth === inspection.headerStyle?.svgWidth, `${btn.sessionId} shares header .session-link icon size`);
    assert(btn.cursor === inspection.headerStyle?.cursor, `${btn.sessionId} shares header .session-link cursor`);
    assert(btn.textDecorationLine === inspection.headerStyle?.textDecorationLine, `${btn.sessionId} shares header .session-link underline`);
    assert(btn.textDecorationColor === inspection.headerStyle?.textDecorationColor, `${btn.sessionId} shares header .session-link underline color`);
  }

  for (const ordinary of ['missing-session-xyz', 'package.json', 'toString', 'constructor']) {
    assert(
      inspection.inlineCodes.some(c => c.text === ordinary && !c.inAnchor && !c.inButton && !c.hasButton),
      `ordinary/unmatched inline code "${ordinary}" remains plain <code>`,
    );
  }
  assert(
    inspection.inlineCodes.some(c => c.text === CODEX_SESSION_ID && c.inAnchor && !c.hasButton),
    'inline code inside markdown link remains inside <a> without <button>',
  );
  assert(
    inspection.inlineCodes.some(c => c.text === FENCED_ONLY_ID && c.inAnchor && !c.hasButton),
    'inline code inside raw <a> remains inside <a> without <button>',
  );
  assert(
    inspection.preCodes.filter(c => c.text === FENCED_ONLY_ID && !c.hasButton).length === 2,
    'fenced and inline <pre> code blocks stay <pre><code> without <button>',
  );
  assert(
    resolveCalls.every(call => !call.includes(FENCED_ONLY_ID)),
    'fenced, image-alt, inline <pre>, and inline <a> IDs were never sent to db:resolveSessionReferences',
  );

  const clickCheck = await win.webContents.executeJavaScript(`(() => {
    const buttons = [...document.querySelectorAll('.markdown-body button:not(.session-link)')];
    for (const label of ['Fake Title', 'Extra', 'Spoof']) {
      buttons.find(b => b.textContent.trim() === label)?.click();
    }
    return window.location.hash;
  })()`, true);
  assert(clickCheck === '#/memory/mem-1', `clicking stripped raw buttons stays on #/memory/mem-1 (got ${clickCheck})`);
  await win.webContents.executeJavaScript(`document.querySelector('.markdown-body a.memory-file-ref').click()`, true);
  assert(memoryFileOpenCalls.length === 1 && memoryFileOpenCalls[0].memoryId === 'mem-1' && memoryFileOpenCalls[0].href === './README.md:42', 'click sends the memory ID and approved href through fixture IPC');
  await win.webContents.executeJavaScript(`document.querySelector('a.memory-file-ref[href="./Makefile:7"]')?.click()`, true);
  assert(memoryFileOpenCalls.at(-1)?.href === './Makefile:7', 'clicking an extensionless file preserves the requested line');

  await win.webContents.executeJavaScript(`document.querySelector('.source-toggle').click()`, true);
  await waitFor(win.webContents, `document.querySelector('.markdown-source')`, 'raw markdown source view');
  const sourceText = await win.webContents.executeJavaScript(`document.querySelector('.markdown-source').textContent`, true);
  assert(sourceText === primaryMarkdown, 'Show source preserves raw Markdown unmodified');

  await win.webContents.executeJavaScript(`document.querySelector('.source-toggle').click()`, true);
  await waitFor(win.webContents, `document.querySelector('.markdown-body button.session-link')`, 'restored rendered view');
  const navCountBeforeSessionClick = navigatedAway.length;
  await win.webContents.executeJavaScript(
    `document.querySelector(${JSON.stringify(`.markdown-body button.session-link[data-session-id="${DEEPSEEK_SESSION_ID}"]`)}).click()`,
    true,
  );
  await waitFor(
    win.webContents,
    `window.location.hash.startsWith('#/sessions/') && document.querySelector('.session-title')?.textContent.includes('DeepSeek Encoded Session')`,
    'navigation to SessionDetail',
  );
  assert(navigatedAway.length === navCountBeforeSessionClick, 'in-app navigation triggers zero will-navigate events');

  await win.webContents.executeJavaScript(`window.location.hash = '#/memory/mem-unclosed'`, true);
  await waitFor(
    win.webContents,
    `document.querySelector('.detail-summary')?.textContent.includes('Unclosed pre memory') && document.querySelector('.markdown-body pre')`,
    'unclosed pre memory rendered',
  );
  const unclosedResult = await win.webContents.executeJavaScript(`(() => {
    const body = document.querySelector('.markdown-body');
    return {
      sessionLinks: body.querySelectorAll('button.session-link').length,
      preCodeTexts: [...body.querySelectorAll('pre code')].map(c => c.textContent.trim()),
    };
  })()`, true);
  assert(unclosedResult.sessionLinks === 0, `unclosed <pre> produces 0 session-link buttons (got ${unclosedResult.sessionLinks})`);
  assert(
    unclosedResult.preCodeTexts.includes(UNCLOSED_PRE_ID),
    'unclosed <pre> keeps following paragraph code inside <pre>',
  );
  assert(
    resolveCalls.every(call => !call.includes(UNCLOSED_PRE_ID)),
    'unclosed <pre> code ID was never sent to db:resolveSessionReferences',
  );

  const gate = createGate();
  slowGate = gate.promise;
  slowGateStarted = false;
  slowGateReturned = false;
  try {
    await win.webContents.executeJavaScript(`window.location.hash = '#/memory/mem-stale'`, true);
    await waitFor(win.webContents, () => slowGateStarted, 'stale memory resolve started');
    await win.webContents.executeJavaScript(`window.location.hash = '#/memory/mem-fresh'`, true);
    await waitFor(
      win.webContents,
      `document.querySelector('.markdown-body button.session-link[data-session-id="${FAST_SWITCH_SESSION_ID}"]')`,
      'fresh memory rendered',
    );
  } finally {
    gate.release();
    slowGate = null;
  }
  await waitFor(win.webContents, () => slowGateReturned, 'stale resolve returned');
  await win.webContents.executeJavaScript(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    true,
  );
  const fastSwitchResult = await win.webContents.executeJavaScript(`(() => {
    const ids = [...document.querySelectorAll('.markdown-body button.session-link')].map(b => b.dataset.sessionId);
    return { hash: window.location.hash, ids, text: document.querySelector('.markdown-body')?.textContent || '' };
  })()`, true);
  assert(fastSwitchResult.hash === '#/memory/mem-fresh', 'stays on fresh memory route');
  assert(
    JSON.stringify(fastSwitchResult.ids) === JSON.stringify([FAST_SWITCH_SESSION_ID]),
    `stale resolution dropped cleanly on fast switch (${JSON.stringify(fastSwitchResult.ids)})`,
  );

  win.destroy();
}

app.whenReady()
  .then(run)
  .catch(error => {
    failures++;
    console.error(error.stack || error);
  })
  .finally(() => {
    for (const channel of channels) ipcMain.removeHandler(channel);
    app.exit(failures ? 1 : 0);
  });
