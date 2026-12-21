// What the user controls per task beyond the vendor: the exact model, the reasoning effort, and the answers to
// questions an agent asks along the way. Pure helpers shared by the daemon, the worker and the drivers.
import { resolveModel } from './models.ts';
import { extras } from './extra.ts';
import type { Mode } from './session.ts';

// --- effort ------------------------------------------------------------------
/** switchboard's scale. null = the vendor's own default. */
export type Effort = 'low' | 'medium' | 'high' | 'max';
export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'max'];
export const asEffort = (x: unknown): Effort | null => (EFFORTS.includes(x as Effort) ? (x as Effort) : null);

// Every level a vendor may name, weakest first: the nearest one a model supports is used.
const LADDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** The level to send for an effort, given the levels the model supports (none listed: send it as it is). */
export function nearestEffort(effort: Effort | null | undefined, supported: string[] = []): string | null {
  if (!effort) return null;
  if (!supported.length || supported.includes(effort)) return effort;
  const at = LADDER.indexOf(effort);
  const ranked = supported.filter((s) => LADDER.includes(s) && s !== 'none')
    .sort((a, b) => Math.abs(LADDER.indexOf(a) - at) - Math.abs(LADDER.indexOf(b) - at) || LADDER.indexOf(a) - LADDER.indexOf(b));
  return ranked[0] ?? null;
}

/** Antigravity has no effort flag: its model ids end in the level (…-medium, …-high). The same model at another
 *  level is used when it is offered; otherwise the model stays as it is. */
export function agyModel(model: string, effort: Effort | null | undefined, offered: string[]): string {
  const m = /^(.*)-(minimal|low|medium|high|max)$/.exec(model);
  if (!effort || !m) return model;
  for (const level of effort === 'max' ? ['max', 'high'] : [effort]) if (offered.includes(`${m[1]}-${level}`)) return `${m[1]}-${level}`;
  return model;
}

// --- models ------------------------------------------------------------------
export interface VendorModels {
  id: string;
  name: string;
  /** Model ids that can be picked, the configured ones first. role: what routing uses it for (fast, default, deep…). */
  models: { id: string; role?: string }[];
  efforts: Effort[];
  /** False when no worker lists this vendor's models (Claude's aliases): any well-formed id is accepted. */
  listed: boolean;
  extra: boolean;
  /** Its logins on the workers (src/accounts.ts), the ordinary one first; none when no worker has this vendor. */
  accounts: string[];
}
const VENDOR_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const MODEL_ID = /^[\w.:\/\[\]-]{1,80}$/;
type WorkerInfo = { seenAt: number; vendors?: string[]; models?: Record<string, string[]>; accounts?: Record<string, string[]> };

/** What each vendor offers: its models (from config/routing.json and what the workers' CLIs list) and the
 *  efforts it takes. Extra sources are listed while a worker can run them. */
export function catalog(cfg: any, workers: WorkerInfo[], now: number): VendorModels[] {
  const offered = (v: string, maxAge: number) => {
    const all: string[] = [];
    for (const w of workers) if (now - w.seenAt < maxAge) for (const m of w.models?.[v] ?? []) if (!all.includes(m)) all.push(m);
    return all;
  };
  const out: VendorModels[] = [];
  for (const id of ['claude', 'codex', 'agy']) {
    const list = offered(id, 3600);
    const models: { id: string; role?: string }[] = [];
    for (const [role, name] of Object.entries<string>(cfg?.models?.[id] ?? {})) {
      const real = resolveModel(name, list);
      if (real && !models.some((m) => m.id === real)) models.push({ id: real, role });
    }
    for (const m of list) if (!models.some((x) => x.id === m)) models.push({ id: m });
    // Antigravity's effort is part of the model id, so it only has the levels its ids end in.
    const efforts = id === 'agy' ? EFFORTS.filter((e) => list.some((m) => m.endsWith(`-${e}`))) : EFFORTS;
    const accts = [...new Set(workers.filter((w) => now - w.seenAt < 3600 && (w.vendors ?? []).includes(id)).flatMap((w) => (w.accounts?.[id]?.length ? w.accounts[id] : ['main'])))];
    if (accts.includes('main')) { accts.splice(accts.indexOf('main'), 1); accts.unshift('main'); }
    out.push({ id, name: VENDOR_NAMES[id], models, efforts, listed: list.length > 0, extra: false, accounts: accts });
  }
  for (const [id, e] of Object.entries(extras(cfg))) {
    if (!workers.some((w) => now - w.seenAt < 120 && (w.vendors ?? []).includes(id))) continue;
    const list = offered(id, 120);
    const top = (e.top ?? []).filter((m) => list.includes(m));
    out.push({ id, name: e.name, models: [...top, ...list.filter((m) => !top.includes(m)).sort()].map((m) => ({ id: m })), efforts: [], listed: true, extra: true, accounts: [] });
  }
  return out;
}

/** The vendor and model a pick stands for, or why it can't be used. vendor may be left out: the model's own
 *  vendor is found (pinning a model pins its vendor). */
export function pinModel(cat: VendorModels[], vendor: string | null | undefined, model: unknown): { vendor: string; model: string } | { error: string } {
  const name = String(model ?? '').trim();
  if (!MODEL_ID.test(name)) return { error: 'that is not a model name' };
  const owners = vendor ? cat.filter((v) => v.id === vendor) : cat.filter((v) => v.models.some((m) => m.id === name));
  if (!owners.length) return { error: vendor ? `no vendor called ${vendor}` : `no vendor offers a model called ${name}: pick the vendor too` };
  const v = owners[0];
  if (v.models.some((m) => m.id === name)) return { vendor: v.id, model: name };
  // A list from the vendor's own CLI is the truth; without one (Claude) a full model id is taken on trust.
  if (v.listed || v.extra) return { error: `${v.name} doesn't offer ${name} (it has ${v.models.slice(0, 8).map((m) => m.id).join(', ')}${v.models.length > 8 ? ', …' : ''})` };
  return { vendor: v.id, model: name };
}

// --- questions ---------------------------------------------------------------
export interface QOption { label: string; description: string }
/** One question an agent asks the user: a few options to tap, and always room to type something else. */
export interface Question { id: string; header: string; question: string; options: QOption[]; multi: boolean }
/** The user's answer to one question: the options picked, and what they typed instead of (or beside) them. */
export interface Answer { picked: string[]; other: string }

const str = (x: unknown, max: number) => (typeof x === 'string' ? x.trim().slice(0, max) : '');

/** Questions as an agent wrote them (one object, a list, or { questions: [...] }) in switchboard's shape; null
 *  when there is nothing that can be asked. */
export function cleanQuestions(raw: any): Question[] | null {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.questions) ? raw.questions : raw && typeof raw === 'object' ? [raw] : [];
  const out: Question[] = [];
  for (const q of list.slice(0, 4)) {
    const question = str(q?.question ?? q?.text, 600);
    if (!question) continue;
    const options: QOption[] = [];
    for (const o of Array.isArray(q.options) ? q.options.slice(0, 6) : []) {
      const label = str(typeof o === 'string' ? o : o?.label, 120);
      if (label && !options.some((x) => x.label === label)) options.push({ label, description: str(o?.description, 300) });
    }
    let id = str(q.id, 60) || `q${out.length + 1}`;
    if (out.some((x) => x.id === id)) id = `${id}-${out.length + 1}`;
    out.push({ id, header: str(q.header, 40), question, options, multi: (q.multiSelect ?? q.multi) === true && options.length > 1 });
  }
  return out.length ? out : null;
}

const FENCE = /```question[ \t]*\r?\n([\s\S]*?)```/g;
/** The convention for agents without a question tool: the turn ends with a fenced ```question block of JSON.
 *  Returns the questions and the message without the block; null when there is none (or it isn't valid). */
export function parseQuestionBlock(text: string): { questions: Question[]; rest: string } | null {
  const all = [...String(text ?? '').matchAll(FENCE)];
  const m = all.at(-1);
  if (!m) return null;
  let j: any;
  try { j = JSON.parse(m[1]); } catch { return null; }
  const questions = cleanQuestions(j);
  return questions ? { questions, rest: stripQuestionBlock(text) } : null;
}
export const stripQuestionBlock = (text: string) => String(text ?? '').replace(FENCE, '').replace(/\n{3,}/g, '\n\n').trim();

// A list item: "- x", "* x", "1. x", "2) x", "A) x", "(b) x".
const ITEM = /^( {0,3})(?:[-*•]|\(?(\d{1,2}|[A-Za-z])[.)])[ \t]+(\S.*)$/;
// Words that put a choice to the user, which a heading in a report ("What changed?") doesn't have.
const CHOICE = /\b(should (i|we|it|this|that|the)|shall (i|we)|(would|do|did|are|will|can|could) you|you(['’]d| would) (like|prefer|rather)|your (choice|pick|call|preference|favou?rite|answer)|which (one|option|approach|way|of (these|those|them)|would|do|should)|(pick|choose|select) (one|an?|from|between|any|all))\b/i;
// An offer of more work at the end of a finished task. It must not hold the task open.
const OFFER = /\b(want|like) me to\b|\banything else\b|\blet me know\b/i;
// A line that ends by asking, with at most a word on how to answer after it.
const ASKS = /\?(\W*|\W+(select|pick|choose|reply|answer|tap)\b[^?]*)$/i;
const plain = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').trim();

/** A question with options that an agent wrote as ordinary text, so that it can be answered by tapping all the same:
 *  the message ends with a question to the user and a list of 2 to 6 choices. null for anything else, such as a
 *  report that has a list in it. */
export function parseProseQuestion(text: string): { questions: Question[]; rest: string } | null {
  const lines = String(text ?? '').replace(/\r/g, '').trim().split('\n');
  if (lines.some((l) => /^\s*(```|~~~)/.test(l))) return null;
  // The last list in the message, and what comes after it.
  let end = lines.length - 1;
  while (end >= 0 && !ITEM.test(lines[end]) && !/^\s+\S/.test(lines[end])) end--;
  const after = lines.slice(end + 1).map((l) => l.trim()).filter(Boolean);
  if (end < 1 || after.length > 1 || (after[0] ?? '').length > 240) return null;
  let start = end;
  while (start > 0 && (ITEM.test(lines[start - 1]) || /^\s+\S/.test(lines[start - 1]) || (!lines[start - 1].trim() && start > 1 && ITEM.test(lines[start]) && (ITEM.test(lines[start - 2]) || /^\s+\S/.test(lines[start - 2]))))) start--;
  if (!ITEM.test(lines[start])) return null;
  const items: { text: string; more: string[] }[] = [];
  const depth = ITEM.exec(lines[start])![1].length;
  let lettered = true;
  for (const l of lines.slice(start, end + 1)) {
    const m = ITEM.exec(l);
    if (m && m[1].length === depth) { items.push({ text: m[3], more: [] }); lettered &&= /^[A-Za-z]$/.test(m[2] ?? ''); }
    else if (l.trim()) items.at(-1)!.more.push(plain(l.trim().replace(/^[-*•]\s+/, '')));
  }
  if (items.length < 2 || items.length > 6 || items.some((i) => /\?\W*$/.test(i.text))) return null; // several questions, not choices

  // The question stands right before the list, or right after it.
  const head = lines.slice(0, start).map((l) => l.trim());
  while (head.length && !head.at(-1)) head.pop();
  const before = plain(head.at(-1) ?? ''), last = plain(after[0] ?? '');
  const yesNo = items.some((i) => /^\W*(yes|no)\b/i.test(i.text));
  const asks = (s: string) => ASKS.test(s)
    ? !OFFER.test(s.replace(/\b(which|what)\b.*/i, '')) && (lettered || (CHOICE.test(s) && (yesNo || /\b(which|what|how|where|when|who|or)\b/i.test(s))))
    : /^(please )?(pick|choose|select)\b.*:$/i.test(s);
  const lead = asks(before);
  // After a list the question is mostly about the report above it ("Should I deploy?"), so there it has to ask which
  // one, of a list that was brought up as choices.
  if (!lead && !(ASKS.test(last) && asks(last) && /\b(which|prefer|pick|choose)\b/i.test(last) && /\b(options?|choices?|ways?|approach(es)?|alternatives?|ideas?|candidates?)\b.*:$/i.test(before))) return null;
  const options = items.map((i) => {
    const t = i.text.trim();
    const m = /^\*\*(.+?)\*\*[\s:.–—-]*(.*)$/.exec(t) ?? /^(.{1,80}?)(?::\s+|\s+[–—-]\s+)(.+)$/.exec(t);
    let label = plain(m ? m[1] : t).replace(/[:;,]$/, ''), description = [plain(m ? m[2] : ''), ...i.more].filter(Boolean).join(' ');
    if (label.length > 110) { description = [label, description].filter(Boolean).join(' '); label = `${label.slice(0, 90).replace(/\s+\S*$/, '')}…`; }
    return { label, description };
  });
  const questions = cleanQuestions({ question: lead ? before : last, options, multiSelect: /\b(all that apply|any that apply|one or more|pick any|choose any|select any|select all)\b/i.test(`${before} ${last}`) });
  if (questions?.[0].options.length !== items.length) return null;
  return { questions, rest: (lead ? head.slice(0, -1) : head).join('\n').trim() };
}

/** Answers from a client checked against the questions: one per question, picks limited to its options (one
 *  unless it is multi-select). null when a question is left without an answer. */
export function cleanAnswers(qs: Question[], raw: any): Answer[] | null {
  const list = Array.isArray(raw) ? raw : [];
  const out: Answer[] = [];
  for (let i = 0; i < qs.length; i++) {
    const a = list[i] ?? {};
    const labels = qs[i].options.map((o) => o.label);
    let picked: string[] = (Array.isArray(a.picked) ? a.picked : []).map(String).filter((x: string) => labels.includes(x));
    picked = [...new Set(picked)];
    if (!qs[i].multi) picked = picked.slice(0, 1);
    const other = str(a.other ?? a.text, 4000);
    if (!picked.length && !other) return null;
    out.push({ picked, other });
  }
  return out;
}

/** An answer in a few words: "Amber", "Amber, Teal", or what the user typed. */
export const answerLine = (a: Answer) => [...a.picked, a.other].filter(Boolean).join(', ');

/** The question and its answer as two plain lines per question, for the task's log ("qa" events) and exports. */
export function qaText(qs: Question[], as: Answer[]): string {
  const one = (s: string) => s.replace(/\s*\n\s*/g, ' ');
  return qs.map((q, i) => `Q: ${one(q.question)}\nA: ${one(as[i] ? answerLine(as[i]) : '(no answer)')}`).join('\n');
}

/** What an agent that asked through the ```question convention is told next. */
export function answerMessage(qs: Question[], as: Answer[]): string {
  return `The user answered your question${qs.length > 1 ? 's' : ''}:\n${qaText(qs, as)}\n\nCarry on with the task from where you stopped.`;
}

/** When nobody answered in time: go on carefully where a wrong guess is contained, stop where it is not.
 *  plan changes nothing, ask and auto work in a sandbox; bypass has neither a sandbox nor approval prompts. */
export function noAnswer(mode: Mode, hours = 12): string {
  const waited = `The user did not answer within ${hours} hour${hours === 1 ? '' : 's'}.`;
  if (mode === 'bypass') return `${waited} Do not guess: change nothing further, and end your turn by saying what you need decided and what you have done so far.`;
  if (mode === 'plan') return `${waited} Finish the plan with your best judgement, and say which choice you assumed and what the other options would change.`;
  return `${waited} Carry on with your best judgement: take the option that is easiest to undo, and say in your summary what you assumed.`;
}

/** Added to a task's rules, so every agent knows how to ask. tool: the agent's own question tool that switchboard
 *  can answer (Claude's AskUserQuestion, Codex's request_user_input), if it has one in this run. */
export function questionRules(tool: string | null = null): string {
  return [
    'If the task hinges on a decision only the user can make (a real choice between approaches, something hard to undo, a fact you cannot find), ask instead of guessing: a short question and 2 to 4 options, each with a one-line description. The user can always type something else.',
    tool
      ? `Ask with your ${tool} tool and wait for its result. If that tool is not there, end your turn with only this fenced block and nothing after it; the answer arrives as the next message:`
      : 'Ask by ending your turn with only this fenced block and nothing after it; the answer arrives as the next message:',
    '```question',
    '{"question": "Which …?", "options": [{"label": "…", "description": "…"}, {"label": "…", "description": "…"}], "multiSelect": false}',
    '```',
    'The user answers by tapping an option, so every question to them goes this way, also when the task itself is to ask them something or to quiz them. Do not ask any other way: no question or list of choices written as plain text, no tool that leaves you waiting or sleeping for a reply inside your turn.',
    'Unless the user wants to be asked, ask only when it matters. For anything small, decide and say what you assumed.',
  ].join('\n');
}

// Claude Code's AskUserQuestion: input { questions: [{ question, header, options: [{ label, description }],
// multiSelect }] }; the host allows it with updatedInput { questions, answers: { [question text]: "label" } }
// (several labels joined with ", ", or the user's own text).
export const fromClaude = (input: any): Question[] | null => cleanQuestions(input?.questions);
export function claudeAnswers(input: any, qs: Question[], as: Answer[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const orig of Array.isArray(input?.questions) ? input.questions : []) {
    const i = qs.findIndex((q) => q.question === str(orig?.question, 600));
    if (i >= 0 && as[i]) out[String(orig.question)] = answerLine(as[i]); // keyed by the question exactly as Claude wrote it
  }
  return out;
}

// Codex app-server's item/tool/requestUserInput: params { questions: [{ id, header, question, isOther, isSecret,
// options: [{ label, description }] | null }] }; the reply is { answers: { [id]: { answers: string[] } } }.
// Secrets are never asked for: an answer is kept in the task's log.
export function fromCodex(params: any): Question[] | null {
  const list = (Array.isArray(params?.questions) ? params.questions : []).filter((q: any) => !q?.isSecret);
  return cleanQuestions(list.map((q: any) => ({ id: q.id, header: q.header, question: q.question, options: q.options ?? [] })));
}
/** note: said for every question instead of an answer (nobody answered in time). */
export function codexAnswers(params: any, qs: Question[] | null, as: Answer[] | null, note = ''): { answers: Record<string, { answers: string[] }> } {
  const answers: Record<string, { answers: string[] }> = {};
  for (const q of Array.isArray(params?.questions) ? params.questions : []) {
    const i = (qs ?? []).findIndex((x) => x.id === String(q?.id));
    const a = i >= 0 ? as?.[i] : undefined;
    if (q?.isSecret) answers[q.id] = { answers: ['user_note: switchboard does not collect secrets. Ask the user to put it where the task can read it instead.'] };
    else if (a) answers[q.id] = { answers: [...a.picked, ...(a.other ? [`user_note: ${a.other}`] : [])] };
    else answers[q.id] = { answers: note ? [`user_note: ${note}`] : [] };
  }
  return { answers };
}
