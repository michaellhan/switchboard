import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify, type KeyObject } from 'node:crypto';
import { createServer } from 'node:http2';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.ts';
import { Tasks, type Task } from '../src/tasks.ts';
import type { Ctx } from '../src/features/index.ts';
import {
  makeJwt, JwtCache, loadConfig, alertPayload, alertHeaders, statusNote, approvalNote, activityPayload, activityHeaders, activityState,
  stepOf, settled, push, pushFeature, setTransport, closeSessions, TEAM_ID, BUNDLE_ID, type Sent,
} from '../src/features/push.ts';

// A throwaway P-256 key in the same PKCS#8 PEM form as Apple's .p8 files.
const pair = () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { pem: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, publicKey };
};
const part = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
function checkJwt(token: string, publicKey: KeyObject) {
  const [h, c, sig] = token.split('.');
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'signature verifies');
  return { header: part(h), claims: part(c), sig: Buffer.from(sig, 'base64url') };
}

test('push: the provider token is an ES256 JWT Apple can verify', () => {
  const { pem, publicKey } = pair();
  const token = makeJwt({ key: pem, keyId: 'ABCDE12345', teamId: TEAM_ID }, 1_700_000_000);
  assert.equal(token.split('.').length, 3);
  assert.doesNotMatch(token, /[+/=]/, 'base64url, no padding');
  const { header, claims, sig } = checkJwt(token, publicKey);
  assert.deepEqual(header, { alg: 'ES256', kid: 'ABCDE12345' });
  assert.deepEqual(claims, { iss: TEAM_ID, iat: 1_700_000_000 });
  assert.equal(sig.length, 64, 'r||s, not DER');
  // Someone else's key does not verify it.
  const [h, c, s] = token.split('.');
  assert.equal(verify('sha256', Buffer.from(`${h}.${c}`), { key: pair().publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), false);
});

test('push: the token is reused for 50 minutes, then made again', () => {
  const { pem, publicKey } = pair();
  const c = { key: pem, keyId: 'ABCDE12345', teamId: TEAM_ID, bundleId: BUNDLE_ID };
  const cache = new JwtCache();
  const a = cache.get(c, 1000);
  assert.equal(cache.get(c, 1000 + 49 * 60), a);
  const b = cache.get(c, 1000 + 50 * 60);
  assert.notEqual(b, a);
  assert.equal(checkJwt(b, publicKey).claims.iat, 1000 + 50 * 60);
  // Another key id gets its own token at once.
  assert.equal(checkJwt(cache.get({ ...c, keyId: 'ZZZZZ99999' }, 1000 + 51 * 60), publicKey).header.kid, 'ZZZZZ99999');
  cache.drop();
  assert.notEqual(cache.get(c, 1000 + 52 * 60), b);
});

test('push: config comes from apns.p8 + apns.json, Apple\'s own file name, or the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-push-'));
  try {
    assert.equal(loadConfig(dir, {}).config, null);
    assert.match(loadConfig(dir, {}).why, /no Apple push key yet/);
    const { pem } = pair();
    writeFileSync(join(dir, 'apns.p8'), pem);
    assert.match(loadConfig(dir, {}).why, /Key ID/);
    writeFileSync(join(dir, 'apns.json'), JSON.stringify({ keyId: 'ABCDE12345' }));
    assert.deepEqual(loadConfig(dir, {}).config, { key: pem, keyId: 'ABCDE12345', teamId: '964VY7RPK4', bundleId: 'com.mhan.switchboard' });
    writeFileSync(join(dir, 'apns.json'), JSON.stringify({ keyId: 'ABCDE12345', teamId: 'TEAM000000', bundleId: 'com.example.app' }));
    assert.equal(loadConfig(dir, {}).config?.bundleId, 'com.example.app');
    assert.equal(loadConfig(dir, { SB_APNS_KEY_ID: 'ENVKEY0000', SB_APNS_TEAM_ID: 'ENVTEAM000', SB_APNS_BUNDLE_ID: 'com.env.app' }).config?.keyId, 'ENVKEY0000');
    writeFileSync(join(dir, 'apns.p8'), 'not a key');
    assert.match(loadConfig(dir, {}).why, /not a \.p8 key/);
    writeFileSync(join(dir, 'apns.json'), '{');
    assert.match(loadConfig(dir, {}).why, /not valid JSON/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const named = mkdtempSync(join(tmpdir(), 'sb-push-'));
  try {
    writeFileSync(join(named, 'AuthKey_QWERTY1234.p8'), pair().pem);
    assert.equal(loadConfig(named, {}).config?.keyId, 'QWERTY1234');
  } finally { rmSync(named, { recursive: true, force: true }); }
});

const task = (over: Partial<Task> = {}): Task => ({ id: 7, createdAt: 100, updatedAt: 200, repo: 'sites/website', repoMode: 'pick', prompt: 'Fix the header\nmore detail', taskClass: 'feature',
  vendorPin: null, modelPin: null, status: 'merged', host: null, vendor: 'codex', model: null, billing: null, branch: null, sessionId: null, attempts: 0, result: null, review: null, url: null,
  heartbeat: null, mode: 'ask', tools: [], sideSession: null, title: null, pinned: false, archived: false, attachments: [], usage: null, diffStat: null, ...over });

test('push: which statuses notify, and what they say', () => {
  for (const s of ['queued', 'running', 'testing', 'reviewing', 'merging', 'deploying', 'cancelled']) assert.equal(statusNote(task({ status: s as any })), null, s);
  assert.deepEqual(statusNote(task()), { title: 'Fix the header', body: 'Merged · sites/website', taskId: 7, data: { status: 'merged' }, ttl: 86400 });
  assert.equal(statusNote(task({ status: 'pr_open', repo: '' }))?.body, 'Opened a pull request');
  assert.equal(statusNote(task({ status: 'failed', result: 'tests failed: 3 of 40\nlong log' }))?.body, 'Failed. tests failed: 3 of 40');
  assert.equal(statusNote(task({ status: 'held', result: 'the worker restarted' }))?.body, 'On hold: needs you. the worker restarted');
  assert.equal(statusNote(task({ title: 'My name for it' }))?.title, 'My name for it');
  assert.equal(statusNote(task({ status: 'answered', repo: '', result: 'It is 42.\nBecause.' }))?.body, 'It is 42.');
  assert.equal(statusNote(task({ status: 'answered', repo: '' }))?.body, 'Answered');
  assert.ok((statusNote(task({ status: 'failed', result: 'x'.repeat(500) }))?.body.length ?? 999) < 130);
  // Finished with a message still waiting: it is about to run again, so nothing is over.
  assert.equal(settled(task(), 0), true);
  assert.equal(settled(task(), 1), false);
  assert.equal(settled(task({ status: 'held' }), 0), true);
  assert.equal(settled(task({ status: 'running' }), 0), false);
});

test('push: alert payloads and headers', () => {
  const n = approvalNote({ id: 31, taskId: 7, summary: 'Bash: curl https://example.com' }, task({ status: 'running', vendor: 'claude' }));
  assert.deepEqual(alertPayload(n), {
    approval: 31, task: 7,
    aps: { alert: { title: 'Claude needs your OK', body: 'Bash: curl https://example.com', subtitle: 'Fix the header' }, sound: 'default', category: 'APPROVAL', 'thread-id': 'task-7' },
  });
  assert.deepEqual(alertHeaders({ bundleId: BUNDLE_ID }, n, 1000), { 'apns-topic': 'com.mhan.switchboard', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': '2800', 'apns-collapse-id': 'task-7' });
  assert.equal(approvalNote({ id: 1, taskId: 7, summary: '' }, task({ vendor: 'ollama' })).title, 'An agent needs your OK');
  // A finished task collapses onto the approval before it: one notification per task.
  const done = statusNote(task())!;
  assert.equal(alertHeaders({ bundleId: BUNDLE_ID }, done, 0)['apns-collapse-id'], 'task-7');
  assert.equal(alertPayload(done).aps.category, undefined);
  assert.equal(alertPayload(done).status, 'merged');
  // No task: no thread, no collapse id unless one is given.
  const plain = { title: 'Hello', body: 'There' };
  assert.deepEqual(alertPayload(plain), { aps: { alert: { title: 'Hello', body: 'There' }, sound: 'default' } });
  assert.equal(alertPayload({ ...plain, badge: 0 }).aps.badge, 0);
  assert.equal(alertPayload({ ...plain, badge: 3 }).aps.badge, 3);
  assert.equal('apns-collapse-id' in alertHeaders({ bundleId: BUNDLE_ID }, plain, 0), false);
  assert.ok(alertPayload({ title: 'x', body: 'y'.repeat(5000) }).aps.alert.body.length <= 240);
  assert.ok(Buffer.byteLength(JSON.stringify(alertPayload({ title: 'x'.repeat(500), subtitle: 'z'.repeat(500), body: 'y'.repeat(5000) }))) < 4096, 'fits Apple\'s 4 KB limit');
});

test('push: Live Activity payloads and headers', () => {
  const t = task({ status: 'running' });
  assert.equal(stepOf(t, null), 'Working');
  assert.equal(stepOf(t, [{ text: 'Read the code', status: 'completed' }, { text: 'Write the fix', status: 'in_progress' }]), 'Write the fix');
  assert.equal(stepOf(task({ status: 'testing' }), [{ text: 'Write the fix', status: 'in_progress' }]), 'Running the tests');
  assert.equal(stepOf(task({ status: 'deployed' }), null), 'Merged and deployed');
  const state = activityState(t, 'Write the fix');
  assert.deepEqual(state, { status: 'running', title: 'Fix the header', step: 'Write the fix', startedAt: 100, updatedAt: 200 });
  assert.deepEqual(activityPayload(state, 'update', 500), { aps: { timestamp: 500, event: 'update', 'content-state': state } });
  assert.deepEqual(activityPayload(state, 'end', 500), { aps: { timestamp: 500, event: 'end', 'content-state': state, 'dismissal-date': 1400 } });
  assert.deepEqual(activityHeaders({ bundleId: BUNDLE_ID }, 'update', 500), { 'apns-topic': 'com.mhan.switchboard.push-type.liveactivity', 'apns-push-type': 'liveactivity', 'apns-priority': '10', 'apns-expiration': '1100' });
  assert.equal(activityHeaders({ bundleId: BUNDLE_ID }, 'update', 500, true)['apns-priority'], '5');
});

// --- the feature against a stand-in for Apple -------------------------------------------
interface Call { origin: string; path: string; headers: Record<string, string>; body: any }
function harness(answer: (c: Call) => Sent = () => ({ status: 200, reason: '' })) {
  const dir = mkdtempSync(join(tmpdir(), 'sb-push-'));
  const { pem, publicKey } = pair();
  writeFileSync(join(dir, 'apns.p8'), pem);
  writeFileSync(join(dir, 'apns.json'), JSON.stringify({ keyId: 'ABCDE12345' }));
  const store = new Store(':memory:'), tasks = new Tasks(store.db);
  let clock = 1000;
  const calls: Call[] = [];
  setTransport(async (origin, path, headers, body) => { const c = { origin, path, headers, body: JSON.parse(body) }; calls.push(c); return answer(c); });
  const ctx = { db: store.db, tasks, store, now: () => clock, root: join(import.meta.dirname, '..'), data: dir, projects: dir, routing: () => ({}), repos: () => ({}),
    send: (res: any, code: number, body: any) => { res.code = code; res.body = body; }, json: async (req: any) => req.body ?? {}, bytes: async () => Buffer.alloc(0), notify() {}, submit: async () => { throw new Error('no'); } } as unknown as Ctx;
  pushFeature.init!(ctx);
  const call = async (method: string, path: string, body?: any) => {
    const res: any = {};
    const handled = await pushFeature.handle!(ctx, { method, body } as any, res, new URL(path, 'http://x'));
    return { handled, code: res.code as number, body: res.body };
  };
  const make = (prompt = 'Fix the header') => { const t = tasks.create({ repo: 'sites/website', prompt, taskClass: 'feature' }, clock); pushFeature.onStatus!(ctx, t, ''); return t; };
  const to = (id: number, status: string, extra: Partial<Task> = {}) => { const from = tasks.get(id)!.status; tasks.update(id, { status, ...extra } as any, ++clock); return pushFeature.onStatus!(ctx, tasks.get(id)!, from) as any; };
  return { ctx, tasks, calls, call, make, to, publicKey, tick: (by = 60) => { clock += by; return pushFeature.tick!(ctx); }, done: () => { setTransport(null); rmSync(dir, { recursive: true, force: true }); } };
}
const IOS = 'a1'.repeat(32), MAC = 'b2'.repeat(32), ACT = 'c3'.repeat(80);

test('push: devices register, list with short tokens, and are removed', async () => {
  const h = harness();
  try {
    assert.equal((await h.call('POST', '/api/devices', { token: 'nope', platform: 'ios', env: 'development' }).catch((e) => e)).code, 400);
    assert.equal((await h.call('POST', '/api/devices', { token: IOS, platform: 'watch', env: 'development' }).catch((e) => e)).code, 400);
    assert.equal((await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'beta' }).catch((e) => e)).code, 400);
    const r = await h.call('POST', '/api/devices', { token: IOS.toUpperCase(), platform: 'ios', env: 'development', name: 'iPhone' });
    assert.deepEqual(r.body, { ok: true, configured: true, why: null, device: { token: 'a1a1a1…a1a1', platform: 'ios', env: 'development', name: 'iPhone' } });
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'production' }); // again: refreshed, not doubled; the name stays
    await h.call('POST', '/api/devices', { token: MAC, platform: 'macos', env: 'development', name: 'MacBook' });
    const list = (await h.call('GET', '/api/devices')).body.devices;
    assert.equal(list.length, 2);
    assert.deepEqual(list.find((d: any) => d.platform === 'ios'), { token: 'a1a1a1…a1a1', platform: 'ios', env: 'production', name: 'iPhone', createdAt: 1000, seenAt: 1000 });
    assert.equal(JSON.stringify(list).includes(IOS), false, 'full tokens are never listed');
    const st = (await h.call('GET', '/api/push/status')).body;
    assert.deepEqual([st.configured, st.devices, st.lastError], [true, 2, null]);
    assert.deepEqual((await h.call('POST', '/api/devices/remove', { token: MAC })).body, { ok: true });
    assert.deepEqual((await h.call('POST', '/api/devices/remove', { token: MAC })).body, { ok: false });
    assert.equal((await h.call('GET', '/api/devices')).body.devices.length, 1);
    assert.equal((await h.call('GET', '/api/nothing')).handled, false);
  } finally { h.done(); }
});

test('push: a finished task and an approval are pushed; a cancelled or continuing one is not', async () => {
  const h = harness();
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    await h.call('POST', '/api/devices', { token: MAC, platform: 'macos', env: 'production' });
    const t = h.make();
    for (const s of ['running', 'testing', 'reviewing', 'merging']) await h.to(t.id, s);
    assert.equal(h.calls.length, 0, 'nothing for intermediate statuses');
    await pushFeature.onApproval!(h.ctx, { id: 5, taskId: t.id, summary: 'Bash: rm -rf build' }, h.tasks.get(t.id)!);
    assert.equal(h.calls.length, 2);
    const a = h.calls.find((c) => c.path === `/3/device/${IOS}`)!;
    assert.equal(a.origin, 'https://api.sandbox.push.apple.com');
    assert.equal(h.calls.find((c) => c.path === `/3/device/${MAC}`)!.origin, 'https://api.push.apple.com');
    assert.equal(a.body.aps.category, 'APPROVAL');
    assert.equal(a.body.aps.badge, 0);
    assert.equal(a.body.approval, 5);
    assert.equal(a.body.task, t.id);
    assert.equal(a.headers['apns-collapse-id'], `task-${t.id}`);
    assert.match(a.headers.authorization, /^bearer /);
    const jwt = a.headers.authorization.slice(7);
    assert.deepEqual(part(jwt.split('.')[0]), { alg: 'ES256', kid: 'ABCDE12345' });
    assert.ok(verify('sha256', Buffer.from(jwt.split('.').slice(0, 2).join('.')), { key: h.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwt.split('.')[2], 'base64url')));
    assert.equal(h.calls[1].headers.authorization, a.headers.authorization, 'one token for every request');

    h.calls.length = 0;
    const apId = h.tasks.addApproval({ taskId: t.id, vendor: 'claude', summary: 'Bash: ls', detail: '{}' }, 1001);
    await pushFeature.onApproval!(h.ctx, { id: apId, taskId: t.id, summary: 'Bash: ls' }, h.tasks.get(t.id)!);
    assert.equal(h.calls[0].body.aps.badge, 1);

    h.calls.length = 0;
    h.tasks.decide(apId, 'allow', 1002);
    await h.to(t.id, 'deployed');
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[0].body.aps.alert, { title: 'Fix the header', body: 'Merged and deployed · sites/website' });
    assert.equal(h.calls[0].headers['apns-collapse-id'], `task-${t.id}`);
    await h.to(t.id, 'deployed');
    assert.equal(h.calls.length, 2, 'the same status twice is one push');

    h.calls.length = 0;
    const c = h.make('Stop me');
    await h.to(c.id, 'running');
    await h.to(c.id, 'cancelled');
    assert.equal(h.calls.length, 0, 'stopped by the user: silent');

    // Finished, but a message is waiting: the daemon queues it again, so there is nothing to announce yet.
    const m = h.make('Then do more');
    await h.to(m.id, 'running');
    h.tasks.addMessage(m.id, 'queue', 'one more thing', 1);
    await h.to(m.id, 'merged');
    assert.equal(h.calls.length, 0);
    h.tasks.takeMessages(m.id);
    await h.to(m.id, 'running');
    await h.to(m.id, 'pr_open');
    assert.equal(h.calls.length, 2);
    assert.match(h.calls[0].body.aps.alert.body, /^Opened a pull request/);
  } finally { h.done(); }
});

test('push: a task the daemon held on its own is caught by the minute tick', async () => {
  const h = harness();
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    const t = h.make();
    await h.to(t.id, 'running');
    h.tasks.update(t.id, { status: 'held', result: 'worker stopped responding; press Retry to run it again' } as any, 1010); // no hook, as in requeueStale
    await h.tick();
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.aps.alert.body, 'On hold: needs you. worker stopped responding; press Retry to run it again');
    await h.tick();
    assert.equal(h.calls.length, 1, 'once');
  } finally { h.done(); }
});

test('push: a device Apple no longer knows is forgotten; other errors are kept as lastError', async () => {
  let answer: Sent = { status: 410, reason: 'Unregistered' };
  const h = harness(() => answer);
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    assert.deepEqual(await push(h.ctx, { title: 'a', body: 'b' }), { sent: 0, failed: 1 });
    assert.equal((await h.call('GET', '/api/devices')).body.devices.length, 0, '410: gone');

    // BadDeviceToken: tried once on the other host (a TestFlight build's token on the sandbox, say), then forgotten.
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    answer = { status: 400, reason: 'BadDeviceToken' };
    h.calls.length = 0;
    await push(h.ctx, { title: 'a', body: 'b' });
    assert.deepEqual(h.calls.map((c) => c.origin), ['https://api.sandbox.push.apple.com', 'https://api.push.apple.com']);
    assert.equal((await h.call('GET', '/api/devices')).body.devices.length, 0);

    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    answer = { status: 403, reason: 'InvalidProviderToken' };
    assert.deepEqual(await push(h.ctx, { title: 'a', body: 'b' }), { sent: 0, failed: 1 });
    assert.equal((await h.call('GET', '/api/devices')).body.devices.length, 1, 'our mistake, not the device\'s');
    assert.match((await h.call('GET', '/api/push/status')).body.lastError, /InvalidProviderToken/);
    const test1 = await h.call('POST', '/api/push/test', { token: IOS });
    assert.equal(test1.code, 502);
    assert.match(test1.body.error, /Key ID/);
    answer = { status: 200, reason: '' };
    const test2 = await h.call('POST', '/api/push/test', { token: IOS });
    assert.deepEqual([test2.code, test2.body], [200, { ok: true, sent: 1, failed: 0 }]);
    assert.equal(h.calls.at(-1)!.body.test, true);
    assert.equal((await h.call('GET', '/api/push/status')).body.lastError, null);
    assert.equal((await h.call('POST', '/api/push/test', { token: MAC })).code, 409, 'a device that never registered');
  } finally { h.done(); }
});

test('push: a development token that only the production host takes moves there', async () => {
  const h = harness((c) => (c.origin.includes('sandbox') ? { status: 400, reason: 'BadDeviceToken' } : { status: 200, reason: '' }));
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    assert.deepEqual(await push(h.ctx, { title: 'a', body: 'b' }), { sent: 1, failed: 0 });
    assert.equal((await h.call('GET', '/api/devices')).body.devices[0].env, 'production');
  } finally { h.done(); }
});

test('push: an expired provider token is made again and the push retried', async () => {
  let n = 0;
  const h = harness(() => (n++ === 0 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200, reason: '' }));
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'production' });
    assert.deepEqual(await push(h.ctx, { title: 'a', body: 'b' }), { sent: 1, failed: 0 });
    assert.equal(h.calls.length, 2);
  } finally { h.done(); }
});

test('push: a Live Activity follows the task and ends with it', async () => {
  const h = harness();
  try {
    const t = h.make();
    await h.to(t.id, 'running');
    assert.equal((await h.call('POST', '/api/devices/activity', { taskId: 999, token: ACT })).code, 404);
    assert.deepEqual((await h.call('POST', '/api/devices/activity', { taskId: t.id, token: ACT, env: 'development' })).body, { ok: true, configured: true, ended: false });
    assert.equal((await h.call('GET', '/api/push/status')).body.activities, 1);
    await h.to(t.id, 'testing');
    assert.equal(h.calls.length, 1);
    const u = h.calls[0];
    assert.equal(u.path, `/3/device/${ACT}`);
    assert.equal(u.headers['apns-push-type'], 'liveactivity');
    assert.equal(u.headers['apns-topic'], 'com.mhan.switchboard.push-type.liveactivity');
    assert.equal(u.body.aps.event, 'update');
    assert.deepEqual(Object.keys(u.body.aps['content-state']), ['status', 'title', 'step', 'startedAt', 'updatedAt']);
    assert.deepEqual([u.body.aps['content-state'].status, u.body.aps['content-state'].step], ['testing', 'Running the tests']);

    // Back to work, on a new to-do: the tick sends the step quietly.
    await h.to(t.id, 'running');
    h.tasks.addEvent(t.id, 'todo', JSON.stringify([{ text: 'Write the fix', status: 'in_progress' }]), 1);
    await h.tick();
    assert.equal(h.calls.at(-1)!.body.aps['content-state'].step, 'Write the fix');
    assert.equal(h.calls.at(-1)!.headers['apns-priority'], '5');
    const n = h.calls.length;
    await h.tick();
    assert.equal(h.calls.length, n, 'no step change, no push');

    await pushFeature.onApproval!(h.ctx, { id: 1, taskId: t.id, summary: 'Bash: curl' }, h.tasks.get(t.id)!);
    assert.equal(h.calls.at(-1)!.body.aps['content-state'].step, 'Needs your OK');

    await h.to(t.id, 'merged');
    const e = h.calls.at(-1)!;
    assert.equal(e.body.aps.event, 'end');
    assert.equal(e.body.aps['content-state'].status, 'merged');
    assert.ok(e.body.aps['dismissal-date'] > e.body.aps.timestamp);
    assert.equal((await h.call('GET', '/api/push/status')).body.activities, 0, 'ended: the token is dropped');

    // One registered after the task was over is ended at once; the app can also end one itself.
    assert.equal((await h.call('POST', '/api/devices/activity', { taskId: t.id, token: ACT })).body.ended, true);
    assert.equal(h.calls.at(-1)!.body.aps.event, 'end');
    const r = h.make('Another');
    await h.to(r.id, 'running');
    await h.call('POST', '/api/devices/activity', { taskId: r.id, token: ACT });
    assert.deepEqual((await h.call('POST', '/api/devices/activity/end', { taskId: r.id })).body, { ok: true, ended: 1, sent: 1 });
    assert.equal((await h.call('GET', '/api/push/status')).body.activities, 0);
  } finally { h.done(); }
});

test('push: with no key the feature is off and says so', async () => {
  const h = harness();
  try {
    rmSync(join(h.ctx.data, 'apns.p8'));
    pushFeature.init!(h.ctx); // re-reads the config
    const st = (await h.call('GET', '/api/push/status')).body;
    assert.equal(st.configured, false);
    assert.match(st.why, /no Apple push key yet/);
    assert.equal((await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' })).body.configured, false);
    assert.deepEqual(await push(h.ctx, { title: 'a', body: 'b' }), { sent: 0, failed: 0 });
    const t = await h.call('POST', '/api/push/test', {});
    assert.equal(t.code, 409);
    assert.match(t.body.error, /not set up/);
    assert.equal(h.calls.length, 0);
  } finally { h.done(); }
});

test('push: /sw.js is served from the root without the token', async () => {
  const h = harness();
  try {
    assert.equal(pushFeature.open!('GET', '/sw.js'), true);
    assert.equal(pushFeature.open!('GET', '/api/devices'), false);
    assert.equal(pushFeature.open!('POST', '/sw.js'), false);
    let head: any, text = '';
    const res: any = { writeHead: (c: number, hd: any) => { head = { c, ...hd }; }, end: (b: Buffer) => { text = String(b); } };
    assert.equal(await pushFeature.handle!(h.ctx, { method: 'GET' } as any, res, new URL('/sw.js', 'http://x')), true);
    assert.equal(head.c, 200);
    assert.match(head['content-type'], /javascript/);
    assert.match(text, /addEventListener\('fetch'/);
    assert.doesNotMatch(text, /caches\./, 'the worker caches nothing');
  } finally { h.done(); }
});

test('push: over real HTTP/2, Apple\'s side sees the right request', async () => {
  const seenReqs: { headers: any; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seenReqs.push({ headers: req.headers, body });
      if (req.url.endsWith(MAC)) { res.writeHead(410, { 'content-type': 'application/json' }); res.end(JSON.stringify({ reason: 'Unregistered', timestamp: 1 })); } else { res.writeHead(200); res.end(); }
    });
  });
  const sessionsSeen = new Set<unknown>();
  server.on('session', (x) => sessionsSeen.add(x));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const h = harness();
  setTransport(null); // the real client
  process.env.SB_APNS_HOST = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await h.call('POST', '/api/devices', { token: IOS, platform: 'ios', env: 'development' });
    await h.call('POST', '/api/devices', { token: MAC, platform: 'macos', env: 'production' });
    assert.deepEqual(await push(h.ctx, { title: 'Hello', body: 'There', taskId: 3 }), { sent: 1, failed: 1 });
    assert.equal(seenReqs.length, 2);
    const r = seenReqs.find((x) => x.headers[':path'] === `/3/device/${IOS}`)!;
    assert.equal(r.headers[':method'], 'POST');
    assert.equal(r.headers['apns-topic'], 'com.mhan.switchboard');
    assert.equal(r.headers['apns-push-type'], 'alert');
    assert.equal(r.headers['apns-collapse-id'], 'task-3');
    const { header, claims } = checkJwt(String(r.headers.authorization).replace(/^bearer /, ''), h.publicKey);
    assert.deepEqual(header, { alg: 'ES256', kid: 'ABCDE12345' });
    assert.equal(claims.iss, TEAM_ID);
    assert.deepEqual(JSON.parse(r.body), { task: 3, aps: { alert: { title: 'Hello', body: 'There' }, sound: 'default', 'thread-id': 'task-3', badge: 0 } });
    assert.equal((await h.call('GET', '/api/devices')).body.devices.length, 1, 'the 410 device is gone');
    // The connection is reused for the next push.
    await push(h.ctx, { title: 'Again', body: 'Same connection' });
    assert.equal(seenReqs.length, 3);
    assert.equal(sessionsSeen.size, 1);
  } finally {
    delete process.env.SB_APNS_HOST;
    closeSessions();
    h.done();
    await new Promise((r) => server.close(r));
  }
});

// --- the dashboard's service worker and page script, run against stand-ins for the browser ---
const web = (f: string) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');

test('dashboard: the service worker answers a failed page load with a notice and leaves everything else alone', async () => {
  const on: Record<string, (e: any) => void> = {};
  let online = false, opened = '';
  const posted: any[] = [];
  const page = { focused: true, postMessage: (m: any) => posted.push(m), focus: async () => {} };
  let pages: any[] = [];
  const self: any = { addEventListener: (k: string, f: any) => { on[k] = f; }, skipWaiting() {}, clients: { claim: async () => {}, matchAll: async () => pages, openWindow: async (u: string) => { opened = u; } } };
  runInNewContext(web('sw.js'), { self, Response, fetch: async () => { if (!online) throw new TypeError('Failed to fetch'); return new Response('the page'); } });
  assert.deepEqual(Object.keys(on).sort(), ['activate', 'fetch', 'install', 'notificationclick']);

  // An API call, a script, an image: not answered by the worker at all, online or off.
  for (const mode of ['cors', 'no-cors', 'same-origin']) {
    let answered = false;
    on.fetch({ request: { mode, url: 'https://x/api/tasks' }, respondWith: () => { answered = true; } });
    assert.equal(answered, false, mode);
  }
  const load = async () => { let r: any; on.fetch({ request: { mode: 'navigate', url: 'https://x/' }, respondWith: (p: any) => { r = p; } }); return (await r) as Response; };
  const off = await load();
  assert.equal(off.status, 503);
  assert.match(off.headers.get('content-type')!, /text\/html/);
  const html = await off.text();
  assert.match(html, /Can't reach switchboard/);
  assert.match(html, /Try again/);
  online = true;
  assert.equal(await (await load()).text(), 'the page');

  // A tapped notification opens its task: in the open dashboard if there is one, else in a new window.
  const tap = async (task?: number) => { let w: any; on.notificationclick({ notification: { close() {}, data: task ? { task } : undefined }, waitUntil: (p: any) => { w = p; } }); await w; };
  await tap(12);
  assert.equal(opened, '/task/12');
  pages = [page];
  await tap(13);
  assert.equal(JSON.stringify(posted), JSON.stringify([{ sbOpen: '/task/13' }]));
  await tap(); // no task in it: only brought forward
  assert.equal(posted.length, 1);
  pages = [];
  await tap();
  assert.equal(opened, '/');
});

test('dashboard: push.js opens the task a tapped notification names, in the old form too', () => {
  const went: string[] = [];
  let hear: (e: any) => void = () => {};
  const navigator = { onLine: true, serviceWorker: { register: async () => ({}), addEventListener: (_k: string, f: any) => { hear = f; } } };
  runInNewContext(web('push.js'), { window: { isSecureContext: true }, navigator, nav: { to: (p: string) => went.push(p) }, addEventListener() {},
    document: { createElement: () => ({ setAttribute() {} }), body: { append() {} } } });
  for (const data of [{ sbOpen: '/task/13' }, { sbOpen: '#task/12' }, { sbOpen: '' }, { sbOpen: 'https://evil.example/task/1' }, { sbOpen: '/task/1/../../x' }, {}, null]) hear({ data });
  assert.deepEqual(went, ['/task/13', '/task/12']);
});

test('dashboard: push.js registers the worker only on a secure origin and shows the notice when calls fail', async () => {
  const run = async (secure: boolean) => {
    const bar: any = { hidden: false, setAttribute() {} };
    let registered = '';
    const listeners: Record<string, () => void> = {};
    const navigator: any = { onLine: true };
    if (secure) navigator.serviceWorker = { register: async (u: string) => { registered = u; return { scope: '/' }; }, addEventListener() {} };
    let fails = false;
    const window: any = { isSecureContext: secure, api: async () => { if (fails) throw new TypeError('Failed to fetch'); return { ok: true }; } };
    const ctx = { TypeError, window, navigator, document: { createElement: () => bar, body: { append() {} } }, addEventListener: (k: string, f: any) => { listeners[k] = f; }, location: { hash: '' } };
    runInNewContext(web('push.js'), ctx);
    await new Promise((r) => setImmediate(r));
    return { bar, window, registered, listeners, fail: (v: boolean) => { fails = v; } };
  };
  const http = await run(false);
  assert.equal(http.registered, '', 'plain http: no service worker');
  assert.equal(http.window.sbWorker, undefined);
  assert.equal(http.bar.hidden, true);
  assert.equal((await http.window.api('/api/tasks')).ok, true);

  const https = await run(true);
  assert.equal(https.registered, '/sw.js');
  assert.equal(https.window.sbWorker.scope, '/');
  https.fail(true);
  await assert.rejects(https.window.api('/api/tasks'));
  assert.equal(https.bar.hidden, true, 'one miss could be a blip');
  await assert.rejects(https.window.api('/api/tasks'));
  assert.equal(https.bar.hidden, false);
  https.fail(false);
  await https.window.api('/api/tasks');
  assert.equal(https.bar.hidden, true);
  https.listeners.offline();
  assert.equal(https.bar.hidden, false);
});

test('dashboard: the manifest is complete and its icons exist', () => {
  const m = JSON.parse(web('manifest.webmanifest'));
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url, '/');
  assert.ok(m.name && m.short_name && m.theme_color && m.background_color);
  assert.ok(m.icons.some((i: any) => i.sizes === '192x192') && m.icons.some((i: any) => i.sizes === '512x512') && m.icons.some((i: any) => i.purpose === 'maskable'));
  for (const i of m.icons) {
    const png = readFileSync(new URL(`..${i.src}`, import.meta.url));
    assert.equal(png.subarray(1, 4).toString(), 'PNG', i.src);
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, i.sizes, i.src);
  }
  const html = web('index.html');
  for (const tag of ['rel="manifest"', 'apple-mobile-web-app-capable', 'rel="apple-touch-icon" href="/web/apple-touch-icon.png"', '<script src="/web/push.js"></script>']) assert.ok(html.includes(tag), tag);
});
