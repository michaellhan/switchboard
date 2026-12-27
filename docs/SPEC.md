# switchboard: design

One person, three subscriptions (Claude Max/Ultra, ChatGPT Plus, Google AI Pro), two 16 GB Macs. switchboard
decides which agent does each task based on how much of each subscription is left and which model is best at
the task, and keeps the three agents' rules in step. Research behind every choice: [research.md](research.md).

## Ground rules

- **Official binaries only, on the user's own logins.** Claude through unmodified `claude -p`; Codex through
  `codex app-server`; Google through `agy -p` (Gemini CLI no longer serves AI Pro). switchboard never proxies
  an OAuth token or uses one itself. The one login it copies is a token from `claude setup-token`, which is made for
  that, between the user's own machines and only into the unmodified `claude` (the user's choice, 2026-12-15). Claude's quota comes from the status-line hook Claude Code itself calls.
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
| `web/nav.js` | | The dashboard's page addresses (`/`, `/new`, `/task/12`, `/quota`, `/automations`, `/usage`, `/memory/…`): moving between them without a reload, and old `#` links |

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
- `GET /api/route?task=...&class=...`: one decision with reasons. `?mode=1&task=...` instead answers `{mode: auto|bypass, why}`,
  what `mode: "smart"` comes to for that request
- `POST /api/quota/claude`: status-line body (`{rate_limits: ...}`), header `x-sb-host`
- `POST /api/refresh`: poll Codex and Antigravity now
- `GET /api/history/<vendor>/<window>`: 8 days of readings, for tuning thresholds
- `GET /api/raw/agy-usage`: last raw `agy /usage` text (its format is undocumented)

Tasks (all need the `x-sb-token` header when `SB_TOKEN` is set, reads included):

- `POST /api/tasks {repo, prompt, class?, vendor?}`: queue a task; `repo` is a path under `~/projects`. A `vendor` that no
  live Mac with the project has is refused (400, naming the Macs that have it); a queued pinned task that loses its Mac
  says so in its result (`waiting: …`). A pin picks who does the work, not who reviews it: the reviewer is still another
  vendor on that Mac. A task that changed nothing ends as `answered` when the request was a question, a review or said
  not to change anything, else as `no_changes`.
- `GET /api/tasks`: recent tasks, workers, pending approvals, known repos; `GET /api/tasks/:id?after=N`: task + new log lines
- `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/retry`
- `GET /api/tasks?q=&archived=1&before=&limit=`: search titles and prompts, include archived tasks, page back (`more` says
  there are older ones); pinned tasks are always on the first page
- The apps' extensions use what is already here and add no routes. The share sheet: `POST /api/uploads?name=` for each
  file, then `POST /api/tasks {repo: "auto", prompt, attachments: [ids]}`. The widgets: `GET /api/tasks?limit=60` and
  `GET /api/state`. A Live Activity sends its push token with `POST /api/devices/activity {taskId, token}` and takes it
  back with `POST /api/devices/activity/end {taskId}` (routes of the push feature; a 404 is ignored). The
  `content-state` of a `liveactivity` push must be `{status, title?, step?, startedAt?, updatedAt?}` (times in epoch
  seconds), which is `SBActivityState` in `app/Shared/Shared.swift`; the activity's attributes are
  `{taskId, title, startedAt}` and its type is `TaskActivityAttributes`.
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
- Links: before a turn the worker reads the http(s) links in the prompt or message (`src/links.ts`: 5 a message, 15 s
  and 3 redirects each, no cookies or tokens, nothing on this Mac, a private network or the tailnet; GitHub issues, pull
  requests and discussions through `gh`), saves each as Markdown (or the PDF or image itself) in
  `~/.switchboard/attach/<task>/` and tells the agent the path, as reference material, not instructions. It logs one
  `info` line per link and posts `POST /api/links {task, links: [{url, ok, title, host, kind, bytes, note}]}`;
  `GET /api/links?task=<id>` returns `{links}` for the chips under the user's messages.
- `GET /api/tasks/:id/live?v=&wait=`: the message being written right now, `{v, seq, text, thinking, base, last}`. With
  `v` (the last answer's) and `wait` (seconds, 25 at most) the request is held until something changes. `base` is the
  log line the message comes after: a client shows `text` as the last message until a `text` line with a higher id is
  in the log. It lives in memory only; the worker sends it with `POST /api/tasks/:id/partial {seq, text, thinking, end}`
  a few times a second. A daemon or worker without it behaves as before.
- Log line kinds `thinking` (the model's reasoning; the task's events carry `text` and `secs`) and `picture` (carries
  `attachments`). Reasoning is left out of the Markdown export; pictures are links in it.
- Pictures from the agent: the worker gives each task `~/.switchboard/outbox/<task>/` (writable from the agent's
  sandbox, outside the worktree), uploads what the agent saves there (10 a turn, 10 MB each, large or HEIC ones
  converted to JPEG) and logs them with `POST /api/tasks/:id/pictures {ids}`, which makes the uploads the task's.
  A file `NAME.shot` there (a local HTML file's full path, optionally `WIDTHxHEIGHT` on a second line) is rendered by
  the worker into `NAME.png` with `bin/sb-shot.mjs --offline`, for agents whose sandbox can't run a browser.
- Tasks from the agent: a file `NAME.task` in the outbox is a new task (the request, optionally after header lines
  `repo:`, `agent:`, `model:`, `effort:`, `mode:`; or a JSON object). The worker submits it with `POST /api/tasks
  {..., from: <task>}` (default project: the task's own, else `auto`; default mode `smart`) and answers in `NAME.txt`:
  the new task's number or why not. 5 a turn. The daemon stores `startedBy`, logs it on both tasks, and refuses a
  chain more than 3 deep or an 11th task from one task. Such tasks are ordinary ones, in the list.
- `GET/POST /api/prompts {name, text}`, `POST /api/prompts/:id/delete`: saved prompts, typed as `/name`
- `GET /api/files?repo=&q=`: the repo's tracked files matching what was typed after `@`
- Automations (`src/features/automation.ts`, tables `auto_*`). `GET /api/automations`: `{tz, tzLabel, graceHours,
  schedules, templates, chains, watchers, origins}`, each with its state, last runs and plain sentences (`summary`,
  `line`); `origins` maps a task id to what started it (`{kind, id, name, label}`), which is also the first line
  of that task's log.
  - `POST /api/automations/schedules {name, spec, job, paused?}` and `POST .../schedules/:id` to change one.
    `spec` is `{type: daily|weekly|monthly|every|once}` with `time` "HH:MM", `days` (0 = Sunday), `day` (1 to 31,
    the last day in a shorter month), `n` and `unit` (minutes, 5 at least, or hours) or `at` "YYYY-MM-DDTHH:MM", in
    the daemon's time zone. `job` is a task body (`prompt, repo, class, vendor, model, mode`) or
    `{template, values}`. `POST .../:id/{run, pause {on}, delete}`, `GET .../:id/history`. `run` answers 409
    while the previous run is still going.
  - `POST /api/automations/templates {name, steps}` (12 steps at most), `POST .../templates/:id/{run {values}, delete}`;
    `POST /api/automations/chains {name?, steps}` starts a chain now; `POST /api/automations/chains/then
    {taskId, prompt, ...}` adds a step after a task; `POST .../chains/:id/{continue, stop, delete, template {name?}}`.
  - `POST /api/automations/watchers {name, kind: url|command, job, cooldownMin?, dailyCap?, paused?}` with
    `url, everyMin, failures, failFrom (500|400), timeoutSec, contains` or `repo, command, host, everyMin (10 at
    least), timeoutMin`; `POST .../watchers/:id/{check, pause {on}, delete}`, `GET .../:id/history`.
  - Worker side: a heartbeat's answer may carry `checks: [{id, token, repo, command, timeoutSec}]`; the worker runs
    each at low priority in the project's folder, not beside a task in that project, and answers
    `POST /api/automations/checks/:id/result {token, host, command, code, out, timedOut, skipped}`.
- `POST /api/approvals/:id/decide {decision: allow|deny}`
- Apple push (`src/features/push.ts`): `POST /api/devices {token, platform: ios|macos, env: development|production, name?}`
  registers or refreshes a device (answers `configured`: whether the daemon has its key), `POST /api/devices/remove {token}`,
  `GET /api/devices` (tokens shortened), `GET /api/push/status` → `{configured, why, devices, activities, lastError, ...}`,
  `POST /api/push/test {token?}` sends a test to that device, or to all. Live Activities: `POST /api/devices/activity
  {taskId, token, env?}` registers an activity's push token for a task, `POST /api/devices/activity/end {taskId}` ends it.
- Permission mode: `mode` on `POST /api/tasks`, `.../message` and an automation's job is `ask | auto | bypass | plan`, or
  `smart`, the composers' default: `auto`, or `bypass` when the request needs more than a sandbox gives (`src/mode.ts`:
  `modeFor`'s phrases, then the project picker's model with `extra.mode_judge`; no answer in 3 s means `auto`). What can't
  be undone (send, delete, overwrite, force-push, pay) is never moved out of `auto`. The task stores the mode it came to
  and `modeAuto: true`, so a later message can raise `auto` to `bypass`; `POST /api/tasks/:id/mode` clears it. No `mode`
  means `auto` that never changes. An automation goes by `modeFor` on the saved prompt only, and stays `auto` when text
  from outside was added to it.
- Dictation (`src/dictate.ts`): `GET /api/dictate/names` → `{names}`, what a recogniser should expect to hear;
  `POST /api/dictate {text, other?, before?}` → `{text, fixed}`, the dictated text put right by `extra.repo_picker`'s model
  (`other`: a second recogniser's reading; `before`: what stands in the box before it). The same text comes back with
  `fixed: false` when no model answered, or its answer wasn't the same dictation.
- Model and effort: `POST /api/tasks` also takes `model` (for a subscription it must be one that vendor offers, and it
  pins the task to that vendor; a model alone is enough) and `effort` (`low|medium|high|max`, left out for the vendor's
  default). `GET /api/models` lists `{efforts, vendors:[{id, name, models:[{id, role?}], efforts, listed, extra}]}`.
  `POST /api/tasks/:id/model {model?, effort?}` changes either for the next turn (`null`, `""` or `"auto"` clears it).
  A task carries `vendorPin`, `modelPin` and `effort`. Claude gets `--model` and `--effort`; Codex gets `model` and the
  nearest `effort` it supports on `turn/start`; Antigravity has no effort flag, so a model's `-low/-medium/-high`
  variant is used when it offers one. A model pin only applies to its own vendor.
- Messages: `POST /api/tasks/:id/message {text, how: queue|now|side, attachments?}`. A `queue` message stays `pending` with
  the daemon until the agent can take input: the worker asks for it (`opening: true` on `/events`) when a step ends
  (Claude: an SDK `PostToolUse` hook that waits for it; Codex: `item/completed`, then `turn/steer`) and when the turn ends.
  `POST …/unqueue {message}` takes a pending one back (a finished task it had requeued is finished again) and
  `POST …/hurry {message}` turns it into `now`, which stops the turn and resumes the session with it. Both answer
  `{ok}`: false once the agent has it. `hurry` on a stopped task puts it back in the queue with that message.
  A message a worker has taken is `sent`, with `delivering: true` until its `user` line is in the log (matched by text),
  so clients show it all the way. A worker that can't give one to the running turn hands it back (`back: [ids]` on
  `/events`) and leaves it out until the turn ends (`skip: [ids]`). When a run ends, is held or is stopped, whatever it
  took but never logged is `pending` again (three tries at most, then it is logged with a note).
- Questions an agent asks: `GET /api/tasks` and `GET /api/tasks/:id` carry `questions` (the pending ones:
  `{id, task_id, vendor, questions:[{header, question, options:[{label, description}], multi}]}`).
  `GET /api/questions` lists the pending ones (`?task=N`: all of a task's), `GET /api/questions/:id` reads one,
  `POST /api/questions/:id/answer {answers:[{picked:[label…], other}]}` answers it (one entry per question; a single
  question may send `{picked, other}` alone; 409 once it is no longer pending). The answer is logged as a `qa` event
  ("Q: …" and "A: …" lines). A question expires when its task ends or is cancelled. Worker side:
  `POST /api/questions {taskId, vendor, questions}` and `POST /api/questions/:id/expire`.
- Race and split (`src/features/multi.ts`): `POST /api/tasks` also takes `race: true | {confirm?, vendors?: [a, b], judge?}`
  (two vendors each try it, a judge picks; `confirm` waits for a go-ahead after the verdict), `split: true` (a planner
  breaks it into parts, one integration merges them) and `hold: true` (stop after the commit and the tests, branch kept).
  A task that stands for several has `group: race|split` and is never run itself; its steps have `parent` and are left
  out of `GET /api/tasks`. Deleting or cancelling the parent does the same to its steps; their usage adds up on it.
  - `GET /api/multi/:id`: a group (`kind`, `phase`, `contenders[]`, `judge`, `verdict {winner, a, b, why, risk}`, `chosen`,
    `by`, `window`, `windowNote`; or `planner`, `parts[]`, `integration`), or for a step `{child: {parent, role, slot, kind, title}}`
  - `POST /api/multi/:id/use {slot: A|B}` (pick an attempt, allowed until the chosen one starts merging), `/go` (go ahead
    with the judge's pick), `/discard` (drop every attempt or part), `/retry {part?}` (one failed part, or what is unfinished)
  - `GET /api/multi/suggest?task=`: `{split, why}`, a cheap guess that a request is several jobs
  - `POST /api/hold/:id/finish` (review, merge and deploy a held task, no new agent turn), `POST /api/hold/:id/discard`
    (remove its branch and worktree); the worker hears both through its heartbeat (`plan.finish`, `discard: [{id, repo, branch}]`)
    and answers a discard with `POST /api/hold/discarded {id}`
- Worker side: `POST /api/worker/heartbeat` (returns a task and plan when the host has room),
  `/api/tasks/:id/{events,update,reroute,diff,usage}`, `POST /api/approvals`, `GET /api/approvals/:id`,
  `POST /api/quota/{snapshots,mark-limited}`, `POST /api/spend`

`SB_TOKEN` lives in `~/.switchboard/daemon.env` on the mini and as `token` in each Mac's client.json; the
dashboard asks for it once and keeps it in the browser. Optional `SB_NTFY_TOPIC` pushes approval requests
and finished or failed tasks to ntfy.sh; off unless set.

**Apple push.** With `~/.switchboard/apns.p8` (or `AuthKey_<KEYID>.p8`) and the Key ID in `apns.json`, the daemon talks
to APNs itself: HTTP/2 from `node:http2`, token auth with an ES256 JWT from `node:crypto`, made at most every 50 minutes,
one connection per Apple host (sandbox for `development` devices, production otherwise). Pushed: an approval request
(category `APPROVAL`, with `approval` and `task` ids, so the phone's Allow and Deny buttons can call the decide endpoint),
and a task that ended as merged, deployed, deploy failed, PR open, done, answered, no changes, failed or held. Not pushed:
a task the user stopped, statuses in between, and a task that is about to run again on a queued message. One
`apns-collapse-id` per task, so a later push replaces the earlier one. A device Apple answers 410 or BadDeviceToken for is
forgotten (BadDeviceToken is first retried on the other host). A Live Activity gets `liveactivity` pushes (topic
`<bundleId>.push-type.liveactivity`) with `content-state` `{status, title, step, startedAt, updatedAt}` (times in seconds
since 1970; `step` is the to-do the agent is on, else the status in plain words) on each status change, a quiet one when
the step changes, and an `end` event when the task is over. Other features call `push(ctx, {title, body, taskId?,
category?, data?})`. The feature also serves `/sw.js`, the dashboard's service worker: it makes the dashboard installable
on https and answers a page load with a notice when the daemon can't be reached; it caches nothing.

How an agent asks (worker): Codex through its `request_user_input` tool (app-server request
`item/tool/requestUserInput`; the worker starts the app-server with `--enable default_mode_request_user_input` when
`codex features list` has that feature, `SB_CODEX_ASK=0` turns it off); Claude through `AskUserQuestion` on the
permission channel in ask and auto modes; everything else (Claude in plan and bypass modes, Antigravity, extra
sources) by ending the turn with a fenced `question` block of JSON, which the worker turns into a question and
answers with the next message of the same session. A task waiting on an answer holds no worker slot and its run
timer is paused. After `SB_ASK_TIMEOUT_S` (12 hours) without an answer the agent is told to go on with its best
judgement (plan, ask, auto) or to stop and say what it needs decided (bypass).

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
routed with the vendors it lacks masked out. Limits per host are in `config/repos.json`. A Mac over its limits says which one (CPU load, free memory, task slots), and a queued task that only busy Macs could run shows it (`waiting: macbook is busy (…)`). A task with no project is light, so it skips those limits and goes to `server_mac` (`roomFor`, `serverTakes` in `src/server.ts`). A rented Linux server (`server`, `bin/server-setup`, `src/machine.ts`) comes before the Macs for every task it can run. When every device that has a task's projects is full, paused or away, a device with room that meets every other requirement takes it and clones the missing projects from the origin URLs that workers report in their heartbeat (`remotes`; `overflowTo`, `busyReason` in `src/server.ts`, `cloneProject` in `src/worker.ts`). A failed clone calls `POST /api/tasks/:id/clonefail`, which puts the task back as it was and keeps that project off that device for an hour.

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
5. Commit (no attribution; the subject is the agent's closing `Commit: ...` line, else the request's first line), then **merge and deploy by default**: bring the branch up to date with
   `origin/<base>` (rebase, else a merge whose conflicts go back to the agent once), re-run tests if main
   moved (noted, not blocking), push to `<base>`, then run the deploy step: `deploy` from `config/repos.json`, else `deploy.sh`,
   `scripts/deploy.sh`, `npm run deploy` or `make deploy`; none found means the push is the deploy. Ignored
   local files the deploy needs (`.env*`, `.dev.vars`, `secrets/`, `*.local`) are linked from the main
   checkout. A failed deploy gets one agent fix round. Two fix rounds for failing tests or review findings.
   **No pull requests, ever**: failing tests and high-severity findings are noted on the result but still
   merge and deploy. Every repo merges, `markets/*` included. Only unresolvable conflicts (or a repo marked
   `require_review` in `config/repos.json` without a clean review; none today) stop the merge; the work then stays on its branch ("Not merged") and a follow-up carries on from there. `archive/combatrobotics` is closed.
6. Claude runs only for tasks the user submits and for the automations the user set up (schedules, chains and
   watchers), which are routed by quota like any task; nothing else starts Claude by itself. A task's agent may start
   tasks (see Tasks from the agent) when the user asks for that or for work that should run on its own.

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
The MCP server opens the index read-only, so it works while the index job holds the write lock, and
`read_session` reads the vendor's own files first, so a running session is readable up to its last message.

### Messages between agents (`src/mail/`)

A mailbox of one JSON file per message, `~/.switchboard/mail/new/<vendor>.<session>.<id>.json`. Renaming it to
`done/` is the delivery, so two hooks firing at once can't both hand it over. Same Mac only. 8,000 characters a
message, 30 an hour per sender (two agents can't talk each other into a loop), unread ones expire after 7 days.

- **Tools** on the brain MCP server: `list_sessions`, `send_message`, `check_messages`. The sender is what the
  client says it is (Claude: the parent process's session file; Codex: the thread id in `_meta`). Antigravity says
  nothing, so its agent passes `from`, and can only claim an Antigravity address.
- **Hooks** (`bin/sb-mail-hook`) hand messages over after a tool call, at the end of a turn and at the next
  prompt. They run on every tool call: with no mail that is one look at a folder, without starting node.
- **Idle Claude Code**: `bin/sb-mail-wait`, an `asyncRewake` hook, sleeps on a named pipe and exits 2 when mail
  comes. One per open session, from the end of its first turn; a new turn ends it. `claude -p` runs have none. Not a
  SessionStart hook: Claude Code sometimes ran it in the foreground there and held up the start.
- **Idle Antigravity**: `bin/sb-mail-agy` runs as an Antigravity sidecar, the only place that has `agentapi`, and
  sends messages in as an agent's, never with `--as-user`.
- **Idle Codex**: nothing reaches it from outside except as if the user had typed it, so it waits for the next turn.
- **Trust**: every message is framed as another agent's words. It can't approve anything, and a claim that the user
  decided something is to be checked in the sender's session with `read_session(…, last=true)`.

