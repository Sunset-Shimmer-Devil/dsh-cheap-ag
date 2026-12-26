#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import {
  LOGIN_COMMAND, PRESET_NAMES, PROVIDERS, authFile, configHome, detectProvider, loadConfig, providerLabel, saveKey, updateUserConfig,
  userConfigFile,
} from "../lib/config.js";
import { projectRoot } from "../lib/git.js";
import { runAllow, runClean, runHook, runModel, runPing, runProvider, runStatus, checkProvider } from "../lib/user-actions.js";
import { effectiveModels, fullRoute, modelName, presetOf, routeModels } from "../lib/routing.js";
import { redact } from "../lib/util.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const out = (line = "") => process.stdout.write(redact(String(line)) + "\n");

const HELP = `dsh-cheap-ag ${VERSION} — DeepSeek Harness port of cheap-ag

Usage: dsh-cheapag <command> [args]

  login [--provider <id>] [--preset cheapest|balanced|strongest] [--skip-check]
        Configure the cheap worker: pick a provider and paste its API key into
        a hidden prompt (stored in ${authFile()} with mode 0600), or configure
        a custom OpenAI-compatible endpoint / local Ollama.
  status                       Provider, models, consent, hook, recent jobs, tracked cost
  allow [flags]                Opt this repo in: --zdr-only | --models a,b | --share-claude-md
  provider [<id>]              List or switch to an already configured provider
  model [args]                 Show/change worker preset, role models and fallbacks
  clean                        Tidy old job folders and worktrees
  hook [on|off]                Toggle the direct-edit guard for this repo
  ping [--offline]             Check the worker provider and model route
  watch [job id]               Follow a running job's progress and print its final block

The plugin itself is installed in DeepSeek Harness (Plugins > Add plugin, or
plugin_manager install_bundle with this package directory). User-only slash
commands (/cheapag-allow, /cheapag-status, ...) are available inside DSH.

Provider IDs: ${PROVIDERS.map((p) => p.id).join(", ")}`;

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function askHidden(question) {
  if (!process.stdin.isTTY) {
    const value = await ask(question);
    return value;
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stdout.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u0003") {
          cleanup();
          stdout.write("\n");
          process.exit(130);
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length) {
            value = value.slice(0, -1);
            stdout.write("\b \b");
          }
          continue;
        }
        if (ch >= " ") {
          value += ch;
          stdout.write("*");
        }
      }
    };
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
    };
    stdin.on("data", onData);
  });
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (key === "skip-check" || key === "offline" || key === "help") flags[key] = true;
      else {
        const value = args[i + 1];
        if (value === undefined || value.startsWith("--")) throw new Error(`--${key} needs a value`);
        flags[key] = value;
        i += 1;
      }
    } else rest.push(a);
  }
  return { flags, rest };
}

async function login(args) {
  if (!process.stdin.isTTY && !args.includes("--provider")) {
    out(`✗ ${LOGIN_COMMAND} needs an interactive terminal (the key is typed into a hidden prompt)`);
    return 1;
  }
  const { flags } = parseFlags(args);
  let providerId = flags.provider;
  if (providerId && !PROVIDERS.some((p) => p.id === providerId)) {
    out(`✗ unknown provider ${providerId}; use one of ${PROVIDERS.map((p) => p.id).join(", ")}`);
    return 1;
  }
  if (!providerId) {
    out("Cheap Agent login — worker setup");
    out("Choose a provider for the cheap model (your frontier model stays in DSH):");
    PROVIDERS.forEach((p, i) => {
      const hint = p.id === "local" ? " (any OpenAI-compatible URL: local server, LiteLLM, Azure, a vendor API)"
        : p.id === "ollama" ? " (this machine's Ollama with no key, or Ollama Cloud with OLLAMA_API_KEY)"
        : p.id === "openrouter" ? " (recommended if unsure)" : "";
      out(`  ${i + 1}. ${p.label} [${p.id}]${hint}`);
    });
    const answer = await ask("Provider number or id [1]: ");
    if (!answer) providerId = PROVIDERS[0].id;
    else {
      const byIndex = PROVIDERS.find((_, i) => String(i + 1) === answer);
      const byId = PROVIDERS.find((p) => p.id === answer || p.label.toLowerCase() === answer.toLowerCase());
      providerId = (byIndex ?? byId)?.id;
    }
    if (!providerId) {
      out("✗ not a provider");
      return 1;
    }
  }
  const authBefore = existsSync(authFile()) ? readFileSync(authFile(), "utf8") : undefined;
  const configBefore = existsSync(userConfigFile()) ? readFileSync(userConfigFile(), "utf8") : undefined;
  const rollback = () => {
    if (authBefore === undefined) removeIfExists(authFile());
    else writeFileSync(authFile(), authBefore, { mode: 0o600 });
    if (configBefore === undefined) removeIfExists(userConfigFile());
    else writeFileSync(userConfigFile(), configBefore, { mode: 0o600 });
  };

  try {
    if (providerId === "local") {
      const baseUrl = (await ask("Base URL [http://127.0.0.1:8080/v1]: ")) || "http://127.0.0.1:8080/v1";
      const model = await ask("Model id: ");
      if (!model) throw new Error("a model id is required");
      const keyEnv = await ask("API key environment variable name (optional, Enter for none): ");
      updateUserConfig((cfg) => ({
        ...cfg,
        provider: "local",
        local: { base_url: baseUrl.replace(/\/+$/, ""), model, ...(keyEnv ? { api_key_env: keyEnv } : {}) },
      }));
      out(`✓ Custom endpoint saved: ${baseUrl} · ${model}`);
    } else if (providerId === "ollama") {
      const endpoint = (await ask("Ollama [local/cloud] (local): ")) || "local";
      if (endpoint !== "local" && endpoint !== "cloud") throw new Error('endpoint must be "local" or "cloud"');
      if (endpoint === "local") {
        const baseUrl = (await ask("Base URL [http://127.0.0.1:11434/v1]: ")) || "http://127.0.0.1:11434/v1";
        const model = await ask("Installed model id: ");
        if (!model) throw new Error("a model id is required");
        updateUserConfig((cfg) => ({ ...cfg, provider: "ollama", ollama: { endpoint: "local", base_url: baseUrl.replace(/\/+$/, ""), model } }));
      } else {
        let key = process.env.OLLAMA_API_KEY;
        if (!key) {
          key = await askHidden("OLLAMA_API_KEY (hidden): ");
          if (!key) throw new Error("Ollama Cloud needs OLLAMA_API_KEY");
          saveKey("ollama", key);
        }
        updateUserConfig((cfg) => ({ ...cfg, provider: "ollama", ollama: { endpoint: "cloud", base_url: "https://ollama.com/v1", api_key_env: "OLLAMA_API_KEY" } }));
      }
      out(`✓ Ollama (${endpoint}) saved`);
    } else {
      const def = PROVIDERS.find((p) => p.id === providerId);
      out(`Logging in to ${def.label}. The key is stored only on this machine at ${authFile()} (mode 0600).`);
      const key = await askHidden(`${def.label} API key: `);
      if (!key) throw new Error("an API key is required");
      saveKey(providerId, key.trim());
      updateUserConfig((cfg) => ({ ...cfg, provider: providerId }));
    }
    if (providerId !== "local" && providerId !== "ollama") {
      let preset = flags.preset;
      if (!preset) {
        const answer = await ask(`Worker models preset [cheapest/balanced/strongest] (balanced): `);
        preset = answer || "balanced";
      }
      if (!PRESET_NAMES.includes(preset)) throw new Error(`preset must be one of ${PRESET_NAMES.join(", ")}`);
      updateUserConfig((cfg) => ({ ...cfg, preset }));
    }
    if (flags["skip-check"]) {
      out("✓ Saved (live provider check skipped)");
    } else {
      const check = await checkProvider(providerId, loadConfig(process.cwd()));
      if (!check.ok) throw new Error(check.line);
      out(`✓ ${check.line}`);
    }
    const config = loadConfig(process.cwd());
    const route = fullRoute(providerId, effectiveModels(providerId, config), config);
    out(`Worker: ${providerLabel(providerId)} · implement=${modelName(route.implement)}${route.escalation ? ` · escalation=${modelName(route.escalation)}` : ""} · preset=${presetOf(providerId, effectiveModels(providerId, config))}`);
    out(`models allowed for this route: ${routeModels(route).map(modelName).join(", ")}`);
    out(`Next: install this bundle in DSH if you have not (Plugins > Add plugin), then in each project run /cheapag-allow once.`);
    return 0;
  } catch (err) {
    rollback();
    out(`✗ ${err.message}; nothing changed`);
    return 1;
  }
}

function removeIfExists(file) {
  try {
    rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

async function command(args) {
  if (!args.length || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    out(HELP);
    return 0;
  }
  const [cmd, ...rest] = args;
  if (cmd === "login") return login(rest);
  if (cmd === "version" || cmd === "--version") {
    out(VERSION);
    return 0;
  }
  let root;
  try {
    root = projectRoot(process.cwd());
  } catch {
    root = process.cwd();
  }
  const inRepo = (() => {
    try {
      projectRoot(process.cwd());
      return true;
    } catch {
      return false;
    }
  })();

  if (cmd === "status") {
    const res = await runStatus(inRepo ? root : process.cwd());
    out(res.text);
    if (!inRepo) out("(not inside a git repository: project consent/hook/job status is for an empty scope)");
    return res.ok ? 0 : 1;
  }
  if (cmd === "allow") {
    if (!inRepo) {
      out("✗ run this inside a git repository");
      return 1;
    }
    const res = await runAllow(root, rest.join(" "));
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "provider") {
    const res = await runProvider(root, rest.join(" "));
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "model") {
    const res = await runModel(root, rest.join(" "));
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "clean") {
    const res = await runClean(root);
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "hook") {
    if (!inRepo) {
      out("✗ run this inside a git repository");
      return 1;
    }
    const res = await runHook(root, rest.join(" "));
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "ping") {
    if (rest.includes("--offline")) {
      const provider = detectProvider();
      if (!provider) {
        out("FAIL reason: no worker provider; run dsh-cheapag login");
        return 1;
      }
      const config = loadConfig(inRepo ? root : process.cwd());
      const route = fullRoute(provider.provider, effectiveModels(provider.provider, config), config);
      out(`OK cheapag(dsh) v${VERSION} provider=${provider.provider} via=${provider.via} preset=${presetOf(provider.provider, effectiveModels(provider.provider, config))} model=${route.implement.id}${inRepo ? ` root=${root}` : ""}`);
      return 0;
    }
    const res = await runPing(inRepo ? root : undefined);
    out(res.text);
    return res.ok ? 0 : 1;
  }
  if (cmd === "watch") {
    return watch(root, rest[0]);
  }
  out(`✗ unknown command ${cmd}\n\n${HELP}`);
  return 1;
}

async function watch(root, requested) {
  const jobsDir = join(root, ".cheapag", "jobs");
  if (!existsSync(jobsDir)) {
    out("no jobs yet");
    return 1;
  }
  let id = requested;
  if (!id) {
    const latest = readdirSync(jobsDir)
      .filter((n) => n.startsWith("j") && existsSync(join(jobsDir, n, "result.json")))
      .map((n) => {
        try {
          return { n, started: JSON.parse(readFileSync(join(jobsDir, n, "result.json"), "utf8"))?.timing?.startedAt ?? "" };
        } catch {
          return { n, started: "" };
        }
      })
      .sort((a, b) => String(b.started).localeCompare(String(a.started)))[0];
    id = latest?.n;
  }
  if (!id) {
    out("no job found");
    return 1;
  }
  const dir = join(jobsDir, id);
  if (!existsSync(dir)) {
    out(`job ${id} not found`);
    return 1;
  }
  out(`watching ${id} (Ctrl-C stops viewing; the job keeps its own limits)`);
  let lastProgress = "";
  let lastBlocked = false;
  for (;;) {
    let progress = "";
    try {
      progress = readFileSync(join(dir, "progress.txt"), "utf8").trim();
    } catch {
      // none yet
    }
    const line = progress.split("\n").at(-1) ?? "";
    if (line && line !== lastProgress) {
      out(line);
      lastProgress = line;
    }
    let record;
    try {
      record = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
    } catch {
      // still starting
    }
    if (record) {
      if (!["RUNNING", "BLOCKED"].includes(record.status)) {
        out("");
        out(readFileSync(join(dir, "result.txt"), "utf8").trimEnd());
        return 0;
      }
      if (record.status === "BLOCKED" && !lastBlocked) {
        out(`BLOCKED ${id}: waiting for /cheapag-reply via the frontier model`);
        lastBlocked = true;
      } else if (record.status === "RUNNING") {
        lastBlocked = false;
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

process.exitCode = await command(process.argv.slice(2)).catch((err) => {
  out(`✗ ${err?.stack ?? err}`);
  return 1;
});
