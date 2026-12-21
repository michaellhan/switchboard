// Which project a prompt is for, when the user leaves the repo on Auto.
// What it goes by, strongest first:
//  - the prompt names a repo ("kalshi bot"), links a page a repo serves (michael-han.com/stat110), or uses the
//    name of a folder only one repo has ("cram" inside the website): when these agree on one project and the
//    user's past chats don't point elsewhere, that is the answer and no model is asked;
//  - otherwise the picker model, shown a card for every repo (what it is, its folders and pages, where it is live,
//    recent commits), those signals, the user's closest past chats with the project each happened in, where the
//    user filed earlier requests, and the projects worked in lately;
//  - with no model: meaning (the prompt's embedding against each card) and history, never sure.
// Cards come from the Macs that have the repo checked out (workers send them to the daemon), so a project that is
// not on the daemon's own disk is still known by more than its name.
// A request that spans several projects of one topic folder ("my kalshi/polymarket trading") goes to the whole
// folder: the agent reads every project there and changes none. A change that spans projects that work together
// (a backend and its frontend in two repos, or two repos the prompt names) goes to all of them at once: the guess
// is the first, with `also` the rest, and one agent changes them side by side. When the answer isn't clear, the guess is
// marked not sure and carries the choices to put to the user (the daemon asks before the task runs).
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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
  /** What the answer rests on, for the log: named, link, folder, history, model 0.9, … */
  basis?: string;
  /** The picker model's confidence, when it was asked. */
  conf?: number;
  alternatives: { repo: string; score: number }[];
  /** More projects the change spans, beside repo (mode 'repo' only): one agent changes them all. */
  also?: string[];
  /** What to offer when not sure, as the submit form's repo values (markets/kalshi, folder:markets, none,
   *  new:sites/x), the guess itself first. */
  choices: string[];
  /** The model that picked it. */
  by?: string;
};
/** What is known about a request before any model is asked. `done`: it settles the project by itself. */
type Start = { done: Guess | null; cards: Map<string, Card>; sig: Signals; hist: History };
/** A past request and where the user said it belongs: shown to the picker model so it files alike. */
export type Pick = { prompt: string; target: string };

/** A guess as the submit form's repo value. Several projects at once are joined with "+": ai/api+ai/web. */
export const target = (g: { mode: Guess['mode']; repo: string; also?: string[] }) =>
  g.mode === 'none' ? 'none' : g.mode === 'folder' ? `folder:${g.repo}` : g.mode === 'new' ? `new:${g.repo}` : [g.repo, ...(g.also ?? [])].join('+');

/** The most projects one task changes at once. */
export const MAX_REPOS = 4;

/** What a repo's name says it is part of: "shop-backend", "shop-web" and "shop" are all "shop". */
const PART = /[-_.](?:backend|frontend|front|back|api|server|web|webapp|app|client|ui|site|ios|android|mobile|admin|dashboard|worker|core|service|svc|bot|cli|desktop|extension)$/;
const stemOf = (repo: string) => { const b = repo.split('/').pop()!.toLowerCase(); const s = b.replace(PART, ''); return s.length >= 3 ? s : b; };
/** Repos that look like other parts of one product with this one: same topic folder, same name but for a
 *  -backend/-frontend/-api/-web/-app kind of ending ("shop-api" and "shop-web", "shop" and "shop-ios"). */
export function partnersOf(repo: string, repos: string[]): string[] {
  const top = repo.includes('/') ? repo.split('/')[0] : '', stem = stemOf(repo);
  return repos.filter((r) => r !== repo && !r.startsWith('archive/') && (r.includes('/') ? r.split('/')[0] : '') === top && stemOf(r) === stem
    && (PART.test(r.split('/').pop()!.toLowerCase()) || PART.test(repo.split('/').pop()!.toLowerCase()))).slice(0, MAX_REPOS - 1);
}

/** The topic folders the repos sit in (archive left out). */
export const topicsOf = (repos: string[]) => [...new Set(repos.filter((r) => r.includes('/')).map((r) => r.split('/')[0]))].filter((t) => t !== 'archive');

/** A submit form's repo value as a task's repo and mode. Null when it doesn't name anything known. */
export function resolveTarget(v: string, known: string[]): { repo: string; repoMode: 'pick' | 'new' | 'none' | 'folder'; also?: string[] } | null {
  if (v === 'none') return { repo: '', repoMode: 'none' };
  // Several projects at once: every one has to be known, and the first leads.
  if (v.includes('+')) {
    const all = [...new Set(v.split('+').map((x) => x.trim()).filter(Boolean))];
    if (all.length > MAX_REPOS || !all.every((r) => known.includes(r))) return null;
    return all.length === 1 ? { repo: all[0], repoMode: 'pick' } : { repo: all[0], repoMode: 'pick', also: all.slice(1) };
  }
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
  if (t.includes('+')) {
    const all = t.split('+'), short = all.map((r) => r.split('/').pop()!);
    return { label: (new Set(short).size === short.length ? short : all).join(' + '), description: `Changes ${all.length === 2 ? 'both' : `all ${all.length}`} together in one task: ${all.join(', ')}.` };
  }
  return { label: t, description: '' };
}

/** What the user typed for "which project": a repo, its last name, a topic folder, or no project. Null if none fits. */
export function parseChoice(text: string, repos: string[]): string | null {
  const x = text.trim().toLowerCase().replace(/^~?\/?(projects\/)?/, '').replace(/\/+$/, '');
  if (!x) return null;
  if (/^(none|no( repo| project)?|nothing|scratch)$/.test(x)) return 'none';
  const exact = repos.find((r) => r.toLowerCase() === x);
  if (exact) return exact;
  // Several at once: "api + web", "shop-api and shop-web", "a, b".
  const parts = x.split(/\s*(?:\+|,|&|\band\b)\s*/).filter(Boolean);
  if (parts.length > 1 && parts.length <= MAX_REPOS) {
    const each = parts.map((p) => repos.find((r) => r.toLowerCase() === p) ?? (() => { const l = repos.filter((r) => r.split('/').pop()!.toLowerCase() === p); return l.length === 1 ? l[0] : null; })());
    if (each.every(Boolean) && new Set(each).size === each.length) return each.join('+');
  }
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

/** What a repo is, as the picker sees it. */
export type Card = {
  about: string;    // package description and the README's and CLAUDE.md's opening, as plain text
  recent: string;   // the latest commit subjects
  dirs: string[];   // top-level folders that say something (pages of a site, bots of a monorepo)
  urls: string[];   // addresses its docs mention: host or host/first-segment, lower case, no www.
  domain: string;   // the host it is served at (CNAME), '' if none
  ships?: string[]; // addresses its deploy script publishes to: a site built here and served from another repo
  notes?: string;   // titles of its notes and plans (docs/*.md and the like), latest first: what it is working on
};
const EMPTY: Card = { about: '', recent: '', dirs: [], urls: [], domain: '', ships: [], notes: '' };

const GENERIC = new Set(('src lib libs bin test tests e2e docs doc scripts script public dist build out node_modules assets data config ' +
  'tools tool dev deploy static css js img images fonts vendor packages apps app web site server worker client api core examples ' +
  'samples tmp temp cache logs output work reports research notes archive backup old scratch previews template templates').split(' '));
const plain = (t: string) => t.replace(/```[\s\S]*?```/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)|<[^>]+>/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#*`>|_]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Letters and digits only: how names are compared ("job-tracker", "Job Tracker" and "jobtracker" are one name). */
const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');

// Sites everyone links to: a mention of one says nothing about whose project it is.
const COMMON_HOSTS = /(^|\.)(github\.com|githubusercontent\.com|github\.io|x\.com|twitter\.com|youtube\.com|youtu\.be|google\.com|apple\.com|instagram\.com|reddit\.com|wikipedia\.org|cloudflare\.com|npmjs\.com|anthropic\.com|openai\.com|claude\.ai|chatgpt\.com|example\.com|tiktok\.com|linkedin\.com|facebook\.com|amazon\.com|supabase\.com|vercel\.com|ollama\.com|huggingface\.co|stackoverflow\.com|mozilla\.org|w3\.org)$/;
const URL_RE = /(?<![\w.@-])((?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|app|lol|xyz|ai|co|me|gg|edu|us|tv|fm|so|to|page|site|tech|club|fun|live|info))(?!\.?[\w-])(\/[^\s)\]}>"'`,]*)?/gi;
/** Addresses in a text as host and first path segment. */
export function urlsIn(text: string): { host: string; seg: string }[] {
  const out: { host: string; seg: string }[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const host = m[1].toLowerCase().replace(/^www\./, '');
    if (COMMON_HOSTS.test(host)) continue;
    const raw = (m[2] ?? '').split(/[/?#]/).filter(Boolean)[0]?.toLowerCase().replace(/[^a-z0-9]+$/, '') ?? '';
    const seg = /^[\w.-]+$/.test(raw) && !raw.includes('.') ? raw : '';
    if (!out.some((o) => o.host === host && o.seg === seg)) out.push({ host, seg });
  }
  return out;
}

/** The card of a repo checked out on this Mac; empty when it isn't here. */
export function card(repo: string, root = PROJECTS): Card {
  const dir = join(root, repo);
  if (!existsSync(dir)) return EMPTY;
  const head = (f: string, n: number) => { try { return readFileSync(join(dir, f), 'utf8').slice(0, n); } catch { return ''; } };
  let pkg = '';
  try { const j = JSON.parse(head('package.json', 20000)); pkg = [j.description, ...(j.keywords ?? [])].filter(Boolean).join(' '); } catch {}
  let recent = '';
  if (existsSync(join(dir, '.git'))) {
    try { recent = execFileSync('git', ['-C', dir, 'log', '-8', '--format=%s'], { encoding: 'utf8', timeout: 5000 }).split('\n').filter(Boolean).map((l) => l.slice(0, 90)).join('; '); } catch {}
  }
  const readme = head('README.md', 3000), claude = head('CLAUDE.md', 2000);
  let dirs: string[] = [];
  try {
    dirs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
      .map((e) => e.name.toLowerCase()).filter((n) => !GENERIC.has(n) && !/\.(egg-info|xcodeproj|xcworkspace)$/.test(n) && /^[\w.-]+$/.test(n)).sort().slice(0, 150);
  } catch {}
  const domain = head('CNAME', 200).trim().split(/\s+/)[0]?.toLowerCase().replace(/^www\./, '') ?? '';
  // Every address its docs mention: a page built here and served from another repo's site is found that way.
  const urls = [...new Set(urlsIn(`${head('README.md', 40000)}\n${head('CLAUDE.md', 20000)}\n${head('AGENTS.md', 20000)}\n${head('PRODUCT.md', 20000)}`).map((u) => (u.seg ? `${u.host}/${u.seg}` : u.host)))].slice(0, 40);
  const at = (u: { host: string; seg: string }) => (u.seg ? `${u.host}/${u.seg}` : u.host);
  const ships = [...new Set(urlsIn(`${head('deploy.sh', 4000)}\n${head('scripts/deploy.sh', 4000)}`).map(at))].slice(0, 10);
  let about = [pkg, plain(readme).slice(0, 500), plain(claude).slice(0, 300)].filter(Boolean).join(' — ');
  // No README to speak of: what else says what it is. The page's title and description, the app's name, its
  // product and design notes, a script's opening docstring.
  if (about.length < 120) {
    const html = head('index.html', 30000);
    const title = /<title>([^<]{1,120})<\/title>/i.exec(html)?.[1]?.trim() ?? '';
    const desc = /<meta\s+name=["']description["']\s+content=["']([^"']{1,400})/i.exec(html)?.[1]?.trim() ?? '';
    const app = /^name:\s*["']?([^"'\n]{1,60})/m.exec(head('project.yml', 4000))?.[1]?.trim();
    const more = [title && desc ? `${title}: ${desc}` : title || desc, app ? `iPhone app ${app}` : '', ...['PRODUCT.md', 'AGENTS.md', 'DESIGN.md'].map((f) => mdLead(head(f, 8000)))];
    about = [about, ...more].filter(Boolean).join(' — ');
    if (about.length < 60) about = [about, scriptLead(dir)].filter(Boolean).join(' — ');
  }
  return { about: about.slice(0, 900), recent: recent.slice(0, 500), dirs, urls, domain: /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : '', ships, notes: notesOf(dir) };
}

const NOT_NOTES = /^(readme|claude|agents|license|changelog|contributing|code_of_conduct|security)\.md$/i;
/** The titles of a repo's notes and plans, latest first: "Closing the GTO Wizard gaps; Autopost; …". */
function notesOf(dir: string): string {
  const found: { title: string; at: number }[] = [];
  for (const sub of ['', 'docs']) {
    let names: string[] = [];
    try { names = readdirSync(join(dir, sub)).filter((f) => /\.md$/i.test(f) && !NOT_NOTES.test(f)); } catch { continue; }
    for (const f of names.slice(0, 60)) {
      const path = join(dir, sub, f);
      let at = 0, text = '';
      try { at = statSync(path).mtimeMs; text = readFileSync(path, 'utf8').slice(0, 1500); } catch { continue; }
      const h1 = /^#\s+(.{3,100})$/m.exec(text.replace(/^---\n[\s\S]*?\n---/, ''))?.[1]?.replace(/[*_`]/g, '').trim();
      found.push({ title: h1 || f.replace(/\.md$/i, '').replace(/[_-]+/g, ' ').toLowerCase(), at });
    }
  }
  return [...new Set(found.sort((a, b) => b.at - a.at).map((x) => x.title))].join('; ').slice(0, 300);
}

/** What a markdown note says first: its front matter's description, else its first paragraph of prose. */
function mdLead(md: string): string {
  if (!md) return '';
  const fm = /^---\n([\s\S]*?)\n---/.exec(md);
  const d = fm ? /^description:\s*["']?(.+?)["']?\s*$/m.exec(fm[1])?.[1] : '';
  if (d) return d.slice(0, 300);
  const body = md.replace(/^---\n[\s\S]*?\n---/, '').replace(/<!--[\s\S]*?-->/g, '');
  const para = body.split(/\n\s*\n/).map((x) => x.trim()).find((x) => x && !/^(#|[-*|>]|```)/.test(x));
  return para ? plain(para).slice(0, 300) : '';
}

/** The longest opening docstring or comment block among the scripts at the top of a repo (the main one says most). */
function scriptLead(dir: string): string {
  let files: string[] = [], best = '';
  try { files = readdirSync(dir).filter((f) => /\.(py|mjs|js|ts|sh)$/.test(f)).sort(); } catch { return ''; }
  for (const f of files.slice(0, 12)) {
    let t = '';
    try { t = readFileSync(join(dir, f), 'utf8').slice(0, 3000); } catch { continue; }
    t = t.replace(/^#![^\n]*\n/, '').replace(/^\s*#[^\n]*coding[^\n]*\n/, '').trimStart();
    const q = /^("""|''')([\s\S]*?)\1/.exec(t)?.[2];
    const c = q ?? (/^((?:(?:\/\/|#)[^\n]*\n)+)/.exec(t)?.[1] ?? '').replace(/^(\/\/|#)\s?/gm, '');
    const text = c.replace(/\s+/g, ' ').trim();
    if (text.length >= 30 && text.length > best.length) best = text;
  }
  return best.slice(0, 300);
}

/** A card that came over the wire, cut to size. */
export function cleanCard(c: any): Card {
  const list = (x: any, n: number, len: number) => (Array.isArray(x) ? x : []).filter((v: any) => typeof v === 'string').slice(0, n).map((v: string) => v.slice(0, len).toLowerCase());
  return { about: String(c?.about ?? '').slice(0, 900), recent: String(c?.recent ?? '').slice(0, 500), dirs: list(c?.dirs, 150, 60), urls: list(c?.urls, 40, 120), domain: String(c?.domain ?? '').slice(0, 120).toLowerCase(), ships: list(c?.ships, 10, 120), notes: String(c?.notes ?? '').slice(0, 300) };
}

/** Text of a card for the embedding fallback. */
export function profile(repo: string, root = PROJECTS, c: Card = card(repo, root)): string {
  return [`Project ${repo.replace(/[\/_-]/g, ' ')}.`, c.about, c.dirs.length ? `Folders: ${c.dirs.join(', ')}.` : '', c.recent].filter(Boolean).join('\n').slice(0, 6000);
}

/** One line about a repo for the picker model: what it is, its folders, where it is live, recent work. */
export function summary(repo: string, root = PROJECTS, c: Card = card(repo, root)): string {
  const live = [...new Set([c.domain, ...(c.ships ?? []), ...c.urls].filter(Boolean))].slice(0, 6);
  return [c.about.slice(0, 240) || '(no description)', c.notes ? `notes: ${c.notes.slice(0, 200)}` : '', c.dirs.length ? `folders: ${c.dirs.slice(0, 100).join(', ')}` : '', live.length ? `live: ${live.join(', ')}` : '', c.recent ? `recent: ${c.recent.slice(0, 170)}` : '']
    .filter(Boolean).join(' | ');
}

/** The repo's last path segment as it might appear in a prompt: "edit-engine" → /\bedit[- ]?engine\b/. */
function mentionRe(repo: string): RegExp | null {
  const base = repo.split('/').pop()!.toLowerCase();
  if (base.length < 4 || STOP.has(base)) return null;
  return new RegExp(`\\b${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[-_]/g, '[-_ ]?')}s?\\b`, 'i');
}

/** A brain project label ("~/Desktop/projects/byegram", "ai/byegram", "website", a worktree or a sub-folder of
 *  one) → a known repo. */
export function repoForProject(project: string, repos: string[]): string | null {
  const p = project.toLowerCase().replace(/\/+$/, '').replace(/\/\.claude(\/.*)?$/, '');
  const exact = repos.find((r) => p === r.toLowerCase() || p.endsWith('/' + r.toLowerCase()));
  if (exact) return exact;
  const one = (name: string) => { const hits = repos.filter((r) => r.split('/').pop()!.toLowerCase() === name); return hits.length === 1 ? hits[0] : null; };
  const segs = p.split('/');
  const last = one(segs[segs.length - 1]);
  if (last) return last;
  // A folder from before a rename ("blackjack-trainer", now blackjack): its first word, when that is one repo's name.
  const head = segs[segs.length - 1].split('-')[0];
  const renamed = head.length >= 4 && head !== segs[segs.length - 1] ? one(head) : null;
  if (renamed) return renamed;
  // A folder inside a repo ("website/tracker", "~/Desktop/projects/lizard/solver"): the outermost segment that is one.
  for (const s of segs.slice(0, -1)) { const r = one(s); if (r) return r; }
  return null;
}

/** Projects the user worked in lately, latest first: their sessions in any harness (the brain) and switchboard's own
 *  tasks, as { project label, when }. A short request ("check", "this site", "keep going") is usually about one of
 *  them. A hint for the picker and the choices offered, never enough to run on alone. */
export function recentRepos(rows: { project: string; at: number }[], repos: string[]): string[] {
  const out: string[] = [];
  for (const r of [...rows].sort((a, b) => b.at - a.at)) {
    const repo = repoForProject(String(r.project).replace(/^~\/(desktop\/)?(projects\/)?/i, ''), repos);
    if (repo && !repo.startsWith('archive/') && !out.includes(repo)) out.push(repo);
  }
  return out;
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
/** "don't change anything", "without editing", "read-only": the user said not to touch the code. */
/** Another project named as what to go by, not as something to change: "to match", "like", "based on", "from". */
const REFERENCE = /\b(match(?:es|ing)?|like|same (?:as|way)|based on|similar to|copy|copied|mirror(?:ing)?|port(?:ing)? .{0,40}\b(?:from|to)|from|the way|consistent with|in line with|according to|follow(?:ing)?)\b/i;
/** The change is said to reach across a product's parts. */
const ACROSS = /\b(both (?:ends|sides|repos|projects|parts)|(?:back[- ]?end|server|api)\s+(?:and|&|\+|\/)\s+(?:the\s+)?(?:front[- ]?end|client|ui|app|site|web)|(?:front[- ]?end|client|ui|app|site|web)\s+(?:and|&|\+|\/)\s+(?:the\s+)?(?:back[- ]?end|server|api)|full[- ]?stack|end[- ]to[- ]end|across (?:the )?(?:repos|projects|stack))\b/i;
const HANDS_OFF = /\b(don'?t|do not|dont|never|without|no need to)\s+(\w+\s+){0,2}?(chang|edit|touch|modify|commit|deploy)\w*|\bjust (explain|tell|answer|look|read)\b|\bread[- ]only\b|\bno changes\b/i;
/** The request only asks for an answer: a question, a review or an explanation, with no change asked for (or one
 *  ruled out in so many words). A task that changed nothing after such a request ended as answered, not empty. */
export function asksOnly(text: string): boolean {
  const t = text.trim();
  if (HANDS_OFF.test(t)) return true;
  return (QUESTION.test(t) || READING.test(t)) && !CHANGE.test(t);
}

type Related = (q: string) => Promise<{ project: string; score: number; title?: string }[]>;
/** Asks a chat model; returns its reply text, and which model that was when there is more than one to ask. */
export type Ask = (system: string, user: string) => Promise<string | { text: string; by: string }>;

const PICK_SYSTEM = `You file one person's request into the right project folder on their Mac. Reply with JSON only:
{"kind": "repo" | "repos" | "folder" | "new" | "none", "repo": "<a listed path, or empty>", "repos": ["<for kind repos: every listed path the change needs, the main one first>"], "new_topic": "<topic folder>", "new_name": "<short kebab-case name for a new project>", "alternatives": ["<other listed paths that could also be right, likeliest first, at most 3>"], "confidence": <0..1>, "why": "<under 15 words>"}
How to choose:
- They write short, with typos, and assume you know their projects. Match what they describe to the project that has it: its description, its folders and pages, its live address, its recent commits, and where their similar past chats happened. A page or feature lives in the project whose folder list has it, or whose deploy publishes it (its live addresses), not in a new one. A site checkout marked as another project's built site is edited in that project.
- "repo": work on, or a question about, one listed project. Most requests are this. Prefer a listed project over a new one whenever one plausibly has the thing.
- "repos", with repos listing 2 to ${MAX_REPOS} paths: ONLY when the request explicitly asks to change several distinct listed projects together in one task (such as both backend and frontend, or two distinct projects named to update together). Default to a single "repo" whenever one project can handle the request; NEVER bundle two projects (such as a web repo and an iOS app) just because they share a name.
- "folder", with new_topic set to the topic folder: a review or question that spans several projects of one topic folder ("look over my trading" when there are markets/kalshi and markets/polymarket). Nothing is changed there.
- "new", with new_topic and new_name: they ask to build something none of the listed projects has. Never for fixing or changing something that already exists: when it exists but you cannot tell where, give the likeliest listed project with a low confidence.
- "none": needs none of their code: a general question, writing, a lookup, small talk, an email or calendar errand. So is judging a bet, price or event from public data: Kalshi and Polymarket are outside services as well as project names, and a request that brings its own facts and says which public sources to use is "none" even when a project trades there or past chats did similar research, unless it is about their own bots, code, records or positions.
- Signals, when given, are facts found in the request: trust them over a loose resemblance.
- confidence: 0.9 when the signals and the description agree. Under 0.7 when two answers are plausible, or when the request does not say what it is about ("keep going", "fix this", "what's left"): then repo is the likeliest, usually where they worked last, and alternatives holds the others.
Topic folders: ${'${TOPICS}'}.`;

/** What the prompt itself says about where it belongs. */
export type Signals = {
  named: string[];                                        // repos whose name it uses
  /** A folder only this repo has. strong: not an everyday word, and no other repo's docs point at that page.
   *  claimed: repos whose docs mention the page's address (a page built there and served from this repo's site). */
  folders: { repo: string; dir: string; strong: boolean; claimed: string[] }[];
  /** A word of the prompt inside a folder's or repo's name ("sports" in getsports and in sports-trader): a hint only. */
  weak: { repo: string; name: string; word: string }[];
  /** A link, and the repos that serve it. loose: no project is known to own that address and all there is to go on
   *  is a mention of it in some project's docs (which may be an example), so it is a hint, never enough to run on. */
  links: { url: string; repos: string[]; loose?: true }[];
  also: string[];                                         // repos that have a folder with a named repo's name
};

let DICT: Set<string> | null = null;
/** An everyday English word (so a folder called "charts" or "queue" says little on its own). */
function everyday(w: string): boolean {
  if (!DICT) { try { DICT = new Set(readFileSync('/usr/share/dict/words', 'utf8').toLowerCase().split('\n')); } catch { DICT = new Set(); } }
  if (!DICT.size) return !/\d/.test(w);
  return DICT.has(w) || (w.endsWith('s') && DICT.has(w.slice(0, -1))) || (w.endsWith('es') && DICT.has(w.slice(0, -2)));
}

/** Names, folders and links in a text, against the repos' cards. */
export function signals(text: string, repos: string[], cards: Map<string, Card>): Signals {
  const live = repos.filter((r) => !r.startsWith('archive/'));
  const words = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // One, two and three words run together: "gto solver" is gtosolver, "get sports" is getsports.
  const grams = new Set<string>();
  for (let i = 0; i < words.length; i++) for (let n = 1; n <= 3 && i + n <= words.length; n++) {
    if (n === 1 && STOP.has(words[i])) continue;
    grams.add(words.slice(i, i + n).join(''));
  }
  const base = new Map(live.map((r) => [r, norm(r.split('/').pop()!)]));
  const named = namedIn(text, live);
  for (const r of live) {
    const b = base.get(r)!;
    if (named.includes(r) || b.length < 6 || STOP.has(b) || !grams.has(b)) continue;
    if (!named.some((o) => base.get(o)!.includes(b))) named.push(r); // not a name inside a longer one already found
  }
  const owners = new Map<string, Set<string>>();
  for (const r of live) for (const d of cards.get(r)?.dirs ?? []) { const k = norm(d); if (!owners.has(k)) owners.set(k, new Set()); owners.get(k)!.add(r); }
  const repoNames = new Set(base.values());
  const folders: Signals['folders'] = [], also: string[] = [], soft: Signals['weak'] = [];
  for (const [k, who] of owners) {
    if (who.size !== 1 || !grams.has(k) || STOP.has(k) || k.length < 4 || (k.length < 5 && !/\d/.test(k))) continue;
    const repo = [...who][0];
    if (repoNames.has(k)) { if (named.some((n) => base.get(n) === k) && !named.includes(repo)) also.push(repo); continue; }
    if (named.includes(repo)) continue;
    if (named.some((n) => base.get(n)!.includes(k))) { also.push(repo); continue; } // part of a named repo's name ("tracker" in job-tracker)
    const dir = cards.get(repo)!.dirs.find((d) => norm(d) === k)!, dom = cards.get(repo)!.domain;
    const claimed = dom ? live.filter((r) => r !== repo && (cards.get(r)?.urls.includes(`${dom}/${dir}`) || cards.get(r)?.ships?.includes(`${dom}/${dir}`))) : [];
    if (everyday(k) && !claimed.length) soft.push({ repo, name: dir, word: k }); // "friend", "charts": says little on its own
    else folders.push({ repo, dir, strong: !everyday(k) && !claimed.length, claimed });
  }
  const links: Signals['links'] = [];
  const mentions = (r: string, at: string) => !!(cards.get(r)?.urls.includes(at) || cards.get(r)?.ships?.includes(at));
  for (const u of urlsIn(text)) {
    // A site checkout that another repo's deploy script fills (qviewer-app, served at qviewer.app, built by qviewer) is
    // that repo's: the change goes in the source, not the build.
    const site = live.find((r) => cards.get(r)?.domain === u.host);
    const from = site ? live.filter((r) => r !== site && cards.get(r)?.ships?.includes(u.host)) : [];
    const owner = from.length === 1 ? from[0] : site;
    const seg = norm(u.seg);
    const isNamed = (r: string) => !!seg && base.get(r) === seg && (!!owner || live.some((o) => cards.get(o)?.urls.some((x) => x.startsWith(u.host))));
    const claims = live.filter((r) => r !== owner && r !== site && ((u.seg && mentions(r, `${u.host}/${u.seg}`)) || isNamed(r)));
    const hostOnly = owner ? [] : live.filter((r) => mentions(r, u.host));
    const ownerHas = owner && (!seg || cards.get(owner)!.dirs.some((d) => norm(d) === seg));
    const found = dedupe([...claims, ...(owner && (ownerHas || !claims.length) ? [owner] : []), ...(hostOnly.length <= 2 ? hostOnly : [])]);
    const loose = !owner && !hostOnly.length && !claims.some(isNamed);
    if (found.length) links.push({ url: u.seg ? `${u.host}/${u.seg}` : u.host, repos: found, ...(loose ? { loose: true as const } : {}) });
  }
  for (const l of links) if (l.loose) also.push(...l.repos.filter((r) => !named.includes(r)));
  const pointed = new Set([...named, ...folders.flatMap((f) => [f.repo, ...f.claimed]), ...links.flatMap((l) => l.repos)]);
  const weak: Signals['weak'] = soft.filter((x) => !pointed.has(x.repo));
  for (const w of new Set(words)) {
    if (w.length < 5 || STOP.has(w) || GENERIC.has(w)) continue;
    const inside = (n: string) => n !== w && n.length > w.length && (n.startsWith(w) || n.endsWith(w));
    for (const r of live) {
      if (pointed.has(r) || weak.some((x) => x.repo === r)) continue;
      const name = inside(base.get(r)!) ? r.split('/').pop()! : cards.get(r)?.dirs.find((d) => inside(norm(d)));
      if (name) weak.push({ repo: r, name, word: w });
    }
  }
  // A project the request says to leave alone ("leave shop-api alone", "don't touch shop-api") points nowhere.
  const off = new Set(leftAlone(text, live));
  if (!off.size) return { named, folders, links, also: dedupe(also), weak: weak.slice(0, 8) };
  return { named: named.filter((r) => !off.has(r)), folders: folders.filter((f) => !off.has(f.repo)).map((f) => ({ ...f, claimed: f.claimed.filter((r) => !off.has(r)) })),
    links: links.map((l) => ({ ...l, repos: l.repos.filter((r) => !off.has(r)) })).filter((l) => l.repos.length), also: dedupe(also).filter((r) => !off.has(r)), weak: weak.filter((x) => !off.has(x.repo)).slice(0, 8) };
}

/** Words just before a project's name that keep it out: "leave", "don't touch", "not", "except", "without changing". */
const OFF_BEFORE = /\b(?:leave|leaving|keep|keeping|don'?t (?:touch|change|edit|modify|update)|do not (?:touch|change|edit|modify|update)|never (?:touch|change|edit)|without (?:touching|changing|editing)|not|nor|except(?: for)?|but not|other than|ignore|ignoring|skip|skipping)\s+(?:the\s+|my\s+|in\s+)?$/i;
/** Words just after it: "shop-api alone", "shop-api as is", "shop-api untouched". */
const OFF_AFTER = /^(?:'s)?\s*(?:\w+\s+){0,2}?(?:alone|untouched|as[- ]is|unchanged|out of (?:it|this))\b/i;
/** Repos a request names only to keep the change out of them. */
export function leftAlone(text: string, repos: string[]): string[] {
  const out: string[] = [];
  for (const r of repos) {
    const re = mentionRe(r);
    if (!re) continue;
    const g = new RegExp(re.source, 'gi');
    let seen = false, kept = true;
    for (let m; (m = g.exec(text));) {
      seen = true;
      const before = text.slice(Math.max(0, m.index - 40), m.index), after = text.slice(m.index + m[0].length, m.index + m[0].length + 30);
      if (!(OFF_BEFORE.test(before) || (/\b(?:leave|leaving|keep|keeping)\b/i.test(before) && OFF_AFTER.test(after)) || /^\s*(?:alone|untouched|as[- ]is)\b/i.test(after))) { kept = false; break; }
    }
    if (seen && kept) out.push(r);
  }
  return out;
}

/** The user's closest past chats, as votes for the projects they happened in. */
type History = { repos: string[]; share: Map<string, number>; lines: string[]; past: { project: string; score: number }[] };

export class Guesser {
  private vecs = new Map<string, { at: number; v: Float32Array }>();
  private disk = new Map<string, { at: number; c: Card }>();
  private embed: Embedder;
  private related: Related | null;
  private root: string;
  private ask: Ask | null;
  private cache = new Map<string, Promise<Guess>>();
  private starts = new Map<string, Promise<Start>>();
  private firsts = new Map<string, Promise<Guess | null>>();
  /** Where the user put earlier requests (their answers and picks), newest first. */
  examples: () => Pick[] = () => [];
  /** Projects worked in lately, latest first (see recentRepos). */
  recent: (repos: string[]) => string[] = () => [];
  /** A different model, asked alongside the first. Its word counts only when the first isn't sure: the two agreeing
   *  settles it, otherwise its pick leads the choices, unsure. Null: one model decides alone. */
  second: Ask | null = null;
  /** How long an unsure first answer waits for the second, ms after both were asked. */
  secondWait = 3000;
  /** Told when the picker model could not be asked or answered something unreadable. */
  onError: (msg: string) => void = () => {};
  /** A repo's card from elsewhere (the workers that have it checked out); null → read this Mac's disk. */
  cardOf: ((repo: string) => Card | null) | null = null;
  constructor(embed: Embedder = ollamaEmbed, related: Related | null = null, root = PROJECTS, ask: Ask | null = null) {
    this.embed = embed; this.related = related; this.root = root; this.ask = ask;
  }

  /** Same answer for the same prompt and repo list, so the composer's preview and the Run agree. */
  guess(prompt: string, repos: string[]): Promise<Guess> {
    return once(this.cache, keyOf(prompt, repos), async () => this.decide(prompt.trim(), repos, await this.start(prompt, repos)));
  }

  /** While the request is still being typed: the first model's answer alone, which the finished request replaces. */
  async draft(prompt: string, repos: string[]): Promise<Guess> {
    const text = prompt.trim(), s = await this.start(prompt, repos);
    return s.done ?? (await this.first(text, repos, s)) ?? this.byMeaning(text, repos, s);
  }

  private first(text: string, repos: string[], s: Start): Promise<Guess | null> {
    const key = keyOf(text, repos);
    const p = once(this.firsts, key, () => this.byModel(text, repos, s.cards, s.sig, s.hist));
    p.then((g) => { if (!g && this.firsts.get(key) === p) this.firsts.delete(key); }, () => {}); // no answer is asked for again
    return p;
  }

  /** Have everything a guess reads in memory before the first one is asked for. */
  async warm(repos: string[]) {
    const cards = this.cards(repos);
    signals('warm up', repos, cards); everyday('warm');
    await this.profiles(repos, cards);
  }

  private start(prompt: string, repos: string[]): Promise<Start> {
    return once(this.starts, keyOf(prompt, repos), () => this.look(prompt.trim(), repos));
  }

  /** Every repo's card: the workers' where there is one, else this Mac's disk (read again when the repo changed). */
  cards(repos: string[]): Map<string, Card> {
    const out = new Map<string, Card>();
    for (const r of repos) {
      let c: Card | null = null;
      try { c = this.cardOf?.(r) ?? null; } catch {}
      if (!c) {
        let at = 0;
        try { at = statSync(join(this.root, r, '.git', 'index')).mtimeMs; } catch { at = Math.floor(Date.now() / 86400000); }
        const have = this.disk.get(r);
        if (have && have.at === at) c = have.c;
        else { try { c = card(r, this.root); } catch { c = EMPTY; } this.disk.set(r, { at, c }); }
      }
      out.set(r, c);
    }
    return out;
  }

  private async history(text: string, repos: string[], cards: Map<string, Card> = this.cards(repos)): Promise<History> {
    // A chat in a folder that is now a page of one repo (~/Desktop/ctc26 → the website's ctc26) counts for that repo.
    const owners = new Map<string, string | null>();
    for (const r of repos) if (!r.startsWith('archive/')) for (const d of cards.get(r)?.dirs ?? []) owners.set(d, owners.has(d) ? null : r);
    const where = (project: string) => repoForProject(project, repos)
      ?? project.toLowerCase().replace(/^.*?\/desktop\//, '').split('/').map((seg) => (seg.length >= 5 ? owners.get(seg) : null)).find((r) => !!r) ?? null;
    let past: { project: string; score: number; title?: string }[] = [];
    if (this.related) try { past = await this.related(text); } catch {}
    const votes = new Map<string, number>(), lines: string[] = [];
    let total = 0;
    for (const h of past) {
      const r = where(h.project);
      if (!r || r.startsWith('archive/') || h.score < 0.6) continue;
      votes.set(r, (votes.get(r) ?? 0) + h.score - 0.5); total += h.score - 0.5;
      if (lines.length < 8) lines.push(`- ${h.score.toFixed(2)} ${r}${h.title ? `: ${JSON.stringify(h.title.replace(/\s+/g, ' ').slice(0, 110))}` : ''}`);
    }
    const ranked = [...votes].sort((a, b) => b[1] - a[1]);
    return { repos: ranked.map(([r]) => r).slice(0, 5), share: new Map(ranked.map(([r, v]) => [r, v / (total || 1)])), lines, past };
  }

  /** The picker model's choice, shown the cards, the prompt's signals and the closest past chats. Null when it can't answer. */
  private async byModel(text: string, repos: string[], cards: Map<string, Card>, sig: Signals, hist: History, typed = '', ask = this.ask): Promise<Guess | null> {
    if (!ask) return null;
    let by = '';
    const g = await this.filed(async (sys, user) => {
      const out = await ask(sys, user);
      if (typeof out === 'string') return out;
      by = out.by;
      return out.text;
    }, text, repos, cards, sig, hist, typed);
    return g && by ? { ...g, by } : g;
  }

  private async filed(ask: (system: string, user: string) => Promise<string>, text: string, repos: string[], cards: Map<string, Card>, sig: Signals, hist: History, typed: string): Promise<Guess | null> {
    const topics = topicsOf(repos);
    const listed = repos.filter((r) => !r.startsWith('archive/'));
    // A site checkout filled by another repo's deploy script says so: the work goes in the source.
    const builtBy = (r: string) => { const d = cards.get(r)?.domain; const s = d ? listed.filter((o) => o !== r && cards.get(o)?.ships?.includes(d)) : []; return s.length === 1 ? `(the built site of ${s[0]}, deployed from there: edit ${s[0]}) ` : ''; };
    const together = (r: string) => { const p = partnersOf(r, listed); return p.length ? `(part of one product with ${p.join(', ')}) ` : ''; };
    const list = listed.map((r) => `- ${r}: ${builtBy(r)}${together(r)}${summary(r, this.root, cards.get(r) ?? EMPTY)}`).join('\n');
    let ex: Pick[] = [], recent: string[] = [];
    try { ex = this.examples().slice(0, 20); } catch {}
    try { recent = this.recent(listed).filter((r) => listed.includes(r)).slice(0, 4); } catch {}
    const services = asServices(text, sig.named);
    const facts = [
      ...sig.named.map((r) => (services ? `- it says "${r.split('/').pop()}", which is an outside service as well as the name of ${r}, and nothing says their project is meant` : `- it names ${r}`)),
      ...sig.links.map((l) => (l.loose ? `- it links ${l.url}, which the docs of ${l.repos.join(' and ')} mention (maybe only as an example)` : `- it links ${l.url}, served from ${l.repos.join(' or ')}`)),
      ...sig.folders.map((f) => `- "${f.dir}" is a folder inside ${f.repo}${f.claimed.length ? `, and the docs of ${f.claimed.join(' and ')} point at that page (it may be built there)` : ''}`),
      ...(sig.weak.length ? [`- weaker: ${sig.weak.map((x) => `"${x.word}" is part of ${x.name === x.repo.split('/').pop() ? x.repo : `${x.repo}'s folder ${x.name}`}`).join('; ')}`] : []),
      ...sig.also.map((r) => `- ${r} also has a folder by that name`),
    ];
    const user = [
      `Projects:\n${list}`,
      ex.length ? `Where they filed earlier requests (file alike):\n${ex.map((e) => `- ${JSON.stringify(e.prompt.slice(0, 160))} → ${e.target}`).join('\n')}` : '',
      facts.length ? `Signals in the request:\n${facts.join('\n')}` : '',
      hist.lines.length ? `Their closest past chats (similarity, project, how it began):\n${hist.lines.join('\n')}` : '',
      recent.length ? `Worked in lately, latest first: ${recent.join(', ')}` : '',
      `Request: ${text.slice(0, 2000)}`,
      typed ? `Asked which project this is for, they typed: ${JSON.stringify(typed.slice(0, 200))}. File it where that says.` : '',
    ].filter(Boolean).join('\n\n');
    let j: any;
    const t0 = Date.now(); // a second try only when the first failed fast: someone is waiting
    for (let tries = 0; !j && tries < 2 && Date.now() - t0 < 4000; tries++) {
      try {
        // An empty reply is the model thinking until it runs out of room: the retry asks it to be brief.
        const out = await ask(PICK_SYSTEM.replace('${TOPICS}', topics.join(', ')), tries ? `${user}\n\nThink briefly, then answer with the JSON.` : user);
        j = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
      } catch (e: any) { this.onError(`picker: ${e?.message ?? e}`); }
    }
    if (!j || typeof j !== 'object') return null;
    const conf = Math.max(0, Math.min(1, Number(j.confidence) || 0));
    const why = String(j.why ?? '').slice(0, 140);
    const det = detOf(sig);
    const outside = det.every((r) => sig.named.includes(r)) && asServices(text, sig.named);
    const alts = (Array.isArray(j.alternatives) ? j.alternatives : []).filter((r: any) => typeof r === 'string' && listed.includes(r)).slice(0, 3) as string[];
    // What else to offer: the model's other candidates, what the prompt points at, the closest past chats, recent work.
    const weak = dedupe(sig.weak.map((x) => x.repo));
    const more = (first: string) => dedupe([first, ...alts, ...det, ...sig.also, ...weak.slice(0, 2), ...hist.repos.slice(0, 3), ...recent.slice(0, 2), 'none']).slice(0, 6);
    const basis = (...more_: string[]) => [`model ${conf.toFixed(2)}`, ...more_].join(', ');
    if (j.kind === 'none') return { mode: 'none', repo: '', sure: conf >= 0.75 && (!det.length || outside), why: why || 'nothing to keep in a project', conf, basis: basis(), alternatives: [], choices: more('none') };
    if (j.kind === 'repos' && Array.isArray(j.repos)) {
      const off = leftAlone(text, listed); // never a project the request says to leave alone
      const all = dedupe(j.repos.filter((r: any) => typeof r === 'string' && listed.includes(r) && !off.includes(r))).slice(0, MAX_REPOS);
      const uniqueBases = new Set(all.map((r) => norm(r.split('/').pop()!)));
      // Never auto-bundle repos that share the same basename (e.g. poker/thayerpoker + ios/thayerpoker) unless explicitly asked.
      if (all.length > 1 && (uniqueBases.size > 1 || ACROSS.test(text))) {
        // Sure when the model is, and nothing the prompt points at is left out.
        const sure = conf >= 0.8 && det.every((r) => all.includes(r));
        return { mode: 'repo', repo: all[0], also: all.slice(1), sure, why: why || `the change spans ${all.map((r) => r.split('/').pop()).join(' and ')}`, conf, basis: basis('several'),
          alternatives: all.slice(1).map((repo) => ({ repo, score: 0 })), choices: dedupe([all.join('+'), ...all, ...alts, 'none']).slice(0, 6) };
      }
      if (all.length >= 1) {
        j.kind = 'repo';
        j.repo = all[0];
        if (all.length > 1) j.alternatives = [...all.slice(1), ...(Array.isArray(j.alternatives) ? j.alternatives : [])];
      }
    }
    if (j.kind === 'folder' && topics.includes(j.new_topic)) {
      const inside = listed.filter((r) => r.startsWith(j.new_topic + '/'));
      return { mode: 'folder', repo: j.new_topic, sure: conf >= 0.75, why: why || `spans the ${j.new_topic} projects`, conf, basis: basis(), alternatives: [], choices: dedupe([`folder:${j.new_topic}`, ...inside, 'none']).slice(0, 6) };
    }
    // Too little to go on ("keep going", "fix this"): never sure, however confident the model sounds.
    const said = text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).length;
    const vague = !det.length && said <= 2;
    if (j.kind !== 'new' && typeof j.repo === 'string' && listed.includes(j.repo)) {
      // The model alone is not enough to run without asking: something else has to agree with it. The prompt
      // points at the project, the closest past chats were mostly there, or the only folder a word of the prompt
      // is part of is there. Without that, only a confident pick for a full request that nothing argues against.
      const share = (r: string) => hist.share.get(r) ?? 0, top = hist.repos[0];
      const firm = dedupe([...sig.named, ...sig.links.filter((l) => !l.loose).flatMap((l) => l.repos)]);
      const against = det.length > 0 && !det.includes(j.repo);
      const rivals = weak.filter((r) => r !== j.repo);
      const elsewhere = !!top && top !== j.repo && share(top) >= 0.5 && share(j.repo) < 0.2;
      const backing = firm.includes(j.repo) || (det.includes(j.repo) && !elsewhere) ? 'the prompt' : top === j.repo && share(top) >= 0.4 ? 'past chats'
        : weak.includes(j.repo) && !rivals.length && !elsewhere && conf >= 0.85 ? 'a folder name' : '';
      const sure = conf >= 0.75 && !against && !vague && (!!backing || (conf >= 0.9 && said > 4 && !rivals.length && !elsewhere));
      // A change in a project with sibling parts (its backend, its frontend): offer them together too.
      const both = CHANGE.test(text) ? partnersOf(j.repo, listed).filter((r) => !leftAlone(text, listed).includes(r)) : [];
      const pair = both.length ? [[j.repo, ...both].join('+')] : [];
      return { mode: 'repo', repo: j.repo, sure, why: why || 'picked by the model', conf, basis: basis(...(backing ? [`backed by ${backing}`] : []), ...(against ? ['against the prompt'] : []), ...(rivals.length ? [`rivals ${rivals.join(' ')}`] : []), ...(elsewhere ? [`past chats in ${top}`] : [])),
        alternatives: alts.map((repo) => ({ repo, score: 0 })), choices: dedupe([j.repo, ...pair, ...more(j.repo)]).slice(0, 6) };
    }
    const last = recent[0] ?? hist.repos[0];
    if (last && conf < 0.5 && !CHANGE.test(text)) {
      return { mode: 'repo', repo: last, sure: false, why: 'it does not say what it is about; this is where you worked last', conf, basis: basis('vague'), alternatives: [], choices: more(last) };
    }
    const topic = topics.includes(j.new_topic) ? j.new_topic : newProject(text, repos).topic;
    const raw = String(j.new_name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
    const taken = new Set(repos.map((r) => r.split('/').pop()));
    let name = raw || newProject(text, repos).repo.split('/')[1];
    for (let i = 2; taken.has(name); i++) name = `${name.replace(/-\d+$/, '')}-${i}`;
    // A new project is only sure for something to build (not a question), with nothing pointing at an existing one.
    return { mode: 'new', repo: `${topic}/${name}`, sure: conf >= 0.8 && !det.length && !weak.length && said >= 2 && (CHANGE.test(text) || !QUESTION.test(text)), why: why || 'no listed project fits', conf, basis: basis(), alternatives: [], choices: more(`new:${topic}/${name}`) };
  }

  /** Card texts, re-embedded when they change. */
  private async profiles(repos: string[], cards: Map<string, Card>): Promise<Map<string, Float32Array>> {
    const stale: [string, string][] = [];
    for (const r of repos) {
      const text = profile(r, this.root, cards.get(r) ?? EMPTY), at = text.length * 1000003 + [...text.slice(0, 400)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1000003, 7);
      const have = this.vecs.get(r);
      if (!have || have.at !== at) { stale.push([r, text]); this.vecs.set(r, { at, v: have?.v ?? new Float32Array() }); }
    }
    for (let i = 0; i < stale.length; i += 16) {
      const batch = stale.slice(i, i + 16);
      const out = await this.embed(batch.map(([, t]) => `search_document: ${t}`));
      batch.forEach(([r], j) => { this.vecs.get(r)!.v = unit(out[j]); });
    }
    return new Map(repos.map((r) => [r, this.vecs.get(r)!.v]));
  }

  /** The request's own words and links, and the closest past chats. */
  private async look(text: string, repos: string[]): Promise<Start> {
    const cards = this.cards(repos);
    const sig = signals(text, repos, cards);
    const settled = (done: Guess): Start => ({ done, cards, sig, hist: { repos: [], share: new Map(), lines: [], past: [] } });
    const named = sig.named;
    const uniqueNamed = new Set(named.map((r) => norm(r.split('/').pop()!)));
    const reading = READING.test(text) || (QUESTION.test(text) && !CHANGE.test(text));
    // Multiple repos sharing the same base name (e.g. poker/thayerpoker + ios/thayerpoker): a single project name
    // is ambiguous, not a request to edit all of them. A live link that points to one of them settles it; otherwise
    // let the picker model choose one (unless the user explicitly asked for both ends).
    if (named.length > 1 && uniqueNamed.size === 1) {
      const linked = dedupe(sig.links.filter((l) => !l.loose).flatMap((l) => l.repos)).filter((r) => named.includes(r));
      if (linked.length === 1 && !ACROSS.test(text)) {
        return settled({ mode: 'repo', repo: linked[0], sure: true, basis: 'link', why: `${sig.links[0].url} is served from ${linked[0]}`,
          alternatives: named.filter((r) => r !== linked[0]).map((repo) => ({ repo, score: 0 })), choices: dedupe([linked[0], ...named, 'none']).slice(0, 6) });
      }
    }
    // Several named projects of one topic folder, only to read: the whole folder. Unless the names may only be
    // where to look something up: then the model reads the request.
    if (named.length > 1 && uniqueNamed.size > 1 && !sig.links.length && !asServices(text, named)) {
      const tops = [...new Set(named.map((r) => r.split('/')[0]))];
      if (tops.length === 1 && reading && !CHANGE.test(text)) {
        return settled({ mode: 'folder', repo: tops[0], sure: true, why: `the prompt names ${named.map((r) => r.split('/').pop()).join(', ')}, all in ${tops[0]}`,
          alternatives: named.map((repo) => ({ repo, score: 1 })), choices: dedupe([`folder:${tops[0]}`, ...named]).slice(0, 6) });
      }
      // A change to several distinct projects it names ("add the field to shop-api and shop-web"): all of them, in one task.
      if (CHANGE.test(text) && !HANDS_OFF.test(text) && named.length <= MAX_REPOS) {
        const at = (r: string) => { const re = mentionRe(r); const i = re ? text.search(re) : -1; return i < 0 ? text.length : i; };
        const all = [...named].sort((a, b) => at(a) - at(b)); // in the order the prompt names them: the first leads
        // One may only be what to go by ("fix web to match api", "like the api does"): then ask, the one changed first.
        const byRef = (REFERENCE.test(text) || /\bonly\b/i.test(text)) && !ACROSS.test(text);
        return settled({ mode: 'repo', repo: all[0], also: all.slice(1), sure: !byRef, basis: byRef ? 'named, one may be a reference' : 'named', why: `the prompt names ${all.map((r) => r.split('/').pop()).join(' and ')} and asks for a change`,
          alternatives: all.slice(1).map((repo) => ({ repo, score: 1 })), choices: dedupe(byRef ? [all[0], all.join('+'), ...all, 'none'] : [all.join('+'), ...all, 'none']).slice(0, 6) });
      }
    }
    // A topic folder named as a whole: "all my poker projects", "markets/".
    for (const t of topicsOf(repos)) {
      const re = new RegExp(`(^|\\s)${t}\\/(?![\\w-])|\\b(all|every|each|across|my|the)\\s+(of\\s+)?(my\\s+)?${t}\\s+(projects?|repos?|stuff|code|folder|work|things)\\b`, 'i');
      if (!re.test(text)) continue;
      const inside = repos.filter((r) => r.startsWith(t + '/'));
      return settled({ mode: 'folder', repo: t, sure: !CHANGE.test(text), why: `the prompt names the ${t} folder`, alternatives: [], choices: dedupe([`folder:${t}`, ...inside]).slice(0, 6) });
    }
    const hist = await this.history(text, repos, cards);
    // Everything the prompt points at is one project, and the user's past chats don't say otherwise: that one.
    const det = detOf(sig);
    const firm = named.length > 0 || sig.links.some((l) => !l.loose) || sig.folders.some((f) => f.strong);
    if (det.length === 1 && firm) {
      const top = hist.repos[0];
      const elsewhere = top && top !== det[0] && (hist.share.get(top) ?? 0) >= 0.5 && (hist.share.get(det[0]) ?? 0) < 0.2;
      if (!elsewhere || named.length) {
        // Named outright, and no other project has a folder by that name: the name decides. Past chats filed
        // elsewhere (a session started in another folder, a folder since renamed) don't outvote it.
        const byName = named.length === 1 && !sig.also.length;
        // "...on both ends", "backend and frontend", "full stack": the project and its sibling parts together.
        const parts = CHANGE.test(text) && ACROSS.test(text) ? partnersOf(det[0], repos).filter((r) => !leftAlone(text, repos).includes(r)) : [];
        if (parts.length && (!elsewhere || byName)) {
          return settled({ mode: 'repo', repo: det[0], also: parts, sure: true, why: `${whyOf(sig)}, and the change spans its ${parts.map((r) => r.split('/').pop()).join(' and ')}`, basis: `${named.length ? 'named' : 'link'}, parts`,
            alternatives: parts.map((repo) => ({ repo, score: 1 })), choices: dedupe([[det[0], ...parts].join('+'), det[0], ...parts]).slice(0, 6) });
        }
        return settled({ mode: 'repo', repo: det[0], sure: !elsewhere || byName, why: whyOf(sig), basis: named.length ? 'named' : sig.links.length ? 'link' : 'folder', alternatives: sig.also.map((repo) => ({ repo, score: 0 })),
          choices: dedupe([det[0], ...sig.also, ...(elsewhere ? hist.repos.slice(0, 2) : [])]) });
      }
    }
    return { done: null, cards, sig, hist };
  }

  private async decide(text: string, repos: string[], s: Start): Promise<Guess> {
    if (s.done) return s.done;
    // The picker model, with the signals, the closest past chats and recent work; the second one is asked at the same
    // time, so an unsure first answer costs no more than the slower of the two.
    const other = this.second ? this.byModel(text, repos, s.cards, s.sig, s.hist, '', this.second).catch(() => null) : null;
    const late = new Promise<null>((ok) => { setTimeout(() => ok(null), this.secondWait).unref?.(); });
    const a = await this.first(text, repos, s);
    if (a?.sure || !other) return a ?? this.byMeaning(text, repos, s);
    const b = await Promise.race([other, late]);
    if (!a || !b || a.by === b.by) return a ?? b ?? this.byMeaning(text, repos, s); // one model twice is no second opinion
    const same = target(a) === target(b) || (a.mode === 'new' && b.mode === 'new');
    if (same && b.sure) return { ...a, sure: true, basis: `${a.basis}; second ${b.basis}` };
    // Still open: the second, slower model is the better guesser of the two (bin/guess-eval.ts), so its pick leads.
    return { ...b, sure: false, basis: `${b.basis}; first ${target(a)} ${a.basis}`, choices: dedupe([b.choices[0], ...(same ? [] : [target(a)]), ...b.choices.slice(1), ...a.choices]).slice(0, 6) };
  }

  /** No model: what the prompt points at, a plain question needs no project, else meaning and history. Never sure. */
  private async byMeaning(text: string, repos: string[], { cards, sig, hist }: Start): Promise<Guess> {
    const named = sig.named, det = detOf(sig);
    if (det.length) {
      const tops = [...new Set(named.map((r) => r.split('/')[0]))];
      if (named.length > 1 && tops.length === 1) {
        return { mode: 'folder', repo: tops[0], sure: false, why: `the prompt names ${named.map((r) => r.split('/').pop()).join(', ')}, all in ${tops[0]}`,
          alternatives: named.map((repo) => ({ repo, score: 1 })), choices: dedupe([`folder:${tops[0]}`, ...named]).slice(0, 6) };
      }
      const uniqueNamed = new Set(named.map((r) => norm(r.split('/').pop()!)));
      const both = named.length > 1 && uniqueNamed.size > 1 && named.length <= MAX_REPOS && CHANGE.test(text) ? [named.join('+')] : CHANGE.test(text) ? partnersOf(det[0], repos).filter((r) => !leftAlone(text, repos).includes(r)).slice(0, 1).map((p) => `${det[0]}+${p}`) : [];
      return { mode: 'repo', repo: det[0], sure: false, why: whyOf(sig), alternatives: det.slice(1).map((repo) => ({ repo, score: 1 })), choices: dedupe([det[0], ...both, ...det, ...sig.also, ...hist.repos.slice(0, 2), 'none']).slice(0, 6) };
    }
    if (QUESTION.test(text) && !BUILD.test(text)) return { mode: 'none', repo: '', sure: false, why: 'reads as a question', alternatives: [], choices: dedupe(['none', ...hist.repos]).slice(0, 5) };
    const scores = new Map<string, number>(repos.map((r) => [r, 0]));
    try {
      const [q] = await this.embed([`search_query: ${text}`]);
      const qv = unit(q);
      for (const [r, v] of await this.profiles(repos, cards)) scores.set(r, dot(qv, v));
    } catch { /* Ollama down: history alone */ }
    const votes = new Map<string, number>();
    let total = 0;
    for (const h of hist.past) {
      const r = repoForProject(h.project, repos);
      if (!r || h.score < 0.55) continue;
      votes.set(r, (votes.get(r) ?? 0) + h.score);
      total += h.score;
    }
    for (const [r, v] of votes) scores.set(r, (scores.get(r) ?? 0) + 0.12 * (v / total));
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

  /** What the user typed when asked "which project": a name, a folder inside one, a link, or a description.
   *  Null when it can't be told (the caller asks again; the guess the user turned down is not used). */
  async resolveAnswer(answer: string, prompt: string, repos: string[]): Promise<string | null> {
    const said = answer.trim();
    if (!said) return null;
    const direct = parseChoice(said, repos);
    if (direct) return direct;
    const cards = this.cards(repos);
    const sig = signals(said, repos, cards);
    const det = detOf(sig);
    if (det.length === 1) return det[0];
    const m = said.match(/^new[: ]+([a-z]+\/[a-z0-9][a-z0-9-]{0,39})$/i);
    if (m) return `new:${m[1].toLowerCase()}`;
    const g = await this.byModel(prompt.trim(), repos, cards, sig, await this.history(`${said}\n${prompt.trim()}`, repos, cards), said);
    // A shaky reading of the answer is no answer: better to ask again.
    if (!g || (g.conf ?? 0) < 0.6 || (g.mode === 'repo' && det.length > 1 && !det.includes(g.repo))) return null;
    return target(g);
  }
}

const keyOf = (prompt: string, repos: string[]) => `${prompt.trim()}\n${repos.join(',')}`;
/** Remember the latest 300: the composer asks for every few letters typed. */
function keep<T>(m: Map<string, T>, key: string, v: T): T {
  m.delete(key); m.set(key, v);
  if (m.size > 300) m.delete(m.keys().next().value!);
  return v;
}
/** One run per key; a failed one is forgotten. */
function once<T>(m: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const have = m.get(key);
  if (have) return have;
  const p = run();
  p.catch(() => { if (m.get(key) === p) m.delete(key); });
  return keep(m, key, p);
}
const dedupe = (xs: string[]) => [...new Set(xs.filter(Boolean))];
/** The projects a prompt's own signals point at. */
const detOf = (s: Signals) => dedupe([...s.named, ...s.links.filter((l) => !l.loose).flatMap((l) => l.repos), ...s.folders.flatMap((f) => [...f.claimed, f.repo])]);
const whyOf = (s: Signals) => s.named.length ? `the prompt names ${s.named.map((r) => r.split('/').pop()).join(', ')}`
  : s.links.length ? (s.links[0].loose ? `the docs of ${s.links[0].repos[0]} mention ${s.links[0].url}` : `${s.links[0].url} is served from ${s.links[0].repos[0]}`)
  : s.folders.length ? `${s.folders[0].dir} is a folder in ${s.folders[0].repo}` : '';

/** Projects that share their name with an outside service. */
const SERVICES = ['kalshi', 'polymarket'];
/** Whether the request names only such services and no word says the user's own project is meant ("my
 *  kalshi/polymarket trading", "the kalshi bot"): the names may then just be where to look something up. */
export function asServices(text: string, named: string[]): boolean {
  const names = named.map((r) => r.split('/').pop()!);
  if (!names.length || !names.every((n) => SERVICES.includes(n))) return false;
  const n = names.join('|');
  return !new RegExp(`\\b(my|our)\\s+(?!friend)([\\w']+\\s+){0,2}(${n})\\b|\\b(${n})\\s+(bots?|code|repos?|projects?|traders?|trading|strateg\\w+|scripts?|folders?|dashboards?)\\b`, 'i').test(text);
}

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
