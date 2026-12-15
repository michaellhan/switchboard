// The default permission mode: auto mode, or bypass when the request looks like it needs what auto mode's sandbox and
// reviewer stop (another machine, installs, system services, a device...). Rules read the requests that say so outright;
// the quick model that picks projects is asked about the rest (Judge). No answer means auto mode, which can still ask.
// Requests to send, delete, overwrite or pay stay in auto mode whatever else they need.
import type { Mode } from './session.ts';

/** smart: the default. It becomes auto or bypass when the task is made. */
export type AskedMode = Mode | 'smart';

// What the agent has to do itself. Careful on purpose: the model is asked after a miss, but a wrong hit takes the
// sandbox away.
const NEEDS: [RegExp, string][] = [
  [/\bssh(?:ing)? (?:in|into|to|on|onto|over)\b|\bssh (?:mini|cloud|\S+@\S+)|\b(?:via|over|with|using|through) ssh\b|\b(?:scp|rsync) (?:it|them|the|this|that|from|to|-|\S+:)/i, 'it works on another machine'],
  [/\bbrew (?:install|upgrade|update|reinstall|tap|services)\b|\b(?:npm|pnpm|yarn|bun) (?:i|install|add) (?:-g|--global)\b|\b(?:apt|apt-get|dnf|pipx|uv tool|cargo|gem|mas) install\b|\binstall\b.{0,40}\b(?:globally|system-?wide|(?:with|via|using|through) (?:home)?brew|on (?:my|this|the) (?:mac(?:book)?(?: mini)?|mini|computer|laptop|server))\b/i, 'it installs software'],
  [/\bsudo\b|\blaunchctl\b|\bsystemctl\b|\bcrontab\b|\bdefaults write\b|\b(?:load|unload|reload|restart|start|stop|install|register|enable|disable)\b.{0,40}\b(?:launchd|launch ?agents?|cron ?jobs?|daemon|background services?|system services?)\b|\brestart (?:my |the |this )?(?:mac(?:book)?(?: mini)?|mini|computer)\b|\b(?:change|turn (?:on|off)|set|edit|enable|disable|open)\b.{0,50}\b(?:system settings|system preferences|mac ?os settings?)\b/i, 'it changes services or settings on the computer'],
  [/\b(?:run|use|using|with|via|through)\b.{0,20}\b(?:devicectl|simctl|xcodebuild|osascript|applescript)\b|\b(?:ios|iphone|ipad|xcode) simulator\b|\b(?:run|install|launch|build|deploy|put)\b.{0,40}\b(?:on|to|onto) my (?:real )?(?:iphone|ipad|apple watch)\b/i, 'it uses Xcode, a simulator or your phone'],
  [/\b(?:write|save|copy|move|export)\b.{0,80}\b(?:to|in|into|on|onto) my (?:desktop|downloads|documents|home (?:folder|directory))\b|\b(?:write|save|put|copy|move|edit|change|update|add|create|rename|link|symlink|set|fix|configure)\b.{0,80}(?:\bmy (?:dotfiles|shell (?:config|profile)|\.?zshrc|\.?gitconfig|ssh config|(?:global )?claude(?: code)? (?:settings|config))\b|(?:^|[\s"'(])~\/(?!projects\/)|(?:^|[\s"'(])\/(?:etc|usr|opt|Library|Applications)\/)/i, 'it changes files outside the project'],
  [/\bdocker(?:[- ]compose)? (?:run|up|build|exec|pull|start|restart)\b|\b(?:run|start|restart|build)\b.{0,40}\bdocker\b/i, 'it uses Docker'],
  [/\bwrangler (?:secret|d1|r2|kv|tail|login)\b|\bkubectl \w|\bterraform (?:apply|import)\b|\bgcloud \w|\baws (?:s3|ec2|lambda|iam|ssm|lightsail|cli)\b|\bgh (?:repo|release|secret|workflow|run|pr|issue|api)\b|\b(?:create|make|cut|open)\b.{0,30}\bgithub (?:repo(?:sitory)?|release|issue)\b/i, 'it uses a cloud or GitHub account'],
];
const THAT = '(?:it|them|(?:the|that|this) (?:script|installer|file|app|binary|program))';
const DOWNLOADED = new RegExp(`\\bdownload\\b[\\s\\S]{0,300}?\\b(?:run(?:ning)?|execut(?:e|ing)|install(?:ing)?|open(?:ing)?) ${THAT}\\b|\\bcurl\\b[^\\n]{0,200}\\|\\s*(?:sudo )?(?:ba|z)?sh\\b`, 'i');

// These are asked about whatever else the request needs: what is sent, deleted, overwritten or paid can't be taken back.
const ASKS = new RegExp([
  '\\b(?:send|forward|reply to|respond to)\\b', '\\b(?:e-?mail|text|dm|message) (?:him|her|them|my|everyone)\\b',
  '\\b(?:post|tweet|publish|upload|share)\\b.{0,60}\\b(?:to|on|with)\\b',
  '\\b(?:delete|remove|erase|wipe|purge|trash|empty|reset|overwrite|drop|destroy|terminate|get rid of|clean(?:ing)? (?:up|out))\\b.{0,60}(?:\\b(?:files?|folders?|downloads|desktop|documents|photos?|e-?mails?|messages?|branch(?:es)?|repos?(?:itory|itories)?|database|db|tables?|accounts?|backups?|servers?|instances?|buckets?|volumes?|containers?|data|disk|logs?|caches?|snapshots?|recordings?|history|contacts|calendars?|events?|notes|projects?|worktrees?|apps?|everything)\\b|~/)',
  '\\bfree(?:ing)? up\\b', '\\brm -\\w*[rf]', '\\breset --hard\\b', '\\bforce[- ]push', '\\bpush (?:--force|-f)\\b',
  '\\b(?:buy|purchase|sell|withdraw|deposit)\\b', '\\b(?:place|cancel|submit)\\b.{0,30}\\b(?:orders?|bets?|trades?)\\b', '\\bpay (?:for|my|the|him|her|them)\\b', '\\btrade (?:my|the|on)\\b',
].join('|'), 'i');

// Words that may mean something is lost, whatever it is. "Remove the old header" is only code, so these don't settle it:
// they keep the rules from taking the sandbox away, and the model says whether anything is.
const LOSES = /\b(?:delet\w*|remov\w*|eras\w*|wip(?:e|es|ed|ing)|purg\w*|trash\w*|prun\w*|clear\w*|clean\w*|empty\w*|reset\w*|overwrit\w*|overrid\w*|replac\w*|destroy\w*|terminat\w*|uninstall\w*|discard\w*|drop\w*|revok\w*|rm|get rid of|nuke\w*)\b/i;

// Said about the thing, not asked of the agent: "don't ssh into…", "explain how to…", "a script that runs sudo".
const NOT_IT = /\b(?:don'?t|do not|never|without|no need to|instead of|not|avoid|how to|how do(?:es)? (?:i|you|we|it)|what (?:is|are|does)|why|explain\w*|describe\w*|should|ready to|i (?:did|ran|have|had|already|just|will)|i'?ll)\b[^,]*$|\b(?:script|readme|docs?|documentation|section|tests?|functions?|examples?|instructions?|guides?|tutorial|paragraph|essay|article|page|error|button|command)\b.{0,60}\b(?:that|which|for|to|on|about|says?|saying|when)\b.*$/i;

/** The user's own sentences: without quoted lines and code blocks, and only both ends of a long paste. */
function own(text: string): string {
  const t = text.replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/^[ \t]*>.*$/gm, '');
  return t.length > 6000 ? `${t.slice(0, 2000)}\n${t.slice(-2000)}` : t;
}

/** auto or bypass, and for bypass why ("it installs software"). */
export interface Picked { mode: 'auto' | 'bypass'; why: string | null }
const STAY: Picked = { mode: 'auto', why: null };
/** Asks for something that can't be taken back. */
export const cantUndo = (...said: string[]) => ASKS.test(said.map(own).join('\n'));

/** What the rules alone make of a request. Automations go by this: nobody is there to see a model's guess. */
export function modeFor(...said: string[]): Picked {
  const text = said.map(own).join('\n');
  if (cantUndo(text) || LOSES.test(text)) return STAY;
  for (const part of text.split(/[!?;\n]+|\.(?=\s|$)|,\s|\b(?:and then|then|and|but)\b/)) {
    for (const [re, why] of NEEDS) {
      const m = re.exec(part);
      if (m && !NOT_IT.test(part.slice(0, m.index))) return { mode: 'bypass', why };
    }
  }
  const d = DOWNLOADED.exec(text);
  return d && !NOT_IT.test(text.slice(Math.max(0, d.index - 80), d.index).split(/[.!?;\n]/).pop()!) ? { mode: 'bypass', why: 'it runs something it downloads' } : STAY;
}

const SYSTEM = `A coding agent runs a user's request inside a sandbox. You say whether this request can't be done there, so the agent has to run without it.

Inside the sandbox the agent can already: answer questions, read files on the computer, read web pages and public APIs, change any file of its project, run the project's builds and tests, and use the user's email, calendar and documents. When it is done, its work is committed, merged, pushed and deployed for it.

It can't, and needs to run without the sandbox, when doing what is asked means that the agent itself has to:
- reach another of the user's computers or servers, or look at or restart something running live on one (a bot, a job, a service, its logs or its data)
- install, update or set up software on the computer
- change services, settings, background jobs or files of the computer outside the project
- control apps, Xcode, a simulator or the user's phone
- run Docker, or use the command line of a cloud or GitHub account
- run a program it has just downloaded

Not a reason: writing or changing code or docs about such things, changing how a bot, app or site behaves (that is code), asking how they work, opinions and research, a website's look on a phone or desktop, using a browser, running a plain command, deploying the project, a file the user attached or named for reading.
Go by what the request itself names. One that doesn't say what it is about ("check", "yes, stop them", "did that work?") gets null: don't guess what it means. When you aren't sure, say null.

Also say whether doing it loses or sends something that can't be taken back: "loses" is true when the agent is asked to delete, clear out, overwrite or uninstall anything that isn't the project's own code, to send or post something to anyone, to cancel something of the user's, or to spend or trade money. Looking, restarting, stopping, installing, updating and adding lose nothing. When you aren't sure, say true.

Answer with JSON only: {"needs": null} or {"needs": "<finish the sentence 'It ...' in at most 9 plain words, e.g. checks the bot running on the mini>", "loses": true or false}`;

/** Asks the quick model about the requests the rules say nothing about, and keeps its answers: what the composer
 *  showed is what the task gets. */
export class Judge {
  private kept = new Map<string, Promise<Picked>>();
  /** What to know about this user's machines (config extra.mode_judge.about). */
  about: () => string = () => '';
  onError: (msg: string) => void = () => {};
  wait = 3000;
  private ask: ((system: string, user: string) => Promise<{ text: string }>) | null;
  constructor(ask: ((system: string, user: string) => Promise<{ text: string }>) | null) { this.ask = ask; }

  async pick(...said: string[]): Promise<Picked> {
    const ruled = modeFor(...said), text = said.map(own).join('\n').trim();
    if (ruled.mode === 'bypass' || !this.ask || text.length < 8 || cantUndo(text)) return ruled;
    let got = this.kept.get(text);
    if (!got) {
      got = this.model(text).catch((e) => { this.kept.delete(text); this.onError(`permission mode: ${e?.message ?? e}`); return STAY; });
      this.kept.set(text, got);
      if (this.kept.size > 300) this.kept.delete(this.kept.keys().next().value!);
    }
    // Slow: auto mode for now. The answer is kept for the next time it is asked.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Picked>((ok) => { timer = setTimeout(() => ok(STAY), this.wait); });
    try { return await Promise.race([got, late]); } finally { clearTimeout(timer); }
  }

  private async model(text: string): Promise<Picked> {
    const about = this.about().trim();
    const out = (await this.ask!(SYSTEM + (about ? `\n\nAbout this user's machines: ${about}` : ''), `The request:\n"""\n${text}\n"""`)).text;
    const { needs, loses } = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (loses !== false) return STAY; // not said counts as a yes
    if (typeof needs !== 'string' || !needs.trim() || /^(?:null|none|no|nothing)\b/i.test(needs.trim())) return STAY;
    const why = needs.replace(/\s+/g, ' ').trim().replace(/^it\s+/i, '').replace(/[.\s]+$/, '').slice(0, 90);
    return { mode: 'bypass', why: `it ${why.charAt(0).toLowerCase()}${why.slice(1)}` };
  }
}
