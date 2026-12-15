// The door: the one way in from outside the tailnet, so the iPhone works with Tailscale off. It listens on a loopback
// port of its own (SB_GATE_PORT) that `tailscale funnel` puts on the internet at SB_GATE_URL; without both it is off.
//
// Nothing gets through without a signature from a key that a paired phone keeps in its Secure Enclave. The phone
// hands over the public half once, from inside the tailnet and with the shared token (POST /api/gate/devices). The
// shared token does nothing here. A signature covers the method, the path, the time, a one-time number and the body,
// so one that was seen can't be used again or for anything else. What lets an agent do more than its sandbox does
// also needs a second signature, from a key the phone only uses after Face ID or the passcode.
//
// A request that passes is handed to the daemon's own port, and only if the app has a use for it (ROUTES).
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createGzip } from 'node:zlib';
import { modeFor } from '../mode.ts';
import type { Ctx, Feature } from './index.ts';
import { push } from './push.ts';

// --- what may come through -------------------------------------------------------
const ROUTES: Record<string, RegExp> = {
  GET: new RegExp(`^/api/(?:${[
    'state', 'models', 'route', 'files', 'prompts', 'shares', 'memory', 'links', 'insight/usage', 'push/status',
    'tasks', 'tasks/guess', 'tasks/\\d+', 'tasks/\\d+/(?:diff|export|live)', 'uploads/\\d+', 'multi/suggest', 'multi/\\d+',
    'automations', 'automations/(?:schedules|chains|watchers)/\\d+(?:/history)?', 'accounts/signin/[\\w-]{36}',
  ].join('|')})$`),
  POST: new RegExp(`^/api/(?:${[
    'tasks', 'tasks/\\d+/(?:rename|pin|archive|delete|fork|retry|message|unqueue|hurry|mode|model|cancel|share)', 'uploads',
    'approvals/\\d+/decide', 'questions/\\d+/answer', 'prompts', 'prompts/\\d+/delete', 'refresh', 'settings/uncensored',
    'memory', 'memory/\\d+(?:/delete)?', 'shares/[\\w-]+/unshare', 'multi/\\d+/(?:use|go|discard|retry)', 'hold/\\d+/(?:finish|discard)',
    'devices', 'devices/remove', 'devices/activity', 'devices/activity/end', 'push/test',
    'automations/(?:schedules|templates|chains|watchers)', 'automations/chains/then', 'automations/(?:schedules|templates|chains|watchers)/\\d+(?:/\\w+)?',
    'accounts/signin', 'accounts/signin/[\\w-]{36}/(?:code|cancel)',
  ].join('|')})$`),
};
export const mayPass = (method: string, path: string) => !!ROUTES[method]?.test(path);

// --- what needs the user's face ---------------------------------------------------
const holds = (x: any, yes: (k: string, v: any) => boolean, deep = 0): boolean =>
  !!x && typeof x === 'object' && deep < 8 && Object.entries(x).some(([k, v]) => yes(k, v) || holds(v, yes, deep + 1));
// An automation left on the default mode goes by the rules in src/mode.ts. Tasks may be judged by a model as well, so
// there the daemon says it (x-sb-door, below).
const ruled = (x: any, deep = 0): boolean => !!x && typeof x === 'object' && deep < 8 && ((x.mode === 'smart' && typeof x.prompt === 'string' && modeFor(x.prompt).mode === 'bypass') || Object.values(x).some((v) => ruled(v, deep + 1)));
const saved = (row: any): any[] => Object.values(row ?? {}).map((v) => { try { return typeof v === 'string' && /^[[{]/.test(v) ? JSON.parse(v) : null; } catch { return null; } });
const unboxed = (x: any) => holds(x, (k, v) => k === 'mode' && v === 'bypass');

/** Why a request needs Face ID or the passcode, in the words the phone shows; null when it doesn't. These are the
 *  requests that let something run outside a sandbox. */
export function needsPresence(db: DatabaseSync, path: string, body: any): string | null {
  const one = (sql: string, id: string) => { try { return db.prepare(sql).get(Number(id)) as any; } catch { return undefined; } };
  if (/\/approvals\/\d+\/decide$/.test(path)) return body?.decision === 'allow' ? 'Allow what the agent asked for' : null;
  if (unboxed(body)) return 'Let an agent work without a sandbox';
  let m = /\/tasks\/(\d+)\/(message|retry|fork)$/.exec(path);
  if (m && one('SELECT mode FROM tasks WHERE id=?', m[1])?.mode === 'bypass') return 'Send work to an agent that has no sandbox';
  m = /\/questions\/(\d+)\/answer$/.exec(path);
  // Picking one of the agent's own options is no new instruction; typing one is.
  if (m && holds(body, (k, v) => (k === 'other' || k === 'text') && !!String(v ?? '').trim())
    && one('SELECT t.mode FROM questions q JOIN tasks t ON t.id=q.task_id WHERE q.id=?', m[1])?.mode === 'bypass') return 'Send work to an agent that has no sandbox';
  m = /\/automations\/(\w+)(?:\/(\w+))?(?:\/(\w+))?$/.exec(path);
  if (m) {
    const [, kind, id, what] = m;
    // A watcher's fix and a step after another one keep their sandbox unless bypass was picked by hand.
    const start = kind !== 'watchers' && id !== 'then';
    if (start && ruled(body)) return 'Let an agent work without a sandbox';
    // A watcher's command runs on a Mac as it is.
    if (holds(body, (k, v) => k === 'command' && !!String(v ?? '').trim())) return 'Save a command that runs on your Mac';
    if (kind === 'chains' && id === 'then' && one('SELECT mode FROM tasks WHERE id=?', String(body?.taskId))?.mode === 'bypass') return 'Send work to an agent that has no sandbox';
    // One saved to work without a sandbox: to start it, or to change what it does.
    if (['schedules', 'templates', 'chains', 'watchers'].includes(kind) && /^\d+$/.test(id ?? '') && [undefined, 'run', 'check', 'continue'].includes(what)) {
      const t = one(`SELECT * FROM auto_${kind} WHERE id=?`, id);
      if (t && (/"mode"\s*:\s*"bypass"/.test(JSON.stringify(t).replace(/\\"/g, '"')) || (start && ruled(saved(t))))) return 'Let an agent work without a sandbox';
    }
  }
  m = /\/multi\/(\d+)\/retry$/.exec(path);
  if (m && one('SELECT mode FROM tasks WHERE id=?', m[1])?.mode === 'bypass') return 'Let an agent work without a sandbox';
  if (path === '/api/accounts/signin') return 'Sign a Mac in to another account';
  return null;
}

// --- devices -----------------------------------------------------------------------
export interface Device { id: string; name: string; key: string; presence: string | null; push: string | null; created_at: number; seen_at: number | null; removed_at: number | null }

/** A P-256 public key (SPKI, base64) as the phone sends it; null for anything else. */
export function publicKey(b64: unknown): KeyObject | null {
  try {
    const k = createPublicKey({ key: Buffer.from(String(b64), 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? k : null;
  } catch { return null; }
}
const keyId = (k: KeyObject) => createHash('sha256').update(k.export({ format: 'der', type: 'spki' })).digest('base64url').slice(0, 32);

export class Devices {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS gate_devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL, presence TEXT, push TEXT, created_at INTEGER NOT NULL, seen_at INTEGER, removed_at INTEGER)');
  }
  get(id: string) { return this.db.prepare('SELECT * FROM gate_devices WHERE id=?').get(id) as unknown as Device | undefined; }
  list() { return this.db.prepare('SELECT * FROM gate_devices WHERE removed_at IS NULL ORDER BY created_at').all() as unknown as Device[]; }
  /** Takes a phone's public keys. A key that was removed stays out: that phone has to be set up again. */
  add(b: any, now: number): { device: Device; fresh: boolean } | { error: string; code: number } {
    const k = publicKey(b?.key), p = b?.presence == null ? null : publicKey(b.presence);
    if (!k || (b?.presence != null && !p)) return { error: 'key must be a P-256 public key', code: 400 };
    const id = keyId(k), was = this.get(id);
    if (was?.removed_at) return { error: 'this device was removed', code: 410 };
    const name = String(b.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'iPhone';
    this.db.prepare('INSERT INTO gate_devices (id, name, key, presence, created_at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, presence=excluded.presence')
      .run(id, name, String(b.key), p ? String(b.presence) : null, now);
    return { device: this.get(id)!, fresh: !was };
  }
  /** Shut out, and no more notifications either. */
  remove(id: string, now: number) {
    const d = this.get(id);
    if (!d || d.removed_at) return false;
    this.db.prepare('UPDATE gate_devices SET removed_at=?, push=NULL WHERE id=?').run(now, id);
    // A phone that made itself a new key keeps its notifications under that one.
    if (d.push && !this.db.prepare('SELECT 1 FROM gate_devices WHERE push=? AND removed_at IS NULL').get(d.push)) {
      try { this.db.prepare('DELETE FROM push_devices WHERE token=?').run(d.push); } catch {}
    }
    return true;
  }
  pushes(d: Device, token: unknown) { const t = String(token ?? '').toLowerCase(); if (/^[0-9a-f]{32,400}$/.test(t) && t !== d.push) this.db.prepare('UPDATE gate_devices SET push=? WHERE id=?').run(t, d.id); }
  saw(d: Device, now: number) { if (now - (d.seen_at ?? 0) > 60) this.db.prepare('UPDATE gate_devices SET seen_at=? WHERE id=?').run(now, d.id); }
}

// --- signatures ---------------------------------------------------------------------
export const WINDOW_S = 120;
/** What a signature is made over. */
export const signed = (o: { id: string; method: string; url: string; time: string; nonce: string; hash: string }) =>
  ['sb1', o.id, o.method, o.url, o.time, o.nonce, o.hash].join('\n');

const checks = (key: string, text: string, sig: string) => {
  const k = publicKey(key);
  if (!k || !/^[A-Za-z0-9+/]{80,110}={0,2}$/.test(sig)) return false;
  try { return verify('sha256', Buffer.from(text), k, Buffer.from(sig, 'base64')); } catch { return false; }
};

export interface GateOpts { port: number; token: string; now?: () => number; maxBody?: number; /** The Host the daemon is told, for links it writes. */ host?: string }

/** The door itself. `to` is the daemon's loopback port. */
export function gate(db: DatabaseSync, o: GateOpts): Server {
  const devices = new Devices(db), clock = o.now ?? (() => Date.now() / 1000), maxBody = o.maxBody ?? 26 * 1024 * 1024;
  const started = clock();
  const used = new Map<string, number>(); // one-time numbers, until their time is up
  const busy = new Map<string, number>();
  let swept = 0;

  // Whoever has no key learns nothing, not even that there is something here.
  const nothing = (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(404, { connection: 'close', 'content-length': 0 });
    res.end(() => req.destroy());
  };
  const say = (res: ServerResponse, code: number, body: any) => {
    if (res.headersSent) return void res.destroy();
    const b = Buffer.from(JSON.stringify(body));
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': b.length, ...(code >= 400 ? { connection: 'close' } : {}) });
    res.end(b);
  };
  const read = (req: IncomingMessage) => new Promise<Buffer | null>((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => { n += c.length; if (n > maxBody) { parts.length = 0; req.pause(); resolve(null); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
    req.on('close', () => reject(new Error('gone')));
  });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const h = (k: string) => String(req.headers[k] ?? '');
    const method = req.method ?? '', url = req.url ?? '', id = h('x-sb-device'), time = h('x-sb-time'), nonce = h('x-sb-nonce'), hash = h('x-sb-body');
    if (!/^[\w-]{32}$/.test(id) || !/^\d{9,12}$/.test(time) || !/^[\w-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(hash)) return nothing(req, res);
    const d = devices.get(id);
    if (!d) return nothing(req, res);
    const text = signed({ id, method, url, time, nonce, hash });
    if (!checks(d.key, text, h('x-sb-sig'))) return nothing(req, res);
    // From here on it is the phone itself.
    if (d.removed_at) return say(res, 410, { error: 'This device was removed from switchboard.', removed: true });
    const now = clock(), at = Number(time);
    // Numbers used before a restart are forgotten, so nothing signed before it counts either.
    if (Math.abs(now - at) > WINDOW_S || at < Math.floor(started)) return say(res, 425, { error: 'The clock on this device is off.', now });
    if (now - swept > 30) { swept = now; for (const [k, until] of used) if (until < now) used.delete(k); }
    const once = `${id} ${nonce}`;
    if (used.has(once)) return nothing(req, res);
    used.set(once, at + WINDOW_S + 5);

    const path = url.split('?')[0];
    if (url.includes('#') || !/^\/[\w/-]+$/.test(path) || path.includes('//') || !mayPass(method, path)) return say(res, 403, { error: 'This only works on the Mac or with Tailscale on.' });
    if ((busy.get(id) ?? 0) >= 40) return say(res, 429, { error: 'Too many requests at once.' });
    busy.set(id, (busy.get(id) ?? 0) + 1);
    res.on('close', () => busy.set(id, (busy.get(id) ?? 1) - 1));

    const body = await read(req);
    if (!body) return say(res, 413, { error: 'that file is too large (25 MB at most)' });
    if (createHash('sha256').update(body).digest('hex') !== hash) return say(res, 400, { error: 'The request was changed on the way.' });
    devices.saw(d, Math.floor(now));

    let proven = false;
    if (method === 'POST' && path !== '/api/uploads') {
      let j: any = {};
      try { j = body.length ? JSON.parse(body.toString('utf8')) : {}; } catch { return say(res, 400, { error: 'bad json' }); }
      if (path === '/api/devices') devices.pushes(d, j?.token);
      const why = needsPresence(db, path, j);
      if (why && !d.presence) return say(res, 403, { error: 'Set a passcode on this phone first, or do this on the Mac.' });
      // Sent along unasked, it still has to be right: the daemon takes it as proof for a mode it picks itself.
      proven = !!d.presence && !!h('x-sb-presence') && checks(d.presence, text, h('x-sb-presence'));
      if (why && !proven) return say(res, 403, { error: 'This needs Face ID or your passcode.', presence: why });
    }

    const up = request({ host: '127.0.0.1', port: o.port, method, path: url, headers: {
      host: o.host ?? `127.0.0.1:${o.port}`, 'x-sb-token': o.token, 'x-forwarded-for': `door:${id.slice(0, 8)}`, 'x-sb-door': proven ? 'face' : 'no-face', 'content-length': body.length,
      ...(req.headers['content-type'] ? { 'content-type': req.headers['content-type'] } : {}),
    } }, (r) => {
      const out: Record<string, string | string[]> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      for (const k of ['content-type', 'content-length', 'content-disposition', 'cache-control']) if (r.headers[k]) out[k] = r.headers[k]!;
      // The app asks every few seconds, often on a phone plan: JSON goes out packed.
      const zip = /\bgzip\b/.test(h('accept-encoding')) && /json|^text\//.test(String(out['content-type'] ?? '')) && Number(out['content-length'] ?? 1e9) > 1000;
      if (zip) { delete out['content-length']; out['content-encoding'] = 'gzip'; }
      res.writeHead(r.statusCode ?? 502, out);
      r.on('error', () => res.destroy());
      if (zip) r.pipe(createGzip({ level: 5 })).on('error', () => res.destroy()).pipe(res); else r.pipe(res);
    });
    up.on('error', () => { if (!res.destroyed) say(res, 502, { error: 'Switchboard is restarting. Try again in a moment.' }); });
    res.on('close', () => up.destroy());
    up.end(body);
  };

  const s = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 600_000, keepAliveTimeout: 30_000 },
    (req, res) => { handle(req, res).catch(() => { if (!res.destroyed) res.destroy(); }); });
  s.maxConnections = 200;
  s.on('clientError', (_e, sock) => sock.destroy());
  return s;
}

// --- in the daemon --------------------------------------------------------------------
const cfg = () => ({ port: Number(process.env.SB_GATE_PORT) || 0, url: String(process.env.SB_GATE_URL ?? '').replace(/\/+$/, '') });
const bad = (m: string) => Object.assign(new Error(m), { code: 400 });

export const gateFeature: Feature = {
  name: 'gate',
  init(ctx: Ctx) {
    new Devices(ctx.db);
    const { port, url } = cfg(), token = process.env.SB_TOKEN ?? '', to = Number(process.env.SB_PORT ?? 7788);
    if (!port || !/^https:\/\//.test(url) || !token) { console.log('door: off'); return; }
    const host = (process.env.SB_HOSTS ?? '').split(',').map((x) => x.trim()).find((x) => x && !x.startsWith('127.'));
    gate(ctx.db, { port: to, token, host: host ? `${host}:${to}` : undefined })
      .listen(port, '127.0.0.1', () => console.log(`door: on at ${url}`))
      .on('error', (e) => console.error(`door: ${e.message}`));
  },
  async handle(ctx, req, res, url) {
    const p = url.pathname;
    if (p !== '/api/gate' && !p.startsWith('/api/gate/')) return false;
    const devices = new Devices(ctx.db), on = !!cfg().port && !!cfg().url;
    if (req.method === 'GET' && p === '/api/gate') {
      ctx.send(res, 200, { on, url: on ? cfg().url : null, devices: devices.list().map((d) => ({ id: d.id, name: d.name, createdAt: d.created_at, seenAt: d.seen_at, presence: !!d.presence })) });
      return true;
    }
    if (req.method !== 'POST') return false;
    if (p === '/api/gate/devices') {
      if (!on) { ctx.send(res, 200, { on: false }); return true; }
      const r = devices.add(await ctx.json(req), ctx.now());
      if ('error' in r) { if (r.code === 400) throw bad(r.error); ctx.send(res, r.code, { error: r.error, removed: true }); return true; }
      // Said out loud, so a phone that isn't the user's doesn't go unseen.
      if (r.fresh) push(ctx, { title: 'Switchboard', body: `${r.device.name} can now reach Switchboard without Tailscale. Not yours? Remove it in Settings on your Mac.`, collapse: `door-${r.device.id}` }).catch(() => {});
      ctx.send(res, 200, { on: true, id: r.device.id, url: cfg().url });
      return true;
    }
    const m = /^\/api\/gate\/devices\/([\w-]{32})\/remove$/.exec(p);
    if (m) { ctx.send(res, 200, { ok: devices.remove(m[1], ctx.now()) }); return true; }
    return false;
  },
};
