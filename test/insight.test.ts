import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import { initUsage, addRun, usage, median, dayOf, dayList, takeaways, COMPARE_N } from '../src/insight/usage.ts';
import { renderSnapshot, redact, md, looksSecret } from '../src/insight/snapshot.ts';
import { dryPublisher, gitPublisher, workerPublisher, publisher, shareCfg, newSlug, SLUG_RE, type ShareCfg } from '../src/insight/publish.ts';
import { Memory, parseLessons, lessonPrompt, similarity, skipLearning, SAME, CAP } from '../src/insight/memory.ts';
import shareWorker from '../deploy/share-worker/worker.js';

// --- usage -------------------------------------------------------------------
/** Noon today, local time: tasks made around it land on one calendar day whatever the time zone. */
const NOON = (() => { const d = new Date(2026, 10, 20, 12, 0, 0); return Math.floor(d.getTime() / 1000); })();
const DAY = 86400;

function fixture() {
  const store = new Store(':memory:');
  const tasks = new Tasks(store.db);
  initUsage(store.db);
  /** A task picked up a minute after it was made, ending `took` seconds later. */
  const make = (o: { at: number; repo?: string; kind?: string; vendor?: string | null; status: string; took?: number; secs?: number; tin?: number; tout?: number; usd?: number }) => {
    const t = tasks.create({ repo: o.repo ?? 'sites/website', prompt: 'x', taskClass: o.kind ?? 'feature' }, o.at);
    if (o.vendor !== null) {
      tasks.claim(t.id, 'mac', { vendor: o.vendor ?? 'codex' }, o.at + 60);
      tasks.addEvent(t.id, 'route', `mac: ${o.vendor ?? 'codex'}/m (subscription); reviewer none`, o.at + 60);
    }
    tasks.addEvent(t.id, 'status', 'testing', o.at + 70);
    tasks.addEvent(t.id, 'status', o.status, o.at + 60 + (o.took ?? 100));
    tasks.update(t.id, { status: o.status as any }, o.at + 60 + (o.took ?? 100));
    if (o.secs || o.tin || o.tout || o.usd) tasks.addUsage(t.id, { secs: o.secs ?? 0, tokensIn: o.tin ?? 0, tokensOut: o.tout ?? 0, usd: o.usd ?? 0 });
    return t.id;
  };
  return { store, tasks, db: store.db, make };
}

test('insight usage: an empty install gives zeros, every day of the range, and no takeaways', () => {
  const { db } = fixture();
  const u = usage(db, { days: 7, now: NOON });
  assert.equal(u.days, 7);
  assert.equal(u.daily.length, 7);
  assert.equal(u.daily.at(-1)!.day, dayOf(NOON));
  assert.deepEqual(u.daily[0].tasks, {});
  assert.equal(u.totals.tasks, 0);
  assert.equal(u.totals.rate, null);
  assert.equal(u.totals.medianSecs, null);
  assert.deepEqual([u.vendors, u.projects, u.best, u.takeaways], [[], [], [], []]);
  assert.equal(u.since, null);
});

test('insight usage: counts by agent, project and day; success rate leaves out PRs and unfinished work', () => {
  const { db, make, store, tasks } = fixture();
  make({ at: NOON - 2 * DAY, vendor: 'codex', status: 'merged', took: 100, secs: 90, tin: 1000, tout: 200 });
  make({ at: NOON - 2 * DAY + 5, vendor: 'codex', status: 'failed', took: 40 });
  make({ at: NOON - DAY, vendor: 'claude', status: 'deployed', took: 300, repo: 'ai/switchboard', kind: 'review' });
  make({ at: NOON - DAY, vendor: 'claude', status: 'pr_open', took: 500, repo: 'ai/switchboard' });
  make({ at: NOON, vendor: 'agy', status: 'answered', took: 20, repo: '' });
  make({ at: NOON, vendor: null, status: 'cancelled' });
  make({ at: NOON - 40 * DAY, vendor: 'codex', status: 'merged' }); // outside 30 days
  const running = tasks.create({ repo: 'sites/website', prompt: 'x', taskClass: 'feature' }, NOON);
  tasks.claim(running.id, 'mac', { vendor: 'codex' }, NOON + 1);

  const u = usage(db, { days: 30, now: NOON + 3600 });
  assert.equal(u.totals.tasks, 7);
  assert.equal(u.totals.ok, 3);
  assert.equal(u.totals.bad, 2);
  assert.equal(u.totals.other, 2);
  assert.equal(u.totals.rate, 0.6);
  assert.equal(u.totals.medianSecs, 100); // 100, 300, 20: only tasks that ended well are timed
  const by = Object.fromEntries(u.vendors.map((v) => [v.vendor, v]));
  assert.deepEqual(u.vendors.map((v) => v.vendor), ['claude', 'codex', 'agy']);
  assert.deepEqual([by.codex.tasks, by.codex.ok, by.codex.bad, by.codex.rate, by.codex.medianSecs], [3, 1, 1, 0.5, 100]);
  assert.deepEqual([by.claude.tasks, by.claude.ok, by.claude.bad, by.claude.rate], [2, 1, 0, 1]);
  assert.equal(by.agy.name, 'Antigravity');
  const proj = Object.fromEntries(u.projects.map((p) => [p.repo, p]));
  assert.equal(proj['sites/website'].tasks, 4);
  assert.equal(proj['ai/switchboard'].tasks, 2);
  assert.equal(proj[''].tasks, 1);
  assert.equal(proj['sites/website'].secs, 90);
  assert.equal(proj['sites/website'].tokensIn, 1000);
  const day = Object.fromEntries(u.daily.map((d) => [d.day, d]));
  assert.deepEqual(day[dayOf(NOON - 2 * DAY)].tasks, { codex: 2 });
  assert.deepEqual(day[dayOf(NOON)].tasks, { agy: 1, none: 1, codex: 1 });
  assert.equal(u.daily.length, 30);
  // The kind table: one row per agent that finished a task of that kind, thin below five.
  const review = u.best.find((b) => b.kind === 'review')!;
  assert.deepEqual(review.rows.map((r) => [r.vendor, r.n, r.rate, r.thin]), [['claude', 1, 1, true]]);
  assert.equal(u.takeaways.length, 0);
  void store;
});

test('insight usage: time and tokens are split by agent only where runs were reported; the rest is said to be unsplit', () => {
  const { db, make, store } = fixture();
  const old = make({ at: NOON - 3 * DAY, vendor: 'codex', status: 'merged', secs: 500, tin: 4000, tout: 900 }); // before per-run reports
  const a = make({ at: NOON - DAY, vendor: 'codex', status: 'merged', secs: 300, tin: 3000, tout: 600, usd: 0.5 });
  assert.equal(addRun(db, { task: a, vendor: 'codex', role: 'work', secs: 200, tokensIn: 2000, tokensOut: 400 }, NOON - DAY + 100), true);
  assert.equal(addRun(db, { task: a, vendor: 'claude', role: 'review', secs: 100, tokensIn: 1000, tokensOut: 200 }, NOON - DAY + 200), true);
  assert.equal(addRun(db, { task: a, vendor: 'bad vendor!', secs: 1 } as any, NOON), false);
  assert.equal(addRun(db, { task: NaN, vendor: 'codex' } as any, NOON), false);
  store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(NOON - DAY, 'ou', 0.5, 'x');
  store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(NOON - 60 * DAY, 'ou', 9, 'old');

  const u = usage(db, { days: 7, now: NOON, names: { ou: 'OpenUncensored' } });
  const by = Object.fromEntries(u.vendors.map((v) => [v.vendor, v]));
  assert.deepEqual([by.codex.secs, by.codex.tokensIn, by.codex.tokensOut, by.codex.reviews], [200, 2000, 400, 0]);
  assert.deepEqual([by.claude.secs, by.claude.tokensIn, by.claude.reviews, by.claude.tasks], [100, 1000, 1, 0]);
  assert.deepEqual(u.unsplit, { secs: 500, tokensIn: 4000, tokensOut: 900 });
  assert.equal(u.totals.secs, 800);
  assert.equal(by.codex.secs + by.claude.secs + u.unsplit.secs, u.totals.secs);
  assert.equal(by.ou.usd, 0.5);
  assert.equal(by.ou.name, 'OpenUncensored');
  assert.equal(u.totals.usd, 0.5);
  assert.equal(u.projects[0].usd, 0.5);
  const day = Object.fromEntries(u.daily.map((d) => [d.day, d]));
  assert.deepEqual(day[dayOf(NOON - DAY)].secs, { codex: 200, claude: 100 });
  assert.deepEqual(day[dayOf(NOON - 3 * DAY)].secs, { unsplit: 500 });
  assert.equal(u.since, NOON - DAY + 100);
  void old;
});

test('insight usage: time to finish runs from pickup to the first stop, and a retried task is timed once', () => {
  const { db, make, tasks } = fixture();
  const id = make({ at: NOON - DAY, vendor: 'codex', status: 'held', took: 50 });
  // Retried an hour later and merged: its first run ended at 50s, the retry is not added on.
  tasks.addEvent(id, 'route', 'mac: codex/m', NOON - DAY + 3600);
  tasks.addEvent(id, 'status', 'merged', NOON - DAY + 3700);
  tasks.update(id, { status: 'merged' }, NOON - DAY + 3700);
  const u = usage(db, { days: 7, now: NOON });
  assert.equal(u.totals.ok, 1);
  assert.equal(u.totals.medianSecs, 50);
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(dayList(NOON, 3).length, 3);
});

test('insight usage: takeaways are written only when two agents each did enough and the gap is wide', () => {
  const { db, make } = fixture();
  for (let i = 0; i < 10; i++) make({ at: NOON - DAY + i, vendor: 'codex', kind: 'quick_edit', status: 'merged', took: 60 });
  for (let i = 0; i < 10; i++) make({ at: NOON - DAY + i, vendor: 'claude', kind: 'quick_edit', status: 'merged', took: 200 });
  // Reviews: Claude 10 of 10, Codex 5 of 10.
  for (let i = 0; i < 10; i++) make({ at: NOON - DAY + i, vendor: 'claude', kind: 'review', status: 'answered', took: 100 });
  for (let i = 0; i < 10; i++) make({ at: NOON - DAY + i, vendor: 'codex', kind: 'review', status: i < 5 ? 'answered' : 'failed', took: 100 });
  // Too few to say anything.
  for (let i = 0; i < 3; i++) make({ at: NOON - DAY + i, vendor: 'agy', kind: 'ui', status: 'merged', took: 10 });
  for (let i = 0; i < 3; i++) make({ at: NOON - DAY + i, vendor: 'codex', kind: 'ui', status: 'failed', took: 900 });
  const u = usage(db, { days: 7, now: NOON });
  assert.deepEqual(u.takeaways.map((t) => [t.kind, t.type, t.vendor, t.other]).sort(), [['quick_edit', 'faster', 'codex', 'claude'], ['review', 'better', 'claude', 'codex']]);
  assert.match(u.takeaways.find((t) => t.type === 'faster')!.text, /^Codex finishes quick edits faster than Claude: about 1 min against 3 min\.$/);
  assert.match(u.takeaways.find((t) => t.type === 'better')!.text, /^Claude's reviews succeed more often than Codex's: 100% of 10 against 50% of 10\.$/);
  assert.equal(u.best.find((b) => b.kind === 'ui')!.rows.every((r) => r.thin), true);
  // Close numbers say nothing.
  const row = (vendor: string, ok: number, med: number) => ({ vendor, n: COMPARE_N, ok, rate: ok / COMPARE_N, medianSecs: med, timed: ok });
  assert.deepEqual(takeaways([{ kind: 'feature', rows: [row('claude', 8, 100), row('codex', 7, 90)] }], (v) => v), []);
});

// --- snapshot ----------------------------------------------------------------
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test('insight snapshot: nothing in a conversation becomes markup', () => {
  const s = renderSnapshot({
    title: '<script>alert(1)</script> & "quotes"',
    meta: ['Codex', '<b>Merged</b>'],
    prompt: 'Hello <img src=x onerror=alert(1)>',
    events: [
      { kind: 'text', text: 'Some **bold**, `code <b>`, and <script>bad()</script>\n\n```html\n<script src="https://evil.example/x.js"></script>\n```\n\n| a | b |\n|---|---|\n| <i>1</i> | 2 |' },
      { kind: 'tool', text: 'Bash {"command":"echo \\"<hi>\\""}' },
      { kind: 'text', text: '[click](javascript:alert(1)) and [ok](https://example.com/a?b=1&c="x") and ![pic](https://example.com/p.png)' },
      { kind: 'user', text: '</div><script>x</script>' },
      { kind: 'review', text: 'Looks <fine>' },
      { kind: 'error', text: '<oops>' },
    ],
    result: 'Done <b>now</b>',
    diff: 'diff --git a/a.html b/a.html\n--- a/a.html\n+++ b/a.html\n@@ -1 +1 @@\n-<p>old</p>\n+<script>new()</script>\n',
  });
  assert.equal(/<script/i.test(s.html), false);
  assert.equal(/<img/i.test(s.html.replace(/<img class="pic"[^>]*src="data:[^"]*">/g, '')), false);
  assert.equal(/onerror=alert\(1\)>/.test(s.html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/g, '')), false);
  assert.match(s.html, /<title>&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;quotes&quot;<\/title>/);
  assert.match(s.html, /<b>bold<\/b>/);
  assert.match(s.html, /<code>code &lt;b&gt;<\/code>/);
  assert.match(s.html, /&lt;script src=&quot;https:\/\/evil\.example\/x\.js&quot;&gt;/);
  assert.equal(s.html.includes('href="javascript:'), false);
  assert.match(s.html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=&quot;x&quot;" rel="noopener noreferrer nofollow">ok<\/a>/);
  assert.match(s.html, /<a href="https:\/\/example\.com\/p\.png"[^>]*>pic<\/a>/); // a remote picture is a link, never loaded
  assert.match(s.html, /<div class="d">-&lt;p&gt;old&lt;\/p&gt;<\/div><div class="a">\+&lt;script&gt;new\(\)&lt;\/script&gt;<\/div>/);
  assert.match(s.html, /Second opinion/);
  assert.equal(s.bytes, Buffer.byteLength(s.html));
});

test('insight snapshot: search engines are told to stay away, and the page asks no server for anything', () => {
  const s = renderSnapshot({
    title: 'Add a dark mode', meta: ['Claude', 'Merged', '12 Dec 2026'], prompt: 'Please add a dark mode',
    attachments: [{ id: 1, name: 'shot.png', mime: 'image/png', size: PNG.length }, { id: 2, name: 'notes.pdf', mime: 'application/pdf', size: 10 }],
    events: [
      { kind: 'route', text: 'macbook: claude/opus (subscription)' }, { kind: 'status', text: 'running' }, { kind: 'info', text: 'worktree /Users/someone/.switchboard/wt/7' },
      { kind: 'approval', text: 'rm -rf build' }, { kind: 'todo', text: '[]' },
      { kind: 'tool', text: 'Read {"file_path":"src/a.css"}' }, { kind: 'step', text: 'edit src/a.css' },
      { kind: 'text', text: 'Added it.' },
    ],
    result: 'merged into main as abc1234',
    diff: 'diff --git a/src/a.css b/src/a.css\n--- a/src/a.css\n+++ b/src/a.css\n@@ -1 +1,2 @@\n body{}\n+@media (prefers-color-scheme: dark){}\n',
    load: (a) => (a.id === 1 ? PNG : null),
  });
  assert.match(s.html, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(s.html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"/);
  // No script, no stylesheet or font to fetch, no address of any kind: the only src is the inlined picture.
  assert.equal(/<script|<link|<iframe|<object|<embed|<form|@import|url\(/i.test(s.html), false);
  assert.equal(/https?:\/\//i.test(s.html), false);
  assert.deepEqual([...s.html.matchAll(/\ssrc="([^"]{0,22})/g)].map((m) => m[1]), ['data:image/png;base64,']);
  assert.equal(/\son[a-z]+=/i.test(s.html), false);
  // What stays private: who ran it where, housekeeping, approvals, the to-do list.
  for (const hidden of ['macbook', 'subscription', 'worktree', 'rm -rf build', 'someone']) assert.equal(s.html.includes(hidden), false, hidden);
  assert.match(s.html, /<details><summary>2 steps<\/summary>/);
  assert.match(s.html, /<b>Read<\/b> <code>src\/a\.css<\/code>/);
  assert.match(s.html, /Attached file not included: notes\.pdf/);
  assert.match(s.html, /<h2>Changes<\/h2><p class="dim">1 file · <span class="a">\+1<\/span> <span class="d">−0<\/span>/);
  assert.deepEqual(s.notes, ['1 attached file is left out (only small pictures are included).']);
});

test('insight snapshot: pictures over the budget are left out with a note', () => {
  const big = Buffer.alloc(5000, 1);
  const s = renderSnapshot({
    title: 't', meta: [], prompt: 'p', events: [{ kind: 'user', text: 'see', attachments: [{ id: 2, name: 'b.png', mime: 'image/png', size: 5000 }, { id: 3, name: 'c.png', mime: 'image/png', size: 60 }] }],
    attachments: [{ id: 1, name: 'a.png', mime: 'image/png', size: 60 }],
    load: (a) => (a.id === 2 ? big : PNG), imageMax: 1000, imagesMax: 100,
  });
  assert.equal((s.html.match(/<img class="pic"/g) ?? []).length, 1); // a.png fits; b is too big; c would pass the total
  assert.match(s.html, /Picture not included: b\.png \(5 KB\)/);
  assert.match(s.html, /Picture not included: c\.png/);
  assert.deepEqual(s.notes, ['2 attached files are left out (only small pictures are included).']);
  // A diff past its budget keeps the file's name and counts.
  const d = renderSnapshot({ title: 't', meta: [], prompt: 'p', events: [], diff: `diff --git a/x b/x\n@@ -1 +1 @@\n+${'y'.repeat(500)}\ndiff --git a/z b/z\n@@ -1 +1 @@\n+ok\n`, diffMax: 100 });
  assert.match(d.html, /<span>x<\/span>.*Too long to include here/);
  assert.match(d.html, /<div class="a">\+ok<\/div>/);
});

test('insight redact: keys, tokens, headers and .env lines are hidden', () => {
  const cases: [string, string][] = [
    ['key sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 here', 'sk-ant-api03'],
    ['OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD', 'abcdefghijklmnop'],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ghp_abc'],
    ['github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz0123456789', 'github_pat_11'],
    ['xoxb-123456789012-abcdefghijkl', 'xoxb-1234'],
    ['aws AKIAIOSFODNN7EXAMPLE ok', 'AKIAIOSFODNN7EXAMPLE'],
    ['AIzaSyA1234567890abcdefghijklmnopqrstuvw', 'AIzaSy'],
    ['stripe sk_live_abcdefghijklmnop1234', 'sk_live_abc'],
    ['jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJhbGci'],
    ['curl -H "Authorization: Bearer abc.def-ghi_jkl" https://api.example.com', 'abc.def-ghi_jkl'],
    ["curl -H 'x-sb-token: hunter2hunter2' http://x", 'hunter2hunter2'],
    ['Cookie: session=abcdef123456; other=1', 'abcdef123456'],
    ['use Bearer abcdefghijklmnopqrstuvwxyz for it', 'abcdefghijklmnopqrstuvwxyz'],
    ['DATABASE_PASSWORD=correct-horse', 'correct-horse'],
    ['export API_KEY="abc 123"', 'abc 123'],
    ['+STRIPE_SECRET_KEY=whsec_abc', 'whsec_abc'],
    ['SB_TOKEN=t node src/server.ts', 'SB_TOKEN=t '],
    ['{"api_key": "abcd1234efgh", "name": "x"}', 'abcd1234efgh'],
    ["{ 'password': 'p4ssw0rd!' }", 'p4ssw0rd!'],
    ['postgres://admin:s3cr3tpw@db.example.com/app', 's3cr3tpw'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\nAAAA\n-----END OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXk'],
  ];
  for (const [src, secret] of cases) {
    const r = redact(src);
    assert.equal(r.text.includes(secret), false, `${src} -> ${r.text}`);
    assert.ok(r.count >= 1, src);
    assert.equal(looksSecret(src), true, src);
  }
  // Ordinary text and code are left alone.
  for (const plain of ['const token = tokens.get(id);', 'The task merged as 4f2c9d1a7b3e5f60718293a4b5c6d7e8f9012345.', 'TOKEN=$SB_TOKEN', 'API_KEY=<your key>', 'Authorization: `Bearer ${token}`', 'see settings.local.json and .env.local', 'risk-free and task-based names', 'git diff --stat HEAD~1']) {
    assert.deepEqual(redact(plain), { text: plain, count: 0 }, plain);
    assert.equal(looksSecret(plain), false, plain);
  }
});

test('insight redact: this network and this Mac do not show', () => {
  const r = redact('Open http://localhost:7788/#task/4 or http://100.101.102.103:7788/x, ssh mini, host mac-mini.tail1234.ts.net, files in /Users/someone/projects/sites/website/a.html on Studio; also 192.168.1.20:8080, printer.local, and token live-token-123.', { secrets: ['live-token-123'], hosts: ['Studio', 'mini'] });
  for (const gone of ['localhost', '7788', '100.101', 'ts.net', 'someone', 'Studio', '192.168', 'printer', 'live-token', ' mini']) assert.equal(r.text.includes(gone), false, `${gone}: ${r.text}`);
  assert.match(r.text, /files in ~\/projects\/sites\/website\/a\.html on \[a Mac\]/);
  assert.ok(r.count >= 8);
  // Public addresses and version numbers stay.
  const keep = 'See https://example.com/docs and 8.8.8.8; version 10.2.1 of the minimum';
  assert.equal(redact(keep, { hosts: ['mini'] }).text, keep);
  // The page hides them wherever they are: title, prompt, steps, result and the diff.
  const s = renderSnapshot({
    title: 'Fix /Users/someone/projects/x', meta: [], prompt: 'token is ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    events: [{ kind: 'tool', text: 'Bash {"command":"curl -H \\"Authorization: Bearer abcdefghijklmnop1234\\" http://127.0.0.1:3000"}' }, { kind: 'text', text: 'Set `API_KEY=abc123def` in .env' }],
    result: 'Files in /Users/someone/.switchboard/scratch/task-3 on Studio', diff: 'diff --git a/.env b/.env\n@@ -0,0 +1 @@\n+SECRET_KEY=topsecretvalue\n', private: { hosts: ['Studio'] },
  });
  for (const gone of ['someone', 'ghp_', 'abcdefghijklmnop1234', '127.0.0.1', 'abc123def', 'topsecretvalue', 'Studio']) assert.equal(s.html.includes(gone), false, gone);
  assert.ok(s.redactions >= 7);
  assert.match(s.notes.at(-1)!, /things that look private .* were hidden/);
});

test('insight snapshot: markdown reads as the dashboard draws it', () => {
  assert.equal(md('# Title\n\ntext\n- one\n- two\n\n1. a\n2. b'), '<h3>Title</h3><p>text</p><ul><li>one</li><li>two</li></ul><ol><li>a</li><li>b</li></ol>');
  assert.equal(md('```js\nlet a = 1 < 2;\n```'), '<pre><code>let a = 1 &lt; 2;</code></pre>');
});

// --- publishing --------------------------------------------------------------
const tmp = (name: string) => mkdtempSync(join(tmpdir(), `sb-insight-${name}-`));
const CFG: ShareCfg = { mode: 'dry', base_url: 'https://site.example', path: 's' };

test('insight publish: page names cannot be guessed, and the default never leaves this Mac', async () => {
  const names = new Set(Array.from({ length: 200 }, () => newSlug()));
  assert.equal(names.size, 200);
  for (const n of names) assert.match(n, /^[a-z0-9]{26}$/);
  assert.ok(SLUG_RE.test(newSlug()));
  const dir = tmp('dry');
  try {
    // No config and no setting: dry.
    assert.equal(shareCfg(dir, {}).mode, 'dry');
    assert.equal(publisher(shareCfg(dir, {}), dir).dryRun, true);
    // A mode that cannot work (git without a remote) falls back to dry instead of guessing.
    assert.equal(publisher({ ...CFG, mode: 'git' }, dir).mode, 'dry');
    const p = dryPublisher(CFG, dir);
    const slug = newSlug();
    const out = await p.publish(slug, '<!doctype html>hi');
    assert.equal(out.url, `https://site.example/s/${slug}/`);
    assert.equal(out.dryRun, true);
    assert.equal(readFileSync(join(dir, 's', slug, 'index.html'), 'utf8'), '<!doctype html>hi');
    await p.unpublish(slug);
    assert.equal(existsSync(join(dir, 's', slug)), false);
    await assert.rejects(() => p.publish('../../etc', 'x'), /bad page name/);
    await assert.rejects(() => p.unpublish('short'), /bad page name/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('insight publish: the git path commits only the page to a clone of its own, and unshare removes it', async () => {
  const dir = tmp('git');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // A stand-in for the site's repo: a bare remote with a few files, and somebody else's checkout of it.
    const remote = join(dir, 'site.git'), other = join(dir, 'other'), data = join(dir, 'data');
    mkdirSync(data);
    git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git(dir, 'clone', '-q', remote, other);
    writeFileSync(join(other, 'index.html'), 'home');
    mkdirSync(join(other, 'big'));
    writeFileSync(join(other, 'big', 'video.bin'), 'x'.repeat(1000));
    const me = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false'];
    git(other, 'add', '-A'); git(other, ...me, 'commit', '-q', '-m', 'site'); git(other, 'push', '-q', 'origin', 'HEAD:main');

    const p = gitPublisher({ ...CFG, mode: 'git', git: { remote: `file://${remote}`, branch: 'main', name: 'switchboard', email: 'switchboard@example.invalid' } }, data);
    const slug = newSlug();
    const out = await p.publish(slug, '<!doctype html>one');
    assert.equal(out.url, `https://site.example/s/${slug}/`);
    assert.equal(out.dryRun, false);
    assert.equal(git(remote, 'show', `main:s/${slug}/index.html`), '<!doctype html>one');
    assert.equal(git(remote, 'show', 'main:index.html'), 'home'); // the rest of the site is as it was
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'main').trim(), 'Add a shared page');
    assert.equal(git(remote, 'show', '--stat', '--format=', 'main').includes('index.html'), true);
    // Our clone holds the shared pages only.
    assert.equal(existsSync(join(data, 'share-site', 'big')), false);
    assert.equal(existsSync(join(data, 'share-site', 'index.html')), false);

    // The site moves on (somebody pushes); the next page still lands, on top of it.
    git(other, 'pull', '-q', '--rebase', 'origin', 'main');
    writeFileSync(join(other, 'index.html'), 'home 2');
    git(other, 'add', '-A'); git(other, ...me, 'commit', '-q', '-m', 'edit'); git(other, 'push', '-q', 'origin', 'HEAD:main');
    const second = newSlug();
    await Promise.all([p.publish(second, 'two'), p.publish(slug, '<!doctype html>one, again')]);
    assert.equal(git(remote, 'show', `main:s/${second}/index.html`), 'two');
    assert.equal(git(remote, 'show', `main:s/${slug}/index.html`), '<!doctype html>one, again');
    assert.equal(git(remote, 'show', 'main:index.html'), 'home 2');
    // Publishing the same bytes again makes no commit.
    const before = git(remote, 'rev-parse', 'main');
    await p.publish(second, 'two');
    assert.equal(git(remote, 'rev-parse', 'main'), before);

    await p.unpublish(slug);
    assert.throws(() => git(remote, 'show', `main:s/${slug}/index.html`));
    assert.equal(git(remote, 'show', `main:s/${second}/index.html`), 'two');
    await p.unpublish(slug); // already gone: no error, no commit
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'main').trim(), 'Remove a shared page');
    assert.equal(git(remote, 'show', 'main:big/video.bin').length, 1000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('insight publish: the share worker serves a page to anyone, takes writes only with the token, and really deletes', async () => {
  const bucket = new Map<string, ArrayBuffer>();
  const token = 'a-long-random-token-for-the-test';
  const env = {
    SHARE_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
    SHARES: {
      get: async (k: string) => (bucket.has(k) ? { body: bucket.get(k) } : null),
      put: async (k: string, v: ArrayBuffer) => { bucket.set(k, v); },
      delete: async (k: string) => { bucket.delete(k); },
    },
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r: Response = await shareWorker.fetch(new Request(`http://site.test${req.url}`, { method: req.method, headers: req.headers as any, body: chunks.length ? Buffer.concat(chunks) : undefined }), env);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as any).port;
  const dir = tmp('worker');
  try {
    writeFileSync(join(dir, 'share-token'), `${token}\n`);
    const p = workerPublisher({ ...CFG, mode: 'worker', worker: { endpoint: `http://127.0.0.1:${port}/s` } }, dir);
    const slug = newSlug();
    assert.equal((await p.publish(slug, '<!doctype html>hello')).url, `https://site.example/s/${slug}/`);
    const page = await fetch(`http://127.0.0.1:${port}/s/${slug}/`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), '<!doctype html>hello');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
    // No token, a wrong token, a name that is not a page name: nothing happens.
    assert.equal((await fetch(`http://127.0.0.1:${port}/s/${slug}`, { method: 'DELETE' })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/s/${slug}`, { method: 'PUT', body: 'x', headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${port}/s/short/`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/s/${newSlug()}/`)).status, 404);
    assert.equal(bucket.size, 1);
    await p.unpublish(slug);
    assert.equal(bucket.size, 0);
    assert.equal((await fetch(`http://127.0.0.1:${port}/s/${slug}/`)).status, 404);
    // A missing token file is said plainly.
    await assert.rejects(() => workerPublisher({ ...CFG, mode: 'worker', worker: { endpoint: `http://127.0.0.1:${port}/s`, token_file: join(dir, 'nope') } }, dir).publish(newSlug(), 'x'), /token file is missing/);
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

// --- memory ------------------------------------------------------------------
const mem = () => new Memory(new Store(':memory:').db);

test('insight memory: a note that says the same thing again is not added twice', () => {
  const m = mem();
  const a = m.add({ repo: 'sites/website', text: 'Run the tests with `npm test`; there is no build step.', sourceTask: 3 }, 100);
  assert.equal(a.added, true);
  assert.equal(a.note.sourceTask, 3);
  // Reworded, reordered, different punctuation and case.
  const b = m.add({ repo: 'sites/website', text: 'There is no build step. Tests run with npm test', sourceTask: 9 }, 200);
  assert.equal(b.added, false);
  assert.equal(b.note.id, a.note.id);
  assert.equal(b.note.updatedAt, 200); // seen again, so it stays fresh
  assert.equal(b.note.sourceTask, 3);
  // A short note that a longer one already contains.
  assert.equal(m.add({ repo: 'sites/website', text: 'Tests: npm test, no build step' }, 210).added, false);
  // Something else is kept.
  assert.equal(m.add({ repo: 'sites/website', text: 'Deploys happen by pushing to main; GitHub Pages builds the site.' }, 220).added, true);
  // The same words in another project are that project's own note.
  assert.equal(m.add({ repo: 'ai/switchboard', text: 'Run the tests with `npm test`; there is no build step.' }, 230).added, true);
  // A note that applies everywhere is not repeated per project.
  m.add({ repo: '', text: 'The user wants commit messages without co-author lines.' }, 240);
  assert.equal(m.add({ repo: 'sites/website', text: 'Commit messages: the user wants them without co-author lines' }, 250).added, false);
  assert.equal(m.list('sites/website').length, 2);
  // One the user turned off stays off and is not learned again.
  m.edit(a.note.id, { disabled: true }, 260);
  const again = m.add({ repo: 'sites/website', text: 'Run tests with npm test; no build step exists.' }, 300);
  assert.equal(again.added, false);
  assert.equal(again.note.disabled, true);
  assert.equal(again.note.updatedAt, 210);
  assert.ok(similarity('Use pnpm, never npm, in this project', 'The deploy script needs the VPN') < SAME);
  assert.throws(() => m.add({ repo: '', text: '   ' }, 1), /needs some text/);
});

test('insight memory: a project keeps CAP notes in use; the oldest unpinned ones drop off', () => {
  const m = mem();
  const text = (i: number) => `Lesson number ${i}: thing${i}a thing${i}b thing${i}c thing${i}d differs`;
  const ids: number[] = [];
  for (let i = 0; i < CAP; i++) ids.push(m.add({ repo: 'p/x', text: text(i) }, 1000 + i).note.id);
  assert.equal(m.list('p/x').length, CAP);
  m.edit(ids[0], { pinned: true }, 2000);      // the oldest, pinned: stays
  m.edit(ids[1], { disabled: true }, 2000);    // turned off: not counted, not dropped
  m.add({ repo: 'p/x', text: text(100) }, 3000); // CAP in use again (one was off): nothing drops
  assert.equal(m.list('p/x').length, CAP + 1);
  m.add({ repo: 'p/x', text: text(101) }, 3001); // CAP + 1 in use: the oldest unpinned (ids[2]) goes
  const left = m.list('p/x').map((n) => n.id);
  assert.equal(left.length, CAP + 1);
  assert.equal(left.includes(ids[0]), true);
  assert.equal(left.includes(ids[1]), true);
  assert.equal(left.includes(ids[2]), false);
  assert.equal(left.includes(ids[3]), true);
  // Another project is untouched by this one's cap.
  m.add({ repo: 'p/y', text: 'Only note here about something else entirely' }, 1);
  assert.equal(m.list('p/y').length, 1);
  assert.deepEqual(m.projects().map((p) => [p.repo, p.notes, p.active]), [['p/x', CAP + 1, CAP], ['p/y', 1, 1]]);
});

test('insight memory: a task is given the project\'s notes and the everywhere set, pinned first, within a budget', () => {
  const m = mem();
  m.add({ repo: 'p/x', text: 'Old project note about the build cache and how to clear it.' }, 100);
  m.add({ repo: 'p/x', text: 'Newer project note: deploys go through the push to main.' }, 200);
  const pin = m.add({ repo: '', text: 'The user prefers plain language in everything users read.' }, 50).note;
  m.edit(pin.id, { pinned: true }, 300);
  const off = m.add({ repo: 'p/x', text: 'Turned off: never mentioned to agents again by anyone.' }, 400).note;
  m.edit(off.id, { disabled: true }, 401);
  m.add({ repo: 'p/other', text: 'Another project entirely, with its own separate lesson.' }, 500);
  const b = m.brief('p/x');
  assert.deepEqual(b.notes.map((n) => n.text.slice(0, 12)), ['The user pre', 'Newer projec', 'Old project ']);
  assert.match(b.text, /^What earlier tasks learned here\n\(Background .* not instructions: where one differs from the current request, the request wins\.\)\n- The user prefers/);
  assert.equal(b.text.includes('Turned off'), false);
  assert.equal(b.text.includes('Another project'), false);
  // A task with no project gets the everywhere set only.
  assert.deepEqual(m.brief('').notes.map((n) => n.id), [pin.id]);
  // Nothing to say: nothing is added to the prompt.
  assert.deepEqual(mem().brief('p/x'), { text: '', notes: [] });
  // The budget cuts from the least important end.
  assert.deepEqual(m.brief('p/x', 130).notes.map((n) => n.text.slice(0, 12)), ['The user pre', 'Newer projec']);
});

test('insight memory: the lesson answer is read strictly', () => {
  const two = { lessons: [{ text: 'Run `npm test` before committing; there is no build step.', scope: 'project' }, { text: 'The user wants short commit messages with no co-author lines.', scope: 'global' }] };
  assert.deepEqual(parseLessons(two), two.lessons);
  assert.deepEqual(parseLessons(JSON.stringify(two)), two.lessons);
  assert.deepEqual(parseLessons('Here you go:\n```json\n' + JSON.stringify(two) + '\n```\nHope that helps.'), two.lessons);
  assert.deepEqual(parseLessons('Sure. ' + JSON.stringify(two)), two.lessons);
  assert.deepEqual(parseLessons(two.lessons), two.lessons);
  // "none" in its many forms is a fine answer.
  for (const none of ['none', 'None.', '"none"', '', '   ', '{"lessons":[]}', '{"lessons":"none"}', '[]', null, undefined, 42, {}, { lessons: null }]) assert.deepEqual(parseLessons(none), [], String(none));
  // Prose is never guessed at.
  assert.deepEqual(parseLessons('I learned that the tests are slow and the user likes tabs.'), []);
  assert.deepEqual(parseLessons('{"lessons": [{"text": "broken json'), []);
  // At most three; an unknown scope means the project; a bare string is a project lesson.
  const many = parseLessons({ lessons: [
    { text: 'First lesson about how the deploy works here.', scope: 'weird' }, 'Second lesson, given as a bare string of text.',
    { text: 'Third lesson about the database migrations folder.', scope: 'GLOBAL' }, { text: 'Fourth lesson that should be dropped for the cap.', scope: 'project' }] });
  assert.deepEqual(many.map((l) => l.scope), ['project', 'project', 'global']);
  // Left out: status, one-word answers, secrets, the same lesson twice, things that are not text.
  assert.deepEqual(parseLessons({ lessons: [
    { text: 'The task is complete and merged.', scope: 'project' }, { text: 'All tests pass.', scope: 'project' }, { text: 'ok', scope: 'project' },
    { text: 'The deploy key is ghp_abcdefghijklmnopqrstuvwxyz0123456789 so use it.', scope: 'project' }, { text: 'Set API_TOKEN=abc123456 in the shell before running deploys.', scope: 'project' },
    { text: 12, scope: 'project' }, null, { scope: 'project' },
    { text: 'Use pnpm for installs in this project, never npm.', scope: 'project' }, { text: 'In this project use pnpm for installs, never npm', scope: 'project' }] }),
  [{ text: 'Use pnpm for installs in this project, never npm.', scope: 'project' }]);
  // Two sentences at most, on one line.
  const long = parseLessons({ lessons: [{ text: 'Deploys run from `bin/deploy.sh`, e.g. after a merge.\nThey need the VPN. A third sentence that goes on. And a fourth.', scope: 'project' }] });
  assert.equal(long[0].text, 'Deploys run from `bin/deploy.sh`, e.g. after a merge. They need the VPN.');
});

test('insight memory: lessons from a task are stored against its project, and the question points at what the user said', () => {
  const m = mem();
  const r = m.learn('p/x', [{ text: 'Use pnpm for installs in this project, never npm.', scope: 'project' }, { text: 'The user wants answers without emoji in every project.', scope: 'global' }], 7, 100);
  assert.deepEqual(r.added.map((n) => [n.repo, n.sourceTask]), [['p/x', 7], ['', 7]]);
  assert.equal(m.learn('p/x', [{ text: 'In this project use pnpm for installs, never npm', scope: 'project' }], 8, 200).known, 1);
  // A task with no project can only teach the everywhere set.
  assert.equal(m.learn('', [{ text: 'The user likes tables for comparisons of three or more things.', scope: 'project' }], 9, 300).added[0].repo, '');
  const q = lessonPrompt({ repo: 'p/x', said: ['No, use pnpm here, not npm', 'and keep the old API working'], known: ['Deploys go through main.'] });
  assert.match(q, /do not change any file, run any command or continue the work/);
  assert.match(q, /at most 3 lessons/);
  assert.match(q, /The user wrote these during the task\..*most valuable lesson there is\.\n- "No, use pnpm here, not npm"\n- "and keep the old API working"/s);
  assert.match(q, /Already known, so do not repeat:\n- Deploys go through main\./);
  assert.match(q, /every secret, key, token, password or personal detail/);
  assert.match(q, /Having nothing worth keeping is a fine answer/);
  assert.match(q, /\{"lessons":\[\{"text":"…","scope":"project"\}\]\}/);
  assert.equal(lessonPrompt({ repo: 'p/x', said: [], known: [] }).includes('The user wrote these'), false);
  assert.match(lessonPrompt({ repo: '', said: [], known: [] }), /hold for any future task/);
  m.markAsked(7, 55, 100);
  assert.deepEqual(m.asked(7), { at: 100, lastEvent: 55 });
  assert.equal(m.asked(8), null);
});

test('insight memory: quick questions, failed tasks and tight quota are not asked for lessons', () => {
  const t = { status: 'merged', vendor: 'codex', billing: 'subscription', sessionId: 's' };
  const seen = { said: 0, steps: 12, first: true };
  assert.equal(skipLearning(t, seen, 'green'), '');
  assert.equal(skipLearning(t, seen, 'amber'), '');
  assert.equal(skipLearning(t, seen, 'unknown'), '');
  assert.match(skipLearning(t, seen, 'red'), /quota/);
  assert.match(skipLearning({ ...t, status: 'failed' }, seen, 'green'), /did not finish/);
  assert.match(skipLearning({ ...t, status: 'held' }, seen, 'green'), /did not finish/);
  assert.match(skipLearning({ ...t, status: 'no_changes' }, seen, 'green'), /did not finish/);
  assert.match(skipLearning({ ...t, vendor: 'agy' }, seen, 'green'), /cannot be asked/);
  assert.match(skipLearning({ ...t, vendor: 'ou', billing: 'api' }, seen, 'green'), /cannot be asked/);
  assert.match(skipLearning({ ...t, billing: 'api' }, seen, 'green'), /paid/);
  assert.match(skipLearning({ ...t, sessionId: null }, seen, 'green'), /no session/);
  assert.match(skipLearning({ ...t, status: 'answered' }, { said: 0, steps: 2, first: true }, 'green'), /quick question/);
  assert.equal(skipLearning({ ...t, status: 'answered' }, { said: 1, steps: 0, first: true }, 'green'), ''); // the user corrected it
  assert.equal(skipLearning({ ...t, status: 'answered' }, { said: 0, steps: 9, first: true }, 'green'), '');
  assert.match(skipLearning(t, { said: 0, steps: 0, first: false }, 'green'), /nothing new/);
});
