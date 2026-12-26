import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import {
  PRESET_NAMES, PROVIDERS, authFile, configHome, detectProvider, loadConfig, localServer, ollamaEndpoint, providerLabel, readUserConfig,
  resolveEndpoint, updateUserConfig, usableProviders, userConfigFile,
} from "./config.js";
import { acceptRoute, describe, hasGlobalClaudeMd, readConsent, writeConsent } from "./consent.js";
import { cleanProject, statusText } from "./jobs.js";
import { effectiveModels, fullRoute, modelName, presetOf, routeModels } from "./routing.js";
import { ensureLocalExclude } from "./git.js";
import { loadConfig as loadCfg } from "./config.js";

/** Shared implementations of the user-only slash commands and CLI subcommands. */

export const ALLOW_USAGE = "usage: /cheapag-allow [--zdr-only | --models <provider/model,...>] [--share-claude-md | --no-share-claude-md]";
const SHARE_FLAG = "--share-claude-md";
const NO_SHARE_FLAG = "--no-share-claude-md";

function ensureConsentExcluded(root) {
  return ensureLocalExclude(root);
}

/** /cheapag-allow [--zdr-only | --models a,b] [--share-claude-md] */
export async function runAllow(root, rawInput = "") {
  const tokens = String(rawInput).trim().split(/\s+/).filter(Boolean);
  const shareFlags = tokens.filter((t) => t === SHARE_FLAG || t === NO_SHARE_FLAG);
  const args = tokens.filter((t) => t !== SHARE_FLAG && t !== NO_SHARE_FLAG);
  if (new Set(shareFlags).size > 1) return { ok: false, text: ALLOW_USAGE };
  let consent;
  if (args.length === 0) consent = { mode: "all" };
  else if (args.length === 1 && args[0] === "--zdr-only") consent = { mode: "zdr-only" };
  else if (args.length === 2 && args[0] === "--models" && args[1].split(",").some((m) => m.trim())) {
    consent = { mode: "models", models: args[1].split(",").map((m) => m.trim()).filter(Boolean) };
  } else return { ok: false, text: ALLOW_USAGE };

  const provider = detectProvider();
  if (!provider) return { ok: false, text: "no worker provider; run `dsh-cheapag login` in a terminal first" };
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return { ok: false, text: err.message };
  }
  const hadGlobal = hasGlobalClaudeMd();
  const share = shareFlags.includes(SHARE_FLAG) ? (hadGlobal ? "yes" : "missing") : shareFlags.includes(NO_SHARE_FLAG) ? "no" : "unasked";
  const record = {
    ...consent,
    ...(share === "yes" && { shareClaudeMd: true }),
    provider: provider.provider,
    approvedAt: new Date().toISOString(),
  };
  writeConsent(root, record, config);
  const lines = [`✓ ${root}: code may go to ${providerLabel(provider.provider)} (${describe(record)})`];
  if (hadGlobal) {
    if (share === "yes") lines.push("✓ your global ~/.claude/CLAUDE.md goes to the worker too (this repo only)");
    else if (share === "no") lines.push("  your global ~/.claude/CLAUDE.md is not sent");
    else lines.push("? your global ~/.claude/CLAUDE.md is not sent; add --share-claude-md to let the worker read it for this repo");
  }
  if (ensureConsentExcluded(root)) lines.push("✓ .cheapag/ added to .git/info/exclude (local, never committed)");
  try {
    const gateRoute = (await import("./consent.js")).consentGate(root, provider.provider);
    const cfg = loadConfig(root);
    const route = fullRoute(provider.provider, effectiveModels(provider.provider, cfg), cfg);
    lines.push(`  models: ${routeModels(route).map(modelName).join(", ")}`);
  } catch {
    // the gate's own message appears on the next delegate
  }
  return { ok: true, text: lines.join("\n") };
}

/** /cheapag-status */
export async function runStatus(root) {
  const provider = detectProvider();
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return { ok: false, text: err.message };
  }
  return { ok: true, text: statusText(root, provider?.provider, config) };
}

/** /cheapag-provider [id] */
export async function runProvider(root, rawInput = "") {
  const args = String(rawInput).trim().split(/\s+/).filter(Boolean);
  const usable = usableProviders();
  const current = detectProvider()?.provider;
  if (!args.length || (args.length === 1 && args[0] === "--list")) {
    if (!usable.length) return { ok: false, text: "no provider set up; run `dsh-cheapag login` in a terminal" };
    const lines = ["Providers set up:", ...usable.map((id) => `  ${id}  ${providerLabel(id)}${id === current ? "  (in use)" : ""}`)];
    const missing = PROVIDERS.filter((p) => !usable.includes(p.id)).map((p) => p.label);
    if (missing.length) lines.push(`Not set up: ${missing.join(", ")}. Add one with \`dsh-cheapag login\`.`);
    return { ok: true, text: lines.join("\n") };
  }
  if (args.length !== 1) return { ok: false, text: "usage: /cheapag-provider [<provider id>]" };
  const wanted = args[0].toLowerCase();
  const target = PROVIDERS.find((p) => p.id === wanted || p.label.toLowerCase() === wanted)?.id;
  if (!target) return { ok: false, text: `"${args[0]}" is not a provider; use one of ${PROVIDERS.map((p) => p.id).join(", ")}` };
  if (!usable.includes(target)) return { ok: false, text: `${providerLabel(target)} is not set up yet; run \`dsh-cheapag login\` in a terminal and pick it` };
  if (target === current) return { ok: true, text: `already using ${providerLabel(target)}` };

  const userFile = userConfigFile();
  const userBefore = existsSync(userFile) ? readFileSync(userFile, "utf8") : undefined;
  const consentFile = join(root, ".cheapag", "consent.json");
  const consentBefore = existsSync(consentFile) ? readFileSync(consentFile, "utf8") : undefined;
  const rollBack = () => {
    if (userBefore === undefined) rmSync(userFile, { force: true });
    else writeFileSync(userFile, userBefore);
    if (consentBefore === undefined) rmSync(consentFile, { force: true });
    else writeFileSync(consentFile, consentBefore);
  };
  const lines = [];
  updateUserConfig((cfg) => ({ ...cfg, provider: target }));
  lines.push(`Switching the worker from ${current ? providerLabel(current) : "nothing"} to ${providerLabel(target)}`);
  const consent = readConsent(root);
  if (consent && consent.provider !== target) {
    if (consent.mode === "models") {
      lines.push(`! This repo's consent names ${providerLabel(consent.provider)} models (${describe(consent)}); run /cheapag-allow here for ${providerLabel(target)}`);
    } else {
      const config = loadConfig(root);
      const route = fullRoute(target, effectiveModels(target, config), config);
      const moved = { mode: consent.mode, provider: target, approvedAt: new Date().toISOString() };
      writeConsent(root, moved, config);
      lines.push(`✓ ${basename(root)}: consent moved to ${providerLabel(target)} (${describe(moved)}); it now covers:`);
      lines.push(`  send: code from this repo → ${providerLabel(target)}: ${routeModels(route).map((m) => m.id).join(", ")}`);
    }
  }
  const check = await checkProvider(target);
  if (!check.ok) {
    rollBack();
    lines.push(`✗ ${check.line}`);
    lines.push(`Still using ${current ? providerLabel(current) : "no provider"}; nothing changed`);
    return { ok: false, text: lines.join("\n") };
  }
  lines.push(`✓ ${check.line}`);
  lines.push(`✓ Now using ${providerLabel(target)}; the next job runs on it`);
  return { ok: true, text: lines.join("\n") };
}

/** Lightweight live check: asks the provider for its model list with the configured credentials. */
export async function checkProvider(providerId, configOverride) {
  try {
    const config = configOverride ?? loadConfig(process.cwd());
    const route = fullRoute(providerId, effectiveModels(providerId, config), config);
    const endpoint = resolveEndpoint(providerId, config, route.implement.id);
    const url = `${String(endpoint.baseUrl).replace(/\/+$/, "")}/models`;
    const headers = { Accept: "application/json" };
    if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (res.status === 404) return { ok: true, line: `${providerLabel(providerId)} is configured (its /models endpoint is not exposed, so the key was not live-checked)` };
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, line: `${providerLabel(providerId)} check failed: HTTP ${res.status}${text ? ` — ${text.slice(0, 200)}` : ""}` };
    }
    return { ok: true, line: `${providerLabel(providerId)} answered ${endpoint.model ? `for ${endpoint.model}` : ""}`.trim() };
  } catch (err) {
    return { ok: false, line: `${providerLabel(providerId)} check failed: ${err?.message ?? err}` };
  }
}

/** /cheapag-model ... (text form of the upstream picker). */
export async function runModel(root, rawInput = "") {
  const tokens = String(rawInput).trim().split(/\s+/).filter(Boolean);
  const provider = detectProvider();
  let providerId = provider?.provider;
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return { ok: false, text: err.message };
  }
  if (!providerId) {
    const chosen = config.provider;
    providerId = chosen ?? undefined;
  }
  const show = () => {
    if (!providerId) return "no worker provider; run `dsh-cheapag login` in a terminal";
    try {
      const models = effectiveModels(providerId, config);
      const route = fullRoute(providerId, models, config);
      const lines = [
        `provider: ${providerLabel(providerId)} (${providerId}) · preset=${presetOf(providerId, models)}`,
        `implement: ${modelName(route.implement)}`,
        ...(route.medium ? [`medium: ${modelName(route.medium)}`] : []),
        ...(route.hard ? [`hard: ${modelName(route.hard)}`] : []),
        ...(route.escalation ? [`escalation: ${modelName(route.escalation)}`] : []),
        `research: ${modelName(route.research)}`,
        `fallbacks: ${route.fallbacks.length ? route.fallbacks.map(modelName).join(", ") : "(none)"}`,
        `configured overrides: ${JSON.stringify(models)}`,
        "",
        "usage: /cheapag-model preset cheapest|balanced|strongest",
        "       /cheapag-model <implement|medium|hard|research|escalation> <model>",
        "       /cheapag-model fallback <model1,model2|none>",
        "       /cheapag-model clear <role>|reset",
      ];
      return lines.join("\n");
    } catch (err) {
      return err.message;
    }
  };
  if (!tokens.length || tokens[0] === "show") return { ok: true, text: show() };
  if (!providerId) return { ok: false, text: "no worker provider; run `dsh-cheapag login` in a terminal" };
  const user = (() => {
    try {
      return readUserConfig();
    } catch (err) {
      return {};
    }
  })();
  const normalize = (value) => {
    if (!value) return value;
    return value.startsWith(`${providerId}/`) ? value : `${providerId}/${value}`;
  };
  if (tokens[0] === "preset") {
    const name = tokens[1];
    if (!name || !PRESET_NAMES.includes(name)) return { ok: false, text: `preset must be one of ${PRESET_NAMES.join(", ")}` };
    if (providerId === "local" || (providerId === "ollama" && (config.ollama ?? ollamaEndpoint())?.endpoint === "local")) {
      return { ok: false, text: `${providerLabel(providerId)} has no presets; its configured model is the route` };
    }
    updateUserConfig((cfg) => ({ ...cfg, preset: name }));
    config = loadConfig(root);
    return { ok: true, text: `preset set to ${name}\n${show()}` };
  }
  if (tokens[0] === "reset") {
    updateUserConfig((cfg) => {
      const next = { ...cfg };
      delete next.models;
      return next;
    });
    config = loadConfig(root);
    return { ok: true, text: `worker model overrides cleared\n${show()}` };
  }
  if (tokens[0] === "clear") {
    const role = tokens[1];
    if (!role) return { ok: false, text: "usage: /cheapag-model clear <role|fallback>" };
    updateUserConfig((cfg) => {
      const models = { ...(cfg.models ?? {}) };
      if (role === "fallback") delete models.fallback;
      else if (["implement", "medium", "hard", "research", "escalation"].includes(role)) delete models[role];
      return { ...cfg, models };
    });
    config = loadConfig(root);
    return { ok: true, text: `cleared ${role}\n${show()}` };
  }
  if (tokens[0] === "fallback") {
    const value = tokens[1];
    if (value === undefined) return { ok: false, text: "usage: /cheapag-model fallback <model1,model2|none>" };
    updateUserConfig((cfg) => {
      const models = { ...(cfg.models ?? {}) };
      if (value === "none") delete models.fallback;
      else models.fallback = value.split(",").map((v) => normalize(v.trim())).filter(Boolean);
      return { ...cfg, models };
    });
    config = loadConfig(root);
    return { ok: true, text: `fallback updated\n${show()}` };
  }
  const [role, value] = tokens;
  if (!["implement", "medium", "hard", "research", "escalation"].includes(role) || !value) {
    return { ok: false, text: `unknown arguments\n${show()}` };
  }
  updateUserConfig((cfg) => ({ ...cfg, models: { ...(cfg.models ?? {}), [role]: normalize(value) } }));
  config = loadConfig(root);
  return { ok: true, text: `${role} set to ${normalize(value)}\n${show()}` };
}

/** /cheapag-clean */
export async function runClean(root) {
  let config;
  try {
    config = loadConfig(root);
  } catch (err) {
    return { ok: false, text: err.message };
  }
  const removed = cleanProject(root, config);
  const lines = [];
  lines.push(`removed ${removed.removedJobs.length} old job folder(s)${removed.removedJobs.length ? `: ${removed.removedJobs.join(", ")}` : ""}`);
  lines.push(`removed ${removed.removedWorktrees.length} old worktree(s)${removed.removedWorktrees.length ? `: ${removed.removedWorktrees.join(", ")}` : ""}`);
  lines.push(`kept: unlanded worktrees younger than ${config.retention.unlanded_worktree_days} day(s), job logs younger than ${config.retention.job_log_days} day(s)`);
  return { ok: true, text: lines.join("\n") };
}

/** /cheapag-hook [on|off] */
export async function runHook(root, rawInput = "") {
  const arg = String(rawInput).trim().toLowerCase();
  const flag = join(root, ".cheapag", "hook.json");
  if (arg && arg !== "on" && arg !== "off") return { ok: false, text: "usage: /cheapag-hook [on | off]" };
  if (arg === "on") {
    mkdirSync(join(root, ".cheapag"), { recursive: true });
    writeFileSync(flag, JSON.stringify({ on: true }) + "\n");
  } else if (arg === "off") {
    rmSync(flag, { force: true });
  }
  let guardLines = 20;
  try {
    guardLines = loadConfig(root).guard_lines;
  } catch {
    // default text
  }
  const on = existsSync(flag);
  return {
    ok: true,
    text: on
      ? `✓ edit guard on for ${root}: write/edit and shell file writes in this repo are denied with a pointer to cheapag_delegate (.plan/ is exempt). Set CHEAPAG_ALLOW_EDITS=1 to bypass. (Per-turn edit-count/line limits are not enforced by the DSH port.)`
      : `✓ edit guard off for ${root}: the frontier model's edits are not limited.`,
  };
}

/** /cheapag-ping */
export async function runPing(root) {
  const provider = detectProvider();
  if (!provider) return { ok: false, text: "FAIL reason: no worker provider; run `dsh-cheapag login` in a terminal" };
  let config;
  try {
    config = root ? loadConfig(root) : readUserConfig();
  } catch (err) {
    return { ok: false, text: `FAIL reason: ${err.message}` };
  }
  let route;
  try {
    route = fullRoute(provider.provider, effectiveModels(provider.provider, config), config);
  } catch (err) {
    return { ok: false, text: `FAIL reason: ${err.message}` };
  }
  const check = await checkProvider(provider.provider, config);
  if (!check.ok) return { ok: false, text: `FAIL reason: ${check.line}` };
  return {
    ok: true,
    text: `OK cheapag(dsh) v${await packageVersion()} provider=${provider.provider} via=${provider.via} preset=${presetOf(provider.provider, effectiveModels(provider.provider, config))} model=${route.implement.id}${root ? ` root=${root}` : ""}`,
  };
}

async function packageVersion() {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "?";
  }
}

export { SHARE_FLAG, NO_SHARE_FLAG };
