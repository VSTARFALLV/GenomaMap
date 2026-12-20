/*
 * GenomaMap overlay — вкладка «РЫНОК».
 *
 * Данные: window.genoma.overlay.getMarket() (market_state.json, отдельный файл,
 * опрашивается ~1.2 c, пока открыта вкладка). В overlay_state попадает только
 * маленькая сводка state.market (используется как fallback для статуса покупки).
 *
 * Модуль рисует: #market-block (баланс, фильтры, список лотов),
 * #market-detail (детали выбранного лота + кнопка покупки), confirm-модалку
 * #market-buy-modal и тост #market-toast. map.js берёт отсюда отфильтрованные
 * лоты для маркеров карты (getMapMarkers) и выбранный лот (getSelectedId).
 */
(function () {
  'use strict';

  const POLL_MS = 1200;
  const PAGE_SIZE = 60;
  const DEFAULT_FILTERS = {
    search: '',
    species: '',
    priceMin: '',
    priceMax: '',
    growthMin: 0,
    mutMin: 0,
    prime: false,
    dealsOnly: false,
    discountMin: 0,
    sort: 'deal'
  };
  const SORT_VALUES = ['deal', 'price_asc', 'price_desc', 'growth_desc', 'mut_desc', 'new', 'price_per_growth'];
  const VITALS = [
    ['health', 'Здоровье', '#ff6c84'],
    ['stamina', 'Стамина', '#60ea98'],
    ['hunger', 'Еда', '#fabe5c'],
    ['thirst', 'Вода', '#56d6f0']
  ];

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function str(value) {
    return typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value));
  }

  function fmtPrice(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n);
    const sign = rounded < 0 ? '-' : '';
    return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  function toMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e11) return n;
    if (n >= 1e8) return n * 1000;
    return n;
  }

  function toInt(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : fallback;
  }

  function numOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function humanizeClass(cls) {
    const raw = str(cls).replace(/^BP_/i, '').replace(/_C$/i, '').replace(/_/g, ' ').trim();
    if (!raw) return '';
    return raw.charAt(0).toUpperCase() + raw.slice(1);
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function humanSpan(ms) {
    const abs = Math.abs(Number(ms) || 0);
    const m = Math.floor(abs / 60000);
    if (m < 60) return `${Math.max(1, m)} мин`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ч`;
    const d = Math.floor(h / 24);
    return `${d} дн`;
  }

  function normListing(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.id;
    if (id === undefined || id === null || id === '') return null;
    const priceNum = Number(raw.price);
    if (!Number.isFinite(priceNum)) return null;
    const price = Math.round(priceNum);
    let grow = Number(raw.grow);
    if (!Number.isFinite(grow)) grow = 0;
    let growPct = Number(raw.growPct);
    if (!Number.isFinite(growPct)) growPct = Math.round((grow <= 1 ? grow : grow / 100) * 100);
    growPct = Math.max(0, Math.round(growPct));
    const marketPrice = numOrNull(raw.marketPrice) === null ? null : Math.round(Number(raw.marketPrice));
    const refClaws = Number.isFinite(Number(raw.refClaws)) ? Math.round(Number(raw.refClaws)) : 0;
    const refBase = marketPrice !== null && marketPrice > 0 ? marketPrice : (refClaws > 0 ? refClaws : 0);
    let discountPct = numOrNull(raw.discountPct);
    if (discountPct === null) discountPct = refBase > 0 ? Math.round(((refBase - price) / refBase) * 100) : 0;
    else discountPct = Math.round(discountPct);
    let mutations = [];
    if (Array.isArray(raw.mutations)) {
      mutations = raw.mutations.map((m) => String(m === null || m === undefined ? '' : m).trim()).filter(Boolean);
    } else if (raw.mutations && typeof raw.mutations === 'object') {
      mutations = Object.values(raw.mutations).map((m) => String(m === null || m === undefined ? '' : m).trim()).filter(Boolean);
    }
    const mutCountRaw = Number(raw.mutationCount);
    const mutationCount = Number.isFinite(mutCountRaw) && raw.mutationCount !== null && raw.mutationCount !== ''
      ? Math.max(0, Math.round(mutCountRaw)) : mutations.length;
    const vitRaw = raw.vitals && typeof raw.vitals === 'object' ? raw.vitals : {};
    const vit = (key) => {
      const n = Number(vitRaw[key]);
      return vitRaw[key] === null || vitRaw[key] === undefined || !Number.isFinite(n) ? null : Math.max(0, Math.min(100, Math.round(n)));
    };
    const vitals = { health: vit('health'), stamina: vit('stamina'), hunger: vit('hunger'), thirst: vit('thirst') };
    let loc = null;
    if (raw.loc && typeof raw.loc === 'object') {
      const fx = Number(raw.loc.fx);
      const fy = Number(raw.loc.fy);
      if (Number.isFinite(fx) && Number.isFinite(fy) && fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1) loc = { fx, fy };
    }
    const dinoClass = str(raw.dinoClass);
    const dino = str(raw.dino) || humanizeClass(dinoClass) || 'Динозавр';
    const createdAt = toMs(raw.createdAt);
    const expiresAt = toMs(raw.expiresAt);
    const durationDays = Math.max(0, toInt(raw.durationDays, 0));
    return {
      id,
      idKey: String(id),
      dino,
      dinoClass,
      sellerName: str(raw.sellerName) || 'Продавец',
      sellerSteamId: str(raw.sellerSteamId),
      grow,
      growPct,
      isPrime: raw.isPrime === true || raw.isPrime === 1,
      price,
      currency: 'claws',
      refClaws,
      marketPrice,
      refBase,
      discountPct,
      elderStacks: Math.max(0, toInt(raw.elderStacks, 0)),
      mutationCount,
      mutations,
      vitals,
      loc,
      createdAt,
      expiresAt,
      durationDays,
      isWindow: raw.isWindow === true
    };
  }

  function normBuying(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const state = ['buying', 'done', 'error'].includes(String(src.state)) ? String(src.state) : 'idle';
    return {
      id: src.id === undefined || src.id === '' ? null : src.id,
      state,
      message: str(src.message),
      // Epoch ms of the last buying state transition (backend bumps it on every
      // buying/done/error change; 0 while idle). Used to tell a fresh backend
      // answer to our purchase from a stale error still sitting in the file.
      ts: toMs(src.ts)
    };
  }

  function normMarket(raw, prev) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const balRaw = src.balance && typeof src.balance === 'object' ? src.balance : {};
    const eligRaw = src.eligibility && typeof src.eligibility === 'object' ? src.eligibility : {};
    const allowedRaw = eligRaw.allowed;
    const eligibility = {
      allowed: allowedRaw === undefined || allowedRaw === null ? true : (allowedRaw === true || allowedRaw === 1 || allowedRaw === 'true' || allowedRaw === '1'),
      ageDays: numOrNull(eligRaw.ageDays),
      needDays: numOrNull(eligRaw.needDays),
      hours: numOrNull(eligRaw.hours),
      needHours: numOrNull(eligRaw.needHours)
    };
    const rawList = Array.isArray(src.listings) ? src.listings : [];
    const listings = rawList.map(normListing).filter(Boolean);
    let species = [];
    if (Array.isArray(src.species)) {
      species = src.species.map((s) => {
        const v = s && typeof s === 'object' ? s : {};
        const cls = str(v.cls);
        return { cls, name: str(v.name) || humanizeClass(cls) || cls, count: Math.max(0, toInt(v.count, 0)), price: numOrNull(v.price) };
      }).filter((s) => s.cls || s.name);
    }
    if (!species.length && listings.length) {
      const map = new Map();
      for (const l of listings) {
        const key = l.dinoClass || l.dino;
        if (!map.has(key)) map.set(key, { cls: l.dinoClass || l.dino, name: l.dino, count: 0, price: null });
        map.get(key).count += 1;
      }
      species = Array.from(map.values());
    }
    let market = {
      ok: src.ok !== false,
      loading: src.loading === true,
      error: str(src.error),
      updatedAt: toMs(src.updatedAt),
      balance: { claws: Math.max(0, toInt(balRaw.claws, 0)), gen: Math.max(0, toInt(balRaw.gen, 0)) },
      eligibility,
      species,
      listings,
      count: Number.isFinite(Number(src.count)) ? Number(src.count) : listings.length,
      buying: normBuying(src.buying),
      unavailable: src.__unavailable === true
    };
    market.count = Math.max(market.count, listings.length);
    // The backend keeps the last good listings on transient errors. If the IPC
    // briefly reports the file as loading/empty, retain what is already shown.
    if (prev && prev.listings && prev.listings.length && !market.listings.length && market.loading && !market.error) {
      market.listings = prev.listings;
      market.species = prev.species && prev.species.length ? prev.species : market.species;
      market.count = prev.count;
      market.balance = prev.balance;
      market.eligibility = prev.eligibility;
      market.buying = prev.buying;
      market.updatedAt = prev.updatedAt;
      market.ok = prev.ok;
    }
    return market;
  }

  function create(bridge) {
    const send = (cmd, args) => {
      if (bridge && typeof bridge.sendCommand === 'function') bridge.sendCommand(cmd, args || {});
    };
    const requestMapRender = () => {
      if (bridge && typeof bridge.requestMapRender === 'function') bridge.requestMapRender();
    };

    const els = {
      block: document.getElementById('market-block'),
      sticky: document.getElementById('market-sticky'),
      balance: document.getElementById('market-balance-val'),
      refresh: document.getElementById('market-refresh'),
      status: document.getElementById('market-status'),
      search: document.getElementById('market-search'),
      species: document.getElementById('market-species'),
      sort: document.getElementById('market-sort'),
      priceMin: document.getElementById('market-price-min'),
      priceMax: document.getElementById('market-price-max'),
      growth: document.getElementById('market-growth'),
      mutations: document.getElementById('market-mutations'),
      discount: document.getElementById('market-discount'),
      prime: document.getElementById('market-prime'),
      deals: document.getElementById('market-deals'),
      reset: document.getElementById('market-reset'),
      count: document.getElementById('market-count'),
      list: document.getElementById('market-list'),
      detailBody: document.getElementById('market-detail-body'),
      detail: document.getElementById('market-detail'),
      toast: document.getElementById('market-toast'),
      modal: document.getElementById('market-buy-modal'),
      mbTitle: document.getElementById('mb-title'),
      mbText: document.getElementById('mb-text'),
      mbSummary: document.getElementById('mb-summary'),
      mbCancel: document.getElementById('mb-cancel'),
      mbConfirm: document.getElementById('mb-confirm')
    };

    let active = false;
    let data = null;
    let hostState = null;
    let pollTimer = 0;
    let fetchInFlight = false;
    let lastFetchAt = 0;
    let lastDataKey = '';
    let lastMapKey = '';
    let refreshPendingUntil = 0;
    let refreshUiTimer = 0;
    let initialized = false;
    let localBuying = null;
    let pendingConfirmId = '';
    let selectedId = '';
    let limit = PAGE_SIZE;
    const filters = Object.assign({}, DEFAULT_FILTERS);
    let filteredCache = null;
    let filteredCacheKey = '';
    let toastTimer = 0;
    let followupTimers = [];
    let lastHeaderSig = '';
    let lastStatusSig = '';
    let lastListSig = '';
    let lastDetailSig = '';
    let lastSpeciesSig = '';
    let lastCountText = '';
    let lastRefreshing = null;

    /* ---------------------------------------------------------- normalizing */

    function getFiltered() {
      if (!data) return [];
      const key = JSON.stringify(filters) + '|' + lastDataKey;
      if (filteredCache && filteredCacheKey === key) return filteredCache;
      const q = String(filters.search || '').trim().toLowerCase();
      const minP = numOrNull(filters.priceMin);
      const maxP = numOrNull(filters.priceMax);
      const growthMin = Number(filters.growthMin) || 0;
      const mutMin = Number(filters.mutMin) || 0;
      const discMin = Number(filters.discountMin) || 0;
      const list = data.listings.filter((l) => {
        if (q) {
          const hay = `${l.dino} ${l.dinoClass} ${l.sellerName} ${l.sellerSteamId} ${l.mutations.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (filters.species && l.dinoClass !== filters.species) return false;
        if (minP !== null && l.price < minP) return false;
        if (maxP !== null && l.price > maxP) return false;
        if (growthMin > 0 && l.growPct < growthMin) return false;
        if (mutMin > 0 && l.mutationCount < mutMin) return false;
        if (filters.prime && !l.isPrime) return false;
        if (filters.dealsOnly && !(l.discountPct > 0)) return false;
        if (discMin > 0 && l.discountPct < discMin) return false;
        return true;
      });
      const idCmp = (a, b) => {
        const na = Number(a.id);
        const nb = Number(b.id);
        if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
        return a.idKey < b.idKey ? -1 : (a.idKey > b.idKey ? 1 : 0);
      };
      const cmp = {
        deal: (a, b) => (b.discountPct - a.discountPct) || (a.price - b.price) || idCmp(a, b),
        price_asc: (a, b) => (a.price - b.price) || (b.discountPct - a.discountPct) || idCmp(a, b),
        price_desc: (a, b) => (b.price - a.price) || (b.discountPct - a.discountPct) || idCmp(a, b),
        growth_desc: (a, b) => (b.growPct - a.growPct) || (a.price - b.price) || idCmp(a, b),
        mut_desc: (a, b) => (b.mutationCount - a.mutationCount) || (b.growPct - a.growPct) || (a.price - b.price) || idCmp(a, b),
        new: (a, b) => (b.createdAt - a.createdAt) || (idCmp(b, a)),
        price_per_growth: (a, b) => ((a.price / (a.growPct || 1)) - (b.price / (b.growPct || 1))) || (a.price - b.price) || idCmp(a, b)
      };
      list.sort(cmp[filters.sort] || cmp.deal);
      filteredCache = list;
      filteredCacheKey = key;
      return list;
    }

    function selectedListing() {
      if (!data || !selectedId) return null;
      return data.listings.find((l) => l.idKey === selectedId) || null;
    }

    function hasData() {
      return Boolean(data && data.listings && data.listings.length);
    }

    function effectiveBuying() {
      const fromData = data && data.buying ? data.buying : { id: null, state: 'idle', message: '' };
      // A purchase confirmed locally shows «Покупка…» immediately, before the
      // backend has rewritten market_state.json. Once the file reports buying
      // for the same lot—or a newer transition (buying.ts moved) for it—the
      // server state wins. An old error/done from a previous attempt (same ts)
      // must not flash over the retry.
      if (localBuying && Date.now() - localBuying.ts < 9000) {
        const sameId = fromData.id !== null && fromData.id !== undefined && String(fromData.id) === String(localBuying.id);
        const fresh = sameId && fromData.state !== 'idle' && (fromData.ts > (localBuying.baselineBuyingTs || 0) || !fromData.ts);
        if (fresh) return fromData;
        return { id: localBuying.id, state: 'buying', message: '' };
      }
      if (fromData.state && fromData.state !== 'idle') return fromData;
      const sum = hostState && hostState.market && hostState.market.buying ? hostState.market.buying : null;
      if (sum && sum.state && sum.state !== 'idle') {
        return { id: sum.id === undefined ? null : sum.id, state: sum.state, message: str(sum.message) };
      }
      return { id: null, state: 'idle', message: '' };
    }

    function eligibilityDetail(elig) {
      const parts = [];
      if (elig.needDays !== null && elig.ageDays !== null && elig.ageDays < elig.needDays) {
        parts.push(`нужен возраст аккаунта ${elig.needDays} дн. (сейчас ${elig.ageDays})`);
      }
      if (elig.needHours !== null && elig.hours !== null && elig.hours < elig.needHours) {
        parts.push(`нужно ${elig.needHours} ч. онлайн (сейчас ${elig.hours})`);
      }
      if (!parts.length && elig.needDays !== null) parts.push(`нужен возраст аккаунта ${elig.needDays} дн.`);
      if (!parts.length && elig.needHours !== null) parts.push(`нужно ${elig.needHours} ч. онлайн`);
      return parts.join(' · ');
    }

    /* -------------------------------------------------------------- polling */

    function dataKeyOf(d) {
      if (!d) return '';
      return [
        d.updatedAt, d.count, d.ok ? '1' : '0', d.loading ? '1' : '0', d.error,
        d.balance.claws, d.eligibility.allowed ? '1' : '0',
        d.buying.state, d.buying.id, d.buying.message, d.buying.ts,
        d.listings.map((l) => [l.idKey, l.price, l.growPct, l.elderStacks, l.isPrime ? 1 : 0, l.discountPct, l.dino, l.loc ? l.loc.fx + ',' + l.loc.fy : '', l.sellerName].join(':')).join('|')
      ].join('~');
    }

    function mapKeyOf(d) {
      if (!d) return '';
      return [
        d.updatedAt, d.listings.length, d.buying.state, d.buying.id,
        d.listings.filter((l) => l.loc).map((l) => [l.idKey, l.price, l.growPct, l.elderStacks, l.dino, l.loc.fx, l.loc.fy].join(':')).join('|')
      ].join('~');
    }

    function applyData(raw) {
      const prev = data;
      const next = normMarket(raw, prev);
      const oldKey = dataKeyOf(prev);
      const oldMapKey = lastMapKey;
      // Resolve local optimistic buying once the file reports the same purchase.
      if (localBuying) {
        const sameId = next.buying.id === null || next.buying.id === undefined || String(next.buying.id) === String(localBuying.id);
        // buying.ts is bumped by the backend on EVERY transition (buying, done,
        // error). A non-idle state whose ts has not moved since confirm is the
        // previous attempt's leftover (e.g. error from a failed try) — keep
        // showing «Покупка…» until the backend answers or the timeout expires.
        const baseTs = localBuying.baselineBuyingTs || 0;
        const fresh = !next.buying.ts || next.buying.ts > baseTs;
        if (next.buying.state === 'buying' && sameId) {
          localBuying = null;
        } else if (next.buying.state === 'done' && sameId) {
          localBuying = null;
        } else if (next.buying.state === 'error' && sameId) {
          if (fresh) localBuying = null;
        } else if (next.buying.state === 'idle' && Date.now() - localBuying.ts > 7000) {
          localBuying = null;
        }
      }
      if (initialized) {
        const prevB = prev && prev.buying ? prev.buying : { id: null, state: 'idle', message: '' };
        const nextB = next.buying;
        if (nextB.state === 'done' && !(prevB.state === 'done' && String(prevB.id) === String(nextB.id))) {
          showToast('Купили! Динозавр в слотах', 'done');
          scheduleBuyFollowup();
        }
      }
      initialized = true;
      data = next;
      lastDataKey = dataKeyOf(next);
      // If the selected lot disappeared (bought / expired), close the detail.
      if (selectedId && !next.listings.some((l) => l.idKey === selectedId)) {
        selectedId = '';
        requestMapRender();
      }
      const newMapKey = mapKeyOf(next);
      lastMapKey = newMapKey;
      renderAll();
      if (newMapKey !== oldMapKey || oldKey !== lastDataKey) requestMapRender();
    }

    function fetchMarket(force) {
      const now = Date.now();
      if (fetchInFlight) return;
      if (!force && now - lastFetchAt < 700) return;
      fetchInFlight = true;
      lastFetchAt = now;
      const finish = (raw) => {
        fetchInFlight = false;
        if (!active && !force) return;
        applyData(raw);
      };
      try {
        const api = window.genoma && window.genoma.overlay ? window.genoma.overlay : null;
        if (!api || typeof api.getMarket !== 'function') {
          finish({ ok: false, loading: false, error: 'Рынок недоступен: нет связи с приложением', listings: [], __unavailable: true });
          return;
        }
        Promise.resolve(api.getMarket()).then((res) => {
          if (!res || typeof res !== 'object') finish({ ok: false, loading: false, error: 'Рынок вернул пустой ответ', listings: [] });
          else finish(res);
        }).catch((err) => {
          finish({ ok: false, loading: false, error: String(err && err.message ? err.message : (err || 'Ошибка загрузки рынка')), listings: [] });
        });
      } catch (err) {
        finish({ ok: false, loading: false, error: String(err && err.message ? err.message : err), listings: [] });
      }
    }

    function scheduleBuyFollowup() {
      for (const t of followupTimers) clearTimeout(t);
      followupTimers = [];
      for (const delay of [350, 1000, 2200]) {
        followupTimers.push(setTimeout(() => { if (active) fetchMarket(true); }, delay));
      }
    }

    function startPolling() {
      if (pollTimer) return;
      pollTimer = setInterval(() => { if (active) fetchMarket(false); }, POLL_MS);
    }

    function stopPolling() {
      if (!pollTimer) return;
      clearInterval(pollTimer);
      pollTimer = 0;
    }

    /* ---------------------------------------------------------------- toast */

    function showToast(text, kind) {
      if (!els.toast) return;
      els.toast.textContent = text;
      els.toast.className = 'market-toast show ' + (kind || 'done');
      els.toast.hidden = false;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => hideToast(), 6500);
    }

    function hideToast() {
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
      if (!els.toast) return;
      els.toast.className = 'market-toast';
      els.toast.hidden = true;
    }

    /* --------------------------------------------------------------- header */

    function renderHeader() {
      const has = Boolean(data);
      const claws = has ? data.balance.claws : 0;
      const refreshing = refreshPendingUntil > Date.now() || (has && data.loading === true && !data.ok);
      const loadingFirst = has && data.loading === true && !data.ok && !hasData();
      const balText = !has || loadingFirst ? 'Загрузка…'
        : (data.ok === false && !hasData() ? '— claws' : `${fmtPrice(claws)} claws`);
      const statusKey = [balText, refreshing ? '1' : '0', has ? data.error : '', has ? (data.loading ? '1' : '0') : '0', data && data.ok ? '1' : '0'].join('|');
      if (statusKey !== lastHeaderSig) {
        lastHeaderSig = statusKey;
        if (els.balance) els.balance.textContent = balText;
        if (els.refresh) {
          els.refresh.textContent = refreshing ? 'Обновление…' : 'Обновить';
          els.refresh.classList.toggle('busy', refreshing);
          if (els.refresh.disabled !== (refreshPendingUntil > Date.now())) els.refresh.disabled = refreshPendingUntil > Date.now();
        }
      }
    }

    // The «Обновление…» label is time-boxed: once the short pending window
    // expires, repaint the header even if no new market data arrived yet.
    function armRefreshUi(ms) {
      if (refreshUiTimer) clearTimeout(refreshUiTimer);
      refreshUiTimer = setTimeout(() => {
        refreshUiTimer = 0;
        refreshPendingUntil = 0;
        lastHeaderSig = '';
        if (active) renderHeader();
      }, ms || 1550);
    }

    function renderStatus() {
      const el = els.status;
      if (!el) return;
      let text = '';
      let kind = '';
      if (data && data.error) { text = data.error; kind = 'error'; }
      else if (!data || (data.loading === true && !hasData())) { text = 'Загрузка рынка…'; kind = 'loading'; }
      else if (data.loading === true) { text = 'Обновление данных…'; kind = 'loading'; }
      const sig = kind + '|' + text;
      if (sig === lastStatusSig) return;
      lastStatusSig = sig;
      el.hidden = !text;
      el.className = 'market-status' + (kind ? ' ' + kind : '');
      el.innerHTML = text
        ? (kind === 'loading' ? '<span class="acct-spinner" aria-hidden="true"></span>' : '') + `<span>${esc(text)}</span>`
        : '';
    }

    function renderCount(n, total) {
      if (!els.count) return;
      const text = `Найдено: ${n} из ${total}`;
      if (text === lastCountText) return;
      lastCountText = text;
      els.count.textContent = text;
    }

    /* ---------------------------------------------------------- species UI */

    function syncSpecies() {
      if (!els.species) return;
      const species = data && Array.isArray(data.species) ? data.species : [];
      const sig = JSON.stringify(species.map((s) => [s.cls, s.name, s.count]));
      if (sig !== lastSpeciesSig) {
        lastSpeciesSig = sig;
        const current = filters.species;
        els.species.innerHTML = '<option value="">Все виды</option>' + species.map((s) => {
          const label = `${s.name}${s.count ? ' (' + s.count + ')' : ''}`;
          return `<option value="${esc(s.cls)}">${esc(label)}</option>`;
        }).join('');
        if (current && species.some((s) => s.cls === current)) els.species.value = current;
        else {
          els.species.value = '';
          if (filters.species) {
            filters.species = '';
            filteredCache = null;
          }
        }
      }
    }

    /* -------------------------------------------------------------- listing */

    function discountBadgeText(l) {
      if (l.discountPct > 0) return `-${l.discountPct}%`;
      if (l.discountPct < 0) return `+${Math.abs(l.discountPct)}%`;
      return '';
    }

    function listingAgeShort(l) {
      const now = Date.now();
      if (l.createdAt && now > l.createdAt) return `${humanSpan(now - l.createdAt)} на рынке`;
      if (l.expiresAt && l.expiresAt > now) return `ещё ${humanSpan(l.expiresAt - now)}`;
      if (l.durationDays) return `${l.durationDays} дн`;
      return '';
    }

    function listingTimeDetail(l) {
      const now = Date.now();
      const parts = [];
      if (l.createdAt && now > l.createdAt) parts.push(`${humanSpan(now - l.createdAt)} на рынке`);
      else if (l.durationDays) parts.push(`срок ${l.durationDays} дн`);
      if (l.expiresAt) {
        if (l.expiresAt > now) parts.push(`ещё ${humanSpan(l.expiresAt - now)}`);
        else parts.push('срок истёк');
      }
      return parts.join(' · ') || '—';
    }

    function renderList(opts) {
      const list = els.list;
      if (!list) return;
      const options = opts || {};
      const has = hasData();
      const total = data ? data.listings.length : 0;
      const filtered = getFiltered();
      renderCount(filtered.length, total);
      const shown = filtered.slice(0, limit);
      const loadingOnly = (!data || (data.loading === true && !has)) && !data?.error;
      const errorOnly = Boolean(data && data.error && !has);
      const sig = JSON.stringify([
        data ? data.error || '' : '', loadingOnly, errorOnly, data ? data.ok === true : false,
        shown.map((l) => [l.idKey, l.dino, l.growPct, l.isPrime, l.price, l.discountPct, l.elderStacks, l.mutationCount, l.sellerName, l.createdAt, l.expiresAt, l.loc ? 1 : 0]),
        selectedId, shown.length, filtered.length, limit, loadingOnly
      ]);
      if (!options.force && sig === lastListSig) return;
      lastListSig = sig;
      const scroller = els.block;
      const keepScroll = options.preserveScroll && scroller ? scroller.scrollTop : 0;
      if (errorOnly) {
        list.innerHTML = `<div class="market-empty error"><div class="market-empty-title">Не удалось загрузить рынок</div><div class="market-empty-text">${esc(data.error)}</div><button id="market-retry" class="market-retry" type="button" data-market-retry>Повторить</button></div>`;
      } else if (loadingOnly) {
        list.innerHTML = '<div class="market-empty"><div class="market-empty-loading"><span class="acct-spinner" aria-hidden="true"></span><span>Загрузка рынка…</span></div></div>';
      } else if (!has) {
        list.innerHTML = `<div class="market-empty"><div class="market-empty-icon" aria-hidden="true">◇</div><div class="market-empty-title">Ничего не найдено — измените фильтры</div><div class="market-empty-text">${data && data.error ? esc(data.error) : 'На рынке пока нет активных лотов'}</div></div>`;
      } else if (!filtered.length) {
        list.innerHTML = '<div class="market-empty"><div class="market-empty-icon" aria-hidden="true">◇</div><div class="market-empty-title">Ничего не найдено — измените фильтры</div><button class="market-retry" type="button" data-market-reset>Сбросить фильтры</button></div>';
      } else {
        const cards = shown.map((l) => {
          const badge = discountBadgeText(l);
          const badgeCls = l.discountPct > 0 ? 'good' : (l.discountPct < 0 ? 'bad' : '');
          const age = listingAgeShort(l);
          const isSel = l.idKey === selectedId;
          return `<button type="button" class="market-card${isSel ? ' selected' : ''}${l.discountPct > 0 ? ' deal' : ''}" data-market-id="${esc(l.idKey)}" aria-pressed="${isSel ? 'true' : 'false'}">
              <span class="mc-row mc-row1">
                <span class="mc-name">${esc(l.dino)}</span>
                ${l.isPrime ? '<span class="mc-prime">PRIME</span>' : ''}
                ${l.isWindow ? '<span class="mc-window">ОКНО</span>' : ''}
                ${badge ? `<span class="mc-disc ${badgeCls}">${esc(badge)}</span>` : ''}
                <span class="mc-price">${esc(fmtPrice(l.price))}<small> claws</small></span>
              </span>
              <span class="mc-row mc-row2">
                <span class="mc-grow">${l.growPct}%</span>
                ${l.elderStacks > 0 ? `<span class="mc-birth">перерождений: ${l.elderStacks}</span>` : ''}
                <span class="mc-muts">мутаций: ${l.mutationCount}</span>
                ${l.loc ? '<span class="mc-pin" title="Показан на карте" aria-label="Показан на карте"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.4"/></svg></span>' : ''}
                ${age ? `<span class="mc-age">${esc(age)}</span>` : ''}
              </span>
              <span class="mc-row mc-row3"><span class="mc-seller">${esc(l.sellerName)}</span></span>
            </button>`;
        }).join('');
        const more = filtered.length > shown.length
          ? `<button id="market-more" class="market-more" type="button" data-market-more>Показать ещё · осталось ${filtered.length - shown.length}</button>`
          : '';
        list.innerHTML = cards + more;
      }
      if (scroller) {
        if (options.preserveScroll) scroller.scrollTop = keepScroll;
        else if (options.scrollTop === 0) scroller.scrollTop = 0;
      }
    }

    /* --------------------------------------------------------------- detail */

    function buyStateFor(listing) {
      const buying = effectiveBuying();
      const busy = buying.state === 'buying';
      const mine = buying.id !== null && buying.id !== undefined && String(buying.id) === listing.idKey;
      const elig = data ? data.eligibility : { allowed: true };
      const balance = data ? data.balance.claws : 0;
      const ineligible = elig.allowed === false;
      const poor = balance < listing.price;
      let reason = '';
      if (ineligible) {
        const detail = eligibilityDetail(elig);
        reason = 'Покупка недоступна' + (detail ? ': ' + detail : '');
      } else if (poor) reason = 'Недостаточно Claws';
      else if (busy && !mine) reason = 'Покупка уже идёт…';
      return { buying, busy, mine, ineligible, poor, disabled: ineligible || poor || busy, reason };
    }

    function buyResultHtml(listing) {
      const buying = effectiveBuying();
      let html = '';
      const sameTarget = !listing || buying.id === null || buying.id === undefined || String(buying.id) === listing.idKey;
      if (buying.state === 'done' && sameTarget) {
        const extra = buying.message && !/купили!/i.test(buying.message) ? `<span class="md-result-sub">${esc(buying.message)}</span>` : '';
        html += `<div class="md-buy-result done" role="status"><b>Купили! Динозавр в слотах</b>${extra}</div>`;
      }
      if (buying.state === 'error') {
        const extra = buying.message ? `<span class="md-result-sub">${esc(buying.message)}</span>` : '<span class="md-result-sub">Не удалось купить динозавра</span>';
        html += `<div class="md-buy-result error" role="alert"><b>Ошибка покупки</b>${extra}</div>`;
      }
      return html;
    }

    function vitalsHtml(listing) {
      const v = listing.vitals || {};
      return VITALS.map(([key, label, color]) => {
        const val = v[key] === null || v[key] === undefined ? null : Math.max(0, Math.min(100, Math.round(Number(v[key]) || 0)));
        const width = val === null ? 0 : val;
        return `<div class="md-vital" data-vital="${key}"><span class="md-vital-l">${label}</span><span class="md-vital-bar"><i style="width:${width}%;background:${color}"></i></span><span class="md-vital-v">${val === null ? '—' : val}</span></div>`;
      }).join('');
    }

    function renderDetail() {
      const body = els.detailBody;
      if (!body) return;
      const listing = selectedListing();
      const buying = effectiveBuying();
      const balance = data ? data.balance.claws : 0;
      const elig = data ? data.eligibility : { allowed: true };
      const sig = JSON.stringify([
        listing ? [listing.idKey, listing.price, listing.growPct, listing.isPrime, listing.elderStacks, listing.mutationCount, listing.mutations, listing.vitals, listing.sellerName, listing.discountPct, listing.marketPrice, listing.refClaws, listing.loc, listing.createdAt, listing.expiresAt, listing.durationDays, listing.dino] : null,
        buying, balance, elig, data ? data.error || '' : '', selectedId
      ]);
      if (sig === lastDetailSig) return;
      lastDetailSig = sig;
      if (!listing) {
        const result = buyResultHtml(null);
        body.innerHTML = `${result}<div class="md-empty"><div class="md-empty-icon" aria-hidden="true">◇</div><div class="md-empty-title">Выберите динозавра на карте или в списке</div><div class="md-empty-text">Клик по метке на карте или по карточке лота откроет детали и покупку.</div></div>`;
        return;
      }
      const l = listing;
      const bs = buyStateFor(l);
      const badge = discountBadgeText(l);
      let discountText = '';
      let discountCls = '';
      if (l.refBase > 0) {
        if (l.discountPct > 0) { discountText = `Ниже рынка на ${l.discountPct}% · рынок ${fmtPrice(l.refBase)}`; discountCls = 'good'; }
        else if (l.discountPct < 0) { discountText = `Дороже рынка на ${Math.abs(l.discountPct)}% · рынок ${fmtPrice(l.refBase)}`; discountCls = 'bad'; }
        else { discountText = `По цене рынка · рынок ${fmtPrice(l.refBase)}`; discountCls = ''; }
      }
      const muts = l.mutations.length
        ? l.mutations.map((m) => `<span class="md-mut">${esc(m)}</span>`).join('')
        : '<span class="md-muts-empty">Нет мутаций</span>';
      const eligHtml = bs.ineligible
        ? `<div class="md-elig bad"><b>Покупка недоступна</b>${eligibilityDetail(elig) ? `<span>${esc(eligibilityDetail(elig))}</span>` : ''}</div>`
        : '';
      const btnInner = bs.busy && bs.mine
        ? '<span class="md-spinner" aria-hidden="true"></span><span>Покупка…</span>'
        : `<span>Купить за ${esc(fmtPrice(l.price))} claws</span>`;
      const result = buyResultHtml(l);
      const discLine = discountText ? `<div class="md-discount ${discountCls}">${esc(discountText)}</div>` : '';
      body.innerHTML = `<div class="md-head">
            <div class="md-name-row">
              <span class="md-name">${esc(l.dino)}</span>
              ${l.isPrime ? '<span class="md-prime">PRIME</span>' : ''}
              ${l.isWindow ? '<span class="md-window">Оконный вид</span>' : ''}
            </div>
            <div class="md-badges">
              <span class="md-badge grow">Рост ${l.growPct}%</span>
              ${l.elderStacks > 0 ? `<span class="md-badge birth">Перерождений: ${l.elderStacks}</span>` : ''}
            </div>
          </div>
          <div class="md-price-row">
            <span class="md-price">${esc(fmtPrice(l.price))}</span><span class="md-cur">claws</span>
            ${badge ? `<span class="md-disc-badge ${l.discountPct > 0 ? 'good' : (l.discountPct < 0 ? 'bad' : '')}">${esc(badge)}</span>` : ''}
          </div>
          ${discLine}
          <div class="md-block md-seller"><span class="md-k">Продавец</span><span class="md-v">${esc(l.sellerName)}</span></div>
          <div class="md-block">
            <div class="md-block-title"><span>Мутации</span><span class="md-block-count">${l.mutationCount}</span></div>
            <div class="md-muts">${muts}</div>
          </div>
          <div class="md-block">
            <div class="md-block-title"><span>Показатели</span></div>
            <div class="md-vitals">${vitalsHtml(l)}</div>
          </div>
          <div class="md-meta-grid">
            <div class="md-meta-item"><span class="md-k">На карте</span><span class="md-v ${l.loc ? 'ok' : 'dim'}">${l.loc ? 'Показан на карте' : 'Местоположение скрыто'}</span></div>
            <div class="md-meta-item"><span class="md-k">На рынке</span><span class="md-v">${esc(listingTimeDetail(l))}</span></div>
            <div class="md-meta-item"><span class="md-k">Баланс</span><span class="md-v">${esc(fmtPrice(balance))} claws</span></div>
          </div>
          ${eligHtml}
          ${result}
          <div class="md-buy-wrap">
            <button id="market-buy" class="md-buy${bs.disabled ? ' is-disabled' : ''}${bs.busy && bs.mine ? ' is-buying' : ''}" type="button" data-price="${l.price}"${bs.disabled ? ' disabled' : ''}>${btnInner}</button>
            ${bs.reason ? `<div class="md-buy-reason">${esc(bs.reason)}</div>` : ''}
          </div>`;
    }

    /* --------------------------------------------------------- confirm modal */

    function openConfirm() {
      const listing = selectedListing();
      if (!listing || !els.modal) return;
      const bs = buyStateFor(listing);
      if (bs.disabled) return;
      pendingConfirmId = listing.idKey;
      if (els.mbTitle) els.mbTitle.textContent = `Купить ${listing.dino} за ${fmtPrice(listing.price)} claws?`;
      if (els.mbText) els.mbText.textContent = `Спишется ${fmtPrice(listing.price)} claws. Динозавр появится в ваших слотах.`;
      if (els.mbSummary) {
        els.mbSummary.innerHTML = `<span class="mb-sum-name">${esc(listing.dino)}</span><span class="mb-sum-grow">${listing.growPct}%</span>${listing.isPrime ? '<span class="mb-sum-prime">PRIME</span>' : ''}<span class="mb-sum-price">${esc(fmtPrice(listing.price))} claws</span>`;
      }
      els.modal.hidden = false;
      els.modal.classList.add('open');
      if (els.mbConfirm) {
        els.mbConfirm.disabled = false;
        try { els.mbConfirm.focus(); } catch (err) { /* ignore */ }
      }
    }

    function closeConfirm() {
      pendingConfirmId = '';
      if (!els.modal) return;
      els.modal.hidden = true;
      els.modal.classList.remove('open');
    }

    function confirmBuy() {
      if (!pendingConfirmId) return;
      const listing = selectedListing();
      if (!listing || listing.idKey !== pendingConfirmId) { closeConfirm(); return; }
      const bs = buyStateFor(listing);
      if (bs.disabled) { closeConfirm(); return; }
      // Only the explicit confirmation sends the purchase command.
      localBuying = {
        id: listing.id,
        ts: Date.now(),
        baselineBuyingTs: data && data.buying ? (data.buying.ts || 0) : 0
      };
      pendingConfirmId = '';
      if (els.modal) { els.modal.hidden = true; els.modal.classList.remove('open'); }
      send('market_buy', { id: listing.id });
      renderAll();
    }

    /* ------------------------------------------------------------- actions */

    function selectListing(idStr, opts) {
      const options = opts || {};
      const id = String(idStr);
      if (!data) return;
      const listing = data.listings.find((l) => l.idKey === id);
      if (!listing) return;
      selectedId = id;
      if (options.from === 'map') {
        const idx = getFiltered().findIndex((l) => l.idKey === id);
        if (idx >= limit) limit = Math.ceil((idx + 1) / PAGE_SIZE) * PAGE_SIZE;
        renderAll();
        requestMapRender();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const scroller = els.block;
            const card = els.list ? els.list.querySelector('.market-card.selected') : null;
            if (!card || !scroller) return;
            const stickyH = els.sticky ? els.sticky.offsetHeight : 0;
            const top = card.offsetTop - stickyH - 8;
            const bottom = card.offsetTop + card.offsetHeight + 10;
            if (scroller.scrollTop > top) scroller.scrollTop = Math.max(0, top);
            else if (scroller.scrollTop + scroller.clientHeight < bottom) scroller.scrollTop = Math.max(0, bottom - scroller.clientHeight);
          });
        }
        return;
      }
      renderAll();
      requestMapRender();
    }

    function filtersChanged(opts) {
      const options = opts || {};
      limit = PAGE_SIZE;
      filteredCache = null;
      const filtered = getFiltered();
      if (selectedId && !filtered.some((l) => l.idKey === selectedId)) selectedId = '';
      renderAll();
      if (!options.keepScroll) {
        lastListSig = '';
        renderList({ force: true, scrollTop: 0 });
      }
      requestMapRender();
    }

    function resetFilters() {
      Object.assign(filters, DEFAULT_FILTERS);
      syncFilterInputs();
      filtersChanged();
    }

    function syncFilterInputs() {
      if (els.search) els.search.value = filters.search;
      if (els.species) els.species.value = filters.species;
      if (els.sort) els.sort.value = filters.sort;
      if (els.priceMin) els.priceMin.value = filters.priceMin;
      if (els.priceMax) els.priceMax.value = filters.priceMax;
      if (els.growth) els.growth.value = String(filters.growthMin);
      if (els.mutations) els.mutations.value = String(filters.mutMin);
      if (els.discount) els.discount.value = String(filters.discountMin);
      if (els.prime) { els.prime.classList.toggle('on', filters.prime); els.prime.setAttribute('aria-pressed', filters.prime ? 'true' : 'false'); }
      if (els.deals) { els.deals.classList.toggle('on', filters.dealsOnly); els.deals.setAttribute('aria-pressed', filters.dealsOnly ? 'true' : 'false'); }
    }

    function manualRefresh() {
      refreshPendingUntil = Date.now() + 1500;
      armRefreshUi(1550);
      lastHeaderSig = '';
      renderHeader();
      send('market_refresh', {});
      fetchMarket(true);
    }

    function showMore() {
      limit += PAGE_SIZE;
      renderAll();
    }

    /* ---------------------------------------------------------------- render */

    function renderAll() {
      syncSpecies();
      renderHeader();
      renderStatus();
      renderList({ preserveScroll: true });
      renderDetail();
      if (els.block && !els.block.hidden) {
        // no-op: layout is CSS driven; keeps tests able to call renderAll safely
      }
    }

    /* -------------------------------------------------------------- events */

    if (els.search) {
      els.search.addEventListener('input', () => {
        filters.search = els.search.value || '';
        filtersChanged();
      });
    }
    if (els.species) {
      els.species.addEventListener('change', () => {
        filters.species = els.species.value || '';
        filtersChanged();
      });
    }
    if (els.sort) {
      els.sort.addEventListener('change', () => {
        filters.sort = SORT_VALUES.includes(els.sort.value) ? els.sort.value : 'deal';
        filtersChanged();
      });
    }
    const onPrice = () => {
      filters.priceMin = els.priceMin ? els.priceMin.value : '';
      filters.priceMax = els.priceMax ? els.priceMax.value : '';
      filtersChanged();
    };
    if (els.priceMin) els.priceMin.addEventListener('input', onPrice);
    if (els.priceMax) els.priceMax.addEventListener('input', onPrice);
    if (els.growth) {
      els.growth.addEventListener('change', () => {
        filters.growthMin = Number(els.growth.value) || 0;
        filtersChanged();
      });
    }
    if (els.mutations) {
      els.mutations.addEventListener('change', () => {
        filters.mutMin = Number(els.mutations.value) || 0;
        filtersChanged();
      });
    }
    if (els.discount) {
      els.discount.addEventListener('change', () => {
        filters.discountMin = Number(els.discount.value) || 0;
        filtersChanged();
      });
    }
    if (els.prime) {
      els.prime.addEventListener('click', () => {
        filters.prime = !filters.prime;
        els.prime.classList.toggle('on', filters.prime);
        els.prime.setAttribute('aria-pressed', filters.prime ? 'true' : 'false');
        filtersChanged();
      });
    }
    if (els.deals) {
      els.deals.addEventListener('click', () => {
        filters.dealsOnly = !filters.dealsOnly;
        els.deals.classList.toggle('on', filters.dealsOnly);
        els.deals.setAttribute('aria-pressed', filters.dealsOnly ? 'true' : 'false');
        filtersChanged();
      });
    }
    if (els.reset) {
      els.reset.addEventListener('click', () => resetFilters());
    }
    if (els.refresh) {
      els.refresh.addEventListener('click', () => manualRefresh());
    }
    if (els.list) {
      els.list.addEventListener('click', (event) => {
        const t = event.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-market-retry]')) { manualRefresh(); return; }
        if (t.closest('[data-market-reset]')) { resetFilters(); return; }
        if (t.closest('[data-market-more]')) { showMore(); return; }
        const card = t.closest('[data-market-id]');
        if (card) selectListing(card.dataset.marketId, { from: 'list' });
      });
    }
    if (els.detailBody) {
      els.detailBody.addEventListener('click', (event) => {
        const t = event.target;
        if (!t || !t.closest) return;
        if (t.closest('#market-buy')) openConfirm();
      });
    }
    if (els.mbCancel) els.mbCancel.addEventListener('click', () => closeConfirm());
    if (els.mbConfirm) els.mbConfirm.addEventListener('click', () => confirmBuy());
    if (els.modal) {
      els.modal.addEventListener('click', (event) => {
        if (event.target === els.modal) closeConfirm();
      });
    }
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && els.modal && !els.modal.hidden) {
        event.preventDefault();
        event.stopPropagation();
        closeConfirm();
      }
    });

    /* -------------------------------------------------------------- public */

    function onState(state) {
      hostState = state || null;
      if (!active) return;
      const sumKey = JSON.stringify(hostState && hostState.market ? hostState.market : null);
      if (sumKey !== onState._lastSum) {
        onState._lastSum = sumKey;
        renderAll();
      }
    }

    function onActivate() {
      const was = active;
      active = true;
      refreshPendingUntil = Date.now() + 1600;
      armRefreshUi(1650);
      lastHeaderSig = '';
      renderAll();
      startPolling();
      if (!was) {
        // Entering the market: ask the backend to refresh (it throttles), then
        // pull whatever the file currently holds right away.
        send('market_refresh', {});
        fetchMarket(true);
        requestMapRender();
      }
    }

    function onDeactivate() {
      active = false;
      stopPolling();
      refreshPendingUntil = 0;
      if (refreshUiTimer) { clearTimeout(refreshUiTimer); refreshUiTimer = 0; }
      closeConfirm();
      for (const t of followupTimers) clearTimeout(t);
      followupTimers = [];
    }

    function getMapMarkers() {
      return getFiltered().filter((l) => l.loc).map((l) => ({
        market: true,
        id: l.id,
        name: l.dino,
        dino: l.dino,
        grow: l.growPct,
        rebirths: l.elderStacks,
        price: l.price,
        kind: 'unknown',
        fx: l.loc.fx,
        fy: l.loc.fy,
        steamId: ''
      }));
    }

    function getSelectedId() {
      return selectedId || '';
    }

    const api = {
      onState,
      onActivate,
      onDeactivate,
      fetchMarket,
      selectFromMap: (id) => selectListing(id, { from: 'map' }),
      getMapMarkers,
      getSelectedId,
      debug: () => ({
        active,
        filters: Object.assign({}, filters),
        selectedId,
        limit,
        total: data ? data.listings.length : 0,
        filteredCount: getFiltered().length,
        filteredIds: getFiltered().map((l) => l.idKey),
        markerCount: getFiltered().filter((l) => l.loc).length,
        buying: effectiveBuying(),
        localBuying,
        confirmOpen: pendingConfirmId !== '',
        data: data ? { ok: data.ok, loading: data.loading, error: data.error, updatedAt: data.updatedAt, count: data.count, balance: data.balance, eligibility: data.eligibility, buying: data.buying } : null
      })
    };
    window.__genomaMarket = api;
    return api;
  }

  window.GenomaMarketUI = { create };
})();
