// switchboard daemon: collects quota from all three vendors, scores it, and answers "who should do this task?".
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, networkInterfaces } from 'node:os';
import { plainTitle, cleanTitle, titleInput, shownTitle, TITLE_SYSTEM } from './title.ts';
import { TRIAGE_SYSTEM, triageInput, parseTriage } from './review.ts';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from './store.ts';
import { judgeVendor, pooledUse, canStay, accountOf, MAIN, type Vendor, type AccountVerdict, type VendorVerdict, type WindowVerdict } from './pace.ts';
import { okAccount, isMulti } from './accounts.ts';
import { route, pickReviewer } from './router.ts';
import { parseStatusline } from './readers/claude.ts';
import { CodexClient } from './readers/codex.ts';
import { readAgyUsage } from './readers/agy.ts';
import { Tasks, ACTIVE, FINAL, diffFiles, attOf, type Task, type RepoMode } from './tasks.ts';
import { classify } from './router.ts';
import { placeOf } from './place.ts';
import { repoRule, matchFiles, cleanRemote, dedupeRepos } from './repos.ts';
import { modelWarnings } from './models.ts';
import { Costs } from './costs.ts';
import { extras, isExtra, planExtra, uncensored, uncensoredFor, readKey, type UncSettings } from './extra.ts';
import { Guesser, resolveTarget, recentRepos, MAX_REPOS, target as guessTarget } from './guess.ts';
import { wherePicks, storedCard, whereHooks } from './features/where.ts';
import { asMode, asKind, pickTools, splitAtts, recapOf, MODES, type Att } from './session.ts';
import { switchOf, type Switch, type Known } from './switch.ts';
import { shapeEvent, exportLine } from './follow.ts';
import { Brain } from './brain/db.ts';
import { Recall, warmEmbed } from './brain/embed.ts';
import { Picker, type PickerSource } from './picker.ts';
import { Judge } from './mode.ts';
import type { Snapshot } from './pace.ts';
import { FEATURES, each, type Ctx } from './features/index.ts';
import { workerConfigs, effectiveRole, isServerWorker, homeHost, alwaysOnHosts, aliasesMap, decorateWorker } from './features/devices.ts';
import { asEffort, catalog, pinModel } from './control.ts';
import { questions } from './features/control.ts';
import { savedClaudeAccounts } from './features/accounts.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.SB_DATA ?? join(homedir(), '.switchboard');
const UPLOADS = join(DATA, 'uploads');
const PROJECTS = process.env.SB_PROJECTS ?? join(homedir(), 'projects');
const MAX_UPLOAD = 25 << 20;
const PORT = Number(process.env.SB_PORT ?? 7788);
const HOSTS = (process.env.SB_HOSTS ?? '127.0.0.1').split(',').map((h) => h.trim()).filter(Boolean);
const TOKEN = process.env.SB_TOKEN ?? '';
const CODEX_EVERY = Number(process.env.SB_CODEX_EVERY_S ?? 300) * 1000;
const AGY_EVERY = Number(process.env.SB_AGY_EVERY_S ?? 900) * 1000;
const VENDORS: Vendor[] = ['claude', 'codex', 'agy'];

const now = () => Math.floor(Date.now() / 1000);
const loadCfg = () => JSON.parse(readFileSync(join(ROOT, 'config', 'routing.json'), 'utf8'));
const store = new Store(join(DATA, 'switchboard.db'));
const tasks = new Tasks(store.db);
const costs = new Costs(store.db);
const loadRepos = () => JSON.parse(readFileSync(join(ROOT, 'config', 'repos.json'), 'utf8'));
const NTFY = process.env.SB_NTFY_TOPIC ?? ''; // optional phone push for approvals; off unless set
const status: Record<string, { ok: boolean; at: number; msg: string }> = {};
const plural = (n: number) => `${n} window${n === 1 ? "" : "s"}`;
const mark = (k: string, ok: boolean, msg: string) => { status[k] = { ok, at: now(), msg }; };

/** A vendor's accounts that count: the ones a given worker is signed in to, or every live worker's. */
function accountsOf(vendor: string, w?: any): string[] {
  const of = (x: any): string[] => {
    if (Array.isArray(x?.vendors) && !x.vendors.includes(vendor)) return [];
    const a = (Array.isArray(x?.accounts?.[vendor]) ? x.accounts[vendor] : []).filter(okAccount);
    return a.length ? a : [MAIN];
  };
  if (w) return of(w);
  const live = tasks.workers().filter((x) => now() - x.seenAt < 3600 && (x.vendors ?? []).includes(vendor));
  return live.length ? [...new Set(live.flatMap(of))] : [MAIN];
}

/** Tasks running now on each of a vendor's accounts: use the quota readings don't show yet. */
function busyOn(vendor: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of tasks.list(200)) if (x.vendor === vendor && ACTIVE.includes(x.status)) out[accountOf(x)] = (out[accountOf(x)] ?? 0) + 1;
  return out;
}

/** Every vendor's verdict: its best account's. worker: only the accounts that Mac has; without: accounts
 *  ("vendor/account") that just hit their limit; only: the one login a vendor must run as. */
function verdicts(cfg: any, o: { worker?: any; without?: string[]; only?: Record<string, string> } = {}): Record<Vendor, VendorVerdict> {
  const snaps = store.latest();
  const t = now();
  return Object.fromEntries(VENDORS.map((v) => {
    const accounts = (o.only?.[v] ? [o.only[v]] : accountsOf(v, o.worker)).filter((a) => !o.without?.includes(`${v}/${a}`));
    if (!accounts.length) return [v, { vendor: v, state: 'red', windows: [], accounts: [], out: true }];
    return [v, judgeVendor(v, snaps, cfg, t, { accounts, busy: busyOn(v) })];
  })) as Record<Vendor, VendorVerdict>;
}

/** Which Macs are signed in to each account, for the dashboard. */
function accountHosts(): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  for (const w of tasks.workers()) {
    if (now() - w.seenAt >= 3600) continue;
    for (const v of w.vendors ?? []) if (VENDORS.includes(v)) for (const a of accountsOf(v, w)) ((out[v] ??= {})[a] ??= []).push(w.host);
  }
  return out;
}

function state() {
  const cfg = loadCfg();
  const v = verdicts(cfg);
  const t = now(), snapshots = store.latest(), hosts = accountHosts();
  const spent = store.spentThisMonth(t, undefined, Object.keys(extras(cfg)));
  const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - spent);
  const classes = Object.keys(cfg.routes);
  const routes = Object.fromEntries(classes.map((c) => [c, route({ cls: c }, v, cfg, left)]));
  // Keep saved and offline logins visible even when no live worker can use them.
  const workers = tasks.workers();
  // The meters' figure: the average over the accounts tasks can run on now, not just the best one's.
  const pooled = Object.fromEntries(VENDORS.map((k) => [k, v[k].accounts ?? []]));
  for (const vendor of ['claude', 'codex'] as const) {
    // The main login stays listed even when it is signed out everywhere, so it doesn't just vanish.
    const known = new Set([MAIN, ...(vendor === 'claude' ? savedClaudeAccounts() : [])]);
    for (const w of workers) {
      if ((w.vendors ?? []).includes(vendor)) for (const account of accountsOf(vendor, w)) known.add(account);
    }
    const verdict = v[vendor];
    for (const a of verdict.accounts ?? []) known.delete(a.account);
    if (known.size) {
      const offline = judgeVendor(vendor, snapshots, cfg, t, { accounts: [...known] }).accounts ?? [];
      v[vendor] = { ...verdict, accounts: [...(verdict.accounts ?? []), ...offline] };
    }
  }
  // A "limit reached" mark from before its reset is history, not a limit: leave it out of the meters.
  for (const k of VENDORS) {
    const fresh = (ws: WindowVerdict[]) => ws.filter((w) => !(w.stale && w.key.endsWith('.limit_hit')));
    v[k] = { ...v[k], windows: fresh(v[k].windows), accounts: v[k].accounts?.map((a) => ({ ...a, windows: fresh(a.windows) })) };
    v[k].usedPct = pooledUse(pooled[k].map((a) => ({ ...a, windows: fresh(a.windows) })));
  }
  return { now: t, vendors: v, accountHosts: hosts, snapshots, routes, overflow: { spent, left, enabled: !!cfg.overflow?.enabled }, readers: status, models: cfg.models, modelWarnings: modelProblems(), costs: costs.table(), ...withUncensored(cfg) };
}

// --- readers -------------------------------------------------------------
const codex = new CodexClient((snaps) => {
  for (const s of snaps) store.addSnapshot(s);
  if (snaps.length) mark('codex', true, plural(snaps.length));
});

async function pollCodex() {
  try {
    const s = await codex.poll();
    mark('codex', s.length > 0, s.length ? plural(s.length) : 'no rate-limit windows returned (signed in? run `codex login --device-auth` on this machine)');
  } catch (e: any) {
    mark('codex', false, e.message);
    codex.stop();
  }
}

async function pollAgy() {
  try {
    const { text, snaps } = await readAgyUsage();
    store.setRaw('agy-usage', text, now());
    for (const s of snaps) store.addSnapshot(s);
    mark('agy', snaps.length > 0, snaps.length ? plural(snaps.length) : 'could not parse /usage output (signed in? see raw text in /api/raw/agy-usage)');
  } catch (e: any) {
    mark('agy', false, e.message);
  }
}


// --- coordinator: task queue, worker assignment, approvals ------------------
// Vendors a host can't run, or that already hit a limit on this task, count as red for routing.
function masked(v: Record<Vendor, VendorVerdict>, opts: { exclude?: string[]; only?: string[]; pin?: string | null }) {
  const out = { ...v };
  for (const k of VENDORS) {
    const off = opts.exclude?.includes(k) || (opts.only && !opts.only.includes(k)) || (opts.pin && opts.pin !== k);
    if (off) out[k] = { ...v[k], state: 'red', off: true };
    // The user insisted, or the task's session is there: run it anyway, unless every account is at its limit and
    // would refuse the run at once. Then it waits for a reset, or goes to another vendor.
    else if (opts.pin === k && v[k].state === 'red' && !v[k].out) out[k] = { ...v[k], state: 'amber' };
  }
  return out;
}

function overflowLeft(cfg: any) {
  return Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - store.spentThisMonth(now(), undefined, Object.keys(extras(cfg))));
}

// The vendors a task used: its implementer, any it handed off from, and its reviewer (from the task's log).
function vendorsUsed(id: number, vendor: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of tasks.events(id, 0, 5000) as any[]) {
    const rv = /^review by (\w+)\//.exec(e.text);
    if (rv) out[rv[1]] ??= 'review';
    const h = /^(\w+)(?: account [\w-]+)? hit its usage limit/.exec(e.text);
    if (h) out[h[1]] = 'impl';
  }
  if (vendor) out[vendor] = 'impl';
  return out;
}

// One monthly budget covers every paid extra source, so adding a source doesn't add spending room.
function hostedSpent(cfg: any) {
  return Object.entries(extras(cfg)).filter(([, e]) => e.monthly_cap_usd != null).reduce((a, [id]) => a + store.spentThisMonth(now(), id), 0);
}

// The extra model sources for the dashboard: which models the workers can run now, and this month's spend.
function withUncensored(cfg: any) {
  const extra = extraState(cfg);
  return { extra, uncensored: { ...uncensored(cfg, extra, store.setting<UncSettings>('uncensored') ?? {}), kinds: Object.keys(cfg.routes) } };
}

function extraState(cfg: any) {
  const out: Record<string, any> = {};
  for (const [id, e] of Object.entries(extras(cfg))) {
    const models = new Set<string>(), hosts: string[] = [];
    for (const w of tasks.workers()) {
      if (now() - w.seenAt >= 120 || !(w.vendors ?? []).includes(id)) continue;
      hosts.push(w.host);
      for (const m of w.models?.[id] ?? []) models.add(m);
    }
    out[id] = { name: e.name, models: [...models], hosts, top: e.top ?? [], planned: e.planned ?? [],
      cap: e.monthly_cap_usd ?? null, spent: e.monthly_cap_usd != null ? hostedSpent(cfg) : 0 };
  }
  return out;
}

// A task the user pinned to an extra model: that model implements, and the vendor the router would have
// picked for the task reviews it.
function planForExtra(t: Task, w: any, exclude: string[], cfg: any, all: Record<Vendor, VendorVerdict>) {
  const id = t.vendorPin!, e = extras(cfg)[id];
  const normal = (w.vendors ?? []).filter((x: string) => !isExtra(cfg, x));
  const d = route({ cls: t.taskClass, text: t.prompt }, masked(all, { only: normal }), cfg, 0);
  const running = tasks.list(200).filter((x) => x.id !== t.id && x.vendor === id && ACTIVE.includes(x.status)).length;
  const r = planExtra({ id, e, model: t.modelPin, exclude, worker: w, spent: hostedSpent(cfg), running });
  const reasons = [`you picked ${e.name} · ${t.modelPin}`];
  if (!r.ok) return { ...d, pick: null, reviewer: null, fallbacks: [], reasons: [...reasons, r.why] };
  const reviewer = d.pick ?? d.reviewer;
  reasons.push(reviewer ? `${reviewer.vendor} reviews it` : 'no reviewer is free');
  return { ...d, pick: { vendor: id, tier: 'pick', model: t.modelPin!, billing: r.billing } as any, reviewer, fallbacks: [], reasons, budgetUsd: r.budgetUsd };
}

/** Put the account on a decision's picks: the one holding the task's session until it is about to run out, else the
 *  vendor's account with the lowest usage. API-billed and extra-model picks have none. */
function stamp(d: any, v: Record<Vendor, VendorVerdict>, t: Task, cfg: any) {
  for (const p of [d.pick, d.reviewer, ...(d.fallbacks ?? [])]) {
    if (!p || p.billing === 'api' || !VENDORS.includes(p.vendor)) continue;
    const all = v[p.vendor as Vendor].accounts ?? [];
    const stays = (a: AccountVerdict) => canStay(a, cfg, costs.estimate(d.taskClass, p.vendor));
    const held = p === d.pick && t.sessionId && t.vendor === p.vendor ? all.find((a) => a.account === accountOf(t) && stays(a)) : undefined;
    p.account = (held ?? all[0])?.account ?? MAIN;
    if (p === d.pick && all.length > 1) {
      d.reasons.push(held
        ? `${p.vendor} account ${held.account}: the task's session is there`
        : `${p.vendor} account ${p.account}: the lowest usage of ${all.length} (${all.map((a) => `${a.account} ${a.windows.length ? `${Math.round(a.load)}%` : 'no reading'}${a.state !== 'red' ? '' : canStay(a, cfg) ? ', ahead of its week' : ', no room'}`).join('; ')})`);
    }
  }
  return d;
}

type Requirements = Pick<Task, 'repo' | 'repoMode' | 'also' | 'vendorPin' | 'accountPin' | 'tools' | 'taskClass'>;

/** The login the user chose for a task. Its connectors, if it has any, belong to the main one, which wins. */
const accountFor = (t: Requirements) => (t.accountPin && t.vendorPin && !t.tools.length ? { vendor: t.vendorPin, account: t.accountPin } : null);
/** Whether this worker is signed in to the login the user chose. */
const hasLogin = (t: Requirements, w: any) => { const a = accountFor(t); return !a || accountsOf(a.vendor, w).includes(a.account); };

function planFor(t: Task, w: any, exclude: string[] = [], without: string[] = []): any {
  const cfg = loadCfg();
  // The claude.ai connectors belong to a login, and a worker reports its main one's.
  const login = accountFor(t);
  const all = verdicts(cfg, { worker: w, without, only: t.tools.length ? { claude: MAIN } : login ? { [login.vendor]: login.account } : {} });
  if (!hasLogin(t, w)) exclude = [...exclude, login!.vendor];
  exclude = [...exclude, ...VENDORS.filter((k) => without.some((x) => x.startsWith(`${k}/`)) && !(all[k].accounts ?? []).length)];
  if (isExtra(cfg, t.vendorPin) && !t.tools.length) return stamp(planForExtra(t, w, exclude, cfg, all), all, t, cfg);
  const pin = t.tools.length ? 'claude' : t.vendorPin; // connectors live in Claude Code
  const v = masked(all, { exclude, only: w.vendors ?? [], pin });
  // A vendor the user pinned is used even if the task may run it out; otherwise learned costs steer away.
  const d = route({ cls: t.taskClass, text: t.prompt }, v, cfg, overflowLeft(cfg), pin ? undefined : (c, vn) => costs.estimate(c, vn));
  if (d.pick?.billing === 'api' && !w.apiKey) d.pick = null;
  if (t.tools.length) d.reasons.unshift(`uses ${t.tools.join(', ')}: runs on Claude`);
  // A model the user picked runs on its own vendor; after a hand-off the router's choice for the new vendor stands.
  if (t.modelPin && d.pick && d.pick.vendor === t.vendorPin) { d.pick = { ...d.pick, model: t.modelPin }; d.reasons.push(`you picked ${t.modelPin}`); }
  // A pin says who does the work, not who checks it: the reviewer comes from every vendor this Mac has, and the
  // reasons drop the other vendors the pin set aside (they read as out of quota otherwise).
  if (pin && d.pick) {
    const free = masked(all, { exclude, only: w.vendors ?? [] });
    d.reviewer = pickReviewer(d.pick, free, cfg, d.taskClass);
    d.reasons = [`pinned to ${pin}${login && login.vendor === pin ? ` as ${login.account}` : ''}`, ...d.reasons.filter((x) => !(/^skip (\w+)\./.exec(x)?.[1] && !x.startsWith(`skip ${pin}.`)))
      .map((x) => x.replace(/; Claude is \w+$/, `; Claude is ${free.claude.state}`))];
  }
  return stamp(d, v, t, cfg);
}

const VENDOR_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
/** Why no Mac can run a task pinned to this vendor in this project right now; null when one can, or when no
 *  worker has reported in lately (nothing to go on). */
export function cannotRun(vendor: string, repo: string, repoMode: string, live: any[] = tasks.workers().filter((w) => now() - w.seenAt < 180), also: string[] = [], remotes: Record<string, string> = remotesKnown()): string | null {
  if (!VENDORS.includes(vendor as Vendor) || !live.length) return null;
  const name = VENDOR_NAME[vendor];
  const withVendor = live.filter((w) => (w.vendors ?? []).includes(vendor));
  if (!withVendor.length) return `${name} isn't signed in on any Mac right now: pick Auto or another agent`;
  const has = (w: any) => hasRepos({ repo, repoMode, also }, w.repos ?? []);
  if (withVendor.some(has)) return null;
  // A device without the projects clones them when some device reports where from.
  if (CHECKOUTS.includes(repoMode) && withVendor.some((w) => !notOnServer({ repoMode } as any, w)) && [repo, ...also].every((r) => remotes[r])) return null;
  const hosts = withVendor.map((w) => w.host);
  return `${name} only runs on ${hosts.join(' and ')}, which ${hosts.length > 1 ? "don't" : "doesn't"} have ${[repo, ...also].join(' and ')}: pick Auto or another agent`;
}

/** Whether a Mac with these repos checked out has every project the task works in. */
export function hasRepos(q: { repo: string; repoMode: string; also?: string[] }, repos: Iterable<string>): boolean {
  const have = [...repos];
  if (q.repoMode === 'none' || q.repoMode === 'new' || q.repoMode === 'ask') return true;
  if (q.repoMode === 'folder') return have.some((r) => r.startsWith(q.repo + '/'));
  return [q.repo, ...(q.also ?? [])].every((r) => have.includes(r));
}

/** A rented server has only the projects cloned there, so a task about a whole folder would miss some, and a new
 *  project would start out where the user doesn't work. */
const notOnServer = (q: Requirements, w: any) => !!w.server && (q.repoMode === 'folder' || q.repoMode === 'new');

/** A new task that auto mode took out of the sandbox needs one of the user's computers, or something only they can reach
 *  or install on: the rented server can't get to the Macs. Not when the user said to run it on the server. */
const needsMac = (q: Task, w: any) => !!w.server && q.modeAuto && q.mode === 'bypass' && !q.host && q.hostPin !== w.host;

/** Check the same requirements when picking a device and when assigning the queued task. anyRepos: leave out the
 *  project checkouts (a device that would clone them). */
function missingRequirement(q: Requirements, w: any, anyRepos = false): string | null {
  if (notOnServer(q, w)) return 'a new project or whole folder needs a personal device';
  const repos: string[] = w.repos ?? [];
  if (!anyRepos && !hasRepos(q, repos)) return `missing project: ${[q.repo, ...(q.also ?? [])].filter((r) => !repos.includes(r)).join(', ')}`;
  if (q.vendorPin && !(w.vendors ?? []).includes(q.vendorPin)) return `${VENDOR_NAME[q.vendorPin] ?? q.vendorPin} is unavailable`;
  if (!hasLogin(q, w)) return `the ${q.accountPin} account is unavailable`;
  if (q.tools.length && !q.tools.every((c) => (w.connectors ?? []).includes(c))) return 'required tools are unavailable';
  if (q.taskClass === 'ios' && !w.xcode) return 'Xcode is unavailable';
  return null;
}
const canTake = (q: Requirements, w: any) => !missingRequirement(q, w);

const BUSY: Record<string, string> = { cpu: 'its CPU load is over its limit', memory: 'it is low on free memory', slots: 'it is running as many tasks as it takes' };

// A chat is a question or errand with no project, or one about a whole topic folder, which is only read: the agent
// itself is light and nothing is built or tested, so it doesn't wait for a Mac to be free. It starts next to long CPU jobs and full task slots, and is only held when a Mac
// has almost no memory left or already runs this many tasks over its slots.
const CHAT_MIN_FREE_MEM = 10, CHAT_OVER_SLOTS = 4;
const isChat = (q: Task) => q.repoMode === 'none' || q.repoMode === 'folder';

/** Whether this Mac can start the task now. */
export const roomFor = (q: Task, w: any): boolean => !!w.room || (isChat(q) && !!BUSY[w.busy]
  && (w.freeMemPct ?? 0) >= CHAT_MIN_FREE_MEM && (w.running ?? []).length < (w.maxRunning ?? 2) + CHAT_OVER_SLOTS);

const decoratedWorkers = () => {
  const reposCfg = loadRepos(), cfgs = workerConfigs(store.db).all();
  const home = homeHost(cfgs, reposCfg), alwaysOn = alwaysOnHosts(cfgs, reposCfg);
  return tasks.workers().map((w) => decorateWorker(w, cfgs.get(w.host), reposCfg, home, alwaysOn));
};

const readyFor = (q: Task, w: any): boolean => !w.paused && canTake(q, w)
  && !needsMac(q, w) && roomFor(q, w) && !!planFor(q, w).pick;

/** Whether this machine leaves a new task to one that should have it: any fresh server worker (role=server or
 *  config/repos.json server/servers) for anything it can run, then for a chat an always-on device (alwaysOn or
 *  config/repos.json server_mac). One that is away, paused, full, without the project or without quota is skipped. */
function serverTakes(q: Task, host: string, me: any): boolean {
  if (q.host) return false;
  const reposCfg = loadRepos(), cfgs = workerConfigs(store.db).all();
  if (isServerWorker(me, cfgs.get(host), reposCfg)) return false;
  const fresh = decoratedWorkers().filter((w) => w.host !== host && now() - w.seenAt < 45);
  if (fresh.some((w) => w.server && readyFor(q, w))) return true;
  if (q.repoMode === 'none') {
    const ao = alwaysOnHosts(cfgs, reposCfg);
    if (!ao.includes(host) && fresh.some((w) => ao.includes(w.host) && readyFor(q, w))) return true;
  }
  return false;
}

// --- overflow: a device without the project clones it --------------------------------------------------------
// Most projects are checked out on one device. When every device that has a task's projects is full (or away), a
// device with room that lacks them clones them from the git remote a device that has them reports, and runs it.

/** Task kinds that work in named project checkouts (a new project, a whole folder or no project don't). */
const CHECKOUTS = ['pick', 'guess'];
const projectsOf = (q: { repo: string; repoMode: string; also?: string[] }) => (CHECKOUTS.includes(q.repoMode) ? [q.repo, ...(q.also ?? [])].filter(Boolean) : []);

/** Where each project can be cloned from: the origin URLs the devices that have it report, the latest heartbeat winning. */
function remotesKnown(workers: any[] = tasks.workers()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of [...workers].filter((x) => now() - x.seenAt < 7 * 86400).sort((a, b) => a.seenAt - b.seenAt)) Object.assign(out, w.remotes ?? {});
  return out;
}

function cleanRemotes(m: any, repos: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m && typeof m === 'object' ? m : {})) { const u = cleanRemote(v); if (u && repos.includes(k)) out[k] = u; }
  return out;
}

/** Clones that failed lately, by device and project: that device isn't sent the project again for an hour. */
const cloneFailed = new Map<string, { at: number; why: string }>();
const CLONE_RETRY = 3600;
const failedClone = (host: string, repo: string, t: number) => { const f = cloneFailed.get(`${host}\n${repo}`); return f && t - f.at < CLONE_RETRY ? f : null; };
/** A task as it was before it overflowed to a device that went to clone its projects, to put back if that fails. */
const overflowed = new Map<number, Partial<Task>>();

/** The projects this device would clone to run the task, or null when it can't: one has no known remote or
 *  failed to clone there lately, or the device misses something other than the checkouts. */
function clonesFor(q: Task, w: any, remotes: Record<string, string>, t: number): { repo: string; url: string }[] | null {
  if (!projectsOf(q).length || needsMac(q, w) || missingRequirement(q, w, true)) return null;
  const miss = projectsOf(q).filter((r) => !(w.repos ?? []).includes(r));
  if (miss.some((r) => !remotes[r] || failedClone(w.host, r, t))) return null;
  return miss.map((repo) => ({ repo, url: remotes[repo] }));
}

/** The devices a queued task overflows to: only when no device that has all its projects can start it, those with
 *  room that can clone the rest, the ones missing the fewest projects first. */
function overflowTo(q: Task, live: any[], remotes: Record<string, string>, t: number): { host: string; clone: { repo: string; url: string }[] }[] {
  if (!projectsOf(q).length || live.some((w) => canTake(q, w) && !needsMac(q, w) && !w.paused && roomFor(q, w))) return [];
  const out: { host: string; clone: { repo: string; url: string }[] }[] = [];
  for (const w of live) {
    if (w.paused || !roomFor(q, w) || canTake(q, w)) continue;
    const clone = clonesFor(q, w, remotes, t);
    if (clone?.length) out.push({ host: w.host, clone });
  }
  return out.sort((a, b) => a.clone.length - b.clone.length);
}

const and = (xs: string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');
const isAre = (xs: unknown[]) => (xs.length > 1 ? 'are' : 'is');

/** Which device has which of the task's projects. */
function whoHas(projects: string[], ws: any[]): string {
  const has = ws.map((w) => [w.host, projects.filter((r) => (w.repos ?? []).includes(r))] as const).filter(([, rs]) => rs.length)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  return has.length ? has.map(([h, rs]) => `${h} has ${and(rs)}`).join('; ') : 'no device has any of them';
}

/** Why these devices, which could run the task once they had its projects, can't clone them; '' when nothing stops them. */
function cloneBlocks(q: Task, ws: any[], remotes: Record<string, string>, t: number): { text: string; noRemote: boolean } {
  const lack = [...new Set(ws.flatMap((w) => projectsOf(q).filter((r) => !(w.repos ?? []).includes(r))))];
  const noRemote = lack.filter((r) => !remotes[r]);
  const failed = ws.flatMap((w) => projectsOf(q).filter((r) => !(w.repos ?? []).includes(r) && remotes[r]).map((r) => [w.host, r, failedClone(w.host, r, t)] as const)).filter(([, , f]) => f);
  const parts = [
    ...(noRemote.length ? [`${and(noRemote)} ${noRemote.length > 1 ? 'have' : 'has'} no git remote to clone from`] : []),
    ...failed.map(([h, r, f]) => `${h} couldn't clone ${r} (${f!.why})`),
  ];
  return { text: parts.join('; '), noRemote: noRemote.length > 0 };
}

/** Why the devices that have a task's projects can't start it: busy or paused, away, or there is no such device. */
function holders(q: Task, live: any[], known: any[]): { head: string; away: string[]; split: boolean } {
  const able = live.filter((w) => canTake(q, w) && !needsMac(q, w));
  const away = known.filter((w) => !live.some((x) => x.host === w.host) && canTake(q, w)).map((w) => w.host);
  if (able.length) return { head: able.map((w) => (w.paused ? `${w.host} is paused` : `${w.host} is busy${BUSY[w.busy] ? ` (${BUSY[w.busy]})` : ''}`)).join('; '), away: [], split: false };
  if (away.length) return { head: `${and(away)} ${isAre(away)} off or asleep`, away, split: false };
  const projects = projectsOf(q), have = live.filter((w) => hasRepos(q, w.repos ?? []));
  if (have.length) return { head: have.map((w) => `${w.host} has ${and(projects)} but can't run it (${needsMac(q, w) ? 'it needs one of your own computers' : missingRequirement(q, w)})`).join('; '), away, split: false };
  return { head: `no device has all of ${projects.join(' + ')} (${whoHas(projects, live)})`, away, split: true };
}

/** Why a queued task waits when no device that has its projects can start it; null when one can, or there is nothing
 *  to say. Says when it moves to a device that clones them, and why it can't when that can't happen.
 *  known: every device seen lately (to tell one that is away from one that never had the projects); pinned: it stays
 *  on the devices given. */
export function busyReason(q: Task, live: any[], o: { remotes?: Record<string, string>; known?: any[]; pinned?: boolean; t?: number } = {}): string | null {
  const remotes = o.remotes ?? {}, t = o.t ?? now(), projects = projectsOf(q);
  const able = live.filter((w) => canTake(q, w) && !needsMac(q, w));
  if (able.some((w) => !w.paused && roomFor(q, w))) return null;
  if (o.pinned && !able.length) return null;
  // Devices that could run it once they had its projects.
  const lacking = o.pinned ? [] : live.filter((w) => !canTake(q, w) && !needsMac(q, w) && !missingRequirement(q, w, true));
  if (!able.length && !(projects.length && lacking.length)) return null; // something other than the checkouts stops it, and other messages say so
  const { head, away, split } = holders(q, live, o.known ?? []);
  const over = o.pinned ? [] : overflowTo(q, live, remotes, t);
  if (over.length) return `${head}: moving it to ${over[0].host}, which clones ${and(over[0].clone.map((c) => c.repo))} first`;
  if (!able.length && !away.length && !split) return null; // the devices with the projects lack something else, which other messages name
  const roomy = lacking.filter((w) => !w.paused && roomFor(q, w));
  if (able.length) {
    const when = `it starts when ${able.length > 1 ? 'one has' : 'it has'} room`;
    const b = cloneBlocks(q, roomy, remotes, t);
    if (b.text) return `${head}: ${when}. ${and(roomy.map((w) => w.host))} ${roomy.length > 1 ? 'have' : 'has'} room, but ${b.text}`;
    const missing = live.filter((w) => !notOnServer(q, w) && !needsMac(q, w) && !hasRepos(q, w.repos ?? []));
    return `${head}: ${when}${missing.length ? `. Required project checkouts are missing on ${missing.map((w) => w.host).join(', ')}` : ''}`;
  }
  const b = cloneBlocks(q, lacking, remotes, t);
  if (b.text) return `${head}, and ${b.text}: ${away.length ? `it starts when ${away.length > 1 ? 'one is' : `${away[0]} is`} back` : b.noRemote ? 'put its projects on one device, or take one out of the task' : 'it tries again within the hour'}`;
  return `${head}: it moves to the first device with room, which clones what it lacks`;
}

const resetTime = new Intl.DateTimeFormat('en-US', {
  weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

/** Auto routing found no subscription on this worker. Consider every eligible idle device so the explanation
 *  doesn't change with the order of heartbeats. A login has to clear ALL its blocking windows. */
function quotaWait(q: Task, live: any[], pin: string | null, host: string): string | null {
  const eligible = live.filter((w) => (!pin || pin === w.host) && !w.paused && !needsMac(q, w) && canTake(q, w) && roomFor(q, w));
  const cfg = loadCfg(), snaps = store.latest(), t = now();
  const resets: { at: number; label: string }[] = [];
  let hasSubscription = false, mayHaveRoom = !!cfg.overflow?.enabled;
  for (const vendor of VENDORS) {
    const accounts = eligible.filter((w) => w.vendors.includes(vendor)).flatMap((w) => accountsOf(vendor, w));
    if (!accounts.length) continue;
    hasSubscription = true;
    for (const a of judgeVendor(vendor, snaps, cfg, t, { accounts }).accounts ?? []) {
      if (a.state !== 'red') mayHaveRoom = true;
      const blocked = a.windows.filter((w) => !w.stale && w.state === 'red');
      if (!blocked.length || blocked.some((w) => w.resetsAt == null)) continue;
      const at = Math.max(...blocked.map((w) => w.resetsAt!));
      const label = VENDOR_NAME[vendor] + (a.account === MAIN ? '' : ` (${a.account})`);
      resets.push({ at, label });
    }
  }
  if (!hasSubscription) return 'No subscription agent is signed in on a compatible device';
  // Another worker may already have quota. Let it claim the task without showing a spurious wait.
  if (mayHaveRoom && eligible.some((w) => w.host !== host && planFor(q, w).pick)) return null;
  const next = resets.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label))[0];
  const detail = next ? `${next.label} resets ${resetTime.format(next.at * 1000)}` : 'Not enough quota for this task';
  return `Quota · ${detail} · Retrying automatically`;
}

// --- which Mac ---------------------------------------------------------------
// The address each worker checks in from, so a request from the same address is known to come from that Mac.
const hostAt = new Map<string, string>();
function addressOf(req: IncomingMessage): string {
  const plain = (a: unknown) => String(a ?? '').trim().replace(/^::ffff:/, '');
  const direct = plain(req.socket?.remoteAddress);
  const local = (a: string) => a === '::1' || a.startsWith('127.') || Object.values(networkInterfaces()).some((l) => l?.some((x) => x.address === a));
  // tailscale serve (the https address) connects from this Mac and names the real caller.
  const a = local(direct) ? plain(String(req.headers['x-forwarded-for'] ?? '').split(',')[0]) || direct : direct;
  return local(a) ? 'local' : a;
}
const macsKnown = () => decoratedWorkers().filter((w) => now() - w.seenAt < 7 * 86400);

/** A picker choice is binding. A device inferred from the prompt is only used when it can run the task. */
export function pinnedTo(q: Task, macs?: any[]): string | null {
  if (q.hostChosen) return q.hostPin;
  const w = q.hostPin ? (macs ?? macsKnown()).find((x) => x.host === q.hostPin) : null;
  return w && canTake(q, w) ? w.host : null;
}

/** Work on the task's branch that only the Mac it ran on has. */
const unfinished = (q: Task) => !!q.branch && !['merged', 'deployed', 'answered', 'no_changes'].includes(tasks.ended(q.id));
const transferable = (q: Task) => !unfinished(q) || !!q.branchPushed;
const workHost = (q: Task) => q.host && unfinished(q) && !ACTIVE.includes(q.status) && !q.branchPushed ? q.host : null;

const canSwitchOn = (q: Task, w: any) => canTake({ ...q, repoMode: q.repoMode === 'ask' ? 'none' : q.repoMode }, w);

function workHostAgents(task: Task): string[] | null {
  if (!task.host || !unfinished(task)) return null;
  const host = workHost(task);
  const workers = host ? macsKnown().filter((w) => w.host === host) : macsKnown();
  if (!workers.length) return [];
  return VENDORS.flatMap((vendorPin) =>
    [null, ...(host ? accountsOf(vendorPin, workers[0]) : accountsOf(vendorPin))]
      .filter((accountPin) => workers.some((w) => canSwitchOn({ ...task, vendorPin, accountPin }, w)))
      .map((accountPin) => accountPin ? `${vendorPin}/${accountPin}` : vendorPin));
}

/** A message for a task that isn't at work puts it back in the queue. cur: the task as it was before. */
function runAgain(cur: Task, t: number) {
  if (ACTIVE.includes(cur.status) || cur.status === 'queued') return;
  tasks.requeued(cur.id, cur, true);
  tasks.update(cur.id, { status: 'queued', result: null }, t);
  tasks.addEvent(cur.id, 'status', 'queued', t);
  each((f) => f.onStatus?.(ctx, tasks.get(cur.id)!, cur.status));
}

/** Why a task waits for the login the user chose: no machine that has it is on. */
function loginAway(q: Task, live: any[]): string | null {
  const a = accountFor(q);
  if (!a || live.some((w) => (w.vendors ?? []).includes(a.vendor) && hasLogin(q, w))) return null;
  const hosts = macsKnown().filter((w) => (w.vendors ?? []).includes(a.vendor) && hasLogin(q, w)).map((w) => w.host);
  return hosts.length ? `${hosts.join(' and ')} ${hosts.length > 1 ? 'are' : 'is'} off or asleep, and the ${a.account} account is only signed in there: it starts when ${hosts.length > 1 ? 'one' : 'it'} is back`
    : `no machine is signed in to the ${a.account} account any more: add it in Quota, or say which account to use`;
}

const loginName = (vendor: string, account: string | null) => `${VENDOR_NAME[vendor] ?? extras(loadCfg())[vendor]?.name ?? vendor}${account ? ` as ${account}` : ''}`;

/** Put a task on another agent, model or login from its next turn on (a message that says so, or the menu under the
 *  chat). Null when done, else why it can't be. Nothing changes when it is there already. */
export function switchTo(task: Task, to: Switch, t: number): string | null {
  const cfg = loadCfg(), vendor = to.vendor ?? task.vendorPin ?? task.vendor;
  if (!vendor) return 'say which agent too';
  if (!VENDORS.includes(vendor as Vendor) && !to.model) return 'it needs a model: pick one';
  const moves = vendor !== (task.vendorPin ?? task.vendor);
  let modelPin = moves ? null : task.modelPin;
  if (to.model) {
    const r = pinModel(catalog(cfg, tasks.workers(), t), vendor, to.model);
    if ('error' in r) return r.error;
    modelPin = r.model;
  }
  // Naming the agent alone leaves the login to the quota, unless it is the agent already at work.
  const accountPin = to.account !== undefined ? to.account : moves ? null : task.accountPin;
  const next: Task = { ...task, vendorPin: vendor, modelPin, accountPin };
  if (task.tools.length && vendor !== 'claude') return `this chat uses ${task.tools.join(', ')}, which only Claude has here`;
  if (task.tools.length && accountPin && accountPin !== MAIN) return `this chat uses ${task.tools.join(', ')}, which belong to Claude's main account`;
  const can = macsKnown().filter((w) => canSwitchOn(next, w)).map((w) => w.host);
  const host = workHost(task);
  if (host && !can.includes(host)) return `This session has unfinished work on ${host}. Choose an agent and account that can run there. ${loginName(vendor, accountPin)} is unavailable for this session on ${host}.`;
  if (task.hostChosen && task.hostPin && !can.includes(task.hostPin)) return `${loginName(vendor, accountPin)} is unavailable on ${task.hostPin}. Choose another agent or device.`;
  if (!can.length) return `no machine here has ${loginName(vendor, accountPin)}${task.repo ? ` and ${task.repo}` : ''}`;
  if (task.vendorPin === vendor && task.modelPin === modelPin && task.accountPin === accountPin) return null;
  tasks.update(task.id, { vendorPin: vendor, modelPin, accountPin }, t);
  const goes = task.host && !can.includes(task.host) ? `, on ${can.join(' or ')} (${task.host} isn't signed in to it)` : '';
  tasks.addEvent(task.id, 'info', `${ACTIVE.includes(task.status) ? 'when this turn ends' : 'from here on'}: ${loginName(vendor, accountPin)}${modelPin ? ` · ${modelPin}` : ''}${goes}`, t);
  return null;
}

/** The logins and model names a message can switch to. */
function switchable(): Known {
  const cfg = loadCfg();
  return {
    accounts: Object.fromEntries(VENDORS.map((v) => [v, accountsOf(v)])),
    models: Object.fromEntries(catalog(cfg, tasks.workers(), now()).filter((v) => !v.extra).map((v) => [v.id, v.models.map((m) => m.id)])),
  };
}

/** A message that says who should carry on ("switch to claude", "use my harvard account") does it. */
function switchBy(task: Task, text: string, t: number) {
  const to = switchOf(text, switchable(), { vendor: task.vendorPin ?? task.vendor, project: task.repoMode !== 'none' });
  const why = to && switchTo(task, to, t);
  if (why) tasks.addEvent(task.id, 'info', `can't switch to ${loginName(to!.vendor ?? task.vendor ?? '', to!.account ?? null)}: ${why}`, t);
}

/** The user has put a running task on another agent or login: what they send waits for the run there. */
const switching = (q: Task) => !!q.vendor && !!q.vendorPin && !q.tools.length && (q.vendorPin !== q.vendor || (!!q.accountPin && q.accountPin !== accountOf(q)));

/** Send a task to the device its words ask for. from: the device the words came from. */
function place(task: Task, text: string, from: string | null, t: number) {
  const macs = macsKnown();
  const cfgs = workerConfigs(store.db).all();
  const home = homeHost(cfgs, loadRepos());
  const p = placeOf(text, macs.map((w) => w.host), from, home, aliasesMap(macs, cfgs));
  if (!p || p.host === task.hostPin) return;
  // The words "this Mac" in a follow-up move the task; private data named along the way only places a new one.
  if (p.why === 'data' && (task.hostChosen || (task.host && !task.hostPin))) return;
  const why = p.why === 'data' ? 'your own data is there' : 'you asked for it';
  if (task.host && task.host !== p.host && unfinished(task)) {
    tasks.addEvent(task.id, 'info', `stays on ${task.host}: its unfinished work is there, not on ${p.host}`, t);
    return;
  }
  const there = macs.find((w) => w.host === p.host);
  if (!canTake({ ...task, repoMode: task.repoMode === 'ask' ? 'none' : task.repoMode }, there)) {
    if (p.why !== 'data') tasks.addEvent(task.id, 'info', `can't run on ${p.host}: it doesn't have ${task.vendorPin && !(there?.vendors ?? []).includes(task.vendorPin) ? VENDOR_NAME[task.vendorPin] ?? task.vendorPin : !hasLogin(task, there) ? `the ${task.accountPin} account` : task.repo || 'what this needs'}`, t);
    return;
  }
  tasks.update(task.id, { hostPin: p.host }, t);
  if (task.host !== p.host) tasks.addEvent(task.id, 'info', `${ACTIVE.includes(task.status) ? `moves to ${p.host} when this turn ends` : `runs on ${p.host}`}: ${why}`, t);
}

function workerFresh(host: string) {
  const w = tasks.workers().find((x) => x.host === host);
  return w && now() - w.seenAt < 120 ? w : null;
}

/** The accounts a worker says it is signed in to, by vendor. */
function cleanAccounts(m: any): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(m ?? {})) if (isMulti(k) && Array.isArray(v)) out[k] = [...new Set(v.filter(okAccount))].slice(0, 12);
  return out;
}

function cleanModels(m: any): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(m ?? {})) if (/^\w+$/.test(k) && Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string').slice(0, 200).map((x) => x.slice(0, 80));
  return out;
}

// Configured models that a recently seen worker's CLI doesn't offer.
function modelProblems(): string[] {
  const offered: Record<string, string[]> = {};
  for (const w of tasks.workers()) if (now() - w.seenAt < 3600) for (const [k, v] of Object.entries<string[]>(w.models ?? {})) offered[k] = [...new Set([...(offered[k] ?? []), ...v])];
  return modelWarnings(loadCfg().models, offered);
}

function heartbeat(b: any) {
  const host = String(b.host ?? '').slice(0, 64);
  if (!/^[\w.-]+$/.test(host)) throw new Error('bad host');
  const t = now();
  const role = b.role === 'server' || b.role === 'personal' ? b.role : (b.server ? 'server' : 'personal');
  const platform = typeof b.platform === 'string' && /^(macos|linux|wsl|windows)$/.test(b.platform) ? b.platform : (b.server ? 'linux' : 'macos');
  const repos: string[] = (Array.isArray(b.repos) ? b.repos : []).slice(0, 2000).map(String);
  tasks.seenWorker(host, {
    vendors: b.vendors ?? [], repos, remotes: cleanRemotes(b.remotes, repos), xcode: !!b.xcode, server: role === 'server', role, platform,
    arch: typeof b.arch === 'string' ? b.arch.slice(0, 24) : undefined, running: b.running ?? [],
    load: b.load, freeMemPct: b.freeMemPct, room: !!b.room, busy: BUSY[b.busy] ? b.busy : null, maxRunning: b.maxRunning, apiKey: !!b.apiKey,
    models: cleanModels(b.models), accounts: cleanAccounts(b.accounts), claudeCli: !!b.claudeCli, connectors: (Array.isArray(b.connectors) ? b.connectors : []).slice(0, 50).map((x: any) => String(x).slice(0, 60)),
  }, t);
  const running = new Set<number>((b.running ?? []).map(Number));
  for (const id of running) tasks.update(id, { heartbeat: t }, t);
  // Tasks this host was running that it no longer reports: the worker restarted mid-task.
  for (const a of tasks.active(host)) {
    if (!running.has(a.id) && t - (a.heartbeat ?? 0) > 30) {
      tasks.update(a.id, { status: 'held', result: `the worker on ${host} restarted mid-task; press Retry (the worktree is kept)` }, t);
      tasks.addEvent(a.id, 'error', 'worker restarted mid-task', t);
      tasks.putBack(a.id, t);
    }
  }
  // Side questions go to the Mac that holds the task's session, whether or not it has room for a task.
  const side: any[] = [];
  for (const { message, task } of tasks.pendingSide()) {
    if (side.length >= 2) break;
    const mine = task.host ? task.host === host || !workerFresh(task.host) : true;
    if (!mine || (task.vendor && !(b.vendors ?? []).includes(task.vendor))) continue;
    if (tasks.sendSide(message.id)) side.push({ id: message.id, text: message.text, task, earlier: tasks.messages(task.id).filter((x) => x.kind === 'side' && x.state === 'done').length });
  }
  const extra = side.length ? { side } : {};
  each((f) => Object.assign(extra, f.onHeartbeat?.(ctx, host, b) ?? {}));
  // A task pinned to a vendor that no Mac with its project has would wait in silence: say why it waits.
  for (const q of tasks.queued()) {
    if (!q.vendorPin || q.repoMode === 'ask' || q.tools.length) continue;
    const why = cannotRun(q.vendorPin, q.repo, q.repoMode, undefined, q.also);
    if (why && q.result !== `waiting: ${why}`) tasks.update(q.id, { result: `waiting: ${why}` }, t);
  }
  // A task only busy or paused devices can take would sit at "queued" with no word: say which device it waits for and why.
  const allWorkers = decoratedWorkers();
  const live = allWorkers.filter((w) => t - w.seenAt < 180);
  const me = allWorkers.find((w) => w.host === host) ?? b;
  const remotes = remotesKnown(allWorkers), known = allWorkers.filter((w) => t - w.seenAt < 7 * 86400);
  for (const q of tasks.queued()) {
    if (q.repoMode === 'ask' || (q.result && !q.result.startsWith('waiting: '))) continue;
    const pin = workHost(q) ?? pinnedTo(q);
    const selected = q.hostChosen && live.find((w) => w.host === pin);
    const missing = selected && missingRequirement(q, selected);
    const why = missing ? `${pin} can no longer run this task (${missing}). Name another device to move it.`
      : loginAway(q, live) ?? (pin && !live.some((w) => w.host === pin) ? `${pin} is off or asleep: it starts when ${pin} is back (or say which other device to use)` : busyReason(q, pin ? live.filter((w) => w.host === pin) : live, { remotes, known, pinned: !!pin, t }));
    if (why && q.result !== `waiting: ${why}`) tasks.update(q.id, { result: `waiting: ${why}` }, t);
    else if (!why && q.result?.startsWith('waiting: ') && / (is (busy|paused|off or asleep)|can no longer run this task|are off or asleep|any more: add it in Quota|no device has all of|but can't run it \()/.test(q.result)) tasks.update(q.id, { result: null }, t);
  }
  if (me.paused) return extra;
  for (const q of tasks.queued()) {
    if (!roomFor(q, me) || needsMac(q, me)) continue;
    if (q.repoMode === 'ask') continue; // waiting for the user to say which project
    const pin = workHost(q) ?? pinnedTo(q);
    // Without the projects it only takes a task no device that has them can start, and only as the device that
    // lacks the fewest; it clones them first.
    let clone: { repo: string; url: string }[] = [];
    if (!canTake(q, me)) {
      if (pin) continue;
      const over = overflowTo(q, live, remotes, t), mine = over.find((o) => o.host === host);
      if (!mine || over[0].clone.length < mine.clone.length) continue;
      clone = mine.clone;
    }
    const there = !pin && q.host && q.host !== host ? allWorkers.find((x) => x.host === q.host && now() - x.seenAt < 120) ?? null : null;
    if (pin ? pin !== host : there && readyFor(q, there)) continue; // prefer the previous worker only while it can start
    if (!pin && serverTakes(q, host, me)) continue;
    // A session stays with the vendor that holds it when that vendor can run at all.
    let d = q.sessionId && q.vendor && !q.vendorPin && !q.tools.length ? planFor({ ...q, vendorPin: q.vendor }, me) : planFor(q, me);
    if (!d.pick && q.sessionId && !q.vendorPin) d = planFor(q, me);
    if (!d.pick && clone.length) continue; // no quota here: the queue message stays about the devices with the projects
    if (!d.pick) {
      const reason = q.vendorPin || q.tools.length ? d.reasons.at(-1) ?? 'no vendor available' : quotaWait(q, live, pin, host);
      const why = reason ? `waiting: ${reason}` : null;
      if (q.result !== why) tasks.update(q.id, { result: why }, t);
      continue;
    }
    const cfg = loadCfg();
    const more: Record<string, unknown> = {};
    each((f) => f.onPlan?.(ctx, q, d, more, b));
    const prevHost = q.host;
    const left = clone.length ? holders(q, live, known).head : ''; // before the claim: why it leaves those devices
    const sameSession = (!prevHost || prevHost === host) && (!q.vendor || (q.vendor === d.pick.vendor && accountOf(q) === (d.pick.account ?? MAIN)));
    // An agent that can't open the session gets the conversation instead, and a session and side chat of its own.
    const recap = q.attempts > 0 && (!sameSession || !q.sessionId) ? recapOf(q.prompt, tasks.talk(q.id)) : undefined;
    if (!tasks.claim(q.id, host, { ...(sameSession ? {} : { sessionId: null, sideSession: null }), branchPushed: false, vendor: d.pick.vendor, account: d.pick.account ?? null, model: d.pick.model, billing: d.pick.billing, result: null }, t)) continue;
    // What the user sent since it last ran becomes this turn's prompt. Its session lives on the Mac that ran it.
    const sent = tasks.takeMessages(q.id);
    const followup = sent.map((x) => x.text), followupFiles = sent.flatMap((x) => x.attachments);
    costs.start(q.id, d.taskClass, store.latest(), t, Object.fromEntries([d.reviewer, d.pick].filter((x) => x?.account).map((x) => [x.vendor, x.account])));
    if (clone.length) {
      overflowed.set(q.id, { host: q.host, branchPushed: q.branchPushed, sessionId: q.sessionId, sideSession: q.sideSession, vendor: q.vendor, account: q.account, model: q.model, billing: q.billing });
      tasks.addEvent(q.id, 'info', `${left}: moved to ${host}, which clones ${and(clone.map((c) => `${c.repo} from ${c.url}`))} first`, t);
    }
    tasks.addEvent(q.id, 'route', `${host}: ${d.pick.vendor}/${d.pick.model}${d.pick.account && d.pick.account !== MAIN ? ` as ${d.pick.account}` : ''} (${d.pick.billing}); reviewer ${d.reviewer ? `${d.reviewer.vendor}/${d.reviewer.model}` : 'none'}\n${d.reasons.join('\n')}`, t);
    return {
      ...extra,
      task: tasks.get(q.id),
      plan: { ...d.pick, ...(clone.length ? { clone } : {}), reviewer: d.reviewer, budgetUsd: d.budgetUsd ?? Math.min(5, overflowLeft(cfg)), followup, followupFiles, sameSession, movedHost: !!prevHost && prevHost !== host, recap, ...more },
    };
  }
  return extra;
}

// Connectors (Gmail, Google Calendar, …) that some worker's Claude has right now.
function connectors(): string[] {
  const all = new Set<string>();
  for (const w of tasks.workers()) if (now() - w.seenAt < 3600 && (w.vendors ?? []).includes('claude')) for (const c of w.connectors ?? []) all.add(c);
  return [...all].sort();
}

// The repo for a task left on Auto. The picker model is asked through an extra source's chat API; its spend
// counts toward that source's monthly cap. The brain (read-only) says which projects similar past chats were in.
let brainRO: Brain | null = null;
// The past chats' vectors stay in memory and the embedding model stays loaded, so the composer can ask as you type.
const embedder = warmEmbed();
let recall: Recall | null = null;
const pastChats = () => {
  brainRO ??= new Brain(process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db'), true);
  return (recall ??= new Recall(brainRO, embedder));
};
const guesser = new Guesser(embedder, async (q) => pastChats().related(q, { limit: 25 }), undefined, (system, user) => askPicker(system, user));
guesser.examples = () => wherePicks(store.db);
// Cards for repos the workers have (this Mac may not), and where the latest tasks ran.
guesser.cardOf = (repo) => storedCard(store.db, repo);
// Where the latest tasks ran, and where the user's latest sessions in any harness were (the last 3 days).
guesser.recent = (repos) => {
  const rows = (store.db.prepare("SELECT repo AS project, updated_at AS at FROM tasks WHERE parent IS NULL AND repo != '' AND repo_mode IN ('pick','guess') ORDER BY id DESC LIMIT 12").all() as any[]);
  try {
    brainRO ??= new Brain(process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db'), true);
    rows.push(...(brainRO.db.prepare("SELECT project, updated AS at FROM sessions WHERE updated >= ? AND source IN ('claude','codex','agy') ORDER BY updated DESC LIMIT 40").all(now() - 3 * 86400) as any[]));
  } catch {}
  return recentRepos(rows, repos);
};
whereHooks.resolve = (answer, prompt, repos) => guesser.resolveAnswer(answer, prompt, repos);
whereHooks.closed = (repo) => !!repoRule(loadRepos(), repo).deny;
guesser.onError = (m) => console.error(m);

// The picker model and the sources that stand in for it (config extra.repo_picker); see src/picker.ts. The second
// opinion is another model, asked alongside and heard only when the first isn't sure.
const picker = new Picker();
async function askPicker(system: string, user: string, second = false, what = 'repo picker') {
  const cfg = loadCfg(), pc = cfg.extra?.repo_picker;
  if (!pc) throw new Error('no repo picker configured');
  if (second && !pc.second) throw new Error('no second picker configured');
  if (hostedSpent(cfg) >= Math.min(...Object.values(extras(cfg)).map((e) => e.monthly_cap_usd ?? Infinity))) throw new Error('monthly budget used up');
  const chain: PickerSource[] = second ? [pc.second] : [pc, ...(Array.isArray(pc.fallback) ? pc.fallback : [])];
  return picker.ask(chain, system, user, {
    sources: extras(cfg), patience: pc.patience_ms, deadline: second ? pc.second_wait_ms : pc.deadline_ms, log: (m) => console.error(m),
    spent: (source, usd) => { store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(now(), source, usd, what); },
  });
}
// What the default mode comes to for a request: auto, or bypass (src/mode.ts).
// A short name for a task, made at submit and again with every message the user adds. The user's own name is never touched.
// A model names it when the picker is configured; otherwise (or when it fails) the first sentence stands in.
const naming = new Set<number>(), nameAgain = new Set<number>();
function retitle(id: number): Promise<void> {
  // A message that arrives while a name is being made was not read for it: name it once more when that one is done.
  if (naming.has(id)) { nameAgain.add(id); return Promise.resolve(); }
  naming.add(id);
  return (async () => {
    try {
      const task = tasks.get(id);
      if (!task || task.title) return;
      // The stand-in cut from the first sentence is not a name worth keeping, so the model is not shown it.
      const later = tasks.messages(id).filter((m) => m.kind !== 'side').map((m) => m.text);
      let name: string | null = null;
      if (loadCfg().extra?.repo_picker) {
        try { name = cleanTitle((await askPicker(TITLE_SYSTEM, titleInput(task.prompt, later, task.autoTitle === plainTitle(task.prompt) ? null : task.autoTitle), false, 'title')).text); } catch (e) { console.error(`title: ${(e as Error).message}`); }
      }
      if (!name && !task.autoTitle) name = plainTitle(task.prompt) || null; // a follow-up like "yes do it" says nothing about the topic
      const cur = tasks.get(id);
      if (name && cur && !cur.title && name !== cur.autoTitle) tasks.update(id, { autoTitle: name }, cur.updatedAt);
    } finally { naming.delete(id); }
    if (nameAgain.delete(id)) await retitle(id);
  })();
}
// Tasks from before automatic names, or whose name is still the stand-in cut from the first sentence: every one gets
// the stand-in at once, and the newest are named properly one at a time.
async function nameOlder() {
  const rows = store.db.prepare('SELECT id, prompt, auto_title FROM tasks WHERE title IS NULL ORDER BY id DESC').all() as any[];
  const redo: number[] = [];
  for (const r of rows) {
    const plain = plainTitle(r.prompt) || null;
    if (!r.auto_title && plain) { const cur = tasks.get(r.id); if (cur) tasks.update(r.id, { autoTitle: plain }, cur.updatedAt); }
    if ((!r.auto_title || r.auto_title === plain) && redo.length < 80) redo.push(r.id);
  }
  if (!loadCfg().extra?.repo_picker) return;
  for (const id of redo) { await retitle(id); await new Promise((ok) => setTimeout(ok, 300)); }
}
const judge = new Judge((system, user) => (loadCfg().extra?.mode_judge ? askPicker(system, user, false, 'mode') : Promise.resolve({ text: '{"needs":null}' })));
judge.about = () => String(loadCfg().extra?.mode_judge?.about ?? '');
judge.onError = (m) => console.error(m);
guesser.second = loadCfg().extra?.repo_picker?.second ? (system, user) => askPicker(system, user, true) : null;
guesser.secondWait = loadCfg().extra?.repo_picker?.second_wait_ms ?? guesser.secondWait;

function knownRepos(): string[] {
  const all = new Set<string>();
  for (const w of tasks.workers()) if (now() - w.seenAt < 3600) for (const r of w.repos ?? []) all.add(r);
  return dedupeRepos([...all].sort(), remotesKnown());
}

function notify(title: string, body: string) {
  if (!NTFY) return;
  fetch(`https://ntfy.sh/${encodeURIComponent(NTFY)}`, { method: 'POST', headers: { title }, body }).catch(() => {});
}

// What feature modules (src/features) get to work with.
const ctx: Ctx = {
  db: store.db, tasks, store, now, root: ROOT, data: DATA, projects: PROJECTS, routing: loadCfg, repos: loadRepos,
  send: (res, code, body, type) => send(res, code, body, type),
  json: async (req) => JSON.parse((await readBody(req)) || '{}'),
  bytes: (req, limit) => readBytes(req, limit),
  notify,
  submit: (body) => submitTask({ ...body }, now()),
  verdict: (vendor) => verdicts(loadCfg())[vendor],
  switchTo: (task, to) => switchTo(task, to, now()),
};

const SNAP_WINDOW = /^[a-z0-9_]{1,32}$/;
function cleanSnaps(raw: any[]): Snapshot[] {
  return (Array.isArray(raw) ? raw : []).filter((s) =>
    s && VENDORS.includes(s.vendor) && SNAP_WINDOW.test(s.window) && Number.isFinite(s.usedPct) && s.usedPct >= 0 && s.usedPct <= 100,
  ).slice(0, 20).map((s) => ({
    vendor: s.vendor, window: s.window, usedPct: s.usedPct, resetsAt: Number.isFinite(s.resetsAt) ? s.resetsAt : null,
    durationMins: Number.isFinite(s.durationMins) ? s.durationMins : null, observedAt: now(), source: String(s.source ?? 'worker').slice(0, 64), ...(okAccount(s.account) && s.account !== MAIN ? { account: s.account } : {}),
  }));
}

// --- uploads -----------------------------------------------------------------
// Types a browser may show as they are; anything else is served as a plain download.
const INLINE = /^(image\/(png|jpeg|gif|webp|heic|heif)|application\/pdf|text\/plain)$/;
function saveUpload(name: string, mime: string, bytes: Buffer, t: number) {
  mkdirSync(UPLOADS, { recursive: true });
  const clean = (name.replace(/[\/\\\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim() || 'file').slice(-120);
  const u = tasks.addUpload({ name: clean, mime: /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime.toLowerCase() : 'application/octet-stream', size: bytes.length, path: (id) => join(UPLOADS, String(id)) }, t);
  writeFileSync(u.path, bytes);
  return u;
}
function dropFiles(ups: { path: string }[]) { for (const u of ups) try { rmSync(u.path, { force: true }); } catch {} }
/** Copies of a task's files for a task forked from it, so each task owns its own. */
function copyUploads(atts: Att[], t: number): Att[] {
  const out: Att[] = [];
  for (const a of atts) {
    const u = tasks.upload(a.id);
    if (!u || !existsSync(u.path)) continue;
    const c = tasks.addUpload({ name: u.name, mime: u.mime, size: u.size, path: (id) => join(UPLOADS, String(id)) }, t);
    copyFileSync(u.path, c.path);
    out.push(attOf(c));
  }
  return out;
}

// --- @file mentions: the tracked files of a repo on this Mac, matched loosely against what was typed ---
const fileLists = new Map<string, { at: number; files: string[] }>();
function repoFiles(repo: string): Promise<string[]> {
  const hit = fileLists.get(repo);
  if (hit && now() - hit.at < 60) return Promise.resolve(hit.files);
  return new Promise((resolve) => execFile('git', ['-C', join(PROJECTS, repo), 'ls-files'], { maxBuffer: 16 << 20, timeout: 10000 }, (e, out) => {
    const files = e ? [] : String(out).split('\n').filter(Boolean);
    fileLists.set(repo, { at: now(), files });
    resolve(files);
  }));
}
/** A task's conversation as Markdown: what was asked, what the agent said and did, and how it ended. */
function exportMarkdown(task: Task, origin = ''): string {
  const out = [`# ${task.title ?? task.autoTitle ?? task.prompt.split('\n')[0]}`, '',
    `Task #${task.id} · ${task.repo || 'no repo'} · ${task.status}${task.vendor ? ` · ${task.vendor}/${task.model ?? ''}` : ''} · ${new Date(task.createdAt * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`, '',
    '## You', '', task.prompt, ...task.attachments.map((a) => `\n_Attached: ${a.name}_`), ''];
  let steps: string[] = [];
  const flush = () => { if (steps.length) { out.push(...steps.map((x) => `- \`${x.replace(/`/g, "'").split('\n')[0].slice(0, 200)}\``), ''); steps = []; } };
  for (const e of tasks.events(task.id, 0, 5000) as any[]) {
    if (e.kind === 'tool' || e.kind === 'step') { steps.push(e.text); continue; }
    if (['route', 'status', 'info', 'approval'].includes(e.kind)) continue;
    const shown = exportLine(e, origin); // reasoning stays out; pictures are links
    if (shown !== undefined) { if (shown) { flush(); out.push(shown, ''); } continue; }
    flush();
    const x = splitAtts(e.text);
    if (e.kind === 'user') out.push('## You', '', x.text, ...x.attachments.map((a) => `\n_Attached: ${a.name}_`), '');
    else if (e.kind === 'review') out.push('### Second opinion', '', x.text, '');
    else if (e.kind === 'qa') out.push('### Question', '', ...x.text.split('\n').map((l: string) => (l.startsWith('A: ') ? `**${l.slice(3)}**` : l.replace(/^Q: /, ''))), '');
    else if (e.kind === 'error' || e.kind === 'limit') out.push(`> ${x.text.split('\n').join('\n> ')}`, '');
    else if (e.kind !== 'result') out.push('## Agent', '', x.text, '');
  }
  flush();
  if (task.result) out.push('## Result', '', task.result, '');
  return out.join('\n');
}

const WORKER_PATCH = ['status', 'vendor', 'model', 'billing', 'branch', 'branchPushed', 'sessionId', 'attempts', 'result', 'review', 'url'];
/** Queue a task from a request body: picks the repo, the kind, the vendor pin and the tools. Throws (code 400) on a bad one. */
const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });
// A request carries an id of its own (`once`), so an app whose answer got lost can send it again: the same id is the
// same task, whether that one is made already or still being made.
const sent = new Map<string, Promise<Task>>();
function submitOnce(b: any, t: number, from: string | null): Promise<Task> {
  const id = typeof b?.once === 'string' && /^[\w-]{8,64}$/.test(b.once) ? b.once : '';
  if (!id) return submitTask(b, t, from);
  let made = sent.get(id);
  if (!made) {
    made = submitTask(b, t, from);
    sent.set(id, made);
    made.catch(() => sent.delete(id));
    if (sent.size > 200) sent.delete(sent.keys().next().value!);
  }
  return made;
}

/** How deep tasks started by tasks go, and how many one task starts. */
export const STARTS = { depth: 3, each: 10 };
/** A task's agent may start others: refused when the one asking is gone, already that deep, or has started its share. */
function checkStarter(id: number): Task {
  const by = tasks.get(id);
  if (!by) throw bad(`there is no task #${id} to start it from`);
  let depth = 1;
  for (let x: Task | null = by; x?.startedBy && depth <= STARTS.depth; depth++) x = tasks.get(x.startedBy) ?? null;
  if (depth > STARTS.depth) throw bad(`tasks started by tasks go ${STARTS.depth} deep at most; ask the user to start this one`);
  const n = (store.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE started_by=?').get(id) as any).n;
  if (n >= STARTS.each) throw bad(`task #${id} has already started ${n} tasks, the most one task may; ask the user to start more`);
  return by;
}

async function submitTask(b: any, t: number, from: string | null = null): Promise<Task> {
  let repo = String(b.repo ?? '').trim();
  const prompt = String(b.prompt ?? '').trim();
  if (!prompt) throw bad('empty prompt');
  const starter = Number.isInteger(b.from) ? checkStarter(b.from) : null;
  // smart, the composer's default: auto mode, or bypass when the request needs it. Asked alongside the project. A request
  // that names no mode (the share sheet, whose text is often a page's) gets auto mode and no more.
  const smart = b.mode === 'smart', picking = smart ? judge.pick(prompt) : null;
  // '' or auto = switchboard picks (and asks when it isn't sure); none = no repo; folder:topic = every project
  // in a topic folder, read-only; new:topic/name = create it.
  let repoMode: RepoMode = 'pick', repoWhy = '', also: string[] = [];
  const known = knownRepos();
  if (repo === '' || repo === 'auto') {
    const g = await guesser.guess(prompt, known);
    repo = g.repo; repoMode = g.mode === 'new' ? 'new' : g.mode === 'none' ? 'none' : g.mode === 'folder' ? 'folder' : 'guess'; repoWhy = g.basis ? `${g.why} [${g.basis}]` : g.why;
    also = g.mode === 'repo' ? g.also ?? [] : [];
    // Not sure: ask before it runs. A race, a split or a step of one goes with the guess (they start at once).
    if (!g.sure && g.choices.length > 1 && b.ask !== false && !b.race && !b.split && !b._multi && !b.parent) {
      repoMode = 'ask';
      b._where = { choices: g.choices, repos: known, why: g.why };
    }
  } else if (repo === 'none' || repo.startsWith('new:') || repo.startsWith('folder:')) {
    const r = resolveTarget(repo, known);
    if (!r) throw bad(`there is no topic folder ${repo.slice(7)} with projects in it`);
    repo = r.repo; repoMode = r.repoMode;
  } else if (repo.includes('+') || Array.isArray(b.also)) {
    // Several projects at once: "ai/api+ai/web", or a repo with an `also` list beside it.
    const all = [...new Set([...repo.split('+'), ...(Array.isArray(b.also) ? b.also.map(String) : [])].map((x) => x.trim()).filter(Boolean))];
    if (all.length > MAX_REPOS) throw bad(`one task works in ${MAX_REPOS} projects at most`);
    for (const x of all) if (!/^[\w.-]+(\/[\w.-]+)?$/.test(x) || x.includes('..')) throw bad('each repo must be a folder under ~/projects, like sites/website');
    repo = all[0] ?? ''; also = all.slice(1);
  }
  // A race, a split or a step of one runs in one project: the first one named.
  if (also.length && (b.race || b.split || b._multi || b.parent)) also = [];
  // A project picked by hand for a new request: kept so the picker files requests like it the same way.
  if (b.repo && b.repo !== 'auto' && !b._multi && !b.parent && !b.fork && !b.automation && !starter) b._wherePick = repoMode === 'new' ? `new:${repo}` : guessTarget({ mode: repoMode === 'none' ? 'none' : repoMode === 'folder' ? 'folder' : 'repo', repo, also });
  if (repoMode !== 'none' && repoMode !== 'ask' && (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.includes('..'))) throw bad('repo must be a folder under ~/projects, like sites/website');
  if (repoMode === 'new' && !/^[a-z]+\/[a-z0-9][a-z0-9-]{0,39}$/.test(repo)) throw bad('a new project needs a topic folder and a short name, like sites/recipe-scaler');
  for (const x of [repo, ...also]) if (repoRule(loadRepos(), x).deny) throw bad(`${x} is closed to switchboard tasks (config/repos.json)`);
  const cfg = loadCfg();
  const cls = b.class && cfg.routes[b.class] ? String(b.class) : classify(prompt, cfg).cls;
  // The Uncensored switch on Auto: the model picked in Settings for this kind of task, or the default.
  let uncNote = '';
  if (b.uncensored === true && !b.model) {
    const pick = uncensoredFor(withUncensored(cfg).uncensored, cls);
    if (!pick) throw bad('no uncensored model is available right now');
    b.vendor = pick.vendor; b.model = pick.model; uncNote = `uncensored model for ${cls}: ${pick.model}`;
  }
  let pin = VENDORS.includes(b.vendor) || isExtra(cfg, b.vendor) ? b.vendor : null;
  let modelPin = isExtra(cfg, pin) ? String(b.model ?? '') : null;
  if (modelPin !== null && !/^[\w.:\/-]{1,80}$/.test(modelPin)) throw bad(`pick a model for ${extras(cfg)[pin].name}`);
  // A model picked for one of the subscriptions: checked against what that vendor offers, and it pins the vendor.
  if (modelPin === null && b.model != null && b.model !== '' && b.model !== 'auto') {
    const r = pinModel(catalog(cfg, tasks.workers(), t), pin, b.model);
    if ('error' in r) throw bad(r.error);
    pin = r.vendor; modelPin = r.model;
  }
  const effort = asEffort(b.effort);
  if (!effort && b.effort != null && b.effort !== '' && b.effort !== 'auto') throw bad('effort is low, medium, high or max (leave it out for the vendor\'s default)');
  const picked = await picking, mode = picked?.mode ?? (b.mode == null || b.mode === '' ? 'auto' : asMode(b.mode));
  // Connectors only exist in Claude Code, so a task pinned elsewhere gets them only if they were picked by hand.
  const requested = typeof b.host === 'string' ? b.host.trim() : '';
  const host = requested && requested !== 'auto' ? requested : null;
  if (!host && pin && repoMode !== 'ask') { const why = cannotRun(pin, repo, repoMode, undefined, also); if (why) throw bad(why); }
  const tools = pin && pin !== 'claude' && !Array.isArray(b.tools) ? [] : pickTools(b.tools, prompt, connectors());
  if (tools.length && pin && pin !== 'claude') throw bad(`${tools.join(', ')} only work${tools.length > 1 ? '' : 's'} with Claude: set "Who runs it" to Auto or Claude`);
  // Validate before creating the task or consuming uploads. An offline worker may still be selected.
  if (host) {
    const worker = decoratedWorkers().find((w) => w.host === host);
    if (!worker) throw bad(`Unknown device "${host}". Choose another device or Auto.`);
    const reason = missingRequirement({ repo, repoMode, also, taskClass: cls, vendorPin: pin, accountPin: null, tools }, worker);
    if (reason) throw bad(`Cannot run on ${host} (${reason}). Choose another device or Auto.`);
  }
  const attachments = tasks.freeUploads(b.attachments);
  const task = tasks.create({ host, repo, repoMode, also, prompt: prompt.slice(0, 20000), taskClass: cls, vendorPin: pin, modelPin, effort, mode, modeAuto: smart, tools, attachments, parent: Number.isInteger(b.parent) ? b.parent : null, startedBy: starter?.id ?? null }, t);
  const where = repoMode === 'none' ? 'no repo' : repoMode === 'new' ? `new project ${repo}` : repoMode === 'folder' ? `all of ${repo} (read-only)` : repoMode === 'ask' ? `project to be picked (best guess ${[repo, ...also].join(' + ') || 'no repo'})` : [repo, ...also].join(' + ');
  if (starter) {
    tasks.addEvent(task.id, 'info', `started by task #${starter.id}'s agent`, t);
    tasks.addEvent(starter.id, 'info', `the agent started task #${task.id}`, t);
  }
  task.autoTitle = plainTitle(task.prompt) || null; if (task.autoTitle) tasks.update(task.id, { autoTitle: task.autoTitle }, t);
  retitle(task.id);
  if (uncNote) tasks.addEvent(task.id, 'info', uncNote, t);
  if (repoWhy) tasks.addEvent(task.id, 'info', `${repoMode === 'new' ? 'no existing project fits' : repoMode === 'none' ? 'no repo needed' : repoMode === 'folder' ? `all of ${repo}` : repoMode === 'ask' ? `best guess ${[repo, ...also].join(' + ') || 'no repo'}` : `picked ${[repo, ...also].join(' + ')}`}: ${repoWhy}`, t);
  tasks.addEvent(task.id, 'info', `submitted: ${where}, class ${cls}${pin ? `, pinned to ${pin}${modelPin ? ` · ${modelPin}` : ''}` : ''}${effort ? `, ${effort} effort` : ''}${mode !== 'ask' ? `, ${mode} mode${picked?.why ? ` because ${picked.why}` : ''}` : ''}${tools.length ? `, with ${tools.join(', ')}` : ''}${attachments.length ? `, ${attachments.length} file${attachments.length > 1 ? 's' : ''} attached` : ''}`, t);
  if (!pin && !b.race && !b.split && !b._multi && !b.parent && !b.automation) switchBy(task, task.prompt, t);
  if (host) tasks.addEvent(task.id, 'info', `runs on ${host}: you picked this device`, t);
  else place(tasks.get(task.id)!, task.prompt, from, t);
  each((f) => f.onStatus?.(ctx, task, ''));
  each((f) => f.onSubmit?.(ctx, task, b));
  return tasks.get(task.id) ?? task;
}

const STATUSES = new Set(['running', 'testing', 'reviewing', 'merging', 'deploying', 'deployed', 'deploy_failed', 'merged', 'pr_open', 'not_merged', 'done_local', 'answered', 'no_changes', 'held', 'failed']);

async function handleTasks(req: IncomingMessage, res: ServerResponse, p: string, url: URL): Promise<boolean> {
  const json = async () => JSON.parse((await readBody(req)) || '{}');
  const t = now();
  const m = p.match(/^\/api\/tasks\/(\d+)(?:\/(\w+))?$/);
  if (req.method === 'POST' && p === '/api/worker/heartbeat') { const hb = await json(), reply: any = heartbeat(hb); hostAt.set(addressOf(req), String(hb.host)); each((f) => f.onCheckin?.(ctx, hb, reply)); send(res, 200, reply); return true; }
  if (req.method === 'GET' && p === '/api/tasks') {
    const found = tasks.search({ q: url.searchParams.get('q') ?? '', archived: url.searchParams.get('archived') === '1',
      before: Number(url.searchParams.get('before')) || undefined, limit: Number(url.searchParams.get('limit')) || 60 });
    send(res, 200, { ...found, workers: decoratedWorkers(), approvals: tasks.pendingApprovals(), questions: questions(store.db).pending(), repos: knownRepos(), connectors: connectors(), now: t });
    return true;
  }
  // A file sent along with a prompt: the raw bytes are the body, the name is in the query.
  if (req.method === 'POST' && p === '/api/uploads') {
    const bytes = await readBytes(req, MAX_UPLOAD);
    if (!bytes.length) { send(res, 400, { error: 'empty file' }); return true; }
    send(res, 200, attOf(saveUpload(url.searchParams.get('name') ?? 'file', String(req.headers['content-type'] ?? '').split(';')[0].trim(), bytes, t)));
    return true;
  }
  const um = p.match(/^\/api\/uploads\/(\d+)$/);
  if (req.method === 'GET' && um) {
    const u = tasks.upload(Number(um[1]));
    if (!u || !existsSync(u.path)) { send(res, 404, { error: 'no such file' }); return true; }
    res.writeHead(200, { 'content-type': INLINE.test(u.mime) ? u.mime : 'application/octet-stream', 'content-length': u.size, 'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff', 'content-disposition': `${INLINE.test(u.mime) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(u.name)}` });
    res.end(readFileSync(u.path));
    return true;
  }
  if (p === '/api/prompts') {
    if (req.method === 'GET') { send(res, 200, { prompts: tasks.prompts() }); return true; }
    const b = await json();
    const name = String(b.name ?? '').trim().replace(/^\//, ''), text = String(b.text ?? '').trim();
    if (!name || !text) { send(res, 400, { error: 'a saved prompt needs a name and some text' }); return true; }
    send(res, 200, tasks.savePrompt(name, text, t));
    return true;
  }
  const pm = p.match(/^\/api\/prompts\/(\d+)\/delete$/);
  if (req.method === 'POST' && pm) { send(res, 200, { ok: tasks.dropPrompt(Number(pm[1])) }); return true; }
  if (req.method === 'GET' && p === '/api/files') {
    const repo = url.searchParams.get('repo') ?? '';
    const ok = /^[\w.-]+(\/[\w.-]+)?$/.test(repo) && !repo.includes('..') && !repoRule(loadRepos(), repo).deny;
    send(res, 200, { files: ok ? matchFiles(await repoFiles(repo), (url.searchParams.get('q') ?? '').slice(0, 80)) : [] });
    return true;
  }
  // The composer's preview of where a task left on Auto would go (the same answer Run then uses).
  if (req.method === 'GET' && p === '/api/tasks/guess') {
    const text = (url.searchParams.get('task') ?? '').trim();
    if (!text) { send(res, 400, { error: 'empty prompt' }); return true; }
    // draft: the request is still being typed, so one model's word is enough.
    const ask = url.searchParams.get('draft') ? guesser.draft(text.slice(0, 4000), knownRepos()) : guesser.guess(text.slice(0, 4000), knownRepos());
    send(res, 200, await ask);
    return true;
  }
  if (req.method === 'POST' && p === '/api/tasks') {
    try { send(res, 200, await submitOnce(await json(), t, hostAt.get(addressOf(req)) ?? null)); } catch (e: any) { if (e?.code !== 400) throw e; send(res, 400, { error: e.message }); }
    return true;
  }
  if (m) {
    const id = Number(m[1]);
    const task = tasks.get(id);
    if (!task) { send(res, 404, { error: 'no such task' }); return true; }
    const action = m[2];
    if (req.method === 'GET' && !action) {
      // seen=1: the task is open on a screen someone is looking at (a hidden window's polling leaves it unread).
      if (task.unread && url.searchParams.get('seen') === '1') { tasks.markSeen(id); task.unread = false; }
      const after = Number(url.searchParams.get('after') ?? 0);
      const approvals = store.db.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY id').all(id);
      const events = (tasks.events(id, after) as any[]).map((e) => { if (e.kind !== 'user') return shapeEvent(e); const x = splitAtts(e.text); return x.attachments.length ? { ...e, ...x } : e; });
      send(res, 200, { task: { ...task, workHostAgents: workHostAgents(task) }, events, approvals, questions: questions(store.db).pending(id), messages: tasks.messages(id), todos: tasks.todos(id) });
      return true;
    }
    if (req.method === 'GET' && action === 'diff') {
      const d = tasks.diff(id);
      const cap = 400_000;
      send(res, 200, d ? { stat: task.diffStat, files: diffFiles(d.text), text: d.text.slice(0, cap), truncated: d.text.length > cap || d.text.endsWith('[diff truncated]'), at: d.at }
        : { stat: null, files: [], text: '', truncated: false, at: 0 });
      return true;
    }
    if (req.method === 'GET' && action === 'export') { send(res, 200, exportMarkdown(task, req.headers.host ? `http://${req.headers.host}` : ''), 'text/markdown; charset=utf-8'); return true; }
    if (req.method !== 'POST') return false;
    if (action === 'rename') {
      const title = String((await json()).title ?? '').trim().slice(0, 200);
      tasks.update(id, { title: title || null }, task.updatedAt);
      send(res, 200, tasks.get(id));
      return true;
    }
    if (action === 'pin' || action === 'archive') {
      const on = (await json()).on !== false;
      tasks.update(id, action === 'pin' ? { pinned: on } : { archived: on }, task.updatedAt);
      send(res, 200, tasks.get(id));
      return true;
    }
    if (action === 'delete') {
      if (ACTIVE.includes(task.status)) { send(res, 409, { error: `task is ${task.status}: stop it first` }); return true; }
      dropFiles(tasks.remove(id));
      send(res, 200, { ok: true });
      return true;
    }
    // The same request again, as a new task (optionally with the prompt changed).
    if (action === 'fork') {
      const b = await json();
      const prompt = String(b.prompt ?? task.prompt).trim().slice(0, 20000) || task.prompt;
      const picked = task.modeAuto ? await judge.pick(prompt) : null;
      // A copy of a task still waiting on 'which project' goes with its best guess.
      const copy = tasks.create({ repo: task.repo, also: task.also, repoMode: task.repoMode === 'ask' ? (task.repo ? 'guess' : 'none') : task.repoMode, prompt, taskClass: task.taskClass, vendorPin: task.vendorPin, modelPin: task.modelPin, effort: task.effort, accountPin: task.accountPin,
        mode: picked?.mode ?? task.mode, modeAuto: task.modeAuto, tools: task.tools, attachments: copyUploads(task.attachments, t) }, t);
      tasks.addEvent(copy.id, 'info', `submitted: a new run of #${id}`, t);
      const stand = plainTitle(prompt) || null; if (stand) tasks.update(copy.id, { autoTitle: stand }, t);
      retitle(copy.id);
      place(copy, prompt, hostAt.get(addressOf(req)) ?? null, t);
      each((f) => f.onSubmit?.(ctx, copy, { fork: id }));
      send(res, 200, tasks.get(copy.id) ?? copy);
      return true;
    }
    // From the worker: the change so far, and what an agent's run used.
    if (action === 'diff') { send(res, 200, { stat: tasks.setDiff(id, String((await json()).text ?? '').slice(0, 2_000_000), t) }); return true; }
    if (action === 'usage') { tasks.addUsage(id, await json()); send(res, 200, { ok: true }); return true; }
    // From the worker: is this change worth a full second-vendor review? The fast model (the repo picker's) decides from
    // the request and the changed files' names and sizes (the worker sends no code);
    // without one, or when it fails, the answer is yes.
    if (action === 'triage') {
      const b = await json();
      if (!loadCfg().extra?.repo_picker) { send(res, 200, { review: true, why: 'no fast model configured' }); return true; }
      try {
        const a = await askPicker(TRIAGE_SYSTEM, triageInput(String(b.ask ?? task.prompt), String(b.files ?? ''), Number(b.lines) || 0, String(b.tests ?? '')), false, 'review triage');
        const v = parseTriage(a.text);
        send(res, 200, v ? { ...v, by: a.by } : { review: true, why: 'the fast model gave no readable answer' });
      } catch (e) { send(res, 200, { review: true, why: `the fast model failed: ${(e as Error).message}`.slice(0, 300) }); }
      return true;
    }
    if (action === 'retry') {
      if (ACTIVE.includes(task.status) || task.status === 'queued') { send(res, 409, { error: `task is ${task.status}` }); return true; }
      tasks.update(id, { status: 'queued', result: null, url: null }, t);
      tasks.addEvent(id, 'info', 'retry requested', t);
      each((f) => f.onStatus?.(ctx, tasks.get(id)!, task.status));
      send(res, 200, tasks.get(id));
      return true;
    }
    // A message to the session. While it runs: held until the agent can take input (between two steps, or at the
    // end of its turn), or sent now, which cuts off what it is doing. After it finished: a follow-up, which runs it again in the same session. side: a question
    // answered apart from the task.
    if (action === 'message') {
      const b = await json();
      const kind = asKind(b.how);
      const attachments = kind === 'side' ? [] : tasks.freeUploads(b.attachments, id);
      const text = String(b.text ?? '').trim() || (attachments.length ? 'See the attached.' : '');
      if (!text) { send(res, 400, { error: 'empty message' }); return true; }
      if (kind === 'side') { send(res, 200, { message: tasks.addMessage(id, 'side', text, t), task }); return true; }
      // From a worker whose run ended before its agent could take it (people's messages say how or which mode).
      const same = b.how === undefined && b.mode === undefined ? tasks.revive(id, text) : null;
      if (same) { send(res, 200, { message: same, task }); return true; }
      // A task whose mode was picked for it goes to bypass when a later message needs that; it doesn't go back by itself.
      const smart = b.mode === 'smart', mine = b.mode && MODES.includes(b.mode) ? asMode(b.mode) : null;
      const picked = smart || (!mine && task.modeAuto && task.mode === 'auto') ? await judge.pick(task.prompt, text) : null;
      const cur = tasks.get(id) ?? task; // it may have ended while that was looked at
      const mode = mine ?? (picked && (smart || picked.mode === 'bypass') ? picked.mode : null);
      if (mine || smart) tasks.update(id, { modeAuto: smart }, t);
      if (mode && mode !== cur.mode) { tasks.update(id, { mode }, t); tasks.addEvent(id, 'info', `mode: ${cur.mode} → ${mode}${picked?.why ? ` because ${picked.why}` : ''}`, t); }
      switchBy(tasks.get(id)!, text, t);
      place(tasks.get(id)!, text, hostAt.get(addressOf(req)) ?? null, t);
      const message = tasks.addMessage(id, kind, text, t, attachments);
      runAgain(cur, t);
      retitle(id);
      send(res, 200, { message, task: tasks.get(id) });
      return true;
    }
    // Take a waiting message back (to edit it), or send it straight in. ok is false once the agent has it.
    if (action === 'unqueue') {
      const ok = tasks.dropMessage(Number((await json()).message), id);
      const was = ok ? tasks.unrequeue(id, t) : null;
      if (was) {
        const back = tasks.get(id)!;
        tasks.addEvent(id, 'status', back.status, t);
        each((f) => f.onStatus?.(ctx, back, was.told ? '' : task.status)); // '': nothing new to tell the user
      }
      send(res, 200, { ok });
      return true;
    }
    if (action === 'hurry') {
      const ok = tasks.hurryMessage(Number((await json()).message), id);
      if (ok) runAgain(tasks.get(id)!, t); // left over from a task that was stopped: it carries on with this
      send(res, 200, { ok });
      return true;
    }
    if (action === 'mode') {
      const mode = asMode((await json()).mode);
      if (mode !== task.mode) { tasks.update(id, { mode, modeAuto: false }, t); tasks.addEvent(id, 'info', `mode: ${task.mode} → ${mode}`, t); }
      send(res, 200, tasks.get(id));
      return true;
    }
    // A worker's answer to a side question.
    if (action === 'answer') {
      const b = await json();
      const ok = tasks.answerMessage(Number(b.message), id, String(b.text ?? ''), t);
      if (ok && typeof b.sideSession === 'string' && b.sideSession) tasks.update(id, { sideSession: b.sideSession.slice(0, 200) }, t);
      send(res, 200, { ok });
      return true;
    }
    if (action === 'cancel') {
      tasks.update(id, { status: 'cancelled' }, t);
      tasks.addEvent(id, 'info', 'Stopped by you', t);
      tasks.putBack(id, t);
      each((f) => f.onStatus?.(ctx, tasks.get(id)!, task.status));
      for (const a of store.db.prepare('SELECT id FROM approvals WHERE task_id=? AND decision IS NULL').all(id) as any[]) tasks.decide(a.id, 'deny', t);
      send(res, 200, tasks.get(id));
      return true;
    }
    if (action === 'events') {
      const b = await json();
      for (const e of (b.events ?? []).slice(0, 500)) tasks.addEvent(id, String(e.kind ?? 'info').slice(0, 16), String(e.text ?? ''), Number(e.at) || t);
      if (b.heartbeat && ACTIVE.includes(task.status)) tasks.update(id, { heartbeat: t }, t);
      // While the agent is in a turn its worker takes the user's messages here; otherwise they wait for the next run.
      // Between openings (opening: false) it gets only those sent "now": the rest stay here, where the user can still
      // take them back. A worker from before openings takes them all.
      // Once the user moved the task to another Mac, agent or login they wait for the run there.
      const moving = switching(task) || (!!task.host && (pinnedTo(task) ?? task.host) !== task.host);
      // back: ones it can't give to this turn, which wait here again; skip: those, until the turn is over.
      const back = (Array.isArray(b.back) ? b.back : []).filter((x: any) => tasks.handBack(Number(x), id)).length;
      const skip = (Array.isArray(b.skip) ? b.skip : []).map(Number).filter(Number.isInteger);
      const messages = b.accepting && !moving && ACTIVE.includes(task.status) ? tasks.takeMessages(id, b.opening === false, skip).map((x) => ({ id: x.id, kind: x.kind, text: x.text, files: x.attachments })) : [];
      // The model and effort the user set for the next turn (a model pin only counts on its own vendor).
      send(res, 200, { cancelled: task.status === 'cancelled', mode: task.mode, pin: task.vendorPin && task.modelPin ? { vendor: task.vendorPin, model: task.modelPin } : null, effort: task.effort, messages, back });
      return true;
    }
    // The device a task overflowed to couldn't clone one of its projects: back to the queue, as it was, for the
    // devices that have it; that device isn't sent the project again for an hour.
    if (action === 'clonefail') {
      const b = await json();
      const repo = String(b.repo ?? '').slice(0, 200), why = String(b.error ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' ').slice(-300) || 'git clone failed';
      if (task.status !== 'running' || !task.host) { send(res, 200, { ok: false }); return true; }
      cloneFailed.set(`${task.host}\n${repo}`, { at: t, why });
      const was = overflowed.get(id) ?? { host: null, sessionId: task.sessionId, branchPushed: !!task.branch };
      overflowed.delete(id);
      tasks.update(id, { ...was, status: 'queued', result: null }, t);
      tasks.putBack(id, t);
      tasks.addEvent(id, 'error', `${task.host} couldn't clone ${repo}: ${why}. Back in the queue for a device that has it`, t);
      tasks.addEvent(id, 'status', 'queued', t);
      each((f) => f.onStatus?.(ctx, tasks.get(id)!, task.status));
      send(res, 200, { ok: true });
      return true;
    }
    if (action === 'update') {
      const b = await json();
      if (task.status === 'cancelled') {
        if (typeof b.branchPushed === 'boolean') tasks.update(id, { branchPushed: b.branchPushed }, t);
        send(res, 200, { cancelled: true });
        return true;
      }
      const patch: any = {};
      for (const k of WORKER_PATCH) if (k in b) patch[k] = b[k];
      if ('account' in b) patch.account = okAccount(b.account) ? b.account : null;
      if (patch.status && !STATUSES.has(patch.status)) delete patch.status;
      tasks.update(id, { ...patch, heartbeat: t }, t);
      if (patch.status && patch.status !== task.status) tasks.addEvent(id, 'status', patch.status, t);
      if (FINAL.includes(patch.status) || patch.status === 'held') tasks.putBack(id, t); // what its agent never got waits again
      if (FINAL.includes(patch.status) && !FINAL.includes(task.status)) {
        costs.finish(id, vendorsUsed(id, patch.vendor ?? task.vendor), t);
        if (tasks.waiting(id) === 0 && !task.parent) notify(`switchboard #${id}: ${String(patch.status).replace(/_/g, ' ')}`, (task.title ?? task.autoTitle ?? task.prompt.split('\n')[0]).slice(0, 200));
      }
      const cur = tasks.get(id)!;
      const hw = cur.host && !transferable(cur) && cur.vendorPin ? macsKnown().find((x) => x.host === cur.host) : null;
      if ((FINAL.includes(patch.status) || patch.status === 'held') && hw && !canSwitchOn(cur, hw)) {
        const why = `couldn't hand off to ${loginName(cur.vendorPin!, cur.accountPin)}: unfinished work on ${cur.host} wasn't pushed`;
        tasks.update(id, { status: 'held', vendorPin: null, modelPin: null, accountPin: null, result: why }, t);
        tasks.addEvent(id, 'info', why, t);
      } else if (FINAL.includes(patch.status) && tasks.waiting(id) > 0) {
        // Messages that arrived too late for this run are a follow-up: it goes straight back in the queue.
        tasks.requeued(id, cur, false);
        tasks.update(id, { status: 'queued' }, t);
        tasks.addEvent(id, 'status', 'queued', t);
      }
      const after = tasks.get(id)!;
      if (after.status !== task.status) each((f) => f.onStatus?.(ctx, after, task.status));
      send(res, 200, { ok: true });
      return true;
    }
    if (action === 'reroute') {
      const b = await json();
      const w = workerFresh(task.host ?? '') ?? { vendors: b.vendors ?? [] };
      const d = planFor(task, w, (b.exclude ?? []).map(String), (Array.isArray(b.excludeAccounts) ? b.excludeAccounts : []).map(String));
      if (d.pick) tasks.addEvent(id, 'route', `handoff to ${d.pick.vendor}/${d.pick.model}${d.pick.account && d.pick.account !== MAIN ? ` as ${d.pick.account}` : ''}\n${d.reasons.join('\n')}`, t);
      // The next agent can't open this one's session, so it gets the conversation and what was done in it, up to now.
      send(res, 200, { ...d, recap: recapOf(task.prompt, tasks.talk(id), { prompt: 50000 }) });
      return true;
    }
    return false;
  }
  if (req.method === 'POST' && p === '/api/approvals') {
    const b = await json();
    const task = tasks.get(Number(b.taskId));
    if (!task) { send(res, 404, { error: 'no such task' }); return true; }
    if (task.status === 'cancelled') { send(res, 200, { id: tasks.addApproval({ taskId: task.id, vendor: String(b.vendor), summary: String(b.summary ?? ''), detail: String(b.detail ?? '') }, t), cancelled: true }); return true; }
    const id = tasks.addApproval({ taskId: task.id, vendor: String(b.vendor ?? ''), summary: String(b.summary ?? ''), detail: String(b.detail ?? '') }, t);
    notify(`switchboard #${task.id} needs approval`, String(b.summary ?? '').slice(0, 200));
    each((f) => f.onApproval?.(ctx, { id, taskId: task.id, summary: String(b.summary ?? '') }, task));
    send(res, 200, { id });
    return true;
  }
  const am = p.match(/^\/api\/approvals\/(\d+)(?:\/(decide))?$/);
  if (am) {
    const id = Number(am[1]);
    const a = tasks.approval(id);
    if (!a) { send(res, 404, { error: 'no such approval' }); return true; }
    if (req.method === 'GET' && !am[2]) {
      const task = tasks.get(a.task_id);
      if (!a.decision && task?.status === 'cancelled') { tasks.decide(id, 'deny', t); a.decision = 'deny'; }
      send(res, 200, a);
      return true;
    }
    if (req.method === 'POST' && am[2]) {
      const d = (await json()).decision === 'allow' ? 'allow' : 'deny';
      const ok = tasks.decide(id, d, t);
      if (ok) tasks.addEvent(a.task_id, 'approval', `${d === 'allow' ? 'allowed' : 'denied'} from the dashboard: ${a.summary}`, t);
      send(res, 200, { ok, decision: ok ? d : a.decision });
      return true;
    }
  }
  if (req.method === 'POST' && p === '/api/quota/snapshots') {
    const snaps = cleanSnaps((await json()).snaps);
    for (const s of snaps) store.addSnapshot(s);
    send(res, 200, { stored: snaps.length });
    return true;
  }
  if (req.method === 'POST' && p === '/api/quota/mark-limited') {
    const b = await json(), v = String(b.vendor);
    if (!VENDORS.includes(v as Vendor)) { send(res, 400, { error: 'bad vendor' }); return true; }
    const account = okAccount(b.account) ? b.account : MAIN;
    // A task hit this account's limit: treat it as red until the reset its message named (an hour when it named
    // none), unless a live reading already says when it lifts.
    const known = store.latest().some((s) => s.vendor === v && accountOf(s) === account
      && s.usedPct === 100 && s.resetsAt != null && s.resetsAt > t);
    const r = Number(b.resetsAt), until = r > t && r <= t + 8 * 86400 ? Math.round(r) : t + 3600;
    if (!known) store.addSnapshot({ vendor: v as Vendor, window: 'limit_hit', usedPct: 100, resetsAt: until, durationMins: Math.ceil((until - t) / 60), observedAt: t, source: 'task', account });
    send(res, 200, { ok: true });
    return true;
  }
  if (req.method === 'POST' && p === '/api/spend') {
    const b = await json();
    const usd = Number(b.usd);
    if (!(usd > 0 && usd < 100)) { send(res, 400, { error: 'bad amount' }); return true; }
    store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(t, String(b.vendor ?? '').slice(0, 16), usd, String(b.note ?? '').slice(0, 200));
    send(res, 200, { ok: true });
    return true;
  }
  return false;
}

// --- http ----------------------------------------------------------------
// Every task that leaves here carries its automatic name as its title when the user gave it none, so apps built
// before autoTitle (and the widgets) show it too. autoTitle goes along, which is how a client tells the two apart.
const asShown = (_k: string, v: any) => (v && typeof v === 'object' && typeof v.autoTitle === 'string' && typeof v.prompt === 'string' && 'title' in v ? shownTitle(v) : v);
function send(res: ServerResponse, code: number, body: any, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body, asShown) : body);
}

const readBody = (req: IncomingMessage, limit = 4 << 20): Promise<string> => readBytes(req, limit).then((b) => b.toString('utf8'));

function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { chunks.length = 0; reject(new Error('body too large')); req.resume(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// The dashboard's own addresses: one page answers them all and shows the right part of itself (web/nav.js, which has the
// same list). Anything else that isn't there stays a 404.
const PAGE = /^\/(?:index\.html|(?:new|quota|automations|usage|memory(?:\/.+)?|task\/\d+)\/?)?$/;

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  // Every write needs the token, and so does reading tasks and approvals (prompts, diffs, logs),
  // unless a feature explicitly opens that route (e.g. single-use tailnet-only join code redemption).
  const featureOpen = FEATURES.some((f) => f.open?.(req.method ?? 'GET', p));
  const guarded = !featureOpen && (req.method === 'POST' || /^\/api\/(tasks|approvals|worker|uploads|prompts|files)/.test(p));
  if (guarded && TOKEN && req.headers['x-sb-token'] !== TOKEN) return send(res, 401, { error: 'bad token' });
  if (p.startsWith('/api/tasks') || p.startsWith('/api/approvals') || p.startsWith('/api/worker') || p.startsWith('/api/uploads') || p.startsWith('/api/prompts') || p === '/api/files' || p === '/api/spend' || p.startsWith('/api/quota/s') || p === '/api/quota/mark-limited') {
    if (await handleTasks(req, res, p, url)) return;
  }

  if (req.method === 'GET' && PAGE.test(p)) {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && p === '/manifest.webmanifest') {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'manifest.webmanifest'), 'utf8'), 'application/manifest+json');
  }
  if (req.method === 'GET' && p === '/api/state') return send(res, 200, state());
  // Which uncensored model the switch's Auto choice uses: { default: "source/model" | null, byKind: { kind: "source/model" } }.
  if (req.method === 'POST' && p === '/api/settings/uncensored') {
    let b: any;
    try { b = JSON.parse((await readBody(req)) || "{}"); } catch { return send(res, 400, { error: 'bad json' }); }
    const cfg = loadCfg();
    const ok = (k: unknown): k is string => typeof k === 'string' && /^[a-z]\w*\/[\w.:\/-]{1,80}$/.test(k) && !!extras(cfg)[k.split('/')[0]]?.uncensored;
    if (b.default != null && !ok(b.default)) return send(res, 400, { error: 'default must be an uncensored source/model' });
    const byKind: Record<string, string> = {};
    for (const [kind, k] of Object.entries(b.byKind ?? {})) {
      if (!cfg.routes[kind]) return send(res, 400, { error: `no task kind ${kind}` });
      if (k == null || k === '') continue;
      if (!ok(k)) return send(res, 400, { error: `${kind}: pick an uncensored source/model` });
      byKind[kind] = k;
    }
    store.setSetting('uncensored', { default: b.default ?? null, byKind });
    return send(res, 200, withUncensored(cfg).uncensored);
  }
  if (req.method === 'GET' && p === '/api/route') {
    const cfg = loadCfg();
    const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - store.spentThisMonth(now(), undefined, Object.keys(extras(cfg))));
    const text = url.searchParams.get('task') ?? '';
    // The composer asks apart from the rest, since a model may be asked: what its default mode comes to for this request.
    if (url.searchParams.get('mode')) return send(res, 200, await judge.pick(text.trim()));
    return send(res, 200, { ...route({ text, cls: url.searchParams.get('class') ?? undefined }, verdicts(cfg), cfg, left), tools: pickTools('auto', text, connectors()) });
  }
  if (req.method === 'GET' && p.startsWith('/api/history/')) {
    const [, , , vendor, window] = p.split('/');
    const account = url.searchParams.get('account');
    return send(res, 200, store.history(vendor, window, now() - 8 * 86400, okAccount(account) ? account : MAIN));
  }
  if (req.method === 'GET' && p.startsWith('/api/raw/')) {
    return send(res, 200, store.getRaw(p.slice('/api/raw/'.length)) ?? null);
  }
  if (req.method === 'POST' && p === '/api/quota/claude') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const host = String(req.headers['x-sb-host'] ?? 'unknown').slice(0, 64);
    // The status-line hook names the account when the session ran in an account's folder (bin/sb-statusline).
    const account = [req.headers['x-sb-account'], body.account].find((a) => okAccount(a) && a !== MAIN) as string | undefined;
    const snaps = parseStatusline(body, now(), host, account);
    for (const s of snaps) store.addSnapshot(s);
    mark('claude', snaps.length > 0, `${plural(snaps.length)} from ${host}${account ? ` (account ${account})` : ''}`);
    return send(res, 200, { stored: snaps.length });
  }
  if (req.method === 'POST' && p === '/api/refresh') {
    await Promise.allSettled([pollCodex(), pollAgy()]);
    return send(res, 200, { readers: status });
  }
  // Extra dashboard files: web/<name>.js, .css, .svg, .png, .webmanifest (index.html pulls them in),
  // and self-hosted fonts under web/fonts/<name>.woff2.
  const wf = req.method === 'GET' && /^\/web\/((?:fonts\/)?[\w.-]+\.(js|css|svg|png|webmanifest|json|woff2))$/.exec(p);
  if (wf && !wf[1].includes('..') && existsSync(join(ROOT, 'web', wf[1]))) {
    const type = {
      js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml',
      png: 'image/png', webmanifest: 'application/manifest+json', json: 'application/json', woff2: 'font/woff2',
    }[wf[2]]!;
    const cache = wf[2] === 'woff2' ? 'public, max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, { 'content-type': type, 'cache-control': cache });
    return void res.end(readFileSync(join(ROOT, 'web', wf[1])));
  }
  // Feature modules (src/features): everything of theirs needs the token unless the feature opens a path.
  const authed = !TOKEN || req.headers['x-sb-token'] === TOKEN;
  for (const f of FEATURES) {
    if (!f.handle || !(authed || f.open?.(req.method ?? 'GET', p))) continue;
    try { if (await f.handle(ctx, req, res, url)) return; } catch (e: any) { if (e?.code !== 400) throw e; return send(res, 400, { error: e.message }); }
  }
  if (!authed && p.startsWith('/api/')) return send(res, 401, { error: 'bad token' });
  send(res, 404, { error: 'not found' });
}

// --- self-restart on deploy ---------------------------------------------
// The mini's repo-sync fast-forwards this repo; exiting lets launchd (KeepAlive) start the new code.
function gitHead(): string {
  try { return execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

function main() {
  const head = gitHead();
  for (const h of HOSTS) {
    // Idle connections stay open longer than the apps keep them. At Node's 5 s the daemon could close one just as a
    // request came in on it, and a POST lost that way is not sent again by the system.
    createServer({ keepAliveTimeout: 120_000 }, (req, res) => handle(req, res).catch((e) => send(res, e?.message === 'body too large' ? 413 : 500, { error: e?.message === 'body too large' ? 'that file is too large (25 MB at most)' : String(e?.message ?? e) })))
      .listen(PORT, h, () => console.log(`switchboard ${head.slice(0, 7)} on http://${h}:${PORT}`))
      .on('error', (e) => console.error(`listen ${h}:${PORT}: ${e.message}`));
  }
  if (process.env.SB_NO_POLL !== '1') {
    const codexOk = existsCmd('codex');
    const agyOk = existsCmd('agy');
    if (codexOk) { pollCodex(); setInterval(pollCodex, CODEX_EVERY); } else mark('codex', false, 'codex not on PATH');
    if (agyOk) { pollAgy(); setInterval(pollAgy, AGY_EVERY); } else mark('agy', false, 'agy not on PATH');
  }
  if (process.env.SB_BRAIN_SYNC === '1') {
    const sync = () => execFile('/usr/bin/python3', ['-I', join(ROOT, 'bin', 'brain-sync')], (e, out) => {
      if (e) console.error(`brain-sync: ${e.message}`); else if (out.trim()) console.log(out.trim());
    });
    sync();
    setInterval(sync, 600000);
  }
  each((f) => f.init?.(ctx));
  setTimeout(() => nameOlder().catch((e) => console.error(`title: ${e?.message ?? e}`)), 5000);
  setInterval(() => each((f) => f.tick?.(ctx)), 60000);
  // Read in what a project guess needs before someone starts typing, and again when the projects change.
  const warm = async () => { try { await pastChats().load(); } catch (e: any) { console.error(`past chats: ${e?.message ?? e}`); } await guesser.warm(knownRepos()).catch(() => {}); };
  setTimeout(warm, 2000);
  setInterval(() => guesser.warm(knownRepos()).catch(() => {}), 600000);
  setInterval(() => {
    for (const id of tasks.requeueStale(now())) console.log(`task ${id}: worker went quiet; held`);
    try { costs.settle(store.latest(), now()); } catch (e) { console.error('costs:', e); }
    for (const u of tasks.staleUploads(now())) { dropFiles([u]); tasks.dropUpload(u.id); }
  }, 60000);
  if (head) setInterval(() => { const h = gitHead(); if (h && h !== head) { console.log(`HEAD moved to ${h.slice(0, 7)}; restarting`); codex.stop(); process.exit(0); } }, 60000);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { codex.stop(); process.exit(0); });
}

function existsCmd(cmd: string): boolean {
  for (const d of (process.env.PATH ?? '').split(':')) if (d && existsSync(join(d, cmd))) return true;
  return false;
}

main();
