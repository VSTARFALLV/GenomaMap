/*
 * GenomaMap overlay — HUD renderer.
 *
 * Renders the player stats panel (panel/clean style) from the overlay state and
 * tells the main process the measured content height (the window follows).
 * The HUD is click-through outside the GUI editor and is not draggable.
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;

  const STAT_DEFS = {
    health: { label: 'Здоровье', color: '#ff6c84', soft: '#ffb0bd' },
    stamina: { label: 'Стамина', color: '#60ea98', soft: '#a8f5c6' },
    thirst: { label: 'Вода', color: '#56d6f0', soft: '#a8ecf7' },
    hunger: { label: 'Еда', color: '#fabe5c', soft: '#ffe0a8' }
  };
  const STAT_ORDER = ['health', 'stamina', 'thirst', 'hunger'];

  const DEMO = {
    visible: true,
    style: 'panel',
    values: { health: 0.78, stamina: 0.62, thirst: null, hunger: null },
    stats: { health: true, stamina: true, thirst: false, hunger: false },
    rows: ['health', 'stamina'],
    launcher_visible: true,
    edit: false
  };

  const root = document.getElementById('hud-root');
  const rowsEl = document.getElementById('hud-rows');

  let state = normalize(DEMO);
  let measureFrame = 0;

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function pct(value) {
    if (value === null || value === undefined) return '—';
    return Math.round(clamp(Number(value) || 0, 0, 1) * 100) + '%';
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
    const value = normalizeColor(hex) || '#a855f7';
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function normalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const rawValues = source.values && typeof source.values === 'object' ? source.values : {};
    const rawStats = source.stats && typeof source.stats === 'object' ? source.stats : {};
    const hasFlags = Object.keys(rawStats).length > 0;
    const values = {};
    const stats = {};
    const rows = [];
    for (const key of STAT_ORDER) {
      const rawValue = rawValues[key];
      values[key] = rawValue === null || rawValue === undefined
        ? null
        : (Number.isFinite(Number(rawValue)) ? clamp(Number(rawValue), 0, 1) : null);
      const on = hasFlags ? rawStats[key] === true : (key === 'health' || key === 'stamina');
      stats[key] = on;
      if (on) rows.push(key);
    }
    const rawAppearance = source.appearance && typeof source.appearance === 'object'
      ? source.appearance
      : {};
    const editorPreview = source.editor_preview === true || rawAppearance.editor_preview === true;
    const appearance = {
      scale: clampNumber(rawAppearance.scale, 50, 200, 100),
      opacity: clampNumber(rawAppearance.opacity, 20, 100, 100),
      color: normalizeColor(rawAppearance.color) || normalizeColor(source.color) || '#a855f7',
      enabled: rawAppearance.enabled !== false,
      editor_preview: editorPreview,
      editor_disabled: editorPreview && rawAppearance.editor_disabled === true
    };
    return {
      visible: source.visible !== false,
      style: String(source.style) === 'clean' ? 'clean' : 'panel',
      values,
      stats,
      rows,
      launcher_visible: source.launcher_visible !== false,
      edit: source.edit === true,
      editor_open: source.editor_open === true,
      editor_preview: editorPreview,
      appearance,
      color: appearance.color
    };
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function rowHtml(key) {
    const def = STAT_DEFS[key] || { label: key, color: '#a855f7', soft: '#d282ff' };
    const value = state.values[key];
    const percent = value === null ? 0 : clamp(value, 0, 1) * 100;
    return `<div class="hud-row" style="--sc:${escapeHtml(def.color)};--sc-soft:${escapeHtml(def.soft)}">
      <div class="hud-top">
        <span class="hud-dot"></span>
        <span class="hud-label">${escapeHtml(def.label)}</span>
        <span class="hud-pct">${pct(value)}</span>
      </div>
      <span class="hud-bar"><span style="width:${percent.toFixed(1)}%"></span></span>
    </div>`;
  }

  function render() {
    const scale = state.appearance.scale / 100;
    root.classList.toggle('clean', state.style === 'clean');
    root.classList.toggle('panel', state.style !== 'clean');
    root.style.setProperty('--ui-scale', String(scale));
    // The accent is the effective color from the main process (appearance.color,
    // legacy top-level color as a fallback).
    root.style.setProperty('--accent', state.color);
    root.style.setProperty('--accent-border', hexToRgba(state.color, 0.55));
    root.style.setProperty('--accent-glow', hexToRgba(state.color, 0.20));
    root.style.setProperty('--accent-track', hexToRgba(state.color, 0.16));
    // Editor preview of a disabled element: CSS-only dim, no layout change.
    // Window opacity is owned by the main process and never applied here.
    document.body.classList.toggle('editor-disabled', state.appearance.editor_disabled === true);
    if (!state.rows.length) {
      rowsEl.innerHTML = '<div class="hud-empty">Нет выбранных статов</div>';
    } else {
      rowsEl.innerHTML = state.rows.map(rowHtml).join('');
    }
    scheduleMeasure();
  }

  function scheduleMeasure() {
    if (measureFrame) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0;
      const height = Math.ceil(root.getBoundingClientRect().height);
      if (height > 0 && api) api.setHudHeight(height);
    });
  }

  /* -------------------------------------------------------------------- boot */

  if (api) api.onState((payload) => {
    state = normalize(payload);
    render();
  });
  else render();

  root.addEventListener('contextmenu', (event) => event.preventDefault());
  root.addEventListener('dragstart', (event) => event.preventDefault());
  new ResizeObserver(scheduleMeasure).observe(root);
  render();
})();
