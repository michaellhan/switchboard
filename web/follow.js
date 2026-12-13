// follow: the open task as it happens. The agent's answer appears as it is written, its reasoning is a
// folded "Thought for 12s" line, and the pictures it saves to its outbox show on its side of the conversation.
//
// It works by standing in front of three of the dashboard's own functions (blocks, step, work) and asking the
// daemon for the text being written (GET /api/tasks/:id/live, held open until something changes). Against a
// daemon without that route it switches itself off and the dashboard behaves as before.
(() => {
  // The message being written in the open task: its text so far, and the log line it comes after.
  let F = { task: 0, v: '', text: '', base: 0, thinking: false };
  let off = false;

  const thought = (secs) => (secs >= 1 ? `Thought for <b>${dur(secs)}</b>` : 'Thought for a moment');
  const plain = (secs) => (secs >= 1 ? `Thought for ${dur(secs)}` : 'Thought for a moment');
  const chev = () => ICON('chev').replace('"ic"', '"ic chev"');

  // Log lines as the dashboard's own code can place them: reasoning rides with the steps, a picture with the notes.
  const shape = (e) => e.kind === 'thinking' ? { id: e.id, at: e.at, kind: 'step', text: plain(e.secs || 0), think: true, said: e.text || '', secs: e.secs || 0 }
    : e.kind === 'picture' ? { id: e.id, at: e.at, kind: 'info', text: '', pic: true, caption: e.text || '', attachments: e.attachments || [] }
    : e;

  // Reasoning: one quiet line that opens. With nothing to read (Codex keeps its reasoning to itself) it is only the line.
  function thinkRow(e) {
    if (!e.said) return `<div class="st note">${thought(e.secs)}</div>`;
    const k = 't' + e.id;
    return `<details class="work think" data-w="${k}"${openWork.has(k) ? ' open' : ''}><summary><span>${thought(e.secs)}</span>${chev()}</summary><div class="thought">${esc(e.said)}</div></details>`;
  }
  const picBlock = (e) => ({ k: 'e' + e.id, cls: '', html: `<div class="pics">${e.caption ? `<div class="msg">${md(e.caption)}</div>` : ''}${sentFiles(e.attachments)}</div>` });

  const step0 = step;
  step = function (e) {
    if (e.think) return { type: 'think', html: thinkRow(e) };
    return step0(e);
  };

  const work0 = work;
  function workOf(rows) {
    // Only reasoning between two messages: the line says so, instead of naming a step that isn't one.
    if (rows.every((e) => e.think)) {
      const k = 'w' + rows[0].id;
      if (rows.length === 1) return { k, cls: 'one', html: thinkRow(rows[0]) };
      const secs = rows.reduce((a, e) => a + e.secs, 0), said = rows.filter((e) => e.said);
      if (!said.length) return { k, cls: 'one', html: `<div class="st note">${thought(secs)}</div>` };
      return { k, cls: '', html: `<details class="work think" data-w="${k}"${openWork.has(k) ? ' open' : ''}><summary><span>${thought(secs)}</span>${chev()}</summary>${said.map((e) => `<div class="thought">${esc(e.said)}</div>`).join('')}</details>` };
    }
    return work0(rows);
  }
  work = function (rows) {
    if (!rows.some((e) => e.pic)) return workOf(rows);
    // Pictures stand on their own between whatever notes surround them.
    const parts = [];
    let run = [];
    const end = () => { if (run.length) { parts.push(workOf(run)); run = []; } };
    for (const e of rows) { if (e.pic) { end(); if (e.attachments.length) parts.push(picBlock(e)); } else run.push(e); }
    end();
    return { k: 'w' + rows[0].id, cls: '', html: '', parts };
  };

  const blocks0 = blocks;
  blocks = function (t, live, approvals) {
    const log = openLog;
    let out;
    openLog = log.map(shape);
    try { out = blocks0(t, live, approvals); } finally { openLog = log; }
    out = out.flatMap((b) => b.parts || [b]);
    if (F.task !== t.id) return out;
    if (F.text) {
      const done = log.find((e) => e.kind === 'text' && e.id > F.base);
      if (done) {
        // The finished message is in the log: it takes the growing one's place on the page, so nothing blinks.
        const n = document.querySelector('#t-log > [data-k="partial"]');
        if (n && !document.querySelector(`#t-log > [data-k="e${done.id}"]`)) n.dataset.k = 'e' + done.id;
      } else if (live) {
        let at = out.findIndex((b) => /^(a\d+|result|next|live)$/.test(b.k));
        if (at < 0) at = out.length;
        // The vendor's name heads the first message after the user's, as it does for finished messages.
        const prev = out.slice(0, at).findLast((b) => !/^w\d+$/.test(b.k) && !/class="pics"/.test(b.html));
        const who = prev && prev.cls === 'msg' || !openVendor ? '' : `<div class="who">${lamp(vcolor(openVendor))}<b>${name(openVendor)}</b></div>`;
        out.splice(at, 0, { k: 'partial', cls: 'msg', html: who + md(F.text) });
      }
    }
    if (F.thinking && live && !approvals.length && t.status === 'running') {
      const b = out.find((x) => x.k === 'live');
      if (b) b.html = b.html.replace(/(<span class="shim">)[^<]*(<\/span>)/, '$1Thinking$2');
    }
    return out;
  };

  // The conversation again, with what is being written: the same steps the dashboard takes after a poll.
  function redraw() {
    if (!open || !lastTask || lastTask.id !== open || !logReady) return;
    const pane = $('pane'), stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 80;
    drawLog(blocks(lastTask, openLive, ((lastTasks || {}).approvals || []).filter((a) => a.task_id === lastTask.id)));
    hydrate($('t-log'));
    tick();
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
