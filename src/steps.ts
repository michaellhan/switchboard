// What an agent did, one short line per step, for the agent that takes over its task. The log keeps each step as
// the vendor reported it: a tool's name and the start of its input (Claude, cut off at 400 characters, so it is
// often not whole JSON), or a command and its exit code (Codex).
import { hideSecrets } from './insight/snapshot.ts';

const LINE = 160;

/** One string from a tool's input, even when the JSON stops in the middle of it. */
function field(input: string, name: string): string {
  const m = input.match(new RegExp(`"${name}":"((?:[^"\\\\]|\\\\.)*)`));
  if (!m) return '';
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1].replace(/\\n/g, '\n').replace(/\\(["\\/])/g, '$1'); }
}

/** Safe to pass on, on one line, and without the path of the task's own folder: the next agent may have another one. */
const line = (s: string, max = LINE) => {
  const one = hideSecrets(s).replace(/[^\s"'=:(]*\/\.switchboard\/(?:wt\/\d+|scratch\/task-\d+)(\/|\b)/g, (_, end) => (end ? '' : '.')).replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};
const command = (s: string) => line(s.replace(/^\s*cd \S*\/\.switchboard\/(?:wt\/\d+|scratch\/task-\d+)\/?["']?\s*(?:&&|;|\n)\s*/, ''));

/** One logged step in a line, or null for one that says nothing to another agent. */
export function stepLine(text: string): string | null {
  const sh = text.match(/^\$ ([\s\S]*?)(?: → exit (\S+))?$/);
  if (sh) {
    const inner = sh[1].match(/^(?:\/\S*\/)?(?:ba|z)?sh -l?c (["']?)([\s\S]*)\1$/);
    const cmd = inner ? (inner[1] === '"' ? inner[2].replace(/\\(["\\$`])/g, '$1') : inner[1] ? inner[2].replace(/'\\''/g, "'") : inner[2]) : sh[1];
    return `$ ${command(cmd)}${sh[2] && sh[2] !== '0' ? ` → ${sh[2] === '?' ? 'did not finish' : `exit ${sh[2]}`}` : ''}`;
  }
  if (text.startsWith('edit ')) return line(text, 400);
  const at = text.indexOf(' '), name = at < 0 ? text : text.slice(0, at), input = at < 0 ? '' : text.slice(at + 1);
  const get = (k: string) => field(input, k);
  switch (name) {
    // The answers are in the conversation, and looking up a tool is nothing the next agent needs.
    case 'AskUserQuestion': case 'ToolSearch': case 'TodoWrite': case 'SubagentHandback': return null;
    case 'Bash': case 'Monitor': {
      const cmd = get('command'), why = get('description');
      return cmd.length > LINE && why ? `${line(why)}: $ ${command(cmd)}` : `$ ${command(cmd)}`;
    }
    case 'Read': case 'Write': case 'Edit': case 'NotebookEdit':
      return line(`${name === 'NotebookEdit' ? 'edit' : name.toLowerCase()} ${get('file_path') || get('notebook_path') || 'a file'}`, 300);
    case 'WebSearch': return line(`searched the web: ${get('query')}`);
    case 'WebFetch': return line(`opened ${get('url')}`, 300);
    case 'Agent': case 'Task': return line(`started a helper: ${get('description') || get('prompt')}`);
  }
  const first = input.match(/"(\w+)":"/)?.[1];
  return line(`${name.replace(/^mcp__(.+?)__/, '$1 ')}${first ? `: ${get(first)}` : ''}`);
}

/** A run of steps as lines, the latest that fit in max characters. A step done again keeps its last place. */
export function stepList(steps: string[], max: number): string {
  const times = new Map<string, number>();
  let all = 0;
  for (const s of steps) {
    const l = stepLine(s);
    if (!l) continue;
    const n = times.get(l) ?? 0;
    times.delete(l); times.set(l, n + 1); all++;
  }
  const out: string[] = [];
  let room = max, shown = 0;
  for (const [l, n] of [...times].reverse()) {
    const x = `- ${l}${n > 1 ? ` (${n} times)` : ''}`;
    if (x.length > room) break;
    out.unshift(x); room -= x.length + 1; shown += n;
  }
  if (shown < all) out.unshift(`- [… ${all - shown} earlier step${all - shown === 1 ? '' : 's'} left out …]`);
  return out.join('\n');
}
