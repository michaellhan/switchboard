// Three things on top of the task log: usage history (what the tasks added up to), a read-only share link for
// one conversation, and project memory (notes earlier tasks leave for later ones). The work is in src/insight/.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import type { Feature, Ctx } from './index.ts';
import type { Task } from '../tasks.ts';
import { splitAtts } from '../session.ts';
import { judgeVendor } from '../pace.ts';
import { initUsage, addRun, usage } from '../insight/usage.ts';
import { renderSnapshot, redact, type Private } from '../insight/snapshot.ts';
import { publisher, shareCfg, newSlug, SLUG_RE } from '../insight/publish.ts';
import { Memory, lessonPrompt, parseLessons, skipLearning, LESSON_SCHEMA, CAP, type Note } from '../insight/memory.ts';

let memory: Memory;
const bad = (msg: string) => Object.assign(new Error(msg), { code: 400 });
const REPO_RE = /^[\w.-]+(\/[\w.-]+)?$/;

// --- usage -------------------------------------------------------------------
function vendorNames(ctx: Ctx): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries<any>(ctx.routing()?.extra ?? {})) if (v && typeof v === 'object' && typeof v.name === 'string') out[k] = v.name;
  return out;
}

// --- share -------------------------------------------------------------------
const STATUS: Record<string, string> = {
  queued: 'Queued', running: 'Running', testing: 'Testing', reviewing: 'In review', merging: 'Merging', deploying: 'Deploying', merged: 'Merged', deployed: 'Deployed',
  deploy_failed: 'Deploy failed', pr_open: 'PR open', done_local: 'Done', no_changes: 'No changes', answered: 'Answered', held: 'Held', failed: 'Failed', cancelled: 'Cancelled',
};
const VENDORS: Record<string, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const titleOf = (t: Task) => (t.title ?? t.autoTitle ?? t.prompt.split('\n')[0]).slice(0, 200);

function privateBits(ctx: Ctx): Private {
  const hosts = new Set<string>();
  try { for (const w of ctx.tasks.workers()) if (w.host) hosts.add(String(w.host)); } catch {}
  const h = hostname();
  hosts.add(h); hosts.add(h.split('.')[0]);
  return { secrets: [process.env.SB_TOKEN ?? ''].filter(Boolean), hosts: [...hosts] };
}

/** The page for a task as it is now. */
export function snapshotOf(ctx: Ctx, task: Task) {
  const names = { ...VENDORS, ...vendorNames(ctx) };
  const events = (ctx.tasks.events(task.id, 0, 5000) as any[]).map((e) => {
    if (e.kind !== 'user') return { kind: e.kind, text: e.text };
    const x = splitAtts(e.text);
    return { kind: e.kind, text: x.text, attachments: x.attachments };
  });
  const day = new Date(task.createdAt * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  return renderSnapshot({
    title: titleOf(task),
    meta: [task.vendor ? names[task.vendor] ?? task.vendor : '', STATUS[task.status] ?? task.status, day],
    prompt: task.prompt, attachments: task.attachments, events, result: task.result,
    diff: ctx.tasks.diff(task.id)?.text ?? null,
    load: (a) => { const u = ctx.tasks.upload(a.id); return u && u.taskId === task.id ? readFileSync(u.path) : null; },
    private: privateBits(ctx),
  });
}

// A share belongs to a task by its number and the moment it was made: a task deleted and its number given to a
// new one must not make the new one look shared.
interface ShareRow { id: number; task_id: number; task_at: number; slug: string | null; url: string | null; at: number | null; bytes: number | null; mode: string | null; title: string | null; state: string; draft: string | null; draft_hash: string | null; hash: string | null }
const shareRow = (ctx: Ctx, t: Task) => ctx.db.prepare('SELECT * FROM insight_shares WHERE task_id=? AND task_at=?').get(t.id, t.createdAt) as ShareRow | undefined;
const shareOut = (r: ShareRow, gone = false) => ({ task: gone ? null : r.task_id, slug: r.slug, url: r.url, at: r.at, bytes: r.bytes, mode: r.mode, dryRun: r.mode === 'dry', title: r.title });
const live = (r: ShareRow | undefined): r is ShareRow => !!r && r.state === 'live' && !!r.slug;
const pub = (ctx: Ctx) => publisher(shareCfg(ctx.root), ctx.data);

async function share(ctx: Ctx, task: Task, b: any) {
  const p = pub(ctx);
  const was = shareRow(ctx, task);
  if (!b?.confirm) {
    const snap = snapshotOf(ctx, task);
    const hash = createHash('sha256').update(snap.html).digest('hex').slice(0, 32);
    if (was) ctx.db.prepare('UPDATE insight_shares SET draft=?, draft_hash=? WHERE id=?').run(snap.html, hash, was.id);
    else ctx.db.prepare("INSERT INTO insight_shares (task_id, task_at, state, draft, draft_hash, title) VALUES (?, ?, 'draft', ?, ?, ?)").run(task.id, task.createdAt, snap.html, hash, redact(titleOf(task), privateBits(ctx)).text);
    return { code: 200, body: { state: 'preview', html: snap.html, hash, bytes: snap.bytes, notes: snap.notes, redactions: snap.redactions, mode: p.mode, dryRun: p.dryRun, where: p.where,
      shared: live(was) ? shareOut(was) : null, same: live(was) && was.hash === hash } };
  }
  // Publish exactly what was previewed, never a page the user has not seen.
  if (!was?.draft || !was.draft_hash) return { code: 409, body: { error: 'Look at the preview first.' } };
  if (b.hash !== was.draft_hash) return { code: 409, body: { error: 'The preview is out of date. Look at it again before publishing.' } };
  const slug = live(was) ? was.slug! : newSlug();
  let done;
  try { done = await p.publish(slug, was.draft); } catch (e: any) { return { code: 502, body: { error: `Couldn't publish: ${e.message}` } }; }
  ctx.db.prepare("UPDATE insight_shares SET state='live', slug=?, url=?, at=?, bytes=?, mode=?, hash=?, title=?, draft=NULL, draft_hash=NULL WHERE id=?")
    .run(slug, done.url, ctx.now(), Buffer.byteLength(was.draft), p.mode, was.draft_hash, redact(titleOf(task), privateBits(ctx)).text, was.id);
  return { code: 200, body: { state: 'live', ...shareOut(shareRow(ctx, task)!), note: done.note } };
}

async function unshare(ctx: Ctx, r: ShareRow | undefined) {
  if (!live(r)) {
    if (r) ctx.db.prepare('DELETE FROM insight_shares WHERE id=?').run(r.id);
    return { code: 200, body: { ok: true, note: 'It was not shared.' } };
  }
  // The row goes only once the page is really gone, so a failed removal still shows as public.
  let done;
  try { done = await publisher({ ...shareCfg(ctx.root), mode: (r.mode as any) ?? 'dry' }, ctx.data).unpublish(r.slug!); } catch (e: any) { return { code: 502, body: { error: `Couldn't take it down: ${e.message}. It is still public.` } }; }
  ctx.db.prepare('DELETE FROM insight_shares WHERE id=?').run(r.id);
  return { code: 200, body: { ok: true, note: done.note } };
}

// --- memory ------------------------------------------------------------------
const noteOut = (ctx: Ctx, n: Note) => {
  const t = n.sourceTask ? ctx.tasks.get(n.sourceTask) : null;
  return { ...n, sourceTitle: t && (n.sourceAt == null || n.sourceAt === t.createdAt) ? titleOf(t).slice(0, 90) : null };
};
const cleanRepo = (v: unknown): string => {
  const repo = String(v ?? '').trim();
  if (repo && (!REPO_RE.test(repo) || repo.includes('..'))) throw bad('a project is a folder under ~/projects, like sites/website');
  return repo;
};

/** What the log of a task holds since a line: what the user said along the way, and how many steps were taken. */
function sinceEvent(ctx: Ctx, id: number, after: number) {
  const said: string[] = [];
  let steps = 0, last = after;
  for (const e of ctx.tasks.events(id, after, 5000) as any[]) {
    last = Math.max(last, e.id);
    if (e.kind === 'user') said.push(splitAtts(e.text).text);
    else if (e.kind === 'tool' || e.kind === 'step') steps++;
  }
  return { said, steps, last };
}

export const insight: Feature = {
  name: 'insight',

  init(ctx) {
    initUsage(ctx.db);
    memory = new Memory(ctx.db);
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS insight_shares (
      id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, task_at INTEGER NOT NULL, slug TEXT, url TEXT, at INTEGER, bytes INTEGER, mode TEXT, title TEXT,
      state TEXT NOT NULL DEFAULT 'draft', draft TEXT, draft_hash TEXT, hash TEXT);
      CREATE INDEX IF NOT EXISTS insight_shares_task ON insight_shares(task_id)`);
  },

  // A preview nobody published is not kept; what was recorded about a task goes when the task is deleted (a page
  // that is still public stays listed, so it can be taken down).
  tick(ctx) {
    ctx.db.prepare("DELETE FROM insight_shares WHERE state='draft' AND task_id NOT IN (SELECT id FROM tasks WHERE updated_at > ?)").run(ctx.now() - 86400);
    ctx.db.exec('DELETE FROM insight_runs WHERE task_id NOT IN (SELECT id FROM tasks); DELETE FROM insight_asked WHERE task_id NOT IN (SELECT id FROM tasks)');
  },

  async handle(ctx: Ctx, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname, get = req.method === 'GET', post = req.method === 'POST';
    let m: RegExpMatchArray | null;

    // Usage.
    if (get && p === '/api/insight/usage') {
      ctx.send(res, 200, usage(ctx.db, { days: Number(url.searchParams.get('days') ?? 30), now: ctx.now(), names: vendorNames(ctx) }));
      return true;
    }
    if (post && p === '/api/insight/run') {
      const b = await ctx.json(req);
      ctx.send(res, 200, { ok: addRun(ctx.db, { ...b, task: Number(b.task) }, ctx.now()) });
      return true;
    }

    // Share.
    if ((m = p.match(/^\/api\/tasks\/(\d+)\/(share|unshare)$/))) {
      const task = ctx.tasks.get(Number(m[1]));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      if (get && m[2] === 'share') {
        const r = shareRow(ctx, task);
        ctx.send(res, 200, { shared: live(r) ? shareOut(r) : null });
        return true;
      }
      if (!post) return false;
      const out = m[2] === 'share' ? await share(ctx, task, await ctx.json(req)) : await unshare(ctx, shareRow(ctx, task));
      ctx.send(res, out.code, out.body);
      return true;
    }
    if (get && p === '/api/shares') {
      const pb = pub(ctx);
      const rows = ctx.db.prepare("SELECT * FROM insight_shares WHERE state='live' ORDER BY at DESC").all() as unknown as ShareRow[];
      ctx.send(res, 200, { shares: rows.map((r) => shareOut(r, ctx.tasks.get(r.task_id)?.createdAt !== r.task_at)), mode: pb.mode, dryRun: pb.dryRun, where: pb.where });
      return true;
    }
    // A page whose task was deleted can still be taken down, by its name.
    if (post && (m = p.match(/^\/api\/shares\/([a-z0-9]+)\/unshare$/))) {
      if (!SLUG_RE.test(m[1])) throw bad('bad page name');
      const r = ctx.db.prepare('SELECT * FROM insight_shares WHERE slug=?').get(m[1]) as ShareRow | undefined;
      if (!r) { ctx.send(res, 404, { error: 'no such page' }); return true; }
      const out = await unshare(ctx, r);
      ctx.send(res, out.code, out.body);
      return true;
    }

    // Memory: what the worker asks.
    if (get && p === '/api/memory/for') {
      const task = ctx.tasks.get(Number(url.searchParams.get('task')));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      const b = memory.brief(task.repo);
      ctx.send(res, 200, { text: b.text, count: b.notes.length, log: b.notes.length ? `given ${b.notes.length} ${b.notes.length === 1 ? 'note' : 'notes'} from earlier tasks\n${b.notes.map((n) => `- ${n.text}`).join('\n')}` : '' });
      return true;
    }
    if (post && p === '/api/memory/ask') {
      const b = await ctx.json(req);
      const task = ctx.tasks.get(Number(b.task));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      const before = memory.asked(task.id);
      const seen = sinceEvent(ctx, task.id, before?.lastEvent ?? 0);
      let quota = 'unknown';
      try { if (task.vendor === 'claude' || task.vendor === 'codex') { const v = ctx.verdict?.(task.vendor) ?? judgeVendor(task.vendor, ctx.store.latest(), ctx.routing(), ctx.now()); quota = (v.accounts?.find((a) => a.account === (task.account ?? 'main')) ?? v).state; } } catch {}
      const skip = skipLearning(task, { said: seen.said.length, steps: seen.steps, first: !before }, quota);
      if (skip) { ctx.send(res, 200, { skip }); return true; }
      memory.markAsked(task.id, seen.last, ctx.now());
      const known = [...memory.list(task.repo), ...(task.repo ? memory.list('') : [])].filter((n) => !n.disabled).map((n) => n.text);
      ctx.send(res, 200, { prompt: lessonPrompt({ repo: task.repo, said: seen.said, known }), schema: LESSON_SCHEMA, vendor: task.vendor, account: task.account, model: task.model, session: task.sessionId, timeoutMs: 90000 });
      return true;
    }
    if (post && p === '/api/memory/learn') {
      const b = await ctx.json(req);
      const task = ctx.tasks.get(Number(b.task));
      if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
      const lessons = parseLessons(b.answer);
      const r = memory.learn(task.repo, lessons, task.id, ctx.now(), task.createdAt);
      if (r.added.length) ctx.tasks.addEvent(task.id, 'info', `kept ${r.added.length} ${r.added.length === 1 ? 'note' : 'notes'} for later tasks\n${r.added.map((n) => `- ${n.text}`).join('\n')}`, ctx.now());
      ctx.send(res, 200, { added: r.added, known: r.known, offered: lessons.length });
      return true;
    }

    // Memory: what people see and edit.
    if (p === '/api/memory') {
      if (get) {
        if (url.searchParams.has('repo')) {
          const repo = cleanRepo(url.searchParams.get('repo'));
          ctx.send(res, 200, { repo, cap: CAP, notes: memory.list(repo).map((n) => noteOut(ctx, n)), global: repo ? memory.list('').map((n) => noteOut(ctx, n)) : [] });
        } else {
          ctx.send(res, 200, { cap: CAP, projects: memory.projects().filter((x) => x.repo), global: memory.list('').map((n) => noteOut(ctx, n)) });
        }
        return true;
      }
      if (post) {
        const b = await ctx.json(req);
        const r = memory.add({ repo: cleanRepo(b.repo), text: String(b.text ?? ''), pinned: b.pinned === true, }, ctx.now());
        ctx.send(res, 200, { note: noteOut(ctx, r.note), added: r.added });
        return true;
      }
    }
    if (post && (m = p.match(/^\/api\/memory\/(\d+)(\/delete)?$/))) {
      const id = Number(m[1]);
      if (m[2]) { ctx.send(res, memory.remove(id) ? 200 : 404, { ok: true }); return true; }
      const n = memory.edit(id, await ctx.json(req), ctx.now());
      if (!n) { ctx.send(res, 404, { error: 'no such note' }); return true; }
      ctx.send(res, 200, { note: noteOut(ctx, n) });
      return true;
    }
    return false;
  },
};
