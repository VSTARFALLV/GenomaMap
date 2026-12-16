/*
 * GenomaMap overlay — HUD renderer.
 *
 * Renders the player stats panel (panel/clean style) from the overlay state,
 * tells the main process the measured content height (the window follows) and
 * drags the window while it is interactive (launcher visible, map not edited).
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
    x: 24,
    y: 620,
    width: 240,
    height: 124,
    style: 'panel',
    values: { health: 0.78, stamina: 0.62, thirst: null, hunger: null },
    stats: { health: true, stamina: true, thirst: false, hunger: false },
    rows: ['health', 'stamina'],
    launcher_visible: true,
    edit: false
  };

  const root = document.getElementById('hud-root');
  const rowsEl = document.getElementById('hud-rows');
  const countEl = root.querySelector('.hud-count');

  let state = normalize(DEMO);
  let measureFrame = 0;
  const drag = { active: false };

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function pct(value) {
    if (value === null || value === undefined) return '—';
    return Math.round(clamp(Number(value) || 0, 0, 1) * 100) + '%';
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
    return {
      visible: source.visible !== false,
      style: String(source.style) === 'clean' ? 'clean' : 'panel',
      values,
      stats,
      rows,
      launcher_visible: source.launcher_visible !== false,
      edit: source.edit === true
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
    root.classList.toggle('clean', state.style === 'clean');
    root.classList.toggle('panel', state.style !== 'clean');
    const rows = state.rows;
    if (countEl) countEl.textContent = String(rows.length);
    if (!rows.length) {
      rowsEl.innerHTML = '<div class="hud-empty">Нет выбранных статов</div>';
    } else {
      rowsEl.innerHTML = rows.map(rowHtml).join('');
    }
    document.body.classList.toggle('draggable', state.launcher_visible && !state.edit);
    scheduleMeasure();
  }

  function scheduleMeasure() {
    if (measureFrame) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0;
      const height = Math.ceil(document.getElementById('hud-root').getBoundingClientRect().height);
      if (height > 0) {
        // Always report: the window may still have been hidden/created with an
        // estimated height when the first report was dropped by the main process.
        if (api) api.setHudHeight(height);
      }
    });
  }

  /* ---------------------------------------------------------------- dragging */

  function interactive() {
    return state.launcher_visible && !state.edit;
  }

  function onDown(event) {
    if (event.button !== 0 || !interactive() || !api) return;
    event.preventDefault();
    drag.active = true;
    document.body.classList.add('dragging');
    api.dragBegin(event.screenX, event.screenY);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  function onMove(event) {
    if (!drag.active || !api) return;
    api.dragUpdate(event.screenX, event.screenY);
  }

  function onUp() {
    if (!drag.active) return;
    drag.active = false;
    document.body.classList.remove('dragging');
    if (api) api.dragEnd();
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
  }

  /* -------------------------------------------------------------------- boot */

  if (api) api.onState((payload) => {
    state = normalize(payload);
    render();
  });
  else render();

  root.addEventListener('mousedown', onDown);
  root.addEventListener('contextmenu', (event) => event.preventDefault());
  root.addEventListener('dragstart', (event) => event.preventDefault());
  new ResizeObserver(scheduleMeasure).observe(root);
  render();
})();
