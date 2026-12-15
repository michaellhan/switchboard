// Dictation's second half (src/dictate.ts): the apps and the dashboard turn speech into text themselves, and ask here to
// have misheard names and words put right before the text is sent.
//   GET  /api/dictate/names                      { names }            what the recogniser should expect
//   POST /api/dictate  { text, other?, before? }  { text, fixed }      the same text back when nothing could be done
// Only text comes here, never sound. It goes to the model that picks projects (config extra.repo_picker), as a typed
// request does. Nothing is stored.
import type { Ctx, Feature } from './index.ts';
import { Picker, type PickerSource } from '../picker.ts';
import { extras } from '../extra.ts';
import { SYSTEM, corrected, names, question } from '../dictate.ts';

const picker = new Picker();
const vocabulary = (ctx: Ctx) => names(ctx.routing().extra?.dictation?.names, [...new Set(ctx.tasks.workers().flatMap((w: any) => w.repos ?? []))].sort() as string[]);
const MAX = 8000; // characters; about ten minutes of talking
/** The month's budget for hosted models is used up (they share one, as in src/server.ts). */
const spentUp = (ctx: Ctx, cfg: any) => {
  const capped = Object.entries(extras(cfg)).filter(([, e]) => e.monthly_cap_usd != null);
  return capped.reduce((a, [id]) => a + ctx.store.spentThisMonth(ctx.now(), id), 0) >= Math.min(...capped.map(([, e]) => e.monthly_cap_usd!));
};

export const dictate: Feature = {
  name: 'dictate',
  async handle(ctx, req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/dictate/names') { ctx.send(res, 200, { names: vocabulary(ctx) }); return true; }
    if (req.method !== 'POST' || url.pathname !== '/api/dictate') return false;
    const b = await ctx.json(req), cfg = ctx.routing(), pc = cfg.extra?.repo_picker, own = cfg.extra?.dictation;
    const heard = { text: String(b.text ?? ''), other: String(b.other ?? ''), before: String(b.before ?? '').slice(-MAX), names: vocabulary(ctx) };
    if (!heard.text.trim()) { ctx.send(res, 400, { error: 'nothing was said' }); return true; }
    let text: string | null = null;
    // A longer one stays as it was heard: a model that writes that much back is slow, and may stop half way.
    const long = heard.text.length > MAX || heard.other.length > MAX * 1.5;
    // The text comes back word for word, so a longer one may take longer.
    const more = heard.text.length * 3;
    if (pc && own && !long && !spentUp(ctx, cfg)) {
      const chain: PickerSource[] = [pc, ...(Array.isArray(pc.fallback) ? pc.fallback : [])].map((c: PickerSource) => ({ ...c, max_tokens: own.max_tokens ?? 3000 }));
      try {
        const r = await picker.ask(chain, SYSTEM, question(heard), {
          sources: extras(cfg), patience: own.patience_ms + more, deadline: own.deadline_ms + more, log: (m) => console.error(m),
          spent: (source, usd) => { ctx.db.prepare('INSERT INTO spend (at, vendor, usd, note) VALUES (?,?,?,?)').run(ctx.now(), source, usd, 'dictation'); },
        });
        text = corrected(r.text, heard);
      } catch (e: any) { console.error(`dictation: ${e?.message ?? e}`); }
    }
    ctx.send(res, 200, { text: text ?? heard.text, fixed: text != null });
    return true;
  },
};
