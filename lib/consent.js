import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { loadConfig, localServer, ollamaEndpoint, providerLabel } from "./config.js";
import { effectiveModels, foreignModels, fullRoute, modelName, presetOf, routeModels } from "./routing.js";
import { failBlock, renderConsent } from "./report.js";

/**
 * Consent: nothing leaves the repo until the user opts in with
 * /cheapag-allow in DSH or `dsh-cheapag allow` in a terminal. The record is
 * <repo>/.cheapag/consent.json; no model-facing tool can write it.
 */

const file = (root) => join(root, ".cheapag", "consent.json");
const globalClaudeMd = () => join(homedir(), ".claude", "CLAUDE.md");

export function hasGlobalClaudeMd() {
  try {
    const stats = statSync(globalClaudeMd());
    return stats.isFile() && stats.size > 0;
  } catch {
    return false;
  }
}

export function readGlobalClaudeMd() {
  try {
    return readFileSync(globalClaudeMd(), "utf8").trim();
  } catch {
    return "";
  }
}

export function readConsent(root) {
  try {
    if (!existsSync(file(root))) return undefined;
    const c = JSON.parse(readFileSync(file(root), "utf8"));
    const valid = ["all", "zdr-only", "models"].includes(c.mode) && typeof c.provider === "string" &&
      (c.mode !== "models" || (Array.isArray(c.models) && c.models.every((m) => typeof m === "string")));
    return valid ? c : undefined;
  } catch {
    return undefined;
  }
}

function ollamaIsLocal() {
  try {
    return ollamaEndpoint()?.endpoint === "local";
  } catch {
    return false;
  }
}

function routeNames(route, config) {
  const provider = route.implement.providerID;
  const url = provider === "local" ? (config.local ?? localServer())?.base_url
    : provider === "ollama" && ollamaIsLocal() ? ollamaEndpoint()?.base_url : undefined;
  return routeModels(route).map((m) => modelName(m) + (url ? `@${url}` : ""));
}

export function writeConsent(root, consent, config) {
  mkdirSync(join(root, ".cheapag"), { recursive: true });
  const cfg = config ?? loadConfig(root);
  const route = consent.mode === "models" ? undefined : routeNames(fullRoute(consent.provider, effectiveModels(consent.provider, cfg), cfg), cfg);
  writeFileSync(file(root), JSON.stringify({ ...consent, ...(route ? { route } : { route: undefined }), approvedAt: new Date().toISOString() }, null, 2) + "\n");
}

/** Records the current route as the consented one after switching provider. */
export function acceptRoute(root, provider) {
  const consent = readConsent(root);
  if (!consent) return;
  const config = loadConfig(root);
  const route = consent.mode === "models" ? undefined : routeNames(fullRoute(provider, effectiveModels(provider, config), config), config);
  writeConsent(root, { ...consent, provider, ...(route ? { route } : {}) }, config);
}

export function routeMoved(root, consent) {
  const checksRoute = consent.provider === "openrouter" || consent.provider === "local" || (consent.provider === "ollama" && ollamaIsLocal());
  if (!checksRoute) return false;
  try {
    const config = loadConfig(root);
    const models = effectiveModels(consent.provider, config);
    return !!consent.route && JSON.stringify(consent.route) !== JSON.stringify(routeNames(fullRoute(consent.provider, models, config), config));
  } catch {
    return false;
  }
}

export function presetHere(provider, root = process.cwd()) {
  try {
    const config = loadConfig(root);
    return presetOf(provider, effectiveModels(provider, config));
  } catch {
    return "custom";
  }
}

export function modelWarnings(provider, root = process.cwd()) {
  try {
    const config = loadConfig(root);
    const models = effectiveModels(provider, config);
    const route = fullRoute(provider, models, config);
    return foreignModels(provider, models).map(({ role, name }) =>
      `models.${role} names ${name}, which is not a model on ${providerLabel(provider)}; it is ignored and the worker runs ${modelName(route.implement)}. Fix it in cheapag.json or run dsh-cheapag model`);
  } catch {
    return [];
  }
}

function retention(provider, m) {
  if (provider === "ollama") return ollamaIsLocal() ? "zero" : "not stated";
  if (provider === "local") return "zero";
  if (provider === "openrouter") return "upstream";
  if (provider === "opencode-go" && /^(deepseek|qwen)/.test(m.id)) return "zero";
  return "not stated";
}

function allowed(provider, consent, m) {
  if (consent.mode === "all") return true;
  if (consent.mode === "models") return consent.models.includes(modelName(m));
  return provider === "openrouter" || retention(provider, m) === "zero";
}

function withZdr(m) {
  const options = m.options ?? {};
  return { ...m, options: { ...options, provider: { ...(options.provider ?? {}), zdr: true } } };
}

function configuredRoute(root, provider) {
  try {
    const config = loadConfig(root);
    return { models: effectiveModels(provider, config), config };
  } catch {
    return undefined;
  }
}

export function consentGate(root, provider) {
  const consent = readConsent(root);
  const configured = configuredRoute(root, provider);
  const providerConfig = configured?.config ?? loadConfig(root);
  const full = fullRoute(provider, configured?.models, providerConfig);
  if (!consent || consent.provider !== provider || routeMoved(root, consent)) return { block: consentBlock(root, provider, full, providerConfig) };
  const zdr = consent.mode === "zdr-only" && provider === "openrouter";
  const pick = (ms) => ms.filter((m) => !!m && allowed(provider, consent, m)).map((m) => (zdr ? withZdr(m) : m));
  const [implement, ...fallbacks] = pick([full.implement, ...full.fallbacks, full.escalation]);
  if (!implement) return { block: failBlock(`no allowed model for ${providerLabel(provider)} under this repo's consent (${describe(consent)}); ask the user to widen it with /cheapag-allow`) };
  const [escalation] = pick([full.escalation]);
  const others = (m) => modelName(m) !== modelName(implement) && modelName(m) !== modelName(escalation ?? implement);
  const [research, ...researchFallbacks] = pick([full.research, ...full.researchFallbacks]);
  return {
    shareClaudeMd: consent.shareClaudeMd === true,
    consent,
    route: {
      implement,
      fallbacks: fallbacks.filter(others),
      escalation: escalation && modelName(escalation) !== modelName(implement) ? escalation : undefined,
      research: research ?? implement,
      researchFallbacks: research ? researchFallbacks : fallbacks.filter(others),
      medium: pick([full.medium])[0],
      hard: pick([full.hard])[0],
    },
  };
}

function describeMode(c) {
  if (c.mode === "all") return "all models";
  if (c.mode === "zdr-only") return "zero-retention only";
  return `models ${c.models.join(", ")}`;
}

export const describe = (c) => describeMode(c) + (c.shareClaudeMd ? ", global CLAUDE.md shared" : "");

function consentBlock(root, provider, full, config) {
  const models = routeModels(full);
  const main = routeModels({ ...full, fallbacks: [], researchFallbacks: [] }).map((m) => m.id);
  const extra = models.map((m) => m.id).filter((id) => !main.includes(id));
  const ids = main.join(", ") + (extra.length ? ` (+fallbacks ${extra.join(", ")})` : "");
  let local;
  let ollama;
  try {
    if (provider === "local") local = config.local ?? localServer();
    if (provider === "ollama") ollama = ollamaEndpoint();
  } catch {
    // report config damage where the config is read
  }
  const retentionLine = provider === "openrouter"
    ? "depends on the upstream provider OpenRouter routes to; data_collection \"deny\" is always on; zdr-only adds OpenRouter's zero-data-retention routing (zdr)"
    : ollama
      ? ollama.endpoint === "local"
        ? "nothing leaves this machine: your own Ollama keeps what it is set up to keep"
        : "Ollama Cloud's terms (ollama.com); retention is not stated here"
      : local
        ? "up to the endpoint: your own server keeps what it is set up to keep; a gateway or vendor keeps what its terms say"
        : models.map((m) => `${m.id} = ${retention(provider, m) === "zero" ? "zero retention" : "not stated"}`).join("; ");
  const recipient = ollama
    ? ollama.endpoint === "local" ? `your local Ollama at ${ollama.base_url}` : "Ollama Cloud (ollama.com)"
    : local ? `custom endpoint at ${local.base_url}` : providerLabel(provider);
  return renderConsent({
    repo: basename(root),
    send: `code from this repo → ${recipient}: ${ids}`,
    retention: retentionLine,
    approve: "ask the user to run /cheapag-allow in DSH (or dsh-cheapag allow in a terminal in this repo); add --models a,b or --zdr-only to narrow it; never approve yourself",
  });
}

export { fullRoute };
