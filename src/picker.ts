// Asking the picker model, fast: someone is looking at "which project" while it answers. The sources are asked in
// order, but nobody waits out a slow one: when the first hasn't answered after `patience`, the next is asked as well,
// and the first readable answer wins. A source that refuses or fails hands over at once and is left alone for a while.
import { type ExtraCfg, readKey } from './extra.ts';

export interface PickerSource { source: string; model: string; usd_per_mtok?: [number, number]; max_tokens?: number; body?: Record<string, unknown> }
export interface PickerOpts {
  sources: Record<string, ExtraCfg>;
  spent: (source: string, usd: number) => void;
  log?: (msg: string) => void;
  patience?: number;   // ms before the next source is asked too
  deadline?: number;   // ms before giving up on all of them
  fetchFn?: typeof fetch; key?: (e: ExtraCfg) => string; now?: () => number;
}
const readable = (s: string) => { try { return typeof JSON.parse(s.slice(s.indexOf('{'), s.lastIndexOf('}') + 1)) === 'object'; } catch { return false; } };

export class Picker {
  /** Sources left alone for now, by source (no credit, a bad key) or source and model (anything else). */
  private down = new Map<string, { until: number; why: string }>();

  async ask(chain: PickerSource[], system: string, user: string, o: PickerOpts): Promise<{ text: string; by: string }> {
    const now = o.now ?? Date.now, log = o.log ?? (() => {}), f = o.fetchFn ?? fetch;
    const errors: string[] = [];
    const ready: { c: PickerSource; e: ExtraCfg; key: string }[] = [];
    for (const c of chain) {
      const e = o.sources[c.source];
      if (!e) { errors.push(`${c.source}: not configured`); continue; }
      const d = [this.down.get(c.source), this.down.get(`${c.source}/${c.model}`)].find((x) => x && x.until > now());
      if (d) { errors.push(`${e.name}: ${d.why}`); continue; }
      const key = (o.key ?? readKey)(e);
      if (e.key_file && !key) { errors.push(`${e.name}: no API key`); continue; }
      ready.push({ c, e, key });
    }
    if (!ready.length) throw new Error(errors.join('; ') || 'no repo picker configured');

    const stop = new AbortController();
    const one = async ({ c, e, key }: (typeof ready)[number]): Promise<{ text: string; by: string }> => {
      const rest = (id: string, ms: number, why: string) => {
        if (!((this.down.get(id)?.until ?? 0) > now())) log(`repo picker: ${e.name} ${c.model} ${why}; using the next source`);
        this.down.set(id, { until: now() + ms, why });
      };
      let r: Response, j: any;
      try {
        r = await f(`${e.base_url.replace(/\/$/, '')}/chat/completions`, {
          method: 'POST', signal: stop.signal,
          headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
          body: JSON.stringify({ model: c.model, temperature: 0, max_tokens: c.max_tokens ?? 4000, ...c.body, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
        });
        if (!r.ok) {
          const account = [401, 402, 403].includes(r.status), why = r.status === 402 ? 'out of credit' : `answered ${r.status}`;
          rest(account ? c.source : `${c.source}/${c.model}`, account ? 600_000 : 60_000, why);
          throw new Error(why);
        }
        j = await r.json();
      } catch (err: any) {
        if (!stop.signal.aborted && !r!) rest(`${c.source}/${c.model}`, 60_000, 'did not answer');
        throw new Error(`${e.name}: ${err?.message ?? err}`);
      }
      const [pin, pout] = c.usd_per_mtok ?? [0, 0], u = j.usage ?? {};
      const usd = typeof u.cost === 'number' ? u.cost : ((u.prompt_tokens ?? 0) * pin + (u.completion_tokens ?? 0) * pout) / 1e6;
      if (usd > 0) o.spent(c.source, usd);
      const out = String(j.choices?.[0]?.message?.content ?? '');
      // Nothing to read is a model that thought until it ran out of room: no answer, so the next source's counts.
      if (!readable(out)) throw new Error(`${e.name}: no readable answer`);
      return { text: out, by: c.model };
    };

    return await new Promise<{ text: string; by: string }>((ok, no) => {
      let next = 0, open = 0, over = false, timer: ReturnType<typeof setTimeout> | undefined;
      const end = (done: () => void) => { if (over) return; over = true; clearTimeout(timer); clearTimeout(limit); done(); stop.abort(); };
      const limit = setTimeout(() => {
        // Whoever was asked and never answered: not asked again for a minute.
        for (const { c } of ready.slice(0, next)) this.down.set(`${c.source}/${c.model}`, { until: now() + 60_000, why: 'timed out' });
        end(() => no(new Error([...errors, 'timed out'].join('; '))));
      }, o.deadline ?? 9000);
      const start = () => {
        clearTimeout(timer);
        if (over || next >= ready.length) return;
        const s = ready[next++];
        open++;
        one(s).then((out) => end(() => ok(out)), (err) => {
          open--; if (over) return;
          errors.push(err.message);
          if (next < ready.length) start(); else if (!open) end(() => no(new Error(errors.join('; '))));
        });
        if (next < ready.length) timer = setTimeout(start, o.patience ?? 1500);
      };
      start();
    });
  }
}
