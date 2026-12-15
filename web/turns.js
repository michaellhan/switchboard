// A task's log cut into turns: what you said, what the agent did about it (the process), and what came of it
// (the answer, or the task's own result). The dashboard shows the process as one shut line and the answer as
// plain text. Pure, so it can be tested (test/turns.test.ts); the apps' copy is Turn in app/Switchboard/Transcript.swift.
(() => {
  const NOTES = new Set(['info', 'route', 'status']);
  const DID = new Set(['tool', 'step', 'approval', 'thinking']);
  const ASIDE = new Set(['review', 'error', 'limit', 'picture', 'qa']);
  // While or after these, the last message may be one written along the way rather than the answer.
  const UNDONE = new Set(['queued', 'running', 'cancelled', 'failed', 'held']);
  const isText = (e) => !NOTES.has(e.kind) && !DID.has(e.kind) && !ASIDE.has(e.kind);
  const same = (a, b) => a.trim().slice(0, 4000) === b.trim().slice(0, 4000);
  /** Long enough to be an answer: a message along the way ("I'll look at the tests first") is a line or two. */
  const full = (s) => s.length > 280 || /\S\s*\n\s*\n\s*\S/.test(s);

  function cut(log) {
    const turns = [{ key: 'p', said: [], rows: [] }];
    for (const e of log) {
      if (e.kind === 'todo') continue;
      let u = turns[turns.length - 1];
      // Going back in the queue begins the next turn: its notes come before the message it is about.
      const next = e.kind === 'user' || (e.kind === 'status' && e.text === 'queued');
      if (next && u.rows.some((r) => !NOTES.has(r.kind) && r.kind !== 'qa')) turns.push(u = { key: 'e' + e.id, said: [], rows: [] });
      (e.kind === 'user' ? u.said : u.rows).push(e);
    }
    return turns;
  }

  /** The message that answers the turn, or null while (or if) there is none. */
  function answerOf(rows, over) {
    let at = rows.findLastIndex((e) => e.kind === 'result'); // later messages are about fixing tests or a deploy
    const closed = at >= 0;
    if (!closed) at = rows.findLastIndex(isText);
    if (at < 0) return null;
    const after = rows.slice(at + 1);
    const ended = closed || over || after.some((e) => e.kind === 'status' && !UNDONE.has(e.text));
    if (!ended && (after.some((e) => DID.has(e.kind)) || !full(rows[at].text))) return null;
    // The result line repeats the message before it, cut at 4,000 characters.
    const e = closed ? rows.findLast((r) => r.kind !== 'result' && isText(r) && same(r.text, rows[at].text)) || rows[at] : rows[at];
    return { e, ended };
  }

  /**
   * The turns of a task, oldest first:
   *   said     your messages that began it (the first turn's is the prompt, which isn't in the log)
   *   rows     everything logged in it
   *   parts    the process: the rows without the answer and the pictures
   *   pics     pictures the agent showed
   *   answer   the message that answers it, or null; `ended`: it is final, not still being written
   *   result   the task's result where the answer doesn't say it already ("merged into main as …"), last turn only
   *   problem  the error it ended on, when nothing else says so
   *   took     seconds of work; 0 when no agent has worked on it
   */
  function turnsOf(t, log, live) {
    const turns = cut(log), tail = turns[turns.length - 1];
    // A message taken back before anyone picked it up leaves only notes behind.
    if (!live && turns.length > 1 && !tail.said.length && tail.rows.every((e) => NOTES.has(e.kind))) turns[turns.length - 2].rows.push(...turns.pop().rows);
    turns.forEach((u, i) => {
      const last = i === turns.length - 1, rows = u.rows;
      const a = answerOf(rows, last && !UNDONE.has(t.status));
      u.answer = a ? a.e : null;
      u.ended = !!a && a.ended;
      u.result = '';
      if (last && !live && t.result) {
        const r = t.result.trim(), said = u.answer ? u.answer.text.trim() : '';
        u.result = !said ? r : r.startsWith(said) ? r.slice(said.length).trim()
          : same(r, said) ? (r.match(/\n\n(Files \(\d+\) in [^\n]*)$/) || ['', ''])[1] : r;
      }
      u.pics = rows.filter((e) => e.kind === 'picture' && (e.attachments || []).length);
      const end = rows.findLast((e) => !NOTES.has(e.kind));
      u.problem = !u.answer && !u.result && end && (end.kind === 'error' || end.kind === 'limit') ? end : null;
      u.parts = rows.filter((e) => e !== u.answer && e !== u.problem && e.kind !== 'picture'
        && !(e.kind === 'result' && rows.some((r) => r !== e && r.kind !== 'result' && isText(r) && same(r.text, e.text))));
      const worked = rows.some((e) => DID.has(e.kind) || isText(e) || e.kind === 'picture');
      const from = u.said.length && i ? u.said[u.said.length - 1] : rows.find((e) => e.kind === 'route') || rows[0];
      const to = rows.findLast((e) => e.kind !== 'info' && !e.growing);
      u.took = worked && from && to ? Math.max(0.1, to.at - from.at) : 0;
    });
    return turns;
  }
  globalThis.turnsOf = turnsOf;
})();
