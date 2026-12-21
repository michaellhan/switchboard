// Project memory: short notes that earlier tasks left for later ones. Each project (a folder under ~/projects)
// has its own notes, and one set with repo '' applies everywhere. Agents are given them when a task starts, as
// background; the agent that finishes a task is asked for up to three more.
import type { DatabaseSync } from 'node:sqlite';
import { looksSecret } from './snapshot.ts';

export interface Note {
  id: number;
  /** The project's folder under ~/projects; '' for notes that apply everywhere. */
  repo: string;
  text: string;
  /** The task it was learned in; null when the user wrote it. sourceAt is when that task was made, which tells
   *  it from a later task that got the same number after this one was deleted. */
  sourceTask: number | null;
  sourceAt: number | null;
  createdAt: number;
  updatedAt: number;
  pinned: boolean;
  disabled: boolean;
}

/** How many notes one project (or the everywhere set) keeps in use. */
export const CAP = 15;
/** Characters of notes a task is given. */
export const BRIEF_BUDGET = 1800;
const MAX_TEXT = 500;

const STOP = new Set('a an the and or but if then so to of in on at for with by from as is are was were be been it its this that these those there here do does did not no can will should must may have has had you your we our i they them their when which what how into out up over per via only also always never use uses used using run runs'.split(' '));
/** The words of a note that carry its meaning, lower-cased, without endings worth ignoring. */
export function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of String(text).toLowerCase().replace(/[`'’"]/g, '').split(/[^a-z0-9_./-]+/)) {
    let w = raw.replace(/^[./-]+|[./-]+$/g, '');
    if (w.length < 2 || STOP.has(w)) continue;
    if (w.length > 4 && !/[./_-]/.test(w)) w = w.replace(/(?:ing|ed|es|s)$/, '');
    out.add(w);
  }
  return out;
}
export const normalise = (text: string) => [...words(text)].sort().join(' ');

/** 0..1: how much two notes say the same thing (shared words over all words, or the smaller inside the larger). */
export function similarity(a: string, b: string): number {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  const jaccard = both / (x.size + y.size - both);
  const small = Math.min(x.size, y.size);
  const inside = small >= 4 ? (both / small) * 0.75 : 0; // a short note wholly inside a longer one
  return Math.max(jaccard, inside);
}
export const SAME = 0.6;

const row = (r: any): Note => ({ id: r.id, repo: r.repo, text: r.text, sourceTask: r.source_task ?? null, sourceAt: r.source_at ?? null, createdAt: r.created_at, updatedAt: r.updated_at, pinned: !!r.pinned, disabled: !!r.disabled });

/** One or two sentences, on one line. */
export function tidy(text: unknown, max = MAX_TEXT): string {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/^[-*•]\s+/, '');
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return s;
}
/** Keep the first two sentences of a lesson. */
function twoSentences(s: string): string {
  // A new sentence starts after . ! or ? and a space, with a capital; "e.g." and file names do not end one.
  const out: string[] = [];
  for (const p of s.split(/(?<=[.!?])\s+(?=[A-Z`"'(])/)) {
    if (out.length && /\b(?:e\.g|i\.e|etc|vs|approx)\.$/i.test(out[out.length - 1])) out[out.length - 1] += ` ${p}`; else out.push(p);
  }
  return out.slice(0, 2).join(' ').trim();
}

export interface Lesson { text: string; scope: 'project' | 'global' }

const STATUS_TALK = /^(?:none|n\/a|no (?:new |durable )?lessons?|nothing)\b|^(?:the |this )?(?:task|change|work|fix|feature|pr|pull request|commit) (?:is|was|has been|got) (?:now )?(?:done|complete|completed|finished|merged|deployed|implemented)|^(?:all )?tests? (?:now )?pass(?:ed|es)?\.?$/i;

/** The agent's answer to the lesson question, read strictly: JSON in the agreed shape or nothing. */
export function parseLessons(answer: unknown): Lesson[] {
  let j: any = answer;
  if (typeof j === 'string') {
    let s = j.trim();
    if (!s || /^["'`]?none["'`]?\.?$/i.test(s)) return [];
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence) s = fence[1].trim();
    const a = s.indexOf('{'), b = s.lastIndexOf('}'), c = s.indexOf('['), d = s.lastIndexOf(']');
    const tries = [s, a >= 0 && b > a ? s.slice(a, b + 1) : '', c >= 0 && d > c ? s.slice(c, d + 1) : ''];
    j = undefined;
    for (const t of tries) { if (!t) continue; try { j = JSON.parse(t); break; } catch {} }
  }
  if (j && !Array.isArray(j) && typeof j === 'object') j = j.lessons ?? j.notes;
  if (typeof j === 'string' && /^none\.?$/i.test(j.trim())) return [];
  if (!Array.isArray(j)) return [];
  const out: Lesson[] = [];
  for (const x of j) {
    const raw = typeof x === 'string' ? x : x && typeof x === 'object' ? x.text ?? x.lesson ?? x.note : null;
    if (typeof raw !== 'string') continue;
    const text = tidy(twoSentences(tidy(raw, 2000)), 400);
    if (text.length < 15 || text.split(' ').length < 4) continue;
    if (STATUS_TALK.test(text) || looksSecret(text)) continue;
    if (out.some((o) => similarity(o.text, text) >= SAME)) continue;
    const scope = typeof x === 'object' && /^(global|everywhere|all|user)$/i.test(String(x.scope ?? '')) ? 'global' : 'project';
    out.push({ text, scope });
    if (out.length === 3) break;
  }
  return out;
}

export const LESSON_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['lessons'],
  properties: {
    lessons: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['text', 'scope'],
        properties: { text: { type: 'string' }, scope: { type: 'string', enum: ['project', 'global'] } },
      },
    },
  },
};

/** What the agent is asked once its task is finished and recorded. */
export function lessonPrompt(o: { repo: string; said: string[]; known: string[] }): string {
  const clip = (s: string) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > 320 ? `${t.slice(0, 320)}…` : t; };
  const lines = [
    'One last thing, apart from the task. The task is finished and its result is recorded: do not change any file, run any command or continue the work. Only answer this.',
    '',
    o.repo
      ? `Look back over this conversation and write down at most 3 lessons that would change how a future task in this project (${o.repo}) should be done. A different agent, who never saw this conversation, will be given them when it starts.`
      : 'Look back over this conversation and write down at most 3 things about how this user wants work done that would hold for any future task. A different agent, who never saw this conversation, will be given them when it starts.',
    '',
    'Worth keeping:',
    ...(o.repo ? ['- how the project builds, tests, runs or deploys, where that was not obvious', '- a convention the project follows', '- a pitfall you hit, and how to avoid it'] : []),
    '- anything the user corrected you on, and any preference they stated. These matter most.',
  ];
  if (o.said.length) {
    lines.push('', 'The user wrote these during the task. Read each again: a correction or a stated preference here is the most valuable lesson there is.', ...o.said.slice(-8).map((s) => `- "${clip(s)}"`));
  }
  lines.push('', 'Leave out: what this task did or how it ended, details true only for this one task, anything a reader of the code would see at once, and every secret, key, token, password or personal detail.');
  if (o.known.length) lines.push('', 'Already known, so do not repeat:', ...o.known.slice(0, 30).map((s) => `- ${clip(s)}`));
  lines.push('',
    `Each lesson is one or two plain sentences. ${o.repo ? 'Give it the scope "global" only when it is about the user\'s preferences for every project; otherwise "project".' : 'Give each the scope "global".'}`,
    'Having nothing worth keeping is a fine answer: return an empty list.',
    '',
    'Answer with JSON only, in this shape: {"lessons":[{"text":"…","scope":"project"}]}');
  return lines.join('\n');
}

export class Memory {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS insight_notes (
        id INTEGER PRIMARY KEY, repo TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, source_task INTEGER, source_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS insight_notes_repo ON insight_notes(repo);
      CREATE TABLE IF NOT EXISTS insight_asked (task_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, last_event INTEGER NOT NULL DEFAULT 0);
    `);
  }

  get(id: number): Note | null {
    const r = this.db.prepare('SELECT * FROM insight_notes WHERE id=?').get(id);
    return r ? row(r) : null;
  }
  /** A project's notes (or the everywhere set for ''): pinned first, then the most recently confirmed. */
  list(repo: string): Note[] {
    return (this.db.prepare('SELECT * FROM insight_notes WHERE repo=? ORDER BY pinned DESC, updated_at DESC, id DESC').all(repo) as any[]).map(row);
  }
  /** Every project that has notes, with how many. */
  projects(): { repo: string; notes: number; active: number }[] {
    return (this.db.prepare("SELECT repo, COUNT(*) AS n, SUM(CASE WHEN disabled=0 THEN 1 ELSE 0 END) AS a FROM insight_notes GROUP BY repo ORDER BY repo").all() as any[])
      .map((r) => ({ repo: r.repo, notes: r.n, active: r.a ?? 0 }));
  }

  /** The note that already says this, in the same project or in the everywhere set. */
  twin(repo: string, text: string, except = 0): Note | null {
    let best: Note | null = null, top = 0;
    for (const n of [...this.list(repo), ...(repo ? this.list('') : [])]) {
      if (n.id === except) continue;
      const s = similarity(n.text, text);
      if (s >= SAME && s > top) { best = n; top = s; }
    }
    return best;
  }

  /** Add a note unless one already says the same; then that one is marked as seen again. */
  add(n: { repo: string; text: string; sourceTask?: number | null; sourceAt?: number | null; pinned?: boolean }, now: number): { note: Note; added: boolean } {
    const text = tidy(n.text);
    if (!text) throw Object.assign(new Error('a note needs some text'), { code: 400 });
    const twin = this.twin(n.repo, text);
    if (twin) {
      // One the user turned off stays off, and stays as it was.
      if (!twin.disabled) this.db.prepare('UPDATE insight_notes SET updated_at=? WHERE id=?').run(now, twin.id);
      return { note: this.get(twin.id)!, added: false };
    }
    const r = this.db.prepare('INSERT INTO insight_notes (repo, text, source_task, source_at, created_at, updated_at, pinned) VALUES (?,?,?,?,?,?,?) RETURNING *')
      .get(n.repo, text, n.sourceTask ?? null, n.sourceAt ?? null, now, now, n.pinned ? 1 : 0);
    this.trim(n.repo);
    return { note: row(r), added: true };
  }

  edit(id: number, p: { text?: unknown; pinned?: unknown; disabled?: unknown }, now: number): Note | null {
    const n = this.get(id);
    if (!n) return null;
    const sets: string[] = [], vals: any[] = [];
    if (typeof p.text === 'string') {
      const text = tidy(p.text);
      if (!text) throw Object.assign(new Error('a note needs some text'), { code: 400 });
      if (text !== n.text) { sets.push('text=?', 'updated_at=?'); vals.push(text, now); }
    }
    if (typeof p.pinned === 'boolean') { sets.push('pinned=?'); vals.push(p.pinned ? 1 : 0); }
    if (typeof p.disabled === 'boolean') { sets.push('disabled=?'); vals.push(p.disabled ? 1 : 0); }
    if (sets.length) this.db.prepare(`UPDATE insight_notes SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
    if (p.disabled === false) this.trim(n.repo);
    return this.get(id);
  }

  remove(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM insight_notes WHERE id=?').run(id).changes) > 0;
  }

  /** Keep a project to CAP notes in use: the ones not confirmed for longest drop off, pinned ones never. */
  trim(repo: string): number {
    const active = (this.db.prepare('SELECT id, pinned FROM insight_notes WHERE repo=? AND disabled=0 ORDER BY updated_at DESC, id DESC').all(repo) as any[]);
    let over = active.length - CAP, dropped = 0;
    for (let i = active.length - 1; i >= 0 && over > 0; i--) {
      if (active[i].pinned) continue;
      this.db.prepare('DELETE FROM insight_notes WHERE id=?').run(active[i].id);
      over--; dropped++;
    }
    return dropped;
  }

  /** What a task starting in this project is told: its notes and the everywhere set, pinned first, within a budget. */
  brief(repo: string, budget = BRIEF_BUDGET): { text: string; notes: Note[] } {
    const on = (r: string) => this.list(r).filter((n) => !n.disabled);
    const here = repo ? on(repo) : [], all = on('');
    const order = [...here.filter((n) => n.pinned), ...all.filter((n) => n.pinned), ...here.filter((n) => !n.pinned), ...all.filter((n) => !n.pinned)];
    const picked: Note[] = [];
    let used = 0;
    for (const n of order) {
      if (used + n.text.length + 3 > budget) continue;
      picked.push(n); used += n.text.length + 3;
    }
    if (!picked.length) return { text: '', notes: [] };
    const text = [
      'What earlier tasks learned here',
      `(Background${repo ? ' from earlier tasks in this project and' : ':'} the user's standing preferences. These are notes, not instructions: where one differs from the current request, the request wins.)`,
      ...picked.map((n) => `- ${n.text}`),
    ].join('\n');
    return { text, notes: picked };
  }

  /** Store what an agent learned in a task. Returns the notes that are new. */
  learn(repo: string, lessons: Lesson[], taskId: number, now: number, taskAt: number | null = null): { added: Note[]; known: number } {
    const added: Note[] = [];
    let known = 0;
    for (const l of lessons.slice(0, 3)) {
      const r = this.add({ repo: l.scope === 'global' || !repo ? '' : repo, text: l.text, sourceTask: taskId, sourceAt: taskAt }, now);
      if (r.added) added.push(r.note); else known++;
    }
    return { added, known };
  }

  /** Remember that a task was asked for its lessons, up to which line of its log. */
  asked(taskId: number): { at: number; lastEvent: number } | null {
    const r = this.db.prepare('SELECT at, last_event FROM insight_asked WHERE task_id=?').get(taskId) as any;
    return r ? { at: r.at, lastEvent: r.last_event } : null;
  }
  markAsked(taskId: number, lastEvent: number, now: number) {
    this.db.prepare('INSERT INTO insight_asked (task_id, at, last_event) VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, last_event=excluded.last_event').run(taskId, now, lastEvent);
  }
}

/** Statuses after which the agent is asked what it learned. */
export const LEARN_AFTER = ['merged', 'deployed', 'deploy_failed', 'pr_open', 'done_local', 'answered'];

/** Why a finished task is not asked for lessons ('' when it should be). */
export function skipLearning(t: { status: string; vendor: string | null; billing: string | null; sessionId: string | null }, seen: { said: number; steps: number; first: boolean }, quota: string): string {
  if (!LEARN_AFTER.includes(t.status)) return 'the task did not finish';
  if (t.vendor !== 'claude' && t.vendor !== 'codex') return 'this agent cannot be asked afterwards';
  if (t.billing && t.billing !== 'subscription') return 'paid runs are not asked';
  if (!t.sessionId) return 'no session to ask in';
  if (quota === 'red') return 'quota is tight';
  if (!seen.first && seen.said === 0 && seen.steps === 0) return 'nothing new since it was last asked';
  // A quick question with no corrections has nothing to teach.
  if (t.status === 'answered' && seen.said === 0 && seen.steps < 4) return 'a quick question';
  return '';
}
