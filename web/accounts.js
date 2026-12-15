// "Add account" on the Quota screen: sign another Claude or Codex account in, from any device. A worker runs the CLI's
// own sign-in (src/signin.ts); this shows its link and passes the one-time code along. Claude is signed in once for
// every machine, Codex on each.
(() => {
  const PATH = '/api/accounts/signin';
  const SITE = { claude: 'Claude', codex: 'ChatGPT' };
  const NEXT = ['second', 'third', 'fourth', 'fifth', 'sixth'];
  const sentence = (m) => { const s = String(m || ''); return s ? s[0].toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.') : ''; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  /** account → the Macs signed in to it, for one vendor. */
  const signed = (vendor) => ((lastState || {}).accountHosts || {})[vendor] || {};
  const online = (host) => { const w = ((lastTasks || {}).workers || []).find((x) => x.host === host); return !w || lastTasks.now - w.seenAt < 180; };
  /** The name to offer on a Mac: an account another Mac has and this one lacks, else a new one. */
  function offer(vendor, host) {
    const all = signed(vendor), missing = Object.keys(all).filter((a) => a !== 'main' && !all[a].includes(host));
    return { missing, name: missing[0] || NEXT.find((n) => !all[n]) || '' };
  }

  const list = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);

  /** The same when one sign-in is for all of them: an account only some have. */
  function offerAll(vendor, macs) {
    const all = signed(vendor), missing = Object.keys(all).filter((a) => a !== 'main' && macs.some((m) => !all[a].includes(m)));
    return { missing, name: missing[0] || NEXT.find((n) => !all[n]) || '' };
  }

  window.addAccount = (vendor) => {
    const macs = signed(vendor).main || [], everywhere = vendor === 'claude';
    const d = document.createElement('dialog');
    d.className = 'autodlg accdlg';
    d.setAttribute('aria-label', `Add a ${NAMES[vendor]} account`);
    let job = null, open = true, host = macs.find(online) || macs[0] || '', typed = false;
    d.addEventListener('close', () => {
      open = false; d.remove();
      if (job && job.state !== 'done' && job.state !== 'failed') api(`${PATH}/${job.id}/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
    });
    d.addEventListener('cancel', (e) => { if (job && ['open', 'checking'].includes(job.state)) e.preventDefault(); }); // Esc doesn't drop a sign-in half way
    const q = (s) => d.querySelector(s);
    const draw = (title, body, foot) => {
      d.innerHTML = `<form method="dialog" novalidate><header>${esc(title)}</header><div class="body">${body}</div><footer><p class="bad err" hidden role="alert"></p>${foot}</footer></form>`;
      for (const b of d.querySelectorAll('[data-x]')) b.onclick = () => d.close();
    };
    const fail = (x) => { if (x.needToken) { d.close(); oops(x); return; } const e = q('.err'); if (e) { e.textContent = sentence(x.message); e.hidden = false; } };
    const copy = async (text, b) => {
      const was = b.textContent;
      try {
        if (navigator.clipboard) await navigator.clipboard.writeText(text);
        else { const t = document.createElement('textarea'); t.value = text; d.append(t); t.select(); document.execCommand('copy'); t.remove(); } // plain http has no clipboard
        b.textContent = 'Copied';
      } catch { b.textContent = 'Couldn\'t copy'; }
      setTimeout(() => { b.textContent = was; }, 1500);
    };

    // 1. Which Mac, and what to call it.
    function ask(problem) {
      if (!macs.length) return draw(`Add a ${NAMES[vendor]} account`, `<p>No Mac with ${NAMES[vendor]} is online right now.</p>`, '<button type="button" class="quiet" data-x>Close</button>');
      draw(`Add a ${NAMES[vendor]} account`, `
        ${everywhere ? '' : `<div class="label" id="acc-mac">Mac</div>
        <div class="seg" role="radiogroup" aria-labelledby="acc-mac">${macs.map((m) => `<button type="button" role="radio" data-mac="${esc(m)}"${online(m) ? '' : ' disabled'}>${esc(m)}${online(m) ? '' : ' (offline)'}</button>`).join('')}</div>`}
        <label class="label" for="acc-name">Name</label>
        <input type="text" id="acc-name" class="full" maxlength="24" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
        <p class="dim" id="acc-hint"></p>`,
      '<button type="button" class="quiet" data-x>Cancel</button><button type="submit" class="ink">Continue</button>');
      const name = q('#acc-name'), radios = [...d.querySelectorAll('[data-mac]')];
      const sync = () => {
        for (const b of radios) { const on = b.dataset.mac === host; b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1; }
        const o = everywhere ? offerAll(vendor, macs) : offer(vendor, host);
        if (!typed) name.value = o.name;
        if (everywhere) q('#acc-hint').textContent = `Sign in once and ${list(macs)} can all use it. ${o.missing.length ? `"${o.missing[0]}" is only on ${list(signed(vendor)[o.missing[0]])} so far; keep the name for the same account.` : 'The name is a label only you see.'}`;
        else q('#acc-hint').textContent = o.missing.length ? `"${o.missing[0]}" is signed in on ${signed(vendor)[o.missing[0]].join(' and ')}. Keep the same name for the same account.` : 'A label only you see. Use the same name for this account on every Mac.';
      };
      for (const b of radios) b.onclick = () => { host = b.dataset.mac; sync(); };
      if (!everywhere) q('.seg').onkeydown = (e) => {
        const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key], can = radios.filter((b) => !b.disabled);
        if (!step || !can.length) return;
        e.preventDefault();
        const b = can[(can.findIndex((x) => x.dataset.mac === host) + step + can.length) % can.length];
        host = b.dataset.mac; sync(); b.focus();
      };
      name.oninput = () => { typed = true; };
      q('form').onsubmit = (e) => { e.preventDefault(); start(host, name.value.trim().toLowerCase()); };
      sync();
      if (problem) fail(problem);
    }

    async function start(mac, name) {
      const b = q('[type=submit]');
      if (b) b.disabled = true;
      try { job = await api(PATH, { method: 'POST', body: JSON.stringify({ vendor, name, ...(everywhere ? {} : { host: mac }) }) }); } catch (x) { if (b) b.disabled = false; return fail(x); }
      host = job.host;
      if (!open) return void api(`${PATH}/${job.id}/cancel`, { method: 'POST', body: '{}' }).catch(() => {});
      show();
      follow(job.id);
    }

    // 2. Follow it: only a new state redraws, so a half-typed code stays.
    async function follow(id) {
      while (open && job && job.id === id && !['done', 'failed'].includes(job.state)) {
        await wait(1200);
        if (!open || job.id !== id) return;
        let next;
        try { next = await api(`${PATH}/${id}`); } catch (x) { if (x.needToken || /sign-in is gone/.test(x.message)) next = { ...job, state: 'failed', message: x.needToken ? 'The token is missing.' : x.message }; else continue; }
        if (!open || job.id !== id) return;
        const changed = next.state !== job.state;
        job = next;
        if (changed) show();
      }
      if (open && job.state === 'done') load();
    }

    function show() {
      const j = job, title = `${NAMES[vendor]} "${j.name}"${j.shared ? '' : ` on ${j.host}`}`;
      const cancel = '<button type="button" class="quiet" data-x>Cancel</button>';
      if (j.state === 'waiting') return draw(title, `<p class="accwait" role="status">${lamp(vcolor(vendor), true)}Starting the sign-in on ${esc(j.host)}. This takes a few seconds.</p>`, cancel);
      if (j.state === 'checking') return draw(title, `<p class="accwait" role="status">${lamp(vcolor(vendor), true)}Checking the code…</p>`, cancel);
      if (j.state === 'failed') {
        draw(title, `<p role="alert">${esc(sentence(j.message || 'The sign-in failed'))}</p>`, '<button type="button" class="quiet" data-x>Close</button><button type="submit" class="ink">Try again</button>');
        q('form').onsubmit = (e) => { e.preventDefault(); start(j.host, j.name); };
        return;
      }
      if (j.state === 'done') {
        const more = j.also[0];
        draw(title, `<p role="status">Signed in. ${NAMES[vendor]} tasks on ${esc(list(j.reach || [j.host]))} now go to whichever account has the most room.</p>
          ${j.shared ? '<p class="dim">The other machines get it within a minute. It lasts a year.</p>' : more ? `<p class="dim">To use it for tasks on ${esc(j.also.join(' and '))} too, sign it in there as well.</p>` : ''}`,
        more ? `<button type="button" class="quiet" data-x>Done</button><button type="submit" class="ink">Add it on ${esc(more)}</button>` : '<button type="button" class="ink" data-x>Done</button>');
        if (more) q('form').onsubmit = (e) => { e.preventDefault(); start(more, j.name); };
        return;
      }
      const other = `<p class="dim">Sign in as the account you're adding, not the one you already use. If the page opens as the wrong one, copy the link into a private window.</p>`;
      const link = `<div class="line"><a class="ink btn" href="${esc(j.url)}" target="_blank" rel="noopener noreferrer">Open ${SITE[vendor]} sign-in</a><button type="button" class="quiet" data-copy="url">Copy link</button></div>`;
      if (vendor === 'codex') {
        draw(title, `<div class="label">1. Copy this code</div>
          <div class="line"><code class="acccode">${esc(j.userCode)}</code><button type="button" class="quiet" data-copy="userCode">Copy code</button></div>
          <div class="label">2. Sign in and enter it</div>${link}${other}
          <p class="dim">If ChatGPT says device codes are off, turn them on in its Settings, under Security, then try again.</p>
          <p class="accwait" role="status">${lamp(vcolor(vendor), true)}Waiting for you to finish there.</p>`, cancel);
      } else {
        draw(title, `<div class="label">1. Sign in</div>${link}${other}
          <label class="label" for="acc-code">2. Paste the code it gives you</label>
          <input type="text" id="acc-code" class="full" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">`,
        `${cancel}<button type="submit" class="ink">Finish</button>`);
        q('form').onsubmit = async (e) => {
          e.preventDefault();
          const code = q('#acc-code').value.trim(), b = q('[type=submit]');
          if (!code) return fail(new Error('Paste the code from the sign-in page first'));
          b.disabled = true;
          try { job = await api(`${PATH}/${j.id}/code`, { method: 'POST', body: JSON.stringify({ code }) }); if (open) show(); } catch (x) { b.disabled = false; fail(x); }
        };
      }
      for (const b of d.querySelectorAll('[data-copy]')) b.onclick = () => copy(j[b.dataset.copy], b);
    }

    ask();
    document.body.append(d);
    d.showModal();
  };
})();
