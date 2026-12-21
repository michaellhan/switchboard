// Which messages move a chat to another agent, model or login, and which only talk about one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { switchOf } from '../src/switch.ts';
import { opening, recapOf } from '../src/session.ts';
import { stepLine, stepList } from '../src/steps.ts';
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
  assert.deepEqual(on('switch to antigrav'), { vendor: 'agy' });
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
  assert.deepEqual(tasks.talk(t.id), [{ who: 'agent', text: 'Hey.' }, { who: 'user', text: 'restart my sessions' }, { who: 'step', text: '$ ls' }, { who: 'agent', text: 'I found 58.' }]);
  const recap = recapOf('hello', tasks.talk(t.id));
  assert.equal(recap, 'User: hello\n\nAgent: Hey.\n\nUser: restart my sessions\n\nWhat the agent did:\n- $ ls\n\nAgent: I found 58.');
  const o = opening({ prompt: 'hello', attempts: 2, sessionId: 'codex-1', result: null }, { followup: ['switch to claude'], sameSession: false, recap });
  assert.equal(o.session, null); assert.equal(o.ask, 'switch to claude');
  assert.match(o.prompt, /restart my sessions[\s\S]*I found 58\.[\s\S]*Now the user says:\nswitch to claude/);
  const retry = opening({ prompt: 'hello', attempts: 2, sessionId: 'codex-1', result: null }, { sameSession: false, recap });
  assert.equal(retry.session, null);
  assert.match(retry.prompt, /restart my sessions[\s\S]*Continue from where the other agent left off/);
  // Too long: the first prompt and the latest messages stay.
  const long = recapOf('first', Array.from({ length: 40 }, (_, i) => ({ who: 'user' as const, text: `${i} ${'x'.repeat(900)}` })));
  assert.ok(long.length < 16000); assert.match(long, /^User: first\n\n\[… earlier/); assert.match(long, /User: 39 x/); assert.doesNotMatch(long, /User: 3 x/);
});

test('steps for the next agent: one short line each, without contents, secrets or this machine\'s paths', () => {
  const is = (step: string, want: string | null) => assert.equal(stepLine(step), want, step);
  is('Bash {"command":"npm test","description":"Run the tests"}', '$ npm test');
  is('Bash {"command":"cd /Users/x/.switchboard/wt/71 && git log --oneline | head -3"}', '$ git log --oneline | head -3');
  is(`Bash {"command":"python3 - <<'E'\\n${'x'.repeat(300)}`, `$ python3 - <<'E' ${'x'.repeat(160 - 16)}…`); // cut off by the log
  is(`Bash {"command":"${'x'.repeat(200)}","description":"Count the rows"}`, `Count the rows: $ ${'x'.repeat(160)}…`);
  is('$ /bin/bash -lc "echo \\"hi\\"\nnode --check a.js" → exit 1', '$ echo "hi" node --check a.js → exit 1');
  is("$ /bin/zsh -lc 'git status' → exit 0", '$ git status');
  is('$ git status → exit ?', '$ git status → did not finish');
  is('edit /home/ubuntu/.switchboard/wt/55/web/index.html, /home/ubuntu/.switchboard/wt/55/src/a.ts', 'edit web/index.html, src/a.ts');
  is('Read {"file_path":"/Users/x/.switchboard/wt/7/src/a.ts","offset":10}', 'read src/a.ts');
  is('Write {"file_path":"/tmp/n.md","content":"private words', 'write /tmp/n.md');
  is('Edit {"replace_all":false,"file_path":"/tmp/n.md","old_string":"private words', 'edit /tmp/n.md');
  is('WebSearch {"query":"node 24 sqlite","mode":"extended"}', 'searched the web: node 24 sqlite');
  is('mcp__brain__search_history {"query":"deploys","limit":3}', 'brain search_history: deploys');
  is('ToolSearch {"query":"select:WebFetch"}', null);
  is('AskUserQuestion {"questions":[{"question":"Which one?"}]}', null);
  // Quotes inside the JSON don't let a key through, and a long command is cleaned before it is cut.
  is('Bash {"command":"export API_KEY=\\"abcdef123456\\"; curl -H \\"Authorization: Bearer abcdefghijklmnopqrstuvwxyz\\" x.com"}', '$ export API_KEY=[hidden]; curl -H "Authorization: [hidden]" x.com');
  is(`$ ${'x'.repeat(140)} sk-ant-${'a'.repeat(60)} → exit 0`, `$ ${'x'.repeat(140)} [key hidden]`);
});

test('steps have room of their own: the latest stay, repeats become one, and nothing said is pushed out', () => {
  assert.equal(stepList(['$ a → exit 0', '$ b → exit 0', '$ a → exit 0', '$ a → exit 0'], 1000), '- $ b\n- $ a (3 times)');
  const many = Array.from({ length: 900 }, (_, i) => ({ who: 'step' as const, text: `$ step ${i} ${'y'.repeat(300)} → exit 0` }));
  const recap = recapOf('build it', [{ who: 'user', text: 'and the tests' }, ...many, { who: 'qa', text: 'Q: Which color?\nA: Blue' }, { who: 'step', text: 'edit a.ts' }, { who: 'agent', text: 'Done.' }]);
  assert.ok(recap.length < 6500, String(recap.length));
  assert.match(recap, /^User: build it\n\nUser: and the tests\n\nWhat the agent did:\n- \[… 8\d\d earlier steps left out …\]\n- \$ step 8/);
  assert.match(recap, /- \$ step 899 y+…\n\nThe agent asked the user:\nQ: Which color\?\nA: Blue\n\nWhat the agent did:\n- edit a\.ts\n\nAgent: Done\.$/);
  // Stopped by a limit: what the agent last said stays, not the vendor's note.
  const tasks = new Tasks(new Store(':memory:').db), t = tasks.create({ repo: '', repoMode: 'none', prompt: 'go', taskClass: 'feature' }, 1);
  for (const [k, x] of [['text', 'The bug is in b.ts.'], ['tool', 'edit b.ts'], ['text', "You've hit your 5-hour limit · resets 9:40pm (America/New_York)"]]) tasks.addEvent(t.id, k, x, 2);
  assert.equal(recapOf('go', tasks.talk(t.id)), 'User: go\n\nAgent: The bug is in b.ts.\n\nWhat the agent did:\n- edit b.ts');
  // Cut off before it said anything: the steps are all there is.
  assert.equal(recapOf('go', [{ who: 'step', text: '$ ls' }]), 'User: go\n\nWhat the agent did:\n- $ ls');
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
  for (let i = 0; i < 300 && proc.exitCode === null; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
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

test('daemon: antigravity can pick up a pushed unfinished session from another Mac, but unpushed work stays put', async () => {
  await cloud({ ...full, vendors: ['agy', 'claude', 'codex'] });
  await macbook();
  const t = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'update the website', vendor: 'codex' });
  assert.equal((await macbook()).task.id, t.id);
  await end(t.id, 'codex-s1', 'Started on macbook.');

  // Unpushed unfinished work stays on macbook (e.g. a repo with no origin or failed push).
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'held', branch: `sb/task-${t.id}`, branchPushed: false });
  assert.ok(!(await task(t.id)).workHostAgents.includes('agy'));
  const blocked = await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'agy', account: 'auto' });
  assert.match(blocked.error, /unfinished work on macbook.*Antigravity is unavailable/);

  // Once the branch is pushed to origin, Antigravity on cloud can pick it up (with movedHost set).
  await call('POST', `/api/tasks/${t.id}/update`, { branchPushed: true });
  const choices = (await task(t.id)).workHostAgents;
  assert.ok(choices.includes('codex'));
  assert.ok(choices.includes('claude/harvard'));
  assert.ok(choices.includes('agy'));
  await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'agy', account: 'auto' });
  assert.equal((await task(t.id)).vendorPin, 'agy');
  assert.ok((await notes(t.id)).some((x: string) => x.includes('from here on: Antigravity, on cloud')));

  await say(t.id, 'finish the rest with antigrav');
  assert.equal((await macbook()).task, undefined); // macbook doesn't have agy
  const picked = await cloud({ room: true, busy: undefined, vendors: ['agy', 'claude', 'codex'] });
  assert.equal(picked.task.id, t.id);
  assert.equal(picked.plan.vendor, 'agy');
  assert.equal(picked.plan.sameSession, false);
  assert.equal(picked.plan.movedHost, true);
  assert.match(picked.plan.recap, /Started on macbook\./);
  await end(t.id, 'agy-s1', 'Continued in Antigravity.', picked.plan.followup);

  await say(t.id, 'switch back to codex');
  const back = await cloud({ room: true, busy: undefined, vendors: ['agy', 'claude', 'codex'] });
  assert.equal(back.task.id, t.id);
  assert.equal(back.plan.vendor, 'codex');
  assert.equal(back.plan.movedHost, false);
  assert.match(back.plan.recap, /Continued in Antigravity\./);
  await end(t.id, 'codex-s2', 'Back on Codex.', back.plan.followup);

  // An agent no machine with the repo has is still unavailable.
  const nope = await call('POST', `/api/tasks/${t.id}/model`, { vendor: 'claude', account: 'nonexistent' });
  assert.match(nope.error, /no machine here has/);
});

test('daemon: cancelled task keeps branchPushed; unpushed mid-turn switch holds instead of stranding', async () => {
  await cloud({ ...full, vendors: ['agy', 'claude', 'codex'] });
  await macbook();

  // 1. Cancel mid-turn, then worker reports branchPushed: true -> Antigravity can still pick it up.
  const t1 = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'edit site', vendor: 'codex' });
  assert.equal((await macbook()).task.id, t1.id);
  await call('POST', `/api/tasks/${t1.id}/update`, { branch: `sb/task-${t1.id}` });
  await call('POST', `/api/tasks/${t1.id}/cancel`);
  await call('POST', `/api/tasks/${t1.id}/update`, { branchPushed: true });
  assert.equal((await task(t1.id)).branchPushed, true);
  assert.ok((await task(t1.id)).workHostAgents.includes('agy'));

  // 2. Switch mid-turn to agy (only on cloud), then macbook finishes with branchPushed: false -> held, not stranded.
  const t2 = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'local edit', vendor: 'codex' });
  assert.equal((await macbook()).task.id, t2.id);
  await call('POST', `/api/tasks/${t2.id}/update`, { branch: `sb/task-${t2.id}` });
  await call('POST', `/api/tasks/${t2.id}/model`, { vendor: 'agy', account: 'auto' });
  await say(t2.id, 'continue in antigrav');
  await call('POST', `/api/tasks/${t2.id}/update`, { status: 'done_local', branchPushed: false, result: 'local only' });
  const after = await task(t2.id);
  assert.equal(after.status, 'held');
  assert.equal(after.vendorPin, null);
  assert.match(after.result, /couldn't hand off to Antigravity.*wasn't pushed/);
});

test('daemon: a chat stays on the account that holds its session when that is only ahead of its week, and leaves at its limit', async () => {
  const both = { accounts: { claude: ['main', 'harvard'], codex: ['main'] } }, at = Math.floor(Date.now() / 1000);
  const read = (account: string, usedPct: number) => call('POST', '/api/quota/snapshots', { snaps: [{ vendor: 'claude', window: 'seven_day', usedPct, resetsAt: at + 5 * 86400, account }] });
  await macbook(full);
  await read('main', 20); await read('harvard', 5);
  const t = await call('POST', '/api/tasks', { repo: 'none', prompt: 'hello there', vendor: 'claude' });
  const first = await cloud(both);
  assert.deepEqual([first.task.id, first.plan.account], [t.id, 'harvard']);
  await end(t.id, 'h-1', 'Hi.');
  // Harvard is now far ahead of its week and main is not: a new task would go to main, this chat doesn't.
  await read('harvard', 60);
  await say(t.id, 'go on');
  const same = await cloud(both);
  assert.deepEqual([same.task.id, same.plan.account, same.plan.sameSession, same.task.sessionId], [t.id, 'harvard', true, 'h-1']);
  await end(t.id, 'h-1', 'More.', same.plan.followup);
  const other = await call('POST', '/api/tasks', { repo: 'none', prompt: 'something new', vendor: 'claude' });
  const fresh = await cloud(both);
  assert.deepEqual([fresh.task.id, fresh.plan.account], [other.id, 'main']);
  await end(other.id, 'm-1', 'New.');
  // At its limit the chat moves, with the conversation as text.
  await call('POST', '/api/quota/mark-limited', { vendor: 'claude', account: 'harvard', resetsAt: at + 3600 });
  await say(t.id, 'and on');
  const moved = await cloud(both);
  assert.deepEqual([moved.task.id, moved.plan.account, moved.plan.sameSession, moved.task.sessionId], [t.id, 'main', false, null]);
  assert.match(moved.plan.recap, /User: hello there[\s\S]*Agent: More\./);
});
