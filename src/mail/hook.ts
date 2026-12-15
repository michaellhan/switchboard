// Hands waiting messages to the session a hook fires in. bin/sb-mail-hook starts this only when something waits.
// What each vendor accepts: code.claude.com/docs/en/hooks, learn.chatgpt.com/docs/hooks, Antigravity's
// agy-customizations/docs/hooks.md.
import { frame, take, waiting, type Addr, type Mail, type Vendor } from './box.ts';

const ROOM = 8500; // characters of message text per hook answer (the vendors cut at 10,000)

/** The session a hook's input belongs to; null inside a subagent, whose parent should get the message instead. */
export function hookSession(vendor: Vendor, d: any): Addr | null {
  if (d?.agent_id || d?.agentId) return null;
  const session = String(d?.session_id ?? d?.conversationId ?? '');
  return /^[A-Za-z0-9-]{4,80}$/.test(session) ? { vendor, session } : null;
}

/** The hook's answer with the messages in it. */
export function hookAnswer(vendor: Vendor, event: string, ms: Mail[]): any {
  if (!ms.length) return {};
  const text = frame(ms);
  if (vendor === 'agy') return event === 'Stop' ? { decision: 'continue', reason: text } : { injectSteps: [{ systemMessage: { systemMessage: text } }] };
  if (event === 'Stop') return { decision: 'block', reason: text };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

export function runHook(vendor: Vendor, input: string): any {
  let d: any;
  try { d = JSON.parse(input); } catch { return {}; }
  const event = String(d.hook_event_name ?? d.hookEventName ?? '');
  const me = hookSession(vendor, d);
  if (!me || !event) return {};
  // A turn the user stopped, or that failed, stays stopped; the message waits for the next one.
  if (vendor === 'agy' && event === 'Stop' && d.terminationReason && d.terminationReason !== 'NO_TOOL_CALL') return {};
  return waiting(me) ? hookAnswer(vendor, event, take(me, `hook ${event}`, ROOM)) : {};
}
