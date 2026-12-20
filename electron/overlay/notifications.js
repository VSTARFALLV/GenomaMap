/*
 * GenomaMap overlay — chat notification toasts (top-right, non-interactive).
 *
 * Receives the full active list from main on window.genoma.overlay.onNotify:
 *   { duration: seconds (5..120, informational fallback),
 *     items: [{ id, type:'chat', title, text, steamId, avatar,
 *               createdAt (epoch ms), ttlMs, expiresAt (epoch ms) }] }
 * Main sends the list newest-first and already drops expired items; this
 * renderer re-checks expiresAt against its own clock, runs a per-card timer to
 * auto-remove a toast exactly at expiresAt, and animates removed cards out.
 *
 * Display rules:
 *   - newest on top, at most MAX_DISPLAY (5) cards;
 *   - if five long messages would exceed the 480px window budget, the oldest
 *     displayed cards are dropped until the stack fits (still kept as active
 *     so they can come back when room frees up);
 *   - empty payload => clear the DOM immediately (main hides the window);
 *   - every dynamic string goes through textContent; nothing is ever parsed as
 *     HTML (names, messages and avatar URLs are untrusted input);
 *   - avatar: remote image when the URL is http(s)/data:image, otherwise (or on
 *     image error) initials on a deterministic purple gradient.
 *
 * The measured stack height is reported back to main (setNotifyHeight) so the
 * window follows the content while staying anchored to the top-right corner.
 */

(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;
  const stack = document.getElementById('notify-stack');
  const template = document.getElementById('notify-template');

  const MAX_DISPLAY = 5;
  const MAX_HEIGHT = 480; // keep in sync with NOTIFY_MAX_HEIGHT in main.js
  const EXIT_MS = 230; // keep in sync with the notify-out animation
  const DEFAULT_DURATION = 30;
  const MIN_DURATION = 5;
  const MAX_DURATION = 120;
  const MAX_TIMER_MS = 2147483647;
  const FALLBACK_NAME = 'Игрок';

  // All active (non-expired) items from the latest payload, keyed by id.
  const allItems = new Map();
  // Cards currently in the DOM (including ones animating out), keyed by id.
  const entries = new Map();
  let unsubscribe = null;

  /* -------------------------------------------------------------- helpers */

  function clampDuration(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return DEFAULT_DURATION;
    return Math.min(MAX_DURATION, Math.max(MIN_DURATION, Math.round(number)));
  }

  function normalizeAvatarUrl(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim();
    if (!raw || raw.length > 8192) return '';
    if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(raw)) return raw;
    const candidate = raw.startsWith('//') ? 'https:' + raw : raw;
    try {
      const url = new URL(candidate, window.location.href);
      if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
    } catch (err) {
      /* not a URL */
    }
    return '';
  }

  function initialsFor(name) {
    // Initials are display-only. Strip tag-like fragments and punctuation so a
    // hostile-looking name such as `Хакер <img ...>` still yields readable
    // letters (the full name itself is shown verbatim via textContent).
    const clean = String(name === null || name === undefined ? '' : name)
      .replace(/<[^>]*>/g, ' ')
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) return '?';
    const words = clean.split(' ').filter(Boolean);
    let out = '';
    if (words.length >= 2) {
      out = Array.from(words[0])[0] + Array.from(words[1])[0];
    } else {
      out = Array.from(words[0]).slice(0, 2).join('');
    }
    out = String(out || '?').toUpperCase();
    return out || '?';
  }

  function paletteIndex(seed) {
    const text = String(seed || '');
    let hash = 0;
    for (let i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return hash % 6;
  }

  function formatClock(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return '--:--';
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return hours + ':' + minutes;
  }

  // Accepts one payload item; returns a normalized item or null when it is
  // unusable/already expired. expiresAt is trusted when main provided it,
  // otherwise derived from createdAt + ttlMs (fallback: duration * 1000).
  function normalizeItem(raw, index, duration, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const id = raw.id === null || raw.id === undefined ? '' : String(raw.id).trim();
    if (!id) return null;
    let createdAt = Number(raw.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= 0) {
      createdAt = now;
    } else if (createdAt < 1e12) {
      createdAt *= 1000; // tolerate epoch seconds
    }
    let ttlMs = Number(raw.ttlMs);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) ttlMs = duration * 1000;
    let expiresAt = Number(raw.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
      expiresAt = createdAt + ttlMs;
    } else if (expiresAt < 1e12) {
      expiresAt *= 1000;
    }
    if (expiresAt <= now) return null;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) ttlMs = Math.max(1, expiresAt - createdAt);
    return {
      id,
      type: typeof raw.type === 'string' && raw.type ? raw.type : 'chat',
      title: typeof raw.title === 'string' ? raw.title : '',
      text: typeof raw.text === 'string' ? raw.text : '',
      steamId: raw.steamId === null || raw.steamId === undefined ? '' : String(raw.steamId),
      avatar: typeof raw.avatar === 'string' ? raw.avatar : '',
      createdAt: Math.round(createdAt),
      ttlMs: Math.round(ttlMs),
      expiresAt: Math.round(expiresAt),
      order: index
    };
  }

  function compareItems(a, b) {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.order - b.order;
  }

  function displayOrder() {
    return Array.from(allItems.values()).sort(compareItems).slice(0, MAX_DISPLAY);
  }

  /* ---------------------------------------------------------- height sync */

  function reportHeight() {
    if (!api || typeof api.setNotifyHeight !== 'function') return;
    const height = stack.childElementCount
      ? Math.ceil(stack.scrollHeight || stack.getBoundingClientRect().height || 0)
      : 0;
    try {
      api.setNotifyHeight(height);
    } catch (err) {
      /* bridge must never break rendering */
    }
  }

  /* ------------------------------------------------------------- avatars */

  // Image with initials fallback. The initials always sit under the <img>; on
  // error the image is dropped and the gradient + initials remain. Bad or
  // unsupported URLs never reach img.src.
  function applyAvatar(entry, rawAvatar) {
    const refs = entry.refs;
    const url = normalizeAvatarUrl(rawAvatar);
    if (!url) {
      entry.avatarSrc = null;
      refs.img.hidden = true;
      refs.img.removeAttribute('src');
      refs.avatar.classList.add('fallback');
      return;
    }
    if (entry.avatarSrc === url && !refs.img.hidden) return;
    entry.avatarSrc = url;
    refs.avatar.classList.remove('fallback');
    refs.img.hidden = false;
    refs.img.src = url;
  }

  /* -------------------------------------------------------------- timers */

  function clearEntryTimer(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
  }

  function startProgress(entry) {
    if (entry.progress) {
      try { entry.progress.cancel(); } catch (err) { /* ignore */ }
      entry.progress = null;
    }
    const fill = entry.refs && entry.refs.timerFill;
    if (!fill || typeof fill.animate !== 'function') return;
    const remaining = Math.max(0, entry.expiresAt - Date.now());
    const total = Math.max(1, entry.data.expiresAt - entry.data.createdAt);
    const fraction = Math.max(0, Math.min(1, remaining / total));
    if (remaining <= 0) {
      try { fill.style.transform = 'scaleX(0)'; } catch (err) { /* ignore */ }
      return;
    }
    try {
      entry.progress = fill.animate(
        [{ transform: 'scaleX(' + fraction.toFixed(4) + ')' }, { transform: 'scaleX(0)' }],
        { duration: remaining, easing: 'linear', fill: 'forwards' }
      );
    } catch (err) {
      entry.progress = null;
    }
  }

  function armEntryTimer(entry) {
    clearEntryTimer(entry);
    const delay = Math.max(1, entry.expiresAt - Date.now());
    entry.timer = setTimeout(() => {
      entry.timer = 0;
      if (entries.get(entry.id) !== entry || entry.leaving) return;
      // If the payload moved expiresAt forward, wait for the new deadline.
      if (Date.now() < entry.expiresAt - 8) {
        armEntryTimer(entry);
        return;
      }
      expireItem(entry.id);
    }, Math.min(delay, MAX_TIMER_MS));
  }

  /* --------------------------------------------------------- card DOM ops */

  function updateEntry(entry, item) {
    entry.data = item;
    const refs = entry.refs;
    const title = item.title || FALLBACK_NAME;
    if (refs.name.textContent !== title) refs.name.textContent = title;
    const text = item.text || '';
    if (refs.text.textContent !== text) refs.text.textContent = text;
    const clock = formatClock(item.createdAt);
    if (refs.time.textContent !== clock) refs.time.textContent = clock;
    try {
      refs.time.dateTime = new Date(item.createdAt).toISOString();
    } catch (err) {
      refs.time.removeAttribute('datetime');
    }
    const initials = initialsFor(title);
    if (refs.initials.textContent !== initials) refs.initials.textContent = initials;
    const avatarClass = 'notify-avatar av-' + paletteIndex(title + '|' + item.steamId);
    if (refs.avatar.className !== avatarClass) {
      refs.avatar.className = avatarClass;
      if (!entry.avatarSrc) refs.avatar.classList.add('fallback');
    }
    applyAvatar(entry, item.avatar);
    // Timers follow expiresAt from the payload: a new deadline (or a revived
    // card) restarts both the auto-remove timer and the drain bar; an unchanged
    // deadline keeps the running timer/progress untouched.
    const deadlineChanged = entry.expiresAt !== item.expiresAt || !entry.timer;
    entry.expiresAt = item.expiresAt;
    if (!entry.leaving && deadlineChanged) {
      armEntryTimer(entry);
      startProgress(entry);
    }
  }

  function createEntry(item) {
    const fragment = template.content.cloneNode(true);
    const node = fragment.querySelector('.notify-toast');
    if (!node) throw new Error('notify template missing .notify-toast');
    const refs = {
      avatar: node.querySelector('.notify-avatar'),
      initials: node.querySelector('.notify-initials'),
      img: node.querySelector('.notify-avatar-img'),
      name: node.querySelector('.notify-name'),
      text: node.querySelector('.notify-text'),
      time: node.querySelector('.notify-time'),
      timerFill: node.querySelector('.notify-timer-fill')
    };
    node.dataset.notifyId = item.id;
    const entry = {
      id: item.id,
      data: item,
      node,
      refs,
      timer: 0,
      leaveTimer: 0,
      progress: null,
      expiresAt: 0,
      leaving: false,
      avatarSrc: null
    };
    refs.img.addEventListener('error', () => {
      entry.avatarSrc = null;
      refs.img.hidden = true;
      refs.img.removeAttribute('src');
      refs.avatar.classList.add('fallback');
    });
    refs.img.addEventListener('load', () => {
      entry.avatarSrc = entry.avatarSrc || null;
      refs.avatar.classList.remove('fallback');
    });
    updateEntry(entry, item);
    stack.appendChild(node);
    return entry;
  }

  function removeEntry(entry) {
    clearEntryTimer(entry);
    if (entry.leaveTimer) {
      clearTimeout(entry.leaveTimer);
      entry.leaveTimer = 0;
    }
    if (entry.progress) {
      try { entry.progress.cancel(); } catch (err) { /* ignore */ }
      entry.progress = null;
    }
    if (entry.node && entry.node.parentNode === stack) stack.removeChild(entry.node);
    if (entries.get(entry.id) === entry) entries.delete(entry.id);
  }

  // Animate a card out (slide right + fade), then drop it from the DOM and
  // re-flow the remaining stack (which may bring back an older active card).
  function beginLeave(entry) {
    if (entry.leaving) return;
    entry.leaving = true;
    clearEntryTimer(entry);
    if (entry.progress) {
      try { entry.progress.cancel(); } catch (err) { /* ignore */ }
      entry.progress = null;
    }
    entry.node.classList.add('leaving');
    entry.node.setAttribute('aria-hidden', 'true');
    entry.leaveTimer = setTimeout(() => {
      entry.leaveTimer = 0;
      if (entries.get(entry.id) !== entry) return;
      removeEntry(entry);
      reconcile();
    }, EXIT_MS);
  }

  function reviveEntry(entry) {
    entry.leaving = false;
    if (entry.leaveTimer) {
      clearTimeout(entry.leaveTimer);
      entry.leaveTimer = 0;
    }
    entry.node.classList.remove('leaving');
    entry.node.removeAttribute('aria-hidden');
    entry.expiresAt = 0; // force timer + progress restart in updateEntry
  }

  // Auto-remove at expiresAt: drop from the active pool, animate out if other
  // cards are still around, then let reconcile() pick the next card.
  function expireItem(id) {
    const entry = entries.get(id);
    allItems.delete(id);
    if (entry && !entry.leaving) beginLeave(entry);
    reconcile();
  }

  function clearAll() {
    for (const entry of Array.from(entries.values())) removeEntry(entry);
    entries.clear();
    allItems.clear();
    while (stack.firstChild) stack.removeChild(stack.firstChild);
    reportHeight();
  }

  /* ----------------------------------------------------------- reconcile */

  function reconcile() {
    const now = Date.now();
    for (const [id, item] of Array.from(allItems.entries())) {
      if (item.expiresAt <= now) allItems.delete(id);
    }
    const desired = displayOrder();
    const desiredIds = new Set(desired.map((item) => item.id));

    // 1) Cards whose item expired or vanished from the payload animate out.
    //    Active items beyond the newest MAX_DISPLAY are removed immediately and
    //    reappear once a newer card leaves.
    for (const entry of Array.from(entries.values())) {
      if (entry.leaving) continue;
      if (!allItems.has(entry.id)) beginLeave(entry);
      else if (!desiredIds.has(entry.id)) removeEntry(entry);
    }

    // 2) Create/update the desired cards.
    for (const item of desired) {
      let entry = entries.get(item.id);
      if (!entry) {
        entry = createEntry(item);
        entries.set(item.id, entry);
      } else {
        if (entry.leaving) reviveEntry(entry);
        updateEntry(entry, item);
      }
    }

    // 3) Newest on top: active cards first in payload order, leaving cards
    //    keep their place underneath.
    let ref = stack.firstChild;
    for (const item of desired) {
      const entry = entries.get(item.id);
      if (!entry) continue;
      if (entry.node === ref) {
        ref = ref.nextSibling;
      } else {
        stack.insertBefore(entry.node, ref);
      }
    }

    // 4) Height budget: drop the oldest displayed cards until the stack fits
    //    the 480px window; they stay active and return when there is room.
    while (desired.length > 1 && stack.scrollHeight > MAX_HEIGHT) {
      const dropped = desired.pop();
      const entry = entries.get(dropped.id);
      if (entry) removeEntry(entry);
    }

    reportHeight();
  }

  /* --------------------------------------------------------------- state */

  function setState(payload) {
    const now = Date.now();
    const source = payload && typeof payload === 'object' ? payload : {};
    const duration = clampDuration(source.duration);
    const list = Array.isArray(source.items) ? source.items : [];
    const next = new Map();
    for (let i = 0; i < list.length; i += 1) {
      const item = normalizeItem(list[i], i, duration, now);
      if (item && !next.has(item.id)) next.set(item.id, item);
    }
    allItems.clear();
    next.forEach((item, id) => allItems.set(id, item));
    // Empty list => nothing to show: clear immediately (no stale cards when the
    // window is shown again for the next message).
    if (!allItems.size) {
      clearAll();
      return;
    }
    reconcile();
  }

  /* ---------------------------------------------------------------- wiring */

  if (api && typeof api.onNotify === 'function') {
    unsubscribe = api.onNotify((payload) => {
      try {
        setState(payload);
      } catch (err) {
        console.error('[genoma] notify render failed', err);
      }
    });
  }

  window.addEventListener('beforeunload', () => {
    if (typeof unsubscribe === 'function') unsubscribe();
    for (const entry of Array.from(entries.values())) removeEntry(entry);
    entries.clear();
    allItems.clear();
  });

  // Debug/demo surface for the mock/CDP harness (never used by production code).
  window.__genomaNotify = {
    push(payload) {
      setState(payload);
    },
    clear() {
      setState({ duration: DEFAULT_DURATION, items: [] });
    },
    get active() {
      return Array.from(allItems.values()).map((item) => ({
        id: item.id,
        title: item.title,
        text: item.text,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt
      }));
    },
    get displayed() {
      // DOM order (top -> bottom), i.e. exactly what the user sees.
      return Array.from(stack.querySelectorAll('.notify-toast:not(.leaving)'))
        .map((node) => node.dataset.notifyId || '')
        .filter((id) => entries.has(id));
    },
    get leaving() {
      return Array.from(stack.querySelectorAll('.notify-toast.leaving'))
        .map((node) => node.dataset.notifyId || '')
        .filter((id) => entries.has(id));
    }
  };
})();
