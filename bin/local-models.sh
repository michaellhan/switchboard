#!/bin/bash
# Downloads and prepares the local (Ollama) models from config/routing.json on this Mac.
#   bin/local-models.sh            the "install" list (fits a 16 GB Mac)
#   bin/local-models.sh ID...      specific ids, including "planned" ones for a Mac with more memory
#   bin/local-models.sh --list     show what is configured and what is already here
# Each model is pulled from Ollama, then saved under switchboard's own name with a context window large enough
# for Codex (Ollama's default of 4k tokens is too small for its instructions and tools).
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
have="$(ollama list | awk 'NR>1 {print $1}')"

rows() { # id <tab> from <tab> num_ctx <tab> size_gb <tab> needs_gb <tab> list
  node -e '
    const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).extra.local;
    for (const [k, list] of [["install", l.install ?? []], ["planned", l.planned ?? []]])
      for (const m of list) console.log([m.id, m.from, m.num_ctx, m.size_gb, m.needs_gb ?? "-", k].join("\t"));
  ' "$ROOT/config/routing.json"
}

if [ "${1:-}" = "--list" ]; then
  rows | while IFS=$'\t' read -r id from ctx size needs list; do
    state="not downloaded"; grep -qxF "$id" <<<"$have" && state="ready"
    echo "$id  ($list, ${size} GB$([ "$needs" = - ] || echo ", needs ${needs} GB of memory"))  from $from: $state"
  done
  exit 0
fi

want=("$@")
rows | while IFS=$'\t' read -r id from ctx size needs list; do
  if [ ${#want[@]} -eq 0 ]; then [ "$list" = install ] || continue
  else printf '%s\n' "${want[@]}" | grep -qxF "$id" || continue; fi
  if grep -qxF "$id" <<<"$have"; then echo "$id: already here"; continue; fi
  echo "$id: pulling $from (${size} GB)"
  ollama pull "$from" </dev/null
  mf="$(mktemp)"
  printf 'FROM %s\nPARAMETER num_ctx %s\n' "$from" "$ctx" > "$mf"
  ollama create "$id" -f "$mf" </dev/null
  echo "$id: ready"
done
