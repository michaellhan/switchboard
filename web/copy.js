// What lands on the clipboard from a conversation, the same as in the apps (app/Switchboard/Copying.swift): HTML that
// says what is a heading, a list or a table and nothing about fonts or colours, so a document, a mail or a spreadsheet
// shows it in its own; and plain text without the markdown, for a chat or a terminal. Code is copied as the code alone.
// Left to itself a browser copies the page's dark theme along with the words.
// The first half only reads nodes and is tested (test/markdown.test.ts); the second puts it on the page.
(() => {
  const { md, esc } = globalThis.markdown;
  const LINE = new Set(['A', 'B', 'STRONG', 'EM', 'I', 'S', 'DEL', 'CODE', 'SPAN', 'BR', 'SMALL', 'KBD', 'TIME', 'LABEL', 'MARK', 'SUB', 'SUP', 'U']);
  const SKIP = new Set(['BUTTON', 'SVG', 'SCRIPT', 'STYLE', 'TEXTAREA', 'INPUT', 'SELECT', 'TEMPLATE', 'IMG']);
  const attr = (n, name) => n.getAttribute?.(name) ?? null;
  const tag = (n) => String(n.tagName || '').toUpperCase();
  const skipped = (n) => SKIP.has(tag(n)) || attr(n, 'hidden') !== null || (tag(n) === 'DETAILS' && attr(n, 'open') === null);
  const textOf = (n) => n.nodeType === 3 ? n.data : [...n.childNodes].map(textOf).join('');

  // ---- what a piece of the page says: { k: 'p' | 'big' | 'h' | 'quote' | 'li' | 'code' | 'table', spans, … } ----
  function read(root) {
    const parts = [];
    let line = [];
    const put = (text, look) => {
      const last = line.at(-1);
      if (last && ['b', 'i', 's', 'code', 'link'].every((x) => last[x] === look[x])) last.text += text;
      else if (text) line.push({ ...look, text });
    };
    const trimmed = (spans) => {
      if (spans.length) { spans[0].text = spans[0].text.replace(/^\s+/, ''); spans.at(-1).text = spans.at(-1).text.replace(/\s+$/, ''); }
      return spans.filter((s) => s.text);
    };
    const flush = (k = 'p', more = {}) => {
      const spans = trimmed(line);
      line = [];
      if (spans.length) parts.push({ k, spans, ...more });
    };
    function words(n, look, typed) {
      if (n.nodeType === 3) return put(typed ? n.data : n.data.replace(/\s+/g, ' '), look);
      if (n.nodeType !== 1 || skipped(n)) return;
      const t = tag(n), href = t === 'A' && attr(n, 'href');
      if (t === 'BR') return put('\n', {});
      look = { ...look };
      if (t === 'B' || t === 'STRONG') look.b = true;
      if (t === 'I' || t === 'EM') look.i = true;
      if (t === 'S' || t === 'DEL') look.s = true;
      if (t === 'CODE') look.code = true;
      if (href && /^https?:/.test(href)) look.link = href;
      for (const c of n.childNodes) words(c, look, typed);
    }
    function cell(n) {
      const outer = line;
      line = [];
      words(n, {});
      const spans = trimmed(line);
      line = outer;
      return spans;
    }
    function rows(n) { return [...n.childNodes].flatMap((c) => tag(c) === 'TR' ? [Object.assign([...c.childNodes].filter((x) => /^T[HD]$/.test(tag(x))).map(cell), { head: c.childNodes[0] && tag(c.childNodes[0]) === 'TH' })] : c.nodeType === 1 ? rows(c) : []); }
    function list(n, depth) {
      let number = Number(attr(n, 'start') || 1);
      for (const li of n.childNodes) {
        if (tag(li) !== 'LI') continue;
        const marker = tag(n) === 'OL' ? `${number = Number(attr(li, 'value') || number)}.` : '-';
        number++;
        let said = false;
        const item = () => { const before = parts.length; flush(said ? 'p' : 'li', said ? {} : { marker, depth }); said ||= parts.length > before; };
        for (const c of li.childNodes) {
          if (/^[OU]L$/.test(tag(c))) { item(); list(c, depth + 1); }
          else if (c.nodeType === 1 && !LINE.has(tag(c)) && !skipped(c)) { item(); block(c, depth); }
          else words(c, {});
        }
        item();
      }
    }
    function block(n, depth = 0) {
      const t = tag(n);
      if (skipped(n)) return;
      flush();
      if (t === 'PRE') parts.push({ k: 'code', text: textOf(n) });
      else if (t === 'TABLE') { const r = rows(n).filter((x) => x.length); if (r.length) parts.push({ k: 'table', rows: r }); }
      else if (t === 'OL' || t === 'UL') list(n, depth);
      else {
        const typed = / you /.test(` ${attr(n, 'class') || ''} `);
        for (const c of n.childNodes) {
          if (c.nodeType === 1 && !LINE.has(tag(c))) block(c, depth);
          else words(c, {}, typed);
        }
        flush({ H1: 'big', H2: 'big', H3: 'big', H4: 'h', H5: 'h', H6: 'h', BLOCKQUOTE: 'quote' }[t], typed ? { typed } : {});
      }
    }
    block(root);
    return parts;
  }

  /** Blocks a blank line apart, and a list's items on lines of their own. */
  const join = (parts, text) => parts.map((p, i) => (i ? (p.k === 'li' && parts[i - 1].k === 'li' ? '\n' : '\n\n') : '') + text(p)).join('');
  /** `addresses`: a link's goes behind its words. Off for a selection, which is copied as it reads. */
  function plain(parts, addresses = true) {
    const words = (spans) => spans.map((s) => addresses && s.link && s.link !== s.text ? `${s.text} (${s.link})` : s.text).join('');
    return join(parts, (p) => {
      if (p.k === 'code') return p.text;
      // Tabs between cells: a spreadsheet puts them in columns.
      if (p.k === 'table') return p.rows.map((r) => r.map((c) => words(c).replace(/\n/g, ' ')).join('\t')).join('\n');
      if (p.k !== 'li') return words(p.spans);
      const pad = '   '.repeat(p.depth);
      return `${pad}${p.marker} ${words(p.spans).replace(/\n/g, `\n${pad}${' '.repeat(p.marker.length + 1)}`)}`;
    });
  }

  const tagged = (spans) => spans.map((s) => {
    let t = esc(s.text).replace(/\n/g, '<br>');
    if (s.code) t = `<code>${t}</code>`;
    if (s.b) t = `<b>${t}</b>`;
    if (s.i) t = `<i>${t}</i>`;
    if (s.s) t = `<s>${t}</s>`;
    return s.link ? `<a href="${esc(s.link)}">${t}</a>` : t;
  }).join('');
  // Mail and documents draw a table's lines only when it says so itself.
  const CELL = 'border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top';
  /** `part`: words from inside a paragraph, which go into the line they are pasted in. */
  function html(parts, part = false) {
    let out = '<meta charset="utf-8">';
    if (part && parts.length === 1 && parts[0].k === 'p') return out + tagged(parts[0].spans);
    const open = [];
    const shut = (depth) => { while (open.length && open.at(-1).depth > depth) out += `</li></${open.pop().tag}>`; };
    for (const p of parts) {
      if (p.k !== 'li') shut(-1);
      if (p.k === 'p') out += `<p>${tagged(p.spans)}</p>`;
      else if (p.k === 'big') out += `<h2>${tagged(p.spans)}</h2>`;
      else if (p.k === 'h') out += `<h3>${tagged(p.spans)}</h3>`;
      else if (p.k === 'quote') out += `<blockquote>${tagged(p.spans)}</blockquote>`;
      else if (p.k === 'code') out += `<pre><code>${esc(p.text)}</code></pre>`;
      else if (p.k === 'table') out += `<table style="border-collapse:collapse">${p.rows.map((r) => `<tr>${r.map((c) => r.head ? `<th style="${CELL}">${tagged(c)}</th>` : `<td style="${CELL}">${tagged(c)}</td>`).join('')}</tr>`).join('')}</table>`;
      else {
        const t = p.marker === '-' ? 'ul' : 'ol', start = t === 'ol' && p.marker !== '1.' ? ` start="${parseInt(p.marker)}"` : '';
        shut(p.depth);
        if (open.at(-1)?.depth === p.depth && open.at(-1).tag !== t) shut(p.depth - 1);
        if (open.at(-1)?.depth === p.depth) out += '</li>';
        else { out += `<${t}${start}>`; open.push({ tag: t, depth: p.depth }); }
        out += `<li>${tagged(p.spans)}`;
      }
    }
    shut(-1);
    return out;
  }

  /** Code alone, what you typed, or a few words in one look: plain text only, to take on the look of where it goes. */
  const bare = (parts) => parts.every((p) => p.typed) || (parts.length === 1 && (parts[0].k === 'code'
    || (parts[0].k === 'p' && parts[0].spans.length === 1 && !['b', 'i', 's', 'link'].some((x) => parts[0].spans[0][x]))));
  /** Ready for the clipboard: { text, html } with html left out where there is nothing to say with it. */
  const pack = (parts, part = false) => ({ text: plain(parts, !part), ...(bare(parts) ? {} : { html: html(parts, part) }) });

  globalThis.copying = { read, plain, html, pack };
  if (typeof document === 'undefined') return;

  // ---- on the page ----
  /** The selection, if any of it is in a conversation; null leaves it to the browser. */
  function selected() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    let at = range.commonAncestorContainer;
    if (at.nodeType !== 1) at = at.parentElement;
    if (!at || (!at.closest('.msg, .you') && ![...at.querySelectorAll('.msg, .you')].some((n) => range.intersectsNode(n)))) return null;
    if (at.closest('pre')) return { text: range.toString() };
    const box = document.createElement('div');
    box.append(range.cloneContents());
    // Some items of a list, or rows of a table, come without the list or the table.
    const inside = /^(UL|OL|TABLE|TBODY|TR)$/.test(at.tagName);
    for (; /^(UL|OL|TABLE|TBODY|TR)$/.test(at.tagName); at = at.parentElement) { const around = at.cloneNode(false); around.append(...box.childNodes); box.append(around); }
    if (at.closest('.you')) box.className = 'you';
    const parts = read(box);
    return parts.length ? pack(parts, !inside) : null;
  }
  document.addEventListener('copy', (e) => {
    if (e.defaultPrevented || e.target.closest?.('textarea, input, [contenteditable]')) return;
    const got = selected();
    if (!got) return;
    e.clipboardData.setData('text/plain', got.text);
    if (got.html) e.clipboardData.setData('text/html', got.html);
    e.preventDefault();
  });

  // The dashboard is usually opened over plain http on the tailnet, where the clipboard API is off: fall back to the
  // old copy command, which works anywhere.
  async function put(got) {
    if (navigator.clipboard && isSecureContext) {
      try {
        if (!got.html || !globalThis.ClipboardItem) await navigator.clipboard.writeText(got.text);
        else await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([got.text], { type: 'text/plain' }), 'text/html': new Blob([got.html], { type: 'text/html' }) })]);
        return true;
      } catch {}
    }
    const ta = document.createElement('textarea'), was = document.activeElement;
    ta.value = got.text; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    ta.addEventListener('copy', (e) => {
      e.clipboardData.setData('text/plain', got.text);
      if (got.html) e.clipboardData.setData('text/html', got.html);
      e.preventDefault(); e.stopPropagation();
    });
    document.body.append(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    was?.focus?.({ preventScroll: true });
    return ok;
  }
  const parsed = (src) => { const t = document.createElement('template'); t.innerHTML = md(src); return read(t.content); };
  globalThis.copyText = (text) => put({ text });
  /** An agent's message, formatted. `text`: what plain text says instead, the markdown itself for a whole conversation. */
  globalThis.copyRich = (src, text) => { const got = pack(parsed(src)); return put(text == null ? got : { ...got, text }); };
  globalThis.copyPlain = (src) => put({ text: plain(parsed(src)) });
  globalThis.copyNode = (n) => put(pack(read(n)));
})();
