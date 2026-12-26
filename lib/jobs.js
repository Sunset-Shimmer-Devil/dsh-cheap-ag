import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { addAllowCommand, loadConfig } from "./config.js";
import { acceptRoute, consentGate, modelWarnings, readConsent, readGlobalClaudeMd } from "./consent.js";
import {
  callRoot, conflictPaths, createWorktree, ensureLocalExclude, git, hasCommits, jobWorktree, land, operationInProgress, removeWorktree, worktreeDiff,
} from "./git.js";
import { checkAllows, envFailure, errorTail, runVerify, verifyCommands } from "./verify.js";
import { FIX_WORDS, createSession, finishReport } from "./worker.js";
import { canAlwaysAllow, projectScripts } from "./permissions.js";
import { needsOf, overlap, parsePlan, PLAN_FORMAT, selectGroups } from "./plan.js";
import { NO_SUMMARY, failBlock, renderBatch, renderConsent, renderJob, renderResearch } from "./report.js";
import { chain, effectiveModels, fullRoute, tierModel, modelName, presetOf, routeModels } from "./routing.js";
import { isAlive, newId, normalisePath, redact, writeWhole } from "./util.js";

/** Jobs: one delegation group, its worker session, verification, landing, records and replies. */

const MAX_QUIET_REJECTIONS = 5;
const TURN_SCALE = { easy: 1, medium: 2, hard: 3 };
const LIST_MAX = 20;
const MAX_BRIEF = 6000;
const debug = (...args) => {
  if (process.env.CHEAPAG_DEBUG) console.error("[cheapag]", ...args);
};
const MAX_SOURCE = 8000;
const TEST_FILE = /(^|\/)(tests?|testing|__tests__)\/|(^|\/)(test_[^/]*|[^/]*_tests?\.[a-z]+|[^/]*\.(test|spec)\.[a-z]+|conftest\.py)$/i;

const running = new Map();
const batches = new Map();
const prepared = new Set();

export const blockedJobs = () => new Map([...running].filter(([, live]) => live.pending).map(([id, live]) => [id, live]));
export const runningJobs = () => liveJobsSummary();

const write = (file, value) => writeWhole(file, redact(typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n"));

const modelKey = (m) => `${m.providerID}/${m.id}`;

/** Render a stored record's block. */
export function storedBlock(root, job) {
  try {
    const record = JSON.parse(readFileSync(join(root, ".cheapag", "jobs", job, "result.json"), "utf8"));
    return renderJob(record);
  } catch {
    return undefined;
  }
}

export function readRecord(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
  } catch {
    return undefined;
  }
}

export function records(root) {
  const dir = join(root, ".cheapag", "jobs");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const record = readRecord(join(dir, name));
    if (record?.format === "cheapag/1" && typeof record.job === "string") out.push(record);
  }
  return out;
}

export const blockedFor = (r) =>
  r.status === "BLOCKED" && r.timing?.blockedAt && r.pid && isAlive(r.pid) ? ` waiting=${Math.floor((Date.now() - Date.parse(r.timing.blockedAt)) / 60_000)}m` : "";

/** A fresh j + 4 base36 id whose job folder does not exist yet. */
function newJob(root) {
  for (;;) {
    const job = newId("j");
    const dir = join(root, ".cheapag", "jobs", job);
    if (existsSync(dir) || running.has(job)) continue;
    mkdirSync(dir, { recursive: true });
    return { job, dir };
  }
}

export function recoverJobs(root) {
  for (const r of records(root)) {
    if (r.status !== "RUNNING" && r.status !== "BLOCKED") continue;
    if (running.has(r.job)) continue;
    // a job run by another live DSH process may still finish there
    if (r.pid && r.pid !== process.pid && isAlive(r.pid)) continue;
    const dir = join(root, ".cheapag", "jobs", r.job);
    const next = {
      ...r,
      status: "FAIL",
      reason: "the session that ran this job ended before it finished (plugin or host restarted)",
      tests: r.tests ?? undefined,
      timing: { ...(r.timing ?? {}), endedAt: new Date().toISOString() },
      worktree: r.worktree ?? (existsSync(join(root, ".cheapag", "worktrees", r.job)) ? `.cheapag/worktrees/${r.job}` : null),
    };
    const text = renderJob(next);
    write(join(dir, "result.json"), { ...next, blockTokensApprox: Math.ceil(text.length / 4) });
    write(join(dir, "result.txt"), text + "\n");
  }
}

/** Removes old job folders and unlanded worktrees (best effort). */
export function cleanProject(root, config) {
  const jobsDir = join(root, ".cheapag", "jobs");
  if (!existsSync(jobsDir)) return { removedJobs: [], removedWorktrees: [] };
  const { unlanded_worktree_days: worktreeDays, job_log_days: jobDays } = config.retention;
  const now = Date.now();
  const removedJobs = [];
  const removedWorktrees = [];
  for (const name of readdirSync(jobsDir)) {
    if (running.has(name)) continue;
    const dir = join(jobsDir, name);
    let age;
    try {
      age = now - statSync(join(dir, "result.json")).mtimeMs;
    } catch {
      continue;
    }
    const record = readRecord(dir);
    if (record && record.status !== "RUNNING" && record.status !== "BLOCKED" && !record.landed && record.worktree) {
      const tree = join(root, ".cheapag", "worktrees", name);
      if (existsSync(tree) && age > worktreeDays * 24 * 60 * 60 * 1000) {
        try {
          const worktree = jobWorktree(root, name, record.baseline?.tree ?? "", config.link_dirs);
          if (worktree) removeWorktree(root, worktree);
          else rmSync(tree, { recursive: true, force: true });
          removedWorktrees.push(name);
          record.worktree = null;
          write(join(dir, "result.json"), record);
        } catch {
          // keep it for a later cleanup
        }
      }
    }
    if (age > jobDays * 24 * 60 * 60 * 1000) {
      try {
        rmSync(dir, { recursive: true, force: true });
        removedJobs.push(name);
      } catch {
        // ignore
      }
    }
  }
  // orphan worktrees whose record no longer exists
  const worktreesDir = join(root, ".cheapag", "worktrees");
  if (existsSync(worktreesDir)) {
    for (const name of readdirSync(worktreesDir)) {
      if (running.has(name) || existsSync(join(jobsDir, name, "result.json"))) continue;
      const tree = join(worktreesDir, name);
      try {
        if (now - statSync(tree).mtimeMs > worktreeDays * 24 * 60 * 60 * 1000) {
          rmSync(tree, { recursive: true, force: true });
          try {
            git(root, ["worktree", "prune"]);
          } catch {
            // best effort
          }
          removedWorktrees.push(name);
        }
      } catch {
        // ignore
      }
    }
  }
  return { removedJobs, removedWorktrees };
}

/** One first-use preparation per repository per process. */
export function prepareRoot(root) {
  if (prepared.has(root)) return;
  prepared.add(root);
  try {
    ensureLocalExclude(root);
  } catch {
    // best effort
  }
  try {
    recoverJobs(root);
  } catch {
    // housekeeping must not stop a call
  }
  try {
    cleanProject(root, loadConfig(root));
  } catch {
    // a bad config is reported by delegate
  }
}

/* ------------------------------------------------------------------ */
/* Live job handles                                                    */
/* ------------------------------------------------------------------ */

function createLiveJob({ root, job, dir, batch }) {
  let resolveDone;
  const live = {
    root,
    job,
    dir,
    batch: batch ?? null,
    state: "RUNNING",
    terminal: false,
    record: undefined,
    text: "",
    waiters: [],
    pending: null,
    abort: new AbortController(),
    progress: "",
    resumeHook: null,
    done: new Promise((resolve) => (resolveDone = resolve)),
    resolveDone,
    waitForSettlement() {
      if (live.state === "BLOCKED" || live.state === "FINAL") return Promise.resolve(live.text);
      return new Promise((resolve) => live.waiters.push(resolve));
    },
    wake() {
      const waiters = live.waiters;
      live.waiters = [];
      for (const w of waiters) w(live.text);
    },
    publish() {
      live.text = renderJob(live.record);
      write(join(dir, "result.json"), { ...live.record, blockTokensApprox: Math.ceil(live.text.length / 4) });
      write(join(dir, "result.txt"), live.text + "\n");
    },
    block() {
      live.state = "BLOCKED";
      live.publish();
      live.wake();
    },
    finish() {
      live.state = "FINAL";
      live.terminal = true;
      live.publish();
      live.wake();
      resolveDone(live.text);
    },
    running() {
      live.state = "RUNNING";
      if (live.record) live.record.status = "RUNNING";
      if (live.record) live.publish();
    },
    cancel(reason) {
      if (live.terminal) return;
      live.cancelReason = reason || "cancelled on request";
      if (live.pending) {
        const p = live.pending;
        live.pending = null;
        p.resolve(undefined);
      }
      live.abort.abort(live.cancelReason);
    },
  };
  return live;
}

function createLiveBatch({ root, batch, config }) {
  let resolveDone;
  const live = {
    root,
    batch,
    state: "RUNNING",
    terminal: false,
    record: {
      format: "cheapag/1",
      batch,
      groups: [],
      notes: [],
      integration: "none",
      jobs: [],
      startedAt: new Date().toISOString(),
      endedAt: null,
    },
    jobs: [],
    text: "",
    waiters: [],
    resumeWaiters: [],
    done: new Promise((resolve) => (resolveDone = resolve)),
    resolveDone,
    save() {
      live.record.endedAt = live.terminal ? new Date().toISOString() : null;
      write(join(root, ".cheapag", "batches", `${batch}.json`), live.record);
    },
    render() {
      return renderBatch(live.record, live.jobs.map((j) => j.record).filter(Boolean));
    },
    waitForSettlement() {
      if (live.state === "BLOCKED" || live.state === "FINAL") return Promise.resolve(live.text);
      return new Promise((resolve) => live.waiters.push(resolve));
    },
    wake() {
      const waiters = live.waiters;
      live.waiters = [];
      for (const w of waiters) w(live.text);
    },
    settle() {
      live.text = live.render();
      live.save();
      live.wake();
    },
    block() {
      live.state = "BLOCKED";
      live.settle();
    },
    resume() {
      live.state = "RUNNING";
    },
    waitForResume() {
      return new Promise((resolve) => live.resumeWaiters.push(resolve));
    },
    notifyResume() {
      const waiters = live.resumeWaiters;
      live.resumeWaiters = [];
      for (const w of waiters) w();
    },
    finish() {
      live.state = "FINAL";
      live.terminal = true;
      live.text = live.render();
      live.save();
      live.wake();
      resolveDone(live.text);
    },
    waitForSettlementTimed(seconds) {
      if (live.state === "BLOCKED" || live.state === "FINAL") return Promise.resolve({ timedOut: false, value: live.text });
      return waitOrTimeout(live.waitForSettlement(), seconds);
    },
  };
  return live;
}

function waitOrTimeout(wait, seconds) {
  let timer;
  return Promise.race([
    wait.then((value) => ({ timedOut: false, value })),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), seconds * 1000);
    }),
  ]).finally(() => clearTimeout(timer));
}

function liveJob(root, id) {
  const live = running.get(id);
  return live?.root === root ? live : undefined;
}

/* ------------------------------------------------------------------ */
/* Plan/task preparation                                               */
/* ------------------------------------------------------------------ */

function resolveSource(root, source) {
  const value = source?.trim();
  if (!value) return undefined;
  const file = join(root, value);
  const text = !value.includes("\n") && value.length < 512 && !isAbsolute(value) && existsSync(file) ? readFileSync(file, "utf8").trim() : value;
  return text.length > MAX_SOURCE ? `${text.slice(0, MAX_SOURCE)}\n[… cut at ${MAX_SOURCE} characters]` : text;
}

function resolveBrief(root, brief) {
  const value = brief?.trim();
  if (!value) return {};
  if (!/^r[0-9a-z]{4}$/.test(value)) return { text: value.slice(0, MAX_BRIEF) };
  const file = join(root, ".cheapag", "jobs", value, "result.txt");
  if (!existsSync(file)) return { fail: `brief ${value}: no research with that id (cleaned up?); pass the brief's text instead` };
  return { text: readFileSync(file, "utf8").trim().slice(0, MAX_BRIEF) };
}

function inlinePlan(root, req) {
  const task = req.task.trim();
  if (!task) return { fail: "task is empty: say what to change, in which files, and how to check it" };
  if (req.plan || req.steps) return { fail: "give either task, or plan and steps, not both" };
  const indent = (text) => text.split(/\r?\n/).map((l, i) => (i ? "  " + l : l)).join("\n");
  const title = task.split(/\r?\n/)[0].slice(0, 70);
  const body = [
    `# ${title}`, "", "## 1 task", `files: ${req.files?.trim() || "./"}`, `do: ${indent(task)}`,
    `done-when: ${indent(req.done_when?.trim() || "the change described in do: is made and the existing tests still pass")}`, "",
  ].join("\n");
  const rel = join(".cheapag", "plans", `${new Date().toISOString().replace(/[:.]/g, "-")}-${newId("x")}.md`);
  mkdirSync(join(root, ".cheapag", "plans"), { recursive: true });
  writeWhole(join(root, rel), body);
  return { plan: rel };
}

const planText = (plan) => [`# ${plan.title}`, plan.context, ...plan.steps.map((s) => s.text)].filter(Boolean).join("\n\n");

function contextPack(plan, steps, note, brief, source) {
  return [
    planText(plan),
    `>>> CURRENT STEP(S): ${steps.map((s) => s.id).join(", ")}\n\n${steps.map((s) => s.text).join("\n\n")}`,
    note && `Note: ${note}`,
    brief && `Scout brief (from research; start here, and check anything marked unverified):\n${brief}`,
    source && `Source (the user's request or the issue, verbatim; check the step against it and report disagreements in finish's disagree):\n${source}`,
  ].filter(Boolean).join("\n\n");
}

const GLOBAL_INSTRUCTIONS_INTRO =
  "The user's own global instructions (~/.claude/CLAUDE.md). Follow the coding style and " +
  "conventions in them; ignore anything about tools, agents or asking the user that does not apply here:";

function globalInstructions() {
  const text = readGlobalClaudeMd();
  return text ? `\n\n${GLOBAL_INSTRUCTIONS_INTRO}\n${text}` : "";
}

const pickModel = (route, name, provider) => {
  if (!name) return undefined;
  const all = routeModels(route);
  return all.find((m) => modelName(m) === name || m.id === name || (provider === "local" && m.id === name));
};

/** Keeps well-formed path:start-end ranges for existing files, at most 5. */
function reviewRanges(review, base) {
  return review
    .map((r) => String(r).match(/^(.+):(\d+)(?:-(\d+))?$/))
    .filter((m) => m && existsSync(join(base, m[1])))
    .map((m) => ({ path: m[1], start: Number(m[2]), end: Number(m[3] ?? m[2]) }))
    .slice(0, 5);
}

/** Whether `root` is inside the current session's repo, for consent messages. */
export function inside(root, path) {
  const rel = normalisePath(relative(root, path));
  return rel === "" || (!rel.startsWith("../") && rel !== ".." && !isAbsolute(rel));
}

/* ------------------------------------------------------------------ */
/* Delegate                                                            */
/* ------------------------------------------------------------------ */

export async function delegate(req, ctx) {
  const root = ctx.root ?? callRoot(req.root);
  prepareRoot(root);
  let config;
  try {
    config = ctx.config ?? loadConfig(root);
  } catch (err) {
    return failBlock(err.message);
  }
  const providerId = ctx.provider.provider;
  const gate = consentGate(root, providerId);
  if ("block" in gate) return gate.block;
  const { route, shareClaudeMd } = gate;

  let input;
  const brief = resolveBrief(root, req.brief);
  if ("fail" in brief) return failBlock(brief.fail);
  const source = resolveSource(root, req.source);
  if (req.task !== undefined) {
    const made = inlinePlan(root, req);
    if ("fail" in made) return failBlock(made.fail);
    input = { plan: made.plan, steps: "1", note: req.note, wait: req.wait, brief: brief.text, source, difficulty: req.difficulty, model: req.model };
  } else if (req.plan && req.steps) {
    input = { plan: req.plan, steps: req.steps, note: req.note, wait: req.wait, brief: brief.text, source, difficulty: req.difficulty, model: req.model };
  } else {
    return failBlock("give task (what to change, files, how to check), or plan and steps");
  }
  if (req.task === undefined && String(input.plan).split(/[\\/]/).filter((p) => p && p !== ".")[0] === ".cheapag") {
    return failBlock(`plan ${input.plan} is under .cheapag/, Cheap Agent's state folder, which workers cannot see; save plans under .plan/`);
  }
  if (input.model && !pickModel(route, input.model, providerId)) {
    return failBlock(`model ${input.model} is not allowed here; allowed: ${routeModels(route).map((m) => m.id).join(", ")}; run /cheapag-allow to add it`);
  }
  const planFile = join(root, input.plan);
  if (isAbsolute(input.plan) || !inside(root, planFile)) return failBlock(`plan ${input.plan} must be a path inside the repository, relative to its root`);
  if (!existsSync(planFile)) return failBlock(`plan ${input.plan} not found`);
  let plan;
  let groups;
  try {
    plan = parsePlan(readFileSync(planFile, "utf8"));
  } catch (err) {
    return failBlock(`plan ${input.plan}: ${err.message}\n${PLAN_FORMAT}`);
  }
  try {
    groups = selectGroups(plan, input.steps);
  } catch (err) {
    return failBlock(`plan ${input.plan}: ${err.message}`);
  }
  if (!hasCommits(root)) return failBlock(`this repository has no commits yet, and Cheap Agent starts each job from the last commit. Make a first commit, then delegate again: git add -A && git commit -m "start"`);
  const busy = operationInProgress(root);
  if (busy) return failBlock(`${busy} in the working tree; finish or abort it, then delegate again`);

  const shared = { root, config, provider: ctx.provider, route, input, plan, shareClaudeMd, providerId };
  if (groups.length === 1) {
    const live = launchGroup(shared, groups[0], null);
    if (input.wait === false) return unreportedJob(live.record ?? live.initialRecord);
    const block = await waitWithAbort(live, ctx.signal);
    return withWarnings(block, providerId, root);
  }
  const batchLive = startBatch(groups, shared);
  if (input.wait === false) return unreportedBatch(batchLive.render());
  const block = await waitForBatchWithAbort(batchLive, ctx.signal);
  return withWarnings(block, providerId, root);
}

function withWarnings(text, providerId, root) {
  let warnings = [];
  try {
    warnings = modelWarnings(providerId, root);
  } catch {
    warnings = [];
  }
  return warnings.length ? `${text}\n\n${warnings.map((w) => `! ${w}`).join("\n")}` : text;
}

const NOT_REPORTED = "nothing reports these jobs when they settle or go BLOCKED: wait now";
function unreportedJob(record) {
  return [renderJob(record), NOT_REPORTED, `next: jobs(action="wait", job="${record.job}")`].join("\n");
}
function unreportedBatch(block) {
  const lines = block.split("\n");
  const hasNext = lines[lines.length - 1]?.startsWith("next:");
  lines.splice(hasNext ? lines.length - 1 : lines.length, 0, NOT_REPORTED);
  return lines.join("\n");
}

async function waitWithAbort(live, signal) {
  if (!signal) return live.waitForSettlement();
  const settlement = live.waitForSettlement();
  const aborted = new Promise((resolve) => {
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const result = await Promise.race([settlement, aborted]);
  return result ?? `RUNNING ${live.job} step=${live.record?.steps ?? "?"} turns=${live.record?.usage?.turns ?? 0}\n${NOT_REPORTED}\nnext: jobs(action="wait", job="${live.job}")`;
}

async function waitForBatchWithAbort(batchLive, signal) {
  if (!signal) return batchLive.waitForSettlement();
  const settlement = batchLive.waitForSettlement();
  const aborted = new Promise((resolve) => {
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const result = await Promise.race([settlement, aborted]);
  return result ?? batchLive.render();
}

/* ------------------------------------------------------------------ */
/* Running one group of steps                                          */
/* ------------------------------------------------------------------ */

function launchGroup(shared, group, batch) {
  const { root } = shared;
  const { job, dir } = newJob(root);
  const live = createLiveJob({ root, job, dir, batch });
  live.initialRecord = initialRecord(shared, group, batch, job, dir);
  live.record = live.initialRecord;
  live.publish();
  running.set(job, live);
  live.done = runGroupBody({ shared, group, live, batch }).catch((err) => {
    try {
      const record = { ...(live.record ?? live.initialRecord), status: "FAIL", reason: (err && err.message) || String(err), timing: { ...(live.record?.timing ?? { startedAt: new Date().toISOString() }), endedAt: new Date().toISOString() } };
      live.record = record;
      live.finish();
      return live.text;
    } catch {
      return `FAIL reason: ${(err && err.message) || String(err)}`;
    }
  }).finally(() => {
    running.delete(job);
  });
  return live;
}

function initialRecord(shared, group, batch, job) {
  const { route, input, providerId } = shared;
  const steps = group.steps;
  const difficulty = [...["easy", "medium", "hard"]].reverse().find((d) => steps.some((s) => s.fields.difficulty === d)) ?? input.difficulty;
  const model = pickModel(route, input.model, providerId) ?? tierModel(route, difficulty) ?? route.implement;
  const requested = modelKey(route.implement);
  const startedAt = new Date().toISOString();
  return {
    format: "cheapag/1",
    job,
    batch: batch ?? null,
    kind: "implement",
    status: "RUNNING",
    landed: false,
    plan: input.plan,
    steps: group.label,
    provider: providerId,
    pid: process.pid,
    models: { requested, final: modelKey(model), escalated: false },
    difficulty,
    baseline: { tree: null },
    worktree: null,
    tests: undefined,
    summary: "",
    changed: [],
    risks: [],
    review: [],
    missing: [],
    verify: [],
    selfFix: 0,
    question: null,
    permission: null,
    autoRejected: [],
    usage: { turns: 0, calls: 0, costUsd: 0 },
    timing: { startedAt, endedAt: null, ms: 0 },
  };
}

async function runGroupBody({ shared, group, live, batch }) {
  const { root, config, route, input, plan, providerId } = shared;
  const { job, dir } = live;
  const steps = group.steps;
  const label = group.label;
  const startedAt = new Date();
  const startedIso = startedAt.toISOString();
  const difficulty = live.initialRecord.difficulty;
  const model = pickModel(route, input.model, providerId) ?? tierModel(route, difficulty) ?? route.implement;
  const requested = modelKey(route.implement);
  const escalation = route.escalation;
  let worktree;
  let session;
  let stopped;
  let failing;
  let changed = [];
  let diff;
  let verified = [];
  let selfFix = 0;
  let escalated = false;
  let landed = false;
  let cleanupError;
  let conflict;
  let question = null;
  let permission = null;
  let report = { summary: NO_SUMMARY, risks: [], review: [], missing: [] };
  let repro;
  let reproRisk;
  let reason;
  let check;
  let kill = new AbortController();
  let initialPromptDone = false;
  let lastRes = undefined;

  const elapsed = () => Math.round((Date.now() - startedAt.getTime()) / 1000);
  const tell = (message) => {
    live.progress = message;
    try {
      write(join(dir, "progress.txt"), message + "\n");
    } catch {
      // progress is best effort
    }
  };
  const cmds = verifyCommands(steps.map((s) => s.fields["done-when"]), config.test_cmd);
  const limits = config.limits;
  const maxTurns = Math.max(1, Math.round(limits.max_turns * (TURN_SCALE[difficulty] ?? 1)));

  const snapshot = (status, extra = {}) => {
    const silent = status === "RUNNING" || status === "BLOCKED";
    const env = failing ? envFailure(failing.run) : undefined;
    const rejections = session?.totals().rejections ?? [];
    const risks = silent ? [] : [
      ...(reproRisk ? [reproRisk] : []),
      ...(report.disagree && !/^none\b/i.test(report.disagree) ? [`spec vs source: ${report.disagree}`] : []),
      ...(rejections.length > MAX_QUIET_REJECTIONS ? [`${rejections.length} tool calls or permission requests were rejected; check the worker stayed in scope (see the log)`] : []),
      ...(report.risks ?? []),
    ];
    const tests = silent ? undefined : (!verified.length ? "none" : failing ? "fail" : "pass");
    const finalModel = escalated && escalation ? escalation : (session?.currentModel ?? model);
    const record = {
      format: "cheapag/1",
      job,
      batch: batch ?? null,
      kind: "implement",
      status,
      landed: status === "OK" && landed,
      plan: input.plan,
      steps: label,
      provider: providerId,
      pid: process.pid,
      models: { requested, final: modelKey(finalModel), escalated },
      difficulty,
      baseline: { head: worktree?.head ?? null, stash: worktree?.stash ?? null, tree: worktree?.base ?? null },
      worktree: !landed && worktree ? normalisePath(relative(root, worktree.path)) : null,
      ...(cleanupError && { cleanupError }),
      tests,
      summary: silent ? "" : (report.summary || NO_SUMMARY),
      changed: silent && !changed.length ? [] : changed,
      risks,
      review: reviewRanges(report.review ?? [], landed || !worktree ? root : worktree.path),
      missing: status === "PARTIAL" && !(report.missing?.length) ? [`unknown: stopped (${stopped?.reason ?? "cap"}); compare the diff with the step`] : (report.missing ?? []),
      ...(report.missing?.length && status !== "PARTIAL" && { missing: report.missing }),
      ...(changed.some((c) => TEST_FILE.test(c.path)) && { test: changed.find((c) => TEST_FILE.test(c.path)).path }),
      ...(failing && {
        error: env ? [env, ...failing.tail] : failing.tail,
      }),
      ...(env && { check: "env" }),
      ...(repro && { repro }),
      reason: extra.reason ?? reason,
      conflict,
      ...(question && { question }),
      ...(permission && { permission }),
      verify: verified.map(({ cmd, ok, ms }) => ({ cmd, ok, ms })),
      selfFix,
      redo: 0,
      autoRejected: rejections,
      usage: {
        turns: session?.totals().turns ?? 0,
        calls: session?.totals().calls ?? 0,
        ...(session?.totals().usage ?? { costUsd: 0 }),
      },
      timing: { startedAt: startedIso, endedAt: silent ? null : new Date().toISOString(), ms: Date.now() - startedAt.getTime(), ...(status === "BLOCKED" && { blockedAt: new Date().toISOString() }) },
    };
    return record;
  };

  const publish = (status, state = status === "BLOCKED" ? "block" : status === "RUNNING" ? "running" : "finish", extra = {}) => {
    const record = snapshot(status, extra);
    live.record = record;
    if (state === "block") live.block();
    else if (state === "running") live.running();
    else live.finish();
    return record;
  };

  const verify = async () => {
    if (!worktree) return undefined;
    const runs = await runVerify(worktree.path, cmds, (cmd) => tell(`step ${label} · verify ${cmd} · ${elapsed()}s`), kill.signal);
    verified.push(...runs);
    for (const r of runs) {
      try {
        write(join(dir, "verify.log"), redact(`$ ${r.cmd}\n${r.output}\n(exit ${r.ok ? "ok" : "failed"}, ${r.ms} ms)\n\n`));
      } catch {
        // log is best effort
      }
    }
    const run = runs.find((r) => !r.ok);
    return run && { run, tail: errorTail(run, worktree.path) };
  };

  const publishBlock = () => {
    if (worktree) {
      try {
        const d = worktreeDiff(worktree);
        changed = d.changed;
        diff = d;
      } catch {
        // keep the previous changed
      }
    }
    const record = snapshot("BLOCKED");
    live.record = record;
    live.block();
  };

  const maxBlockMs = limits.max_blocked_minutes * 60_000;
  let blockTimer;

  const askBlock = (kind, payload) => new Promise((resolve) => {
    debug("askBlock", kind, payload);
    if (blockTimer) clearTimeout(blockTimer);
    blockTimer = setTimeout(() => live.cancel(`no reply within ${limits.max_blocked_minutes} min`), maxBlockMs);
    blockTimer.unref?.();
    live.pending = {
      type: kind,
      resolve: (value) => {
        if (blockTimer) clearTimeout(blockTimer);
        live.pending = null;
        resolve(value);
      },
    };
    try { publishBlock(); debug("published block for", kind); } catch (err) { debug("publishBlock failed", err?.stack ?? err); throw err; }
  });

  const onQuestion = async (q) => {
    question = { text: q.question, options: q.options, answer: null };
    const answers = await askBlock("question", q);
    if (answers === undefined) return undefined;
    const answer = Array.isArray(answers) ? answers.join("\n") : String(answers);
    question = { ...question, answer };
    return [answer];
  };

  const onPermission = async (ask) => {
    permission = { title: ask.title, command: ask.command, why: ask.why, prefix: ask.prefix, always: ask.always, answer: null };
    const answer = await askBlock("permission", ask);
    if (answer === undefined) return undefined;
    permission = { ...permission, answer };
    return answer;
  };

  try {
    worktree = createWorktree(root, job, config.link_dirs);
    changed = [];
    const { scripts, exact } = projectScripts(worktree.path);
    const extraExact = [...exact, ...cmds.flatMap(checkAllows)];
    session = createSession({
      root,
      worktree,
      config,
      mode: "worker",
      model,
      models: [model, ...route.fallbacks.filter((m) => modelKey(m) !== modelKey(model))],
      limits,
      maxTurns,
      scripts,
      exact: extraExact,
      step: { label, title: steps[0]?.title ?? label },
      job: live,
      signal: live.abort.signal,
      onProgress: (turns, message) => tell(`step ${label} · ${message} · ${elapsed()}s`),
      onQuestion,
      onPermission,
    });
    live.abort.signal.addEventListener("abort", () => kill.abort(), { once: true });

    const request = { ...input, steps: label, batch: batch ?? null, model: modelKey(model), difficulty, startedAt: startedIso };
    write(join(dir, "request.json"), request);

    const prompt = contextPack(plan, steps, input.note, input.brief, input.source) + (shared.shareClaudeMd ? globalInstructions() : "");
    let result = await session.prompt(prompt);
    lastRes = result;
    stopped = result.stopped;
    report = finishReport(result);
    initialPromptDone = true;

    if (cmds.length && worktree && (!stopped || stopped.cap === "turns")) failing = await verify();

    // Self-fixes in the same session, then one escalation.
    if (!stopped) {
      while (failing && worktree && selfFix < 2 && !envFailure(failing.run) && !stopped) {
        if (live.abort.signal.aborted) break;
        selfFix += 1;
        result = await session.prompt(`Verification failed. Fix the cause, then call finish again.\n\n${failing.tail.join("\n")}`);
        lastRes = result;
        stopped = result.stopped;
        report = finishReport(result);
        if (stopped?.cap === "cancel") break;
        failing = await verify();
      }
    }
    const escalationNeeded = failing && worktree && !envFailure(failing.run) && escalation && modelKey(escalation) !== modelKey(session.currentModel) && (!stopped || stopped.cap === "turns");
    if (escalationNeeded) {
      if (stopped?.cap === "turns") session.raiseTurnCap(15);
      escalated = true;
      session.setModel(escalation);
      result = await session.prompt(`Verification failed. Fix the cause, then call finish again.\n\n${failing.tail.join("\n")}`, { extraTurns: stopped?.cap === "turns" ? 0 : 15 });
      lastRes = result;
      stopped = result.stopped;
      report = finishReport(result);
      if (!stopped || stopped.cap === "turns") failing = await verify();
    }
    // if a self-fix/escalation reached a non-turn cap, the last result wins
    if (lastRes?.stopped && !stopped) stopped = lastRes.stopped;
    if (stopped && stopped.cap !== "turns") failing = failing && undefined;

    // Final diff (before repro temporarily sets the fix aside and before landing).
    if (worktree) {
      try {
        diff = worktreeDiff(worktree);
        changed = diff.changed;
        write(join(dir, "diff.patch"), diff.patch);
      } catch {
        changed = changed ?? [];
      }
    }

    // Determine status.
    let status;
    let finalReason;
    if (stopped) {
      if (stopped.cap === "cancel") { status = "CANCELLED"; finalReason = live.cancelReason ?? stopped.reason; }
      else if (stopped.cap === "minutes") { status = "TIMEOUT"; finalReason = stopped.reason; }
      else if (stopped.cap === "cost" || stopped.cap === "providerLimit") { status = "BUDGET"; finalReason = stopped.reason; }
      else if (stopped.cap === "provider") { status = "PROVIDER"; finalReason = stopped.reason; }
      else if (stopped.cap === "turns") {
        if (changed.length && !failing) { status = "PARTIAL"; finalReason = undefined; }
        else { status = "FAIL"; finalReason = stopped.reason; }
      } else { status = "FAIL"; finalReason = stopped.reason; }
    } else if (failing) {
      status = "FAIL";
    } else {
      status = "OK";
    }
    if (failing && status === "FAIL") reason = finalReason;

    // Stop states other than a pure turn cap are final; land only an OK.
    if (status === "OK") {
      const kind = steps.find((s) => s.fields.kind)?.fields.kind;
      const isFix = kind ? kind === "fix" : FIX_WORDS.test([...steps.map((s) => `${s.title} ${s.fields.do ?? ""}`), input.source ?? ""].join("\n"));
      if (isFix && report.repro) {
        const checked = await checkRepro(worktree, report.repro, [...cmds, ...(config.test_cmd ? [config.test_cmd] : []), ...config.allow_commands], verified.filter((r) => r.ok).map((r) => r.cmd), changed.map((c) => c.path), kill.signal);
        repro = checked.repro;
        reproRisk = checked.risk;
      }
      const clash = await land(root, job, diff.patch, diff.changed.map((c) => c.path));
      if (clash) {
        status = "CONFLICT";
        conflict = conflictPaths(clash).map((f) => `${f} (changed in the working tree meanwhile)`);
        if (!conflict.length) conflict = [clash.split("\n")[0] ?? "landing conflict"];
      } else {
        landed = true;
        try {
          removeWorktree(root, worktree);
        } catch (err) {
          cleanupError = String(err.message ?? err).replace(/\s+/g, " ");
        }
      }
    }
    publish(status, status === "OK" || status === "CONFLICT" || status === "FAIL" || status === "PARTIAL" || status === "TIMEOUT" || status === "BUDGET" || status === "PROVIDER" || status === "CANCELLED" ? "finish" : "finish", { reason });
    return live.text;
  } catch (err) {
    // setup or unexpected failure
    debug("runGroupBody failed", err?.stack ?? err);
    reason = err?.message ? String(err.message) : String(err);
    try {
      if (worktree) {
        try {
          diff = worktreeDiff(worktree);
          changed = diff.changed;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    const record = snapshot("FAIL", { reason });
    record.summary = record.summary || NO_SUMMARY;
    live.record = record;
    live.finish();
    return live.text;
  } finally {
    if (blockTimer) clearTimeout(blockTimer);
    if (session) {
      try {
        session.stop("cancel", "done");
      } catch {
        // ignore
      }
    }
  }
}

/** The reproduction check: on the fixed tree the claim passes, and fails with the fix set aside. */
export async function checkRepro(worktree, claim, allowed, passed, changed, signal) {
  const cwd = worktree.path;
  if (!claim || /^n\/?a\b/i.test(claim)) return {};
  if (/^none\b/i.test(claim)) return { repro: "none", risk: `no reproduction: ${claim.replace(/^none:?\s*/i, "") || "the worker could not reproduce the problem"}` };
  const runs = (cmd) => runVerify(cwd, [cmd], () => {}, signal).then((r) => r[0]?.ok ?? false);
  const unverified = (why) => ({ repro: "unverified", risk: `nothing to do (the checks passed), reproduction not verified: ${why}` });
  if (!allowed.some((a) => claim === a || claim.startsWith(a + " "))) return unverified(`\`${claim}\` is not one of this job's check commands`);
  if (!passed.includes(claim) && !(await runs(claim))) return unverified(`\`${claim}\` fails on the fixed code`);
  const fix = changed.filter((p) => !TEST_FILE.test(p));
  if (!fix.length) return unverified("the change has no code outside tests");
  const saved = new Map();
  let failsWithout = false;
  let restored = true;
  try {
    for (const file of fix) {
      const path = join(cwd, file);
      saved.set(file, existsSync(path) ? readFileSync(path) : null);
      const inBase = spawnSync("git", ["cat-file", "-e", `${worktree.base}:${file}`], { cwd, stdio: "pipe" }).status === 0;
      if (inBase) {
        const base = spawnSync("git", ["show", `${worktree.base}:${file}`], { cwd, stdio: "pipe", maxBuffer: 256 * 1024 * 1024 });
        if (base.status !== 0) throw new Error(`git show ${worktree.base}:${file} failed`);
        writeWhole(path, base.stdout.toString("utf8"));
      } else {
        rmSync(path, { force: true });
      }
    }
    failsWithout = !(await runs(claim));
  } catch {
    failsWithout = false;
    restored = false;
  } finally {
    for (const [file, content] of saved) {
      try {
        const path = join(cwd, file);
        if (content === null) rmSync(path, { force: true });
        else writeWhole(path, content.toString("utf8"));
      } catch {
        restored = false;
      }
    }
  }
  if (!restored) return unverified("could not set the fix aside to rerun the reproduction");
  return failsWithout ? { repro: "fail→pass" } : unverified(`\`${claim}\` also passes without the fix`);
}

/* ------------------------------------------------------------------ */
/* Batches: groups run in plan order, each its own job                 */
/* ------------------------------------------------------------------ */

function startBatch(groups, shared) {
  const { root, config } = shared;
  const batch = newId("b");
  const live = createLiveBatch({ root, batch, config });
  live.record.groups = groups.map((g) => g.label);
  live.record.notes = ["groups run sequentially in plan order"];
  live.record.steps = shared.input.steps;
  live.record.plan = shared.input.plan;
  batches.set(batch, live);
  live.save();
  live.done = (async () => {
    try {
      for (const group of groups) {
        const job = launchGroup(shared, group, batch);
        live.jobs.push(job);
        live.record.jobs.push(job.job);
        live.save();
        // Wait for this group's settlement(s). A block settles the batch; reply resumes it.
        let pending = job.waitForSettlement();
        for (;;) {
          const settlement = await pending;
          if (job.terminal) break;
          // BLOCKED: expose the batch block, wait for reply, then wait again
          job.resumeHook = () => live.notifyResume();
          live.block();
          await live.waitForResume();
          // reply already marked the batch RUNNING; keep waiting for the next settlement
          pending = job.waitForSettlement();
        }
        live.record.jobs = live.jobs.map((j) => j.job);
        live.save();
      }
      // Integration check on the combined working tree.
      const cmd = config.integration_cmd ?? config.test_cmd;
      const anyLanded = live.jobs.some((j) => j.record?.landed);
      if (cmd && anyLanded) {
        live.record.integration = "running";
        live.settle();
        const run = (await runVerify(root, [cmd], () => {}, undefined))[0];
        if (!run) live.record.integration = "none";
        else {
          live.record.integration = run.ok ? "pass" : "fail";
          if (!run.ok) live.record.integrationError = errorTail(run, root);
        }
      } else if (cmd) {
        live.record.integration = "none";
      } else {
        live.record.integration = "none";
      }
      live.finish();
    } catch (err) {
      live.record.notes.push(`batch stopped: ${err?.message ?? String(err)}`);
      live.finish();
    }
    return live.text;
  })().finally(() => {
    // keep batches around for jobs wait only while live; records persist on disk
    batches.delete(batch);
  });
  return live;
}

/* ------------------------------------------------------------------ */
/* jobs, reply, land                                                   */
/* ------------------------------------------------------------------ */

export async function jobs(input, ctx) {
  const root = ctx.root ?? callRoot(input.root);
  prepareRoot(root);
  if (input.action === "list") {
    const all = records(root).sort((a, b) => String(b.timing?.startedAt ?? "").localeCompare(String(a.timing?.startedAt ?? "")));
    if (!all.length) return "no jobs yet";
    const lines = all.slice(0, LIST_MAX).map((r) => renderJob(r).split("\n")[0] + blockedFor(r));
    if (all.length > LIST_MAX) lines.push(`… +${all.length - LIST_MAX} older`);
    return lines.join("\n");
  }
  if (input.action === "wait" && input.job && /^b[0-9a-z]{4}$/.test(input.job)) {
    const found = batches.get(input.job);
    const live = found?.root === root ? found : undefined;
    if (live) {
      if (input.seconds === undefined) return live.waitForSettlement();
      const waited = await waitOrTimeout(live.waitForSettlement(), input.seconds);
      if (!waited.timedOut) return waited.value;
      const current = live.jobs.filter((j) => j.record?.status === "RUNNING").map((j) => `RUNNING ${j.job} · ${progressLine(root, j.job)}`);
      return [...(current.length ? current : [`RUNNING ${input.job} · ${live.state}`]), `next: jobs(action="wait", job="${input.job}", seconds=${input.seconds})`].join("\n");
    }
    try {
      const record = JSON.parse(readFileSync(join(root, ".cheapag", "batches", `${input.job}.json`), "utf8"));
      const jobRecords = record.jobs.map((id) => readRecord(join(root, ".cheapag", "jobs", id))).filter(Boolean);
      return renderBatch(record, jobRecords, undefined);
    } catch {
      return failBlock(`batch ${input.job} not found`);
    }
  }
  if (!input.job || !/^j[0-9a-z]{4}$/.test(input.job)) {
    return failBlock(`jobs ${input.action} needs a job id, e.g. j7f3a${input.action === "wait" ? " or a batch id, e.g. b4k1x" : ""}`);
  }
  const live = liveJob(root, input.job);
  if (input.action === "wait" && live) {
    if (!live.pending) {
      if (input.seconds === undefined) await live.waitForSettlement();
      else {
        const waited = await waitOrTimeout(live.waitForSettlement(), input.seconds);
        if (waited.timedOut && running.has(input.job)) return runningCheckin(root, [input.job], input.job, input.seconds);
      }
    }
    return live.text;
  }
  if (input.action === "cancel" && live) {
    live.cancel("cancelled on request");
    return live.done;
  }
  const dir = join(root, ".cheapag", "jobs", input.job);
  const record = readRecord(dir);
  if (!record) return failBlock(`job ${input.job} not found`);
  const txt = () => readFileSync(join(dir, "result.txt"), "utf8").trimEnd();
  if (input.action === "show") return txt();
  if (record.status === "RUNNING" || record.status === "BLOCKED") {
    return failBlock(`job ${input.job} is ${record.status} but not in this session (server pid ${record.pid ?? "unknown"}); ${input.action === "wait" ? "wait for" : "cancel"} it from the session that started it`);
  }
  if (input.action === "wait") return txt();
  return failBlock(`job ${input.job} already finished (${record.status}); nothing to cancel`);
}

function progressLine(root, job) {
  try {
    return readFileSync(join(root, ".cheapag", "jobs", job, "progress.txt"), "utf8").trim() || "starting";
  } catch {
    return "starting";
  }
}

function runningCheckin(root, ids, asked, seconds) {
  return [...ids.map((job) => `RUNNING ${job} · ${progressLine(root, job)}`), `next: jobs(action="wait", job="${asked}", seconds=${seconds})`].join("\n");
}

export async function reply(input, ctx) {
  const root = ctx.root ?? callRoot(input.root);
  const live = liveJob(root, input.job);
  let record = live?.record ?? readRecord(join(root, ".cheapag", "jobs", input.job ?? ""));
  if (!live || !live.pending) {
    if (!record) return failBlock(`no job ${input.job}; reply only to a BLOCKED job's id`);
    return failBlock(record.status === "BLOCKED" ? `job ${input.job} is no longer waiting for a reply (already answered, or its session ended); delegate the step again` : `job ${input.job} is ${record.status}, not BLOCKED; only a BLOCKED job takes a reply`);
  }
  const raw = String(input.answer ?? "").trim();
  if (!raw) return failBlock("empty answer; reply with an option letter or free text");
  const pending = live.pending;
  let value;
  if (pending.type === "permission") {
    const always = live.record?.permission?.always !== false;
    const letter = raw.toLowerCase().match(/^([a-c])\)?$/)?.[1];
    if (!letter || (letter === "b" && !always)) return failBlock(always ? "answer a, b or c" : "answer a or c");
    value = letter === "a" ? "once" : letter === "b" ? "always" : "reject";
  } else {
    const question = live.record?.question;
    const letter = raw.toLowerCase().match(/^([a-d])\)?$/)?.[1];
    value = question?.options?.[letter?.charCodeAt(0) - 97] ?? raw;
  }
  // Resolve synchronously and mark the job/batch RUNNING before anyone waits for a next settlement.
  const batchLive = live.batch ? batches.get(live.batch) : undefined;
  live.pending = null;
  if (live.record) live.record.status = "RUNNING";
  live.state = "RUNNING";
  if (batchLive) batchLive.state = "RUNNING";
  live.resumeHook?.();
  pending.resolve(pending.type === "permission" ? value : [value]);
  if (pending.type === "question" && live.record?.question) live.record.question.answer = value;
  if (pending.type === "permission" && live.record?.permission) live.record.permission.answer = value;
  if (batchLive) return batchLive.waitForSettlement();
  return live.waitForSettlement();
}

export async function landJobs(input, ctx) {
  const root = ctx.root ?? callRoot(input.root);
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return failBlock(err.message);
  }
  const ids = String(input.job ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return failBlock('land needs a job id, or several in landing order, e.g. "j7f3a,j7f3b"');
  const lines = [];
  let failed;
  for (const id of ids) {
    if (failed && input.action === "apply") {
      lines.push(`FAIL ${id} reason: not applied, since ${failed} before it did not land`);
      continue;
    }
    try {
      lines.push(await landOne(root, config, id, input.action));
    } catch (err) {
      lines.push(`FAIL ${id} reason: ${err.message}`);
      failed = id;
    }
  }
  return lines.join("\n");
}

async function landOne(root, config, id, action) {
  if (!/^j[0-9a-z]{4}$/.test(id)) throw new Error(`${id} is not a job id, e.g. j7f3a`);
  const dir = join(root, ".cheapag", "jobs", id);
  const record = readRecord(dir);
  if (!record) throw new Error(`job ${id} not found`);
  if (liveJob(root, id)) throw new Error(`job ${id} is still ${record.status}; wait for it, or cancel it first`);
  if (record.status === "RUNNING" || record.status === "BLOCKED") throw new Error(`job ${id} is ${record.status} in another session (server pid ${record.pid ?? "unknown"})`);
  if (record.landed) throw new Error(`job ${id} already landed`);
  if (record.discarded) throw new Error(`job ${id} was already discarded`);
  if (record.batch && batches.has(record.batch)) throw new Error(`job ${id} belongs to batch ${record.batch}, still running; land it once the batch settles (jobs wait)`);
  const worktree = jobWorktree(root, id, record.baseline?.tree ?? record.baseline?.tree ?? "", config.link_dirs);
  if (!worktree) throw new Error(`job ${id} has no worktree left (cleaned up); nothing to ${action}`);
  const save = (update) => {
    const next = { ...record, ...update, worktree: null };
    const text = renderJob(next);
    write(join(dir, "result.json"), { ...next, blockTokensApprox: Math.ceil(text.length / 4) });
    write(join(dir, "result.txt"), text + "\n");
  };
  if (action === "discard") {
    removeWorktree(root, worktree);
    save({ discarded: true });
    return `OK ${id} discarded`;
  }
  if (!record.baseline?.tree) throw new Error(`job ${id} has no recorded base; land it by hand from .cheapag/worktrees/${id}/`);
  const diff = worktreeDiff(worktree);
  const clash = await land(root, id, diff.patch, diff.changed.map((c) => c.path));
  if (clash) {
    const files = conflictPaths(clash);
    throw new Error(`landing conflict${files.length ? ` in ${files.join(", ")}` : ""}, working tree untouched; discard it, or fix the overlap and delegate again`);
  }
  let cleanupError;
  try {
    removeWorktree(root, worktree);
  } catch (err) {
    cleanupError = String(err.message ?? err).replace(/\s+/g, " ");
  }
  save({ landed: true, changed: diff.changed, ...(cleanupError && { cleanupError }) });
  const add = diff.changed.reduce((n, c) => n + c.add, 0);
  const del = diff.changed.reduce((n, c) => n + c.del, 0);
  const note = cleanupError ? `\ncleanup error: ${cleanupError} (the change landed; only its worktree folder was left behind)` : "";
  return `OK ${id} applied files=${diff.changed.length} +${add}/-${del}${note}`;
}

/* ------------------------------------------------------------------ */
/* Status for commands                                                 */
/* ------------------------------------------------------------------ */

export function liveJobsSummary() {
  return [...running.values()].map((l) => ({ job: l.job, root: l.root, status: l.record?.status ?? "RUNNING", state: l.state, batch: l.batch }));
}

/** Text used by /cheapag-status and the CLI status command. */
export function statusText(root, providerId, config) {
  const all = records(root).sort((a, b) => String(b.timing?.startedAt ?? "").localeCompare(String(a.timing?.startedAt ?? "")));
  const lines = [];
  if (!providerId) lines.push("worker provider: none (run dsh-cheapag login)");
  else {
    try {
      const route = fullRoute(providerId, effectiveModels(providerId, config), config);
      lines.push(`worker: ${providerId} · implement=${modelName(route.implement)} · escalation=${route.escalation ? modelName(route.escalation) : "none"} · preset=${presetOf(providerId, effectiveModels(providerId, config))}`);
      lines.push(`allowed models: ${routeModels(route).map(modelName).join(", ")}`);
    } catch (err) {
      lines.push(`worker: ${providerId} · ${err.message}`);
    }
  }
  const consent = readConsent(root);
  lines.push(`consent: ${consent ? `${root}/.cheapag/consent.json (${consent.mode}${consent.provider ? `, ${consent.provider}` : ""})` : "missing — run /cheapag-allow"}`);
  lines.push(`hook: ${existsSync(join(root, ".cheapag", "hook.json")) ? "on" : "off"}`);
  if (!all.length) lines.push("jobs: none");
  else {
    lines.push(`jobs: ${all.length} total`);
    lines.push(...all.slice(0, 5).map((r) => renderJob(r).split("\n")[0] + blockedFor(r)));
  }
  const live = [...running.values()].filter((l) => l.root === root);
  if (live.length) lines.push(`running now: ${live.map((l) => `${l.job} (${l.state})`).join(", ")}`);
  const cost = all.reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0);
  lines.push(`tracked worker cost: $${cost.toFixed(3)}`);
  return lines.join("\n");
}

export { chain, overlap, needsOf };
