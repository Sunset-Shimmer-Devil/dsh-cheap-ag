import { loadConfig, localServer, ollamaEndpoint, providerLabel, DIFFICULTIES, PRESET_NAMES } from "./config.js";

/**
 * Model routing. Ported from cheap-ag's default role table and presets:
 * one worker model per role, fallback chains on provider limits, and a
 * stronger escalation model for a failed verification.
 */

// Default models per provider and role (implement list = implement + fallbacks).
export const ROLES = {
  ollama: {
    implement: ["deepseek-v4.1-flash:cloud", "glm-5.3-flash:cloud", "qwen3.7-plus:cloud"],
    research: ["qwen3.8-flash:cloud", "deepseek-v4.1-flash:cloud"],
    escalation: "glm-5.3:cloud",
  },
  "opencode-go": {
    implement: ["deepseek-v4.1-flash", "qwen3.7-plus", "glm-5.3", "kimi-k3"],
    research: ["qwen3.8-flash", "deepseek-v4.1-flash"],
    escalation: "deepseek-v4-pro",
  },
  openrouter: {
    implement: ["deepseek/deepseek-v4.1-flash", "qwen/qwen3.7-plus", "z-ai/glm-5.3", "moonshotai/kimi-k3"],
    research: ["qwen/qwen3.8-flash", "deepseek/deepseek-v4.1-flash"],
    escalation: "z-ai/glm-5.3-flash",
  },
  opencode: {
    implement: ["deepseek-v4.1-flash", "glm-5.3", "kimi-k3"],
    research: ["qwen3.8-flash", "deepseek-v4.1-flash"],
    escalation: "deepseek-v4-pro",
  },
  deepseek: { implement: ["deepseek-flash"], research: ["deepseek-flash"], escalation: "deepseek-v4-pro" },
  commandcode: { implement: ["deepseek/deepseek-v4.1-flash"], research: ["deepseek/deepseek-v4.1-flash"], escalation: "deepseek/deepseek-v4-pro" },
};

export const PRESETS = {
  ollama: {
    cheapest: { implement: "ollama/deepseek-v4.1-flash:cloud" },
    balanced: { implement: "ollama/deepseek-v4.1-flash:cloud" },
    strongest: { implement: "ollama/glm-5.3:cloud" },
  },
  "opencode-go": {
    cheapest: { implement: "opencode-go/deepseek-v4.1-flash" },
    balanced: { implement: "opencode-go/deepseek-v4.1-flash" },
    strongest: { implement: "opencode-go/glm-5.3", medium: "opencode-go/glm-5.3" },
  },
  opencode: {
    cheapest: { implement: "opencode/deepseek-v4.1-flash" },
    balanced: { implement: "opencode/deepseek-v4.1-flash" },
    strongest: { implement: "opencode/glm-5.3", medium: "opencode/glm-5.3" },
  },
  openrouter: {
    cheapest: { implement: "openrouter/deepseek/deepseek-v4.1-flash" },
    balanced: { implement: "openrouter/deepseek/deepseek-v4.1-flash" },
    strongest: { implement: "openrouter/z-ai/glm-5.3", medium: "openrouter/z-ai/glm-5.3" },
  },
  deepseek: {
    cheapest: { implement: "deepseek/deepseek-flash" },
    balanced: { implement: "deepseek/deepseek-flash" },
    strongest: { implement: "deepseek/deepseek-v4-pro" },
  },
  commandcode: {
    cheapest: { implement: "commandcode/deepseek/deepseek-v4.1-flash" },
    balanced: { implement: "commandcode/deepseek/deepseek-v4.1-flash" },
    strongest: { implement: "commandcode/deepseek/deepseek-v4-pro" },
  },
};

function localEndpoint(provider) {
  if (provider === "local") return true;
  if (provider !== "ollama") return false;
  try {
    return ollamaEndpoint()?.endpoint === "local";
  } catch {
    return false;
  }
}

function localRoles(config) {
  const local = config?.local ?? localServer();
  if (!local) throw new Error("no local server configured; run dsh-cheapag login");
  return { implement: [local.model], research: [local.model] };
}

function ollamaRoles(config) {
  const ollama = config?.ollama ?? ollamaEndpoint();
  if (!ollama) throw new Error("no Ollama endpoint configured; run dsh-cheapag login");
  if (ollama.endpoint === "cloud") return ROLES.ollama;
  return { implement: [ollama.model], research: [ollama.model] };
}

const rolesOf = (provider, config) => (provider === "local" ? localRoles(config) : provider === "ollama" ? ollamaRoles(config) : ROLES[provider]);

const workerModel = (providerID, id, config) => {
  const model = { providerID, id };
  const openrouter = config?.openrouter ?? {};
  if (providerID === "openrouter") {
    const options = { provider: { data_collection: "deny", sort: "throughput", ...(openrouter.quantizations?.length ? { quantizations: [...openrouter.quantizations] } : {}) } };
    model.options = options;
  }
  const variant = config?.models?.variants?.[`${providerID}/${id}`];
  if (variant) model.variant = variant;
  return model;
};

export function effectiveModels(provider, config) {
  const preset = localEndpoint(provider) || !config.preset ? undefined : PRESETS[provider]?.[config.preset];
  return { ...(preset ?? {}), ...(config.models ?? {}) };
}

export function foreignModels(provider, models = {}) {
  const own = (name) => name.startsWith(`${provider}/`);
  const foreign = [];
  for (const role of ["implement", "medium", "hard", "research", "escalation"]) {
    const name = models[role];
    if (name && !own(name)) foreign.push({ role, name });
  }
  for (const name of models.fallback ?? []) if (!own(name)) foreign.push({ role: "fallback", name });
  // a local/custom endpoint's bare model id is its own.
  if (provider === "local" || (provider === "ollama" && localEndpoint("ollama"))) {
    const bare = (name) => name && !name.includes("/");
    for (const role of ["implement", "medium", "hard", "research", "escalation"]) {
      const name = models[role];
      if (bare(name)) foreign.push({ role, name });
    }
    for (const name of models.fallback ?? []) if (bare(name)) foreign.push({ role: "fallback", name });
  }
  return foreign;
}

/** Every model a provider's worker may run, defaults overridden by config, before consent filters. */
export function fullRoute(provider, models = {}, config = {}) {
  const roles = rolesOf(provider, config);
  const own = (name) => {
    if (!name) return undefined;
    if (name.startsWith(`${provider}/`)) return name.slice(provider.length + 1);
    if (provider === "local" || (provider === "ollama" && localEndpoint("ollama"))) return name; // bare local id
    return undefined;
  };
  const openrouter = config.openrouter ?? {};
  const withVariant = (m) => {
    const variant = models.variants?.[`${m.providerID}/${m.id}`];
    return variant && !m.variant ? { ...m, variant } : m;
  };
  const routed = (id) => withVariant(workerModel(provider, id, { openrouter, models }));
  const ownFallbacks = models.fallback?.map(own).filter(Boolean);
  const [research, ...researchFallbacks] = [own(models.research) ?? roles.research[0], ...roles.research.slice(1)];
  const tier = (name) => {
    const id = own(name);
    return id ? routed(id) : undefined;
  };
  return {
    implement: routed(own(models.implement) ?? roles.implement[0]),
    medium: tier(models.medium),
    hard: tier(models.hard),
    fallbacks: (models.fallback ? ownFallbacks ?? [] : roles.implement.slice(1)).map(routed),
    escalation: tier(models.escalation) ?? (roles.escalation ? routed(roles.escalation) : undefined),
    research: routed(research),
    researchFallbacks: researchFallbacks.map(routed),
  };
}

export const modelName = (m) => `${m.providerID}/${m.id}`;
export const tierModel = (route, difficulty) => (difficulty === "hard" ? route.hard ?? route.medium : difficulty === "medium" ? route.medium : undefined) ?? route.implement;

export function routeModels(route) {
  const all = [route.implement, route.medium, route.hard, route.research, route.escalation, ...(route.fallbacks ?? []), ...(route.researchFallbacks ?? [])];
  return all.filter((m, i) => m && all.findIndex((o) => o && modelName(o) === modelName(m)) === i);
}

export function presetOf(provider, models = {}) {
  if (localEndpoint(provider)) return "custom";
  const presets = PRESETS[provider];
  if (!presets) return "custom";
  const key = (m) => JSON.stringify(fullRoute(provider, m));
  return ["balanced", "cheapest", "strongest"].find((p) => key(presets[p]) === key(models)) ?? "custom";
}

export function presetFor(provider, preset) {
  if (localEndpoint(provider)) throw new Error("this provider has no presets");
  const models = PRESETS[provider]?.[preset];
  if (!models) throw new Error(`preset ${preset} is not defined for ${providerLabel(provider)}`);
  return models;
}

/** Model chain for fallbacks: start model plus its fallbacks. */
export function chain(first, fallbacks = []) {
  return { first, current: first, rest: [...fallbacks], limits: [], used: [] };
}

/** Fill provider-derived base URL, key and pricing for a routed model. */
export function endpointFor(provider, model, config) {
  const def = model.providerID === provider ? model : model;
  return { provider: def.providerID, modelId: def.id, variant: def.variant, options: def.options ?? {} };
}

export function providerModelsSummary(provider, config) {
  const route = fullRoute(provider, effectiveModels(provider, config), config);
  return routeModels(route).map(modelName);
}

/** One-line status summary. */
export function providerSummary(providerId, root = process.cwd()) {
  try {
    const config = loadConfig(root);
    const route = fullRoute(providerId, effectiveModels(providerId, config), config);
    return `${providerLabel(providerId)} · ${route.implement.id} · preset=${presetOf(providerId, effectiveModels(providerId, config))}`;
  } catch (err) {
    return `${providerLabel(providerId)} · ${err.message}`;
  }
}

export { DIFFICULTIES, PRESET_NAMES };
