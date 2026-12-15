// Messages sent while an agent works: held by the daemon until the agent can take input, so they can be taken
// back or sent at once until then; and how each driver hands them over between two steps.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeDriver } from '../src/drivers/claude.ts';
import { codexDriver } from '../src/drivers/codex.ts';
import type { Control, RunOpts } from '../src/drivers/types.ts';

const PORT = 7990 + Math.floor(Math.random() * 100), URL_ = `http://127.0.0.1:${PORT}`, TOKEN = 'test-token';
let proc: ChildProcess, dir: string;
const call = async (method: string, path: string, body?: any) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  return await r.json() as any;
};
const worker = (over: any = {}) => ({ host: 'macbook', vendors: ['claude', 'codex'], repos: ['sites/website'], xcode: false, running: [], room: true, maxRunning: 2, load: 0.1, freeMemPct: 50, ...over });
const base: RunOpts = { cwd: tmpdir(), prompt: 'go', model: 'm', billing: 'subscription', timeoutMs: 15000, onEvent: () => {}, approve: async () => false };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-waiting-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('daemon: a message waits for an opening; until then it can be taken back or hurried', async () => {
  const t = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'fix the footer' });
  assert.equal((await call('POST', '/api/worker/heartbeat', worker())).task.id, t.id);
  const say = async (text: string, how = 'queue') => (await call('POST', `/api/tasks/${t.id}/message`, { text, how })).message.id;
  const beat = (opening?: boolean) => call('POST', `/api/tasks/${t.id}/events`, { events: [], heartbeat: true, accepting: true, opening }).then((r) => r.messages.map((m: any) => m.text));
  const [a, b, c] = [await say('one'), await say('two'), await say('three')];
  assert.deepEqual(await beat(false), []); // the agent is busy: they stay
  assert.deepEqual(await call('POST', `/api/tasks/${t.id}/unqueue`, { message: a }), { ok: true });
  assert.deepEqual(await call('POST', `/api/tasks/${t.id}/hurry`, { message: b }), { ok: true });
  assert.deepEqual(await beat(false), ['two']); // only the one sent now
  assert.deepEqual(await beat(true), ['three']);
  // The agent has them: too late for either.
  assert.deepEqual(await call('POST', `/api/tasks/${t.id}/unqueue`, { message: c }), { ok: false });
  assert.deepEqual(await call('POST', `/api/tasks/${t.id}/hurry`, { message: c }), { ok: false });
  await say('four');
  assert.deepEqual(await beat(), ['four']); // a worker that doesn't know openings gets everything, as before

  // A follow-up to a finished task, taken back before it ran: the task is finished again, with its answer.
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'answered', result: 'The footer is fixed.' });
  const d = await say('and the header');
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).task.status, 'queued');
  assert.deepEqual(await call('POST', `/api/tasks/${t.id}/unqueue`, { message: d }), { ok: true });
  const back = (await call('GET', `/api/tasks/${t.id}`)).task;
  assert.deepEqual([back.status, back.result], ['answered', 'The footer is fixed.']);
  // With another message still waiting it stays in the queue.
  const e = await say('x'); await say('y');
  await call('POST', `/api/tasks/${t.id}/unqueue`, { message: e });
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).task.status, 'queued');
});

test('claude: checks in after a step, and a message steered in then arrives before the check-in is answered', async () => {
  // A stand-in for the CLI: one step, a check-in, then it ends its turn saying what it was told, in order.
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
const got = [];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  const d = JSON.parse(l);
  if (d.type === 'control_request') got.push('hooks:' + Object.keys(d.request.hooks));
  if (d.type === 'user') { got.push(d.message.content); if (got.length === 2) {
    out({ type: 'control_request', request_id: 'sub', request: { subtype: 'hook_callback', callback_id: 'sb-opening', input: { agent_id: 'helper' } } }); } }
  if (d.type === 'control_response') { got.push('ok:' + d.response.request_id);
    if (d.response.request_id === 'sub') out({ type: 'control_request', request_id: 'main', request: { subtype: 'hook_callback', callback_id: 'sb-opening', input: {} } });
    else out({ type: 'result', subtype: 'success', result: got.join('|'), session_id: 's' }); }
}).on('close', () => process.exit(0));
`);
  chmodSync(bin, 0o755);
  let control: Control | undefined, openings = 0;
  const res = await claudeDriver(bin).run({ ...base, onControl: (c) => { control = c; }, onOpening: async () => { openings++; assert.equal(await control!.steer('also this'), true); } });
  assert.equal(res.text, 'hooks:PostToolUse,PostToolUseFailure|go|ok:sub|also this|ok:main');
  assert.equal(openings, 1); // a subagent's step is not one
  assert.equal(await control!.steer('too late'), false);
});

test('codex: a finished step is an opening; words and reasoning are not', async () => {
  const steered: string[] = [];
  let openings = 0, control: Control | undefined;
  const client: any = {
    listeners: new Set(), requestHandlers: new Map(), start: async () => {},
    request: async (method: string, params: any) => {
      if (method === 'thread/start') return { thread: { id: 'th' } };
      if (method === 'turn/steer') { steered.push(params.input[0].text); return {}; }
      if (method === 'turn/start') {
        const say = (m: string, p: any) => { for (const l of client.listeners) l(m, { threadId: 'th', ...p }); };
        setTimeout(() => {
          say('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['hm'] } });
          say('item/completed', { item: { type: 'agentMessage', text: 'Looking' } });
          say('item/completed', { item: { type: 'commandExecution', command: 'ls', exitCode: 0 } });
          setTimeout(() => say('turn/completed', { turn: { id: 'tu', status: 'completed' } }), 10);
        }, 5);
        return { turn: { id: 'tu' } };
      }
      return {};
    },
  };
  const res = await codexDriver(client).run({ ...base, onControl: (c) => { control = c; }, onOpening: async () => { openings++; await control!.steer('also this'); } });
  assert.equal(res.ok, true);
  assert.deepEqual([openings, steered], [1, ['also this']]);
  assert.equal(await control!.steer('too late'), false);
});

test('daemon: a new task sent again under the same id is the same task, and idle connections are kept open', async () => {
  const ids = (xs: any[]) => new Set(xs.map((x) => x.id)).size;
  const ask = { repo: 'sites/website', prompt: 'fix the header', once: 'a1b2c3d4-0000' };
  const twice = await Promise.all([call('POST', '/api/tasks', ask), call('POST', '/api/tasks', ask)]);
  assert.ok(twice[0].id);
  assert.equal(ids([...twice, await call('POST', '/api/tasks', ask)]), 1);
  assert.equal(ids([twice[0], await call('POST', '/api/tasks', { ...ask, once: 'a1b2c3d4-0001' }), await call('POST', '/api/tasks', { ...ask, once: undefined })]), 3);
  // A request that was refused is not remembered: sent again once it is right, it goes through.
  assert.ok((await call('POST', '/api/tasks', { ...ask, prompt: '', once: 'a1b2c3d4-0002' })).error);
  assert.ok((await call('POST', '/api/tasks', { ...ask, once: 'a1b2c3d4-0002' })).id);
  const r = await fetch(URL_ + '/api/state', { headers: { 'x-sb-token': TOKEN } });
  await r.arrayBuffer();
  assert.equal(r.headers.get('keep-alive'), 'timeout=120');
});
