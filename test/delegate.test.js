import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { baseConfig, makeRepo, message, setUserConfig, startLLM, toolCall } from "./fake-llm.js";
import { delegate, jobs, landJobs, reply } from "../lib/jobs.js";
import { writeConsent } from "../lib/consent.js";
import { detectProvider } from "../lib/config.js";

const GREET_V1 = "export function greet() {\n  return 'hello';\n}\n";
const RUN_TEST = "import assert from 'node:assert/strict';\nimport { greet } from '../greet.js';\nassert.equal(greet(), 'hi');\nconsole.log('tests pass');\n";

const ctxOf = (root) => {
  const provider = detectProvider();
  assert.ok(provider, "test config must yield a provider");
  return { root, provider };
};

test("delegate: worker edits in a worktree, server verifies, change lands uncommitted", async () => {
  const repo = makeRepo({ "greet.js": GREET_V1, "tests/run.js": RUN_TEST, "package.json": JSON.stringify({ type: "module" }) });
  const llm = await startLLM([
    message({ tools: [toolCall("c1", "edit", { file_path: "greet.js", old_string: "return 'hello';", new_string: "return 'hi';" })] }),
    message({ tools: [toolCall("c2", "bash", { command: "node tests/run.js", description: "run the test" })] }),
    message({ tools: [toolCall("c3", "finish", { summary: "greet returns hi", risks: [], review: ["greet.js:1-3"], missing: [] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm, { test_cmd: "node tests/run.js" }));
    writeConsent(repo, { mode: "all", provider: "local" });
    const out = await delegate({ task: "Make greet return 'hi'", files: "greet.js", done_when: "`node tests/run.js`" }, ctxOf(repo));
    assert.match(out, /^OK j[0-9a-z]{4} step=1 /, out);
    assert.match(out, /tests=pass/);
    assert.match(out, /greet\.js \+\d+ -\d+/);
    assert.equal(readFileSync(join(repo, "greet.js"), "utf8"), GREET_V1.replace("hello", "hi"));
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    assert.match(status, / M greet\.js/);
    assert.ok(!/cheapag|\.cheapag/.test(status), `worktree internals must not appear in git status: ${status}`);
    // the finished job no longer has a worktree
    const job = out.match(/^OK (j[0-9a-z]{4})/)[1];
    const record = JSON.parse(readFileSync(join(repo, ".cheapag", "jobs", job, "result.json"), "utf8"));
    assert.equal(record.landed, true);
    assert.equal(record.status, "OK");
    assert.equal(existsSync(join(repo, ".cheapag", "worktrees", job)), false);
    const list = await jobs({ action: "list" }, ctxOf(repo));
    assert.match(list, new RegExp(`OK ${job}`));
    const shown = await jobs({ action: "show", job }, ctxOf(repo));
    assert.equal(shown.startsWith(`OK ${job}`), true);
  } finally {
    await llm.close();
  }
});

test("consent: delegate and research refuse before /cheapag-allow", async () => {
  const repo = makeRepo({ "a.txt": "hello\n" });
  const llm = await startLLM([]);
  try {
    setUserConfig(baseConfig(llm));
    const out = await delegate({ task: "do something", done_when: "`true`" }, ctxOf(repo));
    assert.match(out, /^CONSENT repo=/);
    assert.match(out, /approve: ask the user to run \/cheapag-allow/);
    assert.equal(llm.requests.length, 0);
  } finally {
    await llm.close();
  }
});

test("delegate: a worker question blocks the job and cheapag_reply resumes it", async () => {
  const repo = makeRepo({ "greet.js": GREET_V1, "tests/run.js": RUN_TEST, "package.json": JSON.stringify({ type: "module" }) });
  const llm = await startLLM([
    message({ tools: [toolCall("q1", "question", { question: "Which greeting should I use?", options: ["hi", "hey"] })] }),
    message({ tools: [toolCall("e1", "edit", { file_path: "greet.js", old_string: "return 'hello';", new_string: "return 'hey';" })] }),
    message({ tools: [toolCall("f1", "finish", { summary: "greet returns hey", risks: [], review: [], missing: [] })] }),
    message({ tools: [toolCall("f2", "finish", { summary: "no fix", risks: [], review: [], missing: [] })] }),
    message({ tools: [toolCall("f3", "finish", { summary: "no fix", risks: [], review: [], missing: [] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const blocked = await delegate({ task: "Make greet return the chosen greeting", files: "greet.js", done_when: "`node tests/run.js`" }, ctxOf(repo));
    assert.match(blocked, /^BLOCKED j[0-9a-z]{4} step=1 /);
    assert.match(blocked, /question: Which greeting should I use\?/);
    assert.match(blocked, /a\) hi/);
    assert.match(blocked, /b\) hey/);
    const job = blocked.match(/^BLOCKED (j[0-9a-z]{4})/)[1];
    const final = await reply({ job, answer: "b" }, ctxOf(repo));
    assert.match(final, /^FAIL j/, `answer 'hey' makes the test fail: ${final}`);
    assert.match(final, /tests=fail/);
    assert.equal(readFileSync(join(repo, "greet.js"), "utf8"), GREET_V1);
  } finally {
    await llm.close();
  }
});

test("delegate: command permission pauses as BLOCKED and 'always allow' saves the prefix", async () => {
  const repo = makeRepo({ "a.txt": "hello\n" });
  const llm = await startLLM([
    message({ tools: [toolCall("b1", "bash", { command: "mkdir scratch", description: "make a scratch folder" })] }),
    message({ tools: [toolCall("f1", "finish", { summary: "created dir", risks: [], review: [], missing: [] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const blocked = await delegate({ task: "Prepare a scratch folder", done_when: "`true`" }, ctxOf(repo));
    assert.match(blocked, /^BLOCKED j[0-9a-z]{4} step=1 permission/);
    assert.match(blocked, /command: mkdir scratch/);
    assert.match(blocked, /b\) always allow `mkdir scratch` in this repo/);
    const job = blocked.match(/^BLOCKED (j[0-9a-z]{4})/)[1];
    const final = await reply({ job, answer: "b" }, ctxOf(repo));
    assert.match(final, /^OK j/, final);
    assert.equal(JSON.parse(readFileSync(join(repo, "cheapag.json"), "utf8")).allow_commands.includes("mkdir scratch"), true);
  } finally {
    await llm.close();
  }
});

test("delegate: a fail keeps the worktree and land apply lands it; land discard removes it", async () => {
  const repo = makeRepo({ "greet.js": GREET_V1, "tests/run.js": RUN_TEST, "package.json": JSON.stringify({ type: "module" }) });
  const llm = await startLLM([
    message({ tools: [toolCall("e1", "edit", { file_path: "greet.js", old_string: "return 'hello';", new_string: "return 'still wrong';" })] }),
    message({ tools: [toolCall("f1", "finish", { summary: "changed greeting", risks: [], review: [], missing: [] })] }),
    // self-fix 1
    message({ tools: [toolCall("f2", "finish", { summary: "could not fix it", risks: [], review: [], missing: ["still wrong"] })] }),
    // self-fix 2
    message({ tools: [toolCall("f3", "finish", { summary: "still could not fix it", risks: [], review: [], missing: ["still wrong"] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const out = await delegate({ task: "Make greet return 'hi'", files: "greet.js", done_when: "`node tests/run.js`" }, ctxOf(repo));
    assert.match(out, /^FAIL j[0-9a-z]{4} step=1 /, out);
    assert.match(out, /tests=fail/);
    assert.match(out, /fix=2/);
    assert.match(out, /worktree: \.cheapag\/worktrees\/j/);
    const job = out.match(/^FAIL (j[0-9a-z]{4})/)[1];
    assert.equal(readFileSync(join(repo, "greet.js"), "utf8"), GREET_V1);
    assert.ok(existsSync(join(repo, ".cheapag", "worktrees", job)));
    const applied = await landJobs({ job, action: "apply" }, ctxOf(repo));
    assert.match(applied, new RegExp(`^OK ${job} applied files=1`));
    assert.equal(readFileSync(join(repo, "greet.js"), "utf8"), GREET_V1.replace("hello", "still wrong"));
    assert.equal(existsSync(join(repo, ".cheapag", "worktrees", job)), false);
    const record = JSON.parse(readFileSync(join(repo, ".cheapag", "jobs", job, "result.json"), "utf8"));
    assert.equal(record.landed, true);
    assert.equal(record.status, "FAIL");
  } finally {
    await llm.close();
  }
});

test("delegate: discard deletes an unlanded worktree", async () => {
  const repo = makeRepo({ "greet.js": GREET_V1, "tests/run.js": RUN_TEST, "package.json": JSON.stringify({ type: "module" }) });
  const llm = await startLLM([
    message({ tools: [toolCall("e1", "edit", { file_path: "greet.js", old_string: "return 'hello';", new_string: "return 'still wrong';" })] }),
    message({ tools: [toolCall("f1", "finish", { summary: "changed", risks: [], review: [], missing: [] })] }),
    message({ tools: [toolCall("f2", "finish", { summary: "no fix", risks: [], review: [], missing: [] })] }),
    message({ tools: [toolCall("f3", "finish", { summary: "no fix", risks: [], review: [], missing: [] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const out = await delegate({ task: "Make greet return 'hi'", files: "greet.js", done_when: "`node tests/run.js`" }, ctxOf(repo));
    const job = out.match(/^FAIL (j[0-9a-z]{4})/)[1];
    const discarded = await landJobs({ job, action: "discard" }, ctxOf(repo));
    assert.match(discarded, new RegExp(`^OK ${job} discarded`));
    assert.equal(existsSync(join(repo, ".cheapag", "worktrees", job)), false);
  } finally {
    await llm.close();
  }
});

test("delegate: plan groups run in order and render a BATCH block", async () => {
  const files = {
    "one.js": "export const one = 0;\n",
    "two.js": "export const two = 0;\n",
    "plan.md": "# Two edits\n\n## 1 one\nfiles: one.js\ndo: set one to 1\nchanged-when: n/a\ndone-when: `node tests/one.js`\nkind: change\n\n## 2 two\nfiles: two.js\ndo: set two to 2\ndone-when: `node tests/two.js`\nkind: change\n",
    "tests/one.js": "import assert from 'node:assert/strict';\nimport { one } from '../one.js';\nassert.equal(one, 1);\n",
    "tests/two.js": "import assert from 'node:assert/strict';\nimport { two } from '../two.js';\nassert.equal(two, 2);\n",
    "package.json": JSON.stringify({ type: "module" }),
  };
  const repo = makeRepo(files);
  const llm = await startLLM([
    message({ tools: [toolCall("a1", "edit", { file_path: "one.js", old_string: "= 0;", new_string: "= 1;" })] }),
    message({ tools: [toolCall("a2", "finish", { summary: "one set", risks: [], review: [], missing: [] })] }),
    message({ tools: [toolCall("b1", "edit", { file_path: "two.js", old_string: "= 0;", new_string: "= 2;" })] }),
    message({ tools: [toolCall("b2", "finish", { summary: "two set", risks: [], review: [], missing: [] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const out = await delegate({ plan: "plan.md", steps: "1,2" }, ctxOf(repo));
    assert.match(out, /^BATCH b[0-9a-z]{4} groups=2 /, out);
    assert.match(out, /OK=j?/); // header counts are e.g. OK=2
    assert.match(out, /landed=2/);
    assert.match(out, /OK j[0-9a-z]{4} step=1 /);
    assert.match(out, /OK j[0-9a-z]{4} step=2 /);
    assert.equal(readFileSync(join(repo, "one.js"), "utf8").includes("= 1;"), true);
    assert.equal(readFileSync(join(repo, "two.js"), "utf8").includes("= 2;"), true);
    assert.equal(llm.requests.length, 4);
  } finally {
    await llm.close();
  }
});

test("jobs cancel: a BLOCKED job is cancelled, its worktree is kept", async () => {
  const repo = makeRepo({ "a.txt": "hello\n" });
  const llm = await startLLM([
    message({ tools: [toolCall("q1", "question", { question: "Proceed?", options: ["yes", "no"] })] }),
  ]);
  try {
    setUserConfig(baseConfig(llm));
    writeConsent(repo, { mode: "all", provider: "local" });
    const blocked = await delegate({ task: "Wait for confirmation", done_when: "`true`" }, ctxOf(repo));
    assert.match(blocked, /^BLOCKED j[0-9a-z]{4} /);
    const job = blocked.match(/^BLOCKED (j[0-9a-z]{4})/)[1];
    const final = await jobs({ action: "cancel", job }, ctxOf(repo));
    assert.match(final, /^CANCELLED j/);
    assert.match(final, /worktree: \.cheapag\/worktrees\//);
    assert.ok(existsSync(join(repo, ".cheapag", "worktrees", job)));
    const shown = await jobs({ action: "show", job }, ctxOf(repo));
    assert.match(shown, /^CANCELLED /);
    const again = await jobs({ action: "cancel", job }, ctxOf(repo));
    assert.match(again, /^FAIL reason: job .* already finished \(CANCELLED\)/);
  } finally {
    await llm.close();
  }
});
