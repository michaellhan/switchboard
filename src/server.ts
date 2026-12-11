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
  const spent = store.spentThisMonth(now());
  const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - spent);
  const classes = Object.keys(cfg.routes);
  const routes = Object.fromEntries(classes.map((c) => [c, route({ cls: c }, v, cfg, left)]));
  return { now: now(), vendors: v, snapshots: store.latest(), routes, overflow: { spent, left, enabled: !!cfg.overflow?.enabled }, readers: status, models: cfg.models };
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
  if (req.method === 'POST' && TOKEN && req.headers['x-sb-token'] !== TOKEN) return send(res, 401, { error: 'bad token' });

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
  }
  if (req.method === 'GET' && p === '/manifest.webmanifest') {
    return send(res, 200, readFileSync(join(ROOT, 'web', 'manifest.webmanifest'), 'utf8'), 'application/manifest+json');
  }
  if (req.method === 'GET' && p === '/api/state') return send(res, 200, state());
  if (req.method === 'GET' && p === '/api/route') {
    const cfg = loadCfg();
    const left = Math.max(0, (cfg.overflow?.monthly_cap_usd ?? 0) - store.spentThisMonth(now()));
    return send(res, 200, route({ text: url.searchParams.get('task') ?? '', cls: url.searchParams.get('class') ?? undefined }, verdicts(cfg), cfg, left));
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
  if (head) setInterval(() => { const h = gitHead(); if (h && h !== head) { console.log(`HEAD moved to ${h.slice(0, 7)}; restarting`); codex.stop(); process.exit(0); } }, 60000);
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { codex.stop(); process.exit(0); });
}

function existsCmd(cmd: string): boolean {
  for (const d of (process.env.PATH ?? '').split(':')) if (d && existsSync(join(d, cmd))) return true;
  return false;
}

main();
