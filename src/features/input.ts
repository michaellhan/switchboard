// Links read for the agent (src/links.ts does the reading, on the worker). The daemon only keeps what the
// dashboard and the apps need to show a link chip on the user's message: the page's title and where it is from.
//   POST /api/links             { task, links: [{ url, ok, title, host, kind, bytes, note }] }   (the worker)
//   GET  /api/links?task=<id>   { links: [...] }, oldest first
import type { Feature } from './index.ts';

const str = (x: unknown, max: number) => String(x ?? '').slice(0, max);

export const input: Feature = {
  name: 'input',
  init(ctx) {
    ctx.db.exec(`CREATE TABLE IF NOT EXISTS links (
      id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at INTEGER NOT NULL, url TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 1,
      title TEXT NOT NULL DEFAULT '', host TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '', UNIQUE (task_id, url))`);
  },
  async handle(ctx, req, res, url) {
    if (url.pathname !== '/api/links') return false;
    if (req.method === 'GET') {
      const rows = ctx.db.prepare('SELECT url, ok, title, host, kind, bytes, note, at FROM links WHERE task_id=? ORDER BY id').all(Number(url.searchParams.get('task')) || 0) as any[];
      ctx.send(res, 200, { links: rows.map((r) => ({ ...r, ok: !!r.ok })) });
      return true;
    }
    if (req.method !== 'POST') return false;
    const b = await ctx.json(req);
    const task = ctx.tasks.get(Number(b.task));
    if (!task) { ctx.send(res, 404, { error: 'no such task' }); return true; }
    const put = ctx.db.prepare(`INSERT INTO links (task_id, at, url, ok, title, host, kind, bytes, note) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT (task_id, url) DO UPDATE SET at=excluded.at, ok=excluded.ok, title=excluded.title, host=excluded.host, kind=excluded.kind, bytes=excluded.bytes, note=excluded.note`);
    let stored = 0;
    for (const l of (Array.isArray(b.links) ? b.links : []).slice(0, 20)) {
      if (!/^https?:\/\//i.test(String(l?.url ?? ''))) continue;
      put.run(task.id, ctx.now(), str(l.url, 2000), l.ok ? 1 : 0, str(l.title, 300), str(l.host, 255), str(l.kind, 16), Math.max(0, Math.round(Number(l.bytes) || 0)), str(l.note, 300));
      stored++;
    }
    ctx.send(res, 200, { stored });
    return true;
  },
  // Links of tasks that were deleted go with them.
  tick(ctx) { ctx.db.exec('DELETE FROM links WHERE task_id NOT IN (SELECT id FROM tasks)'); },
};
