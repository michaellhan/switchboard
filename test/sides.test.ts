// A task that changes several projects: a worktree of each other project beside the task's own, on the same branch,
// its work saved to origin when the task stops, and the worktrees gone afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'sb-sides-'));
process.env.SB_PROJECTS = join(root, 'projects');
process.env.SB_WT = join(root, 'wt');
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' }).trim();

test('another project the task changes: its own worktree, saved to origin, then removed', async () => {
  const { openSide, pushSide, closeSides } = await import('../src/worker.ts');
  const origin = join(root, 'web.git'), repo = join(root, 'projects', 'shop', 'web');
  mkdirSync(origin, { recursive: true }); git(origin, 'init', '-q', '--bare', '-b', 'main');
  mkdirSync(repo, { recursive: true }); git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'index.html'), '<p>shop</p>\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start'); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');

  const events: string[] = [];
  const r: any = { ev: (_k: string, x: string) => events.push(x) };
  const t: any = { id: 501, repo: 'shop/api', also: ['shop/web'] };
  const s = await openSide(r, t, {} as any, 'shop/web', 'sb/task-501');
  assert.equal(s.wt, join(root, 'wt', '501-shop+web'));
  assert.deepEqual([s.name, s.origin, s.base, s.startRef], ['shop/web', true, 'main', 'origin/main']);
  assert.equal(git(s.wt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'sb/task-501');

  // Nothing changed there: nothing to save, nothing pushed.
  assert.equal(await pushSide(r, t, s, 'sb/task-501'), true);
  assert.equal(git(origin, 'branch', '--list', 'sb/task-501'), '');

  // The agent changed it: the work is committed and pushed to the task's branch.
  writeFileSync(join(s.wt, 'index.html'), '<p>shop, with a wishlist</p>\n');
  assert.equal(await pushSide(r, t, s, 'sb/task-501'), true, events.join('\n'));
  assert.match(git(origin, 'log', '-1', '--format=%s', 'sb/task-501'), /^WIP: switchboard task #501/);

  await closeSides([s], 'sb/task-501', true);
  assert.equal(existsSync(s.wt), false);
  assert.equal(readFileSync(join(repo, 'index.html'), 'utf8'), '<p>shop</p>\n'); // the user's checkout untouched
  assert.equal(git(repo, 'branch', '--list', 'sb/task-501'), '');
});

test('a project that is not checked out here is refused before any work starts', async () => {
  const { openSide } = await import('../src/worker.ts');
  await assert.rejects(openSide({ ev() {} } as any, { id: 502 } as any, {} as any, 'shop/missing', 'sb/task-502'), /not a git repo/);
});

test('a held task that is discarded: its worktree in another project goes, with the branch here and at origin', async () => {
  const { openSide, pushSide, discardSides } = await import('../src/worker.ts');
  const origin = join(root, 'api.git'), repo = join(root, 'projects', 'shop', 'api');
  mkdirSync(origin, { recursive: true }); git(origin, 'init', '-q', '--bare', '-b', 'main');
  mkdirSync(repo, { recursive: true }); git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start'); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', '-u', 'origin', 'main');
  const r: any = { ev() {} }, t: any = { id: 503 };
  const s = await openSide(r, t, {} as any, 'shop/api', 'sb/task-503');
  writeFileSync(join(s.wt, 'a.txt'), 'b\n');
  assert.equal(await pushSide(r, t, s, 'sb/task-503'), true);
  assert.notEqual(git(origin, 'branch', '--list', 'sb/task-503'), '');
  await discardSides(503, 'sb/task-503');
  assert.equal(existsSync(s.wt), false);
  assert.equal(git(repo, 'branch', '--list', 'sb/task-503'), '');
  assert.equal(git(origin, 'branch', '--list', 'sb/task-503'), '');
});

test('a task that moved Macs: a missing branch elsewhere is fine, a failed fetch stops it', async () => {
  const { openSide, closeSides } = await import('../src/worker.ts');
  const origin = join(root, 'ios.git'), repo = join(root, 'projects', 'shop', 'ios');
  mkdirSync(origin, { recursive: true }); git(origin, 'init', '-q', '--bare', '-b', 'main');
  mkdirSync(repo, { recursive: true }); git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start'); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'push', '-q', '-u', 'origin', 'main');
  // Never pushed there: it starts fresh.
  const s = await openSide({ ev() {} } as any, { id: 504 } as any, { movedHost: true } as any, 'shop/ios', 'sb/task-504');
  await closeSides([s], 'sb/task-504', true);
  // Origin can't be reached: refused, so the saved work is never silently left out.
  git(repo, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
  await assert.rejects(openSide({ ev() {} } as any, { id: 505 } as any, { movedHost: true } as any, 'shop/ios', 'sb/task-505'), /couldn't fetch sb\/task-505 of shop\/ios/);
});

test('uniqueSideRepos drops symlinked aliases that resolve to the same repo', async () => {
  const { uniqueSideRepos } = await import('../src/worker.ts');
  const projects = join(root, 'projects');
  const target = join(projects, 'poker', 'thayerpoker');
  const ios = join(projects, 'ios', 'thayerpoker');
  mkdirSync(target, { recursive: true });
  mkdirSync(ios, { recursive: true });
  symlinkSync(target, join(projects, 'thayerpoker'));
  assert.deepEqual(uniqueSideRepos('poker/thayerpoker', ['ios/thayerpoker', 'thayerpoker', 'ios/thayerpoker'], projects), ['ios/thayerpoker']);
});
