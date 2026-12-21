// Starts the real daemon (no quota polling) on a spare port and drives it like a worker and a phone would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { route } from '../src/router.ts';

const PORT = 7790 + Math.floor(Math.random() * 100);
const URL_ = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token';
let proc: ChildProcess;
let dir: string;

const call = async (method: string, path: string, body?: any, token = TOKEN) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const worker = (over: any = {}) => ({ host: 'macbook', vendors: ['claude', 'codex'], repos: ['sites/website', 'markets/kalshi'], xcode: false, running: [], room: true, maxRunning: 2, load: 0.1, freeMemPct: 50, ...over });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-test-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 300 && proc.exitCode === null; i++) {
    try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('token guards writes and task reads', async () => {
  assert.equal((await call('GET', '/api/tasks', undefined, 'nope')).status, 401);
  assert.equal((await call('POST', '/api/tasks', { repo: 'a', prompt: 'b' }, '')).status, 401);
  assert.equal((await fetch(URL_ + '/api/state')).status, 200);
});

test('submit, assign, log, approve, finish', async () => {
  assert.equal((await call('POST', '/api/tasks', { repo: 'archive/combatrobotics', prompt: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/tasks', { repo: '../etc', prompt: 'x' })).status, 400);
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'fix the typo in the footer', vendor: 'codex' });
  assert.equal(t.status, 'queued');
  assert.equal(t.vendorPin, 'codex');

  // A worker without the repo, or without room, gets nothing.
  assert.deepEqual((await call('POST', '/api/worker/heartbeat', worker({ host: 'mini', repos: [] }))).body, {});
  assert.deepEqual((await call('POST', '/api/worker/heartbeat', worker({ room: false }))).body, {});
  const hb = (await call('POST', '/api/worker/heartbeat', worker())).body;
  assert.equal(hb.task.id, t.id);
  assert.equal(hb.plan.vendor, 'codex'); // pinned
  assert.equal(hb.plan.reviewer?.vendor, 'claude'); // a pin picks who works, not who reviews
  assert.ok(hb.task && !(await call('GET', `/api/tasks/${t.id}`)).body.events.some((e: any) => /claude is red/i.test(e.text)));
  assert.equal((await call('POST', '/api/worker/heartbeat', worker({ running: [t.id] }))).body.task, undefined);

  await call('POST', `/api/tasks/${t.id}/events`, { events: [{ kind: 'text', text: 'hello' }], heartbeat: true });
  const { body: ap } = await call('POST', '/api/approvals', { taskId: t.id, vendor: 'codex', summary: 'Run: curl example.com', detail: 'net' });
  assert.equal((await call('GET', '/api/tasks')).body.approvals.length, 1);
  assert.equal((await call('GET', `/api/approvals/${ap.id}`)).body.decision, null);
  assert.equal((await call('POST', `/api/approvals/${ap.id}/decide`, { decision: 'allow' })).body.ok, true);
  assert.equal((await call('GET', `/api/approvals/${ap.id}`)).body.decision, 'allow');

  await call('POST', `/api/tasks/${t.id}/update`, { status: 'merged', url: 'abc1234', host: 'evil' });
  const d = (await call('GET', `/api/tasks/${t.id}`)).body;
  assert.equal(d.task.status, 'merged');
  assert.equal(d.task.host, 'macbook'); // host is not worker-writable
  assert.ok(d.events.some((e: any) => e.text === 'hello'));
});

test('cancel reaches the worker and auto-denies its approvals', async () => {
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'refactor the header' });
  const hb = (await call('POST', '/api/worker/heartbeat', worker())).body;
  assert.equal(hb.task.id, t.id);
  const { body: ap } = await call('POST', '/api/approvals', { taskId: t.id, vendor: hb.plan.vendor, summary: 'Bash', detail: '' });
  await call('POST', `/api/tasks/${t.id}/cancel`);
  assert.equal((await call('POST', `/api/tasks/${t.id}/events`, { events: [] })).body.cancelled, true);
  assert.equal((await call('GET', `/api/approvals/${ap.id}`)).body.decision, 'deny');
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'failed' });
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).body.task.status, 'cancelled');
  assert.equal((await call('POST', `/api/tasks/${t.id}/retry`)).body.status, 'queued');
});

test('a vendor that hits its limit is routed around; a restarted worker holds its task', async () => {
  await call('POST', '/api/quota/mark-limited', { vendor: 'claude' });
  const st = (await (await fetch(URL_ + '/api/state')).json()) as any;
  assert.equal(st.vendors.claude.state, 'red');
  // the retried task from the previous test is still queued
  const hb = (await call('POST', '/api/worker/heartbeat', worker({ host: 'macbook' }))).body;
  assert.ok(hb.task);
  assert.notEqual(hb.plan.vendor, 'claude');
  await call('POST', `/api/tasks/${hb.task.id}/events`, { events: [{ kind: 'tool', text: 'Edit {"replace_all":false,"file_path":"/tmp/footer.css","old_string":"a' }] });
  const rr = (await call('POST', `/api/tasks/${hb.task.id}/reroute`, { exclude: [hb.plan.vendor] })).body;
  assert.ok(rr.recap.startsWith(`User: ${hb.task.prompt}`)); // whoever takes over is told what was asked and done
  assert.match(rr.recap, /What the agent did:\n(- .*\n)*- edit \/tmp\/footer\.css$/);
  assert.equal(rr.pick, null); // only claude (red) and codex (excluded) on this host
  // Worker restarts and stops reporting the task: after 30 s of silence it is held.
  await new Promise((r) => setTimeout(r, 10));
  const quiet = worker({ running: [] });
  await call('POST', '/api/worker/heartbeat', quiet);
  assert.equal((await call('GET', `/api/tasks/${hb.task.id}`)).body.task.status, 'running'); // still within 30 s
});

test('a pinned vendor no Mac with the project has is refused at submit, and one that loses it says why it waits', async () => {
  await call('POST', '/api/worker/heartbeat', worker({ host: 'mini', vendors: ['claude', 'codex', 'agy'], repos: ['markets/kalshi'], room: false }));
  await call('POST', '/api/worker/heartbeat', worker({ room: false }));
  const no = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'add a footer', vendor: 'agy' });
  assert.equal(no.status, 400);
  assert.match(no.body.error, /Antigravity only runs on mini, which doesn't have sites\/website/);
  const { body: t } = await call('POST', '/api/tasks', { repo: 'markets/kalshi', prompt: 'widen the quotes', vendor: 'agy' });
  assert.equal(t.status, 'queued');
  // The mini stops reporting the repo: the task waits, and says why.
  await call('POST', '/api/worker/heartbeat', worker({ host: 'mini', vendors: ['claude', 'codex', 'agy'], repos: [], room: false }));
  assert.match((await call('GET', `/api/tasks/${t.id}`)).body.task.result, /^waiting: Antigravity only runs on mini, which doesn't have markets\/kalshi/);
  await call('POST', `/api/tasks/${t.id}/cancel`);
});

test('a task starts on another device as soon as it has the project and room', async () => {
  await call('POST', '/api/worker/heartbeat', worker({ room: false, busy: 'cpu' }));
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'tighten the footer spacing', vendor: 'codex' });
  assert.equal(t.status, 'queued');
  await call('POST', '/api/worker/heartbeat', worker({ room: false, busy: 'cpu' }));
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).body.task.result, 'waiting: macbook is busy (its CPU load is over its limit): it starts when it has room. Required project checkouts are missing on mini');
  const got = await call('POST', '/api/worker/heartbeat', worker({ host: 'mini' }));
  assert.equal(got.body.task?.id, t.id);
  assert.equal(got.body.task.host, 'mini');
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).body.task.result, null);
  await call('POST', `/api/tasks/${t.id}/cancel`);
});

test('a chat with no project starts on the server at once, however busy the Macs are', async () => {
  for (const x of (await call('GET', '/api/tasks')).body.tasks) if (x.status === 'queued') await call('POST', `/api/tasks/${x.id}/cancel`);
  const beat = async (over: any) => (await call('POST', '/api/worker/heartbeat', worker({ room: false, busy: 'cpu', ...over }))).body.task?.id;
  const ask = async (prompt: string) => (await call('POST', '/api/tasks', { repo: 'none', prompt, vendor: 'codex' })).body;
  const result = async (id: number) => (await call('GET', `/api/tasks/${id}`)).body.task.result;
  const mini = { host: 'mini', maxRunning: 3 };
  await beat(mini);

  // Both Macs are over their CPU limit: the MacBook leaves it to the mini (config/repos.json server_mac), which takes it.
  const a = await ask('explain the riemann hypothesis');
  assert.equal(await beat({}), undefined);
  assert.equal(await result(a.id), null); // it isn't waiting for anything
  assert.equal(await beat(mini), a.id);
  // Full task slots don't hold one either, up to four over them.
  const b = await ask('what is a monad');
  assert.equal(await beat({ ...mini, busy: 'slots', running: [a.id, 901, 902, 903, 904, 905, 906] }), undefined);
  assert.equal(await beat({ ...mini, busy: 'slots', running: [a.id, 901, 902] }), b.id);
  // The mini has no memory left: the MacBook takes it, and with neither able it says why it waits.
  const c = await ask('why is the sky blue');
  assert.equal(await beat({ ...mini, busy: 'memory', freeMemPct: 5 }), undefined);
  assert.equal(await beat({ busy: 'memory', freeMemPct: 5 }), undefined);
  assert.match(await result(c.id), /^waiting: (?:\w+ is busy \(it is low on free memory\)(?:; )?){2}: it starts when one has room$/);
  assert.equal(await beat({}), c.id);
  // A question about a whole topic folder only reads, so it starts too.
  const { body: f } = await call('POST', '/api/tasks', { repo: 'folder:markets', prompt: 'which of my bots makes money', vendor: 'codex' });
  assert.equal(await beat({ running: [] }), f.id);
  // A task with a project still waits for a Mac with room.
  const { body: d } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'tighten the header spacing', vendor: 'codex' });
  assert.equal(await beat(mini), undefined);
  assert.equal(await beat({}), undefined);
  assert.match(await result(d.id), /^waiting: .*macbook is busy/);
  for (const x of [a, b, c, d, f]) await call('POST', `/api/tasks/${x.id}/cancel`);
});

test('the rented server gets every task it can run, and the Macs take the rest', async () => {
  for (const x of (await call('GET', '/api/tasks')).body.tasks) if (x.status === 'queued') await call('POST', `/api/tasks/${x.id}/cancel`);
  const beat = async (over: any = {}) => (await call('POST', '/api/worker/heartbeat', worker(over))).body.task?.id;
  const ask = async (repo: string, prompt: string) => (await call('POST', '/api/tasks', { repo, prompt, vendor: 'codex' })).body;
  const cloud = { host: 'cloud', server: true, repos: ['sites/website'], maxRunning: 3 }, mini = { host: 'mini', maxRunning: 3 };
  await beat(cloud); await beat(mini);

  // A chat, and a project cloned there: both Macs leave them to it although they have room.
  for (const [repo, prompt] of [['none', 'who was bernhard riemann'], ['sites/website', 'tighten the sidebar spacing']]) {
    const t = await ask(repo, prompt);
    assert.equal(await beat(), undefined);
    assert.equal(await beat(mini), undefined);
    assert.equal(await beat(cloud), t.id);
  }
  // A project it doesn't have stays on the Macs, and so does the user's own data.
  const k = await ask('markets/kalshi', 'widen the quotes');
  assert.equal(await beat(cloud), undefined);
  assert.equal(await beat(mini), k.id);
  const m = await ask('none', 'count my iMessages from last year');
  assert.equal(await beat(cloud), undefined);
  assert.equal(await beat(), m.id);
  // What auto mode runs without a sandbox needs the user's own machines, which the server can't reach.
  const smart = (prompt: string) => call('POST', '/api/tasks', { repo: 'none', prompt, vendor: 'codex', mode: 'smart' }).then((r) => r.body);
  const s = await smart('ssh into the mini and tell me its uptime');
  assert.deepEqual([s.mode, s.modeAuto], ['bypass', true]);
  assert.equal(await beat(cloud), undefined);
  assert.equal(await beat(mini), s.id);
  const u = await smart('use cloud: sudo apt install jq');
  assert.deepEqual([u.mode, u.hostPin], ['bypass', 'cloud']);
  assert.equal(await beat(mini), undefined);
  assert.equal(await beat(cloud), u.id);
  // With it out of memory a chat goes to the always-on Mac.
  const c = await ask('none', 'why do cats purr');
  assert.equal(await beat({ ...cloud, room: false, busy: 'memory', freeMemPct: 4 }), undefined);
  assert.equal(await beat(), undefined);
  assert.equal(await beat({ ...mini, room: false, busy: 'cpu' }), c.id);
});

test('a busy previous worker only holds a retry when it has unpushed work', async () => {
  const beat = async (over: any = {}) => (await call('POST', '/api/worker/heartbeat', worker(over))).body;
  const cloud = { host: 'cloud', server: true };
  await beat({ ...cloud, room: false, busy: 'slots' });
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'fix the sidebar spacing', vendor: 'codex' });
  assert.equal((await beat()).task?.id, t.id);
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'failed', branch: `sb/task-${t.id}`, branchPushed: false, attempts: 1 });
  await call('POST', `/api/tasks/${t.id}/retry`);
  await beat({ room: false, busy: 'slots' });
  assert.equal((await beat(cloud)).task, undefined);
  assert.match((await call('GET', `/api/tasks/${t.id}`)).body.task.result, /^waiting: macbook is busy/);
  await call('POST', `/api/tasks/${t.id}/update`, { branchPushed: true });
  const got = await beat(cloud);
  assert.equal(got.task?.id, t.id);
  assert.equal(got.plan.movedHost, true);
  await call('POST', `/api/tasks/${t.id}/cancel`);
  await beat({ ...cloud, repos: [], room: false });
});

test('costs: learned from readings around solo tasks; router skips a vendor the task would run out', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { Costs } = await import('../src/costs.ts');
  const c = new Costs(new DatabaseSync(':memory:'));
  const snap = (used: number, at: number, window = 'primary') => ({ vendor: 'codex' as const, window, usedPct: used, resetsAt: 100000, durationMins: 300, observedAt: at, source: 't' });
  let t = 1000;
  for (let i = 0; i < 3; i++) {
    c.start(i + 1, 'long_build', [snap(10, t - 60)], t);
    c.finish(i + 1, { codex: 'impl' }, t + 600);
    assert.equal(c.settle([snap(10, t + 300)], t + 600), 0); // no reading after the finish yet
    c.settle([snap(10 + 20 + i, t + 700)], t + 700);
    t += 2000;
  }
  assert.deepEqual(c.estimate('long_build', 'codex'), { 'codex.primary': 21 });
  // Two tasks on Codex at once: neither is counted.
  c.start(10, 'long_build', [snap(10, t)], t); c.start(11, 'long_build', [snap(10, t)], t + 10);
  c.finish(10, { codex: 'impl' }, t + 100); c.finish(11, { codex: 'impl' }, t + 120);
  assert.equal(c.settle([snap(90, t + 200)], t + 200), 0);
  assert.equal(c.table()[0].n, 3);

  const cfg = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
  const v: any = {
    claude: { vendor: 'claude', state: 'red', windows: [] },
    codex: { vendor: 'codex', state: 'green', windows: [{ key: 'codex.primary', state: 'green', usedPct: 85, resetsAt: null, headroom: null, stale: false, why: '' }] },
    agy: { vendor: 'agy', state: 'green', windows: [] },
  };
  const d = route({ cls: 'long_build' }, v, cfg, 0, (cls, vendor) => c.estimate(cls, vendor));
  assert.notEqual(d.pick?.vendor, 'codex');
  assert.ok(d.reasons.some((r) => /usually uses 21% of codex.primary and only 15% is left/.test(r)));
  assert.equal(route({ cls: 'long_build' }, v, cfg).pick?.vendor, 'codex'); // without learned costs
});

test('a task runs on the Mac its words ask for, and a follow-up can move it there', async () => {
  for (const x of (await call('GET', '/api/tasks')).body.tasks) if (x.status === 'queued') await call('POST', `/api/tasks/${x.id}/cancel`);
  const mini = (over: any = {}) => worker({ host: 'mini', ...over });
  await call('POST', '/api/worker/heartbeat', worker({ room: false }));
  await call('POST', '/api/worker/heartbeat', mini({ room: false }));

  // The user's own data: only the Mac they use (config/repos.json home_mac) takes it, and it says so while it waits.
  const { body: t } = await call('POST', '/api/tasks', { repo: 'none', prompt: 'count my iMessages from last year', vendor: 'codex' });
  assert.equal(t.hostPin, 'macbook');
  assert.equal((await call('POST', '/api/worker/heartbeat', mini())).body.task, undefined);
  // Memory nearly gone holds it there; a busy CPU doesn't, since it has no project to build.
  assert.equal((await call('POST', '/api/worker/heartbeat', worker({ room: false, busy: 'memory', freeMemPct: 6 }))).body.task, undefined);
  assert.match((await call('GET', `/api/tasks/${t.id}`)).body.task.result, /^waiting: macbook is busy/);
  assert.equal((await call('POST', '/api/worker/heartbeat', worker({ room: false, busy: 'cpu' }))).body.task.id, t.id);
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'answered', result: 'ok', sessionId: 's1' });

  // Nothing said: any Mac. Then "do it on this mac" while it runs: the message waits for the run there.
  const { body: u } = await call('POST', '/api/tasks', { repo: 'none', prompt: 'make a chart of the planets', vendor: 'codex' });
  assert.equal(u.hostPin, null);
  assert.equal((await call('POST', '/api/worker/heartbeat', mini())).body.task.id, u.id);
  await call('POST', `/api/tasks/${u.id}/message`, { text: 'do it on my macbook', how: 'now' });
  assert.deepEqual((await call('POST', `/api/tasks/${u.id}/events`, { events: [], accepting: true })).body.messages, []);
  await call('POST', `/api/tasks/${u.id}/update`, { status: 'answered', result: 'done on the mini', sessionId: 's2', attempts: 1 });
  assert.equal((await call('GET', `/api/tasks/${u.id}`)).body.task.status, 'queued');
  assert.equal((await call('POST', '/api/worker/heartbeat', mini())).body.task, undefined);
  const hb = (await call('POST', '/api/worker/heartbeat', worker())).body;
  assert.equal(hb.task.id, u.id);
  assert.deepEqual(hb.plan.followup, ['do it on my macbook']);
  assert.equal(hb.plan.sameSession, false); // its session is on the mini: the agent here gets a recap
  await call('POST', `/api/tasks/${u.id}/update`, { status: 'answered', result: 'ok' });

  // A Mac that doesn't have the project can't be asked for: it runs where the project is, and says so.
  await call('POST', '/api/worker/heartbeat', mini({ repos: [], room: false }));
  const { body: v } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'fix the footer, run it on the mini', vendor: 'codex' });
  assert.equal(v.hostPin, null);
  assert.ok((await call('GET', `/api/tasks/${v.id}`)).body.events.some((e: any) => e.text === "can't run on mini: it doesn't have sites/website"));
  await call('POST', `/api/tasks/${v.id}/cancel`);
});

test('one task across several projects: kept together, and only a Mac with all of them takes it', async () => {
  for (const x of (await call('GET', '/api/tasks')).body.tasks) if (x.status === 'queued') await call('POST', `/api/tasks/${x.id}/cancel`);
  const beat = async (over: any = {}) => (await call('POST', '/api/worker/heartbeat', worker(over))).body.task;
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website+markets/kalshi', prompt: 'show the kalshi P&L on the website', vendor: 'codex' });
  assert.deepEqual([t.repo, t.repoMode, t.also], ['sites/website', 'pick', ['markets/kalshi']]);
  // A Mac with only one of them leaves it.
  assert.equal((await beat({ host: 'mini', repos: ['sites/website'] }))?.id, undefined);
  const got = await beat();
  assert.equal(got?.id, t.id);
  assert.deepEqual(got.also, ['markets/kalshi']);
  await call('POST', `/api/tasks/${t.id}/cancel`);
  // The same with an "also" list, and too many or unknown-looking ones are refused.
  const { body: u } = await call('POST', '/api/tasks', { repo: 'sites/website', also: ['markets/kalshi'], prompt: 'link the P&L page', vendor: 'codex' });
  assert.deepEqual(u.also, ['markets/kalshi']);
  await call('POST', `/api/tasks/${u.id}/cancel`);
  assert.equal((await call('POST', '/api/tasks', { repo: 'a/a+b/b+c/c+d/d+e/e', prompt: 'x', vendor: 'codex' })).status, 400);
  assert.equal((await call('POST', '/api/tasks', { repo: 'sites/website+../etc', prompt: 'x', vendor: 'codex' })).status, 400);
});

test('an explicit device wins over the prompt and never falls back to a different worker', async () => {
  const beat = async (over: any = {}) => (await call('POST', '/api/worker/heartbeat', worker(over))).body.task;
  await beat({ host: 'mini', room: false });
  const request = { repo: 'sites/website', prompt: 'fix the footer on my macbook', host: 'mini', vendor: 'codex' };
  const { body: t } = await call('POST', '/api/tasks', request);
  assert.equal(t.hostPin, 'mini');
  assert.equal(await beat(), undefined);
  // Even losing a checkout while queued must not release the task to another worker.
  assert.equal(await beat({ host: 'mini', repos: [] }), undefined);
  assert.equal(await beat(), undefined);
  assert.match((await call('GET', `/api/tasks/${t.id}`)).body.task.result, /mini can no longer run/);
  const before = (await call('GET', '/api/tasks')).body.tasks.length;
  for (const host of ['mini', 'removed']) {
    const r = await call('POST', '/api/tasks', { ...request, host });
    assert.equal(r.status, 400);
    assert.match(r.body.error, new RegExp(host));
  }
  assert.equal((await call('GET', '/api/tasks')).body.tasks.length, before);
  assert.equal((await beat({ host: 'mini' }))?.id, t.id);
  await call('POST', `/api/tasks/${t.id}/cancel`);
  const auto = await call('POST', '/api/tasks', { ...request, host: 'auto' });
  assert.equal(auto.body.hostPin, 'macbook');
  await call('POST', `/api/tasks/${auto.body.id}/cancel`);
});

test('idle devices report the first eligible subscription reset and pick up the same task when quota returns', async () => {
  const beat = async (over: any = {}) => (await call('POST', '/api/worker/heartbeat', worker(over))).body.task;
  const why = async (id: number) => (await call('GET', `/api/tasks/${id}`)).body.task.result;
  const now = Math.floor(Date.now() / 1000);
  const snap = (vendor: string, window: string, seconds: number, account = 'main') =>
    ({ vendor, window, usedPct: 100, resetsAt: now + seconds, account });
  const mini = { host: 'mini', vendors: ['agy'] };
  const laptop = { accounts: { claude: ['main', 'second'] } };
  await beat(mini);
  await beat(laptop);
  await call('POST', '/api/quota/snapshots', { snaps: [
    snap('claude', 'limit_hit', 60), snap('claude', 'seven_day', 86400),
    snap('claude', 'five_hour', 2400, 'second'), snap('codex', 'primary', 3600),
    snap('agy', 'five_hour', 600),
  ] });
  await call('POST', '/api/quota/mark-limited', { vendor: 'agy' });
  const state = (await call('GET', '/api/state')).body;
  assert.ok(!state.snapshots.some((s: any) => s.vendor === 'agy' && s.window === 'limit_hit'));
  const request = { repo: 'sites/website', prompt: 'fix the footer' };
  const { body: auto } = await call('POST', '/api/tasks', request);
  const { body: pinned } = await call('POST', '/api/tasks', { ...request, host: 'macbook' });
  assert.equal(await beat(laptop), undefined);
  const reason = await why(auto.id);
  assert.match(reason, /^waiting: Quota · Antigravity resets .* · Retrying automatically$/);
  assert.match(await why(pinned.id), /^waiting: Quota · Claude \(second\) resets /);
  assert.equal(await beat(mini), undefined);
  assert.equal(await why(auto.id), reason); // same message regardless of who checked in last
  await beat({ ...mini, repos: [] });
  await beat(laptop);
  assert.equal(await why(auto.id), await why(pinned.id));
  await beat(mini);
  await call('POST', '/api/quota/snapshots', { snaps: [snap('agy', 'five_hour', -1)] });
  assert.equal(await beat(laptop), undefined);
  assert.equal(await why(auto.id), null);
  const running = await beat(mini);
  assert.deepEqual([running.id, running.vendor, running.result], [auto.id, 'agy', null]);
  assert.match(await why(pinned.id), /Claude \(second\)/);
  await call('POST', `/api/tasks/${auto.id}/cancel`);
  await call('POST', `/api/tasks/${pinned.id}/cancel`);
});
