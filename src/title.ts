// Names for tasks. The user's own name (tasks.title) always wins; otherwise a short name made from what was asked
// and the latest messages (tasks.auto_title), and the prompt's first line only until that exists.
export const MAX_TITLE = 32; // list rows are narrow: a name has to fit whole, not end in an ellipsis

const FILLER = /^(?:(?:hey|hi|hello|ok|okay|so|and|also|please|pls|can|could|would|will)\s+(?:you\s+)?)+(?:please\s+)?/i;

/** A name without any model: the first real sentence with greetings and filler dropped, kept to a few words that fit a row. */
export function plainTitle(text: string): string {
  const line = text.split('\n').map((l) => l.replace(/^[#>*\-\d.)\s]+/, '').trim()).find((l) => l.length > 2) ?? '';
  let s = line.replace(/https?:\/\/\S+/g, (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } })
    .replace(/@\S+/g, (m) => m.slice(1)).replace(FILLER, '').replace(/\s+/g, ' ').trim();
  s = s.split(/(?<=[.!?])\s|\s[-–—]\s|[,;:]\s/)[0].replace(/[.!?:;,\s]+$/, '');
  if (!s) return line.slice(0, MAX_TITLE);
  s = s[0].toUpperCase() + s.slice(1);
  if (s.length <= MAX_TITLE) return s;
  // Whole words only, no ellipsis: "Naming of chats should get" reads better than "Naming of chats shoul…".
  const words = s.split(' ');
  let out = words[0].slice(0, MAX_TITLE);
  for (const w of words.slice(1)) { if ((out + ' ' + w).length > MAX_TITLE) break; out += ' ' + w; }
  return out.replace(/\s+(?:a|an|the|of|to|in|on|for|and|or|but|is|are|that|with|when|if|it|my|i)$/i, '');
}

/** What a model says back, reduced to a usable name (or null when it is not one). */
export function cleanTitle(raw: string): string | null {
  let s = String(raw ?? '').trim();
  // The answer is asked for as {"title": "…"} (the picker only takes JSON), possibly inside a code fence or after a word or two.
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { const j = JSON.parse(s.slice(a, b + 1)); const t = j?.title ?? j?.name; if (typeof t !== 'string') return null; s = t; } catch { return null; }
  }
  s = s.split('\n')[0].replace(/^(?:title|name)\s*:\s*/i, '').replace(/^["'“”‘’`*#\s]+|["'“”‘’`*\s]+$/g, '').replace(/\.+$/, '').replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > 120) return null;
  return s.length > MAX_TITLE ? s.split(' ').reduce((o, w) => ((o + ' ' + w).trim().length <= MAX_TITLE ? (o + ' ' + w).trim() : o), '') || null : s;
}

export const TITLE_SYSTEM = `You name chats in a task manager for a software developer. Reply with only JSON: {"title": "the name"}. The name is 2 to 4 words, at most ${MAX_TITLE} characters (it must fit a narrow list row whole), with no quotes inside it and no trailing period.
Say what the work is, specifically (the thing being changed or asked about), not how it is phrased. Lead with the subject; use a verb only when it helps ("Fix login loop", "Composer mic", "Slow deploy"). Fix typos; never copy the message's opening words as the name.
When there are later messages, name what the chat is about now, but keep the current name if the topic has not really changed.`;

/** What clients are sent as a task's name: the user's own, else the automatic one. Apps built before autoTitle only read title. */
export function shownTitle<T extends { title: string | null; autoTitle: string | null }>(t: T): T {
  return t.title || !t.autoTitle ? t : { ...t, title: t.autoTitle };
}

/** The text a model names a task from: the ask, the later messages, and the name so far. */
export function titleInput(prompt: string, later: string[], current: string | null): string {
  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
  return [`First message:\n${clip(prompt, 1200)}`, ...later.slice(-3).map((m, i, a) => `${i === a.length - 1 ? 'Latest' : 'Later'} message:\n${clip(m, 600)}`),
    current ? `Current name: ${current}` : ''].filter(Boolean).join('\n\n');
}
