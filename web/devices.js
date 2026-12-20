// Device management and one-step onboarding (workers on Mac/Linux/WSL/Windows + clients on any phone/tablet/browser).
// Pure JS with zero dependencies, including a compact ISO/IEC 18004 QR Code SVG encoder for client pairing.
(() => {
  // ---- Minimal ISO/IEC 18004 QR Code generator (Byte mode, ECC Level L, Versions 1..10, up to 271 UTF-8 bytes) ----
  const QR_SPEC = [
    null,
    [21, 19, 7, 1, []],
    [25, 34, 10, 1, [6, 18]],
    [29, 55, 15, 1, [6, 22]],
    [33, 80, 20, 1, [6, 26]],
    [37, 108, 26, 1, [6, 30]],
    [41, 136, 18, 2, [6, 34]],
    [45, 156, 20, 2, [6, 22, 38]],
    [49, 194, 24, 2, [6, 24, 42]],
    [53, 232, 30, 2, [6, 26, 46]],
    [57, 274, 18, 4, [6, 28, 50]],
  ];
  const GF_EXP = new Uint8Array(512), GF_LOG = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) { GF_EXP[i] = x; GF_LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
  const gfMul = (a, b) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);

  function rsGen(deg) {
    let g = [1];
    for (let i = 0; i < deg; i++) {
      const next = new Array(g.length + 1).fill(0);
      for (let j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= gfMul(g[j], GF_EXP[i]); }
      g = next;
    }
    return g;
  }
  function rsEncode(data, ecLen) {
    const gen = rsGen(ecLen), rem = new Uint8Array(ecLen);
    for (const b of data) {
      const f = b ^ rem[0];
      rem.copyWithin(0, 1);
      rem[ecLen - 1] = 0;
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], f);
    }
    return rem;
  }
  function formatBits(mask) {
    // ECC Level L = 01 (2 bits) + 3-bit mask, BCH(15, 5), XOR 0x5412.
    const d = (1 << 3) | mask;
    let r = d << 10;
    for (let i = 14; i >= 10; i--) if (r & (1 << i)) r ^= 0x537 << (i - 10);
    return ((d << 10) | r) ^ 0x5412;
  }
  function versionBits(v) {
    let r = v << 12;
    for (let i = 17; i >= 12; i--) if (r & (1 << i)) r ^= 0x1f25 << (i - 12);
    return (v << 12) | r;
  }
  const MASK_FN = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function qrMatrix(text) {
    const bytes = new TextEncoder().encode(text);
    let ver = 0;
    for (let v = 1; v < QR_SPEC.length; v++) {
      const cap = QR_SPEC[v][1], hdr = v <= 9 ? 2 : 3;
      if (bytes.length + hdr <= cap) { ver = v; break; }
    }
    if (!ver) return null;
    const [size, dataCap, ecPerBlock, blocks, aligns] = QR_SPEC[ver];

    // Bit stream: 0100 (byte mode) + length (8 or 16 bits) + data + terminator + pad bytes.
    const bits = [];
    const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };
    push(4, 4);
    push(bytes.length, ver <= 9 ? 8 : 16);
    for (const b of bytes) push(b, 8);
    const totalBits = dataCap * 8;
    push(0, Math.min(4, totalBits - bits.length));
    while (bits.length % 8) bits.push(0);
    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      codewords.push(b);
    }
    for (let i = 0; codewords.length < dataCap; i++) codewords.push(i % 2 === 0 ? 0xec : 0x11);

    // Split into RS blocks (group 1 has shorter blocks, group 2 has +1 byte blocks).
    const shortLen = Math.floor(dataCap / blocks), longCount = dataCap % blocks, shortCount = blocks - longCount;
    const dBlocks = [], eBlocks = [];
    for (let i = 0, off = 0; i < blocks; i++) {
      const len = shortLen + (i >= shortCount ? 1 : 0);
      const blk = codewords.slice(off, off + len);
      off += len;
      dBlocks.push(blk);
      eBlocks.push(rsEncode(blk, ecPerBlock));
    }
    const stream = [];
    const maxData = shortLen + (longCount ? 1 : 0);
    for (let i = 0; i < maxData; i++) for (const b of dBlocks) if (i < b.length) stream.push(b[i]);
    for (let i = 0; i < ecPerBlock; i++) for (const e of eBlocks) stream.push(e[i]);

    // Base matrix + function-module mask.
    const base = Array.from({ length: size }, () => new Int8Array(size));
    const fixed = Array.from({ length: size }, () => new Uint8Array(size));
    const set = (r, c, v) => { if (r >= 0 && r < size && c >= 0 && c < size) { base[r][c] = v ? 1 : 0; fixed[r][c] = 1; } };
    const finder = (r0, c0) => {
      for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
        const inside = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inside && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        set(r0 + r, c0 + c, dark);
      }
    };
    finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
    for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const r0 of aligns) for (const c0 of aligns) {
      if (fixed[r0][c0]) continue;
      for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) {
        set(r0 + r, c0 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
      }
    }
    // Reserve format areas + dark module.
    for (let i = 0; i < 9; i++) { if (!fixed[8][i]) set(8, i, 0); if (!fixed[i][8]) set(i, 8, 0); }
    for (let i = 0; i < 8; i++) { set(8, size - 1 - i, 0); set(size - 1 - i, 8, 0); }
    set(size - 8, 8, 1);
    if (ver >= 7) {
      const vb = versionBits(ver);
      for (let i = 0; i < 18; i++) {
        const bit = (vb >> i) & 1;
        set(Math.floor(i / 3), size - 11 + (i % 3), bit);
        set(size - 11 + (i % 3), Math.floor(i / 3), bit);
      }
    }

    // Place data bits in upward/downward 2-column zigzags.
    let bitIdx = 0, up = true;
    for (let col = size - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < size; i++) {
        const r = up ? size - 1 - i : i;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (fixed[r][c]) continue;
          const byte = stream[bitIdx >> 3] || 0;
          base[r][c] = (byte >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
      }
      up = !up;
    }

    // Evaluate all 8 masks, pick lowest penalty.
    const applyMask = (m) => {
      const g = base.map((row) => Int8Array.from(row));
      const fn = MASK_FN[m];
      for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!fixed[r][c] && fn(r, c)) g[r][c] ^= 1;
      const fb = formatBits(m);
      const pos1 = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
      for (let i = 0; i < 15; i++) {
        const bit = (fb >> (14 - i)) & 1;
        g[pos1[i][0]][pos1[i][1]] = bit;
        if (i < 8) g[size - 1 - i][8] = bit; else g[8][size - 15 + i] = bit;
      }
      return g;
    };
    const penalty = (g) => {
      let p = 0, dark = 0;
      for (let r = 0; r < size; r++) {
        let runR = 1, runC = 1;
        for (let c = 0; c < size; c++) {
          if (g[r][c]) dark++;
          if (c > 0) { if (g[r][c] === g[r][c - 1]) runR++; else { if (runR >= 5) p += runR - 2; runR = 1; } }
          if (c > 0) { if (g[c][r] === g[c - 1][r]) runC++; else { if (runC >= 5) p += runC - 2; runC = 1; } }
          if (r < size - 1 && c < size - 1 && g[r][c] === g[r][c + 1] && g[r][c] === g[r + 1][c] && g[r][c] === g[r + 1][c + 1]) p += 3;
        }
        if (runR >= 5) p += runR - 2;
        if (runC >= 5) p += runC - 2;
      }
      p += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
      return p;
    };
    let best = null, bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const g = applyMask(m), sc = penalty(g);
      if (sc < bestScore) { bestScore = sc; best = g; }
    }
    return best;
  }

  function qrSvg(text) {
    const g = qrMatrix(text);
    if (!g) return '';
    const n = g.length, pad = 2, vb = n + pad * 2;
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (g[r][c]) d += `M${c + pad},${r + pad}h1v1h-1z`;
    return `<svg viewBox="0 0 ${vb} ${vb}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="QR code"><rect width="${vb}" height="${vb}" fill="#fff"/><path d="${d}" fill="#111"/></svg>`;
  }
  globalThis.qrSvg = qrSvg;
  globalThis.qrMatrix = qrMatrix;
  if (typeof document === 'undefined') return; // unit tests

  // ---- Device state ----
  const PLAT_LABEL = { macos: 'Mac', linux: 'Linux', wsl: 'WSL', windows: 'Windows', ios: 'iPhone', ipados: 'iPad' };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let lastDevices = null, fetchPending = false;

  async function copyText(text, btn, hostEl) {
    const was = btn.textContent;
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(text);
      else { const t = document.createElement('textarea'); t.value = text; (hostEl || document.body).append(t); t.select(); document.execCommand('copy'); t.remove(); }
      btn.textContent = 'Copied';
    } catch { btn.textContent = 'Couldn\'t copy'; }
    setTimeout(() => { btn.textContent = was; }, 1500);
  }

  window.refreshDevices = async () => {
    if (fetchPending || !localStorage.sbToken) return;
    fetchPending = true;
    try {
      lastDevices = await api('/api/devices/all');
      if (typeof drawQuota === 'function') drawQuota();
    } catch {} finally { fetchPending = false; }
  };

  window.devicesHTML = () => {
    const now = (lastDevices && lastDevices.now) || (lastTasks && lastTasks.now) || Math.floor(Date.now() / 1000);
    const workers = (lastDevices && lastDevices.workers) || (lastTasks && lastTasks.workers) || [];
    const wRows = workers.map((w) => {
      const fresh = now - w.seenAt < 120;
      const color = !fresh ? 'var(--faint)' : w.paused ? 'var(--warn)' : 'var(--ok)';
      const title = w.label || w.host;
      const tags = [];
      if (w.platform && PLAT_LABEL[w.platform]) tags.push(`<span class="devtag">${esc(PLAT_LABEL[w.platform])}</span>`);
      if (w.role === 'server' || w.server) tags.push('<span class="devtag">Server</span>');
      if (w.home) tags.push('<span class="devtag ok">Home</span>');
      if (w.paused) tags.push('<span class="devtag warn">Paused</span>');
      const details = fresh
        ? [
            (w.vendors || []).map(name).join(', ') || 'No vendor signed in',
            `${(w.running || []).length} of ${w.maxRunning} running`,
            w.load != null ? `load ${w.load}` : '',
            w.freeMemPct != null ? `${Math.round(w.freeMemPct)}% free` : '',
          ].filter(Boolean).join(' · ')
        : `Offline, last seen ${ago(w.seenAt, now)}`;
      return `<div class="devrow"><div class="devmain">
        <div class="devtop">${lamp(color)}<b>${esc(title)}</b>${w.label ? `<code>${esc(w.host)}</code>` : ''}${tags.join('')}</div>
        <small class="devsub">${esc(details)}</small></div>
        <button type="button" class="quiet devact" onclick="editDevice('${esc(w.host)}')">Configure</button></div>`;
    }).join('');

    let doorBlock = '';
    const door = lastDevices && lastDevices.door;
    if (door && door.on) {
      const dRows = (door.devices || []).map((d) => {
        const plat = d.platform && PLAT_LABEL[d.platform] ? `<span class="devtag">${esc(PLAT_LABEL[d.platform])}</span>` : '';
        const when = d.seenAt ? `Last used ${ago(d.seenAt, now)}` : `Added ${ago(d.createdAt, now)}`;
        return `<div class="devrow"><div class="devmain">
          <div class="devtop">${lamp('var(--ok)')}<b>${esc(d.name || 'Device')}</b>${plat}</div>
          <small class="devsub">${esc(when)}</small></div>
          <button type="button" class="quiet bad devact" onclick="removeDoorDevice('${esc(d.id)}','${esc(d.name || 'this device')}')">Remove</button></div>`;
      }).join('');
      doorBlock = `<div class="devhd"><div class="label">Devices that work without Tailscale</div></div>
        <div class="rows">${dRows || '<div class="dim">No phones, tablets or Macs paired to the Door yet. Open the Switchboard app on a device over Tailscale to turn it on.</div>'}</div>`;
    }

    return `<div class="devhd"><div class="label">Devices</div><button type="button" class="quiet" onclick="openAddDevice()">Add device</button></div>
      <div class="rows">${wRows || '<div class="dim">No workers have checked in yet.</div>'}</div>${doorBlock}`;
  };

  window.removeDoorDevice = async (id, label) => {
    if (!(await sure(`Remove ${label}?`, { note: 'It will only be able to reach Switchboard over Tailscale until it pairs again.', yes: 'Remove', bad: true }))) return;
    try {
      await api(`/api/gate/devices/${encodeURIComponent(id)}/remove`, { method: 'POST', body: '{}' });
      await refreshDevices();
    } catch (e) { oops(e); }
  };

  // ---- Add Device dialog (Worker one-liner OR Client QR/link) ----
  window.openAddDevice = () => {
    const d = document.createElement('dialog');
    d.className = 'autodlg devdlg';
    d.setAttribute('aria-label', 'Add a device');
    let open = true, tab = 'worker', platform = 'mac', role = 'auto', devName = '', clientMode = 'web';
    let workerJoin = null, clientJoin = null, pollId = 0;

    d.addEventListener('close', () => { open = false; pollId++; d.remove(); });
    const q = (s) => d.querySelector(s);
    const fail = (err) => { const e = q('.err'); if (e) { e.textContent = String(err?.message || err); e.hidden = false; } };

    async function poll(code, kind) {
      const my = ++pollId;
      while (open && my === pollId) {
        await wait(1500);
        if (!open || my !== pollId) return;
        let st;
        try { st = await api(`/api/devices/join/${encodeURIComponent(code)}`); } catch { return; }
        if (!open || my !== pollId) return;
        const box = q('#dev-status');
        if (!box) return;
        if (kind === 'worker' && st.connected) {
          box.className = 'devwait done';
          box.innerHTML = `${lamp('var(--ok)')}<span>Connected! <b>${esc(st.host)}</b> is online and ready for tasks.</span>`;
          refreshDevices();
          if (typeof loadTasks === 'function') loadTasks();
          return;
        }
        if (kind === 'client' && st.redeemed) {
          box.className = 'devwait done';
          box.innerHTML = `${lamp('var(--ok)')}<span>Signed in! You can close this window or generate another link.</span>`;
          return;
        }
        if (st.redeemed && kind === 'worker') {
          box.className = 'devwait';
          box.innerHTML = `${lamp('var(--warn)', true)}<span>Command started — installing and starting the worker…</span>`;
        } else if (st.expired) {
          box.className = 'devwait';
          box.innerHTML = `${lamp('var(--bad)')}<span>This code expired. Generate a fresh one to continue.</span>`;
          return;
        }
      }
    }

    async function mintWorker() {
      const btn = q('#mint-worker');
      if (btn) btn.disabled = true;
      try {
        const body = { kind: 'worker' };
        if (devName.trim()) body.name = devName.trim();
        if (role !== 'auto') body.role = role;
        else if (platform === 'server') body.role = 'server';
        else if (platform === 'linux') body.role = 'personal';
        workerJoin = await api('/api/devices/join', { method: 'POST', body: JSON.stringify(body) });
        render();
        poll(workerJoin.code, 'worker');
      } catch (e) { if (btn) btn.disabled = false; fail(e); }
    }

    async function mintClient() {
      try {
        clientJoin = await api('/api/devices/join', { method: 'POST', body: JSON.stringify({ kind: 'client' }) });
        render();
        poll(clientJoin.code, 'client');
      } catch (e) { fail(e); }
    }

    function render() {
      const tabBar = `<div class="seg" role="tablist">
        <button type="button" role="tab" data-tab="worker" aria-checked="${tab === 'worker'}">Run tasks (Worker)</button>
        <button type="button" role="tab" data-tab="client" aria-checked="${tab === 'client'}">Phone, tablet or browser</button></div>`;

      let body = tabBar;
      let foot = '<button type="button" class="quiet" data-x>Close</button>';

      if (tab === 'worker') {
        const cmd = workerJoin ? (platform === 'windows' ? workerJoin.winCommand : workerJoin.unixCommand) : '';
        body += `
          <div class="label">Device type</div>
          <div class="seg" role="radiogroup">
            <button type="button" role="radio" data-plat="mac" aria-checked="${platform === 'mac'}">Mac</button>
            <button type="button" role="radio" data-plat="server" aria-checked="${platform === 'server'}">Linux server</button>
            <button type="button" role="radio" data-plat="linux" aria-checked="${platform === 'linux'}">Linux / WSL</button>
            <button type="button" role="radio" data-plat="windows" aria-checked="${platform === 'windows'}">Windows</button>
          </div>
          <label class="label" for="dev-name">Name <span class="dim" style="font-weight:400;text-transform:none;letter-spacing:0">(optional)</span></label>
          <input id="dev-name" type="text" class="full" placeholder="e.g. studio, vps-2, desktop" value="${esc(devName)}" maxlength="40" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
          <div class="label">Role</div>
          <div class="seg" role="radiogroup">
            <button type="button" role="radio" data-role="auto" aria-checked="${role === 'auto'}">Auto</button>
            <button type="button" role="radio" data-role="personal" aria-checked="${role === 'personal'}">Personal</button>
            <button type="button" role="radio" data-role="server" aria-checked="${role === 'server'}">Server</button>
          </div>
          <p class="dim">Servers run coding tasks first so your laptop stays quiet. Personal devices handle local tasks or anything you send to them by name.</p>`;

        if (workerJoin) {
          body += `
            <div class="label">Run this on the new ${platform === 'windows' ? 'Windows PC (PowerShell)' : 'device (Terminal)'}</div>
            <div class="devcmd"><code>${esc(cmd)}</code><button type="button" class="quiet" id="copy-cmd">Copy</button></div>
            <p class="dim">One-time link, good for 15 minutes. ${platform === 'windows' ? 'For full Claude + Codex + sandbox support on Windows, WSL2 (Ubuntu) works even better.' : 'Needs Tailscale on that device so it can reach this daemon.'}</p>
            <div class="devwait" id="dev-status">${lamp('var(--warn)', true)}<span>Waiting for the new device to run the command…</span></div>`;
          foot = '<button type="button" class="quiet" id="mint-worker">New link</button><button type="button" class="ink" data-x>Done</button>';
        } else {
          foot = '<button type="button" class="quiet" data-x>Cancel</button><button type="button" class="ink" id="mint-worker">Create setup command</button>';
        }
      } else {
        body += `
          <div class="label" style="margin-top:14px">Connect with</div>
          <div class="seg" role="radiogroup">
            <button type="button" role="radio" data-cmode="web" aria-checked="${clientMode === 'web'}">Browser / Android / PC</button>
            <button type="button" role="radio" data-cmode="app" aria-checked="${clientMode === 'app'}">iPhone / iPad / Mac app</button>
          </div>`;
        if (clientJoin) {
          const link = clientMode === 'web' ? clientJoin.webUrl : clientJoin.appUrl;
          body += `
            <div class="devqrwrap">
              <div class="devqr">${qrSvg(link)}</div>
              <div class="devlinkrow">
                <button type="button" class="quiet" id="copy-link">Copy link</button>
                <button type="button" class="quiet" id="mint-client">New QR code</button>
              </div>
            </div>
            <p class="dim">${clientMode === 'web'
              ? 'Scan on any phone, tablet or computer on your Tailscale network to sign in with one tap. On Android or iPhone, use your browser menu to install Switchboard on your home screen.'
              : 'Scan with the camera on an iPhone or iPad, or paste the link on another Mac with the Switchboard app installed.'}</p>
            <div class="devwait" id="dev-status">${lamp('var(--warn)', true)}<span>Waiting for the device to scan or open the link…</span></div>`;
        } else {
          body += `<div class="devwait">${lamp('var(--faint)', true)}<span>Creating a one-time pairing code…</span></div>`;
        }
      }

      d.innerHTML = `<form method="dialog" novalidate><header>Add a device</header><div class="body">${body}</div><footer><p class="bad err" hidden role="alert"></p>${foot}</footer></form>`;
      for (const b of d.querySelectorAll('[data-x]')) b.onclick = () => d.close();
      for (const b of d.querySelectorAll('[data-tab]')) b.onclick = () => {
        tab = b.dataset.tab;
        render();
        if (tab === 'client' && !clientJoin) mintClient();
      };
      for (const b of d.querySelectorAll('[data-plat]')) b.onclick = () => { platform = b.dataset.plat; workerJoin = null; pollId++; render(); };
      for (const b of d.querySelectorAll('[data-role]')) b.onclick = () => { role = b.dataset.role; workerJoin = null; pollId++; render(); };
      for (const b of d.querySelectorAll('[data-cmode]')) b.onclick = () => { clientMode = b.dataset.cmode; render(); };
      const nameIn = q('#dev-name');
      if (nameIn) nameIn.oninput = () => { devName = nameIn.value; };
      const mw = q('#mint-worker');
      if (mw) mw.onclick = mintWorker;
      const mc = q('#mint-client');
      if (mc) mc.onclick = mintClient;
      const cc = q('#copy-cmd');
      if (cc && workerJoin) cc.onclick = () => copyText(platform === 'windows' ? workerJoin.winCommand : workerJoin.unixCommand, cc, d);
      const cl = q('#copy-link');
      if (cl && clientJoin) cl.onclick = () => copyText(clientMode === 'web' ? clientJoin.webUrl : clientJoin.appUrl, cl, d);
    }

    document.body.append(d);
    d.showModal();
    render();
  };

  // ---- Configure Worker dialog ----
  window.editDevice = (host) => {
    const list = (lastDevices && lastDevices.workers) || (lastTasks && lastTasks.workers) || [];
    const w = list.find((x) => x.host === host);
    if (!w) return;
    const d = document.createElement('dialog');
    d.className = 'autodlg devdlg';
    d.setAttribute('aria-label', `Configure ${host}`);
    d.addEventListener('close', () => d.remove());

    let role = w.roleOverride || 'auto';
    let home = !!w.home, alwaysOn = !!w.alwaysOn, paused = !!w.paused;
    const aliasesStr = (w.aliases || []).join(', ');
    const lim = w.limits || {};

    d.innerHTML = `<form method="dialog" novalidate><header>${esc(w.label || w.host)}${w.label ? ` <code style="font-size:13px;font-weight:400;color:var(--muted)">${esc(w.host)}</code>` : ''}</header><div class="body">
      <label class="label" for="ed-label">Display name</label>
      <input id="ed-label" type="text" class="full" value="${esc(w.label || '')}" placeholder="${esc(w.host)}" maxlength="40" autocomplete="off">
      <label class="label" for="ed-aliases">Nicknames for prompts</label>
      <input id="ed-aliases" type="text" class="full" value="${esc(aliasesStr)}" placeholder="e.g. studio, desktop, pc" maxlength="160" autocomplete="off" autocapitalize="none">
      <p class="dim">Comma-separated words so saying "run this on my studio" routes here.</p>
      <div class="label">Role</div>
      <div class="seg" role="radiogroup">
        <button type="button" role="radio" data-r="auto" aria-checked="${role === 'auto'}">Auto</button>
        <button type="button" role="radio" data-r="personal" aria-checked="${role === 'personal'}">Personal</button>
        <button type="button" role="radio" data-r="server" aria-checked="${role === 'server'}">Server</button>
      </div>
      <div class="label">Behavior</div>
      <div class="devtoggles">
        <button type="button" class="toggle" id="ed-home" aria-pressed="${home}"><i></i>Home device</button>
        <button type="button" class="toggle" id="ed-always" aria-pressed="${alwaysOn}"><i></i>Always-on for chats</button>
        <button type="button" class="toggle" id="ed-paused" aria-pressed="${paused}"><i></i>Pause new tasks</button>
      </div>
      <div class="label">Limits <span class="dim" style="font-weight:400;text-transform:none;letter-spacing:0">(applied live)</span></div>
      <div class="devlimits">
        <div><small>Max tasks</small><pick-num id="ed-max" min="1" max="16" step="1" value="${lim.maxRunning || w.maxRunning || 2}" aria-label="Max concurrent tasks"></pick-num></div>
        <div><small>Min free memory %</small><pick-num id="ed-mem" min="5" max="80" step="5" value="${lim.minFreeMem != null ? lim.minFreeMem : 15}" aria-label="Minimum free memory percent"></pick-num></div>
      </div>
    </div><footer>
      <p class="bad err" hidden role="alert"></p>
      <button type="button" class="quiet bad left" id="ed-rm">Remove</button>
      <button type="button" class="quiet" data-x>Cancel</button>
      <button type="submit" class="ink">Save</button>
    </footer></form>`;

    const q = (s) => d.querySelector(s);
    for (const b of d.querySelectorAll('[data-x]')) b.onclick = () => d.close();
    for (const b of d.querySelectorAll('[data-r]')) b.onclick = () => {
      role = b.dataset.r;
      for (const x of d.querySelectorAll('[data-r]')) x.setAttribute('aria-checked', x.dataset.r === role);
    };
    const bindToggle = (id, get, set) => {
      const b = q(id);
      b.onclick = () => { set(!get()); b.setAttribute('aria-pressed', get()); };
    };
    bindToggle('#ed-home', () => home, (v) => { home = v; });
    bindToggle('#ed-always', () => alwaysOn, (v) => { alwaysOn = v; });
    bindToggle('#ed-paused', () => paused, (v) => { paused = v; });

    q('#ed-rm').onclick = async () => {
      if (!(await sure(`Remove ${w.label || w.host}?`, { note: 'Clears this device from the list. If its worker is still running, stop it on that machine or it will check back in.', yes: 'Remove', bad: true }))) return;
      try {
        await api(`/api/devices/worker/${encodeURIComponent(host)}/remove`, { method: 'POST', body: '{}' });
        d.close();
        await refreshDevices();
        if (typeof loadTasks === 'function') loadTasks();
      } catch (e) { const el = q('.err'); el.textContent = e.message; el.hidden = false; }
    };

    q('form').onsubmit = async (e) => {
      e.preventDefault();
      const saveBtn = q('[type=submit]');
      saveBtn.disabled = true;
      const aliases = q('#ed-aliases').value.split(',').map((s) => s.trim()).filter(Boolean);
      const maxRunning = Number(q('#ed-max').value) || null;
      const minFreeMem = Number(q('#ed-mem').value) || null;
      const body = {
        label: q('#ed-label').value.trim() || null,
        aliases,
        role: role === 'auto' ? null : role,
        home,
        alwaysOn,
        paused,
        maxRunning,
        minFreeMem,
      };
      try {
        await api(`/api/devices/worker/${encodeURIComponent(host)}`, { method: 'POST', body: JSON.stringify(body) });
        d.close();
        await refreshDevices();
        if (typeof loadTasks === 'function') loadTasks();
      } catch (err) {
        saveBtn.disabled = false;
        const el = q('.err'); el.textContent = err.message; el.hidden = false;
      }
    };

    document.body.append(d);
    d.showModal();
  };

  // Refresh device registry on load & whenever Quota is opened.
  addEventListener('hashchange', () => { if (location.hash === '#quota') refreshDevices(); });
  if (localStorage.sbToken) refreshDevices();
})();
