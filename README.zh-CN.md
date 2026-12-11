# antigravity-codex

[English](./README.md) | **简体中文**

面向 **Antigravity** 的跨平台 **OpenAI Codex CLI** 插件（支持 Windows / macOS / Linux，零外部依赖）。

通过一个共享的配额感知 Node.js 脚本提供两个职责清晰的 Skill：

- **`/codex-review`** — 非交互式只读代码审查（`codex review`），逐项核验每条审查结论并可选修复。
- **`/codex-do`** — 非交互式任务委派（`codex exec` / `codex exec resume`），让 Codex 直接执行开发、重构、修 Bug、写脚本或只读技术分析，随后自动核验 `git diff` 与项目检查。

## 核心特性

- **跨平台与零硬编码路径**：单一零依赖 Node.js 脚本（`scripts/invoke-codex.mjs`），在 Windows / macOS / Linux 上行为一致。
- **自动发现原生二进制**：按顺序自动探测原生 `codex` 可执行文件（`CODEX_BIN` → 当前 Node / `mise` / `nvm` / `fnm` / `volta` / `npm` 的原生 vendor 二进制 → 桌面端 App → `PATH`），在 Windows 上避免通过 `cmd.exe` 执行 shim。
- **配额感知自动切模型**：读取 `$CODEX_HOME/sessions/**/*.jsonl` 中最新的 5 小时 / 7 天 `rate_limits` 快照（分块流式读取 + 文件级缓存）：
  - 剩余配额 `>= 20%`（默认）：使用 `gpt-6.2-sol`（`high`）
  - 剩余配额 `< 20%`：自动切换至 `gpt-6.1-terra`（`max`）
  - 遇到明确的 API 限流（429）且可安全重放时自动降级重试一次；写模式下若已检测到工具/编辑副作用、`--worktree`、持久化 `fork` 或 `--resume-last` 则停止自动重试并提示核查改动；显式指定 `-m` / `--model` 时不触发自动模型降级。
- **后台进程完整可观测**：将调用元信息（`Command`、`PromptFile`、模型与配额）以及 Codex 实时执行输出原样流式打印到后台任务日志中（不在包装器头部重复打印 stdin 提示词，也不污染主对话）。
  - 传入 `--redact-prompt` 或设置 `CODEX_LOG_PROMPT=0` 可在包装器 `Command` 日志中脱敏位置提示词；Codex 自身的实时输出始终原样转发。
  - 在支持 JSONL 的子命令（`do`、`exec`、`exec review`；顶层 `review` 不支持 `--json`）中传入 `--json` 时，包装器日志自动分流至 `stderr`，保证 `stdout` 为纯净 JSONL。

## 环境要求

- [Node.js](https://nodejs.org/)（v18+）
- 已安装并登录的 [OpenAI Codex CLI](https://www.npmjs.com/package/@openai/codex)（`npm i -g @openai/codex`）

## 安装方式

### 方式 1：直接 Clone 到全局 Antigravity 插件目录（推荐）

在 Windows / macOS / Linux 上最稳定，后续更新只需一行 `git pull`：

```bash
# macOS / Linux (bash / zsh)
git clone https://github.com/jint233/antigravity-codex.git ~/.gemini/config/plugins/antigravity-codex
```

```powershell
# Windows (PowerShell)
git clone https://github.com/jint233/antigravity-codex.git "$HOME\.gemini\config\plugins\antigravity-codex"
```

后续更新插件：

```bash
git -C ~/.gemini/config/plugins/antigravity-codex pull
```

### 方式 2：Clone 后通过 Antigravity CLI 安装

`agy plugin install` 需要传入本地目录路径：

```bash
git clone https://github.com/jint233/antigravity-codex.git
agy plugin install ./antigravity-codex
```

> **Windows 提示**：若在 Antigravity 运行期间执行 `agy plugin install` 遇到 `rename .../.install-.../plugin ... Access is denied`（插件目录句柄占用导致重命名失败），建议直接使用**方式 1**，或先关闭 Antigravity 再执行 `agy plugin install`。

### 方式 3：随项目仓库与团队共享

将本目录复制到项目的 `.agents/plugins/antigravity-codex/` 并提交到 Git，团队成员 `git pull` 后即可自动生效。

## 环境变量配置（可选）

所有默认行为均可通过环境变量自定义，无需修改插件源码：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CODEX_BIN` | *（自动探测）* | 显式指定原生 `codex` 可执行文件路径 |
| `CODEX_HOME` | `~/.codex` | 包含 `sessions/` 目录的 Codex 配置根目录 |
| `CODEX_QUOTA_THRESHOLD` | `20` | 自动切换低配额模型的剩余配额百分比阈值 |
| `CODEX_HIGH_MODEL` | `gpt-6.2-sol` | 剩余配额 `>= 阈值` 时使用的主模型 |
| `CODEX_HIGH_EFFORT` | `high` | 主模型的推理强度（`model_reasoning_effort`） |
| `CODEX_LOW_MODEL` | `gpt-6.1-terra` | 剩余配额 `< 阈值` 或触发 429 降级时使用的备用模型 |
| `CODEX_LOW_EFFORT` | `max` | 备用模型的推理强度 |
| `CODEX_LOG_PROMPT` | `1` | 设为 `0` 时在包装器 `Command` 日志中脱敏位置提示词 |

## 快速自检（Dry Run 与单测）

```bash
node ./scripts/invoke-codex.mjs --dry-run review --uncommitted
node ./scripts/invoke-codex.mjs do --dry-run --prompt "test task"
```

运行零依赖自动化测试套件：

```bash
node --test
```

## 目录结构

```text
antigravity-codex/
├── plugin.json
├── README.md
├── README.zh-CN.md
├── scripts/
│   └── invoke-codex.mjs
├── skills/
│   ├── codex-review/
│   │   └── SKILL.md
│   └── codex-do/
│       └── SKILL.md
└── tests/
    └── invoke-codex.test.mjs
```
