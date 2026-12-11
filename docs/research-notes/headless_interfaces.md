# Headless / programmatic interfaces of Claude Code, OpenAI Codex, and Google Gemini CLI / Antigravity (as of 2026-12-11)

Note on sources: "[local]" citations are first-hand observations made on this Mac on 2026-12-11 (installed `claude` 2.1.339 `--help` output, `npm view` / `pip index` registry queries, `ps` memory readings). They have no URL but are primary evidence. Codex, Gemini CLI and `agy` are NOT installed on this Mac, so their flags come from docs only.

Version snapshot (registry queries, 2026-12-11) [local]:
- Claude Code CLI installed: 2.1.339. Docs already reference v2.1.341 features ([headless docs](https://code.claude.com/docs/en/headless.md)).
- `@anthropic-ai/claude-agent-sdk` (TypeScript): 0.3.341, published 2026-12-10. The minor/patch tracks the CLI build number.
- `claude-agent-sdk` (Python, PyPI): 0.2.191.
- `@openai/codex` CLI and `@openai/codex-sdk`: both 0.177.1, published 2026-12-11 (0.176.1 came out the same day).
- `@google/gemini-cli`: 0.73.0 stable; 0.75.0 nightlies dated 2026-12-10 and 2026-12-11.

## 1. Claude (Claude Code CLI + Claude Agent SDK): start, stream, resume, steer, stop; subscription vs API key

### Takeaway
Claude has the most complete programmatic surface. Options are `claude -p` with stream-json in and out, the TS/Python Agent SDK (which drives the same CLI binary), `claude mcp serve`, background sessions (`--bg`, `claude agents/attach/logs/stop`), Remote Control, and `--cloud` sessions. The catch is policy. The docs say third parties may not offer claude.ai (subscription) login in products built on the SDK, and `--bare` (the recommended mode for scripts) ignores subscription OAuth entirely. A personal daemon on the user's own Max login sits in a grey zone that Anthropic staff have publicly called tolerated.

### Cited Findings
**Architecture**
- The Agent SDK is "a library that runs the Claude Code binary." It exposes built-in tools, hooks, subagents, MCP, permissions, sessions (resume/fork), skills/commands/memory loaded from `.claude/` and `~/.claude/`, and plugins. Other languages should run the CLI as a subprocess with `-p --output-format json`. — [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- Anthropic also offers "Managed Agents": a hosted harness configured through the Claude API, running in an Anthropic cloud sandbox or a self-hosted sandbox, driven via SDK, the `ant` CLI, or REST. It is API-billed. — [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)

**Start / stream**
- `-p/--print` runs non-interactively. `--output-format text|json|stream-json`. `--input-format text|stream-json` ("realtime streaming input"; needs `--print`). `--include-partial-messages` emits token deltas (needs `-p` and stream-json). `--replay-user-messages` echoes stdin user messages back (needs stream-json in and out). — [local `claude --help` 2.1.339]
- Streaming recipe: `claude -p "..." --output-format stream-json --verbose --include-partial-messages`. Text deltas arrive as `type=="stream_event"` with `.event.delta.type=="text_delta"`. Find the `result` message by `type`, because a task notification can follow a result and start another turn. — [headless docs](https://code.claude.com/docs/en/headless.md)
- The `system/init` event is first, unless hook or plugin-install events come before it. It carries model, tools, MCP servers (`mcp_servers`, `mcp_server_errors`), plugins (`plugins`, `plugin_errors`) and a `capabilities` array (e.g. `interrupt_receipt_v1`, `interrupt_cancel_queued_v1`) for feature detection. — [headless docs](https://code.claude.com/docs/en/headless.md)
- Retryable API failures emit `system/api_retry` with fields `attempt`, `max_retries`, `retry_delay_ms`, `error_status`, and `error`. `error` is one of `authentication_failed`, `oauth_org_not_allowed`, `account_on_hold`, `billing_error`, `rate_limit`, `overloaded`, `invalid_request`, `model_not_found`, `server_error`, `max_output_tokens`, `cloud_credential_error`, `unknown`. — [headless docs](https://code.claude.com/docs/en/headless.md)
- Subagent messages appear in the stream with `parent_tool_use_id` set. `--forward-subagent-text` / `CLAUDE_CODE_FORWARD_SUBAGENT_TEXT` also forwards their text and thinking blocks. — [headless docs](https://code.claude.com/docs/en/headless.md)
- Structured output: `--json-schema '<schema>'` with `--output-format json` returns a `structured_output` field. The field is absent if the run declines. — [headless docs](https://code.claude.com/docs/en/headless.md)

**Cost / usage fields**
- `--output-format json` includes `total_cost_usd` and a per-model cost breakdown. On `--continue/--resume` it reports the conversation's whole total. Both are client-side estimates. — [headless docs](https://code.claude.com/docs/en/headless.md)
- `--max-budget-usd <amount>` caps spend (print mode only). — [local `claude --help`]

**Resume / fork / session IDs**
- `--continue` resumes the most recent conversation. `--resume <session_id>` resumes a specific one; it also accepts an absolute path to a `.jsonl` transcript and works from any directory on the machine. Capture `session_id` from JSON output. — [headless docs](https://code.claude.com/docs/en/headless.md)
- `--session-id <uuid>` presets the ID. `--fork-session` gives a new ID when resuming. `--no-session-persistence` keeps the session off disk. `-n/--name` sets a display name. — [local `claude --help`]
- Interrupted turns are left as-is on resume, unless `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1`. — [headless docs](https://code.claude.com/docs/en/headless.md)

**Steer / stop**
- Steering mid-run: keep a stream-json stdin open and write more user messages. In the SDK, use streaming input mode and `interrupt()`. — [headless docs](https://code.claude.com/docs/en/headless.md)
- SIGTERM exits with code 143 and leaves the in-progress turn unfinished with no result. To end the turn cleanly, send SIGINT or call the SDK's `interrupt()` first. On SIGTERM, Claude Code kills running Bash process trees and runs `SessionEnd` hooks. — [headless docs](https://code.claude.com/docs/en/headless.md)
- After the turn, a `-p` run waits for background work: background commands, subagents, Monitor watches and `/loop` wakeups. The idle cap is 10 min (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS`). — [headless docs](https://code.claude.com/docs/en/headless.md)

**Permissions**
- `--permission-mode` values: `acceptEdits`, `auto` (a classifier reviews actions), `bypassPermissions`, `default`, `dontAsk`, `plan`. — [local `claude remote-control --help`]
- Since v2.1.302, `-p` runs start in Manual mode when nothing sets a mode. Calls that need approval are denied unless a `PermissionRequest` hook, `--permission-prompt-tool`, or the SDK `canUseTool` callback approves them. `--permission-prompts none` (v2.1.259+) denies instead of waiting for a host. Denials appear as `permission_denied` system messages and in `permission_denials` on the result. — [headless docs](https://code.claude.com/docs/en/headless.md)
- `--allowedTools` uses rule syntax, e.g. `Bash(git diff *)`. — [headless docs](https://code.claude.com/docs/en/headless.md)

**Hooks / MCP / subagents / bare mode**
- `--bare` skips hooks, LSP, plugin sync, auto-memory, keychain reads and CLAUDE.md discovery. You supply context explicitly via `--system-prompt[-file]`, `--append-system-prompt`, `--mcp-config`, `--settings`, `--agents`, `--plugin-dir`. Agent SDK hook callbacks don't run in bare mode. The docs say bare "will become the default for `-p` in a future release." — [headless docs](https://code.claude.com/docs/en/headless.md); [local `claude --help`]
- Without `--bare`, `-p` runs a project's `.claude/settings.json` hooks and `.mcp.json` servers with no trust dialog. This is a security consideration when the daemon points agents at untrusted repos. — [headless docs](https://code.claude.com/docs/en/headless.md)
- `--agents '<json>'` defines custom subagents inline. `--agent <name>` picks the session agent. — [local `claude --help`]
- `claude mcp serve` ("Start the Claude Code MCP server") exposes Claude Code as an MCP server. — [local `claude mcp --help`]

**Server / remote modes**
- `--bg/--background` starts a session in the background and prints an ID. `claude attach`, `logs`, `stop` and `rm` take that ID, and `claude agents` lists them. `--resume <id> --bg` continues a session in the background. — [local `claude --help`]
- `claude remote-control [--name] [--continue] [--session-id] [--permission-mode]` lets you "Control local sessions from claude.ai/code or the Claude mobile app". `--remote-control [name]` starts an interactive session with it on. — [local `claude remote-control --help`]
- `--cloud [description|session_id|url]` creates or attaches a claude.ai/code cloud session. `--environment <id>` picks the cloud environment. `--cloud <session_id> -p "msg"` queues a follow-up into a cloud session and exits. — [local `claude --help`]; [headless docs](https://code.claude.com/docs/en/headless.md)

**Auth: subscription vs API key**
- `claude setup-token` creates a long-lived auth token. The docs call the env var `CLAUDE_CODE_OAUTH_TOKEN`. `claude auth` manages authentication. — [local `claude --help`]; [headless docs](https://code.claude.com/docs/en/headless.md)
- In `--bare` mode, auth is strictly `ANTHROPIC_API_KEY` or `apiKeyHelper`. The claude.ai login, Console login and `CLAUDE_CODE_OAUTH_TOKEN` are not used. Bedrock, Vertex ("Google Cloud's Agent Platform") and Foundry use their own credentials. — [headless docs](https://code.claude.com/docs/en/headless.md)
- Official policy note (verbatim): "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead." SDK use is governed by the Commercial Terms. — [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- Secondary reporting: in Feb 2026 Anthropic's consumer terms were read as banning subscription OAuth tokens in other tools, including the Agent SDK. An Anthropic employee then told The New Stack it was "a docs clean up … Nothing is changing about how you can use the Agent SDK and MAX subscriptions." An Anthropic contributor on the SDK repo said Max works with the SDK via `CLAUDE_CODE_OAUTH_TOKEN`. — [The New Stack](https://thenewstack.io/anthropic-agent-sdk-confusion/); [HN thread](https://news.ycombinator.com/item?id=47069299); [SDK issue #11](https://github.com/anthropics/claude-agent-sdk-typescript/issues/11)
- Overflow mode: set `ANTHROPIC_API_KEY` (or use `--bare`) to bill the API. `--fallback-model <model>` covers a busy or unavailable main model. — [headless docs](https://code.claude.com/docs/en/headless.md); [local `claude --help`]

### Inferences
- For a personal orchestration daemon, the cleanest subscription path is to spawn the official `claude` binary (or the Agent SDK, which does the same thing) under the user's own login, without `--bare`. Bare mode forces API-key auth. The non-bare path loads `~/.claude` hooks and plugins, so pass `--setting-sources`, `--strict-mcp-config` and explicit settings to control what loads.
- To steer and stop: one long-lived `-p --input-format stream-json --output-format stream-json` process per session. Send SIGINT or SDK `interrupt()` for a clean stop, and `--resume <id>` to reattach. `claude --bg` plus `claude attach/logs/stop` is an alternative supervisor model already built in.

### Gaps
- I could not verify from a primary source whether a stream-json/SDK `rate_limit_event` exposes Max-plan 5-hour or weekly utilization. From memory of the 2025–26 TS SDK, an `SDKRateLimitEvent` with `rate_limit_info` (status, resetsAt, rateLimitType, utilization) existed. This is unverified for 0.3.341; check the TS reference (`code.claude.com/docs/en/agent-sdk/typescript`).
- I found no public API for driving claude.ai/code cloud sessions other than the CLI's `--cloud` flags and Managed Agents (API-billed).
- The exact current Consumer Terms wording on subscription OAuth in personal automation was not fetched. The policy evidence above is the SDK docs note plus secondary press.

## 2. OpenAI Codex (`codex exec`, Codex SDK, `codex app-server`): start, stream, resume, steer, stop; ChatGPT login; rate-limit visibility

### Takeaway
`codex app-server` (JSON-RPC over stdio, plus experimental WebSocket and Unix socket transports) is the full-control interface. It covers threads, turns, `turn/steer`, `turn/interrupt`, approvals, ChatGPT login and live rate limits (`account/rateLimits/read` / `account/rateLimits/updated` with primary 5h and secondary weekly windows). `codex exec --json` is a simpler one-shot JSONL path with no rate-limit events. The TS and Python SDKs wrap these. `codex mcp-server` has been removed.

### Cited Findings
**Codex SDK**
- TypeScript `@openai/codex-sdk` (Node 18+, server-side) and Python `openai-codex` (3.10+) both exist. The Python SDK drives the local app server over JSON-RPC and bundles a pinned Codex CLI runtime. — [Codex SDK docs](https://learn.chatgpt.com/docs/codex-sdk)
- Thread calls: TS `startThread()`/`resumeThread(id)`; Python `thread_start()`/`thread_resume(id)`/`thread_fork()`. Calling `run()` again continues the thread. Per-thread options are `model`, `modelReasoningEffort` and sandbox (`sandboxMode`; Python presets `read_only`/`workspace_write`/`full_access`), plus `service_tier`/`turn_service_tier` and `config`/`configOverrides` (raw TOML). — [Codex SDK docs](https://learn.chatgpt.com/docs/codex-sdk)
- `ExternalMessage` injects another agent's or tool's output into a thread; it can start a turn or join an active one. It needs CLI 0.151.0+. Resuming with the thread's saved model provider needs 0.166.0+. — [Codex SDK docs](https://learn.chatgpt.com/docs/codex-sdk)
- Verbatim: "The `codex mcp-server` command and standalone `codex-mcp-server` binary have been removed." The docs point custom clients to the app server. — [Codex SDK docs](https://learn.chatgpt.com/docs/codex-sdk)

**codex exec**
- `--json` writes JSONL events to stdout: `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.*`, `error`. Item kinds are agent messages, reasoning, command executions, file changes, MCP tool calls, web searches and plan updates. `turn.completed.usage` holds `input_tokens`, `cached_input_tokens`, `output_tokens` and `reasoning_output_tokens`. — [Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)
- Other flags: `--sandbox read-only|workspace-write|danger-full-access` (read-only is the default), `--output-schema <file>`, `-o/--output-last-message`, `--skip-git-repo-check`, `--ephemeral`. `--full-auto` is "no longer supported"; use `--sandbox workspace-write` or `--approve-for-me`. — [Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)
- Resume: `codex exec resume --last "<prompt>"` or `codex exec resume <SESSION_ID>`. Put `-C`/`--sandbox`/`--add-dir` before `resume` to override saved settings. — [Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)
- Auth: `exec` reuses saved CLI auth by default. Use `CODEX_API_KEY=<key> codex exec ...` for API-key mode. ChatGPT-managed auth uses `~/.codex/auth.json`, which should be treated like a password. — [Codex non-interactive docs](https://learn.chatgpt.com/docs/non-interactive-mode)
- `codex exec --json` emits no rate-limit event (reported by third parties). — [hatada.jp blog](https://tech.hatada.jp/en/posts/reading-codex-rate-limits-without-burning-them); [search synthesis of GitHub PRs](https://github.com/LambdaLabsHQ/xmatrix/pull/2061)

**codex app-server**
- Transports: stdio (the default; newline-delimited JSON), `--listen ws://IP:PORT` ("WebSocket transport is experimental and unsupported"; non-loopback listeners are unauthenticated by default during rollout), `unix://PATH`, and `off`. — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Handshake: `initialize` request, then the `initialized` notification. Thread methods are `thread/start`, `thread/resume`, `thread/fork`, `thread/read`, `thread/list`, `thread/archive`, `thread/unsubscribe` and `thread/compact/start`. Turn methods are `turn/start`, `turn/steer` (adds input to an in-flight turn) and `turn/interrupt` (ends the turn with `status: "interrupted"`). Others: `review/start`, `command/exec`, `model/list` (returns `supportedReasoningEfforts`, `defaultReasoningEffort`, `isDefault`) and `experimentalFeature/list`. — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Notifications: `item/started`, `item/completed`, `item/agentMessage/delta`, `turn/completed`, `thread/status/changed`, `thread/tokenUsage/updated` and `account/rateLimits/updated`. — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Approvals are server-to-client requests. `item/commandExecution/requestApproval` takes decisions `accept`, `acceptForSession`, `decline`, `cancel` or `acceptWithExecpolicyAmendment`. `item/fileChange/requestApproval` takes the same set minus the amendment. Other server requests: `item/permissions/requestApproval`, `mcpServer/elicitation/request`, and `tool/requestUserInput` (experimental). — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Auth: `account/login/start` takes type `apiKey`, `chatgpt` (browser flow returns `loginId` and `authUrl`) or `chatgptDeviceCode`. Experimental types are `chatgptAuthTokens` (the host supplies and refreshes tokens), `amazonBedrock` and `amazonBedrockAccessKeys`. Also `account/login/completed` and `account/read` (returns `account`, `requiresOpenaiAuth`). — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Schemas for your version: `codex app-server generate-ts --out DIR` and `generate-json-schema --out DIR`. — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Rate-limit payload (from third-party implementations; the official page excerpt did not list fields). The shape is `rateLimits: {limitId, primary, secondary}` plus `rateLimitsByLimitId`. Each window has `usedPercent`, `windowDurationMins` and `resetsAt` (Unix seconds). Primary is 300 min (5h) and secondary 10080 min (weekly). Either can be null or absent depending on account state. Credits, plan type, `ordinaryUsageAllowed` and `spendControlReached` may also appear. Old CLIs (~0.48) used snake_case `used_percent`/`window_minutes`/`resets_at`. — [xmatrix PR #2061](https://github.com/LambdaLabsHQ/xmatrix/pull/2061); [contr PR #515](https://github.com/contursofran/contr/pull/515); [CodexFuse devlog](https://iaplabs.itch.io/codexfuse/devlog/1655686/how-to-check-codex-usage-limits-with-app-server-accountratelimitsread)
- Usage from Codex and related ChatGPT features draws on one shared allowance and credit pool. For current limits, the help center points to the pricing page. — [OpenAI help: Codex usage limits](https://help.openai.com/en/articles/11369540-codex-usage-limits); [Codex pricing](https://developers.openai.com/codex/pricing)
- A community thread reports that the 5-hour window was temporarily lifted in July 2026, leaving the weekly quota as the main limit. This is anecdotal. — [OpenAI community](https://community.openai.com/t/has-the-5-hour-usage-session-been-removed-from-codex-cli/1387701)

### Inferences
- For a daemon, use one long-lived `codex app-server` per host (stdio) with many threads. Poll `account/rateLimits/read` and subscribe to `account/rateLimits/updated`; this gives the best quota telemetry of the three vendors. Generate the schema per pinned CLI version, because the protocol has moved and the CLI ships multiple releases a day (0.176.1 and 0.177.1 both on 2026-12-11).
- Overflow: `CODEX_API_KEY` for `exec`, or `account/login/start {type:"apiKey"}` on a separate app-server instance (auth is per instance/`CODEX_HOME`).

### Gaps
- The official field list for `account/rateLimits/read` and `thread/tokenUsage/updated` was not visible in the fetched excerpt. The field names above come from third-party code; verify them with `generate-json-schema`.
- Exact Plus-tier 5h and weekly numbers were not retrieved. The pricing page holds them.
- OpenAI's ToS stance on third-party orchestration of the official CLI under a ChatGPT login was not found. The docs openly support ChatGPT login in the SDK and app-server, and an experimental `chatgptAuthTokens` mode exists for host apps.

## 3. Google: Gemini CLI vs Antigravity CLI (`agy`): headless control, subscription auth, quotas

### Takeaway
As of 2026-06-18, Gemini CLI no longer serves Google AI Pro/Ultra or free individual users; those moved to the Antigravity CLI (`agy`). Gemini CLI is now for enterprise Gemini Code Assist (Standard/Enterprise), paid API keys and Vertex. `agy` has a documented headless mode (`agy -p`, json/stream-json output, stream-json input, `--conversation` resume) using cached interactive sign-in. Community reports say quota is shared across the Antigravity app, CLI and SDK, in 5h and weekly buckets. Whether wrapping `agy` in another app is allowed on consumer plans is contested.

### Cited Findings
**Gemini CLI status**
- README notice: "Free individual access and Google AI Pro / Ultra (Google One) moved to Antigravity CLI on June 18, 2026." The repo is "maintained for enterprise Gemini Code Assist workflows on Google Cloud". It is not optimized for Gemini 4+ models. Supported: Code Assist Standard/Enterprise, Code Assist for GitHub on Google Cloud, legacy paid API or Vertex keys. — [gemini-cli GitHub](https://github.com/google-gemini/gemini-cli)
- Auth options: Sign in with Google (paid Code Assist; set `GOOGLE_CLOUD_PROJECT`), `GEMINI_API_KEY`, or Vertex (`GOOGLE_API_KEY` + `GOOGLE_GENAI_USE_VERTEXAI=true`). Headless: `-p`, `--output-format json|stream-json`. Model: `-m` (example `gemini-2.5-flash`). Releases: stable weekly (Tue 20:00 UTC), preview weekly, nightly daily. — [gemini-cli GitHub](https://github.com/google-gemini/gemini-cli)
- Older arrangement: Code Assist agent mode and Gemini CLI quotas were combined. — [sessionwatcher guide](https://sessionwatcher.com/guides/gemini-cli-usage-limits) (secondary)

**Antigravity CLI (`agy`) headless**
- Flags: `-p/--print/--prompt`; `--output-format text|json|stream-json`; `--input-format text|stream-json` (multi-turn prompts on stdin, requires stream-json output); `--json-schema`; `--model <slug>` (an unknown slug fails with ERROR, no fallback; list with `agy models`); `--effort low|medium|high|xhigh|max`; `--agent`; `-c/--continue`; `--conversation <id>` (resume); `--dangerously-skip-permissions`; `--print-timeout`; `--sandbox`; `--mode`. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- Approval: `auto` is the default for `agy -p` when `agentMode` is unset (v1.5.7+). Approvals that can't be obtained are soft-denied (exit 0, stderr notice). Allow rules go in `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- stream-json events: `init` (cwd, tools, permission_mode, model, agent); `step_update` (conversation_id, step_index, state ACTIVE/DONE, step_type user_input/agent_response/tool/checkpoint, text_delta, usage, tool_info, subagent_info); `result` (conversation_id, status, response, error, duration_seconds, num_turns, structured_output, usage). `usage` = input/output/thinking/cache_read/total tokens. No quota fields. Statuses: SUCCESS, ERROR, CANCELED, INTERRUPTED, INVALID, WAITING, RUNNING. Exit code 2 for control messages and CLI slash commands sent on stream-json stdin. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- Auth: headless uses cached credentials from a prior interactive `agy` sign-in. An unauthenticated run fails with `authentication required`. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- A third-party guide says CI runners need a Gemini API key or ADC instead. — [aibuilderclub guide](https://www.aibuilderclub.com/blog/antigravity-cli-guide) (secondary)

**Consumer-plan policy (contested)**
- On the Google AI forum (2026-09-15), a non-staff reply said external orchestration of `agy -p` is "fully supported" and uses the same entitlements as interactive use. On 2026-10-27 another user quoted the FAQ: "wrapping `agy` in another application is unsupported on consumer plans." No Google staff answer appears. — [Google AI forum thread 183051](https://discuss.ai.google.dev/t/is-external-orchestration-of-antigravity-cli-headless-mode-supported-with-account-based-usage/183051)
- A related forum answer says `agy -p` is for a user's own direct scripting and CI workflows. — [forum thread 186246](https://discuss.ai.google.dev/t/can-a-local-ai-coordinator-launch-the-official-antigravity-cli-with-subscription-sign-in/186246); [forum thread 190447](https://discuss.ai.google.dev/t/can-a-third-party-desktop-app-run-the-official-antigravity-cli-with-the-user-s-own-google-ai-pro-ultra-subscription/190447) (via search snippet; not fetched in full)

**Quota sharing**
- Headless `agy` runs draw from the same quota as interactive use: a baseline refreshed every 5 hours, up to a weekly limit. One guide says quota is shared across the Antigravity desktop app, CLI and SDK. — search synthesis of [forum threads](https://discuss.ai.google.dev/t/can-a-local-ai-coordinator-launch-the-official-antigravity-cli-with-subscription-sign-in/186246) and [aibuilderclub](https://www.aibuilderclub.com/blog/antigravity-cli-guide) (secondary; not verified on an official page)
- In agy 1.5.16 the "Argon" model lost its own weekly quota and now counts against shared `gemini-5h` and `gemini-weekly` buckets. — [DEV Community](https://dev.to/wassim-azi/antigravity-cli-on-google-ai-pro-argon-now-shares-the-gemini-quota-3omm) (secondary)
- A community tool reads `agy` / Code Assist quota headlessly as JSON. — [agy-quota](https://github.com/tingyi365/agy-quota)

### Inferences
- The user's premise ("Gemini CLI via AI Pro login") is outdated. For the AI Pro subscription the target is `agy`; Gemini CLI is only for API-key overflow (`GEMINI_API_KEY`) or Code Assist Standard/Enterprise.
- `agy` headless does not expose quota in events, so a daemon would have to infer quota from errors or use the unofficial quota checker.
- Because the consumer FAQ reportedly says wrapping `agy` is unsupported, Google is the riskiest of the three vendors to automate under a subscription.

### Gaps
- The official Antigravity FAQ text and the official quota numbers per tier (AI Pro vs Ultra) were not fetched.
- No official Google announcement of the June 18 migration was fetched; it comes from the gemini-cli README only.
- The Antigravity SDK (listed in the site nav) was not examined.
- Whether Gemini CLI on an API key shares anything with Antigravity quota is unknown. Probably not: API-key billing is separate.

## 4. Uniform control: ACP and MCP server modes

### Takeaway
No single protocol covers all three natively. `agy` has a built-in `agy acp` (ACP v1 JSON-RPC over stdio, per community reports from v1.5.18) and an official ACP docs page. Claude and Codex rely on adapters for ACP. Claude has `claude mcp serve`. Codex removed its MCP-server mode in favor of the app-server JSON-RPC protocol. A daemon will probably need per-vendor drivers, or ACP with adapters.

### Cited Findings
- `agy acp` is built into agy (verified in 1.5.18 by the issue author) and speaks ACP v1 JSON-RPC over stdin/stdout. Permission requests pause the turn until the client responds. — [1loop issue #747](https://github.com/Feur-Inc/1loop/issues/747); [lucasschirm issue #49](https://github.com/lucasschirm/claude-marketplace/issues/49)
- The Antigravity headless docs link a sibling ACP docs page but describe no ACP behavior. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- Older community adapters map ACP onto `agy` stream-json. — [sibbl/google-antigravity-acp](https://github.com/sibbl/google-antigravity-acp)
- The gemini-cli README excerpt fetched did not mention ACP. — [gemini-cli GitHub](https://github.com/google-gemini/gemini-cli)
- `claude mcp serve` exists. — [local `claude mcp --help`]
- `codex mcp-server` has been removed; the app server replaces it. — [Codex SDK docs](https://learn.chatgpt.com/docs/codex-sdk)

### Inferences
- The three native protocols are close cousins. All have JSONL/JSON-RPC streams, session/conversation IDs, a result or turn-completed event with token usage, and server-initiated approval requests (Claude: `canUseTool` / `--permission-prompt-tool`; Codex: `item/*/requestApproval`; agy ACP: permission requests). A thin per-vendor adapter onto one internal event model is practical.
- From prior knowledge, not re-verified for Dec 2026: Zed published ACP adapters for Claude Code (`claude-code-acp`) and Codex (`codex-acp`), and Gemini CLI originated ACP via `--experimental-acp` in 2025. These could give uniform ACP control if still maintained.

### Gaps
- Current status of Zed's ACP adapters for Claude and Codex, and of Gemini CLI's ACP flag, was not verified this session.
- No official Anthropic or OpenAI ACP support was found.

## 5. Memory / CPU footprint on a 16 GB Mac

### Takeaway
Hard per-process numbers are scarce. Locally, Claude Code processes measured about 44–212 MB RSS each, but MCP servers, subagents, language servers and the tools agents run (builds, tests) dominate real usage. Several concurrent agents fit in 16 GB if child processes are capped.

### Cited Findings
- On this Mac (2026-12-11), the running Claude Code binaries (desktop-managed sessions) showed RSS of 212, 80, 78, 52, 50, 50, 45 and 44 MB for the top eight processes. — [local `ps`]
- The `claude -p` docs list bare-mode savings: no hooks, LSP, plugin sync, background prefetches or MCP auto-discovery. Bare mode also disables background tasks. — [headless docs](https://code.claude.com/docs/en/headless.md)
- Codex app-server can host many threads in one process (thread/* methods on one connection), which avoids one process per session. — [Codex app-server docs](https://learn.chatgpt.com/docs/app-server)
- Claude's `-p --input-format stream-json` keeps one process per conversation. `agy --input-format stream-json` also keeps "a single conversation process running". — [headless docs](https://code.claude.com/docs/en/headless.md); [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)

### Inferences
- Budget roughly 100–300 MB per idle agent process plus children. The real risk is agents launching builds or tests in parallel. The user's global rules (route builds through `heavy`, at most one iOS simulator, mem-guard pausing processes over 4 GB) should be applied to agent child processes. Cap concurrent active agents at about 3–4 and give each its own working tree.
- The Codex CLI is a native Rust binary (prior knowledge), likely lighter than the Node-based CLIs. `agy`'s runtime footprint is unknown.

### Gaps
- No measured footprints for codex app-server or agy (neither installed). No vendor-published memory guidance found.

## 6. Model selection flags and models per subscription

### Takeaway
Claude: `--model` with aliases `fable`, `opus`, `sonnet` (or full IDs) and `--fallback-model`. Codex: `-m` / SDK `model`; ChatGPT Plus currently gets the GPT-5.6 family (Sol/Terra/Luna), and GPT-5.5 was dropped from ChatGPT sign-in on 2026-10-14. agy: `--model <slug>` with `agy models` to list, and `--effort`. Exact per-plan model lists were only partly verified.

### Cited Findings
- Claude `--model`: "Use an alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's full name." Also `--effort <level>` and `--fallback-model`. — [local `claude --help` 2.1.339]
- Codex docs say that if no model is set, the CLI/IDE defaults to a recommended model. The English example config shows `model = "gpt-5.5"`; localized copies show `gpt-5.6`. — [Codex models](https://developers.openai.com/codex/models)
- From 2026-10-14, Codex with ChatGPT sign-in no longer offers GPT-5.5; the replacement is `gpt-5.6-sol`. gpt-5.4 and gpt-5.4-mini were retired 2026-08-31. — search synthesis of localized [Codex models docs](https://learn.chatgpt.com/de-DE/docs/models)
- The pricing page lists the GPT-5.6 family (Sol, Terra, Luna) for Plus. Luna offers higher usage limits for high-volume work. — [Codex pricing](https://developers.openai.com/codex/pricing)
- Third-party claims that CLI 0.161.0 made "GPT-6.1 Sol" the default are unconfirmed and conflict with the official docs; one mentions HTTP 400 under ChatGPT sign-in. — [tech-insider](https://tech-insider.org/au/codex-cli-gpt-6-1-sol-default-2026/) (low reliability)
- `agy --model <slug>` (`agy models` lists slugs) and `--effort low…max`, model-dependent. — [Antigravity headless docs](https://antigravity.google/docs/cli/headless/)
- Gemini CLI `-m`; it is "not optimized for Gemini 4+ models", which implies the current Gemini generation is 4.x, not 3.x. — [gemini-cli GitHub](https://github.com/google-gemini/gemini-cli)
- "Argon" is a model name in agy that shares the Gemini 5h and weekly buckets. — [DEV Community](https://dev.to/wassim-azi/antigravity-cli-on-google-ai-pro-argon-now-shares-the-gemini-quota-3omm) (secondary)

### Inferences
- The user's assumption of "Gemini 3.x Pro/Flash on AI Pro" is likely outdated. The README implies Gemini 4+ models exist, and AI Pro access now goes through agy. Query `agy models` at runtime rather than hard-coding.
- The daemon should discover models at runtime: Codex `model/list` (app-server), `agy models`, and Claude's `system/init.model` plus aliases.

### Gaps
- No official list of which Claude models (Fable / Opus / Sonnet / Haiku 5.x) each Pro/Max tier unlocks, or of Max 5h and weekly limits, was fetched.
- No official agy model catalog or per-tier (AI Pro vs Ultra) model availability was fetched.
- The official current default Codex model under Plus is unclear because English and localized docs conflict.
