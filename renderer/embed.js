// "App window" tabs: a native program's own window shown inside a tab (kind `embed`).
// The main process starts the program and owns its control pipe (embed-host.js, where the
// protocol is written down); this side keeps the window ON the tab: it sends the tab's area
// in physical pixels, and show / hide as the tab is shown, hidden, or covered.
//
// A native child window always paints OVER the page, so anything of Cockpit's that opens
// on top of the area (a menu, a dialog, the hover sheet, the 3D view) would be hidden
// behind it. embedSync() looks at the area once in a while and hides the window while
// something sizeable covers it; small floating things (a toast, the break pill) are not
// worth hiding the program for and stay under it.
//
// Loaded before renderer.js: only touches renderer globals inside functions.

const EMBED_SYNC_MS = 120;
const EMBED_COVER_MIN = 0.03; // a cover smaller than 3% of the area does not hide the program
const embedState = new Map(); // tab id -> { exe, link, uid, ready, gone, error, sent, ro }
let embedTimer = null;
let embedExe = ''; // the last program used (saved), the default for the next tab

function embedShortLink(link) {
  // never the token: scheme + host only
  const m = /^([a-z][a-z0-9+.-]*:\/\/)?([^/?#]*)/i.exec(String(link || ''));
  return m && m[2] ? m[2] : String(link || '').slice(0, 30);
}

function createEmbedTab(entry) {
  entry = entry || {};
  // from the menu: ask what to show first
  if (!entry.kind && !entry.ask) return embedAsk();
  const exe = entry.exe || embedExe;
  // A link is used once (a share link admits one viewer), so it is never saved: a restored
  // tab only knows that it HAD one (`linked`) and asks for a new one. The token stays out of
  // settings.json that way too.
  const link = entry.fromMenu ? entry.link || '' : '';
  const linked = entry.fromMenu ? !!link : !!entry.linked;
  const id = newTabId();
  const host = link ? embedShortLink(link) : entry.host || ''; // the host only, never the token
  const title = entry.title || host || 'App window';
  const { tabEl, paneEl } = createTabChrome(id, title, 'embed');
  paneEl.classList.remove('term-pane');
  paneEl.classList.add('emb-pane');
  paneEl.tabIndex = -1;
  paneEl.innerHTML =
    '<div class="emb-host"><div class="emb-status"><div class="emb-msg">Starting…</div>' +
    '<div class="emb-acts hidden"><button class="emb-btn" data-e="restart">↻ Start again</button>' +
    '<button class="emb-btn" data-e="change"></button></div></div></div>';
  const rec = { id, kind: 'embed', paneEl, tabEl, status: 'connecting', profile: { name: title } };
  tabs.set(id, rec);
  const st = { exe, link, linked, host, uid: entry.uid || Math.random().toString(36).slice(2, 10), ready: false, gone: false, error: '', sent: {}, ro: null };
  embedState.set(id, st);
  paneEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-e]');
    if (!b) return;
    if (b.dataset.e === 'restart') embedLaunch(rec);
    else if (b.dataset.e === 'change') embedAsk(rec);
  });
  st.ro = new ResizeObserver(() => embedSync());
  st.ro.observe(paneEl.querySelector('.emb-host'));
  // waiting for a new link: marked not running BEFORE activateTab, whose sync would place it
  const waiting = linked && !link;
  if (waiting) {
    st.gone = true;
    rec.status = 'closed';
    embedStatus(rec, 'Paste a new link to open it again - a link works only once.', true);
  }
  activateTab(id);
  persistTabOrder();
  if (!waiting) embedLaunch(rec);
  embedArm();
  return id;
}

function embedStatus(rec, text, actions) {
  const host = rec.paneEl.querySelector('.emb-status');
  if (!host) return;
  host.classList.toggle('hidden', text == null);
  host.querySelector('.emb-msg').textContent = text || '';
  host.querySelector('.emb-acts').classList.toggle('hidden', !actions);
  // a program opened with a link needs a NEW link to run again; one without just starts again
  const st = embedState.get(rec.id);
  const linked = !!(st && st.linked);
  host.querySelector('[data-e="restart"]').classList.toggle('hidden', linked);
  host.querySelector('[data-e="change"]').textContent = linked ? '🔗 Open a new link…' : '✎ Program / link…';
}

async function embedLaunch(rec) {
  const st = embedState.get(rec.id);
  if (!st) return;
  st.ready = false;
  st.gone = false;
  st.error = '';
  st.sent = {};
  rec.status = 'connecting';
  embedStatus(rec, 'Starting ' + (st.exe ? st.exe.split(/[\\/]/).pop() : 'the program') + '…');
  const r = await api.embedOpen(rec.id, st.exe, st.link).catch((e) => ({ ok: false, error: String(e) }));
  if (!tabs.has(rec.id)) return; // closed meanwhile
  if (!r || !r.ok) {
    st.gone = true;
    rec.status = 'closed';
    embedStatus(rec, (r && r.error) || 'Could not start it.', true);
    return;
  }
  embedSync(true);
  if (typeof logEvent === 'function') logEvent('system', { title: 'App window started', detail: embedShortLink(st.link) });
  // A program may run for a long time before it has a window: a share link waits until the
  // host lets the viewer in. "Starting…" for a minute looked broken, so say what it waits for.
  const run = r.pid;
  setTimeout(() => {
    const now = embedState.get(rec.id);
    if (now !== st || st.ready || st.gone || st.runPid !== run) return;
    embedStatus(
      rec,
      'Running - waiting for the program to show its window.' +
        (st.link ? '\nA share link waits until the host lets you in: click Allow in the window that plays it.' : '')
    );
  }, 3000);
  st.runPid = run;
}

// The dialog: which program, which link. From the menu (no rec) it makes a new tab.
async function embedAsk(rec) {
  const st = rec ? embedState.get(rec.id) : null;
  const pending = presetDialog({
    title: rec ? 'App window' : 'New app window',
    text: 'A program that can show its window inside a Cockpit tab (it is started with --open <link> --parent-hwnd --control-pipe).',
    fields: [
      { key: 'exe', label: 'Program (.exe)', value: (st && st.exe) || embedExe, hint: 'Full path - or use Browse.' },
      // never the old link: it has been used (and holds a token)
      { key: 'link', label: 'Link to open', value: '', hint: st && st.linked ? 'A link works only once - paste a new one.' : 'Handed over as --open; may be left empty.' },
    ],
    ok: 'Open',
    check: (v) => (!v.exe ? 'Pick the program first.' : /^\s*-/.test(v.link || '') ? 'The link must not start with "-".' : ''),
  });
  // a Browse button beside the program field (the dialog is on the page right away)
  const box = document.getElementById('preset-dlg');
  const exeIn = box && box.querySelector('[data-i="0"]');
  if (exeIn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'emb-browse';
    b.textContent = 'Browse…';
    b.addEventListener('click', async () => {
      const r = await api.embedPickExe();
      if (r && r.ok) exeIn.value = r.path;
    });
    exeIn.after(b);
  }
  // the dialog sits over the tab: the program's window would cover it
  embedSync();
  const v = await pending;
  embedSync();
  if (!v) return;
  embedExe = v.exe;
  api.saveSettings({ embedExe });
  if (!rec) return createEmbedTab({ kind: 'embed', fromMenu: true, exe: v.exe, link: v.link });
  st.exe = v.exe;
  st.link = v.link;
  st.linked = !!v.link;
  st.host = v.link ? embedShortLink(v.link) : '';
  if (!rec.customTitle) setTabTitle(rec.id, v.link ? embedShortLink(v.link) : 'App window');
  persistTabOrder();
  embedLaunch(rec);
}

// Is something of Cockpit's over this area? Points on a 3 x 3 grid; whatever is hit that is
// not the host is followed up to the largest element that still does not contain the host
// (the menu, the dialog, the sheet) and counts when that is big enough.
function embedCovered(host, r) {
  const area = r.width * r.height;
  for (const fx of [0.12, 0.5, 0.88]) {
    for (const fy of [0.12, 0.5, 0.88]) {
      const el = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy);
      if (!el || el === host || host.contains(el)) continue;
      let top = el;
      while (top.parentElement && top.parentElement !== document.body && !top.parentElement.contains(host)) top = top.parentElement;
      const b = top.getBoundingClientRect();
      if (b.width * b.height >= area * EMBED_COVER_MIN) return true;
    }
  }
  return false;
}

// Keep every program's window where its tab is. Cheap when nothing changed: a message goes
// out only when the area or the visibility differs from what was last sent.
function embedSync(force) {
  const dpr = window.devicePixelRatio || 1;
  for (const [id, st] of embedState) {
    const rec = tabs.get(id);
    if (!rec || st.gone) continue;
    const host = rec.paneEl.querySelector('.emb-host');
    const r = host.getBoundingClientRect();
    const shown =
      !exposeState &&
      document.visibilityState === 'visible' &&
      r.width > 4 &&
      r.height > 4 &&
      rec.paneEl.offsetParent !== null &&
      !embedCovered(host, r);
    if (shown) {
      const rect = { x: Math.round(r.left * dpr), y: Math.round(r.top * dpr), w: Math.round(r.width * dpr), h: Math.round(r.height * dpr) };
      const k = rect.x + ',' + rect.y + ',' + rect.w + ',' + rect.h;
      if (force || st.sent.rect !== k) {
        api.embedOp(id, Object.assign({ op: 'rect' }, rect));
        st.sent.rect = k;
      }
    }
    const vis = shown ? 'show' : 'hide';
    if (force || st.sent.vis !== vis) {
      api.embedOp(id, { op: vis });
      st.sent.vis = vis;
    }
  }
}
function embedArm() {
  if (embedTimer || !embedState.size) return;
  embedTimer = setInterval(() => {
    if (!embedState.size) {
      clearInterval(embedTimer);
      embedTimer = null;
      return;
    }
    embedSync();
  }, EMBED_SYNC_MS);
}
window.addEventListener('resize', () => embedSync());
document.addEventListener('visibilitychange', () => embedSync());

// A key the program does not use comes back (Ctrl+L, Ctrl+Tab, F4 ...): it is played into
// the page as if typed here, so Cockpit's shortcuts work while the program has the keyboard.
function embedReplayKey(ev) {
  let key = ev.key || '';
  if (key.length === 1) key = ev.shift ? key.toUpperCase() : key.toLowerCase();
  const code = /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^[0-9]$/.test(key) ? 'Digit' + key : key;
  const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document;
  target.dispatchEvent(new KeyboardEvent('keydown', { key, code, ctrlKey: !!ev.ctrl, shiftKey: !!ev.shift, altKey: !!ev.alt, bubbles: true, cancelable: true }));
}

function embedOnEvent(p) {
  const rec = p && tabs.get(p.tabId);
  const st = p && embedState.get(p.tabId);
  if (!rec || !st) return;
  if (p.ev === 'ready') {
    st.ready = true;
    rec.status = 'connected';
    embedStatus(rec, null);
    // Send the area and show / hide again, although the host already handed over what was
    // sent before the program connected: a program may only act on them after its ready.
    embedSync(true);
    if (rec.id === activeTabId) api.embedOp(rec.id, { op: 'focus' });
  } else if (p.ev === 'title') {
    if (p.text) setTabTitle(rec.id, p.text);
  } else if (p.ev === 'error') {
    st.error = p.text || 'error';
    embedStatus(rec, st.error, true);
  } else if (p.ev === 'key') {
    embedReplayKey(p);
  } else if (p.ev === 'exit' || p.ev === 'gone') {
    if (p.ev === 'exit' && !st.gone) return; // the process exit follows; that one ends it
    st.ready = false;
    st.gone = true;
    rec.status = 'closed';
    const why = st.error || p.error || (p.code ? 'The program closed (exit code ' + p.code + ').' : 'The program closed.');
    embedStatus(rec, why, true);
    if (typeof logEvent === 'function') logEvent('system', { title: 'App window closed', detail: why });
  }
}
// renderer.js (and its `api`) loads after this file: use the bridge directly here
if (window.sshApi && window.sshApi.onEmbedEvent) window.sshApi.onEmbedEvent(embedOnEvent);
if (window.sshApi && window.sshApi.loadSettings) {
  Promise.resolve(window.sshApi.loadSettings())
    .then((s) => (embedExe = (s && typeof s.embedExe === 'string' && s.embedExe) || embedExe))
    .catch(() => {});
}

function embedOnShow(rec) {
  embedSync();
  if (rec && embedState.get(rec.id) && embedState.get(rec.id).ready) api.embedOp(rec.id, { op: 'focus' });
}
function embedOnClose(rec) {
  const st = rec && embedState.get(rec.id);
  if (!st) return;
  if (st.ro) st.ro.disconnect();
  embedState.delete(rec.id);
  api.embedClose(rec.id);
}

tabKinds.embed = {
  title: 'App window',
  glyph: '🪟',
  color: '#9aa7ff',
  create: createEmbedTab,
  onShow: embedOnShow,
  onClose: embedOnClose,
  // several tabs of this kind; each comes back with its program and link
  key: (rec) => 'embed:' + ((embedState.get(rec.id) || {}).uid || rec.id),
  save: (rec) => {
    const st = embedState.get(rec.id);
    return st ? { exe: st.exe, linked: !!st.linked, host: st.host || '', uid: st.uid } : null; // never the link itself
  },
  restore: () => {},
};

document.getElementById('app-window-btn')?.addEventListener('click', () => createEmbedTab());
