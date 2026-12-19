/*
 * GenomaMap overlay — kill feed renderer.
 *
 * Draws the compact red/black kill feed (panel or clean) from the overlay
 * state and reports the measured content height + entry count to the main
 * process (the window follows; empty feed hides the window).
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;

  const DEMO = {
    visible: true,
    style: 'panel',
    show_dino: true,
    show_growth: true,
    entries: [
      {
        id: 3, killer: 'Aurora', victim: 'Фантом',
        killer_dino: 'Аллозавр', victim_dino: 'Тираннозавр',
        killer_growth: 74, victim_growth: null,
        death: false, self: false, friend: false
      },
      {
        id: 2, killer: '', victim: 'Rex',
        killer_dino: '', victim_dino: 'Тираннозавр',
        killer_growth: null, victim_growth: 92,
        death: true, self: false, friend: false
      },
      {
        id: 1, killer: 'Вы', victim: 'Omni',
        killer_dino: 'Омнираптор', victim_dino: 'Омнираптор',
        killer_growth: 78, victim_growth: 40,
        death: false, self: true, friend: false
      }
    ]
  };

  const el = {
    root: document.getElementById('feed-root'),
    rows: document.getElementById('feed-rows')
  };

let state = normalize(DEMO);
let measureToken = 0;
let knownIds = new Set();

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function text(value, maxLength) {
    return typeof value === 'string' ? value.slice(0, maxLength) : '';
  }

  function growth(value) {
    if (value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(clamp(number, 0, 100)) : null;
  }

  function normalizeColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())
      ? value.trim().toLowerCase()
      : null;
  }

  function clampNumber(value, lo, hi, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? clamp(number, lo, hi) : fallback;
  }

  function hexToRgba(hex, alpha) {
    const value = normalizeColor(hex) || '#ff4d5e';
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function mixHex(hex, target, amount) {
    const value = normalizeColor(hex) || '#ff4d5e';
    const other = normalizeColor(target) || '#ffffff';
    const mix = (channel) => {
      const a = parseInt(value.slice(1 + channel * 2, 3 + channel * 2), 16);
      const b = parseInt(other.slice(1 + channel * 2, 3 + channel * 2), 16);
      return Math.round(a + (b - a) * amount).toString(16).padStart(2, '0');
    };
    return '#' + mix(0) + mix(1) + mix(2);
  }

  function normalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const entries = (Array.isArray(source.entries) ? source.entries : []).map((entry, index) => {
      const item = entry && typeof entry === 'object' ? entry : {};
      return {
        id: Number.isFinite(Number(item.id)) ? Math.round(Number(item.id)) : index,
        killer: text(item.killer, 48),
        victim: text(item.victim, 48),
        killer_dino: text(item.killer_dino, 48),
        victim_dino: text(item.victim_dino, 48),
        killer_growth: growth(item.killer_growth),
        victim_growth: growth(item.victim_growth),
        death: item.death === true,
        self: item.self === true,
        friend: item.friend === true
      };
    });
    if (entries.length > 12) entries.length = 12;
    const rawAppearance = source.appearance && typeof source.appearance === 'object'
      ? source.appearance
      : {};
    const editorPreview = source.editor_preview === true
      || source.editor_open === true
      || rawAppearance.editor_preview === true;
    const appearance = {
      scale: clampNumber(rawAppearance.scale, 50, 200, 100),
      opacity: clampNumber(rawAppearance.opacity, 20, 100, 100),
      color: normalizeColor(rawAppearance.color) || normalizeColor(source.color) || '#ff4d5e',
      enabled: rawAppearance.enabled !== false,
      editor_preview: editorPreview,
      editor_disabled: editorPreview && rawAppearance.editor_disabled === true
    };
    return {
      visible: source.visible !== false,
      style: String(source.style) === 'clean' ? 'clean' : 'panel',
      max: Math.max(1, Math.min(8, Math.round(Number(source.max) || 5))),
      show_dino: source.show_dino !== false,
      show_growth: source.show_growth === true,
      entries,
      color: appearance.color,
      editor_open: source.editor_open === true,
      editor_preview: editorPreview,
      appearance
    };
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function subParts(entry) {
    const parts = [];
    if (state.show_dino) {
      if (entry.killer_dino) parts.push(escapeHtml(entry.killer_dino));
      if (state.show_growth && entry.killer_growth !== null) {
        parts.push(`<span class="feed-growth">${entry.killer_growth}%</span>`);
      }
    } else if (state.show_growth && entry.killer_growth !== null) {
      parts.push(`<span class="feed-growth">${entry.killer_growth}%</span>`);
    }
    return parts.join(' · ');
  }

  function victimSubParts(entry) {
    const parts = [];
    if (state.show_dino) {
      if (entry.victim_dino) parts.push(escapeHtml(entry.victim_dino));
      if (state.show_growth && entry.victim_growth !== null) {
        parts.push(`<span class="feed-growth">${entry.victim_growth}%</span>`);
      }
    } else if (state.show_growth && entry.victim_growth !== null) {
      parts.push(`<span class="feed-growth">${entry.victim_growth}%</span>`);
    }
    return parts.join(' · ');
  }

function rowHtml(entry) {
    const classes = ['feed-row'];
    if (!knownIds.has(entry.id)) classes.push('new');
    if (entry.death) classes.push('death');
    if (entry.self) classes.push('self');
    if (entry.friend) classes.push('friend');

    const killer = entry.killer ? escapeHtml(entry.killer) : '';
    const victim = entry.victim || '—';
    const showArrow = !entry.death && killer && victim;
    const line = [
      entry.death ? '<span class="feed-x">✕</span>' : '',
      killer ? `<span class="feed-name feed-killer">${killer}</span>` : '',
      showArrow ? '<span class="feed-arrow">→</span>' : '',
      `<span class="feed-name feed-victim">${escapeHtml(victim)}</span>`
    ].join('');

    const killerSub = subParts(entry);
    const victimSub = victimSubParts(entry);
    const sub = (killerSub || victimSub)
      ? `<div class="feed-sub"><span class="feed-sub-left">${killerSub}</span>`
        + `<span class="feed-sub-right">${victimSub}</span></div>`
      : '';

    return `<div class="${classes.join(' ')}"><span class="feed-mark"></span>`
      + `<div class="feed-body"><div class="feed-line">${line}</div>${sub}</div></div>`;
  }

  function render() {
    const scale = state.appearance.scale / 100;
    el.root.classList.toggle('clean', state.style === 'clean');
    el.root.classList.toggle('panel', state.style !== 'clean');
    el.root.classList.toggle('feed-empty-mode', state.entries.length === 0);
    el.root.style.setProperty('--ui-scale', String(scale));
    // Accent comes from the effective appearance.color (legacy top-level color
    // is still accepted). Death rows stay red, self/friend keep their colors.
    el.root.style.setProperty('--accent', state.color);
    el.root.style.setProperty('--accent-soft', mixHex(state.color, '#ffffff', 0.35));
    el.root.style.setProperty('--accent-dim', mixHex(state.color, '#000000', 0.35));
    el.root.style.setProperty('--accent-border', hexToRgba(state.color, 0.55));
    el.root.style.setProperty('--accent-glow', hexToRgba(state.color, 0.22));
    el.root.style.setProperty('--accent-faint', hexToRgba(state.color, 0.12));
    // Editor preview of a disabled element: CSS-only dim, no layout change.
    // Window opacity is owned by the main process and never applied here.
    document.body.classList.toggle('editor-disabled', state.appearance.editor_disabled === true);
    if (!state.entries.length) {
      const plaque = state.editor_open || state.style === 'panel';
      el.rows.innerHTML = plaque
        ? '<div class="feed-empty">НЕТ УБИЙСТВ</div>'
        : '';
    } else {
      el.rows.innerHTML = state.entries.map(rowHtml).join('');
    }
    knownIds = new Set(state.entries.map((entry) => entry.id));
    scheduleMeasure();
  }

  function scheduleMeasure() {
    const token = ++measureToken;
    const fontsReady = document.fonts && document.fonts.ready
      ? document.fonts.ready
      : Promise.resolve();
    Promise.resolve(fontsReady).then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (token !== measureToken) return; // a newer render superseded this one
        if (!api) return;
        if (!state.entries.length && !state.editor_open && state.style !== 'panel') {
          api.setKillfeedSize(0, 0);
          return;
        }
        // +2 px safety: fonts/layout can still shift a hair after fonts.ready.
        const height = Math.ceil(el.root.getBoundingClientRect().height) + 2;
        if (height > 0) api.setKillfeedSize(height, state.entries.length);
      }));
    });
  }

  if (api) {
    api.onState((payload) => {
      state = normalize(payload);
      render();
    });
  } else {
    render();
  }

  el.root.addEventListener('contextmenu', (event) => event.preventDefault());
  el.root.addEventListener('dragstart', (event) => event.preventDefault());
  new ResizeObserver(scheduleMeasure).observe(el.root);
  render();
})();
