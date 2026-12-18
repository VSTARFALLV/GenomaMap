/*
 * GenomaMap overlay — incoming teleport request card.
 * Small transparent always-on-top window in the bottom-right corner; shown only
 * while a request exists. Receives window.genoma.overlay.onTeleport(payload)
 * and answers through window.genoma.overlay.respondTeleport(id, accept).
 */

(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;

  const el = {
    card: document.getElementById('tp-card'),
    timer: document.getElementById('tp-timer'),
    name: document.getElementById('tp-name'),
    status: document.getElementById('tp-status'),
    accept: document.getElementById('tp-accept'),
    decline: document.getElementById('tp-decline')
  };

  let request = null;
  let deadline = 0;
  let timer = 0;
  let responding = false;
  let unsubscribe = null;

  function normalize(payload) {
    if (payload === null || payload === undefined) return null;
    if (typeof payload !== 'object') return null;
    const source = Object.prototype.hasOwnProperty.call(payload, 'request')
      ? payload.request
      : payload;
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
      render(null);
    }
  }

  function startTimer() {
    if (timer) clearInterval(timer);
    updateTimer();
    timer = setInterval(updateTimer, 250);
  }

  function setButtonsDisabled(disabled) {
    el.accept.disabled = disabled;
    el.decline.disabled = disabled;
  }

  function render(payload) {
    const next = normalize(payload);
    const isNew = !next || !request || request.id !== next.id;
    if (!next) {
      request = null;
      deadline = 0;
      responding = false;
      if (timer) {
        clearInterval(timer);
        timer = 0;
      }
      el.card.hidden = true;
      el.status.textContent = '';
      el.status.className = 'tp-status';
      setButtonsDisabled(false);
      return;
    }
    request = next;
    deadline = next.expiresAt || (Date.now() + 60000);
    if (isNew) {
      responding = false;
      el.status.textContent = '';
      el.status.className = 'tp-status';
      setButtonsDisabled(false);
    }
    el.name.textContent = next.name;
    el.card.hidden = false;
    startTimer();
    measureHeight();
  }

  function measureHeight() {
    if (!api || typeof api.setTeleportSize !== 'function') return;
    requestAnimationFrame(() => {
      const height = Math.ceil(el.card.getBoundingClientRect().height) + 2;
      if (height > 0) api.setTeleportSize(height);
    });
  }

  function respond(accept) {
    if (!request || responding) return;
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
    }
  };

  window.addEventListener('beforeunload', () => {
    if (typeof unsubscribe === 'function') unsubscribe();
  });

  render(null);
})();
