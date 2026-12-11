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
