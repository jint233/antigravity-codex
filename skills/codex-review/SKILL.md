---
name: codex-review
description: Run OpenAI Codex CLI non-interactive code review (codex review), verify findings against the codebase, and use confirmed issues as the basis for fixing code.
---

# Codex Code Review & Fix (`/codex-review`)

Use this skill to invoke OpenAI Codex CLI's **non-interactive code review capability** (`codex review`), obtain structured review results, verify them against the codebase, and fix confirmed issues.

> **Important**: Never launch interactive/conversational `codex` TUI sessions, and never simulate or fabricate Codex review output. Always invoke Codex CLI through this plugin's cross-platform runner script in non-interactive mode.

## Runner Script Location

Always invoke the shared cross-platform runner [invoke-codex.mjs](../../scripts/invoke-codex.mjs) using `node` with the absolute path resolved from this `SKILL.md` file's directory (`<this-skill-dir>/../../scripts/invoke-codex.mjs`). Never hardcode user home paths or OS-specific paths.

## Step 1: Parse Scope & Preflight

1. Inspect the user's `/codex-review` arguments (if any) and check `git status --short`:
   - **No arguments (default)**: review uncommitted changes (`--uncommitted`).
   - **`--base <branch>`** (or e.g. `main`): review diff against `<branch>`.
   - **`--commit <sha>`**: review a specific commit.
   - **Custom constraints / premises**: when the user supplies review premises, business rules, or non-goals (or asks to pass prior conversation constraints to Codex), pass them via `--prompt <text>` or `--prompt-file <utf8-path>`.
   - **Custom Codex skill** (if the user explicitly specifies a Codex skill like `$my-review-skill`): run it non-interactively via `exec --sandbox read-only`.
   - **Fix mode**: if the user includes `fix` / `修复` / `自动修复` (or asks to fix based on the review), proceed directly to Step 4 after verification.

## Step 2: Execute Codex Review (Non-Interactive, Read-Only, Quota-Aware)

The runner [invoke-codex.mjs](../../scripts/invoke-codex.mjs) works across Windows, macOS, and Linux and automatically:
- Resolves the native `codex` binary (respects `CODEX_BIN`, checks active Node / `mise` / `nvm` / `fnm` / `volta` / `npm` vendor binaries, desktop app, and `PATH`).
- Inspects the latest active `rate_limits` snapshot in `$CODEX_HOME/sessions/**/*.jsonl` (default `~/.codex/sessions`):
  - **High quota (remaining `>= 20%`, default)**: uses `gpt-6.2-sol` (`model_reasoning_effort = "high"`), overridable via `CODEX_HIGH_MODEL` / `CODEX_HIGH_EFFORT` or `--high-model` / `--high-effort`.
  - **Low quota (remaining `< 20%`)**: switches to `gpt-6.1-terra` (`model_reasoning_effort = "max"`), overridable via `CODEX_LOW_MODEL` / `CODEX_LOW_EFFORT` or `--low-model` / `--low-effort`.
  - Threshold is overridable via `CODEX_QUOTA_THRESHOLD` or `--threshold`.
- **Runtime fallback** retries once with the low-quota model on a confirmed API rate limit when the prompt can be replayed. An explicit `-m` / `--model` (translated to `-c` for top-level `review`) or `-c model=...` / `-c review_model=...` disables model fallback.

### Common Invocations

Let `<runner>` be the resolved path to `../../scripts/invoke-codex.mjs`:

- **Uncommitted changes (default)**:
  ```bash
  node "<runner>" review --uncommitted
  ```
- **Diff against a base branch**:
  ```bash
  node "<runner>" review --base main
  ```
- **Specific commit**:
  ```bash
  node "<runner>" review --commit <sha>
  ```
- **With custom review premises / constraints** (translates scope flags into a leading scope instruction and pipes UTF-8 prompt to `codex review -`):
  ```bash
  # Short inline constraints:
  node "<runner>" --prompt "<constraints>" review --commit <sha>

  # Multi-line / non-ASCII constraints (recommended: write UTF-8 file to scratch and pass --prompt-file):
  node "<runner>" --prompt-file "<path-to-utf8-constraints.txt>" review --commit <sha>
  ```
- **Explicit Codex skill (only when requested by name, e.g. `$code-review`)**:
  ```bash
  node "<runner>" exec --sandbox read-only '$<skill-name> Review the current git diff and report findings with severity, file path, line number, root cause, and suggested fix. Do not modify files.'
  ```
- **Dry-run (check binary, quota, model, and planned args without calling API)**:
  ```bash
  node "<runner>" --dry-run review --uncommitted
  ```

### Execution & Logging Notes
- `codex` requires network access to reach the model API (run outside network-isolated sandboxes when executing a real review).
- **Background Process Visibility**: Run `invoke-codex.mjs` directly without silencing or redirecting stdout/stderr (prefer backgrounding via a short `WaitMsBeforeAsync` on real runs) so the background task log always shows:
  1. The invocation metadata (`INVOCATION` + `Command` + `PromptFile`).
  2. Codex's verbatim live streamed output (`LIVE OUTPUT` + `FINISHED`).
- Pass `--redact-prompt` or set `CODEX_LOG_PROMPT=0` to redact positional prompts in wrapper `Command` logs. Codex's live output is forwarded verbatim. When using `exec --json` or `exec review --json` (top-level `review` does not accept `--json`), wrapper logs go to stderr.
- **Keep the main conversation concise**: do NOT paste raw Codex logs into the main chat reply; summarize verified findings, metadata (model, reasoning effort, quota), and fixes.
- If `codex review` fails because there are no uncommitted changes, inform the user and offer to review `--base main` or the latest commit (`--commit HEAD`).

## Step 3: Verify & Triage Findings

Treat Codex's review output as an independent audit, not blind truth. For each finding reported by Codex:

1. Read the referenced file(s) and surrounding context to verify whether the issue is real.
2. Classify every item into:
   - **Confirmed — Must Fix** (`Critical` / `High`): bugs, security vulnerabilities, crashes, data loss, broken logic.
   - **Confirmed — Should Fix** (`Medium`): edge cases, performance issues, error-handling gaps, maintainability risks.
   - **Low / Rejected (False Positive)**: nitpicks or inaccurate claims (briefly explain why rejected).

Present a concise summary table with: Severity, File & Line, Codex Finding, Verification Status, and Planned Fix.

## Step 4: Apply Fixes & Verify

1. **If the user requested fixing** (e.g. `/codex-review fix` or asked to fix):
   - Apply fixes for all confirmed **Must Fix** and **Should Fix** items.
   - Run relevant project tests, build, or linter to verify the fixes do not introduce regressions.
   - Report the completed fixes and verification results clearly.
2. **If the user only ran `/codex-review` without asking to fix**:
   - Present the verified findings summary and ask whether they want you to fix all confirmed issues (or specific items).
3. **Optional Re-check**: After substantial fixes, offer to run one final `review --uncommitted` pass to confirm all critical findings are resolved.
