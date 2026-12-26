import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function toolCall(id, name, args) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

export function message({ content = null, tools = [], usage = {} } = {}) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content, ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: tools.length ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, ...usage },
  };
}

/** Starts a fake OpenAI-compatible server. `responses` is an array or a function(body, index). */
export async function startLLM(responses) {
  const requests = [];
  let index = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "fake-cheap", object: "model" }] }));
        return;
      }
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "not found" } }));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        res.writeHead(400).end("bad json");
        return;
      }
      requests.push(parsed);
      let payload;
      try {
        const next = typeof responses === "function" ? responses(parsed, index) : responses[index];
        index += 1;
        if (!next) throw new Error("no more scripted responses");
        payload = next;
      } catch (err) {
        payload = { error: { message: `fake-llm: ${err.message}` } };
      }
      const status = payload.error ? 500 : 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Creates a git repository with the given files and one commit. */
export function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "cheapag-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "cheapag-test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Cheap Agent Test"], { cwd: dir });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

/** Writes a cheapag user config under a fresh XDG_CONFIG_HOME and returns it. */
export function setUserConfig(config) {
  const home = mkdtempSync(join(tmpdir(), "cheapag-home-"));
  process.env.XDG_CONFIG_HOME = home;
  const dir = join(home, "cheapag");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(config, null, 2));
  return home;
}

export function baseConfig(llm, extra = {}) {
  return {
    provider: "local",
    local: { base_url: llm.url, model: "fake-cheap" },
    limits: { max_turns: 8, max_minutes: 5, max_cost_usd: 5, max_parallel: 1, max_blocked_minutes: 2, takeover_calls: 5 },
    on_blocked_command: "ask",
    ...extra,
  };
}
