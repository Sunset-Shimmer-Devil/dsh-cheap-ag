import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { classifyCommand, isHardDenied, commandPrefix, bashWritesFile, projectScripts } from "../lib/permissions.js";
import { parsePlan, selectGroups, PLAN_FORMAT } from "../lib/plan.js";
import { loadConfig, providerLabel } from "../lib/config.js";
import { effectiveModels, fullRoute, modelName, routeModels, presetOf } from "../lib/routing.js";
import { baseConfig, makeRepo, setUserConfig, startLLM } from "./fake-llm.js";
import { editGuard } from "../lib/edit-guard.js";
import { runAllow, runClean, runHook, runModel, runStatus, checkProvider } from "../lib/user-actions.js";
import { writeConsent } from "../lib/consent.js";

test("permissions: allowed, askable and hard-denied commands", () => {
  assert.equal(classifyCommand("node tests/run.js", { exact: ["node tests/run.js"] }).allowed, true);
  assert.equal(classifyCommand("mkdir scratch", { onBlockedCommand: "ask" }).askable, true);
  const denied = classifyCommand("mkdir scratch", { onBlockedCommand: "deny" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.askable, undefined);
  assert.equal(isHardDenied("npm install lodash"), true);
  assert.equal(isHardDenied("git push origin main"), true);
  assert.equal(classifyCommand("npm install lodash", { onBlockedCommand: "ask" }).hard, true);
  assert.equal(classifyCommand("ls 2>/dev/null", {}).allowed, true);
  assert.equal(classifyCommand("echo hi > out.txt", { onBlockedCommand: "ask" }).allowed, false);
  assert.equal(classifyCommand("git status", {}).allowed, true);
  assert.equal(classifyCommand("git -C sub status", {}).allowed, true);
  assert.equal(commandPrefix("mkdir scratch more"), "mkdir scratch");
  assert.equal(bashWritesFile("echo hi > out.txt"), true);
  assert.equal(bashWritesFile("sed -i 's/a/b/' file"), true);
  assert.equal(bashWritesFile("node tests/run.js"), false);
  // every segment must be allowed
  assert.equal(classifyCommand("git status && npm install foo", { onBlockedCommand: "ask" }).hard, true);
});

test("projectScripts: package scripts and make targets become allowed", () => {
  const repo = makeRepo({
    "package.json": JSON.stringify({ scripts: { test: "node test.js", build: "node build.js" } }),
    "Makefile": "all:\n\techo hi\ncheck:\n\techo ok\n",
  });
  const { scripts, exact } = projectScripts(repo);
  assert.deepEqual(scripts, ["npm run test", "pnpm run test", "yarn run test", "bun run test", "yarn test", "npm run build", "pnpm run build", "yarn run build", "bun run build", "yarn build", "npm test", "npm t", "pnpm test"]);
  assert.deepEqual(exact.sort(), ["make", "make all", "make check"]);
  assert.equal(classifyCommand("npm run build", { scripts }).allowed, true);
  assert.equal(classifyCommand("make check", { exact }).allowed, true);
});

test("plan: grammar, steps grouping and refusal of multi-change steps", () => {
  const plan = parsePlan("# Two changes\n\nContext paragraph.\n\n## s1 first\nfiles: a.js\ndo: set a to 1\ndone-when: `node tests/a.js`\nkind: change\n\n## 2 second\nfiles: b.js\ndo: set b to 2\ndone-when: `node tests/b.js`\nneeds: 1\n");
  assert.equal(plan.title, "Two changes");
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.steps[0].id, "1");
  const groups = selectGroups(plan, "1,2");
  assert.deepEqual(groups.map((g) => g.label), ["1", "2"]);
  assert.deepEqual(selectGroups(plan, "1-2")[0].steps.map((s) => s.id), ["1", "2"]);
  assert.throws(() => selectGroups(plan, "3"), /step 3 not found/);
  assert.throws(() => parsePlan("# T\n## 1 x\nfiles: a\ndo: 1. one; 2. two; 3. three\ndone-when: `true`\n"), /lists 3 changes/);
  assert.throws(() => parsePlan("no title"), /no H1 title/);
  assert.match(PLAN_FORMAT, /Plan format: one "# <title>" line/);
});

test("routing: local endpoint route, preset lookup and model names", () => {
  const config = { provider: "local", local: { base_url: "http://127.0.0.1:9/v1", model: "m1" }, models: {}, openrouter: {}, prices: {}, preset: undefined };
  const models = effectiveModels("local", config);
  const route = fullRoute("local", models, config);
  assert.equal(modelName(route.implement), "local/m1");
  assert.equal(modelName(route.research), "local/m1");
  assert.equal(route.escalation, undefined);
  assert.equal(presetOf("local", models), "custom");
  // defaults for a hosted provider
  setUserConfig({ provider: "deepseek" });
  const cfg = loadConfig(process.cwd());
  const dsRoute = fullRoute("deepseek", effectiveModels("deepseek", cfg), cfg);
  assert.equal(modelName(dsRoute.implement), "deepseek/deepseek-flash");
  assert.equal(modelName(dsRoute.escalation), "deepseek/deepseek-v4-pro");
  assert.equal(presetOf("deepseek", effectiveModels("deepseek", cfg)), "balanced");
  assert.equal(providerLabel("deepseek"), "DeepSeek");
});

test("config: project cheapag.json overrides merge with the user config; provider is user-only", () => {
  const repo = makeRepo({ "cheapag.json": JSON.stringify({ limits: { max_turns: 9 }, allow_commands: ["npm run lint"], link_dirs: ["vendor"] }), "a.txt": "x\n" });
  setUserConfig({ provider: "local", local: { base_url: "http://127.0.0.1:9/v1", model: "m" }, limits: { max_turns: 5, max_minutes: 3 }, allow_commands: ["npm run test"] });
  const cfg = loadConfig(repo);
  assert.equal(cfg.limits.max_turns, 9);
  assert.equal(cfg.limits.max_minutes, 3);
  assert.deepEqual(cfg.allow_commands, ["npm run lint"]);
  assert.deepEqual(cfg.link_dirs, ["vendor"]);
  const bad = makeRepo({ "cheapag.json": JSON.stringify({ provider: "deepseek" }), "a.txt": "x\n" });
  assert.throws(() => loadConfig(bad), /provider can only be set/);
  const badDirs = makeRepo({ "cheapag.json": JSON.stringify({ link_dirs: ["../escape"] }), "a.txt": "x\n" });
  assert.throws(() => loadConfig(badDirs), /must be a path inside the repository/);
});

test("edit guard: denies direct file edits and shell writes only when hook.json is on", () => {
  const repo = makeRepo({ "src/a.js": "export const a = 1;\n", "package.json": JSON.stringify({ type: "module" }) });
  mkdirSync(join(repo, ".cheapag"), { recursive: true });
  writeFileSync(join(repo, ".cheapag", "hook.json"), JSON.stringify({ on: true }));
  const ctx = { workingDirectory: { get: () => repo } };
  const agent = { session: {} };
  const call = (name, args) => ({ name, arguments: args, agent });
  assert.match(editGuard(ctx, call("write", { file_path: "src/a.js" })).reason, /edit guard is on/);
  assert.equal(editGuard(ctx, call("write", { file_path: ".plan/step.md" })), undefined);
  assert.equal(editGuard(ctx, call("write", { file_path: "/tmp/outside-cheapag.txt" })), undefined);
  assert.match(editGuard(ctx, call("bash", { command: "echo hi > out.txt" })).reason, /write files are denied/);
  assert.equal(editGuard(ctx, call("bash", { command: "node tests/run.js" })), undefined);
  assert.equal(editGuard(ctx, call("bash", { command: "echo hi > .plan/step.md" })), undefined);
  assert.equal(editGuard(ctx, call("read", { file_path: "src/a.js" })), undefined);
  const previous = process.env.CHEAPAG_ALLOW_EDITS;
  process.env.CHEAPAG_ALLOW_EDITS = "1";
  assert.equal(editGuard(ctx, call("write", { file_path: "src/a.js" })), undefined);
  if (previous === undefined) delete process.env.CHEAPAG_ALLOW_EDITS;
  else process.env.CHEAPAG_ALLOW_EDITS = previous;
  writeFileSync(join(repo, ".cheapag", "hook.json"), "{}\n");
  // turning the flag off removes the guard file
  return runHook(repo, "off").then((res) => {
    assert.match(res.text, /edit guard off/);
    assert.equal(existsSync(join(repo, ".cheapag", "hook.json")), false);
    assert.equal(editGuard(ctx, call("write", { file_path: "src/a.js" })), undefined);
  });
});

test("user actions: allow writes consent and excludes .cheapag; status and clean work", async () => {
  const repo = makeRepo({ "a.txt": "x\n" });
  const llm = await startLLM([]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    writeFileSync(join(repo, "cheapag.json"), JSON.stringify({ test_cmd: "true" }));
    const res = await runAllow(repo, "");
    assert.equal(res.ok, true);
    assert.match(res.text, /code may go to Custom endpoint \(all models\)/);
    assert.match(res.text, /models: local\/fake-cheap/);
    assert.match(res.text, /\.cheapag\/ added to \.git\/info\/exclude/);
    assert.match(readFileSync(join(repo, ".git", "info", "exclude"), "utf8"), /\.cheapag\//);
    const status = await runStatus(repo);
    assert.match(status.text, /worker: local/);
    assert.match(status.text, /consent: .*consent\.json/);
    const hook = await runHook(repo, "on");
    assert.match(hook.text, /edit guard on/);
    const cleaned = await runClean(repo);
    assert.match(cleaned.text, /removed 0 old job folder/);
    const badAllow = await runAllow(repo, "--nonsense");
    assert.equal(badAllow.ok, false);
    const model = await runModel(repo, "implement other-model");
    assert.equal(model.ok, true);
    assert.match(model.text, /implement set to local\/other-model/);
    const config = loadConfig(repo);
    assert.equal(config.models.implement, "local/other-model");
  } finally {
    await llm.close();
  }
});

test("checkProvider: uses GET /models with the configured key", async () => {
  const llm = await startLLM([]);
  try {
    setUserConfig(baseConfig(llm));
    const ok = await checkProvider("local");
    assert.equal(ok.ok, true);
    assert.match(ok.line, /answered/);
  } finally {
    await llm.close();
  }
});
