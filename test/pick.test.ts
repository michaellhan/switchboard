import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import '../web/pick.js';

const { timesFor, addDays, addMonths, weeksOf, stepFrom } = (globalThis as any).pickParts;

test('pickers: a typed time is every time it could mean', () => {
  assert.deepEqual(timesFor('9'), ['09:00', '21:00']);
  assert.deepEqual(timesFor('9:07'), ['09:07', '21:07']);
  assert.deepEqual(timesFor('930'), ['09:30', '21:30']);
  assert.deepEqual(timesFor('930 p.m.'), ['21:30']);
  assert.deepEqual(timesFor('1015a'), ['10:15']);
  assert.deepEqual(timesFor('9:'), ['09:00', '21:00']);
  assert.deepEqual(timesFor('9:3'), ['09:30', '21:30']);
  assert.deepEqual(timesFor('12'), ['12:00', '00:00']);
  assert.deepEqual([timesFor('12am'), timesFor('12pm')], [['00:00'], ['12:00']]);
  assert.deepEqual([timesFor('0:15'), timesFor('17:45'), timesFor('1745')], [['00:15'], ['17:45'], ['17:45']]);
  for (const no of ['', 'x', '24', '9:75', '13pm', '0am', '12345', '9:071']) assert.deepEqual(timesFor(no), [], no);
});

test('pickers: months, weeks and days', () => {
  assert.deepEqual([addMonths('2026-12', 1), addMonths('2026-01', -1)], ['2027-01', '2025-12']);
  assert.deepEqual([addDays('2026-12-31', 1), addDays('2028-03-01', -1)], ['2027-01-01', '2028-02-29']);
  const dec = weeksOf('2026-12');
  assert.deepEqual(dec[0], ['', '', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05']);
  assert.equal(dec.flat().filter(Boolean).length, 31);
  assert.ok(dec.every((w: string[]) => w.length === 7));
  assert.equal(weeksOf('2026-02').length, 4);
});

test('pickers: − and + go to the next multiple of the step, inside the limits', () => {
  assert.deepEqual([stepFrom(2, 1, 1, 1, 9), stepFrom(1, -1, 1, 1, 9), stepFrom(9, 1, 1, 1, 9)], [3, 1, 9]);
  assert.deepEqual([stepFrom(15, 1, 5, 1, 120), stepFrom(17, 1, 5, 1, 120), stepFrom(17, -1, 5, 1, 120), stepFrom(5, -1, 5, 1, 120), stepFrom(1, 1, 5, 1, 120)], [20, 20, 15, 1, 5]);
});

test('the dashboard never falls back to the browser\'s own pickers or dialogs', () => {
  const web = join(import.meta.dirname, '..', 'web');
  const NATIVE = /<select\b|<datalist\b|createElement\(['"](?:select|datalist)['"]\)|type="?(?:date|time|datetime-local|month|week|color|number|range)\b|(?<![\w.])(?:window\.)?(?:alert|confirm|prompt)\(/;
  for (const f of readdirSync(web).filter((x) => /\.(html|js)$/.test(x))) {
    readFileSync(join(web, f), 'utf8').split('\n').forEach((line, i) => assert.ok(!NATIVE.test(line), `web/${f}:${i + 1}: ${line.trim().slice(0, 120)}`));
  }
});
