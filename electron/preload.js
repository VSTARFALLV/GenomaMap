'use strict';

/*
 * GenomaMap launcher — preload bridge.
 *
 * Exposes the only renderer API: window.genoma
 *   onState(cb)   -> unsubscribe()   state snapshots from launcher_state.json
 *   onPreview(cb) -> unsubscribe()   "data:image/png;base64,..." or null
 *   send(cmd, args) -> Promise<{ok, transport|error}>
 *   close()       -> graceful launcher close
 *   quit()        -> ask the Python host to quit, then close
 *   steamLogin()  -> Promise<{ok:true}|{ok:false,cancelled:true}|{ok:false,error}>
 *                    opens the Steam OAuth window in its own session
 *   resetConfig() -> Promise<{ok:true,pending}|{ok:false,...}>
 *                    kill backend, delete config.json + runtime files, relaunch
 *   resetSteam()  -> Promise<{ok:true,pending}|{ok:false,...}>
 *                    clear Steam session + live.cookie, relaunch
 *   platform      -> process.platform
 *
 * Overlay windows (electron/overlay/*) use the same bridge plus window.genoma.overlay:
 *   overlay.onState(cb)  -> unsubscribe()  overlay map/HUD payloads from main
 *   overlay.setHudHeight(px)  content height of the HUD panel (window follows)
 *   overlay.setMapExtra(px)   measured stats area below the square map
 *   overlay.setHintSize(w, h) measured hint rect inside the square map plate
 *   overlay.onTeleport(cb)    -> unsubscribe()  incoming teleport request or null
 *   overlay.respondTeleport(id, accept) -> Promise  accept/decline a request
 *   overlay.onNotify(cb)      -> unsubscribe()  chat toast stack:
 *                               {duration, items:[{id,type,title,text,steamId,
 *                               avatar,createdAt,ttlMs,expiresAt}]} (newest first)
 *   overlay.setNotifyHeight(px) measured toast stack height (notify window only)
 *   overlay.getMarket()       -> Promise  parsed market_state.json from the
 *                               backend, or {ok:false,loading:true,error:'',
 *                               listings:[],count:0} when it is missing/corrupt
 *   overlay.ensureFocus()     -> Promise<{ok:boolean}>  explicit user gesture
 *                               in the big map/menu or F9 edit mode: re-asserts
 *                               window + OS foreground focus (no-op {ok:false}
 *                               for the normal click-through map/editor)
 *
 * Full-screen GUI editor (electron/overlay/editor.*) uses window.genoma.editor:
 *   editor.onState(cb)       -> unsubscribe()  editor payload (all 5 panels with
 *                                               appearance/attach, work area, snap)
 *   editor.requestState()    -> ask main to push the current editor payload
 *   editor.setBounds(panel, rect) -> move/resize a live element; rect may carry
 *                                   attach:{to,dx,dy}|null or detach:true
 *   editor.setStyle(element, patch) -> enabled/scale/opacity/color (+fx/fy hint)
 *   editor.select(id)        -> runtime-only selected panel id
 *   editor.setSnap(mode, gridSize) -> persist snapping mode + grid step
 *   editor.resetElement(element) -> reset one element to defaults
 *   editor.close()           -> ask the host to close the editor (set_editor_open false)
 */

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const handler = (_event, payload) => {
    try {
      callback(payload);
    } catch (err) {
      console.error('[genoma] ' + channel + ' listener failed', err);
    }
  };
  ipcRenderer.on(channel, handler);
  return () => {
    try {
      ipcRenderer.removeListener(channel, handler);
    } catch (err) {
      /* ignore */
    }
  };
}

contextBridge.exposeInMainWorld('genoma', {
  onState(callback) {
    return subscribe('state', callback);
  },

  onPreview(callback) {
    return subscribe('preview', callback);
  },

  send(cmd, args) {
    return ipcRenderer.invoke(
      'genoma:send',
      typeof cmd === 'string' ? cmd : String(cmd == null ? '' : cmd),
      args && typeof args === 'object' && !Array.isArray(args) ? args : {}
    );
  },

  close() {
    ipcRenderer.send('genoma:close');
  },

  quit() {
    return ipcRenderer.invoke('genoma:quit');
  },

  minimize() {
    ipcRenderer.send('genoma:minimize');
  },

  checkUpdate() {
    return ipcRenderer.invoke('genoma:check-update');
  },

  openExternal(url) {
    return ipcRenderer.invoke('genoma:open-external', typeof url === 'string' ? url : '');
  },

  openLatestRelease() {
    return ipcRenderer.invoke('genoma:open-latest-release');
  },

  steamLogin() {
    return ipcRenderer.invoke('genoma:steam-login');
  },

  importCookie(cookie) {
    return ipcRenderer.invoke('genoma:import-cookie', typeof cookie === 'string' ? cookie : '');
  },

  setGenomaBase(base) {
    return ipcRenderer.invoke('genoma:set-base', typeof base === 'string' ? base : '');
  },

  onOpenCookie(callback) {
    return subscribe('login:open-cookie', callback);
  },

  resetConfig() {
    return ipcRenderer.invoke('genoma:reset-config');
  },

  resetSteam() {
    return ipcRenderer.invoke('genoma:reset-steam');
  },

  overlay: {
    onState(callback) {
      return subscribe('overlay:state', callback);
    },

    onTeleport(callback) {
      return subscribe('teleport:state', callback);
    },

    onNotify(callback) {
      return subscribe('notify:state', callback);
    },

    getMarket() {
      return ipcRenderer.invoke('overlay:get-market');
    },

    ensureFocus() {
      return ipcRenderer.invoke('overlay:ensure-focus');
    },

    setNotifyHeight(height) {
      ipcRenderer.send('overlay:notify-height', Number(height) || 0);
    },

    respondTeleport(id, accept) {
      return ipcRenderer.invoke(
        'overlay:teleport-respond',
        id === null || id === undefined ? '' : String(id),
        accept === true
      );
    },

    setHudHeight(height) {
      ipcRenderer.send('overlay:hud-height', Number(height) || 0);
    },

    setMapExtra(height) {
      ipcRenderer.send('overlay:map-extra', Number(height) || 0);
    },

    setKillfeedSize(height, entries) {
      ipcRenderer.send('overlay:killfeed-size', {
        height: Number(height) || 0,
        entries: Number(entries) || 0
      });
    },

    setHintSize(width, height) {
      ipcRenderer.send('overlay:hint-size', {
        width: Number(width) || 0,
        height: Number(height) || 0
      });
    }
  },

  editor: {
    onState(callback) {
      return subscribe('editor:state', callback);
    },

    requestState() {
      ipcRenderer.send('editor:request-state');
    },

    setBounds(panel, rect) {
      const payload = Object.assign({}, rect && typeof rect === 'object' ? rect : {});
      payload.panel = typeof panel === 'string' ? panel : '';
      ipcRenderer.send('editor:set-bounds', payload);
    },

    setStyle(element, patch) {
      ipcRenderer.send('editor:set-style', {
        element: typeof element === 'string' ? element : '',
        patch: patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
      });
    },

    select(id) {
      ipcRenderer.send('editor:select', { id: typeof id === 'string' ? id : '' });
    },

    setSnap(mode, gridSize) {
      const payload = { mode: typeof mode === 'string' ? mode : '' };
      if (gridSize !== undefined && gridSize !== null) payload.grid_size = Number(gridSize);
      ipcRenderer.send('editor:set-snap', payload);
    },

    resetElement(element) {
      ipcRenderer.send('editor:reset-element', {
        element: typeof element === 'string' ? element : ''
      });
    },

    close() {
      ipcRenderer.send('editor:close');
    }
  },

  platform: process.platform
});
