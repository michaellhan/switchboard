// Race and split: the parsers, the pickers and the two group state machines, driven with fake task updates
// (no agent, no worker, no git).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks, type Task } from '../src/tasks.ts';
import { mergeParts } from '../src/worker.ts';
import * as G from '../src/git.ts';
import { pushFeature } from '../src/features/push.ts';
import { multi, settled, view, holdState, jsonObjects, parseVerdict, parsePlan, overlap, suggestSplit, pickContenders, pickJudge, spare, judgePrompt, partPrompt } from '../src/features/multi.ts';

const cfg = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
const REPO = 'sites/demo';

// ---------------------------------------------------------------------------
// A daemon in miniature: the real task store and the real feature, with the worker's updates played by hand.
// ---------------------------------------------------------------------------
function world(o: { vendors?: string[]; maxRunning?: number } = {}) {
  const store = new Store(':memory:');
  const tasks = new Tasks(store.db);
  const data = mkdtempSync(join(tmpdir(), 'sb-multi-'));
  let clock = 1000;
  const sent: { code: number; body: any }[] = [];
  const ctx: any = {
    db: store.db, tasks, store, now: () => clock, root: '', data, projects: '', routing: () => cfg, repos: () => ({}),
    send: (_res: any, code: number, body: any) => { sent.push({ code, body }); },
    json: async (req: any) => req.body ?? {}, bytes: async () => Buffer.alloc(0), notify() {},
    // What POST /api/tasks does, without the repo guesser.
    submit: async (b: any) => {
      const none = b.repo === 'none';
      const t = tasks.create({ repo: none ? '' : b.repo, repoMode: none ? 'none' : 'pick', prompt: String(b.prompt), taskClass: b.class ?? 'feature', vendorPin: b.vendor ?? null,
        mode: b.mode ?? 'auto', tools: Array.isArray(b.tools) ? b.tools : [], attachments: tasks.freeUploads(b.attachments), parent: b.parent ?? null }, clock);
      multi.onSubmit!(ctx, t, b);
      return tasks.get(t.id)!;
    },
  };
  multi.init!(ctx);
  // Push hears every status change through multi's broadcast, as in the daemon (its "push: off" line muted).
  const log = console.log; console.log = () => {}; try { pushFeature.init!(ctx); } finally { console.log = log; }
  tasks.seenWorker('mac', { vendors: o.vendors ?? ['claude', 'codex', 'agy'], repos: [REPO], maxRunning: o.maxRunning ?? 3, running: [] }, clock);
  const get = (id: number) => tasks.get(id)!;
  const kids = (parent: number, role?: string) => (store.db.prepare('SELECT * FROM multi_children WHERE parent=? ORDER BY task').all(parent) as any[]).filter((c) => !role || c.role === role);
  /** A status change the way the daemon stores one, then the hook. A cancelled task ignores its worker, as in the daemon. */
  const upd = async (id: number, patch: Partial<Task>) => {
    const before = get(id);
    if (before.status === 'cancelled') return;
    tasks.update(id, patch, ++clock);
    if (patch.status && patch.status !== before.status) multi.onStatus!(ctx, get(id), before.status);
    await settled();
  };
  /** A worker takes a queued task: returns what the plan would carry for it. */
  const take = async (id: number, vendor = get(id).vendorPin ?? 'codex', model = 'm-' + vendor) => {
    assert.equal(get(id).status, 'queued', `task ${id} should be queued`);
    const d = { pick: { vendor, model } }, more: any = {};
    multi.onPlan!(ctx, get(id), d, more, {});
    tasks.claim(id, 'mac', { vendor: d.pick.vendor, model: d.pick.model, branch: get(id).repoMode === 'none' ? null : `sb/task-${id}` }, ++clock);
    multi.onStatus!(ctx, get(id), 'queued');
    await settled();
    return more;
  };
  /** A contender or part comes to rest before the merge. */
  const ready = async (id: number, tests: 'passed' | 'failed' = 'passed', summary = `I did the work of task ${id}.`) => {
    tasks.addEvent(id, 'result', summary, clock);
    tasks.setDiff(id, `diff --git a/f${id}.txt b/f${id}.txt\n--- a/f${id}.txt\n+++ b/f${id}.txt\n@@ -1 +1,2 @@\n one\n+two ${id}\n`, clock);
    await upd(id, { status: 'done_local', result: `Ready on branch sb/task-${id} (tests ${tests}). Not merged: waiting for the go-ahead.` });
  };
  const submit = async (b: any) => { const t = await ctx.submit({ repo: REPO, prompt: 'Add a dark mode to the settings page', ...b }); await settled(); return get(t.id); };
  /** A request to the feature's own routes. */
  const call = async (method: string, path: string, body: any = {}) => {
    sent.length = 0;
    try { const ok = await multi.handle!(ctx, { method, body } as any, {} as any, new URL(`http://x${path}`)); await settled(); return ok ? sent.at(-1)! : { code: 404, body: null }; }
    catch (e: any) { await settled(); if (e?.code !== 400) throw e; return { code: 400, body: { error: e.message } }; }
  };
  const done = () => rmSync(data, { recursive: true, force: true });
  return { ctx, tasks, store, get, kids, upd, take, ready, submit, call, done, tick: (n = 1) => { clock += n; } };
}

/** Start a race and bring both attempts to rest. */
async function raced(w: ReturnType<typeof world>, o: { race?: any; a?: 'passed' | 'failed'; b?: 'passed' | 'failed' } = {}) {
  const p = await w.submit({ race: o.race ?? true });
  const [a, b] = w.kids(p.id, 'contender').map((c) => c.task as number);
  assert.equal((await w.take(a)).hold, true);
  assert.equal((await w.take(b)).hold, true);
  await w.ready(a, o.a ?? 'passed');
  await w.ready(b, o.b ?? 'passed');
  return { p: p.id, a, b, judge: () => w.kids(p.id, 'judge').at(-1)?.task as number };
}
const verdict = (winner: string, extra: any = {}) => `Here is what I found.\n\n\`\`\`json\n${JSON.stringify({ winner, attempt_a: 'A adds the switch.', attempt_b: 'B adds the switch and remembers it.', why: 'B keeps your choice after a restart.', risk: '', ...extra })}\n\`\`\`\nThat is my verdict.`;

// ---------------------------------------------------------------------------
// Parsers.
// ---------------------------------------------------------------------------
test('multi: JSON is found inside prose, fences and stray braces', () => {
  assert.deepEqual(jsonObjects('{"a":1}'), [{ a: 1 }]);
  assert.deepEqual(jsonObjects('Sure! ```json\n{"a": {"b": "}"}}\n``` done').at(0), { a: { b: '}' } });
  assert.deepEqual(jsonObjects('I looked at {this} and then {"winner":"A","why":"it has a } in it"} ok'), [{ winner: 'A', why: 'it has a } in it' }]);
  assert.deepEqual(jsonObjects('no json here { at all'), []);
  assert.deepEqual(jsonObjects('[1,2]'), []);
});

test('multi: the judge verdict parser', () => {
  const v = parseVerdict(verdict('B'))!;
  assert.equal(v.winner, 'B');
  assert.equal(v.b, 'B adds the switch and remembers it.');
  assert.equal(v.why, 'B keeps your choice after a restart.');
  assert.equal(v.risk, '');
  assert.equal(parseVerdict('{"winner":"Attempt A","why":"x","risk":"None."}')?.winner, 'A');
  assert.equal(parseVerdict('{"winner":"Attempt A","why":"x","risk":"None."}')?.risk, '');
  assert.equal(parseVerdict('My pick: {"winner": "neither", "why": "both delete user data", "risk": ["loses data", "no undo"]} thanks')?.winner, 'neither');
  assert.equal(parseVerdict('{"winner": "neither", "risk": ["loses data", "no undo"]}')?.risk, 'loses data no undo');
  assert.equal(parseVerdict('{"winner":"none"}')?.winner, 'neither');
  assert.equal(parseVerdict('{"winner":"b"}')?.winner, 'B');
  // No winner that can be read: not a verdict.
  assert.equal(parseVerdict('I think A is better.'), null);
  assert.equal(parseVerdict('{"winner":"C"}'), null);
  assert.equal(parseVerdict('{"winner":"A or B"}'), null);
  assert.equal(parseVerdict(''), null);
  // The first object that names a winner counts, not an example object before it.
  assert.equal(parseVerdict('The diff contains {"x":1}. Verdict: {"winner":"A","why":"smaller"}')?.winner, 'A');
});

test('multi: the planner output parser', () => {
  const good = { split: true, reason: 'three areas', parts: [
    { title: 'API', prompt: 'Build the endpoint', owns: ['src/api/'] },
    { title: 'Page', prompt: 'Build the page', owns: ['./web/settings.html', 'web/settings.js'] },
    { title: 'Docs', prompt: 'Write it up', owns: ['docs/**'] },
  ], integration: 'wire the page to the endpoint' };
  const p = parsePlan(`Here is the plan:\n\`\`\`json\n${JSON.stringify(good)}\n\`\`\``)!;
  assert.equal(p.split, true);
  if (!p.split) throw new Error('unreachable');
  assert.deepEqual(p.parts.map((x) => x.title), ['API', 'Page', 'Docs']);
  assert.deepEqual(p.parts[1].owns, ['web/settings.html', 'web/settings.js']);
  assert.deepEqual(p.parts[2].owns, ['docs/']);
  assert.equal(p.integration, 'wire the page to the endpoint');
  // "Don't split" is an answer, with its reason.
  assert.deepEqual(parsePlan('{"split": false, "reason": "it is one small change"}'), { split: false, reason: 'it is one small change' });
  // Plans that break the rules run as one task, with the reason in plain words.
  const one = parsePlan(JSON.stringify({ split: true, parts: [good.parts[0]] }))!;
  assert.equal(one.split, false);
  const six = parsePlan(JSON.stringify({ split: true, parts: Array.from({ length: 6 }, (_, i) => ({ title: `p${i}`, prompt: 'x', owns: [`d${i}/`] })) }))!;
  assert.equal(six.split, false);
  assert.match(six.reason, /6 parts/);
  const clash = parsePlan(JSON.stringify({ split: true, parts: [{ title: 'a', prompt: 'x', owns: ['src/'] }, { title: 'b', prompt: 'y', owns: ['src/api/x.ts'] }] }))!;
  assert.equal(clash.split, false);
  assert.match(clash.reason, /src\/api\/x\.ts/);
  const hollow = parsePlan(JSON.stringify({ split: true, parts: [{ title: 'a', prompt: 'x', owns: [] }, { title: 'b', prompt: 'y', owns: ['b/'] }] }))!;
  assert.equal(hollow.split, false);
  assert.match(hollow.reason, /files of its own/);
  assert.equal(parsePlan('I would split it into three parts.'), null);
});

test('multi: owned paths overlap when one is the other or lies inside it', () => {
  const part = (...owns: string[]) => ({ title: 't', prompt: 'p', owns });
  assert.equal(overlap([part('src/a.ts'), part('src/b.ts')]), null);
  assert.equal(overlap([part('src/api/'), part('src/apix/')]), null);
  assert.equal(overlap([part('src/a.ts'), part('docs/', 'src/a.ts')]), 'src/a.ts');
  assert.equal(overlap([part('src'), part('src/a.ts')]), 'src/a.ts');
  assert.equal(overlap([part('web/'), part('web')]), 'web/');
});

test('multi: split is only suggested for requests that read like several jobs', () => {
  assert.equal(suggestSplit('fix the typo in the header').split, false);
  const list = `Please do these for the settings page, each is separate from the others and can be done on its own:\n1. add a dark mode switch that remembers the choice\n2. add an export button to the history table\n3. write the help page for both\n`;
  assert.equal(suggestSplit(list).split, true);
  assert.match(suggestSplit(list).why, /3 separate things/);
  assert.equal(suggestSplit('- a\n- b\n- c').split, false); // short lists are one small task
});

// ---------------------------------------------------------------------------
// Who races, who judges.
// ---------------------------------------------------------------------------
const vv = (vendor: string, state: string, used: number[]) => ({ vendor, state, windows: used.map((u, i) => ({ key: `w${i}`, state, usedPct: u, resetsAt: null, headroom: null, stale: false, why: '' })) }) as any;

test('multi: a race takes the two vendors with the most quota to spare', () => {
  const v = { claude: vv('claude', 'amber', [80]), codex: vv('codex', 'green', [40, 10]), agy: vv('agy', 'green', [20]) };
  const all = ['claude', 'codex', 'agy'];
  assert.ok(spare(v.agy) > spare(v.codex) && spare(v.codex) > spare(v.claude));
  assert.deepEqual(pickContenders(v, all), ['agy', 'codex']);
  // A pinned vendor races first, against the best of the rest.
  assert.deepEqual(pickContenders(v, all, { pin: 'claude' }), ['claude', 'agy']);
  // Out of quota, or on no Mac: not in the race. Fewer than two left: no race.
  assert.deepEqual(pickContenders({ ...v, agy: vv('agy', 'red', [100]) }, all), ['codex', 'claude']);
  assert.deepEqual(pickContenders(v, ['codex']), []);
  assert.deepEqual(pickContenders({ ...v, agy: vv('agy', 'red', [100]), claude: vv('claude', 'red', [100]) }, all), []);
  // Named by the caller (tests): taken as given, the same vendor twice included.
  assert.deepEqual(pickContenders(v, ['codex'], { vendors: ['codex', 'codex'] }), ['codex', 'codex']);
  assert.deepEqual(pickContenders(v, all, { vendors: ['codex', 'nope'] }), ['agy', 'codex']);
  // A named vendor that no Mac with the project offers would never start: the best other one stands in.
  assert.deepEqual(pickContenders(v, ['claude', 'codex'], { vendors: ['codex', 'agy'] }), ['codex', 'claude']);
  assert.deepEqual(pickContenders(v, ['codex'], { vendors: ['codex', 'agy'] }), []);
});

test('multi: the judge is a third vendor when one has quota, else the stronger model of the roomier contender', () => {
  const v = { claude: vv('claude', 'green', [30]), codex: vv('codex', 'green', [10]), agy: vv('agy', 'green', [50]) };
  const all = ['claude', 'codex', 'agy'];
  const wrote = [{ vendor: 'claude', model: cfg.models.claude.default }, { vendor: 'codex', model: cfg.models.codex.fast }];
  const third = pickJudge(v, all, wrote, cfg)!;
  assert.equal(third.vendor, 'agy');
  assert.equal(third.model, cfg.models.agy.default); // its strongest tier
  assert.equal(third.same, false);
  // No third vendor: the contender with more to spare (codex here), on a model that wrote neither attempt.
  const red = { ...v, agy: vv('agy', 'red', [100]) };
  const own = pickJudge(red, all, wrote, cfg)!;
  assert.equal(own.vendor, 'codex');
  assert.equal(own.model, cfg.models.codex.deep);
  assert.equal(own.same, false);
  // Even its strongest model wrote an attempt: the next one down, never the same model if avoidable.
  const deep = pickJudge(red, all, [wrote[0], { vendor: 'codex', model: cfg.models.codex.deep }], cfg)!;
  assert.equal(deep.vendor, 'codex');
  assert.notEqual(deep.model, cfg.models.codex.deep);
  assert.equal(deep.same, false);
  // Claude's deep model only when Claude has plenty left.
  const cl = pickJudge({ ...red, codex: vv('codex', 'red', [100]) }, all, wrote, cfg)!;
  assert.equal(cl.vendor, 'claude');
  assert.equal(cl.model, cfg.models.claude.deep);
  const tight = pickJudge({ ...red, codex: vv('codex', 'red', [100]), claude: vv('claude', 'amber', [70]) }, all, [{ vendor: 'claude', model: cfg.models.claude.fast }, wrote[1]], cfg)!;
  assert.equal(tight.model, cfg.models.claude.default);
  // Named by the caller: "codex" or "codex.fast".
  assert.equal(pickJudge(v, all, wrote, cfg, 'codex')!.vendor, 'codex');
  const forced = pickJudge(v, all, wrote, cfg, 'codex.fast')!;
  assert.equal(forced.model, cfg.models.codex.fast);
  assert.equal(forced.same, true); // it wrote attempt B: flagged, not hidden
});

test('multi: the judge prompt carries the request, both summaries, test results and diffs, and stays under the prompt cap', () => {
  const side = (slot: string, tests: string) => ({ slot, vendor: 'codex', model: 'm', tests, testOut: 'x'.repeat(5000), summary: 's'.repeat(5000), stat: '3 files', diff: 'd'.repeat(50000), file: `attempt-${slot}.diff` });
  const p = judgePrompt('r'.repeat(20000), [side('A', 'passed'), side('B', 'failed')]);
  assert.ok(p.length < 20000, `prompt is ${p.length} chars`);
  assert.match(p, /## Attempt A \(by Codex, m\)/);
  assert.match(p, /Tests: FAILED/);
  assert.match(p, /attempt-B\.diff/);
  assert.match(p, /does not read code/);
  assert.match(p, /"winner": "A" or "B" or "neither"/);
  const pp = partPrompt('Do the big thing', [{ title: 'API', prompt: 'endpoint', owns: ['src/api/'] }, { title: 'Page', prompt: 'page', owns: ['web/'] }], 1);
  assert.match(pp, /You are doing part 2: Page/);
  assert.match(pp, /Part 1: API \(owns src\/api\/\)/);
});

// ---------------------------------------------------------------------------
// The race.
// ---------------------------------------------------------------------------
test('multi race: both done, the judge picks, the winner is finished and the loser discarded', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w);
  // The parent never runs itself; the attempts are its hidden children, one per vendor, same prompt.
  assert.equal(w.get(p).group, 'race');
  assert.deepEqual(w.tasks.search({}).tasks.map((t) => t.id), [p]);
  assert.deepEqual([w.get(a).vendorPin, w.get(b).vendorPin], ['claude', 'codex']);
  assert.equal(w.get(a).prompt, w.get(p).prompt);
  assert.equal(w.get(a).parent, p);
  assert.match(w.get(a).title!, /^Attempt A \(Claude\)/);
  // Both in: a third vendor judges, as a task without a repo, with both diffs attached.
  const j = judge();
  assert.equal(w.get(j).vendorPin, 'agy');
  assert.equal(w.get(j).repoMode, 'none');
  assert.equal(w.get(j).attachments.length, 2);
  assert.match(w.get(j).prompt, /Attempt A \(by Claude/);
  assert.equal(view(w.ctx, p).phase, 'judging');
  assert.equal(w.get(p).status, 'running');
  const plan = await w.take(j, 'agy', 'whatever');
  assert.equal(plan.hold, undefined);
  assert.equal(w.get(j).model, cfg.models.agy.default); // the judge's model is set by the feature, not the route
  await w.upd(j, { status: 'answered', result: verdict('B', { risk: 'It changes how settings are saved.' }) });
  // B goes on to the normal finish; A is kept while the choice can still change.
  let v = view(w.ctx, p);
  assert.equal(v.phase, 'finishing');
  assert.equal(v.chosen, 'B');
  assert.equal(v.by, 'judge');
  assert.equal(v.verdict.why, 'B keeps your choice after a restart.');
  assert.equal(v.window, 'open');
  assert.equal(v.contenders[0].canUse, true);
  assert.equal(v.contenders[1].canUse, false);
  assert.equal(w.get(b).status, 'queued');
  assert.equal(holdState(w.ctx, b), 'finish');
  assert.equal(w.get(a).status, 'done_local');
  assert.deepEqual(await w.take(b), { finish: true });
  await w.upd(b, { status: 'reviewing' });
  assert.equal(w.get(p).status, 'reviewing');
  assert.match(w.get(p).result!, /Codex's attempt is getting a second opinion \(the judge \(Antigravity\) picked it\)/);
  // The merge starts: the window closes and the loser is discarded on its Mac.
  await w.upd(b, { status: 'merging' });
  v = view(w.ctx, p);
  assert.equal(v.window, 'closed');
  assert.equal(v.contenders[0].canUse, false);
  assert.equal(w.get(a).status, 'cancelled');
  assert.equal(v.contenders[0].discarded, true);
  assert.deepEqual(multi.onHeartbeat!(w.ctx, 'mac', {}), { discard: [{ id: a, repo: REPO, branch: `sb/task-${a}` }] });
  assert.equal(multi.onHeartbeat!(w.ctx, 'mini', {}), undefined);
  assert.equal((await w.call('POST', `/api/multi/${p}/use`, { slot: 'A' })).code, 400);
  await w.call('POST', '/api/hold/discarded', { id: a });
  assert.equal(multi.onHeartbeat!(w.ctx, 'mac', {}), undefined);
  await w.upd(b, { status: 'deployed', result: 'merged into main as abc1234 and deployed (ok)', url: 'abc1234' });
  // The parent ends as its winner did, with the judge's reasons in plain words and the winner's diff.
  const end = w.get(p);
  assert.equal(end.status, 'deployed');
  assert.equal(end.url, 'abc1234');
  assert.equal(end.vendor, 'codex');
  assert.match(end.result!, /Codex's attempt was merged and deployed\. It won because the judge \(Antigravity\) picked it\./);
  assert.match(end.result!, /Why: B keeps your choice after a restart\./);
  assert.match(end.result!, /Worth knowing: It changes how settings are saved\./);
  assert.deepEqual(end.diffStat, w.get(b).diffStat);
  assert.equal(view(w.ctx, p).phase, 'done');
  assert.equal(holdState(w.ctx, b), null);
  w.done();
});

test('multi race: the judge says neither, nothing merges, and the user can still pick one', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w);
  await w.take(judge(), 'agy');
  await w.upd(judge(), { status: 'answered', result: verdict('neither', { why: 'Both attempts remove the old settings.', risk: 'You would lose saved settings.' }) });
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /neither attempt good enough, so nothing was merged/);
  assert.match(w.get(p).result!, /Both attempts remove the old settings/);
  assert.equal(w.get(a).status, 'done_local');
  assert.equal(w.get(b).status, 'done_local');
  const v = view(w.ctx, p);
  assert.equal(v.phase, 'held');
  assert.equal(v.verdict.winner, 'neither');
  assert.deepEqual(v.contenders.map((c: any) => c.canUse), [true, true]);
  // "Use this one" overrides the judge.
  const r = await w.call('POST', `/api/multi/${p}/use`, { slot: 'a' });
  assert.equal(r.code, 200);
  assert.equal(r.body.phase, 'finishing');
  assert.equal(r.body.by, 'you');
  assert.equal(w.get(p).status, 'running');
  await w.take(a);
  await w.upd(a, { status: 'merging' });
  await w.upd(a, { status: 'merged', result: 'merged into main as def5678; no deploy step', url: 'def5678' });
  assert.equal(w.get(p).status, 'merged');
  assert.match(w.get(p).result!, /It won because you chose it/);
  assert.equal(w.get(b).status, 'cancelled');
  w.done();
});

test('multi race: both attempts fail their tests, so nothing merges and no judge is asked', async () => {
  const w = world();
  const { p, judge } = await raced(w, { a: 'failed', b: 'failed' });
  assert.equal(judge(), undefined);
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /Both attempts failed the project's tests, so nothing was merged/);
  assert.deepEqual(view(w.ctx, p).contenders.map((c: any) => c.tests), ['failed', 'failed']);
  w.done();
});

test('multi race: one usable attempt wins by default; a failed one is explained', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w, { a: 'failed' });
  assert.equal(judge(), undefined);
  assert.equal(view(w.ctx, p).chosen, 'B');
  assert.equal(view(w.ctx, p).by, 'default');
  assert.match(view(w.ctx, p).note, /Codex's attempt is the only one that can be used: claude's attempt failed the project's tests/);
  assert.equal(w.get(b).status, 'queued');
  assert.equal(w.get(a).status, 'done_local'); // kept until B starts merging
  w.done();

  const w2 = world();
  const p2 = await w2.submit({ race: true });
  const [a2, b2] = w2.kids(p2.id, 'contender').map((c) => c.task as number);
  await w2.take(a2); await w2.take(b2);
  await w2.upd(a2, { status: 'failed', result: 'the agent crashed' });
  assert.equal(w2.get(p2.id).status, 'running'); // B is still working
  await w2.upd(b2, { status: 'no_changes', result: 'nothing to change' });
  assert.equal(w2.get(p2.id).status, 'held');
  assert.match(w2.get(p2.id).result!, /Claude's attempt did not finish: it failed \(the agent crashed\)\. Codex changed nothing\./);
  w2.done();
});

test('multi race: "use the other one" works until the merge starts', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w);
  await w.take(judge(), 'agy');
  await w.upd(judge(), { status: 'answered', result: verdict('A') });
  await w.take(a);
  await w.upd(a, { status: 'reviewing' });
  // During the review the choice can still change: A is stopped, B goes on instead.
  const r = await w.call('POST', `/api/multi/${p}/use`, { slot: 'B' });
  assert.equal(r.code, 200);
  assert.equal(w.get(a).status, 'cancelled');
  assert.equal(holdState(w.ctx, a), 'hold');
  assert.equal(w.get(b).status, 'queued');
  assert.equal(view(w.ctx, p).chosen, 'B');
  assert.equal(view(w.ctx, p).by, 'you');
  // The worker's late word about A is ignored (it was cancelled); A can be picked again once it has stopped.
  await w.upd(a, { status: 'merging' });
  assert.equal(w.get(a).status, 'cancelled');
  assert.equal(view(w.ctx, p).contenders[0].canUse, false); // still stopping
  w.tick(30);
  assert.equal(view(w.ctx, p).contenders[0].canUse, true);
  await w.take(b);
  await w.upd(b, { status: 'merging' });
  // Now it is too late, and the card says so.
  const late = await w.call('POST', `/api/multi/${p}/use`, { slot: 'A' });
  assert.equal(late.code, 400);
  assert.match(late.body.error, /Too late to switch|can't be used/);
  assert.equal(view(w.ctx, p).windowNote, 'The merge has started, so the choice is final.');
  assert.equal((await w.call('POST', `/api/multi/${p}/discard`)).code, 400);
  w.done();
});

test('multi race: the user can pick before the judge answers', async () => {
  const w = world();
  const p = await w.submit({ race: true });
  const [a, b] = w.kids(p.id, 'contender').map((c) => c.task as number);
  await w.take(a); await w.take(b);
  assert.equal((await w.call('POST', `/api/multi/${p.id}/use`, { slot: 'A' })).code, 400); // not finished yet
  await w.ready(a);
  // A is in, B still writing: picking A stops B.
  assert.equal((await w.call('POST', `/api/multi/${p.id}/use`, { slot: 'A' })).code, 200);
  assert.equal(w.get(b).status, 'cancelled');
  assert.equal(w.get(a).status, 'queued');
  assert.equal(w.kids(p.id, 'judge').length, 0);
  // While the judge is at work: the judge is stopped.
  const w2 = world();
  const r = await raced(w2);
  await w2.take(r.judge(), 'agy');
  assert.equal((await w2.call('POST', `/api/multi/${r.p}/use`, { slot: 'B' })).code, 200);
  assert.equal(w2.get(r.judge()).status, 'cancelled');
  assert.equal(w2.get(r.b).status, 'queued');
  assert.equal(view(w2.ctx, r.p).verdict, null);
  w.done(); w2.done();
});

test('multi race: with "ask me first" the verdict waits for the go-ahead', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w, { race: { confirm: true } });
  await w.take(judge(), 'agy');
  await w.upd(judge(), { status: 'answered', result: verdict('B') });
  assert.equal(view(w.ctx, p).phase, 'verdict');
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /Nothing is merged until you say so/);
  assert.equal(w.get(b).status, 'done_local');
  assert.equal((await w.call('POST', `/api/multi/${p}/go`)).code, 200);
  assert.equal(w.get(b).status, 'queued');
  assert.equal(w.get(a).status, 'done_local');
  assert.equal(view(w.ctx, p).phase, 'finishing');
  w.done();
});

test('multi race: a judge whose answer cannot be read is asked once more, then the choice is left to the user', async () => {
  const w = world();
  const { p, judge } = await raced(w);
  const j1 = judge();
  await w.take(j1, 'agy');
  await w.upd(j1, { status: 'answered', result: 'They both look fine to me!' });
  const j2 = judge();
  assert.notEqual(j2, j1);
  assert.equal(w.get(p).status, 'running');
  await w.take(j2, 'agy');
  await w.upd(j2, { status: 'failed', result: 'rate limited' });
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /The judge could not decide: it failed \(rate limited\)\. Both attempts are kept: pick one yourself\./);
  assert.equal(w.kids(p, 'judge').length, 2);
  // Retry on the parent judges again (both attempts are still there).
  w.tasks.update(p, { status: 'queued', result: null }, 2000);
  multi.onStatus!(w.ctx, w.get(p), 'held');
  await settled();
  assert.notEqual(w.get(p).status, 'queued'); // the parent itself never goes to a worker
  assert.equal(w.kids(p, 'judge').length, 3);
  assert.equal(view(w.ctx, p).phase, 'judging');
  w.done();
});

test('multi race: the verdict is read from the judge\'s messages when the result was cut', async () => {
  const w = world();
  const { p, b, judge } = await raced(w);
  await w.take(judge(), 'agy');
  w.tasks.addEvent(judge(), 'text', verdict('B'), 1);
  await w.upd(judge(), { status: 'answered', result: 'Here is what I found. {"winner": "B", "attempt_a": "A adds the sw' });
  assert.equal(view(w.ctx, p).chosen, 'B');
  assert.equal(w.get(b).status, 'queued');
  w.done();
});

test('multi race: vendors can be named, the same one twice, and the judge then avoids the model that wrote the winner', async () => {
  const w = world({ vendors: ['codex'] });
  const p = await w.submit({ race: { vendors: ['codex', 'codex'], judge: 'codex' } });
  const [a, b] = w.kids(p.id, 'contender').map((c) => c.task as number);
  assert.deepEqual([w.get(a).vendorPin, w.get(b).vendorPin], ['codex', 'codex']);
  await w.take(a, 'codex', cfg.models.codex.deep); await w.take(b, 'codex', cfg.models.codex.deep);
  await w.ready(a); await w.ready(b);
  const j = w.kids(p.id, 'judge').at(-1)!.task;
  await w.take(j, 'codex', cfg.models.codex.fast);
  assert.notEqual(w.get(j).model, cfg.models.codex.deep);
  await w.upd(j, { status: 'answered', result: verdict('A') });
  assert.equal(view(w.ctx, p.id).verdict.same, false);
  w.done();
  // Only one model to go round: the verdict says the judge was not independent.
  const w2 = world({ vendors: ['codex'] });
  const p2 = await w2.submit({ race: { vendors: ['codex', 'codex'], judge: 'codex.fast' } });
  const [a2, b2] = w2.kids(p2.id, 'contender').map((c) => c.task as number);
  await w2.take(a2, 'codex', cfg.models.codex.fast); await w2.take(b2, 'codex', cfg.models.codex.fast);
  await w2.ready(a2); await w2.ready(b2);
  const j2 = w2.kids(p2.id, 'judge').at(-1)!.task;
  await w2.take(j2, 'codex', 'x');
  await w2.upd(j2, { status: 'answered', result: verdict('A') });
  assert.equal(view(w2.ctx, p2.id).verdict.same, true);
  assert.match(view(w2.ctx, p2.id).verdict.risk, /same model that wrote the winning attempt/);
  w2.done();
});

test('multi race: without two vendors, or without a repo, the task runs as a normal one', async () => {
  const w = world({ vendors: ['codex'] });
  const p = await w.submit({ race: true });
  assert.equal(p.status, 'queued');
  assert.equal(p.group, null); // the list shows it as an ordinary task
  assert.equal(view(w.ctx, p.id).phase, 'single');
  assert.match(view(w.ctx, p.id).why, /fewer than two agents have quota/);
  assert.equal(w.kids(p.id).length, 0);
  assert.deepEqual(await w.take(p.id), {}); // no hold: it merges like any task
  const q = await w.submit({ race: true, repo: 'none', prompt: 'what is 2+2' });
  assert.equal(q.status, 'queued');
  assert.match(view(w.ctx, q.id).why, /no repo/);
  w.done();
});

test('multi race: stopping the parent stops the attempts and discards their work; deleting it removes them', async () => {
  const w = world();
  const p = await w.submit({ race: true });
  const [a, b] = w.kids(p.id, 'contender').map((c) => c.task as number);
  await w.take(a); await w.take(b);
  await w.ready(a);
  // Cancel, as POST /api/tasks/:id/cancel does.
  w.tasks.update(p.id, { status: 'cancelled' }, 1500);
  multi.onStatus!(w.ctx, w.get(p.id), 'running');
  await settled();
  assert.equal(w.get(a).status, 'cancelled');
  assert.equal(w.get(b).status, 'cancelled');
  assert.equal(w.get(p.id).status, 'cancelled');
  assert.match(w.get(p.id).result!, /Stopped by you/);
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard.map((d: any) => d.id), [a, b]);
  // Delete: the children go with the parent, and the feature's rows on the next tick.
  w.tasks.remove(p.id);
  assert.equal(w.tasks.get(a), null);
  multi.tick!(w.ctx);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM multi_groups').get()!.n, 0);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM multi_children').get()!.n, 0);
  w.done();
});

test('multi race: deleting a held race still cleans up the attempts\' branches', async () => {
  const w = world();
  const { p, a, b } = await raced(w, { a: 'failed', b: 'failed' });
  assert.equal(w.get(p).status, 'held');
  w.tasks.remove(p);
  multi.tick!(w.ctx);
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard.map((d: any) => [d.id, d.branch]), [[a, `sb/task-${a}`], [b, `sb/task-${b}`]]);
  w.done();
});

test('multi race: a message to the parent goes to the chosen attempt; "run again" starts a new race', async () => {
  const w = world();
  const { p, b, judge } = await raced(w);
  await w.take(judge(), 'agy');
  await w.upd(judge(), { status: 'answered', result: verdict('B') });
  await w.take(b);
  await w.upd(b, { status: 'merging' });
  await w.upd(b, { status: 'merged', result: 'merged into main as abc', url: 'abc' });
  assert.equal(w.get(p).status, 'merged');
  // A follow-up after it finished, as POST /api/tasks/:id/message does.
  w.tasks.addMessage(p, 'queue', 'also make the switch bigger', 3000);
  w.tasks.update(p, { status: 'queued', result: null }, 3000);
  multi.onStatus!(w.ctx, w.get(p), 'merged');
  await settled();
  assert.equal(w.tasks.waiting(p), 0);
  assert.equal(w.tasks.waiting(b), 1);
  assert.equal(w.get(b).status, 'queued');
  assert.equal(w.get(p).status, 'running');
  assert.deepEqual(await w.take(b), {}); // an ordinary run now: no hold, no finish
  await w.upd(b, { status: 'merged', result: 'merged into main as def', url: 'def' });
  assert.equal(w.get(p).status, 'merged');
  assert.equal(w.get(p).url, 'def');
  // Run again (fork): the copy is a race too.
  const copy = w.tasks.create({ repo: REPO, prompt: w.get(p).prompt, taskClass: 'feature' }, 4000);
  multi.onSubmit!(w.ctx, copy, { fork: p });
  await settled();
  assert.equal(w.get(copy.id).group, 'race');
  assert.equal(w.kids(copy.id, 'contender').length, 2);
  w.done();
});

test('multi: what the children use is added to the parent', async () => {
  const w = world();
  const p = await w.submit({ race: true });
  const [a, b] = w.kids(p.id, 'contender').map((c) => c.task as number);
  w.tasks.addUsage(a, { secs: 10, tokensIn: 100, tokensOut: 20, usd: 0.5 });
  w.tasks.addUsage(b, { secs: 5, tokensIn: 50, tokensOut: 10, usd: 0 });
  assert.deepEqual(w.get(p.id).usage, { secs: 15, tokensIn: 150, tokensOut: 30, usd: 0.5 });
  assert.deepEqual(w.get(a).usage, { secs: 10, tokensIn: 100, tokensOut: 20, usd: 0.5 });
  w.done();
});

// ---------------------------------------------------------------------------
// The hold mechanism on its own.
// ---------------------------------------------------------------------------
test('multi hold: a task can stop before merging, then be finished or discarded', async () => {
  const w = world();
  const t = await w.submit({ hold: true });
  assert.equal(t.group, null);
  assert.deepEqual(await w.take(t.id), { hold: true });
  assert.equal((await w.call('POST', `/api/hold/${t.id}/finish`)).code, 400); // nothing waiting yet
  await w.ready(t.id);
  const r = await w.call('POST', `/api/hold/${t.id}/finish`);
  assert.equal(r.code, 200);
  assert.equal(r.body.status, 'queued');
  assert.deepEqual(await w.take(t.id), { finish: true });
  await w.upd(t.id, { status: 'merged', result: 'merged' });
  assert.equal(holdState(w.ctx, t.id), null);
  // Discard: the task is marked, and its Mac is told to remove the branch and worktree.
  const u = await w.submit({ hold: true });
  await w.take(u.id); await w.ready(u.id);
  const d = await w.call('POST', `/api/hold/${u.id}/discard`);
  assert.equal(d.body.status, 'cancelled');
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard, [{ id: u.id, repo: REPO, branch: `sb/task-${u.id}` }]);
  // A plain task has nothing to finish.
  const n = await w.submit({});
  assert.equal((await w.call('POST', `/api/hold/${n.id}/finish`)).code, 400);
  assert.deepEqual(await w.take(n.id), {});
  w.done();
});

// ---------------------------------------------------------------------------
// The split.
// ---------------------------------------------------------------------------
const PLAN = { split: true, reason: 'the three areas share no files', parts: [
  { title: 'Endpoint', prompt: 'Build the settings endpoint', owns: ['src/api/'] },
  { title: 'Page', prompt: 'Build the settings page', owns: ['web/settings.js'] },
  { title: 'Help', prompt: 'Write the help page', owns: ['docs/'] },
], integration: 'Point the page at the endpoint.' };

async function planned(w: ReturnType<typeof world>, plan: any = PLAN) {
  const p = await w.submit({ split: true });
  const pl = w.kids(p.id, 'planner')[0].task as number;
  assert.equal(w.get(pl).mode, 'plan'); // read-only on the repo
  assert.equal(w.get(pl).repo, REPO);
  await w.take(pl);
  await w.upd(pl, { status: 'answered', result: typeof plan === 'string' ? plan : `The plan:\n${JSON.stringify(plan)}` });
  return { p: p.id, pl, parts: () => w.kids(p.id, 'part').map((c) => c.task as number), integ: () => w.kids(p.id, 'integrate').at(-1)?.task as number };
}

test('multi split: plan, parts side by side, then one integration that finishes as one change', async () => {
  const w = world({ maxRunning: 2 });
  const { p, parts, integ } = await planned(w);
  assert.equal(w.get(p).group, 'split');
  assert.equal(w.get(p).status, 'running');
  // Three parts, but the Macs have two free slots: two start now.
  assert.equal(parts().length, 2);
  let v = view(w.ctx, p);
  assert.equal(v.phase, 'parts');
  assert.deepEqual(v.parts.map((x: any) => [x.n, x.title, x.state]), [[1, 'Endpoint', 'working'], [2, 'Page', 'working'], [3, 'Help', 'waiting']]);
  const [p1, p2] = parts();
  assert.match(w.get(p1).title!, /^Part 1 of 3: Endpoint/);
  assert.match(w.get(p1).prompt, /You own: src\/api\//);
  assert.match(w.get(p1).prompt, /Part 2: Page \(owns web\/settings\.js\)/);
  assert.match(w.get(p1).prompt, /Add a dark mode to the settings page/);
  assert.deepEqual(await w.take(p1), { hold: true });
  await w.take(p2);
  // One finishes: the third starts.
  await w.ready(p1, 'failed'); // a part's own tests may fail until the others are in: that does not stop it
  assert.equal(parts().length, 3);
  const p3 = parts()[2];
  await w.take(p3);
  assert.match(w.get(p).result!, /1 of 3 parts done/);
  await w.ready(p2);
  assert.equal(integ(), undefined);
  await w.ready(p3, 'passed', 'Wrote docs/help.md.');
  // All in: the integration task merges the part branches in the planner's order, then finishes like any task.
  const it = integ();
  assert.equal(view(w.ctx, p).phase, 'integrating');
  assert.match(w.get(it).prompt, /3\. Help: Wrote docs\/help\.md\./);
  assert.match(w.get(it).prompt, /Point the page at the endpoint/);
  const plan = await w.take(it);
  assert.deepEqual(plan, { merge: [{ branch: `sb/task-${p1}`, title: 'Endpoint' }, { branch: `sb/task-${p2}`, title: 'Page' }, { branch: `sb/task-${p3}`, title: 'Help' }] });
  await w.upd(it, { status: 'testing' });
  assert.equal(w.get(p).status, 'testing');
  await w.upd(it, { status: 'reviewing' });
  await w.upd(it, { status: 'merging' });
  w.tasks.setDiff(it, 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,3 @@\n a\n+b\n+c\n', 1);
  await w.upd(it, { status: 'deployed', result: 'merged into main as 123abc and deployed (ok)', url: '123abc' });
  const end = w.get(p);
  assert.equal(end.status, 'deployed');
  assert.equal(end.url, '123abc');
  assert.match(end.result!, /Built in 3 parts, put together and checked as one change, which was merged and deployed\./);
  assert.deepEqual(end.diffStat, { files: 1, adds: 2, dels: 0 });
  // The parts' own branches are cleaned up; the parts still read as done, not as stopped.
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard.map((d: any) => d.id), [p1, p2, p3]);
  v = view(w.ctx, p);
  assert.equal(v.phase, 'done');
  assert.deepEqual(v.parts.map((x: any) => x.state), ['done', 'done', 'done']);
  assert.equal(v.integration.status, 'deployed');
  assert.deepEqual(w.tasks.search({}).tasks.map((t) => t.id), [p]);
  w.done();
});

test('multi split: a request that does not split cleanly runs as one normal task', async () => {
  for (const [answer, why] of [
    ['{"split": false, "reason": "every piece touches the same file"}', /every piece touches the same file/],
    [{ split: true, parts: [{ title: 'a', prompt: 'x', owns: ['src/'] }, { title: 'b', prompt: 'y', owns: ['src/x.ts'] }] }, /two parts would both change src\/x\.ts/],
    ['I am not sure how to split this.', /could not be read/],
  ] as const) {
    const w = world();
    const { p, parts } = await planned(w, answer);
    assert.equal(parts().length, 0);
    assert.equal(w.get(p).status, 'queued'); // back on the queue as itself
    assert.equal(w.get(p).group, null);
    assert.equal(view(w.ctx, p).phase, 'single');
    assert.match(view(w.ctx, p).why, why);
    assert.deepEqual(await w.take(p), {}); // and it merges like any task
    await w.upd(p, { status: 'merged', result: 'merged' });
    assert.equal(w.get(p).status, 'merged');
    w.done();
  }
  // The planner itself failing is not the end of the task either.
  const w = world();
  const p = await w.submit({ split: true });
  const pl = w.kids(p.id, 'planner')[0].task;
  await w.take(pl);
  await w.upd(pl, { status: 'failed', result: 'no quota' });
  assert.equal(w.get(p.id).status, 'queued');
  assert.match(view(w.ctx, p.id).why, /planning step did not finish/);
  w.done();
});

test('multi split: a failed part holds the integration and can be retried alone', async () => {
  const w = world();
  const { p, parts, integ } = await planned(w);
  const [p1, p2, p3] = parts();
  for (const x of [p1, p2, p3]) await w.take(x);
  await w.ready(p1);
  await w.upd(p2, { status: 'failed', result: 'the agent ran out of time' });
  assert.equal(w.get(p).status, 'running'); // part 3 is still working
  await w.ready(p3);
  assert.equal(integ(), undefined);
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /Part 2 \(Page\) could not be completed: it failed \(the agent ran out of time\)\..*nothing is merged until every part is in/);
  assert.equal(w.get(p1).status, 'done_local'); // finished parts are kept
  // Retrying a part that is fine is refused; retrying the failed one puts just that one back.
  assert.equal((await w.call('POST', `/api/multi/${p}/retry`, { part: 1 })).code, 400);
  const r = await w.call('POST', `/api/multi/${p}/retry`, { part: 2 });
  assert.equal(r.code, 200);
  assert.equal(w.get(p2).status, 'queued');
  assert.equal(w.get(p1).status, 'done_local');
  assert.equal(w.get(p).status, 'running');
  assert.deepEqual(await w.take(p2), { hold: true });
  await w.ready(p2);
  assert.equal(view(w.ctx, p).phase, 'integrating');
  assert.ok(integ());
  w.done();
});

test('multi split: Retry on the parent reruns the parts that failed, and a failed integration', async () => {
  const w = world();
  const { p, parts, integ } = await planned(w);
  const [p1, p2, p3] = parts();
  for (const x of [p1, p2, p3]) await w.take(x);
  await w.ready(p1); await w.ready(p3);
  await w.upd(p2, { status: 'held', result: 'worker stopped responding; press Retry to run it again' });
  assert.equal(w.get(p).status, 'held');
  const retry = async () => { const from = w.get(p).status; w.tasks.update(p, { status: 'queued', result: null, url: null }, 5000); multi.onStatus!(w.ctx, w.get(p), from); await settled(); };
  await retry();
  assert.equal(w.get(p).status, 'running');
  assert.equal(w.get(p2).status, 'queued');
  assert.equal(w.get(p1).status, 'done_local');
  await w.take(p2); await w.ready(p2);
  const it = integ();
  await w.take(it);
  // The integration cannot resolve a conflict: held, with the reason; the parts are kept.
  await w.upd(it, { status: 'held', result: 'could not resolve the conflicts between part "Page" and the parts before it' });
  assert.equal(w.get(p).status, 'held');
  assert.match(w.get(p).result!, /Putting the parts together did not finish: it could not carry on \(could not resolve the conflicts/);
  assert.equal(w.get(p1).status, 'done_local');
  assert.equal(multi.onHeartbeat!(w.ctx, 'mac', {}), undefined);
  await retry();
  assert.equal(w.get(it).status, 'queued');
  assert.equal(integ(), it); // the same integration task again, not a new one
  assert.equal(w.get(p).status, 'running');
  await w.take(it);
  await w.upd(it, { status: 'pr_open', result: 'PR opened: https://example.test/pr/1', url: 'https://example.test/pr/1' });
  assert.equal(w.get(p).status, 'pr_open');
  assert.match(w.get(p).result!, /waits as a pull request/);
  w.done();
});

test('multi split: stopping the parent stops the parts; parts that changed nothing are left out of the merge', async () => {
  const w = world();
  const { p, parts, integ } = await planned(w);
  const [p1, p2, p3] = parts();
  for (const x of [p1, p2, p3]) await w.take(x);
  await w.ready(p1);
  await w.upd(p2, { status: 'no_changes', result: 'nothing to change' });
  await w.ready(p3);
  assert.deepEqual((await w.take(integ())).merge.map((m: any) => m.title), ['Endpoint', 'Help']);
  w.tasks.update(p, { status: 'cancelled' }, 6000);
  multi.onStatus!(w.ctx, w.get(p), 'running');
  await settled();
  assert.equal(w.get(integ()).status, 'cancelled');
  assert.equal(w.get(p).status, 'cancelled');
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard.map((d: any) => d.id).sort(), [p1, p2, p3].sort());
  w.done();
});

test('multi: the routes answer for parents, children and strangers', async () => {
  const w = world();
  const p = await w.submit({ race: true });
  const [a] = w.kids(p.id, 'contender').map((c) => c.task as number);
  assert.equal((await w.call('GET', `/api/multi/${p.id}`)).body.kind, 'race');
  assert.deepEqual((await w.call('GET', `/api/multi/${a}`)).body.child, { parent: p.id, role: 'contender', slot: 'A', kind: 'race', title: 'Add a dark mode to the settings page' });
  const plain = await w.submit({});
  assert.equal((await w.call('GET', `/api/multi/${plain.id}`)).code, 404);
  assert.equal((await w.call('POST', `/api/multi/${plain.id}/use`, { slot: 'A' })).code, 404);
  assert.equal((await w.call('POST', `/api/hold/${a}/finish`)).code, 400); // a step of a race is decided on its parent
  assert.equal((await w.call('GET', '/api/multi/suggest?task=fix+a+typo')).body.split, false);
  assert.equal((await w.call('GET', '/api/other')).code, 404);
  w.done();
});

test('multi: Retry on a finished race runs the merged change again, not the race', async () => {
  const w = world();
  const { p, a, b, judge } = await raced(w);
  await w.take(judge(), 'agy');
  await w.upd(judge(), { status: 'answered', result: verdict('B') });
  // The user overrules the judge: its reasons are then reported as being for the other attempt.
  await w.call('POST', `/api/multi/${p}/use`, { slot: 'A' });
  await w.take(a);
  await w.upd(a, { status: 'merging' });
  await w.upd(a, { status: 'merged', result: 'merged into main as abc', url: 'abc' });
  assert.match(w.get(p).result!, /It won because you chose it\.\n\nThe judge preferred the other attempt: B keeps your choice/);
  w.tasks.update(p, { status: 'queued', result: null, url: null }, 9000);
  multi.onStatus!(w.ctx, w.get(p), 'merged');
  await settled();
  assert.equal(view(w.ctx, p).phase, 'done');
  assert.equal(w.get(a).status, 'queued');
  assert.equal(w.get(b).status, 'cancelled'); // the discarded attempt stays discarded
  assert.equal(w.kids(p, 'judge').length, 1);
  assert.equal(w.get(p).status, 'running');
  assert.deepEqual(await w.take(a), {});
  w.done();
});

test('multi: a new task that gets a deleted task\'s number inherits nothing from it', async () => {
  const w = world();
  const { p, a, b } = await raced(w, { a: 'failed', b: 'failed' }); // held, both attempts kept on their Mac
  w.tasks.remove(p);
  // SQLite hands the same numbers out again.
  const n = await w.submit({});
  assert.equal(n.id, p);
  assert.equal(n.group, null);
  assert.equal(view(w.ctx, n.id), null);
  const s = await w.submit({ split: true });
  assert.equal(s.id, a);
  assert.equal(view(w.ctx, s.id).kind, 'split');
  const pl = w.kids(s.id, 'planner')[0].task;
  assert.equal(pl, b);
  assert.equal(holdState(w.ctx, pl), null); // the old attempt's hold does not pass to the planner
  // The old attempts' branches are still cleaned up, before the new tasks with those numbers start.
  const hb = multi.onHeartbeat!(w.ctx, 'mac', {}) as any;
  assert.deepEqual(hb.discard.map((d: any) => d.id).sort(), [a, b].sort());
  assert.deepEqual(await w.take(pl), {});
  assert.deepEqual((multi.onHeartbeat!(w.ctx, 'mac', {}) as any).discard.map((d: any) => d.id), [a]); // not sent again once it runs
  w.done();
});

// ---------------------------------------------------------------------------
// The worker's side, on a real (throwaway) git repo, with no agent.
// ---------------------------------------------------------------------------
function tinyRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'sb-multi-git-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const repo = join(dir, 'repo');
  git(dir, 'init', '-q', '-b', 'main', 'repo');
  for (const [k, v] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false']]) git(repo, 'config', k, v);
  writeFileSync(join(repo, 'shared.txt'), 'one\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start');
  /** A branch off main with these files, as a part would leave it. */
  const branch = (name: string, files: Record<string, string>) => {
    git(repo, 'checkout', '-q', '-b', name, 'main');
    for (const [f, text] of Object.entries(files)) writeFileSync(join(repo, f), text);
    git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', name); git(repo, 'checkout', '-q', 'main');
  };
  return { dir, repo, git, branch, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const fakeRun = () => { const log: string[] = []; return { log, r: { ev: (_k: string, x: string) => { log.push(x); } } as any }; };
const PLAN_ = { vendor: 'codex', model: 'm', billing: 'subscription', budgetUsd: 0 } as any;

test('multi worker: the integration merges the part branches in order, and says why when it cannot', async () => {
  const t = tinyRepo();
  t.branch('sb/task-11', { 'api.txt': 'endpoint\n' });
  t.branch('sb/task-12', { 'page.txt': 'page\n' });
  const wt = join(t.dir, 'wt');
  t.git(t.repo, 'worktree', 'add', '-q', '-b', 'sb/task-20', wt, 'main');
  const { r, log } = fakeRun();
  const parts = [{ branch: 'sb/task-11', title: 'Endpoint' }, { branch: 'sb/task-12', title: 'Page' }];
  assert.equal(await mergeParts(r, wt, parts, false, PLAN_, 1000), '');
  assert.ok(existsSync(join(wt, 'api.txt')) && existsSync(join(wt, 'page.txt')));
  assert.deepEqual(log, ['merged part: Endpoint', 'merged part: Page']);
  assert.equal(t.git(wt, 'status', '--porcelain').trim(), '');
  assert.equal(t.git(wt, 'rev-list', '--count', 'main..HEAD').trim(), '3'); // two parts and one merge commit
  // Again (a retry of the integration): nothing left to merge, no error.
  assert.equal(await mergeParts(r, wt, parts, false, PLAN_, 1000), '');
  // A part whose branch is nowhere to be found holds the integration, with the reason in words.
  assert.match(await mergeParts(r, wt, [{ branch: 'sb/task-99', title: 'Help' }], false, PLAN_, 1000), /the work of part "Help" \(sb\/task-99\) is not on .* no remote to fetch it from/);
  assert.match(await mergeParts(r, wt, [{ branch: 'x; rm -rf', title: 'Bad' }], false, PLAN_, 1000), /bad branch name/);
  t.done();
});

test('multi worker: parts that collide go to the agent once; unresolved, the merge is undone', async () => {
  const t = tinyRepo();
  t.branch('sb/task-11', { 'shared.txt': 'one\nfrom part one\n' });
  t.branch('sb/task-12', { 'shared.txt': 'one\nfrom part two\n' });
  const wt = join(t.dir, 'wt');
  t.git(t.repo, 'worktree', 'add', '-q', '-b', 'sb/task-20', wt, 'main');
  const parts = [{ branch: 'sb/task-11', title: 'One' }, { branch: 'sb/task-12', title: 'Two' }];
  // The agent leaves the markers in: the merge is aborted and the worktree is clean again, with part one kept.
  const bad = fakeRun();
  const why = await mergeParts(bad.r, wt, parts, false, PLAN_, 1000, async () => true);
  assert.match(why, /could not resolve the conflicts between part "Two" and the parts before it \(markers left in shared\.txt\)/);
  assert.equal(t.git(wt, 'status', '--porcelain').trim(), '');
  assert.equal(readFileSync(join(wt, 'shared.txt'), 'utf8'), 'one\nfrom part one\n');
  assert.match(bad.log.join('\n'), /part "Two" conflicts with the parts before it in:\nshared\.txt/);
  // The agent resolves it: committed as a merge, both sides kept.
  const good = fakeRun();
  let asked = '';
  const ok = await mergeParts(good.r, wt, parts, false, PLAN_, 1000, async (files) => { asked = files; writeFileSync(join(wt, 'shared.txt'), 'one\nfrom part one\nfrom part two\n'); return true; });
  assert.equal(ok, '');
  assert.equal(asked, 'shared.txt');
  assert.equal(t.git(wt, 'status', '--porcelain').trim(), '');
  assert.equal(t.git(wt, 'show', 'HEAD:shared.txt'), 'one\nfrom part one\nfrom part two\n');
  assert.equal(good.log.at(-1), 'merged part: Two (conflicts resolved)');
  t.done();
});

test('multi worker: work that stopped before merging on one Mac can be finished on the other', async () => {
  const t = tinyRepo();
  const origin = join(t.dir, 'origin.git');
  t.git(t.dir, 'clone', '-q', '--bare', t.repo, origin);
  t.git(t.repo, 'remote', 'add', 'origin', origin);
  // Mac one: the held task's branch, pushed as the worker does when it stops before merging.
  t.branch('sb/task-7', { 'feature.txt': 'held work\n' });
  t.git(t.repo, 'push', '-q', 'origin', 'sb/task-7:refs/heads/sb/task-7', '--force');
  // Mac two: its own clone, which has never seen the branch. The steps runTask takes for a "finish" plan.
  const other = join(t.dir, 'other');
  t.git(t.dir, 'clone', '-q', origin, other);
  const wt = join(t.dir, 'wt-other');
  await G.git(other, 'fetch', '-q', 'origin', 'sb/task-7:sb/task-7');
  await G.makeWorktree(other, wt, 'sb/task-7', 'main', true);
  assert.equal(readFileSync(join(wt, 'feature.txt'), 'utf8'), 'held work\n');
  assert.equal(t.git(wt, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'sb/task-7');
  assert.equal(t.git(wt, 'rev-list', '--count', 'origin/main..HEAD').trim(), '1');
  t.done();
});

test('worker: a deploy script\'s bare git push works in a task worktree', async () => {
  const t = tinyRepo();
  const origin = join(t.dir, 'origin.git');
  t.git(t.dir, 'clone', '-q', '--bare', t.repo, origin);
  t.git(t.repo, 'remote', 'add', 'origin', origin);
  t.git(t.repo, 'fetch', '-q', 'origin');
  const wt = join(t.dir, 'wt-deploy');
  await G.makeWorktree(t.repo, wt, 'sb/task-9', 'main', true);
  // The merge has pushed the task's work to main; the deploy script then runs `git push` itself.
  t.git(wt, 'push', '-q', 'origin', 'HEAD:main');
  const simple = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'push.default', GIT_CONFIG_VALUE_0: 'simple' };
  assert.notEqual((await G.shell('git push -q', wt, 20000, simple)).code, 0); // git's default refuses: the names differ
  const s = await G.shell('git push -q', wt, 20000, G.DEPLOY_GIT_ENV);
  assert.equal(s.code, 0, s.out);
  t.done();
});

test("worker: a task's commit is named by the agent's Commit line, not the cut-off request", () => {
  assert.equal(G.commitSubject('Updated scripts/deploy.sh.\n\nCommit: Deploy: fetch only preflop/ through a sparse, blobless clone'),
    'Deploy: fetch only preflop/ through a sparse, blobless clone');
  assert.equal(G.commitSubject('Done.\n**Commit:** `Add strategy tests to npm test`.'), 'Add strategy tests to npm test');
  assert.equal(G.commitSubject('commit message: "Fix the reshuffle point"'), 'Fix the reshuffle point');
  assert.equal(G.commitSubject('Commit: first try\nmore work\nCommit: Second, final subject for this change'), 'Second, final subject for this change');
  assert.equal(G.commitSubject('I did not commit anything; switchboard commits.'), null);
  assert.equal(G.commitSubject('Commit: wip'), null);
  assert.equal(G.commitSubject(''), null);
  const long = G.commitSubject(`Commit: ${'word '.repeat(30)}end`)!;
  assert.ok(long.length <= 72 && long.endsWith('…'), long);
});

test('worker: a task worktree gets the checkout\'s gitignored env files, as copies', async () => {
  const t = tinyRepo();
  writeFileSync(join(t.repo, '.gitignore'), '.env*.local\n.env\nnode_modules/\n');
  execFileSync('mkdir', ['-p', join(t.repo, 'web'), join(t.repo, 'node_modules/pkg')]);
  writeFileSync(join(t.repo, 'web/keep.txt'), 'x');
  t.git(t.repo, 'add', '-A'); t.git(t.repo, 'commit', '-q', '-m', 'ignore env');
  writeFileSync(join(t.repo, '.env.production.local'), 'VITE_SUPABASE_URL=https://x\n', { mode: 0o600 });
  writeFileSync(join(t.repo, 'web/.env'), 'A=1\n');
  writeFileSync(join(t.repo, 'node_modules/pkg/.env'), 'NO=1\n');
  writeFileSync(join(t.repo, '.env.example'), 'untracked and not ignored\n');
  const wt = join(t.dir, 'wt-env');
  await G.makeWorktree(t.repo, wt, 'sb/task-8', 'main', false);
  assert.equal(readFileSync(join(wt, '.env.production.local'), 'utf8'), 'VITE_SUPABASE_URL=https://x\n');
  assert.equal(execFileSync('stat', ['-f', '%Lp', join(wt, '.env.production.local')]).toString().trim(), '600');
  assert.equal(readFileSync(join(wt, 'web/.env'), 'utf8'), 'A=1\n');
  assert.equal(existsSync(join(wt, '.env.example')), false); // not ignored: it would be committed
  assert.doesNotMatch(execFileSync('git', ['-C', wt, 'status', '--porcelain']).toString(), /\.env/); // nothing of them to commit
  writeFileSync(join(wt, '.env.production.local'), 'changed\n');
  assert.equal(readFileSync(join(t.repo, '.env.production.local'), 'utf8'), 'VITE_SUPABASE_URL=https://x\n');
  t.done();
});
