// The dashboard as an installable app. Over https (the tailnet address `tailscale serve` gives it) or on localhost
// this registers the service worker (web/sw.js, served at /sw.js), which is what lets a browser install the
// dashboard and lets a phone show its notifications. Over plain http none of that exists and nothing here changes
// how the page works. Either way, a notice shows while the daemon can't be reached.
(() => {
  // ---- the service worker ----
  if (window.isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((reg) => { window.sbWorker = reg; }, () => {});
    // A tapped notification says which task to open; a service worker from before 2026-12-23 says #task/12.
    navigator.serviceWorker.addEventListener('message', (e) => {
      const m = /^[/#]task\/(\d+)$/.exec(e.data?.sbOpen);
      if (m) nav.to(`/task/${m[1]}`);
    });
  }

  // ---- "can't reach switchboard" ----
  const bar = document.createElement('div');
  bar.className = 'offline';
  bar.hidden = true;
  bar.setAttribute('role', 'status');
  bar.innerHTML = '<i class="lamp"></i><span>Can\'t reach switchboard. Showing what was last loaded.</span>';
  document.body.append(bar);
  let misses = 0;
  const up = () => { misses = 0; bar.hidden = true; };
  const down = () => { if (++misses >= 2 || !navigator.onLine) bar.hidden = false; };
  addEventListener('offline', () => { bar.hidden = false; });
  // Every call the dashboard makes says whether the daemon answered. A request that never got an answer rejects
  // with a TypeError; anything the daemon said, even an error, means it is there.
  const call = window.api;
  if (typeof call === 'function') {
    window.api = async (...args) => {
      try { const r = await call(...args); up(); return r; } catch (e) { if (e instanceof TypeError) down(); else up(); throw e; }
    };
  }
})();
