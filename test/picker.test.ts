// The picker model's sources: a slow one doesn't hold up the answer, a broken one hands over and rests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Picker, type PickerSource } from '../src/picker.ts';

const sources: any = { a: { name: 'A', base_url: 'http://a' }, b: { name: 'B', base_url: 'http://b' } };
const chain: PickerSource[] = [{ source: 'a', model: 'one', body: { reasoning: { enabled: false } } }, { source: 'b', model: 'two' }];
type Reply = { after?: number; status?: number; text?: string; cost?: number };
function world(replies: Record<string, Reply>) {
  const asked: string[] = [], stopped: string[] = [], spent: [string, number][] = [], bodies: any[] = [];
  const fetchFn: any = (url: string, o: any) => new Promise((ok, no) => {
    const id = new URL(url).hostname, r = replies[id];
    asked.push(id); bodies.push(JSON.parse(o.body));
    o.signal.addEventListener('abort', () => { stopped.push(id); no(new Error('aborted')); });
    if (r.after !== Infinity) setTimeout(() => ok(new Response(JSON.stringify({ choices: [{ message: { content: r.text ?? '{"kind":"none"}' } }], usage: { cost: r.cost ?? 0.001 } }), { status: r.status ?? 200 })), r.after ?? 0);
  });
  const p = new Picker();
  return { asked, stopped, spent, bodies, ask: (o: object = {}) => p.ask(chain, 's', 'u', { sources, fetchFn, spent: (s, u) => spent.push([s, u]), patience: 30, deadline: 400, ...o }) };
}

test('picker: a quick first source answers alone, with its own settings and what it cost', async () => {
  const w = world({ a: {}, b: {} });
  assert.deepEqual(await w.ask(), { text: '{"kind":"none"}', by: 'one' });
  assert.deepEqual([w.asked, w.spent, w.bodies[0].reasoning], [['a'], [['a', 0.001]], { enabled: false }]);
});

test('picker: the next source is asked when the first is slow, the first answer wins, and the other is dropped', async () => {
  const w = world({ a: { after: Infinity }, b: {} });
  assert.equal((await w.ask()).by, 'two');
  assert.deepEqual([w.asked, w.stopped.includes('a')], [['a', 'b'], true]);
  await w.ask(); // slow once is not broken: it is asked first again
  assert.deepEqual(w.asked, ['a', 'b', 'a', 'b']);
});

test('picker: a refusal, or an answer that says nothing, hands over at once; a refused source rests', async () => {
  const w = world({ a: { status: 402 }, b: {} });
  const t0 = Date.now();
  assert.equal((await w.ask({ patience: 5000 })).by, 'two');
  assert.ok(Date.now() - t0 < 1000);
  await w.ask();
  assert.deepEqual(w.asked, ['a', 'b', 'b']);
  const v = world({ a: { text: '' }, b: {} });
  assert.equal((await v.ask({ patience: 5000 })).by, 'two');
});

test('picker: nobody answering ends at the deadline, and everyone failing says why', async () => {
  await assert.rejects(world({ a: { after: Infinity }, b: { after: Infinity } }).ask({ deadline: 80 }), /timed out/);
  await assert.rejects(world({ a: { status: 500 }, b: { status: 429 } }).ask(), /A: answered 500; B: answered 429/);
  await assert.rejects(new Picker().ask([], 's', 'u', { sources, spent: () => {} }), /no repo picker configured/);
});
