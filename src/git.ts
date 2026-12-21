// Git and shell helpers for task worktrees. Never touches the repo's own checkout or its main branch locally:
// work happens on sb/task-N in ~/.switchboard/wt/N, and merges reach main only by pushing to origin.
import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, symlinkSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export interface Sh { code: number; out: string; err: string }

export function sh(cmd: string, args: string[], cwd: string, timeoutMs = 120000, env?: NodeJS.ProcessEnv): Promise<Sh> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 32 << 20, env: env ?? process.env }, (e: any, out, err) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: String(out), err: String(err) });
    });
  });
}

export const git = (cwd: string, ...args: string[]) => sh('git', args, cwd);

// Run a shell command line (test suites, deploys), keeping only the tail of the output.
export function shell(line: string, cwd: string, timeoutMs: number, env?: Record<string, string>): Promise<Sh> {
  return new Promise((resolve) => {
    const p = spawn('/bin/bash', ['-lc', line], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: env ? { ...process.env, ...env } : process.env });
    let out = '';
    const keep = (d: Buffer) => { out = (out + d).slice(-20000); };
    p.stdout.on('data', keep);
    p.stderr.on('data', keep);
    const t = setTimeout(() => { p.kill('SIGTERM'); out += '\n[switchboard: test command timed out]'; }, timeoutMs);
    p.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? 1, out, err: '' }); });
  });
}

/** The origin URL in a checkout's .git/config, read from the file so a device with many projects starts no git
 *  process for each. Null when it has none. */
export function originUrl(repo: string): string | null {
  let text = '';
  try { text = readFileSync(join(repo, '.git', 'config'), 'utf8'); } catch { return null; }
  let origin = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) { origin = /^\[remote\s+"origin"\]/.test(line); continue; }
    const m = origin ? /^url\s*=\s*(.+)$/.exec(line) : null;
    if (m) return m[1].trim().replace(/^"(.*)"$/, '$1');
  }
  return null;
}

export async function hasOrigin(repo: string): Promise<boolean> {
  return (await git(repo, 'remote', 'get-url', 'origin')).code === 0;
}

export async function baseBranch(repo: string, configured: string | null): Promise<string> {
  if (configured) return configured;
  const r = await git(repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  if (r.code === 0 && r.out.trim()) return r.out.trim().replace(/^origin\//, '');
  for (const b of ['main', 'master']) if ((await git(repo, 'rev-parse', '--verify', '-q', `refs/heads/${b}`)).code === 0) return b;
  return (await git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).out.trim() || 'main';
}

// Dependency folders are symlinked from the main checkout so worktrees don't each reinstall (disk is tight).
const SHARED = ['node_modules', '.venv', 'venv', 'Pods', '.build'];

export async function makeWorktree(repo: string, wt: string, branch: string, base: string, origin: boolean): Promise<void> {
  if (existsSync(join(wt, '.git'))) return; // retry of the same task: keep its work
  if (origin) await git(repo, 'fetch', '-q', 'origin', base);
  const start = origin ? `origin/${base}` : base;
  let r = await git(repo, 'worktree', 'add', '-q', '-b', branch, wt, start);
  if (r.code !== 0 && /already exists/.test(r.err)) r = await git(repo, 'worktree', 'add', '-q', wt, branch);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.err.trim()}`);
  for (const d of SHARED) {
    const src = join(repo, d);
    const dst = join(wt, d);
    if (existsSync(src) && !existsSync(dst)) {
      const tracked = (await git(repo, 'ls-files', '--error-unmatch', d)).code === 0;
      if (!tracked) try { symlinkSync(src, dst); } catch {}
    }
  }
}

export async function removeWorktree(repo: string, wt: string, branch: string, deleteBranch: boolean) {
  await git(repo, 'worktree', 'remove', '--force', wt);
  if (existsSync(wt)) rmSync(wt, { recursive: true, force: true });
  await git(repo, 'worktree', 'prune');
  if (deleteBranch) await git(repo, 'branch', '-D', branch);
}

export async function changedFiles(wt: string): Promise<string[]> {
  const r = await git(wt, 'status', '--porcelain');
  return r.out.split('\n').filter(Boolean).filter((l) => !SHARED.some((d) => l.slice(3).replace(/\/$/, '') === d));
}

export async function diffText(wt: string, base: string, maxChars = 60000): Promise<{ text: string; lines: number }> {
  await git(wt, 'add', '-A', '--', '.', ...SHARED.map((d) => `:(exclude)${d}`));
  const r = await git(wt, 'diff', '--cached', base === 'HEAD' ? 'HEAD' : base);
  const lines = r.out.split('\n').filter((l) => /^[+-][^+-]/.test(l)).length;
  return { text: r.out.length > maxChars ? r.out.slice(0, maxChars) + '\n[diff truncated]' : r.out, lines };
}

// Pick a test command: explicit config, else package.json "test", pytest, or `make test`.
export function detectTest(wt: string, configured: string | null): string | null {
  if (configured !== null && configured !== undefined) return configured || null;
  const pj = join(wt, 'package.json');
  if (existsSync(pj)) {
    try {
      const t = JSON.parse(readFileSync(pj, 'utf8')).scripts?.test;
      if (t && !/no test specified/.test(t)) return 'npm test --silent';
    } catch {}
  }
  if (['pytest.ini', 'conftest.py'].some((f) => existsSync(join(wt, f))) || existsSync(join(wt, 'tests'))) {
    if (existsSync(join(wt, 'pyproject.toml')) || existsSync(join(wt, 'pytest.ini')) || existsSync(join(wt, 'conftest.py'))) return 'python3 -m pytest -q -x';
  }
  const mk = join(wt, 'Makefile');
  if (existsSync(mk) && /^test:/m.test(readFileSync(mk, 'utf8'))) return 'make test';
  return null;
}

/** Why a test run never got to the tests: the runner itself isn't on this machine ("No module named pytest",
 *  "make: command not found"). That is the machine's setup, not the change, so it is not a test failure an agent
 *  could fix. '' when the tests ran. */
export function testRunnerMissing(code: number, out: string): string {
  if (code === 0) return '';
  const tail = out.slice(-4000);
  const m = /No module named '?(pytest|unittest|nose2?|tox)'?\b|\b(pytest|tox|make|npm|node|python3?|uv|poetry|cargo|go): (?:command )?not found\b/i.exec(tail);
  if (!m) return '';
  // Only when the output is about the runner, not a test that imports something missing.
  if (/\b(?:passed|failed|error)s?\b.*\bin \d|collected \d+ items?|^\s*(?:FAIL|PASS)\b|# (?:pass|fail) \d/im.test(tail)) return '';
  return `${m[1] || m[2]} isn't installed here`;
}

export function isSymlink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** Git settings for a deploy run in a task's worktree. Its branch (sb/task-N) tracks origin/main, so a deploy
 *  script's bare `git push` would refuse under push.default=simple; pushing to the upstream sends main, which the
 *  merge has already pushed. */
export const DEPLOY_GIT_ENV: Record<string, string> = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'push.default', GIT_CONFIG_VALUE_0: 'upstream' };

/** The commit subject an agent gave in its summary's last "Commit: ..." line, without markdown; null if none. */
export function commitSubject(text: string | null | undefined): string | null {
  const lines = [...String(text ?? '').matchAll(/^[\s>*_-]*commit(?: subject| message)?[*_]*\s*:[*_]*\s*(.+)$/gim)];
  if (!lines.length) return null;
  const s = lines[lines.length - 1][1].replace(/[`*]/g, '').replace(/^["'“”]+|["'“”.]+$/g, '').replace(/\s+/g, ' ').trim();
  if (s.length < 8) return null;
  return s.length <= 72 ? s : s.slice(0, 71).replace(/\s+\S*$/, '') + '…';
}

/** A diff whose paths are put under a folder name ("src/a.ts" → "ai/web/src/a.ts"): how a task that changes several
 *  projects shows one combined change. */
export function prefixDiff(text: string, dir: string): string {
  const d = dir.replace(/\/+$/, '');
  return text
    .replace(/^diff --git a\/(.*) b\/(.*)$/gm, (_m, a, b) => `diff --git a/${d}/${a} b/${d}/${b}`)
    .replace(/^(---|\+\+\+) ([ab])\/(.*)$/gm, (_m, s, side, p) => `${s} ${side}/${d}/${p}`)
    .replace(/^(rename|copy) (from|to) (.*)$/gm, (_m, k, w, p) => `${k} ${w} ${d}/${p}`);
}

/** Where a task's worktree for another project it changes lives, beside its main one: wt/77-ai+web. The "/" becomes
 *  "+", which no repo name has, so two repos never share one (ai/web and ai-web are 77-ai+web and 77-ai-web). */
export const sideWorktree = (root: string, id: number, repo: string) => join(root, `${id}-${repo.replace(/\//g, '+')}`);
