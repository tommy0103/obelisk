# USF（Universal Session Format）规格说明

**版本：** 1（`USF_VERSION = 1`）

**状态：** 定稿。核心类型、装配、发布转换与校验位于 `packages/core/src/usf.ts`（`@obelisk/core/usf`），RFC 8785 JCS 规范化、确定性回合哈希与压缩编解码位于 `packages/core/src/usf-codec.ts`（`@obelisk/core/usf-codec`），SQLite 无损回合入库与 `10,000` 字热表投影位于 `packages/core/src/persist-usf.ts`（`@obelisk/core/persist-usf`）；架构决策见 `docs/adr/0019-usf-canonical-waist-and-lossless-turn-persistence.md`。

**日期：** 2026-12-21

## 1. 概述与设计第一性原理

USF（Universal Session Format，通用会话中间表示）是 Obelisk 面向 17+ 种 Agent Harness 的公开、版本化、无损且正交的规范会话表示（Canonical Session IR）：

- **多机自部署同步与增量传输：** 客户端按回合内容哈希（`UsfTurn.id`）计算差量，仅传输新增或变更回合，已知历史回合以 `{ "ref": "<turn_id>" }` 零拷贝引用，无需在多台机器间重复镜像原始 `.jsonl` / `.sqlite` 文件。
- **同库无损存储与热表双层检索：** `persistUsf` 在单一 `obelisk.sqlite` 内维护有序快照头 `usf_sessions` 与不可变内容寻址压缩回合表 `usf_turns`，同时按 `TEXT_LIMIT = 10,000` 向公开检索热表（`messages`、`messages_fts`、`tool_calls`、`tool_results`、`subagents`、`workflows`、`workflow_agents`、`summaries`）投影，支撑脱离源磁盘文件的 `query.raw()` 无损分页展开。
- **可视化与跨生态轨迹互操作：** 直接对齐一次模型生成调用（Model Generation Call）与子执行树，可零歧义驱动 Headless 对话树可视化及导出至 ATIF 1.8 与 Hugging Face Session Trace Simple Format（`STS-Format`）。

USF v1 严格遵循**四层正交分层**，杜绝将传输溯源耦合进纯会话本体，杜绝双判别键与“仅某分支有效”的松散可选字段袋：

1. **第一层 `UsfEnvelope`（传输、宿主机溯源、工作区与差量信封）：** 承载机器标识、原始文件路径、项目与工作目录基线，以及支持 `{ ref }` 差量引用的回合序列。
2. **第二层 `UsfSession`（跨机可移植纯会话本体，仅 6 个字段）：** 只描述与宿主机位置无关的对话身份、产生它的 Harness、标题、启动方与完整回合列表。
3. **第三层 `UsfTurn`（JCS 内容寻址回合，仅 3 个字段）：** 以人类一次主动提交为边界，携带 RFC 8785 JCS SHA-256 回合摘要 `id`、可选回合耗时 `duration_ms` 与有序条目 `items`。
4. **第四层 `UsfItem` 与 `UsfRun`（单一判别键的正交条目与子执行树）：** 将“一次模型生成调用 `assistant`”升为一等公民（单次记录 `model` 与 `usage`，内部有序承载 `text`、`reasoning`、`tool_call` 部分），正交分离因果消息（`user | assistant | system`）与非因果结构条目（`summary | run | tool_result`），并以 `UsfRun`（`agent | workflow`）统一表达单子 Agent 与多 Agent Workflow 编排树。

## 2. 四层结构与完整示例

```json
{
  "origin": {
    "machine_id": "studio-m2",
    "machine_name": "Mac Studio",
    "source_ref": "/Users/dev/.claude/projects/quiet-zero/s1.jsonl"
  },
  "workspace": {
    "project": "quiet-zero",
    "repo": "github.com/tommy0103/obelisk",
    "cwd": "/Users/dev/Code/quiet-zero",
    "branch": "main"
  },
  "session": {
    "usf": 1,
    "id": "s1",
    "harness": { "name": "claude", "version": "2.1.0" },
    "title": "把登录改成 OAuth",
    "turns": [
      {
        "id": "lt1_4b2e9f...",
        "duration_ms": 4820,
        "items": [
          {
            "type": "user",
            "id": "u1",
            "at": "2026-03-01T10:00:00.000Z",
            "content": "把登录改成 OAuth"
          },
          {
            "type": "assistant",
            "id": "a1",
            "at": "2026-03-01T10:00:04.000Z",
            "model": "claude-opus-4-6",
            "usage": { "input": 1850, "cached": 1200, "output": 320 },
            "content": [
              { "type": "reasoning", "text": "先检查现有认证入口与会话中间件。" },
              { "type": "text", "text": "我先读取认证模块代码。" },
              {
                "type": "tool_call",
                "id": "tc1",
                "name": "Read",
                "input": { "file_path": "src/auth.ts" },
                "file": "src/auth.ts",
                "result": {
                  "at": "2026-03-01T10:00:04.500Z",
                  "content": "export function login() { ... }"
                }
              }
            ]
          }
        ]
      }
    ]
  }
}
```

### 2.1 第一层：`UsfEnvelope`（信封层）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `origin` | `{ machine_id: string; machine_name?: string; source_ref?: string }`（可选） | 产生该会话的宿主机标识、可读机器名与源转录定位符（文件路径或虚拟存储 URI） |
| `workspace` | `{ project?: string; repo?: string; cwd?: string; branch?: string }`（可选） | 会话的工作区环境：项目 slug、归一化远端仓库名、初始工作目录基线 `cwd` 与 Git 分支 `branch` |
| `session` | `Omit<UsfSession, 'turns'> & { turns: readonly (UsfTurn \| { ref: string })[] }` | 会话头信息与有序回合序列；增量同步或续写时未变更回合可直接写 `{ "ref": "lt1_..." }` |

单独保存纯 `UsfSession` 文件时使用 `.usf.json` 后缀；包含外层 `origin` / `workspace` 的信封由传输协议或 `persistUsf(db, envelope)` 直接消费。

### 2.2 第二层：`UsfSession`（纯会话本体，6 字段）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `usf` | `1` | 格式主版本号（整数常量 `1`） |
| `id` | `string` | 非空会话 ID（保留各 Provider 规范化原生 ID） |
| `harness` | `{ name: string; version?: string }` | 产生该会话的 Harness 名称（对应 `sessions.source`）与可选版本号 |
| `title` | `string`（可选） | 非空会话标题；未知时省略，绝不写 `null` |
| `started_by` | `'agent'`（可选） | 仅当该独立会话由子 Agent 启动时写出；此类会话内不允许出现 `type: 'user'` 条目，上级委派任务以 `type: 'system', kind: 'task'` 表达 |
| `turns` | `UsfTurn[]` | 按交互顺序排列的完整回合数组 |

### 2.3 第三层：`UsfTurn`（内容寻址回合，3 字段）

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 必填回合摘要：本地形态为 `lt1_<64位小写hex>`，发布形态为 `pt1_<64位小写hex>` |
| `duration_ms` | `number`（可选） | 非负安全整数，记录该回合端到端墙钟耗时（毫秒） |
| `items` | `UsfItem[]` | 该回合内的有序条目列表 |

**回合切分不变量：** 每条当前可见的人类主动提交（`type === 'user'` 且无 `state`）开启一个新回合；首个可见 `user` 条目之前的任何系统预热、分支非活跃条目或摘要并入第一个回合（`turns[0]`）。因此，`turns[1..N-1]` 的首条条目必为当前可见的 `user` 条目，且每个回合最多包含一条当前可见的 `user` 条目。

### 2.4 第四层：`UsfItem` 与 `UsfRun`

所有 `UsfItem` 均以单一 `type` 字段判别，且在同一会话树内拥有唯一非空 `id` 与可选 RFC 3339 时间戳 `at`：

#### A. 三类因果消息（继承 `UsfMessageBase`）

因果消息共同拥有以下基础字段：
- `id: string`：消息唯一标识。
- `at?: string`：合法 RFC 3339 时间戳（推荐 `YYYY-MM-DDTHH:mm:ss.sssZ`）；原始值缺失或无法解析时直接省略。
- `parent?: string | null`：**全格式唯一允许 `null` 的字段**，采用稀疏因果编码：
  - **省略 `parent`**：首条因果消息无父节点，或当前因果消息紧接在同一执行流（主线或同一子 Agent）上一条因果消息之后（覆盖 99% 线性对话）。
  - **`parent: "<item_id>"`**：显式分叉、回退重答或跨节点跳转（如 Pi 树状分支）。
  - **`parent: null`**：在同一会话流中途显式开启无前驱的新根节点。
- `state?: 'inactive' | 'hidden'`：仅 `local` 形态允许，含义与 ADR-0007 `visibility` 一致；当前可见（`visible`）一律省略，`publishedUsf()` 剥离所有带 `state` 的非可见条目并重算稀疏 `parent`。
- `cwd?: string`：仅 `local` 形态允许，且仅在当前消息的工作目录偏离初始 `workspace.cwd`（或前一条因果消息已生效的 `cwd`）时稀疏写出；不切目录的会话在 `UsfSession` 内完全不含宿主机路径，`publishedUsf()` 一律剥离。

| `type` | 专有字段 | 说明 |
| --- | --- | --- |
| `'user'` | `content: UsfContent` | 人类主动提交的一条完整输入（同一时间戳连续多段内容块合并为同一 `user` 条目）。子 Agent 执行流内与 `started_by: 'agent'` 会话内禁止出现 `'user'` |
| `'assistant'` | `content: string \| readonly UsfAssistantPart[]`、`model?: string`、`usage?: UsfUsage`、`skill?: string` | **一次模型生成调用**。纯文本响应且无推理/工具调用时 `content` 直接写 `string`（允许空串 `""` 表示模型被调用但未产出可见正文）；含推理块或工具调用时写非空有序 `UsfAssistantPart[]` |
| `'system'` | `kind: UsfSystemKind`、`content: UsfContent`、`meta?: true`、`skill?: string`、`model?: string`、`usage?: UsfUsage` | Harness 或运行时写入上下文的消息。`UsfSystemKind` 严格收敛为 5 类正交职能（见 2.5 节） |

`UsfAssistantPart` 由单一 `type` 判别：
- `{ type: 'text', text: string }`：模型正文片段。
- `{ type: 'reasoning', text: string }`：模型思维链 / 推理块。
- `{ type: 'tool_call', id: string, name: string, input: unknown, raw?: true, file?: string, skill?: true, result?: { at?: string, content: UsfContent, error?: true }, runs?: UsfRun[] }`：
  - **工具入参单射保真：** 当原始 `input_json` 是合法 JSON 时，`input` 存放解析后的 JSON 值（允许有限浮点数）并省略 `raw`；当流式生成中断留下半截未闭合 JSON 文本时，写 `input: "<原始未闭合文本>", raw: true`，杜绝解析崩溃与往返二次转义。
  - **配对结果与子执行内联：** 配对工具结果内联在 `result`（成功时省略 `error`，失败时写 `error: true`）；`result.at` 记录结果事件出现的时间，源数据没有结果时间时省略，不用调用消息的时间代替；该次工具调用派生的 1..N 个并行子 Agent 或 Workflow 按顺序挂入 `runs`。

#### B. 三类非因果结构条目

非因果条目不参与 `parent` 因果链：

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `'summary'` | `id`, `at?`, `state?`, `kind: string`, `usage?: UsfUsage`, `content: UsfContent` | 独立摘要检查点（如 `compaction`、`branch_summary`、`away_summary`），保留生成摘要时的可选模型用量 `usage` |
| `'run'` | `id`, `at?`, `state?`, `run: UsfRun` | 源数据未指明父 `tool_call` 的独立子执行（按子执行首个有效时间定位，不打乱既有消息相对顺序） |
| `'tool_result'` | `id`, `at?`, `state?`, `error?: true`, `file?: string`, `content: UsfContent` | 仅当记录中完全不存在对应 `tool_call` 时产出的孤儿工具结果（`id` 为 `tool_use_id`） |

#### C. 子执行树 `UsfRun`（`agent | workflow`）

- **`UsfAgentRun`（`kind: 'agent'`）：** `{ kind: 'agent', id, name?, label?, description?, phase?, model?, status?, duration_ms?, tokens?, tool_calls?, items: UsfItem[] }`。`items` 与主会话同构（可继续递归嵌套工具调用与孙代 `runs`），但不含 `'user'` 条目。
- **`UsfWorkflowRun`（`kind: 'workflow'`）：** `{ kind: 'workflow', id, at?, name?, task_id?, script?, result?, status?, duration_ms?, tokens?, agents: UsfAgentRun[] }`。完整承载工作流脚本、结构化返回值 `result`、状态、耗时、总 token 以及下属各阶段 `UsfAgentRun` 的轨迹。

### 2.5 五类正交 `UsfSystemKind` 与多模态/用量类型

`USF_SYSTEM_KINDS` 将各 Provider 原始的 12 种细粒度 `MessageRecord.harness_kind` 确定性收敛为 **5 个正交系统职能**：

| `UsfSystemKind` | 语义职能 | 覆盖的 Provider `harness_kind` |
| --- | --- | --- |
| `'task'` | 上级 Agent 或调度器下发给子 Agent / Agent 会话的任务指令 | `'task'`，以及子 Agent 流或 `started_by: 'agent'` 会话内的无标记输入消息 |
| `'context'` | Harness 注入上下文的背景材料、系统提醒、Skill 说明、附件与回顾文本 | `'reminder'`、`'skill'`（同步填充 `item.skill` 以无损标识 `skill_instructions`）、`'attachment'`、`'compaction'`、`'recap'` |
| `'command'` | 本地斜杠命令及其标准输出/标准错误外壳 | `'command'` |
| `'event'` | 运行时状态通知、用户打断标记、模型切换等生命周期事件 | `'notification'`、`'interruption'`、`'result'`、`'other'` |
| `'error'` | 模型调用或传输失败时由 Harness 记录的错误消息 | `'error'` |

多模态内容 `UsfContent` 为 `string` 或分段数组 `readonly UsfContentPart[]`：
- `{ type: 'text', text: string }`
- `{ type: 'image' | 'file', media_type: string, blob: { sha256: string, bytes: number } }`

用量 `UsfUsage` 为 `{ input?: number; cached?: number; output?: number }`（均为非负安全整数；`input` 为含缓存在内的总输入 token，`cached` 为其中命中缓存的子集）。同一模型调用拆分出的多条流式记录或附属 `:think` 记录在归并进单个 `UsfAssistantItem` 时，各计费字段取非空最大值（`max`），彻底消除重复累计。

## 3. RFC 8785 JCS 确定性哈希与两种形态（`local` / `published`）

### 3.1 JCS 规范化与 `Turn.id`（`@obelisk/core/usf-codec`）

- **规范化规则：** `canonicalizeUsfJson(value)` 严格实现 RFC 8785（JSON Canonicalization Scheme）：对象键按 UTF-16 码元字典序递归排序，剔除值为 `undefined` 的属性，无多余空白，数值采用 ECMAScript 规范化十进制表示（`-0` 归一为 `0`，拒绝 `NaN` / `Infinity`），字符串拒绝孤立代理项（Lone Surrogates）。
- **回合哈希输入：** `computeUsfTurnId(turn, profile)` 对不含 `id` 自身的回合有效载荷对象 `{ items: turn.items, ...(turn.duration_ms !== undefined ? { duration_ms: turn.duration_ms } : {}) }` 执行 JCS 序列化并计算 SHA-256：
  - `profile === 'local'` → `lt1_<sha256_hex>`
  - `profile === 'published'` → `pt1_<sha256_hex>`
- **严格校验：** `validateUsf(session, { profile, verifyTurnIds: true })` 校验未知字段、孤立代理项、时间戳格式、结构计数器的 `Number.isSafeInteger` 约束（同时允许 `tool_call.input` 与 `workflow.result` 内的任意有限 JSON 浮点数）、会话内 ID 唯一性、回合边界不变量以及 `Turn.id` 与 JCS SHA-256 的字节级一致性。

### 3.2 `local` 与 `published` 形态对比

| 维度 | 本地形态（`local`） | 发布形态（`published`） |
| --- | --- | --- |
| 适用场景 | Obelisk 本地/自部署服务端无损同步、`persistUsf` 入库、`query.raw()` | 对外分享、脱敏归档、公开评测集导出 |
| 非当前可见条目 | 保留 `state: 'inactive' \| 'hidden'` 分支与隐藏证据 | `publishedUsf()` 自动剔除所有带 `state` 的条目与空回合 |
| 本机路径与因果链 | 允许稀疏 `item.cwd` 与完整分支 `parent` | 剥离全部 `item.cwd`，并将剔除非可见节点后的线性 `parent` 自动折叠回省略态 |
| 回合 ID 前缀 | `lt1_<sha256>` | 重算为 `pt1_<sha256>` |

## 4. 无损采集与同库双层持久化（`withTextLimit` + `persistUsf`）

1. **并发安全无损采集：** 调用方使用 `@obelisk/core/parsing` 的 `withTextLimit(Infinity, () => [...provider.parse(unit, null)])`（基于 `AsyncLocalStorage` 隔离作用域，不污染并发运行的默认 `10,000` 字截断任务），再传入 `assembleUsf(records)` 获得无损 `AssembledUsfSession`。
2. **Floway 式双表无损存储与 `10,000` 字热表双写（`@obelisk/core/persist-usf`）：**
   - `usf_sessions (session_id PRIMARY KEY, turns_stored, turn_ids_json, tail_msg_uuid, tail_cwd)`：记录当前会话的有序 `turn_id` 快照列表及末尾因果游标。99.9% 的常规尾部追加只需匹配 `turn_ids_json` 前缀，零旧回合解压即可续写新回合。
   - `usf_turns (session_id, turn_id, codec, min_at, max_at, payload, PRIMARY KEY (session_id, turn_id))`：按内容寻址存储压缩后的完整 `UsfTurn`（默认全运行时兼容的原生 `deflate`，并在支持 `node:zlib` 原生 Zstandard 的运行时支持 `zstd`）。中途回退或压缩（`replace`）时无需平移重写存活回合 BLOB，仅解压被淘汰的 `turn_id` 提取孤儿键并配合 `WHERE session_id = ?` 精确清理 7 张子表及 FTS5 索引。
   - 公开热表按 `TEXT_LIMIT = 10,000` 投影，跨机同 ID 异根会话通过 `preserve-with-collision-scope`（`<machine_id>:<session_id>` 与代数可逆子键前缀 `<storedSessionId>:<rawKey>`）自动隔离。
   - `query.raw(id, { offset, limit, includeInactive })` 对 `usf_sessions.turns_stored = 1` 的会话支持 `messages.uuid`（含 `:think` 推理附属行）、`tool_use_id`（`tool_calls.id` / `tool_results.tool_use_id`）与 `summaries.id`，利用 `(min_at, max_at)` 收窄至单回合按需解压切片，彻底脱离源磁盘文件。

## 5. 外部 Agent 轨迹格式互操作映射

### 5.1 导出至 ATIF 1.8（Agent Trajectory Interchange Format）

USF v1 将 `UsfAssistantItem` 建模为“一次模型生成调用”后，与 ATIF 1.8 的 `step` 概念形成天然 **1:1 映射**（无需再把同一次调用拆成多条散装 step）：

| USF v1 | ATIF 1.8 |
| --- | --- |
| `UsfSession`（经 `publishedUsf` 归一） | 根对象：`schema_version: "ATIF-v1.8"`、`session_id: session.id`、`agent: { name: harness.name, version: harness.version }`；`title`、`started_by` 与外层 `workspace` 元数据写入根 `extra` |
| `UsfUserItem` | `source: "user"` 的 `step`，`message` 为文本或多模态 `ContentPart[]` |
| `UsfAssistantItem` | **单个** `source: "agent"` 的 `step`：`reasoning` 部分拼入 `reasoning_content`；`text` 部分拼入 `message`；所有 `tool_call` 部分映射为 `tool_calls[]`（`tool_call_id`、`function_name`、`arguments`；若 `raw: true` 或非对象则包为 `{ "_raw": input }`），配对 `result` 映射为同一 step 的 `observation.results[]`（`source_call_id`、`content`，`error: true` 记入 `extra.is_error`）；`model` 映射为 `model_name`，`usage` 映射为 `metrics: { prompt_tokens: input, cached_tokens: cached, completion_tokens: output }` |
| `UsfSystemItem` | `source: "system"` 的 `step`，`message` 为内容，`extra.kind = item.kind`（可选保留 `extra.skill`、`extra.model`、`extra.usage`） |
| `UsfSummaryItem` | `source: "system"` 的 `step`，`message` 为摘要正文，`extra.context_management = { type: "summary", kind: item.kind }` |
| `UsfOrphanToolResultItem` | `source: "system"` 的 `step`，`observation.results: [{ source_call_id: item.id, content }]` |
| `UsfAgentRun` / `UsfWorkflowRun` | 子 Agent 轨迹导出至根 `subagent_trajectories[]`（`trajectory_id = run.id`），父 `observation.results`（或独立 `UsfRunItem` 生成的桥接 step）通过 `subagent_trajectory_ref` 引用；`UsfWorkflowRun` 将编排元数据记入 `extra.workflow` 并展开下属 `agents` 轨迹 |
| 回合边界 `UsfTurn` | `step_id` 从 `1` 跨回合连续递增；每个 step 的 `extra.turn = { id: turn.id, duration_ms: turn.duration_ms }` |

### 5.2 导出至 Hugging Face Session Trace Simple Format（`STS-Format` `.jsonl`）

Hugging Face Hub Dataset Viewer 原生识别基于消息列表的会话轨迹行（每行一条会话 JSON 对象）：

| USF v1 | Hugging Face `STS-Format` 行字段 |
| --- | --- |
| `UsfSession` + `UsfEnvelope` | 顶层 `{ session_id: id, harness: harness.name, harness_version: harness.version, title, project: workspace?.project, repo: workspace?.repo, branch: workspace?.branch, messages: [...] }` |
| `UsfUserItem` | `{ id, role: "user", timestamp: at, content }` |
| `UsfAssistantItem` | `{ id, role: "assistant", timestamp: at, model, usage, reasoning_content?, content, tool_calls?: [{ id, type: "function", function: { name, arguments } }] }`，紧随每个含 `result` 的 `tool_call` 追加一条 `{ role: "tool", tool_call_id: part.id, name: part.name, is_error: Boolean(part.result.error), content: part.result.content }` |
| `UsfSystemItem` / `UsfSummaryItem` | `{ id, role: "system", name: kind, timestamp: at, content }` |
| `tool_call.runs` / `UsfRunItem` | 主 `messages` 保持主线可读性；子执行轨迹按 `{ id: run.id, kind: run.kind, parent_tool_call_id?, messages: [...] }` 收入顶层 `subtraces[]`，兼顾 Hub 默认聊天视图渲染与结构化多 Agent 训练/评测消费 |
