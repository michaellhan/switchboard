// switchboard worker: runs on each Mac, claims tasks from the daemon when this machine has room,
// runs them in a git worktree on the chosen vendor, tests, gets a second-vendor review, then merges or opens a PR.
import { readFileSync, existsSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, hostname, loadavg, cpus } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claudeDriver } from './drivers/claude.ts';
import { codexDriver } from './drivers/codex.ts';
import { agyDriver } from './drivers/agy.ts';
import type { Driver, RunResult } from './drivers/types.ts';
import { CodexClient } from './readers/codex.ts';
import * as G from './git.ts';
import { REVIEW_SCHEMA, reviewPrompt, cleanReview, fixPrompt, type Review } from './review.ts';
import type { Task } from './tasks.ts';
import { repoRule } from './repos.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = homedir();
const PROJECTS = process.env.SB_PROJECTS ?? join(HOME, 'projects');
const WT = join(HOME, '.switchboard', 'wt');
const client = loadClient();
const HOST = process.env.SB_WORKER_HOST ?? client.host ?? hostname().split('.')[0];
const URL_ = (process.env.SB_URL ?? client.url ?? 'http://127.0.0.1:7788').replace(/\/$/, '');
const TOKEN = process.env.SB_TOKEN ?? client.token ?? '';
const now = () => Math.floor(Date.now() / 1000);
// The ChatGPT desktop app ships the official Codex CLI; use it when codex isn't installed on PATH.
const BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';

function loadClient(): any {
  try { return JSON.parse(readFileSync(join(HOME, '.switchboard', 'client.json'), 'utf8')); } catch { return {}; }
}
const reposCfg = () => JSON.parse(readFileSync(join(ROOT, 'config', 'repos.json'), 'utf8'));

async function api(method: string, path: string, body?: any): Promise<any> {
  const r = await fetch(URL_ + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN, 'x-sb-host': HOST },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

// --- capabilities ------------------------------------------------------------
function onPath(cmd: string) {
  return (process.env.PATH ?? '').split(':').some((d) => d && existsSync(join(d, cmd)));
}

function run(cmd: string, args: string[], timeoutMs = 30000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', cwd: HOME }, (e: any, out, err) =>
    resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${out}\n${err}` })));
}

// Which vendors this machine is signed in to. Never reads or copies their credentials.
async function vendorsAvailable(): Promise<string[]> {
  if (process.env.SB_VENDORS) return process.env.SB_VENDORS.split(',').map((x) => x.trim()).filter(Boolean); // testing / opting a vendor out
  const v: string[] = [];
  const [c, x, a] = await Promise.all([
    onPath('claude') ? run('claude', ['auth', 'status']) : null,
    onPath('codex') || CODEX_BIN !== 'codex' ? run(CODEX_BIN, ['login', 'status']) : null,
    onPath('agy') ? run('agy', ['-p', '/usage', '--output-format', 'text'], 60000) : null,
  ]);
  if (c && /"loggedIn":\s*true/.test(c.out)) v.push('claude');
  if (x && x.code === 0 && /logged in/i.test(x.out) && !/not logged in/i.test(x.out)) v.push('codex');
  if (a && a.code === 0 && /\d+\s*%/.test(a.out) && !/sign in|log ?in|authenticat/i.test(a.out)) v.push('agy');
  return v;
}

function listRepos(): string[] {
  const out: string[] = [];
  const isRepo = (p: string) => existsSync(join(p, '.git'));
  for (const a of readdirSync(PROJECTS)) {
    const pa = join(PROJECTS, a);
    try { if (!statSync(pa).isDirectory()) continue; } catch { continue; }
    if (G.isSymlink(pa)) continue;
    if (isRepo(pa)) { out.push(a); continue; }
    for (const b of readdirSync(pa)) {
      const pb = join(pa, b);
      if (!G.isSymlink(pb) && isRepo(pb)) out.push(`${a}/${b}`);
    }
  }
  return out.sort();
}

function freeMemPct(): number {
  try {
    const m = execFileSync('memory_pressure', [], { encoding: 'utf8', timeout: 5000 }).match(/free percentage:\s*(\d+)%/);
    return m ? Number(m[1]) : 50;
  } catch { return 50; }
}

const CODEX_BIN = process.env.SB_CODEX_BIN ?? (onPath('codex') || !existsSync(BUNDLED_CODEX) ? 'codex' : BUNDLED_CODEX);

let caps = { vendors: [] as string[], repos: [] as string[], xcode: false, at: 0 };
async function refreshCaps() {
  caps = { vendors: await vendorsAvailable(), repos: listRepos(), xcode: existsSync('/Applications/Xcode.app'), at: now() };
}

// --- drivers -----------------------------------------------------------------
const codexClient = new CodexClient((snaps) => { api('POST', '/api/quota/snapshots', { snaps }).catch(() => {}); }, CODEX_BIN);
const DRIVERS: Record<string, Driver> = { claude: claudeDriver(), codex: codexDriver(codexClient), agy: agyDriver() };

// --- task execution --------------------------------------------------------
const running = new Map<number, Promise<void>>();

class Run {
  t: Task;
  log: { kind: string; text: string; at: number }[] = [];
  flushing = false;
  ac = new AbortController();
  timer: NodeJS.Timeout;
  constructor(t: Task) {
    this.t = t;
    this.timer = setInterval(() => this.flush(), 2000);
  }
  ev(kind: string, text: string) { this.log.push({ kind, text, at: now() }); }
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    const batch = this.log.splice(0);
    try {
      const r = await api('POST', `/api/tasks/${this.t.id}/events`, { events: batch, heartbeat: true });
      if (r?.cancelled && !this.ac.signal.aborted) { this.ac.abort(); console.log(`task ${this.t.id}: cancelled`); }
    }
    catch { this.log.unshift(...batch); }
    this.flushing = false;
  }
  async set(patch: Partial<Task>) {
    Object.assign(this.t, patch);
    await api('POST', `/api/tasks/${this.t.id}/update`, patch).catch((e) => this.ev('error', `update failed: ${e.message}`));
  }
  async approve(vendor: string, summary: string, detail: string): Promise<boolean> {
    const { id } = await api('POST', '/api/approvals', { taskId: this.t.id, vendor, summary, detail });
    const deadline = Date.now() + 30 * 60000;
    while (Date.now() < deadline && !this.ac.signal.aborted) {
      await new Promise((r) => setTimeout(r, 3000));
      const a = await api('GET', `/api/approvals/${id}`).catch(() => null);
      if (a?.decision) return a.decision === 'allow';
      if (a?.cancelled) return false;
    }
    if (this.ac.signal.aborted) return false;
    await api('POST', `/api/approvals/${id}/decide`, { decision: 'deny' }).catch(() => {});
    this.ev('approval', 'no answer within 30 minutes: denied');
    return false;
  }
  async done(patch: Partial<Task>) {
    clearInterval(this.timer);
    await this.flush();
    await this.set(patch);
  }
}

const TASK_RULES = [
  'You are working in a git worktree created for this task by switchboard. Make the change the task asks for.',
  'Run the checks that matter for it (tests, type checks, a build) and fix what you break. Run them directly, not through calm or heavy:',
  'switchboard already runs the full test suite under calm after you finish, and anything outside this worktree needs a human approval.',
  'Do not commit, push, or switch branches: switchboard commits, reviews and merges your work.',
  'Finish with a short summary of what you changed and anything left undone.',
].join('\n');

async function runTask(t: Task, plan: { vendor: string; model: string; billing: string; reviewer: any; budgetUsd: number }) {
  const r = new Run(t);
  const rule = repoRule(reposCfg(), t.repo);
  const repo = join(PROJECTS, t.repo);
  const wt = join(WT, String(t.id));
  const branch = `sb/task-${t.id}`;
  const timeoutMs = (reposCfg().task?.timeout_min ?? 90) * 60000;
  try {
    mkdirSync(WT, { recursive: true });
    const origin = await G.hasOrigin(repo);
    const base = await G.baseBranch(repo, rule.base ?? null);
    const startRef = origin ? `origin/${base}` : base;
    await G.makeWorktree(repo, wt, branch, base, origin);
    await r.set({ branch });
    r.ev('info', `worktree ${wt} on ${branch} from ${startRef}; ${plan.vendor}/${plan.model} on ${HOST}`);

    // 1. Implement, handing off to the next vendor if this one hits its limit.
    let vendor = plan.vendor, model = plan.model, billing = plan.billing;
    let session: string | null = t.sessionId;
    let prompt = `${t.prompt}\n\n${TASK_RULES}`;
    let res: RunResult | null = null;
    const tried: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await DRIVERS[vendor].run({
        cwd: wt, prompt, model, billing: billing as any, sessionId: session, timeoutMs,
        budgetUsd: plan.budgetUsd, signal: r.ac.signal,
        onEvent: (k, x) => r.ev(k, x),
        approve: (s, d) => r.approve(vendor, s, d),
        onQuota: (snaps) => { api('POST', '/api/quota/snapshots', { snaps }).catch(() => {}); },
      });
      if (r.ac.signal.aborted) break;
      if (res.costUsd > 0) await api('POST', '/api/spend', { vendor, usd: res.costUsd, note: `task ${t.id}` }).catch(() => {});
      await r.set({ sessionId: res.sessionId, attempts: (t.attempts ?? 0) + 1 });
      if (!res.rateLimited) break;
      tried.push(vendor);
      r.ev('limit', `${vendor} hit its usage limit; handing off`);
      await api('POST', '/api/quota/mark-limited', { vendor }).catch(() => {});
      const next = await api('POST', `/api/tasks/${t.id}/reroute`, { exclude: tried, vendors: caps.vendors }).catch(() => null);
      if (!next?.pick) { await r.done({ status: 'held', result: `all available vendors are at their limits (${tried.join(', ')}); press Retry after a reset` }); return; }
      const d = await G.diffText(wt, startRef, 20000);
      prompt = `${t.prompt}\n\n${TASK_RULES}\n\nAnother agent (${vendor}) started this task and stopped at its usage limit. Its work so far is already in this worktree:\n\n${d.text || '(no changes yet)'}\n\nContinue from here.`;
      vendor = next.pick.vendor; model = next.pick.model; billing = next.pick.billing; session = null;
      await r.set({ vendor, model, billing });
    }
    if (r.ac.signal.aborted) { await r.done({}); return; }
    if (!res || !res.ok) { await r.done({ status: 'failed', result: res?.error ?? 'no result' }); return; }
    r.ev('result', res.text.slice(0, 4000));

    // 2. Anything to ship?
    let changed = await G.changedFiles(wt);
    if (changed.length === 0 && (await G.git(wt, 'rev-list', '--count', `${startRef}..HEAD`)).out.trim() === '0') {
      await r.done({ status: 'no_changes', result: res.text.slice(0, 4000) });
      await G.removeWorktree(repo, wt, branch, true);
      return;
    }

    // 3. Test, review, optionally one fix round.
    const testCmd = G.detectTest(wt, rule.test ?? null);
    const runTests = async () => {
      if (!testCmd) return { ran: false, ok: false, out: '' };
      await r.set({ status: 'testing' });
      const wrapped = onPath('calm') ? `calm ${testCmd}` : testCmd;
      r.ev('info', `testing: ${wrapped}`);
      const s = await G.shell(wrapped, wt, 25 * 60000);
      r.ev(s.code === 0 ? 'info' : 'error', `tests ${s.code === 0 ? 'passed' : `failed (exit ${s.code})`}\n${s.out.slice(-3000)}`);
      return { ran: true, ok: s.code === 0, out: s.out.slice(-6000) };
    };
    let tests = await runTests();
    let review: Review | null = null;
    const reviewOnce = async () => {
      const rv = plan.reviewer;
      if (!rv || !caps.vendors.includes(rv.vendor) || rv.vendor === vendor) { r.ev('info', 'no second-vendor reviewer available on this machine; skipping review'); return null; }
      const d = await G.diffText(wt, startRef);
      if (d.lines < (reposCfg().task?.review_min_diff_lines ?? 1)) return null;
      await r.set({ status: 'reviewing' });
      r.ev('info', `review by ${rv.vendor}/${rv.model}`);
      const out = await DRIVERS[rv.vendor].run({
        cwd: wt, prompt: reviewPrompt(t.prompt, d.text, tests.ran ? `${tests.ok ? 'PASSED' : 'FAILED'}\n${tests.out}` : ''),
        model: rv.model, billing: 'subscription', readOnly: true, schema: REVIEW_SCHEMA, timeoutMs: 20 * 60000, signal: r.ac.signal,
        onEvent: () => {}, approve: async () => false,
      });
      if (!out.ok) { r.ev('error', `review failed: ${out.error}`); return null; }
      const cr = cleanReview(out.structured, `${rv.vendor}/${rv.model}`, await G.changedFiles(wt));
      if (!cr) { r.ev('error', 'reviewer answer did not match the schema'); return null; }
      r.ev('review', `${cr.verdict}: ${cr.summary}\n${cr.findings.map((f) => `[${f.severity}] ${f.file}:${f.line} ${f.claim}`).join('\n')}${cr.dropped ? `\n(${cr.dropped} findings dropped for missing evidence)` : ''}`);
      return cr;
    };
    review = await reviewOnce();
    const rounds = reposCfg().task?.fix_rounds ?? 1;
    for (let i = 0; i < rounds && (review?.verdict === 'request_changes' || (tests.ran && !tests.ok)); i++) {
      await r.set({ status: 'running' });
      const why = [review?.verdict === 'request_changes' ? fixPrompt(review) : '', tests.ran && !tests.ok ? `The test command \`${testCmd}\` fails:\n${tests.out.slice(-3000)}` : ''].filter(Boolean).join('\n\n');
      r.ev('info', 'fix round');
      const fix = await DRIVERS[vendor].run({
        cwd: wt, prompt: `${why}\n\n${TASK_RULES}`, model, billing: billing as any, sessionId: res.sessionId, timeoutMs,
        budgetUsd: plan.budgetUsd, signal: r.ac.signal, onEvent: (k, x) => r.ev(k, x), approve: (s, d) => r.approve(vendor, s, d),
      });
      if (fix.costUsd > 0) await api('POST', '/api/spend', { vendor, usd: fix.costUsd, note: `task ${t.id} fix` }).catch(() => {});
      if (!fix.ok) { r.ev('error', `fix round failed: ${fix.error}`); break; }
      tests = await runTests();
      review = await reviewOnce();
    }

    if (r.ac.signal.aborted) { await r.done({}); return; }
    // 4. Commit.
    await r.set({ status: 'merging', review: review ? JSON.stringify(review) : null });
    changed = await G.changedFiles(wt);
    const title = t.prompt.split('\n')[0].slice(0, 70);
    const body = [
      `switchboard task #${t.id}: ${vendor}/${model} on ${HOST}`,
      tests.ran ? `Tests (${testCmd}): ${tests.ok ? 'passed' : 'FAILED'}` : 'Tests: none found',
      review ? `Review by ${review.reviewer}: ${review.verdict}${review.findings.length ? ` (${review.findings.length} findings)` : ''}` : 'Review: skipped',
    ].join('\n');
    if (changed.length) {
      await G.diffText(wt, startRef, 1); // stages everything except shared dependency folders
      const c = await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title, '-m', body);
      if (c.code !== 0) throw new Error(`commit failed: ${c.err || c.out}`);
    }

    // 5. Merge, PR, or keep local.
    const testsOk = tests.ran ? tests.ok : false;
    const reviewOk = review?.verdict === 'approve';
    // Auto-merge needs a clean review from a second vendor, and passing tests when the repo has them.
    const autoOk = rule.auto_merge && reviewOk && (tests.ran ? testsOk : true);
    if (!origin) {
      await r.done({ status: 'done_local', result: `committed on local branch ${branch} (repo has no origin)`, url: null });
      return;
    }
    if (autoOk) {
      for (let i = 0; i < 2; i++) {
        await G.git(wt, 'fetch', '-q', 'origin', base);
        const rb = await G.git(wt, 'rebase', '-q', `origin/${base}`);
        if (rb.code !== 0) { await G.git(wt, 'rebase', '--abort'); break; }
        const p = await G.git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${base}`);
        if (p.code === 0) {
          const sha = (await G.git(wt, 'rev-parse', '--short', 'HEAD')).out.trim();
          await r.done({ status: 'merged', result: `merged into ${base} as ${sha}`, url: sha });
          await G.removeWorktree(repo, wt, branch, true);
          return;
        }
        r.ev('info', `push to ${base} rejected, retrying: ${p.err.trim()}`);
      }
      r.ev('info', 'could not fast-forward main cleanly; opening a PR instead');
    } else {
      r.ev('info', `not auto-merging: ${!rule.auto_merge ? 'repo rule (config/repos.json)' : !review ? 'no second-vendor review ran' : !reviewOk ? 'review requested changes' : 'tests failed'}`);
    }
    const push = await G.git(wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force-with-lease');
    if (push.code !== 0) { await r.done({ status: 'failed', result: `push failed: ${push.err.trim()}` }); return; }
    const prBody = `${body}\n\n${review ? `### Review\n${review.summary}\n\n${review.findings.map((f) => `- **${f.severity}** \`${f.file}:${f.line}\`: ${f.claim}\n  - evidence: ${f.evidence}`).join('\n')}` : ''}\n\n### Agent summary\n${res.text.slice(0, 6000)}`;
    const pr = onPath('gh') ? await G.sh('gh', ['pr', 'create', '--head', branch, '--base', base, '--title', title, '--body', prBody], wt, 60000) : { code: 1, out: '', err: 'gh not installed' };
    const url = pr.code === 0 ? pr.out.trim().split('\n').pop() ?? null : null;
    await r.done({ status: 'pr_open', result: url ? `PR opened: ${url}` : `pushed ${branch} (PR not opened: ${pr.err.trim().slice(0, 300)})`, url });
    await G.removeWorktree(repo, wt, branch, false);
  } catch (e: any) {
    r.ev('error', String(e?.stack ?? e));
    await r.done({ status: 'failed', result: String(e?.message ?? e).slice(0, 2000) });
  }
}

// --- main loop -------------------------------------------------------------
function limits() {
  const l = reposCfg().limits ?? {};
  return { max_running: 2, max_load_per_core: 0.7, min_free_mem_pct: 20, ...(l.default ?? {}), ...(l[HOST] ?? {}) };
}

async function tick() {
  if (now() - caps.at > 600) await refreshCaps();
  const lim = limits();
  const load = loadavg()[0] / cpus().length;
  const mem = freeMemPct();
  const room = running.size < lim.max_running && load < lim.max_load_per_core && mem >= lim.min_free_mem_pct;
  const res = await api('POST', '/api/worker/heartbeat', {
    host: HOST, vendors: caps.vendors, repos: caps.repos, xcode: caps.xcode, running: [...running.keys()],
    load: Number(load.toFixed(2)), freeMemPct: mem, room, maxRunning: lim.max_running, head: gitHead().slice(0, 7),
    apiKey: !!process.env.ANTHROPIC_API_KEY,
  });
  if (res?.task && res?.plan) {
    const t: Task = res.task;
    const p = runTask(t, res.plan).finally(() => running.delete(t.id));
    running.set(t.id, p);
  }
}

function gitHead(): string {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

async function main() {
  await refreshCaps();
  const head = gitHead();
  console.log(`switchboard worker ${HOST} ${head.slice(0, 7)} → ${URL_}; vendors: ${caps.vendors.join(', ') || 'none'}; ${caps.repos.length} repos`);
  for (;;) {
    try { await tick(); } catch (e: any) { console.error(`tick: ${e.message}`); }
    // Pick up deploys (repo-sync / git pull) only when idle, so running tasks are never cut off.
    if (running.size === 0 && head && gitHead() && gitHead() !== head) { console.log('new code; restarting'); codexClient.stop(); process.exit(0); }
    await new Promise((r) => setTimeout(r, 10000));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
