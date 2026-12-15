// The parts of Automations that are plain arithmetic: when a schedule runs next, what a schedule reads as in
// words, filling the blanks in a prompt, and a watcher's trip / quiet / recover rules. No database, no clock of
// its own: every function is handed the time, so the tests can move it.
import { MODES, asMode } from '../session.ts';
import { modeFor, type AskedMode } from '../mode.ts';

export const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });

// --- wall-clock time in a named zone -------------------------------------------
// Schedules are kept as wall-clock rules ("weekdays at 9:00") in the daemon Mac's time zone, so the hour stays
// put when the clocks change.

export interface Wall { y: number; mo: number; d: number; h: number; mi: number; s: number; dow: number }

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    fmts.set(tz, f);
  }
  return f;
}

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** "America/New_York (EST)": the zone and what it is called right now. */
export function zoneLabel(tz: string, t: number): string {
  try {
    const short = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(t * 1000)).find((p) => p.type === 'timeZoneName')?.value;
    return short && short !== tz ? `${tz.replace(/_/g, ' ')} (${short})` : tz;
  } catch { return tz; }
}

/** The calendar date and clock time an instant (epoch seconds) has in a zone. */
export function wallOf(t: number, tz: string): Wall {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(new Date(t * 1000))) p[x.type] = x.value;
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), s: Number(p.second), dow: DOW.indexOf(p.weekday) };
}

const offsetAt = (t: number, tz: string) => { const w = wallOf(t, tz); return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) / 1000 - t; };

/** The instant a wall-clock time names in a zone. A time the clocks skip (02:30 on the night they go forward)
 *  becomes the same distance past the jump (03:30); a time that happens twice is its first occurrence. */
export function epochOf(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi) / 1000;
  const offs = [...new Set([offsetAt(guess - 86400, tz), offsetAt(guess + 86400, tz)])];
  const hits = offs.map((o) => guess - o).filter((t) => { const w = wallOf(t, tz); return w.d === new Date(guess * 1000).getUTCDate() && w.h === h && w.mi === mi; });
  return hits.length ? Math.min(...hits) : guess - offs[0];
}

const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
/** A calendar date some days on, normalised (the 32nd becomes the 1st of the next month). */
const addDays = (y: number, mo: number, d: number, n: number) => { const x = new Date(Date.UTC(y, mo - 1, d + n)); return { y: x.getUTCFullYear(), mo: x.getUTCMonth() + 1, d: x.getUTCDate(), dow: x.getUTCDay() }; };

// --- schedules ---------------------------------------------------------------

/** every: each n minutes or hours, counted from the last run. daily / weekly / monthly: at a clock time.
 *  once: one date and time ("2026-12-24T09:00", local to the daemon's Mac). */
export type Spec =
  | { type: 'every'; n: number; unit: 'minutes' | 'hours' }
  | { type: 'daily'; time: string }
  | { type: 'weekly'; days: number[]; time: string }
  | { type: 'monthly'; day: number; time: string }
  | { type: 'once'; at: string };

export const MIN_EVERY_MIN = 5;
/** A run missed while the daemon was off still happens, once, if the daemon is back within this long. */
export const GRACE_SEC = 6 * 3600;

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const hm = (time: string) => { const m = TIME_RE.exec(time)!; return { h: Number(m[1]), mi: Number(m[2]) }; };
const ONCE_RE = /^(\d{4})-(\d{2})-(\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)/;

/** A schedule as a client sent it, checked. Throws (400) with a sentence the form can show. */
export function cleanSpec(raw: any): Spec {
  const type = String(raw?.type ?? '');
  const time = () => { const t = String(raw.time ?? ''); if (!TIME_RE.test(t)) throw bad('pick a time of day'); const x = hm(t); return `${String(x.h).padStart(2, '0')}:${String(x.mi).padStart(2, '0')}`; };
  if (type === 'every') {
    const unit = raw.unit === 'hours' ? 'hours' : 'minutes', n = Math.round(Number(raw.n));
    if (!(n >= 1)) throw bad('say how often it should run');
    if (unit === 'minutes' && n < MIN_EVERY_MIN) throw bad(`the shortest interval is ${MIN_EVERY_MIN} minutes`);
    if (n > (unit === 'hours' ? 24 * 60 : 60 * 24 * 60)) throw bad('that interval is too long: use a monthly schedule instead');
    return { type, n, unit };
  }
  if (type === 'daily') return { type, time: time() };
  if (type === 'weekly') {
    const days = [...new Set((Array.isArray(raw.days) ? raw.days : []).map(Number).filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6))].sort() as number[];
    if (!days.length) throw bad('pick at least one day of the week');
    return { type, days, time: time() };
  }
  if (type === 'monthly') {
    const day = Math.round(Number(raw.day));
    if (!(day >= 1 && day <= 31)) throw bad('pick a day of the month, 1 to 31');
    return { type, day, time: time() };
  }
  if (type === 'once') {
    const m = ONCE_RE.exec(String(raw.at ?? ''));
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[3]) < 1 || Number(m[3]) > daysIn(Number(m[1]), Number(m[2]))) throw bad('pick a date and a time');
    return { type, at: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}` };
  }
  throw bad('pick how often it should run');
}

/** The first run strictly after `after` (epoch seconds), or null when there is none (a one-off in the past). */
export function nextRun(spec: Spec, after: number, tz: string): number | null {
  if (spec.type === 'every') return after + spec.n * (spec.unit === 'hours' ? 3600 : 60);
  if (spec.type === 'once') {
    const m = ONCE_RE.exec(spec.at)!;
    const t = epochOf(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), tz);
    return t > after ? t : null;
  }
  const { h, mi } = hm(spec.time), w = wallOf(after, tz);
  if (spec.type === 'monthly') {
    for (let k = 0; k < 14; k++) {
      const y = w.y + Math.floor((w.mo - 1 + k) / 12), mo = (w.mo - 1 + k) % 12 + 1;
      const t = epochOf(y, mo, Math.min(spec.day, daysIn(y, mo)), h, mi, tz); // the 31st means the last day of a shorter month
      if (t > after) return t;
    }
    return null;
  }
  for (let k = 0; k < 9; k++) {
    const day = addDays(w.y, w.mo, w.d, k);
    if (spec.type === 'weekly' && !spec.days.includes(day.dow)) continue;
    const t = epochOf(day.y, day.mo, day.d, h, mi, tz);
    if (t > after) return t;
  }
  return null;
}

/** What to do with a schedule whose time has come: run it, or (the daemon was off for longer than the grace
 *  period) let that run go. Either way the next run is counted from now, so a long outage never leaves a backlog. */
export function due(nextAt: number | null, now: number, grace = GRACE_SEC): 'wait' | 'run' | 'missed' {
  if (nextAt == null || now < nextAt) return 'wait';
  return now - nextAt <= grace ? 'run' : 'missed';
}

/** "9:00 AM" */
export function clockText(h: number, mi: number): string {
  return `${h % 12 === 0 ? 12 : h % 12}:${String(mi).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
const listOf = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** A schedule in words: "Every weekday at 9:00 AM". Never cron syntax. */
export function describe(spec: Spec): string {
  if (spec.type === 'every') return spec.n === 1 ? `Every ${spec.unit === 'hours' ? 'hour' : 'minute'}` : `Every ${spec.n} ${spec.unit}`;
  if (spec.type === 'once') {
    const m = ONCE_RE.exec(spec.at)!;
    return `Once, on ${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]} at ${clockText(Number(m[4]), Number(m[5]))}`;
  }
  const at = (() => { const { h, mi } = hm(spec.time); return clockText(h, mi); })();
  if (spec.type === 'daily') return `Every day at ${at}`;
  if (spec.type === 'monthly') return `On the ${ordinal(spec.day)} of each month at ${at}${spec.day > 28 ? ' (or the last day of a shorter month)' : ''}`;
  const d = spec.days.join('');
  if (d === '0123456') return `Every day at ${at}`;
  if (d === '12345') return `Every weekday at ${at}`;
  if (d === '06') return `Every Saturday and Sunday at ${at}`;
  // Monday first, as people say a week.
  const days = [...spec.days].sort((a, b) => (a + 6) % 7 - (b + 6) % 7);
  return `Every ${listOf(days.map((x) => (days.length === 1 ? DAY_NAMES[x] : DOW[x])))} at ${at}`;
}

/** When, in the daemon's zone and relative to now: "today 2:30 PM", "tomorrow 9:00 AM", "Mon 9:00 AM", "14 Dec 9:00 AM". */
export function whenText(t: number, now: number, tz: string): string {
  const a = wallOf(t, tz), n = wallOf(now, tz);
  const days = Math.round((Date.UTC(a.y, a.mo - 1, a.d) - Date.UTC(n.y, n.mo - 1, n.d)) / 86400000);
  const at = clockText(a.h, a.mi);
  if (days === 0) return `today ${at}`;
  if (days === 1) return `tomorrow ${at}`;
  if (days === -1) return `yesterday ${at}`;
  if (days > 1 && days < 7) return `${DOW[a.dow]} ${at}`;
  return `${a.d} ${MONTHS[a.mo - 1]}${a.y !== n.y ? ` ${a.y}` : ''} ${at}`;
}

// --- the request an automation runs ---------------------------------------------

/** A saved request: the same choices the composer offers. repo '' = Auto, 'none' = no repo; class, vendor '' = Auto. */
export interface Job { prompt: string; repo: string; class: string; vendor: string; model: string; mode: AskedMode }

export function cleanJob(raw: any, o: { classes: string[]; denied: (repo: string) => boolean; what?: string }): Job {
  const prompt = String(raw?.prompt ?? '').trim().slice(0, 20000);
  if (!prompt) throw bad(`${o.what ?? 'it'} needs a request: say what should get done`);
  let repo = String(raw?.repo ?? '').trim();
  if (repo === 'auto') repo = '';
  if (/^folder:[\w.-]+$/.test(repo)) { /* a whole topic folder, read-only */ }
  else if (repo && repo !== 'none') {
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.includes('..')) throw bad('the project must be a folder under ~/projects, like sites/website');
    if (o.denied(repo)) throw bad(`${repo} is closed to switchboard tasks (config/repos.json)`);
  }
  const cls = String(raw?.class ?? '');
  const vendor = /^\w{1,32}$/.test(String(raw?.vendor ?? '')) ? String(raw.vendor) : '';
  const model = vendor && /^[\w.:\/-]{1,80}$/.test(String(raw?.model ?? '')) ? String(raw.model) : '';
  return { prompt, repo, class: o.classes.includes(cls) ? cls : '', vendor, model, mode: raw?.mode === 'smart' ? 'smart' : MODES.includes(raw?.mode) ? asMode(raw.mode) : 'auto' };
}

/** What POST /api/tasks takes for a job, with its prompt as given. The default mode goes by what was saved, never by what
 *  was put into it since; outside: the prompt carries text the user didn't write (a check's output, an agent's answer),
 *  so it keeps its sandbox. */
export function taskBody(job: Job, prompt: string, outside = false): Record<string, unknown> {
  const mode = job.mode === 'smart' ? (outside ? 'auto' : modeFor(job.prompt).mode) : job.mode;
  return { repo: job.repo, prompt, class: job.class || undefined, vendor: job.vendor || undefined, model: job.model || undefined, mode, automation: true };
}

// --- blanks ------------------------------------------------------------------
// {{name}} in a prompt is a blank. Two names are filled by switchboard itself: {{previous}} (the step before,
// in a chain) and {{evidence}} (what a watcher's check found). The rest are asked for when a template is run.

const BLANK = /\{\{\s*([A-Za-z][\w -]{0,39}?)\s*\}\}/g;
export const RESERVED = ['previous', 'evidence'];
const keyOf = (name: string) => name.trim().toLowerCase();

/** The blanks a person fills in, in the order they first appear. */
export function blanks(prompts: string[]): string[] {
  const out: string[] = [];
  for (const p of prompts) for (const m of p.matchAll(BLANK)) {
    if (!RESERVED.includes(keyOf(m[1])) && !out.some((x) => keyOf(x) === keyOf(m[1]))) out.push(m[1].trim());
  }
  return out;
}

/** Put values in the blanks they name (case and spacing don't matter). A blank with no value is left as written. */
export function fill(prompt: string, values: Record<string, string>): string {
  const byKey = new Map(Object.entries(values).map(([k, v]) => [keyOf(k), String(v)]));
  return prompt.replace(BLANK, (all, name) => byKey.get(keyOf(name)) ?? all);
}

/** Put a text where the prompt says {{name}}; with no such blank, add it at the end under a heading. */
export function insert(prompt: string, name: string, text: string, heading: string): string {
  let found = false;
  const out = prompt.replace(BLANK, (all, n) => (keyOf(n) === name ? (found = true, text) : all));
  return found ? out : `${prompt.trimEnd()}\n\n## ${heading}\n\n${text}`;
}

const STATUS_WORDS: Record<string, string> = {
  merged: 'merged', deployed: 'merged and deployed', deploy_failed: 'merged, but the deploy failed', pr_open: 'a pull request is open (not merged)',
  done_local: 'committed on a local branch (not pushed)', answered: 'answered', no_changes: 'finished without changing anything',
  failed: 'failed', cancelled: 'stopped by the user', held: 'held',
};

/** What the next step of a chain is told about the one before: how it ended (branch, PR or merge) and what the agent said. */
export function previousText(t: { id: number; status: string; repo: string; branch: string | null; url: string | null; result: string | null }, answer: string | null): string {
  const state = [`Task #${t.id}${t.repo ? ` in ${t.repo}` : ''}: ${STATUS_WORDS[t.status] ?? t.status.replace(/_/g, ' ')}.`];
  if (t.branch) state.push(`Branch: ${t.branch}.`);
  if (t.url) state.push(/^https?:/.test(t.url) ? `Pull request: ${t.url}` : `Merged as commit ${t.url}.`);
  const said = (answer ?? '').trim(), result = (t.result ?? '').trim();
  const body = [said, result && !said.includes(result.slice(0, 200)) ? result : ''].filter(Boolean).join('\n\n');
  return `${state.join(' ')}${body ? `\n\n${body.slice(0, 8000)}` : ''}`;
}

// --- chains ------------------------------------------------------------------

const GOOD = ['merged', 'deployed', 'done_local', 'answered', 'no_changes', 'pr_open'];
const STOPS = ['failed', 'cancelled', 'held', 'deploy_failed'];
/** What a step's task means for its chain: carry on, stop here, or keep waiting. */
export function stepOutcome(status: string): 'go' | 'stop' | 'wait' {
  return GOOD.includes(status) ? 'go' : STOPS.includes(status) ? 'stop' : 'wait';
}
export const LIVE = ['queued', 'running', 'testing', 'reviewing', 'merging', 'deploying'];

// --- watchers ----------------------------------------------------------------

/** unknown: not checked yet. ok: the last check passed. failing: failing, but not yet often enough to act.
 *  tripped: it broke; quiet until a check passes again. */
export interface WatchState {
  status: 'unknown' | 'ok' | 'failing' | 'tripped';
  /** Failed checks in a row. */
  fails: number;
  lastCheckAt: number | null;
  evidence: string;
  trippedAt: number | null;
  /** When it last queued a fix task, and each time it did in the past day. */
  lastTaskAt: number | null;
  taskTimes: number[];
  /** Tripped, but its fix task was held back (cooldown, daily cap, or the last fix still running): it is owed one. */
  owed: boolean;
  /** Why the task was held back, for the page. */
  heldBack: string;
}
export const newWatchState = (): WatchState => ({ status: 'unknown', fails: 0, lastCheckAt: null, evidence: '', trippedAt: null, lastTaskAt: null, taskTimes: [], owed: false, heldBack: '' });

export interface WatchRules { failures: number; cooldownMin: number; dailyCap: number }
export type WatchAction = { do: 'none' } | { do: 'trip' } | { do: 'hold'; why: string; first: boolean } | { do: 'recover' };

/** One check's result applied to a watcher. Trips after `failures` failed checks in a row and asks for one fix
 *  task; then stays quiet for the rest of that outage. A task is held back during the cooldown after the last
 *  one, past the daily cap, or while the last fix is still running (`busy`), and is asked for once that clears
 *  if the check still fails. A passing check ends the outage. */
export function watchStep(prev: WatchState, check: { ok: boolean; evidence: string }, rules: WatchRules, now: number, busy = false): { state: WatchState; action: WatchAction } {
  const s: WatchState = { ...prev, lastCheckAt: now, evidence: check.evidence.slice(0, 6000), taskTimes: prev.taskTimes.filter((t) => now - t < 86400) };
  if (check.ok) {
    const was = prev.status === 'tripped';
    return { state: { ...s, status: 'ok', fails: 0, owed: false, heldBack: '', trippedAt: was ? prev.trippedAt : null }, action: was ? { do: 'recover' } : { do: 'none' } };
  }
  s.fails = prev.fails + 1;
  const tripping = prev.status !== 'tripped' && s.fails >= Math.max(1, rules.failures);
  if (!tripping && !(prev.status === 'tripped' && prev.owed)) {
    if (prev.status !== 'tripped') s.status = 'failing';
    return { state: s, action: { do: 'none' } };
  }
  if (tripping) { s.status = 'tripped'; s.trippedAt = now; }
  const why = busy ? 'the last fix task is still running'
    : s.lastTaskAt != null && now - s.lastTaskAt < rules.cooldownMin * 60 ? `it started a fix task less than ${rules.cooldownMin} minutes ago`
    : s.taskTimes.length >= Math.max(1, rules.dailyCap) ? `it already started ${s.taskTimes.length} fix tasks in the past day`
    : '';
  if (why) return { state: { ...s, owed: true, heldBack: why }, action: { do: 'hold', why, first: tripping || prev.heldBack !== why } };
  return { state: { ...s, owed: false, heldBack: '', lastTaskAt: now, taskTimes: [...s.taskTimes, now] }, action: { do: 'trip' } };
}

/** Whether a URL's answer counts as up. failFrom: the first status that counts as down (500 by default). */
export function urlVerdict(r: { status?: number; body?: string; error?: string }, cfg: { url: string; contains?: string; failFrom?: number }): { ok: boolean; evidence: string } {
  if (r.error || r.status == null) return { ok: false, evidence: `${cfg.url} didn't answer: ${r.error ?? 'no response'}` };
  if (r.status >= (cfg.failFrom ?? 500)) return { ok: false, evidence: `${cfg.url} answered HTTP ${r.status}${r.body ? `\n\n${r.body.slice(0, 1500)}` : ''}` };
  if (cfg.contains && !(r.body ?? '').includes(cfg.contains)) return { ok: false, evidence: `${cfg.url} answered HTTP ${r.status}, but the page doesn't contain "${cfg.contains}"${r.body ? `\n\nIt starts:\n${r.body.slice(0, 800)}` : ''}` };
  return { ok: true, evidence: `HTTP ${r.status}` };
}

export const MIN_COMMAND_EVERY_MIN = 10;
