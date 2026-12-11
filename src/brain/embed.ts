// Meaning-based recall for the brain: conversation chunks embedded with a local Ollama model (nomic-embed-text),
// stored as int8 vectors next to the full-text index. Everything stays on this Mac; if Ollama isn't running,
// indexing skips this step and search falls back to keywords alone.
import type { Brain } from './db.ts';

export const OLLAMA = process.env.BRAIN_OLLAMA ?? 'http://127.0.0.1:11434';
export const MODEL = process.env.BRAIN_EMBED_MODEL ?? 'nomic-embed-text';
const CHUNK_CHARS = 1200;
const PER_DOC = 300;

export type Embedder = (texts: string[]) => Promise<number[][]>;

export const ollamaEmbed: Embedder = async (texts) => {
  const r = await fetch(`${OLLAMA}/api/embed`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, input: texts, truncate: true, keep_alive: '2m' }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!r.ok) throw new Error(`ollama ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()).embeddings;
};

export function quantize(v: number[]): { q: Uint8Array; scale: number } {
  const norm = Math.hypot(...v) || 1;
  let max = 0;
  for (const x of v) max = Math.max(max, Math.abs(x / norm));
  const scale = max / 127 || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.round(v[i] / norm / scale);
  return { q: new Uint8Array(q.buffer), scale };
}

export function ensureVecTables(b: Brain) {
  b.db.exec(`
    CREATE TABLE IF NOT EXISTS vec_chunks (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, session TEXT NOT NULL, project TEXT NOT NULL, at INTEGER NOT NULL,
      first_doc INTEGER NOT NULL, q BLOB NOT NULL, scale REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS vec_first ON vec_chunks(first_doc);
    CREATE TABLE IF NOT EXISTS vec_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
}

/** Embed docs added since the last run, in id order, for at most budgetMs. Returns chunks added. */
export async function embedNew(b: Brain, embed: Embedder = ollamaEmbed, budgetMs = 15 * 60_000, log = (_: string) => {}): Promise<number> {
  ensureVecTables(b);
  const meta = (k: string) => (b.db.prepare('SELECT v FROM vec_meta WHERE k=?').get(k) as any)?.v;
  const setMeta = (k: string, v: string) => b.db.prepare('INSERT INTO vec_meta VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);
  if (meta('model') && meta('model') !== MODEL) { b.db.exec('DELETE FROM vec_chunks'); setMeta('upto', '0'); }
  setMeta('model', MODEL);
  // One embedding run at a time per Mac (a manual run and the 30-minute job could overlap).
  const nowS = () => Math.floor(Date.now() / 1000);
  const held = Number(meta('lock') ?? 0);
  if (held && nowS() - held < 10 * 60) { log('another embedding run is active'); return 0; }
  setMeta('lock', String(nowS()));
  try { return await embedLocked(b, embed, budgetMs, log, meta, setMeta, () => setMeta('lock', String(nowS()))); }
  finally { b.db.prepare("DELETE FROM vec_meta WHERE k='lock'").run(); }
}

async function embedLocked(b: Brain, embed: Embedder, budgetMs: number, log: (s: string) => void,
  meta: (k: string) => any, setMeta: (k: string, v: string) => void, touch: () => void): Promise<number> {
  // Chunks whose docs were re-indexed or dropped; their new docs have higher ids and get embedded below.
  b.db.exec('DELETE FROM vec_chunks WHERE NOT EXISTS (SELECT 1 FROM docs WHERE docs.id = vec_chunks.first_doc)');
  const t0 = Date.now();
  let upto = Number(meta('upto') ?? 0), added = 0;
  const ins = b.db.prepare('INSERT INTO vec_chunks (source, session, project, at, first_doc, q, scale) VALUES (?,?,?,?,?,?,?)');
  while (Date.now() - t0 < budgetMs) {
    const rows = b.db.prepare("SELECT id, source, session, project, role, at, text FROM docs WHERE id > ? AND role IN ('user','assistant','title') ORDER BY id LIMIT 3000").all(upto) as any[];
    if (!rows.length) break;
    // Group by conversation, then cut each into ~1200-character chunks of its messages.
    const bySession = new Map<string, any[]>();
    for (const r of rows) {
      const k = `${r.source}\u0000${r.session}`;
      if (!bySession.has(k)) bySession.set(k, []);
      bySession.get(k)!.push(r);
    }
    const chunks: { r: any; text: string }[] = [];
    for (const docs of bySession.values()) {
      let cur: { r: any; text: string } | null = null;
      for (const d of docs) {
        const piece = `${d.role === 'assistant' ? 'Assistant' : d.role === 'title' ? 'Title' : 'User'}: ${String(d.text).replace(/\s+/g, ' ').slice(0, PER_DOC)}\n`;
        if (!cur || cur.text.length + piece.length > CHUNK_CHARS) { if (cur) chunks.push(cur); cur = { r: d, text: '' }; }
        cur.text += piece;
      }
      if (cur) chunks.push(cur);
    }
    for (let i = 0; i < chunks.length; i += 32) {
      const part = chunks.slice(i, i + 32);
      const vecs = await embed(part.map((c) => `search_document: ${c.text}`));
      b.tx(() => {
        part.forEach((c, j) => { const { q, scale } = quantize(vecs[j]); ins.run(c.r.source, c.r.session, c.r.project, c.r.at, c.r.id, q, scale); });
      });
      added += part.length;
    }
    upto = rows[rows.length - 1].id;
    setMeta('upto', String(upto));
    touch();
  }
  const left = (b.db.prepare("SELECT COUNT(*) n FROM docs WHERE id > ? AND role IN ('user','assistant','title')").get(upto) as any).n;
  log(`embedded ${added} chunks${left ? `, ${left} docs left for the next run` : ''}`);
  return added;
}

export interface Related { source: string; session: string; project: string; at: number; doc: number; score: number; host: string; title: string; text: string }

/** Conversations closest in meaning to the query, one hit per conversation. */
export async function related(b: Brain, query: string, o: { source?: string; project?: string; sinceDays?: number; limit?: number; exclude?: Set<string> } = {}, embed: Embedder = ollamaEmbed): Promise<Related[]> {
  ensureVecTables(b);
  const [qv] = await embed([`search_query: ${query}`]);
  const norm = Math.hypot(...qv) || 1;
  const qf = Float32Array.from(qv, (x) => x / norm);
  const where: string[] = [];
  const args: any[] = [];
  if (o.source) { where.push('source=?'); args.push(o.source); }
  if (o.project) { where.push('project LIKE ?'); args.push(`%${o.project}%`); }
  if (o.sinceDays) { where.push('at>=?'); args.push(Math.floor(Date.now() / 1000) - o.sinceDays * 86400); }
  const best = new Map<string, { r: any; score: number }>();
  for (const r of b.db.prepare(`SELECT source, session, project, at, first_doc, q, scale FROM vec_chunks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`).iterate(...args) as any) {
    const key = `${r.source}\u0000${r.session}`;
    if (o.exclude?.has(key)) continue;
    const q = new Int8Array(r.q.buffer, r.q.byteOffset, r.q.byteLength);
    let s = 0;
    for (let i = 0; i < q.length; i++) s += q[i] * qf[i];
    s *= r.scale;
    const prev = best.get(key);
    if (!prev || s > prev.score) best.set(key, { r, score: s });
  }
  const top = [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.min(20, o.limit ?? 5));
  return top.map(({ r, score }) => {
    const d = b.db.prepare('SELECT d.host, d.text, COALESCE(s.title, \'\') title FROM docs d LEFT JOIN sessions s ON s.source=d.source AND s.session=d.session WHERE d.id=?').get(r.first_doc) as any;
    return { source: r.source, session: r.session, project: r.project, at: r.at, doc: r.first_doc, score, host: d?.host ?? '', title: d?.title ?? '', text: String(d?.text ?? '').replace(/\s+/g, ' ').slice(0, 240) };
  });
}
