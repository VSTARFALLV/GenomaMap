/*
 * GenomaMap overlay — minimap renderer.
 *
 * Receives `overlay:state` payloads from the main process, draws the cropped
 * map (left/top/zoom), markers, tooltip, grid, edit frame and the stats strip.
 * Dragging (edit mode) and the bottom-right resize handle talk to the main
 * process so the window geometry is written to overlay_geom.json.
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;

  const STAT_FALLBACK = {
    health: { label: 'Здоровье', short: 'HP', color: '#ff6c84', soft: '#ffb0bd' },
    stamina: { label: 'Стамина', short: 'ST', color: '#60ea98', soft: '#a8f5c6' },
    thirst: { label: 'Вода', short: 'W', color: '#56d6f0', soft: '#a8ecf7' },
    hunger: { label: 'Еда', short: 'F', color: '#fabe5c', soft: '#ffe0a8' }
  };

  const DEMO = {
    visible: true,
    x: 60,
    y: 60,
    size: 360,
    caption: 24,
    map_src: '',
    left: 0,
    top: 0,
    zoom: 1,
    edit: false,
    grid: true,
    markers: [
      { fx: 0.34, fy: 0.42, name: 'Aurora', dino: 'Ceratosaurus', grow: 80, self: false },
      { fx: 0.62, fy: 0.35, name: 'Rex', dino: 'Tyrannosaurus', grow: 100, self: false },
      { fx: 0.5, fy: 0.56, name: 'Вы', dino: 'Omniraptor', grow: 78, self: true }
    ],
    stats: [
      { key: 'health', label: 'Здоровье', short: 'HP', color: '#ff6c84', value: 0.78 },
      { key: 'stamina', label: 'Стамина', short: 'ST', color: '#60ea98', value: 0.62 },
      { key: 'thirst', label: 'Вода', short: 'W', color: '#56d6f0', value: 0.9 },
      { key: 'hunger', label: 'Еда', short: 'F', color: '#fabe5c', value: 0.45 }
    ],
    show_stats: true,
    position: 'caption',
    style: 'bars'
  };

  const el = {
    root: document.getElementById('map-root'),
    view: document.getElementById('map-view'),
    img: document.getElementById('map-img'),
    grid: document.getElementById('grid'),
    markers: document.getElementById('markers'),
    tooltip: document.getElementById('tooltip'),
    empty: document.getElementById('empty'),
    panel: document.getElementById('panel'),
    strip: document.getElementById('strip'),
    frame: document.getElementById('edit-frame'),
    handle: document.getElementById('resize-handle')
  };

  let state = normalize(DEMO);
  let mapLoaded = false;
  let mapSrc = null;
  let markerNodes = new Map();
  let gridBuilt = false;
  let stripKey = '';
  const drag = { active: false, kind: 'move' };

  /* ---------------------------------------------------------------- helpers */

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function pct(value) {
    if (value === null || value === undefined) return '—';
    return Math.round(clamp(Number(value) || 0, 0, 1) * 100) + '%';
  }

  function statColor(key, stats) {
    const hit = (stats || []).find((stat) => stat && stat.key === key);
    if (hit && hit.color) return hit.color;
    return (STAT_FALLBACK[key] || {}).color || '#a855f7';
  }

  function softColor(color) {
    if (typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color)) {
      const r = parseInt(color.slice(1, 3), 16);
      const g = parseInt(color.slice(3, 5), 16);
      const b = parseInt(color.slice(5, 7), 16);
      const mix = (channel) => Math.round(channel + (255 - channel) * 0.45);
      return '#' + [mix(r), mix(g), mix(b)].map((v) => v.toString(16).padStart(2, '0')).join('');
    }
    return '#d282ff';
  }

  function normalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const stats = Array.isArray(source.stats) ? source.stats : [];
    return {
      visible: source.visible !== false,
      size: Math.max(1, Number(source.size) || 360),
      caption: Math.max(0, Number(source.caption) || 0),
      map_src: typeof source.map_src === 'string' ? source.map_src : '',
      left: clamp(Number(source.left) || 0, 0, 1),
      top: clamp(Number(source.top) || 0, 0, 1),
      zoom: clamp(Number(source.zoom) || 1, 1, 20),
      edit: source.edit === true,
      grid: source.grid !== false,
      markers: Array.isArray(source.markers) ? source.markers : [],
      stats,
      show_stats: source.show_stats !== false,
      position: source.position === 'panel' ? 'panel' : 'caption',
      style: source.style === 'numbers' ? 'numbers' : 'bars'
    };
  }

  /* -------------------------------------------------------------- map paint */

  function viewSize() {
    return el.view.clientWidth || state.size || 1;
  }

  function viewTransform() {
    const size = viewSize();
    const zoom = state.zoom;
    const span = 1 / zoom;
    const left = clamp(state.left, 0, 1 - span);
    const top = clamp(state.top, 0, 1 - span);
    const scaled = size * zoom;
    el.img.style.width = scaled + 'px';
    el.img.style.height = scaled + 'px';
    el.img.style.transform = `translate(${-left * scaled}px, ${-top * scaled}px)`;
    return { size, zoom, left, top };
  }

  function setMapSource(src) {
    if (src === mapSrc) return;
    mapSrc = src;
    if (!src) {
      mapLoaded = false;
      el.img.removeAttribute('src');
      el.root.classList.add('map-empty');
      return;
    }
    mapLoaded = false;
    el.img.onload = () => {
      mapLoaded = true;
      el.root.classList.remove('map-empty');
      el.root.classList.add('map-ready');
      viewTransform();
    };
    el.img.onerror = () => {
      mapLoaded = false;
      el.root.classList.remove('map-ready');
      el.root.classList.add('map-empty');
    };
    el.img.src = src;
  }

  /* ----------------------------------------------------------------- markers */

  function markerSize(zoom) {
    return 8 * Math.min(2, 1 + 0.2 * (Math.max(1, zoom) - 1));
  }

  function renderMarkers(view) {
    const alive = new Set();
    const radius = markerSize(view.zoom);
    for (let index = 0; index < state.markers.length; index += 1) {
      const marker = state.markers[index] || {};
      const id = `${index}:${marker.name || ''}`;
      alive.add(id);
      let node = markerNodes.get(id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'marker' + (marker.self ? ' self' : '');
        node.dataset.index = String(index);
        markerNodes.set(id, node);
        el.markers.appendChild(node);
      }
      const color = marker.self ? '#40d8f0' : (marker.color || '#8ef07a');
      node.style.setProperty('--mc', color);
      node.style.setProperty('--ms', (marker.self ? radius + 3 : radius) + 'px');
      const x = (Number(marker.fx) - view.left) * view.zoom * view.size;
      const y = (Number(marker.fy) - view.top) * view.zoom * view.size;
      const visible = Number.isFinite(x) && Number.isFinite(y)
        && x > -20 && y > -20 && x < view.size + 20 && y < view.size + 20;
      node.style.display = visible ? 'block' : 'none';
      node.style.left = x + 'px';
      node.style.top = y + 'px';
    }
    for (const [id, node] of markerNodes) {
      if (alive.has(id)) continue;
      node.remove();
      markerNodes.delete(id);
    }
  }

  function bindMarkerHover() {
    el.markers.addEventListener('mouseover', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.marker') : null;
      if (!node) return;
      const index = Number(node.dataset.index);
      const marker = state.markers[index];
      if (!marker) return;
      showTooltip(marker, node);
    });
    el.markers.addEventListener('mouseout', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.marker') : null;
      if (node) hideTooltip();
    });
  }

  function showTooltip(marker, node) {
    const parts = [];
    if (marker.name) parts.push(`<div class="t-name">${escapeHtml(marker.name)}</div>`);
    if (marker.dino) parts.push(`<div class="t-dino">${escapeHtml(marker.dino)}</div>`);
    if (marker.grow !== null && marker.grow !== undefined) {
      parts.push(`<div class="t-grow">Рост: ${Math.round(Number(marker.grow))}%</div>`);
    }
    if (!parts.length) parts.push('<div class="t-name">Метка</div>');
    el.tooltip.innerHTML = parts.join('');
    el.tooltip.classList.add('show');
    const size = viewSize();
    const x = clamp(node.offsetLeft, 60, Math.max(60, size - 60));
    const y = clamp(node.offsetTop - 8, 40, size);
    el.tooltip.style.left = x + 'px';
    el.tooltip.style.top = y + 'px';
  }

  function hideTooltip() {
    el.tooltip.classList.remove('show');
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* -------------------------------------------------------------------- grid */

  function buildGrid() {
    if (gridBuilt) return;
    gridBuilt = true;
    const letters = 'ABCDEFGHIJ';
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < 10; index += 1) {
      const letter = document.createElement('span');
      letter.className = 'grid-letter';
      letter.textContent = letters[index] || String(index + 1);
      letter.style.left = ((index + 0.5) * 10) + '%';
      fragment.appendChild(letter);
      const number = document.createElement('span');
      number.className = 'grid-num';
      number.textContent = String(index + 1);
      number.style.top = ((index + 0.5) * 10) + '%';
      fragment.appendChild(number);
    }
    el.grid.appendChild(fragment);
  }

  /* ------------------------------------------------------------ stats strips */

  function statItemHtml(stat, compact) {
    const fallback = STAT_FALLBACK[stat.key] || {};
    const color = stat.color || fallback.color || '#a855f7';
    const soft = softColor(color);
    const value = stat.value === null || stat.value === undefined ? null : Number(stat.value);
    const label = compact
      ? (stat.short || fallback.short || stat.key || '?')
      : (stat.label || fallback.label || stat.short || stat.key || '?');
    const width = value === null ? 0 : clamp(value, 0, 1) * 100;
    const bar = `<span class="stat-bar"><span style="width:${width.toFixed(1)}%"></span></span>`;
    const dot = `<span class="stat-dot"></span>`;
    const pctText = `<span class="stat-pct">${pct(value)}</span>`;
    const style = `--sc:${escapeHtml(color)};--sc-soft:${escapeHtml(soft)}`;
    if (compact) {
      return `<div class="stat-item" style="${style}">${dot}<span class="stat-label">${escapeHtml(label)}</span>${pctText}${bar}</div>`;
    }
    return `<div class="stat-item" style="${style}"><div class="stat-top">${dot}<span class="stat-label">${escapeHtml(label)}</span>${pctText}</div>${bar}</div>`;
  }

  function renderStats() {
    const stats = state.stats || [];
    const key = stats.map((stat) => `${stat.key}:${stat.value}:${stat.color}`).join('|')
      + `|${state.position}|${state.style}|${state.show_stats}|${state.caption}`;
    if (key === stripKey) return;
    stripKey = key;

    const panel = state.position === 'panel';
    if (panel) {
      el.panel.innerHTML = stats.map((stat) => statItemHtml(stat, false)).join('');
      el.strip.innerHTML = '';
    } else {
      el.strip.innerHTML = stats.map((stat) => statItemHtml(stat, true)).join('');
      el.panel.innerHTML = '';
    }
  }

  /* -------------------------------------------------------------------- edit */

  function renderEdit() {
    el.root.classList.toggle('edit', state.edit);
    el.view.style.cursor = state.edit ? 'move' : 'default';
  }

  /* ------------------------------------------------------------------ render */

  function render() {
    const root = el.root;
    root.style.setProperty('--caption', state.caption + 'px');
    root.classList.toggle('grid-on', state.grid === true);
    root.classList.toggle('numbers', state.style === 'numbers');
    root.classList.toggle('caption-mode', state.position !== 'panel');
    root.classList.toggle('panel-mode', state.position === 'panel');
    const hasStats = state.show_stats && state.stats.length > 0;
    root.classList.toggle('show-stats', hasStats);

    renderStats();
    renderEdit();

    setMapSource(state.map_src || '');
    if (mapLoaded) root.classList.add('map-ready');

    const view = viewTransform();
    renderMarkers(view);
    hideTooltip();
  }

  /* ------------------------------------------------------- window interaction */

  function screenPoint(event) {
    return { x: Math.round(event.screenX), y: Math.round(event.screenY) };
  }

  function onHandleDown(event) {
    if (!state.edit || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    drag.active = true;
    drag.kind = 'resize';
    if (api) api.resizeBegin(event.screenX, event.screenY);
    window.addEventListener('mousemove', onWindowMove);
    window.addEventListener('mouseup', onWindowUp);
  }

  function onViewDown(event) {
    if (!state.edit || event.button !== 0) return;
    if (event.target && event.target.closest && event.target.closest('#resize-handle')) return;
    if (event.target && event.target.closest && event.target.closest('.marker')) return;
    event.preventDefault();
    drag.active = true;
    drag.kind = 'move';
    if (api) api.dragBegin(event.screenX, event.screenY);
    window.addEventListener('mousemove', onWindowMove);
    window.addEventListener('mouseup', onWindowUp);
  }

  function onWindowMove(event) {
    if (!drag.active) return;
    const point = screenPoint(event);
    if (!api) return;
    if (drag.kind === 'resize') api.resizeUpdate(point.x, point.y);
    else api.dragUpdate(point.x, point.y);
  }

  function onWindowUp() {
    if (!drag.active) return;
    drag.active = false;
    if (api) {
      if (drag.kind === 'resize') api.resizeEnd();
      else api.dragEnd();
    }
    window.removeEventListener('mousemove', onWindowMove);
    window.removeEventListener('mouseup', onWindowUp);
  }

  /* -------------------------------------------------------------------- boot */

  function apply(payload) {
    state = normalize(payload);
    if (!mapSrc || mapSrc !== state.map_src) mapLoaded = false;
    render();
  }

  if (api) {
    api.onState(apply);
  } else {
    apply(DEMO);
  }

  bindMarkerHover();
  buildGrid();
  el.handle.addEventListener('mousedown', onHandleDown);
  el.view.addEventListener('mousedown', onViewDown);
  el.root.addEventListener('contextmenu', (event) => event.preventDefault());
  el.root.addEventListener('dragstart', (event) => event.preventDefault());
  new ResizeObserver(() => {
    const view = viewTransform();
    renderMarkers(view);
    hideTooltip();
  }).observe(el.view);

  render();
})();
