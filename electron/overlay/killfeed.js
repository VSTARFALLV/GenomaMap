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
  let measureFrame = 0;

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
    return {
      visible: source.visible !== false,
      style: String(source.style) === 'clean' ? 'clean' : 'panel',
      show_dino: source.show_dino !== false,
      show_growth: source.show_growth === true,
      entries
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
    el.root.classList.toggle('clean', state.style === 'clean');
    el.root.classList.toggle('panel', state.style !== 'clean');
    el.rows.innerHTML = state.entries.map(rowHtml).join('');
    scheduleMeasure();
  }

  function scheduleMeasure() {
    if (measureFrame) return;
    measureFrame = requestAnimationFrame(() => {
      measureFrame = 0;
      if (!api) return;
      if (!state.entries.length) {
        api.setKillfeedSize(0, 0);
        return;
      }
      const height = Math.ceil(el.root.getBoundingClientRect().height);
      if (height > 0) api.setKillfeedSize(height, state.entries.length);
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
