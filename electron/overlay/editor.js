/*
 * GenomaMap overlay — full-screen GUI editor (beta redesign).
 *
 * Every overlay panel (map / HUD / killfeed / teleport notice / menu hint) is
 * always drawn and editable here, even when it is disabled in the overlays
 * (then it gets a muted dashed frame and a "СКРЫТ" chip). Clicking a box opens
 * the bottom settings bar; dragging a box moves it and dragging a handle
 * resizes it. Every change is applied optimistically and sent to main through
 * window.genoma.editor (setBounds / setStyle / select / setSnap / resetElement
 * / close). Older preloads that miss a method keep working: every call is
 * optional, local interaction still renders.
 *
 * Alignment modes:
 *   grid  — "Жёсткая сетка": x/y/width/height rounded to grid_size, grid shown;
 *   smart — "Свободная": magnetic snapping to other panels' edges/centres with
 *           guides; when both axes lock onto the same panel on drop, the child
 *           gets attach {to, dx, dy}; moving the parent drags attached children,
 *           dragging a child directly detaches it;
 *   free  — "Полностью свободная": no grid, no snapping, no attachments used.
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.editor ? window.genoma.editor : null;

  /* ------------------------------------------------------------------- DOM */

  const el = {
    stage: document.getElementById('stage'),
    dim: document.getElementById('dim-layer'),
    grid: document.getElementById('grid-overlay'),
    boxes: document.getElementById('boxes'),
    links: document.getElementById('links'),
    guides: document.getElementById('guides'),
    chrome: document.getElementById('chrome'),
    modeHint: document.getElementById('mode-hint'),
    snapGroup: document.getElementById('snap-group'),
    snapBtns: Array.from(document.querySelectorAll('.snap-btn[data-snap-mode]')),
    snapGrid: document.getElementById('snap-grid'),
    snapSmart: document.getElementById('snap-smart'),
    snapFree: document.getElementById('snap-free'),
    gridStep: document.getElementById('grid-step'),
    gridSizeSelect: document.getElementById('grid-size'),
    done: document.getElementById('done'),
    settingsBar: document.getElementById('settings-bar'),
    optDot: document.getElementById('opt-dot'),
    optTitle: document.getElementById('opt-title'),
    optBadge: document.getElementById('opt-badge'),
    optHiddenBadge: document.getElementById('opt-hidden-badge'),
    optAttachBadge: document.getElementById('opt-attach-badge'),
    optAttachInfo: document.getElementById('opt-attach-info'),
    optAttachParent: document.getElementById('opt-attach-parent'),
    optDetach: document.getElementById('opt-detach'),
    optReset: document.getElementById('opt-reset'),
    optEnabled: document.getElementById('opt-enabled'),
    optX: document.getElementById('opt-x'),
    optY: document.getElementById('opt-y'),
    optWidth: document.getElementById('opt-width'),
    optHeight: document.getElementById('opt-height'),
    optScaleRange: document.getElementById('opt-scale-range'),
    optScaleNum: document.getElementById('opt-scale-num'),
    optOpacityRange: document.getElementById('opt-opacity-range'),
    optOpacityNum: document.getElementById('opt-opacity-num'),
    optColor: document.getElementById('opt-color'),
    optColorHex: document.getElementById('opt-color-hex'),
    optColorState: document.getElementById('opt-color-state'),
    optColorReset: document.getElementById('opt-color-reset')
  };

  const geomInputs = {
    x: el.optX,
    y: el.optY,
    width: el.optWidth,
    height: el.optHeight
  };
  const geomFields = {
    x: document.getElementById('field-x'),
    y: document.getElementById('field-y'),
    width: document.getElementById('field-width'),
    height: document.getElementById('field-height')
  };

  const CURSORS = {
    n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
    ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize'
  };
  const SNAP_MODES = ['grid', 'smart', 'free'];
  const GRID_STEPS = [8, 16, 32];
  const DEFAULT_GRID = 16;
  const SMART_SNAP_THRESHOLD = 8;
  const PANEL_FALLBACK_LABELS = {
    map: 'КАРТА',
    hud: 'HUD',
    killfeed: 'КИЛЛ-ФИД',
    teleport: 'УВЕДОМЛЕНИЕ О ТЕЛЕПОРТЕ',
    hint: 'ПОДСКАЗКА МЕНЮ'
  };
  const DEFAULT_COLORS = {
    map: '#a855f7',
    hud: '#a855f7',
    killfeed: '#ff4d67',
    teleport: '#a855f7',
    hint: '#a855f7'
  };
  /* How long an optimistic value is kept when main has not echoed it yet. */
  const PENDING_TTL = 2500;
  const PENDING_RECT_TTL = 1800;

  /* ----------------------------------------------------------------- state */

  let view = {
    origin: { x: 0, y: 0 },
    workArea: { x: 0, y: 0, width: 0, height: 0 },
    snapMode: 'free',
    gridSize: DEFAULT_GRID,
    selected: null,
    panels: []
  };
  let selectedId = null;
  let lastStateSelected;
  let lastBarPanelId = null;
  let active = null;

  const boxNodes = new Map();
  const debugEvents = [];
  const apiCalls = [];
  /* Optimistic guards against late/stale echoes from main. */
  const pendingStyle = new Map();   // id -> { patch, at }
  const pendingAttach = new Map();  // id -> { value: attach|null, at }
  const pendingRects = new Map();   // id -> { rect, at }
  let pendingSnap = null;           // { mode, gridSize, at }

  /* Throttled setBounds queue (intermediate drag updates). */
  const pendingBounds = new Map();
  let sendFrame = 0;

  /* Render caches. */
  let lastDimHtml = '';
  let dimFrame = 0;
  let lastLinksHtml = '';
  let lastGuidesKey = '';
  let lastHintHtml = '';

  /* ---------------------------------------------------------------- helpers */

  function dbg(entry) {
    debugEvents.push(entry);
    if (debugEvents.length > 400) debugEvents.shift();
  }

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function mod(value, divisor) {
    const d = divisor > 0 ? divisor : 1;
    return ((value % d) + d) % d;
  }

  function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function cloneJson(value) {
    try {
      return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    } catch (_err) {
      return value;
    }
  }

  function toFinite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function roundToGrid(value, grid) {
    const g = Number.isFinite(grid) && grid > 0 ? grid : DEFAULT_GRID;
    return Math.round(value / g) * g;
  }

  function normalizeHex(value) {
    if (typeof value !== 'string') return null;
    let v = value.trim().toLowerCase();
    if (!v) return null;
    if (v[0] !== '#') v = '#' + v;
    if (/^#[0-9a-f]{3}$/.test(v)) {
      v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    }
    return /^#[0-9a-f]{6}$/.test(v) ? v : null;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function rectEquals(a, b) {
    if (!a || !b) return false;
    return Math.abs(a.x - b.x) < 0.51 && Math.abs(a.y - b.y) < 0.51
      && Math.abs(a.width - b.width) < 0.51 && Math.abs(a.height - b.height) < 0.51;
  }

  function attachEquals(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    return a.to === b.to && Math.abs(a.dx - b.dx) < 0.51 && Math.abs(a.dy - b.dy) < 0.51;
  }

  function isEntryFresh(entry, ttl) {
    return Boolean(entry) && (Date.now() - entry.at) < ttl;
  }

  function isDisabled(panel) {
    const app = panel.appearance || {};
    return app.disabled === true || app.enabled === false;
  }

  function panelById(id) {
    return view.panels.find((panel) => panel.id === id) || null;
  }

  function selectedPanel() {
    return selectedId ? panelById(selectedId) : null;
  }

  function localRect(panel) {
    return {
      x: panel.x - view.origin.x,
      y: panel.y - view.origin.y,
      width: panel.width,
      height: panel.height
    };
  }

  function workArea() {
    const wa = view.workArea;
    const width = wa.width > 0 ? wa.width : (window.innerWidth || 1);
    const height = wa.height > 0 ? wa.height : (window.innerHeight || 1);
    return { x: wa.x || 0, y: wa.y || 0, width, height };
  }

  function clampPos(x, y, width, height) {
    const wa = workArea();
    const minX = wa.x;
    const maxX = Math.max(wa.x, wa.x + wa.width - width);
    const minY = wa.y;
    const maxY = Math.max(wa.y, wa.y + wa.height - height);
    return {
      x: Math.round(clamp(Math.round(x), minX, maxX)),
      y: Math.round(clamp(Math.round(y), minY, maxY))
    };
  }

  function clampRect(rect) {
    const pos = clampPos(rect.x, rect.y, rect.width, rect.height);
    return { x: pos.x, y: pos.y, width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  /* The menu hint is positioned by main through fx/fy in 0..1 relative to the
     map, so its reachable absolute rect is limited to the map's square (and to
     the work area). Clamping here keeps optimistic drags identical to the
     bounds main echoes back. */
  function clampHintPos(x, y, width, height) {
    const wa = workArea();
    const map = panelById('map');
    if (!map) return clampPos(x, y, width, height);
    const loX = Math.max(wa.x, Math.round(map.x - width / 2));
    const hiX = Math.min(Math.round(wa.x + wa.width - width), Math.round(map.x + map.width - width / 2));
    const loY = Math.max(wa.y, Math.round(map.y));
    const hiY = Math.min(Math.round(wa.y + wa.height - height), Math.round(map.y + map.width));
    const fallbackX = clampPos(x, y, width, height);
    const outX = hiX >= loX ? clamp(Math.round(x), loX, hiX) : fallbackX.x;
    const outY = hiY >= loY ? clamp(Math.round(y), loY, hiY) : fallbackX.y;
    return { x: outX, y: outY };
  }

  function clampPanelPos(panel, x, y, width, height) {
    if (panel && panel.id === 'hint') return clampHintPos(x, y, width, height);
    return clampPos(x, y, width, height);
  }

  function clampPanelRect(panel, rect) {
    const pos = clampPanelPos(panel, rect.x, rect.y, rect.width, rect.height);
    return { x: pos.x, y: pos.y, width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  function handleAxes(handle) {
    return {
      ax: handle.indexOf('e') >= 0 ? 1 : (handle.indexOf('w') >= 0 ? -1 : 0),
      ay: handle.indexOf('s') >= 0 ? 1 : (handle.indexOf('n') >= 0 ? -1 : 0)
    };
  }

  /* Which geometry fields may be edited for a panel type. */
  function capabilities(panel) {
    const handles = Array.isArray(panel.handles) ? panel.handles : [];
    const canResize = panel.resizable !== false && handles.length > 0;
    const isSquare = panel.square === true;
    const autoHeight = panel.id === 'hud' || panel.id === 'killfeed';
    const canMove = panel.movable !== false;
    return {
      xEdit: canMove,
      yEdit: canMove,
      wEdit: canResize && handles.some((h) => h.indexOf('e') >= 0 || h.indexOf('w') >= 0),
      hEdit: canResize && !autoHeight && (isSquare || handles.some((h) => h.indexOf('n') >= 0 || h.indexOf('s') >= 0)),
      isSquare,
      autoHeight
    };
  }

  /* ------------------------------------------------------------- API bridge */

  function callApi(name, ...args) {
    apiCalls.push({ name, args: args.map(cloneJson), at: Date.now() });
    if (apiCalls.length > 400) apiCalls.shift();
    if (!api || typeof api[name] !== 'function') return undefined;
    try {
      return api[name](...args);
    } catch (err) {
      dbg({ t: 'api-error', name, message: String((err && err.message) || err) });
      return undefined;
    }
  }

  function hasApi(name) {
    return Boolean(api && typeof api[name] === 'function');
  }

  /* ------------------------------------------------------------- normalize */

  function normalizeAttach(value) {
    if (!value || typeof value !== 'object') return null;
    const to = String(value.to || '').trim();
    if (!to) return null;
    const dx = Number(value.dx);
    const dy = Number(value.dy);
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
    return { to, dx: Math.round(dx), dy: Math.round(dy) };
  }

  function normalizePanel(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = String(raw.id || '').trim();
    if (!id) return null;
    const handles = Array.isArray(raw.handles)
      ? raw.handles.filter((h) => typeof h === 'string' && /^(n|s|e|w|ne|nw|se|sw)$/.test(h))
      : [];
    const rawApp = raw.appearance && typeof raw.appearance === 'object' ? raw.appearance : {};
    const defaultColor = normalizeHex(rawApp.defaultColor)
      || normalizeHex(DEFAULT_COLORS[id])
      || '#a855f7';
    const color = normalizeHex(rawApp.color) || defaultColor;
    const scaleRaw = Number(rawApp.scale);
    const opacityRaw = Number(rawApp.opacity);
    const scale = Number.isFinite(scaleRaw) ? clamp(Math.round(scaleRaw), 50, 200) : 100;
    const opacity = Number.isFinite(opacityRaw) ? clamp(Math.round(opacityRaw), 20, 100) : 100;
    const disabled = typeof rawApp.disabled === 'boolean' ? rawApp.disabled : rawApp.enabled === false;
    const enabled = typeof rawApp.enabled === 'boolean' ? rawApp.enabled : !disabled;
    const customColor = typeof rawApp.customColor === 'boolean'
      ? rawApp.customColor
      : color.toLowerCase() !== defaultColor.toLowerCase();
    const minWidth = Math.max(1, toFinite(raw.minWidth, 120));
    const maxWidth = Math.max(minWidth, toFinite(raw.maxWidth, 2000));
    const minHeight = Math.max(1, toFinite(raw.minHeight, 32));
    const maxHeight = Math.max(minHeight, toFinite(raw.maxHeight, 2000));
    const caption = Math.max(0, toFinite(raw.caption, 0));
    const width = Math.max(1, toFinite(raw.width, minWidth));
    const height = Math.max(1, toFinite(raw.height, minHeight));
    const label = typeof raw.label === 'string' && raw.label.trim()
      ? raw.label
      : (PANEL_FALLBACK_LABELS[id] || id.toUpperCase());
    const badge = raw.badge == null ? '' : String(raw.badge);
    const movable = raw.movable !== false;
    const resizable = typeof raw.resizable === 'boolean' ? raw.resizable : handles.length > 0;
    return {
      id,
      label,
      square: raw.square === true,
      x: Math.round(toFinite(raw.x, 0)),
      y: Math.round(toFinite(raw.y, 0)),
      width: Math.round(width),
      height: Math.round(height),
      minWidth,
      maxWidth,
      minHeight,
      maxHeight,
      caption,
      handles,
      movable,
      resizable,
      badge,
      appearance: { enabled, disabled, scale, opacity, color, customColor, defaultColor },
      attach: normalizeAttach(raw.attach)
    };
  }

  function normalizePayload(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const origin = source.origin && typeof source.origin === 'object'
      ? { x: toFinite(source.origin.x, 0), y: toFinite(source.origin.y, 0) }
      : { x: 0, y: 0 };
    const wa = source.workArea && typeof source.workArea === 'object' ? source.workArea : null;
    const workAreaNorm = wa
      ? {
        x: toFinite(wa.x, 0),
        y: toFinite(wa.y, 0),
        width: toFinite(wa.width, window.innerWidth || 1),
        height: toFinite(wa.height, window.innerHeight || 1)
      }
      : { x: 0, y: 0, width: window.innerWidth || 1, height: window.innerHeight || 1 };
    const snapMode = SNAP_MODES.indexOf(source.snap_mode) >= 0 ? source.snap_mode : 'free';
    const gridSize = clamp(Math.round(toFinite(source.grid_size, DEFAULT_GRID)), 4, 64);
    const panels = (Array.isArray(source.panels) ? source.panels : [])
      .map(normalizePanel)
      .filter(Boolean);
    let selected = null;
    if (typeof source.selected === 'string' && panels.some((panel) => panel.id === source.selected)) {
      selected = source.selected;
    } else if (!hasOwn(source, 'selected') && panels.length) {
      /* Older payloads had no root.selected: keep the bar usable. */
      selected = panels.some((panel) => panel.id === 'map') ? 'map' : panels[0].id;
    }
    return { origin, workArea: workAreaNorm, snapMode, gridSize, selected, panels };
  }

  /* -------------------------------------------------------- pending guards */

  function holdRect(id, rect) {
    pendingRects.set(id, {
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      at: Date.now()
    });
  }

  function clearPending(id) {
    pendingStyle.delete(id);
    pendingAttach.delete(id);
    pendingRects.delete(id);
  }

  /* ------------------------------------------------------------- rendering */

  function subtractRect(rect, hole) {
    const left = Math.max(rect.x, hole.x);
    const top = Math.max(rect.y, hole.y);
    const right = Math.min(rect.x + rect.width, hole.x + hole.width);
    const bottom = Math.min(rect.y + rect.height, hole.y + hole.height);
    if (right <= left || bottom <= top) return [rect];
    const out = [];
    if (hole.y > rect.y) {
      out.push({ x: rect.x, y: rect.y, width: rect.width, height: hole.y - rect.y });
    }
    const rectBottom = rect.y + rect.height;
    if (hole.y + hole.height < rectBottom) {
      out.push({
        x: rect.x,
        y: hole.y + hole.height,
        width: rect.width,
        height: rectBottom - (hole.y + hole.height)
      });
    }
    if (hole.x > rect.x) {
      out.push({ x: rect.x, y: top, width: hole.x - rect.x, height: bottom - top });
    }
    const rectRight = rect.x + rect.width;
    if (hole.x + hole.width < rectRight) {
      out.push({
        x: hole.x + hole.width,
        y: top,
        width: rectRight - (hole.x + hole.width),
        height: bottom - top
      });
    }
    return out.filter((part) => part.width > 0 && part.height > 0);
  }

  function renderDim() {
    if (dimFrame) return;
    dimFrame = requestAnimationFrame(() => {
      dimFrame = 0;
      let rects = [{ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }];
      for (const panel of view.panels) {
        const rect = localRect(panel);
        // A one-pixel bleed keeps the window border from being clipped by the dim.
        const hole = {
          x: rect.x - 1,
          y: rect.y - 1,
          width: rect.width + 2,
          height: rect.height + 2
        };
        const next = [];
        for (const part of rects) {
          for (const piece of subtractRect(part, hole)) next.push(piece);
        }
        rects = next;
      }
      const html = rects.map((rect) => {
        const x = Math.round(rect.x);
        const y = Math.round(rect.y);
        const width = Math.ceil(rect.width);
        const height = Math.ceil(rect.height);
        return `<div class="dim" style="left:${x}px;top:${y}px;width:${width}px;height:${height}px"></div>`;
      }).join('');
      if (html !== lastDimHtml) {
        lastDimHtml = html;
        el.dim.innerHTML = html;
      }
    });
  }

  function renderGrid() {
    const on = view.snapMode === 'grid';
    el.grid.classList.toggle('show', on);
    if (!on) return;
    const g = view.gridSize || DEFAULT_GRID;
    el.grid.style.backgroundSize = g + 'px ' + g + 'px';
    el.grid.style.backgroundPosition = mod(-view.origin.x, g) + 'px ' + mod(-view.origin.y, g) + 'px';
    el.grid.dataset.gridSize = String(g);
  }

  function effectiveAttachForRender(panel) {
    if (active && active.id === panel.id && active.attachCandidate) {
      return { attach: active.attachCandidate, pending: true };
    }
    return { attach: panel.attach, pending: false };
  }

  function renderBoxes() {
    const seen = new Set();
    const smart = view.snapMode === 'smart';
    for (const panel of view.panels) {
      seen.add(panel.id);
      let node = boxNodes.get(panel.id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'panel-box';
        node.dataset.panelId = panel.id;
        node.innerHTML = '<div class="panel-chip"><span class="chip-dot"></span>'
          + '<span class="chip-label"></span><span class="chip-badge"></span>'
          + '<span class="chip-link" data-attach-to=""></span>'
          + '<span class="chip-hidden">СКРЫТ</span></div>';
        el.boxes.appendChild(node);
        boxNodes.set(panel.id, node);
      }
      const rect = localRect(panel);
      node.style.left = rect.x + 'px';
      node.style.top = rect.y + 'px';
      node.style.width = rect.width + 'px';
      node.style.height = rect.height + 'px';

      const disabled = isDisabled(panel);
      const attachInfo = effectiveAttachForRender(panel);
      const attach = attachInfo.attach;
      const parent = attach ? panelById(attach.to) : null;
      const isSelected = selectedId === panel.id;
      node.classList.toggle('active', isSelected);
      node.classList.toggle('disabled', disabled);
      node.classList.toggle('has-attach', Boolean(attach));
      node.classList.toggle('attach-pending', Boolean(attachInfo.pending));
      node.classList.toggle('attach-inactive', Boolean(attach) && !smart);
      node.dataset.attachTo = attach ? attach.to : '';
      node.dataset.disabled = disabled ? 'true' : 'false';
      node.dataset.selected = isSelected ? 'true' : 'false';

      node.querySelector('.chip-label').textContent = panel.label || PANEL_FALLBACK_LABELS[panel.id] || panel.id;
      const rawBadge = String(panel.badge == null ? '' : panel.badge).trim();
      node.querySelector('.chip-badge').textContent = rawBadge && rawBadge.toUpperCase() !== 'СКРЫТ' ? rawBadge : '';
      const linkNode = node.querySelector('.chip-link');
      if (attach) {
        linkNode.textContent = '🔗 ' + (parent ? (parent.label || parent.id) : attach.to);
        linkNode.dataset.attachTo = attach.to;
        linkNode.title = attachInfo.pending ? 'Отпустите, чтобы привязать к этому элементу' : 'Привязан к «' + (parent ? (parent.label || parent.id) : attach.to) + '»';
      } else {
        linkNode.textContent = '';
        linkNode.removeAttribute('data-attach-to');
        linkNode.removeAttribute('title');
      }
      const chip = node.querySelector('.panel-chip');
      if (panel.id === 'hint') {
        /* The hint sits on top of the map, under the map's own chip: draw its
           chip just below the thin hint box so the two labels never collide. */
        const fitsBelow = rect.y + rect.height + 36 <= window.innerHeight;
        chip.style.top = fitsBelow ? (rect.height + 6) + 'px' : '-30px';
      } else {
        chip.style.top = rect.y < 40 ? '2px' : '-30px';
      }

      const wanted = new Set(Array.isArray(panel.handles) ? panel.handles : []);
      for (const handle of wanted) {
        const selector = '.handle[data-handle="' + handle + '"]';
        let handleNode = node.querySelector(selector);
        if (!handleNode) {
          handleNode = document.createElement('span');
          handleNode.className = 'handle';
          handleNode.dataset.handle = handle;
          handleNode.dataset.panelId = panel.id;
          handleNode.dataset.testid = 'handle-' + panel.id + '-' + handle;
          node.appendChild(handleNode);
        }
      }
      node.querySelectorAll('.handle').forEach((handleNode) => {
        if (!wanted.has(handleNode.dataset.handle)) handleNode.remove();
      });
    }
    for (const [id, node] of boxNodes) {
      if (seen.has(id)) continue;
      node.remove();
      boxNodes.delete(id);
    }
  }

  function renderLinks() {
    const parts = [];
    for (const panel of view.panels) {
      const info = effectiveAttachForRender(panel);
      const attach = info.attach;
      if (!attach) continue;
      const parent = panelById(attach.to);
      if (!parent) continue;
      const x1 = panel.x - view.origin.x + panel.width / 2;
      const y1 = panel.y - view.origin.y + panel.height / 2;
      const x2 = parent.x - view.origin.x + parent.width / 2;
      const y2 = parent.y - view.origin.y + parent.height / 2;
      const cls = 'link-line' + (info.pending ? ' pending' : '') + (view.snapMode === 'smart' ? '' : ' inactive');
      const dotCls = 'link-dot' + (info.pending ? ' pending' : '');
      parts.push(
        '<line class="' + cls + '" data-from="' + escapeHtml(panel.id) + '" data-to="' + escapeHtml(parent.id) + '" '
        + 'x1="' + x1.toFixed(1) + '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '"></line>'
        + '<circle class="' + dotCls + '" data-from="' + escapeHtml(panel.id) + '" cx="' + x1.toFixed(1) + '" cy="' + y1.toFixed(1) + '" r="3.2"></circle>'
        + '<circle class="' + dotCls + '" data-to="' + escapeHtml(parent.id) + '" cx="' + x2.toFixed(1) + '" cy="' + y2.toFixed(1) + '" r="3.2"></circle>'
      );
    }
    const html = parts.join('');
    if (html !== lastLinksHtml) {
      lastLinksHtml = html;
      el.links.innerHTML = html;
    }
    el.links.style.display = html ? '' : 'none';
  }

  function renderGuides() {
    const gx = active && active.guides && active.guides.x != null ? active.guides.x : null;
    const gy = active && active.guides && active.guides.y != null ? active.guides.y : null;
    const key = (gx == null && gy == null) ? '' : (gx == null ? '-' : gx) + '|' + (gy == null ? '-' : gy) + '|' + view.origin.x + '|' + view.origin.y;
    if (key === lastGuidesKey) return;
    lastGuidesKey = key;
    if (!key) {
      el.guides.innerHTML = '';
      return;
    }
    let html = '';
    if (gx != null) {
      html += '<div class="guide guide-x" data-guide="x" data-position="' + gx + '" style="left:' + (gx - view.origin.x) + 'px"></div>';
    }
    if (gy != null) {
      html += '<div class="guide guide-y" data-guide="y" data-position="' + gy + '" style="top:' + (gy - view.origin.y) + 'px"></div>';
    }
    el.guides.innerHTML = html;
  }

  function renderChrome() {
    const mode = view.snapMode;
    el.snapGroup.dataset.mode = mode;
    for (const btn of el.snapBtns) {
      const on = btn.dataset.snapMode === mode;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const gridOn = mode === 'grid';
    el.gridStep.hidden = !gridOn;
    el.gridSizeSelect.disabled = !gridOn;

    const g = view.gridSize;
    let hasOption = false;
    for (const option of Array.from(el.gridSizeSelect.options)) {
      const v = Number(option.value);
      if (v === g) hasOption = true;
      if (!GRID_STEPS.includes(v) && v !== g) option.remove();
    }
    if (!hasOption) {
      const option = document.createElement('option');
      option.value = String(g);
      option.textContent = g + ' px';
      el.gridSizeSelect.appendChild(option);
    }
    if (el.gridSizeSelect.value !== String(g)) el.gridSizeSelect.value = String(g);

    let hintHtml;
    if (mode === 'grid') {
      hintHtml = 'Жёсткая сетка: перемещение и размер округляются к шагу <b>' + g + ' px</b>. Тяните элемент за рамку или ручки.';
    } else if (mode === 'smart') {
      hintHtml = 'Свободная: магнит к краям и центрам других элементов (<b>' + SMART_SNAP_THRESHOLD + ' px</b>). Совпадение X и Y с одним элементом — привязка; родитель тянет привязанных детей.';
    } else {
      hintHtml = 'Полностью свободная: без сетки, магнита и привязок — элементы двигаются как раньше. Кликните по элементу для настроек.';
    }
    if (hintHtml !== lastHintHtml) {
      lastHintHtml = hintHtml;
      el.modeHint.innerHTML = hintHtml;
    }
  }

  function setInputValue(input, value, force) {
    if (!input) return false;
    if (!force && document.activeElement === input) return false;
    const str = String(value);
    if (input.value !== str) input.value = str;
    return true;
  }

  function updateRangeFill(input) {
    if (!input) return;
    const min = Number(input.min);
    const max = Number(input.max);
    const value = Number(input.value);
    const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
    input.style.setProperty('--fill', clamp(pct, 0, 100).toFixed(2) + '%');
  }

  function renderSettings(options) {
    const forceOpt = Boolean(options && options.force);
    const panel = selectedPanel();
    if (!panel) {
      lastBarPanelId = null;
      el.settingsBar.hidden = true;
      el.settingsBar.dataset.selected = '';
      return;
    }
    const force = forceOpt || lastBarPanelId !== panel.id || Boolean(active && active.id === panel.id);
    lastBarPanelId = panel.id;
    el.settingsBar.hidden = false;
    el.settingsBar.dataset.selected = panel.id;

    const app = panel.appearance;
    const disabled = isDisabled(panel);
    const parent = panel.attach ? panelById(panel.attach.to) : null;
    const parentLabel = parent ? (parent.label || parent.id) : (panel.attach ? panel.attach.to : '');

    el.optTitle.textContent = panel.label || PANEL_FALLBACK_LABEL(panel.id);
    const rawBadge = String(panel.badge == null ? '' : panel.badge).trim();
    const badgeText = rawBadge && rawBadge.toUpperCase() !== 'СКРЫТ' ? rawBadge : '';
    el.optBadge.textContent = badgeText;
    el.optBadge.hidden = !badgeText;
    el.optHiddenBadge.hidden = !disabled;
    if (panel.attach) {
      el.optAttachBadge.hidden = false;
      el.optAttachBadge.textContent = '🔗 ' + parentLabel;
      el.optAttachInfo.hidden = false;
      el.optAttachParent.textContent = '«' + parentLabel + '»';
      el.optDetach.hidden = false;
      el.optAttachInfo.title = view.snapMode === 'smart'
        ? 'Элемент следует за родителем при перемещении'
        : 'Привязка сохранена, но используется только в режиме «Свободная»';
    } else {
      el.optAttachBadge.hidden = true;
      el.optAttachBadge.textContent = '';
      el.optAttachInfo.hidden = true;
      el.optAttachInfo.removeAttribute('title');
      el.optDetach.hidden = true;
    }

    /* Visibility toggle */
    el.optEnabled.checked = Boolean(app.enabled);
    el.optEnabled.setAttribute('aria-checked', app.enabled ? 'true' : 'false');
    el.settingsBar.classList.toggle('is-disabled', disabled);

    /* Geometry */
    const cap = capabilities(panel);
    const values = {
      x: Math.round(panel.x),
      y: Math.round(panel.y),
      width: Math.round(panel.width),
      height: Math.round(panel.height)
    };
    const editFlags = { x: cap.xEdit, y: cap.yEdit, width: cap.wEdit, height: cap.hEdit };
    const autoTitles = {
      x: 'Горизонтальная позиция (экранные px)',
      y: 'Вертикальная позиция (экранные px)',
      width: panel.id === 'hint' ? 'Ширина подсказки рассчитывается автоматически' : 'Ширина элемента (px)',
      height: cap.isSquare
        ? 'Высота карты: ширина (размер) + подпись/статы'
        : (cap.autoHeight || panel.id === 'hint' ? 'Высота рассчитывается автоматически по содержимому' : 'Высота элемента (px)')
    };
    for (const field of ['x', 'y', 'width', 'height']) {
      const input = geomInputs[field];
      const editable = Boolean(editFlags[field]);
      setInputValue(input, values[field], force);
      if (input.readOnly === editable) input.readOnly = !editable;
      input.setAttribute('aria-readonly', editable ? 'false' : 'true');
      input.tabIndex = editable ? 0 : -1;
      const wrap = geomFields[field];
      if (wrap) {
        wrap.classList.toggle('is-readonly', !editable);
        wrap.title = editable ? autoTitles[field] : autoTitles[field];
        wrap.dataset.editable = editable ? 'true' : 'false';
      }
    }

    /* Scale */
    const scale = clamp(Math.round(toFinite(app.scale, 100)), 50, 200);
    if (setInputValue(el.optScaleRange, scale, force)) updateRangeFill(el.optScaleRange);
    setInputValue(el.optScaleNum, scale, force);
    el.optScaleRange.title = 'Размер: ' + scale + '% (50–200%)';
    el.optScaleRange.setAttribute('aria-valuetext', scale + '%');

    /* Opacity */
    const opacity = clamp(Math.round(toFinite(app.opacity, 100)), 20, 100);
    if (setInputValue(el.optOpacityRange, opacity, force)) updateRangeFill(el.optOpacityRange);
    setInputValue(el.optOpacityNum, opacity, force);
    el.optOpacityRange.title = 'Прозрачность: ' + opacity + '% (20–100%, 100% — полностью видимый)';
    el.optOpacityRange.setAttribute('aria-valuetext', opacity + '%');

    /* Colour */
    const defaultColor = app.defaultColor || DEFAULT_COLORS[panel.id] || '#a855f7';
    const color = normalizeHex(app.color) || defaultColor;
    if (setInputValue(el.optColor, color, force)) { /* color input already lowercase hex */ }
    setInputValue(el.optColorHex, color, force);
    const customColor = Boolean(app.customColor);
    el.optColorState.textContent = customColor ? 'свой цвет' : 'по умолчанию';
    el.optColorState.dataset.custom = customColor ? 'true' : 'false';
    el.optColorState.classList.toggle('is-custom', customColor);
    el.optColorState.title = customColor
      ? 'Свой цвет: ' + color + '. По умолчанию: ' + defaultColor
      : 'Цвет по умолчанию: ' + defaultColor;
    el.optColor.title = 'Выбрать цвет (по умолчанию ' + defaultColor + ')';
    el.optColorHex.title = 'HEX-цвет (по умолчанию ' + defaultColor + ')';
    el.settingsBar.style.setProperty('--bar-default-color', defaultColor);
  }

  function PANEL_FALLBACK_LABEL(id) {
    return PANEL_FALLBACK_LABELS[id] || String(id || '').toUpperCase();
  }

  function render() {
    renderDim();
    renderGrid();
    renderBoxes();
    renderLinks();
    renderGuides();
    renderChrome();
    renderSettings();
  }

  /* -------------------------------------------------------- optimistic style */

  function optimisticStyle(id, patch) {
    const panel = panelById(id);
    if (!panel) return;
    const app = panel.appearance;
    if (hasOwn(patch, 'scale')) {
      app.scale = clamp(Math.round(toFinite(patch.scale, app.scale)), 50, 200);
    }
    if (hasOwn(patch, 'opacity')) {
      app.opacity = clamp(Math.round(toFinite(patch.opacity, app.opacity)), 20, 100);
    }
    if (hasOwn(patch, 'color')) {
      if (patch.color === null) {
        app.color = app.defaultColor || DEFAULT_COLORS[panel.id] || '#a855f7';
        app.customColor = false;
      } else {
        const hex = normalizeHex(patch.color);
        if (hex) {
          app.color = hex;
          app.customColor = true;
        }
      }
    }
    if (hasOwn(patch, 'enabled')) {
      app.enabled = Boolean(patch.enabled);
      app.disabled = !app.enabled;
    }
    if (!hasOwn(patch, 'enabled')) {
      const entry = pendingStyle.get(id) || { patch: {}, at: 0 };
      Object.assign(entry.patch, cloneJson(patch));
      entry.at = Date.now();
      pendingStyle.set(id, entry);
    }
    dbg({ t: 'style', id, patch: cloneJson(patch) });
    render();
  }

  function sendStyle(id, patch) {
    optimisticStyle(id, patch);
    callApi('setStyle', id, patch);
  }

  /* ----------------------------------------------------------- style events */

  function applyScale(value) {
    const panel = selectedPanel();
    if (!panel) return;
    const raw = Number(value);
    const v = clamp(Math.round(Number.isFinite(raw) ? raw : 100), 50, 200);
    sendStyle(panel.id, { scale: v });
  }

  function onScaleRangeInput(event) {
    applyScale(event.target.value);
    updateRangeFill(event.target);
  }

  function onScaleRangeChange(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const v = clamp(Math.round(toFinite(event.target.value, 100)), 50, 200);
    updateRangeFill(event.target);
    if (panel.appearance.scale === v) return; // already applied live by "input"
    applyScale(v);
  }

  function onScaleNumInput(event) {
    const raw = String(event.target.value).trim();
    if (raw === '') return;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 50 || v > 200) return;
    applyScale(v);
  }

  function onScaleNumChange(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const raw = Number(String(event.target.value).trim());
    if (!Number.isFinite(raw)) {
      renderSettings({ force: true });
      return;
    }
    if (panel.appearance.scale === clamp(Math.round(raw), 50, 200)) {
      /* Already applied live by the "input" event. */
      renderSettings({ force: true });
      return;
    }
    applyScale(raw);
    renderSettings({ force: true });
  }

  function applyOpacity(value) {
    const panel = selectedPanel();
    if (!panel) return;
    const raw = Number(value);
    const v = clamp(Math.round(Number.isFinite(raw) ? raw : 100), 20, 100);
    sendStyle(panel.id, { opacity: v });
  }

  function onOpacityRangeInput(event) {
    applyOpacity(event.target.value);
    updateRangeFill(event.target);
  }

  function onOpacityRangeChange(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const v = clamp(Math.round(toFinite(event.target.value, 100)), 20, 100);
    updateRangeFill(event.target);
    if (panel.appearance.opacity === v) return; // already applied live by "input"
    applyOpacity(v);
  }

  function onOpacityNumInput(event) {
    const raw = String(event.target.value).trim();
    if (raw === '') return;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 20 || v > 100) return;
    applyOpacity(v);
  }

  function onOpacityNumChange(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const raw = Number(String(event.target.value).trim());
    if (!Number.isFinite(raw)) {
      renderSettings({ force: true });
      return;
    }
    if (panel.appearance.opacity === clamp(Math.round(raw), 20, 100)) {
      /* Already applied live by the "input" event. */
      renderSettings({ force: true });
      return;
    }
    applyOpacity(raw);
    renderSettings({ force: true });
  }

  function applyColor(color, options) {
    const panel = selectedPanel();
    if (!panel) return;
    let value = null;
    if (color !== null) {
      value = normalizeHex(color);
      if (!value) return;
    }
    if (options && options.fromChange && value !== null) {
      const app = panel.appearance;
      if (app.customColor === true && String(app.color || '').toLowerCase() === value) {
        renderSettings({ force: false });
        return;
      }
    }
    sendStyle(panel.id, { color: value });
  }

  function onColorInput(event) {
    applyColor(event.target.value);
  }

  function onColorChange(event) {
    applyColor(event.target.value, { fromChange: true });
  }

  function onHexInput(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const hex = normalizeHex(event.target.value);
    if (!hex) return; // partially typed value: wait for "change"
    if (panel.appearance.customColor === true && String(panel.appearance.color || '').toLowerCase() === hex) return;
    applyColor(hex);
  }

  function onHexChange(event) {
    const panel = selectedPanel();
    if (!panel) return;
    const hex = normalizeHex(event.target.value);
    if (!hex) {
      renderSettings({ force: true });
      return;
    }
    if (panel.appearance.customColor === true && String(panel.appearance.color || '').toLowerCase() === hex) {
      /* Already applied live by the "input" event. */
      renderSettings({ force: true });
      return;
    }
    applyColor(hex);
    renderSettings({ force: true });
  }

  function onColorReset() {
    const panel = selectedPanel();
    if (!panel) return;
    sendStyle(panel.id, { color: null });
    renderSettings({ force: true });
    dbg({ t: 'color-reset', id: panel.id });
  }

  /* -------------------------------------------------------------- geometry */

  function rectFromField(panel, field, value) {
    const cap = capabilities(panel);
    let rect = { x: panel.x, y: panel.y, width: panel.width, height: panel.height };
    if (field === 'x') {
      if (!cap.xEdit) return null;
      rect.x = value;
    } else if (field === 'y') {
      if (!cap.yEdit) return null;
      rect.y = value;
    } else if (field === 'width') {
      if (!cap.wEdit) return null;
      if (cap.isSquare) {
        const size = clamp(Math.round(value), panel.minWidth, panel.maxWidth);
        rect.width = size;
        rect.height = size + (panel.caption || 0);
      } else {
        rect.width = clamp(Math.round(value), panel.minWidth, panel.maxWidth);
      }
    } else if (field === 'height') {
      if (!cap.hEdit) return null;
      if (cap.isSquare) {
        const size = clamp(Math.round(value - (panel.caption || 0)), panel.minWidth, panel.maxWidth);
        rect.width = size;
        rect.height = size + (panel.caption || 0);
      } else {
        rect.height = clamp(Math.round(value), panel.minHeight, panel.maxHeight);
      }
    } else {
      return null;
    }
    rect.width = Math.max(1, Math.round(rect.width));
    rect.height = Math.max(1, Math.round(rect.height));
    if (panel.id === 'hint') return clampPanelRect(panel, rect);
    return clampRect(rect);
  }

  /* Keep attach offsets of children consistent with the parent's new rect
     (children stay in place; only the stored dx/dy are updated). */
  function reconcileChildren(parent, parentRect, options) {
    const send = !options || options.send !== false;
    for (const child of view.panels) {
      if (child.id === parent.id) continue;
      if (!child.attach || child.attach.to !== parent.id) continue;
      const nextAttach = { to: parent.id, dx: child.x - parentRect.x, dy: child.y - parentRect.y };
      if (attachEquals(child.attach, nextAttach)) continue;
      child.attach = nextAttach;
      pendingAttach.set(child.id, { value: attachOf(nextAttach), at: Date.now() });
      if (send) {
        callApi('setBounds', child.id, {
          x: Math.round(child.x),
          y: Math.round(child.y),
          width: Math.round(child.width),
          height: Math.round(child.height),
          final: true,
          attach: attachOf(nextAttach)
        });
        dbg({ t: 'attach-reconcile', id: child.id, attach: attachOf(nextAttach) });
      }
    }
  }

  function attachOf(value) {
    return value ? { to: value.to, dx: Math.round(value.dx), dy: Math.round(value.dy) } : null;
  }

  function applyGeometryEdit(field, value) {
    const panel = selectedPanel();
    if (!panel) return null;
    const rect = rectFromField(panel, field, value);
    if (!rect) {
      renderSettings({ force: true });
      return null;
    }
    const previousAttach = panel.attach ? attachOf(panel.attach) : null;
    const wasAttached = Boolean(previousAttach);
    panel.x = rect.x;
    panel.y = rect.y;
    panel.width = rect.width;
    panel.height = rect.height;

    const payload = {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      final: true
    };
    let attachForPanel; // undefined = do not send the key
    let detach = false;

    if (previousAttach) {
      if (field === 'x' || field === 'y') {
        /* Manually moving an attached child detaches it, exactly like dragging. */
        panel.attach = null;
        attachForPanel = null;
        detach = true;
        pendingAttach.set(panel.id, { value: null, at: Date.now() });
      } else {
        const parent = panelById(previousAttach.to);
        const nextAttach = parent
          ? attachOf({ to: parent.id, dx: rect.x - parent.x, dy: rect.y - parent.y })
          : previousAttach;
        panel.attach = nextAttach;
        attachForPanel = nextAttach;
        pendingAttach.set(panel.id, { value: nextAttach, at: Date.now() });
      }
    }
    if (attachForPanel !== undefined) payload.attach = attachForPanel;
    if (detach) payload.detach = true;

    holdRect(panel.id, rect);
    callApi('setBounds', panel.id, payload);
    dbg({
      t: 'input', id: panel.id, field, value: Math.round(value), rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      attach: attachForPanel === undefined ? undefined : attachForPanel
    });

    /* If this panel is a parent, children stay put but their offsets are refreshed. */
    reconcileChildren(panel, rect, { send: true });

    render();
    renderSettings({ force: true });
    return rect;
  }

  function onGeomChange(field, event) {
    const panel = selectedPanel();
    if (!panel) return;
    const cap = capabilities(panel);
    const editable = field === 'x' ? cap.xEdit : field === 'y' ? cap.yEdit : field === 'width' ? cap.wEdit : cap.hEdit;
    if (!editable) {
      renderSettings({ force: true });
      return;
    }
    const rawText = String(event.target.value).trim().replace(',', '.');
    const raw = Number(rawText);
    if (rawText === '' || !Number.isFinite(raw)) {
      renderSettings({ force: true });
      return;
    }
    applyGeometryEdit(field, Math.round(raw));
  }

  /* ---------------------------------------------------------- smart snapping */

  /* Other panels that may be used as snap targets: every panel except the
     dragged one and anything whose attach chain leads back to it. */
  function snapTargetsFor(panel) {
    return view.panels.filter((other) => {
      if (other.id === panel.id) return false;
      /* The menu hint is a child of the map square (main derives its bounds
         from map geometry + fx/fy), so it follows the map by itself. It must
         not act as a moving snap target while the map itself is dragged. */
      if (panel.id === 'map' && other.id === 'hint') return false;
      let cur = other;
      const guard = new Set();
      while (cur && cur.attach) {
        if (cur.attach.to === panel.id) return false;
        if (guard.has(cur.id)) break;
        guard.add(cur.id);
        cur = panelById(cur.attach.to);
      }
      return true;
    });
  }

  function validateAttachCandidate(candidate, rect) {
    if (!candidate) return null;
    const parent = panelById(candidate.to);
    if (!parent) return null;
    const cx = [rect.x, rect.x + rect.width / 2, rect.x + rect.width];
    const px = [parent.x, parent.x + parent.width / 2, parent.x + parent.width];
    const cy = [rect.y, rect.y + rect.height / 2, rect.y + rect.height];
    const py = [parent.y, parent.y + parent.height / 2, parent.y + parent.height];
    const alignedX = cx.some((a) => px.some((b) => Math.abs(a - b) <= 0.51));
    const alignedY = cy.some((a) => py.some((b) => Math.abs(a - b) <= 0.51));
    if (!alignedX || !alignedY) return null;
    return attachOf({ to: parent.id, dx: rect.x - parent.x, dy: rect.y - parent.y });
  }

  function smartSnapMove(panel, rect) {
    const others = snapTargetsFor(panel);
    const threshold = SMART_SNAP_THRESHOLD;
    const childXs = [rect.x, rect.x + rect.width / 2, rect.x + rect.width];
    const childYs = [rect.y, rect.y + rect.height / 2, rect.y + rect.height];
    const xCandidates = [];
    const yCandidates = [];
    for (const other of others) {
      const xs = [other.x, other.x + other.width / 2, other.x + other.width];
      const ys = [other.y, other.y + other.height / 2, other.y + other.height];
      for (const cx of childXs) {
        for (const ox of xs) {
          const delta = ox - cx;
          if (Math.abs(delta) <= threshold + 0.001) xCandidates.push({ panelId: other.id, delta, line: ox });
        }
      }
      for (const cy of childYs) {
        for (const oy of ys) {
          const delta = oy - cy;
          if (Math.abs(delta) <= threshold + 0.001) yCandidates.push({ panelId: other.id, delta, line: oy });
        }
      }
    }
    const choose = (candidates, preferPanelId) => {
      if (!candidates.length) return null;
      let bestAbs = Infinity;
      for (const c of candidates) bestAbs = Math.min(bestAbs, Math.abs(c.delta));
      const tied = candidates.filter((c) => Math.abs(Math.abs(c.delta) - bestAbs) < 0.011);
      if (preferPanelId) {
        const preferred = tied.find((c) => c.panelId === preferPanelId);
        if (preferred) return preferred;
      }
      return tied[0];
    };
    let bestX = choose(xCandidates, null);
    let bestY = choose(yCandidates, null);
    if (bestX && bestY && bestX.panelId !== bestY.panelId) {
      /* Prefer the candidate on the other axis' target so equal-distance ties
         can still produce an attachment to one and the same panel. */
      const xForY = choose(xCandidates, bestY.panelId);
      const yForX = choose(yCandidates, bestX.panelId);
      const xHas = Boolean(xForY && xForY.panelId === bestY.panelId);
      const yHas = Boolean(yForX && yForX.panelId === bestX.panelId);
      if (xHas && yHas) {
        bestX = xForY;
        bestY = yForX;
      } else if (xHas) {
        bestX = xForY;
      } else if (yHas) {
        bestY = yForX;
      }
    }
    let x = rect.x;
    let y = rect.y;
    const guides = { x: null, y: null };
    let attachCandidate = null;
    if (bestX) {
      x = Math.round(rect.x + bestX.delta);
      guides.x = Math.round(bestX.line * 100) / 100;
    }
    if (bestY) {
      y = Math.round(rect.y + bestY.delta);
      guides.y = Math.round(bestY.line * 100) / 100;
    }
    if (bestX && bestY && bestX.panelId === bestY.panelId) {
      const parent = panelById(bestX.panelId);
      if (parent) attachCandidate = attachOf({ to: parent.id, dx: x - parent.x, dy: y - parent.y });
    }
    return { x, y, guides, attachCandidate };
  }

  /* ---------------------------------------------------------- resize math */

  function resizeRect(panel, start, handle, dx, dy, snapMode, grid) {
    const axes = handleAxes(handle);
    const useGrid = snapMode === 'grid';
    if (panel.square) {
      let delta;
      if (axes.ax !== 0 && axes.ay !== 0) delta = (dx * axes.ax + dy * axes.ay) / 2;
      else if (axes.ax !== 0) delta = dx * axes.ax;
      else delta = dy * axes.ay;
      let size = Math.round(clamp(start.width + delta, panel.minWidth, panel.maxWidth));
      if (useGrid) size = clamp(roundToGrid(size, grid), panel.minWidth, panel.maxWidth);
      const height = size + (panel.caption || 0);
      let x = start.x;
      let y = start.y;
      if (axes.ax < 0) x = start.x + (start.width - size);
      else if (axes.ax === 0 && axes.ay !== 0) x = start.x + (start.width - size) / 2;
      if (axes.ay < 0) y = start.y + (start.height - height);
      x = Math.round(x);
      y = Math.round(y);
      if (useGrid) {
        x = roundToGrid(x, grid);
        y = roundToGrid(y, grid);
      }
      return { x, y, width: size, height };
    }
    if (panel.id === 'hud' || panel.id === 'killfeed') {
      /* width follows the handle, height is auto-measured by the overlay. */
      let width = start.width;
      if (axes.ax !== 0) {
        width = Math.round(clamp(start.width + dx * axes.ax, panel.minWidth, panel.maxWidth));
        if (useGrid) width = clamp(roundToGrid(width, grid), panel.minWidth, panel.maxWidth);
      }
      let x = start.x;
      if (axes.ax < 0) x = start.x + (start.width - width);
      let y = start.y;
      x = Math.round(x);
      y = Math.round(y);
      if (useGrid) {
        x = roundToGrid(x, grid);
        y = roundToGrid(y, grid);
      }
      return { x, y, width, height: start.height };
    }
    /* Generic box with 8 handles (teleport notice). */
    let width = start.width;
    let height = start.height;
    if (axes.ax !== 0) {
      width = Math.round(clamp(start.width + dx * axes.ax, panel.minWidth, panel.maxWidth));
      if (useGrid) width = clamp(roundToGrid(width, grid), panel.minWidth, panel.maxWidth);
    }
    if (axes.ay !== 0) {
      height = Math.round(clamp(start.height + dy * axes.ay, panel.minHeight, panel.maxHeight));
      if (useGrid) height = clamp(roundToGrid(height, grid), panel.minHeight, panel.maxHeight);
    }
    let x = start.x;
    let y = start.y;
    if (axes.ax < 0) x = start.x + (start.width - width);
    if (axes.ay < 0) y = start.y + (start.height - height);
    x = Math.round(x);
    y = Math.round(y);
    if (useGrid) {
      x = roundToGrid(x, grid);
      y = roundToGrid(y, grid);
    }
    return { x, y, width, height };
  }

  /* Result of a pointer move: final rect, smart guides and attach candidate. */
  function computeDragRect(dx, dy) {
    const panel = active.panel;
    const start = active.rect;
    const snapMode = view.snapMode;
    const grid = view.gridSize || DEFAULT_GRID;
    if (active.mode === 'move') {
      let x = start.x + (active.verticalOnly ? 0 : dx);
      let y = start.y + dy;
      if (snapMode === 'grid') {
        if (!active.verticalOnly) x = roundToGrid(x, grid);
        y = roundToGrid(y, grid);
      }
      x = Math.round(x);
      y = Math.round(y);
      let pos = clampPanelPos(panel, x, y, start.width, start.height);
      x = pos.x;
      y = pos.y;
      let guides = { x: null, y: null };
      let attachCandidate = null;
      if (snapMode === 'smart' && !active.verticalOnly) {
        const snapped = smartSnapMove(panel, { x, y, width: start.width, height: start.height });
        x = snapped.x;
        y = snapped.y;
        guides = snapped.guides;
        attachCandidate = snapped.attachCandidate;
        pos = clampPanelPos(panel, x, y, start.width, start.height);
        if (pos.x !== x) guides.x = null;
        if (pos.y !== y) guides.y = null;
        x = pos.x;
        y = pos.y;
        attachCandidate = validateAttachCandidate(attachCandidate, { x, y, width: start.width, height: start.height });
      } else if (snapMode === 'smart' && active.verticalOnly) {
        /* HUD top/bottom handles move only vertically; no X snapping/attach. */
        attachCandidate = null;
      }
      return { rect: { x, y, width: start.width, height: start.height }, guides, attachCandidate };
    }
    let rect = resizeRect(panel, start, active.handle, dx, dy, snapMode, grid);
    const pos = clampPanelPos(panel, rect.x, rect.y, rect.width, rect.height);
    rect = { x: pos.x, y: pos.y, width: rect.width, height: rect.height };
    return { rect, guides: { x: null, y: null }, attachCandidate: null };
  }

  /* ------------------------------------------------------ throttled bounds */

  function buildBoundsCall(rect, final, attachSpec, detach) {
    const payload = {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      final: Boolean(final)
    };
    if (attachSpec !== undefined) payload.attach = attachSpec;
    if (detach) payload.detach = true;
    return payload;
  }

  function queueIntermediate(id, payload) {
    pendingBounds.set(id, payload);
    if (sendFrame) return;
    sendFrame = requestAnimationFrame(() => {
      sendFrame = 0;
      const entries = Array.from(pendingBounds.entries());
      pendingBounds.clear();
      for (const [panelId, call] of entries) {
        callApi('setBounds', panelId, call);
      }
    });
  }

  /* ------------------------------------------------------------ drag: data */

  function setPanelRect(panel, rect) {
    panel.x = rect.x;
    panel.y = rect.y;
    panel.width = rect.width;
    panel.height = rect.height;
  }

  function startChildrenFor(panelId) {
    return view.panels
      .filter((p) => p.id !== panelId && p.attach && p.attach.to === panelId)
      .map((p) => ({
        id: p.id,
        panel: p,
        start: { x: p.x, y: p.y, width: p.width, height: p.height },
        startAttach: attachOf(p.attach)
      }));
  }

  /* Intermediates for the current drag: active panel first, then children. */
  function queueDragIntermediates() {
    const a = active;
    if (!a) return;
    let attachSpec;
    let detach = false;
    if (a.mode === 'resize' && a.panel.attach) {
      attachSpec = a.attachOverrides.get(a.id) || attachOf(a.panel.attach);
    } else if (a.mode === 'move' && view.snapMode === 'smart' && a.detachApplied) {
      attachSpec = null;
      detach = true;
    }
    queueIntermediate(a.id, buildBoundsCall(a.lastRect, false, attachSpec, detach));
    if (a.mode === 'move' && view.snapMode === 'smart' && a.children.length) {
      for (const child of a.children) {
        const cr = a.liveRects.get(child.id) || child.panel;
        const attach = (a.childAttach && a.childAttach.get(child.id)) || attachOf({ to: a.id, dx: cr.x - a.lastRect.x, dy: cr.y - a.lastRect.y });
        queueIntermediate(child.id, buildBoundsCall(cr, false, attach, false));
      }
    }
  }

  /* --------------------------------------------------------- pointer events */

  function onPointerDown(event) {
    if (event.button !== 0) return;
    if (active) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('.chrome') || target.closest('.settings-bar')) return;
    const handleNode = target.closest('.handle');
    const boxNode = target.closest('.panel-box');
    if (!handleNode && !boxNode) return;
    const id = (handleNode || boxNode).dataset.panelId;
    let panel = panelById(id);
    if (!panel) return;
    event.preventDefault();
    event.stopPropagation();

    const handle = handleNode ? handleNode.dataset.handle : '';
    const axes = handleAxes(handle);
    let mode = handleNode ? 'resize' : 'move';
    let verticalOnly = false;
    if (handleNode && panel.id === 'hud' && axes.ay !== 0 && axes.ax === 0) {
      /* HUD top/bottom handles move the panel; its height follows content. */
      mode = 'move';
      verticalOnly = true;
    }
    if (mode === 'move' && panel.movable === false) {
      selectPanel(id);
      return;
    }
    if (handleNode && panel.resizable === false) {
      selectPanel(id);
      return;
    }

    selectPanel(id);
    /* select() may be echoed synchronously by a mock API; always drag the
       panel object that currently lives in the view. */
    panel = panelById(id) || panel;

    const startRect = { x: panel.x, y: panel.y, width: panel.width, height: panel.height };
    active = {
      id,
      panel,
      mode,
      verticalOnly,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      /* A drag belongs to the pointer that started it: ignore genuine OS mouse
         events while a synthetic (untrusted) test drag is in progress and
         vice versa. Real mouse/touch drags are all trusted. */
      trusted: Boolean(event.isTrusted),
      rect: startRect,
      lastRect: { x: startRect.x, y: startRect.y, width: startRect.width, height: startRect.height },
      liveRects: new Map([[id, { x: startRect.x, y: startRect.y, width: startRect.width, height: startRect.height }]]),
      children: [],
      childAttach: new Map(),
      autoFollowers: [],
      attachOverrides: new Map(),
      attachCandidate: null,
      guides: { x: null, y: null },
      detachedFrom: null,
      detachApplied: false,
      moved: false
    };
    if (view.snapMode === 'smart' && (mode === 'move' || mode === 'resize')) {
      active.children = startChildrenFor(id);
    }
    if (mode === 'move' && id === 'map') {
      /* Main recomputes the hint from map bounds + fx/fy, so the hint window
         follows the map even without an explicit attach. Mirror that
         optimistically; no setBounds is sent for it. */
      const hintPanel = panelById('hint');
      const hintCascaded = active.children.some((child) => child.id === 'hint');
      if (hintPanel && !hintCascaded) {
        active.autoFollowers.push({
          id: 'hint',
          panel: hintPanel,
          start: { x: hintPanel.x, y: hintPanel.y, width: hintPanel.width, height: hintPanel.height }
        });
      }
    }
    if (mode === 'resize' && panel.attach) {
      /* Resizing an attached child keeps it attached; offsets are refreshed live. */
      active.attachOverrides.set(id, attachOf(panel.attach));
    }

    dbg({
      t: 'down', id, handle, mode, verticalOnly,
      snapMode: view.snapMode,
      start: [event.clientX, event.clientY],
      rect: { x: startRect.x, y: startRect.y, width: startRect.width, height: startRect.height }
    });
    document.body.style.cursor = mode === 'move' ? 'grabbing' : (CURSORS[handle] || 'default');
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerUp, true);
    render();
  }

  function onPointerMove(event) {
    if (!active) return;
    if (event && typeof event.isTrusted === 'boolean' && event.isTrusted !== active.trusted) return;
    const dxRaw = event.clientX - active.startX;
    const dyRaw = event.clientY - active.startY;
    if (!active.moved && dxRaw === 0 && dyRaw === 0) return;
    active.moved = true;

    /* Dragging an attached child directly detaches it (smart mode only). */
    if (active.mode === 'move' && view.snapMode === 'smart' && active.panel.attach && !active.detachApplied) {
      active.detachedFrom = active.panel.attach.to;
      active.attachOverrides.set(active.id, null);
      active.panel.attach = null;
      active.detachApplied = true;
      pendingAttach.set(active.id, { value: null, at: Date.now() });
      dbg({ t: 'detach', id: active.id, from: active.detachedFrom });
    }

    const result = computeDragRect(dxRaw, dyRaw);
    const rect = result.rect;
    active.lastRect = rect;
    active.guides = active.mode === 'move' ? result.guides : { x: null, y: null };
    active.attachCandidate = active.mode === 'move' ? result.attachCandidate : null;

    setPanelRect(active.panel, rect);
    active.liveRects.set(active.id, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });

    if (active.mode === 'resize' && active.panel.attach) {
      const parent = panelById(active.panel.attach.to);
      if (parent) {
        const nextAttach = attachOf({ to: parent.id, dx: rect.x - parent.x, dy: rect.y - parent.y });
        active.panel.attach = nextAttach;
        active.attachOverrides.set(active.id, nextAttach);
      }
    }

    if (active.mode === 'move' && view.snapMode === 'smart' && active.children.length) {
      const appliedDx = rect.x - active.rect.x;
      const appliedDy = rect.y - active.rect.y;
      for (const child of active.children) {
        const cr = clampPanelRect(child.panel, {
          x: child.start.x + appliedDx,
          y: child.start.y + appliedDy,
          width: child.start.width,
          height: child.start.height
        });
        setPanelRect(child.panel, cr);
        active.liveRects.set(child.id, { x: cr.x, y: cr.y, width: cr.width, height: cr.height });
        const attach = attachOf({ to: active.id, dx: cr.x - rect.x, dy: cr.y - rect.y });
        active.attachOverrides.set(child.id, attach);
        active.childAttach.set(child.id, attach);
        child.panel.attach = attach;
      }
    }

    if (active.mode === 'resize' && view.snapMode === 'smart' && active.children.length) {
      /* Parent origin may move while resizing: keep stored offsets truthful. */
      for (const child of active.children) {
        const nextAttach = attachOf({ to: active.id, dx: child.panel.x - rect.x, dy: child.panel.y - rect.y });
        if (attachEquals(nextAttach, child.startAttach)) {
          active.childAttach.delete(child.id);
          active.attachOverrides.delete(child.id);
          child.panel.attach = attachOf(child.startAttach);
        } else {
          active.childAttach.set(child.id, nextAttach);
          active.attachOverrides.set(child.id, nextAttach);
          child.panel.attach = nextAttach;
        }
      }
    }

    if (active.mode === 'move' && active.autoFollowers.length) {
      const appliedDx = rect.x - active.rect.x;
      const appliedDy = rect.y - active.rect.y;
      for (const follower of active.autoFollowers) {
        const fr = clampPanelRect(follower.panel, {
          x: follower.start.x + appliedDx,
          y: follower.start.y + appliedDy,
          width: follower.start.width,
          height: follower.start.height
        });
        setPanelRect(follower.panel, fr);
        active.liveRects.set(follower.id, { x: fr.x, y: fr.y, width: fr.width, height: fr.height });
      }
    }

    dbg({
      t: 'move', id: active.id, handle: active.handle, mode: active.mode, dx: dxRaw, dy: dyRaw,
      snapMode: view.snapMode,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      guides: active.guides,
      attachCandidate: active.attachCandidate
    });

    render();
    queueDragIntermediates();
  }

  function onPointerUp(event) {
    if (!active) return;
    if (event && typeof event.isTrusted === 'boolean' && event.isTrusted !== active.trusted) return;
    const a = active;
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerUp, true);
    document.body.style.cursor = '';

    if (!a.moved) {
      active = null;
      render();
      return;
    }

    /* Final frame replaces any queued intermediate call. */
    if (sendFrame) {
      cancelAnimationFrame(sendFrame);
      sendFrame = 0;
    }
    pendingBounds.clear();

    const rect = a.lastRect;
    const snapMode = view.snapMode;
    const finalCalls = [];

    if (a.mode === 'move') {
      let attachSpec; // undefined = omit key
      let detach = false;
      if (snapMode === 'smart') {
        if (a.detachApplied) {
          attachSpec = null;
          detach = true;
          a.panel.attach = null;
          pendingAttach.set(a.id, { value: null, at: Date.now() });
        }
        if (a.attachCandidate) {
          const parent = panelById(a.attachCandidate.to);
          if (parent) {
            attachSpec = attachOf({ to: parent.id, dx: rect.x - parent.x, dy: rect.y - parent.y });
            detach = false;
            a.panel.attach = attachSpec;
            pendingAttach.set(a.id, { value: attachSpec, at: Date.now() });
          }
        } else if (!a.detachApplied && a.panel.attach) {
          /* Defensive: attach still present while moving in smart mode. */
          attachSpec = attachOf(a.panel.attach);
        }
      }
      holdRect(a.id, rect);
      finalCalls.push({ id: a.id, payload: buildBoundsCall(rect, true, attachSpec, detach) });

      if (snapMode === 'smart') {
        for (const child of a.children) {
          const cr = a.liveRects.get(child.id) || { x: child.panel.x, y: child.panel.y, width: child.panel.width, height: child.panel.height };
          const attach = attachOf((a.childAttach && a.childAttach.get(child.id)) || { to: a.id, dx: cr.x - rect.x, dy: cr.y - rect.y });
          child.panel.attach = attach;
          holdRect(child.id, cr);
          pendingAttach.set(child.id, { value: attach, at: Date.now() });
          finalCalls.push({ id: child.id, payload: buildBoundsCall(cr, true, attach, false) });
        }
      }
    } else {
      /* resize */
      let attachSpec;
      if (a.panel.attach) {
        attachSpec = a.attachOverrides.get(a.id) || attachOf(a.panel.attach);
        pendingAttach.set(a.id, { value: attachSpec, at: Date.now() });
      }
      holdRect(a.id, rect);
      finalCalls.push({ id: a.id, payload: buildBoundsCall(rect, true, attachSpec, false) });
      if (snapMode === 'smart' && a.childAttach && a.childAttach.size) {
        for (const [cid, attach] of a.childAttach) {
          const cp = panelById(cid);
          if (!cp) continue;
          cp.attach = attachOf(attach);
          pendingAttach.set(cid, { value: attachOf(attach), at: Date.now() });
          finalCalls.push({
            id: cid,
            payload: buildBoundsCall({ x: cp.x, y: cp.y, width: cp.width, height: cp.height }, true, attachOf(attach), false)
          });
        }
      }
    }

    active = null;
    for (const call of finalCalls) callApi('setBounds', call.id, call.payload);
    dbg({
      t: 'up', id: a.id, handle: a.handle, mode: a.mode,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      attachCandidate: a.attachCandidate,
      detachedFrom: a.detachedFrom || null,
      finals: finalCalls.map((c) => ({ id: c.id, attach: c.payload.attach === undefined ? undefined : c.payload.attach }))
    });
    render();
  }

  /* ---------------------------------------------------------- selection */

  function selectPanel(id) {
    if (!id || !panelById(id)) return;
    selectedId = id;
    dbg({ t: 'select', id });
    callApi('select', id);
    render();
  }

  /* ---------------------------------------------------------- snap modes */

  function setSnapMode(mode) {
    if (SNAP_MODES.indexOf(mode) < 0) return;
    const gridSize = view.gridSize || DEFAULT_GRID;
    if (mode === view.snapMode) {
      renderChrome();
      return;
    }
    view.snapMode = mode;
    pendingSnap = { mode, gridSize, at: Date.now() };
    dbg({ t: 'snap', mode, gridSize });
    callApi('setSnap', mode, gridSize);
    render();
  }

  function setGridSize(size) {
    const gridSize = clamp(Math.round(toFinite(size, DEFAULT_GRID)), 4, 64);
    const mode = view.snapMode;
    view.gridSize = gridSize;
    pendingSnap = { mode, gridSize, at: Date.now() };
    dbg({ t: 'snap-grid', mode, gridSize });
    callApi('setSnap', mode, gridSize);
    render();
  }

  /* ----------------------------------------------------------- misc events */

  function onEnableChange() {
    const panel = selectedPanel();
    if (!panel) return;
    const enabled = Boolean(el.optEnabled.checked);
    optimisticStyle(panel.id, { enabled });
    callApi('setStyle', panel.id, { enabled });
    dbg({ t: 'enabled', id: panel.id, enabled });
    render();
  }

  function onResetElement() {
    const panel = selectedPanel();
    if (!panel) return;
    clearPending(panel.id);
    callApi('resetElement', panel.id);
    dbg({ t: 'reset', id: panel.id });
  }

  function onDetach() {
    const panel = selectedPanel();
    if (!panel || !panel.attach) return;
    panel.attach = null;
    pendingAttach.set(panel.id, { value: null, at: Date.now() });
    callApi('setBounds', panel.id, {
      x: Math.round(panel.x),
      y: Math.round(panel.y),
      width: Math.round(panel.width),
      height: Math.round(panel.height),
      final: true,
      attach: null,
      detach: true
    });
    dbg({ t: 'detach-button', id: panel.id });
    render();
  }

  function closeEditor() {
    callApi('close');
  }

  /* ----------------------------------------------------------- state apply */

  function applyPayload(raw) {
    const incoming = normalizePayload(raw);

    /* Snap mode: keep the optimistic value until main echoes it. */
    if (pendingSnap) {
      if (incoming.snapMode === pendingSnap.mode && incoming.gridSize === pendingSnap.gridSize) {
        pendingSnap = null;
      } else if (!isEntryFresh(pendingSnap, PENDING_TTL)) {
        pendingSnap = null;
      } else {
        incoming.snapMode = pendingSnap.mode;
        incoming.gridSize = pendingSnap.gridSize;
      }
    }

    for (const panel of incoming.panels) {
      /* Style changes (scale / opacity / color). */
      const styleEntry = pendingStyle.get(panel.id);
      if (styleEntry) {
        const keys = Object.keys(styleEntry.patch);
        for (const key of keys) {
          const want = styleEntry.patch[key];
          const app = panel.appearance;
          let confirmed = false;
          if (key === 'scale') confirmed = app.scale === want;
          else if (key === 'opacity') confirmed = app.opacity === want;
          else if (key === 'color') {
            if (want === null) confirmed = app.customColor === false;
            else confirmed = app.customColor === true && String(app.color || '').toLowerCase() === String(want).toLowerCase();
          } else {
            confirmed = true;
          }
          if (confirmed) delete styleEntry.patch[key];
        }
        if (!Object.keys(styleEntry.patch).length || !isEntryFresh(styleEntry, PENDING_TTL)) {
          pendingStyle.delete(panel.id);
        } else {
          for (const key of Object.keys(styleEntry.patch)) {
            const want = styleEntry.patch[key];
            if (key === 'scale') panel.appearance.scale = want;
            else if (key === 'opacity') panel.appearance.opacity = want;
            else if (key === 'color') {
              if (want === null) {
                panel.appearance.color = panel.appearance.defaultColor;
                panel.appearance.customColor = false;
              } else {
                panel.appearance.color = want;
                panel.appearance.customColor = true;
              }
            }
          }
        }
      }

      /* Attachments (new / cleared / refreshed offsets). */
      const attachEntry = pendingAttach.get(panel.id);
      if (attachEntry) {
        if (attachEquals(panel.attach, attachEntry.value)) {
          pendingAttach.delete(panel.id);
        } else if (!isEntryFresh(attachEntry, PENDING_TTL)) {
          pendingAttach.delete(panel.id);
        } else {
          panel.attach = attachEntry.value ? attachOf(attachEntry.value) : null;
        }
      }

      /* Bounds: hold the optimistic rect until main echoes it (or TTL). */
      const rectEntry = pendingRects.get(panel.id);
      if (rectEntry) {
        if (rectEquals(panel, rectEntry.rect)) {
          pendingRects.delete(panel.id);
        } else if (!isEntryFresh(rectEntry, PENDING_RECT_TTL)) {
          pendingRects.delete(panel.id);
        } else {
          panel.x = rectEntry.rect.x;
          panel.y = rectEntry.rect.y;
          panel.width = rectEntry.rect.width;
          panel.height = rectEntry.rect.height;
        }
      }
    }

    /* While dragging keep the live optimistic rects / attaches of the active
       panel and the children it is dragging along. */
    if (active) {
      for (const [id, rect] of active.liveRects) {
        const panel = incoming.panels.find((p) => p.id === id);
        if (!panel) continue;
        panel.x = rect.x;
        panel.y = rect.y;
        panel.width = rect.width;
        panel.height = rect.height;
      }
      for (const [id, attach] of active.attachOverrides) {
        const panel = incoming.panels.find((p) => p.id === id);
        if (!panel) continue;
        panel.attach = attach ? attachOf(attach) : null;
      }
    }

    /* Selection: adopt main-originated changes, but never clobber an optimistic
       click while main still echoes the previous selected id. */
    const incomingSelected = incoming.selected;
    if (incomingSelected !== lastStateSelected) {
      lastStateSelected = incomingSelected;
      if (!active) selectedId = incomingSelected;
    } else if (!active && selectedId === null && incomingSelected) {
      selectedId = incomingSelected;
    }
    if (!selectedId || !incoming.panels.some((p) => p.id === selectedId)) {
      selectedId = incoming.selected || null;
    }

    view = incoming;
    if (active) {
      const live = incoming.panels.find((p) => p.id === active.id);
      if (live) active.panel = live;
      for (const child of active.children) {
        const liveChild = incoming.panels.find((p) => p.id === child.id);
        if (liveChild) child.panel = liveChild;
      }
    }
    /* Drop pending guards for panels that vanished. */
    for (const id of Array.from(pendingStyle.keys())) if (!panelById(id)) pendingStyle.delete(id);
    for (const id of Array.from(pendingAttach.keys())) if (!panelById(id)) pendingAttach.delete(id);
    for (const id of Array.from(pendingRects.keys())) if (!panelById(id)) pendingRects.delete(id);
    render();
  }

  /* ---------------------------------------------------------------- wiring */

  if (api && typeof api.onState === 'function') {
    try {
      api.onState(applyPayload);
    } catch (err) {
      dbg({ t: 'api-error', name: 'onState', message: String((err && err.message) || err) });
    }
  }
  if (api && typeof api.requestState === 'function') {
    try {
      api.requestState();
    } catch (err) {
      dbg({ t: 'api-error', name: 'requestState', message: String((err && err.message) || err) });
    }
  }

  el.stage.addEventListener('pointerdown', onPointerDown);
  el.stage.addEventListener('contextmenu', (event) => event.preventDefault());
  el.stage.addEventListener('dragstart', (event) => event.preventDefault());
  el.chrome.addEventListener('pointerdown', (event) => event.stopPropagation());
  el.settingsBar.addEventListener('pointerdown', (event) => event.stopPropagation());

  for (const btn of el.snapBtns) {
    btn.addEventListener('click', () => setSnapMode(btn.dataset.snapMode));
  }
  el.gridSizeSelect.addEventListener('change', () => setGridSize(el.gridSizeSelect.value));

  el.done.addEventListener('click', closeEditor);
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    closeEditor();
  });

  el.optEnabled.addEventListener('change', onEnableChange);

  for (const field of ['x', 'y', 'width', 'height']) {
    const input = geomInputs[field];
    input.addEventListener('change', (event) => onGeomChange(field, event));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        input.blur();
      }
    });
  }

  el.optScaleRange.addEventListener('input', onScaleRangeInput);
  el.optScaleRange.addEventListener('change', onScaleRangeChange);
  el.optScaleNum.addEventListener('input', onScaleNumInput);
  el.optScaleNum.addEventListener('change', onScaleNumChange);
  el.optScaleNum.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      el.optScaleNum.blur();
    }
  });

  el.optOpacityRange.addEventListener('input', onOpacityRangeInput);
  el.optOpacityRange.addEventListener('change', onOpacityRangeChange);
  el.optOpacityNum.addEventListener('input', onOpacityNumInput);
  el.optOpacityNum.addEventListener('change', onOpacityNumChange);
  el.optOpacityNum.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      el.optOpacityNum.blur();
    }
  });

  el.optColor.addEventListener('input', onColorInput);
  el.optColor.addEventListener('change', onColorChange);
  el.optColorHex.addEventListener('input', onHexInput);
  el.optColorHex.addEventListener('change', onHexChange);
  el.optColorHex.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      el.optColorHex.blur();
    }
  });
  el.optColorReset.addEventListener('click', onColorReset);

  el.optReset.addEventListener('click', onResetElement);
  el.optDetach.addEventListener('click', onDetach);

  el.settingsBar.addEventListener('focusout', () => {
    setTimeout(() => {
      if (!active) renderSettings();
    }, 0);
  });

  window.addEventListener('resize', () => {
    lastGuidesKey = '';
    render();
  });
  window.addEventListener('blur', () => {
    if (active) onPointerUp();
  });

  /* Debug / test surface (kept compatible with the old editor). */
  window.__genomaEditor = {
    get view() {
      return view;
    },
    get active() {
      return active;
    },
    get selected() {
      return selectedId;
    },
    get snapMode() {
      return view.snapMode;
    },
    get gridSize() {
      return view.gridSize;
    },
    get events() {
      return debugEvents;
    },
    get calls() {
      return apiCalls;
    },
    get pending() {
      return {
        style: Array.from(pendingStyle.entries()),
        attach: Array.from(pendingAttach.entries()),
        rects: Array.from(pendingRects.entries()),
        snap: pendingSnap
      };
    },
    /* Local-only helpers that do not call the API; handy for tests. */
    feed: applyPayload,
    closeEditor
  };

  /* First paint: the bar stays hidden until a state/selection arrives. */
  render();
})();
