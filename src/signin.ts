// Signing another account in on this Mac from the Quota screen ("Add account"): the worker runs the vendor CLI's
// own sign-in in the account's folder and passes on what it prints: a link to open on any device, and a one-time
// code to type there (Codex) or to bring back (Claude). The CLI keeps the login; none of this reads it.
import { spawn, execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { accountDir, accountEnv, accountFolders, syncAccount, type MultiVendor } from './accounts.ts';
import { MAIN } from './pace.ts';
import { CodexClient } from './readers/codex.ts';

export type SignInState = 'waiting' | 'open' | 'checking' | 'done' | 'failed';
export interface SignInJob { id: string; vendor: MultiVendor; name: string }
export interface SignInReport { state: SignInState; url?: string; userCode?: string; message?: string }

const LABEL: Record<MultiVendor, string> = { claude: 'Claude', codex: 'ChatGPT' };

// The only places a sign-in link may point: a dashboard never shows any other.
const SITES = ['claude.ai', 'claude.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com', 'chatgpt.com'];
export function signInLink(url: unknown): string | null {
  try { const u = new URL(String(url)); return u.protocol === 'https:' && !u.username && !u.port && SITES.includes(u.hostname) ? u.href : null; } catch { return null; }
}

/** A code pasted back for the CLI: one line of the characters such codes have. */
export const okCode = (c: unknown): c is string => typeof c === 'string' && /^[\w#.~+\/=-]{6,2000}$/.test(c);

const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

/** The link, and Codex's one-time code, in what a sign-in has printed so far. */
export function readSignIn(vendor: MultiVendor, out: string): { url: string; userCode?: string } | null {
  const text = plain(out);
  // Only whole lines: the output arrives in pieces.
  const url = [...text.matchAll(/(https:\/\/\S+)\s/g)].map((m) => signInLink(m[1])).find(Boolean);
  if (!url) return null;
  if (vendor === 'claude') return { url };
  const code = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*\n/m.exec(text)?.[1];
  return code ? { url, userCode: code } : null;
}

/** Why a sign-in ended without a login, in the CLI's own last words (no links or codes). */
export function failReason(out: string): string {
  const line = plain(out).split('\n').map((l) => l.replace(/^.*Paste code here if prompted >\s*/, '').trim())
    .filter((l) => /couldn.t|could not|error|fail|expired|denied|invalid|not (enabled|accepted|allowed)|unable|disabled/i.test(l)).at(-1) ?? '';
  return line.replace(/https?:\/\/\S+/g, '').replace(/\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/g, '').trim().slice(0, 240);
}

export const signInArgs = (v: MultiVendor) => (v === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']);

/** The environment a vendor's CLI runs in as this account, whatever account this process itself runs as. */
export function envFor(vendor: MultiVendor, account: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[vendor === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
  return { ...env, ...accountEnv(vendor, account) };
}

const out = (cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> =>
  new Promise((done) => execFile(cmd, args, { timeout: 30000, encoding: 'utf8', cwd: homedir(), env }, (e: any, a, b) => done({ code: e ? 1 : 0, out: `${a}\n${b}` })));

export async function signedIn(vendor: MultiVendor, account: string, bin: string): Promise<boolean> {
  const r = await out(bin, vendor === 'claude' ? ['auth', 'status'] : ['login', 'status'], envFor(vendor, account));
  return vendor === 'claude' ? /"loggedIn":\s*true/.test(r.out) : r.code === 0 && /logged in/i.test(r.out) && !/not logged in/i.test(r.out);
}

/** Which subscription an account is, as its CLI reports it; only ever compared, never sent or kept. */
async function identity(vendor: MultiVendor, account: string, bin: string): Promise<string | null> {
  if (vendor === 'claude') {
    const r = await out(bin, ['auth', 'status'], envFor(vendor, account));
    try { const s = JSON.parse(r.out.slice(r.out.indexOf('{'), r.out.lastIndexOf('}') + 1)); return s.loggedIn && s.email ? `${s.email}/${s.orgId ?? ''}` : null; } catch { return null; }
  }
  const c = new CodexClient(() => {}, bin, [], accountEnv(vendor, account));
  try {
    const r = await c.request('account/read', { refreshToken: false });
    const who = r?.account?.email, team = r?.workspaceRouting?.chatgptAccountId;
    return who || team ? `${who ?? ''}/${team ?? ''}` : null;
  } catch { return null; } finally { c.stop(); }
}

/** Another account here that is the same subscription as this one: a browser that is already signed in hands the
 *  CLI the account it has, and one subscription under two names would look like twice the quota. */
export async function sameAs(vendor: MultiVendor, name: string, bin: string, who = identity): Promise<string | null> {
  const mine = await who(vendor, name, bin);
  if (!mine) return null;
  for (const other of [MAIN, ...accountFolders(vendor)]) if (other !== name && (await who(vendor, other, bin)) === mine) return other;
  return null;
}

export const sameMessage = (vendor: MultiVendor, other: string) =>
  `That was the same ${LABEL[vendor]} account as "${other}", so it wasn't added. Sign in as the other account, in a private window if your browser keeps picking this one.`;

/** Sign an account's folder out, and delete the folder when this sign-in made it. */
export async function undo(vendor: MultiVendor, name: string, bin: string, made: boolean) {
  await out(bin, vendor === 'claude' ? ['auth', 'logout'] : ['logout'], envFor(vendor, name));
  if (made) rmSync(accountDir(vendor, name), { recursive: true, force: true });
}

/** Run one sign-in to its end. `report` sends where it is and brings back a pasted code or a cancel. */
export async function signIn(job: SignInJob, bin: string, report: (r: SignInReport) => Promise<{ code?: string; cancel?: boolean } | null>, o: { every?: number; limit?: number } = {}): Promise<boolean> {
  const { vendor, name } = job, made = !existsSync(accountDir(vendor, name));
  const tell = (r: SignInReport) => report(r).catch(() => null);
  let text = '', over = false, cancelled = false, sent = false, lost = 0;
  syncAccount(vendor, name);
  // BROWSER: the link is opened where the user is, not on this Mac.
  const child = spawn(bin, signInArgs(vendor), { cwd: homedir(), env: { ...envFor(vendor, name), BROWSER: '/usr/bin/true' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise<void>((done) => { child.on('close', () => { over = true; done(); }); child.on('error', (e) => { text += `\nerror: ${e.message}\n`; over = true; done(); }); });
  child.stdin.on('error', () => {});
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text = (text + d).slice(-20000); });
  const until = Date.now() + (o.limit ?? 15 * 60000);
  while (!over) {
    const at = readSignIn(vendor, text);
    let reply: { code?: string; cancel?: boolean } | null = null;
    try { reply = await report({ state: sent ? 'checking' : at ? 'open' : 'waiting', ...(at ?? {}) }); lost = 0; } catch { lost++; }
    // Nobody left to finish it: the daemon forgot this sign-in or has been away for a while.
    if (reply?.cancel || lost > 30 || Date.now() > until) { cancelled = true; child.kill(); break; }
    if (reply?.code && okCode(reply.code)) { sent = true; child.stdin.write(`${reply.code}\n`); }
    await Promise.race([ended, new Promise((r) => setTimeout(r, o.every ?? 1500))]);
  }
  await Promise.race([ended, new Promise((r) => setTimeout(r, 5000))]);
  // A name that was signed in before keeps its login when the new sign-in didn't finish.
  if (cancelled || !(await signedIn(vendor, name, bin))) {
    if (made) await undo(vendor, name, bin, true);
    await tell({ state: 'failed', message: cancelled ? (Date.now() > until ? 'It timed out. Start again for a fresh link.' : 'Cancelled.') : failReason(text) || 'The sign-in ended without a login. Try again.' });
    return false;
  }
  const other = await sameAs(vendor, name, bin);
  if (other) {
    await undo(vendor, name, bin, made);
    await tell({ state: 'failed', message: sameMessage(vendor, other) });
    return false;
  }
  await tell({ state: 'done' });
  return true;
}
