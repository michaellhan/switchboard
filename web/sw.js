// The dashboard's service worker. It exists so the dashboard can be installed as an app, and so opening it with
// no connection shows a notice instead of the browser's error page. It stores nothing: every page load and every
// API call still goes to the daemon, and API requests are not touched at all.
const OFFLINE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#ecece7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#090908" media="(prefers-color-scheme: dark)">
<title>Switchboard</title>
<style>
  :root { --bg: #f6f6f3; --rule: #dfdfd8; --text: #181817; --muted: #656560; --warn: #c0810b; }
  @media (prefers-color-scheme: dark) { :root { --bg: #0d0d0c; --rule: #272724; --text: #efefec; --muted: #989892; --warn: #e5b045; } }
  html, body { height: 100%; }
  body { margin: 0; display: grid; place-items: center; background: var(--bg); color: var(--text); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  main { max-width: 340px; padding: 24px; text-align: center; }
  h1 { font-size: 22px; line-height: 1.25; letter-spacing: -0.02em; text-wrap: balance; margin: 0 0 8px; }
  h1 i { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--warn); margin-right: 9px; vertical-align: 3px; }
  p { color: var(--muted); font-size: 14px; margin: 0 0 20px; }
  button { font: inherit; font-weight: 500; font-size: 14px; color: var(--bg); background: var(--text); border: 0; border-radius: 999px; padding: 9px 18px; cursor: pointer; }
</style>
</head>
<body>
<main>
  <h1><i></i>Can't reach switchboard</h1>
  <p>This device is offline, or it isn't on your Tailscale network. The page comes back by itself once it can connect.</p>
  <button type="button" onclick="location.reload()">Try again</button>
</main>
<script>
  const again = () => fetch('/manifest.webmanifest', { cache: 'no-store' }).then(() => location.reload(), () => {});
  setInterval(again, 5000);
  addEventListener('online', again);
</script>
</body>
</html>`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Only page loads are answered here, and only when the daemon can't be reached.
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })));
});

// A notification the dashboard showed was tapped: bring the dashboard forward on that task.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const task = Number(e.notification.data && e.notification.data.task) || 0;
  const path = task ? `/task/${task}` : '/';
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = open.find((c) => c.focused) || open[0];
    if (!page) return self.clients.openWindow(path);
    if (task) page.postMessage({ sbOpen: path });
    return page.focus().catch(() => {});
  })());
});
