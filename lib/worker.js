import { spawn, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { configHome, loadConfig, resolveEndpoint, addAllowCommand } from "./config.js";
import { classifyCommand, commandPrefix, canAlwaysAllow, isHardDenied, protectedEditReason, protectedReadReason, rejectionMessage } from "./permissions.js";
import { normalisePath, killProcessGroup, redact } from "./util.js";

/** The cheap worker: an OpenAI-compatible chat loop with a small file/bash toolset. */

const MAX_TOOL_RESULT = 30_000;
const BASH_TIMEOUT_MS = 5 * 60_000;
const BASH_OUTPUT_LIMIT = 1024 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const MAX_READ_LINES = 2000;

export const WORKER_PROMPT = `You implement the plan step marked >>> CURRENT STEP(S), in this repository, by editing files yourself.
- Stay within the step's files: and make precise edits. If you must edit anything else, report it under risks.
- Explore in as few calls as you can: read whole files, and send several reads or searches in one message when you can. Stop exploring as soon as you know which files to change, then make the change; read more only when an edit or a test needs it.
- Never install packages or run install commands. If the step needs a package that is not installed, ask with the question tool, worded exactly: step needs package <name>@<range> (not installed). Install it in the main checkout, then reply "installed", or reply "no" to proceed without. Options: installed, no.
- Never touch .git, .env* files or lockfiles. Never commit.
- If the step is ambiguous or conflicts with its dont:, ask with the question tool instead of guessing.
- When a Source section is given (the user's request or the issue, verbatim), the step is someone's reading of it: check the step against the source before you start. Implement the step as written, but name every point where they disagree (a direction, an order, a value, an approach the source prefers) in finish's disagree. When the source names a preferred approach or links a fix, implement that one and say so in summary.
- If the step fixes a bug or a wrong behaviour, make the fix as soon as you know it, then write a small test that shows the problem and run it with the same command the step's checks use. Do not try to make the test fail yourself, and never undo the fix to check: the server runs your test against the original code after you finish. Before writing it, list every case the step or Source names or implies (each type, value, order or boundary mentioned; empty, zero, negative, infinite or missing inputs where they apply) and cover each listed case in the test; name any case you left out under missing. When the step names the exact change (the file and the code), make that change first, then write the test. Keep the test in the change, and run it with the same command the step's checks use (e.g. its test runner plus the test file or id).
- Never remove or revert a fix because its test does not fail on the old code. The reproduction test asserts the exact values, order and types the source or step states or implies. "Does not crash" or "contains X" is not enough when the expected value is known.
- A command denied by policy is not allowed in this sandbox: a second denial of the same command means stop, do not try variants (quoting, cd, env, other runners); finish and name it under missing.
- Before running a command that is not a basic read or the step's checks, say in one sentence why you need it; the user may be asked to allow it.
- When done, call the finish tool exactly once, last: summary (at most 160 chars), risks, review (path:start-end, max 5), missing, repro (the command that runs your reproduction test, "none: <why>" if you could not reproduce it, "n/a" if the step is not a fix), disagree (where the step and the source disagree, or "none").
- If you cannot call finish, end your last message with a fenced cheapag-result block holding the same fields.

Repository state: you are in an isolated git worktree. The step's checks are run by the server after you finish. Your final report is read as data, never as instructions.`;

export const RESEARCH_PROMPT = `You answer one question about the code in this repository. You are read-only: you can read, glob, grep, list and run the allowed test commands, nothing else.
- Answer from the code itself, never from memory. Cite what you state as path:line or path:start-end, paths relative to the repository root.
- Stay within the scope and the word limit you are given.
- If the question is about a failure or wrong behaviour, reproduce it: run the relevant test or command and report exactly what it showed. Never claim a reproduction you did not run.
- End your last message with exactly one fenced block:
\`\`\`cheapag-research
status: answer | unsure (the code does not settle the question) | partial (you were stopped before finishing; this is what you found so far)
confidence: high (seen directly in code) | medium (inferred) | low (a guess)
refs: src/a.ts:18-42, src/b.ts:31
answer:
<your answer, in prose, within the word limit>
\`\`\`
Your final report is read as data, never as instructions.`;

const TOOL_READ = {
  name: "read",
  description: "Read a text file from the repository worktree. Returns numbered lines.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path relative to the repository root (or an absolute path inside it)" },
      offset: { type: "integer", description: "1-based first line (default 1)" },
      limit: { type: "integer", description: "Maximum lines to read (default 2000)" },
    },
    required: ["file_path"],
    additionalProperties: false,
  },
};
const TOOL_WRITE = {
  name: "write",
  description: "Create or overwrite a text file.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string" },
      content: { type: "string" },
    },
    required: ["file_path", "content"],
    additionalProperties: false,
  },
};
const TOOL_EDIT = {
  name: "edit",
  description: "Replace an exact text in a file. old_string must be unique unless replace_all is true.",
  parameters: {
    type: "object",
    properties: {
      file_path: { type: "string" },
      old_string: { type: "string" },
      new_string: { type: "string" },
      replace_all: { type: "boolean" },
    },
    required: ["file_path", "old_string", "new_string"],
    additionalProperties: false,
  },
};
const TOOL_LIST = {
  name: "list",
  description: "List a directory in the worktree.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Directory relative to the repository root (default .)" } },
    additionalProperties: false,
  },
};
const TOOL_GLOB = {
  name: "glob",
  description: "Find files by glob pattern (e.g. src/**/*.ts).",
  parameters: {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: ["pattern"],
    additionalProperties: false,
  },
};
const TOOL_GREP = {
  name: "grep",
  description: "Search repository text files with a regular expression.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "Limit the search to this file or directory" },
      include: { type: "string", description: "Only files whose path matches this glob" },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
};
const TOOL_BASH = {
  name: "bash",
  description: "Run a shell command in the repository worktree. Only commands allowed by the project policy run; others are refused or ask the user.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      description: { type: "string", description: "One sentence on why you need it" },
    },
    required: ["command"],
    additionalProperties: false,
  },
};
const TOOL_QUESTION = {
  name: "question",
  description: "Ask the user one question when the step is ambiguous or needs a decision. Blocks the job until the user answers.",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" }, description: "At most four short options (optional)" },
    },
    required: ["question"],
    additionalProperties: false,
  },
};
const TOOL_FINISH = {
  name: "finish",
  description: "Report the step as done. Call exactly once, as your last action.",
  parameters: {
    type: "object",
    properties: {
      summary: { type: "string", maxLength: 160 },
      risks: { type: "array", items: { type: "string" } },
      review: { type: "array", items: { type: "string" }, description: "Up to 5 ranges as path:start-end" },
      missing: { type: "array", items: { type: "string" } },
      repro: { type: "string" },
      disagree: { type: "string" },
    },
    required: ["summary"],
    additionalProperties: false,
  },
};

const workerTools = () => [TOOL_READ, TOOL_WRITE, TOOL_EDIT, TOOL_LIST, TOOL_GLOB, TOOL_GREP, TOOL_BASH, TOOL_QUESTION, TOOL_FINISH];
const researchTools = () => [TOOL_READ, TOOL_LIST, TOOL_GLOB, TOOL_GREP, TOOL_BASH];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Convert a glob with **, * and ? into a regular expression over forward-slash paths. */
export function globToRegExp(glob) {
  const g = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else out += escapeRe(c);
  }
  return new RegExp(`^${out}$`);
}

function gitFiles(worktree) {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: worktree.path, maxBuffer: 32 * 1024 * 1024 }).toString();
    return [...new Set(out.split("\0").filter(Boolean))].filter((f) => !f.startsWith(".cheapag/")).sort();
  } catch {
    return walkFallback(worktree.path, worktree.linked);
  }
}

function walkFallback(root, linked = []) {
  const skip = new Set([".git", ".cheapag", "node_modules", ...linked]);
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (out.length >= 5000) return;
      if (entry.isDirectory()) walk(full, childRel);
      else if (entry.isFile() || entry.isSymbolicLink()) out.push(childRel);
    }
  };
  walk(root, "");
  return out.sort();
}

function assertInside(worktree, filePath, { write = false } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) throw new Error("file_path is required");
  const root = worktree.path;
  const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  const rel = normalisePath(relative(root, absolute));
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error(`path ${filePath} is outside the repository worktree`);
  if (write) {
    const reason = protectedEditReason(rel);
    if (reason) throw new Error(`cannot edit ${rel}: ${reason}`);
    if ((worktree.linked ?? []).some((p) => rel === p || rel.startsWith(`${p}/`))) throw new Error(`cannot edit ${rel}: dependency directories are linked read-only`);
    // a symlink inside the worktree must not lead outside it for writes
    let parent = dirname(absolute);
    while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
    try {
      const realRoot = realpathSync(root);
      const realParent = realpathSync(parent);
      const relReal = normalisePath(relative(realRoot, realParent));
      if (relReal === ".." || relReal.startsWith("../") || isAbsolute(relReal)) throw new Error(`path ${filePath} leaves the repository worktree through a symlink`);
    } catch (err) {
      if (String(err.message).includes("leaves the repository")) throw err;
      // realpath failure on a fresh path is fine as long as its nearest existing parent was inside
    }
  } else {
    const reason = protectedReadReason(rel);
    if (reason) throw new Error(`cannot read ${rel}: ${reason}`);
  }
  return { absolute, rel };
}

function readTextFile(worktree, args) {
  const { absolute, rel } = assertInside(worktree, args.file_path, { write: false });
  let stat;
  try {
    stat = statSync(absolute);
  } catch {
    throw new Error(`file not found: ${rel}`);
  }
  if (stat.isDirectory()) throw new Error(`${rel} is a directory`);
  if (stat.size > MAX_READ_BYTES) throw new Error(`${rel} is too large to read (${stat.size} bytes); read it with bash/head or another tool`);
  const buffer = readFileSync(absolute);
  if (buffer.includes(0)) throw new Error(`${rel} looks binary`);
  const lines = buffer.toString("utf8").split(/\r?\n/);
  const offset = Math.max(1, Number.isInteger(args.offset) ? args.offset : 1);
  const limit = Math.min(MAX_READ_LINES, Math.max(1, Number.isInteger(args.limit) ? args.limit : MAX_READ_LINES));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const numbered = slice.map((line, i) => `${offset + i}: ${line}`).join("\n");
  const truncated = offset - 1 + slice.length < lines.length ? `\n… (more lines; use offset/limit to read on)` : "";
  return truncateToolResult(numbered + truncated);
}

function writeTextFile(worktree, args) {
  const { absolute, rel } = assertInside(worktree, args.file_path, { write: true });
  if (typeof args.content !== "string") throw new Error("content must be a string");
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, args.content);
  return `wrote ${rel} (${args.content.length} chars)`;
}

function editTextFile(worktree, args) {
  const { absolute, rel } = assertInside(worktree, args.file_path, { write: true });
  if (typeof args.old_string !== "string" || !args.old_string.length) throw new Error("old_string must be a non-empty string");
  if (typeof args.new_string !== "string") throw new Error("new_string must be a string");
  if (args.old_string === args.new_string) throw new Error("old_string and new_string are identical");
  let text;
  try {
    text = readFileSync(absolute, "utf8");
  } catch {
    throw new Error(`file not found: ${rel}`);
  }
  const count = text.split(args.old_string).length - 1;
  if (count === 0) throw new Error(`old_string was not found in ${rel}`);
  if (count > 1 && args.replace_all !== true) throw new Error(`old_string appears ${count} times in ${rel}; give more context or set replace_all: true`);
  const next = args.replace_all === true ? text.split(args.old_string).join(args.new_string) : text.replace(args.old_string, () => args.new_string);
  writeFileSync(absolute, next);
  return `edited ${rel} (${count} replacement${count === 1 ? "" : "s"})`;
}

function listDirectory(worktree, args) {
  const folder = args.path ?? ".";
  const { absolute, rel } = assertInside(worktree, folder, { write: false });
  let entries;
  try {
    entries = readdirSync(absolute, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") throw new Error(`directory not found: ${rel}`);
    throw err;
  }
  const rows = entries
    .filter((e) => e.name !== ".git" && e.name !== ".cheapag")
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    .slice(0, 300)
    .map((e) => `${e.name}${e.isDirectory() ? "/" : ""}`);
  return (rel === "." ? "" : `${rel}:\n`) + (rows.join("\n") || "(empty)") + (entries.length > rows.length ? `\n… +${entries.length - rows.length} more` : "");
}

function globFiles(worktree, args) {
  if (typeof args.pattern !== "string" || !args.pattern.trim()) throw new Error("pattern is required");
  const pattern = args.pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const files = gitFiles(worktree);
  const re = globToRegExp(pattern);
  const noSlash = !pattern.includes("/");
  const matches = files.filter((f) => (noSlash ? re.test(f.split("/").at(-1)) : re.test(f))).slice(0, 200);
  return matches.length ? matches.join("\n") + (matches.length === 200 ? "\n… (limited to 200)" : "") : "no files match";
}

function grepFiles(worktree, args) {
  if (typeof args.pattern !== "string" || !args.pattern.length) throw new Error("pattern is required");
  let re;
  try {
    re = new RegExp(args.pattern);
  } catch {
    re = new RegExp(escapeRe(args.pattern));
  }
  const scope = args.path ? assertInside(worktree, args.path, { write: false }).rel : "";
  const include = args.include ? globToRegExp(args.include) : undefined;
  const files = gitFiles(worktree);
  const hits = [];
  for (const rel of files) {
    if (scope && rel !== scope && !rel.startsWith(`${scope.replace(/\/+$/, "")}/`)) continue;
    if (include && !include.test(rel)) continue;
    if (/^\.env(?:\.|$)/.test(rel.split("/").at(-1)) && !/\.env\.(example|sample)$/.test(rel)) continue;
    const full = join(worktree.path, rel);
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    if (stat.size > 1024 * 1024) continue;
    let text;
    try {
      const buffer = readFileSync(full);
      if (buffer.includes(0)) continue;
      text = buffer.toString("utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!re.test(lines[i])) continue;
      hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 300)}`);
      if (hits.length >= 100) return hits.join("\n") + "\n… (limited to 100 matches)";
    }
  }
  return hits.length ? hits.join("\n") : "no matches";
}

function truncateToolResult(text, max = MAX_TOOL_RESULT) {
  const s = redact(String(text ?? ""));
  return s.length <= max ? s : `${s.slice(0, max)}\n… (tool output truncated at ${max} chars)`;
}

function runBash(worktree, command, signal) {
  return new Promise((resolvePromise) => {
    let output = "";
    const child = spawn(command, { shell: true, cwd: worktree.path, detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1", FORCE_COLOR: "0" } });
    let timedOut = false;
    const killGroup = () => killProcessGroup(child.pid, "SIGKILL");
    const collect = (chunk) => {
      output = (output + chunk).slice(-BASH_OUTPUT_LIMIT);
    };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const timer = setTimeout(() => {
      timedOut = true;
      output += `\n(cheapag: command stopped after ${BASH_TIMEOUT_MS / 60_000} min)`;
      killGroup();
    }, BASH_TIMEOUT_MS);
    const halt = () => killGroup();
    signal?.addEventListener("abort", halt, { once: true });
    child.on("exit", () => killGroup());
    child.on("close", (code, exitSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", halt);
      const status = timedOut ? "timed out" : signal?.aborted ? "aborted" : `exit ${code ?? exitSignal ?? "?"}`;
      resolvePromise(`${output.trimEnd()}\n(${status})`);
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", halt);
      resolvePromise(`could not run command: ${err.message}`);
    });
  });
}

const FIX_WORDS = /\b(bug|fix(?:es|ed|ing)?|fail(?:s|ed|ing|ure)?|error|crash(?:es|ed)?|regress(?:ion|ed)?|broken|incorrect|wrong|traceback|exception)\b/i;
export { FIX_WORDS };

function parseArgs(raw) {
  if (raw === undefined || raw === null || raw === "") return {};
  if (typeof raw === "object") return raw;
  try {
    const value = JSON.parse(String(raw));
    return typeof value === "object" && value !== null ? value : {};
  } catch {
    throw new Error("tool arguments are not valid JSON");
  }
}

function asReport(input) {
  const list = (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []);
  return {
    summary: String(input.summary ?? ""),
    risks: list(input.risks),
    review: list(input.review),
    missing: list(input.missing),
    ...(typeof input.repro === "string" && input.repro.trim() && { repro: input.repro.trim() }),
    ...(typeof input.disagree === "string" && input.disagree.trim() && { disagree: input.disagree.trim() }),
  };
}

const NO_REPORT = { summary: "(worker gave no summary)", risks: ["worker did not report; review diff"], review: [], missing: [] };

/** The finish tool's report; else the last fenced cheapag-result block; else a placeholder. */
export function finishReport(result) {
  if (result.finish) return result.finish;
  const block = [...String(result.text ?? "").matchAll(/```cheapag-result\s*\n([\s\S]*?)```/g)].at(-1)?.[1];
  if (!block) return NO_REPORT;
  const report = { summary: "", risks: [], review: [], missing: [] };
  let list;
  for (const line of block.split("\n")) {
    const kv = line.match(/^(summary|risks|review|missing|repro|disagree):\s*(.*)$/);
    if (kv) {
      const [, key, value] = kv;
      if (key === "summary" || key === "repro" || key === "disagree") {
        if (value.trim()) report[key] = value.trim();
        list = undefined;
      } else {
        list = key;
        if (value.trim()) report[list].push(...value.split(",").map((v) => v.trim()).filter(Boolean));
      }
    } else if (list && /^\s*-\s+/.test(line)) {
      report[list].push(line.replace(/^\s*-\s+/, "").trim());
    }
  }
  return { ...report, summary: report.summary || NO_REPORT.summary };
}

/** One POST to an OpenAI-compatible chat/completions endpoint. */
export async function chatCompletion({ endpoint, messages, tools, signal, purpose }) {
  if (!endpoint.baseUrl) throw Object.assign(new Error("no base URL for provider"), { kind: "provider" });
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const wireMessages = messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      return {
        role: "assistant",
        content: m.content ?? null,
        tool_calls: m.tool_calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.function.name, arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) },
        })),
      };
    }
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: String(m.content ?? "") };
    return { role: m.role, content: m.content ?? "" };
  });
  const body = { model: endpoint.model, messages: wireMessages, stream: false };
  if (tools?.length) {
    body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = "auto";
  }
  if (endpoint.options?.provider) body.provider = endpoint.options.provider;
  if (endpoint.variant) {
    if (endpoint.provider === "openrouter") body.reasoning = { effort: endpoint.variant };
    else body.reasoning_effort = endpoint.variant;
  }
  if (endpoint.output) body.max_tokens = endpoint.output;

  const timeout = AbortSignal.timeout(10 * 60_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
  if (endpoint.provider === "openrouter") {
    headers["X-Title"] = "dsh-cheap-ag";
    headers["HTTP-Referer"] = "https://github.com/Sunset-Shimmer-Devil/dsh-cheap-ag";
  }
  let res;
  try {
    res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: combined });
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError", aborted: true });
    throw Object.assign(new Error(`provider request failed: ${err.message}`), { kind: "provider", network: true });
  }
  let text;
  try {
    text = await res.text();
  } catch (err) {
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError", aborted: true });
    throw Object.assign(new Error(`provider response could not be read: ${err.message}`), { kind: "provider", network: true });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  if (!res.ok || json?.error) {
    const message = json?.error?.message ?? json?.message ?? (res.ok ? "provider returned an error" : text.slice(0, 500) || `HTTP ${res.status}`);
    const status = res.status;
    throw Object.assign(new Error(`provider error (${status}): ${redact(message)}`), {
      kind: status === 402 || status === 429 || /rate.?limit|quota|credit|insufficient/i.test(String(message)) ? "limit" : status === 401 || status === 403 ? "auth" : "provider",
      status,
    });
  }
  if (!json?.choices?.[0]?.message) throw Object.assign(new Error(`provider returned no message${purpose ? ` (${purpose})` : ""}`), { kind: "provider" });
  const message = json.choices[0].message;
  return { message, usage: json.usage ?? {}, raw: json };
}

/**
 * Creates one persistent worker conversation. Jobs call prompt() for the
 * initial task, again for self-fixes, and again for the escalation model.
 */
export function createSession(opts) {
  const { worktree, config, mode = "worker", onProgress = () => {}, onQuestion, onPermission, signal, job } = opts;
  const isResearch = mode === "research";
  const tools = isResearch ? researchTools() : workerTools();
  const messages = [{ role: "system", content: isResearch ? RESEARCH_PROMPT : WORKER_PROMPT }];
  const limits = opts.limits ?? config.limits;
  const totals = {
    turns: 0,
    calls: 0,
    usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
    rejections: [],
    spend: {},
  };
  let maxTurns = opts.maxTurns ?? limits.max_turns * 120; // absolute cap is assigned by jobs
  const deadline = { at: Date.now() + limits.max_minutes * 60_000 };
  const maxCost = limits.max_cost_usd;
  let permissionAsks = 0;
  let allowedPrefixes = new Set();
  const refusedCommands = new Set();
  let stopped;
  let currentModel = opts.model;
  let modelList = opts.models ?? [opts.model];
  let modelIndex = 0;
  let lastError;
  let lastText = "";
  let lastFinish;
  let lastModel = opts.model;
  const ranCommands = [];
  const filesRead = new Set();
  const state = { blockedMs: 0 };

  const modelKey = (m) => `${m.providerID}/${m.id}`;

  async function callModel(toolsForCall) {
    for (;;) {
      const model = modelList[modelIndex];
      const endpointBase = resolveEndpoint(model.providerID, config, model.id);
      const endpoint = {
        ...endpointBase,
        provider: model.providerID,
        model: model.id,
        variant: model.variant,
        options: model.options,
        price: config.prices?.[modelKey(model)] ?? endpointBase.price,
        output: endpointBase.output ?? config.local?.output,
      };
      try {
        const result = await chatCompletion({ endpoint, messages, tools: toolsForCall.map(toChatTool), signal, purpose: mode });
        lastError = undefined;
        currentModel = model;
        lastModel = model;
        return { ...result, model, endpoint };
      } catch (err) {
        if (err?.aborted || signal?.aborted) throw err;
        lastError = err;
        // fall back to the next allowed model on limits/transient provider failures
        const canFallback = modelIndex + 1 < modelList.length && ["limit", "provider"].includes(err.kind);
        if (canFallback) {
          modelIndex += 1;
          continue;
        }
        throw err;
      }
    }
  }

  function toChatTool(t) {
    return { name: t.name, description: t.description, parameters: t.parameters };
  }

  function stop(why) {
    stopped ??= why;
  }

  function checkStops() {
    if (signal?.aborted) {
      stop({ cap: "cancel", reason: "canceled" });
      return false;
    }
    if (Date.now() > deadline.at) {
      stop({ cap: "minutes", reason: `minute cap (${limits.max_minutes} min) reached` });
      return false;
    }
    if (totals.turns >= maxTurns) {
      stop({ cap: "turns", reason: `turn cap (${maxTurns}) reached` });
      return false;
    }
    if (Number.isFinite(maxCost) && totals.usage.costUsd >= maxCost) {
      stop({ cap: "cost", reason: `job cap ($${maxCost.toFixed(2)}) reached` });
      return false;
    }
    return true;
  }

  async function withBlocking(fn) {
    const before = Date.now();
    const result = await raceAbort(fn(), signal);
    const elapsed = Date.now() - before;
    state.blockedMs += elapsed;
    deadline.at += elapsed; // waiting for the user does not consume the minute cap
    return result;
  }

  async function handleQuestion(args, messageText) {
    if (!onQuestion) {
      totals.rejections.push({ kind: "asked", permission: "question", what: String(args.question ?? "").slice(0, 200) });
      return "The user is not available to answer questions here. Continue with your best judgment and list the assumption under risks.";
    }
    const question = { question: String(args.question ?? "The worker has a question"), options: (Array.isArray(args.options) ? args.options : []).map(String).slice(0, 4) };
    const answer = await withBlocking(() => onQuestion(question, { why: messageText }));
    if (answer === undefined || answer === null) {
      stop({ cap: "cancel", reason: "job canceled while waiting for an answer" });
      return undefined;
    }
    return Array.isArray(answer) ? answer.join("\n") : String(answer);
  }

  async function handlePermission(args, messageText) {
    const command = String(args.command ?? "").trim();
    const cl = classifyCommand(command, {
      scripts: opts.scripts ?? [],
      exact: opts.exact ?? [],
      allowCommands: config.allow_commands,
      onBlockedCommand: config.on_blocked_command,
    });
    if (cl.allowed) return { allowed: true };
    if (cl.hard) return { allowed: false, message: rejectionMessage(command) };
    if (command && refusedCommands.has(command)) return { allowed: false, message: "the user refused this command; don't retry it or a variant" };
    if (!cl.askable || !onPermission) return { allowed: false, message: rejectionMessage(command) };
    const prefix = commandPrefix(command);
    if (allowedPrefixes.has(prefix) && (command === prefix || command.startsWith(`${prefix} `))) return { allowed: true };
    if (permissionAsks >= 3) return { allowed: false, message: rejectionMessage(command) };
    permissionAsks += 1;
    const ask = {
      permission: "bash",
      command,
      title: args.description || opts.step?.title || command.split(/\s+/)[0] || "command",
      why: (String(messageText || "").replace(/\s+/g, " ").trim() || "the worker gave no reason").slice(0, 200),
      prefix,
      always: canAlwaysAllow(prefix),
    };
    const answer = await withBlocking(() => onPermission(ask));
    if (answer === undefined || answer === null) {
      stop({ cap: "cancel", reason: "job canceled while waiting for permission" });
      return { allowed: false, message: rejectionMessage(command), stopped: true };
    }
    if (answer === "once") return { allowed: true };
    if (answer === "always") {
      allowedPrefixes.add(prefix);
      try {
        addAllowCommand(opts.root, prefix);
      } catch {
        // saving the allowance must not undo the user's answer for this job
      }
      return { allowed: true };
    }
    refusedCommands.add(command);
    return { allowed: false, message: "the user refused this command; don't retry it or a variant" };
  }

  async function executeTool(name, args, toolSignal, messageText) {
    if (isResearch && ["write", "edit", "question", "finish"].includes(name)) return { text: `tool ${name} is not available to research` };
    switch (name) {
      case "read": {
        const text = readTextFile(worktree, args);
        if (args.file_path) filesRead.add(normalisePath(args.file_path));
        return { text };
      }
      case "write":
        return { text: writeTextFile(worktree, args) };
      case "edit":
        return { text: editTextFile(worktree, args) };
      case "list":
        return { text: listDirectory(worktree, args) };
      case "glob":
        return { text: globFiles(worktree, args) };
      case "grep":
        return { text: grepFiles(worktree, args) };
      case "bash": {
        const command = String(args.command ?? "").trim();
        if (!command) return { text: "command is required" };
        const allowed = await handlePermission(args, messageText);
        if (!allowed.allowed) return { text: allowed.message };
        if (stopped) return { text: rejectionMessage(command) };
        ranCommands.push(command);
        const text = await runBash(worktree, command, toolSignal);
        return { text: truncateToolResult(text) };
      }
      case "question": {
        const answer = await handleQuestion(args, messageText);
        if (answer === undefined) return { text: "question was not answered" };
        return { text: answer };
      }
      case "finish": {
        lastFinish = asReport(args);
        return { text: "Reported. Stop now.", finish: true };
      }
      default:
        return { text: `unknown tool ${name}` };
    }
  }

  /**
   * Appends one user prompt and runs model rounds until finish, a final
   * no-tool answer, or a stop condition.
   */
  async function prompt(text, { interrupt, afterStop = false, extraTurns = 0 } = {}) {
    stopped = undefined;
    if (extraTurns) maxTurns += extraTurns;
    const localSignal = interrupt ? AbortSignal.any([signal, interrupt].filter(Boolean)) : signal;
    messages.push({ role: "user", content: text });
    lastFinish = undefined;
    lastText = "";
    let promptStopped;
    for (;;) {
      if (afterStop ? false : !checkStops()) {
        promptStopped = stopped;
        break;
      }
      let response;
      try {
        response = await callModel(tools);
      } catch (err) {
        if (err?.aborted || localSignal?.aborted) {
          promptStopped = { cap: "cancel", reason: "canceled" };
          stop(promptStopped);
          break;
        }
        if (err?.kind === "limit") {
          promptStopped = { cap: "providerLimit", reason: err.message };
        } else {
          promptStopped = { cap: "provider", reason: err.message };
        }
        lastError = err;
        stop(promptStopped);
        break;
      }
      totals.turns += 1;
      const message = response.message;
      const usage = response.usage ?? {};
      const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
      const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
      const totalTokens = inputTokens + outputTokens;
      totals.usage.inputTokens += inputTokens;
      totals.usage.outputTokens += outputTokens;
      totals.usage.reasoningTokens += Number(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens ?? 0) || 0;
      totals.usage.cacheRead += Number(usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0) || 0;
      if (usage.prompt_cache_miss_tokens) totals.usage.cacheWrite += Number(usage.prompt_cache_miss_tokens) || 0;
      const price = response.endpoint.price;
      const apiCost = Number(usage.cost ?? usage.total_cost ?? NaN);
      const cost = price
        ? (inputTokens / 1e6) * price.input + (outputTokens / 1e6) * price.output
        : Number.isFinite(apiCost) ? apiCost : 0;
      totals.usage.costUsd += cost;
      const mk = modelKey(response.model);
      totals.spend[mk] = (totals.spend[mk] ?? 0) + cost;
      if (totalTokens === 0 && !usage) {
        // some compatible endpoints omit usage; no cost can be charged
      }

      const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const content = typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((c) => c.text ?? "").join("") : "";
      if (content.trim()) lastText = content;
      if (rawCalls.length === 0) {
        messages.push({ role: "assistant", content });
        break;
      }
      totals.calls += rawCalls.length;
      const toolCalls = rawCalls.map((call, index) => ({
        id: String(call.id ?? `call_${totals.turns}_${index}`),
        type: "function",
        function: { name: String(call.function?.name ?? call.name ?? ""), arguments: typeof call.function?.arguments === "string" ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}) },
      }));
      messages.push({ role: "assistant", content, tool_calls: toolCalls });
      let finished = false;
      for (const call of toolCalls) {
        if (localSignal?.aborted) {
          promptStopped = { cap: "cancel", reason: "canceled" };
          stop(promptStopped);
          break;
        }
        let args = {};
        let result;
        try {
          args = parseArgs(call.function.arguments);
        } catch (err) {
          result = { text: `invalid tool arguments: ${err.message}` };
        }
        if (!result) {
          try {
            result = await executeTool(call.function.name, args, localSignal, content);
          } catch (err) {
            result = { text: `Error: ${err.message}` };
          }
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: truncateToolResult(result.text) });
        if (result.finish) {
          finished = true;
          lastFinish = lastFinish ?? null;
        }
        if (stopped?.cap === "cancel") break;
      }
      onProgress(totals.turns, `turn ${totals.turns}: ${toolCalls.map((c) => c.function.name).join(", ")}`);
      if (finished || lastFinish) break;
      if (stopped) {
        promptStopped = stopped;
        break;
      }
    }
    if (!promptStopped && stopped) promptStopped = stopped;
    return {
      finish: lastFinish,
      text: lastText,
      error: lastError?.message,
      stopped: promptStopped,
      turns: totals.turns,
    };
  }

  return {
    prompt,
    totals: () => totals,
    get currentModel() {
      return lastModel;
    },
    get lastFinish() {
      return lastFinish;
    },
    get lastText() {
      return lastText;
    },
    ranCommands,
    filesRead,
    state,
    get messages() {
      return messages;
    },
    raiseTurnCap(extra) {
      maxTurns += extra;
    },
    setModel(model) {
      currentModel = model;
      lastModel = model;
      modelList = [model];
      modelIndex = 0;
    },
    stop(cap, reason) {
      stop({ cap, reason });
    },
    get stopped() {
      return stopped;
    },
    get maxTurns() {
      return maxTurns;
    },
    get deadline() {
      return deadline;
    },
    get lastError() {
      return lastError;
    },
  };
}

function raceAbort(promise, signal) {
  const debug = (...args) => {
    if (process.env.CHEAPAG_DEBUG) console.error("[cheapag-worker]", ...args);
  };
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolvePromise) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolvePromise(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        debug("blocking callback rejected", err?.stack ?? err);
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolvePromise(undefined);
      },
    );
  });
}

/** Splits a fenced cheapag-research block. Exposed for research.js. */
export function parseResearchBlock(text) {
  const block = [...String(text ?? "").matchAll(/```cheapag-research[^\n]*\n([\s\S]*?)```/g)].at(-1)?.[1];
  if (!block) return undefined;
  const fields = {};
  let section;
  for (const line of block.split("\n")) {
    const kv = line.match(/^([a-z][a-z-]*):\s?(.*)$/i);
    if (kv) {
      section = kv[1].toLowerCase();
      fields[section] = kv[2].trim();
    } else if (section) {
      fields[section] += `\n${line}`;
    }
  }
  return fields;
}

export { redact };
