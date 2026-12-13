// where: which project a task left on Auto goes to, when switchboard isn't sure.
// - The guess comes with a few choices (src/guess.ts). Not sure → the task waits on the queue (repo mode 'ask')
//   and switchboard asks "Which project is this for?" as a tap-to-answer card, on every screen and the phone.
// - The answer sets the task's project and it runs. Answers are kept and shown to the picker model next time,
//   so later requests like it are filed the same way without asking.
import type { DatabaseSync } from 'node:sqlite';
import type { Feature, Ctx } from './index.ts';
import type { Task } from '../tasks.ts';
import { questions, answered, OWN } from './control.ts';
import { push } from './push.ts';
import { choiceLabel, parseChoice, resolveTarget, type Pick } from '../guess.ts';

function tables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS where_asks (question INTEGER PRIMARY KEY, task INTEGER NOT NULL, choices TEXT NOT NULL, repos TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS where_picks (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL);
  `);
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

function ask(ctx: Ctx, task: Task, w: { choices: string[]; repos: string[]; why?: string }) {
  const opts = w.choices.map((c) => choiceLabel(c, w.repos));
  const q = questions(ctx.db).add({ taskId: task.id, vendor: OWN, questions: [{
    id: 'where', header: 'Project', multi: false, options: opts,
    question: `Which project is this for? My best guess is ${opts[0].label}${w.why ? ` (${w.why})` : ''}, but I'm not sure.`,
  }] }, ctx.now());
  ctx.db.prepare('INSERT OR REPLACE INTO where_asks (question, task, choices, repos) VALUES (?,?,?,?)').run(q.id, task.id, JSON.stringify(w.choices), JSON.stringify(w.repos));
  ctx.tasks.update(task.id, { result: 'Waiting for you to say which project it is for' }, ctx.now());
  ctx.tasks.addEvent(task.id, 'info', `not sure which project: asking you (${opts.map((o) => o.label).join(' / ')})`, ctx.now());
  ctx.notify(`switchboard #${task.id}: which project?`, task.prompt.slice(0, 200));
  push(ctx, { title: `#${task.id}: which project?`, body: task.prompt.slice(0, 200), taskId: task.id, data: { question: q.id }, ttl: 86400 }).catch(() => {});
}

function onAnswer(ctx: Ctx, q: { id: number; task_id: number; questions: { options: { label: string }[] }[] }, answers: { picked: string[]; other: string }[]) {
  const row = ctx.db.prepare('SELECT * FROM where_asks WHERE question=?').get(q.id) as any;
  if (!row) return;
  const choices: string[] = JSON.parse(row.choices), repos: string[] = JSON.parse(row.repos);
  const task = ctx.tasks.get(q.task_id);
  if (!task || task.repoMode !== 'ask' || task.status !== 'queued') return;
  const a = answers[0] ?? { picked: [], other: '' };
  const i = q.questions[0]?.options.findIndex((o) => o.label === a.picked[0]) ?? -1;
  let choice = i >= 0 ? choices[i] : a.other ? parseChoice(a.other, repos) : null;
  let note = '';
  if (!choice) { choice = choices[0]; note = ` ("${a.other.slice(0, 60)}" isn't a project I know, so it goes with my best guess)`; }
  const r = resolveTarget(choice, repos) ?? { repo: '', repoMode: 'none' as const };
  ctx.tasks.update(task.id, { repo: r.repo, repoMode: r.repoMode, result: null }, ctx.now());
  ctx.tasks.addEvent(task.id, 'info', `project: ${choiceLabel(choice, repos).label}, picked by you${note}`, ctx.now());
  if (!note) recordPick(ctx.db, task.prompt, choice, ctx.now());
}

export const where: Feature = {
  name: 'where',
  init(ctx) { tables(ctx.db); answered.push(onAnswer); },
  onSubmit(ctx, task, b) {
    if (b?._where && task.repoMode === 'ask') ask(ctx, task, b._where);
    else if (typeof b?._wherePick === 'string') recordPick(ctx.db, task.prompt, b._wherePick, ctx.now());
  },
};
