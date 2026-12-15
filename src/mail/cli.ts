// sb-mail: messages between agent sessions, from a shell. The hooks and the Antigravity sidecar start it too.
//   sb-mail list [claude|codex|agy]
//   sb-mail send [--from codex:<id>] <to> <message...>      sb-mail check [--from ...] [--wait 30]
//   hook <vendor>   (hook JSON on stdin)  |  wake <session>  (Claude: exit 2 = wake up)  |  agy-deliver
import { readFileSync } from 'node:fs';
import { frame, take, VENDORS, type Vendor } from './box.ts';
import { runHook } from './hook.ts';
import { deliverAgy } from './agy.ts';
import { callMail } from './tools.ts';

const [cmd, ...rest] = process.argv.slice(2);
const opt = (n: string) => { const i = rest.indexOf(n); return i < 0 ? undefined : rest.splice(i, 2)[1]; };
// In an agent's shell its own variables say which session this is.
const from = opt('--from') ?? (process.env.CODEX_THREAD_ID ? `codex:${process.env.CODEX_THREAD_ID}` : process.env.ANTIGRAVITY_CONVERSATION_ID ? `agy:${process.env.ANTIGRAVITY_CONVERSATION_ID}` : process.env.CLAUDE_CODE_SESSION_ID ? `claude:${process.env.CLAUDE_CODE_SESSION_ID}` : undefined);

try {
  if (cmd === 'hook' && VENDORS.includes(rest[0] as Vendor)) {
    process.stdout.write(JSON.stringify(runHook(rest[0] as Vendor, readFileSync(0, 'utf8'))) + '\n');
  } else if (cmd === 'wake' && rest[0]) {
    const ms = take({ vendor: 'claude', session: rest[0] }, 'woken', 8500);
    if (ms.length) { process.stderr.write(frame(ms) + '\n'); process.exitCode = 2; }
  } else if (cmd === 'agy-deliver') await deliverAgy();
  else if (cmd === 'list') console.log(await callMail('list_sessions', { vendor: rest[0], from }, {}));
  else if (cmd === 'send' && rest.length >= 2) console.log(await callMail('send_message', { to: rest[0], message: rest.slice(1).join(' '), from }, {}));
  else if (cmd === 'check') { const wait_seconds = opt('--wait'); console.log(await callMail('check_messages', { wait_seconds, from }, {})); }
  else { console.error('usage: sb-mail list [claude|codex|agy] | send [--from vendor:id] <to> <message> | check [--wait seconds]'); process.exitCode = 2; }
} catch (e: any) {
  // A hook that fails must never get in the way of the session it runs in.
  if (cmd === 'hook') console.log('{}'); else { console.error(e.message); process.exitCode = 1; }
}
