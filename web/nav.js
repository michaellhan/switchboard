// The dashboard's addresses: / (the task list; beside it on a computer, the box for a new task), /new, /task/12, /quota,
// /automations, /usage, /memory and /memory/topic/project. The daemon answers each of them with this same page (PAGE in
// src/server.ts), so one opens directly, in a new tab and after a reload. `nav.to()` goes to one without loading the page
// again; every change of address, Back and Forward included, is a "turn" event on the window, which the routers listen for.
//
// Until 2026-12-23 these were #new, #task/12 and so on. Such a link still works and turns into the real address. The one
// "#" that stays is #pair=CODE: a secret, which must not reach a server's log.
(() => {
  const PAGE = /^\/(?:new|quota|automations|usage|memory(?:\/.+)?|task\/\d+)?$/;
  const plain = (path) => path.replace(/^\/index\.html$/, '/').replace(/(.)\/+$/, '$1');
  const at = () => plain(location.pathname);
  /** A project's memory page. Its topic folder stays readable: /memory/sites/website. */
  const memory = (repo) => `/memory/${String(repo).split('/').map(encodeURIComponent).join('/')}`;
  /** Where a # address from before leads now; null for any other. */
  function moved(hash) {
    const path = plain(`/${hash.slice(1)}`);
    if (path === '/' || !PAGE.test(path)) return null;
    if (!path.startsWith('/memory/')) return path;
    try { return memory(decodeURIComponent(path.slice(8))); } catch { return '/memory'; }
  }

  let was = '';
  /** The address changed, or may have: tidy it up, and say so once. */
  function look() {
    const now = moved(location.hash) ?? at() + location.search + location.hash;
    if (now !== location.href.slice(location.origin.length)) history.replaceState(null, '', now);
    if (at() === was) return;
    was = at();
    dispatchEvent(new Event('turn'));
  }
  function to(path) {
    if (path !== at()) history.pushState(null, '', path);
    look();
  }
  look(); // before anything on the page reads the address (nothing listens yet)
  addEventListener('popstate', look);
  addEventListener('hashchange', look);

  // A click on a link to one of these pages stays in this page. With ⌘, Ctrl, Shift or another button it is the browser's.
  // On the window, so after everything on the page that may have had its own use for the click.
  addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href]');
    if (!a || a.target || a.hasAttribute('download') || a.origin !== location.origin || a.search || a.hash || !PAGE.test(plain(a.pathname))) return;
    e.preventDefault();
    to(plain(a.pathname));
  });

  globalThis.nav = { to, at, memory, moved };
})();
