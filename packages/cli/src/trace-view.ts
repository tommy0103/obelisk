// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// `obelisk trace view`: the static viewer bundled at dist/viewer, served to
// this computer's browser or written to a directory, with the traces beside it.

import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serializeTrace, type TraceInputFormat } from '../../core/src/core.ts';
import type { UsfEnvelope, UsfProfile } from '../../core/src/usf-model.ts';

const VIEWER_DIR = fileURLToPath(new URL('../../viewer/', import.meta.url));
/** Read by packages/usf-viewer/src/trace-source.ts, relative to the page. */
const PRELOAD_NAME = 'trace-preload.json';

const CONTENT_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function requireViewer(viewerDir = VIEWER_DIR): void {
  if (!existsSync(join(viewerDir, 'index.html'))) {
    throw new Error(`The trace viewer is missing from this CLI build (expected ${join(viewerDir, 'index.html')})`);
  }
}

/** Copies from a read-only store such as Nix inherit 0555/0444; make the copy writable before writing preload or cleaning up. */
function makeWritable(root: string): void {
  chmodSync(root, statSync(root).mode | 0o700);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) makeWritable(full);
    else if (!entry.isSymbolicLink()) chmodSync(full, statSync(full).mode | 0o200);
  }
}

/** Every envelope goes through the profile here, so nothing it removes is served or written. */
export function tracePreload(
  envelopes: readonly UsfEnvelope[],
  { filename, format, profile }: { readonly filename: string; readonly format: TraceInputFormat; readonly profile: UsfProfile },
): string {
  const sessions = envelopes.map((env) => serializeTrace([env], { format: 'usf', profile, pretty: false }).trimEnd());
  return `{"filename":${JSON.stringify(filename)},"format":${JSON.stringify(format)},"envelopes":[${sessions.join(',')}]}\n`;
}

/** Fails before any session is read when the export could not be written. */
export function checkStaticTarget(dir: string, viewerDir = VIEWER_DIR): void {
  requireViewer(viewerDir);
  const target = resolve(dir);
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(`--export-static needs a new or empty directory; ${target} is not a directory`);
    }
    if (readdirSync(target).length > 0) {
      throw new Error(`--export-static needs a new or empty directory; ${target} is not empty`);
    }
  }
}

/** Written beside the target and renamed into place, so an interrupted export leaves no partial site there. */
export function exportStaticViewer(dir: string, preload: string | null, viewerDir = VIEWER_DIR): void {
  checkStaticTarget(dir, viewerDir);
  const target = resolve(dir);
  mkdirSync(dirname(target), { recursive: true });
  const staging = mkdtempSync(join(dirname(target), '.obelisk-viewer-'));
  try {
    const site = join(staging, 'site');
    cpSync(viewerDir, site, { recursive: true });
    makeWritable(site);
    if (preload !== null) writeFileSync(join(site, PRELOAD_NAME), preload);
    if (existsSync(target)) rmdirSync(target);
    renameSync(site, target);
  } finally {
    try {
      if (existsSync(staging)) makeWritable(staging);
    } catch {
      // Best effort so rmSync can clean up a partially copied read-only tree.
    }
    rmSync(staging, { recursive: true, force: true });
  }
}

/** The only paths the server answers: the viewer's own files, read once, and the preload. */
function servedFiles(preload: string): Map<string, { type: string; body: Buffer }> {
  requireViewer();
  const files = new Map<string, { type: string; body: Buffer }>();
  const add = (path: string, body: Buffer) => files.set(path, { type: CONTENT_TYPES[extname(path)] ?? 'application/octet-stream', body });
  for (const entry of readdirSync(VIEWER_DIR, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    add(`/${relative(VIEWER_DIR, file).split(sep).join('/')}`, readFileSync(file));
  }
  files.set('/', files.get('/index.html')!);
  add(`/${PRELOAD_NAME}`, Buffer.from(preload));
  return files;
}

function openInBrowser(url: string): void {
  const [command, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  const failed = (reason: string) => process.stderr.write(`Warning: could not open a browser (${reason}); open the address yourself\n`);
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', (error) => failed(error.message));
  child.on('exit', (code) => {
    if (code) failed(`${command} exited with ${code}`);
  });
  child.unref();
}

/** Serves the viewer on the loopback interface until the process is asked to stop. */
export async function serveViewer(
  preload: string,
  { port, open, label }: { readonly port: number; readonly open: boolean; readonly label: string },
): Promise<void> {
  const files = servedFiles(preload);
  let bound = 0;
  let hosts = new Set<string>();
  const server = createServer((req, res) => {
    const refuse = (status: number) => res.writeHead(status, SECURITY_HEADERS).end();
    // Another site can point its own name at 127.0.0.1; only these names are ours.
    if (!hosts.has((req.headers.host ?? '').toLowerCase())) return refuse(403);
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(405);
    const file = files.get((req.url ?? '').split('?', 1)[0]);
    if (!file) return refuse(404);
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': file.type, 'Content-Length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  });

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => {
      bound = (server.address() as AddressInfo).port;
      hosts = new Set([
        `127.0.0.1:${bound}`,
        `localhost:${bound}`,
        ...(bound === 80 ? ['127.0.0.1', 'localhost'] : []),
      ]);
      done();
    });
  });

  const url = `http://127.0.0.1:${bound}/`;
  process.stdout.write(`Viewing ${label} at ${url}\nPress Ctrl+C to stop\n`);
  if (open) openInBrowser(url);

  await new Promise<void>((stopped) => {
    const stop = () => {
      server.close(() => stopped());
      server.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
