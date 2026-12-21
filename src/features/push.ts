// Apple push from the daemon, with no dependencies: notifications go straight to Apple (APNs over HTTP/2) signed
// with the team's .p8 key. It also keeps the list of devices to push to, pushes Live Activity updates for a task,
// and serves /sw.js for the installable dashboard. Off, and saying so, until the key is in the data folder.
import { connect, constants, type ClientHttp2Session } from 'node:http2';
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Ctx, Feature } from './index.ts';
import { ACTIVE, FINAL, type Task } from '../tasks.ts';

export const TEAM_ID = '964VY7RPK4';
export const BUNDLE_ID = 'com.mhan.switchboard';
const HOSTS = { development: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' } as const;
export type Env = keyof typeof HOSTS;

export interface ApnsConfig { key: string; keyId: string; teamId: string; bundleId: string }
/** What a notification says. `category` picks the buttons the phone shows; `data` rides along for the app. */
export interface Note { title: string; body: string; subtitle?: string; taskId?: number; category?: string; data?: Record<string, unknown>; collapse?: string; ttl?: number; badge?: number }
export interface Sent { status: number; reason: string }
/** Hands one request to Apple. Swapped out in tests. */
export type Transport = (origin: string, path: string, headers: Record<string, string>, body: string) => Promise<Sent>;

// --- configuration -------------------------------------------------------------
/**
 * The key and its ids: `apns.p8` plus `apns.json` ({ keyId, teamId?, bundleId? }) in the data folder, or the file
 * as Apple names it (`AuthKey_<KEYID>.p8`), or SB_APNS_KEY (a path), SB_APNS_KEY_ID, SB_APNS_TEAM_ID and
 * SB_APNS_BUNDLE_ID. `why` says what is missing when there is no config.
 */
export function loadConfig(dir: string, env: Record<string, string | undefined> = process.env): { config: ApnsConfig | null; why: string } {
  let json: any = {};
  const jf = join(dir, 'apns.json');
  if (existsSync(jf)) { try { json = JSON.parse(readFileSync(jf, 'utf8')); } catch { return { config: null, why: 'apns.json is not valid JSON' }; } }
  let file = env.SB_APNS_KEY || join(dir, 'apns.p8');
  let keyId = String(env.SB_APNS_KEY_ID || json.keyId || '').trim();
  if (!existsSync(file)) {
    let named: string | undefined;
    try { named = readdirSync(dir).find((f) => /^AuthKey_[A-Z0-9]{10}\.p8$/.test(f)); } catch {}
    if (!named) return { config: null, why: `no Apple push key yet: put it at ${join(dir, 'apns.p8')}` };
    file = join(dir, named);
    keyId ||= named.slice(8, 18);
  }
  if (!keyId) keyId = (/AuthKey_([A-Z0-9]{10})\.p8$/.exec(file) ?? [])[1] ?? '';
  if (!/^[A-Z0-9]{10}$/.test(keyId)) return { config: null, why: `the key is there but its Key ID is not: put {"keyId": "..."} in ${jf}` };
  let key: string;
  try { key = readFileSync(file, 'utf8'); createPrivateKey(key); } catch { return { config: null, why: `${file} is not a .p8 key Apple issued` }; }
  return { config: { key, keyId, teamId: String(env.SB_APNS_TEAM_ID || json.teamId || TEAM_ID), bundleId: String(env.SB_APNS_BUNDLE_ID || json.bundleId || BUNDLE_ID) }, why: '' };
}

// --- the provider token ----------------------------------------------------------
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** The ES256 token Apple asks for: header { alg, kid }, claims { iss: team, iat }, signature r||s. */
export function makeJwt(c: { key: string | KeyObject; keyId: string; teamId: string }, iat: number): string {
  const head = `${b64({ alg: 'ES256', kid: c.keyId })}.${b64({ iss: c.teamId, iat })}`;
  const key = typeof c.key === 'string' ? createPrivateKey(c.key) : c.key;
  return `${head}.${sign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** Apple wants one token reused for up to an hour and refuses new ones made more often than every 20 minutes. */
export class JwtCache {
  private made: { token: string; at: number; id: string } | null = null;
  maxAge = 50 * 60;
  get(c: ApnsConfig, now: number): string {
    const id = `${c.teamId}/${c.keyId}/${c.key}`;
    if (!this.made || this.made.id !== id || now - this.made.at >= this.maxAge || now < this.made.at) this.made = { token: makeJwt(c, now), at: now, id };
    return this.made.token;
  }
  drop() { this.made = null; }
}

// --- what a push carries ------------------------------------------------------------
const clip = (s: string, n: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
export const titleOf = (t: Task) => clip(t.title ?? t.autoTitle ?? t.prompt.split('\n')[0], 80) || `Task ${t.id}`;
const VENDOR: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };

/** The statuses worth a notification, in plain words. Stopping a task yourself is not one of them. */
export const OUTCOME: Record<string, string> = {
  merged: 'Merged', deployed: 'Merged and deployed', deploy_failed: 'Merged, but the deploy failed', pr_open: 'Opened a pull request',
  done_local: 'Done, not pushed', answered: 'Answered', no_changes: 'Finished with no changes', failed: 'Failed', held: 'On hold: needs you',
};
const WHY = new Set(['failed', 'held', 'deploy_failed']);

/** The notification for a task that just reached `task.status`; null for a status nobody needs to hear about. */
export function statusNote(task: Task): Note | null {
  const say = OUTCOME[task.status];
  if (!say) return null;
  const first = clip((task.result ?? '').split('\n')[0], 110);
  // An answer is its own news; a failure says why; anything else says where.
  const body = task.status === 'answered' && first ? first : WHY.has(task.status) && first ? `${say}. ${first}` : task.repo ? `${say} · ${task.repo}` : say;
  return { title: titleOf(task), body, taskId: task.id, data: { status: task.status }, ttl: 86400 };
}

/** An agent is waiting for a yes or no. The approval's id lets the phone answer from the notification. */
export function approvalNote(a: { id: number; taskId: number; summary: string }, task: Task): Note {
  return { title: `${VENDOR[task.vendor ?? ''] ?? 'An agent'} needs your OK`, subtitle: titleOf(task), body: clip(a.summary, 180) || 'Open Switchboard to answer.',
    taskId: a.taskId, category: 'APPROVAL', data: { approval: a.id }, ttl: 1800 };
}

export function alertPayload(n: Note): Record<string, any> {
  const alert: Record<string, string> = { title: clip(n.title, 120), body: clip(n.body, 240) };
  if (n.subtitle) alert.subtitle = clip(n.subtitle, 120);
  const aps: Record<string, any> = { alert, sound: 'default' };
  if (n.category) aps.category = n.category;
  if (n.taskId != null) aps['thread-id'] = `task-${n.taskId}`;
  if (n.badge != null) aps.badge = n.badge;
  return { ...(n.data ?? {}), ...(n.taskId != null ? { task: n.taskId } : {}), aps };
}

export function alertHeaders(c: { bundleId: string }, n: Note, now: number): Record<string, string> {
  const h: Record<string, string> = { 'apns-topic': c.bundleId, 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-expiration': String(now + (n.ttl ?? 3600)) };
  const collapse = n.collapse ?? (n.taskId != null ? `task-${n.taskId}` : '');
  if (collapse) h['apns-collapse-id'] = collapse.slice(0, 64);
  return h;
}

const DOING: Record<string, string> = { queued: 'Waiting for a free agent', running: 'Working', testing: 'Running the tests', reviewing: 'Getting a second opinion', merging: 'Merging', deploying: 'Deploying', cancelled: 'Stopped' };
/** One plain line about what the task is doing now: the to-do it is on while it works, else what its status means. */
export function stepOf(task: Task, todos: { text: string; status: string }[] | null): string {
  if (task.status === 'running') { const now = todos?.find((t) => t.status === 'in_progress'); if (now?.text) return clip(now.text, 80); }
  return DOING[task.status] ?? OUTCOME[task.status] ?? task.status;
}

export interface ActivityState { status: string; title: string; step: string; startedAt: number; updatedAt: number }
export const activityState = (task: Task, step: string): ActivityState => ({ status: task.status, title: titleOf(task), step, startedAt: task.createdAt, updatedAt: task.updatedAt });

/** A Live Activity push: `update` while the task runs, `end` when it is over (the phone keeps it a few minutes more). */
export function activityPayload(state: ActivityState, event: 'update' | 'end', now: number): Record<string, any> {
  const aps: Record<string, any> = { timestamp: now, event, 'content-state': state };
  if (event === 'end') aps['dismissal-date'] = now + 15 * 60;
  return { aps };
}

export function activityHeaders(c: { bundleId: string }, event: 'update' | 'end', now: number, quiet = false): Record<string, string> {
  return { 'apns-topic': `${c.bundleId}.push-type.liveactivity`, 'apns-push-type': 'liveactivity', 'apns-priority': quiet ? '5' : '10', 'apns-expiration': String(now + (event === 'end' ? 3600 : 600)) };
}

/** A task that is over for now: finished, failed or held, with nothing queued that would start it again. */
export const settled = (task: Task, waiting: number) => (FINAL.includes(task.status) || task.status === 'held') && waiting === 0;

// --- the connection to Apple ---------------------------------------------------------
const sessions = new Map<string, ClientHttp2Session>();
function session(origin: string): ClientHttp2Session {
  const have = sessions.get(origin);
  if (have && !have.closed && !have.destroyed) return have;
  const s = connect(origin);
  const drop = () => { if (sessions.get(origin) === s) sessions.delete(origin); };
  s.on('error', drop); s.on('close', drop); s.on('goaway', drop);
  s.setTimeout(55 * 60 * 1000, () => s.close());
  s.unref(); // an idle connection never keeps the daemon (or a test) alive
  sessions.set(origin, s);
  return s;
}

const http2Send: Transport = (origin, path, headers, body) => new Promise((resolve, reject) => {
  let s: ClientHttp2Session;
  try { s = session(origin); } catch (e) { return reject(e); }
  const req = s.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json', ...headers });
  let status = 0, text = '';
  req.setEncoding('utf8');
  req.setTimeout(15000, () => req.close(constants.NGHTTP2_CANCEL));
  req.on('response', (h) => { status = Number(h[':status']); });
  req.on('data', (d) => { text += d; });
  req.on('end', () => { let reason = ''; try { reason = JSON.parse(text).reason ?? ''; } catch {} resolve({ status, reason }); });
  req.on('error', (e) => { if (sessions.get(origin) === s) sessions.delete(origin); reject(e); });
  req.on('close', () => { if (!status) reject(new Error('Apple did not answer')); });
  req.end(body);
});

let transport: Transport = http2Send;
/** Tests point the feature at a stand-in for Apple. */
export function setTransport(t: Transport | null) { transport = t ?? http2Send; }
export function closeSessions() { for (const s of sessions.values()) s.close(); sessions.clear(); }

// --- state ---------------------------------------------------------------------------
const jwt = new JwtCache();
let cached: { at: number; config: ApnsConfig | null; why: string } | null = null;
let lastError: string | null = null, lastErrorAt = 0, lastSentAt = 0;

/** The config, re-read at most every 20 s so a key dropped into the folder works without a restart. */
function config(ctx: Ctx) {
  if (!cached || Math.abs(ctx.now() - cached.at) >= 20) cached = { at: ctx.now(), ...loadConfig(ctx.data) };
  return cached;
}
const origin = (env: Env) => process.env.SB_APNS_HOST || HOSTS[env];
const other = (env: Env): Env => (env === 'production' ? 'development' : 'production');
const fail = (ctx: Ctx, text: string) => { lastError = text; lastErrorAt = ctx.now(); console.error(`push: ${text}`); };

/**
 * One push to one token. 'gone' means Apple no longer knows the token (the app was removed, or the token is bad):
 * the caller forgets it. A token Apple calls bad is tried once on the other host first, since a build signed for
 * development and one from TestFlight register with different hosts; `env` in the answer is the host that took it.
 */
async function deliver(ctx: Ctx, c: ApnsConfig, token: string, env: Env, headers: Record<string, string>, payload: unknown): Promise<{ result: 'ok' | 'gone' | 'error'; env: Env }> {
  const body = JSON.stringify(payload);
  const once = (e: Env) => transport(origin(e), `/3/device/${token}`, { authorization: `bearer ${jwt.get(c, ctx.now())}`, ...headers }, body);
  try {
    let r = await once(env);
    if (r.status === 403 && r.reason === 'ExpiredProviderToken') { jwt.drop(); r = await once(env); }
    if (r.status === 400 && r.reason === 'BadDeviceToken' && origin(other(env)) !== origin(env)) {
      const r2 = await once(other(env)).catch(() => r);
      if (r2.status === 200) { lastSentAt = ctx.now(); lastError = null; return { result: 'ok', env: other(env) }; }
    }
    if (r.status === 200) { lastSentAt = ctx.now(); lastError = null; return { result: 'ok', env }; }
    if (r.status === 410 || (r.status === 400 && (r.reason === 'BadDeviceToken' || r.reason === 'DeviceTokenNotForTopic'))) return { result: 'gone', env };
    if (r.status === 403) jwt.drop();
    fail(ctx, r.status === 403 ? `Apple refused the key (${r.reason || 403}): check the Key ID and Team ID in apns.json` : `Apple answered ${r.status}${r.reason ? ` ${r.reason}` : ''}`);
  } catch (e: any) {
    fail(ctx, `could not reach Apple: ${e?.message ?? e}`);
  }
  return { result: 'error', env };
}

// --- devices -------------------------------------------------------------------------
interface Device { token: string; platform: string; env: Env; name: string | null; createdAt: number; seenAt: number }
const TOKEN = /^[0-9a-f]{32,400}$/;
const cleanToken = (t: unknown) => { const s = String(t ?? '').trim().toLowerCase(); return TOKEN.test(s) ? s : ''; };
const asEnv = (e: unknown): Env | null => (e === 'development' || e === 'production' ? e : null);
const short = (t: string) => `${t.slice(0, 6)}…${t.slice(-4)}`;
const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });
const readJson = (ctx: Ctx, req: IncomingMessage) => ctx.json(req).catch(() => { throw bad('the request body is not JSON'); });

function devices(ctx: Ctx): Device[] {
  return (ctx.db.prepare('SELECT * FROM push_devices ORDER BY seen_at DESC').all() as any[])
    .map((r) => ({ token: r.token, platform: r.platform, env: r.env, name: r.name ?? null, createdAt: r.created_at, seenAt: r.seen_at }));
}
const forget = (ctx: Ctx, token: string) => ctx.db.prepare('DELETE FROM push_devices WHERE token=?').run(token);

function needsCount(ctx: Ctx): number {
  let pendingQuestions = 0;
  try { pendingQuestions = Number((ctx.db.prepare("SELECT COUNT(*) AS n FROM questions WHERE state='pending'").get() as any)?.n ?? 0); } catch {}
  return ctx.tasks.pendingApprovals().length + pendingQuestions;
}

/** Send a notification to every registered device (or just `only`). Resolves to how many Apple took. */
export async function push(ctx: Ctx, n: Note, only?: string): Promise<{ sent: number; failed: number }> {
  const c = config(ctx).config;
  const out = { sent: 0, failed: 0 };
  if (!c) return out;
  const payload = alertPayload(n.badge === undefined ? { ...n, badge: needsCount(ctx) } : n);
  await Promise.all(devices(ctx).filter((d) => !only || d.token === only).map(async (d) => {
    const r = await deliver(ctx, c, d.token, d.env, alertHeaders(c, n, ctx.now()), payload);
    if (r.result === 'ok') { out.sent++; if (r.env !== d.env) ctx.db.prepare('UPDATE push_devices SET env=? WHERE token=?').run(r.env, d.token); }
    else { out.failed++; if (r.result === 'gone') forget(ctx, d.token); }
  }));
  return out;
}

// --- Live Activities -----------------------------------------------------------------
interface Activity { taskId: number; token: string; env: Env | null; step: string | null }
const activities = (ctx: Ctx, taskId?: number): Activity[] =>
  (ctx.db.prepare(`SELECT * FROM push_activities${taskId != null ? ' WHERE task_id=?' : ''}`).all(...(taskId != null ? [taskId] : [])) as any[])
    .map((r) => ({ taskId: r.task_id, token: r.token, env: asEnv(r.env), step: r.step ?? null }));

/** Bring a task's Live Activities up to date, or end them. `quiet` is for a step that changed with no new status. */
async function pushActivity(ctx: Ctx, task: Task, event: 'update' | 'end', opts: { quiet?: boolean; step?: string } = {}) {
  const rows = activities(ctx, task.id);
  if (!rows.length) return 0;
  const c = config(ctx).config;
  const drop = (token: string) => ctx.db.prepare('DELETE FROM push_activities WHERE task_id=? AND token=?').run(task.id, token);
  if (!c) { if (event === 'end') for (const a of rows) drop(a.token); return 0; }
  const step = opts.step ?? stepOf(task, ctx.tasks.todos(task.id));
  const payload = activityPayload(activityState(task, step), event, ctx.now());
  // A token registered without saying which host it belongs to goes where the newest iPhone's does.
  const fallback = devices(ctx).find((d) => d.platform === 'ios')?.env ?? 'production';
  let sent = 0;
  await Promise.all(rows.map(async (a) => {
    const r = await deliver(ctx, c, a.token, a.env ?? fallback, activityHeaders(c, event, ctx.now(), opts.quiet), payload);
    if (r.result === 'ok') sent++;
    if (event === 'end' || r.result === 'gone') drop(a.token);
    else if (r.result === 'ok') ctx.db.prepare('UPDATE push_activities SET env=?, step=? WHERE task_id=? AND token=?').run(r.env, step, task.id, a.token);
  }));
  return sent;
}

// --- what gets pushed ------------------------------------------------------------------
const seen = (ctx: Ctx, id: number) => (ctx.db.prepare('SELECT status FROM push_seen WHERE task_id=?').get(id) as any)?.status as string | undefined;
const mark = (ctx: Ctx, t: Task) => ctx.db.prepare('INSERT INTO push_seen (task_id, status, at) VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET status=excluded.status, at=excluded.at').run(t.id, t.status, ctx.now());

/** A task is in a status this feature has not acted on yet: notify if it is an outcome, and move its Live Activity. */
function observe(ctx: Ctx, task: Task): Promise<unknown> | void {
  if (seen(ctx, task.id) === task.status) return;
  mark(ctx, task);
  const over = settled(task, ctx.tasks.waiting(task.id));
  const note = over ? statusNote(task) : null;
  return Promise.all([note ? push(ctx, note) : null, pushActivity(ctx, task, over ? 'end' : 'update')]);
}

function status(ctx: Ctx) {
  const c = config(ctx);
  return { configured: !!c.config, why: c.why || null, devices: devices(ctx).length, activities: activities(ctx).length, lastError, lastErrorAt: lastErrorAt || null, lastSentAt: lastSentAt || null,
    keyId: c.config?.keyId ?? null, teamId: c.config?.teamId ?? TEAM_ID, bundleId: c.config?.bundleId ?? BUNDLE_ID };
}

export const pushFeature: Feature = {
  name: 'push',

  init(ctx) {
    ctx.db.exec(`
      CREATE TABLE IF NOT EXISTS push_devices (token TEXT PRIMARY KEY, platform TEXT NOT NULL, env TEXT NOT NULL, name TEXT, created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS push_activities (task_id INTEGER NOT NULL, token TEXT NOT NULL, env TEXT, at INTEGER NOT NULL, step TEXT, PRIMARY KEY (task_id, token));
      CREATE TABLE IF NOT EXISTS push_seen (task_id INTEGER PRIMARY KEY, status TEXT NOT NULL, at INTEGER NOT NULL);`);
    // Whatever state tasks were in before this start is old news.
    for (const t of ctx.tasks.list(300)) if (seen(ctx, t.id) === undefined) mark(ctx, t);
    cached = null;
    const c = config(ctx);
    console.log(c.config ? `push: on (key ${c.config.keyId}, ${devices(ctx).length} device${devices(ctx).length === 1 ? '' : 's'})` : `push: off, ${c.why}`);
  },

  open: (method, path) => method === 'GET' && path === '/sw.js',

  async handle(ctx, req, res, url) {
    const p = url.pathname, get = req.method === 'GET', post = req.method === 'POST';
    // The dashboard's service worker has to come from the root for its scope to be the whole site.
    if (get && p === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(readFileSync(join(ctx.root, 'web', 'sw.js')));
      return true;
    }
    if (get && p === '/api/push/status') { ctx.send(res, 200, status(ctx)); return true; }
    if (get && p === '/api/devices') {
      ctx.send(res, 200, { devices: devices(ctx).map((d) => ({ ...d, token: short(d.token) })), configured: !!config(ctx).config });
      return true;
    }
    if (!post) return false;
    if (p === '/api/devices') {
      const b = await readJson(ctx, req);
      const token = cleanToken(b.token), env = asEnv(b.env);
      if (!token) throw bad('token must be the device token in hex');
      if (b.platform !== 'ios' && b.platform !== 'macos') throw bad('platform must be ios or macos');
      if (!env) throw bad('env must be development or production');
      const name = b.name == null ? null : clip(String(b.name), 60) || null;
      ctx.db.prepare(`INSERT INTO push_devices (token, platform, env, name, created_at, seen_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT(token) DO UPDATE SET platform=excluded.platform, env=excluded.env, name=COALESCE(excluded.name, name), seen_at=excluded.seen_at`)
        .run(token, b.platform, env, name, ctx.now(), ctx.now());
      const c = config(ctx);
      ctx.send(res, 200, { ok: true, configured: !!c.config, why: c.why || null, device: { token: short(token), platform: b.platform, env, name } });
      return true;
    }
    if (p === '/api/devices/remove') {
      const token = cleanToken((await readJson(ctx, req)).token);
      ctx.send(res, 200, { ok: !!token && Number(forget(ctx, token).changes) > 0 });
      return true;
    }
    if (p === '/api/devices/activity') {
      const b = await readJson(ctx, req);
      const token = cleanToken(b.token), task = ctx.tasks.get(Number(b.taskId));
      if (!token) throw bad('token must be the Live Activity push token in hex');
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      ctx.db.prepare('INSERT INTO push_activities (task_id, token, env, at, step) VALUES (?,?,?,?,?) ON CONFLICT(task_id, token) DO UPDATE SET env=COALESCE(excluded.env, env), at=excluded.at')
        .run(task.id, token, asEnv(b.env), ctx.now(), stepOf(task, ctx.tasks.todos(task.id)));
      // Registered after the task was already over: end it now, nothing else ever would.
      const over = settled(task, ctx.tasks.waiting(task.id));
      if (over) await pushActivity(ctx, task, 'end');
      ctx.send(res, 200, { ok: true, configured: !!config(ctx).config, ended: over });
      return true;
    }
    if (p === '/api/devices/activity/end') {
      const b = await readJson(ctx, req);
      const task = ctx.tasks.get(Number(b.taskId));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      const n = activities(ctx, task.id).length;
      const sent = await pushActivity(ctx, task, 'end');
      ctx.send(res, 200, { ok: true, ended: n, sent });
      return true;
    }
    if (p === '/api/push/test') {
      const b = await readJson(ctx, req);
      const c = config(ctx);
      if (!c.config) { ctx.send(res, 409, { error: `Push is not set up on the server: ${c.why}.` }); return true; }
      const only = b.token == null ? undefined : cleanToken(b.token);
      const to = devices(ctx).filter((d) => only === undefined || d.token === only);
      if (!to.length) { ctx.send(res, 409, { error: only === undefined ? 'No device has registered for push yet.' : 'This device is not registered for push.' }); return true; }
      const r = await push(ctx, { title: 'Switchboard', body: 'Push works on this device.', collapse: 'test', data: { test: true }, ttl: 300 }, only);
      ctx.send(res, r.sent ? 200 : 502, r.sent ? { ok: true, ...r } : { error: lastError ?? 'Apple no longer knows this device; open the app again to register it.', ...r });
      return true;
    }
    return false;
  },

  onStatus(ctx, task, from) {
    // A task that was just queued is nothing to act on: remember it and wait.
    if (from === '') { mark(ctx, task); return; }
    return observe(ctx, task) as any;
  },

  onApproval(ctx, approval, task) {
    if (task.status === 'cancelled') return;
    return Promise.all([push(ctx, approvalNote(approval, task)), pushActivity(ctx, task, 'update', { step: 'Needs your OK' })]) as any;
  },

  async tick(ctx) {
    const now = ctx.now();
    // The daemon holds a task itself when its worker goes quiet, without telling features: catch those here.
    for (const t of ctx.tasks.list(100)) if (now - t.updatedAt < 900 && seen(ctx, t.id) !== t.status) await observe(ctx, t);
    // A running task's Live Activity follows the to-do it is on.
    for (const a of activities(ctx)) {
      const t = ctx.tasks.get(a.taskId);
      if (!t || now - t.updatedAt > 12 * 3600) { ctx.db.prepare('DELETE FROM push_activities WHERE task_id=?').run(a.taskId); continue; }
      if (!ACTIVE.includes(t.status)) continue;
      const step = stepOf(t, ctx.tasks.todos(t.id));
      if (a.step !== step) await pushActivity(ctx, t, 'update', { quiet: true });
    }
    ctx.db.prepare('DELETE FROM push_devices WHERE seen_at < ?').run(now - 120 * 86400);
    ctx.db.prepare('DELETE FROM push_seen WHERE at < ?').run(now - 30 * 86400);
  },
};
