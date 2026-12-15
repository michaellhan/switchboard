// follow: the open task as it happens. The agent's answer appears as it is written, and its reasoning is a
// folded "Thought for 12s" line inside the process.
//
// It works by standing in front of the dashboard's own functions (blocks, step, work, nowDoing) and asking the
// daemon for the text being written (GET /api/tasks/:id/live, held open until something changes). Against a
// daemon without that route it switches itself off and the dashboard behaves as before.
(() => {
  // The message being written in the open task: its text so far, and the log line it comes after.
  let F = { task: 0, v: '', text: '', base: 0, thinking: false };
  let off = false;

  const thought = (secs) => (secs >= 1 ? `Thought for <b>${dur(secs)}</b>` : 'Thought for a moment');
  const chev = () => ICON('chev').replace('"ic"', '"ic chev"');

  // Reasoning: one quiet line that opens. With nothing to read (Codex keeps its reasoning to itself) it is only the line.
  function thinkRow(e) {
    if (!e.text) return `<div class="st note">${thought(e.secs || 0)}</div>`;
    const k = 't' + e.id;
    return `<details class="work think" data-w="${k}"${openWork.has(k) ? ' open' : ''}><summary><span>${thought(e.secs || 0)}</span>${chev()}</summary><div class="thought">${esc(e.text)}</div></details>`;
  }

  const step0 = step;
  step = (e) => e.kind === 'thinking' ? { type: 'think', html: thinkRow(e) } : step0(e);

  const work0 = work;
  work = function (rows) {
    if (!rows.every((e) => e.kind === 'thinking')) return work0(rows);
    // Only reasoning between two messages: the line says so, instead of naming a step that isn't one.
    const k = 'w' + rows[0].id;
    if (rows.length === 1) return { k, cls: 'one', html: thinkRow(rows[0]) };
    const secs = rows.reduce((a, e) => a + (e.secs || 0), 0), said = rows.filter((e) => e.text);
    if (!said.length) return { k, cls: 'one', html: `<div class="st note">${thought(secs)}</div>` };
    return { k, cls: '', html: `<details class="work think" data-w="${k}"${openWork.has(k) ? ' open' : ''}><summary><span>${thought(secs)}</span>${chev()}</summary>${said.map((e) => `<div class="thought">${esc(e.text)}</div>`).join('')}</details>` };
  };

  // The message being written goes in as the log's last line, so it is placed like any other: along the way it is
  // part of the process, and once it is long enough to be the answer it grows in its place.
  const blocks0 = blocks;
  blocks = function (t, live, approvals) {
    if (F.task !== t.id || !F.text) return blocks0(t, live, approvals);
    const log = openLog, done = log.find((e) => e.kind === 'text' && e.id > F.base);
    if (done) {
      // The finished message is in the log: it takes the growing one's place on the page, so nothing blinks.
      const n = document.querySelector('#t-log > [data-k="partial"]');
      if (n && !document.querySelector(`#t-log > [data-k="e${done.id}"]`)) n.dataset.k = 'e' + done.id;
    } else if (live) {
      openLog = [...log, { id: 'partial', at: log.at(-1)?.at ?? t.createdAt, kind: 'text', text: F.text, growing: true }];
      try { return blocks0(t, live, approvals); } finally { openLog = log; }
    }
    return blocks0(t, live, approvals);
  };
  const nowDoing0 = nowDoing;
  nowDoing = function (t, approvals) {
    const d = nowDoing0(t, approvals);
    return F.task === t.id && F.thinking && t.status === 'running' && d.word ? { word: 'Thinking' } : d;
  };

  // The conversation again, with what is being written: the same steps the dashboard takes after a poll.
  function redraw() {
    if (!logReady) return;
    const pane = $('pane'), stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 80;
    redrawLog();
    if (stick) pane.scrollTop = pane.scrollHeight;
    onScroll();
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function watch() {
    for (;;) {
      const id = open;
      if (off) return;
      if (!id || !openLive || document.hidden || !logReady) { await sleep(600); continue; }
      if (F.task !== id) F = { task: id, v: '', text: '', base: 0, thinking: false };
      const asked = Date.now();
      let s;
      try { s = await api(`/api/tasks/${id}/live?v=${encodeURIComponent(F.v)}&wait=20`); }
      catch (e) { if (e.message === 'not found') off = true; else await sleep(3000); continue; }
      if (open !== id || F.task !== id) continue;
      if (s.v === F.v) { if (Date.now() - asked < 300) await sleep(1000); continue; }
      F.v = s.v;
      // Bring the log up to date first, so a finished message is on the page before its growing copy goes.
      for (let i = 0; i < 3 && s.last > openAfter && open === id; i++) { if (i) await sleep(200); await loadDetail(); }
      if (open !== id) continue;
      F.text = s.text; F.base = s.base; F.thinking = s.thinking;
      redraw();
    }
  }
  watch();
})();
