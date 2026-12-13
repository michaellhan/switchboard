// Which project a prompt is for, when the user leaves the repo on Auto. Three signals, all local:
//  - the prompt names a repo ("…on the website", "kalshi bot") — decisive;
//  - meaning: the prompt's embedding against each repo's profile (name, README, CLAUDE.md, package description,
//    recent commit subjects), with the brain's nomic-embed-text model on this Mac's Ollama;
//  - history: which projects the user's past conversations closest to the prompt happened in (the brain).
// Nothing matches well enough → a new project, named from the prompt, in the topic folder it fits.
// A request that spans several projects of one topic folder ("my kalshi/polymarket trading") goes to the whole
// folder: the agent reads every project there and changes none. When the answer isn't clear, the guess is
// marked not sure and carries the choices to put to the user (the daemon asks before the task runs).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ollamaEmbed, type Embedder } from './brain/embed.ts';

export const PROJECTS = process.env.SB_PROJECTS ?? join(homedir(), 'projects');
export type Guess = {
  mode: 'repo' | 'new' | 'none' | 'folder';
  repo: string;                 // 'new': the folder to create, e.g. sites/recipe-scaler; 'folder': the topic folder, e.g. markets; '' for 'none'
  sure: boolean;                // named in the prompt, or a clear winner
  why: string;
  alternatives: { repo: string; score: number }[];
  /** What to offer when not sure, as the submit form's repo values (markets/kalshi, folder:markets, none,
   *  new:sites/x), the guess itself first. */
  choices: string[];
};
/** A past request and where the user said it belongs: shown to the picker model so it files alike. */
export type Pick = { prompt: string; target: string };

/** A guess as the submit form's repo value. */
export const target = (g: { mode: Guess['mode']; repo: string }) =>
  g.mode === 'none' ? 'none' : g.mode === 'folder' ? `folder:${g.repo}` : g.mode === 'new' ? `new:${g.repo}` : g.repo;

/** The topic folders the repos sit in (archive left out). */
export const topicsOf = (repos: string[]) => [...new Set(repos.filter((r) => r.includes('/')).map((r) => r.split('/')[0]))].filter((t) => t !== 'archive');

/** A submit form's repo value as a task's repo and mode. Null when it doesn't name anything known. */
export function resolveTarget(v: string, known: string[]): { repo: string; repoMode: 'pick' | 'new' | 'none' | 'folder' } | null {
  if (v === 'none') return { repo: '', repoMode: 'none' };
  if (v.startsWith('folder:')) { const f = v.slice(7).toLowerCase(); return topicsOf(known).includes(f) ? { repo: f, repoMode: 'folder' } : null; }
  if (v.startsWith('new:')) { const r = v.slice(4).toLowerCase(); return { repo: r, repoMode: known.includes(r) ? 'pick' : 'new' }; }
  return v ? { repo: v, repoMode: 'pick' } : null;
}

/** A choice in words, for the question put to the user. */
export function choiceLabel(t: string, repos: string[]): { label: string; description: string } {
  if (t === 'none') return { label: 'No project', description: 'It answers in a scratch folder and reads none of your code.' };
  if (t.startsWith('folder:')) {
    const f = t.slice(7), inside = repos.filter((r) => r.startsWith(f + '/')).map((r) => r.split('/').pop());
    return { label: `All of ${f}`, description: `Reads ${inside.join(', ') || 'every project there'}; changes nothing.` };
  }
  if (t.startsWith('new:')) return { label: `New project ${t.slice(4)}`, description: 'A new private repo in ~/projects and on GitHub.' };
  return { label: t, description: 'Works in this project and merges its changes.' };
}

/** What the user typed for "which project": a repo, its last name, a topic folder, or no project. Null if none fits. */
export function parseChoice(text: string, repos: string[]): string | null {
  const x = text.trim().toLowerCase().replace(/^~?\/?(projects\/)?/, '').replace(/\/+$/, '');
  if (!x) return null;
  if (/^(none|no( repo| project)?|nothing|scratch)$/.test(x)) return 'none';
  const exact = repos.find((r) => r.toLowerCase() === x);
  if (exact) return exact;
  const m = x.match(/^(?:all(?: of)?|whole|every(?:thing in)?)\s+(\S+)$/);
  const top = topicsOf(repos).find((t) => t === (m ? m[1] : x));
  if (top) return `folder:${top}`;
  const last = repos.filter((r) => r.split('/').pop()!.toLowerCase() === x);
  return last.length === 1 ? last[0] : null;
}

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

/** Reading, reviewing or advising rather than changing anything. */
const READING = /\b(look (over|at|through|into)|go (over|through)|review|audit|analy[sz]e|assess|evaluate|critique|what do you think|thoughts? on|opinions?|compare|summari[sz]e|overview|explain|any (alpha|edge|ideas)|alpha|how (good|well|is|are))\b/i;
/** Asking for a change. */
const CHANGE = /\b(build|make|create|add|fix|implement|refactor|deploy|rename|delete|remove|update|upgrade|migrate|change|port|rewrite|set up|install|ship)\b/i;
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
Pick a listed project only when the task is clearly about it (fixing, extending or using it). A question, review or advice about several listed projects in the same topic folder (say "look over my trading" when there are markets/kalshi and markets/polymarket) is kind "folder" with new_topic set to that folder: the agent reads them all and changes nothing. A new, unrelated thing to build and keep (an app, site, tool or script) is kind "new" with a new_topic and new_name. A question, research, advice, writing, a one-off lookup or calculation that needs none of the user's code is kind "none". When two answers are plausible, say so with a confidence under 0.7. Topic folders: ${'${TOPICS}'}.`;


export class Guesser {
  private vecs = new Map<string, { at: number; v: Float32Array }>();
  private embed: Embedder;
  private related: Related | null;
  private root: string;
  private ask: Ask | null;
  private cache = new Map<string, Promise<Guess>>();
  /** Where the user put earlier requests (their answers and picks), newest first. */
  examples: () => Pick[] = () => [];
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
    const topics = topicsOf(repos);
    const list = repos.filter((r) => !r.startsWith('archive/')).map((r) => `- ${r}: ${summary(r, this.root)}`).join('\n');
    let ex: Pick[] = [];
    try { ex = this.examples().slice(0, 20); } catch {}
    const filed = ex.length ? `Where the user filed earlier requests (file alike):\n${ex.map((e) => `- ${JSON.stringify(e.prompt.slice(0, 160))} → ${e.target}`).join('\n')}\n\n` : '';
    const user = `Projects:\n${list}\n\n${filed}${history.length ? `The user's past conversations closest to this task were in: ${history.join(', ')}.\n\n` : ''}Task: ${text.slice(0, 2000)}`;
    let j: any;
    try {
      const out = await this.ask(PICK_SYSTEM.replace('${TOPICS}', topics.join(', ')), user);
      j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    } catch { return null; }
    const conf = Math.max(0, Math.min(1, Number(j.confidence) || 0));
    const why = String(j.why ?? '').slice(0, 140);
    const sure = conf >= 0.75;
    // The rest of what to offer: the projects of the closest past chats, then no project.
    const more = (first: string) => dedupe([first, ...history, 'none']).slice(0, 5);
    if (j.kind === 'none') return { mode: 'none', repo: '', sure, why: why || 'nothing to keep in a project', alternatives: [], choices: dedupe(['none', ...history]).slice(0, 5) };
    if (j.kind === 'folder' && topics.includes(j.new_topic)) {
      const inside = repos.filter((r) => r.startsWith(j.new_topic + '/'));
      return { mode: 'folder', repo: j.new_topic, sure, why: why || `spans the ${j.new_topic} projects`, alternatives: [], choices: dedupe([`folder:${j.new_topic}`, ...inside, 'none']).slice(0, 6) };
    }
    if (typeof j.repo === 'string' && repos.includes(j.repo)) {
      return { mode: 'repo', repo: j.repo, sure, why: why || 'picked by the model', alternatives: [], choices: more(j.repo) };
    }
    const topic = topics.includes(j.new_topic) ? j.new_topic : newProject(text, repos).topic;
    const raw = String(j.new_name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
    const taken = new Set(repos.map((r) => r.split('/').pop()));
    let name = raw || newProject(text, repos).repo.split('/')[1];
    for (let i = 2; taken.has(name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
    return { mode: 'new', repo: `${topic}/${name}`, sure, why: why || 'no listed project fits', alternatives: [], choices: more(`new:${topic}/${name}`) };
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
    // 1. Named in the prompt. A name inside a longer one doesn't count ("qviewer" in "qviewer-app").
    const named = namedIn(text, repos);
    const reading = READING.test(text) || (QUESTION.test(text) && !CHANGE.test(text));
    if (named.length === 1) {
      return { mode: 'repo', repo: named[0], sure: true, why: `the prompt names ${named[0].split('/').pop()}`, alternatives: [], choices: [named[0]] };
    }
    if (named.length > 1) {
      const names = named.map((r) => r.split('/').pop()).join(', ');
      const tops = [...new Set(named.map((r) => r.split('/')[0]))];
      // Several projects of one topic folder: the whole folder, sure when it only reads.
      if (tops.length === 1) {
        return { mode: 'folder', repo: tops[0], sure: reading && !CHANGE.test(text), why: `the prompt names ${names}, all in ${tops[0]}`,
          alternatives: named.map((repo) => ({ repo, score: 1 })), choices: dedupe([`folder:${tops[0]}`, ...named]).slice(0, 6) };
      }
      return { mode: 'repo', repo: named[0], sure: false, why: `the prompt names ${names}, in different folders`, alternatives: named.slice(1).map((repo) => ({ repo, score: 1 })), choices: dedupe([...named, 'none']).slice(0, 6) };
    }
    // A topic folder named as a whole: "all my poker projects", "markets/".
    for (const t of topicsOf(repos)) {
      const re = new RegExp(`(^|\\s)${t}\\/(?![\\w-])|\\b(all|every|each|across|my|the)\\s+(of\\s+)?(my\\s+)?${t}\\s+(projects?|repos?|stuff|code|folder|work|things)\\b`, 'i');
      if (!re.test(text)) continue;
      const inside = repos.filter((r) => r.startsWith(t + '/'));
      return { mode: 'folder', repo: t, sure: !CHANGE.test(text), why: `the prompt names the ${t} folder`, alternatives: [], choices: dedupe([`folder:${t}`, ...inside]).slice(0, 6) };
    }
    // 2. The picker model, told which projects the closest past chats were in.
    let past: { project: string; score: number }[] = [];
    if (this.related) try { past = await this.related(text); } catch {}
    const history = [...new Set(past.filter((h) => h.score >= 0.6).map((h) => repoForProject(h.project, repos)).filter((r): r is string => !!r))].slice(0, 5);
    const picked = await this.byModel(text, repos, history);
    if (picked) return picked;
    // 3. Fallback when the model can't be reached: a plain question needs no project; otherwise meaning and
    // history on this Mac. Never sure.
    if (QUESTION.test(text) && !BUILD.test(text)) return { mode: 'none', repo: '', sure: false, why: 'reads as a question', alternatives: [], choices: dedupe(['none', ...history]).slice(0, 5) };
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
      return { mode: 'new', repo: n.repo, sure: false, why: `nothing close among ${repos.length} repos (best ${top ? `${top[0]} ${round(top[1])}` : 'none'}); a new ${n.topic} project`, alternatives: ranked.slice(0, 3).map(([repo, score]) => ({ repo, score: round(score) })),
        choices: dedupe([`new:${n.repo}`, ...ranked.slice(0, 3).filter(([, sc]) => sc > 0).map(([r]) => r), 'none']).slice(0, 5) };
    }
    return {
      mode: 'repo', repo: top[0], sure: false,
      why: `closest in meaning${votes.has(top[0]) ? ' and in past chats' : ''} (${round(top[1])}${second ? ` vs ${second[0].split('/').pop()} ${round(second[1])}` : ''})`,
      alternatives,
      choices: dedupe([top[0], ...alternatives.slice(0, 2).map((a) => a.repo), 'none']),
    };
  }
}

const dedupe = (xs: string[]) => [...new Set(xs.filter(Boolean))];

/** Repos whose name the prompt uses, longest first, leaving out a name found only inside a longer one's match. */
export function namedIn(text: string, repos: string[]): string[] {
  const hits: { repo: string; at: number; end: number }[] = [];
  for (const r of repos) {
    const re = mentionRe(r);
    if (!re) continue;
    const g = new RegExp(re.source, 'gi');
    for (let m; (m = g.exec(text));) hits.push({ repo: r, at: m.index, end: m.index + m[0].length });
  }
  const kept = hits.filter((h) => !hits.some((o) => o !== h && o.repo !== h.repo && o.at <= h.at && o.end >= h.end && o.end - o.at > h.end - h.at));
  return [...new Set(kept.map((h) => h.repo))].sort((a, b) => b.length - a.length);
}

const unit = (v: number[]) => { const n = Math.hypot(...v) || 1; return Float32Array.from(v, (x) => x / n); };
const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i]; return s; };
const round = (x: number) => Math.round(x * 1000) / 1000;
