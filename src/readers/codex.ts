// Codex quota via the official `codex app-server` (JSON-RPC over stdio, signed in with ChatGPT).
// Field names checked against `codex app-server generate-json-schema` for codex-cli 0.177.1.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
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

export class CodexClient {
  proc: ChildProcessWithoutNullStreams | null = null;
  nextId = 1;
  pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  onRateLimits: (snaps: Snapshot[]) => void;
  lastError = '';

  constructor(onRateLimits: (snaps: Snapshot[]) => void) {
    this.onRateLimits = onRateLimits;
  }

  async start(bin = 'codex') {
    const p = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    p.on('exit', (code) => {
      this.lastError = `app-server exited (${code})`;
      for (const { reject } of this.pending.values()) reject(new Error(this.lastError));
      this.pending.clear();
      this.proc = null;
    });
    p.on('error', (e) => { this.lastError = String(e); });
    p.stderr.on('data', () => {});
    createInterface({ input: p.stdout }).on('line', (line) => this.onLine(line));
    await this.request('initialize', { clientInfo: { name: 'switchboard', title: 'switchboard', version: '0.1.0' } });
    this.send({ method: 'initialized' });
  }

  private onLine(line: string) {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id != null && this.pending.has(msg.id)) {
      const h = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) h.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
      else h.resolve(msg.result);
      return;
    }
    if (msg.method === 'account/rateLimits/updated') {
      this.onRateLimits(parseRateLimits(msg.params, Math.floor(Date.now() / 1000), 'codex-notify'));
    }
  }

  private send(obj: any) {
    this.proc?.stdin.write(JSON.stringify(obj) + '\n');
  }

  request(method: string, params?: any, timeoutMs = 15000): Promise<any> {
    if (!this.proc) return Promise.reject(new Error('app-server not running'));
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
    if (!this.proc) await this.start();
    const res = await this.request('account/rateLimits/read', null);
    const snaps = parseRateLimits(res, Math.floor(Date.now() / 1000));
    this.onRateLimits(snaps);
    return snaps;
  }

  stop() { this.proc?.kill('SIGINT'); }
}
