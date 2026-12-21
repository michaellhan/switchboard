import type { Snapshot } from '../pace.ts';
import type { Mode } from '../session.ts';
import type { Question, Answer } from '../control.ts';

export interface RunOpts {
  cwd: string;
  prompt: string;
  model: string;
  effort?: string | null;      // reasoning effort (low, medium, high, max); nothing = the vendor's default
  billing: 'subscription' | 'api';
  account?: string | null;     // which of the vendor's logins to run as (src/accounts.ts); nothing = the main one
  sessionId?: string | null;   // resume this session/thread
  readOnly?: boolean;          // reviewers: no edits, no commands with side effects
  mode?: Mode;                 // permission mode for this turn (default ask); readOnly wins
  fork?: boolean;              // resume sessionId as a copy, leaving the original untouched (side chats)
  tools?: { allow: string[]; deny: string[]; connectors?: boolean }; // Claude tool rules: connector reads to allow, connectors to hide, whether any is on
  addDirs?: string[];          // more folders the agent may read (Claude)
  files?: SentFile[];          // files the user attached to this prompt; images are shown to the model, the rest are named in the prompt
  onControl?: (c: Control) => void; // called when the turn can take a message while it runs
  /** The agent finished a step and can take input before its next one: waiting messages are steered in now. Claude
   *  waits for this to resolve; Codex carries on and reads them at its next opening. */
  onOpening?: () => Promise<void>;
  schema?: object;             // structured final answer
  budgetUsd?: number;          // API billing only
  timeoutMs: number;
  signal?: AbortSignal;        // cancel from the phone
  onEvent: (kind: string, text: string) => void;
  /** The message being written, whole so far, or the reasoning in progress ('' once that reasoning ended). Drivers that can't stream never call it. */
  onPartial?: (kind: 'text' | 'thinking', text: string) => void;
  writeDirs?: string[];        // folders outside cwd the agent may also write to (the task's outbox)
  access?: boolean;            // the user opened private data on this Mac to this run (src/access.ts)
  approve: (summary: string, detail: string) => Promise<boolean>;
  /** The agent asks the user something. Resolves with the answers, or with a note for the agent when nobody
   *  answered. Left out for runs that have no user to ask (reviews, side chats). */
  ask?: (questions: Question[]) => Promise<Asked>;
  onQuota?: (snaps: Snapshot[]) => void;
}

export type Asked = { answers: Answer[] } | { note: string };
/** What an agent is told when it asks where nobody can answer. */
export const NO_ONE = 'Nobody can answer a question here. Use your best judgement and say what you assumed.';

/** Ways to reach a turn while it runs. steer resolves false if the message could not be delivered. */
export interface Control { steer(text: string, files?: SentFile[]): Promise<boolean> }

/** A user's attachment, saved on this Mac. */
export interface SentFile { path: string; name: string; mime: string }
/** Image types every vendor's model takes as they are. */
export const SHOWN = /^image\/(png|jpeg|gif|webp)$/;

export interface RunResult {
  ok: boolean;
  rateLimited: boolean;
  text: string;
  structured?: any;
  sessionId: string | null;
  costUsd: number;
  paidUsd?: number;            // an extra model's cost, already written to the spend ledger
  tokens?: { in: number; out: number }; // fresh input (not cache reads) and output
  error?: string;
}

export interface Driver {
  vendor: string;
  run(o: RunOpts): Promise<RunResult>;
}

// Claude Code now says "You've hit your weekly limit · resets 3pm", "…your 5-hour limit…" or "…your monthly spend limit…".
// Only those quota words count: "hit the context window limit" is no limit another account would lift.
export const RATE_LIMIT_RE = /usage limit|rate.?limit|quota (exceeded|exhausted|reached)|too many requests|\b429\b|limit reached|out of (credits|usage)|hit your (?:(?:weekly|daily|monthly|session|\d+-hour) )?(?:(?:opus|sonnet|fable|haiku|spend|usage) )?limit\b/i;

/** When a limit lifts, from Claude Code's "… limit · resets 1:10am (UTC)" (unix seconds), or null when the message
 *  names no time this can read. The time is in the zone it names (UTC, or the one this machine is in), and is the
 *  next such time from now. */
export function resetsAtFrom(text: string, now: number, zone = Intl.DateTimeFormat().resolvedOptions().timeZone): number | null {
  const m = /\bresets (?:at )?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\b(?:\s*\(([\w/+-]+)\))?/i.exec(text);
  if (!m) return null;
  const tz = m[4] ?? zone;
  if (tz !== 'UTC' && tz !== zone) return null;
  const h = (Number(m[1]) % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0), min = Number(m[2] ?? 0);
  if (Number(m[1]) > 12 || min > 59) return null;
  const d = new Date(now * 1000);
  const at = tz === 'UTC'
    ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, min) / 1000
    : new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min).getTime() / 1000;
  return at > now ? at : at + 86400;
}

export function tryJson(s: string): any {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch {}
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/) ?? s.match(/(\{[\s\S]*\})/);
  if (m) { try { return JSON.parse(m[1]); } catch {} }
  return undefined;
}
