// Overflow: when every device that has a task's projects is full, a device with room that lacks them clones them from
// the git remote a device that has them reports, and runs the task. Drives the real daemon like workers would.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = 8190 + Math.floor(Math.random() * 100), URL_ = `http://127.0.0.1:${PORT}`, TOKEN = 'test-token';
let proc: ChildProcess, dir: string;
const call = async (method: string, path: string, body?: any) => {
  const r = await fetch(URL_ + path, { method, headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() as any };
};
const SITE = 'git@github.com:me/website.git';
const worker = (over: any = {}) => ({ host: 'macbook', vendors: ['claude', 'codex'], repos: ['sites/website', 'ios/edits'], remotes: { 'sites/website': SITE }, xcode: true, running: [], room: true, maxRunning: 2, load: 0.1, freeMemPct: 50, ...over });
const full = { room: false, busy: 'slots' };
const mini = (over: any = {}) => worker({ host: 'mini', repos: ['markets/kalshi'], remotes: {}, xcode: false, ...over });
const beat = async (over: any) => (await call('POST', '/api/worker/heartbeat', worker(over))).body;
const ask = async (body: any) => (await call('POST', '/api/tasks', { vendor: 'codex', ...body })).body;
const task = async (id: number) => (await call('GET', `/api/tasks/${id}`)).body;
const clear = async () => { for (const x of (await call('GET', '/api/tasks')).body.tasks) if (x.status === 'queued' || x.status === 'running') await call('POST', `/api/tasks/${x.id}/cancel`); };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'sb-overflow-'));
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.ts'], {
    env: { ...process.env, SB_DATA: dir, SB_PORT: String(PORT), SB_HOSTS: '127.0.0.1', SB_TOKEN: TOKEN, SB_NO_POLL: '1', SB_BRAIN_SYNC: '', SB_NTFY_TOPIC: '' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) { try { await fetch(URL_ + '/api/state'); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('daemon did not start');
});
after(() => { proc.kill(); rmSync(dir, { recursive: true, force: true }); });

test('a task whose only device is full moves at once to one with room, which clones the project', async () => {
  await beat(mini());
  await beat(full);
  const t = await ask({ repo: 'sites/website', prompt: 'tighten the footer spacing' });
  // The MacBook has the project but no room: the queue says where it goes.
  assert.equal((await beat(full)).task, undefined);
  assert.equal((await task(t.id)).task.result, 'waiting: macbook is busy (it is running as many tasks as it takes): moving it to mini, which clones sites/website first');
  const got = await beat(mini());
  assert.equal(got.task?.id, t.id);
  assert.deepEqual(got.plan.clone, [{ repo: 'sites/website', url: SITE }]);
  const d = await task(t.id);
  assert.deepEqual([d.task.host, d.task.result], ['mini', null]);
  assert.ok(d.events.some((e: any) => e.text === `macbook is busy (it is running as many tasks as it takes): moved to mini, which clones sites/website from ${SITE} first`));
  await call('POST', `/api/tasks/${t.id}/cancel`);
});

test('a device with the project and room keeps the task; one without it waits its turn', async () => {
  await clear();
  await beat(mini());
  await beat({ running: [] }); // room, and nothing queued yet
  const t = await ask({ repo: 'sites/website', prompt: 'fix the header' });
  assert.equal((await beat(mini())).task, undefined);
  assert.equal((await beat({})).task?.id, t.id);
  const plan = (await call('GET', `/api/tasks/${t.id}`)).body;
  assert.equal(plan.task.host, 'macbook');
  await call('POST', `/api/tasks/${t.id}/cancel`);
});

test('a project with no remote, a device the user picked, and a failed clone keep the task where the project is', async () => {
  await clear();
  await beat(mini());
  await beat(full);
  // No remote: nothing to clone from, and the queue says so.
  const a = await ask({ repo: 'ios/edits', prompt: 'rename the export button' });
  assert.equal((await beat(mini())).task, undefined);
  await beat(full);
  assert.equal((await task(a.id)).task.result, 'waiting: macbook is busy (it is running as many tasks as it takes): it starts when it has room. mini has room, but ios/edits has no git remote to clone from');
  await call('POST', `/api/tasks/${a.id}/cancel`);

  // An iOS task needs Xcode, which the mini doesn't have.
  const x = await ask({ repo: 'sites/website', prompt: 'fix the share sheet', class: 'ios' });
  assert.equal(x.taskClass, 'ios');
  assert.equal((await beat(mini())).task, undefined);
  await beat(full);
  assert.match((await task(x.id)).task.result, /^waiting: macbook is busy .*: it starts when it has room/);
  await call('POST', `/api/tasks/${x.id}/cancel`);

  // A device picked in the composer is binding.
  const b = await ask({ repo: 'sites/website', prompt: 'fix the footer', host: 'macbook' });
  assert.equal((await beat(mini())).task, undefined);
  await call('POST', `/api/tasks/${b.id}/cancel`);

  // The clone fails: back in the queue, as it was, and that device isn't sent the project again for a while.
  const c = await ask({ repo: 'sites/website', prompt: 'fix the sidebar' });
  assert.equal((await beat(mini())).task?.id, c.id);
  assert.equal((await call('POST', `/api/tasks/${c.id}/clonefail`, { repo: 'sites/website', error: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.' })).body.ok, true);
  let d = await task(c.id);
  assert.deepEqual([d.task.status, d.task.host], ['queued', null]);
  assert.ok(d.events.some((e: any) => /^mini couldn't clone sites\/website: .*Permission denied \(publickey\).*Back in the queue/.test(e.text)));
  assert.equal((await beat(mini())).task, undefined);
  await beat(full);
  assert.match((await task(c.id)).task.result, /^waiting: macbook is busy .*: it starts when it has room\. mini has room, but mini couldn't clone sites\/website \(.*Permission denied/);
  const back = await beat({});
  assert.equal(back.task?.id, c.id);
  assert.equal(back.plan.clone, undefined);
  await call('POST', `/api/tasks/${c.id}/cancel`);
});

test('a task whose projects no one device has says who has which, and overflows once remotes are known', async () => {
  await clear();
  const projects = { repo: 'poker/thayerpoker', also: ['ios/thayerpoker', 'thayerpoker'], prompt: 'link the app from the site', vendor: undefined }; // Auto, as #101 was
  const laptop = { repos: ['poker/thayerpoker', 'ios/thayerpoker'], remotes: {}, ...full };
  const other = mini({ repos: ['thayerpoker'], ...full });
  await beat(other); await beat(laptop);
  const t = await ask(projects);
  await beat(laptop);
  // Before: no word at all, and it never started.
  assert.equal((await task(t.id)).task.result, 'waiting: no device has all of poker/thayerpoker + ios/thayerpoker + thayerpoker (macbook has poker/thayerpoker and ios/thayerpoker; mini has thayerpoker), and poker/thayerpoker, ios/thayerpoker and thayerpoker have no git remote to clone from: put its projects on one device, or take one out of the task');
  // With remotes reported, it goes to the first device with room, which clones the ones it lacks.
  const remotes = { 'poker/thayerpoker': 'https://github.com/me/thayerpoker-site.git', 'ios/thayerpoker': 'https://github.com/me/thayerpoker-ios.git' };
  await beat({ ...other, remotes: { thayerpoker: 'git@github.com:me/thayerpoker.git' } });
  await beat({ ...laptop, remotes });
  assert.match((await task(t.id)).task.result, /^waiting: no device has all of .*: it moves to the first device with room, which clones what it lacks$/);
  const got = await beat({ ...other, room: true, busy: null, remotes: { thayerpoker: 'git@github.com:me/thayerpoker.git' } });
  assert.equal(got.task?.id, t.id);
  assert.deepEqual(got.plan.clone, [{ repo: 'poker/thayerpoker', url: remotes['poker/thayerpoker'] }, { repo: 'ios/thayerpoker', url: remotes['ios/thayerpoker'] }]);
  await call('POST', `/api/tasks/${t.id}/cancel`);
  await beat({ ...laptop, room: true, busy: null, remotes, running: [] });
});

test('a pinned vendor counts a device that can clone the project as able to run it', async () => {
  await clear();
  await beat({ host: 'mini', vendors: ['agy'], repos: [], remotes: {}, ...full });
  await beat(worker());
  // Only the mini has Antigravity, and it doesn't have the project; the MacBook says where to clone it from.
  assert.equal((await call('POST', '/api/tasks', { repo: 'sites/website', prompt: 'x', vendor: 'agy' })).status, 200);
  assert.match((await call('POST', '/api/tasks', { repo: 'ios/edits', prompt: 'x', vendor: 'agy' })).body.error, /Antigravity only runs on mini, which doesn't have ios\/edits/);
  await clear();
});

test('remotes: only ones another device can clone from are kept, without passwords', async () => {
  const { cleanRemote } = await import('../src/repos.ts');
  assert.equal(cleanRemote('git@github.com:me/site.git'), 'git@github.com:me/site.git');
  assert.equal(cleanRemote('https://me:ghp_secret@github.com/me/site.git'), 'https://github.com/me/site.git');
  assert.equal(cleanRemote('ssh://git@example.com:2222/me/site'), 'ssh://git@example.com:2222/me/site');
  for (const bad of ['/Users/me/projects/site', '../site', 'ext::sh -c touch% /tmp/x', '-uhelp', 'ssh://-oProxyCommand=x/y', 'git@github.com:-x/y', 'file:///etc', 'http://github.com/me/site.git', 42, null]) assert.equal(cleanRemote(bad), null, String(bad));
});

test('worker: reads origin from the checkout, clones a project it lacks, and refuses what it must not', async () => {
  const { originUrl } = await import('../src/git.ts');
  const { cloneProject } = await import('../src/worker.ts');
  const root = mkdtempSync(join(tmpdir(), 'sb-clone-')), projects = join(root, 'projects');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  const src = join(root, 'src');
  mkdirSync(src); git(src, 'init', '-q', '-b', 'main'); writeFileSync(join(src, 'a.txt'), 'a\n'); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'a');
  assert.equal(originUrl(src), null);
  git(src, 'remote', 'add', 'origin', 'git@github.com:me/src.git');
  assert.equal(originUrl(src), 'git@github.com:me/src.git');

  // Two tasks needing it at once share one clone.
  const [x, y] = await Promise.all([cloneProject('poker/src', src, projects), cloneProject('poker/src', src, projects)]);
  assert.deepEqual([x, y], [null, null]);
  assert.ok(existsSync(join(projects, 'poker', 'src', 'a.txt')));
  assert.equal(await cloneProject('poker/src', 'nowhere', projects), null); // already there
  // A failure leaves nothing behind that would pass for the project.
  assert.match(String(await cloneProject('poker/gone', join(root, 'missing'), projects)), /\S/);
  assert.equal(existsSync(join(projects, 'poker', 'gone')), false);
  mkdirSync(join(projects, 'poker', 'busy')); writeFileSync(join(projects, 'poker', 'busy', 'x'), '');
  assert.match(String(await cloneProject('poker/busy', src, projects)), /isn't a git checkout/);
  assert.match(String(await cloneProject('../etc', src, projects)), /not a project name/);
  assert.match(String(await cloneProject('poker/x', '--upload-pack=touch /tmp/x', projects)), /not a git remote/);
  rmSync(root, { recursive: true, force: true });
});
