// The dashboard's own pickers and dialogs, in place of the browser's. Loaded before the page's script, because the
// chips have to work by the time it reads them. The look is web/pick.css.
//
//   <pick-list>  a menu. It is filled and read the way the browser's is: <option>s and <optgroup>s inside, .value,
//                .options, .add(new Option(…)), and `input` and `change` events when the user picks. Setting .value
//                fires nothing. A long list gets a search field.
//   <pick-time>  a time of day, .value "HH:MM": every half hour, and any other time typed ("9:07", "930pm").
//   <pick-date>  a month calendar on the page, .value "YYYY-MM-DD"; days before its `min` can't be picked.
//   <pick-num>   a number with − and +, with min, max and step (what the buttons move by; anything can be typed).
//   sure(title, { note, yes, no, bad })            asks first; resolves to true or false.
//   askFor(title, { value, note, yes, placeholder })  asks for a line of text; resolves to it, or null.
//   tell(message)                                  shows an error until it is read.
(() => {
  const pad = (n) => String(n).padStart(2, '0');

  // ---- times and dates, without the page (test/pick.test.ts) ----
  /** The times that what was typed could mean, as "HH:MM": "9" is 9 in the morning and 9 at night, "930p" only one. */
  function timesFor(typed) {
    const m = typed.toLowerCase().replace(/[\s.]/g, '').match(/^(\d{1,2}):(\d{0,2})([ap]?)m?$|^(\d{1,4})([ap]?)m?$/);
    if (!m) return [];
    const run = m[4] || '', cut = run.length > 2 ? run.length - 2 : run.length;
    const h = Number(m[4] ? run.slice(0, cut) : m[1]), mins = m[4] ? run.slice(cut) : m[2], half = m[3] || m[5];
    const min = Number((mins || '0').length === 1 ? `${mins || '0'}0` : mins);
    if (h > 23 || min > 59 || (half && (h < 1 || h > 12))) return [];
    const at = (hour) => `${pad(hour)}:${pad(min)}`;
    if (half) return [at((h % 12) + (half === 'p' ? 12 : 0))];
    if (h === 0 || h > 12) return [at(h)];
    return h === 12 ? [at(12), at(0)] : [at(h), at(h + 12)];
  }
  const dayOf = (d) => new Date(`${d}T12:00:00Z`);
  const addDays = (d, n) => new Date(dayOf(d).getTime() + n * 864e5).toISOString().slice(0, 10);
  const addMonths = (m, n) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
  /** A month as weeks of days ("YYYY-MM-DD"), Sunday first; "" where a week runs outside it. */
  function weeksOf(month) {
    const lead = dayOf(`${month}-01`).getUTCDay(), len = Number(addDays(`${addMonths(month, 1)}-01`, -1).slice(8));
    const cells = [...Array(lead).fill(''), ...Array.from({ length: len }, (_, i) => `${month}-${pad(i + 1)}`)];
    while (cells.length % 7) cells.push('');
    return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
  }
  /** Where the − and + buttons go from n: to the next multiple of the step, inside the limits. */
  const stepFrom = (n, by, step, min, max) => Math.max(min, Math.min(max, by > 0 ? (Math.floor(n / step) + 1) * step : (Math.ceil(n / step) - 1) * step));

  globalThis.pickParts = { timesFor, addDays, addMonths, weeksOf, stepFrom };
  if (typeof document === 'undefined') return; // under test

  const html = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const svg = (d, cls = '') => `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  const CHEV = 'M4.5 6.5L8 10l3.5-3.5', TICK = 'M3.5 8.5l3 3 6-7', LOOK = 'M10 10l3.5 3.5M11 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z';
  const FINE_PTR = matchMedia('(pointer: fine)');
  const LONG = 14; // a list longer than this gets a search field
  const fire = (el) => { for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true })); };
  const plain = (e) => !e.metaKey && !e.ctrlKey && !e.altKey;

  // ---- the list that opens ----
  // One at a time. It sits in the top layer, inside the dialog its button is in (if any): anything outside an open
  // dialog can't be clicked.
  let up = null; // { host, panel, list, q, rows, at, typed, typedAt }
  let serial = 0;

  function shut(refocus) {
    if (!up) return;
    const { host, panel } = up;
    up = null;
    host.setAttribute('aria-expanded', 'false');
    host.removeAttribute('aria-controls');
    host.removeAttribute('aria-activedescendant');
    if (refocus) host.focus({ preventScroll: true });
    panel.remove();
  }
  function show(host, typed = '') {
    shut();
    const id = `pick-${++serial}`, panel = document.createElement('div'), all = host.rows('');
    panel.className = 'pick-pop';
    panel.popover = 'manual';
    const find = host.finds || all.filter((r) => !r.head).length > LONG;
    panel.innerHTML = `${find ? `<label class="pick-find">${svg(LOOK)}<input class="pick-q" type="text" role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="${id}" aria-label="${html(host.finds || 'Search')}" placeholder="${html(host.finds || 'Search')}" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done"></label>` : ''}<div class="pick-rows" role="listbox" id="${id}" aria-label="${html(host.getAttribute('aria-label') || '')}"></div>`;
    up = { host, panel, id, list: panel.querySelector('.pick-rows'), q: panel.querySelector('.pick-q'), rows: [], at: -1, typed: '', typedAt: 0 };
    (host.closest('dialog') || document.body).append(panel);
    panel.showPopover();
    host.setAttribute('aria-expanded', 'true');
    host.setAttribute('aria-controls', id);
    fill();
    // Which side of the button it opens on stays put while the list gets shorter.
    const r = host.getBoundingClientRect(), v = visualViewport;
    const below = v.offsetTop + v.height - r.bottom, above = r.top - v.offsetTop;
    up.over = below < Math.min(panel.offsetHeight + 14, 240) && above > below;
    place();
    centre();
    // On a touch screen the search field waits for a tap, so the keyboard doesn't cover the list.
    if (up.q && (FINE_PTR.matches || typed)) up.q.focus({ preventScroll: true }); else host.focus({ preventScroll: true });
    if (up.q) {
      up.q.addEventListener('input', (e) => { e.stopPropagation(); fill(up.q.value); place(); });
      up.q.addEventListener('change', (e) => e.stopPropagation());
      if (typed) { up.q.value = typed; fill(typed); place(); }
    } else if (typed) jump(typed);
    panel.addEventListener('keydown', keys);
    panel.addEventListener('focusout', left);
    panel.addEventListener('mousedown', (e) => { if (!e.target.closest('.pick-find')) e.preventDefault(); }); // the focus stays where it is
    panel.addEventListener('click', (e) => { const b = e.target.closest('[data-i]'); if (b) take(Number(b.dataset.i)); });
    panel.addEventListener('pointermove', (e) => { const b = e.pointerType === 'mouse' && e.target.closest('[data-i]'); if (b && Number(b.dataset.i) !== up?.at) mark(Number(b.dataset.i)); });
  }
  /** Draws the rows for what is typed. With nothing typed the row that is on is the one to start from. */
  function fill(q = '') {
    const { host, list, id } = up, rows = up.rows = host.rows(q.trim());
    list.innerHTML = rows.map((r, i) => (r.head ? `<div class="pick-head" role="presentation">${html(r.head)}</div>`
      : `<div class="pick-row" role="option" id="${id}-${i}" data-i="${i}" aria-selected="${r.value === host.value}"><span>${html(r.text)}</span>${r.value === host.value ? svg(TICK) : ''}</div>`)).join('')
      || '<div class="pick-none">Nothing matches</div>';
    const on = q.trim() ? -1 : rows.findIndex((r) => !r.head && r.value === host.value);
    mark(on < 0 ? rows.findIndex((r) => !r.head) : on);
  }
  function mark(i, scroll) {
    up.list.querySelector('.at')?.classList.remove('at');
    up.at = i;
    const row = up.list.querySelector(`[data-i="${i}"]`), speaks = up.q || up.host;
    if (!row) return void speaks.removeAttribute('aria-activedescendant');
    row.classList.add('at');
    speaks.setAttribute('aria-activedescendant', row.id);
    if (scroll) row.scrollIntoView({ block: 'nearest' });
  }
  const centre = () => { const row = up.list.querySelector('.at'); if (row) up.list.scrollTop = row.offsetTop - (up.list.clientHeight - row.offsetHeight) / 2; };
  function place() {
    if (!up) return;
    const { host, panel, over } = up, r = host.getBoundingClientRect(), v = visualViewport, gap = 6, edge = 8;
    const top = v.offsetTop + edge, bottom = v.offsetTop + v.height - edge;
    if (!r.width || r.bottom < v.offsetTop || r.top > v.offsetTop + v.height) return shut();
    panel.style.maxHeight = `${Math.max(120, Math.min(352, over ? r.top - gap - top : bottom - r.bottom - gap))}px`;
    panel.style.minWidth = `${Math.max(r.width, 160)}px`;
    panel.style.left = `${Math.max(edge, Math.min(r.left, document.documentElement.clientWidth - panel.offsetWidth - edge))}px`;
    panel.style.top = `${over ? Math.max(top, r.top - gap - panel.offsetHeight) : Math.min(r.bottom + gap, Math.max(top, bottom - panel.offsetHeight))}px`;
  }
  function take(i) {
    const { host, rows } = up, row = rows[i];
    if (!row || row.head) return;
    const was = host.value;
    shut(true);
    if (row.value === was) return;
    host.take(row);
    fire(host);
  }
  function move(by) {
    const can = up.rows.flatMap((r, i) => (r.head ? [] : [i])), n = can.indexOf(up.at);
    if (can.length) mark(can[Math.max(0, Math.min(can.length - 1, n + by))], true);
  }
  // Letters typed on a list with no search field go to the row that starts with them; the same letter again, to the next.
  function jump(ch) {
    const now = Date.now();
    up.typed = now - up.typedAt > 800 ? ch : up.typed + ch;
    up.typedAt = now;
    const same = [...up.typed].every((c) => c === up.typed[0]), want = (same ? up.typed[0] : up.typed).toLowerCase(), n = up.rows.length;
    for (let k = same ? 1 : 0; k <= n; k++) {
      const i = (up.at + k) % n;
      if (!up.rows[i].head && up.rows[i].text.toLowerCase().startsWith(want)) return mark(i, true);
    }
  }
  const letter = (e) => e.key.length === 1 && /[\p{L}\p{N}]/u.test(e.key) && plain(e) && !e.isComposing;
  /** Keys while the list is open, wherever the focus is: on the button or in the search field. */
  function keys(e) {
    if (!up || !(plain(e) || /^Arrow|^Escape$/.test(e.key))) return;
    const inQ = e.target === up.q, done = () => e.preventDefault();
    e.stopPropagation(); // none of these are the page's shortcuts
    if (e.isComposing) return;
    if (e.key === 'Escape') { done(); shut(true); }
    else if (e.key === 'Tab') shut(true); // and the Tab goes on from the button
    else if (e.key === 'Enter' || (e.key === ' ' && !inQ)) { done(); if (up.at >= 0) take(up.at); }
    else if (e.key === 'ArrowDown') { done(); move(1); }
    else if (e.key === 'ArrowUp') { done(); move(-1); }
    else if (e.key === 'PageDown') { done(); move(8); }
    else if (e.key === 'PageUp') { done(); move(-8); }
    else if ((e.key === 'Home' || e.key === 'End') && !(inQ && up.q.value)) { done(); move(e.key === 'Home' ? -1e6 : 1e6); }
    else if (letter(e) && !inQ) { if (up.q) up.q.focus({ preventScroll: true }); else { done(); jump(e.key); } }
  }
  function left(e) { if (up && e.relatedTarget && e.relatedTarget !== up.host && !up.panel.contains(e.relatedTarget)) shut(); }
  addEventListener('pointerdown', (e) => {
    if (!up || up.panel.contains(e.target) || up.host.contains(e.target)) return;
    shut();
    // A click beside a dialog closes the dialog; this one was only meant to close the list.
    if (e.target.matches?.('dialog')) {
      const eat = (c) => c.stopPropagation();
      addEventListener('click', eat, { capture: true, once: true });
      addEventListener('pointerup', () => setTimeout(() => removeEventListener('click', eat, true), 50), { once: true });
    }
  }, true);
  addEventListener('scroll', (e) => { if (up && !up.panel.contains(e.target)) place(); }, { capture: true, passive: true });
  addEventListener('resize', place);
  visualViewport.addEventListener('resize', place);
  visualViewport.addEventListener('scroll', place);
  addEventListener('hashchange', () => shut());

  // ---- the button it opens from: the element itself, so `hidden`, classes, a title and focus work on it as before ----
  class Pick extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' }).innerHTML = `<style>
        span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        svg { flex: none; width: 14px; height: 14px; opacity: 0.55; transition: transform 0.15s; }
        :host([aria-expanded="true"]) svg { transform: rotate(180deg); }
        @media (prefers-reduced-motion: reduce) { svg { transition: none; } }
      </style><span></span>${svg(CHEV)}`;
      this.addEventListener('click', () => (this.open ? shut(true) : show(this)));
      this.addEventListener('keydown', (e) => {
        if (this.open) return keys(e);
        const opens = (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.metaKey && !e.ctrlKey;
        if (!opens && !letter(e)) return;
        e.preventDefault(); e.stopPropagation();
        show(this, opens ? '' : e.key);
      });
      this.addEventListener('focusout', left);
    }
    connectedCallback() {
      for (const [k, v] of Object.entries({ tabindex: '0', role: 'combobox', 'aria-haspopup': 'listbox', 'aria-expanded': 'false' })) if (!this.hasAttribute(k)) this.setAttribute(k, v);
      this.draw();
    }
    disconnectedCallback() { if (this.open) shut(); }
    get open() { return !!up && up.host === this; }
    draw() { const s = this.shadowRoot.querySelector('span'), t = this.label(); if (s.textContent !== t) s.textContent = t; }
  }

  class PickList extends Pick {
    #on = null; #blank = null; #seen;
    connectedCallback() {
      super.connectedCallback();
      // Options come, go and are renamed while the page runs; an open list keeps up with them.
      this.#seen ??= new MutationObserver(() => { this.draw(); if (this.open) { const q = up.q ? up.q.value : '', top = up.list.scrollTop; fill(q); up.list.scrollTop = top; place(); } });
      this.#seen.observe(this, { childList: true, characterData: true, subtree: true });
    }
    disconnectedCallback() { super.disconnectedCallback(); this.#seen.disconnect(); }
    get options() { return [...this.querySelectorAll('option')]; }
    add(option) { this.append(option); }
    // The one that is on: the last one set, else the one marked `selected`, else the first. Set to something it
    // doesn't offer, none is, until its options change.
    #now() {
      if (this.#on && this.contains(this.#on)) return this.#on;
      const all = this.options;
      if (this.#blank && this.#blank.length === all.length && all.every((o, i) => o === this.#blank[i])) return null;
      return all.findLast((o) => o.defaultSelected) || all[0] || null;
    }
    get value() { const o = this.#now(); return o ? o.value : ''; }
    set value(v) {
      const all = this.options;
      this.#on = all.find((o) => o.value === String(v)) || null;
      this.#blank = this.#on ? null : all;
      this.draw();
      if (this.open) fill(up.q ? up.q.value : '');
    }
    label() { const o = this.#now(); return o ? o.text : ''; }
    take(row) { this.value = row.value; }
    /** What to show for what is typed: every word of it has to be in an option or the name of its group. */
    rows(q) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean), out = [];
      let group = null;
      for (const o of this.options) {
        const g = o.parentElement.matches('optgroup') ? o.parentElement.label : '', hay = `${o.text} ${g}`.toLowerCase();
        if (!words.every((w) => hay.includes(w))) continue;
        if (g && g !== group) out.push({ head: g });
        group = g;
        out.push({ value: o.value, text: o.text });
      }
      return out;
    }
  }

  const clockText = (t) => new Date(2000, 0, 1, Number(t.slice(0, 2)), Number(t.slice(3))).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  class PickTime extends Pick {
    #v = null;
    finds = 'Type a time, like 9:15';
    get value() { return this.#v ?? (this.getAttribute('value') || '09:00'); }
    set value(v) { this.#v = String(v); this.draw(); }
    label() { return clockText(this.value); }
    take(row) { this.value = row.value; }
    rows(q) {
      const list = q ? timesFor(q) : [...new Set([this.value, ...Array.from({ length: 48 }, (_, i) => `${pad(i >> 1)}:${i % 2 ? '30' : '00'}`)])].sort();
      return list.map((t) => ({ value: t, text: clockText(t) }));
    }
  }

  class PickDate extends HTMLElement {
    #v = null; #month = ''; #at = ''; // the day chosen, the month shown, and the day the arrow keys are on
    connectedCallback() {
      this.setAttribute('role', 'group');
      const from = this.#ok(this.value) ? this.value : this.#min;
      this.#at = from; this.#month = from.slice(0, 7);
      this.draw();
      this.onclick = (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.nav) { this.#month = addMonths(this.#month, Number(b.dataset.nav)); return this.draw(`[data-nav="${b.dataset.nav}"]`); }
        if (b.getAttribute('aria-disabled') === 'true') return;
        this.#at = b.dataset.d;
        const same = this.value === this.#at;
        this.#v = this.#at;
        this.draw('[tabindex="0"]');
        if (!same) fire(this);
      };
      this.onkeydown = (e) => {
        if (!e.target.dataset.d || !plain(e)) return;
        const day = dayOf(this.#at).getUTCDay();
        const to = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, PageUp: -28, PageDown: 28, Home: -day, End: 6 - day }[e.key];
        if (to === undefined) return;
        e.preventDefault(); e.stopPropagation();
        const next = addDays(this.#at, to);
        this.#at = this.#ok(next) ? next : this.#min;
        this.#month = this.#at.slice(0, 7);
        this.draw('[tabindex="0"]');
      };
    }
    get #min() { return this.getAttribute('min') || '0000-01-01'; }
    #ok(d) { return !!d && d >= this.#min; }
    get value() { return this.#v ?? (this.getAttribute('value') || ''); }
    set value(v) { this.#v = String(v); this.#at = this.#ok(this.#v) ? this.#v : this.#min; this.#month = this.#at.slice(0, 7); this.draw(); }
    draw(focus) {
      const say = (d, o) => dayOf(d).toLocaleDateString([], { ...o, timeZone: 'UTC' }), first = `${this.#month}-01`;
      // The day Tab lands on is always one that is on the page.
      if (this.#at.slice(0, 7) !== this.#month) this.#at = this.#ok(first) ? first : this.#min;
      const cell = (d) => {
        if (!d) return '<span role="gridcell"></span>';
        const off = !this.#ok(d), on = d === this.value;
        return `<button type="button" role="gridcell" data-d="${d}" tabindex="${d === this.#at ? 0 : -1}" aria-selected="${on}"${d === this.#min ? ' class="first"' : ''}${off ? ' aria-disabled="true"' : ''} aria-label="${html(say(d, { weekday: 'long', month: 'long', day: 'numeric' }))}${off ? ', past' : ''}">${Number(d.slice(8))}</button>`;
      };
      const weeks = weeksOf(this.#month);
      this.innerHTML = `<div class="pick-mon"><button type="button" data-nav="-1" aria-label="Previous month"${this.#month > this.#min.slice(0, 7) ? '' : ' disabled'}>${svg('M10 3.5L5.5 8l4.5 4.5')}</button><b aria-live="polite">${html(say(first, { month: 'long', year: 'numeric' }))}</b><button type="button" data-nav="1" aria-label="Next month">${svg('M6 3.5L10.5 8 6 12.5')}</button></div>
        <div class="pick-week names" aria-hidden="true">${Array.from({ length: 7 }, (_, i) => `<span>${html(say(`2023-01-0${i + 1}`, { weekday: 'narrow' }))}</span>`).join('')}</div>
        <div role="grid" class="pick-weeks">${weeks.map((w) => `<div class="pick-week" role="row">${w.map(cell).join('')}</div>`).join('')}</div>`;
      if (focus) (this.querySelector(`${focus}:not(:disabled)`) || this.querySelector('[data-d][tabindex="0"]'))?.focus({ preventScroll: true });
    }
  }

  class PickNum extends HTMLElement {
    #was = 0;
    connectedCallback() {
      if (this.firstElementChild) return;
      const n = this.#was = Number(this.getAttribute('value')) || 0, label = html(this.getAttribute('aria-label') || '');
      this.removeAttribute('aria-label');
      this.innerHTML = `<button type="button" tabindex="-1" data-by="-1" aria-label="Less">−</button><input type="text" inputmode="numeric" role="spinbutton" aria-label="${label}" value="${n}" autocomplete="off"><button type="button" tabindex="-1" data-by="1" aria-label="More">+</button>`;
      const box = this.#box;
      const to = (v) => { const same = v === this.#was; box.value = v; this.draw(); if (!same) fire(this); };
      const step = (by) => to(stepFrom(this.#typed(), by, Number(this.getAttribute('step')) || 1, this.#min, this.#max));
      for (const b of this.querySelectorAll('button')) b.onclick = () => step(Number(b.dataset.by));
      box.addEventListener('keydown', (e) => { if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && plain(e)) { e.preventDefault(); step(e.key === 'ArrowUp' ? 1 : -1); } });
      box.addEventListener('focus', () => box.select());
      box.addEventListener('blur', () => to(Math.max(this.#min, Math.min(this.#max, this.#typed()))));
      this.draw();
    }
    get #box() { return this.querySelector('input'); }
    get #min() { return Number(this.getAttribute('min') ?? 0); }
    get #max() { return Number(this.getAttribute('max') ?? 1e6); }
    // What is typed, or the last number there was when that isn't one.
    #typed() { const t = this.#box.value.trim(); return /^\d+$/.test(t) ? Number(t) : this.#was; }
    get value() { return String(this.#typed()); }
    set value(v) { this.#box.value = v; this.draw(); }
    draw() {
      const n = this.#was = this.#typed(), [less, more] = this.querySelectorAll('button');
      less.disabled = n <= this.#min; more.disabled = n >= this.#max;
      for (const [k, v] of Object.entries({ now: n, min: this.#min, max: this.#max })) this.#box.setAttribute(`aria-value${k}`, v);
    }
  }

  for (const [name, type] of Object.entries({ 'pick-list': PickList, 'pick-time': PickTime, 'pick-date': PickDate, 'pick-num': PickNum })) customElements.define(name, type);

  // ---- dialogs ----
  /** A small dialog. Resolves to what `answer` makes of it when the main button is pressed, else to `none`. */
  function askBox({ title, note, yes, no, bad, field, value = '', placeholder = '', none, answer }) {
    return new Promise((done) => {
      const d = document.createElement('dialog'), id = `ask-${++serial}`;
      d.className = 'pick-ask';
      d.setAttribute('aria-labelledby', id);
      d.innerHTML = `<form method="dialog" novalidate><h2 id="${id}">${html(title)}</h2>${note ? `<p>${html(note)}</p>` : ''}${field ? `<input type="text" aria-labelledby="${id}" value="${html(value)}" placeholder="${html(placeholder)}" autocomplete="off">` : ''}
        <div class="pick-acts">${no ? `<button type="button" class="quiet" data-no>${html(no)}</button>` : ''}<button type="submit" class="${bad ? 'quiet bad' : 'ink'}">${html(yes)}</button></div></form>`;
      const end = (v) => { done(v); d.close(); }; // the first answer counts, so the close that follows can't change it
      d.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); end(answer(d)); });
      d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-no]')) end(none); });
      d.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); end(none); } }); // not the page's shortcuts
      d.addEventListener('close', () => { done(none); d.remove(); });
      document.body.append(d);
      d.showModal();
      // Return must not be what deletes something: there the way out has the focus.
      const box = d.querySelector('input');
      if (box) { box.focus(); box.select(); } else d.querySelector(bad ? '[data-no]' : '[type=submit]').focus();
    });
  }
  window.sure = (title, o = {}) => askBox({ title, yes: 'OK', no: 'Cancel', ...o, none: false, answer: () => true });
  window.askFor = (title, o = {}) => askBox({ title, yes: 'Save', no: 'Cancel', ...o, field: true, none: null, answer: (d) => d.querySelector('input').value });
  window.tell = (message) => {
    const s = String(message || 'Something went wrong');
    return askBox({ title: s.charAt(0).toUpperCase() + s.slice(1), yes: 'OK', none: true, answer: () => true });
  };
})();
