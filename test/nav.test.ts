// The dashboard's addresses: the daemon answers each with the page, and web/nav.js turns the old # links into them.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runInNewContext } from 'node:vm';

const WEB = new URL('../web/', import.meta.url);
const PAGES = ['/', '/new', '/task/12', '/quota', '/automations', '/usage', '/memory', '/memory/sites/website', '/memory/sites%2Fwebsite', '/memory/a%20b'];

// --- web/nav.js, in a stand-in for the browser ---
function open(start: string) {
  const heard: Record<string, ((e: any) => void)[]> = {}, turns: string[] = [];
  const stack = [new URL(start, 'http://mini:7788')];
  let i = 0;
  const location = new Proxy({} as any, { get: (_t, k) => (stack[i] as any)[k] });
  const history = {
    pushState: (_s: any, _t: string, u: string) => { stack.splice(++i, 9, new URL(u, stack[i - 1])); },
    replaceState: (_s: any, _t: string, u: string) => { stack[i] = new URL(u, stack[i]); },
  };
  const fire = (e: any) => { for (const f of heard[e.type] ?? []) f(e); };
  const box: any = { location, history, Event: class { type: string; constructor(t: string) { this.type = t; } },
    addEventListener: (k: string, f: any) => { (heard[k] ??= []).push(f); }, dispatchEvent: fire };
  runInNewContext(readFileSync(new URL('nav.js', WEB), 'utf8'), box);
  const now = () => location.href.slice('http://mini:7788'.length);
  box.addEventListener('turn', () => turns.push(now()));
  return {
    nav: box.nav, now, turns, depth: () => stack.length,
    go: (n: number) => { i += n; fire({ type: 'popstate' }); },
    // An old link clicked or typed while the page is open: the browser adds the entry and says so.
    hash: (h: string) => { history.pushState(null, '', h); fire({ type: 'popstate' }); fire({ type: 'hashchange' }); },
    click: (href: string, more: any = {}, link: any = {}) => {
      const u = new URL(href, location.href);
      const a = { origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash, target: '', hasAttribute: () => false, ...link };
      const e = { type: 'click', button: 0, defaultPrevented: false, target: { closest: () => a }, preventDefault() { e.defaultPrevented = true; }, ...more };
      fire(e);
      return e.defaultPrevented;
    },
  };
}

test('addresses: an old # link opens at its real address', () => {
  for (const [old, now] of [
    ['/#new', '/new'], ['/#task/12', '/task/12'], ['/#quota', '/quota'], ['/#automations', '/automations'], ['/#usage', '/usage'], ['/#memory', '/memory'],
    ['/#memory/sites%2Fwebsite', '/memory/sites/website'], ['/#memory/a%20b', '/memory/a%20b'], ['/#memory/%zz', '/memory'],
    ['/quota#task/3', '/task/3'], ['/index.html#quota', '/quota'], ['/#', '/'], ['/index.html', '/'], ['/quota/', '/quota'],
  ]) {
    const b = open(old);
    assert.equal(b.now(), now, old);
    assert.equal(b.depth(), 1, `${old} leaves no entry of its own to go back to`);
  }
});

test('addresses: a pairing code stays behind its #, and so does anything unknown', () => {
  assert.equal(open('/#pair=ABCD-EFGH').now(), '/#pair=ABCD-EFGH');
  assert.equal(open('/index.html#pair=ABCD-EFGH').now(), '/#pair=ABCD-EFGH');
  assert.equal(open('/#something').now(), '/#something');
  assert.equal(open('/#task/x').now(), '/#task/x');
  for (const p of PAGES) assert.equal(open(p).now(), p, 'a real address is left as it is');
});

test('addresses: going somewhere, Back and Forward, and an old link while it is open', () => {
  const b = open('/');
  b.nav.to('/quota');
  b.nav.to('/quota'); // already there: nothing happens, as with a # link
  b.nav.to(b.nav.memory('sites/website'));
  b.go(-1); b.go(-1); b.go(1);
  assert.deepEqual(b.turns, ['/quota', '/memory/sites/website', '/quota', '/', '/quota']);
  b.hash('#task/7');
  assert.equal(b.now(), '/task/7');
  assert.equal(b.turns.length, 6, 'said once');
  b.go(-1);
  assert.equal(b.now(), '/quota');
});

test('addresses: a click stays in the page, unless it is meant for the browser', () => {
  const b = open('/');
  assert.equal(b.click('/task/12'), true);
  assert.equal(b.now(), '/task/12');
  assert.equal(b.click('/'), true);
  for (const k of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) assert.equal(b.click('/quota', { [k]: true }), false, k);
  assert.equal(b.click('/quota', { button: 1 }), false);
  assert.equal(b.click('/quota', {}, { target: '_blank' }), false);
  assert.equal(b.click('/quota', {}, { hasAttribute: (x: string) => x === 'download' }), false);
  assert.equal(b.click('https://example.com/quota'), false);
  assert.equal(b.click('/api/state'), false);
  assert.equal(b.now(), '/');
});

test('addresses: no page of the dashboard is linked with a #, and nothing is loaded from a relative address', () => {
  for (const f of readdirSync(WEB).filter((n) => /\.(js|html|webmanifest)$/.test(n))) {
    const src = readFileSync(new URL(f, WEB), 'utf8');
    for (const m of src.matchAll(/href=\\?["'](#[^"']*)/g)) assert.match(m[1], /^#(i-|mark$)/, `${f}: ${m[1]}`);
    if (f !== 'nav.js') assert.doesNotMatch(src, /hashchange|location\.hash\s*=[^=]/, f);
    for (const m of src.matchAll(/<(?:script|link|img)\b[^>]*?(?:src|href)="([^"$]+)"/g)) assert.match(m[1], /^\//, `${f}: ${m[1]}`);
  }
});

// --- the daemon ---
const PORT = 8790 + Math.floor(Math.random() * 100), URL_ = `http://127.0.0.1:${PORT}`;
let proc: ChildProcess, dir: string;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-nav-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: 'test-token', SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '', SB_GATE_PORT: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 300 && proc.exitCode === null; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('daemon: every page address is answered with the page, without a token', async () => {
  const page = readFileSync(new URL('index.html', WEB), 'utf8');
  for (const p of [...PAGES, '/index.html', '/quota/', '/task/12/', '/quota?x=1']) {
    const r = await fetch(URL_ + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type')!, /text\/html/, p);
    assert.equal(await r.text(), page, p);
  }
});

test('daemon: what is no page stays what it was', async () => {
  for (const p of ['/nope', '/task', '/task/x', '/task/12/x', '/newer', '/quota/x', '/web/nope.js', '/api/nope', '/join/ABCDEFGHIJKLMNOPQRST']) {
    const r = await fetch(URL_ + p, { headers: { 'x-sb-token': 'test-token' } });
    assert.ok(r.status === 404 || r.status === 403, `${p}: ${r.status}`);
    assert.doesNotMatch(await r.text(), /<html/, p);
  }
  assert.equal((await fetch(`${URL_}/api/tasks`)).status, 401);
  assert.equal((await fetch(`${URL_}/quota`, { method: 'POST' })).status, 401);
  assert.match((await fetch(`${URL_}/sw.js`)).headers.get('content-type')!, /javascript/);
  assert.match((await fetch(`${URL_}/web/nav.js`)).headers.get('content-type')!, /javascript/);
});
