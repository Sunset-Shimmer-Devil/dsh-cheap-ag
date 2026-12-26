import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isAlive, normalisePath, newId } from "./util.js";

/** Workspace: baseline, worktree per job, diff and landing; the only writer to the user's tree. */

const GIT_ARGS = process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];

export function git(cwd, args, env) {
  return execFileSync("git", [...GIT_ARGS, ...args], {
    cwd,
    stdio: "pipe",
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 256 * 1024 * 1024,
  }).toString();
}

export function projectRoot(cwd) {
  try {
    return resolve(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
  } catch {
    throw new Error(`${cwd} is not inside a git repository`);
  }
}

export function callRoot(root) {
  if (root === undefined) return projectRoot(process.cwd());
  if (!isAbsolute(root)) throw new Error(`root ${root} must be an absolute path`);
  return projectRoot(root);
}

export function hasCommits(root) {
  return spawnSync("git", [...GIT_ARGS, "rev-parse", "--verify", "--quiet", "HEAD"], { cwd: root, stdio: "pipe" }).status === 0;
}

/** Keeps .cheapag/ out of git status without touching the repo's tracked .gitignore. */
export function ensureLocalExclude(root) {
  try {
    if (spawnSync("git", [...GIT_ARGS, "check-ignore", "-q", ".cheapag"], { cwd: root, stdio: "pipe" }).status !== 0) {
      mkdirSync(join(root, ".git", "info"), { recursive: true });
      appendFileSync(join(root, ".git", "info", "exclude"), ".cheapag/\n");
      return true;
    }
  } catch {
    // not fatal
  }
  return false;
}

const isDirectory = (path) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

function link(source, target) {
  // create a symlink to the dependency directory; on Windows a junction works without elevation
  if (process.platform === "win32") linkSync(source, target, "junction");
  else linkSync(source, target);
}

function removeLink(path) {
  try {
    unlinkSync(path);
  } catch {
    // gone
  }
}

const outside = (dirs) => [".cheapag", ...dirs].map((d) => `:(exclude,top,literal)${d}`);

const notIgnored = (dir, paths) =>
  paths.filter((p) => spawnSync("git", [...GIT_ARGS, "check-ignore", "-q", "--", p], { cwd: dir, stdio: "pipe" }).status !== 0);

export function createWorktree(root, id, linkDirs) {
  const head = git(root, ["rev-parse", "HEAD"]).trim();
  const stash = git(root, ["stash", "create"]).trim() || null;
  const path = join(root, ".cheapag", "worktrees", id);
  git(root, ["worktree", "add", "--detach", path, head]);
  const links = [];
  try {
    if (stash) git(path, ["stash", "apply", "--quiet", stash]);
    const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...outside(linkDirs)]).split("\0").filter(Boolean);
    for (const file of untracked.filter((f) => !f.endsWith("/"))) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      cpSync(join(root, file), join(path, file), { verbatimSymlinks: true });
    }
    for (const dir of linkDirs) {
      const source = join(root, dir);
      const target = join(path, dir);
      if (!isDirectory(source) || existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      link(source, target);
      links.push(target);
    }
  } catch (err) {
    rmWorktree(root, path, links);
    throw err;
  }
  const linked = links.map((l) => normalisePath(relative(path, l)));
  git(path, ["add", "-A", "--", ".", ...outside(notIgnored(path, linked))]);
  const base = git(path, ["write-tree"]).trim();
  return { path, head, stash, base, links, linked };
}

function rmWorktree(root, path, links) {
  for (const l of links) removeLink(l);
  try {
    git(root, ["worktree", "remove", "--force", path]);
  } catch {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    try {
      git(root, ["worktree", "prune"]);
    } catch {
      // best effort
    }
  }
}

export function removeWorktree(root, worktree) {
  rmWorktree(root, worktree.path, worktree.links ?? []);
}

export function worktreeDiff(worktree) {
  const { path, base } = worktree;
  git(path, ["add", "-A", "--", ".", ...outside(notIgnored(path, worktree.linked ?? []))]);
  const patch = git(path, ["diff", "--cached", "--binary", base]);
  const stats = git(path, ["diff", "--cached", "--numstat", "-z", "--no-renames", base]).split("\0").filter(Boolean);
  const statuses = new Map();
  const names = git(path, ["diff", "--cached", "--name-status", "-z", "--no-renames", base]).split("\0").filter(Boolean);
  for (let i = 0; i < names.length; i += 2) statuses.set(names[i + 1], names[i]);
  const changed = stats.map((line) => {
    const [add, del, file] = line.split("\t");
    return { status: statuses.get(file) ?? "M", path: file, add: Number(add) || 0, del: Number(del) || 0 };
  });
  return { patch, changed };
}

export function operationInProgress(root) {
  const markers = { MERGE_HEAD: "a merge", "rebase-merge": "a rebase", "rebase-apply": "a rebase", CHERRY_PICK_HEAD: "a cherry-pick", REVERT_HEAD: "a revert" };
  for (const [marker, name] of Object.entries(markers)) {
    if (existsSync(git(root, ["rev-parse", "--path-format=absolute", "--git-path", marker]).trim())) return `${name} is in progress`;
  }
  if (git(root, ["ls-files", "--unmerged"]).trim()) return "there are unresolved conflicts";
  return undefined;
}

/** Serialises landing and integration checks across plugin instances. */
const lockTimeoutMs = () => Number(process.env.CHEAPAG_LOCK_TIMEOUT_MS) || 10 * 60_000;

export async function withLock(root, fn) {
  const lock = join(root, ".cheapag", "land.lock");
  mkdirSync(join(root, ".cheapag"), { recursive: true });
  const token = randomBytes(8).toString("hex");
  const holder = { pid: process.pid, at: new Date().toISOString(), token };
  const deadline = Date.now() + lockTimeoutMs();
  for (;;) {
    try {
      writeFileSync(lock, JSON.stringify(holder), { flag: "wx" });
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const text = readFileSyncOrUndefined(lock);
      let current;
      try {
        current = text ? JSON.parse(text) : undefined;
      } catch {
        current = undefined;
      }
      if (!current || !isAlive(current.pid)) {
        // stale lock: remove and retry once
        try {
          rmSync(lock, { force: true });
        } catch {
          // another waiter won the race
        }
        continue;
      }
      if (Date.now() > deadline) {
        const waited = lockTimeoutMs() >= 60_000 ? `${Math.round(lockTimeoutMs() / 60_000)} min` : `${lockTimeoutMs() / 1000} s`;
        throw new Error(`timed out after ${waited} waiting for .cheapag/land.lock (held by pid ${current.pid} since ${current.at}); try again once it is released`);
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(readFileSync(lock, "utf8"));
      if (current.token === token) rmSync(lock, { force: true });
    } catch {
      // already released or removed
    }
  }
}

function readFileSyncOrUndefined(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

const literal = (path) => `:(literal)${path}`;

/** 3-way applies `patch` to the working tree uncommitted (leaves the index alone). */
export function land(root, job, patch, paths) {
  return withLock(root, () => {
    if (!patch.trim()) return undefined;
    const index = join(root, ".cheapag", "jobs", job, "land.index");
    mkdirSync(dirname(index), { recursive: true });
    copyFileSync(git(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).trim(), index);
    const env = { GIT_INDEX_FILE: index };
    try {
      const tracked = new Set(git(root, ["ls-files", "-z", "--", ...paths.map(literal)], env).split("\0"));
      const present = paths.filter((p) => tracked.has(p) || existsSync(join(root, p)));
      if (present.length) git(root, ["add", "-A", "--", ...present.map(literal)], env);
      const check = applyOutput(root, ["apply", "--3way", "--check", "-"], env, patch);
      if (check.failed || /with conflicts/.test(check.output)) return check.output.trim() || "patch does not apply";
      const applied = applyOutput(root, ["apply", "--3way", "-"], env, patch);
      return applied.failed ? applied.output.trim() : undefined;
    } finally {
      rmSync(index, { force: true });
    }
  });
}

function applyOutput(root, args, env, patch) {
  const r = spawnSync("git", [...GIT_ARGS, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    input: patch,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return { failed: r.status !== 0, output: `${r.stdout}${r.stderr}` };
}

export function conflictPaths(text) {
  const named = [...text.matchAll(/^Applied patch to '(.+)' with conflicts\.$|^error: (.+?): (?:does not exist in index|does not match index|already exists in (?:index|working directory)|patch does not apply)$/gm)];
  return [...new Set(named.map((m) => m[1] ?? m[2]))];
}

export function leftoverMarkers(worktree) {
  const r = spawnSync("git", [...GIT_ARGS, "diff", "--cached", "--check", worktree.base], { cwd: worktree.path, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return [...new Set([...r.stdout.matchAll(/^(.+?):\d+: leftover conflict marker$/gm)].map((m) => m[1]))];
}

export function jobWorktree(root, job, base, linkDirs) {
  const path = join(root, ".cheapag", "worktrees", job);
  let lstat;
  try {
    lstat = lstatSync(path);
  } catch {
    lstat = undefined;
  }
  if (!lstat?.isDirectory()) return undefined;
  const links = linkDirs.map((d) => join(path, d)).filter((l) => {
    try {
      return lstatSync(l).isSymbolicLink();
    } catch {
      return false;
    }
  });
  return { path, head: "", stash: null, base, links, linked: links.map((l) => normalisePath(relative(path, l))) };
}

/** Removes a directory tree, used by cleanup after ensuring it is a job worktree. */
export function forceRemoveDir(path) {
  rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export { newId };
