// control: the model and effort chips, and the cards for questions an agent asks.
// Loaded after index.html's own script and built on its helpers ($, esc, api, setHTML, lamp, name, ICON, toast…).
// It adds its chips and containers to the page itself and wraps a few of the page's draw functions, so the
// page only has to load this file.

// ---- which models and efforts each vendor offers (GET /api/models) ----
let ctl = { efforts: [], vendors: [] }, ctlAt = 0;
const EFFORT_NAME = { low: 'Low effort', medium: 'Medium effort', high: 'High effort', max: 'Max effort' };
const vendorOf = (id) => ctl.vendors.find((v) => v.id === id) || null;
async function loadModels() {
  ctlAt = Date.now();
  try { ctl = await api('/api/models'); } catch { return; }
  fillModels();
  if (open && lastTask) drawReply(lastTask, lastMessages, openLive);
}
// Options as [value, text]. The list is rebuilt only when it changed, so an open menu is left alone.
function fillSelect(sel, opts, value) {
  const key = opts.map((o) => o.join('\t')).join('\n'), keep = sel.value;
  if (sel.dataset.k !== key) {
    sel.dataset.k = key;
    sel.replaceChildren(...opts.map(([v, text]) => new Option(text, v)));
    sel.value = opts.some(([v]) => v === keep) ? keep : opts[0] ? opts[0][0] : '';
  }
  if (value !== undefined && document.activeElement !== sel) sel.value = value;
}
function chip(id, label, title, after) {
  const s = document.createElement('select');
  s.id = id; s.title = title; s.setAttribute('aria-label', label);
  after.after(s);
  return s;
}
const effortOpts = (list) => [['', 'Auto effort'], ...list.map((e) => [e, EFFORT_NAME[e] || e])];

// ---- the new-task composer: "Who runs it" grows a model level for the subscriptions, and an Effort chip ----
const eff = chip('eff', 'Effort', 'How hard it thinks. More effort is slower and uses more quota.', $('mdl'));
function drawEffort() {
  const v = vendorOf($('pin').value), list = v ? v.efforts : ctl.efforts;
  eff.hidden = uncOn() || !list.length || !!(v && v.extra) || (!!$('pin').value && !v);
  fillSelect(eff, effortOpts(list));
}
/** The effort picked for a new task, or undefined for the vendor's own default. */
function ctlEffort() { return eff.hidden ? undefined : eff.value || undefined; }
const fillModels0 = fillModels;
fillModels = function () {
  fillModels0();
  const id = $('pin').value, v = vendorOf(id), sel = $('mdl');
  if (v && !v.extra && v.models.length) {
    sel.hidden = false;
    fillSelect(sel, [['', 'Auto model'], ...v.models.map((m) => [m.id, m.role ? `${m.id} · ${m.role}` : m.id])]);
  }
  drawEffort();
};
const setUnc0 = setUnc;
setUnc = function (on, quiet) { setUnc0(on, quiet); drawEffort(); };
eff.addEventListener('change', preview);

// ---- a task's reply box: the model and effort for its next turn, beside the mode ----
const tmdl = chip('tmdl', 'Model for the next turn', 'The model for the next turn', $('tmode'));
const teff = chip('teff', 'Effort for the next turn', 'How hard it thinks from the next turn on', tmdl);
tmdl.hidden = teff.hidden = true;
async function setNext(body) {
  if (!open) return;
  try { await api(`/api/tasks/${open}/model`, { method: 'POST', body: JSON.stringify(body) }); }
  catch (e) { oops(e); if (document.activeElement) document.activeElement.blur(); }
  loadDetail();
}
tmdl.addEventListener('change', () => setNext({ model: tmdl.value || null }));
teff.addEventListener('change', () => setNext({ effort: teff.value || null }));
const drawReply0 = drawReply;
drawReply = function (t, messages, live) {
  drawReply0(t, messages, live);
  const v = vendorOf(t.vendor || t.vendorPin || ''), ids = v ? v.models.map((m) => m.id) : [];
  if (v && t.modelPin && !ids.includes(t.modelPin)) ids.unshift(t.modelPin);
  tmdl.hidden = !v || !ids.length;
  if (!tmdl.hidden) fillSelect(tmdl, [...(v.extra ? [] : [['', 'Auto model']]), ...ids.map((m) => [m, m])], t.modelPin || '');
  const list = v ? v.efforts : (t.vendor || t.vendorPin) ? [] : ctl.efforts;
  teff.hidden = !list.length || !!(v && v.extra);
  if (!teff.hidden) fillSelect(teff, effortOpts(list), t.effort || '');
  drawQuestions();
};

// ---- questions: a card in the sidebar's "Needs you" and above the task's reply box ----
// What is picked and typed so far, by question id; kept out of the HTML so typing survives the refreshes.
const qState = new Map(), qBusy = new Set();
const qPending = (taskId) => ((lastTasks || {}).questions || []).filter((q) => taskId == null || q.task_id === taskId);
function qParts(q) {
  let s = qState.get(q.id);
  if (!s) { s = q.questions.map(() => ({ picked: [], text: '' })); qState.set(q.id, s); }
  return s;
}
// One question that takes one option: a tap answers it, and so does Return in its "Something else" row.
// Anything else gets a Send button.
const qTaps = (q) => q.questions.length === 1 && !q.questions[0].multi;
const ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>';
function questionCard(q) {
  const st = qParts(q), dis = qBusy.has(q.id) ? ' disabled' : '', taps = qTaps(q);
  const body = q.questions.map((x, i) => {
    const s = st[i];
    const opts = x.options.map((o, j) => `<button type="button" class="qopt" aria-pressed="${s.picked.includes(o.label)}"${dis} onclick="qPick(${q.id},${i},${j})"><span><b>${esc(o.label)}</b>${
      o.description ? `<small>${esc(o.description)}</small>` : ''}</span>${x.multi ? ICON('check') : ''}</button>`).join('');
    // "Something else" is the text box itself: type in it, and Return (or its arrow) sends.
    const other = `<label class="qother"><input class="qtext" data-q="${q.id}" data-i="${i}" placeholder="${x.options.length ? 'Something else…' : 'Type your answer'}" aria-label="${x.options.length ? 'Something else' : 'Your answer'}" autocomplete="off"${dis}>${
      taps ? `<button type="button" class="send" aria-label="Send"${dis} onclick="qSend(${q.id})">${ARROW}</button>` : ''}</label>`;
    return `<div class="qq">${x.header ? `<div class="label">${esc(x.header)}</div>` : ''}<div class="sum">${esc(x.question)}</div>${x.multi ? '<div class="dim">Pick any that apply.</div>' : ''}
      <div class="qopts">${opts}${other}</div></div>`;
  }).join('');
  return `<div class="card approval qcard"><div class="dim">${lamp('var(--warn)', true)} ${q.vendor ? name(q.vendor) : 'The agent'} asks · <a href="#task/${q.task_id}">#${q.task_id}</a></div>${body}${
    taps ? '' : `<div class="actions"><button type="button" class="ink"${dis} onclick="qSend(${q.id})">Send</button></div>`}</div>`;
}
const asksSide = document.createElement('div'), asks = document.createElement('div');
asksSide.id = 'asks-side'; asks.id = 'asks';
$('approvals').after(asksSide);
$('todos').before(asks);
function drawQuestions() {
  const all = qPending();
  for (const id of [...qState.keys()]) if (!all.some((q) => q.id === id)) qState.delete(id);
  // A redraw replaces the boxes: put the cursor back where it was.
  const a = document.activeElement, was = a && a.classList && a.classList.contains('qtext') ? { q: a.dataset.q, i: a.dataset.i, side: !!a.closest('#asks-side'), at: a.selectionStart } : null;
  setHTML(asksSide, all.length ? (((lastTasks || {}).approvals || []).length ? '' : '<div class="label">Needs you</div>') + all.map(questionCard).join('') : '');
  setHTML(asks, open ? qPending(open).map(questionCard).join('') : '');
  for (const el of document.querySelectorAll('.qtext')) {
    const text = ((qState.get(Number(el.dataset.q)) || [])[el.dataset.i] || {}).text || '';
    if (document.activeElement !== el && el.value !== text) el.value = text;
    el.parentElement.classList.toggle('has', !!text.trim());
  }
  if (was && document.activeElement !== a) {
    const el = document.querySelector(`${was.side ? '#asks-side' : '#asks'} .qtext[data-q="${was.q}"][data-i="${was.i}"]`);
    if (el) { el.value = ((qState.get(Number(was.q)) || [])[was.i] || {}).text || ''; el.focus(); el.setSelectionRange(was.at, was.at); el.parentElement.classList.toggle('has', !!el.value.trim()); }
  }
}
function qPick(id, i, j) {
  const q = qPending().find((x) => x.id === id);
  if (!q || qBusy.has(id)) return;
  const x = q.questions[i], s = qParts(q)[i], label = x.options[j].label;
  if (x.multi) s.picked = s.picked.includes(label) ? s.picked.filter((l) => l !== label) : [...s.picked, label];
  else { s.picked = [label]; s.text = ''; }
  if (qTaps(q)) return qSend(id);
  drawQuestions();
}
async function qSend(id) {
  const q = qPending().find((x) => x.id === id);
  if (!q || qBusy.has(id)) return;
  const answers = qParts(q).map((s, i) => { const other = s.text.trim(); return { picked: other && !q.questions[i].multi ? [] : s.picked, other }; });
  if (answers.some((a) => !a.picked.length && !a.other)) { toast(q.questions.length > 1 ? 'Answer every question first' : 'Pick an option or type an answer'); return; }
  qBusy.add(id); drawQuestions();
  try { await api(`/api/questions/${id}/answer`, { method: 'POST', body: JSON.stringify({ answers }) }); qState.delete(id); }
  catch (e) { oops(e); }
  qBusy.delete(id);
  await loadTasks();
  drawQuestions();
}
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.classList || !el.classList.contains('qtext')) return;
  const id = Number(el.dataset.q), q = qPending().find((x) => x.id === id), s = (qState.get(id) || [])[el.dataset.i];
  if (!s) return;
  s.text = el.value;
  el.parentElement.classList.toggle('has', !!el.value.trim());
  // Typing an answer to a one-choice question takes the place of any option picked.
  if (el.value.trim() && q && !q.questions[el.dataset.i].multi && s.picked.length) {
    s.picked = [];
    for (const b of el.closest('.qopts').querySelectorAll('.qopt')) b.setAttribute('aria-pressed', 'false');
  }
});
document.addEventListener('keydown', (e) => {
  const el = e.target;
  if (e.key !== 'Enter' || e.isComposing || !el.classList || !el.classList.contains('qtext')) return;
  e.preventDefault();
  if (el.value.trim()) qSend(Number(el.dataset.q));
});

// The question and the answer it got, as one compact pair in the conversation (a "qa" event: "Q: …" then "A: …").
function qaPair(text) {
  return `<div class="qa">${String(text).split('\n').map((line) => {
    const m = line.match(/^([QA]): ?(.*)$/);
    if (!m) return `<div class="qa-a">${esc(line)}</div>`;
    if (m[1] === 'Q') return `<div class="qa-q">${esc(m[2])}</div>`;
    return m[2] === '(no answer)' ? '<div class="qa-a none">No answer</div>' : `<div class="qa-a">${esc(m[2])}</div>`;
  }).join('')}</div>`;
}

// ---- hooks into the page's own drawing ----
const drawList0 = drawList;
drawList = function () {
  drawList0();
  drawQuestions();
  if (!ctl.vendors.length && Date.now() - ctlAt > 30000) loadModels();
};
// While a question waits, the foot of the conversation says so.
const blocks0 = blocks;
blocks = function (t, live, approvals) {
  const out = blocks0(t, live, approvals), b = out.find((x) => x.k === 'live');
  if (b && !approvals.length && qPending(t.id).length) b.html = `${lamp('var(--warn)', true)}<span>Waiting for your answer</span>`;
  return out;
};
const announce0 = announce;
announce = function (before, after) {
  announce0(before, after);
  if (!before || !document.hidden || !bellState()) return;
  const had = new Set((before.questions || []).map((q) => q.id));
  for (const q of after.questions || []) if (!had.has(q.id)) new Notification(`${NAMES[q.vendor] || 'The agent'} has a question, on #${q.task_id}`, { body: (q.questions[0] || {}).question || '', tag: `sb-q-${q.id}` }).onclick = () => { focus(); location.hash = `#task/${q.task_id}`; };
};

loadModels();
setInterval(loadModels, 60000);
drawQuestions();
