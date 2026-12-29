// Extra model sources (OpenUncensored API, local Ollama): config, model lists, cost, and when a pinned task may start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extras, isExtra, codexArgs, codexEnv, keyEnv, listModels, costUsd, planExtra, allowed } from '../src/extra.ts';
import { Store } from '../src/store.ts';
import { Tasks } from '../src/tasks.ts';

const dir = mkdtempSync(join(tmpdir(), 'sb-extra-'));
const keyFile = join(dir, 'ou.key');
writeFileSync(keyFile, ' secret-1 \n');
const cfg = { extra: {
  _doc: 'ignored',
  ou: { name: 'OpenUncensored', base_url: 'https://api.example/v1', key_file: keyFile, monthly_cap_usd: 25 },
  local: { name: 'Local', base_url: 'http://127.0.0.1:11434/v1', max_running: 1 },
} };

test('extra config: providers, Codex flags, and the key only in the environment', () => {
  assert.deepEqual(Object.keys(extras(cfg)), ['ou', 'local']);
  assert.ok(isExtra(cfg, 'ou') && !isExtra(cfg, 'codex') && !isExtra(cfg, undefined) && !isExtra(cfg, '_doc'));
  const args = codexArgs(cfg);
  assert.ok(args.includes('model_providers.ou.base_url="https://api.example/v1"'));
  assert.ok(args.includes(`model_providers.ou.env_key="${keyEnv('ou')}"`));
  assert.ok(!args.some((a) => a.startsWith('model_providers.local.env_key')));
  assert.ok(!args.join(' ').includes('secret-1'));
  assert.deepEqual(codexEnv(cfg), { [keyEnv('ou')]: 'secret-1' });
  assert.deepEqual(codexEnv({ extra: { ou: { ...cfg.extra.ou, key_file: join(dir, 'missing') } } }), {});
});

test('model list: skips unavailable (unless featured) and embedding models, reads per-token prices', async () => {
  const fake = (async () => new Response(JSON.stringify({ data: [
    { id: 'a-uncensored', available: true, pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'b-off', available: false, pricing: { prompt: '0.000001', completion: '0.000002' } },
    { id: 'c-featured', available: false },
    { id: 'nomic-embed-text:latest' },
    { id: 'qwen:9b' },
  ] }))) as unknown as typeof fetch;
  const m = await listModels({ ...cfg.extra.ou, top: ['c-featured'] }, fake);
  assert.deepEqual(m.ids, ['a-uncensored', 'c-featured', 'qwen:9b']);
  assert.deepEqual(m.price['a-uncensored'], { in: 0.000001, out: 0.000002 });
  assert.equal(m.price['qwen:9b'], undefined);
  assert.equal(costUsd(m.price['a-uncensored'], 1000, 50).toFixed(4), '0.0011');
  assert.equal(costUsd(undefined, 1000, 50), 0);
});

test('a pinned task starts only when the worker has the model, the cap has room and local is free', () => {
  const w = { vendors: ['codex', 'ou', 'local'], models: { ou: ['a-uncensored'], local: ['qwen:9b'] } };
  const base = { id: 'ou', e: cfg.extra.ou, model: 'a-uncensored', exclude: [], worker: w, spent: 0, running: 0 };
  assert.deepEqual(planExtra(base), { ok: true, billing: 'api', budgetUsd: 5 });
  assert.deepEqual(planExtra({ ...base, spent: 23 }), { ok: true, billing: 'api', budgetUsd: 2 });
  assert.match((planExtra({ ...base, spent: 25 }) as any).why, /\$25 cap/);
  assert.match((planExtra({ ...base, model: 'nope' }) as any).why, /doesn't offer nope/);
  assert.match((planExtra({ ...base, model: null }) as any).why, /no model chosen/);
  assert.match((planExtra({ ...base, worker: { vendors: ['codex'] } }) as any).why, /not set up/);
  assert.match((planExtra({ ...base, exclude: ['ou'] }) as any).why, /hit a limit/);
  const local = { ...base, id: 'local', e: cfg.extra.local, model: 'qwen:9b' };
  assert.deepEqual(planExtra(local), { ok: true, billing: 'local', budgetUsd: 0 });
  assert.match((planExtra({ ...local, running: 1 }) as any).why, /1 task at a time/);
});

test('spend is kept per vendor and the chosen model is stored on the task', () => {
  const store = new Store(join(dir, 's.db'));
  const now = Math.floor(Date.now() / 1000);
  const add = (v: string, usd: number) => store.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(now, v, usd, '');
  add('ou', 1.5); add('ou', 0.25); add('claude', 3);
  assert.equal(store.spentThisMonth(now, 'ou'), 1.75);
  assert.equal(store.spentThisMonth(now, undefined, ['ou', 'local']), 3);
  assert.equal(store.spentThisMonth(now), 4.75);
  const tasks = new Tasks(store.db);
  const t = tasks.create({ repo: 'sites/website', prompt: 'x', taskClass: 'feature', vendorPin: 'ou', modelPin: 'a-uncensored' }, now);
  assert.equal(tasks.get(t.id)!.modelPin, 'a-uncensored');
  assert.equal(tasks.create({ repo: 'sites/website', prompt: 'y', taskClass: 'feature' }, now).modelPin, null);
});

test('the shipped config names the extra sources and keeps no key in the repo', () => {
  const real = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
  const ex = extras(real);
  assert.equal(ex.ou.monthly_cap_usd, 25);
  assert.ok(ex.ou.key_file!.startsWith('~/.switchboard/'));
  assert.equal(ex.local.max_running, 1);
  assert.equal(ex.local.monthly_cap_usd, undefined);
  // The rented GPU: reached only through the forwarder on the same machine, which holds the key and the monthly cap.
  assert.match(ex.gpu.base_url, /^http:\/\/127\.0\.0\.1:/);
  assert.ok(ex.gpu.uncensored && !ex.gpu.key_file && !real.extra.uncensored_default.some((k: string) => k.startsWith('gpu/')));
  // Local: only the prepared models are offered, each with a context window Codex fits in, and the picker's top names exist.
  const own = [...ex.local.install!, ...ex.local.planned!];
  assert.ok(own.every((m) => m.num_ctx >= 16384 && m.from.includes(':') && m.size_gb > 0));
  assert.ok(ex.local.install!.every((m) => m.size_gb <= 9), 'installed models must fit a 16 GB Mac');
  assert.ok(ex.local.planned!.every((m) => (m.needs_gb ?? 0) > 16));
  assert.ok(ex.local.top!.every((id) => own.some((m) => m.id === id)));
  assert.deepEqual(allowed(ex.local, ['nomic-embed-text:latest', 'huihui_ai/gemma-4-abliterated:12b', 'sb-gemma4:12b']), ['sb-gemma4:12b']);
  assert.deepEqual(allowed(ex.ou, ['a', 'b']), ['a', 'b']);
  // OpenRouter lists hundreds of models: only the chosen families, without batch or other variants, and every top name passes.
  assert.deepEqual(allowed(ex.openrouter, ['deepseek/deepseek-v4.1-flash-1017', 'deepseek/deepseek-v4.1-flash-1017:batch', 'openai/gpt-x', '~deepseek/latest']),
    ['deepseek/deepseek-v4.1-flash-1017']);
  assert.deepEqual(allowed(ex.openrouter, ex.openrouter.top!), ex.openrouter.top);
  assert.equal(ex.openrouter.monthly_cap_usd, ex.ou.monthly_cap_usd);
});

test('uncensored: featured models first, default is the first preferred one a worker offers', async () => {
  const { uncensored } = await import('../src/extra.ts');
  const cfg = { extra: {
    uncensored_default: ['ou/missing', 'local/sb-a'],
    ou: { base_url: 'x', uncensored: true },
    openrouter: { base_url: 'y' },
    local: { base_url: 'z', uncensored: true },
  } };
  const state = {
    ou: { models: ['b', 'a', 'star'], top: ['star', 'gone'] },
    openrouter: { models: ['plain'], top: [] },
    local: { models: ['sb-a'], top: [] },
  };
  const u = uncensored(cfg, state);
  assert.deepEqual(u.options.map((o) => `${o.vendor}/${o.model}`), ['ou/star', 'ou/a', 'ou/b', 'local/sb-a']);
  assert.deepEqual(u.default, { vendor: 'local', model: 'sb-a' });
  assert.equal(uncensored(cfg, {}).default, null);
});

test('uncensored settings: your default wins, a kind can have its own model, missing models fall back', async () => {
  const { uncensored, uncensoredFor } = await import('../src/extra.ts');
  const cfg = { extra: { uncensored_default: ['ou/a'], ou: { base_url: 'x', uncensored: true } } };
  const state = { ou: { models: ['a', 'smart', 'cheap'], top: [] } };
  const u = uncensored(cfg, state, { default: 'ou/cheap', byKind: { feature: 'ou/smart', bulk: 'ou/gone' } });
  assert.deepEqual(u.default, { vendor: 'ou', model: 'cheap' });
  assert.deepEqual(u.byKind, { feature: 'ou/smart' });
  assert.deepEqual(uncensoredFor(u, 'feature'), { vendor: 'ou', model: 'smart' });
  assert.deepEqual(uncensoredFor(u, 'bulk'), { vendor: 'ou', model: 'cheap' });
  assert.deepEqual(uncensored(cfg, state, { default: 'ou/gone' }).default, { vendor: 'ou', model: 'a' });
});
