// bin/sb-account: the accounts on this Mac (see src/accounts.ts). The sign-in itself is the vendor CLI's own,
// run in the account's folder; this never sees a password or a token, and it is for this Mac alone. The Quota screen's
// "Add account" works from any device and signs a Claude account in for every machine (src/signin.ts, src/logins.ts).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { MULTI, isMulti, accountDir, accountEnv, accountFolders, sharedHere, syncAccount, ACCOUNT_NAME, type MultiVendor } from './accounts.ts';
import { MAIN } from './pace.ts';
import { dropLogin } from './logins.ts';
import { ownEnv, sameAs, sameMessage, signInArgs, undo } from './signin.ts';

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
    for (const a of [MAIN, ...accountFolders(v)]) console.log(`  ${a.padEnd(12)} ${signedIn(v, a) ? 'signed in' : 'not signed in'}${v === 'claude' && sharedHere()[a] ? ', shared with your other machines' : ''}${a === MAIN ? '   (the CLI\'s own login)' : `   ${accountDir(v, a)}`}`);
  }
  console.log('\nAdd one: Quota, Add account (a Claude sign-in there covers every machine), or for this Mac only: sb-account add claude <name>');
}

async function login(v: MultiVendor, name: string) {
  const made = !existsSync(accountDir(v, name));
  const dir = syncAccount(v, name);
  console.log(`${NAME[v]} account "${name}" lives in ${dir}.\nSign in with the account you want it to be (not the one you already use):\n`);
  // This Mac's own login goes before a shared one, which would hide it.
  const own = spawnSync(BIN[v], signInArgs(v), { env: ownEnv(v, name), stdio: 'inherit' }).status === 0;
  if (own && v === 'claude') dropLogin(dir);
  if (!own || !signedIn(v, name)) { console.log(`\nNot signed in yet. Try again: sb-account login ${v} ${name}`); process.exit(1); }
  const other = await sameAs(v, name, BIN[v]);
  if (other) { await undo(v, name, BIN[v], made); console.log(`\n${sameMessage(v, other)}`); process.exit(1); }
  console.log(`\nSigned in. The worker on this Mac picks it up within 10 minutes; tasks then go to whichever ${NAME[v]} account has used the least.`);
  console.log(v === 'claude' ? 'For your other machines, add it once under Quota, Add account, with the same name.' : `Use the same name on your other Mac for the same account: sb-account add ${v} ${name}`);
}

async function remove(v: MultiVendor, name: string) {
  const dir = accountDir(v, name);
  if (!existsSync(dir)) { console.log(`No ${NAME[v]} account "${name}" on this Mac.`); return; }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const shared = v === 'claude' ? sharedHere()[name] : undefined;
  const yes = /^y/i.test(await rl.question(`Sign "${name}" out${shared ? ' on every machine' : ''} and delete ${dir} (its sessions go too)? [y/N] `));
  rl.close();
  if (!yes) return;
  if (shared) {
    const c = JSON.parse(readFileSync(`${homedir()}/.switchboard/client.json`, 'utf8'));
    const r = await fetch(`${c.url}/api/accounts/logins`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sb-token': c.token ?? '' }, body: JSON.stringify({ dead: { [name]: shared.print } }) }).catch(() => null);
    if (!r?.ok) { console.log("Switchboard can't be reached, so your other machines would bring it back. Nothing was removed."); process.exit(1); }
    console.log("Your other machines drop it within a minute. To end the login itself, revoke it in that Claude account's settings.");
  } else cli(v, name, v === 'claude' ? ['auth', 'logout'] : ['logout'], false);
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
