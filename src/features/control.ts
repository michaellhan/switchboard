// control: what the user decides for a task while it is set up or running.
// - Questions: an agent asks a short question with a few options; it waits beside the approvals until the user
//   taps an answer (or types one), and the worker hands the answer back to the agent.
// - Models and effort: which models and efforts each vendor offers (GET /api/models), and changing a task's
//   agent, login, model or effort for its next turn (POST /api/tasks/:id/model).
import type { DatabaseSync } from 'node:sqlite';
import { push } from './push.ts';
import type { Feature, Ctx } from './index.ts';
import { ACTIVE, type Task } from '../tasks.ts';
import { isExtra } from '../extra.ts';
import { EFFORTS, asEffort, catalog, pinModel, cleanQuestions, cleanAnswers, qaText, type Question, type Answer } from '../control.ts';

export interface QuestionRow {
  id: number; task_id: number; at: number; vendor: string;
  questions: Question[];
  state: 'pending' | 'answered' | 'expired';
  answers: Answer[] | null;
  answered_at: number | null;
}

const parse = (s: any) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const row = (r: any): QuestionRow => ({ id: r.id, task_id: r.task_id, at: r.at, vendor: r.vendor, questions: parse(r.questions) ?? [], state: r.state, answers: parse(r.answers), answered_at: r.answered_at ?? null });

/** Questions agents asked, in the daemon's SQLite file beside the approvals. */
export class Questions {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, vendor TEXT NOT NULL,
        questions TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', answers TEXT, answered_at INTEGER);
      CREATE INDEX IF NOT EXISTS questions_task ON questions(task_id, id);
    `);
  }

  add(q: { taskId: number; vendor: string; questions: Question[] }, now: number, state: QuestionRow['state'] = 'pending'): QuestionRow {
    return row(this.db.prepare('INSERT INTO questions (task_id, at, vendor, questions, state) VALUES (?,?,?,?,?) RETURNING *')
      .get(q.taskId, now, q.vendor.slice(0, 32), JSON.stringify(q.questions), state));
  }

  get(id: number): QuestionRow | null {
    const r = this.db.prepare('SELECT * FROM questions WHERE id=?').get(id);
    return r ? row(r) : null;
  }

  /** Questions waiting for the user, oldest first: all of them, or one task's. */
  pending(taskId?: number): QuestionRow[] {
    const rows = taskId == null
      ? this.db.prepare("SELECT * FROM questions WHERE state='pending' ORDER BY id").all()
      : this.db.prepare("SELECT * FROM questions WHERE state='pending' AND task_id=? ORDER BY id").all(taskId);
    return (rows as any[]).map(row);
  }

  forTask(taskId: number): QuestionRow[] {
    return (this.db.prepare('SELECT * FROM questions WHERE task_id=? ORDER BY id').all(taskId) as any[]).map(row);
  }

  /** Store the user's answer; false if it was answered or expired already. */
  answer(id: number, answers: Answer[], now: number): boolean {
    return Number(this.db.prepare("UPDATE questions SET state='answered', answers=?, answered_at=? WHERE id=? AND state='pending'")
      .run(JSON.stringify(answers), now, id).changes) === 1;
  }

  expire(id: number, now: number): boolean {
    return Number(this.db.prepare("UPDATE questions SET state='expired', answered_at=? WHERE id=? AND state='pending'").run(now, id).changes) === 1;
  }

  /** A task that ended or was stopped has nobody left to hear the answer. */
  expireTask(taskId: number, now: number): number {
    return Number(this.db.prepare("UPDATE questions SET state='expired', answered_at=? WHERE task_id=? AND state='pending'").run(now, taskId).changes);
  }

  /** Pending questions whose task is no longer running (its worker restarted, say), and rows of deleted tasks. */
  sweep(now: number): number {
    this.db.prepare('DELETE FROM questions WHERE task_id NOT IN (SELECT id FROM tasks)').run();
    return Number(this.db.prepare(`UPDATE questions SET state='expired', answered_at=? WHERE state='pending' AND task_id NOT IN (SELECT id FROM tasks WHERE status IN (${ACTIVE.map(() => '?').join(',')}))
      AND NOT (vendor='switchboard' AND task_id IN (SELECT id FROM tasks WHERE status='queued'))`)
      .run(now, ...ACTIVE).changes);
  }
}

const made = new WeakMap<DatabaseSync, Questions>();
/** The questions store for a database (its table is created on first use). */
export function questions(db: DatabaseSync): Questions {
  let q = made.get(db);
  if (!q) { q = new Questions(db); made.set(db, q); }
  return q;
}

const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });

/** Called once a question is answered: switchboard's own questions (which project, say) act on the answer here. */
export const answered: ((ctx: Ctx, q: QuestionRow, answers: Answer[]) => void)[] = [];
/** Questions switchboard itself asks carry this as their vendor. They wait while their task is still queued. */
export const OWN = 'switchboard';

/** Change a task's model or effort for its next turn. Only the keys present change; null, '' or "auto" clears one.
 *  A model belongs to the vendor the task runs on (or is pinned to); on a task still on Auto it pins its vendor. */
export function setModel(ctx: Ctx, task: Task, b: any): Task {
  const patch: Partial<Task> = {};
  const cfg = ctx.routing();
  const clear = (x: unknown) => x == null || x === '' || x === 'auto';
  // Another agent or login: the chat carries on there, with the conversation so far.
  const at = task.vendorPin ?? task.vendor;
  if (ctx.switchTo && ('account' in b || (typeof b.vendor === 'string' && b.vendor && b.vendor !== at))) {
    const why = ctx.switchTo(task, { ...(b.vendor ? { vendor: String(b.vendor) } : {}), ...('account' in b ? { account: clear(b.account) ? null : String(b.account) } : {}), ...(clear(b.model) ? {} : { model: String(b.model) }) });
    if (why) throw bad(why);
    const { vendor: _v, account: _a, model: _m, ...rest } = b;
    return setModel(ctx, ctx.tasks.get(task.id)!, rest);
  }
  if ('effort' in b) {
    const e = clear(b.effort) ? null : asEffort(b.effort);
    if (!e && !clear(b.effort)) throw bad('effort is low, medium, high or max');
    if (e !== task.effort) patch.effort = e;
  }
  if ('model' in b) {
    if (clear(b.model)) {
      if (isExtra(cfg, task.vendorPin)) throw bad('this source needs a model: pick one');
      if (task.modelPin) patch.modelPin = null;
    } else {
      const r = pinModel(catalog(cfg, ctx.tasks.workers(), ctx.now()), task.vendorPin ?? task.vendor ?? (typeof b.vendor === 'string' ? b.vendor : null), b.model);
      if ('error' in r) throw bad(r.error);
      if (r.model !== task.modelPin) patch.modelPin = r.model;
      if (r.vendor !== task.vendorPin) patch.vendorPin = r.vendor;
    }
  }
  if (!Object.keys(patch).length) return task;
  ctx.tasks.update(task.id, patch, ctx.now());
  const said = [
    'modelPin' in patch ? `model ${patch.modelPin ?? 'left to switchboard'}` : '',
    'effort' in patch ? `effort ${patch.effort ?? 'left to the vendor'}` : '',
  ].filter(Boolean).join(', ');
  ctx.tasks.addEvent(task.id, 'info', `from the next turn: ${said}`, ctx.now());
  return ctx.tasks.get(task.id)!;
}

export const control: Feature = {
  name: 'control',

  init(ctx) { questions(ctx.db); },

  async handle(ctx, req, res, url) {
    const p = url.pathname, t = ctx.now();
    const qs = questions(ctx.db);

    if (req.method === 'GET' && p === '/api/models') {
      ctx.send(res, 200, { efforts: EFFORTS, vendors: catalog(ctx.routing(), ctx.tasks.workers(), t) });
      return true;
    }

    const tm = p.match(/^\/api\/tasks\/(\d+)\/model$/);
    if (req.method === 'POST' && tm) {
      const task = ctx.tasks.get(Number(tm[1]));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      ctx.send(res, 200, setModel(ctx, task, await ctx.json(req)));
      return true;
    }

    if (p === '/api/questions') {
      if (req.method === 'GET') {
        const task = Number(url.searchParams.get('task')) || null;
        ctx.send(res, 200, { questions: task ? qs.forTask(task) : qs.pending() });
        return true;
      }
      if (req.method !== 'POST') return false;
      // From a worker: an agent wants something decided.
      const b = await ctx.json(req);
      const task = ctx.tasks.get(Number(b.taskId));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      const list = cleanQuestions(b.questions);
      if (!list) throw bad('a question needs its text');
      if (task.status === 'cancelled') { ctx.send(res, 200, { id: qs.add({ taskId: task.id, vendor: String(b.vendor ?? ''), questions: list }, t, 'expired').id, cancelled: true }); return true; }
      const q = qs.add({ taskId: task.id, vendor: String(b.vendor ?? task.vendor ?? ''), questions: list }, t);
      ctx.notify(`switchboard #${task.id} has a question`, list[0].question.slice(0, 200));
      // The phone too (Apple push); tapping it opens the task, where the question card is.
      push(ctx, { title: `#${task.id} has a question`, body: list[0].question.slice(0, 200), taskId: task.id, data: { question: q.id }, ttl: 3600 }).catch(() => {});
      ctx.send(res, 200, { id: q.id });
      return true;
    }

    const m = p.match(/^\/api\/questions\/(\d+)(?:\/(answer|expire))?$/);
    if (!m) return false;
    const q = qs.get(Number(m[1]));
    if (!q) { ctx.send(res, 404, { error: 'no such question' }); return true; }
    if (req.method === 'GET' && !m[2]) {
      // Its worker reads this while it waits: a stopped task ends the wait.
      const task = ctx.tasks.get(q.task_id);
      const gone = !task || task.status === 'cancelled';
      if (gone && q.state === 'pending') { qs.expire(q.id, t); q.state = 'expired'; }
      ctx.send(res, 200, gone ? { ...q, cancelled: true } : q);
      return true;
    }
    if (req.method !== 'POST' || !m[2]) return false;
    if (m[2] === 'expire') {
      const ok = qs.expire(q.id, t);
      if (ok) ctx.tasks.addEvent(q.task_id, 'qa', qaText(q.questions, []), t);
      ctx.send(res, 200, { ok, state: ok ? 'expired' : q.state });
      return true;
    }
    // { answers: [{ picked: ["label"], other: "typed instead" }, …] }, one per question; a single question may
    // send { picked, other } alone.
    const b = await ctx.json(req);
    const answers = cleanAnswers(q.questions, Array.isArray(b.answers) ? b.answers : [b]);
    if (!answers) throw bad(q.questions.length > 1 ? 'answer every question: pick an option or type something' : 'pick an option or type something');
    if (!qs.answer(q.id, answers, t)) { ctx.send(res, 409, { error: q.state === 'answered' ? 'that question was already answered' : 'that question is no longer waiting for an answer' }); return true; }
    ctx.tasks.addEvent(q.task_id, 'qa', qaText(q.questions, answers), t);
    const done = qs.get(q.id)!;
    for (const h of answered) { try { h(ctx, done, answers); } catch (e) { console.error('question hook:', e); } }
    ctx.send(res, 200, { ok: true, question: qs.get(q.id) });
    return true;
  },

  // Questions of a task that ended, was stopped or lost its worker stop waiting.
  onStatus(ctx, task) {
    if (ACTIVE.includes(task.status) || (task.status === 'queued' && task.repoMode === 'ask')) return;
    questions(ctx.db).expireTask(task.id, ctx.now());
  },

  tick(ctx) { questions(ctx.db).sweep(ctx.now()); },
};
