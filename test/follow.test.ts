// Text as it is written, reasoning, pictures from the agent and the screenshot helper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync, utimesSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import { withAtts } from '../src/session.ts';
import { withSecs, splitSecs, shapeEvent, exportLine, Follower, Outbox, parseShot, showPictures, showRules, picMime, MAX_PICS, MAX_PIC_BYTES, MAX_SHOTS, type Part } from '../src/follow.ts';
import { LiveText } from '../src/features/follow.ts';
import { claudeArgs, claudePartials } from '../src/drivers/claude.ts';
import { codexReasoning, codexWritable } from '../src/drivers/codex.ts';
import { parseArgs, shotArgs, target, findBrowser } from '../bin/sb-shot.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'sb-follow-'));

test('reasoning: its seconds ride on the line and come back off it', () => {
  assert.deepEqual(splitSecs(withSecs('first\nsecond', 12.4)), { text: 'first\nsecond', secs: 12 });
  assert.deepEqual(splitSecs(withSecs('', 7)), { text: '', secs: 7 });
  assert.deepEqual(splitSecs('no trailer'), { text: 'no trailer', secs: 0 });
  assert.deepEqual(splitSecs(withSecs('x', NaN)), { text: 'x', secs: 0 });
  const e = shapeEvent({ id: 1, kind: 'thinking', text: withSecs('hm', 3) });
  assert.deepEqual(e, { id: 1, kind: 'thinking', text: 'hm', secs: 3 });
  const atts = [{ id: 4, name: 'a.png', mime: 'image/png', size: 9 }];
  assert.deepEqual(shapeEvent({ id: 2, kind: 'picture', text: withAtts('', atts) }), { id: 2, kind: 'picture', text: '', attachments: atts });
  const plain = { id: 3, kind: 'text', text: 'hi\n<secs>3</secs>' };
  assert.equal(shapeEvent(plain), plain); // only reasoning lines are read that way
});

test('export: reasoning is left out, pictures are links', () => {
  assert.equal(exportLine({ kind: 'thinking', text: withSecs('secret', 3) }), null);
  assert.equal(exportLine({ kind: 'text', text: 'x' }), undefined);
  const line = exportLine({ kind: 'picture', text: withAtts('', [{ id: 4, name: 'a [1].png', mime: 'image/png', size: 9 }, { id: 5, name: 'b.png', mime: 'image/png', size: 9 }]) }, 'http://mac:7788');
  assert.equal(line, '- Picture: [a 1.png](http://mac:7788/api/uploads/4)\n- Picture: [b.png](http://mac:7788/api/uploads/5)');
  assert.equal(exportLine({ kind: 'picture', text: '' }), null);
});

// A follower whose clock and daemon are the test's.
function follower(fail?: (p: Part) => Error | null) {
  const posts: Part[] = [], order: string[] = [];
  const f = new Follower({
    post: async (p) => { const e = fail?.(p); if (e) throw e; posts.push(p); order.push(p.end ? `end${p.seq}` : `post${p.seq}`); },
    drain: async () => { order.push('drain'); },
    every: 1, sleep: () => new Promise((r) => setTimeout(r, 1)),
  });
  return { f, posts, order };
}

test('follower: sends the newest text only, the log first, and an end after the finished message', async () => {
  const { f, posts, order } = follower();
  f.partial('text', 'On');
  f.partial('text', 'Once');
  f.partial('text', 'Once upon');
  f.partial('text', 'Once upon'); // unchanged: nothing to send
  await f.idle();
  assert.equal(order[0], 'drain'); // the log is up to date before a message's first text
  assert.equal(posts.at(-1)!.text, 'Once upon');
  assert.ok(posts.length <= 2, 'in-between states are skipped');
  assert.ok(posts.every((p) => p.seq === 1 && !p.end));
  f.said();
  await f.idle();
  assert.deepEqual(order.slice(-2), ['drain', 'end1']); // the finished message reaches the log before the end
  f.said(); // nothing open: nothing sent
  f.partial('text', 'Next');
  await f.idle();
  assert.deepEqual(posts.at(-1), { seq: 2, text: 'Next', thinking: false });
  f.stop();
  await f.idle();
  assert.deepEqual(posts.at(-1), { seq: 2, end: true });
});

test('follower: reasoning is a flag, and stop clears it', async () => {
  const { f, posts } = follower();
  f.partial('thinking', 'weighing it');
  f.partial('thinking', 'weighing it up'); // still reasoning: no new post
  await f.idle();
  assert.deepEqual(posts, [{ seq: 0, text: '', thinking: true }]);
  f.partial('thinking', '');
  await f.idle();
  assert.deepEqual(posts.at(-1), { seq: 0, text: '', thinking: false });
  f.partial('thinking', '…');
  await f.idle();
  f.stop();
  await f.idle();
  assert.deepEqual(posts.at(-1), { seq: 0, text: '', thinking: false });
  f.partial('text', 'x'.repeat(30000));
  await f.idle();
  assert.equal(posts.at(-1)!.text!.length, 20000);
});

test('follower: an older daemon (404) is asked once and no more', async () => {
  let asked = 0;
  const { f, posts } = follower(() => { asked++; return new Error('POST /api/tasks/1/partial: 404 {"error":"not found"}'); });
  f.partial('text', 'a');
  await f.idle();
  f.partial('text', 'ab');
  f.said();
  await f.idle();
  assert.equal(asked, 1);
  assert.equal(f.dead, true);
  assert.deepEqual(posts, []);
  // A passing failure (the daemon restarting) does not switch it off.
  let down = true;
  const g = follower(() => (down ? new Error('fetch failed') : null));
  g.f.partial('text', 'a');
  await g.f.idle();
  down = false;
  g.f.partial('text', 'ab');
  await g.f.idle();
  assert.equal(g.f.dead, false);
  assert.equal(g.posts.at(-1)!.text, 'ab');
});

test('live text: shown until the finished message is in the log, never both', () => {
  const store = new Store(':memory:');
  const tasks = new Tasks(store.db);
  const t = tasks.create({ repo: '', repoMode: 'none', prompt: 'a story', taskClass: 'feature' }, 100);
  const live = new LiveText(store.db);
  const v0 = live.read(t.id);
  assert.deepEqual({ ...v0, v: '' }, { v: '', seq: 0, text: '', thinking: false, base: 0, last: 0 });
  tasks.addEvent(t.id, 'tool', '$ ls', 101);
  const last = Number((tasks.events(t.id) as any[]).at(-1).id);
  live.post(t.id, { seq: 1, text: 'Once', thinking: false }, 102);
  const v1 = live.read(t.id);
  assert.notEqual(v1.v, v0.v);
  assert.deepEqual({ ...v1, v: '' }, { v: '', seq: 1, text: 'Once', thinking: false, base: last, last });
  live.post(t.id, { seq: 1, text: 'Once', thinking: false }, 103); // the same again changes nothing
  assert.equal(live.read(t.id).v, v1.v);
  tasks.addEvent(t.id, 'tool', '$ pwd', 104); // not the message: the text stays, and keeps its place
  live.post(t.id, { seq: 1, text: 'Once upon a time', thinking: false }, 105);
  const v2 = live.read(t.id);
  assert.equal(v2.text, 'Once upon a time');
  assert.equal(v2.base, last);
  assert.equal(v2.last, last + 1);
  // The finished message lands: the growing copy is gone on the very next read, before the worker says so.
  tasks.addEvent(t.id, 'text', 'Once upon a time, the end.', 106);
  const v3 = live.read(t.id);
  assert.equal(v3.text, '');
  assert.notEqual(v3.v, v2.v);
  live.post(t.id, { seq: 1, end: true }, 107);
  live.post(t.id, { seq: 1, text: 'late', thinking: false }, 107); // a straggler about a message that ended
  assert.equal(live.read(t.id).text, '');
  // The next message starts after the last one.
  live.post(t.id, { seq: 2, text: 'Second', thinking: false }, 108);
  const v4 = live.read(t.id);
  assert.equal(v4.text, 'Second');
  assert.equal(v4.base, v4.last);
  live.post(t.id, { seq: 1, text: 'older', thinking: false }, 109);
  assert.equal(live.read(t.id).text, 'Second');
  live.post(t.id, { seq: 2, end: true }, 110);
  assert.equal(live.read(t.id).text, '');
});

test('live text: reasoning flag, waiting, pruning, to-do lines do not count', async () => {
  const store = new Store(':memory:');
  const tasks = new Tasks(store.db);
  const t = tasks.create({ repo: '', repoMode: 'none', prompt: 'x', taskClass: 'feature' }, 100);
  const live = new LiveText(store.db);
  live.post(t.id, { seq: 0, text: '', thinking: true }, 100);
  assert.equal(live.read(t.id).thinking, true);
  live.post(t.id, { seq: 0, text: '', thinking: false }, 101);
  assert.deepEqual([live.read(t.id).thinking, live.read(t.id).text], [false, '']);
  // A waiting reader is woken by the next post.
  const before = live.read(t.id).v;
  let woke = false;
  const w = live.wait(t.id, 5000, () => {}).then(() => { woke = true; });
  live.post(t.id, { seq: 1, text: 'hi', thinking: false }, 102);
  await w;
  assert.equal(woke, true);
  assert.notEqual(live.read(t.id).v, before);
  // And gives up on its own, or when the reader goes away.
  const t0 = Date.now();
  await live.wait(t.id, 20, () => {});
  assert.ok(Date.now() - t0 < 2000);
  await live.wait(t.id, 5000, (stop) => setTimeout(stop, 5));
  assert.ok(Date.now() - t0 < 2000);
  tasks.addEvent(t.id, 'todo', '[]', 103);
  assert.equal(live.read(t.id).last, 0);
  live.prune(102 + 100);
  assert.equal(live.read(t.id).text, 'hi');
  live.prune(102 + 901); // its worker went quiet
  assert.equal(live.read(t.id).text, '');
  live.post(t.id, { seq: 2, text: 'x'.repeat(30000), thinking: false }, 104);
  assert.equal(live.read(t.id).text.length, 20000);
  live.post(t.id, { seq: 2, end: true }, 105);
  live.clear(t.id); // the task stopped; a later run may count its messages from the start again
  live.post(t.id, { seq: 1, text: 'again', thinking: false }, 106);
  assert.equal(live.read(t.id).text, 'again');
});

const png = (dir: string, name: string, bytes = 20, ageMs = 5000) => {
  const p = join(dir, name);
  writeFileSync(p, Buffer.alloc(bytes, 1));
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(p, at, at);
  return p;
};

test('outbox: a picture shows once, again when saved anew, within the limits', () => {
  const dir = tmp();
  try {
    const box = new Outbox(join(dir, 'out'));
    assert.ok(existsSync(box.dir));
    assert.deepEqual(box.fresh(), { pics: [], notes: [] });
    png(box.dir, 'b.png'); png(box.dir, 'a.JPG'); png(box.dir, 'notes.txt'); png(box.dir, '.hidden.png'); png(box.dir, 'empty.png', 0);
    png(box.dir, 'writing.png', 20, 0); // still being written: wait for it
    mkdirSync(join(box.dir, 'folder.png'));
    let f = box.fresh();
    assert.deepEqual(f.pics.map((p) => p.name), ['a.JPG', 'b.png']);
    assert.deepEqual(box.fresh(true).pics.map((p) => p.name), ['a.JPG', 'b.png', 'writing.png']); // the turn is over: take it
    box.mark(f.pics, true);
    assert.deepEqual(box.fresh().pics, []);
    // Remembered across a worker restart.
    assert.deepEqual(new Outbox(box.dir).fresh().pics, []);
    png(box.dir, 'a.JPG', 31); // saved again with new content
    assert.deepEqual(new Outbox(box.dir).fresh().pics.map((p) => p.name), ['a.JPG']);
    // Too big, and too many.
    png(box.dir, 'huge.png', MAX_PIC_BYTES + 1);
    for (let i = 0; i < MAX_PICS; i++) png(box.dir, `n${String(i).padStart(2, '0')}.png`);
    f = box.fresh(true);
    assert.equal(f.pics.length, MAX_PICS - 2); // two were shown this turn already
    assert.ok(f.notes.some((n) => /huge\.png is over 10 MB/.test(n)));
    assert.ok(f.notes.some((n) => /more than 10 pictures/.test(n)));
    box.mark(f.pics, true);
    png(box.dir, 'late.png');
    assert.deepEqual(box.fresh(true), { pics: [], notes: [] }); // said once a turn
    box.turn();
    png(box.dir, 'next.png');
    assert.deepEqual(box.fresh(true).pics.map((p) => p.name), ['next.png']);
    assert.equal(picMime('x.JPEG'), 'image/jpeg');
    assert.equal(picMime('x.bin'), 'application/octet-stream');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('outbox: pictures go up and into the conversation once; a failed one is said and skipped', async () => {
  const dir = tmp();
  try {
    const box = new Outbox(dir);
    png(dir, 'a.png'); png(dir, 'bad.png'); png(dir, 'c.png');
    const notes: string[] = [], posted: number[][] = [];
    let id = 10;
    const d = {
      all: true, shrink: async (p: any) => ({ path: p.path, mime: 'image/png' }),
      upload: async (_path: string, name: string) => { if (name === 'bad.png') throw new Error('the daemon answered 413'); return { id: id++, name, mime: 'image/png', size: 20 }; },
      post: async (ids: number[]) => { posted.push(ids); }, note: (x: string) => { notes.push(x); },
    };
    assert.equal(await showPictures(box, d), 2);
    assert.deepEqual(posted, [[10, 11]]);
    assert.deepEqual(notes, ["couldn't show bad.png: the daemon answered 413"]);
    assert.equal(await showPictures(box, d), 0);
    assert.equal(posted.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('screenshot requests: a full path to a file, nothing else', () => {
  const dir = tmp();
  try {
    const page = join(dir, 'page.html');
    writeFileSync(page, '<h1>hi</h1>');
    assert.deepEqual(parseShot(`${page}\n`), { target: page, size: null, error: '' });
    assert.deepEqual(parseShot(`  ${page}  \n\n1280x2000\n`), { target: page, size: '1280x2000', error: '' });
    assert.deepEqual(parseShot(`file://${page}`), { target: page, size: null, error: '' });
    assert.match(parseShot('').error, /empty/);
    assert.match(parseShot('http://localhost:3000/').error, /only files/);
    assert.match(parseShot('page.html').error, /full path/);
    assert.match(parseShot(join(dir, 'nope.html')).error, /no file at/);
    const box = new Outbox(join(dir, 'out'));
    png(box.dir, 'after.shot'); writeFileSync(join(box.dir, 'after.shot'), page); utimesSync(join(box.dir, 'after.shot'), 1, 1);
    const r = box.requests();
    assert.deepEqual(r.map((x) => [x.name, x.target, x.error]), [['after', page, '']]);
    for (let i = 0; i < MAX_SHOTS; i++) { writeFileSync(join(box.dir, `s${i}.shot`), page); utimesSync(join(box.dir, `s${i}.shot`), 1, 1); }
    rmSync(join(box.dir, 'after.shot'));
    const more = box.requests();
    assert.equal(more.filter((x) => !x.error).length, MAX_SHOTS - 1);
    assert.match(more.at(-1)!.error, /only 6 pages/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('rules: where pictures go and how to look at visual work', () => {
  const r = showRules('/o/7', '/sb', '/usr/bin/node');
  assert.match(r, /save it as a PNG or JPEG in \/o\/7 /);
  assert.match(r, /\/o\/7\/after\.shot/);
  assert.match(r, /"\/usr\/bin\/node" "\/sb\/bin\/sb-shot\.mjs" http:\/\/localhost:PORT\//);
  assert.match(r, /Never open a visible browser window/);
  assert.match(r, /If nothing visual changed, skip all of this/);
});

test('claude: partial messages are asked for, followed and timed; the outbox is writable in the sandbox', () => {
  const base = { cwd: '/w', prompt: 'x', model: 'm', billing: 'subscription' as const, timeoutMs: 1, onEvent: () => {}, approve: async () => true };
  assert.ok(!claudeArgs(base).includes('--include-partial-messages'));
  const a = claudeArgs({ ...base, onPartial: () => {}, writeDirs: ['/o/7'], addDirs: ['/o/7'] });
  assert.ok(a.includes('--include-partial-messages'));
  const settings = JSON.parse(a[a.indexOf('--settings') + 1]);
  assert.deepEqual(settings.sandbox, { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, filesystem: { allowWrite: ['/o/7'] } });
  assert.equal(a[a.indexOf('--add-dir') + 1], '/o/7');
  assert.deepEqual(JSON.parse(claudeArgs(base)[claudeArgs(base).indexOf('--settings') + 1]), { sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true } });

  const seen: [string, string][] = [];
  let clock = 1000;
  const p = claudePartials({ onPartial: (k, x) => { seen.push([k, x]); } }, () => clock);
  const ev = (event: any, parent: string | null = null) => p.event({ type: 'stream_event', event, parent_tool_use_id: parent });
  ev({ type: 'message_start' });
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me' } });
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'abc' } });
  clock += 12400;
  ev({ type: 'content_block_stop', index: 0 });
  ev({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Once' } });
  ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' upon' } }, 'toolu_1'); // a subagent's: not ours
  ev({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: ' more' } });
  ev({ type: 'content_block_stop', index: 1 });
  ev({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', name: 'Bash' } });
  ev({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{' } });
  ev({ type: 'content_block_stop', index: 2 });
  assert.deepEqual(seen, [['thinking', '…'], ['thinking', 'Let me'], ['thinking', ''], ['text', 'Once'], ['text', 'Once more']]);
  assert.equal(p.secs(), 12.4);
  assert.equal(p.secs(), 0);
});

test('codex: a reasoning item becomes a line when it says something or took a while; the outbox is a writable root', () => {
  assert.equal(codexReasoning({ type: 'reasoning', summary: ['**Plan**', ' '], content: ['raw'], startedAtMs: 1000, completedAtMs: 3400 }), withSecs('**Plan**', 2));
  assert.equal(codexReasoning({ type: 'reasoning', summary: [], content: ['raw a', 'raw b'] }, 1000, 4000), withSecs('raw a\n\nraw b', 3));
  assert.equal(codexReasoning({ type: 'reasoning', summary: [], content: [], startedAtMs: 1000, completedAtMs: 3400 }), null); // nothing to show
  assert.equal(codexReasoning({ type: 'reasoning', summary: [], content: [], startedAtMs: 1000, completedAtMs: 13400 }), withSecs('', 12));
  assert.equal(codexReasoning({ type: 'reasoning' }), null);
  assert.deepEqual(codexWritable(['/o/7']), { type: 'workspaceWrite', writableRoots: ['/o/7'], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false });
});

test('sb-shot: always headless, muted and on a throwaway profile', () => {
  assert.equal(parseArgs(['page.html']), null);
  assert.equal(parseArgs(['a', 'b', '--headed']), null);
  assert.equal(parseArgs(['a', 'b', '--size', 'big']), null);
  assert.deepEqual(parseArgs(['a.html', 'o.png']), { what: 'a.html', out: 'o.png', width: 1280, height: 800, wait: 1500, offline: false });
  assert.deepEqual(parseArgs(['--size', '390x844', 'http://localhost:3000/', 'o.png', '--wait', '300', '--offline']),
    { what: 'http://localhost:3000/', out: 'o.png', width: 390, height: 844, wait: 300, offline: true });
  const a = shotArgs({ out: '/o/a.png', profile: '/tmp/p', url: 'file:///x.html', width: 800, height: 600, wait: 1500, offline: false });
  for (const flag of ['--headless=new', '--mute-audio', '--user-data-dir=/tmp/p', '--window-size=800,600', '--screenshot=/o/a.png']) assert.ok(a.includes(flag), flag);
  assert.equal(a.at(-1), 'file:///x.html');
  assert.ok(!a.some((x) => x.startsWith('--proxy-server')));
  const off = shotArgs({ out: '/o/a.png', profile: '/tmp/p', url: 'file:///x.html', width: 800, height: 600, wait: 1500, offline: true });
  assert.ok(off.includes('--proxy-server=http://127.0.0.1:9') && off.includes('--proxy-bypass-list=<-loopback>'));
  assert.equal(target('http://localhost:3000/a'), 'http://localhost:3000/a');
  assert.equal(target('localhost:3000'), 'http://localhost:3000');
  assert.equal(target('site/index.html', '/w'), 'file:///w/site/index.html');
  // Only a browser of its own is looked for: an empty home and no SB_CHROME finds at most an installed app, never a profile.
  const dir = tmp();
  try {
    const fake = join(dir, 'chrome');
    writeFileSync(fake, '');
    assert.equal(findBrowser(dir, { SB_CHROME: fake }), fake);
    const found = findBrowser(dir, {});
    assert.ok(found === null || found.startsWith('/Applications/'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.match(readFileSync(new URL('../bin/sb-shot.mjs', import.meta.url), 'utf8'), /--headless=new/);
});
