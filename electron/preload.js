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
 *   platform      -> process.platform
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

  steamLogin() {
    return ipcRenderer.invoke('genoma:steam-login');
  },

  platform: process.platform
});
