// The markdown agents write, as HTML: fenced code, headings, lists inside lists, quotes, tables, and bold, code and
// links inside a line. Everything is escaped, so nothing an agent prints can become markup. Pure, so it can be tested
// (test/markdown.test.ts); the apps' copy is MD in app/Switchboard/Transcript.swift and Span in Copying.swift.
(() => {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const count = (s, c) => s.split(c).length - 1;
  const A = (url) => `<a href="${esc(url)}" target="_blank" rel="noopener">`;

  const WEB = /https?:\/\/[^\s<>"'`\]\u0001]+/g;
  /** A web address written out in a sentence, and the punctuation after it. */
  function address(url) {
    let end = url.length;
    for (let s = url; /[.,;:!?*_~]$/.test(s) || (s.endsWith(')') && count(s, ')') > count(s, '(')); s = url.slice(0, end)) end--;
    return [url.slice(0, end), url.slice(end)];
  }
  /** What someone typed: no markdown in it, only its web addresses are links. */
  function typed(src) {
    let out = '', at = 0;
    for (const m of String(src).matchAll(WEB)) {
      const [to] = address(m[0]);
      out += esc(src.slice(at, m.index)) + A(to) + esc(to) + '</a>';
      at = m.index + to.length;
    }
    return out + esc(src.slice(at));
  }

  /** A line (or a paragraph's lines) of it. */
  function inline(src) {
    // What is finished is put aside, so the rules after it don't look inside.
    const held = [], hold = (html) => `\u0001${held.push(html) - 1}\u0001`;
    const s = String(src).replace(/\u0001/g, '')
      .replace(/(?<!`)(`+)(?!`)([^]*?[^`])\1(?!`)/g, (_, t, code) => hold(`<code>${esc(/^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code)}</code>`))
      .replace(/\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g, (_, words, url) => hold(A(url)) + (words.includes('://') ? hold(esc(words)) : words) + hold('</a>'))
      // A link to a file on the Mac it ran on can't open here: its words, with the path as a tooltip.
      .replace(/\[([^\]\n]+)\]\(((?:~|\.{0,2}\/|file:)[^)\n]*|[\w.-]+\/[^)\s]*)\)/g, (_, words, path) => hold(`<span class="path" title="${esc(path)}">`) + words + hold('</span>'))
      .replace(WEB, (url) => { const [to, after] = address(url); return hold(A(to) + esc(to) + '</a>') + after; });
    return esc(s)
      .replace(/\*\*\*(\S(?:[^\n]*?\S)?)\*\*\*/g, '<b><em>$1</em></b>')
      .replace(/\*\*(\S(?:[^\n]*?\S)?)\*\*/g, '<b>$1</b>')
      .replace(/~~(\S(?:[^\n]*?\S)?)~~/g, '<s>$1</s>')
      .replace(/(^|[^*\w])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w])_([^_\s](?:[^_\n]*[^_\s])?)_(?!\w)/g, '$1<em>$2</em>')
      .replace(/\n/g, '<br>')
      .replace(/\u0001(\d+)\u0001/g, (_, i) => held[i]);
  }

  // Items carry their number, so a list that code or a blank line cuts in two goes on counting, here and when only
  // part of it is copied.
  function list(items) {
    let out = '';
    const open = []; // the lists that are open, outermost first: { tag, depth }
    const shut = (depth) => { while (open.length && open.at(-1).depth > depth) out += `</li></${open.pop().tag}>`; };
    for (const { n, text, depth } of items) {
      const tag = n ? 'ol' : 'ul';
      shut(depth);
      if (open.at(-1)?.depth === depth && open.at(-1).tag !== tag) shut(depth - 1);
      if (open.at(-1)?.depth === depth) out += '</li>';
      else { out += `<${tag}>`; open.push({ tag, depth }); }
      out += `<li${n ? ` value="${Number(n)}"` : ''}>${inline(text)}`;
    }
    shut(-1);
    return out;
  }

  // "\|" is a bar in the cell, not its end.
  const cells = (row) => row.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => inline(c.trim().replace(/\\\|/g, '|')));

  function prose(src, copy) {
    const out = [];
    let para = [], quote = [], items = [], table = [];
    // Where the lists that are open start, and whether a blank line came after the last item: the list goes on if
    // another item or an indented line follows.
    let indents = [], gap = false;
    const end = () => {
      if (para.length) out.push(`<p>${inline(para.join('\n'))}</p>`);
      if (quote.length) out.push(`<blockquote>${inline(quote.join('\n').trim())}</blockquote>`);
      if (items.length) out.push(list(items));
      const rows = table.filter((r) => !/^[\s|:-]+$/.test(r)).map(cells);
      if (rows.length) out.push(`<div class="box">${copy('table')}<div class="tbl"><table>${rows.map((r, i) => `<tr>${r.map((c) => i ? `<td${c.replace(/<[^>]*>|&\w+;/g, '').length <= 32 ? ' class="short"' : ''}>${c}</td>` : `<th>${c}</th>`).join('')}</tr>`).join('')}</table></div></div>`);
      para = []; quote = []; items = []; table = []; indents = []; gap = false;
    };
    for (const line of src.split('\n')) {
      let m;
      if ((m = line.match(/^\s{0,3}> ?(.*)$/))) { if (!quote.length) end(); quote.push(m[1]); continue; }
      if (quote.length) end();
      if (!line.trim()) { if (items.length) gap = true; else end(); }
      else if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { end(); const h = m[1].length < 3 ? 'h3' : 'h4'; out.push(`<${h}>${inline(m[2])}</${h}>`); }
      else if ((m = line.match(/^(\s*)(?:[-*•]|(\d+)[.)])\s+(.*)$/))) {
        const indent = m[1].replace(/\t/g, '    ').length;
        while (indents.length > 1 && indent < indents.at(-1)) indents.pop();
        if (indents.length && indent >= indents.at(-1) + 2) indents.push(indent);
        // Bullets after numbers are a new list, unless they are inside one.
        const first = items.findLast((i) => !i.depth);
        if (indents.length < 2 && first && !first.n !== !m[2]) end();
        if (!items.length) { end(); indents = [indent]; }
        gap = false;
        items.push({ n: m[2], text: m[3], depth: indents.length - 1 });
      }
      else if (/^\s*\|.*\|\s*$/.test(line)) { if (!table.length) end(); table.push(line); }
      else if (items.length && /^\s{2,}\S/.test(line)) { items.at(-1).text += (gap ? '\n' : ' ') + line.trim(); gap = false; }
      else { if (items.length || table.length) end(); para.push(line.trim()); }
    }
    end();
    return out.join('');
  }

  /** `copy(what)`: the button on a block of code or a table, as HTML. */
  function md(src, copy = () => '') {
    let indent = 0;
    return String(src).replace(/\r\n/g, '\n').split('```').map((part, i) => {
      // A fence inside a list is indented, and so is its code.
      if (!(i % 2)) { indent = part.match(/ *$/)[0].length; return prose(part, copy); }
      const nl = part.indexOf('\n');
      let code = nl >= 0 && !/\s/.test(part.slice(0, nl).trim()) ? part.slice(nl + 1) : part;
      if (indent) code = code.split('\n').map((l) => l.replace(new RegExp(`^ {1,${indent}}`), '')).join('\n');
      return `<div class="box">${copy('code')}<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre></div>`;
    }).join('');
  }

  globalThis.markdown = { md, inline, typed, esc };
})();
