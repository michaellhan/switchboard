# switchboard: design

One person, three subscriptions (Claude Max/Ultra, ChatGPT Plus, Google AI Pro), two 16 GB Macs. switchboard
decides which agent does each task based on how much of each subscription is left and which model is best at
the task, and keeps the three agents' rules in step. Research behind every choice: [research.md](research.md).

## Ground rules

- **Official binaries only, on the user's own logins.** Claude through unmodified `claude -p`; Codex through
  `codex app-server`; Google through `agy -p` (Gemini CLI no longer serves AI Pro). switchboard never reads,
  copies or proxies an OAuth token. Claude's quota comes from the status-line hook Claude Code itself calls.
- **Model names are data** (`config/routing.json`), never code. Vendors rename models monthly.
- **The mini does the work; the MacBook stays light.** Daemon on the mini, bound to localhost and its Tailscale
  address only. Agents' builds and tests go through `heavy`/`calm` like everything else on these Macs.
- **Deploy = `git push`.** The mini's repo-sync fast-forwards the clone; the daemon notices HEAD moved and
  exits; launchd restarts it on the new code.

## Pieces

| Piece | Where | What |
|---|---|---|
| `src/server.ts` | mini (launchd `local.switchboard`) | HTTP API + web UI on :7788, quota pollers, self-restart on deploy, periodic brain-sync |
| `src/pace.ts` | | Scores each quota window green / amber / red / surplus |
| `src/router.ts` | | Task class → vendor + model + second-vendor reviewer + fallbacks |
| `src/readers/*` | | Claude status-line parser, Codex app-server client, `agy /usage` parser |
| `bin/sb-statusline` | both Macs (Claude Code statusLine) | Forwards `rate_limits` to the daemon in a detached child, then runs the old status line (budget-auto) |
| `bin/brain-sync` | both Macs | `~/.claude/CLAUDE.md` → `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md` |
| `bin/install-client` | both Macs | Installs the status-line hook, chaining whatever was there |
| `web/index.html` | | Phone/desktop dashboard: quota gauges with a pace marker, "who should do this?", routing table |

## Scoring quota

Per window: weekly windows are judged on **pace**: `headroom = elapsed fraction − used fraction − reserve`
(reserve 20% for Claude, protecting interactive desktop sessions, which spend most of the Claude quota).
Green ≥ 0, amber 0 to −10%, red below −10% or ≥ 98% used. **Surplus**: under 24 h to reset with more than 25%
left; the balance is about to expire, so work is promoted to Claude's deep model. 5-hour windows refill within
hours, so they're judged on absolute use (amber ≥ 75%, red ≥ 92%). A vendor's state is its worst window.
No reading yet: Claude counts as green, Codex/Antigravity as amber (`unknown_state`).

## Routing

Claude's state picks the column (green/amber/red) in `routes`; a route may also have an `override`, a vendor
that wins for that task class whatever Claude's state (math → GPT-6.2 Astra; bulk sweeps → GPT-6 Luna; browser-
verified UI → Antigravity Neon). Any candidate whose vendor is red is skipped; then the other columns; then
`fallback_order`. Claude's deep model (Fable) is only used while Claude is green or surplus. If every
subscription is red, the task goes to API overflow when enabled and the month's $50 isn't spent, else it waits
for the first reset. Reviewer: always a different vendor from the implementer (`review` in a route sets the
preference). Free-text tasks are classified by keywords for now.

## API

- `GET /api/state`: vendor verdicts, latest snapshots, routing for every class, overflow ledger, reader health
- `GET /api/route?task=...&class=...`: one decision with reasons
- `POST /api/quota/claude`: status-line body (`{rate_limits: ...}`), header `x-sb-host`
- `POST /api/refresh`: poll Codex and Antigravity now
- `GET /api/history/<vendor>/<window>`: 8 days of readings, for tuning thresholds
- `GET /api/raw/agy-usage`: last raw `agy /usage` text (its format is undocumented)

Tasks (all need the `x-sb-token` header when `SB_TOKEN` is set, reads included):

- `POST /api/tasks {repo, prompt, class?, vendor?}`: queue a task; `repo` is a path under `~/projects`
- `GET /api/tasks`: recent tasks, workers, pending approvals, known repos; `GET /api/tasks/:id?after=N`: task + new log lines
- `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/retry`
- `GET /api/tasks?q=&archived=1&before=&limit=`: search titles and prompts, include archived tasks, page back (`more` says
  there are older ones); pinned tasks are always on the first page
- Attachments: `POST /api/uploads?name=` (raw body, 25 MB at most) returns `{id, name, mime, size}`; send the ids as
  `attachments` with a new task or a message (10 at most). `GET /api/uploads/:id` returns the bytes. Each upload belongs
  to one task; one no task claimed is deleted after a day. The worker downloads them to `~/.switchboard/attach/<task>/`,
  outside the worktree: Claude and Codex see images directly (large or HEIC ones are converted to JPEG, 2000 px at
  most), other files and other vendors get the path.
- `POST /api/tasks/:id/{rename {title}, pin {on}, archive {on}, delete, fork {prompt?}}`: delete refuses a running task;
  fork queues the same request again as a new task (with its attachments), optionally with the prompt changed
- `GET /api/tasks/:id/diff`: the change as the worker last posted it (`{stat, files:[{path, adds, dels, status}], text, truncated, at}`),
  kept after the worktree is gone; `GET /api/tasks/:id/export`: the conversation as Markdown
- `GET /api/tasks/:id` also carries `todos` (the agent's latest to-do list), `usage` (`secs`, `tokensIn`, `tokensOut`,
  `usd` for paid runs) and `diffStat`
- `GET/POST /api/prompts {name, text}`, `POST /api/prompts/:id/delete`: saved prompts, typed as `/name`
- `GET /api/files?repo=&q=`: the repo's tracked files matching what was typed after `@`
- `POST /api/approvals/:id/decide {decision: allow|deny}`
- Worker side: `POST /api/worker/heartbeat` (returns a task and plan when the host has room),
  `/api/tasks/:id/{events,update,reroute,diff,usage}`, `POST /api/approvals`, `GET /api/approvals/:id`,
  `POST /api/quota/{snapshots,mark-limited}`, `POST /api/spend`

`SB_TOKEN` lives in `~/.switchboard/daemon.env` on the mini and as `token` in each Mac's client.json; the
dashboard asks for it once and keeps it in the browser. Optional `SB_NTFY_TOPIC` pushes approval requests
and finished or failed tasks to ntfy.sh; off unless set.

Usage, share links and memory (`src/features/insight.ts`, the work is in `src/insight/`; all need the token):

- `GET /api/insight/usage?days=30`: `totals`, `daily` (tasks and agent seconds a day by vendor), `vendors`, `projects`,
  `best` (per kind of task, each vendor's success rate, median time and count, `thin` under 5 tasks) and `takeaways`
  (sentences, only where two vendors each have 8 or more of a kind and the gap is wide). A task counts on the day it was
  made. Finished well is merged, deployed, answered or done locally; held, failed, cancelled and failed deploys count
  against; open PRs and unfinished tasks are left out of the rate. Time and tokens per vendor come from
  `POST /api/insight/run`, which the worker sends after every run (work, review, handoff); what was used before that
  existed is reported as `unsplit`, not guessed.
- `POST /api/tasks/:id/share {}` returns the page as it would be published (`{state: "preview", html, hash, bytes,
  notes, redactions, dryRun, where, shared, same}`); `POST /api/tasks/:id/share {confirm: true, hash}` publishes exactly
  that page and returns `{state: "live", slug, url, ...}` (409 without a preview or with a stale hash).
  `GET /api/tasks/:id/share`, `POST /api/tasks/:id/unshare`, `GET /api/shares`, `POST /api/shares/:slug/unshare`
  (also for a page whose task was deleted).
- `GET /api/memory` (the projects that have notes, and the notes for every project), `GET /api/memory?repo=`,
  `POST /api/memory {repo, text, pinned?}` (`repo: ""` is everywhere; `added: false` when a note already says it),
  `POST /api/memory/:id {text?, pinned?, disabled?}`, `POST /api/memory/:id/delete`.
- Worker side: `GET /api/memory/for?task=` (the notes a task starts with), `POST /api/memory/ask {task}` (the question
  to put to the agent afterwards, or `{skip}`), `POST /api/memory/learn {task, answer}`.

## Share links

A shared page is one self-contained HTML file: no scripts, no outside requests, `noindex`, a content security policy
that allows only its own styles and inline pictures. It holds the conversation (steps folded), the result and the
diff; not the project's name, approvals, the token, host names or local addresses. Things shaped like keys, tokens,
`Authorization:` headers and `.env` assignments are replaced before the preview is made, so the preview is what goes
out. Its address is `<base_url>/s/<26 random letters and digits>/`.

`config/share.json` picks where it goes (`SB_SHARE_MODE` overrides `mode`):

- `dry` (the default): written under `~/.switchboard/share-dry/` (or `SB_SHARE_DIR`). Nothing is published.
- `git`: the daemon keeps its own small clone of the site's repo in `~/.switchboard/share-site` (only the `s/` folder
  checked out), commits the page and pushes; the site's own deploy puts it up. michael-han.com is GitHub Pages from
  `main`, so this works once the daemon's Mac can push to that repo. Unshare removes the file with another commit, but
  the repo's history still holds the page: if the repo is public, an unshared page can still be found there.
- `worker`: the page is sent to the Cloudflare Worker in `deploy/share-worker` (an R2 bucket behind
  `www.michael-han.com/s/*`), which deletes for real on Unshare. It is not deployed; `wrangler.jsonc` there lists the
  four steps.

## Project memory

Notes are one or two sentences, per project (the repo path) or for everywhere, with the task they came from, pinned
and turned-off flags. A project keeps 40 in use: when a new one arrives the one that has gone longest without coming
up again drops off, pinned ones never. A new note that says what an existing one says (word overlap) refreshes that
one instead of being added.

- Use: when a task starts, the worker asks for the project's and the everywhere notes (pinned first, about 1,800
  characters) and puts them in the agent's rules as "What earlier tasks learned here", marked as background that the
  current request overrides. The task's log says how many were given.
- Learning: after a task has ended and its result is recorded, the worker asks the same agent, in a copy of the
  session that can only read, for at most three lessons as JSON, pointing at what the user said along the way. It
  waits at most 90 seconds, cannot change files, and runs after the worker's slot is free. Skipped for a quick
  question, a failed, held or cancelled task, Antigravity and the extra models, paid runs, and when the vendor's
  quota is red.

## Tasks (phase 2–3)

A worker (`src/worker.ts`, launchd `local.switchboard-worker`) runs on each Mac. Every 10 s it reports which
vendors are signed in, its repos, load and free memory; the daemon hands it the oldest queued task it can run,
routed with the vendors it lacks masked out. Limits per host are in `config/repos.json`.

1. Worktree `~/.switchboard/wt/<id>` on branch `sb/task-<id>` from `origin/<base>`; dependency folders are
   symlinked from the main checkout.
2. The agent works inside it: Claude with `acceptEdits` and its Bash sandbox, Codex with `workspace-write`
   and approvals on request, Antigravity in `auto` mode with `--sandbox` (it has no approval channel in print
   mode). Anything outside the sandbox becomes an approval on the dashboard; no answer in 30 min = deny.
3. Usage limit hit: the vendor is marked red for an hour and the task continues on the next vendor in the
   same worktree with the diff so far (3 attempts).
4. The worker runs the repo's tests under `calm`, then a second vendor reviews the diff read-only with a JSON
   schema; findings without file, line and evidence are dropped. One fix round on blocking findings or
   failing tests.
5. Commit (no attribution), then **merge and deploy by default**: bring the branch up to date with
   `origin/<base>` (rebase, else a merge whose conflicts go back to the agent once), re-run tests if main
   moved, push to `<base>`, then run the deploy step: `deploy` from `config/repos.json`, else `deploy.sh`,
   `scripts/deploy.sh`, `npm run deploy` or `make deploy`; none found means the push is the deploy. Ignored
   local files the deploy needs (`.env*`, `.dev.vars`, `secrets/`, `*.local`) are linked from the main
   checkout. A failed deploy gets one agent fix round. Two fix rounds for failing tests or review findings.
   **A PR is the last resort**: tests still failing, high-severity findings left, unresolved conflicts, or
   `markets/*` without a clean second-vendor review. `archive/combatrobotics` is closed.
6. Claude runs only for tasks the user submits; nothing schedules Claude by itself.

## Phases

1. **Done in v0.1:** quota collection from all three vendors, pace scoring, routing table and API, dashboard,
   status-line feed, rules sync, launchd deploy on the mini.
2. **Done in v0.2:** drivers + queue: submit a task from the phone; the daemon runs it in a git worktree on the chosen
   vendor (`claude -p` stream-json, app-server threads, `agy -p` stream-json), streams output, phone approvals,
   diff view, 3–4 agents at most, `heavy` for builds, treat mem-guard-paused (`T`) processes as waiting.
3. **Done in v0.2, except model-list validation and per-class cost tuning:** review + handoff + overflow: second-vendor review with file/line/repro required per finding; handoff to
   the next vendor on a rate-limit error; API overflow with a hard $50 ledger; model-list validation at
   startup; log measured quota cost per task class and tune thresholds.
4. **Started in v0.4:** `brain` (below). Still to do: embeddings (sqlite-vec) for fuzzy recall, indexing the mini's transcripts into the same store, MCP/skills sync. Original plan: cass MCP over all local transcripts; ChatGPT `conversations.json` importer into SQLite FTS5 +
   sqlite-vec; one `brain` MCP for all three agents. MCP/skills sync (rulesync or extend brain-sync).

## Known unknowns

- `agy /usage` text format: the parser is loose and keeps raw text; tighten once real output is seen.
- Whether the plan is now "Ultra" (no 5-hour window, separate weekly Fable bucket). The status line only
  reports `five_hour` and `seven_day`; the Fable bucket is not visible, so Fable is gated on overall Claude state.
- Antigravity's global rules path: `~/.gemini/GEMINI.md` is assumed; verify agy picks it up.
- Anthropic hasn't said whether a 24/7 personal daemon running `claude -p` is fine; phase 2 keeps Claude
  runs user-initiated, and the driver can switch to API billing by config.

## brain (phase 4)

`src/brain/`: one SQLite FTS5 index (`~/.switchboard/brain.db`, mode 600, never leaves the Mac) over:

- Claude Code transcripts (`~/.claude/projects/**/*.jsonl`): prompts, replies, and the commands/files of
  Bash/Write/Edit/web tool calls; tool output, system reminders and slash-command noise are skipped.
- Codex sessions (`~/.codex/sessions`, `archived_sessions`): messages and shell commands; injected
  AGENTS.md/environment blocks are skipped.
- Antigravity: the chunks of its own search index (`~/.gemini/antigravity/conversation_summaries.db`, read-only).
- ChatGPT: any export zip (or unzipped folder) in `~/Downloads` with `conversations*.json`; the branch the
  user last saw in each conversation is indexed.

JSONL is read incrementally from the last offset; launchd `local.brain-index` runs it every 30 minutes under
`heavy -e`. `bin/brain-mcp` serves it over stdio MCP with `search_history`, `read_session` and
`recent_sessions`; `bin/install-brain` registers it with Claude Code (user scope), Codex
(`~/.codex/config.toml`) and Antigravity (`~/.gemini/settings.json`, `~/.gemini/config/mcp_config.json`).
