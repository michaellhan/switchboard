import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { judgeVendor, judgeWindow, type Snapshot, type Vendor } from '../src/pace.ts';
import { route, classify } from '../src/router.ts';
import { parseStatusline, parseRateLimitEvent } from '../src/readers/claude.ts';
import { parseRateLimits } from '../src/readers/codex.ts';
import { parseUsage } from '../src/readers/agy.ts';
import { Store } from '../src/store.ts';

const cfg = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
const NOW = 1_800_000_000;
const H = 3600;

const snap = (vendor: Vendor, window: string, usedPct: number, resetsIn: number | null, dur?: number): Snapshot => ({
  vendor, window, usedPct, resetsAt: resetsIn == null ? null : NOW + resetsIn, durationMins: dur ?? null, observedAt: NOW, source: 'test',
});

const verdicts = (snaps: Snapshot[]) =>
  Object.fromEntries((['claude', 'codex', 'agy'] as Vendor[]).map((v) => [v, judgeVendor(v, snaps, cfg, NOW)])) as any;

test('weekly window is judged on pace, not raw percent', () => {
  // 50% used with 1 day left of 7: 6/7 elapsed, way under pace -> surplus (expires soon).
  assert.equal(judgeWindow(snap('claude', 'seven_day', 50, 20 * H), cfg, NOW).state, 'surplus');
  // 50% used with 6 days left: only 1/7 elapsed, reserve 20% -> red.
  assert.equal(judgeWindow(snap('claude', 'seven_day', 50, 6 * 24 * H), cfg, NOW).state, 'red');
  // 30% used, 3.5 days in: 0.5 - 0.3 - 0.2 = 0 -> green (boundary).
  assert.equal(judgeWindow(snap('claude', 'seven_day', 30, 3.5 * 24 * H), cfg, NOW).state, 'green');
  // 38% used, 3.5 days in: -0.08 -> amber.
  assert.equal(judgeWindow(snap('claude', 'seven_day', 38, 3.5 * 24 * H), cfg, NOW).state, 'amber');
});

test('5-hour window uses absolute thresholds and resets', () => {
  assert.equal(judgeWindow(snap('claude', 'five_hour', 40, 4 * H), cfg, NOW).state, 'green');
  assert.equal(judgeWindow(snap('claude', 'five_hour', 80, 1 * H), cfg, NOW).state, 'amber');
  assert.equal(judgeWindow(snap('claude', 'five_hour', 95, 1 * H), cfg, NOW).state, 'red');
  const reset = judgeWindow(snap('claude', 'five_hour', 99, -60), cfg, NOW);
  assert.equal(reset.state, 'green');
  assert.equal(reset.stale, true);
});

test('vendor surplus needs every other window green', () => {
  const v = judgeVendor('claude', [snap('claude', 'seven_day', 40, 10 * H), snap('claude', 'five_hour', 20, 3 * H)], cfg, NOW);
  assert.equal(v.state, 'surplus');
  const v2 = judgeVendor('claude', [snap('claude', 'seven_day', 40, 10 * H), snap('claude', 'five_hour', 95, 3 * H)], cfg, NOW);
  assert.equal(v2.state, 'red');
});

test('no data uses the configured unknown state', () => {
  assert.equal(judgeVendor('claude', [], cfg, NOW).state, 'green');
  assert.equal(judgeVendor('codex', [], cfg, NOW).state, 'amber');
});

test('routing follows Claude state', () => {
  const green = verdicts([snap('claude', 'seven_day', 30, 3.5 * 24 * H)]);
  assert.equal(route({ cls: 'quick_edit' }, green, cfg).pick?.model, 'sonnet');
  assert.equal(route({ cls: 'feature' }, green, cfg).pick?.model, 'opus');

  const amber = verdicts([snap('claude', 'seven_day', 38, 3.5 * 24 * H)]);
  assert.equal(route({ cls: 'quick_edit' }, amber, cfg).pick?.vendor, 'codex');
  // Deep model is never used while Claude is amber.
  assert.equal(route({ cls: 'long_build' }, amber, cfg).pick?.model, 'opus');

  const red = verdicts([snap('claude', 'seven_day', 90, 3 * 24 * H)]);
  const d = route({ cls: 'feature' }, red, cfg);
  assert.equal(d.pick?.vendor, 'codex');
  assert.ok(d.reasons.some((r) => r.includes('claude is red')));
});

test('overrides send math to Codex Astra and bulk to Luna regardless of Claude', () => {
  const green = verdicts([snap('claude', 'seven_day', 10, 3.5 * 24 * H), snap('codex', 'secondary', 10, 3.5 * 24 * H)]);
  assert.equal(route({ cls: 'math' }, green, cfg).pick?.model, 'gpt-6.2-astra');
  assert.equal(route({ cls: 'math' }, green, cfg).reviewer?.vendor, 'claude');
  assert.equal(route({ cls: 'bulk' }, green, cfg).pick?.model, 'gpt-6-luna');
});

test('surplus promotes to Fable', () => {
  const surplus = verdicts([snap('claude', 'seven_day', 40, 10 * H)]);
  assert.equal(route({ cls: 'feature' }, surplus, cfg).pick?.model, 'fable');
  assert.equal(route({ cls: 'quick_edit' }, surplus, cfg).pick?.model, 'sonnet');
});

test('a red override vendor falls through to the next choice', () => {
  const v = verdicts([snap('claude', 'seven_day', 10, 3.5 * 24 * H), snap('codex', 'primary', 99, H)]);
  const d = route({ cls: 'math' }, v, cfg);
  assert.equal(d.pick?.vendor, 'claude');
  assert.notEqual(d.reviewer?.vendor, 'claude');
});

test('everything red queues unless overflow is enabled', () => {
  const all = [snap('claude', 'five_hour', 99, H), snap('codex', 'primary', 99, H), snap('agy', 'five_hour', 99, H)];
  const v = verdicts(all);
  assert.equal(route({ cls: 'feature' }, v, cfg).pick, null);
  const on = { ...cfg, overflow: { ...cfg.overflow, enabled: true } };
  const d = route({ cls: 'feature' }, v, on, 30);
  assert.equal(d.pick?.billing, 'api');
  assert.equal(d.pick?.vendor, 'claude'); // overflow is Claude only
  assert.equal(route({ cls: 'quick_edit' }, v, on, 30).pick?.vendor, 'claude');
});

test('red on pace alone still runs where an account has room, instead of waiting for a reset', () => {
  // Claude 60% used one day into the week (ahead of pace: red), Codex and Antigravity at their limits.
  const v = verdicts([snap('claude', 'seven_day', 60, 6 * 24 * H), snap('codex', 'primary', 99, H), snap('agy', 'five_hour', 99, H)]);
  assert.equal(v.claude.state, 'red');
  const d = route({ cls: 'feature' }, v, cfg);
  assert.equal(d.pick?.vendor, 'claude');
  assert.equal(d.pick?.billing, 'subscription');
  assert.notEqual(d.pick?.tier, 'deep');
  assert.ok(d.reasons.some((r) => r.includes('still has room')));
  // An account that was refused (limit hit) has no room, and neither has a vendor set aside for this task.
  const hit = verdicts([snap('claude', 'limit_hit', 100, 6 * 24 * H), snap('codex', 'primary', 99, H), snap('agy', 'five_hour', 99, H)]);
  assert.equal(route({ cls: 'feature' }, hit, cfg).pick, null);
  assert.equal(route({ cls: 'feature' }, { ...v, claude: { ...v.claude, off: true } }, cfg).pick, null);
});

test('reviewer is always a different vendor', () => {
  const v = verdicts([]);
  for (const cls of Object.keys(cfg.routes)) {
    const d = route({ cls }, v, cfg);
    if (d.pick && d.reviewer) assert.notEqual(d.pick.vendor, d.reviewer.vendor, cls);
  }
});

test('keyword classifier', () => {
  assert.equal(classify('fix the nav overlap on the landing page', cfg).cls, 'ui');
  assert.equal(classify('speed up the preflop solver', cfg).cls, 'math');
  assert.equal(classify('add a SwiftUI settings screen', cfg).cls, 'ios');
  assert.equal(classify('do the thing', cfg).cls, 'feature');
});

test('every route ref resolves to a configured model', () => {
  for (const [cls, r] of Object.entries<any>(cfg.routes)) {
    for (const k of ['green', 'amber', 'red', 'override', 'review']) {
      if (!r[k]) continue;
      const [v, tier] = r[k].split('.');
      assert.ok(cfg.models[v]?.[tier], `${cls}.${k} -> ${r[k]}`);
    }
  }
});

test('parsers: Claude status line, rate_limit_event, Codex app-server, agy text', () => {
  const sl = parseStatusline({ rate_limits: { five_hour: { used_percentage: 12.5, resets_at: NOW + 3 * H }, seven_day: { used_percentage: 63, resets_at: NOW + 2 * 86400 } } }, NOW, 'mbp');
  assert.equal(sl.length, 2);
  assert.equal(sl[1].usedPct, 63);
  assert.equal(sl[0].source, 'statusline:mbp');

  const ev = parseRateLimitEvent({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.4, resetsAt: NOW + 86400 } } } }, NOW);
  assert.equal(ev[0].usedPct, 40);

  const cx = parseRateLimits({ rateLimits: { primary: { usedPercent: 22, windowDurationMins: 300, resetsAt: NOW + H }, secondary: { usedPercent: 51, windowDurationMins: 10080, resetsAt: NOW + 4 * 86400 } } }, NOW);
  assert.deepEqual(cx.map((s) => [s.window, s.usedPct]), [['primary', 22], ['secondary', 51]]);
  const byId = parseRateLimits({ rateLimits: { primary: { usedPercent: 1 } }, rateLimitsByLimitId: { codex: { primary: { usedPercent: 33 } } } }, NOW);
  assert.equal(byId[0].usedPct, 33);

  const agy = parseUsage('Usage\nSession (5-hour)\n  Gemini 4 Neon: 35% used, resets in 2h 10m\nWeekly\n  Gemini 4 Neon: 60% remaining', NOW);
  const five = agy.find((s) => s.window === 'five_hour')!;
  assert.equal(five.usedPct, 35);
  assert.equal(five.resetsAt, NOW + 2 * H + 600);
  assert.equal(agy.find((s) => s.window === 'weekly')!.usedPct, 40);
  const real = parseUsage('Gemini Models\tWeekly Limit Remaining\t64%\t2026-12-17T03:43:38Z\nGemini Models\tFive Hour Limit Remaining\t100%\t2026-12-11T14:04:44Z\nClaude and GPT models\tWeekly Limit Remaining\t10%\t\n', NOW);
  assert.equal(real.length, 2);
  const wk = real.find((s) => s.window === 'weekly')!;
  assert.equal(wk.usedPct, 36);
  assert.equal(wk.resetsAt, Date.parse('2026-12-17T03:43:38Z') / 1000);
});

test('store keeps latest snapshot per window and dedupes repeats', () => {
  const s = new Store(':memory:');
  s.addSnapshot(snap('claude', 'seven_day', 10, H));
  s.addSnapshot({ ...snap('claude', 'seven_day', 10, H), observedAt: NOW + 5 });
  s.addSnapshot({ ...snap('claude', 'seven_day', 20, H), observedAt: NOW + 10 });
  const l = s.latest();
  assert.equal(l.length, 1);
  assert.equal(l[0].usedPct, 20);
  assert.equal(s.history('claude', 'seven_day', 0).length, 2);
});
