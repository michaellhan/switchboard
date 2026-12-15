// The far end of accessSpawn (src/access.ts): connects to the worker's socket, starts the agent it describes and
// relays its input, output and exit. When the worker goes away the agent is stopped, so nothing keeps the access.
import { spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const path = join(process.argv[2], 's');
const open = (which: string) => new Promise<Socket>((resolve, reject) => {
  const s = connect({ path, allowHalfOpen: true }, () => { s.write(which); resolve(s); });
  s.on('error', reject);
});

const [ctl, inp, out, err] = await Promise.all(['c', 'i', 'o', 'e'].map(open));
for (const s of [ctl, inp, out, err]) s.on('error', () => {});
const tell = (x: object) => new Promise<void>((resolve) => { ctl.write(JSON.stringify(x) + '\n', () => resolve()); });
let child: ReturnType<typeof spawn> | null = null;

createInterface({ input: ctl }).on('line', (line) => {
  const d = JSON.parse(line);
  if (d.kill) { child?.kill(d.kill); return; }
  if (!d.cmd || child) return;
  const p = child = spawn(d.cmd, d.args, { cwd: d.cwd, env: d.env, stdio: ['pipe', 'pipe', 'pipe'] });
  p.on('spawn', () => { tell({ started: true }); });
  p.on('error', async (e) => { await tell({ error: String(e) }); process.exit(1); });
  p.stdin!.on('error', () => {});
  inp.pipe(p.stdin!);
  p.stdout!.pipe(out);
  p.stderr!.pipe(err);
  p.on('close', async (code, signal) => { await tell({ exit: code, signal }); setTimeout(() => process.exit(0), 500); });
});
ctl.on('close', () => {
  if (!child || child.exitCode !== null) process.exit(0);
  child.kill('SIGTERM');
  setTimeout(() => { child?.kill('SIGKILL'); process.exit(0); }, 5000);
});
