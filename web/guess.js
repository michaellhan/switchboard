// When to ask which project a request belongs to, while it is being typed. Nothing waits for a pause: after each
// word the picker is asked about the text so far (a draft: one quick model), and as soon as the keys stop for a blink
// it is asked about the whole request. An answer for text that has changed since only shows when it says something
// ("fix the" belongs nowhere yet), stays up until a newer one lands, and is never taken for the finished request's.
// The apps' copy is app/Switchboard/Guessing.swift.
//
// ask(text, draft) → a promise of a guess. show({ guess, open, failed }): guess is the latest one for this request
// (null: none yet), open while the answer for the text as it stands is still to come, failed is why it won't.
(() => {
  const BLINK = 200, WORDS = 3, ASKING = 4; // ms without a key; words before a draft says anything; whole requests asked at once
  const wordDone = (raw) => /[\s.,;:!?)\]"']$/.test(raw);
  const words = (t) => t.split(/\s+/).filter(Boolean).length;
  /** One is the other with more typed, or the end taken back. */
  const grew = (a, b) => a.startsWith(b) || b.startsWith(a);
  /** Worth showing while there is more to come: half a sentence that needs no project says nothing. */
  const tells = (g) => g.mode !== 'none' && (g.sure || (g.conf || 0) >= 0.7);

  function guessing({ ask, show, later = setTimeout, cancel = clearTimeout }) {
    const answers = new Map();            // whole requests answered so far
    let cur = '', box = '', last = null, timer = 0; // the request as it stands; the latest answer: { text, guess, whole }
    const finishing = new Set();          // whole requests being asked about
    let drafted = '', drafting = false, nextDraft = '', nextWhole = false, lost = false;

    const tell = (failed) => show({ guess: last ? last.guess : null, open: !!cur && !failed && !(last && last.whole && last.text === cur), failed });
    function land(text, guess, isWhole) {
      if (isWhole) { answers.set(text, guess); if (answers.size > 50) answers.delete(answers.keys().next().value); }
      if (!cur || !grew(cur, text)) return;                                          // another request by now
      if (last && last.text === cur && last.whole) return;                           // already answered
      if (text !== cur || !isWhole) {
        if (!tells(guess)) return;
        if (last && last.text.length > text.length) return;                          // older than what is up
      }
      last = { text, guess, whole: isWhole };
      tell();
    }
    async function draft(text) {
      if (drafting) { nextDraft = text; return; }
      drafting = true; drafted = text;
      try { land(text, await ask(text, true), false); } catch {}
      drafting = false;
      const next = nextDraft; nextDraft = '';
      if (next && next !== text && cur.startsWith(next) && !answers.has(cur)) draft(next);
    }
    async function finish() {
      const text = cur;
      if (!text || answers.has(text) || finishing.has(text)) return;
      if (finishing.size >= ASKING) { nextWhole = true; return; }
      finishing.add(text);
      let failed;
      try { land(text, await ask(text, false), true); } catch (e) { failed = e; }
      finishing.delete(text);
      if (failed && text === cur) { lost = true; tell(failed); }
      if (nextWhole) { nextWhole = false; finish(); }
    }
    return {
      /** The box says this now: `raw` as typed, `text` the request in it (no command in front, trimmed). */
      typed(raw, text) {
        const same = text === cur && !lost, still = same && raw === box; // a space after the last word: the same request, still typing
        box = raw;
        if (!same) {
          cur = text; lost = false;
          if (!text) { last = null; nextDraft = ''; }
          else if (answers.has(text)) last = { text, guess: answers.get(text), whole: true };
          else if (last && !(grew(last.text, text) && tells(last.guess))) last = null;
        }
        if (!still) cancel(timer);
        tell();
        if (!text || answers.has(text)) return;
        if (wordDone(raw) && words(text) >= WORDS && drafted !== text && !finishing.has(text)) draft(text);
        if (!still) timer = later(finish, BLINK);
      },
      /** The latest guess for what is in the box, whole or not. */
      get guess() { return last ? last.guess : null; },
    };
  }
  globalThis.guessing = guessing;
})();
