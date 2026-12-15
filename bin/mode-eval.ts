// Measures when auto mode becomes bypass (src/mode.ts) against test/mode-cases.json, with the daemon's own model.
//   node bin/mode-eval.ts [--runs 1]     needs the picker's API key on this Mac; costs a fraction of a cent
// A wrong "bypass" takes the sandbox away from a task that didn't need it, so those count for more than a miss.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extras } from '../src/extra.ts';
import { Judge } from '../src/mode.ts';
import { Picker } from '../src/picker.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--runs'), runs = at > 0 ? Number(process.argv[at + 1]) : 1;
const cfg = JSON.parse(readFileSync(join(ROOT, 'config/routing.json'), 'utf8')), pc = cfg.extra.repo_picker;
const cases: { prompt: string; bypass: boolean }[] = JSON.parse(readFileSync(join(ROOT, 'test/mode-cases.json'), 'utf8'));
let usd = 0, asked = 0, wrong = 0, missed = 0;
const took: number[] = [];
for (let n = 0; n < runs; n++) {
  const picker = new Picker();
  const judge = new Judge((system, user) => { asked++; return picker.ask([pc, ...pc.fallback], system, user, { sources: extras(cfg), patience: pc.patience_ms, deadline: pc.deadline_ms, spent: (_, u) => { usd += u; } }); });
  judge.about = () => cfg.extra.mode_judge.about;
  judge.onError = (m) => console.error(m);
  judge.wait = 15000;
  for (const c of cases) {
    const before = asked, t0 = performance.now(), got = await judge.pick(c.prompt);
    if (asked > before) took.push(performance.now() - t0);
    if ((got.mode === 'bypass') === c.bypass) continue;
    if (c.bypass) missed++; else wrong++;
    console.log(`${c.bypass ? 'missed' : 'WRONG '}  ${c.prompt.slice(0, 110)}${got.why ? `  → ${got.why}` : ''}`);
  }
}
took.sort((a, b) => a - b);
const q = (p: number) => Math.round(took[Math.min(took.length - 1, Math.floor(took.length * p))] ?? 0);
console.log(`${cases.length * runs} requests: ${wrong} wrongly bypass, ${missed} missed. Asked the model ${asked} times: median ${q(0.5)} ms, 9 in 10 under ${q(0.9)} ms, $${usd.toFixed(4)}`);
