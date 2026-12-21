// Picks vendor + model for a task from the routing table and the current quota verdicts.
import type { State, Vendor, VendorVerdict } from './pace.ts';

export interface Pick {
  vendor: Vendor;
  tier: string;
  model: string;
  billing: 'subscription' | 'api';
}

export interface Decision {
  taskClass: string;
  classifiedBy: 'given' | 'keywords' | 'default';
  pick: Pick | null;
  reviewer: Pick | null;
  fallbacks: Pick[];
  reasons: string[];
}

const usable = (s: State) => s === 'green' || s === 'surplus' || s === 'amber' || s === 'unknown';

/** Whether some account of the vendor can still run a task now: red on pace (ahead of the week) steers work away,
 *  but only an account at its limit (refused, or a window full) can't take one. */
export function hasRoom(v: VendorVerdict, cfg: any): boolean {
  if (v.off || v.out) return false;
  const hard = (cfg.pace?.hard_red_used ?? 0.98) * 100;
  const accounts = v.accounts ?? [{ windows: v.windows, out: false }];
  return accounts.some((a) => !a.out && !a.windows.some((w) => !w.stale && w.usedPct >= hard));
}

export function classify(task: string, cfg: any): { cls: string; by: Decision['classifiedBy'] } {
  const t = ` ${task.toLowerCase()} `;
  for (const [cls, words] of Object.entries(cfg.classify)) {
    if (cls.startsWith('_')) continue;
    if ((words as string[]).some((w) => t.includes(w))) return { cls, by: 'keywords' };
  }
  return { cls: 'feature', by: 'default' };
}

function resolve(ref: string, cfg: any, billing: Pick['billing'] = 'subscription'): Pick {
  const [vendor, tier] = ref.split('.') as [Vendor, string];
  const model = cfg.models?.[vendor]?.[tier];
  if (!model) throw new Error(`routing.json: unknown model ref ${ref}`);
  return { vendor, tier, model, billing };
}

// Claude's column decides the plan: when Claude is flush, work stays on Claude.
function column(claude: State): 'green' | 'amber' | 'red' {
  if (claude === 'surplus' || claude === 'green' || claude === 'unknown') return 'green';
  return claude === 'amber' ? 'amber' : 'red';
}

export function route(
  task: { text?: string; cls?: string },
  verdicts: Record<Vendor, VendorVerdict>,
  cfg: any,
  overflowLeftUsd = 0,
  cost?: (cls: string, vendor: Vendor) => Record<string, number>, // learned % of each window one task uses
): Decision {
  const reasons: string[] = [];
  let taskClass = task.cls ?? '';
  let classifiedBy: Decision['classifiedBy'] = 'given';
  if (!taskClass || !cfg.routes[taskClass]) {
    const c = classify(task.text ?? '', cfg);
    taskClass = c.cls;
    classifiedBy = c.by;
  }
  const r = cfg.routes[taskClass];
  const claudeState = verdicts.claude.state;
  const col = column(claudeState);
  reasons.push(`task class ${taskClass} (${classifiedBy}); Claude is ${claudeState}`);

  const order: string[] = [];
  if (r.override) {
    order.push(r.override);
    reasons.push(`${r.override} is preferred for ${taskClass} regardless of quota`);
  }
  order.push(r[col]);
  // Surplus: weekly Claude balance expires soon, so promote to the deep model when the route uses Claude.
  if (claudeState === 'surplus' && r[col]?.startsWith('claude.') && taskClass !== 'quick_edit') {
    order.unshift('claude.deep');
    reasons.push('Claude weekly balance expires within a day: promoting to the deep model');
  }
  for (const c of ['green', 'amber', 'red']) if (r[c]) order.push(r[c]);
  for (const v of cfg.fallback_order as Vendor[]) {
    const tier = Object.keys(cfg.models[v])[0];
    order.push(`${v}.${tier}`);
  }

  const seen = new Set<string>();
  const candidates: Pick[] = [];
  for (const ref of order) {
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const p = resolve(ref, cfg);
    const vs = verdicts[p.vendor].state;
    if (!usable(vs)) {
      reasons.push(`skip ${ref}: ${p.vendor} is ${vs}`);
      continue;
    }
    if (p.vendor === 'claude' && p.tier === 'deep' && !['green', 'surplus'].includes(claudeState)) {
      reasons.push(`skip ${ref}: deep model needs Claude ${cfg.deep_requires}`);
      continue;
    }
    // Don't start a task on a vendor it would likely run out of midway (learned from earlier tasks).
    const est = cost?.(taskClass, p.vendor) ?? {};
    const short = verdicts[p.vendor].windows.find((w) => !w.stale && est[w.key] != null && w.usedPct + est[w.key] >= cfg.pace.hard_red_used * 100);
    if (short) {
      reasons.push(`skip ${ref}: a ${taskClass} task usually uses ${Math.round(est[short.key])}% of ${short.key} and only ${Math.round(100 - short.usedPct)}% is left`);
      continue;
    }
    candidates.push(p);
  }

  let pick = candidates[0] ?? null;
  // Every subscription is red, but some only because it is ahead of its weekly pace: run there rather than wait days
  // for a reset (or pay for the API) while an account still has room.
  if (!pick) {
    for (const ref of order) {
      if (!ref) continue;
      const p = resolve(ref, cfg);
      if (p.tier === 'deep' || !hasRoom(verdicts[p.vendor], cfg)) continue;
      pick = p;
      reasons.push(`every subscription is red, but ${p.vendor}${verdicts[p.vendor].account ? ` account ${verdicts[p.vendor].account}` : ''} still has room: using ${ref}`);
      break;
    }
  }
  if (!pick) {
    if (cfg.overflow?.enabled && overflowLeftUsd > 0) {
      // API overflow is Claude only: use the route's Claude model if it has one, else the fast one.
      const ref = [r.override, r.green, r.amber, r.red].find((x: string) => x?.startsWith('claude.')) ?? 'claude.fast';
      pick = resolve(ref === 'claude.deep' ? 'claude.default' : ref, cfg, 'api');
      reasons.push(`all subscriptions red: API overflow ($${overflowLeftUsd.toFixed(2)} left this month)`);
    } else {
      reasons.push('No subscription has enough quota for this task. Switchboard will retry automatically.');
    }
  }

  const reviewer = pick ? pickReviewer(pick, verdicts, cfg, taskClass) : null;
  return { taskClass, classifiedBy, pick, reviewer, fallbacks: candidates.slice(1, 4), reasons };
}

/** The reviewer: a different vendor from the implementer, the route's preference first, then Claude, Codex, Antigravity. */
export function pickReviewer(pick: Pick, verdicts: Record<Vendor, VendorVerdict>, cfg: any, taskClass: string): Pick | null {
  const r = cfg.routes[taskClass] ?? {};
  for (const ref of [...(r.review ? [r.review] : []), 'claude.default', 'codex.fast', 'agy.default']) {
    const p = resolve(ref, cfg);
    if (p.vendor !== pick.vendor && usable(verdicts[p.vendor].state)) return p;
  }
  return null;
}
