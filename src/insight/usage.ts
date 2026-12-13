// Usage history: what the tasks of the last N days added up to, by day, by agent, by project and by kind of task.
// Everything is counted on the day its task was made (local time), so the rows of one answer add up.
//
// What the tasks table can and cannot say: a task's status, project, kind and the agent that did the work are
// exact. Its time and tokens are one total for every run (the work, the second opinion, a handoff), so they
// cannot be split by agent after the fact. From the day this was added the worker reports each run on its own
// (insight_runs); whatever a task used before that, or outside a reported run, is shown as "not split by agent".
import type { DatabaseSync } from 'node:sqlite';

/** Finished the way the user wanted. */
export const OK = ['merged', 'deployed', 'answered', 'done_local'];
/** Did not: stopped, held at a limit, failed, or merged with a deploy that failed. */
export const BAD = ['failed', 'held', 'cancelled', 'deploy_failed'];
const ENDED = new Set([...OK, ...BAD, 'pr_open', 'no_changes']);
/** Below this many finished tasks a rate says nothing; the row is marked thin. */
export const MIN_N = 5;
/** Two agents are only compared in words when each has at least this many. */
export const COMPARE_N = 8;

const VENDOR_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const KIND_NAMES: Record<string, string> = { quick_edit: 'Quick edit', long_build: 'Long build', ui: 'UI', ui_browser: 'UI with a browser', ios: 'iOS' };
export const kindName = (k: string) => KIND_NAMES[k] ?? (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');
/** "quick edits", "reviews", "UI tasks": how a kind reads in the middle of a sentence. */
const kindPlural = (k: string) => {
  const n = kindName(k);
  const low = /^(UI|iOS)/.test(n) ? n : n.charAt(0).toLowerCase() + n.slice(1);
  if (/(edit|build|review|feature)$/.test(low)) return `${low}s`;
  return `${low} tasks`;
};

export interface RunRow { task: number; vendor: string; model?: string; role?: string; ok?: boolean; limited?: boolean; secs?: number; tokensIn?: number; tokensOut?: number; usd?: number }

export function initUsage(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS insight_runs (
      id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, vendor TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'work', ok INTEGER NOT NULL DEFAULT 1, limited INTEGER NOT NULL DEFAULT 0,
      secs REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, usd REAL NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS insight_runs_task ON insight_runs(task_id);
  `);
}

const num = (v: unknown, max = 1e12) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : 0; };
const ROLES = ['work', 'review', 'learn'];

/** One agent run, as the worker reports it. Returns false when the row makes no sense. */
export function addRun(db: DatabaseSync, r: RunRow, now: number): boolean {
  const vendor = String(r.vendor ?? '');
  if (!Number.isInteger(r.task) || !/^[a-z]\w{0,30}$/.test(vendor)) return false;
  db.prepare('INSERT INTO insight_runs (task_id, at, vendor, model, role, ok, limited, secs, tokens_in, tokens_out, usd) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(r.task, now, vendor, String(r.model ?? '').slice(0, 120), ROLES.includes(String(r.role)) ? String(r.role) : 'work', r.ok === false ? 0 : 1, r.limited ? 1 : 0,
      num(r.secs, 1e7), Math.round(num(r.tokensIn)), Math.round(num(r.tokensOut)), num(r.usd, 1e6));
  return true;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const pad = (n: number) => String(n).padStart(2, '0');
/** The local calendar day of a time, as YYYY-MM-DD. */
export const dayOf = (t: number) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const startOfDay = (t: number) => { const d = new Date(t * 1000); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000); };
/** The days of the range, oldest first, ending today. */
export function dayList(now: number, days: number): string[] {
  const out: string[] = [];
  const d = new Date(now * 1000);
  d.setHours(12, 0, 0, 0); // noon: adding days never slips over a clock change
  for (let i = days - 1; i >= 0; i--) { const x = new Date(d); x.setDate(d.getDate() - i); out.push(dayOf(x.getTime() / 1000)); }
  return out;
}

interface Tally { tasks: number; ok: number; bad: number; times: number[]; secs: number; tokensIn: number; tokensOut: number; usd: number }
const tally = (): Tally => ({ tasks: 0, ok: 0, bad: 0, times: [], secs: 0, tokensIn: 0, tokensOut: 0, usd: 0 });
const round = (n: number, p = 1) => Math.round(n * 10 ** p) / 10 ** p;
const rate = (ok: number, bad: number) => (ok + bad ? round(ok / (ok + bad), 3) : null);
const sums = (t: Tally) => ({
  tasks: t.tasks, ok: t.ok, bad: t.bad, other: t.tasks - t.ok - t.bad, rate: rate(t.ok, t.bad), medianSecs: roundOrNull(median(t.times)),
  secs: round(t.secs), tokensIn: t.tokensIn, tokensOut: t.tokensOut, usd: round(t.usd, 4),
});
const roundOrNull = (n: number | null) => (n == null ? null : round(n));

export interface Takeaway { kind: string; type: 'faster' | 'better'; vendor: string; other: string; text: string }

export function took(s: number): string {
  s = Math.round(s);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${round(s / 3600)} h`;
}

/** Sentences the numbers can carry: only where two agents each did enough of one kind, and the gap is wide. */
export function takeaways(best: { kind: string; rows: { vendor: string; n: number; ok: number; rate: number | null; medianSecs: number | null; timed: number }[] }[], name: (v: string) => string): Takeaway[] {
  const out: Takeaway[] = [];
  for (const b of best) {
    const rows = b.rows.filter((r) => r.n >= COMPARE_N);
    if (rows.length < 2) continue;
    const what = kindPlural(b.kind);
    const timed = rows.filter((r) => r.medianSecs != null && r.timed >= COMPARE_N).sort((a, c) => a.medianSecs! - c.medianSecs!);
    if (timed.length >= 2 && timed[0].medianSecs! <= 0.75 * timed[1].medianSecs!) {
      const [a, c] = timed;
      out.push({ kind: b.kind, type: 'faster', vendor: a.vendor, other: c.vendor,
        text: timed.length === 2
          ? `${name(a.vendor)} finishes ${what} faster than ${name(c.vendor)}: about ${took(a.medianSecs!)} against ${took(c.medianSecs!)}.`
          : `${name(a.vendor)} finishes ${what} fastest: about ${took(a.medianSecs!)}, against ${took(c.medianSecs!)} for ${name(c.vendor)}, the next fastest.` });
    }
    const byRate = [...rows].sort((a, c) => (c.rate ?? 0) - (a.rate ?? 0));
    const [a, c] = byRate;
    const pa = a.rate ?? 0, pc = c.rate ?? 0;
    if (pa - pc >= 0.15) {
      // Two-proportion z: the gap has to be more than the scatter of counts this small.
      const p = (a.ok + c.ok) / (a.n + c.n);
      const se = Math.sqrt(p * (1 - p) * (1 / a.n + 1 / c.n));
      if (se > 0 && (pa - pc) / se >= 1.5) {
        out.push({ kind: b.kind, type: 'better', vendor: a.vendor, other: c.vendor,
          text: `${name(a.vendor)}'s ${what} succeed more often than ${name(c.vendor)}'s: ${Math.round(pa * 100)}% of ${a.n} against ${Math.round(pc * 100)}% of ${c.n}.` });
      }
    }
  }
  return out;
}

export function usage(db: DatabaseSync, o: { days?: number; now: number; names?: Record<string, string> }) {
  const days = Math.min(366, Math.max(1, Math.round(Number(o.days) || 30)));
  const list = dayList(o.now, days);
  const from = startOfDay(o.now) - (days - 1) * 86400 - 7200; // a little early: the day check below is the real edge
  const inRange = new Set(list);
  const name = (v: string) => o.names?.[v] ?? VENDOR_NAMES[v] ?? v;

  const tasks = (db.prepare('SELECT id, created_at, repo, task_class, status, vendor, secs, tokens_in, tokens_out, usd FROM tasks WHERE created_at >= ? ORDER BY id').all(from) as any[])
    .filter((t) => inRange.has(dayOf(t.created_at)));
  const ids = new Set<number>(tasks.map((t) => t.id));

  // Time to finish: from the moment a worker picked the task up to the first time it stopped.
  const picked = new Map<number, number>(), ended = new Map<number, number>();
  for (const e of db.prepare("SELECT e.task_id, e.at, e.kind, e.text FROM events e JOIN tasks t ON t.id = e.task_id WHERE t.created_at >= ? AND e.kind IN ('route','status') ORDER BY e.id").all(from) as any[]) {
    if (!ids.has(e.task_id)) continue;
    if (e.kind === 'route') { if (!picked.has(e.task_id)) picked.set(e.task_id, e.at); }
    else if (picked.has(e.task_id) && !ended.has(e.task_id) && ENDED.has(e.text)) ended.set(e.task_id, e.at);
  }

  // The runs the worker reported for these tasks, by agent.
  const runs = new Map<number, { secs: number; tokensIn: number; tokensOut: number }>();
  const byVendorRuns = new Map<string, { secs: number; tokensIn: number; tokensOut: number; reviews: number }>();
  const daily = new Map<string, { tasks: Record<string, number>; secs: Record<string, number> }>(list.map((d) => [d, { tasks: {}, secs: {} }]));
  const created = new Map<number, number>(tasks.map((t) => [t.id, t.created_at]));
  for (const r of db.prepare('SELECT r.task_id, r.vendor, r.role, r.secs, r.tokens_in, r.tokens_out FROM insight_runs r JOIN tasks t ON t.id = r.task_id WHERE t.created_at >= ?').all(from) as any[]) {
    if (!ids.has(r.task_id)) continue;
    const a = runs.get(r.task_id) ?? { secs: 0, tokensIn: 0, tokensOut: 0 };
    a.secs += r.secs; a.tokensIn += r.tokens_in; a.tokensOut += r.tokens_out;
    runs.set(r.task_id, a);
    const v = byVendorRuns.get(r.vendor) ?? { secs: 0, tokensIn: 0, tokensOut: 0, reviews: 0 };
    v.secs += r.secs; v.tokensIn += r.tokens_in; v.tokensOut += r.tokens_out; if (r.role === 'review') v.reviews++;
    byVendorRuns.set(r.vendor, v);
    const d = daily.get(dayOf(created.get(r.task_id)!))!;
    d.secs[r.vendor] = (d.secs[r.vendor] ?? 0) + r.secs;
  }

  const total = tally();
  const vendors = new Map<string, Tally>(), projects = new Map<string, Tally>();
  const kinds = new Map<string, Map<string, Tally>>();
  const unsplit = { secs: 0, tokensIn: 0, tokensOut: 0 };
  const at = <K>(m: Map<K, Tally>, k: K) => { let t = m.get(k); if (!t) m.set(k, (t = tally())); return t; };
  for (const t of tasks) {
    const ok = OK.includes(t.status), bad = BAD.includes(t.status);
    const time = ok && picked.has(t.id) && ended.has(t.id) ? Math.max(0, ended.get(t.id)! - picked.get(t.id)!) : null;
    const rows = [total, at(projects, t.repo ?? '')];
    if (t.vendor) rows.push(at(vendors, t.vendor), at(kinds.get(t.task_class) ?? kinds.set(t.task_class, new Map()).get(t.task_class)!, t.vendor));
    for (const x of rows) {
      x.tasks++; if (ok) x.ok++; if (bad) x.bad++; if (time != null) x.times.push(time);
    }
    for (const x of [total, at(projects, t.repo ?? '')]) { x.secs += t.secs ?? 0; x.tokensIn += t.tokens_in ?? 0; x.tokensOut += t.tokens_out ?? 0; }
    at(projects, t.repo ?? '').usd += t.usd ?? 0;
    const day = daily.get(dayOf(t.created_at))!;
    const who = t.vendor ?? 'none';
    day.tasks[who] = (day.tasks[who] ?? 0) + 1;
    // What this task used that no reported run accounts for.
    const got = runs.get(t.id) ?? { secs: 0, tokensIn: 0, tokensOut: 0 };
    const left = { secs: Math.max(0, (t.secs ?? 0) - got.secs), tokensIn: Math.max(0, (t.tokens_in ?? 0) - got.tokensIn), tokensOut: Math.max(0, (t.tokens_out ?? 0) - got.tokensOut) };
    if (left.secs > 0.5) { unsplit.secs += left.secs; day.secs.unsplit = (day.secs.unsplit ?? 0) + left.secs; }
    unsplit.tokensIn += left.tokensIn; unsplit.tokensOut += left.tokensOut;
  }

  // Paid spend comes from the ledger (dated when it was paid): it is exact per agent, and covers old tasks too.
  const paid = new Map<string, number>();
  const to = startOfDay(o.now) + 86400 + 7200;
  for (const s of db.prepare('SELECT at, vendor, usd FROM spend WHERE at >= ? AND at < ?').all(from, to) as any[]) {
    if (!inRange.has(dayOf(s.at))) continue;
    paid.set(s.vendor, (paid.get(s.vendor) ?? 0) + s.usd);
    total.usd += s.usd;
  }

  const vendorIds = [...new Set([...vendors.keys(), ...byVendorRuns.keys(), ...paid.keys()])];
  const order = (v: string) => { const i = ['claude', 'codex', 'agy'].indexOf(v); return i < 0 ? 9 : i; };
  vendorIds.sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const best = [...kinds.entries()].map(([kind, m]) => ({
    kind, name: kindName(kind),
    rows: [...m.entries()].map(([vendor, t]) => ({ vendor, name: name(vendor), n: t.ok + t.bad, ok: t.ok, rate: rate(t.ok, t.bad), medianSecs: roundOrNull(median(t.times)), timed: t.times.length, thin: t.ok + t.bad < MIN_N }))
      .filter((r) => r.n > 0).sort((a, b) => order(a.vendor) - order(b.vendor) || a.vendor.localeCompare(b.vendor)),
  })).filter((b) => b.rows.length).sort((a, b) => b.rows.reduce((s, r) => s + r.n, 0) - a.rows.reduce((s, r) => s + r.n, 0));

  const since = (db.prepare('SELECT MIN(at) AS at FROM insight_runs').get() as any)?.at ?? null;
  return {
    days, from: list[0], to: list[list.length - 1], now: o.now, since, minN: MIN_N,
    totals: sums(total),
    daily: list.map((day) => {
      const d = daily.get(day)!;
      return { day, tasks: d.tasks, secs: Object.fromEntries(Object.entries(d.secs).map(([k, v]) => [k, round(v)])) };
    }),
    vendors: vendorIds.map((v) => {
      const t = vendors.get(v) ?? tally(), r = byVendorRuns.get(v);
      return { vendor: v, name: name(v), ...sums(t), secs: round(r?.secs ?? 0), tokensIn: r?.tokensIn ?? 0, tokensOut: r?.tokensOut ?? 0, usd: round(paid.get(v) ?? 0, 4), reviews: r?.reviews ?? 0 };
    }),
    unsplit: { secs: round(unsplit.secs), tokensIn: unsplit.tokensIn, tokensOut: unsplit.tokensOut },
    projects: [...projects.entries()].map(([repo, t]) => ({ repo, ...sums(t) })).sort((a, b) => b.tasks - a.tasks || a.repo.localeCompare(b.repo)),
    best,
    takeaways: takeaways(best, name),
  };
}
