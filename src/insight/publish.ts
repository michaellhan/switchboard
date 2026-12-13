// Putting a shared page on the user's site, and taking it down again. Three ways, chosen in config/share.json:
//
//   dry     write it to a folder on this Mac and publish nothing (the default, and what the tests use)
//   git     the site is a git repo that a push deploys (GitHub Pages): keep a small clone of our own that only
//           holds the shared pages' folder, commit the page there and push. The user's working checkout of the
//           site is never touched. Unshare removes the page from the site, but the commit that added it stays in
//           the repo's history, so with a public repo it is not a true delete.
//   worker  hand the page to a small Cloudflare Worker (deploy/share-worker) that keeps shared pages in a
//           bucket and serves them under the site's address. Unshare deletes the object: a true delete.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

export interface ShareCfg {
  mode: 'dry' | 'git' | 'worker';
  /** Where the site is on the web, without a trailing slash. */
  base_url: string;
  /** The folder on the site that holds shared pages. */
  path: string;
  dry_dir?: string;
  git?: { remote: string; branch?: string; dir?: string; name?: string; email?: string };
  worker?: { endpoint: string; token_file?: string };
}

export interface Published { url: string; dryRun: boolean; note: string }
export interface Publisher {
  mode: string;
  dryRun: boolean;
  /** One line for the person about to publish: where the page will go. */
  where: string;
  publish(slug: string, html: string): Promise<Published>;
  unpublish(slug: string): Promise<{ note: string }>;
}

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** A name nobody can guess: 26 letters and digits, about 134 bits. */
export function newSlug(len = 26): string {
  let out = '';
  while (out.length < len) for (const b of randomBytes(len * 2)) { if (b < 252 && out.length < len) out += ALPHABET[b % 36]; }
  return out;
}
export const SLUG_RE = /^[a-z0-9]{24,64}$/;

export function shareCfg(root: string, env: NodeJS.ProcessEnv = process.env): ShareCfg {
  let j: any = {};
  try { j = JSON.parse(readFileSync(join(root, 'config', 'share.json'), 'utf8')); } catch {}
  const mode = env.SB_SHARE_MODE ?? j.mode;
  return {
    mode: mode === 'git' || mode === 'worker' ? mode : 'dry',
    base_url: String(j.base_url ?? 'https://example.invalid').replace(/\/+$/, ''),
    path: String(j.path ?? 's').replace(/^\/+|\/+$/g, '') || 's',
    dry_dir: env.SB_SHARE_DIR ?? j.dry_dir,
    git: j.git, worker: j.worker,
  };
}

const urlOf = (cfg: ShareCfg, slug: string) => `${cfg.base_url}/${cfg.path}/${slug}/`;
const check = (slug: string) => { if (!SLUG_RE.test(slug)) throw new Error('bad page name'); };

/** Writes the page into a folder on this Mac. Nothing leaves it. */
export function dryPublisher(cfg: ShareCfg, dir: string): Publisher {
  return {
    mode: 'dry', dryRun: true,
    where: `Test mode: the page is written to ${dir} on this Mac and is not put on the web.`,
    async publish(slug, html) {
      check(slug);
      const d = join(dir, cfg.path, slug);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'index.html'), html);
      return { url: urlOf(cfg, slug), dryRun: true, note: `Test mode: written to ${join(d, 'index.html')}. Nothing was put on the web.` };
    },
    async unpublish(slug) {
      check(slug);
      rmSync(join(dir, cfg.path, slug), { recursive: true, force: true });
      return { note: 'Removed from the test folder.' };
    },
  };
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = 120000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 8 << 20, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (e: any, out, err) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${out}${err}` });
    });
  });
}

/** Commits the page into the site's repo and pushes; the site's own deploy does the rest. */
export function gitPublisher(cfg: ShareCfg, dataDir: string): Publisher {
  const g = cfg.git!;
  const branch = g.branch ?? 'main';
  const dir = g.dir ?? join(dataDir, 'share-site');
  const who = [...(g.name ? ['-c', `user.name=${g.name}`] : []), ...(g.email ? ['-c', `user.email=${g.email}`] : []), '-c', 'commit.gpgsign=false'];
  const git = async (...args: string[]) => {
    const r = await run('git', args, dir);
    if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-')) ?? ''} failed: ${r.out.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`);
    return r.out;
  };
  // A clone of our own that checks out only the shared pages' folder: small, and nobody edits it by hand.
  const ensure = async () => {
    if (existsSync(join(dir, '.git'))) return;
    mkdirSync(dir, { recursive: true });
    const c = await run('git', ['clone', '-q', '--depth', '1', '--filter=blob:none', '--no-checkout', '--branch', branch, g.remote, dir], dataDir, 300000);
    if (c.code !== 0) { rmSync(dir, { recursive: true, force: true }); throw new Error(`couldn't clone the site: ${c.out.trim().split('\n').pop()?.slice(0, 300)}`); }
    await git('sparse-checkout', 'set', '--no-cone', `/${cfg.path}/`);
    await git('checkout', '-q', branch);
  };
  const sync = async () => {
    await git('fetch', '-q', '--depth', '1', 'origin', branch);
    await git('reset', '-q', '--hard', 'FETCH_HEAD');
  };
  // One change at a time; the site gets other pushes all day, so a rejected push starts over from its new tip.
  let chain: Promise<unknown> = Promise.resolve();
  const change = <T>(make: () => Promise<boolean>, done: T, message: string): Promise<T> => {
    const p = chain.then(async () => {
      await ensure();
      let last = '';
      for (let i = 0; i < 3; i++) {
        await sync();
        if (!(await make())) return done;
        await git(...who, 'commit', '-q', '-m', message);
        const push = await run('git', ['push', '-q', 'origin', `HEAD:${branch}`], dir);
        if (push.code === 0) return done;
        last = push.out.trim().split('\n').pop() ?? '';
      }
      throw new Error(`couldn't push to the site: ${last.slice(0, 300)}`);
    });
    chain = p.catch(() => {});
    return p;
  };
  return {
    mode: 'git', dryRun: false,
    where: `The page goes to ${cfg.base_url}/${cfg.path}/… by a commit to the site's repo. Anyone with the link can read it.`,
    publish(slug, html) {
      check(slug);
      const rel = join(cfg.path, slug);
      return change(async () => {
        mkdirSync(join(dir, rel), { recursive: true });
        writeFileSync(join(dir, rel, 'index.html'), html);
        await git('add', '--', rel);
        return (await run('git', ['diff', '--cached', '--quiet'], dir)).code !== 0;
      }, { url: urlOf(cfg, slug), dryRun: false, note: 'Pushed to the site. It is live once the site has deployed, usually within a minute.' }, 'Add a shared page');
    },
    unpublish(slug) {
      check(slug);
      const rel = join(cfg.path, slug);
      return change(async () => {
        if (!existsSync(join(dir, rel))) return false;
        await git('rm', '-r', '-q', '--', rel);
        rmSync(join(dir, rel), { recursive: true, force: true });
        return true;
      }, { note: 'Removed from the site. It is gone once the site has deployed, usually within a minute. The repo\'s history still holds the page.' }, 'Remove a shared page');
    },
  };
}

/** Hands the page to the share worker on the site (deploy/share-worker), which keeps it in a bucket. */
export function workerPublisher(cfg: ShareCfg, dataDir: string): Publisher {
  const w = cfg.worker!;
  const endpoint = w.endpoint.replace(/\/+$/, '');
  const token = () => {
    const f = w.token_file ?? join(dataDir, 'share-token');
    try { return readFileSync(f.replace(/^~(?=\/)/, process.env.HOME ?? ''), 'utf8').trim(); } catch { throw new Error(`the share worker's token file is missing (${f})`); }
  };
  const call = async (method: string, slug: string, body?: string) => {
    const r = await fetch(`${endpoint}/${slug}`, { method, body, headers: { authorization: `Bearer ${token()}`, ...(body != null ? { 'content-type': 'text/html; charset=utf-8' } : {}) }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`the share worker answered ${r.status}`);
  };
  return {
    mode: 'worker', dryRun: false,
    where: `The page goes to ${cfg.base_url}/${cfg.path}/… Anyone with the link can read it.`,
    async publish(slug, html) { check(slug); await call('PUT', slug, html); return { url: urlOf(cfg, slug), dryRun: false, note: 'Published.' }; },
    async unpublish(slug) { check(slug); await call('DELETE', slug); return { note: 'Deleted.' }; },
  };
}

export function publisher(cfg: ShareCfg, dataDir: string): Publisher {
  if (cfg.mode === 'git' && cfg.git?.remote) return gitPublisher(cfg, dataDir);
  if (cfg.mode === 'worker' && cfg.worker?.endpoint) return workerPublisher(cfg, dataDir);
  return dryPublisher(cfg, cfg.dry_dir ?? join(dataDir, 'share-dry'));
}
