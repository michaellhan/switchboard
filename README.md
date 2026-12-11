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
