#!/usr/bin/env node
/**
 * Cross-platform, quota-aware OpenAI Codex CLI runner for Antigravity.
 *
 * Supports Windows, macOS, and Linux with zero external dependencies.
 * - Dynamically discovers the native `codex` binary (CODEX_BIN -> active Node / mise / nvm / fnm / volta / npm / desktop app / PATH).
 * - Reads active 5-hour / 7-day quota snapshots from `$CODEX_HOME/sessions/*.jsonl` (default `~/.codex/sessions`).
 *   - Remaining >= threshold (default 20%): high-quota model (default `gpt-6.2-sol`, effort `high`).
 *   - Remaining <  threshold:               low-quota model  (default `gpt-6.1-terra`, effort `max`).
 *   - Automatic one-time fallback on confirmed API rate limits when the call can be replayed safely.
 * - Supports `review`, `do` (ergonomic `exec`), and raw `exec` / `exec resume` with UTF-8 stdin prompt piping.
 * - Prints structured invocation metadata (`INVOCATION`) and real-time streamed Codex output
 *   (`LIVE OUTPUT` + `FINISHED`) directly to stdout/stderr for full background-process observability.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { stripVTControlCharacters } from "node:util";
import { pathToFileURL } from "node:url";

const IS_WIN = process.platform === "win32";
const MODES = new Set(["review", "do", "exec"]);
const WRAPPER_VALUES = new Map([
  ["--prompt", "prompt"],
  ["--prompt-file", "promptFile"],
  ["--sandbox", "sandbox"],
  ["--session-id", "sessionId"],
  ["--output-file", "outputFile"],
  ["--working-dir", "workingDir"],
  ["--threshold", "threshold"],
  ["--high-model", "highModel"],
  ["--high-effort", "highEffort"],
  ["--low-model", "lowModel"],
  ["--low-effort", "lowEffort"],
]);
const WRAPPER_FLAGS = new Map([
  ["--read-only", "readOnly"],
  ["--worktree", "worktree"],
  ["--resume-last", "resumeLast"],
  ["--dry-run", "dryRun"],
  ["--redact-prompt", "redactPrompt"],
]);
const OPTION_ALIASES = new Map([
  ["-s", "--sandbox"],
  ["-C", "--working-dir"],
  ["--cd", "--working-dir"],
  ["-m", "--model"],
  ["-c", "--config"],
  ["-i", "--image"],
  ["-o", "--output-last-message"],
  ["-p", "--profile"],
]);
const NATIVE_VALUES = new Set([
  "--model", "--config", "--image", "--output-last-message", "--profile",
  "--enable", "--disable", "--remote", "--remote-auth-token-env", "--local-provider",
  "--add-dir", "--thread-source", "--cyber-access-program", "--output-schema", "--color",
  "--base", "--commit", "--title",
]);
const DO_ONLY = new Set(["--read-only", "--resume-last", "--session-id"]);
const EXEC_ONLY = new Set(["--sandbox", "--worktree", "--working-dir", "--output-file"]);

function parseEnvNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function printUsage() {
  const text = `Usage:
  node invoke-codex.mjs [options] review [codex review args...]
  node invoke-codex.mjs [options] do [codex exec args...]
  node invoke-codex.mjs [options] exec [codex exec args...]

Wrapper options:
  --prompt <text>         Inline UTF-8 prompt (piped via stdin)
  --prompt-file <path>    Read UTF-8 prompt from file (piped via stdin)
  --read-only             (do) Shortcut for --sandbox read-only
  --sandbox, -s <mode>    (do/exec) read-only | workspace-write | danger-full-access
  --worktree              (do/exec) Run in a managed Git worktree
  --resume-last           (do) Resume the most recent Codex session in cwd
  --session-id <id>       (do) Resume a specific Codex session id
  --output-file <path>    (do/exec) Write Codex's last message to <path> (-o)
  --working-dir <dir>     (do/exec) Set Codex working root (-C, --cd)
  --threshold <pct>       Quota switch threshold % (default: env CODEX_QUOTA_THRESHOLD or 20)
  --high-model <model>    High-quota model (default: env CODEX_HIGH_MODEL or gpt-6.2-sol)
  --high-effort <effort>  High-quota reasoning effort (default: env CODEX_HIGH_EFFORT or high)
  --low-model <model>     Low-quota model (default: env CODEX_LOW_MODEL or gpt-6.1-terra)
  --low-effort <effort>   Low-quota reasoning effort (default: env CODEX_LOW_EFFORT or max)
  --dry-run               Print resolved binary, quota, model, and planned args as JSON
  --redact-prompt         Redact positional prompts in wrapper logs (also CODEX_LOG_PROMPT=0)
  --help, -h              Show this help (when no subcommand is specified)
`;
  process.stdout.write(text);
}

function splitOption(arg) {
  const short = arg.slice(0, 2);
  const compact = arg.length > 2 && OPTION_ALIASES.has(short);
  const eq = arg.indexOf("=");
  const flag = compact ? short : eq === -1 ? arg : arg.slice(0, eq);
  const inline = compact ? arg.slice(2).replace(/^=/, "") : eq === -1 ? undefined : arg.slice(eq + 1);
  return { flag, name: OPTION_ALIASES.get(flag) || flag, inline };
}

function takeValue(argv, index, { flag, name, inline }) {
  if (inline !== undefined && inline !== "") return { value: inline, args: [argv[index]] };
  const next = argv[index + 1];
  // A bare "-" and negative numbers (including decimals like "-.5") may be values,
  // but an option switch must stay an option.
  if (inline === undefined && next && (!/^-.+/.test(next) || /^-(?:\d|\.\d)/.test(next))) {
    return { value: next, args: [argv[index], next] };
  }
  throw new Error(`Missing value for option ${flag}. Use ${name}=value for a literal switch.`);
}

function parseCliArgs(argv) {
  const opts = {
    prompt: "",
    promptFile: "",
    readOnly: false,
    worktree: false,
    resumeLast: false,
    sessionId: "",
    outputFile: "",
    workingDir: "",
    threshold: parseEnvNumber("CODEX_QUOTA_THRESHOLD", 20),
    highModel: process.env.CODEX_HIGH_MODEL || "gpt-6.2-sol",
    highEffort: process.env.CODEX_HIGH_EFFORT || "high",
    lowModel: process.env.CODEX_LOW_MODEL || "gpt-6.1-terra",
    lowEffort: process.env.CODEX_LOW_EFFORT || "max",
    dryRun: false,
    redactPrompt: process.env.CODEX_LOG_PROMPT === "0",
    showHelp: false,
  };

  let mode;
  const wrapperOptions = new Set();
  const sandboxes = [];
  const passthrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === "--") {
      passthrough.push({ name: "--", args: [arg] });
      for (const value of argv.slice(i + 1)) passthrough.push({ positional: value, args: [value] });
      break;
    }

    if (!mode && MODES.has(arg)) {
      mode = arg;
      continue;
    }

    if (!mode && (arg === "--help" || arg === "-h")) {
      opts.showHelp = true;
      continue;
    }

    if (!arg.startsWith("-") || arg === "-") {
      passthrough.push({ positional: arg, args: [arg] });
      continue;
    }

    const option = splitOption(arg);
    const { flag, name, inline } = option;
    const key = WRAPPER_VALUES.get(name);
    if (key || NATIVE_VALUES.has(name)) {
      const { value, args } = takeValue(argv, i, option);
      i += args.length - 1;
      if (key) {
        wrapperOptions.add(name);
        if (key === "prompt" && opts.prompt) opts.prompt += `\n\n${value}`;
        else if (key === "threshold") {
          opts.threshold = Number(value);
          if (!Number.isFinite(opts.threshold)) throw new Error(`Invalid --threshold value: ${value}`);
        } else opts[key] = value;
        if (key === "sandbox") sandboxes.push(value);
      } else {
        passthrough.push({ name, value, args });
      }
    } else if (WRAPPER_FLAGS.has(name)) {
      if (inline !== undefined) throw new Error(`${flag} does not take a value.`);
      wrapperOptions.add(name);
      opts[WRAPPER_FLAGS.get(name)] = true;
    } else {
      passthrough.push({ name, args: [arg] });
    }
  }

  mode ||= "review";
  for (const option of wrapperOptions) {
    if (mode !== "do" && DO_ONLY.has(option)) {
      throw new Error(`${option} is only supported in do mode (received ${mode}).`);
    }
    if (mode === "review" && EXEC_ONLY.has(option)) {
      throw new Error(`${option} is only supported in do or exec mode.`);
    }
  }
  if (opts.readOnly && sandboxes.some((sandbox) => sandbox !== "read-only")) {
    throw new Error("--read-only conflicts with a sandbox other than read-only.");
  }
  if (opts.resumeLast && opts.sessionId) {
    throw new Error("--resume-last and --session-id cannot be used together.");
  }
  return { mode, opts, passthrough };
}

function isExecutableFile(filePath) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (!IS_WIN) {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getPlatformVendorRelPaths() {
  const key = `${process.platform}-${process.arch}`;
  const map = {
    "win32-x64": [
      path.join("@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"),
    ],
    "win32-arm64": [
      path.join("@openai", "codex-win32-arm64", "vendor", "aarch64-pc-windows-msvc", "bin", "codex.exe"),
    ],
    "darwin-arm64": [
      path.join("@openai", "codex-darwin-arm64", "vendor", "aarch64-apple-darwin", "bin", "codex"),
    ],
    "darwin-x64": [
      path.join("@openai", "codex-darwin-x64", "vendor", "x86_64-apple-darwin", "bin", "codex"),
    ],
    "linux-x64": [
      path.join("@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-musl", "bin", "codex"),
      path.join("@openai", "codex-linux-x64", "vendor", "x86_64-unknown-linux-gnu", "bin", "codex"),
    ],
    "linux-arm64": [
      path.join("@openai", "codex-linux-arm64", "vendor", "aarch64-unknown-linux-musl", "bin", "codex"),
      path.join("@openai", "codex-linux-arm64", "vendor", "aarch64-unknown-linux-gnu", "bin", "codex"),
    ],
  };
  return map[key] || [];
}

function listSubdirsDescending(dirPath) {
  try {
    return fs
      .readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => {
        if (d.isDirectory()) return true;
        if (!d.isSymbolicLink()) return false;
        try {
          return fs.statSync(path.join(dirPath, d.name)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a))
      .map((name) => path.join(dirPath, name));
  } catch {
    return [];
  }
}

export function collectNodeModulesRoots() {
  const roots = [];
  const seen = new Set();
  const addRoot = (p) => {
    if (!p) return;
    let resolved;
    try {
      resolved = fs.realpathSync.native(p);
    } catch {
      return;
    }
    const key = IS_WIN ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolved);
  };

  const home = os.homedir();

  // 1. Active Node.js installation running this script (works for mise, nvm, fnm, volta, Homebrew, system Node)
  const nodeBinDir = path.dirname(process.execPath);
  const nodePrefixDir = path.dirname(nodeBinDir);
  addRoot(path.join(nodeBinDir, "node_modules"));
  addRoot(path.join(nodePrefixDir, "node_modules"));
  addRoot(path.join(nodePrefixDir, "lib", "node_modules"));

  // 2. npm global prefix / AppData
  if (process.env.NPM_CONFIG_PREFIX) {
    addRoot(path.join(process.env.NPM_CONFIG_PREFIX, "node_modules"));
    addRoot(path.join(process.env.NPM_CONFIG_PREFIX, "lib", "node_modules"));
  }
  if (IS_WIN && process.env.APPDATA) {
    addRoot(path.join(process.env.APPDATA, "npm", "node_modules"));
  }

  // 3. mise installs
  const miseDirs = [
    process.env.MISE_DATA_DIR,
    path.join(home, ".local", "share", "mise"),
    process.platform === "darwin" ? path.join(home, "Library", "Application Support", "mise") : null,
  ].filter(Boolean);
  for (const miseDir of miseDirs) {
    for (const verDir of listSubdirsDescending(path.join(miseDir, "installs", "node"))) {
      addRoot(path.join(verDir, "node_modules"));
      addRoot(path.join(verDir, "lib", "node_modules"));
    }
  }

  // 4. nvm / fnm / volta
  const nvmDir = process.env.NVM_DIR || path.join(home, ".nvm");
  for (const verDir of listSubdirsDescending(path.join(nvmDir, "versions", "node"))) {
    addRoot(path.join(verDir, "lib", "node_modules"));
  }
  if (process.env.NVM_HOME) {
    for (const verDir of listSubdirsDescending(process.env.NVM_HOME)) {
      addRoot(path.join(verDir, "node_modules"));
    }
  }
  const fnmDir = process.env.FNM_DIR || path.join(home, ".local", "share", "fnm");
  for (const verDir of listSubdirsDescending(path.join(fnmDir, "node-versions"))) {
    addRoot(path.join(verDir, "installation", "node_modules"));
    addRoot(path.join(verDir, "installation", "lib", "node_modules"));
  }
  const voltaHome = process.env.VOLTA_HOME || path.join(home, ".volta");
  addRoot(path.join(voltaHome, "tools", "image", "packages", "@openai", "codex", "lib", "node_modules"));
  addRoot(path.join(voltaHome, "tools", "image", "packages", "@openai", "codex", "node_modules"));

  // 5. Common Unix global locations
  if (!IS_WIN) {
    addRoot("/opt/homebrew/lib/node_modules");
    addRoot("/usr/local/lib/node_modules");
    addRoot(path.join(home, ".npm-global", "lib", "node_modules"));
  }

  return roots;
}

function nativeCommand(file) {
  return { file, args: [], binary: file };
}

function resolveWindowsShim(shim) {
  const dir = path.dirname(shim);
  const roots = [path.join(dir, "node_modules"), path.resolve(dir, "..")];
  for (const root of roots) {
    try {
      // Accept npm's global and node_modules/.bin layouts. Never read or execute the batch file.
      if (root === roots[1] && path.basename(dir).toLowerCase() !== ".bin") continue;
      const pkg = fs.realpathSync.native(path.join(root, "@openai", "codex"));
      const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
      if (manifest.name !== "@openai/codex") continue;
      for (const vendorPath of getPlatformVendorRelPaths()) {
        const candidates = [
          path.join(pkg, "node_modules", vendorPath),
          path.join(path.dirname(pkg), "..", vendorPath),
          path.join(root, vendorPath),
          path.join(pkg, ...vendorPath.split(path.sep).slice(2)),
        ];
        const executable = candidates.find(isExecutableFile);
        if (executable) return nativeCommand(path.resolve(executable));
      }
      const entry = fs.realpathSync.native(path.join(pkg, "bin", "codex.js"));
      const relative = path.relative(pkg, entry);
      if (relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !isExecutableFile(entry)) continue;
      return { file: process.execPath, args: [entry], binary: entry };
    } catch {
      // This shim does not have a resolvable sibling Codex npm package.
    }
  }
  return null;
}

function unresolvedShimError(shim) {
  return new Error(`Cannot safely resolve Windows Codex shim ${shim}. Install @openai/codex or set CODEX_BIN to a native codex.exe.`);
}

export function findCodexOnPath(pathEnv) {
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  let unresolvedShim;
  for (const name of IS_WIN ? ["codex.exe", "codex.cmd", "codex.bat"] : ["codex"]) {
    for (const dir of dirs) {
      const candidate = path.resolve(dir, name);
      if (!isExecutableFile(candidate)) continue;
      if (!IS_WIN || name === "codex.exe") return nativeCommand(candidate);
      const command = resolveWindowsShim(candidate);
      if (command) return command;
      unresolvedShim ||= candidate;
    }
  }
  if (unresolvedShim) throw unresolvedShimError(unresolvedShim);
  return null;
}

function resolveCodexBinary() {
  // 1. Explicit user override
  if (process.env.CODEX_BIN) {
    const bin = path.resolve(process.env.CODEX_BIN);
    const extension = path.extname(bin).toLowerCase();
    if (IS_WIN && ![".exe", ".cmd", ".bat"].includes(extension)) {
      throw new Error(`CODEX_BIN cannot be launched directly on Windows: ${bin}. Set CODEX_BIN to a native codex.exe.`);
    }
    if (!isExecutableFile(bin)) throw new Error(`CODEX_BIN is set but not an executable file: ${bin}`);
    if (IS_WIN && [".cmd", ".bat"].includes(extension)) {
      const command = resolveWindowsShim(bin);
      if (!command) throw unresolvedShimError(bin);
      return command;
    }
    return nativeCommand(bin);
  }

  // 2. Native vendor binary inside @openai/codex (avoids broken shims & wrapper overhead)
  const vendorRelPaths = getPlatformVendorRelPaths();
  if (vendorRelPaths.length > 0) {
    for (const nmRoot of collectNodeModulesRoots()) {
      for (const rel of vendorRelPaths) {
        const nested = path.join(nmRoot, "@openai", "codex", "node_modules", rel);
        if (isExecutableFile(nested)) return nativeCommand(nested);
        const flat = path.join(nmRoot, rel);
        if (isExecutableFile(flat)) return nativeCommand(flat);
      }
    }
  }

  // 3. Platform desktop app / standard install locations
  if (process.platform === "darwin") {
    const macCandidates = [
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/Applications/Codex.app/Contents/Resources/codex",
      path.join(os.homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
    ];
    for (const p of macCandidates) {
      if (isExecutableFile(p)) return nativeCommand(p);
    }
  } else if (process.platform === "linux") {
    const linuxCandidates = [
      path.join(os.homedir(), ".local", "bin", "codex"),
      "/usr/local/bin/codex",
      "/usr/bin/codex",
    ];
    for (const p of linuxCandidates) {
      if (isExecutableFile(p)) return nativeCommand(p);
    }
  } else if (IS_WIN) {
    try {
      const systemRoot = process.env.SystemRoot || process.env.WINDIR;
      const psPath = systemRoot
        ? path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        : "";
      if (psPath && isExecutableFile(psPath)) {
        const res = spawnSync(
          psPath,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue | Select-Object -First 1).InstallLocation",
          ],
          { encoding: "utf8", timeout: 3000, windowsHide: true }
        );
        const installDir = (res.stdout || "").trim();
        if (installDir) {
          const appxBin = path.join(installDir, "app", "resources", "codex.exe");
          if (isExecutableFile(appxBin)) return nativeCommand(appxBin);
        }
      }
    } catch {
      // Ignore Appx lookup errors
    }
  }

  // 4. PATH lookup (prefer native executables over .cmd/.bat shims)
  const command = findCodexOnPath(process.env.PATH || "");
  if (command) return command;

  throw new Error(
    "Could not locate a `codex` executable. Install `@openai/codex` or set the `CODEX_BIN` environment variable."
  );
}

function getCodexVersion(command) {
  try {
    const res = spawnSync(command.file, [...command.args, "--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const match = combined.find((line) => /^codex/i.test(line));
    return match || combined[combined.length - 1] || "codex-cli (unknown)";
  } catch {
    return "codex-cli (unknown)";
  }
}

function* collectJsonlFiles(dirPath) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      yield* collectJsonlFiles(full);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      yield full;
    }
  }
}

function parseFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function windowExpired(window, nowUnix) {
  const reset = parseFiniteNumber(window?.resets_at);
  return reset !== null && reset > 0 && reset <= nowUnix;
}

function remainingQuota(window, nowUnix) {
  const used = parseFiniteNumber(window?.used_percent);
  if (used === null) return null;
  return windowExpired(window, nowUnix) ? 100 : Math.max(0, 100 - used);
}

function parseTimestampKey(timestamp) {
  if (typeof timestamp !== "string") return null;
  const time = Date.parse(timestamp);
  if (!Number.isFinite(time)) return null;
  // Date.parse truncates fractional seconds to milliseconds.
  const fraction = (timestamp.match(/\.(\d{3})(\d+)/)?.[2] || "").replace(/0+$/, "");
  return { time, fraction };
}

function isNewerTimestamp(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  return candidate.time > current.time || (candidate.time === current.time && candidate.fraction > current.fraction);
}

function extractRawQuotaRecord(line) {
  if (!line || !line.includes('"rate_limits"')) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const rl = obj?.payload?.rate_limits;
  if (!rl || typeof rl !== "object") return null;
  const key = parseTimestampKey(obj.timestamp);
  if (!key) return null;

  const extractWindow = (win) => {
    const used = parseFiniteNumber(win?.used_percent);
    if (used === null) return null;
    const resetsAt = parseFiniteNumber(win?.resets_at);
    return { used_percent: used, ...(resetsAt !== null ? { resets_at: resetsAt } : {}) };
  };
  const primary = extractWindow(rl.primary);
  const secondary = extractWindow(rl.secondary);
  const reached = typeof rl.rate_limit_reached_type === "string" && rl.rate_limit_reached_type
    ? rl.rate_limit_reached_type
    : null;
  if (!primary && !secondary && !reached) return null;

  return { timestamp: obj.timestamp, key, primary, secondary, reached };
}

function scanLatestQuotaInFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return { ok: false, record: null };
  }
  const chunkSize = 64 * 1024;
  const maxTrackedLineBytes = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(chunkSize);
  const decoder = new StringDecoder("utf8");
  let pendingChunks = [];
  let pendingLen = 0;
  let pendingHasRateLimits = false;
  let pendingTail = "";
  let skipLine = false;
  let best = null;
  let completed = false;

  const hasRateLimitsToken = (segment) => {
    if (pendingHasRateLimits) return true;
    const combined = pendingTail + segment;
    pendingTail = combined.slice(-16);
    if (combined.includes('"rate_limits"')) {
      pendingHasRateLimits = true;
      return true;
    }
    return false;
  };

  const finishLine = (tailSegment) => {
    if (!skipLine) {
      if (tailSegment) {
        hasRateLimitsToken(tailSegment);
        pendingChunks.push(tailSegment);
      }
      if (pendingHasRateLimits && pendingChunks.length > 0) {
        const line = pendingChunks.length === 1 ? pendingChunks[0] : pendingChunks.join("");
        const rec = extractRawQuotaRecord(line);
        if (rec && isNewerTimestamp(rec.key, best?.key)) best = rec;
      }
    }
    pendingChunks = [];
    pendingLen = 0;
    pendingHasRateLimits = false;
    pendingTail = "";
    skipLine = false;
  };

  const appendPartial = (segment) => {
    if (!segment || skipLine) return;
    hasRateLimitsToken(segment);
    pendingLen += segment.length;
    if (!pendingHasRateLimits && pendingLen > maxTrackedLineBytes) {
      pendingChunks = [];
      skipLine = true;
      return;
    }
    pendingChunks.push(segment);
  };

  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, chunkSize, null);
      if (bytesRead === 0) break;
      const text = decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      while (true) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) break;
        const segment = text.slice(start, nl).replace(/\r$/, "");
        finishLine(segment);
        start = nl + 1;
      }
      if (start < text.length) appendPartial(text.slice(start));
    }
    const tail = decoder.end();
    if (tail) appendPartial(tail);
    if (pendingChunks.length > 0 || skipLine) finishLine("");
    completed = true;
  } catch {
    completed = false;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors
    }
  }
  return { ok: completed, record: completed ? best : null };
}

const QUOTA_CACHE_VERSION = 2;

function isFullyQualifiedWindowsPath(value) {
  return typeof value === "string" && /^(?:[a-zA-Z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(value);
}

function getPrivateCacheDir() {
  if (IS_WIN) {
    const localAppData = isFullyQualifiedWindowsPath(process.env.LOCALAPPDATA)
      ? process.env.LOCALAPPDATA
      : path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "antigravity-codex");
  }
  const xdgCache = process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME)
    ? process.env.XDG_CACHE_HOME
    : path.join(os.homedir(), ".cache");
  return path.join(xdgCache, "antigravity-codex");
}

function getQuotaCachePath(sessionsDir) {
  const hash = crypto.createHash("sha256").update(path.resolve(sessionsDir)).digest("hex").slice(0, 16);
  return path.join(getPrivateCacheDir(), `quota-cache-${hash}.json`);
}

function loadQuotaCache(cachePath) {
  try {
    const st = fs.lstatSync(cachePath);
    if (!st.isFile()) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (parsed && parsed.version === QUOTA_CACHE_VERSION && parsed.files && typeof parsed.files === "object") {
      return parsed.files;
    }
  } catch {
    // Missing, non-regular, or corrupt cache; rebuild cleanly.
  }
  return {};
}

function saveQuotaCache(cachePath, files) {
  const dir = path.dirname(cachePath);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.quota-cache-${process.pid}-${nonce}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ version: QUOTA_CACHE_VERSION, files }),
      { encoding: "utf8", flag: "wx", mode: 0o600 }
    );
    fs.renameSync(tmpPath, cachePath);
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cache write; ignore read-only cache dir errors.
    }
  }
}

function windowResetAfterSnapshot(window, snapshotUnix, nowUnix) {
  const reset = parseFiniteNumber(window?.resets_at);
  return reset !== null && reset > 0 && reset <= nowUnix && (snapshotUnix === null || reset > snapshotUnix);
}

function evaluateQuotaRecord(record, sourceFile, nowUnix) {
  if (!record) return null;
  const snapshotMs = Date.parse(record.timestamp);
  const snapshotUnix = Number.isFinite(snapshotMs) ? Math.floor(snapshotMs / 1000) : null;
  const primary = remainingQuota(record.primary, nowUnix);
  const secondary = remainingQuota(record.secondary, nowUnix);
  const remaining = [primary, secondary].filter((value) => value !== null);

  let reached = typeof record.reached === "string" && record.reached ? record.reached : null;
  if ((reached === "primary" || reached === "secondary") && windowResetAfterSnapshot(record[reached], snapshotUnix, nowUnix)) {
    reached = null;
  } else if (reached === "rate_limit_reached") {
    const windows = [record.primary, record.secondary].filter(Boolean);
    const exhaustedWindows = windows.filter((win) => {
      const used = parseFiniteNumber(win?.used_percent);
      return used !== null && used >= 100;
    });
    if (
      exhaustedWindows.length > 0 &&
      exhaustedWindows.every((win) => windowResetAfterSnapshot(win, snapshotUnix, nowUnix)) &&
      remaining.every((value) => value > 0)
    ) {
      reached = null;
    }
  }
  if (remaining.length === 0 && !reached) return null;
  return {
    Timestamp: record.timestamp,
    MinRemainingPct: remaining.length ? Math.min(...remaining) : null,
    PrimaryRemPct: primary,
    SecondaryRemPct: secondary,
    RateLimitReached: reached,
    SourceFile: sourceFile,
  };
}

function getLatestCodexQuota() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const sessionsDir = path.join(codexHome, "sessions");
  const nowUnix = Math.floor(Date.now() / 1000);
  const cachePath = getQuotaCachePath(sessionsDir);
  const cachedFiles = loadQuotaCache(cachePath);
  const nextCache = {};
  let cacheDirty = false;
  let cachedCount = 0;

  let bestRecord = null;
  let bestSourceFile = "";

  for (const file of collectJsonlFiles(sessionsDir)) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    const key = path.resolve(file);
    const hit = cachedFiles[key];
    let record = null;
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
      record = hit.record;
      nextCache[key] = hit;
      cachedCount++;
    } else {
      const scanned = scanLatestQuotaInFile(file);
      if (scanned.ok) {
        record = scanned.record;
        nextCache[key] = { size: st.size, mtimeMs: st.mtimeMs, record };
        cachedCount++;
        cacheDirty = true;
      }
    }
    if (record && isNewerTimestamp(record.key, bestRecord?.key)) {
      bestRecord = record;
      bestSourceFile = path.basename(file);
    }
  }

  if (Object.keys(cachedFiles).length !== cachedCount) cacheDirty = true;
  if (cacheDirty && (cachedCount > 0 || Object.keys(cachedFiles).length > 0)) {
    saveQuotaCache(cachePath, nextCache);
  }

  return evaluateQuotaRecord(bestRecord, bestSourceFile, nowUnix);
}

function displayQuota(quota) {
  if (!quota) return null;
  const round = (value) => value === null ? null : Math.round(value * 100) / 100;
  return {
    ...quota,
    MinRemainingPct: round(quota.MinRemainingPct),
    PrimaryRemPct: round(quota.PrimaryRemPct),
    SecondaryRemPct: round(quota.SecondaryRemPct),
  };
}

function formatArgForLog(arg) {
  if (arg === "") return '""';
  if (!/[\s"']/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function formatLocalIso(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const tzOffsetMin = -date.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(tzOffsetMin);
  const tzH = pad(Math.floor(absMin / 60));
  const tzM = pad(absMin % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${tzH}:${tzM}`;
}

function buildEffectivePlan(mode, opts, passthrough) {
  let stdinPrompt = null;
  let resolvedPromptFile = "";
  if (opts.promptFile) {
    resolvedPromptFile = path.resolve(opts.promptFile);
    if (!fs.existsSync(resolvedPromptFile)) {
      throw new Error(`PromptFile not found: ${resolvedPromptFile}`);
    }
    stdinPrompt = fs.readFileSync(resolvedPromptFile, "utf8");
  }
  if (opts.prompt) {
    stdinPrompt = stdinPrompt ? `${stdinPrompt}\n\n${opts.prompt}` : opts.prompt;
  }

  const review = mode === "review";
  const args = review && passthrough.length === 0
    ? [{ name: "--uncommitted", args: ["--uncommitted"] }]
    : passthrough;
  const operands = args.filter((arg) => arg.positional !== undefined);
  const separator = args.findIndex((arg) => arg.name === "--");
  const first = operands[0];
  const firstBeforeSeparator = first && (separator === -1 || args.indexOf(first) < separator);
  const nativeSubcommand = !review && firstBeforeSeparator &&
    ["resume", "fork", "review", "help"].includes(first.positional) ? first.positional : null;
  const wrapperResume = opts.resumeLast || Boolean(opts.sessionId);
  if (wrapperResume && nativeSubcommand) {
    throw new Error("Use either --resume-last/--session-id or a native exec subcommand.");
  }
  const resume = wrapperResume || nativeSubcommand === "resume";
  const resumeLast = resume && (opts.resumeLast || args.some((arg) => arg.name === "--last"));
  const hasSessionOperand = (resume || nativeSubcommand === "fork") && !wrapperResume && !resumeLast;
  const prompts = operands.slice(Number(Boolean(nativeSubcommand)) + Number(hasSessionOperand));
  const hasStdinOperand = prompts.some((arg) => arg.positional === "-");

  if (mode === "do" && !opts.dryRun && stdinPrompt === null && args.length === 0) {
    throw new Error("Please provide --prompt, --prompt-file, or pass prompt/arguments for do.");
  }
  if (stdinPrompt !== null && prompts.some((arg) => arg.positional !== "-") &&
      (review || resume || nativeSubcommand === "fork" || nativeSubcommand === "review")) {
    throw new Error("A positional prompt conflicts with --prompt/--prompt-file in review, resume, or fork.");
  }

  const sandbox = opts.sandbox || (opts.readOnly ? "read-only" : mode === "do" ? "workspace-write" : "");
  const prefix = [review ? "review" : "exec"];
  const literalSession = opts.sessionId.startsWith("-");
  if (opts.workingDir) prefix.push(...forwardedValue("-C", opts.workingDir));
  if (sandbox) prefix.push("--sandbox", sandbox);
  if (wrapperResume) {
    prefix.push("resume");
    if (opts.resumeLast) prefix.push("--last");
    else if (!literalSession) prefix.push(opts.sessionId);
  }
  const execOptions = [];
  if (opts.worktree) execOptions.push("--worktree");
  if (opts.outputFile) execOptions.push(...forwardedValue("-o", opts.outputFile));
  const nativeContinuation = nativeSubcommand === "resume" || nativeSubcommand === "fork";
  if (!nativeContinuation) prefix.push(...execOptions);

  const scope = [];
  const codexArgs = [...prefix];
  const logArgs = [...prefix];
  // A session name beginning with "-" needs a native option terminator.
  const orderedArgs = literalSession
    ? [...args.filter((arg) => arg.name && arg.name !== "--"), { args: ["--", opts.sessionId] }, ...operands]
    : args;
  const translateReviewScopes = (review || nativeSubcommand === "review") && stdinPrompt !== null;
  for (const arg of orderedArgs) {
    if (translateReviewScopes) {
      if (arg.name === "--uncommitted") {
        scope.push("Review scope: all uncommitted changes (staged, unstaged, and untracked files via git status / git diff).");
        continue;
      }
      if (arg.name === "--base") {
        scope.push(`Review scope: changes against base branch '${arg.value}' (inspect via git diff ${arg.value}...HEAD).`);
        continue;
      }
      if (arg.name === "--commit") {
        scope.push(`Review scope: changes introduced by commit ${arg.value} (inspect via git show ${arg.value}).`);
        continue;
      }
    }
    // Top-level `codex review` rejects `-m`/`--model`; translate to `-c` config overrides.
    if (review && arg.name === "--model") {
      const translated = ["-c", `model=${JSON.stringify(arg.value)}`, "-c", `review_model=${JSON.stringify(arg.value)}`];
      codexArgs.push(...translated);
      logArgs.push(...translated);
      continue;
    }
    codexArgs.push(...arg.args);
    const redact = opts.redactPrompt && prompts.includes(arg) && arg.positional !== "-";
    logArgs.push(...(redact ? [redactedPrompt(arg.positional)] : arg.args));
    if (nativeContinuation && arg === first) {
      codexArgs.push(...execOptions);
      logArgs.push(...execOptions);
    }
  }
  if (stdinPrompt !== null) {
    if (scope.length) stdinPrompt = `${scope.join("\n")}\n\n${stdinPrompt}`;
    if (!hasStdinOperand && prompts.length === 0) {
      codexArgs.push("-");
      logArgs.push("-");
    }
  }

  const unquoteToml = (raw) => {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };
  const effectiveConfigEntries = [];
  for (const arg of orderedArgs) {
    if (review && arg.name === "--model") {
      effectiveConfigEntries.push({ key: "model", value: arg.value }, { key: "review_model", value: arg.value });
    } else if (arg.name === "--config") {
      const eq = arg.value.indexOf("=");
      if (eq !== -1) {
        effectiveConfigEntries.push({
          key: arg.value.slice(0, eq).trim(),
          value: unquoteToml(arg.value.slice(eq + 1)),
        });
      }
    }
  }
  const parseConfigOverride = (targetKey) => effectiveConfigEntries.filter((entry) => entry.key === targetKey).at(-1)?.value;
  const isReviewCommand = review || nativeSubcommand === "review";
  const explicitFlagModel = review ? undefined : args.filter((arg) => arg.name === "--model").at(-1)?.value;
  const configuredModel = isReviewCommand
    ? (parseConfigOverride("review_model") ?? parseConfigOverride("model"))
    : parseConfigOverride("model");
  const explicitModel = explicitFlagModel ?? configuredModel;
  const configuredEffort = parseConfigOverride("model_reasoning_effort");
  const json = args.some((arg) => arg.name === "--json");
  if (review && json) {
    throw new Error("--json is not supported by top-level codex review; use exec --json or exec review --json instead.");
  }
  const ephemeral = args.some((arg) => arg.name === "--ephemeral");
  return {
    codexArgs, logArgs, stdinPrompt, resolvedPromptFile, explicitModel, configuredEffort,
    positionalPrompts: prompts.map((arg) => arg.positional).filter((value) => value !== "-"),
    json,
    readOnly: review || (sandbox === "read-only" && !args.some((arg) =>
      ["--dangerously-bypass-approvals-and-sandbox", "--full-auto", "--approve-for-me"].includes(arg.name))),
    resumeLast,
    startupWrites: opts.worktree || args.some((arg) => arg.name === "--trust") || (nativeSubcommand === "fork" && !ephemeral),
    readsInheritedInput: stdinPrompt === null && (hasStdinOperand || (!review && !resume && !nativeSubcommand)),
    requiresInheritedPrompt: hasStdinOperand || prompts.length === 0,
  };
}

function redactedPrompt(prompt) {
  return `[redacted: ${Array.from(prompt).length} characters]`;
}

function forwardedValue(option, value) {
  return value.startsWith("-") ? [`${option}=${value}`] : [option, value];
}

const LIMIT_MESSAGES = [
  /\b429\s+Too Many Requests\b/i,
  /\bstatus(?:\s+code)?\s*[:=]?\s*429\b/i,
  /\b(?:rate_limit_exceeded|usage_limit_reached|insufficient_quota)\b/i,
  /\b(?:exceeded your current quota|rate limit (?:exceeded|reached)|hit your usage limit)\b/i,
];
const DIAGNOSTIC_PREFIX = /^(?:(?:error|fatal|api error|request failed|stream disconnected|failed to (?:connect|send|complete)|reconnecting)\b[^:]*:|(?:\S+\s+)?(?:ERROR|WARN)\s+[\w:]+:)/i;
const STANDALONE_LIMIT = /^(?:(?:unexpected\s+)?(?:HTTP(?:\/[\d.]+)?\s+)?(?:status\b|429\s+Too Many Requests\b)|(?:you(?:['’]ve| have)?\s+)?(?:exceeded your current quota|hit your usage limit)\b|(?:rate_limit_exceeded|usage_limit_reached|insufficient_quota|rate limit (?:exceeded|reached))\b)/i;
const TOOL_ACTIVITY = [
  /^(?:exec(?:\s|$)|apply[ _]patch\b|patch:|mcp:|collab:|web search:|\*\*\* Begin Patch\b|diff --git\b)/i,
  /^(?:tool(?:[ _]call|[ _]execution|\s+\S+)|function[ _]call|command[ _]execution|file[ _]change|shell command)\b/i,
  /^(?:(?:running|executing)\s+(?:command|tool)|(?:calling|called)\s+(?:a\s+)?tool|(?:mcp|hook)\s+(?:tool|call|running))\b/i,
  /^(?:files?\s+(?:update[ds]?|edits?|edited|editing|write|written|changes?)|(?:edited|wrote|created|deleted|modified)\s+files?)\b/i,
];
const SAFE_EVENT_TYPES = new Set(["thread.started", "turn.started", "turn.completed"]);
const SAFE_ITEM_TYPES = new Set(["agent_message", "reasoning", "todo_list"]);

function hasLimitMessage(value) {
  return typeof value === "string" && LIMIT_MESSAGES.some((pattern) => pattern.test(value));
}

function outputSignals(plan) {
  const signals = { rateLimited: false, sideEffects: false };
  const splitLines = (text) => text.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n").map((line) => line.trim());
  const posLines = plan.positionalPrompts.flatMap(splitLines);
  const stdinLines = plan.stdinPrompt !== null ? splitLines(plan.stdinPrompt) : [];
  const expectedPromptLines = posLines.length > 0 && stdinLines.length > 0
    ? [...posLines, "<stdin>", ...stdinLines, "</stdin>"]
    : posLines.length > 0
      ? posLines
      : stdinLines;
  let inPromptEcho = false;
  let echoIdx = 0;

  function inspectJson(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      signals.sideEffects = true;
      return;
    }
    if (event?.type === "error" || event?.type === "turn.failed") {
      const detail = event.error;
      if (Number(detail?.status ?? event.status) === 429 ||
          [event.message, event.code, detail, detail?.message, detail?.code].some(hasLimitMessage)) {
        signals.rateLimited = true;
      }
    } else if (typeof event?.type === "string" && event.type.startsWith("item.")) {
      if (!SAFE_ITEM_TYPES.has(event.item?.type)) signals.sideEffects = true;
    } else if (!SAFE_EVENT_TYPES.has(event?.type)) {
      signals.sideEffects = true;
    }
  }

  function inspectLine(raw, stderr) {
    const line = stripVTControlCharacters(raw).trim();
    if (!line) return;
    if (plan.json && !stderr) {
      inspectJson(line);
      return;
    }
    if (stderr && !inPromptEcho && line === "user") {
      inPromptEcho = true;
      echoIdx = 0;
      return;
    }
    if (stderr && inPromptEcho) {
      if (expectedPromptLines.length > 0) {
        while (echoIdx < expectedPromptLines.length && expectedPromptLines[echoIdx] === "") echoIdx++;
        if (echoIdx < expectedPromptLines.length && line === expectedPromptLines[echoIdx]) {
          echoIdx++;
          if (echoIdx >= expectedPromptLines.length) inPromptEcho = false;
          return;
        }
        inPromptEcho = false;
      } else {
        if (/^(?:mcp startup:|codex$|warning:|exec(?:\s|$))/i.test(line)) {
          inPromptEcho = false;
        } else {
          return;
        }
      }
    }
    if (TOOL_ACTIVITY.some((pattern) => pattern.test(line))) signals.sideEffects = true;
    // In the human-readable CLI, stdout carries the final agent message.
    if (stderr && (DIAGNOSTIC_PREFIX.test(line) || STANDALONE_LIMIT.test(line)) && hasLimitMessage(line)) {
      signals.rateLimited = true;
    }
  }

  function watch(input, output, stderr) {
    const decoder = new StringDecoder("utf8");
    let partial = "";
    let oversized = false;
    function forward(text, final = false) {
      if (text && !output.write(text) && !final) {
        input.pause();
        output.once("drain", () => input.resume());
      }
      const lines = (partial + text).split("\n");
      partial = lines.pop();
      for (const line of lines) {
        if (!oversized) inspectLine(line, stderr);
        oversized = false;
      }
      if (partial.length > 64 * 1024) {
        // A truncated event cannot establish that no tool ran.
        signals.sideEffects = true;
        partial = "";
        oversized = true;
      }
      if (final && !oversized) inspectLine(partial, stderr);
    }
    input.on("data", (buffer) => forward(decoder.write(buffer)));
    input.on("end", () => forward(decoder.end(), true));
  }

  return { signals, watch };
}

function invokeCodexOnce({ command, version, plan, selection, logTag, reason }) {
  return new Promise((resolve, reject) => {
    const { model, effort, tier } = selection;
    const { stdinPrompt, resolvedPromptFile, explicitModel, configuredEffort } = plan;
    const config = [];
    if (!explicitModel) config.push("-c", `model=${JSON.stringify(model)}`, "-c", `review_model=${JSON.stringify(model)}`);
    if (!explicitModel && !configuredEffort) config.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
    const [subcommand, ...args] = plan.codexArgs;
    const fullArgs = [subcommand, ...config, ...args];
    const logStream = plan.json ? process.stderr : process.stdout;
    const workDir = process.cwd();
    const startMs = Date.now();
    const logCommand = [command.file, ...command.args, subcommand, ...config, ...plan.logArgs.slice(1)];
    const headerLines = [
      `================ [${logTag}] INVOCATION ================`,
      `Timestamp : ${formatLocalIso(new Date(startMs))}`,
      `WorkDir   : ${workDir}`,
      `Binary    : ${command.binary} (${version})`,
      `Model     : ${model} (effort=${effort ?? "Codex configuration"}, tier=${tier})`,
      `Quota     : ${reason}`,
      `Command   : ${logCommand.map(formatArgForLog).join(" ")}`,
    ];
    if (resolvedPromptFile) headerLines.push(`PromptFile: ${resolvedPromptFile}`);
    headerLines.push(`---------------- [${logTag}] LIVE OUTPUT ---------------`);
    logStream.write(`${headerLines.join("\n")}\n`);

    // Do not pass windowsHide: true here: on Windows it detaches from the parent UTF-8 (65001)
    // console so nested pwsh/tool subprocesses fall back to the OEM codepage (e.g. CP936) and mojibake UTF-8.
    const child = spawn(command.file, [...command.args, ...fullArgs], {
      cwd: workDir,
      stdio: [stdinPrompt !== null ? "pipe" : "inherit", "pipe", "pipe"],
      env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8", ...process.env },
    });
    const { signals, watch } = outputSignals(plan);
    watch(child.stdout, process.stdout, false);
    watch(child.stderr, process.stderr, true);

    child.on("error", reject);
    child.on("close", (code) => {
      const exitCode = code ?? 1;
      const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);
      logStream.write(
        `\n================ [${logTag}] FINISHED (exit=${exitCode}, elapsed=${elapsedSec}s) ================\n`
      );
      resolve({ exitCode, ...signals });
    });

    if (stdinPrompt !== null) {
      child.stdin.on("error", () => {
        // Codex can close stdin early, for example when displaying --help.
      });
      child.stdin.end(stdinPrompt, "utf8");
    }
  });
}

function canReplayInput(plan) {
  if (!plan.readsInheritedInput) return true;
  if (plan.requiresInheritedPrompt) return false;
  try {
    // Exec can append redirected stdin even when it receives a positional prompt.
    return fs.fstatSync(0).isCharacterDevice();
  } catch {
    return false;
  }
}

async function main() {
  const { mode, opts, passthrough } = parseCliArgs(process.argv.slice(2));
  if (opts.showHelp) {
    printUsage();
    return;
  }

  const plan = buildEffectivePlan(mode, opts, passthrough);
  const command = resolveCodexBinary();
  const version = getCodexVersion(command);
  const snapshot = getLatestCodexQuota();
  const quota = displayQuota(snapshot);

  const belowThreshold = snapshot?.MinRemainingPct != null && snapshot.MinRemainingPct < opts.threshold;
  const useLowQuota = Boolean(snapshot?.RateLimitReached || belowThreshold);
  let reason = "No active rate-limit snapshot found; defaulting to high-quota model.";
  if (snapshot?.RateLimitReached) {
    reason = `Active rate limit: ${snapshot.RateLimitReached}.`;
  } else if (quota) {
    reason = `Remaining quota is ${belowThreshold ? "below" : "at or above"} the ${opts.threshold}% threshold (rounded: ${quota.MinRemainingPct}%, primary=${quota.PrimaryRemPct}%, secondary=${quota.SecondaryRemPct}%).`;
  }
  if (plan.explicitModel) reason += " Using explicitly selected model.";

  const selection = {
    model: plan.explicitModel || (useLowQuota ? opts.lowModel : opts.highModel),
    effort: plan.configuredEffort ?? (plan.explicitModel ? null : useLowQuota ? opts.lowEffort : opts.highEffort),
    tier: plan.explicitModel ? "explicit-model" : useLowQuota ? "low-quota" : "high-quota",
  };
  if (opts.dryRun) {
    const payload = {
      Platform: `${process.platform}-${process.arch}`,
      CodexBinary: command.binary,
      CodexVersion: version,
      Tier: selection.tier,
      Model: selection.model,
      ReasoningEffort: selection.effort,
      ThresholdPct: opts.threshold,
      Quota: quota,
      Reason: reason,
      PlannedArgs: plan.logArgs,
      HasStdinPrompt: plan.stdinPrompt !== null,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  const logTag = `codex-${plan.codexArgs[0]}`;
  const invoke = (selected) => invokeCodexOnce({
    command, version, plan, selection: selected, logTag, reason,
  });
  const warnIfPartial = (result) => {
    const unsafe = plan.startupWrites || (!plan.readOnly && (result.sideEffects || plan.resumeLast));
    if (result.exitCode !== 0 && result.rateLimited && unsafe) {
      process.stderr.write(`[${logTag}] 可能已产生部分改动，请先检查 git status / git diff 后决定是否继续\n`);
    }
    return unsafe;
  };

  let result = await invoke(selection);
  const unsafe = warnIfPartial(result);
  if (result.exitCode !== 0 && result.rateLimited && !unsafe && !useLowQuota && !plan.explicitModel) {
    if (canReplayInput(plan)) {
      process.stderr.write(
        `[${logTag}] Primary model ${selection.model} hit quota/rate limit; retrying with ${opts.lowModel} (${opts.lowEffort})...\n`
      );
      result = await invoke({
        model: opts.lowModel,
        effort: plan.configuredEffort ?? opts.lowEffort,
        tier: "fallback-low-quota",
      });
      warnIfPartial(result);
    } else {
      process.stderr.write(`[${logTag}] The inherited stdin prompt cannot be replayed automatically.\n`);
    }
  }

  process.exitCode = result.exitCode;
}

if (process.argv[1] && fs.existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[codex] Error: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
