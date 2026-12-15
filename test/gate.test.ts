import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mayPass, needsPresence, publicKey, signed, WINDOW_S } from '../src/features/gate.ts';

const pair = (curve = 'P-256') => generateKeyPairSync('ec', { namedCurve: curve });
const spki = (k: KeyObject) => k.export({ format: 'der', type: 'spki' }).toString('base64');

test('door: only what the app uses comes through', () => {
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/tasks'], ['GET', '/api/tasks/12/live'], ['GET', '/api/uploads/3'], ['POST', '/api/tasks'], ['POST', '/api/tasks/4/message'], ['POST', '/api/approvals/9/decide'],
    ['POST', '/api/questions/2/answer'], ['POST', '/api/automations/watchers/3/pause'], ['POST', '/api/devices'], ['GET', '/api/accounts/signin/01234567-89ab-cdef-0123-456789abcdef']]) assert.equal(mayPass(m, p), true, `${m} ${p}`);
  for (const [m, p] of [['GET', '/'], ['GET', '/index.html'], ['GET', '/web/control.js'], ['POST', '/api/worker/heartbeat'], ['POST', '/api/gate/devices'], ['GET', '/api/gate'], ['POST', '/api/gate/devices/x/remove'],
    ['POST', '/api/tasks/4/events'], ['POST', '/api/tasks/4/update'], ['POST', '/api/tasks/4/answer'], ['POST', '/api/approvals'], ['POST', '/api/questions'], ['POST', '/api/quota/claude'], ['GET', '/api/raw/codex'],
    ['POST', '/api/automations/checks/1/result'], ['POST', '/api/memory/learn'], ['GET', '/api/memory/for'], ['POST', '/api/accounts/signin/01234567-89ab-cdef-0123-456789abcdef/report'], ['DELETE', '/api/tasks/4'], ['PUT', '/api/tasks'],
    ['GET', '/api/tasks/4/live/x'], ['GET', '/api/state\n/x']]) assert.equal(mayPass(m, p), false, `${m} ${p}`);
});

test('door: only a saved command and a Mac\'s sign-in need Face ID', () => {
  const yes = (p: string, b: any = {}) => assert.ok(needsPresence(p, b), `${p} ${JSON.stringify(b)}`), no = (p: string, b: any = {}) => assert.equal(needsPresence(p, b), null, `${p} ${JSON.stringify(b)}`);
  yes('/api/accounts/signin', { host: 'mini' }); no('/api/accounts/signin/01234567-89ab-cdef-0123-456789abcdef/cancel');
  yes('/api/automations/watchers', { name: 'w', command: 'rm -rf x' }); yes('/api/automations/watchers/4', { cfg: { command: 'x' } });
  no('/api/automations/watchers', { name: 'w', url: 'https://x' }); no('/api/automations/watchers', { name: 'w', command: ' ' });
  no('/api/approvals/1/decide', { decision: 'allow' }); no('/api/tasks', { prompt: 'x', mode: 'bypass', command: 'x' }); no('/api/tasks/2/message', { text: 'x', mode: 'bypass' }); no('/api/tasks/2/mode', { mode: 'bypass' });
  no('/api/automations/chains', { steps: [{ prompt: 'b', mode: 'bypass' }] }); no('/api/automations/templates/2/run', { values: {} }); no('/api/multi/2/retry');
});

test('door: only a P-256 public key is taken', () => {
  assert.ok(publicKey(spki(pair().publicKey)));
  assert.equal(publicKey(spki(pair('P-384').publicKey)), null);
  assert.equal(publicKey(spki(generateKeyPairSync('ed25519').publicKey)), null);
  assert.equal(publicKey('aGVsbG8='), null);
  assert.equal(publicKey(undefined), null);
});

// --- through a real daemon ------------------------------------------------------------
const PORT = 8700 + Math.floor(Math.random() * 200), DOOR = PORT + 300, TOKEN = 'test-token';
const IN = `http://127.0.0.1:${PORT}`, OUT = `http://127.0.0.1:${DOOR}`;
let proc: ChildProcess, dir: string;
const call = async (method: string, path: string, body?: any) => {
  const r = await fetch(IN + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const key = pair(), face = pair();
let id = '';
type Over = { time?: number; nonce?: string; url?: string; key?: KeyObject; face?: KeyObject; send?: any; method?: string; id?: string; headers?: Record<string, string> };
/** A request as the phone signs it; `over` spoils a piece after or before signing. */
async function door(method: string, url: string, body?: any, over: Over = {}) {
  const raw = body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const time = String(over.time ?? Math.floor(Date.now() / 1000)), nonce = over.nonce ?? randomBytes(18).toString('base64url'), hash = createHash('sha256').update(raw).digest('hex');
  const text = signed({ id: over.id ?? id, method, url, time, nonce, hash });
  const headers: Record<string, string> = { 'x-sb-device': over.id ?? id, 'x-sb-time': time, 'x-sb-nonce': nonce, 'x-sb-body': hash, 'x-sb-sig': sign('sha256', Buffer.from(text), over.key ?? key.privateKey).toString('base64'),
    ...(over.face ? { 'x-sb-presence': sign('sha256', Buffer.from(text), over.face).toString('base64') } : {}), ...(raw.length ? { 'content-type': 'application/json' } : {}), ...over.headers };
  const m = over.method ?? method, send = over.send ?? raw;
  const r = await fetch(OUT + (over.url ?? url), { method: m, headers, body: m === 'GET' ? undefined : send });
  const t = await r.text();
  let j: any = null; try { j = JSON.parse(t); } catch {}
  return { status: r.status, body: j, text: t, headers: r.headers };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-gate-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '', SB_GATE_PORT: String(DOOR), SB_GATE_URL: 'https://door.example:8443/' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 80; i++) { try { await fetch(OUT); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  await new Promise((r) => setTimeout(r, 1100)); // nothing signed in the second it started counts
  const r = await call('POST', '/api/gate/devices', { key: spki(key.publicKey), presence: spki(face.publicKey), name: 'Test phone' });
  assert.equal(r.status, 200); id = r.body.id;
  assert.equal(r.body.url, 'https://door.example:8443');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('door: a stranger gets nothing, with or without the shared token', async () => {
  for (const [m, p] of [['GET', '/'], ['GET', '/api/state'], ['GET', '/api/tasks'], ['POST', '/api/tasks'], ['POST', '/api/gate/devices'], ['GET', '/api/gate']]) {
    for (const headers of [{}, { 'x-sb-token': TOKEN }] as Record<string, string>[]) {
      const r = await fetch(OUT + p, { method: m, headers });
      assert.equal(r.status, 404); assert.equal(await r.text(), ''); // the same for everything
    }
  }
  const other = pair();
  assert.equal((await door('GET', '/api/tasks', null, { key: other.privateKey })).status, 404); // somebody else's key under this phone's id
  assert.equal((await door('GET', '/api/tasks', null, { id: 'A'.repeat(32) })).status, 404);
});

test('door: a signature is good once, for one request, for two minutes', async () => {
  const ok = await door('GET', '/api/tasks?limit=5');
  assert.equal(ok.status, 200); assert.ok(Array.isArray(ok.body.tasks)); assert.equal(ok.headers.get('cache-control'), 'no-store');
  const nonce = randomBytes(18).toString('base64url');
  assert.equal((await door('GET', '/api/state', null, { nonce })).status, 200);
  assert.equal((await door('GET', '/api/state', null, { nonce })).status, 404); // again
  assert.equal((await door('GET', '/api/state', null, { url: '/api/tasks' })).status, 404); // another path
  assert.equal((await door('GET', '/api/tasks?limit=5', null, { url: '/api/tasks?limit=6' })).status, 404); // another query
  assert.equal((await door('GET', '/api/tasks', null, { method: 'POST' })).status, 404); // another method
  assert.equal((await door('POST', '/api/tasks', { prompt: 'a', repo: 'none' }, { send: JSON.stringify({ prompt: 'b', repo: 'none' }) })).status, 400); // another body
  const now = Math.floor(Date.now() / 1000);
  for (const time of [now - WINDOW_S - 5, now + WINDOW_S + 5]) { const r = await door('GET', '/api/state', null, { time }); assert.equal(r.status, 425); assert.ok(Math.abs(r.body.now - now) < 5); }
  assert.equal((await call('GET', '/api/tasks')).body.tasks.length, 0); // none of it did anything
});

test('door: the app works through it, and nothing else does', async () => {
  const t = await door('POST', '/api/tasks', { prompt: 'hello', repo: 'none', vendor: 'codex' });
  assert.equal(t.status, 200); const n = t.body.id ?? t.body.task.id;
  assert.equal((await door('GET', `/api/tasks/${n}?after=0`)).body.task.prompt, 'hello');
  const state = await door('GET', '/api/state');
  assert.equal(state.headers.get('content-encoding'), 'gzip'); assert.ok(state.body); // packed, for a phone plan
  const file = randomBytes(300_000);
  const up = await door('POST', '/api/uploads?name=a.bin', file, { headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(up.status, 200);
  assert.equal((await door('GET', `/api/uploads/${up.body.id}`)).status, 200);
  for (const [m, p] of [['POST', '/api/worker/heartbeat'], ['POST', '/api/gate/devices'], ['POST', `/api/tasks/${n}/update`], ['GET', '/api/raw/codex'], ['GET', '/']]) assert.equal((await door(m, p, m === 'POST' ? {} : null)).status, 403, p);
  assert.equal((await door('GET', '/api/tasks/../raw/codex', null)).status, 404); // fetch tidies the path, so it isn't what was signed
  assert.equal((await door('POST', '/api/tasks', Buffer.alloc(27 * 1024 * 1024, 32)).catch(() => ({ status: 413 }))).status, 413);
});

test('door: starting an agent in any mode, and messaging it, takes no Face ID', async () => {
  const body = { repo: 'none', vendor: 'codex' };
  assert.equal((await door('POST', '/api/tasks', { ...body, prompt: 'run free', mode: 'bypass' })).body.mode, 'bypass');
  const t = (await door('POST', '/api/tasks', { ...body, prompt: 'ssh into the mini and look at the load', mode: 'smart' })).body;
  assert.equal(t.mode, 'bypass'); assert.equal(t.modeAuto, true);
  const u = (await door('POST', '/api/tasks', { ...body, prompt: 'hi', mode: 'smart' })).body;
  assert.equal(u.mode, 'auto');
  assert.equal((await door('POST', `/api/tasks/${u.id}/message`, { text: 'now ssh into the mini and restart it', how: 'queue' })).body.task.mode, 'bypass');
});

test('door: a command that will run on a Mac is saved only with Face ID', async () => {
  const body = { name: 'disk', kind: 'command', command: 'df -h', every: 60 };
  const no = await door('POST', '/api/automations/watchers', body);
  assert.equal(no.status, 403); assert.match(no.body.presence, /command/);
  assert.equal((await door('POST', '/api/automations/watchers', body, { face: key.privateKey })).status, 403); // the everyday key won't do
  assert.notEqual((await door('POST', '/api/automations/watchers', body, { face: face.privateKey })).status, 403);
});

test('door: a dictation goes through it, and comes back as it was when no model can be asked', async () => {
  assert.ok((await door('GET', '/api/dictate/names')).body.names.includes('Switchboard'));
  const r = await door('POST', '/api/dictate', { text: 'x'.repeat(9000) }); // too long to be put right: all of it comes back
  assert.equal(r.status, 200); assert.equal(r.body.fixed, false); assert.equal(r.body.text.length, 9000);
  assert.equal((await door('POST', '/api/dictate', { text: ' ' })).status, 400);
});

test('daemon: the default mode is picked per request, a mode picked by hand stays', async () => {
  const make = async (b: any) => (await call('POST', '/api/tasks', { repo: 'none', vendor: 'codex', ...b })).body;
  assert.deepEqual((await call('GET', `/api/route?mode=1&task=${encodeURIComponent('brew install ffmpeg')}`)).body, { mode: 'bypass', why: 'it installs software' });
  assert.equal((await make({ prompt: 'brew install ffmpeg' })).mode, 'auto'); // no mode named, as from the share sheet
  for (const mode of ['ask', 'auto', 'plan']) {
    const t = await make({ prompt: 'brew install ffmpeg', mode });
    assert.equal(t.mode, mode); assert.equal(t.modeAuto, false);
    assert.equal((await call('POST', `/api/tasks/${t.id}/message`, { text: 'brew install jq' })).body.task.mode, mode);
  }
  const t = await make({ prompt: 'brew install ffmpeg', mode: 'smart' });
  assert.equal(t.mode, 'bypass');
  assert.match((await call('GET', `/api/tasks/${t.id}`)).body.events.map((e: any) => e.text).join('\n'), /bypass mode because it installs software/);
  // Taken back by hand: it stays there.
  assert.equal((await call('POST', `/api/tasks/${t.id}/mode`, { mode: 'auto' })).body.modeAuto, false);
  assert.equal((await call('POST', `/api/tasks/${t.id}/message`, { text: 'brew install jq' })).body.task.mode, 'auto');
  // A plan that gets the go-ahead goes by what was asked for.
  const p = await make({ prompt: 'brew install ffmpeg', mode: 'plan' });
  assert.equal((await call('POST', `/api/tasks/${p.id}/message`, { text: 'Go ahead with the plan.', mode: 'smart' })).body.task.mode, 'bypass');
});

test('door: bytes that are no request, and a request that never ends, go nowhere', async () => {
  const raw = (s: string) => new Promise<string>((resolve) => { let got = ''; const c = connect(DOOR, '127.0.0.1', () => c.write(s)); c.on('data', (d) => (got += d)); c.on('close', () => resolve(got)); c.on('error', () => resolve(got)); setTimeout(() => c.destroy(), 1500); });
  assert.doesNotMatch(await raw('\x16\x03\x01garbage\r\n\r\n'), / 200 /);
  assert.match(await raw('GET http://127.0.0.1/api/state HTTP/1.1\r\nhost: x\r\n\r\n'), /^HTTP\/1\.1 404/);
  assert.match(await raw('POST /api/tasks HTTP/1.1\r\nhost: x\r\ncontent-length: 99999999\r\n\r\n'), /^HTTP\/1\.1 404/); // refused before the body is read
  assert.equal((await door('GET', '/api/state')).status, 200);
});

test('door: a phone that was removed is out, and its key stays out', async () => {
  const token = 'ab'.repeat(32), pushed = async () => (await call('GET', '/api/devices')).body.devices.length;
  assert.equal((await door('POST', '/api/devices', { token, platform: 'ios', env: 'development', name: 'x' })).status, 200);
  assert.equal(await pushed(), 1);
  const list = (await call('GET', '/api/gate')).body;
  assert.equal(list.devices.length, 1); assert.equal(list.devices[0].presence, true); assert.ok(list.devices[0].seenAt);
  assert.equal((await call('POST', `/api/gate/devices/${id}/remove`, {})).body.ok, true);
  assert.equal(await pushed(), 0); // and it hears nothing more
  const r = await door('GET', '/api/state');
  assert.equal(r.status, 410); assert.equal(r.body.removed, true);
  assert.equal((await call('POST', '/api/gate/devices', { key: spki(key.publicKey), name: 'x' })).status, 410);
  assert.equal((await call('GET', '/api/gate')).body.devices.length, 0);
  assert.equal((await fetch(`${IN}/api/gate`)).status, 401); // the list needs the token
  assert.equal((await fetch(`${IN}/api/gate/devices`, { method: 'POST', body: '{}' })).status, 401);
});
