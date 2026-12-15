// Usage, Memory and Share for the dashboard (the daemon side is src/features/insight.ts).
// Loaded after the page's own script, so its helpers (api, $, esc, setHTML, ICON, toast, name, vcolor, …) are
// here to use. Three panes of its own (#usage, #memory, #memory/<project>), a Share… entry in a task's menu, a
// Shared marker in a task's header, and links from the sidebar and the Quota pane.
(() => {
  const pane = document.createElement('section');
  pane.id = 'p-insight';
  pane.hidden = true;
  $('pane').append(pane);

  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });
  const pct = (r) => (r == null ? '–' : `${Math.round(r * 100)}%`);
  const took = (s) => (s == null ? '–' : dur(s));
  const hours = (s) => (s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(s < 36000 ? 1 : 0)}h`);
  const money = (n) => (n >= 0.005 ? `$${n.toFixed(2)}` : '–');
  const size = (n) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  const dayLabel = (d) => new Date(`${d}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const repoName = (r) => (r ? esc(r) : 'No project');

  // ---- sidebar and Quota pane links ----
  const links = document.createElement('nav');
  links.className = 'ins-links';
  links.setAttribute('aria-label', 'More');
  links.innerHTML = '<a href="#usage">Usage</a><a href="#memory">Memory</a>';
  $('strip').before(links);

  let shares = { list: [], byTask: new Map(), mode: 'dry', dryRun: true, where: '' };
  async function loadShares() {
    try {
      const d = await api('/api/shares');
      shares = { list: d.shares, byTask: new Map(d.shares.filter((s) => s.task != null).map((s) => [s.task, s])), mode: d.mode, dryRun: d.dryRun, where: d.where };
    } catch { return; }
    if (typeof lastTask !== 'undefined' && lastTask) markHead(lastTask);
    drawQuotaExtra();
  }

  function drawQuotaExtra() {
    const host = $('p-quota');
    if (!host || !host.firstChild) return;
    let box = host.querySelector('.ins-quota');
    if (!box) { box = document.createElement('div'); box.className = 'ins-quota'; host.append(box); }
    const rows = shares.list.map((s) => `<div><div class="body">${s.task != null ? `<a href="#task/${s.task}">${esc(s.title || `Task #${s.task}`)}</a>` : `<span>${esc(s.title || 'A deleted task')} <small style="display:inline">(its task was deleted)</small></span>`}<code>${s.dryRun ? 'Test mode, not on the web' : esc(s.url)}</code></div>
      ${s.dryRun ? '' : `<button type="button" class="ghost" data-ins="copy" data-url="${esc(s.url)}">${ICON('copy')}<span>Copy link</span></button>`}
      <button type="button" class="quiet bad" data-ins="unshare" data-slug="${esc(s.slug)}">Unshare</button></div>`).join('');
    setHTML(box, `<div class="label">History and memory</div>
      <div class="rows ins-projects"><div><a href="#usage"><span>Usage history<small> · tasks, time and cost by day, agent and project</small></span><span>›</span></a></div>
      <div><a href="#memory"><span>Project memory<small> · what agents are told when a task starts</small></span><span>›</span></a></div></div>
      <div class="label">Shared pages</div>
      ${rows ? `<div class="rows ins-shares">${rows}</div>` : '<p class="dim" style="margin:0 9px">Nothing is shared. Share… in a task\'s menu makes a read-only page of that one conversation.</p>'}
      ${shares.dryRun ? `<p class="dim" style="margin:8px 9px 0">${esc(shares.where)} To publish for real, set the mode in config/share.json.</p>` : ''}`);
  }
  const drawQuota0 = window.drawQuota;
  window.drawQuota = function () { drawQuota0.apply(this, arguments); drawQuotaExtra(); };

  // ---- a task's header: the project name opens its memory, and a shared task says so ----
  function markHead(t) {
    const sub = document.querySelector('#thead .tsub');
    if (!sub) return;
    if (t.repo && !sub.querySelector('.ins-repo')) {
      const span = [...sub.children].find((n) => n.tagName === 'SPAN' && !n.firstElementChild && n.textContent === t.repo);
      if (span) span.innerHTML = `<a class="ins-repo" href="#memory/${encodeURIComponent(t.repo)}" title="What agents remember about this project">${esc(t.repo)}</a>`;
    }
    const s = shares.byTask.get(t.id), mark = sub.querySelector('.ins-shared');
    if (s && !mark) sub.insertAdjacentHTML('beforeend', `<span class="sep ins-sep">·</span><button type="button" class="ins-shared" data-ins="sheet" data-task="${t.id}" title="This conversation has a public page">Shared</button>`);
    if (!s && mark) { mark.remove(); sub.querySelector('.ins-sep')?.remove(); }
  }
  const drawHead0 = window.drawHead;
  window.drawHead = function (t) { drawHead0.apply(this, arguments); markHead(t); };

  // ---- Share… in the task's menu ----
  let menuTask = null;
  const taskMenu0 = window.taskMenu;
  window.taskMenu = function (e, id) { menuTask = id; try { return taskMenu0.apply(this, arguments); } finally { menuTask = null; } };
  const showMenu0 = window.showMenu;
  window.showMenu = function (anchor, items) {
    if (menuTask != null) {
      // After the other ways to take the conversation out; failing that, ahead of the last group (archive, delete).
      const id = menuTask, dl = items.findIndex((it) => it && it.label === 'Download as Markdown');
      const at = dl >= 0 ? dl + 1 : Math.max(0, items.lastIndexOf(null));
      items = [...items.slice(0, at), { label: shares.byTask.has(id) ? 'Shared page…' : 'Share…', icon: 'out', run: () => shareSheet(id) }, ...items.slice(at)];
    }
    return showMenu0.call(this, anchor, items);
  };

  // ---- the share sheet: what will be public, then the link ----
  let sheet = null;
  function closeSheet() { sheet?.remove(); sheet = null; }
  function openSheet(html) {
    closeSheet();
    sheet = document.createElement('div');
    sheet.className = 'ins-sheet';
    sheet.innerHTML = `<div class="ins-box" role="dialog" aria-modal="true" aria-label="Share">${html}</div>`;
    sheet.addEventListener('pointerdown', (e) => { if (e.target === sheet) closeSheet(); });
    document.body.append(sheet);
    return sheet.firstChild;
  }
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheet) closeSheet(); });

  const linkRow = (s) => (s.dryRun
    ? `<p class="dim">Test mode: nothing is on the web. The page was written to a folder on the Mac that runs switchboard.</p>`
    : `<div class="ins-link"><code>${esc(s.url)}</code><button type="button" class="quiet" data-ins="copy" data-url="${esc(s.url)}">Copy link</button><a class="quiet" href="${esc(s.url)}" target="_blank" rel="noopener">Open</a></div>`);

  async function shareSheet(id) {
    const box = openSheet('<h2>Share this conversation</h2><p class="dim">Making the page…</p>');
    let d;
    try { d = await post(`/api/tasks/${id}/share`); } catch (e) { if (e.needToken) { closeSheet(); return oops(e); } box.innerHTML = `<h2>Share this conversation</h2><p class="bad">${esc(e.message)}</p><div class="foot"><button type="button" class="quiet" data-ins="close">Close</button></div>`; return; }
    if (!sheet) return;
    const was = d.shared;
    box.innerHTML = `<h2>${was ? 'Shared page' : 'Share this conversation'}</h2>
      ${was ? `${linkRow(was)}<p class="dim">${d.same ? 'The public page matches the conversation as it is now.' : 'The conversation has changed since it was shared. Publish again to update the page; the link stays the same.'}</p>`
        : `<p class="dim">This makes one read-only page with this conversation, its result and its changes. Anyone with the link can read it; search engines are told not to list it. Your dashboard stays private.</p>`}
      ${d.notes.length ? `<ul>${d.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
      <p class="dim">${was && d.same ? 'What is public:' : 'Exactly what will be public'} (${size(d.bytes)}). Read it through before you publish.</p>
      <iframe sandbox="" referrerpolicy="no-referrer" title="Preview of the shared page"></iframe>
      <div class="foot"><span class="grow">${esc(d.where)}</span>
        ${was ? `<button type="button" class="quiet bad" data-ins="unshare" data-slug="${esc(was.slug)}">Unshare</button>` : ''}
        <button type="button" class="quiet" data-ins="close">${was && d.same ? 'Done' : 'Cancel'}</button>
        ${was && d.same ? '' : `<button type="button" class="ink" data-ins="publish" data-task="${id}" data-hash="${esc(d.hash)}">${was ? 'Publish again' : 'Publish'}</button>`}</div>`;
    box.querySelector('iframe').srcdoc = d.html;
  }

  async function publish(btn) {
    const id = Number(btn.dataset.task);
    btn.disabled = true; btn.textContent = 'Publishing…';
    let d;
    try { d = await post(`/api/tasks/${id}/share`, { confirm: true, hash: btn.dataset.hash }); } catch (e) { btn.disabled = false; btn.textContent = 'Publish'; return e.needToken ? oops(e) : tell(e.message); }
    await loadShares();
    if (!sheet) return;
    sheet.firstChild.innerHTML = `<h2>${d.dryRun ? 'Written, not published' : 'Shared'}</h2>${linkRow(d)}
      <p class="dim">${esc(d.note || '')}</p>
      <div class="foot"><button type="button" class="quiet bad" data-ins="unshare" data-slug="${esc(d.slug)}">Unshare</button><button type="button" class="ink" data-ins="close">Done</button></div>`;
  }

  async function unshare(btn) {
    if (!await sure('Take this page down?', { note: 'The link will stop working.', yes: 'Take it down', bad: true })) return;
    btn.disabled = true;
    try { const d = await post(`/api/shares/${btn.dataset.slug}/unshare`); toast(d.note || 'Unshared'); } catch (e) { btn.disabled = false; return e.needToken ? oops(e) : tell(e.message); }
    closeSheet();
    await loadShares();
  }

  // ---- Usage ----
  let days = Number(localStorage.sbUsageDays) || 30, by = localStorage.sbUsageBy === 'time' ? 'time' : 'tasks', usage = null;
  const SERIES = ['claude', 'codex', 'agy'];
  const colour = (k) => (SERIES.includes(k) ? `var(--${k})` : k === 'unsplit' || k === 'none' ? 'var(--faint)' : 'var(--muted)');
  const seriesName = (k, u) => (k === 'unsplit' ? 'Not split by agent' : k === 'none' ? 'Not picked up' : (u.vendors.find((v) => v.vendor === k) || {}).name || NAMES[k] || k);

  // A stacked bar a day, drawn by hand: one <rect> per agent per day, a few grid lines, first and last dates.
  function chart(u) {
    const key = by === 'time' ? 'secs' : 'tasks';
    const keys = [...new Set(u.daily.flatMap((d) => Object.keys(d[key])))];
    keys.sort((a, b) => (SERIES.indexOf(a) < 0 ? 9 : SERIES.indexOf(a)) - (SERIES.indexOf(b) < 0 ? 9 : SERIES.indexOf(b)) || (a === 'unsplit' || a === 'none' ? 1 : 0) - (b === 'unsplit' || b === 'none' ? 1 : 0) || a.localeCompare(b));
    const totals = u.daily.map((d) => keys.reduce((s, k) => s + (d[key][k] || 0), 0));
    const top = Math.max(...totals, 0);
    if (!top) return `<div class="card ins-chart"><p class="dim" style="margin:0">${by === 'time' ? 'No agent time recorded in these days.' : 'No tasks in these days.'}</p></div>`;
    // A round number at or above the tallest bar, for the axis.
    const unit = by === 'time' ? (top > 7200 ? 3600 : top > 120 ? 60 : 1) : 1;
    const raw = top / unit, step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000].find((s) => raw / s <= 4) || 10000;
    const max = Math.max(step, Math.ceil(raw / step) * step) * unit;
    const W = 720, H = 200, L = 34, R = 4, T = 8, B = 20, w = (W - L - R) / u.daily.length, gap = Math.min(4, w * 0.22);
    const y = (v) => T + (H - T - B) * (1 - v / max);
    const fmt = (v) => (by === 'time' ? (unit === 3600 ? `${v / 3600}h` : unit === 60 ? `${v / 60}m` : `${v}s`) : String(v));
    let svg = '';
    for (let g = 0; g <= max / unit / step; g++) {
      const v = g * step * unit;
      svg += `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 3}" text-anchor="end">${fmt(v)}</text>`;
    }
    u.daily.forEach((d, i) => {
      let base = 0;
      const tip = `${dayLabel(d.day)}: ${keys.filter((k) => d[key][k]).map((k) => `${seriesName(k, u)} ${by === 'time' ? hours(d[key][k]) : d[key][k]}`).join(', ') || 'nothing'}`;
      for (const k of keys) {
        const v = d[key][k] || 0;
        if (!v) continue;
        const y1 = y(base + v), h = y(base) - y1;
        svg += `<rect class="bar" x="${(L + i * w + gap / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${Math.max(1, w - gap).toFixed(1)}" height="${Math.max(0.5, h).toFixed(1)}" fill="${colour(k)}"><title>${esc(tip)}</title></rect>`;
        base += v;
      }
    });
    const marks = u.daily.length <= 7 ? u.daily.map((_, i) => i) : [0, Math.floor((u.daily.length - 1) / 2), u.daily.length - 1];
    for (const i of marks) svg += `<text x="${(L + i * w + w / 2).toFixed(1)}" y="${H - 5}" text-anchor="${i === 0 && u.daily.length > 7 ? 'start' : i === u.daily.length - 1 && u.daily.length > 7 ? 'end' : 'middle'}">${esc(dayLabel(u.daily[i].day))}</text>`;
    return `<div class="card ins-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${by === 'time' ? 'Agent time' : 'Tasks'} a day, by agent">${svg}</svg>
      <div class="ins-legend">${keys.map((k) => `<span><i style="--c:${colour(k)}"></i>${esc(seriesName(k, u))}</span>`).join('')}</div></div>`;
  }

  function drawUsage() {
    const u = usage;
    const head = `<div class="head"><h1>Usage</h1><div class="ins-tools">
      <div class="ins-seg" role="group" aria-label="Chart shows">${[['tasks', 'Tasks'], ['time', 'Time']].map(([k, l]) => `<button type="button" data-ins="by" data-v="${k}" aria-pressed="${by === k}">${l}</button>`).join('')}</div>
      <div class="ins-seg" role="group" aria-label="Time range">${[7, 30, 90].map((n) => `<button type="button" data-ins="days" data-v="${n}" aria-pressed="${days === n}">${n} days</button>`).join('')}</div></div></div>`;
    if (!u) return setHTML(pane, `${head}<p class="dim">Loading…</p>`);
    if (!u.totals.tasks && !u.vendors.length) {
      return setHTML(pane, `${head}<div class="ins-empty"><b>Nothing to show yet</b>No tasks in the last ${u.days} days. Once some have run, this page shows how many there were, how long they took, what they cost, and which agent does best at what.</div>`);
    }
    const t = u.totals;
    const totals = `<div class="ins-totals">
      <div class="card"><b>${t.tasks}</b><span>${t.tasks === 1 ? 'task' : 'tasks'}</span></div>
      <div class="card"><b>${pct(t.rate)}</b><span>finished well${t.ok + t.bad ? ` (${t.ok} of ${t.ok + t.bad})` : ''}</span></div>
      <div class="card"><b>${took(t.medianSecs)}</b><span>typical time to finish</span></div>
      <div class="card"><b>${hours(t.secs)}</b><span>agent time</span></div>
      <div class="card"><b>${kTok(t.tokensIn + t.tokensOut)}</b><span>tokens</span></div>
      <div class="card"><b>${t.usd >= 0.005 ? `$${t.usd.toFixed(2)}` : '$0'}</b><span>paid</span></div></div>`;
    const who = (v) => `<span class="jack">${lamp(vcolor(v.vendor))}<b>${esc(v.name)}</b></span>`;
    const vendors = u.vendors.length ? `<div class="label">By agent</div><div class="ins-table"><table>
      <tr><th>Agent</th><th>Tasks</th><th>Finished well</th><th>Typical time</th><th>Agent time</th><th>Tokens</th><th>Paid</th></tr>
      ${u.vendors.map((v) => `<tr><td>${who(v)}${v.reviews ? ` <small>+ ${plural(v.reviews, 'review')}</small>` : ''}</td><td>${v.tasks}</td><td>${pct(v.rate)}${v.ok + v.bad ? ` <small>${v.ok} of ${v.ok + v.bad}</small>` : ''}</td><td>${took(v.medianSecs)}</td><td>${v.secs ? hours(v.secs) : '–'}</td><td>${v.tokensIn + v.tokensOut ? kTok(v.tokensIn + v.tokensOut) : '–'}</td><td>${money(v.usd)}</td></tr>`).join('')}
      ${u.unsplit.secs >= 1 || u.unsplit.tokensIn + u.unsplit.tokensOut ? `<tr><td><span class="jack">${lamp('var(--faint)')}<b>Not split by agent</b></span></td><td></td><td></td><td></td><td>${u.unsplit.secs >= 1 ? hours(u.unsplit.secs) : '–'}</td><td>${kTok(u.unsplit.tokensIn + u.unsplit.tokensOut)}</td><td></td></tr>` : ''}
      </table></div>
      <p class="dim" style="margin:8px 9px 0">${u.since ? `Time and tokens are counted per agent since ${new Date(u.since * 1000).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}. Before that a task kept one total for everyone who worked on it, shown as not split.` : 'Time and tokens per agent start being counted with the next task. Until now a task kept one total for everyone who worked on it, shown as not split.'} Finished well means merged, deployed or answered; held, failed, cancelled and failed deploys count against. Open PRs and unfinished tasks are left out.</p>` : '';
    const projects = u.projects.length ? `<div class="label">By project</div><div class="ins-table"><table>
      <tr><th>Project</th><th>Tasks</th><th>Finished well</th><th>Typical time</th><th>Agent time</th><th>Tokens</th><th>Paid</th></tr>
      ${u.projects.map((p) => `<tr><td>${p.repo ? `<a href="#memory/${encodeURIComponent(p.repo)}" style="text-decoration:none">${esc(p.repo)}</a>` : 'No project'}</td><td>${p.tasks}</td><td>${pct(p.rate)}</td><td>${took(p.medianSecs)}</td><td>${p.secs ? hours(p.secs) : '–'}</td><td>${p.tokensIn + p.tokensOut ? kTok(p.tokensIn + p.tokensOut) : '–'}</td><td>${money(p.usd)}</td></tr>`).join('')}
      </table></div>` : '';
    const cols = u.vendors.filter((v) => u.best.some((b) => b.rows.some((r) => r.vendor === v.vendor)));
    const best = u.best.length && cols.length ? `<div class="label">Who is best at what</div>
      ${u.takeaways.length ? `<ul class="ins-take">${u.takeaways.map((x) => `<li>${esc(x.text)}</li>`).join('')}</ul>` : ''}
      <div class="ins-table"><table><tr><th>Kind of task</th>${cols.map((v) => `<th>${esc(v.name)}</th>`).join('')}</tr>
      ${u.best.map((b) => `<tr><td>${esc(b.name)}</td>${cols.map((v) => {
        const r = b.rows.find((x) => x.vendor === v.vendor);
        if (!r) return '<td class="thin">–</td>';
        return `<td${r.thin ? ' class="thin"' : ''}>${pct(r.rate)} <small>of ${r.n}${r.medianSecs != null ? ` · ${took(r.medianSecs)}` : ''}${r.thin ? ' · too few to tell' : ''}</small></td>`;
      }).join('')}</tr>`).join('')}</table></div>
      <p class="dim" style="margin:8px 9px 0">Each cell: how often that agent's tasks of this kind finished well, out of how many, and the typical time. ${u.takeaways.length ? '' : `A comparison is written out only when two agents have each done at least 8 tasks of a kind and the gap between them is wide.`}</p>` : '';
    setHTML(pane, `${head}${totals}<div class="label">${by === 'time' ? 'Agent time a day' : 'Tasks a day'}</div>${chart(u)}${vendors}${projects}${best}`);
  }
  async function loadUsage() {
    drawUsage();
    try { usage = await api(`/api/insight/usage?days=${days}`); } catch (e) { if (e.needToken) return oops(e); return setHTML(pane, `<div class="head"><h1>Usage</h1></div><p class="bad">${esc(e.message)}</p>`); }
    if (view === 'usage') drawUsage();
  }

  // ---- Memory ----
  let mem = null, memRepo = null, editing = null;
  const noteRow = (n, now) => {
    const from = n.sourceTask ? (n.sourceTitle != null ? `From <a href="#task/${n.sourceTask}">task #${n.sourceTask}</a>: ${esc(n.sourceTitle)}` : `From task #${n.sourceTask} (deleted since)`) : 'Written by you';
    if (editing === n.id) {
      return `<div><div class="body"><textarea class="ins-field" id="ins-edit" maxlength="500">${esc(n.text)}</textarea>
        <div class="row2" style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px"><button type="button" class="quiet" data-ins="edit-cancel">Cancel</button><button type="button" class="ink" data-ins="edit-save" data-id="${n.id}">Save</button></div></div></div>`;
    }
    return `<div class="${n.disabled ? 'off' : ''}"><div class="body"><p>${n.pinned ? '<span class="ins-pin">Pinned</span>' : ''}${esc(n.text)}</p><small>${from} · ${n.disabled ? 'turned off, agents are not told' : ago(n.updatedAt, now)}</small></div>
      <div class="acts"><button type="button" class="ghost" data-ins="note" data-id="${n.id}" data-k="pinned" data-v="${!n.pinned}">${n.pinned ? 'Unpin' : 'Pin'}</button>
      <button type="button" class="ghost" data-ins="note" data-id="${n.id}" data-k="disabled" data-v="${!n.disabled}">${n.disabled ? 'Turn on' : 'Turn off'}</button>
      <button type="button" class="ghost" data-ins="edit" data-id="${n.id}">Edit</button>
      <button type="button" class="ghost bad" data-ins="note-del" data-id="${n.id}">Delete</button></div></div>`;
  };
  const noteList = (notes, now, empty) => (notes.length ? `<div class="rows ins-notes">${notes.map((n) => noteRow(n, now)).join('')}</div>` : `<p class="dim" style="margin:0 9px">${empty}</p>`);
  const addBox = (repo) => `<form class="ins-add" data-repo="${esc(repo)}"><textarea class="ins-field" maxlength="500" placeholder="${repo ? 'Add a note about this project: how it builds or deploys, a rule to follow, something to avoid' : 'Add a note that holds for every project: how you like things done'}" aria-label="Add a note"></textarea>
    <div class="row2"><label><input type="checkbox"> Pin it (pinned notes are told first and never drop off)</label><button class="ink">Add a note</button></div></form>`;

  function drawMemory() {
    const now = Date.now() / 1000;
    if (!mem) return setHTML(pane, '<div class="head"><h1>Memory</h1></div><p class="dim">Loading…</p>');
    const intro = '<p class="dim" style="margin:-12px 0 4px">Short notes that agents are given when a task starts, so they already know what earlier tasks learned. When an agent finishes a task it may add up to three. They are background for the agent, not orders: what you ask for in the task always wins.</p>';
    if (memRepo == null) {
      const known = [...new Set([...mem.projects.map((p) => p.repo), ...(((typeof lastTasks !== 'undefined' && lastTasks) || {}).repos || [])])].sort();
      const have = new Map(mem.projects.map((p) => [p.repo, p]));
      return setHTML(pane, `<div class="head"><h1>Memory</h1></div>${intro}
        <div class="label">Everywhere</div>${noteList(mem.global, now, 'No notes yet. A note here is given to every task, whatever the project.')}${addBox('')}
        <div class="label">Projects</div>
        ${known.length ? `<div class="rows ins-projects">${known.map((r) => `<div><a href="#memory/${encodeURIComponent(r)}"><span>${esc(r)}</span><small>${have.has(r) ? `${plural(have.get(r).active, 'note')}${have.get(r).notes > have.get(r).active ? `, ${have.get(r).notes - have.get(r).active} turned off` : ''} ›` : 'No notes ›'}</small></a></div>`).join('')}</div>` : '<p class="dim" style="margin:0 9px">No projects yet.</p>'}`);
    }
    const active = mem.notes.filter((n) => !n.disabled).length;
    setHTML(pane, `<div class="head"><h1>${repoName(memRepo)}</h1><a class="quiet" href="#memory">All memory</a></div>${intro}
      <div class="label">What agents are told about this project${active ? ` · ${active} of ${mem.cap}` : ''}</div>
      ${noteList(mem.notes, now, 'No notes yet. Agents add up to three when they finish a task here, and you can write your own.')}${addBox(memRepo)}
      ${active >= mem.cap ? `<p class="dim" style="margin:8px 9px 0">A project keeps ${mem.cap} notes in use. When a new one arrives, the one that has gone longest without coming up again drops off. Pinned notes stay.</p>` : ''}
      <div class="label">Told to every task, whatever the project</div>${noteList(mem.global, now, 'Nothing yet.')}
      <p class="dim" style="margin:8px 9px 0"><a href="#memory">Edit the notes for every project</a></p>`);
  }
  async function loadMemory() {
    const repo = memRepo;
    try { const d = await api(repo == null ? '/api/memory' : `/api/memory?repo=${encodeURIComponent(repo)}`); if (repo !== memRepo) return; mem = d; } catch (e) { if (e.needToken) return oops(e); return setHTML(pane, `<div class="head"><h1>Memory</h1></div><p class="bad">${esc(e.message)}</p>`); }
    if (view === 'memory') drawMemory();
  }
  const guard = async (fn) => { try { await fn(); } catch (e) { if (e.needToken) oops(e); else tell(e.message); } };

  // ---- clicks ----
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ins]');
    if (!b) return;
    const act = b.dataset.ins;
    if (act === 'close') closeSheet();
    else if (act === 'copy') copySay(b.dataset.url, 'Link copied');
    else if (act === 'sheet') shareSheet(Number(b.dataset.task));
    else if (act === 'publish') publish(b);
    else if (act === 'unshare') unshare(b);
    else if (act === 'days') { days = Number(b.dataset.v); localStorage.sbUsageDays = days; usage = null; loadUsage(); }
    else if (act === 'by') { by = b.dataset.v; localStorage.sbUsageBy = by; drawUsage(); }
    else if (act === 'note') guard(async () => { await post(`/api/memory/${b.dataset.id}`, { [b.dataset.k]: b.dataset.v === 'true' }); await loadMemory(); });
    else if (act === 'note-del') guard(async () => { if (!await sure('Delete this note?', { note: 'Agents will no longer be told it.', yes: 'Delete', bad: true })) return; await post(`/api/memory/${b.dataset.id}/delete`); await loadMemory(); });
    else if (act === 'edit') { editing = Number(b.dataset.id); drawMemory(); document.getElementById('ins-edit')?.focus(); }
    else if (act === 'edit-cancel') { editing = null; drawMemory(); }
    else if (act === 'edit-save') guard(async () => { await post(`/api/memory/${b.dataset.id}`, { text: document.getElementById('ins-edit').value }); editing = null; await loadMemory(); });
  });
  pane.addEventListener('submit', (e) => {
    const f = e.target.closest('.ins-add');
    if (!f) return;
    e.preventDefault();
    const ta = f.querySelector('textarea'), text = ta.value.trim();
    if (!text) return ta.focus();
    guard(async () => {
      const d = await post('/api/memory', { repo: f.dataset.repo, text, pinned: f.querySelector('input').checked });
      if (!d.added) toast('A note already says that');
      pane._h = null; // the form is redrawn empty
      await loadMemory();
    });
  });

  // ---- which pane ----
  let view = '';
  function route() {
    const h = location.hash.slice(1);
    const m = h.match(/^memory(?:\/(.*))?$/);
    view = h === 'usage' ? 'usage' : m ? 'memory' : '';
    pane.hidden = !view;
    for (const a of links.children) a.classList.toggle('on', a.getAttribute('href') === `#${view}`);
    if (!view) return;
    for (const p of ['new', 'task', 'quota']) $('p-' + p).hidden = true;
    document.body.dataset.pane = 'insight';
    $('newrow').classList.remove('on');
    $('pane').scrollTop = 0;
    if (view === 'usage') loadUsage();
    else {
      let repo = null;
      try { repo = m[1] ? decodeURIComponent(m[1]) : null; } catch {}
      if (repo !== memRepo) { mem = null; editing = null; }
      memRepo = repo;
      drawMemory();
      loadMemory();
    }
  }
  addEventListener('hashchange', route);
  route();
  loadShares();
  setInterval(() => { if (!document.hidden) loadShares(); }, 60000);
})();
