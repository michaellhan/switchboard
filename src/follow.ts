// Following a task as it happens: the agent's text as it is written, its reasoning, and the pictures it shows.
// This file holds what the worker, the daemon and the tests share; the daemon's routes are in features/follow.ts.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitAtts, type Att } from './session.ts';
import { toJpeg } from './machine.ts';

// --- reasoning ---------------------------------------------------------------
// A "thinking" line in a task's log is the model's reasoning; how long it took rides on a last line, so the
// log stays plain text (the same way a user line carries its attachments).
const SECS_RE = /\n?<secs>(\d+)<\/secs>\s*$/;
export const withSecs = (text: string, secs: number) => `${text}\n<secs>${Math.max(0, Math.round(Number.isFinite(secs) ? secs : 0))}</secs>`;
export function splitSecs(text: string): { text: string; secs: number } {
  const m = SECS_RE.exec(text);
  return m ? { text: text.slice(0, m.index), secs: Number(m[1]) } : { text, secs: 0 };
}

/** A log line as clients get it: reasoning with its seconds, a picture line with its files. */
export function shapeEvent<T extends { kind: string; text: string }>(e: T): T {
  if (e.kind === 'thinking') return { ...e, ...splitSecs(e.text) };
  if (e.kind === 'picture') return { ...e, ...splitAtts(e.text) };
  return e;
}

/** A log line in the Markdown export: reasoning is left out (null), pictures are links; undefined for every other kind. */
export function exportLine(e: { kind: string; text: string }, origin = ''): string | null | undefined {
  if (e.kind === 'thinking') return null;
  if (e.kind !== 'picture') return undefined;
  const x = splitAtts(e.text);
  if (!x.attachments.length) return null;
  return x.attachments.map((a) => `- Picture: [${a.name.replace(/[\[\]]/g, '')}](${origin}/api/uploads/${a.id})`).join('\n');
}

// --- text as it is written -----------------------------------------------------
/** What the worker tells the daemon about the message being written. */
export interface Part { seq: number; text?: string; thinking?: boolean; end?: boolean }

const PART_MAX = 20000; // a log line holds this much, so the growing text stops there too

/** Sends the growing message to the daemon, a few times a second at most and only when it changed. The daemon
 *  shows it until the finished message is in the log, so the log is brought up to date before each message
 *  starts and before it is declared finished. */
export class Follower {
  /** Set when the daemon has no route for this (an older daemon): nothing more is sent. */
  dead = false;
  private seq: number;
  private open = false;
  private thinking = false;
  private text = '';
  private queue: Part[] = [];
  private pumping = false;
  private posted = -1;
  /** from: where message numbers start. A worker starts from the clock, so a later run of the same task counts on from the earlier one. */
  private d: { post(p: Part): Promise<unknown>; drain(): Promise<void>; every?: number; sleep?(ms: number): Promise<void>; from?: number };

  constructor(d: Follower['d']) { this.d = d; this.seq = d.from ?? 0; }

  /** From a driver: the whole message so far, or the reasoning in progress ('' when it ended). */
  partial(kind: 'text' | 'thinking', text: string) {
    if (this.dead) return;
    if (kind === 'thinking') {
      const on = text.length > 0;
      if (on === this.thinking) return;
      this.thinking = on;
    } else {
      if (!text || text === this.text) return;
      if (!this.open) { this.open = true; this.seq++; }
      this.text = text;
    }
    this.push({ seq: this.seq, text: this.open ? this.text.slice(0, PART_MAX) : '', thinking: this.thinking });
  }

  /** The finished message was logged: once the log reaches the daemon, the growing copy goes. */
  said() {
    if (!this.open) return;
    this.open = false;
    this.text = '';
    this.thinking = false;
    this.push({ seq: this.seq, end: true });
  }

  /** The turn is over, whatever was being written. */
  stop() {
    if (this.open) this.said();
    else if (this.thinking) { this.thinking = false; this.push({ seq: this.seq, text: '', thinking: false }); }
  }

  /** Resolves when everything queued has gone out. */
  async idle() { while (this.pumping || this.queue.length) await new Promise((r) => setTimeout(r, 5)); }

  private push(p: Part) {
    if (this.dead) return;
    const last = this.queue.at(-1);
    // Only the newest state of a message is worth sending.
    if (last && !last.end && last.seq === p.seq) this.queue[this.queue.length - 1] = p; else this.queue.push(p);
    void this.pump();
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    try {
      while (this.queue.length && !this.dead) {
        const head = this.queue[0];
        if (head.end || head.seq !== this.posted) await this.d.drain().catch(() => {});
        const p = this.queue.shift()!; // may be newer than what was at the head before the wait
        try { await this.d.post(p); } catch (e: any) {
          if (/: 40[14] /.test(String(e?.message ?? e))) { this.dead = true; this.queue = []; }
        }
        this.posted = p.seq;
        if (!p.end) await sleep(this.d.every ?? 400);
      }
    } finally { this.pumping = false; }
  }
}

// --- pictures from the agent ---------------------------------------------------
export const MAX_PICS = 10;            // a turn
export const MAX_PIC_BYTES = 10 << 20; // each
export const MAX_SHOTS = 6;            // pages rendered for the agent, a turn
const PIC_RE = /\.(png|jpe?g|gif|webp|heic|heif)$/i;
const PIC_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif' };
export const picMime = (name: string) => PIC_MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';

export interface Pic { path: string; name: string; size: number; stamp: string }
export interface ShotRequest { file: string; name: string; target: string; size: string | null; error: string }
/** A new task the agent asked for: the body for POST /api/tasks, or why it can't be started. */
export interface TaskRequest { file: string; name: string; body: TaskBody | null; error: string }
export interface TaskBody { prompt: string; repo?: string; vendor?: string; model?: string; effort?: string; mode?: string }
export const MAX_TASKS_TURN = 5;       // tasks an agent starts, a turn
const MAX_TASK_BYTES = 40_000;

/** A task's outbox: the folder (outside its worktree) where the agent saves pictures for the user to see.
 *  What has been shown is remembered in the folder, so a picture shows once, and again if it is saved anew. */
export class Outbox {
  dir: string;
  private shown: Record<string, string> = {};
  private turnPics = 0;
  private turnShots = 0;
  private turnTasks = 0;
  private told = new Set<string>();

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    try { const j = JSON.parse(readFileSync(join(dir, '.shown.json'), 'utf8')); if (j && typeof j === 'object') this.shown = j; } catch {}
  }

  /** A new turn: the per-turn limits start again. */
  turn() { this.turnPics = 0; this.turnShots = 0; this.turnTasks = 0; this.told.clear(); }

  private list(re: RegExp, all: boolean, now: number): Pic[] {
    const out: Pic[] = [];
    let names: string[] = [];
    try { names = readdirSync(this.dir).sort(); } catch { return out; }
    for (const name of names) {
      if (name.startsWith('.') || !re.test(name)) continue;
      const path = join(this.dir, name);
      let st;
      try { st = statSync(path); } catch { continue; }
      if (!st.isFile() || st.size === 0) continue;
      // A file changed in the last moments may still be being written.
      if (!all && now - st.mtimeMs < 1500) continue;
      const stamp = `${Math.round(st.mtimeMs)}:${st.size}`;
      if (this.shown[name] !== stamp) out.push({ path, name, size: st.size, stamp });
    }
    return out;
  }

  /** Pictures saved since the last look, within the limits. `notes` says once a turn what was left out and why. */
  fresh(all = false, now = Date.now()): { pics: Pic[]; notes: string[] } {
    const pics: Pic[] = [], notes: string[] = [];
    const say = (key: string, text: string) => { if (!this.told.has(key)) { this.told.add(key); notes.push(text); } };
    for (const p of this.list(PIC_RE, all, now)) {
      if (p.size > MAX_PIC_BYTES) { this.mark([p]); say(`big:${p.name}`, `${p.name} is over 10 MB, so it isn't shown`); continue; }
      if (this.turnPics + pics.length >= MAX_PICS) { say('many', `more than ${MAX_PICS} pictures in one turn: the rest aren't shown`); this.mark([p]); continue; }
      pics.push(p);
    }
    return { pics, notes };
  }

  /** These were shown (or given up on): don't offer them again. */
  mark(pics: Pic[], counted = false) {
    for (const p of pics) this.shown[p.name] = p.stamp;
    if (counted) this.turnPics += pics.length;
    try { writeFileSync(join(this.dir, '.shown.json'), JSON.stringify(this.shown)); } catch {}
  }

  /** Pages the agent asked to have rendered: NAME.shot holds a path (and optionally a size) and becomes NAME.png. */
  requests(now = Date.now()): ShotRequest[] {
    const out: ShotRequest[] = [];
    for (const p of this.list(/\.shot$/i, false, now)) {
      let body = '';
      try { body = readFileSync(p.path, 'utf8'); } catch { continue; }
      const r = { file: p.path, name: basename(p.name, extname(p.name)), ...parseShot(body) };
      if (!r.error && this.turnShots >= MAX_SHOTS) r.error = `only ${MAX_SHOTS} pages are rendered in one turn`;
      if (!r.error) this.turnShots++;
      out.push(r);
    }
    return out;
  }
  /** New tasks the agent asked to start: each NAME.task file, read once and removed. */
  taskRequests(now = Date.now()): TaskRequest[] {
    const out: TaskRequest[] = [];
    for (const p of this.list(/\.task$/i, false, now)) {
      let body = '';
      try { body = p.size > MAX_TASK_BYTES ? '' : readFileSync(p.path, 'utf8'); } catch { continue; }
      const r: TaskRequest = { file: p.path, name: basename(p.name, extname(p.name)), ...(p.size > MAX_TASK_BYTES ? { body: null, error: 'the request is over 40 KB' } : parseTaskFile(body)) };
      if (!r.error && this.turnTasks >= MAX_TASKS_TURN) r.error = `only ${MAX_TASKS_TURN} tasks are started in one turn`;
      if (!r.error) this.turnTasks++;
      out.push(r);
    }
    return out;
  }
}

/** What a NAME.shot file asks for: a local HTML file on the first line, optionally WIDTHxHEIGHT on the second. */
export function parseShot(body: string): { target: string; size: string | null; error: string } {
  const lines = body.split('\n').map((x) => x.trim()).filter(Boolean);
  let target = lines[0] ?? '';
  const size = lines.slice(1).find((x) => /^\d{2,5}x\d{2,5}$/.test(x)) ?? null;
  if (!target) return { target, size, error: 'the request is empty: put the path of an HTML file on its first line' };
  if (/^file:\/\//i.test(target)) { try { target = fileURLToPath(target); } catch { return { target, size, error: 'that file address could not be read' }; } }
  if (/^https?:\/\//i.test(target)) return { target, size, error: 'only files are rendered this way; for a page on a local server run the sb-shot helper yourself' };
  if (!isAbsolute(target)) return { target, size, error: 'give the file\'s full path' };
  if (!existsSync(target)) return { target, size, error: `no file at ${target}` };
  return { target, size, error: '' };
}

/** The script agents (and the worker, for sandboxed ones) take screenshots with. */
export const shotScript = (root: string) => join(root, 'bin', 'sb-shot.mjs');

/** Render the pages the agent asked for, with the network off. Each NAME.shot becomes NAME.png, or NAME.txt saying why not. */
export async function renderShots(box: Outbox, root: string, note: (text: string) => void): Promise<void> {
  for (const r of box.requests()) {
    const out = join(box.dir, `${r.name}.png`), why = join(box.dir, `${r.name}.txt`);
    let error = r.error;
    if (!error) {
      const args = [shotScript(root), r.target, out, '--offline', ...(r.size ? ['--size', r.size] : [])];
      const res = await new Promise<{ code: number; out: string }>((done) => execFile(process.execPath, args, { timeout: 90000, encoding: 'utf8' }, (e: any, so, se) =>
        done({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}\n${se}`.trim() })));
      if (res.code !== 0) error = res.out.split('\n').filter((l) => !/unrecognized flag|Try --help/.test(l)).slice(0, 4).join(' ') || 'the page could not be rendered';
    }
    try { rmSync(r.file, { force: true }); } catch {}
    if (error) {
      try { writeFileSync(why, `No picture: ${error}\n`); } catch {}
      note(`couldn't render ${r.name} for the agent: ${error}`);
    } else try { rmSync(why, { force: true }); } catch {}
  }
}

/** What a NAME.task file asks for: the request itself, optionally after header lines `repo:`, `agent:`, `model:`,
 *  `effort:` and `mode:` (a blank line or the first other line ends them). A JSON object with the same keys (agent
 *  or vendor, prompt) works too. */
export function parseTaskFile(text: string): { body: TaskBody | null; error: string } {
  const no = (error: string) => ({ body: null, error });
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) return no('the request is empty: write what the new task should do');
  let raw: Record<string, unknown> = {};
  if (t.startsWith('{')) {
    try { raw = JSON.parse(t); } catch { return no('the file starts with { but is not valid JSON'); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return no('the JSON must be an object with a "prompt"');
    if (raw.agent != null && raw.vendor == null) raw.vendor = raw.agent;
  } else {
    const lines = t.split('\n');
    let i = 0;
    for (; i < lines.length; i++) {
      const m = /^\s*(repo|project|agent|vendor|model|effort|mode)\s*:\s*(.*?)\s*$/i.exec(lines[i]);
      if (!m) break;
      const k = m[1].toLowerCase();
      raw[k === 'project' ? 'repo' : k === 'agent' ? 'vendor' : k] = m[2];
    }
    raw.prompt = lines.slice(i).join('\n');
  }
  const body: TaskBody = { prompt: String(raw.prompt ?? '').trim() };
  if (!body.prompt) return no('the request has no text after its header lines: write what the new task should do');
  for (const k of ['repo', 'vendor', 'model', 'effort', 'mode'] as const) {
    const v = raw[k];
    if (v == null || v === '') continue;
    if (typeof v !== 'string' || v.length > 120) return no(`${k} must be a short word`);
    body[k] = v.trim();
  }
  return { body, error: '' };
}

/** Start the tasks the agent asked for. Each NAME.task becomes NAME.txt: the new task's number, or why it wasn't started. */
export async function startTasks(box: Outbox, d: {
  /** Queue it with the daemon; throws with the daemon's reason when it refuses. */
  submit(body: TaskBody): Promise<{ id: number; repo?: string }>;
  note(text: string): void;
}): Promise<number> {
  let n = 0;
  for (const r of box.taskRequests()) {
    const why = join(box.dir, `${r.name}.txt`);
    let line = '';
    if (r.body && !r.error) {
      try {
        const made = await d.submit(r.body);
        line = `Started task #${made.id}${made.repo ? ` in ${made.repo}` : ''}. It runs on its own; its result shows in Switchboard, not here.`;
        d.note(`started task #${made.id}: ${r.body.prompt.split('\n')[0].slice(0, 120)}`);
        n++;
      } catch (e: any) { r.error = String(e?.message ?? e).slice(0, 300) || 'the daemon refused it'; }
    }
    if (r.error) { line = `Not started: ${r.error}`; d.note(`couldn't start a task for the agent: ${r.error}`); }
    try { rmSync(r.file, { force: true }); } catch {}
    try { writeFileSync(why, `${line}\n`); } catch {}
  }
  return n;
}

/** Send the outbox's new pictures to the daemon and put them in the conversation. Returns how many went. */
export async function showPictures(box: Outbox, d: {
  all: boolean;
  /** A copy small enough to send, or the file itself. */
  shrink(p: Pic): Promise<{ path: string; mime: string }>;
  upload(path: string, name: string, mime: string): Promise<Att>;
  /** Put the uploaded files in the task's log, after everything already logged. */
  post(ids: number[]): Promise<unknown>;
  note(text: string): void;
}): Promise<number> {
  const { pics, notes } = box.fresh(d.all);
  for (const n of notes) d.note(n);
  if (!pics.length) return 0;
  const ids: number[] = [], sent: Pic[] = [];
  for (const p of pics) {
    try {
      const s = await d.shrink(p);
      if (statSync(s.path).size > MAX_PIC_BYTES) { d.note(`${p.name} is over 10 MB, so it isn't shown`); box.mark([p]); continue; }
      ids.push((await d.upload(s.path, p.name, s.mime)).id);
      sent.push(p);
    } catch (e: any) { d.note(`couldn't show ${p.name}: ${e?.message ?? e}`); box.mark([p]); }
  }
  if (!ids.length) return 0;
  try { await d.post(ids); } catch (e: any) { d.note(`couldn't show ${sent.map((p) => p.name).join(', ')}: ${e?.message ?? e}`); }
  box.mark(sent, true);
  return ids.length;
}

/** A picture in a form to send: a big one, or one browsers can't draw (HEIC), is saved again as a JPEG no wider than 2000 px. */
export async function shrinkPic(p: Pic): Promise<{ path: string; mime: string }> {
  const mime = picMime(p.name);
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime) && p.size <= 3_500_000) return { path: p.path, mime };
  const jpg = join(p.path, '..', `.${p.name}.jpg`);
  rmSync(jpg, { force: true });
  return await toJpeg(p.path, jpg) ? { path: jpg, mime: 'image/jpeg' } : { path: p.path, mime };
}

/** POST a file to the daemon's uploads. */
export async function uploadFile(url: string, token: string, path: string, name: string, mime: string): Promise<Att> {
  const r = await fetch(`${url}/api/uploads?name=${encodeURIComponent(name)}`, {
    method: 'POST', headers: { 'x-sb-token': token, 'content-type': mime }, body: readFileSync(path), signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error(`the daemon answered ${r.status}`);
  return r.json() as Promise<Att>;
}

// --- what the agent is told ----------------------------------------------------
/** Rules added to a task's prompt: how to show the user a picture, and to look at visual work before calling it done. */
export function showRules(outbox: string, root: string, node = process.execPath): string {
  const shot = `${JSON.stringify(node)} ${JSON.stringify(shotScript(root))}`;
  return [
    `To show the user a picture (a screenshot of what you built, a chart, a before and after), save it as a PNG or JPEG in ${outbox} . Every picture saved there appears in the conversation. That folder is outside the project: nothing in it is committed. ${MAX_PICS} pictures a turn at most, 10 MB each.`,
    'If the task changes how something looks (a web page, a dashboard, app screens), look at the result yourself before you say it is done:',
    `- A page that opens from a file: write the file's full path as the only line of ${join(outbox, 'after.shot')} (a second line like 1280x2000 sets the window). switchboard renders it with no window and no network and saves ${join(outbox, 'after.png')} within a few seconds, or after.txt saying why it couldn't. Wait for it, open the picture and check it. Write before.shot the same way before you change anything, when a before and after would help.`,
    `- A page that needs a local server: start it in the background, then run ${shot} http://localhost:PORT/ ${join(outbox, 'after.png')} (add --size 1280x2000 for a long page) and stop the server afterwards. The helper is headless and silent. If it says the browser can't run here, you are in a sandbox: ask to run it outside, or say you could not look. Never open a visible browser window and never use the user's own browser.`,
    'Then say plainly in your summary what you looked at and what you saw. If you could not look, say that instead of guessing. If nothing visual changed, skip all of this.',
  ].join('\n');
}

/** Rules added to a task's prompt: how its agent starts another switchboard task. */
export function startRules(outbox: string, repo: string | null): string {
  return [
    `To start another switchboard task (when the user asks for one, or for separate work they asked for that should run on its own), write the request as a text file named NAME.task in ${outbox} . switchboard queues it as a new task within a few seconds and leaves NAME.txt beside it, saying the new task's number or why it was not started. Wait for it and tell the user.`,
    `The file is what the new task should do, written as a complete request: its agent sees nothing of this conversation. Header lines at the top can choose for it: "repo: topic/name" (default ${repo ? `this task's project, ${repo}` : 'switchboard picks the project'}; "repo: auto" lets switchboard pick, "repo: none" means no project), "agent: claude|codex|agy", "model: …", "effort: low|medium|high|max", "mode: auto|bypass|plan".`,
    `At most ${MAX_TASKS_TURN} a turn. Do not start a task to do this task's own work, and do not wait for one to finish: its result appears in Switchboard.`,
  ].join('\n');
}
