// Picking a project for a prompt: a named repo, the picker model's choice, new-project names, and the offline fallback.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Guesser, newProject, repoForProject, parseChoice, resolveTarget, choiceLabel, namedIn, asksOnly, recentRepos, partnersOf, target, leftAlone } from '../src/guess.ts';
import { dedupeRepos, remoteKey } from '../src/repos.ts';
import { prefixDiff, sideWorktree } from '../src/git.ts';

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
  const ask = async (_s: string, u: string) => { seen = u; return u.includes('Request: speed up')
    ? 'thinking… {"repo":"poker/gtosolver","confidence":0.9,"why":"solver work"}'
    : '{"repo":"","new_topic":"sites","new_name":"Recipe Scaler!","confidence":0.8,"why":"new idea"}'; };
  const related = async () => [{ project: '~/Desktop/projects/gtosolver', score: 0.8, title: 'river solver is slow' }];
  const g = new Guesser(noEmbed, related, root, ask);
  const a = await g.guess('speed up the river solver', repos);
  assert.deepEqual([a.mode, a.repo, a.sure], ['repo', 'poker/gtosolver', true]);
  assert.match(seen, /closest past chats[^\n]*\n- 0\.80 poker\/gtosolver: "river solver is slow"/);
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
  // A folder from before a rename counts for the repo named by its first word.
  assert.equal(repoForProject('~/Desktop/projects/blackjack-trainer', [...repos, 'poker/blackjack']), 'poker/blackjack');
  assert.equal(repoForProject('~/Desktop/projects/gto-wt', repos), null); // too short a word to go on
});

test('a project named outright is sure even when past chats were filed in another folder', async () => {
  const all = [...repos, 'poker/blackjack'];
  // The trainer was built in a session started in the website folder: those chats count for the website.
  const away = async () => [{ project: '~/Desktop/projects/website', score: 0.8, title: 'blackjack trainer' }, { project: '~/Desktop/projects/website', score: 0.7, title: 'reshuffle' }];
  const g = new Guesser(noEmbed, away, root, async () => { throw new Error('should not ask'); });
  const a = await g.guess('how does the blackjack trainer decide when to reshuffle?', all);
  assert.deepEqual([a.repo, a.sure, a.basis], ['poker/blackjack', true, 'named']);
});

const markets = ['markets/kalshi', 'markets/polymarket', 'markets/trading', 'poker/gtosolver', 'harvard/qviewer', 'harvard/qviewer-app'];
const offline = () => new Guesser(noEmbed, null, root, async () => { throw new Error('offline'); });

test('kalshi and polymarket named only as places to look prices up: the model decides', async () => {
  const ask = 'My friend Kevin bought a Kalshi contract on the Chargers. Is it a good trade? Compare the Kalshi public API, Polymarket and the sportsbooks.';
  const with_ = (conf: number) => new Guesser(noEmbed, null, root, async () => `{"kind":"none","confidence":${conf},"why":"public data only"}`);
  const a = await with_(0.85).guess(ask, markets);
  assert.deepEqual([a.mode, a.sure], ['none', true]);
  assert.equal((await with_(0.6).guess(ask, markets)).sure, false);
  // Said to be theirs, the projects are meant whatever the model says.
  const b = await with_(0.95).guess('how did my kalshi bot do against my polymarket one', markets);
  assert.deepEqual([b.mode, b.repo], ['folder', 'markets']);
  // A name that is nobody else's is the project: no "none" without asking.
  assert.equal((await with_(0.95).guess('compare qviewer and gtosolver', markets)).sure, false);
});

test('several projects of one topic folder: the whole folder, sure when it only reads', async () => {
  const a = await offline().guess('look over my kalshi/polymarket trading what do you think about it any alpha also think hard', markets);
  assert.deepEqual([a.mode, a.repo, a.sure], ['folder', 'markets', true]);
  assert.equal(a.choices[0], 'folder:markets');
  // A change to both: both projects, changed in one task (not the read-only folder).
  const b = await offline().guess('fix the kalshi bot and update the polymarket fees', markets);
  assert.deepEqual([b.mode, b.repo, b.also, b.sure], ['repo', 'markets/kalshi', ['markets/polymarket'], true]);
  assert.equal(b.choices[0], 'markets/kalshi+markets/polymarket');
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

// --- cards, signals and the agreement rule ---------------------------------------------------------------
import { signals, urlsIn, card, type Card } from '../src/guess.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import { questions, answered } from '../src/features/control.ts';
import { where, whereHooks, storeCards, storedCard, wherePicks } from '../src/features/where.ts';

const c = (x: Partial<Card>): Card => ({ about: '', recent: '', dirs: [], urls: [], domain: '', ...x });
const site = ['sites/website', 'markets/kalshi', 'harvard/confessions', 'poker/thayerpoker', 'poker/gtosolver', 'bots/job-tracker'];
const cards = new Map<string, Card>([
  ['sites/website', c({ dirs: ['getsports', 'stat110', 'initials', 'charts', 'jobtracker'], domain: 'michael-han.com' })],
  ['markets/kalshi', c({ about: 'Kalshi trading monorepo', dirs: ['mm', 'sports-trader'] })],
  ['harvard/confessions', c({ urls: ['michael-han.com/initials'] })],
  ['poker/thayerpoker', c({ about: 'Poker nights', urls: ['thayerpoker.lol'] })],
  ['poker/gtosolver', c({})], ['bots/job-tracker', c({})],
]);
const withCards = (ask: any, related: any = null) => { const g = new Guesser(noEmbed, related, root, ask); g.cardOf = (r) => cards.get(r) ?? null; return g; };
const never = async () => { throw new Error('should not ask'); };

test('signals: a folder only one repo has, a link it serves, names written apart, and weaker hints', () => {
  assert.deepEqual(urlsIn('see https://www.michael-han.com/stat110/#/sheet and group.com.x and a@b.com'), [{ host: 'michael-han.com', seg: 'stat110' }]);
  const a = signals('getsports is showing games from yesterday', site, cards);
  assert.deepEqual(a.folders, [{ repo: 'sites/website', dir: 'getsports', strong: true, claimed: [] }]);
  assert.deepEqual(signals('is this good https://www.michael-han.com/stat110/#/sheet', site, cards).links, [{ url: 'michael-han.com/stat110', repos: ['sites/website'] }]);
  assert.deepEqual(signals('thayerpoker.lol buy in bug', site, cards).links[0].repos, ['poker/thayerpoker']);
  assert.deepEqual(signals('read https://x.com/a/status/1', site, cards).links, []);
  assert.deepEqual(signals('the gto solver is slow', site, cards).named, ['poker/gtosolver']);
  // A page another repo's docs point at: both are candidates, and it is not strong.
  const b = signals('improve the initials page', site, cards).folders[0];
  assert.deepEqual([b.repo, b.strong, b.claimed], ['sites/website', false, ['harvard/confessions']]);
  // An everyday word, or a word inside a longer name, is only a hint.
  const w = signals('the charts for live sports are off', site, cards);
  assert.deepEqual(w.folders, []);
  assert.deepEqual(w.weak.map((x) => `${x.repo}:${x.name}`).sort(), ['markets/kalshi:sports-trader', 'sites/website:charts']);
  // Part of a named repo's name is not a folder hit.
  const j = signals('fix the job tracker sync', site, cards);
  assert.deepEqual([j.named, j.folders], [['bots/job-tracker'], []]);
});

test('a page name or a link decides without the model, unless past chats were somewhere else', async () => {
  const a = await withCards(never).guess('getsports is showing games from yesterday fix it', site);
  assert.deepEqual([a.mode, a.repo, a.sure, a.basis], ['repo', 'sites/website', true, 'folder']);
  const b = await withCards(never).guess('can you look through this cheat sheet https://www.michael-han.com/stat110/#/sheet', site);
  assert.deepEqual([b.repo, b.sure, b.basis], ['sites/website', true, 'link']);
  let seen = '';
  const elsewhere = async () => [{ project: 'thayerpoker', score: 0.9, title: 'stat110 night' }];
  const g = withCards(async (_s: string, u: string) => { seen = u; return '{"kind":"repo","repo":"poker/thayerpoker","confidence":0.9}'; }, elsewhere);
  const d = await g.guess('stat110 leaderboard is wrong', site);
  assert.match(seen, /"stat110" is a folder inside sites\/website/);
  assert.deepEqual([d.repo, d.sure], ['poker/thayerpoker', false]); // the model went against the prompt: ask
  assert.ok(d.choices.includes('sites/website'));
});

test('a link a project only mentions in its docs is a hint, not proof', async () => {
  // The site's own repo has not reported in (it lives on another Mac): all that is known is a mention elsewhere.
  const few = ['ai/switchboard', 'markets/kalshi'];
  const known = new Map<string, Card>([['ai/switchboard', c({ urls: ['michael-han.com/stat110'] })], ['markets/kalshi', c({})]]);
  const sig = signals('https://michael-han.com/stat110 is broken on phones', few, known);
  assert.deepEqual(sig.links, [{ url: 'michael-han.com/stat110', repos: ['ai/switchboard'], loose: true }]);
  let seen = '';
  const g = new Guesser(noEmbed, null, root, async (_s: string, u: string) => { seen = u; return '{"kind":"repo","repo":"ai/switchboard","confidence":0.8}'; });
  g.cardOf = (r) => known.get(r) ?? null;
  const d = await g.guess('https://michael-han.com/stat110 is broken on phones', few);
  assert.match(seen, /maybe only as an example/);
  assert.deepEqual([d.repo, d.sure], ['ai/switchboard', false]);
});

test('the model alone does not run a task: something else has to agree', async () => {
  const kalshi = async () => '{"kind":"repo","repo":"markets/kalshi","alternatives":["sites/website"],"confidence":0.9,"why":"sports bot"}';
  // "sports" is part of a folder in two repos: ask, with both offered.
  const a = await withCards(kalshi).guess('for live sports should not have games that havent started yet', site);
  assert.deepEqual([a.repo, a.sure], ['markets/kalshi', false]);
  assert.ok(a.choices.includes('sites/website') && a.choices.includes('none'));
  // Past chats mostly there: sure.
  const there = async () => [{ project: 'kalshi', score: 0.8, title: 'mm' }, { project: 'kalshi', score: 0.7, title: 'quotes' }];
  assert.equal((await withCards(kalshi, there).guess('widen the quotes when the book is thin', site)).sure, true);
  // Past chats mostly somewhere else: not sure, however confident.
  const away = async () => [{ project: 'gtosolver', score: 0.8, title: 'x' }];
  assert.equal((await withCards(kalshi, away).guess('widen the quotes when the book is thin', site)).sure, false);
  // Too little said: not sure.
  assert.equal((await withCards(kalshi).guess('keep going', site)).sure, false);
  // A reply that is not JSON is asked for once more.
  let n = 0;
  const flaky = async () => (++n === 1 ? '' : '{"kind":"none","confidence":0.9}');
  assert.deepEqual([(await withCards(flaky).guess('what is the capital of peru', site)).mode, n], ['none', 2]);
});

test('a typed answer: a name, a page, a link, a description; never the guess that was turned down', async () => {
  const g = withCards(async (_s: string, u: string) => (/typed: "the poker night one"/.test(u) ? '{"kind":"repo","repo":"poker/thayerpoker","confidence":0.8}' : 'no idea'));
  assert.equal(await g.resolveAnswer('kalshi', 'x', site), 'markets/kalshi');
  assert.equal(await g.resolveAnswer('michael-han.com/getsports', 'for live sports hide games that have not started', site), 'sites/website');
  assert.equal(await g.resolveAnswer('the stat110 page', 'x', site), 'sites/website');
  assert.equal(await g.resolveAnswer('the poker night one', 'add buy ins', site), 'poker/thayerpoker');
  assert.equal(await g.resolveAnswer('the moon', 'x', site), null);
});

test('cards: read from a checkout, kept from workers, dropped with the repo', () => {
  const dir = join(root, 'sites', 'demo');
  mkdirSync(join(dir, 'getsports'), { recursive: true }); mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'README.md'), '# Demo\nA demo site. Live at **https://demo-site.com/app** and https://github.com/x/y.\n');
  writeFileSync(join(dir, 'CNAME'), 'www.demo-site.com\n');
  const k = card('sites/demo', root);
  assert.deepEqual([k.dirs, k.urls, k.domain], [['getsports'], ['demo-site.com/app'], 'demo-site.com']);
  assert.match(k.about, /^Demo A demo site/);
  assert.equal(card('sites/missing', root).about, '');
  const db = new Store(':memory:').db;
  storeCards(db, 'macbook', { 'sites/demo': k, 'sites/other': { about: 'x' }, '../bad': k }, 1);
  assert.deepEqual(storedCard(db, 'sites/demo')?.dirs, ['getsports']);
  assert.equal(storedCard(db, '../bad'), null);
  storeCards(db, 'macbook', { 'sites/demo': k }, 2);
  assert.equal(storedCard(db, 'sites/other'), null);
  // A heartbeat that carries cards is answered with how many arrived; one without them gets nothing added, unless the
  // cards that Mac sent are older than this daemon (they went to the daemon it replaced): then it asks, once.
  const ctx: any = { db, now: () => 3 }, reply: any = {}, plain: any = {}, first: any = {}, again: any = {};
  where.init!(ctx);
  where.onCheckin!(ctx, { host: 'mini', cards: { 'sites/third': { about: 'y' } } } as any, reply);
  where.onCheckin!(ctx, { host: 'mini' } as any, plain);
  where.onCheckin!(ctx, { host: 'macbook' } as any, first);
  where.onCheckin!(ctx, { host: 'macbook' } as any, again);
  assert.deepEqual([reply, plain, first, again, storedCard(db, 'sites/third')?.about], [{ cards: 1 }, {}, { wantCards: true }, {}, 'y']);
});

test('a site checkout another repo deploys into: its links go to the source repo', async () => {
  const two = ['harvard/qviewer', 'harvard/qviewer-app', 'sites/website'];
  const known = new Map<string, Card>([
    ['harvard/qviewer', c({ about: 'Q Viewer source', ships: ['qviewer.app', 'michael-han.com/qviewer'] })],
    ['harvard/qviewer-app', c({ about: 'Q Viewer', domain: 'qviewer.app', dirs: ['assets', 'plan'] })],
    ['sites/website', c({ domain: 'michael-han.com', dirs: ['qviewer'] })],
  ]);
  assert.deepEqual(signals('fix https://qviewer.app/EXPOS%2020 it is cluttered', two, known).links, [{ url: 'qviewer.app', repos: ['harvard/qviewer'] }]);
  assert.deepEqual(signals('the qviewer page on michael-han.com', two, known).folders, []);
  let seen = '';
  const g = new Guesser(noEmbed, null, root, async (_s: string, u: string) => { seen = u; return '{"kind":"repo","repo":"harvard/qviewer","confidence":0.9}'; });
  g.cardOf = (r) => known.get(r) ?? null;
  const d = await g.guess('fix https://qviewer.app/EXPOS%2020 it is cluttered', two);
  assert.deepEqual([d.repo, d.sure], ['harvard/qviewer', true]);
  assert.match(seen, /harvard\/qviewer-app: \(the built site of harvard\/qviewer/);
  const src = join(root, 'harvard', 'qv-src');
  mkdirSync(join(src, 'scripts'), { recursive: true });
  writeFileSync(join(src, 'scripts', 'deploy.sh'), '#!/usr/bin/env bash\n# Redeploy to https://qviewer.app and www.michael-han.com/qviewer\n');
  assert.deepEqual(card('harvard/qv-src', root).ships, ['qviewer.app', 'michael-han.com/qviewer']);
});

test('cards: a repo with no README is described by its page, its notes, its app name or its script', () => {
  const site = join(root, 'sites', 'bare');
  mkdirSync(join(site, 'plan'), { recursive: true });
  writeFileSync(join(site, 'index.html'), '<html><head><title>Q Viewer</title><meta name="description" content="Harvard course evaluations, searchable."></head></html>');
  assert.equal(card('sites/bare', root).about, 'Q Viewer: Harvard course evaluations, searchable.');
  const tracker = join(root, 'bots', 'tracker2');
  mkdirSync(tracker, { recursive: true });
  writeFileSync(join(tracker, 'PRODUCT.md'), '# Product\n\n<!-- schema 1 -->\n\nScope: the /tracker app only.\n\n## Users\n\nOne person.\n');
  writeFileSync(join(tracker, 'DESIGN.md'), '---\nname: x\ndescription: A calm recruiting tracker.\ncolors:\n  a: b\n---\n# Design\n');
  assert.equal(card('bots/tracker2', root).about, 'Scope: the /tracker app only. — A calm recruiting tracker.');
  // Its notes, by title: what it is working on.
  mkdirSync(join(tracker, 'docs'), { recursive: true });
  writeFileSync(join(tracker, 'docs', 'GAP_PLAN.md'), '# Closing the gaps\n\nText.\n');
  writeFileSync(join(tracker, 'docs', 'sync_notes.md'), 'No title here.\n');
  assert.deepEqual(card('bots/tracker2', root).notes!.split('; ').sort(), ['Closing the gaps', 'Design', 'Product', 'sync notes'].sort());
  const app = join(root, 'ios', 'booker');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'project.yml'), 'name: Booker\noptions:\n  bundleIdPrefix: x\n');
  assert.match(card('ios/booker', root).about, /^iPhone app Booker/);
  const bot = join(root, 'sites', 'feed');
  mkdirSync(bot, { recursive: true });
  writeFileSync(join(bot, 'login.py'), '#!/usr/bin/env python3\n"""One-time sign-in."""\n');
  writeFileSync(join(bot, 'scrape.py'), '#!/usr/bin/env python3\n"""Reply feed scraper. Every run opens X and merges what it sees into a store."""\nimport os\n');
  assert.equal(card('sites/feed', root).about, 'Reply feed scraper. Every run opens X and merges what it sees into a store.');
});

test('recent work: the latest sessions in any harness and tasks, as repos, latest first', () => {
  const known = ['ai/byegram', 'bots/job-tracker', 'ios/rollcall', 'archive/hardest'];
  assert.deepEqual(recentRepos([
    { project: 'bots/job-tracker', at: 50 }, { project: 'ai/byegram', at: 90 }, { project: '~/Desktop/projects/rollcall', at: 70 },
    { project: 'claude-app', at: 99 }, { project: 'archive/hardest', at: 95 }, { project: 'ai/byegram', at: 10 },
  ], known), ['ai/byegram', 'ios/rollcall', 'bots/job-tracker']);
});

test('which project: a typed answer is worked out or asked again', async () => {
  const db = new Store(':memory:').db, tasks = new Tasks(db);
  let t = 10;
  const ctx: any = { db, tasks, now: () => t++, notify() {}, data: root, root, projects: root, routing: () => ({}), repos: () => ({}) };
  where.init!(ctx);
  const choices = ['markets/kalshi', 'poker/thayerpoker', 'none'];
  const submit = (prompt: string) => { const task = tasks.create({ repo: 'markets/kalshi', repoMode: 'ask', prompt, taskClass: 'feature' }, t++); where.onSubmit!(ctx, task, { _where: { choices, repos: site, why: 'sports' } }); return task; };
  const answer = async (taskId: number, a: { picked: string[]; other: string }) => {
    const q = questions(db).pending(taskId)[0];
    questions(db).answer(q.id, [a], t++);
    for (const h of answered) h(ctx, questions(db).get(q.id)!, [a]);
    await new Promise((r) => setTimeout(r, 5));
  };
  whereHooks.resolve = async (said) => (said.includes('getsports') ? 'sites/website' : null);
  const a = submit('for live sports hide games that have not started');
  assert.match(questions(db).pending(a.id)[0].questions[0].question, /best guess is markets\/kalshi/);
  await answer(a.id, { picked: [], other: 'michael-han.com/getsports' });
  assert.deepEqual([tasks.get(a.id)!.repo, tasks.get(a.id)!.repoMode], ['sites/website', 'pick']);
  assert.equal(wherePicks(db)[0].target, 'sites/website');
  // Not something it can place: asked again, the task still waits and does not run on the first guess.
  const b = submit('fix the thing');
  await answer(b.id, { picked: [], other: 'the moon' });
  assert.equal(tasks.get(b.id)!.repoMode, 'ask');
  assert.match(questions(db).pending(b.id)[0].questions[0].question, /couldn't tell which project "the moon" is/);
  await answer(b.id, { picked: ['poker/thayerpoker'], other: '' });
  assert.deepEqual([tasks.get(b.id)!.repo, tasks.get(b.id)!.repoMode], ['poker/thayerpoker', 'pick']);
  // A combination that takes in a repo closed to switchboard: never set, never offered, asked again.
  whereHooks.closed = (r) => r === 'poker/thayerpoker';
  const c = submit('show the poker stats on kalshi');
  assert.ok(!questions(db).pending(c.id)[0].questions[0].options.some((o: any) => o.label === 'poker/thayerpoker'));
  await answer(c.id, { picked: [], other: 'markets/kalshi + poker/thayerpoker' });
  assert.deepEqual([tasks.get(c.id)!.repoMode, tasks.get(c.id)!.also], ['ask', []]);
  assert.match(questions(db).pending(c.id).at(-1)!.questions[0].question, /thayerpoker is closed to switchboard tasks/);
  await answer(c.id, { picked: ['markets/kalshi'], other: '' });
  assert.deepEqual([tasks.get(c.id)!.repo, tasks.get(c.id)!.repoMode], ['markets/kalshi', 'pick']);
  whereHooks.closed = () => false;
  whereHooks.resolve = null;
});

test('asksOnly: a question or a hands-off request ends as answered; a change that came to nothing does not', () => {
  for (const q of ['how does the blackjack trainer decide when to reshuffle the shoe? one short paragraph, dont change anything',
    'why is the deploy slow? just explain, dont change anything', 'look over my kalshi trading what do you think', 'what does this repo do?',
    'explain the routing table', 'go through the solver code read-only and tell me where it is slow']) assert.equal(asksOnly(q), true, q);
  for (const q of ['add a dark mode', 'fix the footer typo', 'can you add a test for the route?', 'make the deploy faster',
    'blackjack trainer: add a package.json whose npm test runs the strategy tests']) assert.equal(asksOnly(q), false, q);
});

// --- a second opinion, and asking while the request is typed ---------------------------------------------
const say = (by: string, o: object, ms = 0) => { const f: any = async () => { f.n++; await new Promise((ok) => setTimeout(ok, ms)); return { text: JSON.stringify(o), by }; }; f.n = 0; return f; };
const unsure = { kind: 'repo', repo: 'poker/gtosolver', confidence: 0.7 }, firmly = { ...unsure, confidence: 0.95 };
const two = (a: any, b: any) => { const g = new Guesser(noEmbed, null, root, a); g.second = b; return g; };
const asking = 'speed up the slow river lookups in production';

test('second opinion: not waited for when the first is sure; two models agreeing settles an unsure one', async () => {
  const t0 = Date.now();
  assert.equal((await two(say('x', firmly), say('y', firmly, 2000)).guess(asking, repos)).sure, true);
  assert.ok(Date.now() - t0 < 1000);
  const b = await two(say('x', unsure), say('y', firmly, 5)).guess(asking, repos);
  assert.deepEqual([b.repo, b.sure], ['poker/gtosolver', true]);
});

test('second opinion: disagreeing, shaky, late or from the same model never settles it', async () => {
  const other = await two(say('x', unsure), say('y', { ...firmly, repo: 'sites/website' })).guess(asking, repos);
  assert.deepEqual([other.repo, other.sure, other.choices.slice(0, 2)], ['sites/website', false, ['sites/website', 'poker/gtosolver']]);
  assert.equal((await two(say('x', unsure), say('y', unsure)).guess(asking, repos)).sure, false);
  assert.equal((await two(say('x', unsure), say('x', firmly)).guess(asking, repos)).sure, false);
  const slow = two(say('x', unsure), say('y', firmly, 300)); slow.secondWait = 20;
  assert.deepEqual([(await slow.guess(asking, repos)).sure, (await slow.guess(asking, repos)).repo], [false, 'poker/gtosolver']);
  const alone = await two(async () => { throw new Error('down'); }, say('y', firmly)).guess(asking, repos);
  assert.deepEqual([alone.repo, alone.sure], ['poker/gtosolver', true]);
});

test('a draft asks one model, and the finished request does not ask it again', async () => {
  const a = say('x', unsure), b = say('y', firmly), g = two(a, b);
  assert.equal((await g.draft(asking, repos)).sure, false);
  assert.deepEqual([a.n, b.n], [1, 0]);
  assert.equal((await g.guess(`${asking} `, repos)).sure, true);
  assert.deepEqual([a.n, b.n], [1, 1]);
  assert.equal((await g.draft('fix the edit engine', repos)).sure, true); // named: no model at all
  assert.deepEqual([a.n, b.n], [1, 1]);
});

// --- one change across several projects (a backend and its frontend) ---
const stack = ['shop/shop-api', 'shop/shop-web', 'shop/shop-ios', 'shop/ledger', 'sites/website', 'archive/shop-old'];

test('projects that are parts of one product', () => {
  assert.deepEqual(partnersOf('shop/shop-api', stack), ['shop/shop-web', 'shop/shop-ios']);
  assert.deepEqual(partnersOf('shop/ledger', stack), []);
  assert.deepEqual(partnersOf('sites/website', stack), []);
  assert.deepEqual(partnersOf('ai/app', ['ai/app', 'ai/app-backend', 'ai/apple']), ['ai/app-backend']);
  assert.deepEqual(partnersOf('ai/kalshi', ['ai/kalshi', 'ai/polymarket']), []);
});

test('several projects as one target: written, read back, labelled and typed', () => {
  assert.equal(target({ mode: 'repo', repo: 'shop/shop-api', also: ['shop/shop-web'] }), 'shop/shop-api+shop/shop-web');
  assert.equal(target({ mode: 'repo', repo: 'shop/shop-api' }), 'shop/shop-api');
  assert.deepEqual(resolveTarget('shop/shop-api+shop/shop-web', stack), { repo: 'shop/shop-api', repoMode: 'pick', also: ['shop/shop-web'] });
  assert.equal(resolveTarget('shop/shop-api+shop/nope', stack), null);
  assert.deepEqual(resolveTarget('shop/shop-api+shop/shop-api', stack), { repo: 'shop/shop-api', repoMode: 'pick' });
  assert.deepEqual(choiceLabel('shop/shop-api+shop/shop-web', stack).label, 'shop-api + shop-web');
  assert.match(choiceLabel('shop/shop-api+shop/shop-web', stack).description, /both together/);
  assert.equal(parseChoice('shop-api and shop-web', stack), 'shop/shop-api+shop/shop-web');
  assert.equal(parseChoice('shop/shop-api + shop/shop-ios', stack), 'shop/shop-api+shop/shop-ios');
  assert.equal(parseChoice('shop-api and nothing', stack), null);
});

test('one of two named projects that may only be the reference: asked, the one to change first', async () => {
  const g = await offline().guess('Fix shop-web to match shop-api', stack);
  assert.deepEqual([g.repo, g.sure], ['shop/shop-web', false]);
  assert.deepEqual(g.choices.slice(0, 2), ['shop/shop-web', 'shop/shop-web+shop/shop-api']);
  // Both to change, in so many words: sure.
  assert.equal((await offline().guess('add a wishlist field to shop-api and shop-web', stack)).sure, true);
});

test('a project the request says to leave alone is never one it changes', async () => {
  for (const p of ['Only update shop-web. Leave shop-api alone.', "update shop-web but don't touch shop-api", 'fix shop-web, keep shop-api as is', 'add a field to shop-web on both ends, but not shop-api']) {
    const g = await offline().guess(p, stack);
    assert.equal(g.repo, 'shop/shop-web', p);
    assert.ok(!(g.also ?? []).includes('shop/shop-api'), p);
  }
  assert.deepEqual(leftAlone('fix shop-web and shop-api', stack), []);
  // Nor when the model says so.
  const m = await new Guesser(noEmbed, null, root, async () => '{"kind":"repos","repos":["shop/shop-web","shop/shop-api"],"confidence":0.9}').guess('restyle shop-web and leave shop-api alone', stack);
  assert.deepEqual([m.repo, m.also ?? []], ['shop/shop-web', []]);
});

test('a change to a project "on both ends" takes its other parts along', async () => {
  const g = await offline().guess('add a discount code field to shop-api, both backend and frontend', stack);
  assert.deepEqual([g.mode, g.repo, g.also, g.sure], ['repo', 'shop/shop-api', ['shop/shop-web', 'shop/shop-ios'], true]);
  // The same project with no word about the other end: just that one.
  const h = await offline().guess('add a discount code field to shop-api', stack);
  assert.deepEqual([h.repo, h.also ?? []], ['shop/shop-api', []]);
  // Only reading: never several to change.
  assert.notEqual((await offline().guess('explain how shop-api and shop-web talk to each other', stack)).also?.length, 1);
});

test('the picker model can file one change into several projects', async () => {
  let seen = '';
  const ask = async (_s: string, u: string) => { seen = u; return '{"kind":"repos","repos":["shop/shop-api","shop/shop-web","nope/x"],"confidence":0.9,"why":"api and page"}'; };
  const g = await new Guesser(noEmbed, null, root, ask).guess('let customers save a wishlist', stack);
  assert.deepEqual([g.mode, g.repo, g.also, g.sure], ['repo', 'shop/shop-api', ['shop/shop-web'], true]);
  assert.equal(g.choices[0], 'shop/shop-api+shop/shop-web');
  assert.match(seen, /shop\/shop-api: \(part of one product with shop\/shop-web, shop\/shop-ios\)/);
  // A single repo picked for a change, unsure: its other parts together are offered too.
  const one = await new Guesser(noEmbed, null, root, async () => '{"kind":"repo","repo":"shop/shop-web","confidence":0.6}').guess('fix the checkout', stack);
  assert.equal(one.sure, false);
  assert.ok(one.choices.includes('shop/shop-web+shop/shop-api+shop/shop-ios'), one.choices.join(' '));
  // "repos" with only one listed path is just that repo.
  const solo = await new Guesser(noEmbed, null, root, async () => '{"kind":"repos","repos":["shop/ledger"],"confidence":0.9}').guess('balance the ledger totals', stack);
  assert.deepEqual([solo.mode, solo.repo, solo.also ?? []], ['repo', 'shop/ledger', []]);
});

test('a combined diff puts each project under its name', () => {
  const d = 'diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-x\n+y\n';
  const p = prefixDiff(d, 'shop/shop-web');
  assert.match(p, /^diff --git a\/shop\/shop-web\/src\/a\.ts b\/shop\/shop-web\/src\/a\.ts$/m);
  assert.match(p, /^--- a\/shop\/shop-web\/src\/a\.ts$/m);
  assert.match(p, /^\+\+\+ b\/shop\/shop-web\/src\/a\.ts$/m);
  assert.match(p, /^\+y$/m);
  assert.equal(sideWorktree('/wt', 77, 'shop/shop-web'), '/wt/77-shop+shop-web');
  assert.notEqual(sideWorktree('/wt', 77, 'shop/api'), sideWorktree('/wt', 77, 'shop-api'));
});

test('dedupeRepos collapses duplicate clones pointing to the same git remote', () => {
  assert.equal(remoteKey('https://github.com/User/ThayerPoker.git'), 'github.com/user/thayerpoker');
  assert.equal(remoteKey('git@github.com:user/thayerpoker.git'), 'github.com/user/thayerpoker');
  assert.equal(remoteKey('ssh://git@github.com/user/thayerpoker'), 'github.com/user/thayerpoker');
  const out = dedupeRepos(
    ['archive/thayerpoker', 'ios/thayerpoker', 'poker/thayerpoker', 'sites/getstuff', 'thayerpoker'],
    {
      'archive/thayerpoker': 'https://github.com/michaellhan/thayerpoker.git',
      'poker/thayerpoker': 'https://github.com/michaellhan/thayerpoker.git',
      'thayerpoker': 'git@github.com:michaellhan/thayerpoker.git',
      'ios/thayerpoker': 'https://github.com/michaellhan/thayerpoker-ios.git',
    },
  );
  assert.deepEqual(out, ['ios/thayerpoker', 'poker/thayerpoker', 'sites/getstuff']);
});

test('repos sharing a basename pick one repo by default instead of bundling all of them', async () => {
  const dup = ['poker/thayerpoker', 'ios/thayerpoker', 'sites/website'];
  const dupCards = new Map<string, Card>([
    ['poker/thayerpoker', c({ about: 'Web poker tables', urls: ['thayerpoker.lol'] })],
    ['ios/thayerpoker', c({ about: 'iPhone app for ThayerPoker' })],
    ['sites/website', c({})],
  ]);
  const make = (ask: any) => { const g = new Guesser(noEmbed, null, root, ask); g.cardOf = (r) => dupCards.get(r) ?? null; return g; };

  // With a live link pointing to the web repo, settles on that single repo without asking or bundling ios.
  const linked = await make(never).guess('add option to play at two tables at once online thayerpoker.lol', dup);
  assert.deepEqual([linked.mode, linked.repo, linked.also ?? [], linked.sure], ['repo', 'poker/thayerpoker', [], true]);

  // Without a link, does not blindly bundle web + ios; even if the model returns kind "repos" for both, collapses to one.
  const collapsed = await make(async () => '{"kind":"repos","repos":["poker/thayerpoker","ios/thayerpoker"],"confidence":0.9,"why":"thayerpoker"}')
    .guess('add option to play at two tables at once on thayerpoker', dup);
  assert.deepEqual([collapsed.mode, collapsed.repo, collapsed.also ?? []], ['repo', 'poker/thayerpoker', []]);

  // Offline without a link: picks one repo (unsure) and does not propose bundling them into "+".
  const off = await make(async () => { throw new Error('offline'); }).guess('fix thayerpoker buy in', dup);
  assert.equal(off.also, undefined);
  assert.equal(off.sure, false);
  assert.ok(!off.choices.some((x) => x.includes('+')), off.choices.join(' '));
});
