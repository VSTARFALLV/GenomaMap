/*
 * GenomaMap overlay — minimap renderer.
 *
 * Receives `overlay:state` payloads from the main process, draws the cropped
 * map (left/top/zoom), markers, tooltip, grid and the stats area below the
 * map (compact caption strip or 2x2 panel).
 *
 * F9 view mode (`map.edit`): the map window becomes interactive; dragging pans
 * the view and the wheel zooms. The OS window never moves — window geometry is
 * owned by the GUI editor. View changes are sent to the Python host as
 * {cmd:"set_view", args:{left, top, zoom}} (authoritative full triple).
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;
  const host = window.genoma && typeof window.genoma.send === 'function' ? window.genoma : null;

  const STAT_FALLBACK = {
    health: { label: 'Здоровье', short: 'HP', color: '#ff6c84', soft: '#ffb0bd' },
    stamina: { label: 'Стамина', short: 'ST', color: '#60ea98', soft: '#a8f5c6' },
    thirst: { label: 'Вода', short: 'W', color: '#56d6f0', soft: '#a8ecf7' },
    hunger: { label: 'Еда', short: 'F', color: '#fabe5c', soft: '#ffe0a8' }
  };

  const ZOOM_STEP = 1.3;
  const ZOOM_MIN = 1;
  const ZOOM_MAX = 20;
  const VIEW_LOCK_MS = 800;
  const PANEL_TIMEOUT_MS = 60000;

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
    slot: document.getElementById('stats-slot'),
    panel: document.getElementById('panel'),
    strip: document.getElementById('strip'),
    backdrop: document.getElementById('big-backdrop'),
    toolbar: document.getElementById('big-toolbar'),
    followBtn: document.getElementById('bt-follow'),
    zoomOutBtn: document.getElementById('bt-zoom-out'),
    zoomInBtn: document.getElementById('bt-zoom-in'),
    followKey: document.getElementById('bt-follow-key'),
    zoomOutKey: document.getElementById('bt-zoom-out-key'),
    zoomInKey: document.getElementById('bt-zoom-in-key'),
    closeKey: document.getElementById('bt-close-key'),
    bigHint: document.getElementById('big-hint'),
    hintCloseKey: document.getElementById('bh-close-key'),
    ally: document.getElementById('ally-panel'),
    allyClose: document.getElementById('ally-close'),
    allyImg: document.getElementById('ally-img'),
    allyFallback: document.getElementById('ally-fallback'),
    allyFallbackLabel: document.getElementById('ally-fallback-label'),
    allyKind: document.getElementById('ally-kind'),
    allyName: document.getElementById('ally-name'),
    allyDino: document.getElementById('ally-dino'),
    allyGrowth: document.getElementById('ally-growth'),
    allyKills: document.getElementById('ally-kills'),
    allyDeaths: document.getElementById('ally-deaths'),
    allyKd: document.getElementById('ally-kd'),
    allyPlaytime: document.getElementById('ally-playtime'),
    allyTop: document.getElementById('ally-top-species'),
    allyTopSub: document.getElementById('ally-top-sub'),
    allyTeleport: document.getElementById('ally-teleport'),
    allyStatus: document.getElementById('ally-status'),
    allyTimer: document.getElementById('ally-timer')
  };

  let state = normalize(DEMO);
  let mapLoaded = false;
  let mapSrc = null;
  let markerNodes = new Map();
  let gridBuilt = false;
  let stripKey = '';
  let lastExtra = -1;
  let extraTimer = 0;

  // big-map ally panel state
  let panelSelected = null;
  let panelSource = 'state'; // 'state' | 'ally' | 'pending' | 'self'
  let panelDeadline = 0;
  let panelTimer = null;
  let panelHiddenFor = null; // steamId the user closed; do not reopen
  let panelTeleportPending = false;
  let panelPendingUntil = 0; // while waiting for select_friend state

  // view-mode interaction state
  const pan = { active: false, startX: 0, startY: 0, left: 0, top: 0 };
  let viewLockUntil = 0;
  let sentView = null;
  let sendFrame = 0;
  let pendingView = null;

  /* ---------------------------------------------------------------- helpers */

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function pct(value) {
    if (value === null || value === undefined) return '—';
    return Math.round(clamp(Number(value) || 0, 0, 1) * 100) + '%';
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

  function normalizePanelColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim())
      ? value.trim().toLowerCase()
      : null;
  }

  function hexToRgba(hex, alpha) {
    const value = normalizePanelColor(hex) || '#a855f7';
    const r = parseInt(value.slice(1, 3), 16);
    const g = parseInt(value.slice(3, 5), 16);
    const b = parseInt(value.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function normalize(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const stats = Array.isArray(source.stats) ? source.stats : [];
    const hotkeys = source.hotkeys && typeof source.hotkeys === 'object' ? source.hotkeys : {};
    return {
      visible: source.visible !== false,
      size: Math.max(1, Number(source.size) || 360),
      caption: Math.max(0, Number(source.caption) || 0),
      panel_height: Math.max(0, Number(source.panel_height) || 0),
      map_src: typeof source.map_src === 'string' ? source.map_src : '',
      left: clamp(Number(source.left) || 0, 0, 1),
      top: clamp(Number(source.top) || 0, 0, 1),
      zoom: clamp(Number(source.zoom) || 1, ZOOM_MIN, ZOOM_MAX),
      edit: source.edit === true,
      big_map: source.big_map === true,
      grid: source.grid !== false,
      stats,
      show_stats: source.show_stats !== false,
      position: source.position === 'panel' ? 'panel' : 'caption',
      style: source.style === 'numbers' ? 'numbers' : 'bars',
      stats_color: normalizePanelColor(source.stats_color) || '#a855f7',
      follow: source.follow === true,
      hotkeys: {
        follow: typeof hotkeys.follow === 'string' && hotkeys.follow ? hotkeys.follow : 'F1',
        zoom_out: typeof hotkeys.zoom_out === 'string' && hotkeys.zoom_out ? hotkeys.zoom_out : 'F2',
        zoom_in: typeof hotkeys.zoom_in === 'string' && hotkeys.zoom_in ? hotkeys.zoom_in : 'F3',
        big_map: typeof hotkeys.big_map === 'string' && hotkeys.big_map ? hotkeys.big_map : 'M'
      },
      selected: normalizeSelected(source.selected),
      markers: (Array.isArray(source.markers) ? source.markers : []).map((marker) => {
        const item = marker && typeof marker === 'object' ? marker : {};
        return Object.assign({}, item, {
          steamId: typeof item.steamId === 'string' ? item.steamId : '',
          kind: typeof item.kind === 'string' ? item.kind : 'unknown'
        });
      })
    };
  }

  function normalizeSelected(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const teleport = raw.teleport && typeof raw.teleport === 'object' ? raw.teleport : {};
    return {
      steamId: typeof raw.steamId === 'string' ? raw.steamId : '',
      name: typeof raw.name === 'string' ? raw.name : '',
      dino: typeof raw.dino === 'string' ? raw.dino : '',
      species: typeof raw.species === 'string' ? raw.species : '',
      growth: raw.growth === null || raw.growth === undefined ? null : Number(raw.growth),
      kind: typeof raw.kind === 'string' ? raw.kind : 'unknown',
      kills: Number(raw.kills) || 0,
      deaths: Number(raw.deaths) || 0,
      kd: Number(raw.kd) || 0,
      playtime: typeof raw.playtime === 'string' ? raw.playtime : '',
      top_species: typeof raw.top_species === 'string' ? raw.top_species : '',
      top_minutes: raw.top_minutes === null || raw.top_minutes === undefined ? null : Number(raw.top_minutes),
      top_kills: raw.top_kills === null || raw.top_kills === undefined ? null : Number(raw.top_kills),
      self: raw.self === true,
      teleport: {
        state: teleport.state === 'sent' || teleport.state === 'error' ? teleport.state : 'idle',
        error: typeof teleport.error === 'string' ? teleport.error : ''
      }
    };
  }

  function viewOf(value) {
    return { left: value.left, top: value.top, zoom: value.zoom };
  }

  function sameView(a, b) {
    return Boolean(a && b)
      && Math.abs(a.left - b.left) < 0.002
      && Math.abs(a.top - b.top) < 0.002
      && Math.abs(a.zoom - b.zoom) < 0.01;
  }

  function clampView(left, top, zoom) {
    const z = clamp(zoom, ZOOM_MIN, ZOOM_MAX);
    const span = 1 / z;
    return {
      left: clamp(left, 0, Math.max(0, 1 - span)),
      top: clamp(top, 0, Math.max(0, 1 - span)),
      zoom: z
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
    const left = clamp(state.left, 0, Math.max(0, 1 - span));
    const top = clamp(state.top, 0, Math.max(0, 1 - span));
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
      node.dataset.steamId = marker.steamId || '';
      node.dataset.kind = marker.kind || 'unknown';
      node.classList.toggle('kind-carnivore', marker.kind === 'carnivore');
      node.classList.toggle('kind-herbivore', marker.kind === 'herbivore');
      node.classList.toggle('kind-omnivore', marker.kind === 'omnivore');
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
    if (marker.self) parts.push('<div class="t-self">Это ты</div>');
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

  /* ------------------------------------------------- big map chrome + panel */

  const KIND_LABELS = {
    carnivore: 'Хищник',
    herbivore: 'Травоядный',
    omnivore: 'Всеядный',
    unknown: 'Неизвестно'
  };

  function sendCommand(cmd, args) {
    if (!host) return;
    host.send(cmd, args || {}).catch(() => {});
  }

  function hotkeyLabel(value) {
    return value ? `[${value}]` : '';
  }

  function applyHotkeyLabels() {
    el.followKey.textContent = hotkeyLabel(state.hotkeys.follow);
    el.zoomOutKey.textContent = hotkeyLabel(state.hotkeys.zoom_out);
    el.zoomInKey.textContent = hotkeyLabel(state.hotkeys.zoom_in);
    el.closeKey.textContent = hotkeyLabel(state.hotkeys.big_map);
    el.hintCloseKey.textContent = hotkeyLabel(state.hotkeys.big_map);
  }

  function slugifySpecies(selected) {
    const direct = typeof selected.species === 'string' ? selected.species.trim() : '';
    if (direct) return direct.toLowerCase().replace(/[^a-z0-9_]+/g, '');
    const dino = typeof selected.dino === 'string' ? selected.dino : '';
    return dino.toLowerCase().replace(/[^a-z0-9_]+/g, '');
  }

  function applyPanelImage(selected) {
    const species = slugifySpecies(selected);
    el.allyFallback.dataset.kind = selected.kind || 'unknown';
    el.allyFallbackLabel.textContent = (selected.dino || selected.name || '?').slice(0, 1).toUpperCase();
    if (!species) {
      el.allyImg.hidden = true;
      el.allyFallback.hidden = false;
      return;
    }
    el.allyImg.onload = () => {
      el.allyImg.hidden = false;
      el.allyFallback.hidden = true;
    };
    el.allyImg.onerror = () => {
      el.allyImg.hidden = true;
      el.allyFallback.hidden = false;
    };
    el.allyImg.src = `https://www.genoma-evrima.ru/images/dinos/${encodeURIComponent(species)}.png`;
  }

  function formatTopSpecies(selected) {
    if (!selected.top_species) return '—';
    const parts = [];
    if (selected.top_minutes !== null && Number.isFinite(selected.top_minutes)) {
      parts.push(`${selected.top_minutes} мин`);
    }
    if (selected.top_kills !== null && Number.isFinite(selected.top_kills)) {
      parts.push(`${selected.top_kills} убийств`);
    }
    return { name: selected.top_species, sub: parts.join(' · ') };
  }

  function fillPanel() {
    const selected = panelSelected;
    if (!selected) return;
    el.allyKind.textContent = KIND_LABELS[selected.kind] || KIND_LABELS.unknown;
    el.allyKind.dataset.kind = selected.kind || 'unknown';
    el.allyName.textContent = selected.name || '—';
    el.allyDino.textContent = selected.dino || '—';
    el.allyGrowth.innerHTML = selected.growth === null || selected.growth === undefined
      ? '<b>—</b> роста'
      : `<b>${Math.round(selected.growth)}%</b> роста`;
    el.allyKills.textContent = String(selected.kills || 0);
    el.allyDeaths.textContent = String(selected.deaths || 0);
    el.allyKd.textContent = Number(selected.kd || 0).toFixed(1);
    el.allyPlaytime.textContent = selected.playtime || '—';
    const top = formatTopSpecies(selected);
    el.allyTop.textContent = typeof top === 'string' ? top : top.name;
    el.allyTopSub.textContent = typeof top === 'string' ? '' : top.sub;
    applyPanelImage(selected);

    const teleport = selected.teleport || { state: 'idle', error: '' };
    const isSelf = selected.self === true;
    const sent = teleport.state === 'sent';
    el.allyTeleport.disabled = isSelf || !selected.steamId || sent || panelTeleportPending;
    el.allyTeleport.textContent = isSelf ? 'Это вы' : 'Телепорт к союзнику';
    if (teleport.state === 'error') {
      el.allyStatus.textContent = teleport.error || 'Не удалось телепортироваться';
      el.allyStatus.classList.add('error');
    } else if (sent) {
      el.allyStatus.textContent = 'Запрос на телепорт отправлен';
      el.allyStatus.classList.remove('error');
    } else if (panelTeleportPending) {
      el.allyStatus.textContent = 'Отправка запроса…';
      el.allyStatus.classList.remove('error');
    } else {
      el.allyStatus.textContent = '';
      el.allyStatus.classList.remove('error');
    }
  }

  function tickPanelTimer() {
    if (!panelSelected) return;
    const remaining = Math.max(0, Math.ceil((panelDeadline - Date.now()) / 1000));
    el.allyTimer.textContent = String(remaining);
    if (remaining <= 0) {
      const steamId = panelSelected.steamId;
      hidePanel({ sendClear: true });
      if (steamId) panelHiddenFor = steamId;
    }
  }

  function startPanelTimer() {
    if (panelTimer) clearInterval(panelTimer);
    tickPanelTimer();
    panelTimer = setInterval(tickPanelTimer, 500);
  }

  function showPanel(selected, source) {
    panelSelected = selected;
    panelSource = source || 'state';
    panelHiddenFor = null;
    panelTeleportPending = false;
    panelDeadline = Date.now() + PANEL_TIMEOUT_MS;
    el.ally.hidden = false;
    fillPanel();
    startPanelTimer();
    el.bigHint.classList.add('hidden');
  }

  function hidePanel(options) {
    const opts = options || {};
    const was = panelSelected;
    if (panelTimer) {
      clearInterval(panelTimer);
      panelTimer = null;
    }
    panelSelected = null;
    panelTeleportPending = false;
    el.ally.hidden = true;
    if (opts.hideFor && was) panelHiddenFor = was.steamId;
    if (opts.sendClear && was && !was.self && was.steamId) {
      sendCommand('clear_selected', {});
    }
    el.bigHint.classList.toggle('hidden', state.big_map === true && !el.ally.hidden);
  }

  function closePanelFromUser() {
    if (!panelSelected) return;
    const steamId = panelSelected.steamId;
    hidePanel({ sendClear: true });
    if (steamId) panelHiddenFor = steamId;
  }

  function panelMergeSelected(selected) {
    if (!panelSelected) return;
    if (selected.steamId && panelSelected.steamId !== selected.steamId) return;
    panelSelected = Object.assign({}, panelSelected, selected);
    if (selected.teleport && selected.teleport.state !== 'idle') panelTeleportPending = false;
    fillPanel();
  }

  function onMarkerClick(event) {
    if (!state.big_map) return;
    const node = event.target && event.target.closest ? event.target.closest('.marker') : null;
    if (!node) return;
    event.preventDefault();
    event.stopPropagation();
    const marker = state.markers[Number(node.dataset.index)];
    if (!marker) return;
    if (marker.self) {
      const growth = marker.grow === null || marker.grow === undefined ? null : Number(marker.grow);
      showPanel({
        steamId: marker.steamId || '',
        name: marker.name || 'Вы',
        dino: marker.dino || '',
        species: '',
        growth,
        kind: marker.kind || 'unknown',
        kills: 0,
        deaths: 0,
        kd: 0,
        playtime: '',
        top_species: '',
        top_minutes: null,
        top_kills: null,
        self: true,
        teleport: { state: 'idle', error: '' }
      }, 'self');
      return;
    }
    if (!marker.steamId) return;
    showPanel({
      steamId: marker.steamId,
      name: marker.name || '',
      dino: marker.dino || '',
      species: '',
      growth: marker.grow === null || marker.grow === undefined ? null : Number(marker.grow),
      kind: marker.kind || 'unknown',
      kills: 0,
      deaths: 0,
      kd: 0,
      playtime: '',
      top_species: '',
      top_minutes: null,
      top_kills: null,
      self: false,
      teleport: { state: 'idle', error: '' }
    }, 'pending');
    panelPendingUntil = Date.now() + 3000;
    sendCommand('select_friend', { steamId: marker.steamId });
  }

  function onTeleportClick() {
    if (!panelSelected || panelSelected.self || !panelSelected.steamId) return;
    if (panelTeleportPending) return;
    panelTeleportPending = true;
    fillPanel();
    sendCommand('teleport_friend', { steamId: panelSelected.steamId });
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
    const style = `--sc:${escapeHtml(color)};--sc-soft:${escapeHtml(soft)}`;
    return `<div class="stat-item" style="${style}">`
      + `<div class="stat-line"><span class="stat-label">${escapeHtml(label)}</span>`
      + `<span class="stat-pct">${pct(value)}</span></div>`
      + `<div class="stat-barline"><span class="stat-dot"></span>`
      + `<span class="stat-bar"><span style="width:${width.toFixed(1)}%"></span></span></div>`
      + '</div>';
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
    scheduleExtraMeasure();
  }

  /* ------------------------------------------------------- window height sync */
  // The map window is `size x (size + extra)`; `extra` is measured here so the
  // stats area is never clipped and never overlaps the square.

  function measureExtra() {
    const rect = el.slot.getBoundingClientRect();
    const styles = window.getComputedStyle(el.slot);
    const margin = parseFloat(styles.marginTop) || 0;
    const extra = Math.max(0, Math.round(rect.height + margin));
    if (extra === lastExtra) return;
    lastExtra = extra;
    if (api && api.setMapExtra) api.setMapExtra(extra);
  }

  function scheduleExtraMeasure() {
    if (extraTimer) return;
    extraTimer = requestAnimationFrame(() => {
      extraTimer = 0;
      measureExtra();
    });
  }

  /* -------------------------------------------------------------------- view */

  function queueViewSend() {
    pendingView = viewOf(state);
    if (sendFrame) return;
    sendFrame = requestAnimationFrame(() => {
      sendFrame = 0;
      const value = pendingView;
      pendingView = null;
      if (!value || !host) return;
      sentView = value;
      viewLockUntil = Date.now() + VIEW_LOCK_MS;
      host.send('set_view', value).catch(() => {});
    });
  }

  function flushViewSend() {
    if (!host) return;
    const value = viewOf(state);
    if (sentView && sameView(value, sentView)) return;
    sentView = value;
    viewLockUntil = Date.now() + VIEW_LOCK_MS;
    if (sendFrame) {
      cancelAnimationFrame(sendFrame);
      sendFrame = 0;
      pendingView = null;
    }
    host.send('set_view', value).catch(() => {});
  }

  function renderMapOnly() {
    const view = viewTransform();
    renderMarkers(view);
    hideTooltip();
  }

  /* ------------------------------------------------- view-mode pan and zoom */

  function onPanDown(event) {
    if (!(state.edit || state.big_map) || event.button !== 0) return;
    if (event.target && event.target.closest && event.target.closest('.marker')) return;
    event.preventDefault();
    pan.active = true;
    pan.startX = event.clientX;
    pan.startY = event.clientY;
    pan.left = state.left;
    pan.top = state.top;
    el.view.classList.add('panning');
    window.addEventListener('mousemove', onPanMove);
    window.addEventListener('mouseup', onPanUp);
  }

  function onPanMove(event) {
    if (!pan.active) return;
    const size = viewSize();
    const zoom = state.zoom;
    const span = 1 / zoom;
    const next = clampView(
      pan.left - (event.clientX - pan.startX) / (zoom * size),
      pan.top - (event.clientY - pan.startY) / (zoom * size),
      zoom
    );
    state.left = next.left;
    state.top = next.top;
    renderMapOnly();
    queueViewSend();
  }

  function onPanUp() {
    if (!pan.active) return;
    pan.active = false;
    el.view.classList.remove('panning');
    window.removeEventListener('mousemove', onPanMove);
    window.removeEventListener('mouseup', onPanUp);
    flushViewSend();
  }

  function onWheel(event) {
    if (!(state.edit || state.big_map)) return;
    event.preventDefault();
    const direction = event.deltaY < 0 ? 1 : -1;
    const factor = direction > 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
    const nextZoom = clamp(state.zoom * factor, ZOOM_MIN, ZOOM_MAX);
    if (Math.abs(nextZoom - state.zoom) < 0.0005) return;
    const rect = el.view.getBoundingClientRect();
    const size = viewSize();
    const px = clamp(event.clientX - rect.left, 0, size);
    const py = clamp(event.clientY - rect.top, 0, size);
    const fx = state.left + px / (state.zoom * size);
    const fy = state.top + py / (state.zoom * size);
    const span = 1 / nextZoom;
    const next = clampView(
      fx - px / (nextZoom * size),
      fy - py / (nextZoom * size),
      nextZoom
    );
    state.zoom = next.zoom;
    state.left = next.left;
    state.top = next.top;
    renderMapOnly();
    queueViewSend();
  }

  /* ------------------------------------------------------------------ render */

  function render() {
    const root = el.root;
    root.style.setProperty('--caption', state.caption + 'px');
    root.classList.toggle('grid-on', state.grid === true);
    root.classList.toggle('numbers', state.style === 'numbers');
    root.classList.toggle('caption-mode', state.position !== 'panel');
    root.classList.toggle('panel-mode', state.position === 'panel');
    root.classList.toggle('view-mode', state.edit === true);
    root.classList.toggle('big-map', state.big_map === true);
    root.style.setProperty('--stats-accent', state.stats_color);
    root.style.setProperty('--stats-border', hexToRgba(state.stats_color, 0.55));
    root.style.setProperty('--stats-glow', hexToRgba(state.stats_color, 0.18));
    const hasStats = state.show_stats && state.stats.length > 0;
    root.classList.toggle('show-stats', hasStats);
    const extra = hasStats
      ? (state.position === 'panel' ? state.panel_height : state.caption)
      : 0;
    root.style.setProperty('--map-w', state.size + 'px');
    root.style.setProperty('--map-h', (state.size + extra) + 'px');

    renderStats();

    setMapSource(state.map_src || '');
    if (mapLoaded) root.classList.add('map-ready');

    applyBigChrome();
    renderMapOnly();
    scheduleExtraMeasure();
  }

  function applyBigChrome() {
    const big = state.big_map === true;
    document.body.classList.toggle('big-map-active', big);
    applyHotkeyLabels();
    el.followBtn.classList.toggle('on', state.follow === true);
    el.followBtn.setAttribute('aria-pressed', state.follow === true ? 'true' : 'false');
    el.followBtn.title = state.follow ? 'Слежение включено' : 'Слежение выключено';
    if (!big) {
      if (panelSelected) hidePanel({ sendClear: false });
      panelHiddenFor = null;
    } else {
      el.bigHint.classList.toggle('hidden', !el.ally.hidden);
    }
  }

  /* -------------------------------------------------------------------- boot */

  function apply(payload) {
    const next = normalize(payload);
    const now = Date.now();
    if (viewLockUntil > now && sentView && !sameView(viewOf(next), sentView)) {
      // The host has not applied our view yet: keep the local view instead of
      // snapping back to a stale echo.
      next.left = state.left;
      next.top = state.top;
      next.zoom = state.zoom;
    }
    if (sameView(viewOf(next), sentView)) {
      viewLockUntil = 0;
      sentView = null;
    }
    const modeChanged = next.position !== state.position || next.style !== state.style;
    state = next;
    if (modeChanged) stripKey = '';
    syncSelection();
    render();
  }

  function syncSelection() {
    if (!state.big_map) {
      if (panelSelected) hidePanel({ sendClear: false });
      panelHiddenFor = null;
      return;
    }
    const selected = state.selected;
    if (panelSource === 'pending' && panelSelected) {
      if (selected && selected.steamId === panelSelected.steamId) {
        panelSource = 'state';
        panelMergeSelected(selected);
        return;
      }
      if (Date.now() < panelPendingUntil) return; // wait for select_friend echo
      hidePanel({ sendClear: false });
      panelSource = 'state';
    }
    if (selected) {
      if (panelSource === 'self' && panelSelected) return; // local self panel
      const isNew = !panelSelected || panelSelected.steamId !== selected.steamId;
      if (isNew) {
        if (panelHiddenFor === selected.steamId) return;
        showPanel(selected, 'state');
      } else {
        panelMergeSelected(selected);
      }
      return;
    }
    if (panelSelected && panelSource !== 'self') {
      const steamId = panelSelected.steamId;
      hidePanel({ sendClear: false });
      if (steamId) panelHiddenFor = steamId;
    }
  }

  if (api) {
    api.onState(apply);
  } else {
    apply(DEMO);
  }

  bindMarkerHover();
  buildGrid();
  el.markers.addEventListener('click', onMarkerClick);
  el.followBtn.addEventListener('click', () => sendCommand('toggle_follow', {}));
  el.zoomOutBtn.addEventListener('click', () => sendCommand('zoom_out', {}));
  el.zoomInBtn.addEventListener('click', () => sendCommand('zoom_in', {}));
  el.allyClose.addEventListener('click', closePanelFromUser);
  el.allyTeleport.addEventListener('click', onTeleportClick);
  el.view.addEventListener('mousedown', onPanDown);
  el.view.addEventListener('wheel', onWheel, { passive: false });
  el.root.addEventListener('contextmenu', (event) => event.preventDefault());
  el.root.addEventListener('dragstart', (event) => event.preventDefault());
  new ResizeObserver(() => {
    renderMapOnly();
    scheduleExtraMeasure();
  }).observe(el.view);
  new ResizeObserver(() => scheduleExtraMeasure()).observe(el.slot);

  render();

  // Small debug surface for the beta harness (panel timeout/selection checks).
  window.__genomaMap = {
    get state() {
      return state;
    },
    get panel() {
      return panelSelected;
    },
    get deadline() {
      return panelDeadline;
    },
    get hiddenFor() {
      return panelHiddenFor;
    },
    expirePanel() {
      if (!panelSelected) return;
      panelDeadline = Date.now() - 1;
      tickPanelTimer();
    }
  };
})();
