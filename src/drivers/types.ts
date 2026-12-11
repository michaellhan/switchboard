import type { Snapshot } from '../pace.ts';

export interface RunOpts {
  cwd: string;
  prompt: string;
  model: string;
  billing: 'subscription' | 'api';
  sessionId?: string | null;   // resume this session/thread
  readOnly?: boolean;          // reviewers: no edits, no commands with side effects
  schema?: object;             // structured final answer
  budgetUsd?: number;          // API billing only
  timeoutMs: number;
  signal?: AbortSignal;        // cancel from the phone
  onEvent: (kind: string, text: string) => void;
  approve: (summary: string, detail: string) => Promise<boolean>;
  onQuota?: (snaps: Snapshot[]) => void;
}

export interface RunResult {
  ok: boolean;
  rateLimited: boolean;
  text: string;
  structured?: any;
  sessionId: string | null;
  costUsd: number;
  error?: string;
}

export interface Driver {
  vendor: 'claude' | 'codex' | 'agy';
  run(o: RunOpts): Promise<RunResult>;
}

export const RATE_LIMIT_RE = /usage limit|rate.?limit|quota (exceeded|exhausted|reached)|too many requests|\b429\b|limit reached|out of (credits|usage)/i;

export function tryJson(s: string): any {
  if (!s) return undefined;
  try { return JSON.parse(s); } catch {}
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/) ?? s.match(/(\{[\s\S]*\})/);
  if (m) { try { return JSON.parse(m[1]); } catch {} }
  return undefined;
}
