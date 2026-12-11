// switchboard daemon: collects quota from all three vendors, scores it, and answers "who should do this task?".
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from './store.ts';
import { judgeVendor, type Vendor, type VendorVerdict } from './pace.ts';
import { route } from './router.ts';
import { parseStatusline } from './readers/claude.ts';
import { CodexClient } from './readers/codex.ts';
import { readAgyUsage } from './readers/agy.ts';
import { Tasks, ACTIVE, FINAL, type Task, type RepoMode } from './tasks.ts';
import { classify } from './router.ts';
import { repoRule } from './repos.ts';
import { modelWarnings } from './models.ts';
import { Costs } from './costs.ts';
import { extras, isExtra, planExtra, uncensored, readKey } from './extra.ts';
import { Guesser } from './guess.ts';
import { asMode, asKind, pickTools, MODES } from './session.ts';
import { Brain } from './brain/db.ts';
import { related } from './brain/embed.ts';
import type { Snapshot } from './pace.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.SB_DATA ?? join(homedir(), '.switchboard');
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

function verdicts(cfg: any): Record<Vendor, VendorVerdict> {
  const snaps = store.latest();
  const t = now();
  return Object.fromEntries(VENDORS.map((v) => [v, judgeVendor(v, snaps, cfg, t)])) as Record<Vendor, VendorVerdict>;
}

function state() {
  const cfg = loadCfg();
  const v = verdicts(cfg);
  const spent = store.spentThisMonth(now(), undefined, Object.keys(extras(cfg)));
  const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - spent);
  const classes = Object.keys(cfg.routes);
  const routes = Object.fromEntries(classes.map((c) => [c, route({ cls: c }, v, cfg, left)]));
  return { now: now(), vendors: v, snapshots: store.latest(), routes, overflow: { spent, left, enabled: !!cfg.overflow?.enabled }, readers: status, models: cfg.models, modelWarnings: modelProblems(), costs: costs.table(), ...withUncensored(cfg) };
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
    if (off) out[k] = { ...v[k], state: 'red' };
    else if (opts.pin === k && v[k].state === 'red') out[k] = { ...v[k], state: 'amber' }; // user insisted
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
    const h = /^(\w+) hit its usage limit/.exec(e.text);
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
  return { extra, uncensored: uncensored(cfg, extra) };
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
function planForExtra(t: Task, w: any, exclude: string[], cfg: any) {
  const id = t.vendorPin!, e = extras(cfg)[id];
  const normal = (w.vendors ?? []).filter((x: string) => !isExtra(cfg, x));
  const d = route({ cls: t.taskClass, text: t.prompt }, masked(verdicts(cfg), { only: normal }), cfg, 0);
  const running = tasks.list(200).filter((x) => x.id !== t.id && x.vendor === id && ACTIVE.includes(x.status)).length;
  const r = planExtra({ id, e, model: t.modelPin, exclude, worker: w, spent: hostedSpent(cfg), running });
  const reasons = [`you picked ${e.name} · ${t.modelPin}`];
  if (!r.ok) return { ...d, pick: null, reviewer: null, fallbacks: [], reasons: [...reasons, r.why] };
  const reviewer = d.pick ?? d.reviewer;
  reasons.push(reviewer ? `${reviewer.vendor} reviews it` : 'no reviewer is free');
  return { ...d, pick: { vendor: id, tier: 'pick', model: t.modelPin!, billing: r.billing } as any, reviewer, fallbacks: [], reasons, budgetUsd: r.budgetUsd };
}

function planFor(t: Task, w: any, exclude: string[] = []): any {
  const cfg = loadCfg();
  if (isExtra(cfg, t.vendorPin) && !t.tools.length) return planForExtra(t, w, exclude, cfg);
  const pin = t.tools.length ? 'claude' : t.vendorPin; // connectors live in Claude Code
  const v = masked(verdicts(cfg), { exclude, only: w.vendors ?? [], pin });
  // A vendor the user pinned is used even if the task may run it out; otherwise learned costs steer away.
  const d = route({ cls: t.taskClass, text: t.prompt }, v, cfg, overflowLeft(cfg), pin ? undefined : (c, vn) => costs.estimate(c, vn));
  if (d.pick?.billing === 'api' && !w.apiKey) d.pick = null;
  if (t.tools.length) d.reasons.unshift(`uses ${t.tools.join(', ')}: runs on Claude`);
  return d;
}

function workerFresh(host: string) {
  const w = tasks.workers().find((x) => x.host === host);
  return w && now() - w.seenAt < 120 ? w : null;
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
  tasks.seenWorker(host, {
    vendors: b.vendors ?? [], repos: (b.repos ?? []).slice(0, 2000), xcode: !!b.xcode, running: b.running ?? [],
    load: b.load, freeMemPct: b.freeMemPct, room: !!b.room, maxRunning: b.maxRunning, apiKey: !!b.apiKey,
    models: cleanModels(b.models), connectors: (Array.isArray(b.connectors) ? b.connectors : []).slice(0, 50).map((x: any) => String(x).slice(0, 60)),
  }, t);
  const running = new Set<number>((b.running ?? []).map(Number));
  for (const id of running) tasks.update(id, { heartbeat: t }, t);
  // Tasks this host was running that it no longer reports: the worker restarted mid-task.
  for (const a of tasks.active(host)) {
    if (!running.has(a.id) && t - (a.heartbeat ?? 0) > 30) {
      tasks.update(a.id, { status: 'held', result: `the worker on ${host} restarted mid-task; press Retry (the worktree is kept)` }, t);
      tasks.addEvent(a.id, 'error', 'worker restarted mid-task', t);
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
  if (!b.room) return extra;
  const repos = new Set<string>(b.repos ?? []);
  for (const q of tasks.queued()) {
    if (q.repoMode !== 'none' && q.repoMode !== 'new' && !repos.has(q.repo)) continue;
    if (q.tools.length && !q.tools.every((c) => (b.connectors ?? []).includes(c))) continue;
    if (q.taskClass === 'ios' && !b.xcode) continue;
    if (q.host && q.host !== host && workerFresh(q.host)) continue; // a retry prefers the host that has its worktree
    // A session stays with the vendor that holds it when that vendor can run at all.
    let d = q.sessionId && q.vendor && !q.vendorPin && !q.tools.length ? planFor({ ...q, vendorPin: q.vendor }, b) : planFor(q, b);
    if (!d.pick && q.sessionId && !q.vendorPin) d = planFor(q, b);
    if (!d.pick) {
      const why = `waiting: ${d.reasons.at(-1) ?? 'no vendor available'}`;
      if (q.result !== why) tasks.update(q.id, { result: why }, t);
      continue;
    }
    const cfg = loadCfg();
    if (!tasks.claim(q.id, host, { vendor: d.pick.vendor, model: d.pick.model, billing: d.pick.billing, result: null }, t)) continue;
    // What the user sent since it last ran becomes this turn's prompt. Its session lives on the Mac that ran it.
    const followup = tasks.takeMessages(q.id).map((x) => x.text);
    const sameSession = (!q.host || q.host === host) && (!q.vendor || q.vendor === d.pick.vendor);
    costs.start(q.id, d.taskClass, store.latest(), t);
    tasks.addEvent(q.id, 'route', `${host}: ${d.pick.vendor}/${d.pick.model} (${d.pick.billing}); reviewer ${d.reviewer ? `${d.reviewer.vendor}/${d.reviewer.model}` : 'none'}\n${d.reasons.join('\n')}`, t);
    return {
      ...extra,
      task: tasks.get(q.id),
      plan: { ...d.pick, reviewer: d.reviewer, budgetUsd: d.budgetUsd ?? Math.min(5, overflowLeft(cfg)), followup, sameSession },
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
const guesser = new Guesser(undefined, async (q) => {
  brainRO ??= new Brain(process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db'), true);
  return related(brainRO, q, { limit: 25 });
}, undefined, askPicker);

async function askPicker(system: string, user: string): Promise<string> {
  const cfg = loadCfg();
  const pc = cfg.extra?.repo_picker;
  const e = pc && extras(cfg)[pc.source];
  if (!e) throw new Error('no repo picker configured');
  if (e.monthly_cap_usd != null && hostedSpent(cfg) >= e.monthly_cap_usd) throw new Error('monthly budget used up');
  const key = readKey(e);
  if (!key) throw new Error(`no API key for ${e.name}`);
  const r = await fetch(`${e.base_url.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(45_000),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: pc.model, temperature: 0, max_tokens: 1500, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  });
  if (!r.ok) throw new Error(`picker ${r.status}`);
  const j: any = await r.json();
  const [pin, pout] = pc.usd_per_mtok ?? [0, 0];
  const usd = ((j.usage?.prompt_tokens ?? 0) * pin + (j.usage?.completion_tokens ?? 0) * pout) / 1e6;
  if (usd > 0) store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(now(), pc.source, usd, 'repo picker');
  return j.choices?.[0]?.message?.content ?? '';
}

function knownRepos(): string[] {
  const all = new Set<string>();
  for (const w of tasks.workers()) if (now() - w.seenAt < 3600) for (const r of w.repos ?? []) all.add(r);
  return [...all].sort();
}

function notify(title: string, body: string) {
  if (!NTFY) return;
  fetch(`https://ntfy.sh/${encodeURIComponent(NTFY)}`, { method: 'POST', headers: { title }, body }).catch(() => {});
}

const SNAP_WINDOW = /^[a-z0-9_]{1,32}$/;
function cleanSnaps(raw: any[]): Snapshot[] {
  return (Array.isArray(raw) ? raw : []).filter((s) =>
    s && VENDORS.includes(s.vendor) && SNAP_WINDOW.test(s.window) && Number.isFinite(s.usedPct) && s.usedPct >= 0 && s.usedPct <= 100,
  ).slice(0, 20).map((s) => ({
    vendor: s.vendor, window: s.window, usedPct: s.usedPct, resetsAt: Number.isFinite(s.resetsAt) ? s.resetsAt : null,
    durationMins: Number.isFinite(s.durationMins) ? s.durationMins : null, observedAt: now(), source: String(s.source ?? 'worker').slice(0, 64),
  }));
}

const WORKER_PATCH = ['status', 'vendor', 'model', 'billing', 'branch', 'sessionId', 'attempts', 'result', 'review', 'url'];
const STATUSES = new Set(['running', 'testing', 'reviewing', 'merging', 'deploying', 'deployed', 'deploy_failed', 'merged', 'pr_open', 'done_local', 'answered', 'no_changes', 'held', 'failed']);

async function handleTasks(req: IncomingMessage, res: ServerResponse, p: string, url: URL): Promise<boolean> {
  const json = async () => JSON.parse((await readBody(req)) || '{}');
  const t = now();
  const m = p.match(/^\/api\/tasks\/(\d+)(?:\/(\w+))?$/);
  if (req.method === 'POST' && p === '/api/worker/heartbeat') { send(res, 200, heartbeat(await json())); return true; }
  if (req.method === 'GET' && p === '/api/tasks') {
    send(res, 200, { tasks: tasks.list(60), workers: tasks.workers(), approvals: tasks.pendingApprovals(), repos: knownRepos(), connectors: connectors(), now: t });
    return true;
  }
  // The composer's preview of where a task left on Auto would go (the same answer Run then uses).
  if (req.method === 'GET' && p === '/api/tasks/guess') {
    const text = (url.searchParams.get('task') ?? '').trim();
    if (!text) { send(res, 400, { error: 'empty prompt' }); return true; }
    send(res, 200, await guesser.guess(text.slice(0, 4000), knownRepos()));
    return true;
  }
  if (req.method === 'POST' && p === '/api/tasks') {
    const b = await json();
    let repo = String(b.repo ?? '').trim();
    const prompt = String(b.prompt ?? '').trim();
    if (!prompt) { send(res, 400, { error: 'empty prompt' }); return true; }
    // '' or auto = switchboard picks; none = no repo; new:topic/name = create it.
    let repoMode: RepoMode = 'pick', repoWhy = '';
    const known = knownRepos();
    if (repo === '' || repo === 'auto') {
      const g = await guesser.guess(prompt, known);
      repo = g.repo; repoMode = g.mode === 'new' ? 'new' : g.mode === 'none' ? 'none' : 'guess'; repoWhy = g.why;
    } else if (repo === 'none') {
      repo = ''; repoMode = 'none';
    } else if (repo.startsWith('new:')) {
      repo = repo.slice(4).toLowerCase(); repoMode = known.includes(repo) ? 'pick' : 'new';
    }
    if (repoMode !== 'none' && (!/^[\w.-]+(\/[\w.-]+)?$/.test(repo) || repo.includes('..'))) { send(res, 400, { error: 'repo must be a folder under ~/projects, like sites/website' }); return true; }
    if (repoMode === 'new' && !/^[a-z]+\/[a-z0-9][a-z0-9-]{0,39}$/.test(repo)) { send(res, 400, { error: 'a new project needs a topic folder and a short name, like sites/recipe-scaler' }); return true; }
    if (repoRule(loadRepos(), repo).deny) { send(res, 400, { error: `${repo} is closed to switchboard tasks (config/repos.json)` }); return true; }
    const cfg = loadCfg();
    const cls = b.class && cfg.routes[b.class] ? String(b.class) : classify(prompt, cfg).cls;
    const pin = VENDORS.includes(b.vendor) || isExtra(cfg, b.vendor) ? b.vendor : null;
    const modelPin = isExtra(cfg, pin) ? String(b.model ?? '') : null;
    if (modelPin !== null && !/^[\w.:\/-]{1,80}$/.test(modelPin)) { send(res, 400, { error: `pick a model for ${extras(cfg)[pin].name}` }); return true; }
    const mode = asMode(b.mode);
    // Connectors only exist in Claude Code, so a task pinned elsewhere gets them only if they were picked by hand.
    const tools = pin && pin !== 'claude' && !Array.isArray(b.tools) ? [] : pickTools(b.tools, prompt, connectors());
    if (tools.length && pin && pin !== 'claude') { send(res, 400, { error: `${tools.join(', ')} only work${tools.length > 1 ? '' : 's'} with Claude: set "Who runs it" to Auto or Claude` }); return true; }
    const task = tasks.create({ repo, repoMode, prompt: prompt.slice(0, 20000), taskClass: cls, vendorPin: pin, modelPin, mode, tools }, t);
    const where = repoMode === 'none' ? 'no repo' : repoMode === 'new' ? `new project ${repo}` : repo;
    if (repoWhy) tasks.addEvent(task.id, 'info', `${repoMode === 'new' ? 'no existing project fits' : repoMode === 'none' ? 'no repo needed' : `picked ${repo}`}: ${repoWhy}`, t);
    tasks.addEvent(task.id, 'info', `submitted: ${where}, class ${cls}${pin ? `, pinned to ${pin}${modelPin ? ` · ${modelPin}` : ''}` : ''}${mode !== 'ask' ? `, ${mode} mode` : ''}${tools.length ? `, with ${tools.join(', ')}` : ''}`, t);
    send(res, 200, task);
    return true;
  }
  if (m) {
    const id = Number(m[1]);
    const task = tasks.get(id);
    if (!task) { send(res, 404, { error: 'no such task' }); return true; }
    const action = m[2];
    if (req.method === 'GET' && !action) {
      const after = Number(url.searchParams.get('after') ?? 0);
      const approvals = store.db.prepare('SELECT * FROM approvals WHERE task_id=? ORDER BY id').all(id);
      send(res, 200, { task, events: tasks.events(id, after), approvals, messages: tasks.messages(id) });
      return true;
    }
    if (req.method !== 'POST') return false;
    if (action === 'retry') {
      if (ACTIVE.includes(task.status) || task.status === 'queued') { send(res, 409, { error: `task is ${task.status}` }); return true; }
      tasks.update(id, { status: 'queued', result: null, url: null }, t);
      tasks.addEvent(id, 'info', 'retry requested', t);
      send(res, 200, tasks.get(id));
      return true;
    }
    // A message to the session. While it runs: queued for the end of the agent's turn, or sent now (steers or
    // interrupts it). After it finished: a follow-up, which runs it again in the same session. side: a question
    // answered apart from the task.
    if (action === 'message') {
      const b = await json();
      const text = String(b.text ?? '').trim();
      if (!text) { send(res, 400, { error: 'empty message' }); return true; }
      const kind = asKind(b.how);
      const mode = b.mode && MODES.includes(b.mode) ? asMode(b.mode) : null;
      if (kind === 'side') { send(res, 200, { message: tasks.addMessage(id, 'side', text, t), task }); return true; }
      if (mode && mode !== task.mode) { tasks.update(id, { mode }, t); tasks.addEvent(id, 'info', `mode: ${task.mode} → ${mode}`, t); }
      const message = tasks.addMessage(id, kind, text, t);
      if (!ACTIVE.includes(task.status) && task.status !== 'queued') {
        tasks.update(id, { status: 'queued', result: null }, t);
        tasks.addEvent(id, 'status', 'queued', t);
      }
      send(res, 200, { message, task: tasks.get(id) });
      return true;
    }
    if (action === 'unqueue') {
      send(res, 200, { ok: tasks.dropMessage(Number((await json()).message), id) });
      return true;
    }
    if (action === 'mode') {
      const mode = asMode((await json()).mode);
      if (mode !== task.mode) { tasks.update(id, { mode }, t); tasks.addEvent(id, 'info', `mode: ${task.mode} → ${mode}`, t); }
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
      tasks.addEvent(id, 'info', 'cancelled from the dashboard', t);
      for (const a of store.db.prepare('SELECT id FROM approvals WHERE task_id=? AND decision IS NULL').all(id) as any[]) tasks.decide(a.id, 'deny', t);
      send(res, 200, tasks.get(id));
      return true;
    }
    if (action === 'events') {
      const b = await json();
      for (const e of (b.events ?? []).slice(0, 500)) tasks.addEvent(id, String(e.kind ?? 'info').slice(0, 16), String(e.text ?? ''), Number(e.at) || t);
      if (b.heartbeat && ACTIVE.includes(task.status)) tasks.update(id, { heartbeat: t }, t);
      // While the agent is in a turn its worker takes the user's messages here; otherwise they wait for the next run.
      const messages = b.accepting && ACTIVE.includes(task.status) ? tasks.takeMessages(id).map((x) => ({ id: x.id, kind: x.kind, text: x.text })) : [];
      send(res, 200, { cancelled: task.status === 'cancelled', mode: task.mode, messages });
      return true;
    }
    if (action === 'update') {
      const b = await json();
      if (task.status === 'cancelled') { send(res, 200, { cancelled: true }); return true; }
      const patch: any = {};
      for (const k of WORKER_PATCH) if (k in b) patch[k] = b[k];
      if (patch.status && !STATUSES.has(patch.status)) delete patch.status;
      tasks.update(id, { ...patch, heartbeat: t }, t);
      if (patch.status && patch.status !== task.status) tasks.addEvent(id, 'status', patch.status, t);
      if (FINAL.includes(patch.status) && !FINAL.includes(task.status)) costs.finish(id, vendorsUsed(id, patch.vendor ?? task.vendor), t);
      // Messages that arrived too late for this run are a follow-up: it goes straight back in the queue.
      if (FINAL.includes(patch.status) && tasks.waiting(id) > 0) {
        tasks.update(id, { status: 'queued' }, t);
        tasks.addEvent(id, 'status', 'queued', t);
      }
      send(res, 200, { ok: true });
      return true;
    }
    if (action === 'reroute') {
      const b = await json();
      const w = workerFresh(task.host ?? '') ?? { vendors: b.vendors ?? [] };
      const d = planFor(task, w, (b.exclude ?? []).map(String));
      if (d.pick) tasks.addEvent(id, 'route', `handoff to ${d.pick.vendor}/${d.pick.model}\n${d.reasons.join('\n')}`, t);
      send(res, 200, d);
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
    const v = String((await json()).vendor);
    if (!VENDORS.includes(v as Vendor)) { send(res, 400, { error: 'bad vendor' }); return true; }
    // A task hit this vendor's limit: treat it as red for an hour, or until a fresher reading says otherwise.
    store.addSnapshot({ vendor: v as Vendor, window: 'limit_hit', usedPct: 100, resetsAt: t + 3600, durationMins: 60, observedAt: t, source: 'task' });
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
function send(res: ServerResponse, code: number, body: any, type = 'application/json') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname;
  // Every write needs the token, and so does reading tasks and approvals (prompts, diffs, logs).
  const guarded = req.method === 'POST' || /^\/api\/(tasks|approvals|worker)/.test(p);
  if (guarded && TOKEN && req.headers['x-sb-token'] !== TOKEN) return send(res, 401, { error: 'bad token' });
  if (p.startsWith('/api/tasks') || p.startsWith('/api/approvals') || p.startsWith('/api/worker') || p === '/api/spend' || p.startsWith('/api/quota/s') || p === '/api/quota/mark-limited') {
    if (await handleTasks(req, res, p, url)) return;
  }

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && p === '/manifest.webmanifest') {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'manifest.webmanifest'), 'utf8'), 'application/manifest+json');
  }
  if (req.method === 'GET' && p === '/api/state') return send(res, 200, state());
  if (req.method === 'GET' && p === '/api/route') {
    const cfg = loadCfg();
    const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - store.spentThisMonth(now(), undefined, Object.keys(extras(cfg))));
    const text = url.searchParams.get('task') ?? '';
    return send(res, 200, { ...route({ text, cls: url.searchParams.get('class') ?? undefined }, verdicts(cfg), cfg, left), tools: pickTools('auto', text, connectors()) });
  }
  if (req.method === 'GET' && p.startsWith('/api/history/')) {
    const [, , , vendor, window] = p.split('/');
    return send(res, 200, store.history(vendor, window, now() - 8 * 86400));
  }
  if (req.method === 'GET' && p.startsWith('/api/raw/')) {
    return send(res, 200, store.getRaw(p.slice('/api/raw/'.length)) ?? null);
  }
  if (req.method === 'POST' && p === '/api/quota/claude') {
    const body = JSON.parse((await readBody(req)) || '{}');
    const host = String(req.headers['x-sb-host'] ?? 'unknown').slice(0, 64);
    const snaps = parseStatusline(body, now(), host);
    for (const s of snaps) store.addSnapshot(s);
    mark('claude', snaps.length > 0, `${plural(snaps.length)} from ${host}`);
    return send(res, 200, { stored: snaps.length });
  }
  if (req.method === 'POST' && p === '/api/refresh') {
    await Promise.allSettled([pollCodex(), pollAgy()]);
    return send(res, 200, { readers: status });
  }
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
    createServer((req, res) => handle(req, res).catch((e) => send(res, 500, { error: String(e?.message ?? e) })))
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
  setInterval(() => {
    for (const id of tasks.requeueStale(now())) console.log(`task ${id}: worker went quiet; held`);
    try { costs.settle(store.latest(), now()); } catch (e) { console.error('costs:', e); }
  }, 60000);
  if (head) setInterval(() => { const h = gitHead(); if (h && h !== head) { console.log(`HEAD moved to ${h.slice(0, 7)}; restarting`); codex.stop(); process.exit(0); } }, 60000);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { codex.stop(); process.exit(0); });
}

function existsCmd(cmd: string): boolean {
  for (const d of (process.env.PATH ?? '').split(':')) if (d && existsSync(join(d, cmd))) return true;
  return false;
}

main();
