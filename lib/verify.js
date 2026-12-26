import { spawn } from "node:child_process";
import { killProcessGroup, normalisePath } from "./util.js";

/** Verification: runs a job's executable done conditions in its worktree and condenses failures. */

const COMMAND_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_LIMIT = 1024 * 1024;

/** Backticked fragments of each step's done-when, else test_cmd, else none. */
export function verifyCommands(doneWhen, testCmd) {
  const backticked = doneWhen.flatMap((text) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim())).filter(Boolean);
  return backticked.length ? backticked : testCmd ? [testCmd] : [];
}

/** Every string the ruleset must allow for one check command. */
export function checkAllows(cmd) {
  const out = [];
  const add = (s) => {
    const value = s.trim();
    if (value && !out.includes(value)) out.push(value);
  };
  add(cmd);
  for (const segment of cmd.split(/&&|\|\||;|\|/)) {
    add(segment);
    const stripped = segment.trim().replace(/^(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").trim();
    if (stripped) add(stripped);
  }
  return out;
}

export async function runVerify(cwd, cmds, onStart, signal) {
  const runs = [];
  for (const cmd of cmds) {
    if (signal?.aborted) break;
    onStart(cmd);
    const run = await runOne(cwd, cmd, signal);
    runs.push(run);
    if (!run.ok) break;
  }
  return runs;
}

function runOne(cwd, cmd, signal) {
  const started = Date.now();
  return new Promise((resolve) => {
    const env = { ...process.env, CI: "1", FORCE_COLOR: "0" };
    const child = spawn(cmd, { shell: true, cwd, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    const killGroup = () => killProcessGroup(child.pid, "SIGKILL");
    let output = "";
    let code = null;
    let exitSignal = null;
    const collect = (chunk) => (output = (output + chunk).slice(-OUTPUT_LIMIT));
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const timer = setTimeout(() => {
      output += `\n(cheapag: stopped after ${COMMAND_TIMEOUT_MS / 60_000} min)`;
      killGroup();
    }, COMMAND_TIMEOUT_MS);
    const halt = () => {
      output += "\n(cheapag: stopped, job cap or cancel)";
      killGroup();
    };
    signal?.addEventListener("abort", halt, { once: true });
    child.on("exit", (exitCode, exitSignalValue) => {
      code = exitCode;
      exitSignal = exitSignalValue;
      killGroup();
    });
    child.on("close", () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", halt);
      resolve({ cmd, ok: code === 0 && !signal?.aborted, ms: Date.now() - started, output, code, signal: exitSignal });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", halt);
      resolve({ cmd, ok: false, ms: Date.now() - started, output: err.message, code: null, signal: null });
    });
  });
}

const ENV_OUTPUT = /command not found|dyld|Abort trap|is not recognized as an internal or external command|cannot execute binary|No such file or directory: .*\b(node|npx|python3?|pytest|go|cargo)\b/i;

export function envFailure(run) {
  if (run.ok || /\(cheapag: stopped/.test(run.output)) return undefined;
  if (run.signal) return `signal ${run.signal}`;
  if (run.code === 127) return "exit 127: command not found";
  if (run.code === 134) return "exit 134 (dyld abort)";
  const match = run.output.match(ENV_OUTPUT);
  return match ? `exit ${run.code ?? "?"}: ${match[0].trim()}` : undefined;
}

const MARKER = /✗|✘|×|\bFAIL\b|Error:|error TS\d+|AssertionError|Traceback|panicked|^E\s{2,}/;
const DETAIL = /expected|received|\bgot\b|\bwant\b|^\s*[-+] /i;
const FRAME = /^\s*(at |File ")|\.(ts|tsx|js|mjs|cjs|py|go|rs):\d+/;
const NOISE = /^\s*(✓|√|PASS\b|ok\b)|^\s*(Tests?|Test Files|Suites?)\b.*\bpassed\b|^\s*[.·•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]+$/;
const MAX_FAILURES = 3;
const MAX_LINES = 25;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const clip = (line) => (line.length <= 200 ? line : `${line.slice(0, 120)} … ${line.slice(-77)}`);

export function errorTail(run, root) {
  const rootRe = [root, normalisePath(root)].map(escapeRe).join("|");
  const lines = run.output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(new RegExp(`(?:${rootRe})[\\\\/]([^\\s:'"\\[\\]()]*)`, "g"), (_, rest) => rest.replace(/\\/g, "/"))
    .split(/\r?\n/)
    .map((l) => l.replace(/\t/g, "  ").trimEnd())
    .filter((l) => l.trim() && (MARKER.test(l) || !NOISE.test(l)));

  const failures = [];
  for (let i = 0; i < lines.length; i++) {
    if (!MARKER.test(lines[i])) continue;
    const block = [lines[i].trim()];
    let frame = false;
    let j = i + 1;
    if (j < lines.length && MARKER.test(lines[j]) && block[0].length + lines[j].length < 400 && /^\s*(FAIL|✗|×)/.test(lines[i]) && /Error/.test(lines[j])) {
      block.push(`  ${lines[j].trim()}`);
      j++;
    }
    for (; j < lines.length && j <= i + 12 && !MARKER.test(lines[j]); j++) {
      if (DETAIL.test(lines[j]) && block.length < 5) block.push(`  ${lines[j].trim()}`);
      else if (!frame && FRAME.test(lines[j]) && !/node_modules|node:internal|site-packages/.test(lines[j])) {
        block.push(`  ${lines[j].trim()}`);
        frame = true;
      }
    }
    i = Math.max(i, j - 1);
    const key = block[0].replace(/\d+/g, "#");
    const same = failures.find((f) => f.key === key);
    if (same) same.count++;
    else failures.push({ key, lines: block, count: 1 });
  }

  const body = failures.length
    ? failures.slice(0, MAX_FAILURES).flatMap((f) => [f.count > 1 ? `${f.lines[0]} (×${f.count})` : f.lines[0], ...f.lines.slice(1)])
    : lines.slice(-(MAX_LINES - 1));
  return [`\`${run.cmd}\``, ...body.slice(0, MAX_LINES - 1).map((l) => clip(`  ${l}`))];
}

export const sameFailure = (a, b) => a.join("\n").replace(/\d+/g, "#") === b.join("\n").replace(/\d+/g, "#");
