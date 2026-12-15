// bin/sb-account: the accounts on this Mac (see src/accounts.ts). The sign-in itself is the vendor CLI's own,
// run in the account's folder; this never sees a password or a token. The Quota screen's "Add account" does the same
// from any device (src/signin.ts).
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { MULTI, isMulti, accountDir, accountEnv, accountFolders, syncAccount, ACCOUNT_NAME, type MultiVendor } from './accounts.ts';
import { MAIN } from './pace.ts';
import { sameAs, sameMessage, signInArgs, undo } from './signin.ts';

const BUNDLED_CODEX = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const onPath = (cmd: string) => (process.env.PATH ?? '').split(':').some((d) => d && existsSync(`${d}/${cmd}`));
const BIN: Record<MultiVendor, string> = { claude: 'claude', codex: process.env.SB_CODEX_BIN ?? (onPath('codex') || !existsSync(BUNDLED_CODEX) ? 'codex' : BUNDLED_CODEX) };
const NAME: Record<MultiVendor, string> = { claude: 'Claude', codex: 'Codex' };

const cli = (v: MultiVendor, account: string, args: string[], show: boolean) =>
  spawnSync(BIN[v], args, { env: { ...process.env, ...accountEnv(v, account) }, stdio: show ? 'inherit' : ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

function signedIn(v: MultiVendor, account: string): boolean {
  const r = cli(v, account, v === 'claude' ? ['auth', 'status'] : ['login', 'status'], false);
  const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  return v === 'claude' ? /"loggedIn":\s*true/.test(out) : r.status === 0 && /logged in/i.test(out) && !/not logged in/i.test(out);
}

function list() {
  for (const v of MULTI) {
    console.log(`${NAME[v]}`);
    for (const a of [MAIN, ...accountFolders(v)]) console.log(`  ${a.padEnd(12)} ${signedIn(v, a) ? 'signed in' : 'not signed in'}${a === MAIN ? '   (the CLI\'s own login)' : `   ${accountDir(v, a)}`}`);
  }
  console.log('\nAdd one: sb-account add claude <name>   (then the same name on the other Mac)');
}

async function login(v: MultiVendor, name: string) {
  const made = !existsSync(accountDir(v, name));
  const dir = syncAccount(v, name);
  console.log(`${NAME[v]} account "${name}" lives in ${dir}.\nSign in with the account you want it to be (not the one you already use):\n`);
  cli(v, name, signInArgs(v), true);
  if (!signedIn(v, name)) { console.log(`\nNot signed in yet. Try again: sb-account login ${v} ${name}`); process.exit(1); }
  const other = await sameAs(v, name, BIN[v]);
  if (other) { await undo(v, name, BIN[v], made); console.log(`\n${sameMessage(v, other)}`); process.exit(1); }
  console.log(`\nSigned in. The worker on this Mac picks it up within 10 minutes; tasks then go to whichever ${NAME[v]} account has used the least.`);
  console.log(`Use the same name on your other Mac for the same account: sb-account add ${v} ${name}`);
}

async function remove(v: MultiVendor, name: string) {
  const dir = accountDir(v, name);
  if (!existsSync(dir)) { console.log(`No ${NAME[v]} account "${name}" on this Mac.`); return; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const yes = /^y/i.test(await rl.question(`Sign "${name}" out and delete ${dir} (its sessions go too)? [y/N] `));
  rl.close();
  if (!yes) return;
  cli(v, name, v === 'claude' ? ['auth', 'logout'] : ['logout'], false);
  rmSync(dir, { recursive: true, force: true });
  console.log('Removed.');
}

async function main() {
  const [cmd, vendor, name, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === 'list') return list();
  if (!['add', 'login', 'run', 'remove'].includes(cmd) || !vendor || !isMulti(vendor) || !name || name === MAIN || !ACCOUNT_NAME.test(name)) {
    console.log('Usage: sb-account list\n       sb-account add|login <claude|codex> <name>    sign another account in on this Mac\n       sb-account run <claude|codex> <name> [args]   use the CLI yourself as that account\n       sb-account remove <claude|codex> <name>\nNames: lower-case letters, digits, - and _ ("main" is the CLI\'s own login).');
    process.exit(cmd ? 1 : 0);
  }
  if (cmd === 'remove') return remove(vendor, name);
  if (cmd === 'run') { syncAccount(vendor, name); process.exit(cli(vendor, name, rest, true).status ?? 1); }
  await login(vendor, name);
}

main();
