import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { collectNodeModulesRoots, findCodexOnPath } from "../scripts/invoke-codex.mjs";

const runner = fileURLToPath(new URL("../scripts/invoke-codex.mjs", import.meta.url));
const repo = path.dirname(path.dirname(runner));
const fixtures = fs.mkdtempSync(path.join(repo, "tests", ".invoke-codex-"));
const windows = process.platform === "win32";

assert.equal(path.dirname(fs.realpathSync(fixtures)), fs.realpathSync(path.join(repo, "tests")));
process.on("exit", () => {
  fs.rmSync(fixtures, { recursive: true, force: true });
});

function write(file, contents, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, { mode });
}

const fake = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.0.0-test");
} else {
  const low = args.includes('model="low-test"');
  const stdin = process.env.FAKE_READ_STDIN ? fs.readFileSync(0, "utf8") : "";
  const output = JSON.parse(fs.readFileSync(process.env.FAKE_RESPONSES, "utf8"))[low ? "low" : "high"];
  const splitWrite = async (stream, text) => {
    const buffer = Buffer.from(text);
    if (process.env.FAKE_SPLIT) {
      const unicode = buffer.findIndex((byte) => byte >= 0xc0);
      if (unicode !== -1) {
        stream.write(buffer.subarray(0, unicode + 1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        stream.write(buffer.subarray(unicode + 1));
        return;
      }
    }
    stream.write(buffer);
  };
  (async () => {
    if (process.env.FAKE_INSPECT) {
      console.log(JSON.stringify({ args, stdin }));
    }
    if (process.env.FAKE_ECHO) process.stderr.write("user\n" + stdin + "\nmcp startup: no servers\n");
    await splitWrite(process.stdout, output.stdout || "");
    await splitWrite(process.stderr, output.stderr || "");
    process.exitCode = output.exit || 0;
  })();
}
`;

function npmShim(dir, name = "codex.cmd") {
  const bin = path.join(dir, name);
  const packageDir = path.join(dir, "node_modules", "@openai", "codex");
  write(bin, "@echo This batch file must never run\r\n@exit /b 99\r\n");
  write(path.join(packageDir, "package.json"), JSON.stringify({ name: "@openai/codex" }));
  write(path.join(packageDir, "bin", "codex.js"), fake);
  return { bin, packageDir, entry: path.join(packageDir, "bin", "codex.js") };
}

const fakeBin = windows ? npmShim(path.join(fixtures, "fake tool & npm")).bin : path.join(fixtures, "fake codex");
if (!windows) write(fakeBin, fake, 0o755);

let responseCount = 0;
function run(args, { env = {}, input, high = {}, low = {} } = {}) {
  const responses = path.join(fixtures, `responses-${++responseCount}.json`);
  write(responses, JSON.stringify({ high, low }));
  const result = spawnSync(process.execPath, [runner, ...args], {
    cwd: repo,
    encoding: "utf8",
    input,
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    env: {
      ...process.env,
      ...(!windows && { PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter) }),
      CODEX_BIN: fakeBin,
      CODEX_HOME: path.join(fixtures, "empty-home"),
      LOCALAPPDATA: path.join(fixtures, "cache-root"),
      XDG_CACHE_HOME: path.join(fixtures, "cache-root"),
      CODEX_LOG_PROMPT: "1",
      CODEX_QUOTA_THRESHOLD: "20",
      CODEX_HIGH_MODEL: "high-test",
      CODEX_HIGH_EFFORT: "high",
      CODEX_LOW_MODEL: "low-test",
      CODEX_LOW_EFFORT: "max",
      FAKE_RESPONSES: responses,
      ...env,
    },
  });
  assert.ifError(result.error);
  return result;
}

function plan(args, options) {
  const result = run(["--dry-run", ...args], options);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function assertCliError(args, diagnostic) {
  const result = run(args, { env: { CODEX_BIN: "deliberately-invalid" } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, diagnostic);
  assert.equal(result.stdout, "");
}

function inspect(args, options = {}) {
  const result = run(["--redact-prompt", ...args], {
    ...options,
    env: { FAKE_INSPECT: "1", FAKE_READ_STDIN: "1", ...options.env },
  });
  assert.equal(result.status, 0, result.stderr);
  const jsonLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith('{"args":'));
  return JSON.parse(jsonLine);
}

function attempts(result) {
  return (`${result.stdout}\n${result.stderr}`.match(/\] INVOCATION /g) || []).length;
}

test("native exec keeps the sandbox and worktree; do normalizes all sandbox forms", () => {
  for (const flags of [
    ["--sandbox", "read-only"], ["--sandbox=read-only"], ["-s", "read-only"], ["-sread-only"],
  ]) {
    assert.deepEqual(plan(["exec", ...flags, "--worktree"]).PlannedArgs, [
      "exec", "--sandbox", "read-only", "--worktree",
    ]);
    assert.deepEqual(plan(["do", "--read-only", ...flags, "-sread-only"]).PlannedArgs, [
      "exec", "--sandbox", "read-only",
    ]);
  }
  assert.deepEqual(plan(["do", "--prompt", "test"]).PlannedArgs, ["exec", "--sandbox", "workspace-write", "-"]);
  assert.deepEqual(plan(["do", "--worktree", "--output-file", "last.md"]).PlannedArgs, [
    "exec", "--sandbox", "workspace-write", "--worktree", "-o", "last.md",
  ]);
  assertCliError(["do", "--read-only", "-sworkspace-write", "-sread-only"], /--read-only conflicts/);
  assertCliError(["do", "--sandbox=danger-full-access", "--read-only"], /--read-only conflicts/);
});

test("mode-specific options and competing resume selectors fail before binary lookup", () => {
  for (const mode of ["exec", "review"]) {
    for (const flag of ["--read-only", "--resume-last", "--session-id=abc"]) {
      assertCliError([flag, mode], /only supported in do mode/);
    }
  }
  assertCliError(["review", "--worktree"], /only supported in do or exec/);
  assertCliError(["review", "--json"], /not supported by top-level codex review/);
  assertCliError(["do", "--resume-last", "--session-id=abc"], /cannot be used together/);
  assertCliError(["do", "--resume-last", "resume", "--last"], /either --resume-last/);
});

test("required option values never consume switches", () => {
  const valueFlags = [
    "--prompt", "--prompt-file", "--sandbox", "--session-id", "--output-file", "--working-dir",
    "--threshold", "--high-model", "--high-effort", "--low-model", "--low-effort",
  ];
  const switches = ["--dry-run", "--read-only", "--worktree", "--resume-last", "--help", "-h", "--", "--json"];
  for (const [index, flag] of valueFlags.entries()) {
    assertCliError(["do", flag, switches[index % switches.length]], /Missing value.*Use .*?=value/);
  }
  assertCliError(["do", "--prompt="], /Missing value.*--prompt/);
  assertCliError(["do", "--output-file"], /Missing value.*--output-file/);
  assertCliError(["do", "--threshold=not-a-number"], /Invalid --threshold/);
  assert.equal(plan(["review", "--threshold", "-.5"]).ThresholdPct, -0.5);
  assert.equal(plan(["review", "--threshold=-.5"]).ThresholdPct, -0.5);
  assert.equal(inspect(["do", "--prompt=--dry-run"]).stdin, "--dry-run");
  assert.deepEqual(plan(["do", "--session-id=--last", "--working-dir=--help", "--output-file=--dry-run", "--json", "--prompt", "text"]).PlannedArgs, [
    "exec", "-C=--help", "--sandbox", "workspace-write", "resume", "-o=--dry-run", "--json", "--", "--last", "-",
  ]);
});

test("all working-directory forms move ahead of the native resume command", () => {
  const dir = "directory with spaces";
  for (const flags of [
    ["-C", dir], [`-C${dir}`], ["--cd", dir], [`--cd=${dir}`], ["--working-dir", dir], [`--working-dir=${dir}`],
  ]) {
    assert.deepEqual(plan(["exec", "resume", "--last", ...flags, "--prompt", "next"]).PlannedArgs, [
      "exec", "-C", dir, "resume", "--last", "-",
    ]);
    assert.deepEqual(plan(["do", "--session-id", "thread-1", ...flags, "--prompt", "next"]).PlannedArgs, [
      "exec", "-C", dir, "--sandbox", "workspace-write", "resume", "thread-1", "-",
    ]);
  }
  assert.deepEqual(plan(["exec", "resume", "--last", "--worktree", "--sandbox", "read-only", "-C", dir]).PlannedArgs, [
    "exec", "-C", dir, "--sandbox", "read-only", "resume", "--worktree", "--last",
  ]);
  assert.deepEqual(plan(["do", "--resume-last", "--worktree", "--output-file", "last.md", "--prompt", "next"]).PlannedArgs, [
    "exec", "--sandbox", "workspace-write", "resume", "--last", "--worktree", "-o", "last.md", "-",
  ]);
});

test("the separator, native option values, and existing prompt operands are preserved", () => {
  assert.deepEqual(plan(["exec", "--", "--help", "--json"]).PlannedArgs, ["exec", "--", "--help", "--json"]);
  assert.deepEqual(plan(["exec", "--prompt", "append", "--", "--help"]).PlannedArgs, ["exec", "--", "--help"]);
  assert.deepEqual(plan(["exec", "-C", ".", "-", "--json", "--prompt", "text"]).PlannedArgs, [
    "exec", "-C", ".", "-", "--json",
  ]);
  assert.deepEqual(plan(["do", "-i", "the image.png", "-o", "last.md", "--prompt", "text"]).PlannedArgs, [
    "exec", "--sandbox", "workspace-write", "-i", "the image.png", "-o", "last.md", "-",
  ]);
  const position = "literal < & > | \" ; $ ^ % ! 中文😀";
  const { args, stdin } = inspect(["exec", "--prompt", "附加内容", "--", position]);
  assert.equal(args.at(-1), position);
  assert.equal(args.includes("-"), false);
  assert.equal(stdin, "附加内容");

  assertCliError(["exec", "resume", "--last", "position", "--prompt", "text"], /positional prompt conflicts/i);
  assertCliError(["do", "--session-id", "thread-1", "position", "--prompt", "text"], /positional prompt conflicts/i);
  assert.deepEqual(plan(["exec", "resume", "thread-1", "-", "--json", "--prompt", "text"]).PlannedArgs, [
    "exec", "resume", "thread-1", "-", "--json",
  ]);
});

test("stdin is inherited when the wrapper does not supply a prompt", () => {
  const result = inspect(["exec", "-"], { input: "调用者 stdin 😀" });
  assert.equal(result.args.at(-1), "-");
  assert.equal(result.stdin, "调用者 stdin 😀");
});

test("review keeps native scopes, and translates both scope spellings for a wrapper prompt", () => {
  assert.deepEqual(plan([]).PlannedArgs, ["review", "--uncommitted"]);
  assert.deepEqual(plan(["review", "--commit=abcd"]).PlannedArgs, ["review", "--commit=abcd"]);
  assert.deepEqual(plan(["review", "--base", "main"]).PlannedArgs, ["review", "--base", "main"]);
  const promptFile = path.join(fixtures, "review prompt.txt");
  write(promptFile, "文件中的评审范围");
  for (const [scope, expected] of [
    [["--uncommitted"], /all uncommitted changes/],
    [["--base=release"], /base branch 'release'/],
    [["--base", "release"], /base branch 'release'/],
    [["--commit=abcd"], /commit abcd/],
    [["--commit", "abcd"], /commit abcd/],
  ]) {
    const { args, stdin } = inspect(["review", ...scope, "--title", "release title", "-", "--prompt-file", promptFile, "--prompt", "更多约束"]);
    assert.deepEqual(args.slice(-3), ["--title", "release title", "-"]);
    assert.equal(args.filter((arg) => arg === "-").length, 1);
    assert.equal(args.some((arg) => arg === scope[0]), false);
    assert.match(stdin, expected);
    assert.ok(stdin.endsWith("\n\n文件中的评审范围\n\n更多约束"));
  }
  const execReview = inspect(["exec", "review", "--json", "--base", "main", "--prompt", "检查变更"]);
  assert.deepEqual(execReview.args.slice(-3), ["review", "--json", "-"]);
  assert.equal(execReview.args.includes("--base"), false);
  assert.match(execReview.stdin, /base branch 'main'/);
  assert.ok(execReview.stdin.endsWith("\n\n检查变更"));
});

function quotaSnapshot(home, filename, records) {
  const file = path.join(home, "sessions", filename);
  write(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return file;
}

function snapshot(rateLimits, timestamp = "2030-01-02T03:04:05.123Z") {
  return { timestamp, payload: { rate_limits: rateLimits } };
}

test("expired window limits clear only when reset occurs after snapshot; workspace/account limits remain active", () => {
  const home = path.join(fixtures, "expired-quota");
  const now = Math.floor(Date.now() / 1000);
  const snapBeforeReset = new Date((now - 120) * 1000).toISOString();
  const snapAfterOldReset = new Date((now - 20) * 1000).toISOString();
  const resetAfterSnap = { used_percent: 100, resets_at: now - 60 };
  const resetBeforeSnap = { used_percent: 35, resets_at: now - 60 };
  const activeWindow = { used_percent: 25, resets_at: now + 3600 };
  const options = { env: { CODEX_HOME: home } };
  for (const limits of [
    { primary: resetAfterSnap, rate_limit_reached_type: "primary" },
    { secondary: resetAfterSnap, rate_limit_reached_type: "secondary" },
    { primary: resetAfterSnap, secondary: activeWindow, rate_limit_reached_type: "rate_limit_reached" },
  ]) {
    quotaSnapshot(home, "quota.jsonl", [snapshot(limits, snapBeforeReset)]);
    const result = plan(["review"], options);
    assert.equal(result.Tier, "high-quota");
    assert.equal(result.Quota.RateLimitReached, null);
  }
  for (const [limits, ts] of [
    [{ primary: resetAfterSnap, rate_limit_reached_type: "workspace_owner_credits_depleted" }, snapBeforeReset],
    [{ primary: resetAfterSnap, rate_limit_reached_type: "workspace_member_usage_limit_reached" }, snapBeforeReset],
    [{ rate_limit_reached_type: "workspace_owner_usage_limit_reached" }, snapBeforeReset],
    [{ primary: { used_percent: 100, resets_at: now + 3600 }, rate_limit_reached_type: "rate_limit_reached" }, snapBeforeReset],
    [{ primary: { used_percent: 0, resets_at: now + 3600 }, rate_limit_reached_type: "rate_limit_reached" }, snapBeforeReset],
    // Window expired BEFORE snapshot timestamp must NOT clear a newer rate_limit_reached event.
    [{ primary: resetBeforeSnap, secondary: activeWindow, rate_limit_reached_type: "rate_limit_reached" }, snapAfterOldReset],
  ]) {
    quotaSnapshot(home, "quota.jsonl", [snapshot(limits, ts)]);
    const result = plan(["review"], options);
    assert.equal(result.Tier, "low-quota");
    assert.equal(result.Quota.RateLimitReached, limits.rate_limit_reached_type);
  }
});

test("quota chooses the latest valid event across files, skips corrupt fields, handles large files, and uses raw percentage", () => {
  const home = path.join(fixtures, "event-order");
  for (let i = 0; i < 12; i++) quotaSnapshot(home, `no-quota-${i}.jsonl`, [{ timestamp: "2035-01-01T00:00:00Z" }]);
  quotaSnapshot(home, "corrupt.jsonl", [
    snapshot({
      primary: { used_percent: { toString: null, valueOf: null }, resets_at: { toString: null, valueOf: null } },
      rate_limit_reached_type: null,
    }, "2032-01-02T03:04:05Z"),
  ]);
  const expected = quotaSnapshot(home, "archive/older-mtime.jsonl", [
    // Place "rate_limits" spanning the exact 64 KiB chunk boundary (65536).
    { timestamp: "2030-01-02T03:04:05.1239Z", pad: "a".repeat(65470), payload: { rate_limits: { primary: { used_percent: 80.001 }, secondary: { used_percent: 10 } } } },
    snapshot({ primary: { used_percent: 1 } }, "2030-01-02T03:04:05.1231Z"),
    snapshot({ primary: { used_percent: "invalid" } }, "2031-01-02T03:04:05Z"),
  ]);
  fs.utimesSync(expected, new Date(0), new Date(0));
  const newer = quotaSnapshot(home, "newer-mtime.jsonl", [snapshot({ primary: { used_percent: 0 } }, "2030-01-02T03:04:05.1235Z")]);
  const options = { env: { CODEX_HOME: home } };
  const result = plan(["review"], options);
  assert.equal(result.Tier, "low-quota");
  assert.equal(result.Quota.MinRemainingPct, 20);
  assert.equal(result.Quota.SourceFile, "older-mtime.jsonl");
  assert.equal(result.Quota.Timestamp, "2030-01-02T03:04:05.1239Z");
  // Second run hits cache and produces identical result.
  assert.equal(plan(["review", "--threshold", "19.998"], options).Tier, "high-quota");
  // Updating a session file invalidates its cache entry cleanly.
  write(newer, JSON.stringify(snapshot({ primary: { used_percent: 5 } }, "2031-06-01T00:00:00Z")) + "\n");
  const refreshed = plan(["review"], options);
  assert.equal(refreshed.Tier, "high-quota");
  assert.equal(refreshed.Quota.SourceFile, "newer-mtime.jsonl");
});

const limit = { stderr: "ERROR: unexpected status 429 Too Many Requests\n", exit: 42 };
const partialWarning = /可能已产生部分改动，请先检查 git status \/ git diff 后决定是否继续/;

test("only confirmed API diagnostics trigger a single retry", () => {
  const trigger = [
    "429 Too Many Requests", "rate_limit_exceeded", "usage_limit_reached", "insufficient_quota",
    "You exceeded your current quota", "status 429",
  ];
  for (const message of trigger) {
    const result = run(["review", "--uncommitted"], {
      high: { stderr: message.startsWith("You ") ? message : `ERROR: ${message}`, exit: 42 },
      low: limit,
    });
    assert.equal(result.status, 42);
    assert.equal(attempts(result), 2, message);
  }

  const prompt = "ERROR: rate_limit_exceeded\n429 Too Many Requests";
  for (const output of [
    { stderr: "ERROR: document mentions quota and line 429\n", exit: 9 },
    { stdout: "\nERROR: status 429\n", exit: 9 },
    { stderr: "ERROR: some other issue\n", exit: 9 },
  ]) {
    const result = run(["exec", "--sandbox=read-only", "--prompt", prompt], {
      high: output, env: { FAKE_ECHO: "1", FAKE_READ_STDIN: "1" },
    });
    assert.equal(result.status, 9);
    assert.equal(attempts(result), 1);
  }

  // A real API 429 after the echoed user prompt must still trigger fallback even when identical to a prompt line.
  const sameLineDiagnostic = run(["exec", "--sandbox=read-only", "--prompt", "ERROR: unexpected status 429 Too Many Requests"], {
    high: limit,
    env: { FAKE_ECHO: "1", FAKE_READ_STDIN: "1" },
  });
  assert.equal(sameLineDiagnostic.status, 0);
  assert.equal(attempts(sameLineDiagnostic), 2);

  // Positional prompt + stdin <stdin> block echo containing a 429 line must NOT trigger false retry.
  const combinedEcho = run(["exec", "--sandbox=read-only", "--prompt", "ERROR: status 429 Too Many Requests", "check issue"], {
    high: { stderr: "user\ncheck issue\n\n<stdin>\nERROR: status 429 Too Many Requests\n</stdin>\nERROR: unrelated failure\n", exit: 9 },
  });
  assert.equal(combinedEcho.status, 9);
  assert.equal(attempts(combinedEcho), 1);
});

test("write-mode retry requires no tool activity and a stable session choice", () => {
  const beforeTools = run(["do", "--prompt", "edit files"], { high: limit });
  assert.equal(beforeTools.status, 0);
  assert.equal(attempts(beforeTools), 2);

  for (const [args, beforeLimit] of [
    [["do"], "\u001b[32mexec\u001b[0m\n"],
    [["do"], "mcp: server/tool succeeded\n"],
    [["do"], "patch: updated file\n"],
    [["do"], "apply patch\n"],
    [["do"], "collab: spawned worker\n"],
    [["do"], "Running command /path/to/program\n"],
    [["do"], "file update\n"],
    [["exec"], "tool mcp__example__edit\n"],
    [["do", "--resume-last"], ""],
    [["exec", "resume", "--last"], ""],
    [["do", "--worktree"], ""],
    [["exec", "fork", "thread-1"], ""],
    [["exec", "--sandbox=read-only", "fork", "thread-1"], ""],
    [["exec", "--sandbox=read-only", "--dangerously-bypass-approvals-and-sandbox"], "apply_patch\n"],
  ]) {
    const result = run([...args, "--prompt", "edit files"], { high: { ...limit, stderr: beforeLimit + limit.stderr } });
    assert.equal(result.status, 42, result.stderr);
    assert.equal(attempts(result), 1);
    assert.match(result.stderr, partialWarning);
  }
  const ephemeralFork = run(["exec", "--sandbox=read-only", "fork", "thread-1", "--ephemeral", "--prompt", "look"], {
    high: limit,
  });
  assert.equal(ephemeralFork.status, 0);
  assert.equal(attempts(ephemeralFork), 2);
  for (const args of [["review"], ["exec", "-sread-only"], ["do", "--read-only", "--resume-last"]]) {
    const result = run([...args, "--prompt", "look"], { high: { ...limit, stderr: "exec\n" + limit.stderr } });
    assert.equal(result.status, 0);
    assert.equal(attempts(result), 2);
  }

  const borrowed = run(["exec", "-sread-only", "-"], {
    input: "inherited prompt", high: limit, env: { FAKE_READ_STDIN: "1" },
  });
  assert.equal(borrowed.status, 42);
  assert.equal(attempts(borrowed), 1);
});

test("explicit model flags are reported accurately and disable model overrides and fallback", () => {
  for (const flags of [["-m", "manual"], ["-mmanual"], ["--model", "manual"], ["--model=manual"]]) {
    const args = ["exec", "--sandbox=read-only", ...flags, "--prompt", "analyze"];
    const result = run(args, { env: { FAKE_INSPECT: "1" }, high: limit });
    assert.equal(result.status, 42);
    assert.equal(attempts(result), 1);
    assert.match(result.stdout, /Model\s+: manual /);
    const invocation = JSON.parse(result.stdout.split(/\r?\n/).find((line) => line.startsWith('{"args":')));
    assert.deepEqual(invocation.args, ["exec", "--sandbox", "read-only", ...flags, "-"]);
    assert.equal(plan(args).Model, "manual");
  }
  assert.equal(plan(["exec", "--", "--model=literal"]).Model, "high-test");

  // Top-level review translates -m/--model to -c overrides (native codex review rejects -m).
  const reviewModelPlan = plan(["review", "-m", "manual-review", "--uncommitted"]);
  assert.equal(reviewModelPlan.Model, "manual-review");
  assert.equal(reviewModelPlan.Tier, "explicit-model");
  assert.deepEqual(reviewModelPlan.PlannedArgs, [
    "review", "-c", 'model="manual-review"', "-c", 'review_model="manual-review"', "--uncommitted",
  ]);

  // Native -c model=... / -c review_model=... overrides (including leading whitespace) and review precedence.
  for (const cfgArgs of [
    ["exec", "--sandbox=read-only", "-c", 'model="cfg-model"', "--prompt", "analyze"],
    ["exec", "--sandbox=read-only", "-c", ' model = "cfg-space"', "--prompt", "analyze"],
    ["review", "-c", 'review_model="cfg-review"', "--uncommitted"],
  ]) {
    const res = run(cfgArgs, { high: limit });
    assert.equal(res.status, 42);
    assert.equal(attempts(res), 1);
    assert.equal(plan(cfgArgs).Tier, "explicit-model");
  }
  assert.equal(plan(["review", "-m", "model-a", "-c", 'review_model="model-b"', "--uncommitted"]).Model, "model-b");
  assert.equal(plan(["review", "-m", 'vendor\\model"1', "--uncommitted"]).Model, 'vendor\\model"1');
});

function event(value) {
  return JSON.stringify(value) + "\n";
}

test("JSONL contains only original child events, with UTF-8 intact and wrapper markers on stderr", () => {
  const stream = event({ type: "item.completed", item: { type: "agent_message", text: "中文😀" } }) +
    event({ type: "item.completed", item: { type: "agent_message", text: "x".repeat(512 * 1024) + "尾部🎉" } });
  const diagnostic = "诊断😀\n";
  const result = run(["exec", "--json", "--prompt", "请检查"], {
    high: { stdout: stream, stderr: diagnostic }, env: { FAKE_SPLIT: "1" },
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, stream.length);
  assert.ok(result.stdout === stream, "child JSONL must match byte for byte");
  for (const marker of ["INVOCATION", "LIVE OUTPUT", "FINISHED", diagnostic]) {
    assert.ok(result.stderr.includes(marker), marker);
  }
  const literal = run(["exec", "--", "--json"]);
  assert.match(literal.stdout, /INVOCATION/);
  assert.equal(literal.stderr, "");
});

test("JSON error events and tool events govern fallback without interpreting agent text as an error", () => {
  const error = event({ type: "turn.failed", error: { message: "request failed", code: "rate_limit_exceeded" } });
  const safe = event({ type: "thread.started", thread_id: "abc" }) + event({ type: "turn.started" });
  const beforeTools = run(["do", "--json", "--prompt", "test"], { high: { stdout: safe + error, exit: 8 } });
  assert.equal(beforeTools.status, 0);
  assert.equal(attempts(beforeTools), 2);

  for (const type of ["command_execution", "file_change", "mcp_tool_call", "future_tool_type"]) {
    const activity = event({ type: "item.started", item: { type, id: "item-1" } });
    const result = run(["do", "--json", "--prompt", "test"], { high: { stdout: safe + activity + error, exit: 8 } });
    assert.equal(result.status, 8);
    assert.equal(attempts(result), 1);
    assert.match(result.stderr, partialWarning);
  }

  const forkJson = run(["exec", "--sandbox=read-only", "fork", "thread-1", "--json", "--prompt", "test"], {
    high: { stdout: safe + error, exit: 8 },
  });
  assert.equal(forkJson.status, 8);
  assert.equal(attempts(forkJson), 1);
  assert.match(forkJson.stderr, partialWarning);

  const message = event({ type: "item.completed", item: { type: "agent_message", text: "Error: 429 Too Many Requests" } });
  const result = run(["exec", "--json", "--sandbox=read-only", "--prompt", "test"], {
    high: { stdout: message, exit: 8 },
  });
  assert.equal(result.status, 8);
  assert.equal(attempts(result), 1);
});

test("wrapper logs metadata without duplicating stdin prompts, and redaction switches hide positional prompts", () => {
  const prompt = "保密😀";
  const promptFile = path.join(fixtures, "private prompt.txt");
  write(promptFile, prompt);
  const normal = run(["do", "--prompt-file", promptFile], {
    env: { FAKE_ECHO: "1", FAKE_READ_STDIN: "1" },
    high: { stderr: "codex\n实际执行输出\n" },
  });
  assert.ok(!normal.stdout.includes("STDIN PROMPT"));
  assert.ok(normal.stdout.includes(promptFile));
  // Prompt appears once via Codex's own live stderr output, never duplicated in wrapper header.
  assert.equal((`${normal.stdout}\n${normal.stderr}`.match(new RegExp(prompt, "g")) || []).length, 1);
  assert.ok(normal.stderr.includes("实际执行输出"));

  for (const [flags, options] of [
    [["--redact-prompt"], {}],
    [[], { env: { CODEX_LOG_PROMPT: "0" } }],
  ]) {
    const result = run(["exec", ...flags, "--prompt-file", promptFile, "秘密位置"], options);
    assert.equal(result.status, 0);
    assert.ok(result.stdout.includes(promptFile));
    assert.ok(result.stdout.includes("[redacted: 4 characters]"));
    assert.ok(!result.stdout.includes(prompt));
    assert.ok(!result.stdout.includes("秘密位置"));
  }
  assert.equal(inspect(["do", "--prompt-file", promptFile]).stdin, prompt);
});

test("mise follows directory symlinks or junctions, skips broken links and deduplicates real roots", () => {
  const mise = path.join(fixtures, "mise");
  const installedNodes = path.join(mise, "installs", "node");
  const relocated = path.join(fixtures, "relocated-node");
  const modules = path.join(relocated, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  fs.mkdirSync(installedNodes, { recursive: true });
  const linkType = windows ? "junction" : "dir";
  for (const name of ["24.4.0", "24.4.1"]) fs.symlinkSync(relocated, path.join(installedNodes, name), linkType);
  fs.symlinkSync(path.join(fixtures, "deleted-dir"), path.join(installedNodes, "99.0.0"), linkType);
  const previous = process.env.MISE_DATA_DIR;
  try {
    process.env.MISE_DATA_DIR = mise;
    const root = fs.realpathSync.native(modules);
    assert.deepEqual(collectNodeModulesRoots().filter((item) => item === root), [root]);
  } finally {
    if (previous === undefined) delete process.env.MISE_DATA_DIR;
    else process.env.MISE_DATA_DIR = previous;
  }
});

test("Windows PATH and CODEX_BIN resolve trusted npm shims without invoking a shell", { skip: !windows }, () => {
  const invalidDir = path.join(fixtures, "invalid path");
  const badShim = path.join(invalidDir, "codex.cmd");
  const ps = path.join(invalidDir, "codex.ps1");
  write(badShim, "@exit /b 99\r\n");
  write(ps, "exit 99\n");
  const { bin, entry, packageDir } = npmShim(path.join(fixtures, "valid path"), "codex.bat");
  const command = findCodexOnPath([invalidDir, path.dirname(bin)].join(path.delimiter));
  assert.deepEqual(command, { file: process.execPath, args: [entry], binary: entry });
  assert.throws(() => findCodexOnPath(invalidDir), /Cannot safely resolve.*Install @openai\/codex/);
  assert.equal(plan(["exec"], { env: { CODEX_BIN: bin } }).CodexVersion, "codex-cli 0.0.0-test");
  assert.equal(plan(["exec"], { env: { CODEX_BIN: bin } }).CodexBinary, entry);

  const target = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  if (target) {
    const exe = path.join(packageDir, "node_modules", "@openai", `codex-win32-${process.arch}`,
      "vendor", `${target}-pc-windows-msvc`, "bin", "codex.exe");
    write(exe, "");
    assert.equal(findCodexOnPath(path.dirname(bin)).file, exe);
  }
  for (const [binary, diagnostic] of [
    [ps, /CODEX_BIN cannot be launched directly on Windows.*codex\.ps1.*codex\.exe/],
    [badShim, /Cannot safely resolve Windows Codex shim.*Install @openai\/codex.*codex\.exe/],
  ]) {
    const result = run(["exec", "--prompt", "test"], { env: { CODEX_BIN: binary } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
    assert.equal(result.stdout, "");
  }
});
