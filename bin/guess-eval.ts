// Measures the Auto project guess against real requests: the first message of past Claude Code and Codex
// conversations (the brain), each labelled with the project it happened in, plus the hand-labelled cases in
// test/guess-cases.json. The conversation a prompt came from is hidden from the history signal.
//   node bin/guess-eval.ts [--per 8] [--source <extra source>] [--model <picker model>] [--cards cards.json] [--out rows.json] [--only cases|brain]
//   --body '{"reasoning_effort":"low"}' adds fields to the picker request (to try a setting before it goes in the daemon)
//   --chain asks the way the daemon does: the configured model with its stand-ins (src/picker.ts)
//   --no-recent leaves out where they worked in the 3 days before each past prompt (the daemon's "worked in lately")
//   node bin/guess-eval.ts --dump-cards cards.json   (this Mac's repo cards, to hand to a run on another Mac)
// Costs a fraction of a cent per prompt on the picker's source; that spend is not written to the daemon's ledger.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Brain } from '../src/brain/db.ts';
import { Recall, warmEmbed } from '../src/brain/embed.ts';
import { Picker } from '../src/picker.ts';
import { extras, readKey } from '../src/extra.ts';
import { Guesser, PROJECTS, repoForProject, recentRepos, target, card, type Card } from '../src/guess.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k: string, d = '') => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PER = Number(arg('per', '8')), ONLY = arg('only'), OUT = arg('out'), RECENT = !process.argv.includes('--no-recent');
const cfg = JSON.parse(readFileSync(join(ROOT, 'config/routing.json'), 'utf8'));
const pc = cfg.extra.repo_picker, src = extras(cfg)[arg('source', pc.source)], MODEL = arg('model', pc.model);
let usd = 0, calls = 0;
const EXTRA = arg('body') ? JSON.parse(arg('body')) : {}, took: number[] = [];

const picker = new Picker(), CHAIN = process.argv.includes('--chain');
const asDaemon = (second: boolean) => async (system: string, user: string) => {
  const t0 = Date.now();
  const out = await picker.ask(second ? [pc.second] : [pc, ...pc.fallback], system, user, { sources: extras(cfg), patience: pc.patience_ms, deadline: second ? pc.second_wait_ms : pc.deadline_ms, log: (m) => console.error(`\n${m}`), spent: (_, u) => { usd += u; } });
  took.push(Date.now() - t0); calls++;
  return out;
};
async function ask(system: string, user: string): Promise<string> {
  const t0 = Date.now();
  const r = await fetch(`${src.base_url.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(60_000),
    headers: { ...(readKey(src) ? { authorization: `Bearer ${readKey(src)}` } : {}), 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, temperature: 0, max_tokens: 4000, ...EXTRA, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  });
  if (!r.ok) throw new Error(`picker ${r.status} ${(await r.text()).slice(0, 60)}`);
  const j: any = await r.json();
  took.push(Date.now() - t0);
  calls++; usd += ((j.usage?.prompt_tokens ?? 0) * pc.usd_per_mtok[0] + (j.usage?.completion_tokens ?? 0) * pc.usd_per_mtok[1]) / 1e6;
  const out = j.choices?.[0]?.message?.content ?? '';
  if (process.env.RAW && !out.includes('{')) { const c = j.choices?.[0]; console.error('\nRAW', JSON.stringify({ finish: c?.finish_reason, usage: j.usage, content: c?.message?.content, tail: String(c?.message?.reasoning ?? c?.message?.reasoning_content ?? '').slice(-500) })); }
  return out;
}

function listRepos(): string[] {
  const out: string[] = [], isRepo = (p: string) => existsSync(join(p, '.git')), link = (p: string) => lstatSync(p).isSymbolicLink();
  for (const a of readdirSync(PROJECTS)) {
    const pa = join(PROJECTS, a);
    try { if (!statSync(pa).isDirectory() || link(pa)) continue; } catch { continue; }
    if (isRepo(pa)) { out.push(a); continue; }
    for (const b of readdirSync(pa)) { const pb = join(pa, b); try { if (!link(pb) && isRepo(pb)) out.push(`${a}/${b}`); } catch {} }
  }
  return out.sort();
}

if (arg('dump-cards')) {
  writeFileSync(arg('dump-cards'), JSON.stringify(Object.fromEntries(listRepos().map((r) => [r, card(r)]))));
  process.exit(0);
}
// Repo cards as the workers report them (a JSON map), so the eval sees what the daemon would.
const cards: Record<string, Card> | null = arg('cards') ? JSON.parse(readFileSync(arg('cards'), 'utf8')) : null;
const repos = [...new Set([...(cards ? Object.keys(cards) : []), ...listRepos()])].filter((r) => r.includes('/')).sort();

/** The repo a brain project label stands for: old Desktop paths, worktrees and sub-folders included. */
function labelRepo(project: string): string | null {
  const p = project.replace(/\/\.claude(\/.*)?$/, '').replace(/^~\/Desktop\/(projects\/)?/, '').replace(/^~\/projects\//, '');
  return repoForProject(p, repos);
}

type Case = { prompt: string; want: string; key?: string; from: string; at?: number };
const cases: Case[] = [];
if (ONLY !== 'brain') for (const c of JSON.parse(readFileSync(join(ROOT, 'test/guess-cases.json'), 'utf8'))) cases.push({ ...c, from: 'case' });

const brain = new Brain(process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db'), true);
if (ONLY !== 'cases') {
  const AUTO = /^(you are|<|\/|caveat|\[request|this session is being continued|continue$|hi$|hello$|test$|warmup)/i;
  const per = new Map<string, number>(), seen = new Set<string>();
  const rows = brain.db.prepare("SELECT source, session, project, started FROM sessions WHERE source IN ('claude','codex') AND project NOT LIKE '/private%' ORDER BY started DESC").all() as any[];
  for (const s of rows) {
    const repo = labelRepo(s.project);
    if (!repo || repo.startsWith('archive/') || (per.get(repo) ?? 0) >= PER) continue;
    const d = brain.db.prepare("SELECT text FROM docs WHERE source=? AND session=? AND role='user' ORDER BY at, id LIMIT 1").get(s.source, s.session) as any;
    const text = String(d?.text ?? '').trim();
    if (text.length < 25 || text.length > 1500 || AUTO.test(text) || /<[a-z-]+>|tool_result|system-reminder/i.test(text)) continue;
    // Switchboard's own task prompts (filed by the task, not by the user) and test pings say nothing about the project.
    if (/created for this task by switchboard|^reply with (just|only)\b/i.test(text)) continue;
    const k = text.slice(0, 60).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k); per.set(repo, (per.get(repo) ?? 0) + 1);
    cases.push({ prompt: text, want: repo, key: `${s.source}\u0000${s.session}`, from: 'brain', at: s.started });
  }
}

/** Right when it names the wanted place; a folder guess counts for a project inside it only when not sure. */
const hit = (got: string, want: string) => want.split('|').some((w) => got === w || (w.startsWith('new:') && got.startsWith('new:')));

// The chats' vectors in memory and the embeddings kept, as the daemon has them.
const embed = warmEmbed(undefined, 1000), recall = new Recall(brain, embed), settled: number[] = [], whole: number[] = [];
await recall.load();
const rows: any[] = [], fails = new Map<string, number>();
let next = 0;
async function runner() {
  while (next < cases.length) {
    const c = cases[next++];
    const g = new Guesser(embed, async (q) => recall.related(q, { limit: 25, exclude: new Set(c.key ? [c.key] : []) }), undefined, CHAIN ? asDaemon(false) : ask);
    if (CHAIN) g.second = asDaemon(true);
    if (cards) g.cardOf = (r) => cards[r] ?? null;
    // Where they worked in the 3 days before this prompt, as the daemon would see it then.
    let lately: string[] = [];
    if (RECENT && c.at) {
      const [src_, sess] = c.key!.split('\u0000');
      const past = brain.db.prepare("SELECT project, MIN(updated, ?) AS at FROM sessions WHERE started < ? AND updated >= ? AND source IN ('claude','codex','agy') AND NOT (source = ? AND session = ?) ORDER BY 2 DESC LIMIT 40")
        .all(c.at, c.at, c.at - 3 * 86400, src_, sess) as any[];
      g.recent = (r) => (lately = recentRepos(past, r));
    }
    g.onError = (m) => { fails.set(m.slice(0, 80), (fails.get(m.slice(0, 80)) ?? 0) + 1); };
    try {
      await g.warm(repos);
      const t0 = performance.now(), a = await g.guess(c.prompt, repos), ms = performance.now() - t0;
      whole.push(ms); if (!a.conf) settled.push(ms);
      const got = target(a);
      rows.push({ from: c.from, want: c.want, got, sure: a.sure, ok: hit(got, c.want), offered: a.choices.some((x) => hit(x, c.want)), choices: a.choices, lately: lately.slice(0, 4), why: `${a.basis ?? ''} · ${a.why}`, prompt: c.prompt.replace(/\s+/g, ' ').slice(0, 200) });
    } catch (e: any) { rows.push({ from: c.from, want: c.want, got: 'ERROR', sure: false, ok: false, offered: false, why: e.message, prompt: c.prompt.slice(0, 200) }); }
    process.stderr.write(`\r${rows.length}/${cases.length}`);
  }
}
await Promise.all([runner(), runner(), runner(), runner()]);
process.stderr.write('\n');

const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : '-');
for (const from of ['case', 'brain']) {
  const r = rows.filter((x) => x.from === from);
  if (!r.length) continue;
  const sure = r.filter((x) => x.sure), ask_ = r.filter((x) => !x.sure);
  console.log(`\n${from}: ${r.length} prompts, ${repos.length} repos, model ${CHAIN ? 'as the daemon asks' : MODEL}`);
  console.log(`  first guess right        ${pct(r.filter((x) => x.ok).length, r.length)}`);
  console.log(`  ran without asking       ${pct(sure.length, r.length)}  of those right ${pct(sure.filter((x) => x.ok).length, sure.length)}  (wrong and not asked: ${sure.filter((x) => !x.ok).length})`);
  console.log(`  asked                    ${pct(ask_.length, r.length)}  right answer among the choices ${pct(ask_.filter((x) => x.offered).length, ask_.length)}`);
  for (const x of r.filter((y) => !y.ok)) console.log(`  ✗ ${x.sure ? 'SURE ' : 'asked'} want ${x.want}  got ${x.got}${x.offered ? ' (offered)' : ''}  | ${x.why} | ${x.prompt.slice(0, 110)}`);
}
const mid = (x: number[], at = 0.5) => Math.round(x.sort((a, b) => a - b)[Math.floor(x.length * at)] ?? 0);
console.log(`\nanswer after ${mid(whole)} ms (9 in 10 under ${mid(whole, 0.9)}); ${settled.length} of ${whole.length} needed no model, ${mid(settled)} ms`);
took.sort((a, b) => a - b);
console.log(`\npicker calls ${calls}, about $${usd.toFixed(3)}, median ${((took[Math.floor(took.length / 2)] ?? 0) / 1000).toFixed(2)} s, 9 in 10 under ${((took[Math.floor(took.length * 0.9)] ?? 0) / 1000).toFixed(2)} s, slowest ${((took[took.length - 1] ?? 0) / 1000).toFixed(1)} s`);
for (const [m, n] of fails) console.log(`  ${n}x ${m}`);
if (OUT) writeFileSync(OUT, JSON.stringify(rows, null, 1));
