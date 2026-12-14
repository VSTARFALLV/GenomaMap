"""GenomaMap launcher — рендер на OpenGL через pyglet (GPU)."""
from __future__ import annotations

import ctypes
import json
import math
import os
import sys
import time

import pyglet
from pyglet import shapes
from pyglet.text import Label
from PIL import Image, ImageDraw, ImageFilter

pyglet.options["shadow_window"] = False

W, H = 1200, 670
SIDEBAR_W = 222

BG = (9, 6, 18)
SIDEBAR = (13, 9, 24)
CARD = (20, 14, 34)
CARD_HI = (28, 19, 46)
TEXT = (240, 236, 255)
DIM = (150, 138, 178)
ACCENT = (168, 85, 247)
PINK = (232, 121, 249)
CYAN = (34, 211, 238)
GREEN = (74, 222, 128)
RED = (248, 113, 113)

STRUCTURAL_KEYS = ("map_started", "edit_mode", "game_only", "hide_delay",
                   "stats", "style", "position", "show_stats", "hud",
                   "hotkeys", "version")

VK_NAMES = {}
for _i, _ch in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZ"):
    VK_NAMES[_ch] = 0x41 + _i
for _i in range(10):
    VK_NAMES[str(_i)] = 0x30 + _i
for _i in range(1, 13):
    VK_NAMES[f"F{_i}"] = 0x70 + _i - 1
VK_NAMES.update({
    "SPACE": 0x20, "TAB": 0x09, "ENTER": 0x0D, "RETURN": 0x0D,
    "ESC": 0x1B, "ESCAPE": 0x1B, "UP": 0x26, "DOWN": 0x28,
    "LEFT": 0x25, "RIGHT": 0x27, "HOME": 0x24, "END": 0x23,
    "INSERT": 0x2D, "DELETE": 0x2E, "PAGEUP": 0x21, "PAGEDOWN": 0x22,
})


def key_label(value: str) -> str:
    text = str(value or "").strip().upper()
    if not text:
        return "—"
    if text.startswith("VK:"):
        try:
            code = int(text[3:])
        except Exception:
            return text
        if 0x70 <= code <= 0x7B:
            return f"F{code - 0x6F}"
        if 0x41 <= code <= 0x5A:
            return chr(code)
        if 0x30 <= code <= 0x39:
            return chr(code)
        return f"VK{code}"
    return text


def _read_json(path: str) -> dict:
    for _ in range(4):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except Exception:
            time.sleep(0.02)
    return {}


def _write_json(path: str, payload: dict) -> None:
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False)
        os.replace(tmp, path)
    except Exception:
        pass


def _mix(a, b, t: float):
    t = max(0.0, min(1.0, t))
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


class Launcher:
    def __init__(self, state_path: str, cmd_path: str, preview_path: str) -> None:
        self.state_path = state_path
        self.cmd_path = cmd_path
        self.preview_path = preview_path
        self.state = _read_json(state_path)
        self.ipc = None
        self.ipc_port = None
        self.page = "map"
        self.hover = None
        self.dragging = None
        self.drag_offset = None
        self.capturing = None
        self.command_at = 0.0
        self.last_preview = 0.0
        self.started = time.time()
        self.topmost_at = 0.0

        self.window = pyglet.window.Window(
            W, H, caption="GenomaMap",
            style=pyglet.window.Window.WINDOW_STYLE_BORDERLESS)
        screen = self.window.display.get_screens()[0]
        self.window.set_location(
            max(0, (screen.width - W) // 2), max(0, (screen.height - H) // 2))
        self._topmost()

        self.background = self._gradient()
        self.orbs = []
        self._make_orbs()
        self.widgets = []
        self.labels = []
        self.toggle_anim = {}
        self.preview_sprite = None
        self.preview_key = None
        self._build()

        pyglet.clock.schedule_interval(self._update, 1 / 60.0)
        self.window.push_handlers(self)

    # ------------------------------------------------------------------ #
    def _topmost(self) -> None:
        try:
            hwnd = getattr(self.window, "_hwnd", None)
            if not hwnd:
                hwnd = ctypes.windll.user32.FindWindowW(None, "GenomaMap")
            if hwnd:
                ctypes.windll.user32.SetWindowPos(
                    hwnd, -1, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0010)
        except Exception:
            pass

    def _gradient(self):
        image = Image.new("RGB", (W, H), BG)
        draw = ImageDraw.Draw(image)
        top = (19, 11, 36)
        for y in range(H):
            draw.line([(0, y), (W, y)], fill=_mix(top, BG, y / H))
        image = image.convert("RGBA")
        data = image.tobytes()
        return pyglet.image.ImageData(W, H, "RGBA", data, pitch=W * 4)

    def _make_orbs(self) -> None:
        colors = [(168, 85, 247), (232, 121, 249), (34, 211, 238),
                  (124, 58, 237), (244, 114, 182)]
        for index, color in enumerate(colors):
            size = 420 + index * 40
            image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
            draw = ImageDraw.Draw(image)
            draw.ellipse([0, 0, size - 1, size - 1], fill=color + (26,))
            image = image.filter(ImageFilter.GaussianBlur(60))
            data = image.tobytes()
            texture = pyglet.image.ImageData(size, size, "RGBA", data,
                                             pitch=size * 4)
            sprite = pyglet.sprite.Sprite(texture)
            sprite.opacity = 255
            self.orbs.append(sprite)
        for index, orb in enumerate(self.orbs):
            orb.x = W * (0.15 + 0.18 * index)
            orb.y = H * (0.3 + 0.1 * index)
        self.orb_phase = 0.0

    # ------------------------------------------------------------------ #
    def _send(self, cmd: str, **args) -> None:
        payload = {"cmd": cmd, "args": args}
        if self.ipc is not None:
            try:
                line = json.dumps(payload, ensure_ascii=False) + "\n"
                self.ipc.sendall(line.encode("utf-8"))
                return
            except Exception:
                try:
                    self.ipc.close()
                except Exception:
                    pass
                self.ipc = None
                self.ipc_port = None
        _write_json(self.cmd_path, payload)

    def _sync_state(self) -> None:
        state = _read_json(self.state_path)
        if not state:
            return
        if state == self.state:
            return
        previous = self.state
        self.state = state
        port = state.get("ipc_port")
        if port and port != self.ipc_port:
            self._connect_ipc(int(port))
        structural = any(previous.get(key) != state.get(key)
                         for key in STRUCTURAL_KEYS)
        if structural:
            self._build()
        else:
            self._update_dynamic()

    def _connect_ipc(self, port: int) -> None:
        try:
            if self.ipc is not None:
                self.ipc.close()
        except Exception:
            pass
        try:
            import socket as _socket
            sock = _socket.create_connection(("127.0.0.1", port), timeout=0.5)
            sock.settimeout(0.5)
            self.ipc = sock
            self.ipc_port = port
        except Exception:
            self.ipc = None

    def _update_dynamic(self) -> None:
        state = self.state
        online = state.get("server_online")
        server_text = "Сервер: онлайн" if online is True else (
            "Сервер: нет связи" if online is False else "Сервер: проверка…")
        server_color = GREEN if online is True else (
            RED if online is False else DIM)
        status = state.get("map_status") or "Карта выключена"
        for label, text, color in (
                (getattr(self, "status_label", None), status,
                 (210, 190, 230)),
                (getattr(self, "server_header", None), server_text,
                 server_color),
                (getattr(self, "server_sidebar", None), server_text,
                 server_color)):
            if label is None:
                continue
            try:
                label.text = text
                label.color = color + (255,)
            except Exception:
                pass
        game_label = getattr(self, "game_label", None)
        if game_label is not None:
            try:
                game_label.text = ("Окно игры: активно"
                                   if state.get("game_active")
                                   else "Окно игры: не активно")
            except Exception:
                pass

    def _update(self, dt: float) -> None:
        self.orb_phase += dt * 0.25
        now = time.time()
        if now - self.topmost_at > 1.0:
            self.topmost_at = now
            self._topmost()
        if now - self.started > 8:
            try:
                fresh = os.path.getmtime(self.state_path)
            except Exception:
                fresh = 0.0
            if now - fresh > 8:
                self.close()
                return
        if now - self.command_at > 0.1:
            self.command_at = now
            self._sync_state()
        for index, orb in enumerate(self.orbs):
            angle = self.orb_phase + index * 1.3
            orb.x = W * 0.5 + math.cos(angle) * W * 0.42 - orb.width / 2
            orb.y = H * 0.5 + math.sin(angle * 1.2) * H * 0.38 - orb.height / 2
        for key, value in list(self.toggle_anim.items()):
            target = 1.0 if value.get("target") else 0.0
            pos = value["pos"] + (target - value["pos"]) * min(1.0, dt * 12)
            value["pos"] = pos
            shape = value.get("shape")
            if shape is not None:
                shape.x = value["x0"] + (value["x1"] - value["x0"]) * pos
        if now - self.last_preview > 0.15:
            self.last_preview = now
            self._load_preview()

    def _load_preview(self) -> None:
        try:
            if not os.path.isfile(self.preview_path):
                return
            mtime = os.path.getmtime(self.preview_path)
            if self.preview_key == mtime:
                return
            self.preview_key = mtime
            image = pyglet.image.load(self.preview_path)
            if self.preview_sprite is None:
                self.preview_sprite = pyglet.sprite.Sprite(image)
            else:
                self.preview_sprite.image = image
            self.preview_sprite.scale = min(330 / image.width,
                                            430 / image.height)
            self.preview_sprite.x = 826
            self.preview_sprite.y = 116
        except Exception:
            pass

    # ------------------------------------------------------------------ #
    def _rounded(self, x, y, w, h, radius, color, opacity=255):
        shape = shapes.RoundedRectangle(x, y, w, h, radius=radius,
                                        color=color)
        shape.opacity = opacity
        self.widgets.append(shape)
        return shape

    def _text(self, text, x, y, size=12, color=TEXT, weight="normal",
              anchor_x="left", width=None):
        label = Label(text, x=x, y=y, font_name="Segoe UI",
                      font_size=size, color=color + (255,), weight=weight,
                      anchor_x=anchor_x, anchor_y="center", width=width)
        self.labels.append(label)
        return label

    def _hit(self, kind, x, y, w, h, action=None, data=None, **extra):
        entry = {"kind": kind, "x": x, "y": y, "w": w, "h": h,
                 "action": action, "data": data or {}}
        entry.update(extra)
        self.widgets.append(("hit", entry))
        return entry

    def _card(self, x, y, w, h, glow=ACCENT):
        # внешнее свечение
        self._rounded(x - 8, y - 8, w + 16, h + 16, 24, glow, 22)
        self._rounded(x - 3, y - 3, w + 6, h + 6, 19, glow, 55)
        self._rounded(x, y, w, h, 16, CARD, 235)

    def _pill(self, x, y, w, h, text, action, color=ACCENT, enabled=True,
              data=None):
        alpha = 255 if enabled else 110
        self._rounded(x - 5, y - 5, w + 10, h + 10, (h + 10) // 2,
                      color, 30)
        self._rounded(x, y, w, h, h // 2, color, 70 if enabled else 40)
        self._rounded(x + 2, y + 2, w - 4, h - 4, (h - 4) // 2,
                      (16, 11, 26), alpha)
        label = self._text(text, x + w / 2, y + h / 2,
                           size=11 if h < 42 else 12, weight="bold",
                           color=TEXT if enabled else DIM,
                           anchor_x="center")
        self._hit("button", x, y, w, h, action, data,
                  color=color, shape=None)
        return label

    def _pill_hover(self, entry, hovered):
        pass

    def _toggle(self, x, y, on, action, data=None):
        track_w, track_h = 52, 26
        track = self._rounded(x, y, track_w, track_h, track_h // 2,
                              ACCENT if on else (40, 30, 58), 255)
        knob = shapes.Circle(x + track_h // 2 + (track_w - track_h) *
                             (1.0 if on else 0.0),
                             y + track_h // 2, 9, color=(255, 255, 255))
        self.widgets.append(knob)
        self.toggle_anim[id(knob)] = {
            "pos": 1.0 if on else 0.0, "target": on, "shape": knob,
            "x0": x + track_h // 2, "x1": x + track_w - track_h // 2}
        # store by knob to update; simplify: use action key
        self.toggle_anim[action or "toggle"] = self.toggle_anim.get(
            action or "toggle", self.toggle_anim[id(knob)])
        self._hit("toggle", x, y, track_w, track_h, action, data)
        return track

    def _checkbox(self, x, y, on, action, data=None, size=20):
        self._rounded(x, y, size, size, 5, ACCENT if on else (44, 32, 64),
                      255)
        self._rounded(x + 2, y + 2, size - 4, size - 4, 4,
                      (20, 14, 32) if not on else _mix(ACCENT, (255, 255, 255),
                                                      0.25), 255)
        if on:
            shape = shapes.Line(x + 5, y + size / 2, x + size / 2,
                                y + 5, 2, color=(16, 11, 26))
            self.widgets.append(shape)
            shape = shapes.Line(x + size / 2, y + 5, x + size - 5,
                                y + size - 5, 2, color=(16, 11, 26))
            self.widgets.append(shape)
        self._hit("checkbox", x, y, size, size, action, data)

    def _slider(self, x, y, w, value, action, data=None, step=1,
                min_value=0, max_value=100):
        track = self._rounded(x, y, w, 8, 4, (38, 28, 54), 255)
        fill_w = max(2, w * value)
        fill = self._rounded(x, y, fill_w, 8, 4, ACCENT, 255)
        knob = shapes.Circle(x + fill_w, y + 4, 9, color=(255, 255, 255))
        self.widgets.append(knob)
        self._hit("slider", x, y - 10, w, 28, action,
                  {"min": min_value, "max": max_value, "step": step,
                   "value": value, "w": w, "x": x})

    # ------------------------------------------------------------------ #
    def _build(self) -> None:
        self.widgets = []
        self.labels = []
        self.toggle_anim = {}
        self.batch = pyglet.graphics.Batch()
        # важно: все новые фигуры идут в общий batch
        for name in ("_rounded",):
            pass

        state = self.state
        # фон
        self.bg_sprite = pyglet.sprite.Sprite(self.background)
        self.bg_sprite.x = 0
        self.bg_sprite.y = 0

        # сайдбар
        self._rounded(0, 0, SIDEBAR_W, H, 2, SIDEBAR, 255)
        separator = shapes.Rectangle(SIDEBAR_W - 1, 0, 1, H,
                                     color=(60, 38, 92))
        separator.opacity = 120
        self.widgets.append(separator)
        self._text("GENOMA MAP", 26, H - 52, size=22, weight="bold",
                   color=(243, 232, 255))
        self._text("THE ISLE · EVRIMA", 27, H - 76, size=8, color=DIM)

        pages = (("map", "Карта"), ("stats", "Статы"),
                 ("hud", "HUD"), ("binds", "Бинды"))
        for index, (key, title) in enumerate(pages):
            y = H - 150 - index * 44
            active = key == self.page
            if active:
                self._rounded(14, y - 6, SIDEBAR_W - 28, 38, 12, ACCENT, 210)
            self._text(title, 46, y + 13, size=11,
                       color=(255, 255, 255) if active else DIM,
                       weight="bold")
            self._hit("nav", 14, y - 6, SIDEBAR_W - 28, 38, "page",
                      {"page": key})

        online = state.get("server_online")
        server_text = "Сервер: онлайн" if online is True else (
            "Сервер: нет связи" if online is False else "Сервер: проверка…")
        server_color = GREEN if online is True else (
            RED if online is False else DIM)
        self.server_sidebar = self._text(server_text, 24, 64, size=9,
                                         color=server_color)
        self._text("made by StarFall", 24, 40, size=9, color=PINK)
        self._text("GenomaMap 1.12", 24, 22, size=8, color=(90, 78, 112))

        # шапка
        self._text("НАСТРОЙКИ", 250, H - 44, size=17, weight="bold")
        self.game_label = self._text(
            "Окно игры: активно" if state.get("game_active")
            else "Окно игры: не активно", 250, H - 68, size=9,
            color=DIM)
        status = state.get("map_status") or "Карта выключена"
        self.status_label = self._text(status, W - 34, H - 44, size=9,
                                       color=(210, 190, 230),
                                       anchor_x="right")
        self.server_header = self._text(server_text, W - 34, H - 64, size=9,
                                        color=server_color, anchor_x="right")

        # кнопка закрытия
        close = shapes.Circle(W - 28, H - 26, 12, color=(44, 26, 60))
        self.widgets.append(close)
        self._text("×", W - 28, H - 27, size=13, weight="bold",
                   color=(220, 200, 240), anchor_x="center")
        self._hit("button", W - 44, H - 42, 32, 32, "close_launcher", {})

        if self.page == "map":
            self._build_map(state)
        elif self.page == "stats":
            self._build_stats(state)
        elif self.page == "hud":
            self._build_hud(state)
        else:
            self._build_binds(state)

        # выход внизу сайдбара
        self._pill(24, 92, SIDEBAR_W - 48, 38, "Выход", "quit_launcher",
                   color=PINK, data={})

    def _build_map(self, state: dict) -> None:
        x, top = 236, H - 140
        self._card(x, top - 118, 560, 118)
        self._text("УПРАВЛЕНИЕ КАРТОЙ", x + 18, top - 32, size=10,
                   weight="bold", color=(243, 232, 255))
        edit_label = "Готово" if state.get("edit_mode") else "Двигать карту"
        self._pill(x + 18, top - 76, 170, 38, edit_label, "edit")
        map_label = ("Закрыть миникарту" if state.get("map_started")
                     else "Запустить карту")
        self._pill(x + 200, top - 76, 190, 38, map_label, "toggle_map")

        top2 = top - 132
        self._card(x, top2 - 132, 560, 132)
        self._text("ОТОБРАЖЕНИЕ", x + 18, top2 - 32, size=10,
                   weight="bold", color=(243, 232, 255))
        self._toggle(x + 18, top2 - 78, bool(state.get("game_only")),
                     "set_game_only")
        self._text("Только в активном окне игры", x + 84, top2 - 65,
                   size=10)
        delay = float(state.get("hide_delay", 1.5))
        self._text("Задержка скрытия, сек", x + 18, top2 - 112, size=10)
        self._slider(x + 190, top2 - 112, 170, delay / 5.0, "set_delay",
                     min_value=0, max_value=5, step=0.5)
        self._text(f"{delay:g} с", x + 372, top2 - 112, size=10,
                   weight="bold")

        top3 = top2 - 146
        self._card(x, top3 - 74, 560, 74)
        self._text("АККАУНТ", x + 18, top3 - 26, size=10, weight="bold",
                   color=(243, 232, 255))
        self._pill(x + 18, top3 - 60, 240, 34, "Войти через Steam (F5)",
                   "login", color=CYAN)

        # превью
        px, pw = 812, 360
        self._card(px, 96, pw, 470, glow=PINK)
        self._text("ПРЕДПРОСМОТР", px + 14, 542, size=10, weight="bold",
                   color=(243, 232, 255))
        if self.preview_sprite is not None:
            sprite = pyglet.sprite.Sprite(self.preview_sprite.image)
            sprite.scale = self.preview_sprite.scale
            sprite.x = px + 14
            sprite.y = 116
            self.preview_sprite = sprite
        self._load_preview()

        keys = state.get("hotkeys") or {}
        self._text(f"Слежение — {key_label(keys.get('follow', 'F1'))}", x, 66,
                   size=9, color=DIM)
        self._text(f"Правка карты — "
                   f"{key_label(keys.get('toggle_interactive', 'F9'))}",
                   x + 180, 66, size=9, color=DIM)
        self._text(f"Большая карта — {key_label(keys.get('big_map', 'M'))}",
                   x + 400, 66, size=9, color=DIM)

    def _build_stats(self, state: dict) -> None:
        x, top = 236, H - 140
        stats = state.get("stats") or {}
        self._card(x, top - 110, 620, 110)
        self._text("ЧТО ПОКАЗЫВАТЬ", x + 18, top - 30, size=10,
                   weight="bold", color=(243, 232, 255))
        names = {"health": "HP", "stamina": "Стамина",
                 "thirst": "Вода", "hunger": "Еда"}
        for index, (key, label) in enumerate(names.items()):
            cx = x + 18 + index * 140
            self._checkbox(cx, top - 72, bool(stats.get(key)), "set_stat",
                           {"key": key})
            self._text(label, cx + 28, top - 62, size=10)

        top2 = top - 124
        self._card(x, top2 - 160, 620, 160)
        self._text("ОФОРМЛЕНИЕ", x + 18, top2 - 30, size=10,
                   weight="bold", color=(243, 232, 255))
        self._toggle(x + 18, top2 - 78, state.get("style") == "numbers",
                     "set_style")
        self._text("Цифрами вместо полосок", x + 84, top2 - 65, size=10)
        self._toggle(x + 18, top2 - 124,
                     state.get("position") == "panel", "set_position")
        self._text("Отдельной панелью", x + 84, top2 - 111, size=10)
        self._toggle(x + 18, top2 - 164, bool(state.get("show_stats")),
                     "set_show_stats")
        self._text("Показывать статы под картой", x + 84, top2 - 151,
                   size=10)

    def _build_hud(self, state: dict) -> None:
        hud = state.get("hud") or {}
        stats = hud.get("stats") or {}
        x, top = 236, H - 140
        self._card(x, top - 118, 620, 118)
        self._text("ОТДЕЛЬНЫЙ HUD", x + 18, top - 30, size=10,
                   weight="bold", color=(243, 232, 255))
        self._toggle(x + 18, top - 78, bool(hud.get("enabled")),
                     "set_hud_enabled")
        self._text("Показывать HUD со статами", x + 84, top - 65, size=10)
        width = float(hud.get("width", 210))
        self._text("Ширина", x + 18, top - 104, size=10)
        self._slider(x + 120, top - 104, 180, (width - 180) / 180.0,
                     "set_hud_width", min_value=180, max_value=360,
                     step=10)
        self._text(f"{int(width)} px", x + 320, top - 104, size=10,
                   weight="bold")

        top2 = top - 132
        self._card(x, top2 - 110, 620, 110)
        self._text("СТАТЫ В HUD", x + 18, top2 - 30, size=10,
                   weight="bold", color=(243, 232, 255))
        names = {"health": "HP", "stamina": "Стамина",
                 "thirst": "Вода", "hunger": "Еда"}
        for index, (key, label) in enumerate(names.items()):
            cx = x + 18 + index * 140
            self._checkbox(cx, top2 - 72, bool(stats.get(key)),
                           "set_hud_stat", {"key": key})
            self._text(label, cx + 28, top2 - 62, size=10)

        self._text("Плашку можно перетащить мышью при открытом лаунчере.",
                   x + 18, 120, size=9, color=DIM)

    def _build_binds(self, state: dict) -> None:
        hotkeys = state.get("hotkeys") or {}
        actions = (
            ("toggle_visible", "Показать/скрыть"),
            ("toggle_interactive", "Режим правки"),
            ("big_map", "Большая карта"),
            ("zoom_in", "Зум +"),
            ("zoom_out", "Зум −"),
            ("follow", "Слежение"),
            ("settings", "Лаунчер"),
            ("login", "Вход Steam"),
            ("calibrate", "Калибровка"),
            ("toggle_grid", "Сетка"),
            ("quit", "Выход"),
        )
        x, top = 236, H - 140
        self._card(x, 90, 700, top - 90 - 10)
        self._text("КЛАВИШИ (ESC — ОЧИСТИТЬ)", x + 18, top - 30, size=10,
                   weight="bold", color=(243, 232, 255))
        for index, (key, title) in enumerate(actions):
            y = top - 70 - index * 42
            self._text(title, x + 18, y + 12, size=10, color=DIM)
            value = hotkeys.get(key, "")
            text = "Нажмите…" if self.capturing == key else (
                key_label(value))
            self._pill(x + 260, y, 120, 30, text, "bind", color=ACCENT,
                       data={"key": key})

    # ------------------------------------------------------------------ #
    def on_draw(self) -> None:
        self.window.clear()
        self.bg_sprite.draw()
        pyglet.gl.glEnable(pyglet.gl.GL_BLEND)
        pyglet.gl.glBlendFunc(pyglet.gl.GL_SRC_ALPHA,
                              pyglet.gl.GL_ONE)
        for orb in self.orbs:
            orb.draw()
        pyglet.gl.glBlendFunc(pyglet.gl.GL_SRC_ALPHA,
                              pyglet.gl.GL_ONE_MINUS_SRC_ALPHA)
        for item in self.widgets:
            if isinstance(item, tuple):
                continue
            item.draw()
        for label in self.labels:
            label.draw()
        if self.preview_sprite is not None:
            self.preview_sprite.draw()

    def on_mouse_press(self, x, y, button, modifiers) -> None:
        if y > H - 42 and x < W - 60:
            self.drag_offset = (x, y)
            return
        for entry in self.widgets:
            if not isinstance(entry, tuple):
                continue
            data = entry[1]
            if (data["x"] <= x <= data["x"] + data["w"]
                    and data["y"] <= y <= data["y"] + data["h"]):
                self._activate(data, x, y)
                return

    def on_mouse_release(self, x, y, button, modifiers) -> None:
        self.drag_offset = None
        self.dragging = None

    def on_mouse_drag(self, x, y, dx, dy, buttons, modifiers) -> None:
        if self.drag_offset is not None:
            wx, wy = self.window.get_location()
            self.window.set_location(wx + dx, wy + dy)
            return
        if self.dragging is not None:
            self._drag_slider(x)

    def on_key_press(self, symbol, modifiers) -> None:
        if self.capturing:
            name = pyglet.window.key.symbol_string(symbol).upper()
            if name in VK_NAMES:
                self._send("set_hotkey", key=self.capturing,
                           name=name)
            elif name == "ESCAPE":
                self._send("set_hotkey", key=self.capturing, name="")
            self.capturing = None
            self._build()
            return
        if symbol == pyglet.window.key.ESCAPE:
            self.close()

    def _activate(self, data: dict, x: int, y: int) -> None:
        action = data.get("action") or ""
        payload = data.get("data") or {}
        if action == "page":
            self.page = payload.get("page", "map")
            self._build()
        elif action == "close_launcher":
            self.close()
        elif action == "slider":
            self.dragging = data
            self._drag_slider(x)
        elif action == "quit_launcher":
            self._send("quit")
            self.close()
        elif action == "bind":
            self.capturing = payload.get("key")
            self._build()
        elif action == "toggle_map":
            self._send("toggle_map")
        elif action == "edit":
            self._send("edit")
        elif action == "login":
            self._send("login")
        elif action == "set_game_only":
            self._send("set_game_only",
                       value=not bool(self.state.get("game_only")))
        elif action == "set_style":
            self._send("set_style",
                       value="numbers" if self.state.get("style")
                       != "numbers" else "bars")
        elif action == "set_position":
            self._send("set_position",
                       value="panel" if self.state.get("position")
                       != "panel" else "caption")
        elif action == "set_show_stats":
            self._send("set_show_stats",
                       value=not bool(self.state.get("show_stats")))
        elif action == "set_stat":
            key = payload.get("key")
            stats = dict(self.state.get("stats") or {})
            stats[key] = not bool(stats.get(key))
            self._send("set_stat", key=key, value=stats[key])
        elif action == "set_hud_enabled":
            hud = self.state.get("hud") or {}
            self._send("set_hud_enabled",
                       value=not bool(hud.get("enabled")))
        elif action == "set_hud_stat":
            key = payload.get("key")
            hud = self.state.get("hud") or {}
            stats = dict(hud.get("stats") or {})
            stats[key] = not bool(stats.get(key))
            self._send("set_hud_stat", key=key, value=stats[key])

    def _drag_slider(self, mouse_x: int) -> None:
        data = self.dragging
        if not data:
            return
        payload = data.get("data") or {}
        x0 = payload.get("x", 0)
        width = max(1, payload.get("w", 1))
        min_v = payload.get("min", 0)
        max_v = payload.get("max", 100)
        step = payload.get("step", 1) or 1
        ratio = max(0.0, min(1.0, (mouse_x - x0) / width))
        value = min_v + (max_v - min_v) * ratio
        if step:
            value = round(value / step) * step
        action = data.get("action")
        if action == "set_delay":
            self._send("set_delay", value=float(value))
        elif action == "set_hud_width":
            self._send("set_hud_width", value=int(value))

    def close(self) -> None:
        try:
            self.window.close()
        except Exception:
            pass


def run(state_path: str, cmd_path: str, preview_path: str) -> None:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass
    launcher = Launcher(state_path, cmd_path, preview_path)
    pyglet.app.run()


def main(argv) -> int:
    if len(argv) < 4:
        return 2
    run(argv[1], argv[2], argv[3])
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
