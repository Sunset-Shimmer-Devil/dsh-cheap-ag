import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

/** Strips key-shaped strings from anything that leaves the process. */
export function redact(text) {
  return String(text).replace(/\b(?:sk-|ci_live_)[A-Za-z0-9_-]{16,}/g, "[redacted]");
}

/** Writes a file whole: to a temporary name, then renamed into place. */
export function writeWhole(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

/** `prefix` + 4 base36 chars: a job (`j`), research (`r`) or batch (`b`) id. */
export function newId(prefix) {
  return `${prefix}${randomBytes(4).readUInt32BE(0).toString(36).slice(-4).padStart(4, "0")}`;
}

/** Forward-slash form for records and reports. */
export function normalisePath(p) {
  return String(p).split(sep).join("/");
}

/** Whether `path` resolves inside `root` (strictly, not the root itself). */
export function isInside(root, path) {
  const rel = normalisePath(relative(resolve(root), resolve(path)));
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

/** Reads a JSON file, returning `undefined` on absence or damage. */
export function readJson(file, fallback = undefined) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** Kills a detached process group when possible, else the process. */
export function killProcessGroup(pid, signal = "SIGKILL") {
  if (!pid) return;
  try {
    if (process.platform === "win32") process.kill(pid, signal);
    else process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

/** Clip one report line at 200 chars, eliding the middle. */
export function fit(line) {
  const l = String(line).replaceAll("\t", "  ");
  if (l.length <= 200) return l;
  const half = (200 - 1) / 2;
  return `${l.slice(0, Math.ceil(half))}…${l.slice(l.length - Math.floor(half))}`;
}

export const joinPath = (...parts) => join(...parts);
