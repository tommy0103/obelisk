// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// One call per basic tool of every harness Obelisk indexes, in the form that
// harness records it, with what the viewer must make of it. `seen` says where
// the names and arguments come from: `index` is a real recorded session,
// `source` the harness's own code, `docs` its public documentation, `fixture`
// a provider fixture in this repository.
//
// Row: [tool, input, expected shape fields, output?, expected output fields?]

const PATCH = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch';
const swap = [{ sign: '-', text: 'old' }, { sign: '+', text: 'new' }];
const edited = { kind: 'edit', path: 'src/a.ts', diff: swap };
const ran = { kind: 'shell', command: 'npm test' };
const readA = { kind: 'read', path: 'src/a.ts' };
const wrote = { kind: 'write', path: 'src/a.ts', content: 'new\n' };
const grep = { kind: 'search', pattern: 'TODO', scope: 'src' };
const web = { kind: 'search', pattern: 'sqlite wal', web: true };
const page = { kind: 'fetch', url: 'https://a.dev' };
const plan = { kind: 'todo', items: [{ text: 'Map', status: 'done' }, { text: 'Build', status: 'active' }, { text: 'Ship', status: 'pending' }] };
const asked = { kind: 'ask', questions: [{ text: 'Which?', options: [{ label: 'A', detail: 'First' }, { label: 'B' }] }] };
const delegated = { kind: 'task', prompt: 'Audit the parser' };
const options = [{ label: 'A', description: 'First' }, { label: 'B' }];
const STAMP = 'Created At: 2026-12-02T09:09:49-08:00\nCompleted At: 2026-12-02T09:09:51-08:00\n';
const blocks = (...texts) => JSON.stringify(texts.map((text) => ({ type: 'input_text', text })));

export const HARNESS_CALLS = {
  alma: {
    seen: 'index',
    calls: [
      ['Bash', { command: 'npm test' }, ran],
      ['Read', { file_path: 'src/a.ts' }, readA],
      ['Edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['Write', { file_path: 'src/a.ts', content: 'new\n' }, wrote],
      ['WebFetch', { url: 'https://a.dev' }, page],
      ['WebSearch', { query: 'sqlite wal' }, web],
      ['AskUserQuestion', { questions: [{ question: 'Which?', options }] }, asked],
    ],
  },
  claude: {
    seen: 'index',
    calls: [
      ['Bash', { command: 'npm test', description: 'Run tests' }, { ...ran, about: 'Run tests' }],
      ['Read', { file_path: 'src/a.ts', offset: 3, limit: 2 }, { ...readA, range: 'lines 3–4' }, '3\ta\n4\tb'],
      ['Edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new', replace_all: true }, { ...edited, rest: { replace_all: true } }],
      ['Write', { file_path: 'src/a.ts', content: 'new\n' }, wrote],
      ['Grep', { pattern: 'TODO', path: 'src', output_mode: 'content' }, grep, 'src/a.ts:3:// TODO'],
      ['Glob', { pattern: '**/*.ts' }, { kind: 'search', pattern: '**/*.ts' }],
      ['WebFetch', { url: 'https://a.dev', prompt: 'Summarize' }, { ...page, prompt: 'Summarize' }],
      ['WebSearch', { query: 'sqlite wal' }, web],
      ['TodoWrite', { todos: [{ content: 'Map', status: 'completed' }, { content: 'Build', status: 'in_progress' }, { content: 'Ship', status: 'pending' }] }, plan],
      ['AskUserQuestion', { questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options }] }, asked],
      ['Agent', { description: 'Audit', prompt: 'Audit the parser' }, { ...delegated, about: 'Audit' }],
      ['Skill', { skill: 'obelisk', args: 'recap' }, { kind: 'note', about: 'obelisk', text: 'recap' }],
    ],
  },
  codex: {
    seen: 'index',
    calls: [
      ['exec', 'text((await tools.exec_command({cmd:`npm test`,workdir:"/a",max_output_tokens:900})).output)\n',
        { ...ran, cwd: '/a', name: 'exec_command' },
        blocks('Script completed\nWall time 0.4 seconds\nOutput:\n', 'ok 1'), { text: 'ok 1' }],
      ['exec', `text(await tools.apply_patch(${JSON.stringify(PATCH)}))`, { ...edited, name: 'apply_patch' }],
      ['exec', 'const r = await tools.exec_command({cmd:"ls"}); text(r.output.split("\\n").length)',
        { kind: 'code', code: 'const r = await tools.exec_command({cmd:"ls"}); text(r.output.split("\\n").length)', lead: 'ls' },
        'Script running with cell ID g3:39\nWall time 1.0 seconds\nOutput:\n', { text: '', running: true }],
      ['exec_command', { cmd: 'npm test', yield_time_ms: 1000 }, ran,
        'Chunk ID: 4c579d\nWall time: 0.0000 seconds\nProcess exited with code 2\nOriginal token count: 9\nOutput:\nnot ok', { text: 'not ok', exitCode: 2 }],
      ['shell', { command: ['bash', '-lc', 'npm test'] }, ran, 'Exit code: 0\nWall time: 1 seconds\nOutput:\nok', { text: 'ok', exitCode: 0 }],
      ['apply_patch', PATCH, edited],
      ['update_plan', { plan: [{ step: 'Map', status: 'completed' }, { step: 'Build', status: 'in_progress' }, { step: 'Ship', status: 'pending' }] }, plan],
      ['view_image', { path: 'a.png' }, { kind: 'read', path: 'a.png' }, '[{"type":"input_image","image_url":"data:image/png;base64,AAAA"}]', { text: '[image]' }],
      ['write_stdin', { session_id: 7, chars: 'y\n' }, { kind: 'note', about: '7', text: 'y\n' }],
      ['request_user_input_async', { questions: [{ title: 'Which?', options: ['A', 'B'] }] }, { kind: 'ask', questions: [{ text: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }],
      ['js', { code: 'nodeRepl.write(1)', title: 'Probe' }, { kind: 'code', code: 'nodeRepl.write(1)', about: 'Probe' }, blocks('Wall time: 0.05 seconds\nOutput:', '1'), { text: '1' }],
    ],
  },
  'codexhost-antigravity': {
    seen: 'fixture',
    calls: [
      ['commandExecution', { command: 'npm test', cwd: '/a' }, { ...ran, cwd: '/a' }],
      ['workspace.read_file', { path: 'src/a.ts' }, readA],
    ],
  },
  antigravity: {
    seen: 'index',
    calls: [
      ['run_command', { CommandLine: 'npm test', WaitMsBeforeAsync: 500, toolSummary: 'Run tests' }, { ...ran, about: 'Run tests' },
        `${STAMP}${STAMP}Command exited with code 1.\n\nCommand output:\nnot ok\r\n`, { text: 'not ok\n', exitCode: 1 }],
      ['read_file', { Path: 'src/a.ts' }, readA, `${STAMP}Showing lines 1-2 of 9\n1: a\n2: `, { text: '1: a\n2: ', range: 'lines 1–2 of 9' }],
      ['edit_file', { Path: 'src/a.ts', Target: 'old', Replacement: 'new' }, edited, `${STAMP}Made 1 replacement.`, { text: 'Made 1 replacement.' }],
      ['edit_file', { Path: 'src/a.ts', Edits: [{ Target: 'old', Replacement: 'new' }] }, edited],
      ['write_file', { Path: 'src/a.ts', Content: 'new\n', Overwrite: true }, { ...wrote, rest: { Overwrite: true } }],
      ['grep_search', { Path: 'src', Query: 'TODO' }, grep],
      ['search_web', { query: 'sqlite wal' }, web],
      ['webview_browser', { intention: 'Reload', observation: 'It was stale.', script: 'await page.reload()' }, { kind: 'code', code: 'await page.reload()', about: 'Reload', why: 'It was stale.' }],
      ['update_steps', { steps: [{ title: 'Map', status: 'done' }, { title: 'Build', status: 'in_progress' }, { title: 'Ship', status: 'pending' }] }, plan],
      ['invoke_subagent', { Role: 'Auditor', Prompt: 'Audit the parser' }, { ...delegated, about: 'Auditor' }],
      ['call_mcp_tool', { ServerName: 'docs', ToolName: 'find', Arguments: { query: 'wal' } }, { kind: 'search', pattern: 'wal', name: 'find', server: 'docs' }],
    ],
  },
  copilot: {
    seen: 'source',
    calls: [
      ['run_in_terminal', { command: 'npm test', explanation: 'Run tests' }, { ...ran, about: 'Run tests' }],
      ['copilot_readFile', { filePath: 'src/a.ts', startLine: 3, endLine: 4 }, { ...readA, range: 'lines 3–4' }],
      ['replace_string_in_file', { filePath: 'src/a.ts', oldString: 'old', newString: 'new' }, edited],
      ['multi_replace_string_in_file', { replacements: [{ filePath: 'src/a.ts', oldString: 'old', newString: 'new' }] }, edited],
      ['apply_patch', { input: PATCH, explanation: 'Rename' }, { ...edited, rest: { explanation: 'Rename' } }],
      ['create_file', { filePath: 'src/a.ts', content: 'new\n' }, wrote],
      ['insert_edit_into_file', { filePath: 'src/a.ts', code: '// ...existing code...' }, { kind: 'write', path: 'src/a.ts', content: '// ...existing code...', mode: 'part' }],
      ['grep_search', { query: 'TODO', includePattern: 'src' }, grep],
      ['list_dir', { path: 'src' }, { kind: 'list', path: 'src' }],
      ['fetch_webpage', { urls: ['https://a.dev'], query: 'wal' }, { ...page, prompt: 'wal' }],
    ],
  },
  deepseek: {
    seen: 'source',
    calls: [
      ['bash', { command: 'npm test', workdir: '/a' }, { ...ran, cwd: '/a' }],
      ['read', { file_path: 'src/a.ts' }, readA, '<path>src/a.ts</path>\n<type>file</type>\n<content>\n1: a\n2: b\n\n(End of file - total 2 lines)\n</content>', { text: '1: a\n2: b\n\n(End of file - total 2 lines)' }],
      ['edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['apply_patch', { input: PATCH }, edited],
      ['grep', { pattern: 'TODO', path: 'src' }, grep, 'Found 1 match\n\nsrc/a.ts\nLine 3: // TODO'],
      ['web_fetch', { url: 'https://a.dev' }, page],
      ['ask_user_question', { questions: [{ id: 'q', question: 'Which?', options }] }, asked],
    ],
  },
  devin: {
    seen: 'docs',
    calls: [
      ['exec', { command: 'npm test' }, ran],
      ['read', { file_path: 'src/a.ts' }, readA],
      ['edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['run_subagent', { title: 'Audit', task: 'Audit the parser' }, { ...delegated, about: 'Audit' }],
    ],
  },
  hermes: {
    seen: 'source',
    calls: [
      ['terminal', { command: 'npm test' }, ran, '{"output":"not ok","exit_code":1,"error":null}', { text: 'not ok', exitCode: 1 }],
      ['read_file', { path: 'src/a.ts' }, readA, '{"content":"1|a\\n2|b","total_lines":2}', { text: '1|a\n2|b' }],
      ['write_file', { path: 'src/a.ts', content: 'new\n' }, wrote],
      ['patch', { path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['patch', { patch: PATCH }, edited],
      ['search_files', { pattern: 'TODO', path: 'src', limit: 5 }, grep, '{"matches":[{"path":"src/a.ts","line":3,"content":"// TODO"}]}', { text: 'src/a.ts:3:// TODO' }],
      ['execute_code', { code: 'print(1)' }, { kind: 'code', code: 'print(1)' }],
      ['web_extract', { urls: ['https://a.dev'] }, page],
      ['delegate_task', { tasks: [{ goal: 'Audit the parser' }] }, delegated],
    ],
  },
  kimi: {
    seen: 'source',
    calls: [
      ['Bash', { command: 'npm test', cwd: '/a' }, { ...ran, cwd: '/a' }],
      ['Read', { path: 'src/a.ts', line_offset: 3, n_lines: 2 }, { ...readA, range: 'lines 3–4' }, '3\ta\n4\tb'],
      ['Edit', { path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['Write', { path: 'src/a.ts', content: 'new\n', mode: 'append' }, { ...wrote, mode: 'append' }],
      ['Grep', { pattern: 'TODO', path: 'src' }, grep],
      ['FetchURL', { url: 'https://a.dev' }, page],
      ['TodoList', { todos: [{ title: 'Map', status: 'done' }, { title: 'Build', status: 'in_progress' }, { title: 'Ship', status: 'pending' }] }, plan],
    ],
  },
  kiro: {
    seen: 'docs',
    calls: [
      ['execute_bash', { command: 'npm test', summary: 'Run tests' }, { ...ran, about: 'Run tests' }, '{"exit_status":"1","stdout":"","stderr":"not ok"}', { text: 'not ok', exitCode: 1 }],
      ['fs_read', { operations: [{ mode: 'Line', path: 'src/a.ts', start_line: 3, end_line: 4 }] }, { ...readA, range: 'lines 3–4' }],
      ['fs_read', { operations: [{ mode: 'Search', path: 'src', pattern: 'TODO' }] }, grep],
      ['fs_write', { command: 'str_replace', path: 'src/a.ts', old_str: 'old', new_str: 'new' }, edited],
      ['fs_write', { command: 'create', path: 'src/a.ts', file_text: 'new\n' }, wrote],
      ['fsWrite', { command: 'insert', path: 'src/a.ts', insert_line: 4, new_str: 'new' }, { kind: 'edit', path: 'src/a.ts', diff: [{ sign: '@', text: '@@ after line 4' }, { sign: '+', text: 'new' }] }],
      ['web_fetch', { url: 'https://a.dev', mode: 'full' }, { ...page, rest: { mode: 'full' } }],
    ],
  },
  minimax: {
    seen: 'source',
    calls: [
      ['bash', { command: 'npm test', timeout_ms: 1000 }, ran],
      ['read', { path: 'src/a.ts', offset: 3, limit: 2 }, { ...readA, range: 'lines 3–4' }],
      ['edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['edit', { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] }, edited],
      ['write', { path: 'src/a.ts', content: 'new\n' }, wrote],
      ['todowrite', { todos: [{ content: 'Map', status: 'completed', priority: 'high' }, { content: 'Build', status: 'in_progress', priority: 'high' }, { content: 'Ship', status: 'pending', priority: 'low' }] }, plan],
      ['task', { description: 'Audit', prompt: 'Audit the parser' }, { ...delegated, about: 'Audit' }],
    ],
  },
  omp: {
    seen: 'source',
    calls: [
      ['bash', { command: 'npm test' }, ran],
      ['read', { path: 'src/a.ts:3-4' }, { ...readA, range: 'lines 3–4' }],
      ['edit', { input: '[src/a.ts#1A2B]\nPUT 3.=3:\n+new' }, { kind: 'edit', path: 'src/a.ts', uncounted: true, diff: [{ sign: '@', text: '@@ PUT 3.=3:' }, { sign: '+', text: 'new' }] }],
      ['edit', { input: PATCH }, edited],
      ['glob', { path: 'src/**/*.ts' }, { kind: 'search', pattern: 'src/**/*.ts' }],
      ['ast_edit', { ops: [{ pat: 'old', out: 'new' }], paths: ['src'] }, { kind: 'edit', diff: swap, rest: { paths: ['src'] } }],
      ['todo', { op: 'init', list: [{ phase: 'One', items: ['Map'] }] }, { kind: 'todo', items: [{ text: 'One', status: 'heading' }, { text: 'Map', status: 'pending' }], about: 'init' }],
    ],
  },
  opencode: {
    seen: 'source',
    calls: [
      ['bash', { command: 'npm test', workdir: '/a', description: 'Run tests' }, { ...ran, cwd: '/a', about: 'Run tests' }],
      ['read', { filePath: 'src/a.ts' }, readA, '<path>src/a.ts</path>\n<type>file</type>\n<content>\n1: a\n2: b\n</content>', { text: '1: a\n2: b' }],
      ['edit', { filePath: 'src/a.ts', oldString: 'old', newString: 'new' }, edited],
      ['apply_patch', { patchText: PATCH }, edited],
      ['patch', { patchText: PATCH }, edited],
      ['grep', { pattern: 'TODO', path: 'src' }, grep, 'Found 1 matches\nsrc/a.ts:\n  Line 3: // TODO'],
      ['todowrite', { todos: [{ content: 'Map', status: 'completed' }, { content: 'Build', status: 'in_progress' }, { content: 'Ship', status: 'pending' }] }, plan],
      ['subagent', { agent: 'general', description: 'Audit', prompt: 'Audit the parser' }, { ...delegated, about: 'Audit', rest: { agent: 'general' } }],
    ],
  },
  pi: {
    seen: 'index',
    calls: [
      ['bash', { command: 'npm test', timeout: 90 }, ran],
      ['read', { path: 'src/a.ts', offset: 3, limit: 2 }, { ...readA, range: 'lines 3–4' }],
      ['edit', { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] }, edited],
      ['write', { path: 'src/a.ts', content: 'new\n' }, wrote],
      ['grep', { pattern: 'TODO', path: 'src', ignoreCase: true }, { ...grep, scope: 'src, ignoring case' }, 'src/a.ts-2- x\nsrc/a.ts:3: // TODO'],
      ['ls', {}, { kind: 'list', path: '.' }],
    ],
  },
  zcode: {
    seen: 'source',
    calls: [
      ['Bash', { command: 'npm test' }, ran],
      ['Read', { file_path: 'src/a.ts' }, readA],
      ['Edit', { file_path: 'src/a.ts', old_string: 'old', new_string: 'new' }, edited],
      ['ApplyPatch', { patch_text: PATCH }, edited],
      ['Grep', { pattern: 'TODO', path: 'src', '-i': true }, { ...grep, scope: 'src, ignoring case' }],
    ],
  },
};
