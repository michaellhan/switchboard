// A task as one page anyone with the link can read: the conversation, the result and the change, and nothing
// else. The page stands alone (its styles are inline, it runs no script, it asks no server for anything), search
// engines are told to stay away, and everything that goes into it passes through redact() first.

export interface Redacted { text: string; count: number }

/** A value this install knows to be private (the dashboard's token, a Mac's name): hidden wherever it shows up. */
export interface Private { secrets?: string[]; hosts?: string[] }

const SHAPES: [RegExp, string][] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[private key hidden]'],
  // Headers that carry a credential, as a curl line or a log prints them.
  [/\b(Authorization|Proxy-Authorization|X-Api-Key|X-Sb-Token|X-Auth-Token|Api-Key|Cookie|Set-Cookie)(\s*:\s*)[^\s"'`\\][^\n"'`\\]*/gi, '$1$2[hidden]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{16,}/g, '$1 [hidden]'],
  // Keys by their shape.
  [/\bsk-ant-[A-Za-z0-9_-]{16,}/g, '[key hidden]'],
  [/\bsk-(?:proj-|or-v1-|svcacct-)?[A-Za-z0-9_-]{20,}/g, '[key hidden]'],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, '[key hidden]'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, '[key hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{30,}/g, '[key hidden]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[key hidden]'],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,}/g, '[key hidden]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[key hidden]'],
  [/\bAIza[0-9A-Za-z_-]{35}/g, '[key hidden]'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, '[key hidden]'],
  [/\bhf_[A-Za-z0-9]{30,}/g, '[key hidden]'],
  [/\btskey-[a-z]+-[A-Za-z0-9-]{10,}/g, '[key hidden]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[token hidden]'],
  // NAME=value where the name says it is a secret (.env files, export lines, command lines).
  [/(^|[\s"'`;(+-])((?:export\s+)?[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)[A-Z0-9_]*=)(?![$<\[])("[^"\n]*"|'[^'\n]*'|[^\s"'`;)]+)/gm, '$1$2[hidden]'],
  // "token": "value" in JSON and config.
  [/(["'])((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|client[_-]?secret|password|passwd|private[_-]?key|authorization))\1(\s*:\s*)(["'])(?!\[hidden\])[^"'\n]{4,}\4/gi, '$1$2$1$3$4[hidden]$4'],
  // user:password@ in a URL.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/:@"'`]+:[^\s\/@"'`]+@/gi, '$1[hidden]@'],
];

const PLACES: [RegExp, string][] = [
  // This Mac's own addresses and names say nothing to a reader and something to an attacker.
  [/\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?[^\s)"'`<>\]]*/gi, '[local address]'],
  [/\bhttps?:\/\/(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?::\d+)?[^\s)"'`<>\]]*/g, '[private address]'],
  [/\b(?:100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?::\d+)?\b/g, '[private address]'],
  [/\b(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)*\.ts\.net(?::\d+)?[^\s)"'`<>\]]*/gi, '[private address]'],
  [/(?<![.\w\/-])[A-Za-z][\w-]*\.(?:local|lan|internal)\b(?!\.\w)(?::\d+)?/g, '[private address]'],
  [/\b(?:localhost|127\.0\.0\.1):\d{2,5}\b/g, '[local address]'],
  [/\/(?:Users|home)\/[A-Za-z0-9._-]+(?=\/|\b)/g, '~'],
  [/\/private\/var\/folders\/[^\s"'`)]+|\/var\/folders\/[^\s"'`)]+/g, '[temp folder]'],
];

/** True when the text holds something shaped like a key, a token or a credential. */
export function looksSecret(text: string): boolean {
  return SHAPES.some(([re]) => { re.lastIndex = 0; const hit = re.test(text); re.lastIndex = 0; return hit; });
}

/** Hide keys, tokens and credentials by their shape, and nothing else. */
export const hideSecrets = (text: string): string => SHAPES.reduce((s, [re, to]) => s.replace(re, to), text);

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Hide what looks like a secret or points inside the user's network. Counts what it hid. */
export function redact(text: string, priv: Private = {}): Redacted {
  let count = 0, out = String(text ?? '');
  const sub = (re: RegExp, to: string) => { out = out.replace(re, (...a) => { count++; return to.replace(/\$(\d)/g, (_, i) => a[Number(i)] ?? ''); }); };
  for (const s of priv.secrets ?? []) if (s && s.length >= 6) sub(new RegExp(escRe(s), 'g'), '[hidden]');
  for (const [re, to] of SHAPES) sub(re, to);
  for (const [re, to] of PLACES) sub(re, to);
  for (const h of priv.hosts ?? []) if (h && h.length >= 3) sub(new RegExp(`(?<![\\w-])${escRe(h)}(?![\\w-])`, 'gi'), '[a Mac]');
  return { text: out, count };
}

export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// The markdown agents write, as the dashboard draws it: fenced code, lists, headings, tables, bold, inline code
// and links. Everything is escaped first, so nothing in a conversation can become markup; images are never loaded.
function inline(s: string): string {
  return s.split('`').map((p, i) => (i % 2 ? `<code>${esc(p)}</code>` : esc(p)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/!?\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, href) => `<a href="${href}" rel="noopener noreferrer nofollow">${label}</a>`))).join('');
}
function prose(src: string): string {
  const out: string[] = [];
  let para: string[] = [], list: { tag: string; items: string[] } | null = null, table: string[] | null = null;
  const end = () => {
    if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; }
    if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; }
    if (table) {
      const rows = table.filter((r) => !/^[\s|:-]+$/.test(r)).map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim())));
      out.push(`<div class="tbl"><table>${rows.map((r, i) => `<tr>${r.map((c) => (i ? `<td>${c}</td>` : `<th>${c}</th>`)).join('')}</tr>`).join('')}</table></div>`);
      table = null;
    }
  };
  for (const line of src.split('\n')) {
    let m: RegExpMatchArray | null;
    if (!line.trim()) end();
    else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { end(); const h = m[1].length < 3 ? 3 : 4; out.push(`<h${h}>${inline(m[2])}</h${h}>`); }
    else if ((m = line.match(/^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/))) {
      const tag = m[1] ? 'ol' : 'ul';
      if (!list || list.tag !== tag) { end(); list = { tag, items: [] }; }
      list!.items.push(m[2]);
    }
    else if (/^\s*\|.*\|\s*$/.test(line)) { if (!table) { end(); table = []; } table!.push(line); }
    else if (list && /^\s{2,}\S/.test(line)) list.items[list.items.length - 1] += ' ' + line.trim();
    else { if (list || table) end(); para.push(line); }
  }
  end();
  return out.join('');
}
export function md(src: string): string {
  return String(src ?? '').split('```').map((p, i) => {
    if (!(i % 2)) return prose(p);
    const nl = p.indexOf('\n');
    return `<pre><code>${esc((nl >= 0 && !/\s/.test(p.slice(0, nl).trim()) ? p.slice(nl + 1) : p).replace(/\n$/, ''))}</code></pre>`;
  }).join('');
}

/** One thing the agent did, on one line: "$ npm test", "Edit src/a.ts". */
function stepLine(text: string, tool: boolean): string {
  let who = '', arg = text, m: RegExpMatchArray | null;
  if ((m = text.match(/^\$ ([\s\S]*?)(?: → exit (\S+))?$/))) { who = '$'; arg = m[1]; }
  else if (text.startsWith('edit ')) { who = 'Edit'; arg = text.slice(5); }
  else if (tool) {
    const sp = text.indexOf(' ');
    const head = sp < 0 ? text : text.slice(0, sp);
    if (/^[A-Za-z_][\w.-]*$/.test(head)) {
      who = head; arg = sp < 0 ? '' : text.slice(sp + 1);
      const key = arg.match(/"(?:command|file_path|path|pattern|query|url|description|prompt)":"((?:[^"\\]|\\.)*)/);
      if (key) arg = key[1].replace(/\\n/g, ' ').replace(/\\(.)/g, '$1');
      const mcp = who.match(/^mcp__(?:claude_ai_)?(.+?)__(.+)$/);
      if (who === 'Bash') who = '$';
      else if (mcp) who = `${mcp[1].replace(/_/g, ' ')} · ${mcp[2].replace(/_/g, ' ')}`;
    }
  }
  return `<div class="st">${who ? `<b>${esc(who)}</b> ` : ''}<code>${esc(arg.split('\n')[0].slice(0, 240))}</code></div>`;
}

export interface SnapAtt { id: number; name: string; mime: string; size: number }
export interface SnapEvent { kind: string; text: string; attachments?: SnapAtt[] }
export interface SnapInput {
  title: string;
  /** Short facts for the line under the title: the agent, how it ended, the date. */
  meta: string[];
  prompt: string;
  attachments?: SnapAtt[];
  events: SnapEvent[];
  result?: string | null;
  diff?: string | null;
  /** The bytes of an attached file, or null when it is gone. */
  load?: (a: SnapAtt) => Buffer | null;
  private?: Private;
  /** Budgets, in bytes. */
  imageMax?: number;
  imagesMax?: number;
  diffMax?: number;
}
export interface Snapshot { html: string; bytes: number; redactions: number; notes: string[] }

const IMG = /^image\/(png|jpeg|gif|webp)$/;

const CSS = `
:root{--bg:#f7f7f5;--surface:#fff;--inset:#f0f0ed;--rule:#e1e1dc;--text:#1c1c1c;--muted:#6f6f6c;--faint:#a6a6a1;--ok:#2f9e63;--bad:#d1483e;--mono:ui-monospace,SFMono-Regular,Menlo,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#0f0f0e;--surface:#181817;--inset:#131312;--rule:#2a2a28;--text:#ededeb;--muted:#9a9a96;--faint:#5e5e5a;--ok:#4cc38a;--bad:#f0685e}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:760px;margin:0 auto;padding:28px 20px 64px}
a{color:inherit}
h1{font-size:22px;line-height:1.25;letter-spacing:-0.01em;margin:0}
h2{font:600 11px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--muted);margin:32px 0 10px}
h3{font-size:16px;margin:16px 0 6px}h4{font-size:15px;margin:14px 0 4px}
.dim{color:var(--muted);font-size:13px;margin:4px 0 0}
.you{margin:22px 0 14px auto;max-width:86%;width:fit-content;background:var(--inset);border-radius:16px;padding:9px 14px;white-space:pre-wrap;overflow-wrap:anywhere}
.msg{margin:10px 0;overflow-wrap:anywhere}
.msg p{margin:0 0 10px}.msg ul,.msg ol{margin:0 0 10px;padding-left:22px}
code{font-family:var(--mono);font-size:13px}
.msg :not(pre)>code{background:var(--inset);border-radius:4px;padding:1px 4px}
pre{background:var(--inset);border:1px solid var(--rule);border-radius:10px;padding:10px 12px;overflow:auto;margin:0 0 10px;line-height:1.45}
.tbl{overflow:auto;margin:0 0 10px}table{border-collapse:collapse;font-size:14px}th,td{border-bottom:1px solid var(--rule);padding:5px 10px 5px 0;text-align:left;vertical-align:top}
details{margin:8px 0}
summary{cursor:pointer;color:var(--muted);font-size:13px;list-style:none;display:flex;gap:8px;align-items:baseline}
summary::-webkit-details-marker{display:none}
summary::before{content:"›";display:inline-block;transition:transform .12s}
details[open]>summary::before{transform:rotate(90deg)}
.steps{border-left:2px solid var(--rule);margin:6px 0 6px 3px;padding-left:12px}
.st{color:var(--muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st b{font-weight:500;color:var(--text)}
.note{color:var(--muted);font-size:13px;border-left:2px solid var(--rule);padding:2px 0 2px 12px;margin:10px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.second{border:1px solid var(--rule);border-radius:12px;padding:10px 14px;margin:12px 0;background:var(--surface)}
.second>b{font:600 11px/1 var(--mono);letter-spacing:.09em;text-transform:uppercase;color:var(--muted);display:block;margin-bottom:6px}
.card{border:1px solid var(--rule);border-radius:12px;background:var(--surface);padding:12px 16px}
.pic{display:block;max-width:100%;border-radius:10px;border:1px solid var(--rule);margin:6px 0 6px auto}
.file summary{color:var(--text);font-family:var(--mono);font-size:13px}
.file .pm{margin-left:auto;font-family:var(--mono);font-size:12px}
.a{color:var(--ok)}.d{color:var(--bad)}
.diff{background:var(--inset);border:1px solid var(--rule);border-radius:10px;overflow:auto;margin:6px 0 0;padding:8px 0;font:12px/1.5 var(--mono)}
.diff div{padding:0 12px;white-space:pre;min-height:1.5em}
.diff .h{color:var(--muted)}
.diff .a{background:color-mix(in srgb,var(--ok) 12%,transparent);color:inherit}
.diff .d{background:color-mix(in srgb,var(--bad) 12%,transparent);color:inherit}
footer{margin-top:44px;color:var(--faint);font-size:12px}
`.trim().replace(/\n/g, '');

/** Split git's diff into its files. */
function diffParts(text: string): { path: string; adds: number; dels: number; lines: string[] }[] {
  const out: { path: string; adds: number; dels: number; lines: string[] }[] = [];
  let hunk = false;
  for (const line of text.replace(/\n+$/, '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const i = line.lastIndexOf(' b/');
      out.push({ path: i >= 0 ? line.slice(i + 3) : line.slice(11), adds: 0, dels: 0, lines: [] });
      hunk = false;
      continue;
    }
    const f = out[out.length - 1];
    if (!f) continue;
    if (line.startsWith('@@')) { hunk = true; f.lines.push(line); }
    else if (!hunk) { if (line.startsWith('Binary files')) f.lines.push('Binary file'); }
    else {
      if (line.startsWith('+')) f.adds++; else if (line.startsWith('-')) f.dels++;
      f.lines.push(line);
    }
  }
  return out;
}

const kb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** The page. Pure: the same input gives the same bytes. */
export function renderSnapshot(inp: SnapInput): Snapshot {
  const notes: string[] = [];
  let redactions = 0;
  const clean = (s: string) => { const r = redact(s, inp.private); redactions += r.count; return r.text; };
  const imageMax = inp.imageMax ?? 600 * 1024, imagesMax = inp.imagesMax ?? 1536 * 1024, diffMax = inp.diffMax ?? 300 * 1024;
  let imageBytes = 0, left = 0;

  const atts = (list: SnapAtt[] | undefined): string => (list ?? []).map((a) => {
    const name = esc(clean(String(a.name ?? 'file')));
    if (IMG.test(String(a.mime))) {
      let data: Buffer | null = null;
      try { data = inp.load?.(a) ?? null; } catch { data = null; }
      if (data && data.length <= imageMax && imageBytes + data.length <= imagesMax) {
        imageBytes += data.length;
        return `<img class="pic" alt="${name}" src="data:${a.mime};base64,${data.toString('base64')}">`;
      }
      left++;
      return `<div class="note">Picture not included: ${name}${data ? ` (${kb(data.length)})` : ''}</div>`;
    }
    left++;
    return `<div class="note">Attached file not included: ${name}</div>`;
  }).join('');

  const title = clean(inp.title).split('\n')[0].slice(0, 200);
  const meta = inp.meta.filter(Boolean).map((m) => esc(clean(m))).join(' · ');
  const body: string[] = [];
  const you = (text: string, list?: SnapAtt[]) => { body.push(`<div class="you">${esc(clean(text))}</div>${atts(list)}`); };
  you(inp.prompt, inp.attachments);

  let steps: { text: string; tool: boolean }[] = [];
  const flush = () => {
    if (!steps.length) return;
    body.push(`<details><summary>${steps.length} ${steps.length === 1 ? 'step' : 'steps'}</summary><div class="steps">${steps.map((s) => stepLine(clean(s.text), s.tool)).join('')}</div></details>`);
    steps = [];
  };
  for (const e of inp.events) {
    if (e.kind === 'tool' || e.kind === 'step') { steps.push({ text: e.text, tool: e.kind === 'tool' }); continue; }
    // Routing, status, housekeeping, approvals and the to-do list stay private.
    if (['route', 'status', 'info', 'approval', 'todo', 'result'].includes(e.kind)) continue;
    flush();
    if (e.kind === 'user') you(e.text, e.attachments);
    else if (e.kind === 'review') body.push(`<div class="second"><b>Second opinion</b><div class="msg">${md(clean(e.text))}</div></div>`);
    else if (e.kind === 'error' || e.kind === 'limit') body.push(`<div class="note">${esc(clean(e.text).split('\n').slice(0, 12).join('\n'))}</div>`);
    else body.push(`<div class="msg">${md(clean(e.text))}</div>`);
  }
  flush();
  if (inp.result) body.push(`<h2>Result</h2><div class="card msg">${md(clean(inp.result))}</div>`);

  if (inp.diff && inp.diff.trim()) {
    const files = diffParts(clean(inp.diff));
    const adds = files.reduce((s, f) => s + f.adds, 0), dels = files.reduce((s, f) => s + f.dels, 0);
    let used = 0, cut = 0;
    const parts = files.map((f) => {
      const head = `<summary><span>${esc(f.path)}</span><span class="pm"><span class="a">+${f.adds}</span> <span class="d">−${f.dels}</span></span></summary>`;
      const size = f.lines.reduce((s, l) => s + l.length + 1, 0);
      if (used + size > diffMax) { cut++; return `<details class="file">${head}<div class="note">Too long to include here.</div></details>`; }
      used += size;
      const rows = f.lines.map((l) => `<div${l.startsWith('@@') ? ' class="h"' : l.startsWith('+') ? ' class="a"' : l.startsWith('-') ? ' class="d"' : ''}>${esc(l) || ' '}</div>`).join('');
      return `<details class="file">${head}<div class="diff">${rows}</div></details>`;
    });
    if (cut) notes.push(`${cut} ${cut === 1 ? 'file is' : 'files are'} too long to show in full; only ${cut === 1 ? 'its name appears' : 'their names appear'}.`);
    body.push(`<h2>Changes</h2><p class="dim">${files.length} ${files.length === 1 ? 'file' : 'files'} · <span class="a">+${adds}</span> <span class="d">−${dels}</span></p>${parts.join('')}`);
  }
  if (left) notes.push(`${left} attached ${left === 1 ? 'file is' : 'files are'} left out (only small pictures are included).`);
  if (redactions) notes.push(`${redactions} ${redactions === 1 ? 'thing that looks' : 'things that look'} private (a key, a token, a local address or a folder on your Mac) ${redactions === 1 ? 'was' : 'were'} hidden.`);

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
<h1>${esc(title)}</h1>
<p class="dim">${meta}</p>
${body.join('\n')}
<footer>A shared conversation. This page is a copy made when it was shared; it does not update.</footer>
</main>
</body>
</html>
`;
  return { html, bytes: Buffer.byteLength(html), redactions, notes };
}
