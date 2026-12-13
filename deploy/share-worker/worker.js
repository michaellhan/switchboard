// Shared pages for switchboard, served under /s/<name>/ on the site. Pages live in an R2 bucket: switchboard
// puts one there when you press Share and deletes it when you press Unshare, so a page that is taken down is
// really gone. Reading needs only the link; writing needs the token whose SHA-256 is in SHARE_TOKEN_SHA256.
//
// Not deployed by switchboard. To use it: make the bucket, set the token's hash, `wrangler deploy` from this
// folder, write the token to ~/.switchboard/share-token on the Mac that runs the daemon, and set "mode" to
// "worker" in config/share.json. See wrangler.jsonc.
const NAME = /^[a-z0-9]{24,64}$/;
const MAX = 6 * 1024 * 1024;

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'x-robots-tag': 'noindex, nofollow',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
};

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const plain = (status, text) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-robots-tag': 'noindex, nofollow', 'cache-control': 'no-store' } });

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/s\/([a-z0-9]+)(\/(?:index\.html)?)?$/);
    if (!m || !NAME.test(m[1])) return plain(404, 'Not found');
    const key = `s/${m[1]}/index.html`;

    if (req.method === 'GET' || req.method === 'HEAD') {
      const page = await env.SHARES.get(key);
      if (!page) return plain(404, 'Not found');
      return new Response(req.method === 'HEAD' ? null : page.body, { headers: HEADERS });
    }
    if (req.method !== 'PUT' && req.method !== 'DELETE') return plain(405, 'Not allowed');

    const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const want = String(env.SHARE_TOKEN_SHA256 ?? '').toLowerCase();
    if (!token || want.length !== 64 || (await sha256(token)) !== want) return plain(401, 'Not allowed');

    if (req.method === 'DELETE') {
      await env.SHARES.delete(key);
      return plain(200, 'Deleted');
    }
    const body = await req.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX) return plain(413, 'Too large');
    await env.SHARES.put(key, body, { httpMetadata: { contentType: 'text/html; charset=utf-8' } });
    return plain(200, 'Published');
  },
};
