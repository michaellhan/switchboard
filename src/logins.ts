// One Claude sign-in for every machine. An ordinary login can't be copied: its refresh token works once, so the first
// machine to renew it would sign the others out. `claude setup-token` makes one that can: a token that lasts a year,
// meant to be set as CLAUDE_CODE_OAUTH_TOKEN wherever you want to use it. "Add account" runs it once (src/signin.ts),
// the daemon keeps the result and every worker fetches it (src/features/accounts.ts). It is only ever given to the
// unmodified `claude`. Codex has no such token for a personal plan, so its accounts are signed in machine by machine.
//
// On disk: a file only this user can read, on each machine in the account's folder and on the daemon's in its data
// folder. Never in the database, a log, the heartbeat or anything the dashboard and the phone can ask for.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Login { token: string; at: number } // at: when it was made, in seconds
/** What a machine says it has: enough to compare, useless to sign in with. */
export interface Print { print: string; at: number }

const NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/; // as ACCOUNT_NAME in accounts.ts
const LASTS = 364 * 86400; // a year, less a day
export const okToken = (t: unknown): t is string => typeof t === 'string' && /^sk-ant-oat\d\d-[\w-]{40,500}$/.test(t);
export const okLogin = (l: any): l is Login => !!l && okToken(l.token) && Number.isInteger(l.at) && l.at > 0;
export const live = (l: { at: number }, now = Date.now() / 1000) => now - l.at < LASTS;
export const printOf = (l: Login): Print => ({ print: createHash('sha256').update(l.token).digest('hex').slice(0, 16), at: l.at });
/** Text that may hold a token, without it. */
export const noTokens = (s: string) => s.replace(/sk-ant-[\w-]{8,}/g, '[login hidden]');

function write(path: string, x: unknown) {
  writeFileSync(`${path}.new`, JSON.stringify(x), { mode: 0o600 });
  renameSync(`${path}.new`, path);
}

// --- on each machine: one file in the account's folder ---
const file = (dir: string) => join(dir, 'shared-login.json');
export function readLogin(dir: string): Login | null {
  try { const l = JSON.parse(readFileSync(file(dir), 'utf8')); return okLogin(l) && live(l) ? l : null; } catch { return null; }
}
export const writeLogin = (dir: string, l: Login) => write(file(dir), l);
export const dropLogin = (dir: string) => rmSync(file(dir), { force: true });

// --- on the daemon's machine: all of them ---
export interface Sync { set: Record<string, Login>; drop: string[]; want: string[] }
export class Vault {
  path: string;
  all: Record<string, Login> = {};
  gone: string[] = []; // prints of the ones that were removed or stopped working, so no machine brings them back
  constructor(dir: string) {
    this.path = join(dir, 'logins.json');
    try {
      const d = JSON.parse(readFileSync(this.path, 'utf8'));
      for (const [n, l] of Object.entries(d.claude ?? {})) if (NAME.test(n) && okLogin(l)) this.all[n] = l;
      this.gone = (d.gone ?? []).map(String);
    } catch {}
  }
  save() { write(this.path, { claude: this.all, gone: this.gone.slice(-50) }); }
  /** A login one machine just made, or still has when this one lost its copy. The newest one wins. */
  give(name: string, l: unknown): boolean {
    if (!NAME.test(name) || name === 'main' || !okLogin(l) || !live(l) || this.gone.includes(printOf(l).print) || (this.all[name]?.at ?? 0) >= l.at) return false;
    this.all[name] = { token: l.token, at: l.at };
    this.save();
    return true;
  }
  /** Removed, or no longer accepted. Only if it is still the one meant. */
  forget(name: string, print: string) {
    if (!/^[0-9a-f]{16}$/.test(print) || this.gone.includes(print)) return;
    this.gone.push(print);
    if (this.all[name] && printOf(this.all[name]).print === print) delete this.all[name];
    this.save();
  }
  /** What a machine should change: logins to take, to delete, and to hand over. `own` are accounts signed in there by
   *  themselves, which keep that login. */
  sync(have: Record<string, Print>, own: string[], now: number): Sync {
    const out: Sync = { set: {}, drop: [], want: [] };
    for (const [n, l] of Object.entries(this.all)) {
      if (!live(l, now) || (own.includes(n) && !have[n]) || have[n]?.print === printOf(l).print) continue;
      if (have[n] && have[n].at > l.at && !this.gone.includes(have[n].print)) out.want.push(n); else out.set[n] = l;
    }
    for (const [n, p] of Object.entries(have)) if (!this.all[n]) (this.gone.includes(p.print) ? out.drop : out.want).push(n);
    return out;
  }
}

/** Logins travel between these addresses only: this machine and the tailnet, whose traffic is encrypted. */
export function privateAddress(a: string | undefined): boolean {
  const ip = (a ?? '').replace(/^::ffff:/, '');
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip);
  return ip === '::1' || ip.startsWith('127.') || (!!m && Number(m[1]) >= 64 && Number(m[1]) < 128) || /^fd7a:115c:a1e0:/i.test(ip);
}
