import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks, type Task } from '../src/tasks.ts';
import {
  epochOf, wallOf, nextRun, due, describe, whenText, cleanSpec, cleanJob, blanks, fill, insert, previousText, stepOutcome,
  watchStep, newWatchState, urlVerdict, zoneLabel, GRACE_SEC, type Spec, type WatchState,
} from '../src/features/automation-lib.ts';
import { Automations, type Env } from '../src/features/automation.ts';
import { checkRunner, type CheckResult } from '../src/features/automation-check.ts';

const NY = 'America/New_York';
/** An instant from a New York wall-clock time. */
const ny = (y: number, mo: number, d: number, h = 0, mi = 0) => epochOf(y, mo, d, h, mi, NY);
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;
const at = (t: number | null) => { const w = wallOf(t!, NY); return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')} ${String(w.h).padStart(2, '0')}:${String(w.mi).padStart(2, '0')}`; };

// --- schedule maths ------------------------------------------------------------

test('automation: wall-clock times map to instants in the zone, summer and winter', () => {
  assert.equal(ny(2026, 1, 15, 9, 0), utc(2026, 1, 15, 14, 0)); // EST, UTC-5
  assert.equal(ny(2026, 7, 15, 9, 0), utc(2026, 7, 15, 13, 0)); // EDT, UTC-4
  assert.deepEqual(wallOf(utc(2026, 7, 15, 13, 0), NY), { y: 2026, mo: 7, d: 15, h: 9, mi: 0, s: 0, dow: 3 });
  assert.equal(epochOf(2026, 3, 1, 0, 0, 'UTC'), utc(2026, 3, 1));
  assert.equal(zoneLabel(NY, utc(2026, 1, 15)), 'America/New York (EST)');
});

test('automation: next run for each kind of schedule', () => {
  const mon = ny(2026, 12, 14, 8, 0); // a Monday
  assert.equal(wallOf(mon, NY).dow, 1);
  assert.equal(nextRun({ type: 'every', n: 30, unit: 'minutes' }, mon, NY), mon + 1800);
  assert.equal(nextRun({ type: 'every', n: 2, unit: 'hours' }, mon, NY), mon + 7200);
  assert.equal(at(nextRun({ type: 'daily', time: '09:00' }, mon, NY)), '2026-12-14 09:00');
  assert.equal(at(nextRun({ type: 'daily', time: '07:30' }, mon, NY)), '2026-12-15 07:30');
  // Exactly at its time, the next run is the day after: never the same instant twice.
  assert.equal(at(nextRun({ type: 'daily', time: '08:00' }, mon, NY)), '2026-12-15 08:00');
  assert.equal(at(nextRun({ type: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }, ny(2026, 12, 18, 10, 0), NY)), '2026-12-21 09:00'); // Friday 10:00 → Monday
  assert.equal(at(nextRun({ type: 'weekly', days: [0, 6], time: '18:15' }, mon, NY)), '2026-12-19 18:15');
  assert.equal(at(nextRun({ type: 'weekly', days: [1], time: '07:00' }, mon, NY)), '2026-12-21 07:00'); // this Monday's has passed
  assert.equal(at(nextRun({ type: 'monthly', day: 1, time: '06:00' }, mon, NY)), '2027-01-01 06:00');
  assert.equal(at(nextRun({ type: 'monthly', day: 20, time: '06:00' }, mon, NY)), '2026-12-20 06:00');
  // The 31st means the last day of a shorter month; February in a leap year and not.
  assert.equal(at(nextRun({ type: 'monthly', day: 31, time: '12:00' }, ny(2027, 2, 1), NY)), '2027-02-28 12:00');
  assert.equal(at(nextRun({ type: 'monthly', day: 31, time: '12:00' }, ny(2028, 2, 1), NY)), '2028-02-29 12:00');
  assert.equal(at(nextRun({ type: 'monthly', day: 31, time: '12:00' }, ny(2027, 4, 30, 13, 0), NY)), '2027-05-31 12:00');
  assert.equal(at(nextRun({ type: 'once', at: '2026-12-24T09:00' }, mon, NY)), '2026-12-24 09:00');
  assert.equal(nextRun({ type: 'once', at: '2026-12-24T09:00' }, ny(2026, 12, 24, 9, 0), NY), null);
  assert.equal(nextRun({ type: 'once', at: '2026-12-01T09:00' }, mon, NY), null);
});

test('automation: the hour stays put when the clocks change', () => {
  // Spring forward: 8 March 2026, 02:00 → 03:00 in New York. A 23-hour day.
  const sat = ny(2026, 3, 7, 9, 0), sun = nextRun({ type: 'daily', time: '09:00' }, sat, NY)!;
  assert.equal(at(sun), '2026-03-08 09:00');
  assert.equal(sun - sat, 23 * 3600);
  // 02:30 doesn't exist that night: it runs the same distance past the jump, once.
  const gap = nextRun({ type: 'daily', time: '02:30' }, ny(2026, 3, 7, 12, 0), NY)!;
  assert.equal(at(gap), '2026-03-08 03:30');
  assert.equal(gap, utc(2026, 3, 8, 7, 30));
  assert.equal(at(nextRun({ type: 'daily', time: '02:30' }, gap, NY)), '2026-03-09 02:30');
  // Fall back: 1 November 2026, 02:00 → 01:00. A 25-hour day; 01:30 happens twice and runs the first time only.
  const before = ny(2026, 10, 31, 9, 0), after = nextRun({ type: 'daily', time: '09:00' }, before, NY)!;
  assert.equal(at(after), '2026-11-01 09:00');
  assert.equal(after - before, 25 * 3600);
  const twice = nextRun({ type: 'daily', time: '01:30' }, ny(2026, 10, 31, 12, 0), NY)!;
  assert.equal(twice, utc(2026, 11, 1, 5, 30)); // 01:30 EDT, the first of the two
  assert.equal(at(nextRun({ type: 'daily', time: '01:30' }, twice, NY)), '2026-11-02 01:30');
  assert.equal(at(nextRun({ type: 'daily', time: '01:30' }, twice + 3600, NY)), '2026-11-02 01:30'); // the second 01:30 doesn't run it again
  // A weekly schedule across the change keeps its clock time too.
  assert.equal(at(nextRun({ type: 'weekly', days: [1], time: '09:00' }, ny(2026, 3, 2, 9, 0), NY)), '2026-03-09 09:00');
  // Zones on the other side of the world and of UTC.
  assert.equal(nextRun({ type: 'daily', time: '09:00' }, utc(2026, 6, 1, 0, 0), 'Asia/Tokyo'), utc(2026, 6, 2, 0, 0));
  assert.equal(nextRun({ type: 'daily', time: '09:00' }, utc(2026, 6, 1, 0, 0), 'Europe/London'), utc(2026, 6, 1, 8, 0));
});

test('automation: a missed run happens once within the grace period and is dropped after it', () => {
  const t = ny(2026, 12, 14, 9, 0);
  assert.equal(due(t, t - 1), 'wait');
  assert.equal(due(null, t), 'wait');
  assert.equal(due(t, t), 'run');
  assert.equal(due(t, t + GRACE_SEC), 'run');
  assert.equal(due(t, t + GRACE_SEC + 1), 'missed');
  assert.equal(GRACE_SEC, 6 * 3600);
});

test('automation: schedules read as sentences, never cron', () => {
  assert.equal(describe({ type: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }), 'Every weekday at 9:00 AM');
  assert.equal(describe({ type: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '00:05' }), 'Every day at 12:05 AM');
  assert.equal(describe({ type: 'weekly', days: [0, 3, 1], time: '13:30' }), 'Every Mon, Wed and Sun at 1:30 PM');
  assert.equal(describe({ type: 'weekly', days: [2], time: '12:00' }), 'Every Tuesday at 12:00 PM');
  assert.equal(describe({ type: 'daily', time: '23:59' }), 'Every day at 11:59 PM');
  assert.equal(describe({ type: 'every', n: 30, unit: 'minutes' }), 'Every 30 minutes');
  assert.equal(describe({ type: 'every', n: 1, unit: 'hours' }), 'Every hour');
  assert.equal(describe({ type: 'monthly', day: 1, time: '08:00' }), 'On the 1st of each month at 8:00 AM');
  assert.equal(describe({ type: 'monthly', day: 22, time: '08:00' }), 'On the 22nd of each month at 8:00 AM');
  assert.equal(describe({ type: 'monthly', day: 31, time: '08:00' }), 'On the 31st of each month at 8:00 AM (or the last day of a shorter month)');
  assert.equal(describe({ type: 'once', at: '2026-12-24T09:00' }), 'Once, on 24 Dec 2026 at 9:00 AM');
  const now = ny(2026, 12, 14, 8, 0);
  assert.equal(whenText(ny(2026, 12, 14, 9, 0), now, NY), 'today 9:00 AM');
  assert.equal(whenText(ny(2026, 12, 15, 9, 0), now, NY), 'tomorrow 9:00 AM');
  assert.equal(whenText(ny(2026, 12, 13, 21, 0), now, NY), 'yesterday 9:00 PM');
  assert.equal(whenText(ny(2026, 12, 18, 9, 0), now, NY), 'Fri 9:00 AM');
  assert.equal(whenText(ny(2027, 1, 1, 6, 0), now, NY), '1 Jan 2027 6:00 AM');
});

test('automation: a schedule and a request are checked before they are saved', () => {
  assert.deepEqual(cleanSpec({ type: 'weekly', days: [5, '1', 1, 9], time: '9:05' }), { type: 'weekly', days: [1, 5], time: '09:05' });
  assert.deepEqual(cleanSpec({ type: 'once', at: '2026-12-24 09:00:00' }), { type: 'once', at: '2026-12-24T09:00' });
  for (const raw of [{}, { type: 'cron', expr: '* * * * *' }, { type: 'every', n: 2, unit: 'minutes' }, { type: 'daily', time: '25:00' }, { type: 'weekly', days: [], time: '09:00' },
    { type: 'monthly', day: 32, time: '09:00' }, { type: 'once', at: '2026-02-30T09:00' }]) {
    assert.throws(() => cleanSpec(raw), (e: any) => e.code === 400, JSON.stringify(raw));
  }
  const o = { classes: ['bugfix', 'chore'], denied: (r: string) => r === 'bots/secret' };
  assert.deepEqual(cleanJob({ prompt: ' tidy up ', repo: 'auto', class: 'chore', vendor: 'codex', model: 'gpt-5', mode: 'auto' }, o),
    { prompt: 'tidy up', repo: '', class: 'chore', vendor: 'codex', model: 'gpt-5', mode: 'auto' });
  assert.deepEqual(cleanJob({ prompt: 'x', repo: 'none', class: 'nope', model: 'orphan' }, o), { prompt: 'x', repo: 'none', class: '', vendor: '', model: '', mode: 'auto' });
  assert.throws(() => cleanJob({ prompt: '' }, o), (e: any) => e.code === 400);
  assert.throws(() => cleanJob({ prompt: 'x', repo: 'bots/secret' }, o), /closed/);
  assert.throws(() => cleanJob({ prompt: 'x', repo: '../etc' }, o), (e: any) => e.code === 400);
});

// --- blanks --------------------------------------------------------------------

test('automation: blanks are found, filled and left alone when unknown', () => {
  assert.deepEqual(blanks(['Fix {{ bug }} in {{Project name}}', 'Then check {{bug}} again: {{previous}} {{evidence}} {{ Bug }}']), ['bug', 'Project name']);
  assert.deepEqual(blanks(['no blanks, {{}} or {{ 9lives }} or { {x} }']), []);
  assert.equal(fill('Fix {{ bug }} in {{Project name}} ({{BUG}}), keep {{other}}', { Bug: 'the crash', 'project name': 'website' }), 'Fix the crash in website (the crash), keep {{other}}');
  assert.equal(fill('a {{x}} b', { x: '$& {{x}}' }), 'a $& {{x}} b'); // values are text, not patterns
  assert.equal(insert('Review this:\n{{previous}}\nThen merge.', 'previous', 'RESULT', 'Result of the previous step'), 'Review this:\nRESULT\nThen merge.');
  assert.equal(insert('Review it.\n', 'previous', 'RESULT', 'Result of the previous step'), 'Review it.\n\n## Result of the previous step\n\nRESULT');
  assert.equal(insert('Why did {{ Evidence }} happen? {{name}}', 'evidence', 'HTTP 503', 'What the check found'), 'Why did HTTP 503 happen? {{name}}');
});

test('automation: the next step is told how the last one ended and what it said', () => {
  const t = { id: 7, status: 'merged', repo: 'sites/website', branch: 'sb/7-fix', url: 'abc1234', result: 'merged to main as abc1234' };
  assert.equal(previousText(t, 'I fixed the header.'), 'Task #7 in sites/website: merged. Branch: sb/7-fix. Merged as commit abc1234.\n\nI fixed the header.\n\nmerged to main as abc1234');
  assert.equal(previousText({ ...t, status: 'pr_open', url: 'https://github.com/x/y/pull/3', result: null }, null), 'Task #7 in sites/website: a pull request is open (not merged). Branch: sb/7-fix. Pull request: https://github.com/x/y/pull/3');
  assert.equal(previousText({ id: 8, status: 'answered', repo: '', branch: null, url: null, result: 'It is 42.' }, 'It is 42.'), 'Task #8: answered.\n\nIt is 42.');
  for (const s of ['merged', 'deployed', 'done_local', 'answered', 'no_changes', 'pr_open']) assert.equal(stepOutcome(s), 'go', s);
  for (const s of ['failed', 'cancelled', 'held', 'deploy_failed']) assert.equal(stepOutcome(s), 'stop', s);
  for (const s of ['queued', 'running', 'testing', 'reviewing', 'merging', 'deploying']) assert.equal(stepOutcome(s), 'wait', s);
});

// --- the watcher's state machine ---------------------------------------------------

test('automation: a watcher trips once, stays quiet, recovers, and trips again', () => {
  const rules = { failures: 3, cooldownMin: 60, dailyCap: 3 }, bad = { ok: false, evidence: 'HTTP 503' }, good = { ok: true, evidence: 'HTTP 200' };
  let s: WatchState = newWatchState(), t = 1_000_000;
  const step = (c: { ok: boolean; evidence: string }, busy = false) => { t += 300; const r = watchStep(s, c, rules, t, busy); s = r.state; return r.action.do; };
  assert.equal(step(good), 'none');
  assert.equal(s.status, 'ok');
  assert.equal(step(bad), 'none');
  assert.equal(s.status, 'failing');
  assert.equal(step(good), 'none'); // one pass in between starts the count again
  assert.equal(step(bad), 'none');
  assert.equal(step(bad), 'none');
  assert.equal(s.fails, 2);
  assert.equal(step(bad), 'trip');
  assert.equal(s.status, 'tripped');
  assert.equal(s.evidence, 'HTTP 503');
  const tripped = t;
  assert.equal(s.trippedAt, tripped);
  // Quiet for the rest of the outage, however long it lasts: one task per outage.
  for (let i = 0; i < 500; i++) assert.equal(step(bad), 'none');
  assert.equal(s.taskTimes.length, 0); // (the one task is more than a day old by now)
  assert.equal(s.lastTaskAt, tripped);
  assert.equal(step(good), 'recover');
  assert.equal(s.status, 'ok');
  assert.equal(s.fails, 0);
  assert.equal(step(good), 'none');
  assert.equal(step(bad), 'none');
  assert.equal(step(bad), 'none');
  assert.equal(step(bad), 'trip'); // a new outage, long after the last task
});

test('automation: cooldown, daily cap and a running fix hold a watcher\'s task back', () => {
  const bad = { ok: false, evidence: 'exit 1' }, good = { ok: true, evidence: 'ok' };
  let s: WatchState = newWatchState(), t = 2_000_000, last: any;
  const step = (c: { ok: boolean; evidence: string }, rules: any, dt: number, busy = false) => { t += dt; const r = watchStep(s, c, rules, t, busy); s = r.state; last = r.action; return r.action.do; };
  const rules = { failures: 1, cooldownMin: 60, dailyCap: 3 };
  assert.equal(step(bad, rules, 600), 'trip');
  assert.equal(step(good, rules, 600), 'recover');
  // Broken again 20 minutes after the last fix task: held back by the cooldown, said once, then asked for when it clears.
  assert.equal(step(bad, rules, 600), 'hold');
  assert.equal(last.first, true);
  assert.match(last.why, /less than 60 minutes ago/);
  assert.equal(s.status, 'tripped');
  assert.equal(s.owed, true);
  assert.equal(step(bad, rules, 600), 'hold');
  assert.equal(last.first, false);
  assert.equal(step(bad, rules, 600), 'hold');
  assert.equal(step(bad, rules, 1200), 'trip'); // 70 minutes after the first task
  assert.equal(s.owed, false);
  assert.equal(step(bad, rules, 600), 'none'); // and quiet again
  // An outage that ends while its task is held back never gets one.
  assert.equal(step(good, rules, 600), 'recover');
  assert.equal(step(bad, rules, 600), 'hold');
  assert.equal(step(good, rules, 600), 'recover');
  assert.equal(s.owed, false);
  assert.equal(s.taskTimes.length, 2);
  // Daily cap: with no cooldown, a flapping check gets three tasks in a day and no more.
  const flap = { failures: 1, cooldownMin: 0, dailyCap: 3 };
  assert.equal(step(bad, flap, 600), 'trip');
  assert.equal(s.taskTimes.length, 3);
  for (let i = 0; i < 20; i++) {
    assert.equal(step(good, flap, 600), 'recover');
    assert.equal(step(bad, flap, 600), 'hold');
    assert.match(last.why, /already started 3 fix tasks in the past day/);
  }
  // A day after the first of them, one more is allowed.
  assert.equal(step(bad, flap, 86400), 'trip');
  // While the last fix is still at work nothing new starts, cooldown or not.
  s = newWatchState();
  assert.equal(step(bad, flap, 600, true), 'hold');
  assert.match(last.why, /still running/);
  assert.equal(step(bad, flap, 600, true), 'hold');
  assert.equal(last.first, false);
  assert.equal(step(bad, flap, 600, false), 'trip');
});

test('automation: what counts as a URL being down', () => {
  const cfg = { url: 'https://example.test/' };
  assert.equal(urlVerdict({ status: 200, body: 'hello' }, cfg).ok, true);
  assert.equal(urlVerdict({ status: 404 }, cfg).ok, true); // not found is the site answering
  assert.equal(urlVerdict({ status: 404 }, { ...cfg, failFrom: 400 }).ok, false);
  assert.deepEqual(urlVerdict({ status: 503, body: 'upstream down' }, cfg), { ok: false, evidence: 'https://example.test/ answered HTTP 503\n\nupstream down' });
  assert.match(urlVerdict({ error: 'no answer within 15 seconds' }, cfg).evidence, /didn't answer: no answer within 15 seconds/);
  assert.equal(urlVerdict({ status: 200, body: 'Welcome' }, { ...cfg, contains: 'Welcome' }).ok, true);
  assert.match(urlVerdict({ status: 200, body: 'Error page' }, { ...cfg, contains: 'Welcome' }).evidence, /doesn't contain "Welcome"/);
});

// --- the engine, with a clock and a task queue of its own -------------------------------

function rig(start = ny(2026, 12, 14, 8, 0)) {
  const store = new Store(':memory:'), tasks = new Tasks(store.db);
  const clock = { t: start };
  const submitted: Record<string, any>[] = [], notes: string[] = [], pushes: string[] = [];
  const web = { status: 200, body: 'ok', error: '', calls: 0 };
  let failSubmit = '';
  let engine: Automations;
  const env: Env = {
    db: store.db, now: () => clock.t, tz: NY,
    async submit(body) {
      if (failSubmit) throw Object.assign(new Error(failSubmit), { code: 400 });
      submitted.push(body);
      const none = body.repo === 'none';
      const t = tasks.create({ repo: none ? '' : String(body.repo || 'sites/website'), repoMode: none ? 'none' : 'pick', prompt: String(body.prompt), taskClass: String(body.class ?? 'chore'),
        vendorPin: (body.vendor as string) ?? null, modelPin: (body.model as string) ?? null, mode: body.mode as any }, clock.t);
      return t;
    },
    task: (id) => tasks.get(id),
    answer: (id) => (store.db.prepare("SELECT text FROM events WHERE task_id=? AND kind='result' ORDER BY id DESC LIMIT 1").get(id) as any)?.text ?? null,
    note: (id, text) => { notes.push(`#${id} ${text}`); tasks.addEvent(id, 'info', text, clock.t); },
    activeRepos: () => tasks.active().map((t) => t.repo).filter(Boolean),
    classes: () => ['bugfix', 'chore', 'feature'],
    denied: (r) => r === 'bots/secret',
    notify: (title) => { pushes.push(title); },
    fetch: (async () => { web.calls++; if (web.error) throw new Error(web.error); return new Response(web.body, { status: web.status }); }) as any,
  };
  engine = new Automations(env);
  /** A worker's update, as the daemon applies it: store the status, then tell the features. */
  const finish = async (id: number, status: string, o: { result?: string; said?: string; branch?: string; url?: string } = {}) => {
    if (o.said) tasks.addEvent(id, 'result', o.said, clock.t);
    tasks.update(id, { status: status as any, result: o.result ?? null, branch: o.branch ?? null, url: o.url ?? null }, clock.t);
    await engine.onTask(tasks.get(id)!);
  };
  return { a: engine, tasks, clock, submitted, notes, pushes, web, finish, failSubmit: (why: string) => { failSubmit = why; }, wait: (min: number) => { clock.t += min * 60; } };
}
const job = (prompt: string, extra: Record<string, any> = {}) => ({ prompt, repo: 'none', vendor: 'codex', ...extra });

test('automation: a due schedule queues a task, with where it came from, and moves on to its next time', async () => {
  const r = rig();
  const s = r.a.saveSchedule(null, { name: 'Nightly cleanup', spec: { type: 'daily', time: '09:00' }, job: job('Tidy the repo', { repo: 'sites/website', class: 'chore', mode: 'auto' }) });
  assert.equal(s.line, 'Every day at 9:00 AM · next run today 9:00 AM');
  assert.equal(at(s.nextAt), '2026-12-14 09:00');
  r.wait(59);
  await r.a.tick();
  assert.equal(r.submitted.length, 0);
  r.wait(1);
  await r.a.tick();
  assert.deepEqual(r.submitted, [{ repo: 'sites/website', prompt: 'Tidy the repo', class: 'chore', vendor: 'codex', model: undefined, mode: 'auto', automation: true }]);
  assert.deepEqual(r.notes, ['#1 Started by schedule: Nightly cleanup']);
  assert.deepEqual(r.a.origins()[1], { kind: 'schedule', id: s.id, name: 'Nightly cleanup', label: 'Started by schedule: Nightly cleanup' });
  const after = r.a.scheduleView(r.a.schedule(s.id)!);
  assert.equal(at(after.nextAt), '2026-12-15 09:00');
  assert.equal(after.line, 'Every day at 9:00 AM · next run tomorrow 9:00 AM');
  assert.deepEqual(after.runs.map((x) => [x.taskId, x.status, x.note]), [[1, 'queued', '']]);
  await r.a.tick(); // the same minute again: nothing more
  assert.equal(r.submitted.length, 1);
  // Routing is left to the daemon: nothing is pinned unless the schedule pins it (Claude is not excluded).
  r.a.saveSchedule(null, { name: 'Unpinned', spec: { type: 'every', n: 5, unit: 'minutes' }, job: { prompt: 'x', repo: '' } });
  r.wait(5);
  await r.a.tick();
  assert.deepEqual(r.submitted[1], { repo: '', prompt: 'x', class: undefined, vendor: undefined, model: undefined, mode: 'auto', automation: true });
});

test('automation: a schedule never runs beside its previous run', async () => {
  const r = rig();
  const s = r.a.saveSchedule(null, { name: 'Often', spec: { type: 'every', n: 10, unit: 'minutes' }, job: job('poll') });
  r.wait(10);
  await r.a.tick();
  assert.equal(r.submitted.length, 1);
  r.wait(10);
  await r.a.tick(); // task #1 is still queued
  r.tasks.update(1, { status: 'running' }, r.clock.t);
  r.wait(10);
  await r.a.tick(); // and now running
  assert.equal(r.submitted.length, 1);
  await assert.rejects(r.a.runSchedule(s.id, 'hand'), (e: any) => e.code === 409 && /still going/.test(e.message));
  await r.finish(1, 'answered');
  r.wait(10);
  await r.a.tick();
  assert.equal(r.submitted.length, 2);
  assert.deepEqual(r.a.history('schedule', s.id).map((x) => x.note || `task ${x.taskId}`).reverse(),
    ['task 1', 'Skipped: the previous run (task #1) was still going', 'Skipped: the previous run (task #1) was still going', 'task 2']);
  // By hand, once the last run is over.
  await r.finish(2, 'failed');
  const now = await r.a.runSchedule(s.id, 'hand');
  assert.equal(now?.taskId, 3);
  assert.equal(r.a.history('schedule', s.id)[0].note, 'Run by hand');
});

test('automation: after the daemon was off, a missed run happens once within six hours and never as a backlog', async () => {
  const r = rig();
  const hourly = r.a.saveSchedule(null, { name: 'Hourly', spec: { type: 'every', n: 1, unit: 'hours' }, job: job('hourly') });
  const daily = r.a.saveSchedule(null, { name: 'Morning', spec: { type: 'daily', time: '09:00' }, job: job('morning') });
  // Off from 08:00 to 13:00: five hourly runs and the 09:00 run were missed. Each happens once.
  r.wait(5 * 60);
  await r.a.tick();
  assert.deepEqual(r.submitted.map((b) => b.prompt), ['hourly', 'morning']);
  assert.match(r.a.history('schedule', daily.id)[0].note, /^Ran late: it was due today 9:00 AM/);
  assert.equal(r.a.schedule(hourly.id)!.nextAt, r.clock.t + 3600);
  assert.equal(at(r.a.schedule(daily.id)!.nextAt), '2026-12-15 09:00');
  await r.a.tick();
  assert.equal(r.submitted.length, 2);
  await r.finish(1, 'answered');
  await r.finish(2, 'answered');
  // Off for two days: past the grace period, so those runs are let go, and said so.
  r.wait(48 * 60);
  await r.a.tick();
  assert.equal(r.submitted.length, 2);
  assert.match(r.a.history('schedule', daily.id)[0].note, /^Skipped: switchboard was off when it was due/);
  assert.equal(at(r.a.schedule(daily.id)!.nextAt), '2026-12-17 09:00');
  // From then on they run on time: the hourly one an hour after the daemon came back.
  r.wait(60);
  await r.a.tick();
  assert.deepEqual(r.submitted.map((b) => b.prompt), ['hourly', 'morning', 'hourly']);
  r.clock.t = ny(2026, 12, 17, 9, 0);
  await r.a.tick();
  assert.deepEqual(r.submitted.map((b) => b.prompt), ['hourly', 'morning', 'hourly', 'morning']);
});

test('automation: pause, resume, edit, one-off and delete', async () => {
  const r = rig();
  const s = r.a.saveSchedule(null, { name: 'Morning', spec: { type: 'daily', time: '09:00' }, job: job('morning') });
  assert.equal(r.a.pauseSchedule(s.id, true).line, 'Every day at 9:00 AM · paused');
  r.wait(120);
  await r.a.tick();
  assert.equal(r.submitted.length, 0);
  // Resumed at 10:00: it waits for tomorrow rather than making up today's.
  assert.equal(at(r.a.pauseSchedule(s.id, false).nextAt), '2026-12-15 09:00');
  // A new time takes effect at once; a new name or request leaves the next run alone.
  assert.equal(at(r.a.saveSchedule(s.id, { name: 'Morning', spec: { type: 'daily', time: '11:00' }, job: job('morning') }).nextAt), '2026-12-14 11:00');
  assert.equal(at(r.a.saveSchedule(s.id, { name: 'Late morning', spec: { type: 'daily', time: '11:00' }, job: job('later') }).nextAt), '2026-12-14 11:00');
  const once = r.a.saveSchedule(null, { name: 'Just once', spec: { type: 'once', at: '2026-12-14T10:30' }, job: job('one-off') });
  assert.throws(() => r.a.saveSchedule(null, { name: 'Past', spec: { type: 'once', at: '2026-12-01T10:30' }, job: job('x') }), /already passed/);
  assert.throws(() => r.a.saveSchedule(null, { name: '', spec: { type: 'daily', time: '09:00' }, job: job('x') }), (e: any) => e.code === 400);
  r.wait(30);
  await r.a.tick();
  assert.deepEqual(r.submitted.map((b) => b.prompt), ['one-off']);
  const done = r.a.scheduleView(r.a.schedule(once.id)!);
  assert.equal(done.state, 'finished');
  assert.equal(done.line, 'Once, on 14 Dec 2026 at 10:30 AM · no more runs');
  assert.equal(r.a.deleteSchedule(once.id), true);
  assert.equal(r.a.schedule(once.id), null);
  assert.equal(r.a.list().schedules.length, 1);
  assert.equal(r.a.list().tzLabel, 'America/New York (EST)');
});

test('automation: a chain runs its steps in order, each with the result of the one before', async () => {
  const r = rig();
  const c = await r.a.startChain('Ship it', [job('Write the fix', { repo: 'sites/website' }), job('Review this:\n{{previous}}\nSay if it is safe.'), job('Announce it')] as any);
  assert.equal(r.submitted.length, 1);
  assert.equal(r.notes[0], '#1 Started by chain: Ship it · step 1 of 3');
  assert.equal(r.a.chainView(r.a.chain(c.id)!).line, 'Step 1 of 3 is queued');
  // Statuses on the way don't move it.
  r.tasks.update(1, { status: 'running' }, r.clock.t);
  await r.a.onTask(r.tasks.get(1)!);
  r.tasks.update(1, { status: 'testing' }, r.clock.t);
  await r.a.onTask(r.tasks.get(1)!);
  assert.equal(r.submitted.length, 1);
  await r.finish(1, 'merged', { said: 'Fixed the header.', result: 'merged to main as abc1234', branch: 'sb/1-fix', url: 'abc1234' });
  assert.equal(r.submitted.length, 2);
  assert.equal(r.submitted[1].prompt, 'Review this:\nTask #1 in sites/website: merged. Branch: sb/1-fix. Merged as commit abc1234.\n\nFixed the header.\n\nmerged to main as abc1234\nSay if it is safe.');
  assert.equal(r.notes[1], '#2 Started by chain: Ship it · step 2 of 3');
  // The same status told twice (the hook, then the minute tick) starts nothing twice.
  await r.a.onTask(r.tasks.get(1)!);
  await r.a.tick();
  assert.equal(r.submitted.length, 2);
  await r.finish(2, 'answered', { said: 'Safe.', result: 'Safe.' });
  assert.equal(r.submitted[2].prompt, 'Announce it\n\n## Result of the previous step\n\nTask #2: answered.\n\nSafe.');
  await r.finish(3, 'no_changes');
  const v = r.a.chainView(r.a.chain(c.id)!);
  assert.equal(v.state, 'done');
  assert.equal(v.line, 'Finished: 3 steps');
  assert.deepEqual(v.steps.map((s) => [s.taskId, s.status, s.state]), [[1, 'merged', 'done'], [2, 'answered', 'done'], [3, 'no_changes', 'done']]);
  assert.equal(r.submitted.length, 3);
});

test('automation: a step that fails, is stopped or is held stops the chain; continue and stop', async () => {
  const r = rig();
  const c = await r.a.startChain('Two steps', [job('one'), job('two'), job('three')] as any);
  await r.finish(1, 'failed', { result: 'tests failed' });
  let v = r.a.chainView(r.a.chain(c.id)!);
  assert.equal(v.state, 'stopped');
  assert.equal(v.line, 'Step 1 failed');
  assert.equal(v.canContinue, true);
  assert.equal(r.submitted.length, 1);
  assert.deepEqual(r.pushes, ['switchboard chain stopped: Two steps']);
  await r.a.tick();
  assert.equal(r.submitted.length, 1);
  // "Continue from here": on to step 2, told that step 1 failed.
  v = await r.a.continueChain(c.id);
  assert.equal(v.state, 'running');
  assert.equal(r.submitted.length, 2);
  assert.match(String(r.submitted[1].prompt), /^two\n\n## Result of the previous step\n\nTask #1: failed\.\n\ntests failed$/);
  await assert.rejects(r.a.continueChain(c.id), (e: any) => e.code === 409);
  // Held (the stale-worker sweep doesn't call the hook: the minute tick sees it).
  r.tasks.update(2, { status: 'held' }, r.clock.t);
  await r.a.tick();
  assert.equal(r.a.chain(c.id)!.state, 'stopped');
  assert.equal(r.a.chain(c.id)!.note, 'Step 2 is held');
  // Retried by the user and it works: the chain picks up by itself.
  r.tasks.update(2, { status: 'queued' }, r.clock.t);
  await r.a.onTask(r.tasks.get(2)!);
  assert.equal(r.a.chain(c.id)!.state, 'running');
  await r.finish(2, 'answered', { result: 'done' });
  assert.equal(r.submitted.length, 3);
  // Stopped by the user ("Stop" on the chain): the running step carries on, nothing follows.
  const c2 = await r.a.startChain('Other', [job('a'), job('b')] as any);
  assert.equal(r.a.stopChain(c2.id).state, 'cancelled');
  await r.finish(4, 'answered');
  assert.equal(r.submitted.length, 4);
  await assert.rejects(r.a.continueChain(c2.id), (e: any) => e.code === 409);
  // A cancelled task stops its chain too; the last step failing leaves nothing to continue with.
  await r.finish(3, 'cancelled');
  v = r.a.chainView(r.a.chain(c.id)!);
  assert.equal(v.line, 'Step 3 was stopped');
  assert.equal(v.canContinue, false);
  assert.equal(r.a.deleteChain(c.id), true);
});

test('automation: a step that cannot be queued stops the chain and can be tried again', async () => {
  const r = rig();
  const c = await r.a.startChain('Flaky', [job('one'), job('two')] as any);
  r.failSubmit('no worker has that repo');
  await r.finish(1, 'answered');
  let v = r.a.chainView(r.a.chain(c.id)!);
  assert.equal(v.state, 'stopped');
  assert.equal(v.note, "Step 2 couldn't start: no worker has that repo");
  await r.a.tick(); // not retried by itself
  assert.equal(r.submitted.length, 1);
  r.failSubmit('');
  v = await r.a.continueChain(c.id);
  assert.equal(v.state, 'running');
  assert.equal(r.submitted.length, 2);
  assert.equal(v.steps[1].taskId, 2);
});

test('automation: "Then…" waits for a running task, starts at once after a finished one, and adds to a chain', async () => {
  const r = rig();
  const t1 = r.tasks.create({ repo: 'sites/website', prompt: 'Build the page', taskClass: 'feature' }, r.clock.t);
  r.tasks.update(t1.id, { status: 'running' }, r.clock.t);
  let v = await r.a.then(t1.id, { prompt: 'Now write its tests', mode: 'auto' });
  assert.equal(v.name, 'After #1');
  assert.equal(v.steps.length, 2);
  assert.equal(v.steps[0].adopted, true);
  assert.equal(r.submitted.length, 0); // waiting
  // Said again while it waits: a third step on the same chain.
  const again = await r.a.then(t1.id, { prompt: 'never mind this one' }).catch((e) => e);
  assert.equal(again.steps?.length ?? 0, 2); // the first task is no longer the chain's last step, so this is a second chain after #1
  assert.notEqual(again.id, v.id);
  r.a.stopChain(again.id);
  await r.finish(t1.id, 'merged', { said: 'Built it.', url: 'def5678' });
  assert.equal(r.submitted.length, 1);
  // The next step runs in the same project unless told otherwise.
  assert.equal(r.submitted[0].repo, 'sites/website');
  assert.equal(r.submitted[0].mode, 'auto');
  assert.match(String(r.submitted[0].prompt), /^Now write its tests\n\n## Result of the previous step\n\nTask #1 in sites\/website: merged\. Merged as commit def5678\.\n\nBuilt it\.$/);
  assert.equal(r.notes.at(-1), '#2 Started by chain: After #1 · step 2 of 2');
  // "Then…" on the chain's last task adds a step to it.
  v = await r.a.then(2, { prompt: 'And deploy', repo: 'none' });
  assert.equal(v.steps.length, 3);
  assert.equal(r.submitted.length, 1);
  await r.finish(2, 'done_local');
  assert.equal(r.submitted.length, 2);
  assert.equal(r.submitted[1].repo, 'none');
  await r.finish(3, 'answered');
  assert.equal(r.a.chain(v.id)!.state, 'done');
  // On a task that has already finished it starts straight away, also after a finished chain.
  v = await r.a.then(3, { prompt: 'One more thing' });
  assert.equal(v.steps.length, 4);
  assert.equal(v.state, 'running');
  assert.equal(r.submitted.length, 3);
  assert.equal(r.submitted[2].repo, 'none'); // task 3 had no repo
  await assert.rejects(r.a.then(999, { prompt: 'x' }), (e: any) => e.code === 404);
  await assert.rejects(r.a.then(3, { prompt: '' }), (e: any) => e.code === 400);
});

test('automation: templates have blanks to fill, and a schedule can run one', async () => {
  const r = rig();
  const t = r.a.saveTemplate(null, { name: 'Release', steps: [job('Bump {{project}} to {{ Version }}', { repo: 'sites/website' }), job('Write release notes for {{version}}: {{previous}}')] });
  assert.deepEqual(t.blanks, ['project', 'Version']);
  await assert.rejects(r.a.runTemplate(t.id, { project: 'website' }), (e: any) => e.code === 400 && /Version/.test(e.message));
  const c = await r.a.runTemplate(t.id, { project: 'website', version: '2.1' });
  assert.equal(c.name, 'Release');
  assert.equal(r.submitted[0].prompt, 'Bump website to 2.1');
  await r.finish(1, 'pr_open', { url: 'https://github.com/x/y/pull/9', branch: 'sb/1' });
  assert.equal(r.submitted[1].prompt, 'Write release notes for 2.1: Task #1 in sites/website: a pull request is open (not merged). Branch: sb/1. Pull request: https://github.com/x/y/pull/9');
  await r.finish(2, 'answered');
  // On a schedule: the blanks are filled in when the schedule is made.
  assert.throws(() => r.a.saveSchedule(null, { name: 'Weekly release', spec: { type: 'weekly', days: [1], time: '09:00' }, job: { template: t.id, values: { project: 'website' } } }), /fill in "Version"/);
  const s = r.a.saveSchedule(null, { name: 'Weekly release', spec: { type: 'weekly', days: [1], time: '09:00' }, job: { template: t.id, values: { project: 'website', Version: 'next' } } });
  assert.equal(s.job.what, 'Runs the chain "Release"');
  r.wait(60);
  await r.a.tick();
  assert.equal(r.submitted[2].prompt, 'Bump website to next');
  assert.equal(r.notes.at(-1), '#3 Started by schedule: Weekly release · step 1 of 2');
  const run = r.a.history('schedule', s.id)[0];
  assert.equal(run.status, 'chain_running');
  // The chain is the schedule's run: while it is going, the schedule doesn't start another.
  await assert.rejects(r.a.runSchedule(s.id, 'hand'), (e: any) => e.code === 409);
  await r.finish(3, 'merged');
  assert.equal(r.notes.at(-1), '#4 Started by schedule: Weekly release · step 2 of 2');
  await r.finish(4, 'answered');
  assert.equal(r.a.history('schedule', s.id)[0].status, 'chain_done');
  assert.throws(() => r.a.deleteTemplate(t.id), (e: any) => e.code === 409);
  r.a.deleteSchedule(s.id);
  assert.equal(r.a.deleteTemplate(t.id), true);
  // A finished chain can be kept as a template.
  const kept = r.a.templateFromChain(c.id, { name: 'Release again' });
  assert.deepEqual(kept.steps.map((x) => x.prompt), ['Bump website to 2.1', 'Write release notes for 2.1: {{previous}}']);
});

test('automation: a URL watcher queues one fix task per outage, notes recovery, and respects its cap', async () => {
  const r = rig();
  const w = r.a.saveWatcher(null, { name: 'Site up', kind: 'url', url: 'https://example.test/health', everyMin: 5, failures: 2, cooldownMin: 30, dailyCap: 2,
    job: job('The site is down. Find out why and fix it.\n\n{{evidence}}', { repo: 'sites/website' }) });
  assert.equal(w.summary, 'Checks https://example.test/health every 5 minutes · acts after 2 failed checks in a row');
  const check = async (min = 5) => { r.wait(min); await r.a.checkNow(w.id); return r.a.watcherView(r.a.watcher(w.id)!); };
  assert.equal((await check()).status, 'ok');
  r.web.status = 503; r.web.body = 'upstream down';
  assert.equal((await check()).status, 'failing');
  assert.equal(r.submitted.length, 0);
  assert.equal((await check()).status, 'tripped');
  assert.equal(r.submitted.length, 1);
  assert.equal(r.submitted[0].prompt, 'The site is down. Find out why and fix it.\n\nhttps://example.test/health answered HTTP 503\n\nupstream down');
  assert.equal(r.submitted[0].repo, 'sites/website');
  assert.deepEqual(r.notes, ['#1 Started by watcher: Site up']);
  assert.deepEqual(r.pushes, ['switchboard watcher: Site up broke']);
  // Still down for hours, the fix task finished long ago: no second task for the same outage.
  await r.finish(1, 'merged');
  for (let i = 0; i < 40; i++) await check();
  assert.equal(r.submitted.length, 1);
  r.web.status = 200;
  const up = await check();
  assert.equal(up.status, 'ok');
  assert.match(up.runs[0].note, /^Recovered: the check passes again/);
  assert.equal(r.notes.at(-1), '#1 Watcher "Site up": the check passes again');
  // Down again: a second task. And again within the day: held back by the cap of 2, and said once.
  r.web.status = 500;
  await check(); await check();
  assert.equal(r.submitted.length, 2);
  await r.finish(2, 'failed');
  r.web.status = 200; await check();
  r.web.status = 500; await check(40); const held = await check();
  assert.equal(held.status, 'tripped');
  assert.equal(r.submitted.length, 2);
  assert.match(held.runs[0].note, /^Broke, but no fix task was started: it already started 2 fix tasks in the past day/);
  assert.equal(held.state.heldBack, 'it already started 2 fix tasks in the past day');
  await check(); await check();
  assert.equal(r.a.history('watcher', w.id).filter((x) => /no fix task/.test(x.note)).length, 1);
  // A timeout or a missing phrase counts as down too.
  r.web.status = 200; await check();
  r.web.error = 'connect ECONNREFUSED';
  assert.match((await check()).state.evidence, /didn't answer: connect ECONNREFUSED/);
});

test('automation: a watcher starts nothing while its last fix is still at work, and the minute tick checks when due', async () => {
  const r = rig();
  const w = r.a.saveWatcher(null, { name: 'API', kind: 'url', url: 'https://example.test/api', everyMin: 10, failures: 1, cooldownMin: 0, dailyCap: 5, contains: 'pong', job: job('fix the api') });
  const settle = async () => { await r.a.tick(); await new Promise((x) => setImmediate(x)); await new Promise((x) => setImmediate(x)); };
  r.web.body = 'pong';
  await settle();
  assert.equal(r.web.calls, 1);
  r.wait(5); await settle();
  assert.equal(r.web.calls, 1); // not yet due
  r.wait(5); r.web.body = 'error'; await settle();
  assert.equal(r.web.calls, 2);
  assert.equal(r.submitted.length, 1);
  assert.match(String(r.submitted[0].prompt), /^fix the api\n\n## What the check found\n\nhttps:\/\/example.test\/api answered HTTP 200, but the page doesn't contain "pong"/);
  // Up, then down again while fix task #1 is still running: held back; queued once that task is over.
  r.wait(10); r.web.body = 'pong'; await settle();
  r.wait(10); r.web.body = 'error'; await settle();
  assert.equal(r.submitted.length, 1);
  assert.equal(r.a.watcher(w.id)!.state.heldBack, 'the last fix task is still running');
  await r.finish(1, 'failed');
  r.wait(10); await settle();
  assert.equal(r.submitted.length, 2);
  // Paused: no checks.
  r.a.pauseWatcher(w.id, true);
  const calls = r.web.calls;
  r.wait(60); await settle();
  assert.equal(r.web.calls, calls);
  assert.equal(r.a.watcherView(r.a.watcher(w.id)!).status, 'paused');
});

test('automation: a command check goes to one worker, not beside a task in that repo, and no more often than set', async () => {
  const r = rig();
  assert.throws(() => r.a.saveWatcher(null, { name: 'Tests', kind: 'command', repo: 'sites/website', everyMin: 5, job: job('x') }), /every 10 minutes at most/);
  assert.throws(() => r.a.saveWatcher(null, { name: 'Tests', kind: 'command', repo: 'bots/secret', job: job('x') }), /closed/);
  const w = r.a.saveWatcher(null, { name: 'Tests pass', kind: 'command', repo: 'sites/website', command: '', everyMin: 30, timeoutMin: 5, job: job('The tests on main fail:\n{{evidence}}', { repo: 'sites/website' }) });
  assert.equal(w.summary, "Runs the project's tests in sites/website every 30 minutes");
  const beat = (host: string, repos = ['sites/website'], reply: Record<string, any> = {}) => { r.a.heartbeat({ host, repos }, reply); return reply.checks?.[0] ?? null; };
  assert.equal(beat('mini', ['poker/lizard']), null); // a worker without the repo
  // A task is at work in the repo: not now.
  const busy = r.tasks.create({ repo: 'sites/website', prompt: 'busy', taskClass: 'chore' }, r.clock.t);
  r.tasks.update(busy.id, { status: 'running' }, r.clock.t);
  assert.equal(beat('macbook'), null);
  r.tasks.update(busy.id, { status: 'merged' }, r.clock.t);
  // Nor in the very reply that hands that worker a task in the repo.
  assert.equal(beat('macbook', ['sites/website'], { task: { id: 9, repo: 'sites/website' } }), null);
  const c = beat('macbook');
  assert.deepEqual({ ...c, token: '' }, { id: w.id, token: '', repo: 'sites/website', command: '', timeoutSec: 300 });
  assert.equal(beat('macbook'), null); // handed out: not again, to anyone
  assert.equal(beat('mini'), null);
  assert.deepEqual(await r.a.checkResult(w.id, { token: 'wrong', code: 1 }), { ok: false });
  assert.deepEqual(await r.a.checkResult(w.id, { token: c.token, host: 'macbook', command: 'npm test --silent', code: 0, out: 'all good' }), { ok: true });
  assert.equal(r.a.watcher(w.id)!.state.status, 'ok');
  assert.deepEqual(await r.a.checkResult(w.id, { token: c.token, code: 1 }), { ok: false }); // a token works once
  r.wait(29);
  assert.equal(beat('macbook'), null); // not before its interval
  r.wait(1);
  const c2 = beat('mini');
  assert.ok(c2);
  await r.a.checkResult(w.id, { token: c2.token, host: 'mini', command: 'npm test --silent', code: 1, out: 'x'.repeat(5000) + '\n1 test failed' });
  assert.equal(r.submitted.length, 1);
  assert.match(String(r.submitted[0].prompt), /^The tests on main fail:\n`npm test --silent` exited with 1 in sites\/website on mini\. The end of its output:\n\nx+\n1 test failed$/);
  assert.ok(String(r.submitted[0].prompt).length < 3200);
  // "Check now" hands it over at the next check-in, interval or not (but still not beside the fix task, which is queued, not at work).
  r.a.checkNow(w.id);
  const c3 = beat('macbook');
  assert.ok(c3);
  // The worker didn't run it (a task had started there): tried again in five minutes, not a whole interval on.
  await r.a.checkResult(w.id, { token: c3.token, skipped: 'a task is at work in this project' });
  assert.match(r.a.watcher(w.id)!.state.trouble, /^Not run on macbook: a task is at work/);
  r.wait(4);
  assert.equal(beat('macbook'), null);
  r.wait(1);
  const c4 = beat('macbook');
  assert.ok(c4);
  // No answer ever comes back: the check is given up after its time limit and two minutes, and handed out again when due.
  r.wait(8);
  assert.equal(beat('mini'), null);
  assert.match(r.a.watcher(w.id)!.state.trouble, /^No result came back from macbook/);
  r.wait(22);
  const c5 = beat('mini');
  assert.ok(c5);
  await r.a.checkResult(w.id, { token: c5.token, host: 'mini', command: 'npm test --silent', code: 0 });
  assert.match(r.a.history('watcher', w.id)[0].note, /^Recovered/);
  // A check pinned to one Mac goes nowhere else.
  const pinned = r.a.saveWatcher(null, { name: 'Deploy status', kind: 'command', repo: 'sites/website', command: 'npx wrangler deployments status', host: 'mini', everyMin: 10, job: job('x') });
  assert.equal(pinned.summary, 'Runs `npx wrangler deployments status` in sites/website every 10 minutes on mini');
  assert.equal(beat('macbook'), null);
  assert.equal(beat('mini')?.id, pinned.id);
});

// --- the worker's side of a command check --------------------------------------------

test('automation: the worker runs a check in the project, with a time limit, and reports how it ended', async () => {
  const projects = mkdtempSync(join(tmpdir(), 'sb-check-'));
  try {
    mkdirSync(join(projects, 'sites', 'demo'), { recursive: true });
    writeFileSync(join(projects, 'sites', 'demo', 'marker.txt'), 'here');
    const sent: (CheckResult & { path: string })[] = [];
    const runner = checkRunner({ host: 'test', projects, post: async (path, body) => { sent.push({ path, ...body }); }, testCommand: (_dir, repo) => (repo === 'sites/demo' ? 'cat marker.txt' : null), killAfterMs: 300 });
    const check = (command: string, extra: Record<string, any> = {}) => ({ id: 4, token: 'tok', repo: 'sites/demo', command, timeoutSec: 20, ...extra });
    await runner.run(check('echo hello; exit 3'));
    assert.deepEqual(sent.pop(), { path: '/api/automations/checks/4/result', token: 'tok', host: 'test', command: 'echo hello; exit 3', code: 3, out: 'hello\n', timedOut: false });
    // No command: the project's test command, run in the project's folder.
    await runner.run(check(''));
    assert.deepEqual([sent.at(-1)!.command, sent.at(-1)!.code, sent.at(-1)!.out], ['cat marker.txt', 0, 'here']);
    // At low priority.
    await runner.run(check('ps -o nice= -p $$'));
    assert.equal(Number(sent.at(-1)!.out!.trim()) >= 10, true, `nice was ${sent.at(-1)!.out}`);
    // Over its time limit: stopped, children too, and reported as failed.
    const t0 = Date.now();
    await runner.run(check('sleep 30 & sleep 30; echo never', { timeoutSec: 1 }));
    assert.equal(sent.at(-1)!.timedOut, true);
    assert.notEqual(sent.at(-1)!.code, 0);
    assert.ok(Date.now() - t0 < 8000);
    // Not beside a task in the same project; a task elsewhere doesn't matter.
    let release!: () => void;
    const task = new Promise<void>((x) => { release = x; });
    runner.task('poker/other', task);
    runner.task('sites/demo', task);
    await runner.run(check('echo hi'));
    assert.equal(sent.at(-1)!.skipped, 'a task is at work in this project');
    release();
    await task; await new Promise((x) => setImmediate(x));
    await runner.run(check('echo hi'));
    assert.equal(sent.at(-1)!.code, 0);
    // A task that starts in the project while a check runs stops the check; it is reported as not run.
    const running = runner.run(check('sleep 20'));
    await new Promise((x) => setTimeout(x, 200));
    assert.equal(runner.running()?.id, 4);
    runner.task('sites/demo', Promise.resolve());
    await running;
    assert.match(sent.at(-1)!.skipped!, /a task started in this project/);
    assert.equal(runner.running(), null);
    // A project this Mac doesn't have, or a path that isn't one.
    await runner.run(check('echo hi', { repo: 'sites/missing' }));
    assert.match(sent.at(-1)!.skipped!, /not on this Mac/);
    await runner.run(check('echo hi', { repo: '../..' }));
    assert.match(sent.at(-1)!.skipped!, /not on this Mac/);
    await runner.run(check('', { repo: 'sites' }));
    assert.match(sent.at(-1)!.skipped!, /no test command is known/);
  } finally { rmSync(projects, { recursive: true, force: true }); }
});
