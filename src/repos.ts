// Per-repo rules from config/repos.json: first matching rule overrides the defaults.
export interface RepoRule { auto_merge: boolean; require_review?: boolean; base: string | null; test: string | null; deploy?: string | null; deny?: boolean }

function globMatch(pattern: string, path: string): boolean {
  const re = new RegExp('^' + pattern.split('/').map((seg) => seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/') + '$');
  return re.test(path);
}

export function repoRule(cfg: any, repo: string): RepoRule {
  const out: any = { auto_merge: true, base: null, test: null, ...(cfg.defaults ?? {}) };
  // More specific (longer, no wildcard) rules are checked first so an exact repo beats its folder's rule.
  const rules = [...(cfg.rules ?? [])].sort((a, b) => Number(a.match.includes('*')) - Number(b.match.includes('*')) || b.match.length - a.match.length);
  const hit = rules.find((r: any) => globMatch(r.match, repo));
  if (hit) for (const [k, v] of Object.entries(hit)) if (!k.startsWith('_') && k !== 'match') out[k] = v;
  return out;
}

/** Files matching what was typed after an @: file-name matches first, then path matches, then loose ones. */
export function matchFiles(files: string[], q: string, max = 40): string[] {
  const needle = q.toLowerCase();
  if (!needle) return files.slice(0, max);
  const scored: [number, string][] = [];
  for (const f of files) {
    const low = f.toLowerCase(), base = low.slice(low.lastIndexOf('/') + 1);
    let score = -1;
    if (base.startsWith(needle)) score = 0;
    else if (base.includes(needle)) score = 1;
    else if (low.includes(needle)) score = 2;
    else { let i = 0; for (const c of low) if (c === needle[i]) i++; if (i === needle.length) score = 3; }
    if (score >= 0) scored.push([score * 1000 + f.length, f]);
  }
  return scored.sort((a, b) => a[0] - b[0]).slice(0, max).map((x) => x[1]);
}
