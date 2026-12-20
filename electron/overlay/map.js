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

  // Smooth-motion layer. Backend state arrives ~1.2–1.5 s apart, so positions
  // are animated locally (60 fps) from the last two samples: velocity is
  // derived from receipt timestamps, extrapolated for a bounded horizon and
  // the displayed dot eases towards the prediction. Big jumps (teleport) snap.
  const ANIM_TAU = 0.07;           // display easing time constant, seconds
  const ANIM_EXTRAP_MAX = 1.6;     // max prediction horizon after a sample, s
  const ANIM_STALE_TAU = 0.35;     // velocity decay once samples stop, s
  const ANIM_MAX_VEL = 0.3;        // clamp: map fractions / second
  const ANIM_SNAP_DIST = 0.18;     // per-sample jump treated as teleport -> snap
  const ANIM_SNAP_GAP_MS = 6000;   // long silence -> snap to the fresh sample
  const FOLLOW_VIEW_TAU = 0.09;    // follow-camera easing time constant, s

  // Heat-map blob palette by weight: blue -> cyan -> green -> yellow -> orange -> red.
  const HEAT_RES = 1536;
  const HEAT_STOPS = [
    [0.0, [30, 72, 255]],     // deep blue
    [0.10, [22, 142, 255]],   // blue -> azure
    [0.20, [26, 206, 244]],   // cyan
    [0.30, [48, 224, 136]],   // green
    [0.40, [178, 226, 94]],   // yellow-green
    [0.48, [246, 220, 70]],   // yellow
    [0.56, [255, 150, 54]],   // orange
    [0.68, [255, 72, 54]],    // red-orange
    [1.0, [255, 40, 56]]      // red
  ];
  // Heat brightness: 100% reproduces the original look exactly; the slider
  // lets the blobs go dimmer (50%) or noticeably brighter (up to 300%).
  const HEAT_BRIGHT_MIN = 50;
  const HEAT_BRIGHT_MAX = 300;
  const HEAT_BRIGHT_DEFAULT = 100;
  const HEAT_BRIGHT_KEY = 'genoma.heatBrightness';
  // Menu-side display preferences (persisted in localStorage like brightness).
  const UI_PREF_KEYS = {
    heatMinimap: 'genoma.heatMinimap',
    heatBrightnessMinimap: 'genoma.heatBrightnessMinimap',
    allyIconSize: 'genoma.allyIconSize',
    allyLabelSize: 'genoma.allyLabelSize',
    minimapIconSize: 'genoma.minimapIconSize',
    minimapLabels: 'genoma.minimapLabels',
    minimapLabelSize: 'genoma.minimapLabelSize'
  };
  const UI_PREF_DEFAULTS = {
    heatMinimap: false,
    heatBrightnessMinimap: 100,
    allyIconSize: 100,
    allyLabelSize: 100,
    minimapIconSize: 100,
    minimapLabels: false,
    minimapLabelSize: 100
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
    heatmap: document.getElementById('heatmap'),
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
    accountBlock: document.getElementById('account-block'),
    marketBlock: document.getElementById('market-block'),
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
    allyWrite: document.getElementById('ally-write'),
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
    heatLegend: document.getElementById('heat-legend'),
    heatBrightness: document.getElementById('heat-brightness'),
    heatBrightnessValue: document.getElementById('heat-brightness-value'),
    tabs: Array.from(document.querySelectorAll('.big-tab')),
    growthBlock: document.getElementById('growth-block'),
    growthCurrent: document.getElementById('growth-current'),
    growthState: document.getElementById('growth-state'),
    growthSlider: document.getElementById('growth-slider'),
    growthInput: document.getElementById('growth-input'),
    growthTargetLabel: document.getElementById('growth-target-label'),
    growthNowLabel: document.getElementById('growth-now-label'),
    growthPlanLabel: document.getElementById('growth-plan-label'),
    growthPlanConfirm: document.getElementById('growth-plan-confirm'),
    growthPlanClear: document.getElementById('growth-plan-clear'),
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
    toggleHeatmap: document.getElementById('toggle-heatmap'),
    heatSub: document.getElementById('heat-sub'),
    heatMinimap: document.getElementById('heat-minimap'),
    heatBrMenu: document.getElementById('heat-br-menu'),
    heatBrMenuVal: document.getElementById('heat-br-menu-val'),
    heatBrMini: document.getElementById('heat-br-mini'),
    heatBrMiniVal: document.getElementById('heat-br-mini-val'),
    allySettings: document.getElementById('ally-settings'),
    allyIconSize: document.getElementById('ally-icon-size'),
    allyIconSizeVal: document.getElementById('ally-icon-size-val'),
    allyLabelSize: document.getElementById('ally-label-size'),
    allyLabelSizeVal: document.getElementById('ally-label-size-val'),
    miniIconSize: document.getElementById('mini-icon-size'),
    miniIconSizeVal: document.getElementById('mini-icon-size-val'),
    miniLabelsToggle: document.getElementById('mini-labels-toggle'),
    miniLabelSizeRow: document.getElementById('mini-label-size-row'),
    miniLabelSize: document.getElementById('mini-label-size'),
    miniLabelSizeVal: document.getElementById('mini-label-size-val'),
    notifyDuration: document.getElementById('notify-duration'),
    notifyDurationVal: document.getElementById('notify-duration-val'),
    zoomOutBtn: document.getElementById('set-zoom-out'),
    zoomInBtn: document.getElementById('set-zoom-in'),
    followKey: document.getElementById('set-follow-key'),
    zoomOutKey: document.getElementById('set-zoom-out-key'),
    zoomInKey: document.getElementById('set-zoom-in-key'),
    closeKey: document.getElementById('set-close-key')
  };

  const growthPresets = Array.from(document.querySelectorAll('.growth-preset'));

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
  let parkingOptimisticUntil = 0; // show "Подготовка…" right after save_dino
  let parkingLocalHide = false; // done banner auto-hidden after ~5 s
  let parkingHideTimer = null;
  let teleportDeadline = 0; // smooth "запрос отправлен" TTL countdown
  let parkedSelectedId = ''; // selected saved-dino slot in parked mode
  let loadModalItem = null; // parked item awaiting load confirmation
  let activeTab = 'map'; // 'slots' | 'map' | 'account' | 'market' | 'general'
  let tabInitialized = false;
  let tabIntentUntil = 0;
  let growthTarget = 99;
  let growthDraftDirty = false;
  let growthEditing = false;
  let growthLocalUntil = 0;
  let parkedRefreshPendingUntil = 0; // optimistic "Обновление…" after click

  // Smooth-motion layer: animated positions (map fractions) by stable key.
  const anims = new Map();
  // View actually painted; state.left/top/zoom stays the backend/manual target.
  const liveView = { left: 0, top: 0, zoom: 1 };
  let animFrame = 0;
  let animLastTs = 0;
  let tooltipFor = null;
  let manualViewUntil = 0; // ignore follow-chase briefly after a user pan/zoom

  // DOM-diff caches: unchanged content is never re-written / re-created.
  let lastRootKey = '';
  let lastHotkeyKey = '';
  let lastFollowShown = null;
  let lastVitalsKey = '';
  let lastInfoImageKey = '';
  let lastAllyImageKey = '';
  let lastParkedImageKey = '';
  let lastInfoChrome = '';
  let lastOwnKey = '';
  let lastAllyKey = '';
  let lastHintKey = '';
  let lastParkingKey = '';
  let lastGrowthKey = '';
  let lastParkedChromeKey = '';
  let lastParkedDetailsKey = '';
  let parkedActiveId = null;
  let parkedDetailsShown = null;
  let parkedCloseGuard = false;
  // Labels: nodes are rebuilt only when cluster membership/text changes.
  let labelRecords = [];
  const labelRecordMap = new Map();
  let labelRebuildCount = 0;
  // Heat map: cached bitmap key + visibility + optimistic toggle.
  let heatKey = '';
  let heatShown = false;
  let heatPending = null;
  let lastHeatButtonKey = '';
  let lastUiSettingsKey = '';
  let imgStyleKey = '';
  let imgSizeKey = '';
  let heatRawCanvas = null;
  let heatBrightness = loadHeatBrightness();
  let uiPrefs = loadUiPrefs();

  // Account / market feature modules (account-ui.js, market-ui.js). Created
  // at boot once the DOM refs above exist; `switchTab`/`apply` drive them.
  let accountUI = null;
  let marketUI = null;
  const featureState = { account: false, market: false };

  // Notification duration slider: local draft while dragging + debounce.
  let notifyDraft = null;
  let notifyDraftUntil = 0;
  let notifyDebounce = 0;
  let lastNotifyKey = '';

  // TASK-59: while a text field inside the menu has focus we tell the backend
  // `set_typing {value:true}` so global hotkeys (M/Y/F8/F9/F12/±/F1…) are
  // suppressed and typing can never close the menu. Sends are deduplicated.
  let typingActive = false;
  let typingSends = 0;
  let ensureFocusSends = 0;

  // view-mode interaction state
  const pan = {
    active: false, startX: 0, startY: 0, left: 0, top: 0, zoom: 1,
    pendingX: null, pendingY: null
  };
  let panFrame = 0;
  let viewRenderFrame = 0;
  let wheelSendTimer = 0;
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

  function formatPrice(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n);
    const sign = rounded < 0 ? '-' : '';
    return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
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
    // Heat map payload (always validated here even if main/backend change shape):
    // {enabled, available, loading, error, cells:[[fx, fy, w], ...]}.
    const rawHeat = source.heatmap && typeof source.heatmap === 'object' ? source.heatmap : {};
    const heatCells = [];
    if (Array.isArray(rawHeat.cells)) {
      for (const cell of rawHeat.cells) {
        if (!Array.isArray(cell) || cell.length < 3) continue;
        const fx = Number(cell[0]);
        const fy = Number(cell[1]);
        const weight = Number(cell[2]);
        if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(weight)) continue;
        if (fx < 0 || fx > 1 || fy < 0 || fy > 1) continue;
        heatCells.push([fx, fy, clamp(weight, 0, 1)]);
        if (heatCells.length >= 1000) break;
      }
    }
    const heatmap = {
      enabled: rawHeat.enabled === true,
      available: rawHeat.available === true,
      loading: rawHeat.loading === true,
      error: typeof rawHeat.error === 'string' ? rawHeat.error : '',
      cells: heatCells
    };
    // Two independent camera views live in the same payload:
    //   left/top/zoom/follow             — the minimap view;
    //   menu_left/menu_top/menu_zoom/menu_follow — the big menu view.
    // `state.left/top/zoom/follow` always mirrors the view that is active
    // right now (menu while the big map is open, minimap otherwise); the
    // `mini` and `menu_view` buckets keep the raw pair for local echo merging.
    // Legacy payloads without menu_* fall back to the minimap view for both.
    const miniFollow = source.follow === true || source.follow === 1;
    const miniView = {
      left: clamp(Number(source.left) || 0, 0, 1),
      top: clamp(Number(source.top) || 0, 0, 1),
      zoom: clamp(Number(source.zoom) || 1, ZOOM_MIN, ZOOM_MAX),
      follow: miniFollow
    };
    const menuNumber = (value, fallback, lo, hi) => {
      if (value === undefined || value === null || value === '') return fallback;
      const n = Number(value);
      return Number.isFinite(n) ? clamp(n, lo, hi) : fallback;
    };
    const menuView = {
      left: menuNumber(source.menu_left, miniView.left, 0, 1),
      top: menuNumber(source.menu_top, miniView.top, 0, 1),
      zoom: menuNumber(source.menu_zoom, miniView.zoom, ZOOM_MIN, ZOOM_MAX),
      follow: source.menu_follow === undefined || source.menu_follow === null
        ? miniFollow
        : (source.menu_follow === true || source.menu_follow === 1)
    };
    const bigMap = source.big_map === true;
    const activeView = bigMap ? menuView : miniView;
    const account = normalizeAccountClient(source.account, source);
    const notifications = normalizeNotificationsClient(source.notifications);
    const market = normalizeMarketSummaryClient(source.market);
    return {
      visible: source.visible !== false,
      base_url: typeof source.base_url === 'string' && source.base_url
        ? source.base_url.replace(/\/+$/, '')
        : 'https://www.genoma-evrima.ru',
      size: Math.max(1, Number(source.size) || 360),
      caption: Math.max(0, Number(source.caption) || 0),
      panel_height: Math.max(0, Number(source.panel_height) || 0),
      map_src: typeof source.map_src === 'string' ? source.map_src : '',
      left: activeView.left,
      top: activeView.top,
      zoom: activeView.zoom,
      mini: miniView,
      menu_view: menuView,
      edit: source.edit === true,
      big_map: bigMap,
      stats,
      show_stats: source.show_stats !== false,
      position: source.position === 'panel' ? 'panel' : 'caption',
      style: source.style === 'numbers' ? 'numbers' : 'bars',
      stats_color: normalizePanelColor(source.stats_color) || '#a855f7',
      editor_preview: editorPreview,
      appearance,
      hint,
      follow: activeView.follow,
      hotkeys: {
        follow: typeof hotkeys.follow === 'string' && hotkeys.follow ? hotkeys.follow : 'F1',
      zoom_out: typeof hotkeys.zoom_out === 'string' && hotkeys.zoom_out ? hotkeys.zoom_out : '-',
      zoom_in: typeof hotkeys.zoom_in === 'string' && hotkeys.zoom_in ? hotkeys.zoom_in : '+',
        big_map: typeof hotkeys.big_map === 'string' && hotkeys.big_map ? hotkeys.big_map : 'M'
      },
      selected: normalizeSelected(source.selected),
      self: normalizeSelfClient(source.self),
      heatmap,
      parking: normalizeParkingClient(source.parking),
      parked_mode: source.parked_mode === true,
      parked: normalizeParkedClient(source.parked),
      parked_markers: normalizeParkedMarkersClient(source.parked_markers),
      growth_stop: normalizeGrowthStopClient(source.growth_stop),
      account,
      notifications,
      market,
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
    const actionStates = ['idle', 'loading', 'applying', 'done', 'error'];
    const target = Number(source.target);
    const currentRaw = source.current;
    const current = currentRaw === null || currentRaw === undefined || currentRaw === ''
      ? NaN : Number(currentRaw);
    return {
      target: Number.isFinite(target) && target >= 1 ? Math.max(1, Math.min(100, Math.round(target))) : 99,
      enabled: source.enabled === true,
      current: Number.isFinite(current) ? Math.max(0, Math.min(100, Math.round(current))) : null,
      paused: source.paused === true,
      pending: source.pending === true,
      manualPause: source.manual_pause === true,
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

  /* --------------------------------------------- account / notifications */

  function textOf(value) {
    return typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value));
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // Timestamps arrive either as epoch ms (combat/notifications) or seconds
  // (older chat payloads); normalise everything to ms for the renderer.
  function msOf(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e11) return n;
    if (n >= 1e8) return n * 1000;
    return n;
  }

  function normalizePersonClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      steamId: textOf(src.steamId),
      personaName: textOf(src.personaName || src.name || src.nickname) || 'Игрок',
      avatar: textOf(src.avatar || src.avatarSteam || ''),
      nickColor: normalizePanelColor(src.nickColor),
      dmMode: textOf(src.dmMode)
    };
  }

  function normalizeChatSummaryClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const lastRaw = src.last && typeof src.last === 'object' ? src.last : null;
    return {
      id: src.id !== undefined && src.id !== null ? src.id : '',
      status: textOf(src.status),
      incoming: src.incoming === true,
      person: normalizePersonClient(src.person),
      last: lastRaw ? {
        text: textOf(lastRaw.text),
        fromMe: lastRaw.fromMe === true,
        at: msOf(lastRaw.at),
        image: textOf(lastRaw.image)
      } : null,
      unread: Math.max(0, Math.round(Number(src.unread) || 0)),
      lastAt: msOf(src.lastAt)
    };
  }

  function normalizeChatMessageClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      id: src.id !== undefined && src.id !== null ? src.id : '',
      text: textOf(src.text),
      fromMe: src.fromMe === true,
      at: msOf(src.at),
      image: textOf(src.image)
    };
  }

  function normalizeCombatSideClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      steamId: textOf(src.steamId),
      name: textOf(src.name),
      dino: textOf(src.dino),
      growth: numberOrNull(src.growth),
      level: numberOrNull(src.level),
      hidden: src.hidden === true
    };
  }

  function normalizeSkinsClient(raw) {
    const hasRaw = raw !== undefined && raw !== null;
    const list = Array.isArray(raw) ? raw
      : (raw && typeof raw === 'object'
        ? (Array.isArray(raw.items) ? raw.items : (Array.isArray(raw.skins) ? raw.skins : (Array.isArray(raw.list) ? raw.list : [])))
        : []);
    const items = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const id = textOf(entry.id);
      if (!id) continue;
      const swatchRaw = Array.isArray(entry.swatch) ? entry.swatch : (Array.isArray(entry.colors) ? entry.colors : []);
      const swatch = swatchRaw
        .filter((c) => typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c.trim()))
        .map((c) => c.trim());
      items.push({
        id,
        name: textOf(entry.name) || id,
        rarity: textOf(entry.rarity).toLowerCase(),
        swatch,
        from: textOf(entry.from || entry.source || ''),
        source: textOf(entry.source || ''),
        usesLeft: numberOrNull(entry.usesLeft),
        usesTotal: numberOrNull(entry.usesTotal),
        dino: textOf(entry.dino || '')
      });
    }
    const meta = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
      items,
      loading: !hasRaw || meta.loading === true,
      error: textOf(meta.error)
    };
  }

  function normalizeAccountClient(raw, source) {
    const present = Boolean(raw && typeof raw === 'object');
    const src = present ? raw : {};
    const root = source && typeof source === 'object' ? source : {};
    const rawProfile = src.profile && typeof src.profile === 'object' ? src.profile : null;
    let profileError = textOf(src.profile_error || src.profileError || '');
    let profile = null;
    if (rawProfile && !profileError) {
      if (rawProfile.error) {
        profileError = textOf(rawProfile.error);
      } else {
        const kills = numberOrNull(rawProfile.kills);
        const deaths = numberOrNull(rawProfile.deaths);
        let kd = numberOrNull(rawProfile.kd);
        if (kd === null && kills !== null && deaths !== null) kd = deaths > 0 ? kills / deaths : kills;
        profile = {
          steamId: textOf(rawProfile.steamId),
          personaName: textOf(rawProfile.personaName || rawProfile.name || rawProfile.nickname) || 'Игрок',
          avatar: textOf(rawProfile.avatar || rawProfile.avatarSteam || rawProfile.avatarCustom || ''),
          nickColor: normalizePanelColor(rawProfile.nickColor),
          kills,
          deaths,
          kd,
          playtimeSeconds: numberOrNull(rawProfile.playtimeSeconds),
          claws: numberOrNull(rawProfile.claws)
        };
      }
    }
    // `account.error` is the last refresh error; a cached profile may still be
    // valid (e.g. only the combat request failed), so only surface it as the
    // profile error when there is no profile to show.
    if (!profileError && src.error && !profile) profileError = textOf(src.error);

    const rawCombat = src.combat && typeof src.combat === 'object' ? src.combat : null;
    const rawCombatItems = rawCombat && Array.isArray(rawCombat.items) ? rawCombat.items : [];
    const combatItems = [];
    for (const entry of rawCombatItems) {
      if (!entry || typeof entry !== 'object') continue;
      combatItems.push({
        id: entry.id !== undefined && entry.id !== null ? entry.id : '',
        ts: msOf(entry.ts),
        type: entry.type === 'death' ? 'death' : 'kill',
        killer: normalizeCombatSideClient(entry.killer),
        victim: normalizeCombatSideClient(entry.victim)
      });
    }
    const rawTotals = rawCombat && rawCombat.totals && typeof rawCombat.totals === 'object' ? rawCombat.totals : {};
    const combat = {
      present: Boolean(rawCombat),
      loading: Boolean(rawCombat && rawCombat.loading === true),
      error: rawCombat ? textOf(rawCombat.error) : '',
      items: combatItems,
      totals: { kills: numberOrNull(rawTotals.kills), deaths: numberOrNull(rawTotals.deaths) },
      more: Boolean(rawCombat && rawCombat.more === true)
    };

    const rawSkins = src.skins;
    const skins = normalizeSkinsClient(rawSkins);
    if (!present) skins.loading = true;
    // `account.loading` covers profile + combat + skins refresh; a flat skins
    // array has no loading flag of its own, so an empty list while loading
    // means «Загрузка скинов…», not «Нет доступных скинов».
    const accountLoading = src.loading === true || (!profile && !profileError);
    const accountError = textOf(src.error);
    let skinsError = skins.error;
    if (!skinsError && accountError && profile && !skins.items.length && !accountLoading) skinsError = accountError;

    let selected = '';
    const selRaw = src.selected_skin !== undefined ? src.selected_skin
      : (src.selectedSkin !== undefined ? src.selectedSkin
        : (root.selected_skin !== undefined ? root.selected_skin : null));
    if (selRaw && typeof selRaw === 'object') selected = textOf(selRaw.id || selRaw.skin || selRaw.name || '');
    else selected = textOf(selRaw);

    const rawChats = src.chats && typeof src.chats === 'object' ? src.chats : null;
    const rawChatItems = rawChats && Array.isArray(rawChats.items) ? rawChats.items
      : (rawChats && Array.isArray(rawChats.chats) ? rawChats.chats : []);
    const chats = {
      present: Boolean(rawChats),
      loading: rawChats ? rawChats.loading === true : true,
      error: rawChats ? textOf(rawChats.error) : '',
      items: rawChatItems.map(normalizeChatSummaryClient)
    };

    const rawChat = src.chat && typeof src.chat === 'object' ? src.chat : null;
    const rc = rawChat || {};
    const chat = {
      open: rc.open === true,
      id: rc.id !== undefined ? rc.id : null,
      person: rc.person && typeof rc.person === 'object' ? normalizePersonClient(rc.person) : null,
      status: textOf(rc.status),
      str: textOf(rc.str),
      incoming: rc.incoming === true,
      messages: Array.isArray(rc.messages)
        ? rc.messages.map(normalizeChatMessageClient).filter((m) => m.id !== '' || m.text !== '' || m.image !== '')
        : [],
      last: Number(rc.last) || 0,
      loading: rc.loading === true,
      error: textOf(rc.error),
      sending: rc.sending === true
    };

    return {
      present,
      loading: accountLoading,
      error: accountError,
      profileError,
      profile,
      combat,
      skins: skins.items,
      skinsLoading: skins.loading || (accountLoading && !skins.items.length),
      skinsError,
      selected_skin: selected,
      chats,
      chat
    };
  }

  function normalizeNotificationsClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawDuration = Number(src.duration);
    const duration = Number.isFinite(rawDuration) ? clamp(Math.round(rawDuration), 5, 120) : 30;
    const items = Array.isArray(src.items) ? src.items.map((item) => {
      const it = item && typeof item === 'object' ? item : {};
      const createdAt = msOf(it.createdAt);
      const ttlMs = Number.isFinite(Number(it.ttlMs)) && Number(it.ttlMs) > 0 ? Math.round(Number(it.ttlMs)) : duration * 1000;
      const expiresRaw = Number(it.expiresAt);
      return {
        id: textOf(it.id),
        type: textOf(it.type || 'chat'),
        title: textOf(it.title),
        text: textOf(it.text),
        steamId: textOf(it.steamId),
        avatar: textOf(it.avatar),
        createdAt,
        ttlMs,
        expiresAt: Number.isFinite(expiresRaw) && expiresRaw > 0 ? expiresRaw : createdAt + ttlMs
      };
    }) : [];
    return { duration, items };
  }

  function normalizeMarketSummaryClient(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const b = src.buying && typeof src.buying === 'object' ? src.buying : {};
    return {
      updatedAt: msOf(src.updatedAt),
      count: Math.max(0, Math.round(Number(src.count) || 0)),
      loading: src.loading === true,
      error: textOf(src.error),
      buying: {
        id: b.id !== undefined && b.id !== null && b.id !== '' ? b.id : null,
        state: ['buying', 'done', 'error'].includes(String(b.state)) ? String(b.state) : 'idle',
        message: textOf(b.message)
      }
    };
  }

  function viewOf(value) {
    return { left: value.left, top: value.top, zoom: value.zoom, menu: value.big_map === true };
  }

  function sameView(a, b) {
    return Boolean(a && b)
      && (a.menu === undefined || b.menu === undefined || a.menu === b.menu)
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
    const zoom = liveView.zoom;
    const span = 1 / zoom;
    const left = clamp(liveView.left, 0, Math.max(0, 1 - span));
    const top = clamp(liveView.top, 0, Math.max(0, 1 - span));
    const scaled = size * zoom;
    const key = scaled.toFixed(2) + '|' + left.toFixed(5) + '|' + top.toFixed(5);
    if (key !== imgStyleKey) {
      imgStyleKey = key;
      const dx = -left * scaled;
      const dy = -top * scaled;
      const sizeKey = scaled.toFixed(2);
      if (sizeKey !== imgSizeKey) {
        imgSizeKey = sizeKey;
        el.img.style.width = scaled + 'px';
        el.img.style.height = scaled + 'px';
        if (el.heatmap) {
          el.heatmap.style.width = scaled + 'px';
          el.heatmap.style.height = scaled + 'px';
        }
      }
      // translate3d keeps the map bitmap and heat layer on the compositor, so
      // dragging the view does not repaint them in software.
      el.img.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      // The heat-map canvas is a direct sibling of the map image and uses the
      // exact same geometry, so pan/zoom transforms it without any redraw.
      if (el.heatmap) {
        el.heatmap.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      }
    }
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

  /* ---------------------------------------------------------- smooth motion */

  function animAllowed() {
    return state.visible !== false && typeof document !== 'undefined' && !document.hidden;
  }

  // Stable identity for a marker across state ticks. It is also the DOM key,
  // so nodes survive updates and clicks/hover bindings are never lost.
  function markerKey(marker, index) {
    if (!marker) return 'x:' + (index || 0);
    if (marker.self) return 's:' + (marker.steamId || '');
    if (marker.market) {
      return 'm:' + (marker.id !== undefined && marker.id !== null && marker.id !== '' ? String(marker.id) : '#' + (index || 0));
    }
    if (marker.parked) {
      return 'p:' + (marker.id !== undefined && marker.id !== null && marker.id !== '' ? String(marker.id) : '#' + (index || 0));
    }
    if (marker.steamId) return 'a:' + marker.steamId;
    return 'a:n:' + (index || 0) + ':' + (marker.name || '') + '|' + (marker.dino || '');
  }

  function snapAnim(a, fx, fy, now) {
    a.x = fx;
    a.y = fy;
    a.sx = fx;
    a.sy = fy;
    a.st = now;
    a.vx = 0;
    a.vy = 0;
  }

  // Record a new backend sample for an animated marker.
  function pushAnimSample(a, fx, fy, now) {
    if (a.sx === fx && a.sy === fy) return; // exact repeat: keep horizon/velocity
    if (!animAllowed()) {
      snapAnim(a, fx, fy, now);
      return;
    }
    const dtMs = now - a.st;
    const dx = fx - a.sx;
    const dy = fy - a.sy;
    const dist = Math.hypot(dx, dy);
    if (dtMs < 25) {
      // Refinement inside the same tick: no reliable velocity; keep the old
      // one and restart prediction from the fresher sample.
      a.sx = fx;
      a.sy = fy;
      a.st = now;
      return;
    }
    if (dist > ANIM_SNAP_DIST || dtMs > ANIM_SNAP_GAP_MS) {
      // Teleport / long silence: snap the displayed dot, forget old velocity.
      snapAnim(a, fx, fy, now);
      return;
    }
    const dt = dtMs / 1000;
    let vx = dx / dt;
    let vy = dy / dt;
    const speed = Math.hypot(vx, vy);
    if (speed > ANIM_MAX_VEL) {
      vx = vx / speed * ANIM_MAX_VEL;
      vy = vy / speed * ANIM_MAX_VEL;
    }
    a.vx = vx;
    a.vy = vy;
    a.sx = fx;
    a.sy = fy;
    a.st = now;
  }

  // Called once per state payload with the receipt timestamp.
  function sampleMotion(now) {
    const seen = new Set();
    const add = (key, fx, fy) => {
      if (!Number.isFinite(fx) || !Number.isFinite(fy) || seen.has(key)) return;
      seen.add(key);
      let a = anims.get(key);
      if (!a) {
        a = { x: fx, y: fy, sx: fx, sy: fy, st: now, vx: 0, vy: 0, rendered: false };
        anims.set(key, a);
        return;
      }
      pushAnimSample(a, fx, fy, now);
    };
    state.markers.forEach((marker, index) => {
      add(markerKey(marker, index), Number(marker.fx), Number(marker.fy));
    });
    state.parked_markers.forEach((marker, index) => {
      add(markerKey({ parked: true, id: marker.id }, index), Number(marker.fx), Number(marker.fy));
    });
    for (const key of Array.from(anims.keys())) {
      if (!seen.has(key)) anims.delete(key);
    }
  }

  function predictedPosition(a, now) {
    const e = Math.max(0, (now - a.st) / 1000);
    let horizon;
    if (e <= ANIM_EXTRAP_MAX) {
      horizon = e;
    } else {
      // Stale: keep drifting with exponentially decaying velocity and come to
      // rest slightly ahead of the last known position (never backtrack).
      horizon = ANIM_EXTRAP_MAX + ANIM_STALE_TAU * (1 - Math.exp(-(e - ANIM_EXTRAP_MAX) / ANIM_STALE_TAU));
    }
    return {
      x: clamp(a.sx + a.vx * horizon, 0, 1),
      y: clamp(a.sy + a.vy * horizon, 0, 1),
      e
    };
  }

  // How much further the prediction can still travel (map fractions). Used to
  // decide when an extrapolating marker has come to rest so the rAF loop can
  // sleep instead of chasing an asymptotically creeping target forever.
  function animRemaining(a, pred) {
    const speed = Math.hypot(a.vx, a.vy);
    if (speed <= 0) return 0;
    if (pred.e < ANIM_EXTRAP_MAX) return speed * ((ANIM_EXTRAP_MAX - pred.e) + ANIM_STALE_TAU);
    return speed * ANIM_STALE_TAU * Math.exp(-(pred.e - ANIM_EXTRAP_MAX) / ANIM_STALE_TAU);
  }

  const ANIM_REST_DIST = 5e-5;      // sub-visible remainder (~0.1 px): snap & rest
  const ANIM_REST_TRAVEL = 4e-4;    // remaining predicted travel deemed invisible

  // Advance every animated position one frame towards its prediction.
  // Returns true while any displayed marker still needs frames.
  function stepAnimations(now, dt) {
    const k = 1 - Math.exp(-dt / ANIM_TAU);
    let needs = false;
    for (const a of anims.values()) {
      const pred = predictedPosition(a, now);
      const dx = pred.x - a.x;
      const dy = pred.y - a.y;
      const diff = Math.hypot(dx, dy);
      const tracking = animRemaining(a, pred) > ANIM_REST_TRAVEL;
      if (!tracking && diff <= ANIM_REST_DIST) {
        // Close enough to be invisible: land exactly on the prediction.
        a.x = pred.x;
        a.y = pred.y;
      } else if (diff > 1e-7) {
        a.x = clamp(a.x + dx * k, 0, 1);
        a.y = clamp(a.y + dy * k, 0, 1);
      } else {
        a.x = pred.x;
        a.y = pred.y;
      }
      if (!a.rendered) continue;
      // Keep animating while the prediction is still travelling visibly or
      // the displayed dot has not yet caught up with it.
      if (tracking || diff > ANIM_REST_DIST) needs = true;
    }
    return needs;
  }

  function motionPending(now) {
    if (!animAllowed()) return false;
    for (const a of anims.values()) {
      if (!a.rendered) continue;
      const pred = predictedPosition(a, now);
      if (animRemaining(a, pred) > ANIM_REST_TRAVEL) return true;
      if (Math.hypot(pred.x - a.x, pred.y - a.y) > ANIM_REST_DIST) return true;
    }
    const target = followTarget();
    if (target && (Math.abs(target.left - liveView.left) > 4e-5 || Math.abs(target.top - liveView.top) > 4e-5)) return true;
    return false;
  }

  /* ------------------------------------------------------ follow camera ease */

  function followChaseActive() {
    return state.follow === true && state.zoom > 1
      && !pan.active && Date.now() >= manualViewUntil
      && !(viewLockUntil > Date.now() && sentView);
  }

  function selfDisplayedFrac() {
    const index = state.markers.findIndex((marker) => marker.self);
    if (index < 0) return null;
    const marker = state.markers[index];
    const a = anims.get(markerKey(marker, index));
    if (!a) return null;
    return { x: a.x, y: a.y };
  }

  // In follow mode with zoom > 1 the camera target is the centre on the
  // *displayed* (animated) self position, not the raw backend echo.
  function followTarget() {
    if (!followChaseActive() || !animAllowed()) return null;
    const self = selfDisplayedFrac();
    if (!self) return null;
    const span = 1 / state.zoom;
    return clampView(self.x - span / 2, self.y - span / 2, state.zoom);
  }

  function stepFollowView(now, dt) {
    liveView.zoom = state.zoom;
    const target = followTarget();
    if (!target) return false;
    const k = 1 - Math.exp(-dt / FOLLOW_VIEW_TAU);
    const dx = target.left - liveView.left;
    const dy = target.top - liveView.top;
    if (Math.abs(dx) + Math.abs(dy) < 4e-5) {
      liveView.left = target.left;
      liveView.top = target.top;
      return false;
    }
    const maxL = Math.max(0, 1 - 1 / liveView.zoom);
    liveView.left = clamp(liveView.left + dx * k, 0, maxL);
    liveView.top = clamp(liveView.top + dy * k, 0, maxL);
    return true;
  }

  // Called from apply() after the new state is stored: snap unless the camera
  // is following self, in which case the animation loop glides to the target.
  function syncLiveViewOnApply() {
    liveView.zoom = state.zoom;
    if (followChaseActive() && animAllowed()) {
      const target = followTarget();
      if (target) {
        const maxL = Math.max(0, 1 - 1 / state.zoom);
        liveView.left = clamp(liveView.left, 0, maxL);
        liveView.top = clamp(liveView.top, 0, maxL);
        return;
      }
    }
    liveView.left = state.left;
    liveView.top = state.top;
  }

  function ensureAnimLoop() {
    if (animFrame) return;
    if (!motionPending(performance.now())) return;
    animLastTs = 0;
    animFrame = requestAnimationFrame(animFrameCb);
  }

  function animFrameCb() {
    animFrame = 0;
    const now = performance.now();
    const dt = animLastTs ? clamp((now - animLastTs) / 1000, 0.001, 0.05) : 1 / 60;
    animLastTs = now;
    if (!animAllowed()) {
      animLastTs = 0;
      return;
    }
    // While the user drags the map, the whole marker/label layer is translated
    // by the pan rAF on the compositor; per-marker easing pauses so it cannot
    // fight the drag. It resumes from the latest targets on release.
    if (pan.active) {
      animLastTs = 0;
      return;
    }
    const viewMoved = stepFollowView(now, dt);
    const markersMoving = stepAnimations(now, dt);
    const view = viewTransform();
    paintMarkers(view);
    layoutLabels(view);
    if (viewMoved || markersMoving) {
      animFrame = requestAnimationFrame(animFrameCb);
    } else {
      animLastTs = 0;
    }
  }

  /* --------------------------------------------------------------- heat map */

  function effectiveHeatEnabled() {
    const heat = state.heatmap || {};
    if (heatPending && Date.now() < heatPending.until) return heatPending.value === true;
    return heat.enabled === true;
  }

  function clearStaleHeatPending() {
    if (!heatPending) return;
    const heat = state.heatmap || {};
    if (Date.now() >= heatPending.until || heat.enabled === heatPending.value) heatPending = null;
  }

  function heatColorAt(weight) {
    const w = clamp(Number(weight) || 0, 0, 1);
    let i = 0;
    while (i < HEAT_STOPS.length - 2 && w > HEAT_STOPS[i + 1][0]) i += 1;
    const a = HEAT_STOPS[i];
    const b = HEAT_STOPS[i + 1];
    const t = clamp((w - a[0]) / ((b[0] - a[0]) || 1), 0, 1);
    return [
      Math.round(a[1][0] + (b[1][0] - a[1][0]) * t),
      Math.round(a[1][1] + (b[1][1] - a[1][1]) * t),
      Math.round(a[1][2] + (b[1][2] - a[1][2]) * t)
    ];
  }

  function heatCellsKey(cells) {
    let key = cells.length + '|';
    for (let i = 0; i < cells.length; i += 1) {
      const cell = cells[i];
      key += Math.round(cell[0] * 100000) + ',' + Math.round(cell[1] * 100000) + ',' + Math.round(cell[2] * 1000) + ';';
    }
    return key;
  }

  function clampHeatBrightness(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(clamp(n, HEAT_BRIGHT_MIN, HEAT_BRIGHT_MAX)) : HEAT_BRIGHT_DEFAULT;
  }

  function loadHeatBrightness() {
    try {
      const raw = window.localStorage.getItem(HEAT_BRIGHT_KEY);
      return raw === null ? HEAT_BRIGHT_DEFAULT : clampHeatBrightness(raw);
    } catch (err) {
      return HEAT_BRIGHT_DEFAULT;
    }
  }

  function saveHeatBrightness() {
    try {
      window.localStorage.setItem(HEAT_BRIGHT_KEY, String(heatBrightness));
    } catch (err) {
      /* storage may be unavailable — brightness still works for this session */
    }
  }

  function loadUiPrefs() {
    const out = Object.assign({}, UI_PREF_DEFAULTS);
    try {
      const ls = window.localStorage;
      const boolPref = (key, def) => {
        const raw = ls.getItem(key);
        return raw === null ? def : raw === '1' || raw === 'true';
      };
      const numPref = (key, lo, hi, def) => {
        const raw = ls.getItem(key);
        if (raw === null || raw === '') return def;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.round(clamp(n, lo, hi)) : def;
      };
      out.heatMinimap = boolPref(UI_PREF_KEYS.heatMinimap, UI_PREF_DEFAULTS.heatMinimap);
      out.heatBrightnessMinimap = numPref(UI_PREF_KEYS.heatBrightnessMinimap, HEAT_BRIGHT_MIN, HEAT_BRIGHT_MAX, UI_PREF_DEFAULTS.heatBrightnessMinimap);
      out.allyIconSize = numPref(UI_PREF_KEYS.allyIconSize, 50, 200, UI_PREF_DEFAULTS.allyIconSize);
      out.allyLabelSize = numPref(UI_PREF_KEYS.allyLabelSize, 50, 200, UI_PREF_DEFAULTS.allyLabelSize);
      out.minimapIconSize = numPref(UI_PREF_KEYS.minimapIconSize, 50, 200, UI_PREF_DEFAULTS.minimapIconSize);
      out.minimapLabels = boolPref(UI_PREF_KEYS.minimapLabels, UI_PREF_DEFAULTS.minimapLabels);
      out.minimapLabelSize = numPref(UI_PREF_KEYS.minimapLabelSize, 50, 200, UI_PREF_DEFAULTS.minimapLabelSize);
    } catch (err) {
      /* storage unavailable: defaults for this session */
    }
    return out;
  }

  function saveUiPrefs() {
    try {
      const ls = window.localStorage;
      ls.setItem(UI_PREF_KEYS.heatMinimap, uiPrefs.heatMinimap ? '1' : '0');
      ls.setItem(UI_PREF_KEYS.heatBrightnessMinimap, String(uiPrefs.heatBrightnessMinimap));
      ls.setItem(UI_PREF_KEYS.allyIconSize, String(uiPrefs.allyIconSize));
      // Older builds may not have the key yet; write it so the menu label size
      // persists exactly like the other ally preferences.
      ls.setItem(UI_PREF_KEYS.allyLabelSize, String(uiPrefs.allyLabelSize));
      ls.setItem(UI_PREF_KEYS.minimapIconSize, String(uiPrefs.minimapIconSize));
      ls.setItem(UI_PREF_KEYS.minimapLabels, uiPrefs.minimapLabels ? '1' : '0');
      ls.setItem(UI_PREF_KEYS.minimapLabelSize, String(uiPrefs.minimapLabelSize));
    } catch (err) {
      /* preferences still work for this session */
    }
  }

  // Canvas opacity: 100% keeps the historical 0.82; above 100% it ramps up to
  // fully opaque at 300%, below 100% it dims progressively.
  function heatCanvasOpacity(brightnessPercent) {
    const b = clampHeatBrightness(brightnessPercent);
    if (b <= 100) return 0.82 * (0.55 + 0.45 * (b / 100));
    return Math.min(1, 0.82 + 0.18 * ((b - 100) / 200));
  }

  function syncHeatBrightnessUi() {
    if (el.heatBrightness) el.heatBrightness.value = String(heatBrightness);
    if (el.heatBrightnessValue) el.heatBrightnessValue.textContent = heatBrightness + '%';
  }

  function clampSettingPercent(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(clamp(n, 50, 200)) : (Number.isFinite(fallback) ? fallback : 100);
  }

  // Redraw the cached heat bitmap for the current context: the menu uses the
  // legend/main brightness, the minimap uses its own sub-settings brightness.
  function redrawHeatNow() {
    const heat = state.heatmap;
    if (!heat || !Array.isArray(heat.cells) || !heat.cells.length) return;
    const big = state.big_map === true;
    const bright = big ? heatBrightness : uiPrefs.heatBrightnessMinimap;
    heatKey = heatCellsKey(heat.cells) + '|' + (big ? 'big' : 'mini') + '|' + bright;
    renderHeatmapCache(heat.cells, bright);
  }

  function applyHeatBrightness() {
    if (!el.heatmap) return;
    const big = state.big_map === true;
    const show = effectiveHeatEnabled()
      && state.heatmap.available === true
      && state.heatmap.cells.length > 0
      && (big || uiPrefs.heatMinimap === true);
    const brightness = big ? heatBrightness : uiPrefs.heatBrightnessMinimap;
    el.heatmap.style.opacity = show ? String(heatCanvasOpacity(brightness)) : '';
  }

  function onHeatBrightnessInput() {
    heatBrightness = clampHeatBrightness(el.heatBrightness ? el.heatBrightness.value : heatBrightness);
    syncHeatBrightnessUi();
    saveHeatBrightness();
    if (state.heatmap && state.heatmap.cells && state.heatmap.cells.length) {
      if (state.big_map === true) redrawHeatNow();
      else syncHeatmap();
    }
    applyHeatBrightness();
    syncUiSettings();
  }

  // Right-settings sub-panels: reflect persisted preferences + heat layer state
  // in the DOM. Cached by value so a state tick never rewrites unchanged inputs.
  function syncUiSettings() {
    const heatEnabled = effectiveHeatEnabled();
    const key = [heatEnabled ? '1' : '0', heatBrightness, uiPrefs.heatMinimap ? '1' : '0',
      uiPrefs.heatBrightnessMinimap, uiPrefs.allyIconSize, uiPrefs.allyLabelSize,
      uiPrefs.minimapIconSize, uiPrefs.minimapLabels ? '1' : '0', uiPrefs.minimapLabelSize,
      state.big_map === true ? 'big' : 'mini', uiScale().toFixed(3)].join('|');
    if (key === lastUiSettingsKey) return;
    lastUiSettingsKey = key;
    if (el.heatSub) el.heatSub.hidden = !heatEnabled;
    if (el.heatMinimap) {
      el.heatMinimap.classList.toggle('on', uiPrefs.heatMinimap === true);
      el.heatMinimap.setAttribute('aria-checked', uiPrefs.heatMinimap === true ? 'true' : 'false');
    }
    if (el.heatBrMenu) {
      el.heatBrMenu.value = String(heatBrightness);
      if (el.heatBrMenuVal) el.heatBrMenuVal.textContent = heatBrightness + '%';
    }
    if (el.heatBrMini) {
      el.heatBrMini.value = String(uiPrefs.heatBrightnessMinimap);
      el.heatBrMini.disabled = uiPrefs.heatMinimap !== true;
      if (el.heatBrMiniVal) el.heatBrMiniVal.textContent = uiPrefs.heatBrightnessMinimap + '%';
      const row = el.heatBrMini.closest ? el.heatBrMini.closest('.sub-slider') : null;
      if (row) row.classList.toggle('disabled', uiPrefs.heatMinimap !== true);
    }
    if (el.allyIconSize) {
      el.allyIconSize.value = String(uiPrefs.allyIconSize);
      if (el.allyIconSizeVal) el.allyIconSizeVal.textContent = uiPrefs.allyIconSize + '%';
    }
    if (el.allyLabelSize) {
      el.allyLabelSize.value = String(uiPrefs.allyLabelSize);
      if (el.allyLabelSizeVal) el.allyLabelSizeVal.textContent = uiPrefs.allyLabelSize + '%';
    }
    if (el.miniIconSize) {
      el.miniIconSize.value = String(uiPrefs.minimapIconSize);
      if (el.miniIconSizeVal) el.miniIconSizeVal.textContent = uiPrefs.minimapIconSize + '%';
    }
    if (el.miniLabelsToggle) {
      el.miniLabelsToggle.classList.toggle('on', uiPrefs.minimapLabels === true);
      el.miniLabelsToggle.setAttribute('aria-checked', uiPrefs.minimapLabels === true ? 'true' : 'false');
    }
    if (el.miniLabelSizeRow) {
      el.miniLabelSizeRow.hidden = uiPrefs.minimapLabels !== true;
      el.miniLabelSizeRow.classList.toggle('disabled', uiPrefs.minimapLabels !== true);
    }
    if (el.miniLabelSize) {
      el.miniLabelSize.value = String(uiPrefs.minimapLabelSize);
      if (el.miniLabelSizeVal) el.miniLabelSizeVal.textContent = uiPrefs.minimapLabelSize + '%';
    }
    // Label sizing is isolated on the marker-labels layer so the menu pills and
    // the minimap pills keep independent scales:
    //  • big menu:  --ui-scale = appearance.scale × "Размер табличек";
    //  • minimap:   --ui-scale = appearance.scale, --mini-scale = "Размер табличек на миникарте".
    if (el.labels) {
      const menuScale = uiScale() * (uiPrefs.allyLabelSize / 100);
      el.labels.style.setProperty('--ui-scale', String(state.big_map === true ? menuScale : uiScale()));
      el.labels.style.setProperty('--mini-scale', String(uiPrefs.minimapLabelSize / 100));
    }
  }

  function onHeatMinimapToggle() {
    uiPrefs.heatMinimap = !uiPrefs.heatMinimap;
    saveUiPrefs();
    syncUiSettings();
    syncHeatmap();
    applyHeatBrightness();
  }

  function onHeatBrMenuInput() {
    heatBrightness = clampHeatBrightness(el.heatBrMenu ? el.heatBrMenu.value : heatBrightness);
    saveHeatBrightness();
    syncHeatBrightnessUi();
    syncUiSettings();
    if (state.heatmap && state.heatmap.cells && state.heatmap.cells.length) {
      if (state.big_map === true) redrawHeatNow();
      else syncHeatmap();
    }
    applyHeatBrightness();
  }

  function onHeatBrMiniInput() {
    uiPrefs.heatBrightnessMinimap = clampHeatBrightness(el.heatBrMini ? el.heatBrMini.value : uiPrefs.heatBrightnessMinimap);
    saveUiPrefs();
    syncUiSettings();
    if (state.big_map !== true) {
      if (state.heatmap && state.heatmap.cells && state.heatmap.cells.length) redrawHeatNow();
      applyHeatBrightness();
    }
  }

  function onAllyIconSizeInput() {
    uiPrefs.allyIconSize = clampSettingPercent(el.allyIconSize ? el.allyIconSize.value : uiPrefs.allyIconSize, uiPrefs.allyIconSize);
    saveUiPrefs();
    syncUiSettings();
    renderMapOnly();
  }

  function onAllyLabelSizeInput() {
    uiPrefs.allyLabelSize = clampSettingPercent(el.allyLabelSize ? el.allyLabelSize.value : uiPrefs.allyLabelSize, uiPrefs.allyLabelSize);
    saveUiPrefs();
    syncUiSettings();
    // Cached label widths/heights were measured at the old scale — rebuild
    // once so collision layout uses the new pill size immediately.
    clearLabels();
    renderMapOnly();
  }

  function onMiniIconSizeInput() {
    uiPrefs.minimapIconSize = clampSettingPercent(el.miniIconSize ? el.miniIconSize.value : uiPrefs.minimapIconSize, uiPrefs.minimapIconSize);
    saveUiPrefs();
    syncUiSettings();
    renderMapOnly();
  }

  function onMiniLabelsToggle() {
    uiPrefs.minimapLabels = !uiPrefs.minimapLabels;
    saveUiPrefs();
    syncUiSettings();
    if (state.big_map !== true) {
      clearLabels();
      renderMapOnly();
    }
  }

  function onMiniLabelSizeInput() {
    uiPrefs.minimapLabelSize = clampSettingPercent(el.miniLabelSize ? el.miniLabelSize.value : uiPrefs.minimapLabelSize, uiPrefs.minimapLabelSize);
    saveUiPrefs();
    syncUiSettings();
    if (state.big_map !== true) {
      clearLabels();
      renderMapOnly();
    }
  }

  /* ------------------------------------------- notifications duration (5..120) */

  function clampNotifyDuration(value, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return Number.isFinite(fallback) ? clamp(Math.round(fallback), 5, 120) : 30;
    return clamp(Math.round(n), 5, 120);
  }

  function notifyServerDuration() {
    const raw = state.notifications && state.notifications.duration !== undefined
      ? Number(state.notifications.duration) : NaN;
    return clampNotifyDuration(Number.isFinite(raw) ? raw : 30, 30);
  }

  // Mirrors state.notifications.duration into #notify-duration (5..120 s).
  // While the user drags, a local draft wins over incoming state ticks until
  // the backend echo matches it (or a short timeout expires).
  function syncNotifySettings() {
    const input = el.notifyDuration;
    const label = el.notifyDurationVal;
    if (!input && !label) return;
    const server = notifyServerDuration();
    const now = Date.now();
    if (!state.big_map) {
      notifyDraft = null;
      notifyDraftUntil = 0;
      lastNotifyKey = '';
    } else if (notifyDraft !== null) {
      if (server === notifyDraft || now > notifyDraftUntil) {
        notifyDraft = null;
        notifyDraftUntil = 0;
      }
    }
    const value = notifyDraft !== null ? notifyDraft : server;
    const key = value + '|' + server + '|' + (notifyDraft !== null ? 'd' : 's');
    if (key === lastNotifyKey) return;
    lastNotifyKey = key;
    if (input) {
      const text = String(value);
      if (input.value !== text) input.value = text;
      input.setAttribute('aria-valuetext', value + ' с');
    }
    if (label) label.textContent = value + ' с';
  }

  function onNotifyDurationInput() {
    const input = el.notifyDuration;
    if (!input) return;
    const value = clampNotifyDuration(input.value, notifyServerDuration());
    notifyDraft = value;
    notifyDraftUntil = Date.now() + 1600;
    if (el.notifyDurationVal) el.notifyDurationVal.textContent = value + ' с';
    input.setAttribute('aria-valuetext', value + ' с');
    if (notifyDebounce) clearTimeout(notifyDebounce);
    // Debounce ~250 ms so dragging the slider sends one command when it settles.
    notifyDebounce = setTimeout(() => {
      notifyDebounce = 0;
      const draft = notifyDraft !== null ? clampNotifyDuration(notifyDraft, value) : value;
      notifyDraftUntil = Date.now() + 1800;
      sendCommand('set_notification_duration', { value: draft });
    }, 250);
  }

  // Heavy drawing happens ONLY when the cell set changes: compact radial blobs
  // colored by weight, composited with normal source-over (NOT additive), so a
  // bright red core stays a strong saturated red and blue/cyan areas just glow
  // instead of all channels adding up to white. Cells are painted from the
  // weakest to the strongest so hot cores sit on top; two light blur passes
  // keep edges soft while staying precise. No numbers are drawn on the canvas.
  function renderHeatmapCache(cells, brightnessPercent) {
    const canvas = el.heatmap;
    if (!canvas) return;
    const res = HEAT_RES;
    const bright = clampHeatBrightness(brightnessPercent);
    const brightFactor = bright / 100;
    if (!heatRawCanvas) heatRawCanvas = document.createElement('canvas');
    if (heatRawCanvas.width !== res || heatRawCanvas.height !== res) {
      heatRawCanvas.width = res;
      heatRawCanvas.height = res;
    }
    const raw = heatRawCanvas.getContext('2d');
    const ctx = canvas.getContext('2d');
    if (!raw || !ctx) return;
    raw.clearRect(0, 0, res, res);
    raw.save();
    raw.globalCompositeOperation = 'source-over';
    // Even tighter than before: ~1.8–2.6% of the map radius, only a 2px + 1px
    // blur at 1536px — individual cells read as distinct, accurate spots.
    const baseR = res * 0.020;
    // Weak (blue) blobs first, hot (red) blobs last so strong red cores are
    // never overwritten by weaker neighbours.
    const ordered = cells.slice().sort((a, b) => (Number(a[2]) || 0) - (Number(b[2]) || 0));
    for (let i = 0; i < ordered.length; i += 1) {
      const cell = ordered[i];
      const fx = clamp(Number(cell[0]) || 0, 0, 1);
      const fy = clamp(Number(cell[1]) || 0, 0, 1);
      const w = clamp(Number(cell[2]) || 0, 0, 1);
      const color = heatColorAt(w);
      const cx = fx * res;
      const cy = fy * res;
      // Tight blobs: stronger cells are slightly larger and brighter; low
      // weights keep enough alpha for blue/cyan dots to stay readable. The
      // brightness slider raises the alpha of all blobs (clamped below 1), so
      // blue areas glow more without clipping red to white.
      const radius = baseR * (0.88 + 0.40 * Math.pow(w, 0.8));
      const alpha = Math.min(0.96, (0.12 + 0.14 * w + 0.40 * Math.pow(w, 3)) * brightFactor);
      const rgb = color[0] + ', ' + color[1] + ', ' + color[2];
      const grad = raw.createRadialGradient(cx, cy, 0, cx, cy, radius);
      grad.addColorStop(0, `rgba(${rgb}, ${alpha.toFixed(3)})`);
      grad.addColorStop(0.34, `rgba(${rgb}, ${(alpha * 0.64).toFixed(3)})`);
      grad.addColorStop(0.66, `rgba(${rgb}, ${(alpha * 0.22).toFixed(3)})`);
      grad.addColorStop(1, `rgba(${rgb}, 0)`);
      raw.fillStyle = grad;
      raw.beginPath();
      raw.arc(cx, cy, radius, 0, Math.PI * 2);
      raw.fill();
    }
    raw.restore();

    if (canvas.width !== res || canvas.height !== res) {
      canvas.width = res;
      canvas.height = res;
    }
    ctx.clearRect(0, 0, res, res);
    // Pass 1: only a light blur — enough to soften the dot edge, not to smear
    // neighbouring cells together. Source-over keeps every hue pure.
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'blur(' + Math.max(1, Math.round(res * 0.0014)) + 'px)';
    ctx.drawImage(heatRawCanvas, 0, 0);
    ctx.restore();
    // Pass 2: almost no blur, reinforces the cores and makes bright blue/cyan
    // areas glow — still source-over, so colours never turn white.
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = Math.min(1, 0.45 * Math.sqrt(brightFactor));
    ctx.filter = 'blur(' + Math.max(1, Math.round(res * 0.0005)) + 'px)';
    ctx.drawImage(heatRawCanvas, 0, 0);
    ctx.restore();
  }

  function syncHeatmap() {
    const canvas = el.heatmap;
    if (!canvas) return;
    clearStaleHeatPending();
    const heat = state.heatmap || { enabled: false, available: false, loading: false, error: '', cells: [] };
    const big = state.big_map === true;
    const enabled = effectiveHeatEnabled();
    // In the menu the layer follows the main heat toggle; on the normal
    // minimap it only appears when explicitly enabled in the menu sub-settings.
    const show = enabled && heat.available === true && heat.cells.length > 0
      && (big || uiPrefs.heatMinimap === true);
    const brightness = big ? heatBrightness : uiPrefs.heatBrightnessMinimap;
    if (show) {
      const key = heatCellsKey(heat.cells) + '|' + (big ? 'big' : 'mini') + '|' + brightness;
      if (key !== heatKey) {
        heatKey = key;
        renderHeatmapCache(heat.cells, brightness);
      }
    }
    if (show !== heatShown) {
      heatShown = show;
      canvas.classList.toggle('show', show);
      canvas.setAttribute('aria-hidden', show ? 'false' : 'true');
    }
    // Legend and its brightness slider belong to the big menu only.
    if (el.heatLegend) el.heatLegend.hidden = !(show && big);
    applyHeatBrightness();
  }

  function syncHeatmapButton() {
    const btn = el.toggleHeatmap;
    if (!btn) return;
    const heat = state.heatmap || { enabled: false, available: false, loading: false, error: '' };
    const enabled = effectiveHeatEnabled();
    const available = heat.available === true;
    const loading = heat.loading === true;
    // NOTE: the backend clears available/cells whenever the layer is disabled,
    // so a plain off state (enabled=false, available=false, error='') is NOT
    // "unavailable" — the button must stay bright and clickable to turn it on.
    // It is unavailable only while the layer is wanted (enabled/loading) or an
    // error is reported. An enabled toggle always stays clickable so the user
    // can switch it off even when the server/cookie cannot provide cells.
    const unavailable = !available && !loading && (enabled || Boolean(heat.error));
    const disabled = unavailable && !enabled;
    const key = [enabled ? '1' : '0', available ? '1' : '0', loading ? '1' : '0', disabled ? '1' : '0', heat.error].join('|');
    if (key === lastHeatButtonKey) return;
    lastHeatButtonKey = key;
    btn.classList.toggle('on', enabled);
    btn.classList.toggle('unavailable', unavailable);
    btn.classList.toggle('loading', loading);
    btn.disabled = disabled;
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
    btn.title = heat.error || (loading ? 'Загрузка тепловой карты…' : (unavailable ? 'Тепловая карта недоступна' : 'Тепловая карта'));
  }

  function onHeatmapToggle() {
    const next = !effectiveHeatEnabled();
    heatPending = { value: next, until: Date.now() + 1600 };
    sendCommand('set_heatmap_enabled', { value: next });
    syncHeatmapButton();
    syncHeatmap();
    syncUiSettings();
    setTimeout(() => {
      if (!heatPending || heatPending.value !== next) return;
      clearStaleHeatPending();
      syncHeatmapButton();
      syncHeatmap();
      syncUiSettings();
    }, 1700);
  }

  /* ----------------------------------------------------------------- markers */

  function markerSize(zoom) {
    return 8 * Math.min(2, 1 + 0.2 * (Math.max(1, zoom) - 1));
  }

  function uiScale() {
    return state.appearance.scale / 100;
  }

  // Paint marker dots from the animated positions. Nodes are created once per
  // marker key and reused across every state tick and animation frame; only
  // changed metadata (classes/colours/size) is written, and left/top follow
  // the displayed fraction so hitboxes move with the dot at 60 fps.
  function paintMarkers(view) {
    const ui = uiScale();
    // Marker dots grow/shrink with the element scale (big map labels use the
    // same factor); the map image itself is not rescaled. The ally/icon sliders
    // additionally scale dots: in the menu non-parked markers (self + allies)
    // follow "Размер иконок", parked markers stay at the base size; on the
    // minimap every dot follows "Размер иконок на миникарте".
    const big = state.big_map === true;
    const baseRadius = markerSize(view.zoom) * ui;
    const markers = activeMarkers();
    const marketSelectedId = big && activeTab === 'market' && marketUI
      ? String(marketUI.getSelectedId() || '')
      : '';
    const alive = new Set();
    for (const a of anims.values()) a.rendered = false;
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index] || {};
      const key = markerKey(marker, index);
      alive.add(key);
      const a = anims.get(key);
      const fx = a ? a.x : Number(marker.fx);
      const fy = a ? a.y : Number(marker.fy);
      if (a) a.rendered = true;
      let node = markerNodes.get(key);
      if (!node) {
        node = document.createElement('div');
        node.className = 'marker';
        node.dataset.key = key;
        node._sig = '';
        node._shown = null;
        node._x = NaN;
        node._y = NaN;
        markerNodes.set(key, node);
        el.markers.appendChild(node);
      }
      const selectedParked = marker.parked === true && state.big_map
        && state.parked_mode === true && Boolean(parkedSelectedId)
        && String(marker.id) === String(parkedSelectedId);
      const selectedMarket = marker.market === true && big && activeTab === 'market'
        && marketSelectedId !== '' && String(marker.id) === marketSelectedId;
      let iconScale = 1;
      if (big) {
        // Market pins keep their base (map) size so price labels stay readable;
        // parked markers too; allies use the "Размер иконок" preference.
        if (marker.parked !== true && marker.market !== true) iconScale = uiPrefs.allyIconSize / 100;
      } else {
        iconScale = uiPrefs.minimapIconSize / 100;
      }
      const radius = baseRadius * iconScale;
      const color = marker.self ? '#40d8f0'
        : (marker.market ? '#ffd166' : (marker.parked ? '#ffffff' : (marker.color || '#8ef07a')));
      // --ms is inline, so the selected marker's bigger size is set here too.
      const size = marker.self ? radius + 3 * ui
        : ((selectedParked || selectedMarket) ? radius + 5 * ui : radius);
      const sig = [
        marker.self ? 's' : (marker.market ? 'm' : (marker.parked ? 'p' : 'a')),
        color,
        size.toFixed(2),
        marker.steamId || '',
        marker.parked ? (marker.id || '') : '',
        marker.market ? (marker.id !== undefined && marker.id !== null ? String(marker.id) : '') : '',
        marker.kind || 'unknown',
        selectedParked ? '1' : '0',
        selectedMarket ? '1' : '0',
        String(index)
      ].join('|');
      if (node._sig !== sig) {
        node._sig = sig;
        node.className = 'marker' + (marker.self ? ' self' : '') + (marker.parked ? ' parked' : '')
          + (marker.market ? ' market' : '') + ((selectedParked || selectedMarket) ? ' selected' : '');
        node.style.setProperty('--mc', color);
        node.style.setProperty('--ms', size + 'px');
        node.dataset.index = String(index);
        node.dataset.steamId = marker.steamId || '';
        node.dataset.parkedId = marker.parked ? (marker.id || '') : '';
        node.dataset.marketId = marker.market ? String(marker.id) : '';
        node.dataset.kind = marker.kind || 'unknown';
        node.classList.toggle('kind-carnivore', marker.kind === 'carnivore');
        node.classList.toggle('kind-herbivore', marker.kind === 'herbivore');
        node.classList.toggle('kind-omnivore', marker.kind === 'omnivore');
      }
      const x = (fx - view.left) * view.zoom * view.size;
      const y = (fy - view.top) * view.zoom * view.size;
      const visible = Number.isFinite(x) && Number.isFinite(y)
        && x > -20 && y > -20 && x < view.size + 20 && y < view.size + 20;
      if (node._shown !== visible) {
        node._shown = visible;
        node.style.display = visible ? 'block' : 'none';
      }
      if (node._x !== x || node._y !== y) {
        node._x = x;
        node._y = y;
        // transform (not left/top) so animated dots stay on the compositor.
        node.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
      }
      // A visible minimap tooltip stays glued to its animated marker.
      if (tooltipFor === key) {
        if (visible) positionTooltip(x, y);
        else hideTooltip();
      }
    }
    for (const [key, node] of Array.from(markerNodes)) {
      if (alive.has(key)) continue;
      node.remove();
      markerNodes.delete(key);
    }
    if (tooltipFor !== null && !alive.has(tooltipFor)) hideTooltip();
  }

  // In parked mode the map shows only parked (white) dinos + the self marker;
  // ally markers/labels are hidden entirely.
  function activeMarkers() {
    // Account tab hides the map plate entirely: no markers/labels to paint.
    if (state.big_map && activeTab === 'account') return [];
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
    // Market tab: self + only the filtered lots that have a map location.
    // The market UI module owns the filter state so the map always shows
    // exactly what the user is looking at in the list.
    if (state.big_map && activeTab === 'market') {
      const list = [];
      const self = state.markers.find((marker) => marker.self);
      if (self) list.push(self);
      if (marketUI) {
        for (const item of marketUI.getMapMarkers()) {
          if (!item || !Number.isFinite(Number(item.fx)) || !Number.isFinite(Number(item.fy))) continue;
          list.push(item);
        }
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
      const marker = activeMarkers()[index];
      if (!marker) return;
      showTooltip(marker, markerKey(marker, index), node._x, node._y);
    });
    el.markers.addEventListener('mouseout', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.marker') : null;
      if (node) hideTooltip();
    });
  }

  function positionTooltip(x, y) {
    const size = viewSize();
    const tx = clamp(Number.isFinite(x) ? x : 0, 60, Math.max(60, size - 60));
    const ty = clamp((Number.isFinite(y) ? y : 0) - 8, 40, size);
    el.tooltip.style.left = tx + 'px';
    el.tooltip.style.top = ty + 'px';
  }

  function showTooltip(marker, key, x, y) {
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
    tooltipFor = key;
    positionTooltip(x, y);
  }

  function hideTooltip() {
    if (tooltipFor !== null || el.tooltip.classList.contains('show')) {
      tooltipFor = null;
      el.tooltip.classList.remove('show');
    }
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

  /* --------------------------------------- typing / hotkey suppression (TASK-59) */

  // Text-entry controls (and range/number inputs) suppress global hotkeys
  // while focused. Custom dropdown triggers are plain <button>s and never match.
  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1 || typeof target.matches !== 'function') return false;
    if (target.matches('textarea')) return target.disabled !== true && target.readOnly !== true;
    if (target.matches('select')) return target.disabled !== true;
    if (target.matches('input')) {
      const type = String(target.type || 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden'].includes(type)) return false;
      return target.disabled !== true;
    }
    if (target.matches('[contenteditable="true"], [contenteditable=""]')) return true;
    return false;
  }

  function setUiTyping(on) {
    const next = on === true;
    if (typingActive === next) return; // deduplicate: only transitions are sent
    typingActive = next;
    typingSends += 1;
    sendCommand('set_typing', { value: next });
  }

  function onUiFocusIn(event) {
    if (isEditableTarget(event.target)) setUiTyping(true);
  }

  function onUiFocusOut(event) {
    if (!isEditableTarget(event.target)) return;
    // Focus moving straight from one field to another keeps typing active.
    if (isEditableTarget(event.relatedTarget)) return;
    setUiTyping(false);
  }

  function onUiWindowBlur() {
    setUiTyping(false);
  }

  function onUiWindowFocus() {
    if (state.big_map === true && isEditableTarget(document.activeElement)) setUiTyping(true);
  }

  // Menu closing or switching tabs away: drop focus from any field and tell
  // the backend that typing is over.
  function releaseTyping() {
    const active = document.activeElement;
    if (active && isEditableTarget(active) && typeof active.blur === 'function') {
      try { active.blur(); } catch (err) { /* ignore */ }
    }
    setUiTyping(false);
  }

  // Optional focus assist (main task-58, overlay.ensureFocus): ask main to make
  // the menu window OS-foreground/focused on real user input inside the menu.
  // Never used for the click-through minimap. Safe no-op if the API is absent.
  function requestEnsureFocus() {
    if (state.big_map !== true) return;
    if (!api || typeof api.ensureFocus !== 'function') return;
    ensureFocusSends += 1;
    try {
      const result = api.ensureFocus();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch (err) { /* optional API: never break input */ }
  }

  function hotkeyLabel(value) {
    return value ? `[${value}]` : '';
  }

  function applyHotkeyLabels() {
    const key = [state.hotkeys.follow, state.hotkeys.zoom_out, state.hotkeys.zoom_in, state.hotkeys.big_map].join('|');
    if (key === lastHotkeyKey) return;
    lastHotkeyKey = key;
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
    const letter = (source.dino || source.name || '?').slice(0, 1).toUpperCase();
    const key = species + '|' + kind + '|' + letter;
    if (key === lastInfoImageKey) return;
    lastInfoImageKey = key;
    el.infoFallback.dataset.kind = kind;
    el.infoFallbackLabel.textContent = letter;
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
    const letter = (source.dino || source.name || '?').slice(0, 1).toUpperCase();
    const key = species + '|' + kind + '|' + letter;
    if (key === lastAllyImageKey) return;
    lastAllyImageKey = key;
    el.allyFallback.dataset.kind = kind;
    el.allyFallbackLabel.textContent = letter;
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
    // Cache by shown values: own vitals are re-sent on every state tick, so the
    // four bars must not be re-created unless a percentage actually changed.
    const key = VITAL_DEFS.map((def) => {
      const value = values[def.key];
      return value === null || value === undefined ? '-' : Math.round(value * 100);
    }).join('|');
    if (key === lastVitalsKey) return;
    lastVitalsKey = key;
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
    const accountMode = activeTab === 'account';
    const marketMode = activeTab === 'market';
    const mapMode = !parkedMode && !generalMode && !accountMode && !marketMode;
    // Layout switches driven by CSS: account hides the map and shows the
    // workspace; market swaps the right settings card for the lot detail.
    const bigNow = state.big_map === true;
    document.body.classList.toggle('account-tab-active', bigNow && accountMode);
    document.body.classList.toggle('market-tab-active', bigNow && marketMode);

    // Structural chrome (tabs, blocks, titles): only touch the DOM when the
    // mode/selection shape actually changes, not on every state tick.
    const chromeKey = [activeTab, parkedMode ? '1' : '0', generalMode ? '1' : '0', mapMode ? '1' : '0',
      accountMode ? '1' : '0', marketMode ? '1' : '0',
      ally ? 'a' : '', state.big_map ? '1' : '0', state.parked_mode ? '1' : '0'].join('|');
    if (chromeKey !== lastInfoChrome) {
      lastInfoChrome = chromeKey;
      if (!parkedMode) {
        parkedSelectedId = '';
        parkedListKey = '';
        lastParkedDetailsKey = '';
        parkedActiveId = null;
        parkedDetailsShown = null;
        if (!el.loadModal.hidden) closeLoadModal();
      }
      el.tabs.forEach((button) => {
        button.classList.toggle('active', button.dataset.tab === activeTab);
      });
      el.saveBtn.hidden = !parkedMode;
      if (!parkedMode) el.parking.hidden = true;
      if (el.infoTitle) {
        el.infoTitle.textContent = parkedMode ? 'СОХРАНЁННЫЕ ДИНО'
          : (generalMode ? 'СТОП РОСТА'
            : (accountMode ? 'АККАУНТ'
              : (marketMode ? 'РЫНОК' : 'ИНФО О ДИНО')));
      }
      el.infoMode.textContent = parkedMode ? 'СЛОТЫ'
        : (generalMode ? 'ОБЩЕЕ'
          : (accountMode ? 'ПРОФИЛЬ'
            : (marketMode ? 'ЛОТЫ' : (ally ? 'СОЮЗНИК' : 'ВЫ'))));
      el.infoMode.classList.toggle('ally', Boolean(ally) && mapMode);
      el.infoMode.classList.toggle('account', accountMode);
      el.infoMode.classList.toggle('market', marketMode);
      if (mapMode) el.allyHint.textContent = 'Нажмите на союзника для телепортации';
      if (parkedMode) {
        // Parked/unpack mode: no own-dino block, only the saved-dino list.
        if (el.ownBlock) el.ownBlock.hidden = true;
        el.allyBlock.hidden = true;
        el.allyHint.hidden = true;
        el.growthBlock.hidden = true;
        el.teleportBarWrap.hidden = true;
        if (el.accountBlock) el.accountBlock.hidden = true;
        if (el.marketBlock) el.marketBlock.hidden = true;
        el.parkedBlock.hidden = false;
      } else if (generalMode) {
        // ОБЩЕЕ: growth-stop panel replaces ally/parked content.
        el.parkedBlock.hidden = true;
        if (el.ownBlock) el.ownBlock.hidden = true;
        el.allyBlock.hidden = true;
        el.allyHint.hidden = true;
        el.teleportBarWrap.hidden = true;
        if (el.accountBlock) el.accountBlock.hidden = true;
        if (el.marketBlock) el.marketBlock.hidden = true;
        el.growthBlock.hidden = false;
      } else if (accountMode) {
        // АККАУНТ: profile + skins in the left card; map is hidden in CSS.
        el.parkedBlock.hidden = true;
        el.growthBlock.hidden = true;
        if (el.ownBlock) el.ownBlock.hidden = true;
        el.allyBlock.hidden = true;
        el.allyHint.hidden = true;
        el.teleportBarWrap.hidden = true;
        if (el.marketBlock) el.marketBlock.hidden = true;
        if (el.accountBlock) el.accountBlock.hidden = false;
      } else if (marketMode) {
        // РЫНОК: filters + lots in the left card; map stays visible.
        el.parkedBlock.hidden = true;
        el.growthBlock.hidden = true;
        if (el.ownBlock) el.ownBlock.hidden = true;
        el.allyBlock.hidden = true;
        el.allyHint.hidden = true;
        el.teleportBarWrap.hidden = true;
        if (el.accountBlock) el.accountBlock.hidden = true;
        if (el.marketBlock) el.marketBlock.hidden = false;
      } else {
        el.parkedBlock.hidden = true;
        el.growthBlock.hidden = true;
        if (el.accountBlock) el.accountBlock.hidden = true;
        if (el.marketBlock) el.marketBlock.hidden = true;
        if (el.ownBlock) el.ownBlock.hidden = false;
        el.allyBlock.hidden = !ally;
        // The instruction now lives in the small pill above the map, so the
        // bulky dashed hint in the card is no longer needed.
        el.allyHint.hidden = true;
        if (!ally) {
          el.teleportBarWrap.hidden = true;
          teleportDeadline = 0;
        }
      }
    }
    // Hint over the map: in the menu only while allies are shown; in the GUI
    // editor it is always previewed so it can be positioned/styled.
    syncHint();

    const own = selfCardData();
    // Own character block is ALWAYS rendered from map.self (own vitals, never
    // overwritten by the ally's empty vitals). Cached: unchanged fields keep
    // their existing text nodes and vitals bars untouched.
    const ownKey = [own.steamId, own.name, own.dino, own.species, own.kind, own.growth,
      JSON.stringify(own.vitals || null)].join('|');
    if (ownKey !== lastOwnKey) {
      lastOwnKey = ownKey;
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
    }

    if (parkedMode) {
      renderParkedBlock();
      return;
    }
    if (generalMode) {
      renderGrowth();
      return;
    }
    // Account and market content is owned by account-ui.js / market-ui.js
    // (driven from render()/switchTab); the generic ally/own card is hidden.
    if (accountMode || marketMode) return;
    if (!ally) return;

    const teleport = ally.teleport || { state: 'idle', error: '', ttl: null };
    const sent = teleport.state === 'sent';
    // Ally card + teleport state: rewritten only when its content changes; the
    // TTL countdown itself is updated in place by smoothTick().
    const allyKey = [ally.steamId, ally.name, ally.dino, ally.species, ally.growth, ally.kind,
      ally.self ? '1' : '0', teleport.state, teleport.error, teleport.ttl, teleport.sentAt,
      panelTeleportPending ? '1' : '0'].join('|');
    if (allyKey !== lastAllyKey) {
      lastAllyKey = allyKey;
      el.allyName.textContent = ally.name || '—';
      el.allyDino.textContent = ally.dino || '—';
      const allyKind = ally.kind && KIND_LABELS[ally.kind] ? ally.kind : 'unknown';
      el.allyKind.textContent = KIND_LABELS[allyKind];
      el.allyKind.dataset.kind = allyKind;
      el.allyGrowth.innerHTML = ally.growth === null || ally.growth === undefined
        ? '<small>рост</small> —'
        : `${Math.round(ally.growth)}% <small>рост</small>`;
      applyAllyImage(ally);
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
    const letter = (item.dino || item.dinoLabel || '?').slice(0, 1).toUpperCase();
    const key = species + '|' + kind + '|' + letter;
    if (key === lastParkedImageKey) return;
    lastParkedImageKey = key;
    el.parkedFallback.dataset.kind = kind;
    el.parkedFallbackLabel.textContent = letter;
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
    if (parked.loading) parkedRefreshPendingUntil = 0;
    const refreshing = parked.loading === true || Date.now() < parkedRefreshPendingUntil;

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

    // Count / refresh button / status banner: cached so an unchanged parked
    // payload (re-sent every state tick) never touches these nodes.
    const chromeKey = [items.length, parked.loading ? '1' : '0', refreshing ? '1' : '0',
      parked.error, parked.available ? '1' : '0', statusText, statusClass].join('|');
    if (chromeKey !== lastParkedChromeKey) {
      lastParkedChromeKey = chromeKey;
      const count = String(items.length);
      if (el.parkedCount.textContent !== count) el.parkedCount.textContent = count;
      if (el.parkedRefresh) {
        el.parkedRefresh.disabled = refreshing;
        el.parkedRefresh.textContent = refreshing ? 'Обновление…' : 'Обновить';
        el.parkedRefresh.classList.toggle('busy', refreshing);
      }
      el.parkedStatus.hidden = !statusText;
      if (statusText) {
        el.parkedStatus.className = statusClass;
        el.parkedStatus.textContent = statusText;
      }
    }

    if (parkedSelectedId && !items.some((item) => item.id === parkedSelectedId)) parkedSelectedId = '';
    if (!parkedSelectedId && items.length) parkedSelectedId = items[0].id;
    const selected = items.find((item) => item.id === parkedSelectedId) || null;

    // Selection is NOT part of the list key: clicking a slot must not rebuild
    // the list (that would reset its scroll and shift the details block).
    const listKey = items.map((item) => [item.id, item.dino, item.dinoLabel, item.grow, item.prime,
      item.rebirths, item.mutations.length, item.locked].join(':')).join('|')
      + '#' + items.length;
    let listChanged = false;
    if (listKey !== parkedListKey) {
      parkedListKey = listKey;
      listChanged = true;
      parkedActiveId = null;
      rebuildParkedList(items);
    }
    if (parkedActiveId !== parkedSelectedId) {
      parkedActiveId = parkedSelectedId;
      el.parkedList.querySelectorAll('.parked-row').forEach((row) => {
        row.classList.toggle('active', row.dataset.parkedId === parkedSelectedId);
      });
    }

    const wasShown = parkedDetailsShown;
    if (!selected) {
      if (parkedDetailsShown !== false) {
        parkedDetailsShown = false;
        el.parkedDetails.hidden = true;
      }
      if (listChanged || wasShown !== false) updateParkedScrollbar();
      return;
    }
    if (parkedDetailsShown !== true) {
      parkedDetailsShown = true;
      el.parkedDetails.hidden = false;
    }
    // Selected-dino details: rebuilt/rewritten only when their content changes.
    const action = parked.action || { state: 'idle', message: '' };
    const detailsKey = [parkedSelectedId, selected.id, selected.dino, selected.dinoLabel, selected.species,
      selected.dinoClass, selected.kind, selected.grow, selected.prime ? '1' : '0', selected.rebirths,
      selected.mutations.join(','), selected.locked ? '1' : '0', selected.lockReason,
      action.state, action.message, parked.loading ? '1' : '0', parked.error].join('|');
    let detailsChanged = false;
    if (detailsKey !== lastParkedDetailsKey) {
      lastParkedDetailsKey = detailsKey;
      detailsChanged = true;
      fillParkedDetails(selected, parked);
    }
    if (listChanged || wasShown !== true || detailsChanged) updateParkedScrollbar();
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

  function clampGrowth(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return Number.isFinite(fallback) ? Math.max(1, Math.min(100, Math.round(fallback))) : 99;
    return Math.max(1, Math.min(100, Math.round(number)));
  }

  // Growth stop UI: the slider / number input / presets edit a LOCAL draft
  // (`growthTarget` + `growthDraftDirty`). Nothing is sent until the user
  // presses «Подтвердить план»; only the server target is mirrored otherwise.
  function renderGrowth() {
    const growth = growthData();
    const now = Date.now();
    // Mirror the server target unless a local draft is being edited, or the
    // short optimistic hold after confirmation is still active (the echo may
    // not have arrived yet; otherwise the slider would jump back for a tick).
    if (!growthDraftDirty && now > growthLocalUntil) growthTarget = growth.target;
    growthTarget = clampGrowth(growthTarget);

    const own = selfCardData();
    const currentRaw = growth.current !== null ? growth.current : own.growth;
    const currentKnown = currentRaw !== null && currentRaw !== undefined && Number.isFinite(Number(currentRaw));
    const currentText = currentKnown ? `${currentRaw}%` : '—';
    // Human-readable summary:
    //   Сейчас: рост идёт (78%) | остановка на 78% | рост идёт | рост остановлен
    //   План:   остановит рост на 99% | не задан
    const nowLabel = growth.paused
      ? (currentKnown ? `остановка на ${currentRaw}%` : 'рост остановлен')
      : (currentKnown ? `рост идёт (${currentRaw}%)` : 'рост идёт');
    const planLabel = growth.enabled ? `остановит рост на ${growth.target}%` : 'не задан';
    const confirmed = growth.enabled === true && growth.target === growthTarget && !growthDraftDirty;
    const confirmText = confirmed
      ? `План подтверждён · ${growthTarget}%`
      : `Подтвердить план · ${growthTarget}%`;
    const stateText = growth.pending ? 'ОБРАБОТКА…'
      : (growth.paused ? 'ПАУЗА' : (growth.enabled ? 'СТОП ВКЛ' : 'РОСТ ИДЁТ'));
    const pending = growth.pending === true || growth.action.state === 'loading' || growth.action.state === 'applying';
    let statusText = '';
    let statusError = false;
    if (growth.action.state === 'error') {
      statusText = growth.action.message || 'Ошибка';
      statusError = true;
    } else if (growth.action.state === 'done') {
      statusText = growth.action.message || 'Готово';
      if (growth.paused && growth.manualPause && !/вручную/i.test(statusText)) statusText += ' · вручную';
    } else if (growth.paused) {
      statusText = growth.manualPause ? 'Рост остановлен вручную' : 'Рост остановлен';
    } else if (growth.enabled) {
      statusText = `Остановка на ${growth.target}%`;
    }
    const clearHidden = growth.enabled !== true;
    const toggleText = growth.paused ? 'Возобновить рост' : 'Остановить рост сейчас';

    // Cache: every state tick re-sends growth_stop; nothing is written unless
    // an input value or a derived label/class actually changed.
    const key = [growthTarget, growth.target, growth.enabled ? '1' : '0', growth.paused ? '1' : '0',
      growth.manualPause ? '1' : '0', pending ? '1' : '0', growthDraftDirty ? '1' : '0',
      confirmed ? '1' : '0', currentText, nowLabel, planLabel, stateText, confirmText,
      statusText, statusError ? '1' : '0', clearHidden ? '1' : '0', toggleText].join('|');
    if (key === lastGrowthKey) return;
    lastGrowthKey = key;

    if (el.growthCurrent.textContent !== currentText) el.growthCurrent.textContent = currentText;
    if (el.growthNowLabel.textContent !== nowLabel) el.growthNowLabel.textContent = nowLabel;
    if (el.growthPlanLabel.textContent !== planLabel) el.growthPlanLabel.textContent = planLabel;
    el.growthNowLabel.classList.toggle('paused', growth.paused === true);
    el.growthPlanLabel.classList.toggle('idle', growth.enabled !== true);

    if (el.growthState.textContent !== stateText) el.growthState.textContent = stateText;
    el.growthState.classList.toggle('paused', growth.paused === true);

    const targetValue = String(growthTarget);
    if (el.growthSlider.value !== targetValue) el.growthSlider.value = targetValue;
    if (el.growthInput.value !== targetValue) el.growthInput.value = targetValue;
    const targetLabel = `${growthTarget}%`;
    if (el.growthTargetLabel.textContent !== targetLabel) el.growthTargetLabel.textContent = targetLabel;
    growthPresets.forEach((button) => {
      button.classList.toggle('active', Number(button.dataset.preset) === growthTarget);
      button.disabled = pending;
    });
    el.growthSlider.disabled = pending;
    el.growthInput.disabled = pending;

    if (el.growthPlanConfirm.textContent !== confirmText) el.growthPlanConfirm.textContent = confirmText;
    el.growthPlanConfirm.classList.toggle('confirmed', confirmed);
    el.growthPlanConfirm.classList.toggle('dirty', !confirmed);
    el.growthPlanConfirm.disabled = pending;
    el.growthPlanClear.hidden = clearHidden;
    el.growthPlanClear.disabled = pending;

    if (el.growthToggle.textContent !== toggleText) el.growthToggle.textContent = toggleText;
    el.growthToggle.classList.toggle('paused', growth.paused === true);
    el.growthToggle.disabled = pending;

    el.growthStatus.className = 'growth-status' + (statusError ? ' error' : '');
    el.growthStatus.textContent = statusText;
  }

  function onGrowthSlider() {
    growthDraftDirty = true;
    growthTarget = clampGrowth(el.growthSlider.value, growthTarget);
    renderGrowth();
  }

  function onGrowthInput() {
    growthDraftDirty = true;
    const value = clampGrowth(el.growthInput.value, growthTarget);
    el.growthInput.value = String(value);
    growthTarget = value;
    renderGrowth();
  }

  function onGrowthPreset(event) {
    growthDraftDirty = true;
    growthTarget = clampGrowth(Number(event.currentTarget.dataset.preset), growthTarget);
    renderGrowth();
  }

  function onGrowthConfirm() {
    growthDraftDirty = false;
    growthLocalUntil = Date.now() + 2500;
    sendCommand('set_growth_stop', { value: growthTarget });
    renderGrowth();
  }

  function onGrowthClear() {
    growthDraftDirty = false;
    growthLocalUntil = 0;
    sendCommand('set_growth_stop', { value: 0 });
    renderGrowth();
  }

  function onGrowthPause() {
    const growth = growthData();
    sendCommand('growth_pause', { on: growth.paused !== true, manual: true });
  }

  function switchTab(tab, options) {
    if (!['slots', 'map', 'general', 'account', 'market'].includes(tab)) return;
    const changed = tab !== activeTab;
    // Leaving a tab with a focused input/textarea (chat, search, price…):
    // blur it and end the typing state before the new tab renders.
    if (changed) releaseTyping();
    activeTab = tab;
    tabIntentUntil = Date.now() + 1800;
    if (tab === 'slots') {
      parkedCloseGuard = false;
      if (changed && state.parked_mode !== true) sendCommand('set_parked_mode', { value: true });
    } else if (state.parked_mode === true) {
      sendCommand('set_parked_mode', { value: false });
    }
    fillInfoCard();
    renderMapOnly();
    renderParking();
    syncFeatureModules(false, options || {});
  }

  // Account / market modules react to the active tab (and to the menu opening
  // or closing). Called from switchTab() and apply().
  function syncFeatureModules(force, options) {
    const big = state.big_map === true;
    const accountOn = big && activeTab === 'account';
    const marketOn = big && activeTab === 'market';
    const opts = options || {};
    if (accountUI && (force || accountOn !== featureState.account)) {
      featureState.account = accountOn;
      if (accountOn) accountUI.onActivate(opts);
      else accountUI.onDeactivate();
    }
    if (marketUI && (force || marketOn !== featureState.market)) {
      featureState.market = marketOn;
      if (marketOn) marketUI.onActivate(opts);
      else marketUI.onDeactivate();
    }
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
    // Cache: the parking block (and the save button) is only re-rendered when
    // its visual state changes, not on every 150 ms state tick.
    const key = [slotsTab ? '1' : '0', parking.state, parking.seconds, parking.message,
      parking.busy ? '1' : '0', parking.dinoClass, parking.grow,
      parkingLocalHide ? '1' : '0', cancelled ? '1' : '0', available ? '1' : '0'].join('|');
    if (key === lastParkingKey) return;
    lastParkingKey = key;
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
    if (marker.market) {
      if (marketUI && marker.id !== undefined && marker.id !== null) marketUI.selectFromMap(marker.id);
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

  // «Написать» in the ally card: jump to the ACCOUNT tab and open/create the
  // chat with the selected ally. Works from any tab (including КАРТА).
  function onAllyWrite() {
    const ally = panelSelected && panelSource !== 'self' ? panelSelected : null;
    if (!ally || ally.self || !ally.steamId) return;
    const steamId = ally.steamId;
    switchTab('account', { skipRefresh: true });
    sendCommand('account_chat_open', { steamId });
    sendCommand('refresh_account', {});
    if (accountUI && typeof accountUI.noteRefreshSent === 'function') accountUI.noteRefreshSent();
  }

  /* ------------------------------------------------- markers: labels/clusters */

  function markerScreenPos(fx, fy, view) {
    return {
      x: (Number(fx) - view.left) * view.zoom * view.size,
      y: (Number(fy) - view.top) * view.zoom * view.size
    };
  }

  // Second label line for an ally: `dino · 74%` (or just `74%` without a dino,
  // or just the dino when growth is unknown). Parked labels keep their old
  // `grow% · перерождений: N` format.
  function allySubline(marker) {
    const dino = marker && marker.dino ? String(marker.dino) : '';
    const grow = marker && marker.grow !== null && marker.grow !== undefined && Number.isFinite(Number(marker.grow))
      ? Math.round(Number(marker.grow)) + '%' : '';
    if (dino && grow) return dino + ' · ' + grow;
    return dino || grow || '';
  }

  function selfLabelText(marker) {
    let grow = null;
    if (state.self && state.self.growth !== null && state.self.growth !== undefined && Number.isFinite(Number(state.self.growth))) {
      grow = Math.round(Number(state.self.growth));
    } else if (marker && marker.grow !== null && marker.grow !== undefined && Number.isFinite(Number(marker.grow))) {
      grow = Math.round(Number(marker.grow));
    }
    return grow === null ? 'Вы' : `Вы · ${grow}%`;
  }

  // Compact single-line minimap pill text: `Name · 74%` for allies, `Dino · 74%`
  // for parked dinos (no growth -> just the name).
  function compactLabelText(marker) {
    if (!marker) return '—';
    const grow = marker.grow !== null && marker.grow !== undefined && Number.isFinite(Number(marker.grow))
      ? Math.round(Number(marker.grow)) + '%' : '';
    const base = marker.parked ? (marker.dino || '—') : (marker.name || '—');
    return grow ? base + ' · ' + grow : base;
  }

  // Second label line for a market lot: `79% · перерождений: 2 · 10 000 claws`.
  function marketSubline(marker) {
    const grow = marker && marker.grow !== null && marker.grow !== undefined && Number.isFinite(Number(marker.grow))
      ? Math.round(Number(marker.grow)) + '%' : '—';
    const reb = marker && marker.rebirths ? ' · перерождений: ' + marker.rebirths : '';
    return grow + reb + ' · ' + formatPrice(marker && marker.price) + ' claws';
  }

  // Cluster allies by their *displayed* (animated) screen positions.
  // `mini` uses a tighter threshold and the tiny-pill size factor; `ui` is the
  // effective label scale (element scale × minimap-label-size for mini pills).
  function buildMarkerGroups(view, mini, ui) {
    const allies = [];
    const markers = activeMarkers();
    for (let index = 0; index < markers.length; index += 1) {
      const marker = markers[index] || {};
      if (marker.self || (!marker.steamId && !marker.parked && !marker.market)) continue;
      const key = markerKey(marker, index);
      const a = anims.get(key);
      const pos = markerScreenPos(a ? a.x : marker.fx, a ? a.y : marker.fy, view);
      if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
      if (pos.x < -10 || pos.y < -10 || pos.x > view.size + 10 || pos.y > view.size + 10) continue;
      allies.push({ marker, index, key, x: pos.x, y: pos.y });
    }
    // Cluster radius follows the label scale so labels that grow with
    // appearance.scale / minimap label size still cluster at the same
    // on-screen distance.
    // Market lots are far more numerous than allies, so their labels use a
    // wider cluster radius (fewer, fuller groups) to stay readable on the map.
    const marketMode = state.big_map === true && activeTab === 'market';
    const threshold = (mini ? 46 : (marketMode ? 118 : 82)) * (Number.isFinite(ui) ? ui : uiScale());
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

  // Build the desired label layer from animated positions: membership, text
  // and classes go into `sig`; live coordinates are kept separate so moving a
  // dot never changes the signature and therefore never rebuilds DOM nodes.
  function buildLabelModel(view) {
    const big = state.big_map === true;
    const mini = !big && uiPrefs.minimapLabels === true;
    if (!big && !mini) return null;
    // Account tab removes the map plate entirely; no labels to draw.
    if (big && activeTab === 'account') return null;
    const size = view.size;
    // Big menu pills follow "Размер табличек" × appearance.scale; compact
    // minimap pills follow "Размер табличек на миникарте" × appearance.scale.
    const ui = uiScale() * (mini ? uiPrefs.minimapLabelSize / 100 : uiPrefs.allyLabelSize / 100);
    const entries = [];
    let sig = (mini ? 'mini' : 'big') + 'u' + ui.toFixed(4);
    const marketSelectedId = big && activeTab === 'market' && marketUI
      ? String(marketUI.getSelectedId() || '')
      : '';
    const selfIndex = state.markers.findIndex((marker) => marker.self);
    if (selfIndex >= 0) {
      const selfMarker = state.markers[selfIndex];
      const animKey = markerKey(selfMarker, selfIndex);
      const a = anims.get(animKey);
      const pos = markerScreenPos(a ? a.x : selfMarker.fx, a ? a.y : selfMarker.fy, view);
      if (Number.isFinite(pos.x) && Number.isFinite(pos.y)
        && pos.x > -10 && pos.y > -10 && pos.x < size + 10 && pos.y < size + 10) {
        const text = selfLabelText(selfMarker);
        const className = 'mlabel self' + (mini ? ' mini' : '');
        const esig = text + '|' + (selfMarker.steamId || '') + '|' + className;
        entries.push({
          kind: 'self',
          key: 'self:' + (selfMarker.steamId || ''),
          sig: esig,
          className,
          steamId: selfMarker.steamId || '',
          text,
          x: pos.x,
          y: pos.y
        });
        sig += '|self:' + esig;
      } else {
        sig += '|self:-';
      }
    } else {
      sig += '|self:-';
    }
    for (const group of buildMarkerGroups(view, mini, ui)) {
      const multi = group.items.length > 1;
      const parked = group.items[0].marker.parked === true;
      const market = !parked && group.items[0].marker.market === true;
      const parkedChosen = parked && Boolean(parkedSelectedId)
        && group.items.some((item) => String(item.marker.id) === String(parkedSelectedId));
      const marketChosen = market && marketSelectedId !== ''
        && group.items.some((item) => String(item.marker.id) === marketSelectedId);
      let html = '';
      let rowSigs = '';
      if (mini) {
        // Compact single-line pills for the minimap: one `.ml-name` per row.
        if (multi) {
          html = group.items.slice(0, 6).map((item) => {
            const marker = item.marker;
            const text = compactLabelText(marker);
            const selected = parked && String(marker.id) === String(parkedSelectedId);
            const parkedId = parked ? (marker.id || '') : '';
            rowSigs += item.key + ':' + text + ':' + (selected ? '1' : '0') + ';';
            return `<div class="ml-row${selected ? ' selected' : ''}" data-steam-id="${escapeHtml(marker.steamId || '')}"`
              + ` data-parked-id="${escapeHtml(parkedId)}">`
              + `<div class="ml-name">${escapeHtml(text)}</div></div>`;
          }).join('');
        } else {
          const marker = group.items[0].marker;
          const text = compactLabelText(marker);
          html = `<div class="ml-name">${escapeHtml(text)}</div>`;
          rowSigs = group.items[0].key + ':' + text;
        }
      } else if (multi) {
        // Market clusters are large; make sure the selected lot is one of the
        // visible rows (swap it in for the last row) so its highlighted label
        // actually shows its price.
        // Price labels have two lines per lot, so market clusters list fewer
        // rows than ally clusters to keep the map readable.
        const maxRows = market ? 4 : 6;
        let listedItems = group.items.slice(0, maxRows);
        if (market && marketSelectedId !== '') {
          const selectedIndex = group.items.findIndex((item) => String(item.marker.id) === marketSelectedId);
          if (selectedIndex >= maxRows) listedItems = group.items.slice(0, maxRows - 1).concat([group.items[selectedIndex]]);
        }
        html = listedItems.map((item) => {
          const marker = item.marker;
          if (market) {
            const selected = marketSelectedId !== '' && String(marker.id) === marketSelectedId;
            const sub = marketSubline(marker);
            rowSigs += item.key + ':' + (marker.dino || '—') + ':' + sub + ':' + (selected ? '1' : '0') + ';';
            return `<div class="ml-row${selected ? ' selected' : ''}" data-steam-id="" data-parked-id="" data-market-id="${escapeHtml(String(marker.id))}">`
              + `<div class="ml-name">${escapeHtml(marker.dino || '—')}</div>`
              + `<div class="ml-dino">${escapeHtml(sub)}</div></div>`;
          }
          if (parked) {
            const selected = String(marker.id) === String(parkedSelectedId);
            const sub = (marker.grow === null || marker.grow === undefined ? '—' : marker.grow + '%')
              + (marker.rebirths ? ' · перерождений: ' + marker.rebirths : '');
            rowSigs += item.key + ':' + (marker.dino || '—') + ':' + sub + ':' + (selected ? '1' : '0') + ';';
            return `<div class="ml-row${selected ? ' selected' : ''}" data-steam-id="${escapeHtml(marker.steamId || '')}"`
              + ` data-parked-id="${escapeHtml(marker.id || '')}">`
              + `<div class="ml-name">${escapeHtml(marker.dino || '—')}</div>`
              + `<div class="ml-dino">${escapeHtml(sub)}</div></div>`;
          }
          const sub = allySubline(marker);
          rowSigs += item.key + ':' + (marker.name || '—') + ':' + sub + ';';
          return `<div class="ml-row" data-steam-id="${escapeHtml(marker.steamId || '')}" data-parked-id="">`
            + `<div class="ml-name">${escapeHtml(marker.name || '—')}</div>`
            + `<div class="ml-dino">${escapeHtml(sub)}</div></div>`;
        }).join('');
      } else {
        const marker = group.items[0].marker;
        if (market) {
          const sub = marketSubline(marker);
          html = `<div class="ml-name">${escapeHtml(marker.dino || '—')}</div>`
            + `<div class="ml-dino">${escapeHtml(sub)}</div>`;
          rowSigs = group.items[0].key + ':' + (marker.dino || '—') + ':' + sub;
        } else if (parked) {
          const sub = (marker.grow === null || marker.grow === undefined ? '—' : marker.grow + '%')
            + (marker.rebirths ? ' · перерождений: ' + marker.rebirths : '');
          html = `<div class="ml-name">${escapeHtml(marker.dino || '—')}</div>`
            + `<div class="ml-dino">${escapeHtml(sub)}</div>`;
          rowSigs = group.items[0].key + ':' + (marker.dino || '—') + ':' + sub;
        } else {
          const sub = allySubline(marker);
          html = `<div class="ml-name">${escapeHtml(marker.name || '—')}</div>`
            + `<div class="ml-dino">${escapeHtml(sub)}</div>`;
          rowSigs = group.items[0].key + ':' + (marker.name || '—') + ':' + sub;
        }
      }
      const first = group.items[0].marker;
      const className = 'mlabel' + (multi ? ' multi' : '') + (parked ? ' parked' : '')
        + (market ? ' market' : '') + ((parkedChosen || marketChosen) ? ' selected' : '') + (mini ? ' mini' : '');
      const memberKey = group.items.map((item) => item.key).join(',');
      const gsig = className + '|' + rowSigs;
      entries.push({
        kind: 'group',
        key: 'g:' + memberKey,
        sig: gsig,
        className,
        parked,
        market,
        html,
        steamId: first.steamId || '',
        parkedId: parked ? (first.id || '') : '',
        marketId: market ? String(first.id) : '',
        cx: group.cx,
        minY: Math.min(...group.items.map((item) => item.y))
      });
      sig += '|g:' + memberKey + '|' + gsig;
    }
    return { entries, sig, ui, size, mini };
  }

  function clearLabels() {
    if (!el.labels.childElementCount && !labelRecords.length) return;
    el.labels.innerHTML = '';
    labelRecords = [];
    labelRecordMap.clear();
  }

  // Create one label node (+ its listeners). Only called when a label is new
  // or its own membership/text/selected state changed.
  function createLabelRecord(entry) {
    const node = document.createElement('div');
    if (entry.kind === 'self') {
      node.className = entry.className || 'mlabel self';
      node.dataset.steamId = entry.steamId || '';
      node.innerHTML = `<div class="ml-name">${escapeHtml(entry.text)}</div>`;
      node.addEventListener('mousedown', (event) => event.stopPropagation());
      node.addEventListener('click', (event) => {
        event.stopPropagation();
        revertToSelf({ sendClear: true });
      });
    } else {
      node.className = entry.className;
      node.dataset.steamId = entry.steamId || '';
      node.dataset.parkedId = entry.parkedId || '';
      node.dataset.marketId = entry.marketId || '';
      node.innerHTML = entry.html;
      node.addEventListener('click', (event) => {
        event.stopPropagation();
        const row = event.target.closest ? event.target.closest('.ml-row') : null;
        if (entry.market) {
          const marketId = (row && row.dataset.marketId) || node.dataset.marketId;
          if (marketId && marketUI) marketUI.selectFromMap(marketId);
          return;
        }
        if (entry.parked) {
          const parkedId = (row && row.dataset.parkedId) || node.dataset.parkedId;
          if (parkedId) selectParked(parkedId);
          return;
        }
        const steamId = (row && row.dataset.steamId) || node.dataset.steamId;
        if (steamId) selectAlly(steamId);
      });
      node.addEventListener('mousedown', (event) => event.stopPropagation());
    }
    return { key: entry.key, sig: entry.sig, node, w: 0, h: 0, left: NaN, top: NaN, transform: '' };
  }

  // Per-label reconciliation: a label whose key + own signature is unchanged
  // keeps its DOM node (and its cached measured size); only changed/new labels
  // are recreated. Removed labels are detached.
  function reconcileLabels(model) {
    const next = [];
    for (const entry of model.entries) {
      const existing = labelRecordMap.get(entry.key);
      if (existing && existing.sig === entry.sig) {
        next.push(existing);
        continue;
      }
      const fresh = createLabelRecord(entry);
      if (existing) existing.node.replaceWith(fresh.node);
      labelRecordMap.set(entry.key, fresh);
      next.push(fresh);
      labelRebuildCount += 1;
    }
    const keep = new Set(next.map((record) => record.key));
    for (const old of labelRecords) {
      if (keep.has(old.key)) continue;
      old.node.remove();
      if (labelRecordMap.get(old.key) === old) labelRecordMap.delete(old.key);
    }
    const orderOk = el.labels.childElementCount === next.length
      && next.every((record, index) => el.labels.children[index] === record.node);
    if (!orderOk) {
      for (const record of next) el.labels.appendChild(record.node);
    }
    labelRecords = next;
  }

  // Position labels from the same animated coordinates as the dots. This is
  // cheap (no rebuild, no offsetWidth reads) so it can run on every rAF frame.
  function layoutLabels(view) {
    const big = state.big_map === true;
    const mini = !big && uiPrefs.minimapLabels === true;
    if (!big && !mini) {
      clearLabels();
      return;
    }
    const model = buildLabelModel(view);
    if (!model) {
      clearLabels();
      return;
    }
    let needReconcile = model.entries.length !== labelRecords.length;
    if (!needReconcile) {
      for (let i = 0; i < model.entries.length; i += 1) {
        const entry = model.entries[i];
        const record = labelRecords[i];
        if (!record || record.key !== entry.key || record.sig !== entry.sig) {
          needReconcile = true;
          break;
        }
      }
    }
    if (needReconcile) reconcileLabels(model);
    // Measure only new/invalidated nodes (one batched layout read); every
    // later frame / state tick reuses rec.w / rec.h.
    let needMeasure = false;
    for (const record of labelRecords) {
      if (!record.w || !record.h) {
        needMeasure = true;
        break;
      }
    }
    if (needMeasure) {
      for (const record of labelRecords) {
        if (record.w && record.h) continue;
        const w = record.node.offsetWidth;
        const h = record.node.offsetHeight;
        if (w > 0) record.w = w;
        if (h > 0) record.h = h;
      }
    }
    const placed = [];
    const ui = model.ui;
    const miniLift = model.mini ? 6 * ui : 0;
    for (let i = 0; i < model.entries.length; i += 1) {
      const entry = model.entries[i];
      const record = labelRecords[i];
      if (!record) continue;
      if (entry.kind === 'self') placeLabel(record, entry.x, entry.y - miniLift, placed, view.size, ui);
      else placeLabel(record, entry.cx, entry.minY - (model.mini ? 7 : 8) * ui, placed, view.size, ui,
        entry.market === true ? { contain: true, attempts: 14 } : null);
    }
  }

  function placeLabel(record, x, y, placed, size, ui, options) {
    const opts = options || {};
    const attempts = opts.attempts || 6;
    const node = record.node;
    const width = record.w || 120;
    const height = record.h || 30;
    const half = Math.min(width / 2, size / 2 - 4);
    let left = clamp(x, half + 4, Math.max(half + 4, size - half - 4));
    let top = y;
    let below = false;
    if (top - height < 4) {
      below = true;
      top = y + 16 * ui;
    }
    const rect = {
      left: left - width / 2,
      right: left + width / 2,
      top: below ? top : top - height,
      bottom: below ? top + height : top
    };
    // push up/down until the label no longer overlaps an already placed one
    for (let attempt = 0; attempt < attempts; attempt += 1) {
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
        rect.top = top;
        rect.bottom = top + height;
      }
    }
    // Market price labels are pinned inside the map plate so a dense cluster
    // near an edge can never spill over (and get clipped by) the map frame.
    if (opts.contain) {
      const maxBottom = size - 4;
      if (below) {
        if (top + height > maxBottom) top = Math.max(4, maxBottom - height);
        rect.top = top;
        rect.bottom = top + height;
      } else {
        if (top - height < 4) top = Math.min(maxBottom, 4 + height);
        if (top > maxBottom) top = maxBottom;
        rect.top = top - height;
        rect.bottom = top;
      }
    }
    // One composited transform per label instead of left/top (layout) writes:
    // animated labels and whole-map panning stay on the GPU.
    const value = `translate3d(${left}px, ${top}px, 0) ${below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)'}`;
    if (record.transform !== value) {
      record.transform = value;
      record.left = left;
      record.top = top;
      node.style.transform = value;
    }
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
    const followOn = state.follow === true;
    if (lastFollowShown !== followOn) {
      lastFollowShown = followOn;
      el.followBtn.classList.toggle('on', followOn);
      el.followBtn.setAttribute('aria-pressed', followOn ? 'true' : 'false');
    }
    if (!big) {
      if (panelSelected) revertToSelf({ sendClear: false });
      panelHiddenFor = null;
      if (!el.modal.hidden) closeParkingModal();
      parkingOptimisticUntil = 0;
    }
    // Layout the big-map square BEFORE the hint measurement scheduled by
    // fillInfoCard()/syncHint(), so the first setHintSize is already correct.
    scheduleBigLayout();
    fillInfoCard();
    syncHeatmapButton();
    syncHeatmap();
    syncUiSettings();
    syncNotifySettings();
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
    const show = hintShouldShow();
    // Cache: the hint lives inside the overlay; rewriting its CSS variables on
    // every state tick forces style recalculation for no visual change.
    const key = [show ? '1' : '0', hint.fx, hint.fy, hint.scale, hint.opacity, hint.color,
      hint.editor_disabled ? '1' : '0', hint.editor_preview ? '1' : '0'].join('|');
    if (key === lastHintKey) return;
    lastHintKey = key;
    node.hidden = !show;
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
    // During a drag the bitmap/heat layer move via viewTransform(), while the
    // marker/label layers are shifted as a whole on the compositor (see
    // applyPanFrame); touching every child here would only cause layout work
    // and fight the drag. A full repaint happens on mouse release.
    if (pan.active) return;
    paintMarkers(view);
    layoutLabels(view);
  }

  // Local pan/wheel mutate state.left/top/zoom directly. Mirror those into the
  // bucket of the camera target that is active right now (menu vs minimap).
  function syncLocalViewBucket() {
    if (state.big_map === true) {
      if (state.menu_view) {
        state.menu_view.left = state.left;
        state.menu_view.top = state.top;
        state.menu_view.zoom = state.zoom;
      }
    } else if (state.mini) {
      state.mini.left = state.left;
      state.mini.top = state.top;
      state.mini.zoom = state.zoom;
    }
  }

  /* ------------------------------------------------- view-mode pan and zoom */

  function applyPanFrame() {
    panFrame = 0;
    if (!pan.active || pan.pendingX === null || pan.pendingY === null) return;
    const size = viewSize();
    const zoom = pan.zoom || state.zoom;
    const next = clampView(
      pan.left - (pan.pendingX - pan.startX) / (zoom * size),
      pan.top - (pan.pendingY - pan.startY) / (zoom * size),
      zoom
    );
    state.zoom = zoom;
    state.left = next.left;
    state.top = next.top;
    syncLocalViewBucket();
    liveView.left = next.left;
    liveView.top = next.top;
    liveView.zoom = zoom;
    manualViewUntil = Date.now() + VIEW_LOCK_MS + 150;
    // Bitmap + heat map: update transform only (GPU compositor).
    viewTransform();
    // Markers + labels: one translate3d per layer instead of repositioning
    // every node / rebuilding the label layout on each pointer event.
    const dx = (pan.left - next.left) * zoom * size;
    const dy = (pan.top - next.top) * zoom * size;
    const shift = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0)`;
    if (el.markers) el.markers.style.transform = shift;
    if (el.labels) el.labels.style.transform = shift;
  }

  function scheduleViewRender() {
    if (viewRenderFrame) return;
    viewRenderFrame = requestAnimationFrame(() => {
      viewRenderFrame = 0;
      if (!pan.active) renderMapOnly();
    });
  }

  function scheduleWheelSend() {
    if (wheelSendTimer) clearTimeout(wheelSendTimer);
    wheelSendTimer = setTimeout(() => {
      wheelSendTimer = 0;
      flushViewSend();
    }, 160);
  }

  function onPanDown(event) {
    if (!(state.edit || state.big_map) || event.button !== 0) return;
    if (event.target && event.target.closest
      && event.target.closest('.marker, .mlabel')) return;
    event.preventDefault();
    if (pan.active) return;
    // Freeze the marker/label children at the currently painted view first:
    // the drag then only moves their parent layers.
    hideTooltip();
    const baseView = viewTransform();
    paintMarkers(baseView);
    layoutLabels(baseView);
    el.markers.style.transform = '';
    el.labels.style.transform = '';
    pan.active = true;
    pan.startX = event.clientX;
    pan.startY = event.clientY;
    // Start from what is on screen right now (the follow camera may be mid-ease).
    pan.left = liveView.left;
    pan.top = liveView.top;
    pan.zoom = liveView.zoom;
    pan.pendingX = null;
    pan.pendingY = null;
    el.view.classList.add('panning');
    window.addEventListener('mousemove', onPanMove);
    window.addEventListener('mouseup', onPanUp);
  }

  function onPanMove(event) {
    if (!pan.active) return;
    // High-polling mice can fire 500+ mousemove events/s: remember only the
    // latest position and do the actual work once per animation frame.
    pan.pendingX = event.clientX;
    pan.pendingY = event.clientY;
    if (!panFrame) panFrame = requestAnimationFrame(applyPanFrame);
  }

  function onPanUp(event) {
    if (!pan.active) return;
    if (event && typeof event.clientX === 'number' && typeof event.clientY === 'number') {
      pan.pendingX = event.clientX;
      pan.pendingY = event.clientY;
    }
    if (panFrame) {
      cancelAnimationFrame(panFrame);
      panFrame = 0;
    }
    applyPanFrame();
    pan.active = false;
    el.view.classList.remove('panning');
    window.removeEventListener('mousemove', onPanMove);
    window.removeEventListener('mouseup', onPanUp);
    el.markers.style.transform = '';
    el.labels.style.transform = '';
    // Full label reconciliation once, then sync the view to the backend once.
    renderMapOnly();
    ensureAnimLoop();
    flushViewSend();
  }

  function onWheel(event) {
    if (!(state.edit || state.big_map)) return;
    if (pan.active) return;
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
    syncLocalViewBucket();
    // Manual zoom is applied instantly; follow-chase must not pull the view
    // back while the backend echo still carries follow=true.
    liveView.zoom = next.zoom;
    liveView.left = next.left;
    liveView.top = next.top;
    manualViewUntil = Date.now() + VIEW_LOCK_MS + 150;
    // Paint at most once per frame and tell the backend after the wheel burst
    // settles; the frontend never waits for the round-trip.
    scheduleViewRender();
    scheduleWheelSend();
  }

  /* ------------------------------------------------------------------ render */

  function render() {
    const root = el.root;
    // Per-element appearance: --ui-scale drives markers/labels/stats/hint
    // sizes (menu chrome in big_map keeps its designed layout/theme).
    // Opacity is owned by main (window.setOpacity) and not applied here.
    const ui = uiScale();
    const accent = state.appearance.color || '#a855f7';
    const hasStats = state.show_stats && state.stats.length > 0;
    const extra = hasStats
      ? (state.position === 'panel' ? state.panel_height : state.caption)
      : 0;
    // Root styles/classes only change when an input changes; position-only
    // state ticks (the common case) skip all CSS variable writes here.
    const rootKey = [state.caption, state.style, state.position, state.edit === true ? '1' : '0',
      state.big_map === true ? '1' : '0', ui, accent, state.appearance.editor_disabled === true ? '1' : '0',
      state.stats_color, hasStats ? '1' : '0', state.size, extra].join('|');
    if (rootKey !== lastRootKey) {
      lastRootKey = rootKey;
      root.style.setProperty('--caption', state.caption + 'px');
      root.classList.toggle('numbers', state.style === 'numbers');
      root.classList.toggle('caption-mode', state.position !== 'panel');
      root.classList.toggle('panel-mode', state.position === 'panel');
      root.classList.toggle('view-mode', state.edit === true);
      root.classList.toggle('big-map', state.big_map === true);
      root.style.setProperty('--ui-scale', String(ui));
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
      root.classList.toggle('show-stats', hasStats);
      root.style.setProperty('--map-w', state.size + 'px');
      root.style.setProperty('--map-h', (state.size + extra) + 'px');
      scheduleExtraMeasure();
    }

    renderStats();

    setMapSource(state.map_src || '');
    if (mapLoaded && !root.classList.contains('map-ready')) root.classList.add('map-ready');

    applyBigChrome();
    renderMapOnly();
    if (accountUI) accountUI.onState(state);
    if (marketUI) marketUI.onState(state);
  }

  /* -------------------------------------------------------------------- boot */

  function apply(payload) {
    const next = normalize(payload);
    const now = Date.now();
    const wasBig = state.big_map === true;
    const nextBig = next.big_map === true;
    const targetChanged = wasBig !== nextBig;
    if (targetChanged) {
      // Opening/closing the menu switches camera targets: drop any pending
      // confirmation for the other view and use the stored target view as-is.
      // The two views never copy into each other.
      sentView = null;
      viewLockUntil = 0;
      manualViewUntil = 0;
      if (sendFrame) {
        cancelAnimationFrame(sendFrame);
        sendFrame = 0;
        pendingView = null;
      }
    }
    const localInteraction = pan.active || Date.now() < manualViewUntil;
    const lockForTarget = viewLockUntil > now && Boolean(sentView) && Boolean(sentView.menu) === nextBig;
    // Compare the *raw* echo (before any local override) with what we sent, so
    // a stale echo for the active target can never release the local lock just
    // because the override happened to equal our pending view.
    const rawView = viewOf(next);
    if (!targetChanged && (localInteraction || (lockForTarget && sentView && !sameView(viewOf(next), sentView)))) {
      // While dragging/wheeling (and until the host confirms our view), keep
      // the local view: the backend echo must never pull the map back. Echoes
      // for the other camera target never reach this branch: normalize()
      // already picked the active target's fields for `next`.
      next.left = state.left;
      next.top = state.top;
      next.zoom = state.zoom;
      if (nextBig) {
        next.menu_view = { left: next.left, top: next.top, zoom: next.zoom, follow: next.follow };
      } else {
        next.mini = { left: next.left, top: next.top, zoom: next.zoom, follow: next.follow };
      }
    }
    if (sentView && sameView(rawView, sentView)) {
      viewLockUntil = 0;
      sentView = null;
    }
    const modeChanged = next.position !== state.position || next.style !== state.style;
    state = next;
    if (!state.big_map && (typingActive || isEditableTarget(document.activeElement))) {
      // Menu closed from outside (hotkey/backend): no field may keep hotkeys
      // suppressed, even if focus was left in a now hidden input.
      releaseTyping();
    }
    if (modeChanged) stripKey = '';
    if (!state.big_map) {
      // Menu closed (or minimap-only): immediately return to the normal ally
      // map locally — reset tab intent and the parked selection so the next
      // open/minimap never shows a stale СЛОТЫ view. Backend also resets
      // parked_mode=false; while a stale true echo lingers we keep a guard.
      activeTab = 'map';
      tabIntentUntil = 0;
      parkedSelectedId = '';
      tabInitialized = true;
      parkedCloseGuard = state.parked_mode === true;
      // The growth target is a menu-only draft: closing the menu discards an
      // unconfirmed edit so the next open mirrors the server plan again.
      growthDraftDirty = false;
      growthLocalUntil = 0;
      if (wasBig) {
        if (!el.loadModal.hidden) closeLoadModal();
        if (!el.modal.hidden) closeParkingModal();
      }
    } else {
      if (parkedCloseGuard && state.parked_mode !== true) parkedCloseGuard = false;
      if (!tabInitialized) {
        activeTab = (state.parked_mode && !parkedCloseGuard) ? 'slots' : 'map';
        tabInitialized = true;
      } else if (Date.now() > tabIntentUntil) {
        if (state.parked_mode && activeTab === 'map' && !parkedCloseGuard) activeTab = 'slots';
        else if (!state.parked_mode && activeTab === 'slots') activeTab = 'map';
      }
    }
    // Smooth-motion layer: sample raw positions with the receipt timestamp,
    // then let the rAF loop paint/animate. render() only updates changed chrome.
    sampleMotion(performance.now());
    syncLiveViewOnApply();
    syncSelection();
    render();
    ensureAnimLoop();
    syncFeatureModules(false);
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

  // Shared bridge for the account / market feature modules. They only read the
  // normalised state and send the same overlay commands as the rest of map.js.
  const uiBridge = {
    sendCommand,
    getState: () => state,
    getTab: () => activeTab,
    isBig: () => state.big_map === true,
    requestMapRender: () => { renderMapOnly(); }
  };
  if (window.GenomaAccountUI && typeof window.GenomaAccountUI.create === 'function') {
    try {
      accountUI = window.GenomaAccountUI.create(uiBridge);
    } catch (err) {
      accountUI = null;
      console.error('account-ui init failed', err);
    }
  }
  if (window.GenomaMarketUI && typeof window.GenomaMarketUI.create === 'function') {
    try {
      marketUI = window.GenomaMarketUI.create(uiBridge);
    } catch (err) {
      marketUI = null;
      console.error('market-ui init failed', err);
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
  if (el.toggleHeatmap) el.toggleHeatmap.addEventListener('click', onHeatmapToggle);
  syncHeatBrightnessUi();
  if (el.heatBrightness) el.heatBrightness.addEventListener('input', onHeatBrightnessInput);
  // Right-settings sub-panels (heat brightness/minimap + ally icons/labels).
  if (el.heatMinimap) el.heatMinimap.addEventListener('click', onHeatMinimapToggle);
  if (el.heatBrMenu) el.heatBrMenu.addEventListener('input', onHeatBrMenuInput);
  if (el.heatBrMini) el.heatBrMini.addEventListener('input', onHeatBrMiniInput);
  if (el.allyIconSize) el.allyIconSize.addEventListener('input', onAllyIconSizeInput);
  if (el.allyLabelSize) el.allyLabelSize.addEventListener('input', onAllyLabelSizeInput);
  if (el.miniIconSize) el.miniIconSize.addEventListener('input', onMiniIconSizeInput);
  if (el.miniLabelsToggle) el.miniLabelsToggle.addEventListener('click', onMiniLabelsToggle);
  if (el.miniLabelSize) el.miniLabelSize.addEventListener('input', onMiniLabelSizeInput);
  if (el.notifyDuration) el.notifyDuration.addEventListener('input', onNotifyDurationInput);
  if (el.heatLegend) {
    // The legend lives inside the map view: never let slider drags, clicks or
    // wheel over it start map panning/zooming.
    el.heatLegend.addEventListener('pointerdown', (event) => event.stopPropagation());
    el.heatLegend.addEventListener('mousedown', (event) => event.stopPropagation());
    el.heatLegend.addEventListener('click', (event) => event.stopPropagation());
    el.heatLegend.addEventListener('dblclick', (event) => event.stopPropagation());
    el.heatLegend.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });
  }
  el.infoTeleport.addEventListener('click', onTeleportClick);
  if (el.allyWrite) el.allyWrite.addEventListener('click', onAllyWrite);
  el.exitBtn.addEventListener('click', () => sendCommand('close_big_map', {}));
  el.tabs.forEach((button) => {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
  });
  el.growthSlider.addEventListener('input', onGrowthSlider);
  el.growthInput.addEventListener('input', onGrowthInput);
  growthPresets.forEach((button) => {
    button.addEventListener('click', onGrowthPreset);
  });
  el.growthPlanConfirm.addEventListener('click', onGrowthConfirm);
  el.growthPlanClear.addEventListener('click', onGrowthClear);
  el.growthToggle.addEventListener('click', onGrowthPause);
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
      } else {
        // While typing, Escape only leaves the field (blur → set_typing false)
        // instead of closing the menu. An open custom dropdown already handled
        // Escape earlier in capture phase and stopped propagation.
        const focused = document.activeElement;
        if (isEditableTarget(focused)) {
          event.preventDefault();
          try { focused.blur(); } catch (err) { /* ignore */ }
        }
      }
    }
  });
  // TASK-59: typing state tracking + focus assist. Focusin/focusout bubble
  // from every input/textarea (account chat, market search/price, growth…).
  document.addEventListener('focusin', onUiFocusIn);
  document.addEventListener('focusout', onUiFocusOut);
  window.addEventListener('blur', onUiWindowBlur);
  window.addEventListener('focus', onUiWindowFocus);
  // Any real pointer/key input inside the open menu asks main to bring the
  // menu window to the OS foreground (optional overlay.ensureFocus API).
  // Click-through minimap/editor mode is never touched.
  document.addEventListener('pointerdown', () => requestEnsureFocus(), true);
  window.addEventListener('keydown', () => requestEnsureFocus(), true);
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
    document.fonts.ready.then(() => {
      // Fonts arrived: label sizes may differ from the first measurement, so
      // invalidate the cached widths and re-measure once.
      for (const record of labelRecords) {
        record.w = 0;
        record.h = 0;
      }
      scheduleHintMeasure();
      if (state.big_map) renderMapOnly();
    }).catch(() => {});
  }
  // Smooth client-side timer animation (card revert + teleport request TTL).
  setInterval(() => {
    if (state.big_map) smoothTick();
  }, 100);

  sampleMotion(performance.now());
  syncLiveViewOnApply();
  render();
  ensureAnimLoop();
  syncFeatureModules(false);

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
    },
    get tab() {
      return activeTab;
    },
    get view() {
      return { left: liveView.left, top: liveView.top, zoom: liveView.zoom };
    },
    get anims() {
      return anims;
    },
    get labelsRebuilt() {
      return labelRebuildCount;
    },
    get heatmap() {
      return { key: heatKey, shown: heatShown, pending: heatPending };
    },
    get uiPrefs() {
      return Object.assign({}, uiPrefs);
    },
    get heatBrightness() {
      return heatBrightness;
    },
    get growthDraft() {
      return { target: growthTarget, dirty: growthDraftDirty, localUntil: growthLocalUntil };
    },
    get miniView() {
      return Object.assign({}, state.mini);
    },
    get menuView() {
      return Object.assign({}, state.menu_view);
    },
    get sentView() {
      return sentView ? Object.assign({}, sentView) : null;
    },
    get notifications() {
      return { duration: notifyServerDuration(), draft: notifyDraft };
    },
    get accountUI() {
      return accountUI;
    },
    get marketUI() {
      return marketUI;
    },
    get typing() {
      return { active: typingActive, sends: typingSends };
    },
    get ensureFocusCalls() {
      return ensureFocusSends;
    }
  };
})();
