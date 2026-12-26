import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baseConfig, makeRepo, message, setUserConfig, startLLM, toolCall } from "./fake-llm.js";
import { research } from "../lib/research.js";
import { writeConsent } from "../lib/consent.js";
import { detectProvider } from "../lib/config.js";

test("research: read-only worker answers with validated refs and cleans its worktree", async () => {
  const repo = makeRepo({
    "src/a.js": "export const VALUE = 42;\nexport function get() {\n  return VALUE;\n}\n",
    "package.json": JSON.stringify({ type: "module" }),
  });
  const llm = await startLLM([
    message({ tools: [toolCall("r1", "read", { file_path: "src/a.js" })] }),
    message({
      content: "```cheapag-research\nstatus: answer\nconfidence: high\nrefs: src/a.js:1-3\nrepro: not attempted\ndead ends: none\nanswer:\nThe value is 42, returned by get() in src/a.js.\n```",
    }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const provider = detectProvider();
    const out = await research({ question: "What value does get() return?", max_words: 50 }, { root: repo, provider });
    assert.match(out, /^ANSWER r[0-9a-z]{4} files_read=1 turns=2 cost=\$0\.000/, out);
    assert.match(out, /files: src\/a\.js:1-3/);
    assert.match(out, /The value is 42, returned by get\(\) in src\/a\.js\./);
    assert.match(out, /confidence: high/);
    assert.match(out, /log: \.cheapag\/jobs\/r/);
    const jobId = out.match(/^ANSWER (r[0-9a-z]{4})/)[1];
    assert.equal(existsSync(join(repo, ".cheapag", "worktrees", jobId)), false);
    const record = JSON.parse(readFileSync(join(repo, ".cheapag", "jobs", jobId, "result.json"), "utf8"));
    assert.equal(record.status, "ANSWER");
    assert.equal(record.filesRead, 1);
    assert.deepEqual(record.refs, [{ path: "src/a.js", start: 1, end: 3 }]);
    // the second request carried the read tool result, not an edit request
    assert.equal(llm.requests.length, 2);
    const toolNames = llm.requests[0].tools.map((t) => t.function.name);
    assert.deepEqual(toolNames, ["read", "list", "glob", "grep", "bash"]);
  } finally {
    await llm.close();
  }
});

test("research: respects path scope and rejects paths outside the repo", async () => {
  const repo = makeRepo({ "src/a.js": "export const a = 1;\n", "docs/b.md": "b\n" });
  const llm = await startLLM([
    message({ content: "```cheapag-research\nstatus: unsure\nconfidence: low\nrefs: docs/b.md:1-1\nanswer:\nNot in scope.\n```" }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const provider = detectProvider();
    const bad = await research({ question: "Q", paths: "../outside" }, { root: repo, provider });
    assert.match(bad, /^FAIL reason: path \.\.\/outside must be inside the repository/);
    const out = await research({ question: "Q", paths: "src" }, { root: repo, provider });
    // refs outside the requested scope are dropped
    assert.match(out, /^UNSURE r/);
    assert.ok(!/files: docs\/b\.md/.test(out), out);
  } finally {
    await llm.close();
  }
});
