import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { projectRoot } from "./git.js";
import { bashWritesFile } from "./permissions.js";
import { normalisePath } from "./util.js";

/* ------------------------------------------------------------------ */
/* Edit guard                                                          */
/* ------------------------------------------------------------------ */

function hookEnabled(root) {
  return existsSync(join(root, ".cheapag", "hook.json"));
}

function denyEdit(reason) {
  return { reason };
}

/** Synchronous DSH tool guard: when hook.json exists in the session's repo, block direct edits. */
export function editGuard(ctx, execution) {
  try {
    if (process.env.CHEAPAG_ALLOW_EDITS === "1") return undefined;
    if (!execution.agent) return undefined;
    const rawCwd = ctx.workingDirectory.get(execution.agent.session);
    let cwd = rawCwd;
    try {
      cwd = realpathSync(rawCwd);
    } catch {
      // keep the recorded path
    }
    const root = projectRoot(cwd);
    if (!hookEnabled(root)) return undefined;
    const toolName = execution.name;
    if (toolName === "write" || toolName === "edit" || toolName === "str_replace_editor") {
      const args = execution.arguments && typeof execution.arguments === "object" ? execution.arguments : {};
      const target = args.file_path ?? args.path ?? args.filePath;
      if (typeof target !== "string" || !target.trim()) return undefined;
      let absolute = isAbsolute(target) ? resolve(target) : resolve(cwd, target);
      try {
        absolute = existsSync(absolute) ? realpathSync(absolute) : join(realpathSync(dirname(absolute)), basename(absolute));
      } catch {
        // a fresh file in a not-yet-existing directory: keep the lexical path
      }
      const rel = normalisePath(relative(root, absolute));
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return undefined; // outside the repo: not the worker's business
      if (rel.startsWith(".plan/") || rel === ".plan") return undefined; // the hook's documented exemption
      return denyEdit(
        `Cheap Agent edit guard is on for this repository: direct ${toolName} is denied (${rel}). Save details as a plan step under .plan/ and use cheapag_delegate instead. If you are not the frontier model, replies must come from the worker tool. Set CHEAPAG_ALLOW_EDITS=1 to bypass.`,
      );
    }
    if (toolName === "apply_patch") {
      return denyEdit("Cheap Agent edit guard is on for this repository: apply_patch is denied. Write the change as a task or .plan/ step and call cheapag_delegate.");
    }
    if (toolName === "bash") {
      const args = execution.arguments && typeof execution.arguments === "object" ? execution.arguments : {};
      const command = typeof args.command === "string" ? args.command : "";
      if (!command || !bashWritesFile(command)) return undefined;
      // a simple write that only touches .plan/ is exempt; chained shell commands are not
      if (!/[;&|`$()\n]/.test(command) && onlyPlanWrites(command)) return undefined;
      return denyEdit(`Cheap Agent edit guard is on for this repository: shell commands that write files are denied. Use cheapag_delegate (or write only under .plan/ for a plan step).`);
    }
    return undefined;
  } catch {
    // a broken guard must never block editing
    return undefined;
  }
}

/** Best-effort check that every obvious write target is under .plan/. */
function onlyPlanWrites(command) {
  const targets = [];
  for (const re of [
    /(?:^|[^<>])>{1,2}\s*(?!&)["']?([^\s"'|;&]+)/g,
    /\btee\s+(?:-a\s+)?["']?([^\s"'|;&]+)/g,
    /\b(?:cp|mv)\s+(?:-\S+\s+)*\S+\s+["']?([^\s"'|;&]+)/g,
  ]) {
    for (const m of command.matchAll(re)) targets.push(m[1]);
  }
  if (/\b(?:sed|perl)\s+(?:-[a-zA-Z]*i|--in-place)\b/.test(command)) {
    const m = command.match(/\s([^\s'"]+)$/);
    if (m) targets.push(m[1]);
  }
  return targets.length > 0 && targets.every((t) => t.startsWith(".plan/"));
}

