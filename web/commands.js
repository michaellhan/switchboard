// Commands typed in a message box: "/btw why that library?" asks it in the side chat, "/plan" turns plan mode on.
// The list that opens on "/" (wirePop in index.html) offers them ahead of the saved prompts. Anything that isn't
// one of these goes to the agent as it was typed. The apps' copy is app/Switchboard/Commands.swift.
//
// A command: name, also (other names for it), says (its line in the list), takes (what may follow it, in a word;
// nothing may when it is left out), must (what follows can't be left out), choices() (it picks from a list),
// when() (only offered while this holds), run(rest).
(() => {
  const named = (c, name) => c.name === name || (c.also || []).includes(name);

  /** The command a message is, and what follows its name; null for an ordinary message. */
  function parse(text, list) {
    const m = String(text).trim().match(/^\/([a-z]+)(?:\s+([\s\S]+))?$/i);
    const cmd = m && list.find((c) => named(c, m[1].toLowerCase()));
    // "/stop doing that" is something to tell the agent: a command that takes nothing stands alone.
    return cmd && (!m[2] || cmd.takes) ? { cmd, rest: (m[2] || '').trim() } : null;
  }

  /** The commands to offer for what is typed after the "/", the best match first. */
  function find(typed, list) {
    const q = typed.toLowerCase();
    const rank = (c) => (c.name.startsWith(q) ? 0 : (c.also || []).some((a) => a.startsWith(q)) ? 1 : c.name.includes(q) ? 2 : 3);
    return list.filter((c) => rank(c) < 3).sort((a, b) => rank(a) - rank(b));
  }

  /** The choices that match what is typed: every word of it, with an exact match first. */
  function match(typed, choices) {
    const q = typed.trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
    const hay = (c) => `${c.label} ${c.value} ${c.note || ''}`.toLowerCase();
    const exact = (c) => Number(!!q && (c.label.toLowerCase() === q || c.value.toLowerCase() === q));
    return choices.filter((c) => words.every((w) => hay(c).includes(w))).sort((a, b) => exact(b) - exact(a));
  }

  globalThis.slashText = { parse, find, match };
  if (typeof document === 'undefined') return; // under test

  const box = (w) => $(w === 'new' ? 'task' : 'msg');
  const set = (id, value) => { $(id).value = value; $(id).dispatchEvent(new Event('change', { bubbles: true })); };
  function fill(w, text) {
    const ta = box(w);
    ta.value = text;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.focus();
    ta.setSelectionRange(text.length, text.length);
  }
  const optionsOf = (id) => [...$(id).options].map((o) => ({ value: o.value, label: o.text }));
  const go = (hash) => () => { location.hash = hash; };
  const PANES = [
    { name: 'quota', also: ['limits'], says: 'Open Quota and routing', run: go('#quota') },
    { name: 'usage', says: 'Open the usage history', run: go('#usage') },
    { name: 'automations', also: ['schedule'], says: 'Open schedules and watchers', run: go('#automations') },
    { name: 'memory', says: 'Open what is remembered about each project', run: go('#memory') },
  ];
  const MODE = {
    plan: 'Plan only: it reads, changes nothing and ends with a plan',
    ask: 'Ask first: it checks with you before anything risky',
    auto: 'Auto mode: its own reviewer decides, and no sandbox when the request needs that',
    bypass: 'Bypass permissions: no sandbox and no questions',
  };
  const modes = (takes, run) => Object.entries(MODE).map(([name, says]) => ({ name, says, takes, run: (rest) => run(name, rest) }));

  // ---- in a task's reply box ----
  const say_ = [
    { name: 'btw', also: ['side', 'sidechat'], says: 'Ask in the side chat while the task carries on', takes: 'question', run: (q) => { toggleSide(true); if (q) ask(q); else $('smsg').focus(); } },
    { name: 'now', says: 'Send it now, not after the current step', takes: 'message', must: true, when: () => openLive, run: (text) => say(true, { text }) },
    { name: 'stop', says: 'Stop the task', when: () => openLive, run: () => stopTask() },
    { name: 'changes', also: ['diff'], says: 'Show what it changed', when: () => lastTask && lastTask.diffStat, run: () => toggleDiff(true) },
    ...modes('message', (mode, text) => { if (text) return say(false, { text, mode: mode === 'auto' ? 'smart' : mode }); set('tmode', mode); toast(`${MODE_NAME[mode] || mode} from the next turn`.replace(/^./, (x) => x.toUpperCase())); }),
    { name: 'agent', also: ['switch', 'account'], says: 'Who carries on from the next turn', takes: 'name', must: true, when: () => !$('tagent').hidden, choices: () => optionsOf('tagent'), run: (v) => set('tagent', v) },
    { name: 'model', says: 'The model for the next turn', takes: 'name', must: true, when: () => !$('tmdl').hidden, choices: () => optionsOf('tmdl'), run: (v) => set('tmdl', v) },
    { name: 'effort', says: 'How hard it thinks from the next turn on', takes: 'level', must: true, when: () => !$('teff').hidden, choices: () => optionsOf('teff'), run: (v) => set('teff', v) },
    { name: 'retry', says: 'Run it again from here', when: () => lastTask && ['held', 'failed', 'cancelled', 'no_changes'].includes(lastTask.status), run: () => act(open, 'retry') },
    { name: 'new', also: ['clear'], says: 'Start a new task', takes: 'request', run: (text) => { location.hash = '#new'; fill('new', [$('task').value.trim(), text].filter(Boolean).join('\n\n')); } },
    { name: 'rename', says: 'Name this task', takes: 'name', must: true, run: (title) => tact(open, 'rename', { title }) },
    { name: 'copy', says: 'Copy the conversation', run: async () => { try { const all = await tokenFetch(`/api/tasks/${open}/export`).then((r) => r.text()); toast((await copyRich(all, all)) ? 'Conversation copied' : 'Couldn\'t copy'); } catch (e) { oops(e); } } },
    { name: 'archive', says: 'Put it away, or back in the list', run: () => { const on = !lastTask.archived; tact(open, 'archive', { on }); toast(on ? 'Archived' : 'Back in the list'); } },
    ...PANES,
  ];

  // ---- in the new-task box ----
  // A choice for the task, then off it goes when the request came with it.
  // (A moment later: a form can't be sent from inside its own submit, which is where Return runs a command.)
  const then = (text) => { if (text) { fill('new', text); setTimeout(() => $('ask').requestSubmit()); } };
  const flip = (id, text) => { if ($(id).getAttribute('aria-pressed') !== 'true') $(id).click(); then(text); };
  const vendorModels = () => [{ value: '', label: 'Auto by quota' },
    ...ctl.vendors.filter((v) => !v.extra).flatMap((v) => v.models.map((m) => ({ value: `${v.id}/${m.id}`, label: m.id, note: NAMES[v.id] || v.id }))),
    ...Object.entries((lastState || {}).extra || {}).flatMap(([id, e]) => e.models.map((m) => ({ value: `${id}/${m}`, label: m, note: e.name })))];
  const new_ = [
    { name: 'btw', also: ['side', 'sidechat'], says: 'A quick question: it answers here and touches no project', takes: 'question', must: true, run: (q) => { set('repo', 'none'); then(q); } },
    ...modes('request', (mode, text) => { set('mode', mode === 'auto' ? 'smart' : mode); then(text); }),
    { name: 'project', also: ['repo'], says: 'Pick the project', takes: 'name', must: true, choices: () => optionsOf('repo'), run: (v) => set('repo', v) },
    { name: 'model', says: 'Pick who runs it and on which model', takes: 'name', must: true, choices: vendorModels, run: (v) => {
      const [vendor, ...model] = v.split('/');
      if (uncOn()) setUnc(false);
      set('pin', vendor);
      if (model.length) set('mdl', model.join('/'));
    } },
    { name: 'effort', says: 'How hard it thinks', takes: 'level', must: true, when: () => !$('eff').hidden, choices: () => optionsOf('eff'), run: (v) => set('eff', v) },
    { name: 'race', says: 'Two agents each try it and a third picks the better one', takes: 'request', when: () => !$('race').hidden, run: (text) => flip('race', text) },
    { name: 'split', says: 'Break a big task into parts built side by side', takes: 'request', when: () => !$('split').hidden, run: (text) => flip('split', text) },
    ...PANES,
  ];

  // A saved prompt of yours with a command's name keeps it.
  const list = (w) => (w === 'new' ? new_ : say_).filter((c) => (!c.when || c.when()) && !prompts.some((p) => p.name.toLowerCase() === c.name));

  /** Runs what is typed if it is a command, and says whether it was. */
  function run(w, text) {
    const hit = parse(text, list(w));
    if (!hit) return false;
    const { cmd, rest } = hit;
    if (cmd.must && !rest) { fill(w, `/${cmd.name} `); return true; }
    if (!cmd.choices) { fill(w, ''); cmd.run(rest); return true; }
    const found = match(rest, cmd.choices())[0];
    if (!found) { toast(`No ${cmd.name} matches “${rest}”`); return true; }
    fill(w, ''); cmd.run(found.value);
    return true;
  }

  const row = (c, what = c.takes ? ` <em>${c.takes}</em>` : '') => `<b>/${c.name}${what}</b><span>${esc(c.says)}</span>`;
  /** The rows for the list that opens on "/". `asked`: it was opened with the button, over whatever is typed. */
  function offer(w, asked) {
    const text = box(w).value, typed = asked && !text.startsWith('/') ? text.trim() : '';
    const choose = (c, q, done) => match(q, c.choices()).map((o) => ({ html: `<b>${esc(o.label)}</b><span>${esc(o.note || '')}</span>`, run: () => { if (done) fill(w, ''); c.run(o.value); } }));
    const name = asked ? '' : (text.match(/^\/([a-z]*)$/i) || [])[1];
    if (name != null) return find(name, list(w)).map((c) => ({
      html: row(c),
      tab: () => { if (c.takes) fill(w, `/${c.name} ${typed}`); else { if (!typed) fill(w, ''); c.run(''); } },
      run: () => {
        // With something typed already, a command that takes text goes in front of it, to be sent with Return.
        if (typed && c.choices) return { items: choose(c, '', false) };
        if (c.must || (typed && c.takes)) return fill(w, `/${c.name} ${typed}`);
        if (!typed) fill(w, '');
        c.run('');
      },
    }));
    // The name is there and something follows it: its choices, or a line that says what Return will do.
    const m = text.match(/^\/([a-z]+)\s/i), c = m && list(w).find((x) => x.takes && named(x, m[1].toLowerCase()));
    if (!c) return [];
    const rest = text.slice(m[0].length);
    return c.choices ? choose(c, rest, true) : [{ html: row(c), hint: true, run: () => { if (rest.trim()) run(w, text); } }];
  }

  /** What a new task would be asked, without the command in front of it. */
  const bare = (text) => (/^\/[a-z]*$/i.test(text.trim()) ? '' : (parse(text, list('new')) || { rest: text.trim() }).rest);

  window.slash = { run, offer, bare };
})();
