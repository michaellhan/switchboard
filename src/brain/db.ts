// brain: one local full-text index over every conversation with Claude Code, Codex, Antigravity and ChatGPT,
// so any of the three agents can look up what was decided or done before. Stays on this Mac (~/.switchboard/brain.db).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Doc { source: string; session: string; project: string; role: string; at: number; text: string }
export interface Hit { id: number; host: string; source: string; session: string; project: string; role: string; at: number; snippet: string; title: string }

export class Brain {
  db: DatabaseSync;
  constructor(path: string, readOnly = false) {
    if (path !== ':memory:' && !readOnly) mkdirSync(dirname(path), { recursive: true });
    const fresh = path !== ':memory:' && !existsSync(path);
    this.db = new DatabaseSync(path, { readOnly });
    this.db.exec('PRAGMA busy_timeout = 10000');
    if (fresh) try { chmodSync(path, 0o600); } catch {}
    if (readOnly) return;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS docs (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, session TEXT NOT NULL, project TEXT NOT NULL,
        role TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, file TEXT);
      CREATE INDEX IF NOT EXISTS docs_session ON docs(source, session, at);
      CREATE INDEX IF NOT EXISTS docs_file ON docs(file);
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(text, content='docs', content_rowid='id', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN INSERT INTO docs_fts(rowid, text) VALUES (new.id, new.text); END;
      CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN INSERT INTO docs_fts(docs_fts, rowid, text) VALUES ('delete', old.id, old.text); END;
      CREATE TABLE IF NOT EXISTS sessions (
        source TEXT NOT NULL, session TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
        started INTEGER NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (source, session));
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, offset INTEGER NOT NULL, meta TEXT);
    `);
    // Docs copied from the other Mac carry its name in host ('' = indexed here) and its row id in peer_id.
    const cols = (t: string) => (this.db.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
    if (!cols('docs').includes('host')) this.db.exec("ALTER TABLE docs ADD COLUMN host TEXT NOT NULL DEFAULT ''; ALTER TABLE docs ADD COLUMN peer_id INTEGER");
    if (!cols('sessions').includes('host')) this.db.exec("ALTER TABLE sessions ADD COLUMN host TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS docs_peer ON docs(host, peer_id)');
    // Doc ids never repeat (SQLite would reuse a deleted last id), so "everything after id N" stays exact for
    // the Mac-to-Mac sync and the embedder.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hw (k INTEGER PRIMARY KEY CHECK (k = 0), v INTEGER NOT NULL);
      INSERT OR IGNORE INTO hw VALUES (0, COALESCE((SELECT MAX(id) FROM docs), 0));
      CREATE TRIGGER IF NOT EXISTS docs_hw AFTER INSERT ON docs BEGIN UPDATE hw SET v = MAX(v, new.id) WHERE k = 0; END;`);
  }

  /** For looking things up only: never waits for the indexer, which holds the write lock for minutes at a time. */
  static reader(path: string): Brain {
    if (!existsSync(path)) return new Brain(path);
    const b = new Brain(path, true);
    try { b.db.prepare('SELECT host FROM docs LIMIT 1').get(); b.db.prepare('SELECT v FROM hw').get(); return b; } catch { b.db.close(); return new Brain(path); } // made by an older version
  }

  file(path: string): { size: number; mtime: number; offset: number; meta: any } | null {
    const r = this.db.prepare('SELECT size, mtime, offset, meta FROM files WHERE path=?').get(path) as any;
    return r ? { size: r.size, mtime: r.mtime, offset: r.offset, meta: r.meta ? JSON.parse(r.meta) : {} } : null;
  }

  setFile(path: string, size: number, mtime: number, offset: number, meta: any = {}) {
    this.db.prepare('INSERT INTO files (path, size, mtime, offset, meta) VALUES (?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, offset=excluded.offset, meta=excluded.meta')
      .run(path, size, mtime, offset, JSON.stringify(meta));
  }

  dropFile(path: string) {
    this.db.prepare('DELETE FROM docs WHERE file=?').run(path);
    this.db.prepare('DELETE FROM files WHERE path=?').run(path);
  }

  dropSession(source: string, session: string) {
    this.db.prepare("DELETE FROM docs WHERE source=? AND session=? AND host=''").run(source, session);
  }

  add(d: Doc, file: string | null = null, host = '', peerId: number | null = null) {
    const text = d.text.trim();
    if (text.length < 3) return;
    this.db.prepare('INSERT INTO docs (id, source, session, project, role, at, text, file, host, peer_id) VALUES ((SELECT v + 1 FROM hw WHERE k = 0),?,?,?,?,?,?,?,?,?)')
      .run(d.source, d.session, d.project, d.role, d.at, text.slice(0, 6000), file, host, peerId);
    const title = d.role === 'user' || d.role === 'title' ? text.replace(/\s+/g, ' ').slice(0, 140) : '';
    this.db.prepare(`INSERT INTO sessions (source, session, project, title, started, updated, host) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(source, session) DO UPDATE SET updated=MAX(updated, excluded.updated), started=MIN(started, excluded.started),
        project=CASE WHEN project='' THEN excluded.project ELSE project END,
        title=CASE WHEN title='' OR ? = 'title' THEN excluded.title ELSE title END`)
      .run(d.source, d.session, d.project, title, d.at, d.at, host, d.role);
  }

  // --- copying between Macs ---------------------------------------------------------------------------
  /** Ids of the docs indexed on this Mac, as deltas (compact for a few hundred thousand rows). */
  localIdDeltas(): number[] {
    let prev = 0;
    return (this.db.prepare("SELECT id FROM docs WHERE host='' ORDER BY id").all() as any[]).map((r) => { const d = r.id - prev; prev = r.id; return d; });
  }

  *localDocsAfter(after: number): Generator<any> {
    yield* this.db.prepare("SELECT id, source, session, project, role, at, text FROM docs WHERE host='' AND id>? ORDER BY id").iterate(after) as any;
  }

  peerMax(host: string): number {
    return (this.db.prepare('SELECT COALESCE(MAX(peer_id), 0) m FROM docs WHERE host=?').get(host) as any).m;
  }

  /** Drop docs from host that host no longer has (re-indexed or deleted there). Returns how many. */
  prunePeer(host: string, idDeltas: number[]): number {
    return this.tx(() => {
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS keep_ids (id INTEGER PRIMARY KEY); DELETE FROM keep_ids');
      const ins = this.db.prepare('INSERT OR IGNORE INTO keep_ids VALUES (?)');
      let id = 0;
      for (const d of idDeltas) { id += d; ins.run(id); }
      const r = this.db.prepare('DELETE FROM docs WHERE host=? AND peer_id NOT IN (SELECT id FROM keep_ids)').run(host);
      this.db.exec('DELETE FROM keep_ids');
      return Number(r.changes);
    });
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  search(query: string, o: { source?: string; project?: string; sinceDays?: number; limit?: number } = {}): Hit[] {
    const words = (query.match(/[\p{L}\p{N}_./-]+/gu) ?? []).filter((w) => w.length > 1).slice(0, 12);
    if (!words.length) return [];
    const run = (match: string) => {
      const where = ['docs_fts MATCH ?'];
      const args: any[] = [match];
      if (o.source) { where.push('d.source=?'); args.push(o.source); }
      if (o.project) { where.push('d.project LIKE ?'); args.push(`%${o.project}%`); }
      if (o.sinceDays) { where.push('d.at>=?'); args.push(Math.floor(Date.now() / 1000) - o.sinceDays * 86400); }
      args.push(Math.min(50, o.limit ?? 10));
      return this.db.prepare(`
        SELECT d.id, d.host, d.source, d.session, d.project, d.role, d.at, snippet(docs_fts, 0, '«', '»', '…', 40) AS snippet,
               COALESCE(s.title, '') AS title
        FROM docs_fts JOIN docs d ON d.id = docs_fts.rowid
        LEFT JOIN sessions s ON s.source = d.source AND s.session = d.session
        WHERE ${where.join(' AND ')}
        ORDER BY bm25(docs_fts) - (d.at / 86400.0) * 0.002 LIMIT ?`).all(...args) as any as Hit[];
    };
    const quoted = words.map((w) => `"${w.replace(/"/g, '')}"`);
    const all = run(quoted.join(' '));
    return all.length ? all : run(quoted.join(' OR '));
  }

  session(source: string, session: string, aroundId?: number, limit = 40, last = false) {
    const rows = this.db.prepare('SELECT id, role, at, text, project FROM docs WHERE source=? AND session=? ORDER BY at, id').all(source, session) as any[];
    if (!aroundId) return last ? rows.slice(-limit) : rows.slice(0, limit);
    const i = Math.max(0, rows.findIndex((r) => r.id === aroundId));
    return rows.slice(Math.max(0, i - Math.floor(limit / 2)), i + Math.ceil(limit / 2));
  }

  recent(o: { source?: string; project?: string; limit?: number } = {}) {
    const where: string[] = [];
    const args: any[] = [];
    if (o.source) { where.push('source=?'); args.push(o.source); }
    if (o.project) { where.push('project LIKE ?'); args.push(`%${o.project}%`); }
    args.push(Math.min(100, o.limit ?? 20));
    return this.db.prepare(`SELECT host, source, session, project, title, started, updated FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated DESC LIMIT ?`).all(...args);
  }

  stats() {
    return this.db.prepare("SELECT CASE host WHEN '' THEN 'here' ELSE host END AS host, source, COUNT(*) docs, COUNT(DISTINCT session) sessions, MAX(at) latest FROM docs GROUP BY host, source").all();
  }
}
