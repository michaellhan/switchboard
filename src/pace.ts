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
}

export interface WindowVerdict {
  key: string;
  state: State;
  usedPct: number;
  resetsAt: number | null;
  headroom: number | null; // pace windows only
  stale: boolean;
  why: string;
}

export interface VendorVerdict {
  vendor: Vendor;
  state: State;
  windows: WindowVerdict[];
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

export function judgeVendor(vendor: Vendor, snaps: Snapshot[], cfg: any, now: number): VendorVerdict {
  const windows = snaps.filter((s) => s.vendor === vendor).map((s) => judgeWindow(s, cfg, now));
  if (windows.length === 0) return { vendor, state: cfg.unknown_state?.[vendor] ?? 'unknown', windows };
  // Surplus (weekly balance about to expire) wins only when every other window is green.
  let state: State = 'green';
  for (const w of windows) state = worst(state, w.state === 'surplus' ? 'green' : w.state);
  if (state === 'green' && windows.some((w) => w.state === 'surplus')) state = 'surplus';
  return { vendor, state, windows };
}
