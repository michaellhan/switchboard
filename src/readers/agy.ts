// Antigravity quota: the only source is the text report from `agy -p /usage` (format undocumented).
// The parser is deliberately loose and keeps the raw text so it can be tightened once real output is seen.
import { execFile } from 'node:child_process';
import type { Snapshot } from '../pace.ts';

export function parseUsage(text: string, now: number): Snapshot[] {
  const found = new Map<string, Snapshot>();
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const lower = line.toLowerCase();
    if (/(5[- ]?h|five[- ]hour|session)/.test(lower)) section = 'five_hour';
    else if (/(week|7[- ]?d|seven[- ]day)/.test(lower)) section = 'weekly';
    const m = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!m || !section) continue;
    let pct = parseFloat(m[1]);
    if (/(left|remaining|available)/.test(lower)) pct = 100 - pct;
    // Keep the most-used reading per window (several models may be listed).
    const prev = found.get(section);
    if (prev && prev.usedPct >= pct) continue;
    let resetsAt: number | null = null;
    const r = line.match(/reset[s]?\s*(?:in|at)?\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
    if (r && (r[1] || r[2] || r[3])) {
      resetsAt = now + (+(r[1] ?? 0)) * 86400 + (+(r[2] ?? 0)) * 3600 + (+(r[3] ?? 0)) * 60;
    }
    found.set(section, {
      vendor: 'agy', window: section, usedPct: pct, resetsAt,
      durationMins: section === 'five_hour' ? 300 : 10080, observedAt: now, source: 'agy-usage',
    });
  }
  return [...found.values()];
}

export function readAgyUsage(bin = 'agy'): Promise<{ text: string; snaps: Snapshot[] }> {
  return new Promise((resolve, reject) => {
    execFile(bin, ['-p', '/usage'], { timeout: 60000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      const text = `${stdout}${stderr ? `\n${stderr}` : ''}`;
      // agy can soft-fail with exit 0, so an empty parse is reported, not trusted.
      if (err && !stdout) return reject(new Error(`agy /usage failed: ${err.message}`));
      resolve({ text, snaps: parseUsage(text, Math.floor(Date.now() / 1000)) });
    });
  });
}
