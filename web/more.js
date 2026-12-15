// The composers' Options button. Attach, dictate and send are always there; every other choice is tucked away
// until Options is pressed, except one you changed from its default, which stays out so you can see it.
// It works on whatever chips the page and the feature scripts put in a composer, so it loads last.
(() => {
  const KEY = 'composeMore';
  const ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>';
  const forms = ['new', 'say'].map((w) => ({ w, form: document.getElementById(w === 'new' ? 'ask' : 'say') })).filter((f) => f.form);
  const pressed = (b) => b && b.getAttribute('aria-pressed') === 'true';
  const byId = (id) => document.getElementById(id);

  // Is this chip changed from its default? A menu's default is its first choice.
  function changed(x) {
    if (x.matches('pick-list')) {
      if (x.id === 'mdl') return !!(byId('pin') && byId('pin').value);
      if (x.id === 'uncm') return pressed(byId('unc'));
      if (x.id === 'mode' && x.classList.contains('hot')) return true; // auto mode that became bypass
      if (x.id === 'racego') return pressed(byId('race'));
      return x.options.length > 0 && x.value !== x.options[0].value;
    }
    if (x.id === 'newname') return byId('repo') && byId('repo').value === 'new';
    if (x.matches('.toggle')) return pressed(x);
    return false;
  }

  function mark() {
    const open = localStorage.getItem(KEY) === '1';
    for (const { form } of forms) {
      form.classList.toggle('more', open);
      const b = form.querySelector('.optbtn');
      if (b) { b.setAttribute('aria-pressed', String(open)); b.title = open ? 'Fewer options' : 'More options: project, agent, effort, permissions, tools, race, split'; }
      for (const x of form.querySelectorAll('.chips > :not(.core)')) x.classList.toggle('set', changed(x));
    }
  }

  for (const { w, form } of forms) {
    const chips = form.querySelector('.chips');
    if (!chips) continue;
    for (const id of [`clip-${w}`, `file-${w}`, `mic-${w}`, w === 'new' ? 'send' : 'saysend']) byId(id)?.classList.add('core');
    chips.querySelector('.grow')?.classList.add('core');
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ghost sq optbtn core'; b.innerHTML = ICON;
    b.setAttribute('aria-label', 'Options');
    b.addEventListener('click', () => { localStorage.setItem(KEY, localStorage.getItem(KEY) === '1' ? '0' : '1'); mark(); });
    (byId(`mic-${w}`) || byId(`file-${w}`) || chips.firstChild).after(b);
    form.addEventListener('change', () => setTimeout(mark), true);
    form.addEventListener('click', () => setTimeout(mark), true);
    form.addEventListener('submit', () => setTimeout(mark, 50), true);
  }
  // Choices also change without a click: a task opening, a reset after Run.
  setInterval(mark, 800);
  mark();
})();
