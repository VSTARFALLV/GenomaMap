#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
GenomaMap — headless backend для Electron-оверлея.

Python больше НЕ рисует карту, HUD и лаунчер: вся визуальная часть теперь в
Electron. Здесь остаётся «мозг»: поллинг API сервера (своя позиция и друзья),
глобальные горячие клавиши, конфиг, команды от лаунчера и обмен файлами.

Файлы в папке данных (по умолчанию %LOCALAPPDATA%\\GenomaMap\\TheIsleMinimap
в собранном exe, папка рядом со скриптом в dev-режиме; переопределяется --base):

    config.json           настройки (карта, бинды, калибровка, live и т.д.)
    overlay_state.json    ПИШЕТ Python: схема карты/HUD/маркеров для Electron
    overlay_geom.json     ПИШЕТ Electron (drag/resize), ЧИТАЕТ Python
    launcher_state.json   ПИШЕТ Python: состояние лаунчера
    launcher_cmd.json     ПИШЕТ Electron: команды для Python
    launcher_preview.png  ПИШЕТ Python: превью карты для лаунчера

Режимы:
    обычный               Python запускает Electron-хост (splash/лаунчер) сам;
    --backend-only        Python ничего не запускает, только поллинг API,
                          горячие клавиши и запись state-файлов (так Electron
                          запускает `GenomaMapBackend.exe --backend-only ...`).
                          Включается также env GENOMAMAP_BACKEND_ONLY=1.

CLI:
    --base <dir>       папка данных
    --overlay <path>   overlay_state.json
    --state <path>     launcher_state.json
    --cmd <path>       launcher_cmd.json
    --preview <path>   launcher_preview.png
    --geom <path>      overlay_geom.json (по умолчанию рядом с overlay_state)

Tk-root живёт только как таймер/событийный цикл и всегда withdrawn: видимых
Tk-окон нет ни в одном режиме.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import hashlib
import json
import os
import queue
import shutil
import socket
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
from typing import Dict, List, Optional, Tuple

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover
    sys.stderr.write(
        "Не найден Pillow. Установите его командой:\n    python -m pip install pillow\n"
    )
    sys.exit(1)


# --------------------------------------------------------------------------- #
# Win32
# --------------------------------------------------------------------------- #

SPI_GETWORKAREA = 0x0030

VK: Dict[str, int] = {
    "F1": 0x70, "F2": 0x71, "F3": 0x72, "F4": 0x73,
    "F5": 0x74, "F6": 0x75, "F7": 0x76, "F8": 0x77,
    "F9": 0x78, "F10": 0x79, "F11": 0x7A, "F12": 0x7B,
}
VK.update({chr(ord("A") + i): 0x41 + i for i in range(26)})


def vk_for_name(name: object) -> int | None:
    text = str(name or "").strip().upper()
    if not text:
        return None
    if text in VK:
        return VK[text]
    if text.startswith("VK:"):
        try:
            return int(text[3:])
        except Exception:
            return None
    return None


def vk_label(name: object) -> str:
    text = str(name or "").strip().upper()
    if not text:
        return "—"
    if text.startswith("VK:"):
        try:
            code = int(text[3:])
        except Exception:
            return text
        if 65 <= code <= 90:
            return chr(code)
        if 48 <= code <= 57:
            return chr(code)
        if 112 <= code <= 123:
            return f"F{code - 111}"
        return f"VK{code}"
    return text


def enable_dpi_awareness() -> None:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_AWARE_V2
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def work_area() -> Tuple[int, int, int, int]:
    """Рабочая область основного монитора (без панели задач)."""
    rect = wt.RECT()
    try:
        if ctypes.windll.user32.SystemParametersInfoW(
            SPI_GETWORKAREA, 0, ctypes.byref(rect), 0
        ):
            return rect.left, rect.top, rect.right, rect.bottom
    except Exception:
        pass
    return 0, 0, 1920, 1080


def virtual_screen() -> Tuple[int, int, int, int]:
    """Границы всех мониторов: (x, y, width, height)."""
    try:
        u = ctypes.windll.user32
        return (
            u.GetSystemMetrics(76), u.GetSystemMetrics(77),
            u.GetSystemMetrics(78), u.GetSystemMetrics(79),
        )
    except Exception:
        pass
    return 0, 0, 1920, 1080


def process_exe_name(pid: int) -> str:
    """Имя exe по PID (нижний регистр), или пустая строка."""
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(0x1000, False, pid)  # QUERY_LIMITED_INFORMATION
    if not handle:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(1024)
        size = wt.DWORD(1024)
        if kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value).lower()
    finally:
        kernel32.CloseHandle(handle)
    return ""


def is_game_exe(name: str) -> bool:
    return "theisleclient" in name or ("theisle" in name and "shipping" in name)


def key_down(vk: int) -> bool:
    return bool(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000)


def script_dir() -> str:
    """Каталог скрипта (dev) или exe (frozen)."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(sys.argv[0]))


# --------------------------------------------------------------------------- #
# Мелкие утилиты
# --------------------------------------------------------------------------- #

def _as_int(value: object, default: int) -> int:
    try:
        return int(round(float(value)))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def _as_float(value: object, default: float) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def _write_json_atomic(path: str, payload: object) -> None:
    """Атомарная запись JSON: tmp-файл + os.replace (читатель не видит половину)."""
    if not path:
        return
    tmp = path + ".tmp"
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except Exception:
            pass


def app_data_dir() -> str:
    base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    return os.path.join(base, "GenomaMap", "TheIsleMinimap")


def prepare_data_dir(target: str) -> None:
    """Готовит папку данных: maps из комплекта, если их там ещё нет."""
    os.makedirs(target, exist_ok=True)
    maps_dir = os.path.join(target, "maps")
    os.makedirs(maps_dir, exist_ok=True)
    src_root = getattr(sys, "_MEIPASS", None)
    if not src_root:
        return
    src = os.path.join(src_root, "maps")
    if not os.path.isdir(src):
        return
    for name in os.listdir(src):
        dst = os.path.join(maps_dir, name)
        if not os.path.exists(dst):
            try:
                shutil.copy2(os.path.join(src, name), dst)
            except Exception:
                pass


# --------------------------------------------------------------------------- #
# Конфигурация
# --------------------------------------------------------------------------- #

DEFAULTS: dict = {
    "map": "",
    "size": 360,
    "x": None,
    "y": None,
    "corner": "tr",          # br | bl | tr | tl
    "top_inset": 56,         # отступ сверху, чтобы не закрывать Ping/FPS
    "margin": 16,
    "show_grid": False,
    "launcher_gl": True,
    "show_axis": False,      # подписи координат по краям (для Electron-сетки)
    "grid_letters": "ABCDEFGHIJ",
    "grid_rows": 10,
    "hotkeys": {
        "toggle_visible": "F8",
        "toggle_interactive": "F9",
        "zoom_in": "F3",
        "zoom_out": "F2",
        "calibrate": "F11",
        "follow": "F1",
        "settings": "F10",
        "big_map": "M",
        "toggle_grid": "F4",
        "quit": "F12",
    },
    # Калибровка карты: fx = ax + bx * wx,  fy = ay + by * wy
    # gateway.jpg — проекция взята из публичного map-2026.js сервера Genoma
    # (MAP_CALIB: left% = 46.92729 + 0.0000885742*X, top% = 51.71174 + 0.0000878441*Y)
    "calibration": {
        "gateway.jpg": {
            "ax": 0.4692729,
            "bx": 0.000000885742,
            "ay": 0.5171174,
            "by": 0.000000878441,
        }
    },
    # live-режим: тянем свою позицию и друзей с карты сервера
    "live": {
        "enabled": True,
        "cookie": "",
        "base_url": "https://www.genoma-evrima.ru",
        "interval": 3.0,
    },
    "zoom": 1.0,
    "follow": True,
    "ui": {
        "game_only": False,
        "hide_delay": 1.5,
        "stats": {"health": True, "stamina": False, "thirst": False, "hunger": False},
        "style": "bars",
        "position": "caption",
        "show_stats": True,
    },
    "hud": {
        "enabled": True,
        "width": 240,
        "style": "panel",
        "x": None,
        "y": None,
        "stats": {"health": True, "stamina": True, "thirst": False, "hunger": False},
    },
    "markers": {},           # "gateway.png": {"fx": 0.5, "fy": 0.5, "wx":.., "wy":..}
}


class Config:
    def __init__(self, path: str) -> None:
        self.path = path
        self.data = json.loads(json.dumps(DEFAULTS))
        try:
            with open(path, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if isinstance(loaded, dict):
                self.data.update(loaded)
                self.data["hotkeys"] = {**DEFAULTS["hotkeys"],
                                        **(loaded.get("hotkeys") or {})}
                if not isinstance(self.data.get("markers"), dict):
                    self.data["markers"] = {}
        except FileNotFoundError:
            self.save()
        except Exception as exc:
            sys.stderr.write(f"config.json не прочитан ({exc}), беру значения по умолчанию\n")

    def save(self) -> None:
        try:
            parent = os.path.dirname(self.path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self.data, fh, ensure_ascii=False, indent=2)
            os.replace(tmp, self.path)
        except Exception as exc:
            sys.stderr.write(f"Не удалось сохранить конфиг: {exc}\n")


# --------------------------------------------------------------------------- #
# Константы и словари
# --------------------------------------------------------------------------- #

CAPTION_H = 24
APP_VERSION = "2.0.0"
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
)

DINO_RU = {
    "Carnotaurus": "Карнотавр", "Ceratosaurus": "Цератозавр",
    "Allosaurus": "Аллозавр", "Tyrannosaurus": "Тираннозавр",
    "Dilophosaurus": "Дилофозавр", "Omniraptor": "Омнираптор",
    "Pteranodon": "Птеранодон", "Stegosaurus": "Стегозавр",
    "Triceratops": "Трицератопс", "Kentrosaurus": "Кентрозавр",
    "Deinosuchus": "Дейнозух", "Gallimimus": "Галлимим",
    "Dryosaurus": "Дриозавр", "Hypsilophodon": "Гипсилофодон",
    "Tenontosaurus": "Тенонтозавр", "Maiasaura": "Майазавра",
    "Troodon": "Троодон", "Oviraptor": "Овираптор",
    "Beipiaosaurus": "Бейпяозавр", "Diabloceratops": "Диаблоцератопс",
    "Austroraptor": "Аустрорраптор", "Herrerasaurus": "Эрреразавр",
    "Psittacosaurus": "Пситтакозавр", "Compsognathus": "Компсогнат",
    "Pachycephalosaurus": "Пахицефалозавр", "Ankylosaurus": "Анкилозавр",
}


def _dino_ru(dino_class: str) -> str:
    name = str(dino_class or "")
    if name.startswith("BP_") and name.endswith("_C"):
        name = name[3:-2]
    name = name.replace("_Coastal", "")
    return DINO_RU.get(name, name or "—")


# --------------------------------------------------------------------------- #
# Бэкенд
# --------------------------------------------------------------------------- #

class MinimapBackend:
    """Headless-ядро: файлы состояния + API + горячие клавиши."""

    MAX_ZOOM = 20.0
    ZOOM_STEP = 1.3
    STATS = (
        ("health", "HP", "#ff6b81"),
        ("stamina", "ST", "#4ade80"),
        ("thirst", "W", "#22d3ee"),
        ("hunger", "F", "#fbbf24"),
    )
    HUD_NAMES = {
        "health": "Здоровье",
        "stamina": "Стамина",
        "thirst": "Вода",
        "hunger": "Еда",
    }

    TICK_MS = 150

    def __init__(self, base_dir: str, paths: Dict[str, str],
                 backend_only: bool = False) -> None:
        self.base_dir = base_dir
        self.paths = paths
        self.backend_only = bool(backend_only)
        self.maps_dir = os.path.join(base_dir, "maps")

        self.cfg = Config(os.path.join(base_dir, "config.json"))
        # входа через браузер больше нет: бинд login убран из протокола
        try:
            (self.cfg.data.setdefault("hotkeys", {}) or {}).pop("login", None)
        except Exception:
            pass

        self.size = max(180, min(900, _as_int(self.cfg.data.get("size"), 360)))
        self.maps: List[str] = self._scan_maps()
        self.map_name = self._initial_map()
        self._img: Optional[Image.Image] = None
        self._load_image()

        self.zoom = max(1.0, min(self.MAX_ZOOM,
                                 _as_float(self.cfg.data.get("zoom"), 1.0) or 1.0))
        self.pan: Optional[Tuple[float, float]] = None
        self.follow = bool(self.cfg.data.get("follow", True))
        self.self_frac: Optional[Tuple[float, float]] = None
        self._self_info: dict = {}
        self.friends: List[dict] = []
        self.vitals: Optional[dict] = None
        self.ui = self._ui_cfg()

        # состояние видимости (Electron его только отображает)
        self._launcher_visible = True
        self._map_visible = False
        self._hud_visible = False
        self._edit_mode = False
        self._hide_at: Optional[float] = None
        self._game_check_at = 0.0
        self._big_saved: Optional[Tuple[int, int, int]] = None
        self._quitting = False

        # live/API
        self.map_started = False
        self.live_status = "off"
        self._live_lock = threading.Lock()
        self._live_payload: Optional[dict] = None
        self._vitals_payload: Optional[dict] = None
        self._live_seen: Optional[dict] = None
        self._vitals_seen: Optional[dict] = None
        self._live_error: Optional[str] = None
        self._live_at = 0.0
        self._server_online: Optional[bool] = None
        self._live_stop = threading.Event()
        self._live_gen = 0

        # IPC/команды от Electron
        self._ipc_queue: "queue.Queue" = queue.Queue()
        self._ipc_sock = None
        self._ipc_port: Optional[int] = None

        # Electron-хост
        self._host_proc = None
        self._host_started_at = 0.0
        self._host_attempts = 0
        self._host_restart_at = 0.0
        self._host_fast_exits = 0

        # геометрия от Electron (drag/resize)
        self._geom_candidates: List[str] = []
        for candidate in (paths.get("geom"),
                          os.path.join(base_dir, "overlay_geom.json"),
                          os.path.join(os.path.dirname(paths["overlay"]),
                                       "overlay_geom.json")):
            if candidate and candidate not in self._geom_candidates:
                self._geom_candidates.append(candidate)
        self._geom_keys: Dict[str, Tuple[int, int]] = {}

        self._prev: Dict[int, bool] = {}
        self._launcher_state_at = 0.0
        self._preview_at = 0.0

        # Tk-root — только таймеры/event loop, всегда withdrawn
        self.root = tk.Tk()
        self.root.withdraw()
        try:
            self.root.overrideredirect(True)
        except Exception:
            pass
        try:
            icon = os.path.join(getattr(sys, "_MEIPASS", self.base_dir), "icon.ico")
            if os.path.isfile(icon):
                self.root.iconbitmap(default=icon)
        except Exception:
            pass

    # -- служебное ---------------------------------------------------------- #

    def _dbg(self, text: str) -> None:
        path = os.environ.get("MINIMAP_LOG")
        if not path:
            return
        try:
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(f"{time.time():.3f} {text}\n")
        except Exception:
            pass

    def _notice(self, text: str, seconds: float = 6.0) -> None:
        """Раньше всплывало на Tk-карте; теперь только лог (визуал — Electron)."""
        self._dbg(f"notice: {text}")

    def _scan_maps(self) -> List[str]:
        if not os.path.isdir(self.maps_dir):
            try:
                os.makedirs(self.maps_dir, exist_ok=True)
            except Exception:
                return []
        names = [
            n for n in sorted(os.listdir(self.maps_dir))
            if os.path.splitext(n)[1].lower() in IMAGE_EXT
        ]
        return names

    def _initial_map(self) -> str:
        for preferred in ("gateway.jpg", "gateway.png"):
            if preferred in self.maps:
                return preferred
        want = str(self.cfg.data.get("map") or "")
        if want and want in self.maps:
            return want
        return self.maps[0] if self.maps else ""

    def _map_path(self) -> str:
        return os.path.join(self.maps_dir, self.map_name) if self.map_name else ""

    def _ui_cfg(self) -> dict:
        ui = self.cfg.data.get("ui")
        if not isinstance(ui, dict):
            ui = {}
            self.cfg.data["ui"] = ui
        ui.setdefault("game_only", False)
        ui.setdefault("hide_delay", 1.5)
        ui.setdefault("style", "bars")
        if ui.get("style") not in ("bars", "numbers"):
            ui["style"] = "bars"
        ui.setdefault("position", "caption")
        if ui.get("position") not in ("caption", "panel"):
            ui["position"] = "caption"
        ui.setdefault("show_stats", True)
        stats = ui.get("stats")
        if not isinstance(stats, dict):
            stats = {}
            ui["stats"] = stats
        for key, _label, _color in self.STATS:
            stats.setdefault(key, False)
        return ui

    def _hud_cfg(self) -> dict:
        hud = self.cfg.data.get("hud")
        if not isinstance(hud, dict):
            hud = {}
            self.cfg.data["hud"] = hud
        hud.setdefault("enabled", True)
        hud.setdefault("width", 240)
        hud.setdefault("style", "panel")
        if hud.get("style") not in ("panel", "clean"):
            hud["style"] = "panel"
        hud.setdefault("x", None)
        hud.setdefault("y", None)
        stats = hud.get("stats")
        if not isinstance(stats, dict):
            stats = {}
            hud["stats"] = stats
        for key, _label, _color in self.STATS:
            stats.setdefault(key, key in ("health", "stamina"))
        return hud

    def _selected_stats(self) -> List[Tuple[str, str, str]]:
        stats = self.ui.get("stats") or {}
        return [spec for spec in self.STATS if stats.get(spec[0])]

    def _hud_rows(self) -> List[Tuple[str, str, str]]:
        stats = self._hud_cfg().get("stats") or {}
        return [spec for spec in self.STATS if stats.get(spec[0])]

    def _panel_height(self) -> int:
        if not self.ui.get("show_stats", True):
            return 0
        if self.ui.get("position") != "panel":
            return 0
        count = len(self._selected_stats())
        return count * 22 + 10 if count else 0

    def _win_height(self, size: Optional[int] = None) -> int:
        side = self.size if size is None else int(size)
        if not self.ui.get("show_stats", True):
            return side
        if self.ui.get("position") == "panel":
            return side + self._panel_height()
        return side + CAPTION_H

    def _hud_height(self) -> int:
        rows = max(1, len(self._hud_rows()))
        if str(self._hud_cfg().get("style", "panel")) == "clean":
            return 10 + 46 * rows
        return 34 + 46 * rows + 8

    def _icon_scale(self) -> float:
        """Во сколько раз увеличить точки при текущем зуме."""
        return min(2.0, 1.0 + 0.2 * (max(1.0, self.zoom) - 1.0))

    def _grid_enabled(self) -> bool:
        value = self.cfg.data.get("show_grid", "auto")
        if isinstance(value, str) and value.lower() == "auto":
            return self._calibration() is not None
        return bool(value)

    def _map_status_text(self) -> str:
        if not self.map_started:
            return "Карта выключена"
        if self._map_visible:
            return "Карта показана"
        if self.ui.get("game_only"):
            return "Скрыта: только в игре"
        return "Карта скрыта"

    # -- картинка карты (только для preview PNG) ---------------------------- #

    def _load_image(self) -> None:
        path = self._map_path()
        if not path or not os.path.isfile(path):
            self._img = None
            return
        try:
            img = Image.open(path).convert("RGB")
            iw, ih = img.size
            if iw != ih:
                # приводим к квадрату, чтобы зум и координаты считались одинаково
                side = max(iw, ih)
                square = Image.new("RGB", (side, side), (11, 15, 20))
                square.paste(img, ((side - iw) // 2, (side - ih) // 2))
                img = square
            self._img = img
        except Exception as exc:
            sys.stderr.write(f"Не удалось открыть {path}: {exc}\n")
            self._img = None

    @staticmethod
    def _pil_font(px: int, bold: bool = False) -> "ImageFont.FreeTypeFont":
        name = "segoeuib.ttf" if bold else "segoeui.ttf"
        path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", name)
        try:
            return ImageFont.truetype(path, px)
        except Exception:
            return ImageFont.load_default(size=px)

    def _preview_image(self, width: int = 340) -> Optional["Image.Image"]:
        """Полный предпросмотр миникарты для карточки лаунчера."""
        if self._img is None:
            return None
        s = self.size
        win_h = self._win_height()
        out_w = max(120, int(width))
        out_h = max(100, int(round(win_h * out_w / s)))
        left, top, z = 0.0, 0.0, 1.0
        iw, ih = self._img.size
        box = (int(left * iw), int(top * ih),
               int((left + 1.0 / z) * iw), int((top + 1.0 / z) * ih))
        image = Image.new("RGB", (out_w, out_h), (11, 15, 20))
        image.paste(self._img.crop(box).resize((out_w, out_w), Image.LANCZOS)
                    .convert("RGB"), (0, 0))
        draw = ImageDraw.Draw(image)
        k = out_w / s

        def to_px(frac: Tuple[float, float]) -> Tuple[float, float]:
            return ((frac[0] - left) / z * out_w,
                    (frac[1] - top) / z * out_w)

        icon_scale = self._icon_scale()
        for item in self.friends:
            frac = item.get("frac")
            if not frac:
                continue
            x, y = to_px(frac)
            r = max(2.0, 3.2 * k * icon_scale)
            if -10 <= x <= out_w + 10 and -10 <= y <= out_w + 10:
                draw.ellipse([x - r, y - r, x + r, y + r],
                             fill="#8ef07a", outline="#07120a")
        pos = self.self_frac or self._marker()
        if pos:
            x, y = to_px(pos)
            r = max(3.5, 5.5 * k * icon_scale)
            if -10 <= x <= out_w + 10 and -10 <= y <= out_w + 10:
                draw.ellipse([x - r, y - r, x + r, y + r],
                             fill="#00e5ff", outline="#ffffff")

        small = self._pil_font(max(6, int(7.5 * k)))
        show_stats = bool(self.ui.get("show_stats", True))
        panel = show_stats and self.ui.get("position") == "panel"
        stats = self._selected_stats()

        def value_of(key: str) -> Optional[float]:
            return self._stat_value(key)

        if panel:
            panel_h = max(22, int(self._panel_height() * k))
            draw.rectangle([0, out_w, out_w, out_w + panel_h], fill=(16, 22, 29))
            row_h = panel_h / max(1, len(stats))
            for i, (key, label, color) in enumerate(stats):
                y = out_w + i * row_h + row_h * 0.18
                pad = max(6, int(8 * k))
                draw.text((pad, y), label, font=small, fill=(159, 179, 198))
                bx = max(34, int(40 * k))
                right = out_w - max(24, int(36 * k))
                bw = max(16.0, right - bx)
                bar_y = y + max(8, int(10 * k))
                draw.rectangle([bx, bar_y, bx + bw, bar_y + max(3, int(4 * k))],
                               fill=(27, 37, 48))
                pct = "—"
                value = value_of(key)
                if value is not None:
                    pct = f"{int(round(value * 100))}%"
                    if value:
                        draw.rectangle([bx, bar_y, bx + bw * value,
                                        bar_y + max(3, int(4 * k))],
                                       fill=color)
                draw.text((out_w - pad, y), pct, font=small,
                          fill=(215, 226, 238), anchor="ra")
            draw.text((out_w - max(4, int(6 * k)), out_w - max(3, int(4 * k))),
                      "F9", font=small, fill=(95, 114, 133), anchor="rs")
        elif show_stats:
            cap_h = max(18, int(26 * k))
            draw.rectangle([0, out_w, out_w, out_w + cap_h], fill=(16, 22, 29))
            if stats:
                area = max(40.0, out_w - max(20, int(24 * k)))
                item_w = area / len(stats)
                for i, (key, label, color) in enumerate(stats):
                    x = max(4, int(5 * k)) + i * item_w
                    pct = "—"
                    value = value_of(key)
                    if value is not None:
                        pct = f"{int(round(value * 100))}%"
                    ty = out_w + max(4, int(5 * k))
                    draw.text((x, ty), label, font=small, fill=(159, 179, 198))
                    draw.text((x + item_w - max(4, int(5 * k)), ty), pct,
                              font=small, fill=(215, 226, 238), anchor="ra")
                    bx = x + max(12, int(14 * k))
                    by = ty + max(8, int(10 * k))
                    bw = max(4.0, x + item_w - max(4, int(5 * k)) -
                             max(16, int(20 * k)) - bx)
                    draw.rectangle([bx, by, bx + bw, by + max(3, int(4 * k))],
                                   fill=(27, 37, 48))
                    if value:
                        draw.rectangle([bx, by, bx + bw * value,
                                        by + max(3, int(4 * k))], fill=color)
            draw.text((out_w - max(6, int(8 * k)), out_w + max(4, int(5 * k))),
                      "F9", font=small, fill=(95, 114, 133))
        border = (55, 214, 122) if self._edit_mode else (27, 37, 48)
        draw.rectangle([0, 0, out_w - 1, out_h - 1], outline=border)
        return image

    def _write_launcher_preview(self) -> None:
        try:
            image = self._preview_image(420)
            if image is None:
                return
            path = self.paths["preview"]
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp = path + ".tmp"
            image.save(tmp, format="PNG")
            os.replace(tmp, path)
        except Exception as exc:
            self._dbg(f"preview: {exc}")

    # -- вид карты (доли) --------------------------------------------------- #

    def _view(self) -> Tuple[float, float, float]:
        """Видимая область карты в долях: (left, top, zoom)."""
        z = max(1.0, min(self.MAX_ZOOM, float(self.zoom)))
        if z <= 1.0:
            return 0.0, 0.0, 1.0
        span = 1.0 / z
        if self.pan is not None:
            left, top = self.pan
        elif self.self_frac and self.follow:
            left = self.self_frac[0] - span / 2
            top = self.self_frac[1] - span / 2
        else:
            left = top = (1.0 - span) / 2
        left = min(max(left, 0.0), 1.0 - span)
        top = min(max(top, 0.0), 1.0 - span)
        return left, top, z

    def _marker(self) -> Optional[Tuple[float, float]]:
        m = self.cfg.data.get("markers", {}).get(self.map_name)
        if isinstance(m, dict):
            if "wx" in m and "wy" in m:
                try:
                    frac = self._world_to_frac(float(m["wx"]), float(m["wy"]))
                except Exception:
                    frac = None
                if frac and 0.0 <= frac[0] <= 1.0 and 0.0 <= frac[1] <= 1.0:
                    return frac
            try:
                return float(m["fx"]), float(m["fy"])
            except Exception:
                return None
        return None

    def _calibration(self) -> Optional[dict]:
        table = self.cfg.data.get("calibration") or {}
        item = table.get(self.map_name)
        if not isinstance(item, dict):
            return None
        try:
            return {k: float(item[k]) for k in ("ax", "bx", "ay", "by")}
        except Exception:
            return None

    def _world_to_frac(self, wx: float, wy: float) -> Optional[Tuple[float, float]]:
        cal = self._calibration()
        if not cal:
            return None
        return cal["ax"] + cal["bx"] * wx, cal["ay"] + cal["by"] * wy

    def _frac_to_world(self, fx: float, fy: float) -> Optional[Tuple[float, float]]:
        cal = self._calibration()
        if not cal or not cal["bx"] or not cal["by"]:
            return None
        return (fx - cal["ax"]) / cal["bx"], (fy - cal["ay"]) / cal["by"]

    # -- геометрия ---------------------------------------------------------- #

    def _clamp_map(self, x: int, y: int, size: Optional[int] = None) -> Tuple[int, int]:
        side = self.size if size is None else int(size)
        vx, vy, vw, vh = virtual_screen()
        height = self._win_height(side)
        nx = min(max(int(x), vx), max(vx, int(vx + vw - side)))
        ny = min(max(int(y), vy), max(vy, int(vy + vh - height)))
        return nx, ny

    def _clamp_hud(self, x: int, y: int, width: int,
                   height: Optional[int] = None) -> Tuple[int, int]:
        h = self._hud_height() if height is None else int(height)
        vx, vy, vw, vh = virtual_screen()
        nx = min(max(int(x), vx), max(vx, int(vx + vw - width)))
        ny = min(max(int(y), vy), max(vy, int(vy + vh - h)))
        return nx, ny

    def _map_pos(self) -> Tuple[int, int]:
        cfg = self.cfg.data
        x, y = cfg.get("x"), cfg.get("y")
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            margin = _as_int(cfg.get("margin"), 16)
            left, top, right, bottom = work_area()
            side = self.size
            height = self._win_height(side)
            corner = str(cfg.get("corner", "tr")).lower()
            x = right - side - margin if "r" in corner else left + margin
            inset = _as_int(cfg.get("top_inset"), 56) if "t" in corner else margin
            y = bottom - height - margin if "b" in corner else top + inset
        return self._clamp_map(_as_int(x, 0), _as_int(y, 0), self.size)

    def _hud_pos(self) -> Tuple[int, int]:
        hud = self._hud_cfg()
        width = max(180, min(360, _as_int(hud.get("width"), 240)))
        height = self._hud_height()
        x, y = hud.get("x"), hud.get("y")
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            left, top, right, bottom = work_area()
            x = left + 24
            y = bottom - height - 150
        return self._clamp_hud(_as_int(x, 0), _as_int(y, 0), width, height)

    def _persist_geometry(self) -> None:
        try:
            x, y = self._map_pos()
            self.cfg.data["size"] = int(self.size)
            self.cfg.data["x"] = int(x)
            self.cfg.data["y"] = int(y)
            self.cfg.data["map"] = self.map_name
            hud = self._hud_cfg()
            hx, hy = self._hud_pos()
            hud["x"] = int(hx)
            hud["y"] = int(hy)
            hud["width"] = max(180, min(360, _as_int(hud.get("width"), 240)))
        except Exception:
            pass

    def _apply_geom(self, data: object) -> None:
        """Применить drag/resize от Electron (overlay_geom.json)."""
        if not isinstance(data, dict):
            return
        changed = False
        map_part = data.get("map")
        if isinstance(map_part, dict):
            x, y = self._map_pos()
            side = max(180, min(900, _as_int(map_part.get("size"), self.size)))
            nx = _as_int(map_part.get("x"), x)
            ny = _as_int(map_part.get("y"), y)
            initial_map = not isinstance(self.cfg.data.get("x"),
                                         (int, float)) or not isinstance(
                self.cfg.data.get("y"), (int, float))
            # Electron пишет (0,0) до первого setBounds; не затираем
            # вычисленную позицию по умолчанию.
            if initial_map and nx == 0 and ny == 0:
                pass
            elif (nx, ny, side) != (x, y, self.size):
                self.size = side
                nx, ny = self._clamp_map(nx, ny, side)
                self.cfg.data["x"] = nx
                self.cfg.data["y"] = ny
                self.cfg.data["size"] = side
                changed = True
        hud_part = data.get("hud")
        if isinstance(hud_part, dict):
            hud = self._hud_cfg()
            hx, hy = self._hud_pos()
            width = max(180, min(360, _as_int(hud_part.get("width"),
                                              _as_int(hud.get("width"), 240))))
            nx = _as_int(hud_part.get("x"), hx)
            ny = _as_int(hud_part.get("y"), hy)
            initial_hud = not isinstance(hud.get("x"), (int, float)) or not isinstance(
                hud.get("y"), (int, float))
            if initial_hud and nx == 0 and ny == 0:
                pass
            elif (nx, ny, width) != (hx, hy, _as_int(hud.get("width"), 240)):
                nx, ny = self._clamp_hud(nx, ny, width)
                hud["x"] = nx
                hud["y"] = ny
                hud["width"] = width
                changed = True
        if changed:
            self._dbg("geom applied")
            self.cfg.save()
            self._write_launcher_state()
            self.render()

    def _read_overlay_geom(self) -> None:
        for path in self._geom_candidates:
            try:
                stat = os.stat(path)
            except OSError:
                continue
            key = (stat.st_mtime_ns, stat.st_size)
            if self._geom_keys.get(path) == key:
                continue
            try:
                with open(path, "r", encoding="utf-8-sig") as fh:
                    data = json.load(fh)
            except Exception:
                continue  # частично записанный файл — попробуем на следующем тике
            self._geom_keys[path] = key
            self._apply_geom(data)
            return

    # -- состояние ---------------------------------------------------------- #

    def _stat_value(self, key: str) -> Optional[float]:
        if not self.vitals:
            return None
        value = self.vitals.get(key)
        if value is None:
            return None
        try:
            value = float(value)
        except Exception:
            return None
        if value > 1.5:
            value /= 100.0
        return round(min(max(value, 0.0), 1.0), 4)

    def _markers_state(self) -> List[dict]:
        out: List[dict] = []
        for item in self.friends:
            frac = item.get("frac")
            if not frac:
                continue
            out.append({
                "fx": round(float(frac[0]), 6),
                "fy": round(float(frac[1]), 6),
                "name": str(item.get("name") or "—"),
                "dino": str(item.get("dino") or ""),
                "grow": int(item.get("grow") or 0),
                "self": False,
            })
        if self.self_frac is not None:
            info = self._self_info or {}
            out.append({
                "fx": round(float(self.self_frac[0]), 6),
                "fy": round(float(self.self_frac[1]), 6),
                "name": str(info.get("name") or "Вы"),
                "dino": str(info.get("dino") or ""),
                "grow": int(info.get("grow") or 0),
                "self": True,
            })
        else:
            manual = self._marker()
            if manual:
                out.append({
                    "fx": round(float(manual[0]), 6),
                    "fy": round(float(manual[1]), 6),
                    "name": "Вы",
                    "dino": "",
                    "grow": 0,
                    "self": True,
                })
        return out

    def _stats_state(self) -> List[dict]:
        out: List[dict] = []
        for key, short, color in self._selected_stats():
            out.append({
                "key": key,
                "label": self.HUD_NAMES.get(key, short),
                "short": short,
                "color": color,
                "value": self._stat_value(key),
            })
        return out

    def _game_active(self) -> bool:
        """Игра на переднем плане либо открыт лаунчер (для настройки на лету)."""
        return bool(self._game_foreground() or self._launcher_visible)

    @staticmethod
    def _game_foreground() -> bool:
        try:
            user32 = ctypes.windll.user32
            fg = user32.GetForegroundWindow()
            if not fg:
                return False
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(fg, ctypes.byref(pid))
            return is_game_exe(process_exe_name(pid.value))
        except Exception:
            return False

    def _update_visibility(self) -> bool:
        """Пересчитать map.visible / hud.visible с учётом game_only и задержки."""
        previous = (self._map_visible, self._hud_visible)
        now = time.time()
        if not self.map_started:
            visible = False
            self._hide_at = None
        elif not self.ui.get("game_only"):
            visible = True
            self._hide_at = None
        elif self._game_active():
            visible = True
            self._hide_at = None
        else:
            if self._hide_at is None:
                self._hide_at = now + max(0.0, _as_float(
                    self.ui.get("hide_delay"), 1.5))
            # ещё показываем карту в течение hide_delay после потери фокуса
            visible = now < self._hide_at
        self._map_visible = visible
        self._hud_visible = bool(self._hud_cfg().get("enabled")) and visible
        return (self._map_visible, self._hud_visible) != previous

    def _write_overlay_state(self) -> None:
        left, top, zoom = self._view()
        map_x, map_y = self._map_pos()
        hud_x, hud_y = self._hud_pos()
        hud = self._hud_cfg()
        map_path = self._map_path()
        payload = {
            "launcher_visible": bool(self._launcher_visible),
            "map": {
                "visible": bool(self._map_visible),
                "x": int(map_x),
                "y": int(map_y),
                "size": int(self.size),
                "caption": CAPTION_H,
                "map_file": os.path.abspath(map_path) if map_path else "",
                "left": round(left, 6),
                "top": round(top, 6),
                "zoom": round(zoom, 4),
                "edit": bool(self._edit_mode),
                "grid": bool(self._grid_enabled()),
                "markers": self._markers_state(),
                "stats": self._stats_state(),
                "show_stats": bool(self.ui.get("show_stats", True)),
                "position": str(self.ui.get("position", "caption")),
                "style": str(self.ui.get("style", "bars")),
            },
            "hud": {
                "visible": bool(self._hud_visible),
                "x": int(hud_x),
                "y": int(hud_y),
                "width": max(180, min(360, _as_int(hud.get("width"), 240))),
                "style": str(hud.get("style", "panel")),
                "values": {key: self._stat_value(key)
                           for key, _label, _color in self.STATS},
                "stats": {key: bool((hud.get("stats") or {}).get(key))
                          for key, _label, _color in self.STATS},
            },
            "game_only": bool(self.ui.get("game_only")),
            "game_active": bool(self._game_active()),
            "server_online": bool(self._server_online),
        }
        _write_json_atomic(self.paths["overlay"], payload)

    def render(self) -> None:
        """Замена старой Tk-отрисовки: синхронизирует состояние с Electron."""
        self._write_overlay_state()

    # -- лаунчер ------------------------------------------------------------ #

    def _set_launcher_visible(self, value: bool) -> None:
        value = bool(value)
        if value == self._launcher_visible:
            return
        self._launcher_visible = value
        if not value and self._edit_mode:
            self._edit_mode = False
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def open_settings(self, splash: bool = False) -> None:
        """Показать лаунчер (Tk-лаунчера больше нет — его рисует Electron)."""
        self._set_launcher_visible(True)

    def toggle_launcher(self) -> None:
        self._set_launcher_visible(not self._launcher_visible)

    # -- Electron-хост ------------------------------------------------------ #

    def _electron_root(self) -> Optional[str]:
        """Путь к Electron-приложению (packaged launcher/ или dev electron/)."""
        if getattr(sys, "frozen", False):
            root = os.path.join(os.path.dirname(os.path.abspath(sys.executable)),
                                "launcher")
            if os.path.isfile(os.path.join(root, "GenomaMapLauncher.exe")):
                return root
            return None
        for root in (os.path.join(self.base_dir, "electron"),
                     os.path.join(script_dir(), "electron")):
            if os.path.isfile(os.path.join(root, "node_modules", "electron",
                                           "dist", "electron.exe")):
                return root
        return None

    def _host_command(self, splash: bool) -> Optional[Tuple[List[str], str]]:
        root = self._electron_root()
        if root is None:
            return None
        extra = [] if splash else ["--no-splash"]
        common = [
            "--no-sandbox",
            "--user-data-dir=" + os.path.join(self.base_dir, "electron_profile"),
        ]
        paths = [
            "--base", self.base_dir,
            "--overlay", self.paths["overlay"],
            "--state", self.paths["state"],
            "--cmd", self.paths["cmd"],
            "--preview", self.paths["preview"],
            "--geom", self.paths["geom"],
        ]
        if getattr(sys, "frozen", False):
            exe = os.path.join(root, "GenomaMapLauncher.exe")
            return [exe] + common + extra + paths, self.base_dir
        exe = os.path.join(root, "node_modules", "electron", "dist", "electron.exe")
        return [exe, root] + common + extra + paths, self.base_dir

    def _host_running(self) -> bool:
        proc = self._host_proc
        return bool(proc is not None and proc.poll() is None)

    @staticmethod
    def _existing_host_window() -> bool:
        """Уже запущенный Electron-оверлей (single-instance lock)?"""
        try:
            user32 = ctypes.windll.user32
            for title in ("GenomaMap Overlay Map", "GenomaMap Overlay HUD",
                          "GenomaMap"):
                if user32.FindWindowW(None, title):
                    return True
        except Exception:
            pass
        return False

    def _start_host(self, splash: bool = False) -> bool:
        """Запустить Electron как постоянный UI-хост (splash/лаунчер/оверлей)."""
        if self.backend_only:
            return False
        if self._host_running():
            return True
        if not self.cfg.data.get("launcher_gl", True):
            return False
        command = self._host_command(splash)
        if command is None:
            sys.stderr.write("Electron-хост не найден (electron/ или launcher/)\n")
            return False
        args, cwd = command
        self._write_launcher_state()
        self._write_launcher_preview()
        try:
            env = os.environ.copy()
            env.pop("ELECTRON_RUN_AS_NODE", None)
            startupinfo = subprocess.STARTUPINFO()
            startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startupinfo.wShowWindow = 1  # SW_SHOWNORMAL
            self._host_proc = subprocess.Popen(
                args, cwd=cwd, close_fds=True, env=env,
                startupinfo=startupinfo)
            self._host_started_at = time.time()
            self._host_attempts += 1
            self._dbg("electron host spawned: " + " ".join(args))
            return True
        except Exception as exc:
            self._dbg(f"electron host: {exc}")
            self._host_proc = None
            return False

    def _stop_host(self) -> None:
        proc = self._host_proc
        self._host_proc = None
        if proc is None:
            return
        try:
            if proc.poll() is None:
                # /T — чтобы не остались orphan-рендереры Electron
                try:
                    subprocess.run(
                        ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        creationflags=0x08000000, timeout=10)
                except Exception:
                    proc.terminate()
                try:
                    proc.wait(timeout=3.0)
                except Exception:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except Exception:
                        pass
        except Exception:
            pass

    def _service_host(self) -> None:
        """Держим хост живым: лаунчер мог быть закрыт, но процесс остаётся."""
        if self.backend_only or self._quitting:
            return
        if not self.cfg.data.get("launcher_gl", True):
            return
        now = time.time()
        proc = self._host_proc
        if proc is not None:
            if proc.poll() is None:
                if self._host_started_at and now - self._host_started_at > 30.0:
                    self._host_attempts = 0
                return
            lifetime = now - self._host_started_at
            self._dbg(f"electron host exited code={proc.returncode} "
                      f"after {lifetime:.1f}s")
            self._host_proc = None
            if self._existing_host_window():
                # нас перехватил уже запущенный экземпляр (single-instance):
                # он сам читает наши файлы, повторно спавнить бессмысленно
                self._host_attempts = 6
                self._dbg("electron host: taken over by running instance")
                return
            if lifetime < 3.0:
                self._host_fast_exits += 1
                self._host_restart_at = now + (15.0 if self._host_fast_exits >= 2
                                               else 5.0)
                if self._host_fast_exits >= 4:
                    self._host_attempts = 6  # хост не поднимается — не циклим
                    self._dbg("electron host: giving up after fast exits")
            else:
                self._host_fast_exits = 0
                self._host_restart_at = now + 4.0
            return
        if now < self._host_restart_at or self._host_attempts >= 6:
            return
        if self._start_host(splash=False):
            self._host_restart_at = now + 4.0

    # -- IPC / файловые команды --------------------------------------------- #

    def _ipc_loop(self) -> None:
        try:
            server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server.bind(("127.0.0.1", 0))
            server.listen(4)
            server.settimeout(0.5)
            self._ipc_sock = server
            self._ipc_port = int(server.getsockname()[1])
            while not self._quitting:
                try:
                    conn, _addr = server.accept()
                except socket.timeout:
                    continue
                except OSError:
                    break
                try:
                    conn.settimeout(1.0)
                    buffer = b""
                    while True:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        buffer += chunk
                        while b"\n" in buffer:
                            line, buffer = buffer.split(b"\n", 1)
                            if not line.strip():
                                continue
                            try:
                                payload = json.loads(line.decode("utf-8"))
                            except Exception:
                                continue
                            self._ipc_queue.put(payload)
                except Exception:
                    pass
                finally:
                    try:
                        conn.close()
                    except Exception:
                        pass
        except Exception:
            self._ipc_port = None

    def _wait_ipc_port(self, timeout: float = 1.5) -> None:
        deadline = time.time() + timeout
        while time.time() < deadline and self._ipc_port is None:
            time.sleep(0.02)

    def _poll_ipc(self) -> None:
        for _ in range(16):
            try:
                payload = self._ipc_queue.get_nowait()
            except queue.Empty:
                return
            except Exception:
                return
            self._handle_command(payload)

    def _poll_launcher_flag(self) -> None:
        """Второй запуск exe просит показать лаунчер через флаг-файл."""
        flag = os.path.join(self.base_dir, "open_launcher.flag")
        if not os.path.exists(flag):
            return
        try:
            os.remove(flag)
        except Exception:
            pass
        self._set_launcher_visible(True)

    def _poll_commands(self) -> None:
        cmd_path = self.paths.get("cmd")
        if not cmd_path or not os.path.isfile(cmd_path):
            return
        try:
            with open(cmd_path, "r", encoding="utf-8-sig") as fh:
                payload = json.load(fh)
            os.remove(cmd_path)
        except Exception:
            # битый файл не должен крутиться в цикле вечно
            try:
                os.remove(cmd_path)
            except Exception:
                pass
            return
        self._handle_command(payload)

    def _handle_command(self, payload: object) -> None:
        if not isinstance(payload, dict):
            return
        name = str(payload.get("cmd") or "")
        args = payload.get("args")
        if not isinstance(args, dict):
            args = {}
        ui = self.ui
        try:
            if name == "toggle_map":
                self._toggle_map_from_launcher()
            elif name == "edit":
                self._toggle_edit_mode()
            elif name in ("login", "steam_login"):
                # вход только через Electron (Steam-окно в главном процессе)
                self._dbg("login: handled by Electron")
            elif name in ("close_launcher", "launcher_closed", "launcher_hidden",
                          "hide_launcher"):
                self._set_launcher_visible(False)
            elif name in ("show_launcher", "open_launcher"):
                self._set_launcher_visible(True)
            elif name == "toggle_launcher":
                self.toggle_launcher()
            elif name == "set_launcher_visible":
                self._set_launcher_visible(bool(args.get("value")))
            elif name in ("quit", "exit"):
                self.quit()
                return
            elif name == "set_game_only":
                ui["game_only"] = bool(args.get("value"))
                self._apply_ui()
            elif name == "set_delay":
                ui["hide_delay"] = round(max(0.0, min(5.0, _as_float(
                    args.get("value"), 1.5))), 1)
                self.cfg.save()
            elif name == "set_style":
                value = str(args.get("value") or "bars")
                ui["style"] = value if value in ("bars", "numbers") else "bars"
                self._apply_ui()
            elif name == "set_position":
                value = str(args.get("value") or "caption")
                ui["position"] = value if value in ("caption", "panel") else "caption"
                self._apply_ui()
            elif name == "set_show_stats":
                ui["show_stats"] = bool(args.get("value"))
                self._apply_ui()
            elif name == "set_stat":
                ui.setdefault("stats", {})[str(args.get("key") or "")] = bool(
                    args.get("value"))
                self._apply_ui()
            elif name == "set_hud_enabled":
                self._hud_cfg()["enabled"] = bool(args.get("value"))
                self._apply_hud()
            elif name == "set_hud_width":
                self._hud_cfg()["width"] = max(180, min(360, _as_int(
                    args.get("value"), 240)))
                self._apply_hud()
            elif name == "set_hud_style":
                style = str(args.get("value") or "panel")
                self._hud_cfg()["style"] = style if style in ("panel", "clean") \
                    else "panel"
                self._apply_hud()
            elif name == "set_hud_stat":
                self._hud_cfg().setdefault("stats", {})[
                    str(args.get("key") or "")] = bool(args.get("value"))
                self._apply_hud()
            elif name == "set_hotkey":
                key = str(args.get("key") or "")
                if key:
                    self.cfg.data.setdefault("hotkeys", {})[key] = str(
                        args.get("name") or "")
                self.cfg.save()
            elif name == "set_cookie":
                cookie = str(args.get("cookie") or "").strip()
                if cookie:
                    user_agent = str(args.get("ua") or "").strip()
                    live = self.cfg.data.get("live")
                    if not isinstance(live, dict):
                        live = {}
                        self.cfg.data["live"] = live
                    if user_agent:
                        live["ua"] = user_agent
                    self._apply_cookie(cookie)
            else:
                self._dbg(f"unknown command: {name}")
        except Exception as exc:
            self._dbg(f"cmd {name}: {exc}")
        finally:
            if not self._quitting:
                self._update_visibility()
                self.render()
                self._write_launcher_state()

    def _write_launcher_state(self) -> None:
        hud = self._hud_cfg()
        payload = {
            "map_started": self.map_started,
            "edit_mode": self._edit_mode,
            "game_only": bool(self.ui.get("game_only")),
            "hide_delay": float(self.ui.get("hide_delay", 1.5)),
            "stats": dict(self.ui.get("stats") or {}),
            "style": str(self.ui.get("style", "bars")),
            "position": str(self.ui.get("position", "caption")),
            "show_stats": bool(self.ui.get("show_stats", True)),
            "hud": {
                "enabled": bool(hud.get("enabled")),
                "width": int(hud.get("width", 240)),
                "style": str(hud.get("style", "panel")),
                "stats": dict(hud.get("stats") or {}),
            },
            "logged_in": bool(str(
                (self.cfg.data.get("live") or {}).get("cookie") or ""
            ).strip()),
            "server_online": self._server_online,
            "game_active": bool(self._game_active()),
            "hotkeys": dict(self.cfg.data.get("hotkeys") or {}),
            "map_status": self._map_status_text(),
            "version": APP_VERSION,
            "ipc_port": self._ipc_port,
        }
        _write_json_atomic(self.paths["state"], payload)

    # -- действия ----------------------------------------------------------- #

    def _apply_ui(self) -> None:
        self.ui = self._ui_cfg()
        self.size = max(180, min(900, _as_int(self.cfg.data.get("size"), self.size)))
        self.cfg.save()
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def _apply_hud(self) -> None:
        hud = self._hud_cfg()
        hud["width"] = max(180, min(360, _as_int(hud.get("width"), 240)))
        self.cfg.save()
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def _start_map(self) -> None:
        self.map_started = True
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._write_launcher_preview()

    def _stop_map(self) -> None:
        self.map_started = False
        self._edit_mode = False
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._write_launcher_preview()

    def set_visible(self, value: bool) -> None:
        if value:
            self._start_map()
        else:
            self._stop_map()

    def toggle_visible(self) -> None:
        if self.map_started:
            self._stop_map()
        else:
            self._start_map()

    def set_interactive(self, value: bool) -> None:
        self._edit_mode = bool(value)
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def toggle_interactive(self) -> None:
        self._toggle_edit_mode()

    def _toggle_edit_mode(self) -> None:
        self._edit_mode = not self._edit_mode
        if self._edit_mode and not self.map_started:
            self.map_started = True
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._write_launcher_preview()

    def _hotkey_edit_mode(self) -> None:
        if not self.map_started:
            self._start_map()
        self._toggle_edit_mode()

    def _toggle_map_from_launcher(self) -> None:
        if self.map_started:
            self._stop_map()
        else:
            self._start_map()

    def resize(self, delta: int) -> None:
        new = max(180, min(900, self.size + delta))
        if new == self.size:
            return
        self.size = new
        self.cfg.data["size"] = self.size
        x, y = self._map_pos()
        self.cfg.data["x"], self.cfg.data["y"] = x, y
        self.cfg.save()
        self.render()
        self._write_launcher_state()

    def zoom_by(self, direction: float) -> None:
        factor = self.ZOOM_STEP if direction > 0 else 1.0 / self.ZOOM_STEP
        new = max(1.0, min(self.MAX_ZOOM, self.zoom * factor))
        if abs(new - self.zoom) < 1e-6:
            return
        self.zoom = new
        self.pan = None
        self.cfg.data["zoom"] = new
        self.cfg.save()
        self.render()

    def zoom_at(self, direction: float, sx: float, sy: float) -> None:
        """Зум в точку под курсором: она остаётся на месте."""
        left, top, z = self._view()
        factor = self.ZOOM_STEP if direction > 0 else 1.0 / self.ZOOM_STEP
        new_z = max(1.0, min(self.MAX_ZOOM, z * factor))
        if abs(new_z - z) < 1e-6:
            return
        sx = min(max(sx, 0.0), float(self.size))
        sy = min(max(sy, 0.0), float(self.size))
        self.zoom = new_z
        self.cfg.data["zoom"] = new_z
        if new_z <= 1.001:
            self.pan = None
        else:
            span = 1.0 / new_z
            fx = left + sx / (z * self.size)
            fy = top + sy / (z * self.size)
            left = min(max(fx - sx / self.size * span, 0.0), 1.0 - span)
            top = min(max(fy - sy / self.size * span, 0.0), 1.0 - span)
            self.pan = (left, top)
        self.cfg.save()
        self.render()

    def toggle_follow(self) -> None:
        self.follow = not self.follow
        self.pan = None
        self.cfg.data["follow"] = self.follow
        self.cfg.save()
        self._notice("Слежение за собой: " + ("вкл" if self.follow else "выкл"), 2)
        self.render()

    def toggle_big_map(self) -> None:
        """M — большая карта по центру экрана (не на весь экран)."""
        try:
            left, top, right, bottom = work_area()
            if self._big_saved is None:
                x, y = self._map_pos()
                self._big_saved = (self.size, x, y)
                side = int(min(right - left, bottom - top) * 0.72)
                self.size = max(240, side)
                height = self._win_height()
                if height > bottom - top - 40:
                    self.size = max(240, self.size - (height - (bottom - top - 40)))
                    height = self._win_height()
                x = left + (right - left - self.size) // 2
                y = top + (bottom - top - height) // 2
            else:
                self.size, x, y = self._big_saved
                self._big_saved = None
                self._edit_mode = False
                height = self._win_height()
                y = min(y, max(top, bottom - height))
            x, y = self._clamp_map(x, y, self.size)
            self.cfg.data["size"] = self.size
            self.cfg.data["x"] = x
            self.cfg.data["y"] = y
            self.cfg.save()
            self._update_visibility()
            self.render()
            self._write_launcher_state()
        except Exception as exc:
            self._dbg(f"big map fail: {exc}")

    def toggle_grid(self) -> None:
        self.cfg.data["show_grid"] = not self._grid_enabled()
        self.cfg.save()
        self.render()
        self._write_launcher_state()

    def set_marker(self, fx: float, fy: float,
                   wx: Optional[float] = None, wy: Optional[float] = None) -> None:
        fx = round(min(max(fx, 0.0), 1.0), 4)
        fy = round(min(max(fy, 0.0), 1.0), 4)
        entry: dict = {"fx": fx, "fy": fy}
        if wx is None or wy is None:
            world = self._frac_to_world(fx, fy)
            if world:
                wx, wy = world
        if wx is not None and wy is not None:
            entry["wx"] = round(wx, 3)
            entry["wy"] = round(wy, 3)
        self.cfg.data.setdefault("markers", {})[self.map_name] = entry
        self.cfg.save()
        self.render()

    def clear_marker(self) -> None:
        markers = self.cfg.data.setdefault("markers", {})
        if self.map_name in markers:
            del markers[self.map_name]
            self.cfg.save()
            self.render()

    def start_calibration(self) -> None:
        """F11 остаётся в биндах, но клик-калибровка была Tk-частью."""
        self._notice("Калибровка задаётся в config.json → calibration", 6.0)

    # -- live-данные с карты сервера ---------------------------------------- #

    def start_live(self) -> None:
        live = self.cfg.data.get("live") or {}
        if not isinstance(live, dict):
            live = {}
        cookie = str(live.get("cookie") or "").strip()
        if not live.get("enabled") or not cookie:
            self.live_status = "off"
            return
        self._live_stop = threading.Event()
        self._live_gen += 1
        generation = self._live_gen
        threading.Thread(target=self._live_loop,
                         args=(dict(live), generation), daemon=True).start()
        threading.Thread(target=self._vitals_loop,
                         args=(dict(live), generation), daemon=True).start()

    def _restart_live(self) -> None:
        """Перезапустить live-потоки с новым cookie без перезапуска приложения."""
        try:
            self._live_stop.set()
        except Exception:
            pass
        self._live_stop = threading.Event()
        self.start_live()

    def _server_loop(self) -> None:
        live = self.cfg.data.get("live") or {}
        base = str(live.get("base_url")
                   or "https://www.genoma-evrima.ru").rstrip("/")
        headers = {
            "Accept": "application/json",
            "User-Agent": str(live.get("ua") or DEFAULT_UA),
            "Referer": base + "/map.html",
        }
        while not self._live_stop.is_set():
            try:
                request = urllib.request.Request(
                    base + "/api/map/players", headers=headers)
                with urllib.request.urlopen(request, timeout=5) as response:
                    self._server_online = 200 <= response.status < 500
            except urllib.error.HTTPError as exc:
                self._server_online = exc.code < 500
            except Exception:
                self._server_online = False
            self._live_stop.wait(6.0)

    @staticmethod
    def _live_headers(base: str, live: dict) -> dict:
        return {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": str(live.get("ua") or DEFAULT_UA),
            "Referer": base + "/live.html",
            "Origin": base,
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Dest": "empty",
            "Cookie": str(live.get("cookie") or ""),
        }

    def _vitals_loop(self, live: dict, generation: int = 0) -> None:
        stop = self._live_stop
        base = str(live.get("base_url")
                   or "https://www.genoma-evrima.ru").rstrip("/")
        headers = self._live_headers(base, live)
        while not stop.is_set():
            if generation != self._live_gen:
                return
            try:
                data = self._http_json(
                    base + f"/api/dino/me?t={int(time.time() * 1000)}", headers
                )
            except Exception:
                data = None
            with self._live_lock:
                self._vitals_payload = data
            stop.wait(2.0)

    def _live_loop(self, live: dict, generation: int = 0) -> None:
        stop = self._live_stop
        base = str(live.get("base_url")
                   or "https://www.genoma-evrima.ru").rstrip("/")
        headers = {
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            "Referer": base + "/map.html",
            "Cookie": str(live.get("cookie") or ""),
        }
        interval = max(1.2, _as_float(live.get("interval"), 2.0) or 2.0)
        authed = False
        while not stop.is_set():
            if generation != self._live_gen:
                return
            try:
                if not authed:
                    me = self._http_json(base + "/api/me", headers)
                    authed = bool(me.get("loggedIn"))
                    if not authed:
                        with self._live_lock:
                            self._live_error = "auth"
                            self._live_at = time.time()
                        stop.wait(max(3.0, interval * 2))
                        continue
                data = self._http_json(base + "/api/map/players", headers)
                with self._live_lock:
                    self._live_payload = data
                    self._live_error = None
                    self._live_at = time.time()
            except Exception:
                with self._live_lock:
                    self._live_error = "net"
                    self._live_at = time.time()
            stop.wait(interval)

    @staticmethod
    def _http_json(url: str, headers: dict) -> dict:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _parse_vitals(self, payload: dict) -> Optional[dict]:
        if not isinstance(payload, dict) or "state" not in payload:
            return None
        if payload.get("state") != "alive":
            return None
        out = {}
        for key in ("health", "stamina", "hunger", "thirst"):
            value = payload.get(key)
            out[key] = float(value) if isinstance(value, (int, float)) else None
        return out

    def _apply_live_payload(self, payload: dict) -> None:
        players = payload.get("players") or []
        self_pos: Optional[Tuple[float, float]] = None
        self_info: dict = {}
        friends: List[dict] = []
        if players and not self._calibration():
            self.self_frac = None
            self._self_info = {}
            self.friends = []
            self.live_status = "nocalib"
            return
        for item in players:
            if not isinstance(item, dict):
                continue
            loc = item.get("location") or {}
            try:
                wx, wy = float(loc.get("x")), float(loc.get("y"))
            except Exception:
                continue
            frac = self._world_to_frac(wx, wy)
            if not frac or not (0.0 <= frac[0] <= 1.0 and 0.0 <= frac[1] <= 1.0):
                continue
            grow = 0
            try:
                grow = int(round(float(item.get("grow") or 0) * 100))
            except Exception:
                grow = 0
            if item.get("isSelf"):
                self_pos = frac
                self_info = {
                    "name": str(item.get("playerName") or "Вы"),
                    "dino": _dino_ru(item.get("dinoClass") or ""),
                    "grow": grow,
                }
            elif not item.get("isDead"):
                friends.append({
                    "frac": frac,
                    "name": str(item.get("playerName") or "—"),
                    "dino": _dino_ru(item.get("dinoClass") or ""),
                    "grow": grow,
                })
        self.self_frac = self_pos
        self._self_info = self_info if self_pos else {}
        self.friends = friends
        self.live_status = "ok" if payload.get("ok") else "error"

    def _apply_live_updates(self) -> None:
        with self._live_lock:
            payload = self._live_payload
            error = self._live_error
            vitals = self._vitals_payload
        if payload is not None and payload is not self._live_seen:
            self._live_seen = payload
            self._apply_live_payload(payload)
        elif payload is None and error and self.live_status != error:
            self.live_status = error
        if vitals is not None and vitals is not self._vitals_seen:
            self._vitals_seen = vitals
            self.vitals = self._parse_vitals(vitals)

    def _apply_cookie(self, cookie: str) -> None:
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            live = {}
            self.cfg.data["live"] = live
        live["enabled"] = True
        live["cookie"] = cookie
        self.cfg.save()
        self._notice("Cookie получен — подключаюсь", 3)
        self._live_error = None
        self._restart_live()
        self._write_launcher_state()

    # -- главный цикл ------------------------------------------------------- #

    def _tick(self) -> None:
        if self._quitting:
            return
        try:
            self._poll_ipc()
            self._poll_launcher_flag()
            self._poll_commands()
            if self._quitting:
                return
            self._read_overlay_geom()
            self._apply_live_updates()
            self._update_visibility()
            now = time.time()
            self._write_overlay_state()
            if now - self._launcher_state_at > 0.15:
                self._launcher_state_at = now
                self._write_launcher_state()
            if now - self._preview_at > 0.4:
                self._preview_at = now
                self._write_launcher_preview()
            self._service_host()
        except Exception as exc:  # таймер не должен умирать
            self._dbg(f"tick: {exc}")
            sys.stderr.write(f"tick: {exc}\n")
        finally:
            if not self._quitting:
                try:
                    self.root.after(self.TICK_MS, self._tick)
                except Exception:
                    pass

    # -- горячие клавиши ---------------------------------------------------- #

    def _poll_hotkeys(self) -> None:
        if self._quitting:
            return
        actions = {
            "toggle_visible": self.toggle_visible,
            "toggle_interactive": self._hotkey_edit_mode,
            "zoom_in": lambda: self.zoom_by(+1.0),
            "zoom_out": lambda: self.zoom_by(-1.0),
            "follow": self.toggle_follow,
            "settings": self.toggle_launcher,
            "big_map": self.toggle_big_map,
            "calibrate": self.start_calibration,
            "toggle_grid": self.toggle_grid,
            "quit": self.quit,
        }
        for action, name in (self.cfg.data.get("hotkeys") or {}).items():
            vk = vk_for_name(name)
            if vk is None:
                continue
            down = key_down(vk)
            if down and not self._prev.get(vk) and action in actions:
                if (action in ("settings", "toggle_interactive")
                        or self._game_foreground()):
                    try:
                        actions[action]()
                    except Exception as exc:
                        sys.stderr.write(f"hotkey {name}: {exc}\n")
            self._prev[vk] = down
        try:
            self.root.after(50, self._poll_hotkeys)
        except Exception:
            pass

    # -- жизненный цикл ----------------------------------------------------- #

    def quit(self) -> None:
        if self._quitting:
            return
        self._quitting = True
        self._live_stop.set()
        self._persist_geometry()
        self.cfg.save()
        # финальное состояние: Electron прячет оверлеи
        self._launcher_visible = False
        self._map_visible = False
        self._hud_visible = False
        self._write_overlay_state()
        self._write_launcher_state()
        self._stop_host()
        try:
            self.root.quit()
        except Exception:
            pass

    def _shutdown(self) -> None:
        self._quitting = True
        try:
            self._live_stop.set()
        except Exception:
            pass
        self._stop_host()
        try:
            self.root.destroy()
        except Exception:
            pass

    def run(self) -> None:
        threading.Thread(target=self._ipc_loop, daemon=True).start()
        self._wait_ipc_port(1.5)
        self._update_visibility()
        self._write_launcher_state()
        self._write_launcher_preview()
        self.render()
        if not self.backend_only:
            self._start_host(splash=True)
        self.start_live()
        threading.Thread(target=self._server_loop, daemon=True).start()
        self.root.after(self.TICK_MS, self._tick)
        self.root.after(50, self._poll_hotkeys)
        try:
            self.root.mainloop()
        finally:
            self._shutdown()


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def _parse_cli(argv: List[str]) -> dict:
    opts = {
        "base": None, "overlay": None, "state": None, "cmd": None,
        "preview": None, "geom": None, "backend_only": False,
    }
    path_keys = ("base", "overlay", "state", "cmd", "preview", "geom")
    index = 0
    while index < len(argv):
        arg = str(argv[index])
        if not arg.startswith("--"):
            index += 1
            continue
        body = arg[2:]
        value: Optional[str] = None
        if "=" in body:
            body, value = body.split("=", 1)
        key = body.strip().replace("-", "_").lower()
        if key == "backend_only":
            if value is None:
                opts["backend_only"] = True
            else:
                opts["backend_only"] = value.strip().lower() not in (
                    "0", "false", "no", "off")
            index += 1
            continue
        if key in path_keys:
            if value is None:
                index += 1
                value = str(argv[index]) if index < len(argv) else None
            if value:
                opts[key] = os.path.abspath(value)
            index += 1
            continue
        index += 1
    env = str(os.environ.get("GENOMAMAP_BACKEND_ONLY") or "").strip().lower()
    if env in ("1", "true", "yes", "on"):
        opts["backend_only"] = True
    return opts


def _resolve_paths(base_dir: str, opts: dict) -> Dict[str, str]:
    paths = {
        "overlay": opts.get("overlay") or os.path.join(base_dir,
                                                       "overlay_state.json"),
        "state": opts.get("state") or os.path.join(base_dir,
                                                   "launcher_state.json"),
        "cmd": opts.get("cmd") or os.path.join(base_dir, "launcher_cmd.json"),
        "preview": opts.get("preview") or os.path.join(base_dir,
                                                       "launcher_preview.png"),
    }
    geom = opts.get("geom")
    if not geom:
        geom = os.path.join(os.path.dirname(paths["overlay"]),
                            "overlay_geom.json")
    paths["geom"] = geom
    for key, path in paths.items():
        parent = os.path.dirname(path)
        if parent:
            try:
                os.makedirs(parent, exist_ok=True)
            except Exception:
                pass
    return paths


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #

_MUTEX_HANDLE = None


def _mutex_name(base_dir: str) -> str:
    """Имя мьютекса на папку данных.

    В обычной сборке база всегда одна — «один экземпляр» сохраняется.
    Разные --base (dev-тесты, отдельные профили) не мешают друг другу.
    """
    normalized = os.path.normcase(os.path.abspath(base_dir))
    digest = hashlib.sha1(normalized.encode("utf-8")).hexdigest()[:16]
    return "Local\\TheIsleMinimapOverlay_" + digest


def main() -> int:
    global _MUTEX_HANDLE
    opts = _parse_cli(sys.argv[1:])
    if opts.get("base"):
        base = str(opts["base"])
        try:
            os.makedirs(base, exist_ok=True)
        except Exception:
            pass
    elif getattr(sys, "frozen", False):
        base = app_data_dir()
    else:
        base = os.path.dirname(os.path.abspath(sys.argv[0]))
    if getattr(sys, "frozen", False):
        # в single-exe Electron передаёт --base: карты должны появиться и там
        prepare_data_dir(base)
    paths = _resolve_paths(base, opts)
    mutex_name = _mutex_name(base)

    # один экземпляр: второй запуск просто показывает лаунчер первого
    try:
        _MUTEX_HANDLE = ctypes.windll.kernel32.CreateMutexW(
            None, False, mutex_name
        )
        if ctypes.windll.kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            state_path = paths["state"]
            old_version = ""
            try:
                with open(state_path, encoding="utf-8") as fh:
                    old_version = str(json.load(fh).get("version") or "")
            except Exception:
                pass
            if old_version == APP_VERSION:
                try:
                    with open(os.path.join(base, "open_launcher.flag"),
                              "w", encoding="utf-8") as fh:
                        fh.write("1")
                except Exception:
                    pass
                return 0
            # запущена старая версия: просим её закрыться и забираем экземпляр
            try:
                with open(state_path, encoding="utf-8") as fh:
                    old_state = json.load(fh)
                port = old_state.get("ipc_port")
                if port:
                    sock = socket.create_connection(
                        ("127.0.0.1", int(port)), timeout=1.0)
                    sock.sendall((json.dumps(
                        {"cmd": "quit", "args": {}}) + "\n").encode())
                    sock.close()
                else:
                    _write_json_atomic(paths["cmd"], {"cmd": "quit", "args": {}})
            except Exception:
                _write_json_atomic(paths["cmd"], {"cmd": "quit", "args": {}})
            try:
                if _MUTEX_HANDLE:
                    ctypes.windll.kernel32.CloseHandle(_MUTEX_HANDLE)
            except Exception:
                pass
            _MUTEX_HANDLE = None
            acquired = False
            for _attempt in range(50):
                time.sleep(0.1)
                handle = ctypes.windll.kernel32.CreateMutexW(
                    None, False, mutex_name)
                if ctypes.windll.kernel32.GetLastError() != 183:
                    _MUTEX_HANDLE = handle
                    acquired = True
                    break
                ctypes.windll.kernel32.CloseHandle(handle)
            if not acquired:
                try:
                    with open(os.path.join(base, "open_launcher.flag"),
                              "w", encoding="utf-8") as fh:
                        fh.write("1")
                except Exception:
                    pass
                return 0
    except Exception:
        _MUTEX_HANDLE = None

    # при запуске через pythonw консоли нет и sys.stdout == None
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8")
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except Exception:
            pass
    enable_dpi_awareness()

    app = MinimapBackend(base, paths, backend_only=bool(opts.get("backend_only")))
    try:
        app.run()
    except KeyboardInterrupt:
        app.quit()
    finally:
        app._shutdown()
    return 0


if __name__ == "__main__":
    sys.exit(main())
