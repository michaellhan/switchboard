// switchboard worker: runs on each Mac (and on a Linux server, bin/server-setup), claims tasks from the daemon when this machine has room,
// runs them in a git worktree on the chosen vendor, tests, gets a second-vendor review, then merges into main and deploys.
import { readFileSync, existsSync, readdirSync, realpathSync, statSync, mkdirSync, symlinkSync, writeFileSync, rmdirSync, rmSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { homedir, hostname } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claudeDriver } from './drivers/claude.ts';
import { MULTI, accountDir, accountEnv, accountFolders, isMulti, ownLogin, sharedHere, syncAccount, ACCOUNT_NAME } from './accounts.ts';
import { DEAD_LOGIN, signIn, type SignInJob } from './signin.ts';
import { dropLogin, okLogin, readLogin, writeLogin, type Login } from './logins.ts';
import { MAIN } from './pace.ts';
import { codexDriver } from './drivers/codex.ts';
import { agyDriver } from './drivers/agy.ts';
import { SHOWN, NO_ONE, resetsAtFrom, type Driver, type RunOpts, type RunResult, type SentFile, type Asked } from './drivers/types.ts';
import { asEffort, nearestEffort, agyModel, parseQuestionBlock, parseProseQuestion, stripQuestionBlock, answerMessage, noAnswer, questionRules, type Question } from './control.ts';
import { CodexClient } from './readers/codex.ts';
import * as G from './git.ts';
import { REVIEW_SCHEMA, reviewPrompt, cleanReview, fixPrompt, mustReview, diffFilesSummary, type Review } from './review.ts';
import type { Task } from './tasks.ts';
import { toolRules, parseConnectors, asMode, opening, takeOver, attachNote, withAtts, MODE_RULES, type Mode, type Att } from './session.ts';
import { repoRule } from './repos.ts';
import { resolveModel } from './models.ts';
import { extras, codexArgs, codexEnv, codexHome, readKey, listModels, allowed, type Price } from './extra.ts';
import { readLinks, linkNote, type LinkFile } from './links.ts';
import { Follower, Outbox, showPictures, renderShots, shrinkPic, uploadFile, showRules, startRules, startTasks, type TaskBody } from './follow.ts';
import { checkRunner } from './features/automation-check.ts';
import { card, asksOnly, type Card } from './guess.ts';
import { ARCH, MACHINE, PLATFORM, cpuLoad, defaultRole, freeMemPct, isMac, isWindows, sandboxWorks, toJpeg, type WorkerRole } from './machine.ts';
import { CLOSED_RULES, canAccess, howToOpen, needsAccess, openRules, stripNeeds, sweepAccess, wantsAccess } from './access.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HOME = homedir();
const PROJECTS = process.env.SB_PROJECTS ?? join(HOME, 'projects');
const WT = process.env.SB_WT ?? join(HOME, '.switchboard', 'wt');
const ATTACH = join(HOME, '.switchboard', 'attach'); // files users sent with their prompts, one folder per task
const OUTBOX = join(HOME, '.switchboard', 'outbox'); // pictures agents save for the user to see, one folder per task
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
const routingCfg = () => JSON.parse(readFileSync(join(ROOT, 'config', 'routing.json'), 'utf8'));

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
  const exts = isWindows ? ['', '.exe', '.cmd', '.bat'] : [''];
  return (process.env.PATH ?? '').split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, cmd + e))));
}

function run(cmd: string, args: string[], timeoutMs = 30000, env: Record<string, string | undefined> = {}): Promise<{ code: number; out: string }> {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete e[k]; else e[k] = v; }
  return new Promise((resolve) => execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', cwd: HOME, env: e }, (err: any, out, stderr) =>
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: `${out}\n${stderr}` })));
}

const claudeIn = (out: string) => /"loggedIn":\s*true/.test(out);
const codexIn = (r: { code: number; out: string }) => r.code === 0 && /logged in/i.test(r.out) && !/not logged in/i.test(r.out);

export interface ProbeDeps {
  hasClaude?: boolean;
  hasCodex?: boolean;
  hasAgy?: boolean;
  folders?: (v: 'claude' | 'codex') => string[];
  sync?: (v: 'claude' | 'codex', name: string) => void;
  checkClaude?: (account: string) => Promise<boolean>;
  checkCodex?: (account: string) => Promise<boolean>;
  checkAgy?: () => Promise<boolean>;
}

/** Which vendors and accounts this machine is signed in to. A multi-account vendor (Claude, Codex) stays
 *  available whenever ANY of its logins is signed in, even if the main CLI login is signed out. Never reads
 *  or copies credentials. */
export async function probeVendors(deps: ProbeDeps = {}): Promise<{ vendors: string[]; accounts: Record<string, string[]> }> {
  if (process.env.SB_VENDORS && !Object.keys(deps).length) {
    const vendors = process.env.SB_VENDORS.split(',').map((x) => x.trim()).filter(Boolean); // testing / opting a vendor out
    const accounts: Record<string, string[]> = {};
    for (const v of MULTI) if (vendors.includes(v)) accounts[v] = [MAIN];
    return { vendors, accounts };
  }
  if (!Object.keys(deps).length && !sandboxWorks()) {
    console.error('bubblewrap can\'t make a sandbox here, so no agent runs: run bin/server-setup again');
    return { vendors: [], accounts: {} };
  }
  const hasClaude = deps.hasClaude ?? onPath('claude');
  const hasCodex = deps.hasCodex ?? (onPath('codex') || CODEX_BIN !== 'codex');
  const hasAgy = deps.hasAgy ?? onPath('agy');
  const folders = deps.folders ?? ((v) => accountFolders(v));
  const sync = deps.sync ?? ((v, name) => { try { syncAccount(v, name); } catch {} });
  const checkClaude = deps.checkClaude ?? (async (account: string) => {
    const env = { CLAUDE_CONFIG_DIR: undefined, CLAUDE_CODE_OAUTH_TOKEN: undefined, ...accountEnv('claude', account) };
    return claudeIn((await run('claude', ['auth', 'status'], 30000, env)).out);
  });
  const checkCodex = deps.checkCodex ?? (async (account: string) => {
    const env = { CODEX_HOME: undefined, ...accountEnv('codex', account) };
    return codexIn(await run(CODEX_BIN, ['login', 'status'], 30000, env));
  });
  const checkAgy = deps.checkAgy ?? (async () => {
    const a = await run('agy', ['-p', '/usage', '--output-format', 'text'], 60000);
    return a.code === 0 && /\d+\s*%/.test(a.out) && !/sign in|log ?in|authenticat/i.test(a.out);
  });

  const probeMulti = async (v: 'claude' | 'codex', present: boolean, check: (a: string) => Promise<boolean>): Promise<string[]> => {
    if (!present) return [];
    const extras = folders(v);
    for (const name of extras) sync(v, name);
    const candidates = [MAIN, ...extras];
    const ok = await Promise.all(candidates.map((name) => check(name).catch(() => false)));
    return candidates.filter((_, i) => ok[i]);
  };

  const [claudeAccounts, codexAccounts, agyOk] = await Promise.all([
    probeMulti('claude', hasClaude, checkClaude),
    probeMulti('codex', hasCodex, checkCodex),
    hasAgy ? checkAgy().catch(() => false) : Promise.resolve(false),
  ]);
  const vendors: string[] = [];
  const accounts: Record<string, string[]> = {};
  if (claudeAccounts.length) { vendors.push('claude'); accounts.claude = claudeAccounts; }
  if (codexAccounts.length) { vendors.push('codex'); accounts.codex = codexAccounts; }
  if (agyOk) vendors.push('agy');
  return { vendors, accounts };
}

function listRepos(): string[] {
  const out: string[] = [];
  if (!existsSync(PROJECTS)) return out;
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

const CODEX_BIN = process.env.SB_CODEX_BIN ?? (onPath('codex') || !existsSync(BUNDLED_CODEX) ? 'codex' : BUNDLED_CODEX);

// remotes: each project's origin URL, so a device without it can clone it when a task overflows there.
const remotesOf = (repos: string[]) => Object.fromEntries(repos.map((r) => [r, G.originUrl(join(PROJECTS, r))]).filter(([, u]) => u));
let caps = { vendors: [] as string[], accounts: {} as Record<string, string[]>, repos: [] as string[], remotes: {} as Record<string, string>, xcode: false, at: 0, models: {} as Record<string, string[]>, connectors: [] as string[], cards: {} as Record<string, Card> };
// What each repo here is (its README's opening, folders, live address), for the daemon's project guess: sent after
// every refresh, since the daemon's own Mac may not have the repo.
let cardsSent = -1;
async function refreshCaps() {
  const { vendors, accounts } = await probeVendors();
  // The app-server restarts when its flags change, so they are only looked at again while nothing runs.
  if (vendors.includes('codex') && (!caps.at || running.size === 0)) {
    const a = await codexAskArgs(); codexAsks = a.length > 0;
    for (const name of accounts.codex ?? [MAIN]) codexFor(name).configure(a, accountEnv('codex', name));
  }
  const models = await offeredModels(vendors, accounts);
  if (!process.env.SB_VENDORS) await addExtras(vendors, models);
  // The claude.ai connectors (Gmail, Google Calendar, …) this Mac's main Claude Code login has. A failed check keeps the last list.
  // None while that login isn't the user's own: the task goes to another machine or waits.
  let connectors = caps.connectors;
  if (vendors.includes('claude') && (accounts.claude ?? []).includes(MAIN) && await ownLogin()) {
    const r = await run('claude', ['mcp', 'list'], 90000);
    if (r.code === 0) connectors = parseConnectors(r.out);
  } else connectors = [];
  const repos = listRepos(), cards: Record<string, Card> = {};
  for (const r of repos) { try { cards[r] = card(r, PROJECTS); } catch {} }
  caps = { vendors, accounts, repos, remotes: remotesOf(repos), xcode: existsSync('/Applications/Xcode.app'), at: now(), models, connectors, cards };
  sweepAttachments();
}

// --- attachments -------------------------------------------------------------
/** Bring one of the user's files to this Mac. An image no model takes as it is (HEIC from an iPhone, a huge
 *  screenshot) is saved again as a JPEG no wider than 2000 px. */
async function fetchUpload(a: Att, dir: string): Promise<SentFile> {
  const path = join(dir, `${a.id}-${a.name.replace(/[^\w.-]+/g, '_').slice(-80) || 'file'}`);
  if (!existsSync(path)) {
    const r = await fetch(`${URL_}/api/uploads/${a.id}`, { headers: { 'x-sb-token': TOKEN }, signal: AbortSignal.timeout(120000) });
    if (!r.ok) throw new Error(`the daemon answered ${r.status}`);
    writeFileSync(path, Buffer.from(await r.arrayBuffer()));
  }
  if (a.mime.startsWith('image/') && (!SHOWN.test(a.mime) || statSync(path).size > 3_500_000)) {
    const jpg = `${path}.jpg`;
    if (!existsSync(jpg)) await toJpeg(path, jpg);
    if (existsSync(jpg)) return { path: jpg, name: a.name, mime: 'image/jpeg' };
  }
  return { path, name: a.name, mime: a.mime };
}

/** Attachment folders untouched for two weeks go; a later follow-up fetches its files again. */
function sweepAttachments() {
  for (const root of [ATTACH, OUTBOX]) try {
    for (const d of readdirSync(root)) {
      const p = join(root, d);
      if (!running.has(Number(d)) && Date.now() - statSync(p).mtimeMs > 14 * 86400_000) rmSync(p, { recursive: true, force: true });
    }
  } catch {}
}

/** Something the user said to the agent: the words, the files that came with them (on this Mac, and as the daemon knows them). */
type Say = { text: string; files: SentFile[]; atts: Att[] };
const say = (text: string, files: SentFile[] = [], atts: Att[] = []): Say => ({ text, files, atts });
const both = (a: Say | null, b: Say): Say => (a ? { text: `${a.text}\n\n${b.text}`, files: [...a.files, ...b.files], atts: [...a.atts, ...b.atts] } : b);
/** Where a message's files are: the ones the user attached, then the pages its links were read into (src/links.ts). */
const fileNote = (files: SentFile[]) => [attachNote(files.filter((f) => !(f as LinkFile).url)), linkNote(files)].filter(Boolean).join('\n\n');
/** What the agent reads for it: the words, then where the files are. */
const told = (x: Say) => [x.text, fileNote(x.files)].filter(Boolean).join('\n\n');

// Extra model sources this Mac can run now: the hosted API when its key file is present, local Ollama when it
// has a chat model. Their model ids and prices come from the provider's own list.
async function addExtras(vendors: string[], models: Record<string, string[]>) {
  const cfg = routingCfg();
  const codexOk = onPath('codex') || CODEX_BIN !== 'codex';
  extraClient.configure(codexArgs(cfg), extraEnv(cfg));
  for (const [id, e] of Object.entries(extras(cfg))) {
    delete models[id];
    if (!codexOk || (e.key_file && !readKey(e))) continue;
    try {
      const m = await listModels(e);
      const ids = allowed(e, m.ids);
      if (!ids.length) continue;
      PRICES[id] = m.price; models[id] = ids; vendors.push(id);
    } catch {}
  }
}

// The model ids each signed-in CLI offers (Claude's aliases aren't listable). A failed lookup keeps the last list.
async function offeredModels(vendors: string[], accounts: Record<string, string[]> = {}): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = { ...caps.models };
  if (vendors.includes('agy')) {
    const r = await run('agy', ['models'], 60000);
    const ids = r.code === 0 ? [...r.out.matchAll(/^([\w.-]+)\t/gm)].map((m) => m[1]) : [];
    if (ids.length) out.agy = ids;
  }
  if (vendors.includes('codex')) {
    try {
      const client = codexFor(accounts.codex?.[0] ?? MAIN);
      await client.ensure();
      const res = await client.request('model/list', {}, 30000);
      const ids = (res?.data ?? []).map((m: any) => m.id ?? m.model).filter(Boolean);
      if (ids.length) out.codex = ids;
      for (const m of res?.data ?? []) CODEX_EFFORTS[m.id ?? m.model] = (m.supportedReasoningEfforts ?? []).map((e: any) => e?.reasoningEffort ?? e).filter((e: any) => typeof e === 'string');
    } catch {}
  }
  return out;
}

// Codex's request_user_input tool (a question the user answers by tapping) is behind a feature flag outside its
// own plan mode. It is turned on for the app-server when this Codex knows the flag: an unknown one stops it.
// SB_CODEX_ASK=0 leaves it off, and Codex asks with a ```question block like the vendors that have no such tool.
const ASK_FLAG = 'default_mode_request_user_input';
async function codexAskArgs(): Promise<string[]> {
  if (process.env.SB_CODEX_ASK === '0') return [];
  const r = await run(CODEX_BIN, ['features', 'list'], 20000);
  return r.code === 0 && r.out.split('\n').some((l) => l.trim().split(/\s+/)[0] === ASK_FLAG) ? ['--enable', ASK_FLAG] : [];
}
let codexAsks = false;
/** The question tool of its own that an agent has in a run, where switchboard can answer it. */
const askTool = (vendor: string, mode: Mode) => (vendor === 'claude' ? (mode === 'ask' || mode === 'auto' ? 'AskUserQuestion' : null) : vendor === 'codex' && codexAsks ? 'request_user_input' : null);
/** The reasoning efforts each Codex model takes, from its model list. */
const CODEX_EFFORTS: Record<string, string[]> = {};
/** The effort as a vendor takes it: Codex gets the nearest level its model supports, Antigravity the same model
 *  at that level (its ids end in the level), Claude the level as it is. */
function tuned(vendor: string, o: RunOpts): RunOpts {
  if (!o.effort) return o;
  if (vendor === 'agy') return { ...o, model: agyModel(o.model, asEffort(o.effort), caps.models.agy ?? []), effort: null };
  if (vendor === 'codex') return { ...o, effort: nearestEffort(asEffort(o.effort), CODEX_EFFORTS[o.model]) };
  return o;
}

// --- drivers -----------------------------------------------------------------
const codexClient = new CodexClient((snaps) => { api('POST', '/api/quota/snapshots', { snaps }).catch(() => {}); }, CODEX_BIN);
// Every run goes through resolveModel, so a configured name the CLI no longer offers runs as its nearest real id.
const withModels = (vendor: string, d: Driver): Driver => ({
  ...d,
  run: (o) => {
    const m = resolveModel(o.model, caps.models[vendor] ?? []);
    if (m && m !== o.model) o.onEvent?.('info', `${vendor} has no model "${o.model}"; using ${m}`);
    return d.run(tuned(vendor, m ? { ...o, model: m } : o));
  },
});
// One Codex app-server per account: each runs with its own CODEX_HOME and reports its own quota.
const codexClients = new Map<string, CodexClient>([[MAIN, codexClient]]);
const codexDrivers = new Map<string, Driver>();
function codexFor(account?: string | null): CodexClient {
  const name = account || MAIN;
  let c = codexClients.get(name);
  if (!c) {
    c = new CodexClient((snaps) => { api('POST', '/api/quota/snapshots', { snaps }).catch(() => {}); }, CODEX_BIN, codexClient.args, accountEnv('codex', name));
    c.account = name;
    codexClients.set(name, c);
  }
  return c;
}
/** A run the user opened private data to gets an app-server of its own, gone when the run ends: the shared one stays without it. */
async function withAccess(from: CodexClient, x: Parameters<typeof codexDriver>[1], o: RunOpts): Promise<RunResult> {
  const c = new CodexClient(from.onRateLimits, CODEX_BIN, from.args, from.env);
  c.account = from.account; c.access = true;
  try { return await codexDriver(c, x).run(o); } finally { c.stop(); }
}
const codexAs: Driver = {
  vendor: 'codex',
  run(o) {
    const name = o.account || MAIN;
    if (o.access) return withAccess(codexFor(name), {}, o);
    if (!codexDrivers.has(name)) codexDrivers.set(name, codexDriver(codexFor(name)));
    return codexDrivers.get(name)!.run(o);
  },
};
const DRIVERS: Record<string, Driver> = { claude: claudeDriver(), codex: withModels('codex', codexAs), agy: withModels('agy', agyDriver()) };

// Extra models (config/routing.json "extra") run on a second Codex app-server that knows their providers.
// Every run's token cost goes to the spend ledger here, so the monthly cap counts fixes and retries too.
const PRICES: Record<string, Record<string, Price>> = {};
const extraEnv = (cfg: any) => ({ ...codexEnv(cfg), CODEX_HOME: codexHome() });
const extraClient = new CodexClient(() => {}, CODEX_BIN, codexArgs(routingCfg()), extraEnv(routingCfg()));
const withSpend = (vendor: string, d: Driver): Driver => ({
  vendor,
  async run(o) {
    const r = await d.run(o);
    if (r.costUsd > 0) await api('POST', '/api/spend', { vendor, usd: Number(r.costUsd.toFixed(6)), note: o.model.slice(0, 80) }).catch(() => {});
    return { ...r, costUsd: 0, paidUsd: r.costUsd };
  },
});

/** What one agent run used: added to the task's totals, and kept on its own, by agent, for the usage history
 *  (src/insight/usage.ts). */
function record(task: number, vendor: string, o: RunOpts, res: RunResult, t0: number, role = o.readOnly ? 'review' : 'work') {
  const used = { secs: (Date.now() - t0) / 1000, tokensIn: res.tokens?.in ?? 0, tokensOut: res.tokens?.out ?? 0, usd: res.paidUsd ?? res.costUsd ?? 0 };
  api('POST', `/api/tasks/${task}/usage`, used).catch(() => {});
  api('POST', '/api/insight/run', { task, vendor, model: o.model, role, ok: res.ok, limited: res.rateLimited, ...used }).catch(() => {});
}

/** One agent run for a task, with its time, tokens and money added to the task's totals. */
async function meter(r: Run, vendor: string, o: RunOpts): Promise<RunResult> {
  const t0 = Date.now(), w0 = r.waitedMs;
  r.box.turn();
  if (o.account === undefined && r.accounts[vendor]) o = { ...o, account: r.accounts[vendor] };
  let res = await DRIVERS[vendor].run(o);
  // A shared login that was revoked or ran out: no machine uses it again, and the task goes on as it does at a limit.
  const dead = vendor === 'claude' && !res.ok && o.account && DEAD_LOGIN.test(res.error ?? '') ? shared()[o.account] : null;
  if (dead) {
    r.ev('info', `The Claude login "${o.account}" no longer works. Sign it in again under Quota, Add account.`);
    await syncLogins({ dead: { [o.account!]: dead.print } }).catch((e) => console.error(`logins: ${e.message}`));
    res = { ...res, rateLimited: true };
  }
  r.follow.stop();
  await r.show(true); // the pictures this turn left in the outbox
  // Time spent waiting for the user to answer a question isn't the agent's.
  record(r.t.id, vendor, o, res, t0 + (r.waitedMs - w0));
  return res;
}

/** The change so far, kept by the daemon for the Changes view. */
async function postDiff(r: Run, wt: string, base: string) {
  const d = await G.diffText(wt, base, 600000);
  await api('POST', `/api/tasks/${r.t.id}/diff`, { text: d.text }).catch(() => {});
}
for (const id of Object.keys(extras(routingCfg()))) {
  const x = { vendor: id, provider: id, price: (m: string) => PRICES[id]?.[m] }, shared = codexDriver(extraClient, x);
  DRIVERS[id] = withSpend(id, { vendor: id, run: (o) => (o.access ? withAccess(extraClient, x, o) : shared.run(o)) });
}

// --- task execution --------------------------------------------------------
const running = new Map<number, Promise<void>>();
/** Tasks waiting for the user to answer a question (and how many questions): they hold no slot meanwhile. */
const asking = new Map<number, number>();
const ASK_TIMEOUT_S = Number(process.env.SB_ASK_TIMEOUT_S ?? 12 * 3600);

/** Said to an agent whose turn was stopped for a message: without it Claude reads the stopped tool call as refused. */
const CUT_OFF = '(Your last step was cut off so this message could reach you. Nothing was declined. Take the message into account, redo the step that was cut off if you still need it, and carry on with the task.)';

class Run {
  t: Task;
  log: { kind: string; text: string; at: number }[] = [];
  flushing = false;
  ac = new AbortController();
  timer: NodeJS.Timeout;
  mode: Mode;
  /** Messages the user sent that wait for the agent's turn to end. */
  queue: Say[] = [];
  /** The agent's turn in progress: how to stop it, and how to hand it a message as it runs (not Antigravity). */
  turn: { abort: () => void; steer?: (text: string, files?: SentFile[]) => Promise<boolean> } | null = null;
  /** Set when the user cut the turn short: what the agent is told next. */
  redirect: Say | null = null;
  /** True while the agent is in a turn that can take messages. */
  accepting = false;
  /** Where the agent saves pictures for the user (outside the worktree), and the text it is writing, sent on as it grows. */
  box: Outbox;
  follow: Follower;
  shows: Promise<void> = Promise.resolve();
  showing = false;
  /** The reasoning effort for the next turn (null: the vendor's default), and the model the user picked for it. */
  effort: string | null;
  pin: { vendor: string; model: string } | null = null;
  /** How long this run has waited for the user to answer questions. */
  waitedMs = 0;
  /** Notes earlier tasks in this project left (project memory); goes with the rules of every turn. */
  memory = '';
  /** The private data on this Mac the user opened to this task's agent, in words; '' while it is closed. */
  access = '';
  /** The account each vendor runs as in this task (the implementer's, the reviewer's); the main one when not named. */
  accounts: Record<string, string> = {};
  constructor(t: Task) {
    this.t = t;
    this.mode = asMode(t.mode);
    this.effort = t.effort ?? null;
    this.box = new Outbox(join(OUTBOX, String(t.id)));
    this.follow = new Follower({ post: (p) => api('POST', `/api/tasks/${t.id}/partial`, p), drain: () => this.drain(), from: Date.now() });
    this.timer = setInterval(() => { this.flush(); if (!this.showing) this.show(); }, 2000);
  }
  ev(kind: string, text: string) { this.log.push({ kind, text, at: now() }); if (kind === 'text') this.follow.said(); }
  /** Everything logged so far, delivered (flush alone returns at once while another flush is under way). */
  async drain() {
    for (let i = 0; i < 60 && (this.log.length || this.flushing); i++) { await this.flush(); if (this.log.length || this.flushing) await new Promise((r) => setTimeout(r, 50)); }
  }
  /** Render the pages the agent asked to see and put the pictures it saved in the conversation. all: its turn is over, so nothing is still being written. */
  show(all = false): Promise<void> {
    this.showing = true;
    return (this.shows = this.shows.then(async () => {
      await renderShots(this.box, ROOT, (x) => this.ev('info', x));
      await startTasks(this.box, { submit: (b) => this.start(b), note: (x) => this.ev('info', x) });
      await showPictures(this.box, {
        all, shrink: shrinkPic, upload: (path, name, mime) => uploadFile(URL_, TOKEN, path, name, mime), note: (x) => this.ev('info', x),
        post: async (ids) => { await this.drain(); await api('POST', `/api/tasks/${this.t.id}/pictures`, { ids }); },
      });
    }).catch(() => {}).finally(() => { this.showing = false; }));
  }
  /** The project a task the agent starts goes to when it names none: this one's, else switchboard picks. */
  get home(): string | null { return this.t.repo && ['pick', 'guess', 'new'].includes(this.t.repoMode) ? this.t.repo : null; }
  /** Queue a task the agent asked for. The daemon knows it came from this task, and refuses past its limits. */
  async start(b: TaskBody): Promise<{ id: number; repo?: string }> {
    const r = await fetch(`${URL_}/api/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-sb-token': TOKEN, 'x-sb-host': HOST },
      body: JSON.stringify({ ...b, repo: b.repo || this.home || 'auto', mode: b.mode || 'smart', ask: false, from: this.t.id }), signal: AbortSignal.timeout(60000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error ?? `the daemon answered ${r.status}`);
    return { id: j.id, repo: j.repoMode === 'none' ? undefined : j.repo };
  }
  /** Mode and connector rules for a driver run. */
  /** The worktrees of the other projects the task changes (beside its own): the agent may edit them too. */
  extra: string[] = [];
  opts(vendor: string) {
    const dir = join(ATTACH, String(this.t.id));
    return { mode: this.mode, tools: vendor === 'claude' ? toolRules(this.t.tools ?? [], caps.connectors, this.mode) : undefined,
      addDirs: vendor === 'claude' ? [...(existsSync(dir) ? [dir] : []), this.box.dir, ...this.extra] : undefined,
      writeDirs: [this.box.dir, ...this.extra], onPartial: (k: 'text' | 'thinking', x: string) => this.follow.partial(k, x),
      effort: this.effort, ask: (qs: Question[]) => this.ask(vendor, qs) };
  }
  /** Put an agent's question to the user and wait for the answer, as long as it takes up to 12 hours. orMessage:
   *  a message the user sends instead ends the wait (the agent's turn is over, so the message is the reply). */
  async ask(vendor: string, qs: Question[], signal: AbortSignal = this.ac.signal, orMessage = false): Promise<Asked & { message?: boolean }> {
    let id = 0;
    try {
      const made = await api('POST', '/api/questions', { taskId: this.t.id, vendor, questions: qs });
      if (made.cancelled) return { note: 'The task was stopped.' };
      id = made.id;
    } catch (e: any) {
      this.ev('error', `couldn't put the question to you: ${e.message}`);
      return { note: NO_ONE };
    }
    this.ev('info', `asked you: ${qs.map((q) => q.question).join(' / ')}`.slice(0, 600));
    asking.set(this.t.id, (asking.get(this.t.id) ?? 0) + 1);
    const from = Date.now(), deadline = from + ASK_TIMEOUT_S * 1000;
    try {
      while (Date.now() < deadline && !signal.aborted && !(orMessage && this.queue.length)) {
        await new Promise((r) => setTimeout(r, 2000));
        if (orMessage) await this.opening();
        const q = await api('GET', `/api/questions/${id}`).catch(() => null);
        if (q?.state === 'answered' && q.answers) return { answers: q.answers };
        if (q?.state === 'expired' || q?.cancelled) return { note: 'The question was withdrawn.' };
      }
      // Nobody answered: the question stops waiting (unless the answer came in this very moment).
      const end = await api('POST', `/api/questions/${id}/expire`).catch(() => null);
      if (end?.state === 'answered') {
        const q = await api('GET', `/api/questions/${id}`).catch(() => null);
        if (q?.answers) return { answers: q.answers };
      }
    } finally {
      const n = (asking.get(this.t.id) ?? 1) - 1;
      if (n > 0) asking.set(this.t.id, n); else asking.delete(this.t.id);
      this.waitedMs += Date.now() - from;
    }
    if (signal.aborted) return { note: 'The turn was stopped before the user answered.' };
    if (orMessage && this.queue.length) return { note: '', message: true };
    const hours = Math.max(1, Math.round(ASK_TIMEOUT_S / 3600));
    this.ev('info', `no answer to the question within ${hours} hour${hours === 1 ? '' : 's'}`);
    return { note: noAnswer(this.mode, hours) };
  }
  /** The user's attached files, brought to this Mac. One that can't be fetched is said so and left out. */
  async fetch(atts: Att[]): Promise<SentFile[]> {
    const out: SentFile[] = [];
    if (!atts.length) return out;
    const dir = join(ATTACH, String(this.t.id));
    mkdirSync(dir, { recursive: true });
    for (const a of atts) {
      try { out.push(await fetchUpload(a, dir)); } catch (e: any) { this.ev('error', `couldn't fetch the attached ${a.name}: ${e.message}`); }
    }
    return out;
  }
  /** Links already read in this run, so one named twice is read once. */
  linked = new Map<string, LinkFile | null>();
  /** The pages the user's words link to, read before the agent's turn and saved beside the attachments; one quiet line each. */
  async links(text: string): Promise<SentFile[]> {
    const got = await readLinks(text, join(ATTACH, String(this.t.id)), this.linked).catch(() => null);
    if (!got) return [];
    for (const line of got.log) this.ev('info', line);
    if (got.records.length) api('POST', '/api/links', { task: this.t.id, links: got.records }).catch(() => {});
    return got.files;
  }
  /** Stop the turn in progress and give the agent this instead. */
  interrupt(x: Say) {
    this.redirect = both(this.redirect, x);
    this.turn?.abort();
  }
  /** A message from the user. "now" cuts off what the agent is doing. Anything else comes at an opening: it goes into
   *  the running turn, or waits for the next one when the turn can't take it or it names private data (which opens
   *  between turns). */
  async take(m: { id?: number; kind: string; text: string; files?: Att[] }) {
    const atts = m.files ?? [];
    // This turn can't have it: it waits with the daemon, where the user still sees it and can take it back.
    if (this.turn && m.kind !== 'now' && (!this.turn.steer || this.redirect || (!this.access && wantsAccess(m.text).length)) && await this.giveBack(m)) return;
    const x = say(m.text, [...await this.fetch(atts), ...await this.links(m.text)], atts);
    const turn = this.turn;
    if (turn && m.kind === 'now') { this.ev('user', withAtts(m.text, atts)); this.interrupt(x); return; }
    if (turn?.steer && !this.redirect && (this.access || !wantsAccess(m.text).length) && await turn.steer(told(x), x.files)) { this.ev('user', withAtts(m.text, atts)); return; }
    if (this.turn && await this.giveBack(m)) return;
    this.queue.push(x);
  }
  /** Messages given back during this turn: not asked for again until it is over. */
  later = new Set<number>();
  /** False when the daemon doesn't take messages back: then it is kept here until the turn is over. */
  async giveBack(m: { id?: number }): Promise<boolean> {
    if (!m.id) return false;
    this.later.add(m.id);
    // No answer: it may have it or not. Nothing is lost, since the daemon finds it again when the run ends.
    const r = await api('POST', `/api/tasks/${this.t.id}/events`, { events: [], back: [m.id] }).catch(() => ({ back: 1 }));
    return r?.back === 1;
  }
  private openings: Promise<void> = Promise.resolve();
  /** The agent can take input: the daemon hands over the messages it held for that. Until then they stay with the
   *  daemon, where the user can take them back or send them now. */
  opening(): Promise<void> {
    return (this.openings = this.openings.then(async () => {
      if (!this.accepting || this.ac.signal.aborted) return;
      const r = await api('POST', `/api/tasks/${this.t.id}/events`, { events: [], accepting: true, opening: true, skip: this.turn ? [...this.later] : [] });
      for (const m of r?.messages ?? []) await this.take(m);
    }).catch(() => {}));
  }
  async flush() {
    if (this.flushing) return;
    this.flushing = true;
    const batch = this.log.splice(0);
    try {
      const r = await api('POST', `/api/tasks/${this.t.id}/events`, { events: batch, heartbeat: true, accepting: this.accepting, opening: false });
      if (r?.cancelled && !this.ac.signal.aborted) { this.ac.abort(); console.log(`task ${this.t.id}: cancelled`); }
      for (const m of r?.messages ?? []) await this.take(m);
      // A mode change takes hold at once: the turn stops and carries on under the new mode.
      if (r?.mode && asMode(r.mode) !== this.mode) {
        this.mode = asMode(r.mode);
        if (this.turn) this.interrupt(say(`(The user changed the permission mode to ${this.mode}. Carry on from where you were.)`));
      }
      // A new model or effort takes hold with the next turn.
      if (r && 'effort' in r) this.effort = r.effort ?? null;
      if (r && 'pin' in r) this.pin = r.pin ?? null;
    }
    catch { this.log.unshift(...batch); }
    this.flushing = false;
  }
  async set(patch: Partial<Task>) {
    Object.assign(this.t, patch);
    await this.flush(); // keep the log in order with status changes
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
  /** Open private data on this Mac to the agent: asks the user, except when they picked bypass mode and their own
   *  words (named) already asked for it. Returns why not, or null once it is open; off: only a switch on this Mac changes that. */
  async openAccess(o: { vendor: string; model: string }, what: string, named: boolean): Promise<{ no: string; off?: boolean } | null> {
    const can = await canAccess();
    if (can !== 'open') {
      this.ev('info', `private data (${what}) is closed on ${HOST}: ${can === 'off' ? 'Full Disk Access is off for Switchboard' : can === 'server' ? 'it is a server, and the data is on your Mac' : 'no Switchboard app there that can open it'}`);
      return { no: howToOpen(HOST, can), off: true };
    }
    if (!(named && this.mode === 'bypass' && !this.t.modeAuto)) {
      this.ev('approval', `asking: open private data on ${HOST} (${what})`);
      const ok = await this.approve(o.vendor, `Open private data on ${HOST}: ${what}`.slice(0, 300),
        `This task's agent (${o.vendor}/${o.model}) could then read files macOS keeps private on ${HOST}, such as Messages, Contacts and other apps' data, until the task ends. What it reads goes to that model.`);
      this.ev('approval', `${ok ? 'allowed' : 'denied'}: private data on ${HOST} (${what})`);
      if (!ok) return { no: 'The user said no to opening that data. Finish what you can without it, and say what is missing.' };
    } else this.ev('info', `private data on ${HOST} is open to this task (${what}): you asked for it, in bypass mode`);
    this.access = what;
    return null;
  }
  async done(patch: Partial<Task>) {
    clearInterval(this.timer);
    this.accepting = false;
    this.follow.stop();
    await this.show(true);
    await this.flush();
    // Messages taken too late for a turn go back to the daemon, which runs them as a follow-up.
    for (const x of this.queue.splice(0)) await api('POST', `/api/tasks/${this.t.id}/message`, { text: x.text, attachments: x.atts.map((a) => a.id) }).catch(() => {});
    await this.set(patch);
  }
}

const TASK_RULES = [
  'You are working in a git worktree created for this task by switchboard. Make the change the task asks for.',
  'Run the checks that matter for it (tests, type checks, a build) and fix what you break. Run them directly, not through calm or heavy:',
  'switchboard already runs the full test suite under calm after you finish, and anything outside this worktree needs a human approval.',
  'Do not commit, push, or switch branches: switchboard commits, reviews and merges your work.',
  'A word like @src/app.ts in the request names a file in this project.',
  'Finish with a short summary of what you changed and anything left undone.',
  'If you changed files, end with one line "Commit: <subject>": the commit subject for the change, under 72 characters, saying what changed.',
].join('\n');

/** A task that changes several projects: where the others are. */
const sideRules = (main: string, sides: { name: string; wt: string }[]) => [
  `This change spans ${sides.length + 1} projects, each in its own git worktree on this task's branch. This folder is ${main}. The others are part of this task too, and you may edit them:`,
  ...sides.map((x) => `- ${x.name}: ${x.wt}`),
  'Make each part of the change in the project it belongs to, keep them consistent with each other (an API and the code that calls it change together), and run the checks of each project you change.',
  'Do not commit in any of them: switchboard commits, reviews and merges each one.',
].join('\n');

/** Nothing else lists what is in the folder: most of it is downloads and scripts the user never wants to see. */
const NAME_FILES = 'If you made a file for the user to keep, give its full path in the answer. Leave out working files (downloads, data, scripts, test screenshots).';

const SCRATCH_RULES = [
  `There is no project for this task: this folder is scratch space on the user's ${MACHINE} (${HOST}). Put anything you make here.`,
  'Answer or do what is asked, then finish with the answer itself (or a short summary), written for the user.',
  NAME_FILES,
].join('\n');

/** A task about a whole topic folder: it reads every project there and changes none. */
const folderRules = (dir: string, inside: string[]) => [
  `This task is about the user's projects in ${dir}: ${inside.join(', ')}. Read them (code, notes, data, logs, git history) as much as the task needs.`,
  `Change nothing in ${dir}: no edits, commits or pushes there. This folder is scratch space on the user's ${MACHINE}; put anything you make here.`,
  'Finish with the answer itself, written for the user.',
  NAME_FILES,
].join('\n');

type Plan = { vendor: string; account?: string; model: string; billing: string; reviewer?: any; budgetUsd: number; followup?: string[]; followupFiles?: Att[]; sameSession?: boolean; movedHost?: boolean;
  /** The conversation so far, when this run can't carry on in the session that has it. */
  recap?: string;
  /** hold: stop once the work is committed and tested, before review and merge (a race's contender, a split's part).
   *  finish: the work is already on the task's branch; go straight to review, merge and deploy.
   *  merge: branches of a split's parts to bring into the worktree, in order, before the agent starts. */
  hold?: boolean; finish?: boolean; merge?: { branch: string; title: string }[];
  /** Projects this device doesn't have, to clone before the run: the devices that have them are full. */
  clone?: { repo: string; url: string }[];
  /** The prompt holds text the user didn't write (what a watcher found, an earlier step's result): naming private data there opens nothing by itself. */
  composed?: boolean };

/** The files that go with a run's first prompt: the task's own on a fresh session, plus whatever came with the follow-ups. */
async function firstFiles(r: Run, t: Task, plan: Plan, session: string | null): Promise<SentFile[]> {
  const again = t.attempts > 0 && !!session; // the session already has the first prompt's files and links
  return [...await r.fetch([...(again ? [] : t.attachments ?? []), ...(plan.followupFiles ?? [])]),
    ...await r.links([...(again ? [] : [t.prompt]), ...(plan.followup ?? [])].join('\n\n'))];
}
/** The follow-ups this run starts with, as lines in the log; their files show on the last one. */
function logFollowups(r: Run, plan: Plan) {
  const f = plan.followup ?? [];
  f.forEach((text, i) => r.ev('user', i === f.length - 1 ? withAtts(text, plan.followupFiles ?? []) : text));
}

/** The agent's turns for one run: the first prompt, then whatever the user sends while it works. A message
 *  goes into the turn between two of its steps; one sent "now" cuts it off; one that comes as the turn ends runs
 *  as the next turn in the same session. */
async function converse(r: Run, o: { vendor: string; model: string; billing: string; cwd: string; prompt: string; said?: string; composed?: boolean; files?: SentFile[]; rules: string; session: string | null; budgetUsd: number; timeoutMs: number; addDirs?: string[] }): Promise<RunResult> {
  const first = [o.prompt, fileNote(o.files ?? [])].filter(Boolean).join('\n\n');
  let prompt = first, files = o.files ?? [], session = o.session, asks = 0, opens = 0;
  // The user's own words since the last turn, looked at for private data they name (src/access.ts).
  let said = o.said ?? '', theirs = !o.composed;
  r.accepting = true;
  try {
    for (;;) {
      const named = r.access ? [] : wantsAccess(said);
      said = '';
      if (named.length) {
        const no = await r.openAccess(o, named.join(', '), theirs);
        if (r.ac.signal.aborted) return { ok: false, rateLimited: false, text: '', sessionId: session, costUsd: 0, error: 'cancelled' };
        if (no) { opens = 2; prompt = `${prompt}\n\n(Private data on this Mac stays closed for now. ${no.no}${no.off ? ' Tell the user that if the task needs it.' : ''})`; } // asked once: the agent doesn't ask again
      }
      theirs = true; // what comes next is typed by the user
      const ac = new AbortController();
      const stop = () => ac.abort();
      r.ac.signal.addEventListener('abort', stop);
      if (r.ac.signal.aborted) ac.abort();
      r.redirect = null;
      r.later.clear();
      r.turn = { abort: stop };
      const rules = [r.mode === 'plan' ? '' : o.rules, r.mode === 'plan' ? '' : showRules(r.box.dir, ROOT), r.mode === 'plan' ? '' : startRules(r.box.dir, r.home), questionRules(askTool(o.vendor, r.mode)), r.access ? openRules(r.access) : CLOSED_RULES, MODE_RULES[r.mode], r.memory].filter(Boolean).join('\n\n');
      // The model for this turn: the one the user picked since the run began, else the plan's.
      const model = r.pin?.vendor === o.vendor ? r.pin.model : o.model;
      if (model !== r.t.model && o.vendor === r.t.vendor) await r.set({ model });
      const res = await meter(r, o.vendor, {
        cwd: o.cwd, prompt: `${prompt}\n\n${rules}`, files, model, billing: o.billing as any, sessionId: session, timeoutMs: o.timeoutMs,
        budgetUsd: o.budgetUsd, signal: ac.signal, ...r.opts(o.vendor), ...(o.addDirs?.length ? { addDirs: [...(r.opts(o.vendor).addDirs ?? []), ...o.addDirs] } : {}), ...(r.access ? { access: true } : {}),
        ask: (qs) => r.ask(o.vendor, qs, ac.signal),
        onEvent: (k, x) => { const y = k === 'text' ? stripNeeds(stripQuestionBlock(x)) : x; if (y) r.ev(k, y); },
        approve: (s, d) => r.approve(o.vendor, s, d),
        onQuota: (snaps) => { api('POST', '/api/quota/snapshots', { snaps }).catch(() => {}); },
        onControl: (c) => { if (r.turn) r.turn.steer = c.steer; },
        onOpening: () => r.opening(),
      });
      r.turn = null;
      r.ac.signal.removeEventListener('abort', stop);
      if (res.costUsd > 0) await api('POST', '/api/spend', { vendor: o.vendor, usd: res.costUsd, note: `task ${r.t.id}` }).catch(() => {});
      session = res.sessionId ?? session;
      const out = { ...res, sessionId: session };
      if (r.ac.signal.aborted) return out;
      if (r.redirect) {
        const d: Say = r.redirect;
        prompt = session ? `${CUT_OFF}\n\n${told(d)}` : `${first}\n\n${told(d)}`;
        said = d.text;
        files = session ? d.files : [...(o.files ?? []), ...d.files];
        continue;
      }
      // The agent ran into private data: the user is asked, and it carries on with that open, or without it.
      const need = res.ok ? needsAccess(res.text) : null;
      if (need) {
        out.text = stripNeeds(res.text);
        if (!r.access && opens++ < 2) {
          const no = await r.openAccess(o, need.slice(0, 200), false);
          if (r.ac.signal.aborted) return out;
          if (no?.off) return { ...out, text: [out.text, no.no].filter(Boolean).join('\n\n') }; // only the user can change that
          if (no) opens = 2;
          prompt = no?.no ?? 'The user agreed: private data on this Mac is open to you now. Carry on from where you were, and redo the step that failed.';
          if (!session) prompt = `${first}\n\n${prompt}`;
          files = [];
          continue;
        }
      }
      // An agent without a question tool ends its turn with a ```question block. The user answers it like any
      // other question, and the answer is the next message in the same session.
      const prose = res.ok && asks < 8 ? parseProseQuestion(res.text) : null; // some write the question as text anyway
      const asked = res.ok && asks < 8 ? parseQuestionBlock(res.text) ?? (r.mode !== 'plan' || (prose?.rest.length ?? 0) < 400 ? prose : null) : null; // a long text in plan mode is the plan
      if (asked) {
        asks++;
        const got = await r.ask(o.vendor, asked.questions, r.ac.signal, true);
        if (r.ac.signal.aborted) return out;
        files = [];
        if ('answers' in got) prompt = answerMessage(asked.questions, got.answers);
        else if (got.message) {
          const next = r.queue.splice(0);
          for (const x of next) r.ev('user', withAtts(x.text, x.atts));
          prompt = `(The user replied to your question with a message.)\n\n${next.map(told).join('\n\n')}`;
          said = next.map((x) => x.text).join('\n');
          files = next.flatMap((x) => x.files);
        } else prompt = got.note;
        // With no session to carry on in, the agent is told again what it was doing.
        if (!session) prompt = `${first}\n\nYou asked the user:\n${asked.questions.map((q) => q.question).join('\n')}\n\n${prompt}`;
        continue;
      }
      if (!res.ok) return out;
      await r.opening();
      if (!r.queue.length) return out;
      r.ev('result', res.text.slice(0, 4000));
      const next = r.queue.splice(0);
      for (const x of next) r.ev('user', withAtts(x.text, x.atts));
      prompt = next.map(told).join('\n\n');
      said = next.map((x) => x.text).join('\n');
      files = next.flatMap((x) => x.files);
    }
  } finally { r.accepting = false; r.turn = null; }
}

/** Project memory: the notes earlier tasks left for this project, and which ones, on one line of the log. */
async function recall(r: Run) {
  const m = await api('GET', `/api/memory/for?task=${r.t.id}`).catch(() => null);
  if (m?.text) { r.memory = String(m.text); r.ev('info', String(m.log ?? 'given notes from earlier tasks')); }
}

/** Project memory, the other way: once a task is finished and recorded, the agent that did it is asked what a
 *  later task here should know. It answers on a copy of its session, read-only and for 90 seconds at most, so
 *  this can change no file and holds up nothing: the merge is done and the Mac is free for the next task. */
let learnLine: Promise<void> = Promise.resolve();
async function learn(t: Task) {
  const q = await api('POST', '/api/memory/ask', { task: t.id }).catch(() => null);
  if (!q?.prompt || !q.session || !DRIVERS[q.vendor] || !caps.vendors.includes(q.vendor)) return;
  if (isMulti(q.vendor) && !(caps.accounts[q.vendor] ?? []).includes(q.account || MAIN)) return;
  const wt = join(WT, String(t.id)), scratch = join(HOME, '.switchboard', 'scratch', `task-${t.id}`);
  // Claude finds a session by the folder it ran in; Codex only needs somewhere to stand.
  const cwd = q.vendor === 'claude' ? (t.repoMode === 'none' || t.repoMode === 'folder' ? scratch : wt) : [wt, t.repo ? join(PROJECTS, t.repo) : '', scratch].find((d) => d && existsSync(d)) ?? HOME;
  let made = false;
  if (!existsSync(cwd)) { mkdirSync(cwd, { recursive: true }); made = true; }
  const ms = Math.min(120000, Number(q.timeoutMs) || 90000);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    // Not through meter(): that belongs to a task that is running, and this one is over.
    const o: RunOpts = {
      cwd, prompt: q.prompt, model: q.model ?? '', billing: 'subscription', account: q.account, sessionId: q.session, fork: true, readOnly: true, schema: q.schema, timeoutMs: ms, signal: ac.signal,
      tools: q.vendor === 'claude' ? toolRules([], caps.connectors, 'plan') : undefined, onEvent: () => {}, approve: async () => false,
    };
    const t0 = Date.now();
    const res = await DRIVERS[q.vendor].run(o);
    record(t.id, q.vendor, o, res, t0, 'learn');
    if (res.ok) await api('POST', '/api/memory/learn', { task: t.id, answer: res.structured ?? res.text });
  } finally {
    clearTimeout(timer);
    if (made) try { rmdirSync(cwd); } catch {}
  }
}

/** A task with no repo: the agent works in a scratch folder and its last message is the answer. */
async function runScratch(r: Run, t: Task, plan: Plan) {
  const dir = join(HOME, '.switchboard', 'scratch', `task-${t.id}`);
  mkdirSync(dir, { recursive: true });
  const open = opening(t, plan);
  // A whole topic folder: read from where the projects are, write only here.
  const folder = t.repoMode === 'folder' ? join(PROJECTS, t.repo) : '';
  const inside = folder ? caps.repos.filter((x) => x.startsWith(t.repo + '/')).map((x) => x.split('/').pop()!) : [];
  r.ev('info', folder
    ? `all of ${t.repo} (${inside.join(', ')}), read-only: working in ${dir} on ${HOST} with ${plan.vendor}/${plan.model}`
    : `no repo: working in ${dir} on ${HOST} with ${plan.vendor}/${plan.model}${r.mode !== 'ask' ? ` (${r.mode} mode)` : ''}`);
  const res = await converse(r, {
    vendor: plan.vendor, model: plan.model, billing: plan.billing, cwd: dir, prompt: open.prompt, said: [t.prompt, ...(plan.followup ?? [])].join('\n'), composed: plan.composed || t.parent != null, files: await firstFiles(r, t, plan, open.session),
    rules: folder ? folderRules(folder, inside) : SCRATCH_RULES, session: open.session, addDirs: folder ? [folder] : undefined,
    budgetUsd: plan.budgetUsd, timeoutMs: (reposCfg().task?.timeout_min ?? 90) * 60000,
  });
  await r.set({ sessionId: res.sessionId, attempts: (t.attempts ?? 0) + 1 });
  if (r.ac.signal.aborted) return r.done({});
  if (res.rateLimited) {
    await api('POST', '/api/quota/mark-limited', { vendor: plan.vendor, account: plan.account, resetsAt: resetsAtFrom(res.error ?? res.text, Date.now() / 1000) }).catch(() => {});
    const more = (caps.accounts[plan.vendor] ?? []).length > 1;
    return r.done({ status: 'held', result: `${plan.vendor}${more ? ` account ${plan.account ?? MAIN}` : ''} hit its usage limit; press Retry ${more ? 'to carry on with another account' : 'after a reset'}` });
  }
  if (!res.ok) return r.done({ status: 'failed', result: res.error ?? 'no result' });
  await r.done({ status: 'answered', result: res.text.slice(0, 6000).trim() });
}

/** A new project: ~/projects/<topic>/<name> with a first commit, and a private GitHub repo it pushes to. */
async function createProject(r: Run, t: Task): Promise<void> {
  const dir = join(PROJECTS, t.repo);
  const name = t.repo.split('/').pop()!;
  mkdirSync(dir, { recursive: true });
  const title = t.prompt.split('\n')[0].slice(0, 200);
  writeFileSync(join(dir, 'README.md'), `# ${name}\n\n${title}\n`);
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', `Start ${name}`]]) {
    const g = await G.git(dir, ...args);
    if (g.code !== 0) throw new Error(`git ${args[0]} failed in ${dir}: ${g.out.slice(-300)}`);
  }
  r.ev('info', `new project: created ${dir}`);
  const gh = await G.shell(`gh repo create ${JSON.stringify(name)} --private --source . --remote origin --push`, dir, 120000);
  r.ev(gh.code === 0 ? 'info' : 'error', gh.code === 0
    ? `new project: private GitHub repo created and pushed (${gh.out.trim().split('\n').pop()})`
    : `new project: couldn't create the GitHub repo, so it stays on this ${MACHINE} for now\n${gh.out.slice(-600)}`);
  caps.repos = listRepos();
  caps.remotes = remotesOf(caps.repos);
}

// --- projects this device doesn't have ---------------------------------------
const cloning = new Map<string, Promise<string | null>>();
/** Clone a project into ~/projects/<repo>. Null when it is there, else why not. Two tasks that need the same
 *  project share one clone. */
export function cloneProject(repo: string, url: string, projects = PROJECTS): Promise<string | null> {
  const dir = join(projects, repo);
  if (existsSync(join(dir, '.git'))) return Promise.resolve(null);
  if (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.split('/').some((x) => /^\.+$/.test(x))) return Promise.resolve(`"${repo}" is not a project name`);
  if (url.startsWith('-')) return Promise.resolve(`"${url}" is not a git remote`);
  const key = `${projects}\n${repo}`;
  let p = cloning.get(key);
  if (!p) {
    p = (async () => {
      const existed = existsSync(dir);
      if (existed && readdirSync(dir).length) return `${dir} is there but isn't a git checkout`;
      mkdirSync(projects, { recursive: true });
      const r = await G.sh('git', ['clone', '-q', '--', url, dir], projects, 20 * 60000, { ...process.env, GIT_TERMINAL_PROMPT: '0' });
      if (r.code === 0 && existsSync(join(dir, '.git'))) return null;
      if (!existed) rmSync(dir, { recursive: true, force: true }); // half a clone would pass for the project
      return (r.err.trim() || r.out.trim() || `git clone exited ${r.code}`).split('\n').slice(-3).join(' ');
    })().finally(() => cloning.delete(key));
    cloning.set(key, p);
  }
  return p;
}

/** Clone the projects a task needs that aren't here. On a failure the task goes back to the queue for the devices
 *  that have them, before anything of the run is logged (its follow-ups wait for that run). */
async function bringProjects(r: Run, t: Task, list: { repo: string; url: string }[]): Promise<boolean> {
  for (const { repo, url } of list) {
    if (existsSync(join(PROJECTS, repo, '.git'))) continue;
    r.ev('info', `${repo} isn't on ${HOST}: cloning it from ${url}`);
    const t0 = Date.now(), why = await cloneProject(repo, url);
    if (!why) { r.ev('info', `cloned ${repo} into ${join(PROJECTS, repo)} (${Math.round((Date.now() - t0) / 1000)} s)`); continue; }
    clearInterval(r.timer);
    r.follow.stop();
    await r.flush();
    await api('POST', `/api/tasks/${t.id}/clonefail`, { repo, error: why }).catch((e) => console.error(`task ${t.id}: couldn't report the failed clone: ${e.message}`));
    return false;
  }
  caps.repos = listRepos();
  caps.remotes = remotesOf(caps.repos);
  return true;
}

async function runTask(t: Task, plan: Plan) {
  const r = new Run(t);
  if (plan.reviewer?.account) r.accounts[plan.reviewer.vendor] = plan.reviewer.account;
  if (plan.account) r.accounts[plan.vendor] = plan.account;
  if (plan.clone?.length && !(await bringProjects(r, t, plan.clone))) return;
  // First of all, so the message that started this run is in the conversation while the project is made ready.
  logFollowups(r, plan);
  r.flush();
  await recall(r);
  const open = opening(t, plan);
  if (t.repoMode === 'none' || t.repoMode === 'folder') {
    try { await runScratch(r, t, plan); } catch (e: any) { await r.done({ status: 'failed', result: `worker error: ${e.message}` }); }
    return;
  }
  if (t.repoMode === 'new' && !existsSync(join(PROJECTS, t.repo, '.git'))) {
    try { await createProject(r, t); } catch (e: any) { await r.done({ status: 'failed', result: `couldn't start the new project: ${e.message}` }); return; }
  }
  const rule = repoRule(reposCfg(), t.repo);
  const repo = join(PROJECTS, t.repo);
  const wt = join(WT, String(t.id));
  const branch = `sb/task-${t.id}`;
  const timeoutMs = (reposCfg().task?.timeout_min ?? 90) * 60000;
  // The other projects the change spans (a backend and its frontend): a worktree of each beside this one.
  const sides: Side[] = [];
  try {
    mkdirSync(WT, { recursive: true });
    const origin = await G.hasOrigin(repo);
    const base = await G.baseBranch(repo, rule.base ?? null);
    const startRef = origin ? `origin/${base}` : base;
    // A task that ran on another Mac (finishing, or handed off mid-session): bring its branch from origin.
    // Never reset an existing local worktree when staying on the same Mac (e.g. a local finish after a failed hold push).
    if (!origin && (plan.finish || (plan.movedHost && t.branch))) {
      throw new Error(`cannot resume ${branch} on ${HOST}: repo has no origin`);
    }
    if (origin && (plan.movedHost || (plan.finish && !existsSync(join(wt, '.git'))))) {
      const fetched = await G.git(repo, 'fetch', '-q', 'origin', `refs/heads/${branch}`);
      if (fetched.code !== 0) {
        if (plan.finish || (t.branch && !/couldn't find remote ref/i.test(fetched.err))) {
          throw new Error(`couldn't fetch ${branch} from origin: ${fetched.err.trim() || fetched.out.trim() || `exit ${fetched.code}`}`);
        }
      } else {
        const sync = existsSync(join(wt, '.git'))
          ? await G.git(wt, 'reset', '--hard', 'FETCH_HEAD')
          : await G.git(repo, 'branch', '-f', branch, 'FETCH_HEAD');
        if (sync.code !== 0) {
          throw new Error(`couldn't update ${branch}: ${sync.err.trim() || sync.out.trim() || `exit ${sync.code}`}`);
        }
      }
    }
    await G.makeWorktree(repo, wt, branch, base, origin);
    await r.set({ branch });
    r.ev('info', `worktree ${wt} on ${branch} from ${startRef}; ${plan.vendor}/${plan.model} on ${HOST}`);
    for (const name of uniqueSideRepos(t.repo, t.also ?? [])) {
      const s = await openSide(r, t, plan, name, branch);
      sides.push(s);
      r.ev('info', `also ${name}: worktree ${s.wt} on ${branch} from ${s.startRef}`);
    }
    r.extra = sides.map((s) => s.wt);
    const rules = sides.length ? `${TASK_RULES}\n\n${sideRules(t.repo, sides)}` : TASK_RULES;
    /** The change in every project, the others' paths under their names. */
    // Every project gets an equal share of the room (and what a small one leaves goes to the others), so a big
    // change in one never pushes another out of the review.
    const diffAll = async (max = 60000) => {
      if (!sides.length) return G.diffText(wt, startRef, max);
      const parts = await Promise.all([{ name: t.repo, wt, startRef }, ...sides].map(async (x) => ({ name: x.name, d: await G.diffText(x.wt, x.startRef, Number.MAX_SAFE_INTEGER) })));
      const live = parts.filter((p) => p.d.text.trim());
      let room = max, left = live.length, text = '', lines = 0;
      for (const p of [...live].sort((a, b) => a.d.text.length - b.d.text.length)) {
        const share = Math.floor(room / left--), full = G.prefixDiff(p.d.text, p.name);
        const cut = full.length > share ? `${full.slice(0, share)}\n[diff of ${p.name} truncated]` : full;
        room -= Math.min(full.length, share); lines += p.d.lines;
        p.d.text = cut;
      }
      for (const p of live) text += (text ? '\n' : '') + p.d.text; // in the task's own order: the main project first
      return { text, lines };
    };
    const changedAll = async () => [
      ...(await G.changedFiles(wt)).map((l) => (sides.length ? `${l.slice(0, 3)}${t.repo}/${l.slice(3)}` : l)),
      ...(await Promise.all(sides.map(async (x) => (await G.changedFiles(x.wt)).map((l) => `${l.slice(0, 3)}${x.name}/${l.slice(3)}`)))).flat(),
    ];
    const aheadAny = async () => (await G.git(wt, 'rev-list', '--count', `${startRef}..HEAD`)).out.trim() !== '0'
      || (await Promise.all(sides.map(async (x) => (await G.git(x.wt, 'rev-list', '--count', `${x.startRef}..HEAD`)).out.trim() !== '0'))).some(Boolean);
    const pushWorktree = async (): Promise<boolean> => {
      let ok = true;
      for (const x of sides) if (!(await pushSide(r, t, x, branch))) ok = false;
      return (await pushMain()) && ok;
    };
    const pushMain = async (): Promise<boolean> => {
      if (!existsSync(join(wt, '.git'))) return true;
      const dirty = await G.changedFiles(wt);
      if (!origin) return dirty.length === 0 && (await G.git(wt, 'rev-list', '--count', `${startRef}..HEAD`)).out.trim() === '0';
      if (dirty.length) {
        await G.diffText(wt, startRef, 1);
        const c = await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', `WIP: switchboard task #${t.id} on ${HOST}`);
        if (c.code !== 0) { r.ev('info', `couldn't commit ${branch} (it stays on ${HOST}): ${(c.err || c.out).trim().slice(0, 300)}`); return false; }
      }
      if ((await G.changedFiles(wt)).length > 0) return false;
      if ((await G.git(wt, 'rev-list', '--count', `${startRef}..HEAD`)).out.trim() === '0') return true;
      const push = await G.git(wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force');
      if (push.code !== 0) { r.ev('info', `couldn't push ${branch} (it stays on ${HOST}): ${push.err.trim().slice(0, 300)}`); return false; }
      return true;
    };
    if (plan.merge?.length) {
      const stuck = await mergeParts(r, wt, plan.merge, origin, plan, timeoutMs);
      if (stuck) { await r.done({ status: 'held', branchPushed: await pushWorktree(), result: stuck }); return; }
    }
    // Finish with nothing new from the user: the agent's work is already committed, so no turn is needed.
    const finishOnly = !!plan.finish && !(plan.followup ?? []).length;

    // 1. Implement, handing off to the next vendor if this one hits its limit.
    let vendor = plan.vendor, model = plan.model, billing = plan.billing;
    let session: string | null = open.session;
    let prompt = open.prompt;
    let files = await firstFiles(r, t, plan, session);
    let res: RunResult | null = finishOnly ? { ok: true, rateLimited: false, text: '', sessionId: session, costUsd: 0 } : null;
    const tried: string[] = [], triedAccounts: string[] = [];
    for (let attempt = 0; attempt < (finishOnly ? 0 : 4); attempt++) {
      res = await converse(r, { vendor, model, billing, cwd: wt, prompt, files, rules, session, budgetUsd: plan.budgetUsd, timeoutMs });
      if (r.ac.signal.aborted) break;
      await r.set({ sessionId: res.sessionId, attempts: (t.attempts ?? 0) + 1 });
      if (!res.rateLimited) break;
      // Another account of the same vendor goes first; a vendor is out once every account of it here was tried.
      const was = r.accounts[vendor] ?? MAIN;
      triedAccounts.push(`${vendor}/${was}`);
      if ((caps.accounts[vendor] ?? [MAIN]).every((a) => triedAccounts.includes(`${vendor}/${a}`))) tried.push(vendor);
      r.ev('limit', `${vendor}${(caps.accounts[vendor] ?? []).length > 1 ? ` account ${was}` : ''} hit its usage limit; handing off`);
      await api('POST', '/api/quota/mark-limited', { vendor, account: was, resetsAt: resetsAtFrom(res.error ?? res.text, Date.now() / 1000) }).catch(() => {});
      await r.drain(); // the last steps too: the next agent is told what this one did
      const next = await api('POST', `/api/tasks/${t.id}/reroute`, { exclude: tried, excludeAccounts: triedAccounts, vendors: caps.vendors }).catch(() => null);
      if (!next?.pick) { await r.done({ status: 'held', branchPushed: await pushWorktree(), result: `all available vendors are at their limits (${triedAccounts.join(', ')}); press Retry after a reset` }); return; }
      const d = await diffAll(20000);
      const work = `Its work so far is already in ${sides.length ? 'the worktrees' : 'this worktree'}:\n\n${d.text || '(no changes yet)'}\n\nContinue from here.`;
      prompt = next.recap ? takeOver(next.recap, work, ` (${vendor}), which stopped at its usage limit`)
        : `${open.prompt.includes(t.prompt) ? open.prompt : `${t.prompt}\n\n${open.prompt}`}\n\nAnother agent (${vendor}) started this task and stopped at its usage limit. ${work}`;
      vendor = next.pick.vendor; model = next.pick.model; billing = next.pick.billing; session = null;
      r.access = ''; // the user opened private data to the agent before this one
      if (next.pick.account) r.accounts[vendor] = next.pick.account; else delete r.accounts[vendor];
      files = [...await r.fetch([...(t.attachments ?? []), ...(plan.followupFiles ?? [])]), ...await r.links([t.prompt, ...(plan.followup ?? [])].join('\n\n'))]; // the next agent starts fresh, so it gets them all
      await r.set({ vendor, account: r.accounts[vendor] ?? null, model, billing });
    }
    if (r.ac.signal.aborted) { await r.done({ branchPushed: await pushWorktree() }); return; }
    if (!res || !res.ok) { await r.done({ status: 'failed', branchPushed: await pushWorktree(), result: res?.error ?? 'no result' }); return; }
    if (!finishOnly) r.ev('result', res.text.slice(0, 4000));

    // Plan mode ends with the plan; "go ahead" (in another mode) carries on in the same session.
    if (r.mode === 'plan') {
      const pushed = (await changedAll()).length === 0 ? (await G.removeWorktree(repo, wt, branch, true), await closeSides(sides, branch, true), false) : await pushWorktree();
      await r.done({ status: 'answered', branchPushed: pushed, result: res.text.slice(0, 6000) });
      return;
    }

    // 2. Anything to ship?
    let changed = await G.changedFiles(wt);
    if ((await changedAll()).length === 0 && !(await aheadAny())) {
      // A question about the project ends as answered; a change that came to nothing ends as no changes.
      const asked = plan.followup?.length ? plan.followup[plan.followup.length - 1] : t.prompt;
      await r.done({ status: asksOnly(asked) ? 'answered' : 'no_changes', result: res.text.slice(0, 4000) });
      await G.removeWorktree(repo, wt, branch, true);
      await closeSides(sides, branch, true);
      return;
    }

    const postAll = async () => { if (!sides.length) return postDiff(r, wt, startRef); await api('POST', `/api/tasks/${t.id}/diff`, { text: (await diffAll(600000)).text }).catch(() => {}); };
    await postAll();

    // 3. Test, review, optionally one fix round.
    const testCmd = G.detectTest(wt, rule.test ?? null);
    const runOne = async (dir: string, cmd: string, label: string) => {
      const wrapped = onPath('calm') ? `calm ${cmd}` : cmd;
      r.ev('info', `testing${label}: ${wrapped}`);
      const s = await G.shell(wrapped, dir, 25 * 60000);
      const missing = G.testRunnerMissing(s.code, s.out);
      if (missing) { r.ev('info', `tests${label} could not run on ${HOST}: ${missing}\n${s.out.slice(-1000)}`); return { ...s, missing }; }
      r.ev(s.code === 0 ? 'info' : 'error', `tests${label} ${s.code === 0 ? 'passed' : `failed (exit ${s.code})`}\n${s.out.slice(-3000)}`);
      return { ...s, missing: '' };
    };
    // Each project the change touched runs its own tests; the main one always does.
    const runTests = async () => {
      const todo = [
        ...(testCmd ? [{ dir: wt, cmd: testCmd, label: sides.length ? ` ${t.repo}` : '' }] : []),
        ...(await Promise.all(sides.map(async (x) => ((await G.changedFiles(x.wt)).length || (await G.git(x.wt, 'rev-list', '--count', `${x.startRef}..HEAD`)).out.trim() !== '0') && (x.test = G.detectTest(x.wt, x.rule.test ?? null)) ? { dir: x.wt, cmd: x.test, label: ` ${x.name}` } : null))).filter((x): x is { dir: string; cmd: string; label: string } => !!x),
      ];
      if (!todo.length) return { ran: false, ok: false, out: '', missing: '' };
      await r.set({ status: 'testing' });
      let ok = true, out = '', ran = false, missing = '';
      for (const x of todo) {
        const s = await runOne(x.dir, x.cmd, x.label);
        if (s.missing) { missing ||= s.missing; continue; } // the runner isn't installed here: nothing ran, and no fix round can change that
        ran = true;
        if (s.code !== 0) { ok = false; out += `${x.label ? `[${x.label.trim()}] ` : ''}${s.out.slice(-6000)}\n`; }
      }
      return { ran, ok: ran && ok, out: (ok ? '' : out).slice(-6000), missing };
    };
    const testNames = () => [testCmd, ...sides.map((x) => x.test && `${x.test} (${x.name})`)].filter(Boolean).join(", ");
    let tests = await runTests();
    let review: Review | null = null;
    let skipped = ''; // why the fast model let the change go without a full review
    const reviewOnce = async () => {
      if (plan.hold) return null; // the review comes when (and if) this work is finished
      const rv = plan.reviewer;
      if (!rv || !caps.vendors.includes(rv.vendor) || rv.vendor === vendor) { r.ev('info', 'no second-vendor reviewer available on this machine; skipping review'); return null; }
      const d = await diffAll();
      const tc = reposCfg().task ?? {};
      if (d.lines < (tc.review_min_diff_lines ?? 1)) return null;
      // A fast model looks at what changed (the files and their sizes, never the code) and skips the full review when
      // there is nothing worth checking.
      const asked = open.ask === t.prompt ? t.prompt : `${t.prompt}\n\nFollow-up (this change):\n${open.ask}`;
      if (tc.review_triage !== false) {
        const must = mustReview({ lines: d.lines, alwaysLines: tc.review_always_lines ?? 400, chars: d.text.length, testsFailed: tests.ran && !tests.ok,
          required: rule.require_review === true || sides.some((x) => x.rule.require_review === true), lastAskedChanges: review?.verdict === 'request_changes' });
        if (!must) {
          const v = await api('POST', `/api/tasks/${t.id}/triage`, { ask: asked, files: diffFilesSummary(d.text), lines: d.lines, tests: tests.ran ? (tests.ok ? 'passed' : 'failed') : '' })
            .catch((e) => ({ review: true, why: `could not ask the fast model: ${(e as Error).message}` }));
          if (v?.review === false) { skipped = v.why || 'not worth a review'; r.ev('info', `review skipped${v.by ? ` (${v.by})` : ''}: ${skipped}`); return null; }
          r.ev('info', `worth a review${v?.by ? ` (${v.by})` : ''}: ${v?.why ?? ''}`);
        }
      }
      skipped = '';
      await r.set({ status: 'reviewing' });
      r.ev('info', `review by ${rv.vendor}/${rv.model}`);
      const out = await meter(r, rv.vendor, {
        cwd: wt, addDirs: rv.vendor === 'claude' && sides.length ? sides.map((x) => x.wt) : undefined, tools: rv.vendor === 'claude' ? toolRules([], caps.connectors, 'plan') : undefined, prompt: (sides.length ? `This change spans several projects; the diff puts each one's files under its name. ${t.repo} is this folder; ${sides.map((x) => `${x.name} is at ${x.wt}`).join('; ')}.\n\n` : '') + reviewPrompt(asked, d.text, tests.ran ? `${tests.ok ? 'PASSED' : 'FAILED'}\n${tests.out}` : ''),
        model: rv.model, billing: 'subscription', readOnly: true, schema: REVIEW_SCHEMA, timeoutMs: 20 * 60000, signal: r.ac.signal,
        onEvent: () => {}, approve: async () => false,
      });
      if (!out.ok) { r.ev('error', `review failed: ${out.error}`); return null; }
      const cr = cleanReview(out.structured, `${rv.vendor}/${rv.model}`, await changedAll());
      if (!cr) { r.ev('error', 'reviewer answer did not match the schema'); return null; }
      r.ev('review', `${cr.verdict}: ${cr.summary}\n${cr.findings.map((f) => `[${f.severity}] ${f.file}:${f.line} ${f.claim}`).join('\n')}${cr.dropped ? `\n(${cr.dropped} findings dropped for missing evidence)` : ''}`);
      return cr;
    };
    review = await reviewOnce();
    const rounds = reposCfg().task?.fix_rounds ?? 2;
    for (let i = 0; i < rounds && (review?.verdict === 'request_changes' || (tests.ran && !tests.ok)); i++) {
      await r.set({ status: 'running' });
      const why = [review?.verdict === 'request_changes' ? fixPrompt(review) : '', tests.ran && !tests.ok ? `The tests (${testNames()}) fail:\n${tests.out.slice(-3000)}` : ''].filter(Boolean).join('\n\n');
      r.ev('info', 'fix round');
      const fix = await meter(r, vendor, {
        cwd: wt, prompt: `${why}\n\n${rules}`, model, billing: billing as any, sessionId: res.sessionId, timeoutMs,
        budgetUsd: plan.budgetUsd, signal: r.ac.signal, ...r.opts(vendor), onEvent: (k, x) => r.ev(k, x), approve: (s, d) => r.approve(vendor, s, d),
      });
      if (fix.costUsd > 0) await api('POST', '/api/spend', { vendor, usd: fix.costUsd, note: `task ${t.id} fix` }).catch(() => {});
      if (!fix.ok) { r.ev('error', `fix round failed: ${fix.error}`); break; }
      await postAll();
      tests = await runTests();
      review = await reviewOnce();
    }

    if (r.ac.signal.aborted) { await r.done({ branchPushed: await pushWorktree() }); return; }
    // 4. Commit.
    if (!plan.hold) await r.set({ status: 'merging', review: review ? JSON.stringify(review) : null });
    changed = await G.changedFiles(wt);
    // A short follow-up ("go ahead") says little: the commit is named for the task then.
    const asked = (open.ask.trim().length >= 25 ? open.ask : t.prompt).trim().split('\n')[0];
    const title = G.commitSubject(res.text) ?? asked.slice(0, 70);
    const body = [
      ...(title === asked.slice(0, 70) ? [] : [`Request: ${asked.slice(0, 300)}`]),
      `switchboard task #${t.id}: ${vendor}/${model} on ${HOST}`,
      tests.ran ? `Tests (${testNames()}): ${tests.ok ? 'passed' : 'FAILED'}` : tests.missing ? `Tests: could not run on ${HOST} (${tests.missing})` : 'Tests: none found',
      ...(sides.length ? [`Part of one change across ${[t.repo, ...sides.map((x) => x.name)].join(', ')}`] : []),
      review ? `Review by ${review.reviewer}: ${review.verdict}${review.findings.length ? ` (${review.findings.length} findings)` : ''}` : `Review: skipped${skipped ? ` (fast check: ${skipped})` : ''}`,
    ].join('\n');
    if (changed.length) {
      await G.diffText(wt, startRef, 1); // stages everything except shared dependency folders
      const c = await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title, '-m', body);
      if (c.code !== 0) throw new Error(`commit failed: ${c.err || c.out}`);
    }
    for (const x of sides) {
      if (!(await G.changedFiles(x.wt)).length) continue;
      await G.diffText(x.wt, x.startRef, 1);
      const c = await G.git(x.wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', title, '-m', body);
      if (c.code !== 0) throw new Error(`commit failed in ${x.name}: ${c.err || c.out}`);
    }

    // Stop here when asked to (hold): the work stays on its branch, pushed so the other Mac can reach it,
    // until the daemon sends this task back to finish or tells this Mac to discard it.
    if (plan.hold) {
      let branchPushed = false;
      if (origin) {
        const push = await G.git(wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force');
        if (push.code === 0) branchPushed = true;
        else r.ev('info', `couldn't push ${branch} (it stays on ${HOST}): ${push.err.trim().slice(0, 300)}`);
      }
      for (const x of sides) if (!(await pushSide(r, t, x, branch))) branchPushed = false;
      await r.done({ status: 'done_local', branchPushed, result: `Ready on branch ${branch} (${tests.ran ? `tests ${tests.ok ? 'passed' : 'failed'}` : 'no tests'}). Not merged: waiting for the go-ahead.`, url: null });
      return;
    }

    // 5. Always merge into main and deploy; no pull requests. Failing tests or review findings don't stop it,
    // they are noted on the result. Only a repo marked require_review in config/repos.json (none today) waits for a clean review.
    const high = (review?.findings ?? []).filter((f) => f.severity === 'high');
    const caveats = [
      tests.ran && !tests.ok ? `tests still fail after ${rounds} fix rounds` : '',
      high.length ? `${high.length} high-severity review findings left` : '',
    ].filter(Boolean);
    if (caveats.length) r.ev('info', `merging anyway: ${caveats.join('; ')}`);
    const note = caveats.length ? ` (${caveats.join('; ')})` : '';
    let why = '';
    if (sides.length) {
      // Several projects: each one with commits is merged and deployed on its own, the main one first.
      await r.flush();
      const go = await api('POST', `/api/tasks/${t.id}/update`, { status: 'merging' }).catch(() => null);
      if (go?.cancelled || r.ac.signal.aborted) { r.ac.abort(); await r.done({ branchPushed: await pushWorktree() }); return; }
      const all: Side[] = [{ name: t.repo, repo, wt, rule, origin, base, startRef, test: testCmd }, ...sides];
      const lines: string[] = [];
      let merged = 0, deployed = 0, depFailed = 0, local = 0, stuck = 0, pushFailed = false, sha = '';
      for (const x of all) {
        if ((await G.git(x.wt, 'rev-list', '--count', `${x.startRef}..HEAD`)).out.trim() === '0') { await G.removeWorktree(x.repo, x.wt, branch, true); continue; }
        if (!x.origin) { lines.push(`${x.name}: committed on local branch ${branch} (repo has no origin)`); local++; continue; }
        const strict = x.rule.require_review === true && review?.verdict !== 'approve';
        const m = strict ? { ok: false as const, why: review ? 'the review asked for changes and this repo needs a clean review' : 'no second-vendor review ran and this repo needs one' }
          : await mergeAndPush(r, x.wt, x.base, vendor, model, billing as string, res.sessionId, timeoutMs, plan.budgetUsd, x.test);
        if (!m.ok) {
          r.ev('info', `${x.name} not merged: ${m.why}`);
          const p = await G.git(x.wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force-with-lease');
          if (p.code !== 0) pushFailed = true;
          lines.push(`${x.name}: not merged (${m.why}); ${p.code === 0 ? `the work is on branch ${branch}` : `pushing ${branch} failed: ${p.err.trim().slice(0, 200)}`}`);
          stuck++;
          if (p.code === 0) await G.removeWorktree(x.repo, x.wt, branch, false);
          continue;
        }
        merged++; sha ||= m.sha;
        await r.set({ status: 'merging', url: sha, result: `merged ${x.name} into ${x.base} as ${m.sha}` });
        const dep = await deploy(r, x.repo, x.wt, x.rule);
        if (dep.status === 'ok') deployed++;
        if (dep.status === 'failed') depFailed++;
        lines.push(`${x.name}: merged into ${x.base} as ${m.sha}${dep.status === 'ok' ? ` and deployed (${dep.note})` : dep.status === 'failed' ? `, but the deploy failed: ${dep.note}` : `; ${dep.note}`}`);
        await G.removeWorktree(x.repo, x.wt, branch, true);
        if (plan.finish) await G.git(x.repo, 'push', '-q', 'origin', '--delete', branch);
      }
      const head = `${stuck ? `not all merged` : merged ? `merged ${merged} project${merged > 1 ? 's' : ''}` : 'committed'}${note}`;
      const result = `${head}:\n${lines.map((l) => `- ${l}`).join('\n')}`;
      if (stuck) await r.done({ status: pushFailed && !merged ? 'failed' : 'not_merged', branchPushed: !pushFailed, result, url: sha || null });
      else if (!merged) await r.done({ status: 'done_local', result, url: null });
      else await r.done({ status: depFailed ? 'deploy_failed' : deployed ? 'deployed' : local ? 'done_local' : 'merged', result, url: sha });
      return;
    }
    if (rule.require_review === true && review?.verdict !== 'approve') why = review ? 'the review asked for changes and this repo needs a clean review' : 'no second-vendor review ran and this repo needs one';
    if (!origin) {
      await r.done({ status: 'done_local', result: `committed on local branch ${branch} (repo has no origin)`, url: null });
      return;
    }
    if (!why) {
      // Say "merging" before anything reaches main: a stop (or a race's "use the other one") either lands before
      // this and is honoured, or comes after it and is told it is too late.
      await r.flush();
      const go = await api('POST', `/api/tasks/${t.id}/update`, { status: 'merging' }).catch(() => null);
      if (go?.cancelled || r.ac.signal.aborted) { r.ac.abort(); await r.done({ branchPushed: await pushWorktree() }); return; }
      const merged = await mergeAndPush(r, wt, base, vendor, model, billing as string, res.sessionId, timeoutMs, plan.budgetUsd, testCmd);
      if (merged.ok) {
        const sha = merged.sha;
        await r.set({ status: 'merging', url: sha, result: `merged into ${base} as ${sha}` });
        let dep = await deploy(r, repo, wt, rule);
        if (dep.status === 'failed') {
          // One try at fixing it: the agent can't reach the network, but it can fix a build or config error.
          r.ev('info', `asking ${vendor} to look at the deploy failure`);
          const fix = await meter(r, vendor, {
            cwd: wt, model, billing: billing as any, sessionId: res.sessionId, timeoutMs, budgetUsd: plan.budgetUsd, signal: r.ac.signal,
            prompt: `The change was merged, but the deploy command \`${detectDeploy(wt, rule.deploy)}\` failed:\n${dep.log.slice(-4000)}\n\nIf the failure comes from the code or its build config, fix it. If it is credentials, network or the hosting service, change nothing and say so.\n\n${TASK_RULES}`,
            ...r.opts(vendor), onEvent: (k, x) => r.ev(k, x), approve: (s2, d) => r.approve(vendor, s2, d),
          });
          if (fix.ok && (await G.changedFiles(wt)).length) {
            await G.diffText(wt, 'HEAD', 1);
            await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', G.commitSubject(fix.text) ?? `Fix deploy for switchboard task #${t.id}`);
            const again = await mergeAndPush(r, wt, base, vendor, model, billing as string, res.sessionId, timeoutMs, plan.budgetUsd, testCmd);
            if (again.ok) dep = await deploy(r, repo, wt, rule);
          }
        }
        await r.done(dep.status === 'none'
          ? { status: 'merged', result: `merged into ${base} as ${sha}${note}; ${dep.note}`, url: sha }
          : dep.status === 'ok'
            ? { status: 'deployed', result: `merged into ${base} as ${sha} and deployed (${dep.note})${note}`, url: sha }
            : { status: 'deploy_failed', result: `merged into ${base} as ${sha}${note}, but the deploy failed: ${dep.note}`, url: sha });
        await G.removeWorktree(repo, wt, branch, true);
        if (plan.finish) await G.git(repo, 'push', '-q', 'origin', '--delete', branch); // the copy pushed while it waited for the go-ahead
        return;
      }
      why = merged.why;
    }
    // Not merged (unresolvable conflicts, or a repo that needs a clean review): the work stays on its branch on
    // GitHub, no pull request. A follow-up message carries on from there.
    r.ev('info', `not merged: ${why}`);
    const push = await G.git(wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force-with-lease');
    if (push.code !== 0) { await r.done({ status: 'failed', result: `not merged (${why}), and pushing ${branch} failed: ${push.err.trim()}` }); return; }
    await r.done({ status: 'not_merged', branchPushed: true, result: `not merged: ${why}${note}. The work is on branch ${branch}.`, url: null });
    await G.removeWorktree(repo, wt, branch, false);
  } catch (e: any) {
    r.ev('error', String(e?.stack ?? e));
    await r.done({ status: 'failed', result: String(e?.message ?? e).slice(0, 2000) });
  }
}


/** Another project a task changes, beside its own: its worktree on the task's branch, and what it merges into. */
type Side = { name: string; repo: string; wt: string; rule: any; origin: boolean; base: string; startRef: string; test: string | null };

/** Drop side repos that resolve (e.g. via symlink) to the main repo or to an earlier side repo, so git never
 *  tries to open two worktrees on the same branch in the same repository. */
export function uniqueSideRepos(mainRepo: string, also: string[], projects = PROJECTS): string[] {
  const real = (name: string) => { const p = join(projects, name); try { return realpathSync(p); } catch { return p; } };
  const seen = new Set<string>([real(mainRepo)]);
  const out: string[] = [];
  for (const name of also) {
    if (!name || name === mainRepo) continue;
    const p = real(name);
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(name);
  }
  return out;
}

/** Make the worktree of another project the task changes, bringing its branch from origin when the task moved Macs. */
export async function openSide(r: Run, t: Task, plan: Plan, name: string, branch: string): Promise<Side> {
  const repo = join(PROJECTS, name), wt = G.sideWorktree(WT, t.id, name), rule = repoRule(reposCfg(), name);
  if (rule.deny) throw new Error(`${name} is closed to switchboard tasks (config/repos.json)`);
  if (!existsSync(join(repo, '.git'))) throw new Error(`${name} is not a git repo on ${HOST}`);
  const origin = await G.hasOrigin(repo);
  const base = await G.baseBranch(repo, rule.base ?? null);
  if (origin && (plan.movedHost || (plan.finish && !existsSync(join(wt, '.git'))))) {
    // No such branch is fine: the agent may not have touched this project before it moved. Any other failure
    // (network, login) stops here, or the work saved there would be left out and the rest merged without it.
    const fetched = await G.git(repo, 'fetch', '-q', 'origin', `refs/heads/${branch}`);
    if (fetched.code !== 0 && !/couldn't find remote ref/i.test(fetched.err)) {
      throw new Error(`couldn't fetch ${branch} of ${name} from origin: ${fetched.err.trim() || fetched.out.trim() || `exit ${fetched.code}`}`);
    }
    if (fetched.code === 0) {
      const sync = existsSync(join(wt, '.git')) ? await G.git(wt, 'reset', '--hard', 'FETCH_HEAD') : await G.git(repo, 'branch', '-f', branch, 'FETCH_HEAD');
      if (sync.code !== 0) throw new Error(`couldn't update ${branch} in ${name}: ${sync.err.trim() || sync.out.trim()}`);
    }
  }
  await G.makeWorktree(repo, wt, branch, base, origin);
  return { name, repo, wt, rule, origin, base, startRef: origin ? `origin/${base}` : base, test: G.detectTest(wt, rule.test ?? null) };
}

/** Save another project's work so far on its branch at origin (a stop, a handoff). True when nothing is left behind. */
export async function pushSide(r: Run, t: Task, x: Side, branch: string): Promise<boolean> {
  if (!existsSync(join(x.wt, '.git'))) return true;
  const ahead = async () => (await G.git(x.wt, 'rev-list', '--count', `${x.startRef}..HEAD`)).out.trim() !== '0';
  if (!x.origin) return (await G.changedFiles(x.wt)).length === 0 && !(await ahead());
  if ((await G.changedFiles(x.wt)).length) {
    await G.diffText(x.wt, x.startRef, 1);
    const c = await G.git(x.wt, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', `WIP: switchboard task #${t.id} on ${HOST}`);
    if (c.code !== 0) { r.ev('info', `couldn't commit ${branch} in ${x.name} (it stays on ${HOST}): ${(c.err || c.out).trim().slice(0, 300)}`); return false; }
  }
  if (!(await ahead())) return true;
  const push = await G.git(x.wt, 'push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`, '--force');
  if (push.code !== 0) { r.ev('info', `couldn't push ${branch} in ${x.name} (it stays on ${HOST}): ${push.err.trim().slice(0, 300)}`); return false; }
  return true;
}

/** A discarded task's worktrees in other projects (wt/<id>-<topic>+<name>): each removed with its branch, here and
 *  at origin. The repo is the one the worktree belongs to, so nothing else is needed to find them. */
export async function discardSides(id: number, branch: string) {
  let names: string[] = [];
  try { names = readdirSync(WT).filter((n) => n.startsWith(`${id}-`)); } catch { return; }
  for (const n of names) {
    const wt = join(WT, n);
    const common = (await G.git(wt, 'rev-parse', '--path-format=absolute', '--git-common-dir')).out.trim();
    const repo = common.endsWith('/.git') ? dirname(common) : '';
    if (!repo || !existsSync(repo)) continue;
    await G.removeWorktree(repo, wt, branch, true);
    if (await G.hasOrigin(repo)) await G.git(repo, 'push', '-q', 'origin', '--delete', branch);
  }
}

/** Remove the other projects' worktrees (and their branches, when nothing on them is kept). */
export async function closeSides(sides: Side[], branch: string, deleteBranch: boolean) {
  for (const x of sides) await G.removeWorktree(x.repo, x.wt, branch, deleteBranch);
}

// Bring the task branch up to date with origin/<base> and push it there. A conflict goes back to the agent
// once; tests run again after any merge from main.
async function mergeAndPush(r: Run, wt: string, base: string, vendor: string, model: string, billing: string,
  sessionId: string | null, timeoutMs: number, budgetUsd: number, testCmd: string | null): Promise<{ ok: true; sha: string } | { ok: false; why: string }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await G.git(wt, 'fetch', '-q', 'origin', base);
    const behind = (await G.git(wt, 'rev-list', '--count', `HEAD..origin/${base}`)).out.trim() !== '0';
    if (behind) {
      const rb = await G.git(wt, 'rebase', '-q', `origin/${base}`);
      if (rb.code !== 0) {
        await G.git(wt, 'rebase', '--abort');
        const m = await G.git(wt, '-c', 'commit.gpgsign=false', 'merge', '--no-edit', '-q', `origin/${base}`);
        if (m.code !== 0) {
          const files = (await G.git(wt, 'diff', '--name-only', '--diff-filter=U')).out.trim();
          r.ev('info', `merge conflict with ${base} in:\n${files}\nasking ${vendor} to resolve it`);
          const fix = await meter(r, vendor, {
            cwd: wt, model, billing: billing as any, sessionId, timeoutMs, budgetUsd, signal: r.ac.signal,
            prompt: `Merging the latest ${base} into this branch left conflicts in:\n${files}\n\nResolve every conflict, keeping both sides' intent. Remove all conflict markers. Do not commit; switchboard will.\n\n${TASK_RULES}`,
            ...r.opts(vendor), onEvent: (k, x) => r.ev(k, x), approve: (s, d) => r.approve(vendor, s, d),
          });
          const markers = (await G.git(wt, 'grep', '-l', '-E', '^(<<<<<<<|>>>>>>>) ', '--', ...files.split('\n').filter(Boolean))).out.trim();
          if (!fix.ok || markers) { await G.git(wt, 'merge', '--abort'); return { ok: false, why: `could not resolve merge conflicts with ${base}${markers ? ` (markers left in ${markers})` : ''}` }; }
          await G.diffText(wt, 'HEAD', 1);
          const c = await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit');
          if (c.code !== 0) return { ok: false, why: `merge commit failed: ${c.err.trim()}` };
        }
      }
      if (testCmd) {
        const wrapped = onPath('calm') ? `calm ${testCmd}` : testCmd;
        const s = await G.shell(wrapped, wt, 25 * 60000);
        r.ev(s.code === 0 ? 'info' : 'error', `tests after updating from ${base}: ${s.code === 0 ? 'passed' : `failed\n${s.out.slice(-2000)}`}`);
        // Noted, not blocking: tasks always merge.
      }
    }
    const p = await G.git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${base}`);
    if (p.code === 0) return { ok: true, sha: (await G.git(wt, 'rev-parse', '--short', 'HEAD')).out.trim() };
    r.ev('info', `push to ${base} rejected, retrying: ${p.err.trim()}`);
  }
  return { ok: false, why: `${base} kept moving; push rejected 3 times` };
}

// A split task's integration: bring each part's branch into the worktree, in order. A conflict goes to the agent
// once (`resolve` stands in for the agent in tests). Returns why it stopped, or '' when every part is in.
export async function mergeParts(r: Run, wt: string, parts: { branch: string; title: string }[], origin: boolean, plan: Plan, timeoutMs: number,
  resolve?: (files: string, title: string) => Promise<boolean>): Promise<string> {
  for (const p of parts) {
    if (!/^[\w./-]+$/.test(p.branch)) return `bad branch name for part "${p.title}"`;
    if (origin) await G.git(wt, 'fetch', '-q', 'origin', `+refs/heads/${p.branch}:refs/remotes/origin/${p.branch}`);
    let ref = '';
    for (const c of [p.branch, `origin/${p.branch}`]) if (!ref && (await G.git(wt, 'rev-parse', '--verify', '-q', `${c}^{commit}`)).code === 0) ref = c;
    if (!ref) return `the work of part "${p.title}" (${p.branch}) is not on ${HOST}${origin ? ' or on the remote' : ', and this project has no remote to fetch it from'}`;
    const m = await G.git(wt, '-c', 'commit.gpgsign=false', 'merge', '--no-edit', '-q', ref);
    if (m.code === 0) { r.ev('info', `merged part: ${p.title}`); continue; }
    const files = (await G.git(wt, 'diff', '--name-only', '--diff-filter=U')).out.trim();
    if (!files) { await G.git(wt, 'merge', '--abort'); return `couldn't merge part "${p.title}": ${(m.err || m.out).trim().slice(0, 300)}`; }
    r.ev('info', `part "${p.title}" conflicts with the parts before it in:\n${files}\nasking ${plan.vendor} to resolve it`);
    const fixed = resolve ? await resolve(files, p.title) : (await meter(r, plan.vendor, {
      cwd: wt, model: plan.model, billing: plan.billing as any, timeoutMs, budgetUsd: plan.budgetUsd, signal: r.ac.signal,
      prompt: `This task was split into parts that were built separately. Merging the part "${p.title}" into the parts before it left conflicts in:\n${files}\n\nResolve every conflict, keeping both sides' intent. Remove all conflict markers. Do not commit; switchboard will.\n\n${TASK_RULES}`,
      ...r.opts(plan.vendor), onEvent: (k, x) => r.ev(k, x), approve: (s, d) => r.approve(plan.vendor, s, d),
    })).ok;
    const markers = (await G.git(wt, 'grep', '-l', '-E', '^(<<<<<<<|>>>>>>>) ', '--', ...files.split('\n').filter(Boolean))).out.trim();
    if (!fixed || markers) { await G.git(wt, 'merge', '--abort'); return `could not resolve the conflicts between part "${p.title}" and the parts before it${markers ? ` (markers left in ${markers})` : ''}`; }
    await G.diffText(wt, 'HEAD', 1);
    const c = await G.git(wt, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-edit');
    if (c.code !== 0) return `merge commit failed for part "${p.title}": ${c.err.trim().slice(0, 300)}`;
    r.ev('info', `merged part: ${p.title} (conflicts resolved)`);
  }
  return '';
}

// A task that stopped before merging and was not chosen: its worktree and branch go, here and on the remote.
async function discardTask(d: { id: number; repo: string; branch: string }) {
  try {
    if (!/^sb\/task-\d+$/.test(String(d.branch)) || !/^[\w.-]+(\/[\w.-]+)?$/.test(String(d.repo))) throw new Error('bad discard request');
    const repo = join(PROJECTS, d.repo);
    if (existsSync(join(repo, '.git'))) {
      await G.removeWorktree(repo, join(WT, String(d.id)), d.branch, true);
      if (await G.hasOrigin(repo)) await G.git(repo, 'push', '-q', 'origin', '--delete', d.branch);
    }
    await discardSides(d.id, d.branch);
  } catch (e: any) { console.error(`discard ${d.id}: ${e.message}`); }
  await api('POST', '/api/hold/discarded', { id: d.id }).catch(() => {});
}

// Local-only files deploy scripts need (env files, secrets) live in the main checkout, never in git.
const DEPLOY_LOCAL = /(^|\/)(\.env[^/]*|[^/]*\.env|\.dev\.vars|secrets?|\.secrets|credentials[^/]*|[^/]*\.local)$/i;

export function detectDeploy(dir: string, configured: string | null | undefined): string | null {
  if (configured !== null && configured !== undefined) return configured || null;
  if (existsSync(join(dir, 'deploy.sh'))) return 'bash deploy.sh';
  if (existsSync(join(dir, 'scripts', 'deploy.sh'))) return 'bash scripts/deploy.sh';
  try {
    if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).scripts?.deploy) return 'npm run deploy';
  } catch {}
  try { if (/^deploy:/m.test(readFileSync(join(dir, 'Makefile'), 'utf8'))) return 'make deploy'; } catch {}
  return null;
}

async function deploy(r: Run, repo: string, wt: string, rule: any): Promise<{ status: 'ok' | 'failed' | 'none'; note: string; log: string }> {
  const cmd = detectDeploy(wt, rule.deploy);
  if (!cmd) return { status: 'none', note: 'no deploy step found, so the push to main is the deploy (repo-sync, Pages or CI picks it up)', log: '' };
  await r.set({ status: 'deploying' as any });
  const ign = (await G.git(repo, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory')).out.split('\n')
    .map((x) => x.replace(/\/$/, '')).filter((x) => x && !x.includes('node_modules') && DEPLOY_LOCAL.test(x));
  for (const f of ign) {
    const dst = join(wt, f);
    if (!existsSync(dst) && existsSync(dirname(dst))) try { symlinkSync(join(repo, f), dst); } catch {}
  }
  r.ev('info', `deploying: ${cmd}${ign.length ? ` (linked ${ign.join(', ')} from the main checkout)` : ''}`);
  const s = await G.shell(cmd, wt, 30 * 60000, G.DEPLOY_GIT_ENV);
  r.ev(s.code === 0 ? 'info' : 'error', `deploy ${s.code === 0 ? 'finished' : `failed (exit ${s.code})`}\n${s.out.slice(-3000)}`);
  return s.code === 0 ? { status: 'ok', note: cmd, log: s.out } : { status: 'failed', note: s.out.trim().split('\n').slice(-3).join(' / ').slice(0, 400), log: s.out };
}

// --- side chats --------------------------------------------------------------
// A question about a task, answered apart from it: a read-only copy of the task's session (so it knows
// everything the agent did) that never touches the task. Later questions carry on in that copy.
let sideLine: Promise<void> = Promise.resolve();
let sideBusy = 0;
const SIDE_RULES = 'This is a side question from the user about the task above. Answer it and change nothing: no edits, no commands with side effects. The task itself carries on separately and will not see this exchange.';

async function sideChat(q: { id: number; text: string; task: Task; earlier?: number }) {
  const t = q.task;
  const answer = (text: string, sideSession?: string | null) =>
    api('POST', `/api/tasks/${t.id}/answer`, { message: q.id, text, sideSession: sideSession ?? undefined }).catch(() => {});
  try {
    const vendor = t.vendor && DRIVERS[t.vendor] && caps.vendors.includes(t.vendor) ? t.vendor : caps.vendors.find((v) => v === 'codex') ?? caps.vendors[0];
    if (!vendor) { await answer(`No agent is signed in on ${HOST} to answer.`); return; }
    const model = vendor === t.vendor && t.model ? t.model : resolveModel(routingCfg().models?.[vendor]?.fast ?? routingCfg().models?.[vendor]?.default ?? '', caps.models[vendor] ?? []) ?? '';
    // Where the task's files are: its worktree while it runs, else the repo, else its scratch folder.
    const wt = join(WT, String(t.id)), repo = t.repo ? join(PROJECTS, t.repo) : '', scratch = join(HOME, '.switchboard', 'scratch', `task-${t.id}`);
    const files = [wt, repo, scratch].find((d) => d && existsSync(d)) ?? HOME;
    // Claude finds a session by the folder it ran in, so a copy of it has to start from that same path.
    const home = t.repoMode === 'none' || t.repoMode === 'folder' ? scratch : wt;
    const sameVendor = vendor === t.vendor;
    const from = sameVendor ? t.sideSession ?? t.sessionId : null;
    let made = false;
    if (from && vendor === 'claude' && !existsSync(home)) { mkdirSync(home, { recursive: true }); made = true; }
    const avail = caps.accounts[vendor] ?? [];
    const sideAccount = vendor === t.vendor && t.account && (!avail.length || avail.includes(t.account))
      ? t.account
      : (avail.length && !avail.includes(MAIN) ? avail[0] : (vendor === t.vendor ? t.account : undefined));
    const base = { model, billing: 'subscription' as const, account: sideAccount, readOnly: true, timeoutMs: 15 * 60000, onEvent: () => {}, approve: async () => false,
      tools: vendor === 'claude' ? toolRules(t.tools ?? [], caps.connectors, 'plan') : undefined };
    let res: RunResult | null = null;
    if (from && vendor !== 'agy') {
      res = await DRIVERS[vendor].run({ ...base, cwd: vendor === 'claude' ? home : files, addDirs: files !== home ? [files] : undefined,
        sessionId: from, fork: !t.sideSession, prompt: `${q.text}\n\n${SIDE_RULES}` });
    }
    if (made) try { rmdirSync(home); } catch {}
    if (!res?.ok) {
      // No session to copy (or it wouldn't open): start fresh from the task's log.
      const d = await api('GET', `/api/tasks/${t.id}`).catch(() => null);
      const log = (d?.events ?? []).filter((e: any) => !['route', 'status'].includes(e.kind)).map((e: any) => `[${e.kind}] ${e.text}`).join('\n').slice(-12000);
      const past = (d?.messages ?? []).filter((m: any) => m.kind === 'side' && m.state === 'done').map((m: any) => `Q: ${m.text}\nA: ${m.answer}`).join('\n\n').slice(-4000);
      res = await DRIVERS[vendor].run({ ...base, cwd: files, sessionId: null,
        prompt: `A task the user gave an agent${t.repo ? ` in ${t.repo}` : ''}:\n${t.prompt}\n\nIts log so far (status ${t.status}):\n${log || '(nothing yet)'}\n\n${past ? `Earlier side questions:\n${past}\n\n` : ''}The user asks:\n${q.text}\n\n${SIDE_RULES}` });
    }
    await answer(res.ok ? res.text || '(no answer)' : `Couldn't answer: ${res.error ?? 'no result'}`, res.ok && sameVendor ? res.sessionId : null);
  } catch (e: any) {
    await answer(`Couldn't answer: ${e.message}`);
  }
}

// --- adding an account -------------------------------------------------------
// "Add account" on the Quota screen: one sign-in at a time, next to whatever tasks run.
let signLine: Promise<void> = Promise.resolve();
let signing = 0;
async function addAccount(j: SignInJob) {
  if (!isMulti(j.vendor) || !ACCOUNT_NAME.test(j.name) || j.name === MAIN || !/^[\w-]{36}$/.test(j.id)) return;
  const ok = await signIn(j, j.vendor === 'claude' ? 'claude' : CODEX_BIN, (r) => api('POST', `/api/accounts/signin/${j.id}/report`, r),
    { share: (l) => syncLogins({ give: { [j.name]: l } }) });
  if (!ok) return;
  // Known at once, not at the next ten-minute look; its first quota reading follows on the next tick.
  const mine = caps.accounts[j.vendor] ??= [];
  if (!mine.includes(j.name)) mine.push(j.name);
  if (!caps.vendors.includes(j.vendor)) caps.vendors.push(j.vendor);
  lastQuota = 0;
}

// --- shared logins -----------------------------------------------------------
// Claude accounts signed in once for every machine (src/logins.ts). The heartbeat says which this machine has; when the
// daemon's differ it says so, and they are fetched here. Nothing of it is logged but the names.
const shared = () => (process.env.SB_VENDORS ? {} : sharedHere()); // tests
async function syncLogins(x: { give?: Record<string, Login>; dead?: Record<string, string> } = {}): Promise<void> {
  const have = shared(), mine = caps.accounts.claude ??= [];
  const r = await api('POST', '/api/accounts/logins', { host: HOST, have, own: mine.filter((a) => a !== MAIN && !have[a]), ...x });
  for (const [name, l] of Object.entries(r?.set ?? {})) {
    if (!ACCOUNT_NAME.test(name) || name === MAIN || !okLogin(l)) continue;
    writeLogin(syncAccount('claude', name), l);
    if (!mine.includes(name)) mine.push(name);
    if (!caps.vendors.includes('claude')) caps.vendors.push('claude');
    console.log(`login "${name}": taken from the daemon`);
  }
  for (const name of r?.drop ?? []) if (have[name]) {
    dropLogin(accountDir('claude', name));
    caps.accounts.claude = (caps.accounts.claude ?? []).filter((a) => a !== name);
    console.log(`login "${name}": removed`);
  }
  if (caps.accounts.claude && caps.accounts.claude.length === 0) {
    delete caps.accounts.claude;
    caps.vendors = caps.vendors.filter((v) => v !== 'claude');
  }
  const give = Object.fromEntries((r?.want ?? []).filter((n: string) => have[n]).map((n: string) => [n, readLogin(accountDir('claude', n))]).filter(([, l]: any) => l));
  if (!x.give && Object.keys(give).length) await syncLogins({ give });
}

// --- main loop -------------------------------------------------------------
let daemonLimits: Record<string, number> = {};
let daemonRole: WorkerRole | null = null;
function currentRole(): WorkerRole {
  return daemonRole ?? defaultRole(PLATFORM, process.env.SB_ROLE ?? client.role);
}
function limits() {
  const l = reposCfg().limits ?? {};
  return { max_running: 2, max_load_per_core: 0.7, min_free_mem_pct: 20, ...(l.default ?? {}), ...(l[HOST] ?? {}), ...daemonLimits };
}

// Watchers' command checks (Automations): handed over in the heartbeat reply, run at low priority, reported back.
const checks = checkRunner({ host: HOST, projects: PROJECTS, post: (path, body) => api('POST', path, body), testCommand: (dir, repo) => G.detectTest(dir, repoRule(reposCfg(), repo).test ?? null) });

let lastQuota = 0;
async function tick() {
  if (now() - caps.at > 600) await refreshCaps();
  // The daemon can only read quota for vendors signed in on its own Mac; report Codex's from here.
  if (caps.vendors.includes('codex') && now() - lastQuota > 300) {
    lastQuota = now();
    for (const name of caps.accounts.codex ?? [MAIN]) codexFor(name).poll().catch(() => {}); // snapshots go to the daemon through each client's callback
  }
  const lim = limits();
  const role = currentRole();
  const load = cpuLoad();
  const mem = freeMemPct();
  const busy = running.size - asking.size >= lim.max_running ? 'slots' : mem < lim.min_free_mem_pct ? 'memory' : load >= lim.max_load_per_core ? 'cpu' : null; // cpu: the CPU and nothing else
  const room = !busy;
  const res = await api('POST', '/api/worker/heartbeat', {
    host: HOST, platform: PLATFORM, arch: ARCH, role, server: role === 'server', vendors: caps.vendors, accounts: caps.accounts, claudeCli: onPath('claude'), logins: shared(), repos: caps.repos, remotes: caps.remotes, xcode: caps.xcode, running: [...running.keys()], models: caps.models,
    load: Number(load.toFixed(2)), freeMemPct: mem, room, busy, maxRunning: lim.max_running, head: gitHead().slice(0, 7),
    apiKey: !!process.env.ANTHROPIC_API_KEY, connectors: caps.connectors,
    ...(cardsSent !== caps.at ? { cards: caps.cards } : {}),
  });
  daemonLimits = res?.limits && typeof res.limits === 'object' ? res.limits : {};
  daemonRole = res?.role === 'server' || res?.role === 'personal' ? res.role : null;
  if (res?.cards != null) cardsSent = caps.at; // kept by the daemon; an older daemon ignores them, so send again
  if (res?.wantCards) cardsSent = -1; // a daemon that started since they were sent asks for them again
  for (const d of res?.discard ?? []) if (!running.has(Number(d.id))) await discardTask(d);
  for (const q of res?.side ?? []) { sideBusy++; sideLine = sideLine.then(() => sideChat(q)).catch((e) => console.error(`side chat: ${e.message}`)).finally(() => { sideBusy--; }); }
  if (res?.logins === true) await syncLogins().catch((e) => console.error(`logins: ${e.message}`));
  if (res?.signIn) { signing++; signLine = signLine.then(() => addAccount(res.signIn)).catch((e) => console.error(`sign-in: ${e.message}`)).finally(() => { signing--; }); }
  if (res?.task && res?.plan) {
    const t: Task = res.task;
    const p = runTask(t, res.plan).finally(() => {
      running.delete(t.id);
      learnLine = learnLine.then(() => learn(t)).catch((e) => console.error(`lessons: ${e.message}`));
    });
    running.set(t.id, p);
    checks.task(t.repo, p);
  }
  for (const c of res?.checks ?? []) checks.run(c).catch((e) => console.error(`check: ${e.message}`));
}

function gitHead(): string {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

async function main() {
  sweepAccess();
  await refreshCaps();
  const head = gitHead();
  console.log(`switchboard worker ${HOST} ${head.slice(0, 7)} → ${URL_}; vendors: ${caps.vendors.map((v) => {
    const a = caps.accounts[v] ?? [];
    return a.length > 1 || (a.length === 1 && a[0] !== MAIN) ? `${v} (${a.join(', ')})` : v;
  }).join(', ') || 'none'}; ${caps.repos.length} repos`);
  for (;;) {
    try { await tick(); } catch (e: any) { console.error(`tick: ${e.message}`); }
    // Pick up deploys (repo-sync / git pull) only when idle, so running tasks are never cut off.
    if (running.size === 0 && sideBusy === 0 && signing === 0 && head && gitHead() && gitHead() !== head) { console.log('new code; restarting'); for (const c of codexClients.values()) c.stop(); process.exit(0); }
    await new Promise((r) => setTimeout(r, 10000));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
