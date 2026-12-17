// "Switch to Claude", "use my Harvard account": a message that says which agent, model or login a chat carries on with.
// Only a plain instruction counts, from the start of a sentence: "why did you switch to claude", "don't use codex" and
// "make the app use claude for summaries" say nothing about who does the work.

export interface Switch { vendor?: string; model?: string; account?: string | null }
/** accounts: the logins each vendor has somewhere. models: a vendor's own names for its models (opus, sonnet…). */
export interface Known { accounts: Record<string, string[]>; models: Record<string, string[]> }

const VENDOR: Record<string, string> = { claude: String.raw`claude(?:\s+code)?`, codex: String.raw`codex|chat\s?gpt|openai`, agy: 'antigrav(?:ity)?|gemini|agy' };
const MAIN = 'main';
interface Name { re: string; vendor: string; model?: string }
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What may come before the instruction in its sentence, and what it may be about.
const LEAD = String.raw`(?:(?:hello|hey|hi|ok(?:ay)?|yes|yeah|no|nah|actually|please|pls|now|then|so|and|but|just|instead|(?:can|could|would|will)\s+(?:you|u|we)|let'?s|i\s+(?:want|need)\s+(?:you\s+)?to|i\s+said(?:\s+to)?|you\s+should|we\s+should)\s*)*`;
const IT = String.raw`(?:this|it|that|these|those|them|everything|us|me|the\s+rest|(?:this|the|my)\s+(?:chat|task|thread|session|conversation|one))`;
// Where it may stop: the sentence ends, or goes on to what to do next. "use claude for the summaries" doesn't.
const AFTER = String.raw`(?:\s+(?:for|on|with)\s+${IT}|\s+(?:now|instead|here|please|pls|again|from\s+(?:now|here)(?:\s+on)?|to\s+(?:do|finish|continue|try|handle|run)\s+${IT}))*\s*(?=$|[.!?,;:)\n]|\s(?:and|then|so|since|because|bc|cuz|as)\s)`;

/** The sentence says it about signing in to something, or sending from somewhere, not about who does the work. */
const NOT_LOGIN = /\b(?:sign(?:ed|ing)?|log(?:ged|ging)?)[\s-]+(?:in|into|out|on)\b|\b(?:e-?mails?|gmail|mail|calendar|drive|docs?|send|reply|post|invite|submit|canvas|website|site|page|app)\b/i;
const DOES = String.raw`(?:use|using|run|start|restart|do|try|retry|switch|move|change|go|continue|resume|carry\s+on|keep\s+going|finish|redo|put|launch|work)`;

/** now: the agent at work, and whether the chat is about a project. There "use opus instead" may well be about the
 *  project's own code, so a model's name alone has to come with "this". */
export function switchOf(text: string, known: Known, now?: { vendor: string | null; project?: boolean }): Switch | null {
  const own = text.replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/^[ \t]*>.*$/gm, '');
  if (own.length > 4000) return null; // a pasted document, not an instruction
  const names: Name[] = [];
  for (const [vendor, list] of Object.entries(known.models)) {
    for (const m of list) if (/^[\w.-]{3,60}$/.test(m)) names.push({ re: `(?:claude\\s+)?${escape(m)}`, vendor, model: m });
  }
  for (const [vendor, re] of Object.entries(VENDOR)) names.push({ re, vendor });
  const accounts = [...new Set(Object.values(known.accounts).flat())].filter((a) => a.length > 1).sort((a, b) => b.length - a.length);
  const acct = accounts.length ? String.raw`(?:the\s+|my\s+)?(${accounts.map(escape).join('|')})(?:'s)?\s+(?:(?:${Object.values(VENDOR).join('|')})\s+)?(?:accounts?|acct?|login|subscription|sub)\b` : '';
  // "switch to claude with my harvard account": the account doesn't end the sentence for the agent before it.
  const tail = acct ? String.raw`(?=\s+(?:with|on|under|using|as|from|in)\s+${acct.replace(/\((?!\?)/g, '(?:')})|${AFTER}` : AFTER;

  let found = null as Switch | null;
  for (const part of own.split(/(?<=[.!?;])\s+|\n+|,\s+/)) {
    const s = part.trim();
    if (!s) continue;
    const look: Name[] = found?.vendor ? [] : names;
    for (const n of look) {
      const x = String.raw`(?:the\s+|my\s+)?(?:${n.re})`;
      const said = [
        String.raw`(?:switch|change|move|go|swap|hand|give|pass)(?:\s+${IT})?(?:\s+(?:back|over|off))*\s+(?:to|onto)\s+${x}`,
        String.raw`(?:use|using)\s+${x}`,
        String.raw`(?:run|do|try|retry|continue|finish|redo|start|restart|resume|carry\s+on|keep\s+going)(?:\s+${IT})?(?:\s+(?:again|over))?\s+(?:with|in|on|using|via|through)\s+${x}`,
        String.raw`(?:let|have|get)\s+${x}\s+(?:to\s+)?(?:do|take|handle|finish|continue|try|run)\s+(?:${IT}|over)`,
      ].join('|');
      if (n.model && now?.project && !new RegExp(String.raw`\b${IT}\b`, 'i').test(s)) continue;
      if (new RegExp(`^${LEAD}(?:${said})(?:${tail})`, 'i').test(s)) { found = { ...found, vendor: n.vendor, ...(n.model ? { model: n.model } : {}) }; break; }
    }
    if (acct && !found?.account && !NOT_LOGIN.test(s)) {
      const m = new RegExp(String.raw`(?:^|\s)${DOES}\b[^.!?]{0,60}?\s(?:(?:with|on|under|using|as|to|via|from|in)\s+)?${acct}`, 'i').exec(s);
      const before = m ? s.slice(0, m.index) : '';
      if (m && !/\b(?:don'?t|do not|never|not|without|why|how|should|if|when|instead of)\b/i.test(before + s.slice(m.index, m.index + m[0].length))) found = { ...found, account: m[1].toLowerCase() };
    }
  }
  if (!found) return null;
  if (found.account) {
    const has = (v: string | null | undefined) => !!v && (known.accounts[v] ?? []).includes(found!.account!);
    const only = Object.keys(known.accounts).filter((v) => has(v));
    // A named login belongs to the agent that has it; "main" is every agent's, so it means the one at work.
    const vendor = found.vendor ?? (has(now?.vendor) ? now!.vendor! : found.account === MAIN ? undefined : only.length === 1 ? only[0] : undefined);
    if (!vendor || !has(vendor)) { delete found.account; return found.vendor ? found : null; }
    found.vendor = vendor;
  }
  return found;
}
