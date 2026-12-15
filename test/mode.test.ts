import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Judge, cantUndo, modeFor } from '../src/mode.ts';
import { cleanJob, taskBody } from '../src/features/automation-lib.ts';

const cases: { prompt: string; bypass: boolean; rule?: boolean; asks?: boolean }[] = JSON.parse(readFileSync(new URL('mode-cases.json', import.meta.url), 'utf8'));

test('mode: the rules catch what says it outright, and never take a sandbox away from what doesn\'t need it', () => {
  for (const c of cases) {
    const got = modeFor(c.prompt);
    if (c.rule) { assert.equal(got.mode, 'bypass', c.prompt); assert.match(got.why!, /^it /); }
    if (!c.bypass) assert.deepEqual(got, { mode: 'auto', why: null }, c.prompt);
    assert.equal(cantUndo(c.prompt), !!c.asks, `asks: ${c.prompt}`);
  }
});

test('mode: quoted text and code blocks are not the request', () => {
  assert.equal(modeFor('what does this error mean?\n```\nssh mini uptime\nsudo reboot\n```').mode, 'auto');
  assert.equal(modeFor('> ssh into the mini\nis this good advice').mode, 'auto');
  assert.equal(modeFor('look at the log', 'ssh into the mini').mode, 'bypass');
});

test('mode: the model is asked about the rest, once per request, and no answer means auto mode', async () => {
  const seen: string[] = [];
  let say: () => Promise<{ text: string }> = async () => ({ text: 'Sure: {"needs": "It checks the bot on the mini.", "loses": false}' });
  const j = new Judge((_s, u) => { seen.push(u); return say(); });
  assert.deepEqual(await j.pick('how much did the bot make today'), { mode: 'bypass', why: 'it checks the bot on the mini' });
  await j.pick('how much did the bot make today');
  assert.equal(seen.length, 1);
  await j.pick('ssh into the mini and look'); await j.pick('send kevin what the bot made'); await j.pick('hi'); // settled without it
  assert.equal(seen.length, 1);
  for (const text of ['{"needs": null}', '{"needs": "null", "loses": false}', '{"needs": "", "loses": false}', '{"needs": "nothing", "loses": false}', '{}', '{"needs": true, "loses": false}',
    '{"needs": "clears the logs on the mini", "loses": true}', '{"needs": "clears the logs on the mini"}']) {
    say = async () => ({ text });
    assert.equal((await j.pick(`is the site up, take ${seen.length}`)).mode, 'auto', text);
  }
  const errors: string[] = []; j.onError = (m) => errors.push(m);
  say = async () => { throw new Error('down'); };
  assert.equal((await j.pick('how is the poster doing')).mode, 'auto');
  assert.equal(errors.length, 1);
  say = async () => ({ text: '{"needs":"checks the poster","loses":false}' }); // a failure isn't kept
  assert.equal((await j.pick('how is the poster doing')).mode, 'bypass');
  j.wait = 10; say = () => new Promise((ok) => setTimeout(() => ok({ text: '{"needs":"checks it","loses":false}' }), 60));
  assert.equal((await j.pick('how is the server doing')).mode, 'auto'); // too slow
  await new Promise((ok) => setTimeout(ok, 70));
  assert.equal((await j.pick('how is the server doing')).mode, 'bypass');
});

test('mode: automations go by the rules, and text they were handed never takes the sandbox away', () => {
  const o = { classes: ['chore'], denied: () => false };
  const job = cleanJob({ prompt: 'ssh into the mini and check the disk', repo: 'none', mode: 'smart' }, o), calm = cleanJob({ prompt: 'tidy up {{previous}}', mode: 'smart' }, o);
  assert.equal(job.mode, 'smart');
  assert.equal(taskBody(job, job.prompt).mode, 'bypass');
  assert.equal(taskBody(job, job.prompt, true).mode, 'auto');
  assert.equal(taskBody(calm, 'tidy up: ssh into the mini').mode, 'auto');
  assert.equal(taskBody(cleanJob({ prompt: 'x', mode: 'bypass' }, o), 'x', true).mode, 'bypass');
  assert.equal(cleanJob({ prompt: 'ssh into the mini' }, o).mode, 'auto'); // no mode named: auto, and no more
});
