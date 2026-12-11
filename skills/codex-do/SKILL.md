---
name: codex-do
description: Delegate coding, refactoring, bug fixing, scripting, or technical analysis tasks to OpenAI Codex CLI non-interactively (codex exec), then inspect the resulting git diff and verify with project checks.
---

# Codex Task Delegation (`/codex-do`)

Use this skill when the user wants **OpenAI Codex CLI** to directly execute a development, refactoring, bug-fix, scripting, or analysis task non-interactively (`codex exec` / `codex exec resume`), rather than only performing a read-only code review (for code review, use `codex-review`).

> **Important**: Never launch interactive/conversational `codex` TUI sessions, and never simulate or fabricate Codex output. Always invoke Codex CLI through this plugin's cross-platform runner script in non-interactive mode.

## Runner Script Location

Always invoke the shared cross-platform runner [invoke-codex.mjs](../../scripts/invoke-codex.mjs) using `node` with the absolute path resolved from this `SKILL.md` file's directory (`<this-skill-dir>/../../scripts/invoke-codex.mjs`). Never hardcode user home paths or OS-specific paths.

## Step 1: Prepare Scope, Safety Mode & Task Brief

1. Clarify the user's request and gather the minimum necessary context (target files/modules, constraints, acceptance criteria, non-goals, and commands to verify).
2. Check current workspace state with `git status --short` before invoking Codex so you can distinguish pre-existing dirty files from Codex's edits.
3. Choose the execution mode:
   - **Write mode (default)**: edits files in the current workspace and can run local workspace commands (`--sandbox workspace-write`).
   - **Read-only mode (`--read-only`)**: when the user only wants Codex to investigate, debug root cause, or propose a design/plan without modifying files (`--sandbox read-only`).
   - **Isolated worktree (`--worktree`)**: when the user wants experimental or high-risk changes isolated in a managed Git worktree.
   - **Follow-up iteration (`--resume-last` or `--session-id <id>`)**: continue a previous Codex session in the current workspace instead of starting over.
4. For multi-line or non-ASCII instructions (recommended for almost all real tasks), write a clear, self-contained UTF-8 prompt file into the conversation's scratch directory (e.g. `<scratch>/codex-do-prompt.txt`) and pass it via `--prompt-file`. Include:
   - Exact task objective and relevant file paths.
   - Explicit constraints and non-goals (what NOT to touch).
   - Expected verification steps Codex should run (if applicable).
   - A request to finish with a concise summary of modified files, key changes, and test results.
5. **Do not edit the same files concurrently** while Codex is running in write mode.

## Step 2: Execute Codex Non-Interactively (Quota-Aware)

The shared runner [invoke-codex.mjs](../../scripts/invoke-codex.mjs) works across Windows, macOS, and Linux and automatically:
- Resolves the native `codex` binary (respects `CODEX_BIN`, checks active Node / `mise` / `nvm` / `fnm` / `volta` / `npm` vendor binaries, desktop app, and `PATH`).
- Inspects `$CODEX_HOME/sessions/**/*.jsonl` (default `~/.codex/sessions`) for active 5-hour / 7-day quota:
  - **Remaining `>= 20%` (default)**: `gpt-6.2-sol` (`model_reasoning_effort = "high"`), overridable via `CODEX_HIGH_MODEL` / `CODEX_HIGH_EFFORT` or `--high-model` / `--high-effort`.
  - **Remaining `< 20%`**: `gpt-6.1-terra` (`model_reasoning_effort = "max"`), overridable via `CODEX_LOW_MODEL` / `CODEX_LOW_EFFORT` or `--low-model` / `--low-effort`.
  - Threshold is overridable via `CODEX_QUOTA_THRESHOLD` or `--threshold`.
- Falls back once to the low-quota model on a confirmed API rate limit when the request can be replayed safely. In write mode, tool or edit activity (`exec`, `mcp:`, `patch:`, etc.), `--worktree`, persistent `fork`, and `--resume-last` prevent automatic retries. An explicit `-m` / `--model` disables model fallback.

### Common Invocations

Let `<runner>` be the resolved path to `../../scripts/invoke-codex.mjs`:

- **Standard coding / refactor / fix task (recommended: UTF-8 `--prompt-file` + `--output-file`)**:
  ```bash
  node "<runner>" do --prompt-file "<path-to-utf8-task.txt>" --output-file "<path-to-last-message.md>"
  ```
- **Short inline task**:
  ```bash
  node "<runner>" do --prompt "<short task instruction>"
  ```
- **Read-only investigation / design proposal (no file writes)**:
  ```bash
  node "<runner>" do --read-only --prompt-file "<path-to-utf8-question.txt>" --output-file "<path-to-last-message.md>"
  ```
- **Continue the previous Codex session (`codex exec resume --last`)**:
  ```bash
  node "<runner>" do --resume-last --prompt-file "<path-to-utf8-followup.txt>" --output-file "<path-to-last-message.md>"
  ```
- **Run in an isolated Git worktree**:
  ```bash
  node "<runner>" do --worktree --prompt-file "<path-to-utf8-task.txt>"
  ```
- **Dry-run (verify binary, quota tier, model, and planned CLI args without calling API)**:
  ```bash
  node "<runner>" do --dry-run --prompt "test"
  ```

### Execution & Logging Notes
- `codex` requires network access to reach the model API (run outside network-isolated sandboxes when executing a real task).
- **Background Process Visibility (Required)**:
  - Run `invoke-codex.mjs` directly as its own command call (prefer a short `WaitMsBeforeAsync` such as `500`–`1000` ms on real tasks so it stays visible as a live background task).
  - **Never silence, hide, or redirect stdout/stderr**. The runner automatically prints:
    1. The full raw Codex invocation record (`Timestamp`, `WorkDir`, `Binary`, `Model`, `Quota`, exact `Command` line, `PromptFile`, and complete `STDIN PROMPT`).
    2. Codex's live streamed execution output (`LIVE OUTPUT`) and completion footer (`FINISHED` with exit code and elapsed seconds).
  - **Keep the main chat concise**: do NOT paste the raw Codex invocation log or raw streaming transcript into the main conversation reply; the user inspects raw records in the background process output, while the main reply only summarizes changes, diff inspection, and verification results.
- By default, the runner logs the full stdin prompt. Pass `--redact-prompt` or set `CODEX_LOG_PROMPT=0` to log its character count and any prompt file path. Codex's live output is forwarded as emitted. With `--json`, wrapper logs go to stderr.
- Extra `codex exec` flags (such as `-i <image>`, `--add-dir <dir>`, `--skip-git-repo-check`, `--ephemeral`) can be passed directly at the end of the command.
- Wait for Codex to complete before inspecting the workspace, and record the model, reasoning effort, and remaining quota printed by the runner.

## Step 3: Inspect & Verify Codex's Output

Treat Codex as a collaborator whose changes still need independent verification:

1. Read the saved `--output-file` (if used) or stdout summary.
2. For `--worktree`, identify the directory Codex actually used from the live output. If needed, use `git worktree list` from the original checkout to locate the new worktree. Change into that directory before inspecting changes and run all verification commands there.
3. In write mode, inspect `git status --short` and `git diff --stat` (plus key `git diff` hunks) to verify:
   - Only intended files were modified/added.
   - Changes match the user's requirements and project conventions without regressions or leftover debug code.
4. Run the relevant project build, tests, or linter (unless Codex already ran the exact required checks in the same directory and you verified their clean output).

## Step 4: Polish, Iterate, or Report

1. If verification reveals small issues:
   - Fix trivial issues directly, OR send a targeted follow-up to Codex via `--resume-last` for larger rework.
2. Present a concise report to the user covering:
   - Codex execution metadata (model, reasoning effort, quota tier).
   - What Codex implemented or found, with clickable links to changed files.
   - Verification results (diff check, build/test status) and any open items.
