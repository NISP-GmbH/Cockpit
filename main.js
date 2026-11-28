'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { app, BrowserWindow, ipcMain, dialog, Menu, screen, safeStorage, shell, session, powerMonitor, clipboard, globalShortcut, nativeImage } = require('electron');
const { SSHManager } = require('./ssh-manager');
const { AppTracker } = require('./app-tracker');
const { AppStore } = require('./app-store');
const { SlackManager } = require('./slack-manager');
const { WhatsAppManager } = require('./whatsapp-manager');
const { GoogleManager, _mail: mailUtil } = require('./google-manager');
const { LocalPty } = require('./local-pty');
const { ScreenControl } = require('./screen-control');
const { EmbedHost } = require('./embed-host');
const { ClipHistory } = require('./clip-history');
const { AgentManager } = require('./agent-manager');
const { AiReply } = require('./ai-reply');
const { webMenuItems, runWebMenu } = require('./web-menu');
const { CodeServerManager } = require('./codeserver-manager');
const { BlackBoxStore } = require('./blackbox-store');
const { ProjectStore } = require('./project-store');
const { Store } = require('./store');

// Data folder: %APPDATA%/Cockpit (macOS/Linux equivalents). Older installs used
// "ssh-gui" - migrate it once (copy) so existing settings/notes/sessions/tokens
// carry over; ssh-gui acts as the fallback if the new folder doesn't exist yet.
(function pinUserDataDir() {
  const appData = app.getPath('appData');
  const newDir = path.join(appData, 'Cockpit');
  const oldDir = path.join(appData, 'ssh-gui');
  try {
    if (!fs.existsSync(newDir) && fs.existsSync(oldDir)) {
      fs.cpSync(oldDir, newDir, { recursive: true });
    }
  } catch (_) {
    /* migration is best-effort; fall through to a fresh Cockpit folder */
  }
  app.setPath('userData', newDir);
})();

// Optional CDP remote-debugging port (off unless set in settings). Must be enabled
// before app 'ready', so read settings.json directly here. Binds to 127.0.0.1 only.
(function enableRemoteDebugIfConfigured() {
  try {
    const s = JSON.parse(
      fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')
    );
    const port = Number(s.remoteDebugPort) || 0;
    if (port > 0) {
      app.commandLine.appendSwitch('remote-debugging-port', String(port));
      app.commandLine.appendSwitch('remote-allow-origins', '*'); // allow local CDP ws clients
    }
  } catch (_) {
    /* no settings yet / disabled */
  }
})();

// Let the meeting-alert chime play without a recent user gesture.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let store = null;
// ssh:// link handling: the renderer's listener is only live once the page has
// loaded, so URLs that arrive earlier (cold launch, macOS open-url) are queued.
let mainReady = false;
let pendingSshUrl = null;
const ssh = new SSHManager();
const slack = new SlackManager();
let whatsapp = null; // WhatsAppManager, created lazily once userData path is known
// A shell that ends takes its screen-control token and grant with it (screen-control.js).
const localPty = new LocalPty((ch, payload) => {
  if (ch === 'pty:exit' && screenCtl && payload) screenCtl.tabGone(payload.tabId, true);
  send(ch, payload);
});
let screenCtl = null; // ScreenControl, created once userData is known
const codeServer = new CodeServerManager();
// Native app windows inside a tab (embed-host.js): their control pipes live in THIS process.
const embedHost = new EmbedHost({ getWindow: () => mainWindow, emit: (p) => send('embed:event', p) });
const PDF_PREVIEW_DIR = path.join(os.tmpdir(), 'cockpit-pdf-preview');
// Clipboard history lives here, where the system clipboard is; memory only (clip-history.js).
const clipHistory = new ClipHistory({ clipboard, onChange: (entries) => send('clip:changed', { entries }) });
const googleMgr = new GoogleManager();
let agent = null; // AgentManager, created once the store exists (its config is encrypted in it)
let aiReply = null; // AiReply (fast replies), same
googleMgr.contactsFile = path.join(app.getPath('userData'), 'mail-contacts.json'); // compose suggestions
const appTracker = new AppTracker();
let appStore = null; // AppStore, created lazily once userData path is known (flushed on quit)

// Encrypt secrets at rest with the OS keystore (DPAPI on Windows) when available.
function encryptSecret(s) {
  if (!s) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(s).toString('base64');
    }
  } catch (_) {
    /* fall through to plain */
  }
  return 'b64:' + Buffer.from(s, 'utf8').toString('base64');
}

function decryptSecret(v) {
  if (!v) return '';
  try {
    if (v.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    }
    if (v.startsWith('b64:')) {
      return Buffer.from(v.slice(4), 'base64').toString('utf8');
    }
  } catch (_) {
    return '';
  }
  return '';
}

// A saved position is only honored if its center lands on a connected display,
// so a disconnected/rearranged monitor can't strand the window off-screen.
function boundsOnVisibleDisplay(b) {
  if (!b || !Number.isInteger(b.x) || !Number.isInteger(b.y)) return false;
  const cx = b.x + (b.width || 0) / 2;
  const cy = b.y + (b.height || 0) / 2;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return cx >= a.x && cx < a.x + a.width && cy >= a.y && cy < a.y + a.height;
  });
}

function persistBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    store.saveSettings({
      windowBounds: mainWindow.getNormalBounds(),
      maximized: mainWindow.isMaximized(),
    });
  } catch (_) {
    /* ignore */
  }
}

function createWindow() {
  const saved = (store && store.loadSettings()) || {};
  const b = saved.windowBounds || {};
  const usePos = boundsOnVisibleDisplay(b);

  mainWindow = new BrowserWindow({
    width: b.width || 1100,
    height: b.height || 720,
    x: usePos ? b.x : undefined,
    y: usePos ? b.y : undefined,
    minWidth: 640,
    minHeight: 400,
    backgroundColor: '#1d1f21',
    title: 'Cockpit',
    icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true, // enables <webview> for the web-page tab kind
    },
  });

  if (saved.maximized) mainWindow.maximize();

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // A file dropped where no page handler takes it (inside a mail's frame, say) makes Chromium
  // open it IN this window - Cockpit would be replaced by the file. Nothing navigates the
  // main window on purpose, so only a reload of the same page is let through.
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow.webContents.getURL()) e.preventDefault();
  });

  // Persist geometry as the window is moved/resized (debounced), plus on close —
  // so position survives even if the app is force-killed and never gets 'close'.
  let boundsTimer = null;
  const scheduleSave = () => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(persistBounds, 400);
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('close', () => {
    clearTimeout(boundsTimer);
    persistBounds();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyPipWindow(); // PiP is a window too — don't keep the app alive after main closes
    if (screenCtl) screenCtl.closeWindows(); // so are screen control's pill and ring, even hidden
    embedHost.closeAll(); // an app window in a tab has nothing to live in any more
  });
}

// ---- Mini-cockpit (PiP): a tiny always-on-top glance window ----
let pipWin = null;
function createPipWindow() {
  if (pipWin && !pipWin.isDestroyed()) return pipWin;
  const wa = screen.getPrimaryDisplay().workArea;
  const w = 248;
  const h = 116;
  const saved = (store && store.loadSettings()) || {};
  const pb = saved.pipBounds || {};
  pipWin = new BrowserWindow({
    width: w,
    height: h,
    x: Number.isFinite(pb.x) ? pb.x : wa.x + wa.width - w - 16,
    y: Number.isFinite(pb.y) ? pb.y : wa.y + wa.height - h - 16,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#1d1f21',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  pipWin.setAlwaysOnTop(true, 'screen-saver'); // float above fullscreen apps too
  pipWin.loadFile(path.join(__dirname, 'renderer', 'pip.html'));
  pipWin.once('ready-to-show', () => pipWin.showInactive()); // don't steal focus
  let pbTimer = null;
  const savePb = () => {
    if (!pipWin || pipWin.isDestroyed()) return;
    const [x, y] = pipWin.getPosition();
    store.saveSettings({ pipBounds: { x, y } });
  };
  pipWin.on('move', () => {
    clearTimeout(pbTimer);
    pbTimer = setTimeout(savePb, 400);
  });
  pipWin.on('closed', () => {
    pipWin = null;
  });
  return pipWin;
}
function destroyPipWindow() {
  if (pipWin && !pipWin.isDestroyed()) pipWin.destroy();
  pipWin = null;
}

// ---- Web extensions (unpacked) loaded into the web tabs' session ----
function webSession() {
  return session.fromPartition('persist:web');
}
function listWebExtensions() {
  const ses = webSession();
  const all =
    ses.extensions && ses.extensions.getAllExtensions
      ? ses.extensions.getAllExtensions()
      : ses.getAllExtensions();
  return all.map((e) => ({ name: e.name, version: e.version }));
}
async function loadWebExtensions() {
  try {
    const paths = ((store && store.loadSettings()) || {}).webExtensions || [];
    if (!Array.isArray(paths) || !paths.length) return;
    const ses = webSession();
    for (const p of paths) {
      try {
        await ses.loadExtension(p, { allowFileAccess: true });
      } catch (e) {
        console.error('Web extension failed to load:', p, e.message);
      }
    }
  } catch (_) {
    /* ignore */
  }
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// Open the OS terminal in a directory (for running Claude/CDP tools locally).
function openExternalTerminal(cwd) {
  const dir = cwd || os.homedir();
  if (process.platform === 'win32') {
    const c = spawn('wt.exe', ['-d', dir], { detached: true, stdio: 'ignore' }); // Windows Terminal
    c.on('error', () => {
      // Fall back to a classic cmd window in the directory.
      try {
        spawn('cmd.exe', ['/c', 'start', '', '/D', dir, 'cmd.exe'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        }).unref();
      } catch (_) {
        /* ignore */
      }
    });
    c.unref();
  } else if (process.platform === 'darwin') {
    spawn('open', ['-a', 'Terminal', dir], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn(
      'sh',
      [
        '-c',
        `x-terminal-emulator --working-directory="${dir}" || gnome-terminal --working-directory="${dir}" || konsole --workdir "${dir}" || xterm`,
      ],
      { detached: true, stdio: 'ignore' }
    ).unref();
  }
}

// Find an ssh:// URL among command-line arguments (how Windows/Linux deliver it).
function extractSshUrl(argv) {
  return (argv || []).find((a) => typeof a === 'string' && a.startsWith('ssh://')) || null;
}

// Parse an ssh:// URL and hand it to the renderer (or queue it until the page loads),
// bringing the window forward so the new terminal is visible.
function deliverSshUrl(url) {
  if (!url) return;
  let t;
  try {
    const u = new URL(url);
    if (u.protocol !== 'ssh:') return;
    t = {
      username: u.username ? decodeURIComponent(u.username) : '',
      host: u.hostname || '',
      port: u.port ? Number(u.port) : 22,
    };
  } catch (_) {
    return;
  }
  if (!t.host) return;
  if (mainReady && mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    send('ssh:open-url', t);
  } else {
    pendingSshUrl = t; // flushed on did-finish-load
  }
}

// Register/unregister Cockpit as the OS handler for ssh:// links. In dev (run from
// source) the registration must point at electron + this script, not just the exe.
function setSshProtocol(enable) {
  try {
    const devArgs = process.defaultApp && process.argv.length >= 2
      ? [process.execPath, [path.resolve(process.argv[1])]]
      : null;
    if (enable) {
      if (devArgs) app.setAsDefaultProtocolClient('ssh', devArgs[0], devArgs[1]);
      else app.setAsDefaultProtocolClient('ssh');
    } else {
      if (devArgs) app.removeAsDefaultProtocolClient('ssh', devArgs[0], devArgs[1]);
      else app.removeAsDefaultProtocolClient('ssh');
    }
  } catch (_) {
    /* registry / permissions may refuse - reflect the real state below */
  }
  try {
    return app.isDefaultProtocolClient('ssh');
  } catch (_) {
    return false;
  }
}

// macOS delivers the URL via this event (must be registered before app is ready).
app.on('open-url', (event, url) => {
  event.preventDefault();
  deliverSshUrl(url);
});

// ---- single instance ----
// Only one Cockpit at a time - two would fight over settings.json. The launchers
// (cockpit.sh, Cockpit.cmd) loop-restart the app, so how a start ENDS is part of the
// protocol, and each case has an exit code of its own:
//   3  another Cockpit is running; it has been asked to show its window
//   4  this Cockpit quit because a newer start asked for a restart (--restart-running)
//   5  --restart-running, but nothing was running: the launcher just starts normally
// A second start used to exit(0) without a word, which the launchers read as "closed" and
// restarted every 2 s, for ever.
const EXIT_ALREADY_RUNNING = 3;
const EXIT_RESTARTED_ELSEWHERE = 4;
const EXIT_NOTHING_TO_RESTART = 5;
const wantsRestart = process.argv.includes('--restart-running');
let quitForRestart = false;
if (!app.requestSingleInstanceLock({ restart: wantsRestart })) {
  console.error(
    wantsRestart
      ? '[cockpit] asked the running Cockpit to quit, so a fresh one can start.'
      : '[cockpit] Cockpit is already running - showing that window instead of starting a second copy.'
  );
  app.exit(EXIT_ALREADY_RUNNING);
} else if (wantsRestart) {
  app.exit(EXIT_NOTHING_TO_RESTART); // a restart request is not a start
}
app.on('second-instance', (_e, argv, _cwd, data) => {
  // A newer start wants this one gone (after a git pull, say). Quit the normal way, so
  // before-quit still sends any held (undo-send) mail; will-quit sets the exit code.
  if ((data && data.restart) || argv.includes('--restart-running')) {
    quitForRestart = true;
    // Not at once: the request is answered after this handler returns, and a copy that is
    // already gone by then lets the requester take the lock and report "nothing to restart".
    setTimeout(() => app.quit(), 300);
    return;
  }
  const url = extractSshUrl(argv);
  if (url) return deliverSshUrl(url); // opens a terminal + brings the window forward
  // On a Mac, closing the window leaves the app running with NO window - there is
  // nothing to bring forward, so open one (that is what clicking the Dock icon does too).
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});
app.on('will-quit', (e) => {
  if (!quitForRestart) return;
  e.preventDefault();
  app.exit(EXIT_RESTARTED_ELSEWHERE); // tells THIS copy's launcher not to restart it
});
// ---- /single instance ----

// Distinct taskbar identity/grouping on Windows (also helps the icon show).
if (process.platform === 'win32') app.setAppUserModelId('com.local.cockpit');

app.whenReady().then(() => {
  // Drop the default menu so Ctrl +/-/0 don't trigger Electron's page zoom —
  // we repurpose those keys for terminal font zoom in the renderer.
  Menu.setApplicationMenu(null);

  // Keyboard shortcuts inside a web <webview>: F12 DevTools + Ctrl+R reload.
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() !== 'webview') return;

    // Where a popup goes. Chromium already tells us what the user asked for:
    //   foreground-tab  plain target=_blank / window.open  -> an in-app tab
    //   background-tab  Ctrl+click, middle click           -> an in-app tab, unfocused
    //   new-window      Shift+click, window.open w/ size   -> a real window (allowed)
    // Sized popups (OAuth consent, payment flows) report new-window too, and those
    // genuinely need to be windows, so allowing that case is not just for Shift.
    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (disposition === 'new-window') return { action: 'allow' };
      if (/^https?:\/\//i.test(url)) {
        send('web:open-tab', { url, background: disposition === 'background-tab' });
        return { action: 'deny' }; // the renderer opens the tab instead
      }
      // mailto:/tel: belong to the OS. Anything else is refused rather than guessed at.
      if (/^(mailto|tel):/i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = (input.key || '').toLowerCase();
      // F12 / Ctrl+Shift+I → toggle DevTools for this page.
      if (input.key === 'F12' || (input.control && input.shift && key === 'i')) {
        if (contents.isDevToolsOpened()) contents.closeDevTools();
        else contents.openDevTools({ mode: 'detach' });
        event.preventDefault();
        return;
      }
      // Ctrl+R reload.
      if (input.control && !input.alt && key === 'r') {
        if (input.shift) contents.reloadIgnoringCache();
        else contents.reload();
        event.preventDefault();
      }
    });
    // Right-click: images (save, copy, address, open, Lens), links, the selection (copy,
    // sticky note, search), text fields, navigation, Inspect. Chromium shows no menu of its
    // own in a webview, so without this a right-click did nothing (or, on a selection,
    // silently made a note).
    contents.on('context-menu', (_ev, p) => {
      const h = contents.navigationHistory; // newer Electron; the old calls are the fallback
      const nav = {
        canGoBack: h && h.canGoBack ? h.canGoBack() : contents.canGoBack(),
        canGoForward: h && h.canGoForward ? h.canGoForward() : contents.canGoForward(),
        goBack: () => (h && h.goBack ? h.goBack() : contents.goBack()),
        goForward: () => (h && h.goForward ? h.goForward() : contents.goForward()),
      };
      const deps = {
        clipboard,
        nav,
        openTab: (url) => send('web:open-tab', { url, background: false }),
        note: (text) => send('web:ctx-note', { wcId: contents.id, text }),
      };
      const template = webMenuItems(p, nav).map((it) =>
        it.type ? it : { label: it.label, enabled: it.enabled !== false, click: () => runWebMenu(it, p, contents, deps) }
      );
      if (mainWindow) Menu.buildFromTemplate(template).popup({ window: mainWindow });
    });
  });
  // Downloads from web tabs (Save image as, Save link as, a clicked file): the Save dialog
  // starts in the Downloads folder with the page's own file name.
  webSession().on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename() || 'download') });
  });

  loadWebExtensions(); // restore any unpacked extensions into the web partition

  store = new Store(app.getPath('userData'));
  agent = new AgentManager({ store, encrypt: encryptSecret, decrypt: decryptSecret });
  // Screen control for programs in local terminals: off unless switched on in Settings.
  screenCtl = new ScreenControl({
    userData: app.getPath('userData'),
    appDir: __dirname,
    send,
    electron: { BrowserWindow, globalShortcut, nativeImage, screen, clipboard },
    // paste / copy put text on the clipboard for a moment: the history must not keep it
    clipHooks: { hold: () => clipHistory.hold(), release: () => clipHistory.release() },
    getMainWindow: () => mainWindow,
    preload: path.join(__dirname, 'preload.js'),
  });
  {
    const s = store.loadSettings();
    screenCtl.configure({
      enabled: s.screenControl === true,
      offLimits: s.screenOffLimits !== false,
      maxWidth: Number(s.screenMaxWidth) || 1280,
      showClicks: s.screenShowClicks !== false,
      stepMode: s.screenStepMode === true,
      readTabs: s.screenReadTabs !== false,
      writeTabs: s.screenWriteTabs !== false,
    });
  }
  aiReply = new AiReply({ store, encrypt: encryptSecret, decrypt: decryptSecret });

  // Restore a Google session from stored, encrypted credentials (no browser needed).
  try {
    const gs = store.loadSettings();
    const cid = decryptSecret(gs.googleClientId);
    const csec = decryptSecret(gs.googleClientSecret);
    const grt = decryptSecret(gs.googleRefreshToken);
    if (cid && grt) {
      googleMgr.configure(cid, csec);
      googleMgr.useRefreshToken(grt);
    }
  } catch (_) {
    /* ignore */
  }

  createWindow();

  // ssh:// link handling: register the OS handler if the user opted in, and once the
  // page has loaded, mark ready and flush any URL that launched us (cold start).
  if ((store.loadSettings() || {}).sshProtocolHandler) setSshProtocol(true);
  {
    const launchUrl = extractSshUrl(process.argv);
    if (launchUrl) deliverSshUrl(launchUrl); // queues until did-finish-load
  }
  mainWindow.webContents.once('did-finish-load', () => {
    mainReady = true;
    if (pendingSshUrl) {
      const t = pendingSshUrl;
      pendingSshUrl = null;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      send('ssh:open-url', t);
    }
  });

  // Mini-cockpit (PiP) — on by default; disable in Settings.
  if (((store.loadSettings() || {}).pipEnabled) !== false) createPipWindow();

  // ---- session profile IPC ----
  ipcMain.handle('store:load', () => store.load());
  ipcMain.handle('store:save', (_e, sessions) => store.save(sessions));
  // agentConfig (endpoint + key, encrypted) is main-only: the page never sees it, and a page
  // saving the settings it loaded at boot must not put an older copy back.
  const PRIVATE_SETTINGS = ['agentConfig', 'aiConfig'];
  const withoutPrivate = (s) => {
    const o = { ...(s || {}) };
    for (const k of PRIVATE_SETTINGS) delete o[k];
    return o;
  };
  ipcMain.handle('settings:load', () => withoutPrivate(store.loadSettings()));
  ipcMain.handle('settings:save', (_e, settings) => withoutPrivate(store.saveSettings(withoutPrivate(settings))));
  ipcMain.handle('keys:discover', () => SSHManager.discoverKeys());
  ipcMain.handle('app:openExternal', (_e, url) => {
    if (typeof url === 'string' && /^(https?|mailto):/i.test(url)) shell.openExternal(url);
  });
  ipcMain.handle('app:focus', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  // Register/unregister Cockpit as the ssh:// handler; returns whether it is now default.
  ipcMain.handle('app:setSshProtocol', (_e, on) => setSshProtocol(!!on));
  // Capture a region of the window as a PNG data URL (for the 3D Exposé thumbnails).
  ipcMain.handle('app:capturePage', async (_e, rect) => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    try {
      const img = rect
        ? await mainWindow.webContents.capturePage(rect)
        : await mainWindow.webContents.capturePage();
      return img.toDataURL();
    } catch (_) {
      return null;
    }
  });
  // Force the window to the foreground (a brief always-on-top pulse beats Windows'
  // focus-stealing prevention), used by the periodic reminder overlay.
  ipcMain.handle('app:toFront', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    mainWindow.moveTop();
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setAlwaysOnTop(false);
    }, 1500);
  });

  // ---- Mini-cockpit (PiP) IPC ----
  ipcMain.on('pip:update', (_e, data) => {
    if (pipWin && !pipWin.isDestroyed()) pipWin.webContents.send('pip:data', data);
  });
  ipcMain.handle('pip:setEnabled', (_e, on) => {
    store.saveSettings({ pipEnabled: !!on });
    if (on) createPipWindow();
    else destroyPipWindow();
    return { ok: true };
  });
  ipcMain.on('pip:focusMain', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  // ---- App windows in a tab (embed-host.js) ----
  ipcMain.handle('embed:open', (_e, o) => embedHost.open(o && o.tabId, { exe: o && o.exe, link: o && o.link }));
  ipcMain.on('embed:op', (_e, o) => o && embedHost.op(o.tabId, o.msg));
  ipcMain.on('embed:close', (_e, o) => o && embedHost.close(o.tabId));
  ipcMain.handle('embed:pickExe', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      title: 'The program to show in the tab',
      filters: process.platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : [],
    });
    return res.canceled || !res.filePaths.length ? { ok: false, canceled: true } : { ok: true, path: res.filePaths[0] };
  });

  // ---- Web extensions IPC ----
  ipcMain.handle('web:addExtension', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: 'Select an unpacked extension folder (containing manifest.json)',
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const dir = res.filePaths[0];
    try {
      const ext = await webSession().loadExtension(dir, { allowFileAccess: true });
      const s = store.loadSettings() || {};
      const list = Array.isArray(s.webExtensions) ? s.webExtensions.slice() : [];
      if (!list.includes(dir)) {
        list.push(dir);
        store.saveSettings({ webExtensions: list });
      }
      return { ok: true, name: ext.name, version: ext.version, path: dir };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('web:listExtensions', () => {
    try {
      return { ok: true, extensions: listWebExtensions() };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
  ipcMain.handle('web:clearExtensions', () => {
    store.saveSettings({ webExtensions: [] });
    return { ok: true }; // fully unloads on next restart
  });
  ipcMain.handle('app:openTerminal', async (_e, opts = {}) => {
    let dir = opts.cwd || os.homedir();
    if (opts.pick) {
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Choose folder for the local terminal',
        defaultPath: opts.cwd || os.homedir(),
        properties: ['openDirectory'],
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      dir = res.filePaths[0];
    }
    openExternalTerminal(dir);
    return { ok: true, dir };
  });
  ipcMain.handle('keys:browse', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Select SSH private key',
      defaultPath: path.join(require('os').homedir(), '.ssh'),
      properties: ['openFile', 'showHiddenFiles'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  // ---- SSH lifecycle IPC ----
  ipcMain.handle('ssh:connect', (_e, opts) => {
    const { tabId } = opts;
    ssh.connect(opts, {
      onData: (data) => send('ssh:data', { tabId, data }),
      onStatus: (line) => send('ssh:status', { tabId, line }),
      onError: (message) => send('ssh:error', { tabId, message }),
      onClose: (info) => send('ssh:close', { tabId, info }),
    });
    return { ok: true };
  });

  // ---- SFTP IPC ----
  ipcMain.handle('sftp:list', async (_e, { tabId, dir }) => {
    try {
      return { ok: true, ...(await ssh.sftpList(tabId, dir)) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  // How far a transfer is: at most ~8 messages a second, and always the last one (done = total).
  const sftpProgress = (tabId, dir, name, index, count, total) => {
    let last = 0;
    send('sftp:progress', { tabId, dir, name, index, count, done: 0, total: total || 0 });
    return (done, _chunk, size) => {
      const now = Date.now();
      if (now - last < 120 && done < size) return;
      last = now;
      send('sftp:progress', { tabId, dir, name, index, count, done, total: size });
    };
  };
  const fileSize = (p) => {
    try {
      return fs.statSync(p).size;
    } catch (_) {
      return 0;
    }
  };
  ipcMain.handle('sftp:download', async (_e, { tabId, remotePath, name }) => {
    try {
      const res = await dialog.showSaveDialog(mainWindow, { defaultPath: name });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      await ssh.sftpDownload(tabId, remotePath, res.filePath, sftpProgress(tabId, 'down', name || path.basename(remotePath), 0, 1, 0));
      return { ok: true, savedTo: res.filePath };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  // "Grab file" while a program holds the terminal: the bytes over SFTP instead (first hop).
  // ssh2 status 2 = no such file, 3 = permission denied.
  ipcMain.handle('sftp:readFile', async (_e, { tabId, remotePath, max }) => {
    try {
      if (typeof remotePath !== 'string' || !remotePath.startsWith('/')) return { ok: false, error: 'An absolute path is needed' };
      const cap = Math.min(Number(max) || 90000000, 90000000);
      const buf = await ssh.sftpReadFile(tabId, remotePath, cap);
      return { ok: true, b64: buf.toString('base64'), size: buf.length };
    } catch (err) {
      const code = err.code === 2 ? 'ENOENT' : err.code === 3 ? 'EACCES' : err.code || '';
      return { ok: false, code, size: err.size, error: err.message || String(err) };
    }
  });
  // Save a base64 blob captured in-band from a terminal ("Grab file from here").
  // Preview a PDF (a mail attachment) with Chromium's own viewer, in a window of its own:
  // room to read, zoom, print or save, movable to another screen, and nothing to do with the
  // main window's CSP or the mail sandbox. (Measured on Electron 31: the viewer shows even
  // without plugins: true - the flag stays as an explicit ask, in case a later default flips.)
  // The bytes go to a temp file; the window is sandboxed, with no preload, and shows nothing
  // but that one file. Links inside the PDF open as Cockpit web tabs. The file is deleted
  // when the window closes, and the folder on quit, for a crash's leftovers.
  // Centred over Cockpit, on the display Cockpit is on - left to itself Windows puts a new
  // window wherever it last put one, which on a multi-monitor desk is often another screen.
  function pdfPreviewBounds() {
    const ref = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
    const area = (ref ? screen.getDisplayMatching(ref) : screen.getPrimaryDisplay()).workArea;
    const width = Math.min(920, area.width - 40);
    const height = Math.min(1100, area.height - 60);
    const cx = ref ? ref.x + ref.width / 2 : area.x + area.width / 2;
    const cy = ref ? ref.y + ref.height / 2 : area.y + area.height / 2;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    return {
      width,
      height,
      x: Math.round(clamp(cx - width / 2, area.x, area.x + area.width - width)),
      y: Math.round(clamp(cy - height / 2, area.y, area.y + area.height - height)),
    };
  }
  ipcMain.handle('file:previewPdf', async (_e, { name, b64 }) => {
    try {
      const buf = Buffer.from(b64 || '', 'base64');
      if (buf.slice(0, 5).toString('latin1') !== '%PDF-') return { ok: false, error: 'not a PDF' };
      const base = String(name || 'preview').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\.pdf$/i, '').slice(0, 80) || 'preview';
      fs.mkdirSync(PDF_PREVIEW_DIR, { recursive: true });
      const file = path.join(PDF_PREVIEW_DIR, Date.now().toString(36) + '-' + base + '.pdf');
      fs.writeFileSync(file, buf);
      const win = new BrowserWindow({
        ...pdfPreviewBounds(),
        title: (name || 'PDF') + ' - preview',
        backgroundColor: '#525659',
        autoHideMenuBar: true,
        webPreferences: { plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      const toTab = (url) => {
        if (/^https?:\/\//i.test(url)) send('web:open-tab', { url, background: false });
        else if (/^mailto:/i.test(url)) shell.openExternal(url);
      };
      win.webContents.setWindowOpenHandler(({ url }) => {
        toTab(url);
        return { action: 'deny' };
      });
      win.webContents.on('will-navigate', (e, url) => {
        if (url.startsWith('file:')) return; // the viewer itself
        e.preventDefault();
        toTab(url);
      });
      win.on('closed', () => fs.rm(file, { force: true }, () => {}));
      await win.loadFile(file);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  // ---- agent replies (agent-manager.js; the key never leaves this process) ----
  const agentWrap = (fn) => async (_e, arg) => {
    try {
      return { ok: true, ...(await fn(arg || {})) };
    } catch (err) {
      return { ok: false, error: (err && err.message) || String(err) };
    }
  };
  ipcMain.handle('agent:getConfig', agentWrap(async () => ({ config: agent.publicConfig() })));
  ipcMain.handle('agent:setConfig', agentWrap(async (p) => ({ config: agent.setConfig(p) })));
  ipcMain.handle('agent:models', agentWrap(async () => agent.models()));
  ipcMain.handle('agent:start', agentWrap(async (p) => agent.start(p)));
  ipcMain.handle('agent:job', agentWrap(async ({ id }) => ({ job: await agent.job(id) })));
  // ---- fast AI replies (ai-reply.js): the text streams back as ai:delta events ----
  ipcMain.handle('ai:getConfig', agentWrap(async () => ({ config: aiReply.publicConfig() })));
  ipcMain.handle('ai:setConfig', agentWrap(async (p) => ({ config: aiReply.setConfig(p) })));
  ipcMain.handle('ai:test', agentWrap(async () => aiReply.test()));
  ipcMain.handle(
    'ai:draft',
    agentWrap(async ({ reqId, input }) => aiReply.draft(String(reqId || ''), input || {}, (text) => send('ai:delta', { reqId, text })))
  );
  ipcMain.handle(
    'ai:task',
    agentWrap(async ({ reqId, kind, input }) =>
      aiReply.task(String(reqId || ''), String(kind || ''), input || {}, (text) => send('ai:delta', { reqId, text }))
    )
  );
  ipcMain.handle('ai:cancel', (_e, { reqId } = {}) => ({ ok: aiReply.cancel(String(reqId || '')) }));
  // ---- clipboard history ----
  ipcMain.handle('clip:config', (_e, { on, clearSecrets } = {}) => {
    clipHistory.clearSecrets = clearSecrets !== false;
    if (on) clipHistory.start();
    else {
      clipHistory.stop();
      clipHistory.clear(); // off means nothing is kept, not just not shown
    }
    return { ok: true };
  });
  ipcMain.handle('clip:list', () => ({ ok: true, entries: clipHistory.list() }));
  ipcMain.handle('clip:use', (_e, { id }) => ({ ok: true, text: clipHistory.use(id) }));
  ipcMain.handle('clip:remove', (_e, { id }) => {
    clipHistory.remove(id);
    return { ok: true };
  });
  ipcMain.handle('clip:clear', () => {
    clipHistory.clear();
    return { ok: true };
  });
  ipcMain.handle('file:saveBase64', async (_e, { name, b64 }) => {
    try {
      const res = await dialog.showSaveDialog(mainWindow, { defaultPath: name || 'download' });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      const buf = Buffer.from(b64 || '', 'base64');
      fs.writeFileSync(res.filePath, buf);
      return { ok: true, savedTo: res.filePath, bytes: buf.length };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  // Pick one file and hand it back as base64, for the in-band send: it goes through
  // the terminal itself, so it lands in the shell you are actually in - the last hop -
  // rather than on the host SFTP is attached to. Capped, because every byte is typed.
  ipcMain.handle('file:pickBase64', async (_e, { maxBytes }) => {
    try {
      const res = await dialog.showOpenDialog(mainWindow, { properties: ['openFile'] });
      if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, canceled: true };
      const p = res.filePaths[0];
      const size = fs.statSync(p).size;
      const cap = Number(maxBytes) || 1024 * 1024;
      if (size > cap) return { ok: false, tooBig: true, size, cap, name: path.basename(p) };
      return { ok: true, name: path.basename(p), size, b64: fs.readFileSync(p).toString('base64') };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('sftp:upload', async (_e, { tabId, dir }) => {
    try {
      const res = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile', 'multiSelections'],
      });
      if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
      const uploaded = [];
      for (const [i, local] of res.filePaths.entries()) {
        const base = path.basename(local);
        const remote = (dir.endsWith('/') ? dir : dir + '/') + base;
        await ssh.sftpUpload(tabId, local, remote, sftpProgress(tabId, 'up', base, i, res.filePaths.length, fileSize(local)));
        uploaded.push(base);
      }
      return { ok: true, uploaded };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('sftp:uploadPaths', async (_e, { tabId, dir, paths }) => {
    try {
      const uploaded = [];
      const list = paths || [];
      for (const [i, local] of list.entries()) {
        const base = path.basename(local);
        const remote = (dir.endsWith('/') ? dir : dir + '/') + base;
        await ssh.sftpUpload(tabId, local, remote, sftpProgress(tabId, 'up', base, i, list.length, fileSize(local)));
        uploaded.push(base);
      }
      return { ok: true, uploaded };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  // A file dropped on a terminal whose shell is on ANOTHER host than the connection's (ssh in
  // ssh, sudo): who the first hop is, and the base64 pump for the in-band receiver.
  ipcMain.handle('ssh:firstHop', async (_e, { tabId }) => ssh.firstHop(tabId));
  const inbandStreams = new Map(); // tabId -> { stopped }
  ipcMain.handle('ssh:streamIn', async (_e, { tabId, path: local, size, index, count }) => {
    if (inbandStreams.has(tabId)) return { ok: false, error: 'Another file is still being sent to this terminal' };
    const job = { stopped: false };
    inbandStreams.set(tabId, job);
    try {
      const base = path.basename(String(local || ''));
      const r = await ssh.streamBase64(tabId, String(local || ''), size, sftpProgress(tabId, 'up', base, index || 0, count || 1, size || 0), () => job.stopped);
      return { ok: true, ...r };
    } catch (err) {
      return { ok: false, canceled: job.stopped, error: err.message || String(err) };
    } finally {
      inbandStreams.delete(tabId);
    }
  });
  ipcMain.on('ssh:streamStop', (_e, { tabId }) => {
    const j = inbandStreams.get(tabId);
    if (j) j.stopped = true;
  });
  ipcMain.handle('sftp:delete', async (_e, { tabId, path: p, isDir }) => {
    try {
      await ssh.sftpDelete(tabId, p, isDir);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  ipcMain.on('ssh:write', (_e, { tabId, data }) => ssh.write(tabId, data));
  ipcMain.on('ssh:resize', (_e, { tabId, cols, rows }) => ssh.resize(tabId, cols, rows));
  ipcMain.on('ssh:disconnect', (_e, { tabId }) => ssh.disconnect(tabId));

  // ---- Port forwarding (SSH tunnels) ----
  ssh.onTunnelUpdate = (t) => send('tunnel:update', t);
  ipcMain.handle('tunnel:list', (_e, { tabId }) => {
    try {
      return { ok: true, tunnels: ssh.listTunnels(tabId) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('tunnel:start', (_e, spec) => {
    try {
      return { ok: true, tunnel: ssh.startTunnel(spec) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('tunnel:stop', (_e, { id }) => {
    try {
      return { ok: ssh.stopTunnel(id) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  // ---- Host vitals (load/mem/disk sparklines) ----
  ssh.onVitals = (tabId, v) => send('vitals:sample', { tabId, v });
  ipcMain.on('vitals:start', (_e, { tabId, intervalMs }) => ssh.startVitals(tabId, intervalMs));
  ipcMain.on('vitals:stop', (_e, { tabId }) => ssh.stopVitals(tabId));

  // ---- Slack IPC ----
  ipcMain.handle('slack:saveTokens', (_e, { botToken, appToken }) => {
    store.saveSettings({
      slackBotToken: encryptSecret(botToken),
      slackAppToken: encryptSecret(appToken),
    });
    return { ok: true };
  });
  ipcMain.handle('slack:loadTokens', () => {
    const s = store.loadSettings();
    return {
      botToken: decryptSecret(s.slackBotToken),
      appToken: decryptSecret(s.slackAppToken),
    };
  });
  ipcMain.handle('slack:connect', async (_e, { botToken, appToken }) => {
    try {
      const info = await slack.connect(botToken, appToken, {
        onMessage: (m) => send('slack:message', m),
        onStatus: (line) => send('slack:status', { line }),
      });
      return { ok: true, info };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:channels', async () => {
    try {
      return { ok: true, channels: await slack.listChannels() };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  // --- WhatsApp (Baileys, QR login) ---
  function ensureWhatsApp() {
    if (!whatsapp) {
      whatsapp = new WhatsAppManager(path.join(app.getPath('userData'), 'whatsapp-auth'));
    }
    return whatsapp;
  }
  ipcMain.handle('whatsapp:connect', async () => {
    try {
      await ensureWhatsApp().connect({
        onMessage: (m) => send('whatsapp:message', m),
        onStatus: (s) => send('whatsapp:status', s),
        onQr: (dataUrl) => send('whatsapp:qr', { dataUrl }),
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('whatsapp:status', () => {
    return { ok: true, ...(whatsapp ? whatsapp.status() : { connected: false, me: null }) };
  });
  ipcMain.handle('whatsapp:send', async (_e, { jid, text }) => {
    try {
      if (!whatsapp) throw new Error('WhatsApp not connected');
      return await whatsapp.send(jid, text);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('whatsapp:logout', async () => {
    try {
      if (whatsapp) await whatsapp.logout();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });

  // --- Black Box (local event timeline) ---
  let blackbox = null;
  const bb = () => {
    if (!blackbox) blackbox = new BlackBoxStore(path.join(app.getPath('userData'), 'blackbox.jsonl'));
    return blackbox;
  };
  ipcMain.handle('blackbox:log', (_e, events) => bb().append(events));
  ipcMain.handle('blackbox:query', (_e, range) => ({ ok: true, events: bb().query(range || {}) }));
  ipcMain.handle('blackbox:clear', () => bb().clear());
  ipcMain.handle('blackbox:stats', () => ({ ok: true, ...bb().stats() }));
  ipcMain.handle('blackbox:trim', (_e, days) => bb().trim(days));

  // --- Project accounting (time tracking) ---
  let projects = null;
  const pj = () => {
    if (!projects) projects = new ProjectStore(path.join(app.getPath('userData'), 'projects.json'));
    return projects;
  };
  ipcMain.handle('project:getState', () => ({ ok: true, ...pj().getState() }));
  ipcMain.handle('project:add', (_e, { name, color }) => ({ ok: true, project: pj().addProject(name, color) }));
  ipcMain.handle('project:rename', (_e, { id, name }) => pj().rename(id, name));
  ipcMain.handle('project:setColor', (_e, { id, color }) => pj().setColor(id, color));
  ipcMain.handle('project:setCurrent', (_e, { id }) => pj().setCurrent(id));
  ipcMain.handle('project:setRunning', (_e, { on }) => pj().setRunning(on));
  ipcMain.handle('project:startSegment', (_e, { projectId, start }) => pj().startSegment(projectId, start));
  ipcMain.handle('project:touchSegment', (_e, { end }) => pj().touchSegment(end));
  ipcMain.handle('project:stopSegment', (_e, { end }) => pj().stopSegment(end));
  ipcMain.handle('project:reassign', (_e, { start, end, toId }) => pj().reassign(start, end, toId));
  ipcMain.handle('project:reassignRecent', (_e, { fromId, toId, seconds }) => pj().reassignRecent(fromId, toId, seconds));
  ipcMain.handle('project:setSegments', (_e, { segments }) => pj().setSegments(segments));
  ipcMain.handle('project:addSegment', (_e, { projectId, start, end, note }) => pj().addSegment(projectId, start, end, note));
  ipcMain.handle('project:updateSegment', (_e, { id, patch }) => pj().updateSegment(id, patch));
  ipcMain.handle('project:deleteSegment', (_e, { id }) => pj().deleteSegment(id));
  ipcMain.handle('project:deleteProject', (_e, { id, reassignToId }) => pj().deleteProject(id, reassignToId));

  // --- App-usage accounting: attribute time spent in outside apps to the running project.
  // Opt-in; local only; app names only (titles are not stored). Idle time is excluded.
  const APPTRACK_IDLE_SEC = 90;
  let appTrackDetailed = false; // when on, keep a "app › context" bucket from the window title
  // Turn { app:"chrome", title:"Gmail - Google Chrome" } into "chrome › Gmail". The active
  // tab / open file is the first title segment (before " - "); we strip a leading unread
  // counter like "(3) " and cap the length. Falls back to the bare app name when there's no
  // usable title (e.g. macOS, which never sends one).
  const detailedBucket = (appName, title) => {
    if (!title) return appName;
    let ctx = String(title).split(' - ')[0].trim(); // Chrome/VS Code separate with " - "
    ctx = ctx.replace(/^\(\d+\)\s*/, ''); // drop a leading unread counter like "(3) "
    // Collapse live countdowns / timers so "Meeting in 28m", "… in 26m", "… in 17m" don't
    // each become their own bucket (Cockpit puts an upcoming-meeting countdown in its title).
    ctx = ctx.replace(/\bin\s+\d+\s*(?:h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b.*$/i, '');
    ctx = ctx.replace(/\s*[.…]+\s*$/, '').trim(); // drop trailing ellipsis left behind
    if (ctx.length > 40) ctx = ctx.slice(0, 40).trim();
    if (!ctx || ctx.toLowerCase() === appName.toLowerCase()) return appName;
    return appName + ' › ' + ctx;
  };
  const asStore = () => {
    if (!appStore) appStore = new AppStore(path.join(app.getPath('userData'), 'app-activity.json'));
    return appStore;
  };
  const localDayStr = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  appTracker.onSample = ({ app: appName, title }) => {
    // "Idle" is the System Idle Process (PID 0) - reported when there's no foreground
    // window (locked screen / nothing focused); never attribute that.
    if (!appName || appName === 'Idle') return;
    const bucket = appTrackDetailed ? detailedBucket(appName, title) : appName;
    const st = pj().getState();
    // Only count while a project is actively being timed and you're not idle.
    if (!st.running || !st.currentProjectId) return send('apptrack:sample', { app: bucket, tracked: false });
    let idle = 0;
    try {
      idle = powerMonitor.getSystemIdleTime();
    } catch (_) {
      /* not available */
    }
    if (idle >= APPTRACK_IDLE_SEC) return send('apptrack:sample', { app: bucket, tracked: false, idle: true });
    asStore().bump(localDayStr(Date.now()), st.currentProjectId, bucket, appTracker.intervalSec);
    send('apptrack:sample', { app: bucket, tracked: true });
  };
  ipcMain.handle('apptrack:setEnabled', (_e, { on, intervalSec, detailed }) => {
    if (typeof detailed === 'boolean') appTrackDetailed = detailed;
    if (intervalSec) appTracker.setInterval(intervalSec);
    if (on) appTracker.start(intervalSec);
    else appTracker.stop();
    return { ok: true, supported: appTracker.supported };
  });
  ipcMain.handle('apptrack:getState', () => {
    asStore().prune();
    return { ok: true, supported: appTracker.supported, ...asStore().getState() };
  });
  ipcMain.handle('apptrack:clear', () => asStore().clear());
  ipcMain.handle('apptrack:remove', (_e, { app, days }) => asStore().removeApp(app, days));

  // --- code-server (local VS Code in a tab) ---
  ipcMain.handle('code:open', async (_e, opts) => {
    return codeServer.start(opts || {}, (line) => send('code:log', { line }));
  });
  ipcMain.handle('code:stop', () => {
    codeServer.stop();
    return { ok: true };
  });
  ipcMain.handle('code:status', () => ({ ok: true, ...codeServer.status() }));
  ipcMain.handle('code:pickFolder', async () => {
    const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
    return { ok: !r.canceled, folder: r.canceled ? null : r.filePaths[0] };
  });

  // --- Local terminal (node-pty) ---
  ipcMain.handle('pty:spawn', (_e, opts) => {
    const o = { ...(opts || {}) };
    delete o.env; // the page never sets a shell's environment; screen control's comes from here
    const env = screenCtl && screenCtl.envFor(o.tabId);
    if (env) o.env = env;
    return localPty.spawn(o.tabId, o);
  });
  ipcMain.on('pty:write', (_e, { tabId, data }) => localPty.write(tabId, data));
  ipcMain.on('pty:resize', (_e, { tabId, cols, rows }) => localPty.resize(tabId, cols, rows));
  ipcMain.on('pty:kill', (_e, { tabId }) => {
    if (screenCtl) screenCtl.tabGone(tabId);
    localPty.kill(tabId);
  });
  // --- Screen control (screen-control.js) ---
  ipcMain.handle('screen:status', () => (screenCtl ? screenCtl.status() : { supported: false }));
  ipcMain.handle('screen:configure', (_e, o) => (screenCtl ? screenCtl.configure(o || {}) : { supported: false }));
  ipcMain.on('screen:answer', (_e, { askId, choice, step }) => screenCtl && screenCtl.answer(askId, choice, { step: typeof step === 'boolean' ? step : undefined }));
  ipcMain.on('screen:stepAnswer', (_e, { id, choice }) => screenCtl && screenCtl.stepAnswer(id, choice));
  ipcMain.on('screen:stepMode', (_e, { on }) => screenCtl && screenCtl.setStepMode(!!on));
  ipcMain.on('screen:pageAnswer', (e, { reqId, result }) => {
    // only the main window holds the terminal tabs
    if (screenCtl && mainWindow && !mainWindow.isDestroyed() && e.sender === mainWindow.webContents) screenCtl.pageAnswer(reqId, result);
  });
  ipcMain.on('screen:stop', () => screenCtl && screenCtl.stop('the Stop button'));
  ipcMain.handle('screen:recipes', () => (screenCtl ? screenCtl.recipesList() : []));
  ipcMain.handle('screen:recipeDelete', (_e, { name }) => (screenCtl ? screenCtl.recipeDelete(name) : false));
  ipcMain.on('screen:revoke', (_e, { tabId }) => screenCtl && screenCtl.revoke(tabId));
  ipcMain.on('screen:title', (_e, { tabId, title }) => screenCtl && screenCtl.setTitle(tabId, title));
  ipcMain.handle('slack:history', async (_e, { channel }) => {
    try {
      return { ok: true, messages: await slack.history(channel) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:send', async (_e, { channel, text, threadTs }) => {
    try {
      const ts = await slack.send(channel, text, threadTs);
      return { ok: true, ts };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:replies', async (_e, { channel, ts }) => {
    try {
      return { ok: true, messages: await slack.replies(channel, ts) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:presence', async (_e, { user }) => {
    try {
      return { ok: true, presence: await slack.getPresence(user) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:image', async (_e, { url }) => {
    try {
      return { ok: true, dataUrl: await slack.fetchImageDataUrl(url) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('slack:disconnect', () => {
    slack.disconnect();
    return { ok: true };
  });

  // ---- Google (Gmail + Calendar) IPC ----
  ipcMain.handle('google:loadConfig', () => {
    const s = store.loadSettings();
    return {
      clientId: decryptSecret(s.googleClientId),
      clientSecret: decryptSecret(s.googleClientSecret),
      connected: googleMgr.connected,
    };
  });
  ipcMain.handle('google:connect', async (_e, { clientId, clientSecret }) => {
    try {
      googleMgr.configure(clientId, clientSecret);
      const r = await googleMgr.authenticate((u) => shell.openExternal(u));
      const patch = {
        googleClientId: encryptSecret(clientId),
        googleClientSecret: encryptSecret(clientSecret),
      };
      if (r.refreshToken) patch.googleRefreshToken = encryptSecret(r.refreshToken);
      store.saveSettings(patch);
      return { ok: true, email: r.email };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:status', async () => {
    try {
      return { ok: true, ...(await googleMgr.status()) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:recentMail', async (_e, o) => {
    try {
      return { ok: true, messages: await googleMgr.recentMail(15, o && o.q) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:messageBody', async (_e, { id }) => {
    try {
      return { ok: true, ...(await googleMgr.messageBody(id)) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:trashMessage', async (_e, { id }) => {
    try {
      await googleMgr.trashMessage(id);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:attachment', async (_e, { messageId, attachmentId, mimeType }) => {
    try {
      return { ok: true, dataUrl: await googleMgr.attachment(messageId, attachmentId, mimeType) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:addLabel', async (_e, { id, name }) => {
    try {
      await googleMgr.addLabel(id, name);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:upcomingEvents', async () => {
    try {
      return { ok: true, events: await googleMgr.upcomingEvents() };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('google:disconnect', () => {
    googleMgr.forgetContacts(); // "disconnect" also forgets who you mail
    googleMgr.disconnect();
    store.saveSettings({ googleRefreshToken: '' });
    return { ok: true };
  });

  // --- Mail tab ---------------------------------------------------------------
  // Every handler has the same shape: `{ ok: true, ...result }` or `{ ok: false, error }`.
  const mailCall = (fn) => async (_e, arg) => {
    try {
      if (!googleMgr.connected) return { ok: false, error: 'Google is not connected' };
      return { ok: true, ...(await fn(arg || {})) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  };
  ipcMain.handle('mail:listThreads', mailCall((o) => googleMgr.listThreads(o)));
  ipcMain.handle('mail:getThread', mailCall(({ id }) => googleMgr.getThread(id)));
  ipcMain.handle(
    'mail:modifyThread',
    mailCall(async ({ id, add, remove }) => ({ done: await googleMgr.modifyThread(id, add, remove) }))
  );
  ipcMain.handle('mail:trashThread', mailCall(async ({ id }) => ({ done: await googleMgr.trashThread(id) })));
  ipcMain.handle('mail:untrashThread', mailCall(async ({ id }) => ({ done: await googleMgr.untrashThread(id) })));
  ipcMain.handle('mail:listLabels', mailCall(async () => ({ labels: await googleMgr.listLabels() })));
  ipcMain.handle('mail:unreadCount', mailCall((o) => googleMgr.unreadCount(o)));
  ipcMain.handle('mail:canSend', mailCall(async () => ({ canSend: await googleMgr.canSend() })));
  ipcMain.handle('mail:sendAs', mailCall(async () => ({ list: await googleMgr.listSendAs() })));
  ipcMain.handle('mail:threadOf', mailCall(async ({ id }) => ({ threadId: await googleMgr.threadIdOf(id) })));
  // With delayMs the message is held here and can be taken back (mail:cancelSend) until it
  // goes; the outcome arrives as a mail:sendResult event either way.
  ipcMain.handle(
    'mail:send',
    mailCall(async (o) => {
      const { delayMs, ...msg } = o;
      if (!(Number(delayMs) > 0)) return googleMgr.send(msg);
      return googleMgr.sendLater(msg, delayMs, (r) => send('mail:sendResult', r));
    })
  );
  ipcMain.handle('mail:getDraft', mailCall((o) => googleMgr.getDraft(o)));
  ipcMain.handle('mail:saveDraft', mailCall((o) => googleMgr.saveDraft(o)));
  // by draft id, or by the id of the message a thread shows for it
  ipcMain.handle(
    'mail:deleteDraft',
    mailCall(async ({ id, messageId }) => {
      const draftId = id || (messageId ? await googleMgr.draftIdOf(messageId) : null);
      if (!draftId) throw new Error('that draft is gone - it was sent or deleted');
      return { done: await googleMgr.deleteDraft(draftId) };
    })
  );
  ipcMain.handle('mail:trashMessage', mailCall(async ({ id }) => ({ done: await googleMgr.trashMessage(id) })));
  ipcMain.handle('mail:untrashMessage', mailCall(async ({ id, addInbox }) => ({ done: await googleMgr.untrashMessage(id, !!addInbox) })));
  ipcMain.handle('mail:cancelSend', (_e, { id }) => ({ ok: googleMgr.cancelPending(id) }));
  ipcMain.handle('mail:sendNow', async (_e, { id }) => {
    const r = await googleMgr.sendPendingNow(id);
    return r || { ok: false, error: 'already sent' };
  });
  ipcMain.handle(
    'mail:contacts',
    mailCall((o) => googleMgr.contacts(o, (list) => send('mail:contacts', { contacts: list })))
  );
  ipcMain.handle('mail:inviteInfo', mailCall((o) => googleMgr.inviteInfo(o)));
  ipcMain.handle('mail:inviteRespond', mailCall((o) => googleMgr.inviteRespond(o)));
  ipcMain.handle('mail:inviteImport', mailCall((o) => googleMgr.inviteImport(o)));
  ipcMain.handle('mail:inviteRemove', mailCall((o) => googleMgr.inviteRemove(o)));
  // The Calendar tab (renderer/calendar.js): the primary calendar, a week at a time.
  ipcMain.handle('cal:meta', mailCall(() => googleMgr.calendarMeta()));
  ipcMain.handle('cal:events', mailCall((o) => googleMgr.calendarEvents(o)));
  ipcMain.handle('cal:create', mailCall((o) => googleMgr.calendarCreate(o)));
  ipcMain.handle('cal:update', mailCall((o) => googleMgr.calendarUpdate(o)));
  ipcMain.handle('cal:delete', mailCall((o) => googleMgr.calendarDelete(o)));
  ipcMain.handle('cal:undelete', mailCall((o) => googleMgr.calendarUndelete(o)));
  ipcMain.handle('cal:respond', mailCall((o) => googleMgr.inviteRespond(o)));
  // Where a tracking link really goes - followed hop by hop, public hosts only, never opened.
  ipcMain.handle('mail:resolveUrl', async (_e, { url }) => {
    try {
      return { ok: true, ...(await mailUtil.resolveRedirects(url)) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle(
    'mail:fetchImage',
    mailCall(async ({ url }) => ({ dataUrl: await mailUtil.fetchImageDataUrl(url) }))
  );
  ipcMain.handle('slack:forgetTokens', () => {
    slack.disconnect();
    store.saveSettings({ slackBotToken: '', slackAppToken: '' });
    return { ok: true };
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  ssh.disconnectAll();
  slack.disconnect();
  if (process.platform !== 'darwin') app.quit();
});

// Undo send holds mail in this process. Quitting is not an undo: send what is waiting,
// then quit for real (the flag stops this handler from holding the quit twice).
let mailFlushed = false;
app.on('before-quit', (e) => {
  if (mailFlushed || !googleMgr || !googleMgr.pending || !googleMgr.pending.size) return;
  e.preventDefault();
  mailFlushed = true;
  const cap = new Promise((r) => setTimeout(r, 15000)); // never hang the quit on a dead network
  Promise.race([googleMgr.flushPending(), cap]).finally(() => app.quit());
});
app.on('before-quit', () => {
  clipHistory.stop();
  try {
    fs.rmSync(PDF_PREVIEW_DIR, { recursive: true, force: true }); // previews never outlive the app
  } catch (_) {
    /* a viewer still holding a file; the next quit gets it */
  }
  ssh.disconnectAll();
  slack.disconnect();
  if (whatsapp) whatsapp.disconnect();
  localPty.disposeAll();
  if (screenCtl) screenCtl.dispose();
  embedHost.closeAll();
  codeServer.stop();
  appTracker.stop();
  if (appStore) appStore.flush();
});
