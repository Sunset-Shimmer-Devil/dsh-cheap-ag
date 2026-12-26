# dsh-cheap-ag（Cheap Agent for DeepSeek Harness）

> 前沿模型负责规划和决策，便宜模型负责写代码；测试决定哪些改动可以落回你的工作区。

`dsh-cheap-ag` 是 [cheap-ag](https://github.com/muaaz9329/cheap-ag)（npm: `cheap-agent`）的 **DeepSeek Harness（DSH）原生移植版**。它保留原插件的核心工作流：

1. 你的前沿模型（DSH 当前模型）只写一份简短任务；
2. 便宜模型在**独立 git worktree** 里改代码、写测试并运行；
3. 服务端自己跑一遍校验命令，只有通过的改动才以**未提交**状态落回你的工作树；
4. 前沿模型只读一份约十行的结果，不再重复验证通过的改动。

它是 DSH 的 Host 插件，不是 Claude Code / Codex 插件。原来的 `/cheapag:allow` 在这里对应 `/cheapag-allow`（DSH 命令名不允许冒号）。

## 功能

- **六个模型工具**：`cheapag_delegate`、`cheapag_research`、`cheapag_reply`、`cheapag_jobs`、`cheapag_land`、`cheapag_ping`。
- **六个用户命令**：`/cheapag-allow`、`/cheapag-status`、`/cheapag-provider`、`/cheapag-model`、`/cheapag-clean`、`/cheapag-hook`；另有 `/cheapag <子命令>` 形式。
- **测试把关**：`done-when` 里的反引号命令或 `test_cmd` 由插件自己运行；失败会先让 worker 自修最多 2 次，再可选升级到 `escalation` 模型；修复类任务还会做「去掉修复后测试是否真的失败」的复现检查。
- **权限与隔离**：独立 worktree、依赖目录软链接只读、硬拒绝命令表（安装、push、`curl`、重定向等）、受保护文件（`.env*`、`.git`、锁文件、`.cheapag`、`cheapag.json`）、可暂停询问的命令权限（1–3 个选项）。
- **项目级同意（consent）**：`<repo>/.cheapag/consent.json`。没有 `/cheapag-allow` 不会发任何代码给便宜模型服务。
- **可选的编辑守卫**：`/cheapag-hook on` 后，前沿模型对仓库内 `write`/`edit` 和写文件的 bash 会被 DSH 工具守卫拒绝，并提示改用 `cheapag_delegate`（`.plan/` 目录除外）。
- **任务记录与清理**：`.cheapag/jobs/<id>/result.json`、`result.txt`、`progress.txt`、`verify.log`、`diff.patch`；`/cheapag-clean` 按 `retention` 清理。
- **CLI**：`dsh-cheapag login|status|allow|provider|model|clean|hook|ping|watch`，用于配置 provider、API key 和查看任务。

## 安装

### 1. 安装插件（DSH）

在 DSH 桌面版中打开 **Plugins → Add plugin**（插件 → 添加插件），选择本仓库目录；或让 DSH 的 agent 执行：

```text
plugin_manager install_bundle  target=<本仓库绝对路径>
```

安装后重开一个会话，输入 `/cheapag-ping` 或让模型调用 `cheapag_ping` 即可验证已加载。

### 2. 配置便宜模型（一次性）

在终端里运行包内 CLI：

```bash
cd dsh-cheap-ag
node bin/dsh-cheapag.js login
```

交互式选择 provider，粘贴 API key（隐藏输入）。也可以直接指定：

```bash
node bin/dsh-cheapag.js login --provider deepseek --preset balanced
node bin/dsh-cheapag.js login --provider openrouter --preset balanced
```

- 远程 provider 的 key 存在 `~/.config/cheapag/auth.json`（权限 0600），**不会进对话**。
- 也支持环境变量与已有 OpenCode 登录：`OPENROUTER_API_KEY`、`DEEPSEEK_API_KEY`、`OPENCODE_GO_API_KEY`、`OPENCODE_ZEN_API_KEY`、`COMMANDCODE_API_KEY`、`OLLAMA_API_KEY`，以及 `~/.local/share/opencode/auth.json` 里的 API 登录。
- 自定义 OpenAI 兼容端点（llama.cpp、Ollama、LM Studio、vLLM、LiteLLM、Azure、任何厂商兼容 API）：`login` 选择 **Custom endpoint**；或在 `~/.config/cheapag/config.json` 写：

```json
{
  "provider": "local",
  "local": {
    "base_url": "http://127.0.0.1:8080/v1",
    "model": "my-model",
    "api_key_env": "MY_GATEWAY_KEY",
    "price": { "input": 0.1, "output": 0.2 }
  }
}
```

`price` 是每百万 token 的美元价（用于成本记录与 `max_cost_usd`）；不配置时空闲 `usage.cost` 也不存在时成本记为 $0。

### 3. 在每个项目里同意一次

在 DSH 的该仓库会话中运行：

```text
/cheapag-allow
```

它会打印将把代码发给谁、哪些模型、保留策略，并写入 `.cheapag/consent.json`，同时把 `.cheapag/` 加进 `.git/info/exclude`。可加参数：

```text
/cheapag-allow --zdr-only              # 仅零保留模型（OpenRouter 走 zdr 路由）
/cheapag-allow --models deepseek/deepseek-v4.1-flash,deepseek/deepseek-v4.1-pro
/cheapag-allow --share-claude-md       # 允许 worker 读取你的全局 ~/.claude/CLAUDE.md（谨慎）
```

**未经同意，`cheapag_delegate` 和 `cheapag_research` 只会返回 `CONSENT` 块，不会调用便宜模型。**

### 4. 开始使用

之后的正常用法就是让前沿模型改代码。它会看到一段提示词与工具说明，把改动交给 `cheapag_delegate`：

```text
cheapag_delegate({
  task: "让 greet() 返回 hi，并更新测试",
  files: "greet.js",
  done_when: "`node tests/run.js`"
})
```

也可以先让便宜模型做只读调研（`cheapag_research`），再把返回的 `rXXXX` id 作为 `brief` 传给 `cheapag_delegate`。

想强制前沿模型必须委派（而不是自己直接改），运行：

```text
/cheapag-hook on
```

## 命令

| 命令 | 作用 |
|---|---|
| `/cheapag-allow [flags]` | 同意本仓库把代码发给便宜模型，写入 `.cheapag/consent.json`。只能由用户运行。 |
| `/cheapag-status` | 当前 provider / 模型 / preset、consent、hook、最近任务、跟踪成本。 |
| `/cheapag-provider [id]` | 列出或切换已配置的 provider；非 `--models` 模式的 consent 会随 provider 移动且会重新提示范围；会做一次模型列表联网检查，失败则回滚。 |
| `/cheapag-model [args]` | `preset cheapest\|balanced\|strongest`、`<implement\|medium\|hard\|research\|escalation> <model>`、`fallback a,b`、`clear <role>`、`reset`。 |
| `/cheapag-clean` | 按 `retention` 立即清理旧任务目录与未落地 worktree。 |
| `/cheapag-hook [on\|off]` | 开关直接编辑守卫（存在 `.cheapag/hook.json` 即开启）。 |
| `/cheapag-ping` | 检查 provider 可用性与当前模型路由。 |

等价 CLI：`dsh-cheapag <allow|status|provider|model|clean|hook|ping|watch>`。在仓库目录运行。`watch [job]` 轮询任务进度并打印最终块。

## 工具

| 工具 | 作用 |
|---|---|
| `cheapag_delegate` | 委派一次代码修改。支持 `task/files/done_when`，或 `plan/steps` 多步计划；`wait:false` 立即返回 `RUNNING`。 |
| `cheapag_research` | 便宜只读 worker 在临时 worktree 中回答问题，返回带 `path:line` 引用与置信度的 `ANSWER/UNSURE`。 |
| `cheapag_reply` | 回答 `BLOCKED` 任务的问题或命令权限（`a` 允许一次 / `b` 总是允许 / `c` 拒绝）。 |
| `cheapag_jobs` | `list | show | wait | cancel`，`wait` 支持 job id 或 batch id 与 `seconds`。 |
| `cheapag_land` | 对未落地的 `PARTIAL/FAIL/CONFLICT` 任务 `apply`（3-way、未提交、冲突不动工作树）或 `discard`。 |
| `cheapag_ping` | 连通性与配置检查。 |

结果块第一个词就是状态：`OK`（已落地未提交）、`PARTIAL`、`FAIL`、`BLOCKED`、`CONFLICT`、`RUNNING`、`TIMEOUT`、`BUDGET`、`PROVIDER`、`CANCELLED`、`CONSENT`。

## 配置

用户级：`~/.config/cheapag/config.json`  
项目级：`<repo>/cheapag.json`（覆盖用户级；`provider` / `local` / `ollama` / `preset` 只能在用户级）

```json
{
  "test_cmd": "node tests/run.js",
  "integration_cmd": "npm test",
  "allow_commands": ["npm run lint", "pytest"],
  "limits": {
    "max_turns": 25,
    "max_minutes": 20,
    "max_cost_usd": 0.5,
    "max_blocked_minutes": 60
  },
  "retention": { "unlanded_worktree_days": 2, "job_log_days": 7 },
  "link_dirs": ["node_modules", ".venv", "venv", "vendor"],
  "on_blocked_command": "ask",
  "escalation_skip_at": 0.8,
  "prices": { "local/my-model": { "input": 0.1, "output": 0.2 } },
  "models": {
    "implement": "openrouter/deepseek/deepseek-v4.1-flash",
    "escalation": "openrouter/z-ai/glm-5.3-flash",
    "fallback": ["openrouter/qwen/qwen3.7-plus"]
  }
}
```

- `test_cmd`：没有反引号 `done-when` 时默认跑的检查。
- `allow_commands`：允许 worker 运行的命令前缀；`b` 选项会把它追加进项目 `cheapag.json`。
- `on_blocked_command`: `ask`（暂停为 `BLOCKED` 问用户）或 `deny`。
- `link_dirs`：worktree 中软链接的依赖目录（只读；构建产物目录永远不链接）。
- `prices`：模型价目表，用于成本记录与 `max_cost_usd`。
- `openrouter.quantizations`：OpenRouter 量化格式过滤；所有 OpenRouter 请求固定带 `data_collection: "deny"`。

完整字段采用上游 cheap-ag 1.6.0 的命名，便于直接复用现有 `cheapag.json`。

## 安全与边界

- **不是沙箱**：worker 可以修改源代码并运行被允许的测试命令；它写出的代码仍以你的用户权限运行。命令拒绝表是护栏，不是安全边界。
- **发送范围**：同意后，仓库代码（以及链接依赖目录里被读取的文件）会发送给你配置的 provider；`--share-claude-md` 还会发送全局 `~/.claude/CLAUDE.md`。`/cheapag-allow` 的同意按 provider/模型范围生效，切换 provider 或修改 OpenRouter/自定义端点路由会重新要求同意。
- **不 commit、不 push**：落地永远是未提交修改；由你审查后自行提交。
- **密钥**：只写入本机 `~/.config/cheapag/auth.json`（0600）或环境变量；结果与日志会脱敏 `sk-…` 形式的字符串。
- **禁用插件**：移除工具、命令、提示词段和编辑守卫；磁盘上的 `.cheapag/` 任务目录、worktree 和同意记录保留。若宿主进程重启，未完成任务会在下次访问时标为 `FAIL`（原因：启动任务的会话已不存在）。

## 与上游 cheap-ag 的差异（请先读）

这是 DSH 原生重写而非简单封装，行为尽量对齐，但有几处平台适配与尚未复刻的部分：

1. **worker 引擎**：使用自带的 OpenAI 兼容 Chat Completions 工具循环（读取/写/改/列目录/glob/grep/bash/question/finish），不依赖 OpenCode SDK；**没有上下文自动压缩**，超长会话可能触及模型上下文上限。
2. **多步计划**：语法与 `steps` 分组完全保留，但各组**按计划顺序串行**执行，不是并行；没有自动 integration 修复任务；落地冲突记为 `CONFLICT`，需要 `discard` 后重新委派，不会自动 redo。
3. **takeover / hard_tasks**：`takeover`（`ask|sonnet|self`）、`hard_tasks`、`repro_by_turns`、`max_parallel`、`takeover_calls` 这些上游字段仍能通过配置校验，但 **DSH 版未强制执行**；默认通过提示词要求前沿模型在失败后询问用户。`guard_lines` 只出现在守卫提示中，没有按行数/编辑次数拦截。
4. **hook**：没有 Claude Code / Codex hook 机制。DSH 版用 **工具守卫**实现「禁止前沿模型直接改仓库文件」；不实现「读结果后阻止重复验证」的 PostToolUse 行为。
5. **问题与权限**：worker 一次只问一个问题（不提供多问题数组）；权限询问最多 3 次/任务，硬拒绝命令永不问。
6. **成本**：没有内置的 OpenCode 模型价格目录；需要在 `prices` 或 `local.price` 里配置，否则只记 token 数、成本记 $0（`max_cost_usd` 在成本未知时无法触发）。
7. **provider 登录与模型目录**：key 存到自己的 `auth.json`（也兼容 OpenCode auth.json / 环境变量）；`login` 的模型列表只做 `/models` 探测，不拉取各 provider 的完整目录与配额窗口；没有 Go 窗口余额显示。
8. **frontier 模型工具栏**：没有 `cheapag watch` 的 MCP 进度通知；用 `cheapag_jobs wait`、`progress.txt` 或 CLI `watch`。
9. **平台**：已在 macOS 上测试；Windows 路径/软链接逻辑按 Node 跨平台写法实现但未验证。

## 从源码运行测试

```bash
npm test
```

测试用本地假 OpenAI 兼容服务覆盖：正常委派+测试+落地、失败保留 worktree 与 `land apply/discard`、问题阻塞与回复、命令权限与永久允许、多步 `BATCH`、只读 research、consent、编号/权限规则、编辑守卫、用户命令等。

## 致谢与许可

- 上游：[muaaz9329/cheap-ag](https://github.com/muaaz9329/cheap-ag)，MIT，作者 Muaaz Khan。工作流、提示词、权限表、计划语法、结果格式与测试把关思路来自上游。
- 本移植：MIT，见 [LICENSE](./LICENSE) 与 [NOTICE](./NOTICE)。
- 本项目与上游作者没有隶属关系；如上游更新，欢迎对照差异提交 PR。
