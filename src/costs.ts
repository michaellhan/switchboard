// Learns how much of each quota window a task of a given class uses on each vendor, from the quota readings
// before and after the task, and lets the router avoid starting a task on a vendor that would run out midway.
import type { DatabaseSync } from 'node:sqlite';
import { accountOf, MAIN, type Snapshot } from './pace.ts';

const START_FRESH = 15 * 60; // a start reading older than this says too little about the start
const SETTLE_WITHIN = 30 * 60; // give up on a run whose end reading hasn't come in by then
const MIN_SAMPLES = 3;

export interface CostRow { cls: string; vendor: string; role: string; window: string; pct: number; n: number }

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export class Costs {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS cost_runs (
        task_id INTEGER PRIMARY KEY, cls TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
        vendors TEXT, start_snap TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS cost_samples (
        task_id INTEGER NOT NULL, cls TEXT NOT NULL, vendor TEXT NOT NULL, role TEXT NOT NULL, window TEXT NOT NULL,
        delta REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (task_id, vendor, window));
    `);
  }

  /** The task started running: remember every vendor's latest readings, for the account of each vendor the task
   *  uses (accounts: vendor -> account; the main one otherwise). A retry starts a new measurement. */
  start(taskId: number, cls: string, snaps: Snapshot[], now: number, accounts: Record<string, string> = {}) {
    this.db.prepare('DELETE FROM cost_runs WHERE task_id=? AND finished IS NOT NULL').run(taskId);
    const s: Record<string, any> = {};
    for (const x of snaps) if (now - x.observedAt <= START_FRESH && accountOf(x) === (accounts[x.vendor] ?? MAIN)) s[`${x.vendor}.${x.window}`] = { used: x.usedPct, resetsAt: x.resetsAt, at: x.observedAt };
    if (Object.keys(accounts).length) s._accounts = accounts;
    this.db.prepare('INSERT OR IGNORE INTO cost_runs (task_id, cls, started, start_snap) VALUES (?,?,?,?)').run(taskId, cls, now, JSON.stringify(s));
  }

  /** The task finished; vendors maps each vendor it used to 'impl' or 'review'. */
  finish(taskId: number, vendors: Record<string, string>, now: number) {
    this.db.prepare('UPDATE cost_runs SET finished=?, vendors=? WHERE task_id=? AND finished IS NULL').run(now, JSON.stringify(vendors), taskId);
  }

  /** Turn finished runs into samples once a reading taken after the finish arrives. */
  settle(snaps: Snapshot[], now: number): number {
    let n = 0;
    const runs = this.db.prepare('SELECT * FROM cost_runs WHERE finished IS NOT NULL AND done=0').all() as any[];
    for (const r of runs) {
      const vendors: Record<string, string> = JSON.parse(r.vendors ?? '{}');
      const start = JSON.parse(r.start_snap);
      let waiting = false;
      for (const [vendor, role] of Object.entries(vendors)) {
        // Another task using the same vendor at the same time would blur the reading.
        const overlap = (this.db.prepare(`SELECT vendors FROM cost_runs WHERE task_id != ? AND started < ? AND COALESCE(finished, ?) > ?`)
          .all(r.task_id, r.finished, now, r.started) as any[]).some((o) => o.vendors == null || vendor in JSON.parse(o.vendors));
        if (overlap) continue;
        for (const x of snaps.filter((s) => s.vendor === vendor && accountOf(s) === (start._accounts?.[vendor] ?? MAIN))) {
          const key = `${x.vendor}.${x.window}`;
          const s0 = start[key];
          if (!s0) continue;
          if (x.observedAt < r.finished) { waiting = true; continue; }
          if ((s0.resetsAt ?? 0) !== (x.resetsAt ?? 0) && Math.abs((s0.resetsAt ?? 0) - (x.resetsAt ?? 0)) > 120) continue; // window reset mid-task
          this.db.prepare('INSERT OR IGNORE INTO cost_samples VALUES (?,?,?,?,?,?,?)').run(r.task_id, r.cls, vendor, role, x.window, Math.max(0, x.usedPct - s0.used), now);
          n++;
        }
      }
      if (!waiting || now - r.finished > SETTLE_WITHIN) this.db.prepare('UPDATE cost_runs SET done=1 WHERE task_id=?').run(r.task_id);
    }
    return n;
  }

  /** Typical percentage points of each window ("vendor.window") one task of this class uses, when known. */
  estimate(cls: string, vendor: string, role = 'impl'): Record<string, number> {
    const out: Record<string, number> = {};
    const rows = this.db.prepare('SELECT window, delta FROM cost_samples WHERE cls=? AND vendor=? AND role=? ORDER BY at DESC LIMIT 200').all(cls, vendor, role) as any[];
    const by = new Map<string, number[]>();
    for (const r of rows) { if (!by.has(r.window)) by.set(r.window, []); const a = by.get(r.window)!; if (a.length < 15) a.push(r.delta); }
    for (const [w, xs] of by) if (xs.length >= MIN_SAMPLES) out[`${vendor}.${w}`] = median(xs);
    return out;
  }

  table(): CostRow[] {
    const rows = this.db.prepare('SELECT cls, vendor, role, window, delta FROM cost_samples ORDER BY at DESC').all() as any[];
    const by = new Map<string, number[]>();
    for (const r of rows) { const k = [r.cls, r.vendor, r.role, r.window].join('|'); if (!by.has(k)) by.set(k, []); const a = by.get(k)!; if (a.length < 15) a.push(r.delta); }
    return [...by].map(([k, xs]) => { const [cls, vendor, role, window] = k.split('|'); return { cls, vendor, role, window, pct: Number(median(xs).toFixed(1)), n: xs.length }; })
      .sort((a, b) => a.cls.localeCompare(b.cls) || a.vendor.localeCompare(b.vendor) || a.window.localeCompare(b.window));
  }
}
