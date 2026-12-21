// Sessions: permission modes, connectors, and the messages sent to a task after it started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import { asMode, asKind, parseConnectors, toolRules, detectTools, pickTools, opening } from '../src/session.ts';
import { claudeArgs } from '../src/drivers/claude.ts';
import { agyArgs } from '../src/drivers/agy.ts';
import { codexPolicy } from '../src/drivers/codex.ts';

const base = { cwd: '/tmp', prompt: 'p', model: 'm', billing: 'subscription' as const, timeoutMs: 1, onEvent: () => {}, approve: async () => true };
const ALL = ['Gmail', 'Google Calendar', 'Google Drive', 'Google Docs'];

test('modes and kinds fall back to the safe choice', () => {
  assert.equal(asMode('bypass'), 'bypass');
  assert.equal(asMode('yolo'), 'ask');
  assert.equal(asKind('side'), 'side');
  assert.equal(asKind(undefined), 'queue');
});

test('each mode maps to the CLI flags', () => {
  const ask = claudeArgs(base).join(' ');
  assert.match(ask, /--permission-mode acceptEdits/); assert.match(ask, /"sandbox"/);
  const auto = claudeArgs({ ...base, mode: 'auto' }).join(' ');
  assert.match(auto, /--permission-mode auto/); assert.match(auto, /"sandbox"/);
  const by = claudeArgs({ ...base, mode: 'bypass' }).join(' ');
  assert.match(by, /--dangerously-skip-permissions/); assert.doesNotMatch(by, /sandbox|permission-prompt-tool/);
  assert.match(claudeArgs({ ...base, mode: 'plan' }).join(' '), /--permission-mode plan --permission-prompts none/);
  assert.match(claudeArgs({ ...base, mode: 'bypass', readOnly: true }).join(' '), /--permission-mode plan/); // reviewers stay read-only
  assert.match(claudeArgs({ ...base, sessionId: 's1', fork: true }).join(' '), /--resume s1 --fork-session/);

  assert.match(agyArgs({ ...base, mode: 'bypass' }).join(' '), /--mode auto --dangerously-skip-permissions/);
  assert.doesNotMatch(agyArgs({ ...base, mode: 'bypass' }).join(' '), /--sandbox/);
  assert.match(agyArgs({ ...base, mode: 'plan' }).join(' '), /--mode plan/);

  assert.deepEqual([codexPolicy('ask').sandbox, codexPolicy('ask').approvalPolicy], ['workspace-write', 'on-request']);
  assert.equal(codexPolicy('auto').approvalsReviewer, 'auto_review');
  assert.equal(codexPolicy('auto', true).approvalPolicy, 'never');
  assert.deepEqual(codexPolicy('bypass').sandboxPolicy, { type: 'dangerFullAccess' });
  assert.deepEqual(codexPolicy('plan').sandboxPolicy, { type: 'readOnly' });
});

test('connectors: parsed from claude mcp list, reads allowed, the rest hidden', () => {
  const out = `Checking MCP server health…\n\nclaude.ai Gmail: https://x - ✔ Connected\nclaude.ai Google Calendar: https://y - ✔ Connected\nclaude.ai Notion: https://z - ! Needs authentication\nbrain: /bin/x - ✔ Connected\n`;
  assert.deepEqual(parseConnectors(out), ['Gmail', 'Google Calendar']);
  const r = toolRules(['Gmail'], ALL, 'ask');
  assert.ok(r.allow.includes('mcp__claude_ai_Gmail__search_threads'));
  assert.ok(!r.allow.some((t) => /send|trash|create/.test(t)));
  assert.deepEqual(r.deny, ['mcp__claude_ai_Google_Calendar', 'mcp__claude_ai_Google_Drive', 'mcp__claude_ai_Google_Docs']);
  assert.deepEqual(toolRules(['Gmail'], ALL, 'bypass').allow, []);
  assert.equal(toolRules([], ALL, 'ask').deny.length, 4);
  assert.deepEqual([r.connectors, toolRules([], ALL, 'bypass').connectors, toolRules(['Gmail'], [], 'bypass').connectors], [true, false, false]);
  const a = claudeArgs({ ...base, tools: r });
  assert.ok(a.includes('--allowedTools') && a.includes('--disallowedTools'));
});

test('a prompt turns connectors on only when it plainly asks', () => {
  assert.deepEqual(detectTools('summarise my unread email from today', ALL), ['Gmail']);
  assert.deepEqual(detectTools('what is on my calendar tomorrow', ALL), ['Google Calendar']);
  assert.deepEqual(detectTools('find the budget google sheet and total it', ALL), ['Google Drive', 'Google Docs']);
  assert.deepEqual(detectTools('fix the event handler in the email validation form', ALL), []);
  assert.deepEqual(detectTools('check my inbox', ['Google Drive']), []);
  assert.deepEqual(pickTools('none', 'my inbox', ALL), []);
  assert.deepEqual(pickTools(['Gmail', 'Nope'], '', ALL), ['Gmail']);
  assert.deepEqual(pickTools(undefined, 'my inbox', ALL), ['Gmail']);
});

test('a run opens with the task, or with the follow-up in its session', () => {
  const t = { prompt: 'build it', attempts: 0, sessionId: null, result: null };
  assert.equal(opening(t, {}).prompt, 'build it');
  assert.equal(opening(t, { followup: ['and test it'] }).prompt, 'build it\n\nand test it');
  const done = { prompt: 'build it', attempts: 1, sessionId: 's1', result: 'built' };
  assert.deepEqual(opening(done, { followup: ['now add a logo'], sameSession: true }), { ask: 'now add a logo', prompt: 'now add a logo', session: 's1' });
  const moved = opening(done, { followup: ['now add a logo'], sameSession: false });
  assert.equal(moved.session, null); assert.match(moved.prompt, /build it[\s\S]*built[\s\S]*now add a logo/);
  assert.deepEqual(opening(done, {}), { ask: 'build it', prompt: 'build it', session: 's1' }); // a plain retry
});

test('messages: taken once, side questions apart, late ones counted', () => {
  const tasks = new Tasks(new Store(':memory:').db);
  const t = tasks.create({ repo: '', repoMode: 'none', prompt: 'x', taskClass: 'feature', mode: 'auto', tools: ['Gmail'] }, 1);
  assert.deepEqual([t.mode, t.tools, t.sideSession], ['auto', ['Gmail'], null]);
  tasks.addMessage(t.id, 'queue', 'one', 2);
  const two = tasks.addMessage(t.id, 'now', 'two', 3);
  const side = tasks.addMessage(t.id, 'side', 'why?', 4);
  assert.equal(tasks.waiting(t.id), 2);
  assert.ok(tasks.dropMessage(two.id, t.id));
  assert.deepEqual(tasks.takeMessages(t.id).map((m) => m.text), ['one']);
  assert.deepEqual(tasks.takeMessages(t.id), []);
  assert.equal(tasks.waiting(t.id), 0);
  assert.equal(tasks.pendingSide().length, 1);
  assert.ok(tasks.sendSide(side.id)); assert.ok(!tasks.sendSide(side.id));
  assert.ok(tasks.answerMessage(side.id, t.id, 'because', 5));
  const all = tasks.messages(t.id);
  assert.deepEqual(all.map((m) => [m.kind, m.state]), [['queue', 'sent'], ['side', 'done']]);
  assert.equal(all[1].answer, 'because');
  tasks.update(t.id, { mode: 'bypass', sideSession: 'fork1' }, 6);
  assert.deepEqual([tasks.get(t.id)!.mode, tasks.get(t.id)!.sideSession], ['bypass', 'fork1']);
});
