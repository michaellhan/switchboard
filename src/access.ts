// Private data on a Mac: Messages, WhatsApp, Contacts, Mail, Safari and other apps' files, which macOS closes to every
// program without Full Disk Access. Agents run without it. A task that needs it asks the user (an Allow card, like any
// other step outside the sandbox), and then only that task's agent gets it, until the task ends.
//
// How: macOS goes by the program launchd started. The worker is node, which has no grant, and neither has any agent it
// starts. An agent that was allowed is started by a one-off launchd job running the Switchboard app instead
// (app/Switchboard/AgentJob.swift), with its input and output relayed over a socket in a private folder (access-run.ts).
// So one switch, Switchboard's in System Settings → Privacy & Security → Full Disk Access, covers every vendor's agent,
// and only in tasks that were allowed. While it is off nothing here opens anything; the user is told where it is.
import { EventEmitter } from 'node:events';
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isMac } from './machine.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(homedir(), '.switchboard', 'access');
const LABEL = 'local.switchboard-access.';

// --- what a request needs -----------------------------------------------------
// Careful on purpose, since a match puts a card in front of the user; an agent that runs into a closed file asks itself.
const PRIVATE: [RegExp, string][] = [
  [/\bmy i-?messages?\b|\bi-?message (?:data|chats?|history|messages|database|db)\b|\bchat\.db\b|Library\/Messages|\bmy (?:text messages|texts)\b/i, 'Messages'],
  [/\bmy whats ?app\b|\bwhats ?app (?:data|chats?|history|messages|database|db)\b/i, 'WhatsApp'],
  [/\bmy (?:mac(?:os)? |apple )?contacts\b|\bmacos contacts\b|\bmy address ?book\b/i, 'Contacts'],
  [/\bmy (?:apple mail|mail app|mail\.app)\b|Library\/Mail\b/i, 'Mail'],
  [/\bmy safari\b|\bsafari (?:history|bookmarks|reading list)\b|Library\/Safari/i, 'Safari'],
  [/\bmy (?:apple notes|notes app)\b|NoteStore/i, 'Notes'],
  [/\bmy (?:call history|voice ?mails?|voice memos)\b/i, 'calls and voice memos'],
  [/\bmy photos? library\b/i, 'Photos'],
  [/\bmy (?:downloads|desktop|documents) (?:folder|files)\b|~\/(?:Downloads|Desktop|Documents)\b/i, 'Desktop, Documents and Downloads'],
  [/\bfull disk access\b/i, 'files behind Full Disk Access'],
];
/** The private data a request names, in plain words; [] when it names none. */
export const wantsAccess = (text: string): string[] => PRIVATE.filter(([re]) => re.test(text)).map(([, name]) => name);

const NEEDS = /^[ \t>*`_-]*needs access:[*`_ \t]*(\S.{1,300}?)[*`_ \t]*$/gim;
/** What an agent asked for by ending its turn with "Needs access: …", or null. */
export const needsAccess = (text: string): string | null => [...text.matchAll(NEEDS)].at(-1)?.[1].trim() ?? null;
export const stripNeeds = (text: string) => text.replace(NEEDS, '').trim();

export const CLOSED_RULES = !isMac
  ? 'This is a server: the user\'s own files and private data (Messages, Contacts, Mail, Desktop, Downloads, other apps\' files) are on their Mac, not here. If the task needs them, say so and tell the user to ask for it "on my Mac".'
  : 'macOS keeps the user\'s private data on this Mac (Messages, WhatsApp, Contacts, Mail, Safari, other apps\' files) closed to you. If the task needs it, or something fails with "Operation not permitted" or "authorization denied", don\'t look for another way in and don\'t send the user to System Settings: end your turn with one line, "Needs access: <what, and what for>". The user is asked, and if they agree you carry on with it open.';
export const openRules = (what: string) => `The user opened private data on this Mac for this task (${what}). Read only what the task needs, and put none of it anywhere the task doesn't call for.`;
/** open; off: the Switchboard app's Full Disk Access switch is off; app: there is no Switchboard app here that can do it;
 *  server: this isn't a Mac, so the data isn't here. */
export type Access = 'open' | 'off' | 'app' | 'server';
export const howToOpen = (host: string, why: Access) => why === 'server'
  ? `${host} is a server: your private data is on your Mac, not there. Say "on my Mac" to run it there.`
  : why === 'app'
  ? `${host} can't open private data: the Switchboard app there is missing or too old. Install the current one in /Applications, then press Retry. Or say which other Mac to do it on.`
  : `${host} can't open private data yet: Full Disk Access is off there for Switchboard. On ${host}, open System Settings → Privacy & Security → Full Disk Access and turn on Switchboard (if it isn't listed, press + and pick it in Applications). Then press Retry. Or say which other Mac to do it on.`;

// --- running with it ------------------------------------------------------------
export interface Child extends EventEmitter { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill(signal?: string): boolean }

const gui = () => `gui/${process.getuid!()}`;
const launchctl = (...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => execFile('/bin/launchctl', args, { timeout: 15000, encoding: 'utf8' }, (e: any, out, err) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${out}${err}` })));
const xml = (s: string) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
const plist = (label: string, args: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${xml(label)}</string><key>RunAtLoad</key><true/>
<key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join('')}</array></dict></plist>
`;

/** What launchd starts. Tests put a stand-in here. */
export const opener = { app: '/Applications/Switchboard.app', bin: '/Applications/Switchboard.app/Contents/MacOS/Switchboard' };
/** An app from before --agent-job would open its window instead, so it isn't started. */
const understands = () => new Promise<boolean>((resolve) => {
  if (!existsSync(opener.bin)) return resolve(false);
  execFile('/usr/bin/plutil', ['-extract', 'SwitchboardAgentJobs', 'raw', join(opener.app, 'Contents', 'Info.plist')], { timeout: 5000, encoding: 'utf8' }, (e, out) => resolve(!e && out.trim() === 'true'));
});

/** A private folder and a launchd job that runs the app in it, without its window. end() removes both. */
async function job(args: (dir: string) => string[]) {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(DIR, 'r')); // 0700, like everything in it
  const label = LABEL + dir.split('/').pop();
  const file = join(dir, 'job.plist');
  return {
    dir,
    async start() {
      writeFileSync(file, plist(label, [opener.bin, '--agent-job', ...args(dir)]), { mode: 0o600 });
      const r = await launchctl('bootstrap', gui(), file);
      if (r.code !== 0) throw new Error(`launchctl couldn't start the job: ${r.out.trim().slice(0, 300)}`);
    },
    async end() { await launchctl('bootout', `${gui()}/${label}`); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** Whether an allowed agent could open private data on this Mac: the app tries a file only Full Disk Access opens, and
 *  reads nothing. Trying also puts Switchboard in the list in System Settings, switched off. */
export async function canAccess(): Promise<Access> {
  if (!isMac) return 'server';
  if (!await understands()) return 'app';
  const j = await job((dir) => ['check', join(dir, 'answer')]);
  try {
    await j.start();
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try { const s = readFileSync(join(j.dir, 'answer'), 'utf8').trim(); if (s) return s === 'yes' ? 'open' : 'off'; } catch {}
    }
    return 'off';
  } catch { return 'off'; } finally { await j.end(); }
}

/** child_process.spawn for an agent the user gave access to: the same streams, kill and events. */
export function accessSpawn(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv }): Child {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }) as Child;
  let ctl: Socket | null = null, over = false, early: string | null = null;
  let exit: { code: number | null; signal: string | null } | null = null;
  const open = new Set(['out', 'err']);
  let end = async () => {};
  const server = createServer({ allowHalfOpen: true });
  const finish = (error?: Error) => {
    if (over) return;
    over = true;
    clearTimeout(late);
    server.close();
    ctl?.destroy();
    end().catch(() => {});
    if (error) { child.emit('error', error); return; }
    // Let what was read last reach its listeners first, as a real child's "close" does.
    setImmediate(() => setImmediate(() => { child.emit('exit', exit!.code, exit!.signal); child.emit('close', exit!.code, exit!.signal); }));
  };
  const settle = () => { if (exit && !open.size) finish(); };
  const late = setTimeout(() => finish(new Error('the agent could not be started with access to private data')), 30000);
  child.kill = (signal = 'SIGTERM') => {
    if (over) return false;
    if (ctl) ctl.write(JSON.stringify({ kill: signal }) + '\n'); else early = signal;
    return true;
  };
  server.on('error', (e) => finish(e));
  server.on('connection', (s) => {
    s.on('error', () => {});
    // The first byte says which stream this is.
    s.once('readable', () => {
      const which = String(s.read(1) ?? '');
      if (which === 'i') child.stdin.pipe(s);
      else if (which === 'o' || which === 'e') {
        const name = which === 'o' ? 'out' : 'err', to = which === 'o' ? child.stdout : child.stderr;
        s.pipe(to);
        to.once('end', () => { open.delete(name); settle(); });
        s.once('close', () => setTimeout(() => { open.delete(name); settle(); }, 1000)); // nobody is reading that stream
      } else if (which === 'c') {
        ctl = s;
        s.write(JSON.stringify({ cmd, args, cwd: o.cwd, env: o.env ?? process.env }) + '\n');
        if (early) s.write(JSON.stringify({ kill: early }) + '\n');
        createInterface({ input: s }).on('line', (line) => {
          let d: any;
          try { d = JSON.parse(line); } catch { return; }
          if (d.started) clearTimeout(late);
          else if (d.error) finish(new Error(String(d.error)));
          else if ('exit' in d) { exit = { code: d.exit, signal: d.signal ?? null }; settle(); }
        });
        s.once('close', () => { if (!exit) { exit = { code: null, signal: 'SIGKILL' }; setTimeout(() => finish(), 1500); } });
      }
    });
  });
  job((dir) => ['run', process.execPath, '--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'access-run.ts'), dir]).then(async (j) => {
    end = j.end;
    if (over) return end();
    await new Promise<void>((resolve) => server.listen(join(j.dir, 's'), resolve));
    await j.start();
  }).catch((e) => finish(e));
  return child;
}

/** Jobs and folders a worker that was stopped mid-run left behind. The agents themselves end with the worker's socket. */
export function sweepAccess() {
  if (!isMac) return;
  try {
    const out = execFileSync('/bin/launchctl', ['list'], { encoding: 'utf8', timeout: 15000 });
    for (const m of out.matchAll(/local\.switchboard-access\.\S+/g)) execFile('/bin/launchctl', ['bootout', `${gui()}/${m[0]}`], () => {});
  } catch {}
  try { for (const d of readdirSync(DIR)) rmSync(join(DIR, d), { recursive: true, force: true }); } catch {}
}
