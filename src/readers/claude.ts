// Claude quota arrives from the official status-line hook (bin/sb-statusline) on each Mac.
// Claude Code passes rate_limits to the status line; nothing here touches Claude credentials.
import type { Snapshot } from '../pace.ts';

const DUR: Record<string, number> = { five_hour: 300, seven_day: 10080 };

export function parseStatusline(body: any, now: number, host = 'unknown'): Snapshot[] {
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
      durationMins: DUR[window] ?? null, observedAt: now, source: `${src}:${host}`,
    });
  }
  return out;
}

// `claude -p --output-format stream-json` runs may emit an (undocumented) rate_limit_event.
export function parseRateLimitEvent(ev: any, now: number): Snapshot[] {
  const info = ev?.rate_limit_info;
  const windows = info?.unifiedWindows ?? info?.unified_windows;
  if (!windows || typeof windows !== 'object') return [];
  const out: Snapshot[] = [];
  for (const [window, w] of Object.entries(windows) as [string, any][]) {
    const u = w?.utilization;
    if (typeof u !== 'number') continue;
    const pct = u <= 1 ? u * 100 : u;
    const r = w.resetsAt ?? w.resets_at;
    out.push({
      vendor: 'claude', window, usedPct: pct,
      resetsAt: typeof r === 'number' ? r : r ? Math.floor(Date.parse(r) / 1000) : null,
      durationMins: DUR[window] ?? null, observedAt: now, source: 'claude-p',
    });
  }
  return out;
}
