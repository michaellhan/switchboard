// The messaging tools on the brain MCP server, and the same three as a command (bin/sb-mail).
import { addr, AGY_BRIDGE, frame, parseAddr, poke, send, sentBy, take, VENDOR_NAME, VENDORS, waiterName, waiting, type Addr, type Vendor } from './box.ts';
import { claudeByPid, format, resolve, sessions, type Session } from './sessions.ts';

export interface Caller { client?: string; meta?: any } // clientInfo.name of the MCP client, and a call's _meta

const FROM = { type: 'string', description: 'Only if the tool says it cannot tell which session this is: your own address, e.g. agy:<your conversation id> or codex:<your thread id>' };
// Sending leaves a file on this Mac for the other agent: it changes nothing that exists and reaches nobody outside.
const ADDS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const MAIL_TOOLS = [
  {
    name: 'list_sessions',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description: "List the user's coding agent sessions on this Mac that can be messaged: open Claude Code sessions, and Codex and Antigravity sessions active in the last day. Gives each one's address, project, title and whether it is busy.",
    inputSchema: { type: 'object', properties: { vendor: { type: 'string', enum: VENDORS }, since_hours: { type: 'number', description: 'How far back for Codex and Antigravity. Default 24.' }, from: FROM } },
  },
  {
    name: 'send_message',
    annotations: ADDS,
    description: "Send a message to another coding agent session on this Mac, from any vendor to any vendor (Claude Code, Codex, Antigravity). The other agent sees it as a message from you, not from the user, and it cannot approve anything for the user. Use it when the user asks you to tell, ask or hand something to another session, or when your work changes what that session is building on. Say what it needs to know in full: it cannot see this conversation. Never send passwords, keys or tokens.",
    inputSchema: {
      type: 'object',
      properties: { to: { type: 'string', description: 'Address from list_sessions (claude:<id>, codex:<id>, agy:<id>), or words from the session title' }, message: { type: 'string', description: 'Up to 8000 characters. For more, write a file and send its path.' }, from: FROM },
      required: ['to', 'message'],
    },
  },
  {
    name: 'check_messages',
    annotations: ADDS,
    description: 'Read messages other agent sessions sent to this one, and see whether the ones this session sent have arrived. Messages usually arrive by themselves; use this to wait for an answer (wait_seconds) or when you expect one.',
    inputSchema: { type: 'object', properties: { wait_seconds: { type: 'number', description: 'Wait up to this long for a message. Max 50.' }, from: FROM } },
  },
];

/** Which session is asking. The vendor's own word comes first; what the agent says about itself only fills a gap. */
export function whoami(c: Caller, said?: string, env = process.env, ppid = process.ppid): Addr | null {
  const client = (c.client ?? '').toLowerCase();
  const m = c.meta ?? {};
  const turn = m['x-codex-turn-metadata'];
  const thread = m.threadId ?? (typeof turn === 'object' ? turn?.thread_id : undefined);
  const id = (v: Vendor, s: any) => parseAddr(`${v}:${s}`);
  if (client.includes('codex') || thread) return (thread && id('codex', thread)) || (parseAddr(said ?? '')?.vendor === 'codex' ? parseAddr(said!) : null);
  if (client.includes('claude')) return claudeByPid(ppid) ?? (env.CLAUDE_CODE_SESSION_ID ? id('claude', env.CLAUDE_CODE_SESSION_ID) : null);
  const conv = m.conversationId ?? m.conversation_id ?? m['antigravity/conversationId'] ?? env.ANTIGRAVITY_CONVERSATION_ID;
  if (conv) return id('agy', conv);
  const s = parseAddr(said ?? '');
  return s && !(client && s.vendor === 'claude') ? s : null;
}

const WHO = 'I cannot tell which session this is. Call again with from set to your own address: agy:<your conversation id> in Antigravity ($ANTIGRAVITY_CONVERSATION_ID in its shell), codex:<your thread id> in Codex ($CODEX_THREAD_ID).';

/** What will happen to a message just sent, in words for the sender. */
export function outlook(to: Session, poked: boolean): string {
  if (to.vendor === 'claude') return poked ? 'It was idle and has been woken to read it.' : to.state === 'busy' ? 'It is working and gets it after its current step.' : 'It gets it at the start of its next turn.';
  if (to.vendor === 'agy') return poked ? 'Antigravity is handing it over now.' : 'It gets it at its next step, or at the start of its next turn if it is idle.';
  return 'It gets it at its next step, or at the start of its next turn if it is idle.';
}

export async function callMail(name: string, a: any, c: Caller): Promise<string> {
  const me = whoami(c, a.from);
  if (name === 'list_sessions') {
    const ss = sessions({ vendor: a.vendor, hours: a.since_hours });
    return ss.length ? format(ss, me) : 'No sessions.';
  }
  if (!me) throw new Error(WHO);
  if (name === 'send_message') {
    const to = resolve(String(a.to ?? ''), me);
    const mine = sessions({ vendor: me.vendor, hours: 24 * 30 }).find((s) => s.session === me.session);
    const m = send({ ...me, title: mine?.title, project: mine?.project }, to, a.message);
    const poked = poke(to.vendor === 'agy' ? AGY_BRIDGE : waiterName(to));
    return `Sent to ${addr(to)} (${VENDOR_NAME[to.vendor]}, "${to.title || 'untitled'}"). ${outlook(to, poked)} An answer arrives here by itself; check_messages with wait_seconds waits for one. Message id ${m.id}.`;
  }
  if (name === 'check_messages') {
    const until = Date.now() + Math.min(50, Math.max(0, Number(a.wait_seconds) || 0)) * 1000;
    while (!waiting(me) && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
    const got = take(me, 'check_messages', 30000);
    const sent = sentBy(me, 5).map((m) => `to ${addr(m.to)}: ${m.delivered ? `delivered ${new Date(m.delivered.at * 1000).toISOString()}` : m.expired ? 'never read (expired after 7 days)' : 'not read yet'} — "${m.text.replace(/\s+/g, ' ').slice(0, 80)}"`);
    return `${got.length ? frame(got) : 'No new messages.'}${sent.length ? `\n\nSent by this session lately:\n${sent.join('\n')}` : ''}`;
  }
  throw new Error(`unknown tool ${name}`);
}
