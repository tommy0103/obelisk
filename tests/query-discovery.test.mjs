// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { createQueryApi } from '../packages/core/src/query.ts';
import { runCli } from './cli-test-helpers.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const require = createRequire(new URL('../app/package.json', import.meta.url));
const probeDb = new DatabaseSync(':memory:');
let nodeRejectsUndefined = false;
try { probeDb.prepare('SELECT ?').get(undefined); } catch { nodeRejectsUndefined = true; }
probeDb.close();

function detailedOptions(docs, name) {
  const section = docs.split(`#### \`${name}(`)[1]?.split('\n#### ')[0];
  assert.ok(section, `missing documentation for ${name}`);
  const documented = new Set();
  for (const row of section.split('\n').filter(line => line.startsWith('| '))) {
    const firstCell = row.split('|')[1];
    for (const match of firstCell.matchAll(/`([^`]+)`/g)) {
      if (match[1].startsWith('opts.')) documented.add(match[1].slice(5));
      else if (name === 'messages') documented.add(match[1]);
    }
  }
  if (name === 'trace' && /`\{ includeInactive: true \}`/.test(section)) documented.add('includeInactive');
  return [...documented].sort();
}

test('discovery covers live query globals and public schema without returning rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO sessions(id,title) VALUES ('secret-id','secret-title'); CREATE TABLE unrelated(secret TEXT)");
  db.exec('CREATE TEMP TABLE sessions (foreign_column TEXT)');
  const api = createQueryApi(db);
  assert.deepEqual(api.help().helpers.sort(), Object.keys(api).sort());
  for (const name of Object.keys(api)) {
    const info = api.help(name);
    assert.equal(info.name, name);
    assert.equal(typeof info.signature, 'string');
    assert.ok(Array.isArray(info.options));
    assert.equal(typeof info.returns, 'string');
  }
  const docs = readFileSync(new URL('../skill-doc/references/api-reference.md', import.meta.url), 'utf8');
  const expectedRows = Object.keys(api).map(name => {
    const { signature, options } = api.help(name);
    return `| \`${name}\` | \`${signature}\` | ${options.length ? options.map(option => `\`${option}\``).join(', ') : '—'} |`;
  });
  const table = docs.split('<!-- query-help-options:start -->')[1]?.split('<!-- query-help-options:end -->')[0];
  assert.ok(table, 'missing runtime discovery options table');
  assert.deepEqual(table.trim().split('\n').slice(2), expectedRows);
  for (const name of Object.keys(api).filter(name => !['help', 'sql', 'recent'].includes(name))) {
    assert.deepEqual(detailedOptions(docs, name), api.help(name).options.slice().sort(), `${name}: detail table and runtime differ`);
  }
  assert.deepEqual(api.help('recent').options, api.help('sessions').options);
  assert.match(docs, /Compatibility alias for `sessions\(optsOrN\?\)`/);
  assert.equal(readFileSync(new URL('../packages/dsh-plugin/skill/references/api-reference.md', import.meta.url), 'utf8'), docs);
  for (const path of ['../skill-doc/SKILL.md', '../packages/dsh-plugin/skill/SKILL.md']) {
    const skill = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.match(skill, /help\(\)/);
    assert.match(skill, /If the user forbids index refreshes or writes,\s+stop and ask for permission before running/i, path);
  }
  const tables = api.help('tables');
  assert.ok(tables.includes('messages'));
  assert.ok(!tables.includes('messages_fts_data'));
  assert.ok(!tables.includes('unrelated'));
  const result = api.help('table:sessions');
  assert.ok(result.columns.some(column => column.name === 'title'));
  assert.ok(!result.columns.some(column => column.name === 'foreign_column'));
  assert.doesNotMatch(JSON.stringify(result), /secret-id|secret-title/);
  for (const name of ['unrelated', 'messages_fts_data', '__proto__', "sessions'); DROP TABLE sessions;--"]) {
    assert.throws(() => api.help(`table:${name}`), /Unknown or unavailable/);
  }
  assert.throws(() => api.help('constructor'), /Unknown help target/);
  api.help('search').options.push('forged');
  assert.throws(() => api.search('x', { forged: true }), /does not support option forged/);
  db.close();
});

test('detail parity catches removed and added options, including combined messages cells', () => {
  const docs = readFileSync(new URL('../skill-doc/references/api-reference.md', import.meta.url), 'utf8');
  const messages = detailedOptions(docs, 'messages');
  assert.notDeepEqual(detailedOptions(docs.replace('| `beforeCount`, `afterCount` | Around only;', '| `beforeCount` | Around only;'), 'messages'), messages);
  assert.notDeepEqual(detailedOptions(docs.replace('| `uuid` | Exact message lookup', '| `uuid`, `unknownOption` | Exact message lookup'), 'messages'), messages);
  const subagents = detailedOptions(docs, 'subagents');
  const start = docs.indexOf('#### `subagents(');
  const end = docs.indexOf('\n#### `', start + 1);
  const changed = docs.slice(0, start) + docs.slice(start, end).replace('| `opts.branch`', '| `opts.typo`') + docs.slice(end);
  assert.notDeepEqual(detailedOptions(changed, 'subagents'), subagents);
});

test('schema discovery uses metadata queries on both SQLite adapters', () => {
  const BetterSqlite = require('better-sqlite3');
  for (const db of [new DatabaseSync(':memory:'), new BetterSqlite(':memory:')]) {
    db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
    const statements = [];
    const proxy = {
      prepare(sql) { statements.push(sql); return db.prepare(sql); },
      exec: sql => db.exec(sql), close: () => db.close(),
    };
    const api = createQueryApi(proxy);
    assert.ok(api.help('table:messages').columns.some(column => column.name === 'uuid'));
    assert.ok(api.help('tables').includes('messages_fts'));
    assert.ok(statements.every(sql => /sqlite_master|pragma_table_info/i.test(sql)));
    db.close();
  }
});

test('schema discovery reports only public tables present in partial and legacy indexes', () => {
  for (const schema of [
    '',
    'CREATE TABLE sessions (id TEXT PRIMARY KEY, old_column TEXT)',
    'CREATE TABLE messages (uuid TEXT PRIMARY KEY); CREATE TABLE messages_fts_data (secret TEXT)',
  ]) {
    const db = new DatabaseSync(':memory:');
    db.exec(schema);
    const api = createQueryApi(db);
    const names = api.help('tables');
    assert.ok(!names.includes('messages_fts_data'));
    for (const table of ['sessions', 'messages', 'memories']) {
      if (names.includes(table)) {
        assert.ok(api.help(`table:${table}`).columns.length > 0);
      } else {
        assert.throws(() => api.help(`table:${table}`), /Unknown or unavailable public table/);
      }
    }
    db.close();
  }
});

test('advertised list scopes, limits and scalar overloads filter real rows', async t => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  for (const [id, project, branch, source, timestamp] of [
    ['a', 'project-a', 'branch-a', 'claude', '2026-01-01T00:00:00Z'],
    ['b', 'project-b', 'branch-b', 'codex', '2026-01-02T00:00:00Z'],
  ]) {
    db.prepare('INSERT INTO sessions(id,project,git_branch,source,started_at,ended_at) VALUES (?,?,?,?,?,?)').run(id, project, branch, source, timestamp, timestamp);
    db.prepare('INSERT INTO messages(uuid,session_id,timestamp,text,role,agent_id,source) VALUES (?,?,?,?,?,?,?)').run(`m-${id}`, id, timestamp, 'needle', 'user', `agent-${id}`, source);
    db.prepare('INSERT INTO subagents(agent_id,session_id) VALUES (?,?)').run(`agent-${id}`, id);
    db.prepare('INSERT INTO workflows(run_id,session_id,timestamp) VALUES (?,?,?)').run(`run-${id}`, id, timestamp);
    db.prepare('INSERT INTO summaries(id,session_id,timestamp,content) VALUES (?,?,?,?)').run(`sum-${id}`, id, timestamp, 'summary');
    db.prepare('INSERT INTO memories(id,session_id,project,path,summary,created_at) VALUES (?,?,?,?,?,?)').run(`mem-${id}`, id, project, `/tmp/${id}`, 'needle', timestamp);
    db.prepare('INSERT INTO tool_calls(id,message_uuid,session_id,name,file_path) VALUES (?,?,?,?,?)').run(`tool-${id}`, `m-${id}`, id, 'Read', '/shared');
    db.prepare('INSERT INTO tool_results(tool_use_id,message_uuid,session_id,is_error) VALUES (?,?,?,1)').run(`tool-${id}`, `m-${id}`, id);
  }
  const api = createQueryApi(db);
  for (const name of ['sessions', 'recent', 'subagents', 'workflows', 'summaries', 'memories', 'failures']) {
    await t.test(name, () => {
      const fn = api[name];
      assert.equal(fn().length, 2);
      for (const options of [
        { sessionId: 'a' }, { sessions: ['a'] }, { project: 'project-a' },
        { branch: 'branch-a' }, { source: 'claude' }, { after: '2026-01-01T12:00:00Z' },
        { before: '2026-01-01T12:00:00Z' }, { limit: 1 },
      ]) assert.equal(fn(options).length, 1, JSON.stringify(options));
      assert.equal(fn('a').length, 1);
      assert.equal(fn(1).length, 1);
    });
  }
  assert.equal(api.memories({ query: 'needle' }).length, 2);
  assert.equal(api.memories({ query: 'absent' }).length, 0);
  for (const options of [
    { limit: 1 }, { source: 'claude' }, { after: '2026-01-01T12:00:00Z' },
    { before: '2026-01-01T12:00:00Z' },
  ]) assert.equal(api.fileHistory('/shared', options).length, 1, JSON.stringify(options));
  assert.equal(api.fileHistory('/shared').length, 2);
  const overview = api.overview({ project: 'project-a', limit: 1, projectLimit: 1, memoryLimit: 0 });
  assert.equal(overview.current_project.project, 'project-a');
  assert.equal(overview.current_project.memories.length, 0);
  assert.equal(overview.projects.length, 1);
  assert.equal(api.overview('project-a').current_project.project, 'project-a');
  assert.ok(api.overview(1).current_project === null || api.overview(1).current_project.sessions.length <= 1);
  db.close();
});

test('built query CLI preserves VM error stack and gives discovery guidance', () => {
  const home = makeTempDir('obelisk-query-help-');
  const path = join(home, 'query.js');
  for (const [script, original, hint] of [
    ['return serch("x")', 'serch is not defined', "help('search')"],
    ["return serch('x')", 'serch is not defined', "help('search')"],
    ['return serch("x", { limit: 5 })', 'serch is not defined', "help('search')"],
    ['const h = serch("x"); return h;', 'serch is not defined', "help('search')"],
    ['return saerch("x")', 'saerch is not defined', "help('search')"],
    ['return hlp()', 'hlp is not defined', "help('help')"],
    ['await Promise.resolve(); return serch("x")', 'serch is not defined', "help('search')"],
    ['return sql("SELECT * FROM nonexistent")', 'no such table: nonexistent', "help('tables')"],
    ['return sql("SELECT nonexistent FROM sessions")', 'no such column: nonexistent', "help('tables')"],
    ['return messages({})', 'messages() requires exactly one of uuid, around, or sessionId', "help('messages')"],
    ["return search('x', null)", 'Cannot read properties of null', "help('search')"],
    ["return fileHistory('/x', null)", 'Cannot read properties of null', "help('fileHistory')"],
    ["return raw('x', null)", 'Cannot read properties of null', "help('raw')"],
    ...(nodeRejectsUndefined ? ['fileHistory', 'thread', 'raw', 'context', 'trace', 'workflowTree'].map(name => [`return ${name}()`, 'cannot be bound to SQLite parameter 1', `help('${name}')`]) : []),
    ...['context', 'trace'].map(name => [`return ${name}('x', null)`, 'Cannot read properties of null', `help('${name}')`]),
  ]) {
    writeFileSync(path, script);
    const result = runCli(['--query', path], { home });
    assert.equal(result.status, 1, result.stderr || result.stdout);
    const payload = JSON.parse(result.stdout);
    assert.ok(payload.error.toLowerCase().includes(original.toLowerCase()), JSON.stringify({ script, payload }));
    assert.ok(payload.error.includes(hint), JSON.stringify({ script, payload }));
    assert.ok(payload.stack.toLowerCase().includes(original.toLowerCase()));
  }
  for (const script of [
    "throw new ReferenceError('serch is not defined')",
    "await Promise.resolve(); throw new ReferenceError('serch is not defined')",
    "const e = new ReferenceError('serch is not defined'); e.stack = 'ReferenceError: serch is not defined\\n    at evalmachine.<anonymous>:1:12'; throw e; return serch('x')",
    "return Promise.reject(new ReferenceError('serch is not defined'))",
    "return (() => { throw new ReferenceError('serch is not defined') })()",
    "throw Object.assign(new ReferenceError('serch is not defined'), { stack: 'ReferenceError: serch is not defined\\n    at evalmachine.<anonymous>:1:12' }); const h = serch('x'); return h;",
  ]) {
    writeFileSync(path, script);
    const unrelated = runCli(['--query', path], { home });
    assert.equal(unrelated.status, 1);
    assert.equal(JSON.parse(unrelated.stdout).error, 'serch is not defined', script);
  }
  for (const [script, expected] of [
    ["throw new Error('ordinary-error')", 'ordinary-error'],
    ["await Promise.reject(new Error('async-error'))", 'async-error'],
    ["return sql('SELECT abs(1, 2)')", 'wrong number of arguments to function abs()'],
    ...[['context', 'includeInactive'], ['trace', 'includeInactive'], ['fileHistory', 'limit'], ['raw', 'offset'], ['thread', 'includeMeta']].map(([helper, property]) => [
      `return ${helper}(undefined, { get ${property}() { throw new TypeError('Provided value cannot be bound to SQLite parameter 1.'); } })`,
      'Provided value cannot be bound to SQLite parameter 1.',
    ]),
  ]) {
    writeFileSync(path, script);
    const unrelated = runCli(['--query', path], { home });
    assert.equal(unrelated.status, 1);
    const payload = JSON.parse(unrelated.stdout);
    assert.equal(payload.error, expected);
    assert.ok(payload.stack.includes(expected));
  }
});

test('missing identifiers retain each SQLite adapter behavior and unrelated failures', () => {
  const BetterSqlite = require('better-sqlite3');
  for (const [name, db] of [['node', new DatabaseSync(':memory:')], ['better', new BetterSqlite(':memory:')]]) {
    db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO sessions(id) VALUES ('session'); INSERT INTO messages(uuid,session_id,role,text) VALUES ('message','session','user','hello'); INSERT INTO workflows(run_id,session_id) VALUES ('run','session')");
    const api = createQueryApi(db);
    for (const [helper, empty] of [['raw', null], ['context', null], ['trace', []], ['workflowTree', null], ['thread', []], ['fileHistory', []]]) {
      if (name === 'node' && nodeRejectsUndefined) {
        assert.throws(() => api[helper](), error => {
          assert.match(error.message, /cannot be bound to SQLite parameter 1/i);
          assert.ok(error.message.includes(`help('${helper}')`));
          assert.match(error.stack, /cannot be bound to SQLite parameter 1/i);
          return true;
        });
      } else assert.deepEqual(api[helper](), empty, helper);
      assert.deepEqual(api[helper](null), empty, `${helper}(null)`);
    }
    assert.equal(api.context('message').message.uuid, 'message');
    assert.equal(api.trace('message')[0].uuid, 'message');
    assert.equal(api.workflowTree('run').run_id, 'run');
    for (const helper of ['context', 'trace']) {
      assert.throws(() => api[helper]('message', null), new RegExp(`help\\('${helper}'\\)`));
      const original = new TypeError('ordinary getter failure');
      assert.throws(() => api[helper]('message', { get includeInactive() { throw original; } }), error => error === original && error.message === 'ordinary getter failure');
    }
    db.close();
  }
});

for (const [helper, property] of [['context', 'includeInactive'], ['trace', 'includeInactive'], ['fileHistory', 'limit'], ['raw', 'offset'], ['thread', 'includeMeta']]) {
  test(`${helper} does not attribute a matching getter error to SQLite binding`, () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
    let prepares = 0;
    const api = createQueryApi({ prepare(sql) { prepares++; return db.prepare(sql); } });
    const original = new TypeError('Provided value cannot be bound to SQLite parameter 1.');
    const originalStack = original.stack;
    let reads = 0;
    const options = { get [property]() { reads++; throw original; } };
    assert.throws(() => api[helper](undefined, options), error => {
      assert.equal(error, original);
      assert.equal(error.message, 'Provided value cannot be bound to SQLite parameter 1.');
      assert.equal(error.stack, originalStack);
      return true;
    });
    assert.equal(reads, 1);
    assert.equal(prepares, 0);
    db.close();
  });
}

test('sql() errors inline public table/column metadata and positional parameter guidance without leaking private tables', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8'));
  db.exec('CREATE TABLE unrelated(secret_col TEXT)');
  const api = createQueryApi(db);

  assert.throws(() => api.sql('SELECT * FROM nonexistent'), error => {
    assert.match(error.message, /no such table: nonexistent/);
    assert.match(error.message, /available tables:.*sessions.*messages.*tool_calls/);
    assert.doesNotMatch(error.message, /unrelated|messages_fts_data/);
    return true;
  });

  assert.throws(() => api.sql('SELECT tc.tool_name FROM tool_calls tc'), error => {
    assert.match(error.message, /no such column: tc\.tool_name/);
    assert.match(error.message, /tool_calls columns:.*id.*message_uuid.*name.*input_json/);
    return true;
  });

  assert.throws(() => api.sql('SELECT tc.timestamp FROM tool_calls tc'), error => {
    assert.match(error.message, /no such column: tc\.timestamp/);
    assert.match(error.message, /tool_calls columns:.*message_uuid/);
    assert.match(error.message, /no timestamp column.*join messages/i);
    return true;
  });

  assert.throws(() => api.sql('SELECT missing_col FROM unrelated'), error => {
    assert.match(error.message, /no such column: missing_col/);
    assert.doesNotMatch(error.message, /unrelated columns|secret_col/);
    return true;
  });

  assert.throws(() => api.sql('SELECT * FROM sessions WHERE id = ?', ['sid-1']), error => {
    assert.match(error.message, /Unknown named parameter '0'/);
    assert.match(error.message, /separate arguments.*not an array or object/i);
    return true;
  });

  assert.throws(() => api.sql('SELECT * FROM sessions WHERE source = ?', { source: 'claude' }), error => {
    assert.match(error.message, /Unknown named parameter 'source'/);
    assert.match(error.message, /separate arguments.*not an array or object/i);
    return true;
  });

  assert.throws(() => api.messages({ around: 'x', limit: 10 }), error => {
    assert.match(error.message, /limit is not supported with around/);
    assert.match(error.message, /beforeCount.*afterCount/);
    return true;
  });

  assert.throws(() => api.messages({ sessionId: 's', limit: 1000 }), error => {
    assert.ok(error instanceof RangeError);
    assert.match(error.message, /0 to 500.*1000.*nextCursor/i);
    return true;
  });

  db.close();
});

test('built query and attune CLIs diagnose multi-line typos, cross-mode calls, and module syntax errors', () => {
  const home = makeTempDir('obelisk-cli-diag-');
  const scriptPath = join(home, 'script.mjs');

  // Initialize DB so --attune reaches script execution.
  writeFileSync(scriptPath, 'return "ready";');
  assert.equal(runCli(['--query', scriptPath], { home }).status, 0);

  // Multi-line helper typo in --query
  writeFileSync(scriptPath, 'const scope = { limit: 5 };\nconst hits = serch("needle", scope);\nreturn hits;\n');
  let result = runCli(['--query', scriptPath], { home });
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /serch is not defined; if you meant search\(\), see help\('search'\)/);

  // Cross-mode remember() inside --query
  writeFileSync(scriptPath, 'const res = remember({ path: "a.md", summary: "x" });\nreturn res;\n');
  result = runCli(['--query', scriptPath], { home });
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /remember is not defined.*obelisk --attune/);

  // Cross-mode search() inside --attune
  writeFileSync(scriptPath, 'const hits = search("needle");\nreturn hits;\n');
  result = runCli(['--attune', scriptPath], { home });
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /search is not defined.*--attune exposes only remember\(\) and forget\(\).*obelisk --query/);

  // Module syntax (export / import) in --query
  writeFileSync(scriptPath, 'export default function () { return sessions(1); }');
  result = runCli(['--query', scriptPath], { home });
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout).error, /Unexpected token 'export'.*no import\/export.*return <value>/i);

  // Runtime JSON.parse SyntaxError must NOT be misclassified as import/export module syntax
  writeFileSync(scriptPath, 'return JSON.parse("{\\"x\\": 1");');
  result = runCli(['--query', scriptPath], { home });
  assert.equal(result.status, 1);
  assert.doesNotMatch(JSON.parse(result.stdout).error, /no import\/export/i);

  // Trailing single-line comment without newline must still execute cleanly
  writeFileSync(scriptPath, 'return { ok: true }; // trailing comment');
  result = runCli(['--query', scriptPath], { home });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});
