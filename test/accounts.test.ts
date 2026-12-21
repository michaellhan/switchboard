import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, lstatSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { judgeVendor, pooledUse, canStay, type Snapshot, type Vendor } from '../src/pace.ts';
import { Store } from '../src/store.ts';
import { Costs } from '../src/costs.ts';
import { parseRateLimitEvent, parseStatusline } from '../src/readers/claude.ts';
import { accountEnv, accountOfEnv, accountFolders, accountDir, syncAccount, okAccount, mcpFile, ownLogin } from '../src/accounts.ts';
import { probeVendors } from '../src/worker.ts';

const cfg = JSON.parse(readFileSync(new URL('../config/routing.json', import.meta.url), 'utf8'));
const NOW = 1_800_000_000, H = 3600, D = 24 * H;
const snap = (vendor: Vendor, window: string, usedPct: number, resetsIn: number | null, account?: string): Snapshot => ({
  vendor, window, usedPct, resetsAt: resetsIn == null ? null : NOW + resetsIn, durationMins: null, observedAt: NOW, source: 'test', ...(account ? { account } : {}),
});

test('accounts: the vendor verdict is the account with the lowest usage', () => {
  // main is over its weekly pace (red); work has plenty left.
  const snaps = [snap('claude', 'seven_day', 90, 5 * D), snap('claude', 'five_hour', 10, 2 * H), snap('claude', 'seven_day', 30, 3.5 * D, 'work'), snap('claude', 'five_hour', 20, 2 * H, 'work')];
  const v = judgeVendor('claude', snaps, cfg, NOW, { accounts: ['main', 'work'] });
  assert.equal(v.account, 'work');
  assert.equal(v.state, 'green');
  assert.deepEqual(v.accounts!.map((a) => [a.account, a.state, a.load]), [['work', 'green', 30], ['main', 'red', 90]]);
  // The windows shown for the vendor are the chosen account's.
  assert.equal(v.windows.find((w) => w.key === 'claude.seven_day')!.usedPct, 30);
});

test('accounts: the meter shows the average use across accounts, not the best one', () => {
  // main is at its limit, work fresh at 0%, spare at 40%: (100 + 0 + 40) / 3, not the 0% of the best account.
  const snaps = [snap('claude', 'limit_hit', 100, 2 * D), snap('claude', 'seven_day', 0, 5 * D, 'work'), snap('claude', 'seven_day', 40, 3 * D, 'spare')];
  const v = judgeVendor('claude', snaps, cfg, NOW, { accounts: ['main', 'work', 'spare'] });
  assert.equal(v.account, 'work');
  assert.equal(Math.round(pooledUse(v.accounts!)!), 47);
  // An account with no reading is left out; none read at all gives no figure.
  assert.equal(pooledUse(judgeVendor('codex', [snap('codex', 'primary', 30, 2 * H)], cfg, NOW, { accounts: ['main', 'new'] }).accounts!), 30);
  assert.equal(pooledUse(judgeVendor('codex', [], cfg, NOW, { accounts: ['main'] }).accounts!), null);
});

test('accounts: among accounts with room the least used goes first; a tie goes to main', () => {
  const two = (a: number, b: number) => judgeVendor('codex', [snap('codex', 'primary', a, 2 * H), snap('codex', 'primary', b, 2 * H, 'second')], cfg, NOW, { accounts: ['main', 'second'] });
  assert.equal(two(40, 20).account, 'second');
  assert.equal(two(20, 40).account, 'main');
  assert.equal(two(30, 30).account, 'main');
  // Tasks running on an account count as use the readings don't show yet.
  assert.equal(judgeVendor('codex', [snap('codex', 'primary', 30, 2 * H), snap('codex', 'primary', 32, 2 * H, 'second')], cfg, NOW, { accounts: ['main', 'second'], busy: { main: 2 } }).account, 'second');
});

test('accounts: one that was never read counts as unused, and one at its limit goes last', () => {
  const v = judgeVendor('claude', [snap('claude', 'seven_day', 20, 3.5 * D)], cfg, NOW, { accounts: ['main', 'fresh'] });
  assert.equal(v.account, 'fresh');
  const hit = judgeVendor('claude', [snap('claude', 'seven_day', 20, 3.5 * D), snap('claude', 'limit_hit', 100, 2 * D, 'fresh')], cfg, NOW, { accounts: ['main', 'fresh'] });
  assert.equal(hit.account, 'main');
  assert.equal(hit.accounts![1].state, 'red');
  // Every account at its limit: the vendor is red.
  assert.equal(judgeVendor('claude', [snap('claude', 'limit_hit', 100, H), snap('claude', 'limit_hit', 100, H, 'fresh')], cfg, NOW, { accounts: ['main', 'fresh'] }).state, 'red');
});

test('accounts: one that just hit its limit goes after others that are only over their pace', () => {
  // mao's live windows look light, but a run there was refused; main is red on pace alone and can still run.
  const snaps = [snap('claude', 'seven_day', 95, 5 * D), snap('claude', 'five_hour', 10, 2 * H, 'mao'), snap('claude', 'limit_hit', 100, 2 * H, 'mao')];
  const v = judgeVendor('claude', snaps, cfg, NOW, { accounts: ['main', 'mao'] });
  assert.deepEqual(v.accounts!.map((a) => [a.account, a.state, a.out]), [['main', 'red', false], ['mao', 'red', true]]);
  assert.equal(v.out, false);
  // A full window is a limit too; every account at one: nothing can run on the vendor until a reset.
  const all = judgeVendor('claude', [snap('claude', 'five_hour', 100, H), snap('claude', 'limit_hit', 100, H, 'mao')], cfg, NOW, { accounts: ['main', 'mao'] });
  assert.equal(all.out, true);
  // Once the reset time has passed the mark no longer counts.
  assert.equal(judgeVendor('claude', [snap('claude', 'limit_hit', 100, -60, 'mao')], cfg, NOW, { accounts: ['mao'] }).out, false);
});

test('accounts: a conversation stays on its account until that is about to run out, not just ahead of its week', () => {
  const stays = (snaps: Snapshot[], need = {}) => { const a = judgeVendor('claude', snaps, cfg, NOW, { accounts: ['main'] }).accounts![0]; return [a.state, canStay(a, cfg, need)]; };
  assert.deepEqual(stays([]), ['green', true]);
  assert.deepEqual(stays([snap('claude', 'seven_day', 60, 5 * D)]), ['red', true]);
  assert.deepEqual(stays([snap('claude', 'seven_day', 60, 5 * D)], { 'claude.seven_day': 40 }), ['red', false]); // its next turn wouldn't fit
  assert.deepEqual(stays([snap('claude', 'seven_day', 98, 5 * D)]), ['red', false]);
  assert.deepEqual(stays([snap('claude', 'seven_day', 60, 5 * D), snap('claude', 'five_hour', 94, H)]), ['red', false]);
  assert.deepEqual(stays([snap('claude', 'seven_day', 20, 3 * D), snap('claude', 'limit_hit', 100, H)]), ['red', false]);
  assert.deepEqual(stays([snap('claude', 'seven_day', 20, 3 * D), snap('claude', 'limit_hit', 100, -60)]), ['green', true]); // that limit has lifted
});

test('accounts: with none named, main and any account with a reading count; one account behaves as before', () => {
  assert.equal(judgeVendor('claude', [], cfg, NOW).account, 'main');
  assert.deepEqual(judgeVendor('claude', [snap('claude', 'five_hour', 50, H, 'work')], cfg, NOW).accounts!.map((a) => a.account), ['main', 'work']);
  // Only the listed accounts count, whatever old readings exist.
  assert.deepEqual(judgeVendor('claude', [snap('claude', 'five_hour', 1, H, 'gone')], cfg, NOW, { accounts: ['main'] }).accounts!.map((a) => a.account), ['main']);
});

test('accounts: the store keeps readings apart by account', () => {
  const s = new Store(':memory:');
  s.addSnapshot(snap('claude', 'seven_day', 10, H));
  s.addSnapshot(snap('claude', 'seven_day', 60, H, 'work'));
  s.addSnapshot({ ...snap('claude', 'seven_day', 60, H, 'work'), observedAt: NOW + 5 }); // a repeat
  const l = s.latest().sort((a, b) => a.usedPct - b.usedPct);
  assert.deepEqual(l.map((x) => [x.account, x.usedPct]), [['main', 10], ['work', 60]]);
  assert.equal(s.history('claude', 'seven_day', 0).length, 1);
  assert.equal(s.history('claude', 'seven_day', 0, 'work').length, 1);
});

test('accounts: a database from before accounts gains the column, its rows as main', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sb-acct-')), path = join(dir, 'old.db');
  const old = new Store(path);
  old.db.exec('DROP INDEX snap_vaw; ALTER TABLE snapshots DROP COLUMN account');
  old.db.prepare('INSERT INTO snapshots (vendor, window, used_pct, resets_at, duration_mins, observed_at, source) VALUES (?,?,?,?,?,?,?)').run('codex', 'primary', 12, NOW + H, 300, NOW, 'old');
  old.db.close();
  assert.deepEqual(new Store(path).latest().map((x) => [x.account, x.usedPct]), [['main', 12]]);
});

test('accounts: a rejected rate-limit event says when the limit lifts', () => {
  const ev = (info: any) => parseRateLimitEvent({ rate_limit_info: info }, NOW);
  assert.deepEqual(ev({ status: 'allowed' }), []);
  const r = ev({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: NOW + 2 * D });
  assert.deepEqual(r.map((s) => [s.window, s.usedPct, s.resetsAt]), [['limit_hit', 100, NOW + 2 * D]]);
  assert.equal(ev({ status: 'rejected', resetsAt: (NOW + D) * 1000 })[0].resetsAt, NOW + D); // milliseconds
  assert.equal(ev({ status: 'rejected' })[0].resetsAt, NOW + H); // no time given: an hour
  const w = ev({ status: 'allowed_warning', unifiedWindows: { seven_day: { utilization: 0.8, resetsAt: NOW + D } } });
  assert.deepEqual(w.map((s) => [s.window, s.usedPct]), [['seven_day', 80]]);
  assert.equal(parseStatusline({ rate_limits: { five_hour: { used_percentage: 5, resets_at: NOW + H } } }, NOW, 'mac', 'work')[0].account, 'work');
});

test('accounts: folders, names and the environment a CLI gets', () => {
  const home = mkdtempSync(join(tmpdir(), 'sb-home-'));
  assert.deepEqual(accountEnv('claude', 'main', home), {});
  assert.deepEqual(accountEnv('claude', undefined, home), {});
  assert.deepEqual(accountEnv('agy', 'work', home), {});
  assert.deepEqual(accountEnv('claude', '../x', home), {});
  assert.deepEqual(accountEnv('claude', 'work', home), { CLAUDE_CONFIG_DIR: join(home, '.switchboard/accounts/claude/work') });
  assert.deepEqual(accountEnv('codex', 'work', home), { CODEX_HOME: join(home, '.switchboard/accounts/codex/work') });
  assert.equal(accountOfEnv({ CLAUDE_CONFIG_DIR: join(home, '.switchboard/accounts/claude/work/') }, home), 'work');
  assert.equal(accountOfEnv({ CLAUDE_CONFIG_DIR: '/somewhere/else' }, home), 'main');
  assert.equal(accountOfEnv({}, home), 'main');
  assert.ok(okAccount('main') && okAccount('work-2') && !okAccount('Work') && !okAccount('a/b') && !okAccount('') && !okAccount(null));
  assert.throws(() => syncAccount('claude', 'Bad Name', home));

  // The folder shares the main one's settings and skills, and gets the rules without budget-auto's block.
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  writeFileSync(join(home, '.claude', 'settings.json'), '{}');
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), '<!-- budget-auto:start -->\nsave tokens\n<!-- budget-auto:end -->\n\n# Rules\nbe kind\n');
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { secret: 1 }, mcpServers: { brain: { command: 'brain-mcp' } } }));
  const dir = syncAccount('claude', 'work', home);
  assert.equal(dir, accountDir('claude', 'work', home));
  assert.ok(lstatSync(join(dir, 'settings.json')).isSymbolicLink() && lstatSync(join(dir, 'skills')).isSymbolicLink());
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), '# Rules\nbe kind\n');
  assert.deepEqual(JSON.parse(readFileSync(mcpFile('work', home), 'utf8')), { mcpServers: { brain: { command: 'brain-mcp' } } });
  assert.ok(!existsSync(join(dir, '.claude.json')));
  syncAccount('claude', 'work', home); // again: nothing breaks
  assert.deepEqual(accountFolders('claude', home), ['work']);
  assert.deepEqual(accountFolders('codex', home), []);
});

test('accounts: learned task costs follow the account the task ran on', () => {
  const s = new Store(':memory:'), c = new Costs(s.db);
  const before = [snap('claude', 'seven_day', 10, 3 * D), snap('claude', 'seven_day', 50, 3 * D, 'work')];
  c.start(1, 'feature', before, NOW, { claude: 'work' });
  c.finish(1, { claude: 'impl' }, NOW + 60);
  const after = [{ ...snap('claude', 'seven_day', 30, 3 * D), observedAt: NOW + 120 }, { ...snap('claude', 'seven_day', 54, 3 * D, 'work'), observedAt: NOW + 120 }];
  assert.equal(c.settle(after, NOW + 130), 1);
  assert.deepEqual(c.table().map((r) => [r.vendor, r.window, r.pct]), [['claude', 'seven_day', 4]]);
});

test('accounts: a vendor stays available when main is signed out as long as another account is signed in', async () => {
  const synced: string[] = [];
  const res = await probeVendors({
    hasClaude: true,
    hasCodex: true,
    hasAgy: false,
    folders: (v) => (v === 'claude' ? ['harvard', 'mao', 'second'] : ['work']),
    sync: (v, name) => synced.push(`${v}/${name}`),
    checkClaude: async (a) => a === 'harvard' || a === 'mao',
    checkCodex: async (a) => a === 'work',
  });
  assert.deepEqual(res.vendors, ['claude', 'codex']);
  assert.deepEqual(res.accounts, { claude: ['harvard', 'mao'], codex: ['work'] });
  assert.deepEqual(synced, ['claude/harvard', 'claude/mao', 'claude/second', 'codex/work']);

  // Only unavailable when neither main nor any extra account is signed in.
  const none = await probeVendors({
    hasClaude: true,
    hasCodex: false,
    hasAgy: false,
    folders: () => ['harvard', 'mao'],
    sync: () => {},
    checkClaude: async () => false,
  });
  assert.deepEqual(none, { vendors: [], accounts: {} });
});

test('connectors: only while the main login is the user\'s own', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sb-own-')), bin = join(home, 'claude');
  const as = (who: unknown) => { writeFileSync(bin, `#!/bin/sh\necho '${typeof who === 'string' ? who : JSON.stringify(who)}'\n`); chmodSync(bin, 0o755); return ownLogin(bin, home); };
  assert.equal(await as({ email: 'me@example.com', subscriptionType: 'max' }), true);
  assert.equal(await as({ email: 'me@work.example', subscriptionType: 'team' }), false);
  assert.equal(await as({ loggedIn: false }), false);
  assert.equal(await as('not json'), false);
  assert.equal(await ownLogin(join(home, 'missing'), home), false);
  mkdirSync(join(home, '.config', 'gcal-sync'), { recursive: true });
  writeFileSync(join(home, '.config', 'gcal-sync', 'account'), 'me@example.com\n');
  assert.equal(await as({ email: 'Me@Example.com', subscriptionType: 'team' }), true);
  assert.equal(await as({ email: 'other@example.com', subscriptionType: 'max' }), false);
  assert.equal(await as({ subscriptionType: 'max' }), false);
});
