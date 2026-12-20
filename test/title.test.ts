import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainTitle, cleanTitle, titleInput } from '../src/title.ts';

test('plainTitle drops filler and keeps the first sentence', () => {
  assert.equal(plainTitle('hey can you please fix the login redirect loop. It happens on safari'), 'Fix the login redirect loop');
  assert.equal(plainTitle('naming of chats hsoudl get better'), 'Naming of chats hsoudl get');
});
test('plainTitle cuts long text at a word', () => {
  const t = plainTitle('Investigate why the nightly deploy of the website keeps timing out after the cache warmup step completes');
  assert.ok(t.length <= 32 && !t.endsWith('…') && !t.includes('  '), t);
  assert.equal(plainTitle('naming of chats hsoudl get better ins witchboard also auto rename'), 'Naming of chats hsoudl get');
});
test('cleanTitle strips quotes, labels and trailing periods', () => {
  assert.equal(cleanTitle('"Fix login redirect loop."'), 'Fix login redirect loop');
  assert.equal(cleanTitle('Title: Dictation mic\nextra'), 'Dictation mic');
  assert.equal(cleanTitle('{"title":"Auto-rename chats"}'), 'Auto-rename chats');
  assert.equal(cleanTitle('ok'), null);
});
test('titleInput keeps the latest messages and the current name', () => {
  const s = titleInput('first', ['a', 'b', 'c', 'd'], 'Old name');
  assert.ok(s.includes('Current name: Old name') && s.includes('Latest message:\nd'));
});
