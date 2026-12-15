// When the composer asks for a project: nothing waits for a pause, and a late answer never lands on other text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../web/guess.js';

const tick = () => new Promise((ok) => setImmediate(ok));
function box() {
  const asks: { text: string; draft: boolean; ok: (repo: string) => Promise<void>; fail: () => Promise<void> }[] = [], seen: any[] = [];
  let due: (() => void) | null = null;
  const g = (globalThis as any).guessing({
    ask: (text: string, draft: boolean) => new Promise((ok, no) => asks.push({ text, draft, ok: (r) => (ok({ repo: r }), tick()) as any, fail: () => (no(new Error('off')), tick()) as any })),
    show: (s: any) => seen.push(s), later: (f: () => void) => { due = f; return 1; }, cancel: () => { due = null; },
  });
  return { g, asks, type: (raw: string) => g.typed(raw, raw.trim()), blink: () => { const f = due; due = null; f?.(); }, now: () => { const s = seen.at(-1); return [s.guess?.repo ?? null, s.open]; }, last: () => seen.at(-1) };
}

test('guessing: asked after a word without waiting, and about the whole request once the keys stop', async () => {
  const b = box();
  for (const t of ['fix', 'fix ', 'fix the', 'fix the ', 'fix the sol', 'fix the solver']) b.type(t);
  assert.equal(b.asks.length, 0); // two words say nothing yet
  b.type('fix the solver ');
  assert.deepEqual(b.asks.map((a) => [a.text, a.draft]), [['fix the solver', true]]);
  assert.deepEqual(b.now(), [null, true]);
  await b.asks[0].ok('poker/gtosolver');
  assert.deepEqual(b.now(), ['poker/gtosolver', true]);
  b.type('fix the solver tables');
  assert.deepEqual(b.now(), ['poker/gtosolver', true]); // the last answer stays up
  b.blink();
  assert.deepEqual([b.asks[1].text, b.asks[1].draft], ['fix the solver tables', false]);
  await b.asks[1].ok('poker/preflop');
  assert.deepEqual(b.now(), ['poker/preflop', false]);
  b.type('fix the solver tables '); // the same request: nothing more to ask
  assert.equal(b.asks.length, 2);
});

test('guessing: a late answer for earlier text never replaces a newer one, nor lands on another request', async () => {
  const b = box();
  b.type('fix the solver '); b.type('fix the solver tables'); b.blink();
  await b.asks[1].ok('poker/preflop');
  await b.asks[0].ok('poker/gtosolver');
  assert.deepEqual(b.now(), ['poker/preflop', false]);
  b.type('a whole other thing '); // pasted over
  assert.deepEqual(b.now(), [null, true]);
  b.blink(); b.type('');
  await b.asks[2].ok('x/y');
  assert.deepEqual(b.now(), [null, false]);
  b.type('fix the solver tables'); // back again: known already
  assert.deepEqual([b.now(), b.asks.length], [['poker/preflop', false], 4]);
});

test('guessing: one draft and two whole requests at a time; what was typed meanwhile is asked next', async () => {
  const b = box();
  for (const t of ['one two three ', 'one two three four ', 'one two three four five ']) b.type(t);
  assert.equal(b.asks.length, 1);
  await b.asks[0].ok('a/a');
  assert.deepEqual([b.asks.length, b.asks[1].text], [2, 'one two three four five']);
  const c = box();
  for (const t of ['a', 'ab', 'abc', 'abcd']) { c.type(t); c.blink(); }
  assert.deepEqual(c.asks.map((a) => a.text), ['a', 'ab']);
  await c.asks[0].ok('a/a');
  assert.deepEqual(c.asks.map((a) => a.text), ['a', 'ab', 'abcd']);
});

test('guessing: a failure is told, and the next look or key tries again', async () => {
  const b = box();
  b.type('fix it'); b.blink();
  await b.asks[0].fail();
  assert.deepEqual([b.last().failed.message, b.last().open], ['off', false]);
  b.type('fix it'); b.blink();
  assert.deepEqual([b.asks.length, b.now()], [2, [null, true]]);
  await b.asks[1].ok('a/a');
  assert.deepEqual(b.now(), ['a/a', false]);
});
