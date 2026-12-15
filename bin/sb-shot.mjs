#!/usr/bin/env node
// Take a picture of a web page or a local HTML file without opening a window: for agents to look at what
// they built. Runs a Chromium it finds on this Mac headless and muted, on a throwaway profile, never the
// user's own Chrome profile.
//
//   sb-shot <url | file.html> <out.png> [--size 1280x800] [--wait 1500] [--offline]
//
// --size   the window, in CSS pixels (a tall one for a long page)
// --wait   how long the page gets to settle, in milliseconds
// --offline  no network at all, not even localhost: what switchboard uses when it renders a file for a
//            sandboxed agent, so the picture can't be a way around the sandbox
//
// Exit 0 with the picture's path on stdout; 2 when there is no browser to use; 1 for anything else.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A Chromium to run, best first: one named in SB_CHROME, Playwright's own builds, then installed browsers. */
export function findBrowser(home = homedir(), env = process.env) {
  if (env.SB_CHROME && existsSync(env.SB_CHROME)) return env.SB_CHROME;
  const cache = [join(home, 'Library', 'Caches', 'ms-playwright'), join(home, '.cache', 'ms-playwright')].find((p) => existsSync(p)) ?? '';
  let dirs = [];
  try { dirs = readdirSync(cache).sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop())); } catch {}
  const inside = (dir, names) => {
    try {
      for (const sub of readdirSync(join(cache, dir))) for (const n of names) { const p = join(cache, dir, sub, n); if (existsSync(p)) return p; }
    } catch {}
    return null;
  };
  for (const d of dirs.filter((x) => x.startsWith('chromium-'))) {
    const p = inside(d, ['Chromium.app/Contents/MacOS/Chromium', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome']);
    if (p) return p;
  }
  for (const d of dirs.filter((x) => x.startsWith('chromium_headless_shell-'))) {
    const p = inside(d, ['chrome-headless-shell', 'headless_shell']);
    if (p) return p;
  }
  for (const p of [
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
  ]) if (existsSync(p)) return p;
  return null;
}

/** The address to open: a web address as it is, anything else as a file on this Mac. */
export function target(what, cwd = process.cwd()) {
  if (/^(https?|file):\/\//i.test(what)) return what;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(what)) return `http://${what}`;
  return pathToFileURL(resolve(cwd, what)).href;
}

/** The browser's flags. Always headless, muted and on the given throwaway profile. */
export function shotArgs(o) {
  const a = [
    '--headless=new', '--mute-audio', `--user-data-dir=${o.profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-sync', '--disable-background-networking', '--disable-component-update',
    '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${o.width},${o.height}`,
    `--virtual-time-budget=${o.wait}`, `--screenshot=${o.out}`,
  ];
  // No network: every address, localhost included, goes to a proxy that isn't there.
  if (o.offline) a.push('--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=<-loopback>', '--disable-quic');
  a.push(o.url);
  return a;
}

export function parseArgs(argv) {
  const o = { what: '', out: '', width: 1280, height: 800, wait: 1500, offline: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--offline') o.offline = true;
    else if (x === '--size') { const m = /^(\d{2,5})x(\d{2,5})$/.exec(argv[++i] ?? ''); if (!m) return null; o.width = Math.min(4000, Number(m[1])); o.height = Math.min(12000, Number(m[2])); }
    else if (x === '--wait') { const n = Number(argv[++i]); if (!(n >= 0)) return null; o.wait = Math.min(20000, Math.round(n)); }
    else if (x.startsWith('--')) return null;
    else rest.push(x);
  }
  if (rest.length !== 2) return null;
  [o.what, o.out] = rest;
  return o;
}

export function shoot(o, bin = findBrowser()) {
  return new Promise((done) => {
    if (!bin) return done({ code: 2, msg: 'no Chromium or Chrome found on this Mac (set SB_CHROME to one, or run `npx playwright install chromium`)' });
    const out = resolve(o.out);
    mkdirSync(dirname(out), { recursive: true });
    rmSync(out, { force: true });
    const profile = mkdtempSync(join(tmpdir(), 'sb-shot-'));
    const p = spawn(bin, shotArgs({ ...o, out, profile, url: target(o.what) }), { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 45000 + o.wait);
    const end = (r) => { clearTimeout(timer); try { rmSync(profile, { recursive: true, force: true }); } catch {} done(r); };
    p.on('error', (e) => end({ code: 1, msg: `couldn't start ${bin}: ${e.message}` }));
    p.on('close', (code) => {
      let size = 0;
      try { size = statSync(out).size; } catch {}
      if (size > 0) end({ code: 0, msg: out });
      else {
        const why = err.split('\n').filter((l) => l.trim() && !/unrecognized flag|Try --help/.test(l)).slice(-4).join('\n');
        end({ code: 1, msg: `no picture came out (the page didn't load, or the browser can't run here: exit ${code})${why ? `:\n${why}` : ''}` });
      }
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const o = parseArgs(process.argv.slice(2));
  if (!o) { console.error('usage: sb-shot <url | file.html> <out.png> [--size 1280x800] [--wait 1500] [--offline]'); process.exit(1); }
  const r = await shoot(o);
  (r.code === 0 ? console.log : console.error)(r.msg);
  process.exit(r.code);
}
