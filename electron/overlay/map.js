/*
 * GenomaMap overlay — minimap renderer.
 *
 * Receives `overlay:state` payloads from the main process, draws the cropped
 * map (left/top/zoom), markers, tooltip and the stats area below the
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
    infoTitle: document.getElementById('info-title'),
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
    teleportBarWrap: document.getElementById('teleport-bar-wrap'),
    teleportBar: document.getElementById('teleport-bar'),
    infoTeleport: document.getElementById('info-teleport'),
    infoStatus: document.getElementById('info-status'),
    exitBtn: document.getElementById('exit-big-map'),
    parkedBlock: document.getElementById('parked-block'),
    parkedCount: document.getElementById('parked-count'),
    parkedRefresh: document.getElementById('parked-refresh'),
    parkedStatus: document.getElementById('parked-status'),
    parkedList: document.getElementById('parked-list'),
    parkedScrollbar: document.getElementById('parked-scrollbar'),
    parkedScrollThumb: document.getElementById('parked-scroll-thumb'),
    parkedDetails: document.getElementById('parked-details'),
    parkedImg: document.getElementById('parked-img'),
    parkedFallback: document.getElementById('parked-fallback'),
    parkedFallbackLabel: document.getElementById('parked-fallback-label'),
    parkedName: document.getElementById('parked-name'),
    parkedSpecies: document.getElementById('parked-species'),
    parkedKind: document.getElementById('parked-kind'),
    parkedGrow: document.getElementById('parked-grow'),
    parkedPrime: document.getElementById('parked-prime'),
    parkedRebirths: document.getElementById('parked-rebirths'),
    parkedMutCount: document.getElementById('parked-mut-count'),
    parkedMutations: document.getElementById('parked-mutations'),
    parkedLoad: document.getElementById('parked-load'),
    parkedAction: document.getElementById('parked-action'),
    ownBlock: document.getElementById('own-block'),
    mapHint: document.getElementById('map-hint'),
    toggleParked: document.getElementById('toggle-parked'),
    tabs: Array.from(document.querySelectorAll('.big-tab')),
    growthBlock: document.getElementById('growth-block'),
    growthCurrent: document.getElementById('growth-current'),
    growthState: document.getElementById('growth-state'),
    growthSlider: document.getElementById('growth-slider'),
    growthInput: document.getElementById('growth-input'),
    growthTargetLabel: document.getElementById('growth-target-label'),
    growth88: document.getElementById('growth-88'),
    growthToggle: document.getElementById('growth-toggle'),
    growthStatus: document.getElementById('growth-status'),
    loadModal: document.getElementById('load-modal'),
    lmTitle: document.getElementById('lm-title'),
    lmText: document.getElementById('lm-text'),
    lmCancel: document.getElementById('lm-cancel'),
    lmConfirm: document.getElementById('lm-confirm'),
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
  let stripKey = '';
  let lastExtra = -1;
  let extraTimer = 0;

  // big-map ally panel state
  let panelSelected = null;
  let panelSource = 'state'; // 'state' | 'ally' | 'pending' | 'self'
  let panelTimer = null;
  let panelHiddenFor = null; // steamId the user closed; do not reopen
  let panelTeleportPending = false;
  let panelPendingUntil = 0; // while waiting for select_friend state
  let labelsKey = ''; // cache: labels are DOM-stable so clicks are not lost
  let parkingOptimisticUntil = 0; // show "Подготовка…" right after save_dino
  let parkingLocalHide = false; // done banner auto-hidden after ~5 s
  let parkingHideTimer = null;
  let teleportDeadline = 0; // smooth "запрос отправлен" TTL countdown
  let parkedSelectedId = ''; // selected saved-dino slot in parked mode
  let loadModalItem = null; // parked item awaiting load confirmation
  let activeTab = 'map'; // 'slots' | 'map' | 'general'
  let tabInitialized = false;
  let tabIntentUntil = 0;
  let growthTarget = 88;
  let growthDebounce = 0;
  let growthEditing = false;
  let growthLocalUntil = 0;
  let parkedRefreshPendingUntil = 0; // optimistic "Обновление…" after click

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
    const rawAppearance = source.appearance && typeof source.appearance === 'object' ? source.appearance : {};
    const rawHint = source.hint && typeof source.hint === 'object' ? source.hint : {};
    const numberIn = (value, lo, hi, fallback) => {
      const number = Number(value);
      return Number.isFinite(number) ? clamp(number, lo, hi) : fallback;
    };
    const editorPreview = source.editor_preview === true || rawAppearance.editor_preview === true;
    const hintPreview = editorPreview || rawHint.editor_preview === true;
    // Per-element appearance from the main process: scale 50..200%, effective
    // #rrggbb accent (labels/stats for the map; hint has its own block below).
    // Opacity is applied by main via window.setOpacity and never multiplied
    // here; the renderer only adds the `editor-disabled` preview dim class.
    const appearance = {
      scale: numberIn(rawAppearance.scale, 50, 200, 100),
      opacity: numberIn(rawAppearance.opacity, 20, 100, 100),
      color: normalizePanelColor(rawAppearance.color) || null,
      enabled: rawAppearance.enabled !== false,
      editor_preview: editorPreview,
      editor_disabled: editorPreview && rawAppearance.editor_disabled === true
    };
    const hint = {
      enabled: rawHint.enabled !== false,
      fx: numberIn(rawHint.fx, 0, 1, 0.5),
      fy: numberIn(rawHint.fy, 0, 1, 0.012),
      scale: numberIn(rawHint.scale, 50, 200, 100),
      opacity: numberIn(rawHint.opacity, 20, 100, 100),
      color: normalizePanelColor(rawHint.color) || '#a855f7',
      editor_preview: hintPreview,
      editor_disabled: hintPreview && rawHint.editor_disabled === true
    };
    return {
      visible: source.visible !== false,
      base_url: typeof source.base_url === 'string' && source.base_url
        ? source.base_url.replace(/\/+$/, '')
        : 'https://www.genoma-evrima.ru',
      size: Math.max(1, Number(source.size) || 360),
      caption: Math.max(0, Number(source.caption) || 0),
      panel_height: Math.max(0, Number(source.panel_height) || 0),
      map_src: typeof source.map_src === 'string' ? source.map_src : '',
      left: clamp(Number(source.left) || 0, 0, 1),
      top: clamp(Number(source.top) || 0, 0, 1),
      zoom: clamp(Number(source.zoom) || 1, ZOOM_MIN, ZOOM_MAX),
      edit: source.edit === true,
      big_map: source.big_map === true,
      stats,
      show_stats: source.show_stats !== false,
      position: source.position === 'panel' ? 'panel' : 'caption',
      style: source.style === 'numbers' ? 'numbers' : 'bars',
      stats_color: normalizePanelColor(source.stats_color) || '#a855f7',
      editor_preview: editorPreview,
      appearance,
      hint,
      follow: source.follow === true,
      hotkeys: {
        follow: typeof hotkeys.follow === 'string' && hotkeys.follow ? hotkeys.follow : 'F1',
      zoom_out: typeof hotkeys.zoom_out === 'string' && hotkeys.zoom_out ? hotkeys.zoom_out : '-',
      zoom_in: typeof hotkeys.zoom_in === 'string' && hotkeys.zoom_in ? hotkeys.zoom_in : '+',
        big_map: typeof hotkeys.big_map === 'string' && hotkeys.big_map ? hotkeys.big_map : 'M'
      },
      selected: normalizeSelected(source.selected),
      self: normalizeSelfClient(source.self),
      parking: normalizeParkingClient(source.parking),
      parked_mode: source.parked_mode === true,
      parked: normalizeParkedClient(source.parked),
      parked_markers: normalizeParkedMarkersClient(source.parked_markers),
      growth_stop: normalizeGrowthStopClient(source.growth_stop),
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

  function normalizeParkedClient(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const action = source.action && typeof source.action === 'object' ? source.action : {};
    const actionStates = ['idle', 'loading', 'done', 'error'];
    const items = Array.isArray(source.items) ? source.items : [];
    return {
      available: source.available === true,
      loading: source.loading === true,
      error: typeof source.error === 'string' ? source.error : '',
      action: {
        state: actionStates.includes(String(action.state)) ? String(action.state) : 'idle',
        message: typeof action.message === 'string' ? action.message : ''
      },
      items: items.map((item) => {
        const value = item && typeof item === 'object' ? item : {};
        return {
          id: value.id !== undefined && value.id !== null ? String(value.id) : '',
          dino: typeof value.dino === 'string' ? value.dino : '',
          dinoClass: typeof value.dinoClass === 'string' ? value.dinoClass : '',
          species: typeof value.species === 'string' ? value.species : '',
          kind: typeof value.kind === 'string' ? value.kind : 'unknown',
          grow: value.grow === null || value.grow === undefined || !Number.isFinite(Number(value.grow))
            ? null : Math.round(Number(value.grow)),
          prime: value.prime === true,
          rebirths: Number.isFinite(Number(value.rebirths)) ? Math.max(0, Math.round(Number(value.rebirths))) : 0,
          mutations: Array.isArray(value.mutations)
            ? value.mutations.map((m) => String(m)).filter(Boolean) : [],
          slotName: typeof value.slotName === 'string' ? value.slotName : '',
          dinoLabel: typeof value.dinoLabel === 'string' ? value.dinoLabel : '',
          locked: value.locked === true,
          lockReason: typeof value.lockReason === 'string' ? value.lockReason : '',
          fx: Number.isFinite(Number(value.fx)) ? Number(value.fx) : null,
          fy: Number.isFinite(Number(value.fy)) ? Number(value.fy) : null,
          has_location: value.has_location === true,
          wx: Number.isFinite(Number(value.wx)) ? Number(value.wx) : null,
          wy: Number.isFinite(Number(value.wy)) ? Number(value.wy) : null
        };
      })
    };
  }

  function normalizeParkedMarkersClient(raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map((marker) => {
      const value = marker && typeof marker === 'object' ? marker : {};
      return {
        id: value.id !== undefined && value.id !== null ? String(value.id) : '',
        fx: Number(value.fx),
        fy: Number(value.fy),
        dino: typeof value.dino === 'string' ? value.dino : '',
        grow: value.grow === null || value.grow === undefined || !Number.isFinite(Number(value.grow))
          ? null : Math.round(Number(value.grow)),
        rebirths: Number.isFinite(Number(value.rebirths)) ? Math.max(0, Math.round(Number(value.rebirths))) : 0,
        kind: typeof value.kind === 'string' ? value.kind : 'unknown'
      };
    });
  }

  function normalizeGrowthStopClient(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const action = source.action && typeof source.action === 'object' ? source.action : {};
    const actionStates = ['idle', 'loading', 'done', 'error'];
    const target = Number(source.target);
    const currentRaw = source.current;
    const current = currentRaw === null || currentRaw === undefined || currentRaw === ''
      ? NaN : Number(currentRaw);
    return {
      target: Number.isFinite(target) ? Math.max(0, Math.min(100, Math.round(target))) : 88,
      enabled: source.enabled === true,
      current: Number.isFinite(current) ? Math.max(0, Math.min(100, Math.round(current))) : null,
      paused: source.paused === true,
      pending: source.pending === true,
      action: {
        state: actionStates.includes(String(action.state)) ? String(action.state) : 'idle',
        message: typeof action.message === 'string' ? action.message : ''
      }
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

  function uiScale() {
    return state.appearance.scale / 100;
  }

  function renderMarkers(view) {
    const alive = new Set();
    const ui = uiScale();
    // Marker dots grow/shrink with the element scale (big map labels use the
    // same factor); the map image itself is not rescaled.
    const radius = markerSize(view.zoom) * ui;
    const markers = activeMarkers();
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index] || {};
      const id = marker.parked ? `p:${marker.id}` : `${index}:${marker.name || ''}`;
      alive.add(id);
      let node = markerNodes.get(id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'marker' + (marker.self ? ' self' : '') + (marker.parked ? ' parked' : '');
        node.dataset.index = String(index);
        markerNodes.set(id, node);
        el.markers.appendChild(node);
      }
      node.classList.toggle('parked', marker.parked === true);
      const selectedParked = marker.parked === true && state.big_map
        && state.parked_mode === true && Boolean(parkedSelectedId)
        && String(marker.id) === String(parkedSelectedId);
      node.classList.toggle('selected', selectedParked);
      const color = marker.self ? '#40d8f0' : (marker.parked ? '#ffffff' : (marker.color || '#8ef07a'));
      node.style.setProperty('--mc', color);
      // --ms is inline, so the selected marker's bigger size is set here too.
      node.style.setProperty('--ms', (marker.self ? radius + 3 * ui : (selectedParked ? radius + 5 * ui : radius)) + 'px');
      node.dataset.steamId = marker.steamId || '';
      node.dataset.parkedId = marker.parked ? (marker.id || '') : '';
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

  // In parked mode the map shows only parked (white) dinos + the self marker;
  // ally markers/labels are hidden entirely.
  function activeMarkers() {
    if (state.big_map && activeTab === 'slots') {
      const list = [];
      const self = state.markers.find((marker) => marker.self);
      if (self) list.push(self);
      for (const marker of state.parked_markers) {
        if (!Number.isFinite(Number(marker.fx)) || !Number.isFinite(Number(marker.fy))) continue;
        list.push({
          fx: marker.fx,
          fy: marker.fy,
          name: marker.dino || '?',
          dino: marker.dino || '',
          grow: marker.grow,
          self: false,
          kind: marker.kind || 'unknown',
          parked: true,
          id: marker.id,
          rebirths: marker.rebirths || 0,
          steamId: ''
        });
      }
      return list;
    }
    return state.markers;
  }

  function bindMarkerHover() {
    el.markers.addEventListener('mouseover', (event) => {
      // Big map has permanent labels/clusters; no hover popups over dots.
      if (state.big_map) {
        hideTooltip();
        return;
      }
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
    el.infoImg.src = dinoImageUrl(species);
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
    el.allyImg.src = dinoImageUrl(species);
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
    const parkedMode = activeTab === 'slots';
    const generalMode = activeTab === 'general';
    const mapMode = !parkedMode && !generalMode;
    el.toggleParked.classList.toggle('on', parkedMode);
    if (!parkedMode) {
      parkedSelectedId = '';
      parkedListKey = '';
      if (!el.loadModal.hidden) closeLoadModal();
    }
    el.tabs.forEach((button) => {
      button.classList.toggle('active', button.dataset.tab === activeTab);
    });
    el.saveBtn.hidden = !parkedMode;
    el.toggleParked.hidden = !parkedMode;
    if (!parkedMode) el.parking.hidden = true;
    const own = selfCardData();
    if (el.infoTitle) {
      el.infoTitle.textContent = parkedMode ? 'СОХРАНЁННЫЕ ДИНО'
        : (generalMode ? 'СТОП РОСТА' : 'ИНФО О ДИНО');
    }
    el.infoMode.textContent = parkedMode ? 'СЛОТЫ' : (generalMode ? 'ОБЩЕЕ' : (ally ? 'СОЮЗНИК' : 'ВЫ'));
    el.infoMode.classList.toggle('ally', Boolean(ally) && mapMode);
    // Hint over the map: in the menu only while allies are shown; in the GUI
    // editor it is always previewed so it can be positioned/styled.
    syncHint();
    if (mapMode) el.allyHint.textContent = 'Нажмите на союзника для телепортации';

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

    if (parkedMode) {
      // Parked/unpack mode: no own-dino block, only the saved-dino list.
      if (el.ownBlock) el.ownBlock.hidden = true;
      el.allyBlock.hidden = true;
      el.allyHint.hidden = true;
      el.growthBlock.hidden = true;
      el.teleportBarWrap.hidden = true;
      el.parkedBlock.hidden = false;
      renderParkedBlock();
      return;
    }
    el.parkedBlock.hidden = true;
    if (generalMode) {
      // ОБЩЕЕ: growth-stop panel replaces ally/parked content.
      if (el.ownBlock) el.ownBlock.hidden = true;
      el.allyBlock.hidden = true;
      el.allyHint.hidden = true;
      el.teleportBarWrap.hidden = true;
      el.growthBlock.hidden = false;
      renderGrowth();
      return;
    }
    el.growthBlock.hidden = true;
    if (el.ownBlock) el.ownBlock.hidden = false;

    if (!ally) {
      el.allyBlock.hidden = true;
      // The instruction now lives in the small pill above the map, so the
      // bulky dashed hint in the card is no longer needed.
      el.allyHint.hidden = true;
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

  /* ------------------------------------------------- parked / saved dinos */

  let parkedListKey = '';

  function dinoImageUrl(species) {
    // Bundled 2D renders made from Genoma's own GLB dino models. If a species
    // is missing, the existing SVG silhouette fallback is shown instead.
    return `dinos/${encodeURIComponent(species)}.png`;
  }

  function parkedImageSpecies(item) {
    const direct = typeof item.species === 'string' ? item.species.trim().toLowerCase() : '';
    if (direct) return direct.replace(/[^a-z0-9_]+/g, '');
    const cls = typeof item.dinoClass === 'string' ? item.dinoClass.toLowerCase() : '';
    return cls.replace(/[^a-z0-9_]+/g, '');
  }

  function kindOf(item) {
    return item && item.kind && KIND_LABELS[item.kind] ? item.kind : 'unknown';
  }

  function applyParkedDetailsImage(item) {
    const species = parkedImageSpecies(item);
    const kind = kindOf(item);
    el.parkedFallback.dataset.kind = kind;
    el.parkedFallbackLabel.textContent = (item.dino || item.dinoLabel || '?').slice(0, 1).toUpperCase();
    if (!species) {
      el.parkedImg.hidden = true;
      el.parkedFallback.hidden = false;
      return;
    }
    el.parkedImg.onload = () => {
      el.parkedImg.hidden = false;
      el.parkedFallback.hidden = true;
    };
    el.parkedImg.onerror = () => {
      el.parkedImg.hidden = true;
      el.parkedFallback.hidden = false;
    };
    el.parkedImg.src = dinoImageUrl(species);
  }

  // Custom thin scrollbar for the saved-dino list only: no native Windows
  // arrows/track; the thumb is draggable and the track is clickable.
  function updateParkedScrollbar() {
    const list = el.parkedList;
    const bar = el.parkedScrollbar;
    const thumb = el.parkedScrollThumb;
    if (!list || !bar || !thumb) return;
    const max = list.scrollHeight - list.clientHeight;
    if (max <= 1) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const trackH = list.clientHeight;
    const thumbH = Math.max(30, Math.round(trackH * (list.clientHeight / list.scrollHeight)));
    thumb.style.height = thumbH + 'px';
    const travel = Math.max(1, trackH - thumbH);
    const top = Math.round((list.scrollTop / max) * travel);
    thumb.style.transform = `translateY(${top}px)`;
  }

  function bindParkedScrollbar() {
    if (!el.parkedScrollbar || !el.parkedScrollThumb || !el.parkedList) return;
    el.parkedList.addEventListener('scroll', updateParkedScrollbar);
    el.parkedScrollbar.addEventListener('wheel', (event) => {
      event.preventDefault();
      el.parkedList.scrollTop += event.deltaY;
    }, { passive: false });
    el.parkedScrollbar.addEventListener('mousedown', (event) => {
      const list = el.parkedList;
      const thumb = el.parkedScrollThumb;
      const bar = el.parkedScrollbar;
      const max = list.scrollHeight - list.clientHeight;
      if (max <= 0) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = bar.getBoundingClientRect();
      if (event.target === thumb) {
        const startY = event.clientY;
        const startScroll = list.scrollTop;
        const thumbH = thumb.getBoundingClientRect().height;
        const travel = Math.max(1, rect.height - thumbH);
        thumb.classList.add('dragging');
        const onMove = (move) => {
          list.scrollTop = clamp(startScroll + ((move.clientY - startY) / travel) * max, 0, max);
        };
        const onUp = () => {
          thumb.classList.remove('dragging');
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', onUp);
        return;
      }
      // Click on the track: jump so the thumb centres on the click.
      const thumbH = thumb.getBoundingClientRect().height;
      const travel = Math.max(1, rect.height - thumbH);
      const y = event.clientY - rect.top - thumbH / 2;
      list.scrollTop = clamp((y / travel) * max, 0, max);
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => updateParkedScrollbar()).observe(el.parkedList);
    }
  }

  function rebuildParkedList(items) {
    const prevScroll = el.parkedList.scrollTop || 0;
    el.parkedList.innerHTML = '';
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'parked-row' + (item.id === parkedSelectedId ? ' active' : '');
      row.dataset.parkedId = item.id;

      const thumb = document.createElement('div');
      thumb.className = 'parked-thumb kind-' + kindOf(item);
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      const fallback = document.createElement('div');
      fallback.className = 'thumb-fb';
      fallback.textContent = (item.dino || item.dinoLabel || '?').slice(0, 1).toUpperCase();
      const species = parkedImageSpecies(item);
      if (species) {
        img.src = dinoImageUrl(species);
        img.onerror = () => {
          img.style.display = 'none';
          fallback.style.display = 'flex';
        };
        fallback.style.display = 'none';
      } else {
        img.style.display = 'none';
        fallback.style.display = 'flex';
      }
      thumb.appendChild(img);
      thumb.appendChild(fallback);

      const main = document.createElement('div');
      main.className = 'parked-row-main';
      const name = document.createElement('div');
      name.className = 'parked-row-name';
      name.textContent = item.dinoLabel || item.dino || '—';
      const sub = document.createElement('div');
      sub.className = 'parked-row-sub';
      const grow = document.createElement('span');
      grow.textContent = item.grow === null ? '—' : item.grow + '%';
      sub.appendChild(grow);
      if (item.prime) {
        const star = document.createElement('span');
        star.className = 'star';
        star.textContent = '★ прайм';
        sub.appendChild(star);
      }
      if (item.rebirths) {
        const rb = document.createElement('span');
        rb.className = 'rebirths';
        rb.textContent = 'Перерождений: ' + item.rebirths;
        sub.appendChild(rb);
      }
      if (item.mutations.length) {
        const mut = document.createElement('span');
        mut.textContent = '✦' + item.mutations.length;
        sub.appendChild(mut);
      }
      main.appendChild(name);
      main.appendChild(sub);
      row.appendChild(thumb);
      row.appendChild(main);
      if (item.locked) {
        const lock = document.createElement('span');
        lock.className = 'parked-row-lock';
        lock.textContent = '🔒';
        lock.title = item.lockReason || 'Недоступен';
        row.appendChild(lock);
      }
      row.addEventListener('click', () => selectParked(item.id));
      el.parkedList.appendChild(row);
    }
    el.parkedList.scrollTop = prevScroll;
    updateParkedScrollbar();
  }

  function fillParkedDetails(item, parked) {
    el.parkedName.textContent = item.dinoLabel || item.dino || '—';
    el.parkedSpecies.textContent = item.species || item.dinoClass || '—';
    el.parkedKind.textContent = KIND_LABELS[kindOf(item)];
    el.parkedGrow.textContent = item.grow === null ? '—' : item.grow + '%';
    el.parkedPrime.textContent = item.prime ? '★' : '—';
    el.parkedRebirths.textContent = String(item.rebirths || 0);
    el.parkedMutCount.textContent = String(item.mutations.length);
    el.parkedMutations.innerHTML = item.mutations.length
      ? item.mutations.map((mutation) => `<span class="mut-chip">${escapeHtml(mutation)}</span>`).join('')
      : '—';
    applyParkedDetailsImage(item);

    const action = parked.action || { state: 'idle', message: '' };
    const loading = action.state === 'loading' || parked.loading === true;
    el.parkedLoad.disabled = item.locked === true || loading || !item.id;
    el.parkedLoad.textContent = item.locked ? 'Недоступен' : (loading ? 'Распаковка…' : 'Распаковать динозавра');
    el.parkedAction.classList.remove('error');
    if (item.locked) {
      el.parkedAction.textContent = item.lockReason || 'Загрузка недоступна';
      el.parkedAction.classList.add('error');
    } else if (action.state === 'error') {
      el.parkedAction.textContent = action.message || parked.error || 'Ошибка загрузки';
      el.parkedAction.classList.add('error');
    } else if (action.state === 'done') {
      el.parkedAction.textContent = action.message || 'Дино загружен';
    } else if (loading) {
      el.parkedAction.textContent = parked.loading ? 'Загрузка списка…' : 'Загрузка…';
    } else if (parked.error) {
      el.parkedAction.textContent = parked.error;
      el.parkedAction.classList.add('error');
    } else {
      el.parkedAction.textContent = '';
    }
  }

  function renderParkedBlock() {
    const parked = state.parked || {
      available: false, loading: false, error: '', action: { state: 'idle', message: '' }, items: []
    };
    const items = Array.isArray(parked.items) ? parked.items : [];
    el.parkedCount.textContent = String(items.length);
    if (parked.loading) parkedRefreshPendingUntil = 0;
    const refreshing = parked.loading === true || Date.now() < parkedRefreshPendingUntil;
    if (el.parkedRefresh) {
      el.parkedRefresh.disabled = refreshing;
      el.parkedRefresh.textContent = refreshing ? 'Обновление…' : 'Обновить';
      el.parkedRefresh.classList.toggle('busy', refreshing);
    }

    let statusText = '';
    let statusClass = 'parked-status';
    if (parked.error) {
      statusText = parked.error;
      statusClass += ' error';
    } else if (refreshing && !items.length) {
      // Пока список уже показан, ручное обновление видно только по кнопке —
      // плашка статуса не появляется и не сдвигает детали выбранного дино.
      statusText = 'Загрузка списка…';
    } else if (!parked.available || !items.length) {
      statusText = 'Нет сохранённых динозавров';
    }
    el.parkedStatus.hidden = !statusText;
    if (statusText) {
      el.parkedStatus.className = statusClass;
      el.parkedStatus.textContent = statusText;
    }

    if (parkedSelectedId && !items.some((item) => item.id === parkedSelectedId)) parkedSelectedId = '';
    if (!parkedSelectedId && items.length) parkedSelectedId = items[0].id;
    const selected = items.find((item) => item.id === parkedSelectedId) || null;

    // Selection is NOT part of the list key: clicking a slot must not rebuild
    // the list (that would reset its scroll and shift the details block).
    const listKey = items.map((item) => [item.id, item.dino, item.dinoLabel, item.grow, item.prime,
      item.rebirths, item.mutations.length, item.locked].join(':')).join('|')
      + '#' + items.length;
    if (listKey !== parkedListKey) {
      parkedListKey = listKey;
      rebuildParkedList(items);
    }
    el.parkedList.querySelectorAll('.parked-row').forEach((row) => {
      row.classList.toggle('active', row.dataset.parkedId === parkedSelectedId);
    });

    if (!selected) {
      el.parkedDetails.hidden = true;
      updateParkedScrollbar();
      return;
    }
    el.parkedDetails.hidden = false;
    fillParkedDetails(selected, parked);
    updateParkedScrollbar();
  }

  function selectParked(id) {
    if (!id) return;
    parkedSelectedId = String(id);
    fillInfoCard();
    scrollParkedRowIntoView(parkedSelectedId);
    updateParkedScrollbar();
    // Highlight the selected parked dino on the map (marker + label).
    renderMapOnly();
  }

  function scrollParkedRowIntoView(id) {
    // Scroll ONLY the parked list; the selected dino details and the info card
    // must stay where they are.
    const row = el.parkedList.querySelector(`[data-parked-id="${String(id).replace(/"/g, '')}"]`);
    if (!row) return;
    const rowRect = row.getBoundingClientRect();
    const listRect = el.parkedList.getBoundingClientRect();
    if (rowRect.top < listRect.top) {
      el.parkedList.scrollTop -= (listRect.top - rowRect.top) + 4;
    } else if (rowRect.bottom > listRect.bottom) {
      el.parkedList.scrollTop += (rowRect.bottom - listRect.bottom) + 4;
    }
  }

  function openLoadModal() {
    const items = (state.parked && state.parked.items) || [];
    const item = items.find((entry) => entry.id === parkedSelectedId);
    if (!item || item.locked) return;
    loadModalItem = item;
    el.lmTitle.textContent = `Распаковать ${item.dinoLabel || item.dino || 'динозавра'}?`;
    el.lmText.textContent = 'Текущий динозавр будет убран в меню выбора.';
    el.loadModal.hidden = false;
  }

  function closeLoadModal() {
    el.loadModal.hidden = true;
    loadModalItem = null;
  }

  function confirmLoadParked() {
    const item = loadModalItem;
    closeLoadModal();
    if (!item) return;
    sendCommand('load_parked', { id: item.id });
  }

  /* ------------------------------------------------- growth stop (ОБЩЕЕ) */

  function growthData() {
    return state.growth_stop || normalizeGrowthStopClient(null);
  }

  function clampGrowth(value) {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 88;
  }

  function renderGrowth() {
    const growth = growthData();
    if (!growthDebounce && Date.now() > growthLocalUntil) growthTarget = growth.target;
    growthTarget = clampGrowth(growthTarget);

    const own = selfCardData();
    const current = growth.current !== null ? growth.current : own.growth;
    el.growthCurrent.textContent = current === null || current === undefined ? '—' : `${current}%`;
    el.growthState.textContent = growth.pending ? 'ОБРАБОТКА…'
      : (growth.paused ? 'ПАУЗА' : (growth.enabled ? 'СТОП ВКЛ' : 'РОСТ ИДЁТ'));
    el.growthState.classList.toggle('paused', growth.paused === true);

    el.growthSlider.value = String(growthTarget);
    el.growthInput.value = String(growthTarget);
    el.growthTargetLabel.textContent = `${growthTarget}%`;
    document.querySelectorAll('.growth-preset').forEach((button) => {
      button.classList.toggle('active', Number(button.dataset.preset) === growthTarget);
    });
    el.growth88.classList.toggle('active', growth.enabled === true && growth.target === 88);

    const pending = growth.pending === true || growth.action.state === 'loading';
    el.growthSlider.disabled = pending;
    el.growthInput.disabled = pending;
    el.growth88.disabled = pending;
    el.growthToggle.disabled = pending;
    document.querySelectorAll('.growth-preset').forEach((button) => {
      button.disabled = pending;
    });

    el.growthToggle.textContent = growth.paused ? 'Возобновить рост' : 'Стоп роста';
    el.growthToggle.classList.toggle('paused', growth.paused === true);

    el.growthStatus.className = 'growth-status';
    if (growth.action.state === 'error') {
      el.growthStatus.textContent = growth.action.message || 'Ошибка';
      el.growthStatus.classList.add('error');
    } else if (growth.action.state === 'done') {
      el.growthStatus.textContent = growth.action.message || 'Готово';
    } else if (growth.paused) {
      el.growthStatus.textContent = 'Рост остановлен';
    } else if (growth.enabled) {
      el.growthStatus.textContent = `Остановка на ${growth.target}%`;
    } else {
      el.growthStatus.textContent = '';
    }
  }

  function scheduleGrowthTarget(value, immediate) {
    growthTarget = clampGrowth(value);
    growthLocalUntil = Date.now() + 2200;
    renderGrowth();
    if (growthDebounce) {
      clearTimeout(growthDebounce);
      growthDebounce = 0;
    }
    const fire = () => {
      growthDebounce = 0;
      sendCommand('set_growth_stop', { value: growthTarget });
    };
    if (immediate) {
      fire();
      return;
    }
    growthDebounce = setTimeout(fire, 450);
  }

  function onGrowthSlider() {
    scheduleGrowthTarget(el.growthSlider.value, false);
  }

  function onGrowthInput() {
    const value = clampGrowth(el.growthInput.value);
    el.growthInput.value = String(value);
    scheduleGrowthTarget(value, false);
  }

  function onGrowthPreset(event) {
    const value = Number(event.currentTarget.dataset.preset);
    scheduleGrowthTarget(value, true);
  }

  function onGrowth88() {
    scheduleGrowthTarget(88, true);
  }

  function onGrowthPause() {
    const growth = growthData();
    sendCommand('growth_pause', { on: growth.paused !== true });
  }

  function switchTab(tab) {
    if (!['slots', 'map', 'general'].includes(tab)) return;
    const changed = tab !== activeTab;
    activeTab = tab;
    tabIntentUntil = Date.now() + 1800;
    if (tab === 'slots') {
      if (changed && state.parked_mode !== true) sendCommand('set_parked_mode', { value: true });
    } else if (state.parked_mode === true) {
      sendCommand('set_parked_mode', { value: false });
    }
    fillInfoCard();
    renderMapOnly();
    renderParking();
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
    const slotsTab = activeTab === 'slots';
    el.saveBtn.hidden = !slotsTab;
    el.saveBtn.disabled = !available;
    el.saveBtn.textContent = 'Сохранить динозавра';
    if (!slotsTab) {
      el.parking.hidden = true;
      return;
    }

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

  // Smooth (100 ms) teleport TTL animation. The ally card has no auto-revert
  // timer: it stays until the user clicks «Вы»/self, closes the big map or
  // selects another ally.
  function smoothTick() {
    if (!state.big_map || !panelSelected) return;
    const now = Date.now();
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
    const marker = activeMarkers()[Number(node.dataset.index)];
    if (!marker) return;
    if (marker.self) {
      revertToSelf({ sendClear: true });
      return;
    }
    if (marker.parked) {
      if (marker.id) selectParked(marker.id);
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
    activeMarkers().forEach((marker) => {
      if (marker.self || (!marker.steamId && !marker.parked)) return;
      const pos = markerScreenPos(marker, view);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
      if (pos.x < -10 || pos.y < -10 || pos.x > view.size + 10 || pos.y > view.size + 10) return;
      allies.push({ marker, x: pos.x, y: pos.y });
    });
    // Cluster radius follows the label scale so labels that grow with
    // appearance.scale still cluster at the same on-screen distance.
    const threshold = 82 * uiScale();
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
      uiScale().toFixed(3),
      state.parked_mode === true ? parkedSelectedId : '',
      activeMarkers().map((marker) => `${marker.self ? 's' : (marker.parked ? 'p' : 'a')}:`
        + `${marker.steamId || ''}:${marker.id || ''}:${marker.name}:${marker.dino}:${marker.grow}:`
        + `${marker.rebirths || 0}:${marker.fx}:${marker.fy}`).join('|')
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
      const parked = group.items[0].marker.parked === true;
      const parkedChosen = parked && Boolean(parkedSelectedId)
        && group.items.some((item) => String(item.marker.id) === String(parkedSelectedId));
      node.className = 'mlabel' + (multi ? ' multi' : '') + (parked ? ' parked' : '')
        + (parkedChosen ? ' selected' : '');
      node.dataset.steamId = group.items[0].marker.steamId || '';
      node.dataset.parkedId = parked ? (group.items[0].marker.id || '') : '';
      if (multi) {
        node.innerHTML = group.items.slice(0, 6).map((item) => (
          `<div class="ml-row${parked && String(item.marker.id) === String(parkedSelectedId) ? ' selected' : ''}" data-steam-id="${escapeHtml(item.marker.steamId || '')}"`
          + ` data-parked-id="${escapeHtml(item.marker.parked ? (item.marker.id || '') : '')}">`
          + `<div class="ml-name">${escapeHtml(item.marker.parked ? (item.marker.dino || '—') : (item.marker.name || '—'))}</div>`
          + `<div class="ml-dino">${escapeHtml(item.marker.parked
            ? `${item.marker.grow === null || item.marker.grow === undefined ? '—' : item.marker.grow + '%'}`
              + `${item.marker.rebirths ? ' · перерождений: ' + item.marker.rebirths : ''}`
            : (item.marker.dino || ''))}</div></div>`
        )).join('');
        node.addEventListener('click', (event) => {
          event.stopPropagation();
          const row = event.target.closest ? event.target.closest('.ml-row') : null;
          if (parked) {
            const parkedId = (row && row.dataset.parkedId) || node.dataset.parkedId;
            if (parkedId) selectParked(parkedId);
            return;
          }
          const steamId = (row && row.dataset.steamId) || node.dataset.steamId;
          if (steamId) selectAlly(steamId);
        });
      } else {
        const marker = group.items[0].marker;
        node.innerHTML = parked
          ? `<div class="ml-name">${escapeHtml(marker.dino || '—')}</div>`
            + `<div class="ml-dino">${marker.grow === null || marker.grow === undefined ? '—' : marker.grow + '%'}`
            + `${marker.rebirths ? ' · перерождений: ' + marker.rebirths : ''}</div>`
          : `<div class="ml-name">${escapeHtml(marker.name || '—')}</div>`
            + `<div class="ml-dino">${escapeHtml(marker.dino || '')}</div>`;
        node.addEventListener('click', (event) => {
          event.stopPropagation();
          if (parked) {
            if (marker.id) selectParked(marker.id);
          } else if (marker.steamId) selectAlly(marker.steamId);
        });
      }
      node.addEventListener('mousedown', (event) => event.stopPropagation());
      el.labels.appendChild(node);
      const minY = Math.min(...group.items.map((item) => item.y));
      placeLabel(node, group.cx, minY - 8 * uiScale(), placed, size);
    }
  }

  function placeLabel(node, x, y, placed, size) {
    const ui = uiScale();
    const width = node.offsetWidth || 120;
    const height = node.offsetHeight || 30;
    const half = Math.min(width / 2, size / 2 - 4);
    let left = clamp(x, half + 4, Math.max(half + 4, size - half - 4));
    let top = y;
    let below = false;
    if (top - height < 4) {
      below = true;
      top = y + 16 * ui;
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
      const shift = hit.top - rect.bottom - 4 * ui;
      top += shift;
      rect.top = below ? top : top - height;
      rect.bottom = below ? top + height : top;
      if (rect.top < 2) {
        below = true;
        top = y + 16 * ui + attempt * (height + 4 * ui);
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
    // Bottom stats strip is hidden in the big map (stats live in the left card),
    // so the square map can use the whole centre column.
    const size = Math.max(120, Math.min(availableW, availableH));
    if (Math.abs(size - lastBigSize) > 0.5) {
      lastBigSize = size;
      el.view.style.width = size + 'px';
      el.view.style.height = size + 'px';
      el.slot.style.width = size + 'px';
      renderMapOnly();
      // The square just changed: re-measure the hint against the new plate.
      scheduleHintMeasure();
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
    if (big) hideTooltip();
    applyHotkeyLabels();
    el.followBtn.classList.toggle('on', state.follow === true);
    el.followBtn.setAttribute('aria-pressed', state.follow === true ? 'true' : 'false');
    if (!big) {
      if (panelSelected) revertToSelf({ sendClear: false });
      panelHiddenFor = null;
      closeParkingModal();
      parkingOptimisticUntil = 0;
    }
    // Layout the big-map square BEFORE the hint measurement scheduled by
    // fillInfoCard()/syncHint(), so the first setHintSize is already correct.
    scheduleBigLayout();
    fillInfoCard();
  }
  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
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
    // In the big map the stats slot is hidden; never report its (0 px) height
    // as the normal map's caption/panel area (that would corrupt overlay_geom).
    if (state.big_map) return;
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

  /* ---------------------------------------------------------------- hint */
  // Small pill over the map. It lives inside `.map-view` (the square map
  // plate), so fx/fy are fractions of the square map area — exactly the math
  // main uses for the editor bounds (mapGeom.x + fx*size, mapGeom.y + fy*size).
  // Shown: big map normal allies mode with hint.enabled; OR whenever the GUI
  // editor previews it (even on the normal minimap / parked / map disabled).
  let hintFrame = 0;
  let hintSentKey = '';

  function hintShouldShow() {
    const hint = state.hint;
    if (hint.editor_preview) return true;
    if (state.big_map !== true) return false;
    if (hint.enabled !== true) return false;
    if (state.parked_mode === true) return false;
    return activeTab === 'map';
  }

  function syncHint() {
    const node = el.mapHint;
    if (!node) return;
    const hint = state.hint;
    node.hidden = !hintShouldShow();
    node.style.setProperty('--hint-fx', String(hint.fx));
    node.style.setProperty('--hint-fy', String(hint.fy));
    node.style.setProperty('--hint-scale', String(hint.scale / 100));
    // Hint opacity is applied only to the hint pill (CSS opacity); the map
    // window's own opacity is owned by main (window.setOpacity).
    node.style.setProperty('--hint-opacity', String(hint.opacity / 100));
    node.style.setProperty('--hint-accent', hint.color);
    node.style.setProperty('--hint-border', hexToRgba(hint.color, 0.62));
    node.style.setProperty('--hint-glow', hexToRgba(hint.color, 0.32));
    node.style.setProperty('--hint-text', softColor(hint.color));
    // Hint dim is independent from the map's own dim so an enabled hint stays
    // bright over a disabled map preview (and vice versa).
    node.classList.toggle('editor-disabled', hint.editor_disabled === true);
    node.classList.toggle('editor-preview', hint.editor_preview === true);
    scheduleHintMeasure();
  }

  function scheduleHintMeasure() {
    if (hintFrame) return;
    hintFrame = requestAnimationFrame(() => {
      hintFrame = 0;
      measureHint();
    });
  }

  function measureHint() {
    const node = el.mapHint;
    if (!node || node.hidden) return;
    // Before the big-map square gets its inline size the hint's max-width is
    // meaningless (would report a bogus tiny width to main): wait for layout.
    if (el.view.clientWidth <= 0 || el.view.clientHeight <= 0) return;
    const rect = node.getBoundingClientRect();
    const width = Math.ceil(rect.width);
    const height = Math.ceil(rect.height);
    if (!(width > 0 && height > 0)) return;
    const key = width + 'x' + height;
    // Outside the editor only report changes; in editor preview refresh every
    // layout pass so the editor bounds are never stale.
    if (key === hintSentKey && state.hint.editor_preview !== true) return;
    hintSentKey = key;
    if (api && typeof api.setHintSize === 'function') {
      try {
        api.setHintSize(width, height);
      } catch (err) {
        /* optional bridge: older preloads have no setHintSize */
      }
    }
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
    root.classList.toggle('numbers', state.style === 'numbers');
    root.classList.toggle('caption-mode', state.position !== 'panel');
    root.classList.toggle('panel-mode', state.position === 'panel');
    root.classList.toggle('view-mode', state.edit === true);
    root.classList.toggle('big-map', state.big_map === true);
    // Per-element appearance: --ui-scale drives markers/labels/stats/hint
    // sizes (menu chrome in big_map keeps its designed layout/theme).
    // Opacity is owned by main (window.setOpacity) and not applied here.
    const ui = uiScale();
    root.style.setProperty('--ui-scale', String(ui));
    const accent = state.appearance.color || '#a855f7';
    root.style.setProperty('--map-accent', accent);
    root.style.setProperty('--map-accent-hi', softColor(accent));
    root.style.setProperty('--map-accent-border', hexToRgba(accent, 0.58));
    root.style.setProperty('--map-accent-border-hi', hexToRgba(softColor(accent), 0.9));
    root.style.setProperty('--map-accent-glow', hexToRgba(accent, 0.28));
    root.style.setProperty('--map-accent-faint', hexToRgba(accent, 0.24));
    // Disabled map preview: CSS-only dim on the map content (never the menu
    // chrome and never the hint — the hint carries its own dim class).
    document.body.classList.toggle('editor-disabled', state.appearance.editor_disabled === true);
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
    if (!tabInitialized) {
      activeTab = state.parked_mode ? 'slots' : 'map';
      tabInitialized = true;
    } else if (Date.now() > tabIntentUntil) {
      if (state.parked_mode && activeTab === 'map') activeTab = 'slots';
      else if (!state.parked_mode && activeTab === 'slots') activeTab = 'map';
    }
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
  bindParkedScrollbar();
  el.markers.addEventListener('click', onMarkerClick);
  el.followBtn.addEventListener('click', () => sendCommand('toggle_follow', {}));
  el.zoomOutBtn.addEventListener('click', () => sendCommand('zoom_out', {}));
  el.zoomInBtn.addEventListener('click', () => sendCommand('zoom_in', {}));
  el.infoTeleport.addEventListener('click', onTeleportClick);
  el.exitBtn.addEventListener('click', () => sendCommand('close_big_map', {}));
  el.tabs.forEach((button) => {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
  });
  el.growthSlider.addEventListener('input', onGrowthSlider);
  el.growthInput.addEventListener('input', onGrowthInput);
  document.querySelectorAll('.growth-preset').forEach((button) => {
    button.addEventListener('click', onGrowthPreset);
  });
  el.growth88.addEventListener('click', onGrowth88);
  el.growthToggle.addEventListener('click', onGrowthPause);
  el.toggleParked.addEventListener('click', () => {
    closeLoadModal();
    sendCommand('set_parked_mode', { value: state.parked_mode !== true });
  });
  el.parkedRefresh.addEventListener('click', () => {
    // Manual refresh: immediate visual feedback, then the backend re-fetches
    // the inventory (even if a silent 30s poll is in flight).
    parkedRefreshPendingUntil = Date.now() + 1200;
    sendCommand('refresh_parked', {});
    renderParkedBlock();
    setTimeout(() => {
      if (parkedRefreshPendingUntil && Date.now() >= parkedRefreshPendingUntil) {
        parkedRefreshPendingUntil = 0;
        renderParkedBlock();
      }
    }, 1250);
  });
  el.parkedLoad.addEventListener('click', openLoadModal);
  el.lmCancel.addEventListener('click', closeLoadModal);
  el.lmConfirm.addEventListener('click', confirmLoadParked);
  el.loadModal.addEventListener('click', (event) => {
    if (event.target === el.loadModal) closeLoadModal();
  });
  el.saveBtn.addEventListener('click', openParkingModal);
  el.pmCancel.addEventListener('click', closeParkingModal);
  el.pmConfirm.addEventListener('click', confirmParking);
  el.parkingCancel.addEventListener('click', cancelParkingRun);
  el.parkingRepeat.addEventListener('click', openParkingModal);
  el.modal.addEventListener('click', (event) => {
    if (event.target === el.modal) closeParkingModal();
  });
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!el.loadModal.hidden) {
        event.preventDefault();
        closeLoadModal();
      } else if (!el.modal.hidden) {
        event.preventDefault();
        closeParkingModal();
      }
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
    scheduleHintMeasure();
  }).observe(el.view);
  new ResizeObserver(() => {
    scheduleExtraMeasure();
    scheduleBigLayout();
  }).observe(el.slot);
  new ResizeObserver(() => scheduleBigLayout()).observe(el.center);
  if (el.mapHint) new ResizeObserver(() => scheduleHintMeasure()).observe(el.mapHint);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => scheduleHintMeasure()).catch(() => {});
  }
  // Smooth client-side timer animation (card revert + teleport request TTL).
  setInterval(() => {
    if (state.big_map) smoothTick();
  }, 100);
  new ResizeObserver(() => scheduleExtraMeasure()).observe(el.slot);

  render();

  // Small debug surface for the beta harness.
  window.__genomaMap = {
    get state() {
      return state;
    },
    get panel() {
      return panelSelected;
    },
    get hiddenFor() {
      return panelHiddenFor;
    }
  };
})();
