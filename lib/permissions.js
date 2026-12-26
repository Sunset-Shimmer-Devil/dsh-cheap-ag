import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { normalisePath } from "./util.js";

/**
 * Worker permissions, ported from cheap-ag. This is a guardrail against
 * commands the model types, not a sandbox: the worker can edit source and run
 * allowed test commands, so code it writes can still run anything the
 * developer's user can.
 */

const PACKAGE_MANAGERS = ["npm", "pnpm", "yarn", "bun"];

export const WRITE_OR_RUN = new Set([
  "sed", "awk", "perl", "python", "python3", "node", "ruby", "bash", "sh", "zsh", "find", "xargs", "env", "tee", "dd",
  "cp", "mv", "rm", "ln", "chmod", "git", "npx", "npm", "pnpm", "yarn", "bun", "make",
]);

export const canAlwaysAllow = (prefix) => !WRITE_OR_RUN.has(prefix.trim().split(/\s+/)[0] ?? "");

const HARD_DENY = [
  ...PACKAGE_MANAGERS.flatMap((pm) => [`${pm} install*`, `${pm} i`, `${pm} i *`, `${pm} add*`, `${pm} ci*`]),
  "pip install*", "pip3 install*", "python -m pip install*", "python3 -m pip install*", "uv add*", "uv pip install*",
  "go get*", "go install*", "cargo add*", "cargo install*", "brew *",
  ...["commit", "push", "reset", "checkout", "switch", "rebase", "merge", "stash", "clean"].map((verb) => `git ${verb}*`),
  "rm -rf*", "rm -fr*", "sudo*", "curl*", "wget*", "ssh*", "scp*", "npm publish*", "chmod -R*",
  "*>*", "git *--output*", "git *--ext-diff*", "go test*-exec*", "go test*-toolexec*", "cargo test*--config*",
  "npm exec*", "pnpm dlx*", "yarn dlx*", "bunx*",
  "find*-exec*", "find*-ok*", "find*-delete*", "find*-fprint*", "find*-fls*",
  "sed *-i*",
  "* .env*", "*/.env*", "rg*--no-ignore*", "rg* -u*",
  ...["sh", "bash", "zsh"].flatMap((sh) => [sh, `${sh} *`, ...["", " ", "  "].flatMap((gap) => [`*|${gap}${sh}`, `*|${gap}${sh} *`])]),
  "*$(*", "*`*", "rm -Rf*", "rm -fR*", "rm -r -f*", "rm -f -r*",
  ...PACKAGE_MANAGERS.flatMap((pm) => [`${pm} -*install*`, `${pm} -*add*`, `${pm} in`, `${pm} in *`, `${pm} isntall*`]),
  ...PACKAGE_MANAGERS.flatMap((pm) => ["  ", "   "].flatMap((gap) => ["install", "add", "ci", "i"].flatMap((v) => [`${pm}${gap}${v}`, `${pm}${gap}${v} *`]))),
];

const LOCKFILES = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock", "go.sum",
];

const PROTECTED = [
  ".git", ".git/**", "**/.git", "**/.git/**", ".cheapag/**", ".env*", "**/.env*",
  "cheapag.json",
  ...LOCKFILES.flatMap((f) => [f, `**/${f}`]),
];

const ALWAYS = [
  "ls", "pwd", "cat", "head", "tail", "wc", "echo", "find", "node --version", "node -v",
  "git status", "git diff", "git log", "git show",
  "git -C * diff", "git -C * status", "git -C * log", "git -C * show",
  "git --no-pager diff", "git --no-pager status", "git --no-pager log", "git --no-pager show",
  "rg", "npx eslint", "npx tsc", "npx prettier", "pytest", "python -m pytest", "python3 -m pytest", "go test", "cargo test", "bun test",
];
const EXACT_ALWAYS = ["git branch", "git branch --show-current"];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const globToRegExp = (pattern) => new RegExp(`^${escapeRe(pattern).replaceAll("\\*", ".*")}$`);
const HARD_DENY_MATCHERS = HARD_DENY.map(globToRegExp);
const hardWithoutPipe = HARD_DENY.filter((p) => p !== "*>*").map(globToRegExp);

const commandSegments = (command) => [command, ...command.split(/&&|\|\||;|\||\n|\$\(|`/).map((part) => part.trim().replace(/\)+$/, ""))];

export function isHardDenied(command) {
  return commandSegments(command).some((part) => part && HARD_DENY_MATCHERS.some((re) => re.test(part)));
}

export const rejectionMessage = (what) =>
  `Not allowed in cheapag: \`${what}\`. If you need a dependency, use the question tool. Otherwise finish and list it in risks.`;

export function commandPrefix(command) {
  const [first, second] = command.trim().split(/\s+/);
  return first && second && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(second) ? `${first} ${second}` : first ?? command.trim();
}

/** Project scripts: package.json scripts and Makefile targets. */
export function projectScripts(dir) {
  const commands = [];
  const exact = [];
  const plain = (name) => /^[\w:@./-]+$/.test(name);
  const pkg = join(dir, "package.json");
  if (existsSync(pkg)) {
    try {
      const scripts = Object.keys(JSON.parse(readFileSync(pkg, "utf8")).scripts ?? {}).filter(plain);
      for (const s of scripts) commands.push(...PACKAGE_MANAGERS.map((pm) => `${pm} run ${s}`), `yarn ${s}`);
      if (scripts.includes("test")) commands.push("npm test", "npm t", "pnpm test", "yarn test", "bun run test");
    } catch {
      // an unreadable package.json contributes no scripts
    }
  }
  for (const name of ["Makefile", "makefile", "GNUmakefile"]) {
    if (!existsSync(join(dir, name))) continue;
    const targets = readFileSync(join(dir, name), "utf8").matchAll(/^([A-Za-z0-9][\w.-]*)\s*:(?!=)/gm);
    for (const [, target] of targets) if (plain(target)) exact.push(`make ${target}`);
    exact.push("make");
  }
  return { scripts: [...new Set(commands)], exact: [...new Set(exact)] };
}

/**
 * Classifies one bash command for the worker.
 * @returns {{allowed: boolean, hard?: boolean, askable?: boolean}}
 */
export function classifyCommand(command, { scripts = [], exact = [], allowCommands = [], onBlockedCommand = "deny" } = {}) {
  const allowed = [...ALWAYS, ...scripts, ...allowCommands];
  const exactAllowed = [...EXACT_ALWAYS, ...exact];
  const trimmed = command.trim();
  if (!trimmed) return { allowed: true };

  const isAllowed = (part) => {
    const candidate = part.trim();
    if (!candidate) return true;
    // leading NAME=value / export assignments are stripped once before checks (mirrors checkAllows)
    const stripped = candidate.replace(/^(?:export\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "").trim();
    for (const value of [candidate, stripped]) {
      if (!value) continue;
      // stderr suppression on a command that is otherwise allowed
      for (const redir of ["2>/dev/null", "2>&1"]) {
        if (value.endsWith(` ${redir}`)) {
          const baseCommand = value.slice(0, -(redir.length + 1));
          if (exactAllowed.includes(baseCommand)) return true;
          for (const base of allowed) {
            if (base.includes("*") ? globToRegExp(base).test(baseCommand) : baseCommand === base || baseCommand.startsWith(`${base} `)) return true;
          }
        }
      }
      // never let a plain prefix allow a redirection, heredoc or file write through a read-only program
      if (/[<>]/.test(value)) return false;
      if (exactAllowed.includes(value)) return true;
      for (const base of allowed) {
        if (base.includes("*") ? globToRegExp(base).test(value) : value === base || value.startsWith(`${base} `)) return true;
      }
    }
    return false;
  };

  const segments = commandSegments(trimmed);
  if (segments.every(isAllowed)) return { allowed: true };
  if (commandSegments(trimmed).some((part) => part && hardWithoutPipe.some((re) => re.test(part)))) return { allowed: false, hard: true };
  if (isHardDenied(trimmed)) return { allowed: false, hard: true };
  if (onBlockedCommand === "ask") return { allowed: false, askable: true };
  return { allowed: false };
}

/** Protected paths the worker may never edit. Returns a reason or undefined. */
export function protectedEditReason(relPath) {
  const path = normalisePath(relPath).replace(/^\.\//, "");
  const parts = path.split("/");
  const base = parts.at(-1) ?? path;
  if (parts.includes(".git")) return "file is inside .git";
  if (parts[0] === ".cheapag") return "file is inside .cheapag (Cheap Agent state)";
  if (base === "cheapag.json") return "cheapag.json holds the worker's rules and may not be edited";
  if (base.startsWith(".env") && !/^\.env\.(example|sample)$/.test(base)) return `.env files are private`;
  if (LOCKFILES.includes(base)) return "lockfiles are protected";
  return undefined;
}

/** Whether a read of relPath is forbidden (env secrets). */
export function protectedReadReason(relPath) {
  const path = normalisePath(relPath).replace(/^\.\//, "");
  const base = path.split("/").at(-1) ?? path;
  if (base.startsWith(".env") && !/^\.env\.(example|sample)$/.test(base)) return `.env files are private`;
  return undefined;
}

export { PROTECTED, HARD_DENY, ALWAYS, EXACT_ALWAYS };

/**
 * Whether a bash command looks like a file write (for the frontier edit guard).
 * Mirrors cheap-ag's hook: redirects/heredocs into a path, tee, cp/mv targets,
 * in-place sed/perl, and python/node one-liners that write files.
 */
const BASH_WRITES = [
  /(?:^|[^<>])>{1,2}\s*(?!&)["']?(?<path>[^\s"'|;&]+)/g,
  /\btee\s+(?:-a\s+)?["']?(?<path>[^\s"'|;&]+)/g,
  /\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+["']?(?<path>[^\s"'|;&]+)/g,
];
const BASH_INPLACE = /\b(?:sed|perl)\s+(?:-[a-zA-Z]*i|--in-place)\b/;
const BASH_CODE_WRITES = /\b(?:python3?|node)\s+-[ce]\b[\s\S]*(?:open\([^)]*["'][wa]|writeFile|writeFileSync|\.write_text)/;

export function bashWritesFile(command) {
  if (BASH_INPLACE.test(command) || BASH_CODE_WRITES.test(command)) return true;
  for (const re of BASH_WRITES) {
    re.lastIndex = 0;
    if ([...command.matchAll(re)].length) return true;
  }
  return false;
}
