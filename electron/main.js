'use strict';

/*
 * GenomaMap launcher — Electron main process.
 *
 * Responsibilities:
 *   - animated 480x280 splash window (renderer/splash.html) for ~1.5 s, then
 *     the launcher fades in (hidden until the splash animation is over);
 *   - borderless 1200x670 topmost window that loads renderer/index.html;
 *   - watch launcher_state.json (100 ms) and forward changes to the renderer;
 *   - watch launcher_preview.png (150 ms) and forward it as a data URL;
 *   - forward renderer commands to the Python host via TCP (state.ipc_port)
 *     with an atomic launcher_cmd.json fallback (same protocol as Tk);
 *   - Steam login in its own persistent session (persist:genoma-steam):
 *     opens the OAuth page, watches the genoma.sid cookie and forwards it to
 *     the Python host via the set_cookie command;
 *   - quit when the host stops refreshing the state file (stale guard);
 *   - single instance lock.
 *
 * CLI: electron.exe . --state <json> --cmd <json> --preview <png>
 *                      [--splash <html>] [--log <txt>]
 */

const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('fs');
const net = require('net');
const path = require('path');

// --------------------------------------------------------------------- config
const WINDOW_WIDTH = 1200;
const WINDOW_HEIGHT = 670;
const WINDOW_BACKGROUND = '#0b0714';
const WINDOW_TITLE = 'GenomaMap';
const STATE_POLL_MS = 100;
const PREVIEW_POLL_MS = 150;
const STALE_POLL_MS = 500;
const STALE_AFTER_MS = 4000;
const STALE_START_DELAY_MS = 600;
const TOPMOST_MS = 1000;
const TCP_TIMEOUT_MS = 450;
const RENDERER_INDEX = path.join(__dirname, 'renderer', 'index.html');
const RENDERER_SPLASH = path.join(__dirname, 'renderer', 'splash.html');

// Splash: small transparent always-on-top window, shown for the animation,
// then the launcher fades in. The splash page is owned by the renderer agent.
const SPLASH_WIDTH = 480;
const SPLASH_HEIGHT = 280;
const SPLASH_ANIMATION_MS = 1500;
const SPLASH_FILE_POLL_MS = 150;
const SPLASH_FILE_WAIT_MS = 5000; // if splash.html never appears, start anyway
const SPLASH_FADE_OUT_MS = 140;
const LAUNCHER_FADE_IN_MS = 220;

// Steam login: independent persistent session so we do not touch the user's
// installed browser profile.
const STEAM_LOGIN_URL = 'https://www.genoma-evrima.ru/auth/steam';
const STEAM_PARTITION = 'persist:genoma-steam';
const STEAM_COOKIE_URL = 'https://www.genoma-evrima.ru';
const STEAM_COOKIE_NAME = 'genoma.sid';
const STEAM_LOGIN_WIDTH = 520;
const STEAM_LOGIN_HEIGHT = 760;
const STEAM_LOGIN_POLL_MS = 1000;

// --------------------------------------------------------------- arg parsing
function parseArgs(argv) {
  const parsed = { state: null, cmd: null, preview: null, log: null, splash: null };
  const known = {
    '--state': 'state',
    '--cmd': 'cmd',
    '--preview': 'preview',
    '--log': 'log',
    '--splash': 'splash'
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || '');
    const eq = token.indexOf('=');
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    const key = known[flag];
    if (!key) continue;
    let value = eq >= 0 ? token.slice(eq + 1) : '';
    if (eq < 0) {
      if (i + 1 >= argv.length) continue;
      const next = String(argv[i + 1] || '');
      if (next.startsWith('--')) continue;
      value = next;
      i += 1;
    }
    if (value) parsed[key] = path.resolve(value);
  }
  return parsed;
}

// When packaged the executable lives in <root>/launcher/, in development the
// app lives in <root>/electron/ — defaults stay in <root> like the Python host.
const APP_BASE = app.isPackaged ? path.dirname(process.execPath) : __dirname;
const PROJECT_BASE = path.resolve(APP_BASE, '..');
const cli = parseArgs(process.argv);
const NO_SPLASH = process.argv.includes('--no-splash');

const statePath = cli.state || path.join(PROJECT_BASE, 'launcher_state.json');
const cmdPath = cli.cmd || path.join(PROJECT_BASE, 'launcher_cmd.json');
const previewPath = cli.preview || path.join(PROJECT_BASE, 'launcher_preview.png');
const splashPath = cli.splash || RENDERER_SPLASH;
const logPath = cli.log || null;

// -------------------------------------------------------------------- logging
function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch (err) {
    return String(value);
  }
}

function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts
    .map((part) => (typeof part === 'string' ? part : safeJson(part)))
    .join(' ')}`;
  if (logPath) {
    try {
      fs.appendFileSync(logPath, line + '\n', 'utf8');
    } catch (err) {
      /* logging must never break the launcher */
    }
  }
  // Visible when the app is started from a terminal; harmless otherwise.
  console.log(line);
}

// ---------------------------------------------------------------- app state
let win = null;
let usingFallbackPage = false;
let rendererReloads = 0;

let lastState = null;
let lastStateKey = null;
let lastPreviewValue = null; // data URL or null
let lastPreviewSig = null; // "<mtimeMs>:<size>" or null

let stateTimer = null;
let previewTimer = null;
let staleTimer = null;
let topmostTimer = null;
let staleGuardArmedAt = 0;
let staleReported = false;
let shuttingDown = false;

// splash / launcher reveal state
let splashWin = null;
let splashReady = false;
let splashFinished = false;
let splashSkipped = false;
let splashWaitStartedAt = 0;
let splashShownAt = 0;
let splashFileTimer = null;
let splashAnimTimer = null;
let splashSafetyTimer = null;
let launcherReady = false;
let launcherShown = false;
let launcherPendingShow = false;
let launcherFadeTimer = null;

// steam login state
let steamLoginWin = null;
let steamLoginPromise = null;
let steamLoginCancel = null;
let steamLoginPoll = null;

// ---------------------------------------------------------------- json utils
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

function readStateFile() {
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data;
  } catch (err) {
    return null;
  }
}

function validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function isCompletePng(buffer) {
  if (!buffer || buffer.length < 128) return false;
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) return false;
  const tail = buffer.toString('latin1', Math.max(0, buffer.length - 64));
  return tail.indexOf('IEND') !== -1;
}

// ---------------------------------------------------------------- renderer IO
function sendToRenderer(channel, payload) {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed()) return;
  try {
    contents.send(channel, payload);
  } catch (err) {
    log('send failed', channel, err && err.message ? err.message : String(err));
  }
}

function refreshState(force) {
  const state = readStateFile();
  if (!state) return; // keep the last good state; the stale guard handles a dead host
  const key = stableStringify(state);
  if (!force && key === lastStateKey) return;
  lastStateKey = key;
  lastState = state;
  sendToRenderer('state', state);
  log('state -> renderer', state.version || '?', state.map_status || '');
}

function refreshPreview(force) {
  let stat = null;
  try {
    stat = fs.statSync(previewPath);
  } catch (err) {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    if (force || lastPreviewSig !== null || lastPreviewValue !== null) {
      lastPreviewSig = null;
      lastPreviewValue = null;
      sendToRenderer('preview', null);
      log('preview -> renderer: none');
    }
    return;
  }
  const signature = `${stat.mtimeMs}:${stat.size}`;
  if (!force && signature === lastPreviewSig) return;
  let buffer = null;
  try {
    buffer = fs.readFileSync(previewPath);
  } catch (err) {
    return; // transient read error, retry on the next tick
  }
  if (!isCompletePng(buffer)) return; // half-written PNG, retry on the next tick
  lastPreviewSig = signature;
  const dataUrl = 'data:image/png;base64,' + buffer.toString('base64');
  if (!force && dataUrl === lastPreviewValue) return;
  lastPreviewValue = dataUrl;
  sendToRenderer('preview', dataUrl);
  log('preview -> renderer', buffer.length, 'bytes');
}

// ------------------------------------------------------------------ commands
function sendViaTcp(port, payload) {
  return new Promise((resolve) => {
    let settled = false;
    let writeOk = false;
    let sock = null;
    let timer = null;

    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (sock) sock.destroy();
      } catch (err) {
        /* ignore */
      }
      resolve(ok);
    };

    timer = setTimeout(() => finish(false), TCP_TIMEOUT_MS);
    try {
      sock = net.connect({ host: '127.0.0.1', port });
    } catch (err) {
      finish(false);
      return;
    }
    sock.once('error', () => finish(false));
    sock.once('close', () => finish(writeOk));
    sock.once('connect', () => {
      const line = JSON.stringify(payload) + '\n';
      sock.write(line, 'utf8', (err) => {
        if (err) {
          finish(false);
          return;
        }
        writeOk = true;
        try {
          sock.end();
        } catch (closeErr) {
          finish(false);
        }
      });
    });
  });
}

function writeCmdFile(payload) {
  const tmp = cmdPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmp, cmdPath); // atomic replace, the host polls this file
}

async function deliverCommand(payload) {
  if (!lastState) refreshState(false);
  const port = validPort(lastState && lastState.ipc_port);
  if (port) {
    const ok = await sendViaTcp(port, payload);
    if (ok) {
      log('cmd via tcp', payload.cmd);
      return { ok: true, transport: 'tcp' };
    }
    log('cmd tcp failed, falling back to file', payload.cmd);
  }
  try {
    writeCmdFile(payload);
    log('cmd via file', payload.cmd);
    return { ok: true, transport: 'file' };
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    log('cmd file failed', payload.cmd, message);
    return { ok: false, error: message };
  }
}

function normalizeCommand(cmd) {
  return typeof cmd === 'string' ? cmd.trim() : '';
}

function normalizeArgs(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  return {};
}

// -------------------------------------------------------------------- window
function fallbackPageUrl() {
  const html = [
    '<!doctype html><meta charset="utf-8"><title>GenomaMap</title>',
    '<style>',
    'html,body{margin:0;height:100%;background:#0b0714;color:#e9e4ff;font-family:"Segoe UI",sans-serif;overflow:hidden}',
    'body{display:flex;align-items:center;justify-content:center;-webkit-app-region:drag;user-select:none}',
    '.card{text-align:center;-webkit-app-region:no-drag}',
    'h1{margin:0 0 10px;font-size:30px;letter-spacing:.18em;text-transform:uppercase;color:#c9a6ff;text-shadow:0 0 20px rgba(160,90,255,.65)}',
    'p{margin:4px 0;color:#8e86a8;font-size:13px}',
    'button{margin-top:20px;padding:10px 24px;border-radius:10px;border:1px solid #5c3d8f;background:#241735;color:#e9e4ff;font:600 13px "Segoe UI";cursor:pointer}',
    '</style>',
    '<div class="card"><h1>GenomaMap</h1>',
    '<p>renderer/index.html не найден</p><p id="st">ожидание состояния…</p>',
    '<button id="close">Закрыть (Esc)</button></div>',
    '<script>',
    'var st=document.getElementById("st");',
    'function closeLauncher(){try{if(window.genoma)window.genoma.close();}catch(e){}}',
    'document.getElementById("close").onclick=closeLauncher;',
    'addEventListener("keydown",function(e){if(e.key==="Escape")closeLauncher();});',
    'if(window.genoma){',
    'window.genoma.onState(function(s){st.textContent="state ok · v"+(s.version||"?")+" · "+(s.map_status||"");});',
    'window.genoma.onPreview(function(){ });',
    '}',
    '</scr' + 'ipt>'
  ].join('');
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function loadFallbackPage() {
  if (!win || win.isDestroyed()) return;
  usingFallbackPage = true;
  win.loadURL(fallbackPageUrl()).catch((err) => {
    log('fallback page failed', err && err.message ? err.message : String(err));
  });
}

function loadRenderer() {
  if (!win || win.isDestroyed()) return;
  if (fs.existsSync(RENDERER_INDEX)) {
    win.loadFile(RENDERER_INDEX).catch((err) => {
      log('renderer load failed', err && err.message ? err.message : String(err));
      loadFallbackPage();
    });
    return;
  }
  log('renderer/index.html is missing, showing fallback page');
  loadFallbackPage();
}

function createWindow() {
  win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    center: true,
    frame: false,
    transparent: false,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    roundedCorners: false,
    backgroundColor: WINDOW_BACKGROUND,
    show: false,
    title: WINDOW_TITLE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  win.setMenuBarVisibility(false);
  win.setAlwaysOnTop(true);

  // The Python host looks the launcher up by the exact title "GenomaMap".
  win.on('page-title-updated', (event) => {
    event.preventDefault();
    if (win && !win.isDestroyed()) win.setTitle(WINDOW_TITLE);
  });

  win.once('ready-to-show', () => {
    if (!win || win.isDestroyed()) return;
    launcherReady = true;
    startWatchers(); // state/preview are pushed while the window is hidden
    if (splashFinished || launcherPendingShow) showLauncher();
  });

  win.on('closed', () => {
    win = null;
    launcherShown = false;
    if (launcherFadeTimer) {
      clearInterval(launcherFadeTimer);
      launcherFadeTimer = null;
    }
    stopWatchers();
    disposeSplash();
  });

  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    // Deliver the current snapshot to the freshly loaded renderer.
    refreshState(true);
    refreshPreview(true);
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('did-fail-load', errorCode, errorDescription, validatedUrl);
    if (!usingFallbackPage && !String(validatedUrl || '').startsWith('data:')) loadFallbackPage();
  });
  contents.on('render-process-gone', (_event, details) => {
    log('render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    if (rendererReloads >= 1) return;
    rendererReloads += 1;
    setTimeout(() => {
      if (win && !win.isDestroyed()) win.reload();
    }, 600);
  });

  loadRenderer();
}

// -------------------------------------------------------------------- splash
// Splash flow:
//   app ready -> create hidden transparent 480x280 window -> wait for
//   renderer/splash.html (ui-agent owns it; retry briefly) -> show as soon as
//   it painted -> keep it for SPLASH_ANIMATION_MS -> fade it out -> show the
//   hidden launcher with a short opacity fade-in. If the splash page never
//   loads, the launcher is revealed after SPLASH_FILE_WAIT_MS anyway.
function splashFileAvailable() {
  try {
    return fs.existsSync(splashPath);
  } catch (err) {
    return false;
  }
}

function clearSplashTimers() {
  if (splashFileTimer) clearTimeout(splashFileTimer);
  if (splashAnimTimer) clearTimeout(splashAnimTimer);
  if (splashSafetyTimer) clearTimeout(splashSafetyTimer);
  splashFileTimer = null;
  splashAnimTimer = null;
  splashSafetyTimer = null;
}

function disposeSplash() {
  clearSplashTimers();
  const target = splashWin;
  splashWin = null;
  if (target) {
    try {
      if (!target.isDestroyed()) target.close();
    } catch (err) {
      /* ignore */
    }
  }
}

function attachSplashPage() {
  splashFileTimer = null;
  if (!splashWin || splashWin.isDestroyed() || splashFinished) return;
  if (!splashFileAvailable()) {
    // splash.html is written by the renderer agent; retry briefly instead of
    // creating the file ourselves.
    if (Date.now() - splashWaitStartedAt >= SPLASH_FILE_WAIT_MS) {
      skipSplash('timeout');
      return;
    }
    splashFileTimer = setTimeout(attachSplashPage, SPLASH_FILE_POLL_MS);
    return;
  }
  splashWin.loadFile(splashPath).catch((err) => {
    log('splash load failed', err && err.message ? err.message : String(err));
    skipSplash('load-error');
  });
}

function onSplashReady() {
  if (!splashWin || splashWin.isDestroyed() || splashFinished) return;
  splashReady = true;
  if (splashFileTimer) {
    clearTimeout(splashFileTimer);
    splashFileTimer = null;
  }
  splashShownAt = Date.now();
  try {
    splashWin.showInactive(); // do not steal focus from the game
  } catch (err) {
    try {
      splashWin.show();
    } catch (showErr) {
      /* ignore */
    }
  }
  try {
    splashWin.setAlwaysOnTop(true);
  } catch (err) {
    /* ignore */
  }
  log('splash shown', { afterMs: splashShownAt - splashWaitStartedAt });
  splashAnimTimer = setTimeout(() => finishSplash('animation'), SPLASH_ANIMATION_MS);
}

function createSplashWindow() {
  splashWaitStartedAt = Date.now();
  splashWin = new BrowserWindow({
    width: SPLASH_WIDTH,
    height: SPLASH_HEIGHT,
    center: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    title: WINDOW_TITLE,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  splashWin.setMenuBarVisibility(false);
  splashWin.setAlwaysOnTop(true);
  splashWin.once('ready-to-show', onSplashReady);
  splashWin.on('closed', () => {
    splashWin = null;
  });
  splashWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splashWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('splash did-fail-load', errorCode, errorDescription, validatedUrl);
    skipSplash('did-fail-load');
  });
  splashWin.webContents.on('render-process-gone', (_event, details) => {
    log('splash render-process-gone', details && details.reason ? details.reason : 'unknown');
    skipSplash('render-gone');
  });

  // Hard deadline: never leave the user staring at nothing.
  splashSafetyTimer = setTimeout(() => {
    if (!splashFinished) {
      if (splashReady) finishSplash('safety-timeout');
      else skipSplash('timeout');
    }
  }, SPLASH_FILE_WAIT_MS + SPLASH_ANIMATION_MS + 2000);

  attachSplashPage();
}

function fadeOutSplash(done) {
  const target = splashWin;
  if (!target || target.isDestroyed()) {
    done();
    return;
  }
  const steps = 6;
  const stepMs = Math.max(16, Math.round(SPLASH_FADE_OUT_MS / steps));
  let step = 0;
  const timer = setInterval(() => {
    step += 1;
    if (!splashWin || splashWin !== target || target.isDestroyed()) {
      clearInterval(timer);
      done();
      return;
    }
    try {
      target.setOpacity(Math.max(0, 1 - step / steps));
    } catch (err) {
      /* ignore */
    }
    if (step >= steps) {
      clearInterval(timer);
      done();
    }
  }, stepMs);
}

function finishSplash(reason) {
  if (splashFinished) return;
  splashFinished = true;
  clearSplashTimers();
  const visibleMs = splashShownAt ? Date.now() - splashShownAt : 0;
  log('splash finished', { reason: reason || 'animation', visibleMs });
  fadeOutSplash(() => {
    disposeSplash();
    showLauncher();
  });
}

function skipSplash(reason) {
  if (splashFinished) return;
  splashFinished = true;
  splashSkipped = true;
  clearSplashTimers();
  log('splash skipped', reason || '');
  disposeSplash();
  showLauncher();
}

function fadeInLauncher() {
  const target = win;
  if (!target || target.isDestroyed()) return;
  const steps = 11;
  const stepMs = Math.max(16, Math.round(LAUNCHER_FADE_IN_MS / steps));
  let step = 0;
  if (launcherFadeTimer) {
    clearInterval(launcherFadeTimer);
    launcherFadeTimer = null;
  }
  launcherFadeTimer = setInterval(() => {
    step += 1;
    if (!win || win !== target || target.isDestroyed()) {
      clearInterval(launcherFadeTimer);
      launcherFadeTimer = null;
      return;
    }
    try {
      target.setOpacity(Math.min(1, step / steps));
    } catch (err) {
      clearInterval(launcherFadeTimer);
      launcherFadeTimer = null;
      return;
    }
    if (step >= steps) {
      clearInterval(launcherFadeTimer);
      launcherFadeTimer = null;
      try {
        target.setOpacity(1);
      } catch (err) {
        /* ignore */
      }
    }
  }, stepMs);
}

function showLauncher() {
  if (launcherShown) return;
  if (!win || win.isDestroyed() || !launcherReady) {
    launcherPendingShow = true;
    return;
  }
  launcherShown = true;
  launcherPendingShow = false;
  try {
    win.setOpacity(0);
  } catch (err) {
    /* ignore */
  }
  win.setAlwaysOnTop(true, 'screen-saver');
  win.show();
  win.moveTop();
  win.focus();
  win.setAlwaysOnTop(true, 'screen-saver');
  log('launcher shown');
  fadeInLauncher();
}

// --------------------------------------------------------------- steam login
// Login runs in its own persistent session (persist:genoma-steam) so it does
// not depend on the user's installed browser. The OAuth page sets the
// `genoma.sid` cookie; as soon as it appears we forward it to the Python host
// with the `set_cookie` command and close the window.
function steamLoginAlive() {
  return Boolean(steamLoginWin && !steamLoginWin.isDestroyed());
}

function focusSteamLogin() {
  if (!steamLoginAlive()) return;
  try {
    if (steamLoginWin.isMinimized()) steamLoginWin.restore();
    steamLoginWin.show();
    steamLoginWin.focus();
    steamLoginWin.setAlwaysOnTop(true);
  } catch (err) {
    /* ignore */
  }
}

function steamLogin() {
  if (steamLoginPromise) {
    focusSteamLogin();
    return steamLoginPromise;
  }

  const promise = new Promise((resolve) => {
    let settled = false;
    let polling = false;
    let readyFallback = null;
    let pollTimer = null;

    const complete = (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
      steamLoginPoll = null;
      if (readyFallback) clearTimeout(readyFallback);
      readyFallback = null;
      const target = steamLoginWin;
      steamLoginWin = null;
      steamLoginCancel = null;
      if (target && !target.isDestroyed()) {
        try {
          target.close();
        } catch (err) {
          /* ignore */
        }
      }
      if (win && !win.isDestroyed()) {
        try {
          win.setAlwaysOnTop(true);
        } catch (err) {
          /* ignore */
        }
      }
      log('steam login finished', result);
      resolve(result);
    };
    steamLoginCancel = () => complete({ ok: false, cancelled: true });

    try {
      const partition = session.fromPartition(STEAM_PARTITION);
      const loginWin = new BrowserWindow({
        width: STEAM_LOGIN_WIDTH,
        height: STEAM_LOGIN_HEIGHT,
        center: true,
        frame: true,
        transparent: false,
        resizable: true,
        minimizable: true,
        maximizable: true,
        fullscreenable: false,
        alwaysOnTop: true,
        autoHideMenuBar: true,
        backgroundColor: '#171a21',
        show: false,
        title: 'Вход через Steam — GenomaMap',
        webPreferences: {
          partition: STEAM_PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
          backgroundThrottling: false
        }
      });
      steamLoginWin = loginWin;
      loginWin.setMenuBarVisibility(false);
      loginWin.setAlwaysOnTop(true);

      loginWin.once('ready-to-show', () => {
        if (readyFallback) clearTimeout(readyFallback);
        readyFallback = null;
        if (!steamLoginAlive() || steamLoginWin !== loginWin) return;
        loginWin.show();
        loginWin.focus();
        loginWin.setAlwaysOnTop(true);
        log('steam login shown');
      });
      readyFallback = setTimeout(() => {
        if (!steamLoginAlive() || steamLoginWin !== loginWin || loginWin.isDestroyed()) return;
        try {
          loginWin.show();
          loginWin.focus();
        } catch (err) {
          /* ignore */
        }
      }, 1200);

      loginWin.on('closed', () => {
        if (readyFallback) clearTimeout(readyFallback);
        readyFallback = null;
        // User closed the login window: report a cancellation.
        complete({ ok: false, cancelled: true });
      });

      loginWin.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(String(url || ''))) return { action: 'allow' };
        return { action: 'deny' };
      });
      loginWin.webContents.on('will-attach-webview', (event) => event.preventDefault());
      loginWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (isMainFrame) log('steam login did-fail-load', errorCode, errorDescription, validatedUrl);
      });

      const pollCookie = async () => {
        if (settled || polling) return;
        polling = true;
        try {
          if (!steamLoginAlive() || steamLoginWin !== loginWin) return;
          try {
            loginWin.setAlwaysOnTop(true);
          } catch (err) {
            /* ignore */
          }
          const cookies = await partition.cookies.get({ url: STEAM_COOKIE_URL });
          const hit = Array.isArray(cookies)
            ? cookies.find((cookie) => cookie.name === STEAM_COOKIE_NAME && cookie.value)
            : null;
          if (!hit) return;
          let value = String(hit.value);
          // The host expects a URL-ish cookie value: encode raw `a:b` values
          // once, but keep already-encoded (%xx) values untouched.
          if (value.indexOf('%') === -1 && value.indexOf(':') !== -1) value = encodeURIComponent(value);
          const cookie = STEAM_COOKIE_NAME + '=' + value;
          let ua = '';
          try {
            ua = loginWin.webContents.getUserAgent();
          } catch (err) {
            /* ignore */
          }
          log('steam login cookie found', { length: cookie.length });
          const delivered = await deliverCommand({ cmd: 'set_cookie', args: { cookie, ua } });
          if (!delivered || !delivered.ok) log('steam login set_cookie delivery failed', delivered);
          complete({ ok: true });
        } catch (err) {
          log('steam login cookie poll failed', err && err.message ? err.message : String(err));
        } finally {
          polling = false;
        }
      };
      steamLoginPoll = pollCookie;
      pollTimer = setInterval(pollCookie, STEAM_LOGIN_POLL_MS);
      loginWin.webContents.once('did-finish-load', () => {
        pollCookie();
      });

      loginWin.loadURL(STEAM_LOGIN_URL).catch((err) => {
        log('steam login load failed', err && err.message ? err.message : String(err));
      });
    } catch (err) {
      log('steam login window failed', err && err.message ? err.message : String(err));
      complete({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  });

  steamLoginPromise = promise;
  promise.then(() => {
    if (steamLoginPromise === promise) steamLoginPromise = null;
  });
  return promise;
}

// ------------------------------------------------------------------- polling
function startWatchers() {
  stopWatchers();
  refreshState(true);
  refreshPreview(true);

  stateTimer = setInterval(() => refreshState(false), STATE_POLL_MS);
  previewTimer = setInterval(() => refreshPreview(false), PREVIEW_POLL_MS);
  topmostTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (steamLoginAlive()) return; // the login window must stay above the launcher
    win.setAlwaysOnTop(true, 'screen-saver');
  }, TOPMOST_MS);

  staleGuardArmedAt = Date.now() + STALE_START_DELAY_MS;
  staleTimer = setInterval(checkStaleState, STALE_POLL_MS);
}

function stopWatchers() {
  if (stateTimer) clearInterval(stateTimer);
  if (previewTimer) clearInterval(previewTimer);
  if (staleTimer) clearInterval(staleTimer);
  if (topmostTimer) clearInterval(topmostTimer);
  stateTimer = null;
  previewTimer = null;
  staleTimer = null;
  topmostTimer = null;
}

function checkStaleState() {
  if (shuttingDown) return;
  if (Date.now() < staleGuardArmedAt) return;
  let stat = null;
  try {
    stat = fs.statSync(statePath);
  } catch (err) {
    stat = null;
  }
  const age = stat ? Date.now() - stat.mtimeMs : Infinity;
  if (age <= STALE_AFTER_MS) {
    staleReported = false;
    return;
  }
  if (!staleReported) {
    staleReported = true;
    log('state is stale, quitting', {
      statePath,
      exists: Boolean(stat),
      ageMs: Number.isFinite(age) ? Math.round(age) : null
    });
  }
  quitApp();
}

// --------------------------------------------------------------- app control
function quitApp() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopWatchers();
  if (steamLoginCancel) steamLoginCancel();
  disposeSplash();
  try {
    app.quit();
  } catch (err) {
    app.exit(0);
  }
}

function requestClose() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopWatchers();
  if (steamLoginCancel) steamLoginCancel();
  disposeSplash();
  const target = win;
  if (target && !target.isDestroyed()) {
    try {
      target.close();
    } catch (err) {
      log('window close failed', err && err.message ? err.message : String(err));
    }
  }
  // Safety net: never leave a zombie launcher behind.
  setTimeout(() => {
    if (!win || win.isDestroyed()) {
      try {
        app.quit();
      } catch (err) {
        app.exit(0);
      }
    }
  }, 1500);
}

// ---------------------------------------------------------------- IPC wiring
ipcMain.handle('genoma:send', async (_event, cmd, args) => {
  const name = normalizeCommand(cmd);
  if (!name) return { ok: false, error: 'empty command' };
  return deliverCommand({ cmd: name, args: normalizeArgs(args) });
});

ipcMain.on('genoma:close', () => {
  requestClose();
});

ipcMain.handle('genoma:quit', async () => {
  await deliverCommand({ cmd: 'quit', args: {} });
  setTimeout(() => requestClose(), 60);
  return { ok: true };
});

ipcMain.handle('genoma:steam-login', async () => {
  try {
    return await steamLogin();
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

// -------------------------------------------------------------- app lifecycle
process.on('uncaughtException', (err) => {
  log('uncaughtException', err && err.stack ? err.stack : String(err));
});
process.on('unhandledRejection', (reason) => {
  log('unhandledRejection', reason instanceof Error ? reason.stack : String(reason));
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!launcherShown) return; // splash is still on screen
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.setAlwaysOnTop(true);
  });

  app.whenReady().then(() => {
    log('starting', {
      statePath,
      cmdPath,
      previewPath,
      splashPath,
      packaged: app.isPackaged
    });
    if (NO_SPLASH) {
      splashFinished = true;
      splashSkipped = true;
    } else {
      try {
        createSplashWindow();
      } catch (err) {
        log('splash window failed', err && err.message ? err.message : String(err));
        skipSplash('create-failed');
      }
    }
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    stopWatchers();
    if (steamLoginCancel) steamLoginCancel();
    disposeSplash();
  });
}
