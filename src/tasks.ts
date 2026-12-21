// Task queue, per-task event log and pending approvals, in the daemon's SQLite file.
import type { DatabaseSync } from 'node:sqlite';
import { splitAtts, type Mode, type MessageKind, type Att, type Said } from './session.ts';

/** What a vendor prints in the agent's place when a login is at its limit. */
const LIMIT_NOTE = /^(?:You['’]ve hit your [\w -]{2,30} limit\b|Claude AI usage limit reached)[^\n]{0,250}$/;

export type TaskStatus =
  | 'queued' | 'running' | 'testing' | 'reviewing' | 'merging' | 'deploying'
  | 'merged' | 'deployed' | 'deploy_failed' | 'pr_open' | 'not_merged' | 'done_local' | 'answered' | 'no_changes' | 'held' | 'failed' | 'cancelled';

export const ACTIVE: TaskStatus[] = ['running', 'testing', 'reviewing', 'merging', 'deploying'];
export const FINAL: TaskStatus[] = ['merged', 'deployed', 'deploy_failed', 'pr_open', 'not_merged', 'done_local', 'answered', 'no_changes', 'failed', 'cancelled'];

/** Endings that show as unread until the task is opened: all but one the user cancelled themselves. */
export const UNREAD: TaskStatus[] = [...FINAL.filter((s) => s !== 'cancelled'), 'held'];

export interface Task {
  id: number;
  createdAt: number;
  updatedAt: number;
  repo: string;          // path relative to ~/projects, e.g. sites/website ('' when repoMode is none)
  repoMode: RepoMode;
  /** More projects the same change spans (a backend and its frontend): each gets a worktree on the task's branch
   *  beside the main one, and is committed, reviewed and merged with it. Empty for most tasks. */
  also: string[];
  prompt: string;
  taskClass: string;
  vendorPin: string | null; // user forced a vendor
  modelPin: string | null;  // and the exact model on that vendor (always set for an extra vendor)
  accountPin: string | null; // and which of that vendor's logins; null = the one with the most room
  effort: string | null;    // reasoning effort the user picked (low, medium, high, max); null = the vendor's default
  status: TaskStatus;
  host: string | null;
  hostPin: string | null;   // requested worker, or null for automatic routing
  hostChosen: boolean;      // the device picker requires this worker even if its capabilities change
  vendor: string | null;
  account: string | null;   // which of the vendor's logins runs it (null = the main one); its session lives there
  model: string | null;
  billing: string | null;
  branch: string | null;
  branchPushed: boolean;
  sessionId: string | null;
  attempts: number;
  result: string | null; // final summary / error
  review: string | null; // JSON from reviewer
  url: string | null;    // merged commit (old tasks: PR URL)
  heartbeat: number | null;
  mode: Mode;            // permission mode; can change while it runs
  modeAuto: boolean;     // picked by switchboard (src/mode.ts), not by the user: a later message may take it to bypass
  tools: string[];       // connectors turned on for it (Gmail, Google Calendar, …); these run on Claude
  sideSession: string | null; // the side chat's own session, forked from the task's
  title: string | null;  // the user's own name for it; otherwise clients show autoTitle, then the prompt's first line
  autoTitle: string | null;  // a name made for it from what was asked (src/title.ts), kept fresh as messages arrive
  pinned: boolean;
  archived: boolean;
  attachments: Att[];    // files sent with the first prompt
  usage: Usage | null;   // what the agents' runs added up to
  diffStat: DiffStat | null; // size of the change it made (the diff itself is in the diffs table)
  parent: number | null; // the task this one is a step of (a race's contender, a split's part); such tasks stay out of the list
  group: string | null;  // race or split: this task stands for several child tasks (src/features/multi.ts)
  startedBy: number | null; // the task whose agent started this one (it is a task of its own, in the list)
  /** It finished (or stopped and needs the user) since the user last opened it: lists show a dot until they do. */
  unread: boolean;
}

export interface Usage { secs: number; tokensIn: number; tokensOut: number; usd: number }
export interface DiffStat { files: number; adds: number; dels: number }
export interface DiffFile { path: string; adds: number; dels: number; status: 'modified' | 'added' | 'deleted' | 'renamed' }
export interface Upload extends Att { at: number; taskId: number | null; path: string }
export interface Prompt { id: number; name: string; text: string }

/** Per-file counts from a unified git diff. */
export function diffFiles(text: string): DiffFile[] {
  const out: DiffFile[] = [];
  let f: DiffFile | null = null;
  for (const line of text.split('\n')) {
    const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (m) { f = { path: m[2], adds: 0, dels: 0, status: 'modified' }; out.push(f); continue; }
    if (!f) continue;
    if (line.startsWith('new file mode')) f.status = 'added';
    else if (line.startsWith('deleted file mode')) f.status = 'deleted';
    else if (line.startsWith('rename from ')) f.status = 'renamed';
    else if (line.startsWith('+') && !line.startsWith('+++')) f.adds++;
    else if (line.startsWith('-') && !line.startsWith('---')) f.dels++;
  }
  return out;
}

/** Something the user sent to a task after it started. */
export interface Message {
  id: number;
  taskId: number;
  at: number;
  kind: MessageKind;
  text: string;
  state: 'pending' | 'sent' | 'done' | 'dropped'; // sent: handed to the worker; done: a side question with its answer
  answer: string | null;
  answeredAt: number | null;
  attachments: Att[];
  /** A worker has it, but it isn't in the conversation yet: shown as on its way, so it never drops out of sight. */
  delivering: boolean;
}

/** pick: the user chose the repo; guess: switchboard chose it; new: create it first; none: no repo, a scratch folder. */
/** pick: chosen by the user; guess: chosen by switchboard; new: a project to create; none: no repo; folder: a whole
 *  topic folder (repo is e.g. markets), read and not changed; ask: waiting for the user to say which. */
export type RepoMode = 'pick' | 'guess' | 'new' | 'none' | 'folder' | 'ask';

/** Results used to end with a list of everything in the task's scratch folder; it only got in the way, so old ones lose it here. */
const withoutFiles = (s: string | null) => s && s.replace(/(^|\n\n)Files \(\d+\) in \/[^\n]*\/\.switchboard\/scratch\/task-\d+ on [^\n]*$/, '');

const row = (r: any): Task => ({
  id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, repo: r.repo, repoMode: r.repo_mode ?? 'pick', also: safeList(r.also), prompt: r.prompt,
  taskClass: r.task_class, vendorPin: r.vendor_pin, modelPin: r.model_pin ?? null, accountPin: r.account_pin ?? null, effort: r.effort ?? null, status: r.status, host: r.host, hostPin: r.host_pin ?? null, hostChosen: !!r.host_chosen, vendor: r.vendor, account: r.account ?? null,
  model: r.model, billing: r.billing, branch: r.branch, branchPushed: !!r.branch_pushed, sessionId: r.session_id, attempts: r.attempts,
  result: withoutFiles(r.result), review: r.review, url: r.url, heartbeat: r.heartbeat,
  mode: r.mode ?? 'ask', modeAuto: !!r.mode_auto, tools: safeList(r.tools), sideSession: r.side_session ?? null,
  title: r.title ?? null, autoTitle: r.auto_title ?? null, pinned: !!r.pinned, archived: !!r.archived, attachments: safeAtts(r.attachments),
  usage: r.secs || r.tokens_in || r.tokens_out || r.usd ? { secs: Math.round((r.secs ?? 0) * 10) / 10, tokensIn: r.tokens_in ?? 0, tokensOut: r.tokens_out ?? 0, usd: r.usd ?? 0 } : null,
  diffStat: safeObj(r.diff_stat),
  parent: r.parent ?? null, group: r.grp ?? null, startedBy: r.started_by ?? null,
  unread: !!r.unread,
});
const safeObj = (s: any) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };
const safeAtts = (s: any): Att[] => { try { const j = JSON.parse(s ?? '[]'); return Array.isArray(j) ? j.filter((a) => a && Number.isInteger(a.id)) : []; } catch { return []; } };
const upload = (r: any): Upload => ({ id: r.id, at: r.at, name: r.name, mime: r.mime, size: r.size, taskId: r.task_id ?? null, path: r.path });
export const attOf = (u: Upload): Att => ({ id: u.id, name: u.name, mime: u.mime, size: u.size });
const safeList = (s: any): string[] => { try { const j = JSON.parse(s ?? '[]'); return Array.isArray(j) ? j.map(String) : []; } catch { return []; } };
const msg = (r: any): Message => ({ id: r.id, taskId: r.task_id, at: r.at, kind: r.kind, text: r.text, state: r.state, answer: r.answer ?? null, answeredAt: r.answered_at ?? null, attachments: safeAtts(r.attachments),
  delivering: r.kind !== 'side' && r.state === 'sent' && !r.logged });

const COLS: Record<string, string> = {
  status: 'status', host: 'host', hostPin: 'host_pin', vendor: 'vendor', account: 'account', model: 'model', billing: 'billing', branch: 'branch', branchPushed: 'branch_pushed',
  sessionId: 'session_id', attempts: 'attempts', result: 'result', review: 'review', url: 'url',
  heartbeat: 'heartbeat', taskClass: 'task_class', mode: 'mode', modeAuto: 'mode_auto', sideSession: 'side_session',
  title: 'title', autoTitle: 'auto_title', pinned: 'pinned', archived: 'archived', vendorPin: 'vendor_pin', modelPin: 'model_pin', accountPin: 'account_pin', effort: 'effort',
  parent: 'parent', group: 'grp', repo: 'repo', repoMode: 'repo_mode', also: 'also',
};

export class Tasks {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        repo TEXT NOT NULL, prompt TEXT NOT NULL, task_class TEXT NOT NULL, vendor_pin TEXT,
        status TEXT NOT NULL, host TEXT, vendor TEXT, model TEXT, billing TEXT, branch TEXT, session_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, result TEXT, review TEXT, url TEXT, heartbeat INTEGER);
      CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);
      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, vendor TEXT NOT NULL,
        summary TEXT NOT NULL, detail TEXT NOT NULL, decision TEXT, decided_at INTEGER);
      CREATE TABLE IF NOT EXISTS workers (
        host TEXT PRIMARY KEY, seen_at INTEGER NOT NULL, info TEXT NOT NULL);
    `);
    try { this.db.exec('ALTER TABLE tasks ADD COLUMN model_pin TEXT'); } catch {} // already there
    try { this.db.exec("ALTER TABLE tasks ADD COLUMN repo_mode TEXT NOT NULL DEFAULT 'pick'"); } catch {}
    try { this.db.exec("ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'ask'"); } catch {}
    try { this.db.exec("ALTER TABLE tasks ADD COLUMN tools TEXT NOT NULL DEFAULT '[]'"); } catch {}
    try { this.db.exec('ALTER TABLE tasks ADD COLUMN side_session TEXT'); } catch {}
    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', answer TEXT, answered_at INTEGER);
      CREATE INDEX IF NOT EXISTS messages_task ON messages(task_id, id);
      CREATE TABLE IF NOT EXISTS uploads (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
        path TEXT NOT NULL, task_id INTEGER);
      CREATE TABLE IF NOT EXISTS diffs (task_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, text TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, text TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    for (const col of ['title TEXT', 'auto_title TEXT', 'pinned INTEGER NOT NULL DEFAULT 0', 'archived INTEGER NOT NULL DEFAULT 0', "attachments TEXT NOT NULL DEFAULT '[]'",
      'secs REAL NOT NULL DEFAULT 0', 'tokens_in INTEGER NOT NULL DEFAULT 0', 'tokens_out INTEGER NOT NULL DEFAULT 0', 'usd REAL NOT NULL DEFAULT 0', 'diff_stat TEXT', 'effort TEXT', 'mode_auto INTEGER NOT NULL DEFAULT 0']) {
      try { this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`); } catch {} // already there
    }
    try { this.db.exec("ALTER TABLE messages ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'"); } catch {}
    // logged: the message is in the task's log, so the agent has it. takes: how often a worker was given it.
    try { this.db.exec('ALTER TABLE messages ADD COLUMN logged INTEGER NOT NULL DEFAULT 0'); this.db.exec("UPDATE messages SET logged=1 WHERE state='sent'"); } catch {}
    try { this.db.exec('ALTER TABLE messages ADD COLUMN takes INTEGER NOT NULL DEFAULT 0'); } catch {}
    for (const col of ['parent INTEGER', 'grp TEXT', 'account TEXT', 'host_pin TEXT', 'host_chosen INTEGER NOT NULL DEFAULT 0', 'was TEXT', 'account_pin TEXT', 'branch_pushed INTEGER NOT NULL DEFAULT 0', 'started_by INTEGER', "also TEXT NOT NULL DEFAULT '[]'",
      'unread INTEGER NOT NULL DEFAULT 0']) { try { this.db.exec(`ALTER TABLE tasks ADD COLUMN ${col}`); } catch {} }
  }

  create(t: { host?: string | null; repo: string; repoMode?: RepoMode; also?: string[]; prompt: string; taskClass: string; vendorPin?: string | null; modelPin?: string | null; accountPin?: string | null; effort?: string | null; mode?: Mode; modeAuto?: boolean; tools?: string[]; attachments?: Att[]; parent?: number | null; startedBy?: number | null }, now: number): Task {
    const r = this.db.prepare(
      'INSERT INTO tasks (created_at, updated_at, repo, repo_mode, also, prompt, task_class, vendor_pin, model_pin, account_pin, effort, status, mode, mode_auto, tools, attachments, parent, started_by, host_pin, host_chosen) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *',
    ).get(now, now, t.repo, t.repoMode ?? 'pick', JSON.stringify(t.also ?? []), t.prompt, t.taskClass, t.vendorPin ?? null, t.modelPin ?? null, t.accountPin ?? null, t.effort ?? null, 'queued', t.mode ?? 'ask', t.modeAuto ? 1 : 0, JSON.stringify(t.tools ?? []), JSON.stringify(t.attachments ?? []), t.parent ?? null, t.startedBy ?? null, t.host ?? null, t.host ? 1 : 0);
    const task = row(r);
    this.claimUploads(task.attachments, task.id);
    return task;
  }

  /** The sidebar's list: newest first, pinned ones always on the first page, archived ones only when asked for. */
  search(o: { q?: string; archived?: boolean; before?: number; limit?: number }): { tasks: Task[]; more: boolean } {
    const limit = Math.min(200, Math.max(1, o.limit ?? 60));
    const where: string[] = ['parent IS NULL'], vals: any[] = []; // a race's contenders and a split's parts show under their parent
    if (!o.archived) where.push('archived=0');
    if (o.before) { where.push('id<?'); vals.push(o.before); }
    const q = (o.q ?? '').trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(prompt LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR repo LIKE ? ESCAPE '\\' OR result LIKE ? ESCAPE '\\' OR CAST(id AS TEXT)=?)");
      vals.push(like, like, like, like, q.replace(/^#/, ''));
    }
    const sql = `SELECT * FROM tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    const rows = (this.db.prepare(sql).all(...vals, limit + 1) as any[]).map(row);
    const more = rows.length > limit;
    const tasks = rows.slice(0, limit);
    if (!o.before && !q) {
      const have = new Set(tasks.map((t) => t.id));
      for (const p of (this.db.prepare(`SELECT * FROM tasks WHERE pinned=1 AND parent IS NULL${o.archived ? '' : ' AND archived=0'} ORDER BY id DESC LIMIT 50`).all() as any[]).map(row)) if (!have.has(p.id)) tasks.push(p);
    }
    return { tasks, more };
  }

  /** What an agent's run cost, added to the task's running totals. */
  addUsage(id: number, u: Partial<Usage>) {
    const n = (x: any, max: number) => (Number.isFinite(Number(x)) ? Math.min(max, Math.max(0, Number(x))) : 0);
    // A child's runs count toward its parent too, so a race or a split shows what it cost as a whole.
    this.db.prepare('UPDATE tasks SET secs=secs+?, tokens_in=tokens_in+?, tokens_out=tokens_out+?, usd=usd+? WHERE id=? OR id=(SELECT parent FROM tasks WHERE id=?)')
      .run(n(u.secs, 86400), Math.round(n(u.tokensIn, 1e9)), Math.round(n(u.tokensOut, 1e9)), n(u.usd, 100), id, id);
  }

  // --- the change a task made ---
  setDiff(id: number, text: string, now: number): DiffStat {
    const files = diffFiles(text);
    const stat = { files: files.length, adds: files.reduce((a, f) => a + f.adds, 0), dels: files.reduce((a, f) => a + f.dels, 0) };
    this.db.prepare('INSERT INTO diffs (task_id, at, text) VALUES (?,?,?) ON CONFLICT(task_id) DO UPDATE SET at=excluded.at, text=excluded.text').run(id, now, text);
    this.db.prepare('UPDATE tasks SET diff_stat=? WHERE id=?').run(files.length ? JSON.stringify(stat) : null, id);
    return stat;
  }

  diff(id: number): { at: number; text: string } | null {
    return (this.db.prepare('SELECT at, text FROM diffs WHERE task_id=?').get(id) as any) ?? null;
  }

  /** The agent's latest checklist, if it keeps one. */
  todos(id: number): { text: string; status: string }[] | null {
    const r = this.db.prepare("SELECT text FROM events WHERE task_id=? AND kind='todo' ORDER BY id DESC LIMIT 1").get(id) as any;
    try { const j = r ? JSON.parse(r.text) : null; return Array.isArray(j) ? j.filter((x) => x && typeof x.text === 'string').map((x) => ({ text: x.text, status: String(x.status ?? 'pending') })) : null; } catch { return null; }
  }

  // --- uploads: files sent along with a prompt or a message ---
  addUpload(u: { name: string; mime: string; size: number; path: (id: number) => string }, now: number): Upload {
    const r = this.db.prepare("INSERT INTO uploads (at, name, mime, size, path) VALUES (?,?,?,?,'') RETURNING id").get(now, u.name, u.mime, u.size) as any;
    this.db.prepare('UPDATE uploads SET path=? WHERE id=?').run(u.path(r.id), r.id);
    return this.upload(r.id)!;
  }

  upload(id: number): Upload | null {
    const r = this.db.prepare('SELECT * FROM uploads WHERE id=?').get(id);
    return r ? upload(r) : null;
  }

  /** Uploads by id that no other task has, for attaching to one. */
  freeUploads(ids: unknown, taskId: number | null = null, max = 10): Att[] {
    const out: Att[] = [];
    for (const x of Array.isArray(ids) ? ids.slice(0, max) : []) {
      const u = this.upload(Number(x));
      if (u && (u.taskId == null || u.taskId === taskId) && !out.some((a) => a.id === u.id)) out.push(attOf(u));
    }
    return out;
  }

  claimUploads(atts: Att[], taskId: number) {
    for (const a of atts) this.db.prepare('UPDATE uploads SET task_id=? WHERE id=? AND task_id IS NULL').run(taskId, a.id);
  }

  /** Uploads never attached to anything, older than a day. The caller deletes their files. */
  staleUploads(now: number): Upload[] {
    return (this.db.prepare('SELECT * FROM uploads WHERE task_id IS NULL AND at<?').all(now - 86400) as any[]).map(upload);
  }

  dropUpload(id: number) { this.db.prepare('DELETE FROM uploads WHERE id=?').run(id); }

  /** Remove a task and everything kept for it. Returns its uploads, whose files the caller deletes. */
  remove(id: number): Upload[] {
    const ups = (this.db.prepare('SELECT * FROM uploads WHERE task_id=?').all(id) as any[]).map(upload);
    for (const c of this.children(id)) ups.push(...this.remove(c.id)); // its child tasks go with it
    for (const t of ['events', 'messages', 'approvals', 'uploads', 'diffs']) this.db.prepare(`DELETE FROM ${t} WHERE task_id=?`).run(id);
    this.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
    return ups;
  }

  // --- saved prompts ---
  prompts(): Prompt[] {
    return this.db.prepare('SELECT id, name, text FROM prompts ORDER BY name COLLATE NOCASE').all() as any[];
  }

  savePrompt(name: string, text: string, now: number): Prompt {
    return this.db.prepare('INSERT INTO prompts (name, text, at) VALUES (?,?,?) ON CONFLICT(name) DO UPDATE SET text=excluded.text, at=excluded.at RETURNING id, name, text')
      .get(name.slice(0, 60), text.slice(0, 20000), now) as any;
  }

  dropPrompt(id: number): boolean {
    return Number(this.db.prepare('DELETE FROM prompts WHERE id=?').run(id).changes) === 1;
  }

  get(id: number): Task | null {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    return r ? row(r) : null;
  }

  /** The tasks that are steps of this one, oldest first. */
  children(id: number): Task[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE parent=? ORDER BY id').all(id) as any[]).map(row);
  }

  list(limit = 50): Task[] {
    return (this.db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ?').all(limit) as any[]).map(row);
  }

  queued(): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE status='queued' ORDER BY id").all() as any[]).map(row);
  }

  active(host?: string): Task[] {
    const q = `SELECT * FROM tasks WHERE status IN (${ACTIVE.map(() => '?').join(',')})${host ? ' AND host=?' : ''}`;
    return (this.db.prepare(q).all(...ACTIVE, ...(host ? [host] : [])) as any[]).map(row);
  }

  update(id: number, patch: Partial<Task>, now: number) {
    const sets: string[] = ['updated_at=?'];
    const vals: any[] = [now];
    // Reaching an ending the user should look at makes it unread, once per ending (not again when the same status is set twice).
    if (patch.status && UNREAD.includes(patch.status)) { sets.push('unread=CASE WHEN status=? THEN unread ELSE 1 END'); vals.push(patch.status); }
    for (const [k, v] of Object.entries(patch)) {
      const c = COLS[k];
      if (!c) continue;
      sets.push(`${c}=?`);
      vals.push(typeof v === 'boolean' ? Number(v) : Array.isArray(v) ? JSON.stringify(v) : v ?? null);
    }
    this.db.prepare(`UPDATE tasks SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
  }

  /** The user opened it: it is no longer unread. */
  markSeen(id: number) {
    this.db.prepare('UPDATE tasks SET unread=0 WHERE id=? AND unread=1').run(id);
  }

  // Atomically move a queued task to running for a host; false if someone else got it.
  claim(id: number, host: string, patch: Partial<Task>, now: number): boolean {
    const r = this.db.prepare("UPDATE tasks SET status='running', was=NULL, host=?, heartbeat=?, updated_at=? WHERE id=? AND status='queued'")
      .run(host, now, now, id);
    if (Number(r.changes) !== 1) return false;
    this.update(id, patch, now);
    return true;
  }

  addEvent(taskId: number, kind: string, text: string, now: number) {
    this.db.prepare('INSERT INTO events (task_id, at, kind, text) VALUES (?,?,?,?)').run(taskId, now, kind, text.slice(0, 20000));
    if (kind === 'user') this.delivered(taskId, splitAtts(text).text);
  }

  events(taskId: number, after = 0, limit = 500) {
    return this.db.prepare("SELECT id, at, kind, text FROM events WHERE task_id=? AND id>? AND kind!='todo' ORDER BY id LIMIT ?").all(taskId, after, limit);
  }

  /** What happened after the first prompt: each message of the user's, what the agent did and asked, and the last thing it said before the next message. */
  talk(taskId: number): Said[] {
    const out: Said[] = [];
    let last = -1; // where the agent last spoke since the user did
    for (const e of this.db.prepare("SELECT kind, text FROM events WHERE task_id=? AND kind IN ('user','text','tool','step','qa') ORDER BY id").all(taskId) as any[]) {
      const who = e.kind === 'user' ? 'user' : e.kind === 'text' ? 'agent' : e.kind === 'qa' ? 'qa' : 'step';
      const text = (who === 'user' || who === 'agent' ? splitAtts(e.text).text : e.text).trim();
      if (!text || (who === 'agent' && LIMIT_NOTE.test(text))) continue; // the vendor's words, not the agent's: they would hide what it last said
      if (who === 'agent') { if (last >= 0) out.splice(last, 1); last = out.length; }
      else if (who !== 'step') last = -1;
      out.push({ who, text });
    }
    return out;
  }

  // --- messages to a task after it started ---
  addMessage(taskId: number, kind: MessageKind, text: string, now: number, attachments: Att[] = []): Message {
    this.claimUploads(attachments, taskId);
    return msg(this.db.prepare('INSERT INTO messages (task_id, at, kind, text, attachments) VALUES (?,?,?,?,?) RETURNING *').get(taskId, now, kind, text.slice(0, 20000), JSON.stringify(attachments)));
  }

  messages(taskId: number): Message[] {
    return (this.db.prepare("SELECT * FROM messages WHERE task_id=? AND state!='dropped' ORDER BY id").all(taskId) as any[]).map(msg);
  }

  /** Messages for the agent (not side questions) that no worker has taken yet. */
  waiting(taskId: number): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE task_id=? AND state='pending' AND kind!='side'").get(taskId) as any).n);
  }

  /** Hand a task's waiting messages to its worker. urgent: only those sent "now". skip: ones it gave back until the
   *  turn ends (one sent "now" since goes anyway). */
  takeMessages(taskId: number, urgent = false, skip: number[] = []): Message[] {
    return (this.db.prepare(`UPDATE messages SET state='sent', takes=takes+1 WHERE task_id=? AND state='pending' AND kind${urgent ? "='now'" : "!='side'"}
      AND (kind='now' OR id NOT IN (SELECT value FROM json_each(?))) RETURNING *`).all(taskId, JSON.stringify(skip)) as any[])
      .map(msg).sort((a, b) => a.id - b.id);
  }

  /** The worker says the agent was given this message. One that was put back meanwhile counts as delivered after all. */
  private delivered(taskId: number, text: string) {
    const m = this.db.prepare(`SELECT id FROM messages WHERE task_id=? AND kind!='side' AND logged=0 AND takes>0 AND state IN ('sent','pending') AND text=?
      ORDER BY state='sent' DESC, id LIMIT 1`).get(taskId, text) as any;
    if (m) this.db.prepare("UPDATE messages SET state='sent', logged=1 WHERE id=?").run(m.id);
  }

  /** The worker can't give this one to the turn that is running: it waits here again, where it can be taken back. */
  handBack(id: number, taskId: number): boolean {
    return Number(this.db.prepare("UPDATE messages SET state='pending', takes=0 WHERE id=? AND task_id=? AND state='sent' AND logged=0 AND kind!='side'").run(id, taskId).changes) === 1;
  }

  /** The run is over: what its worker had taken but never gave to the agent waits again instead of getting lost. After
   *  three tries a message goes in the log as it is, so a run that always fails early can't repeat itself for ever. */
  putBack(taskId: number, now: number): void {
    for (const r of this.db.prepare("SELECT id, text, takes FROM messages WHERE task_id=? AND state='sent' AND logged=0 AND kind!='side' ORDER BY id").all(taskId) as any[]) {
      if (r.takes < 3) { this.db.prepare("UPDATE messages SET state='pending' WHERE id=?").run(r.id); continue; }
      this.addEvent(taskId, 'user', r.text, now); // marks it delivered
      this.addEvent(taskId, 'error', "That message never reached the agent. Send it again once the task runs.", now);
    }
  }

  /** A worker sends back a message it took too late for its run: that same message waits again, not a copy of it. */
  revive(taskId: number, text: string): Message | null {
    const m = this.db.prepare("SELECT id FROM messages WHERE task_id=? AND kind!='side' AND logged=0 AND takes>0 AND state IN ('sent','pending') AND text=? ORDER BY id LIMIT 1").get(taskId, text) as any;
    return m ? msg(this.db.prepare("UPDATE messages SET state='pending' WHERE id=? RETURNING *").get(m.id)) : null;
  }

  /** Side questions nobody is answering yet, oldest first, with their tasks. */
  pendingSide(): { message: Message; task: Task }[] {
    return (this.db.prepare("SELECT * FROM messages WHERE state='pending' AND kind='side' ORDER BY id LIMIT 20").all() as any[])
      .map((r) => ({ message: msg(r), task: this.get(r.task_id)! })).filter((x) => x.task);
  }

  sendSide(id: number): boolean {
    return Number(this.db.prepare("UPDATE messages SET state='sent' WHERE id=? AND state='pending'").run(id).changes) === 1;
  }

  answerMessage(id: number, taskId: number, answer: string, now: number): boolean {
    return Number(this.db.prepare("UPDATE messages SET state='done', answer=?, answered_at=? WHERE id=? AND task_id=? AND kind='side'")
      .run(answer.slice(0, 20000), now, id, taskId).changes) === 1;
  }

  /** Take back a message that hasn't been delivered. */
  dropMessage(id: number, taskId: number): boolean {
    return Number(this.db.prepare("UPDATE messages SET state='dropped' WHERE id=? AND task_id=? AND state='pending'").run(id, taskId).changes) === 1;
  }

  /** Send a waiting message straight in instead. False if the agent already has it. */
  hurryMessage(id: number, taskId: number): boolean {
    return Number(this.db.prepare("UPDATE messages SET kind='now' WHERE id=? AND task_id=? AND state='pending' AND kind!='side'").run(id, taskId).changes) === 1;
  }

  /** A message put a finished task back in the queue: what it was before, in case the message is taken back. told: its
   *  ending was already announced (it finished before the message came). */
  requeued(id: number, was: { status: string; result: string | null }, told: boolean) {
    this.db.prepare('UPDATE tasks SET was=? WHERE id=?').run(JSON.stringify({ status: was.status, result: was.result, told }), id);
  }

  /** The status the task ended with, also while a message has it waiting to run again. */
  ended(id: number): string {
    const r = this.db.prepare('SELECT status, was FROM tasks WHERE id=?').get(id) as any;
    return (r?.status === 'queued' && safeObj(r.was)?.status) || r?.status || '';
  }

  /** The message that put it back was taken back before anything ran: the task is finished again, as it was. */
  unrequeue(id: number, now: number): { told: boolean } | null {
    const was = safeObj((this.db.prepare("SELECT was FROM tasks WHERE id=? AND status='queued'").get(id) as any)?.was);
    if (!was?.status || this.waiting(id) > 0) return null;
    this.update(id, { status: was.status, result: was.result }, now);
    this.db.prepare('UPDATE tasks SET was=NULL WHERE id=?').run(id);
    return { told: !!was.told };
  }

  addApproval(a: { taskId: number; vendor: string; summary: string; detail: string }, now: number): number {
    const r = this.db.prepare('INSERT INTO approvals (task_id, at, vendor, summary, detail) VALUES (?,?,?,?,?) RETURNING id')
      .get(a.taskId, now, a.vendor, a.summary.slice(0, 500), a.detail.slice(0, 8000)) as any;
    return r.id;
  }

  approval(id: number) {
    return this.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as any;
  }

  pendingApprovals() {
    return this.db.prepare('SELECT * FROM approvals WHERE decision IS NULL ORDER BY id').all();
  }

  decide(id: number, decision: 'allow' | 'deny', now: number): boolean {
    const r = this.db.prepare('UPDATE approvals SET decision=?, decided_at=? WHERE id=? AND decision IS NULL').run(decision, now, id);
    return Number(r.changes) === 1;
  }

  seenWorker(host: string, info: any, now: number) {
    this.db.prepare('INSERT INTO workers (host, seen_at, info) VALUES (?,?,?) ON CONFLICT(host) DO UPDATE SET seen_at=excluded.seen_at, info=excluded.info')
      .run(host, now, JSON.stringify(info));
  }

  workers() {
    return (this.db.prepare('SELECT * FROM workers').all() as any[]).map((w) => ({ host: w.host, seenAt: w.seen_at, ...JSON.parse(w.info) }));
  }

  removeWorker(host: string): boolean {
    return Number(this.db.prepare('DELETE FROM workers WHERE host=?').run(host).changes) === 1;
  }

  // Tasks whose worker stopped heartbeating go back to the queue (worktree is kept on that host).
  requeueStale(now: number, maxAge = 600): number[] {
    const stale = (this.db.prepare(
      `SELECT id FROM tasks WHERE status IN (${ACTIVE.map(() => '?').join(',')}) AND heartbeat < ?`,
    ).all(...ACTIVE, now - maxAge) as any[]).map((r) => r.id);
    for (const id of stale) { this.update(id, { status: 'held', result: 'worker stopped responding; press Retry to run it again' } as any, now); this.putBack(id, now); }
    return stale;
  }
}
