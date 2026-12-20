// devices: per-device worker configuration (role, label, aliases, limits, pause, home/always-on), multi-server
// helpers, and short-lived single-use join codes to onboard new worker machines (Mac, Linux server/desktop, WSL,
// Windows) or client devices (iPhone, iPad, Mac, Android/Windows/Linux browsers) in one step.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { Ctx, Feature } from './index.ts';
import { Devices as GateDevices } from './gate.ts';
import { privateAddress } from '../logins.ts';
import type { WorkerRole } from '../machine.ts';

export type RoleSetting = 'auto' | WorkerRole;

export interface WorkerConfig {
  host: string;
  label: string | null;
  role: RoleSetting;
  aliases: string[];
  maxRunning: number | null;
  maxLoad: number | null;
  minFreeMem: number | null;
  paused: boolean;
  home: boolean;
  alwaysOn: boolean;
  updatedAt: number;
}

const HOST_RE = /^[\w.-]{1,64}$/;
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const CODE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,31}$/;

const bad = (m: string) => Object.assign(new Error(m), { code: 400 });
const safeList = (s: any): string[] => { try { const j = JSON.parse(s ?? '[]'); return Array.isArray(j) ? j.map(String) : []; } catch { return []; } };

const toCfg = (r: any): WorkerConfig => ({
  host: r.host,
  label: r.label ?? null,
  role: r.role === 'server' || r.role === 'personal' ? r.role : 'auto',
  aliases: safeList(r.aliases),
  maxRunning: r.max_running == null ? null : Number(r.max_running),
  maxLoad: r.max_load == null ? null : Number(r.max_load),
  minFreeMem: r.min_free_mem == null ? null : Number(r.min_free_mem),
  paused: !!r.paused,
  home: !!r.home,
  alwaysOn: !!r.always_on,
  updatedAt: Number(r.updated_at ?? 0),
});

export class WorkerConfigs {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS worker_config (
      host TEXT PRIMARY KEY,
      label TEXT,
      role TEXT NOT NULL DEFAULT 'auto',
      aliases TEXT NOT NULL DEFAULT '[]',
      max_running INTEGER,
      max_load REAL,
      min_free_mem INTEGER,
      paused INTEGER NOT NULL DEFAULT 0,
      home INTEGER NOT NULL DEFAULT 0,
      always_on INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`);
  }

  get(host: string): WorkerConfig | undefined {
    const r = this.db.prepare('SELECT * FROM worker_config WHERE host=?').get(host);
    return r ? toCfg(r) : undefined;
  }

  all(): Map<string, WorkerConfig> {
    const out = new Map<string, WorkerConfig>();
    for (const r of this.db.prepare('SELECT * FROM worker_config').all() as any[]) out.set(r.host, toCfg(r));
    return out;
  }

  set(host: string, patch: Record<string, any>, now: number): WorkerConfig {
    if (!HOST_RE.test(host)) throw bad('bad host name');
    const cur: WorkerConfig = this.get(host) ?? {
      host, label: null, role: 'auto', aliases: [], maxRunning: null, maxLoad: null, minFreeMem: null,
      paused: false, home: false, alwaysOn: false, updatedAt: now,
    };
    const next: WorkerConfig = { ...cur, updatedAt: now };
    if ('label' in patch) {
      const l = String(patch.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
      next.label = l || null;
    }
    if ('role' in patch) {
      const r = String(patch.role ?? 'auto');
      if (r !== 'auto' && r !== 'personal' && r !== 'server') throw bad('role must be auto, personal or server');
      next.role = r;
    }
    if ('aliases' in patch) {
      const raw = typeof patch.aliases === 'string' ? patch.aliases.split(',') : Array.isArray(patch.aliases) ? patch.aliases : [];
      next.aliases = [...new Set(raw.map((x: any) => String(x ?? '').replace(/\s+/g, ' ').trim()).filter((x: string) => ALIAS_RE.test(x)))].slice(0, 12);
    }
    if ('maxRunning' in patch) {
      if (patch.maxRunning == null || patch.maxRunning === '') next.maxRunning = null;
      else {
        const n = Math.round(Number(patch.maxRunning));
        if (!Number.isFinite(n) || n < 1 || n > 16) throw bad('maxRunning must be between 1 and 16');
        next.maxRunning = n;
      }
    }
    if ('maxLoad' in patch) {
      if (patch.maxLoad == null || patch.maxLoad === '') next.maxLoad = null;
      else {
        const n = Number(patch.maxLoad);
        if (!Number.isFinite(n) || n < 0.1 || n > 8) throw bad('maxLoad must be between 0.1 and 8');
        next.maxLoad = Math.round(n * 100) / 100;
      }
    }
    if ('minFreeMem' in patch) {
      if (patch.minFreeMem == null || patch.minFreeMem === '') next.minFreeMem = null;
      else {
        const n = Math.round(Number(patch.minFreeMem));
        if (!Number.isFinite(n) || n < 5 || n > 80) throw bad('minFreeMem must be between 5 and 80');
        next.minFreeMem = n;
      }
    }
    if ('paused' in patch) next.paused = !!patch.paused;
    if ('alwaysOn' in patch) next.alwaysOn = !!patch.alwaysOn;
    if ('home' in patch) {
      next.home = !!patch.home;
      if (next.home) this.db.prepare('UPDATE worker_config SET home=0 WHERE host!=?').run(host);
    }
    this.db.prepare(`INSERT INTO worker_config (host, label, role, aliases, max_running, max_load, min_free_mem, paused, home, always_on, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(host) DO UPDATE SET label=excluded.label, role=excluded.role, aliases=excluded.aliases,
        max_running=excluded.max_running, max_load=excluded.max_load, min_free_mem=excluded.min_free_mem,
        paused=excluded.paused, home=excluded.home, always_on=excluded.always_on, updated_at=excluded.updated_at`)
      .run(next.host, next.label, next.role, JSON.stringify(next.aliases), next.maxRunning, next.maxLoad, next.minFreeMem,
        next.paused ? 1 : 0, next.home ? 1 : 0, next.alwaysOn ? 1 : 0, next.updatedAt);
    return next;
  }

  delete(host: string): boolean {
    return Number(this.db.prepare('DELETE FROM worker_config WHERE host=?').run(host).changes) === 1;
  }
}

// --- multi-device helpers used by server.ts ---
export function configuredServers(reposCfg: any): string[] {
  const list: string[] = [];
  if (typeof reposCfg?.server === 'string' && reposCfg.server) list.push(reposCfg.server);
  if (Array.isArray(reposCfg?.servers)) for (const s of reposCfg.servers) if (typeof s === 'string' && s && !list.includes(s)) list.push(s);
  return list;
}

export function effectiveRole(w: any, cfg: WorkerConfig | undefined, reposCfg: any): WorkerRole {
  if (cfg?.role === 'server' || cfg?.role === 'personal') return cfg.role;
  if (w?.role === 'server' || w?.role === 'personal') return w.role;
  if (w?.host && configuredServers(reposCfg).includes(w.host)) return 'server';
  return w?.server ? 'server' : 'personal';
}

export const isServerWorker = (w: any, cfg: WorkerConfig | undefined, reposCfg: any) => effectiveRole(w, cfg, reposCfg) === 'server';

export function homeHost(configs: Map<string, WorkerConfig>, reposCfg: any): string | null {
  for (const c of configs.values()) if (c.home) return c.host;
  return reposCfg?.home_mac ?? null;
}

export function alwaysOnHosts(configs: Map<string, WorkerConfig>, reposCfg: any): string[] {
  const out: string[] = [];
  for (const c of configs.values()) if (c.alwaysOn && !out.includes(c.host)) out.push(c.host);
  if (typeof reposCfg?.server_mac === 'string' && reposCfg.server_mac && !out.includes(reposCfg.server_mac)) out.push(reposCfg.server_mac);
  return out;
}

export function aliasesMap(workers: any[], configs: Map<string, WorkerConfig>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const w of workers) {
    const c = configs.get(w.host);
    const list = [c?.label, ...(c?.aliases ?? [])].filter((x): x is string => !!x && x.toLowerCase() !== w.host.toLowerCase());
    if (list.length) out[w.host] = list;
  }
  return out;
}

export function decorateWorker(w: any, cfg: WorkerConfig | undefined, reposCfg: any, home: string | null, alwaysOn: string[]) {
  const role = effectiveRole(w, cfg, reposCfg);
  const platform = w.platform ?? (w.server ? 'linux' : 'macos');
  const limits = cfg && (cfg.maxRunning != null || cfg.maxLoad != null || cfg.minFreeMem != null)
    ? { ...(cfg.maxRunning != null ? { maxRunning: cfg.maxRunning } : {}), ...(cfg.maxLoad != null ? { maxLoad: cfg.maxLoad } : {}), ...(cfg.minFreeMem != null ? { minFreeMem: cfg.minFreeMem } : {}) }
    : null;
  return {
    ...w,
    platform,
    role,
    server: role === 'server',
    label: cfg?.label ?? null,
    roleOverride: cfg?.role ?? 'auto',
    aliases: cfg?.aliases ?? [],
    paused: !!cfg?.paused,
    home: home === w.host,
    alwaysOn: alwaysOn.includes(w.host),
    limits,
  };
}

// --- short-lived single-use join codes ---
export interface JoinEntry {
  code: string;
  kind: 'worker' | 'client';
  name: string | null;
  role: RoleSetting;
  createdAt: number;
  expiresAt: number;
  redeemedAt: number | null;
  redeemedHost: string | null;
  knownHosts: Set<string>;
}

const WORKER_TTL_S = 900; // 15 minutes
const CLIENT_TTL_S = 600; // 10 minutes

export class JoinStore {
  entries = new Map<string, JoinEntry>();

  sweep(now: number) {
    for (const [k, e] of this.entries) {
      // Keep redeemed entries briefly (10 min) so the UI polling status sees "connected".
      const cutoff = e.redeemedAt ? e.redeemedAt + 600 : e.expiresAt;
      if (now > cutoff) this.entries.delete(k);
    }
  }

  create(opts: { kind: 'worker' | 'client'; name?: string | null; role?: RoleSetting; knownHosts?: string[] }, now: number): JoinEntry {
    this.sweep(now);
    const kind = opts.kind === 'client' ? 'client' : 'worker';
    const rawName = String(opts.name ?? '').trim();
    if (rawName && !NAME_RE.test(rawName)) throw bad('name can have letters, digits, ., - and _ (32 at most)');
    const role: RoleSetting = opts.role === 'server' || opts.role === 'personal' ? opts.role : 'auto';
    const code = randomBytes(16).toString('base64url');
    const e: JoinEntry = {
      code, kind, name: rawName || null, role,
      createdAt: now, expiresAt: now + (kind === 'worker' ? WORKER_TTL_S : CLIENT_TTL_S),
      redeemedAt: null, redeemedHost: null, knownHosts: new Set(opts.knownHosts ?? []),
    };
    this.entries.set(code, e);
    return e;
  }

  peek(code: string, now: number): JoinEntry | null {
    if (!CODE_RE.test(code)) return null;
    this.sweep(now);
    const e = this.entries.get(code);
    if (!e || e.redeemedAt || now > e.expiresAt) return null;
    return e;
  }

  redeem(code: string, now: number, host?: string | null): JoinEntry | null {
    const e = this.peek(code, now);
    if (!e) return null;
    e.redeemedAt = now;
    if (host && HOST_RE.test(host)) e.redeemedHost = host;
    return e;
  }

  status(code: string, workers: any[], now: number): { code: string; kind: 'worker' | 'client'; state: 'waiting' | 'redeemed' | 'connected' | 'expired'; host: string | null; role: RoleSetting; redeemed: boolean; connected: boolean; expired: boolean; expiresAt: number } | null {
    if (!CODE_RE.test(code)) return null;
    this.sweep(now);
    const e = this.entries.get(code);
    if (!e) return null;
    if (e.kind === 'worker') {
      const target = e.redeemedHost ?? e.name;
      const connected = target
        ? workers.find((w) => w.host === target && w.seenAt >= e.createdAt)
        : workers.find((w) => !e.knownHosts.has(w.host) && w.seenAt >= e.createdAt);
      if (connected) return { code: e.code, kind: e.kind, state: 'connected', host: connected.host, role: e.role, redeemed: true, connected: true, expired: false, expiresAt: e.expiresAt };
    }
    if (e.redeemedAt) {
      const st = e.kind === 'client' ? 'connected' : 'redeemed';
      return { code: e.code, kind: e.kind, state: st, host: e.redeemedHost ?? e.name, role: e.role, redeemed: true, connected: st === 'connected', expired: false, expiresAt: e.expiresAt };
    }
    if (now > e.expiresAt) return { code: e.code, kind: e.kind, state: 'expired', host: e.name, role: e.role, redeemed: false, connected: false, expired: true, expiresAt: e.expiresAt };
    return { code: e.code, kind: e.kind, state: 'waiting', host: e.name, role: e.role, redeemed: false, connected: false, expired: false, expiresAt: e.expiresAt };
  }
}

export const joins = new JoinStore();

/** Best daemon URL reachable from other devices on the tailnet, for join commands & pair links. */
export function daemonUrl(req: IncomingMessage): string {
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https' ? 'https' : 'http';
  const hdr = String(req.headers.host ?? '').trim();
  const isLocal = !hdr || /^(127\.|localhost\b|\[::1\])/.test(hdr);
  const tailnet = (process.env.SB_HOSTS ?? '').split(',').map((h) => h.trim()).find((h) => h && !h.startsWith('127.') && h !== '::1' && h !== 'localhost');
  const port = Number(process.env.SB_PORT ?? 7788);
  if (!isLocal && hdr) return `${proto}://${hdr}`;
  if (tailnet) return `http://${tailnet}:${port}`;
  return hdr ? `${proto}://${hdr}` : `http://127.0.0.1:${port}`;
}

/** Whether this request came straight over the tailnet / loopback, never through the public Door. */
const isDirectTailnet = (req: IncomingMessage) =>
  !String(req.headers['x-forwarded-for'] ?? '').startsWith('door:') && privateAddress(req.socket?.remoteAddress);

/** Small shell/PowerShell wrapper that redeems the one-time code, installs/updates switchboard, and starts the worker. */
export function renderJoinScript(baseUrl: string, e: JoinEntry, os: 'unix' | 'win', root: string): string {
  const safeUrl = baseUrl.replace(/['"`$\\]/g, '');
  const safeName = (e.name ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  const safeRole = e.role;
  if (os === 'win') {
    const ps = join(root, 'bin', 'join.ps1');
    const body = existsSync(ps) ? readFileSync(ps, 'utf8') : 'Write-Error "bin/join.ps1 missing"\nexit 1\n';
    return `$env:SB_JOIN_URL = '${safeUrl}'\n$env:SB_JOIN_CODE = '${e.code}'\n` +
      (safeName ? `$env:SB_JOIN_NAME = '${safeName}'\n` : '') +
      (safeRole !== 'auto' ? `$env:SB_JOIN_ROLE = '${safeRole}'\n` : '') +
      body;
  }
  const sh = join(root, 'bin', 'join');
  const body = existsSync(sh) ? readFileSync(sh, 'utf8') : 'echo "bin/join missing" >&2; exit 1\n';
  return `#!/usr/bin/env bash\nexport SB_JOIN_URL='${safeUrl}'\nexport SB_JOIN_CODE='${e.code}'\n` +
    (safeName ? `export SB_JOIN_NAME='${safeName}'\n` : '') +
    (safeRole !== 'auto' ? `export SB_JOIN_ROLE='${safeRole}'\n` : '') +
    body.replace(/^#!.*\n/, '');
}

let configs: WorkerConfigs | null = null;
export const workerConfigs = (db: DatabaseSync) => (configs && configs.db === db ? configs : (configs = new WorkerConfigs(db)));

export const devicesFeature: Feature = {
  name: 'devices',
  init(ctx) { workerConfigs(ctx.db); },
  open(method, path) {
    if (method === 'GET' && /^\/join\/[A-Za-z0-9_-]{16,64}$/.test(path)) return true;
    if (method === 'POST' && /^\/api\/devices\/join\/[A-Za-z0-9_-]{16,64}\/redeem$/.test(path)) return true;
    return false;
  },
  tick(ctx) { joins.sweep(ctx.now()); },
  onHeartbeat(ctx, host) {
    const c = workerConfigs(ctx.db).get(host);
    if (!c) return;
    const out: Record<string, unknown> = {};
    const lim: Record<string, number> = {};
    if (c.maxRunning != null) lim.max_running = c.maxRunning;
    if (c.maxLoad != null) lim.max_load_per_core = c.maxLoad;
    if (c.minFreeMem != null) lim.min_free_mem_pct = c.minFreeMem;
    if (Object.keys(lim).length) out.limits = lim;
    if (c.paused) out.paused = true;
    if (c.role !== 'auto') out.role = c.role;
    return Object.keys(out).length ? out : undefined;
  },
  async handle(ctx, req, res, url) {
    const p = url.pathname, now = ctx.now();
    // --- open (code-authenticated, strictly tailnet-only, never through the Door) ---
    const jm = /^\/join\/([A-Za-z0-9_-]{16,64})$/.exec(p);
    if (req.method === 'GET' && jm) {
      if (!isDirectTailnet(req)) { ctx.send(res, 403, { error: 'Join scripts are only served on Tailscale.' }); return true; }
      const e = joins.peek(jm[1], now);
      if (!e || e.kind !== 'worker') { ctx.send(res, 404, 'echo "That Switchboard setup code has expired or was already used. Generate a fresh one in Devices -> Add device." >&2; exit 1\n', 'text/plain; charset=utf-8'); return true; }
      const os = url.searchParams.get('os') === 'win' ? 'win' : 'unix';
      ctx.send(res, 200, renderJoinScript(daemonUrl(req), e, os, ctx.root), 'text/plain; charset=utf-8');
      return true;
    }
    const rm = /^\/api\/devices\/join\/([A-Za-z0-9_-]{16,64})\/redeem$/.exec(p);
    if (req.method === 'POST' && rm) {
      if (!isDirectTailnet(req)) { ctx.send(res, 403, { error: 'Pairing codes only work on Tailscale.' }); return true; }
      const b = await ctx.json(req).catch(() => ({}));
      const host = typeof b?.host === 'string' && HOST_RE.test(b.host) ? b.host : null;
      const e = joins.redeem(rm[1], now, host);
      if (!e) { ctx.send(res, 410, { error: 'This code has expired or was already used. Make a new one in Switchboard.' }); return true; }
      const finalHost = e.name || host || null;
      // If a role was chosen in the Add Device dialog, persist it right away so the first heartbeat uses it.
      if (e.kind === 'worker' && finalHost && e.role !== 'auto') {
        try { workerConfigs(ctx.db).set(finalHost, { role: e.role }, now); } catch {}
      }
      const base = daemonUrl(req);
      ctx.send(res, 200, {
        kind: e.kind,
        url: base,
        token: process.env.SB_TOKEN ?? '',
        host: finalHost,
        role: e.role,
      });
      return true;
    }

    // --- authenticated device management ---
    const cfgs = workerConfigs(ctx.db);
    if (req.method === 'GET' && p === '/api/devices/all') {
      const reposCfg = ctx.repos();
      const map = cfgs.all();
      const home = homeHost(map, reposCfg);
      const alwaysOn = alwaysOnHosts(map, reposCfg);
      const workers = ctx.tasks.workers()
        .map((w) => decorateWorker(w, map.get(w.host), reposCfg, home, alwaysOn))
        .sort((a, b) => (b.seenAt - a.seenAt) || a.host.localeCompare(b.host));
      const gateOn = !!(Number(process.env.SB_GATE_PORT) && process.env.SB_GATE_URL);
      const doorDevices = new GateDevices(ctx.db).list().map((d) => ({ id: d.id, name: d.name, platform: d.platform ?? null, createdAt: d.created_at, seenAt: d.seen_at, presence: !!d.presence }));
      ctx.send(res, 200, {
        now,
        url: daemonUrl(req),
        home,
        alwaysOn,
        workers,
        door: { on: gateOn, url: gateOn ? String(process.env.SB_GATE_URL).replace(/\/+$/, '') : null, devices: doorDevices },
      });
      return true;
    }

    if (req.method === 'POST' && p === '/api/devices/join') {
      if (!isDirectTailnet(req)) { ctx.send(res, 403, { error: 'Adding a new device only works over Tailscale.' }); return true; }
      const b = await ctx.json(req);
      const kind = b.kind === 'client' ? 'client' : 'worker';
      const e = joins.create({ kind, name: b.name, role: b.role, knownHosts: ctx.tasks.workers().map((w) => w.host) }, now);
      const base = daemonUrl(req);
      const unixCmd = `curl -fsSL ${base}/join/${e.code} | bash`;
      const winCmd = `irm ${base}/join/${e.code}?os=win | iex`;
      const webLink = `${base}/#pair=${e.code}`;
      const appLink = `switchboard://pair?url=${encodeURIComponent(base)}&code=${encodeURIComponent(e.code)}`;
      ctx.send(res, 200, {
        code: e.code,
        kind: e.kind,
        name: e.name,
        role: e.role,
        expiresAt: e.expiresAt,
        url: base,
        unixCommand: kind === 'worker' ? unixCmd : undefined,
        winCommand: kind === 'worker' ? winCmd : undefined,
        webUrl: kind === 'client' ? webLink : undefined,
        appUrl: kind === 'client' ? appLink : undefined,
        commands: kind === 'worker' ? { unix: unixCmd, win: winCmd } : undefined,
        links: kind === 'client' ? { web: webLink, app: appLink } : undefined,
      });
      return true;
    }

    const sm = /^\/api\/devices\/join\/([A-Za-z0-9_-]{16,64})$/.exec(p);
    if (req.method === 'GET' && sm) {
      const st = joins.status(sm[1], ctx.tasks.workers(), now);
      if (!st) { ctx.send(res, 404, { error: 'code not found or expired' }); return true; }
      ctx.send(res, 200, st);
      return true;
    }

    const wm = /^\/api\/devices\/worker\/([\w.-]+)(?:\/(remove))?$/.exec(p);
    if (req.method === 'POST' && wm) {
      const host = wm[1], action = wm[2];
      if (!HOST_RE.test(host)) throw bad('bad host name');
      if (action === 'remove') {
        const w = ctx.tasks.workers().find((x) => x.host === host);
        if (w && now - w.seenAt < 120 && (w.running ?? []).length > 0) throw bad(`${host} is currently running a task; pause or stop it first`);
        const ok = ctx.tasks.removeWorker(host) || cfgs.delete(host);
        cfgs.delete(host);
        ctx.send(res, 200, { ok });
        return true;
      }
      const cfg = cfgs.set(host, await ctx.json(req), now);
      const reposCfg = ctx.repos();
      const map = cfgs.all();
      const raw = ctx.tasks.workers().find((x) => x.host === host);
      const worker = raw ? decorateWorker(raw, cfg, reposCfg, homeHost(map, reposCfg), alwaysOnHosts(map, reposCfg)) : null;
      ctx.send(res, 200, { ok: true, config: cfg, worker });
      return true;
    }
    return false;
  },
};
