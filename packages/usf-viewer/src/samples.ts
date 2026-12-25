// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Built-in traces shown when the viewer is opened without a preloaded trace:
// one per supported format, each exercising the structures a real trace has
// (reasoning, tool calls and failures, subagents, workflows, compaction,
// rolled-back drafts, attachments).

import { computeUsfTurnId, type UsfItem } from '@obelisk/core/usf-interop';

export interface SampleTrace {
  readonly filename: string;
  readonly text: string;
}

const usfTurns: { duration_ms: number; items: UsfItem[] }[] = [
  {
    duration_ms: 8420,
    items: [
      {
        type: 'user',
        id: 'msg_u1',
        at: '2026-04-17T03:12:04.000Z',
        cwd: '/Users/dev/Code/obelisk',
        content: [
          {
            type: 'text',
            text: '请检查 packages/core 里的 USF 编解码器能否在浏览器端直接打包复用，不能带入任何 node:crypto 或 node:sqlite 依赖。',
          },
          {
            type: 'image',
            media_type: 'image/png',
            blob: { sha256: '3f6c0b5e9a2d4c71b8e0f19a6d2c4b7e5a1f0c9d8e7b6a5f4e3d2c1b0a998877', bytes: 184_320 },
          },
        ],
      },
      {
        type: 'assistant',
        id: 'msg_a1',
        at: '2026-04-17T03:12:12.420Z',
        model: 'claude-opus-4-6',
        usage: { input: 4280, cached: 3100, output: 865 },
        content: [
          {
            type: 'reasoning',
            text: '先扫描 packages/core/src 下 USF 相关文件的 node:* 导入，再确认 Electron 主进程使用 better-sqlite3 时的模块边界。',
          },
          {
            type: 'tool_call',
            id: 'call_bash_1',
            name: 'Bash',
            input: { command: "rg \"from 'node:\" packages/core/src/usf*.ts packages/core/src/persist-usf.ts" },
            result: {
              at: '2026-04-17T03:12:06.100Z',
              content:
                "packages/core/src/usf-codec.ts:4:import { createHash } from 'node:crypto';\npackages/core/src/usf-codec.ts:5:import { gunzipSync, gzipSync } from 'node:zlib';",
            },
          },
          {
            type: 'tool_call',
            id: 'call_read_1',
            name: 'Read',
            file: 'packages/core/src/usf-codec.ts',
            input: { file_path: 'packages/core/src/usf-codec.ts', offset: 1, limit: 40 },
            result: {
              at: '2026-04-17T03:12:06.900Z',
              content: "import { createHash } from 'node:crypto';\nimport { gunzipSync, gzipSync } from 'node:zlib';\n\nexport function encodeUsfTurn(turn) {\n  …",
            },
          },
          {
            type: 'tool_call',
            id: 'call_agent_1',
            name: 'Task',
            input: { description: 'Audit Electron main-process bundle imports', subagent_type: 'Explore' },
            runs: [
              {
                kind: 'agent',
                id: 'sub_electron_audit',
                name: 'Electron bundle auditor',
                model: 'claude-haiku-4-5',
                status: 'completed',
                duration_ms: 3180,
                tokens: 2940,
                tool_calls: 2,
                items: [
                  {
                    type: 'assistant',
                    id: 'sub_asst_1',
                    model: 'claude-haiku-4-5',
                    usage: { input: 2400, output: 540 },
                    content: [
                      {
                        type: 'tool_call',
                        id: 'sub_call_0',
                        name: 'Bash',
                        input: { command: 'npx electron-vite build --mode production' },
                        result: {
                          error: true,
                          content: 'Error: Cannot find module \'electron-vite\'\nRequire stack:\n- /Users/dev/Code/obelisk/app/node_modules/.bin',
                        },
                      },
                      {
                        type: 'tool_call',
                        id: 'sub_call_1',
                        name: 'Read',
                        file: 'app/src/main/session-queries.ts',
                        input: { file_path: 'app/src/main/session-queries.ts', limit: 35 },
                        result: {
                          content:
                            "import type { SqliteDb } from '@obelisk/core/sqlite-types';\n// Electron main uses better-sqlite3; never import node:sqlite here.",
                        },
                      },
                      {
                        type: 'text',
                        text: '`app/src/main` 使用 `better-sqlite3`，所以 `SessionStorageMode` 与自包含全文读取应留在不依赖 `node:sqlite` 的 `persist-usf.ts` 中。',
                      },
                    ],
                  },
                ],
              },
            ],
            result: {
              at: '2026-04-17T03:12:10.900Z',
              content: 'Keep SessionStorageMode and readSelfContainedMessageText in persist-usf.ts.',
            },
          },
          {
            type: 'text',
            text: [
              '不能直接复用：`usf-codec.ts` 顶部引用了 `node:crypto` 和 `node:zlib`。',
              '',
              '我会把它拆成三个零 `node:*` 依赖的模块：',
              '',
              '| 模块 | 职责 |',
              '| --- | --- |',
              '| `usf-hash.ts` | RFC 8785 JCS 规范化与同步 SHA-256 |',
              '| `usf-model.ts` | 数据模型、`publishedUsf()` 与校验 |',
              '| `usf-interop.ts` | USF ↔ ATIF 1.8 ↔ HF STS 互转 |',
              '',
              '`SessionStorageMode` 保持在 `persist-usf.ts`，Electron 主进程的 `better-sqlite3` 边界不受影响。',
            ].join('\n'),
          },
        ],
      },
    ],
  },
  {
    duration_ms: 6980,
    items: [
      {
        type: 'user',
        id: 'msg_u2',
        at: '2026-04-17T03:13:01.000Z',
        cwd: '/Users/dev/Code/obelisk',
        content: '保持同步纯函数 API，跑一遍跨格式往返测试和并行验证工作流。',
      },
      {
        type: 'assistant',
        id: 'msg_a2_draft',
        at: '2026-04-17T03:13:02.900Z',
        state: 'inactive',
        model: 'claude-opus-4-6',
        content: '先尝试改用异步 SubtleCrypto 计算 Turn ID……',
      },
      {
        type: 'system',
        id: 'sys_interrupt_1',
        at: '2026-04-17T03:13:03.400Z',
        kind: 'event',
        content: '[Request interrupted by user]',
      },
      {
        type: 'summary',
        id: 'sum_compact_1',
        at: '2026-04-17T03:13:05.000Z',
        kind: 'compaction',
        usage: { input: 12400, output: 420 },
        content: '已完成 usf-hash.ts、usf-model.ts 与 usf-interop.ts 拆分，静态依赖图确认零 node:* 导入。用户要求保持同步 API，不改用 SubtleCrypto。',
      },
      {
        type: 'assistant',
        id: 'msg_a2',
        at: '2026-04-17T03:13:18.150Z',
        model: 'claude-opus-4-6',
        usage: { input: 6120, cached: 4800, output: 1120 },
        content: [
          {
            type: 'reasoning',
            text: '运行两阶段验证工作流：覆盖 SHA-256 分块边界、ATIF 1.8 / HF STS 往返一致性与 Electron 打包。',
          },
          {
            type: 'tool_call',
            id: 'call_wf_1',
            name: 'run_workflow',
            input: { description: 'Verify zero-node graph, SHA-256 parity, and interop round-trips' },
            runs: [
              {
                kind: 'workflow',
                id: 'wf_verify_interop',
                name: 'USF interop verification',
                status: 'completed',
                duration_ms: 5840,
                tokens: 5320,
                agents: [
                  {
                    kind: 'agent',
                    id: 'wf_ag_1',
                    name: 'Core graph verifier',
                    phase: 'Graph',
                    status: 'completed',
                    duration_ms: 2410,
                    items: [
                      {
                        type: 'assistant',
                        id: 'wf_ag1_m1',
                        model: 'claude-sonnet-4-6',
                        content: '`dist/usf-interop.js` 的传递依赖图：`visited_modules = 3, node_imports = 0`；SHA-256 与 `node:crypto` 结果一致。',
                      },
                    ],
                  },
                  {
                    kind: 'agent',
                    id: 'wf_ag_2',
                    name: 'Interop round-trip verifier',
                    phase: 'Round-trip',
                    status: 'completed',
                    duration_ms: 3430,
                    items: [
                      {
                        type: 'assistant',
                        id: 'wf_ag2_m1',
                        model: 'claude-sonnet-4-6',
                        content: 'Harbor `ATIF-v1.8` 与 Hugging Face `STS-Format` 的 79 项往返测试全部通过。',
                      },
                    ],
                  },
                ],
              },
            ],
            result: { at: '2026-04-17T03:13:16.800Z', content: '79/79 tests passed; electron-vite build clean.' },
          },
          {
            type: 'text',
            text: '79 项互操作测试与 Electron 打包检查都已通过。`@obelisk/core/usf-interop` 保持同步纯函数 API，可以在浏览器和 Node 22+ 中直接运行。',
          },
        ],
      },
    ],
  },
];

const usfEnvelope = {
  origin: {
    machine_id: 'dev-laptop',
    machine_name: 'Dev laptop',
    source_ref: 'claude-code:~/.claude/projects/-Users-dev-Code-obelisk/9f8e7d6c.jsonl',
  },
  workspace: {
    project: 'obelisk',
    repo: 'https://github.com/tommy0103/obelisk',
    branch: 'feat/usf-interop',
    cwd: '/Users/dev/Code/obelisk',
  },
  session: {
    usf: 1,
    id: '9f8e7d6c-42b1-4c9a-9f18-2e4b6c8a1095',
    harness: { name: 'claude-code', version: '1.0.42' },
    title: 'Extract a browser-safe USF interop codec',
    turns: usfTurns.map((turn) => ({ id: computeUsfTurnId(turn, 'local'), ...turn })),
  },
};

const atifTrajectory = {
  schema_version: 'ATIF-v1.8',
  session_id: 'harbor-swebench-django-16527',
  agent: { name: 'openhands-codeact', version: '0.34.0', model_name: 'claude-sonnet-4-6' },
  steps: [
    {
      step_id: 1,
      timestamp: '2026-04-15T14:20:00.000Z',
      source: 'user',
      message:
        'Fix the Django admin `show_save_as_new` permission check in `django/contrib/admin/templatetags/admin_modify.py`: it must be hidden when `has_add_permission` is False.',
    },
    {
      step_id: 2,
      timestamp: '2026-04-15T14:20:09.000Z',
      source: 'agent',
      model_name: 'claude-sonnet-4-6',
      reasoning_content: 'Inspect submit_row() in admin_modify.py and check how show_save_as_new gates on has_add_permission.',
      message: 'Ran the `admin_views` tests and reproduced the missing `has_add_permission` check.',
      tool_calls: [
        {
          tool_call_id: 'atif_call_1',
          function_name: 'bash',
          arguments: { command: 'pytest tests/admin_views/tests.py -k save_as_new' },
        },
      ],
      observation: {
        results: [
          {
            source_call_id: 'atif_call_1',
            content: '1 failed, 3 passed in 1.42s\nAssertionError: show_save_as_new was True without add permission',
            subagent_trajectory_ref: [{ trajectory_id: 'sub_test_locator' }],
          },
        ],
      },
      metrics: { prompt_tokens: 3420, cached_tokens: 2100, completion_tokens: 510 },
    },
    {
      step_id: 3,
      timestamp: '2026-04-15T14:20:25.000Z',
      source: 'agent',
      model_name: 'claude-sonnet-4-6',
      message:
        'Added `and has_add_permission` to `show_save_as_new` in `submit_row()`.\n\n```python\n"show_save_as_new": not is_popup\n    and has_change_permission\n    and has_add_permission\n    and change\n    and save_as,\n```\n\nAll 4 `admin_views` save-as-new tests pass.',
      metrics: { prompt_tokens: 3980, cached_tokens: 3200, completion_tokens: 390 },
    },
  ],
  subagent_trajectories: [
    {
      schema_version: 'ATIF-v1.8',
      session_id: 'harbor-swebench-django-16527',
      trajectory_id: 'sub_test_locator',
      agent: { name: 'test-locator', model_name: 'claude-haiku-4-5' },
      steps: [
        {
          step_id: 1,
          source: 'agent',
          message: 'Located the regression assertion at `tests/admin_views/tests.py:4128` (`test_save_as_new_requires_add_perm`).',
        },
      ],
      final_metrics: { total_steps: 1 },
    },
  ],
  final_metrics: { total_prompt_tokens: 7400, total_cached_tokens: 5300, total_completion_tokens: 900, total_steps: 3 },
  extra: {
    title: 'Fix the Django admin show_save_as_new permission guard',
    workspace: { project: 'django', repo: 'https://github.com/django/django', branch: 'main' },
  },
};

const stsLines = [
  {
    type: 'session',
    id: 'hf-sts-demo-9021',
    timestamp: '2026-04-16T09:00:00.000Z',
    cwd: '/workspace/obelisk-bench',
    harness: 'codex',
    harness_version: '0.29.0',
    title: 'Atomic multi-session trace import',
  },
  {
    type: 'message',
    id: 'sts_m1',
    parent_id: null,
    timestamp: '2026-04-16T09:00:02.000Z',
    message: { role: 'user', content: '为 trace import 实现单事务原子写入，并在无标题时自动回填会话标题。' },
  },
  {
    type: 'message',
    id: 'sts_m2_dead_branch',
    parent_id: 'sts_m1',
    timestamp: '2026-04-16T09:00:07.000Z',
    model: 'gpt-5.4',
    message: { role: 'assistant', content: [{ type: 'text', text: '准备逐条 session 分别提交事务……' }] },
  },
  {
    type: 'message',
    id: 'sts_m2_main',
    parent_id: 'sts_m1',
    timestamp: '2026-04-16T09:00:12.000Z',
    model: 'gpt-5.4',
    usage: { input_tokens: 2890, cache_read_input_tokens: 1920, output_tokens: 640 },
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '先在事务外完成全部输入校验，再用单个 runRetryableWriteTransaction 一次性原子写入。' },
        { type: 'tool_use', id: 'sts_tc_1', name: 'exec_command', input: { cmd: 'node --test tests/trace-cli.test.mjs' } },
      ],
    },
  },
  {
    type: 'message',
    id: 'sts_m3_tool',
    parent_id: 'sts_m2_main',
    timestamp: '2026-04-16T09:00:15.000Z',
    message: {
      role: 'tool',
      tool_call_id: 'sts_tc_1',
      content:
        'ok 1 - multi-session atomic import rolls back cleanly on mid-batch validation error\nok 2 - untitled ATIF trace backfills title from first user prompt',
    },
  },
  {
    type: 'message',
    id: 'sts_m4',
    parent_id: 'sts_m3_tool',
    timestamp: '2026-04-16T09:00:19.000Z',
    model: 'gpt-5.4',
    message: {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: '多会话导入已收敛进单个 `runRetryableWriteTransaction`：任一会话校验失败都会整体回滚。无标题的外部轨迹会调用 `backfillSessionTitles(db)` 用首条用户消息回填标题。',
        },
      ],
    },
  },
];

export const SAMPLE_TRACES: readonly SampleTrace[] = [
  { filename: 'obelisk.usf.json', text: JSON.stringify(usfEnvelope, null, 2) },
  { filename: 'django-16527.atif.json', text: JSON.stringify(atifTrajectory, null, 2) },
  { filename: 'obelisk-bench.sts.jsonl', text: stsLines.map((line) => JSON.stringify(line)).join('\n') },
];
