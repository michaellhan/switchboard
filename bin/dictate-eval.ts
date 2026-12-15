// Measures what dictation comes to (src/dictate.ts): how many words are wrong in what each recogniser heard, and after
// the correction, over test/dictate-cases.json. want: what it should read as, where that differs from what was said.
//   node bin/dictate-eval.ts [--cases file] [--model <a model of the picker's source>] [--body '{...}'] [--quiet]
// Costs a fraction of a cent on the picker's source (needs its key: run it on the mini); not written to the ledger.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Picker } from '../src/picker.ts';
import { extras } from '../src/extra.ts';
import { SYSTEM, corrected, question, wrong } from '../src/dictate.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k: string, d = '') => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const cfg = JSON.parse(readFileSync(join(ROOT, 'config/routing.json'), 'utf8')), pc = cfg.extra.repo_picker;
interface Case { said: string; want?: string; a: string; b?: string; w?: string }
const { names, cases } = JSON.parse(readFileSync(arg('cases', join(ROOT, 'test/dictate-cases.json')), 'utf8')) as { names: string[]; cases: Case[] };
const source = { ...pc, model: arg('model', pc.model), max_tokens: 3000, body: arg('body') ? JSON.parse(arg('body')) : pc.body };
const picker = new Picker(), took: number[] = [], sum = { a: 0, b: 0, w: 0, fixed: 0 };
let of = 0, usd = 0, unused = 0;
for (const c of cases) {
  const h = { text: c.a, other: c.b, names }, want = c.want ?? c.said, t0 = Date.now();
  let out: string | null = null, raw = '';
  try {
    raw = (await picker.ask([source], SYSTEM, question(h), { sources: extras(cfg), deadline: 20_000, spent: (_s, u) => { usd += u; } })).text;
    out = corrected(raw, h);
  } catch (e: any) { raw = `(${e.message})`; }
  took.push(Date.now() - t0);
  if (!out) unused++;
  const fixed = wrong(want, out ?? c.a);
  sum.a += wrong(c.said, c.a); sum.b += wrong(c.said, c.b ?? c.a); sum.w += wrong(c.said, c.w ?? c.a); sum.fixed += fixed;
  of += c.said.split(/\s+/).length;
  if ((fixed || c.want) && !process.argv.includes('--quiet')) {
    console.log(`${fixed} wrong\n  want   ${want}\n  A      ${c.a}\n  B      ${c.b ?? ''}${c.w ? `\n  W      ${c.w}` : ''}\n  fixed  ${out ?? `(not used) ${raw}`}`);
  }
}
const pct = (x: number) => `${((x / of) * 100).toFixed(1)}%`;
took.sort((x, y) => x - y);
console.log(`${cases.length} dictations, ${of} words. Wrong: A ${pct(sum.a)}, B ${pct(sum.b)}${cases.some((c) => c.w) ? `, Whisper ${pct(sum.w)}` : ''}, corrected ${pct(sum.fixed)}. Not used: ${unused}. Took ${took[took.length >> 1]} ms (slowest ${took.at(-1)}). $${usd.toFixed(4)}`);
