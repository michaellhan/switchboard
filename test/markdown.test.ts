// The dashboard's markdown (web/markdown.js) and what copying it puts on the clipboard (web/copy.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore plain browser scripts; they only set globals
import '../web/markdown.js';
// @ts-ignore
import '../web/copy.js';

const { md, inline, typed } = (globalThis as any).markdown;
const { read, plain, html, pack } = (globalThis as any).copying;

// Just enough of a page to read: copy.js only looks at tags, attributes and text.
function page(src: string): any {
  const root: any = { nodeType: 11, childNodes: [] }, open = [root];
  const text = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  for (const [, shut, name, attrs, words] of src.matchAll(/<(\/?)([a-z][a-z0-9]*)((?:\s[^>]*)?)>|([^<]+)/g)) {
    if (words) open.at(-1).childNodes.push({ nodeType: 3, data: text(words), childNodes: [] });
    else if (shut) { assert.equal(open.at(-1).tagName, name.toUpperCase(), `</${name}> in ${src}`); open.pop(); }
    else {
      const a = Object.fromEntries([...attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], text(m[2] || '')]));
      const n = { nodeType: 1, tagName: name.toUpperCase(), childNodes: [], getAttribute: (k: string) => a[k] ?? null };
      open.at(-1).childNodes.push(n);
      if (name !== 'br') open.push(n);
    }
  }
  assert.equal(open.length, 1, src);
  return root;
}
const copied = (src: string, part = false) => pack(read(page(md(src, (what: string) => `<button class="cp" data-cp="${what}">Copy</button>`))), part);
const META = '<meta charset="utf-8">';

test('markdown: bold, code, links and bare addresses inside a line', () => {
  assert.equal(inline('**`a.ts`** and *so* ~~old~~ _new_, not snake_case_name or 2 * 3 * 4'), '<b><code>a.ts</code></b> and <em>so</em> <s>old</s> <em>new</em>, not snake_case_name or 2 * 3 * 4');
  const a = (u: string, t = u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`;
  assert.equal(inline('see https://x.dev/a_b?c=1&d=2. (or https://x.dev/w_(y))'), `see ${a('https://x.dev/a_b?c=1&amp;d=2')}. (or ${a('https://x.dev/w_(y)')})`);
  assert.equal(inline('[the **run**](https://x.dev/r) [https://x.dev](https://x.dev) `https://x.dev`'), `${a('https://x.dev/r', 'the <b>run</b>')} ${a('https://x.dev')} <code>https://x.dev</code>`);
  assert.equal(inline('[a.ts](src/a.ts)'), '<span class="path" title="src/a.ts">a.ts</span>');
  assert.equal(inline('an open ` stays'), 'an open ` stays');
  assert.equal(typed('**as typed** <b> https://x.dev/a?b&c, ok'), `**as typed** &lt;b&gt; ${a('https://x.dev/a?b&amp;c')}, ok`);
});

test('markdown: nothing an agent writes becomes markup', () => {
  for (const bad of ['<img src=x onerror=alert(1)>', '`<b>`', '[x](https://a.b/"onclick="y)', '[<i>](https://a.b)', '| <u> |\n|---|\n| <script> |', '```\n</code><script>\n```', '> <b>', '- <b>', '# <b>', '\u00010\u0001 <b>', '[t](src/"><b>)']) {
    const tags = [...md(bad).matchAll(/<\/?([a-z0-9]+)([^>]*)>/g)];
    assert.ok(tags.every(([, t, rest]) => /^(p|code|pre|a|div|table|tr|t[hd]|blockquote|ul|li|h3|span)$/.test(t) && !/ on\w+=/.test(rest.replace(/"[^"]*"/g, '""'))), md(bad));
    page(md(bad));
  }
});

test('markdown: numbers go on past blank lines and code, and lists nest', () => {
  const out = md('1. one\n\n2. two:\n   - a\n   - b\n     more\n3. run:\n   ```sh\n   ls\n     -la\n   ```\n4. done');
  assert.equal(out, '<ol><li value="1">one</li><li value="2">two:<ul><li>a</li><li>b more</li></ul></li><li value="3">run:</li></ol>'
    + '<div class="box"><pre><code>ls\n  -la</code></pre></div><ol><li value="4">done</li></ol>');
  assert.equal(md('1. one\n- two'), '<ol><li value="1">one</li></ol><ul><li>two</li></ul>');
  assert.equal(md('> a\n> b\nc'), '<blockquote>a<br>b</blockquote><p>c</p>');
  assert.equal(md('| a \\| b | c |\n|---|---|\n| 1 | 2 |'), '<div class="box"><div class="tbl"><table><tr><th>a | b</th><th>c</th></tr><tr><td class="short">1</td><td class="short">2</td></tr></table></div></div>');
});

test('copying: an answer is clean text for a chat and clean HTML for a document', () => {
  const got = copied('Took **40 s**, see [the run](https://x.dev/r).\n\n## Why\n\n1. The `key`\n2. Steps:\n   - a\n   - b\n\n| S | T |\n|---|---|\n| in | 8s |\n\n> Thanks\n> you');
  assert.equal(got.text, 'Took 40 s, see the run (https://x.dev/r).\n\nWhy\n\n1. The key\n2. Steps:\n   - a\n   - b\n\nS\tT\nin\t8s\n\nThanks\nyou');
  const cell = (t: string, s: string) => `<${t} style="border:1px solid #bbb;padding:4px 8px;text-align:left;vertical-align:top">${s}</${t}>`;
  assert.equal(got.html, `${META}<p>Took <b>40 s</b>, see <a href="https://x.dev/r">the run</a>.</p><h2>Why</h2><ol><li>The <code>key</code></li><li>Steps:<ul><li>a</li><li>b</li></ul></li></ol>`
    + `<table style="border-collapse:collapse"><tr>${cell('th', 'S')}${cell('th', 'T')}</tr><tr>${cell('td', 'in')}${cell('td', '8s')}</tr></table><blockquote>Thanks<br>you</blockquote>`);
});

test('copying: code, and a few plain words, are text only', () => {
  assert.deepEqual(copied('```ts\nconst a = `b`;\n\n\tif (a < 1) {}\n```'), { text: 'const a = `b`;\n\n\tif (a < 1) {}' });
  assert.deepEqual(copied('just words', true), { text: 'just words' });
  assert.deepEqual(copied('`npm ci`', true), { text: 'npm ci' });
  assert.equal(copied('some **bold** words', true).html, `${META}some <b>bold</b> words`);
});

test('copying: part of a page keeps its numbers and leaves out buttons and what is shut', () => {
  const got = pack(read(page('<div><div class="you">do it\n  now</div><button>Copy</button><details><summary>Ran 3 commands</summary><p>ls</p></details><div class="msg"><ol><li value="3">three</li><li value="4">four</li></ol></div></div>')), true);
  assert.equal(got.text, 'do it\n  now\n\n3. three\n4. four');
  assert.equal(got.html, `${META}<p>do it<br>  now</p><ol start="3"><li>three</li><li>four</li></ol>`);
  assert.deepEqual(pack(read(page('<div class="you">as **typed**</div>')), true), { text: 'as **typed**' });
});
