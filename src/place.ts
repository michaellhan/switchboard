// Which Mac a request means. "Do it on this Mac" is the Mac the user is sitting at, not whichever worker has room,
// and so is anything about their own data (Messages, Downloads…): it lives on the Mac they use. Nothing said = any
// Mac, by load.
import { wantsAccess } from './access.ts';

// Only where the words say where to run: "on the mini", "use my MacBook", "move it to this Mac".
const RUN = String.raw`(?:\b(?:on|from|using|use)\s+|\b(?:run|do|move|switch|try|send|take)\s+(?:it|this|that|them)\s+(?:over\s+)?(?:to|onto)\s+)`;
const THIS = new RegExp(String.raw`${RUN}(?:this|my(?:\s+own)?)\s+(?:mac(?!\s*-?(?:mini|book))|i?mac(?!\s*-?(?:mini|book))|computer|machine)\b`, 'gi');
const ALIAS: [RegExp, string][] = [[/mini/i, String.raw`mac\s*-?mini|mini`], [/book|laptop/i, String.raw`mac\s*-?book(?:\s+(?:pro|air))?|laptop`], [/studio/i, String.raw`mac\s*-?studio|studio`]];

export interface Place { host: string; why: 'named' | 'this' | 'data' }

/** The Mac the words ask for, or null. hosts: the Macs with a worker. from: the Mac the request came from, when it
 *  came from one; home: the user's own Mac (config/repos.json home_mac), for requests from the phone and for their own data. */
export function placeOf(text: string, hosts: string[], from: string | null, home: string | null): Place | null {
  const here = [from, home].find((h) => h && hosts.includes(h)) ?? null;
  const found: { at: number; p: Place }[] = [];
  const add = (re: RegExp, host: string, why: Place['why']) => {
    for (const m of text.matchAll(re)) if (!/\b(?:not|isn't|never|don't run it|instead of)\s*$/i.test(text.slice(0, m.index))) found.push({ at: m.index, p: { host, why } });
  };
  if (here) add(THIS, here, 'this');
  for (const h of hosts) {
    const names = [h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ...ALIAS.filter(([re]) => re.test(h)).map(([, x]) => x)].join('|');
    add(new RegExp(`${RUN}(?:the\\s+|my\\s+)?(?:${names})\\b`, 'gi'), h, 'named');
  }
  if (found.length) return found.sort((a, b) => a.at - b.at)[0].p;
  const own = [home, from].find((h) => h && hosts.includes(h));
  return own && wantsAccess(text).length ? { host: own, why: 'data' } : null;
}
