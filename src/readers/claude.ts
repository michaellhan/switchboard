// Claude quota arrives from the official status-line hook (bin/sb-statusline) on each Mac.
// Claude Code passes rate_limits to the status line; nothing here touches Claude credentials.
import type { Snapshot } from '../pace.ts';

const DUR: Record<string, number> = { five_hour: 300, seven_day: 10080 };

export function parseStatusline(body: any, now: number, host = 'unknown', account?: string): Snapshot[] {
  const rl = body?.rate_limits ?? body;
  const src = typeof body?.source === 'string' ? body.source.slice(0, 32) : 'statusline';
  const out: Snapshot[] = [];
  if (!rl || typeof rl !== 'object') return out;
  for (const [window, w] of Object.entries(rl) as [string, any][]) {
    if (!w || typeof w.used_percentage !== 'number' || !/^[a-z0-9_]{1,32}$/.test(window)) continue;
    let resets = w.resets_at;
    if (typeof resets === 'string') resets = Math.floor(Date.parse(resets) / 1000);
    out.push({
      vendor: 'claude', window, usedPct: w.used_percentage,
      resetsAt: Number.isFinite(resets) ? Math.floor(resets) : null,
      durationMins: DUR[window] ?? null, observedAt: now, source: `${src}:${host}`, ...(account ? { account } : {}),
    });
  }
  return out;
}

const secs = (r: any): number | null => {
  const n = typeof r === 'number' ? r : r ? Date.parse(r) / 1000 : NaN;
  return Number.isFinite(n) ? Math.floor(n > 1e11 ? n / 1000 : n) : null; // some builds send milliseconds
};

// `claude -p --output-format stream-json` runs may emit an (undocumented) rate_limit_event: how full each
// window is (when the build says), and, once a limit is hit, when it lifts.
export function parseRateLimitEvent(ev: any, now: number): Snapshot[] {
  const info = ev?.rate_limit_info;
  const out: Snapshot[] = [];
  const windows = info?.unifiedWindows ?? info?.unified_windows;
  for (const [window, w] of Object.entries(windows && typeof windows === 'object' ? windows : {}) as [string, any][]) {
    const u = w?.utilization;
    if (typeof u !== 'number' || !/^[a-z0-9_]{1,32}$/.test(window)) continue;
    out.push({
      vendor: 'claude', window, usedPct: Math.min(100, u <= 1 ? u * 100 : u),
      resetsAt: secs(w.resetsAt ?? w.resets_at), durationMins: DUR[window] ?? null, observedAt: now, source: 'claude-p',
    });
  }
  // Rejected: this account can do nothing until the reset it names (an hour when it names none).
  if (info?.status === 'rejected') {
    const r = secs(info.resetsAt ?? info.resets_at);
    out.push({ vendor: 'claude', window: 'limit_hit', usedPct: 100, resetsAt: r && r > now ? r : now + 3600, durationMins: null, observedAt: now, source: 'claude-p' });
  }
  return out;
}
