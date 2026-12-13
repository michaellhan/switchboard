# switchboard

Quota-aware router and task runner for Claude Code, Codex and Antigravity on one person's subscriptions:
submit a task from the phone, it runs in a git worktree on whichever vendor has quota, gets tested and
reviewed by a second vendor, then merges into main and deploys (a PR only as a last resort). Design: [docs/SPEC.md](docs/SPEC.md).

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

## Each Mac (Claude quota feed)

```bash
~/projects/ai/switchboard/bin/install-client --url http://100.101.212.102:7788 --host macbook
```

Undo with `--uninstall`. Dashboard: http://100.101.212.102:7788 (any device on the tailnet; add to Home Screen on the phone).

## Each Mac (worker)

```bash
sed "s#__HOME__#$HOME#g" ~/projects/ai/switchboard/launchd/local.switchboard-worker.plist > ~/Library/LaunchAgents/local.switchboard-worker.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.switchboard-worker.plist
```

It reads the daemon url, host name and token from `~/.switchboard/client.json`; optional overrides go in
`~/.switchboard/worker.env` (`SB_VENDORS=codex,agy` to keep a vendor off this Mac, `ANTHROPIC_API_KEY` to
allow API overflow here). Log: `~/Library/Logs/switchboard-worker.log`. It only picks up new code when idle.

## Each Mac (brain: shared memory)

```bash
~/projects/ai/switchboard/bin/install-brain      # MCP for Claude Code, Codex, Antigravity + 30-min index job
node --disable-warning=ExperimentalWarning ~/projects/ai/switchboard/src/brain/cli.ts search wrangler deploy
```

Drop a ChatGPT export zip (or the folder Safari unzips it into) into `~/Downloads`; the next index run picks it up. Undo with `install-brain --uninstall`.

Both Macs hold the same memory: after each index run the hub (`config/brain.json`, the MacBook) swaps new docs with the mini over ssh, so agents on either Mac can search chats from both. Results from the other Mac show as `claude@mini`. `bin/brain stats` shows the counts per Mac.

Search also finds conversations by meaning, not just exact words: each index run embeds new chats with a local Ollama model (`nomic-embed-text`, installed with `brew install ollama && brew services start ollama && ollama pull nomic-embed-text`), and `search_history` lists the closest conversations after the keyword hits. Without Ollama, search is keywords only.

Model names in `config/routing.json` are checked against what each worker's Codex and Antigravity CLIs offer: a name they don't offer shows a warning on the dashboard, and a run uses the nearest real id instead of failing.

switchboard learns how much of each quota window a task of each class uses on each vendor (from readings before and after tasks that ran alone on that vendor; the median of the last 15, once there are 3). The router then skips a vendor a task would likely run out of midway, unless you pinned that vendor. The dashboard lists the learned figures under Current routing.

## Extra models (OpenUncensored, local Ollama)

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
- **Local (Ollama, free).** Run `bin/local-models.sh` on the Mac that should run them (the mini). It pulls the
  `install` models and saves each under a `sb-` name with a context window Codex fits in. One local task runs
  at a time. `planned` lists larger models for a Mac with more memory: `bin/local-models.sh sb-qwen3.5:27b`
  prepares one by name, `bin/local-models.sh --list` shows them all.

## Using it

The dashboard and the apps share one set of features:

- Attach files to a new task or a message: the paperclip, paste, or drag and drop. Images go to the model; other files
  are saved on the worker Mac and named to the agent. 25 MB a file, 10 a message.
- `/` in a message box lists saved prompts; `@` lists the project's files.
- Changes shows the task's diff, file by file, and stays after the task is merged.
- The agent's to-do list sits above the reply box while it works. A finished task shows its time and tokens.
- Search the task list, pin, rename, archive, delete, run again, or edit and run as a new task (the ⋯ menu).
- Copy any answer, or copy or download the whole conversation as Markdown.
- An unsent message is kept as a draft.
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
- Dashboard keys: ⌘K or `/` search, `c` new task, `j`/`k` next and previous task, Esc closes.

## Apps (Mac and iPhone)

Native SwiftUI apps live in `app/` (one codebase, targets `Switchboard_macOS` and `Switchboard_iOS`). They talk to the
daemon's API with the same token as the dashboard: Tasks and approvals, New task, Quota and routing, Settings.

- Build: `cd app && xcodegen` (the `.xcodeproj` is generated, not committed), then
  `xcodebuild -scheme Switchboard_macOS -configuration Release -jobs 4 build` or the `Switchboard_iOS` scheme for a device.
- The Mac app reads the server address and token from `~/.switchboard/client.json`. The iPhone is paired from the Mac
  app: Settings → "Show a pairing code", scanned with the phone's camera (`switchboard://pair?...`). The phone must be
  on the tailnet.
- `app/make-icon.swift` redraws the app icon.
