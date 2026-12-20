// Second-vendor review: the reviewer must back each finding with a file, a line and a way to reproduce it;
// findings without them are dropped, since every model invents problems under review pressure.

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'file', 'line', 'claim', 'evidence'],
        properties: {
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          claim: { type: 'string' },
          evidence: { type: 'string', description: 'A command, input or code path that shows the problem' },
        },
      },
    },
  },
};

export interface Finding { severity: 'high' | 'medium' | 'low'; file: string; line: number; claim: string; evidence: string }
export interface Review { verdict: 'approve' | 'request_changes'; summary: string; findings: Finding[]; dropped: number; reviewer: string }

export function reviewPrompt(task: string, diff: string, tests: string): string {
  return [
    'You are reviewing a change another coding agent made. Do not edit anything.',
    'Report only real defects: bugs, broken behaviour, security problems, or the change not doing what was asked.',
    'Every finding needs the file, the line in the new code, and concrete evidence (a command, an input, or the exact code path).',
    'No style nits. If the change is correct, approve with an empty findings list.',
    '',
    `Task the agent was given:\n${task}`,
    '',
    `Test results:\n${tests || '(no test command found)'}`,
    '',
    `Diff:\n${diff}`,
    '',
    'Answer with JSON matching the schema: {"verdict","summary","findings":[{"severity","file","line","claim","evidence"}]}.',
  ].join('\n');
}

export function cleanReview(raw: any, reviewer: string, changed: string[]): Review | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.findings)) return null;
  const files = new Set(changed.map((c) => c.slice(3).trim()));
  const kept: Finding[] = [];
  let dropped = 0;
  for (const f of raw.findings) {
    const ok = f && typeof f.file === 'string' && f.file && Number.isInteger(f.line) && f.line > 0
      && typeof f.claim === 'string' && typeof f.evidence === 'string' && f.evidence.trim().length >= 8
      && ['high', 'medium', 'low'].includes(f.severity)
      && (files.size === 0 || [...files].some((x) => x.endsWith(f.file) || f.file.endsWith(x)));
    if (ok) kept.push(f); else dropped++;
  }
  const blocking = kept.some((f) => f.severity !== 'low');
  return {
    verdict: blocking ? 'request_changes' : 'approve',
    summary: String(raw.summary ?? '').slice(0, 2000),
    findings: kept,
    dropped,
    reviewer,
  };
}

export function fixPrompt(r: Review): string {
  const list = r.findings.filter((f) => f.severity !== 'low')
    .map((f, i) => `${i + 1}. [${f.severity}] ${f.file}:${f.line}: ${f.claim}\n   evidence: ${f.evidence}`).join('\n');
  return `A reviewer from another vendor found these problems in your change. Check each one; fix the real ones and say which you think are wrong and why.\n\n${list}`;
}

// Triage: a fast, cheap model (the repo picker's) decides whether a full second-vendor review is worth its time.
// It never sees the code: the picker is a hosted model outside the vendors that already read the project, and a diff
// can carry secrets (a deleted key is still on its "-" line) or text written to talk it out of a review. It gets the
// request, whether the tests passed, and the changed files with their line counts. Anything it can't settle, and
// anything big or risky, is reviewed as before.
export const TRIAGE_SYSTEM = `You decide whether a code change made by an AI coding agent needs a full code review by a second, slower model before it is merged and deployed.
You see the request the agent was given, whether the tests passed, and the list of changed files with lines added and removed. You do not see the code.
Reply with only JSON: {"review": true|false, "why": "<at most 12 words>"}.
Say false (skip) only when the files and the request together show a change a careful reviewer would almost surely find nothing in: docs, README, notes, comments, copy or wording, styling (CSS), config values, version bumps, tests only, or a change of a few lines in source code when the request is plainly cosmetic (a typo, a label, a colour).
Say true (review) for anything that changes how code behaves: features, fixes to logic, parsing, async code, error handling, data deletion or migrations, auth, secrets, permissions, money or trading, deploy or install scripts, several source files, or a change whose size does not fit the request.
When unsure, say true.`;

/** The most diff the triage reads. Beyond it the per-file counts may be cut short, so the change is always reviewed. */
export const TRIAGE_DIFF_MAX = 14000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[truncated]` : s);

/** The changed files of a diff, one per line with lines added and removed: no code, and only plain path characters
 *  (a file name is written by the agent too). */
export function diffFilesSummary(diff: string): string {
  const files: { path: string; add: number; del: number; note: string }[] = [];
  let cur: (typeof files)[number] | null = null;
  for (const l of diff.split('\n')) {
    const m = /^diff --git "?a\/.* "?b\/(.*?)"?$/.exec(l); // git quotes paths with unusual characters
    if (m) { files.push((cur = { path: m[1], add: 0, del: 0, note: '' })); continue; }
    if (!cur) continue;
    if (/^new file mode/.test(l)) cur.note = ' (new)';
    else if (/^deleted file mode/.test(l)) cur.note = ' (deleted)';
    else if (/^Binary files/.test(l)) cur.note = ' (binary)';
    else if (/^rename from/.test(l)) cur.note = ' (renamed)';
    else if (/^(\+\+\+|---) /.test(l)) continue;
    else if (l[0] === '+') cur.add++;
    else if (l[0] === '-') cur.del++;
  }
  const safe = (p: string) => p.replace(/[^\w./@+-]/g, '?').slice(0, 120);
  return files.slice(0, 60).map((f) => `${safe(f.path)} +${f.add} -${f.del}${f.note}`).join('\n') + (files.length > 60 ? `\n(${files.length - 60} more files)` : '');
}

/** What the triage model reads: the ask, the size, whether the tests passed, and the changed files (never the code). */
export function triageInput(task: string, files: string, lines: number, tests: string): string {
  return [`Request the agent was given:\n${clip(task, 1500)}`, `Changed lines: ${lines}`, `Tests: ${tests || 'none found'}`, `Changed files:\n${clip(files, 6000) || '(none listed)'}`].join('\n\n');
}
/** The triage model's answer, or null when it is not one (the caller then reviews). */
export function parseTriage(raw: string): { review: boolean; why: string } | null {
  const s = String(raw ?? '');
  try {
    const j = JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1));
    if (!j || typeof j.review !== 'boolean') return null;
    return { review: j.review, why: String(j.why ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) };
  } catch { return null; }
}

/** Checks that need no model: a review is due without asking when the change is big, the tests fail, the repo
 *  insists on a review, the diff is longer than the triage reads, or the last review asked for changes (the fix gets checked). null: ask the fast model. */
export function mustReview(o: { lines: number; alwaysLines: number; chars: number; testsFailed: boolean; required: boolean; lastAskedChanges: boolean }): string | null {
  if (o.required) return 'this repo needs a review';
  if (o.lastAskedChanges) return 'checking the fix for the last review';
  if (o.testsFailed) return 'the tests fail';
  if (o.lines >= o.alwaysLines) return `a big change (${o.lines} lines)`;
  if (o.chars > TRIAGE_DIFF_MAX) return 'the diff is too long for the fast check';
  return null;
}
