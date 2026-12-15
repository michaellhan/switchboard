// Antigravity's side of the mailbox. Runs as an Antigravity sidecar (bin/sb-mail-agy), which is what gives it
// agentapi: messages go in as agent messages, never as the user, and reach idle conversations too.
import { execFile } from 'node:child_process';
import { frame, putBack, take, waitingFor, type Mail } from './box.ts';

export const agentapi = (args: string[]) => new Promise<void>((resolve, reject) => {
  const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  execFile(exe || 'agentapi', [...(exe ? ['agentapi'] : []), ...args], { timeout: 30000 }, (e, out, err) => {
    const said = `${out}${err}`.trim();
    if (e || /"error"\s*:/.test(said)) reject(new Error(said.slice(0, 300) || String(e)));
    else resolve();
  });
});

export async function deliverAgy(send: (args: string[]) => Promise<void> = agentapi, log: (s: string) => void = console.log) {
  for (const to of waitingFor('agy')) {
    let ms: Mail[];
    while ((ms = take(to, 'agentapi', 8500)).length) {
      try { await send(['send-message', `--title=Message from ${ms[0].from.vendor === 'claude' ? 'Claude Code' : ms[0].from.vendor === 'codex' ? 'Codex' : 'Antigravity'}`, to.session, frame(ms)]); log(`${to.session}: ${ms.length} delivered`); }
      catch (e: any) { ms.forEach(putBack); log(`${to.session}: not delivered, left for its next turn (${e.message})`); break; }
    }
  }
}
