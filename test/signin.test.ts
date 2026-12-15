import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSignIn, signInLink, failReason, okCode, signIn, sameAs, type SignInReport } from '../src/signin.ts';
import { accounts } from '../src/features/accounts.ts';

const CLAUDE = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?x=1\nPaste code here if prompted > ";
const CODEX = '\nWelcome to Codex [v\x1b[90m0.174.0\x1b[0m]\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mAB12-CD34E\x1b[0m\n\n\x1b[90mContinue only if you started this login\x1b[0m\n';

test('sign-in: the link and code are read from what each CLI prints', () => {
  assert.deepEqual(readSignIn('claude', CLAUDE), { url: 'https://claude.ai/oauth/authorize?x=1' });
  assert.deepEqual(readSignIn('codex', CODEX), { url: 'https://auth.openai.com/codex/device', userCode: 'AB12-CD34E' });
  // Half a link, or no code yet: not ready.
  assert.equal(readSignIn('claude', 'visit:\nhttps://claude.ai/oauth/auth'), null);
  assert.equal(readSignIn('codex', CODEX.slice(0, CODEX.indexOf('2. Enter'))), null);
});

test('sign-in: only the vendors\' own pages are ever shown as the link', () => {
  for (const u of ['http://claude.ai/x', 'https://claude.ai.evil.com/x', 'https://claude.ai@evil.com/', 'javascript:alert(1)', 'https://evil.com/claude.ai', '', null]) assert.equal(signInLink(u), null, String(u));
  assert.ok(signInLink('https://claude.ai/oauth/authorize?x=1'));
});

test('sign-in: a pasted code is one plain line, and a failure says why without links or codes', () => {
  assert.ok(okCode('abc123#def456'));
  for (const c of ['', 'abc', 'abc123\nrm -rf', 'abc 123 def', 5, null]) assert.ok(!okCode(c));
  assert.match(failReason(`${CLAUDE}Couldn't log in: That code wasn't accepted. Sign in again to get a new code.\n`), /^Couldn't log in: That code wasn't accepted/);
  assert.equal(failReason(CODEX), '');
});

// A stand-in for `claude`: the code "good-<email>" signs the folder in as that email.
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'sb-signin-')), bin = join(home, 'claude');
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'who'), 'me.main');
  writeFileSync(bin, `#!/bin/sh
D="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
case "$2" in
  status) if [ -f "$D/who" ]; then echo "{\\"loggedIn\\": true, \\"email\\": \\"$(cat "$D/who")\\", \\"orgId\\": \\"o\\"}"; else echo '{"loggedIn": false}'; exit 1; fi ;;
  logout) rm -f "$D/who" ;;
  login) echo "browser=$BROWSER" > "$HOME/ran"; printf 'visit:\\nhttps://claude.ai/oauth/authorize?x=1\\nPaste code here if prompted > '; read c
    case "$c" in good-*) printf %s "\${c#good-}" > "$D/who"; echo ok ;; *) echo "Couldn't log in: That code wasn't accepted."; exit 1 ;; esac ;;
esac
`);
  chmodSync(bin, 0o755);
  return { home, bin };
}
async function inHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const was = process.env.HOME, dir = process.env.CLAUDE_CONFIG_DIR;
  process.env.HOME = home; delete process.env.CLAUDE_CONFIG_DIR;
  try { return await fn(); } finally { process.env.HOME = was; if (dir !== undefined) process.env.CLAUDE_CONFIG_DIR = dir; }
}
const drive = (code: string | null) => {
  const seen: SignInReport[] = []; let given = false;
  return { seen, report: async (r: SignInReport) => { seen.push(r); if (r.state !== 'open' || given) return {}; given = true; return code === null ? { cancel: true } : { code }; } };
};

test('sign-in: a new account ends signed in, in its own folder, with no browser opened on the Mac', async () => {
  const { home, bin } = fakeHome(), folder = (n: string) => join(home, '.switchboard/accounts/claude', n);
  await inHome(home, async () => {
    const d = drive('good-other.x');
    assert.equal(await signIn({ id: 'a', vendor: 'claude', name: 'second' }, bin, d.report, { every: 20, limit: 15000 }), true);
    assert.equal(d.seen.at(-1)!.state, 'done');
    assert.equal(readFileSync(join(folder('second'), 'who'), 'utf8'), 'other.x');
    assert.equal(readFileSync(join(home, '.claude/who'), 'utf8'), 'me.main');
    assert.equal(readFileSync(join(home, 'ran'), 'utf8').trim(), 'browser=/usr/bin/true');

    // The same subscription again under another name is turned down and leaves nothing behind.
    const same = drive('good-me.main');
    assert.equal(await signIn({ id: 'b', vendor: 'claude', name: 'third' }, bin, same.report, { every: 20, limit: 15000 }), false);
    assert.match(same.seen.at(-1)!.message!, /same Claude account as "main"/);
    assert.ok(!existsSync(folder('third')));
    assert.equal(readFileSync(join(home, '.claude/who'), 'utf8'), 'me.main');

    // A wrong code, and a cancel.
    const wrong = drive('nope-nope');
    assert.equal(await signIn({ id: 'c', vendor: 'claude', name: 'third' }, bin, wrong.report, { every: 20, limit: 15000 }), false);
    assert.match(wrong.seen.at(-1)!.message!, /wasn't accepted/);
    const stop = drive(null);
    assert.equal(await signIn({ id: 'd', vendor: 'claude', name: 'third' }, bin, stop.report, { every: 20, limit: 15000 }), false);
    assert.equal(stop.seen.at(-1)!.message, 'Cancelled.');
    assert.ok(!existsSync(folder('third')));
    // Signing an account in again and giving up keeps the login it had.
    assert.equal(await signIn({ id: 'e', vendor: 'claude', name: 'second' }, bin, drive('nope-nope').report, { every: 20, limit: 15000 }), true);
    assert.ok(existsSync(join(folder('second'), 'who')));
  });
});

test('sign-in: an account whose CLI says nothing about who it is is not called a double', async () => {
  assert.equal(await sameAs('claude', 'second', 'claude', async () => null), null);
});

// The daemon's side, with two Macs checked in.
function daemon() {
  let t = 1000;
  const workers = [{ host: 'macbook', seenAt: t, vendors: ['claude', 'codex'], accounts: { claude: ['main'] } }, { host: 'mini', seenAt: t, vendors: ['claude', 'codex'], accounts: { claude: ['main', 'old'] } }];
  const ctx: any = { now: () => t, tasks: { workers: () => workers.map((w) => ({ ...w, seenAt: t })) }, json: async (r: any) => r.body ?? {}, send: (res: any, code: number, body: any) => { res.code = code; res.body = body; } };
  const call = async (method: string, path: string, body?: any) => {
    const res: any = {};
    try { assert.equal(await accounts.handle!(ctx, { method, body } as any, res, new URL(`http://x/api/accounts/signin${path}`)), true); } catch (e: any) { if (e.code !== 400) throw e; return { code: 400, body: { error: e.message } }; }
    return res;
  };
  return { call, beat: (host: string) => (accounts.onHeartbeat!(ctx, host, {}) as any)?.signIn, pass: (s: number) => { t += s; }, workers };
}

test('add account: a sign-in goes to the Mac picked, and the pasted code is handed over once', async () => {
  const d = daemon();
  const j = (await d.call('POST', '', { vendor: 'claude', name: ' Second ', host: 'macbook' })).body;
  assert.deepEqual([j.name, j.state, j.also], ['second', 'waiting', ['mini']]);
  assert.equal(d.beat('mini'), undefined);
  assert.deepEqual(d.beat('macbook'), { id: j.id, vendor: 'claude', name: 'second' });
  assert.equal(d.beat('macbook'), undefined); // once
  assert.equal((await d.call('POST', `/${j.id}/code`, { code: 'abc123#def' })).code, 400); // no link yet
  await d.call('POST', `/${j.id}/report`, { state: 'open', url: 'https://claude.ai/oauth/authorize?x=1' });
  assert.equal((await d.call('GET', `/${j.id}`)).body.url, 'https://claude.ai/oauth/authorize?x=1');
  const sent = (await d.call('POST', `/${j.id}/code`, { code: ' abc123#def ' })).body;
  assert.equal(sent.state, 'checking');
  assert.ok(!JSON.stringify(sent).includes('abc123'));
  assert.deepEqual((await d.call('POST', `/${j.id}/report`, { state: 'open' })).body, { code: 'abc123#def' });
  assert.deepEqual((await d.call('POST', `/${j.id}/report`, { state: 'checking' })).body, {});
  await d.call('POST', `/${j.id}/report`, { state: 'done' });
  const end = (await d.call('GET', `/${j.id}`)).body;
  assert.deepEqual([end.state, end.url], ['done', null]);
});

test('add account: bad requests, a foreign link, a cancel and a Mac gone quiet', async () => {
  const d = daemon();
  const no = async (b: any, why: RegExp) => { const r = await d.call('POST', '', b); assert.equal(r.code, 400); assert.match(r.body.error, why); };
  await no({ vendor: 'agy', name: 'x', host: 'mini' }, /only Claude and Codex/);
  await no({ vendor: 'claude', name: 'main', host: 'mini' }, /already have/);
  await no({ vendor: 'claude', name: '../x', host: 'mini' }, /letters, digits/);
  await no({ vendor: 'claude', name: 'x', host: 'other' }, /offline/);
  await no({ vendor: 'claude', name: 'old', host: 'mini' }, /already signed in/);

  const a = (await d.call('POST', '', { vendor: 'codex', name: 'second', host: 'mini' })).body;
  d.beat('mini');
  await d.call('POST', `/${a.id}/report`, { state: 'open', url: 'https://evil.com/', userCode: 'AB12-CD34E' });
  assert.deepEqual([(await d.call('GET', `/${a.id}`)).body.state, (await d.call('GET', `/${a.id}`)).body.url], ['waiting', null]);
  assert.equal((await d.call('POST', `/${a.id}/cancel`)).body.state, 'failed');
  assert.deepEqual((await d.call('POST', `/${a.id}/report`, { state: 'open' })).body, { cancel: true });

  const b = (await d.call('POST', '', { vendor: 'codex', name: 'second', host: 'mini' })).body;
  d.pass(200);
  assert.match((await d.call('GET', `/${b.id}`)).body.message, /didn't start/);
  assert.equal((await d.call('GET', '/00000000-0000-0000-0000-000000000000')).code, 404);
});
