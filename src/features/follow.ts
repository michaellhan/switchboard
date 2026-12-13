// follow: a task's answer as it is being written, and the pictures its agent shows.
//
//   POST /api/tasks/:id/partial {seq, text?, thinking?, end?}   worker: the message being written, whole so far
//   GET  /api/tasks/:id/live?v=&wait=                            clients: that text, held open up to `wait` seconds
//   POST /api/tasks/:id/pictures {ids, text?}                    worker: uploads to show in the conversation
//
// The growing text lives in memory only. It is dropped when the finished message reaches the task's log, so
// the log never holds half a message and a client never shows both.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Feature, Ctx } from './index.ts';
import { ACTIVE, type Task } from '../tasks.ts';
import { withAtts } from '../session.ts';

export interface LiveState {
  /** Changes whenever the answer below would differ. */
  v: string;
  /** Which message this is: it goes up with each new one. */
  seq: number;
  /** The message so far; '' when none is being written. */
  text: string;
  /** The model is reasoning right now. */
  thinking: boolean;
  /** The task's last log line when this message began: the finished message will come after it. */
  base: number;
  /** The task's last log line now, so a client knows to fetch what it lacks. */
  last: number;
}

interface Rec { seq: number; text: string; thinking: boolean; base: number; at: number }

/** The messages being written right now, one per task at most. */
export class LiveText {
  private db: DatabaseSync;
  private recs = new Map<number, Rec>();
  private vers = new Map<number, number>();
  // The last message of each task known to be finished: a late post about it must not bring its text back.
  private ended = new Map<number, number>();
  private waiters = new Map<number, Set<() => void>>();
  // A restarted daemon must not look unchanged to a client that remembers an old version.
  private epoch = Date.now().toString(36);

  constructor(db: DatabaseSync) { this.db = db; }

  private lastEvent(task: number): number {
    return Number((this.db.prepare("SELECT MAX(id) AS m FROM events WHERE task_id=? AND kind!='todo'").get(task) as any)?.m ?? 0);
  }
  private finished(task: number, base: number): boolean {
    return !!this.db.prepare("SELECT 1 AS x FROM events WHERE task_id=? AND kind='text' AND id>? LIMIT 1").get(task, base);
  }
  private bump(task: number) {
    this.vers.set(task, (this.vers.get(task) ?? 0) + 1);
    const w = this.waiters.get(task);
    if (w) { this.waiters.delete(task); for (const f of w) f(); }
  }

  /** From the worker. A new seq starts a new message; end (or the finished text in the log) drops it. */
  post(task: number, b: { seq?: unknown; text?: unknown; thinking?: unknown; end?: unknown }, now: number) {
    const seq = Number(b.seq) || 0;
    const cur = this.recs.get(task);
    if (b.end) {
      this.ended.set(task, Math.max(seq, this.ended.get(task) ?? 0));
      if (cur && cur.seq <= seq) { this.recs.delete(task); this.bump(task); }
      return;
    }
    const text = seq <= (this.ended.get(task) ?? -1) ? '' : String(b.text ?? '').slice(0, 20000), thinking = b.thinking === true;
    if (cur && seq < cur.seq) return; // a late post about an earlier message
    if (!text && !thinking) { if (cur) { this.recs.delete(task); this.bump(task); } return; }
    // The message's place in the log is fixed when its text first arrives.
    const base = cur && cur.seq === seq && cur.text ? cur.base : this.lastEvent(task);
    if (cur && cur.seq === seq && cur.text === text && cur.thinking === thinking) { cur.at = now; return; }
    this.recs.set(task, { seq, text, thinking, base, at: now });
    this.bump(task);
  }

  /** For clients. Text whose finished message is already in the log is gone. */
  read(task: number): LiveState {
    const r = this.recs.get(task);
    if (r && r.text && this.finished(task, r.base)) {
      this.ended.set(task, Math.max(r.seq, this.ended.get(task) ?? 0));
      if (r.thinking) r.text = ''; else this.recs.delete(task);
      this.bump(task);
    }
    const cur = this.recs.get(task);
    return { v: `${this.epoch}.${this.vers.get(task) ?? 0}`, seq: cur?.seq ?? 0, text: cur?.text ?? '', thinking: !!cur?.thinking, base: cur?.base ?? 0, last: this.lastEvent(task) };
  }

  /** Resolves when the task's state changes, or after `ms`. `gone` is called to stop waiting early. */
  wait(task: number, ms: number, gone: (stop: () => void) => void): Promise<void> {
    return new Promise((resolve) => {
      let set = this.waiters.get(task);
      if (!set) this.waiters.set(task, (set = new Set()));
      const done = () => { clearTimeout(timer); set!.delete(done); resolve(); };
      const timer = setTimeout(done, ms);
      set.add(done);
      gone(done);
    });
  }

  /** The task stopped running, or something new is in its log. */
  clear(task: number) { this.ended.delete(task); if (this.recs.delete(task)) this.bump(task); }
  nudge(task: number) { this.bump(task); }

  /** A worker that died mid-message leaves text behind. */
  prune(now: number, maxAge = 900) { for (const [id, r] of this.recs) if (now - r.at > maxAge) this.clear(id); }
}

let live: LiveText | null = null;

async function handle(ctx: Ctx, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const m = /^\/api\/tasks\/(\d+)\/(partial|live|pictures)$/.exec(url.pathname);
  if (!m || !live) return false;
  const id = Number(m[1]), what = m[2];
  const task = ctx.tasks.get(id);
  if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
  if (what === 'live' && req.method === 'GET') {
    const wait = Math.min(25, Math.max(0, Number(url.searchParams.get('wait')) || 0));
    let state = live.read(id);
    if (wait > 0 && ACTIVE.includes(task.status) && url.searchParams.get('v') === state.v) {
      await live.wait(id, wait * 1000, (stop) => req.on('close', stop));
      state = live.read(id);
    }
    if (!res.writableEnded && !res.destroyed) ctx.send(res, 200, state);
    return true;
  }
  if (req.method !== 'POST') return false;
  const b = await ctx.json(req);
  if (what === 'partial') {
    if (ACTIVE.includes(task.status)) live.post(id, b, ctx.now()); else live.clear(id);
    ctx.send(res, 200, { ok: true });
    return true;
  }
  if (what === 'pictures') {
    // Each upload belongs to one task: these become this task's, and show on the agent's side of the conversation.
    const atts = ctx.tasks.freeUploads(b.ids, id, 10);
    if (!atts.length) { ctx.send(res, 400, { error: 'no uploads to show' }); return true; }
    ctx.tasks.claimUploads(atts, id);
    ctx.tasks.addEvent(id, 'picture', withAtts(String(b.text ?? '').slice(0, 2000), atts), ctx.now());
    live.nudge(id);
    ctx.send(res, 200, { ok: true, attachments: atts });
    return true;
  }
  return false;
}

export const follow: Feature = {
  name: 'follow',
  init(ctx) { live = new LiveText(ctx.db); },
  handle,
  tick(ctx) { live?.prune(ctx.now()); },
  onStatus(_ctx, task: Task) { if (!ACTIVE.includes(task.status)) live?.clear(task.id); else live?.nudge(task.id); },
};
