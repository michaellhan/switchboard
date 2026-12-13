// Extra model sources beyond the three subscriptions: a hosted OpenAI-compatible API (OpenUncensored) and local
// Ollama models. They run through the Codex CLI, so they get the same sandbox and approvals as Codex, and they
// are used only when the user picks one for a task. Configured in config/routing.json under "extra".
import { readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface ExtraCfg {
  name: string;
  base_url: string;
  key_file?: string;        // hosted: the user puts the API key in this file; it never goes in the repo
  monthly_cap_usd?: number; // hosted: no new task starts once this month's spend reaches it
  max_running?: number;     // local: tasks at once (one model fits in memory)
  uncensored?: boolean;      // abliterated/uncensored models: offered by the composer's Uncensored switch
  top?: string[];           // listed first in the dashboard's model picker
  match?: string;           // only offer model ids matching this pattern (for sources that list hundreds)
  install?: LocalModel[];   // local: models bin/local-models.sh downloads and prepares on this Mac
  planned?: LocalModel[];   // local: for a Mac with more memory; listed, not downloaded
}
// id: switchboard's name for the prepared model. from: the Ollama model it is built on. num_ctx: context window
// (Codex's instructions and tools alone need about 12k tokens; Ollama's default of 4k is too small).
export interface LocalModel { id: string; from: string; num_ctx: number; size_gb: number; needs_gb?: number; note?: string }
export type Price = { in: number; out: number }; // USD per token

export function extras(cfg: any): Record<string, ExtraCfg> {
  return Object.fromEntries(Object.entries<any>(cfg?.extra ?? {}).filter(([k, v]) => /^[a-z]\w*$/.test(k) && v?.base_url));
}
export type ModelOpt = { vendor: string; model: string };
/** The composer's Uncensored switch: every model of an uncensored source that a worker offers now (featured
 *  ones first), and the default, the first of cfg.extra.uncensored_default that is available. */
/** Your choices for the Uncensored switch, set in Settings: the model to use, and a different one for some kinds
 *  of task. Each is "source/model". */
export interface UncSettings { default?: string | null; byKind?: Record<string, string> }
export function uncensored(cfg: any, state: Record<string, { models: string[]; top: string[] }>, settings: UncSettings = {}): {
  default: ModelOpt | null; options: ModelOpt[]; chosen: string | null; byKind: Record<string, string>;
} {
  const options: ModelOpt[] = [];
  for (const [id, e] of Object.entries(extras(cfg))) {
    const s = state[id];
    if (!e.uncensored || !s) continue;
    const top = s.top.filter((m) => s.models.includes(m));
    for (const model of [...top, ...s.models.filter((m) => !top.includes(m)).sort()]) options.push({ vendor: id, model });
  }
  const find = (k: unknown) => options.find((o) => `${o.vendor}/${o.model}` === k);
  const pref: string[] = [...(settings.default ? [settings.default] : []), ...(cfg?.extra?.uncensored_default ?? [])];
  const def = pref.map(find).find(Boolean) ?? options[0] ?? null;
  // Picks for models no worker offers now are kept in the settings but not used.
  const byKind = Object.fromEntries(Object.entries(settings.byKind ?? {}).filter(([, k]) => find(k)));
  return { default: def, options, chosen: settings.default ?? null, byKind };
}
/** The model the Uncensored switch's Auto choice runs a task of this kind on. */
export function uncensoredFor(u: { default: ModelOpt | null; options: ModelOpt[]; byKind: Record<string, string> }, cls: string): ModelOpt | null {
  const k = u.byKind[cls];
  return (k && u.options.find((o) => `${o.vendor}/${o.model}` === k)) || u.default;
}
export const isExtra = (cfg: any, vendor: unknown): vendor is string => typeof vendor === 'string' && Object.hasOwn(extras(cfg), vendor);
export const keyEnv = (id: string) => `SB_EXTRA_${id.toUpperCase()}_KEY`;

export function readKey(e: ExtraCfg): string {
  if (!e.key_file) return '';
  try { return readFileSync(e.key_file.replace(/^~/, homedir()), 'utf8').replace(/[^A-Za-z0-9_.-]/g, ''); } catch { return ''; } // a pasted key can carry stray characters
}

// Flags that teach a Codex app-server about each extra provider.
export function codexArgs(cfg: any): string[] {
  const a: string[] = [];
  for (const [id, e] of Object.entries(extras(cfg))) {
    const set = (k: string, v: string) => a.push('-c', `model_providers.${id}.${k}=${JSON.stringify(v)}`);
    set('name', e.name); set('base_url', e.base_url); set('wire_api', 'responses');
    if (e.key_file) set('env_key', keyEnv(id));
  }
  return a;
}
// A Codex profile of their own: the user's Codex plugins, MCP servers and instructions add over 100k tokens to
// every request, which overflows a local model and is billed per token on a hosted one.
export function codexHome(): string {
  const d = join(homedir(), '.switchboard', 'codex-extra');
  mkdirSync(d, { recursive: true });
  return d;
}
export function codexEnv(cfg: any): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [id, e] of Object.entries(extras(cfg))) { const k = readKey(e); if (k) env[keyEnv(id)] = k; }
  return env;
}

// The provider's model list: ids it can run now, and prices where it publishes them.
export async function listModels(e: ExtraCfg, fetchFn: typeof fetch = fetch): Promise<{ ids: string[]; price: Record<string, Price> }> {
  const r = await fetchFn(`${e.base_url}/models`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${e.base_url}/models: HTTP ${r.status}`);
  const ids: string[] = [], price: Record<string, Price> = {};
  for (const m of ((await r.json()) as any)?.data ?? []) {
    const id = typeof m?.id === 'string' ? m.id : '';
    // OpenUncensored marks some models unavailable that answer fine (Kimi K3.1 Pro and Ergo, 2026-12-13), so a
    // featured model is kept whatever the flag says; others marked unavailable are left out.
    if (!id || (m.available === false && !(e.top ?? []).includes(id)) || /embed/i.test(id)) continue;
    ids.push(id);
    const p = { in: Number(m.pricing?.prompt), out: Number(m.pricing?.completion) };
    if (p.in >= 0 && p.out >= 0) price[id] = p;
  }
  return { ids, price };
}
// A local source offers only the models prepared for it, not everything Ollama happens to hold.
export function allowed(e: ExtraCfg, ids: string[]): string[] {
  const own = [...(e.install ?? []), ...(e.planned ?? [])].map((m) => m.id);
  if (own.length) return ids.filter((id) => own.includes(id));
  const re = e.match ? new RegExp(e.match, 'i') : null;
  return re ? ids.filter((id) => re.test(id)) : ids;
}
export const costUsd = (p: Price | undefined, inTok: number, outTok: number) => (p ? inTok * p.in + outTok * p.out : 0);

// Whether a task pinned to an extra model can start on this worker now.
export function planExtra(x: {
  id: string; e: ExtraCfg; model: string | null; exclude: string[];
  worker: { vendors?: string[]; models?: Record<string, string[]> }; spent: number; running: number;
}): { ok: true; billing: 'api' | 'local'; budgetUsd: number } | { ok: false; why: string } {
  const { id, e, model } = x;
  if (!model) return { ok: false, why: `no model chosen for ${e.name}` };
  if (x.exclude.includes(id)) return { ok: false, why: `${e.name} hit a limit` };
  if (!(x.worker.vendors ?? []).includes(id)) return { ok: false, why: `${e.name} is not set up on this Mac` };
  const offered = x.worker.models?.[id];
  if (offered && !offered.includes(model)) return { ok: false, why: `${e.name} doesn't offer ${model} on this Mac` };
  if (e.max_running && x.running >= e.max_running) return { ok: false, why: `${e.name} runs ${e.max_running} task at a time` };
  if (e.monthly_cap_usd == null) return { ok: true, billing: 'local', budgetUsd: 0 };
  const left = e.monthly_cap_usd - x.spent;
  if (left <= 0) return { ok: false, why: `${e.name} reached its $${e.monthly_cap_usd} cap for this month` };
  return { ok: true, billing: 'api', budgetUsd: Math.min(5, left) };
}
