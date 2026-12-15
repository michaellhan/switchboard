// How a task's log is cut into turns: what was said, the process (shown shut) and the answer (shown in a card).
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore a plain browser script; it only sets globalThis.turnsOf
import '../web/turns.js';

const turnsOf = (globalThis as any).turnsOf as (t: any, log: any[], live: boolean) => any[];
const LONG = 'The script now fetches only what it needs.\n\nTests passed, and a local fixture covered both paths.';
let id = 0;
const log = (...rows: [string, string?, object?][]) => rows.map(([kind, text = '', more]) => ({ id: ++id, at: 1000 + id, kind, text, ...more }));
const texts = (rows: any[]) => rows.map((e) => e.text);

test('turns: everything before the answer is process; the merge goes under the answer', () => {
  const rows = log(['info', 'submitted'], ['route', 'mini: codex/x'], ['text', "I'll look first."], ['tool', '$ ls'], ['text', LONG], ['result', LONG],
    ['status', 'testing'], ['info', 'tests passed'], ['status', 'reviewing'], ['review', 'approve: fine'], ['status', 'deployed']);
  const [u, ...rest] = turnsOf({ status: 'deployed', result: 'merged into main as abc and deployed' }, rows, false);
  assert.equal(rest.length, 0);
  assert.equal(u.answer.text, LONG);
  assert.equal(u.answer.kind, 'text');
  assert.equal(u.result, 'merged into main as abc and deployed');
  assert.deepEqual(texts(u.parts), ['submitted', 'mini: codex/x', "I'll look first.", '$ ls', 'testing', 'tests passed', 'reviewing', 'approve: fine', 'deployed']);
  assert.equal(u.took, 9); // from the pick-up, not from when it was sent
});

test('turns: the answer is not shown again as the result, and the files it left are', () => {
  const rows = log(['route', 'r'], ['text', '391'], ['status', 'answered']);
  assert.equal(turnsOf({ status: 'answered', result: '391' }, rows, false)[0].result, '');
  assert.equal(turnsOf({ status: 'answered', result: '391\n\nFiles (1) in /x on mini: a.py' }, rows, false)[0].result, 'Files (1) in /x on mini: a.py');
  const big = 'x'.repeat(7000), cut = log(['route', 'r'], ['text', big], ['status', 'answered']);
  assert.equal(turnsOf({ status: 'answered', result: big.slice(0, 6000) + '\n\nFiles (1) in /x on mini: a.py' }, cut, false)[0].result, 'Files (1) in /x on mini: a.py');
});

test('turns: a follow-up is a turn of its own, with the notes logged before its message', () => {
  const rows = log(['route', 'r1'], ['text', 'One.'], ['status', 'answered'], ['info', 'kept 1 note'], ['status', 'queued'], ['route', 'r2'], ['user', 'And two?'], ['tool', '$ ls'], ['text', 'Two.'], ['status', 'answered']);
  const [a, b, ...rest] = turnsOf({ status: 'answered', result: 'Two.' }, rows, false);
  assert.equal(rest.length, 0);
  assert.equal(a.answer.text, 'One.');
  assert.deepEqual(texts(a.parts), ['r1', 'answered', 'kept 1 note']);
  assert.deepEqual(texts(b.said), ['And two?']);
  assert.equal(b.answer.text, 'Two.');
  assert.deepEqual(texts(b.parts), ['queued', 'r2', '$ ls', 'answered']);
});

test('turns: while it runs, a short message is process and a long one is the answer until more work follows', () => {
  const t = { status: 'running', result: null }, at = (...r: [string, string?, object?][]) => turnsOf(t, log(['route', 'r'], ['tool', '$ ls'], ...r), true)[0];
  assert.equal(at(['text', "I'll run the tests."]).answer, null);
  const u = at(['text', LONG, { growing: true }]);
  assert.equal(u.answer.text, LONG);
  assert.equal(u.ended, false);
  assert.equal(at(['text', LONG], ['tool', '$ npm test']).answer, null);
});

test('turns: the answer stays put while tests, fixes and the deploy go on', () => {
  const rows = log(['route', 'r'], ['text', LONG], ['result', LONG], ['status', 'testing'], ['status', 'running'], ['text', 'Fixed the failing test.'], ['tool', 'edit a.ts']);
  const [u] = turnsOf({ status: 'running', result: null }, rows, true);
  assert.equal(u.answer.text, LONG);
  assert.equal(u.ended, true);
  assert.ok(texts(u.parts).includes('Fixed the failing test.'));
});

test('turns: a message cut off by the next one, or by a stop, is not taken for an answer', () => {
  const rows = log(['route', 'r'], ['text', "I'll retry."], ['tool', '$ ls'], ['user', 'no, the other one'], ['text', "I'll do that."]);
  const [a, b] = turnsOf({ status: 'cancelled', result: null }, rows, false);
  assert.equal(a.answer, null);
  assert.equal(b.answer, null);
});

test('turns: what it failed on shows once', () => {
  const rows = log(['route', 'r'], ['tool', '$ ls'], ['error', 'no network']);
  const said = turnsOf({ status: 'failed', result: 'no network' }, rows, false)[0];
  assert.equal(said.result, 'no network');
  assert.equal(said.problem, null);
  const bare = turnsOf({ status: 'cancelled', result: null }, rows, false)[0];
  assert.equal(bare.problem.text, 'no network');
  assert.ok(!texts(bare.parts).includes('no network'));
});

test('turns: a follow-up taken back leaves no empty turn, and pictures stay in view', () => {
  const pic = { attachments: [{ id: 1, name: 'a.png' }] };
  const rows = log(['route', 'r'], ['picture', 'The page', pic], ['text', 'Done.'], ['status', 'answered'], ['status', 'queued'], ['status', 'answered']);
  const turns = turnsOf({ status: 'answered', result: 'Done.' }, rows, false);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].answer.text, 'Done.');
  assert.deepEqual(texts(turns[0].pics), ['The page']);
  assert.ok(!texts(turns[0].parts).includes('The page'));
});
