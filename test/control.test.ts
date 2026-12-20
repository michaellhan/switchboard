// control: the model and effort a task is pinned to, and the questions an agent asks the user.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import { Questions } from '../src/features/control.ts';
import {
  asEffort, nearestEffort, agyModel, catalog, pinModel, cleanQuestions, parseQuestionBlock, parseProseQuestion, stripQuestionBlock, cleanAnswers,
  answerLine, qaText, answerMessage, noAnswer, fromClaude, claudeAnswers, fromCodex, codexAnswers, questionRules,
} from '../src/control.ts';
import { claudeArgs } from '../src/drivers/claude.ts';
import { codexDriver } from '../src/drivers/codex.ts';

const cfg = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
const base = { cwd: '/tmp', prompt: 'p', model: 'm', billing: 'subscription' as const, timeoutMs: 5000, onEvent: () => {}, approve: async () => true };
const CODEX = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-luna', 'gpt-6-sol'];

test('effort: a small common scale, mapped to what a model supports', () => {
  assert.equal(asEffort('high'), 'high');
  assert.equal(asEffort('xhigh'), null);
  assert.equal(asEffort(undefined), null);
  assert.equal(nearestEffort('max', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']), 'max');
  assert.equal(nearestEffort('max', ['minimal', 'low', 'medium', 'high']), 'high');
  assert.equal(nearestEffort('max', ['low', 'medium', 'high', 'xhigh']), 'xhigh');
  assert.equal(nearestEffort('low', ['medium', 'high']), 'medium');
  assert.equal(nearestEffort('medium', []), 'medium');
  assert.equal(nearestEffort(null, ['low']), null);
  // Antigravity: the level is the end of the model id.
  const agy = ['gemini-4-neon-low', 'gemini-4-neon-high', 'gemini-4-hydrogen-medium'];
  assert.equal(agyModel('gemini-4-neon-high', 'low', agy), 'gemini-4-neon-low');
  assert.equal(agyModel('gemini-4-neon-low', 'max', agy), 'gemini-4-neon-high');
  assert.equal(agyModel('gemini-4-hydrogen-medium', 'high', agy), 'gemini-4-hydrogen-medium'); // not offered at that level
  assert.equal(agyModel('gemini-4-neon-high', null, agy), 'gemini-4-neon-high');
});

test('catalog: configured models first, then what the workers list; a pick is checked against it', () => {
  const now = 1000;
  const cat = catalog(cfg, [{ seenAt: now, vendors: ['claude', 'codex'], models: { codex: CODEX } }], now);
  assert.deepEqual(cat.map((v) => v.id), ['claude', 'codex', 'agy']);
  const claude = cat[0], codex = cat[1];
  assert.deepEqual(claude.models.map((m) => m.id), Object.values(cfg.models.claude));
  assert.equal(claude.listed, false);
  assert.deepEqual(claude.efforts, ['low', 'medium', 'high', 'max']);
  assert.equal(codex.models[0].id, cfg.models.codex.fast);
  assert.equal(codex.models[0].role, 'fast');
  assert.ok(codex.models.some((m) => m.id === 'gpt-6-sol' && !m.role));
  assert.equal(codex.listed, true);

  assert.deepEqual(pinModel(cat, 'codex', 'gpt-6-sol'), { vendor: 'codex', model: 'gpt-6-sol' });
  assert.deepEqual(pinModel(cat, null, 'gpt-6.2-astra'), { vendor: 'codex', model: 'gpt-6.2-astra' }); // a model pins its vendor
  assert.deepEqual(pinModel(cat, undefined, cfg.models.claude.default), { vendor: 'claude', model: cfg.models.claude.default });
  assert.match((pinModel(cat, 'codex', 'gpt-0-nope') as any).error, /doesn't offer gpt-0-nope/);
  assert.match((pinModel(cat, null, 'gpt-0-nope') as any).error, /pick the vendor/);
  assert.match((pinModel(cat, 'codex', 'rm -rf /') as any).error, /not a model name/);
  // Claude's models can't be listed, so a full id is taken on trust.
  assert.deepEqual(pinModel(cat, 'claude', 'claude-some-full-id'), { vendor: 'claude', model: 'claude-some-full-id' });
  // A worker not seen for a long time doesn't count.
  assert.equal(catalog(cfg, [{ seenAt: 0, vendors: ['codex'], models: { codex: ['old'] } }], 99999)[1].models.some((m) => m.id === 'old'), false);
});

test('questions: cleaned, parsed from a ```question block, and answered', () => {
  const qs = cleanQuestions({ question: ' Which colour? ', header: 'Colour', options: [{ label: 'Teal', description: 'calm' }, 'Amber', { label: 'Teal' }, { nope: 1 }], multiSelect: true })!;
  assert.equal(qs.length, 1);
  assert.deepEqual(qs[0], { id: 'q1', header: 'Colour', question: 'Which colour?', options: [{ label: 'Teal', description: 'calm' }, { label: 'Amber', description: '' }], multi: true });
  assert.equal(cleanQuestions({ options: ['a', 'b'] }), null);
  assert.equal(cleanQuestions('what'), null);
  assert.equal(cleanQuestions({ questions: [{ question: 'a?' }, { question: 'b?' }, { question: 'c?' }, { question: 'd?' }, { question: 'e?' }] })!.length, 4);

  const text = 'I need one thing decided.\n\n```question\n{"question": "Ship it now?", "options": [{"label": "Yes", "description": "today"}, {"label": "No", "description": "wait"}]}\n```\n';
  const got = parseQuestionBlock(text)!;
  assert.equal(got.questions[0].question, 'Ship it now?');
  assert.equal(got.questions[0].multi, false);
  assert.equal(got.rest, 'I need one thing decided.');
  assert.equal(stripQuestionBlock(text), 'I need one thing decided.');
  assert.equal(parseQuestionBlock('```question\nnot json\n```'), null);
  assert.equal(parseQuestionBlock('```json\n{"question":"x?"}\n```'), null);
  assert.match(questionRules(), /Ask by ending your turn with only this fenced block[\s\S]*```question/);
  assert.match(questionRules('request_user_input'), /your request_user_input tool[\s\S]*```question/);

  const one = got.questions;
  assert.deepEqual(cleanAnswers(one, [{ picked: ['Yes', 'No', 'Maybe'] }]), [{ picked: ['Yes'], other: '' }]); // single choice
  assert.deepEqual(cleanAnswers(one, [{ other: ' later this week ' }]), [{ picked: [], other: 'later this week' }]);
  assert.equal(cleanAnswers(one, [{ picked: ['Maybe'] }]), null);
  assert.equal(cleanAnswers(one, []), null);
  assert.deepEqual(cleanAnswers(qs, [{ picked: ['Amber', 'Teal'] }]), [{ picked: ['Amber', 'Teal'], other: '' }]);
  assert.equal(answerLine({ picked: ['Amber', 'Teal'], other: 'both' }), 'Amber, Teal, both');
  assert.equal(qaText(one, [{ picked: ['No'], other: '' }]), 'Q: Ship it now?\nA: No');
  assert.equal(qaText(one, []), 'Q: Ship it now?\nA: (no answer)');
  assert.match(answerMessage(one, [{ picked: [], other: 'on\nFriday' }]), /A: on Friday/);
  // Nobody answered: go on where a wrong guess is contained, stop where it is not.
  assert.match(noAnswer('ask'), /12 hours.*best judgement/);
  assert.match(noAnswer('auto'), /easiest to undo/);
  assert.match(noAnswer('plan'), /Finish the plan/);
  assert.match(noAnswer('bypass'), /Do not guess/);
});

test('questions: one written as plain text with a list of choices can be tapped too', () => {
  const q = (t: string) => parseProseQuestion(t)?.questions[0] ?? null;
  const labels = (t: string) => q(t)?.options.map((o) => o.label) ?? null;
  // What Codex wrote when asked for "a question with three options".
  const codex = q('What would you like my answer to be about?\n- A practical tip you can try today\n- A surprising fact with a short explanation\n- A quick riddle with its solution')!;
  assert.equal(codex.question, 'What would you like my answer to be about?');
  assert.deepEqual(codex.options.map((o) => o.label), ['A practical tip you can try today', 'A surprising fact with a short explanation', 'A quick riddle with its solution']);
  const bold = parseProseQuestion('I looked at both.\n\n**Which approach should I take?**\n\n1. **SQLite** — one file, no server\n2. **Postgres**: scales further\n   needs a server\n\nReply with a number.')!;
  assert.equal(bold.questions[0].question, 'Which approach should I take?');
  assert.deepEqual(bold.questions[0].options, [{ label: 'SQLite', description: 'one file, no server' }, { label: 'Postgres', description: 'scales further needs a server' }]);
  assert.equal(bold.rest, 'I looked at both.');
  assert.deepEqual(labels('Two ways to do it:\n\n- Rebase\n- Merge\n\nWhich one do you prefer?'), ['Rebase', 'Merge']);
  assert.deepEqual(labels('Which planet is the largest?\n\nA) Mars\n\nB) Jupiter\n\nC) Venus'), ['Mars', 'Jupiter', 'Venus']);
  assert.deepEqual(labels('Pick one:\n- Teal\n- Amber'), ['Teal', 'Amber']);
  assert.equal(q('Which of these should I fix? Select all that apply.\n- a\n- b')!.multi, true);
  assert.equal(q('Which of these should I fix (select all that apply)?\n- a\n- b')!.multi, true);
  assert.deepEqual(labels('Should I keep the old name?\n- Yes\n- No, rename it'), ['Yes', 'No, rename it']);
  // Reports, offers and several questions at once stay text.
  for (const t of [
    'Done. All tests pass.', 'Fixed the crash:\n- moved the call\n- added a test', 'What changed?\n- the parser\n- the tests',
    'Which files changed?\n- a.ts\n- b.ts', 'Why did it fail?\n\n1. The key was missing\n2. The retry hid it',
    'Deployed.\n\nWould you like me to also:\n- add tests\n- update the docs', 'Deployed.\n- one\n- two\n\nWant me to add tests next?',
    'The run is done.\n- cost: $3\n- time: 2 h\n\nShould I deploy it, or wait?', 'To pick the plan I need:\n- your iPhone model\n- an API key',
    'A few questions for you:\n1. Which colour do you want?\n2. Which size do you want?',
    'Which one should I use?\n- a\n- b\n\nI went with a, because it is simpler.\n\nEverything is merged.',
    'Should I keep it?\n- only one', 'Which would you run?\n```\n- a\n- b\n```', '',
  ]) assert.equal(q(t), null, t);
});

test('questions: each vendor\'s own shape in and out', () => {
  const input = { questions: [{ question: 'Which  one?  ', header: 'Pick', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }] };
  const c = fromClaude(input)!;
  assert.equal(c[0].question, 'Which  one?');
  assert.deepEqual(claudeAnswers(input, c, [{ picked: ['B'], other: '' }]), { 'Which  one?  ': 'B' }); // keyed by Claude's own wording
  const params = { threadId: 't', questions: [
    { id: 'colour', header: 'Colour', question: 'Which colour?', isOther: true, isSecret: false, options: [{ label: 'Teal', description: '' }, { label: 'Amber', description: '' }] },
    { id: 'key', header: 'Key', question: 'Paste the API key', isOther: false, isSecret: true, options: null },
    { id: 'name', header: 'Name', question: 'What should it be called?', isOther: true, isSecret: false, options: null },
  ] };
  const x = fromCodex(params)!;
  assert.deepEqual(x.map((q) => q.id), ['colour', 'name']); // secrets are never asked for
  const out = codexAnswers(params, x, [{ picked: ['Amber'], other: '' }, { picked: [], other: 'Kestrel' }]);
  assert.deepEqual(out.answers.colour, { answers: ['Amber'] });
  assert.deepEqual(out.answers.name, { answers: ['user_note: Kestrel'] });
  assert.match(out.answers.key.answers[0], /does not collect secrets/);
  assert.deepEqual(codexAnswers(params, x, null, 'nobody answered').answers.colour, { answers: ['user_note: nobody answered'] });
});

test('drivers: Claude gets --effort and loses AskUserQuestion where it cannot be answered', () => {
  const ask = async () => ({ note: '' });
  assert.match(claudeArgs({ ...base, effort: 'high' }).join(' '), /--effort high/);
  assert.doesNotMatch(claudeArgs(base).join(' '), /--effort/);
  assert.doesNotMatch(claudeArgs({ ...base, ask }).join(' '), /AskUserQuestion/);
  assert.doesNotMatch(claudeArgs({ ...base, ask, mode: 'auto' }).join(' '), /AskUserQuestion/);
  assert.match(claudeArgs({ ...base, ask, mode: 'plan' }).join(' '), /--disallowedTools AskUserQuestion/);
  assert.match(claudeArgs({ ...base, ask, mode: 'bypass' }).join(' '), /--disallowedTools AskUserQuestion/);
  assert.match(claudeArgs(base).join(' '), /--disallowedTools AskUserQuestion/); // nobody to ask (a review, a side chat)
  assert.match(claudeArgs({ ...base, tools: { allow: [], deny: ['mcp__x'] } }).join(' '), /--disallowedTools mcp__x,AskUserQuestion/);
});

test('drivers: Codex sends the effort with the turn and answers request_user_input from the user', async () => {
  // A stand-in for the app-server client: records requests, then plays a turn that asks one question.
  const sent: any[] = [];
  const client: any = {
    listeners: new Set(), requestHandlers: new Map(),
    async request(method: string, params: any) {
      sent.push({ method, params });
      if (method === 'thread/start') return { thread: { id: 'th1' } };
      if (method === 'turn/start') {
        setTimeout(async () => {
          const reply = await client.requestHandlers.get('th1')('item/tool/requestUserInput', { threadId: 'th1', questions: [{ id: 'c', header: 'C', question: 'Teal or amber?', isOther: true, isSecret: false, options: [{ label: 'Teal', description: '' }, { label: 'Amber', description: '' }] }] });
          sent.push({ method: 'reply', params: reply });
          for (const l of client.listeners) l('item/completed', { threadId: 'th1', item: { type: 'agentMessage', text: 'COLOUR=Amber' } });
          for (const l of client.listeners) l('turn/completed', { threadId: 'th1', turn: { id: 'tu1', status: 'completed' } });
        }, 5);
        return { turn: { id: 'tu1' } };
      }
      return {};
    },
  };
  const asked: any[] = [];
  const res = await codexDriver(client).run({ ...base, model: 'gpt-x', effort: 'high', ask: async (qs) => { asked.push(qs); return { answers: [{ picked: ['Amber'], other: '' }] }; } });
  assert.equal(res.ok, true);
  assert.equal(res.text, 'COLOUR=Amber');
  const turn = sent.find((s) => s.method === 'turn/start').params;
  assert.equal(turn.model, 'gpt-x');
  assert.equal(turn.effort, 'high');
  assert.equal(asked[0][0].question, 'Teal or amber?');
  assert.deepEqual(sent.find((s) => s.method === 'reply').params, { answers: { c: { answers: ['Amber'] } } });

  // No effort picked: the field is left out. An extra provider never gets one. Nobody to ask: the agent is told so.
  sent.length = 0;
  const quiet = await codexDriver(client).run({ ...base, model: 'gpt-x' });
  assert.equal(quiet.ok, true);
  assert.equal('effort' in sent.find((s) => s.method === 'turn/start').params, false);
  assert.match(sent.find((s) => s.method === 'reply').params.answers.c.answers[0], /Nobody can answer/);
  sent.length = 0;
  await codexDriver(client, { vendor: 'local', provider: 'local' }).run({ ...base, model: 'm', effort: 'high' });
  assert.equal('effort' in sent.find((s) => s.method === 'turn/start').params, false);
});

test('store: questions are answered once, and stop waiting when their task does', () => {
  const db = new Store(':memory:').db;
  const tasks = new Tasks(db), qs = new Questions(db);
  const t = tasks.create({ repo: 'r', prompt: 'x', taskClass: 'feature', effort: 'high' }, 1);
  assert.equal(tasks.get(t.id)?.effort, 'high');
  tasks.claim(t.id, 'mac', { vendor: 'codex' }, 2);
  const list = cleanQuestions({ question: 'A or B?', options: ['A', 'B'] })!;
  const q = qs.add({ taskId: t.id, vendor: 'codex', questions: list }, 3);
  assert.equal(q.state, 'pending');
  assert.equal(qs.pending().length, 1);
  assert.equal(qs.pending(t.id + 1).length, 0);
  assert.equal(qs.sweep(4), 0); // its task is running
  assert.equal(qs.answer(q.id, [{ picked: ['A'], other: '' }], 5), true);
  assert.equal(qs.answer(q.id, [{ picked: ['B'], other: '' }], 6), false);
  assert.deepEqual(qs.get(q.id)?.answers, [{ picked: ['A'], other: '' }]);
  const q2 = qs.add({ taskId: t.id, vendor: 'codex', questions: list }, 7);
  assert.equal(qs.expire(q2.id, 8), true);
  assert.equal(qs.answer(q2.id, [{ picked: ['A'], other: '' }], 9), false);
  const q3 = qs.add({ taskId: t.id, vendor: 'codex', questions: list }, 10);
  tasks.update(t.id, { status: 'held' }, 11);
  assert.equal(qs.sweep(12), 1); // the worker went away
  assert.equal(qs.get(q3.id)?.state, 'expired');
  tasks.remove(t.id);
  qs.sweep(13);
  assert.equal(qs.forTask(t.id).length, 0);
  // The model and effort can be changed after the task was made.
  const u = tasks.create({ repo: 'r', prompt: 'x', taskClass: 'feature' }, 14);
  tasks.update(u.id, { vendorPin: 'codex', modelPin: 'gpt-x', effort: 'low' }, 15);
  assert.deepEqual([tasks.get(u.id)?.vendorPin, tasks.get(u.id)?.modelPin, tasks.get(u.id)?.effort], ['codex', 'gpt-x', 'low']);
});

// --- the daemon, end to end ---------------------------------------------------
const PORT = 8300 + Math.floor(Math.random() * 300);
const URL_ = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token';
let proc: ChildProcess;
let dir: string;
const call = async (method: string, path: string, body?: any, token = TOKEN) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': token }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const worker = (over: any = {}) => ({ host: 'macbook', vendors: ['claude', 'codex'], repos: ['sites/website'], xcode: false, running: [], room: true, maxRunning: 2, load: 0.1, freeMemPct: 50, models: { codex: CODEX }, ...over });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-control-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 300 && proc.exitCode === null; i++) {
    try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('daemon: models and efforts per vendor; a task pinned to a model and effort runs on them', async () => {
  assert.equal((await call('GET', '/api/models', undefined, 'nope')).status, 401);
  await call('POST', '/api/worker/heartbeat', worker({ room: false }));
  const cat = (await call('GET', '/api/models')).body;
  assert.deepEqual(cat.efforts, ['low', 'medium', 'high', 'max']);
  assert.ok(cat.vendors.find((v: any) => v.id === 'codex').models.some((m: any) => m.id === 'gpt-6-sol'));

  assert.match((await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'x', vendor: 'codex', model: 'gpt-0-nope' })).body.error, /doesn't offer/);
  assert.match((await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'x', effort: 'extreme' })).body.error, /effort is low/);
  // The model alone is enough: it pins its vendor.
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'rename the footer class', model: 'gpt-6-sol', effort: 'high' });
  assert.deepEqual([t.vendorPin, t.modelPin, t.effort], ['codex', 'gpt-6-sol', 'high']);
  const hb = (await call('POST', '/api/worker/heartbeat', worker())).body;
  assert.equal(hb.task.id, t.id);
  assert.deepEqual([hb.plan.vendor, hb.plan.model, hb.task.effort], ['codex', 'gpt-6-sol', 'high']);
  const d = (await call('GET', `/api/tasks/${t.id}`)).body;
  assert.ok(d.events.some((e: any) => /pinned to codex · gpt-6-sol, high effort/.test(e.text)));
  assert.equal(d.task.model, 'gpt-6-sol');
  // Pinned, so a limit doesn't hand it to another vendor.
  assert.equal((await call('POST', `/api/tasks/${t.id}/reroute`, { exclude: ['codex'] })).body.pick, null);

  // For the next turn: the worker hears of a new model and effort with its next report.
  let ev = (await call('POST', `/api/tasks/${t.id}/events`, { events: [] })).body;
  assert.deepEqual([ev.pin, ev.effort], [{ vendor: 'codex', model: 'gpt-6-sol' }, 'high']);
  assert.match((await call('POST', `/api/tasks/${t.id}/model`, { model: 'sonnet' })).body.error, /Codex doesn't offer sonnet/);
  assert.match((await call('POST', `/api/tasks/${t.id}/model`, { effort: 'lots' })).body.error, /effort is/);
  const after = (await call('POST', `/api/tasks/${t.id}/model`, { model: 'gpt-6.2-astra', effort: null })).body;
  assert.deepEqual([after.vendorPin, after.modelPin, after.effort], ['codex', 'gpt-6.2-astra', null]);
  ev = (await call('POST', `/api/tasks/${t.id}/events`, { events: [] })).body;
  assert.deepEqual([ev.pin, ev.effort], [{ vendor: 'codex', model: 'gpt-6.2-astra' }, null]);
  // Back to Auto: the model is switchboard's again.
  assert.equal((await call('POST', `/api/tasks/${t.id}/model`, { model: 'auto' })).body.modelPin, null);
  assert.equal((await call('POST', `/api/tasks/${t.id}/events`, { events: [] })).body.pin, null);
  await call('POST', `/api/tasks/${t.id}/update`, { status: 'merged' });

  // A run again keeps the effort.
  await call('POST', `/api/tasks/${t.id}/model`, { effort: 'max' });
  assert.equal((await call('POST', `/api/tasks/${t.id}/fork`, {})).body.effort, 'max');
});

test('daemon: an agent\'s question waits beside the approvals until it is answered', async () => {
  const { body: t } = await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'pick a colour for the header', vendor: 'codex' });
  // The forked task from the test before is older and gets claimed first.
  let hb = (await call('POST', '/api/worker/heartbeat', worker())).body;
  if (hb.task.id !== t.id) { await call('POST', `/api/tasks/${hb.task.id}/update`, { status: 'merged' }); hb = (await call('POST', '/api/worker/heartbeat', worker({ running: [] }))).body; }
  assert.equal(hb.task.id, t.id);

  assert.equal((await call('GET', '/api/questions', undefined, 'nope')).status, 401);
  assert.equal((await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [{ options: ['a'] }] })).status, 400);
  const asked = { question: 'Which colour?', header: 'Colour', options: [{ label: 'Teal', description: 'calm' }, { label: 'Amber', description: 'warm' }] };
  const { body: made } = await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [asked] });
  assert.ok(made.id);
  const list = (await call('GET', '/api/tasks')).body;
  assert.equal(list.questions.length, 1); // the task list lets a client badge the task
  assert.equal(list.questions[0].task_id, t.id);
  assert.equal(list.questions[0].questions[0].options[1].label, 'Amber');
  assert.equal((await call('GET', `/api/tasks/${t.id}`)).body.questions.length, 1);
  assert.equal((await call('GET', '/api/questions')).body.questions.length, 1);
  assert.equal((await call('GET', `/api/questions/${made.id}`)).body.state, 'pending');

  assert.equal((await call('POST', `/api/questions/${made.id}/answer`, { picked: ['Purple'] })).status, 400);
  const ans = (await call('POST', `/api/questions/${made.id}/answer`, { answers: [{ picked: ['Amber'] }] })).body;
  assert.equal(ans.ok, true);
  assert.equal(ans.question.state, 'answered');
  assert.equal((await call('POST', `/api/questions/${made.id}/answer`, { picked: ['Teal'] })).status, 409);
  const got = (await call('GET', `/api/questions/${made.id}`)).body; // what the worker reads
  assert.deepEqual(got.answers, [{ picked: ['Amber'], other: '' }]);
  assert.equal((await call('GET', '/api/tasks')).body.questions.length, 0);
  const d = (await call('GET', `/api/tasks/${t.id}`)).body;
  assert.ok(d.events.some((e: any) => e.kind === 'qa' && e.text === 'Q: Which colour?\nA: Amber')); // the pair in the transcript
  assert.equal((await call('GET', `/api/questions?task=${t.id}`)).body.questions.length, 1);

  // Something else, typed.
  const { body: second } = await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [asked] });
  assert.equal((await call('POST', `/api/questions/${second.id}/answer`, { other: 'the brand green' })).body.question.answers[0].other, 'the brand green');

  // Nobody answered in time: the worker withdraws it. A stopped task withdraws its questions too.
  const { body: third } = await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [asked] });
  assert.deepEqual((await call('POST', `/api/questions/${third.id}/expire`)).body, { ok: true, state: 'expired' });
  const { body: fourth } = await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [asked] });
  await call('POST', `/api/tasks/${t.id}/cancel`);
  const gone = (await call('GET', `/api/questions/${fourth.id}`)).body;
  assert.deepEqual([gone.state, gone.cancelled], ['expired', true]);
  assert.equal((await call('POST', `/api/questions/${fourth.id}/answer`, { picked: ['Teal'] })).status, 409);
  assert.equal((await call('POST', '/api/questions', { taskId: t.id, vendor: 'codex', questions: [asked] })).body.cancelled, true);
  assert.equal((await call('GET', '/api/tasks')).body.questions.length, 0);
});
