// What a worker does differently on a Mac and on a Linux server (bin/server-setup): reading free memory, shrinking
// pictures, and checking that the agents' sandbox works.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cpus, loadavg } from 'node:os';

export const isMac = process.platform === 'darwin';
/** What to call this machine when talking to an agent or the user. */
export const MACHINE = isMac ? 'Mac' : 'server';

/** Free memory in percent, from /proc/meminfo; what the kernel could hand out, caches included. */
export function meminfoFree(text: string): number {
  const kb = (k: string) => Number(text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? NaN);
  const pct = Math.round((100 * kb('MemAvailable')) / kb('MemTotal'));
  return Number.isFinite(pct) ? pct : 50;
}

export function freeMemPct(): number {
  try {
    if (!isMac) return meminfoFree(readFileSync('/proc/meminfo', 'utf8'));
    const m = execFileSync('memory_pressure', [], { encoding: 'utf8', timeout: 5000 }).match(/free percentage:\s*(\d+)%/);
    return m ? Number(m[1]) : 50;
  } catch { return 50; }
}

/** Cores in use by normal-priority processes, from `ps -axo pcpu=,nice=`. */
export function normalCores(ps: string): number {
  let pct = 0;
  for (const line of ps.split('\n')) {
    const [cpu, nice] = line.trim().split(/\s+/).map(Number);
    if (Number.isFinite(cpu) && nice <= 0) pct += cpu;
  }
  return pct / 100;
}

/** How busy the CPU is, per core. On a Mac only normal-priority work counts: the long jobs there run niced (`heavy`)
 *  and give way to a task, while the load average counts every one of their threads and would keep tasks waiting for
 *  hours. ps on Linux reports a process's average since it started, so there it is the load average. */
export function cpuLoad(): number {
  const cores = cpus().length;
  if (isMac) {
    try { return normalCores(execFileSync('/bin/ps', ['-axo', 'pcpu=,nice='], { encoding: 'utf8', timeout: 5000 })) / cores; } catch { /* the load average, then */ }
  }
  return loadavg()[0] / cores;
}

/** The command that saves a picture again as a JPEG no larger than 2000 px: sips on a Mac, ImageMagick elsewhere. */
export const jpegCommand = (from: string, to: string, mac = isMac): [string, string[]] => mac
  ? ['/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '2000', from, '--out', to]]
  : ['convert', [`${from}[0]`, '-auto-orient', '-resize', '2000x2000>', '-quality', '80', `jpeg:${to}`]];

/** Save a picture as a JPEG; whether it worked. */
export function toJpeg(from: string, to: string): Promise<boolean> {
  const [cmd, args] = jpegCommand(from, to);
  return new Promise((resolve) => execFile(cmd, args, { timeout: 60000 }, () => resolve(existsSync(to))));
}

/** Whether agents can be sandboxed here. macOS has its own sandbox; on Linux both Claude Code and Codex need bubblewrap,
 *  which Ubuntu blocks until an AppArmor profile allows it. Claude Code makes a second user namespace inside, so that is
 *  tried too: Ubuntu's own profile for bubblewrap (bwrap-userns-restrict) lets Codex through and stops Claude Code. */
export function sandboxWorks(): boolean {
  if (isMac) return true;
  try { execFileSync('bwrap', ['--ro-bind', '/', '/', '--unshare-all', '--dev', '/dev', '--proc', '/proc', 'unshare', '-Ur', 'true'], { timeout: 10000, stdio: 'ignore' }); return true; } catch { return false; }
}
