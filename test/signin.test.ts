import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSignIn, signInLink, failReason, okCode, readToken, signIn, sameAs, type SignInReport } from '../src/signin.ts';
import { printOf, privateAddress, readLogin, Vault, type Login } from '../src/logins.ts';
import { accountEnv, sharedHere } from '../src/accounts.ts';
import { mayPass } from '../src/features/gate.ts';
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
  // The typed code echoed onto the error's line (as happens when the screen is drawn slowly) is no part of the reason.
  assert.equal(failReason("nope-nope\x1b[2K\x1b[38;5;211m✘\x1b[4GOAuth error: That code wasn't accepted.\r\n", 'nope-nope'), "OAuth error: That code wasn't accepted.");
});

// A stand-in for `claude`: the code "good-<who>" makes a token for that person, "dead-<who>" one Claude turns down.
const CLAUDE_BIN = `#!${process.execPath}
const fs = require('fs'), { join } = require('path'), [cmd, sub] = process.argv.slice(2), e = process.env;
const who = join(e.CLAUDE_CONFIG_DIR || join(e.HOME, '.claude'), 'who'), T = e.CLAUDE_CODE_OAUTH_TOKEN || '';
const say = (x) => console.log(JSON.stringify(x));
if (cmd === 'auth' && sub === 'status') {
  const w = T ? T.split('_')[1] : fs.existsSync(who) ? fs.readFileSync(who, 'utf8') : '';
  say(w ? { loggedIn: true, email: w, orgId: 'o' } : { loggedIn: false }); process.exit(w ? 0 : 1);
}
if (cmd === 'auth' && sub === 'logout') fs.rmSync(who, { force: true });
if (cmd === '-p') say(T.includes('_dead') ? { is_error: true, api_error_status: 401, result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.' } : { is_error: false, result: 'ok' });
if (cmd === 'setup-token') {
  if (!process.stdin.isTTY) process.exit(3);
  fs.writeFileSync(join(e.HOME, 'ran'), 'browser=' + e.BROWSER + ' token=' + T);
  const L = 'https://claude.ai/oauth/authorize?x=1';
  process.stdout.write('sign in:\\r\\n\\x1b]8;id=1;' + L + '\\x07' + L + '\\x1b]8;;\\x07\\r\\n\\r\\nPaste\\x1b[7Gcode here if prompted\\r\\n> ');
  process.stdin.setRawMode(true);
  let typed = '';
  process.stdin.on('data', (d) => {
    typed += d;
    if (!typed.endsWith('\\r')) return;
    const m = /^(good|dead)-(\\w+)\\r$/.exec(typed); typed = '';
    if (!m) return void process.stdout.write('\\x1b[2K\\x1b[38;5;211m✘\\x1b[4GOAuth error: That code wasn\\'t accepted. Sign in again to get a new code.\\x1b[39m\\r\\n\\r\\nPress\\x1b[8GEnter to\\x1b[17Gretry\\r\\n');
    process.stdout.write('\\x1b[32mYour OAuth token (valid for 1 year):\\x1b[39m\\r\\n\\r\\n\\x1b[33msk-ant-oat01-' + 'A'.repeat(60) + (m[1] === 'dead' ? '_dead' : '_') + m[2] + '\\x1b[39m\\r\\n\\r\\nStore this token securely.\\r\\n', () => process.exit(0));
  });
}
`;
function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'sb-signin-')), bin = join(home, 'claude');
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', 'who'), 'memain');
  writeFileSync(bin, CLAUDE_BIN);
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

test('sign-in: a Claude account is signed in once, and its login goes to this machine and to the daemon', async () => {
  const { home, bin } = fakeHome(), folder = (n: string) => join(home, '.switchboard/accounts/claude', n);
  await inHome(home, async () => {
    const given: Login[] = [], o = { every: 20, limit: 20000, share: async (l: Login) => { given.push(l); } };
    const d = drive('good-other');
    assert.equal(await signIn({ id: 'a', vendor: 'claude', name: 'second' }, bin, d.report, o), true);
    assert.equal(d.seen.at(-1)!.state, 'done');
    assert.equal(d.seen.find((x) => x.state === 'open')!.url, 'https://claude.ai/oauth/authorize?x=1');
    assert.ok(!JSON.stringify(d.seen).includes('sk-ant'), 'the login is not in what the screen is told');
    const kept = readLogin(folder('second'))!;
    assert.match(kept.token, /^sk-ant-oat01-A{60}_other$/);
    assert.deepEqual(given, [kept]);
    assert.equal(statSync(join(folder('second'), 'shared-login.json')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(home, '.claude/who'), 'utf8'), 'memain');
    assert.equal(readFileSync(join(home, 'ran'), 'utf8').trim(), 'browser=/usr/bin/true token=');
    assert.equal(accountEnv('claude', 'second').CLAUDE_CODE_OAUTH_TOKEN, kept.token);
    assert.deepEqual(Object.keys(sharedHere()), ['second']);

    // The same subscription again under another name is turned down and leaves nothing behind.
    const same = drive('good-memain');
    assert.equal(await signIn({ id: 'b', vendor: 'claude', name: 'third' }, bin, same.report, o), false);
    assert.match(same.seen.at(-1)!.message!, /same Claude account as "main"/);
    assert.ok(!existsSync(folder('third')));
    assert.equal(readFileSync(join(home, '.claude/who'), 'utf8'), 'memain');

    // A wrong code, a login Claude doesn't take, and a cancel.
    const wrong = drive('nope-nope');
    assert.equal(await signIn({ id: 'c', vendor: 'claude', name: 'third' }, bin, wrong.report, o), false);
    assert.match(wrong.seen.at(-1)!.message!, /^OAuth error: That code wasn't accepted/);
    const dead = drive('dead-x');
    assert.equal(await signIn({ id: 'd', vendor: 'claude', name: 'third' }, bin, dead.report, o), false);
    assert.match(dead.seen.at(-1)!.message!, /Failed to authenticate/);
    const stop = drive(null);
    assert.equal(await signIn({ id: 'e', vendor: 'claude', name: 'third' }, bin, stop.report, o), false);
    assert.equal(stop.seen.at(-1)!.message, 'Cancelled.');
    assert.ok(!existsSync(folder('third')));
    // Signing an account in again and giving up keeps the login it had.
    assert.equal(await signIn({ id: 'f', vendor: 'claude', name: 'second' }, bin, drive('nope-nope').report, o), false);
    assert.deepEqual(readLogin(folder('second')), kept);
    assert.equal(given.length, 1);

    // A machine already signed in to the account by itself keeps that login; the new one is for the others.
    mkdirSync(folder('own')); writeFileSync(join(folder('own'), 'who'), 'mine');
    assert.equal(await signIn({ id: 'g', vendor: 'claude', name: 'own' }, bin, drive('good-mine').report, o), true);
    assert.equal(given.length, 2);
    assert.equal(readLogin(folder('own')), null);
    assert.equal(readFileSync(join(folder('own'), 'who'), 'utf8'), 'mine');
  });
});

test('shared logins: a token is read once all of it has arrived, and never shown in an error', () => {
  const t = `sk-ant-oat01-${'a'.repeat(95)}`;
  assert.equal(readToken(`\x1b[33m${t}`), null);
  assert.equal(readToken(`\x1b[33m${t}\x1b[39m\r\n`), t);
  assert.ok(!failReason(`error: could not save ${t}\n`).includes('aaaa'));
});

test('shared logins: the daemon keeps the newest, and tells each machine what to take, delete or hand over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-vault-')), now = Math.floor(Date.now() / 1000), mk = (c: string, at = now) => ({ token: `sk-ant-oat01-${c.repeat(60)}`, at });
  const v = new Vault(dir), a = mk('a', now - 50), b = mk('b');
  const none = { set: {}, drop: [], want: [] };
  assert.ok(v.give('harvard', a));
  for (const [n, l] of [['main', a], ['../x', a], ['x', { token: 'hello', at: now }], ['x', mk('c', now - 365 * 86400)], ['harvard', mk('c', now - 99)]] as const) assert.ok(!v.give(n, l), n);
  assert.deepEqual(v.sync({}, [], now), { ...none, set: { harvard: a } });
  assert.deepEqual(v.sync({}, ['harvard'], now), none); // signed in there by itself
  assert.deepEqual(v.sync({ harvard: printOf(a) }, [], now), none);
  assert.deepEqual(v.sync({ harvard: printOf(b) }, [], now), { ...none, want: ['harvard'] }); // newer than the daemon's
  assert.ok(v.give('harvard', b));
  assert.deepEqual(v.sync({ harvard: printOf(a) }, [], now), { ...none, set: { harvard: b } });
  assert.deepEqual(v.sync({}, [], now + 365 * 86400), none); // ran out
  // It is all still there after a restart, in a file nobody else can read.
  assert.deepEqual(new Vault(dir).all, { harvard: b });
  assert.equal(statSync(join(dir, 'logins.json')).mode & 0o777, 0o600);
  // A daemon that lost its file asks for it; one that was told to forget it has the others delete it.
  assert.deepEqual(new Vault(mkdtempSync(join(tmpdir(), 'sb-vault-'))).sync({ harvard: printOf(b) }, [], now), { ...none, want: ['harvard'] });
  v.forget('harvard', printOf(a).print); // an older one
  assert.deepEqual(v.all, { harvard: b });
  v.forget('harvard', printOf(b).print);
  assert.deepEqual(v.sync({ harvard: printOf(b) }, [], now), { ...none, drop: ['harvard'] });
  assert.ok(!new Vault(dir).give('harvard', b));
});

test('shared logins: only over Tailscale and with the token, never through the door, and not in the heartbeat', async () => {
  for (const a of ['127.0.0.1', '::1', '100.101.212.102', '::ffff:100.64.0.9', 'fd7a:115c:a1e0::1']) assert.ok(privateAddress(a), a);
  for (const a of ['192.168.1.4', '100.1.2.3', '100.128.0.1', '8.8.8.8', '', undefined]) assert.ok(!privateAddress(a), String(a));
  assert.equal(mayPass('POST', '/api/accounts/logins'), false);
  const d = daemon(), was = process.env.SB_TOKEN, login = { token: `sk-ant-oat01-${'q'.repeat(60)}`, at: Math.floor(Date.now() / 1000) };
  d.at(login.at);
  try {
    delete process.env.SB_TOKEN;
    assert.equal((await d.logins({}, '127.0.0.1')).code, 403);
    process.env.SB_TOKEN = 't';
    assert.equal((await d.logins({}, '192.168.1.4')).code, 403);
    assert.deepEqual((await d.logins({ host: 'macbook', have: { harvard: printOf(login) }, give: { harvard: login } }, '127.0.0.1')).body, { set: {}, drop: [], want: [] });
    const beat = d.raw('mini', { vendors: ['claude'], accounts: { claude: ['main'] }, logins: {} });
    assert.deepEqual(beat, { logins: true });
    assert.deepEqual(d.raw('mini', { vendors: ['codex'], logins: {} }), {});
    // A worker with the claude CLI installed but main signed out still pulls shared logins from the vault.
    assert.deepEqual(d.raw('mini', { vendors: ['codex'], claudeCli: true, logins: {} }), { logins: true });
    assert.deepEqual(d.raw('mini', { vendors: ['claude'], accounts: { claude: ['main'] } }), {}); // an older worker
    assert.deepEqual((await d.logins({ host: 'mini', have: {}, own: [] }, '100.70.1.1')).body.set, { harvard: login });
    assert.deepEqual(d.raw('mini', { vendors: ['claude'], accounts: { claude: ['main', 'harvard'] }, logins: { harvard: printOf(login) } }), {});
    // It stops working on one machine: the others are told to delete it.
    assert.deepEqual((await d.logins({ host: 'mini', have: { harvard: printOf(login) }, dead: { harvard: printOf(login).print } }, '100.70.1.1')).body.drop, ['harvard']);
    assert.deepEqual((await d.logins({ host: 'cloud', have: { harvard: printOf(login) } }, '100.70.1.2')).body.drop, ['harvard']);
  } finally { if (was === undefined) delete process.env.SB_TOKEN; else process.env.SB_TOKEN = was; }
});

test('sign-in: an account whose CLI says nothing about who it is is not called a double', async () => {
  assert.equal(await sameAs('claude', 'second', 'claude', async () => null), null);
});

// The daemon's side, with two Macs checked in.
function daemon() {
  let t = 1000;
  const workers = [{ host: 'macbook', seenAt: t, vendors: ['claude', 'codex'], accounts: { claude: ['main'] } }, { host: 'mini', seenAt: t, vendors: ['claude', 'codex'], accounts: { claude: ['main', 'old'] } }];
  const ctx: any = { data: mkdtempSync(join(tmpdir(), 'sb-daemon-')), now: () => t, tasks: { workers: () => workers.map((w) => ({ ...w, seenAt: t })) }, json: async (r: any) => r.body ?? {}, send: (res: any, code: number, body: any) => { res.code = code; res.body = body; } };
  const call = async (method: string, path: string, body?: any) => {
    const res: any = {};
    try { assert.equal(await accounts.handle!(ctx, { method, body } as any, res, new URL(`http://x/api/accounts/signin${path}`)), true); } catch (e: any) { if (e.code !== 400) throw e; return { code: 400, body: { error: e.message } }; }
    return res;
  };
  accounts.init!(ctx);
  const raw = (host: string, body: any) => accounts.onHeartbeat!(ctx, host, body) as any;
  const logins = async (body: any, from: string) => { const res: any = {}; assert.equal(await accounts.handle!(ctx, { method: 'POST', body, socket: { remoteAddress: from } } as any, res, new URL('http://x/api/accounts/logins')), true); return res; };
  return { call, raw, logins, beat: (host: string) => raw(host, {})?.signIn, at: (s: number) => { t = s; }, pass: (s: number) => { t += s; }, workers };
}

test('add account: a sign-in goes to the Mac picked, and the pasted code is handed over once', async () => {
  const d = daemon();
  const j = (await d.call('POST', '', { vendor: 'claude', name: ' Second ', host: 'macbook' })).body;
  assert.deepEqual([j.name, j.state, j.shared, j.reach, j.also], ['second', 'waiting', true, ['macbook', 'mini'], []]);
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

  // Claude needs no Mac picked: one that lacks the account takes it. Codex is signed in on each.
  assert.equal((await d.call('POST', '', { vendor: 'claude', name: 'old' })).body.host, 'macbook');
  d.workers[0].accounts.claude.push('old');
  assert.match((await d.call('POST', '', { vendor: 'claude', name: 'old' })).body.error, /already signed in on macbook, mini/);
  assert.deepEqual((await d.call('POST', '', { vendor: 'codex', name: 'second', host: 'mini' })).body.also, ['macbook']);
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
