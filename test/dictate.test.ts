// Dictation put right (src/dictate.ts): the model may correct what was heard, never replace it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corrected, faithful, names, question, wrong, type Heard } from '../src/dictate.ts';

const h = (text: string, other = '', list: string[] = ['PostHog', 'Switchboard']): Heard => ({ text, other, names: list });
const says = (text: unknown) => JSON.stringify({ text });

test('dictation: names, fillers and a change of mind are put right', () => {
  const a = h('open the post hawk chart', 'open the PostHog chart');
  assert.equal(corrected(says('Open the PostHog chart.'), a), 'Open the PostHog chart.');
  assert.equal(corrected(says('Send it at 3.'), h('um send it at two no wait three')), 'Send it at 3.');
  assert.equal(corrected(says('1. Call Ann\n2. Book the room\n3. Send the notes'), h('first call Ann second book the room third send the notes')), '1. Call Ann\n2. Book the room\n3. Send the notes');
  assert.equal(corrected(says('Two things. 1. Call Ann\n2. Book the room'), h('two things first call Ann second book the room')), 'Two things.\n1. Call Ann\n2. Book the room');
  assert.equal(corrected('```json\n{"text":"fix the  worktree"}\n```', h('fix the work tree')), 'fix the worktree'); // wrapped, and one word of two
});

test('dictation: an answer, a summary or anything that isn\'t the dictation is refused', () => {
  const a = h('what is the weather like in Boston today and should I bring an umbrella with me');
  assert.equal(corrected(says('I cannot check the weather, but Boston is often rainy in December so packing one is sensible.'), a), null);
  assert.equal(corrected(says('Weather?'), a), null);
  assert.equal(corrected(says(`${a.text} ${'and more of it '.repeat(12)}`), a), null);
  for (const bad of ['', 'no json', '{"text":', says(''), says(null), says(['x']), '{}']) assert.equal(corrected(bad, a), null, bad);
  assert.equal(faithful('yes', h('yes')), true);
});

test('dictation: the model is told the names and what stands before, and a quote can\'t end the block early on a new line', () => {
  const q = question({ ...h('a\nb', 'a c'), before: 'x'.repeat(900) });
  assert.match(q, /^Names: PostHog, Switchboard\n/); assert.match(q, /A: """a b"""/); assert.match(q, /B: """a c"""/);
  assert.ok(q.includes(`"""${'x'.repeat(600)}"""`)); // only the end of it
  assert.doesNotMatch(question(h('a')), /B:/);
});

test('dictation: the listed names come first, then the projects, each once', () => {
  assert.deepEqual(names(['Kalshi', ' Codex ', ''], ['ai/switchboard', 'ai/codex', 'archive/old', 'none']), ['Kalshi', 'Codex', 'switchboard']);
  assert.deepEqual(names(undefined, []), []);
  assert.equal(names(Array.from({ length: 300 }, (_, i) => `n${i}`), []).length, 100);
});

test('dictation: wrong words are counted the way a reader would', () => {
  assert.equal(wrong('Open the worktree at 8.', 'open the work tree at eight'), 0);
  assert.equal(wrong('send it to the PostHog board', 'send it to the post hawk board'), 2);
  assert.equal(wrong('a b c', ''), 3);
});
