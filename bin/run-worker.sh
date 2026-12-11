#!/bin/bash
# launchd entry point for a switchboard worker (one per Mac). It talks to the daemon at client.json's url,
# claims tasks when this Mac has room, and exits to pick up new code only when idle (KeepAlive restarts it).
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -1)/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.." || exit 1
[ -f "$HOME/.switchboard/worker.env" ] && set -a && . "$HOME/.switchboard/worker.env" && set +a
exec node --disable-warning=ExperimentalWarning src/worker.ts
