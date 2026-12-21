// Turns raw quota snapshots into green / amber / red per vendor.
// A weekly window is judged on pace (how much is used versus how much of the week has passed);
// a short 5-hour window is judged on absolute use, since it refills within hours.

export type State = 'green' | 'amber' | 'red' | 'surplus' | 'unknown';
export type Vendor = 'claude' | 'codex' | 'agy';

export interface Snapshot {
  vendor: Vendor;
  window: string;          // five_hour, seven_day, primary, secondary, weekly
  usedPct: number;         // 0..100
  resetsAt: number | null; // unix seconds
  durationMins: number | null;
  observedAt: number;      // unix seconds
  source: string;
  account?: string;        // which login of the vendor this reading is for; absent = the main one
}

/** The vendor CLI's ordinary login. More accounts are named folders on each Mac (src/accounts.ts). */
export const MAIN = 'main';
export const accountOf = (s: { account?: string | null }) => s.account || MAIN;

export interface WindowVerdict {
  key: string;
  state: State;
  usedPct: number;
  resetsAt: number | null;
  headroom: number | null; // pace windows only
  stale: boolean;
  why: string;
}

export interface AccountVerdict {
  account: string;
  state: State;
  windows: WindowVerdict[];
  load: number;            // the most-used live window, 0..100 (0 with no reading); what "lowest usage" compares
  out: boolean;            // at its limit now (a run was refused, or a window is full): a run here fails at once
}

export interface VendorVerdict {
  vendor: Vendor;
  state: State;            // the best account's
  windows: WindowVerdict[];
  account?: string;        // the account a task would get now: the one with the most room
  accounts?: AccountVerdict[]; // every account, best first
  out?: boolean;           // every account is at its limit: nothing can run on this vendor until a reset
  off?: boolean;           // not to be used for this task at all (excluded, not on this Mac, another vendor is pinned)
  usedPct?: number | null; // the average use across the accounts with a reading (one at its limit counts as 100); null with none
}

const RANK: Record<State, number> = { surplus: 0, green: 1, unknown: 2, amber: 3, red: 4 };
export const worst = (a: State, b: State): State => (RANK[a] >= RANK[b] ? a : b);

const DEFAULT_DURATION: Record<string, number> = {
  five_hour: 300, primary: 300, seven_day: 10080, secondary: 10080, weekly: 10080,
};

export function judgeWindow(s: Snapshot, cfg: any, now: number): WindowVerdict {
  const key = `${s.vendor}.${s.window}`;
  const wc = cfg.windows[key] ?? { mode: 'absolute', amber: 0.75, red: 0.92 };
  const used = s.usedPct / 100;
  const base = { key, usedPct: s.usedPct, resetsAt: s.resetsAt };
  // A snapshot taken before its window reset says nothing about the new window.
  if (s.resetsAt != null && now >= s.resetsAt) {
    return { ...base, usedPct: 0, state: 'green', headroom: null, stale: true, why: 'window has reset since last reading' };
  }
  const p = cfg.pace;
  if (used >= p.hard_red_used) return { ...base, state: 'red', headroom: null, stale: false, why: 'limit (nearly) hit' };
  if (wc.mode === 'absolute') {
    const state: State = used >= wc.red ? 'red' : used >= wc.amber ? 'amber' : 'green';
    return { ...base, state, headroom: null, stale: false, why: `${Math.round(used * 100)}% used` };
  }
  const dur = (s.durationMins ?? DEFAULT_DURATION[s.window] ?? 10080) * 60;
  if (s.resetsAt == null) {
    const state: State = used >= 0.9 ? 'red' : used >= 0.75 ? 'amber' : 'green';
    return { ...base, state, headroom: null, stale: false, why: 'no reset time; judged on use only' };
  }
  const left = s.resetsAt - now;
  const elapsed = Math.min(1, Math.max(0, 1 - left / dur));
  const headroom = elapsed - used - (wc.reserve ?? 0);
  if (left < p.surplus_hours * 3600 && 1 - used > p.surplus_min_left) {
    return { ...base, state: 'surplus', headroom, stale: false, why: `${Math.round((1 - used) * 100)}% left and resets in ${(left / 3600).toFixed(1)}h: use it or lose it` };
  }
  const state: State = headroom < (wc.red_below ?? p.red_below) ? 'red' : headroom < (wc.amber_below ?? p.amber_below) ? 'amber' : 'green';
  return {
    ...base, state, headroom, stale: false,
    why: `${Math.round(used * 100)}% used, ${Math.round(elapsed * 100)}% of window elapsed, reserve ${Math.round((wc.reserve ?? 0) * 100)}%`,
  };
}

function judgeAccount(vendor: Vendor, account: string, snaps: Snapshot[], cfg: any, now: number): AccountVerdict {
  const windows = snaps.map((s) => judgeWindow(s, cfg, now));
  const live = windows.filter((w) => !w.stale && !w.key.endsWith('.limit_hit')).map((w) => w.usedPct);
  const load = live.length ? Math.max(...live) : 0;
  const out = windows.some((w) => !w.stale && (w.key.endsWith('.limit_hit') || w.usedPct >= 100));
  if (windows.length === 0) return { account, state: cfg.unknown_state?.[vendor] ?? 'unknown', windows, load, out };
  // Surplus (weekly balance about to expire) wins only when every other window is green.
  let state: State = 'green';
  for (const w of windows) state = worst(state, w.state === 'surplus' ? 'green' : w.state);
  if (state === 'green' && windows.some((w) => w.state === 'surplus')) state = 'surplus';
  return { account, state, windows, load, out };
}

/** Whether a conversation can carry on with the account that holds it. Red only for being ahead of its week still has
 *  quota, and a move costs more than it saves: the other account can't open the session, and Claude's newer models read
 *  their earlier thinking only in the account that wrote it. need: how much of each window its next turn likely uses. */
export function canStay(a: AccountVerdict, cfg: any, need: Record<string, number> = {}): boolean {
  const hard = (cfg.pace?.hard_red_used ?? 0.98) * 100;
  return !a.out && a.windows.every((w) => w.state !== 'red' || (w.headroom != null && w.usedPct + (need[w.key] ?? 0) < hard));
}

// Which account goes first: one whose weekly balance is about to expire, then any with room (least used first),
// then amber, then red, and one at its limit last of all (a run there is refused at once, whatever its other
// windows say). A task already running on an account counts as a little use the readings don't show yet.
const BUCKET: Record<State, number> = { surplus: 0, green: 1, unknown: 1, amber: 2, red: 3 };
const BUSY_PCT = 3;

/** How much of a vendor is used overall: the average of each account's most-used window, an account at its limit
 *  counting as full. Accounts with no reading are left out; null when none has one. */
export function pooledUse(accounts: AccountVerdict[]): number | null {
  const read = accounts.filter((a) => a.windows.length);
  if (!read.length) return null;
  return read.reduce((n, a) => n + (a.out ? 100 : Math.min(100, a.load)), 0) / read.length;
}

/** A vendor's verdict is its best account's. accounts: the ones that count (default: main and any with a reading);
 *  busy: tasks running now on each account. */
export function judgeVendor(vendor: Vendor, snaps: Snapshot[], cfg: any, now: number, o: { accounts?: string[]; busy?: Record<string, number> } = {}): VendorVerdict {
  const mine = snaps.filter((s) => s.vendor === vendor);
  const names = o.accounts?.length ? [...new Set(o.accounts)] : [...new Set([MAIN, ...mine.map(accountOf)])];
  const key = (a: AccountVerdict) => (a.out ? 4000 : BUCKET[a.state] * 1000) + a.load + BUSY_PCT * (o.busy?.[a.account] ?? 0);
  const accounts = names.map((a) => judgeAccount(vendor, a, mine.filter((s) => accountOf(s) === a), cfg, now))
    .sort((a, b) => key(a) - key(b) || Number(b.account === MAIN) - Number(a.account === MAIN) || a.account.localeCompare(b.account));
  const best = accounts[0];
  return { vendor, state: best.state, windows: best.windows, account: best.account, accounts, out: accounts.every((a) => a.out) };
}
