// More than one login per vendor. The vendor CLI's ordinary login is the account "main". Every other account
// is a folder on each Mac, ~/.switchboard/accounts/<vendor>/<name>, that the unmodified CLI uses as its own
// config folder (CLAUDE_CONFIG_DIR for Claude Code, CODEX_HOME for Codex), signed in there by the user with
// bin/sb-account, or (Claude) signed in once and shared with every machine (src/logins.ts). Otherwise Switchboard never
// reads a login: it only tells the CLI which folder to use.
// The same name on two Macs must be the same account, since quota readings are kept by name.
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MAIN } from './pace.ts';
import { printOf, readLogin, type Print } from './logins.ts';

/** Vendors whose CLI can keep a second login in its own folder. (Antigravity has no documented way.) */
export const MULTI = ['claude', 'codex'] as const;
export type MultiVendor = (typeof MULTI)[number];
export const isMulti = (v: string): v is MultiVendor => (MULTI as readonly string[]).includes(v);
export const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const okAccount = (a: unknown): a is string => typeof a === 'string' && (a === MAIN || ACCOUNT_NAME.test(a));

const ENV: Record<MultiVendor, string> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const HOME_DIR: Record<MultiVendor, string> = { claude: '.claude', codex: '.codex' };
// What an account's folder shares with the main one, so its agent has the same rules, settings and skills.
const SHARED: Record<MultiVendor, string[]> = {
  claude: ['settings.json', 'skills', 'agents', 'commands', 'rules', 'output-styles', 'keybindings.json'],
  codex: ['config.toml', 'AGENTS.md'],
};

export const accountsRoot = (home = homedir()) => join(home, '.switchboard', 'accounts');
export const accountDir = (vendor: string, name: string, home = homedir()) => join(accountsRoot(home), vendor, name);

/** The account folders on this Mac for a vendor (signed in or not), by name. */
export function accountFolders(vendor: string, home = homedir()): string[] {
  try {
    return readdirSync(join(accountsRoot(home), vendor)).filter((n) => n !== MAIN && ACCOUNT_NAME.test(n) && statSync(accountDir(vendor, n, home)).isDirectory()).sort();
  } catch { return []; }
}

/** What to add to a CLI's environment so it runs as this account; nothing for the main one. */
export function accountEnv(vendor: string, account: string | null | undefined, home = homedir()): Record<string, string> {
  if (!account || account === MAIN || !isMulti(vendor) || !ACCOUNT_NAME.test(account)) return {};
  const dir = accountDir(vendor, account, home), shared = vendor === 'claude' ? readLogin(dir) : null;
  // Claude Code keeps this variable from the commands an agent runs.
  return { [ENV[vendor]]: dir, ...(shared ? { CLAUDE_CODE_OAUTH_TOKEN: shared.token } : {}) };
}

/** Whether Claude's main login on this machine is the user's own. claude.ai connectors act on whichever account is
 *  signed in, which may be one from work: ~/.config/gcal-sync/account holds the user's own address. Without that file a
 *  team's login isn't theirs, nor is one that can't be told. */
export async function ownLogin(bin = 'claude', home = homedir()): Promise<boolean> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']) delete env[k];
  try {
    const out = await new Promise<string>((ok, no) => execFile(bin, ['auth', 'status'], { timeout: 30000, encoding: 'utf8', cwd: home, env }, (e, o) => (e ? no(e) : ok(o))));
    const who = JSON.parse(out), email = String(who.email ?? '').toLowerCase(), file = join(home, '.config', 'gcal-sync', 'account');
    if (existsSync(file)) return !!email && email === readFileSync(file, 'utf8').trim().toLowerCase();
    return !!who.subscriptionType && !['team', 'enterprise'].includes(who.subscriptionType);
  } catch { return false; }
}

/** The shared logins this machine has, by account. */
export function sharedHere(home = homedir()): Record<string, Print> {
  const out: Record<string, Print> = {};
  for (const n of accountFolders('claude', home)) { const l = readLogin(accountDir('claude', n, home)); if (l) out[n] = printOf(l); }
  return out;
}

/** The account a Claude Code session is running as, from its environment (the status-line hook's view). */
export function accountOfEnv(env: Record<string, string | undefined>, home = homedir()): string {
  const dir = env.CLAUDE_CONFIG_DIR?.replace(/\/+$/, '');
  const root = join(accountsRoot(home), 'claude') + '/';
  return dir?.startsWith(root) && ACCOUNT_NAME.test(dir.slice(root.length)) ? dir.slice(root.length) : MAIN;
}

/** The user's own MCP servers, for an account's Claude runs (--mcp-config): they live in ~/.claude.json, which
 *  an account folder has its own copy of. */
export const mcpFile = (account: string, home = homedir()) => join(accountDir('claude', account, home), 'sb-mcp.json');

// budget-auto (the user's own tool) writes a "save tokens" block into ~/.claude/CLAUDE.md from the main
// account's usage. Another account has its own balance, so its copy of the rules leaves that block out.
const BUDGET_BLOCK = /<!-- budget-auto:start -->[\s\S]*?<!-- budget-auto:end -->\n*/g;

function writeIfChanged(path: string, text: string) {
  try { if (readFileSync(path, 'utf8') === text) return; } catch {}
  writeFileSync(path, text);
}

/** Make (or refresh) an account's folder: links to the main folder's settings and skills, a copy of its rules.
 *  Safe to run again; never touches the login inside. */
export function syncAccount(vendor: MultiVendor, name: string, home = homedir()): string {
  if (!ACCOUNT_NAME.test(name)) throw new Error(`bad account name "${name}": lower-case letters, digits, - and _ (24 at most)`);
  const dir = accountDir(vendor, name, home), main = join(home, HOME_DIR[vendor]);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of SHARED[vendor]) {
    const from = join(main, f), to = join(dir, f);
    let there = true;
    try { lstatSync(to); } catch { there = false; }
    if (existsSync(from) && !there) try { symlinkSync(from, to); } catch {}
  }
  if (vendor === 'claude') {
    try { writeIfChanged(join(dir, 'CLAUDE.md'), readFileSync(join(main, 'CLAUDE.md'), 'utf8').replace(BUDGET_BLOCK, '')); } catch {}
    try {
      const servers = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers;
      if (servers && Object.keys(servers).length) writeIfChanged(mcpFile(name, home), JSON.stringify({ mcpServers: servers }, null, 2));
    } catch {}
  }
  return dir;
}
