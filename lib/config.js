import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { readJson } from "./util.js";

/**
 * Configuration, providers and credentials.
 *
 * The port keeps upstream cheap-ag's file locations and schema:
 *   - user config:    ~/.config/cheapag/config.json
 *   - project config: <repo>/cheapag.json
 * The only new credential store is ~/.config/cheapag/auth.json (mode 0600),
 * written by `dsh-cheapag login`; existing OpenCode auth.json API logins and
 * provider environment variables are also read.
 */

export const PRESET_NAMES = ["cheapest", "balanced", "strongest"];
export const HARD_TASKS = ["delegate", "self", "sonnet"];
export const TAKE_OVER = ["sonnet", "self", "ask"];
export const ON_BLOCKED_COMMAND = ["ask", "deny"];
export const DIFFICULTIES = ["easy", "medium", "hard"];

export const PROVIDERS = [
  { id: "opencode-go", label: "OpenCode Go", baseUrl: "https://opencode.ai/inference/go/openai/v1", env: ["OPENCODE_GO_API_KEY", "OPENCODE_API_KEY"] },
  { id: "openrouter", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", env: ["OPENROUTER_API_KEY"] },
  { id: "deepseek", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", env: ["DEEPSEEK_API_KEY"] },
  { id: "ollama", label: "Ollama", baseUrl: null, env: ["OLLAMA_API_KEY"] },
  { id: "commandcode", label: "Command Code", baseUrl: "https://api.commandcode.ai/provider/v1", env: ["COMMANDCODE_API_KEY"] },
  { id: "opencode", label: "OpenCode Zen", baseUrl: "https://opencode.ai/zen/v1", env: ["OPENCODE_ZEN_API_KEY", "OPENCODE_API_KEY"] },
  { id: "local", label: "Custom endpoint", baseUrl: null, env: [] },
];

export const providerLabel = (id) => PROVIDERS.find((p) => p.id === id)?.label ?? id;
export const LOGIN_COMMAND = "dsh-cheapag login";
export const NO_PROVIDER = `FAIL reason: no worker provider; run ${LOGIN_COMMAND}`;

export const OLLAMA_URLS = { local: "http://127.0.0.1:11434/v1", cloud: "https://ollama.com/v1" };
export const OLLAMA_KEY_ENV = "OLLAMA_API_KEY";
export const OLLAMA_LOCAL_URL = OLLAMA_URLS.local;
export const OLLAMA_CLOUD_URL = OLLAMA_URLS.cloud;

export const configHome = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "cheapag");
export const userConfigFile = () => join(configHome(), "config.json");
export const authFile = () => join(configHome(), "auth.json");

const DEFAULTS = {
  link_dirs: ["node_modules", ".venv", "venv", "vendor"],
  allow_commands: ["npx tsc --noEmit"],
  limits: { max_turns: 25, max_minutes: 20, max_cost_usd: 0.5, max_parallel: 3, max_blocked_minutes: 60, repro_by_turns: 30, takeover_calls: 15 },
  retention: { unlanded_worktree_days: 2, job_log_days: 7 },
  models: {},
  openrouter: {},
  prices: {},
  escalation_skip_at: 0.8,
  guard_lines: 20,
  hard_tasks: "delegate",
  takeover: "ask",
  on_blocked_command: "ask",
};
const BUILD_OUTPUT = /^(dist|build|out|\.next|\.nuxt|target|coverage)$/;
const NAME_RE = /^[\w.-]+\/\S+$/;
const ROLE_NAMES = ["implement", "medium", "hard", "research", "escalation"];

export function privateHost(url) {
  let host;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") return true;
  if (host.includes(":")) return /^f[cd]/.test(host) || host.startsWith("fe80:");
  if (!host.includes(".")) return true;
  if (/\.(lan|home|internal|home\.arpa)$/.test(host)) return true;
  const ip = host.split(".").map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = ip;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

function parsePrice(raw, file, field) {
  if (raw === undefined) return undefined;
  const p = raw;
  if (typeof p !== "object" || p === null || !["input", "output"].every((k) => typeof p[k] === "number" && p[k] >= 0)) {
    throw new Error(`${file}: ${field} must be { "input": <USD per million tokens>, "output": <USD per million tokens> }`);
  }
  return { input: p.input, output: p.output };
}

function parseLocal(local, file) {
  if (typeof local !== "object" || local === null || Array.isArray(local)) throw new Error(`${file}: local must be an object`);
  const { base_url, model, api_key_file, api_key_env, context, output, price } = local;
  if (typeof base_url !== "string" || !/^https?:\/\/\S+$/.test(base_url)) throw new Error(`${file}: local.base_url must be an http(s) URL, e.g. http://127.0.0.1:8080/v1`);
  if (base_url.startsWith("http:") && !privateHost(base_url)) throw new Error(`${file}: local.base_url with plain http must be this machine or a private network; use https`);
  if (typeof model !== "string" || !model.trim()) throw new Error(`${file}: local.model must be the server's model id`);
  if (api_key_file !== undefined && (typeof api_key_file !== "string" || !isAbsolute(api_key_file))) throw new Error(`${file}: local.api_key_file must be an absolute path`);
  if (api_key_env !== undefined && (typeof api_key_env !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(api_key_env))) throw new Error(`${file}: local.api_key_env must be an environment variable name, e.g. MY_GATEWAY_KEY`);
  if (api_key_file !== undefined && api_key_env !== undefined) throw new Error(`${file}: local takes api_key_file or api_key_env, not both`);
  const priceValue = parsePrice(price, file, "local.price");
  for (const [key, v] of [["context", context], ["output", output]]) {
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v <= 0)) throw new Error(`${file}: local.${key} must be a positive whole number of tokens`);
  }
  return {
    base_url: base_url.replace(/\/+$/, ""),
    model: model.trim(),
    ...(api_key_file !== undefined && { api_key_file }),
    ...(api_key_env !== undefined && { api_key_env }),
    ...(priceValue !== undefined && { price: priceValue }),
    ...(context !== undefined && { context }),
    ...(output !== undefined && { output }),
  };
}

function parseOllama(raw, file) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: ollama must be an object`);
  const { endpoint, model, base_url, api_key_env, context, output, price } = raw;
  if (endpoint !== "local" && endpoint !== "cloud") throw new Error(`${file}: ollama.endpoint must be "local" or "cloud"`);
  const defaults = OLLAMA_URLS[endpoint];
  const base = base_url === undefined ? defaults : base_url;
  if (typeof base !== "string" || !/^https?:\/\/\S+$/.test(base)) throw new Error(`${file}: ollama.base_url must be an http(s) URL, e.g. ${defaults}`);
  if (base.startsWith("http:") && !privateHost(base)) throw new Error(`${file}: ollama.base_url with plain http must be this machine or a private network; use https`);
  if (endpoint === "local" && (typeof model !== "string" || !model.trim())) throw new Error(`${file}: ollama.model must be the local server's model id, e.g. "llama3.2"`);
  if (model !== undefined && (typeof model !== "string" || !model.trim())) throw new Error(`${file}: ollama.model must be a model id`);
  const keyEnv = api_key_env ?? (endpoint === "cloud" ? OLLAMA_KEY_ENV : undefined);
  if (keyEnv !== undefined && (typeof keyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv))) throw new Error(`${file}: ollama.api_key_env must be an environment variable name, e.g. ${OLLAMA_KEY_ENV}`);
  const priceValue = parsePrice(price, file, "ollama.price");
  for (const [key, v] of [["context", context], ["output", output]]) {
    if (v !== undefined && (typeof v !== "number" || !Number.isInteger(v) || v <= 0)) throw new Error(`${file}: ollama.${key} must be a positive whole number of tokens`);
  }
  return {
    endpoint,
    base_url: base.replace(/\/+$/, ""),
    ...(model !== undefined && { model: model.trim() }),
    ...(keyEnv !== undefined && { api_key_env: keyEnv }),
    ...(priceValue !== undefined && { price: priceValue }),
    ...(context !== undefined && { context }),
    ...(output !== undefined && { output }),
  };
}

function parsePrices(raw, file) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: prices must be an object mapping model names to { input, output }`);
  const out = {};
  for (const [name, value] of Object.entries(raw)) out[name] = parsePrice(value, file, `prices.${name}`);
  return out;
}

function readConfigFile(file) {
  if (!existsSync(file)) return {};
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${file}: ${err.message}`);
  }
  let value;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err.message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${file} must hold a JSON object`);
  const isUser = file === userConfigFile();
  const { provider, local, ollama, preset, test_cmd, integration_cmd, link_dirs, allow_commands, limits, retention, models, openrouter, prices, escalation_skip_at, guard_lines, hard_tasks, takeover, on_blocked_command } = value;
  if (provider !== undefined) {
    if (!isUser) throw new Error(`${file}: provider can only be set in ${userConfigFile()}`);
    if (typeof provider !== "string" || !PROVIDERS.some((p) => p.id === provider)) throw new Error(`${file}: provider must be a provider id, e.g. openrouter`);
  }
  if (local !== undefined) {
    if (!isUser) throw new Error(`${file}: local can only be set in ${userConfigFile()}, never in a repo`);
    parseLocal(local, file);
  }
  if (ollama !== undefined) {
    if (!isUser) throw new Error(`${file}: ollama can only be set in ${userConfigFile()}, never in a repo`);
    parseOllama(ollama, file);
  }
  if (preset !== undefined) {
    if (!isUser) throw new Error(`${file}: preset can only be set in ${userConfigFile()}`);
    if (!PRESET_NAMES.includes(preset)) throw new Error(`${file}: preset must be one of ${[...PRESET_NAMES, "custom"].join(", ")}`);
  }
  if (test_cmd !== undefined && (typeof test_cmd !== "string" || !test_cmd.trim())) throw new Error(`${file}: test_cmd must be a non-empty string`);
  if (integration_cmd != null && (typeof integration_cmd !== "string" || !integration_cmd.trim())) throw new Error(`${file}: integration_cmd must be a non-empty string`);
  let dirs;
  if (link_dirs !== undefined) {
    if (!Array.isArray(link_dirs) || link_dirs.some((d) => typeof d !== "string" || !d.trim())) throw new Error(`${file}: link_dirs must be a list of directory paths`);
    dirs = link_dirs.map((dir) => {
      const parts = dir.split(/[\\/]+/).filter(Boolean);
      if (isAbsolute(dir) || parts.includes("..")) throw new Error(`${file}: link_dirs entry "${dir}" must be a path inside the repository`);
      if (BUILD_OUTPUT.test(parts.at(-1))) throw new Error(`${file}: link_dirs entry "${dir}" is build output, which is never linked`);
      return parts.join("/");
    });
  }
  if (allow_commands !== undefined && (!Array.isArray(allow_commands) || allow_commands.some((c) => typeof c !== "string" || !c.trim()))) {
    throw new Error(`${file}: allow_commands must be a list of commands`);
  }
  if (limits !== undefined && (typeof limits !== "object" || limits === null || Array.isArray(limits))) throw new Error(`${file}: limits must be an object`);
  const caps = {};
  for (const key of ["max_turns", "max_minutes", "max_cost_usd", "max_parallel", "max_blocked_minutes", "repro_by_turns", "takeover_calls"]) {
    const v = limits?.[key];
    if (v === undefined) continue;
    const whole = ["max_turns", "max_parallel", "repro_by_turns", "takeover_calls"].includes(key);
    const min = key === "takeover_calls" ? 0 : Number.MIN_VALUE;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || (whole && !Number.isInteger(v))) {
      throw new Error(`${file}: limits.${key} must be a ${min ? "positive" : "non-negative"} ${whole ? "whole number" : "number"}`);
    }
    caps[key] = v;
  }
  if (retention !== undefined && (typeof retention !== "object" || retention === null || Array.isArray(retention))) throw new Error(`${file}: retention must be an object`);
  const keep = {};
  for (const key of ["unlanded_worktree_days", "job_log_days"]) {
    const v = retention?.[key];
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`${file}: retention.${key} must be a number of days (0 or more)`);
    keep[key] = v;
  }
  if (models !== undefined && (typeof models !== "object" || models === null || Array.isArray(models))) throw new Error(`${file}: models must be an object`);
  const roles = models ?? {};
  for (const role of ROLE_NAMES) if (roles[role] !== undefined && (typeof roles[role] !== "string" || !NAME_RE.test(roles[role]))) throw new Error(`${file}: models.${role} must be a provider/model name, e.g. openrouter/deepseek/deepseek-v4.1-flash`);
  if (roles.fallback !== undefined && (!Array.isArray(roles.fallback) || !roles.fallback.every((v) => typeof v === "string" && NAME_RE.test(v)))) throw new Error(`${file}: models.fallback must be a list of provider/model names`);
  if (roles.variants !== undefined && (typeof roles.variants !== "object" || roles.variants === null || Array.isArray(roles.variants) || Object.values(roles.variants).some((v) => typeof v !== "string"))) throw new Error(`${file}: models.variants must map model names to an effort`);
  if (openrouter !== undefined) {
    if (typeof openrouter !== "object" || openrouter === null || Array.isArray(openrouter)) throw new Error(`${file}: openrouter must be an object`);
    const rest = Object.keys(openrouter).filter((k) => k !== "quantizations");
    if (rest.length) throw new Error(`${file}: openrouter only takes quantizations`);
    if (openrouter.quantizations !== undefined && (!Array.isArray(openrouter.quantizations) || !openrouter.quantizations.length || openrouter.quantizations.some((v) => typeof v !== "string" || !v.trim()))) throw new Error(`${file}: openrouter.quantizations must be a non-empty list of quantization names`);
  }
  const parsedPrices = parsePrices(prices, file);
  if (escalation_skip_at !== undefined && (typeof escalation_skip_at !== "number" || !(escalation_skip_at > 0 && escalation_skip_at <= 1))) throw new Error(`${file}: escalation_skip_at must be a number above 0 and at most 1`);
  if (hard_tasks !== undefined && !HARD_TASKS.includes(hard_tasks)) throw new Error(`${file}: hard_tasks must be one of ${HARD_TASKS.join(", ")}`);
  if (takeover !== undefined && !TAKE_OVER.includes(takeover)) throw new Error(`${file}: takeover must be one of ${TAKE_OVER.join(", ")}`);
  if (on_blocked_command !== undefined && !ON_BLOCKED_COMMAND.includes(on_blocked_command)) throw new Error(`${file}: on_blocked_command must be one of ${ON_BLOCKED_COMMAND.join(", ")}`);
  if (guard_lines !== undefined && (typeof guard_lines !== "number" || !Number.isInteger(guard_lines) || guard_lines <= 0)) throw new Error(`${file}: guard_lines must be a positive whole number`);
  return {
    ...(provider !== undefined && { provider }),
    ...(local !== undefined && { local: parseLocal(local, file) }),
    ...(ollama !== undefined && { ollama: parseOllama(ollama, file) }),
    ...(preset !== undefined && { preset }),
    ...(test_cmd !== undefined && { test_cmd }),
    ...(integration_cmd != null && { integration_cmd }),
    ...(dirs && { link_dirs: dirs }),
    ...(allow_commands !== undefined && { allow_commands: allow_commands.map((c) => c.trim()) }),
    limits: caps,
    retention: keep,
    ...(models !== undefined && { models: roles }),
    ...(openrouter !== undefined && { openrouter }),
    ...(parsedPrices !== undefined && { prices: parsedPrices }),
    ...(escalation_skip_at !== undefined && { escalation_skip_at }),
    ...(guard_lines !== undefined && { guard_lines }),
    ...(hard_tasks !== undefined && { hard_tasks }),
    ...(takeover !== undefined && { takeover }),
    ...(on_blocked_command !== undefined && { on_blocked_command }),
  };
}

export function loadConfig(root) {
  const [mine, repo] = [readConfigFile(userConfigFile()), readConfigFile(join(root || process.cwd(), "cheapag.json"))];
  return {
    ...DEFAULTS,
    ...mine,
    ...repo,
    limits: { ...DEFAULTS.limits, ...mine.limits, ...repo.limits },
    retention: { ...DEFAULTS.retention, ...mine.retention, ...repo.retention },
    models: { ...mine.models, ...repo.models },
    openrouter: { ...DEFAULTS.openrouter, ...mine.openrouter, ...repo.openrouter },
    prices: { ...DEFAULTS.prices, ...mine.prices, ...repo.prices },
  };
}

/** Reads only the user-level config, throwing on damage. */
export function readUserConfig() {
  return readConfigFile(userConfigFile());
}

/** "Always allow": appends `prefix` to allow_commands in the repo's cheapag.json, preserving the rest. */
export function addAllowCommand(root, prefix) {
  const file = join(root, "cheapag.json");
  const json = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const list = Array.isArray(json.allow_commands) ? json.allow_commands : [];
  if (!list.includes(prefix)) json.allow_commands = [...list, prefix];
  writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
}

/** Updates the user config atomically with a mutation callback. */
export function updateUserConfig(fn) {
  const file = userConfigFile();
  const current = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const next = fn({ ...current });
  mkdirSync(configHome(), { recursive: true });
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  return next;
}

export function localServer() {
  const file = userConfigFile();
  if (!existsSync(file)) return undefined;
  const value = JSON.parse(readFileSync(file, "utf8"));
  return value?.local === undefined ? undefined : parseLocal(value.local, file);
}

export function ollamaEndpoint() {
  const file = userConfigFile();
  if (!existsSync(file)) {
    return process.env[OLLAMA_KEY_ENV] ? { endpoint: "cloud", base_url: OLLAMA_URLS.cloud, api_key_env: OLLAMA_KEY_ENV } : undefined;
  }
  const value = JSON.parse(readFileSync(file, "utf8"));
  if (value?.ollama !== undefined) return parseOllama(value.ollama, file);
  if (process.env[OLLAMA_KEY_ENV]) return { endpoint: "cloud", base_url: OLLAMA_URLS.cloud, api_key_env: OLLAMA_KEY_ENV };
  return undefined;
}

/** Provider chosen in the user config, or undefined. */
export function chosenProvider() {
  const value = readJson(userConfigFile(), {});
  return typeof value?.provider === "string" ? value.provider : undefined;
}

/** Reads the API key for a provider from our auth store, OpenCode's store, or the environment. */
export function savedKey(providerId) {
  const ours = readJson(authFile(), {});
  const a = ours?.providers?.[providerId] ?? ours?.[providerId];
  if (typeof a === "string" && a.trim()) return a.trim();
  if (a && typeof a === "object" && typeof a.apiKey === "string" && a.apiKey.trim()) return a.apiKey.trim();
  if (a && typeof a === "object" && typeof a.key === "string" && a.key.trim()) return a.key.trim();

  const opencode = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const oc = readJson(join(opencode, "opencode", "auth.json"), {});
  const entry = oc?.[providerId];
  if (entry && typeof entry === "object" && typeof entry.key === "string" && entry.key.trim()) return entry.key.trim();
  if (entry && typeof entry === "object" && typeof entry.access === "string" && entry.access.trim() && entry.type === "api") return entry.access.trim();
  return undefined;
}

export function envKey(providerId) {
  const def = PROVIDERS.find((p) => p.id === providerId);
  for (const name of def?.env ?? []) {
    const v = process.env[name];
    if (v && v.trim()) return v.trim();
  }
  return undefined;
}

/** Whether a provider has usable credentials/configuration. */
export function providerConfigured(providerId) {
  try {
    if (providerId === "local") return !!localServer();
    if (providerId === "ollama") {
      const o = ollamaEndpoint();
      if (!o) return false;
      return o.endpoint === "local" || !!(process.env[o.api_key_env ?? OLLAMA_KEY_ENV] || savedKey("ollama") || envKey("ollama"));
    }
    return !!(savedKey(providerId) || envKey(providerId));
  } catch {
    return false;
  }
}

export function usableProviders() {
  return PROVIDERS.map((p) => p.id).filter((id) => providerConfigured(id));
}

/** Which provider the worker uses: chosen-if-usable, else Ollama, else custom endpoint, else first logged-in. */
export function detectProvider() {
  try {
    const chosen = PROVIDERS.find((p) => p.id === chosenProvider())?.id;
    const usable = usableProviders();
    if (chosen && usable.includes(chosen)) return { provider: chosen, via: chosen === "local" || chosen === "ollama" ? "config" : "login" };
    if (providerConfigured("ollama")) return { provider: "ollama", via: "config" };
    if (providerConfigured("local")) return { provider: "local", via: "config" };
    const first = usable.find((id) => id !== "local" && id !== "ollama");
    return first ? { provider: first, via: "login" } : undefined;
  } catch {
    return undefined;
  }
}

/** Writes one API key into our auth store (mode 0600). */
export function saveKey(providerId, key) {
  mkdirSync(configHome(), { recursive: true });
  const current = readJson(authFile(), { version: 1, providers: {} });
  current.version = 1;
  current.providers = { ...(current.providers || {}), [providerId]: key };
  writeFileSync(authFile(), JSON.stringify(current, null, 2) + "\n", { mode: 0o600 });
}

/** An OpenAI-compatible endpoint for a provider, including key presence. */
export function resolveEndpoint(providerId, config, model) {
  const def = PROVIDERS.find((p) => p.id === providerId);
  if (!def) throw new Error(`unknown provider ${providerId}`);
  if (providerId === "local") {
    const local = config.local ?? localServer();
    if (!local) throw new Error(`no custom endpoint configured; run ${LOGIN_COMMAND}`);
    let apiKey = local.api_key_env ? process.env[local.api_key_env] : undefined;
    if (!apiKey && local.api_key_file) {
      try {
        apiKey = readFileSync(local.api_key_file, "utf8").trim();
      } catch (err) {
        throw new Error(`cannot read local.api_key_file: ${err.message}`);
      }
    }
    if (!apiKey) apiKey = savedKey("local") || envKey("local");
    const id = model ?? local.model;
    return {
      provider: providerId,
      baseUrl: local.base_url,
      apiKey,
      model: id,
      price: local.price ?? config.prices?.[`local/${id}`] ?? config.prices?.[id],
      context: local.context,
      output: local.output,
    };
  }
  if (providerId === "ollama") {
    const ollama = config.ollama ?? ollamaEndpoint();
    if (!ollama) throw new Error(`no Ollama endpoint configured; run ${LOGIN_COMMAND}`);
    const apiKey = (ollama.api_key_env ? process.env[ollama.api_key_env] : undefined) || (ollama.endpoint === "cloud" ? savedKey("ollama") : undefined);
    const price = ollama.price ?? config.prices?.[`ollama/${model ?? ollama.model}`];
    return {
      provider: providerId,
      baseUrl: ollama.base_url,
      apiKey,
      model: model ?? (ollama.endpoint === "local" ? ollama.model : undefined),
      price,
      context: ollama.context,
      output: ollama.output,
    };
  }
  const apiKey = savedKey(providerId) || envKey(providerId);
  if (!apiKey) throw new Error(`no API key for ${def.label}; run ${LOGIN_COMMAND}`);
  return {
    provider: providerId,
    baseUrl: def.baseUrl,
    apiKey,
    model,
    price: config.prices?.[`${providerId}/${model}`],
  };
}

