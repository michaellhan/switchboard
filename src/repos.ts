// Per-repo rules from config/repos.json: first matching rule overrides the defaults.
export interface RepoRule { require_review?: boolean; base: string | null; test: string | null; deploy?: string | null; deny?: boolean }

function globMatch(pattern: string, path: string): boolean {
  const re = new RegExp('^' + pattern.split('/').map((seg) => seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/') + '$');
  return re.test(path);
}

export function repoRule(cfg: any, repo: string): RepoRule {
  const out: any = { base: null, test: null, ...(cfg.defaults ?? {}) };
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

/** A project's origin URL a worker reports, if another device could clone from it: https, ssh or git@host:path,
 *  without a password in it, and nothing git would read as an option or a helper command. */
export function cleanRemote(u: unknown): string | null {
  if (typeof u !== 'string' || u.length > 300) return null;
  const s = u.trim().replace(/^(https:\/\/)[^@/]*@/, '$1');
  const path = '[\\w.~%+-]+(?:/[\\w.~%+-]+)*/?', name = '\\w[\\w.-]*';
  if (new RegExp(`^https://${name}(?::\\d+)?/${path}$`).test(s)) return s;
  if (new RegExp(`^ssh://(?:${name}@)?${name}(?::\\d+)?/${path}$`).test(s)) return s;
  if (new RegExp(`^${name}@${name}:(?![-/])${path}$`).test(s)) return s;
  return null;
}

/** Canonical form of a git remote URL for spotting duplicate clones of the same repo across devices. */
export function remoteKey(u: unknown): string | null {
  const s = cleanRemote(u);
  if (!s) return null;
  return s
    .replace(/^https:\/\//i, '')
    .replace(/^ssh:\/\/(?:[^@]+@)?/i, '')
    .replace(/^[^@]+@([^:]+):/, '$1/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
}

/** Collapse duplicate checkouts that point to the same git remote (e.g. legacy top-level "thayerpoker" on one
 *  machine and "poker/thayerpoker" on another), preferring non-archive topic-prefixed paths. */
export function dedupeRepos(repos: string[], remotes: Record<string, string>): string[] {
  const rank = (r: string) => (r.startsWith('archive/') ? 20 : 0) + (r.includes('/') ? 0 : 10);
  const byKey = new Map<string, string[]>();
  for (const r of repos) {
    const k = remoteKey(remotes[r]);
    if (!k) continue;
    const list = byKey.get(k) ?? [];
    list.push(r);
    byKey.set(k, list);
  }
  const drop = new Set<string>();
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    for (const r of sorted.slice(1)) drop.add(r);
  }
  return repos.filter((r) => !drop.has(r));
}
