// brain CLI and MCP server.
//   node src/brain/cli.ts index          update the index (incremental; run under `heavy`)
//   node src/brain/cli.ts search <words> search from the shell
//   node src/brain/cli.ts stats
//   node src/brain/cli.ts mcp            stdio MCP server for Claude Code, Codex and Antigravity
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Brain, type Hit } from './db.ts';
import { indexClaude, indexCodex, indexAgy, indexChatGPT } from './sources.ts';

const DB = process.env.BRAIN_DB ?? join(homedir(), '.switchboard', 'brain.db');
const day = (t: number) => (t ? new Date(t * 1000).toISOString().slice(0, 10) : '?');

export async function indexAll(b: Brain, log = console.log) {
  const t0 = Date.now();
  const r: Record<string, number | string> = {};
  for (const [name, fn] of [
    ['claude', () => indexClaude(b)], ['codex', () => indexCodex(b)], ['agy', () => indexAgy(b)], ['chatgpt', () => indexChatGPT(b)],
  ] as const) {
    try { r[name] = await fn(); } catch (e: any) { r[name] = `error: ${e.message}`; }
  }
  b.db.exec("INSERT INTO docs_fts(docs_fts) VALUES ('optimize')");
  log(`brain index: ${Object.entries(r).map(([k, v]) => `${k} ${v}`).join(', ')} new lines in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

export function formatHits(hits: Hit[]): string {
  if (!hits.length) return 'No matches.';
  return hits.map((h) => `[${h.source} ${day(h.at)} ${h.project || '-'}] session=${h.session} doc=${h.id} ${h.role}${h.title ? ` — "${h.title}"` : ''}\n  ${h.snippet.replace(/\s+/g, ' ')}`).join('\n');
}

// --- MCP (JSON-RPC 2.0, one message per line on stdio) ----------------------------------------------------
const TOOLS = [
  {
    name: 'search_history',
    description: "Full-text search over the user's past conversations with Claude Code, Codex, Antigravity and ChatGPT on this Mac. Use it to find earlier decisions, fixes, commands, preferences or context before asking the user again. Returns ranked snippets with session ids.",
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
    description: 'Read the messages of one past conversation found with search_history, optionally centred on a doc id.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string' }, session: { type: 'string' }, around_doc: { type: 'number' }, limit: { type: 'number', description: 'Default 30' } },
      required: ['source', 'session'],
    },
  },
  {
    name: 'recent_sessions',
    description: 'List recent past conversations, newest first, optionally for one project or source.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, source: { type: 'string' }, limit: { type: 'number' } } },
  },
];

function callTool(b: Brain, name: string, a: any): string {
  if (name === 'search_history') {
    return formatHits(b.search(String(a.query ?? ''), { source: a.source, project: a.project, sinceDays: a.since_days, limit: a.limit }));
  }
  if (name === 'read_session') {
    const rows = b.session(String(a.source), String(a.session), a.around_doc, Math.min(100, a.limit ?? 30));
    if (!rows.length) return 'No such session.';
    return rows.map((r: any) => `--- doc=${r.id} ${r.role} ${day(r.at)}\n${String(r.text).slice(0, 3000)}`).join('\n');
  }
  if (name === 'recent_sessions') {
    const rows = b.recent({ project: a.project, source: a.source, limit: a.limit }) as any[];
    return rows.map((r) => `[${r.source} ${day(r.updated)} ${r.project || '-'}] session=${r.session} ${r.title}`).join('\n') || 'None.';
  }
  throw new Error(`unknown tool ${name}`);
}

export function serveMcp(b: Brain) {
  const send = (o: any) => process.stdout.write(JSON.stringify(o) + '\n');
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id == null) return; // notifications
    const ok = (result: any) => send({ jsonrpc: '2.0', id: m.id, result });
    try {
      switch (m.method) {
        case 'initialize':
          return ok({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'brain', version: '0.1.0' },
            instructions: "Search the user's past conversations across Claude Code, Codex, Antigravity and ChatGPT." });
        case 'ping': return ok({});
        case 'tools/list': return ok({ tools: TOOLS });
        case 'tools/call': {
          try { return ok({ content: [{ type: 'text', text: callTool(b, m.params?.name, m.params?.arguments ?? {}) }] }); }
          catch (e: any) { return ok({ content: [{ type: 'text', text: String(e.message ?? e) }], isError: true }); }
        }
        default: send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } });
      }
    } catch (e: any) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(e?.message ?? e) } });
    }
  });
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'index') { const b = new Brain(DB); await indexAll(b); return; }
  if (cmd === 'mcp') { serveMcp(new Brain(DB)); return; }
  if (cmd === 'search') { console.log(formatHits(new Brain(DB).search(rest.join(' '), { limit: 15 }))); return; }
  if (cmd === 'stats') { console.table(new Brain(DB).stats()); return; }
  console.error('usage: brain index | search <words> | stats | mcp');
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
