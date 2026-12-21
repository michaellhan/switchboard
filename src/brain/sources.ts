// Readers that feed the brain index. Each is incremental: append-only JSONL is read from the last offset,
// databases and exports are re-read only when they change.
import { createReadStream, existsSync, readdirSync, statSync, readFileSync, realpathSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Brain, type Doc } from './db.ts';
import { accountDir, accountFolders } from '../accounts.ts';

const HOME = homedir();
const MAX_LINE = 400_000; // longer lines are tool output or images
const toSec = (t: any) => {
  if (typeof t === 'number') return t > 1e15 ? Math.floor(t / 1e9) : t > 1e12 ? Math.floor(t / 1000) : Math.floor(t);
  const ms = Date.parse(t ?? '');
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};

export function projectOf(cwd: string | undefined): string {
  if (!cwd) return '';
  const p = join(HOME, 'projects') + '/';
  if (cwd.startsWith(p)) return cwd.slice(p.length).split('/').slice(0, 2).join('/');
  if (cwd.includes('/.switchboard/wt/')) return 'switchboard-task';
  if (cwd.includes('/Claude/scratch-workspaces/')) return 'claude-app';
  return cwd.replace(HOME, '~');
}

function* walk(dir: string, ext: string): Generator<string> {
  let ents;
  try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, ext);
    else if (e.name.endsWith(ext)) yield p;
  }
}

// Read complete new lines of an append-only file since the stored offset.
async function newLines(b: Brain, path: string, onLine: (line: string, meta: any) => void): Promise<number> {
  let st;
  try { st = statSync(path); } catch { return 0; }
  const prev = b.file(path);
  if (prev && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs)) return 0;
  let offset = prev?.offset ?? 0;
  const meta = prev?.meta ?? {};
  if (st.size < offset) { b.dropFile(path); offset = 0; for (const k of Object.keys(meta)) delete meta[k]; }
  if (st.size === offset) { b.setFile(path, st.size, Math.floor(st.mtimeMs), offset, meta); return 0; }
  let n = 0;
  let buf = '';
  let consumed = offset;
  const stream = createReadStream(path, { start: offset, encoding: 'utf8', highWaterMark: 1 << 20 });
  let skipping = false;
  b.db.exec('BEGIN');
  try {
    for await (const chunk of stream) {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        consumed += Buffer.byteLength(line, 'utf8') + 1;
        if (skipping) { skipping = false; continue; }
        if (line.length && line.length < MAX_LINE) { onLine(line, meta); n++; }
      }
      if (buf.length > MAX_LINE) { consumed += Buffer.byteLength(buf, 'utf8'); buf = ''; skipping = true; }
    }
    b.setFile(path, st.size, Math.floor(st.mtimeMs), skipping ? consumed : consumed, meta);
    b.db.exec('COMMIT');
  } catch (e) { b.db.exec('ROLLBACK'); throw e; }
  return n;
}

// --- Claude Code: ~/.claude/projects/<dir>/<session>.jsonl -------------------------------------------
function claudeText(content: any): { text: string; tool: boolean } {
  if (typeof content === 'string') return { text: content, tool: false };
  if (!Array.isArray(content)) return { text: '', tool: false };
  const parts: string[] = [];
  let tool = false;
  for (const c of content) {
    if (c?.type === 'text' && c.text) parts.push(c.text);
    else if (c?.type === 'tool_use') {
      const cmd = c.input?.command ?? c.input?.file_path ?? c.input?.url ?? c.input?.query ?? c.input?.description;
      if (cmd && ['Bash', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Agent', 'Skill'].includes(c.name)) parts.push(`[${c.name}] ${String(cmd).slice(0, 400)}`);
    } else if (c?.type === 'tool_result') tool = true;
  }
  return { text: parts.join('\n'), tool };
}

const NOISE = /^(<command-|<local-command|<system-reminder>|<task-notification>|<ci-monitor-event>|<side-sessions-event>|This session is being continued|Caveat: The messages below|\[Request interrupted)/;

// Switchboard runs extra logins from their own config folders (~/.switchboard/accounts/<vendor>/<name>), and each
// writes its transcripts there, so those folders are read too or their sessions would never be searchable.
// A folder linked to another is read once.
const distinct = (dirs: string[]) => {
  const seen = new Set<string>();
  return dirs.filter((d) => { let r = d; try { r = realpathSync(d); } catch {} return !seen.has(r) && !!seen.add(r); });
};
export const claudeRoots = (home = HOME) => distinct([join(home, '.claude', 'projects'), ...accountFolders('claude', home).map((a) => join(accountDir('claude', a, home), 'projects'))]);
export const codexRoots = (home = HOME) => distinct([join(home, '.codex'), ...accountFolders('codex', home).map((a) => accountDir('codex', a, home))]
  .flatMap((d) => [join(d, 'sessions'), join(d, 'archived_sessions')]));

export async function indexClaude(b: Brain, roots: string | string[] = claudeRoots(), only = ''): Promise<number> {
  let n = 0;
  for (const root of [roots].flat()) for (const f of walk(root, '.jsonl')) {
    if (f.includes('/subagents/') || !basename(f).includes(only)) continue;
    n += await newLines(b, f, (line, meta) => {
      if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"type":"summary"')) return;
      let d: any;
      try { d = JSON.parse(line); } catch { return; }
      const session = d.sessionId ?? meta.session ?? basename(f, '.jsonl');
      if (d.cwd) meta.project = projectOf(d.cwd);
      meta.session = session;
      const doc = (role: string, text: string): Doc => ({ source: 'claude', session, project: meta.project ?? '', role, at: toSec(d.timestamp) || meta.at || 0, text });
      if (d.timestamp) meta.at = toSec(d.timestamp);
      if (d.type === 'summary' && d.summary) { b.add(doc('title', d.summary), f); return; }
      if (d.isMeta) return;
      const { text, tool } = claudeText(d.message?.content);
      if (!text || (tool && d.type === 'user') || NOISE.test(text)) return;
      b.add(doc(d.type, text), f);
    });
  }
  return n;
}

// --- Codex: ~/.codex/sessions/**/rollout-*.jsonl ------------------------------------------------------
const CODEX_NOISE = /^(<user_instructions>|<environment_context>|# AGENTS\.md|<permissions instructions>|<INSTRUCTIONS>)/;

export async function indexCodex(b: Brain, roots = codexRoots(), only = ''): Promise<number> {
  let n = 0;
  for (const root of roots) for (const f of walk(root, '.jsonl')) {
    if (!basename(f).includes(only)) continue;
    n += await newLines(b, f, (line, meta) => {
      let d: any;
      try { d = JSON.parse(line); } catch { return; }
      const p = d.payload ?? {};
      if (d.type === 'session_meta') { meta.session = p.id ?? p.session_id; meta.project = projectOf(p.cwd); return; }
      if (d.type !== 'response_item') return;
      const session = meta.session ?? basename(f, '.jsonl');
      const at = toSec(d.timestamp);
      if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        const text = (p.content ?? []).map((c: any) => c?.text ?? '').join('\n').trim();
        if (!text || CODEX_NOISE.test(text)) return;
        b.add({ source: 'codex', session, project: meta.project ?? '', role: p.role, at, text }, f);
      } else if (p.type === 'function_call' && /shell|exec/.test(p.name ?? '')) {
        let cmd = p.arguments;
        try { const a = JSON.parse(p.arguments); cmd = Array.isArray(a.command) ? a.command.join(' ') : a.command ?? a.cmd ?? cmd; } catch {}
        b.add({ source: 'codex', session, project: meta.project ?? '', role: 'tool', at, text: `[shell] ${String(cmd).slice(0, 400)}` }, f);
      }
    });
  }
  return n;
}

// --- Antigravity: its own search index in conversation_summaries.db -----------------------------------
export function indexAgy(b: Brain, path = join(HOME, '.gemini', 'antigravity', 'conversation_summaries.db'), only = ''): number {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  const wal = existsSync(path + '-wal') ? statSync(path + '-wal').mtimeMs : 0;
  const mtime = Math.floor(Math.max(st.mtimeMs, wal));
  const prev = b.file(path);
  if (prev && prev.mtime === mtime) return 0;
  const src = new DatabaseSync(path, { readOnly: true });
  const seen: Record<string, number> = prev?.meta ?? {};
  let n = 0;
  try {
    const convs = src.prepare("SELECT conversation_id id, title, workspace, project, CAST(last_modified_time / 1000000 AS INTEGER) t FROM conversations_fts WHERE chunk_index = -1").all() as any[];
    b.tx(() => {
      for (const c of convs) {
        if (seen[c.id] === c.t || (only && c.id !== only)) continue;
        b.dropSession('agy', c.id);
        const project = c.project || c.workspace || '';
        const at = toSec(c.t);
        if (c.title) b.add({ source: 'agy', session: c.id, project, role: 'title', at, text: c.title });
        const chunks = src.prepare('SELECT chunk_index, user_body, agent_body FROM conversations_fts WHERE conversation_id=? AND chunk_index >= 0 ORDER BY chunk_index').all(c.id) as any[];
        for (const ch of chunks) {
          if (ch.user_body) { b.add({ source: 'agy', session: c.id, project, role: 'user', at, text: ch.user_body }); n++; }
          if (ch.agent_body) { b.add({ source: 'agy', session: c.id, project, role: 'assistant', at, text: ch.agent_body }); n++; }
        }
        seen[c.id] = c.t;
      }
      b.setFile(path, st.size, mtime, 0, seen);
    });
  } finally { src.close(); }
  return n;
}

// Every conversation also has a transcript, in the app's folder or the agy command's. It is written step by step,
// and it keeps what the user typed (USER_EXPLICIT) apart from messages of other agents (SYSTEM).
function readAgyTranscript(b: Brain, session: string): number {
  const files = ['antigravity', 'antigravity-cli'].map((d) => join(HOME, '.gemini', d, 'brain', session, '.system_generated', 'logs', 'transcript_full.jsonl')).filter((f) => existsSync(f));
  const path = files.sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs)[0];
  if (!path) return 0;
  let n = 0;
  b.tx(() => {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      let d: any;
      try { d = JSON.parse(line); } catch { continue; }
      const user = d.source === 'USER_EXPLICIT' && d.type === 'USER_INPUT';
      if (!user && !(d.source === 'MODEL' && d.type === 'PLANNER_RESPONSE')) continue;
      const raw = String(d.content ?? '');
      const text = (user ? raw.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/)?.[1] ?? raw : raw).trim();
      if (text) { b.add({ source: 'agy', session, project: '', role: user ? 'user' : 'assistant', at: toSec(d.created_at), text }); n++; }
    }
  });
  return n;
}

/** One session as it is right now, read from the vendor's own files: the shared index can be half an hour behind. */
export async function liveSession(source: string, session: string): Promise<Brain | null> {
  if (!/^[A-Za-z0-9-]{8,80}$/.test(session)) return null;
  const b = new Brain(':memory:');
  if (source === 'claude') await indexClaude(b, undefined, session);
  else if (source === 'codex') await indexCodex(b, undefined, session);
  else if (source === 'agy') { if (!readAgyTranscript(b, session)) indexAgy(b, undefined, session); }
  else return null;
  return b;
}

// --- ChatGPT: the data export zip (Settings → Data controls → Export) dropped in ~/Downloads ------------
// Export content is data only: it is parsed as JSON and indexed, never executed or followed.
export function chatgptConversations(raw: any[]): { id: string; title: string; at: number; msgs: { role: string; at: number; text: string }[] }[] {
  const out: { id: string; title: string; at: number; msgs: { role: string; at: number; text: string }[] }[] = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    const mapping = c?.mapping ?? {};
    // Follow the branch the user last saw, from the current node back to the root.
    const chain: any[] = [];
    let node = c.current_node;
    const guard = new Set();
    while (node && mapping[node] && !guard.has(node)) { guard.add(node); chain.push(mapping[node]); node = mapping[node].parent; }
    chain.reverse();
    const msgs: { role: string; at: number; text: string }[] = [];
    for (const m of chain) {
      const msg = m.message;
      const role = msg?.author?.role;
      if (role !== 'user' && role !== 'assistant') continue;
      const parts = msg.content?.parts ?? (msg.content?.text ? [msg.content.text] : []);
      const text = parts.filter((p: any) => typeof p === 'string').join('\n').trim();
      if (!text || msg.metadata?.is_visually_hidden_from_conversation) continue;
      msgs.push({ role, at: toSec(msg.create_time ?? c.create_time), text });
    }
    out.push({ id: c.conversation_id ?? c.id ?? String(c.create_time), title: c.title ?? '', at: toSec(c.update_time ?? c.create_time), msgs });
  }
  return out;
}

function zipEntries(zip: string): string[] {
  try { return execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 << 20 }).split('\n').filter(Boolean); } catch { return []; }
}

// Yields each element of a top-level JSON array without holding the whole file as one string, so an export
// larger than V8's ~512 MB string limit still indexes.
export async function* jsonArrayItems(chunks: AsyncIterable<string>): AsyncGenerator<any> {
  let depth = 0, inStr = false, esc = false, buf = '', start = -1;
  for await (const raw of chunks) {
    const chunk = String(raw);
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{' || ch === '[') {
        depth++;
        if (depth === 2) { start = i; from = i; buf = ''; }
      } else if (ch === '}' || ch === ']') {
        if (depth === 2 && start >= 0) {
          const text = buf + chunk.slice(from, i + 1);
          buf = ''; start = -1;
          try { yield JSON.parse(text); } catch {}
        }
        depth--;
      }
    }
    if (start >= 0) { buf += chunk.slice(from); start = 0; }
  }
}

const CONV_FILE = /(^|\/)conversations(-\d+)?\.json$/;

export async function indexChatGPT(b: Brain, dirs = [join(HOME, 'Downloads')], log: (s: string) => void = () => {}): Promise<number> {
  let n = 0;
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      const mtime = Math.floor(st.mtimeMs);
      const prev = b.file(p);
      if (prev && prev.mtime === mtime && prev.size === st.size) continue;
      let files: { name: string; open: () => AsyncIterable<string> }[] = [];
      if (name.endsWith('.zip')) {
        files = zipEntries(p).filter((e) => CONV_FILE.test(e)).map((e) => ({ name: e, open: () => spawn('unzip', ['-p', p, e], { stdio: ['ignore', 'pipe', 'ignore'] }).stdout.setEncoding('utf8') }));
      } else if (st.isDirectory()) {
        // A folder Safari unzipped: conversations.json (or conversations-000.json …) at the top or one level down.
        const found: string[] = [];
        for (const sub of ['', ...safeDirs(p)]) {
          for (const f of safeList(join(p, sub))) if (CONV_FILE.test(f)) found.push(join(p, sub, f));
        }
        files = found.map((f) => ({ name: f, open: () => createReadStream(f, { encoding: 'utf8', highWaterMark: 1 << 20 }) }));
      }
      b.setFile(p, st.size, mtime, 0, { chatgpt: files.length > 0 });
      if (!files.length) continue;
      for (const f of files) {
        let batch: any[] = [];
        const flush = () => {
          const convs = chatgptConversations(batch);
          batch = [];
          b.tx(() => {
            for (const c of convs) {
              b.dropSession('chatgpt', c.id);
              if (c.title) b.add({ source: 'chatgpt', session: c.id, project: 'chatgpt', role: 'title', at: c.at, text: c.title });
              for (const m of c.msgs) { b.add({ source: 'chatgpt', session: c.id, project: 'chatgpt', role: m.role, at: m.at, text: m.text }); n++; }
            }
          });
        };
        try {
          for await (const conv of jsonArrayItems(f.open())) { batch.push(conv); if (batch.length >= 200) flush(); }
          flush();
          log(`chatgpt: indexed ${f.name}`);
        } catch (e: any) { log(`chatgpt: could not read ${f.name}: ${e.message}`); }
      }
    }
  }
  return n;
}

function safeList(d: string): string[] { try { return readdirSync(d); } catch { return []; } }
function safeDirs(d: string): string[] {
  try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
}
