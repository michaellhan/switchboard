# switchboard

Quota-aware router and task runner for Claude Code, Codex and Antigravity on one person's subscriptions:
submit a task from the phone, it runs in a git worktree on whichever vendor has quota, gets tested and
reviewed by a second vendor, then merges into main and deploys (always; no pull requests). Design: [docs/SPEC.md](docs/SPEC.md).

No npm dependencies: Node 24+ runs the TypeScript directly and has SQLite built in.

```bash
npm test
SB_NO_POLL=1 npm start          # local dev on 127.0.0.1:7788
```

## Mac mini (daemon)

```bash
git clone git@github.com:michaellhan/switchboard.git ~/projects/ai/switchboard
printf 'SB_HOSTS=127.0.0.1,100.101.212.102\nSB_BRAIN_SYNC=1\n' > ~/.switchboard/daemon.env
sed "s#__HOME__#$HOME#g" ~/projects/ai/switchboard/launchd/local.switchboard.plist > ~/Library/LaunchAgents/local.switchboard.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.switchboard.plist
codex login --device-auth       # once
agy                             # once, to sign in
```

Deploys: push to `main`. repo-sync fast-forwards the mini within 5 minutes and the daemon restarts itself.
A changed plist in `launchd/` is not picked up that way: run the `sed` line above again, then
`launchctl bootout gui/$(id -u)/local.switchboard` and the `bootstrap` line.

## Each Mac (Claude quota feed)

```bash
~/projects/ai/switchboard/bin/install-client --url http://100.101.212.102:7788 --host macbook
```

Undo with `--uninstall`. Dashboard: http://100.101.212.102:7788 (any device on the tailnet; add to Home Screen on the phone).
Behind `tailscale serve` it is also at the Mac's https address on the tailnet, where it installs as an app (see Using it);
the daemon itself keeps listening on plain http.

## Each Mac (worker)

```bash
sed "s#__HOME__#$HOME#g" ~/projects/ai/switchboard/launchd/local.switchboard-worker.plist > ~/Library/LaunchAgents/local.switchboard-worker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.switchboard-worker.plist
```

It reads the daemon url, host name and token from `~/.switchboard/client.json`; optional overrides go in
`~/.switchboard/worker.env` (`SB_VENDORS=codex,agy` to keep a vendor off this Mac, `ANTHROPIC_API_KEY` to
allow API overflow here). Log: `~/Library/Logs/switchboard-worker.log`. It only picks up new code when idle.

## Adding more devices (workers & clients)

Switchboard supports any number of worker machines (Macs, Linux servers/VPSs, Linux desktops, WSL, Windows) and client devices (iPhone, iPad, Mac app, or any browser on Android, Windows or Linux).

### From the dashboard or app (easiest)

Open **Quota → Devices → Add device** (or **Settings → Add another device** in the Mac/iPhone/iPad app):

- **Add a worker machine (Mac, Linux server, Linux/WSL, Windows):** pick the device type, optional name and role (`Personal` or `Server`), and run the one-time command on that machine (`curl -fsSL … | bash` on macOS/Linux/WSL, or `irm … | iex` in PowerShell on Windows). The code is single-use, expires after 15 minutes, and never puts your token in the script URL. The dialog updates live once the worker checks in.
- **Pair a phone, tablet, Mac or browser:** scan the one-time QR code (or copy the link).
  - **Browser / Android / Windows / Linux:** opens `#pair=…` over Tailscale, exchanges the code once for your token, and signs in with one tap. Install it to your home screen from the browser menu.
  - **iPhone / iPad / Mac app:** opens `switchboard://pair?url=…&code=…`. Once connected over Tailscale, the Door pairs automatically so iPhones, iPads and Macs all work even when Tailscale is turned off.

### From the terminal over SSH

Push the universal installer to any Mac, Linux server, Linux desktop, or WSL machine you can SSH into:

```bash
bin/add-device user@host [name] [--server|--personal]
```

### Managing devices

Tap **Configure** on any worker in **Quota → Devices** to change its display name, prompt nicknames (e.g. `studio, desktop, pc` so saying "run this on my studio" routes there), role (`Auto`, `Personal`, `Server` — any number of servers share server-eligible work), `Home device`, `Always-on for chats`, `Pause new tasks`, or live concurrency/memory limits.

To include a new Mac in shared brain history sync without editing `config/brain.json`:

```bash
node src/brain/cli.ts add-peer studio mhan@studio
```

## A server instead of a Mac

A rented Ubuntu 24.04 server (8 GB is enough) can take the tasks, so they don't wait for a Mac. Put your SSH key on it, then:

```bash
bin/server-setup ubuntu@SERVER-ADDRESS
```

It installs the agents, the worker and their sandbox. The sign-ins there are yours to do (Tailscale, GitHub, Codex,
Claude): `ssh -t ubuntu@SERVER-ADDRESS ./server-setup signin` takes you through them and starts the worker. Its worker is called `cloud`, the
`server` in `config/repos.json`: every chat goes there, and every task in a project cloned there
(`~/server-setup add sites/countries`). While it is off, full or not set up, the Macs take them. iPhone and Mac apps,
your own data, new projects, tasks about a whole folder and requests that auto mode runs with bypass permissions (they
need a machine of yours, and the server can't reach the Macs) stay on the Macs, unless you say to use `cloud`.

Clone only projects whose deploy works from there: one that needs a login or an ignored env file the server lacks
would deploy a broken build.

## More than one account (Claude, Codex)

Each vendor's ordinary login is the account `main`, signed in on each machine. To add another subscription of your own,
press **Add account** on its card in Quota (dashboard, Mac app or iPhone) and sign in on the page it opens; the code it
shows goes back into that window (Claude) or into the page (Codex).

- **Claude: once for every machine.** A worker runs `claude setup-token`, which makes a login that lasts a year and is
  meant to be used in several places. The daemon keeps it and every worker fetches it within a minute, also one you add
  later (`src/logins.ts`). An ordinary login can't be copied: its refresh token works once, so the first machine to renew
  it would sign the others out. A machine that already has its own login for the account keeps using that. The shared
  one can't use claude.ai connectors or Remote Control. It is a file only your user can read, in the account's folder
  and in the daemon's `logins.json`; it travels over Tailscale only, the public door doesn't let it through, it is never
  logged, and Claude Code keeps it from the commands an agent runs. One that Claude turns down is deleted everywhere.
- **Codex: once per machine**, under the same name on each. OpenAI says not to use one login file on several machines,
  and only its Business and Enterprise plans have a token for that.

The same from a terminal, for that Mac alone:

```bash
~/projects/ai/switchboard/bin/sb-account add claude second
```

An account lives in `~/.switchboard/accounts/claude/second`, which the unmodified CLI uses as its folder
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). A one-time code pasted into the dashboard passes through the daemon's memory and is
not stored or logged. A sign-in that turns out to be an account already added here is undone where the CLI says whose it
is, so one subscription doesn't count twice.

- A task goes to the account with the lowest usage (its most-used live window; an account with a weekly balance about
  to expire goes first, one at its limit last). The Quota pane shows every account and which gets the next task.
- A task's follow-ups stay on the account that holds its session until that account is about to run out; being ahead of
  its week alone doesn't move them. Another account can't open the session, and from Opus 5.6 on Claude's thinking is
  readable only in the account that wrote it. When an account hits its limit mid-task, the task carries on with another
  account of the same vendor, then with another vendor.
- Whoever takes over gets the conversation as text: the messages, the questions you answered, and the steps the last
  agent took (commands, files read and changed, searches), one short line each with keys and tokens hidden
  (`src/steps.ts`). Mid-task it also gets the diff. Steps have room of their own, so they never push out what was said.
- To choose yourself, say so in the chat ("switch to claude", "use my harvard account"), or pick the agent in the reply
  box or with `/agent`. The next turn runs there and stays there. A new agent, or a login on another machine, can't open
  the old session, so it gets that text; the chat moves to a machine where that login is signed in,
  unless its old one still has unfinished work. Only a plain instruction counts (`src/switch.ts`), not a mention.
- The folder shares `main`'s settings, skills and rules (links, refreshed by the worker) and gets your own MCP
  servers. Connector tasks (Gmail, Calendar, ...) always run as `main`, whose connectors the worker reports. It reports
  none while `main` is signed in to an account that isn't yours (the address in `~/.config/gcal-sync/account`; without
  that file, a team's), and each connector call checks again. Every other Claude run starts without connectors.
- Readings: Codex accounts are read directly every 5 minutes. A Claude account is read by the status line when you
  use it yourself (`bin/sb-account run claude second`), and from its task runs when Claude says how full it is or
  that it is at its limit; with no reading yet it counts as unused.
- `bin/sb-account list` shows what is signed in here; `remove` signs out and deletes the folder, and takes a shared
  Claude login off every machine.
- Antigravity has no documented way to keep a second login, so it stays one account.
- The vendors' terms are about your own use: several subscriptions of yours is one thing, pooling other people's
  accounts is not allowed by any of the three.

## Each Mac (brain: shared memory)

```bash
~/projects/ai/switchboard/bin/install-brain      # MCP for Claude Code, Codex, Antigravity + 30-min index job
node --disable-warning=ExperimentalWarning ~/projects/ai/switchboard/src/brain/cli.ts search wrangler deploy
```

Drop a ChatGPT export zip (or the folder Safari unzips it into) into `~/Downloads`; the next index run picks it up. Undo with `install-brain --uninstall`.

Both Macs hold the same memory: after each index run the hub (`config/brain.json`, the MacBook) swaps new docs with the mini over ssh, so agents on either Mac can search chats from both. Results from the other Mac show as `claude@mini`. `bin/brain stats` shows the counts per Mac.

Search also finds conversations by meaning, not just exact words: each index run embeds new chats with a local Ollama model (`nomic-embed-text`, installed with `brew install ollama && brew services start ollama && ollama pull nomic-embed-text`), and `search_history` lists the closest conversations after the keyword hits. Without Ollama, search is keywords only.

### Messages between agents

Any session can write to any other on the same Mac, whichever vendor it runs on. Tell an agent "send this to my Claude kalshi session" or "ask Codex …"; it uses the brain tools `list_sessions`, `send_message` and `check_messages`. The receiver sees who wrote it, that it was not you, and that it can't approve anything for you.

| Receiver | When the message arrives |
|---|---|
| Claude Code | After its current step; an idle session is woken |
| Codex | After its current step, or at its next turn when idle |
| Antigravity | At its next step or turn; right away, idle or not, with the sidecar on |

`install-brain` sets this up. Two switches are yours, once per Mac: in Codex run `/hooks` and trust the `sb-mail-hook` ones (without that, Codex only gets messages when it calls `check_messages`), and in Antigravity's Automations turn on "Messages from other agents (Switchboard)". From a shell: `bin/sb-mail list`, `bin/sb-mail send <to> <message>`.

Model names in `config/routing.json` are checked against what each worker's Codex and Antigravity CLIs offer: a name they don't offer shows a warning on the dashboard, and a run uses the nearest real id instead of failing.

switchboard learns how much of each quota window a task of each class uses on each vendor (from readings before and after tasks that ran alone on that vendor; the median of the last 15, once there are 3). The router then skips a vendor a task would likely run out of midway, unless you pinned that vendor. The dashboard lists the learned figures under Current routing.

## Extra models (OpenUncensored, own GPU, local Ollama)

Beyond Claude, Codex and Antigravity, a task can run on a model you pick yourself: choose the source in the
vendor menu on the dashboard, then the model. The router never picks these on its own. They run through the
Codex CLI, so they get Codex's sandbox and approvals, and their work is reviewed by one of the three main
vendors before it merges. Settings live in `config/routing.json` under `extra`.

- **OpenUncensored (hosted, pay per token).** Put your API key in `~/.switchboard/openuncensored.key`
  (`chmod 600`) on each Mac that should run these; the worker picks it up within a few minutes. The model list
  and prices come from the API. Spend is tracked per task and no new task starts once the month reaches
  `monthly_cap_usd` ($25); a single task stops at $5.
- **OpenRouter (hosted, pay per token).** The original (not uncensored) DeepSeek, GLM, Kimi, Qwen and Inkling
  models, usually at a fraction of the uncensored builds' price. Key file: `~/.switchboard/openrouter.key`.
  It shares the one $25 monthly budget with OpenUncensored.
- **Own GPU (Modal, paid by the hour).** Qwen3.8-27B, abliterated, on a GPU that switches off after 5 idle minutes. The
  mini's forwarder (`~/projects/ai/heretic`, port 8027) lists the model without starting the GPU, holds a request
  while it starts, and stops at its own $25 a month, apart from the budget above.
- **Local (Ollama, free).** Run `bin/local-models.sh` on the Mac that should run them (the mini). It pulls the
  `install` models and saves each under a `sb-` name with a context window Codex fits in. One local task runs
  at a time. `planned` lists larger models for a Mac with more memory: `bin/local-models.sh sb-qwen3.5:27b`
  prepares one by name, `bin/local-models.sh --list` shows them all.

## Using it

The dashboard and the apps share one set of features:

- Every page of the dashboard has its own address: `/` (the task list), `/new`, `/task/12`, `/quota`, `/automations`,
  `/usage`, `/memory` and `/memory/topic/project`. They open directly and in a new tab, survive a reload and work with
  Back and Forward. The daemon answers each with the same page (`PAGE` in `src/server.ts`) and `web/nav.js` shows the right
  part, so a new page goes in both. The old `#task/12` links still work and turn into the real address. Never add a page
  address with a `#`; only `#pair=…` keeps one, since its code is a secret.
- Attach files to a new task or a message: the paperclip, paste, or drag and drop. Images go to the model; other files
  are saved on the worker Mac and named to the agent. 25 MB a file, 10 a message.
- Links in a prompt or a message are read for the agent before its turn (5 a message at most): the page is saved as
  text on the worker Mac and the agent is told where it is. GitHub issues, pull requests and discussions go through
  `gh`; linked PDFs and images are downloaded. Addresses on this Mac, private networks and the tailnet are skipped. The
  log says "Read example.com: 12 kB" and the message gets a chip per page. A link in backticks is left alone.
- Dictate into either message box with the microphone: click to start, click again or Esc to stop, or hold it while you
  talk. The apps recognise speech on the device (macOS and iOS 26 and later), so the sound never leaves it. When you
  stop, or press Send, the daemon has the quick model that picks projects put the text right: misheard names, "um", "no
  wait, three" (`src/dictate.ts`; the names are `extra.dictation.names` in `config/routing.json` and your projects; text
  goes to OpenRouter, as a request does when its project is picked). `bin/dictate-eval.ts` measures it. The dashboard
  uses the browser's dictation and the same correction, so the button is only there on https, and the browser may send
  the audio to its own speech service. While the microphone is on, the button is a red "Listening"
  pill with bars that move as you speak and the box has a red outline; "Starting…" in grey means it isn't taking
  anything in yet.
- The keyboard is in the message box as soon as a window or a task opens, so you can start typing (not on a phone,
  where it would cover half the screen).
- `/` in a message box lists commands and saved prompts; `@` lists the project's files. In a task, `/btw why this
  layout?` asks in the side chat while the task carries on (`/side` does the same), `/now` sends at once, and there are
  `/stop`, `/retry`, `/changes`, `/rename`, `/copy`, `/archive` and `/new`. `/plan`, `/ask`, `/auto` and `/bypass`
  switch the permission mode, and take the request or message along if you type it behind them. `/model`, `/effort`
  and `/agent` (which agent and login) list their choices, as does `/project` on a new task. `/quota`, `/usage`, `/automations` and `/memory` open those
  pages. A message that starts with any other `/word` is sent as it is, and a saved prompt with a command's name wins.
- **Auto mode** is the default: no questions, the agent works in a sandbox and its own reviewer decides what else is safe.
  When the request needs more than that (install software, work on another Mac or your phone, change a system setting), it
  runs with bypass permissions instead, and the chip and a line under the box say so and why before you run it. A later
  message in the task can do the same. A request to send, delete, overwrite, force-push or pay for something always keeps
  the sandbox, and so does one from the share sheet, a watcher's fix and the later steps of a chain, whose text isn't
  all yours. Pick "Auto, always sandboxed", "Ask first", "Bypass permissions" or "Plan only" to decide yourself; the
  composer remembers it. How: `src/mode.ts` (set phrases first, then one quick question to the model that picks
  projects, which also has to say that nothing is lost); `bin/mode-eval.ts` measures it on `test/mode-cases.json`.
- **Auto project**: leave the project on Auto and switchboard works out where the request belongs. It goes by a
  project's name in the request, a link to a page a project serves (your site's address and the page), the name of a folder
  only one project has (`cram` inside the website), and your closest past chats; when those agree it just runs.
  A site checkout another project's deploy script fills (qviewer-app, built by qviewer) sends its links to the source.
  Otherwise a small model reads a card for every project (what it is, or for one without a README its page title, app
  name, notes or main script; the titles of its notes and plans; its folders and pages; where it and its deploy are
  live; recent commits; each Mac sends the cards for the repos it has), plus the projects worked in over the last
  three days (tasks and chats in every harness), and its pick runs without asking only when something else agrees. When it isn't sure it asks "Which project is this for?" with the likely ones to tap; you can also
  type a name, a page or a link, and an answer it can't place is asked again rather than run on the guess you turned
  down. Your answers are remembered and shown to the model next time.
  The line under the box names the project while you type: after each word a quick model is asked about the text so
  far, and 0.2 s after the last key the whole request is (`web/guess.js`, `app/Switchboard/Guessing.swift`). A guess
  for half a sentence only shows when it is fairly sure. A name,
  a link or a page needs no model and takes about 0.1 s; the rest takes about 0.8 s, 9 in 10 under 1.3 s. A second model is asked
  alongside the first. When the first isn't sure, the two agreeing settles it; otherwise the second one's pick leads
  the list and it asks. A source that hasn't answered in 1.5 s gets company from the next one. All of it is set in
  `extra.repo_picker` in `config/routing.json`, costs about a cent per request typed, and counts toward the monthly cap.
  `node bin/guess-eval.ts` measures the guess against your own past requests (the first message of each past
  conversation, labelled with the project it happened in) and the hand-labelled cases in `test/guess-cases.json`;
  `--chain` asks the way the daemon does, second model included, and times it.
- **Run on a device**. In New task, open **Options → Auto device** and choose a worker. The choice
  applies to this task, including race and split steps. If the worker is paused or offline, the task waits for it.
  If the worker lacks the project or agent, choose a different device or Auto. The next task starts on Auto.
- **Automatic routing**. You can also name a device in the prompt. "on this Mac" is the Mac you send it from (from the phone, `home_mac`
  in `config/repos.json`), "on the mini" or "on my MacBook" is that one. Said in a follow-up, it moves the task: the
  agent there gets a recap. A request about your own data (Messages, Downloads...) goes to `home_mac`. If that Mac is
  asleep the task waits and says so. Nothing said: any Mac with room.
- **Busy Macs**: a task with a project waits for a Mac with a free task slot, enough free memory and a CPU under its
  limit (`limits` in `config/repos.json`). Only normal-priority work counts as CPU load: long jobs run under `heavy` give
  way to a task. A question about a whole topic folder only reads, so it starts on a Mac at once, like a chat.
- **Overflow**: when every device that has a task's projects is full, paused or away, the task moves at once to a
  device with room that lacks them. That device clones each missing project into `~/projects/<repo>` from the origin
  URL the devices that have it report in their heartbeat, then runs the task. Devices with the projects always come
  first, and a device picked in the composer stays binding. A project with no remote can't move: the queue says so.
  A failed clone puts the task back in the queue for the devices that have the project, and that device isn't sent
  the project again for an hour. A task whose projects no single device has says which device has which, and moves
  to a device that can clone the rest.
- **Several projects at once**: a change that spans projects, like a backend and its frontend in separate repos, goes to
  all of them in one task. Switchboard picks this when the request names two projects and asks for a change. It also
  picks it when the request names one project and says "backend and frontend", "both ends" or "full stack", and that
  project has sibling parts (`shop-api`, `shop-web`). The picker model can choose it too. When it isn't sure, it
  offers the combination as a choice. By hand: "Several projects…" in the composer, or `repo: "shop/api+shop/web"`
  in the API. One agent works in a worktree of each, on the same branch. Each project with changes is tested,
  reviewed (one combined diff), committed and merged on its own. Only a Mac that has all of them takes the task.
  Races and splits run in the first project only. When one named project may only be the reference ("fix web to match api"), it asks.
- **Chats** (requests without a project) don't wait for a free Mac: they run on the rented server when there is one
  (see A server instead of a Mac). Without it they start within seconds on `server_mac` in
  `config/repos.json`, the Mac that is always on, however busy its CPU or task slots are. They are held only when it has
  under 10% of its memory free or runs 4 tasks over its slots; with the server away another Mac takes them.
- **Private data** (Messages, WhatsApp, Contacts, Mail, Safari, other apps' files): agents can't read it by default. A
  task that names it, or an agent that runs into it, puts up an Allow card; allow it and only that task's agent can,
  until the task ends. There is no card when you picked bypass permissions yourself, typed the request and
  it names the data; automations, and auto mode that became bypass, always ask. Reviewers, side chats and other tasks never get it. It works once Switchboard is switched
  on in System Settings → Privacy & Security → Full Disk Access on that Mac: the app, not Codex or Claude, opens the
  data for the agent, so one switch covers them all. While it is off the task tells you so. The switch applies to
  anything that starts the app's `--agent-job`, so other programs running as you could use it too. How: `src/access.ts`.
- Changes shows the task's diff, file by file, and stays after the task is merged.
- The agent's to-do list sits above the reply box while it works. A finished task shows its time and tokens.
- Search the task list, pin, rename, archive, delete, run again, or edit and run as a new task (the ⋯ menu).
- Copying: select across paragraphs, lists, tables and code as one text, or use the Copy button on an answer, a code
  block or a table. It pastes formatted into docs and mail (no colours or fonts of ours) and as clean text into a
  terminal or chat; the arrow next to Copy has Markdown and plain text. The whole conversation copies or downloads as
  Markdown.
- An unsent message is kept as a draft.
- A message sent while the agent works goes in after its current step, without stopping it (Antigravity takes it when
  its turn ends). It is in the conversation from the moment you send it, with a line that says where it is ("Queued for
  after this step", "Handing it over…"). Until a Mac takes it, **X** brings its text and files back into the box
  to edit, and **Send now** (or ⌘↩ when you send it) cuts off what the agent is doing and sends it at once. If the run
  fails before the agent got it, it runs as a follow-up; if you stopped the task, it stays there with **Send**. One that
  doesn't reach the daemon goes back in the box.
- Each turn is your message, one shut line for the process ("Worked for 3m 18s · 17 commands"), and the answer as
  plain text, with what became of the work on a quiet line under it (merged, deployed). Click the line for everything in between: what the agent
  said along the way, its steps, the notes and the second opinion.
- The answer appears as it is written (Claude and Codex). The model's reasoning is a folded "Thought for 12s" line
  that opens; Codex gives only the time.
- An agent can show you pictures: whatever it saves to its outbox folder (`~/.switchboard/outbox/<task>/`, outside
  the project) appears in the conversation. 10 a turn, 10 MB each.
- When a task changes how something looks, the agent is told to look at the result before it says it is done and to
  show before and after pictures. `bin/sb-shot.mjs <url | file.html> <out.png>` takes the screenshot with a Chromium
  of its own (Playwright's, or one in `SB_CHROME`): headless, muted, on a throwaway profile, never a window.
- Automations (in the sidebar) start tasks by themselves, routed by quota and reviewed like any task:
  - a **schedule** runs a saved request every day, on chosen weekdays, every month, every few minutes or hours, or
    once. Times are the daemon Mac's. A run missed while switchboard was off happens once when it is back, if
    that is within 6 hours; a run is skipped while the one before it is still going.
  - a **chain** runs steps one after another, each with the result of the one before (`{{previous}}`). Then… in a
    task's ⋯ menu adds a step after that task. A saved chain can have blanks (`{{name}}`) to fill in per run, and
    a schedule can run one. A step that fails, is stopped or is held stops the chain until you continue or stop it.
  - a **watcher** checks a web address, or runs a command in a project on a worker (its tests by default), and
    starts a fix task with what it found (`{{evidence}}`) when the check breaks: one task per outage, 3 a day at
    most, an hour apart at least.
- Pick the model and the effort: "Who runs it" opens a second chip with that vendor's models (Auto leaves it to
  switchboard), and Effort goes from low to max (Auto is the vendor's default). Picking a model pins the task to its
  vendor. The reply box has the same two chips for the next turn.
- The dashboard draws its own menus, calendar and questions, so they look the same in every browser, in light and dark.
  Type to find something in a menu (a long one has a search field), type any time such as `9:07p` where a time is
  asked for, and pick the day of a one-off schedule on a calendar. They are in `web/pick.js` and `web/pick.css`
  (`<pick-list>`, `<pick-time>`, `<pick-date>`, `<pick-num>`, `sure()`, `askFor()`, `tell()`); a test fails if a
  browser-default one comes back.
- When the agent needs a decision it asks: a card above the reply box (in the Mac and iPad sidebar's "Needs you" a one-line row that opens the card in a popover), with a few options to
  tap and "Something else" to type an answer. Several questions come one at a time: answering one shows the next, Back
  returns to the one before, and the last answer sends them all. The agent carries on with your answer; the question and the answer stay in the conversation.
- Usage (from Quota) shows the last 7, 30 or 90 days: tasks or agent time a day by agent, totals, each agent and
  project, and which agent does best at which kind of task. A comparison is written out only when there are enough
  tasks to say it.
- "Share a public link…" in a task's ⋯ menu ("Share…" on the dashboard) makes a read-only page of that one
  conversation and its changes. You see exactly what will be public first; keys, tokens, local addresses and folders
  on your Mac are hidden. Unshare takes it down. Until `mode` in `config/share.json` is changed from `dry`, the page is
  only written to a folder on the daemon's Mac and nothing goes on the web (docs/SPEC.md, Share links).
- Memory: agents start a task knowing what earlier tasks learned about the project and how you like things done.
  When a task finishes, its agent may leave up to three short notes. Read, edit, pin, turn off, delete or add notes
  from the project's name in a task's header, or from Memory (the sidebar on the dashboard, Settings in the apps).
- Mac app: double-click the top of the window to fill the screen, and again to go back. ⌘ or ⌃ with `+`, `−` and `0`
  changes the text size. ⌘, opens Settings.
- Dashboard keys: ⌘K or `/` search, `c` new task, `j`/`k` next and previous task. Esc closes what is open; in a
  message box it first leaves the box, so that the other keys work.
- **Race** (a switch on a new task that changes a project): two agents on different plans each try it in their own
  copy. A third reads both results and says in plain words what each one did and which is better; that one is then
  reviewed, merged and deployed as usual and the other is thrown away. Until the merge starts you can pick the other
  one ("Use this one"); with "Ask me first" nothing merges until you say so. If neither is good enough, nothing merges.
- **Split** (a switch on a new task): a planner breaks a big request into 2 to 5 parts that touch different files. They
  are built side by side on both Macs, then put together, tested and reviewed as one change. A part that fails can be
  retried on its own. A request that does not split cleanly runs as one task. Split is only ever suggested, never
  turned on for you.
- A race or a split is one task in the list; its attempts or parts fold out under it and each has its own conversation.
- Push to the iPhone: with notifications on in the app's Settings, the phone hears that a task finished, failed, opened a
  PR or was put on hold, and when an agent needs an OK, even with Switchboard closed. Allow or Deny right on the
  notification (Allow on a locked phone unlocks it first); tapping it opens the task. Settings shows whether push is on
  and has "Send a test". Needs the Apple push key below; until then the apps notify only while they are open.
- The dashboard installs as an app from its https address (Safari: Share → Add to Home Screen; Chrome or Edge: Install).
  There the bell (notifications while the dashboard is open in the background) and one-tap copy work everywhere, and
  opening it with no connection shows a notice instead of a browser error. Over plain http it works as before.

## Apple push (once)

The daemon sends notifications straight to Apple with a key from the developer account. Without the key push is off and
`GET /api/push/status` says so.

1. developer.apple.com → Account → Certificates, IDs & Profiles → Keys → **+**. Name it (say "switchboard push"), tick
   **Apple Push Notifications service (APNs)**, Continue, Register. (If asked to configure it: Sandbox & Production, any
   topic.)
2. Download the file (`AuthKey_XXXXXXXXXX.p8`; Apple lets you download it once) and note the 10-character **Key ID**.
3. On the Mac that runs the daemon (the mini), put the file in `~/.switchboard/` as it is, or as `apns.p8` with
   `{"keyId": "XXXXXXXXXX"}` in `~/.switchboard/apns.json`, and `chmod 600` it. `teamId` and `bundleId` in apns.json
   default to this app's (`964VY7RPK4`, `com.mhan.switchboard`); `SB_APNS_KEY` (a path), `SB_APNS_KEY_ID`,
   `SB_APNS_TEAM_ID` and `SB_APNS_BUNDLE_ID` in `daemon.env` work too. No restart: the daemon notices within 20 seconds.
4. Open the iPhone app once (notifications on), then Settings → "Send a test".

The Mac app has the same code but is built without the push entitlement, so it keeps its own notifications; `app/project.yml`
says how to turn it on.

Outside the app's window (iPhone, iPad and Mac; these are the apps' own, the dashboard has no counterpart):

- Share sheet: share a screenshot, a photo, a file, a link or selected text from any app to Switchboard. A small sheet
  holds the text (add what should be done), shows the files, and Send starts a task with the project on Auto. It works
  with the app closed. Up to 10 files, 25 MB each; pictures are made smaller first, as in the app.
- Widgets (small and medium, and the iPhone's lock screen): what is running and who has it, how many tasks need you,
  and the three quota bars. Tap a task to open it. They refresh about every 15 minutes, and at once when the app sees
  a change.
- Live Activity (iPhone): a task you started from the phone, or have open, shows on the lock screen and in the Dynamic
  Island while it runs: title, what it is doing, time so far. The outcome stays for a few minutes after it finishes.
- Menu bar (Mac): an item that shows a small dot while something runs and a larger mark when a task needs you. Its
  panel lists the running tasks, the approvals (short ones can be allowed or denied right there), the quota, New task
  and Open Switchboard. The app keeps checking with its window closed. Settings → "Show in menu bar" turns it off.

## The door (the iPhone without Tailscale)

`src/features/gate.ts` is a second, loopback-only port that `tailscale funnel` puts on the internet. It answers nothing but
requests signed by a paired iPhone; the daemon's own port stays on the tailnet. On the mini, once:

```bash
printf 'SB_GATE_PORT=7789\nSB_GATE_URL=https://<the mini>.<tailnet>.ts.net:8443\n' >> ~/.switchboard/daemon.env
tailscale funnel --bg --https=8443 http://127.0.0.1:7789     # only this port; `tailscale funnel --https=8443 off` shuts it
```

- The phone makes two keys in its Secure Enclave and hands over the public halves the first time the app opens with
  Tailscale on. From then on the app, its widgets, the share sheet and Deny on a notification go through the door, and over
  the tailnet only when the door can't be reached.
- Every request is signed over its method, address, time, a one-time number and its body: good once, for two minutes. The
  shared token does nothing at the door, a stranger gets an empty 404 for anything, and only the calls the app makes exist.
- Two things also need the second key, which the phone uses only after Face ID or the passcode: saving a watcher's command,
  and signing a Mac in to another account. Nothing else asks: whoever holds the unlocked phone can start and message agents
  in any mode and allow what they ask for.
- A lost phone: Mac app → Settings → "Phones that work without Tailscale" → Remove. It is refused from then on, forgets its
  address and token at its next request, and gets no more notifications. Remove it from Tailscale's machine list too, since
  the token it held still works from inside the tailnet.

## Apps (Mac and iPhone)

Native SwiftUI apps live in `app/` (one codebase, targets `Switchboard_macOS` and `Switchboard_iOS`). They talk to the
daemon's API with the same token as the dashboard: Tasks and approvals, New task, Automations, Quota and routing, Settings.

- Build: `cd app && xcodegen` (the `.xcodeproj` is generated, not committed), then
  `xcodebuild -scheme Switchboard_macOS -configuration Release -jobs 4 build` or the `Switchboard_iOS` scheme for a device.
- The Mac app reads the server address and token from `~/.switchboard/client.json`. The iPhone is paired from the Mac
  app: Settings → "Show a pairing code", scanned with the phone's camera (`switchboard://pair?...`). The phone must be
  on the tailnet that once; after that it can come in through the door (above).
- `app/make-icon.swift` redraws the app icon.
- The share sheet and the widgets are extensions inside the app (`app/Extensions`, targets `SwitchboardShare` and
  `SwitchboardWidgets`); they build with the app's schemes. They run in their own processes, so the app copies the
  server address and token into its app group whenever they change (`app/Shared/Shared.swift`): open the app once
  after installing or pairing. On iPhone the group is `group.com.mhan.switchboard` (Xcode registers it, the two
  extension ids and push for Live Activities on the first build); on a Mac it is named after the team, which needs no
  provisioning profile, so the Mac app stays unsandboxed and still reads `~/.switchboard/client.json`.
- Links the app opens: `switchboard://task/<id>`, `switchboard://new`, `switchboard://quota`, `switchboard://open`.
