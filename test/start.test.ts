// A task's agent starting other switchboard tasks: the NAME.task file in its outbox, and the daemon's limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Outbox, parseTaskFile, startTasks, startRules, MAX_TASKS_TURN, type TaskBody } from '../src/follow.ts';

test('start: a task file is the request, with optional header lines', () => {
  assert.deepEqual(parseTaskFile('Fix the footer on the about page.\n'), { body: { prompt: 'Fix the footer on the about page.' }, error: '' });
  assert.deepEqual(parseTaskFile('repo: sites/website\nAgent: codex\neffort: high\n\nFix the footer.\nrepo: is a word here'),
    { body: { prompt: 'Fix the footer.\nrepo: is a word here', repo: 'sites/website', vendor: 'codex', effort: 'high' }, error: '' });
  assert.deepEqual(parseTaskFile('project: none\nWhat is 2+2?'), { body: { prompt: 'What is 2+2?', repo: 'none' }, error: '' });
  assert.deepEqual(parseTaskFile('{"prompt": "Do it", "agent": "claude", "mode": "plan"}'), { body: { prompt: 'Do it', vendor: 'claude', mode: 'plan' }, error: '' });
  assert.match(parseTaskFile('').error, /empty/);
  assert.match(parseTaskFile('repo: sites/website\n\n').error, /no text/);
  assert.match(parseTaskFile('{nope').error, /not valid JSON/);
  assert.match(parseTaskFile('{"prompt": "x", "repo": 5}').error, /repo must be/);
});

test('start: each request is submitted once and answered beside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-start-'));
  try {
    const box = new Outbox(dir), old = Date.now() / 1000 - 10;
    const put = (name: string, text: string) => { writeFileSync(join(dir, name), text); utimesSync(join(dir, name), old, old); };
    put('fix.task', 'repo: sites/website\nFix the footer.');
    put('bad.task', 'repo: sites/website\n');
    put('no.task', 'Refused one.');
    const got: TaskBody[] = [], notes: string[] = [];
    const submit = async (b: TaskBody) => { if (b.prompt.startsWith('Refused')) throw new Error('tasks started by tasks go 3 deep at most'); got.push(b); return { id: 40 + got.length, repo: b.repo }; };
    assert.equal(await startTasks(box, { submit, note: (x) => notes.push(x) }), 1);
    assert.deepEqual(got, [{ prompt: 'Fix the footer.', repo: 'sites/website' }]);
    assert.match(readFileSync(join(dir, 'fix.txt'), 'utf8'), /^Started task #41 in sites\/website\./);
    assert.match(readFileSync(join(dir, 'bad.txt'), 'utf8'), /^Not started: the request has no text/);
    assert.match(readFileSync(join(dir, 'no.txt'), 'utf8'), /^Not started: tasks started by tasks go 3 deep/);
    assert.ok(!existsSync(join(dir, 'fix.task')) && !existsSync(join(dir, 'no.task')));
    assert.ok(notes.some((x) => x.startsWith('started task #41')));
    // Nothing is submitted twice, and a turn starts a few at most.
    assert.equal(await startTasks(box, { submit, note() {} }), 0);
    for (let i = 0; i < MAX_TASKS_TURN + 2; i++) put(`m${i}.task`, `Task ${i}`);
    assert.equal(await startTasks(box, { submit, note() {} }), MAX_TASKS_TURN - 2); // two were tried above
    assert.match(readFileSync(join(dir, `m${MAX_TASKS_TURN + 1}.txt`), 'utf8'), /only 5 tasks/);
    box.turn();
    put('later.task', 'Next turn.');
    assert.equal(await startTasks(box, { submit, note() {} }), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('start: the agent is told how, and where a task goes by default', () => {
  assert.match(startRules('/o/7', 'sites/website'), /NAME\.task in \/o\/7 [\s\S]*this task's project, sites\/website/);
  assert.match(startRules('/o/7', null), /switchboard picks the project/);
});

// --- the daemon ---
const PORT = 8490 + Math.floor(Math.random() * 100), URL_ = `http://127.0.0.1:${PORT}`, TOKEN = 'test-token';
let proc: ChildProcess, dir: string;
const call = async (method: string, path: string, body?: any) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  return { ...(await r.json() as any), http: r.status };
};
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-start-d-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 300 && proc.exitCode === null; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

const notes = async (id: number) => (await call('GET', `/api/tasks/${id}`)).events.filter((e: any) => e.kind === 'info').map((e: any) => e.text);

test('daemon: a task started by a task is in the list, says who started it, and the chain stops 3 deep', async () => {
  const top = await call('POST', '/api/tasks', { repo: 'none', prompt: 'plan the work' });
  const a = await call('POST', '/api/tasks', { repo: 'none', prompt: 'part one', from: top.id });
  assert.equal(a.http, 200);
  assert.equal(a.startedBy, top.id);
  assert.equal(a.parent, null);
  assert.ok((await notes(a.id)).includes(`started by task #${top.id}'s agent`));
  assert.ok((await notes(top.id)).includes(`the agent started task #${a.id}`));
  assert.ok((await call('GET', '/api/tasks')).tasks.some((t: any) => t.id === a.id));
  const b = await call('POST', '/api/tasks', { repo: 'none', prompt: 'deeper', from: a.id });
  const c = await call('POST', '/api/tasks', { repo: 'none', prompt: 'deeper still', from: b.id });
  assert.equal(c.http, 200);
  const d = await call('POST', '/api/tasks', { repo: 'none', prompt: 'too deep', from: c.id });
  assert.equal(d.http, 400);
  assert.match(d.error, /3 deep at most/);
  assert.match((await call('POST', '/api/tasks', { repo: 'none', prompt: 'x', from: 999999 })).error, /no task #999999/);
});

test('daemon: one task starts 10 at most', async () => {
  const top = await call('POST', '/api/tasks', { repo: 'none', prompt: 'fan out' });
  for (let i = 0; i < 10; i++) assert.equal((await call('POST', '/api/tasks', { repo: 'none', prompt: `part ${i}`, from: top.id })).http, 200);
  const r = await call('POST', '/api/tasks', { repo: 'none', prompt: 'one more', from: top.id });
  assert.equal(r.http, 400);
  assert.match(r.error, /already started 10 tasks/);
});
