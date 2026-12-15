import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../web/commands.js';

const { parse, find, match } = (globalThis as any).slashText;
const list = [
  { name: 'btw', also: ['side', 'sidechat'], takes: 'question' },
  { name: 'stop' },
  { name: 'model', takes: 'name', must: true },
  { name: 'automations', also: ['schedule'] },
  { name: 'auto', takes: 'message' },
];
const name = (text: string) => parse(text, list)?.cmd.name;

test('commands: a name, another name for it, and what follows', () => {
  assert.deepEqual([name('/btw'), name('  /SIDE  '), name('/sidechat why?')], ['btw', 'btw', 'btw']);
  assert.equal(parse('/btw why\nthat one?', list).rest, 'why\nthat one?');
  assert.equal(parse('/btw', list).rest, '');
});

test('commands: anything else is a message for the agent', () => {
  for (const text of ['/usr/bin is missing', '/stop doing that', 'use /btw', '/nothing', '/', 'btw why?']) assert.equal(parse(text, list), null, text);
});

test('commands: the list narrows as a name is typed, the best match first', () => {
  const found = (typed: string) => find(typed, list).map((c: any) => c.name);
  assert.equal(found('').length, list.length);
  assert.deepEqual(found('auto'), ['automations', 'auto']);
  assert.deepEqual(found('s'), ['stop', 'btw', 'automations']);
  assert.deepEqual(found('zzz'), []);
});

test('commands: a choice is matched by every word, exact first', () => {
  const c = [{ value: 'claude/opus-old', label: 'opus-old', note: 'Claude' }, { value: 'claude/opus', label: 'opus', note: 'Claude' }, { value: 'codex/gpt', label: 'gpt', note: 'Codex' }];
  assert.deepEqual(match('opus', c).map((x: any) => x.label), ['opus', 'opus-old']);
  assert.deepEqual(match('claude old', c).map((x: any) => x.label), ['opus-old']);
  assert.equal(match('', c).length, 3);
});
