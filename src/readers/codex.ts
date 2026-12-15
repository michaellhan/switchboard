// Codex via the official `codex app-server` (JSON-RPC over stdio, signed in with ChatGPT).
// Used for quota (account/rateLimits/*) and, in drivers/codex.ts, for running tasks.
// Field names checked against `codex app-server generate-json-schema` for codex-cli 0.177.1.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { accessSpawn } from '../access.ts';
import type { Snapshot } from '../pace.ts';

export function parseRateLimits(res: any, now: number, source = 'codex-app-server'): Snapshot[] {
  const snap = res?.rateLimitsByLimitId?.codex ?? res?.rateLimits ?? res;
  const out: Snapshot[] = [];
  for (const window of ['primary', 'secondary']) {
    const w = snap?.[window];
    if (!w) continue;
    const used = w.usedPercent ?? w.used_percent;
    if (typeof used !== 'number') continue;
    out.push({
      vendor: 'codex', window, usedPct: used,
      resetsAt: w.resetsAt ?? w.resets_at ?? null,
      durationMins: w.windowDurationMins ?? w.window_minutes ?? null,
      observedAt: now, source,
    });
  }
  return out;
}

type Listener = (method: string, params: any) => void;
type RequestHandler = (method: string, params: any) => Promise<any>;

export class CodexClient {
  proc: ChildProcessWithoutNullStreams | null = null;
  starting: Promise<void> | null = null;
  nextId = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  listeners = new Set<Listener>();
  requestHandlers = new Map<string, RequestHandler>(); // by threadId
  onRateLimits: (snaps: Snapshot[]) => void;
  lastError = '';
  bin: string;
  /** Which login this app-server runs as (its CODEX_HOME is in env); its quota readings carry the name. */
  account: string | undefined;
  /** Started with private data on this Mac open (src/access.ts): one run's own app-server, stopped when it ends. */
  access = false;

  args: string[];
  env: Record<string, string>;

  constructor(onRateLimits: (snaps: Snapshot[]) => void = () => {}, bin = 'codex', args: string[] = [], env: Record<string, string> = {}) {
    this.onRateLimits = onRateLimits;
    this.bin = bin;
    this.args = args;
    this.env = env;
    this.account = undefined;
  }

  // New flags or env (e.g. an API key file appeared): restart the app-server so it picks them up.
  configure(args: string[], env: Record<string, string>) {
    if (JSON.stringify([args, env]) === JSON.stringify([this.args, this.env])) return;
    this.args = args; this.env = env;
    this.proc?.kill();
  }

  ensure(): Promise<void> {
    if (this.proc) return Promise.resolve();
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async start() {
    const args = [...this.args, 'app-server'], env = { ...process.env, ...this.env };
    const p = this.access ? accessSpawn(this.bin, args, { env }) as unknown as ChildProcessWithoutNullStreams : spawn(this.bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.proc = p;
    p.on('exit', (code) => {
      this.lastError = `app-server exited (${code})`;
      for (const { reject } of this.pending.values()) reject(new Error(this.lastError));
      this.pending.clear();
      if (this.proc === p) this.proc = null;
      for (const l of this.listeners) l('app-server/exited', { code });
    });
    p.on('error', (e) => {
      this.lastError = String(e);
      if (!this.access) return;
      // It never started, so there is no exit to wait for.
      for (const { reject } of this.pending.values()) reject(e);
      this.pending.clear();
      if (this.proc === p) this.proc = null;
    });
    p.stderr.on('data', () => {});
    createInterface({ input: p.stdout }).on('line', (line) => this.onLine(line));
    await this.request('initialize', { clientInfo: { name: 'switchboard', title: 'switchboard', version: '0.2.0' } }, this.access ? 60000 : 30000);
    this.send({ method: 'initialized' });
  }

  private onLine(line: string) {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    // Response to one of our requests.
    if (msg.id != null && msg.method == null) {
      const h = this.pending.get(msg.id);
      if (!h) return;
      this.pending.delete(msg.id);
      if (msg.error) h.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else h.resolve(msg.result);
      return;
    }
    // Server-to-client request (approvals etc.): route by thread.
    if (msg.id != null && msg.method) {
      const handler = this.requestHandlers.get(msg.params?.threadId) ;
      const reply = handler ? handler(msg.method, msg.params) : Promise.resolve(defaultReply(msg.method));
      reply.then(
        (result) => this.send({ id: msg.id, result }),
        (e) => this.send({ id: msg.id, error: { code: -32000, message: String(e?.message ?? e) } }),
      );
      return;
    }
    if (msg.method === 'account/rateLimits/updated') {
      this.onRateLimits(this.tag(parseRateLimits(msg.params, Math.floor(Date.now() / 1000), 'codex-notify')));
    }
    for (const l of this.listeners) l(msg.method, msg.params);
  }

  private tag(snaps: Snapshot[]): Snapshot[] {
    return this.account ? snaps.map((s) => ({ ...s, account: this.account })) : snaps;
  }

  private send(obj: any) {
    this.proc?.stdin.write(JSON.stringify(obj) + '\n');
  }

  async request(method: string, params?: any, timeoutMs = 30000): Promise<any> {
    if (method !== 'initialize') await this.ensure();
    if (!this.proc) throw new Error('app-server not running');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.send(params === undefined ? { id, method } : { id, method, params });
    });
  }

  async poll(): Promise<Snapshot[]> {
    const res = await this.request('account/rateLimits/read', null);
    const snaps = this.tag(parseRateLimits(res, Math.floor(Date.now() / 1000)));
    this.onRateLimits(snaps);
    return snaps;
  }

  stop() { this.proc?.kill('SIGINT'); }
}

function defaultReply(method: string): any {
  if (method.includes('Approval') || method.endsWith('requestApproval')) return { decision: 'decline' };
  return {};
}
