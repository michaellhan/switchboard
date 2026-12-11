// Picking a project for a prompt: a named repo, the picker model's choice, new-project names, and the offline fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Guesser, newProject, repoForProject } from '../src/guess.ts';

const root = mkdtempSync(join(tmpdir(), 'sb-guess-'));
const repos = ['ai/edit-engine', 'ai/switchboard', 'poker/gtosolver', 'sites/website', 'harvard/qviewer', 'harvard/qviewer-app'];
const noEmbed = async () => { throw new Error('offline'); };

test('a repo named in the prompt wins, longest name first', async () => {
  const g = new Guesser(noEmbed, null, root, async () => { throw new Error('should not ask'); });
  const a = await g.guess('fix the crash in qviewer-app when offline', repos);
  assert.equal(a.mode, 'repo'); assert.equal(a.repo, 'harvard/qviewer-app'); assert.ok(a.sure);
  assert.equal((await g.guess('make the edit engine faster', repos)).repo, 'ai/edit-engine');
});

test('the picker model chooses a listed repo or names a new project', async () => {
  let seen = '';
  const ask = async (_s: string, u: string) => { seen = u; return u.includes('Task: speed up')
    ? 'thinking… {"repo":"poker/gtosolver","confidence":0.9,"why":"solver work"}'
    : '{"repo":"","new_topic":"sites","new_name":"Recipe Scaler!","confidence":0.8,"why":"new idea"}'; };
  const related = async () => [{ project: '~/Desktop/projects/gtosolver', score: 0.8 }];
  const g = new Guesser(noEmbed, related, root, ask);
  const a = await g.guess('speed up the river solver', repos);
  assert.deepEqual([a.mode, a.repo, a.sure], ['repo', 'poker/gtosolver', true]);
  assert.match(seen, /past conversations closest to this task were in: poker\/gtosolver/);
  const b = await g.guess('a page that scales recipes', repos);
  assert.deepEqual([b.mode, b.repo, b.sure], ['new', 'sites/recipe-scaler', true]);
});

test('a new name that is taken gets a number; an unknown topic falls back to the prompt', async () => {
  const ask = async () => '{"repo":"nope/x","new_topic":"cooking","new_name":"website","confidence":0.3}';
  const a = await new Guesser(noEmbed, null, root, ask).guess('poker hand tracker', repos);
  assert.deepEqual([a.mode, a.repo, a.sure], ['new', 'poker/website-2', false]);
});

test('without the model or embeddings it proposes a new project, never sure', async () => {
  const a = await new Guesser(noEmbed, null, root, async () => 'not json').guess('a pomodoro timer for the menu bar', repos);
  assert.equal(a.mode, 'new'); assert.equal(a.sure, false); assert.match(a.repo, /^sites\/pomodoro/);
});

test('questions need no repo, from the model or offline', async () => {
  const a = await new Guesser(noEmbed, null, root, async () => '{"kind":"none","confidence":0.9,"why":"trivia"}').guess('capital of peru', repos);
  assert.deepEqual([a.mode, a.repo, a.sure], ['none', '', true]);
  const b = await new Guesser(noEmbed, null, root, null).guess('what is the capital of peru?', repos);
  assert.deepEqual([b.mode, b.sure], ['none', false]);
  const c = await new Guesser(noEmbed, null, root, null).guess('how do I add a dark mode to a new site', repos);
  assert.equal(c.mode, 'new');
});

test('newProject names and repoForProject labels', () => {
  assert.deepEqual(newProject('make a discord bot called Lunch Pal', repos), { repo: 'bots/lunch-pal', topic: 'bots' });
  assert.equal(newProject('build a website', ['sites/new-project']).repo, 'sites/new-project-2');
  assert.equal(repoForProject('~/Desktop/projects/switchboard', repos), 'ai/switchboard');
  assert.equal(repoForProject('ai/edit-engine/', repos), 'ai/edit-engine');
  assert.equal(repoForProject('unknown', repos), null);
});
