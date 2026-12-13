// Picking a project for a prompt: a named repo, the picker model's choice, new-project names, and the offline fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Guesser, newProject, repoForProject, parseChoice, resolveTarget, choiceLabel, namedIn } from '../src/guess.ts';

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

const markets = ['markets/kalshi', 'markets/polymarket', 'markets/trading', 'poker/gtosolver', 'harvard/qviewer', 'harvard/qviewer-app'];
const offline = () => new Guesser(noEmbed, null, root, async () => { throw new Error('offline'); });

test('several projects of one topic folder: the whole folder, sure when it only reads', async () => {
  const a = await offline().guess('look over my kalshi/polymarket trading what do you think about it any alpha also think hard', markets);
  assert.deepEqual([a.mode, a.repo, a.sure], ['folder', 'markets', true]);
  assert.equal(a.choices[0], 'folder:markets');
  const b = await offline().guess('fix the kalshi bot and update the polymarket fees', markets);
  assert.deepEqual([b.mode, b.repo, b.sure], ['folder', 'markets', false]);
  assert.ok(b.choices.includes('markets/kalshi') && b.choices.includes('markets/polymarket'));
});

test('projects in different folders, or a name inside a longer one', async () => {
  const a = await offline().guess('compare the qviewer and gtosolver code', markets);
  assert.equal(a.sure, false); assert.ok(a.choices.includes('poker/gtosolver') && a.choices.includes('none'));
  assert.deepEqual(namedIn('fix the crash in qviewer-app', markets), ['harvard/qviewer-app']);
});

test('a topic folder named as a whole', async () => {
  for (const p of ['review all my markets projects', 'in markets/ which bot makes money?']) {
    const g = await offline().guess(p, markets);
    assert.deepEqual([g.mode, g.repo, g.sure], ['folder', 'markets', true], p);
  }
  assert.equal((await offline().guess('rewrite all my markets code in rust', markets)).sure, false);
});

test('the model can pick a folder, is not sure under 0.75, and sees where the user filed earlier requests', async () => {
  let seen = '';
  const g = new Guesser(noEmbed, null, root, async (_s, u) => { seen = u; return '{"kind":"folder","new_topic":"markets","confidence":0.9,"why":"all the trading bots"}'; });
  g.examples = () => [{ prompt: 'how are my bots doing', target: 'folder:markets' }];
  const a = await g.guess('how much did I make this week', markets);
  assert.deepEqual([a.mode, a.repo, a.sure], ['folder', 'markets', true]);
  assert.match(seen, /"how are my bots doing" → folder:markets/);
  const b = await new Guesser(noEmbed, null, root, async () => '{"kind":"repo","repo":"markets/kalshi","confidence":0.6}').guess('tune the edge threshold', markets);
  assert.deepEqual([b.mode, b.sure], ['repo', false]); assert.equal(b.choices[0], 'markets/kalshi'); assert.ok(b.choices.includes('none'));
});

test('choices: typed answers, labels and submit values', () => {
  assert.equal(parseChoice('All of markets', markets), 'folder:markets');
  assert.equal(parseChoice('markets', markets), 'folder:markets');
  assert.equal(parseChoice('kalshi', markets), 'markets/kalshi');
  assert.equal(parseChoice('no repo', markets), 'none');
  assert.equal(parseChoice('the moon', markets), null);
  assert.deepEqual(resolveTarget('folder:markets', markets), { repo: 'markets', repoMode: 'folder' });
  assert.equal(resolveTarget('folder:nope', markets), null);
  assert.deepEqual(resolveTarget('new:sites/x', markets), { repo: 'sites/x', repoMode: 'new' });
  assert.match(choiceLabel('folder:markets', markets).description, /kalshi, polymarket, trading/);
});
