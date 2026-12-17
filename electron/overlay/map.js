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
    labels: document.getElementById('marker-labels'),
    layout: document.getElementById('big-layout'),
    center: document.getElementById('big-center'),
    infoCard: document.getElementById('big-info'),
    infoMode: document.getElementById('info-mode'),
    infoImg: document.getElementById('info-img'),
    infoFallback: document.getElementById('info-fallback'),
    infoFallbackLabel: document.getElementById('info-fallback-label'),
    infoName: document.getElementById('info-name'),
    infoDino: document.getElementById('info-dino'),
    infoKind: document.getElementById('info-kind'),
    infoGrowth: document.getElementById('info-growth'),
    infoVitals: document.getElementById('info-vitals'),
    allyBlock: document.getElementById('ally-block'),
    allyImg: document.getElementById('ally-img'),
    allyFallback: document.getElementById('ally-fallback'),
    allyFallbackLabel: document.getElementById('ally-fallback-label'),
    allyKind: document.getElementById('ally-kind'),
    allyName: document.getElementById('ally-name'),
    allyDino: document.getElementById('ally-dino'),
    allyGrowth: document.getElementById('ally-growth'),
    allyHint: document.getElementById('ally-hint'),
    allyTimer: document.getElementById('ally-timer'),
    allyTimerBar: document.getElementById('ally-timer-bar'),
    teleportBarWrap: document.getElementById('teleport-bar-wrap'),
    teleportBar: document.getElementById('teleport-bar'),
    infoTeleport: document.getElementById('info-teleport'),
    infoStatus: document.getElementById('info-status'),
    exitBtn: document.getElementById('exit-big-map'),
    parking: document.getElementById('parking'),
    parkingTitle: document.getElementById('parking-title'),
    parkingSeconds: document.getElementById('parking-seconds'),
    parkingText: document.getElementById('parking-text'),
    parkingCancel: document.getElementById('parking-cancel'),
    parkingRepeat: document.getElementById('parking-repeat'),
    saveBtn: document.getElementById('save-dino'),
    modal: document.getElementById('parking-modal'),
    pmCancel: document.getElementById('pm-cancel'),
    pmConfirm: document.getElementById('pm-confirm'),
    followBtn: document.getElementById('set-follow'),
    zoomOutBtn: document.getElementById('set-zoom-out'),
    zoomInBtn: document.getElementById('set-zoom-in'),
    followKey: document.getElementById('set-follow-key'),
    zoomOutKey: document.getElementById('set-zoom-out-key'),
    zoomInKey: document.getElementById('set-zoom-in-key'),
    closeKey: document.getElementById('set-close-key')
  };

  const PARKING_STATES = new Set(['idle', 'starting', 'countdown', 'saving', 'done', 'error']);
  const EMPTY_PARKING = {
    state: 'idle', seconds: 0, message: '', busy: false, dinoClass: '', grow: null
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
  let labelsKey = ''; // cache: labels are DOM-stable so clicks are not lost
  let parkingOptimisticUntil = 0; // show "Подготовка…" right after save_dino
  let parkingLocalHide = false; // done banner auto-hidden after ~5 s
  let parkingHideTimer = null;
  let teleportDeadline = 0; // smooth "запрос отправлен" TTL countdown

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
      self: normalizeSelfClient(source.self),
      parking: normalizeParkingClient(source.parking),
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
        error: typeof teleport.error === 'string' ? teleport.error : '',
        ttl: teleport.ttl === null || teleport.ttl === undefined || !Number.isFinite(Number(teleport.ttl))
          ? null : Math.max(0, Math.min(600, Math.round(Number(teleport.ttl)))),
        sentAt: Number.isFinite(Number(teleport.sentAt)) ? Number(teleport.sentAt) : 0
      },
      vitals: raw.vitals && typeof raw.vitals === 'object' ? raw.vitals : null
    };
  }

  function normalizeSelfClient(raw) {
    if (!raw || typeof raw !== 'object') return null;
    return {
      steamId: typeof raw.steamId === 'string' ? raw.steamId : '',
      name: typeof raw.name === 'string' ? raw.name : '',
      dino: typeof raw.dino === 'string' ? raw.dino : '',
      species: typeof raw.species === 'string' ? raw.species : '',
      growth: raw.growth === null || raw.growth === undefined
        ? (raw.grow === null || raw.grow === undefined ? null : Number(raw.grow))
        : Number(raw.growth),
      kind: typeof raw.kind === 'string' ? raw.kind : 'unknown',
      vitals: raw.vitals && typeof raw.vitals === 'object' ? raw.vitals : null
    };
  }

  function normalizeParkingClient(raw) {
    if (!raw || typeof raw !== 'object') return Object.assign({}, EMPTY_PARKING);
    const state = PARKING_STATES.has(String(raw.state)) ? String(raw.state) : 'idle';
    return {
      state,
      seconds: Number.isFinite(Number(raw.seconds)) ? Math.max(0, Math.round(Number(raw.seconds))) : 0,
      message: typeof raw.message === 'string' ? raw.message : '',
      busy: raw.busy === true,
      dinoClass: typeof raw.dinoClass === 'string' ? raw.dinoClass : '',
      grow: raw.grow === null || raw.grow === undefined || !Number.isFinite(Number(raw.grow))
        ? null : Math.round(Number(raw.grow))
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

    /* --------------------------------------- big map: info/settings/labels */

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
  }

  function slugifySpecies(source) {
    const direct = typeof source.species === 'string' ? source.species.trim() : '';
    if (direct) return direct.toLowerCase().replace(/[^a-z0-9_]+/g, '');
    const dino = typeof source.dino === 'string' ? source.dino : '';
    return dino.toLowerCase().replace(/[^a-z0-9_]+/g, '');
  }

  function applyInfoImage(source) {
    const species = slugifySpecies(source);
    const kind = source.kind && KIND_LABELS[source.kind] ? source.kind : 'unknown';
    el.infoFallback.dataset.kind = kind;
    el.infoFallbackLabel.textContent = (source.dino || source.name || '?').slice(0, 1).toUpperCase();
    if (!species) {
      el.infoImg.hidden = true;
      el.infoFallback.hidden = false;
      return;
    }
    el.infoImg.onload = () => {
      el.infoImg.hidden = false;
      el.infoFallback.hidden = true;
    };
    el.infoImg.onerror = () => {
      el.infoImg.hidden = true;
      el.infoFallback.hidden = false;
    };
    el.infoImg.src = `https://www.genoma-evrima.ru/images/dinos/${encodeURIComponent(species)}.png`;
  }

  function applyAllyImage(source) {
    const species = slugifySpecies(source);
    const kind = source.kind && KIND_LABELS[source.kind] ? source.kind : 'unknown';
    el.allyFallback.dataset.kind = kind;
    el.allyFallbackLabel.textContent = (source.dino || source.name || '?').slice(0, 1).toUpperCase();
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

  function normalizeVitalsClient(raw) {
    const out = {};
    const source = raw && typeof raw === 'object' ? raw : {};
    for (const key of ['health', 'stamina', 'thirst', 'hunger']) {
      const value = source[key];
      out[key] = value === null || value === undefined
        ? null
        : (Number.isFinite(Number(value)) ? Math.min(1, Math.max(0, Number(value))) : null);
    }
    return out;
  }

  const VITAL_DEFS = [
    { key: 'health', label: 'Здоровье', color: '#ff6c84', soft: '#ffb0bd' },
    { key: 'stamina', label: 'Стамина', color: '#60ea98', soft: '#a8f5c6' },
    { key: 'thirst', label: 'Вода', color: '#56d6f0', soft: '#a8ecf7' },
    { key: 'hunger', label: 'Еда', color: '#fabe5c', soft: '#ffe0a8' }
  ];

  function renderVitals(vitals) {
    const values = normalizeVitalsClient(vitals);
    el.infoVitals.innerHTML = VITAL_DEFS.map((def) => {
      const value = values[def.key];
      const empty = value === null || value === undefined;
      const percent = empty ? 0 : Math.round(value * 100);
      return `<div class="vital${empty ? ' null' : ''}" style="--vc:${def.color};--vc-soft:${def.soft}">`
        + `<div class="vital-top"><span class="vital-label">${def.label}</span>`
        + `<span class="vital-pct">${empty ? '—' : percent + '%'}</span></div>`
        + `<span class="vital-bar"><span style="width:${percent}%"></span></span></div>`;
    }).join('');
  }

  function selfCardData() {
    const self = state.self && typeof state.self === 'object' ? state.self : null;
    const marker = state.markers.find((item) => item.self) || {};
    const stats = Array.isArray(state.stats) ? state.stats : [];
    const statVitals = null;
    const vitals = (self && self.vitals)
      || (marker && marker.vitals)
      || (stats.length ? stats.reduce((acc, stat) => {
        if (['health', 'stamina', 'thirst', 'hunger'].includes(stat.key)) acc[stat.key] = stat.value;
        return acc;
      }, {}) : null);
    const growthValue = self && self.growth !== null && self.growth !== undefined
      ? self.growth
      : (marker.grow !== null && marker.grow !== undefined ? marker.grow : null);
    return {
      steamId: (self && self.steamId) || marker.steamId || '',
      name: (self && self.name) || marker.name || 'Вы',
      dino: (self && self.dino) || marker.dino || '',
      species: (self && self.species) || '',
      growth: growthValue === null ? null : Number(growthValue),
      kind: (self && self.kind) || marker.kind || 'unknown',
      vitals,
      self: true
    };
  }

  function formatTopSpecies(selected) {
    if (!selected.top_species) return { name: '—', sub: '' };
    const parts = [];
    if (selected.top_minutes !== null && Number.isFinite(selected.top_minutes)) parts.push(`${selected.top_minutes} мин`);
    if (selected.top_kills !== null && Number.isFinite(selected.top_kills)) parts.push(`${selected.top_kills} убийств`);
    return { name: selected.top_species, sub: parts.join(' · ') };
  }

  function fillInfoCard() {
    renderParking();
    const ally = panelSelected && panelSource !== 'self' ? panelSelected : null;
    const own = selfCardData();
    el.infoMode.textContent = ally ? 'СОЮЗНИК' : 'ВЫ';
    el.infoMode.classList.toggle('ally', Boolean(ally));

    // Own character block is ALWAYS rendered from map.self (own vitals, never
    // overwritten by the ally's empty vitals).
    el.infoName.textContent = own.name || '—';
    el.infoDino.textContent = own.dino || '—';
    const ownKind = own.kind && KIND_LABELS[own.kind] ? own.kind : 'unknown';
    el.infoKind.textContent = KIND_LABELS[ownKind];
    el.infoKind.dataset.kind = ownKind;
    el.infoGrowth.innerHTML = own.growth === null || own.growth === undefined
      ? '<small>рост</small> —'
      : `${Math.round(own.growth)}% <small>рост</small>`;
    applyInfoImage(own);
    renderVitals(own.vitals);

    if (!ally) {
      el.allyBlock.hidden = true;
      el.allyHint.hidden = false;
      el.teleportBarWrap.hidden = true;
      teleportDeadline = 0;
      return;
    }

    el.allyBlock.hidden = false;
    el.allyHint.hidden = true;
    el.allyName.textContent = ally.name || '—';
    el.allyDino.textContent = ally.dino || '—';
    const allyKind = ally.kind && KIND_LABELS[ally.kind] ? ally.kind : 'unknown';
    el.allyKind.textContent = KIND_LABELS[allyKind];
    el.allyKind.dataset.kind = allyKind;
    el.allyGrowth.innerHTML = ally.growth === null || ally.growth === undefined
      ? '<small>рост</small> —'
      : `${Math.round(ally.growth)}% <small>рост</small>`;
    applyAllyImage(ally);

    const teleport = ally.teleport || { state: 'idle', error: '', ttl: null };
    const sent = teleport.state === 'sent';
    el.infoTeleport.disabled = sent || panelTeleportPending || !ally.steamId;
    el.infoTeleport.textContent = 'Телепорт к союзнику';
    if (teleport.state === 'error') {
      el.infoStatus.textContent = teleport.error || 'Не удалось телепортироваться';
      el.infoStatus.classList.add('error');
      teleportDeadline = 0;
    } else if (sent) {
      el.infoStatus.classList.remove('error');
      if (!teleportDeadline) {
        const ttlMs = Math.max(1, Number(teleport.ttl) || 90) * 1000;
        const sentAtMs = Number(teleport.sentAt) > 0 ? Number(teleport.sentAt) * 1000 : 0;
        teleportDeadline = sentAtMs ? sentAtMs + ttlMs : Date.now() + ttlMs;
      }
    } else if (panelTeleportPending) {
      el.infoStatus.textContent = 'Отправка запроса…';
      el.infoStatus.classList.remove('error');
      teleportDeadline = 0;
    } else {
      el.infoStatus.textContent = '';
      el.infoStatus.classList.remove('error');
      teleportDeadline = 0;
    }
    smoothTick();
  }

  /* ------------------------------------------------- save dino / parking */

  function effectiveParking() {
    const parking = state.parking || Object.assign({}, EMPTY_PARKING);
    if (parking.state === 'idle' && Date.now() < parkingOptimisticUntil) {
      return Object.assign({}, parking, { state: 'starting', busy: true });
    }
    return parking;
  }

  function parkingBusy(parking) {
    return parking.busy === true
      || parking.state === 'starting'
      || parking.state === 'countdown'
      || parking.state === 'saving';
  }

  function renderParking() {
    const parking = effectiveParking();
    // The backend reports a user cancellation as state=error message="Отменено".
    const cancelled = parking.state === 'error' && /^отмен/i.test((parking.message || '').trim());
    const doneBannerVisible = parking.state === 'done' && !parkingLocalHide;
    const available = !parkingBusy(parking) && !doneBannerVisible;
    el.saveBtn.hidden = false;
    el.saveBtn.disabled = !available;
    el.saveBtn.textContent = 'Сохранить динозавра';

    if (cancelled) {
      parkingLocalHide = false;
      if (parkingHideTimer) {
        clearTimeout(parkingHideTimer);
        parkingHideTimer = null;
      }
      el.parking.hidden = true;
      return;
    }

    if (parking.state === 'done') {
      if (!parkingLocalHide && !parkingHideTimer) {
        parkingHideTimer = setTimeout(() => {
          parkingHideTimer = null;
          parkingLocalHide = true;
          renderParking();
        }, 5000);
      }
    } else {
      parkingLocalHide = false;
      if (parkingHideTimer) {
        clearTimeout(parkingHideTimer);
        parkingHideTimer = null;
      }
    }

    const show = parking.state !== 'idle' && !(parking.state === 'done' && parkingLocalHide);
    el.parking.hidden = !show;
    if (!show) return;

    el.parking.className = 'parking state-' + parking.state;
    el.parkingSeconds.textContent = '';
    el.parkingCancel.hidden = true;
    el.parkingRepeat.hidden = true;
    if (parking.state === 'countdown') {
      el.parkingTitle.textContent = 'Не двигайтесь!';
      el.parkingSeconds.textContent = String(parking.seconds);
      el.parkingText.textContent = 'Сохранение отменится, если вы сдвинетесь.';
      el.parkingCancel.hidden = false;
      return;
    }
    if (parking.state === 'starting') {
      el.parkingTitle.textContent = 'Подготовка…';
      el.parkingText.textContent = 'Запрос на сохранение отправлен на сервер.';
      el.parkingCancel.hidden = false;
      return;
    }
    if (parking.state === 'saving') {
      el.parkingTitle.textContent = 'Сохраняем…';
      el.parkingText.textContent = 'Слот сохраняется на сервере.';
      return;
    }
    if (parking.state === 'done') {
      el.parkingTitle.textContent = 'Сохранён';
      const dino = parking.dinoClass || 'динозавр';
      el.parkingText.textContent = parking.grow === null
        ? `Сохранён: ${dino}`
        : `Сохранён: ${dino} · рост ${parking.grow}%`;
      return;
    }
    if (parking.state === 'error') {
      el.parkingTitle.textContent = 'Ошибка сохранения';
      el.parkingText.textContent = parking.message || 'Сервер отклонил сохранение.';
      el.parkingRepeat.hidden = false;
    }
  }

  function openParkingModal() {
    if (!state.big_map) return;
    if (parkingBusy(effectiveParking())) return;
    el.modal.hidden = false;
  }

  function closeParkingModal() {
    el.modal.hidden = true;
  }

  function confirmParking() {
    closeParkingModal();
    parkingOptimisticUntil = Date.now() + 2500;
    sendCommand('save_dino', {});
    renderParking();
  }

  function cancelParkingRun() {
    parkingOptimisticUntil = 0;
    sendCommand('cancel_save_dino', {});
    renderParking();
  }

  // Smooth (100 ms) timer animation: card revert countdown + teleport TTL.
  function smoothTick() {
    if (!state.big_map || !panelSelected) return;
    const now = Date.now();
    const remaining = Math.max(0, panelDeadline - now);
    el.allyTimer.textContent = `${(remaining / 1000).toFixed(1)} с`;
    el.allyTimerBar.style.width = `${Math.max(0, Math.min(100, (remaining / PANEL_TIMEOUT_MS) * 100))}%`;
    if (remaining <= 0) {
      revertToSelf({ sendClear: true });
      return;
    }
    const teleport = panelSelected.teleport || {};
    if (teleport.state === 'sent') {
      const ttlMs = Math.max(1, Number(teleport.ttl) || 90) * 1000;
      if (!teleportDeadline) teleportDeadline = now + ttlMs;
      const tRemaining = Math.max(0, teleportDeadline - now);
      if (tRemaining > 0) {
        el.infoStatus.textContent = `Запрос отправлен · ${(tRemaining / 1000).toFixed(1)} с`;
        el.infoStatus.classList.remove('error');
        el.teleportBarWrap.hidden = false;
        el.teleportBar.style.width = `${Math.max(0, Math.min(100, (tRemaining / ttlMs) * 100))}%`;
      } else {
        el.infoStatus.textContent = 'Запрос отправлен';
        el.infoStatus.classList.remove('error');
        el.teleportBarWrap.hidden = true;
      }
    } else {
      el.teleportBarWrap.hidden = true;
    }
  }

  function showAlly(selected, source) {
    panelSelected = selected;
    panelSource = source || 'state';
    panelHiddenFor = null;
    panelTeleportPending = false;
    panelDeadline = Date.now() + PANEL_TIMEOUT_MS;
    teleportDeadline = 0;
    fillInfoCard();
  }

  function revertToSelf(options) {
    const opts = options || {};
    const was = panelSelected;
    teleportDeadline = 0;
    panelSelected = null;
    panelSource = 'state';
    panelTeleportPending = false;
    if (was && was.steamId) panelHiddenFor = was.steamId;
    if (opts.sendClear && was && !was.self && was.steamId) sendCommand('clear_selected', {});
    fillInfoCard();
  }

  function panelMergeSelected(selected) {
    if (!panelSelected) return false;
    if (selected.steamId && panelSelected.steamId !== selected.steamId) return false;
    panelSelected = Object.assign({}, panelSelected, selected);
    if (selected.teleport && selected.teleport.state !== 'idle') panelTeleportPending = false;
    fillInfoCard();
    return true;
  }

  function selectAlly(steamId) {
    const marker = state.markers.find((item) => item.steamId === steamId);
    if (!marker) return;
    const growth = marker.grow === null || marker.grow === undefined ? null : Number(marker.grow);
    showAlly({
      steamId,
      name: marker.name || '',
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
      self: false,
      teleport: { state: 'idle', error: '' },
      vitals: marker.vitals || null
    }, 'pending');
    panelPendingUntil = Date.now() + 3000;
    sendCommand('select_friend', { steamId });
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
      revertToSelf({ sendClear: true });
      return;
    }
    if (marker.steamId) selectAlly(marker.steamId);
  }

  function onTeleportClick() {
    if (!panelSelected || panelSelected.self || !panelSelected.steamId) return;
    if (panelTeleportPending) return;
    panelTeleportPending = true;
    fillInfoCard();
    sendCommand('teleport_friend', { steamId: panelSelected.steamId });
  }

  /* ------------------------------------------------- markers: labels/clusters */

  function markerScreenPos(marker, view) {
    return {
      x: (Number(marker.fx) - view.left) * view.zoom * view.size,
      y: (Number(marker.fy) - view.top) * view.zoom * view.size
    };
  }

  function buildMarkerGroups(view) {
    const allies = [];
    state.markers.forEach((marker) => {
      if (marker.self || !marker.steamId) return;
      const pos = markerScreenPos(marker, view);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
      if (pos.x < -10 || pos.y < -10 || pos.x > view.size + 10 || pos.y > view.size + 10) return;
      allies.push({ marker, x: pos.x, y: pos.y });
    });
    const threshold = 82;
    const groups = [];
    for (const item of allies) {
      let group = groups.find((candidate) => {
        const dist = Math.hypot(candidate.cx - item.x, candidate.cy - item.y);
        return dist <= threshold;
      });
      if (!group) {
        group = { items: [], cx: item.x, cy: item.y };
        groups.push(group);
      }
      group.items.push(item);
      group.cx = group.items.reduce((sum, entry) => sum + entry.x, 0) / group.items.length;
      group.cy = group.items.reduce((sum, entry) => sum + entry.y, 0) / group.items.length;
    }
    return groups;
  }

  function renderLabels(view) {
    if (!state.big_map) {
      if (el.labels.childElementCount) el.labels.innerHTML = '';
      labelsKey = '';
      return;
    }
    const key = [
      Math.round(view.size), view.left.toFixed(4), view.top.toFixed(4), view.zoom.toFixed(3),
      state.markers.map((marker) => `${marker.self ? 's' : 'a'}:${marker.steamId}:${marker.name}:${marker.dino}:${marker.fx}:${marker.fy}`).join('|')
    ].join('#');
    if (key === labelsKey && el.labels.childElementCount) return;
    labelsKey = key;
    el.labels.innerHTML = '';
    const size = view.size;
    const placed = [];
    const selfMarker = state.markers.find((marker) => marker.self);
    if (selfMarker) {
      const pos = markerScreenPos(selfMarker, view);
      if (Number.isFinite(pos.x) && Number.isFinite(pos.y)
        && pos.x > -10 && pos.y > -10 && pos.x < size + 10 && pos.y < size + 10) {
        const node = document.createElement('div');
        node.className = 'mlabel self';
        node.dataset.steamId = selfMarker.steamId || '';
        node.innerHTML = '<div class="ml-name">Вы</div>';
        node.addEventListener('mousedown', (event) => event.stopPropagation());
        node.addEventListener('click', (event) => {
          event.stopPropagation();
          revertToSelf({ sendClear: true });
        });
        el.labels.appendChild(node);
        placeLabel(node, pos.x, pos.y, placed, size);
      }
    }

    for (const group of buildMarkerGroups(view)) {
      const node = document.createElement('div');
      const multi = group.items.length > 1;
      node.className = 'mlabel' + (multi ? ' multi' : '');
      node.dataset.steamId = group.items[0].marker.steamId || '';
      if (multi) {
        node.innerHTML = group.items.slice(0, 6).map((item) => (
          `<div class="ml-row" data-steam-id="${escapeHtml(item.marker.steamId || '')}">`
          + `<div class="ml-name">${escapeHtml(item.marker.name || '—')}</div>`
          + `<div class="ml-dino">${escapeHtml(item.marker.dino || '')}</div></div>`
        )).join('');
        node.addEventListener('click', (event) => {
          event.stopPropagation();
          const row = event.target.closest ? event.target.closest('.ml-row') : null;
          const steamId = (row && row.dataset.steamId) || node.dataset.steamId;
          if (steamId) selectAlly(steamId);
        });
      } else {
        const marker = group.items[0].marker;
        node.innerHTML = `<div class="ml-name">${escapeHtml(marker.name || '—')}</div>`
          + `<div class="ml-dino">${escapeHtml(marker.dino || '')}</div>`;
        node.addEventListener('click', (event) => {
          event.stopPropagation();
          if (marker.steamId) selectAlly(marker.steamId);
        });
      }
      node.addEventListener('mousedown', (event) => event.stopPropagation());
      el.labels.appendChild(node);
      const minY = Math.min(...group.items.map((item) => item.y));
      placeLabel(node, group.cx, minY - 8, placed, size);
    }
  }

  function placeLabel(node, x, y, placed, size) {
    const width = node.offsetWidth || 120;
    const height = node.offsetHeight || 30;
    const half = Math.min(width / 2, size / 2 - 4);
    let left = clamp(x, half + 4, Math.max(half + 4, size - half - 4));
    let top = y;
    let below = false;
    if (top - height < 4) {
      below = true;
      top = y + 16;
    }
    node.style.transform = below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)';
    node.style.left = left + 'px';
    node.style.top = top + 'px';
    const rect = {
      left: left - width / 2,
      right: left + width / 2,
      top: below ? top : top - height,
      bottom: below ? top + height : top
    };
    // push up/down until the label no longer overlaps an already placed one
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const hit = placed.find((other) => !(rect.right < other.left - 2
        || rect.left > other.right + 2
        || rect.bottom < other.top - 2
        || rect.top > other.bottom + 2));
      if (!hit) break;
      const shift = hit.top - rect.bottom - 4;
      top += shift;
      rect.top = below ? top : top - height;
      rect.bottom = below ? top + height : top;
      if (rect.top < 2) {
        below = true;
        top = y + 16 + attempt * (height + 4);
        node.style.transform = 'translate(-50%, 0)';
        node.style.top = top + 'px';
        rect.top = top;
        rect.bottom = top + height;
      }
    }
    node.style.top = top + 'px';
    placed.push(rect);
  }

  /* ----------------------------------------------------- big map layout/size */

  let bigLayoutFrame = 0;
  let lastBigSize = 0;

  function layoutBigMap() {
    if (!state.big_map) {
      el.view.style.width = '';
      el.view.style.height = '';
      el.slot.style.width = '';
      lastBigSize = 0;
      return;
    }
    if (!el.center || el.center.clientWidth <= 0) return;
    const availableW = el.center.clientWidth;
    const availableH = el.center.clientHeight;
    const slotH = el.slot.offsetHeight || 0;
    const size = Math.max(120, Math.min(availableW, availableH - slotH - 10));
    if (Math.abs(size - lastBigSize) > 0.5) {
      lastBigSize = size;
      el.view.style.width = size + 'px';
      el.view.style.height = size + 'px';
      el.slot.style.width = size + 'px';
      renderMapOnly();
    }
  }

  function scheduleBigLayout() {
    if (bigLayoutFrame) return;
    bigLayoutFrame = requestAnimationFrame(() => {
      bigLayoutFrame = 0;
      layoutBigMap();
      scheduleExtraMeasure();
    });
  }

  function applyBigChrome() {
    const big = state.big_map === true;
    document.body.classList.toggle('big-map-active', big);
    applyHotkeyLabels();
    el.followBtn.classList.toggle('on', state.follow === true);
    el.followBtn.setAttribute('aria-pressed', state.follow === true ? 'true' : 'false');
    if (!big) {
      if (panelSelected) revertToSelf({ sendClear: false });
      panelHiddenFor = null;
      closeParkingModal();
      parkingOptimisticUntil = 0;
    }
    fillInfoCard();
    scheduleBigLayout();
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
    renderLabels(view);
    hideTooltip();
  }

  /* ------------------------------------------------- view-mode pan and zoom */

  function onPanDown(event) {
    if (!(state.edit || state.big_map) || event.button !== 0) return;
    if (event.target && event.target.closest
      && event.target.closest('.marker, .mlabel')) return;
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
      if (panelSelected) revertToSelf({ sendClear: false });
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
      revertToSelf({ sendClear: false });
      panelSource = 'state';
    }
    if (selected) {
      if (selected.self === true) {
        if (panelSelected) revertToSelf({ sendClear: false });
        return;
      }
      const isNew = !panelSelected || panelSelected.steamId !== selected.steamId;
      if (isNew) {
        if (panelHiddenFor === selected.steamId) return;
        showAlly(selected, 'state');
      } else {
        panelMergeSelected(selected);
      }
      return;
    }
    if (panelSelected) {
      const steamId = panelSelected.steamId;
      revertToSelf({ sendClear: false });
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
  el.infoTeleport.addEventListener('click', onTeleportClick);
  el.exitBtn.addEventListener('click', () => sendCommand('close_big_map', {}));
  el.saveBtn.addEventListener('click', openParkingModal);
  el.pmCancel.addEventListener('click', closeParkingModal);
  el.pmConfirm.addEventListener('click', confirmParking);
  el.parkingCancel.addEventListener('click', cancelParkingRun);
  el.parkingRepeat.addEventListener('click', openParkingModal);
  el.modal.addEventListener('click', (event) => {
    if (event.target === el.modal) closeParkingModal();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !el.modal.hidden) {
      event.preventDefault();
      closeParkingModal();
    }
  });
  el.view.addEventListener('mousedown', onPanDown);
  el.view.addEventListener('wheel', onWheel, { passive: false });
  el.root.addEventListener('contextmenu', (event) => event.preventDefault());
  el.root.addEventListener('dragstart', (event) => event.preventDefault());
  el.labels.addEventListener('mousedown', (event) => event.stopPropagation());
  new ResizeObserver(() => {
    renderMapOnly();
    scheduleExtraMeasure();
    scheduleBigLayout();
  }).observe(el.view);
  new ResizeObserver(() => {
    scheduleExtraMeasure();
    scheduleBigLayout();
  }).observe(el.slot);
  new ResizeObserver(() => scheduleBigLayout()).observe(el.center);
  // Smooth client-side timer animation (card revert + teleport request TTL).
  setInterval(() => {
    if (state.big_map) smoothTick();
  }, 100);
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
      smoothTick();
    }
  };
})();
