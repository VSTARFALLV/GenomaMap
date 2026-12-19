/*
 * GenomaMap overlay — incoming teleport request card.
 * Small transparent always-on-top window in the bottom-right corner; shown only
 * while a request exists. Receives window.genoma.overlay.onTeleport(payload)
 * and answers through window.genoma.overlay.respondTeleport(id, accept).
 *
 * Payload (from main):
 *   { request:{id,name,expiresAt,...}|null, preview:bool, hotkey:'Y',
 *     appearance:{scale,opacity,color,enabled,editor_preview,editor_disabled},
 *     ...legacy top-level request fields }
 * Legacy shapes (raw request object or {request}) are still accepted.
 *
 * The GUI editor preview uses request.id === '__editor_preview__' (with
 * preview:true): the card is rendered and counted down, but clicks NEVER send
 * respondTeleport. Window opacity is applied by main; this renderer only adds
 * the `editor-disabled` body class (CSS dim) and the accent/scale styles.
 */

(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;
  const PREVIEW_ID = '__editor_preview__';

  const el = {
    card: document.getElementById('tp-card'),
    inner: document.getElementById('tp-inner'),
    timer: document.getElementById('tp-timer'),
    name: document.getElementById('tp-name'),
    status: document.getElementById('tp-status'),
    accept: document.getElementById('tp-accept'),
    decline: document.getElementById('tp-decline'),
    hotkey: document.getElementById('tp-hotkey')
  };

  let request = null;
  let deadline = 0;
  let timer = 0;
  let responding = false;
  let unsubscribe = null;
  let preview = false;
  let hotkey = 'Y';
  let appearance = defaultAppearance();
  let fit = 1;
  let fitFrame = 0;

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function clampNumber(value, lo, hi, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? clamp(number, lo, hi) : fallback;
  }

  function normalizeColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())
      ? value.trim().toLowerCase()
      : null;
  }

  function hexToRgba(hex, alpha) {
    const value = normalizeColor(hex) || '#a855f7';
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function mixHex(hex, target, amount) {
    const value = normalizeColor(hex) || '#a855f7';
    const other = normalizeColor(target) || '#ffffff';
    const mix = (channel) => {
      const a = parseInt(value.slice(1 + channel * 2, 3 + channel * 2), 16);
      const b = parseInt(other.slice(1 + channel * 2, 3 + channel * 2), 16);
      return Math.round(a + (b - a) * amount).toString(16).padStart(2, '0');
    };
    return '#' + mix(0) + mix(1) + mix(2);
  }

  function defaultAppearance() {
    return {
      scale: 100,
      opacity: 100,
      color: '#a855f7',
      enabled: true,
      editor_preview: false,
      editor_disabled: false
    };
  }

  function normalizeHotkey(value) {
    if (typeof value !== 'string') return 'Y';
    const trimmed = value.trim().slice(0, 16);
    return trimmed || 'Y';
  }

  function normalizeRequest(source) {
    if (!source || typeof source !== 'object') return null;
    const id = source.id !== undefined && source.id !== null ? String(source.id) : '';
    if (!id) return null;
    const name = typeof source.name === 'string' && source.name.trim() ? source.name.trim() : 'Игрок';
    let expires = Number(source.expiresAt);
    if (!Number.isFinite(expires) || expires <= 0) {
      const created = Number(source.createdAt);
      const ttl = Number(source.ttlMs);
      expires = Number.isFinite(created) && Number.isFinite(ttl) ? created + ttl : 0;
    }
    // Backend uses epoch ms; tolerate epoch seconds just in case.
    if (expires > 0 && expires < 1e12) expires *= 1000;
    return { id, name, expiresAt: expires };
  }

  // Normalizes any payload shape into the renderable state snapshot.
  function normalizeState(payload) {
    const appearanceOut = defaultAppearance();
    let editorOn = false;
    let rawHotkey = 'Y';
    let rawAppearance = {};
    let source = null;
    if (payload && typeof payload === 'object') {
      rawAppearance = payload.appearance && typeof payload.appearance === 'object' ? payload.appearance : {};
      editorOn = payload.preview === true || rawAppearance.editor_preview === true;
      rawHotkey = payload.hotkey;
      source = Object.prototype.hasOwnProperty.call(payload, 'request') ? payload.request : payload;
    }
    appearanceOut.scale = clampNumber(rawAppearance.scale, 50, 200, 100);
    appearanceOut.opacity = clampNumber(rawAppearance.opacity, 20, 100, 100);
    appearanceOut.color = normalizeColor(rawAppearance.color) || '#a855f7';
    appearanceOut.enabled = rawAppearance.enabled !== false;
    appearanceOut.editor_preview = editorOn;
    appearanceOut.editor_disabled = editorOn && rawAppearance.editor_disabled === true;

    let nextRequest = normalizeRequest(source);
    // Editor preview: main supplies a synthetic request, but stay robust if it
    // arrives later — the card must be visible/editable whenever preview is on.
    if (!nextRequest && editorOn) {
      nextRequest = {
        id: PREVIEW_ID,
        name: 'Liytik',
        expiresAt: Date.now() + 600000
      };
    }
    const isPreview = editorOn || (nextRequest !== null && nextRequest.id === PREVIEW_ID);
    return {
      request: nextRequest,
      preview: isPreview,
      hotkey: normalizeHotkey(rawHotkey),
      appearance: appearanceOut
    };
  }

  function formatRemaining(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }

  function updateTimer() {
    if (!request) return;
    const remaining = Math.max(0, deadline - Date.now());
    el.timer.textContent = formatRemaining(remaining);
    el.timer.classList.toggle('urgent', remaining > 0 && remaining <= 10000);
    if (remaining <= 0) {
      if (preview) {
        // Preview in the GUI editor stays on screen at 00:00.
        el.timer.classList.remove('urgent');
        if (timer) {
          clearInterval(timer);
          timer = 0;
        }
        return;
      }
      render(null);
    }
  }

  function startTimer() {
    if (timer) clearInterval(timer);
    updateTimer();
    timer = setInterval(updateTimer, 250);
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = 0;
    }
  }

  function setButtonsDisabled(disabled) {
    el.accept.disabled = disabled;
    el.decline.disabled = disabled;
  }

  /* ------------------------------------------------------- appearance/scale */

  function applyAppearance() {
    const color = appearance.color || '#a855f7';
    el.card.style.setProperty('--tp-accent', color);
    el.card.style.setProperty('--tp-accent-hi', mixHex(color, '#ffffff', 0.35));
    el.card.style.setProperty('--tp-accent-title', mixHex(color, '#ffffff', 0.64));
    el.card.style.setProperty('--tp-accent-border', hexToRgba(color, 0.65));
    el.card.style.setProperty('--tp-accent-glow', hexToRgba(color, 0.22));
    el.card.style.setProperty('--tp-accent-faint', hexToRgba(color, 0.35));
    el.card.style.setProperty('--tp-accent-timer', mixHex(color, '#ffffff', 0.58));
    // Editor preview of a disabled element: CSS-only dim, no layout change.
    // Window opacity is owned by the main process and never applied here.
    document.body.classList.toggle('editor-disabled', appearance.editor_disabled === true);
    applyScale();
  }

  function applyScale() {
    el.card.style.setProperty('--ui-scale', String((appearance.scale / 100) * fit));
  }

  // Auto-fit: the requested scale is rendered in full when the content fits the
  // window. If it would be taller than the window (e.g. 200% in the default
  // 360x132 card), the effective scale is lowered just enough that every
  // control stays visible; enlarging the window in the editor restores it.
  function fitCard() {
    if (!request || el.card.hidden) return;
    fit = 1;
    applyScale();
    const measure = () => {
      const styles = window.getComputedStyle(el.card);
      const padTop = parseFloat(styles.paddingTop) || 0;
      const padBottom = parseFloat(styles.paddingBottom) || 0;
      const borderTop = parseFloat(styles.borderTopWidth) || 0;
      const borderBottom = parseFloat(styles.borderBottomWidth) || 0;
      // Window height vs. the natural height of the scaled column.
      const target = el.card.clientHeight + borderTop + borderBottom;
      const needed = el.inner.getBoundingClientRect().height;
      const natural = needed + padTop + padBottom + borderTop + borderBottom;
      return { target, natural };
    };
    let m = measure();
    if (m.target <= 0 || m.natural <= m.target + 0.5) return;
    // Too tall at the requested scale: jump to the scale at which the natural
    // height fills the window, then refine (text wrapping makes height
    // slightly non-linear).
    fit = Math.max(0.25, Math.min(1, fit * (m.target / m.natural)));
    applyScale();
    for (let guard = 0; guard < 10; guard += 1) {
      m = measure();
      if (m.target <= 0) return;
      if (m.natural > m.target + 0.5) {
        // Overshot (e.g. the body text wrapped): shrink and retry.
        const shrink = Math.max(0.25, fit * (m.target / m.natural) * 0.995);
        if (fit - shrink < 0.002) return;
        fit = shrink;
        applyScale();
        continue;
      }
      // Fits with headroom: try to grow back toward the requested scale. If
      // growing makes the text wrap / overflow, keep the previous fit.
      const grow = fit * (m.target / m.natural);
      if (grow >= 0.999) {
        fit = 1;
        applyScale();
        return;
      }
      if (grow - fit < 0.004) return;
      const prev = fit;
      fit = grow;
      applyScale();
      const after = measure();
      if (after.natural > after.target + 0.5) {
        fit = prev;
        applyScale();
        return;
      }
    }
  }

  function scheduleFit() {
    if (fitFrame) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      fitCard();
    });
  }

  function measureHeight() {
    if (!api || typeof api.setTeleportSize !== 'function') return;
    requestAnimationFrame(() => {
      if (!request || el.card.hidden) return;
      // Natural content height (scaled), not the window height.
      const styles = window.getComputedStyle(el.card);
      const extra = (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0)
        + (parseFloat(styles.borderTopWidth) || 0) + (parseFloat(styles.borderBottomWidth) || 0);
      const height = Math.ceil(el.inner.getBoundingClientRect().height + extra);
      if (height > 0) api.setTeleportSize(height);
    });
  }

  /* ------------------------------------------------------------------ render */

  function render(payload) {
    const next = normalizeState(payload);
    const isNew = !next.request || !request || request.id !== next.request.id;
    preview = next.preview;
    hotkey = next.hotkey;
    appearance = next.appearance;
    if (el.hotkey) el.hotkey.textContent = `[${hotkey}]`;
    el.accept.dataset.hotkey = hotkey;
    el.card.classList.toggle('preview', preview);
    applyAppearance();

    if (!next.request) {
      request = null;
      deadline = 0;
      responding = false;
      fit = 1;
      applyScale();
      stopTimer();
      el.card.hidden = true;
      el.timer.classList.remove('urgent');
      el.status.textContent = '';
      el.status.className = 'tp-status';
      setButtonsDisabled(false);
      return;
    }

    request = next.request;
    deadline = next.request.expiresAt || (Date.now() + (preview ? 600000 : 60000));
    if (isNew) {
      responding = false;
      fit = 1;
      el.status.textContent = '';
      el.status.className = 'tp-status';
      setButtonsDisabled(false);
      applyScale();
    }
    el.name.textContent = next.request.name;
    el.card.hidden = false;
    startTimer();
    scheduleFit();
    measureHeight();
  }

  function respond(accept) {
    if (!request || responding) return;
    // Editor preview is visual only: clicks never answer a (fake) request.
    if (preview || request.id === PREVIEW_ID) return;
    responding = true;
    setButtonsDisabled(true);
    el.status.textContent = accept ? 'Принимаем…' : 'Отклоняем…';
    el.status.className = 'tp-status';
    const id = request.id;
    const result = api && typeof api.respondTeleport === 'function'
      ? api.respondTeleport(id, accept)
      : Promise.reject(new Error('no respondTeleport bridge'));
    Promise.resolve(result).then(() => {
      if (!request || request.id !== id) return;
      el.status.textContent = accept ? 'Запрос принят' : 'Запрос отклонён';
      el.status.className = 'tp-status ok';
    }).catch(() => {
      if (!request || request.id !== id) return;
      responding = false;
      setButtonsDisabled(false);
      el.status.textContent = 'Не удалось отправить ответ';
      el.status.className = 'tp-status error';
    });
  }

  el.accept.addEventListener('click', () => respond(true));
  el.decline.addEventListener('click', () => respond(false));
  document.addEventListener('contextmenu', (event) => event.preventDefault());
  document.addEventListener('dragstart', (event) => event.preventDefault());

  if (api && typeof api.onTeleport === 'function') {
    unsubscribe = api.onTeleport((payload) => render(payload));
  }

  // The window is user-resizable in the GUI editor: refit when it changes.
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (!request || el.card.hidden) return;
      // Defer to the next frame: fitting changes the content scale, and doing
      // that inside the observer callback triggers RO loop notifications.
      scheduleFit();
    }).observe(el.card);
  }
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => {
      if (request && !el.card.hidden) scheduleFit();
    }).catch(() => {});
  }

  // Debug/demo surface for the mock harness (never used by production code).
  window.__genomaTeleport = {
    show(requestPayload) {
      render(requestPayload);
    },
    hide() {
      render(null);
    },
    get request() {
      return request;
    },
    get preview() {
      return preview;
    },
    get hotkey() {
      return hotkey;
    },
    get appearance() {
      return appearance;
    },
    get fit() {
      return fit;
    }
  };

  window.addEventListener('beforeunload', () => {
    if (typeof unsubscribe === 'function') unsubscribe();
  });

  render(null);
})();
