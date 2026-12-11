# antigravity-codex

**English** | [简体中文](./README.zh-CN.md)

Cross-platform **OpenAI Codex CLI** plugin for **Antigravity** (Windows / macOS / Linux, zero external dependencies).

Provides two focused skills backed by a single quota-aware Node.js runner:

- **`/codex-review`** — Non-interactive read-only code review (`codex review`), followed by independent verification of every finding and optional fixing.
- **`/codex-do`** — Non-interactive task delegation (`codex exec` / `codex exec resume`) for implementation, refactoring, bug fixing, scripting, or read-only technical analysis, followed by diff inspection and project verification.

## Features

- **Cross-platform & Zero Hardcoded Paths**: Single zero-dependency Node.js script (`scripts/invoke-codex.mjs`) works identically on Windows, macOS, and Linux.
- **Automatic Binary Discovery**: Resolves the native `codex` binary automatically (`CODEX_BIN` → active Node / `mise` / `nvm` / `fnm` / `volta` / `npm` vendor binaries → Desktop App → `PATH`).
- **Quota-Aware Model Switching**: Reads active 5-hour / 7-day `rate_limits` snapshots from `$CODEX_HOME/sessions/**/*.jsonl`:
  - Remaining `>= 20%` (default): `gpt-6.2-sol` (`high`)
  - Remaining `< 20%`: `gpt-6.1-terra` (`max`)
  - Retries once with the lower-quota model on a confirmed API rate limit when the request can be replayed safely. Write-mode retries require no observed tool or edit activity and a fixed session selection. An explicit `-m` / `--model` disables model fallback.
- **Full Background Observability**: Streams invocation metadata (`Command`, `PromptFile`, model/quota) and Codex's real-time output verbatim to the background task log (without duplicating stdin prompts in the wrapper header or cluttering the main chat reply).
  - Use `--redact-prompt` or `CODEX_LOG_PROMPT=0` to redact positional prompts in wrapper `Command` logs. Codex's live output is always forwarded verbatim.
  - With `--json` (supported by `do`, `exec`, and `exec review`, not top-level `review`), the wrapper writes invocation and completion logs to stderr so stdout contains Codex's JSONL events.

## Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [OpenAI Codex CLI](https://www.npmjs.com/package/@openai/codex) installed and authenticated (`npm i -g @openai/codex`)

## Installation

### Option 1: Clone into Global Antigravity Plugins Directory (Recommended)

Works reliably on Windows, macOS, and Linux, and makes updates a single `git pull`:

```bash
# macOS / Linux (bash / zsh)
git clone https://github.com/jint233/antigravity-codex.git ~/.gemini/config/plugins/antigravity-codex
```

```powershell
# Windows (PowerShell)
git clone https://github.com/jint233/antigravity-codex.git "$HOME\.gemini\config\plugins\antigravity-codex"
```

To update later:

```bash
git -C ~/.gemini/config/plugins/antigravity-codex pull
```

### Option 2: Clone and Install with Antigravity CLI

`agy plugin install` requires a local directory path:

```bash
git clone https://github.com/jint233/antigravity-codex.git
agy plugin install ./antigravity-codex
```

> **Windows note**: If `agy plugin install` fails with `rename .../.install-.../plugin ... Access is denied` while Antigravity is running (directory handle contention on `plugins/`), use **Option 1** instead or close Antigravity before running `agy plugin install`.

### Option 3: Share Inside a Project Repository

Copy this directory into `.agents/plugins/antigravity-codex/` in your project and commit it. Teammates get both skills automatically after `git pull`.

## Configuration (Optional Environment Variables)

All defaults can be customized via environment variables without editing any plugin files:

| Environment Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_BIN` | *(auto-detected)* | Explicit path to the `codex` binary |
| `CODEX_HOME` | `~/.codex` | Codex home directory containing `sessions/` |
| `CODEX_QUOTA_THRESHOLD` | `20` | Remaining quota % threshold to switch models |
| `CODEX_HIGH_MODEL` | `gpt-6.2-sol` | Primary model when remaining quota `>= threshold` |
| `CODEX_HIGH_EFFORT` | `high` | Reasoning effort for primary model |
| `CODEX_LOW_MODEL` | `gpt-6.1-terra` | Fallback model when remaining quota `< threshold` or on `429` |
| `CODEX_LOW_EFFORT` | `max` | Reasoning effort for fallback model |
| `CODEX_LOG_PROMPT` | `1` | Set to `0` to redact positional prompts in wrapper `Command` logs |

## Quick Test (Dry Run)

```bash
node ./scripts/invoke-codex.mjs --dry-run review --uncommitted
node ./scripts/invoke-codex.mjs do --dry-run --prompt "test task"
```

Run the automated tests with `node --test`.

## Directory Structure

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
