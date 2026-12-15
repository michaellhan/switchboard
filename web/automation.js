// Automations: tasks that start by themselves. Schedules, chains ("when this finishes, do that") and watchers,
// on a page of their own (#automations), plus "Then…" in a task's menu and a small marker on the tasks an
// automation started. Everything comes from /api/automations; the sentences are written by the daemon so the
// dashboard and the apps read the same.
(() => {
  document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true">
    <symbol id="i-auto" viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3l2 1.5"/></symbol>
    <symbol id="i-then" viewBox="0 0 16 16"><path d="M3 3v5a2.5 2.5 0 0 0 2.5 2.5H13M10.5 8l2.5 2.5-2.5 2.5"/></symbol>
    <symbol id="i-play" viewBox="0 0 16 16"><path d="M5 3.5l7 4.5-7 4.5z"/></symbol>
    <symbol id="i-pause" viewBox="0 0 16 16"><path d="M5.5 3.5v9M10.5 3.5v9"/></symbol>
    <symbol id="i-plus" viewBox="0 0 16 16"><path d="M8 3v10M3 8h10"/></symbol>
  </svg>`);
  $('newrow').insertAdjacentHTML('afterend', `<a class="row new" id="autorow" href="#automations">${ICON('auto')}Automations</a>`);
  const page = document.createElement('section');
  page.id = 'p-automations';
  page.hidden = true;
  $('pane').append(page);

  let A = null; // what GET /api/automations last said
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const first = (s, n = 110) => String(s || '').trim().split('\n')[0].slice(0, n);
  const sentence = (s) => { const t = String(s || 'Something went wrong'); return t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? '' : '.'); };
  const shown = () => location.hash === '#automations';

  // ---- loading and the page --------------------------------------------------------------
  async function loadAuto() {
    try { A = await api('/api/automations'); } catch { return; }
    draw();
    mark();
    if (lastTask) headMark(lastTask);
  }

  const runChip = (r) => {
    if (r.taskId != null) return `<a href="#task/${r.taskId}" title="${esc(r.note || '')}">${r.status === 'deleted' ? lamp('var(--faint)') : taskLamp({ status: r.status })}#${r.taskId} ${r.status === 'deleted' ? 'deleted' : esc(STATUS[r.status] || r.status)} · ${esc(r.when)}</a>`;
    if (r.chainId != null) return `<span title="${esc(r.note || '')}">${lamp(r.status === 'chain_running' ? 'var(--ok)' : r.status === 'chain_stopped' ? 'var(--warn)' : 'var(--faint)', r.status === 'chain_running')}chain ${esc(String(r.status || '').replace('chain_', ''))} · ${esc(r.when)}</span>`;
    return `<span>${esc(r.when)}: ${esc(r.note)}</span>`;
  };
  const runs = (list) => (list.length ? `<div class="autoruns">${list.slice(0, 3).map(runChip).join('')}</div>` : '');
  const btn = (act, id, label, icon) => `<button type="button" class="ghost" data-act="${act}" data-id="${id}">${icon ? ICON(icon) : ''}<span>${label}</span></button>`;
  const dots = (act, id, label) => `<button type="button" class="ghost sq" data-act="${act}" data-id="${id}" aria-label="More actions for ${esc(label)}">${ICON('more')}</button>`;
  const head = (label, act, add) => `<div class="autohd"><div class="label">${label}</div><button type="button" class="ghost" data-act="${act}">${ICON('plus')}<span>${add}</span></button></div>`;

  function scheduleRow(s) {
    const going = s.runs[0] && (LIVE.includes(s.runs[0].status) || s.runs[0].status === 'chain_running');
    return `<div class="autorow">${lamp(s.state === 'active' ? 'var(--ok)' : 'var(--faint)', going)}
      <div class="am"><b>${esc(s.name)}</b><small>${esc(s.line)}</small><small>${esc(s.job.what)}</small>${runs(s.runs)}</div>
      <div class="aa">${btn('s-run', s.id, 'Run now', 'play')}${s.paused ? btn('s-resume', s.id, 'Resume') : btn('s-pause', s.id, 'Pause', 'pause')}${dots('s-menu', s.id, s.name)}</div></div>`;
  }
  function templateRow(t) {
    return `<div class="autorow">${lamp('var(--faint)')}
      <div class="am"><b>${esc(t.name)}</b><small>Template · ${plural(t.steps.length, 'step')}${t.blanks.length ? ` · you fill in ${esc(t.blanks.join(', '))}` : ''}</small><small>${esc(t.steps.map((s) => first(s.prompt, 50)).join(' → '))}</small></div>
      <div class="aa">${btn('t-run', t.id, 'Run…', 'play')}${dots('t-menu', t.id, t.name)}</div></div>`;
  }
  function chainRow(c) {
    const col = { running: 'var(--ok)', stopped: 'var(--warn)', done: 'var(--ok)', cancelled: 'var(--faint)' }[c.state];
    const step = (s) => {
      const text = `${s.n}. ${esc(first(s.prompt, 90))}`;
      const st = s.taskId == null ? (s.state === 'dropped' ? 'not run' : s.state === 'stopped' ? 'not started' : 'waiting') : s.status === 'deleted' ? 'deleted' : (STATUS[s.status] || s.status);
      const l = s.taskId != null && s.status !== 'deleted' ? taskLamp({ status: s.status }) : lamp('var(--faint)');
      return s.taskId != null && s.status !== 'deleted' ? `<a href="#task/${s.taskId}" class="${s.n - 1 === c.at ? 'now' : ''}">${l}<span>${text}</span><em class="dim" style="margin:0;font-style:normal;flex:none">#${s.taskId} · ${esc(st)}</em></a>`
        : `<div>${l}<span>${text}</span><em class="dim" style="margin:0;font-style:normal;flex:none">${esc(st)}</em></div>`;
    };
    return `<div class="autorow">${lamp(col, c.state === 'running')}
      <div class="am"><b>${esc(c.name)}</b><small>${esc(c.line)} · started ${esc(c.when)}${c.origin ? ` by the schedule ${esc(c.origin.name)}` : ''}</small><div class="autosteps">${c.steps.map(step).join('')}</div></div>
      <div class="aa">${c.canContinue ? btn('c-continue', c.id, 'Continue from here', 'play') : ''}${c.state === 'running' || c.state === 'stopped' ? btn('c-stop', c.id, 'Stop') : ''}${dots('c-menu', c.id, c.name)}</div></div>`;
  }
  function watcherRow(w) {
    const col = { ok: 'var(--ok)', failing: 'var(--warn)', tripped: 'var(--bad)' }[w.status] || 'var(--faint)';
    return `<div class="autorow">${lamp(col, w.state.checking)}
      <div class="am"><b>${esc(w.name)}</b><small class="wrap">${esc(w.line)}</small><small>${esc(w.summary)}</small>${runs(w.runs)}</div>
      <div class="aa">${btn('w-check', w.id, 'Check now', 'retry')}${w.paused ? btn('w-resume', w.id, 'Resume') : btn('w-pause', w.id, 'Pause', 'pause')}${dots('w-menu', w.id, w.name)}</div></div>`;
  }
  const rows = (list, row, empty) => (list.length ? `<div class="rows">${list.map(row).join('')}</div>` : `<p class="autoempty">${empty}</p>`);

  function draw() {
    if (!A || page.hidden) return;
    setHTML(page, `<div class="head" style="margin-bottom:0"><div><h1>Automations</h1><p class="dim">Tasks that start by themselves. They are routed by quota and reviewed like any task. Times are this Mac's: ${esc(A.tzLabel)}.</p></div></div>
      ${head('Schedules', 's-new', 'New schedule')}
      ${rows(A.schedules, scheduleRow, 'Nothing is scheduled. A schedule runs a saved request every day, on chosen days, every month, every few hours, or once.')}
      ${head('Chains', 't-new', 'New chain')}
      <p class="dim">When one step finishes, the next starts with its result. To add a step after a task, use Then… in the task's menu.</p>
      ${rows([...A.chains.filter((c) => c.state === 'running' || c.state === 'stopped'), ...A.templates], (x) => (x.blanks ? templateRow(x) : chainRow(x)), 'No chains yet.')}
      ${A.chains.some((c) => c.state === 'done' || c.state === 'cancelled') ? `<div class="autohd"><div class="label">Finished chains</div></div>${rows(A.chains.filter((c) => c.state === 'done' || c.state === 'cancelled').slice(0, 8), chainRow, '')}` : ''}
      ${head('Watchers', 'w-new', 'New watcher')}
      ${rows(A.watchers, watcherRow, 'Nothing is watched. A watcher checks a web address or runs a command every few minutes, and starts a fix task when it breaks.')}`);
  }

  // ---- markers on tasks an automation started ------------------------------------------------
  const originOf = (id) => (A && A.origins ? A.origins[id] : null);
  function mark() {
    if (!A) return;
    for (const a of document.querySelectorAll('#tasks a.row')) {
      const o = originOf(Number((a.getAttribute('href') || '').split('/')[1]));
      if (!o || a.querySelector('.autom')) continue;
      a.querySelector('.dots').insertAdjacentHTML('beforebegin', `<svg class="ic autom" role="img" aria-label="${esc(o.label)}"><title>${esc(o.label)}</title><use href="#i-auto"/></svg>`);
    }
  }
  function headMark(t) {
    const sub = document.querySelector('#thead .tsub');
    if (!sub || !A) return;
    const o = originOf(t.id);
    // A step is waiting on this task: say what comes next.
    const next = A.chains.map((c) => (c.state === 'running' || c.state === 'stopped') && c.steps[c.at] && c.steps[c.at].taskId === t.id && c.steps[c.at + 1] ? c.steps[c.at + 1] : null).find(Boolean);
    const html = (o ? `<span class="sep">·</span><a class="autoorg" href="#automations" title="${esc(o.label)}">${ICON('auto')}${esc(o.kind)}: ${esc(o.name)}</a>` : '')
      + (next ? `<span class="sep">·</span><a class="autoorg" href="#automations" title="Runs when this task finishes">${ICON('then')}then: ${esc(first(next.prompt, 40))}</a>` : '');
    const old = sub.querySelector('.automark');
    if (old && old._h === html) return;
    if (old) old.remove();
    if (!html) return;
    const span = document.createElement('span');
    span.className = 'automark'; span.style.display = 'contents'; span.innerHTML = html; span._h = html;
    sub.append(span);
  }
  const drawList0 = window.drawList, drawHead0 = window.drawHead, showMenu0 = window.showMenu, taskMenu0 = window.taskMenu;
  window.drawList = function () { drawList0.apply(this, arguments); mark(); };
  window.drawHead = function (t) { drawHead0.apply(this, arguments); headMark(t); };

  // ---- "Then…" in a task's menu -----------------------------------------------------------
  let menuTask = null;
  window.taskMenu = function (e, id) { menuTask = id; try { return taskMenu0.apply(this, arguments); } finally { menuTask = null; } };
  window.showMenu = function (anchor, items) {
    if (menuTask != null) {
      const id = menuTask, at = items.findIndex((it) => it && /^Edit as a new task/.test(it.label));
      items = [...items];
      items.splice(at < 0 ? items.length : at + 1, 0, { label: 'Then…', icon: 'then', run: () => thenForm(id) });
    }
    return showMenu0.call(this, anchor, items);
  };

  // ---- forms ----------------------------------------------------------------------------
  function sheet(title, body, o = {}) {
    const d = document.createElement('dialog');
    d.className = 'autodlg';
    d.innerHTML = `<form method="dialog" novalidate><header>${esc(title)}</header><div class="body">${body}</div>
      <footer><p class="bad err" hidden role="alert"></p><button type="button" class="quiet" data-x>${o.ok ? 'Cancel' : 'Close'}</button>${o.ok ? `<button type="submit" class="ink">${esc(o.ok)}</button>` : ''}</footer></form>`;
    document.body.append(d);
    const err = d.querySelector('.err');
    d.querySelector('[data-x]').onclick = () => d.close();
    d.addEventListener('close', () => d.remove());
    d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
    d.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!o.onOk) return d.close();
      const b = d.querySelector('[type=submit]');
      b.disabled = true; err.hidden = true;
      try { await o.onOk(d); d.close(); loadAuto(); } catch (x) {
        if (x.needToken) { d.close(); oops(x); } else { err.textContent = sentence(x.message); err.hidden = false; }
      } finally { b.disabled = false; }
    });
    d.showModal();
    return d;
  }
  const f = (root, name) => root.querySelector(`[data-f="${name}"]`);

  // The same choices as the composer: project, kind, who runs it, mode.
  function jobFields(job = {}, o = {}) {
    const repos = [...new Set([...((lastTasks || {}).repos || []), ...(job.repo && !['none', 'same', ''].includes(job.repo) ? [job.repo] : [])])];
    const classes = Object.keys((lastState || {}).routes || {});
    const extra = Object.entries((lastState || {}).extra || {}).filter(([id, e]) => e.models.length || id === job.vendor);
    const opt = (v, label, cur) => `<option value="${esc(v)}"${v === (cur ?? '') ? ' selected' : ''}>${esc(label)}</option>`;
    return `<div class="chips">
      <pick-list data-f="repo" aria-label="Project">${o.same ? opt('same', 'Same project', job.repo) : ''}${opt('', 'Auto project', job.repo)}${opt('none', 'No repo', job.repo)}<optgroup label="Whole topic folder">${[...new Set(repos.filter((r) => r.includes('/') && !r.startsWith('archive/')).map((r) => r.split('/')[0]))].map((f) => opt(`folder:${f}`, `All of ${f}`, job.repo)).join('')}</optgroup><optgroup label="Projects">${repos.map((r) => opt(r, r, job.repo)).join('')}</optgroup></pick-list>
      <pick-list data-f="class" aria-label="Kind of task">${opt('', 'Auto kind', job.class)}${classes.map((c) => opt(c, c.replace(/_/g, ' '), job.class)).join('')}</pick-list>
      <pick-list data-f="vendor" aria-label="Who runs it">${opt('', 'Auto by quota', job.vendor)}${['claude', 'codex', 'agy'].map((v) => opt(v, NAMES[v], job.vendor)).join('')}${extra.map(([id, e]) => opt(id, e.name, job.vendor)).join('')}</pick-list>
      <pick-list data-f="model" aria-label="Model" data-keep="${esc(job.model || '')}" hidden></pick-list>
      <pick-list data-f="mode" aria-label="Permission mode" title="How much it may do without asking">${[['smart', 'Auto mode'], ['auto', 'Auto, always sandboxed'], ['ask', 'Ask first'], ['bypass', 'Bypass permissions'], ['plan', 'Plan only']].map(([v, l]) => opt(v, l, job.mode || 'smart')).join('')}</pick-list>
    </div>`;
  }
  // An extra source (OpenRouter, a local model…) needs its model picked too.
  function syncModels(root) {
    for (const chips of root.querySelectorAll('.chips')) {
      const v = f(chips, 'vendor'), m = f(chips, 'model');
      if (!v || !m) continue;
      const e = ((lastState || {}).extra || {})[v.value];
      m.hidden = !e;
      if (!e || m.dataset.k === v.value) continue;
      m.dataset.k = v.value;
      const keep = m.value || m.dataset.keep, all = [...new Set([...(e.top || []).filter((x) => e.models.includes(x)), ...[...e.models].sort(), ...(keep ? [keep] : [])])];
      m.replaceChildren(...all.map((x) => new Option(x, x)));
      if (all.includes(keep)) m.value = keep;
    }
  }
  const readJob = (root) => ({ prompt: f(root, 'prompt').value, repo: f(root, 'repo').value, class: f(root, 'class').value, vendor: f(root, 'vendor').value, model: f(root, 'model').hidden ? '' : f(root, 'model').value, mode: f(root, 'mode').value });
  const wire = (d, sync) => { const go = () => { syncModels(d); if (sync) sync(); }; d.addEventListener('change', go); d.addEventListener('input', go); go(); };
  const blankInputs = (names, values = {}) => names.map((n) => `<div class="label">${esc(n)}</div><input type="text" class="full" data-blank="${esc(n)}" value="${esc(values[n] ?? '')}" autocomplete="off">`).join('');
  const readBlanks = (root) => Object.fromEntries([...root.querySelectorAll('[data-blank]')].map((i) => [i.dataset.blank, i.value]));

  const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  function scheduleForm(s) {
    const spec = (s && s.spec) || { type: 'daily', time: '09:00' };
    const job = (s && s.job) || { prompt: '', repo: '', class: '', vendor: '', model: '', mode: 'smart' };
    const days = spec.type === 'weekly' ? spec.days : [1, 2, 3, 4, 5];
    // A one-off starts at the next half hour that is at least an hour away, on the daemon's clock.
    const clockAt = (secs) => new Intl.DateTimeFormat('sv-SE', { timeZone: A.tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(secs * 1000)).replace(' ', 'T');
    const once = spec.type === 'once' ? spec.at : clockAt(Math.ceil((A.now + 3600) / 1800) * 1800);
    const type = (v, l) => `<option value="${v}"${spec.type === v ? ' selected' : ''}>${l}</option>`;
    const d = sheet(s ? 'Edit schedule' : 'New schedule', `
      <div class="label">Name</div><input type="text" class="full" data-f="name" value="${esc(s ? s.name : '')}" placeholder="Nightly cleanup" autocomplete="off">
      <div class="label">When</div>
      <div class="line">
        <pick-list data-f="type" aria-label="How often">${type('daily', 'Every day')}${type('weekly', 'On chosen days of the week')}${type('monthly', 'Every month')}${type('every', 'Every few minutes or hours')}${type('once', 'Once')}</pick-list>
        <span data-when="every">every <pick-num data-f="n" min="1" value="${spec.type === 'every' ? spec.n : 2}" aria-label="How many"></pick-num><pick-list data-f="unit" aria-label="Minutes or hours"><option value="hours"${spec.unit !== 'minutes' ? ' selected' : ''}>hours</option><option value="minutes"${spec.unit === 'minutes' ? ' selected' : ''}>minutes</option></pick-list></span>
        <span data-when="monthly">on day <pick-num data-f="day" min="1" max="31" value="${spec.type === 'monthly' ? spec.day : 1}" aria-label="Day of the month"></pick-num></span>
        <span data-when="daily weekly monthly">at <pick-time data-f="time" value="${esc(spec.time || '09:00')}" aria-label="Time of day"></pick-time></span>
        <span data-when="once">at <pick-time data-f="at-time" value="${esc(once.slice(11, 16))}" aria-label="Time of day"></pick-time> on</span>
      </div>
      <pick-date data-when="once" data-f="at-day" value="${esc(once.slice(0, 10))}" min="${esc(clockAt(A.now).slice(0, 10))}" aria-label="Day" style="margin-top:8px"></pick-date>
      <div class="line days" data-when="weekly" style="margin-top:8px">${DAYS.map(([n, l]) => `<button type="button" class="toggle" data-day="${n}" aria-pressed="${days.includes(n)}">${l}</button>`).join('')}</div>
      <p class="dim">Times are this Mac's: ${esc(A.tzLabel)}. If switchboard is off when a run is due, it runs once when it is back, if that is within ${A.graceHours} hours. A run is skipped while the one before it is still going.</p>
      <div class="label">What it runs</div>
      ${A.templates.length ? `<div class="line" style="margin-bottom:8px"><pick-list data-f="what" aria-label="A request or a chain"><option value="">A request</option>${A.templates.map((t) => `<option value="${t.id}"${job.template === t.id ? ' selected' : ''}>The chain: ${esc(t.name)}</option>`).join('')}</pick-list></div>` : ''}
      <div data-what="request"><textarea data-f="prompt" placeholder="What should get done each time?" aria-label="The request">${esc(job.prompt || '')}</textarea>${jobFields(job)}</div>
      <div data-what="template"></div>
      <label class="line" style="margin-top:14px"><input type="checkbox" data-f="paused"${s && s.paused ? ' checked' : ''}> Paused</label>`, {
      ok: s ? 'Save' : 'Create schedule',
      onOk: async () => {
        const t = f(d, 'type').value, what = f(d, 'what') ? f(d, 'what').value : '';
        const body = {
          name: f(d, 'name').value,
          spec: { type: t, n: Number(f(d, 'n').value), unit: f(d, 'unit').value, day: Number(f(d, 'day').value), time: f(d, 'time').value, at: `${f(d, 'at-day').value}T${f(d, 'at-time').value}`, days: [...d.querySelectorAll('[data-day][aria-pressed="true"]')].map((b) => Number(b.dataset.day)) },
          job: what ? { template: Number(what), values: readBlanks(d) } : readJob(d),
          paused: f(d, 'paused').checked,
        };
        await post(`/api/automations/schedules${s ? `/${s.id}` : ''}`, body);
      },
    });
    for (const b of d.querySelectorAll('[data-day]')) b.onclick = () => b.setAttribute('aria-pressed', b.getAttribute('aria-pressed') !== 'true');
    let drawn = null;
    wire(d, () => {
      const t = f(d, 'type').value, what = f(d, 'what') ? f(d, 'what').value : '';
      for (const el of d.querySelectorAll('[data-when]')) el.hidden = !el.dataset.when.split(' ').includes(t);
      d.querySelector('[data-what="request"]').hidden = !!what;
      const box = d.querySelector('[data-what="template"]');
      box.hidden = !what;
      if (what !== drawn) {
        drawn = what;
        const tpl = A.templates.find((x) => String(x.id) === what);
        box.innerHTML = tpl ? (tpl.blanks.length ? blankInputs(tpl.blanks, job.template === tpl.id ? job.values : {}) : '<p class="dim">This chain has no blanks to fill in.</p>') : '';
      }
    });
    f(d, 'name').focus();
  }

  function stepBlock(job) {
    return `<div class="step" data-step><div class="line"><b></b><span class="grow"></span><button type="button" class="ghost" data-up>Move up</button><button type="button" class="ghost" data-rm>Remove</button></div>
      <textarea data-f="prompt" placeholder="What should this step do?" aria-label="The step's request">${esc(job.prompt || '')}</textarea>${jobFields(job)}</div>`;
  }
  function templateForm(t, from) {
    const steps = t ? t.steps : from || [{ prompt: '' }, { prompt: '' }];
    const d = sheet(t ? 'Edit chain' : 'New chain', `
      <div class="label">Name</div><input type="text" class="full" data-f="name" value="${esc(t ? t.name : '')}" placeholder="Fix, then write it up" autocomplete="off">
      <p class="dim">Each step starts when the one before it ends well, and stops the chain if it fails. Write <code>{{previous}}</code> where the result of the step before should go (it is added at the end otherwise), and <code>{{any name}}</code> for a blank you fill in each time you run it.</p>
      <div data-steps>${steps.map(stepBlock).join('')}</div>
      <div class="line" style="margin-top:8px"><button type="button" class="ghost" data-add>${ICON('plus')}<span>Add a step</span></button></div>`, {
      ok: t ? 'Save' : 'Save chain',
      onOk: async () => { await post(`/api/automations/templates${t ? `/${t.id}` : ''}`, { name: f(d, 'name').value, steps: [...d.querySelectorAll('[data-step]')].map(readJob) }); },
    });
    const box = d.querySelector('[data-steps]');
    const number = () => { [...box.children].forEach((el, i) => { el.querySelector('b').textContent = `Step ${i + 1}`; el.querySelector('[data-up]').hidden = i === 0; el.querySelector('[data-rm]').hidden = box.children.length === 1; }); syncModels(d); };
    d.querySelector('[data-add]').onclick = () => { box.insertAdjacentHTML('beforeend', stepBlock({ prompt: '' })); number(); box.lastElementChild.querySelector('textarea').focus(); };
    box.addEventListener('click', (e) => {
      const el = e.target.closest('[data-step]');
      if (!el) return;
      if (e.target.closest('[data-rm]')) el.remove();
      else if (e.target.closest('[data-up]') && el.previousElementSibling) box.insertBefore(el, el.previousElementSibling);
      else return;
      number();
    });
    wire(d);
    number();
    f(d, 'name').focus();
  }
  function runTemplateForm(t) {
    if (!t.blanks.length) return post(`/api/automations/templates/${t.id}/run`, { values: {} }).then(() => { toast('Chain started'); loadAuto(); }, oops);
    const d = sheet(`Run ${t.name}`, `<p class="dim">Fill in the blanks for this run.</p>${blankInputs(t.blanks)}`, {
      ok: 'Run chain',
      onOk: async () => { await post(`/api/automations/templates/${t.id}/run`, { values: readBlanks(d) }); toast('Chain started'); },
    });
    d.querySelector('[data-blank]').focus();
  }

  function watcherForm(w) {
    const v = w || { kind: 'url', url: '', everyMin: 5, failures: 3, contains: '', failFrom: 500, timeoutSec: 15, cooldownMin: 60, dailyCap: 3, job: { prompt: '', repo: '', mode: 'smart' } };
    const cmd = w && w.kind === 'command' ? w : { repo: '', command: '', host: '', everyMin: 30, timeoutMin: 10 };
    const url = w && w.kind === 'url' ? w : { url: '', everyMin: 5, failures: 3, contains: '', failFrom: 500, timeoutSec: 15 };
    const repos = [...new Set([...((lastTasks || {}).repos || []), ...(cmd.repo ? [cmd.repo] : [])])];
    const hosts = [...new Set([...((lastTasks || {}).workers || []).map((x) => x.host).filter(Boolean), ...(cmd.host ? [cmd.host] : [])])];
    const d = sheet(w ? 'Edit watcher' : 'New watcher', `
      <div class="label">Name</div><input type="text" class="full" data-f="name" value="${esc(w ? w.name : '')}" placeholder="Website is up" autocomplete="off">
      <div class="label">What it checks</div>
      <div class="line"><pick-list data-f="kind" aria-label="What it checks"><option value="url"${v.kind === 'url' ? ' selected' : ''}>A web address</option><option value="command"${v.kind === 'command' ? ' selected' : ''}>A command in a project</option></pick-list></div>
      <div data-kind="url">
        <input type="url" class="full" data-f="url" value="${esc(url.url)}" placeholder="https://example.com/" autocomplete="off" aria-label="Address" style="margin-top:8px">
        <div class="line" style="margin-top:8px">every <pick-num data-f="u-every" min="1" value="${url.everyMin}" aria-label="Minutes between checks"></pick-num> minutes, and act after <pick-num data-f="u-fails" min="1" max="20" value="${url.failures}" aria-label="Failed checks in a row"></pick-num> failed checks in a row</div>
        <div class="line" style="margin-top:8px">It is down when it gives <pick-list data-f="failFrom" aria-label="What counts as down"><option value="500"${url.failFrom !== 400 ? ' selected' : ''}>a server error or no answer</option><option value="400"${url.failFrom === 400 ? ' selected' : ''}>any error or no answer</option></pick-list> within <pick-num data-f="timeoutSec" step="5" min="1" max="120" value="${url.timeoutSec}" aria-label="Seconds to wait"></pick-num> seconds</div>
        <div class="line" style="margin-top:8px">or when the page doesn't contain <input type="text" class="grow" data-f="contains" value="${esc(url.contains)}" placeholder="(optional) some text" autocomplete="off" aria-label="Text the page must contain"></div>
      </div>
      <div data-kind="command">
        <div class="line" style="margin-top:8px">In <pick-list data-f="c-repo" aria-label="Project"><option value="">Pick a project</option>${repos.map((r) => `<option${r === cmd.repo ? ' selected' : ''}>${esc(r)}</option>`).join('')}</pick-list>
          on <pick-list data-f="host" aria-label="Which Mac"><option value="">any Mac that has it</option>${hosts.map((h) => `<option${h === cmd.host ? ' selected' : ''}>${esc(h)}</option>`).join('')}</pick-list></div>
        <input type="text" class="full" data-f="command" value="${esc(cmd.command)}" placeholder="Leave empty to run the project's tests" autocomplete="off" spellcheck="false" aria-label="Command" style="margin-top:8px;font-family:var(--mono);font-size:13px">
        <div class="line" style="margin-top:8px">every <pick-num data-f="c-every" step="5" min="10" value="${cmd.everyMin}" aria-label="Minutes between checks"></pick-num> minutes (10 at least), stopped after <pick-num data-f="timeoutMin" min="1" max="60" value="${cmd.timeoutMin}" aria-label="Minutes before it is stopped"></pick-num> minutes</div>
        <p class="dim">A worker runs it in the project's folder at low priority, never while a task is at work in that project. It is broken when the command fails.</p>
      </div>
      <div class="label">The fix task it starts</div>
      <textarea data-f="prompt" placeholder="The site is down. Find out why and fix it." aria-label="The fix request">${esc(v.job.prompt || '')}</textarea>${jobFields(v.job)}
      <p class="dim">What the check found is put where you write <code>{{evidence}}</code>, or added at the end. One task per outage: it stays quiet until the check passes again.</p>
      <div class="line" style="margin-top:10px">At most <pick-num data-f="dailyCap" min="1" max="20" value="${v.dailyCap}" aria-label="Fix tasks a day"></pick-num> fix tasks a day, at least <pick-num data-f="cooldownMin" step="5" min="0" value="${v.cooldownMin}" aria-label="Minutes between fix tasks"></pick-num> minutes apart</div>
      <label class="line" style="margin-top:14px"><input type="checkbox" data-f="paused"${w && w.paused ? ' checked' : ''}> Paused</label>`, {
      ok: w ? 'Save' : 'Create watcher',
      onOk: async () => {
        const kind = f(d, 'kind').value, n = (k) => f(d, k).value;
        const body = { name: n('name'), kind, job: readJob(d), cooldownMin: n('cooldownMin'), dailyCap: n('dailyCap'), paused: f(d, 'paused').checked,
          ...(kind === 'url' ? { url: n('url'), everyMin: n('u-every'), failures: n('u-fails'), failFrom: Number(n('failFrom')), timeoutSec: n('timeoutSec'), contains: n('contains') }
            : { repo: n('c-repo'), host: n('host'), command: n('command'), everyMin: n('c-every'), timeoutMin: n('timeoutMin') }) };
        await post(`/api/automations/watchers${w ? `/${w.id}` : ''}`, body);
      },
    });
    wire(d, () => { for (const el of d.querySelectorAll('[data-kind]')) el.hidden = el.dataset.kind !== f(d, 'kind').value; });
    f(d, 'name').focus();
  }

  function thenForm(id) {
    const t = (lastTask && lastTask.id === id ? lastTask : null) || ((lastTasks || {}).tasks || []).find((x) => x.id === id);
    if (!t) return;
    const live = LIVE.includes(t.status);
    const d = sheet(`After #${id}, then…`, `
      <p class="dim">${live ? `Runs when “${esc(first(titleOf(t), 60))}” finishes, with its result. If that task fails or is stopped, this waits for you.` : `“${esc(first(titleOf(t), 60))}” has finished, so this starts now, with its result.`}</p>
      <textarea data-f="prompt" placeholder="Now write the tests for it…" aria-label="The next request" style="margin-top:10px"></textarea>${jobFields({ repo: 'same', mode: t.modeAuto ? 'smart' : t.mode }, { same: true })}
      <p class="dim">The result is put where you write <code>{{previous}}</code>, or added at the end.</p>`, {
      ok: live ? 'Run it after' : 'Run it now',
      onOk: async () => { await post('/api/automations/chains/then', { taskId: id, ...readJob(d) }); toast(live ? `Runs after #${id}` : 'Started'); loadTasks(); },
    });
    wire(d);
    f(d, 'prompt').focus();
  }

  async function historySheet(kind, x) {
    let list;
    try { list = (await api(`/api/automations/${kind}s/${x.id}/history`)).runs; } catch (e) { return oops(e); }
    const d = sheet(`${x.name}: history`, list.length ? `<div class="hist">${list.map((r) => `<div><time>${esc(r.when)}</time><span>${
      r.taskId != null ? (r.status === 'deleted' ? `Task #${r.taskId} (deleted)` : `<a href="#task/${r.taskId}">${taskLamp({ status: r.status })} #${r.taskId} ${esc(STATUS[r.status] || r.status)}</a> ${esc(first(r.title, 70))}`)
        : r.chainId != null ? `Chain ${esc(String(r.status || '').replace('chain_', ''))}: ${esc(r.title)}` : ''}${r.note ? `<small>${esc(r.note)}</small>` : ''}</span></div>`).join('')}</div>`
      : '<p class="dim">Nothing has run yet.</p>');
    d.addEventListener('click', (e) => { if (e.target.closest('a[href^="#task/"]')) d.close(); });
  }

  // ---- buttons on the page -----------------------------------------------------------------
  const byId = (list, id) => list.find((x) => x.id === id);
  async function call(path, body, done) {
    try { const r = await post(path, body); if (done) toast(typeof done === 'function' ? done(r) : done); } catch (e) { if (e.needToken) oops(e); else tell(sentence(e.message)); }
    loadAuto();
  }
  page.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !A) return;
    const id = Number(b.dataset.id), act = b.dataset.act;
    const s = byId(A.schedules, id), t = byId(A.templates, id), c = byId(A.chains, id), w = byId(A.watchers, id);
    const gone = (what, name) => sure(`Delete the ${what} “${name}”?`, { note: 'Tasks it already started are kept.', yes: 'Delete', bad: true });
    switch (act) {
      case 's-new': return scheduleForm(null);
      case 's-run': return call(`/api/automations/schedules/${id}/run`, {}, (r) => (r.taskId ? `Started task #${r.taskId}` : 'Started')).then(loadTasks);
      case 's-pause': return call(`/api/automations/schedules/${id}/pause`, { on: true });
      case 's-resume': return call(`/api/automations/schedules/${id}/pause`, { on: false });
      case 's-menu': return showMenu(b, [
        { label: 'Edit…', icon: 'edit', run: () => scheduleForm(s) },
        { label: 'History', icon: 'look', run: () => historySheet('schedule', s) },
        null,
        { label: 'Delete…', icon: 'x', bad: true, run: async () => { if (await gone('schedule', s.name)) call(`/api/automations/schedules/${id}/delete`); } },
      ]);
      case 't-new': return templateForm(null);
      case 't-run': return runTemplateForm(t);
      case 't-menu': return showMenu(b, [
        { label: 'Edit…', icon: 'edit', run: () => templateForm(t) },
        null,
        { label: 'Delete…', icon: 'x', bad: true, run: async () => { if (await gone('chain', t.name)) call(`/api/automations/templates/${id}/delete`); } },
      ]);
      case 'c-continue': return call(`/api/automations/chains/${id}/continue`, {}, 'Carrying on').then(loadTasks);
      case 'c-stop': return call(`/api/automations/chains/${id}/stop`, {}, 'Nothing more will follow');
      case 'c-menu': return showMenu(b, [
        { label: 'Save as a chain to run again…', icon: 'copy', run: () => templateForm(null, c.steps.map((x) => ({ prompt: x.prompt, repo: x.repo, class: x.class, vendor: x.vendor, model: x.model, mode: x.mode }))) },
        ...(c.state === 'running' ? [] : [null, { label: 'Remove from this list', icon: 'x', bad: true, run: () => call(`/api/automations/chains/${id}/delete`) }]),
      ]);
      case 'w-new': return watcherForm(null);
      case 'w-check': return call(`/api/automations/watchers/${id}/check`, {}, (r) => (r.asked === 'queued' ? 'A worker will run it in a few seconds' : 'Checked'));
      case 'w-pause': return call(`/api/automations/watchers/${id}/pause`, { on: true });
      case 'w-resume': return call(`/api/automations/watchers/${id}/pause`, { on: false });
      case 'w-menu': return showMenu(b, [
        { label: 'Edit…', icon: 'edit', run: () => watcherForm(w) },
        { label: 'History', icon: 'look', run: () => historySheet('watcher', w) },
        null,
        { label: 'Delete…', icon: 'x', bad: true, run: async () => { if (await gone('watcher', w.name)) call(`/api/automations/watchers/${id}/delete`); } },
      ]);
    }
  });

  // ---- the pane: #automations ---------------------------------------------------------------
  // The page's own router runs first and, not knowing this hash, shows the composer: put this page in its place.
  function route() {
    const on = shown();
    page.hidden = !on;
    $('autorow').classList.toggle('on', on);
    if (!on) return;
    document.body.dataset.pane = 'automations';
    for (const p of ['new', 'task', 'quota']) $('p-' + p).hidden = true;
    $('newrow').classList.remove('on');
    $('strip').classList.remove('on');
    if (A) draw(); else setHTML(page, '<h1>Automations</h1><p class="dim">Loading…</p>');
    loadAuto();
  }
  addEventListener('hashchange', route);
  route();
  loadAuto();
  // The page keeps itself current while it is open; elsewhere the markers only need an occasional look.
  let beat = 0;
  setInterval(() => { if (document.hidden) return; beat++; if (shown() ? !document.querySelector('.autodlg') : beat % 6 === 0) loadAuto(); }, 5000);
})();
