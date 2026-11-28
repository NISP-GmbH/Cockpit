// Native app windows inside a tab ("App window" tabs; renderer/embed.js is the page side).
//
// A program that speaks this protocol shows its OWN window inside a Cockpit tab. Cockpit
// starts it as
//   <exe> --open <link> --parent-hwnd <decimal HWND> --control-pipe \\.\pipe\cockpit-embed-<hex>
// and the program creates its window as a WS_CHILD of that HWND (Cockpit's main window),
// connects to the pipe and talks JSON lines:
//   Cockpit -> program: {op:'rect',x,y,w,h} (PHYSICAL px, relative to the parent's client
//     area), {op:'show'}, {op:'hide'}, {op:'focus'}, {op:'close'}, optionally {op:'keys',list}
//   program -> Cockpit: {ev:'ready',hwnd}, {ev:'title',text}, {ev:'key',key,ctrl,shift,alt},
//     {ev:'error',text}, {ev:'exit',code}
// The program exits when the pipe closes - Cockpit restarting must never leave an orphan
// child window behind.
//
// The pipe server lives HERE, in the process that owns the BrowserWindow, on purpose: the
// program checks that the pipe's server process (GetNamedPipeServerProcessId) is the owner
// of the parent HWND, so nothing else on the machine can pose as Cockpit. One connection
// per pipe; a second one is refused.
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const LINE_MAX = 64 * 1024; // a JSON line longer than this is not one of ours
const CLOSE_GRACE_MS = 2500; // the program promises to be gone within 2 s of `close`
const OPS = new Set(['rect', 'show', 'hide', 'focus', 'close', 'keys']);
const EVENTS = new Set(['ready', 'title', 'key', 'error', 'exit']);

// The HWND as the decimal the program expects. getNativeWindowHandle() is the raw handle
// bytes (8 on 64-bit Windows, little endian).
function hwndDecimal(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const v = buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
  return v > 0n ? v.toString() : null;
}

// What the page hands over is checked here: the program must be a real file (an .exe on
// Windows), the link one argument that cannot pass for a flag.
function checkLaunch(exe, link) {
  if (typeof exe !== 'string' || !exe.trim()) return 'No program set - pick the .exe first.';
  exe = exe.trim();
  if (!path.isAbsolute(exe)) return 'The program needs a full path.';
  if (process.platform === 'win32' && !/\.exe$/i.test(exe)) return 'The program must be an .exe.';
  let st = null;
  try {
    st = fs.statSync(exe);
  } catch (_) {
    return 'The program was not found: ' + exe;
  }
  if (!st.isFile()) return 'Not a program file: ' + exe;
  if (link != null && link !== '') {
    if (typeof link !== 'string' || link.length > 4096 || /[\0\r\n]/.test(link)) return 'The link is not valid.';
    if (/^\s*-/.test(link)) return 'The link must not start with "-".';
  }
  return null;
}

class EmbedHost {
  // getWindow() -> the BrowserWindow to parent into; emit(payload) -> the page.
  // spawnFn is for tests.
  constructor({ getWindow, emit, spawnFn } = {}) {
    this.getWindow = getWindow;
    this.emit = emit || (() => {});
    this.spawnFn = spawnFn || spawn;
    this.items = new Map(); // tabId -> { server, sock, proc, queue, buf, pipe, closing }
  }

  supported() {
    return process.platform === 'win32';
  }

  async open(tabId, { exe, link } = {}) {
    if (!this.supported()) return { ok: false, error: 'App windows in a tab work on Windows only.' };
    if (typeof tabId !== 'string' || !tabId) return { ok: false, error: 'bad tab' };
    const bad = checkLaunch(exe, link);
    if (bad) return { ok: false, error: bad };
    const win = this.getWindow && this.getWindow();
    if (!win || win.isDestroyed()) return { ok: false, error: 'no window' };
    const hwnd = hwndDecimal(win.getNativeWindowHandle());
    if (!hwnd) return { ok: false, error: 'no window handle' };
    this.close(tabId, true); // one program per tab: a reopen replaces the old one

    const pipe = '\\\\.\\pipe\\cockpit-embed-' + crypto.randomBytes(16).toString('hex');
    const it = { tabId, pipe, server: null, sock: null, proc: null, queue: [], pending: {}, buf: '', closing: false, connected: false };
    this.items.set(tabId, it);
    it.server = net.createServer((sock) => this._accept(it, sock));
    try {
      await new Promise((resolve, reject) => {
        it.server.once('error', reject);
        it.server.listen(pipe, resolve);
      });
    } catch (e) {
      this.items.delete(tabId);
      return { ok: false, error: 'Could not open the control pipe: ' + e.message };
    }
    it.server.on('error', () => {});
    const args = [];
    if (link) args.push('--open', link);
    args.push('--parent-hwnd', hwnd, '--control-pipe', pipe);
    try {
      it.proc = this.spawnFn(exe.trim(), args, { stdio: 'ignore', windowsHide: false, cwd: path.dirname(exe.trim()) });
    } catch (e) {
      this._drop(it);
      return { ok: false, error: 'Could not start it: ' + e.message };
    }
    it.proc.on('error', (e) => {
      if (this.items.get(tabId) !== it) return;
      this.emit({ tabId, ev: 'gone', error: 'Could not start it: ' + e.message });
      this._drop(it);
    });
    it.proc.on('exit', (code) => {
      if (this.items.get(tabId) !== it) return;
      this.emit({ tabId, ev: 'gone', code: code == null ? null : code, expected: it.closing });
      this._drop(it);
    });
    return { ok: true, pid: it.proc.pid };
  }

  _accept(it, sock) {
    if (it.sock || this.items.get(it.tabId) !== it) return sock.destroy(); // one connection, ever
    it.sock = sock;
    it.connected = true;
    sock.setEncoding('utf8');
    sock.on('data', (d) => this._read(it, d));
    sock.on('error', () => {});
    sock.on('close', () => {
      if (it.sock === sock) it.sock = null;
    });
    for (const line of it.queue) sock.write(line);
    it.queue = [];
  }

  _read(it, data) {
    it.buf += data;
    if (it.buf.length > LINE_MAX && it.buf.indexOf('\n') === -1) it.buf = ''; // garbage, not ours
    let i;
    while ((i = it.buf.indexOf('\n')) !== -1) {
      const line = it.buf.slice(0, i).trim();
      it.buf = it.buf.slice(i + 1);
      if (!line) continue;
      let m = null;
      try {
        m = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!m || typeof m !== 'object' || !EVENTS.has(m.ev)) continue;
      const out = { tabId: it.tabId, ev: m.ev };
      if (m.ev === 'ready') out.hwnd = String(m.hwnd || '');
      if (m.ev === 'title' || m.ev === 'error') out.text = String(m.text || '').slice(0, 300);
      if (m.ev === 'exit') out.code = Number.isFinite(m.code) ? m.code : null;
      if (m.ev === 'key') {
        out.key = String(m.key || '').slice(0, 20);
        out.ctrl = !!m.ctrl;
        out.shift = !!m.shift;
        out.alt = !!m.alt;
        // the keyboard is in the program's window: give it back to the page first, or a
        // shortcut that opens something (the palette) would leave the typing over there
        const win = this.getWindow && this.getWindow();
        if (win && !win.isDestroyed()) {
          win.focus();
          win.webContents.focus();
        }
      }
      this.emit(out);
    }
  }

  // One message to the program; queued until it has connected (the first rect + show
  // usually go out before it is up).
  op(tabId, msg) {
    const it = this.items.get(tabId);
    if (!it || !msg || !OPS.has(msg.op)) return false;
    let out = { op: msg.op };
    if (msg.op === 'rect') {
      const n = (v) => Math.round(Number(v) || 0);
      out = { op: 'rect', x: n(msg.x), y: n(msg.y), w: Math.max(0, n(msg.w)), h: Math.max(0, n(msg.h)) };
    } else if (msg.op === 'keys') {
      out.list = (Array.isArray(msg.list) ? msg.list : []).map((k) => String(k).slice(0, 30)).slice(0, 40);
    }
    const line = JSON.stringify(out) + '\n';
    if (it.sock && !it.sock.destroyed) it.sock.write(line);
    else if (!it.connected && out.op !== 'close') {
      // only the latest of each kind matters while waiting; sent as keys, rect, show/hide, focus
      const slot = out.op === 'show' || out.op === 'hide' ? 'vis' : out.op;
      it.pending[slot] = line;
      it.queue = ['keys', 'rect', 'vis', 'focus'].map((k) => it.pending[k]).filter(Boolean);
    }
    return true;
  }

  // `quiet`: replaced by a new open, so no 'gone' goes to the page.
  close(tabId, quiet) {
    const it = this.items.get(tabId);
    if (!it) return;
    it.closing = true;
    if (quiet) this.items.delete(tabId);
    try {
      if (it.sock && !it.sock.destroyed) it.sock.end(JSON.stringify({ op: 'close' }) + '\n');
    } catch (_) {
      /* gone already */
    }
    try {
      it.server.close();
    } catch (_) {
      /* not listening */
    }
    const p = it.proc;
    if (p && p.exitCode == null && !p.killed) {
      const t = setTimeout(() => {
        try {
          if (p.exitCode == null) p.kill();
        } catch (_) {
          /* gone */
        }
      }, CLOSE_GRACE_MS);
      if (t.unref) t.unref();
      p.once('exit', () => clearTimeout(t));
    }
    if (!it.proc) this._drop(it);
  }

  _drop(it) {
    if (this.items.get(it.tabId) === it) this.items.delete(it.tabId);
    try {
      if (it.sock) it.sock.destroy();
    } catch (_) {
      /* closed */
    }
    try {
      it.server.close();
    } catch (_) {
      /* closed */
    }
  }

  // The main window is gone or the app quits: every program goes with it.
  closeAll() {
    for (const id of [...this.items.keys()]) this.close(id);
  }
}

module.exports = { EmbedHost, hwndDecimal, checkLaunch };
