// Which project a prompt is for, when the user leaves the repo on Auto. Three signals, all local:
//  - the prompt names a repo ("…on the website", "kalshi bot") — decisive;
//  - meaning: the prompt's embedding against each repo's profile (name, README, CLAUDE.md, package description,
//    recent commit subjects), with the brain's nomic-embed-text model on this Mac's Ollama;
//  - history: which projects the user's past conversations closest to the prompt happened in (the brain).
// Nothing matches well enough → a new project, named from the prompt, in the topic folder it fits.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ollamaEmbed, type Embedder } from './brain/embed.ts';

export const PROJECTS = process.env.SB_PROJECTS ?? join(homedir(), 'projects');
export type Guess = {
  mode: 'repo' | 'new' | 'none';
  repo: string;                 // for mode 'new': the folder to create, e.g. sites/recipe-scaler; '' for 'none'
  sure: boolean;                // named in the prompt, or a clear winner
  why: string;
  alternatives: { repo: string; score: number }[];
};

const STOP = new Set(('a an the and or but for to of in on at by with from into about as is are be it this that these those my me i ' +
  'you your we our make build create add write set up setup new simple small quick little please can could would should want need ' +
  'app apps tool tools project site website page script thing something some which who will just also get help using use called ' +
  'named let lets so do does doing done one two all any every more most very really like').split(' '));

/** Profile text of a repo checked out on this Mac; just its name when it isn't here. */
export function profile(repo: string, root = PROJECTS): string {
  const dir = join(root, repo);
  const head = (f: string, n: number) => { try { return readFileSync(join(dir, f), 'utf8').slice(0, n); } catch { return ''; } };
  let pkg = '';
  try { const j = JSON.parse(head('package.json', 20000)); pkg = [j.name, j.description, ...(j.keywords ?? [])].filter(Boolean).join(' '); } catch {}
  let commits = '';
  if (existsSync(join(dir, '.git'))) {
    try { commits = execFileSync('git', ['-C', dir, 'log', '-20', '--format=%s'], { encoding: 'utf8', timeout: 5000 }); } catch {}
  }
  const words = repo.replace(/[\/_-]/g, ' ');
  return [`Project ${words}.`, pkg, head('README.md', 1500), head('CLAUDE.md', 1200), commits].filter(Boolean).join('\n').slice(0, 6000);
}

/** The repo's last path segment as it might appear in a prompt: "edit-engine" → /\bedit[- ]?engine\b/. */
function mentionRe(repo: string): RegExp | null {
  const base = repo.split('/').pop()!.toLowerCase();
  if (base.length < 4 || STOP.has(base)) return null;
  return new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-_]/g, '[-_ ]?')}s?\\b`, 'i');
}

/** A brain project label ("~/Desktop/projects/byegram", "ai/byegram", "website") → a known repo. */
export function repoForProject(project: string, repos: string[]): string | null {
  const p = project.toLowerCase().replace(/\/+$/, '');
  const exact = repos.find((r) => p === r.toLowerCase() || p.endsWith('/' + r.toLowerCase()));
  if (exact) return exact;
  const last = p.split('/').pop()!;
  const hits = repos.filter((r) => r.split('/').pop()!.toLowerCase() === last);
  return hits.length === 1 ? hits[0] : null;
}

const TOPIC_WORDS: [string, RegExp][] = [
  ['poker', /\b(poker|holdem|hold'em|gto|solver|preflop|blackjack|cards?|bankroll|casino)\b/i],
  ['markets', /\b(trad(e|ing)|kalshi|polymarket|stocks?|options|market|portfolio|backtest|earnings|crypto|odds)\b/i],
  ['ios', /\b(ios|iphone|ipad|swiftui|xcode|app store|testflight)\b/i],
  ['harvard', /\b(harvard|courses?|dining( hall)?|q ?guide|students?|clubs?|confessions?)\b/i],
  ['bots', /\b(bot|discord|telegram|twitter|instagram|scrap(e|er|ing)|notif(y|ication)s?|reservations?|cron|alerts?)\b/i],
  ['ai', /\b(ai|llm|gpt|claude|codex|gemini|model|agent|prompt|embedding|transcri(be|ption)|whisper)\b/i],
];

/** Where a new project goes and what it's called, from the prompt. */
export function newProject(prompt: string, repos: string[], hint?: string): { repo: string; topic: string } {
  const topic = TOPIC_WORDS.find(([, re]) => re.test(prompt))?.[0] ?? (hint && hint.includes('/') ? hint.split('/')[0] : 'sites');
  const taken = new Set(repos.map((r) => r.split('/').pop()!.toLowerCase()));
  const quoted = prompt.match(/\b(?:called|named)\s+["'“]?([\w][\w .-]{1,28})/i)?.[1];
  const words = (quoted ?? prompt).toLowerCase().replace(/[^a-z0-9 -]/g, ' ').split(/\s+/)
    .filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w) && w.length > 1);
  let name = (quoted ? words : words.slice(0, 3)).join('-').slice(0, 30).replace(/-+$/, '') || 'new-project';
  for (let i = 2; taken.has(name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
  return { repo: `${topic}/${name}`, topic };
}

const QUESTION = /^(what|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|can|could|should|would|will|explain|summari[sz]e|compare|tell me|give me|recommend|research|find out)\b|\?\s*$/i;
const BUILD = /\b(build|make|create|write|add|fix|implement|refactor|deploy|code|script|app|site|website|repo|bug|feature|test)\b/i;

type Related = (q: string) => Promise<{ project: string; score: number }[]>;
/** Asks a chat model; returns its reply text. */
export type Ask = (system: string, user: string) => Promise<string>;

/** One short line about a repo for the picker model: its description, the README's opening, or recent work. */
export function summary(repo: string, root = PROJECTS): string {
  const p = profile(repo, root).split('\n').slice(1).join(' ')
    .replace(/!\[[^\]]*\]\([^)]*\)|<[^>]+>|[#*`>|_]+/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
  return p.slice(0, 260) || '(no description)';
}

const PICK_SYSTEM = `You route coding tasks to the right project folder. Reply with JSON only:
{"kind": "repo" | "new" | "none", "repo": "<one of the listed paths, or empty>", "new_topic": "<topic folder if no listed project fits>", "new_name": "<short kebab-case folder name for a new project>", "confidence": <0..1>, "why": "<under 15 words>"}
Pick a listed project only when the task is clearly about it (fixing, extending or using it). A new, unrelated thing to build and keep (an app, site, tool or script) is kind "new" with a new_topic and new_name. A question, research, advice, writing, a one-off lookup or calculation, or anything with no code to keep is kind "none". Topic folders: ${'${TOPICS}'}.`;


export class Guesser {
  private vecs = new Map<string, { at: number; v: Float32Array }>();
  private embed: Embedder;
  private related: Related | null;
  private root: string;
  private ask: Ask | null;
  private cache = new Map<string, Promise<Guess>>();
  constructor(embed: Embedder = ollamaEmbed, related: Related | null = null, root = PROJECTS, ask: Ask | null = null) {
    this.embed = embed; this.related = related; this.root = root; this.ask = ask;
  }

  /** Same answer for the same prompt and repo list, so the composer's preview and the Run agree. */
  async guess(prompt: string, repos: string[]): Promise<Guess> {
    const key = prompt.trim() + '\n' + repos.join(',');
    let g = this.cache.get(key);
    if (!g) {
      g = this.decide(prompt, repos);
      this.cache.set(key, g);
      g.catch(() => this.cache.delete(key));
      if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
    }
    return g;
  }

  /** The picker model's choice, with the projects of the closest past chats as hints. Null when it can't answer. */
  private async byModel(text: string, repos: string[], history: string[]): Promise<Guess | null> {
    if (!this.ask) return null;
    const topics = [...new Set(repos.map((r) => r.split('/')[0]).filter((t) => t !== 'archive'))];
    const list = repos.filter((r) => !r.startsWith('archive/')).map((r) => `- ${r}: ${summary(r, this.root)}`).join('\n');
    const user = `Projects:\n${list}\n\n${history.length ? `The user's past conversations closest to this task were in: ${history.join(', ')}.\n\n` : ''}Task: ${text.slice(0, 2000)}`;
    let j: any;
    try {
      const out = await this.ask(PICK_SYSTEM.replace('${TOPICS}', topics.join(', ')), user);
      j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    } catch { return null; }
    const conf = Math.max(0, Math.min(1, Number(j.confidence) || 0));
    const why = String(j.why ?? '').slice(0, 140);
    if (j.kind === 'none') return { mode: 'none', repo: '', sure: conf >= 0.7, why: why || 'nothing to keep in a project', alternatives: [] };
    if (typeof j.repo === 'string' && repos.includes(j.repo)) {
      return { mode: 'repo', repo: j.repo, sure: conf >= 0.7, why: why || 'picked by the model', alternatives: [] };
    }
    const topic = topics.includes(j.new_topic) ? j.new_topic : newProject(text, repos).topic;
    const raw = String(j.new_name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
    const taken = new Set(repos.map((r) => r.split('/').pop()));
    let name = raw || newProject(text, repos).repo.split('/')[1];
    for (let i = 2; taken.has(name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
    return { mode: 'new', repo: `${topic}/${name}`, sure: conf >= 0.7, why: why || 'no listed project fits', alternatives: [] };
  }

  /** Repo profiles, re-embedded when the repo changed (or once a day for repos not on this Mac). */
  private async profiles(repos: string[]): Promise<Map<string, Float32Array>> {
    const stale: string[] = [];
    for (const r of repos) {
      let at = 0;
      try { at = statSync(join(this.root, r, '.git', 'index')).mtimeMs; } catch { at = Math.floor(Date.now() / 86400000); }
      const have = this.vecs.get(r);
      if (!have || have.at !== at) { stale.push(r); this.vecs.set(r, { at, v: have?.v ?? new Float32Array() }); }
    }
    for (let i = 0; i < stale.length; i += 16) {
      const batch = stale.slice(i, i + 16);
      const out = await this.embed(batch.map((r) => `search_document: ${profile(r, this.root)}`));
      batch.forEach((r, j) => { this.vecs.get(r)!.v = unit(out[j]); });
    }
    return new Map(repos.map((r) => [r, this.vecs.get(r)!.v]));
  }

  private async decide(prompt: string, repos: string[]): Promise<Guess> {
    const text = prompt.trim();
    // 1. Named in the prompt: the longest name wins ("qviewer-app" over "qviewer").
    const named = repos.filter((r) => mentionRe(r)?.test(text)).sort((a, b) => b.length - a.length);
    if (named.length) {
      return { mode: 'repo', repo: named[0], sure: true, why: `the prompt names ${named[0].split('/').pop()}`, alternatives: named.slice(1).map((repo) => ({ repo, score: 1 })) };
    }
    // 2. The picker model, told which projects the closest past chats were in.
    let past: { project: string; score: number }[] = [];
    if (this.related) try { past = await this.related(text); } catch {}
    const history = [...new Set(past.filter((h) => h.score >= 0.6).map((h) => repoForProject(h.project, repos)).filter((r): r is string => !!r))].slice(0, 5);
    const picked = await this.byModel(text, repos, history);
    if (picked) return picked;
    // 3. Fallback when the model can't be reached: a plain question needs no project; otherwise meaning and
    // history on this Mac. Never sure.
    if (QUESTION.test(text) && !BUILD.test(text)) return { mode: 'none', repo: '', sure: false, why: 'reads as a question', alternatives: [] };
    const scores = new Map<string, number>(repos.map((r) => [r, 0]));
    let meaningTop = 0;
    try {
      const [q] = await this.embed([`search_query: ${text}`]);
      const qv = unit(q);
      for (const [r, v] of await this.profiles(repos)) {
        const s = dot(qv, v);
        scores.set(r, s);
        meaningTop = Math.max(meaningTop, s);
      }
    } catch { /* Ollama down: history alone */ }
    const votes = new Map<string, number>();
    if (past.length) {
      try {
        let total = 0;
        for (const h of past) {
          const r = repoForProject(h.project, repos);
          if (!r || h.score < 0.55) continue;
          votes.set(r, (votes.get(r) ?? 0) + h.score);
          total += h.score;
        }
        for (const [r, v] of votes) scores.set(r, (scores.get(r) ?? 0) + 0.12 * (v / total));
      } catch {}
    }
    const ranked = [...scores].sort((a, b) => b[1] - a[1]);
    const [top, second] = ranked;
    const alternatives = ranked.slice(1, 4).map(([repo, score]) => ({ repo, score: round(score) }));
    // Calibrated on real prompts against these profiles: a prompt about one of the repos scores about 0.6 or
    // more, an unrelated idea about 0.5. History alone can carry a weak match.
    const strongHistory = top && (votes.get(top[0]) ?? 0) > 1.5;
    if (!top || (top[1] < 0.58 && !strongHistory)) {
      const n = newProject(text, repos, top && top[1] > 0 ? top[0] : undefined);
      return { mode: 'new', repo: n.repo, sure: false, why: `nothing close among ${repos.length} repos (best ${top ? `${top[0]} ${round(top[1])}` : 'none'}); a new ${n.topic} project`, alternatives: ranked.slice(0, 3).map(([repo, score]) => ({ repo, score: round(score) })) };
    }
    return {
      mode: 'repo', repo: top[0], sure: false,
      why: `closest in meaning${votes.has(top[0]) ? ' and in past chats' : ''} (${round(top[1])}${second ? ` vs ${second[0].split('/').pop()} ${round(second[1])}` : ''})`,
      alternatives,
    };
  }
}

const unit = (v: number[]) => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, (x) => x / n); };
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i]; return s; };
const round = (x: number) => Math.round(x * 1000) / 1000;
