// What makes a task a session: its permission mode, the connectors it may use, and the messages sent to it
// after it started (follow-ups, mid-run messages, side questions).
import { MACHINE } from './machine.ts';
import { stepList } from './steps.ts';

/** ask: sandboxed, anything outside asks the phone. auto: no questions, the agent's own reviewer decides.
 *  bypass: no sandbox and no questions. plan: read-only, ends with a plan. */
export type Mode = 'ask' | 'auto' | 'bypass' | 'plan';
export const MODES: Mode[] = ['ask', 'auto', 'bypass', 'plan'];
export const asMode = (x: unknown): Mode => (MODES.includes(x as Mode) ? (x as Mode) : 'ask');

/** queue: delivered when the agent can next take input, between two of its steps or at the end of its turn (or as
 *  a follow-up once the task has finished). now: cuts off what it is doing. side: answered apart, without touching the task. */
export type MessageKind = 'queue' | 'now' | 'side';
export const asKind = (x: unknown): MessageKind => (x === 'now' || x === 'side' ? x : 'queue');

// --- attachments -------------------------------------------------------------
/** A file the user sent with a prompt or a message. The bytes live with the daemon (GET /api/uploads/:id). */
export interface Att { id: number; name: string; mime: string; size: number }

// A "user" line in a task's log carries its attachments as a last line, so the log stays plain text.
const ATT_RE = /\n?<attachments>(\[.*\])<\/attachments>\s*$/;
export const withAtts = (text: string, atts: Att[]) => (atts.length ? `${text}\n<attachments>${JSON.stringify(atts.map(({ id, name, mime, size }) => ({ id, name, mime, size })))}</attachments>` : text);
export function splitAtts(text: string): { text: string; attachments: Att[] } {
  const m = ATT_RE.exec(text);
  if (!m) return { text, attachments: [] };
  try { const j = JSON.parse(m[1]); return { text: text.slice(0, m.index), attachments: Array.isArray(j) ? j : [] }; } catch { return { text, attachments: [] }; }
}

/** What the agent is told about files sent with a message: where they are on this Mac. */
export function attachNote(files: { path: string; mime: string }[]): string {
  if (!files.length) return '';
  return `The user attached ${files.length === 1 ? 'a file' : `${files.length} files`}, saved on this ${MACHINE} outside the project (read ${files.length === 1 ? 'it' : 'them'} with your file tools if you need to; copy one into the project only if the task calls for it):\n${files.map((f) => `- ${f.path} (${f.mime})`).join('\n')}`;
}

// --- connectors --------------------------------------------------------------
// Claude Code carries the user's claude.ai connectors (Gmail, Google Calendar, Google Drive, …) as MCP servers
// named "claude.ai <Name>". A task uses only the ones turned on for it; the rest are hidden from the agent.

/** Connected claude.ai connectors from `claude mcp list` output: "claude.ai Gmail: https://… - ✔ Connected". */
export function parseConnectors(out: string): string[] {
  const names = new Set<string>();
  for (const line of out.split('\n')) {
    const m = /^claude\.ai ([^:]+):.*Connected\s*$/.exec(line.trim());
    if (m && !/not connected|failed/i.test(line)) names.add(m[1].trim());
  }
  return [...names].sort();
}

/** The prefix Claude Code gives a connector's tools: "Google Calendar" → mcp__claude_ai_Google_Calendar. */
export const toolPrefix = (name: string) => `mcp__claude_ai_${name.replace(/[^A-Za-z0-9_-]/g, '_')}`;

// Tools that only read. These run without asking; every other connector tool (send, create, delete, share…)
// asks the phone in ask mode.
const READS: Record<string, string[]> = {
  'Gmail': ['search_threads', 'get_thread', 'get_message', 'list_drafts', 'get_draft', 'list_labels'],
  'Google Calendar': ['list_calendars', 'list_events', 'get_event', 'search_events', 'suggest_time'],
  'Google Drive': ['search_files', 'list_recent_files', 'read_file_content', 'get_file_metadata', 'get_file_permissions',
    'list_file_revisions', 'list_shared_drives', 'get_shared_drive_metadata'],
  'Google Docs': ['read_doc'],
  'Google Sheets': ['get_spreadsheet', 'get_values'],
  'Google Slides': ['read_presentation', 'read_slide_page', 'read_slide_page_thumbnail'],
  'Claude Docs': ['read', 'query', 'guide'],
};

/** Claude's tool rules for a run: connectors that are off are removed, reads of the ones that are on are allowed.
 *  With none on, Claude starts without connectors at all, also ones missing from the list. */
export function toolRules(on: string[], all: string[], mode: Mode): { allow: string[]; deny: string[]; connectors: boolean } {
  const deny = all.filter((c) => !on.includes(c)).map(toolPrefix);
  const allow = mode === 'bypass' ? [] : on.filter((c) => all.includes(c)).flatMap((c) => (READS[c] ?? []).map((t) => `${toolPrefix(c)}__${t}`));
  return { allow, deny, connectors: on.some((c) => all.includes(c)) };
}

const WANTS: [RegExp, string[]][] = [
  [/\b(gmail|my (e-?mails?|inbox|mail)|(unread|recent|latest) e-?mails?|e-?mail (me|him|her|them)\b|draft (an? )?e-?mail|reply to .{0,40}e-?mail)/i, ['Gmail']],
  [/\b(google calendar|gcal|my (calendar|schedule|meetings?|availability)|(on|to|in) (my|the) calendar|calendar (event|invite)s?|schedule (a|an|the) (meeting|call|event))/i, ['Google Calendar']],
  [/\b(google (drive|docs?|sheets?|slides)|my drive|gdrive|gdoc|in (my )?drive)\b/i, ['Google Drive', 'Google Docs', 'Google Sheets', 'Google Slides']],
];

/** Connectors a prompt plainly asks for. Careful on purpose: turning one on sends the task to Claude. */
export function detectTools(prompt: string, available: string[]): string[] {
  const out = new Set<string>();
  for (const [re, names] of WANTS) if (re.test(prompt)) for (const n of names) if (available.includes(n)) out.add(n);
  return [...out];
}

/** The composer's choice: "auto" (or nothing) detects, "none" or [] is none, a list is checked against what exists. */
export function pickTools(asked: unknown, prompt: string, available: string[]): string[] {
  if (Array.isArray(asked)) return asked.map(String).filter((x) => available.includes(x));
  if (asked === 'none') return [];
  return detectTools(prompt, available);
}

/** A line of a task's conversation. step: something the agent did, as logged. qa: a question of the agent's and the user's answer. */
export interface Said { who: 'user' | 'agent' | 'step' | 'qa'; text: string }

/** The conversation so far, for an agent that wasn't in it: the first prompt, then as many of the latest messages
 *  and answers as fit, with what the agent did in between. The steps have room of their own, so they never push out
 *  what was said. */
export function recapOf(prompt: string, talk: Said[], o: { prompt?: number; talk?: number; steps?: number } = {}): string {
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)} […]` : s);
  const kept: string[] = [];
  let room = o.talk ?? 14000, stepRoom = o.steps ?? 6000, said = 0;
  for (let i = talk.length - 1; i >= 0; i--) {
    const x = talk[i];
    if (x.who === 'step') {
      let from = i;
      while (from > 0 && talk[from - 1].who === 'step') from--;
      const list = stepList(talk.slice(from, i + 1).map((s) => s.text), stepRoom);
      if (list) { kept.unshift(`What the agent did:\n${list}`); stepRoom = Math.max(0, stepRoom - list.length); }
      i = from;
      continue;
    }
    const line = x.who === 'qa' ? `The agent asked the user:\n${cut(x.text, 4000)}` : `${x.who === 'user' ? 'User' : 'Agent'}: ${cut(x.text, 4000)}`;
    if (said++ && line.length > room) { kept.unshift('[… earlier messages left out …]'); break; }
    kept.unshift(line);
    room -= line.length;
  }
  return [`User: ${cut(prompt, o.prompt ?? 6000)}`, ...kept].join('\n\n');
}

/** The conversation, framed for the agent that takes it over. */
export const takeOver = (recap: string, next: string, why = '') => `You are taking over this conversation from another agent${why}. So far:\n\n<conversation>\n${recap}\n</conversation>\n\n${next}`;

/** What this run asks the agent, and the session it carries on in. First run: the task's prompt. A follow-up:
 *  what the user sent since, in the same session; if that session is on another Mac, vendor or account, with a recap
 *  (plan.recap: the whole conversation, from the daemon). */
export function opening(t: { prompt: string; attempts: number; sessionId: string | null; result: string | null }, plan: { followup?: string[]; sameSession?: boolean; recap?: string }): { ask: string; prompt: string; session: string | null } {
  const sent = (plan.followup ?? []).join('\n\n');
  const session = plan.sameSession === false ? null : t.sessionId;
  if (!(t.attempts > 0)) return { ask: [t.prompt, sent].filter(Boolean).join('\n\n'), prompt: [t.prompt, sent].filter(Boolean).join('\n\n'), session };
  if (!sent && !plan.recap) return { ask: t.prompt, prompt: t.prompt, session };
  if (session) return { ask: sent, prompt: sent, session };
  if (plan.recap) {
    const next = sent
      ? `Now the user says:\n${sent}\n\nIf that only asks for you, or for another account, do what they last asked for in the conversation. What the other agent couldn't do may work for you: check before you repeat its answer.`
      : 'Continue from where the other agent left off.';
    return { ask: sent || t.prompt, session: null, prompt: takeOver(plan.recap, next) };
  }
  const recap = `Earlier in this task the user asked:\n${t.prompt}${t.result ? `\n\nIt ended with:\n${t.result.slice(0, 3000)}` : ''}\n\nNow the user says:\n${sent}`;
  return { ask: sent, prompt: recap, session: null };
}

export const MODE_RULES: Record<Mode, string> = {
  ask: '',
  auto: '',
  bypass: 'You are running without a sandbox or approval prompts on the user\'s own ' + MACHINE + '. Stay on this task: touch nothing outside it that you were not asked to. Outside the project, send, post, delete or buy only what the request itself says to; if the task would take more, end your turn and ask.',
  plan: 'Plan mode: change nothing. Read what you need, then end with the full plan as your final message: the steps, the files each touches, and anything you would need decided. The user will read it and tell you to go ahead.',
};
