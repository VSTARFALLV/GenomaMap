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
 *   - reset actions (renderer settings): wipe config.json + runtime files, or
 *     clear the Steam session and live.cookie, then relaunch the app;
 *   - quit when the host stops refreshing the state file (stale guard);
 *   - single instance lock.
 *
 *   - overlay mode: transparent, frameless, always-on-top minimap and HUD
 *     windows rendered from overlay_state.json (electron/overlay/*). The
 *     map window is click-through unless map.edit is set, the HUD is
 *     click-through unless the launcher is visible. Window geometry is
 *     written back to overlay_geom.json for the Python host. The launcher
 *     hides instead of quitting; the process lives while the host keeps
 *     refreshing the overlay state. In the packaged single-exe build the
 *     Electron app spawns the Python backend itself (--backend).
 *
 * CLI: electron.exe . --state <json> --cmd <json> --preview <png>
 *                      [--overlay <state json>] [--geom <json>]
 *                      [--base <dir>] [--backend <exe>]
 *                      [--splash <html>] [--log <txt>] [--no-splash]
 */

const { app, BrowserWindow, ipcMain, screen, session, globalShortcut, shell, Tray, Menu, nativeImage } = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');
const { pathToFileURL } = require('url');

// --------------------------------------------------------------------- config
const WINDOW_WIDTH = 1200;
const WINDOW_HEIGHT = 670;
const WINDOW_BACKGROUND = '#0b0714';

function uiScaleForDisplay() {
  try {
    const area = screen.getPrimaryDisplay().workArea;
    const scale = Math.min(area.width / 1920, area.height / 1080);
    return Math.max(1, Math.min(2.2, Math.round(scale * 20) / 20));
  } catch (err) {
    return 1;
  }
}
const WINDOW_TITLE = 'GenomaMap';
const STATE_POLL_MS = 100;
const PREVIEW_POLL_MS = 150;
const STALE_POLL_MS = 500;
const STALE_AFTER_MS = 4000;
const STALE_START_DELAY_MS = 600;
const TOPMOST_MS = 1000;
const TCP_TIMEOUT_MS = 450;
const RENDERER_INDEX = path.join(__dirname, 'renderer', 'index.html');
const LOGIN_ERROR_PAGE = path.join(__dirname, 'renderer', 'login-error.html');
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
let genomaBase = 'https://www.genoma-evrima.ru';
const STEAM_LOGIN_URL = () => genomaBase + '/auth/steam';
const STEAM_PARTITION = 'persist:genoma-steam';
const STEAM_COOKIE_URL = () => genomaBase;
const STEAM_COOKIE_NAME = 'genoma.sid';
const STEAM_LOGIN_WIDTH = 600;
const STEAM_LOGIN_HEIGHT = 900;
const STEAM_LOGIN_POLL_MS = 1000;

// Overlay: the Python host writes overlay_state.json every ~200 ms.
const OVERLAY_MAP_TITLE = 'GenomaMap Overlay Map';
const OVERLAY_HUD_TITLE = 'GenomaMap Overlay HUD';
const OVERLAY_POLL_MS = 100;
const OVERLAY_STALE_AFTER_MS = 5000;
const OVERLAY_GEOM_DEBOUNCE_MS = 80;
const OVERLAY_DEFAULT_CAPTION = 24;
const OVERLAY_MIN_SIZE = 180;
const OVERLAY_MAX_SIZE = 900;
const OVERLAY_MIN_HUD_WIDTH = 160;
const OVERLAY_MAX_HUD_WIDTH = 520;
const OVERLAY_GEOM_LOCK_MS = 700;
const OVERLAY_HUD_ROW_PX = 46;
const OVERLAY_LAUNCHER_SUPPRESS_MS = 3000;
const BACKEND_START_GRACE_MS = 15000; // backend boot + first state write
const RENDERER_MAP = path.join(__dirname, 'overlay', 'map.html');
const RENDERER_HUD = path.join(__dirname, 'overlay', 'hud.html');
const RENDERER_EDITOR = path.join(__dirname, 'overlay', 'editor.html');
const EDITOR_TITLE = 'GenomaMap Editor';
const OVERLAY_KILLFEED_TITLE = 'GenomaMap Overlay Killfeed';
const OVERLAY_MIN_FEED_WIDTH = 220;
const OVERLAY_MAX_FEED_WIDTH = 600;
const OVERLAY_DEFAULT_FEED_WIDTH = 300;
const OVERLAY_FEED_DEFAULT_HEIGHT = 120;
// The Python host accepts/returns up to 20 kill-feed rows (KF_MAX_MAX).
const OVERLAY_KILLFEED_MAX = 20;
// Heatmap payload guard rails: the backend sends ~150 compact [fx, fy, w]
// cells; never forward an unbounded list from a corrupt/stale state file.
const OVERLAY_HEATMAP_MAX_CELLS = 1000;
const OVERLAY_HEATMAP_ERROR_MAX = 200;
const RENDERER_KILLFEED = path.join(__dirname, 'overlay', 'killfeed.html');

// Teleport request notification: a small, non-focusable card in the bottom-right
// corner of the primary work area (above the taskbar).
const RENDERER_TELEPORT = path.join(__dirname, 'overlay', 'teleport.html');
const OVERLAY_TELEPORT_TITLE = 'GenomaMap Overlay Teleport';
const TELEPORT_WIDTH = 360;
const TELEPORT_HEIGHT = 132;
const TELEPORT_MARGIN = 24;
const TELEPORT_MIN_WIDTH = 240;
const TELEPORT_MAX_WIDTH = 640;
const TELEPORT_MIN_HEIGHT = 88;
const TELEPORT_MAX_HEIGHT = 260;
// GUI editor: hint size fallback until the map renderer reports the measured
// hint rect (overlay:hint-size), and the teleport preview placeholder request.
const OVERLAY_DEFAULT_HINT_WIDTH = 220;
const OVERLAY_DEFAULT_HINT_HEIGHT = 24;
const TELEPORT_PREVIEW_ID = '__editor_preview__';
const TELEPORT_PREVIEW_NAME = 'Liytik';
const TELEPORT_PREVIEW_TTL_MS = 600000;
// Big-map/menu focus capture (task-58). Windows can refuse SetForegroundWindow
// and Electron's focus() may only move Chromium's internal focus (the game or
// another window keeps the OS foreground). On entering the menu main therefore
// fires the native assist immediately and retries at these delays while the
// menu is still open; explicit renderer clicks call overlay.ensureFocus.
const BIG_MAP_FOCUS_ATTEMPT_DELAYS = [300, 750, 1400, 2400];
const MAP_FOCUS_ASSIST_MIN_MS = 350; // normal throttle for state-driven / F9 assist
const MAP_FOCUS_ENSURE_MIN_MS = 150; // hard guard between explicit ensureFocus assists
// Chat notifications: a non-interactive stack of toast cards in the top-right
// corner of the work area (right-24, top-24), always above the game and the
// big map/menu. The window is created lazily on the first active item, follows
// the content height reported by the renderer (clamped to NOTIFY_MAX_HEIGHT)
// and is hidden as soon as no item is active. It never takes focus or cursor:
// focusable:false + setIgnoreMouseEvents(true, {forward:false}).
const RENDERER_NOTIFY = path.join(__dirname, 'overlay', 'notifications.html');
const OVERLAY_NOTIFY_TITLE = 'GenomaMap Overlay Notify';
const NOTIFY_WIDTH = 360;
const NOTIFY_MARGIN = 24;
const NOTIFY_MIN_HEIGHT = 64;
const NOTIFY_MAX_HEIGHT = 480;
const NOTIFY_DEFAULT_DURATION = 30;
const NOTIFY_MIN_DURATION = 5;
const NOTIFY_MAX_DURATION = 120;
const NOTIFY_EXPIRY_GRACE_MS = 30;
// Market data bridge (overlay:get-market): backend task-54 writes this file
// separately from overlay_state.json to keep the 200 ms overlay tick light.
const STYLE_SAVE_DEBOUNCE_MS = 90;
const DEFAULT_ACCENT_COLOR = '#a855f7';
const DEFAULT_PANEL_COLORS = {
  hud: '#a855f7',
  map_stats: '#a855f7',
  killfeed: '#ff4d5e'
};

// Only strict #rrggbb is accepted from the host; everything else falls back.
function normalizeHexColor(value, fallback) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  }
  return fallback === undefined ? null : fallback;
}

function pickPanelColor(primary, secondary, fallback) {
  return normalizeHexColor(primary, null)
    || normalizeHexColor(secondary, null)
    || fallback;
}

function overlayColors(state) {
  const source = state && typeof state === 'object' ? state : {};
  const colors = source.colors && typeof source.colors === 'object' ? source.colors : {};
  const map = source.map && typeof source.map === 'object' ? source.map : {};
  const hud = source.hud && typeof source.hud === 'object' ? source.hud : {};
  const feed = source.killfeed && typeof source.killfeed === 'object' ? source.killfeed : {};
  return {
    hud: pickPanelColor(colors.hud, hud.color, DEFAULT_PANEL_COLORS.hud),
    map_stats: pickPanelColor(colors.map_stats, map.stats_color, DEFAULT_PANEL_COLORS.map_stats),
    killfeed: pickPanelColor(colors.killfeed, feed.color, DEFAULT_PANEL_COLORS.killfeed)
  };
}

// --------------------------------------------------------------- arg parsing
function parseArgs(argv) {
  const parsed = {
    state: null,
    cmd: null,
    preview: null,
    log: null,
    splash: null,
    overlay: null,
    geom: null,
    base: null,
    backend: null
  };
  const known = {
    '--state': 'state',
    '--cmd': 'cmd',
    '--preview': 'preview',
    '--log': 'log',
    '--splash': 'splash',
    '--overlay': 'overlay',
    '--geom': 'geom',
    '--base': 'base',
    '--backend': 'backend'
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

// The packaged single-exe build keeps runtime files in the per-user data
// folder; in development (Python spawns Electron) the defaults stay in the
// project folder just like before.
const DATA_DIR = (() => {
  try {
    const root = process.platform === 'win32'
      ? (process.env.LOCALAPPDATA || app.getPath('appData'))
      : app.getPath('appData');
    return path.join(root, 'GenomaMap', 'TheIsleMinimap');
  } catch (err) {
    return path.join(PROJECT_BASE, 'data');
  }
})();
const BASE_DIR = cli.base || (app.isPackaged ? DATA_DIR : PROJECT_BASE);

const statePath = cli.state || path.join(BASE_DIR, 'launcher_state.json');
const cmdPath = cli.cmd || path.join(BASE_DIR, 'launcher_cmd.json');
const previewPath = cli.preview || path.join(BASE_DIR, 'launcher_preview.png');
const overlayPath = cli.overlay || path.join(BASE_DIR, 'overlay_state.json');
const geomPath = cli.geom || path.join(BASE_DIR, 'overlay_geom.json');
const overlayStylePath = path.join(BASE_DIR, 'overlay_style.json');
const marketStatePath = path.join(BASE_DIR, 'market_state.json');
const CONFIG_PATH = path.join(BASE_DIR, 'config.json');
const splashPath = cli.splash || RENDERER_SPLASH;
const logPath = cli.log || null;

// Reset buttons: files removed by "сбросить настройки" and the settle delay
// between killing the backend and touching its files.
const RESET_RUNTIME_FILES = [
  'launcher_state.json',
  'launcher_cmd.json',
  'launcher_preview.png',
  'overlay_state.json',
  'overlay_geom.json'
];
const RESET_SETTLE_MS = 300;
const RESET_STEAM_STORAGES = ['cookies', 'localstorage', 'sessionstorage', 'cachestorage', 'indexdb'];
const RESET_STEAM_STORAGE_FALLBACK = ['cookies', 'localstorage', 'cachestorage', 'indexdb'];
let resetInProgress = false;

// A Python host that spawned us (dev mode) passes --state/--overlay; it owns
// the backend, so we never spawn one in that case. The packaged build has no
// external host: it starts the backend itself and then polls its files.
const EXTERNAL_HOST = Boolean(cli.state || cli.overlay);

function defaultBackendPath() {
  if (!app.isPackaged) return null;
  try {
    const bundled = path.join(process.resourcesPath, 'backend',
                              'GenomaMapBackend.exe');
    if (fs.statSync(bundled).isFile()) return bundled;
  } catch (err) {
    /* no extraResources backend */
  }
  const own = path.resolve(process.execPath).toLowerCase();
  const names = ['GenomaMap.exe', 'the_isle_minimap.exe', 'TheIsleMinimap.exe', 'GenomaMapBackend.exe'];
  for (const name of names) {
    const candidate = path.join(APP_BASE, name);
    try {
      if (candidate.toLowerCase() === own) continue;
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (err) {
      /* keep looking */
    }
  }
  return null;
}

const BACKEND_ARG = cli.backend || process.env.GENOMAMAP_BACKEND || '';
const BACKEND_EXE = BACKEND_ARG ? path.resolve(BACKEND_ARG) : defaultBackendPath();
const BACKEND_ENABLED = Boolean(BACKEND_EXE)
  && (Boolean(BACKEND_ARG) || !EXTERNAL_HOST);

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
let steamCookieTimer = null;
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

// overlay state
let overlayTimer = null;
let overlayArmed = false; // at least one good overlay_state.json read
let overlayState = null;
let overlayStateKey = null;
let overlayLastGoodAt = 0;
let overlayArmedAt = 0;
let overlayGeomLockUntil = 0;
let launcherLocalHideUntil = 0;

let mapWin = null;
let mapReady = false;
let mapIgnoreMouse = null;
let hudWin = null;
let hudReady = false;
let hudIgnoreMouse = null;
let feedWin = null;
let feedReady = false;
let feedIgnoreMouse = null;

// teleport request notification window
let teleportWin = null;
let teleportReady = false;
let teleportIgnoreMouse = null;
let teleportShownId = null; // request id currently on screen (duplicate guard)
let teleportSentKey = null; // payload version last sent to the window
const teleportResponded = new Set(); // ids already answered (double-click guard)

// chat notification toast window (lazy; non-interactive, top-right)
let notifyWin = null;
let notifyReady = false;
let notifyIgnoreMouse = null;
let notifySentKey = null; // payload version last sent to the window
let notifyHeight = 0; // last content height measured by the renderer
let notifyExpiryTimer = null; // re-evaluates state when the next item expires

let mapGeom = { x: 0, y: 0, size: 360, caption: OVERLAY_DEFAULT_CAPTION };
let hudGeom = { x: 0, y: 0, width: 240, height: 120 };
let feedGeom = { x: 0, y: 0, width: OVERLAY_DEFAULT_FEED_WIDTH, height: OVERLAY_FEED_DEFAULT_HEIGHT };
let feedHeight = 0; // measured content height of the kill-feed window
let feedAnimTimer = 0;
let geomTimer = null;
let lastGeomJson = null;
let mapPanelExtra = 0; // measured stats area below the square map (panel mode)
let mapCaptionExtra = 0; // measured caption strip below the square map (caption mode, scales with map scale)
let mapBigWas = false; // big-map window state (full work area, focused)
let mapBigEnteredAt = 0; // when the current menu opening acquired focus
// game_only ("Только в активном окне игры"): the menu is strictly an in-game
// overlay. When the map window loses focus while the menu is open, main hides
// it immediately and asks the backend to dismiss it without restoring focus.
let bigMapDismissed = false;
let bigMapDismissTimer = null;
let mapEditWas = false; // F9 view mode: normal map window currently holds focus/cursor
let mapFocusAssistAt = 0; // last Windows foreground-assist spawn (big map / F9 edit / ensureFocus)
let mapBigFocusTimers = []; // pending timed assist attempts for the current menu opening
let mapBigFocusGen = 0; // generation: invalidates callbacks from a closed menu opening
let mapEnsureFocusAt = 0; // last explicit overlay.ensureFocus assist (hard 150 ms guard)

// full-screen GUI editor (draggable/resizable panel boxes over the real windows)
let editorWin = null;
let editorReady = false;
let editorDestroying = false;
let editorSuppressReopen = false; // user closed it: wait for an explicit edit_gui

// main-owned overlay appearance (overlay_style.json) + runtime editor selection
let styleSaveTimer = null;
let selectedId = 'map'; // runtime only, never persisted
let hintSize = { width: OVERLAY_DEFAULT_HINT_WIDTH, height: OVERLAY_DEFAULT_HINT_HEIGHT };
let teleportPreviewStamp = 0; // keeps the editor preview request stable between polls

// Python backend (packaged single-exe mode)
let backendProc = null;
let backendToKill = null;
let backendKillTimer = null;
let backendShellSpawn = false;
let quitCommandSent = false;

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
  if (typeof state.base_url === 'string' && state.base_url) {
    genomaBase = state.base_url;
  }
  sendToRenderer('state', state);
  log('state -> renderer', state.version || '?', state.map_status || '');
}

// The Python config may be reset/expired while the Electron Steam session
// still holds a valid genoma.sid cookie. Re-deliver it when the backend says
// it is logged out so vitals/live map keep working without a manual relogin.
let steamCookieSyncAttempted = false;
async function syncSteamSessionCookie() {
  if (lastState && lastState.logged_in === true) {
    steamCookieSyncAttempted = false;
    return;
  }
  if (steamCookieSyncAttempted) return;
  if (!lastState || lastState.logged_in !== false) return;
  steamCookieSyncAttempted = true;
  try {
    const partition = session.fromPartition(STEAM_PARTITION);
    const cookies = await partition.cookies.get({ url: STEAM_COOKIE_URL() });
    const hit = Array.isArray(cookies)
      ? cookies.find((cookie) => cookie.name === STEAM_COOKIE_NAME && cookie.value)
      : null;
    if (!hit) return;
    let value = String(hit.value);
    if (value.indexOf('%') === -1 && value.indexOf(':') !== -1) value = encodeURIComponent(value);
    const cookie = STEAM_COOKIE_NAME + '=' + value;
    const delivered = await deliverCommand({ cmd: 'set_cookie', args: { cookie } });
    log('steam session cookie resync', delivered && delivered.ok ? 'ok' : 'failed');
  } catch (err) {
    log('steam session cookie resync failed', err && err.message ? err.message : String(err));
  }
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
  const uiScale = uiScaleForDisplay();
  win = new BrowserWindow({
    width: Math.round(WINDOW_WIDTH * uiScale),
    height: Math.round(WINDOW_HEIGHT * uiScale),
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
  try {
    win.webContents.setZoomFactor(uiScale);
  } catch (err) {
    log('launcher zoom failed', err && err.message ? err.message : String(err));
  }
  try {
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch (err) {
    /* ignore */
  }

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
  win.webContents.on('did-finish-load', () => {
    try {
      win.webContents.setZoomFactor(uiScaleForDisplay());
    } catch (err) {
      /* ignore */
    }
  });

  // Minimizing must stay minimized: overlay-state polling must not call
  // show() again on the next tick.
  win.on('minimize', () => {
    launcherShown = true;
    log('launcher minimized');
  });

  // Overlay mode: the launcher is a tool window, not the app lifetime. Hide it
  // and let the Python host flip launcher_visible back when it wants it again.
  win.on('close', (event) => {
    if (shuttingDown || !overlayArmed) return;
    event.preventDefault();
    hideLauncherFromUser();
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

let tray = null;

function trayIconPath() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'icon.png'),
       path.join(process.resourcesPath, 'icon.ico')]
    : [path.join(__dirname, '..', 'icon.png'),
       path.join(__dirname, '..', 'icon.ico')];
  return candidates.find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch (err) { return false; }
  }) || '';
}

async function openLauncherFromTray() {
  if (!win || win.isDestroyed()) return;
  try {
    await deliverCommand({ cmd: 'set_launcher_visible', args: { value: true } });
  } catch (err) {
    log('tray launcher command failed', err && err.message ? err.message : String(err));
  }
  try {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.setAlwaysOnTop(true, 'screen-saver');
  } catch (err) {
    log('tray launcher show failed', err && err.message ? err.message : String(err));
  }
}

function createTray() {
  if (tray) return;
  const iconFile = trayIconPath();
  if (!iconFile) {
    log('tray: icon not found');
    return;
  }
  try {
    const image = nativeImage.createFromPath(iconFile);
    tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
    tray.setToolTip('GenomaMap');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть лаунчер (Ins)', click: () => openLauncherFromTray() },
      { type: 'separator' },
      { label: 'Выход', click: () => quitApp() }
    ]));
    tray.on('click', () => openLauncherFromTray());
    tray.on('double-click', () => openLauncherFromTray());
    log('tray created');
  } catch (err) {
    log('tray create failed', err && err.message ? err.message : String(err));
    tray = null;
  }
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
  // The GUI editor owns the screen while it is open; the launcher waits.
  if (editorWin && !editorWin.isDestroyed()) {
    launcherPendingShow = true;
    return;
  }
  if (overlayArmed && overlayState && overlayState.launcher_visible === false) {
    // The host wants the overlay without the launcher right now.
    launcherPendingShow = false;
    return;
  }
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
  win.show();
  win.focus();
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
        alwaysOnTop: false,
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
      try {
        const browserUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
        loginWin.webContents.setUserAgent(browserUa);
        partition.setUserAgent(browserUa);
      } catch (err) {
        log('steam login user-agent failed', err && err.message ? err.message : String(err));
      }

      loginWin.once('ready-to-show', () => {
        if (readyFallback) clearTimeout(readyFallback);
        readyFallback = null;
        if (!steamLoginAlive() || steamLoginWin !== loginWin) return;
        loginWin.show();
        loginWin.focus();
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
      let loginErrorShown = false;
      const showLoginError = (code, description, failedUrl) => {
        if (settled || loginErrorShown) return;
        loginErrorShown = true;
        loginWin.loadFile(LOGIN_ERROR_PAGE, {
          query: {
            code: String(code || ''),
            desc: String(description || ''),
            url: String(failedUrl || '').slice(0, 300)
          }
        }).catch(() => {});
      };
      loginWin.webContents.on('will-navigate', (event, targetUrl) => {
        if (targetUrl === 'genomap://retry') {
          event.preventDefault();
          loginErrorShown = false;
          loginWin.loadURL(STEAM_LOGIN_URL()).catch(() => {});
        } else if (targetUrl === 'genomap://browser') {
          event.preventDefault();
          shell.openExternal(STEAM_LOGIN_URL()).catch(() => {});
        } else if (targetUrl === 'genomap://cookie') {
          event.preventDefault();
          sendToRenderer('login:open-cookie', {});
          complete({ ok: false, cancelled: true });
        }
      });
      loginWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (!isMainFrame) return;
        log('steam login did-fail-load', errorCode, errorDescription, validatedUrl);
        if (String(validatedUrl || '').startsWith('file://')) return;
        showLoginError(errorCode, errorDescription, validatedUrl);
      });

      const pollCookie = async () => {
        if (settled || polling) return;
        polling = true;
        try {
          if (!steamLoginAlive() || steamLoginWin !== loginWin) return;
          const cookies = await partition.cookies.get({ url: STEAM_COOKIE_URL() });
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

      loginWin.loadURL(STEAM_LOGIN_URL()).catch((err) => {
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
// ------------------------------------------------------------------- overlay
// The Python host writes overlay_state.json every ~200 ms and reads
// overlay_geom.json back. Both windows are transparent, frameless,
// always-on-top and out of the taskbar. The map follows map.edit for
// click-through; the HUD is interactive only while the launcher is visible.

const OVERLAY_STAT_ORDER = ['health', 'stamina', 'thirst', 'hunger'];

function clampNumber(value, lo, hi) {
  const n = Number(value);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function intOr(value, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

function readOverlayFile() {
  try {
    const stat = fs.statSync(overlayPath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(overlayPath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return { data, mtime: stat.mtimeMs, size: stat.size };
  } catch (err) {
    return null;
  }
}

function resolveMapSource(mapFile) {
  const name = typeof mapFile === 'string' ? mapFile.trim() : '';
  if (!name) return null;
  const candidates = [];
  if (path.isAbsolute(name)) {
    candidates.push(name);
  } else {
    candidates.push(path.join(BASE_DIR, name));
    candidates.push(path.join(BASE_DIR, 'maps', name));
    candidates.push(path.join(PROJECT_BASE, 'maps', name));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return pathToFileURL(candidate).href;
    } catch (err) {
      /* try the next candidate */
    }
  }
  // Keep the URL well-formed so the renderer can show a "missing map" state.
  const fallback = path.isAbsolute(name) ? name : path.join(BASE_DIR, 'maps', name);
  return pathToFileURL(fallback).href;
}

function normalizeStat(source) {
  const stat = source && typeof source === 'object' ? source : {};
  const key = typeof stat.key === 'string' ? stat.key.slice(0, 32) : '';
  const rawValue = stat.value;
  let value = null;
  if (rawValue !== null && rawValue !== undefined) {
    value = Number.isFinite(Number(rawValue)) ? clampNumber(rawValue, 0, 1) : null;
  }
  return {
    key,
    label: typeof stat.label === 'string' ? stat.label.slice(0, 60) : key,
    short: typeof stat.short === 'string' ? stat.short.slice(0, 12) : key.toUpperCase().slice(0, 3),
    color: typeof stat.color === 'string' ? stat.color.slice(0, 32) : '#a855f7',
    value
  };
}

function normalizeMarker(source) {
  const marker = source && typeof source === 'object' ? source : {};
  return {
    fx: clampNumber(numberOr(marker.fx, 0), -1, 2),
    fy: clampNumber(numberOr(marker.fy, 0), -1, 2),
    name: typeof marker.name === 'string' ? marker.name.slice(0, 120) : '',
    dino: typeof marker.dino === 'string' ? marker.dino.slice(0, 120) : '',
    grow: Number.isFinite(Number(marker.grow)) ? Number(marker.grow) : null,
    self: marker.self === true,
    color: typeof marker.color === 'string' ? marker.color.slice(0, 32) : null,
    steamId: typeof marker.steamId === 'string'
      ? marker.steamId.slice(0, 40)
      : (typeof marker.steamid === 'string' ? marker.steamid.slice(0, 40) : ''),
    kind: normalizeDinoKind(
      marker.kind_long !== undefined ? marker.kind_long : marker.kind
    ),
    vitals: normalizeVitals(marker.vitals)
  };
}

function normalizeDinoKind(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return 'unknown';
  if (raw.indexOf('carn') === 0 || raw === 'c') return 'carnivore';
  if (raw.indexOf('herb') === 0 || raw === 'h') return 'herbivore';
  if (raw.indexOf('omni') === 0 || raw.indexOf('omni') >= 0 || raw === 'o') return 'omnivore';
  return 'unknown';
}

function mapHotkeysPayload(source) {
  const map = source && source.map && typeof source.map === 'object' && !Array.isArray(source.map)
    ? source.map : {};
  const raw = map.hotkeys && typeof map.hotkeys === 'object' ? map.hotkeys : {};
  const fallback = source && source.hotkeys && typeof source.hotkeys === 'object' ? source.hotkeys : {};
  const pick = (key, def) => {
    const value = raw[key] !== undefined ? raw[key] : fallback[key];
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 12) : def;
  };
  return {
    follow: pick('follow', 'F1'),
    zoom_out: pick('zoom_out', '-'),
    zoom_in: pick('zoom_in', '+'),
    big_map: pick('big_map', 'M')
  };
}

function normalizeSelected(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const teleport = raw.teleport && typeof raw.teleport === 'object' ? raw.teleport : {};
  const teleState = String(teleport.state || '').toLowerCase();
  const growthValue = raw.growth !== undefined ? raw.growth : raw.grow;
  const growthRaw = growthValue !== null && growthValue !== undefined ? Number(growthValue) : NaN;
  const topList = Array.isArray(raw.topSpecies) ? raw.topSpecies : [];
  const topFirst = topList[0] && typeof topList[0] === 'object' ? topList[0] : {};
  const playtime = typeof raw.playtime === 'string'
    ? raw.playtime.slice(0, 32)
    : (Number.isFinite(Number(raw.playtimeHours)) ? `${Math.round(Number(raw.playtimeHours))} ч` : '');
  const topMinutes = Number.isFinite(Number(topFirst.minutes)) ? Math.round(Number(topFirst.minutes)) : null;
  const topKills = Number.isFinite(Number(topFirst.kills)) ? Math.round(Number(topFirst.kills)) : null;
  return {
    steamId: typeof raw.steamId === 'string' ? raw.steamId.slice(0, 40) : '',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 64) : '',
    dino: typeof raw.dino === 'string' ? raw.dino.slice(0, 64) : '',
    species: typeof raw.species === 'string'
      ? raw.species.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '')
      : '',
    growth: Number.isFinite(growthRaw) ? Math.round(clampNumber(growthRaw, 0, 100)) : null,
    kind: normalizeDinoKind(raw.kind_long !== undefined ? raw.kind_long : raw.kind),
    kills: Number.isFinite(Number(raw.kills)) ? Math.max(0, Math.round(Number(raw.kills))) : 0,
    deaths: Number.isFinite(Number(raw.deaths)) ? Math.max(0, Math.round(Number(raw.deaths))) : 0,
    kd: Number.isFinite(Number(raw.kd)) ? Math.max(0, Number(raw.kd)) : 0,
    playtime,
    top_species: typeof raw.top_species === 'string'
      ? raw.top_species.slice(0, 64)
      : (typeof topFirst.dino === 'string' ? topFirst.dino.slice(0, 64) : ''),
    top_minutes: topMinutes,
    top_kills: topKills,
    avatar: typeof raw.avatar === 'string' ? raw.avatar.slice(0, 300) : '',
    self: raw.self === true,
    teleport: {
      state: teleState === 'sent' || teleState === 'error' ? teleState : 'idle',
      error: typeof teleport.error === 'string' && teleport.error
        ? teleport.error.slice(0, 160)
        : (typeof teleport.message === 'string' ? teleport.message.slice(0, 160) : ''),
      ttl: Number.isFinite(Number(teleport.ttl))
        ? Math.max(0, Math.min(600, Math.round(Number(teleport.ttl))))
        : null,
      sentAt: Number.isFinite(Number(teleport.sentAt)) ? Number(teleport.sentAt) : 0
    },
    vitals: normalizeVitals(raw.vitals)
  };
}

function normalizeVitals(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of OVERLAY_STAT_ORDER) {
    const value = raw[key];
    out[key] = value === null || value === undefined
      ? null
      : (Number.isFinite(Number(value)) ? clampNumber(value, 0, 1) : null);
  }
  return out;
}

function normalizeSelf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const growthValue = raw.growth !== undefined ? raw.growth
    : (raw.grow !== undefined ? raw.grow : null);
  return {
    steamId: typeof raw.steamId === 'string' ? raw.steamId.slice(0, 40) : '',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 64) : '',
    dino: typeof raw.dino === 'string' ? raw.dino.slice(0, 64) : '',
    species: typeof raw.species === 'string'
      ? raw.species.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '')
      : '',
    growth: growthValue === null || growthValue === undefined
      ? null
      : (Number.isFinite(Number(growthValue)) ? Math.round(clampNumber(growthValue, 0, 100)) : null),
    kind: normalizeDinoKind(raw.kind_long !== undefined ? raw.kind_long : raw.kind),
    vitals: normalizeVitals(raw.vitals)
  };
}

const PARKING_STATES = new Set(['idle', 'starting', 'countdown', 'saving', 'done', 'error']);

function normalizeParking(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const state = PARKING_STATES.has(String(source.state).toLowerCase())
    ? String(source.state).toLowerCase()
    : 'idle';
  const secondsValue = source.seconds !== null && source.seconds !== undefined
    ? Number(source.seconds) : NaN;
  const growValue = source.grow !== null && source.grow !== undefined
    ? Number(source.grow) : NaN;
  return {
    state,
    seconds: Number.isFinite(secondsValue) ? Math.max(0, Math.round(secondsValue)) : 0,
    message: typeof source.message === 'string' ? source.message.slice(0, 400) : '',
    busy: source.busy === true,
    dinoClass: typeof source.dinoClass === 'string' ? source.dinoClass.slice(0, 80) : '',
    grow: Number.isFinite(growValue) ? Math.round(clampNumber(growValue, 0, 100)) : null
  };
}

const PARKED_ACTIONS = new Set(['idle', 'loading', 'done', 'error']);

function normalizeMutationName(value) {
  if (typeof value === 'string') return value.slice(0, 80);
  if (value && typeof value === 'object') {
    const name = value.name || value.title || value.label || value.displayName;
    if (typeof name === 'string') return name.slice(0, 80);
  }
  return '';
}

function normalizeParkedItem(raw) {
  const item = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const growValue = item.grow !== null && item.grow !== undefined ? Number(item.grow) : NaN;
  const rebirths = Number.isFinite(Number(item.rebirths)) ? Math.max(0, Math.round(Number(item.rebirths))) : 0;
  const primeValue = item.prime === true
    ? true
    : (Number.isFinite(Number(item.prime)) && Number(item.prime) > 0
      ? Math.round(Number(item.prime))
      : false);
  const mutations = Array.isArray(item.mutations)
    ? item.mutations.map(normalizeMutationName).filter(Boolean).slice(0, 24)
    : [];
  const fx = Number(item.fx);
  const fy = Number(item.fy);
  return {
    id: typeof item.id === 'string' ? item.id.slice(0, 64) : String(item.id !== undefined ? item.id : '').slice(0, 64),
    dino: typeof item.dino === 'string' ? item.dino.slice(0, 80) : '',
    dinoClass: typeof item.dinoClass === 'string' ? item.dinoClass.slice(0, 80) : '',
    species: typeof item.species === 'string'
      ? item.species.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '')
      : '',
    kind: normalizeDinoKind(item.kind_long !== undefined ? item.kind_long : item.kind),
    grow: Number.isFinite(growValue) ? Math.round(clampNumber(growValue, 0, 100)) : null,
    prime: primeValue,
    rebirths,
    mutations,
    slotName: typeof item.slotName === 'string' ? item.slotName.slice(0, 80) : '',
    dinoLabel: typeof item.dinoLabel === 'string' ? item.dinoLabel.slice(0, 80) : '',
    locked: item.locked === true,
    lockReason: typeof item.lockReason === 'string' ? item.lockReason.slice(0, 160) : '',
    fx: Number.isFinite(fx) ? clampNumber(fx, -1, 2) : null,
    fy: Number.isFinite(fy) ? clampNumber(fy, -1, 2) : null,
    has_location: item.has_location === true,
    wx: Number.isFinite(Number(item.wx)) ? Number(item.wx) : null,
    wy: Number.isFinite(Number(item.wy)) ? Number(item.wy) : null
  };
}

function normalizeParked(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const action = source.action && typeof source.action === 'object' ? source.action : {};
  const actionState = PARKED_ACTIONS.has(String(action.state).toLowerCase())
    ? String(action.state).toLowerCase() : 'idle';
  const items = Array.isArray(source.items) ? source.items : [];
  return {
    available: source.available === true,
    loading: source.loading === true,
    error: typeof source.error === 'string' ? source.error.slice(0, 400) : '',
    action: {
      state: actionState,
      message: typeof action.message === 'string' ? action.message.slice(0, 400) : ''
    },
    items: items.slice(0, 200).map(normalizeParkedItem)
  };
}

function normalizeParkedMarkers(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 200).map((source) => {
    const marker = source && typeof source === 'object' ? source : {};
    const grow = Number(marker.grow);
    return {
      id: typeof marker.id === 'string' ? marker.id.slice(0, 64) : String(marker.id !== undefined ? marker.id : '').slice(0, 64),
      fx: Number.isFinite(Number(marker.fx)) ? clampNumber(Number(marker.fx), -1, 2) : null,
      fy: Number.isFinite(Number(marker.fy)) ? clampNumber(Number(marker.fy), -1, 2) : null,
      dino: typeof marker.dino === 'string' ? marker.dino.slice(0, 80) : '',
      grow: Number.isFinite(grow) ? Math.round(clampNumber(grow, 0, 100)) : null,
      rebirths: Number.isFinite(Number(marker.rebirths)) ? Math.max(0, Math.round(Number(marker.rebirths))) : 0,
      kind: normalizeDinoKind(marker.kind_long !== undefined ? marker.kind_long : marker.kind)
    };
  });
}

const OVERLAY_ACTION_STATES = ['idle', 'loading', 'done', 'error'];

function normalizeOverlayAction(raw) {
  const action = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawState = String(action.state || '').toLowerCase();
  const state = rawState === 'applying'
    ? 'loading'
    : (OVERLAY_ACTION_STATES.indexOf(rawState) >= 0 ? rawState : 'idle');
  return {
    state,
    message: typeof action.message === 'string' ? action.message.slice(0, 400) : ''
  };
}

function normalizeGrowthStop(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const currentValue = source.current;
  const current = currentValue === null || currentValue === undefined || currentValue === ''
    ? null
    : (Number.isFinite(Number(currentValue))
      ? Math.round(clampNumber(Number(currentValue), 0, 100))
      : null);
  return {
    target: Math.round(clampNumber(numberOr(source.target, 0), 0, 100)),
    enabled: source.enabled === true,
    current,
    paused: source.paused === true,
    pending: source.pending === true,
    action: normalizeOverlayAction(source.action)
  };
}

function normalizeTeleportRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const idValue = raw.id;
  const id = idValue === null || idValue === undefined ? '' : String(idValue).slice(0, 96);
  if (!id) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
  const ttlMs = Number.isFinite(Number(raw.ttlMs)) ? Math.max(0, Number(raw.ttlMs)) : 0;
  let expiresAt = Number.isFinite(Number(raw.expiresAt)) ? Number(raw.expiresAt) : 0;
  if (!expiresAt && createdAt && ttlMs) expiresAt = createdAt + ttlMs;
  return {
    id,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 80) : '',
    createdAt,
    ttlMs,
    expiresAt
  };
}

// ---------------------------------------------------------------- style store
// Main owns the appearance of every overlay element (scale, opacity, accent
// colour, teleport geometry, hint anchor, editor snap, smart-mode attachments).
// The file is merged over defaults on load (unknown fields ignored, every value
// clamped) and written atomically to BASE_DIR/overlay_style.json.
const STYLE_ELEMENT_IDS = ['map', 'hud', 'killfeed', 'teleport', 'hint'];
const STYLE_SNAP_MODES = ['grid', 'smart', 'free'];
const STYLE_SCOPE = {
  scale: [50, 200],
  opacity: [20, 100],
  grid: [4, 64]
};

function styleRound(value, digits) {
  const factor = Math.pow(10, digits === undefined ? 3 : digits);
  return Math.round(Number(value) * factor) / factor;
}

// null / undefined / '' / booleans are "not a number" (Number(null) === 0 would
// otherwise silently clamp to the lower bound); numeric strings are accepted.
function styleFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function styleBool(value, fallback) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

// null when the value is not a recognisable boolean (patch validation).
function styleBoolOrNull(value) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

function validStyleElementId(id) {
  return typeof id === 'string' && STYLE_ELEMENT_IDS.indexOf(id) >= 0;
}

function defaultStyleElement(id) {
  if (id === 'teleport') {
    return {
      enabled: true,
      scale: 100,
      opacity: 100,
      color: null,
      x: null,
      y: null,
      width: TELEPORT_WIDTH,
      height: TELEPORT_HEIGHT,
      attach: null
    };
  }
  if (id === 'hint') {
    return { enabled: true, scale: 100, opacity: 100, color: null, fx: 0.5, fy: 0.012, attach: null };
  }
  return { enabled: true, scale: 100, opacity: 100, color: null, attach: null };
}

function defaultOverlayStyle() {
  const elements = {};
  for (const id of STYLE_ELEMENT_IDS) elements[id] = defaultStyleElement(id);
  return { snap_mode: 'free', grid_size: 16, elements };
}

// attach is null or {to: other element id, dx, dy} with the offsets stored as
// given (the editor computes them; main only validates / persists them).
function normalizeAttach(raw, element) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const to = typeof raw.to === 'string' ? raw.to : '';
  if (!validStyleElementId(to) || to === element) return null;
  const dx = styleFiniteNumber(raw.dx);
  const dy = styleFiniteNumber(raw.dy);
  if (dx === null || dy === null) return null;
  return { to, dx, dy };
}

function normalizeStyleElement(id, raw) {
  const def = defaultStyleElement(id);
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const scale = styleFiniteNumber(src.scale);
  const opacity = styleFiniteNumber(src.opacity);
  const out = {
    enabled: src.enabled === undefined || src.enabled === null
      ? def.enabled
      : styleBool(src.enabled, def.enabled),
    scale: scale === null
      ? def.scale
      : Math.round(clampNumber(scale, STYLE_SCOPE.scale[0], STYLE_SCOPE.scale[1])),
    opacity: opacity === null
      ? def.opacity
      : Math.round(clampNumber(opacity, STYLE_SCOPE.opacity[0], STYLE_SCOPE.opacity[1])),
    color: normalizeHexColor(src.color, null)
  };
  if (id === 'teleport') {
    const x = styleFiniteNumber(src.x);
    const y = styleFiniteNumber(src.y);
    const width = styleFiniteNumber(src.width);
    const height = styleFiniteNumber(src.height);
    out.x = x === null ? null : Math.round(x);
    out.y = y === null ? null : Math.round(y);
    out.width = width === null
      ? def.width
      : Math.round(clampNumber(width, TELEPORT_MIN_WIDTH, TELEPORT_MAX_WIDTH));
    out.height = height === null
      ? def.height
      : Math.round(clampNumber(height, TELEPORT_MIN_HEIGHT, TELEPORT_MAX_HEIGHT));
  }
  if (id === 'hint') {
    const fx = styleFiniteNumber(src.fx);
    const fy = styleFiniteNumber(src.fy);
    out.fx = fx === null ? def.fx : styleRound(clampNumber(fx, 0, 1), 5);
    out.fy = fy === null ? def.fy : styleRound(clampNumber(fy, 0, 1), 5);
  }
  out.attach = normalizeAttach(src.attach, id);
  return out;
}

function normalizeOverlayStyle(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawElements = src.elements && typeof src.elements === 'object' && !Array.isArray(src.elements)
    ? src.elements : {};
  const grid = styleFiniteNumber(src.grid_size);
  const out = {
    snap_mode: STYLE_SNAP_MODES.indexOf(src.snap_mode) >= 0 ? src.snap_mode : 'free',
    grid_size: grid === null
      ? 16
      : Math.round(clampNumber(grid, STYLE_SCOPE.grid[0], STYLE_SCOPE.grid[1])),
    elements: {}
  };
  for (const id of STYLE_ELEMENT_IDS) out.elements[id] = normalizeStyleElement(id, rawElements[id]);
  return out;
}

function loadOverlayStyle() {
  try {
    if (!fs.existsSync(overlayStylePath)) return defaultOverlayStyle();
    const raw = fs.readFileSync(overlayStylePath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return defaultOverlayStyle();
    return normalizeOverlayStyle(data);
  } catch (err) {
    log('overlay style load failed, using defaults', err && err.message ? err.message : String(err));
    return defaultOverlayStyle();
  }
}

function writeOverlayStyleNow() {
  if (styleSaveTimer) {
    clearTimeout(styleSaveTimer);
    styleSaveTimer = null;
  }
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
    const json = JSON.stringify(overlayStyle, null, 2) + '\n';
    const tmp = overlayStylePath + '.tmp';
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, overlayStylePath);
    log('overlay style written', {
      path: overlayStylePath,
      snap_mode: overlayStyle.snap_mode,
      grid_size: overlayStyle.grid_size
    });
  } catch (err) {
    log('overlay style write failed', err && err.message ? err.message : String(err));
  }
}

// final drag commits / style buttons write immediately; intermediate drag
// frames are coalesced so overlay_style.json is not rewritten on every move.
function scheduleStylePersist(immediate) {
  if (styleSaveTimer) {
    clearTimeout(styleSaveTimer);
    styleSaveTimer = null;
  }
  if (immediate === true) {
    writeOverlayStyleNow();
    return;
  }
  styleSaveTimer = setTimeout(() => {
    styleSaveTimer = null;
    writeOverlayStyleNow();
  }, STYLE_SAVE_DEBOUNCE_MS);
}

function flushStylePersist() {
  if (styleSaveTimer) writeOverlayStyleNow();
}

const overlayStyle = loadOverlayStyle();
log('overlay style loaded', {
  path: overlayStylePath,
  snap_mode: overlayStyle.snap_mode,
  grid_size: overlayStyle.grid_size
});

function styleElement(id) {
  return overlayStyle.elements[id] || defaultStyleElement(id);
}

// Backend toggle flags exposed in overlay_state.json (map.minimap_disabled,
// hud.enabled, killfeed.enabled). Missing flags mean "enabled" so an older host
// keeps working. teleport/hint have no backend toggle.
function backendElementEnabled(state, id) {
  const source = state && typeof state === 'object' ? state : {};
  if (id === 'map') {
    const map = source.map && typeof source.map === 'object' ? source.map : {};
    return map.minimap_disabled !== true;
  }
  if (id === 'hud') {
    const hud = source.hud && typeof source.hud === 'object' ? source.hud : {};
    return hud.enabled !== false;
  }
  if (id === 'killfeed') {
    const feed = source.killfeed && typeof source.killfeed === 'object' ? source.killfeed : {};
    return feed.enabled !== false;
  }
  return true;
}

// Effective enabled = style.enabled && backend enabled (teleport/hint: style only).
function elementEffectiveEnabled(id, state) {
  const style = styleElement(id);
  if (id === 'map' || id === 'hud' || id === 'killfeed') {
    return Boolean(style.enabled && backendElementEnabled(state, id));
  }
  return Boolean(style.enabled);
}

function defaultColorForElement(id, colors, state) {
  const palette = colors || overlayColors(state || overlayState);
  if (id === 'map') return palette.map_stats;
  if (id === 'hud') return palette.hud;
  if (id === 'killfeed') return palette.killfeed;
  return DEFAULT_ACCENT_COLOR;
}

// Style colour is primary; null falls back to the backend-provided colour
// (which itself falls back to the palette default).
function effectiveElementColor(id, state, colors) {
  const style = styleElement(id);
  return style.color || defaultColorForElement(id, colors, state);
}

function elementAppearance(id, state, colors) {
  const style = styleElement(id);
  const editorOn = editorActiveOrRequested();
  const enabled = elementEffectiveEnabled(id, state);
  return {
    scale: style.scale,
    opacity: style.opacity,
    color: effectiveElementColor(id, state, colors),
    enabled,
    editor_preview: editorOn,
    editor_disabled: editorOn && !enabled
  };
}

// Window opacity = style.opacity/100, multiplied by 0.55 while a disabled
// element is shown dimmed for the editor preview.
function effectiveElementOpacity(id, state, editorOn) {
  const style = styleElement(id);
  const isEditor = editorOn === undefined ? editorActiveOrRequested() : Boolean(editorOn);
  const enabled = elementEffectiveEnabled(id, state);
  const dim = isEditor && !enabled ? 0.55 : 1;
  return styleRound(clampNumber(style.opacity, STYLE_SCOPE.opacity[0], STYLE_SCOPE.opacity[1]) / 100 * dim, 3);
}

function setWindowOpacity(target, opacity, key) {
  if (!target || target.isDestroyed()) return;
  const value = styleRound(clampNumber(opacity, 0, 1), 3);
  try {
    target.setOpacity(value);
  } catch (err) {
    log(`overlay ${key} setOpacity failed`, err && err.message ? err.message : String(err));
  }
}

function applyOverlayOpacity(state, mapPayload) {
  const source = state && typeof state === 'object' ? state : (overlayState || {});
  const editorOn = editorActiveOrRequested();
  const map = mapPayload || overlayMapPayload(source);
  if (mapWin && !mapWin.isDestroyed()) {
    // The big map is the launcher menu: style must not tint it. In the editor
    // the map is always the normal minimap, so the style opacity applies.
    const opacity = map.big_map ? 1 : (map.visible ? effectiveElementOpacity('map', source, editorOn) : 1);
    setWindowOpacity(mapWin, opacity, 'map');
  }
  if (hudWin && !hudWin.isDestroyed()) {
    const hud = overlayHudPayload(source);
    setWindowOpacity(hudWin, hud.visible ? effectiveElementOpacity('hud', source, editorOn) : 1, 'hud');
  }
  if (feedWin && !feedWin.isDestroyed()) {
    const feed = overlayKillfeedPayload(source);
    setWindowOpacity(feedWin, feed.visible ? effectiveElementOpacity('killfeed', source, editorOn) : 1, 'killfeed');
  }
}

// enabled toggles for map/hud/killfeed are mirrored to the Python host so its
// visibility/minimap logic agrees with the style file. Colours are never
// synced: the style colour is primary, null falls back to backend colours.
function syncBackendEnabled(element, enabled) {
  let payload = null;
  if (element === 'map') payload = { cmd: 'set_disable_minimap', args: { value: enabled !== true } };
  else if (element === 'hud') payload = { cmd: 'set_hud_enabled', args: { value: enabled === true } };
  else if (element === 'killfeed') payload = { cmd: 'set_killfeed_enabled', args: { value: enabled === true } };
  if (!payload) return;
  try {
    Promise.resolve(deliverCommand(payload)).then((result) => {
      log('style enabled synced to backend', {
        element,
        enabled: enabled === true,
        ok: Boolean(result && result.ok),
        transport: result && result.transport
      });
    }).catch((err) => {
      log('style enabled sync failed', element, err && err.message ? err.message : String(err));
    });
  } catch (err) {
    log('style enabled sync failed', element, err && err.message ? err.message : String(err));
  }
}

// Heatmap comes from the Python host as map.heatmap:
//   { enabled, available, loading, error, cells: [[fx, fy, w], ...] }
// Normalise/validate it here so the map renderer can trust every cell: finite
// fx/fy inside 0..1 (out-of-range cells are dropped, not pinned to an edge),
// finite w clamped to 0..1, at most 1000 cells, always plain [fx, fy, w]
// arrays. The object is always included, even when disabled/unavailable/empty,
// so the renderer can cleanly clear its canvas and read enabled/loading/error.
function normalizeHeatmapCell(cell) {
  if (!Array.isArray(cell) || cell.length < 3) return null;
  const fx = cell[0];
  const fy = cell[1];
  const w = cell[2];
  if (typeof fx !== 'number' || typeof fy !== 'number' || typeof w !== 'number') return null;
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(w)) return null;
  if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
  return [fx === 0 ? 0 : fx, fy === 0 ? 0 : fy, clampNumber(w, 0, 1)];
}

function normalizeHeatmap(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawCells = Array.isArray(source.cells) ? source.cells : [];
  const cells = [];
  for (let i = 0; i < rawCells.length && cells.length < OVERLAY_HEATMAP_MAX_CELLS; i += 1) {
    const cell = normalizeHeatmapCell(rawCells[i]);
    if (cell) cells.push(cell);
  }
  return {
    enabled: source.enabled === true,
    available: source.available === true,
    loading: source.loading === true,
    error: typeof source.error === 'string' ? source.error.slice(0, OVERLAY_HEATMAP_ERROR_MAX) : '',
    cells
  };
}

function overlayMapPayload(state) {
  const source = state && typeof state === 'object' ? state : {};
  const map = source.map && typeof source.map === 'object' ? source.map : {};
  const colors = overlayColors(source);
  const editorOn = editorActiveOrRequested();
  const mapStyle = styleElement('map');
  const hintStyle = styleElement('hint');
  const effectiveEnabled = elementEffectiveEnabled('map', source);
  const bigMap = !editorOn && map.big_map === true;
  const gameOnly = source.game_only === true;
  const gameActive = source.game_active !== false;
  // Editor preview always shows the normal map, even with game_only on, the
  // minimap disabled in the backend or the style element switched off.
  // The big map/menu owns the screen: while it is open game_only/game_active
  // must not mask it (the user is in a menu, not necessarily in the game
  // window; the host also reports game_active while the menu is open). As
  // soon as big_map closes, the normal game_only mask applies again.
  // F9 edit/view mode is treated like the menu (the host keeps map.visible
  // true while editing): it must stay on screen while the user drags/resizes
  // it, even with game_only and the focus on the overlay, and even when the
  // normal minimap is disabled (backend disable_minimap only hides the normal
  // minimap). Normal mode: style.enabled only hides the normal minimap.
  const editView = !bigMap && map.edit === true;
  // game_only menu dismissed on blur: keep it hidden until the backend
  // confirms big_map=false (no re-show flash from a stale state tick).
  const dismissedByGameOnly = bigMapDismissed && bigMap && gameOnly;
  const baseVisible = !dismissedByGameOnly && map.visible !== false
    && (bigMap || editView || !gameOnly || gameActive);
  const visible = editorOn ? true : (baseVisible && (effectiveEnabled || bigMap || editView));
  const statsColor = mapStyle.color || colors.map_stats;
  const size = Math.round(clampNumber(numberOr(map.size, mapGeom.size), OVERLAY_MIN_SIZE, OVERLAY_MAX_SIZE));
  const caption = Math.round(clampNumber(numberOr(map.caption, OVERLAY_DEFAULT_CAPTION), 0, 80));
  const markers = Array.isArray(map.markers) ? map.markers : [];
  const stats = Array.isArray(map.stats) ? map.stats : [];
  return {
    visible,
    base_url: typeof map.base_url === 'string' && map.base_url
      ? map.base_url
      : genomaBase,
    x: intOr(map.x, mapGeom.x),
    y: intOr(map.y, mapGeom.y),
    size,
    caption,
    panel_height: Math.round(clampNumber(numberOr(map.panel_height, 71), 0, 320)),
    map_file: typeof map.map_file === 'string' ? map.map_file : '',
    map_src: resolveMapSource(map.map_file),
    left: clampNumber(numberOr(map.left, 0), 0, 1),
    top: clampNumber(numberOr(map.top, 0), 0, 1),
    zoom: clampNumber(numberOr(map.zoom, 1), 1, 20),
    edit: map.edit === true,
    big_map: bigMap,
    markers: markers.slice(0, 200).map(normalizeMarker),
    stats: stats.slice(0, 8).map(normalizeStat),
    show_stats: map.show_stats !== false,
    position: map.position === 'panel' ? 'panel' : 'caption',
    style: map.style === 'numbers' ? 'numbers' : 'bars',
    stats_color: statsColor,
    editor_preview: editorOn,
    appearance: {
      scale: mapStyle.scale,
      opacity: mapStyle.opacity,
      color: statsColor,
      enabled: effectiveEnabled,
      editor_preview: editorOn,
      editor_disabled: editorOn && !effectiveEnabled
    },
    hint: {
      enabled: hintStyle.enabled,
      fx: hintStyle.fx,
      fy: hintStyle.fy,
      scale: hintStyle.scale,
      opacity: hintStyle.opacity,
      color: hintStyle.color || DEFAULT_ACCENT_COLOR,
      editor_preview: editorOn,
      editor_disabled: editorOn && !hintStyle.enabled
    },
    follow: map.follow === true,
    // The big menu keeps its own camera: forward it separately from the
    // minimap view (left/top/zoom/follow above).
    menu_zoom: map.menu_zoom !== undefined ? map.menu_zoom : map.zoom,
    menu_left: map.menu_left !== undefined ? map.menu_left : map.left,
    menu_top: map.menu_top !== undefined ? map.menu_top : map.top,
    menu_follow: map.menu_follow !== undefined ? map.menu_follow : map.follow,
    // Account/chat, notification-duration and market summary are root fields
    // of overlay_state.json; the map renderer needs them for the Account and
    // Market tabs and the notification settings slider.
    account: source.account && typeof source.account === 'object' ? source.account : undefined,
    notifications: source.notifications && typeof source.notifications === 'object'
      ? source.notifications : undefined,
    market: source.market && typeof source.market === 'object' ? source.market : undefined,
    hotkeys: mapHotkeysPayload(source),
    selected: normalizeSelected(map.selected),
    self: normalizeSelf(map.self),
    parking: normalizeParking(map.parking),
    parked_mode: map.parked_mode === true,
    parked: normalizeParked(map.parked),
    parked_markers: normalizeParkedMarkers(map.parked_markers),
    growth_stop: normalizeGrowthStop(map.growth_stop),
    teleport_action: normalizeOverlayAction(source.teleport_action),
    heatmap: normalizeHeatmap(map.heatmap)
  };
}

function overlayHudPayload(state) {
  const source = state && typeof state === 'object' ? state : {};
  const hud = source.hud && typeof source.hud === 'object' ? source.hud : {};
  const map = source.map && typeof source.map === 'object' ? source.map : {};
  const colors = overlayColors(source);
  const editorOn = editorActiveOrRequested();
  const hudStyle = styleElement('hud');
  const effectiveEnabled = elementEffectiveEnabled('hud', source);
  const effectiveColor = hudStyle.color || colors.hud;
  const rawValues = hud.values && typeof hud.values === 'object' ? hud.values : {};
  const rawStats = hud.stats && typeof hud.stats === 'object' ? hud.stats : {};
  const values = {};
  for (const key of OVERLAY_STAT_ORDER) {
    const rawValue = rawValues[key];
    if (rawValue === null || rawValue === undefined) {
      values[key] = null;
    } else {
      values[key] = Number.isFinite(Number(rawValue)) ? clampNumber(rawValue, 0, 1) : null;
    }
  }
  const hasStatFlags = Object.keys(rawStats).length > 0;
  const stats = {};
  const rows = [];
  for (const key of OVERLAY_STAT_ORDER) {
    const on = hasStatFlags
      ? rawStats[key] === true
      : (key === 'health' || key === 'stamina');
    stats[key] = on;
    if (on) rows.push(key);
  }
  const style = String(hud.style) === 'clean' ? 'clean' : 'panel';
  const width = Math.round(clampNumber(numberOr(hud.width, hudGeom.width), OVERLAY_MIN_HUD_WIDTH, OVERLAY_MAX_HUD_WIDTH));
  const gameOnly = source.game_only === true;
  const gameActive = source.game_active !== false;
  const baseVisible = hud.visible !== false && (!gameOnly || gameActive);
  // Editor preview forces HUD visible even when the style or backend toggle is
  // off (the window is then dimmed by main/renderer); normal mode respects both.
  const visible = editorOn ? true : (baseVisible && effectiveEnabled);
  return {
    visible,
    x: intOr(hud.x, hudGeom.x),
    y: intOr(hud.y, hudGeom.y),
    width,
    height: hudGeom.height,
    style,
    values,
    stats,
    rows,
    launcher_visible: source.launcher_visible !== false,
    edit: map.edit === true,
    game_only: gameOnly,
    game_active: gameActive,
    color: effectiveColor,
    editor_open: editorOn,
    editor_preview: editorOn,
    appearance: {
      scale: hudStyle.scale,
      opacity: hudStyle.opacity,
      color: effectiveColor,
      enabled: effectiveEnabled,
      editor_preview: editorOn,
      editor_disabled: editorOn && !effectiveEnabled
    }
  };
}

function hudEstimateHeight(hud) {
  const rows = Math.max(1, Array.isArray(hud.rows) ? hud.rows.length : 2);
  return hud.style === 'clean'
    ? 10 + OVERLAY_HUD_ROW_PX * rows
    : 34 + OVERLAY_HUD_ROW_PX * rows + 8;
}

// ------------------------------------------------------------------ kill feed
// The Python host sends already-localised dino names and integer growth
// percentages (0..100) or null. The renderer just draws them; newest first.

function feedText(value, maxLength) {
  return typeof value === 'string' ? value.slice(0, maxLength) : '';
}

function feedGrowth(value) {
  if (value === null || value === undefined) return null;
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(clampNumber(number, 0, 100)) : null;
}

function normalizeKillfeedEntry(source, index) {
  const entry = source && typeof source === 'object' ? source : {};
  return {
    id: Number.isFinite(Number(entry.id)) ? Math.round(Number(entry.id)) : index,
    killer: feedText(entry.killer, 48),
    victim: feedText(entry.victim, 48),
    killer_dino: feedText(entry.killer_dino, 48),
    victim_dino: feedText(entry.victim_dino, 48),
    killer_growth: feedGrowth(entry.killer_growth),
    victim_growth: feedGrowth(entry.victim_growth),
    death: entry.death === true,
    self: entry.self === true,
    friend: entry.friend === true
  };
}

function overlayKillfeedPayload(state) {
  const source = state && typeof state === 'object' ? state : {};
  const feed = source.killfeed && typeof source.killfeed === 'object' ? source.killfeed : {};
  const colors = overlayColors(source);
  const editorOn = editorActiveOrRequested();
  const feedStyle = styleElement('killfeed');
  const effectiveEnabled = elementEffectiveEnabled('killfeed', source);
  const effectiveColor = feedStyle.color || colors.killfeed;
  const rawEntries = Array.isArray(feed.entries) ? feed.entries : [];
  const entries = rawEntries.slice(0, OVERLAY_KILLFEED_MAX).map(normalizeKillfeedEntry);
  const style = String(feed.style) === 'clean' ? 'clean' : 'panel';
  const width = Math.round(clampNumber(
    numberOr(feed.width, feedGeom.width),
    OVERLAY_MIN_FEED_WIDTH,
    OVERLAY_MAX_FEED_WIDTH
  ));
  const gameOnly = source.game_only === true;
  const gameActive = source.game_active !== false;
  const baseVisible = feed.visible !== false
    && (entries.length > 0 || style === 'panel')
    && (!gameOnly || gameActive);
  // Editor preview always shows the kill feed (placeholder with zero kills);
  // normal mode additionally honours style.killfeed.enabled + backend flag.
  const visible = editorOn ? true : (baseVisible && effectiveEnabled);
  return {
    visible,
    x: intOr(feed.x, feedGeom.x),
    y: intOr(feed.y, feedGeom.y),
    width,
    height: Math.max(0, feedHeight || feedGeom.height || OVERLAY_FEED_DEFAULT_HEIGHT),
    style,
    show_dino: feed.show_dino === true,
    show_growth: feed.show_growth === true,
    max: Math.round(clampNumber(numberOr(feed.max, 5), 1, OVERLAY_KILLFEED_MAX)),
    entries,
    color: effectiveColor,
    editor_open: editorOn,
    editor_preview: editorOn,
    appearance: {
      scale: feedStyle.scale,
      opacity: feedStyle.opacity,
      color: effectiveColor,
      enabled: effectiveEnabled,
      editor_preview: editorOn,
      editor_disabled: editorOn && !effectiveEnabled
    }
  };
}

function killfeedEstimateHeight(feed) {
  const rows = Math.max(1, Array.isArray(feed.entries) ? feed.entries.length : 1);
  const row = feed.show_dino || feed.show_growth ? 30 : 20;
  return (feed.style === 'clean' ? 6 : 10) + rows * row;
}

// The renderer owns the height; until its first measurement we use an estimate
// (or a small placeholder while the GUI editor is open with zero kills).
function killfeedWindowHeight(feed) {
  const measured = Math.round(numberOr(feedHeight, 0));
  if (measured >= 24) return Math.round(clampNumber(measured, 24, 1200));
  if (feed && Array.isArray(feed.entries) && feed.entries.length) {
    return Math.max(24, killfeedEstimateHeight(feed));
  }
  if (editorRequestedOpen() && !editorSuppressReopen) return 44;
  return 24;
}

// Height of the area below the square map: the compact caption strip (24 px)
// at 100% scale, or the measured 2x2 stats panel. Both are measured by the map
// renderer (overlay:map-extra) because the stats text/bars scale with the map's
// appearance.scale (caption strip: 12 px at 50%, 24 at 100%, 36 at 150%, 48 at
// 200%; panel: 36..140). The two stores are kept separately so switching
// between caption and panel never reuses the other mode's stale measurement;
// until the caption strip is measured it falls back to the state caption (24).
// The map window is always square + this extra area.
function mapExtraTarget(map) {
  const caption = clampNumber(numberOr(map && map.caption, OVERLAY_DEFAULT_CAPTION), 0, 80);
  if (!map || map.show_stats === false
      || !Array.isArray(map.stats) || map.stats.length === 0) {
    return 0;
  }
  if (map && map.position === 'panel') {
    return Math.round(clampNumber(mapPanelExtra, 40, 320));
  }
  const measured = numberOr(mapCaptionExtra, 0);
  return Math.round(clampNumber(measured > 0 ? measured : caption, 0, 320));
}

function mapBigActive() {
  // While the editor is open it always edits the normal minimap window: a
  // stale big-map flag from the host must not keep the full-screen menu or
  // hide the HUD/kill-feed previews.
  if (editorActiveOrRequested()) return false;
  return Boolean(overlayState && overlayState.map && overlayState.map.big_map === true);
}

function mapWindowBounds(map) {
  if (map && map.big_map) {
    // Cover the whole display (including the taskbar area) so no game pixels
    // show through at the bottom. The taskbar is topmost and stays visible.
    const area = screen.getPrimaryDisplay().bounds;
    return { x: area.x, y: area.y, width: area.width, height: area.height };
  }
  const extra = mapExtraTarget(map);
  return {
    x: map.x,
    y: map.y,
    width: map.size,
    height: map.size + extra
  };
}

// ------------------------------------------------------------------- windows
function overlayWebPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
    backgroundThrottling: false
  };
}

function createMapWindow(map) {
  const extra = mapExtraTarget(map);
  const bounds = mapWindowBounds(map);
  const target = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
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
    // The F9 edit/view mode also needs a focusable window so the OS cursor
    // appears and the game releases mouse capture. The GUI editor preview
    // (editor_preview) never focuses the map: that window stays click-through.
    focusable: map.big_map === true || (map.edit === true && map.editor_preview !== true),
    show: false,
    title: OVERLAY_MAP_TITLE,
    webPreferences: overlayWebPreferences()
  });

  mapWin = target;
  mapReady = false;
  mapIgnoreMouse = null;
  mapGeom = { x: map.x, y: map.y, size: map.size, caption: extra };

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    // Non-resizable frameless windows get an implicit minimum track size on
    // Windows that would block programmatic shrinking (HUD content height,
    // map resize handle). Clear it so setSize() can go both ways.
    target.setMinimumSize(1, 1);
  } catch (err) {
    log('overlay map topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(OVERLAY_MAP_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (mapWin !== target || target.isDestroyed()) return;
    mapReady = true;
    const payload = overlayMapPayload(overlayState);
    setOverlayWindowVisible(mapWin, payload.visible, 'map');
    if (payload.big_map) {
      const entering = !mapBigWas;
      mapBigWas = true;
      if (entering) {
        mapBigEnteredAt = Date.now();
        bigMapDismissed = false;
        clearBigMapDismissTimer();
      }
      // Lazy-window path (the menu opened while no map window existed yet):
      // same robust capture as applyMapBounds() — Chromium focus + immediate
      // native assist + timed retries + optional backend focus worker.
      const captured = focusBigMapNow(target, {
        forceAssist: true,
        reason: entering ? 'enter-ready' : 'enter-ready-refocus'
      });
      if (entering) {
        if (captured && captured.ok) log('overlay big map opened (focus captured)');
        scheduleBigMapFocusAttempts(target);
        requestBackendBigMapFocus('enter-ready');
      }
      raiseTeleportWindow();
      raiseNotifyWindow();
    } else if (payload.edit && payload.visible && !payload.editor_preview) {
      // F9 view mode: the normal minimap must be interactive and take focus
      // immediately on its first show so the OS cursor appears and the game
      // releases mouse capture. Later state ticks keep it focused/re-acquire
      // focus in applyMapBounds().
      try {
        setOverlayIgnoreMouse(target, false, 'map');
        if (!target.isFocusable()) target.setFocusable(true);
        if (target.isMinimized()) target.restore();
        target.setAlwaysOnTop(true, 'screen-saver');
        target.show();
        target.moveTop();
        target.focus();
        try {
          app.focus({ steal: true });
        } catch (err) {
          /* ignore */
        }
        assistMapWindowForeground(target);
        mapEditWas = true;
        log('overlay map edit mode entered (F9 view mode: focus captured, click-through=false)');
      } catch (err) {
        log('overlay map edit mode focus failed', err && err.message ? err.message : String(err));
      }
    }
    sendOverlayState();
    log('overlay map ready');
  });

  const trackBounds = () => {
    if (mapWin !== target || target.isDestroyed()) return;
    if (mapBigActive() || mapBigWas) {
      // never persist the full-screen work-area bounds as the map geometry
      scheduleGeomWrite();
      sendEditorState();
      return;
    }
    const bounds = target.getBounds();
    if (bounds.width > OVERLAY_MAX_SIZE) {
      // safety: a transient work-area-sized window is not the map geometry
      scheduleGeomWrite();
      sendEditorState();
      return;
    }
    mapGeom = {
      x: bounds.x,
      y: bounds.y,
      size: bounds.width,
      caption: Math.max(0, bounds.height - bounds.width)
    };
    scheduleGeomWrite();
    sendEditorState();
  };
  target.on('move', trackBounds);
  target.on('resize', trackBounds);
  // The big map grabs focus / moves to the top of the topmost band whenever it
  // opens or is focused; keep an incoming teleport card above it.
  target.on('focus', () => {
    if (overlayState && overlayState.map && overlayState.map.big_map === true) {
      raiseTeleportWindow();
      raiseNotifyWindow();
    }
  });
  // game_only: menu is only for the focused game. Any loss of focus while the
  // big map is open hides it at once and dismisses it in the backend without
  // stealing focus back from whatever the user switched to.
  target.on('blur', () => {
    handleMapBlurForGameOnly(target, 'window-blur');
  });
  target.on('closed', () => {
    if (mapWin !== target) return;
    cancelBigMapFocusAttempts('closed');
    clearBigMapDismissTimer();
    bigMapDismissed = false;
    mapWin = null;
    mapReady = false;
    mapIgnoreMouse = null;
    sendEditorState();
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    if (mapWin !== target) return;
    sendOverlayState();
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('overlay map did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('overlay map render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (mapWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_MAP).catch((err) => {
    log('overlay map load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

function createHudWindow(hud) {
  const height = Math.max(40, hud.height || hudEstimateHeight(hud));
  const target = new BrowserWindow({
    width: hud.width,
    height,
    x: hud.x,
    y: hud.y,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    roundedCorners: false,
    focusable: false,
    show: false,
    title: OVERLAY_HUD_TITLE,
    webPreferences: overlayWebPreferences()
  });

  hudWin = target;
  hudReady = false;
  hudIgnoreMouse = null;
  hudGeom = { x: hud.x, y: hud.y, width: hud.width, height };

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    target.setMinimumSize(1, 1);
  } catch (err) {
    log('overlay hud topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(OVERLAY_HUD_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (hudWin !== target || target.isDestroyed()) return;
    hudReady = true;
    setOverlayWindowVisible(hudWin, overlayHudPayload(overlayState).visible, 'hud');
    sendOverlayState();
    log('overlay hud ready');
  });

  const trackBounds = () => {
    if (hudWin !== target || target.isDestroyed()) return;
    const bounds = target.getBounds();
    hudGeom = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    scheduleGeomWrite();
    sendEditorState();
  };
  target.on('move', trackBounds);
  target.on('resize', trackBounds);
  target.on('closed', () => {
    if (hudWin !== target) return;
    hudWin = null;
    hudReady = false;
    hudIgnoreMouse = null;
    sendEditorState();
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    if (hudWin !== target) return;
    sendOverlayState();
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('overlay hud did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('overlay hud render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (hudWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_HUD).catch((err) => {
    log('overlay hud load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

function createKillfeedWindow(feed) {
  const height = killfeedWindowHeight(feed);
  const target = new BrowserWindow({
    width: feed.width,
    height,
    x: feed.x,
    y: feed.y,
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
    focusable: false,
    show: false,
    title: OVERLAY_KILLFEED_TITLE,
    webPreferences: overlayWebPreferences()
  });

  feedWin = target;
  feedReady = false;
  feedIgnoreMouse = null;
  feedGeom = { x: feed.x, y: feed.y, width: feed.width, height };
  if (!feedHeight) feedHeight = height;

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    target.setMinimumSize(1, 1);
    // The kill feed is never interactive outside the GUI editor.
    target.setIgnoreMouseEvents(true, { forward: true });
  } catch (err) {
    log('overlay killfeed topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(OVERLAY_KILLFEED_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (feedWin !== target || target.isDestroyed()) return;
    feedReady = true;
    const payload = overlayKillfeedPayload(overlayState);
    setOverlayWindowVisible(feedWin, payload.visible || editorActiveOrRequested(), 'killfeed');
    sendOverlayState();
    log('overlay killfeed ready');
  });

  const trackBounds = () => {
    if (feedWin !== target || target.isDestroyed()) return;
    const bounds = target.getBounds();
    feedGeom = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    scheduleGeomWrite();
    sendEditorState();
  };
  target.on('move', trackBounds);
  target.on('resize', trackBounds);
  target.on('closed', () => {
    if (feedWin !== target) return;
    feedWin = null;
    feedReady = false;
    feedIgnoreMouse = null;
    sendEditorState();
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    if (feedWin !== target) return;
    sendOverlayState();
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('overlay killfeed did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('overlay killfeed render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (feedWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_KILLFEED).catch((err) => {
    log('overlay killfeed load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

// ------------------------------------------------------------ teleport card
// Incoming teleport request (root overlay_state.teleport_request). The card is
// created lazily, stays non-focusable and only becomes clickable while a
// request is on screen (otherwise it is click-through, even when hidden).
// Geometry is style-owned: width/height and x/y from style.elements.teleport,
// auto bottom-right of the work area when x/y are null, always clamped to it.
function teleportWindowBounds() {
  const area = editorWorkArea();
  const style = styleElement('teleport');
  const width = Math.round(clampNumber(style.width, TELEPORT_MIN_WIDTH, TELEPORT_MAX_WIDTH));
  const height = Math.round(clampNumber(style.height, TELEPORT_MIN_HEIGHT, TELEPORT_MAX_HEIGHT));
  const defaultX = area.x + area.width - width - TELEPORT_MARGIN;
  const defaultY = area.y + area.height - height - TELEPORT_MARGIN;
  const rawX = style.x === null || style.x === undefined ? defaultX : Math.round(Number(style.x));
  const rawY = style.y === null || style.y === undefined ? defaultY : Math.round(Number(style.y));
  const x = Math.round(clampNumber(rawX, area.x, Math.max(area.x, area.x + area.width - width)));
  const y = Math.round(clampNumber(rawY, area.y, Math.max(area.y, area.y + area.height - height)));
  return { x, y, width, height };
}

// Accept hotkey label: root overlay_state.teleport_hotkey (task-44), then the
// launcher state bind, then the factory default "Y".
function teleportHotkey(state) {
  const source = state && typeof state === 'object' ? state : {};
  const fromOverlay = typeof source.teleport_hotkey === 'string' ? source.teleport_hotkey.trim() : '';
  if (fromOverlay) return fromOverlay.slice(0, 24);
  const launcherHotkeys = lastState && lastState.hotkeys && typeof lastState.hotkeys === 'object'
    ? lastState.hotkeys : {};
  const fromLauncher = typeof launcherHotkeys.accept_teleport === 'string'
    ? launcherHotkeys.accept_teleport.trim() : '';
  if (fromLauncher) return fromLauncher.slice(0, 24);
  return 'Y';
}

// Editor preview placeholder request: rendered as a live-looking card so its
// appearance/geometry can be edited; the renderer never responds to this id.
function editorPreviewTeleportRequest() {
  const now = Date.now();
  if (!teleportPreviewStamp || now - teleportPreviewStamp > 300000) teleportPreviewStamp = now;
  return {
    id: TELEPORT_PREVIEW_ID,
    name: TELEPORT_PREVIEW_NAME,
    createdAt: teleportPreviewStamp,
    ttlMs: TELEPORT_PREVIEW_TTL_MS,
    expiresAt: teleportPreviewStamp + TELEPORT_PREVIEW_TTL_MS
  };
}

function teleportPayload(state) {
  const source = state && typeof state === 'object' ? state : {};
  const editorOn = editorActiveOrRequested();
  const style = styleElement('teleport');
  const real = normalizeTeleportRequest(source.teleport_request);
  const enabled = Boolean(style.enabled);
  let request = null;
  if (editorOn) {
    // Editor: always a card to look at — the real pending request if any,
    // otherwise the preview placeholder (even when the element is disabled).
    request = real || editorPreviewTeleportRequest();
  } else if (real && enabled) {
    // Normal mode: only a real pending request, and only while enabled.
    request = real;
  }
  const base = {
    request,
    preview: editorOn,
    hotkey: teleportHotkey(source),
    appearance: {
      scale: style.scale,
      opacity: style.opacity,
      color: style.color || DEFAULT_ACCENT_COLOR,
      enabled,
      editor_preview: editorOn,
      editor_disabled: editorOn && !enabled
    }
  };
  if (!request) return base;
  // Raw request fields at the top level plus a `request` alias: overlay-ui's
  // teleport.js accepts either shape.
  return Object.assign({}, request, base);
}

function sendTeleportPayload(force) {
  if (!teleportReady || !teleportWin || teleportWin.isDestroyed()) return;
  const payload = teleportPayload(overlayState);
  // The key covers appearance, preview flag and hotkey too, so style edits in
  // the editor push a fresh payload even though the request id is unchanged.
  const key = stableStringify(payload);
  if (!force && key === teleportSentKey) return;
  teleportSentKey = key;
  overlaySend(teleportWin, 'teleport:state', payload);
  log('overlay teleport payload', payload.request
    ? { id: payload.request.id, name: payload.request.name, preview: payload.preview }
    : 'none');
}

function createTeleportWindow() {
  const bounds = teleportWindowBounds();
  const target = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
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
    focusable: false,
    show: false,
    title: OVERLAY_TELEPORT_TITLE,
    webPreferences: overlayWebPreferences()
  });

  teleportWin = target;
  teleportReady = false;
  teleportIgnoreMouse = null;
  teleportSentKey = null;

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    target.setMinimumSize(1, 1);
    // Hidden by default; buttons only become clickable while the card is shown.
    target.setIgnoreMouseEvents(true, { forward: true });
    teleportIgnoreMouse = true;
  } catch (err) {
    log('overlay teleport topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(OVERLAY_TELEPORT_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (teleportWin !== target || target.isDestroyed()) return;
    teleportReady = true;
    log('overlay teleport ready');
    applyTeleportState(overlayState);
    sendTeleportPayload(true);
  });
  target.on('closed', () => {
    if (teleportWin !== target) return;
    teleportWin = null;
    teleportReady = false;
    teleportIgnoreMouse = null;
    teleportShownId = null;
    teleportSentKey = null;
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    if (teleportWin !== target) return;
    sendTeleportPayload(true);
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('overlay teleport did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('overlay teleport render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (teleportWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_TELEPORT).catch((err) => {
    log('overlay teleport load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

function hideTeleportWindow() {
  teleportShownId = null;
  const target = teleportWin;
  if (!target || target.isDestroyed()) return;
  try {
    if (target.isVisible()) {
      target.hide();
      log('overlay teleport hidden');
    }
    if (teleportIgnoreMouse !== true) {
      target.setIgnoreMouseEvents(true, { forward: true });
      teleportIgnoreMouse = true;
    }
    // Never leave a stale style opacity on a hidden window.
    setWindowOpacity(target, 1, 'teleport');
  } catch (err) {
    log('overlay teleport hide failed', err && err.message ? err.message : String(err));
  }
}

// The GUI editor window must stay above every overlay preview (including the
// teleport card). It is shown/focused on open; this re-raises it without
// stealing focus when the card or the big map bumps the topmost band.
function raiseEditorWindow() {
  const target = editorWin;
  if (!target || target.isDestroyed() || !target.isVisible()) return;
  try {
    target.setAlwaysOnTop(true, 'screen-saver');
    target.moveTop();
  } catch (err) {
    log('editor raise failed', err && err.message ? err.message : String(err));
  }
}

// Keeps an incoming teleport card above the full-screen big map/menu: the big
// map takes focus and moves to the top of the topmost band whenever it opens or
// is focused, which would otherwise bury the card. In the editor the card is a
// preview and the editor itself stays on top.
function raiseTeleportWindow() {
  const target = teleportWin;
  if (!target || target.isDestroyed() || !teleportReady) return;
  if (editorActiveOrRequested()) {
    try {
      if (!target.isVisible() && teleportPayload(overlayState || {}).request) target.showInactive();
    } catch (err) {
      /* ignore */
    }
    raiseEditorWindow();
    return;
  }
  const payload = teleportPayload(overlayState || {});
  if (!payload.request || !payload.appearance.enabled) return;
  try {
    if (!target.isVisible()) {
      target.showInactive();
      log('overlay teleport shown', {
        raised: true,
        preview: false,
        id: payload.request.id,
        name: payload.request.name
      });
    }
    target.setAlwaysOnTop(true, 'screen-saver');
    target.moveTop();
  } catch (err) {
    log('overlay teleport raise failed', err && err.message ? err.message : String(err));
  }
}

function applyTeleportState(state) {
  const source = state && typeof state === 'object' ? state : {};
  const editorOn = editorActiveOrRequested();
  const style = styleElement('teleport');
  const real = normalizeTeleportRequest(source.teleport_request);
  // Shown in the editor as a (possibly dimmed) preview regardless of the real
  // request or the enabled toggle; in normal mode only for a real pending
  // request while the element is enabled. Never hidden by the big map.
  const wantShow = editorOn || Boolean(real && style.enabled);
  if (!wantShow) {
    hideTeleportWindow();
    sendTeleportPayload(false);
    return;
  }
  if (!teleportWin || teleportWin.isDestroyed()) createTeleportWindow();
  const target = teleportWin;
  if (!target || target.isDestroyed() || !teleportReady) return;
  const want = teleportWindowBounds();
  try {
    const bounds = target.getBounds();
    if (bounds.x !== want.x || bounds.y !== want.y
      || bounds.width !== want.width || bounds.height !== want.height) {
      target.setBounds(want);
    }
  } catch (err) {
    log('overlay teleport bounds failed', err && err.message ? err.message : String(err));
  }
  try {
    if (target.isMinimized()) target.restore();
    target.setAlwaysOnTop(true, 'screen-saver');
    if (!target.isVisible()) {
      target.showInactive();
      log('overlay teleport shown', {
        preview: editorOn,
        id: real ? real.id : TELEPORT_PREVIEW_ID,
        name: real ? real.name : TELEPORT_PREVIEW_NAME
      });
    }
    setWindowOpacity(target, effectiveElementOpacity('teleport', source, editorOn), 'teleport');
    if (editorOn) {
      // Editor preview: the card sits behind the editor (which owns the screen
      // and the holes) and stays click-through; disabled previews are dimmed by
      // the opacity above plus the renderer's editor-disabled class.
      if (teleportIgnoreMouse !== true) {
        target.setIgnoreMouseEvents(true, { forward: true });
        teleportIgnoreMouse = true;
      }
      raiseEditorWindow();
    } else {
      // Above the big map/menu and any other overlay.
      target.moveTop();
      if (teleportIgnoreMouse !== false) {
        target.setIgnoreMouseEvents(false);
        teleportIgnoreMouse = false;
        log('overlay teleport click-through=false');
      }
    }
  } catch (err) {
    log('overlay teleport show failed', err && err.message ? err.message : String(err));
  }
  sendTeleportPayload(false);
}

// ------------------------------------------------------- chat notifications
// Root overlay_state.notifications = {duration: seconds (5..120),
//   items:[{id,type:'chat',title,text,steamId,avatar,createdAt(ms),ttlMs}]}.
// Main normalizes the list for the toast renderer: newest first, only active
// items (expiresAt > now), expiresAt = createdAt + ttlMs. Malformed entries are
// dropped instead of being forwarded. `duration` is always included so the
// renderer can use it as a fallback TTL; there is no settings text on screen.
function normalizeNotifyPayload(state, now) {
  const source = state && typeof state === 'object' ? state : {};
  const raw = source.notifications && typeof source.notifications === 'object'
    ? source.notifications : {};
  const rawDuration = Number(raw.duration);
  const duration = raw.duration === null || raw.duration === undefined || raw.duration === ''
    || !Number.isFinite(rawDuration)
    ? NOTIFY_DEFAULT_DURATION
    : Math.round(clampNumber(rawDuration, NOTIFY_MIN_DURATION, NOTIFY_MAX_DURATION));
  const stamp = Number.isFinite(now) ? now : Date.now();
  const list = Array.isArray(raw.items) ? raw.items : [];
  const items = [];
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = item.id === null || item.id === undefined ? '' : String(item.id).trim();
    if (!id || seen.has(id)) continue;
    let createdAt = Number(item.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0) {
      createdAt = stamp;
    } else if (createdAt < 1e12) {
      // Tolerate epoch seconds; the host writes epoch milliseconds.
      createdAt *= 1000;
    }
    let ttlMs = Number(item.ttlMs);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) ttlMs = duration * 1000;
    ttlMs = Math.round(clampNumber(ttlMs, 100, 3600000));
    const expiresAt = createdAt + ttlMs;
    if (expiresAt <= stamp) continue; // already expired: never show
    seen.add(id);
    items.push({
      id,
      type: typeof item.type === 'string' && item.type ? item.type.slice(0, 32) : 'chat',
      title: typeof item.title === 'string' ? item.title : '',
      text: typeof item.text === 'string' ? item.text : '',
      steamId: item.steamId === null || item.steamId === undefined ? '' : String(item.steamId),
      avatar: typeof item.avatar === 'string' ? item.avatar : '',
      createdAt: Math.round(createdAt),
      ttlMs,
      expiresAt
    });
  }
  // Newest first (top of the stack). Array.prototype.sort is stable, so items
  // with the same createdAt keep the backend order.
  items.sort((a, b) => b.createdAt - a.createdAt);
  return { duration, items };
}

function notifyPayload(state) {
  return normalizeNotifyPayload(state, Date.now());
}

// Top-right of the primary work area: right-24, top-24. Width is fixed (~360);
// height follows the measured content (min 64, max 480) and is always anchored
// to the top, so the stack grows downward.
function notifyWindowBounds(height) {
  const area = editorWorkArea();
  const width = NOTIFY_WIDTH;
  const h = Math.round(clampNumber(height, NOTIFY_MIN_HEIGHT, NOTIFY_MAX_HEIGHT));
  const x = Math.max(area.x, Math.round(area.x + area.width - width - NOTIFY_MARGIN));
  const y = Math.round(area.y + NOTIFY_MARGIN);
  return { x, y, width, height: h };
}

function cancelNotifyExpiry() {
  if (notifyExpiryTimer) {
    clearTimeout(notifyExpiryTimer);
    notifyExpiryTimer = null;
  }
}

// The renderer removes cards at their own expiresAt, but if overlay_state.json
// stops changing (e.g. backend stalled) main still has to drop expired cards
// and hide the window. One timer for the earliest expiresAt is enough: when it
// fires the whole payload is re-evaluated and the next timer is armed.
function scheduleNotifyExpiry(items) {
  cancelNotifyExpiry();
  if (!Array.isArray(items) || !items.length) return;
  let earliest = Infinity;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && Number.isFinite(item.expiresAt) && item.expiresAt < earliest) earliest = item.expiresAt;
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.max(10, earliest - Date.now() + NOTIFY_EXPIRY_GRACE_MS);
  notifyExpiryTimer = setTimeout(() => {
    notifyExpiryTimer = null;
    if (shuttingDown) return;
    if (!notifyWin || notifyWin.isDestroyed()) return;
    try {
      applyNotifyState(overlayState || {});
    } catch (err) {
      log('overlay notify expiry failed', err && err.stack ? err.stack : String(err));
    }
  }, delay);
  if (notifyExpiryTimer && typeof notifyExpiryTimer.unref === 'function') notifyExpiryTimer.unref();
}

function sendNotifyPayload(force, payloadArg) {
  if (!notifyReady || !notifyWin || notifyWin.isDestroyed()) return;
  const payload = payloadArg || notifyPayload(overlayState);
  const key = stableStringify(payload);
  if (!force && key === notifySentKey) return;
  notifySentKey = key;
  overlaySend(notifyWin, 'notify:state', payload);
  log('overlay notify payload', {
    duration: payload.duration,
    count: payload.items.length,
    ids: payload.items.slice(0, 5).map((item) => item.id)
  });
}

function createNotifyWindow() {
  const bounds = notifyWindowBounds(NOTIFY_MAX_HEIGHT);
  const target = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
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
    focusable: false,
    show: false,
    title: OVERLAY_NOTIFY_TITLE,
    webPreferences: overlayWebPreferences()
  });

  notifyWin = target;
  notifyReady = false;
  notifyIgnoreMouse = null;
  notifySentKey = null;
  notifyHeight = NOTIFY_MAX_HEIGHT;

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    target.setMinimumSize(1, 1);
    // Always click-through, without forwarding mouse moves: the toasts are a
    // pure display, the game/menu underneath must keep every click and cursor.
    target.setIgnoreMouseEvents(true, { forward: false });
    notifyIgnoreMouse = true;
  } catch (err) {
    log('overlay notify topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(OVERLAY_NOTIFY_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (notifyWin !== target || target.isDestroyed()) return;
    notifyReady = true;
    log('overlay notify ready');
    // Shows/moves the window only when there are active items; hides it when
    // they all expired while the page was loading.
    applyNotifyState(overlayState || {});
  });
  target.on('closed', () => {
    if (notifyWin !== target) return;
    notifyWin = null;
    notifyReady = false;
    notifyIgnoreMouse = null;
    notifySentKey = null;
    notifyHeight = 0;
    cancelNotifyExpiry();
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => {
    if (notifyWin !== target) return;
    // Re-send the current list when the page reloads (same contract as the
    // teleport card); notifyReady gates the actual send.
    sendNotifyPayload(true);
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('overlay notify did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('overlay notify render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (notifyWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_NOTIFY).catch((err) => {
    log('overlay notify load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

function hideNotifyWindow() {
  cancelNotifyExpiry();
  const target = notifyWin;
  if (!target || target.isDestroyed()) return;
  try {
    if (target.isVisible()) {
      target.hide();
      log('overlay notify hidden');
    }
    if (notifyIgnoreMouse !== true) {
      target.setIgnoreMouseEvents(true, { forward: false });
      notifyIgnoreMouse = true;
    }
  } catch (err) {
    log('overlay notify hide failed', err && err.message ? err.message : String(err));
  }
}

// Keeps active toasts above the game and the full-screen big map/menu. Called
// wherever the big map bumps the topmost band (the same places the teleport
// card is raised) and whenever a new notification payload arrives. Never takes
// focus: only showInactive()/moveTop(); the editor, when open, stays on top.
function raiseNotifyWindow() {
  const target = notifyWin;
  if (!target || target.isDestroyed() || !notifyReady) return;
  const payload = notifyPayload(overlayState || {});
  if (!payload.items.length) return;
  try {
    if (!target.isVisible()) {
      target.showInactive();
      log('overlay notify shown', { raised: true, count: payload.items.length });
    }
    target.setAlwaysOnTop(true, 'screen-saver');
    if (notifyIgnoreMouse !== true) {
      target.setIgnoreMouseEvents(true, { forward: false });
      notifyIgnoreMouse = true;
    }
    target.moveTop();
    if (editorWin && !editorWin.isDestroyed() && editorWin.isVisible()) raiseEditorWindow();
  } catch (err) {
    log('overlay notify raise failed', err && err.message ? err.message : String(err));
  }
}

function applyNotifyState(state) {
  const payload = notifyPayload(state);
  if (!payload.items.length) {
    cancelNotifyExpiry();
    hideNotifyWindow();
    // Clear any cards still held by the hidden renderer so a later payload
    // starts from a clean stack. Keyed: while the list stays empty (normal
    // overlay ticks with no notifications) nothing is sent or logged.
    sendNotifyPayload(false, payload);
    return;
  }
  // Lazy creation: no window at all until the first active notification.
  if (!notifyWin || notifyWin.isDestroyed()) createNotifyWindow();
  const target = notifyWin;
  if (!target || target.isDestroyed() || !notifyReady) {
    // Still loading: ready-to-show calls applyNotifyState() again.
    scheduleNotifyExpiry(payload.items);
    return;
  }
  try {
    const want = notifyWindowBounds(notifyHeight || NOTIFY_MAX_HEIGHT);
    const bounds = target.getBounds();
    if (bounds.x !== want.x || bounds.y !== want.y
      || bounds.width !== want.width || bounds.height !== want.height) {
      target.setBounds(want);
    }
    if (target.isMinimized()) target.restore();
    target.setAlwaysOnTop(true, 'screen-saver');
    // Click-through + no forward is re-asserted whenever the window is shown.
    if (notifyIgnoreMouse !== true) {
      target.setIgnoreMouseEvents(true, { forward: false });
      notifyIgnoreMouse = true;
    }
    if (!target.isVisible()) {
      target.showInactive();
      log('overlay notify shown', {
        count: payload.items.length,
        ids: payload.items.slice(0, 5).map((item) => item.id)
      });
    }
    // Above the big map/menu, the HUD/kill-feed and the game. moveTop() does
    // not activate or focus a WS_EX_NOACTIVATE window.
    target.moveTop();
    if (editorWin && !editorWin.isDestroyed() && editorWin.isVisible()) raiseEditorWindow();
  } catch (err) {
    log('overlay notify show failed', err && err.message ? err.message : String(err));
  }
  sendNotifyPayload(false, payload);
  scheduleNotifyExpiry(payload.items);
}

function setOverlayWindowVisible(target, visible, key) {
  if (!target || target.isDestroyed()) return;
  // The big map owns the screen; secondary overlays must not paint above it.
  if (mapBigActive() && (key === 'hud' || key === 'killfeed')) visible = false;
  const ready = key === 'map' ? mapReady : (key === 'hud' ? hudReady : feedReady);
  try {
    if (visible) {
      if (!ready) return; // shown from ready-to-show
      if (!target.isVisible()) {
        if (key === 'map' && mapBigActive()) {
          if (target.isMinimized()) target.restore();
          target.setAlwaysOnTop(true, 'screen-saver');
          target.show();
          target.moveTop();
          target.focus();
          // Re-show of an already-open menu (not the first lazy show: that one
          // is captured by ready-to-show below, which owns entering/retries).
          // Kick the native assist once so a re-shown window also grabs the OS
          // foreground; normal timing/throttle is handled by applyMapBounds().
          if (mapBigWas) assistMapWindowForeground(target, { force: true, reason: 'show' });
          raiseTeleportWindow();
          raiseNotifyWindow();
        } else {
          target.showInactive();
        }
        log(`overlay ${key} shown`);
        if (key === 'hud' || key === 'killfeed') {
          raiseTeleportWindow();
          raiseNotifyWindow();
        }
      }
    } else if (target.isVisible()) {
      target.hide();
      // Hidden windows never keep a style opacity; the next show re-applies it.
      setWindowOpacity(target, 1, key);
      log(`overlay ${key} hidden`);
    }
    sendEditorState();
  } catch (err) {
    log(`overlay ${key} visibility failed`, err && err.message ? err.message : String(err));
  }
}

// Native HWND from a real BrowserWindow (Buffer), or null for mocks/platforms
// where it is unavailable. Used only by the Windows foreground assist below.
function windowNativeHandle(target) {
  try {
    if (!target || target.isDestroyed() || typeof target.getNativeWindowHandle !== 'function') return null;
    const handle = target.getNativeWindowHandle();
    if (!handle || typeof handle.length !== 'number' || handle.length < 4) return null;
    if (handle.length >= 8) {
      const value = handle.readBigUInt64LE(0);
      if (value <= 0n || value > 9007199254740991n) return null;
      return Number(value);
    }
    const value = handle.readUInt32LE(0);
    return value > 0 ? value : null;
  } catch (err) {
    return null;
  }
}

// Windows only allows the foreground process (or one that received the last
// input) to call SetForegroundWindow(). When the game owns the foreground and
// the user presses F9 (or opens the big map/menu), Electron's show()/moveTop()/
// focus()/app.focus({steal}) may only move Chromium's internal focus: the game
// keeps the OS foreground and its mouse capture, so the cursor never appears
// over the map. Best-effort assist: attach to the current foreground/target
// input queues in a short hidden PowerShell helper and force the map HWND to
// the foreground (the same AttachThreadInput technique the Python host uses
// for the big map; it also still runs its own worker for the menu). It runs
// only for real Electron windows (getNativeWindowHandle), never in VM mocks.
//
// options (task-58):
//   force:true    bypass the normal 350 ms throttle (menu enter + timed retries;
//                 each retry must really reach the OS even if the previous
//                 helper is still compiling)
//   reason        diagnostic label written to the exit log
//   minGapMs      optional hard lower bound since the previous spawn, even for
//                 forced calls (explicit ensureFocus uses MAP_FOCUS_ENSURE_MIN_MS)
function assistMapWindowForeground(target, options) {
  if (process.platform !== 'win32') return false;
  const opts = options && typeof options === 'object' ? options : {};
  const reason = typeof opts.reason === 'string' && opts.reason ? opts.reason : 'focus';
  const hwnd = windowNativeHandle(target);
  if (!hwnd) return false;
  // Never spawn the helper for a window that is currently click-through /
  // non-interactive (normal minimap, editor, F9 released). The helper checks
  // WS_EX_NOACTIVATE itself too; this only avoids a pointless PowerShell spawn.
  if (typeof target.isFocusable === 'function' && !target.isFocusable()) return false;
  const now = Date.now();
  if (opts.force !== true) {
    if (now - mapFocusAssistAt < MAP_FOCUS_ASSIST_MIN_MS) return false;
  } else if (Number.isFinite(Number(opts.minGapMs)) && Number(opts.minGapMs) > 0
    && now - mapFocusAssistAt < Number(opts.minGapMs)) {
    return false;
  }
  mapFocusAssistAt = now;
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class GenomaFocus {',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
    '  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '}',
    '"@',
    '$target = [IntPtr][long]' + hwnd + ';',
    'if (-not [GenomaFocus]::IsWindow($target) -or -not [GenomaFocus]::IsWindowVisible($target)) { exit 2 }',
    // The window may have left F9 edit mode / the menu while this helper was
    // starting (PowerShell compile takes a moment): never steal the foreground
    // for a normal click-through window that now has WS_EX_NOACTIVATE set.
    '$ex = [GenomaFocus]::GetWindowLongPtr($target, -20).ToInt64();',
    'if (($ex -band 0x08000000) -ne 0) { exit 3 }',
    '$fg = [GenomaFocus]::GetForegroundWindow();',
    'if ($fg.ToInt64() -eq $target.ToInt64()) { exit 0 }',
    '[uint32]$fgPid = 0;',
    '$fgThread = [GenomaFocus]::GetWindowThreadProcessId($fg, [ref]$fgPid);',
    '[uint32]$targetPid = 0;',
    '$targetThread = [GenomaFocus]::GetWindowThreadProcessId($target, [ref]$targetPid);',
    '$current = [GenomaFocus]::GetCurrentThreadId();',
    '$attachedFg = $false;',
    'if ($fgThread -ne 0 -and $fgThread -ne $current) { $attachedFg = [GenomaFocus]::AttachThreadInput($current, $fgThread, $true) }',
    '$attachedTarget = $false;',
    'if ($targetThread -ne 0 -and $targetThread -ne $current) { $attachedTarget = [GenomaFocus]::AttachThreadInput($current, $targetThread, $true) }',
    '[void][GenomaFocus]::ShowWindow($target, 5);',
    '[void][GenomaFocus]::BringWindowToTop($target);',
    '$ok = [GenomaFocus]::SetForegroundWindow($target);',
    '[void][GenomaFocus]::SetFocus($target);',
    'if ($attachedTarget) { [void][GenomaFocus]::AttachThreadInput($current, $targetThread, $false) }',
    'if ($attachedFg) { [void][GenomaFocus]::AttachThreadInput($current, $fgThread, $false) }',
    'if ($ok) { exit 0 } else { exit 1 }'
  ].join('\n');
  try {
    const helper = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', script
    ], { windowsHide: true, stdio: 'ignore' });
    if (typeof helper.on === 'function') {
      helper.on('error', (err) => {
        log('overlay map foreground assist failed', err && err.message ? err.message : String(err));
      });
      helper.on('exit', (code) => {
        log('overlay map foreground assist', { hwnd, ok: code === 0, code, reason });
      });
    }
    if (typeof helper.unref === 'function') helper.unref();
    return true;
  } catch (err) {
    log('overlay map foreground assist failed', err && err.message ? err.message : String(err));
    return false;
  }
}

// Re-assert Chromium focus + the topmost band on an interactive map window
// (big map/menu or F9 view mode) and optionally fire the native Windows
// foreground assist. Keeps the teleport card / chat toasts above the map after
// the map is moved to the top. Only called for interactive states: never for
// the click-through minimap, the GUI editor or the non-interactive cards.
function reassertMapFocus(target, reason, assistOptions) {
  if (!target || target.isDestroyed()) return { ok: false, assisted: false, focused: false };
  try {
    if (typeof target.isFocusable === 'function' && !target.isFocusable()) target.setFocusable(true);
    if (typeof target.isMinimized === 'function' && target.isMinimized()) target.restore();
    target.setAlwaysOnTop(true, 'screen-saver');
    target.show();
    target.moveTop();
    target.focus();
    try {
      app.focus({ steal: true });
    } catch (err) {
      /* ignore */
    }
  } catch (err) {
    log('overlay map focus reassert failed', {
      reason: reason || 'focus',
      error: err && err.message ? err.message : String(err)
    });
    return { ok: false, assisted: false, focused: false };
  }
  // Menus/cards live in the same topmost band: moving the map to the top must
  // not bury the teleport card or chat toasts that are meant to stay above it.
  try {
    raiseTeleportWindow();
    raiseNotifyWindow();
  } catch (err) {
    /* ignore */
  }
  let assisted = false;
  if (assistOptions !== null) {
    assisted = assistMapWindowForeground(target, Object.assign({ reason: reason || 'focus' }, assistOptions || {}));
  }
  let focused = false;
  try {
    focused = typeof target.isFocused === 'function' ? target.isFocused() === true : false;
  } catch (err) {
    focused = false;
  }
  return { ok: true, assisted: assisted === true, focused };
}

// Big-map/menu variant: only ever touches the map window while the big map is
// the active, non-editor overlay state. forceAssist=true is used on entering
// and for the timed retries; the state-driven "Chromium focus lost" path uses
// the normal 350 ms throttle.
function focusBigMapNow(target, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!target || mapWin !== target || target.isDestroyed()) {
    return { ok: false, assisted: false, focused: false };
  }
  if (shuttingDown || !mapBigWas || !mapBigActive() || editorActiveOrRequested()) {
    return { ok: false, assisted: false, focused: false };
  }
  return reassertMapFocus(target, typeof opts.reason === 'string' ? opts.reason : 'big-map', {
    force: opts.forceAssist === true
  });
}

// Drop every pending timed focus attempt for the current menu opening. The
// generation bump makes a callback that already started a no-op as well.
function cancelBigMapFocusAttempts(reason) {
  mapBigFocusGen += 1;
  if (!mapBigFocusTimers.length) return;
  const pending = mapBigFocusTimers.length;
  for (const timer of mapBigFocusTimers) {
    try { clearTimeout(timer); } catch (err) { /* ignore */ }
  }
  mapBigFocusTimers = [];
  log('overlay big map focus retries cleared', { reason: reason || 'cancel', pending });
}

// Extra native foreground attempts after entering the menu (300/750/1400/2400
// ms). Each attempt re-asserts Chromium focus/topmost and runs the helper with
// force:true so the 350 ms throttle cannot swallow a retry. The callback is a
// no-op once the menu was closed, the target destroyed, the editor opened or
// the generation changed; all timers are cleared on leave/close/quit.
function scheduleBigMapFocusAttempts(target) {
  mapBigFocusGen += 1;
  for (const timer of mapBigFocusTimers) {
    try { clearTimeout(timer); } catch (err) { /* ignore */ }
  }
  mapBigFocusTimers = [];
  const gen = mapBigFocusGen;
  const delays = BIG_MAP_FOCUS_ATTEMPT_DELAYS.slice();
  mapBigFocusTimers = delays.map((delay, index) => {
    const handle = setTimeout(() => {
      mapBigFocusTimers = mapBigFocusTimers.filter((timer) => timer !== handle);
      if (gen !== mapBigFocusGen || shuttingDown) return;
      if (!target || mapWin !== target || target.isDestroyed()) return;
      if (!mapBigWas || !mapBigActive() || editorActiveOrRequested()) return;
      if (!target.isVisible()) return;
      log('overlay big map focus retry', { delay, attempt: index + 1 });
      focusBigMapNow(target, { forceAssist: true, reason: 'retry-' + delay });
    }, delay);
    return handle;
  });
  log('overlay big map focus retries scheduled', { delays, generation: gen });
}

// Ask the Python host to run its own native focus worker (task-57 command
// focus_big_map). Optional best-effort: only when the backend IPC port is
// known from launcher_state.json, so VM/mock runs and hosts without IPC are
// unaffected; the backend already starts its worker on toggle_big_map anyway.
function requestBackendBigMapFocus(reason) {
  if (shuttingDown || !overlayArmed) return false;
  const port = validPort(lastState && lastState.ipc_port);
  if (!port) return false;
  try {
    Promise.resolve(deliverCommand({ cmd: 'focus_big_map', args: {} })).then((result) => {
      log('overlay big map backend focus', {
        reason: reason || '',
        ok: Boolean(result && result.ok),
        transport: result && result.transport
      });
    }).catch((err) => {
      log('overlay big map backend focus failed', err && err.message ? err.message : String(err));
    });
    return true;
  } catch (err) {
    log('overlay big map backend focus failed', err && err.message ? err.message : String(err));
    return false;
  }
}

// overlay:ensure-focus — explicit user gesture in the map renderer (pointerdown
// / keydown in the menu, chat, filters, custom dropdowns...). Only accepted
// from the map window's own webContents while the map is in big-map/menu or F9
// view mode and the GUI editor is not active. The normal click-through minimap
// and the editor get {ok:false} and no focus/assist calls.
//
// Chromium show/moveTop/focus/app.focus(steal) always run for an allowed call.
// The native assist is forced past the 350 ms throttle but guarded to at most
// one spawn per MAP_FOCUS_ENSURE_MIN_MS (150 ms) for rapid pointerdown+keydown.
function clearBigMapDismissTimer() {
  if (bigMapDismissTimer) {
    try { clearInterval(bigMapDismissTimer); } catch (err) { /* ignore */ }
    bigMapDismissTimer = null;
  }
}

// Ask the Python host to close the menu WITHOUT restoring focus (game_only
// focus left the game/menu). Retried briefly until the backend acknowledges.
function requestBackendDismissBigMap(reason) {
  if (shuttingDown) return false;
  const port = validPort(lastState && lastState.ipc_port);
  if (!port) return false;
  try {
    Promise.resolve(deliverCommand({ cmd: 'dismiss_big_map', args: {} })).then((result) => {
      log('overlay big map dismiss requested', {
        reason: reason || '', ok: Boolean(result && result.ok), transport: result && result.transport
      });
    }).catch((err) => {
      log('overlay big map dismiss failed', err && err.message ? err.message : String(err));
    });
    return true;
  } catch (err) {
    log('overlay big map dismiss failed', err && err.message ? err.message : String(err));
    return false;
  }
}

// game_only ON: the menu exists only while the game is focused and the user
// is actually using the menu. Losing window focus (Alt-Tab, clicking another
// app, game window taking focus, game closing) hides the menu immediately and
// closes it in the backend without pulling focus back to the game.
function handleMapBlurForGameOnly(target, reason) {
  if (shuttingDown || mapWin !== target || !target || target.isDestroyed()) return false;
  if (editorActiveOrRequested()) return false;
  if (!mapBigWas) return false;
  const source = overlayState && typeof overlayState === 'object' ? overlayState : {};
  const map = source.map && typeof source.map === 'object' ? source.map : {};
  if (source.game_only !== true || map.big_map !== true || map.edit === true) return false;
  if (bigMapDismissed) return true;
  // Ignore a transient blur right at the opening moment (show/focus race).
  if (Date.now() - mapBigEnteredAt < 150) return false;
  bigMapDismissed = true;
  cancelBigMapFocusAttempts('blur-dismiss');
  log('overlay big map dismissed (game_only: focus left the menu)', { reason: reason || 'blur' });
  try { setOverlayWindowVisible(target, false, 'map'); } catch (err) { /* ignore */ }
  requestBackendDismissBigMap(reason || 'blur');
  clearBigMapDismissTimer();
  let tries = 0;
  bigMapDismissTimer = setInterval(() => {
    tries += 1;
    if (!bigMapDismissed || shuttingDown || tries > 10) {
      clearBigMapDismissTimer();
      if (tries > 10 && bigMapDismissed) {
        // Backend never acknowledged: give up suppressing so a broken IPC
        // cannot leave the menu permanently invisible.
        bigMapDismissed = false;
      }
      return;
    }
    requestBackendDismissBigMap('retry-' + tries);
  }, 220);
  return true;
}

function handleEnsureFocus(event) {
  const target = mapWin;
  if (!target || target.isDestroyed() || !event || event.sender !== target.webContents) return { ok: false };
  if (shuttingDown || editorActiveOrRequested()) return { ok: false };
  if (bigMapDismissed) return { ok: false };
  const mapState = overlayState && overlayState.map && typeof overlayState.map === 'object' ? overlayState.map : {};
  const big = mapState.big_map === true && mapBigActive();
  const edit = mapState.big_map !== true && mapState.edit === true;
  if (!big && !edit) return { ok: false };
  if (typeof target.isVisible === 'function' && !target.isVisible()) return { ok: false };
  const now = Date.now();
  const allowAssist = now - mapEnsureFocusAt >= MAP_FOCUS_ENSURE_MIN_MS;
  if (allowAssist) mapEnsureFocusAt = now;
  const result = reassertMapFocus(target, 'ensure-focus', allowAssist ? { force: true } : null);
  if (!result.ok) return { ok: false };
  log('overlay ensure focus', { mode: big ? 'big_map' : 'edit', assisted: result.assisted, focused: result.focused });
  return { ok: true };
}

// F9 view mode ends: give up focusability so the window is click-through again
// (applyOverlayMouse() applies setIgnoreMouseEvents(true) later in the same
// state pass; the hidden-window path in applyOverlayState calls this directly).
// We deliberately do not force focus back to the game: Windows hands focus
// back to the previous window and the game can recapture it on its own.
function releaseMapEditFocus(target) {
  if (!mapEditWas) return false;
  mapEditWas = false;
  if (target && !target.isDestroyed()) {
    try {
      if (typeof target.blur === 'function') target.blur();
      if (target.isFocusable()) target.setFocusable(false);
      target.setAlwaysOnTop(true, 'screen-saver');
    } catch (err) {
      /* ignore */
    }
  }
  log('overlay map edit mode exited (F9 view mode off: focus released, click-through=true)');
  return true;
}

function applyMapBounds(map) {
  const target = mapWin;
  if (!target || target.isDestroyed()) return;
  if (Date.now() < overlayGeomLockUntil) return;
  const bounds = target.getBounds();
  const extra = mapExtraTarget(map);
  const want = mapWindowBounds(map);
  try {
    target.webContents.setZoomFactor(map.big_map ? uiScaleForDisplay() : 1);
  } catch (err) {
    log('overlay map zoom failed', err && err.message ? err.message : String(err));
  }
  // F9 view mode: only the normal minimap can grab focus so the OS cursor
  // appears and the game releases mouse capture. The full-screen menu has its
  // own focus handling below and the GUI editor (editorOn) owns input itself,
  // so the map stays click-through while the editor is open.
  const editFocus = map.edit === true && map.big_map !== true && !editorActiveOrRequested();
  if (map.big_map) {
    const entering = !mapBigWas;
    mapBigWas = true;
    if (entering) {
      mapBigEnteredAt = Date.now();
      bigMapDismissed = false;
      clearBigMapDismissTimer();
    }
    if (mapEditWas) {
      // The menu now owns focus; if the host closes it back into edit mode the
      // edit branch below re-acquires focus for the normal minimap.
      mapEditWas = false;
      log('overlay map edit mode paused (big map/menu opened)');
    }
    // Capture on entering (show/moveTop/focus/app.focus + immediate native
    // assist + timed retries + optional backend focus worker) and re-acquire
    // whenever Chromium reports that the open menu lost focus. While the menu
    // is open, a plain focused tick does no focus work and no assist spawn.
    if (entering || !target.isFocused()) {
      const captured = focusBigMapNow(target, {
        forceAssist: entering,
        reason: entering ? 'enter' : 'focus-lost'
      });
      if (entering) {
        if (captured && captured.ok) log('overlay big map opened (focus captured)');
        scheduleBigMapFocusAttempts(target);
        requestBackendBigMapFocus('enter');
      } else if (captured && captured.ok && captured.assisted) {
        log('overlay big map focus re-acquired', { trigger: 'tick' });
      }
    }
    // The big map is above the HUD/kill feed while open; an incoming teleport
    // card stays actionable above the menu.
    raiseTeleportWindow();
    raiseNotifyWindow();
  } else {
    if (mapBigWas) {
      mapBigWas = false;
      cancelBigMapFocusAttempts('leave');
      try {
        // Closing the menu releases its focus, unless F9 edit mode takes over.
        if (!editFocus) {
          if (typeof target.blur === 'function') target.blur();
          target.setFocusable(false);
        }
        target.setAlwaysOnTop(true, 'screen-saver');
      } catch (err) {
        /* ignore */
      }
      log('overlay big map closed');
    }
    if (editFocus) {
      // Keep this BEFORE the "bounds unchanged" early return below: the map
      // window usually already has its normal bounds when F9 toggles edit on.
      const entering = !mapEditWas;
      mapEditWas = true;
      try {
        if (!target.isFocusable()) target.setFocusable(true);
        if (target.isMinimized()) target.restore();
        target.setAlwaysOnTop(true, 'screen-saver');
        // Hit-testable before taking focus: the OS cursor must appear over the
        // map and the game must drop its mouse capture. applyOverlayMouse()
        // also sets this later in the pass; doing it here makes the transition
        // atomic for the focus grab even before that call.
        setOverlayIgnoreMouse(target, false, 'map');
        if (entering || !target.isFocused()) {
          target.show();
          target.moveTop();
          target.focus();
          try {
            app.focus({ steal: true });
          } catch (err) {
            /* ignore */
          }
          if (entering) {
            log('overlay map edit mode entered (F9 view mode: focus captured, click-through=false)');
          } else {
            log('overlay map edit mode focus re-acquired');
          }
          // Electron's calls above may only move Chromium focus while the game
          // still owns the Windows foreground; force the HWND foreground so
          // the game releases mouse capture and the OS cursor appears.
          assistMapWindowForeground(target);
        }
      } catch (err) {
        /* ignore focus errors */
      }
    } else if (mapEditWas) {
      releaseMapEditFocus(target);
    } else if (target.isFocusable()) {
      try {
        target.setFocusable(false);
      } catch (err) {
        /* ignore */
      }
    }
  }
  // The host persists the NORMAL map geometry; the full-screen big-map bounds
  // must never leak into overlay_geom.json.
  const normalGeom = { x: map.x, y: map.y, size: map.size, caption: extra };
  if (bounds.x === want.x && bounds.y === want.y
    && bounds.width === want.width && bounds.height === want.height) {
    if (map.big_map) mapGeom = normalGeom;
    return;
  }
  try {
    target.setBounds(want);
    mapGeom = normalGeom;
    scheduleGeomWrite();
    sendEditorState();
  } catch (err) {
    log('overlay map setBounds failed', err && err.message ? err.message : String(err));
  }
}

function applyHudBounds(hud) {
  const target = hudWin;
  if (!target || target.isDestroyed()) return;
  if (Date.now() < overlayGeomLockUntil) return;
  const bounds = target.getBounds();
  const height = Math.max(40, hudGeom.height || hud.height || 120);
  if (bounds.x === hud.x && bounds.y === hud.y && bounds.width === hud.width) return;
  try {
    target.setBounds({ x: hud.x, y: hud.y, width: hud.width, height });
    hudGeom = { x: hud.x, y: hud.y, width: hud.width, height };
    scheduleGeomWrite();
  } catch (err) {
    log('overlay hud setBounds failed', err && err.message ? err.message : String(err));
  }
}

function setFeedBoundsAnimated(want) {
  const target = feedWin;
  if (!target || target.isDestroyed()) return;
  const from = target.getBounds();
  const finish = () => {
    feedGeom = {
      x: want.x, y: want.y, width: want.width, height: want.height
    };
    scheduleGeomWrite();
    sendEditorState();
  };
  if (Math.abs(from.height - want.height) <= 1) {
    try {
      target.setBounds(want);
    } catch (err) {
      log('overlay killfeed setBounds failed', err && err.message ? err.message : String(err));
    }
    finish();
    return;
  }
  if (feedAnimTimer) {
    clearInterval(feedAnimTimer);
    feedAnimTimer = 0;
  }
  const start = Date.now();
  const duration = 150;
  const fromH = from.height;
  feedAnimTimer = setInterval(() => {
    if (!feedWin || feedWin.isDestroyed()) {
      clearInterval(feedAnimTimer);
      feedAnimTimer = 0;
      return;
    }
    const t = Math.min(1, (Date.now() - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    const height = Math.round(fromH + (want.height - fromH) * eased);
    try {
      feedWin.setBounds({ x: want.x, y: want.y, width: want.width, height });
    } catch (err) {
      /* ignore transient resize errors */
    }
    if (t >= 1) {
      clearInterval(feedAnimTimer);
      feedAnimTimer = 0;
      finish();
    }
  }, 16);
}

function applyKillfeedBounds(feed) {
  const target = feedWin;
  if (!target || target.isDestroyed()) return;
  const bounds = target.getBounds();
  const height = killfeedWindowHeight(feed);
  const locked = Date.now() < overlayGeomLockUntil;
  if (locked) {
    // Measured height is authoritative: grow immediately, never shrink from a
    // stale state while the geometry lock is active.
    if (height <= bounds.height) return;
  }
  const want = locked
    ? { x: bounds.x, y: bounds.y, width: bounds.width, height }
    : { x: feed.x, y: feed.y, width: feed.width, height };
  if (bounds.x === want.x && bounds.y === want.y
    && bounds.width === want.width && bounds.height === want.height) return;
  try {
    setFeedBoundsAnimated(want);
  } catch (err) {
    log('overlay killfeed setBounds failed', err && err.message ? err.message : String(err));
  }
}

function editorActiveOrRequested() {
  return editorRequestedOpen() && !editorSuppressReopen;
}

// Keeps the kill-feed window in sync with state + GUI editor:
//   entries (visible) -> shown; editor open with 0 entries -> placeholder shown;
//   otherwise hidden (window kept so geometry does not jump).
function syncKillfeedVisibility() {
  const feed = overlayKillfeedPayload(overlayState);
  const editorOpen = editorActiveOrRequested();
  if (!feedWin || feedWin.isDestroyed()) {
    if (feed.visible || editorOpen) createKillfeedWindow(feed);
    return;
  }
  if (feed.visible || editorOpen) {
    applyKillfeedBounds(feed);
    setOverlayWindowVisible(feedWin, true, 'killfeed');
    return;
  }
  setOverlayWindowVisible(feedWin, false, 'killfeed');
}

function setOverlayIgnoreMouse(target, ignore, key) {
  if (!target || target.isDestroyed()) return;
  const previous = key === 'map'
    ? mapIgnoreMouse
    : (key === 'hud' ? hudIgnoreMouse : feedIgnoreMouse);
  if (previous === ignore) return;
  try {
    if (ignore) target.setIgnoreMouseEvents(true, { forward: true });
    else target.setIgnoreMouseEvents(false);
  } catch (err) {
    log(`overlay ${key} setIgnoreMouseEvents failed`, err && err.message ? err.message : String(err));
    return;
  }
  if (key === 'map') mapIgnoreMouse = ignore;
  else if (key === 'hud') hudIgnoreMouse = ignore;
  else feedIgnoreMouse = ignore;
  log(`overlay ${key} click-through=${ignore}`);
}

function applyOverlayMouse() {
  const map = overlayMapPayload(overlayState);
  // The GUI editor owns input while it is requested/open. applyOverlayMouse()
  // runs before applyEditorState() creates the window in the same state pass,
  // so also honour the requested flag: an edit-mode map must not briefly
  // become interactive under the GUI editor before its window exists.
  const editorOpen = Boolean(editorWin && !editorWin.isDestroyed()) || editorActiveOrRequested();
  if (mapWin && !mapWin.isDestroyed()) {
    setOverlayIgnoreMouse(mapWin, editorOpen || !(map.edit || map.big_map), 'map');
  }
  if (hudWin && !hudWin.isDestroyed()) {
    // HUD никогда не ловит мышь вне GUI-редактора; позицию меняет только редактор.
    setOverlayIgnoreMouse(hudWin, true, 'hud');
  }
  if (feedWin && !feedWin.isDestroyed()) {
    // The kill feed is always click-through; the editor owns its geometry.
    setOverlayIgnoreMouse(feedWin, true, 'killfeed');
  }
}

function overlaySend(target, channel, payload) {
  if (!target || target.isDestroyed()) return;
  const contents = target.webContents;
  if (!contents || contents.isDestroyed()) return;
  try {
    contents.send(channel, payload);
  } catch (err) {
    log('overlay send failed', channel, err && err.message ? err.message : String(err));
  }
}

function sendOverlayState() {
  if (mapWin && !mapWin.isDestroyed()) {
    overlaySend(mapWin, 'overlay:state', overlayMapPayload(overlayState));
  }
  if (hudWin && !hudWin.isDestroyed()) {
    overlaySend(hudWin, 'overlay:state', overlayHudPayload(overlayState));
  }
  if (feedWin && !feedWin.isDestroyed()) {
    overlaySend(feedWin, 'overlay:state', overlayKillfeedPayload(overlayState));
  }
}

function applyOverlayLauncher(visible) {
  if (!win || win.isDestroyed()) return;
  // While the GUI editor is open it owns the screen: keep the launcher hidden
  // even if the host still reports launcher_visible=true for a moment.
  if (editorWin && !editorWin.isDestroyed()) {
    if (win.isVisible()) {
      win.hide();
      log('launcher hidden by editor');
    }
    launcherShown = false;
    launcherPendingShow = false;
    return;
  }
  if (!visible) {
    launcherLocalHideUntil = 0;
    if (win.isVisible()) {
      win.hide();
      launcherShown = false;
      launcherPendingShow = false;
      log('launcher hidden by overlay state');
    }
    return;
  }
  if (Date.now() < launcherLocalHideUntil) return; // user just hid it, wait for the host ack
  if (!splashFinished && !splashSkipped) {
    launcherPendingShow = true;
    return;
  }
  if (!launcherShown) {
    showLauncher();
  } else if (win.isMinimized()) {
    return;
  } else if (!win.isVisible()) {
    try {
      win.show();
    } catch (err) {
      /* ignore */
    }
  }
}

function hideLauncherFromUser() {
  if (!win || win.isDestroyed()) return;
  launcherLocalHideUntil = Date.now() + OVERLAY_LAUNCHER_SUPPRESS_MS;
  if (win.isVisible()) win.hide();
  launcherShown = false;
  launcherPendingShow = false;
  log('launcher hidden by user (overlay mode)');
  deliverCommand({ cmd: 'set_launcher_visible', args: { value: false } }).catch(() => {});
}

function applyOverlayState(state) {
  overlayState = state && typeof state === 'object' ? state : {};
  const stateBigMap = Boolean(overlayState.map && overlayState.map.big_map === true);
  if (bigMapDismissed && (!stateBigMap || overlayState.game_only !== true)) {
    // Backend acknowledged the game_only focus dismissal (or the setting was
    // turned off): stop suppressing the window.
    bigMapDismissed = false;
    clearBigMapDismissTimer();
  }
  // editorActiveOrRequested() = host asked for the editor AND the user has not
  // just closed it: payloads force every element visible while it is true.
  const editorOn = editorActiveOrRequested();
  const map = overlayMapPayload(overlayState);
  const hud = overlayHudPayload(overlayState);

  if (map.visible) {
    if (!mapWin || mapWin.isDestroyed()) createMapWindow(map);
    else {
      // Entering/leaving the big map or the F9 edit/view mode must apply
      // immediately, even if a pending overlay geometry lock (editor/kill-feed
      // animation) is still active.
      const editFocusWanted = map.edit === true && map.big_map !== true && !editorOn;
      if ((map.big_map === true) !== mapBigWas
        || (map.visible && editFocusWanted !== mapEditWas)) {
        overlayGeomLockUntil = 0;
      }
      applyMapBounds(map);
      setOverlayWindowVisible(mapWin, true, 'map');
    }
  } else if (mapWin && !mapWin.isDestroyed()) {
    // Map hidden: a menu may close straight into a hidden minimap (game_only +
    // game inactive). applyMapBounds() is not reached for hidden windows, so
    // release the menu's focusability here; otherwise a hidden window would
    // stay focusable until it is shown again.
    if (mapBigWas && !map.big_map) {
      mapBigWas = false;
      cancelBigMapFocusAttempts('hidden');
      try {
        if (mapWin.isFocusable()) {
          if (typeof mapWin.blur === 'function') mapWin.blur();
          mapWin.setFocusable(false);
        }
        mapWin.setAlwaysOnTop(true, 'screen-saver');
      } catch (err) {
        /* ignore */
      }
      log('overlay big map closed');
    }
    // F9 edit mode ended while the map was masked/hidden: release edit-mode
    // focusability too so the next normal show is click-through again.
    if (mapEditWas && !map.big_map) releaseMapEditFocus(mapWin);
    setOverlayWindowVisible(mapWin, false, 'map');
  }

  if (hud.visible) {
    if (!hudWin || hudWin.isDestroyed()) createHudWindow(hud);
    else {
      applyHudBounds(hud);
      setOverlayWindowVisible(hudWin, true, 'hud');
    }
  } else if (hudWin && !hudWin.isDestroyed()) {
    setOverlayWindowVisible(hudWin, false, 'hud');
  }

  syncKillfeedVisibility();

  // The big map owns the screen: secondary overlay windows would otherwise
  // sit above its backdrop and steal the look. Hide them while it is open;
  // the state-driven pass below restores them on exit. In the editor the big
  // map is forced off (normal minimap + all previews stay visible).
  if (map.big_map) {
    if (hudWin && !hudWin.isDestroyed()) setOverlayWindowVisible(hudWin, false, 'hud');
    if (feedWin && !feedWin.isDestroyed()) setOverlayWindowVisible(feedWin, false, 'killfeed');
  }

  applyOverlayMouse();
  applyOverlayLauncher(state.launcher_visible !== false);
  applyEditorState();
  // Teleport: shown for a real request while enabled (also above the big map),
  // and always shown as a (possibly dimmed) preview while the editor is open.
  applyTeleportState(overlayState);
  // Chat toasts: shown only for active (non-expired) items, above the game and
  // the big map/menu; hidden as soon as the active list is empty.
  applyNotifyState(overlayState);
  // Style opacity (+ 0.55 dim for disabled elements in the editor preview).
  applyOverlayOpacity(overlayState, map);
  sendOverlayState();
  scheduleGeomWrite();
}

// ---------------------------------------------------------------- gui editor
// A full-screen transparent window shown when the host sets editor.open. It
// dims the desktop except for the live map/HUD windows, draws boxes and
// handles around them and drives the real windows through editor:set-bounds.
// Future panels (e.g. a kill feed) plug in by adding a window plus a panel
// descriptor in editorPayload().

function editorWorkArea() {
  try {
    return screen.getPrimaryDisplay().workArea;
  } catch (err) {
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }
}

function editorRequestedOpen() {
  return Boolean(overlayState && overlayState.editor && overlayState.editor.open === true);
}

// Normal (non-big) map rect: the live window when it is sane, else the last
// known normal geometry. Never the full-screen big-map bounds.
function editorMapRect() {
  if (mapWin && !mapWin.isDestroyed() && !mapBigActive() && !mapBigWas) {
    try {
      const rect = mapWin.getBounds();
      if (rect && rect.width >= OVERLAY_MIN_SIZE && rect.width <= OVERLAY_MAX_SIZE && rect.height >= rect.width) {
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    } catch (err) {
      /* fall through to the stored geometry */
    }
  }
  const size = Math.round(clampNumber(numberOr(mapGeom.size, 360), OVERLAY_MIN_SIZE, OVERLAY_MAX_SIZE));
  const caption = Math.max(0, Math.round(numberOr(mapGeom.caption, OVERLAY_DEFAULT_CAPTION)));
  return {
    x: Math.round(numberOr(mapGeom.x, 0)),
    y: Math.round(numberOr(mapGeom.y, 0)),
    width: size,
    height: size + caption
  };
}

// Hint rect from its fractional anchor on the square map plate and the size
// measured by the map renderer (overlay:hint-size; fallback 220x24).
function editorHintRect(mapRect) {
  const map = mapRect || editorMapRect();
  const hint = styleElement('hint');
  const width = Math.max(1, Math.round(numberOr(hintSize.width, OVERLAY_DEFAULT_HINT_WIDTH)));
  const height = Math.max(1, Math.round(numberOr(hintSize.height, OVERLAY_DEFAULT_HINT_HEIGHT)));
  const size = map.width || 360;
  return {
    x: Math.round(map.x + hint.fx * size - width / 2),
    y: Math.round(map.y + hint.fy * size),
    width,
    height
  };
}

function windowRectOr(win, fallback) {
  if (win && !win.isDestroyed()) {
    try {
      const rect = win.getBounds();
      if (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y)
        && rect.width > 0 && rect.height > 0) {
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
      }
    } catch (err) {
      /* use fallback */
    }
  }
  return fallback;
}

// Panel appearance for the editor: enabled/disabled are the same effective
// values the renderers receive; colour is always an effective #rrggbb and
// customColor tells the editor whether it comes from the style file.
function editorPanelAppearance(id) {
  const state = overlayState || {};
  const style = styleElement(id);
  const colors = overlayColors(state);
  const defaultColor = defaultColorForElement(id, colors, state);
  const enabled = elementEffectiveEnabled(id, state);
  return {
    enabled,
    disabled: !enabled,
    scale: style.scale,
    opacity: style.opacity,
    color: style.color || defaultColor,
    customColor: Boolean(style.color),
    defaultColor
  };
}

function editorPanelAttach(id) {
  const attach = styleElement(id).attach;
  return attach ? { to: attach.to, dx: attach.dx, dy: attach.dy } : null;
}

function editorPayload() {
  const area = editorWorkArea();
  const origin = editorWin && !editorWin.isDestroyed()
    ? editorWin.getBounds()
    : { x: area.x, y: area.y };
  const state = overlayState || {};
  const mapRect = editorMapRect();
  const hudFallback = {
    x: Math.round(numberOr(hudGeom.x, area.x)),
    y: Math.round(numberOr(hudGeom.y, area.y)),
    width: Math.round(clampNumber(numberOr(hudGeom.width, 240), OVERLAY_MIN_HUD_WIDTH, OVERLAY_MAX_HUD_WIDTH)),
    height: Math.max(40, Math.round(numberOr(hudGeom.height, 120)))
  };
  const hudRect = windowRectOr(hudWin, hudFallback);
  const feedPayload = overlayKillfeedPayload(state);
  const feedFallback = {
    x: Math.round(numberOr(feedGeom.x, area.x)),
    y: Math.round(numberOr(feedGeom.y, area.y)),
    width: Math.round(clampNumber(numberOr(feedPayload.width, feedGeom.width), OVERLAY_MIN_FEED_WIDTH, OVERLAY_MAX_FEED_WIDTH)),
    height: killfeedWindowHeight(feedPayload)
  };
  const feedRect = windowRectOr(feedWin, feedFallback);
  // Teleport geometry is style-owned; teleportWindowBounds() is the same rect
  // the real card window gets (including work-area clamping).
  const teleportRect = teleportWindowBounds();
  const hintRect = editorHintRect(mapRect);
  const allHandles = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];
  const panels = [];
  // Always all five panels while the editor is active — regardless of
  // visibility, enabled toggles, backend flags or whether the window already
  // exists (geometry falls back to the stored/derived rect).
  panels.push({
    id: 'map',
    label: 'КАРТА',
    square: true,
    x: mapRect.x,
    y: mapRect.y,
    width: mapRect.width,
    height: mapRect.height,
    minWidth: OVERLAY_MIN_SIZE,
    maxWidth: OVERLAY_MAX_SIZE,
    minHeight: OVERLAY_MIN_SIZE,
    maxHeight: OVERLAY_MAX_SIZE,
    caption: Math.max(0, mapRect.height - mapRect.width),
    handles: allHandles.slice(),
    movable: true,
    resizable: true,
    badge: mapRect.width + ' px',
    appearance: editorPanelAppearance('map'),
    attach: editorPanelAttach('map')
  });
  panels.push({
    id: 'hud',
    label: 'HUD',
    square: false,
    x: hudRect.x,
    y: hudRect.y,
    width: hudRect.width,
    height: hudRect.height,
    minWidth: OVERLAY_MIN_HUD_WIDTH,
    maxWidth: OVERLAY_MAX_HUD_WIDTH,
    minHeight: hudRect.height, // height is auto (measured content), not draggable
    maxHeight: hudRect.height,
    caption: 0,
    handles: ['w', 'e'],
    movable: true,
    resizable: true,
    badge: hudRect.width + ' px',
    appearance: editorPanelAppearance('hud'),
    attach: editorPanelAttach('hud')
  });
  panels.push({
    id: 'killfeed',
    label: 'КИЛЛ-ФИД',
    square: false,
    x: feedRect.x,
    y: feedRect.y,
    width: feedRect.width,
    height: feedRect.height,
    minWidth: OVERLAY_MIN_FEED_WIDTH,
    maxWidth: OVERLAY_MAX_FEED_WIDTH,
    minHeight: feedRect.height, // height is auto (measured content)
    maxHeight: feedRect.height,
    caption: 0,
    handles: ['w', 'e'],
    movable: true,
    resizable: true,
    badge: feedRect.width + ' px',
    appearance: editorPanelAppearance('killfeed'),
    attach: editorPanelAttach('killfeed')
  });
  panels.push({
    id: 'teleport',
    label: 'УВЕДОМЛЕНИЕ О ТЕЛЕПОРТЕ',
    square: false,
    x: teleportRect.x,
    y: teleportRect.y,
    width: teleportRect.width,
    height: teleportRect.height,
    minWidth: TELEPORT_MIN_WIDTH,
    maxWidth: TELEPORT_MAX_WIDTH,
    minHeight: TELEPORT_MIN_HEIGHT,
    maxHeight: TELEPORT_MAX_HEIGHT,
    caption: 0,
    handles: allHandles.slice(),
    movable: true,
    resizable: true,
    badge: teleportRect.width + '×' + teleportRect.height,
    appearance: editorPanelAppearance('teleport'),
    attach: editorPanelAttach('teleport')
  });
  panels.push({
    id: 'hint',
    label: 'ПОДСКАЗКА МЕНЮ',
    square: false,
    x: hintRect.x,
    y: hintRect.y,
    width: hintRect.width,
    height: hintRect.height,
    minWidth: hintRect.width,
    maxWidth: hintRect.width,
    minHeight: hintRect.height,
    maxHeight: hintRect.height,
    caption: 0,
    handles: [], // move only, resized via the «Размер» scale control
    movable: true,
    resizable: false,
    badge: hintRect.width + '×' + hintRect.height,
    appearance: editorPanelAppearance('hint'),
    attach: editorPanelAttach('hint')
  });
  return {
    open: true,
    origin: { x: origin.x, y: origin.y },
    workArea: { x: area.x, y: area.y, width: area.width, height: area.height },
    snap_mode: overlayStyle.snap_mode,
    grid_size: overlayStyle.grid_size,
    selected: validStyleElementId(selectedId) ? selectedId : 'map',
    panels
  };
}

function sendEditorState() {
  if (!editorReady || !editorWin || editorWin.isDestroyed()) return;
  overlaySend(editorWin, 'editor:state', editorPayload());
}

function createEditorWindow() {
  const area = editorWorkArea();
  const target = new BrowserWindow({
    x: area.x,
    y: area.y,
    width: area.width,
    height: area.height,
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
    focusable: true,
    show: false,
    title: EDITOR_TITLE,
    webPreferences: overlayWebPreferences()
  });

  editorWin = target;
  editorReady = false;

  try {
    target.setMenuBarVisibility(false);
    target.setAlwaysOnTop(true, 'screen-saver');
    target.setMinimumSize(1, 1);
  } catch (err) {
    log('editor topmost failed', err && err.message ? err.message : String(err));
  }

  target.on('page-title-updated', (event) => {
    event.preventDefault();
    try {
      target.setTitle(EDITOR_TITLE);
    } catch (err) {
      /* ignore */
    }
  });
  target.once('ready-to-show', () => {
    if (editorWin !== target || target.isDestroyed()) return;
    editorReady = true;
    try {
      target.show();
      target.focus();
      app.focus({ steal: true });
      // The editor is the topmost window: above every live overlay preview
      // (including the dimmed teleport card) and above the big map's band.
      raiseEditorWindow();
    } catch (err) {
      try {
        target.showInactive();
        raiseEditorWindow();
      } catch (showErr) {
        /* ignore */
      }
    }
    sendEditorState();
    log('editor shown', editorPayload().panels.map((panel) => `${panel.id}:${panel.width}x${panel.height}`));
    try {
      globalShortcut.register('Escape', () => requestEditorClose());
    } catch (err) {
      log('editor escape shortcut failed', err && err.message ? err.message : String(err));
    }
  });
  target.on('close', (event) => {
    if (shuttingDown || editorDestroying) return;
    event.preventDefault();
    requestEditorClose();
  });
  target.on('closed', () => {
    if (editorWin !== target) return;
    editorWin = null;
    editorReady = false;
  });

  const contents = target.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('did-finish-load', () => sendEditorState());
  contents.on('before-input-event', (_event, input) => {
    if (input && input.type === 'keyDown' && input.key === 'Escape') {
      requestEditorClose();
    }
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
    if (!isMainFrame) return;
    log('editor did-fail-load', errorCode, errorDescription, validatedUrl);
  });
  contents.on('render-process-gone', (_event, details) => {
    log('editor render-process-gone', details && details.reason ? details.reason : 'unknown');
    if (!details || details.reason === 'clean-exit') return;
    setTimeout(() => {
      if (editorWin === target && !target.isDestroyed()) target.reload();
    }, 600);
  });

  target.loadFile(RENDERER_EDITOR).catch((err) => {
    log('editor load failed', err && err.message ? err.message : String(err));
  });
  return target;
}

function destroyEditorWindow() {
  const target = editorWin;
  editorWin = null;
  editorReady = false;
  if (!target || target.isDestroyed()) return;
  try {
    globalShortcut.unregister('Escape');
  } catch (err) {
    /* ignore */
  }
  editorDestroying = true;
  try {
    target.destroy();
  } catch (err) {
    log('editor destroy failed', err && err.message ? err.message : String(err));
  }
  editorDestroying = false;
}

function requestEditorClose() {
  if (!editorWin || editorWin.isDestroyed()) return;
  // Never let a stale state echo resurrect the editor: it only reopens on an
  // explicit edit_gui from the launcher (or after the host writes open=false
  // and then true again).
  editorSuppressReopen = true;
  log('editor close requested by user');
  destroyEditorWindow();
  deliverCommand({ cmd: 'set_editor_open', args: { value: false } }).catch(() => {});
  // Restore the normal overlay immediately: payloads lose editor_preview, the
  // style opacity/dim is dropped, the teleport preview hides and the launcher
  // may come back as soon as the host reports it visible.
  if (overlayState) {
    applyOverlayState(overlayState);
  } else {
    applyOverlayMouse();
    applyOverlayLauncher(true);
    syncKillfeedVisibility();
  }
}

function applyEditorState() {
  if (!editorRequestedOpen()) {
    if (editorWin && !editorWin.isDestroyed()) {
      log('editor closed by state');
      destroyEditorWindow();
      applyOverlayMouse();
      applyOverlayLauncher(!overlayState || overlayState.launcher_visible !== false);
      syncKillfeedVisibility();
    }
    return;
  }
  // After a user close the editor only comes back through an explicit launcher
  // command (genoma:send edit_gui/set_editor_open true clears the flag), so a
  // stale `editor.open=true` echo can never resurrect it.
  if (editorSuppressReopen) return;
  if (!editorWin || editorWin.isDestroyed()) {
    createEditorWindow();
  } else if (!editorWin.isVisible()) {
    try {
      editorWin.show();
      editorWin.focus();
      raiseEditorWindow();
    } catch (err) {
      /* ignore */
    }
    sendEditorState();
  } else {
    raiseEditorWindow();
    sendEditorState();
  }
  // The editor owns input while it is open; the launcher would only be in the way.
  if (win && !win.isDestroyed() && win.isVisible()) {
    win.hide();
    launcherShown = false;
    launcherPendingShow = false;
    log('launcher hidden by editor');
  }
}

// Applies one editor:set-bounds call. Map/HUD/kill-feed windows keep writing
// their geometry to overlay_geom.json for the backend; teleport/hint geometry
// lives in overlay_style.json (teleport x/y/width/height; hint fx/fy derived
// from its absolute rect). `attach`/`detach` patches are persisted for every
// panel (the editor itself cascades attached children in smart mode).
function applyEditorPanelBounds(panel, raw) {
  if (!validStyleElementId(panel)) return null;
  const data = raw && typeof raw === 'object' ? raw : {};
  const area = editorWorkArea();
  const numOr = (value, fallback) => {
    const n = styleFiniteNumber(value);
    return n === null ? fallback : Math.round(n);
  };
  let styleChanged = false;
  let attachChanged = false;

  const applyAttach = () => {
    const el = styleElement(panel);
    let next;
    let patched = false;
    if (data.detach === true) {
      next = null;
      patched = true;
    } else if (Object.prototype.hasOwnProperty.call(data, 'attach')) {
      if (data.attach === null) {
        next = null;
        patched = true;
      } else {
        const normalized = normalizeAttach(data.attach, panel);
        if (normalized) {
          next = normalized;
          patched = true;
        }
      }
    }
    if (!patched) return;
    if (stableStringify(el.attach) !== stableStringify(next)) {
      el.attach = next;
      attachChanged = true;
    }
  };

  if (panel === 'map') {
    if (!mapWin || mapWin.isDestroyed()) return null;
    const caption = Math.max(0, Math.round(numberOr(mapGeom.caption, OVERLAY_DEFAULT_CAPTION)));
    const size = Math.round(clampNumber(numOr(data.width, mapGeom.size), OVERLAY_MIN_SIZE, OVERLAY_MAX_SIZE));
    const height = size + caption;
    const x = Math.round(clampNumber(
      numOr(data.x, mapGeom.x), area.x, Math.max(area.x, area.x + area.width - size)
    ));
    const y = Math.round(clampNumber(
      numOr(data.y, mapGeom.y), area.y, Math.max(area.y, area.y + area.height - height)
    ));
    try {
      mapWin.setBounds({ x, y, width: size, height });
    } catch (err) {
      log('editor map setBounds failed', err && err.message ? err.message : String(err));
      return null;
    }
    mapGeom = { x, y, size, caption };
    applyAttach();
    return { x, y, width: size, height, styleChanged: attachChanged };
  }
  if (panel === 'hud') {
    if (!hudWin || hudWin.isDestroyed()) return null;
    const height = Math.max(40, Math.round(numberOr(hudGeom.height, 120)));
    const width = Math.round(clampNumber(
      numOr(data.width, hudGeom.width), OVERLAY_MIN_HUD_WIDTH, OVERLAY_MAX_HUD_WIDTH
    ));
    const x = Math.round(clampNumber(
      numOr(data.x, hudGeom.x), area.x, Math.max(area.x, area.x + area.width - width)
    ));
    const y = Math.round(clampNumber(
      numOr(data.y, hudGeom.y), area.y, Math.max(area.y, area.y + area.height - height)
    ));
    try {
      hudWin.setBounds({ x, y, width, height });
    } catch (err) {
      log('editor hud setBounds failed', err && err.message ? err.message : String(err));
      return null;
    }
    hudGeom = { x, y, width, height };
    applyAttach();
    return { x, y, width, height, styleChanged: attachChanged };
  }
  if (panel === 'killfeed') {
    if (!feedWin || feedWin.isDestroyed()) return null;
    const height = Math.max(24, Math.round(numberOr(feedHeight || feedGeom.height, OVERLAY_FEED_DEFAULT_HEIGHT)));
    const width = Math.round(clampNumber(
      numOr(data.width, feedGeom.width), OVERLAY_MIN_FEED_WIDTH, OVERLAY_MAX_FEED_WIDTH
    ));
    const x = Math.round(clampNumber(
      numOr(data.x, feedGeom.x), area.x, Math.max(area.x, area.x + area.width - width)
    ));
    const y = Math.round(clampNumber(
      numOr(data.y, feedGeom.y), area.y, Math.max(area.y, area.y + area.height - height)
    ));
    try {
      feedWin.setBounds({ x, y, width, height });
    } catch (err) {
      log('editor killfeed setBounds failed', err && err.message ? err.message : String(err));
      return null;
    }
    feedGeom = { x, y, width, height };
    applyAttach();
    return { x, y, width, height, styleChanged: attachChanged };
  }
  if (panel === 'teleport') {
    const style = styleElement('teleport');
    const current = teleportWindowBounds();
    const width = Math.round(clampNumber(
      numOr(data.width, current.width), TELEPORT_MIN_WIDTH, TELEPORT_MAX_WIDTH
    ));
    const height = Math.round(clampNumber(
      numOr(data.height, current.height), TELEPORT_MIN_HEIGHT, TELEPORT_MAX_HEIGHT
    ));
    const x = Math.round(clampNumber(
      numOr(data.x, current.x), area.x, Math.max(area.x, area.x + area.width - width)
    ));
    const y = Math.round(clampNumber(
      numOr(data.y, current.y), area.y, Math.max(area.y, area.y + area.height - height)
    ));
    if (style.x !== x || style.y !== y || style.width !== width || style.height !== height) styleChanged = true;
    style.x = x;
    style.y = y;
    style.width = width;
    style.height = height;
    if (teleportWin && !teleportWin.isDestroyed()) {
      try {
        teleportWin.setBounds({ x, y, width, height });
      } catch (err) {
        log('editor teleport setBounds failed', err && err.message ? err.message : String(err));
      }
    }
    applyAttach();
    return { x, y, width, height, styleChanged: styleChanged || attachChanged };
  }
  if (panel === 'hint') {
    const hint = styleElement('hint');
    const mapRect = editorMapRect();
    const current = editorHintRect(mapRect);
    const rx = numOr(data.x, current.x);
    const ry = numOr(data.y, current.y);
    const size = Math.max(1, mapRect.width);
    // Inverse of editorHintRect: x is the centre (-w/2), y is the top edge.
    const fx = styleRound(clampNumber((rx + current.width / 2 - mapRect.x) / size, 0, 1), 5);
    const fy = styleRound(clampNumber((ry - mapRect.y) / size, 0, 1), 5);
    if (hint.fx !== fx || hint.fy !== fy) {
      hint.fx = fx;
      hint.fy = fy;
      styleChanged = true;
    }
    applyAttach();
    const rect = editorHintRect(mapRect);
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, styleChanged: styleChanged || attachChanged };
  }
  return null;
}

function editorSenderOk(event) {
  return Boolean(editorWin && !editorWin.isDestroyed()
    && event && event.sender === editorWin.webContents);
}

// editor:set-style patch validation. Only enabled/scale/opacity/color (and
// fx/fy for the hint) are accepted; unknown keys and invalid values are
// ignored so a buggy renderer can never corrupt the style file.
function applyStylePatch(element, rawPatch) {
  const el = styleElement(element);
  const patch = rawPatch && typeof rawPatch === 'object' && !Array.isArray(rawPatch) ? rawPatch : {};
  let changed = false;
  let enabledChanged = false;
  let enabledRequested = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
    const next = styleBoolOrNull(patch.enabled);
    if (next !== null) {
      enabledRequested = true;
      if (next !== el.enabled) {
        el.enabled = next;
        changed = true;
        enabledChanged = true;
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'scale')) {
    const n = styleFiniteNumber(patch.scale);
    if (n !== null) {
      const next = Math.round(clampNumber(n, STYLE_SCOPE.scale[0], STYLE_SCOPE.scale[1]));
      if (next !== el.scale) {
        el.scale = next;
        changed = true;
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'opacity')) {
    const n = styleFiniteNumber(patch.opacity);
    if (n !== null) {
      const next = Math.round(clampNumber(n, STYLE_SCOPE.opacity[0], STYLE_SCOPE.opacity[1]));
      if (next !== el.opacity) {
        el.opacity = next;
        changed = true;
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'color')) {
    if (patch.color === null) {
      if (el.color !== null) {
        el.color = null;
        changed = true;
      }
    } else if (typeof patch.color === 'string') {
      const next = normalizeHexColor(patch.color, null);
      if (next && next !== el.color) {
        el.color = next;
        changed = true;
      }
    }
  }
  if (element === 'hint') {
    for (const key of ['fx', 'fy']) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const n = styleFiniteNumber(patch[key]);
      if (n === null) continue;
      const next = styleRound(clampNumber(n, 0, 1), 5);
      if (next !== el[key]) {
        el[key] = next;
        changed = true;
      }
    }
  }
  return { changed, enabledChanged, enabledRequested };
}

ipcMain.on('editor:set-bounds', (event, raw) => {
  if (!editorSenderOk(event)) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  const panel = String(data.panel || '');
  const applied = applyEditorPanelBounds(panel, data);
  if (!applied) return;
  overlayGeomLockUntil = Date.now() + OVERLAY_GEOM_LOCK_MS;
  if (applied.styleChanged) scheduleStylePersist(data.final === true);
  if (panel === 'teleport' || panel === 'hint') {
    // style-owned geometry / anchors: push the live previews (teleport window
    // bounds, hint position in the map payload, opacities) and the editor state.
    applyOverlayState(overlayState || {});
  } else {
    // map/HUD/kill-feed keep using overlay_geom.json for the backend.
    scheduleGeomWrite();
    sendOverlayState();
    sendEditorState();
  }
  if (data.final === true) {
    log('editor commit', {
      panel,
      bounds: { x: applied.x, y: applied.y, width: applied.width, height: applied.height },
      styleChanged: Boolean(applied.styleChanged)
    });
  }
});

ipcMain.on('editor:close', (event) => {
  if (!editorSenderOk(event)) return;
  requestEditorClose();
});

ipcMain.on('editor:request-state', (event) => {
  if (!editorSenderOk(event)) return;
  sendEditorState();
});

// editor:set-style {element, patch} -> validate, persist atomically, sync the
// enabled toggle to the backend for map/hud/killfeed, then re-apply the overlay
// (payloads + window opacities + editor state). Colours never go to the host.
ipcMain.on('editor:set-style', (event, raw) => {
  if (!editorSenderOk(event)) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  const element = typeof raw === 'string' ? raw : String(data.element || data.id || '');
  if (!validStyleElementId(element)) return;
  const patch = data.patch && typeof data.patch === 'object' && !Array.isArray(data.patch) ? data.patch : {};
  const result = applyStylePatch(element, patch);
  // Any valid `enabled` patch is mirrored to the backend for map/hud/killfeed,
  // even when style.enabled already had that value: the effective toggle can
  // still be off because the backend flag (disable_minimap / hud.enabled /
  // killfeed.enabled) is off, and pressing «Показывать» must switch it back on.
  if (result.enabledRequested && (element === 'map' || element === 'hud' || element === 'killfeed')) {
    syncBackendEnabled(element, styleElement(element).enabled === true);
  }
  if (!result.changed) {
    sendEditorState();
    return;
  }
  writeOverlayStyleNow();
  const current = styleElement(element);
  log('editor style', {
    element,
    enabled: current.enabled,
    scale: current.scale,
    opacity: current.opacity,
    color: current.color,
    enabledChanged: result.enabledChanged,
    enabledRequested: result.enabledRequested
  });
  applyOverlayState(overlayState || {});
});

// editor:set-snap {mode, grid_size}: persisted editor snapping mode / grid step.
ipcMain.on('editor:set-snap', (event, raw) => {
  if (!editorSenderOk(event)) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  let changed = false;
  if (typeof data.mode === 'string' && STYLE_SNAP_MODES.indexOf(data.mode) >= 0
    && overlayStyle.snap_mode !== data.mode) {
    overlayStyle.snap_mode = data.mode;
    changed = true;
  }
  const rawGrid = data.grid_size !== undefined ? data.grid_size : data.gridSize;
  const grid = styleFiniteNumber(rawGrid);
  if (grid !== null) {
    const next = Math.round(clampNumber(grid, STYLE_SCOPE.grid[0], STYLE_SCOPE.grid[1]));
    if (next !== overlayStyle.grid_size) {
      overlayStyle.grid_size = next;
      changed = true;
    }
  }
  if (changed) {
    writeOverlayStyleNow();
    log('editor snap', { snap_mode: overlayStyle.snap_mode, grid_size: overlayStyle.grid_size });
  }
  sendEditorState();
});

// editor:select {id}: runtime-only selection echoed back in editor:state.
ipcMain.on('editor:select', (event, raw) => {
  if (!editorSenderOk(event)) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  const id = typeof raw === 'string' ? raw : String(data.id !== undefined ? data.id : '');
  if (!validStyleElementId(id)) return;
  if (selectedId !== id) {
    selectedId = id;
    log('editor select', { id });
  }
  sendEditorState();
});

// editor:reset-element {element}: appearance/enabled/attach back to factory
// defaults (teleport geometry -> auto bottom-right 360x132; hint anchor ->
// 0.5/0.012). Map/HUD/kill-feed position is kept; the backend toggle is
// re-enabled for those three.
ipcMain.on('editor:reset-element', (event, raw) => {
  if (!editorSenderOk(event)) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  const element = typeof raw === 'string' ? raw : String(data.element || data.id || '');
  if (!validStyleElementId(element)) return;
  overlayStyle.elements[element] = defaultStyleElement(element);
  writeOverlayStyleNow();
  if (element === 'map' || element === 'hud' || element === 'killfeed') {
    syncBackendEnabled(element, true);
  }
  log('editor reset element', { element });
  applyOverlayState(overlayState || {});
});

// -------------------------------------------------------------- geometry file
function refreshGeomFromWindows() {
  if (mapWin && !mapWin.isDestroyed() && !mapBigActive() && !mapBigWas) {
    const bounds = mapWin.getBounds();
    mapGeom = {
      x: bounds.x,
      y: bounds.y,
      size: bounds.width,
      caption: Math.max(0, bounds.height - bounds.width)
    };
  }
  if (hudWin && !hudWin.isDestroyed()) {
    const bounds = hudWin.getBounds();
    hudGeom = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
  if (feedWin && !feedWin.isDestroyed()) {
    const bounds = feedWin.getBounds();
    feedGeom = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
  }
}

function scheduleGeomWrite() {
  if (geomTimer) return;
  geomTimer = setTimeout(() => {
    geomTimer = null;
    writeGeomFile();
  }, OVERLAY_GEOM_DEBOUNCE_MS);
}

function writeGeomFile() {
  if (!overlayArmed) return; // no host that would read it (dev without overlay state)
  refreshGeomFromWindows();
  const payload = {
    map: {
      x: mapGeom.x,
      y: mapGeom.y,
      size: mapGeom.size,
      caption: mapGeom.caption
    },
    hud: {
      x: hudGeom.x,
      y: hudGeom.y,
      width: hudGeom.width,
      height: hudGeom.height
    }
  };
  if (feedWin && !feedWin.isDestroyed()) {
    payload.killfeed = {
      x: feedGeom.x,
      y: feedGeom.y,
      width: feedGeom.width
    };
  }
  const json = JSON.stringify(payload);
  if (json === lastGeomJson) return;
  lastGeomJson = json;
  const tmp = geomPath + '.tmp';
  try {
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, geomPath);
    log('overlay geom written', payload);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      try {
        fs.mkdirSync(path.dirname(geomPath), { recursive: true });
        fs.writeFileSync(tmp, json, 'utf8');
        fs.renameSync(tmp, geomPath);
        log('overlay geom written', payload);
        return;
      } catch (retryErr) {
        log('overlay geom write failed', retryErr && retryErr.message ? retryErr.message : String(retryErr));
        return;
      }
    }
    log('overlay geom write failed', err && err.message ? err.message : String(err));
  }
}

// ------------------------------------------------------------------ watcher
function startOverlayWatcher() {
  if (overlayTimer) return;
  overlayTimer = setInterval(() => pollOverlayState(false), OVERLAY_POLL_MS);
  pollOverlayState(true);
}

function stopOverlayWatcher() {
  if (overlayTimer) clearInterval(overlayTimer);
  overlayTimer = null;
}

function pollOverlayState(force) {
  if (shuttingDown) return;
  const read = readOverlayFile();
  if (!read) {
    if (overlayArmed && overlayLastGoodAt
      && Date.now() - overlayLastGoodAt > OVERLAY_STALE_AFTER_MS) {
      log('overlay state is stale, quitting', {
        overlayPath,
        lastGoodMs: Date.now() - overlayLastGoodAt
      });
      quitApp();
    }
    return;
  }
  overlayLastGoodAt = Date.now();
  if (!overlayArmed) {
    overlayArmed = true;
    overlayArmedAt = Date.now();
    log('overlay armed', { overlayPath, geomPath });
  }
  // The host writes every ~200 ms; a frozen file means it is gone. Give a
  // grace window after arming so an old leftover file cannot kill startup.
  const freshAt = Math.max(read.mtime || 0, overlayArmedAt);
  const age = Date.now() - freshAt;
  if (age > OVERLAY_STALE_AFTER_MS) {
    log('overlay state is stale (not refreshed), quitting', {
      overlayPath,
      mtimeAgeMs: read.mtime ? Math.round(Date.now() - read.mtime) : null
    });
    quitApp();
    return;
  }
  const key = stableStringify(read.data);
  if (!force && key === overlayStateKey) return;
  try {
    applyOverlayState(read.data);
    overlayStateKey = key;
    log('overlay state applied', {
      map: Boolean(read.data.map && read.data.map.visible !== false),
      hud: Boolean(read.data.hud && read.data.hud.visible !== false),
      launcher: read.data.launcher_visible !== false
    });
  } catch (err) {
    // Never let a malformed state kill the overlay loop; retry on the next tick.
    log('overlay state apply failed', err && err.stack ? err.stack : String(err));
  }
}

// ------------------------------------------------------- overlay layout IPC
// The HUD reports its measured content height; the map reports the measured
// height of the area below its square (compact caption strip or 2x2 stats
// panel). The map window height follows that measurement.
ipcMain.on('overlay:hud-height', (event, rawHeight) => {
  if (!hudWin || hudWin.isDestroyed() || event.sender !== hudWin.webContents) return;
  const height = Math.round(clampNumber(rawHeight, 40, 800));
  const bounds = hudWin.getBounds();
  if (Math.abs(bounds.height - height) < 1) return;
  try {
    hudWin.setSize(bounds.width, height);
    hudGeom = { x: bounds.x, y: bounds.y, width: bounds.width, height };
    scheduleGeomWrite();
    log('overlay hud sized', { width: bounds.width, height });
  } catch (err) {
    log('overlay hud resize failed', err && err.message ? err.message : String(err));
  }
});

ipcMain.on('overlay:map-extra', (event, rawHeight) => {
  if (!mapWin || mapWin.isDestroyed() || event.sender !== mapWin.webContents) return;
  const extra = Math.round(clampNumber(rawHeight, 0, 320));
  const map = overlayMapPayload(overlayState);
  if (map.big_map) return; // full-screen menu: no stats area below the plate to measure
  // Both modes are measured by the map renderer: the stats block below the
  // square plate is either the compact caption strip (scaled: 12/24/36/48 px)
  // or the 2x2 stats panel (36..140 px). Store per mode so caption<->panel
  // switches keep a valid height until the next measurement arrives.
  const panelMode = map.position === 'panel';
  const previous = panelMode ? mapPanelExtra : mapCaptionExtra;
  const unchanged = Math.abs(extra - previous) < 1;
  if (panelMode) mapPanelExtra = extra;
  else mapCaptionExtra = extra;
  // Measured extra is authoritative: resize the window height directly around
  // its current bounds (like overlay:hud-height) instead of going through
  // applyMapBounds(), which must not snap x/y/width back to a possibly stale
  // state mid-drag and is skipped while overlayGeomLockUntil is active. Even
  // when the stored measurement is unchanged the current height is checked, so
  // returning from panel mode to caption mode with the same scale still fixes
  // the window height. The host ignores the caption in overlay_geom.json (it
  // always sends its own 24 px CAPTION_H), so persisting the measured strip is
  // feedback-safe.
  const bounds = mapWin.getBounds();
  const wantedHeight = Math.max(40, Math.round(bounds.width + mapExtraTarget(map)));
  if (unchanged && Math.abs(bounds.height - wantedHeight) < 1) return;
  if (Math.abs(bounds.height - wantedHeight) >= 1) {
    try {
      mapWin.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: wantedHeight });
      mapGeom = { x: bounds.x, y: bounds.y, size: bounds.width, caption: wantedHeight - bounds.width };
      scheduleGeomWrite();
      sendEditorState();
    } catch (err) {
      log('overlay map stats resize failed', err && err.message ? err.message : String(err));
      return;
    }
  }
  log('overlay map stats area', { mode: panelMode ? 'panel' : 'caption', extra, height: wantedHeight });
});

ipcMain.on('overlay:killfeed-size', (event, raw) => {
  if (!feedWin || feedWin.isDestroyed() || event.sender !== feedWin.webContents) return;
  const data = raw && typeof raw === 'object' ? raw : {};
  const measured = Math.round(clampNumber(data.height, 0, 1200));
  const entries = Math.max(0, Math.round(numberOr(data.entries, 0)));
  const editorOpen = editorActiveOrRequested();
  const feed = overlayKillfeedPayload(overlayState);
  if (measured <= 0
      || (entries <= 0 && !editorOpen && feed.style !== 'panel')
      || (!feed.visible && !editorOpen)) {
    feedHeight = 0;
    if (feedWin.isVisible()) {
      feedWin.hide();
      log('overlay killfeed hidden');
    }
    scheduleGeomWrite();
    sendEditorState();
    return;
  }
  // Measured size is authoritative: apply immediately even while the state
  // geometry lock is active, keep the current x/y/width (the editor may be
  // dragging right now) and never keep a smaller stale height.
  feedHeight = Math.max(24, Math.min(1200, measured + 2));
  const bounds = feedWin.getBounds();
  const height = killfeedWindowHeight(overlayKillfeedPayload(overlayState));
  try {
    setFeedBoundsAnimated({ x: bounds.x, y: bounds.y, width: bounds.width, height });
  } catch (err) {
    log('overlay killfeed resize failed', err && err.message ? err.message : String(err));
  }
  overlayGeomLockUntil = Date.now() + OVERLAY_GEOM_LOCK_MS;
  scheduleGeomWrite();
  setOverlayWindowVisible(feedWin, true, 'killfeed');
  sendEditorState();
});

// Measured hint rect (CSS px inside the square map plate) reported by the map
// renderer. The editor uses it for the hint panel box and to convert a dragged
// absolute rect back into fx/fy anchors stored in overlay_style.json.
ipcMain.on('overlay:hint-size', (event, raw) => {
  if (!mapWin || mapWin.isDestroyed() || event.sender !== mapWin.webContents) return;
  let width = NaN;
  let height = NaN;
  if (Array.isArray(raw)) {
    width = Number(raw[0]);
    height = Number(raw[1]);
  } else if (raw && typeof raw === 'object') {
    width = Number(raw.width);
    height = Number(raw.height);
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const next = {
    width: Math.round(clampNumber(width, 20, 1200)),
    height: Math.round(clampNumber(height, 10, 400))
  };
  if (next.width === hintSize.width && next.height === hintSize.height) return;
  hintSize = next;
  log('overlay hint size', hintSize);
  sendEditorState();
});

// Measured height of the notification toast stack (CSS px), reported by the
// notify renderer itself. The window keeps its top-right anchor (right-24,
// top-24) and fixed width; only the height follows the content, clamped to
// [NOTIFY_MIN_HEIGHT, NOTIFY_MAX_HEIGHT]. Only the notify window may report it.
ipcMain.on('overlay:notify-height', (event, raw) => {
  const target = notifyWin;
  if (!target || target.isDestroyed() || event.sender !== target.webContents) return;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return;
  const height = Math.round(clampNumber(value, NOTIFY_MIN_HEIGHT, NOTIFY_MAX_HEIGHT));
  if (height === notifyHeight) return;
  notifyHeight = height;
  const want = notifyWindowBounds(height);
  try {
    const bounds = target.getBounds();
    if (bounds.x !== want.x || bounds.y !== want.y
      || bounds.width !== want.width || bounds.height !== want.height) {
      target.setBounds(want);
    }
    log('overlay notify height', { height });
  } catch (err) {
    log('overlay notify bounds failed', err && err.message ? err.message : String(err));
  }
});

// Teleport card buttons: forward the decision to the Python host. Both channel
// names are accepted (`overlay:teleport-respond` per task contract, plus the
// `overlay:respond-teleport` alias used by the overlay UI).
async function handleTeleportRespond(_event, id, accept) {
  const request = normalizeTeleportRequest(overlayState && overlayState.teleport_request);
  const requestedId = id === null || id === undefined ? '' : String(id);
  const currentId = request ? String(request.id) : '';
  const targetId = requestedId || currentId;
  if (!targetId) return { ok: false, error: 'no teleport request' };
  if (request && requestedId && requestedId !== currentId) {
    log('overlay teleport respond ignored: stale request id', { requestedId, currentId });
    return { ok: false, stale: true };
  }
  if (teleportResponded.has(targetId)) {
    log('overlay teleport respond ignored: duplicate', { id: targetId });
    return { ok: true, duplicate: true };
  }
  teleportResponded.add(targetId);
  if (teleportResponded.size > 64) {
    const first = teleportResponded.values().next();
    if (!first.done) teleportResponded.delete(first.value);
  }
  const value = accept === true || accept === 1 || accept === 'true';
  log('overlay teleport respond', { id: targetId, accept: value });
  try {
    const result = await deliverCommand({
      cmd: 'respond_teleport',
      args: { id: targetId, accept: value }
    });
    return { ok: Boolean(result && result.ok), transport: result && result.transport, id: targetId, accept: value };
  } catch (err) {
    log('overlay teleport respond failed', err && err.message ? err.message : String(err));
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

ipcMain.handle('overlay:teleport-respond', handleTeleportRespond);
ipcMain.handle('overlay:respond-teleport', handleTeleportRespond);

// ------------------------------------------------------------------ market
// overlay:get-market -> parsed BASE_DIR/market_state.json (backend task-54).
// Read fresh on every invoke (the UI polls ~1/s; the file is a few hundred KB)
// so nobody can ever see a stale balance/listing cache. Missing, unreadable,
// non-object or structurally invalid files all resolve to the neutral loading
// fallback; a valid file keeps every backend field and gets safe defaults for
// ok/loading/error/listings/count.
function marketFallback() {
  return { ok: false, loading: true, error: '', listings: [], count: 0 };
}

async function handleGetMarket() {
  let raw;
  try {
    raw = await fs.promises.readFile(marketStatePath, 'utf8');
  } catch (err) {
    return marketFallback();
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return marketFallback();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.listings)) {
    return marketFallback();
  }
  const listings = parsed.listings;
  return Object.assign({}, parsed, {
    ok: parsed.ok === true,
    loading: parsed.loading === true,
    error: typeof parsed.error === 'string' ? parsed.error : '',
    listings,
    count: Number.isFinite(parsed.count) ? Math.max(0, Math.round(parsed.count)) : listings.length
  });
}

ipcMain.handle('overlay:get-market', handleGetMarket);
// Explicit user gesture from the map renderer (menu/chat/filters). Only the
// map window may call it; see handleEnsureFocus() for the state checks.
ipcMain.handle('overlay:ensure-focus', handleEnsureFocus);

function closeOverlayWindows() {
  cancelBigMapFocusAttempts('closeOverlayWindows');
  cancelNotifyExpiry();
  hideNotifyWindow();
  hideTeleportWindow();
  destroyEditorWindow();
  const targets = [['map', mapWin], ['hud', hudWin], ['killfeed', feedWin], ['notify', notifyWin]];
  for (const [key, target] of targets) {
    if (!target || target.isDestroyed()) continue;
    try {
      target.destroy();
    } catch (err) {
      log(`overlay ${key} destroy failed`, err && err.message ? err.message : String(err));
    }
  }
  mapWin = null;
  hudWin = null;
  feedWin = null;
  notifyWin = null;
  mapReady = false;
  hudReady = false;
  feedReady = false;
  notifyReady = false;
  mapIgnoreMouse = null;
  hudIgnoreMouse = null;
  feedIgnoreMouse = null;
  notifyIgnoreMouse = null;
  notifySentKey = null;
  notifyHeight = 0;
}

// ------------------------------------------------------------------ backend
// Packaged single-exe mode: Electron is the entry point and starts the Python
// backend, which then writes overlay_state.json. A Python host that started us
// (dev mode) passes --state/--overlay, so we never double-spawn.
function backendArgs() {
  return [
    '--backend-only',
    '--base', BASE_DIR,
    '--overlay', overlayPath,
    '--state', statePath,
    '--cmd', cmdPath,
    '--preview', previewPath
  ];
}

function spawnBackend() {
  if (backendProc || backendToKill) return;
  if (!BACKEND_ENABLED || !BACKEND_EXE) return;
  try {
    if (!fs.statSync(BACKEND_EXE).isFile()) {
      log('backend not found', BACKEND_EXE);
      return;
    }
  } catch (err) {
    log('backend not found', BACKEND_EXE);
    return;
  }
  try {
    fs.mkdirSync(BASE_DIR, { recursive: true });
  } catch (err) {
    /* a read-only base is fine; the backend reports its own errors */
  }
  const args = backendArgs();
  const env = Object.assign({}, process.env, {
    GENOMAMAP_BACKEND_ONLY: '1',
    GENOMAMAP_BASE: BASE_DIR
  });
  delete env.ELECTRON_RUN_AS_NODE;
  backendShellSpawn = /\.(bat|cmd)$/i.test(BACKEND_EXE);
  let child = null;
  try {
    if (backendShellSpawn) {
      const quote = (value) => (/[\s"]/.test(value) ? '"' + String(value).replace(/"/g, '\\"') + '"' : String(value));
      const command = [BACKEND_EXE].concat(args).map(quote).join(' ');
      child = spawn(command, [], { shell: true, cwd: BASE_DIR, env, windowsHide: true, stdio: 'ignore' });
    } else {
      child = spawn(BACKEND_EXE, args, { cwd: BASE_DIR, env, windowsHide: true, stdio: 'ignore' });
    }
  } catch (err) {
    log('backend spawn failed', err && err.message ? err.message : String(err));
    return;
  }
  backendProc = child;
  log('backend started', {
    exe: BACKEND_EXE,
    pid: child.pid || null,
    shell: backendShellSpawn,
    args
  });
  child.on('error', (err) => {
    log('backend error', err && err.message ? err.message : String(err));
    if (backendProc === child) backendProc = null;
  });
  child.on('exit', (code, signal) => {
    log('backend exited', { code, signal });
    if (backendProc === child) backendProc = null;
  });
}

function terminateBackend() {
  const pending = backendToKill;
  if (backendKillTimer) {
    clearTimeout(backendKillTimer);
    backendKillTimer = null;
  }
  backendToKill = null;
  if (!pending) return;
  const { child, pid, shell } = pending;
  try {
    if (!child || child.killed) return;
    if (process.platform === 'win32' && pid) {
      // PyInstaller onefile is a parent + child pair and a cmd.exe wrapper is
      // another layer on top: always kill the whole tree.
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } else {
      child.kill();
    }
    log('backend killed', { pid: pid || null });
  } catch (err) {
    log('backend kill failed', err && err.message ? err.message : String(err));
  }
}

function killAllBackendProcesses() {
  if (process.platform !== 'win32') return;
  try {
    spawnSync('taskkill', ['/F', '/T', '/IM', 'GenomaMapBackend.exe'], {
      windowsHide: true,
      stdio: 'ignore'
    });
    log('reset: killed all GenomaMapBackend.exe');
  } catch (err) {
    log('reset: bulk backend kill failed', err && err.message ? err.message : String(err));
  }
}

function stopBackend(graceful) {
  const child = backendProc;
  if (!child) return;
  backendProc = null;
  backendToKill = { child, pid: child.pid, shell: backendShellSpawn };
  log('backend stopping', { pid: child.pid || null, graceful: Boolean(graceful) });
  if (!graceful) {
    terminateBackend();
    return;
  }
  // genoma:quit already delivered it; a duplicate would leave a stale quit
  // command file behind for the next backend start.
  if (!quitCommandSent) deliverCommand({ cmd: 'quit', args: {} }).catch(() => {});
  backendKillTimer = setTimeout(() => {
    backendKillTimer = null;
    terminateBackend();
  }, 800);
}

function startWatchers() {
  stopWatchers();
  refreshState(true);
  refreshPreview(true);

  stateTimer = setInterval(() => refreshState(false), STATE_POLL_MS);
  previewTimer = setInterval(() => refreshPreview(false), PREVIEW_POLL_MS);
  // A backend we just spawned needs a moment to boot and write its first
  // state; only then does the stale guard make sense.
  staleGuardArmedAt = Date.now() + (backendProc ? BACKEND_START_GRACE_MS : STALE_START_DELAY_MS);
  staleTimer = setInterval(checkStaleState, STALE_POLL_MS);
  steamCookieTimer = setInterval(syncSteamSessionCookie, 5000);
}

function stopWatchers() {
  if (stateTimer) clearInterval(stateTimer);
  if (previewTimer) clearInterval(previewTimer);
  if (staleTimer) clearInterval(staleTimer);
  if (steamCookieTimer) clearInterval(steamCookieTimer);
  if (topmostTimer) clearInterval(topmostTimer);
  stateTimer = null;
  previewTimer = null;
  staleTimer = null;
  steamCookieTimer = null;
  topmostTimer = null;
}

function checkStaleState() {
  if (shuttingDown) return;
  if (overlayArmed) return; // overlay_state.json is the liveness source in overlay mode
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
// Last-resort shutdown: kill the backend tree, destroy every window and exit
// the process even if a window/renderer is holding app.quit() up.
function hardExit() {
  try {
    terminateBackend();
  } catch (err) {
    /* ignore */
  }
  try {
    closeOverlayWindows();
  } catch (err) {
    /* ignore */
  }
  try {
    disposeSplash();
  } catch (err) {
    /* ignore */
  }
  try {
    if (win && !win.isDestroyed()) win.destroy();
  } catch (err) {
    /* ignore */
  }
  try {
    app.exit(0);
  } catch (err) {
    process.exit(0);
  }
}

function quitApp() {
  if (shuttingDown) return;
  shuttingDown = true;
  flushStylePersist();
  stopWatchers();
  stopOverlayWatcher();
  if (steamLoginCancel) steamLoginCancel();
  disposeSplash();
  closeOverlayWindows();
  stopBackend(true);
  setTimeout(hardExit, 1800);
  try {
    app.quit();
  } catch (err) {
    app.exit(0);
  }
}

function requestClose() {
  if (shuttingDown) return;
  shuttingDown = true;
  flushStylePersist();
  stopWatchers();
  stopOverlayWatcher();
  if (steamLoginCancel) steamLoginCancel();
  disposeSplash();
  closeOverlayWindows();
  stopBackend(true);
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
    try {
      app.quit();
    } catch (err) {
      app.exit(0);
    }
  }, 500);
  setTimeout(hardExit, 1800);
}

// ------------------------------------------------------------- reset actions
// Settings buttons in the launcher renderer:
//   reset-config -> wipe config.json + runtime files, relaunch (Steam session
//                   is intentionally kept);
//   reset-steam  -> clear the persist:genoma-steam storage and live.cookie in
//                   config.json, relaunch (user has to log in again).
// Both flows terminate the Python backend first so it cannot re-write the
// files we delete, then wait RESET_SETTLE_MS, do the work and relaunch.
function resetRuntimePaths() {
  const targets = new Set();
  for (const name of RESET_RUNTIME_FILES) targets.add(path.resolve(path.join(BASE_DIR, name)));
  for (const value of [statePath, cmdPath, previewPath, overlayPath, geomPath]) {
    if (value) targets.add(path.resolve(value));
  }
  return Array.from(targets);
}

function resetRemoveFiles(paths) {
  const removed = [];
  const failed = [];
  for (const source of paths) {
    for (const target of [source, source + '.tmp']) {
      let exists = false;
      try {
        exists = fs.existsSync(target);
      } catch (err) {
        failed.push({ file: target, error: err && err.message ? err.message : String(err) });
        continue;
      }
      if (!exists) continue;
      try {
        fs.rmSync(target, { force: true });
        removed.push(target);
      } catch (err) {
        failed.push({ file: target, error: err && err.message ? err.message : String(err) });
      }
    }
  }
  log('reset: files removed', { removed, failed });
  return { removed, failed };
}

function resetPrepare(kind) {
  if (resetInProgress) {
    log('reset ignored: already in progress', { kind });
    return false;
  }
  resetInProgress = true;
  log('reset started', { kind, baseDir: BASE_DIR });
  // Freeze everything: no watchers, no splash/login/overlay windows, no backend.
  shuttingDown = true;
  stopWatchers();
  stopOverlayWatcher();
  if (steamLoginCancel) {
    try {
      steamLoginCancel();
    } catch (err) {
      /* ignore */
    }
  }
  disposeSplash();
  closeOverlayWindows();
  if (win && !win.isDestroyed()) {
    try {
      win.hide();
    } catch (err) {
      /* ignore */
    }
  }
  // Immediate, non-graceful kill: a graceful quit could flush config.json again.
  stopBackend(false);
  return true;
}

function relaunchAndExit(kind) {
  killAllBackendProcesses();
  const args = process.argv.slice(1);
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || '';
  const relaunchTarget = portableExe || process.execPath;
  const relaunchArgs = portableExe ? [] : args;
  log('reset: relaunching app', { kind, args });
  let relaunched = false;
  try {
    app.relaunch({ execPath: relaunchTarget, args: relaunchArgs });
    relaunched = true;
  } catch (err) {
    log('reset: app.relaunch failed', err && err.message ? err.message : String(err));
  }
  if (!relaunched) {
    // Fallback so the user is never left without a launcher.
    try {
      const env = Object.assign({}, process.env);
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(relaunchTarget, relaunchArgs, {
        detached: true,
        stdio: 'ignore',
        cwd: process.cwd(),
        env
      });
      child.unref();
      log('reset: fallback spawn', { pid: child.pid || null });
    } catch (spawnErr) {
      log('reset: fallback spawn failed', spawnErr && spawnErr.message ? spawnErr.message : String(spawnErr));
    }
  }
  // app.exit skips before-quit/will-quit, so the removed files are not touched
  // again and windows cannot hold the exit up.
  setTimeout(() => {
    try {
      app.exit(0);
    } catch (err) {
      process.exit(0);
    }
  }, 60);
}

function resetConfigAction() {
  if (!resetPrepare('config')) return { ok: false, busy: true };
  setTimeout(() => {
    try {
      terminateBackend(); // belt and braces in case stopBackend had nothing to kill
    } catch (err) {
      /* ignore */
    }
    resetRemoveFiles([CONFIG_PATH].concat(resetRuntimePaths()));
    relaunchAndExit('config');
  }, RESET_SETTLE_MS);
  return { ok: true, pending: true };
}

async function clearSteamSessionData() {
  try {
    const partition = session.fromPartition(STEAM_PARTITION);
    try {
      await partition.clearStorageData({ storages: RESET_STEAM_STORAGES });
      log('reset steam: storage cleared', { storages: RESET_STEAM_STORAGES });
    } catch (err) {
      log('reset steam: first clear failed, retrying with supported storages', err && err.message ? err.message : String(err));
      await partition.clearStorageData({ storages: RESET_STEAM_STORAGE_FALLBACK });
      log('reset steam: storage cleared (fallback list)', { storages: RESET_STEAM_STORAGE_FALLBACK });
    }
    try {
      await partition.cookies.flushStore();
    } catch (err) {
      /* not fatal */
    }
    try {
      const remaining = await partition.cookies.get({});
      log('reset steam: cookies remaining after clear', Array.isArray(remaining) ? remaining.length : null);
    } catch (err) {
      /* not fatal */
    }
    return { ok: true };
  } catch (err) {
    log('reset steam: clearStorageData failed', err && err.message ? err.message : String(err));
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

function removeLiveCookieFromConfig() {
  let raw = '';
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      log('reset steam: config.json is missing, nothing to edit');
      return { ok: true, skipped: true };
    }
    log('reset steam: config.json read failed', err && err.message ? err.message : String(err));
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    log('reset steam: config.json is not valid JSON, left untouched', err && err.message ? err.message : String(err));
    return { ok: false, invalid: true };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    log('reset steam: config.json has unexpected shape, left untouched');
    return { ok: false, invalid: true };
  }
  const live = data.live;
  let changed = false;
  if (live && typeof live === 'object' && !Array.isArray(live)
    && Object.prototype.hasOwnProperty.call(live, 'cookie')) {
    delete live.cookie; // keep enabled/base_url/interval/ua and all other settings
    changed = true;
  }
  if (!changed) {
    log('reset steam: live.cookie is already absent');
    return { ok: true, changed: false };
  }
  try {
    const tmp = CONFIG_PATH + '.tmp';
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    // Same JSON formatting as the Python Config.save(): UTF-8, 2-space indent.
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, CONFIG_PATH);
  } catch (err) {
    log('reset steam: config.json write failed', err && err.message ? err.message : String(err));
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
  log('reset steam: live.cookie removed from config.json');
  return { ok: true, changed: true };
}

function resetSteamAction() {
  if (!resetPrepare('steam')) return { ok: false, busy: true };
  setTimeout(async () => {
    try {
      terminateBackend();
    } catch (err) {
      /* ignore */
    }
    const cleared = await clearSteamSessionData();
    const config = removeLiveCookieFromConfig();
    log('reset steam: finished', { cleared, config });
    relaunchAndExit('steam');
  }, RESET_SETTLE_MS);
  return { ok: true, pending: true };
}

// ---------------------------------------------------------------- IPC wiring
ipcMain.handle('genoma:send', async (_event, cmd, args) => {
  const name = normalizeCommand(cmd);
  if (!name) return { ok: false, error: 'empty command' };
  // An explicit editor request from the launcher is the only thing that may
  // reopen the editor after the user closed it.
  if (name === 'edit_gui'
    || (name === 'set_editor_open' && args && args.value !== false && args.value !== 0)) {
    editorSuppressReopen = false;
    // The host state may still say open=true (stale) or may only flip on the
    // next poll; honour the explicit request right away: re-apply the whole
    // overlay so the editor previews (map/HUD/kill-feed/teleport/hint) are
    // forced visible in the same pass that creates the editor window.
    if (overlayState) applyOverlayState(overlayState);
    else applyEditorState();
  }
  return deliverCommand({ cmd: name, args: normalizeArgs(args) });
});

ipcMain.on('genoma:minimize', () => {
  if (!win || win.isDestroyed()) return;
  try {
    win.minimize();
  } catch (err) {
    log('minimize failed', err && err.message ? err.message : String(err));
  }
});

// ------------------------------------------------------------ update check
// Only stable GitHub releases are considered. Prereleases are deliberately
// ignored so beta builds do not downgrade themselves to an older stable tag.
let updateCache = null;
let updateCacheAt = 0;

function versionParts(value) {
  const match = String(value || '').trim().replace(/^v/i, '')
    .match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function versionGreater(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

function githubJson(url) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        'User-Agent': 'GenomaMap',
        Accept: 'application/vnd.github+json'
      },
      timeout: 8000
    }, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        githubJson(response.headers.location).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error('github http ' + response.statusCode));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('github timeout')));
    request.on('error', reject);
  });
}

// Resolve the latest stable release without the GitHub REST API (which is
// rate-limited for anonymous clients). /releases/latest redirects to the tag
// page and already ignores prereleases and drafts.
function latestStableRelease() {
  return new Promise((resolve, reject) => {
    const request = https.get(
      'https://github.com/VSTARFALLV/GenomaMap/releases/latest',
      { headers: { 'User-Agent': 'GenomaMap' }, timeout: 8000 },
      (response) => {
        const location = response.headers && response.headers.location;
        response.resume();
        if (response.statusCode >= 300 && response.statusCode < 400 && location) {
          const match = String(location).match(/\/tag\/([^/?#]+)/);
          resolve({
            tag_name: match ? decodeURIComponent(match[1]) : '',
            html_url: location,
            prerelease: false
          });
          return;
        }
        reject(new Error('github http ' + response.statusCode));
      }
    );
    request.on('timeout', () => request.destroy(new Error('github timeout')));
    request.on('error', reject);
  });
}

async function checkRelease() {
  const now = Date.now();
  if (updateCache && now - updateCacheAt < 60 * 1000) return updateCache;
  const current = app.getVersion();
  const fallback = {
    ok: false,
    current,
    latest: '',
    update: false,
    url: 'https://github.com/VSTARFALLV/GenomaMap/releases',
    beta: String(current).includes('-'),
    error: 'network'
  };
  try {
    const latest = await latestStableRelease();
    if (!latest) {
      updateCache = fallback;
      updateCacheAt = now;
      return updateCache;
    }
    updateCache = {
      ok: true,
      current,
      latest: String(latest.tag_name).replace(/^v/i, ''),
      update: versionGreater(latest.tag_name, current),
      url: latest.html_url || 'https://github.com/VSTARFALLV/GenomaMap/releases',
      beta: String(current).includes('-'),
      error: ''
    };
    updateCacheAt = now;
    return updateCache;
  } catch (err) {
    updateCache = fallback;
    updateCacheAt = now;
    return updateCache;
  }
}

ipcMain.handle('genoma:check-update', async () => {
  try {
    return await checkRelease();
  } catch (err) {
    return {
      ok: false,
      current: app.getVersion(),
      latest: '',
      update: false,
      url: 'https://github.com/VSTARFALLV/GenomaMap/releases',
      beta: String(app.getVersion()).includes('-'),
      error: err && err.message ? err.message : String(err)
    };
  }
});

ipcMain.handle('genoma:open-external', async (_event, url) => {
  const target = typeof url === 'string' ? url : '';
  if (!/^https:\/\/github\.com\/VSTARFALLV\/GenomaMap(\/|$)/i.test(target)) {
    return { ok: false };
  }
  try {
    await shell.openExternal(target);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('genoma:open-latest-release', async () => {
  const fallback = 'https://github.com/VSTARFALLV/GenomaMap/releases/latest';
  try {
    // /releases/latest ignores prereleases and drafts: this is the actual
    // latest stable release, even when the client itself is old.
    const latest = await latestStableRelease();
    const url = latest && latest.html_url ? String(latest.html_url) : fallback;
    if (/^https:\/\/github\.com\/VSTARFALLV\/GenomaMap(\/|$)/i.test(url)) {
      await shell.openExternal(url);
      return { ok: true, url, tag: String(latest.tag_name || '') };
    }
    await shell.openExternal(fallback);
    return { ok: true, url: fallback, tag: '' };
  } catch (err) {
    try {
      await shell.openExternal(fallback);
      return { ok: true, url: fallback, tag: '' };
    } catch (openErr) {
      return { ok: false, error: openErr && openErr.message ? openErr.message : String(openErr) };
    }
  }
});

ipcMain.on('genoma:close', () => {
  if (overlayArmed && !shuttingDown) {
    hideLauncherFromUser();
    return;
  }
  requestClose();
});

ipcMain.handle('genoma:quit', async () => {
  quitCommandSent = true;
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

ipcMain.handle('genoma:import-cookie', async (_event, rawCookie) => {
  let value = String(rawCookie == null ? '' : rawCookie).trim();
  if (!value) return { ok: false, error: 'Пустая cookie' };
  if (!value.startsWith(STEAM_COOKIE_NAME + '=')) {
    value = STEAM_COOKIE_NAME + '=' + value.replace(/^genoma\.sid\s*=\s*/i, '');
  }
  if (value.length < 12) return { ok: false, error: 'Cookie слишком короткая' };
  try {
    const delivered = await deliverCommand({ cmd: 'set_cookie', args: { cookie: value } });
    return delivered && delivered.ok
      ? { ok: true }
      : { ok: false, error: (delivered && delivered.error) || 'Не удалось сохранить cookie' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('genoma:set-base', async (_event, rawBase) => {
  const text = String(rawBase == null ? '' : rawBase);
  const base = text.indexOf('genoma-evrima.ru') !== -1
    ? 'https://www.genoma-evrima.ru'
    : 'https://genoma-evrima.online';
  genomaBase = base;
  try {
    const partition = session.fromPartition(STEAM_PARTITION);
    await partition.clearStorageData({ storages: ['cookies'] });
  } catch (err) {
    log('genoma base: steam cookies clear failed', err && err.message ? err.message : String(err));
  }
  try {
    const delivered = await deliverCommand({ cmd: 'set_base_url', args: { value: base } });
    log('genoma base switched', { base, ok: delivered && delivered.ok });
    return { ok: Boolean(delivered && delivered.ok), base_url: base };
  } catch (err) {
    return { ok: false, base_url: base, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('genoma:reset-config', async () => {
  try {
    return resetConfigAction();
  } catch (err) {
    log('reset config failed', err && err.message ? err.message : String(err));
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('genoma:reset-steam', async () => {
  try {
    return resetSteamAction();
  } catch (err) {
    log('reset steam failed', err && err.message ? err.message : String(err));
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
    if (!win || win.isDestroyed()) return;
    if (!launcherShown) {
      // In overlay mode a second launch is the user asking for the launcher
      // back (the splash phase keeps waiting for the first reveal).
      if (overlayArmed) showLauncher();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(() => {
    log('starting', {
      statePath,
      cmdPath,
      previewPath,
      splashPath,
      baseDir: BASE_DIR,
      overlayPath,
      geomPath,
      backend: BACKEND_EXE,
      externalHost: EXTERNAL_HOST,
      packaged: app.isPackaged
    });
    // Packaged single-exe: start the Python backend before the first poll so
    // overlay_state.json starts appearing immediately.
    spawnBackend();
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
    createTray();
    startOverlayWatcher();
  });

  app.on('window-all-closed', () => {
    // In overlay mode the process belongs to the Python host; it decides when
    // to quit (stale state / quit command).
    if (overlayArmed && !shuttingDown) return;
    app.quit();
  });

  app.on('before-quit', () => {
    flushStylePersist();
    stopWatchers();
    stopOverlayWatcher();
    cancelBigMapFocusAttempts('before-quit');
    cancelNotifyExpiry();
    if (steamLoginCancel) steamLoginCancel();
    disposeSplash();
  });

  app.on('will-quit', () => {
    if (tray) {
      try { tray.destroy(); } catch (err) { /* ignore */ }
      tray = null;
    }
    terminateBackend();
  });
}
