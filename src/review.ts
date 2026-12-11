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
