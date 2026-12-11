#!/bin/bash
# launchd entry (every 30 min): update the brain index. Runs under heavy so it never competes with the UI or tests.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -1)/bin:/usr/bin:/bin"
cd "$(dirname "$0")/.." || exit 1
if command -v heavy >/dev/null; then exec heavy -e node --disable-warning=ExperimentalWarning src/brain/cli.ts index --sync; fi
exec nice -n 10 node --disable-warning=ExperimentalWarning src/brain/cli.ts index --sync
