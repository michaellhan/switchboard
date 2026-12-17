// Which messages move a chat to another agent, model or login, and which only talk about one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { switchOf } from '../src/switch.ts';
import { opening, recapOf } from '../src/session.ts';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';

const known = { accounts: { claude: ['main', 'harvard'], codex: ['main'], agy: ['main'] }, models: { claude: ['sonnet', 'opus', 'fable'], codex: ['gpt-6.2-sol'] } };
const on = (text: string, vendor = 'codex') => switchOf(text, known, { vendor });

test('switch: a plain instruction names the agent', () => {
  for (const s of ['hello switch to claude for this', 'switch to claude', 'Switch to Claude.', 'can you switch this to claude please', 'use claude', 'ok use claude code instead',
    'no, use claude for this', 'run this with claude', 'continue in claude', 'hand this over to claude', 'let claude do it', 'move this chat to claude and find the sessions',
    'switch to claude, then look again', 'that was wrong. switch to claude', 'i want to switch to claude now', 'switch back to claude', 'switch to claude so it can see my sessions']) assert.deepEqual(on(s), { vendor: 'claude' }, s);
  assert.deepEqual(on('use codex for this', 'claude'), { vendor: 'codex' });
  assert.deepEqual(on('try it again with gemini'), { vendor: 'agy' });
  assert.deepEqual(on('switch to chatgpt', 'claude'), { vendor: 'codex' });
});

test('switch: a model brings its agent', () => {
  assert.deepEqual(on('switch to opus'), { vendor: 'claude', model: 'opus' });
  assert.deepEqual(on('use claude fable for this'), { vendor: 'claude', model: 'fable' });
  assert.deepEqual(on('use gpt-6.2-sol', 'claude'), { vendor: 'codex', model: 'gpt-6.2-sol' });
});

test('switch: in a project, a bare model name may be about its code', () => {
  const at = (s: string) => switchOf(s, known, { vendor: 'codex', project: true });
  assert.equal(at('use opus instead'), null);
  assert.deepEqual(at('use opus for this'), { vendor: 'claude', model: 'opus' });
  assert.deepEqual(at('switch to claude'), { vendor: 'claude' });
});

test('switch: a login by its name, with or without the agent', () => {
  for (const s of ['this is claude code sessions start them under the harvard account', 'use my harvard account', 'run this on the harvard account', 'switch to my harvard claude account',
    'switch to claude with my harvard account', 'use claude under the harvard login for this', 'switch to the harvard acc']) assert.deepEqual(on(s), { vendor: 'claude', account: 'harvard' }, s);
  assert.deepEqual(on('switch to my main account', 'claude'), { vendor: 'claude', account: 'main' });
  assert.deepEqual(on('switch to claude on the main account'), { vendor: 'claude', account: 'main' });
});

test('switch: talking about an agent or a login moves nothing', () => {
  for (const s of ['why did you switch to claude', "don't switch to claude", 'how do i switch to claude', 'should i use claude for this?', 'make the summarizer use claude', 'use claude for the summaries',
    'use claude to write each caption', 'switch the chat page to claude colors', 'switch to claude api in worker.js', 'add a button that says switch to claude', 'the app should use codex when claude is out',
    'look through all my claude sessions', 'did claude do this', 'log in with my harvard account', 'use my harvard account to sign in to canvas', 'send it from my harvard account', "don't use the harvard account",
    'what is left on the harvard account', 'use my harvard email', 'use opus codec for the audio', 'use the main account page as a model', 'use my work account', 'switch to dark mode',
    '> switch to claude\nwhat does this mean', '```\nswitch to claude\n```']) assert.equal(on(s), null, s);
});

test('a run that takes over a conversation is told all of it', () => {
  const tasks = new Tasks(new Store(':memory:').db);
  const t = tasks.create({ repo: '', repoMode: 'none', prompt: 'hello', taskClass: 'feature' }, 1);
  for (const [k, x] of [['info', 'submitted'], ['text', 'Hey.'], ['status', 'answered'], ['user', 'restart my sessions'], ['text', 'Looking.'], ['tool', '$ ls'], ['text', 'I found 58.']]) tasks.addEvent(t.id, k, x, 2);
  assert.deepEqual(tasks.talk(t.id), [{ who: 'agent', text: 'Hey.' }, { who: 'user', text: 'restart my sessions' }, { who: 'agent', text: 'I found 58.' }]);
  const recap = recapOf('hello', tasks.talk(t.id));
  assert.equal(recap, 'User: hello\n\nAgent: Hey.\n\nUser: restart my sessions\n\nAgent: I found 58.');
  const o = opening({ prompt: 'hello', attempts: 2, sessionId: 'codex-1', result: null }, { followup: ['switch to claude'], sameSession: false, recap });
  assert.equal(o.session, null); assert.equal(o.ask, 'switch to claude');
  assert.match(o.prompt, /restart my sessions[\s\S]*I found 58\.[\s\S]*Now the user says:\nswitch to claude/);
  // Too long: the first prompt and the latest messages stay.
  const long = recapOf('first', Array.from({ length: 40 }, (_, i) => ({ who: 'user' as const, text: `${i} ${'x'.repeat(900)}` })));
  assert.ok(long.length < 16000); assert.match(long, /^User: first\n\n\[… earlier/); assert.match(long, /User: 39 x/); assert.doesNotMatch(long, /User: 3 x/);
});

// --- the daemon ---
const PORT = 8290 + Math.floor(Math.random() * 100), URL_ = `http://127.0.0.1:${PORT}`, TOKEN = 'test-token';
let proc: ChildProcess, dir: string;
const call = async (method: string, path: string, body?: any) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  return await r.json() as any;
};
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-switch-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

const box = (over: any = {}) => ({ vendors: ['claude', 'codex'], repos: ['sites/website'], xcode: false, running: [], room: true, maxRunning: 2, load: 0.1, freeMemPct: 50, ...over });
const cloud = (over: any = {}) => call('POST', '/api/worker/heartbeat', box({ host: 'cloud', server: true, accounts: { claude: ['main'], codex: ['main'] }, ...over }));
const macbook = (over: any = {}) => call('POST', '/api/worker/heartbeat', box({ host: 'macbook', accounts: { claude: ['main', 'harvard'], codex: ['main'] }, ...over }));
const full = { room: false, busy: 'slots', freeMemPct: 1 };
const task = async (id: number) => (await call('GET', `/api/tasks/${id}`)).task;
const notes = async (id: number) => (await call('GET', `/api/tasks/${id}`)).events.filter((e: any) => e.kind === 'info').map((e: any) => e.text);
const say = (id: number, text: string, how = 'queue') => call('POST', `/api/tasks/${id}/message`, { text, how });
/** The worker's side of a turn: the messages it was started with go in the log, then the answer. */
const end = (id: number, sessionId: string, text: string, heard: string[] = []) => call('POST', `/api/tasks/${id}/events`, { events: [...heard.map((x) => ({ kind: 'user', text: x })), { kind: 'text', text }] })
  .then(() => call('POST', `/api/tasks/${id}/update`, { sessionId, attempts: 1 })).then(() => call('POST', `/api/tasks/${id}/update`, { status: 'answered', result: text }));
const codexChat = async (prompt: string) => {
  await macbook(full);
  const t = await call('POST', '/api/tasks', { repo: 'none', prompt, vendor: 'codex' });
  assert.equal((await cloud()).plan.vendor, 'codex');
  await end(t.id, 'codex-session', 'Hey.');
  return t.id as number;
};

test('daemon: "switch to claude" in a Codex chat runs it on Claude, with the conversation', async () => {
  const id = await codexChat('hello');
  await say(id, 'hello switch to claude for this');
  assert.equal((await task(id)).vendorPin, 'claude');
  assert.ok((await notes(id)).includes('from here on: Claude'));
  const { plan, task: t } = await cloud();
  assert.deepEqual([t.id, plan.vendor, plan.sameSession, t.sessionId], [id, 'claude', false, null]);
  assert.equal(plan.recap, 'User: hello\n\nAgent: Hey.');
  // The next message carries on in Claude's own session.
  await end(id, 'claude-session', 'Claude here.', plan.followup);
  await say(id, 'go on');
  const next = await cloud();
  assert.deepEqual([next.plan.vendor, next.plan.sameSession, next.plan.recap, next.task.sessionId], ['claude', true, undefined, 'claude-session']);
  await end(id, 'claude-session', 'Done.', next.plan.followup);
});

test('daemon: a login only another Mac has moves the chat there', async () => {
  const id = await codexChat('hi there');
  await say(id, 'this is claude code sessions start them under the harvard account');
  assert.deepEqual([(await task(id)).vendorPin, (await task(id)).accountPin], ['claude', 'harvard']);
  assert.ok((await notes(id)).some((x: string) => x === "from here on: Claude as harvard, on macbook (cloud isn't signed in to it)"));
  assert.equal((await cloud()).task, undefined); // not here, though the chat was
  const { plan, task: t } = await macbook();
  assert.deepEqual([t.id, t.host, plan.vendor, plan.account, plan.sameSession], [id, 'macbook', 'claude', 'harvard', false]);
  await end(id, 'h1', 'On it.', plan.followup);
  // Back to the main login, by the menu.
  await call('POST', `/api/tasks/${id}/model`, { account: 'main' });
  assert.equal((await task(id)).accountPin, 'main');
  const bad = await call('POST', `/api/tasks/${id}/model`, { account: 'nope' });
  assert.match(bad.error, /no machine here has Claude as nope/);
  // Once the server has the login too, it stays there.
  const two = await codexChat('hi again');
  await say(two, 'use my harvard account');
  const there = await cloud({ accounts: { claude: ['main', 'harvard'], codex: ['main'] } });
  assert.deepEqual([there.task.id, there.plan.account], [two, 'harvard']);
  await end(two, 'h2', 'ok', there.plan.followup);
});

test('daemon: said while it works, the switch waits for the end of the turn; the menu does the same', async () => {
  await macbook(full); await cloud();
  const t = await call('POST', '/api/tasks', { repo: 'none', prompt: 'count to ten', vendor: 'codex' });
  assert.equal((await cloud()).task.id, t.id);
  await say(t.id, 'switch to claude');
  const beat = await call('POST', `/api/tasks/${t.id}/events`, { events: [], accepting: true, opening: true });
  assert.deepEqual(beat.messages, []); // Codex doesn't get it
  assert.ok((await notes(t.id)).includes('when this turn ends: Claude'));
  await end(t.id, 'c1', 'One, two.');
  assert.equal((await task(t.id)).status, 'queued');
  const next = await cloud();
  assert.deepEqual([next.plan.vendor, next.plan.followup], ['claude', ['switch to claude']]);
  await end(t.id, 'c2', 'Three.', next.plan.followup);
  await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'codex', model: 'gpt-6.2-sol' });
  const back = await task(t.id);
  assert.deepEqual([back.vendorPin, back.modelPin, back.accountPin], ['codex', 'gpt-6.2-sol', null]);
  // An agent no machine has is refused, and the chat stays where it is.
  await say(t.id, 'switch to gemini');
  assert.equal((await task(t.id)).vendorPin, 'codex');
  assert.ok((await notes(t.id)).some((x: string) => x.startsWith("can't switch to Antigravity: no machine here has")));
  assert.equal((await cloud()).plan.vendor, 'codex');
  await end(t.id, 'c3', 'ok');
});

test('daemon: /api/models lists the logins an agent has', async () => {
  await macbook(); await cloud();
  const { vendors } = await call('GET', '/api/models');
  assert.deepEqual(vendors.find((v: any) => v.id === 'claude').accounts, ['main', 'harvard']);
});

test('daemon: agent choices follow the Mac holding the unfinished worktree', async () => {
  await cloud({ ...full, vendors: ['agy', 'claude', 'codex'] });
  await macbook();
  const t = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'update the website', vendor: 'codex' });
  assert.equal((await macbook()).task.id, t.id);
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'held', branch: `sb/${t.id}` });

  const choices = (await task(t.id)).workHostAgents;
  assert.ok(choices.includes('codex'));
  assert.ok(choices.includes('claude/harvard'));
  assert.ok(!choices.includes('agy'));
  const blocked = await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'agy', account: 'auto' });
  assert.match(blocked.error, /unfinished work on macbook.*Antigravity is unavailable/);
  assert.equal((await task(t.id)).vendorPin, 'codex');

  await macbook({ ...full, vendors: ['agy', 'claude', 'codex'] });
  assert.ok((await task(t.id)).workHostAgents.includes('agy'));
  await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'agy', account: 'auto' });
  assert.equal((await task(t.id)).vendorPin, 'agy');
});
