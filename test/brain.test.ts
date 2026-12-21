import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { Brain } from '../src/brain/db.ts';
import { indexClaude, indexCodex, chatgptConversations, projectOf, claudeRoots, codexRoots } from '../src/brain/sources.ts';

const L = (o: any) => JSON.stringify(o) + '\n';

test('claude transcripts: text and commands indexed, tool results and noise skipped, incremental', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-'));
  mkdirSync(join(dir, 'p'));
  const f = join(dir, 'p', 's1.jsonl');
  const cwd = join(homedir(), 'projects', 'sites', 'website');
  writeFileSync(f, L({ type: 'user', sessionId: 's1', cwd, timestamp: '2026-12-01T10:00:00Z', message: { content: 'deploy the website to cloudflare pages' } })
    + L({ type: 'assistant', sessionId: 's1', cwd, timestamp: '2026-12-01T10:01:00Z', message: { content: [{ type: 'text', text: 'Running wrangler.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npx wrangler pages deploy dist' } }] } })
    + L({ type: 'user', sessionId: 's1', timestamp: '2026-12-01T10:02:00Z', message: { content: [{ type: 'tool_result', content: 'SECRET OUTPUT' }] } })
    + L({ type: 'user', sessionId: 's1', timestamp: '2026-12-01T10:02:00Z', message: { content: '<system-reminder>ignore</system-reminder>' } }));
  const b = new Brain(':memory:');
  await indexClaude(b, dir);
  const hits = b.search('wrangler deploy');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].project, 'sites/website');
  assert.equal(b.search('SECRET').length, 0);
  assert.equal(b.search('ignore').length, 0);
  assert.equal((b.recent()[0] as any).title, 'deploy the website to cloudflare pages');
  // Appending indexes only the new line; an unchanged file is skipped.
  appendFileSync(f, L({ type: 'user', sessionId: 's1', timestamp: '2026-12-02T10:00:00Z', message: { content: 'now add a sitemap' } }));
  assert.equal(await indexClaude(b, dir), 1);
  assert.equal(await indexClaude(b, dir), 0);
  assert.equal(b.session('claude', 's1').length, 3); // prompt, reply+command, follow-up
  rmSync(dir, { recursive: true });
});

test('sessions run under switchboard accounts are indexed too, linked folders once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'brain-home-'));
  const acct = (n: string) => join(home, '.switchboard', 'accounts', 'claude', n);
  mkdirSync(join(home, '.claude', 'projects', 'p'), { recursive: true });
  mkdirSync(join(acct('mao'), 'projects', 'q'), { recursive: true });
  mkdirSync(acct('linked'), { recursive: true });
  symlinkSync(join(home, '.claude', 'projects'), join(acct('linked'), 'projects'));
  writeFileSync(join(home, '.claude', 'projects', 'p', 'a.jsonl'), L({ type: 'user', sessionId: 'a', timestamp: '2026-12-01T10:00:00Z', message: { content: 'main login question' } }));
  writeFileSync(join(acct('mao'), 'projects', 'q', 'b.jsonl'), L({ type: 'user', sessionId: 'b', timestamp: '2026-12-01T10:00:00Z', message: { content: 'pokerbot competition plan' } }));
  const roots = claudeRoots(home);
  assert.equal(roots.length, 2);
  const b = new Brain(':memory:');
  assert.equal(await indexClaude(b, roots), 2);
  assert.equal(b.search('pokerbot')[0].session, 'b');
  assert.equal(codexRoots(home).length, 2);
  rmSync(home, { recursive: true });
});

test('codex sessions: messages and shell commands, injected instructions skipped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-'));
  writeFileSync(join(dir, 'rollout-1.jsonl'),
    L({ timestamp: '2026-12-05T07:20:38Z', type: 'session_meta', payload: { id: 'c1', cwd: join(homedir(), 'projects', 'poker', 'thayerpoker') } })
    + L({ timestamp: '2026-12-05T07:20:39Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_instructions>rules</user_instructions>' }] } })
    + L({ timestamp: '2026-12-05T07:20:40Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'add an all time leaderboard' }] } })
    + L({ timestamp: '2026-12-05T07:20:41Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'npm test'] }) } }));
  const b = new Brain(':memory:');
  await indexCodex(b, [dir]);
  assert.equal(b.search('leaderboard')[0].project, 'poker/thayerpoker');
  assert.equal(b.search('rules').length, 0);
  assert.equal(b.search('npm test')[0].role, 'tool');
  rmSync(dir, { recursive: true });
});

test('chatgpt export: follows the current branch, skips system and hidden messages', () => {
  const conv = chatgptConversations([{
    conversation_id: 'g1', title: 'Trip planning', create_time: 1790000000, update_time: 1790000500, current_node: 'c',
    mapping: {
      r: { message: { author: { role: 'system' }, content: { parts: ['sys'] } }, parent: null },
      a: { message: { author: { role: 'user' }, content: { parts: ['plan a trip to Lisbon'] }, create_time: 1790000100 }, parent: 'r' },
      x: { message: { author: { role: 'assistant' }, content: { parts: ['old branch'] } }, parent: 'a' },
      c: { message: { author: { role: 'assistant' }, content: { parts: ['Day 1: Alfama'] }, create_time: 1790000200 }, parent: 'a' },
    },
  }]);
  assert.equal(conv.length, 1);
  assert.deepEqual(conv[0].msgs.map((m) => m.text), ['plan a trip to Lisbon', 'Day 1: Alfama']);
  assert.equal(projectOf(join(homedir(), 'projects', 'ai', 'switchboard', 'src')), 'ai/switchboard');
});

test('mcp server answers initialize, tools/list and a search', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'brain-'));
  const db = join(dir, 'b.db');
  const b = new Brain(db);
  b.add({ source: 'chatgpt', session: 'g1', project: 'chatgpt', role: 'user', at: 1790000000, text: 'best ramen in Boston' });
  b.db.close();
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/brain/cli.ts', 'mcp'], { env: { ...process.env, BRAIN_DB: db } });
  const out: any[] = [];
  let buf = '';
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const w = (o: any) => p.stdin.write(JSON.stringify(o) + '\n');
  w({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  w({ jsonrpc: '2.0', method: 'notifications/initialized' });
  w({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  w({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_history', arguments: { query: 'ramen' } } });
  for (let i = 0; i < 50 && out.length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  p.kill();
  assert.equal(out[0].result.serverInfo.name, 'brain');
  assert.deepEqual(out[1].result.tools.map((t: any) => t.name), ['search_history', 'read_session', 'recent_sessions', 'list_sessions', 'send_message', 'check_messages']);
  assert.match(out[2].result.content[0].text, /«ramen»/);
  rmSync(dir, { recursive: true });
});

test('chatgpt export streams: elements split across chunks, brackets and escapes inside strings', async () => {
  const { jsonArrayItems } = await import('../src/brain/sources.ts');
  const text = JSON.stringify([{ a: 'x]}{["\\"', n: [1, { b: 2 }] }, { a: 'é 🍜' }, []]);
  async function* chunks() { for (let i = 0; i < text.length; i += 3) yield text.slice(i, i + 3); }
  const got: any[] = [];
  for await (const x of jsonArrayItems(chunks())) got.push(x);
  assert.deepEqual(got, JSON.parse(text));
});

test('chatgpt export in an unzipped folder is indexed', async () => {
  const { indexChatGPT } = await import('../src/brain/sources.ts');
  const dir = mkdtempSync(join(tmpdir(), 'brain-'));
  mkdirSync(join(dir, 'export-2026'));
  writeFileSync(join(dir, 'export-2026', 'conversations.json'), JSON.stringify([{ conversation_id: 'g9', title: 'Ramen', current_node: 'a', mapping: { a: { message: { author: { role: 'user' }, content: { parts: ['best tonkotsu near Harvard'] }, create_time: 1790000000 }, parent: null } } }]));
  const b = new Brain(':memory:');
  assert.equal(await indexChatGPT(b, [dir]), 1);
  assert.equal(b.search('tonkotsu')[0].source, 'chatgpt');
  assert.equal(await indexChatGPT(b, [dir]), 0);
  rmSync(dir, { recursive: true });
});

test('sync between Macs: new docs copy over, re-indexed docs are replaced, copies are not sent back', async () => {
  const { PassThrough } = await import('node:stream');
  const { writeExport, readImport } = await import('../src/brain/cli.ts');
  const mini = new Brain(':memory:');
  const mac = new Brain(':memory:');
  const copy = async (from: Brain, to: Brain, host: string) => {
    const pipe = new PassThrough();
    const done = readImport(to, host, pipe);
    await writeExport(from, to.peerMax(host), pipe);
    return done;
  };
  mini.add({ source: 'agy', session: 'a1', project: 'x', role: 'user', at: 1, text: 'first draft of the menu parser' });
  mini.add({ source: 'claude', session: 'c1', project: 'x', role: 'user', at: 2, text: 'deploy bergmenu\u2028now\u2029please' });
  mac.add({ source: 'codex', session: 'k1', project: 'y', role: 'user', at: 3, text: 'tune the solver' });
  assert.deepEqual(await copy(mini, mac, 'mini'), { added: 2, pruned: 0 });
  assert.equal(mac.search('bergmenu')[0].host, 'mini');
  // Nothing new: nothing copied.
  assert.deepEqual(await copy(mini, mac, 'mini'), { added: 0, pruned: 0 });
  // The mini re-indexes a1: the old copy goes, the new one arrives.
  mini.dropSession('agy', 'a1');
  mini.add({ source: 'agy', session: 'a1', project: 'x', role: 'user', at: 4, text: 'final menu parser' });
  assert.deepEqual(await copy(mini, mac, 'mini'), { added: 1, pruned: 1 });
  assert.equal(mac.search('draft').length, 0);
  // Pushing back sends only the MacBook's own doc.
  assert.deepEqual(await copy(mac, mini, 'macbook'), { added: 1, pruned: 0 });
  assert.equal(mini.search('solver')[0].host, 'macbook');
  assert.equal(mini.search('bergmenu').length, 1);
});

test('meaning search: chunks embed incrementally, re-indexed docs are re-embedded, one hit per conversation', async () => {
  const { embedNew, related } = await import('../src/brain/embed.ts');
  // A toy embedder: a vector of topic words, so "publishing my site" lands near deploy/website.
  const topics = [['deploy', 'publish', 'site', 'website'], ['ram', 'memory', 'froze', 'locked'], ['leaderboard', 'ranking', 'players']];
  const fake = async (texts: string[]) => texts.map((t) => topics.map((ws) => ws.filter((w) => t.toLowerCase().includes(w)).length + 0.01));
  const b = new Brain(':memory:');
  b.add({ source: 'claude', session: 's1', project: 'sites/website', role: 'user', at: 1, text: 'deploy the website to cloudflare' });
  b.add({ source: 'claude', session: 's1', project: 'sites/website', role: 'assistant', at: 2, text: 'Deployed the site.' });
  b.add({ source: 'codex', session: 's2', project: 'poker/thayerpoker', role: 'user', at: 3, text: 'add a leaderboard of top players' });
  b.add({ source: 'agy', session: 's3', project: 'x', role: 'user', at: 4, text: 'the mac froze, out of memory' });
  assert.equal(await embedNew(b, fake), 3);
  assert.equal(await embedNew(b, fake), 0);
  const r = await related(b, 'publishing my site online', { limit: 2 }, fake);
  assert.equal(r[0].session, 's1');
  assert.equal(r.length, 2);
  assert.equal((await related(b, 'ranking', { exclude: new Set(['codex\u0000s2']) }, fake)).some((x) => x.session === 's2'), false);
  // Re-indexing s3 drops its old chunk and embeds the new docs.
  b.dropSession('agy', 's3');
  b.add({ source: 'agy', session: 's3', project: 'x', role: 'user', at: 5, text: 'ram ran out again' });
  assert.equal(await embedNew(b, fake), 1);
  assert.equal((b.db.prepare("SELECT COUNT(*) n FROM vec_chunks WHERE session='s3'").get() as any).n, 1);
});

import { Recall, embedNew, related, warmEmbed } from '../src/brain/embed.ts';
test('recall: the in-memory copy answers like the database, and takes in what is added', async () => {
  const b = new Brain(':memory:');
  const words = ['website', 'solver', 'deploy', 'kalshi'];
  let calls = 0;
  const fake = async (texts: string[]) => { calls += texts.length; return texts.map((t) => [...words.map((w) => (t.includes(w) ? 1 : 0.1)), 0.2, 0.1, 0.3, 0.1]); };
  const add = (session: string, text: string) => b.add({ source: 'claude', session, project: `p/${session}`, role: 'user', at: 100, text });
  add('s1', 'deploy the website'); add('s2', 'make the solver faster'); add('s3', 'kalshi fees');
  await embedNew(b, fake, 1000);
  const keep = warmEmbed(fake), r = new Recall(b, keep);
  for (const q of ['the website is down', 'a faster solver']) assert.deepEqual(
    (await r.related(q, { limit: 5 })).map((x) => [x.session, x.project, x.title, x.score.toFixed(5)]), (await related(b, q, { limit: 5 }, fake)).map((x) => [x.session, x.project, x.title, x.score.toFixed(5)]));
  assert.ok(!(await r.related('kalshi', { limit: 5, exclude: new Set(['claude\u0000s3']) })).some((x) => x.session === 's3'));
  add('s4', 'kalshi website deploy'); await embedNew(b, fake, 1000); await r.load();
  assert.equal((await r.related('kalshi website deploy', { limit: 1 }))[0].session, 's4');
  calls = 0;
  await Promise.all([keep(['one']), keep(['one']), keep(['one', 'two'])]);
  assert.equal(calls, 2); // a text is embedded once
});
