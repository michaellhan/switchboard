// Dictation in both composers, and link chips on the user's messages.
// Loaded after the dashboard's own script, whose globals it uses (api, $, esc, ICON, toast, bubble, blocks, open, openLog, loadDetail).
(() => {
  // ---- links read for the agent (src/links.ts): a chip per page under the message that linked to it ----
  // The worker reads the links in a prompt or a message before the agent's turn and tells the daemon each
  // page's title; GET /api/links?task=<id> lists them. A chip opens the page itself in a new tab.
  const book = new Map(); // task id → { links, at: how many log lines there were when it was last asked for }
  const hasLink = (s) => /https?:\/\//i.test(s || '');

  function wantLinks(t) {
    if (!hasLink(t.prompt) && !openLog.some((e) => e.kind === 'user' && hasLink(e.text))) return;
    let b = book.get(t.id);
    if (!b) book.set(t.id, b = { links: [], at: -1 });
    // A link is read just before a line about it lands in the log, so new lines are the moment to ask again.
    if (b.at === openLog.length) return;
    b.at = openLog.length;
    api(`/api/links?task=${t.id}`).then((r) => {
      const links = (r.links || []).filter((l) => l.ok && /^https?:\/\//i.test(l.url));
      if (JSON.stringify(links) === JSON.stringify(b.links)) return;
      b.links = links;
      if (open === t.id) loadDetail();
    }).catch(() => { b.at = -1; });
  }

  const chip = (l) => `<a class="linkc" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer" title="${esc(l.url)}">${ICON(l.kind === 'pdf' || l.kind === 'image' ? 'file' : 'out')}<span>${esc(l.title || l.host)}</span>${l.title && l.host && l.title !== l.host ? `<small>${esc(l.host)}</small>` : ''}</a>`;

  const drawBlocks = blocks, drawBubble = bubble;
  blocks = function (t, ...rest) { wantLinks(t); return drawBlocks(t, ...rest); };
  bubble = function (k, text, atts) {
    const b = drawBubble(k, text, atts);
    const links = ((book.get(open) || {}).links || []).filter((l) => text.includes(l.url));
    if (!links.length) return b;
    // Under the text, above "Show more".
    const chips = `<div class="sent links">${links.map(chip).join('')}</div>`, more = b.html.lastIndexOf('<button type="button" class="more"');
    b.html = more < 0 ? b.html + chips : b.html.slice(0, more) + chips + b.html.slice(more);
    return b;
  };

  // ---- dictation: a microphone in each composer, the browser's own speech recognition ----
  // Click to start, use the stop button (or Esc) to stop; or hold the button while talking. Words go in where the cursor
  // is, as they are heard. The Web Speech API only exists on a secure page (https, or localhost), so on plain
  // http there is no button. Where the browser can recognise speech on the device itself, that is asked for.
  // When it stops, the daemon puts the words right (src/dictate.ts): misheard names, fillers, "no wait, I mean".
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !window.isSecureContext) return;
  const MIC = '<svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="6" y="1.5" width="4" height="8" rx="2"/><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5"/></svg>';
  const WHY = { 'not-allowed': 'The browser didn\'t allow the microphone', 'service-not-allowed': 'The browser didn\'t allow dictation on this page', 'audio-capture': 'No microphone was found',
    network: 'The browser\'s dictation service couldn\'t be reached', 'language-not-supported': 'This browser can\'t take dictation in your language' };
  let live = null; // the dictation in progress: { ta, btn, rec, prefix, suffix, from, cut, count, open, said, wrote, watch, quiet, over, end }

  // Where the words go: at the cursor (replacing a selection), as the box stands now. `typed`: the user typed in
  // the middle of a phrase, so the rest of that phrase follows what they typed.
  function anchor(s, typed) {
    const v = s.ta.value, a = s.ta.selectionStart ?? v.length, b = s.ta.selectionEnd ?? a;
    s.before = v; s.selection = [a, b];
    s.prefix = v.slice(0, a); s.suffix = v.slice(b); s.wrote = v;
    s.from = s.count; s.cut = 0; s.said = '';
    if (typed && s.open >= 0 && s.count > 0) { s.from = s.count - 1; s.cut = s.open; }
  }
  function write(s, said) {
    said = s.said = said.replace(/[ \t]+/g, ' ').trim();
    const head = s.prefix + (said && s.prefix && !/\s$/.test(s.prefix) ? ' ' : '') + said;
    s.ta.value = s.wrote = head + (said && s.suffix && !/^[\s.,;:!?)]/.test(s.suffix) ? ' ' : '') + s.suffix;
    s.ta.setSelectionRange(head.length, head.length);
    s.ta.dispatchEvent(new Event('input', { bubbles: true })); // the box grows, the draft is kept, Send wakes up
  }
  const LOOK = { '': ['Dictate', 'Dictate (click, or hold while you talk)'], starting: ['Starting…', 'Starting the microphone. Click or press Esc to stop'],
    listening: ['Listening', 'The microphone is on'], tidying: ['Tidying…', 'Putting the words right'] };
  function face(s, look) {
    const box = s.ta.closest('.composer'), [label, title] = LOOK[look];
    clearTimeout(s.quiet);
    box.classList.remove('heard');
    s.btn.classList.toggle('on', !!look);
    s.btn.querySelector('.says').textContent = look ? label : '';
    s.btn.setAttribute('aria-label', look === 'starting' ? 'Starting. Stop dictation' : label);
    s.btn.title = title;
    const listening = look === 'listening';
    const restoreFocus = !listening && box.querySelector('.dictation-controls').contains(document.activeElement);
    box.classList.toggle('hearing', listening);
    s.ta.placeholder = listening ? 'Listening…' : s.ta.dataset.hint;
    if (s.ta.id === 'msg') sayReady();
    if (restoreFocus) s.btn.focus();
  }
  // The browser reports speech activity, so the waveform moves when speech is heard.
  function heard(s) {
    if (live !== s || s.stopping) return;
    const box = s.ta.closest('.composer');
    box.classList.add('heard');
    clearTimeout(s.quiet);
    s.quiet = setTimeout(() => box.classList.remove('heard'), 900);
  }
  function cancel(s) {
    const { ta, before, selection, wrote } = s;
    live = null;
    s.ended = true;
    clearInterval(s.watch);
    try { s.rec.abort(); } catch {}
    if (ta.value === wrote) {
      ta.value = before;
      ta.setSelectionRange(...selection);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    face(s, '');
    s.end();
  }
  // Stop listening. What was already heard still arrives and is written; the session ends when the browser says so.
  function stop() {
    const s = live;
    if (!s || s.stopping) return;
    s.stopping = true;
    face(s, s.said ? 'tidying' : '');
    clearInterval(s.watch);
    try { s.rec.stop(); } catch { tidy(s); }
    setTimeout(() => tidy(s), 2500); // a browser that never says it ended
  }
  // It ended: the words are put right, and replace what was heard only if nobody touched the box meanwhile.
  async function tidy(s) {
    if (s.ended) return;
    s.ended = true;
    clearInterval(s.watch);
    const { said, wrote } = s;
    const mine = () => live === s && s.ta.value === wrote && s.wrote === wrote && s.said === said;
    if (said && mine()) {
      face(s, 'tidying');
      try {
        const r = await api('/api/dictate', { method: 'POST', body: JSON.stringify({ text: said, before: s.prefix }), signal: AbortSignal.timeout(5000 + said.length * 3) });
        if (r.fixed && r.text !== said && mine()) write(s, r.text);
      } catch {} // it stays as it was heard
    }
    if (live === s) live = null;
    if (!live || live.btn !== s.btn) face(s, '');
    s.end();
  }
  // For Send: waits until what is being dictated into this box is complete and put right. False when it was pressed
  // before, and that press is still waiting.
  window.heardOut = async (ta) => {
    const s = live;
    if (!s || s.ta !== ta) return true;
    if (s.sending) return false;
    s.sending = true;
    stop();
    await s.over;
    return true;
  };
  async function start(ta, btn) {
    if (live) { const old = live; live = null; clearInterval(old.watch); face(old, ''); old.ended = true; old.end(); try { old.rec.abort(); } catch {} }
    const rec = new SR(), s = live = { ta, btn, rec, count: 0, open: -1 };
    s.over = new Promise((done) => { s.end = done; });
    rec.continuous = true; rec.interimResults = true; rec.lang = navigator.language || 'en-US';
    if (document.activeElement !== ta) ta.focus();
    anchor(s);
    face(s, 'starting');
    rec.onaudiostart = () => { if (live === s && !s.stopping) face(s, 'listening'); };
    rec.onsoundstart = rec.onspeechstart = () => heard(s);
    rec.onresult = (e) => {
      if (live !== s || s.ended) return;
      heard(s);
      // The box changed under us: emptied means the message was sent; anything else, carry on from its end.
      if (ta.value !== s.wrote) { if (!ta.value.trim()) { stop(); return; } ta.setSelectionRange(ta.value.length, ta.value.length); s.count = e.resultIndex; anchor(s); }
      let said = '';
      for (let i = s.from; i < e.results.length; i++) said += i === s.from && s.cut ? e.results[i][0].transcript.slice(s.cut) : e.results[i][0].transcript;
      const last = e.results[e.results.length - 1];
      s.count = e.results.length;
      s.open = last && !last.isFinal ? last[0].transcript.length : -1; // how much of the phrase in progress is written
      write(s, said);
    };
    rec.onerror = (e) => { if (live === s && WHY[e.error]) toast(WHY[e.error]); };
    rec.onend = () => tidy(s);
    // A message sent while it listens empties the box without a keystroke: that ends it too.
    s.watch = setInterval(() => { if (live !== s) clearInterval(s.watch); else if (ta.value !== s.wrote && !ta.value.trim()) stop(); }, 300);
    try {
      if (typeof SR.available === 'function' && (await SR.available({ langs: [rec.lang], processLocally: true })) === 'available') rec.processLocally = true;
    } catch {}
    if (live !== s || s.stopping) { tidy(s); return; }
    try { rec.start(); } catch { tidy(s); toast('Dictation couldn\'t start'); }
  }

  function addMic(w, ta) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'ghost sq mic'; btn.id = 'mic-' + w;
    btn.innerHTML = `${MIC}<span class="says"></span>`;
    ta.dataset.hint = ta.placeholder; // what the empty box says when it isn't listening (drawReply changes it)
    [, btn.title] = LOOK['']; btn.setAttribute('aria-label', LOOK[''][0]);
    $('file-' + w).after(btn);
    const controls = document.createElement('div');
    controls.className = 'dictation-controls core';
    const bars = Array.from({ length: 32 }, (_, i) => `<span style="--delay: -${(i * 137) % 790}ms"></span>`).join('');
    controls.innerHTML = `<button type="button" class="dictation-cancel" aria-label="Cancel dictation" title="Cancel dictation"><svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l12 12M14 2L2 14"/></svg></button>
      <span class="dictation-wave" role="status" aria-label="Listening">${bars}</span>
      <button type="button" class="dictation-stop" aria-label="Stop dictation" title="Stop dictation"><span aria-hidden="true"></span></button>`;
    btn.before(controls);
    controls.querySelector('.dictation-cancel').onclick = () => { if (mine()) cancel(live); };
    controls.querySelector('.dictation-stop').onclick = () => { if (mine()) stop(); };
    const mine = () => live && live.btn === btn && !live.stopping;
    // A press starts it at once, so holding the button works: let go after more than half a second and it stops.
    let pressed = 0, began = false;
    btn.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      e.preventDefault(); // the cursor stays in the box
      btn.setPointerCapture(e.pointerId);
      began = !mine(); pressed = Date.now();
      if (began) start(ta, btn);
    });
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    const up = () => { if (began && pressed && Date.now() - pressed > 500 && mine()) stop(); pressed = 0; };
    btn.addEventListener('pointerup', up);
    btn.addEventListener('pointercancel', up);
    btn.addEventListener('click', () => {
      // From a pointer the press already started it; a click that didn't start one stops it. From the keyboard a click toggles.
      if (began) { began = false; return; }
      if (mine()) stop(); else start(ta, btn);
    });
    // Typing while it listens: the words that follow go where the cursor is now. An emptied box ends it.
    ta.addEventListener('input', (e) => {
      if (!e.isTrusted || !live || live.ta !== ta) return;
      if (!ta.value.trim()) stop(); else anchor(live, true);
    });
  }
  addMic('new', $('task'));
  addMic('say', $('msg'));
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && live && !live.stopping) { e.preventDefault(); e.stopPropagation(); stop(); } }, true);
  addEventListener('hashchange', stop);
  addEventListener('pagehide', stop);
})();
