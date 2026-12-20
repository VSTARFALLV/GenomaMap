/*
 * GenomaMap overlay — вкладка «АККАУНТ».
 *
 * Модуль отвечает только за DOM внутри #account-block (левая карточка:
 * профиль + скины) и #account-workspace (центр: последние бои + чат).
 * Состояние приходит нормализованным из map.js (state.account), команды
 * уходят через bridge.sendCommand. Никаких сетевых вызовов и 3D здесь нет.
 */
(function () {
  'use strict';

  const RARITY_LABELS = {
    common: 'Обычная',
    uncommon: 'Необычная',
    rare: 'Редкая',
    epic: 'Эпическая',
    legendary: 'Легендарная',
    mythic: 'Мифическая',
    winter: 'Зимняя',
    halloween: 'Хэллоуинская',
    summer: 'Летняя',
    spring: 'Весенняя',
    autumn: 'Осенняя',
    event: 'Событийная',
    seasonal: 'Сезонная',
    exclusive: 'Эксклюзивная',
    starter: 'Стартовая',
    premium: 'Премиальная',
    special: 'Особая',
    unique: 'Уникальная'
  };

  const STATUS_LABELS = {
    open: 'Переписка открыта',
    pending: 'Ожидает подтверждения',
    incoming: 'Входящий запрос',
    declined: 'Запрос отклонён',
    closed: 'Переписка закрыта',
    blocked: 'Заблокировано'
  };

  const ICON_KILL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 17.5 3 6V3h3l11.5 11.5"/><path d="m13 19 6-6"/><path d="m16 16 4 4"/><path d="m19 21 2-2"/></svg>';
  const ICON_DEATH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a8 8 0 0 0-8 8c0 2.6 1.2 4.6 3 5.8V20h10v-3.2c1.8-1.2 3-3.2 3-5.8a8 8 0 0 0-8-8Z"/><circle cx="9" cy="11" r="1.4" fill="currentColor" stroke="none"/><circle cx="15" cy="11" r="1.4" fill="currentColor" stroke="none"/><path d="M9.5 20v-2.2M14.5 20v-2.2"/></svg>';
  const ICON_SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4 20-7Z"/></svg>';

  function esc(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toMs(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    if (n >= 1e11) return n;          // ms epoch
    if (n >= 1e8) return n * 1000;    // seconds epoch
    return n;
  }

  function fmtNum(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n);
    const sign = rounded < 0 ? '-' : '';
    return sign + String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function formatPlaytime(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    const h = Math.floor(total / 3600);
    const m = Math.round((total % 3600) / 60);
    if (h > 0) return `${h} ч ${m} мин`;
    return `${m} мин`;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatClock(ts) {
    const ms = toMs(ts);
    if (!ms) return '';
    const d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function formatFull(ts) {
    const ms = toMs(ts);
    if (!ms) return '';
    const d = new Date(ms);
    return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function relTime(ts) {
    const ms = toMs(ts);
    if (!ms) return '';
    const diff = Date.now() - ms;
    if (diff < 10000) return 'только что';
    const s = Math.floor(diff / 1000);
    if (s < 60) return `${s} с назад`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} мин назад`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ч назад`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} ${plural(d, 'день', 'дня', 'дней')} назад`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo} ${plural(mo, 'месяц', 'месяца', 'месяцев')} назад`;
    const y = Math.floor(mo / 12);
    return `${y} ${plural(y, 'год', 'года', 'лет')} назад`;
  }

  function initials(name) {
    const clean = String(name || '').replace(/[\[\]<>(){}|]/g, ' ').trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0].slice(0, 1) + parts[1].slice(0, 1)).toUpperCase();
  }

  function resolveUrl(url, base) {
    const value = String(url || '').trim();
    if (!value) return '';
    if (/^(https?:|data:|file:|blob:)/i.test(value)) return value;
    if (value.charAt(0) === '/' && base) return String(base).replace(/\/+$/, '') + value;
    return value;
  }

  function avatarHtml(person, cls, base) {
    const p = person && typeof person === 'object' ? person : {};
    const name = p.personaName || p.name || 'Игрок';
    const url = resolveUrl(p.avatar || p.avatarSteam || '', base);
    const fb = esc(initials(name));
    if (url) {
      return `<span class="avatar ${cls || ''}"><img class="avatar-img" src="${esc(url)}" alt="" draggable="false"><span class="avatar-fb" hidden>${fb}</span></span>`;
    }
    return `<span class="avatar ${cls || ''} avatar-fallback"><span class="avatar-fb">${fb}</span></span>`;
  }

  function rarityLabel(rarity) {
    const key = String(rarity === null || rarity === undefined ? '' : rarity).trim().toLowerCase();
    if (RARITY_LABELS[key]) return RARITY_LABELS[key];
    if (!key) return 'Обычная';
    return key.charAt(0).toUpperCase() + key.slice(1);
  }

  function rarityClass(rarity) {
    return String(rarity === null || rarity === undefined ? '' : rarity).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '') || 'common';
  }

  function swatchHtml(colors) {
    const list = Array.isArray(colors)
      ? colors.filter((c) => typeof c === 'string' && c.trim()).slice(0, 8)
      : [];
    if (!list.length) {
      return '<span class="skin-swatch skin-swatch-empty" aria-hidden="true"><i></i><i></i><i></i></span>';
    }
    return '<span class="skin-swatch" aria-hidden="true">' + list.map((c) => `<i style="background:${esc(c.trim())}"></i>`).join('') + '</span>';
  }

  function create(bridge) {
    const send = (cmd, args) => {
      if (bridge && typeof bridge.sendCommand === 'function') bridge.sendCommand(cmd, args || {});
    };
    const getState = () => (bridge && typeof bridge.getState === 'function' ? bridge.getState() : null);

    const els = {
      info: document.getElementById('big-info'),
      block: document.getElementById('account-block'),
      profile: document.getElementById('account-profile'),
      skins: document.getElementById('account-skins'),
      skinsCount: document.getElementById('account-skins-count'),
      skinStatus: document.getElementById('skin-status'),
      skinConfirm: document.getElementById('skin-confirm'),
      workspace: document.getElementById('account-workspace'),
      combatList: document.getElementById('combat-list'),
      combatTotals: document.getElementById('combat-totals'),
      combatRefresh: document.getElementById('combat-refresh'),
      combatChips: Array.from(document.querySelectorAll('.combat-chip')),
      chatView: document.getElementById('chat-view')
    };

    let active = false;
    let account = null;
    let baseUrl = '';
    let lastAccountSig = '';
    let lastProfileHtml = '';
    let lastSkinsSig = '';
    let lastCombatSig = '';
    let lastTotalsText = '';
    let combatFilter = 'all';
    // Skin selection is a two-step flow: clicking a card only sets a local
    // draft; «Подтвердить выбор» (#skin-confirm) is the only place that sends
    // account_select_skin. The saved ✓ always mirrors state.account.selected_skin.
    let skinDraft = null;
    let skinSaving = false;
    let skinSaveAttempted = false;
    let skinSaveError = '';
    let skinSelectSends = 0;
    let skinErrorBaseline = '';
    let skinSaveTimer = 0;
    let skinJustSavedUntil = 0;
    let lastSkinFooterKey = '';
    let lastRefreshSentAt = 0;
    let refreshPendingUntil = 0;

    // chat list
    let chatViewMode = '';
    let listSearchEl = null;
    let listItemsEl = null;
    let unreadEl = null;
    let lastListSig = '';
    let chatQuery = '';

    // chat room
    let roomId = '';
    let roomEls = null;
    let lastHeaderSig = '';
    let lastBannerSig = '';
    let lastMsgsSig = '';
    let lastStatusSig = '';
    let composerDraft = '';
    let pendingSendText = '';
    let pendingSendUntil = 0;
    let localSendingUntil = 0;
    let lastChatErrorRestored = '';
    let wasSending = false;
    let pendingOpenId = '';
    let pendingOpenUntil = 0;
    let pendingCloseUntil = 0;
    let decidePendingUntil = 0;

    let tickTimer = 0;

    /* ------------------------------------------------------------- profile */

    function renderProfile() {
      const box = els.profile;
      if (!box) return;
      const a = account || {};
      const p = a.profile;
      let html;
      if (a.profileError) {
        html = `<div class="acct-state error"><span class="acct-state-msg">${esc(a.profileError)}</span><button class="acct-retry" type="button" data-account-retry>Повторить</button></div>`;
      } else if (!p) {
        html = `<div class="acct-state"><span class="acct-spinner" aria-hidden="true"></span><span class="acct-state-msg">Загрузка профиля…</span></div>`;
      } else {
        const kd = p.kd === null || p.kd === undefined || !Number.isFinite(Number(p.kd)) ? '—' : Number(p.kd).toFixed(2);
        const kills = p.kills === null || p.kills === undefined ? '—' : fmtNum(p.kills);
        const deaths = p.deaths === null || p.deaths === undefined ? '—' : fmtNum(p.deaths);
        const nickStyle = p.nickColor ? ` style="color:${esc(p.nickColor)}"` : '';
        const extra = [];
        if (p.playtimeSeconds !== null && p.playtimeSeconds !== undefined) {
          extra.push(`<span class="acct-extra-item"><span class="acct-extra-k">В игре:</span> ${esc(formatPlaytime(p.playtimeSeconds))}</span>`);
        }
        if (p.claws !== null && p.claws !== undefined) {
          extra.push(`<span class="acct-extra-item"><span class="acct-extra-k">Claws:</span> <b>${esc(fmtNum(p.claws))}</b></span>`);
        }
        html = `<div class="acct-head">
            ${avatarHtml({ personaName: p.personaName || 'Игрок', avatar: p.avatar }, 'acct-avatar', baseUrl)}
            <div class="acct-id">
              <div class="acct-name"${nickStyle} title="${esc(p.personaName || '')}">${esc(p.personaName || 'Игрок')}</div>
              <div class="acct-steam" title="Steam ID">Steam ID: ${esc(p.steamId || '—')}</div>
              ${extra.length ? `<div class="acct-extra">${extra.join('')}</div>` : ''}
            </div>
          </div>
          <div class="acct-stats">
            <div class="acct-kd"><span class="acct-kd-label">K/D</span><b class="acct-kd-val" data-kd>${esc(kd)}</b></div>
            <div class="acct-stat"><span class="acct-stat-l">Убийств:</span><b class="acct-stat-v" data-kills>${esc(kills)}</b></div>
            <div class="acct-stat"><span class="acct-stat-l">Смертей:</span><b class="acct-stat-v" data-deaths>${esc(deaths)}</b></div>
          </div>`;
      }
      if (html !== lastProfileHtml) {
        lastProfileHtml = html;
        box.innerHTML = html;
      }
    }

    /* --------------------------------------------------------------- skins */

    function savedSkinId(a) {
      return a && a.selected_skin ? String(a.selected_skin) : '';
    }

    function skinNameFor(items, id) {
      if (!id) return '';
      const found = items.find((s) => String(s.id) === String(id));
      return found ? (found.name || found.id || String(id)) : String(id);
    }

    function clearSkinSaveTimer() {
      if (skinSaveTimer) {
        clearTimeout(skinSaveTimer);
        skinSaveTimer = 0;
      }
    }

    function skinStateError(a) {
      if (!a) return '';
      const raw = a.skin_error || a.select_skin_error || a.error || a.profileError;
      return raw ? String(raw) : '';
    }

    // Aligns the local draft/saving flags with the latest server state:
    //  - selected_skin === draft  → save confirmed (or external change matches);
    //  - a new account error while saving → failure: keep the draft, show text.
    function reconcileSkinSave(a) {
      const saved = savedSkinId(a);
      if (skinDraft !== null && saved === skinDraft) {
        if (skinSaving || skinSaveAttempted) {
          skinSaving = false;
          skinSaveAttempted = false;
          skinSaveError = '';
          skinJustSavedUntil = Date.now() + 2500;
          clearSkinSaveTimer();
        }
        skinDraft = null;
        return;
      }
      if (skinSaving || skinSaveAttempted) {
        const err = skinStateError(a);
        if (err && err !== skinErrorBaseline) {
          skinSaving = false;
          skinSaveAttempted = false;
          skinSaveError = err;
          clearSkinSaveTimer();
        }
      }
    }

    function renderSkinFooter(a, items, saved, draft) {
      const status = els.skinStatus;
      const btn = els.skinConfirm;
      if (!status && !btn) return;
      const now = Date.now();
      const justSaved = !skinSaving && skinDraft === null && skinJustSavedUntil > now;
      const disabled = skinSaving || !draft;
      const btnText = skinSaving ? 'Сохранение…' : (justSaved ? 'Выбор сохранён ✓' : 'Подтвердить выбор');
      let statusHtml = '';
      if (skinSaveError) {
        statusHtml += `<div id="skin-error" class="skin-save-error" role="alert">${esc(skinSaveError)}</div>`;
      }
      if (skinSaving) {
        statusHtml += `<div class="skin-status-line saving"><span class="acct-spinner" aria-hidden="true"></span><span>Сохранение выбора: <b>${esc(skinNameFor(items, draft))}</b>…</span></div>`;
      } else if (draft) {
        statusHtml += `<div class="skin-status-line saved-line">Выбрано: <b>${esc(skinNameFor(items, saved) || '—')}</b></div>`
          + `<div class="skin-status-line draft-line">К выбору: <b>${esc(skinNameFor(items, draft))}</b> — нажмите «Подтвердить выбор»</div>`;
      } else if (saved) {
        statusHtml += `<div class="skin-status-line saved-line">Выбрано: <b>${esc(skinNameFor(items, saved))}</b></div>`;
      } else {
        statusHtml += '<div class="skin-status-line">Скин не выбран</div>';
      }
      const key = [statusHtml, btnText, disabled ? '1' : '0', justSaved ? '1' : '0', skinSaving ? '1' : '0'].join('|');
      if (key === lastSkinFooterKey) return;
      lastSkinFooterKey = key;
      if (status) status.innerHTML = statusHtml;
      if (btn) {
        btn.disabled = disabled;
        btn.textContent = btnText;
        btn.classList.toggle('pending', skinSaving);
        btn.classList.toggle('confirmed', justSaved);
        btn.setAttribute('aria-busy', skinSaving ? 'true' : 'false');
        btn.title = skinSaving ? 'Сохранение выбора…' : (disabled ? 'Выберите другой скин, чтобы подтвердить выбор' : 'Сохранить выбранный скин в аккаунте');
      }
    }

    function renderSkins() {
      const box = els.skins;
      const a = account || {};
      const items = Array.isArray(a.skins) ? a.skins : [];
      reconcileSkinSave(a);
      const saved = savedSkinId(a);
      const draft = skinDraft !== null && skinDraft !== saved ? skinDraft : null;
      if (els.skinsCount) els.skinsCount.textContent = items.length ? String(items.length) : '';
      if (box) {
        const sig = JSON.stringify([a.skinsLoading === true, a.skinsError || '', saved, draft, skinSaving, skinSaveError, items.map((s) => [s.id, s.name, s.rarity, s.swatch, s.usesLeft, s.usesTotal, s.dino, s.source])]);
        if (sig !== lastSkinsSig) {
          lastSkinsSig = sig;
          let html;
          if (a.skinsError) {
            html = `<div class="acct-state error"><span class="acct-state-msg">${esc(a.skinsError)}</span><button class="acct-retry" type="button" data-account-retry>Повторить</button></div>`;
          } else if (!items.length) {
            html = a.skinsLoading === true
              ? '<div class="acct-state"><span class="acct-spinner" aria-hidden="true"></span><span class="acct-state-msg">Загрузка скинов…</span></div>'
              : '<div class="acct-state"><span class="acct-state-msg">Нет доступных скинов</span></div>';
          } else {
            html = items.map((skin) => {
              const idStr = String(skin.id);
              const isSel = saved !== '' && idStr === saved;
              const isDraft = !isSel && draft !== null && idStr === draft;
              const rc = rarityClass(skin.rarity);
              const rarity = rarityLabel(skin.rarity);
              const uses = [];
              if (skin.usesTotal !== null && skin.usesTotal !== undefined) {
                uses.push(`<span class="skin-uses">Осталось: ${esc(fmtNum(skin.usesLeft === null || skin.usesLeft === undefined ? 0 : skin.usesLeft))} / ${esc(fmtNum(skin.usesTotal))}</span>`);
              } else if (skin.usesLeft !== null && skin.usesLeft !== undefined) {
                uses.push(`<span class="skin-uses">Осталось: ${esc(fmtNum(skin.usesLeft))}</span>`);
              }
              const dino = skin.dino ? `<span class="skin-dino">${esc(skin.dino)}</span>` : '';
              const check = isSel ? '✓' : (isDraft ? '…' : '');
              const stateAttr = isSel ? 'saved' : (isDraft ? 'draft' : '');
              return `<button type="button" class="skin-card rarity-${esc(rc)}${isSel ? ' selected' : ''}${isDraft ? ' draft' : ''}" data-skin-id="${esc(skin.id)}" data-state="${stateAttr}" aria-pressed="${isSel ? 'true' : 'false'}" title="${esc(skin.name)}">
                  ${swatchHtml(skin.swatch)}
                  <span class="skin-info">
                    <span class="skin-name">${esc(skin.name || skin.id || 'Скин')}</span>
                    <span class="skin-sub"><span class="skin-rarity r-${esc(rc)}">${esc(rarity)}</span>${uses.join('')}${dino}</span>
                  </span>
                  ${isDraft ? '<span class="skin-draft-tag">К выбору</span>' : ''}
                  <span class="skin-check" aria-hidden="true">${check}</span>
                </button>`;
            }).join('');
          }
          box.innerHTML = html;
        }
      }
      renderSkinFooter(a, items, saved, draft);
    }

    // Card click = local draft only. Nothing is sent to the backend here.
    function selectSkinDraft(id) {
      if (!id) return;
      const a = account || {};
      reconcileSkinSave(a);
      if (skinSaving) return; // a save is in flight: wait for its echo/error
      skinDraft = String(id);
      skinSaveError = '';
      skinJustSavedUntil = 0;
      lastSkinsSig = '';
      renderSkins();
    }

    // «Подтвердить выбор»: the one and only place that sends account_select_skin.
    function onSkinConfirm() {
      const a = account || {};
      reconcileSkinSave(a);
      const saved = savedSkinId(a);
      if (skinSaving || skinDraft === null || skinDraft === '' || skinDraft === saved) return;
      const id = skinDraft;
      skinSaving = true;
      skinSaveAttempted = true;
      skinSaveError = '';
      skinJustSavedUntil = 0;
      // Ignore an unrelated refresh error that was already on screen before the
      // click (including the previous failed attempt's text); only a *new*
      // account error while saving is treated as this save's reply. If the
      // backend fails again with the exact same text, the timeout surfaces it.
      skinErrorBaseline = skinStateError(a);
      clearSkinSaveTimer();
      skinSaveTimer = setTimeout(() => {
        skinSaveTimer = 0;
        if (!skinSaving) return;
        skinSaving = false;
        skinSaveAttempted = false;
        const curErr = skinStateError(account || {});
        skinSaveError = curErr || 'Не удалось сохранить выбор скина';
        if (active) {
          lastSkinsSig = '';
          renderSkins();
        }
      }, 4500);
      skinSelectSends += 1;
      send('account_select_skin', { id });
      lastSkinsSig = '';
      renderSkins();
    }

    /* -------------------------------------------------------------- combat */

    function updateCombatChips() {
      els.combatChips.forEach((button) => {
        const on = (button.dataset.combatFilter || 'all') === combatFilter;
        button.classList.toggle('active', on);
        button.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    function renderCombat() {
      const list = els.combatList;
      if (!list) return;
      const a = account || {};
      const combat = a.combat || { present: false, loading: true, error: '', items: [], totals: {}, more: false };
      // Totals in the panel header (fall back to the profile numbers).
      let tk = combat.totals && combat.totals.kills !== undefined && combat.totals.kills !== null ? combat.totals.kills : null;
      let td = combat.totals && combat.totals.deaths !== undefined && combat.totals.deaths !== null ? combat.totals.deaths : null;
      if (tk === null && a.profile && a.profile.kills !== null && a.profile.kills !== undefined) tk = a.profile.kills;
      if (td === null && a.profile && a.profile.deaths !== null && a.profile.deaths !== undefined) td = a.profile.deaths;
      const totalsText = tk !== null || td !== null
        ? `Убийств: ${tk === null ? '—' : fmtNum(tk)} · Смертей: ${td === null ? '—' : fmtNum(td)}`
        : '';
      if (els.combatTotals && totalsText !== lastTotalsText) {
        lastTotalsText = totalsText;
        els.combatTotals.textContent = totalsText;
      }
      const items = Array.isArray(combat.items) ? combat.items : [];
      // Backend's combat block has no loading flag of its own: while the first
      // account refresh is in flight an empty combat feed means «Загрузка…».
      const loading = combat.loading === true || (a.loading === true && !items.length);
      // Newest first regardless of the order the backend delivered them in.
      // The kill/death meaning is relative to the account owner. The backend
      // already normalises type, but derive it from killer/victim as a safety
      // net so a raw feed item can never be labelled «Вы убили» for our own death.
      const myId = a.profile && a.profile.steamId ? String(a.profile.steamId) : '';
      const ordered = items.slice()
        .sort((x, y) => (Number(y.ts) || 0) - (Number(x.ts) || 0))
        .map((item) => {
          let isKill = item.type !== 'death';
          if (myId) {
            const killerMe = Boolean(item.killer && String(item.killer.steamId || '') === myId);
            const victimMe = Boolean(item.victim && String(item.victim.steamId || '') === myId);
            if (killerMe && !victimMe) isKill = true;
            else if (victimMe && !killerMe) isKill = false;
          }
          return Object.assign({}, item, { _isKill: isKill });
        });
      const shown = combatFilter === 'all' ? ordered : ordered.filter((item) => (item._isKill ? 'kill' : 'death') === combatFilter);
      const sig = JSON.stringify([
        combat.present === true, loading, combat.error || '', combat.more === true,
        combatFilter,
        shown.map((it) => [it.id, it.ts, it._isKill ? 'kill' : 'death', it.killer && [it.killer.name, it.killer.dino, it.killer.growth], it.victim && [it.victim.name, it.victim.dino, it.victim.growth]])
      ]);
      if (sig === lastCombatSig) return;
      lastCombatSig = sig;
      if (combat.error) {
        list.innerHTML = `<div class="acct-state error"><span class="acct-state-msg">${esc(combat.error)}</span><button class="acct-retry" type="button" data-combat-retry>Повторить</button></div>`;
        return;
      }
      if (!combat.present || (loading && !items.length)) {
        list.innerHTML = '<div class="acct-state"><span class="acct-spinner" aria-hidden="true"></span><span class="acct-state-msg">Загрузка боёв…</span></div>';
        return;
      }
      if (!ordered.length) {
        list.innerHTML = '<div class="acct-state"><span class="acct-state-msg">Пока нет боёв</span></div>';
        return;
      }
      if (!shown.length) {
        list.innerHTML = `<div class="acct-state"><span class="acct-state-msg">${combatFilter === 'kill' ? 'Убийств пока нет' : 'Смертей пока нет'}</span></div>`;
        return;
      }
      const rows = shown.map((item) => {
        const isKill = item._isKill === true;
        const killer = item.killer || {};
        const victim = item.victim || {};
        const oppName = isKill ? (victim.name || 'Неизвестный') : (killer.name || 'Неизвестный');
        const title = isKill ? `Вы убили ${oppName}` : `Вас убил ${oppName}`;
        const kDino = killer.dino || '?';
        const vDino = victim.dino || '?';
        const kGrow = killer.growth === null || killer.growth === undefined ? '' : ` ${Math.round(Number(killer.growth))}%`;
        const vGrow = victim.growth === null || victim.growth === undefined ? '' : ` ${Math.round(Number(victim.growth))}%`;
        const sub = `${kDino}${kGrow} → ${vDino}${vGrow}`;
        const ts = Number(item.ts) || 0;
        return `<div class="combat-row ${isKill ? 'kill' : 'death'}" data-combat-id="${esc(item.id)}" data-combat-type="${isKill ? 'kill' : 'death'}">
            <span class="combat-badge" aria-hidden="true">${isKill ? ICON_KILL : ICON_DEATH}</span>
            <span class="combat-main">
              <span class="combat-title">${esc(title)}</span>
              <span class="combat-sub">${esc(sub)}</span>
            </span>
            <span class="combat-time" data-rel-ts="${ts}" title="${esc(formatFull(ts))}">${esc(relTime(ts))}</span>
          </div>`;
      }).join('');
      list.innerHTML = rows + (combat.more === true ? `<div class="combat-more">Показаны последние ${shown.length} ${plural(shown.length, 'бой', 'боя', 'боёв')}</div>` : '');
    }

    /* --------------------------------------------------------- refresh ctl */

    function refreshThrottled(force) {
      const now = Date.now();
      if (!force && now - lastRefreshSentAt < 1800) return false;
      lastRefreshSentAt = now;
      refreshPendingUntil = now + 900;
      send('refresh_account', {});
      updateCombatRefreshButton();
      return true;
    }

    function noteRefreshSent() {
      lastRefreshSentAt = Date.now();
      refreshPendingUntil = Date.now() + 900;
      updateCombatRefreshButton();
    }

    function updateCombatRefreshButton() {
      const btn = els.combatRefresh;
      if (!btn) return;
      const pending = refreshPendingUntil > Date.now();
      const label = pending ? 'Обновление…' : 'Обновить';
      if (btn.textContent !== label) btn.textContent = label;
      if (btn.disabled !== pending) btn.disabled = pending;
      btn.classList.toggle('busy', pending);
    }

    /* ------------------------------------------------------------ chat list */

    function findChatRawId(idStr) {
      const items = account && account.chats && Array.isArray(account.chats.items) ? account.chats.items : [];
      const found = items.find((c) => String(c.id) === String(idStr));
      return found ? found.id : null;
    }

    function renderList() {
      if (!els.chatView) return;
      if (chatViewMode !== 'list' || !listItemsEl || !els.chatView.querySelector('#chat-list')) {
        chatViewMode = 'list';
        roomId = '';
        roomEls = null;
        lastListSig = '';
        lastHeaderSig = '';
        lastBannerSig = '';
        lastMsgsSig = '';
        lastStatusSig = '';
        els.chatView.innerHTML = `<div class="chat-list-head">
            <div class="chat-list-title"><span class="acct-mark"></span><span>ЧАТ</span><span id="chat-unread-total" class="chat-unread-total" hidden></span></div>
            <div class="chat-search-wrap"><input id="chat-search" class="chat-search" type="search" placeholder="Поиск по чатам" autocomplete="off" spellcheck="false" aria-label="Поиск по чатам"></div>
          </div>
          <div id="chat-list" class="chat-list"></div>`;
        listSearchEl = els.chatView.querySelector('#chat-search');
        listItemsEl = els.chatView.querySelector('#chat-list');
        unreadEl = els.chatView.querySelector('#chat-unread-total');
        if (listSearchEl) {
          listSearchEl.value = chatQuery;
          listSearchEl.addEventListener('input', () => {
            chatQuery = listSearchEl.value || '';
            lastListSig = '';
            renderChatList();
          });
        }
      }
      renderChatList();
    }

    function renderChatList() {
      if (chatViewMode !== 'list' || !listItemsEl) return;
      const a = account || {};
      const chats = a.chats || { loading: true, error: '', items: [] };
      const items = Array.isArray(chats.items) ? chats.items : [];
      const totalUnread = items.reduce((sum, c) => sum + (Number(c.unread) || 0), 0);
      if (unreadEl) {
        unreadEl.hidden = totalUnread <= 0;
        unreadEl.textContent = totalUnread > 0 ? `Непрочитанных: ${totalUnread}` : '';
      }
      const q = chatQuery.trim().toLowerCase();
      const filtered = items.filter((c) => {
        if (!q) return true;
        const p = c.person || {};
        return String(p.personaName || '').toLowerCase().includes(q) || String(p.steamId || '').toLowerCase().includes(q);
      });
      if (pendingOpenId && account && account.chat && account.chat.open) pendingOpenId = '';
      const sig = JSON.stringify([
        chats.loading === true, chats.error || '', chats.present === false, q,
        filtered.map((c) => [c.id, c.status, c.incoming === true, c.unread, c.lastAt,
          c.last ? [c.last.text || '', c.last.fromMe === true, c.last.at || 0, c.last.image || ''] : null,
          c.person ? [c.person.personaName || '', c.person.avatar || '', c.person.steamId || ''] : null]),
        pendingOpenId
      ]);
      if (sig === lastListSig) return;
      lastListSig = sig;
      if (chats.error) {
        listItemsEl.innerHTML = `<div class="acct-state error"><span class="acct-state-msg">${esc(chats.error)}</span><button class="acct-retry" type="button" data-chat-retry>Повторить</button></div>`;
        return;
      }
      if (chats.loading === true && !items.length) {
        listItemsEl.innerHTML = '<div class="acct-state"><span class="acct-spinner" aria-hidden="true"></span><span class="acct-state-msg">Загрузка чатов…</span></div>';
        return;
      }
      if (!items.length) {
        listItemsEl.innerHTML = '<div class="acct-state"><span class="acct-state-msg">Пока нет чатов</span></div>';
        return;
      }
      if (!filtered.length) {
        listItemsEl.innerHTML = '<div class="acct-state"><span class="acct-state-msg">Ничего не найдено</span></div>';
        return;
      }
      listItemsEl.innerHTML = filtered.map((chat) => {
        const person = chat.person || { personaName: 'Игрок', avatar: '', steamId: '' };
        const last = chat.last;
        let preview = 'Нет сообщений';
        if (last) {
          let body = last.text ? String(last.text) : '';
          if (!body && last.image) body = 'Фото';
          if (!body) body = 'Сообщение';
          preview = last.fromMe ? `Вы: ${body}` : body;
        }
        const ts = Number(chat.lastAt) || (last && Number(last.at)) || 0;
        const unread = Number(chat.unread) || 0;
        const opening = pendingOpenId !== '' && String(chat.id) === pendingOpenId;
        const cls = 'chat-item' + (unread > 0 ? ' unread' : '') + (chat.incoming === true ? ' incoming' : '') + (opening ? ' opening' : '');
        return `<button type="button" class="${cls}" data-chat-id="${esc(String(chat.id))}" aria-label="${esc(person.personaName || 'Чат')}">
            ${avatarHtml(person, 'chat-avatar', baseUrl)}
            <span class="chat-item-main">
              <span class="chat-item-top">
                <span class="chat-item-name">${esc(person.personaName || 'Игрок')}</span>
                ${chat.incoming === true ? '<span class="chat-tag incoming">Запрос</span>' : ''}
                <span class="chat-item-time" data-rel-ts="${ts}">${esc(relTime(ts))}</span>
              </span>
              <span class="chat-item-bottom">
                <span class="chat-item-preview">${esc(preview)}</span>
                ${unread > 0 ? `<span class="chat-unread">${unread > 99 ? '99+' : esc(String(unread))}</span>` : ''}
              </span>
            </span>
          </button>`;
      }).join('');
    }

    /* ------------------------------------------------------------ chat room */

    function buildRoom(chat) {
      const id = chat.id !== null && chat.id !== undefined ? String(chat.id) : '';
      const sameRoom = chatViewMode === 'room' && roomId === id && roomEls;
      if (!sameRoom) {
        composerDraft = '';
        pendingSendText = '';
        pendingSendUntil = 0;
        localSendingUntil = 0;
        wasSending = false;
        pendingOpenId = '';
      }
      roomId = id;
      chatViewMode = 'room';
      lastHeaderSig = '';
      lastBannerSig = '';
      lastMsgsSig = '';
      lastStatusSig = '';
      lastChatErrorRestored = '';
      pendingCloseUntil = 0;
      decidePendingUntil = 0;
      listSearchEl = null;
      listItemsEl = null;
      unreadEl = null;
      els.chatView.innerHTML = `<div class="chat-room-head" id="chat-room-head"></div>
          <div class="chat-room-banner" id="chat-room-banner" hidden></div>
          <div class="chat-messages" id="chat-messages" tabindex="0" aria-label="Сообщения"></div>
          <div class="chat-room-foot">
            <div class="chat-room-status" id="chat-room-status"></div>
            <div class="chat-composer">
              <textarea id="chat-input" class="chat-input" rows="1" maxlength="1000" placeholder="Написать сообщение…" autocomplete="off" aria-label="Текст сообщения"></textarea>
              <button id="chat-send" class="chat-send" type="button" title="Отправить (Enter)" aria-label="Отправить">${ICON_SEND}</button>
            </div>
          </div>`;
      roomEls = {
        head: els.chatView.querySelector('#chat-room-head'),
        banner: els.chatView.querySelector('#chat-room-banner'),
        msgs: els.chatView.querySelector('#chat-messages'),
        status: els.chatView.querySelector('#chat-room-status'),
        input: els.chatView.querySelector('#chat-input'),
        send: els.chatView.querySelector('#chat-send')
      };
      if (roomEls.input) roomEls.input.value = composerDraft;
      resizeInput();
    }

    function updateRoomHeader(chat) {
      if (!roomEls || !roomEls.head) return;
      const person = chat.person || { personaName: 'Собеседник', avatar: '', steamId: '' };
      const statusKey = String(chat.status || '').toLowerCase();
      const statusLabel = chat.str ? String(chat.str) : (STATUS_LABELS[statusKey] || '');
      const sig = [person.personaName, person.avatar, person.steamId, statusLabel, chat.incoming === true ? '1' : '0'].join('|');
      if (sig === lastHeaderSig) return;
      lastHeaderSig = sig;
      const sub = statusLabel ? `ЧАТ · ${statusLabel}` : 'ЧАТ';
      roomEls.head.innerHTML = `<button id="chat-back" class="chat-back" type="button" data-chat-back aria-label="Назад к списку чатов" title="Назад к списку">←</button>
          ${avatarHtml(person, 'chat-head-avatar', baseUrl)}
          <div class="chat-head-id">
            <div class="chat-head-name">${esc(person.personaName || 'Собеседник')}</div>
            <div class="chat-head-sub">${esc(sub)}</div>
          </div>`;
    }

    function updateRoomBanner(chat) {
      if (!roomEls || !roomEls.banner) return;
      const show = chat.incoming === true;
      const pending = decidePendingUntil > Date.now();
      const sig = show ? `1|${String(chat.str || '')}|${pending ? '1' : '0'}` : '0';
      if (sig === lastBannerSig) return;
      lastBannerSig = sig;
      roomEls.banner.hidden = !show;
      if (!show) {
        roomEls.banner.innerHTML = '';
        return;
      }
      const disabled = pending ? ' disabled' : '';
      roomEls.banner.innerHTML = `<div class="chat-banner-text"><b>Запрос на переписку</b><span>${esc(chat.str || 'Разрешите переписку, чтобы отвечать')}</span></div>
          <div class="chat-banner-actions">
            <button id="chat-decline" class="chat-decide decline" type="button" data-chat-decide="0"${disabled}>Отклонить</button>
            <button id="chat-accept" class="chat-decide accept" type="button" data-chat-decide="1"${disabled}>Разрешить</button>
          </div>`;
    }

    function updateRoomMessages(chat) {
      if (!roomEls || !roomEls.msgs) return;
      const msgs = Array.isArray(chat.messages) ? chat.messages : [];
      // The outgoing message reached the room: drop the local "sending" hold.
      if (pendingSendText) {
        const mine = msgs.some((m) => m.fromMe === true && String(m.text || '') === pendingSendText);
        if (mine) {
          pendingSendText = '';
          localSendingUntil = 0;
          pendingSendUntil = 0;
        }
      }
      const sig = (chat.loading === true ? 'L' : '') + '|' + (chat.incoming === true ? 'I' : '') + '|'
        + msgs.map((m) => [m.id, m.fromMe === true ? 1 : 0, m.at || 0, m.text || '', m.image || ''].join('\u0001')).join('\u0002');
      if (sig === lastMsgsSig) return;
      lastMsgsSig = sig;
      const el = roomEls.msgs;
      if (!msgs.length) {
        if (chat.loading === true) {
          el.innerHTML = '<div class="chat-empty"><span class="acct-spinner" aria-hidden="true"></span>Загрузка сообщений…</div>';
        } else if (chat.incoming === true) {
          el.innerHTML = '<div class="chat-empty">Запрос на переписку. Разрешите его, чтобы начать общение.</div>';
        } else {
          el.innerHTML = '<div class="chat-empty">Сообщений пока нет. Напишите первым!</div>';
        }
      } else {
        el.innerHTML = msgs.map((m) => {
          const isMe = m.fromMe === true;
          const hasImage = typeof m.image === 'string' && m.image.trim() !== '';
          const text = m.text ? String(m.text) : '';
          const textHtml = text ? `<div class="chat-text">${esc(text).replace(/\r?\n/g, '<br>')}</div>` : '';
          const imgHtml = hasImage
            ? `<img class="chat-img" src="${esc(resolveUrl(m.image, baseUrl))}" alt="Фото" draggable="false">`
            : '';
          const at = Number(m.at) || 0;
          const time = at ? `<div class="chat-time" title="${esc(formatFull(at))}">${esc(formatClock(at))}</div>` : '';
          return `<div class="chat-msg ${isMe ? 'me' : 'other'}${hasImage ? ' has-image' : ''}" data-msg-id="${esc(String(m.id))}"><div class="chat-bubble">${textHtml}${imgHtml}${time}</div></div>`;
        }).join('');
      }
      // Auto-scroll to the newest message whenever the list/room changed.
      const stick = () => { if (roomEls && roomEls.msgs === el) el.scrollTop = el.scrollHeight; };
      stick();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(stick);
    }

    function isLocalSending() {
      return localSendingUntil > Date.now();
    }

    function isSending(chat) {
      return Boolean(chat && chat.sending === true) || isLocalSending();
    }

    function resizeInput() {
      if (!roomEls || !roomEls.input) return;
      const ta = roomEls.input;
      ta.style.height = 'auto';
      const next = Math.min(96, Math.max(36, ta.scrollHeight || 36));
      ta.style.height = next + 'px';
    }

    function updateSendButton(chat) {
      if (!roomEls || !roomEls.send || !roomEls.input) return;
      const c = chat || (account && account.chat) || {};
      const sending = isSending(c);
      const disabled = sending || !String(roomEls.input.value || '').trim();
      if (roomEls.send.disabled !== disabled) roomEls.send.disabled = disabled;
      roomEls.send.classList.toggle('sending', sending);
    }

    function updateRoomStatus(chat) {
      if (!roomEls || !roomEls.status) return;
      const c = chat || {};
      const error = typeof c.error === 'string' ? c.error : '';
      // A failed send puts the text back into an empty composer so it is not lost.
      if (!error) {
        lastChatErrorRestored = '';
        if (pendingSendText && c.sending !== true && Date.now() > pendingSendUntil) {
          pendingSendText = '';
          localSendingUntil = 0;
        }
      } else if (error !== lastChatErrorRestored) {
        lastChatErrorRestored = error;
        localSendingUntil = 0;
        if (pendingSendText && roomEls.input && !String(roomEls.input.value || '').trim()) {
          roomEls.input.value = pendingSendText;
          composerDraft = pendingSendText;
          pendingSendText = '';
          resizeInput();
        }
      }
      const was = wasSending;
      wasSending = c.sending === true;
      if (was && !wasSending && !error && !isLocalSending()) {
        pendingSendText = '';
      }
      const sending = isSending(c);
      const typing = sending ? 'Отправка…' : '';
      const key = error + '|' + typing + '|' + (c.loading === true ? '1' : '0');
      if (key !== lastStatusSig) {
        lastStatusSig = key;
        roomEls.status.innerHTML = (error ? `<div id="chat-error" class="chat-error" role="alert">${esc(error)}</div>` : '')
          + (typing ? `<div id="chat-typing" class="chat-typing"><span class="acct-spinner" aria-hidden="true"></span>${esc(typing)}</div>` : '');
      }
      updateSendButton(c);
    }

    function renderRoom() {
      const a = account || {};
      const chat = a.chat || {};
      const id = chat.id !== null && chat.id !== undefined ? String(chat.id) : '';
      if (chatViewMode !== 'room' || roomId !== id || !roomEls || !els.chatView.querySelector('#chat-input')) buildRoom(chat);
      // Once the request is resolved (incoming flipped to false) — or the short
      // optimistic lock expired — the decision buttons are usable again for a
      // subsequent incoming request.
      if (chat.incoming !== true) decidePendingUntil = 0;
      else if (decidePendingUntil && Date.now() > decidePendingUntil) decidePendingUntil = 0;
      updateRoomHeader(chat);
      updateRoomBanner(chat);
      updateRoomMessages(chat);
      updateRoomStatus(chat);
    }

    function renderChat() {
      if (!els.chatView) return;
      const a = account || {};
      const chat = a.chat || {};
      if (pendingOpenId && (chat.open === true || Date.now() > pendingOpenUntil)) {
        if (chat.open === true) pendingOpenId = '';
        else if (Date.now() > pendingOpenUntil) pendingOpenId = '';
      }
      if (!chat.open && pendingCloseUntil) pendingCloseUntil = 0;
      if (pendingCloseUntil && Date.now() > pendingCloseUntil) pendingCloseUntil = 0;
      const closingLocally = chat.open === true && pendingCloseUntil > Date.now();
      if (chat.open === true && !closingLocally) renderRoom();
      else renderList();
    }

    function doSend() {
      if (!roomEls) return;
      const chat = (account && account.chat) || {};
      if (chat.open !== true) return;
      if (isSending(chat)) return;
      const input = roomEls.input;
      const text = String(input ? input.value : '').trim().slice(0, 1000);
      if (!text) return;
      pendingSendText = text;
      pendingSendUntil = Date.now() + 3000;
      localSendingUntil = pendingSendUntil;
      wasSending = true;
      send('account_chat_send', { text });
      if (input) input.value = '';
      composerDraft = '';
      resizeInput();
      updateRoomStatus(chat);
      updateSendButton(chat);
    }

    function onOpenChat(idStr) {
      const raw = findChatRawId(idStr);
      pendingOpenId = String(idStr);
      pendingOpenUntil = Date.now() + 5000;
      pendingCloseUntil = 0;
      lastListSig = '';
      renderChat();
      let arg = raw !== null ? raw : idStr;
      if (raw === null && /^\d+$/.test(String(idStr))) arg = Number(idStr);
      send('account_chat_open', { chatId: arg });
    }

    function onBack() {
      if (pendingCloseUntil > Date.now()) return;
      pendingCloseUntil = Date.now() + 1400;
      pendingOpenId = '';
      send('account_chat_close', {});
      renderChat();
    }

    function onDecide(accept) {
      if (decidePendingUntil > Date.now()) return;
      decidePendingUntil = Date.now() + 1500;
      lastBannerSig = '';
      if (account && account.chat) updateRoomBanner(account.chat);
      send('account_chat_decide', { accept: accept === true });
      updateRoomBanner((account && account.chat) || {});
    }

    function onMediaError(event) {
      const t = event.target;
      if (!t || t.tagName !== 'IMG') return;
      if (t.classList && t.classList.contains('avatar-img')) {
        t.hidden = true;
        const fb = t.nextElementSibling;
        if (fb && fb.classList && fb.classList.contains('avatar-fb')) fb.hidden = false;
      } else if (t.classList && t.classList.contains('chat-img')) {
        t.classList.add('broken');
        t.alt = 'Фото недоступно';
      }
    }

    /* ----------------------------------------------------------------- tick */

    function updateRelTimes() {
      if (!active || !els.workspace) return;
      const nodes = els.workspace.querySelectorAll('[data-rel-ts]');
      for (const node of nodes) {
        const ts = Number(node.dataset.relTs);
        const text = relTime(ts);
        if (node.textContent !== text) node.textContent = text;
      }
    }

    function tick() {
      if (!active) return;
      updateRelTimes();
      updateCombatRefreshButton();
      // «Выбор сохранён ✓» is shown briefly after a successful save, then the
      // footer falls back to the normal disabled «Подтвердить выбор» state.
      if (skinJustSavedUntil && Date.now() > skinJustSavedUntil) {
        skinJustSavedUntil = 0;
        renderSkins();
      }
      if (account) renderChat();
    }

    function ensureTick() {
      if (tickTimer) return;
      tickTimer = setInterval(tick, 500);
    }

    function stopTick() {
      if (!tickTimer) return;
      clearInterval(tickTimer);
      tickTimer = 0;
    }

    /* -------------------------------------------------------------- wiring */

    if (els.workspace) els.workspace.addEventListener('error', onMediaError, true);
    if (els.info) els.info.addEventListener('error', onMediaError, true);

    els.combatChips.forEach((button) => {
      button.addEventListener('click', () => {
        const next = button.dataset.combatFilter || 'all';
        if (!['all', 'kill', 'death'].includes(next)) return;
        combatFilter = next;
        updateCombatChips();
        renderCombat();
      });
    });

    if (els.combatRefresh) {
      els.combatRefresh.addEventListener('click', () => {
        refreshThrottled(true);
        lastCombatSig = '';
        renderCombat();
      });
    }

    if (els.block) {
      els.block.addEventListener('click', (event) => {
        const t = event.target;
        if (!t || !t.closest) return;
        if (t.closest('#skin-confirm')) {
          onSkinConfirm();
          return;
        }
        const skin = t.closest('[data-skin-id]');
        if (skin) {
          // Only a local draft — account_select_skin is sent by #skin-confirm.
          selectSkinDraft(skin.dataset.skinId);
          return;
        }
        if (t.closest('[data-account-retry]')) {
          refreshThrottled(true);
          lastProfileHtml = '';
          lastSkinsSig = '';
          renderProfile();
          renderSkins();
        }
      });
    }

    if (els.workspace) {
      els.workspace.addEventListener('click', (event) => {
        const t = event.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-combat-retry]')) refreshThrottled(true);
      });
    }

    if (els.chatView) {
      els.chatView.addEventListener('click', (event) => {
        const t = event.target;
        if (!t || !t.closest) return;
        if (t.closest('[data-chat-back]')) { onBack(); return; }
        const decide = t.closest('[data-chat-decide]');
        if (decide) { onDecide(decide.dataset.chatDecide === '1'); return; }
        if (t.closest('#chat-send')) { doSend(); return; }
        if (t.closest('[data-chat-retry]')) {
          refreshThrottled(true);
          lastListSig = '';
          renderChatList();
          return;
        }
        const item = t.closest('[data-chat-id]');
        if (item) onOpenChat(item.dataset.chatId);
      });
      els.chatView.addEventListener('input', (event) => {
        const t = event.target;
        if (!t || t.id !== 'chat-input') return;
        composerDraft = t.value || '';
        resizeInput();
        updateSendButton(account && account.chat);
      });
      els.chatView.addEventListener('keydown', (event) => {
        const t = event.target;
        if (!t || t.id !== 'chat-input') return;
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          doSend();
        }
      });
    }

    /* -------------------------------------------------------------- public */

    function renderAll() {
      if (!active) return;
      renderProfile();
      renderSkins();
      renderCombat();
      renderChat();
      updateCombatChips();
      updateCombatRefreshButton();
    }

    function applyState(state) {
      const st = state || {};
      baseUrl = st.base_url || baseUrl || '';
      account = st.account || null;
      let sig = '';
      try { sig = JSON.stringify(account); } catch (err) { sig = 'x' + Date.now(); }
      if (sig === lastAccountSig) return;
      lastAccountSig = sig;
      renderAll();
    }

    function onState(state) {
      if (!active) {
        // Keep the base URL fresh even while hidden (avatars may be relative).
        if (state && state.base_url) baseUrl = state.base_url;
        return;
      }
      applyState(state);
    }

    function onActivate(options) {
      active = true;
      lastAccountSig = '__activate__';
      const st = getState();
      if (st) {
        baseUrl = st.base_url || baseUrl || '';
        account = st.account || null;
      }
      renderAll();
      ensureTick();
      if (!(options && options.skipRefresh)) refreshThrottled(false);
    }

    function onDeactivate() {
      active = false;
      stopTick();
      pendingCloseUntil = 0;
      pendingOpenId = '';
      decidePendingUntil = 0;
    }

    const api = {
      onState,
      onActivate,
      onDeactivate,
      refreshThrottled,
      noteRefreshSent,
      debug: () => ({
        active,
        combatFilter,
        chatQuery,
        chatViewMode,
        roomId,
        skinDraft,
        skinSaving,
        skinSaveError,
        skinSelectSends,
        skinJustSaved: skinJustSavedUntil > Date.now(),
        pendingSendText,
        pendingOpenId
      })
    };
    window.__genomaAccountUI = api;
    return api;
  }

  window.GenomaAccountUI = { create };
})();
