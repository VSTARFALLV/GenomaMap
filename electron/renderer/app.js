/* GenomaMap launcher renderer — vanilla JS, no frameworks, no network. */
(() => {
  "use strict";

  const api = window.genoma || null;

  const STATS = [
    { key: "health", label: "Здоровье", short: "HP", color: "#ff6c84", soft: "#ffb0bd", sample: 0.78 },
    { key: "stamina", label: "Стамина", short: "ST", color: "#60ea98", soft: "#a8f5c6", sample: 0.62 },
    { key: "thirst", label: "Вода", short: "W", color: "#56d6f0", soft: "#a8ecf7", sample: 0.90 },
    { key: "hunger", label: "Еда", short: "F", color: "#fabe5c", soft: "#ffe0a8", sample: 0.45 },
  ];

  const BIND_LEFT = [
    ["toggle_visible", "Показать / скрыть"],
    ["toggle_interactive", "Режим просмотра"],
  ["big_map", "Меню"],
    ["accept_teleport", "Принять телепорт"],
    ["zoom_in", "Приблизить"],
    ["zoom_out", "Отдалить"],
    ["follow", "Слежение за игроком"],
  ];
  const BIND_RIGHT = [
    ["settings", "Открыть лаунчер"],
    ["quit", "Выход"],
  ];

  const PAGES = {
    map: { title: "МИНИКАРТА", sub: "ПАНЕЛЬ УПРАВЛЕНИЯ · THE ISLE" },
    stats: { title: "СТАТЫ", sub: "ОТОБРАЖЕНИЕ СТАТОВ НА КАРТЕ" },
    hud: { title: "HUD", sub: "ВЫНОСНАЯ ПАНЕЛЬ СТАТОВ" },
    killfeed: { title: "КИЛЛ-ФИД", sub: "ЛЕНТА УБИЙСТВ · BETA" },
    binds: { title: "БИНДЫ", sub: "ГОРЯЧИЕ КЛАВИШИ" },
  };

  const KILLFEED_ENTRIES = [
    { killer: "StarFall", victim: "Raptor", dino: "Rex", growth: 12, own: true, friend: true },
    { killer: "StarFall", victim: "Utah", dino: "Deino", growth: 8, own: true, friend: true },
    { killer: "Genoma", victim: "Dilo", dino: "Dilo", growth: 0, own: false, friend: false },
    { killer: "StarFall", victim: "Carno", dino: "Carno", growth: 5, own: true, friend: true },
    { killer: "Ally", victim: "Stego", dino: "Stego", growth: 15, own: false, friend: true },
    { killer: "Enemy", victim: "Ptera", dino: "Ptera", growth: 3, own: false, friend: false },
    { killer: "StarFall", victim: "StarFall", dino: "Rex", growth: 0, own: true, friend: true, suicide: true },
  ];

  const MOCK_STATE = {
    map_started: false,
    edit_mode: false,
    game_only: false,
    disable_minimap: false,
    hide_delay: 1.5,
    stats: { health: true, stamina: true, thirst: true, hunger: true },
    style: "bars",
    position: "caption",
    show_stats: true,
    hud: {
      enabled: true, width: 240, style: "panel",
      stats: { health: true, stamina: true, thirst: false, hunger: false },
    },
    killfeed: {
      enabled: true, style: "panel", show_dino: true, show_growth: true,
      hide_suicides: true, mode: "time", scope: "all", duration: 8, max: 5, width: 320,
    },
    colors: {
      hud: "#a855f7",
      map_stats: "#a855f7",
      killfeed: "#ff4d67",
    },
    server_online: true,
    game_active: true,
    logged_in: false,
    base_url: "https://www.genoma-evrima.ru",
    hotkeys: {
      toggle_visible: "F8", toggle_interactive: "F9", zoom_in: "+",
      zoom_out: "-", follow: "F1",
      settings: "VK:45", big_map: "M", accept_teleport: "Y", quit: "F12",
    },
    map_status: "Карта выключена",
    version: "1.12",
    ipc_port: null,
  };

  const VK_LABELS = {
    32: "Space", 9: "Tab", 13: "Enter", 27: "Esc", 38: "↑", 40: "↓",
    37: "←", 39: "→", 36: "Home", 35: "End", 45: "Ins", 46: "Del",
    33: "PgUp", 34: "PgDn", 187: "+", 189: "-", 107: "+", 109: "-",
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  let state = normalize(api ? { server_online: null } : MOCK_STATE);
  let page = "map";
  let capturing = null;
  let loginPending = false;
  let loginPendingTimer = null;
  let settingsOpen = false;
  let settingsBusy = false;
  let previewUrl = null;
  let updateInfo = { phase: "idle", latest: "", url: "", current: "", error: "" };
  const pending = new Map();
  const sendTimers = new Map();

  /* ------------------------------------------------ state helpers */

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function normalize(raw) {
    const base = clone(MOCK_STATE);
    const src = raw || {};
    const out = base;
    for (const key of Object.keys(base)) {
      if (key === "stats" || key === "hotkeys") continue;
      if (key === "hud") continue;
      if (key === "killfeed") continue;
      if (key === "colors") continue;
      if (src[key] !== undefined && src[key] !== null) out[key] = src[key];
    }
    if (src.stats) Object.assign(out.stats, src.stats);
    if (src.hotkeys) {
      out.hotkeys = Object.assign({}, base.hotkeys, src.hotkeys);
    }
    if (src.hud) {
      out.hud = Object.assign({}, base.hud, src.hud);
      out.hud.stats = Object.assign({}, base.hud.stats, src.hud.stats || {});
      if (out.hud.style !== "clean") out.hud.style = "panel";
    }
    if (src.killfeed) {
      out.killfeed = Object.assign({}, base.killfeed, src.killfeed);
    }
    if (src.colors) {
      out.colors = Object.assign({}, base.colors, src.colors);
    }
    for (const target of ["hud", "map_stats", "killfeed"]) {
      const value = String(out.colors[target] || "").trim().toLowerCase();
      out.colors[target] = /^#[0-9a-f]{6}$/.test(value)
        ? value
        : base.colors[target];
    }
    if (!["panel", "clean"].includes(out.killfeed.style)) out.killfeed.style = "panel";
    if (!["time", "count"].includes(out.killfeed.mode)) out.killfeed.mode = "time";
    if (!["all", "friends", "me"].includes(out.killfeed.scope)) out.killfeed.scope = "all";
    out.killfeed.enabled = !!out.killfeed.enabled;
    out.killfeed.show_dino = !!out.killfeed.show_dino;
    out.killfeed.show_growth = !!out.killfeed.show_growth;
    out.killfeed.hide_suicides = !!out.killfeed.hide_suicides;
    out.killfeed.duration = Math.max(3, Math.min(60, Math.round(Number(out.killfeed.duration) || 8)));
    out.killfeed.max = Math.max(1, Math.min(20, Math.round(Number(out.killfeed.max) || 5)));
    out.killfeed.width = Math.max(180, Math.min(640, Math.round(Number(out.killfeed.width) || 320)));
    out.hide_delay = Math.max(0, Math.min(5, Number(out.hide_delay) || 0));
    out.hud.width = Math.max(160, Math.min(520, Math.round(Number(out.hud.width) || 240)));
    if (out.style !== "numbers") out.style = "bars";
    if (out.position !== "panel") out.position = "caption";
    out.map_started = !!out.map_started;
    out.edit_mode = !!out.edit_mode;
    out.game_only = !!out.game_only;
    out.game_active = out.game_active !== false;
    out.show_stats = !!out.show_stats;
    out.logged_in = !!out.logged_in;
    out.disable_minimap = !!out.disable_minimap;
    out.base_url = String(out.base_url || "").indexOf("genoma-evrima.ru") !== -1
      ? "https://www.genoma-evrima.ru"
      : "https://genoma-evrima.online";
    out.hud.enabled = !!out.hud.enabled;
    for (const item of STATS) {
      out.stats[item.key] = !!out.stats[item.key];
      out.hud.stats[item.key] = !!out.hud.stats[item.key];
    }
    return out;
  }

  function getPath(path) {
    return path.split(".").reduce((obj, key) => (obj == null ? obj : obj[key]), state);
  }

  function setPathValue(path, value) {
    const parts = path.split(".");
    let obj = state;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (obj[parts[i]] == null || typeof obj[parts[i]] !== "object") obj[parts[i]] = {};
      obj = obj[parts[i]];
    }
    obj[parts[parts.length - 1]] = value;
  }

  function pendingPatch(path, value) {
    pending.set(path, { value, at: Date.now() });
    setPathValue(path, value);
  }

  function send(cmd, args) {
    if (api && typeof api.send === "function") {
      try { api.send(cmd, args || {}); } catch (err) { /* ignore */ }
    }
    /* mock mode: state already patched optimistically */
  }

  function sendThrottled(cmd, args) {
    const prev = sendTimers.get(cmd);
    if (prev) clearTimeout(prev);
    sendTimers.set(cmd, setTimeout(() => {
      sendTimers.delete(cmd);
      send(cmd, args);
    }, 40));
  }

  function optimistic(path, value, cmd, args) {
    pendingPatch(path, value);
    render();
    send(cmd, args || {});
  }

  function onState(raw) {
    const incoming = normalize(raw);
    const now = Date.now();
    for (const [path, item] of Array.from(pending.entries())) {
      const current = getPath(path);
      const same = JSON.stringify(current) === JSON.stringify(item.value);
      if (same) {
        pending.delete(path);
      } else if (now - item.at > 800) {
        pending.delete(path);
      }
    }
    state = incoming;
    if (loginPending && incoming.logged_in) {
      loginPending = false;
      if (loginPendingTimer) { clearTimeout(loginPendingTimer); loginPendingTimer = null; }
    }
    for (const [path, item] of pending.entries()) setPathValue(path, item.value);
    render();
  }

  function expirePending() {
    const now = Date.now();
    let changed = false;
    for (const [path, item] of Array.from(pending.entries())) {
      if (now - item.at > 900) { pending.delete(path); changed = true; }
    }
    if (changed) render();
  }
  setInterval(expirePending, 250);

  /* ------------------------------------------------ labels */

  function keyLabel(value) {
    const text = String(value == null ? "" : value).trim().toUpperCase();
    if (!text) return "—";
    if (text.startsWith("VK:")) {
      const code = parseInt(text.slice(3), 10);
      if (!Number.isFinite(code)) return text;
      if (code >= 0x70 && code <= 0x7b) return "F" + (code - 0x6f);
      if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code);
      if (code >= 0x30 && code <= 0x39) return String.fromCharCode(code);
      return VK_LABELS[code] || ("VK" + code);
    }
    return text;
  }

  function serverInfo(online) {
    if (online === true) return { long: "Статус: онлайн", dot: "green", color: "#4ade80" };
    return { long: "Статус: оффлайн", dot: "red", color: "#fa7080" };
  }

  /* ------------------------------------------------ static builds */

  function buildTiles(container, action) {
    container.innerHTML = STATS.map((item) => `
      <div class="tile" style="--sc:${item.color};--sc-soft:${item.soft}"
           data-action="${action}" data-key="${item.key}">
        <div class="tile-head">
          <svg class="tile-ic"><use href="#i-spark"/></svg>
          <span class="tile-label">${item.label}</span>
        </div>
        <span class="tile-short">${item.short}</span>
        <span class="switch" data-switch="${item.key}"><span class="knob"></span></span>
        <div class="tile-sub" data-sub="${item.key}">Скрыто</div>
      </div>`).join("");
  }

  function bindRow(key, label) {
    const hint = key === "toggle_interactive"
      ? ' title="F9 — режим просмотра: карта двигается, клики проходят в игру"'
      : "";
    return `<div class="bind-row">
      <span${hint}>${label}</span>
      <span class="key-pill" data-action="bind" data-key="${key}"></span>
    </div>`;
  }

  function buildBinds() {
    $("#binds-left").innerHTML = BIND_LEFT.map(([k, l]) => bindRow(k, l)).join("");
    $("#binds-right").innerHTML = BIND_RIGHT.map(([k, l]) => bindRow(k, l)).join("");
  }

  /* ------------------------------------------------ renderers */

  function renderHeader() {
    const meta = PAGES[page];
    $("#page-title").textContent = meta.title;
    $("#page-sub").textContent = meta.sub;
    $$(".nav-item").forEach((el) => el.classList.toggle("active", el.dataset.page === page));
    $$(".page").forEach((el) => el.classList.toggle("active", el.dataset.page === page));
    const titleBar = document.querySelector(".title-bar");
    if (titleBar) titleBar.classList.toggle("red", page === "killfeed");
    $("#page-title").classList.toggle("red", page === "killfeed");
    $("#page-sub").classList.toggle("red", page === "killfeed");

    const info = serverInfo(state.logged_in);
    setDot($("#chip-server-dot"), info.dot);
    $("#chip-server-text").textContent = info.long;
    $("#chip-server-text").style.color = info.color;

    const started = !!state.map_started && !state.disable_minimap;
    setDot($("#chip-map-dot"), started ? "purple" : "dim");
    $("#chip-map-text").textContent = state.map_status
      || (state.disable_minimap ? "Миникарта отключена" : (started ? "Карта показана" : "Карта выключена"));
    $("#chip-map-text").style.color = started ? "#d282ff" : "#a08cc4";
  }

  function setDot(el, tone) {
    if (!el) return;
    el.className = "dot" + (tone ? " " + tone : "");
  }

  function renderSidebar() {
    $("#tip-settings").textContent = keyLabel(state.hotkeys.settings);
    $("#tip-quit").textContent = keyLabel(state.hotkeys.quit);
    $("#tip-view").textContent = keyLabel(state.hotkeys.toggle_interactive);
    renderUpdateBadge();
  }

  function updateVersionLabel(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    return /^v/i.test(text) ? text : "v" + text;
  }

  function renderUpdateBadge() {
    const badge = $("#update-badge");
    const text = $("#update-text");
    if (!badge || !text) return;
    const latest = updateVersionLabel(updateInfo.latest);
    let label = "Проверка…";
    let tone = "checking";
    let title = "Проверка обновлений…";
    if (updateInfo.phase === "available") {
      label = "Доступно обновление " + (latest || "");
      tone = "available";
      title = updateInfo.url
        ? "Открыть релиз " + updateInfo.url
        : "Доступно обновление";
    } else if (updateInfo.phase === "none") {
      label = "Обновлений нет";
      tone = "none";
      title = updateInfo.current
        ? "Установлена версия " + updateVersionLabel(updateInfo.current) + ". Проверить снова"
        : "Проверить снова";
    } else if (updateInfo.phase === "beta") {
      label = "Бета-версия";
      tone = "beta";
      title = "Установлена бета-версия. Проверить стабильные релизы";
    } else if (updateInfo.phase === "error") {
      label = "Не удалось проверить";
      tone = "error";
      title = "Повторить проверку обновлений";
    }
    badge.className = "update-badge " + tone;
    badge.title = title;
    text.textContent = label;
  }

  async function checkForUpdate() {
    if (updateInfo.phase === "checking") return;
    updateInfo = { phase: "checking", latest: "", url: "", current: "", error: "" };
    renderUpdateBadge();
    const bridge = window.genoma;
    if (!bridge || typeof bridge.checkUpdate !== "function") {
      updateInfo.phase = "error";
      renderUpdateBadge();
      return;
    }
    try {
      const result = await Promise.race([
        Promise.resolve(bridge.checkUpdate()),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 9000)),
      ]);
      if (!result || result.ok !== true) {
        throw new Error(result && result.error ? result.error : "bad response");
      }
      const latest = String(result.latest || "");
      if (result.update === true) {
        updateInfo = {
          phase: "available",
          latest,
          url: String(result.url || ""),
          current: String(result.current || ""),
          error: "",
        };
      } else if (result.beta === true || /beta/i.test(String(result.current || ""))) {
        updateInfo = {
          phase: "beta",
          latest,
          url: String(result.url || ""),
          current: String(result.current || ""),
          error: "",
        };
      } else {
        updateInfo = {
          phase: "none",
          latest,
          url: String(result.url || ""),
          current: String(result.current || ""),
          error: "",
        };
      }
    } catch (err) {
      updateInfo = {
        phase: "error",
        latest: "",
        url: "",
        current: "",
        error: err && err.message ? err.message : "check failed",
      };
    }
    renderUpdateBadge();
  }

  function handleUpdateClick() {
    if (updateInfo.phase !== "checking") {
      const target = updateInfo.url
        || "https://github.com/VSTARFALLV/GenomaMap/releases";
      const bridge = window.genoma;
      if (bridge && typeof bridge.openLatestRelease === "function") {
        try {
          const result = bridge.openLatestRelease();
          if (result && typeof result.catch === "function") result.catch(() => {});
          return;
        } catch (err) { /* fall through */ }
      }
      if (bridge && typeof bridge.openExternal === "function") {
        try {
          const result = bridge.openExternal(target);
          if (result && typeof result.catch === "function") result.catch(() => {});
          return;
        } catch (err) { /* fall through */ }
      }
      try { window.open(target, "_blank"); } catch (err) { /* ignore */ }
      return;
    }
  }

  function setSwitch(el, on) {
    if (el) el.classList.toggle("on", !!on);
  }

  function setSeg(seg, value) {
    if (!seg) return;
    const buttons = Array.from(seg.querySelectorAll("button"));
    let active = 0;
    buttons.forEach((btn, index) => {
      const on = btn.dataset.value === value;
      btn.classList.toggle("active", on);
      if (on) active = index;
    });
    seg.classList.toggle("right", active === 1);
    const indicator = seg.querySelector(".seg-indicator");
    if (indicator && buttons.length) {
      indicator.style.width = `calc((100% - 6px) / ${buttons.length})`;
      indicator.style.transform = `translateX(${active * 100}%)`;
    }
  }

  function setRange(input, value) {
    if (!input) return;
    input.value = String(value);
    const min = Number(input.min);
    const max = Number(input.max);
    const pct = max > min ? ((Number(value) - min) / (max - min)) * 100 : 0;
    input.style.setProperty("--fill", pct.toFixed(2) + "%");
  }

  function renderHotkeyPills(scope, hotkeys) {
    scope.querySelectorAll(".key-pill[data-key]").forEach((pill) => {
      const key = pill.dataset.key;
      if (pill.classList.contains("bind-pill")) return;
      pill.textContent = keyLabel(hotkeys[key]);
    });
  }

  function renderMap() {
    const disabled = !!state.disable_minimap;
    const started = !!state.map_started && !disabled;
    const waitingForGame = started && !!state.game_only && state.game_active === false;
    $("#hero-headline").textContent = disabled
      ? "Миникарта отключена"
      : (waitingForGame ? "Ожидает окно игры" : (started ? "Миникарта активна" : "Миникарта выключена"));
    $(".hero-card").classList.toggle("off", !started);
    $("#hero-sub").textContent = disabled
      ? "Меню по M и HUD продолжат работать"
      : (waitingForGame
        ? "Только в игре — карта и HUD появятся при входе в игру"
        : (started ? "Карта открыта поверх игры" : "Нажмите «Запустить карту» или F8"));
    $("#cta-map-label").textContent = disabled
      ? "Миникарта отключена"
      : (started ? "Закрыть миникарту" : "Запустить карту");
    const cta = $("#cta-map");
    if (cta) cta.disabled = disabled;
    const use = $("#cta-map-icon use");
    if (use) use.setAttribute("href", started ? "#i-stop" : "#i-play");
    setSwitch($("#switch-game-only"), state.game_only);
    setSwitch($("#switch-minimap-off"), disabled);

    const delay = Math.max(0, Math.min(5, Number(state.hide_delay) || 0));
    setRange($("#delay-range"), delay);
    $("#delay-value").textContent = delay.toFixed(1) + " с";

    renderHotkeyPills($("#hotkey-list"), state.hotkeys);
    renderLogin();
    renderPreview();
  }

  function renderLogin() {
    const button = $("#steam-btn");
    const label = $("#steam-btn-label");
    const status = $("#login-status");
    const text = $("#login-status-text");
    if (!button || !status) return;
    button.disabled = loginPending;
    label.textContent = loginPending ? "Открываю Steam…" : "Войти через Steam";
    if (loginPending) {
      status.className = "login-status pending";
      setDot($("#login-dot"), "amber");
      text.textContent = "Ожидание…";
    } else if (state.logged_in) {
      status.className = "login-status on";
      setDot($("#login-dot"), "green");
    text.textContent = "Вход осуществлен";
    } else {
      status.className = "login-status off";
      setDot($("#login-dot"), "dim");
    text.textContent = "Вход не осуществлен";
    }
  }

  function renderPreview() {
    const frame = $("#preview-frame");
    const img = $("#preview-img");
    const badge = $("#live-badge");
    const has = !!previewUrl;
    const online = state.server_online === true;
    frame.classList.toggle("has-preview", has);
    badge.classList.toggle("off", !online);
    $("#live-text").textContent = online ? "ON" : "OFF";
    if (has && img.getAttribute("src") !== previewUrl) img.setAttribute("src", previewUrl);
    if (!has) img.removeAttribute("src");
  }

  function renderStats() {
    $$("#stats-tiles .tile").forEach((tile) => {
      const key = tile.dataset.key;
      const on = !!state.stats[key];
      setSwitch(tile.querySelector(".switch"), on);
      const sub = tile.querySelector(".tile-sub");
      sub.textContent = on ? "Показывается" : "Скрыто";
      sub.classList.toggle("on", on);
    });
    setSeg($("#seg-style"), state.style);
    setSeg($("#seg-position"), state.position);
    setSwitch($("#switch-show-stats"), state.show_stats);
    renderLegend();
    renderDemo();
  }

  function renderLegend() {
    const numbers = state.style === "numbers";
    $("#stats-legend").innerHTML = STATS.map((item) => {
      const pct = Math.round(item.sample * 100);
      const visual = numbers
        ? `<span class="legend-pct">${pct}%</span>`
        : `<span class="legend-bar"><span style="width:${pct}%;background:linear-gradient(90deg, ${item.soft}, ${item.color})"></span></span>`;
      return `<div class="legend-row">
        <span class="dot" style="background:${item.color};box-shadow:0 0 8px ${item.color}aa"></span>
        <span class="legend-name">${item.label}</span>
        ${visual}
      </div>`;
    }).join("");
  }

  function demoCell(item) {
    const pct = Math.round(item.sample * 100);
    const fill = state.style === "numbers" ? 0 : pct;
    return `<div class="demo-cell" style="--sc:${item.color};--sc-soft:${item.soft}">
      <span class="demo-name">${item.short}</span>
      <span class="demo-track">
        <span class="demo-fill" style="width:${fill}%"></span>
        <span class="demo-start"></span>
      </span>
      <span class="demo-pct">${pct}%</span>
    </div>`;
  }

  function renderDemo() {
    const sideCard = $(".stats-side-card");
    if (sideCard) sideCard.style.setProperty("--mc", state.colors.map_stats);
    const mapping = [["18%", "24%"], ["68%", "30%"], ["34%", "76%"]];
    const art = $(".demo-map-art");
    if (art && !art.dataset.built) {
      art.dataset.built = "1";
      art.insertAdjacentHTML("afterend", mapping.map(([x, y]) =>
        `<span class="demo-mark" style="left:${x};top:${y}"></span>`).join(""));
    }
    const chosen = STATS.filter((item) => state.stats[item.key]);
    const hidden = $("#demo-hidden");
    const strip = $("#demo-strip");
    const panel = $("#demo-panel");
    const notes = $("#demo-notes");
    const show = !!state.show_stats;

    if (!show || chosen.length === 0) {
      hidden.style.display = "block";
      hidden.textContent = show ? "Нет выбранных статов" : "Статы скрыты";
      strip.style.display = "none";
      panel.style.display = "none";
      notes.innerHTML = `<div>${show ? "Отметьте статы в левой панели" : "Включите статы в левой панели"}</div>`;
      return;
    }
    hidden.style.display = "none";
    const cells = chosen.slice(0, 4).map((item) => demoCell(item)).join("");
    if (state.position === "caption") {
      strip.style.display = "grid";
      strip.classList.remove("panel");
      panel.style.display = "none";
      strip.innerHTML = cells;
      notes.innerHTML = "<div>Статы рисуются прямо под картой</div><div>Формат: полоски или цифры</div><div>Включается в левой панели</div>";
    } else {
      strip.style.display = "none";
      panel.style.display = "grid";
      panel.classList.add("panel");
      panel.innerHTML = cells;
      notes.innerHTML = "<div>Панель появляется отдельным блоком</div><div>Настройки применяются сразу</div>";
    }
  }

  function renderHud() {
    setSwitch($("#switch-hud-enabled"), state.hud.enabled);
    setSeg($("#seg-hud-style"), state.hud.style);
    $$("#hud-tiles .tile").forEach((tile) => {
      const key = tile.dataset.key;
      const on = !!state.hud.stats[key];
      setSwitch(tile.querySelector(".switch"), on);
      const sub = tile.querySelector(".tile-sub");
      sub.textContent = on ? "Показывается" : "Скрыто";
      sub.classList.toggle("on", on);
    });
    renderHudMock();
  }

  function renderHudMock() {
    const mock = $("#hud-mock");
    const hud = state.hud;
    const clean = hud.style === "clean";
    const width = Math.max(160, Math.min(520, Math.round(hud.width || 240)));
    const panelWidth = Math.round(150 + ((width - 160) / 360) * 90);
    const rows = STATS.filter((item) => hud.stats[item.key]);
    const selected = rows.length ? rows.slice(0, 4) : [];
    mock.className = "hud-mock " + (clean ? "clean" : "panel");
    mock.style.setProperty("--pw", panelWidth + "px");
    mock.style.setProperty("--hc", state.colors.hud);
    mock.style.opacity = hud.enabled ? "1" : "0.42";
    const rowsHtml = selected.map((item) => {
      const pct = Math.round(item.sample * 100);
      return `<div class="hud-mock-row">
        <div class="hud-mock-top">
          <span class="dot" style="background:${item.color};box-shadow:0 0 7px ${item.color}bb"></span>
          <span class="hud-mock-label">${item.label}</span>
          <span class="hud-mock-pct">${pct}%</span>
        </div>
        <span class="hud-mock-bar"><span style="width:${pct}%;background:linear-gradient(90deg, ${item.soft}, ${item.color})"></span></span>
      </div>`;
    }).join("") || `<div class="hud-mock-row"><span class="hud-mock-pct">Нет выбранных статов</span></div>`;
    if (clean) {
      mock.innerHTML = `<div style="width:${panelWidth - 8}px">${rowsHtml}</div>`;
    } else {
      mock.innerHTML = rowsHtml;
    }
    $("#hud-caption").textContent = `Ширина: ${width} px · строк: ${rows.length}`;
  }

  function renderBinds() {
    const hotkeys = state.hotkeys;
    $$(".bind-row .key-pill").forEach((pill) => {
      const key = pill.dataset.key;
      const value = hotkeys[key];
      const isCapturing = capturing === key;
      pill.textContent = isCapturing ? "…" : keyLabel(value);
      pill.classList.toggle("capturing", isCapturing);
      pill.classList.toggle("empty", !value && !isCapturing);
    });
    $("#capture-banner").classList.toggle("show", !!capturing);
    $("#capture-hint").classList.toggle("hide", !!capturing);
  }

  function renderKillfeed() {
    const kf = state.killfeed;
    setSwitch($("#switch-kf-enabled"), kf.enabled);
    setSeg($("#seg-kf-style"), kf.style);
    setSeg($("#seg-kf-mode"), kf.mode);
    setSeg($("#seg-kf-scope"), kf.scope);
    setSwitch($("#switch-kf-dino"), kf.show_dino);
    setSwitch($("#switch-kf-growth"), kf.show_growth);
    setSwitch($("#switch-kf-suicides"), kf.hide_suicides);
    setRange($("#kf-duration-range"), kf.duration);
    $("#kf-duration-value").textContent = kf.duration + " с";
    setRange($("#kf-max-range"), kf.max);
    $("#kf-max-value").textContent = String(kf.max);
    const countMode = kf.mode === "count";
    const durationBlock = $("#kf-duration-block");
    const durationRange = $("#kf-duration-range");
    const hint = $("#kf-mode-hint");
    if (durationBlock) durationBlock.style.display = countMode ? "none" : "block";
    if (durationRange) durationRange.disabled = countMode;
    if (hint) hint.style.display = countMode ? "block" : "none";
    const maxBlock = $("#kf-max-block");
    if (maxBlock) maxBlock.classList.toggle("max-emphasis", countMode);
    renderKillfeedPreview();
  }

  function renderKillfeedPreview() {
    const kf = state.killfeed;
    const demo = $("#kf-demo");
    const backdrop = $(".kf-backdrop");
    if (!demo || !backdrop) return;
    const entries = KILLFEED_ENTRIES.filter((item) => {
      if (kf.hide_suicides && item.suicide) return false;
      if (kf.scope === "me") return item.own;
      if (kf.scope === "friends") return item.own || item.friend;
      return true;
    }).slice(0, kf.max);

    const countMode = kf.mode === "count";
    demo.className = "kf-demo" + (kf.style === "clean" ? " clean" : "");
    demo.style.setProperty("--kc", state.colors.killfeed);
    backdrop.classList.toggle("off", !kf.enabled);
    demo.innerHTML = entries.length
      ? entries.map((item) => `<div class="kf-row">
          <svg class="kf-ic"><use href="#i-skull"/></svg>
          <span class="kf-killer">${item.killer}</span>
          <span class="kf-arrow">✕</span>
          <span class="kf-victim">${item.victim}</span>
          ${kf.show_dino ? `<span class="kf-dino">${item.dino}</span>` : ""}
          ${kf.show_growth && item.growth > 0 ? `<span class="kf-growth">+${item.growth}%</span>` : ""}
        </div>`).join("")
      : `<div class="kf-empty">Нет событий для этого фильтра</div>`;
    const caption = $("#kf-caption");
    caption.classList.toggle("count-mode", countMode);
    caption.textContent = countMode
      ? `Без таймера · строк: ${entries.length} / ${kf.max} · удаляются лишние`
      : `Таймер: ${kf.duration} с · строк: ${entries.length} / ${kf.max}`;
  }

  function render() {
    renderHeader();
    renderSidebar();
    renderMap();
    renderStats();
    renderHud();
    renderKillfeed();
    renderBinds();
    renderColorRows();
  }

  function renderColorRows() {
    $$(".color-row").forEach((row) => {
      const target = row.dataset.colorTarget;
      const color = String(state.colors[target] || "").toLowerCase();
      row.querySelectorAll(".swatch").forEach((swatch) => {
        swatch.classList.toggle("active", swatch.dataset.color.toLowerCase() === color);
      });
      const input = row.querySelector(".hex-input");
      if (input && document.activeElement !== input) input.value = color;
    });
  }

  function setPage(next) {
    if (!PAGES[next] || page === next) return;
    page = next;
    renderHeader();
  }

  /* ------------------------------------------------ actions */

  function setStat(key, cmd) {
    const value = !state.stats[key];
    pendingPatch("stats." + key, value);
    render();
    send(cmd, { key, value });
  }

  function setHudStat(key) {
    const value = !state.hud.stats[key];
    pendingPatch("hud.stats." + key, value);
    render();
    send("set_hud_stat", { key, value });
  }

  function finishSteamLogin() {
    if (!loginPending) return;
    loginPending = false;
    if (loginPendingTimer) {
      clearTimeout(loginPendingTimer);
      loginPendingTimer = null;
    }
    renderLogin();
  }

  function startSteamLogin() {
    if (loginPending) return;
    loginPending = true;
    if (loginPendingTimer) clearTimeout(loginPendingTimer);
    loginPendingTimer = setTimeout(finishSteamLogin, 4500);
    renderLogin();

    const bridge = window.genoma;
    let promise;
    try {
      if (bridge && typeof bridge.steamLogin === "function") {
        promise = bridge.steamLogin();
      } else {
        send("login", {});
        promise = Promise.resolve();
      }
    } catch (err) {
      send("login", {});
      promise = Promise.reject(err);
    }

    const settle = (delay) => {
      if (!loginPending) return;
      if (loginPendingTimer) clearTimeout(loginPendingTimer);
      loginPendingTimer = setTimeout(finishSteamLogin, delay);
    };
    Promise.resolve(promise)
      .then((result) => {
        if (result && result.ok === false && !result.cancelled) send("login", {});
        settle(520);
      })
      .catch(() => {
        send("login", {});
        settle(700);
      });
  }

  function setSettingsStatus(text, tone) {
    const status = $("#settings-status");
    if (!status) return;
    status.textContent = text;
    status.className = "settings-status" + (tone ? " " + tone : "");
  }

  function setSettingsBusy(busy) {
    settingsBusy = busy;
    $$("#settings-modal .settings-action").forEach((btn) => {
      btn.disabled = busy;
    });
  }

  function openSettings() {
    settingsOpen = true;
    const modal = $("#settings-modal");
    if (modal) {
      modal.classList.add("open");
      modal.setAttribute("aria-hidden", "false");
    }
    setSettingsStatus("", "");
  }

  function closeSettings() {
    settingsOpen = false;
    const modal = $("#settings-modal");
    if (modal) {
      modal.classList.remove("open");
      modal.setAttribute("aria-hidden", "true");
    }
  }

  function openCookieLogin() {
    const modal = $("#cookie-modal");
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    const status = $("#cookie-status");
    if (status) { status.textContent = ""; status.className = "settings-status"; }
    renderCookieBase();
    const input = $("#cookie-input");
    if (input) {
      input.value = "";
      setTimeout(() => { try { input.focus(); } catch (err) { /* ignore */ } }, 50);
    }
  }

  function renderCookieBase() {
    const seg = $("#cookie-base-seg");
    if (!seg) return;
    const legacy = String(state.base_url || "").indexOf("genoma-evrima.ru") !== -1;
    const active = legacy ? "legacy" : "online";
    seg.querySelectorAll("button").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.base === active);
    });
  }

  async function setGenomaBase(mode) {
    const status = $("#cookie-status");
    const bridge = window.genoma;
    const base = mode === "legacy"
      ? "https://www.genoma-evrima.ru"
      : "https://genoma-evrima.online";
    if (!bridge || typeof bridge.setGenomaBase !== "function") {
      if (status) {
        status.textContent = "Смена сервера недоступна";
        status.className = "settings-status error";
      }
      return;
    }
    if (status) {
      status.textContent = "Переключаем сервер…";
      status.className = "settings-status busy";
    }
    try {
      const result = await Promise.resolve(bridge.setGenomaBase(base));
      if (!result || result.ok !== true) {
        throw new Error(result && result.error ? result.error : "Не удалось переключить сервер");
      }
      state.base_url = base;
      renderCookieBase();
      renderLogin();
      if (status) {
        status.textContent = mode === "legacy"
          ? "Сервер: основной .ru. Войдите заново."
          : "Сервер: зеркало .online. Войдите заново.";
        status.className = "settings-status ok";
      }
    } catch (err) {
      if (status) {
        status.textContent = err && err.message ? err.message : "Не удалось переключить сервер";
        status.className = "settings-status error";
      }
    }
  }

  function closeCookieLogin() {
    const modal = $("#cookie-modal");
    if (!modal) return;
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  }

  async function submitCookieLogin() {
    const input = $("#cookie-input");
    const status = $("#cookie-status");
    const submit = $("#cookie-submit");
    if (!input || !status) return;
    const value = String(input.value || "").trim();
    if (!value) {
      status.textContent = "Вставьте cookie";
      status.className = "settings-status error";
      return;
    }
    const bridge = window.genoma;
    if (!bridge || typeof bridge.importCookie !== "function") {
      status.textContent = "Импорт cookie недоступен";
      status.className = "settings-status error";
      return;
    }
    if (submit) submit.disabled = true;
    status.textContent = "Проверяем cookie…";
    status.className = "settings-status busy";
    try {
      const result = await Promise.resolve(bridge.importCookie(value));
      if (!result || result.ok !== true) throw new Error(result && result.error ? result.error : "Не удалось");
      status.textContent = "Вход выполнен";
      status.className = "settings-status ok";
      setTimeout(closeCookieLogin, 700);
    } catch (err) {
      status.textContent = err && err.message ? err.message : "Не удалось войти по cookie";
      status.className = "settings-status error";
    } finally {
      if (submit) submit.disabled = false;
    }
  }

  async function runReset(kind) {
    if (settingsBusy) return;
    const isConfig = kind === "config";
    const message = isConfig
      ? "Сбросить конфиг? Приложение перезапустится."
      : "Сбросить вход в Steam? Сохранённая сессия и cookie будут удалены.";
    let confirmed = false;
    try { confirmed = window.confirm(message); } catch (err) { confirmed = false; }
    if (!confirmed) return;
    const bridge = window.genoma;
    const method = isConfig ? "resetConfig" : "resetSteam";
    if (!bridge || typeof bridge[method] !== "function") {
      setSettingsStatus("Сброс недоступен", "error");
      return;
    }
    setSettingsBusy(true);
    setSettingsStatus(isConfig ? "Сбрасываем конфиг…" : "Сбрасываем вход в Steam…", "busy");
    try {
      const result = await Promise.resolve(bridge[method]());
      if (result && result.ok === false) throw new Error(result.error || "reset failed");
      setSettingsStatus(isConfig ? "Конфиг сброшен" : "Вход в Steam сброшен", "ok");
    } catch (err) {
      setSettingsStatus("Не удалось выполнить сброс", "error");
    } finally {
      setSettingsBusy(false);
    }
  }

  function handleAction(el) {
    const action = el.dataset.action;
    switch (action) {
      case "page":
        setPage(el.dataset.page);
        break;
      case "close":
        if (api && api.close) api.close();
        break;
      case "minimize":
        if (api && typeof api.minimize === "function") {
          try { api.minimize(); } catch (err) { /* ignore */ }
        }
        break;
      case "settings":
        openSettings();
        break;
      case "settings_close":
        closeSettings();
        break;
      case "cookie_open":
        openCookieLogin();
        break;
      case "cookie_close":
        closeCookieLogin();
        break;
      case "cookie_submit":
        submitCookieLogin();
        break;
      case "set_base":
        setGenomaBase(el.dataset.base);
        break;
      case "reset_config":
        runReset("config");
        break;
      case "reset_steam":
        runReset("steam");
        break;
      case "quit":
        send("quit", {});
        if (api) {
          if (typeof api.quit === "function") {
            try {
              const result = api.quit();
              if (result && typeof result.catch === "function") result.catch(() => {});
            } catch (err) { /* ignore */ }
          } else if (typeof api.close === "function") {
            api.close();
          }
        }
        break;
      case "login":
        startSteamLogin();
        break;
      case "toggle_map": {
        if (state.disable_minimap) break;
        const value = !state.map_started;
        pendingPatch("map_started", value);
        pendingPatch("map_status", value ? "Карта показана" : "Карта выключена");
        render();
        send("toggle_map", {});
        break;
      }
      case "edit_gui":
        send("edit_gui", {});
        break;
      case "update":
        handleUpdateClick();
        break;
      case "set_game_only": {
        const value = !state.game_only;
        optimistic("game_only", value, "set_game_only", { value });
        break;
      }
      case "set_disable_minimap": {
        const value = !state.disable_minimap;
        optimistic("disable_minimap", value, "set_disable_minimap", { value });
        break;
      }
      case "set_show_stats": {
        const value = !state.show_stats;
        optimistic("show_stats", value, "set_show_stats", { value });
        break;
      }
      case "set_style": {
        const value = el.dataset.value;
        optimistic("style", value, "set_style", { value });
        break;
      }
      case "set_position": {
        const value = el.dataset.value;
        optimistic("position", value, "set_position", { value });
        break;
      }
      case "set_hud_enabled": {
        const value = !state.hud.enabled;
        optimistic("hud.enabled", value, "set_hud_enabled", { value });
        break;
      }
      case "set_hud_style": {
        const value = el.dataset.value;
        optimistic("hud.style", value, "set_hud_style", { value });
        break;
      }
      case "set_killfeed_enabled": {
        const value = !state.killfeed.enabled;
        optimistic("killfeed.enabled", value, "set_killfeed_enabled", { value });
        break;
      }
      case "set_killfeed_style": {
        const value = el.dataset.value;
        optimistic("killfeed.style", value, "set_killfeed_style", { value });
        break;
      }
      case "set_killfeed_mode": {
        const value = el.dataset.value;
        optimistic("killfeed.mode", value, "set_killfeed_mode", { value });
        break;
      }
      case "set_killfeed_show_dino": {
        const value = !state.killfeed.show_dino;
        optimistic("killfeed.show_dino", value, "set_killfeed_show_dino", { value });
        break;
      }
      case "set_killfeed_show_growth": {
        const value = !state.killfeed.show_growth;
        optimistic("killfeed.show_growth", value, "set_killfeed_show_growth", { value });
        break;
      }
      case "set_killfeed_hide_suicides": {
        const value = !state.killfeed.hide_suicides;
        optimistic("killfeed.hide_suicides", value, "set_killfeed_hide_suicides", { value });
        break;
      }
      case "set_killfeed_scope": {
        const value = el.dataset.value;
        optimistic("killfeed.scope", value, "set_killfeed_scope", { value });
        break;
      }
      case "set_stat":
        setStat(el.dataset.key, "set_stat");
        break;
      case "set_hud_stat":
        setHudStat(el.dataset.key);
        break;
      case "bind":
        startCapture(el.dataset.key);
        break;
      default:
        break;
    }
  }

  function startCapture(key) {
    capturing = key;
    renderBinds();
  }

  function clearCapture() {
    capturing = null;
    renderBinds();
  }

  /* ------------------------------------------------ sliders */

  function onSlider(input) {
    const kind = input.dataset.slider;
    if (kind === "delay") {
      const value = Math.max(0, Math.min(5, Math.round(Number(input.value) * 10) / 10));
      setRange(input, value);
      $("#delay-value").textContent = value.toFixed(1) + " с";
      pendingPatch("hide_delay", value);
      return { cmd: "set_delay", args: { value } };
    }
    if (kind === "killfeed_duration") {
      const value = Math.max(3, Math.min(60, Math.round(Number(input.value))));
      setRange(input, value);
      $("#kf-duration-value").textContent = value + " с";
      pendingPatch("killfeed.duration", value);
      renderKillfeedPreview();
      return { cmd: "set_killfeed_duration", args: { value } };
    }
    if (kind === "killfeed_max") {
      const value = Math.max(1, Math.min(20, Math.round(Number(input.value))));
      setRange(input, value);
      $("#kf-max-value").textContent = String(value);
      pendingPatch("killfeed.max", value);
      renderKillfeedPreview();
      return { cmd: "set_killfeed_max", args: { value } };
    }
    return null;
  }

  /* ------------------------------------------------ preview */

  function setPreview(url) {
    previewUrl = url || null;
    renderPreview();
  }

  function fallbackPreview() {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="294" height="320">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#10202a"/><stop offset="1" stop-color="#0a1218"/>
        </linearGradient>
      </defs>
      <rect width="294" height="320" fill="url(#g)"/>
      <ellipse cx="120" cy="90" rx="90" ry="70" fill="#2c4a3a" opacity="0.7"/>
      <ellipse cx="210" cy="150" rx="80" ry="90" fill="#264034" opacity="0.6"/>
      <ellipse cx="110" cy="250" rx="100" ry="80" fill="#20362c" opacity="0.6"/>
      <circle cx="168" cy="160" r="5" fill="#40e2ff"/>
      <circle cx="80" cy="120" r="3.5" fill="#8ef07a"/>
      <circle cx="220" cy="220" r="3.5" fill="#8ef07a"/>
    </svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }

  function mockPreview() {
    /* standalone browser: draw a lightweight map mock, no external files */
    setPreview(fallbackPreview());
  }

  /* ------------------------------------------------ editable values / colors */

  const EDITABLE_FIELDS = {
    delay: {
      path: "hide_delay", cmd: "set_delay", min: 0, max: 5, step: 0.1,
      slider: "#delay-range", text: "#delay-value",
      fmt: (value) => value.toFixed(1) + " с",
    },
    killfeed_duration: {
      path: "killfeed.duration", cmd: "set_killfeed_duration", min: 3, max: 60,
      step: 1, slider: "#kf-duration-range", text: "#kf-duration-value",
      fmt: (value) => value + " с", preview: true,
    },
    killfeed_max: {
      path: "killfeed.max", cmd: "set_killfeed_max", min: 1, max: 20,
      step: 1, slider: "#kf-max-range", text: "#kf-max-value",
      fmt: (value) => String(value), preview: true,
    },
  };

  function normalizeHex(raw) {
    let value = String(raw == null ? "" : raw).trim().toLowerCase();
    if (!value.startsWith("#")) value = "#" + value;
    return /^#[0-9a-f]{6}$/.test(value) ? value : null;
  }

  function applyColor(target, raw) {
    const color = normalizeHex(raw);
    if (!color || !target) return false;
    if (state.colors[target] === color) {
      renderColorRows();
      return true;
    }
    pendingPatch("colors." + target, color);
    render();
    send("set_color", { target, value: color });
    return true;
  }

  function startEditValue(pill) {
    const field = pill.dataset.editField;
    const config = EDITABLE_FIELDS[field];
    const input = pill.querySelector(".edit-input");
    if (!config || !input) return;
    const current = Number(getPath(config.path));
    input.min = String(config.min);
    input.max = String(config.max);
    input.step = String(config.step);
    input.value = String(current);
    pill.classList.add("editing");
    try {
      input.focus();
      input.select();
    } catch (err) { /* ignore */ }
  }

  function commitEditValue(pill, cancel) {
    if (!pill) return;
    const field = pill.dataset.editField;
    const config = EDITABLE_FIELDS[field];
    const input = pill.querySelector(".edit-input");
    if (cancel && config && input) {
      /* restore before hiding the focused input: hiding fires blur -> focusout */
      input.value = String(getPath(config.path));
      pill.classList.remove("editing");
      return;
    }
    pill.classList.remove("editing");
    if (!config || !input) return;
    let value = Number(String(input.value).replace(",", "."));
    if (!Number.isFinite(value)) value = Number(getPath(config.path));
    value = config.step < 1 ? Math.round(value * 10) / 10 : Math.round(value);
    value = Math.max(config.min, Math.min(config.max, value));
    if (value === Number(getPath(config.path))) {
      render();
      return;
    }
    pendingPatch(config.path, value);
    if (config.slider) setRange($(config.slider), value);
    if (config.text) $(config.text).textContent = config.fmt(value);
    if (config.preview) renderKillfeedPreview();
    send(config.cmd, { value });
    render();
  }

  function commitHex(input) {
    if (!input) return;
    const target = input.dataset.colorInput;
    const color = normalizeHex(input.value);
    if (!color) {
      input.value = state.colors[target] || "";
      input.classList.add("invalid");
      setTimeout(() => input.classList.remove("invalid"), 700);
      return;
    }
    if (!applyColor(target, color)) input.value = state.colors[target] || "";
  }

  /* ------------------------------------------------ events */

  document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (!el || el.disabled) return;
    if (el.dataset.action === "bind") event.preventDefault();
    handleAction(el);
  });

  document.addEventListener("click", (event) => {
    if (event.target && event.target.id === "settings-modal") closeSettings();
    if (event.target && event.target.id === "cookie-modal") closeCookieLogin();
  });

  document.addEventListener("input", (event) => {
    const input = event.target;
    if (!input.matches('input[type="range"]')) return;
    const result = onSlider(input);
    if (result) sendThrottled(result.cmd, result.args);
  });

  document.addEventListener("keydown", (event) => {
    if (event.target.closest && (event.target.closest(".edit-input")
        || event.target.closest(".hex-input"))) {
      return;
    }
    if (settingsOpen && event.key === "Escape") {
      event.preventDefault();
      closeSettings();
      return;
    }
    if ($("#cookie-modal") && $("#cookie-modal").classList.contains("open")
        && event.key === "Escape") {
      event.preventDefault();
      closeCookieLogin();
      return;
    }
    if (capturing) {
      event.preventDefault();
      if (event.key === "Escape") {
        pendingPatch("hotkeys." + capturing, "");
        const key = capturing;
        clearCapture();
        render();
        send("set_hotkey", { key, name: "" });
        return;
      }
      const name = browserKeyToHotkey(event);
      if (!name) return;
      pendingPatch("hotkeys." + capturing, name);
      const key = capturing;
      clearCapture();
      render();
      send("set_hotkey", { key, name });
      return;
    }
    if (event.key === "Escape") {
      if (api && api.close) api.close();
    }
  });

  document.addEventListener("click", (event) => {
    const pill = event.target.closest(".value-pill.editable");
    if (pill && !event.target.closest(".edit-input")) {
      event.preventDefault();
      startEditValue(pill);
      return;
    }
    const swatch = event.target.closest(".swatch");
    if (swatch) {
      const row = swatch.closest(".color-row");
      if (row) applyColor(row.dataset.colorTarget, swatch.dataset.color);
      return;
    }
    const hex = event.target.closest(".hex-input");
    if (hex) {
      hex.focus();
      hex.select();
    }
  });

  document.addEventListener("keydown", (event) => {
    const input = event.target.closest && event.target.closest(".edit-input");
    if (input) {
      const pill = input.closest(".value-pill.editable");
      if (event.key === "Enter") {
        event.preventDefault();
        commitEditValue(pill, false);
      } else if (event.key === "Escape") {
        event.preventDefault();
        commitEditValue(pill, true);
      }
      return;
    }
    const hex = event.target.closest && event.target.closest(".hex-input");
    if (hex) {
      if (event.key === "Enter") {
        event.preventDefault();
        commitHex(hex);
        hex.blur();
      } else if (event.key === "Escape") {
        event.preventDefault();
        hex.value = state.colors[hex.dataset.colorInput] || "";
        hex.blur();
      }
    }
  });

  document.addEventListener("focusout", (event) => {
    const input = event.target;
    if (input.classList && input.classList.contains("edit-input")) {
      commitEditValue(input.closest(".value-pill.editable"), false);
    } else if (input.classList && input.classList.contains("hex-input")) {
      commitHex(input);
    }
  });

  document.addEventListener("change", (event) => {
    const hex = event.target;
    if (hex.classList && hex.classList.contains("hex-input")) commitHex(hex);
  });

  function browserKeyToHotkey(event) {
    const key = event.key || "";
    if (/^F([1-9]|1[0-2])$/.test(key)) return key;
    if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase();
    const code = event.keyCode || event.which;
    if (code) return "VK:" + code;
    return null;
  }

  /* ------------------------------------------------ boot */

  buildTiles($("#stats-tiles"), "set_stat");
  buildTiles($("#hud-tiles"), "set_hud_stat");
  buildBinds();
  render();
  renderUpdateBadge();
  checkForUpdate();

  if (api) {
    if (typeof api.onState === "function") {
      try { api.onState((next) => onState(next)); } catch (err) { /* ignore */ }
    }
    if (typeof api.onPreview === "function") {
      try { api.onPreview((url) => setPreview(url)); } catch (err) { /* ignore */ }
    }
    if (typeof api.onOpenCookie === "function") {
      try { api.onOpenCookie(() => openCookieLogin()); } catch (err) { /* ignore */ }
    }
  } else {
    mockPreview();
  }

  /* test / debug hooks (harmless in Electron) */
  window.__genoma = {
    setPage,
    setState: (patch) => {
      const next = normalize(Object.assign(clone(state), patch || {}));
      if (patch && patch.hud) next.hud = Object.assign({}, state.hud, patch.hud);
      onState(next);
    },
    setPreview,
    getState: () => clone(state),
    captureBind: (key) => startCapture(key),
    setCapture: clearCapture,
  };
})();
