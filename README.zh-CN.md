<div align="center">

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/obelisk-horizon-dark.svg">
    <img src=".github/assets/obelisk-horizon-satin.svg" alt="Obelisk — Sessions Fade. Context Stands." width="760">
  </picture>
</p>

[![stars](https://img.shields.io/github/stars/tommy0103/obelisk?style=flat-square)](https://github.com/tommy0103/obelisk/stargazers)
[![Desktop version](https://img.shields.io/github/v/release/tommy0103/obelisk?label=Desktop&style=flat-square)](https://github.com/tommy0103/obelisk/releases)
[![CLI version](https://img.shields.io/npm/v/%40obelisk-apps%2Fcli?label=CLI&style=flat-square)](https://www.npmjs.com/package/@obelisk-apps/cli)
[![license](https://img.shields.io/badge/license-AGPL--3.0-blue.svg?style=flat-square)](LICENSE)

本地优先的 coding agent 记忆层与多机历史归档——将 17 种 agent 工具的会话统一建库到 SQLite，通过 Tailscale 或局域网跨机同步，随时让 agent 检索，或无损导出与浏览 trace。

[English](README.md) · **中文**

</div>

<br />

Obelisk 把散落在各处的 coding agent 历史记录（Antigravity、Antigravity CLI、
Claude Code、Codex、CodexHost Antigravity、GitHub Copilot、DeepSeek Harness、
Devin、DS Bot、Hermes Agent、Kiro、Kimi Code、MiniMax Code、OMP、OpenCode、
Pi、ZCode）收敛进同一个 SQLite + FTS5 归档库：

- **多机同步**：在一台主力机或开发机上跑 `obelisk serve`，其他笔记本和远端机器通过零 root 后台守护进程持续增量同步，任意一台机器都能直接查全量跨机历史。
- **Agent 检索与记忆**：给 coding agent 装上 `/obelisk` skill，它现场写 JS / SQL 毫秒级检索过往会话，并在你确认后把值得保留的结论沉淀为长期记忆。
- **无损 Trace 与桌面端**：用 `obelisk trace` 在 USF v1、Harbor ATIF 1.8、Hugging Face STS 与原始日志间导出、转换、导入和浏览器预览，也可以直接在 Electron 桌面应用里翻看。

## 快速开始

### 在 agent 里直接问

<div align="center">
  <img src=".github/assets/demo.png" alt="Obelisk skill 演示" width="720">
</div>

```text
/obelisk 上次 auth bug 最后到底改了哪些文件，为什么这么改
/obelisk 这个文件最近在哪些 sessions 里被反复修改
/obelisk 找出最近失败的 tool calls，它们分别发生在哪些任务里
/obelisk 那个 review workflow 的 subagents 各自结论是什么
/obelisk recap this week
```

### 多机同步

```bash
# 1. 在主力机启动服务（自动绑定 Tailscale IP、本机回环或私有局域网地址）
obelisk serve start --tailscale --machine-name Studio-Hub

# 2. 在笔记本或远端开发机执行上一步打印的接入命令
obelisk remote set http://100.x.y.z:7432 --token obk_... --name Travel-MBP

# 3. 原有 CLI 与 /obelisk 查询自动透明走远端全量库，单次加 --local 可切回本机
obelisk --search "auth token refresh"
obelisk --local --search "local-only check"
```

### 安装

#### 让 agent 装（推荐）

把下面这段提示词发给有 shell 权限的 coding agent（如 Claude Code、Codex），注意是发给 agent，不是贴进终端：

```text
Install Obelisk by fetching and following this guide:
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/SKILL.md
```

agent 改动前会先确认：装好并验证 CLI 之后，再让你选择把 `/obelisk` skill 装在当前项目还是全局。

#### 手动安装

需要 **Node.js 22.13+**（直接使用 Node 内置 `node:sqlite`，零必需运行时依赖；可选安装 `@parcel/watcher` 启用原生目录监听，缺失时自动回退轮询）：

```bash
npm install --global @obelisk-apps/cli
obelisk --version
obelisk install
```

若 npm 11+ 输出 `@parcel/watcher`（`build-from-source.js`）的 `allowScripts` 警告，可直接忽略：常见平台已默认装好预编译原生二进制，无需额外授权 `--allow-scripts`。

macOS、Linux、WSL 也可以直接用一键脚本安装 CLI：

```bash
curl -fsSL https://raw.githubusercontent.com/tommy0103/obelisk/main/install.sh | sh
```

`obelisk install` 调用 `tommy0103/obelisk-skill` 的标准 skills 安装器。首次运行会构建 `~/.obelisk/obelisk.sqlite`（100 个会话约 5 秒），后续均为增量刷新。

#### 用 Nix 安装

在 flake 中加入 `inputs.obelisk.url = "github:tommy0103/obelisk";`（单选项集成见 [Home Manager 模块](nix/README.md)）：

| Nix 系统 | 可用包 |
| --- | --- |
| `x86_64-linux`、`aarch64-darwin`、`x86_64-darwin` | `app`、`cli`（`default`）、`skill` |
| `aarch64-linux` | `cli`（`default`）、`skill` |

```nix
let
  obelisk = inputs.obelisk.packages.${pkgs.stdenv.hostPlatform.system};
in {
  home.packages = [ obelisk.cli ] ++ pkgs.lib.optional (obelisk ? app) obelisk.app;
  home.file.".pi/agent/skills/obelisk".source =
    "${obelisk.cli}/share/skills/obelisk/obelisk";
}
```

使用其他 agent 时把链接目标换成对应 skill 目录即可；执行 `nix flake update obelisk` 可将三者同步升级。

## 多机同步与无头服务

`obelisk serve` 和 `obelisk remote` 让任意装有 CLI 的机器都能充当私有共享记忆中心，同时完全兼容现有的 agent 查询协议：

```text
笔记本 / 开发机（后台同步守护进程）     ──▶  obelisk serve（Tailscale / 局域网）
  └─ obelisk --search / --query / --attune     ├─ 统一 obelisk.sqlite + CAS
     查询前快车道刷新，透明查询中心库             └─ QuickJS-NG WASM 只读查询沙盒
```

| 命令 | 作用 |
| --- | --- |
| `obelisk serve [start \| stop \| status \| revoke]` | 前台运行或安装后台自启服务（`--tailscale`、`--host`、`--port`），查看已接入机器，或立即吊销某台客户端（`m_<32-hex>`） |
| `obelisk remote <set \| status \| sync \| clear>` | 绑定远端服务并拉起后台增量同步、手动触发前台同步、查看状态，或解绑回到纯本地模式 |
| `obelisk --local <command>` | 忽略 `remote.json`，单次强制针对本机 `~/.obelisk/obelisk.sqlite` 执行 |

核心安全与运维约束：

- **仅限私网绑定（Layer 1）**：`obelisk serve` 拒绝 `0.0.0.0` / `::` 通配符与公网地址；鉴权令牌仅以 SHA-256 摘要保存在 `0600` 权限的 `~/.obelisk/server.json`。
- **零 root 后台自启 daemon**：`serve start` 与 `remote set` 会自动注册用户级守护进程（macOS `LaunchAgents`、Linux `systemd --user`、Windows 计划任务 `ONLOGON`），在自定义 `OBELISK_HOME` 或容器环境下自动降级为独立后台进程加 CLI 惰性自拉起。
- **远程查询强隔离**：远端 `--query` 脚本运行在 QuickJS-NG WASM 沙盒与 Node `--permission` 只读 worker 池中；跨机会话以 `<machine_id>@<session_id>` 隔离命名，避免冲突。

完整参数与运维说明见
[packages/cli/README.md](packages/cli/README.md#headless-multi-machine-server--remote-sync-obelisk-serve--obelisk-remote)
与 [ADR-0022](docs/adr/0022-headless-stateful-serve-and-multi-machine-sync.md)。

## Agent 检索、记忆层与 Recap

### 查询运行时

```text
你提问 → agent 现场写 JS 查询 → obelisk --query <file.mjs> → JSON 结果 → 用人话回答
```

默认查询面（CLI 0.3.0+）包含 `overview()`、`sessions()`、`search()`、
`messages()`、`memories()`、`summaries()` 与 `sql()`，并保留专题 helper
（`fileHistory()`、`failures()`、`subagents()`、`raw()`）。查询边界与完整签名见
[skill-doc/SKILL.md](skill-doc/SKILL.md) 和 [API 参考](skill-doc/references/api-reference.md)。

### 长期记忆

检索得出值得沉淀的结论时，agent 会提议写入 markdown 记忆文件，待你确认后用
`obelisk --attune <file.mjs>` 注册入库。后续会话通过 `memories()` 召回（传
`{ includeContent: true }` 或调 `raw(memory.id)` 可直接读取完整正文，跨机场景同样可用）。

### Recap

`/obelisk recap` 是可选流程：把一段时间的会话整理成可分享的周报/月报卡片。
只有在明确触发 recap 时才会按需加载文档，从
[skill-doc/references/recap/overview.md](skill-doc/references/recap/overview.md)
开始逐卡生成。

## 无损 Trace 互操作与浏览器查看

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/trace-viewer-dark.png">
    <img src=".github/assets/trace-viewer-light.png" alt="Obelisk USF trace 查看器" width="720">
  </picture>
</div>

`obelisk trace` 支持在 **USF v1**（`.usf.json` / `.usf.jsonl`）、
**Harbor ATIF 1.8**（`.atif.json`）、**Hugging Face STS-Format**（`.sts.jsonl`）
以及 13 种独立原始 transcript 格式（单文件、会话目录、`.jsonl.zst` 归档或标准输入 `-`）之间无损流转，不受 10,000 字符热表截断限制：

```bash
# 在浏览器打开最近 20 个已索引会话，或直接查看任意 trace / 原始日志文件
obelisk trace view
obelisk trace view ./trajectory.atif.json

# 无损导出已索引会话（默认 --profile published，自动剥离本机路径与 inactive 分支）
obelisk trace export --source claude --after 2026-01-01T00:00:00Z --format atif --out-dir ./atif-traces

# 不碰 obelisk.sqlite，直接跨格式或从原始压缩日志转换
obelisk trace convert ./archived-rollout.jsonl.zst --to usf --out ./rollout.usf.json

# 把外部 trace 或迁移来的原始会话导入为 self-contained 会话，立刻可查
obelisk trace import ./relocated-claude-session.jsonl

# 导出纯静态 viewer 目录用于托管分享
obelisk trace view --session-id <id> --export-static ./site
```

| 子命令 | 作用 |
| --- | --- |
| `obelisk trace export` | 无损导出已索引会话（`self-contained` 直接读库内 `usf_turns`，`external` 回源重解析原始文件） |
| `obelisk trace convert` | 不读写 `obelisk.sqlite`，直接在 `usf`、`atif`、`sts` 及 13 种原始 transcript 间转换 |
| `obelisk trace import` | 将外部 trace 或迁移的原始会话导入 `obelisk.sqlite` 成为 `self-contained` 会话，立即可用 `--search`、`--query` 和 `raw()` 检索 |
| `obelisk trace view` | 在 `127.0.0.1` 启动内置 USF 浏览器查看器，或配合 `--export-static <dir>` 输出纯静态站点 |

格式规范与参数详见 [USF v1 规范](docs/usf-spec.md) 与
[packages/cli/README.md](packages/cli/README.md#trace-interoperability--standalone-raw-ingestion-obelisk-trace)。

## 桌面应用

<div align="center">
  <img src=".github/assets/app-screenshot.png" alt="Obelisk 应用" width="720">
</div>

- **Sessions** —— 跨 provider 搜索与筛选会话，结构化展示 tool call（diff、终端输出、文件查看）
- **Memory** —— 浏览与管理已注册的记忆文件
- **Activity** —— GitHub 风格活跃热力图、每周与累计 token 统计
- **Recap** —— 带 archetype 主题的可分享周报/月报卡片
- **Settings** —— 配置数据源目录、自动刷新与全量重建索引

macOS 与 Linux amd64 预编译包见 [Releases](https://github.com/tommy0103/obelisk/releases)，支持应用内自动更新（macOS 走 Sparkle，Debian 走 `DebUpdater`）。从源码启动（应用运行在 Electron 内置 Node 上）：

```bash
git clone https://github.com/tommy0103/obelisk.git
cd obelisk/app
npm ci
npx --no-install electron-builder install-app-deps
npm run dev
```

调试、打包与发布流程见 [CONTRIBUTING.md](CONTRIBUTING.md#desktop-app-development-and-release)。

## 支持的 Provider

所有 provider 写入同一套 schema：每行带 `source`，非 Claude 的 ID 均带 provider 前缀，避免冲突。

| 数据层 | 采集内容 | 覆盖范围 |
| --- | --- | --- |
| **Sessions** | 标题、项目、时间戳、git 分支、来源 | 全部 17 个 provider |
| **Messages** | 文本、思考过程、模型、token 用量、父子链 | 全部 17 个 provider |
| **Tool calls** | 工具名、参数、文件路径、失败结果 | 全部 17 个 provider |
| **Subagents** | agent 类型、描述、完整子对话 | Claude Code、Codex、DeepSeek Harness、Devin、DS Bot、Hermes Agent、Kiro、Kimi Code、OpenCode、ZCode |
| **Summaries** | provider 产出的压缩与会话摘要 | Claude Code、GitHub Copilot、Devin、Hermes Agent、Kimi Code、Kiro、MiniMax Code、OMP、OpenCode、Pi、ZCode |
| **Workflows** | workflow 脚本、结果及各 agent 记录 | Claude Code |
| **Memories** | 经确认的长期结论及来源锚点 | 已注册的 markdown 文件 |

| Provider | 默认读取位置 |
| --- | --- |
| Antigravity | `~/.gemini/antigravity/brain`（`transcript_full.jsonl` / `transcript.jsonl`）+ `conversation_summaries.db` |
| Antigravity CLI | `~/.gemini/antigravity-cli/brain`（`transcript_full.jsonl` / `transcript.jsonl`）+ `conversation_summaries.db` |
| Claude Code | `~/.claude/projects` |
| Codex | `~/.codex/sessions`、`~/.codex/archived_sessions`（或 `$CODEX_HOME`） |
| CodexHost Antigravity | `~/.codexhost`（或 `$CODEXHOST_DATA_DIR`） |
| GitHub Copilot | VS Code `User` 数据目录（Chronicle 存储 + workspace transcripts） |
| DeepSeek Harness | `~/.dsh/sessions`（或 `$DSH_HOME/sessions`） |
| Devin | `~/.local/share/devin/cli/sessions.db`（或 `$XDG_DATA_HOME/devin/cli`；Windows 为 `%APPDATA%\devin\cli`） |
| DS Bot | `~/.ds-bot/sessions`（可通过 `providerRoots.dsbot` 覆盖） |
| Hermes Agent | `~/.hermes/state.db`（或 `$HERMES_HOME/state.db`） |
| Kiro | `~/.kiro/sessions` 与平台 `kiro-cli/data.sqlite3` |
| Kimi Code | `~/.kimi-code/sessions`（或 `$KIMI_CODE_HOME/sessions`） |
| MiniMax Code | `~/.minimax/v2/sessions`（或 `$MINIMAX_DATA_DIR`、`$MAVIS_DATA_DIR`） |
| OMP | `~/.omp/agent/sessions` |
| OpenCode | `~/.local/share/opencode/opencode.db`（或 `$XDG_DATA_HOME/opencode`、`$OPENCODE_DB`；支持 V1/V2 SQLite） |
| Pi | `~/.pi/agent/sessions` |
| ZCode | `~/.zcode/cli/db/db.sqlite` |

当来源工具本身能标记被覆盖的历史（rewind、切分支、压缩）时，Obelisk 会将旧记录保留为 `inactive`——默认查询不返回，支持的 helper 可用 `includeInactive: true` 显式开启：

| Provider | 被覆盖历史的处理 |
| --- | --- |
| Pi、OMP | 分支、叶子与压缩状态均可判定 `inactive` |
| ZCode | rewind 保留区间与压缩可判定 `inactive` |
| OpenCode | 会话 revert 状态判定 `inactive` |
| Devin | 任何存活链无法到达的消息（rewind、压缩前历史）记为 `inactive` |
| Hermes Agent | 压缩归档与 rewind 统一存为 `inactive` |
| Kimi Code | undo/clear 可判定覆盖；保留实现跟进中 |
| Claude Code、Codex | 来源本身不记录 rewind 或分支状态 |

自定义目录（含 `providerRoots.claude`、`providerRoots.codex` 多目录数组）与 `retiredProviders` 可在桌面端 **Settings** 或 `~/.obelisk/settings.json` 中配置，详见 [packages/cli/README.md](packages/cli/README.md) 与 [ADR](docs/adr/)。

## 存储模式、维护与注意事项

- **无损自包含存储**：默认的 `external` 模式将热表文本截断在 10,000 字符，`raw()` 按需回读磁盘源文件；运行 `obelisk config session-storage-mode self-contained`（可选再执行 `obelisk --build` 批量升级历史）即可把压缩 USF turns 存入 `obelisk.sqlite`，原始 `.jsonl` 清理后仍可完整查询、`raw()` 与导出。
- **数据库压缩**：全新的 1.0 库默认启用 `auto_vacuum = INCREMENTAL`；从 `0.x` 升级的老库可按需跑一次 `obelisk compact` 做碎片整理、释放 freelist 并永久开启增量回收（已启用的库可用 `obelisk compact --incremental` 零拷贝在线回收）。
- **自定义数据目录**：支持 `OBELISK_HOME`（优先级最高，展开 `~`，须为绝对路径）与 `OBELISK_USE_XDG=1`（配置走 `$XDG_CONFIG_HOME/obelisk`，数据库/锁/`recap/` 走 `$XDG_DATA_HOME/obelisk`）；自定义布局不会自动迁移旧的 `~/.claude/obelisk.sqlite`。
- **写入仲裁**：桌面应用 `Obelisk.app` 运行期间独占本机索引写入——CLI 查询保持只读，同机 `obelisk serve` 自动让出写入权，`obelisk compact` 会拒绝执行直到桌面端关闭。

## 参与贡献

欢迎贡献，提交 PR 前请先读 [CONTRIBUTING.md](CONTRIBUTING.md)——它不长，记录的都是过去真实卡住 PR 的约束：

- **PR 描述里的每句话都要端到端跑通**，从最外层入口实测。
- **断言需求本身，而不是实现形状**，把 issue 里的原话写进测试名。
- **transcript 内容一律视为不可信输入**，流向 `shell.*`、`fs.*`、`innerHTML` 或 DDL 的路径默认拒绝。
- **合完 main 必须重跑验证**，合并后此前的检查结果全部作废。

---

## Star History

<a href="https://www.star-history.com/?repos=tommy0103%2Fobelisk&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&theme=dark&legend=top-left&sealed_token=zGsTpxirzDypxpaSUQ4aiPpCQFVFbII1Xl68UlRRpVdaTr6NoPY_cEvprnA9kMMdmXnERYZn3uXo20PkKEiuoGQ8d-qD3nPDanawRUrZuFYnNPytlC2iTw" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&legend=top-left&sealed_token=zGsTpxirzDypxpaSUQ4aiPpCQFVFbII1Xl68UlRRpVdaTr6NoPY_cEvprnA9kMMdmXnERYZn3uXo20PkKEiuoGQ8d-qD3nPDanawRUrZuFYnNPytlC2iTw" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=tommy0103/obelisk&type=date&legend=top-left&sealed_token=zGsTpxirzDypxpaSUQ4aiPpCQFVFbII1Xl68UlRRpVdaTr6NoPY_cEvprnA9kMMdmXnERYZn3uXo20PkKEiuoGQ8d-qD3nPDanawRUrZuFYnNPytlC2iTw" />
 </picture>
</a>

## 许可证

Copyright (C) 2026 tommy0103 and contributors.

Obelisk 采用 GNU Affero General Public License v3.0（AGPL-3.0-only）许可证，见 [LICENSE](LICENSE)。欢迎二次开发：分发修改版时请保留各文件头部的版权声明，并按 AGPL-3.0 §5 的要求明确标注你的修改和日期。
