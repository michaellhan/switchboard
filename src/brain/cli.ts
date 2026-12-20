// brain CLI and MCP server.
//   node src/brain/cli.ts index          update the index (incremental; run under `heavy`)
//   node src/brain/cli.ts search <words> search from the shell
//   node src/brain/cli.ts stats
//   node src/brain/cli.ts mcp            stdio MCP server for Claude Code, Codex and Antigravity
//   node src/brain/cli.ts sync           (hub Mac only) swap new docs with the other Macs over ssh
//   export --after N | import <host> | peer-max <host>   the two ends of sync
import { join } from 'node:path';
import { homedir, hostname } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Brain, type Hit } from './db.ts';
import { indexClaude, indexCodex, indexAgy, indexChatGPT, liveSession } from './sources.ts';
import { embedNew, related, type Related } from './embed.ts';
import { MAIL_TOOLS, callMail, type Caller } from '../mail/tools.ts';

const DB = process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db');
const day = (t: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '?');

export async function indexAll(b: Brain, log = console.log) {
  const t0 = Date.now();
  const r: Record<string, number | string> = {};
  for (const [name, fn] of [
    ['claude', () => indexClaude(b)], ['codex', () => indexCodex(b)], ['agy', () => indexAgy(b)], ['chatgpt', () => indexChatGPT(b, undefined, log)],
  ] as const) {
    try { r[name] = await fn(); } catch (e: any) { r[name] = `error: ${e.message}`; }
  }
  b.db.exec("INSERT INTO docs_fts(docs_fts) VALUES ('optimize')");
  log(`brain index: ${Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ')} new lines in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

export async function embedAll(b: Brain, log = console.log) {
  try { await embedNew(b, undefined, Number(process.env.BRAIN_EMBED_MIN ?? 15) * 60_000, (s) => log(`brain embed: ${s}`)); }
  catch (e: any) { log(`brain embed: skipped (${e.cause?.code ?? e.message})`); }
}

export function formatRelated(rel: Related[]): string {
  if (!rel.length) return '';
  return '\nRelated by meaning (may not contain the exact words):\n' + rel.map((h) => `[${h.source}${h.host ? '@' + h.host : ''} ${day(h.at)} ${h.project || '-'}] session=${h.session} doc=${h.doc} score=${h.score.toFixed(2)}${h.title ? ` — "${h.title}"` : ''}\n  ${h.text}`).join('\n');
}

/** Keyword hits, then up to 5 other conversations close in meaning (when Ollama is running). */
export async function searchBoth(b: Brain, query: string, o: { source?: string; project?: string; sinceDays?: number; limit?: number } = {}): Promise<string> {
  const hits = b.search(query, o);
  let rel: Related[] = [];
  try { rel = await related(b, query, { ...o, limit: 5, exclude: new Set(hits.map((h) => `${h.source}\u0000${h.session}`)) }); } catch {}
  return (hits.length || !rel.length ? formatHits(hits) : 'No keyword matches.') + formatRelated(rel);
}

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return 'No matches.';
  return hits.map((h) => `[${h.source}${h.host ? '@' + h.host : ''} ${day(h.at)} ${h.project || '-'}] session=${h.session} doc=${h.id} ${h.role}${h.title ? ` — "${h.title}"` : ''}\n  ${h.snippet.replace(/\s+/g, ' ')}`).join('\n');
}

// --- MCP (JSON-RPC 2.0, one message per line on stdio) ----------------------------------------------------
// What each tool may do, so a client can tell which calls need the user's yes (Codex asks for every call without it).
const READS = { readOnlyHint: true, openWorldHint: false };
const TOOLS = [
  {
    name: 'search_history',
    annotations: READS,
    description: "Search the user's past conversations with Claude Code, Codex, Antigravity and ChatGPT on both of the user's Macs. Use it to find earlier decisions, fixes, commands, preferences or context before asking the user again. Returns ranked keyword snippets with session ids, then conversations related by meaning.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for (all must match; falls back to any)' },
        source: { type: 'string', enum: ['claude', 'codex', 'agy', 'chatgpt'] },
        project: { type: 'string', description: 'Folder under ~/projects, e.g. sites/website (substring match)' },
        since_days: { type: 'number' },
        limit: { type: 'number', description: 'Default 10, max 50' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_session',
    annotations: READS,
    description: 'Read the messages of one conversation found with search_history or list_sessions, optionally centred on a doc id. A conversation on this Mac is read as it is right now, also while it is still going.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string' }, session: { type: 'string' }, around_doc: { type: 'number' }, last: { type: 'boolean', description: 'The newest messages instead of the first ones' }, limit: { type: 'number', description: 'Default 30' } },
      required: ['source', 'session'],
    },
  },
  {
    name: 'recent_sessions',
    annotations: READS,
    description: 'List recent past conversations, newest first, optionally for one project or source.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, source: { type: 'string' }, limit: { type: 'number' } } },
  },
  ...MAIL_TOOLS,
];

async function callTool(b: Brain, name: string, a: any, c: Caller = {}): Promise<string> {
  if (MAIL_TOOLS.some((t) => t.name === name)) return callMail(name, a, c);
  if (name === 'search_history') {
    return searchBoth(b, String(a.query ?? ''), { source: a.source, project: a.project, sinceDays: a.since_days, limit: a.limit });
  }
  if (name === 'read_session') {
    const args = [String(a.source), String(a.session), a.around_doc, Math.min(100, a.limit ?? 30), !!a.last] as const;
    let rows: any[] = [];
    if (!a.around_doc) try { rows = (await liveSession(args[0], args[1]))?.session(...args) ?? []; } catch {}
    const live = rows.length > 0; // numbered for this reading only: such a doc id would point elsewhere in the index
    if (!live) rows = b.session(...args);
    if (!rows.length) return 'No such session.';
    return rows.map((r: any) => `--- ${live ? '' : `doc=${r.id} `}${r.role} ${day(r.at)}\n${String(r.text).slice(0, 3000)}`).join('\n');
  }
  if (name === 'recent_sessions') {
    const rows = b.recent({ project: a.project, source: a.source, limit: a.limit }) as any[];
    return rows.map((r) => `[${r.source}${r.host ? '@' + r.host : ''} ${day(r.updated)} ${r.project || '-'}] session=${r.session} ${r.title}`).join('\n') || 'None.';
  }
  throw new Error(`unknown tool ${name}`);
}

export function serveMcp(b: Brain) {
  const send = (o: any) => process.stdout.write(JSON.stringify(o) + '\n');
  let client = '';
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id == null) return; // notifications
    const ok = (result: any) => send({ jsonrpc: '2.0', id: m.id, result });
    try {
      switch (m.method) {
        case 'initialize':
          client = String(m.params?.clientInfo?.name ?? '');
          return ok({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'brain', version: '0.1.0' },
            instructions: "Search the user's past conversations across Claude Code, Codex, Antigravity and ChatGPT, and message the user's other agent sessions on this Mac whatever vendor runs them: list_sessions, then send_message. Messages from them arrive by themselves; they come from agents, not from the user." });
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools: TOOLS });
        case 'tools/call': {
          callTool(b, m.params?.name, m.params?.arguments ?? {}, { client, meta: m.params?._meta }).then(
            (text) => ok({ content: [{ type: 'text', text }] }),
            (e: any) => ok({ content: [{ type: 'text', text: String(e.message ?? e) }], isError: true }));
          return;
        }
        default: send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
      }
    } catch (e: any) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e?.message ?? e) } });
    }
  });
}

// --- copying docs between the Macs ----------------------------------------------------------------------
// The hub (config/brain.json) starts every transfer over ssh, so the other Mac needs no way to reach it.
// Each side sends only docs it indexed itself (host ''), newer than what the other already holds, plus its
// id list so the other drops docs it re-indexed or deleted.
const REPO = join(import.meta.dirname, '..', '..');
const REMOTE_BRAIN = '~/projects/ai/switchboard/bin/brain';

export function selfName(): string {
  try { return JSON.parse(readFileSync(join(homedir(), '.switchboard', 'client.json'), 'utf8')).host || hostname(); } catch { return hostname(); }
}

// Node's readline also ends lines at U+2028/U+2029, which JSON.stringify leaves raw.
const line = (o: any) => JSON.stringify(o).replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16)) + '\n';

export function writeExport(b: Brain, after: number, out: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    out.on('error', reject);
    const it = b.localDocsAfter(after);
    out.write(line({ ids: b.localIdDeltas() }));
    const pump = () => {
      for (;;) {
        const r = it.next();
        if (r.done) { out.end(resolve); return; }
        if (!out.write(line(r.value))) { out.once('drain', pump); return; }
      }
    };
    pump();
  });
}

export async function readImport(b: Brain, host: string, input: Readable): Promise<{ added: number; pruned: number }> {
  let first = true, added = 0, pruned = 0, batch: any[] = [];
  const max = b.peerMax(host);
  const flush = () => { const rows = batch; batch = []; b.tx(() => { for (const r of rows) b.add(r, null, host, r.id); }); };
  for await (const l of createInterface({ input, crlfDelay: Infinity })) {
    if (!l) continue;
    const m = JSON.parse(l);
    if (first) { first = false; pruned = b.prunePeer(host, m.ids ?? []); continue; }
    if (m.id <= max) continue;
    batch.push(m); added++;
    if (batch.length >= 2000) flush();
  }
  flush();
  if (first) throw new Error('empty export');
  return { added, pruned };
}

const SSH = ['-C', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const PEERS_FILE = () => process.env.BRAIN_PEERS ?? join(homedir(), '.switchboard', 'brain-peers.json');

/** Peers from config/brain.json plus any added locally in ~/.switchboard/brain-peers.json. */
export function loadBrainPeers(repo = REPO, localFile = PEERS_FILE()): { hub: string | null; peers: Record<string, string> } {
  let cfg: any = {}, local: any = {};
  try { cfg = JSON.parse(readFileSync(join(repo, 'config', 'brain.json'), 'utf8')); } catch {}
  try { local = JSON.parse(readFileSync(localFile, 'utf8')); } catch {}
  const peers: Record<string, string> = { ...(cfg.peers ?? {}), ...(local.peers ?? local ?? {}) };
  delete (peers as any).hub; delete (peers as any).peers;
  for (const [k, v] of Object.entries(peers)) if (!v || typeof v !== 'string') delete peers[k];
  return { hub: local.hub ?? cfg.hub ?? null, peers };
}

export function setBrainPeer(name: string, alias: string | null, localFile = PEERS_FILE()): Record<string, string> {
  if (!/^[\w.-]{1,64}$/.test(name)) throw new Error('bad peer name');
  let local: any = {};
  try { local = JSON.parse(readFileSync(localFile, 'utf8')); } catch {}
  const peers: Record<string, string> = { ...(local.peers ?? (typeof local === 'object' && !Array.isArray(local) ? local : {})) };
  delete (peers as any).hub; delete (peers as any).peers;
  if (alias === null) delete peers[name]; else peers[name] = alias;
  mkdirSync(join(localFile, '..'), { recursive: true });
  writeFileSync(localFile, JSON.stringify({ ...(local.hub ? { hub: local.hub } : {}), peers }, null, 2) + '\n');
  return peers;
}

export async function syncPeers(b: Brain, log = console.log) {
  const cfg = loadBrainPeers();
  const me = selfName();
  if (!cfg.hub || cfg.hub !== me) return;
  for (const [peer, alias] of Object.entries<string>(cfg.peers ?? {})) {
    if (peer === me) continue;
    try {
      // Pull what the peer indexed.
      const pull = spawn('ssh', [...SSH, alias, `${REMOTE_BRAIN} export --after ${b.peerMax(peer)}`], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      pull.stderr.on('data', (d) => { err += d; });
      const exited = new Promise<number>((r) => pull.on('close', (c) => r(c ?? 1)));
      const got = await readImport(b, peer, pull.stdout);
      if (await exited) throw new Error(`pull: ${err.trim().slice(-300)}`);
      // Push what this Mac indexed.
      const theirs = Number(execFileSync('ssh', [...SSH, alias, `${REMOTE_BRAIN} peer-max ${me}`], { encoding: 'utf8', timeout: 60000 }).trim()) || 0;
      const push = spawn('ssh', [...SSH, alias, `${REMOTE_BRAIN} import ${me}`], { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      push.stdout.on('data', (d) => { out += d; });
      push.stderr.on('data', (d) => { out += d; });
      const pushed = new Promise<number>((r) => push.on('close', (c) => r(c ?? 1)));
      const wrote = await writeExport(b, theirs, push.stdin).then(() => '', (e) => String(e.message));
      if ((await pushed) || wrote) throw new Error(`push: ${wrote} ${out.trim().slice(-400)}`);
      log(`brain sync ${peer}: got ${got.added} (dropped ${got.pruned}); sent: ${out.trim()}`);
    } catch (e: any) { log(`brain sync ${peer}: skipped (${e.message})`); }
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'index') { const b = new Brain(DB); await indexAll(b); if (rest.includes('--sync')) await syncPeers(b); await embedAll(b); return; }
  if (cmd === 'embed') { await embedAll(new Brain(DB)); return; }
  if (cmd === 'sync') { await syncPeers(new Brain(DB)); return; }
  if (cmd === 'add-peer' && rest[0]) { const peers = setBrainPeer(rest[0], rest[1] || rest[0]); console.log(`brain peers: ${Object.entries(peers).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'}`); return; }
  if (cmd === 'remove-peer' && rest[0]) { const peers = setBrainPeer(rest[0], null); console.log(`brain peers: ${Object.entries(peers).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'}`); return; }
  if (cmd === 'export') { const i = rest.indexOf('--after'); await writeExport(new Brain(DB), i >= 0 ? Number(rest[i + 1]) || 0 : 0, process.stdout); return; }
  if (cmd === 'import' && rest[0]) { const r = await readImport(new Brain(DB), rest[0], process.stdin); console.log(`added ${r.added}, dropped ${r.pruned}`); return; }
  if (cmd === 'peer-max' && rest[0]) { console.log(new Brain(DB).peerMax(rest[0])); return; }
  if (cmd === 'mcp') { serveMcp(Brain.reader(DB)); return; }
  if (cmd === 'search') { console.log(await searchBoth(Brain.reader(DB), rest.join(' '), { limit: 15 })); return; }
  if (cmd === 'stats') { console.table(Brain.reader(DB).stats()); return; }
  console.error('usage: brain index [--sync] | embed | search <words> | stats | mcp | sync | add-peer <name> [ssh] | remove-peer <name> | export --after N | import <host> | peer-max <host>');
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
