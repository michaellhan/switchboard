#!/bin/bash
# launchd entry point for the switchboard daemon (bash, since launchd on this setup can't run zsh scripts from ~/Desktop).
# KeepAlive restarts it; the daemon exits by itself when repo-sync moves HEAD, which is the deploy.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.." || exit 1
[ -f "$HOME/.switchboard/daemon.env" ] && set -a && . "$HOME/.switchboard/daemon.env" && set +a
exec node --disable-warning=ExperimentalWarning src/server.ts
