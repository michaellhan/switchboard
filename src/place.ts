// Which device a request means. "Do it on this Mac" is the device the user is sitting at, not whichever worker has room,
// and so is anything about their own data (Messages, Downloads…): it lives on their home Mac. Nothing said = any
// device with room.
import { wantsAccess } from './access.ts';

// Only where the words say where to run: "on the mini", "use my MacBook", "move it to this Mac", "on my studio".
const RUN = String.raw`(?:\b(?:on|from|using|use)\s+|\b(?:run|do|move|switch|try|send|take)\s+(?:it|this|that|them)\s+(?:over\s+)?(?:to|onto)\s+)`;
const THIS = new RegExp(String.raw`${RUN}(?:this|my(?:\s+own)?)\s+(?:mac(?!\s*-?(?:mini|book|studio))|i?mac(?!\s*-?(?:mini|book|studio))|computer|machine|device)\b`, 'gi');
const ALIAS: [RegExp, string][] = [
  [/mini/i, String.raw`mac\s*-?mini|mini`],
  [/book|laptop/i, String.raw`mac\s*-?book(?:\s+(?:pro|air))?|laptop`],
  [/studio/i, String.raw`mac\s*-?studio|studio`],
  [/imac/i, String.raw`i\s*-?mac`],
  [/wsl/i, String.raw`wsl(?:\s*2)?`],
  [/win|pc/i, String.raw`windows(?:\s+pc)?|pc`],
  [/linux|ubuntu/i, String.raw`linux(?:\s+(?:box|desktop|machine))?|ubuntu`],
  [/desktop/i, String.raw`desktop`],
];

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, String.raw`\s+`);

export interface Place { host: string; why: 'named' | 'this' | 'data' }

/** The device the words ask for, or null. hosts: the devices with a worker. from: the device the request came from,
 *  when it came from one; home: the user's own Mac (home device config or config/repos.json home_mac), for requests
 *  from the phone and for their own data. aliases: optional extra names configured per host (labels and nicknames). */
export function placeOf(text: string, hosts: string[], from: string | null, home: string | null, aliases: Record<string, string[]> = {}): Place | null {
  const here = [from, home].find((h) => h && hosts.includes(h)) ?? null;
  const found: { at: number; p: Place }[] = [];
  const add = (re: RegExp, host: string, why: Place['why']) => {
    for (const m of text.matchAll(re)) if (!/\b(?:not|isn't|never|don't run it|instead of)\s*$/i.test(text.slice(0, m.index))) found.push({ at: m.index, p: { host, why } });
  };
  const namesOf = (h: string) => {
    const custom = (aliases[h] ?? []).map((x) => x.trim()).filter(Boolean).map(escRe);
    return [escRe(h), ...custom, ...ALIAS.filter(([re]) => re.test(h)).map(([, x]) => x)].join('|');
  };
  // "on this device, the MacBook Pro": the name right after "this device" says which one it is, whatever device the
  // request seems to come from (and also when that device isn't known).
  for (const m of text.matchAll(THIS)) {
    if (/\b(?:not|isn't|never|don't run it|instead of)\s*$/i.test(text.slice(0, m.index))) continue;
    const rest = text.slice(m.index + m[0].length);
    const h = hosts.find((x) => new RegExp(`^[\\s,:(—–-]*(?:i\\.?e\\.?\\s+|the\\s+|my\\s+)?(?:${namesOf(x)})\\b`, 'i').test(rest));
    if (h) found.push({ at: m.index, p: { host: h, why: 'named' } });
    else if (here) found.push({ at: m.index, p: { host: here, why: 'this' } });
  }
  for (const h of hosts) add(new RegExp(`${RUN}(?:the\\s+|my\\s+)?(?:${namesOf(h)})\\b`, 'gi'), h, 'named');
  if (found.length) return found.sort((a, b) => a.at - b.at)[0].p;
  const own = [home, from].find((h) => h && hosts.includes(h));
  return own && wantsAccess(text).length ? { host: own, why: 'data' } : null;
}
