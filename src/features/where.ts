// where: which project a task left on Auto goes to, when switchboard isn't sure.
// - The guess comes with a few choices (src/guess.ts). Not sure → the task waits on the queue (repo mode 'ask')
//   and switchboard asks "Which project is this for?" as a tap-to-answer card, on every screen and the phone.
// - The answer sets the task's project and it runs. Answers are kept and shown to the picker model next time,
//   so later requests like it are filed the same way without asking. A typed answer that is not a project's name
//   (a page on a site, a link, a description) is worked out by the guesser; if it can't be, the question is put
//   again. The guess the user turned down is never used.
// - Workers send a card for every repo they have (what it is, its folders, where it is live); they are kept here
//   so the guess knows projects that are not on the daemon's own Mac.
import type { DatabaseSync } from 'node:sqlite';
import type { Feature, Ctx } from './index.ts';
import type { Task } from '../tasks.ts';
import { questions, answered, OWN } from './control.ts';
import { push } from './push.ts';
import { choiceLabel, parseChoice, resolveTarget, cleanCard, type Pick, type Card } from '../guess.ts';

/** Set by the daemon: works out a typed answer that names no project outright. */
export const whereHooks: { resolve: null | ((answer: string, prompt: string, repos: string[]) => Promise<string | null>); closed: (repo: string) => boolean } = { resolve: null, closed: () => false };

/** The repos of a choice that are closed to switchboard tasks (config/repos.json deny). */
const closedIn = (choice: string, repos: string[]) => { const r = resolveTarget(choice, repos); return r && r.repoMode !== 'none' && r.repoMode !== 'folder' ? [r.repo, ...(r.also ?? [])].filter((x) => x && whereHooks.closed(x)) : []; };

function tables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS where_asks (question INTEGER PRIMARY KEY, task INTEGER NOT NULL, choices TEXT NOT NULL, repos TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS where_picks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS repo_cards (repo TEXT PRIMARY KEY, host TEXT NOT NULL, at INTEGER NOT NULL, card TEXT NOT NULL);
  `);
}

/** Keep the cards a worker sent for the repos it has; a repo it no longer has loses the card it gave. */
export function storeCards(db: DatabaseSync, host: string, cards: Record<string, unknown>, now: number) {
  tables(db);
  const kept: string[] = [];
  for (const [repo, raw] of Object.entries(cards).slice(0, 500)) {
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.includes('..')) continue;
    const c = cleanCard(raw);
    kept.push(repo);
    if (!c.about && !c.dirs.length && !c.recent) continue;
    db.prepare('INSERT INTO repo_cards (repo, host, at, card) VALUES (?,?,?,?) ON CONFLICT(repo) DO UPDATE SET host=excluded.host, at=excluded.at, card=excluded.card').run(repo, host, now, JSON.stringify(c));
  }
  for (const r of db.prepare('SELECT repo FROM repo_cards WHERE host=?').all(host) as any[]) if (!kept.includes(r.repo)) db.prepare('DELETE FROM repo_cards WHERE repo=? AND host=?').run(r.repo, host);
  cardCache = null;
}

let cardCache: { db: DatabaseSync; at: number; map: Map<string, Card> } | null = null;
/** The card a worker sent for a repo, if any. */
export function storedCard(db: DatabaseSync, repo: string): Card | null {
  if (!cardCache || cardCache.db !== db || Date.now() - cardCache.at > 30_000) {
    const map = new Map<string, Card>();
    try { for (const r of db.prepare('SELECT repo, card FROM repo_cards').all() as any[]) map.set(r.repo, JSON.parse(r.card)); } catch {}
    cardCache = { db, at: Date.now(), map };
  }
  return cardCache.map.get(repo) ?? null;
}

/** Where the user put earlier requests, newest first. */
export function wherePicks(db: DatabaseSync, n = 20): Pick[] {
  try { return db.prepare('SELECT prompt, target FROM where_picks ORDER BY id DESC LIMIT ?').all(n) as unknown as Pick[]; } catch { return []; }
}

export function recordPick(db: DatabaseSync, prompt: string, target: string, now: number) {
  tables(db);
  db.prepare('DELETE FROM where_picks WHERE prompt=?').run(prompt.slice(0, 600));
  db.prepare('INSERT INTO where_picks (at, prompt, target) VALUES (?,?,?)').run(now, prompt.slice(0, 600), target);
  db.prepare('DELETE FROM where_picks WHERE id NOT IN (SELECT id FROM where_picks ORDER BY id DESC LIMIT 200)').run();
}

function ask(ctx: Ctx, task: Task, w: { choices: string[]; repos: string[]; why?: string; unknown?: string }) {
  w = { ...w, choices: w.choices.filter((c) => !closedIn(c, w.repos).length) }; // never offer a closed repo
  if (!w.choices.length) w.choices = ['none'];
  const opts = w.choices.map((c) => choiceLabel(c, w.repos));
  const q = questions(ctx.db).add({ taskId: task.id, vendor: OWN, questions: [{
    id: 'where', header: 'Project', multi: false, options: opts,
    question: w.unknown
      ? `I couldn't tell which project "${w.unknown.slice(0, 60)}" is. Pick one, or type a project's name (like sites/website), a page on it, or a link to it.`
      : `Which project is this for? My best guess is ${opts[0].label}${w.why ? ` (${w.why})` : ''}, but I'm not sure.`,
  }] }, ctx.now());
  ctx.db.prepare('INSERT OR REPLACE INTO where_asks (question, task, choices, repos) VALUES (?,?,?,?)').run(q.id, task.id, JSON.stringify(w.choices), JSON.stringify(w.repos));
  ctx.tasks.update(task.id, { result: 'Waiting for you to say which project it is for' }, ctx.now());
  ctx.tasks.addEvent(task.id, 'info', `not sure which project: asking you (${opts.map((o) => o.label).join(' / ')})`, ctx.now());
  ctx.notify(`switchboard #${task.id}: which project?`, task.prompt.slice(0, 200));
  push(ctx, { title: `#${task.id}: which project?`, body: task.prompt.slice(0, 200), taskId: task.id, data: { question: q.id }, ttl: 86400 }).catch(() => {});
}

/** False when the choice takes in a repo closed to switchboard: nothing is set, and the caller asks again. */
function settle(ctx: Ctx, taskId: number, choice: string, repos: string[], how: string): boolean {
  const task = ctx.tasks.get(taskId);
  if (!task || task.repoMode !== 'ask' || task.status !== 'queued') return true;
  const shut = closedIn(choice, repos);
  if (shut.length) { ctx.tasks.addEvent(task.id, 'info', `${shut.join(' and ')} ${shut.length > 1 ? 'are' : 'is'} closed to switchboard tasks (config/repos.json): asking again`, ctx.now()); return false; }
  const r = resolveTarget(choice, repos) ?? { repo: '', repoMode: 'none' as const };
  ctx.tasks.update(task.id, { repo: r.repo, repoMode: r.repoMode, also: r.also ?? [], result: null }, ctx.now());
  ctx.tasks.addEvent(task.id, 'info', `project: ${choiceLabel(choice, repos).label}, ${how}`, ctx.now());
  recordPick(ctx.db, task.prompt, choice, ctx.now());
  return true;
}

function onAnswer(ctx: Ctx, q: { id: number; task_id: number; questions: { options: { label: string }[] }[] }, answers: { picked: string[]; other: string }[]) {
  const row = ctx.db.prepare('SELECT * FROM where_asks WHERE question=?').get(q.id) as any;
  if (!row) return;
  const choices: string[] = JSON.parse(row.choices), repos: string[] = JSON.parse(row.repos);
  const task = ctx.tasks.get(q.task_id);
  if (!task || task.repoMode !== 'ask' || task.status !== 'queued') return;
  const a = answers[0] ?? { picked: [], other: '' };
  const i = q.questions[0]?.options.findIndex((o) => o.label === a.picked[0]) ?? -1;
  const said = String(a.other ?? '').trim();
  const choice = i >= 0 ? choices[i] : said ? parseChoice(said, repos) : choices[0]; // an empty answer accepts the guess
  if (choice) { if (!settle(ctx, task.id, choice, repos, 'picked by you')) ask(ctx, task, { choices, repos, why: `${closedIn(choice, repos).join(' and ')} is closed to switchboard tasks` }); return; }
  // Typed, and not a project's name: a page, a link or a description. Worked out, or asked again; never the
  // guess that was just turned down.
  ctx.tasks.update(task.id, { result: `Working out which project "${said.slice(0, 60)}" is` }, ctx.now());
  const again = () => { const t = ctx.tasks.get(task.id); if (t && t.repoMode === 'ask' && t.status === 'queued') ask(ctx, t, { choices, repos, unknown: said }); };
  if (!whereHooks.resolve) return again();
  whereHooks.resolve(said, task.prompt, repos).catch(() => null).then((found) => {
    if (found && resolveTarget(found, repos) && settle(ctx, task.id, found, repos, `from your answer "${said.slice(0, 60)}"`)) return;
    again();
  }).catch((e) => console.error('which project:', e));
}

const fresh = new Set<string>(); // hosts whose cards arrived, or were asked for, since this daemon started
let bootAt = 0;

export const where: Feature = {
  name: 'where',
  init(ctx) { tables(ctx.db); answered.push(onAnswer); bootAt = ctx.now(); },
  onCheckin(ctx, b: any, reply: any) {
    const host = String(b?.host ?? '');
    // Say they arrived: a worker keeps sending its cards until a daemon that knows what to do with them has them.
    if (b?.cards && typeof b.cards === 'object') { storeCards(ctx.db, host, b.cards, ctx.now()); fresh.add(host); if (reply && typeof reply === 'object') reply.cards = Object.keys(b.cards).length; }
    // A daemon just started on new code asks a worker once for cards it holds from before it started: a worker that
    // restarted first sent them to the old daemon, whose cleanCard dropped whatever the new code adds.
    else if (host && !fresh.has(host) && reply && typeof reply === 'object') {
      fresh.add(host);
      try { if (ctx.db.prepare('SELECT 1 FROM repo_cards WHERE host = ? AND at < ? LIMIT 1').get(host, bootAt)) reply.wantCards = true; } catch {}
    }
  },
  onSubmit(ctx, task, b) {
    if (b?._where && task.repoMode === 'ask') ask(ctx, task, b._where);
    else if (typeof b?._wherePick === 'string') recordPick(ctx.db, task.prompt, b._wherePick, ctx.now());
  },
};
