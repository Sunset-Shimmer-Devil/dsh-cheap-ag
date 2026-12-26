import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { loadConfig } from "./config.js";
import { consentGate } from "./consent.js";
import { callRoot, createWorktree, git, hasCommits, removeWorktree } from "./git.js";
import { prepareRoot, records } from "./jobs.js";
import { checkAllows, errorTail } from "./verify.js";
import { createSession } from "./worker.js";
import { projectScripts } from "./permissions.js";
import { failBlock, renderResearch } from "./report.js";
import { modelName } from "./routing.js";
import { normalisePath, redact, writeWhole } from "./util.js";

/** Research: a read-only worker answers one question in a throwaway worktree of the current state. */

export const MAX_WORDS = 600;
const DEFAULT_WORDS = 200;
const MAX_REFS = 5;

export async function research(input, ctx) {
  const root = ctx.root ?? callRoot(input.root);
  prepareRoot(root);
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return failBlock(err.message);
  }
  const providerId = ctx.provider.provider;
  const gate = consentGate(root, providerId);
  if ("block" in gate) return gate.block;
  const { route } = gate;

  const scope = [];
  for (const path of String(input.paths ?? "").split(",").map((p) => p.trim()).filter(Boolean)) {
    const rel = normalisePath(relative(root, join(root, path)));
    if (isAbsolute(path) || rel === ".." || rel.startsWith("../")) return failBlock(`path ${path} must be inside the repository, relative to its root`);
    if (existsSync(join(root, path))) {
      if (rel) scope.push(rel);
      continue;
    }
    const name = basename(path);
    const matches = git(root, ["ls-files", "-z", "--", `*/${name}`, name]).split("\0").filter(Boolean);
    if (!matches.length) return failBlock(`path ${path} not found`);
    if (matches.length > 1) return failBlock(`path ${path} not found; did you mean: ${matches.join(", ")}`);
    scope.push(normalisePath(matches[0]));
  }
  if (!hasCommits(root)) return failBlock("this repository has no commits yet, and Cheap Agent starts each job from the last commit. Make a first commit, then research again: git add -A && git commit -m \"start\"");

  const limits = config.limits;
  const maxWords = Math.min(Number.isInteger(input.max_words) && input.max_words > 0 ? input.max_words : DEFAULT_WORDS, MAX_WORDS);
  const id = newIdFor(root, "r");
  const dir = join(root, ".cheapag", "jobs", id);
  mkdirSync(dir, { recursive: true });
  const startedAt = new Date();
  const models = [route.research ?? route.implement, ...route.researchFallbacks];
  const requested = modelName(route.research ?? route.implement);
  let worktree;
  let session;
  let stopped;
  let answerText = "";
  let error;
  let result;
  const write = (name, value) => writeWhole(join(dir, name), redact(typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n"));

  try {
    worktree = createWorktree(root, id, config.link_dirs);
    const { scripts, exact } = projectScripts(worktree.path);
    session = createSession({
      root,
      worktree,
      config,
      mode: "research",
      model: models[0],
      models,
      limits,
      maxTurns: limits.max_turns,
      scripts,
      exact: [...exact, ...(config.test_cmd ? checkAllows(config.test_cmd) : [])],
      job: { job: id, root },
      signal: ctx.signal,
      onProgress: (turns, message) => {
        try {
          writeWhole(join(dir, "progress.txt"), `research · turn ${turns}: ${message}\n`);
        } catch {
          // best effort
        }
      },
    });
    write("request.json", { ...input, scope, maxWords, models: models.map(modelName), startedAt: startedAt.toISOString() });
    const prompt = [
      `Question: ${input.question}`,
      scope.length && `Scope: look only under ${scope.join(", ")}; cite only files there.`,
      `Answer in at most ${maxWords} words.`,
      "End your reply with exactly one fenced cheapag-research block as instructed.",
    ].filter(Boolean).join("\n");
    result = await session.prompt(prompt);
    stopped = result.stopped;
    answerText = result.text ?? "";
  } catch (err) {
    error = err?.message ?? String(err);
  } finally {
    try {
      if (worktree) removeWorktree(root, worktree);
    } catch (cleanupErr) {
      error ??= `cleanup failed: ${cleanupErr.message}`;
    }
  }

  let status = "ANSWER";
  let reason;
  let partial = false;
  if (stopped) {
    if (stopped.cap === "cancel") { status = "FAIL"; reason = stopped.reason; }
    else if (stopped.cap === "turns") { partial = true; status = "ANSWER"; }
    else if (stopped.cap === "cost" || stopped.cap === "providerLimit") { status = "BUDGET"; reason = stopped.reason; }
    else { status = "FAIL"; reason = error ?? stopped.reason; }
  } else if (error) {
    status = "FAIL";
    reason = error;
  }
  if (status !== "FAIL" && status !== "BUDGET") {
    const parsed = parseAnswer(answerText, root, scope, maxWords);
    if (!parsed) {
      status = "UNSURE";
      reason = "the worker returned no answer";
    } else {
      status = parsed.status;
      partial = partial || !!parsed.partial;
      answerText = parsed.answer;
      result = parsed;
      if (session) {
        const claimed = parsed.repro?.trim();
        if (claimed && !/^not attempted/i.test(claimed)) {
          const ran = session.ranCommands.some((cmd) => claimed.includes(cmd) || cmd.includes(claimed.replace(/`/g, "")));
          if (!ran) result.repro = `unverified: ${claimed}`;
        }
      }
    }
  }
  const parsed = result && result.answer !== undefined ? result : parseAnswer(answerText, root, scope, maxWords);
  const answer = parsed?.answer ?? answerText;
  const allRecords = records(root);
  const unlanded = allRecords
    .filter((r) => r.job !== id && /^j[0-9a-z]{4}$/.test(r.job) && !r.landed && r.worktree && existsSync(join(root, r.worktree)))
    .map((r) => r.job);
  const record = {
    format: "cheapag/1",
    job: id,
    status,
    ...(partial && { partial }),
    filesRead: session?.filesRead?.size ?? 0,
    usage: { turns: session?.totals().turns ?? 0, calls: session?.totals().calls ?? 0, costUsd: session?.totals().usage.costUsd ?? 0 },
    ...(session && { models: { requested, final: modelName(session.currentModel) } }),
    answer: answer ?? "",
    refs: parsed?.refs ?? [],
    ...(parsed?.repro && { repro: parsed.repro }),
    ...(parsed?.deadEnds && { deadEnds: parsed.deadEnds }),
    ...(parsed?.confidence && { confidence: parsed.confidence }),
    ...(reason && { reason }),
    unlanded,
  };
  const text = renderResearch(record);
  write("result.json", record);
  write("result.txt", text + "\n");
  return text;
}

function newIdFor(root, prefix) {
  for (;;) {
    const id = `${prefix}${Math.floor(Math.random() * 0x100000000).toString(36).slice(-4).padStart(4, "0")}`;
    if (!existsSync(join(root, ".cheapag", "jobs", id))) return id;
  }
}

/** The worker's last fenced cheapag-research block, parsed leniently. */
export function parseAnswer(text, root, scope, maxWords) {
  const value = String(text ?? "");
  const block = [...value.matchAll(/```cheapag-research[^\n]*\n([\s\S]*?)```/g)].at(-1)?.[1];
  if (!block) return value.trim() ? { status: "UNSURE", answer: capWords(value.trim(), maxWords), refs: refs(value, root, scope), confidence: "low" } : undefined;
  const fields = {};
  let key;
  for (const line of block.split("\n")) {
    const kv = line.match(/^\s*(status|confidence|refs|files|repro|dead[ _]ends|answer|notes):\s*(.*)$/i);
    if (kv) {
      key = ({ files: "refs", notes: "answer", "dead ends": "deadEnds", dead_ends: "deadEnds" })[kv[1].toLowerCase()] ?? kv[1].toLowerCase();
      fields[key] = kv[2];
    } else if (key === "answer") fields.answer += `\n${line}`;
  }
  const answer = (fields.answer ?? "").trim();
  if (!answer) return undefined;
  const listed = refs(fields.refs ?? "", root, scope);
  const confidence = fields.confidence?.trim().toLowerCase().match(/^(high|medium|low)/)?.[1];
  return {
    status: /^unsure/i.test(fields.status?.trim() ?? "") ? "UNSURE" : "ANSWER",
    partial: /^partial/i.test(fields.status?.trim() ?? "") || undefined,
    answer: capWords(answer, maxWords),
    refs: listed.length ? listed : refs(answer, root, scope),
    confidence: confidence ?? "low",
    repro: fields.repro?.trim() || undefined,
    deadEnds: fields.deadEnds?.trim() && !/^none\.?$/i.test(fields.deadEnds.trim()) ? fields.deadEnds.trim() : undefined,
  };
}

function refTokens(text) {
  return [...String(text).matchAll(/((?:[A-Za-z]:)?[\w./\\@-]+):(\d+)(?:-(\d+))?/g)].map(([, path, from, to]) => ({ path, from, to }));
}

function refs(text, root, scope) {
  const out = [];
  for (const { path, from, to } of refTokens(text)) {
    const abs = isAbsolute(path) ? path : join(root, path);
    const rel = normalisePath(relative(root, abs));
    const start = Number(from);
    const end = Number(to ?? from);
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) || start < 1 || end < start) continue;
    if (scope.length && !scope.some((s) => rel === s || rel.startsWith(`${s}/`))) continue;
    if (out.some((r) => r.path === rel && r.start === start && r.end === end)) continue;
    try {
      if (!statSync(abs).isFile()) continue;
      const content = readFileSync(abs, "utf8");
      const lines = content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
      if (end > lines) continue;
    } catch {
      continue;
    }
    out.push({ path: rel, start, end });
    if (out.length === MAX_REFS) break;
  }
  return out;
}

function capWords(text, max) {
  const words = [...text.matchAll(/\S+/g)];
  return words.length <= max ? text : `${text.slice(0, words[max].index).trimEnd()} …`;
}
