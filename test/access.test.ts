// Which Mac a request means (src/place.ts) and private data on a Mac (src/access.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { placeOf } from '../src/place.ts';
import { accessSpawn, canAccess, howToOpen, needsAccess, opener, stripNeeds, wantsAccess } from '../src/access.ts';

const MACS = ['macbook', 'mini'];
const at = (text: string, from: string | null = null) => placeOf(text, MACS, from, 'macbook')?.host ?? null;

test('place: "this Mac" is the Mac the request came from, else the user\'s own; names pick that Mac', () => {
  assert.equal(at('do it on this mac'), 'macbook');
  assert.equal(at('do it on this mac', 'mini'), 'mini');
  assert.equal(at('run it on my Mac please'), 'macbook');
  assert.equal(at('run the sweep on the mini'), 'mini');
  assert.equal(at('do it on my mac mini'), 'mini');
  assert.equal(at('use my MacBook Pro for this'), 'macbook');
  assert.equal(at('move it to this mac'), 'macbook');
  assert.equal(at('not on the mini, do it on my laptop', 'mini'), 'macbook');
});

test('place: nothing said about where, nothing pinned', () => {
  for (const x of ['fix the footer', 'why does my mac get hot', 'add a mini player to the page', 'make the mac app icon rounder', 'this machine learning model is slow', 'tell me about the macbook air'])
    assert.equal(at(x), null, x);
});

test('place: the user\'s own data is on their own Mac', () => {
  const wrapped = 'Make my Wrapped 2026. Download https://wrap2026.com/combined_wrapped.py. It should only read my iMessage and WhatsApp data on this Mac.';
  assert.equal(at(wrapped), 'macbook');
  assert.equal(at('count my iMessages from last year', 'mini'), 'macbook');
  assert.deepEqual(placeOf('count my iMessages from last year', MACS, null, 'macbook'), { host: 'macbook', why: 'data' });
  assert.equal(placeOf('count my iMessages from last year', MACS, null, null), null);
});

test('access: private data named in a request, and not things that only sound like it', () => {
  assert.deepEqual(wantsAccess('It should only read my iMessage and WhatsApp data on this Mac'), ['Messages', 'WhatsApp']);
  assert.deepEqual(wantsAccess('match the numbers with my contacts'), ['Contacts']);
  assert.deepEqual(wantsAccess('sort my Downloads folder by year'), ['Desktop, Documents and Downloads']);
  for (const x of ['fix the contacts page', 'the error messages are unclear', 'add a WhatsApp share button', 'polish my desktop app', 'write a message to my landlord'])
    assert.deepEqual(wantsAccess(x), [], x);
});

test('access: an agent asks by ending its turn with a line, which the user doesn\'t see', () => {
  const said = 'The script is fine, but macOS refused it.\n\nNeeds access: Messages and Contacts, to count your chats';
  assert.equal(needsAccess(said), 'Messages and Contacts, to count your chats');
  assert.equal(stripNeeds(said), 'The script is fine, but macOS refused it.');
  assert.equal(needsAccess('**Needs access:** Mail'), 'Mail');
  assert.equal(needsAccess('This page needs access: rules to be written'), null);
});

// The real thing through launchd: needs a Mac with a login session.
const gui = process.platform === 'darwin' && (() => { try { execFileSync('/bin/launchctl', ['print', `gui/${process.getuid!()}`], { stdio: 'ignore' }); return true; } catch { return false; } })();
test('access: an agent started this way has the same streams, folder, environment, exit and kill', { skip: !gui, timeout: 60000 }, async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'sb-access-')));
  // A stand-in for the Switchboard app's --agent-job run (app/Switchboard/AgentJob.swift).
  const real = opener.bin;
  opener.bin = join(cwd, 'opener.sh');
  writeFileSync(opener.bin, '#!/bin/bash\n[ "$1 $2" = "--agent-job run" ] || exit 2\nshift 2\n"$@"\n', { mode: 0o755 });
  const go = (script: string, after?: (c: ReturnType<typeof accessSpawn>) => void) => new Promise<{ code: number | null; signal: string | null; out: string; err: string }>((resolve, reject) => {
    const c = accessSpawn('/bin/sh', ['-c', script], { cwd, env: { PATH: '/usr/bin:/bin', WHO: 'a "quoted" & <odd> value' } });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('error', reject); c.on('close', (code, signal) => resolve({ code, signal, out, err }));
    after?.(c);
  });
  const r = await go('cat; pwd; echo "$WHO"; echo oops >&2; exit 3', (c) => { c.stdin.write('héllo\n'); c.stdin.end(); });
  assert.deepEqual(r, { code: 3, signal: null, out: `héllo\n${cwd}\na "quoted" & <odd> value\n`, err: 'oops\n' });
  const big = await go('head -c 3000000 /dev/zero | tr "\\0" x');
  assert.equal(big.out.length, 3000000);
  const killed = await go('echo up; exec sleep 30', (c) => { c.stdout.once('data', () => c.kill('SIGINT')); });
  assert.equal(killed.signal, 'SIGINT');
  await assert.rejects(new Promise((_, reject) => { accessSpawn('/no/such/agent', [], { cwd }).on('error', reject); }), /ENOENT/);
  opener.bin = real;
  rmSync(cwd, { recursive: true });
});

test('access: a Mac without a Switchboard app that can do it says so, and nothing is started', { skip: process.platform !== 'darwin' }, async () => {
  const real = { ...opener };
  Object.assign(opener, { app: '/no/such.app', bin: '/no/such.app/Contents/MacOS/Switchboard' });
  assert.equal(await canAccess(), 'app');
  Object.assign(opener, real);
  assert.match(howToOpen('macbook', 'app'), /Install the current one/);
  assert.match(howToOpen('macbook', 'off'), /turn on Switchboard/);
});

test('access: a rented server has none of the user\'s data and says where it is', async () => {
  assert.match(howToOpen('cloud', 'server'), /on your Mac, not there/);
  if (process.platform !== 'darwin') assert.equal(await canAccess(), 'server');
});
