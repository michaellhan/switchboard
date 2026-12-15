// The agent sessions on this Mac that can get a message, read from each vendor's own files (read-only).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { projectOf } from '../brain/sources.ts';
import { addr, parseAddr, VENDORS, type Addr, type Vendor } from './box.ts';

export interface Session extends Addr { title: string; project: string; state: 'busy' | 'idle' | 'closed' | 'unknown'; updated: number }

const home = () => process.env.SB_MAIL_HOME ?? homedir();
const clean = (s: any, n = 90) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e.code === 'EPERM'; } };
const sec = (t: any) => (typeof t === 'number' ? Math.floor(t > 1e12 ? t / 1000 : t) : Math.floor(Date.parse(String(t ?? '').replace(' ', 'T')) / 1000) || 0);

/** One running Claude Code process's own note about its session. */
export function claudeByPid(pid: number): Session | null {
  try {
    const d = JSON.parse(readFileSync(join(home(), '.claude', 'sessions', `${pid}.json`), 'utf8'));
    if (!d.sessionId) return null;
    return { vendor: 'claude', session: d.sessionId, title: clean(d.name), project: projectOf(d.cwd), state: d.status === 'busy' ? 'busy' : d.status ? 'idle' : 'unknown', updated: sec(d.updatedAt ?? d.startedAt) };
  } catch { return null; }
}

export function claudeSessions(): Session[] {
  let names: string[];
  try { names = readdirSync(join(home(), '.claude', 'sessions')); } catch { return []; }
  const pids = names.filter((f) => /^\d+\.json$/.test(f)).map((f) => parseInt(f)).filter(alive);
  return pids.map(claudeByPid).filter((s): s is Session => !!s);
}

function rows(path: string, sql: string, ...args: any[]): any[] {
  if (!existsSync(path)) return [];
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try { db.exec('PRAGMA busy_timeout = 2000'); return db.prepare(sql).all(...args) as any[]; } finally { db.close(); }
  } catch { return []; }
}

export function codexSessions(since: number): Session[] {
  const dir = join(home(), '.codex');
  let db: string | undefined;
  try { db = readdirSync(dir).filter((f) => /^state_\d+\.sqlite$/.test(f)).sort((a, b) => parseInt(b.slice(6)) - parseInt(a.slice(6)))[0]; } catch {}
  if (!db) return [];
  return rows(join(dir, db), "SELECT id, cwd, title, updated_at FROM threads WHERE archived = 0 AND updated_at >= ? ORDER BY updated_at DESC LIMIT 200", since)
    .map((r) => ({ vendor: 'codex' as Vendor, session: r.id, title: clean(r.title), project: projectOf(r.cwd), state: 'unknown' as const, updated: r.updated_at }));
}

const AGY_DIRS = ['antigravity', 'antigravity-cli']; // the app, and the agy command, which also lists the app's

export function agySessions(since: number): Session[] {
  const out = new Map<string, Session>();
  for (const dir of AGY_DIRS) {
    const found = rows(join(home(), '.gemini', dir, 'conversation_summaries.db'), "SELECT conversation_id id, title, preview, workspace_uris ws, status, last_modified_time t FROM conversation_summaries WHERE killed = 0 AND parent_conversation_id = '' AND last_modified_time >= ? ORDER BY last_modified_time DESC LIMIT 200",
      new Date(since * 1000).toISOString().replace('T', ' ').replace('Z', ''));
    for (const r of found) {
      if (out.has(r.id)) continue;
      let cwd = '';
      try { cwd = decodeURIComponent(String(JSON.parse(r.ws)[0] ?? '').replace('file://', '')); } catch {}
      out.set(r.id, { vendor: 'agy', session: r.id, title: clean(r.title || r.preview), project: projectOf(cwd), state: /RUNNING/.test(r.status) ? 'busy' : r.status ? 'idle' : 'unknown', updated: sec(r.t) });
    }
  }
  return [...out.values()];
}

/** A conversation in its first turn under the agy command is in no list yet, only its folder is there. */
function agyByFolder(id: string): Session | null {
  for (const dir of AGY_DIRS) {
    try { return { vendor: 'agy', session: id, title: '', project: '', state: 'unknown', updated: sec(statSync(join(home(), '.gemini', dir, 'brain', id)).mtimeMs) }; } catch {}
  }
  return null;
}

export function sessions(o: { vendor?: Vendor; hours?: number } = {}): Session[] {
  const since = Math.floor(Date.now() / 1000) - Math.min(24 * 30, o.hours ?? 24) * 3600;
  const of: Record<Vendor, () => Session[]> = { claude: claudeSessions, codex: () => codexSessions(since), agy: () => agySessions(since) };
  return VENDORS.filter((v) => !o.vendor || o.vendor === v).flatMap((v) => of[v]()).sort((a, b) => b.updated - a.updated);
}

/** Who "to" means: an address (claude:<id>), an id or the start of one, or words from a session's title or project. */
export function resolve(to: string, me?: Addr | null): Session {
  const all = sessions({ hours: 24 * 30 }).filter((s) => !me || addr(s) !== addr(me));
  const want = String(to ?? '').trim();
  const exact = parseAddr(want);
  if (exact) {
    const hit = all.find((s) => addr(s) === addr(exact));
    if (hit) return hit;
    const young = exact.vendor === 'agy' && !(me && addr(me) === addr(exact)) ? agyByFolder(exact.session) : null;
    if (young) return young;
    throw new Error(`No session ${want} is ${exact.vendor === 'claude' ? 'open' : 'known'} on this Mac. list_sessions shows who can be reached.`);
  }
  const v = want.match(/^(claude|codex|agy)\b[:\s]*/i);
  const pool = v ? all.filter((s) => s.vendor === v[1].toLowerCase()) : all;
  const rest = (v ? want.slice(v[0].length) : want).toLowerCase();
  if (!rest) throw new Error('Say which session: an address from list_sessions, or words from its title.');
  const hits = /^[0-9a-f-]{6,}$/.test(rest) ? pool.filter((s) => s.session.startsWith(rest)) : pool.filter((s) => `${s.title} ${s.project}`.toLowerCase().includes(rest));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`No session matches "${want}". list_sessions shows who can be reached.`);
  throw new Error(`"${want}" fits ${hits.length} sessions; send to one of these addresses:\n${format(hits.slice(0, 8))}`);
}

const ago = (t: number) => { const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60)); return m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
export const format = (ss: Session[], me?: Addr | null) => ss.map((s) => `${addr(s)}${me && addr(me) === addr(s) ? ' (this session)' : ''} [${s.state === 'unknown' ? '' : s.state + ', '}active ${ago(s.updated)}] ${s.project || '-'}: "${s.title || 'untitled'}"`).join('\n');
