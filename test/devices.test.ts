import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectPlatform, defaultRole, jpegCommand } from '../src/machine.ts';
import { placeOf } from '../src/place.ts';
import { mayPass } from '../src/features/gate.ts';
import { loadBrainPeers, setBrainPeer } from '../src/brain/cli.ts';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';
import '../web/devices.js';

// ---- Unit tests ----

test('machine: platform detection and default role', () => {
  assert.equal(detectPlatform('darwin', {}, ''), 'macos');
  assert.equal(detectPlatform('win32', {}, ''), 'windows');
  assert.equal(detectPlatform('linux', {}, '6.8.0-generic'), 'linux');
  assert.equal(detectPlatform('linux', {}, '5.15.153.1-microsoft-standard-WSL2'), 'wsl');
  assert.equal(detectPlatform('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, '6.6.0'), 'wsl');

  assert.equal(defaultRole('macos'), 'personal');
  assert.equal(defaultRole('wsl'), 'personal');
  assert.equal(defaultRole('windows'), 'personal');
  assert.equal(defaultRole('linux'), 'server');
  assert.equal(defaultRole('linux', 'personal'), 'personal');
  assert.equal(defaultRole('macos', 'server'), 'server');

  assert.deepEqual(jpegCommand('a.png', 'b.jpg', true, false), ['/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '2000', 'a.png', '--out', 'b.jpg']]);
  assert.deepEqual(jpegCommand('a.png', 'b.jpg', false, false), ['convert', ['a.png[0]', '-auto-orient', '-resize', '2000x2000>', '-quality', '80', 'jpeg:b.jpg']]);
  assert.deepEqual(jpegCommand('a.png', 'b.jpg', false, true), ['magick', ['a.png[0]', '-auto-orient', '-resize', '2000x2000>', '-quality', '80', 'jpeg:b.jpg']]);
});

test('place: built-in cross-platform aliases and dynamic custom aliases', () => {
  const hosts = ['macbook', 'mini', 'studio', 'win-pc', 'ubuntu-box', 'vps-2'];
  assert.equal(placeOf('build this on my studio', hosts, 'macbook', 'macbook')?.host, 'studio');
  assert.equal(placeOf('run on the pc', hosts, 'macbook', 'macbook')?.host, 'win-pc');
  assert.equal(placeOf('test on ubuntu', hosts, 'macbook', 'macbook')?.host, 'ubuntu-box');
  assert.equal(placeOf('run this on this device', hosts, 'macbook', 'macbook')?.host, 'macbook');

  const aliases = { 'vps-2': ['eu', 'hetzner'], 'win-pc': ['gaming', 'workstation'] };
  assert.equal(placeOf('deploy on hetzner', hosts, 'macbook', 'macbook', aliases)?.host, 'vps-2');
  assert.equal(placeOf('run benchmark on my workstation', hosts, 'macbook', 'macbook', aliases)?.host, 'win-pc');
});

test('place: a device named right after "this device" wins over where the request came from', () => {
  const said = '?? try harder  on this device macbook pro not mini';
  for (const from of ['mini', 'macbook', null]) assert.equal(placeOf(said, ['mini', 'macbook'], from, 'macbook')?.host, 'macbook', `from ${from}`);
  assert.equal(placeOf(said, ['mini', 'Michaels-MacBook-Pro'], 'mini', null)?.host, 'Michaels-MacBook-Pro');
  assert.equal(placeOf('run it on this mac, the studio', ['mini', 'studio'], 'mini', null)?.host, 'studio');
  // No name after it: still the device the request came from.
  assert.equal(placeOf('do it on this device please', ['mini', 'macbook'], 'mini', 'macbook')?.host, 'mini');
  assert.equal(placeOf('not on this device', ['mini', 'macbook'], 'mini', 'macbook'), null);
});

test('brain: local peers merge with config/brain.json and can be added/removed', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'sb-brain-peers-'));
  const file = join(tmp, 'brain-peers.json');
  try {
    setBrainPeer('studio', 'mhan@studio', file);
    const added = loadBrainPeers(undefined, file);
    assert.equal(added.peers.studio, 'mhan@studio');
    setBrainPeer('studio', null, file);
    const removed = loadBrainPeers(undefined, file);
    assert.equal(removed.peers.studio, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('qr: pure-JS QR code generator encodes pairing URLs into valid matrices and SVGs', () => {
  const qrMatrix = (globalThis as any).qrMatrix as (t: string) => Int8Array[] | null;
  const qrSvg = (globalThis as any).qrSvg as (t: string) => string;
  for (const url of [
    'http://100.64.0.10:7337/#pair=ABCD-EFGH',
    'switchboard://pair?url=http%3A%2F%2F100.64.0.10%3A7337&code=ABCD-EFGH',
  ]) {
    const m = qrMatrix(url);
    assert.ok(m && m.length >= 21 && m.length === m[0].length, `matrix for ${url}`);
    // Top-left finder pattern dark border
    for (let i = 0; i < 7; i++) {
      assert.equal(m[0][i], 1);
      assert.equal(m[6][i], 1);
      assert.equal(m[i][0], 1);
      assert.equal(m[i][6], 1);
    }
    const svg = qrSvg(url);
    assert.ok(svg.startsWith('<svg ') && svg.includes('<path ') && svg.endsWith('</svg>'));
  }
});

test('door: allows device listing and worker config, blocks join/redeem routes', () => {
  assert.equal(mayPass('GET', '/api/devices/all'), true);
  assert.equal(mayPass('POST', '/api/devices/worker/studio'), true);
  assert.equal(mayPass('POST', '/api/devices/worker/studio/remove'), true);
  assert.equal(mayPass('POST', '/api/devices/join'), false);
  assert.equal(mayPass('GET', '/api/devices/join/ABCD-EFGH'), false);
  assert.equal(mayPass('POST', '/api/devices/join/ABCD-EFGH/redeem'), false);
  assert.equal(mayPass('GET', '/join/ABCD-EFGH'), false);
});

// ---- Live daemon integration tests ----

const PORT = 9100 + Math.floor(Math.random() * 200);
const TOKEN = 'devices-test-token';
const BASE = `http://127.0.0.1:${PORT}`;
let proc: ChildProcess, dir: string;

async function api(method: string, path: string, body?: any, authed = true) {
  const headers: Record<string, string> = {};
  if (authed) headers['x-sb-token'] = TOKEN;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, body: json, text };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-devices-'));
  const store = new Store(join(dir, 'switchboard.db'));
  new Tasks(store.db).seenWorker('offline-mac', { vendors: ['claude'], accounts: { claude: ['main', 'work'] } }, Math.floor(Date.now() / 1000) - 7200);
  store.db.close();
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${BASE}/api/state`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('daemon failed to start');
});

after(() => {
  proc?.kill();
  rmSync(dir, { recursive: true, force: true });
});

async function heartbeat(host: string, opts: { platform?: string; role?: string; server?: boolean; vendors?: string[]; accounts?: Record<string, string[]>; running?: number[]; load?: number; freeMemPct?: number } = {}) {
  return api('POST', '/api/worker/heartbeat', {
    host,
    vendors: opts.vendors ?? ['claude', 'codex'],
    accounts: opts.accounts,
    running: opts.running ?? [],
    load: opts.load ?? 0.5,
    maxRunning: 2,
    freeMemPct: opts.freeMemPct ?? 60,
    room: true,
    platform: opts.platform ?? 'macos',
    arch: 'arm64',
    role: opts.role,
    server: opts.server,
    repos: ['ai/switchboard'],
  });
}

test('daemon: quota lists saved and offline Claude accounts alongside the live pick', async () => {
  assert.equal((await heartbeat('quota-mac', { vendors: ['claude'] })).status, 200);
  assert.equal((await api('POST', '/api/accounts/logins', {
    give: { shared: { token: 'sk-ant-oat01-' + 'x'.repeat(40), at: Math.floor(Date.now() / 1000) } },
  })).status, 200);
  try {
    const { status, body } = await api('GET', '/api/state');
    assert.equal(status, 200);
    assert.equal(body.vendors.claude.account, 'main');
    assert.deepEqual(body.vendors.claude.accounts.map((a: any) => a.account), ['main', 'shared', 'work']);
    assert.deepEqual(body.accountHosts.claude, { main: ['quota-mac'] });
  } finally {
    for (const host of ['quota-mac', 'offline-mac']) {
      assert.equal((await api('POST', `/api/devices/worker/${host}/remove`, {})).status, 200);
    }
  }
});

test('daemon: routing uses signed-in non-main Claude accounts when main is signed out and exhausted', async () => {
  const future = Math.floor(Date.now() / 1000) + 7200;
  assert.equal((await api('POST', '/api/quota/snapshots', {
    snaps: [
      { vendor: 'claude', window: 'seven_day', usedPct: 100, resetsAt: future, durationMins: 10080, source: 'test' },
      { vendor: 'claude', window: 'limit_hit', usedPct: 100, resetsAt: future, durationMins: null, source: 'test' },
      { vendor: 'claude', window: 'seven_day_overage_included', usedPct: 15, resetsAt: future, durationMins: null, source: 'test', account: 'mao' },
      { vendor: 'claude', window: 'seven_day_overage_included', usedPct: 59, resetsAt: future, durationMins: null, source: 'test', account: 'harvard' },
    ],
  })).status, 200);
  assert.equal((await heartbeat('alt-mac', { vendors: ['claude'], accounts: { claude: ['harvard', 'mao'] } })).status, 200);
  try {
    const st = await api('GET', '/api/state');
    assert.equal(st.status, 200);
    assert.equal(st.body.vendors.claude.state, 'green');
    assert.equal(st.body.vendors.claude.account, 'mao');
    assert.equal(st.body.vendors.claude.out, false);
    assert.deepEqual(st.body.accountHosts.claude, { harvard: ['alt-mac'], mao: ['alt-mac'] });
    assert.equal(st.body.routes.feature.pick.vendor, 'claude');

    const mods = await api('GET', '/api/models');
    assert.equal(mods.status, 200);
    assert.deepEqual(mods.body.vendors.find((v: any) => v.id === 'claude').accounts, ['harvard', 'mao']);

    const t = await api('POST', '/api/tasks', { repo: 'ai/switchboard', prompt: 'use the free claude quota', mode: 'auto' });
    assert.equal(t.status, 200);
    const claim = await heartbeat('alt-mac', { vendors: ['claude'], accounts: { claude: ['harvard', 'mao'] } });
    assert.equal(claim.body.task?.id, t.body.id);
    assert.equal(claim.body.plan?.vendor, 'claude');
    assert.equal(claim.body.plan?.account, 'mao');
  } finally {
    assert.equal((await api('POST', '/api/devices/worker/alt-mac/remove', {})).status, 200);
  }
});

test('daemon: join code creates script, redeems once, and tracks worker check-in', async () => {
  const created = await api('POST', '/api/devices/join', { kind: 'worker', name: 'studio', role: 'personal' });
  assert.equal(created.status, 200);
  const code = created.body.code as string;
  assert.match(code, /^[A-Za-z0-9_-]{16,64}$/);
  assert.ok(created.body.unixCommand.includes(`/join/${code}`));
  assert.ok(created.body.winCommand.includes(`/join/${code}?os=win`));

  // Bootstrap scripts render without leaking SB_TOKEN.
  const sh = await api('GET', `/join/${code}`, undefined, false);
  assert.equal(sh.status, 200);
  assert.ok(sh.text.includes(`export SB_JOIN_CODE='${code}'`));
  assert.ok(sh.text.includes('/api/devices/join/'));
  assert.ok(!sh.text.includes(TOKEN), 'script must not embed raw token');

  const ps = await api('GET', `/join/${code}?os=win`, undefined, false);
  assert.equal(ps.status, 200);
  assert.ok(ps.text.includes(`$env:SB_JOIN_CODE = '${code}'`));
  assert.ok(ps.text.includes('/api/devices/join/'));
  assert.ok(!ps.text.includes(TOKEN));

  // Status before redeem.
  const st0 = await api('GET', `/api/devices/join/${code}`);
  assert.equal(st0.body.redeemed, false);
  assert.equal(st0.body.connected, false);

  // Single-use redeem succeeds once, then 410 on replay.
  const r1 = await api('POST', `/api/devices/join/${code}/redeem`, { host: 'studio' }, false);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.token, TOKEN);
  assert.equal(r1.body.host, 'studio');
  assert.equal(r1.body.role, 'personal');

  const r2 = await api('POST', `/api/devices/join/${code}/redeem`, { host: 'studio' }, false);
  assert.equal(r2.status, 410);

  // Status after redeem, before heartbeat.
  const st1 = await api('GET', `/api/devices/join/${code}`);
  assert.equal(st1.body.redeemed, true);
  assert.equal(st1.body.connected, false);

  // Worker checks in -> status becomes connected!
  await heartbeat('studio', { platform: 'macos', role: 'personal' });
  const st2 = await api('GET', `/api/devices/join/${code}`);
  assert.equal(st2.body.connected, true);
});

test('daemon: client pair code returns webUrl + appUrl and redeems once', async () => {
  const created = await api('POST', '/api/devices/join', { kind: 'client' });
  assert.equal(created.status, 200);
  const { code, webUrl, appUrl } = created.body;
  assert.ok(webUrl.includes(`#pair=${code}`));
  assert.ok(appUrl.startsWith('switchboard://pair?') && appUrl.includes(`code=${code}`));

  const r1 = await api('POST', `/api/devices/join/${code}/redeem`, {}, false);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.token, TOKEN);
  assert.equal(r1.body.kind, 'client');

  const st = await api('GET', `/api/devices/join/${code}`);
  assert.equal(st.body.redeemed, true);

  const r2 = await api('POST', `/api/devices/join/${code}/redeem`, {}, false);
  assert.equal(r2.status, 410);
});

test('daemon: multiple servers, personal Linux/Windows workers, live config overrides, pause & remove', async () => {
  // Register 2 Linux servers + 1 personal Linux desktop + 1 Windows PC + 1 MacBook
  await heartbeat('vps-1', { platform: 'linux', role: 'server', server: true });
  await heartbeat('vps-2', { platform: 'linux', role: 'server', server: true });
  await heartbeat('linux-laptop', { platform: 'linux', role: 'personal', server: false });
  await heartbeat('win-pc', { platform: 'windows', role: 'personal', server: false });
  await heartbeat('macbook', { platform: 'macos', role: 'personal', server: false });

  // Configure custom label, aliases, limits, and home flag on win-pc and macbook
  const updWin = await api('POST', '/api/devices/worker/win-pc', {
    label: 'Gaming PC',
    aliases: ['rig', 'windows-box'],
    maxRunning: 4,
    minFreeMem: 20,
  });
  assert.equal(updWin.status, 200);
  assert.equal(updWin.body.worker.label, 'Gaming PC');
  assert.deepEqual(updWin.body.worker.aliases, ['rig', 'windows-box']);
  assert.equal(updWin.body.worker.limits.maxRunning, 4);

  // Heartbeat returns live limits override to worker
  const hb = await heartbeat('win-pc', { platform: 'windows', role: 'personal' });
  assert.equal(hb.status, 200);
  assert.equal(hb.body.limits?.max_running, 4);
  assert.equal(hb.body.limits?.min_free_mem_pct, 20);

  // Queue a coding task: server workers (vps-1, vps-2) can take it; personal devices defer!
  const t1 = await api('POST', '/api/tasks', { repo: 'ai/switchboard', prompt: 'fix a bug in server routing', mode: 'auto' });
  assert.equal(t1.status, 200);
  const claimLaptop = await heartbeat('linux-laptop', { platform: 'linux', role: 'personal', server: false });
  assert.equal(claimLaptop.body.task ?? null, null, 'personal Linux laptop should defer to free server');
  const claimVps2 = await heartbeat('vps-2', { platform: 'linux', role: 'server', server: true });
  assert.equal(claimVps2.body.task?.id, t1.body.id, 'second Linux server vps-2 should claim server task');

  // Queue a task targeting custom alias ("on my rig") -> only win-pc can claim it!
  const t2 = await api('POST', '/api/tasks', { repo: 'ai/switchboard', prompt: 'run tests on my rig', mode: 'auto' });
  assert.equal(t2.status, 200);
  const claimVps1 = await heartbeat('vps-1', { platform: 'linux', role: 'server', server: true });
  assert.equal(claimVps1.body.task ?? null, null);
  const claimWin = await heartbeat('win-pc', { platform: 'windows', role: 'personal', server: false });
  assert.equal(claimWin.body.task?.id, t2.body.id);

  // Pause vps-1 -> it should not receive new tasks
  await api('POST', '/api/devices/worker/vps-1', { paused: true });
  const t3 = await api('POST', '/api/tasks', { repo: 'ai/switchboard', prompt: 'explicit task for vps-1', host: 'vps-1', mode: 'auto' });
  assert.equal(t3.status, 200);
  const claimPaused = await heartbeat('vps-1', { platform: 'linux', role: 'server', server: true });
  assert.equal(claimPaused.body.task ?? null, null, 'paused worker must not claim tasks');
  assert.equal(claimPaused.body.paused, true);

  // Unpause vps-1 -> now it claims t3
  await api('POST', '/api/devices/worker/vps-1', { paused: false });
  const claimUnpaused = await heartbeat('vps-1', { platform: 'linux', role: 'server', server: true });
  assert.equal(claimUnpaused.body.task?.id, t3.body.id);

  // GET /api/devices/all lists decorated workers
  const all = await api('GET', '/api/devices/all');
  assert.equal(all.status, 200);
  const winEntry = all.body.workers.find((w: any) => w.host === 'win-pc');
  assert.equal(winEntry.label, 'Gaming PC');
  assert.equal(winEntry.platform, 'windows');
  assert.equal(winEntry.role, 'personal');

  // Remove worker
  const rm = await api('POST', '/api/devices/worker/linux-laptop/remove', {});
  assert.equal(rm.status, 200);
  const allAfter = await api('GET', '/api/devices/all');
  assert.equal(allAfter.body.workers.some((w: any) => w.host === 'linux-laptop'), false);
});
