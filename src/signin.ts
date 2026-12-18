// Signing another account in on this Mac from the Quota screen ("Add account"): the worker runs the vendor CLI's
// own sign-in in the account's folder and passes on what it prints: a link to open on any device, and a one-time
// code to type there (Codex) or to bring back (Claude). Codex keeps its login to itself. Claude's is a year-long token
// made to be used on several machines, which goes to all of them (src/logins.ts).
import { spawn, execFile } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { accountDir, accountEnv, accountFolders, syncAccount, type MultiVendor } from './accounts.ts';
import { MAIN } from './pace.ts';
import { RATE_LIMIT_RE } from './drivers/types.ts';
import { dropLogin, noTokens, okToken, writeLogin, type Login } from './logins.ts';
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

// Links and titles (OSC), then moves to another column, which stand for spaces, then every other escape.
const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[\d*[CG]/g, ' ').replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b[()].|\x0f/g, '');

/** The link, and Codex's one-time code, in what a sign-in has printed so far. */
export function readSignIn(vendor: MultiVendor, out: string): { url: string; userCode?: string } | null {
  const text = plain(out);
  // Only whole lines: the output arrives in pieces. A link made for clicking carries its address whole.
  const url = [...out.matchAll(/\x1b\]8;[^;\x07\x1b]*;(https:[^\x07\x1b]+)[\x07\x1b]/g), ...text.matchAll(/(https:\/\/\S+)\s/g)].map((m) => signInLink(m[1])).find(Boolean);
  if (!url) return null;
  if (vendor === 'claude') return { url };
  const code = /^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*\n/m.exec(text)?.[1];
  return code ? { url, userCode: code } : null;
}

/** Why a sign-in ended without a login, in the CLI's own last words (no links or codes). */
export function failReason(out: string, typed = ''): string {
  // The code the user typed can echo onto the error's line: it goes before the line is cleaned up.
  const line = plain(out).split('\n').map((l) => (typed ? l.replaceAll(typed, '') : l).replace(/^.*Paste code here if prompted >\s*/, '').trim())
    .filter((l) => /couldn.t|could not|error|fail|expired|denied|invalid|not (enabled|accepted|allowed)|unable|disabled/i.test(l)).at(-1) ?? '';
  return noTokens(line).replace(/^[^\p{L}]+/u, '').replace(/https?:\/\/\S+/g, '').replace(/\b[A-Z0-9]{4,8}-[A-Z0-9]{4,8}\b/g, '').trim().slice(0, 240);
}

/** The token `claude setup-token` ends with, once all of it has arrived. */
export function readToken(out: string): string | null {
  const t = /(sk-ant-oat\d\d-[\w-]+)[\s\x1b]/.exec(out)?.[1];
  return okToken(t) ? t : null;
}

export const signInArgs = (v: MultiVendor) => (v === 'claude' ? ['auth', 'login'] : ['login', '--device-auth']);

/** The environment a vendor's CLI runs in as this account, whatever account this process itself runs as. */
export function envFor(vendor: MultiVendor, account: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[vendor === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME'];
  return { ...env, ...accountEnv(vendor, account) };
}

/** The same, as the login the account's folder has of its own: no shared one, and no key that would go before it. */
export function ownEnv(vendor: MultiVendor, account: string): NodeJS.ProcessEnv {
  const env = envFor(vendor, account);
  if (vendor === 'claude') for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete env[k];
  return env;
}

const out = (cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> =>
  new Promise((done) => execFile(cmd, args, { timeout: 30000, encoding: 'utf8', cwd: homedir(), env }, (e: any, a, b) => done({ code: e ? 1 : 0, out: `${a}\n${b}` })));

export async function signedIn(vendor: MultiVendor, account: string, bin: string, env = envFor(vendor, account)): Promise<boolean> {
  const r = await out(bin, vendor === 'claude' ? ['auth', 'status'] : ['login', 'status'], env);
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

/** What an error says when the login itself is the problem. */
export const DEAD_LOGIN = /failed to authenticate|authentication_(?:error|failed)|oauth (?:access )?token (?:is|has|was) |please run \/login/i;

/** Why Claude turns a new login down, from one tiny request as it; null when it works (or is only at its limit). */
async function refused(bin: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await new Promise<string>((done) => execFile(bin, ['-p', 'Reply with just: ok', '--model', 'haiku', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'],
    { timeout: 90000, encoding: 'utf8', cwd: tmpdir(), env }, (_e, a) => done(String(a))).stdin?.end());
  let d: any;
  try { d = JSON.parse(r.trim().split('\n').at(-1) ?? ''); } catch { return null; } // no answer says nothing about the login
  const said = String(d.result ?? '');
  if (!d.is_error || RATE_LIMIT_RE.test(said)) return null;
  return [401, 403].includes(d.api_error_status) || DEAD_LOGIN.test(said) ? noTokens(said).slice(0, 240) : null;
}

// `claude setup-token` draws its screen only in a terminal, so it gets one, wide enough that nothing wraps.
const IN_TERMINAL = ['/usr/bin/python3', '-c', 'import pty, sys; pty.spawn(sys.argv[1:])', '/bin/sh', '-c', 'stty cols 2000 rows 60; exec "$0" "$@"'];

type Report = (r: SignInReport) => Promise<{ code?: string; cancel?: boolean } | null>;
interface Options { every?: number; limit?: number; share?: (l: Login) => Promise<unknown> }

/** Claude: signed in once for every machine. */
async function signInShared(job: SignInJob, bin: string, report: Report, o: Options): Promise<boolean> {
  const { vendor, name } = job, dir = accountDir(vendor, name), made = !existsSync(dir);
  const tell = (r: SignInReport) => report(r).catch(() => null);
  const fail = async (message: string) => { if (made) rmSync(dir, { recursive: true, force: true }); await tell({ state: 'failed', message }); return false; };
  syncAccount(vendor, name);
  const env = ownEnv(vendor, name);
  let text = '', over = false, sent = '', lost = 0, at: ReturnType<typeof readSignIn> = null, token: string | null = null;
  const child = spawn(IN_TERMINAL[0], [...IN_TERMINAL.slice(1), bin, 'setup-token'], { cwd: homedir(), env: { ...env, TERM: 'xterm-256color', BROWSER: '/usr/bin/true' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise<void>((done) => { child.on('close', () => { over = true; done(); }); child.on('error', (e) => { text += `\nerror: ${e.message}\n`; over = true; done(); }); });
  child.stdin.on('error', () => {});
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text = (text + d).slice(-200000); });
  const until = Date.now() + (o.limit ?? 15 * 60000), pause = (ms: number) => Promise.race([ended, new Promise((r) => setTimeout(r, ms))]);
  const problem = () => failReason(text, sent);
  let stop = '';
  while (!(token = readToken(text)) && !over) {
    at ??= readSignIn(vendor, text);
    let reply: { code?: string; cancel?: boolean } | null = null;
    try { reply = await report({ state: sent ? 'checking' : at ? 'open' : 'waiting', ...(at ?? {}) }); lost = 0; } catch { lost++; }
    if (reply?.cancel || lost > 30) { stop = 'Cancelled.'; break; }
    if (Date.now() > until) { stop = 'It timed out. Start again for a fresh link.'; break; }
    if (reply?.code && okCode(reply.code)) { sent = reply.code; child.stdin.write(sent); await pause(400); child.stdin.write('\r'); }
    await pause(o.every ?? 1500);
    // It offers another try and stays open; a fresh link is the way to try again here.
    if (/oauth error/i.test(plain(text))) { stop = problem() || 'The sign-in failed. Try again.'; break; }
  }
  child.kill();
  await Promise.race([ended, new Promise((r) => setTimeout(r, 5000))]);
  token ??= stop ? null : readToken(`${text}\n`);
  if (!token) return fail(stop || problem() || 'The sign-in ended without a login. Try again.');
  const login: Login = { token, at: Math.floor(Date.now() / 1000) };
  const no = await refused(bin, { ...env, CLAUDE_CODE_OAUTH_TOKEN: token });
  if (no) return fail(no);
  // A login this machine already has for the account does more (connectors, its usage), so it stays in use here.
  const own = await signedIn(vendor, name, bin, env);
  if (!own) {
    writeLogin(dir, login);
    const other = await sameAs(vendor, name, bin);
    if (other) { dropLogin(dir); return fail(sameMessage(vendor, other)); }
  }
  let shared = false;
  for (let i = 0; i < 4 && !shared; i++) { if (i) await new Promise((r) => setTimeout(r, o.every ?? 3000)); shared = await (o.share?.(login) ?? Promise.resolve()).then(() => true, () => false); }
  // Kept here, it still reaches the daemon with a later check-in.
  if (!shared && own) return fail("Signed in, but the login couldn't be handed to your other machines. Try again.");
  await tell({ state: 'done' });
  return true;
}

/** Run one sign-in to its end. `report` sends where it is and brings back a pasted code or a cancel; `share` hands a
 *  Claude login to the daemon, for every machine. */
export const signIn = (job: SignInJob, bin: string, report: Report, o: Options = {}): Promise<boolean> =>
  (job.vendor === 'claude' ? signInShared : signInHere)(job, bin, report, o);

/** Codex: signed in on this machine, for this machine. */
async function signInHere(job: SignInJob, bin: string, report: Report, o: Options): Promise<boolean> {
  const { vendor, name } = job, made = !existsSync(accountDir(vendor, name));
  const tell = (r: SignInReport) => report(r).catch(() => null);
  let text = '', over = false, cancelled = false, lost = 0;
  syncAccount(vendor, name);
  // BROWSER: the link is opened where the user is, not on this Mac.
  const child = spawn(bin, signInArgs(vendor), { cwd: homedir(), env: { ...envFor(vendor, name), BROWSER: '/usr/bin/true' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = new Promise<void>((done) => { child.on('close', () => { over = true; done(); }); child.on('error', (e) => { text += `\nerror: ${e.message}\n`; over = true; done(); }); });
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { text = (text + d).slice(-20000); });
  const until = Date.now() + (o.limit ?? 15 * 60000);
  while (!over) {
    const at = readSignIn(vendor, text);
    let reply: { cancel?: boolean } | null = null;
    try { reply = await report({ state: at ? 'open' : 'waiting', ...(at ?? {}) }); lost = 0; } catch { lost++; }
    // Nobody left to finish it: the daemon forgot this sign-in or has been away for a while.
    if (reply?.cancel || lost > 30 || Date.now() > until) { cancelled = true; child.kill(); break; }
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
