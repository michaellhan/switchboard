// Starts the real daemon (no quota polling) on a spare port and drives it like a worker and a phone would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  for (let i = 0; i < 50; i++) {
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
  assert.notEqual(hb.plan.reviewer?.vendor, 'codex');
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
  const rr = (await call('POST', `/api/tasks/${hb.task.id}/reroute`, { exclude: [hb.plan.vendor] })).body;
  assert.equal(rr.pick, null); // only claude (red) and codex (excluded) on this host
  // Worker restarts and stops reporting the task: after 30 s of silence it is held.
  await new Promise((r) => setTimeout(r, 10));
  const quiet = worker({ running: [] });
  await call('POST', '/api/worker/heartbeat', quiet);
  assert.equal((await call('GET', `/api/tasks/${hb.task.id}`)).body.task.status, 'running'); // still within 30 s
});
