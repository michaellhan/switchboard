// One request run as several coordinated tasks.
//
// Race: the request goes to two vendors at once, each in its own worktree, each stopping before the merge. A
// judge (a third vendor when one has quota) reads both results and says, in plain words, which is better; that
// one goes through the normal finish (review, merge, deploy) and the other is discarded.
//
// Split: a planner breaks the request into 2 to 5 parts that own different files. The parts run side by side
// as child tasks, each stopping before the merge; an integration task then merges their branches, checks the
// whole, and finishes as one change.
//
// The task the user sees (the parent) never runs on a worker: its status, result and diff mirror the group.
// The children are ordinary tasks with `parent` set, which keeps them out of the task list.
//
// Both lean on one small mechanism, usable on its own: a task on "hold" stops once its work is committed and
// tested (status done_local, branch and worktree kept); it is later sent back to finish, or its Mac is told to
// discard it. The worker reads `hold`, `finish` and `merge` from the plan (see onPlan below).
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ctx, Feature } from './index.ts';
import { ACTIVE, type Task } from '../tasks.ts';
import { judgeVendor, type Vendor, type VendorVerdict } from '../pace.ts';

const VENDORS: Vendor[] = ['claude', 'codex', 'agy'];
const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const who = (v: string | null | undefined) => (v ? NAMES[v] ?? v : 'An agent');
const WORKING = ['queued', ...ACTIVE] as string[];
const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });
const first = (s: string | null | undefined, n = 200) => (s ?? '').trim().split('\n')[0].slice(0, n);
const titleOf = (t: Task) => t.title ?? first(t.prompt, 80);

// =============================================================================
// Parsers: the judge and the planner answer in JSON, usually with some prose around it.
// =============================================================================

/** Every JSON object found in a text, outermost first: the whole text, fenced blocks, then balanced braces. */
export function jsonObjects(text: string): any[] {
  const out: any[] = [];
  const seen = new Set<string>();
  const tryAdd = (s: string) => {
    try {
      const j = JSON.parse(s);
      if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
      const key = JSON.stringify(j);
      if (!seen.has(key)) { seen.add(key); out.push(j); }
      return true;
    } catch { return false; }
  };
  const src = String(text ?? '');
  tryAdd(src.trim());
  for (const m of src.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) tryAdd(m[1].trim());
  // Balanced { … } runs, skipping braces inside strings.
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < src.length; j++) {
      const c = src[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) { end = j; break; }
    }
    if (end < 0) break;
    if (tryAdd(src.slice(i, end + 1))) i = end; // a parsed object's inner braces are not objects of their own
  }
  return out;
}

export interface Verdict { winner: 'A' | 'B' | 'neither'; a: string; b: string; why: string; risk: string }

const text = (x: unknown, max = 1500): string =>
  (Array.isArray(x) ? x.map((y) => text(y, max)).filter(Boolean).join(' ') : typeof x === 'string' ? x : x == null ? '' : typeof x === 'object' ? '' : String(x)).trim().slice(0, max);

/** The judge's answer. Null when no winner can be read from it. */
export function parseVerdict(answer: string): Verdict | null {
  for (const j of jsonObjects(answer)) {
    const raw = text(j.winner ?? j.pick ?? j.choice ?? j.verdict, 40).toLowerCase().replace(/[^a-z]/g, ' ').trim();
    const winner = /^(attempt |candidate |option )?a$/.test(raw) ? 'A' : /^(attempt |candidate |option )?b$/.test(raw) ? 'B'
      : /^(neither|none|no winner|no one|nobody|both fail.*)$/.test(raw) ? 'neither' : null;
    if (!winner) continue;
    const risk = text(j.risk ?? j.risks);
    return {
      winner, a: text(j.attempt_a ?? j.a ?? j.summary_a), b: text(j.attempt_b ?? j.b ?? j.summary_b),
      why: text(j.why ?? j.explanation ?? j.reason ?? j.reasoning), risk: /^(none|no|nothing|n\/a|no risks?)\.?$/i.test(risk) ? '' : risk,
    };
  }
  return null;
}

export interface PlanPart { title: string; prompt: string; owns: string[] }
export type SplitPlan = { split: true; reason: string; parts: PlanPart[]; integration: string } | { split: false; reason: string };

const cleanPath = (p: string) => p.trim().replace(/^\.?\/+/, '').replace(/\/\*+$/, '/').replace(/\/{2,}/g, '/');
/** True when one path is the other, or lies inside it. */
const within = (p: string, q: string) => p === q || p.startsWith(q.endsWith('/') ? q : `${q}/`) || `${p}/` === q;
/** The first path two parts would both own, if any. */
export function overlap(parts: PlanPart[]): string | null {
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    for (const p of parts[i].owns) for (const q of parts[j].owns) if (within(p, q) || within(q, p)) return p.length >= q.length ? p : q;
  }
  return null;
}

/** The planner's answer. Null when it can't be read; a plan that breaks the rules comes back as "don't split". */
export function parsePlan(answer: string): SplitPlan | null {
  for (const j of jsonObjects(answer)) {
    if (j.split === false || j.split === 'false' || j.split === 'no') return { split: false, reason: text(j.reason ?? j.why, 400) || 'the planner found no clean way to split it' };
    if (!Array.isArray(j.parts)) continue;
    const parts: PlanPart[] = j.parts.filter((p: any) => p && typeof p === 'object').map((p: any) => ({
      title: text(p.title ?? p.name, 100), prompt: text(p.prompt ?? p.task ?? p.description, 6000),
      owns: (Array.isArray(p.owns ?? p.files ?? p.areas) ? (p.owns ?? p.files ?? p.areas) : []).filter((x: any) => typeof x === 'string').map(cleanPath).filter(Boolean).slice(0, 40),
    }));
    if (parts.length < 2) return { split: false, reason: 'the planner found fewer than two independent parts' };
    if (parts.length > 5) return { split: false, reason: `the planner wanted ${parts.length} parts, more than the five that can be kept apart safely` };
    const hollow = parts.find((p) => !p.title || !p.prompt || !p.owns.length);
    if (hollow) return { split: false, reason: `the plan left a part without ${!hollow.title ? 'a title' : !hollow.prompt ? 'instructions' : 'files of its own'}` };
    const both = overlap(parts);
    if (both) return { split: false, reason: `two parts would both change ${both}, so they could not be built apart` };
    return { split: true, reason: text(j.reason ?? j.why, 400), parts, integration: text(j.integration ?? j.integration_note ?? j.note, 2000) };
  }
  return null;
}

/** A cheap guess at whether a request is several separate jobs. Only ever a suggestion: Split must be turned on by hand. */
export function suggestSplit(prompt: string): { split: boolean; why: string } {
  const p = String(prompt ?? '');
  const items = p.split('\n').filter((l) => /^\s*(\d+[.)]|[-*•])\s+\S/.test(l)).length;
  if (items >= 3 && p.length >= 200) return { split: true, why: `it lists ${items} separate things to do` };
  const joins = (p.match(/\b(and also|as well as|in addition|separately|plus a|plus the|on top of that)\b|;\s/gi) ?? []).length;
  if (p.length >= 600 && joins >= 3) return { split: true, why: 'it reads like several separate jobs' };
  return { split: false, why: '' };
}

// =============================================================================
// Who races and who judges.
// =============================================================================

const RANK: Record<string, number> = { surplus: 4, green: 3, unknown: 2, amber: 1, red: 0 };
/** How much a vendor has to spare: its state first, then the smallest share left in any of its windows. */
export function spare(v: VendorVerdict | undefined): number {
  if (!v) return 0;
  const left = v.windows.filter((w) => !w.stale).map((w) => 100 - w.usedPct);
  return RANK[v.state] * 1000 + (left.length ? Math.min(...left) : 50);
}

/** The two vendors for a race: the ones named, else the user's pick plus the best other, else the two with the
 *  most quota to spare. Fewer than two usable vendors: an empty list (no race). */
export function pickContenders(v: Record<string, VendorVerdict>, offered: string[], o: { vendors?: unknown; pin?: string | null } = {}): string[] {
  const usable = VENDORS.filter((x) => offered.includes(x) && v[x]?.state !== 'red').sort((x, y) => spare(v[y]) - spare(v[x]));
  if (Array.isArray(o.vendors) && o.vendors.length === 2 && o.vendors.every((x) => VENDORS.includes(x as Vendor))) {
    // A named vendor that no Mac with this project offers would never start: the best other one stands in.
    const named = (o.vendors as string[]).filter((x) => offered.includes(x));
    const out = [...named, ...usable.filter((x) => !named.includes(x))].slice(0, 2);
    return out.length === 2 ? out : [];
  }
  if (o.pin && VENDORS.includes(o.pin as Vendor)) {
    const other = usable.find((x) => x !== o.pin);
    return other && offered.includes(o.pin) ? [o.pin, other] : [];
  }
  return usable.length >= 2 ? usable.slice(0, 2) : [];
}

const STRONGEST = ['deep', 'default', 'fast', 'bulk'];
export interface JudgePick { vendor: string; model: string; same: boolean }
/** The judge: a third vendor when one has quota; otherwise the contender vendor with more to spare, on its
 *  strongest model that wrote neither attempt. `same` says a model that wrote an attempt had to be used. */
export function pickJudge(v: Record<string, VendorVerdict>, offered: string[], wrote: { vendor: string | null; model: string | null }[], cfg: any, asked?: unknown): JudgePick | null {
  const models = (vendor: string): string[] => {
    const m = cfg.models?.[vendor] ?? {};
    const tiers = [...STRONGEST.filter((t) => m[t]), ...Object.keys(m).filter((t) => !STRONGEST.includes(t))];
    // Claude's deep model is only for when Claude has plenty left, as in routing.
    return [...new Set(tiers.filter((t) => !(vendor === 'claude' && t === 'deep' && !['green', 'surplus'].includes(v.claude?.state ?? ''))).map((t) => m[t] as string))];
  };
  const pick = (vendor: string, tier?: string): JudgePick | null => {
    const all = tier && cfg.models?.[vendor]?.[tier] ? [cfg.models[vendor][tier] as string] : models(vendor);
    if (!all.length) return null;
    const used = wrote.filter((w) => w.vendor === vendor).map((w) => w.model);
    const fresh = all.find((m) => !used.includes(m));
    return { vendor, model: fresh ?? all[0], same: !fresh };
  };
  if (typeof asked === 'string' && asked) { // "codex" or "codex.fast": named by the caller (tests, or a pin)
    const [vendor, tier] = asked.split('.');
    if (VENDORS.includes(vendor as Vendor)) return pick(vendor, tier);
  }
  const bySpare = (xs: string[]) => [...xs].sort((x, y) => spare(v[y]) - spare(v[x]));
  const ok = (x: string) => offered.includes(x) && v[x]?.state !== 'red';
  const third = bySpare(VENDORS.filter((x) => ok(x) && !wrote.some((w) => w.vendor === x)))[0];
  if (third) return pick(third);
  const theirs = [...new Set(wrote.map((w) => w.vendor).filter((x): x is string => !!x && VENDORS.includes(x as Vendor)))];
  const one = bySpare(theirs.filter(ok))[0] ?? bySpare(theirs.filter((x) => offered.includes(x)))[0] ?? bySpare(theirs)[0];
  return one ? pick(one) : null;
}

// =============================================================================
// Prompts.
// =============================================================================

export function judgePrompt(request: string, sides: { slot: string; vendor: string | null; model: string | null; tests: string; testOut: string; summary: string; stat: string; diff: string; file: string }[]): string {
  const side = (s: (typeof sides)[number]) => [
    `## Attempt ${s.slot} (by ${who(s.vendor)}${s.model ? `, ${s.model}` : ''})`,
    `Tests: ${s.tests === 'passed' ? 'passed' : s.tests === 'failed' ? 'FAILED' : 'the project has no tests'}${s.tests === 'failed' && s.testOut ? `\n${s.testOut.slice(-700)}` : ''}`,
    `What its agent says it did:\n${s.summary.slice(0, 1400) || '(it left no summary)'}`,
    `Its change: ${s.stat || 'size unknown'}. The whole diff is in the attached file ${s.file}${s.diff.length > 4200 ? '; it starts like this' : ''}:\n${s.diff.slice(0, 4200) || '(no diff recorded)'}`,
  ].join('\n\n');
  return [
    'You are the judge of a race. Two coding agents were given the same request and worked apart from each other. Decide which attempt should be merged into the project, or that neither is good enough. Change nothing: read, think, answer.',
    `## The request\n${request.slice(0, 3000)}`,
    ...sides.map(side),
    '## How to judge',
    'Read both diffs to the end (the attached files hold all of each). Ask of each attempt: does it do what was asked, all of it, correctly? Do the tests pass? Is it the smaller and safer change? Is anything risky: lost data, security, money, something else breaking? Pick the one you would rather have live. If both would do harm or miss the point, say neither.',
    'The person who asked does not read code. Write for them: plain words and short sentences, no code, no jargon, and file names only when they help. Say what each attempt really changes for them, and why the winner is the better one.',
    'Answer with only this JSON and nothing else:',
    '{"winner": "A" or "B" or "neither", "attempt_a": "two or three plain sentences on what attempt A did", "attempt_b": "the same for attempt B", "why": "two to four plain sentences on why the winner is better, or why neither is good enough", "risk": "anything the person should know before this goes live, or an empty string"}',
  ].join('\n\n');
}

export function plannerPrompt(request: string): string {
  return [
    'You are planning how to split a task so that several coding agents can build it at the same time, each in its own copy of this project, without getting in each other\'s way. Change nothing: read the project, then answer.',
    `## The task\n${request.slice(0, 12000)}`,
    '## Rules',
    'Split it into 2 to 5 parts only if the parts are truly independent: each part owns its own files or folders, no file is owned by two parts, and each part can be built and checked before the others are finished. If the task is small, or its pieces all touch the same files, do not split it: say so.',
    'For each part give a short title, a prompt telling an agent exactly what to build (it will also see the whole task, so keep it under 120 words), and the files or folders it owns as paths from the project root (a folder ends with /). List the parts in the order their work should be combined, foundations first. Add an integration note: what has to be wired together or checked once all the parts are merged.',
    'The note below asks for a plan as your final message. Here that plan is this JSON and nothing else, under 4500 characters:',
    '{"split": true, "reason": "one plain sentence on why this split works", "parts": [{"title": "…", "prompt": "…", "owns": ["src/api/", "docs/api.md"]}], "integration": "…"}',
    'or, if it should not be split:',
    '{"split": false, "reason": "one plain sentence on why not"}',
  ].join('\n\n');
}

export function partPrompt(request: string, parts: PlanPart[], k: number): string {
  const p = parts[k];
  return [
    request.slice(0, 9000),
    '---',
    `This request is being built in ${parts.length} parts by separate agents working at the same time, each in its own copy of the project. You are doing part ${k + 1}: ${p.title}.`,
    p.prompt,
    `You own: ${p.owns.join(', ')}. Change only those. The other parts, which you must leave alone:\n${parts.map((o, i) => (i === k ? '' : `- Part ${i + 1}: ${o.title} (owns ${o.owns.join(', ')})`)).filter(Boolean).join('\n')}`,
    'If you need something another part is building, do not build it yourself: assume it will exist as described and say in your summary what you relied on. A check that needs another part\'s work may fail for now; say so instead of working around it.',
  ].join('\n\n');
}

export function integrationPrompt(request: string, parts: { title: string; summary: string }[], note: string): string {
  return [
    request.slice(0, 9000),
    '---',
    `This request was split into ${parts.length} parts, each built by another agent. Their work has just been merged into this worktree, in this order:\n${parts.map((p, i) => `${i + 1}. ${p.title}${p.summary ? `: ${p.summary.replace(/\s+/g, ' ').slice(0, 500)}` : ''}`).join('\n')}`,
    `Your job is to make them work together as one change.${note ? ` The planner's note: ${note}` : ''}`,
    'Check the seams (imports, names, shared types, wiring, documentation), run the project\'s checks, and fix what does not fit. Do not redo or restyle the parts\' own work. If everything already fits, change nothing and say so.',
  ].join('\n\n');
}

// =============================================================================
// Storage.
// =============================================================================

export interface Group { parent: number; kind: 'race' | 'split'; phase: string; opts: any; data: any; at: number }
export interface Child { task: number; parent: number; role: string; slot: string; data: any }
const parse = (s: any) => { try { return JSON.parse(s ?? '{}') ?? {}; } catch { return {}; } };

// The other features hear about a parent's status changes too. Loaded late: index.ts imports this file.
let each: (fn: (f: Feature) => unknown) => void = () => {};

function init(ctx: Ctx) {
  import('./index.ts').then((m) => { each = m.each; }).catch(() => {});
  ctx.db.exec(`
    CREATE TABLE IF NOT EXISTS multi_groups (parent INTEGER PRIMARY KEY, kind TEXT NOT NULL, phase TEXT NOT NULL,
      opts TEXT NOT NULL DEFAULT '{}', data TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS multi_children (task INTEGER PRIMARY KEY, parent INTEGER NOT NULL, role TEXT NOT NULL,
      slot TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS multi_children_parent ON multi_children(parent);
    CREATE TABLE IF NOT EXISTS multi_hold (task INTEGER PRIMARY KEY, state TEXT NOT NULL, host TEXT, repo TEXT, branch TEXT);
    CREATE TABLE IF NOT EXISTS multi_discards (task INTEGER PRIMARY KEY, host TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, at INTEGER NOT NULL);
  `);
}

const getGroup = (ctx: Ctx, parent: number): Group | null => {
  const r = ctx.db.prepare('SELECT * FROM multi_groups WHERE parent=?').get(parent) as any;
  return r ? { parent: r.parent, kind: r.kind, phase: r.phase, opts: parse(r.opts), data: parse(r.data), at: r.at } : null;
};
const saveGroup = (ctx: Ctx, g: Group) => {
  ctx.db.prepare('INSERT INTO multi_groups (parent, kind, phase, opts, data, at) VALUES (?,?,?,?,?,?) ON CONFLICT(parent) DO UPDATE SET phase=excluded.phase, opts=excluded.opts, data=excluded.data')
    .run(g.parent, g.kind, g.phase, JSON.stringify(g.opts ?? {}), JSON.stringify(g.data ?? {}), g.at);
};
const child = (r: any): Child => ({ task: r.task, parent: r.parent, role: r.role, slot: r.slot, data: parse(r.data) });
const kids = (ctx: Ctx, parent: number): Child[] => (ctx.db.prepare('SELECT * FROM multi_children WHERE parent=? ORDER BY task').all(parent) as any[]).map(child);
const childOf = (ctx: Ctx, task: number): Child | null => { const r = ctx.db.prepare('SELECT * FROM multi_children WHERE task=?').get(task); return r ? child(r) : null; };
const saveChild = (ctx: Ctx, c: Child) => ctx.db.prepare('UPDATE multi_children SET data=? WHERE task=?').run(JSON.stringify(c.data ?? {}), c.task);

/** A new task can get the id of a deleted one (SQLite hands the highest id out again): nothing kept for the old
 *  one may stick to it. Work the old one left on a Mac is still removed. */
function forget(ctx: Ctx, id: number) {
  const h = ctx.db.prepare('SELECT * FROM multi_hold WHERE task=?').get(id) as any;
  if (h && h.state !== 'discarded' && h.host && h.repo && h.branch) ctx.db.prepare('INSERT OR REPLACE INTO multi_discards (task, host, repo, branch, at) VALUES (?,?,?,?,?)').run(id, h.host, h.repo, h.branch, ctx.now());
  ctx.db.prepare('DELETE FROM multi_hold WHERE task=?').run(id);
  ctx.db.prepare('DELETE FROM multi_groups WHERE parent=?').run(id);
  ctx.db.prepare('DELETE FROM multi_children WHERE task=? OR parent=?').run(id, id);
}

// --- hold: stop before merging, then finish or discard ---
// hold: it stops before merging. finish: it was sent on to merge. discarded: its branch and worktree are (being) removed.
type Hold = 'hold' | 'finish' | 'discarded';
export const holdState = (ctx: Ctx, task: number): Hold | null => ((ctx.db.prepare('SELECT state FROM multi_hold WHERE task=?').get(task) as any)?.state ?? null);
function setHold(ctx: Ctx, task: number, state: Hold | null) {
  if (!state) { ctx.db.prepare('DELETE FROM multi_hold WHERE task=?').run(task); return; }
  ctx.db.prepare('INSERT INTO multi_hold (task, state) VALUES (?,?) ON CONFLICT(task) DO UPDATE SET state=excluded.state').run(task, state);
}

function note(ctx: Ctx, task: number, textLine: string) { ctx.tasks.addEvent(task, 'info', textLine, ctx.now()); }

/** Stop a child the way the Stop button does. One that is already merging is left to finish: a merge can't be taken back. */
function stopTask(ctx: Ctx, t: Task, why: string): boolean {
  if (!WORKING.includes(t.status) || t.status === 'merging' || t.status === 'deploying') return false;
  ctx.tasks.update(t.id, { status: 'cancelled' }, ctx.now());
  note(ctx, t.id, why);
  for (const a of ctx.db.prepare('SELECT id FROM approvals WHERE task_id=? AND decision IS NULL').all(t.id) as any[]) ctx.tasks.decide(a.id, 'deny', ctx.now());
  return true;
}

/** Send a task that stopped before merging on to review, merge and deploy. */
function finishTask(ctx: Ctx, id: number, why: string) {
  setHold(ctx, id, 'finish');
  ctx.db.prepare('DELETE FROM multi_discards WHERE task=?').run(id);
  ctx.tasks.update(id, { status: 'queued', result: null }, ctx.now());
  note(ctx, id, why);
  ctx.tasks.addEvent(id, 'status', 'queued', ctx.now());
}

/** Drop a task's work: stop it if it runs, and have its Mac remove the worktree and branch. With mark off the
 *  task keeps its status (a split's part whose work lives on in the combined change). */
function discardTask(ctx: Ctx, id: number, why: string, mark = true) {
  const t = ctx.tasks.get(id);
  if (!t) return;
  if (t.status === 'merging' || t.status === 'deploying') return; // too late: it is going live
  if (!stopTask(ctx, t, why) && t.status === 'done_local' && holdState(ctx, id)) {
    ctx.tasks.update(id, mark ? { status: 'cancelled', result: why } : { result: why }, mark ? ctx.now() : t.updatedAt);
    note(ctx, id, why);
  }
  if (t.branch && t.host && t.repo) ctx.db.prepare('INSERT OR REPLACE INTO multi_discards (task, host, repo, branch, at) VALUES (?,?,?,?,?)').run(id, t.host, t.repo, t.branch, ctx.now());
  if (holdState(ctx, id)) setHold(ctx, id, 'discarded');
}

// =============================================================================
// Looking at a child.
// =============================================================================

type Seen = { state: 'working' | 'ready' | 'empty' | 'done' | 'gone'; tests: 'passed' | 'failed' | 'none' | null; why: string; task: Task | null };
const testsOf = (result: string | null): Seen['tests'] => (/\(tests passed\)/.test(result ?? '') ? 'passed' : /\(tests failed\)/.test(result ?? '') ? 'failed' : /\(no tests\)/.test(result ?? '') ? 'none' : null);

export function look(ctx: Ctx, id: number | null | undefined): Seen {
  const t = id ? ctx.tasks.get(id) : null;
  if (!t) return { state: 'gone', tests: null, why: 'it was deleted', task: null };
  if (WORKING.includes(t.status)) return { state: 'working', tests: null, why: '', task: t };
  if (t.status === 'done_local' && holdState(ctx, t.id) === 'hold') return { state: 'ready', tests: testsOf(t.result), why: '', task: t };
  if (t.status === 'no_changes') return { state: 'empty', tests: null, why: 'it changed nothing', task: t };
  if (['merged', 'deployed', 'deploy_failed', 'pr_open', 'done_local', 'answered'].includes(t.status)) return { state: 'done', tests: null, why: '', task: t };
  const r = first(t.result, 240);
  return { state: 'gone', tests: null, task: t, why: t.status === 'cancelled' ? 'it was stopped' : t.status === 'held' ? `it could not carry on${r ? ` (${r})` : ''}` : `it failed${r ? ` (${r})` : ''}` };
}

/** The last thing an agent said in a task: its closing summary. */
function summaryOf(ctx: Ctx, id: number): string {
  const evs = ctx.tasks.events(id, 0, 5000) as any[];
  const r = evs.findLast((e) => e.kind === 'result' && e.text.trim()) ?? evs.findLast((e) => e.kind === 'text' && e.text.trim());
  return r ? String(r.text).trim() : '';
}
function testOutput(ctx: Ctx, id: number): string {
  const e = (ctx.tasks.events(id, 0, 5000) as any[]).findLast((x) => /^tests (passed|failed)/.test(x.text));
  return e ? String(e.text).split('\n').slice(1).join('\n').trim() : '';
}
/** Everything a child said that might hold its JSON answer, most likely first. */
function answers(ctx: Ctx, t: Task): string[] {
  const evs = (ctx.tasks.events(t.id, 0, 5000) as any[]).filter((e) => e.kind === 'result' || e.text?.includes('{')).reverse().map((e) => String(e.text));
  return [t.result ?? '', ...evs].filter(Boolean);
}

// =============================================================================
// The daemon's view of the fleet.
// =============================================================================

function verdicts(ctx: Ctx): Record<string, VendorVerdict> {
  const snaps = ctx.store.latest(), cfg = ctx.routing(), t = ctx.now();
  return Object.fromEntries(VENDORS.map((v) => [v, ctx.verdict?.(v) ?? judgeVendor(v, snaps, cfg, t)]));
}
/** Vendors some live worker can run (for this repo, when one is given). No worker seen at all: assume all three. */
function offered(ctx: Ctx, repo?: string, host?: string | null): string[] {
  const live = ctx.tasks.workers().filter((w: any) => host ? w.host === host : ctx.now() - w.seenAt < 180);
  if (!live.length) return [...VENDORS];
  const out = new Set<string>();
  for (const w of live) if (!repo || (w.repos ?? []).includes(repo)) for (const v of w.vendors ?? []) out.add(v);
  return [...out];
}
/** How many parts may run at once: the task slots of the live workers that have the repo. */
function capacity(ctx: Ctx, repo: string, host?: string | null): number {
  const live = ctx.tasks.workers().filter((w: any) => (host ? w.host === host : ctx.now() - w.seenAt < 180) && (w.repos ?? []).includes(repo));
  return live.length ? Math.max(1, live.reduce((a: number, w: any) => a + (Number(w.maxRunning) || 1), 0)) : 2;
}
const stillRunning = (ctx: Ctx, id: number) => ctx.tasks.workers().some((w: any) => ctx.now() - w.seenAt < 180 && (w.running ?? []).map(Number).includes(id));

function copyAtts(ctx: Ctx, t: Task): number[] {
  const out: number[] = [];
  for (const a of t.attachments ?? []) {
    const u = ctx.tasks.upload(a.id);
    if (!u || !existsSync(u.path)) continue;
    const c = ctx.tasks.addUpload({ name: u.name, mime: u.mime, size: u.size, path: (id) => join(ctx.data, 'uploads', String(id)) }, ctx.now());
    try { copyFileSync(u.path, c.path); out.push(c.id); } catch {}
  }
  return out;
}
function textUpload(ctx: Ctx, name: string, body: string): number | null {
  try {
    mkdirSync(join(ctx.data, 'uploads'), { recursive: true });
    const bytes = Buffer.from(body, 'utf8');
    const u = ctx.tasks.addUpload({ name, mime: 'text/plain', size: bytes.length, path: (id) => join(ctx.data, 'uploads', String(id)) }, ctx.now());
    writeFileSync(u.path, bytes);
    return u.id;
  } catch { return null; }
}

const chosenHost = (parent: Task) => parent.hostChosen ? parent.hostPin : undefined;

/** Queue a child task. The onSubmit hook below records it as this parent's child the moment it exists. */
async function spawn(ctx: Ctx, parent: Task, body: Record<string, unknown>, meta: { role: string; slot?: string; title: string; hold?: boolean; data?: any }): Promise<Task | null> {
  try {
    return await ctx.submit({ class: parent.taskClass, mode: parent.mode, tools: 'none', ...body, host: chosenHost(parent), parent: parent.id, _multi: meta });
  } catch (e: any) {
    note(ctx, parent.id, `couldn't start ${meta.title}: ${e?.message ?? e}`);
    return null;
  }
}

// =============================================================================
// The parent mirrors its group.
// =============================================================================

const FINISHED: Record<string, string> = {
  merged: 'was merged', deployed: 'was merged and deployed', deploy_failed: 'was merged, but the deploy failed',
  pr_open: 'was not merged on its own: it waits as a pull request for you to look at', done_local: 'is saved on its own branch (this project has no remote to merge into)',
  no_changes: 'turned out to change nothing', answered: 'ended with an answer',
};
const DOING: Record<string, string> = { queued: 'waiting for a free Mac', running: 'being checked', testing: 'being tested', reviewing: 'getting a second opinion', merging: 'being merged', deploying: 'being deployed' };

const contender = (cs: Child[], slot: string) => cs.findLast((c) => c.role === 'contender' && c.slot === slot) ?? null;
const lastOf = (cs: Child[], role: string) => cs.findLast((c) => c.role === role) ?? null;
/** The child whose outcome is the group's outcome: the chosen attempt, or the integration. */
function lead(ctx: Ctx, g: Group, cs: Child[]): Task | null {
  const c = g.kind === 'race' ? (g.data.chosen ? contender(cs, g.data.chosen) : null) : lastOf(cs, 'integrate');
  return c ? ctx.tasks.get(c.task) : null;
}

const verdictWords = (g: Group) => {
  const v = g.data.verdict;
  if (!v) return '';
  // When the user overruled the judge, its reasons are for the other attempt: said as such.
  const overruled = g.data.by === 'you' && ['finishing', 'done'].includes(g.phase) && v.winner !== g.data.chosen;
  const why = !v.why ? '' : overruled ? `${v.winner === 'neither' ? 'The judge found neither attempt good enough' : 'The judge preferred the other attempt'}: ${v.why}` : `Why: ${v.why}`;
  return [why, v.risk && !overruled && `Worth knowing: ${v.risk}`].filter(Boolean).join('\n\n');
};
const byWords = (g: Group) => (g.data.by === 'you' ? 'you chose it' : g.data.by === 'default' ? 'it was the only attempt that could be used' : `the judge${g.data.verdict?.judge ? ` (${who(g.data.verdict.judge.vendor)})` : ''} picked it`);

/** What the parent should say right now. */
function face(ctx: Ctx, g: Group, cs: Child[]): { status: string; result: string | null; url: string | null; vendor: string | null; model: string | null } {
  const l = lead(ctx, g, cs);
  const base = { url: null as string | null, vendor: l?.vendor ?? null, model: l?.model ?? null };
  const live = l && ACTIVE.includes(l.status) ? l.status : 'running';
  if (g.phase === 'cancelled') return { ...base, status: 'cancelled', result: g.data.why ?? 'Stopped. Nothing was merged.' };
  if (g.phase === 'held') return { ...base, status: 'held', result: [g.data.why, g.kind === 'race' ? verdictWords(g) : ''].filter(Boolean).join('\n\n') };
  if (g.phase === 'done') {
    if (!l) return { ...base, status: g.data.status ?? 'no_changes', result: g.data.why ?? null };
    if (WORKING.includes(l.status)) return { ...base, status: live, result: 'A follow-up is being worked on.' }; // a later message runs in the lead's session
    const end = FINISHED[l.status] ?? `ended as ${l.status.replace(/_/g, ' ')}`;
    const head = g.kind === 'race'
      ? `${who(l.vendor)}'s attempt ${end}. It won because ${byWords(g)}.`
      : `Built in ${(g.data.parts ?? []).length} parts, put together and checked as one change, which ${end}.`;
    return { ...base, status: l.status, url: l.url, result: [head, g.kind === 'race' ? verdictWords(g) : '', l.result].filter(Boolean).join('\n\n') };
  }
  if (g.kind === 'race') {
    const a = contender(cs, 'A'), b = contender(cs, 'B');
    const names = [a, b].map((c) => who(c ? ctx.tasks.get(c.task)?.vendor ?? c.data.vendor : null));
    if (g.phase === 'racing') return { ...base, status: 'running', result: `${names[0]} and ${names[1]} are each working on it, apart from each other.` };
    if (g.phase === 'judging') return { ...base, status: 'running', result: `Both attempts are in. ${who(lastOf(cs, 'judge')?.data.vendor)} is comparing them.` };
    if (g.phase === 'verdict') return { ...base, status: 'held', result: [`The judge picked ${who(l?.vendor)}'s attempt. Nothing is merged until you say so.`, verdictWords(g)].filter(Boolean).join('\n\n') };
    return { ...base, status: live, result: [`${who(l?.vendor)}'s attempt is ${DOING[l?.status ?? 'queued'] ?? 'being finished'} (${byWords(g)}).`, verdictWords(g)].filter(Boolean).join('\n\n') };
  }
  if (g.phase === 'planning') return { ...base, status: 'running', result: 'Working out how to split this into parts.' };
  if (g.phase === 'parts') {
    const parts: any[] = g.data.parts ?? [];
    const done = parts.filter((p) => p.task && ['ready', 'empty'].includes(look(ctx, p.task).state)).length;
    return { ...base, status: 'running', result: `${done} of ${parts.length} parts done.` };
  }
  return { ...base, status: live, result: `Putting the parts together: ${DOING[l?.status ?? 'queued'] ?? 'working'}.` };
}

/** Write the parent's status, result and diff from the group. Other features hear about a status change. */
function sync(ctx: Ctx, g: Group) {
  const p = ctx.tasks.get(g.parent);
  if (!p || g.phase === 'single') return;
  const cs = kids(ctx, g.parent), f = face(ctx, g, cs), l = lead(ctx, g, cs);
  const patch: any = {};
  for (const k of ['status', 'result', 'url', 'vendor', 'model'] as const) if ((p as any)[k] !== (f as any)[k] && !(k !== 'status' && k !== 'result' && k !== 'url' && f[k] == null)) patch[k] = (f as any)[k];
  if (l && JSON.stringify(l.diffStat) !== JSON.stringify(p.diffStat)) { const d = ctx.tasks.diff(l.id); if (d) ctx.tasks.setDiff(p.id, d.text, ctx.now()); }
  if (!Object.keys(patch).length) return;
  ctx.tasks.update(p.id, patch, ctx.now());
  if (patch.status) {
    ctx.tasks.addEvent(p.id, 'status', patch.status, ctx.now());
    const after = ctx.tasks.get(p.id)!;
    if (!WORKING.includes(after.status) && WORKING.includes(p.status)) ctx.notify(`switchboard #${p.id}: ${after.status.replace(/_/g, ' ')}`, titleOf(after).slice(0, 200));
    each((x) => (x === multi ? undefined : x.onStatus?.(ctx, after, p.status)));
  }
}

function hold(ctx: Ctx, g: Group, why: string) {
  g.phase = 'held'; g.data.why = why;
  note(ctx, g.parent, `held: ${why}`);
}

/** Messages sent to the parent go to the session that can act on them: the chosen attempt, or the integration. */
function forward(ctx: Ctx, g: Group) {
  if (g.phase === 'single' || ctx.tasks.waiting(g.parent) === 0) return;
  const l = lead(ctx, g, kids(ctx, g.parent));
  if (!l || !['finishing', 'integrating', 'done'].includes(g.phase)) return; // kept until there is one
  const moved = ctx.db.prepare("UPDATE messages SET task_id=? WHERE task_id=? AND state='pending' AND kind!='side' RETURNING text").all(l.id, g.parent) as any[];
  for (const m of moved) ctx.tasks.addEvent(g.parent, 'user', String(m.text), ctx.now());
  note(ctx, g.parent, `passed on to ${who(l.vendor)}'s session (#${l.id})`);
  if (!WORKING.includes(l.status)) {
    ctx.tasks.update(l.id, { status: 'queued', result: null }, ctx.now());
    ctx.tasks.addEvent(l.id, 'status', 'queued', ctx.now());
  }
}

// =============================================================================
// Race.
// =============================================================================

const other = (slot: string) => (slot === 'A' ? 'B' : 'A');
const phrase = (s: Seen, name: string) => (s.state === 'ready' ? (s.tests === 'failed' ? `${name}'s attempt failed the project's tests` : `${name}'s attempt is ready`)
  : s.state === 'empty' ? `${name} changed nothing` : `${name}'s attempt did not finish: ${s.why}`);

/** An attempt the user could still pick: ready now, or it was ready before it was set aside. */
function usable(ctx: Ctx, c: Child | null): { ok: boolean; why: string } {
  if (!c) return { ok: false, why: 'that attempt does not exist' };
  if (holdState(ctx, c.task) === 'discarded') return { ok: false, why: 'its work was discarded' };
  const s = look(ctx, c.task);
  if (s.state === 'ready') return { ok: true, why: '' };
  if (s.task && c.data.readyOnce && ['cancelled', 'failed', 'held'].includes(s.task.status) && s.task.branch) {
    if (ctx.now() - s.task.updatedAt < 10 || stillRunning(ctx, c.task)) return { ok: false, why: 'it is still stopping: try again in a few seconds' };
    return { ok: true, why: '' };
  }
  return { ok: false, why: s.state === 'working' ? 'it is not finished yet' : s.state === 'empty' ? 'it changed nothing' : s.why };
}

async function startRace(ctx: Ctx, parent: Task, o: any) {
  const stay = (why: string) => {
    saveGroup(ctx, { parent: parent.id, kind: 'race', phase: 'single', opts: o, data: { why }, at: ctx.now() });
    ctx.tasks.update(parent.id, { group: null }, parent.updatedAt);
    note(ctx, parent.id, `not raced: ${why}`);
  };
  if (parent.repoMode === 'none') return stay('a race needs a project to change, and this task has no repo, so one agent answers it');
  if (parent.repoMode === 'folder') return stay('it reads a whole topic folder and changes nothing, so one agent answers it');
  if (parent.repoMode === 'new') return stay('a new project is set up by its first task, so one agent does that');
  if (parent.mode === 'plan') return stay('a plan-only task changes nothing, so there is nothing to race');
  if (parent.also?.length) return stay('it changes several projects at once, which one agent does with a worktree in each');
  if (parent.tools.length) return stay(`it uses ${parent.tools.join(', ')}, which only Claude has, so Claude runs it alone`);
  if (parent.vendorPin && !VENDORS.includes(parent.vendorPin as Vendor)) return stay('it is pinned to a model outside Claude, Codex and Antigravity, which does not race');
  const vendors = pickContenders(verdicts(ctx), offered(ctx, parent.repo, chosenHost(parent)), { vendors: o.vendors, pin: parent.vendorPin });
  if (vendors.length < 2) return stay('fewer than two agents have quota to spare right now, so one runs it as a normal task');
  const swapped = Array.isArray(o.vendors) ? (o.vendors as string[]).filter((x) => !vendors.includes(x)) : [];
  if (swapped.length) ctx.tasks.addEvent(parent.id, 'info', `${swapped.map(who).join(' and ')} can't work on ${parent.repo} (no Mac has both), so ${vendors.filter((x) => !(o.vendors as string[]).includes(x)).map(who).join(' and ')} races instead`, ctx.now());
  const g: Group = { parent: parent.id, kind: 'race', phase: 'racing', opts: o, data: { vendors }, at: ctx.now() };
  saveGroup(ctx, g);
  ctx.tasks.update(parent.id, { status: 'running', group: 'race' }, ctx.now());
  ctx.tasks.addEvent(parent.id, 'status', 'running', ctx.now());
  note(ctx, parent.id, `race: ${who(vendors[0])} and ${who(vendors[1])} each get the request in their own copy of the project; a judge then picks the better result${o.confirm ? ', and nothing merges until you agree' : ' and it merges'}`);
  await race(ctx, g);
}

async function race(ctx: Ctx, g: Group) {
  const parent = ctx.tasks.get(g.parent);
  if (!parent) return;
  let cs = kids(ctx, g.parent);
  if (g.phase === 'racing') {
    // Start whichever attempt does not exist yet (both at first; one after a restart cut the start short).
    for (const [i, slot] of (['A', 'B'] as const).entries()) {
      if (contender(cs, slot)) continue;
      const vendor = g.data.vendors[i];
      await spawn(ctx, parent, { repo: parent.repo, prompt: parent.prompt, vendor, attachments: copyAtts(ctx, parent) },
        { role: 'contender', slot, title: `Attempt ${slot} (${who(vendor)}): ${titleOf(parent)}`, hold: true, data: { vendor } });
    }
    cs = kids(ctx, g.parent);
    const pair = [contender(cs, 'A'), contender(cs, 'B')];
    if (pair.some((c) => !c)) return hold(ctx, g, 'The race could not be started. Press Retry to try again.');
    const seen = pair.map((c) => look(ctx, c!.task));
    for (const [i, s] of seen.entries()) if (s.state === 'ready' && !pair[i]!.data.readyOnce) { pair[i]!.data.readyOnce = true; saveChild(ctx, pair[i]!); }
    if (seen.some((s) => s.state === 'working')) return;
    const names = seen.map((s, i) => who(s.task?.vendor ?? g.data.vendors[i]));
    const good = seen.map((s, i) => (s.state === 'ready' && s.tests !== 'failed' ? (['A', 'B'] as const)[i] : null)).filter(Boolean) as ('A' | 'B')[];
    if (good.length === 0) {
      const both = seen.every((s) => s.state === 'ready');
      return hold(ctx, g, both ? 'Both attempts failed the project\'s tests, so nothing was merged. You can still pick one yourself, or press Retry to run the race again.'
        : `Nothing was merged. ${phrase(seen[0], names[0])}. ${phrase(seen[1], names[1])}.`);
    }
    if (good.length === 1) {
      const i = good[0] === 'A' ? 1 : 0;
      g.data.verdict = null;
      g.data.note = `${names[1 - i]}'s attempt is the only one that can be used: ${phrase(seen[i], names[i]).replace(/^./, (c) => c.toLowerCase())}. No judge was needed.`;
      note(ctx, g.parent, g.data.note);
      return choose(ctx, g, good[0], 'default');
    }
    return startJudge(ctx, g, parent, pair as Child[]);
  }
  if (g.phase === 'judging') {
    const j = lastOf(cs, 'judge');
    const s = look(ctx, j?.task);
    if (s.state === 'working') return;
    let v: Verdict | null = null;
    if (s.task?.status === 'answered') for (const a of answers(ctx, s.task)) if ((v = parseVerdict(a))) break;
    if (!v) {
      if ((g.data.judgeTries ?? 1) < 2) { g.data.judgeTries = 2; note(ctx, g.parent, 'the judge gave no usable answer; asking once more'); return startJudge(ctx, g, parent, [contender(cs, 'A')!, contender(cs, 'B')!]); }
      return hold(ctx, g, `The judge could not decide${s.task && s.task.status !== 'answered' ? `: ${s.why}` : ' (its answer could not be read)'}. Both attempts are kept: pick one yourself.`);
    }
    const judge = { vendor: s.task!.vendor ?? j!.data.vendor, model: s.task!.model ?? j!.data.model };
    g.data.verdict = { ...v, judge, same: false };
    if (v.winner === 'neither') {
      note(ctx, g.parent, `judge (${who(judge.vendor)}): neither attempt is good enough`);
      return hold(ctx, g, 'The judge found neither attempt good enough, so nothing was merged. Both are kept: you can still pick one yourself.');
    }
    const w = ctx.tasks.get(contender(cs, v.winner)!.task);
    // The same model judging its own work is less independent: said out loud rather than hidden.
    if (w && w.vendor === judge.vendor && w.model === judge.model) {
      g.data.verdict.same = true;
      g.data.verdict.risk = [v.risk, 'The judge ran on the same model that wrote the winning attempt (no other one had quota), so treat its choice as less independent.'].filter(Boolean).join(' ');
    }
    note(ctx, g.parent, `judge (${who(judge.vendor)}): attempt ${v.winner} is the better one`);
    if (g.opts.confirm) { g.phase = 'verdict'; g.data.chosen = v.winner; g.data.by = 'judge'; return; }
    return choose(ctx, g, v.winner, 'judge');
  }
  if (g.phase === 'finishing' || g.phase === 'done') {
    const c = contender(cs, g.data.chosen);
    const s = look(ctx, c?.task);
    const t = s.task;
    if (t && (['merging', 'deploying'].includes(t.status) || s.state === 'done' || s.state === 'empty')) closeWindow(ctx, g, cs);
    if (g.phase === 'done' || s.state === 'working') return;
    if (s.state === 'done' || s.state === 'empty') { g.phase = 'done'; setHold(ctx, t!.id, null); return; }
    return hold(ctx, g, `${who(t?.vendor)}'s attempt was chosen but could not be finished: ${s.why}. Press Retry to try again${usable(ctx, contender(cs, other(g.data.chosen))).ok ? ', or use the other attempt' : ''}.`);
  }
  if (g.phase === 'held' || g.phase === 'cancelled') {
    // An attempt set going again by hand (its own Retry, or a message to it): the race is back on.
    const pair = [contender(cs, 'A'), contender(cs, 'B')];
    const l = lead(ctx, g, cs);
    if (l && look(ctx, l.id).state === 'done' && holdState(ctx, l.id) !== 'hold') { g.phase = 'done'; closeWindow(ctx, g, cs); return; } // it had already begun to merge when the race was stopped
    if (pair.some((c) => c && look(ctx, c.task).state === 'working' && holdState(ctx, c.task) === 'hold')) { g.phase = 'racing'; g.data.why = null; g.data.verdict = null; g.data.chosen = null; }
  }
}

async function startJudge(ctx: Ctx, g: Group, parent: Task, pair: Child[]) {
  const tasks = pair.map((c) => ctx.tasks.get(c.task)!);
  const pick = pickJudge(verdicts(ctx), offered(ctx, undefined, chosenHost(parent)), tasks.map((t) => ({ vendor: t.vendor, model: t.model })), ctx.routing(), g.opts.judge);
  if (!pick) return hold(ctx, g, 'No agent has quota left to judge the two attempts. Both are kept: pick one yourself.');
  const files: number[] = [];
  const sides = pair.map((c, i) => {
    const t = tasks[i], d = ctx.tasks.diff(t.id)?.text ?? '', file = `attempt-${c.slot}.diff`;
    const id = d ? textUpload(ctx, file, d) : null;
    if (id) files.push(id);
    const s = t.diffStat;
    return { slot: c.slot, vendor: t.vendor, model: t.model, tests: testsOf(t.result) ?? 'none', testOut: testOutput(ctx, t.id), summary: summaryOf(ctx, t.id), diff: d, file,
      stat: s ? `${s.files} file${s.files === 1 ? '' : 's'}, ${s.adds} lines added, ${s.dels} removed` : '' };
  });
  const j = await spawn(ctx, parent, { repo: 'none', prompt: judgePrompt(parent.prompt, sides), class: 'review', vendor: pick.vendor, mode: 'auto', attachments: files },
    { role: 'judge', title: `Judge (${who(pick.vendor)}): ${titleOf(parent)}`, data: pick });
  if (!j) return hold(ctx, g, 'The judge could not be started. Both attempts are kept: pick one yourself, or press Retry.');
  g.phase = 'judging';
  note(ctx, g.parent, `both attempts are in; ${who(pick.vendor)} (${pick.model}) judges them`);
}

/** Send one attempt on to the normal finish. The other is kept until the merge starts, so the choice can still change. */
function choose(ctx: Ctx, g: Group, slot: 'A' | 'B', by: 'judge' | 'default' | 'you') {
  const cs = kids(ctx, g.parent), c = contender(cs, slot)!, o = contender(cs, other(slot));
  for (const j of cs.filter((x) => x.role === 'judge')) { const t = ctx.tasks.get(j.task); if (t) stopTask(ctx, t, 'Stopped: the choice was made without it'); }
  const ot = o ? ctx.tasks.get(o.task) : null;
  if (ot && WORKING.includes(ot.status)) {
    // Either still writing its attempt, or the earlier choice on its way to merging: stop it. Its branch stays for now.
    if (stopTask(ctx, ot, `Stopped: attempt ${slot} was chosen instead`) && holdState(ctx, ot.id) === 'finish') setHold(ctx, ot.id, 'hold');
  }
  g.phase = 'finishing'; g.data.chosen = slot; g.data.by = by; g.data.closed = false; g.data.why = null;
  finishTask(ctx, c.task, `chosen (${by === 'you' ? 'by you' : by === 'judge' ? 'by the judge' : 'the only usable attempt'}): going on to review, merge and deploy`);
}

/** The merge has begun (or is done): the other attempt can go. */
function closeWindow(ctx: Ctx, g: Group, cs: Child[]) {
  if (g.data.closed) return;
  g.data.closed = true;
  const o = contender(cs, other(g.data.chosen));
  if (o) discardTask(ctx, o.task, 'Discarded: the other attempt was merged');
}

/** The user's own pick, allowed until the chosen attempt starts merging. */
async function use(ctx: Ctx, g: Group, slot: string) {
  if (g.kind !== 'race' || (slot !== 'A' && slot !== 'B')) throw bad('pick attempt A or B');
  if (!['racing', 'judging', 'verdict', 'held', 'finishing'].includes(g.phase)) throw bad(g.phase === 'done' ? 'This race is finished: the choice is final.' : 'This race is not running.');
  const cs = kids(ctx, g.parent);
  if (g.phase === 'finishing') {
    if (g.data.chosen === slot) throw bad('That attempt is already the one being finished.');
    const cur = lead(ctx, g, cs);
    if (g.data.closed || (cur && !['queued', 'running', 'testing', 'reviewing'].includes(cur.status))) throw bad('Too late to switch: the chosen attempt is already merging.');
  }
  const u = usable(ctx, contender(cs, slot));
  if (!u.ok) throw bad(`Attempt ${slot} can't be used: ${u.why}.`);
  note(ctx, g.parent, `you chose attempt ${slot}`);
  choose(ctx, g, slot, 'you');
}

// =============================================================================
// Split.
// =============================================================================

async function startSplit(ctx: Ctx, parent: Task) {
  const stay = (why: string) => {
    saveGroup(ctx, { parent: parent.id, kind: 'split', phase: 'single', opts: {}, data: { why }, at: ctx.now() });
    ctx.tasks.update(parent.id, { group: null }, parent.updatedAt);
    note(ctx, parent.id, `not split: ${why}`);
  };
  if (parent.repoMode === 'none') return stay('splitting needs a project to change, and this task has no repo');
  if (parent.repoMode === 'folder') return stay('it reads a whole topic folder and changes nothing, so there is nothing to split');
  if (parent.repoMode === 'new') return stay('a new project is set up by its first task, so one agent does that');
  if (parent.mode === 'plan') return stay('a plan-only task changes nothing, so there is nothing to split');
  if (parent.also?.length) return stay('it changes several projects at once, which one agent does with a worktree in each');
  if (parent.tools.length) return stay(`it uses ${parent.tools.join(', ')}, which only one Claude session can hold`);
  const g: Group = { parent: parent.id, kind: 'split', phase: 'planning', opts: {}, data: {}, at: ctx.now() };
  saveGroup(ctx, g);
  ctx.tasks.update(parent.id, { status: 'running', group: 'split' }, ctx.now());
  ctx.tasks.addEvent(parent.id, 'status', 'running', ctx.now());
  note(ctx, parent.id, 'split: a planner first works out whether this breaks into independent parts');
  await split(ctx, g);
}

const pinOf = (p: Task) => ({ vendor: p.vendorPin ?? undefined, model: p.modelPin ?? undefined });

async function split(ctx: Ctx, g: Group) {
  const parent = ctx.tasks.get(g.parent);
  if (!parent) return;
  let cs = kids(ctx, g.parent);
  if (g.phase === 'planning') {
    let pl = lastOf(cs, 'planner');
    if (!pl) {
      const t = await spawn(ctx, parent, { repo: parent.repo, prompt: plannerPrompt(parent.prompt), mode: 'plan', attachments: copyAtts(ctx, parent), ...pinOf(parent) },
        { role: 'planner', title: `Plan the split: ${titleOf(parent)}` });
      if (!t) return single(ctx, g, 'the planning step could not be started');
      return;
    }
    const s = look(ctx, pl.task);
    if (s.state === 'working') return;
    let plan: SplitPlan | null = null;
    if (s.task?.status === 'answered') for (const a of answers(ctx, s.task)) if ((plan = parsePlan(a))) break;
    if (!plan) return single(ctx, g, s.task?.status === 'answered' ? 'the planner\'s answer could not be read' : `the planning step did not finish: ${s.why}`);
    if (!plan.split) return single(ctx, g, plan.reason);
    g.data.parts = plan.parts.map((p, i) => ({ n: i + 1, ...p, task: null }));
    g.data.integration = plan.integration; g.data.reason = plan.reason;
    g.phase = 'parts';
    note(ctx, g.parent, `split into ${plan.parts.length} parts: ${plan.parts.map((p) => p.title).join('; ')}${plan.reason ? `\n${plan.reason}` : ''}`);
  }
  if (g.phase === 'held') {
    const it = lastOf(cs, 'integrate');
    const parts: any[] = g.data.parts ?? [];
    if (it && look(ctx, it.task).state !== 'gone') g.phase = 'integrating';
    else if (!it && parts.some((p) => p.task && look(ctx, p.task).state === 'working')) g.phase = 'parts';
    if (g.phase !== 'held') g.data.why = null;
  }
  if (g.phase === 'parts') {
    const parts: any[] = g.data.parts ?? [];
    // Start as many parts as there are free task slots on the Macs that have this project.
    const cap = Math.min(parts.length, capacity(ctx, parent.repo, chosenHost(parent)));
    let running = parts.filter((p) => p.task && look(ctx, p.task).state === 'working').length;
    for (const p of parts) {
      if (p.task || running >= cap) continue;
      const t = await spawn(ctx, parent, { repo: parent.repo, prompt: partPrompt(parent.prompt, parts, p.n - 1), attachments: copyAtts(ctx, parent), ...pinOf(parent) },
        { role: 'part', slot: String(p.n), title: `Part ${p.n} of ${parts.length}: ${p.title}`, hold: true });
      if (!t) return hold(ctx, g, `Part ${p.n} (${p.title}) could not be started. Press Retry to try again.`);
      p.task = t.id; running++;
    }
    const seen = parts.map((p) => look(ctx, p.task));
    if (seen.some((s) => s.state === 'working') || parts.some((p) => !p.task)) return;
    const lost = parts.filter((_, i) => seen[i].state === 'gone' || seen[i].state === 'done');
    if (lost.length) {
      const i = parts.indexOf(lost[0]);
      return hold(ctx, g, `Part ${lost[0].n} (${lost[0].title}) could not be completed: ${seen[i].why || 'it ended without usable work'}.${lost.length > 1 ? ` ${lost.length - 1} more part${lost.length > 2 ? 's' : ''} also stopped.` : ''} Retry it to carry on; the finished parts are kept, and nothing is merged until every part is in.`);
    }
    const ready = parts.filter((_, i) => seen[i].state === 'ready');
    if (!ready.length) { g.phase = 'done'; g.data.status = 'no_changes'; g.data.why = 'None of the parts changed anything.'; return; }
    const merge = ready.map((p) => ({ branch: ctx.tasks.get(p.task)!.branch ?? `sb/task-${p.task}`, title: p.title }));
    const it = await spawn(ctx, parent, { repo: parent.repo, ...pinOf(parent),
      prompt: integrationPrompt(parent.prompt, ready.map((p) => ({ title: p.title, summary: summaryOf(ctx, p.task) })), g.data.integration ?? '') },
      { role: 'integrate', title: `Put the parts together: ${titleOf(parent)}`, data: { merge } });
    if (!it) return hold(ctx, g, 'The step that puts the parts together could not be started. Press Retry to try again.');
    g.phase = 'integrating';
    note(ctx, g.parent, `all parts are in; merging ${ready.length} of them into one change and checking it`);
    return;
  }
  if (g.phase === 'integrating' || g.phase === 'done') {
    const it = lastOf(cs, 'integrate');
    if (!it) return;
    const s = look(ctx, it.task);
    if (g.phase === 'done' || s.state === 'working') return;
    if (s.state === 'done' || s.state === 'empty') {
      g.phase = 'done';
      for (const p of g.data.parts ?? []) if (p.task) discardTask(ctx, p.task, 'Its work is in the combined change. Its own branch was cleaned up.', false);
      return;
    }
    return hold(ctx, g, `Putting the parts together did not finish: ${s.why}. Press Retry to try again; the parts themselves are kept.`);
  }
}

/** Not split after all: the parent becomes an ordinary task and runs as one. */
function single(ctx: Ctx, g: Group, why: string) {
  g.phase = 'single'; g.data.why = why;
  saveGroup(ctx, g);
  note(ctx, g.parent, `not split: ${why}. Running it as one task.`);
  ctx.tasks.update(g.parent, { status: 'queued', result: null, group: null }, ctx.now());
  ctx.tasks.addEvent(g.parent, 'status', 'queued', ctx.now());
}

// =============================================================================
// Things done to the whole group.
// =============================================================================

/** The parent was stopped: stop what runs, drop what waits. An attempt already merging is left to finish. */
function stopGroup(ctx: Ctx, g: Group, why: string) {
  for (const c of kids(ctx, g.parent)) {
    const t = ctx.tasks.get(c.task);
    if (!t) continue;
    if (WORKING.includes(t.status)) stopTask(ctx, t, 'Stopped with its parent task');
    if (c.role === 'contender' || c.role === 'part') discardTask(ctx, c.task, 'Discarded: its parent task was stopped');
  }
  g.phase = 'cancelled'; g.data.why = why;
}

/** Retry on the parent: run again whatever did not finish. */
async function retry(ctx: Ctx, g: Group) {
  const cs = kids(ctx, g.parent);
  const again = (id: number, held: boolean) => {
    if (held) setHold(ctx, id, 'hold');
    ctx.db.prepare('DELETE FROM multi_discards WHERE task=?').run(id);
    ctx.tasks.update(id, { status: 'queued', result: null, url: null }, ctx.now());
    note(ctx, id, 'retry requested');
  };
  if (g.phase === 'done') {
    // Finished: Retry runs the change itself again, as it would on any finished task. Nothing is raced or split anew.
    const l = lead(ctx, g, cs);
    if (!l) { note(ctx, g.parent, 'nothing to run again: no change came out of this'); return; }
    if (!WORKING.includes(l.status)) { again(l.id, false); ctx.tasks.addEvent(l.id, 'status', 'queued', ctx.now()); }
    return;
  }
  g.data.why = null;
  if (g.kind === 'race') {
    const l = g.phase === 'held' && g.data.chosen ? lead(ctx, g, cs) : null;
    if (l && look(ctx, l.id).state === 'gone') { g.phase = 'finishing'; finishTask(ctx, l.id, 'retry: going on to review, merge and deploy'); return; }
    const pair = [contender(cs, 'A'), contender(cs, 'B')];
    let n = 0;
    for (const c of pair) if (c && !['ready', 'working'].includes(look(ctx, c.task).state) && ctx.tasks.get(c.task)) { again(c.task, true); n++; }
    for (const c of pair) if (c && !ctx.tasks.get(c.task)) ctx.db.prepare('DELETE FROM multi_children WHERE task=?').run(c.task); // deleted by hand: start it afresh
    g.phase = 'racing'; g.data.verdict = null; g.data.chosen = null; g.data.judgeTries = 1; g.data.note = null;
    note(ctx, g.parent, n ? 'retry: running the unfinished attempt again' : 'retry: judging the two attempts again');
    return race(ctx, g);
  }
  const it = lastOf(cs, 'integrate');
  if (it && ctx.tasks.get(it.task)) { if (look(ctx, it.task).state === 'gone') again(it.task, false); g.phase = 'integrating'; return; }
  for (const p of g.data.parts ?? []) {
    if (p.task && !ctx.tasks.get(p.task)) p.task = null;
    else if (p.task && ['gone', 'done'].includes(look(ctx, p.task).state)) again(p.task, true);
  }
  g.phase = lastOf(cs, 'planner') && (g.data.parts ?? []).length ? 'parts' : 'planning';
  return split(ctx, g);
}

// One thing at a time per group: steps that wait on the queue never interleave.
const lines = new Map<number, Promise<void>>();
function run<T>(parent: number, fn: () => T | Promise<T>): Promise<T> {
  const next = (lines.get(parent) ?? Promise.resolve()).then(fn);
  const tail = next.then(() => {}, () => {});
  lines.set(parent, tail);
  tail.then(() => { if (lines.get(parent) === tail) lines.delete(parent); });
  return next;
}
/** Resolves when no group has work in flight (tests wait on this). */
export async function settled() { while (lines.size) await Promise.all([...lines.values()]); }

/** Look at a group again and move it on. */
function advance(ctx: Ctx, parent: number, act?: (g: Group) => void | Promise<void>): Promise<void> {
  return run(parent, async () => {
    const g = getGroup(ctx, parent);
    if (!g || g.phase === 'single') return;
    if (!ctx.tasks.get(parent)) return;
    if (act) await act(g);
    // A step can open the next one (the last attempt arriving starts the judge), so go until it rests.
    for (let i = 0, before = ''; i < 6 && before !== g.phase; i++) { before = g.phase; await (g.kind === 'race' ? race(ctx, g) : split(ctx, g)); if ((g.phase as string) === 'single') return; }
    saveGroup(ctx, g);
    forward(ctx, g);
    sync(ctx, g);
  });
}

// =============================================================================
// What the clients draw.
// =============================================================================

function row(ctx: Ctx, id: number | null) {
  const t = id ? ctx.tasks.get(id) : null;
  const s = look(ctx, id);
  return { task: t?.id ?? null, status: t?.status ?? null, state: id ? s.state : 'waiting', vendor: t?.vendor ?? t?.vendorPin ?? null, model: t?.model ?? null, host: t?.host ?? null,
    diffStat: t?.diffStat ?? null, usage: t?.usage ?? null, why: s.state === 'gone' || s.state === 'empty' ? s.why : '',
    discarded: !!t && holdState(ctx, t.id) === 'discarded' };
}
const para = (s: string, n = 600) => { const p = s.trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' '); return p.length > n ? `${p.slice(0, n - 1)}…` : p; };

export function view(ctx: Ctx, id: number): any {
  const g = getGroup(ctx, id);
  if (!g) {
    const c = childOf(ctx, id);
    if (!c) return null;
    const pg = getGroup(ctx, c.parent), p = ctx.tasks.get(c.parent);
    return { child: { parent: c.parent, role: c.role, slot: c.slot, kind: pg?.kind ?? null, title: p ? titleOf(p) : '' } };
  }
  const cs = kids(ctx, id), p = ctx.tasks.get(id);
  const base = { kind: g.kind, parent: id, phase: g.phase, why: g.data.why ?? null, note: g.data.note ?? null, waiting: p ? ctx.tasks.waiting(id) : 0 };
  if (g.phase === 'single') return base;
  if (g.kind === 'race') {
    const l = lead(ctx, g, cs);
    const open = ['racing', 'judging', 'verdict', 'held'].includes(g.phase) || (g.phase === 'finishing' && !g.data.closed && (!l || ['queued', 'running', 'testing', 'reviewing'].includes(l.status)));
    const contenders = (['A', 'B'] as const).map((slot, i) => {
      const c = contender(cs, slot), r = row(ctx, c?.task ?? null), t = c ? ctx.tasks.get(c.task) : null;
      return { slot, ...r, vendor: r.vendor ?? g.data.vendors?.[i] ?? null, tests: t ? testsOf(t.result) ?? (c?.data.tests ?? null) : null, branch: t?.branch ?? null,
        summary: t ? para(summaryOf(ctx, t.id)) : '', chosen: g.data.chosen === slot && g.phase !== 'verdict' ? true : false,
        canUse: open && !(g.phase === 'finishing' && g.data.chosen === slot) && usable(ctx, c).ok };
    });
    const j = lastOf(cs, 'judge');
    return { ...base, confirm: !!g.opts.confirm, contenders, judge: j ? { ...row(ctx, j.task), vendor: j.data.vendor, model: j.data.model } : null,
      verdict: g.data.verdict ?? null, chosen: g.data.chosen ?? null, by: g.data.by ?? null,
      // Until when "use the other one" works, in words the card can show as they are.
      window: g.phase === 'done' ? 'closed' : open ? 'open' : g.phase === 'cancelled' ? 'none' : 'closed',
      windowNote: g.phase === 'done' || (g.phase === 'finishing' && !open) ? 'The merge has started, so the choice is final.'
        : g.phase === 'finishing' ? 'You can switch to the other attempt until this one starts merging.'
        : g.phase === 'verdict' ? 'Nothing merges until you choose.'
        : g.phase === 'held' ? 'Nothing was merged. Both attempts are kept until you pick one or discard them.'
        : g.phase === 'cancelled' ? '' : g.opts.confirm ? 'The judge will pick one, then wait for your go-ahead.' : 'The judge\'s pick merges on its own. You can pick one yourself at any time before that.' };
  }
  const pl = lastOf(cs, 'planner'), it = lastOf(cs, 'integrate');
  return { ...base, reason: g.data.reason ?? null, planner: pl ? row(ctx, pl.task) : null,
    parts: (g.data.parts ?? []).map((x: any) => ({ n: x.n, title: x.title, owns: x.owns, ...row(ctx, x.task), summary: x.task ? para(summaryOf(ctx, x.task), 300) : '' })),
    integration: { note: g.data.integration ?? '', ...(it ? row(ctx, it.task) : { task: null, status: null, state: 'waiting' }) } };
}

// =============================================================================
// The feature.
// =============================================================================

export const multi: Feature = {
  name: 'multi',
  init,

  onSubmit(ctx, task, b) {
    forget(ctx, task.id);
    // A child of ours: recorded the moment it exists, before any worker can be handed it.
    const m = b._multi;
    if (m && task.parent && getGroup(ctx, task.parent)) {
      ctx.db.prepare('INSERT OR REPLACE INTO multi_children (task, parent, role, slot, data) VALUES (?,?,?,?,?)').run(task.id, task.parent, String(m.role), String(m.slot ?? ''), JSON.stringify(m.data ?? {}));
      if (m.hold) setHold(ctx, task.id, 'hold');
      if (m.title) ctx.tasks.update(task.id, { title: String(m.title).slice(0, 200) }, task.updatedAt);
      return;
    }
    if (task.parent) return;
    // "Run again" on a race or a split runs it the same way.
    if (b.fork) { const g = getGroup(ctx, Number(b.fork)); if (!g) return; b = g.kind === 'race' ? { race: g.opts } : { split: true }; }
    const go = (fn: () => Promise<void>) => { run(task.id, fn).catch((e) => { console.error('multi:', e); note(ctx, task.id, `couldn't start: ${e?.message ?? e}`); }); };
    if (b.race) {
      const o = typeof b.race === 'object' ? b.race : {};
      // Off the queue at once, so no worker takes the parent itself while the race is set up.
      ctx.tasks.update(task.id, { status: 'running', group: 'race' }, task.updatedAt);
      go(async () => { ctx.tasks.update(task.id, { status: 'queued' }, task.updatedAt); await startRace(ctx, ctx.tasks.get(task.id)!, { vendors: o.vendors, judge: o.judge, confirm: o.confirm === true || b.confirm === true }); const g = getGroup(ctx, task.id); if (g) { saveGroup(ctx, g); sync(ctx, g); } });
    } else if (b.split) {
      ctx.tasks.update(task.id, { status: 'running', group: 'split' }, task.updatedAt);
      go(async () => { ctx.tasks.update(task.id, { status: 'queued' }, task.updatedAt); await startSplit(ctx, ctx.tasks.get(task.id)!); const g = getGroup(ctx, task.id); if (g && g.phase !== 'single') { saveGroup(ctx, g); sync(ctx, g); } });
    } else if (b.hold === true && task.repoMode !== 'none' && task.repoMode !== 'folder') {
      setHold(ctx, task.id, 'hold');
      note(ctx, task.id, 'it will stop before merging and wait for the go-ahead');
    }
  },

  onStatus(ctx, task, from) {
    if (from === '') return;
    // Where a held task's work lives, so it can still be cleaned up if the task is deleted.
    const h = holdState(ctx, task.id);
    if (h) ctx.db.prepare('UPDATE multi_hold SET host=?, repo=?, branch=? WHERE task=?').run(task.host, task.repo, task.branch, task.id);
    // Discarded work set going again by hand starts over, and stops before merging as it did the first time.
    if (h === 'discarded' && task.status === 'queued') { setHold(ctx, task.id, 'hold'); ctx.db.prepare('DELETE FROM multi_discards WHERE task=?').run(task.id); }
    if (task.parent) { advance(ctx, task.parent).catch((e) => console.error('multi:', e)); return; }
    const g = getGroup(ctx, task.id);
    if (!g || g.phase === 'single') {
      if (holdState(ctx, task.id) === 'finish' && !WORKING.includes(task.status) && !['failed', 'held', 'cancelled'].includes(task.status)) setHold(ctx, task.id, null);
      return;
    }
    if (task.status === 'cancelled') { advance(ctx, task.id, (x) => stopGroup(ctx, x, 'Stopped by you. Nothing more will be merged.')).catch((e) => console.error('multi:', e)); return; }
    if (task.status === 'queued') {
      // Retry, or a message, put the parent on the queue. It never runs itself: take it straight back off.
      ctx.tasks.update(task.id, { status: from && from !== 'queued' ? (from as any) : 'held' }, ctx.now());
      const msg = ctx.tasks.waiting(task.id) > 0;
      advance(ctx, task.id, (x) => {
        if (!msg) return retry(ctx, x);
        if (!lead(ctx, x, kids(ctx, x.parent))) note(ctx, x.parent, 'your message is kept: it goes to the chosen attempt once there is one. You can also open an attempt and message it directly.');
      }).catch((e) => console.error('multi:', e));
    }
  },

  onPlan(ctx, task, d, more) {
    // Old work under this task's number was sent for removal with this very heartbeat (see onHeartbeat); once the
    // task runs, a late removal would hit its own new work.
    ctx.db.prepare('DELETE FROM multi_discards WHERE task=?').run(task.id);
    const h = holdState(ctx, task.id);
    if (h === 'hold') more.hold = true;
    if (h === 'finish') more.finish = true;
    const c = task.parent ? childOf(ctx, task.id) : null;
    if (c?.role === 'judge' && c.data.model && d?.pick?.vendor === c.data.vendor) d.pick.model = c.data.model;
    if (c?.role === 'integrate' && Array.isArray(c.data.merge)) more.merge = c.data.merge;
  },

  onHeartbeat(ctx, host) {
    // Work to remove on this Mac; a task about to start comes first, so its place is clean before it runs.
    const rows = ctx.db.prepare("SELECT task AS id, repo, branch FROM multi_discards WHERE host=? ORDER BY (task IN (SELECT id FROM tasks WHERE status='queued')) DESC, at LIMIT 10").all(host) as any[];
    return rows.length ? { discard: rows.map((r) => ({ id: r.id, repo: r.repo, branch: r.branch })) } : undefined;
  },

  tick(ctx) {
    const now = ctx.now();
    for (const r of ctx.db.prepare("SELECT parent FROM multi_groups WHERE phase NOT IN ('single','done','cancelled')").all() as any[]) {
      if (!ctx.tasks.get(r.parent)) continue;
      advance(ctx, r.parent).catch((e) => console.error('multi:', e));
    }
    // Groups whose parent was deleted, and held work whose task is gone: tidy up, here and on the Macs.
    for (const r of ctx.db.prepare('SELECT h.task, h.state, h.host, h.repo, h.branch FROM multi_hold h LEFT JOIN tasks t ON t.id=h.task WHERE t.id IS NULL').all() as any[]) {
      if (r.state !== 'discarded' && r.host && r.repo && r.branch) ctx.db.prepare('INSERT OR REPLACE INTO multi_discards (task, host, repo, branch, at) VALUES (?,?,?,?,?)').run(r.task, r.host, r.repo, r.branch, now);
      ctx.db.prepare('DELETE FROM multi_hold WHERE task=?').run(r.task);
    }
    ctx.db.exec('DELETE FROM multi_groups WHERE parent NOT IN (SELECT id FROM tasks)');
    ctx.db.exec('DELETE FROM multi_children WHERE task NOT IN (SELECT id FROM tasks)');
    ctx.db.prepare('DELETE FROM multi_discards WHERE at<?').run(now - 30 * 86400);
  },

  async handle(ctx, req, res, url) {
    const p = url.pathname;
    if (req.method === 'GET' && p === '/api/multi/suggest') { ctx.send(res, 200, suggestSplit(url.searchParams.get('task') ?? '')); return true; }
    // The worker's word that a discarded task's worktree and branch are gone.
    if (req.method === 'POST' && p === '/api/hold/discarded') {
      ctx.db.prepare('DELETE FROM multi_discards WHERE task=?').run(Number((await ctx.json(req)).id));
      ctx.send(res, 200, { ok: true });
      return true;
    }
    // Any task that stopped before merging (POST /api/tasks {hold: true}): send it on, or drop its work.
    const hm = p.match(/^\/api\/hold\/(\d+)\/(finish|discard)$/);
    if (req.method === 'POST' && hm) {
      const id = Number(hm[1]), t = ctx.tasks.get(id);
      if (!t) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      if (t.parent) throw bad('This task is one step of a race or a split: decide on its parent task.');
      if (!holdState(ctx, id)) throw bad('This task was not asked to stop before merging.');
      if (holdState(ctx, id) === 'discarded') throw bad('This task\'s work was already discarded.');
      if (hm[2] === 'finish') {
        if (t.status !== 'done_local' || holdState(ctx, id) !== 'hold') throw bad(`This task is ${t.status.replace(/_/g, ' ')}: there is nothing waiting to be merged.`);
        finishTask(ctx, id, 'go-ahead given: going on to review, merge and deploy');
      } else discardTask(ctx, id, 'Discarded by you: its branch and worktree are removed');
      ctx.send(res, 200, ctx.tasks.get(id));
      return true;
    }
    const m = p.match(/^\/api\/multi\/(\d+)(?:\/(use|go|discard|retry))?$/);
    if (!m) return false;
    const id = Number(m[1]);
    if (req.method === 'GET' && !m[2]) {
      const v = view(ctx, id);
      if (!v) { ctx.send(res, 404, { error: 'not a race or a split' }); return true; }
      if (v.waiting) advance(ctx, id).catch(() => {}); // a message sent to the parent finds its way on
      ctx.send(res, 200, v);
      return true;
    }
    if (req.method !== 'POST' || !m[2]) return false;
    const g0 = getGroup(ctx, id);
    if (!g0 || g0.phase === 'single' || !ctx.tasks.get(id)) { ctx.send(res, 404, { error: 'not a race or a split' }); return true; }
    const b = await ctx.json(req);
    if (m[2] === 'use' || m[2] === 'go') {
      await advance(ctx, id, (g) => use(ctx, g, m[2] === 'go' ? String(g.data.chosen ?? g.data.verdict?.winner ?? '') : String(b.slot ?? '').toUpperCase()));
    } else if (m[2] === 'discard') {
      await advance(ctx, id, (g) => {
        const l = lead(ctx, g, kids(ctx, id));
        if (g.phase === 'done' || (g.phase === 'finishing' && l && ['merging', 'deploying'].includes(l.status))) throw bad('Too late to discard: it is already merging.');
        stopGroup(ctx, g, g.kind === 'race' ? 'Both attempts were discarded. Nothing was merged.' : 'The parts were discarded. Nothing was merged.');
      });
    } else {
      // Retry one part alone (its number), or everything that did not finish.
      const n = Number(b.part);
      await advance(ctx, id, async (g) => {
        if (g.kind === 'split' && Number.isInteger(n) && n > 0) {
          const part = (g.data.parts ?? []).find((x: any) => x.n === n);
          if (!part?.task || !ctx.tasks.get(part.task)) throw bad('That part has not been started.');
          if (!['gone', 'done'].includes(look(ctx, part.task).state)) throw bad('That part does not need a retry.');
          if (lastOf(kids(ctx, id), 'integrate')) throw bad('The parts are already being put together.');
          setHold(ctx, part.task, 'hold');
          ctx.tasks.update(part.task, { status: 'queued', result: null, url: null }, ctx.now());
          note(ctx, part.task, 'retry requested');
          g.phase = 'parts'; g.data.why = null;
          return;
        }
        if (!['held', 'cancelled'].includes(g.phase)) throw bad('Nothing here needs a retry.');
        await retry(ctx, g);
      });
    }
    ctx.send(res, 200, view(ctx, id));
    return true;
  },
};
