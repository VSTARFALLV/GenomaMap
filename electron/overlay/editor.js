/*
 * GenomaMap overlay — full-screen GUI editor.
 *
 * Shows boxes and handles around the live map/HUD windows. Dragging a box moves
 * the real window, dragging a handle resizes it (the map keeps its square shape
 * plus caption, dragging any edge/corner anchors the opposite edge). Every
 * change goes through the main process (editor:set-bounds), which applies it to
 * the real BrowserWindow and writes overlay_geom.json.
 */
(() => {
  'use strict';

  const api = window.genoma && window.genoma.editor ? window.genoma.editor : null;

  const el = {
    stage: document.getElementById('stage'),
    dim: document.getElementById('dim-layer'),
    boxes: document.getElementById('boxes'),
    status: document.getElementById('status'),
    done: document.getElementById('done')
  };

  const CURSORS = {
    n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize',
    ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize'
  };
  const DRAG_HIDE_STATUS_MS = 1400;

  let view = { origin: { x: 0, y: 0 }, workArea: { x: 0, y: 0, width: 0, height: 0 }, panels: [] };
  let active = null;
  const boxNodes = new Map();
  let lastDimHtml = '';
  let dimFrame = 0;
  let sendFrame = 0;
  let pendingMove = null;
  let statusTimer = 0;
  const debugEvents = [];

  function dbg(entry) {
    debugEvents.push(entry);
    if (debugEvents.length > 240) debugEvents.shift();
  }

  /* ------------------------------------------------------------------ utils */

  function clamp(value, lo, hi) {
    return Math.min(hi, Math.max(lo, value));
  }

  function localRect(panel) {
    return {
      x: panel.x - view.origin.x,
      y: panel.y - view.origin.y,
      width: panel.width,
      height: panel.height
    };
  }

  function panelById(id) {
    return view.panels.find((panel) => panel.id === id) || null;
  }

  function handleAxes(handle) {
    return {
      ax: handle.indexOf('e') >= 0 ? 1 : (handle.indexOf('w') >= 0 ? -1 : 0),
      ay: handle.indexOf('s') >= 0 ? 1 : (handle.indexOf('n') >= 0 ? -1 : 0)
    };
  }

  /* ---------------------------------------------------------------- backdrop */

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
    const midTop = top;
    const midBottom = bottom;
    if (hole.x > rect.x) {
      out.push({ x: rect.x, y: midTop, width: hole.x - rect.x, height: midBottom - midTop });
    }
    const rectRight = rect.x + rect.width;
    if (hole.x + hole.width < rectRight) {
      out.push({
        x: hole.x + hole.width,
        y: midTop,
        width: rectRight - (hole.x + hole.width),
        height: midBottom - midTop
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
          const pieces = subtractRect(part, hole);
          for (const piece of pieces) next.push(piece);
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

  /* ------------------------------------------------------------------- boxes */

  function renderBoxes() {
    const seen = new Set();
    for (const panel of view.panels) {
      seen.add(panel.id);
      let node = boxNodes.get(panel.id);
      if (!node) {
        node = document.createElement('div');
        node.className = 'panel-box';
        node.dataset.panelId = panel.id;
        node.innerHTML = '<div class="panel-chip"><span class="chip-dot"></span>'
          + '<span class="chip-label"></span><span class="chip-badge"></span></div>';
        el.boxes.appendChild(node);
        boxNodes.set(panel.id, node);
      }
      const rect = localRect(panel);
      node.style.left = rect.x + 'px';
      node.style.top = rect.y + 'px';
      node.style.width = rect.width + 'px';
      node.style.height = rect.height + 'px';
      node.querySelector('.chip-label').textContent = panel.label;
      node.querySelector('.chip-badge').textContent = panel.badge;
      node.classList.toggle('active', Boolean(active && active.id === panel.id));
      const chip = node.querySelector('.panel-chip');
      chip.style.top = rect.y < 40 ? '2px' : '-30px';

      const wanted = new Set(panel.handles);
      for (const handle of wanted) {
        const selector = `.handle[data-handle="${handle}"]`;
        let handleNode = node.querySelector(selector);
        if (!handleNode) {
          handleNode = document.createElement('span');
          handleNode.className = 'handle';
          handleNode.dataset.handle = handle;
          handleNode.dataset.panelId = panel.id;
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

  function render() {
    renderDim();
    renderBoxes();
  }

  /* ------------------------------------------------------------------ status */

  function statusHtml(panel, rect) {
    if (panel.id === 'map') {
      return `Карта · <b>${Math.round(rect.width)} px</b> · x ${Math.round(rect.x)} · y ${Math.round(rect.y)}`;
    }
    return `HUD · <b>${Math.round(rect.width)} px</b> · x ${Math.round(rect.x)} · y ${Math.round(rect.y)}`;
  }

  function showStatus(panel, rect) {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = 0;
    }
    el.status.innerHTML = statusHtml(panel, rect);
    el.status.classList.add('show');
  }

  function hideStatusSoon() {
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      statusTimer = 0;
      el.status.classList.remove('show');
    }, DRAG_HIDE_STATUS_MS);
  }

  /* -------------------------------------------------------------- interaction */

  function resizeSquare(panel, rect, handle, dx, dy) {
    const axes = handleAxes(handle);
    let delta;
    if (axes.ax !== 0 && axes.ay !== 0) delta = (dx * axes.ax + dy * axes.ay) / 2;
    else if (axes.ax !== 0) delta = dx * axes.ax;
    else delta = dy * axes.ay;

    const size = Math.round(clamp(rect.width + delta, panel.minWidth, panel.maxWidth));
    const height = size + (panel.caption || 0);
    let x = rect.x;
    let y = rect.y;
    if (axes.ax < 0) x = rect.x + (rect.width - size);
    else if (axes.ax === 0 && axes.ay !== 0) x = rect.x + (rect.width - size) / 2;
    if (axes.ay < 0) y = rect.y + (rect.height - height);
    return { x: Math.round(x), y: Math.round(y), width: size, height };
  }

  function resizeHudWidth(panel, rect, handle, dx) {
    const dir = handle === 'e' ? 1 : -1;
    const width = Math.round(clamp(rect.width + dx * dir, panel.minWidth, panel.maxWidth));
    return {
      x: Math.round(dir < 0 ? rect.x + (rect.width - width) : rect.x),
      y: rect.y,
      width,
      height: rect.height
    };
  }

  function computeRect(dx, dy) {
    const panel = active.panel;
    const rect = active.rect;
    if (active.mode === 'move') {
      const verticalOnly = active.verticalOnly === true;
      return {
        x: Math.round(rect.x + (verticalOnly ? 0 : dx)),
        y: Math.round(rect.y + dy),
        width: rect.width,
        height: rect.height
      };
    }
    if (panel.square) return resizeSquare(panel, rect, active.handle, dx, dy);
    return resizeHudWidth(panel, rect, active.handle, dx);
  }

  function sendBounds(rect, final) {
    pendingMove = {
      panel: active.panel.id,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      final: Boolean(final)
    };
    if (final) {
      const payload = pendingMove;
      pendingMove = null;
      if (sendFrame) {
        cancelAnimationFrame(sendFrame);
        sendFrame = 0;
      }
      if (api) {
        api.setBounds(payload.panel, {
          x: payload.x,
          y: payload.y,
          width: payload.width,
          height: payload.height,
          final: true
        });
      }
      return;
    }
    if (sendFrame) return;
    sendFrame = requestAnimationFrame(() => {
      sendFrame = 0;
      const payload = pendingMove;
      pendingMove = null;
      if (!payload || !api) return;
      api.setBounds(payload.panel, {
        x: payload.x,
        y: payload.y,
        width: payload.width,
        height: payload.height
      });
    });
  }

  function onPointerDown(event) {
    if (event.button !== 0) return;
    if (event.target.closest && event.target.closest('.chrome-card')) return;
    const handleNode = event.target.closest ? event.target.closest('.handle') : null;
    const boxNode = event.target.closest ? event.target.closest('.panel-box') : null;
    if (!handleNode && !boxNode) return;
    const id = (handleNode || boxNode).dataset.panelId;
    const panel = panelById(id);
    if (!panel) return;
    event.preventDefault();
    event.stopPropagation();

    const handle = handleNode ? handleNode.dataset.handle : '';
    const axes = handleAxes(handle);
    let mode = handleNode ? 'resize' : 'move';
    let verticalOnly = false;
    if (handleNode && panel.id === 'hud' && axes.ay !== 0 && axes.ax === 0) {
      // HUD top/bottom handles just move the panel; its height follows content.
      mode = 'move';
      verticalOnly = true;
    }
    active = {
      id: panel.id,
      panel,
      mode,
      verticalOnly,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      rect: { x: panel.x, y: panel.y, width: panel.width, height: panel.height },
      lastRect: { x: panel.x, y: panel.y, width: panel.width, height: panel.height }
    };
    dbg({
      t: 'down', id, handle, mode,
      start: [event.clientX, event.clientY],
      rect: { x: panel.x, y: panel.y, width: panel.width, height: panel.height }
    });
    document.body.style.cursor = mode === 'move' ? 'grabbing' : (CURSORS[handle] || 'default');
    renderBoxes();
    showStatus(panel, active.lastRect);
    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerup', onPointerUp, true);
  }

  function onPointerMove(event) {
    if (!active) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    const rect = computeRect(dx, dy);
    dbg({
      t: 'move', handle: active.handle, mode: active.mode, dx, dy,
      start: [active.startX, active.startY],
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    });
    active.lastRect = rect;
    active.panel.x = rect.x;
    active.panel.y = rect.y;
    active.panel.width = rect.width;
    active.panel.height = rect.height;
    render();
    showStatus(active.panel, rect);
    sendBounds(rect, false);
  }

  function onPointerUp() {
    if (!active) return;
    const panel = active.panel;
    const rect = active.lastRect;
    dbg({ t: 'up', handle: active.handle, mode: active.mode, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
    sendBounds(rect, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    active = null;
    document.body.style.cursor = '';
    renderBoxes();
    showStatus(panel, rect);
    hideStatusSoon();
  }

  /* -------------------------------------------------------------------- state */

  function normalizePayload(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const origin = source.origin && typeof source.origin === 'object'
      ? { x: Number(source.origin.x) || 0, y: Number(source.origin.y) || 0 }
      : { x: 0, y: 0 };
    const workArea = source.workArea && typeof source.workArea === 'object'
      ? {
        x: Number(source.workArea.x) || 0,
        y: Number(source.workArea.y) || 0,
        width: Number(source.workArea.width) || window.innerWidth,
        height: Number(source.workArea.height) || window.innerHeight
      }
      : { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    const panels = (Array.isArray(source.panels) ? source.panels : []).map((panel) => ({
      id: String(panel && panel.id ? panel.id : ''),
      label: panel && typeof panel.label === 'string' ? panel.label : '',
      square: Boolean(panel && panel.square === true),
      x: Number(panel && panel.x) || 0,
      y: Number(panel && panel.y) || 0,
      width: Math.max(1, Number(panel && panel.width) || 1),
      height: Math.max(1, Number(panel && panel.height) || 1),
      minWidth: Number(panel && panel.minWidth) || 120,
      maxWidth: Number(panel && panel.maxWidth) || 1200,
      caption: Number(panel && panel.caption) || 0,
      handles: Array.isArray(panel && panel.handles) ? panel.handles.slice() : [],
      badge: panel && typeof panel.badge === 'string' ? panel.badge : ''
    })).filter((panel) => panel.id);
    return { origin, workArea, panels };
  }

  function applyPayload(raw) {
    const incoming = normalizePayload(raw);
    // While the user drags, keep the optimistic position of the active panel;
    // the main process echoes the clamped bounds a moment later.
    if (active) {
      const live = incoming.panels.find((panel) => panel.id === active.id);
      if (live) {
        live.x = active.lastRect.x;
        live.y = active.lastRect.y;
        live.width = active.lastRect.width;
        live.height = active.lastRect.height;
      }
    }
    view = incoming;
    render();
  }

  /* --------------------------------------------------------------------- init */

  if (api) {
    api.onState(applyPayload);
    api.requestState();
  }

  window.__genomaEditor = {
    get view() {
      return view;
    },
    get active() {
      return active;
    },
    events: debugEvents
  };

  el.stage.addEventListener('pointerdown', onPointerDown);
  el.stage.addEventListener('contextmenu', (event) => event.preventDefault());
  el.stage.addEventListener('dragstart', (event) => event.preventDefault());
  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (api) api.close();
  });
  el.done.addEventListener('click', () => {
    if (api) api.close();
  });
  window.addEventListener('resize', render);
})();
