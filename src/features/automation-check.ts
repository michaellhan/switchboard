// The worker's side of a watcher's command check: the daemon hands a check over in the heartbeat reply, the
// worker runs the command in the project's own checkout and posts how it ended. Low priority (nice), with a
// time limit, one at a time, and never beside a task in the same project: a check that is running when such a
// task starts is stopped and reported as not run.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface Check { id: number; token: string; repo: string; command: string; timeoutSec: number }
export interface CheckResult { token: string; host: string; command?: string; code?: number; out?: string; timedOut?: boolean; skipped?: string }

export function checkRunner(o: {
  host: string;
  /** ~/projects */
  projects: string;
  /** Send a result to the daemon. */
  post(path: string, body: CheckResult): Promise<unknown>;
  /** The project's own test command, when the watcher names none. */
  testCommand(dir: string, repo: string): string | null;
  /** How long a stopped command gets before it is killed outright (ms). */
  killAfterMs?: number;
}) {
  const tasks = new Map<string, number>(); // repo → tasks at work in it
  let current: { check: Check; child: ChildProcess; why: string } | null = null;

  // The command runs in a process group of its own so that everything it started stops with it.
  const stop = (child: ChildProcess, signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal); } catch { try { child.kill(signal); } catch {} } };
  const onExit = () => { if (current) stop(current.child, 'SIGKILL'); };
  const onTerm = () => { onExit(); process.kill(process.pid, 'SIGTERM'); };

  const report = (c: Check, r: Omit<CheckResult, 'token' | 'host'>) =>
    o.post(`/api/automations/checks/${c.id}/result`, { token: c.token, host: o.host, ...r }).catch((e: any) => console.error(`check ${c.id}: ${e?.message ?? e}`));

  /** Run one check and report it. Resolves when the report is sent. */
  async function run(c: Check): Promise<void> {
    if (current) return void await report(c, { skipped: 'another check was running on this Mac' });
    if (tasks.get(c.repo)) return void await report(c, { skipped: 'a task is at work in this project' });
    const dir = join(o.projects, c.repo);
    if (!/^[\w.-]+(\/[\w.-]+)?$/.test(c.repo) || c.repo.includes('..') || !existsSync(dir)) return void await report(c, { skipped: `${c.repo} is not on this Mac` });
    const command = c.command || o.testCommand(dir, c.repo);
    if (!command) return void await report(c, { skipped: 'no test command is known for this project: give the watcher a command' });

    const child = spawn('/usr/bin/nice', ['-n', '10', '/bin/bash', '-lc', command], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const mine = current = { check: c, child, why: '' };
    process.once('exit', onExit);
    process.once('SIGTERM', onTerm);
    let out = '', timedOut = false;
    const keep = (d: Buffer) => { out = (out + d).slice(-20000); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    let hard: NodeJS.Timeout | null = null;
    const end = () => { stop(child, 'SIGTERM'); hard ??= setTimeout(() => stop(child, 'SIGKILL'), o.killAfterMs ?? 5000); };
    (mine as any).end = end;
    const limit = setTimeout(() => { timedOut = true; end(); }, Math.max(1, c.timeoutSec) * 1000);
    const code = await new Promise<number>((resolve) => {
      child.on('error', (e) => { out += `\n${e.message}`; resolve(127); });
      child.on('close', (n) => resolve(n ?? 1));
    });
    clearTimeout(limit);
    if (hard) clearTimeout(hard);
    process.removeListener('exit', onExit);
    process.removeListener('SIGTERM', onTerm);
    current = null;
    if (mine.why) await report(c, { skipped: mine.why });
    else await report(c, { command, code: timedOut && code === 0 ? 1 : code, out: out.slice(-4000), timedOut });
  }

  return {
    run,
    /** A task started in a project: no check runs there until `done` settles, and one that is running stops. */
    task(repo: string, done: Promise<unknown>) {
      if (!repo) return;
      tasks.set(repo, (tasks.get(repo) ?? 0) + 1);
      const over = () => { const n = (tasks.get(repo) ?? 1) - 1; if (n > 0) tasks.set(repo, n); else tasks.delete(repo); };
      done.then(over, over);
      if (current && current.check.repo === repo && !current.why) { current.why = 'a task started in this project while the check was running'; (current as any).end(); }
    },
    /** The check that is running, if any. */
    running: () => current?.check ?? null,
  };
}
