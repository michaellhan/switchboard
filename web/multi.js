// Race and split on the dashboard (the daemon's side is src/features/multi.ts).
// The composer gets a Race and a Split switch; a task that stands for several (its `group` is race or split)
// shows a card with its attempts or parts; a step of one shows where it belongs. Everything here hooks into
// the page's own functions (api, blocks, drawList) instead of changing them.
(() => {
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstChild; };
  const para = (s, i) => String(s || '').trim().split(/\n\s*\n/).at(i) || '';
  const pm = (d) => (d ? `<span class="pm" title="${plural(d.files, 'file')} changed"><b class="a">+${d.adds}</b> <b class="d">−${d.dels}</b></span>` : '');
  const doing = (s) => NOW_DOING[s] || 'Working';
  const api0 = api; // the page's own, before the composer hook below wraps it

  // ---- what the daemon knows about a group, kept fresh while it is on screen ----
  const cache = new Map(), busy = new Set();
  const data = (id) => (cache.get(id) || {}).data || null;
  const redraw = (tries = 0) => { if (detailBusy && tries < 10) setTimeout(() => redraw(tries + 1), 200); else loadDetail(); };
  async function pull(id, maxAge = 1500) {
    const c = cache.get(id);
    if (busy.has(id) || (c && Date.now() - c.at < maxAge)) return;
    busy.add(id);
    try {
      const d = await api0(`/api/multi/${id}`), key = JSON.stringify(d);
      cache.set(id, { at: Date.now(), data: d, key });
      if (!c || c.key !== key) { if (open === id) redraw(); drawList(); }
    } catch { cache.set(id, { at: Date.now(), data: c ? c.data : null, key: c ? c.key : '' }); }
    busy.delete(id);
  }
  async function post(id, what, body, check) {
    if (check && !await sure(...check)) return;
    try { const d = await api0(`/api/multi/${id}/${what}`, { method: 'POST', body: JSON.stringify(body || {}) }); cache.set(id, { at: Date.now(), data: d, key: JSON.stringify(d) }); }
    catch (e) { oops(e); cache.delete(id); }
    await loadTasks();
  }
  window.multiUse = (id, slot, sw) => post(id, 'use', { slot }, sw ? [`Switch to attempt ${slot}?`, { note: 'The other one is stopped before it merges, and this one goes on to be checked and merged.', yes: 'Switch' }] : [`Use attempt ${slot}?`, { note: 'It goes on to be checked and merged.', yes: 'Use it' }]);
  window.multiDiscard = (id, kind) => post(id, 'discard', {}, [kind === 'race' ? 'Discard both attempts?' : 'Discard all the parts?', { note: 'Nothing will be merged.', yes: 'Discard', bad: true }]);
  window.multiRetry = (id, part) => post(id, 'retry', part ? { part } : {});
  // An attempt's Changes: its own conversation, with the diff open.
  let wantDiff = null;
  window.multiChanges = (id) => { wantDiff = id; location.hash = `#task/${id}`; };

  // ---- the composer: Race and Split switches ----
  const race = el('<button type="button" class="toggle" id="race" aria-pressed="false" title="Two agents each try it; a third picks the better result"><i></i>Race</button>');
  const go = el('<pick-list id="racego" hidden aria-label="What happens after the judge picks"><option value="merge">Winner merges</option><option value="ask">Ask me first</option></pick-list>');
  const split = el('<button type="button" class="toggle" id="split" aria-pressed="false" title="Break a big task into parts that are built side by side, then put together"><i></i>Split</button>');
  const hint = el('<p id="mg-hint" class="where" hidden></p>');
  $('send').before(race, go, split);
  $('where').after(hint);
  const on = (b) => b.getAttribute('aria-pressed') === 'true';
  const set = (b, v) => b.setAttribute('aria-pressed', String(!!v));
  let suggestion = null, suggestFor = '', suggestTimer;
  function drawHint() {
    // Both need a project to change: not offered for "No repo" or a plan-only task.
    const can = $('repo').value !== 'none' && !$('repo').value.startsWith('folder:') && $('mode').value !== 'plan';
    race.hidden = split.hidden = !can;
    if (!can) { set(race, false); set(split, false); }
    go.hidden = !on(race);
    const say = (html) => { hint.hidden = !html; if (hint._h !== html) { hint.innerHTML = html ? `${lamp('var(--faint)')}<span>${html}</span>` : ''; hint._h = html; } };
    if (on(race)) return say(`<b>Race:</b> two agents each try it in their own copy of the project. A third reads both results and picks the better one${go.value === 'ask' ? ', then waits for your go-ahead before anything merges.' : ', which then merges. You can switch to the other one until the merge starts.'}`);
    if (on(split)) return say('<b>Split:</b> a planner breaks it into parts that touch different files. They are built side by side, then put together and checked as one change. If it does not split cleanly, it runs as one task.');
    const text = $('task').value.trim();
    if (can && suggestion && suggestion.split && suggestFor === text) return say(`This reads like several separate jobs (${esc(suggestion.why)}). <button type="button" class="ghost" onclick="document.getElementById('split').click()">Split it</button>`);
    say('');
  }
  race.onclick = () => { set(race, !on(race)); if (on(race)) set(split, false); drawHint(); };
  split.onclick = () => { set(split, !on(split)); if (on(split)) set(race, false); drawHint(); };
  go.onchange = drawHint;
  $('repo').addEventListener('change', drawHint);
  $('mode').addEventListener('change', drawHint);
  // Only ever a suggestion: Split stays off until it is pressed.
  $('task').addEventListener('input', () => {
    clearTimeout(suggestTimer);
    const text = $('task').value.trim();
    if (text.length < 200) { suggestion = null; return drawHint(); }
    suggestTimer = setTimeout(async () => {
      try { const s = await api0(`/api/multi/suggest?task=${encodeURIComponent(text.slice(0, 4000))}`); if ($('task').value.trim() === text) { suggestion = s; suggestFor = text; drawHint(); } } catch {}
    }, 900);
  });
  drawHint();

  // The Run button's request carries the switches; they turn off again once the task is queued.
  api = async function (path, opts = {}) {
    if (path !== '/api/tasks' || opts.method !== 'POST' || !(on(race) || on(split))) return api0(path, opts);
    let body = opts.body;
    try { body = JSON.stringify({ ...JSON.parse(opts.body), ...(on(race) ? { race: { confirm: go.value === 'ask' } } : { split: true }) }); } catch {}
    const t = await api0(path, { ...opts, body });
    set(race, false); set(split, false); go.value = 'merge'; suggestion = null;
    drawHint();
    return t;
  };

  // ---- the cards ----
  const ROLE = {
    contender: (c) => `Attempt ${esc(c.slot)} in a race`, judge: () => 'The judge of a race', planner: () => 'The planning step of a split task',
    part: (c) => `Part ${esc(c.slot)} of a split task`, integrate: () => 'The step that puts a split task\'s parts together',
  };
  const childNote = (c) => `<span>${(ROLE[c.role] || (() => 'A step of another task'))(c)}: ${esc(c.title)}</span><a class="ghost" href="#task/${c.parent}">${ICON('back')}<span>${c.kind === 'split' ? 'All the parts' : 'Both attempts'}</span></a>`;

  // How one attempt, part or step stands, in a few words.
  function stateOf(r, chosen) {
    if (r.state === 'waiting') return 'Not started yet';
    if (r.state === 'working') return r.status === 'queued' ? 'Waiting for a free Mac' : chosen ? doing(r.status) : r.status === 'testing' ? 'Running the tests' : 'Working on it';
    if (r.state === 'ready') return 'Ready, not merged';
    if (r.state === 'empty') return 'Changed nothing';
    if (r.state === 'done') return r.n ? 'In the combined change' : STATUS[r.status] || r.status; // r.n: a split's part
    return r.discarded ? 'Discarded' : r.status === 'cancelled' ? 'Stopped' : r.status === 'failed' ? 'Failed' : r.status === 'held' ? 'Held' : 'Gone';
  }
  const rowLamp = (r) => (r.task ? taskLamp({ status: r.discarded ? 'cancelled' : r.status, vendor: r.vendor }) : lamp('var(--faint)'));
  const tests = (x) => (x === 'passed' ? `<span class="jack">${lamp('var(--ok)')}Tests passed</span>` : x === 'failed' ? `<span class="jack">${lamp('var(--bad)')}Tests failed</span>` : x === 'none' ? '<span>No tests in this project</span>' : '');

  function raceCard(t, v) {
    const picked = v.phase === 'verdict' ? v.chosen : null, final = ['finishing', 'done'].includes(v.phase) ? v.chosen : null;
    const col = (c) => {
      const mine = final === c.slot, tag = mine ? (v.phase === 'done' ? 'Winner' : 'Chosen') : picked === c.slot ? 'Judge\'s pick' : '';
      const use = !c.canUse ? '' : picked === c.slot
        ? `<button type="button" class="ink" onclick="multiUse(${v.parent},'${c.slot}')">Go ahead with this one</button>`
        : `<button type="button" class="quiet" onclick="multiUse(${v.parent},'${c.slot}',${v.phase === 'finishing'})">${v.phase === 'finishing' ? 'Use this one instead' : 'Use this one'}</button>`;
      return `<div class="mg-col${mine ? ' won' : ''}${final && !mine ? ' out' : ''}" style="${c.vendor ? `--c:${vcolor(c.vendor)}` : ''}">
        <div class="mg-top"><span class="jack">${rowLamp(c)}<b>${name(c.vendor || 'agent')}</b>${c.model ? `<code>${esc(c.model)}</code>` : ''}</span><span class="mg-tag">${tag ? `${tag} · ` : ''}Attempt ${c.slot}</span></div>
        <div class="mg-state"><span title="${esc(c.why || '')}">${stateOf(c, mine)}</span>${pm(c.diffStat)}${tests(c.tests)}</div>
        ${c.summary ? `<p class="mg-sum">${esc(c.summary)}</p>` : c.why ? `<p class="mg-sum">${esc(c.why.replace(/^./, (x) => x.toUpperCase()))}.</p>` : ''}
        <div class="mg-acts">${c.task ? `<a class="ghost" href="#task/${c.task}">${ICON('chat')}<span>Conversation</span></a>` : ''}${c.task && c.diffStat ? `<button type="button" class="ghost" onclick="multiChanges(${c.task})">${ICON('diff')}<span>Changes</span></button>` : ''}${use}</div>
      </div>`;
    };
    const j = v.judge, vd = v.verdict;
    const judge = !j && !v.note ? '' : `<div class="mg-verdict">
      ${j ? `<div class="who">${lamp(vcolor(j.vendor || ''), j.state === 'working')}<b>The judge</b><span>${name(j.vendor || 'agent')}${j.model ? ` <code>${esc(j.model)}</code>` : ''}</span>${j.task ? `<a class="ghost" href="#task/${j.task}">${ICON('chat')}<span>Conversation</span></a>` : ''}</div>` : ''}
      ${vd ? `${vd.a ? `<p><b>Attempt A.</b> ${esc(vd.a)}</p>` : ''}${vd.b ? `<p><b>Attempt B.</b> ${esc(vd.b)}</p>` : ''}
        <p><b>${vd.winner === 'neither' ? 'Neither is good enough.' : `Its pick: attempt ${vd.winner}.`}</b> ${esc(vd.why || '')}</p>${vd.risk ? `<p><b>Worth knowing.</b> ${esc(vd.risk)}</p>` : ''}`
      : j && j.state === 'working' ? '<p class="dim">Reading both results…</p>' : j && j.state === 'gone' ? `<p class="dim">The judge did not finish${j.why ? `: ${esc(j.why)}` : ''}.</p>` : ''}
      ${v.note ? `<p>${esc(v.note)}</p>` : ''}</div>`;
    const canDrop = ['racing', 'judging', 'verdict', 'held'].includes(v.phase);
    const head = para(t.result, 0), tail = v.phase === 'done' ? para(t.result, -1) : '';
    return `<div class="card mg"><div class="label">Race</div>
      ${head ? `<p class="mg-lead">${esc(head)}</p>` : ''}
      <div class="mg-cols">${v.contenders.map(col).join('')}</div>${judge}
      ${tail && tail !== head ? `<p class="mg-foot">${esc(tail)}</p>` : ''}
      ${v.windowNote || canDrop ? `<div class="mg-end"><span>${esc(v.windowNote || '')}</span>${canDrop ? `<button type="button" class="quiet bad" onclick="multiDiscard(${v.parent},'race')">Discard both</button>` : ''}</div>` : ''}</div>`;
  }

  function splitCard(t, v) {
    const n = v.parts.length, line = (r, title, sub, extra = '') => {
      const inner = `${rowLamp(r)}<span class="mg-t"><b>${title}</b><small>${sub}</small></span>${pm(r.diffStat)}`;
      return `<div class="mg-row" style="${r.vendor ? `--c:${vcolor(r.vendor)}` : ''}">${r.task ? `<a href="#task/${r.task}">${inner}</a>` : `<span class="mg-a">${inner}</span>`}${extra}</div>`;
    };
    const by = (r) => (r.task && r.vendor ? `${name(r.vendor)}${r.host ? ` on ${esc(r.host)}` : ''} · ` : '');
    const part = (p) => line(p, `${p.n}. ${esc(p.title)}`,
      `${by(p)}${p.state === 'ready' ? 'Done, waiting for the others' : stateOf(p)}${p.state === 'gone' && p.why ? `: ${esc(p.why)}` : ''}`,
      p.state === 'gone' && !v.integration.task && p.task ? `<button type="button" class="quiet" onclick="multiRetry(${v.parent},${p.n})">Retry this part</button>` : '');
    const it = v.integration;
    const together = line(it, 'Put together and checked as one change',
      it.state === 'waiting' ? (n ? 'Starts when every part is done' : 'After the parts') : `${by(it)}${it.state === 'working' ? (it.status === 'queued' ? 'Waiting for a free Mac' : doing(it.status)) : stateOf(it)}${it.state === 'gone' && it.why ? `: ${esc(it.why)}` : ''}`);
    const plan = v.planner ? line(v.planner, 'Plan', `${by(v.planner)}${v.planner.state === 'working' ? 'Working out the parts' : v.reason ? esc(v.reason) : stateOf(v.planner)}`) : '';
    const canDrop = ['planning', 'parts', 'integrating', 'held'].includes(v.phase) && !(it.task && ['merging', 'deploying'].includes(it.status));
    const head = para(t.result, 0), tail = v.phase === 'done' ? para(t.result, -1) : '';
    return `<div class="card mg"><div class="label">${n ? `Split into ${n} parts` : 'Split'}</div>
      ${head ? `<p class="mg-lead">${esc(head)}</p>` : ''}
      <div class="mg-rows">${plan}${v.parts.map(part).join('')}${n ? together : ''}</div>
      ${tail && tail !== head ? `<p class="mg-foot">${esc(tail)}</p>` : ''}
      ${canDrop ? `<div class="mg-end"><span>Nothing merges until the parts are put together.</span><button type="button" class="quiet bad" onclick="multiDiscard(${v.parent},'split')">Discard the parts</button></div>` : ''}</div>`;
  }

  // The conversation: a group's card after its notes, in place of the plain Result card; a step's note up top.
  const blocks0 = blocks;
  blocks = function (t, live, approvals) {
    const out = blocks0(t, live, approvals);
    if (!t.group && !t.parent) return out;
    pull(t.id, live ? 1200 : 3500);
    if (wantDiff === t.id) { wantDiff = null; if (t.diffStat && !diffOpen) setTimeout(() => toggleDiff(true), 0); }
    const v = data(t.id);
    if (!v) return out;
    if (v.child) { out.unshift({ k: 'mg', cls: 'next', html: childNote(v.child) }); return out; }
    if (v.phase === 'single') return out;
    const rest = out.filter((b) => b.k !== 'result'), at = rest.findIndex((b) => /^[aq]\d+$/.test(b.k)); // above what waits for you
    rest.splice(at < 0 ? rest.length : at, 0, { k: 'mg', cls: '', html: v.kind === 'race' ? raceCard(t, v) : splitCard(t, v) });
    return rest;
  };

  // The task list: a group is one row, tagged; its steps show under it when opened.
  const shown = new Set();
  window.multiExpand = (e, id) => { e.preventDefault(); e.stopPropagation(); shown.has(id) ? shown.delete(id) : shown.add(id); cache.delete(id); drawList(); };
  const steps = (v) => (v.kind === 'race'
    ? [...v.contenders.map((c) => [c, `Attempt ${c.slot}`]), ...(v.judge ? [[v.judge, 'The judge']] : [])]
    : [...(v.planner ? [[v.planner, 'Plan']] : []), ...v.parts.map((p) => [p, `${p.n}. ${p.title}`]), ...(v.integration.task ? [[v.integration, 'Put together']] : [])]).filter(([r]) => r.task);
  const drawList0 = drawList;
  drawList = function () {
    drawList0();
    const d = lastTasks;
    if (!d) return;
    for (const t of d.tasks) {
      if (!t.group) continue;
      const a = document.querySelector(`#tasks a.row[href="#task/${t.id}"]`);
      if (!a) continue;
      const liveNow = LIVE.includes(t.status), v = data(t.id);
      pull(t.id, shown.has(t.id) || liveNow ? 4000 : 600000);
      if (v && v.phase === 'single') continue;
      const small = a.querySelector('small'), tag = t.group === 'race' ? 'Race' : 'Split';
      if (small && small.dataset.mg !== tag) { small.dataset.mg = tag; small.prepend(`${tag} · `); }
      const unfolded = shown.has(t.id) || (v ? steps(v) : []).some(([r]) => r.task === open);
      if (!a.querySelector('.mg-x')) {
        const x = el(`<button type="button" class="ghost mg-x" aria-label="Show its ${t.group === 'race' ? 'attempts' : 'parts'}" onclick="multiExpand(event, ${t.id})">${ICON('chev')}</button>`);
        (a.querySelector('.dots') || a.lastChild).before(x);
      }
      // A step that is open keeps its group unfolded, so the selected row is always in view.
      a.querySelector('.mg-x').setAttribute('aria-expanded', String(unfolded));
      for (const n of document.querySelectorAll(`#tasks a.mg-sub[data-of="${t.id}"]`)) n.remove();
      if (!unfolded) continue;
      let after = a;
      for (const [r, label] of v ? steps(v) : []) {
        const row = el(`<a class="row mg-sub${r.task === open ? ' on' : ''}" data-of="${t.id}" href="#task/${r.task}">${rowLamp(r)}<span><b>${esc(label)}</b><small>${[r.vendor && name(r.vendor), stateOf(r, v.chosen && r.slot === v.chosen)].filter(Boolean).join(' · ')}</small></span></a>`);
        after.after(row); after = row;
      }
    }
  };
  drawList();
})();
