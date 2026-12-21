// accounts: "Add account" on the Quota screen. The daemon hands a sign-in to the worker on the Mac the user picked
// (src/signin.ts runs it) and passes the link, the one-time code and the outcome between the two. Kept in memory
// only: a link or code is worthless after a few minutes and never reaches the database or a log.
// A Claude account is signed in once for all of them: the daemon keeps that login and hands it to each worker
// (src/logins.ts).
import { randomUUID } from 'node:crypto';
import type { Feature, Ctx } from './index.ts';
import { ACCOUNT_NAME, isMulti, type MultiVendor } from '../accounts.ts';
import { MAIN } from '../pace.ts';
import { privateAddress, Vault, type Print } from '../logins.ts';
import { okCode, signInLink, type SignInState } from '../signin.ts';

interface Job { id: string; host: string; vendor: MultiVendor; name: string; state: SignInState; url: string | null; userCode: string | null; message: string | null; code: string | null; sent: boolean; cancel: boolean; made: number; seen: number }
const jobs = new Map<string, Job>();
const LIVE = (j: Job) => j.state !== 'done' && j.state !== 'failed';
const END = (j: Job, message: string) => { j.state = 'failed'; j.message = message; j.url = j.userCode = j.code = null; };

let vault: Vault | null = null;
export const savedClaudeAccounts = () => Object.keys(vault?.all ?? {});
const prints = (x: any): Record<string, Print> => Object.fromEntries(Object.entries(x && typeof x === 'object' ? x : {}).slice(0, 50)
  .filter(([n, p]: any) => ACCOUNT_NAME.test(n) && /^[0-9a-f]{16}$/.test(p?.print) && Number.isInteger(p.at)).map(([n, p]: any) => [n, { print: p.print, at: p.at }]));
const names = (x: any): string[] => (Array.isArray(x) ? x : []).map(String).filter((n) => ACCOUNT_NAME.test(n));

const bad = (m: string) => Object.assign(new Error(m), { code: 400 });
const here = (ctx: Ctx) => ctx.tasks.workers().filter((w: any) => ctx.now() - w.seenAt < 180);
const has = (w: any, vendor: string, name: string) => {
  const a = Array.isArray(w.accounts?.[vendor]) && w.accounts[vendor].length ? w.accounts[vendor] : (w.vendors ?? []).includes(vendor) ? [MAIN] : [];
  return a.includes(name);
};
const canUse = (w: any, vendor: string) => (w.vendors ?? []).includes(vendor) || (vendor === 'claude' && !!w.claudeCli);

/** Sign-ins whose Mac never took them or went quiet end here, so a screen never waits for good. */
function sweep(ctx: Ctx) {
  const t = ctx.now();
  for (const j of jobs.values()) {
    if (LIVE(j) && t - j.seen > (j.state === 'waiting' ? 180 : 90)) END(j, j.state === 'waiting' ? `${j.host} didn't start the sign-in. It may be asleep or busy updating; try again in a minute.` : `Lost touch with ${j.host}. Try again.`);
    if (t - j.made > 3600) jobs.delete(j.id);
  }
}

const view = (ctx: Ctx, j: Job) => ({
  id: j.id, host: j.host, vendor: j.vendor, name: j.name, state: j.state, url: j.url, userCode: j.userCode, message: j.message,
  // A shared sign-in is for all of these. Otherwise: the others that could use this account and aren't signed in to it yet.
  shared: j.vendor === 'claude', reach: j.vendor === 'claude' ? here(ctx).filter((w: any) => canUse(w, 'claude')).map((w: any) => w.host) : [j.host],
  also: j.vendor === 'claude' ? [] : here(ctx).filter((w: any) => w.host !== j.host && (w.vendors ?? []).includes(j.vendor) && !has(w, j.vendor, j.name)).map((w: any) => w.host),
});

export const accounts: Feature = {
  name: 'accounts',
  init(ctx) { vault = new Vault(ctx.data); },
  async handle(ctx, req, res, url) {
    // A worker brings its shared logins up to date. Not for the dashboard or the phone (the door doesn't let it through).
    if (url.pathname === '/api/accounts/logins' && req.method === 'POST' && vault) {
      if (!process.env.SB_TOKEN || !privateAddress(req.socket?.remoteAddress)) { ctx.send(res, 403, { error: 'logins only travel over Tailscale, with the token set' }); return true; }
      const b = await ctx.json(req);
      for (const [n, p] of Object.entries(b.dead ?? {})) vault.forget(n, String(p));
      for (const [n, l] of Object.entries(b.give ?? {})) vault.give(n, l);
      ctx.send(res, 200, vault.sync(prints(b.have), names(b.own), ctx.now()));
      return true;
    }
    const m = /^\/api\/accounts\/signin(?:\/([\w-]{36})(?:\/(code|cancel|report))?)?$/.exec(url.pathname);
    if (!m) return false;
    const [, id, what] = m, post = req.method === 'POST';
    sweep(ctx);
    if (!id) {
      if (!post) return false;
      const b = await ctx.json(req);
      const vendor = String(b.vendor ?? ''), name = String(b.name ?? '').trim().toLowerCase();
      let host = String(b.host ?? '');
      if (!isMulti(vendor)) throw bad('only Claude and Codex can have more than one account');
      if (name === MAIN) throw bad('"main" is the login you already have; pick another name');
      if (!ACCOUNT_NAME.test(name)) throw bad('the name can have letters, digits, - and _ (24 at most)');
      if (vendor === 'claude' && !host) { // any machine will do: one that lacks it, the server first
        const can = here(ctx).filter((x: any) => canUse(x, vendor)).sort((a: any, b: any) => Number(!!b.server) - Number(!!a.server));
        if (!can.length) throw bad('no machine with Claude Code is online');
        const to: any = can.find((x: any) => !has(x, vendor, name));
        if (!to) throw bad(`"${name}" is already signed in on ${can.map((x: any) => x.host).join(', ')}`);
        host = to.host;
      }
      const w: any = here(ctx).find((x: any) => x.host === host);
      if (!w) throw bad(`${host || 'that Mac'} is offline`);
      if (!canUse(w, vendor)) throw bad(`${host} has no ${vendor === 'claude' ? 'Claude Code' : 'Codex'} login of its own yet; sign that in first`);
      if (has(w, vendor, name)) throw bad(`"${name}" is already signed in on ${host}`);
      for (const j of jobs.values()) if (j.host === host && LIVE(j)) {
        if (!j.sent) { END(j, 'Replaced by a newer sign-in.'); continue; }
        j.cancel = true; // the worker ends it before it starts the next
      }
      const j: Job = { id: randomUUID(), host, vendor, name, state: 'waiting', url: null, userCode: null, message: null, code: null, sent: false, cancel: false, made: ctx.now(), seen: ctx.now() };
      jobs.set(j.id, j);
      ctx.send(res, 200, view(ctx, j));
      return true;
    }
    const j = jobs.get(id);
    if (!j) { ctx.send(res, 404, { error: 'That sign-in is gone (switchboard restarted). Start it again.' }); return true; }
    if (!what) { if (post) return false; ctx.send(res, 200, view(ctx, j)); return true; }
    if (!post) return false;
    const b = await ctx.json(req);
    if (what === 'code') {
      const code = String(b.code ?? '').trim();
      if (j.vendor !== 'claude' || j.state !== 'open') throw bad('this sign-in is not waiting for a code');
      if (!okCode(code)) throw bad("that doesn't look like the code; copy all of it from the sign-in page");
      j.code = code; j.state = 'checking';
    } else if (what === 'cancel') {
      if (LIVE(j)) { j.cancel = true; END(j, 'Cancelled.'); }
    } else { // the worker's report
      j.seen = ctx.now();
      if (!LIVE(j)) { ctx.send(res, 200, { cancel: true }); return true; }
      const state = String(b.state) as SignInState;
      if (state === 'done') { j.state = 'done'; j.url = j.userCode = j.code = null; }
      else if (state === 'failed') END(j, String(b.message ?? 'The sign-in failed.').slice(0, 300));
      else if (state === 'open' && j.state === 'waiting') {
        j.url = signInLink(b.url);
        j.userCode = /^[A-Z0-9-]{6,20}$/.test(String(b.userCode ?? '')) ? b.userCode : null;
        if (j.url) j.state = 'open';
      }
      const code = j.code; j.code = null; // handed over once
      ctx.send(res, 200, { ...(code ? { code } : {}), ...(j.cancel ? { cancel: true } : {}) });
      return true;
    }
    ctx.send(res, 200, view(ctx, j));
    return true;
  },
  onHeartbeat(ctx, host, body) {
    sweep(ctx);
    const out: Record<string, unknown> = {};
    if (vault && body?.logins && ((body.vendors ?? []).includes('claude') || body.claudeCli === true)) {
      const have = prints(body.logins), s = vault.sync(have, names(body.accounts?.claude).filter((n) => !have[n]), ctx.now());
      if (Object.keys(s.set).length || s.drop.length || s.want.length) out.logins = true;
    }
    for (const j of jobs.values()) if (j.host === host && j.state === 'waiting' && !j.sent) {
      j.sent = true; j.seen = ctx.now();
      out.signIn = { id: j.id, vendor: j.vendor, name: j.name };
      break;
    }
    return out;
  },
};
