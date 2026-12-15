// Automations: tasks that start by themselves. Three kinds, all of which queue ordinary tasks through the
// daemon's own submit path, so routing by quota (Claude included), repo rules, review and merge apply unchanged.
//   - schedules: a saved request (or a chain template) that runs at set times, in this Mac's time zone
//   - chains: "when this finishes, do that" — ordered steps, each handed the result of the one before
//   - watchers: a URL or a command checked every few minutes; when it breaks, a fix task is queued once
// Own tables (auto_*), routes under /api/automations, the minute tick, onStatus (chains) and onCheckin
// (command checks go to a worker and come back on /api/automations/checks/:id/result).
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import type { Feature, Ctx } from './index.ts';
import type { Task } from '../tasks.ts';
import { repoRule } from '../repos.ts';
import {
  bad, cleanSpec, cleanJob, taskBody, nextRun, due, describe, whenText, zoneLabel, localZone, blanks, fill, insert, previousText,
  stepOutcome, watchStep, newWatchState, urlVerdict, LIVE, GRACE_SEC, MIN_COMMAND_EVERY_MIN,
  type Spec, type Job, type WatchState,
} from './automation-lib.ts';

const err = (code: number, msg: string) => Object.assign(new Error(msg), { code });

/** What started a task: shown in its log and as a marker on it. */
export interface Origin { kind: 'schedule' | 'chain' | 'watcher'; id: number; name: string }
/** A schedule runs a request, or a chain template with its blanks filled in. */
export type ScheduleJob = Job | { template: number; values: Record<string, string> };
/** A chain's step. adopted: a task that already existed when the chain was made ("Then…" on it). */
export type Step = Job & { adopted?: boolean };
export type ChainState = 'running' | 'stopped' | 'done' | 'cancelled';
export interface Chain { id: number; name: string; steps: Step[]; tasks: (number | null)[]; at: number; state: ChainState; note: string; origin: Origin | null; createdAt: number; updatedAt: number }

interface UrlCfg { url: string; everyMin: number; failures: number; contains: string; timeoutSec: number; failFrom: number; cooldownMin: number; dailyCap: number }
interface CmdCfg { repo: string; command: string; host: string; everyMin: number; failures: number; timeoutMin: number; cooldownMin: number; dailyCap: number }
type WState = WatchState & { pending: { token: string; host: string; at: number } | null; handedAt: number | null; checkNow: boolean; lastHost: string; trouble: string };
interface Watcher { id: number; name: string; kind: 'url' | 'command'; cfg: any; job: Job; paused: boolean; state: WState; createdAt: number; updatedAt: number }

/** What the engine needs from the daemon. The tests hand it a clock and a queue of their own. */
export interface Env {
  db: DatabaseSync;
  now(): number;
  tz: string;
  submit(body: Record<string, unknown>): Promise<Task>;
  task(id: number): Task | null;
  /** The last thing the agent said in a task. */
  answer(id: number): string | null;
  /** A line in a task's log. */
  note(taskId: number, text: string): void;
  /** Repos with a task being worked on right now. */
  activeRepos(): string[];
  classes(): string[];
  denied(repo: string): boolean;
  notify(title: string, body: string): void;
  fetch: typeof fetch;
}

const parse = (s: any, fallback: any) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
const first = (s: string, n = 140) => s.trim().split('\n')[0].slice(0, n);
const nameOf = (raw: any, what: string) => { const n = String(raw?.name ?? '').trim().slice(0, 80); if (!n) throw bad(`give the ${what} a name`); return n; };
const int = (x: any, def: number, min: number, max: number) => { const n = Math.round(Number(x)); return Number.isFinite(n) && x !== '' && x != null ? Math.min(max, Math.max(min, n)) : def; };

export class Automations {
  env: Env;
  private db: DatabaseSync;
  /** Chains whose next step is being queued right now: nothing else may advance them meanwhile. */
  private starting = new Set<number>();
  private checking = new Set<number>();
  private ticking = false;

  constructor(env: Env) {
    this.env = env;
    this.db = env.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auto_schedules (id INTEGER PRIMARY KEY, name TEXT NOT NULL, spec TEXT NOT NULL, job TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, next_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_templates (id INTEGER PRIMARY KEY, name TEXT NOT NULL, steps TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_chains (id INTEGER PRIMARY KEY, name TEXT NOT NULL, steps TEXT NOT NULL, tasks TEXT NOT NULL, at INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', origin TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_watchers (id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, cfg TEXT NOT NULL, job TEXT NOT NULL,
        paused INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS auto_runs (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref_id INTEGER NOT NULL, at INTEGER NOT NULL, task_id INTEGER, chain_id INTEGER, note TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS auto_runs_ref ON auto_runs(kind, ref_id, id);
      CREATE TABLE IF NOT EXISTS auto_origins (task_id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref_id INTEGER NOT NULL, name TEXT NOT NULL, label TEXT NOT NULL);
    `);
  }

  private jobOpts(what: string) { return { classes: this.env.classes(), denied: (r: string) => this.env.denied(r), what }; }

  // --- starting tasks, and the record of what was started ---------------------
  /** Queue a task for an automation: the normal task path, plus a line in its log saying what started it. */
  private async start(job: Job, prompt: string, origin: Origin, extra = '', outside = false): Promise<Task> {
    const task = await this.env.submit(taskBody(job, prompt, outside));
    const label = `Started by ${origin.kind}: ${origin.name}${extra}`;
    this.env.note(task.id, label);
    this.db.prepare('INSERT OR REPLACE INTO auto_origins (task_id, kind, ref_id, name, label) VALUES (?,?,?,?,?)').run(task.id, origin.kind, origin.id, origin.name, label);
    return task;
  }

  private addRun(kind: 'schedule' | 'watcher', ref: number, o: { task?: number | null; chain?: number | null; note?: string }) {
    this.db.prepare('INSERT INTO auto_runs (kind, ref_id, at, task_id, chain_id, note) VALUES (?,?,?,?,?,?)').run(kind, ref, this.env.now(), o.task ?? null, o.chain ?? null, (o.note ?? '').slice(0, 600));
  }

  /** The last runs of a schedule or a watcher, newest first, with how each task stands now. */
  history(kind: 'schedule' | 'watcher', ref: number, limit = 30) {
    return (this.db.prepare('SELECT * FROM auto_runs WHERE kind=? AND ref_id=? ORDER BY id DESC LIMIT ?').all(kind, ref, limit) as any[]).map((r) => {
      const task = r.task_id != null ? this.env.task(r.task_id) : null, chain = r.chain_id != null ? this.chain(r.chain_id) : null;
      return { id: r.id, at: r.at, when: whenText(r.at, this.env.now(), this.env.tz), taskId: r.task_id ?? null, chainId: r.chain_id ?? null, note: r.note,
        status: task ? task.status : r.task_id != null ? 'deleted' : chain ? `chain_${chain.state}` : r.chain_id != null ? 'deleted' : null,
        title: task ? task.title ?? first(task.prompt) : chain ? chain.name : '' };
    });
  }

  origins(): Record<string, { kind: string; id: number; name: string; label: string }> {
    const out: Record<string, any> = {};
    for (const r of this.db.prepare('SELECT * FROM auto_origins ORDER BY task_id DESC LIMIT 400').all() as any[]) out[r.task_id] = { kind: r.kind, id: r.ref_id, name: r.name, label: r.label };
    return out;
  }

  // --- schedules -----------------------------------------------------------------
  private scheduleRow(r: any) {
    return { id: r.id as number, name: r.name as string, spec: parse(r.spec, null) as Spec, job: parse(r.job, null) as ScheduleJob, paused: !!r.paused, nextAt: (r.next_at ?? null) as number | null, createdAt: r.created_at as number };
  }
  schedule(id: number) { const r = this.db.prepare('SELECT * FROM auto_schedules WHERE id=?').get(id); return r ? this.scheduleRow(r) : null; }
  schedules() { return (this.db.prepare('SELECT * FROM auto_schedules ORDER BY id').all() as any[]).map((r) => this.scheduleRow(r)); }

  private cleanScheduleJob(raw: any): ScheduleJob {
    if (raw?.template != null && raw.template !== '') {
      const t = this.template(Number(raw.template));
      if (!t) throw bad('that chain template no longer exists');
      const values: Record<string, string> = {};
      for (const b of t.blanks) {
        const v = String(Object.entries(raw.values ?? {}).find(([k]) => k.trim().toLowerCase() === b.toLowerCase())?.[1] ?? '').trim();
        if (!v) throw bad(`fill in "${b}" for the chain`);
        values[b] = v.slice(0, 4000);
      }
      return { template: t.id, values };
    }
    return cleanJob(raw, this.jobOpts('a schedule'));
  }

  saveSchedule(id: number | null, raw: any) {
    const now = this.env.now(), old = id != null ? this.schedule(id) : null;
    if (id != null && !old) throw err(404, 'no such schedule');
    const name = nameOf(raw, 'schedule'), spec = cleanSpec(raw.spec), job = this.cleanScheduleJob(raw.job), paused = raw.paused === true || raw.paused === 1;
    // The next run is counted afresh when the times change or it comes back from a pause; otherwise it stands.
    const same = old && JSON.stringify(old.spec) === JSON.stringify(spec) && !(old.paused && !paused);
    const next = same ? old!.nextAt : nextRun(spec, now, this.env.tz);
    if (next == null && !same) throw bad('that date and time have already passed');
    if (old) this.db.prepare('UPDATE auto_schedules SET name=?, spec=?, job=?, paused=?, next_at=?, updated_at=? WHERE id=?').run(name, JSON.stringify(spec), JSON.stringify(job), Number(paused), next, now, old.id);
    else id = Number((this.db.prepare('INSERT INTO auto_schedules (name, spec, job, paused, next_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?) RETURNING id').get(name, JSON.stringify(spec), JSON.stringify(job), Number(paused), next, now, now) as any).id);
    return this.scheduleView(this.schedule(id!)!);
  }

  pauseSchedule(id: number, on: boolean) {
    const s = this.schedule(id);
    if (!s) throw err(404, 'no such schedule');
    // Coming back from a pause it waits for its next time; it doesn't make up a run that passed meanwhile.
    const next = on ? s.nextAt : nextRun(s.spec, this.env.now(), this.env.tz);
    this.db.prepare('UPDATE auto_schedules SET paused=?, next_at=?, updated_at=? WHERE id=?').run(Number(on), next, this.env.now(), id);
    return this.scheduleView(this.schedule(id)!);
  }

  deleteSchedule(id: number) {
    this.db.prepare("DELETE FROM auto_runs WHERE kind='schedule' AND ref_id=?").run(id);
    return Number(this.db.prepare('DELETE FROM auto_schedules WHERE id=?').run(id).changes) === 1;
  }

  /** The schedule's last started run, if that is still queued or being worked on. */
  private stillGoing(kind: 'schedule' | 'watcher', id: number): string {
    const r = this.db.prepare('SELECT task_id, chain_id FROM auto_runs WHERE kind=? AND ref_id=? AND (task_id IS NOT NULL OR chain_id IS NOT NULL) ORDER BY id DESC LIMIT 1').get(kind, id) as any;
    if (!r) return '';
    if (r.task_id != null) { const t = this.env.task(r.task_id); return t && LIVE.includes(t.status) ? `task #${t.id}` : ''; }
    const c = this.chain(r.chain_id);
    return c && c.state === 'running' ? `its chain, at step ${c.at + 1} of ${c.steps.length}` : '';
  }

  /** Start a schedule's run now. Never beside its previous run: that is skipped and noted (or, by hand, refused). */
  async runSchedule(id: number, by: 'clock' | 'hand', late = '') {
    const s = this.schedule(id);
    if (!s) throw err(404, 'no such schedule');
    const going = this.stillGoing('schedule', id);
    if (going) {
      if (by === 'hand') throw err(409, `its previous run (${going}) is still going`);
      this.addRun('schedule', id, { note: `Skipped: the previous run (${going}) was still going` });
      return null;
    }
    const origin: Origin = { kind: 'schedule', id, name: s.name };
    try {
      if ('template' in s.job) {
        const chain = await this.runTemplate(s.job.template, s.job.values, origin);
        this.addRun('schedule', id, { chain: chain.id, note: [by === 'hand' ? 'Run by hand' : '', late].filter(Boolean).join(' · ') });
        return { chainId: chain.id, taskId: chain.tasks[0] };
      }
      const task = await this.start(s.job, s.job.prompt, origin);
      this.addRun('schedule', id, { task: task.id, note: [by === 'hand' ? 'Run by hand' : '', late].filter(Boolean).join(' · ') });
      return { taskId: task.id };
    } catch (e: any) {
      if (by === 'hand') throw e?.code ? e : err(400, String(e?.message ?? e));
      this.addRun('schedule', id, { note: `Couldn't start: ${String(e?.message ?? e)}` });
      return null;
    }
  }

  private async tickSchedules() {
    const now = this.env.now(), tz = this.env.tz;
    for (const s of this.schedules()) {
      if (s.paused) continue;
      const d = due(s.nextAt, now);
      if (d === 'wait') continue;
      // Moved on before anything is awaited, and counted from now: one run at most, however long the daemon was off.
      this.db.prepare('UPDATE auto_schedules SET next_at=? WHERE id=?').run(nextRun(s.spec, now, tz), s.id);
      if (d === 'missed') { this.addRun('schedule', s.id, { note: `Skipped: switchboard was off when it was due (${whenText(s.nextAt!, now, tz)}) and for more than ${GRACE_SEC / 3600} hours after` }); continue; }
      await this.runSchedule(s.id, 'clock', now - s.nextAt! > 300 ? `Ran late: it was due ${whenText(s.nextAt!, now, tz)}, while switchboard was off` : '');
    }
  }

  private jobView(job: ScheduleJob) {
    if ('template' in job) { const t = this.template(job.template); return { ...job, what: t ? `Runs the chain "${t.name}"` : 'Its chain template was deleted' }; }
    return { ...job, what: first(job.prompt) };
  }

  scheduleView(s: NonNullable<ReturnType<Automations['schedule']>>) {
    const now = this.env.now(), tz = this.env.tz, summary = describe(s.spec);
    const state = s.paused ? 'paused' : s.nextAt == null ? 'finished' : 'active';
    const line = `${summary} · ${state === 'paused' ? 'paused' : state === 'finished' ? 'no more runs' : `next run ${whenText(s.nextAt!, now, tz)}`}`;
    return { id: s.id, name: s.name, spec: s.spec, job: this.jobView(s.job), paused: s.paused, nextAt: s.paused ? null : s.nextAt, state, summary, line, runs: this.history('schedule', s.id, 5) };
  }

  // --- chain templates -----------------------------------------------------------
  template(id: number) {
    const r = this.db.prepare('SELECT * FROM auto_templates WHERE id=?').get(id) as any;
    if (!r) return null;
    const steps = parse(r.steps, []) as Job[];
    return { id: r.id as number, name: r.name as string, steps, blanks: blanks(steps.map((s) => s.prompt)) };
  }
  templates() { return (this.db.prepare('SELECT id FROM auto_templates ORDER BY name COLLATE NOCASE').all() as any[]).map((r) => this.template(r.id)!); }

  private cleanSteps(raw: any): Job[] {
    const list = Array.isArray(raw) ? raw : [];
    if (!list.length) throw bad('a chain needs at least one step');
    if (list.length > 12) throw bad('a chain can have 12 steps at most');
    return list.map((s, i) => cleanJob(s, this.jobOpts(`step ${i + 1}`)));
  }

  saveTemplate(id: number | null, raw: any) {
    const now = this.env.now(), name = nameOf(raw, 'chain'), steps = JSON.stringify(this.cleanSteps(raw.steps));
    if (id != null) {
      if (Number(this.db.prepare('UPDATE auto_templates SET name=?, steps=?, updated_at=? WHERE id=?').run(name, steps, now, id).changes) !== 1) throw err(404, 'no such chain template');
    } else id = Number((this.db.prepare('INSERT INTO auto_templates (name, steps, created_at, updated_at) VALUES (?,?,?,?) RETURNING id').get(name, steps, now, now) as any).id);
    return this.template(id)!;
  }

  deleteTemplate(id: number) {
    const user = this.schedules().find((s) => 'template' in s.job && s.job.template === id);
    if (user) throw err(409, `the schedule "${user.name}" runs this chain: change or delete that first`);
    return Number(this.db.prepare('DELETE FROM auto_templates WHERE id=?').run(id).changes) === 1;
  }

  /** Run a template: its blanks filled in, its steps one after another. */
  async runTemplate(id: number, values: Record<string, string>, origin: Origin | null = null): Promise<Chain> {
    const t = this.template(id);
    if (!t) throw err(404, 'no such chain template');
    const given: Record<string, string> = {};
    for (const b of t.blanks) {
      const v = String(Object.entries(values ?? {}).find(([k]) => k.trim().toLowerCase() === b.toLowerCase())?.[1] ?? '').trim();
      if (!v) throw bad(`fill in "${b}"`);
      given[b] = v;
    }
    return this.startChain(t.name, t.steps.map((s) => ({ ...s, prompt: fill(s.prompt, given) })), origin);
  }

  // --- chains ------------------------------------------------------------------
  private chainRow(r: any): Chain {
    return { id: r.id, name: r.name, steps: parse(r.steps, []), tasks: parse(r.tasks, []), at: r.at, state: r.state, note: r.note ?? '', origin: parse(r.origin, null), createdAt: r.created_at, updatedAt: r.updated_at };
  }
  chain(id: number): Chain | null { const r = this.db.prepare('SELECT * FROM auto_chains WHERE id=?').get(id); return r ? this.chainRow(r) : null; }
  private openChains(): Chain[] { return (this.db.prepare("SELECT * FROM auto_chains WHERE state IN ('running','stopped') ORDER BY id").all() as any[]).map((r) => this.chainRow(r)); }
  private saveChain(c: Chain) {
    this.db.prepare('UPDATE auto_chains SET name=?, steps=?, tasks=?, at=?, state=?, note=?, updated_at=? WHERE id=?')
      .run(c.name, JSON.stringify(c.steps), JSON.stringify(c.tasks), c.at, c.state, c.note, this.env.now(), c.id);
  }
  private newChain(name: string, steps: Step[], tasks: (number | null)[], origin: Origin | null): Chain {
    const now = this.env.now();
    const r = this.db.prepare('INSERT INTO auto_chains (name, steps, tasks, at, state, note, origin, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id')
      .get(name, JSON.stringify(steps), JSON.stringify(tasks), 0, 'running', '', origin ? JSON.stringify(origin) : null, now, now) as any;
    return this.chain(Number(r.id))!;
  }

  /** Start a chain: its first step is queued now, each later one when the step before it ends well. */
  async startChain(name: string, steps: Job[], origin: Origin | null = null): Promise<Chain> {
    const c = this.newChain(name, steps, steps.map(() => null), origin);
    await this.startStep(c, 0);
    return this.chain(c.id)!;
  }

  /** Queue step i of a chain, with the step before it written into the prompt where it says {{previous}}
   *  (or under a heading at the end). */
  private async startStep(c: Chain, i: number) {
    this.starting.add(c.id);
    try {
      c.at = i; c.state = 'running'; c.note = ''; c.tasks[i] = null;
      this.saveChain(c);
      const step = c.steps[i], prevId = i > 0 ? c.tasks[i - 1] : null, prev = prevId != null ? this.env.task(prevId) : null;
      const prompt = i === 0 ? fill(step.prompt, { previous: '' })
        : insert(step.prompt, 'previous', prev ? previousText(prev, this.env.answer(prev.id)) : '(the step before left no result)', 'Result of the previous step');
      const origin = c.origin ?? { kind: 'chain' as const, id: c.id, name: c.name };
      let task: Task | null = null, why = '';
      try { task = await this.start(step, prompt, origin, ` · step ${i + 1} of ${c.steps.length}`, i > 0); } catch (e: any) { why = String(e?.message ?? e); }
      // The chain may have been stopped, or given another step, while the task was being queued.
      const now = this.chain(c.id);
      if (!now) return;
      if (task) now.tasks[i] = task.id;
      else if (now.state === 'running') { now.state = 'stopped'; now.note = `Step ${i + 1} couldn't start: ${why}`; }
      this.saveChain(now);
    } finally { this.starting.delete(c.id); }
  }

  /** A task's status as its chain sees it: on to the next step, stop here, or (a stopped step run again) carry on waiting. */
  private async advance(c: Chain, task: Task) {
    const o = stepOutcome(task.status), n = c.at + 1;
    if (o === 'go') {
      if (c.at >= c.steps.length - 1) { c.state = 'done'; c.note = ''; this.saveChain(c); return; }
      await this.startStep(c, c.at + 1);
    } else if (o === 'stop') {
      if (c.state === 'stopped') return;
      c.state = 'stopped';
      c.note = `Step ${n} ${task.status === 'cancelled' ? 'was stopped' : task.status === 'held' ? 'is held' : task.status === 'deploy_failed' ? 'merged, but its deploy failed' : 'failed'}`;
      this.saveChain(c);
      if (n < c.steps.length) this.env.notify(`switchboard chain stopped: ${c.name}`, `${c.note} (task #${task.id}). ${c.steps.length - n} step${c.steps.length - n === 1 ? '' : 's'} left.`);
    } else if (c.state === 'stopped') { c.state = 'running'; c.note = ''; this.saveChain(c); }
  }

  /** From the daemon's onStatus hook: a task changed status. */
  async onTask(task: Task) {
    for (const c of this.openChains()) if (!this.starting.has(c.id) && c.tasks[c.at] === task.id) await this.advance(c, task);
  }

  /** Every minute: catch anything the hook didn't see (a daemon restart, a task held by the stale-worker sweep). */
  private async tickChains() {
    const now = this.env.now();
    for (const c of this.openChains()) {
      if (this.starting.has(c.id)) continue;
      const cur = c.tasks[c.at];
      if (c.state === 'stopped') {
        if (now - c.updatedAt > 7 * 86400) { c.state = 'cancelled'; c.note = `${c.note || 'Stopped'}; left for a week, so it was closed`; this.saveChain(c); continue; }
        if (cur == null) continue; // a step that couldn't start waits for "Continue from here"
      }
      if (cur == null) { await this.startStep(c, c.at); continue; }
      const task = this.env.task(cur);
      if (!task) { if (c.state !== 'stopped') { c.state = 'stopped'; c.note = `Step ${c.at + 1}'s task was deleted`; this.saveChain(c); } continue; }
      await this.advance(c, task);
    }
  }

  /** "Continue from here": go on to the next step although this one didn't end well (or try a step that couldn't start again). */
  async continueChain(id: number) {
    const c = this.chain(id);
    if (!c) throw err(404, 'no such chain');
    if (c.state !== 'stopped' || this.starting.has(id)) throw err(409, 'this chain is not stopped');
    if (c.tasks[c.at] == null) await this.startStep(c, c.at);
    else if (c.at >= c.steps.length - 1) throw err(409, 'that was its last step: there is nothing left to continue with');
    else await this.startStep(c, c.at + 1);
    return this.chainView(this.chain(id)!);
  }

  /** "Stop": nothing more follows. A step that is running carries on by itself. */
  stopChain(id: number) {
    const c = this.chain(id);
    if (!c) throw err(404, 'no such chain');
    if (c.state === 'running' || c.state === 'stopped') { c.state = 'cancelled'; c.note = `Stopped by you at step ${c.at + 1} of ${c.steps.length}`; this.saveChain(c); }
    return this.chainView(c);
  }

  deleteChain(id: number) {
    const c = this.chain(id);
    if (!c) return false;
    if (c.state === 'running') throw err(409, 'this chain is still running: stop it first');
    this.db.prepare('DELETE FROM auto_chains WHERE id=?').run(id);
    return true;
  }

  /** "Then…" on a task: the request runs once that task has finished (now, if it already has), with its result.
   *  Said again on the last task of a chain, it adds a step to that chain. */
  async then(taskId: number, raw: any) {
    const task = this.env.task(taskId);
    if (!task) throw err(404, 'no such task');
    const same = task.repoMode === 'none' ? 'none' : task.repoMode === 'folder' ? `folder:${task.repo}` : task.repoMode === 'ask' ? '' : task.repo;
    const job = cleanJob({ ...raw, repo: raw?.repo === undefined || raw?.repo === 'same' ? same : raw.repo }, this.jobOpts('the next step'));
    const all = (this.db.prepare("SELECT * FROM auto_chains WHERE state IN ('running','stopped','done') ORDER BY id DESC LIMIT 200").all() as any[]).map((r) => this.chainRow(r));
    let c = all.find((x) => !this.starting.has(x.id) && x.at === x.steps.length - 1 && x.tasks[x.at] === taskId) ?? null;
    if (c) { c.steps.push(job); c.tasks.push(null); if (LIVE.includes(task.status)) c.state = 'running'; this.saveChain(c); }
    else {
      const adopted: Step = { adopted: true, prompt: task.prompt, repo: same, class: task.taskClass, vendor: task.vendorPin ?? '', model: task.modelPin ?? '', mode: task.mode };
      c = this.newChain(`After #${taskId}`, [adopted, job], [taskId, null], null);
    }
    if (!LIVE.includes(task.status)) await this.startStep(c, c.steps.length - 1);
    return this.chainView(this.chain(c.id)!);
  }

  /** Keep a chain's steps as a template, to run again. */
  templateFromChain(id: number, raw: any) {
    const c = this.chain(id);
    if (!c) throw err(404, 'no such chain');
    return this.saveTemplate(null, { name: String(raw?.name ?? '').trim() || c.name, steps: c.steps.map(({ adopted, ...job }) => job) });
  }

  chainView(c: Chain) {
    const steps = c.steps.map((s, i) => {
      const id = c.tasks[i] ?? null, t = id != null ? this.env.task(id) : null;
      const state = i < c.at ? 'done' : i > c.at ? (c.state === 'cancelled' || c.state === 'done' ? 'dropped' : 'waiting')
        : c.state === 'done' ? 'done' : c.state === 'running' ? (t && !LIVE.includes(t.status) ? 'done' : 'running') : 'stopped';
      return { n: i + 1, prompt: s.prompt, repo: s.repo, class: s.class, vendor: s.vendor, model: s.model, mode: s.mode, adopted: !!s.adopted, taskId: id, status: t ? t.status : id != null ? 'deleted' : null, state };
    });
    const line = c.state === 'done' ? `Finished: ${c.steps.length} step${c.steps.length === 1 ? '' : 's'}`
      : c.state === 'running' ? `Step ${c.at + 1} of ${c.steps.length} is ${steps[c.at].taskId == null ? 'starting' : steps[c.at].status === 'queued' ? 'queued' : 'running'}`
      : c.note || (c.state === 'stopped' ? 'Stopped' : 'Stopped by you');
    return { id: c.id, name: c.name, state: c.state, note: c.note, at: c.at, origin: c.origin, createdAt: c.createdAt, updatedAt: c.updatedAt, when: whenText(c.createdAt, this.env.now(), this.env.tz), steps, line,
      canContinue: c.state === 'stopped' && (c.tasks[c.at] == null || c.at < c.steps.length - 1) };
  }

  chains() {
    const rows = this.db.prepare("SELECT * FROM auto_chains WHERE state IN ('running','stopped') UNION SELECT * FROM (SELECT * FROM auto_chains WHERE state NOT IN ('running','stopped') ORDER BY id DESC LIMIT 20) ORDER BY id DESC").all() as any[];
    return rows.map((r) => this.chainView(this.chainRow(r)));
  }

  // --- watchers ----------------------------------------------------------------
  private watcherRow(r: any): Watcher {
    const st = { ...newWatchState(), pending: null, handedAt: null, checkNow: false, lastHost: '', trouble: '', ...parse(r.state, {}) } as WState;
    return { id: r.id, name: r.name, kind: r.kind, cfg: parse(r.cfg, {}), job: parse(r.job, null), paused: !!r.paused, state: st, createdAt: r.created_at, updatedAt: r.updated_at };
  }
  watcher(id: number) { const r = this.db.prepare('SELECT * FROM auto_watchers WHERE id=?').get(id); return r ? this.watcherRow(r) : null; }
  watchers() { return (this.db.prepare('SELECT * FROM auto_watchers ORDER BY id').all() as any[]).map((r) => this.watcherRow(r)); }
  private saveState(id: number, st: WState) { this.db.prepare('UPDATE auto_watchers SET state=? WHERE id=?').run(JSON.stringify(st), id); }

  saveWatcher(id: number | null, raw: any) {
    const now = this.env.now(), old = id != null ? this.watcher(id) : null;
    if (id != null && !old) throw err(404, 'no such watcher');
    const name = nameOf(raw, 'watcher'), kind = raw.kind === 'command' ? 'command' : 'url';
    const rules = { cooldownMin: int(raw.cooldownMin, 60, 0, 1440), dailyCap: int(raw.dailyCap, 3, 1, 20) };
    let cfg: UrlCfg | CmdCfg;
    if (kind === 'url') {
      let u: URL | null = null;
      try { u = new URL(String(raw.url ?? '').trim()); } catch {}
      if (!u || !/^https?:$/.test(u.protocol)) throw bad('give the address to check, starting with http:// or https://');
      cfg = { url: u.toString(), everyMin: int(raw.everyMin, 5, 1, 1440), failures: int(raw.failures, 3, 1, 20), contains: String(raw.contains ?? '').slice(0, 200),
        timeoutSec: int(raw.timeoutSec, 15, 1, 120), failFrom: Number(raw.failFrom) === 400 ? 400 : 500, ...rules };
    } else {
      const repo = String(raw.repo ?? '').trim();
      if (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.includes('..')) throw bad('pick the project the command runs in');
      if (this.env.denied(repo)) throw bad(`${repo} is closed to switchboard tasks (config/repos.json)`);
      if (raw.everyMin != null && raw.everyMin !== '' && Number(raw.everyMin) < MIN_COMMAND_EVERY_MIN) throw bad(`a command can be checked every ${MIN_COMMAND_EVERY_MIN} minutes at most`);
      const host = /^[\w.-]{1,64}$/.test(String(raw.host ?? '')) ? String(raw.host) : '';
      cfg = { repo, command: String(raw.command ?? '').trim().slice(0, 1000), host, everyMin: int(raw.everyMin, 30, MIN_COMMAND_EVERY_MIN, 1440), failures: int(raw.failures, 1, 1, 5),
        timeoutMin: int(raw.timeoutMin, 10, 1, 60), ...rules };
    }
    const job = cleanJob(raw.job, this.jobOpts('a watcher'));
    const paused = raw.paused === true || raw.paused === 1;
    if (old) {
      // What it has seen so far stands, unless it now checks something else.
      const state = old.kind === kind && (kind === 'url' ? old.cfg.url === (cfg as UrlCfg).url : old.cfg.repo === (cfg as CmdCfg).repo && old.cfg.command === (cfg as CmdCfg).command)
        ? { ...old.state, pending: null } : { ...newWatchState(), pending: null, handedAt: null, checkNow: false, lastHost: '', trouble: '' };
      this.db.prepare('UPDATE auto_watchers SET name=?, kind=?, cfg=?, job=?, paused=?, state=?, updated_at=? WHERE id=?').run(name, kind, JSON.stringify(cfg), JSON.stringify(job), Number(paused), JSON.stringify(state), now, old.id);
    } else {
      id = Number((this.db.prepare('INSERT INTO auto_watchers (name, kind, cfg, job, paused, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?) RETURNING id')
        .get(name, kind, JSON.stringify(cfg), JSON.stringify(job), Number(paused), JSON.stringify({ ...newWatchState(), pending: null, handedAt: null, checkNow: false, lastHost: '', trouble: '' }), now, now) as any).id);
    }
    return this.watcherView(this.watcher(id!)!);
  }

  pauseWatcher(id: number, on: boolean) {
    if (Number(this.db.prepare('UPDATE auto_watchers SET paused=?, updated_at=? WHERE id=?').run(Number(on), this.env.now(), id).changes) !== 1) throw err(404, 'no such watcher');
    return this.watcherView(this.watcher(id)!);
  }

  deleteWatcher(id: number) {
    this.db.prepare("DELETE FROM auto_runs WHERE kind='watcher' AND ref_id=?").run(id);
    return Number(this.db.prepare('DELETE FROM auto_watchers WHERE id=?').run(id).changes) === 1;
  }

  /** One check's result: move the watcher's state on, and queue its fix task if this is what trips it. */
  async applyCheck(id: number, check: { ok: boolean; evidence: string }) {
    const w = this.watcher(id);
    if (!w) return;
    const now = this.env.now(), going = this.stillGoing('watcher', id);
    const { state, action } = watchStep(w.state, check, w.cfg, now, !!going);
    const st: WState = { ...w.state, ...state, trouble: '' };
    this.saveState(id, st);
    if (action.do === 'recover') {
      const last = this.db.prepare("SELECT task_id FROM auto_runs WHERE kind='watcher' AND ref_id=? AND task_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as any;
      const mins = st.trippedAt ? Math.max(1, Math.round((now - st.trippedAt) / 60)) : 0;
      this.addRun('watcher', id, { note: `Recovered: the check passes again${mins ? ` (${mins >= 120 ? `${Math.round(mins / 60)} hours` : `${mins} min`} after it broke)` : ''}` });
      if (last?.task_id != null && this.env.task(last.task_id)) this.env.note(last.task_id, `Watcher "${w.name}": the check passes again`);
    } else if (action.do === 'hold') {
      if (action.first) this.addRun('watcher', id, { note: `Broke, but no fix task was started: ${action.why}` });
    } else if (action.do === 'trip') {
      try {
        const task = await this.start(w.job, insert(w.job.prompt, 'evidence', check.evidence.slice(0, 6000), 'What the check found'), { kind: 'watcher', id, name: w.name }, '', true);
        this.addRun('watcher', id, { task: task.id, note: `Broke: ${first(check.evidence)}` });
        this.env.notify(`switchboard watcher: ${w.name} broke`, `${first(check.evidence, 160)}. Fix task #${task.id} is queued.`);
      } catch (e: any) {
        // The task it is owed is asked for again at the next failing check; said once in the history.
        const why = `the fix task couldn't start (${String(e?.message ?? e)})`;
        const cur = this.watcher(id);
        if (cur) this.saveState(id, { ...cur.state, owed: true, heldBack: why, lastTaskAt: w.state.lastTaskAt, taskTimes: w.state.taskTimes });
        if (w.state.heldBack !== why) this.addRun('watcher', id, { note: `Broke, but ${why}` });
      }
    }
  }

  private async checkUrl(w: Watcher) {
    if (this.checking.has(w.id)) return;
    this.checking.add(w.id);
    try {
      const cfg = w.cfg as UrlCfg;
      let r: { status?: number; body?: string; error?: string };
      try {
        const res = await this.env.fetch(cfg.url, { redirect: 'follow', signal: AbortSignal.timeout(cfg.timeoutSec * 1000), headers: { 'user-agent': 'switchboard-watcher' } });
        const need = !!cfg.contains || res.status >= cfg.failFrom;
        const body = need ? (await res.text()).slice(0, 1 << 20) : (res.body?.cancel().catch(() => {}), '');
        r = { status: res.status, body };
      } catch (e: any) {
        r = { error: e?.name === 'TimeoutError' || e?.name === 'AbortError' ? `no answer within ${cfg.timeoutSec} seconds` : String(e?.cause?.code ?? e?.cause?.message ?? e?.message ?? e) };
      }
      await this.applyCheck(w.id, urlVerdict(r, cfg));
    } finally { this.checking.delete(w.id); }
  }

  private tickWatchers() {
    const now = this.env.now();
    for (const w of this.watchers()) {
      if (w.paused || w.kind !== 'url') continue;
      // Half a minute of slack: the tick itself is a minute apart, give or take.
      if (w.state.lastCheckAt != null && now - w.state.lastCheckAt < w.cfg.everyMin * 60 - 30) continue;
      this.checkUrl(w).catch((e) => console.error('automation: url check:', e));
    }
  }

  /** "Check now". A URL is asked at once; a command goes to a worker at its next check-in (a few seconds). */
  async checkNow(id: number) {
    const w = this.watcher(id);
    if (!w) throw err(404, 'no such watcher');
    if (w.kind === 'url') { await this.checkUrl(w); return { ...this.watcherView(this.watcher(id)!), asked: 'done' }; }
    this.saveState(id, { ...w.state, checkNow: true });
    return { ...this.watcherView(this.watcher(id)!), asked: 'queued' };
  }

  /** A worker checked in: hand it one command check that is due, if it has the repo and no task is at work there.
   *  One check per Mac at a time, each no more often than the watcher says. */
  heartbeat(body: any, reply: Record<string, any>) {
    const host = String(body?.host ?? ''), repos = new Set<string>(Array.isArray(body?.repos) ? body.repos : []);
    // A Mac that has no room for a task (busy, loaded, short of memory) is not given a check to run either.
    if (!host || body?.room === false) return;
    const now = this.env.now(), ws = this.watchers().filter((w) => w.kind === 'command');
    const lost = (w: Watcher) => now - w.state.pending!.at > w.cfg.timeoutMin * 60 + 120;
    for (const w of ws) if (w.state.pending && lost(w)) {
      w.state = { ...w.state, pending: null, trouble: `No result came back from ${w.state.pending.host} for the last check` };
      this.saveState(w.id, w.state);
    }
    if (ws.some((w) => w.state.pending?.host === host)) return;
    const busy = new Set(this.env.activeRepos());
    if (reply.task?.repo) busy.add(reply.task.repo);
    for (const w of ws) {
      const st = w.state, cfg = w.cfg as CmdCfg;
      if (w.paused || st.pending || (cfg.host && cfg.host !== host) || !repos.has(cfg.repo) || busy.has(cfg.repo)) continue;
      if (!st.checkNow && st.handedAt != null && now - st.handedAt < cfg.everyMin * 60) continue;
      const token = randomBytes(8).toString('hex');
      this.saveState(w.id, { ...st, pending: { token, host, at: now }, handedAt: now, checkNow: false, lastHost: host });
      reply.checks = [{ id: w.id, token, repo: cfg.repo, command: cfg.command, timeoutSec: cfg.timeoutMin * 60 }];
      return;
    }
  }

  /** A worker's answer to a command check. */
  async checkResult(id: number, b: any) {
    const w = this.watcher(id);
    if (!w || !w.state.pending || w.state.pending.token !== String(b?.token ?? '')) return { ok: false };
    const host = w.state.pending.host;
    if (b.skipped) {
      // Not run, so not counted as a check: it is tried again in five minutes rather than a whole interval on.
      const again = Math.min(w.state.handedAt ?? 0, this.env.now() - w.cfg.everyMin * 60 + 300);
      this.saveState(id, { ...w.state, pending: null, handedAt: again, trouble: `Not run on ${host}: ${String(b.skipped).slice(0, 200)}` });
      return { ok: true };
    }
    this.saveState(id, { ...w.state, pending: null });
    const code = Number(b.code), cmd = String(b.command ?? w.cfg.command ?? '').slice(0, 300) || 'the check';
    const tail = String(b.out ?? '').slice(-3000).trim();
    await this.applyCheck(id, code === 0 ? { ok: true, evidence: `\`${cmd}\` passed on ${host}` }
      : { ok: false, evidence: `\`${cmd}\` ${b.timedOut ? `didn't finish within ${w.cfg.timeoutMin} minutes` : `exited with ${Number.isFinite(code) ? code : 'an error'}`} in ${w.cfg.repo} on ${host}${tail ? `. The end of its output:\n\n${tail}` : ''}` });
    return { ok: true };
  }

  watcherView(w: Watcher) {
    const c = w.cfg, every = (n: number) => (n === 1 ? 'every minute' : n % 60 === 0 ? (n === 60 ? 'every hour' : `every ${n / 60} hours`) : `every ${n} minutes`);
    const summary = w.kind === 'url'
      ? `Checks ${c.url} ${every(c.everyMin)} · acts after ${c.failures === 1 ? 'one failed check' : `${c.failures} failed checks in a row`}`
      : `Runs ${c.command ? `\`${first(c.command, 80)}\`` : "the project's tests"} in ${c.repo} ${every(c.everyMin)}${c.host ? ` on ${c.host}` : ''}`;
    const st = w.state;
    const status = w.paused ? 'paused' : st.status;
    const { pending, taskTimes, ...shown } = st;
    const now = this.env.now(), tz = this.env.tz, checked = st.lastCheckAt != null ? ` · last checked ${whenText(st.lastCheckAt, now, tz)}` : '';
    const line = (w.paused ? 'Paused' : st.status === 'unknown' ? (w.kind === 'command' ? 'Not checked yet: waiting for a Mac with this project to be free' : 'Not checked yet')
      : st.status === 'ok' ? `Passing${checked}`
      : st.status === 'failing' ? `Failing: ${st.fails} of ${c.failures} checks in a row${checked}`
      : `Broken since ${whenText(st.trippedAt ?? now, now, tz)}${st.heldBack ? ` · no fix task yet: ${st.heldBack}` : ''}${checked}`)
      + (st.trouble && !w.paused ? ` · ${st.trouble}` : '');
    return { id: w.id, name: w.name, kind: w.kind, ...c, job: { ...w.job, what: first(w.job.prompt) }, paused: w.paused, status, summary, line,
      state: { ...shown, checking: !!pending || this.checking.has(w.id), tasksToday: taskTimes.filter((t) => this.env.now() - t < 86400).length },
      runs: this.history('watcher', w.id, 5) };
  }

  // --- everything, for the page --------------------------------------------------
  list() {
    const now = this.env.now(), tz = this.env.tz;
    return { now, tz, tzLabel: zoneLabel(tz, now), graceHours: GRACE_SEC / 3600,
      schedules: this.schedules().map((s) => this.scheduleView(s)), templates: this.templates(), chains: this.chains(),
      watchers: this.watchers().map((w) => this.watcherView(w)), origins: this.origins() };
  }

  /** The minute tick: due schedules, chains to move on, URLs to check. Also run once just after the daemon starts,
   *  which is when a run missed while it was off is made up. */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.tickSchedules();
      await this.tickChains();
      this.tickWatchers();
      this.db.prepare('DELETE FROM auto_origins WHERE task_id NOT IN (SELECT id FROM tasks)').run();
    } finally { this.ticking = false; }
  }
}

// --- the feature: routes and hooks -------------------------------------------------
let engine: Automations | null = null;

function envOf(ctx: Ctx): Env {
  return {
    db: ctx.db, now: ctx.now, tz: process.env.SB_TZ || localZone(),
    submit: (body) => ctx.submit(body),
    task: (id) => ctx.tasks.get(id),
    answer: (id) => (ctx.db.prepare("SELECT text FROM events WHERE task_id=? AND kind='result' ORDER BY id DESC LIMIT 1").get(id) as any)?.text ?? null,
    note: (id, text) => ctx.tasks.addEvent(id, 'info', text, ctx.now()),
    activeRepos: () => ctx.tasks.active().map((t) => t.repo).filter(Boolean),
    classes: () => Object.keys(ctx.routing().routes ?? {}),
    denied: (repo) => !!repoRule(ctx.repos(), repo).deny,
    notify: ctx.notify,
    fetch: (...a) => fetch(...a),
  };
}

async function handle(ctx: Ctx, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const p = url.pathname, a = engine;
  if (!a || (p !== '/api/automations' && !p.startsWith('/api/automations/'))) return false;
  const send = (body: any, code = 200) => { ctx.send(res, code, body); return true; };
  const m = req.method ?? 'GET';
  try {
    if (p === '/api/automations') return m === 'GET' ? send(a.list()) : false;
    const [, kind, idText, action] = /^\/api\/automations\/(schedules|templates|chains|watchers|checks)(?:\/(\w+))?(?:\/(\w+))?$/.exec(p) ?? [];
    if (!kind) return false;
    const id = idText && /^\d+$/.test(idText) ? Number(idText) : null;
    const body = m === 'GET' ? {} : await ctx.json(req);
    const write = m === 'POST' || m === 'PUT' || m === 'PATCH';
    const del = (m === 'DELETE' && !action) || (m === 'POST' && action === 'delete');

    if (kind === 'checks') return id != null && action === 'result' && m === 'POST' ? send(await a.checkResult(id, body)) : false;

    if (kind === 'schedules') {
      if (!idText) return m === 'POST' ? send(a.saveSchedule(null, body)) : false;
      if (id == null) return false;
      if (m === 'GET' && !action) { const s = a.schedule(id); return s ? send(a.scheduleView(s)) : send({ error: 'no such schedule' }, 404); }
      if (m === 'GET' && action === 'history') return send({ runs: a.history('schedule', id, 50) });
      if (del) return send({ ok: a.deleteSchedule(id) });
      if (write && !action) return send(a.saveSchedule(id, body));
      if (m === 'POST' && action === 'pause') return send(a.pauseSchedule(id, body.on !== false));
      if (m === 'POST' && action === 'run') { const r = await a.runSchedule(id, 'hand'); return send({ ...r, schedule: a.scheduleView(a.schedule(id)!) }); }
      return false;
    }
    if (kind === 'templates') {
      if (!idText) return m === 'POST' ? send(a.saveTemplate(null, body)) : false;
      if (id == null) return false;
      if (del) return send({ ok: a.deleteTemplate(id) });
      if (write && !action) return send(a.saveTemplate(id, body));
      if (m === 'POST' && action === 'run') return send(a.chainView(await a.runTemplate(id, body.values ?? {})));
      return false;
    }
    if (kind === 'chains') {
      // An ad hoc chain, started now; or "Then…" on a task.
      if (!idText) {
        if (m !== 'POST') return false;
        const steps = (Array.isArray(body.steps) ? body.steps : []).slice(0, 13).map((s: any, i: number) => cleanJob(s, { classes: a.env.classes(), denied: a.env.denied, what: `step ${i + 1}` }));
        if (!steps.length) throw bad('a chain needs at least one step');
        if (steps.length > 12) throw bad('a chain can have 12 steps at most');
        return send(a.chainView(await a.startChain(String(body.name ?? '').trim().slice(0, 80) || first(steps[0].prompt, 60), steps)));
      }
      if (idText === 'then') return m === 'POST' ? send(await a.then(Number(body.taskId), body)) : false;
      if (id == null) return false;
      if (m === 'GET' && !action) { const c = a.chain(id); return c ? send(a.chainView(c)) : send({ error: 'no such chain' }, 404); }
      if (del) return send({ ok: a.deleteChain(id) });
      if (m === 'POST' && action === 'continue') return send(await a.continueChain(id));
      if (m === 'POST' && action === 'stop') return send(a.stopChain(id));
      if (m === 'POST' && action === 'template') return send(a.templateFromChain(id, body));
      return false;
    }
    // watchers
    if (!idText) return m === 'POST' ? send(a.saveWatcher(null, body)) : false;
    if (id == null) return false;
    if (m === 'GET' && !action) { const w = a.watcher(id); return w ? send(a.watcherView(w)) : send({ error: 'no such watcher' }, 404); }
    if (m === 'GET' && action === 'history') return send({ runs: a.history('watcher', id, 50) });
    if (del) return send({ ok: a.deleteWatcher(id) });
    if (write && !action) return send(a.saveWatcher(id, body));
    if (m === 'POST' && action === 'pause') return send(a.pauseWatcher(id, body.on !== false));
    if (m === 'POST' && action === 'check') return send(await a.checkNow(id));
    return false;
  } catch (e: any) {
    if (e instanceof SyntaxError) return send({ error: 'bad json' }, 400);
    if (e?.code === 400 || e?.code === 404 || e?.code === 409) return send({ error: e.message }, e.code);
    throw e;
  }
}

export const automation: Feature = {
  name: 'automation',
  init(ctx) {
    engine = new Automations(envOf(ctx));
    // Soon after start: runs that came due while the daemon was off (within the grace period) happen now, once.
    setTimeout(() => engine?.tick().catch((e) => console.error('automation:', e)), 3000).unref();
  },
  handle,
  tick: () => engine?.tick(),
  onStatus(_ctx, task) { engine?.onTask(task).catch((e) => console.error('automation: chain:', e)); },
  onCheckin(_ctx, body, reply) { engine?.heartbeat(body, reply); },
  // Its prompt may hold what a watcher found or an earlier step wrote, so the worker never takes it for the user's own words.
  onPlan(ctx, task, _d, more) { if (ctx.db.prepare('SELECT 1 FROM auto_origins WHERE task_id=?').get(task.id)) more.composed = true; },
};
