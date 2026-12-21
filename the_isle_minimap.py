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
import math
import os
import queue
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
import urllib.parse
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
# Символьные клавиши зума: "+" и "-" (основной ряд; равенство/подчёркивание —
# та же физическая клавиша). Numpad +/- обрабатываются как алиасы в опросе.
VK.update({
    "+": 0xBB, "=": 0xBB, "-": 0xBD, "_": 0xBD,
    "NUMPAD+": 0x6B, "NUMPAD-": 0x6D,
})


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


# --- фокус окна большой карты поверх игры ---------------------------------- #
BIG_MAP_WINDOW_TITLE = "GenomaMap Overlay Map"
LAUNCHER_WINDOW_TITLE = "GenomaMap"
SW_SHOW = 5
SW_RESTORE = 9


def find_top_window(title: str) -> int:
    """hwnd верхнего окна с точным заголовком (0 — не найдено)."""
    if sys.platform != "win32":
        return 0
    try:
        user32 = ctypes.windll.user32
        callback_type = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        found: List[int] = []

        def callback(hwnd: int, _lparam: int) -> bool:
            length = user32.GetWindowTextLengthW(hwnd)
            if length <= 0:
                return True
            buf = ctypes.create_unicode_buffer(length + 1)
            user32.GetWindowTextW(hwnd, buf, length + 1)
            if buf.value == title:
                found.append(int(hwnd))
                return False
            return True

        user32.EnumWindows(callback_type(callback), 0)
        return found[0] if found else 0
    except Exception:
        return 0


def force_window_foreground(hwnd: int) -> bool:
    """Сделать окно foreground через AttachThreadInput (обход ограничений Win32)."""
    if sys.platform != "win32" or not hwnd:
        return False
    try:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        user32.GetForegroundWindow.restype = wt.HWND
        user32.IsHungAppWindow.argtypes = [wt.HWND]
        user32.IsHungAppWindow.restype = wt.BOOL
        user32.GetWindowThreadProcessId.argtypes = [
            wt.HWND, ctypes.POINTER(wt.DWORD)]
        user32.GetWindowThreadProcessId.restype = wt.DWORD
        user32.AttachThreadInput.argtypes = [wt.DWORD, wt.DWORD, wt.BOOL]
        user32.AttachThreadInput.restype = wt.BOOL
        user32.SetForegroundWindow.argtypes = [wt.HWND]
        user32.SetForegroundWindow.restype = wt.BOOL
        user32.BringWindowToTop.argtypes = [wt.HWND]
        user32.SetFocus.argtypes = [wt.HWND]
        user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
        target = wt.HWND(hwnd)
        if user32.IsIconic(target):
            user32.ShowWindow(target, SW_RESTORE)
        else:
            user32.ShowWindow(target, SW_SHOW)
        target_tid = int(user32.GetWindowThreadProcessId(target, None) or 0)
        foreground = user32.GetForegroundWindow()
        foreground_tid = 0
        if foreground:
            # если foreground-приложение зависло, AttachThreadInput может
            # заблокировать наш поток — не трогаем его
            try:
                hung = bool(user32.IsHungAppWindow(foreground))
            except Exception:
                hung = False
            if not hung:
                foreground_tid = int(
                    user32.GetWindowThreadProcessId(foreground, None) or 0)
        current_tid = int(kernel32.GetCurrentThreadId())
        attached: List[int] = []
        for tid in (foreground_tid, target_tid):
            if tid and tid != current_tid and tid not in attached:
                if user32.AttachThreadInput(current_tid, tid, True):
                    attached.append(tid)
        try:
            user32.BringWindowToTop(target)
            user32.SetForegroundWindow(target)
            user32.SetFocus(target)
        finally:
            for tid in attached:
                user32.AttachThreadInput(current_tid, tid, False)
        return int(user32.GetForegroundWindow() or 0) == int(hwnd)
    except Exception:
        return False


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


def find_game_window() -> int:
    """hwnd видимого верхнего окна игры (0 — не найдено).

    Нужен, чтобы вернуть фокус игре после закрытия меню: процесс игры мог
    сменить foreground на оверлей, а при game_only миникарта снова появится
    только когда игра опять станет foreground. Перебираем видимые top-level
    окна и сверяем имя exe их процесса с is_game_exe().
    """
    if sys.platform != "win32":
        return 0
    try:
        user32 = ctypes.windll.user32
        callback_type = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
        titled: List[int] = []
        untitled: List[int] = []

        def callback(hwnd: int, _lparam: int) -> bool:
            try:
                if not user32.IsWindowVisible(hwnd):
                    return True
                pid = wt.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                if not pid.value or not is_game_exe(
                        process_exe_name(int(pid.value))):
                    return True
                if user32.GetWindowTextLengthW(hwnd) > 0:
                    titled.append(int(hwnd))
                else:
                    untitled.append(int(hwnd))
            except Exception:
                pass
            return True

        user32.EnumWindows(callback_type(callback), 0)
        # окно с заголовком надёжнее безымянного служебного окна процесса
        if titled:
            return titled[0]
        return untitled[0] if untitled else 0
    except Exception:
        return 0


def key_down(vk: int) -> bool:
    return bool(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000)


def script_dir() -> str:
    """Каталог скрипта (dev) или exe (frozen)."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(sys.argv[0]))


def _log_line(text: str) -> None:
    """Строка в MINIMAP_LOG (если задан), без падений."""
    path = os.environ.get("MINIMAP_LOG")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(f"{time.time():.3f} {text}\n")
    except Exception:
        pass


STALE_BACKEND_EXES = frozenset({
    "genomamapbackend.exe",
    "the_isle_minimap.exe",
    "theisleminimap.exe",
})


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD), ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wt.DWORD), ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", wt.LONG), ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


def _iter_processes() -> List[Tuple[int, str]]:
    """Список [(pid, exe_name)] через Toolhelp32."""
    try:
        kernel32 = ctypes.windll.kernel32
        snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)  # SNAPPROCESS
        if not snapshot or snapshot == -1:
            return []
    except Exception:
        return []
    result: List[Tuple[int, str]] = []
    entry = _PROCESSENTRY32W()
    entry.dwSize = ctypes.sizeof(entry)
    try:
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            try:
                pid = int(entry.th32ProcessID)
                name = str(entry.szExeFile or "")
            except Exception:
                pid, name = 0, ""
            if pid > 0:
                result.append((pid, name))
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    except Exception:
        pass
    finally:
        try:
            kernel32.CloseHandle(snapshot)
        except Exception:
            pass
    return result


def _terminate_pid(pid: int) -> bool:
    """TerminateProcess для pid (нет прав — False)."""
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x0001, False, int(pid))  # PROCESS_TERMINATE
        if not handle:
            return False
        try:
            return bool(kernel32.TerminateProcess(handle, 1))
        finally:
            kernel32.CloseHandle(handle)
    except Exception:
        return False


def cleanup_stale_processes() -> List[int]:
    """Закрыть backend-процессы прошлых запусков (кроме текущего и родителя).

    Electron не трогаем: у него свой single-instance lock, а в single-exe
    режиме наш родитель — как раз Electron.
    """
    current = os.getpid()
    try:
        parent = os.getppid()
    except Exception:
        parent = -1
    killed: List[int] = []
    for pid, name in _iter_processes():
        if pid in (current, parent):
            continue
        if name.strip().lower() not in STALE_BACKEND_EXES:
            continue
        if _terminate_pid(pid):
            killed.append(pid)
    if killed:
        _log_line("stale backend processes terminated: "
                  + ", ".join(str(pid) for pid in killed))
    return killed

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


# Цель стопа роста по умолчанию (старая 88 убрана: такие конфиги -> 99).
GROWTH_STOP_DEFAULT_TARGET = 99


def _normalize_growth_target(value: object) -> int:
    """Цель стопа роста: 1..100; нет/битое -> 99; убранная 88 -> 99."""
    target = _as_int(value, GROWTH_STOP_DEFAULT_TARGET)
    if target == 88:
        target = GROWTH_STOP_DEFAULT_TARGET
    return max(1, min(100, target))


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

# v9: отдельный вид меню (menu_zoom/menu_follow), аккаунт (account.selected_skin)
# и уведомления (notifications.duration).
CONFIG_VERSION = 9
MAP_MIN_SIZE = 180
MAP_MAX_SIZE = 900
HUD_MIN_WIDTH = 160
HUD_MAX_WIDTH = 520
HUD_DEFAULT_WIDTH = 240
ZOOM_MIN = 1.0
ZOOM_MAX = 20.0
KF_MIN_WIDTH = 220
KF_MAX_WIDTH = 600
KF_DEFAULT_WIDTH = 320
KF_MIN_DURATION = 3.0
KF_MAX_DURATION = 60.0
KF_MIN_MAX = 1
KF_MAX_MAX = 20
KF_SCOPES = ("all", "friends", "me")
KF_STYLES = ("panel", "clean")
KF_MODES = ("time", "count")
COLOR_TARGETS = ("hud", "map_stats", "killfeed")
DEFAULT_COLORS = {
    "hud": "#a855f7",
    "map_stats": "#a855f7",
    "killfeed": "#ff4d5e",
}
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

GENOMA_BASE_ONLINE = "https://genoma-evrima.online"
GENOMA_BASE_LEGACY = "https://www.genoma-evrima.ru"

# Тепловая карта (/api/map/heatmap): TTL ответа ~600 с, но координаты игроков
# меняются быстро, поэтому обновляем чаще — раз в ~45 с. Если сервер прислал
# nextInSec, уважаем его в разумных пределах (30..120 с), чтобы не долбить API.
HEATMAP_REFRESH_SECONDS = 45.0
HEATMAP_RETRY_SECONDS = 30.0
HEATMAP_MIN_REFRESH_SECONDS = 30.0
HEATMAP_MAX_REFRESH_SECONDS = 120.0
# Шкала для оверлея: w = n / 8. Так цвета и легенда «1 / 2 / 4 / 8»
# соответствуют примерно 1, 2, 4 и 8 игрокам в ячейке (8+ — красный).
HEATMAP_MAX_PEOPLE = 8.0
# Короткие тексты для оверлея: без чисел/кодов/деталей сети.
HEATMAP_ERROR_AUTH = "Нужно войти в Steam"
HEATMAP_ERROR_NET = "Сервер не ответил"
HEATMAP_ERROR_UNAVAILABLE = "Тепловая карта недоступна"

# --- аккаунт / чат / уведомления / рынок (v9, task-54) --------------------- #
ACCOUNT_REFRESH_SECONDS = 60.0
ACCOUNT_RETRY_SECONDS = 15.0
ACCOUNT_AUTH_BACKOFF_SECONDS = 20.0
CHAT_POLL_SECONDS = 4.0
CHAT_ROOM_POLL_SECONDS = 3.0
CHAT_TEXT_MAX = 1000
ACCOUNT_ERROR_AUTH = "Нужно войти в Steam"
ACCOUNT_ERROR_NET = "Сервер не ответил"
ACCOUNT_ERROR_COMBAT = "Не удалось загрузить бои"
ACCOUNT_ERROR_CHATS = "Не удалось загрузить чаты"
ACCOUNT_ERROR_ROOM = "Не удалось загрузить сообщения"
CHAT_ERROR_NOT_OPEN = "Чат не открыт"
CHAT_ERROR_EMPTY = "Пустое сообщение"
CHAT_ERROR_NOT_FOUND = "Чат не найден"
# Человекочитаемый статус чата для state.account.chat.str (status — сырой).
CHAT_STATUS_RU = {
    "open": "Переписка открыта",
    "pending": "Ожидает подтверждения",
    "incoming": "Входящий запрос",
    "requested": "Ожидает подтверждения",
    "declined": "Запрос отклонён",
    "rejected": "Запрос отклонён",
    "closed": "Переписка закрыта",
    "blocked": "Заблокировано",
}

NOTIFY_MIN_DURATION = 5
NOTIFY_MAX_DURATION = 120
NOTIFY_DEFAULT_DURATION = 30
NOTIFY_MAX_ITEMS = 8

MARKET_REFRESH_SECONDS = 60.0
MARKET_RETRY_SECONDS = 15.0
MARKET_MIN_FORCE_SECONDS = 3.0
MARKET_BUY_DONE_MESSAGE = "Куплено! Динозавр уже в слотах"
MARKET_ERROR_BUY = "Покупка недоступна"
MARKET_ERROR_NOT_FOUND = "Лот не найден"
MARKET_ERROR_BAD_ID = "Некорректный лот"
MARKET_ERROR_BUY_FAILED = "Не удалось купить"


def _normalize_notify_duration(value: object) -> int:
    """Длительность показа уведомлений: целые секунды 5..120, дефолт 30."""
    if value is None or isinstance(value, bool):
        number = float(NOTIFY_DEFAULT_DURATION)
    else:
        try:
            number = float(value)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            number = float(NOTIFY_DEFAULT_DURATION)
    if not math.isfinite(number):
        number = float(NOTIFY_DEFAULT_DURATION)
    return max(NOTIFY_MIN_DURATION, min(NOTIFY_MAX_DURATION,
                                         int(round(number))))


def _chat_status_text(status: object, incoming: bool = False) -> str:
    """status из API -> строка для показа (chat.str); fallback — сырой статус."""
    key = str(status or "").strip().lower()
    if key in CHAT_STATUS_RU:
        return CHAT_STATUS_RU[key]
    if incoming:
        return "Входящий запрос"
    return key


def _api_error_text(exc: BaseException) -> str:
    """Текст ошибки API: error/message из JSON-тела (verbatim), иначе коротко."""
    if isinstance(exc, urllib.error.HTTPError):
        try:
            raw = exc.read().decode("utf-8", "replace")
        except Exception:
            raw = ""
        try:
            data = json.loads(raw)
        except Exception:
            data = None
        if isinstance(data, dict):
            err = data.get("error") or data.get("message")
            if err:
                return str(err)
        text = raw.strip()
        if text and len(text) <= 160 and "<" not in text:
            return text
        return f"HTTP {int(exc.code)}"
    if isinstance(exc, (TimeoutError, socket.timeout)):
        return ACCOUNT_ERROR_NET
    if isinstance(exc, urllib.error.URLError):
        return ACCOUNT_ERROR_NET
    text = str(exc).strip()
    return text or ACCOUNT_ERROR_NET


def normalize_genoma_base(value: object) -> str:
    """Выбранный сервер Genoma: .online -> зеркало, всё остальное -> основной .ru."""
    text = str(value or "").strip()
    low = text.lower().rstrip("/")
    if low in ("online", "mirror", "зеркало") or "genoma-evrima.online" in low:
        return GENOMA_BASE_ONLINE
    if low.startswith(("http://", "https://")) and \
            "genoma-evrima" not in low:
        # произвольный сервер (локальный тест/прокси) не подменяем доменом
        return text.rstrip("/")
    return GENOMA_BASE_LEGACY


DEFAULTS: dict = {
    "config_version": CONFIG_VERSION,
    "map": "",
    "size": 360,
    "x": None,
    "y": None,
    "corner": "tr",          # br | bl | tr | tl
    "top_inset": 56,         # отступ сверху, чтобы не закрывать Ping/FPS
    "margin": 16,
    "hotkeys": {
        "toggle_visible": "F8",
        "toggle_interactive": "F9",
        "zoom_in": "+",
        "zoom_out": "-",
        "follow": "F1",
        "settings": "VK:45",
        "big_map": "M",
        # принять входящий телепорт (отклонение хоткеем не предусмотрено)
        "accept_teleport": "Y",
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
        "base_url": GENOMA_BASE_LEGACY,
        "interval": 3.0,
    },
    # тепловая карта активности игроков (рисуется только в меню/большой карте)
    "heatmap": {
        "enabled": True,
    },
    "zoom": 1.0,
    "follow": True,
    # отдельный вид большой карты (меню): не копирует вид миникарты
    "menu_zoom": 1.0,
    "menu_follow": True,
    # аккаунт: только сохранённый выбор скина (без apply/3D)
    "account": {"selected_skin": None},
    # уведомления чата: сколько секунд держать на экране (5..120)
    "notifications": {"duration": NOTIFY_DEFAULT_DURATION},
    "ui": {
        "game_only": False,
        "disable_minimap": False,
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
    # килл-фид (кто кого убил) — отдельное окно поверх игры
    "killfeed": {
        "enabled": True,
        "x": None,
        "y": None,
        "width": KF_DEFAULT_WIDTH,
        "style": "panel",        # panel | clean
        "show_dino": True,
        "show_growth": True,
        "hide_suicides": False,  # не показывать убийства себя собой
        "scope": "all",          # all | friends | me
        "mode": "time",          # time — по таймеру; count — только вытеснение
        "duration": 8.0,         # сколько секунд висит одна запись (3..30)
        "max": 5,                # максимум записей в окне (1..20)
    },
    # акцентные цвета панелей (валидируются как #rrggbb)
    "colors": dict(DEFAULT_COLORS),
    "markers": {},           # "gateway.png": {"fx": 0.5, "fy": 0.5, "wx":.., "wy":..}
    # стоп роста (клиентский таргет: Genoma умеет только pause on/off)
    "growth_stop": {"target": GROWTH_STOP_DEFAULT_TARGET, "enabled": False},
}


def _config_version(raw: object) -> int:
    """Версия config.json (0, если поля нет или оно битое)."""
    if not isinstance(raw, dict):
        return 0
    try:
        return int(raw.get("config_version"))
    except (TypeError, ValueError):
        return 0


def _opt_number(value: object) -> Optional[int]:
    """int или None (для x/y, которые могут быть «не заданы»)."""
    try:
        return int(round(float(value)))  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def _opt_float(value: object) -> Optional[float]:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None


def _normalize_color(value: object, default: str) -> str:
    """Цвет панели: #rrggbb (можно без решётки), иначе default."""
    text = str(value or "").strip()
    if text and not text.startswith("#"):
        text = "#" + text
    if COLOR_RE.match(text):
        return text.lower()
    return default


def _migrate_config(raw: dict) -> dict:
    """Привести старый config.json к текущей версии (без потери калибровки)."""
    data = json.loads(json.dumps(DEFAULTS))

    # --- геометрия карты ---
    data["size"] = max(MAP_MIN_SIZE, min(
        MAP_MAX_SIZE, _as_int(raw.get("size"), DEFAULTS["size"])))
    data["x"] = _opt_number(raw.get("x"))
    data["y"] = _opt_number(raw.get("y"))
    data["map"] = str(raw.get("map") or "")
    corner = str(raw.get("corner") or "tr").lower()
    data["corner"] = corner if corner in ("br", "bl", "tr", "tl") else "tr"
    data["top_inset"] = max(0, min(400, _as_int(raw.get("top_inset"), 56)))
    data["margin"] = max(0, min(200, _as_int(raw.get("margin"), 16)))

    # --- бинды (login, калибровка и сетка убраны) ---
    raw_hot = raw.get("hotkeys")
    if not isinstance(raw_hot, dict):
        raw_hot = {}
    hotkeys: dict = {}
    for action, default in DEFAULTS["hotkeys"].items():
        value = raw_hot.get(action, default)
        hotkeys[action] = "" if value is None else str(value)
    # v7: зум по умолчанию переехал с F3/F2 на + и -.
    if hotkeys.get("zoom_in") == "F3":
        hotkeys["zoom_in"] = "+"
    if hotkeys.get("zoom_out") == "F2":
        hotkeys["zoom_out"] = "-"
    data["hotkeys"] = hotkeys

    # --- калибровка (важнее всего не потерять) ---
    calibration: dict = {}
    raw_cal = raw.get("calibration")
    if isinstance(raw_cal, dict):
        for map_name, item in raw_cal.items():
            if not isinstance(item, dict):
                continue
            try:
                calibration[str(map_name)] = {
                    "ax": float(item["ax"]), "bx": float(item["bx"]),
                    "ay": float(item["ay"]), "by": float(item["by"]),
                }
            except (KeyError, TypeError, ValueError):
                continue
    if calibration:
        data["calibration"] = calibration

    # --- live (cookie/сервер/интервал) ---
    raw_live = raw.get("live")
    if not isinstance(raw_live, dict):
        raw_live = {}
    base_url = str(raw_live.get("base_url") or DEFAULTS["live"]["base_url"]).strip()
    if not base_url.startswith(("http://", "https://")):
        base_url = DEFAULTS["live"]["base_url"]
    base_url = normalize_genoma_base(base_url)
    live = {
        "enabled": bool(raw_live.get("enabled", True)),
        "cookie": str(raw_live.get("cookie") or ""),
        "base_url": base_url.rstrip("/"),
        "interval": max(1.0, min(60.0, _as_float(raw_live.get("interval"), 3.0))),
    }
    if str(raw_live.get("ua") or "").strip():
        live["ua"] = str(raw_live["ua"]).strip()
    data["live"] = live

    # --- тепловая карта (v8): включена по умолчанию, выбор сохраняем ---
    raw_heat = raw.get("heatmap")
    if not isinstance(raw_heat, dict):
        raw_heat = {}
    heat_enabled = raw_heat.get("enabled", True)
    data["heatmap"] = {"enabled": True if heat_enabled is None
                       else bool(heat_enabled)}

    # --- стоп роста: цель клиентская, Genoma умеет только pause on/off ---
    raw_growth = raw.get("growth_stop")
    if not isinstance(raw_growth, dict):
        raw_growth = {}
    # 88 — старая цель по умолчанию, она убрана: такие конфиги переезжают
    # на 99. Остальные валидные значения (50/75/100/...) сохраняем.
    growth_target = _normalize_growth_target(raw_growth.get("target"))
    data["growth_stop"] = {
        "target": growth_target,
        "enabled": bool(raw_growth.get("enabled", False)),
    }

    # --- камера ---
    data["zoom"] = max(ZOOM_MIN, min(
        ZOOM_MAX, _as_float(raw.get("zoom"), 1.0)))
    data["follow"] = bool(raw.get("follow", True))

    # --- отдельный вид меню (v9): своя камера, не зависит от миникарты ---
    data["menu_zoom"] = max(ZOOM_MIN, min(
        ZOOM_MAX, _as_float(raw.get("menu_zoom"), 1.0)))
    data["menu_follow"] = bool(raw.get("menu_follow", True))

    # --- аккаунт (v9): выбранный скин только сохраняется, без apply ---
    raw_account = raw.get("account")
    if not isinstance(raw_account, dict):
        raw_account = {}
    selected_skin = raw_account.get("selected_skin")
    if not isinstance(selected_skin, str) or not selected_skin.strip():
        selected_skin = None
    else:
        selected_skin = selected_skin.strip()
    data["account"] = {"selected_skin": selected_skin}

    # --- уведомления (v9): длительность показа 5..120 секунд ---
    raw_notify = raw.get("notifications")
    if not isinstance(raw_notify, dict):
        raw_notify = {}
    data["notifications"] = {
        "duration": _normalize_notify_duration(raw_notify.get("duration")),
    }

    # --- ui (полоса статов под картой) ---
    raw_ui = raw.get("ui")
    if not isinstance(raw_ui, dict):
        raw_ui = {}
    raw_stats = raw_ui.get("stats")
    if not isinstance(raw_stats, dict):
        raw_stats = {}
    ui = json.loads(json.dumps(DEFAULTS["ui"]))
    ui["game_only"] = bool(raw_ui.get("game_only", False))
    ui["disable_minimap"] = bool(raw_ui.get("disable_minimap", False))
    ui["hide_delay"] = round(max(0.0, min(
        5.0, _as_float(raw_ui.get("hide_delay"), 1.5))), 1)
    ui["style"] = "numbers" if str(raw_ui.get("style")) == "numbers" else "bars"
    ui["position"] = "panel" if str(raw_ui.get("position")) == "panel" else "caption"
    ui["show_stats"] = bool(raw_ui.get("show_stats", True))
    for key in ui["stats"]:
        ui["stats"][key] = bool(raw_stats.get(key, ui["stats"][key]))
    data["ui"] = ui

    # --- hud: ширина больше не настраивается в лаунчере, только редактором ---
    raw_hud = raw.get("hud")
    if not isinstance(raw_hud, dict):
        raw_hud = {}
    hud = json.loads(json.dumps(DEFAULTS["hud"]))
    hud["enabled"] = bool(raw_hud.get("enabled", True))
    hud["style"] = "clean" if str(raw_hud.get("style")) == "clean" else "panel"
    hud["x"] = _opt_number(raw_hud.get("x"))
    hud["y"] = _opt_number(raw_hud.get("y"))
    hud["width"] = max(HUD_MIN_WIDTH, min(
        HUD_MAX_WIDTH, _as_int(raw_hud.get("width"), HUD_DEFAULT_WIDTH)))
    raw_hud_stats = raw_hud.get("stats")
    if not isinstance(raw_hud_stats, dict):
        raw_hud_stats = {}
    for key in hud["stats"]:
        hud["stats"][key] = bool(raw_hud_stats.get(key, hud["stats"][key]))
    data["hud"] = hud

    # --- маркеры (ручные метки по картам) ---
    markers: dict = {}
    raw_markers = raw.get("markers")
    if isinstance(raw_markers, dict):
        for map_name, item in raw_markers.items():
            if not isinstance(item, dict):
                continue
            entry: dict = {}
            for key in ("fx", "fy"):
                value = _opt_float(item.get(key))
                if value is not None:
                    entry[key] = round(min(max(value, 0.0), 1.0), 4)
            for key in ("wx", "wy"):
                value = _opt_float(item.get(key))
                if value is not None:
                    entry[key] = round(value, 3)
            if entry:
                markers[str(map_name)] = entry
    data["markers"] = markers

    # --- killfeed (v4): окно килл-фида, геометрия и настройки ---
    raw_kf = raw.get("killfeed")
    if not isinstance(raw_kf, dict):
        raw_kf = {}
    killfeed = json.loads(json.dumps(DEFAULTS["killfeed"]))
    killfeed["enabled"] = bool(raw_kf.get("enabled", True))
    killfeed["x"] = _opt_number(raw_kf.get("x"))
    killfeed["y"] = _opt_number(raw_kf.get("y"))
    killfeed["width"] = max(KF_MIN_WIDTH, min(
        KF_MAX_WIDTH, _as_int(raw_kf.get("width"), KF_DEFAULT_WIDTH)))
    style = str(raw_kf.get("style") or "panel").lower()
    killfeed["style"] = style if style in KF_STYLES else "panel"
    killfeed["show_dino"] = bool(raw_kf.get("show_dino", True))
    killfeed["show_growth"] = bool(raw_kf.get("show_growth", True))
    killfeed["hide_suicides"] = bool(raw_kf.get("hide_suicides", False))
    scope = str(raw_kf.get("scope") or "all").lower()
    killfeed["scope"] = scope if scope in KF_SCOPES else "all"
    mode = str(raw_kf.get("mode") or "time").lower()
    killfeed["mode"] = mode if mode in KF_MODES else "time"
    killfeed["duration"] = round(max(
        KF_MIN_DURATION, min(KF_MAX_DURATION,
                             _as_float(raw_kf.get("duration"), 8.0))), 1)
    killfeed["max"] = max(KF_MIN_MAX, min(
        KF_MAX_MAX, _as_int(raw_kf.get("max"), 5)))
    data["killfeed"] = killfeed

    # --- цвета панелей (v5): hud / map_stats / killfeed ---
    raw_colors = raw.get("colors")
    if not isinstance(raw_colors, dict):
        raw_colors = {}
    colors: dict = {}
    legacy_keys = {
        "hud": ("hud_color",),
        "map_stats": ("map_stats_color", "stats_color"),
        "killfeed": ("killfeed_color",),
    }
    for target, default in DEFAULT_COLORS.items():
        value = raw_colors.get(target)
        if value is None:
            for key in legacy_keys.get(target, ()):
                if str(raw.get(key) or "").strip():
                    value = raw.get(key)
                    break
        colors[target] = _normalize_color(value, default)
    data["colors"] = colors

    data["config_version"] = CONFIG_VERSION
    return data


def _fallback_config(raw: object) -> dict:
    """Минимально безопасный конфиг, если миграция упала: сохраняем калибровку."""
    data = json.loads(json.dumps(DEFAULTS))
    try:
        if isinstance(raw, dict):
            calibration = {}
            for map_name, item in (raw.get("calibration") or {}).items():
                if isinstance(item, dict):
                    try:
                        calibration[str(map_name)] = {
                            key: float(item[key])
                            for key in ("ax", "bx", "ay", "by")}
                    except (KeyError, TypeError, ValueError):
                        continue
            if calibration:
                data["calibration"] = calibration
            if str(raw.get("map") or ""):
                data["map"] = str(raw["map"])
            heat = raw.get("heatmap")
            if isinstance(heat, dict):
                enabled = heat.get("enabled", True)
                data["heatmap"]["enabled"] = True if enabled is None \
                    else bool(enabled)
            live = raw.get("live")
            if isinstance(live, dict):
                if str(live.get("cookie") or ""):
                    data["live"]["cookie"] = str(live["cookie"])
                base_url = str(live.get("base_url") or "")
                if base_url.startswith(("http://", "https://")):
                    data["live"]["base_url"] = normalize_genoma_base(base_url)
            # v9: отдельный вид меню, выбранный скин и длительность уведомлений
            if raw.get("menu_zoom") is not None:
                data["menu_zoom"] = max(ZOOM_MIN, min(
                    ZOOM_MAX, _as_float(raw.get("menu_zoom"), 1.0)))
            if raw.get("menu_follow") is not None:
                data["menu_follow"] = bool(raw.get("menu_follow"))
            account = raw.get("account")
            if isinstance(account, dict):
                selected = account.get("selected_skin")
                if isinstance(selected, str) and selected.strip():
                    data["account"]["selected_skin"] = selected.strip()
            notify = raw.get("notifications")
            if isinstance(notify, dict) and notify.get("duration") is not None:
                data["notifications"]["duration"] = _normalize_notify_duration(
                    notify.get("duration"))
    except Exception:
        pass
    data["config_version"] = CONFIG_VERSION
    return data


class Config:
    """config.json с версией и миграцией (до первого рендера/состояния)."""

    def __init__(self, path: str) -> None:
        self.path = path
        self.data = json.loads(json.dumps(DEFAULTS))
        self.backup_path: Optional[str] = None
        self.migrated_from: Optional[int] = None
        self.version_mismatch = False

        missing = False
        raw: object = None
        try:
            with open(path, "r", encoding="utf-8-sig") as fh:
                raw = json.load(fh)
        except FileNotFoundError:
            missing = True
        except Exception as exc:
            sys.stderr.write(
                f"config.json не прочитан ({exc}), бэкап и значения по умолчанию\n")
            raw = None

        if missing:
            self.save()
            return
        if not isinstance(raw, dict):
            self.backup_path = self._backup("broken")
            self.data = _fallback_config(None)
            self.save()
            return

        version = _config_version(raw)
        if version > CONFIG_VERSION:
            # Конфиг новее приложения: не теряем калибровку, но чистим неизвестное.
            self.version_mismatch = True
            self.backup_path = self._backup(f"newer-{version}")
            sys.stderr.write(
                f"config.json версии {version} новее приложения "
                f"({CONFIG_VERSION}); бэкап: {self.backup_path}\n")
            self.data = _migrate_config(raw)
            self.save()
            return
        try:
            migrated = _migrate_config(raw)
        except Exception as exc:
            self.backup_path = self._backup(f"migrate-fail-v{version}")
            sys.stderr.write(
                f"миграция config.json (v{version}) не удалась ({exc}); "
                f"бэкап: {self.backup_path}\n")
            self.data = _fallback_config(raw)
            self.migrated_from = version
            self.save()
            return
        self.data = migrated
        if version != CONFIG_VERSION:
            self.migrated_from = version
        # сохраняем, если версия старая/отсутствует или из конфига вычищены
        # устаревшие ключи (alpha, auto_cookie, launcher_gl, hud.positions...)
        if version != CONFIG_VERSION or migrated != raw:
            self.save()

    def _backup(self, tag: str = "") -> str:
        """config.json.bak.<timestamp>[-tag] рядом с конфигом."""
        stamp = time.strftime("%Y%m%d-%H%M%S")
        base = f"{self.path}.bak.{stamp}"
        if tag:
            base += f"-{tag}"
        candidate = base
        index = 2
        while os.path.exists(candidate):
            candidate = f"{base}-{index}"
            index += 1
        try:
            shutil.copy2(self.path, candidate)
        except Exception:
            try:
                with open(self.path, "rb") as src, open(candidate, "wb") as dst:
                    dst.write(src.read())
            except Exception:
                return ""
        sys.stderr.write(f"config.json сохранён в бэкап: {candidate}\n")
        return candidate

    def save(self) -> None:
        try:
            self.data["config_version"] = CONFIG_VERSION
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
# 2x2-панель статов ПОД картой: высота в CSS-пикселях, замерена на реальном
# рендерере Electron (2 колонки, не масштабируется с size окна карты).
# rows = ceil(stats/2): 1 ряд -> 45 px, 2 ряда -> 71 px.
PANEL_HEIGHTS = {1: 45, 2: 71}
APP_VERSION = "2.23.20-beta.1"
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
)

DINO_RU = {
    "Tyrannosaurus": "Тираннозавр",
    "Carnotaurus": "Карнотавр",
    "Ceratosaurus": "Цератозавр",
    "Allosaurus": "Аллозавр",
    "Omniraptor": "Омнираптор",
    "Troodon": "Троодон",
    "Dilophosaurus": "Дилофозавр",
    "Herrerasaurus": "Геррерозавр",   # правка task-27 (было «Эрреразавр»)
    "Pteranodon": "Птеранодон",
    "Quetzalcoatlus": "Кетцалькоатль",
    "Deinosuchus": "Дейнозух",
    "Baryonyx": "Барионикс",
    "Austroraptor": "Австрораптор",
    "Oviraptor": "Овираптор",
    "Triceratops": "Трицератопс",
    "Stegosaurus": "Стегозавр",
    "Diabloceratops": "Диаблоцератопс",
    "Maiasaura": "Майазавр",
    "Tenontosaurus": "Тенонтозавр",
    "Pachycephalosaurus": "Пахицефалозавр",
    "Hypsilophodon": "Гипсилофодон",
    "Dryosaurus": "Дриозавр",
    "Camarasaurus": "Камаразавр",
    "Kentrosaurus": "Кентрозавр",
    "Avaceratops": "Авацератопс",
    "Parasaurolophus": "Паразауролоф",
    "Gallimimus": "Галлимим",
    "Beipiaosaurus": "Бэйпяозавр",
    # виды, которых нет в DINO_RU сайта, но встречаются у ботов/старых карт
    "Psittacosaurus": "Пситтакозавр",
    "Compsognathus": "Компсогнат",
    "Ankylosaurus": "Анкилозавр",
}

# Genoma map-2026.js: DINO_TYPE (carn/herb/omni)
DINO_TYPE = {
    "Tyrannosaurus": "carn",
    "Carnotaurus": "carn",
    "Ceratosaurus": "carn",
    "Allosaurus": "carn",
    "Omniraptor": "carn",
    "Troodon": "carn",
    "Dilophosaurus": "carn",
    "Herrerasaurus": "carn",
    "Pteranodon": "carn",
    "Quetzalcoatlus": "carn",
    "Deinosuchus": "carn",
    "Baryonyx": "carn",
    "Austroraptor": "carn",
    "Triceratops": "herb",
    "Stegosaurus": "herb",
    "Diabloceratops": "herb",
    "Maiasaura": "herb",
    "Tenontosaurus": "herb",
    "Pachycephalosaurus": "herb",
    "Hypsilophodon": "herb",
    "Dryosaurus": "herb",
    "Camarasaurus": "herb",
    "Kentrosaurus": "herb",
    "Avaceratops": "herb",
    "Parasaurolophus": "herb",
    "Gallimimus": "omni",
    "Beipiaosaurus": "omni",
    "Oviraptor": "omni",
    # не из сайта, но логично для ботов
    "Psittacosaurus": "herb",
    "Compsognathus": "carn",
    "Ankylosaurus": "herb",
}


def _dino_species(dino_class: object) -> str:
    """BP_Allosaurus_C / Allosaurus_Coastal -> Allosaurus."""
    name = str(dino_class or "").strip()
    if name.startswith("BP_") and name.endswith("_C"):
        name = name[3:-2]
    name = name.replace("_Coastal", "")
    return name


def _dino_ru(dino_class: object) -> str:
    name = _dino_species(dino_class)
    return DINO_RU.get(name, name or "—")


def _dino_kind(dino_class: object) -> str:
    """carn | herb | omni ("" если вид неизвестен)."""
    return DINO_TYPE.get(_dino_species(dino_class), "")


# --------------------------------------------------------------------------- #
# Бэкенд
# --------------------------------------------------------------------------- #

class MinimapBackend:
    """Headless-ядро: файлы состояния + API + горячие клавиши."""

    MAX_ZOOM = ZOOM_MAX
    ZOOM_STEP = 1.3
    # Задержки попыток забрать фокус окну меню (сек; суммарно ~5 с).
    # Electron может создавать/показывать окно заметно позже открытия меню,
    # особенно при game_only и без запущенного процесса игры.
    BIG_MAP_FOCUS_DELAYS = (
        0.06, 0.10, 0.15, 0.22, 0.30, 0.40, 0.55, 0.65, 0.75, 0.85, 0.95,
    )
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

        self.size = max(MAP_MIN_SIZE, min(
            MAP_MAX_SIZE, _as_int(self.cfg.data.get("size"), 360)))
        self.maps: List[str] = self._scan_maps()
        self.map_name = self._initial_map()
        self._img: Optional[Image.Image] = None
        self._load_image()

        self.zoom = max(1.0, min(self.MAX_ZOOM,
                                 _as_float(self.cfg.data.get("zoom"), 1.0) or 1.0))
        self.pan: Optional[Tuple[float, float]] = None
        self.follow = bool(self.cfg.data.get("follow", True))
        # Отдельный вид меню (большой карты): своя камера, не копирует миникарту.
        self.menu_zoom = max(1.0, min(
            self.MAX_ZOOM,
            _as_float(self.cfg.data.get("menu_zoom"), 1.0) or 1.0))
        self.menu_pan: Optional[Tuple[float, float]] = None
        self.menu_follow = bool(self.cfg.data.get("menu_follow", self.follow))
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
        self._editor_open = False
        self._launcher_before_editor = False
        self._hide_at: Optional[float] = None
        self._game_was_fg = False      # game foreground on previous visibility check
        self._game_check_at = 0.0
        self._big_saved: Optional[Tuple[int, int, int]] = None
        self._big_prev_hwnd = 0          # foreground до открытия меню
        self._big_opened_at = 0.0        # время открытия меню (grace для game_only)
        self._big_guard_at = 0.0         # последняя проверка game_only-фокуса
        self._big_mode = False
        self._big_pos: Optional[Tuple[int, int]] = None
        self._focus_worker_running = False
        self._focus_restore_gen = 0      # отменяет старые попытки вернуть фокус
        self._geom_lock_until = 0.0
        self._quitting = False
        # геометрию материализуем после полей big-map (их использует _map_pos)
        self._ensure_geometry()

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
        self._account_verified: Optional[bool] = None
        self._live_stop = threading.Event()
        self._live_gen = 0
        self._live_thread_running = False
        self._vitals_thread_running = False
        self._vitals_ok_at = 0.0        # monotonic последних валидных виталиев
        self._live_service_at = 0.0

        # тепловая карта: фоновый fetch /api/map/heatmap (поток по требованию)
        # RLock: воркер держит его во время render(), а _heatmap_state()
        # перечитывает состояние в том же потоке (реентерабельно).
        self._heat_lock = threading.RLock()
        self._heat_cells: List[List[float]] = []
        self._heat_available = False
        self._heat_loading = False
        self._heat_error = ""
        self._heat_at = 0.0             # monotonic последнего завершённого запроса
        self._heat_next_at = 0.0        # monotonic, когда можно опрашивать снова
        self._heat_fetch_gen = 0
        self._heat_logged_error: Optional[str] = None
        self._heat_service_at = 0.0

        # killfeed: пул сырых убийств (новые сверху) + кэш скоупа
        self._kf_lock = threading.Lock()
        self._kills: List[dict] = []
        self._kf_last_id = 0
        self._kf_error: Optional[str] = None
        self._kf_self_id = ""
        self._kf_friend_ids: set = set()
        self._kf_self_at = 0.0
        self._kf_friends_at = 0.0
        self._kf_thread_running = False
        self._kf_check_at = 0.0

        # союзник, выбранный на большой карте (runtime, не config)
        self._selected: Optional[dict] = None
        self._selected_lock = threading.Lock()
        self._selected_profile_gen = 0
        self._teleport_at = 0.0

        # сохранение дино (парковка через API Genoma)
        self._park_lock = threading.Lock()
        self._park = {
            "state": "idle", "seconds": 0, "message": "",
            "dinoClass": "", "grow": None,
        }
        self._park_cancel = threading.Event()
        self._park_gen = 0
        self._park_last_end = 0.0

        # сохранённые (запаркованные) дино для меню «Паркинг»
        self._parked_mode = False
        self._parked_lock = threading.Lock()
        self._parked_items: List[dict] = []
        self._parked_loading = False
        self._parked_loading_visible = False
        self._parked_logged = False
        self._parked_error = ""
        self._parked_available = False
        self._parked_action = {"state": "idle", "message": ""}
        self._parked_at = 0.0
        self._parked_fetch_gen = 0
        self._parked_fetch_running = False
        self._parked_load_running = False
        self._parked_service_at = 0.0

        # стоп роста (клиентский таргет 99% по умолчанию)
        self._growth_lock = threading.Lock()
        self._growth_paused = False
        # ручная пауза «Стоп роста»: авто-возобновление при current < target
        # её не снимает; сбрасывается только resume/подтверждением плана
        self._growth_manual_pause = False
        self._growth_pending = False
        self._growth_action = {"state": "idle", "message": ""}
        self._growth_retry_at = 0.0
        self._growth_service_at = 0.0

        # входящие запросы на телепорт от союзников
        self._teleport_req_lock = threading.Lock()
        self._teleport_request: Optional[dict] = None
        self._teleport_action = {"state": "idle", "message": ""}
        self._teleport_poll_at = 0.0
        self._teleport_poll_running = False
        self._teleport_respond_running = False
        self._teleport_service_at = 0.0

        # IPC/команды от Electron
        self._ipc_queue: "queue.Queue" = queue.Queue()
        self._ipc_sock = None
        self._ipc_port: Optional[int] = None

        # Electron-хост
        self._host_proc = None
        self._host_pid = 0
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
        self._geom_applied_at = 0.0

        self._prev: Dict[int, bool] = {}
        # Пользователь печатает в input/textarea меню: глобальные хоткеи
        # подавляются (команда set_typing); сбрасывается при закрытии меню.
        self._ui_typing = False
        self._launcher_state_at = 0.0
        self._preview_at = 0.0
        # F9 view mode: drag/wheel даёт до ~60 событий/с — config пишем лениво
        self._view_dirty = False
        self._view_saved_at = 0.0

        # ---- аккаунт / бои / скины / чат / уведомления (task-54) ---------- #
        # _account_lock защищает account/chat/chats; вложенный порядок:
        # _account_lock -> _notif_lock (обратного порядка нет).
        self._account_lock = threading.RLock()
        self._account_profile: Optional[dict] = None
        self._account_combat: dict = self._empty_combat()
        self._account_skins: List[dict] = []
        self._account_error = ""
        self._account_loading = False
        self._account_logged_error: Optional[str] = None
        raw_account = self.cfg.data.get("account")
        selected = raw_account.get("selected_skin") \
            if isinstance(raw_account, dict) else None
        self._selected_skin: Optional[str] = str(selected).strip() \
            if isinstance(selected, str) and selected.strip() else None
        self._chats_items: List[dict] = []
        self._chats_loading = False
        self._chats_error = ""
        self._chat: dict = self._new_chat_state()
        self._chat_seen_ids: set = set()
        self._chat_gen = 0
        self._chat_deciding = False
        self._chat_error_kind = ""
        self._chat_loaded = False      # первичная история комнаты получена
        self._account_fetch_seq = 0
        self._account_running_seq = 0
        self._chats_fetch_seq = 0
        self._chats_running_seq = 0
        self._room_fetch_seq = 0
        self._room_running_seq = 0
        self._acct_account_next = 0.0
        self._acct_chats_next = 0.0
        self._acct_room_next = 0.0
        self._chat_io_lock = threading.Lock()       # GET/POST комнаты
        self._chats_io_lock = threading.Lock()      # GET списка чатов
        self._account_service_at = 0.0
        self._chats_last_error_logged: Optional[str] = None

        self._notif_lock = threading.RLock()
        self._notif_items: List[dict] = []
        self._notif_ids: set = set()
        self._notif_keys: set = set()   # канонические chat-<id>-<at> (list+room)
        self._chat_seen_fp: Optional[dict] = None  # None = baseline не снят

        # ---- рынок: отдельный файл market_state.json --------------------- #
        self._market_path = os.path.join(base_dir, "market_state.json")
        self._market_lock = threading.RLock()
        self._market = self._default_market_state(loading=True)
        self._market_gen = 0
        self._market_req_seq = 0
        self._market_applied_seq = 0
        self._market_next_at = 0.0
        self._market_last_start = 0.0
        self._market_inflight = False   # воркер fetch реально запущен
        self._market_worker_seq = 0
        self._market_service_at = 0.0
        self._market_logged_error: Optional[str] = None
        try:
            self._write_market_state()
        except Exception as exc:
            self._dbg(f"market: initial write failed: {exc}")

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
        ui.setdefault("disable_minimap", False)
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
        hud.setdefault("width", HUD_DEFAULT_WIDTH)
        hud.setdefault("style", "panel")
        if hud.get("style") not in ("panel", "clean"):
            hud["style"] = "panel"
        hud.setdefault("x", None)
        hud.setdefault("y", None)
        # ширина HUD — только геометрия (редактор/overlay_geom), без слайдера
        hud["width"] = max(HUD_MIN_WIDTH, min(
            HUD_MAX_WIDTH, _as_int(hud.get("width"), HUD_DEFAULT_WIDTH)))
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
        """Высота панели статов под картой (2x2), как у Electron (CSS px)."""
        if not self.ui.get("show_stats", True):
            return 0
        if self.ui.get("position") != "panel":
            return 0
        count = len(self._selected_stats())
        if not count:
            return 0
        rows = (count + 1) // 2
        return PANEL_HEIGHTS.get(rows, 18 + int(round(26.5 * rows)))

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

    def _map_status_text(self) -> str:
        if self.ui.get("disable_minimap") and not self._map_visible:
            return "Миникарта отключена"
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

    # цвета превью = фон карточки/плашки лаунчера и оверлея
    PREVIEW_BG = (11, 10, 18)
    PREVIEW_STRIP_BG = (13, 10, 24)
    PREVIEW_STRIP_LINE = (58, 42, 85)
    PREVIEW_PANEL_BG = (23, 18, 34)
    PREVIEW_PANEL_LINE = (88, 64, 126)
    PREVIEW_BAR_BG = (44, 34, 57)
    PREVIEW_TEXT = (215, 226, 238)
    PREVIEW_TEXT_DIM = (150, 138, 178)

    def _preview_stats_height(self) -> int:
        """Высота области статов превью в единицах карты (до масштаба)."""
        if not self.ui.get("show_stats", True):
            return 0
        stats = self._selected_stats()
        if not stats:
            return 0
        if self.ui.get("position") == "panel":
            return self._panel_height()    # 2x2-панель под картой (71 px/4 стата)
        return CAPTION_H                   # полоса caption под картой

    def _preview_value_text(self, key: str) -> str:
        value = self._stat_value(key)
        return "—" if value is None else f"{int(round(value * 100))}%"

    def _preview_image(self, width: int = 340) -> Optional["Image.Image"]:
        """Превью для лаунчера: карта в текущем view + статы снизу.

        Без чёрных полос: высота картинки ровно «карта + статы», фон везде
        цвета карточки (#0b0a12), никаких пустых полей и рамок.
        """
        if self._img is None:
            return None
        out_w = max(160, int(width))
        k = 1.0
        stats = self._selected_stats()
        stats_h = (max(0, int(self._preview_stats_height()))
                   if stats else 0)
        side = out_w
        image = Image.new("RGB", (out_w, side + stats_h), self.PREVIEW_BG)

        # Предпросмотр не зависит от текущего зума/панорамы миникарты:
        # всегда полная карта, отдельное отображение.
        left, top, z = 0.0, 0.0, 1.0
        iw, ih = self._img.size
        image.paste(self._img.resize((side, side), Image.LANCZOS)
                    .convert("RGB"), (0, 0))
        draw = ImageDraw.Draw(image)

        def to_px(frac: Tuple[float, float]) -> Tuple[float, float]:
            return ((frac[0] - left) / z * side,
                    (frac[1] - top) / z * side)

        icon_scale = self._icon_scale()
        # в режиме паркинга союзники скрыты (остаётся только self-маркер)
        for item in self.friends:
            frac = item.get("frac")
            if not frac:
                continue
            x, y = to_px(frac)
            r = max(2.0, 3.2 * k * icon_scale)
            if -10 <= x <= side + 10 and -10 <= y <= side + 10:
                draw.ellipse([x - r, y - r, x + r, y + r],
                             fill="#8ef07a", outline="#07120a")
        pos = self.self_frac or self._marker()
        if pos:
            x, y = to_px(pos)
            r = max(3.5, 5.5 * k * icon_scale)
            if -10 <= x <= side + 10 and -10 <= y <= side + 10:
                draw.ellipse([x - r, y - r, x + r, y + r],
                             fill="#00e5ff", outline="#ffffff")

        if stats_h > 0 and stats:
            if self.ui.get("position") == "panel":
                self._draw_preview_panel(draw, out_w, side, stats_h, stats, k)
            else:
                self._draw_preview_caption(draw, out_w, side, stats_h, stats, k)
        return image

    def _draw_preview_caption(self, draw, w: int, top: int, h: int,
                              stats: List[Tuple[str, str, str]], k: float) -> None:
        """Caption-полоса под картой: точка у начала, подпись, %, бар."""
        draw.rectangle([0, top, w - 1, top + h - 1], fill=self.PREVIEW_STRIP_BG)
        draw.line([(0, top), (w - 1, top)], fill=self.PREVIEW_STRIP_LINE,
                  width=1)
        font = self._pil_font(max(6, int(round(9 * k))))
        pad = max(3, int(round(5 * k)))
        item_w = (w - 2 * pad) / max(1, len(stats))
        bar_h = max(2, int(round(3 * k)))
        bar_r = max(1, bar_h // 2)
        dot_r = max(2, int(round(3.5 * k)))
        numbers = str(self.ui.get("style", "bars")) == "numbers"
        for index, (key, short, color) in enumerate(stats):
            x0 = pad + index * item_w
            x1 = x0 + item_w - pad
            cy = top + max(3, int(round(6 * k))) + dot_r
            draw.ellipse([x0, cy - dot_r, x0 + 2 * dot_r, cy + dot_r],
                         fill=color)
            draw.text((x0 + 2 * dot_r + max(2, int(round(3 * k))), cy), short,
                      font=font, fill=self.PREVIEW_TEXT_DIM, anchor="lm")
            draw.text((x1, cy), self._preview_value_text(key), font=font,
                      fill=self.PREVIEW_TEXT, anchor="rm")
            if numbers:
                continue
            by = top + h - bar_h - max(1, int(round(2 * k)))
            draw.rounded_rectangle([x0, by, x1, by + bar_h],
                                   radius=bar_r, fill=self.PREVIEW_BAR_BG)
            value = self._stat_value(key)
            if value:
                filled = max(float(bar_h), (x1 - x0) * value)
                draw.rounded_rectangle([x0, by, x0 + filled, by + bar_h],
                                       radius=bar_r, fill=color)

    def _draw_preview_panel(self, draw, w: int, top: int, h: int,
                            stats: List[Tuple[str, str, str]], k: float) -> None:
        """Панель 2x2 под картой: точка, подпись, %, скруглённый бар."""
        # панель занимает всю область статов (без пустых полей снизу/по бокам)
        radius = max(6, int(round(10 * k)))
        draw.rounded_rectangle([0, top, w - 1, top + h - 1], radius=radius,
                               fill=self.PREVIEW_PANEL_BG,
                               outline=self.PREVIEW_PANEL_LINE)
        draw.line([(0, top), (w - 1, top)], fill=self.PREVIEW_PANEL_LINE,
                  width=1)
        inner_x = max(6, int(round(10 * k)))
        inner_y = max(5, int(round(9 * k)))
        gap = max(4, int(round(7 * k)))
        ix0 = inner_x
        iy0 = top + inner_y
        ix1 = w - inner_x
        iy1 = top + h - inner_y
        cols = 2
        rows = max(1, (len(stats) + cols - 1) // cols)
        cell_w = (ix1 - ix0 - gap * (cols - 1)) / cols
        cell_h = (iy1 - iy0 - gap * (rows - 1)) / max(1, rows)
        font = self._pil_font(max(6, int(round(8.5 * k))))
        bar_h = max(2, int(round(4 * k)))
        bar_r = max(1, bar_h // 2)
        dot_r = max(2, int(round(3.5 * k)))
        numbers = str(self.ui.get("style", "bars")) == "numbers"
        for index, (key, short, color) in enumerate(stats):
            col = index % cols
            row = index // cols
            x0 = ix0 + col * (cell_w + gap)
            x1 = x0 + cell_w
            y0 = iy0 + row * (cell_h + gap)
            cy = y0 + dot_r
            draw.ellipse([x0, cy - dot_r, x0 + 2 * dot_r, cy + dot_r],
                         fill=color)
            draw.text((x0 + 2 * dot_r + gap // 2, cy), short, font=font,
                      fill=self.PREVIEW_TEXT_DIM, anchor="lm")
            draw.text((x1, cy), self._preview_value_text(key), font=font,
                      fill=self.PREVIEW_TEXT, anchor="rm")
            if numbers:
                continue
            by = y0 + cell_h - bar_h
            draw.rounded_rectangle([x0, by, x1, by + bar_h],
                                   radius=bar_r, fill=self.PREVIEW_BAR_BG)
            value = self._stat_value(key)
            if value:
                filled = max(float(bar_h), (x1 - x0) * value)
                draw.rounded_rectangle([x0, by, x0 + filled, by + bar_h],
                                       radius=bar_r, fill=color)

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

    def _target_menu(self, menu: Optional[bool] = None) -> bool:
        """Цель действий с видом: явный menu, иначе текущий режим меню."""
        if menu is None:
            return bool(getattr(self, "_big_mode", False))
        return bool(menu)

    def _view(self, menu: Optional[bool] = None) -> Tuple[float, float, float]:
        """Видимая область карты в долях: (left, top, zoom).

        menu=False (и menu=None по умолчанию) — вид миникарты (zoom/pan/follow);
        menu=True — отдельный вид меню (menu_zoom/menu_pan/menu_follow).
        self_frac используется для слежения в обоих видах.
        """
        if menu:
            zoom = getattr(self, "menu_zoom", 1.0)
            pan = getattr(self, "menu_pan", None)
            follow = bool(getattr(self, "menu_follow", True))
        else:
            zoom = self.zoom
            pan = self.pan
            follow = bool(self.follow)
        z = max(1.0, min(self.MAX_ZOOM, float(zoom)))
        if z <= 1.0:
            return 0.0, 0.0, 1.0
        span = 1.0 / z
        if pan is not None:
            left, top = pan
        elif self.self_frac and follow:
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
        if getattr(self, "_big_mode", False) and self._big_pos is not None:
            return self._big_pos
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
        width = max(HUD_MIN_WIDTH, min(
            HUD_MAX_WIDTH, _as_int(hud.get("width"), HUD_DEFAULT_WIDTH)))
        height = self._hud_height()
        x, y = hud.get("x"), hud.get("y")
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            left, top, right, bottom = work_area()
            x = left + 24
            y = bottom - height - 150
        return self._clamp_hud(_as_int(x, 0), _as_int(y, 0), width, height)

    def _killfeed_cfg(self) -> dict:
        """Настройки килл-фида с клампами (config v4)."""
        kf = self.cfg.data.get("killfeed")
        if not isinstance(kf, dict):
            kf = {}
            self.cfg.data["killfeed"] = kf
        kf.setdefault("enabled", True)
        kf["width"] = max(KF_MIN_WIDTH, min(
            KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH)))
        style = str(kf.get("style") or "panel").lower()
        kf["style"] = style if style in KF_STYLES else "panel"
        kf["show_dino"] = bool(kf.get("show_dino", True))
        kf["show_growth"] = bool(kf.get("show_growth", True))
        kf["hide_suicides"] = bool(kf.get("hide_suicides", False))
        scope = str(kf.get("scope") or "all").lower()
        kf["scope"] = scope if scope in KF_SCOPES else "all"
        mode = str(kf.get("mode") or "time").lower()
        kf["mode"] = mode if mode in KF_MODES else "time"
        kf["duration"] = round(max(
            KF_MIN_DURATION, min(KF_MAX_DURATION,
                                 _as_float(kf.get("duration"), 8.0))), 1)
        kf["max"] = max(KF_MIN_MAX, min(
            KF_MAX_MAX, _as_int(kf.get("max"), 5)))
        return kf

    def _killfeed_height(self, rows: Optional[int] = None) -> int:
        """Оценка высоты окна килл-фида (Electron меряет точно)."""
        kf = self._killfeed_cfg()
        count = max(1, min(int(kf.get("max", 5) or 5), KF_MAX_MAX))
        if rows is not None:
            count = max(1, min(int(rows), KF_MAX_MAX))
        if str(kf.get("style", "panel")) == "clean":
            return 8 + count * 24
        return 20 + count * 30

    def _clamp_killfeed(self, x: int, y: int, width: int,
                        height: Optional[int] = None) -> Tuple[int, int]:
        h = self._killfeed_height() if height is None else int(height)
        vx, vy, vw, vh = virtual_screen()
        nx = min(max(int(x), vx), max(vx, int(vx + vw - width)))
        ny = min(max(int(y), vy), max(vy, int(vy + vh - h)))
        return nx, ny

    def _killfeed_pos(self) -> Tuple[int, int]:
        kf = self._killfeed_cfg()
        width = max(KF_MIN_WIDTH, min(
            KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH)))
        height = self._killfeed_height()
        x, y = kf.get("x"), kf.get("y")
        if not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
            left, top, right, bottom = work_area()
            # по умолчанию — под картой в правой колонке; координаты
            # считаются от рабочей области, поэтому 2K/4K работают сразу
            map_x, map_y = self._map_pos()
            x = map_x + self.size - width
            y = map_y + self._win_height() + 8
        return self._clamp_killfeed(_as_int(x, 0), _as_int(y, 0), width, height)

    def _colors_cfg(self) -> dict:
        """Акцентные цвета панелей: hud / map_stats / killfeed (#rrggbb)."""
        colors = self.cfg.data.get("colors")
        if not isinstance(colors, dict):
            colors = {}
            self.cfg.data["colors"] = colors
        out: dict = {}
        for target, default in DEFAULT_COLORS.items():
            value = _normalize_color(colors.get(target), default)
            colors[target] = value
            out[target] = value
        return out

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
            hud["width"] = max(HUD_MIN_WIDTH, min(
                HUD_MAX_WIDTH, _as_int(hud.get("width"), HUD_DEFAULT_WIDTH)))
            kf = self._killfeed_cfg()
            kx, ky = self._killfeed_pos()
            kf["x"] = int(kx)
            kf["y"] = int(ky)
            kf["width"] = max(KF_MIN_WIDTH, min(
                KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH)))
        except Exception:
            pass

    def _ensure_geometry(self) -> None:
        """Явная геометрия в config: карта x/y/size, HUD x/y/width."""
        try:
            changed = False
            x, y = self._map_pos()
            if self.cfg.data.get("x") != x or self.cfg.data.get("y") != y:
                self.cfg.data["x"] = int(x)
                self.cfg.data["y"] = int(y)
                changed = True
            size = max(MAP_MIN_SIZE, min(
                MAP_MAX_SIZE, _as_int(self.cfg.data.get("size"), self.size)))
            if size != self.size:
                self.size = size
                changed = True
            if self.cfg.data.get("size") != self.size:
                self.cfg.data["size"] = int(self.size)
                changed = True
            hud = self._hud_cfg()
            hx, hy = self._hud_pos()
            if hud.get("x") != hx or hud.get("y") != hy:
                hud["x"] = int(hx)
                hud["y"] = int(hy)
                changed = True
            kf = self._killfeed_cfg()
            kx, ky = self._killfeed_pos()
            if kf.get("x") != kx or kf.get("y") != ky:
                kf["x"] = int(kx)
                kf["y"] = int(ky)
                changed = True
            if changed:
                self.cfg.save()
                self._dbg("geometry initialized")
        except Exception as exc:
            self._dbg(f"ensure geometry: {exc}")

    def _apply_geom(self, data: object) -> None:
        """Применить drag/resize от Electron/редактора (overlay_geom.json).

        Значения из редактора — истина: кладём их в config как есть (только
        границы экрана), чтобы state отзеркаливал ровно то, что Electron
        поставил окнам: без snap-back и осцилляции.
        """
        if not isinstance(data, dict):
            return
        changed = False
        map_part = data.get("map")
        if self._big_mode or time.time() < self._geom_lock_until:
            # большую карту двигает/ресайзит только режим M; нормальную
            # геометрию из неё не сохраняем
            map_part = None
        if isinstance(map_part, dict):
            x, y = self._map_pos()
            side = max(MAP_MIN_SIZE, min(
                MAP_MAX_SIZE, _as_int(map_part.get("size"), self.size)))
            nx = _as_int(map_part.get("x"), x)
            ny = _as_int(map_part.get("y"), y)
            # Electron до первого setBounds может писать (0,0) — не позиция
            if (nx, ny) == (0, 0) and (x, y) != (0, 0):
                pass
            else:
                nx, ny = self._clamp_map(nx, ny, side)
                if (nx, ny, side) != (x, y, self.size):
                    self.size = side
                    self.cfg.data["x"] = nx
                    self.cfg.data["y"] = ny
                    self.cfg.data["size"] = side
                    changed = True
        hud_part = data.get("hud")
        if isinstance(hud_part, dict):
            hud = self._hud_cfg()
            hx, hy = self._hud_pos()
            width = max(HUD_MIN_WIDTH, min(
                HUD_MAX_WIDTH, _as_int(hud_part.get("width"),
                                       _as_int(hud.get("width"),
                                               HUD_DEFAULT_WIDTH))))
            nx = _as_int(hud_part.get("x"), hx)
            ny = _as_int(hud_part.get("y"), hy)
            if (nx, ny) == (0, 0) and (hx, hy) != (0, 0):
                pass
            else:
                nx, ny = self._clamp_hud(nx, ny, width)
                if (nx, ny, width) != (hx, hy, _as_int(
                        hud.get("width"), HUD_DEFAULT_WIDTH)):
                    hud["x"] = nx
                    hud["y"] = ny
                    hud["width"] = width
                    changed = True
        killfeed_part = data.get("killfeed")
        if isinstance(killfeed_part, dict):
            kf = self._killfeed_cfg()
            kx, ky = self._killfeed_pos()
            width = max(KF_MIN_WIDTH, min(
                KF_MAX_WIDTH, _as_int(killfeed_part.get("width"),
                                      _as_int(kf.get("width"),
                                              KF_DEFAULT_WIDTH))))
            nx = _as_int(killfeed_part.get("x"), kx)
            ny = _as_int(killfeed_part.get("y"), ky)
            if (nx, ny) == (0, 0) and (kx, ky) != (0, 0):
                # позицию до первого setBounds не трогаем, ширину — принимаем
                if width != _as_int(kf.get("width"), KF_DEFAULT_WIDTH):
                    kf["width"] = width
                    changed = True
            else:
                nx, ny = self._clamp_killfeed(nx, ny, width)
                if (nx, ny, width) != (kx, ky, _as_int(
                        kf.get("width"), KF_DEFAULT_WIDTH)):
                    kf["x"] = nx
                    kf["y"] = ny
                    kf["width"] = width
                    changed = True
        self._geom_applied_at = time.time()
        if not changed:
            return
        self._dbg("geom applied")
        self.cfg.save()
        self._write_launcher_state()
        self.render()

    def _read_overlay_geom(self) -> None:
        now = time.time()
        if now - self._geom_applied_at < 0.05:
            return
        for path in self._geom_candidates:
            try:
                stat = os.stat(path)
            except OSError:
                continue
            key = (stat.st_mtime_ns, stat.st_size)
            if self._geom_keys.get(path) == key:
                continue
            # Electron пишет с дебаунсом ~80 мс: ждём, пока файл «устоится»
            age = now - stat.st_mtime
            if 0.0 <= age < 0.08:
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

    def _vitals_state(self) -> dict:
        """HP/стамина/вода/еда (0..1 или null), общий для self/markers/selected."""
        return {key: self._stat_value(key) for key, _label, _color in self.STATS}

    def _self_state(self) -> dict:
        """Инфо своего дино для карточки на большой карте (task-29)."""
        info = self._self_info if isinstance(self._self_info, dict) else {}
        species = str(info.get("species") or "")
        kind = _dino_kind(species) if species else ""
        grow = info.get("grow")
        vitals_age = None
        if self._vitals_ok_at:
            vitals_age = max(0, int(time.monotonic() - self._vitals_ok_at))
        return {
            "name": str(info.get("name") or ""),
            "dino": str(info.get("dino") or ""),
            "species": species.lower(),
            "grow": int(grow) if isinstance(grow, (int, float)) else None,
            "growth": int(grow) if isinstance(grow, (int, float)) else None,
            "kind": kind,
            "kind_long": self._kind_long(kind),
            "steamId": str(info.get("steamId") or self._kf_self_id or ""),
            "vitals": self._vitals_state(),
            "vitals_age": vitals_age,
        }

    def _markers_state(self) -> List[dict]:
        out: List[dict] = []
        kind_long = {"carn": "carnivore", "herb": "herbivore",
                     "omni": "omnivore"}

        def extra(item: dict, steam_fallback: str = "") -> dict:
            species = str(item.get("species") or "")
            kind = _dino_kind(species) if species else ""
            return {
                "steamId": str(item.get("steamId") or steam_fallback or ""),
                "species": species.lower(),
                "kind": kind,
                "kind_long": kind_long.get(kind, "unknown"),
            }

# в режиме паркинга союзники скрыты (остаётся только self-маркер)
        for item in ([] if self._parked_mode else self.friends):
            frac = item.get("frac")
            if not frac:
                continue
            entry = {
                "fx": round(float(frac[0]), 6),
                "fy": round(float(frac[1]), 6),
                "name": str(item.get("name") or "—"),
                "dino": str(item.get("dino") or ""),
                "grow": int(item.get("grow") or 0),
                "self": False,
                "vitals": None,
            }
            entry.update(extra(item))
            out.append(entry)
        if self.self_frac is not None:
            info = self._self_info or {}
            entry = {
                "fx": round(float(self.self_frac[0]), 6),
                "fy": round(float(self.self_frac[1]), 6),
                "name": str(info.get("name") or "Вы"),
                "dino": str(info.get("dino") or ""),
                "grow": int(info.get("grow") or 0),
                "self": True,
                "vitals": self._vitals_state(),
            }
            entry.update(extra(info, str(self._kf_self_id or "")))
            out.append(entry)
        else:
            manual = self._marker()
            if manual:
                entry = {
                    "fx": round(float(manual[0]), 6),
                    "fy": round(float(manual[1]), 6),
                    "name": "Вы",
                    "dino": "",
                    "grow": 0,
                    "self": True,
                    "vitals": self._vitals_state(),
                }
                entry.update(extra({}, str(self._kf_self_id or "")))
                out.append(entry)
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

    # -- выбранный союзник (большая карта) ---------------------------------- #

    @staticmethod
    def _kind_long(kind: str) -> str:
        return {"carn": "carnivore", "herb": "herbivore",
                "omni": "omnivore"}.get(str(kind or ""), "unknown")

    @staticmethod
    def _selected_teleport(selected: dict) -> dict:
        tele = selected.get("teleport")
        if not isinstance(tele, dict):
            tele = {}
        state = str(tele.get("state") or "idle")
        if state not in ("idle", "sent", "error"):
            state = "idle"
        message = str(tele.get("message") or "")
        sent_at = tele.get("sentAt")
        ttl = _as_int(tele.get("ttl"), 90)
        if ttl <= 0:
            ttl = 90
        return {
            "state": state,
            "message": message,
            "error": message if state == "error" else "",
            "ttl": int(ttl),
            "ttlMs": int(ttl) * 1000,
            "sentAt": float(sent_at) if isinstance(
                sent_at, (int, float)) else 0.0,
        }

    def _selected_public(self, selected: dict) -> dict:
        """Базовый объект task-27 + алиасы под Electron (task-28)."""
        out = dict(selected)
        grow = out.get("grow")
        out["grow"] = int(grow) if isinstance(grow, (int, float)) else None
        out["growth"] = out["grow"]
        out["species"] = str(out.get("species") or "").lower()
        out["kind"] = str(out.get("kind") or "")
        out["kind_long"] = self._kind_long(out["kind"])
        out["playtime"] = "%d ч" % int(out.get("playtimeHours") or 0)
        top = out.get("topSpecies")
        first = ""
        if isinstance(top, list) and top and isinstance(top[0], dict):
            first = str(top[0].get("dino") or "")
        out["top_species"] = first or str(out.get("dino") or "")
        out["teleport"] = self._selected_teleport(selected)
        # vitals: только для себя (союзник — null)
        out["vitals"] = self._vitals_state() if out.get("self") else None
        return out

    def _selected_state(self) -> Optional[dict]:
        with self._selected_lock:
            selected = json.loads(json.dumps(self._selected)) \
                if self._selected else None
        if not isinstance(selected, dict):
            return None
        return self._selected_public(selected)

    def _find_marker(self, steam_id: str) -> Optional[dict]:
        target = str(steam_id or "").strip()
        if not target:
            return None
        for marker in self._markers_state():
            if str(marker.get("steamId") or "") == target:
                return marker
        return None

    def _selected_base(self, marker: Optional[dict], steam_id: str) -> dict:
        marker = marker or {}
        own = str(self._kf_self_id or "")
        steam = str(steam_id or marker.get("steamId") or "").strip()
        grow = marker.get("grow")
        return {
            "steamId": steam,
            "name": str(marker.get("name") or ""),
            "dino": str(marker.get("dino") or ""),
            "species": str(marker.get("species") or ""),
            "grow": int(grow) if isinstance(grow, (int, float)) else None,
            "kind": str(marker.get("kind") or ""),
            "self": bool(own and steam == own),
            "avatar": "",
            "kills": 0,
            "deaths": 0,
            "kd": 0.0,
            "playtimeHours": 0,
            "topSpecies": [],
            "teleport": {"state": "idle", "message": ""},
            "vitals": None,
        }

    @staticmethod
    def _apply_profile(selected: dict, data: dict, base: str) -> None:
        """Поля /api/friends/profile -> selected (task-27)."""
        name = str(data.get("personaName") or "").strip()
        if name:
            selected["name"] = name
        avatar = str(data.get("avatar") or "").strip()
        if avatar.startswith("//"):
            avatar = "https:" + avatar
        elif avatar.startswith("/"):
            avatar = base + avatar
        selected["avatar"] = avatar
        kills = max(0, _as_int(data.get("killsTotal"), 0))
        deaths = max(0, _as_int(data.get("deathsTotal"), 0))
        selected["kills"] = kills
        selected["deaths"] = deaths
        kd = data.get("kd")
        if isinstance(kd, (int, float)):
            selected["kd"] = round(float(kd), 2)
        elif deaths:
            selected["kd"] = round(kills / deaths, 2)
        else:
            selected["kd"] = float(kills)
        seconds = max(0, _as_int(data.get("playtimeSeconds"), 0))
        selected["playtimeHours"] = int(seconds // 3600)
        top: List[dict] = []
        for item in data.get("topSpecies") or []:
            if not isinstance(item, dict):
                continue
            top.append({
                "dino": _dino_ru(item.get("dinoClass") or ""),
                "minutes": max(0, _as_int(item.get("minutes"), 0)),
                "kills": max(0, _as_int(item.get("kills"), 0)),
            })
        selected["topSpecies"] = top

    def select_friend(self, steam_id: str) -> None:
        """Клик по союзнику на большой карте: маркер + профиль с сервера."""
        steam_id = str(steam_id or "").strip()
        if not steam_id:
            return
        marker = self._find_marker(steam_id)
        selected = self._selected_base(marker, steam_id)
        with self._selected_lock:
            self._selected = selected
            self._selected_profile_gen += 1
            generation = self._selected_profile_gen
        self._dbg(f"select_friend {steam_id}"
                  + ("" if marker else " (no marker)"))
        self.render()
        self._write_launcher_state()
        threading.Thread(target=self._load_profile,
                         args=(steam_id, generation), daemon=True).start()

    def _load_profile(self, steam_id: str, generation: int) -> None:
        live = self.cfg.data.get("live") or {}
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        data = None
        try:
            data = self._http_json(
                base + "/api/friends/profile?steamId="
                + urllib.parse.quote(steam_id), headers)
        except Exception as exc:
            self._dbg(f"profile {steam_id}: {exc}")
        with self._selected_lock:
            selected = self._selected
            if generation != self._selected_profile_gen or not selected:
                return
            if str(selected.get("steamId") or "") != steam_id:
                return
            if isinstance(data, dict) and data.get("ok") is not False:
                self._apply_profile(selected, data, base)
        self.render()

    def clear_selected(self) -> None:
        with self._selected_lock:
            self._selected = None
            self._selected_profile_gen += 1
        self.render()
        self._write_launcher_state()

    def teleport_friend(self, steam_id: str) -> None:
        """POST /api/friends/teleport; не чаще одного раза в 2 секунды."""
        steam_id = str(steam_id or "").strip()
        if not steam_id:
            return
        now = time.monotonic()
        wait = 2.0 - (now - self._teleport_at)
        with self._selected_lock:
            selected = self._selected
            if not isinstance(selected, dict) or \
                    str(selected.get("steamId") or "") != steam_id:
                selected = self._selected_base(
                    self._find_marker(steam_id), steam_id)
                self._selected = selected
            if wait > 0:
                selected["teleport"] = {
                    "state": "error",
                    "message": "Подождите %.1f с" % wait,
                }
            else:
                self._teleport_at = now
                selected["teleport"] = {"state": "idle", "message": ""}
        self.render()
        self._write_launcher_state()
        if wait > 0:
            return
        threading.Thread(target=self._send_teleport,
                         args=(steam_id,), daemon=True).start()

    def _send_teleport(self, steam_id: str) -> None:
        live = self.cfg.data.get("live") or {}
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        message = ""
        try:
            data = self._http_post_json(base + "/api/friends/teleport",
                                        headers, {"steamId": steam_id})
            if isinstance(data, dict):
                ok = bool(data.get("ok", True)) and not data.get("error")
                message = str(data.get("message") or data.get("error") or "")
            else:
                ok = True
        except urllib.error.HTTPError as exc:
            message = "HTTP %s" % exc.code
            try:
                parsed = json.loads(exc.read().decode("utf-8"))
                message = str(parsed.get("error") or parsed.get("message")
                              or message)
            except Exception:
                pass
        except Exception:
            message = "Сервер не ответил"
        with self._selected_lock:
            selected = self._selected
            if not isinstance(selected, dict) or \
                    str(selected.get("steamId") or "") != steam_id:
                return
            selected["teleport"] = {
                "state": "sent" if ok else "error",
                "message": message if message else (
                    "Телепорт отправлен" if ok else "Ошибка"),
                "sentAt": round(time.time(), 3) if ok else 0.0,
                "ttl": 90,
                "ttlMs": 90000,
            }
        self._dbg(f"teleport {steam_id}: {'sent' if ok else 'error'} {message}")
        self.render()
        self._write_launcher_state()

    # -- сохранение дино (парковка через API Genoma) ------------------------ #

    PARK_SECONDS = 20
    PARK_MOVE_LIMIT = 200.0
    PARK_COOLDOWN = 3.0

    @staticmethod
    def _park_error_text(exc: object) -> str:
        """Текст ошибки сервера как есть (JSON error/message или HTTP-код)."""
        if isinstance(exc, urllib.error.HTTPError):
            text = "HTTP %s" % exc.code
            try:
                parsed = json.loads(exc.read().decode("utf-8"))
                return str(parsed.get("error") or parsed.get("message") or text)
            except Exception:
                return text
        if exc is None:
            return "Сервер не ответил"
        return str(exc) or "Сервер не ответил"

    def _parking_state(self) -> dict:
        with self._park_lock:
            park = dict(self._park)
        state = str(park.get("state") or "idle")
        if state not in ("idle", "starting", "countdown", "saving", "done",
                         "error"):
            state = "idle"
        seconds = _as_int(park.get("seconds"), 0)
        grow = park.get("grow")
        return {
            "state": state,
            "seconds": max(0, seconds) if state == "countdown" else 0,
            "message": str(park.get("message") or ""),
            "busy": state in ("starting", "countdown", "saving"),
            "dinoClass": str(park.get("dinoClass") or ""),
            "grow": int(grow) if isinstance(grow, (int, float)) else None,
        }

    def _park_set(self, state: str, seconds: int = 0, message: str = "",
                  dinoClass: str = "", grow: object = None) -> None:
        """Сменить фазу парковки и сразу записать state."""
        if grow is not None:
            grow = int(grow) if isinstance(grow, (int, float)) else None
        with self._park_lock:
            self._park = {
                "state": state,
                "seconds": int(seconds),
                "message": str(message),
                "dinoClass": str(dinoClass),
                "grow": grow,
            }
        self._dbg(f"parking: {state} {message}".strip())
        self.render()

    def save_dino(self) -> None:
        """Начать сохранение дино (парковку): park/begin -> 20с -> park."""
        live = self.cfg.data.get("live") or {}
        cookie = str(live.get("cookie") or "").strip()
        info = self._self_info if isinstance(self._self_info, dict) else {}
        if not cookie or not (info or self._kf_self_id):
            self._park_set("error",
                           message="Нужно войти в Steam и быть в игре")
            return
        now = time.monotonic()
        with self._park_lock:
            if self._park.get("state") in ("starting", "countdown", "saving"):
                return  # одна парковка за раз
            if now - self._park_last_end < self.PARK_COOLDOWN:
                wait = self.PARK_COOLDOWN - (now - self._park_last_end)
                self._park = {
                    "state": "error", "seconds": 0,
                    "message": "Подождите %.1f с" % wait,
                    "dinoClass": "", "grow": None,
                }
                busy_wait = True
            else:
                busy_wait = False
                self._park_gen += 1
                generation = self._park_gen
                self._park_cancel.clear()
                self._park = {
                    "state": "starting", "seconds": self.PARK_SECONDS,
                    "message": "Готовим парковку…", "dinoClass": "",
                    "grow": None,
                }
        if busy_wait:
            self.render()
            return
        self._dbg(f"parking: start generation={generation}")
        self.render()
        threading.Thread(target=self._park_worker,
                         args=(dict(live), generation), daemon=True).start()

    def cancel_save_dino(self) -> None:
        """Отменить парковку в фазе starting/countdown (до POST park)."""
        with self._park_lock:
            state = str(self._park.get("state") or "idle")
        if state in ("starting", "countdown"):
            self._park_cancel.set()
            with self._park_lock:
                self._park["message"] = "Отмена…"
            self._dbg("parking: cancel requested")
            self.render()
        elif state == "saving":
            # POST /api/dino/park уже отправлен — отменять поздно
            with self._park_lock:
                self._park["message"] = "Парковка уже подтверждается…"
            self.render()

    @staticmethod
    def _park_position(data: object) -> Optional[Tuple[float, float, float]]:
        if not isinstance(data, dict) or not data.get("ok"):
            return None
        loc = data.get("location")
        if not isinstance(loc, dict):
            return None
        try:
            return (float(loc.get("x")), float(loc.get("y")),
                    float(loc.get("z") or 0.0))
        except (TypeError, ValueError):
            return None

    def _park_worker(self, live: dict, generation: int) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        terminal = False
        try:
            if generation != self._park_gen:
                return
            # 1) разрешение на парковку (лимиты/кулдауны сервера)
            try:
                begin = self._http_post_json(base + "/api/dino/park/begin",
                                             headers, {})
            except urllib.error.HTTPError as exc:
                self._park_set("error", message=self._park_error_text(exc))
                terminal = True
                return
            except Exception:
                self._park_set("error", message="Сервер не ответил")
                terminal = True
                return
            if not isinstance(begin, dict) or not begin.get("ok"):
                message = ""
                if isinstance(begin, dict):
                    message = str(begin.get("error") or begin.get("message")
                                  or "")
                self._park_set("error",
                               message=message or "Не удалось начать парковку")
                terminal = True
                return
            # 2) стартовая позиция
            try:
                start = self._park_position(
                    self._http_json(base + "/api/dino/my-position", headers))
            except urllib.error.HTTPError as exc:
                self._park_set("error", message=self._park_error_text(exc))
                terminal = True
                return
            except Exception:
                start = None
            if start is None:
                self._park_set("error",
                               message="Вы не в игре или дино мёртв.")
                terminal = True
                return
            # 3) обратный отсчёт 20 с: следим за позицией
            self._park_set("countdown", seconds=self.PARK_SECONDS)
            deadline = time.monotonic() + self.PARK_SECONDS
            last_seconds = self.PARK_SECONDS
            while True:
                remaining = int(math.ceil(deadline - time.monotonic()))
                if remaining <= 0:
                    break
                if self._park_cancel.is_set():
                    self._park_set("error", message="Отменено")
                    terminal = True
                    return
                if generation != self._park_gen:
                    return
                if remaining != last_seconds:
                    last_seconds = remaining
                    self._park_set("countdown", seconds=remaining)
                try:
                    now_pos = self._park_position(
                        self._http_json(base + "/api/dino/my-position",
                                        headers))
                except Exception:
                    now_pos = None
                if now_pos is not None:
                    dx = now_pos[0] - start[0]
                    dy = now_pos[1] - start[1]
                    dz = now_pos[2] - start[2]
                    if math.sqrt(dx * dx + dy * dy + dz * dz) > \
                            self.PARK_MOVE_LIMIT:
                        self._park_set(
                            "error",
                            message="Вы сдвинулись — сохранение отменено")
                        terminal = True
                        return
                time.sleep(0.25)
            if self._park_cancel.is_set():
                self._park_set("error", message="Отменено")
                terminal = True
                return
            # 4) финальное подтверждение
            self._park_set("saving", message="Сохраняем…")
            try:
                result = self._http_post_json(base + "/api/dino/park",
                                              headers, {})
            except urllib.error.HTTPError as exc:
                self._park_set("error", message=self._park_error_text(exc))
                terminal = True
                return
            except Exception:
                self._park_set("error", message="Сервер не ответил")
                terminal = True
                return
            if not isinstance(result, dict) or not result.get("ok"):
                message = ""
                if isinstance(result, dict):
                    message = str(result.get("error") or result.get("message")
                                  or "")
                self._park_set("error", message=message or "Ошибка парковки")
                terminal = True
                return
            dino_class = _dino_species(result.get("dinoClass")
                                       or (self._self_info or {}).get("species")
                                       or "")
            grow = result.get("grow")
            if grow is None:
                grow = (self._self_info or {}).get("grow")
                try:
                    grow = int(round(float(grow))) if grow is not None else None
                except (TypeError, ValueError):
                    grow = None
            else:
                try:
                    number = float(grow)
                    grow = int(round(number * 100 if number <= 1.001 else number))
                except (TypeError, ValueError):
                    grow = None
            message = "Сохранён"
            if dino_class and grow is not None:
                message = "Сохранён: %s · рост %d%%" % (dino_class, grow)
            elif dino_class:
                message = "Сохранён: %s" % dino_class
            self._park_set("done", message=message,
                           dinoClass=dino_class, grow=grow)
            terminal = True
        except Exception as exc:
            self._dbg(f"parking failed: {exc}")
            self._park_set("error", message=self._park_error_text(exc))
            terminal = True
        finally:
            self._park_last_end = time.monotonic()
            if not terminal:
                with self._park_lock:
                    state = str(self._park.get("state") or "idle")
                if state in ("starting", "countdown", "saving"):
                    self._park_set("error", message="Парковка прервана")

    # -- сохранённые дино (паркинг): меню, белые метки ---------------------- #

    PARKED_POLL_SECONDS = 30.0

    @staticmethod
    def _parked_id(value: object) -> object:
        """id слота: int если число, иначе строка (как пришло)."""
        if isinstance(value, bool):
            return str(value)
        if isinstance(value, int):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
        text = str(value).strip()
        try:
            return int(text)
        except (TypeError, ValueError):
            return text

    @staticmethod
    def _parked_mutation_name(value: object) -> str:
        """Название мутации из значения inventory; числовые веса отбрасываем."""
        if isinstance(value, dict):
            for key in ("name", "label", "title", "mutation"):
                candidate = value.get(key)
                if isinstance(candidate, str) and candidate.strip():
                    return " ".join(candidate.split())
            return ""
        if isinstance(value, (list, tuple)):
            for entry in value:
                text = MinimapBackend._parked_mutation_name(entry)
                if text:
                    return text
            return ""
        if value is None or isinstance(value, bool):
            return ""
        if isinstance(value, (int, float)):
            return ""  # коэффициенты/веса мутаций — не названия
        text = " ".join(str(value).split())
        if not text or text.lower() in ("none", "null", "undefined", "nan"):
            return ""
        try:
            float(text.replace(",", "."))
            return ""  # "0.25", "0.10000000149011612" и т.п.
        except ValueError:
            pass
        return text

    def _parked_parse_item(self, item: object, index: int) -> Optional[dict]:
        """Элемент /api/dino/inventory -> запись для state (task-39)."""
        if not isinstance(item, dict):
            return None
        raw_id = item.get("id")
        if raw_id is None or str(raw_id).strip() == "":
            return None
        dino_class = _dino_species(
            item.get("dinoClass") or item.get("species") or item.get("dino")
            or "")
        kind = _dino_kind(dino_class)
        grow: Optional[int] = None
        if item.get("grow") is not None:
            try:
                number = float(item.get("grow"))
                grow = int(round(number * 100 if number <= 1.001 else number))
            except (TypeError, ValueError):
                grow = None
        rebirths = 0
        # Genoma inventory exposes elder stacks (Elder/Prime progression)
        # instead of an explicit rebirths counter; treat them as rebirths
        # unless the API provides a dedicated field.
        for key in ("rebirths", "rebirthCount", "respawns", "respawnCount",
                    "elderStacks"):
            value = item.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                rebirths = int(value)
                break
        mutations: List[str] = []
        raw_mutations = item.get("mutations")
        if raw_mutations is None:
            raw_mutations = item.get("mut")
        if isinstance(raw_mutations, dict):
            values = [raw_mutations[key] for key in sorted(raw_mutations.keys(), key=str)]
        elif isinstance(raw_mutations, list):
            values = list(raw_mutations)
        else:
            values = []
        for value in values:
            text = self._parked_mutation_name(value)
            if text and text not in mutations:
                mutations.append(text)
        location = item.get("location")
        wx = wy = None
        fx = fy = None
        has_location = False
        if isinstance(location, dict):
            try:
                wx = float(location.get("x"))
                wy = float(location.get("y"))
                has_location = True
            except (TypeError, ValueError):
                wx = wy = None
        if has_location:
            frac = self._world_to_frac(wx, wy)
            if frac and 0.0 <= frac[0] <= 1.0 and 0.0 <= frac[1] <= 1.0:
                fx = round(frac[0], 6)
                fy = round(frac[1], 6)
        slot = item.get("slot")
        if not isinstance(slot, (int, float)):
            slot = item.get("index")
        if not isinstance(slot, (int, float)):
            slot = index
        return {
            "id": self._parked_id(raw_id),
            "dino": _dino_ru(dino_class),
            "dinoClass": dino_class,
            "species": dino_class.lower(),
            "kind": kind,
            "kind_long": self._kind_long(kind),
            "grow": grow,
            "prime": bool(item.get("isPrime") or item.get("prime")),
            "rebirths": max(0, rebirths),
            "mutations": mutations,
            "slotName": str(item.get("slotName") or ""),
            "dinoLabel": str(item.get("dinoLabel") or ""),
            "locked": bool(item.get("locked")),
            "lockReason": str(item.get("lockReason")
                              or item.get("lock_reason") or ""),
            "fx": fx,
            "fy": fy,
            "has_location": bool(has_location),
            "wx": wx,
            "wy": wy,
            "_slot": float(slot),
        }

    def _parked_state(self) -> dict:
        with self._parked_lock:
            items = [dict(entry) for entry in self._parked_items]
            loading = bool(self._parked_loading and self._parked_loading_visible)
            error = str(self._parked_error or "")
            available = bool(self._parked_available)
            action = dict(self._parked_action)
        for entry in items:
            entry.pop("_slot", None)
        state = str(action.get("state") or "idle").lower()
        if state not in ("idle", "loading", "done", "error"):
            state = "idle"
        return {
            "available": available,
            "loading": loading,
            "error": error,
            "action": {"state": state,
                       "message": str(action.get("message") or "")},
            "items": items,
        }

    def _parked_markers_state(self) -> List[dict]:
        out: List[dict] = []
        for entry in self._parked_state()["items"]:
            if entry.get("fx") is None or entry.get("fy") is None:
                continue
            out.append({
                "fx": entry["fx"],
                "fy": entry["fy"],
                "dino": str(entry.get("dino") or ""),
                "grow": entry.get("grow"),
                "rebirths": int(entry.get("rebirths") or 0),
                "kind": str(entry.get("kind") or ""),
                "id": entry.get("id"),
            })
        return out

    def _parked_cookie(self) -> str:
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            return ""
        return str(live.get("cookie") or "").strip()

    def set_parked_mode(self, value: bool) -> None:
        """Режим паркинга: союзники скрыты, белые метки сохранённых дино."""
        value = bool(value)
        if value == self._parked_mode:
            if value:
                self.refresh_parked()
            return
        self._parked_mode = value
        if value:
            with self._parked_lock:
                self._parked_error = ""
                self._parked_available = bool(self._parked_cookie())
                self._parked_logged = False
            self.refresh_parked()
        self._dbg(f"parked mode: {'on' if value else 'off'}")
        self.render()
        self._write_launcher_state()

    def refresh_parked(self, silent: bool = False) -> None:
        """Перечитать GET /api/dino/inventory (в фоне).

        silent=True — плановый опрос раз в 30 с: не показывает «Загрузка
        списка…» и не сбрасывает ошибку, чтобы интерфейс не мигал.
        """
        cookie = self._parked_cookie()
        if not cookie:
            with self._parked_lock:
                self._parked_loading = False
                self._parked_loading_visible = False
                self._parked_available = False
                self._parked_error = "Нужно войти в Steam"
            self.render()
            return
        with self._parked_lock:
            if self._parked_loading:
                # Ручное обновление важнее фонового опроса: запускаем новый
                # запрос, старый ответ будет отброшен по generation.
                if silent or self._parked_loading_visible:
                    return
            self._parked_loading = True
            self._parked_loading_visible = not silent
            if not silent:
                self._parked_error = ""
            self._parked_fetch_gen += 1
            generation = self._parked_fetch_gen
        if not silent:
            self.render()
        live = self.cfg.data.get("live")
        threading.Thread(target=self._parked_fetch_worker,
                         args=(dict(live or {}), generation),
                         name="parked-fetch", daemon=True).start()

    def _parked_fetch_worker(self, live: dict, generation: int) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        items: Optional[List[dict]] = None
        error = ""
        auth_fail = False
        data = None
        try:
            me = self._http_json(base + "/api/me", headers)
            if not isinstance(me, dict) or not me.get("loggedIn"):
                error = "Нужно войти в Steam"
                auth_fail = True
            else:
                data = self._http_json(
                    base + "/api/dino/inventory?t=%d"
                    % int(time.time() * 1000), headers)
        except urllib.error.HTTPError as exc:
            error = self._park_error_text(exc)
            auth_fail = exc.code in (401, 403)
            data = None
        except Exception:
            error = "Сервер не ответил"
            data = None
        if data is not None:
            raw_items = data.get("items") if isinstance(data, dict) else None
            if isinstance(raw_items, list):
                parsed: List[dict] = []
                for index, item in enumerate(raw_items):
                    entry = self._parked_parse_item(item, index)
                    if entry is not None:
                        parsed.append(entry)
                parsed.sort(key=lambda entry: (
                    entry.get("_slot") if isinstance(entry.get("_slot"),
                                                    (int, float)) else 1e9,
                    str(entry.get("id"))))
                items = parsed
            else:
                if isinstance(data, dict):
                    error = str(data.get("error") or data.get("message") or "")
                error = error or "Ошибка загрузки"
        with self._parked_lock:
            if generation != self._parked_fetch_gen:
                return  # устаревший ответ: новый fetch уже идёт
            self._parked_loading = False
            self._parked_loading_visible = False
            self._parked_at = time.monotonic()
            if items is not None:
                self._parked_items = items
                self._parked_available = True
                self._parked_error = ""
            else:
                # Тихая сетевая ошибка при уже загруженном списке не должна
                # затирать его и показывать ошибку; ошибки входа показываем.
                if auth_fail or not self._parked_items:
                    self._parked_error = error or "Ошибка загрузки"
                if auth_fail:
                    self._parked_available = False
            first_attempt = not self._parked_logged
            if first_attempt:
                self._parked_logged = True
        if first_attempt:
            self._dbg(f"parked fetch: {len(items) if items is not None else 'err'}"
                      + (f" ({error})" if error else ""))
        self.render()

    def load_parked(self, raw_id: object) -> None:
        """Загрузить (unpark) сохранённого дино: POST /api/dino/unpark/<id>."""
        if raw_id is None or str(raw_id).strip() == "":
            return
        parked_id = self._parked_id(raw_id)
        if self._parked_load_running:
            return
        cookie = self._parked_cookie()
        if not cookie:
            with self._parked_lock:
                self._parked_action = {
                    "state": "error", "message": "Нужно войти в Steam"}
            self.render()
            return
        with self._parked_lock:
            self._parked_load_running = True
            self._parked_action = {"state": "loading", "message": ""}
        self.render()
        live = self.cfg.data.get("live")
        threading.Thread(target=self._parked_load_worker,
                         args=(parked_id, dict(live or {})),
                         name="parked-load", daemon=True).start()

    def _parked_load_worker(self, parked_id: object, live: dict) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        message = ""
        try:
            data = self._http_post_json(
                base + "/api/dino/unpark/"
                + urllib.parse.quote(str(parked_id)), headers, {})
            if isinstance(data, dict):
                ok = bool(data.get("ok", True)) and not data.get("error")
                message = str(data.get("message") or data.get("error") or "")
            else:
                ok = True
        except urllib.error.HTTPError as exc:
            message = self._park_error_text(exc)
        except Exception:
            message = "Сервер не ответил"
        with self._parked_lock:
            self._parked_load_running = False
            self._parked_action = {
                "state": "done" if ok else "error",
                "message": message or ("Дино загружен" if ok else "Ошибка"),
            }
        self._dbg(f"parked load {parked_id}: {'done' if ok else 'error'} "
                  f"{message}")
        self.render()
        if ok:
            self.refresh_parked(silent=True)

    def _service_parked(self) -> None:
        """Тихий опрос инвентаря раз в 30 с, пока включён режим паркинга."""
        if self._quitting or not self._parked_mode:
            return
        if not self._parked_cookie():
            return
        with self._parked_lock:
            loading = self._parked_loading
            last = self._parked_at
        if loading:
            return
        if time.monotonic() - last >= self.PARKED_POLL_SECONDS:
            self.refresh_parked(silent=True)

    # -- стоп роста (клиентский таргет поверх pause on/off) ------------------ #

    GROWTH_POLL_SECONDS = 2.0
    GROWTH_RETRY_SECONDS = 10.0

    def _growth_stop_cfg(self) -> dict:
        cfg = self.cfg.data.get("growth_stop")
        if not isinstance(cfg, dict):
            cfg = {"target": 99, "enabled": False}
            self.cfg.data["growth_stop"] = cfg
        # 88 — убранная старая цель по умолчанию: даже если конфиг не прошёл
        # миграцию, ведём рост к 99, а не к 88.
        cfg["target"] = _normalize_growth_target(cfg.get("target"))
        cfg["enabled"] = bool(cfg.get("enabled", False))
        return cfg

    def _growth_current(self) -> Optional[int]:
        """Текущий рост своего дино: _self_state()["growth"] или _self_info."""
        value = None
        try:
            value = self._self_state().get("growth")
        except Exception:
            value = None
        if value is None:
            info = self._self_info if isinstance(self._self_info, dict) else {}
            value = info.get("grow")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(round(float(value)))
        return None

    def _growth_set_action(self, state: str, message: str = "") -> None:
        with self._growth_lock:
            self._growth_action = {"state": state, "message": str(message)}

    def _growth_stop_state(self) -> dict:
        cfg = self._growth_stop_cfg()
        with self._growth_lock:
            paused = bool(self._growth_paused)
            pending = bool(self._growth_pending)
            manual_pause = bool(self._growth_manual_pause)
            action = dict(self._growth_action)
        state = str(action.get("state") or "idle").lower()
        if state not in ("idle", "applying", "done", "error"):
            state = "idle"
        return {
            "target": int(cfg["target"]),
            "enabled": bool(cfg["enabled"]),
            "current": self._growth_current(),
            "paused": paused,
            "pending": pending,
            "manual_pause": manual_pause,
            "action": {"state": state,
                       "message": str(action.get("message") or "")},
        }

    def set_growth_stop(self, value: object) -> None:
        """0 — выключить авто-стоп; 1..100 — цель роста в процентах."""
        target = int(_as_float(value, 0.0))
        cfg = self._growth_stop_cfg()
        if target <= 0:
            cfg["enabled"] = False
            self._growth_retry_at = 0.0
            self._growth_set_action("idle", "")
        else:
            cfg["target"] = _normalize_growth_target(target)
            cfg["enabled"] = True
            self._growth_retry_at = 0.0
            self._growth_set_action("idle", "")
        # Подтверждение плана (или его отключение) снимает ручную паузу:
        # рост снова идёт к цели и останавливается сам на target.
        with self._growth_lock:
            self._growth_manual_pause = False
        self.cfg.save()
        self._dbg(f"growth stop: target={cfg['target']} "
                  f"enabled={cfg['enabled']}")
        self._service_growth_stop(force=True)
        self.render()

    def growth_pause(self, on: bool, manual: bool = False) -> None:
        """Немедленно включить/выключить паузу роста через API.

        manual=True (кнопка «Стоп роста») — ручная пауза: даже при включённом
        плане и current < target авто-возобновление её не снимает.
        Старые вызовы только с on сохраняют прежнюю семантику (manual=False).
        """
        if self._growth_pending:
            return
        self._growth_retry_at = 0.0
        self._growth_start_pause(bool(on), bool(manual))

    def _growth_start_pause(self, on: bool, manual: bool = False) -> None:
        with self._growth_lock:
            if self._growth_pending:
                return
            self._growth_pending = True
            self._growth_action = {"state": "applying", "message": ""}
        self.render()
        live = self.cfg.data.get("live")
        threading.Thread(target=self._growth_pause_worker,
                         args=(bool(on), dict(live or {}), bool(manual)),
                         name="growth-pause", daemon=True).start()

    def _growth_pause_worker(self, on: bool, live: dict,
                             manual: bool = False) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        message = ""
        try:
            data = self._http_post_json(base + "/api/dino/growth-pause",
                                        headers, {"on": bool(on)})
            if isinstance(data, dict):
                ok = bool(data.get("ok", True)) and not data.get("error")
                message = str(data.get("error") or data.get("message") or "")
            else:
                ok = True
        except urllib.error.HTTPError as exc:
            message = self._park_error_text(exc)
        except Exception:
            message = "Сервер не ответил"
        with self._growth_lock:
            self._growth_pending = False
            if ok:
                self._growth_paused = bool(on)
                if on and manual:
                    self._growth_manual_pause = True
                elif not on:
                    self._growth_manual_pause = False
                self._growth_retry_at = 0.0
                if on:
                    current = self._growth_current()
                    text = ("Рост остановлен на %d%%" % current
                            if current is not None else "Рост остановлен")
                else:
                    text = "Рост возобновлён"
                self._growth_action = {"state": "done", "message": text}
            else:
                self._growth_retry_at = time.monotonic() + \
                    self.GROWTH_RETRY_SECONDS
                self._growth_action = {
                    "state": "error", "message": message or "Ошибка"}
        self._dbg(f"growth pause {on}: {'ok' if ok else 'error'} {message}")
        self.render()

    def _service_growth_stop(self, force: bool = False) -> None:
        """Проверка цели роста: ~раз в 2с, без спама повторными POST."""
        cfg = self._growth_stop_cfg()
        if not cfg["enabled"]:
            return
        with self._growth_lock:
            if self._growth_pending:
                return
            paused = bool(self._growth_paused)
            manual_pause = bool(self._growth_manual_pause)
        now = time.monotonic()
        if not force and now < self._growth_retry_at:
            return
        current = self._growth_current()
        if current is None:
            self._growth_set_action("error", "Нет данных о своём дино")
            return
        target = int(cfg["target"])
        if current >= target and not paused:
            self._growth_start_pause(True)
        elif current < target and paused and not manual_pause:
            # ручную паузу («Стоп роста») авто-возобновление не снимает
            self._growth_start_pause(False)

    # -- входящие телепорт-запросы ----------------------------------------- #

    TELEPORT_POLL_SECONDS = 8.0

    def _teleport_request_state(self) -> Optional[dict]:
        with self._teleport_req_lock:
            request = dict(self._teleport_request) \
                if isinstance(self._teleport_request, dict) else None
            if request:
                expires = request.get("expiresAt")
                if isinstance(expires, (int, float)) and \
                        time.time() >= float(expires):
                    self._teleport_request = None
                    request = None
            return request

    def _hotkey_accept_teleport(self) -> None:
        """Y: принять входящий телепорт, если запрос ещё актуален.

        Действие always: работает и в игре, и в меню/лаунчере. Если запроса
        нет, он истёк или ответ уже отправляется — молча ничего не делаем.
        Отклонение хоткеем не предусмотрено.
        """
        request = self._teleport_request_state()
        if not request:
            return
        with self._teleport_req_lock:
            if self._teleport_respond_running:
                return
        self.respond_teleport(request.get("id"), True)

    def _teleport_action_state(self) -> dict:
        with self._teleport_req_lock:
            action = dict(self._teleport_action)
        state = str(action.get("state") or "idle").lower()
        if state not in ("idle", "loading", "done", "error"):
            state = "idle"
        return {"state": state, "message": str(action.get("message") or "")}

    def _service_teleport(self) -> None:
        """Опрос входящих телепорт-запросов раз в ~8с при наличии cookie."""
        if self._quitting:
            return
        if not self._parked_cookie():
            with self._teleport_req_lock:
                self._teleport_request = None
            return
        now = time.monotonic()
        if now - self._teleport_poll_at < self.TELEPORT_POLL_SECONDS:
            return
        with self._teleport_req_lock:
            if self._teleport_poll_running:
                return
            self._teleport_poll_running = True
        self._teleport_poll_at = now
        live = self.cfg.data.get("live")
        threading.Thread(target=self._teleport_poll_worker,
                         args=(dict(live or {}),),
                         name="teleport-pending", daemon=True).start()

    def _teleport_poll_worker(self, live: dict) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        data = None
        error = ""
        try:
            data = self._http_json(
                base + "/api/friends/teleport/pending", headers)
        except urllib.error.HTTPError as exc:
            error = self._park_error_text(exc)
        except Exception:
            error = "Сервер не ответил"
        response_ok = isinstance(data, dict) and data.get("ok", True) is not \
            False
        request: Optional[dict] = None
        if response_ok:
            ttl_ms = max(0, _as_int(data.get("ttlMs"), 60000))
            raw_requests = data.get("requests")
            if isinstance(raw_requests, list) and raw_requests:
                item = raw_requests[0]
                if isinstance(item, dict) and item.get("id") is not None:
                    request = {
                        "id": self._parked_id(item.get("id")),
                        "name": str(item.get("name") or ""),
                        "createdAt": item.get("createdAt"),
                        "ttlMs": int(ttl_ms),
                        "expiresAt": round(
                            time.time() + ttl_ms / 1000.0, 3),
                    }
        with self._teleport_req_lock:
            self._teleport_poll_running = False
            if response_ok:
                current = self._teleport_request
                if request is None:
                    self._teleport_request = None
                elif isinstance(current, dict) and \
                        str(current.get("id")) == str(request["id"]):
                    # тот же запрос: не сбрасываем исходный expiresAt
                    current["name"] = request["name"] or \
                        str(current.get("name") or "")
                    current["ttlMs"] = request["ttlMs"]
                    self._teleport_request = current
                else:
                    self._teleport_request = request
        if error:
            self._dbg(f"teleport pending: {error}")
        self.render()

    def respond_teleport(self, raw_id: object, accept: bool) -> None:
        """Ответ на входящий телепорт: POST /api/friends/teleport/respond."""
        if raw_id is None or str(raw_id).strip() == "":
            return
        request_id = self._parked_id(raw_id)
        if not self._parked_cookie():
            with self._teleport_req_lock:
                self._teleport_action = {
                    "state": "error", "message": "Нужно войти в Steam"}
            self.render()
            return
        with self._teleport_req_lock:
            if self._teleport_respond_running:
                return
            self._teleport_respond_running = True
            self._teleport_action = {"state": "loading", "message": ""}
        self.render()
        live = self.cfg.data.get("live")
        threading.Thread(target=self._teleport_respond_worker,
                         args=(request_id, bool(accept), dict(live or {})),
                         name="teleport-respond", daemon=True).start()

    def _teleport_respond_worker(self, request_id: object, accept: bool,
                                 live: dict) -> None:
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        message = ""
        try:
            data = self._http_post_json(
                base + "/api/friends/teleport/respond", headers,
                {"id": request_id, "accept": bool(accept)})
            if isinstance(data, dict):
                ok = bool(data.get("ok", True)) and not data.get("error")
                message = str(data.get("error") or data.get("message") or "")
            else:
                ok = True
        except urllib.error.HTTPError as exc:
            message = self._park_error_text(exc)
        except Exception:
            message = "Сервер не ответил"
        with self._teleport_req_lock:
            self._teleport_respond_running = False
            if ok:
                self._teleport_action = {
                    "state": "done",
                    "message": "Телепорт принят" if accept
                    else "Телепорт отклонён",
                }
                current = self._teleport_request
                if isinstance(current, dict) and \
                        str(current.get("id")) == str(request_id):
                    self._teleport_request = None
            else:
                self._teleport_action = {
                    "state": "error", "message": message or "Ошибка"}
        self._dbg(f"teleport respond {request_id} accept={accept}: "
                  f"{'ok' if ok else 'error'} {message}")
        self.render()

    def _game_active(self) -> bool:
        """Игра на переднем плане либо открыт наш UI (лаунчер/меню/редактор).

        big_map, GUI-редактор и F9-режим просмотра считаются активностью:
        иначе при game_only и потере фокуса оверлеем карта/меню скрывались бы
        сами (фокус уходит к окну меню/оверлея, а игра — уже не foreground).
        """
        # NB: the launcher does NOT count as "in game" for game_only. Minimap,
        # HUD and kill feed must stay hidden while the launcher/desktop/other
        # app owns the focus. Only the actual focused game (or the explicit
        # menu / GUI editor / F9 edit modes, which manage their own focus) is
        # active.
        return bool(self._game_foreground()
                    or self._big_mode or self._editor_open or self._edit_mode)

    # -- killfeed ----------------------------------------------------------- #

    def _killfeed_visible(self) -> bool:
        kf = self._killfeed_cfg()
        if not kf.get("enabled"):
            return False
        if not self.map_started:
            return False
        if self.ui.get("game_only") and not self._game_active():
            return False
        return True

    @staticmethod
    def _kf_name(player: object) -> str:
        """Имя для показа: hidden -> dino или «—»."""
        if not isinstance(player, dict):
            return "—"
        dino = _dino_ru(str(player.get("dino") or ""))
        if player.get("hidden"):
            return dino or "—"
        name = str(player.get("name") or "").strip()
        if not name:
            name = dino
        return name or "—"

    @staticmethod
    def _kf_dino(player: object) -> str:
        if not isinstance(player, dict):
            return ""
        return _dino_ru(str(player.get("dino") or ""))

    @staticmethod
    def _kf_growth(player: object) -> Optional[int]:
        """growth из API (0..1) -> проценты 0..100; None если нет."""
        if not isinstance(player, dict):
            return None
        value = player.get("growth")
        if not isinstance(value, (int, float)):
            return None
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        if number <= 1.0001:
            number *= 100.0
        return int(round(min(max(number, 0.0), 100.0)))

    @staticmethod
    def _kf_id(player: object) -> str:
        if not isinstance(player, dict):
            return ""
        for key in ("steamId", "steamid", "steam_id", "steamID"):
            value = player.get(key)
            if isinstance(value, (str, int)) and str(value).strip():
                return str(value).strip()
        return ""

    def _kf_normalize(self, item: object) -> Optional[dict]:
        """Сырое убийство из API -> запись пула (новые сверху по id)."""
        if not isinstance(item, dict):
            return None
        kill_id = _as_int(item.get("id"), 0)
        if kill_id <= 0:
            return None
        killer = item.get("killer")
        victim = item.get("victim")
        killer_ok = isinstance(killer, dict)
        victim_ok = isinstance(victim, dict)
        death = str(item.get("type") or "").lower() == "death" or not victim_ok
        return {
            "id": kill_id,
            "killer": self._kf_name(killer) if killer_ok else "",
            "victim": self._kf_name(victim) if victim_ok else "—",
            "killer_dino": self._kf_dino(killer) if killer_ok else "",
            "victim_dino": self._kf_dino(victim) if victim_ok else "",
            "killer_growth": self._kf_growth(killer) if killer_ok else None,
            "victim_growth": self._kf_growth(victim) if victim_ok else None,
            "death": bool(death),
            "_killer_id": self._kf_id(killer) if killer_ok else "",
            "_victim_id": self._kf_id(victim) if victim_ok else "",
            "_recv": time.monotonic(),
        }

    @staticmethod
    def _kf_is_suicide(raw: dict) -> bool:
        """Смерть (death) или убийство себя собой (оба id известны)."""
        killer_id = str(raw.get("_killer_id") or "")
        victim_id = str(raw.get("_victim_id") or "")
        return bool(raw.get("death")) or bool(
            killer_id and victim_id and killer_id == victim_id)

    @staticmethod
    def _kf_flags(raw: dict, self_id: str,
                  friend_ids: set) -> Tuple[bool, bool]:
        killer_id = str(raw.get("_killer_id") or "")
        victim_id = str(raw.get("_victim_id") or "")
        is_self = bool(self_id) and self_id in (killer_id, victim_id)
        is_friend = bool(friend_ids) and (
            killer_id in friend_ids or victim_id in friend_ids)
        return is_self, is_friend

    def _killfeed_passes(self, raw: dict, kf: dict, self_id: str,
                         friend_ids: set) -> bool:
        """scope + suicide-фильтры (без учёта duration)."""
        if kf.get("hide_suicides") and self._kf_is_suicide(raw):
            return False
        scope = str(kf.get("scope") or "all")
        if scope == "all":
            return True
        is_self, is_friend = self._kf_flags(raw, self_id, friend_ids)
        if scope == "me":
            return is_self
        return bool(is_self or is_friend)

    def _killfeed_entries_state(self) -> List[dict]:
        """Отфильтрованные по scope/duration/max записи (новые сверху)."""
        kf = self._killfeed_cfg()
        if not kf.get("enabled"):
            return []
        scope = str(kf.get("scope") or "all")
        mode = str(kf.get("mode") or "time")
        max_entries = max(KF_MIN_MAX, min(
            KF_MAX_MAX, _as_int(kf.get("max"), 5)))
        duration = max(KF_MIN_DURATION, min(
            KF_MAX_DURATION, _as_float(kf.get("duration"), 8.0)))
        now = time.monotonic()
        with self._kf_lock:
            pool = list(self._kills)
            self_id = self._kf_self_id
            friend_ids = set(self._kf_friend_ids)
        entries: List[dict] = []
        for raw in pool:
            if mode != "count" and now - float(
                    raw.get("_recv") or 0.0) > duration:
                continue
            killer_id = str(raw.get("_killer_id") or "")
            victim_id = str(raw.get("_victim_id") or "")
            is_suicide = bool(raw.get("death")) or bool(
                killer_id and victim_id and killer_id == victim_id)
            if kf.get("hide_suicides") and is_suicide:
                continue  # СѓР±РёР№СЃС‚РІРѕ/СЃРјРµСЂС‚СЊ Р±РµР· СѓР±РёР№С†С‹
            is_self = bool(self_id) and self_id in (killer_id, victim_id)
            is_friend = bool(friend_ids) and (
                killer_id in friend_ids or victim_id in friend_ids)
            if scope == "me" and not is_self:
                continue
            if scope == "friends" and not (is_self or is_friend):
                continue
            entries.append({
                "id": int(raw.get("id") or 0),
                "killer": str(raw.get("killer") or ""),
                "victim": str(raw.get("victim") or ""),
                "killer_dino": str(raw.get("killer_dino") or ""),
                "victim_dino": str(raw.get("victim_dino") or ""),
                "killer_growth": raw.get("killer_growth"),
                "victim_growth": raw.get("victim_growth"),
                "death": bool(raw.get("death")),
                "self": bool(is_self),
                "friend": bool(is_self or is_friend),
            })
            if len(entries) >= max_entries:
                break
        return entries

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

    @staticmethod
    def _game_process_running() -> bool:
        """Есть ли процесс игры вообще (фокус мог уйти к меню/лаунчеру)."""
        if sys.platform != "win32":
            return False
        try:
            out = subprocess.check_output(
                ["tasklist", "/FI",
                 "IMAGENAME eq TheIsleClient-Win64-Shipping.exe", "/NH"],
                stderr=subprocess.DEVNULL, timeout=2,
                creationflags=0x08000000)
            return b"TheIsleClient" in out
        except Exception:
            return False

    def _update_visibility(self) -> bool:
        """Пересчитать map.visible / hud.visible с учётом game_only и задержки.

        ui.disable_minimap скрывает только обычную миникарту: меню (big_map) и
        редактор всегда видят карту, а HUD/килл-фид продолжают работать как
        при включённой миникарте. F9-режим просмотра (edit) тоже держит карту
        видимой, пока пользователь двигает/зумит её поверх игры: иначе при
        game_only карта исчезала бы, как только фокус уходит к оверлею.
        После закрытия меню миникарта снова скрыта.
        """
        previous = (self._map_visible, self._hud_visible)
        now = time.time()
        disabled = bool(self.ui.get("disable_minimap"))
        if self._editor_open:
            # GUI-редактор геометрии всегда видит карту: даже при game_only,
            # неактивной игре и выключенной карте (map_started) — иначе
            # нечего редактировать и окно карты не создаётся.
            visible = True
            widgets_visible = True
            self._hide_at = None
        elif self._big_mode or self._edit_mode:
            # меню и F9 view mode остаются видимыми, пока владеют экраном
            # (game_only включён, фокус у оверлея — карта не прячется)
            visible = True
            widgets_visible = True
            self._hide_at = None
        elif not self.map_started:
            visible = False
            widgets_visible = False
            self._hide_at = None
        elif not self.ui.get("game_only"):
            visible = not disabled
            widgets_visible = True
            self._hide_at = None
        elif self._game_active():
            visible = not disabled
            widgets_visible = True
            self._hide_at = None
        else:
            if self._hide_at is None:
                delay = max(0.0, _as_float(self.ui.get("hide_delay"), 1.5))
                # Fade only when focus was just lost from a focused game.
                # Outside the game already (map started from launcher/desktop,
                # launcher opened, game exited/not running) hide at once:
                # minimap and HUD must never stay on screen outside the game.
                try:
                    game_running = bool(self._game_process_running())
                except Exception:
                    game_running = False
                immediate = (not self._game_was_fg
                             or bool(self._launcher_visible)
                             or not game_running)
                self._hide_at = (now - 0.001) if immediate else (now + delay)
            widgets_visible = now < self._hide_at
            visible = widgets_visible and not disabled
        self._map_visible = visible
        self._hud_visible = bool(self._hud_cfg().get("enabled")) and widgets_visible
        try:
            self._game_was_fg = bool(self._game_foreground())
        except Exception:
            self._game_was_fg = False
        return (self._map_visible, self._hud_visible) != previous

    def _write_overlay_state(self) -> None:
        left, top, zoom = self._view(False)
        menu_left, menu_top, menu_zoom = self._view(True)
        map_x, map_y = self._map_pos()
        hud_x, hud_y = self._hud_pos()
        hud = self._hud_cfg()
        kf = self._killfeed_cfg()
        kf_x, kf_y = self._killfeed_pos()
        hotkeys = dict(self.cfg.data.get("hotkeys") or {})
        map_path = self._map_path()
        payload = {
            "launcher_visible": bool(self._launcher_visible),
            "editor": {"open": bool(self._editor_open)},
            "map": {
                "visible": bool(self._map_visible),
                "minimap_disabled": bool(self.ui.get("disable_minimap")),
                "base_url": normalize_genoma_base(
                    (self.cfg.data.get("live") or {}).get("base_url")),
                "x": int(map_x),
                "y": int(map_y),
                "size": int(self.size),
                "caption": CAPTION_H,
                # информационно: Electron меряет область статов сам (2x2-панель
                # ниже карты или caption-полоса)
                "stats_height": int(self._win_height() - self.size),
                "panel_height": int(self._panel_height()),
                "map_file": os.path.abspath(map_path) if map_path else "",
                "left": round(left, 6),
                "top": round(top, 6),
                "zoom": round(zoom, 4),
                "edit": bool(self._edit_mode),
                "big_map": bool(self._big_mode),
                "follow": bool(self.follow),
                # отдельный вид меню (big_map): не влияет на поля миникарты выше
                "menu_left": round(menu_left, 6),
                "menu_top": round(menu_top, 6),
                "menu_zoom": round(menu_zoom, 4),
                "menu_follow": bool(self.menu_follow),
                "hotkeys": {
                    "follow": str(hotkeys.get("follow") or ""),
                    "zoom_in": str(hotkeys.get("zoom_in") or ""),
                    "zoom_out": str(hotkeys.get("zoom_out") or ""),
                    "big_map": str(hotkeys.get("big_map") or ""),
                },
                "selected": self._selected_state(),
                "self": self._self_state(),
                "parking": self._parking_state(),
                "parked_mode": bool(self._parked_mode),
                "parked": self._parked_state(),
                "parked_markers": self._parked_markers_state(),
                "growth_stop": self._growth_stop_state(),
                "markers": self._markers_state(),
                # тепловая карта активности: {enabled, available, loading,
                # error, cells:[[fx, fy, w], ...]} — рисует только оверлей меню
                "heatmap": self._heatmap_state(),
                "stats": self._stats_state(),
                "show_stats": bool(self.ui.get("show_stats", True)),
                "position": str(self.ui.get("position", "caption")),
                "style": str(self.ui.get("style", "bars")),
            },
            "hud": {
                "visible": bool(self._hud_visible),
                "enabled": bool(hud.get("enabled")),
                "x": int(hud_x),
                "y": int(hud_y),
                "width": max(HUD_MIN_WIDTH, min(
                    HUD_MAX_WIDTH, _as_int(hud.get("width"),
                                           HUD_DEFAULT_WIDTH))),
                "style": str(hud.get("style", "panel")),
                "values": {key: self._stat_value(key)
                           for key, _label, _color in self.STATS},
                "stats": {key: bool((hud.get("stats") or {}).get(key))
                          for key, _label, _color in self.STATS},
            },
            "killfeed": {
                "visible": bool(self._killfeed_visible()),
                "enabled": bool(kf.get("enabled")),
                "x": int(kf_x),
                "y": int(kf_y),
                "width": max(KF_MIN_WIDTH, min(
                    KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH))),
                "style": str(kf.get("style", "panel")),
                "show_dino": bool(kf.get("show_dino", True)),
                "show_growth": bool(kf.get("show_growth", True)),
                "mode": str(kf.get("mode", "time")),
                "max": max(KF_MIN_MAX, min(
                    KF_MAX_MAX, _as_int(kf.get("max"), 5))),
                "entries": self._killfeed_entries_state(),
            },
            "colors": self._colors_cfg(),
            "game_only": bool(self.ui.get("game_only")),
            "game_active": bool(self._game_active()),
            "server_online": bool(self._server_online),
            "teleport_hotkey": str(hotkeys.get("accept_teleport") or ""),
            "teleport_request": self._teleport_request_state(),
            "teleport_action": self._teleport_action_state(),
            # аккаунт/бои/скины/чат (task-54), уведомления и сводка рынка
            "account": self._account_state(),
            "notifications": self._notifications_state(),
            "market": self._market_summary(),
        }
        _write_json_atomic(self.paths["overlay"], payload)

    def render(self) -> None:
        """Замена старой Tk-отрисовки: синхронизирует состояние с Electron."""
        self._write_overlay_state()

    # -- лаунчер ------------------------------------------------------------ #

    def _set_launcher_visible(self, value: bool) -> None:
        value = bool(value)
        if value and self._editor_open:
            # лаунчер поверх редактора не нужен: сначала закрываем редактор
            self._editor_open = False
        if value == self._launcher_visible:
            if value:
                self._kick_launcher_focus()
            self._update_visibility()
            self.render()
            self._write_launcher_state()
            return
        self._launcher_visible = value
        if value:
            self._kick_launcher_focus()
        if not value and self._edit_mode:
            self._edit_mode = False
        if not value and not self._big_mode and not self._editor_open:
            # лаунчер скрыт и меню/редактор не открыты — флаг «печатаю»
            # мог остаться от полей лаунчера; хоткеи снова активны
            self._reset_ui_typing("launcher hidden")
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def _set_editor_open(self, value: bool) -> None:
        """GUI-редактор геометрии (overlay_state.editor.open)."""
        value = bool(value)
        if value == self._editor_open:
            return
        self._editor_open = value
        if value:
            # Из меню (большой карты) редактор открывается только после
            # закрытия big-режима: иначе он унаследует полноэкранные размеры
            # и big_map=true, а после «Готово» меню останется висеть.
            if self._big_mode:
                self._close_big_map_for_editor()
            # редактор открывается с обычной карты: «Паркинг» из меню не
            # должен оставаться активным (на случай, если меню уже закрыто)
            self._reset_parked_on_menu_close()
            # редактор работает с обычной картой, без старого F9-режима правки
            self._edit_mode = False
            # редактор — источник истины по геометрии: защитная блокировка от
            # недавнего закрытия меню не должна глотать его drag/resize
            self._geom_lock_until = 0.0
            # редактору нужна видимая карта, лаунчер только мешает
            if not self.map_started:
                self.map_started = True
            self._launcher_before_editor = bool(self._launcher_visible)
            self._launcher_visible = False
            self._hide_at = None
        elif getattr(self, "_launcher_before_editor", False):
            # редактор открывали из лаунчера — возвращаем его после «Готово»
            self._launcher_visible = True
            self._launcher_before_editor = False
        if not value:
            self._reset_ui_typing("editor closed")
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._write_launcher_preview()
        self._dbg(f"editor {'opened' if value else 'closed'}")

    def _close_big_map_for_editor(self) -> None:
        """Закрыть большую карту (меню) перед открытием GUI-редактора.

        Возвращает сохранённые обычные размер/позицию из _big_saved и кладёт
        их обратно в config (big-геометрия в конфиг не попадает никогда).
        """
        saved = self._big_saved
        self._big_mode = False
        self._reset_ui_typing("big map closed for editor")
        self._big_pos = None
        self._big_saved = None
        # меню закрыто ради редактора: фокус игре не возвращаем и забываем
        # сохранённый foreground (плюс отменяем возможные старые попытки)
        self._big_prev_hwnd = 0
        self._focus_restore_gen = int(
            getattr(self, "_focus_restore_gen", 0) or 0) + 1
        self._edit_mode = False
        side: Optional[int] = None
        x: Optional[int] = None
        y: Optional[int] = None
        if isinstance(saved, (tuple, list)) and len(saved) == 3:
            try:
                side, x, y = int(saved[0]), int(saved[1]), int(saved[2])
            except (TypeError, ValueError):
                side = x = y = None
        if side is None or x is None or y is None:
            # битое/отсутствующее сохранение: обычная геометрия из config
            self.size = max(MAP_MIN_SIZE, min(
                MAP_MAX_SIZE, _as_int(self.cfg.data.get("size"), self.size)))
            x, y = self._map_pos()
        else:
            self.size = max(MAP_MIN_SIZE, min(MAP_MAX_SIZE, side))
            height = self._win_height()
            _left, top, _right, bottom = work_area()
            y = min(int(y), max(int(top), int(bottom) - height))
            x = int(x)
        x, y = self._clamp_map(x, y, self.size)
        self.cfg.data["size"] = int(self.size)
        self.cfg.data["x"] = int(x)
        self.cfg.data["y"] = int(y)
        self.cfg.save()
        # Меню закрыто (открывается редактор) — «Паркинг» больше не активен,
        # миникарта возвращается к обычному режиму с союзниками.
        self._reset_parked_on_menu_close()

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
        """Уже запущенный Electron-оверлей (single-instance lock)?

        Заголовок «GenomaMap» может принадлежать и чужому окну (например,
        проводнику с папкой проекта), поэтому перебираем ВСЕ окна с нашими
        заголовками и проверяем владельца: процесс electron.exe / GenomaMap*.exe.
        """
        try:
            user32 = ctypes.windll.user32
            titles = ("GenomaMap Overlay Map", "GenomaMap Overlay HUD",
                      "GenomaMap Editor", "GenomaMap")
            found: List[int] = []
            callback_type = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

            def collect(hwnd: int, _lparam: int) -> bool:
                length = user32.GetWindowTextLengthW(hwnd)
                if length <= 0:
                    return True
                buf = ctypes.create_unicode_buffer(length + 1)
                user32.GetWindowTextW(hwnd, buf, length + 1)
                if buf.value in titles:
                    found.append(int(hwnd))
                return True

            user32.EnumWindows(callback_type(collect), 0)
            for hwnd in found:
                pid = wt.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
                exe = process_exe_name(int(pid.value)).lower()
                if exe in ("electron.exe", "genomamaplauncher.exe") or \
                        exe.startswith("genomamap"):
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
            self._host_pid = int(self._host_proc.pid)
            self._host_started_at = time.time()
            self._host_attempts += 1
            self._dbg("electron host spawned: " + " ".join(args))
            return True
        except Exception as exc:
            self._dbg(f"electron host: {exc}")
            self._host_proc = None
            return False

    @staticmethod
    def _kill_host_tree(pid: int) -> bool:
        """taskkill /T по pid, только если это всё ещё наш Electron."""
        if not pid:
            return False
        exe = process_exe_name(int(pid)).lower()
        if exe not in ("electron.exe", "genomamaplauncher.exe") and \
                not exe.startswith("genomamap"):
            return False
        try:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(int(pid))],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           creationflags=0x08000000, timeout=10)
            return True
        except Exception:
            return False

    def _stop_host(self) -> None:
        """Погасить дерево Electron-хоста (и его рендереры), если он наш."""
        proc = self._host_proc
        pid = int(getattr(self, "_host_pid", 0) or 0)
        if proc is not None and proc.pid:
            pid = int(proc.pid)
        self._host_proc = None
        self._host_pid = 0
        if not pid:
            return
        try:
            alive = proc.poll() is None if proc is not None else bool(
                process_exe_name(pid))
            if not alive:
                return
            # /T — чтобы не остались orphan-рендереры Electron
            if not self._kill_host_tree(pid) and proc is not None:
                try:
                    proc.terminate()
                except Exception:
                    pass
            if proc is not None:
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
        # menu: None — цель определяется по big_mode; True/False — явно.
        menu_arg: Optional[bool] = None
        if args.get("menu") is not None:
            menu_arg = bool(args.get("menu"))
        try:
            if name == "toggle_map":
                self._toggle_map_from_launcher()
            elif name == "edit":
                self._toggle_edit_mode()
            elif name == "edit_gui":
                self._set_editor_open(not self._editor_open)
            elif name == "set_editor_open":
                self._set_editor_open(bool(args.get("value")))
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
            elif name == "set_view":
                # F9/меню из оверлея: полный (left, top, zoom) — истина для
                # выбранного вида (menu явно; иначе big_mode).
                view_menu = self._target_menu(menu_arg)
                self.set_view(_as_float(args.get("left"), 0.0),
                              _as_float(args.get("top"), 0.0),
                              _as_float(args.get("zoom"),
                                        self.menu_zoom if view_menu
                                        else self.zoom),
                              menu=view_menu)
            elif name == "pan_map":
                self.pan_map(_as_float(args.get("dx"), 0.0),
                             _as_float(args.get("dy"), 0.0),
                             menu=menu_arg)
            elif name == "zoom_map":
                self.zoom_map(_as_float(args.get("delta"), 0.0),
                              _opt_float(args.get("sx")),
                              _opt_float(args.get("sy")),
                              menu=menu_arg)
            elif name == "select_friend":
                self.select_friend(str(args.get("steamId")
                                       or args.get("steam_id") or ""))
            elif name == "clear_selected":
                self.clear_selected()
            elif name == "teleport_friend":
                self.teleport_friend(str(args.get("steamId")
                                         or args.get("steam_id") or ""))
            elif name == "save_dino":
                self.save_dino()
            elif name == "cancel_save_dino":
                self.cancel_save_dino()
            elif name == "set_parked_mode":
                self.set_parked_mode(bool(args.get("value")))
            elif name == "refresh_parked":
                self.refresh_parked()
            elif name == "load_parked":
                self.load_parked(args.get("id"))
            elif name == "set_growth_stop":
                self.set_growth_stop(args.get("value"))
            elif name == "growth_pause":
                # manual=True — ручная пауза «Стоп роста»; старые вызовы
                # только с on работают как раньше (manual=False)
                self.growth_pause(bool(args.get("on")),
                                  bool(args.get("manual", False)))
            elif name == "refresh_growth_stop":
                self._service_growth_stop(force=True)
                self.render()
            elif name == "respond_teleport":
                self.respond_teleport(args.get("id"),
                                      bool(args.get("accept")))
            elif name == "close_big_map":
                # кнопка «ВЫХОД [M]»: закрыть большую карту, если она открыта
                if self._big_mode:
                    self.toggle_big_map()
                else:
                    # меню уже закрыто, но «Паркинг» мог остаться включённым
                    self._reset_parked_on_menu_close()
            elif name == "focus_big_map":
                # main/overlay просят повторно забрать фокус окну меню
                # (например, после создания/показа окна или клика по меню)
                self.request_big_map_focus()
            elif name in ("dismiss_big_map", "hide_big_map"):
                # main: меню потеряло фокус при game_only (alt-tab, другое
                # приложение, игра закрыта) — закрыть без возврата фокуса.
                self.dismiss_big_map("menu lost game focus")
            elif name == "toggle_follow":
                self.toggle_follow(menu=menu_arg)
            elif name == "zoom_in":
                self.zoom_by(+1.0, menu=menu_arg)
            elif name == "zoom_out":
                self.zoom_by(-1.0, menu=menu_arg)
            elif name == "set_game_only":
                ui["game_only"] = bool(args.get("value"))
                self._apply_ui()
            elif name == "set_disable_minimap":
                ui["disable_minimap"] = bool(args.get("value"))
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
                # ширина HUD теперь задаётся только редактором/overlay_geom
                self._dbg("set_hud_width ignored: width is geometry-driven")
            elif name == "set_hud_style":
                style = str(args.get("value") or "panel")
                self._hud_cfg()["style"] = style if style in ("panel", "clean") \
                    else "panel"
                self._apply_hud()
            elif name == "set_hud_stat":
                self._hud_cfg().setdefault("stats", {})[
                    str(args.get("key") or "")] = bool(args.get("value"))
                self._apply_hud()
            elif name == "set_killfeed_enabled":
                self._killfeed_cfg()["enabled"] = bool(args.get("value"))
                self._apply_killfeed()
            elif name == "set_killfeed_style":
                style = str(args.get("value") or "panel").lower()
                self._killfeed_cfg()["style"] = style if style in KF_STYLES \
                    else "panel"
                self._apply_killfeed()
            elif name == "set_killfeed_show_dino":
                self._killfeed_cfg()["show_dino"] = bool(args.get("value"))
                self._apply_killfeed()
            elif name == "set_killfeed_show_growth":
                self._killfeed_cfg()["show_growth"] = bool(args.get("value"))
                self._apply_killfeed()
            elif name == "set_killfeed_scope":
                scope = str(args.get("value") or "all").lower()
                self._killfeed_cfg()["scope"] = scope if scope in KF_SCOPES \
                    else "all"
                self._apply_killfeed()
            elif name == "set_killfeed_duration":
                self._killfeed_cfg()["duration"] = round(max(
                    KF_MIN_DURATION, min(KF_MAX_DURATION, _as_float(
                        args.get("value"), 8.0))), 1)
                self._apply_killfeed()
            elif name == "set_killfeed_max":
                self._killfeed_cfg()["max"] = max(KF_MIN_MAX, min(
                    KF_MAX_MAX, _as_int(args.get("value"), 5)))
                self._apply_killfeed()
            elif name == "set_killfeed_hide_suicides":
                self._killfeed_cfg()["hide_suicides"] = bool(args.get("value"))
                self._apply_killfeed()
            elif name == "set_killfeed_mode":
                mode = str(args.get("value") or "time").lower()
                self._killfeed_cfg()["mode"] = mode if mode in KF_MODES \
                    else "time"
                self._apply_killfeed()
            elif name == "set_color":
                target = str(args.get("target") or "").strip().lower()
                value = _normalize_color(args.get("value"), "")
                if target in COLOR_TARGETS and value:
                    self.cfg.data.setdefault("colors", {})[target] = value
                    self._apply_colors()
                else:
                    self._dbg(f"set_color ignored: {target}={args.get('value')!r}")
            elif name in ("set_hud_color", "set_map_stats_color",
                          "set_killfeed_color"):
                target = {"set_hud_color": "hud",
                          "set_map_stats_color": "map_stats",
                          "set_killfeed_color": "killfeed"}[name]
                value = _normalize_color(args.get("value"), "")
                if value:
                    self.cfg.data.setdefault("colors", {})[target] = value
                    self._apply_colors()
                else:
                    self._dbg(f"{name} ignored: {args.get('value')!r}")
            elif name == "set_heatmap_enabled":
                self.set_heatmap_enabled(bool(args.get("value")))
            elif name == "refresh_heatmap":
                self.refresh_heatmap()
            elif name == "set_hotkey":
                key = str(args.get("key") or "")
                if key:
                    self.cfg.data.setdefault("hotkeys", {})[key] = str(
                        args.get("name") or "")
                self.cfg.save()
            elif name == "set_base_url":
                self.set_base_url(args.get("value"))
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
            elif name == "refresh_account":
                self.refresh_account()
            elif name == "account_chat_open":
                open_chat_id = args.get("chatId")
                if open_chat_id is None:
                    open_chat_id = args.get("chat_id")
                if open_chat_id is None:
                    open_chat_id = args.get("id")
                self.open_chat(
                    steam_id=args.get("steamId") or args.get("steam_id") or "",
                    chat_id=open_chat_id)
            elif name == "account_chat_close":
                self.close_chat()
            elif name == "account_chat_send":
                self.send_chat(args.get("text"))
            elif name == "account_chat_decide":
                self.decide_chat(bool(args.get("accept")))
            elif name == "account_select_skin":
                self.select_skin(args.get("id"))
            elif name == "set_notification_duration":
                self.set_notification_duration(args.get("value"))
            elif name == "market_refresh":
                self.refresh_market(force=True, reset_buying=True)
            elif name == "market_buy":
                self.buy_market(args.get("id"))
            elif name in ("set_typing", "set_input_typing", "set_ui_typing"):
                # пользователь печатает в input/textarea меню: глобальные
                # хоткеи подавляются до blur/закрытия меню
                raw_typing = args.get("value")
                if raw_typing is None:
                    for alt_key in ("typing", "on", "state"):
                        if alt_key in args:
                            raw_typing = args.get(alt_key)
                            break
                self.set_ui_typing(raw_typing)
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
        kf = self._killfeed_cfg()
        payload = {
            "map_started": self.map_started,
            "edit_mode": self._edit_mode,
            "editor_open": bool(self._editor_open),
            "game_only": bool(self.ui.get("game_only")),
            "disable_minimap": bool(self.ui.get("disable_minimap")),
            "hide_delay": float(self.ui.get("hide_delay", 1.5)),
            "stats": dict(self.ui.get("stats") or {}),
            "style": str(self.ui.get("style", "bars")),
            "position": str(self.ui.get("position", "caption")),
            "show_stats": bool(self.ui.get("show_stats", True)),
            "hud": {
                "enabled": bool(hud.get("enabled")),
                # ширины здесь нет: HUD.width — только геометрия в overlay_state
                "style": str(hud.get("style", "panel")),
                "stats": dict(hud.get("stats") or {}),
            },
            "killfeed": {
                "enabled": bool(kf.get("enabled")),
                "style": str(kf.get("style", "panel")),
                "show_dino": bool(kf.get("show_dino", True)),
                "show_growth": bool(kf.get("show_growth", True)),
                "hide_suicides": bool(kf.get("hide_suicides", False)),
                "scope": str(kf.get("scope", "all")),
                "duration": float(kf.get("duration", 8.0)),
                "mode": str(kf.get("mode", "time")),
                "max": max(KF_MIN_MAX, min(
                    KF_MAX_MAX, _as_int(kf.get("max"), 5))),
                "width": max(KF_MIN_WIDTH, min(
                    KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH))),
            },
            "colors": self._colors_cfg(),
            "logged_in": self._account_verified is True,
            "base_url": normalize_genoma_base(
                (self.cfg.data.get("live") or {}).get("base_url")),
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
        self.size = max(MAP_MIN_SIZE, min(
            MAP_MAX_SIZE, _as_int(self.cfg.data.get("size"), self.size)))
        self.cfg.save()
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def _apply_hud(self) -> None:
        hud = self._hud_cfg()
        hud["width"] = max(HUD_MIN_WIDTH, min(
            HUD_MAX_WIDTH, _as_int(hud.get("width"), HUD_DEFAULT_WIDTH)))
        self.cfg.save()
        self._update_visibility()
        self.render()
        self._write_launcher_state()

    def _apply_killfeed(self) -> None:
        """Сохранить настройки килл-фида и синхронизировать state."""
        kf = self._killfeed_cfg()
        kf["width"] = max(KF_MIN_WIDTH, min(
            KF_MAX_WIDTH, _as_int(kf.get("width"), KF_DEFAULT_WIDTH)))
        self.cfg.save()
        if kf.get("enabled"):
            self._service_killfeed()
        # применить mode/max/scope-фильтры к пулу сразу
        self._apply_killfeed_updates()
        self.render()
        self._write_launcher_state()

    def _apply_colors(self) -> None:
        """Сохранить цвета панелей и синхронизировать state."""
        self._colors_cfg()
        self.cfg.save()
        self.render()
        self._write_launcher_state()

    def set_heatmap_enabled(self, value: bool) -> None:
        """Включить/выключить тепловую карту (config.heatmap.enabled).

        Включение сразу запускает fetch (если есть cookie), выключение — нет:
        in-flight ответ отбрасывается, кэш и state очищаются, чтобы оверлей
        не рисовал устаревшие пятна. Настройка сохраняется в config.json.
        """
        value = bool(value)
        self._heatmap_cfg()["enabled"] = value
        self.cfg.save()
        self._dbg(f"heatmap: {'on' if value else 'off'}")
        if value:
            self._service_heatmap(force=True)
        else:
            self._reset_heatmap_state()
        self.render()
        self._write_launcher_state()

    def refresh_heatmap(self) -> None:
        """Принудительно обновить тепловую карту (команда refresh_heatmap)."""
        if not self._heatmap_cfg().get("enabled"):
            return
        with self._heat_lock:
            if self._heat_loading:
                return  # текущий запрос сам обновит state
            self._heat_next_at = 0.0
        self._service_heatmap(force=True)
        self.render()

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
        # game_only: F8 is an in-game show/hide hotkey. Outside the focused
        # game it must not toggle the state (so returning to the game does not
        # unexpectedly turn the minimap/HUD on or off). The launcher CTA still
        # works to pre-arm the map for the next game session.
        if bool(self.ui.get("game_only")) and not self._big_mode \
                and not self._edit_mode and not self._game_foreground():
            self._dbg("toggle_visible ignored: game_only, game not foreground")
            return
        if self.map_started:
            self._stop_map()
        else:
            self._start_map()

    def set_interactive(self, value: bool) -> None:
        value = bool(value)
        if value and bool(self.ui.get("game_only")) and not self._edit_mode \
                and not self._game_foreground():
            self._dbg("interactive ignored: game_only, game not foreground")
            return
        was = bool(self._edit_mode)
        self._edit_mode = value
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        if was and not value:
            self._restore_menu_focus()

    def toggle_interactive(self) -> None:
        self._toggle_edit_mode()

    def _toggle_edit_mode(self) -> None:
        if not self._edit_mode and bool(self.ui.get("game_only")) \
                and not self._game_foreground():
            self._dbg("F9 ignored: game_only, game not foreground")
            return
        was = bool(self._edit_mode)
        self._edit_mode = not self._edit_mode
        if self._edit_mode and not self.map_started:
            self.map_started = True
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._write_launcher_preview()
        if was and not self._edit_mode:
            # F9 view mode ended: give focus back to the game (it was in the
            # foreground when F9 was pressed). Keeps keyboard/mouse in game and
            # game_only overlays visible after leaving F9.
            self._restore_menu_focus()

    def _hotkey_edit_mode(self) -> None:
        if not self._edit_mode and bool(self.ui.get("game_only")) \
                and not self._game_foreground():
            self._dbg("F9 ignored: game_only, game not foreground")
            return
        if not self.map_started:
            self._start_map()
        self._toggle_edit_mode()

    def _toggle_map_from_launcher(self) -> None:
        if self.map_started:
            self._stop_map()
        else:
            self._start_map()

    def resize(self, delta: int) -> None:
        new = max(MAP_MIN_SIZE, min(MAP_MAX_SIZE, self.size + delta))
        if new == self.size:
            return
        self.size = new
        self.cfg.data["size"] = self.size
        x, y = self._map_pos()
        self.cfg.data["x"], self.cfg.data["y"] = x, y
        self.cfg.save()
        self.render()
        self._write_launcher_state()

    def zoom_by(self, direction: float, menu: Optional[bool] = None) -> None:
        """Зум +/-: в меню (big_mode) — menu_zoom, иначе zoom миникарты."""
        menu = self._target_menu(menu)
        factor = self.ZOOM_STEP if direction > 0 else 1.0 / self.ZOOM_STEP
        if menu:
            new = max(1.0, min(self.MAX_ZOOM, self.menu_zoom * factor))
            if abs(new - self.menu_zoom) < 1e-6:
                return
            self.menu_zoom = new
            self.menu_pan = None
            self.cfg.data["menu_zoom"] = new
        else:
            new = max(1.0, min(self.MAX_ZOOM, self.zoom * factor))
            if abs(new - self.zoom) < 1e-6:
                return
            self.zoom = new
            self.pan = None
            self.cfg.data["zoom"] = new
        self.cfg.save()
        self.render()

    def pan_map(self, dx: float, dy: float,
                menu: Optional[bool] = None) -> None:
        """Сдвиг вида карты в пикселях экрана (drag мышью).

        menu=True — панорама меню; menu=False/None вне меню — миникарта/F9.
        """
        menu = self._target_menu(menu)
        try:
            dx = float(dx)
            dy = float(dy)
        except (TypeError, ValueError):
            return
        left, top, z = self._view(menu)
        if z <= 1.001 or (abs(dx) < 1e-6 and abs(dy) < 1e-6):
            return  # на весь экран панорамировать нечего
        span = 1.0 / z
        size = max(1, self.size)
        next_left = min(max(left - dx / (z * size), 0.0), 1.0 - span)
        next_top = min(max(top - dy / (z * size), 0.0), 1.0 - span)
        if abs(next_left - left) < 1e-6 and abs(next_top - top) < 1e-6:
            return
        if menu:
            self.menu_pan = (next_left, next_top)
            self.menu_follow = False
        else:
            self.pan = (next_left, next_top)
            self.follow = False
        self._mark_view_dirty(menu)
        self.render()

    def zoom_map(self, delta: float, sx: Optional[float] = None,
                 sy: Optional[float] = None,
                 menu: Optional[bool] = None) -> None:
        """Колесо мыши; при наличии координат — зум в точку.

        Цель (миникарта/меню) — по menu, иначе по self._big_mode.
        """
        menu = self._target_menu(menu)
        try:
            delta = float(delta)
        except (TypeError, ValueError):
            return
        if abs(delta) < 1e-6:
            return
        left, top, z = self._view(menu)
        new_z = max(ZOOM_MIN, min(self.MAX_ZOOM, z * (self.ZOOM_STEP ** delta)))
        if abs(new_z - z) < 1e-6:
            return
        new_pan: Optional[Tuple[float, float]] = None
        if new_z > 1.001:
            span = 1.0 / new_z
            size = max(1, self.size)
            if sx is not None and sy is not None:
                px = min(max(float(sx), 0.0), float(size))
                py = min(max(float(sy), 0.0), float(size))
            else:
                px = py = size / 2.0
            fx = left + px / (z * size)
            fy = top + py / (z * size)
            next_left = min(max(fx - px / size * span, 0.0), 1.0 - span)
            next_top = min(max(fy - py / size * span, 0.0), 1.0 - span)
            new_pan = (next_left, next_top)
        if menu:
            self.menu_zoom = new_z
            self.menu_pan = new_pan
            self.menu_follow = False
        else:
            self.zoom = new_z
            self.pan = new_pan
            self.follow = False
        self._mark_view_dirty(menu)
        self.render()

    def set_view(self, left: float, top: float, zoom: float,
                 menu: Optional[bool] = None) -> None:
        """Полный (left, top, zoom) от Electron — истина для выбранного вида.

        menu=True — вид меню; menu=False/None вне меню — миникарта/F9.
        Идемпотентно: одинаковый триплет не трогает config/state (Electron
        шлёт его до ~60 раз/с). Окно карты (x/y/size) не двигается.
        """
        menu = self._target_menu(menu)
        try:
            z = max(1.0, min(self.MAX_ZOOM, float(zoom)))
            span = 1.0 / z
            left = min(max(float(left), 0.0), 1.0 - span)
            top = min(max(float(top), 0.0), 1.0 - span)
        except (TypeError, ValueError):
            return
        current_left, current_top, current_zoom = self._view(menu)
        if (abs(z - current_zoom) < 1e-6
                and abs(left - current_left) < 1e-6
                and abs(top - current_top) < 1e-6):
            return
        new_pan = None if z <= 1.001 else (left, top)
        if menu:
            self.menu_zoom = z
            self.menu_pan = new_pan
            self.menu_follow = False
        else:
            self.zoom = z
            self.pan = new_pan
            self.follow = False
        self._mark_view_dirty(menu)
        self.render()

    def _mark_view_dirty(self, menu: Optional[bool] = None) -> None:
        """Запомнить вид и отложить сохранение config (drag/wheel ~60 Гц)."""
        target = self._target_menu(menu)
        self._view_dirty = True
        if target:
            self.cfg.data["menu_zoom"] = round(float(self.menu_zoom), 6)
            self.cfg.data["menu_follow"] = bool(self.menu_follow)
        else:
            self.cfg.data["zoom"] = round(float(self.zoom), 6)
            self.cfg.data["follow"] = bool(self.follow)

    def _save_view_if_needed(self, force: bool = False) -> None:
        if not self._view_dirty:
            return
        now = time.time()
        if not force and now - self._view_saved_at < 0.7:
            return
        self._view_dirty = False
        self._view_saved_at = now
        self.cfg.save()

    def zoom_at(self, direction: float, sx: float, sy: float,
                menu: Optional[bool] = None) -> None:
        """Зум в точку под курсором: она остаётся на месте."""
        menu = self._target_menu(menu)
        left, top, z = self._view(menu)
        factor = self.ZOOM_STEP if direction > 0 else 1.0 / self.ZOOM_STEP
        new_z = max(1.0, min(self.MAX_ZOOM, z * factor))
        if abs(new_z - z) < 1e-6:
            return
        size = max(1, int(self.size))
        sx = min(max(sx, 0.0), float(size))
        sy = min(max(sy, 0.0), float(size))
        new_pan: Optional[Tuple[float, float]] = None
        if new_z > 1.001:
            span = 1.0 / new_z
            fx = left + sx / (z * size)
            fy = top + sy / (z * size)
            nl = min(max(fx - sx / size * span, 0.0), 1.0 - span)
            nt = min(max(fy - sy / size * span, 0.0), 1.0 - span)
            new_pan = (nl, nt)
        if menu:
            self.menu_zoom = new_z
            self.menu_pan = new_pan
            self.cfg.data["menu_zoom"] = new_z
            self.cfg.data["menu_follow"] = bool(self.menu_follow)
        else:
            self.zoom = new_z
            self.pan = new_pan
            self.cfg.data["zoom"] = new_z
        self.cfg.save()
        self.render()

    def toggle_follow(self, menu: Optional[bool] = None) -> None:
        """Слежение за собой: в меню — menu_follow, иначе follow миникарты."""
        menu = self._target_menu(menu)
        if menu:
            self.menu_follow = not self.menu_follow
            self.menu_pan = None
            self.cfg.data["menu_follow"] = self.menu_follow
            on = self.menu_follow
        else:
            self.follow = not self.follow
            self.pan = None
            self.cfg.data["follow"] = self.follow
            on = self.follow
        self.cfg.save()
        self._notice("Слежение за собой: " + ("вкл" if on else "выкл"), 2)
        self.render()

    def toggle_big_map(self) -> None:
        """M — большая интерактивная карта.

        Открыть можно в игре, а также при видимом оверлее/лаунчере: M работает
        из лаунчера и при видимой карте даже без процесса игры. Обычное
        закрытие возвращает фокус игре (см. _restore_menu_focus), чтобы при
        game_only миникарта снова стала активной; закрытие ради редактора
        фокус не трогает.
        """
        try:
            if self._editor_open and not self._big_mode:
                # GUI-редактор уже владеет экраном: меню поверх него не
                # открываем, иначе после «Готово» оно останется открытым
                return
            # game_only ("Только в активном окне игры"): the menu is strictly
            # an in-game overlay. It can only be opened while the game window
            # is foreground; no game / no focus => no menu. When the setting
            # is off, the earlier broad opening rules (launcher/map/process)
            # remain in effect.
            if not self._big_mode:
                if bool(self.ui.get("game_only")):
                    if not self._game_foreground():
                        self._dbg("big map open ignored: game_only, game not foreground")
                        return
                elif (not self._game_foreground()
                        and not self._game_process_running()
                        and not self._launcher_visible
                        and not self._map_visible
                        and not self._hud_visible):
                    return
            left, top, right, bottom = work_area()
            if self._big_saved is None:
                x, y = self._map_pos()
                self._big_saved = (self.size, x, y)
                # foreground до открытия меню: если окно игры при закрытии не
                # найдётся, вернём фокус хотя бы ему (лаунчер/рабочий стол)
                try:
                    self._big_prev_hwnd = int(
                        ctypes.windll.user32.GetForegroundWindow() or 0)
                except Exception:
                    self._big_prev_hwnd = 0
                side = int(min(right - left, bottom - top) * 0.90)
                self.size = max(240, side)
                height = self._win_height()
                if height > bottom - top - 40:
                    self.size = max(240, self.size - (height - (bottom - top - 40)))
                    height = self._win_height()
                x = left + (right - left - self.size) // 2
                y = top + (bottom - top - height) // 2
                self._big_mode = True
                self._big_opened_at = time.time()
                self._big_guard_at = 0.0
            else:
                self.size, x, y = self._big_saved
                self._big_saved = None
                self._big_mode = False
                self._reset_ui_typing("big map closed")
                self._big_pos = None
                self._geom_lock_until = time.time() + 1.2
                self._edit_mode = False
                self._big_opened_at = 0.0
                self._big_guard_at = 0.0
                # Normal close (M / ВЫХОД): focus is being handed back to the
                # game. Treat it as "was in game" so the minimap/HUD do not
                # flicker off while _restore_menu_focus completes.
                self._game_was_fg = True
                height = self._win_height()
                y = min(y, max(top, bottom - height))
            x, y = self._clamp_map(x, y, self.size)
            if self._big_mode:
                self._big_pos = (int(x), int(y))
            # Большая карта не сохраняет свои размеры/позицию в конфиг:
            # при выходе возвращается прежнее положение из памяти.
            if not self._big_mode:
                self.cfg.data["size"] = self.size
                self.cfg.data["x"] = x
                self.cfg.data["y"] = y
                self.cfg.save()
                # Закрытие меню сбрасывает «Паркинг»: иначе миникарта осталась
                # бы без союзников и с белыми метками сохранённых дино.
                self._reset_parked_on_menu_close()
            self._update_visibility()
            self.render()
            self._write_launcher_state()
            if self._big_mode:
                # Electron показывает/ресайзит окно; фокус возвращаем чуть позже,
                # иначе камера игры продолжает двигаться до клика мышью
                self._kick_big_map_focus()
            else:
                # Обычное закрытие меню (не редактор): вернуть фокус игре,
                # чтобы она снова стала foreground, получила ввод и при
                # game_only миникарта вернулась без ожидания hide_delay.
                self._restore_menu_focus()
        except Exception as exc:
            self._dbg(f"big map fail: {exc}")

    def dismiss_big_map(self, reason: str = "") -> bool:
        """Принудительно закрыть меню при потере игры/фокуса в game_only.

        В отличие от обычного закрытия (M / ВЫХОД) НЕ возвращает фокус игре:
        пользователь уже переключился в другое окно/приложение или игра
        закрылась, поэтому фокус не перехватываем. При game_only карта после
        этого скрывается сразу (hide_delay не ждём).
        """
        if not self._big_mode:
            self._reset_ui_typing("menu dismiss ignored")
            return False
        try:
            left, top, right, bottom = work_area()
        except Exception:
            left, top, right, bottom = 0, 0, 1920, 1080
        saved = self._big_saved
        self._big_saved = None
        self._big_mode = False
        self._big_pos = None
        self._edit_mode = False
        self._big_opened_at = 0.0
        self._big_guard_at = 0.0
        self._big_prev_hwnd = 0
        self._game_was_fg = False
        self._focus_restore_gen = int(
            getattr(self, "_focus_restore_gen", 0) or 0) + 1
        self._geom_lock_until = time.time() + 1.2
        self._reset_ui_typing("menu dismissed")
        side = int(getattr(self, "size", 360))
        x, y = self._map_pos()
        if isinstance(saved, (tuple, list)) and len(saved) == 3:
            try:
                side, x, y = int(saved[0]), int(saved[1]), int(saved[2])
            except (TypeError, ValueError):
                pass
        self.size = max(240, side)
        height = self._win_height()
        y = min(y, max(top, bottom - height))
        x, y = self._clamp_map(x, y, self.size)
        self.cfg.data["size"] = self.size
        self.cfg.data["x"] = int(x)
        self.cfg.data["y"] = int(y)
        self.cfg.save()
        self._reset_parked_on_menu_close()
        # Immediate hide: if the game is not foreground any more, the menu
        # and the minimap must disappear without the 1.5 s hide_delay.
        self._hide_at = time.time() - 1.0
        self._update_visibility()
        self.render()
        self._write_launcher_state()
        self._dbg(f"big map dismissed ({reason or 'focus lost'})")
        return True

    def _guard_game_only_menu(self) -> None:
        """В game_only меню живёт только пока игра запущена и в игре/меню фокус.

        Страховка на случай, если Electron-blur не сработал (например, игру
        закрыли, пока меню было в фокусе). Если foreground — чужое окно
        (не игра и не наше меню) или процесс игры исчез — закрываем меню без
        возврата фокуса.
        """
        if not self._big_mode or not bool(self.ui.get("game_only")):
            return
        if self._editor_open:
            return
        now = time.time()
        if now - self._big_opened_at < 1.2:
            return
        if now - self._big_guard_at < 0.35:
            return
        self._big_guard_at = now
        try:
            if not self._game_process_running():
                self.dismiss_big_map("game process not running")
                return
            user32 = ctypes.windll.user32
            fg = int(user32.GetForegroundWindow() or 0)
            if not fg:
                return
            if self._game_foreground():
                return
            menu_hwnd = find_top_window(BIG_MAP_WINDOW_TITLE)
            if menu_hwnd and fg == int(menu_hwnd):
                return
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(fg, ctypes.byref(pid))
            exe = process_exe_name(pid.value)
            # Not the game and not the menu window: the user switched to
            # another app/window (desktop, browser, Discord, launcher...).
            # In game_only the menu is only for the focused game.
            self.dismiss_big_map(f"foreground left game ({exe or 'other'})")
        except Exception as exc:
            self._dbg(f"game_only menu guard: {exc}")

    def _reset_parked_on_menu_close(self) -> None:
        """Вернуть обычный режим миникарты при закрытии меню/большой карты.

        Вызывается только из путей закрытия меню (toggle_big_map closing,
        close_big_map, _close_big_map_for_editor). set_parked_mode(False) не
        открывает меню обратно и не трогает _big_mode — рекурсии нет.
        """
        self._reset_ui_typing("menu closed")
        if getattr(self, "_parked_mode", False):
            self.set_parked_mode(False)

    # -- подавление глобальных хоткеев при вводе текста ---------------------- #

    def _reset_ui_typing(self, reason: str = "") -> None:
        """Сбросить runtime-флаг «пользователь печатает» (в config не пишется)."""
        if getattr(self, "_ui_typing", False):
            self._ui_typing = False
            self._dbg(f"ui typing: off ({reason})" if reason
                      else "ui typing: off")

    def set_ui_typing(self, value: object) -> bool:
        """Команда set_typing {value}: подавить глобальные хоткеи на время ввода.

        Пока флаг True, _poll_hotkeys не выполняет действий (M/Y/F8/F9/F12/F1/
        +/-/F10 и т.д.), но продолжает обновлять _prev, чтобы зажатая клавиша
        не сработала после отпускания/снятия флага. Сбрасывается при закрытии
        меню/редактора, скрытии лаунчера и выходе.
        """
        if isinstance(value, str):
            new = value.strip().lower() in ("1", "true", "yes", "on",
                                            "да", "вкл")
        else:
            new = bool(value)
        old = bool(getattr(self, "_ui_typing", False))
        self._ui_typing = new
        if new != old:
            self._dbg(f"ui typing: {'on' if new else 'off'}")
        return new

    def request_big_map_focus(self) -> bool:
        """Команда focus_big_map {}: повторно забрать фокус окну меню.

        Работает только при открытом меню (big_mode) и закрытом редакторе;
        воркер сам прекращает попытки при закрытии меню/выходе. Если прошлая
        попытка ещё идёт, _kick_big_map_focus не плодит второй поток.
        """
        if self._quitting or self._editor_open or not self._big_mode:
            self._dbg(
                f"focus_big_map ignored: big_mode={bool(self._big_mode)} "
                f"editor={bool(self._editor_open)}")
            return False
        self._kick_big_map_focus()
        return True

    def _kick_big_map_focus(self) -> None:
        """Запустить фоновую попытку сделать окно большой карты foreground."""
        if sys.platform != "win32":
            return
        if getattr(self, "_quitting", False) or \
                getattr(self, "_editor_open", False):
            return
        if not getattr(self, "_big_mode", False):
            return  # меню не открыто — фокусировать нечего
        if getattr(self, "_focus_worker_running", False):
            return  # предыдущая попытка ещё возится — не плодим потоки
        # флаг ставим ДО старта потока: два быстрых вызова (открытие меню +
        # focus_big_map от Electron) не должны запустить два воркера
        self._focus_worker_running = True
        try:
            threading.Thread(target=self._focus_big_map_worker,
                             name="big-map-focus", daemon=True).start()
        except Exception as exc:
            self._focus_worker_running = False
            self._dbg(f"big map focus: thread start failed: {exc}")

    def _focus_big_map_worker(self) -> None:
        """Дождаться окна «GenomaMap Overlay Map» и отобрать фокус у игры.

        Windows не даёт чужому процессу просто так SetForegroundWindow —
        обходим через AttachThreadInput к потоку текущего foreground-окна.
        Попыток много и они растянуты (~5 с суммарно: BIG_MAP_FOCUS_DELAYS):
        Electron может создавать/показывать окно с задержкой, особенно при
        game_only и без запущенного процесса игры. Если окно уже foreground —
        не дёргаем Win32 повторно. Останавливаемся, если приложение выходит,
        меню закрыли или открыт редактор. Успех логируем один раз и выходим.
        """
        self._focus_worker_running = True
        delays = tuple(getattr(self, "BIG_MAP_FOCUS_DELAYS", ()) or ())
        if not delays:
            delays = tuple(type(self).BIG_MAP_FOCUS_DELAYS)
        try:
            for attempt, delay in enumerate(delays, start=1):
                try:
                    time.sleep(max(0.0, float(delay)))
                except (TypeError, ValueError):
                    time.sleep(0.1)
                if self._quitting or not self._big_mode or self._editor_open:
                    return  # карту уже закрыли/выходим — фокус не воруем
                hwnd = 0
                try:
                    hwnd = int(find_top_window(BIG_MAP_WINDOW_TITLE) or 0)
                except Exception as exc:
                    self._dbg(
                        f"big map focus: find failed, try {attempt}: {exc}")
                if not hwnd:
                    self._dbg(
                        f"big map focus: window not found, try {attempt}")
                    continue
                # окно уже в фокусе — не трогаем SetForegroundWindow/Attach
                try:
                    current = int(
                        ctypes.windll.user32.GetForegroundWindow() or 0)
                except Exception:
                    current = 0
                if current == hwnd:
                    self._dbg(
                        f"big map focus: ok (already foreground), "
                        f"try {attempt}")
                    return
                exc_msg = ""
                try:
                    focused = bool(force_window_foreground(hwnd))
                except Exception as exc:
                    focused = False
                    exc_msg = str(exc)
                if focused:
                    self._dbg(f"big map focus: ok, try {attempt}")
                    return
                if exc_msg:
                    self._dbg(
                        f"big map focus: failed, try {attempt}: {exc_msg}")
                else:
                    self._dbg(f"big map focus: failed, try {attempt}")
            self._dbg("big map focus: giving up")
        finally:
            self._focus_worker_running = False

    # Задержки попыток вернуть фокус игре после обычного закрытия меню (сек).
    MENU_FOCUS_RESTORE_DELAYS = (0.03, 0.08, 0.15, 0.25, 0.4, 0.6)

    def _restore_menu_focus(self) -> None:
        """Вернуть фокус окну игры после обычного закрытия меню (не редактор).

        Цель — видимое окно игры (find_game_window), иначе foreground,
        запомненный до открытия меню. Несколько попыток в фоновом потоке:
        Electron может прятать окно меню и отдавать фокус не сразу. Поток
        останавливается, если приложение закрывают, меню снова открыто или
        начата более новая попытка восстановления.
        """
        prev = int(getattr(self, "_big_prev_hwnd", 0) or 0)
        self._big_prev_hwnd = 0
        try:
            target = int(find_game_window() or 0) or prev
        except Exception:
            target = prev
        self._focus_restore_gen = int(
            getattr(self, "_focus_restore_gen", 0) or 0) + 1
        gen = self._focus_restore_gen
        if not target:
            self._dbg("menu focus restore: no target window")
            return
        if sys.platform != "win32":
            return
        try:
            threading.Thread(target=self._restore_menu_focus_worker,
                             args=(target, gen),
                             name="menu-focus-restore", daemon=True).start()
        except Exception as exc:
            self._dbg(f"menu focus restore: thread start failed: {exc}")

    def _restore_menu_focus_worker(self, target: int, gen: int = 0) -> None:
        """Фоново сделать target foreground: несколько попыток с паузами."""
        try:
            for attempt, delay in enumerate(
                    self.MENU_FOCUS_RESTORE_DELAYS, start=1):
                time.sleep(delay)
                if gen and gen != self._focus_restore_gen:
                    return  # начата более новая попытка восстановления
                if self._quitting or self._big_mode:
                    return  # приложение закрывают или меню снова открыто
                try:
                    focused = bool(force_window_foreground(target))
                except Exception:
                    focused = False  # сбой одной попытки — пробуем дальше
                if focused:
                    self._dbg(f"menu focus restore: ok, try {attempt}")
                    return
                self._dbg(f"menu focus restore: failed, try {attempt}")
            self._dbg("menu focus restore: giving up")
        except Exception as exc:
            self._dbg(f"menu focus restore: {exc}")

    def _kick_launcher_focus(self) -> None:
        """Отобрать foreground у игры для окна лаунчера (Insert/F10)."""
        if sys.platform != "win32":
            return
        if getattr(self, "_launcher_focus_running", False):
            return
        try:
            self._launcher_focus_running = True
            threading.Thread(target=self._focus_launcher_worker,
                             name="launcher-focus", daemon=True).start()
        except Exception as exc:
            self._launcher_focus_running = False
            self._dbg(f"launcher focus: thread start failed: {exc}")

    def _focus_launcher_worker(self) -> None:
        delays = (0.08, 0.12, 0.15, 0.20, 0.25)
        try:
            for attempt, delay in enumerate(delays, start=1):
                time.sleep(delay)
                if self._quitting or not self._launcher_visible:
                    return
                hwnd = find_top_window(LAUNCHER_WINDOW_TITLE)
                if not hwnd:
                    self._dbg(f"launcher focus: window not found, try {attempt}")
                    continue
                if force_window_foreground(hwnd):
                    self._dbg(f"launcher focus: ok, try {attempt}")
                    return
                self._dbg(f"launcher focus: failed, try {attempt}")
            self._dbg("launcher focus: giving up")
        finally:
            self._launcher_focus_running = False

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
        self._spawn_live_threads(live, generation)
        self._start_killfeed()
        # тепловая карта не зависит от map_started/меню: тянем сразу, как
        # только есть cookie (при включённой настройке)
        self._service_heatmap(force=True)
        # аккаунт/чаты и рынок: первый fetch сразу после логина/старта
        self._service_account(force_profile=True, force_chats=True)
        self._service_market(force=True)

    def _spawn_live_threads(self, live: dict, generation: int) -> None:
        """Запустить недостающие live/vitals-потоки (флаги против дублей)."""
        if not self._live_thread_running:
            self._live_thread_running = True
            threading.Thread(target=self._live_loop,
                             args=(dict(live), generation),
                             daemon=True).start()
        if not self._vitals_thread_running:
            self._vitals_thread_running = True
            threading.Thread(target=self._vitals_loop,
                             args=(dict(live), generation),
                             daemon=True).start()

    def _service_live(self) -> None:
        """Гарантировать живой live/vitals-опрос (cookie/login/потеря потока)."""
        if self._quitting:
            return
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            return
        if not live.get("enabled") or not str(live.get("cookie") or "").strip():
            return
        if self._live_stop.is_set():
            return
        if not self._live_thread_running or not self._vitals_thread_running:
            self._dbg("live: restarting missing threads")
        self._spawn_live_threads(live, self._live_gen)

    def _restart_live(self) -> None:
        """Перезапустить live-потоки с новым cookie без перезапуска приложения."""
        try:
            self._live_stop.set()
        except Exception:
            pass
        # старые воркеры (аккаунт/чаты/рынок) должны увидеть смену поколения
        self._live_gen += 1
        # другой cookie/сервер: старые cells тепловой карты невалидны, а
        # in-flight ответ должен быть отброшен
        self._reset_heatmap_state()
        # другой аккаунт: кэш профиля/чатов/уведомлений и рынка невалиден
        self._reset_account_state()
        self._reset_market_state()
        # новый cookie может быть другим аккаунтом: сбрасываем кэш скоупа
        self._kf_thread_running = False
        with self._kf_lock:
            self._kills = []
            self._kf_last_id = 0
            self._kf_self_id = ""
            self._kf_friend_ids = set()
        self._kf_self_at = 0.0
        self._kf_friends_at = 0.0
        self._live_stop = threading.Event()
        self.start_live()

    def _server_loop(self) -> None:
        live = self.cfg.data.get("live") or {}
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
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
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        try:
            while not stop.is_set():
                if generation != self._live_gen:
                    return
                try:
                    data = self._http_json(
                        base + f"/api/dino/me?t={int(time.time() * 1000)}",
                        headers)
                except Exception:
                    data = None
                with self._live_lock:
                    self._vitals_payload = data
                stop.wait(2.0)
        finally:
            self._vitals_thread_running = False

    # Опрос /api/map/players: 1.2–1.5 с. Настройка live.interval (по умолчанию
    # 3.0 с) больше не растягивает опрос карты: фронтенд интерполирует позиции
    # между тиками, поэтому бэкенд отдаёт свежие координаты не реже ~1.5 с.
    # Остальные циклы не меняются (виталии 2 с, сервер 6 с, киллфид 1.5 с).
    LIVE_PLAYERS_MIN_SECONDS = 1.2
    LIVE_PLAYERS_MAX_SECONDS = 1.5

    @classmethod
    def _live_poll_interval(cls, live: dict) -> float:
        """Интервал опроса игроков: max(1.2, min(configured, 1.5))."""
        configured = _as_float(live.get("interval"), 3.0)
        return max(cls.LIVE_PLAYERS_MIN_SECONDS,
                   min(configured, cls.LIVE_PLAYERS_MAX_SECONDS))

    def _live_loop(self, live: dict, generation: int = 0) -> None:
        stop = self._live_stop
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = {
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            "Referer": base + "/map.html",
            "Cookie": str(live.get("cookie") or ""),
        }
        interval = self._live_poll_interval(live)
        authed = False
        last_me_check = 0.0
        try:
            while not stop.is_set():
                if generation != self._live_gen:
                    return
                try:
                    now = time.time()
                    if not authed or now - last_me_check > 20.0:
                        me = self._http_json(base + "/api/me", headers)
                        last_me_check = now
                        authed = bool(me.get("loggedIn"))
                        if not authed:
                            self._account_verified = False
                            with self._live_lock:
                                self._live_error = "auth"
                                self._live_at = time.time()
                            stop.wait(max(3.0, interval * 2))
                            continue
                        self._account_verified = True
                        self_id = self._extract_steam_id(me)
                        if self_id:
                            self._kf_self_id = self_id
                    data = self._http_json(base + "/api/map/players", headers)
                    with self._live_lock:
                        self._live_payload = data
                        self._live_error = None
                        self._live_at = time.time()
                except Exception:
                    self._account_verified = False
                    with self._live_lock:
                        self._live_error = "net"
                        self._live_at = time.time()
                stop.wait(interval)
        finally:
            self._live_thread_running = False

    @staticmethod
    def _http_json(url: str, headers: dict) -> dict:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    @staticmethod
    def _http_post_json(url: str, headers: dict, payload: dict) -> dict:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        post_headers = dict(headers)
        post_headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=body, headers=post_headers,
                                     method="POST")
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}

    # -- тепловая карта: опрос /api/map/heatmap ----------------------------- #

    def _heatmap_cfg(self) -> dict:
        """Настройки тепловой карты (config v8): enabled, по умолчанию True."""
        cfg = self.cfg.data.get("heatmap")
        if not isinstance(cfg, dict):
            cfg = {}
            self.cfg.data["heatmap"] = cfg
        value = cfg.get("enabled", True)
        cfg["enabled"] = True if value is None else bool(value)
        return cfg

    def _live_cookie(self) -> str:
        """Cookie Genoma из live-секции (без него API отвечает 401)."""
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            return ""
        return str(live.get("cookie") or "").strip()

    def _heatmap_state(self) -> dict:
        """Секция map.heatmap для overlay_state.json.

        enabled — пользовательская настройка; cells отдаём только когда данные
        реально доступны (available), иначе [] — оверлей не рисует устаревшее.
        error — короткая строка по-русски без чисел/кодов.
        """
        enabled = bool(self._heatmap_cfg().get("enabled"))
        with self._heat_lock:
            available = bool(self._heat_available)
            loading = bool(self._heat_loading)
            error = str(self._heat_error or "")
            cells = [list(cell) for cell in self._heat_cells] if available else []
        if not enabled:
            return {"enabled": False, "available": False, "loading": False,
                    "error": "", "cells": []}
        if not available and not loading and not error \
                and not self._live_cookie():
            # до первого тика/запроса без входа сразу показываем причину
            error = HEATMAP_ERROR_AUTH
        return {
            "enabled": True,
            "available": available,
            "loading": loading,
            "error": "" if available else error,
            "cells": cells if available else [],
        }

    @staticmethod
    def _heat_num(value: object) -> Optional[float]:
        """Конечное число из int/float/строки; bool/NaN/inf/мусор -> None."""
        if value is None or isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            number = float(value)
        else:
            text = str(value).strip().replace(",", ".")
            if not text:
                return None
            try:
                number = float(text)
            except (TypeError, ValueError):
                return None
        if not math.isfinite(number):
            return None
        return number

    def _heatmap_cells(self, payload: dict) -> List[List[float]]:
        """cells [{x,y,n}] (мировые координаты) -> [[fx,fy,w], ...].

        fx/fy — доли карты через _world_to_frac (та же калибровка, что у
        игроков), клампятся в 0..1; w = n / 8 в 0..1 — абсолютная шкала
        «примерно игроков»: 1 -> синий, 2 -> бирюзовый, 4 -> жёлто-оранжевый,
        8+ -> красный. Ячейки с неизвестными/битыми координатами
        пропускаются. Формат компактный: [fx, fy, w].
        """
        raw_cells = payload.get("cells")
        if not isinstance(raw_cells, list):
            return []
        peak = self._heat_num(payload.get("peak"))
        parsed: List[Tuple[float, float, float]] = []
        max_n = 0.0
        for item in raw_cells:
            if not isinstance(item, dict):
                continue
            wx = self._heat_num(item.get("x"))
            wy = self._heat_num(item.get("y"))
            weight_n = self._heat_num(item.get("n"))
            if wx is None or wy is None or weight_n is None:
                continue
            frac = self._world_to_frac(wx, wy)
            if not frac or len(frac) != 2:
                continue
            fx, fy = float(frac[0]), float(frac[1])
            if not (math.isfinite(fx) and math.isfinite(fy)):
                continue
            fx = min(max(fx, 0.0), 1.0)
            fy = min(max(fy, 0.0), 1.0)
            weight_n = max(weight_n, 0.0)
            parsed.append((fx, fy, weight_n))
            if weight_n > max_n:
                max_n = weight_n
        if not parsed:
            return []
        out: List[List[float]] = []
        for fx, fy, weight_n in parsed:
            weight = min(max(weight_n / HEATMAP_MAX_PEOPLE, 0.0), 1.0)
            out.append([round(fx, 5), round(fy, 5), round(weight, 5)])
        return out

    @staticmethod
    def _heatmap_refresh_delay(payload: object) -> float:
        """Пауза до следующего опроса: ~45 с; nextInSec сервера — в 30..120 с."""
        delay = HEATMAP_REFRESH_SECONDS
        if isinstance(payload, dict):
            nxt = MinimapBackend._heat_num(payload.get("nextInSec"))
            if nxt is not None:
                delay = min(max(nxt, HEATMAP_MIN_REFRESH_SECONDS),
                            HEATMAP_MAX_REFRESH_SECONDS)
        return delay

    def _reset_heatmap_state(self) -> None:
        """Сбросить кэш/state тепловой карты и отбросить in-flight запрос."""
        with self._heat_lock:
            self._heat_fetch_gen += 1
            self._heat_loading = False
            self._heat_available = False
            self._heat_error = ""
            self._heat_cells = []
            self._heat_next_at = 0.0
            self._heat_logged_error = None

    def _service_heatmap(self, force: bool = False) -> None:
        """Запустить фоновую загрузку /api/map/heatmap, если пора.

        Только при heatmap.enabled и наличии cookie; при выключенной карте
        или без входа сеть не дёргаем. Повторный запрос — не чаще, чем раз в
        _heat_next_at (обычно ~45 с после ответа), force=True — сразу
        (включение тумблера, refresh_heatmap, старт/смена cookie).
        """
        if self._quitting:
            return
        if not self._heatmap_cfg().get("enabled"):
            return
        if not self._live_cookie():
            # Без cookie сервер всё равно ответит 401 — показываем причину
            # сразу и не тратим запросы; in-flight ответ отбрасываем.
            with self._heat_lock:
                self._heat_fetch_gen += 1
                self._heat_loading = False
                self._heat_available = False
                self._heat_cells = []
                self._heat_error = HEATMAP_ERROR_AUTH
                self._heat_next_at = 0.0
            return
        now = time.monotonic()
        with self._heat_lock:
            if self._heat_loading:
                return
            if not force and now < self._heat_next_at:
                return
            self._heat_loading = True
            self._heat_fetch_gen += 1
            generation = self._heat_fetch_gen
        live = self.cfg.data.get("live")
        try:
            threading.Thread(target=self._heatmap_worker,
                             args=(dict(live or {}), generation),
                             name="heatmap-fetch", daemon=True).start()
        except Exception as exc:
            # Поток не стартовал — снимаем loading, чтобы тик попробовал снова.
            with self._heat_lock:
                if generation == self._heat_fetch_gen:
                    self._heat_loading = False
                    self._heat_available = False
                    self._heat_error = HEATMAP_ERROR_NET
                    self._heat_next_at = time.monotonic() + HEATMAP_RETRY_SECONDS
            self._dbg(f"heatmap: thread start failed: {exc}")

    def _heatmap_worker(self, live: dict, generation: int) -> None:
        """GET /api/map/heatmap -> нормализованные cells или короткая ошибка."""
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        cells: Optional[List[List[float]]] = None
        error = ""
        delay = HEATMAP_REFRESH_SECONDS
        payload: object = None
        try:
            payload = self._http_json(base + "/api/map/heatmap", headers)
        except urllib.error.HTTPError as exc:
            error = HEATMAP_ERROR_AUTH if exc.code in (401, 403) \
                else HEATMAP_ERROR_UNAVAILABLE
        except Exception:
            error = HEATMAP_ERROR_NET
        if not error:
            if not isinstance(payload, dict) or payload.get("ok") is False \
                    or payload.get("enabled") is False:
                error = HEATMAP_ERROR_UNAVAILABLE
            else:
                try:
                    cells = self._heatmap_cells(payload)
                    delay = self._heatmap_refresh_delay(payload)
                except Exception:
                    cells = None
                    error = HEATMAP_ERROR_UNAVAILABLE
        finished = time.monotonic()
        log_line = ""
        with self._heat_lock:
            if generation != self._heat_fetch_gen:
                return  # устаревший ответ (выключили/сменили cookie/сервер)
            if not self._heatmap_cfg().get("enabled"):
                self._heat_loading = False
                self._heat_available = False
                self._heat_error = ""
                self._heat_next_at = 0.0
                return
            self._heat_at = finished
            if cells is not None:
                self._heat_cells = cells
                self._heat_available = True
                self._heat_error = ""
                self._heat_next_at = finished + delay
                if self._heat_logged_error is not None:
                    # пишем в лог только восстановление после ошибки
                    self._heat_logged_error = None
                    log_line = f"heatmap: ok, cells={len(cells)}"
            else:
                self._heat_available = False
                self._heat_error = error or HEATMAP_ERROR_UNAVAILABLE
                self._heat_next_at = finished + HEATMAP_RETRY_SECONDS
                if self._heat_logged_error != self._heat_error:
                    # без спама: одна строка на смену текста ошибки
                    self._heat_logged_error = self._heat_error
                    log_line = f"heatmap: error {self._heat_error}"
            # loading снимаем до render, но всё ещё под RLock: overlay_state
            # пишется с уже актуальным loading=False, а основной поток/тесты
            # не видят loading=False, пока запись не завершена.
            self._heat_loading = False
            try:
                self.render()
            except Exception:
                pass
        if log_line:
            self._dbg(log_line)

    # -- killfeed: опрос API ------------------------------------------------ #

    def _start_killfeed(self) -> None:
        """Запустить поток килл-фида, если включено и есть cookie."""
        if self._quitting or self._kf_thread_running:
            return
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            return
        if not live.get("enabled") or not str(live.get("cookie") or "").strip():
            return
        if not self._killfeed_cfg().get("enabled"):
            return
        if self._live_stop.is_set():
            return
        self._kf_thread_running = True
        generation = self._live_gen
        threading.Thread(target=self._killfeed_loop,
                         args=(dict(live), generation), daemon=True).start()

    def _service_killfeed(self) -> None:
        """Гарантировать живой поток килл-фида (включили/появился cookie)."""
        if self._quitting:
            return
        self._start_killfeed()

    @staticmethod
    def _extract_steam_id(payload: object) -> str:
        """steamId из /api/me (поле может лежать в player/user/profile)."""
        keys = ("steamId", "steamid", "steam_id", "steamID")

        def search(node: object, depth: int = 0) -> str:
            if depth > 3:
                return ""
            if isinstance(node, dict):
                for key in keys:
                    value = node.get(key)
                    if isinstance(value, (str, int)) and str(value).strip():
                        return str(value).strip()
                for value in node.values():
                    if isinstance(value, dict):
                        found = search(value, depth + 1)
                        if found:
                            return found
            return ""

        return search(payload)

    @staticmethod
    def _extract_friend_ids(payload: object) -> set:
        """id друзей из /api/friends: friends/items/list или плоский список."""
        out: set = set()
        id_keys = ("steamId", "steamid", "steam_id", "steamID",
                   "friendId", "friend_id", "id")

        def add(item: object) -> None:
            if isinstance(item, (str, int)) and str(item).strip():
                out.add(str(item).strip())
                return
            if not isinstance(item, dict):
                return
            for key in id_keys:
                value = item.get(key)
                if isinstance(value, (str, int)) and str(value).strip():
                    out.add(str(value).strip())
                    return
            for key in ("player", "friend", "user", "profile"):
                nested = item.get(key)
                if isinstance(nested, dict):
                    add(nested)
                    return

        def walk(node: object, depth: int = 0) -> None:
            if depth > 3:
                return
            if isinstance(node, list):
                for item in node:
                    add(item)
                return
            if not isinstance(node, dict):
                return
            for key in ("friends", "items", "list", "data", "result", "entries"):
                nested = node.get(key)
                if isinstance(nested, (list, dict)):
                    walk(nested, depth + 1)
            for key in id_keys:
                if isinstance(node.get(key), (str, int)) and str(node[key]).strip():
                    add(node)
                    return

        walk(payload)
        return out

    def _merge_kills(self, kills: list) -> None:
        """Добавить новые убийства (dedupe по id, игнор id <= last)."""
        if not kills:
            return
        now = time.monotonic()
        with self._kf_lock:
            known = {int(entry.get("id") or 0) for entry in self._kills}
            last_id = int(self._kf_last_id or 0)
        fresh: List[dict] = []
        seen: set = set()
        for item in kills:
            entry = self._kf_normalize(item)
            if entry is None:
                continue
            kill_id = int(entry.get("id") or 0)
            if kill_id <= last_id or kill_id in seen or kill_id in known:
                continue
            seen.add(kill_id)
            entry["_recv"] = now
            fresh.append(entry)
        if not fresh:
            return
        fresh.sort(key=lambda entry: entry["id"], reverse=True)
        with self._kf_lock:
            self._kills = (fresh + self._kills)[:200]
            top = max([last_id] + [int(entry["id"]) for entry in fresh])
            self._kf_last_id = top

    def _killfeed_loop(self, live: dict, generation: int = 0) -> None:
        stop = self._live_stop
        base = str(live.get("base_url")
                   or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        interval = 1.5
        authed = False
        with self._kf_lock:
            self._kf_last_id = 0
            self._kf_error = None
        try:
            while not stop.is_set() and not self._quitting:
                if generation != self._live_gen:
                    return
                kf = self._killfeed_cfg()
                if not kf.get("enabled"):
                    with self._kf_lock:
                        self._kills = []
                        self._kf_last_id = 0
                    return
                now = time.time()
                try:
                    if not authed:
                        me = self._http_json(base + "/api/me", headers)
                        if not isinstance(me, dict) or not me.get("loggedIn"):
                            self._account_verified = False
                            with self._kf_lock:
                                self._kills = []
                                self._kf_last_id = 0
                                self._kf_error = "auth"
                            stop.wait(30.0)
                            continue
                        authed = True
                        self._account_verified = True
                        self._kf_self_id = self._extract_steam_id(me)
                        self._kf_self_at = now
                        try:
                            friends = self._http_json(base + "/api/friends",
                                                      headers)
                            self._kf_friend_ids = self._extract_friend_ids(friends)
                            self._kf_friends_at = now
                        except Exception:
                            pass
                    elif now - self._kf_friends_at > 600.0:
                        try:
                            friends = self._http_json(base + "/api/friends",
                                                      headers)
                            self._kf_friend_ids = self._extract_friend_ids(friends)
                            self._kf_friends_at = now
                        except Exception:
                            pass
                    with self._kf_lock:
                        last_id = int(self._kf_last_id or 0)
                    url = base + "/api/killfeed?limit=30"
                    if last_id:
                        url += "&after=%d" % last_id
                    payload = self._http_json(url, headers)
                    kills = payload.get("kills") if isinstance(payload, dict) \
                        else None
                    if isinstance(kills, list):
                        self._merge_kills(kills)
                    with self._kf_lock:
                        self._kf_error = None
                except urllib.error.HTTPError as exc:
                    if exc.code in (401, 403):
                        authed = False
                        with self._kf_lock:
                            self._kills = []
                            self._kf_last_id = 0
                            self._kf_error = "auth"
                        stop.wait(30.0)
                        continue
                    with self._kf_lock:
                        self._kf_error = "net"
                except Exception:
                    with self._kf_lock:
                        self._kf_error = "net"
                stop.wait(interval)
        finally:
            self._kf_thread_running = False

    def _apply_killfeed_updates(self) -> None:
        """Прунинг пула убийств (duration/размер) для тика."""
        kf = self._killfeed_cfg()
        if not kf.get("enabled"):
            with self._kf_lock:
                if self._kills:
                    self._kills = []
                self._kf_last_id = 0
            return
        if str(kf.get("mode") or "time") == "count":
            # count: таймера нет. Фильтры (scope/suicide) — ДО капа;
            # пул обрезаем до max, чтобы старые записи не «воскресли»,
            # если max потом увеличат.
            scope = str(kf.get("scope") or "all")
            with self._kf_lock:
                pool = list(self._kills)
                self_id = self._kf_self_id
                friend_ids = set(self._kf_friend_ids)
            if scope == "me" and not self_id:
                return  # фильтр пока не разрешим — не теряем записи
            if scope == "friends" and not self_id and not friend_ids:
                return
            kept = [entry for entry in pool
                    if self._killfeed_passes(entry, kf, self_id, friend_ids)]
            max_entries = max(KF_MIN_MAX, min(
                KF_MAX_MAX, _as_int(kf.get("max"), 5)))
            kept = kept[:max_entries]
            with self._kf_lock:
                if kept != self._kills:
                    self._kills = kept
            return
        duration = max(KF_MIN_DURATION, min(
            KF_MAX_DURATION, _as_float(kf.get("duration"), 8.0)))
        cutoff = time.monotonic() - max(duration, 20.0)
        with self._kf_lock:
            if self._kills:
                kept = [entry for entry in self._kills
                        if float(entry.get("_recv") or 0.0) >= cutoff]
                if len(kept) != len(self._kills):
                    self._kills = kept[:200]

    # ====================================================================== #
    # Аккаунт / бои / скины / чат / уведомления (task-54)
    # ====================================================================== #

    @staticmethod
    def _empty_combat() -> dict:
        return {"items": [], "totals": {"kills": 0, "deaths": 0},
                "more": False, "error": ""}

    @staticmethod
    def _new_chat_state() -> dict:
        return {"open": False, "id": None, "person": None, "status": "",
                "str": "", "incoming": False, "messages": [], "last": 0,
                "loading": False, "error": "", "sending": False}

    def _render_safe(self) -> None:
        """render() из фонового потока: ошибка записи не должна ронять поток."""
        try:
            self.render()
        except Exception as exc:
            self._dbg(f"render: {exc}")

    def _reset_account_state(self) -> None:
        """Смена cookie/сервера: забыть профиль, чаты, комнату и уведомления.

        Выбранный скин (account.selected_skin) — пользовательская настройка,
        она остаётся. Старые воркеры отбрасываются по generation/seq.
        """
        with self._account_lock:
            self._chat_gen += 1
            self._account_profile = None
            self._account_combat = self._empty_combat()
            self._account_skins = []
            self._account_error = ""
            self._account_loading = False
            self._account_logged_error = None
            self._account_running_seq = 0
            self._chats_items = []
            self._chats_loading = False
            self._chats_error = ""
            self._chats_running_seq = 0
            self._chats_last_error_logged = None
            self._chat = self._new_chat_state()
            self._chat_seen_ids = set()
            self._chat_deciding = False
            self._chat_error_kind = ""
            self._chat_loaded = False
            self._acct_room_running = False
            self._room_running_seq = 0
            self._acct_account_next = 0.0
            self._acct_chats_next = 0.0
            self._acct_room_next = 0.0
            with self._notif_lock:
                self._notif_items = []
                self._notif_ids = set()
                self._notif_keys = set()
                self._chat_seen_fp = None

    # -- настройки уведомлений ---------------------------------------------- #

    def _notify_cfg(self) -> dict:
        cfg = self.cfg.data.get("notifications")
        if not isinstance(cfg, dict):
            cfg = {}
            self.cfg.data["notifications"] = cfg
        cfg["duration"] = _normalize_notify_duration(cfg.get("duration"))
        return cfg

    def _notify_duration(self) -> int:
        return int(self._notify_cfg().get("duration") or NOTIFY_DEFAULT_DURATION)

    def set_notification_duration(self, value: object) -> int:
        """Команда set_notification_duration {value}: 5..120 с, сохранить в config.

        Уже показанные уведомления получают новый ttlMs (от того же createdAt),
        поэтому настройка применяется и к ним; истёкшие сразу убираются.
        """
        duration = _normalize_notify_duration(value)
        self._notify_cfg()["duration"] = duration
        self.cfg.save()
        now_ms = int(time.time() * 1000)
        ttl = duration * 1000
        with self._notif_lock:
            for item in self._notif_items:
                item["ttlMs"] = ttl
            self._prune_notifications_locked(now_ms)
        self._dbg(f"notifications: duration={duration}s")
        self.render()
        return duration

    # -- снимки состояния для overlay_state --------------------------------- #

    def _account_state(self) -> dict:
        with self._account_lock:
            profile = dict(self._account_profile) \
                if isinstance(self._account_profile, dict) else None
            combat_raw = self._account_combat or {}
            combat = {
                "items": [dict(it) for it in (combat_raw.get("items") or [])],
                "totals": dict(combat_raw.get("totals")
                               or {"kills": 0, "deaths": 0}),
                "more": bool(combat_raw.get("more")),
                "error": str(combat_raw.get("error") or ""),
            }
            skins = [dict(s) for s in self._account_skins]
            chats = {
                "loading": bool(self._chats_loading),
                "error": str(self._chats_error or ""),
                "items": [dict(c) for c in self._chats_items],
            }
            chat = dict(self._chat)
            chat["messages"] = [dict(m) for m in (self._chat.get("messages") or [])]
            if isinstance(chat.get("person"), dict):
                chat["person"] = dict(chat["person"])
            return {
                "profile": profile,
                "combat": combat,
                "skins": skins,
                "selected_skin": self._selected_skin,
                "chats": chats,
                "chat": chat,
                # дополнительно к контракту: состояние загрузки/ошибка refresh
                "loading": bool(self._account_loading),
                "error": str(self._account_error or ""),
            }

    def _notifications_state(self) -> dict:
        duration = self._notify_duration()
        with self._notif_lock:
            items = [dict(it) for it in self._notif_items]
        return {"duration": duration, "items": items}

    # -- нормализация данных Genoma ----------------------------------------- #

    @staticmethod
    def _norm_person(raw: object) -> dict:
        data = raw if isinstance(raw, dict) else {}
        return {
            "steamId": str(data.get("steamId") or data.get("steam_id") or ""),
            "personaName": str(data.get("personaName") or "Игрок"),
            "avatar": str(data.get("avatar") or ""),
        }

    def _norm_chat_item(self, raw: object) -> Optional[dict]:
        if not isinstance(raw, dict):
            return None
        chat_id = _opt_number(raw.get("id"))
        if chat_id is None:
            return None
        last_raw = raw.get("last")
        last: Optional[dict] = None
        if isinstance(last_raw, dict):
            last = {
                "text": str(last_raw.get("text") or ""),
                "fromMe": bool(last_raw.get("fromMe")),
                "at": _as_int(last_raw.get("at"), 0),
            }
            if str(last_raw.get("image") or "").strip():
                last["image"] = str(last_raw.get("image"))
        return {
            "id": int(chat_id),
            "status": str(raw.get("status") or ""),
            "incoming": bool(raw.get("incoming")),
            "person": self._norm_person(raw.get("person")),
            "last": last,
            "unread": max(0, _as_int(raw.get("unread"), 0)),
            "lastAt": _as_int(raw.get("lastAt"), 0),
        }

    @staticmethod
    def _norm_message(raw: object) -> Optional[dict]:
        if not isinstance(raw, dict):
            return None
        mid = _opt_number(raw.get("id"))
        if mid is None:
            return None
        item: dict = {
            "id": int(mid),
            "text": str(raw.get("text") or ""),
            "fromMe": bool(raw.get("fromMe")),
            "at": _as_int(raw.get("at"), 0),
        }
        if str(raw.get("image") or "").strip():
            item["image"] = str(raw.get("image"))
        return item

    def _norm_fighter(self, raw: object) -> dict:
        data = raw if isinstance(raw, dict) else {}
        hidden = bool(data.get("hidden"))
        name = str(data.get("name") or "").strip() or "—"
        dino_raw = str(data.get("dino") or "").strip()
        growth = self._kf_growth(data)
        return {
            "steamId": str(data.get("steamId") or data.get("steam_id")
                           or "").strip(),
            "name": name,
            "dino": _dino_ru(dino_raw) if dino_raw else "",
            "growth": int(growth) if growth is not None else 0,
            "level": max(0, _as_int(data.get("level"), 0)),
            "hidden": hidden,
        }

    def _normalize_combat(self, payload: dict, fb_kills: Optional[int],
                          fb_deaths: Optional[int], me_id: str = "") -> dict:
        """Сжать /api/account/combat; type — относительно владельца аккаунта.

        Сырой API помечает 'kill' и убийства, и смерти (где victim — я),
        поэтому type вычисляем сами: victim == я -> 'death' (в т.ч. суицид),
        killer == я -> 'kill', иначе — сырой type (death/kill).
        """
        owner = str(me_id or payload.get("me") or "").strip()
        items: List[dict] = []
        raw_items = payload.get("items")
        if isinstance(raw_items, list):
            for raw in raw_items:
                if not isinstance(raw, dict):
                    continue
                item_id = _opt_number(raw.get("id"))
                if item_id is None:
                    continue
                raw_type = str(raw.get("type") or "").lower()
                killer_id = str((raw.get("killer") or {}).get("steamId")
                                or "") if isinstance(raw.get("killer"), dict) \
                    else ""
                victim_id = str((raw.get("victim") or {}).get("steamId")
                                or "") if isinstance(raw.get("victim"), dict) \
                    else ""
                if owner and victim_id == owner:
                    kind = "death"
                elif owner and killer_id == owner:
                    kind = "kill"
                else:
                    kind = "death" if raw_type == "death" else "kill"
                items.append({
                    "id": int(item_id),
                    "ts": _as_int(raw.get("ts"), 0),
                    "type": kind,
                    "killer": self._norm_fighter(raw.get("killer")),
                    "victim": self._norm_fighter(raw.get("victim")),
                })
        items.sort(key=lambda it: (it["ts"], it["id"]), reverse=True)
        raw_totals = payload.get("totals")
        if not isinstance(raw_totals, dict):
            raw_totals = {}
        kills = _opt_number(raw_totals.get("kills"))
        deaths = _opt_number(raw_totals.get("deaths"))
        if kills is None:
            kills = fb_kills
        if deaths is None:
            deaths = fb_deaths
        return {
            "items": items,
            "totals": {"kills": int(kills) if kills is not None else 0,
                       "deaths": int(deaths) if deaths is not None else 0},
            "more": bool(payload.get("more")),
            "error": "",
        }

    @staticmethod
    def _compose_profile(me: object, overview: object) -> Optional[dict]:
        me_d = me if isinstance(me, dict) else {}
        ov = overview if isinstance(overview, dict) else {}
        if not me_d and not ov:
            return None
        steam_id = str(ov.get("steamId") or me_d.get("steamId") or "").strip()
        persona = str(ov.get("personaName") or me_d.get("personaName")
                      or "").strip()
        avatar = str(ov.get("avatar") or me_d.get("avatar")
                     or me_d.get("avatarCustom") or me_d.get("avatarSteam")
                     or "").strip()
        nick_raw = ov.get("nickColor")
        if nick_raw is None:
            nick_raw = me_d.get("nickColor")
        nick = str(nick_raw).strip() if isinstance(nick_raw, str) else ""
        stats = ov.get("stats") if isinstance(ov.get("stats"), dict) else {}
        kills = _opt_number(stats.get("kills"))
        deaths = _opt_number(stats.get("deaths"))
        playtime = _opt_number(stats.get("playtimeSeconds"))
        claws = _opt_number(ov.get("claws"))
        kills_i = int(kills) if kills is not None else None
        deaths_i = int(deaths) if deaths is not None else None
        kd: Optional[float] = None
        if kills_i is not None and deaths_i not in (None, 0):
            kd = round(kills_i / float(deaths_i), 2)
        return {
            "steamId": steam_id,
            "personaName": persona or "Игрок",
            "avatar": avatar,
            "nickColor": nick or None,
            "kills": kills_i,
            "deaths": deaths_i,
            "kd": kd,
            "playtimeSeconds": int(playtime) if playtime is not None else None,
            "claws": int(claws) if claws is not None else None,
        }

    @staticmethod
    def _hex_list(value: object) -> List[str]:
        if not isinstance(value, list):
            return []
        return [str(c).strip() for c in value
                if isinstance(c, str) and c.strip()]

    def _normalize_skins_catalog(self, payload: dict) -> List[dict]:
        out: List[dict] = []
        raw_skins = payload.get("skins")
        if not isinstance(raw_skins, list):
            raw_skins = payload.get("items") if isinstance(
                payload.get("items"), list) else []
        for raw in raw_skins:
            if not isinstance(raw, dict):
                continue
            sid = str(raw.get("id") or "").strip()
            if not sid:
                continue
            out.append({
                "id": sid,
                "name": str(raw.get("name") or raw.get("title") or sid),
                "rarity": str(raw.get("rarity") or "common"),
                "swatch": self._hex_list(raw.get("swatch")),
                "from": str(raw.get("from") or "catalog"),
                "usesLeft": max(0, _as_int(raw.get("usesLeft"), 0)),
                "usesTotal": max(0, _as_int(raw.get("usesTotal"), 0)),
                "source": "catalog",
            })
        return out

    def _normalize_skins_sub(self, payload: dict) -> List[dict]:
        """Только реально принадлежащие игроку сабскины (mine === True)."""
        out: List[dict] = []
        raw_options = payload.get("options")
        if not isinstance(raw_options, list):
            raw_options = []
        for raw in raw_options:
            if not isinstance(raw, dict) or raw.get("mine") is not True:
                continue
            sid = str(raw.get("id") or "").strip()
            if not sid:
                continue
            colors = self._hex_list(raw.get("colors"))
            swatch = self._hex_list(raw.get("swatch")) or colors
            item: dict = {
                "id": sid,
                "name": str(raw.get("name") or sid),
                "rarity": str(raw.get("rarity") or "common"),
                "swatch": swatch,
                "from": "subskin",
                "source": "subskin",
                "mine": True,
                "chosen": bool(raw.get("chosen")),
                "dino": str(raw.get("dino") or ""),
            }
            if colors:
                item["colors"] = colors
            out.append(item)
        return out

    # -- уведомления: добавление/прунинг ------------------------------------ #

    def _prune_notifications_locked(self, now_ms: Optional[int] = None) -> None:
        """Удалить истёкшие (createdAt + ttlMs < now). Вызывать под _notif_lock."""
        if now_ms is None:
            now_ms = int(time.time() * 1000)
        kept = [it for it in self._notif_items
                if int(it.get("createdAt") or 0) + int(it.get("ttlMs") or 0)
                >= int(now_ms)]
        if len(kept) != len(self._notif_items):
            self._notif_items = kept

    def _add_notification_locked(self, chat_id: int, at: int,
                                 msg_id: Optional[int], person: object,
                                 text: str, image: str = "",
                                 duration: Optional[int] = None,
                                 now_ms: Optional[int] = None
                                 ) -> Optional[dict]:
        """Добавить уведомление о входящем сообщении (вызывать под _notif_lock).

        id: из списка чатов — chat-<chatId>-<last.at>; из комнаты —
        chat-<chatId>-<msg.id>. Дедупликация двойная: по id и по каноническому
        ключу chat-<chatId>-<at>, общему для обоих источников (одно и то же
        сообщение не всплывёт дважды). Список — newest first, максимум 8.
        """
        now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
        if duration is None:
            duration = self._notify_duration()
        ttl_ms = int(duration) * 1000
        canonical = "chat-%d-%d" % (int(chat_id), int(at or 0))
        if canonical in self._notif_keys:
            return None
        if msg_id is not None:
            nid = "chat-%d-%s" % (int(chat_id), msg_id)
        else:
            nid = canonical
        if nid in self._notif_ids:
            return None
        p = self._norm_person(person)
        shown = str(text or "").strip() or "Фото"
        item = {
            "id": nid,
            "type": "chat",
            "title": p["personaName"],
            "text": shown,
            "steamId": p["steamId"],
            "avatar": p["avatar"],
            "createdAt": int(now_ms),
            "ttlMs": ttl_ms,
        }
        self._notif_keys.add(canonical)
        self._notif_ids.add(nid)
        self._notif_items.insert(0, item)
        if len(self._notif_items) > NOTIFY_MAX_ITEMS:
            del self._notif_items[NOTIFY_MAX_ITEMS:]
        self._prune_notifications_locked(now_ms)
        return item

    # -- список чатов: GET /api/chats + детект новых входящих ---------------- #

    def _apply_chats_payload(self, payload: dict, generation: int) -> None:
        """Применить ответ /api/chats: список, baseline/fingerprint, уведомления."""
        if generation != self._live_gen:
            return
        raw_chats = payload.get("chats")
        if not isinstance(raw_chats, list):
            raw_chats = []
        items: List[dict] = []
        for raw in raw_chats:
            item = self._norm_chat_item(raw)
            if item is not None:
                items.append(item)
        now_ms = int(time.time() * 1000)
        duration = self._notify_duration()
        with self._notif_lock:
            self._prune_notifications_locked(now_ms)
            baseline = self._chat_seen_fp
            new_fp: dict = dict(baseline or {})
            for chat in items:
                last = chat.get("last")
                fp: Optional[str] = None
                if isinstance(last, dict):
                    fp = "%s|%d|%s|%s|%d" % (
                        last.get("at"), 1 if last.get("fromMe") else 0,
                        last.get("text") or "", last.get("image") or "",
                        int(chat.get("unread") or 0))
                new_fp[str(chat["id"])] = fp
                if baseline is None or fp is None:
                    continue  # первый успешный опрос — только baseline
                prev_fp = baseline.get(str(chat["id"]))
                if prev_fp == fp:
                    continue
                if isinstance(prev_fp, str) and "|" in prev_fp:
                    prev_identity, _, prev_unread = prev_fp.rpartition("|")
                    new_identity, _, new_unread = fp.rpartition("|")
                    try:
                        if prev_identity == new_identity and \
                                int(new_unread) < int(prev_unread):
                            # unread уменьшился при том же last (прочитано в
                            # другом месте) — это не новое входящее
                            continue
                    except ValueError:
                        pass
                if last.get("fromMe") is False:
                    self._add_notification_locked(
                        chat_id=int(chat["id"]),
                        at=int(last.get("at") or 0), msg_id=None,
                        person=chat.get("person") or {},
                        text=str(last.get("text") or ""),
                        image=str(last.get("image") or ""),
                        duration=duration, now_ms=now_ms)
            self._chat_seen_fp = new_fp
        with self._account_lock:
            if generation != self._live_gen:
                return
            open_id = int(self._chat.get("id") or 0) \
                if self._chat.get("open") else 0
            for chat in items:
                if open_id and int(chat["id"]) == open_id:
                    chat["unread"] = 0
            self._chats_items = items
            self._chats_error = ""
            self._chats_last_error_logged = None

    def _chats_failed(self, msg: str, auth: bool = False,
                      generation: Optional[int] = None) -> None:
        if generation is not None and generation != self._live_gen:
            return
        with self._account_lock:
            if generation is not None and generation != self._live_gen:
                return
            self._chats_error = msg or ACCOUNT_ERROR_CHATS
            if auth:
                # сессия недействительна: старый список и baseline невалидны
                self._chats_items = []
                with self._notif_lock:
                    self._chat_seen_fp = None
            log_line = ""
            if self._chats_error != self._chats_last_error_logged:
                self._chats_last_error_logged = self._chats_error
                log_line = f"chats: error {self._chats_error}"
        if log_line:
            self._dbg(log_line)

    def _fetch_chats_list(self, live: dict, generation: int
                          ) -> Tuple[bool, str, bool]:
        """GET /api/chats. Возвращает (ok, error, auth_failed)."""
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        with self._chats_io_lock:
            if generation != self._live_gen:
                return False, "", False
            try:
                payload = self._http_json(base + "/api/chats", headers)
            except urllib.error.HTTPError as exc:
                msg = _api_error_text(exc)
                auth = exc.code in (401, 403)
                self._chats_failed(msg, auth, generation)
                return False, msg, auth
            except Exception as exc:
                msg = _api_error_text(exc)
                self._chats_failed(msg, False, generation)
                return False, msg, False
            if generation != self._live_gen:
                return False, "", False
            if not isinstance(payload, dict):
                self._chats_failed(ACCOUNT_ERROR_CHATS, False, generation)
                return False, ACCOUNT_ERROR_CHATS, False
            if payload.get("ok") is False:
                msg = str(payload.get("error") or ACCOUNT_ERROR_CHATS)
                self._chats_failed(msg, False, generation)
                return False, msg, False
            self._apply_chats_payload(payload, generation)
            return True, "", False

    def _chats_worker(self, live: dict, generation: int, seq: int) -> None:
        ok = False
        auth = False
        try:
            ok, _err, auth = self._fetch_chats_list(live, generation)
        except Exception as exc:
            self._dbg(f"chats: worker: {exc}")
            self._chats_failed(_api_error_text(exc), False, generation)
        finally:
            backoff = ACCOUNT_AUTH_BACKOFF_SECONDS if auth \
                else CHAT_POLL_SECONDS
            with self._account_lock:
                if self._chats_running_seq == seq:
                    self._chats_loading = False
                    self._acct_chats_next = time.monotonic() + backoff
            self._render_safe()

    def _refresh_chats_direct(self, live: object) -> None:
        """Синхронно обновить список чатов из already-running воркера."""
        if not isinstance(live, dict):
            return
        if not live.get("enabled") or not str(live.get("cookie") or "").strip():
            return
        try:
            self._fetch_chats_list(dict(live), self._live_gen)
        except Exception as exc:
            self._dbg(f"chats: direct refresh: {exc}")

    # -- аккаунт: профиль + бои + скины ------------------------------------- #

    def _apply_account_auth_failure_locked(self) -> None:
        """Сессия недействительна: сбросить данные аккаунта (вызывать под lock)."""
        self._account_profile = None
        self._account_combat = self._empty_combat()
        self._account_combat["error"] = ACCOUNT_ERROR_AUTH
        self._account_skins = []
        self._account_error = ACCOUNT_ERROR_AUTH
        self._account_logged_error = ACCOUNT_ERROR_AUTH

    def _account_refresh_worker(self, live: dict, generation: int,
                                seq: int) -> None:
        """GET /api/me + overview + combat + skins(catalog/subskins)."""
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        next_at = time.monotonic() + ACCOUNT_RETRY_SECONDS
        try:
            me: object = None
            overview: object = None
            profile_errs: List[str] = []
            overview_err = ""
            skin_errs: List[str] = []
            auth = False
            try:
                me = self._http_json(base + "/api/me", headers)
            except urllib.error.HTTPError as exc:
                if exc.code in (401, 403):
                    auth = True
                profile_errs.append(_api_error_text(exc))
            except Exception as exc:
                profile_errs.append(_api_error_text(exc))
            if isinstance(me, dict) and me.get("loggedIn") is False:
                auth = True
            if auth:
                with self._account_lock:
                    if generation == self._live_gen:
                        self._apply_account_auth_failure_locked()
                next_at = time.monotonic() + ACCOUNT_AUTH_BACKOFF_SECONDS
                self._dbg("account: auth required")
                return
            try:
                overview = self._http_json(base + "/api/account/overview",
                                           headers)
                if isinstance(overview, dict) and overview.get("ok") is False:
                    overview_err = str(overview.get("error")
                                       or "Не удалось загрузить профиль")
                    overview = None
            except Exception as exc:
                overview_err = _api_error_text(exc)
                overview = None
            profile: Optional[dict] = None
            try:
                profile = self._compose_profile(me, overview)
            except Exception:
                profile = None

            # бои
            combat_payload: object = None
            combat_err = ""
            try:
                combat_payload = self._http_json(
                    base + "/api/account/combat?limit=60", headers)
                if isinstance(combat_payload, dict) \
                        and combat_payload.get("ok") is False:
                    combat_err = str(combat_payload.get("error")
                                     or ACCOUNT_ERROR_COMBAT)
                    combat_payload = None
                elif not isinstance(combat_payload, dict):
                    combat_err = ACCOUNT_ERROR_COMBAT
                    combat_payload = None
            except Exception as exc:
                combat_err = _api_error_text(exc)
                combat_payload = None

            # скины: каталог (свои) + сабскины (mine === true)
            cat_payload: object = None
            try:
                cat_payload = self._http_json(base + "/api/skins/catalog",
                                              headers)
                if not isinstance(cat_payload, dict) \
                        or cat_payload.get("ok") is False:
                    skin_errs.append(str(
                        (cat_payload.get("error") if isinstance(cat_payload, dict)
                         else "") or "Не удалось загрузить скины"))
                    cat_payload = None
            except Exception as exc:
                skin_errs.append(_api_error_text(exc))
                cat_payload = None
            sub_payload: object = None
            try:
                sub_payload = self._http_json(base + "/api/subskins", headers)
                if not isinstance(sub_payload, dict) \
                        or sub_payload.get("ok") is False:
                    skin_errs.append(str(
                        (sub_payload.get("error") if isinstance(sub_payload, dict)
                         else "") or "Не удалось загрузить скины"))
                    sub_payload = None
            except Exception as exc:
                skin_errs.append(_api_error_text(exc))
                sub_payload = None
            skins_catalog = self._normalize_skins_catalog(cat_payload) \
                if isinstance(cat_payload, dict) else None
            skins_sub = self._normalize_skins_sub(sub_payload) \
                if isinstance(sub_payload, dict) else None

            now_mono = time.monotonic()
            log_line = ""
            with self._account_lock:
                if generation != self._live_gen:
                    return
                if profile is not None:
                    self._account_profile = profile
                ov_stats = overview.get("stats") \
                    if isinstance(overview, dict) \
                    and isinstance(overview.get("stats"), dict) else {}
                fb_kills = _opt_number(ov_stats.get("kills"))
                fb_deaths = _opt_number(ov_stats.get("deaths"))
                if isinstance(combat_payload, dict):
                    combat = self._normalize_combat(
                        combat_payload, fb_kills, fb_deaths,
                        me_id=str((profile or {}).get("steamId")
                                  or (self._account_profile or {}).get(
                                      "steamId") or ""))
                    combat["error"] = ""
                else:
                    prev = self._account_combat or {}
                    prev_totals = prev.get("totals") \
                        if isinstance(prev.get("totals"), dict) else {}
                    totals = {
                        "kills": int(fb_kills) if fb_kills is not None
                        else _as_int(prev_totals.get("kills"), 0),
                        "deaths": int(fb_deaths) if fb_deaths is not None
                        else _as_int(prev_totals.get("deaths"), 0),
                    }
                    combat = {
                        "items": [dict(it) for it in (prev.get("items") or [])],
                        "totals": totals,
                        "more": bool(prev.get("more", False)),
                        "error": combat_err or ACCOUNT_ERROR_COMBAT,
                    }
                self._account_combat = combat
                if skins_catalog is not None or skins_sub is not None:
                    old = list(self._account_skins)
                    new_cat = skins_catalog if skins_catalog is not None \
                        else [s for s in old if s.get("source") == "catalog"]
                    new_sub = skins_sub if skins_sub is not None \
                        else [s for s in old if s.get("source") == "subskin"]
                    self._account_skins = new_cat + new_sub
                all_errs: List[str] = []
                if profile is None:
                    all_errs.extend(profile_errs
                                    or ["Не удалось загрузить профиль"])
                elif overview_err:
                    # /api/me ответил, но overview упал: профиль неполный
                    # (kills/deaths/claws = null) — показываем ошибку и
                    # повторяем попытку раньше, чем через 60 с.
                    all_errs.append(overview_err)
                if combat_err:
                    all_errs.append(combat_err)
                all_errs.extend(skin_errs)
                first_err = next((e for e in all_errs if e), "")
                self._account_error = first_err
                ok = (profile is not None and not combat_err and not skin_errs)
                next_at = now_mono + (ACCOUNT_REFRESH_SECONDS if ok
                                      else ACCOUNT_RETRY_SECONDS)
                if first_err:
                    if self._account_logged_error != first_err:
                        self._account_logged_error = first_err
                        log_line = f"account: error {first_err}"
                elif self._account_logged_error is not None:
                    self._account_logged_error = None
                    log_line = "account: ok"
            if log_line:
                self._dbg(log_line)
        except Exception as exc:
            self._dbg(f"account: worker: {exc}")
        finally:
            with self._account_lock:
                if self._account_running_seq == seq:
                    self._account_loading = False
                    self._acct_account_next = next_at
            self._render_safe()

    # -- сервис опроса аккаунта/чата (вызывается из tick и команд) ----------- #

    def _service_account(self, force_profile: bool = False,
                         force_chats: bool = False,
                         force_room: bool = False) -> None:
        """Запустить фоновые опросы, если пора: аккаунт ~60с, чаты ~4с, комната ~3с."""
        if self._quitting:
            return
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            return
        cookie = str(live.get("cookie") or "").strip()
        if not live.get("enabled") or not cookie:
            with self._account_lock:
                if not self._account_profile and not self._account_loading \
                        and not self._account_error:
                    self._account_error = ACCOUNT_ERROR_AUTH
                if not self._chats_items and not self._chats_loading \
                        and not self._chats_error:
                    self._chats_error = ACCOUNT_ERROR_AUTH
            return
        if self._live_stop.is_set():
            return
        now = time.monotonic()
        live_copy = dict(live)
        generation = self._live_gen

        # профиль/бои/скины
        start_account = False
        acc_seq = 0
        with self._account_lock:
            if force_profile:
                self._acct_account_next = 0.0
            if not self._account_loading and now >= self._acct_account_next:
                self._account_loading = True
                self._account_fetch_seq += 1
                acc_seq = self._account_fetch_seq
                self._account_running_seq = acc_seq
                self._acct_account_next = now + ACCOUNT_RETRY_SECONDS
                start_account = True
        if start_account:
            try:
                threading.Thread(
                    target=self._account_refresh_worker,
                    args=(live_copy, generation, acc_seq),
                    name="account-fetch", daemon=True).start()
            except Exception as exc:
                with self._account_lock:
                    if self._account_running_seq == acc_seq:
                        self._account_loading = False
                        self._acct_account_next = now + ACCOUNT_RETRY_SECONDS
                self._dbg(f"account: thread start failed: {exc}")

        # список чатов
        start_chats = False
        chats_seq = 0
        with self._account_lock:
            if force_chats:
                self._acct_chats_next = 0.0
            if not self._chats_loading and now >= self._acct_chats_next:
                self._chats_loading = True
                self._chats_fetch_seq += 1
                chats_seq = self._chats_fetch_seq
                self._chats_running_seq = chats_seq
                self._acct_chats_next = now + CHAT_POLL_SECONDS
                start_chats = True
        if start_chats:
            try:
                threading.Thread(
                    target=self._chats_worker,
                    args=(live_copy, generation, chats_seq),
                    name="chats-fetch", daemon=True).start()
            except Exception as exc:
                with self._account_lock:
                    if self._chats_running_seq == chats_seq:
                        self._chats_loading = False
                        self._acct_chats_next = now + CHAT_POLL_SECONDS
                self._dbg(f"chats: thread start failed: {exc}")

        # открытая комната: первичная история (если ещё не загружена) или
        # инкрементальный опрос after=last
        start_room = False
        room_seq = 0
        room_id = 0
        chat_gen = 0
        after = 0
        room_initial = False
        with self._account_lock:
            chat = self._chat
            if force_room:
                self._acct_room_next = 0.0
            if (chat.get("open") and chat.get("id") is not None
                    and not chat.get("loading")
                    and not self._acct_room_running
                    and now >= self._acct_room_next):
                self._acct_room_running = True
                self._room_fetch_seq += 1
                room_seq = self._room_fetch_seq
                self._room_running_seq = room_seq
                self._acct_room_next = now + CHAT_ROOM_POLL_SECONDS
                room_id = int(chat["id"])
                chat_gen = int(self._chat_gen)
                room_initial = not bool(self._chat_loaded)
                after = 0 if room_initial else int(chat.get("last") or 0)
                start_room = True
        if start_room:
            try:
                threading.Thread(
                    target=self._room_poll_worker,
                    args=(live_copy, generation, room_seq, room_id,
                          chat_gen, after, room_initial),
                    name="chat-room-poll", daemon=True).start()
            except Exception as exc:
                with self._account_lock:
                    if self._room_running_seq == room_seq:
                        self._acct_room_running = False
                        self._acct_room_next = now + CHAT_ROOM_POLL_SECONDS
                self._dbg(f"chat room: thread start failed: {exc}")

    def refresh_account(self) -> None:
        """Команда refresh_account: внеочередной опрос профиля/боёв/скинов/чатов."""
        self._service_account(force_profile=True, force_chats=True)
        self._render_safe()

    # -- комната чата: сообщения --------------------------------------------- #

    def _fetch_room_messages(self, live: dict, generation: int, room_id: int,
                             chat_gen: int, after: int, initial: bool = False,
                             notify: bool = True) -> Tuple[bool, str]:
        """GET /api/chats/{id}/messages?after=N.

        initial=True — первичная загрузка комнаты (after=0): история заменяет
        messages, уведомлений нет (входящие из истории помечаются виденными).
        initial=False — инкрементальный опрос: новые сообщения дописываются,
        входящие (fromMe=false) дают уведомления chat-<id>-<msg.id>.
        """
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        with self._chat_io_lock:
            if generation != self._live_gen or chat_gen != self._chat_gen:
                return False, ""
            try:
                payload = self._http_json(
                    base + "/api/chats/%d/messages?after=%d"
                    % (int(room_id), int(after)), headers)
                if not isinstance(payload, dict):
                    raise RuntimeError(ACCOUNT_ERROR_ROOM)
                if payload.get("ok") is False:
                    raise RuntimeError(str(payload.get("error")
                                           or ACCOUNT_ERROR_ROOM))
            except Exception as exc:
                msg = _api_error_text(exc)
                with self._account_lock:
                    cur = self._chat
                    if (generation == self._live_gen
                            and chat_gen == self._chat_gen
                            and cur.get("open")
                            and int(cur.get("id") or 0) == int(room_id)):
                        if initial:
                            cur["loading"] = False
                            cur["error"] = msg
                            self._chat_error_kind = "open"
                        elif self._chat_error_kind in ("", "poll"):
                            cur["error"] = msg
                            self._chat_error_kind = "poll"
                self._render_safe()
                return False, msg
            now_ms = int(time.time() * 1000)
            with self._account_lock:
                if generation != self._live_gen or chat_gen != self._chat_gen:
                    return False, ""
                cur = self._chat
                if not cur.get("open") or int(cur.get("id") or 0) != int(room_id):
                    return False, ""
                raw_msgs = payload.get("messages")
                if not isinstance(raw_msgs, list):
                    raw_msgs = []
                normalized: List[dict] = []
                for raw in raw_msgs:
                    msg = self._norm_message(raw)
                    if msg is not None:
                        normalized.append(msg)
                if isinstance(payload.get("person"), dict):
                    cur["person"] = self._norm_person(payload["person"])
                if isinstance(payload.get("status"), str) and payload["status"]:
                    cur["status"] = payload["status"]
                if "incoming" in payload:
                    cur["incoming"] = bool(payload.get("incoming"))
                cur["str"] = _chat_status_text(cur.get("status"),
                                               bool(cur.get("incoming")))
                fresh: List[dict] = []
                if initial:
                    unique: List[dict] = []
                    seen: set = set()
                    for msg in normalized:
                        if msg["id"] in seen:
                            continue
                        seen.add(msg["id"])
                        unique.append(msg)
                    cur["messages"] = unique
                    self._chat_seen_ids = seen
                    self._chat_loaded = True
                    if self._chat_error_kind in ("", "open", "poll", "decide"):
                        cur["error"] = ""
                        self._chat_error_kind = ""
                    cur["loading"] = False
                else:
                    seen_ids = self._chat_seen_ids
                    for msg in normalized:
                        if msg["id"] in seen_ids:
                            continue
                        seen_ids.add(msg["id"])
                        cur["messages"].append(msg)
                        fresh.append(msg)
                    if self._chat_error_kind == "poll":
                        cur["error"] = ""
                        self._chat_error_kind = ""
                # курсор last: j.last, иначе максимальный id известных сообщений
                cur_last = _as_int(cur.get("last"), 0)
                candidate: Optional[int] = None
                raw_last = _opt_number(payload.get("last"))
                if raw_last is not None and int(raw_last) > 0:
                    candidate = int(raw_last)
                if initial and cur["messages"]:
                    top = max(int(m["id"]) for m in cur["messages"])
                    candidate = top if candidate is None else max(candidate, top)
                if fresh:
                    top = max(int(m["id"]) for m in fresh)
                    candidate = top if candidate is None else max(candidate, top)
                if candidate is not None:
                    cur["last"] = max(cur_last, int(candidate))
                self._acct_room_next = time.monotonic() + CHAT_ROOM_POLL_SECONDS
                person = dict(cur.get("person") or {})
                if initial:
                    # история прочитана пользователем: не даём list-поллу
                    # поднять по ней toast позже
                    with self._notif_lock:
                        for msg in cur["messages"]:
                            if msg.get("fromMe"):
                                continue
                            self._notif_keys.add("chat-%d-%d" % (
                                int(room_id), int(msg.get("at") or 0)))
                elif notify and fresh:
                    duration = self._notify_duration()
                    with self._notif_lock:
                        self._prune_notifications_locked(now_ms)
                        for msg in fresh:
                            if msg.get("fromMe"):
                                continue
                            self._add_notification_locked(
                                chat_id=int(room_id),
                                at=int(msg.get("at") or 0),
                                msg_id=int(msg["id"]), person=person,
                                text=str(msg.get("text") or ""),
                                image=str(msg.get("image") or ""),
                                duration=duration, now_ms=now_ms)
            self._render_safe()
            return True, ""

    def _room_poll_worker(self, live: dict, generation: int, seq: int,
                          room_id: int, chat_gen: int, after: int,
                          initial: bool = False) -> None:
        try:
            self._fetch_room_messages(live, generation, room_id, chat_gen,
                                      after, initial=bool(initial))
        except Exception as exc:
            self._dbg(f"chat room: worker: {exc}")
        finally:
            with self._account_lock:
                if self._room_running_seq == seq:
                    self._acct_room_running = False
                    self._acct_room_next = time.monotonic() + \
                        CHAT_ROOM_POLL_SECONDS
            self._render_safe()

    # -- команды чата -------------------------------------------------------- #

    def _chat_fail(self, gen: int, msg: str, kind: str,
                   loading: Optional[bool] = None,
                   sending: Optional[bool] = None) -> None:
        with self._account_lock:
            if gen != self._chat_gen:
                return
            chat = self._chat
            chat["error"] = str(msg or "")
            self._chat_error_kind = kind
            if loading is not None:
                chat["loading"] = bool(loading)
            if sending is not None:
                chat["sending"] = bool(sending)

    def open_chat(self, steam_id: object = "", chat_id: object = None) -> bool:
        """Команда account_chat_open {steamId?|chatId?|id?}. Не блокирует tick."""
        sid = str(steam_id or "").strip()
        cid = _opt_number(chat_id) if chat_id not in (None, "") else None
        with self._account_lock:
            self._chat_gen += 1
            gen = self._chat_gen
            self._chat["loading"] = True
            self._chat["error"] = ""
            self._chat_error_kind = ""
            self._chat_deciding = False
            self._acct_room_running = False
            self._room_running_seq = 0
            self._acct_room_next = 0.0
        live = self.cfg.data.get("live")
        cookie = str(live.get("cookie") or "").strip() \
            if isinstance(live, dict) else ""
        if not isinstance(live, dict) or not live.get("enabled") or not cookie:
            self._chat_fail(gen, ACCOUNT_ERROR_AUTH, "open", loading=False)
            self._render_safe()
            return False
        try:
            threading.Thread(
                target=self._chat_open_worker,
                args=(dict(live), self._live_gen, gen, sid, cid),
                name="chat-open", daemon=True).start()
        except Exception as exc:
            self._chat_fail(gen, str(exc) or "Не удалось открыть чат",
                            "open", loading=False)
            self._render_safe()
            return False
        return True

    def _chat_open_worker(self, live: dict, generation: int, gen: int,
                          sid: str, cid: Optional[int]) -> None:
        try:
            self._chat_open_flow(live, generation, gen, sid, cid)
        except Exception as exc:
            self._chat_fail(gen, _api_error_text(exc), "open",
                            loading=False)
        finally:
            self._render_safe()

    def _chat_open_flow(self, live: dict, generation: int, gen: int,
                        sid: str, cid: Optional[int]) -> None:
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        with self._account_lock:
            if gen != self._chat_gen:
                return
            known = [dict(c) for c in self._chats_items]
        found: Optional[dict] = None
        if cid is not None:
            for chat in known:
                if int(chat.get("id") or 0) == int(cid):
                    found = chat
                    break
            if found is None:
                self._chat_fail(gen, CHAT_ERROR_NOT_FOUND, "open",
                                loading=False)
                return
        elif sid:
            for chat in known:
                person = chat.get("person") or {}
                if str(person.get("steamId") or "") == sid:
                    found = chat
                    break
            if found is None:
                # новый чат: POST /api/chats/open {steamId}
                try:
                    payload = self._http_post_json(
                        base + "/api/chats/open", headers, {"steamId": sid})
                except Exception as exc:
                    self._chat_fail(gen, _api_error_text(exc), "open",
                                    loading=False)
                    return
                if not isinstance(payload, dict) or not payload.get("ok"):
                    err = str((payload.get("error") if isinstance(payload, dict)
                               else "") or "Не удалось открыть чат")
                    self._chat_fail(gen, err, "open", loading=False)
                    return
                new_id = _opt_number(payload.get("id"))
                if new_id is None:
                    self._chat_fail(gen, "Не удалось открыть чат", "open",
                                    loading=False)
                    return
                person = self._norm_person(payload.get("person"))
                if not person["steamId"]:
                    person["steamId"] = sid
                found = {
                    "id": int(new_id),
                    "status": str(payload.get("status") or "open"),
                    "incoming": bool(payload.get("incoming")),
                    "person": person,
                }
        else:
            self._chat_fail(gen, "Не указан чат", "open", loading=False)
            return
        room_id = int(found["id"])
        status = str(found.get("status") or "open")
        person = self._norm_person(found.get("person"))
        incoming = bool(found.get("incoming"))
        status_text = _chat_status_text(status, incoming)
        with self._account_lock:
            if gen != self._chat_gen:
                return
            self._chat = {
                "open": True, "id": room_id, "person": person,
                "status": status, "str": status_text,
                "incoming": incoming,
                "messages": [], "last": 0, "loading": True,
                "error": "", "sending": False,
            }
            self._chat_seen_ids = set()
            self._chat_error_kind = ""
            self._chat_deciding = False
            self._chat_loaded = False
            for chat in self._chats_items:
                if int(chat.get("id") or 0) == room_id:
                    chat["unread"] = 0
        self._render_safe()
        self._fetch_room_messages(live, generation, room_id, gen, 0,
                                  initial=True)
        with self._account_lock:
            if gen == self._chat_gen:
                self._acct_chats_next = 0.0
                self._acct_room_next = time.monotonic() + \
                    CHAT_ROOM_POLL_SECONDS

    def close_chat(self) -> None:
        """Команда account_chat_close: закрыть комнату, список чатов сохранить."""
        with self._account_lock:
            self._chat_gen += 1
            self._chat = self._new_chat_state()
            self._chat_seen_ids = set()
            self._chat_deciding = False
            self._chat_error_kind = ""
            self._chat_loaded = False
            self._acct_room_running = False
            self._room_running_seq = 0
            self._acct_room_next = 0.0
        self._render_safe()

    def send_chat(self, text: object) -> bool:
        """Команда account_chat_send {text}: trim, nonempty, cap 1000; поток."""
        body = "" if text is None else str(text)
        body = body.strip()[:CHAT_TEXT_MAX]
        with self._account_lock:
            chat = self._chat
            if not chat.get("open") or chat.get("id") is None:
                chat["error"] = CHAT_ERROR_NOT_OPEN
                self._chat_error_kind = "send"
                self._render_safe()
                return False
            if chat.get("sending"):
                return False
            if not body:
                chat["error"] = CHAT_ERROR_EMPTY
                self._chat_error_kind = "send"
                self._render_safe()
                return False
            chat["sending"] = True
            chat["error"] = ""
            self._chat_error_kind = ""
            room_id = int(chat["id"])
            gen = self._chat_gen
        live = self.cfg.data.get("live")
        cookie = str(live.get("cookie") or "").strip() \
            if isinstance(live, dict) else ""
        if not isinstance(live, dict) or not live.get("enabled") or not cookie:
            self._chat_fail(gen, ACCOUNT_ERROR_AUTH, "send", sending=False)
            self._render_safe()
            return False
        try:
            threading.Thread(
                target=self._chat_send_worker,
                args=(dict(live), self._live_gen, gen, room_id, body),
                name="chat-send", daemon=True).start()
        except Exception as exc:
            self._chat_fail(gen, str(exc) or "Не отправилось", "send",
                            sending=False)
            self._render_safe()
            return False
        return True

    def _chat_send_worker(self, live: dict, generation: int, gen: int,
                          room_id: int, text: str) -> None:
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        err = ""
        try:
            payload = self._http_post_json(
                base + "/api/chats/%d/messages" % int(room_id), headers,
                {"text": text})
            if isinstance(payload, dict) and payload.get("ok"):
                ok = True
            else:
                err = str((payload.get("error") if isinstance(payload, dict)
                           else "") or "Не отправилось")
        except Exception as exc:
            err = _api_error_text(exc)
        try:
            if not ok:
                self._chat_fail(gen, err or "Не отправилось", "send",
                                sending=False)
                return
            # отправлено: сбрасываем прошлую ошибку, сверяем комнату after=last
            with self._account_lock:
                if gen != self._chat_gen:
                    return
                self._chat["error"] = ""
                self._chat_error_kind = ""
                loaded = bool(self._chat_loaded)
                after = int(self._chat.get("last") or 0) if loaded else 0
            # если первичная история ещё не загружена (например, первый GET
            # не удался) — сверяем комнату целиком, без уведомлений по истории
            self._fetch_room_messages(live, generation, room_id, gen, after,
                                      initial=not loaded)
            self._refresh_chats_direct(live)
        except Exception as exc:
            self._dbg(f"chat send: worker: {exc}")
        finally:
            with self._account_lock:
                if gen == self._chat_gen:
                    self._chat["sending"] = False
            self._render_safe()

    def decide_chat(self, accept: object) -> bool:
        """Команда account_chat_decide {accept}: ответ на входящий запрос."""
        decision = bool(accept)
        with self._account_lock:
            chat = self._chat
            if not chat.get("open") or chat.get("id") is None:
                chat["error"] = CHAT_ERROR_NOT_OPEN
                self._chat_error_kind = "decide"
                self._render_safe()
                return False
            if not chat.get("incoming") or self._chat_deciding:
                return False  # решать нечего / уже решается
            self._chat_deciding = True
            chat["error"] = ""
            self._chat_error_kind = ""
            room_id = int(chat["id"])
            gen = self._chat_gen
        live = self.cfg.data.get("live")
        cookie = str(live.get("cookie") or "").strip() \
            if isinstance(live, dict) else ""
        if not isinstance(live, dict) or not live.get("enabled") or not cookie:
            with self._account_lock:
                self._chat_deciding = False
            self._chat_fail(gen, ACCOUNT_ERROR_AUTH, "decide")
            self._render_safe()
            return False
        try:
            threading.Thread(
                target=self._chat_decide_worker,
                args=(dict(live), self._live_gen, gen, room_id, decision),
                name="chat-decide", daemon=True).start()
        except Exception as exc:
            with self._account_lock:
                if gen == self._chat_gen:
                    self._chat_deciding = False
            self._chat_fail(gen, str(exc) or "Не получилось", "decide")
            self._render_safe()
            return False
        return True

    def _chat_decide_worker(self, live: dict, generation: int, gen: int,
                            room_id: int, decision: bool) -> None:
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        err = ""
        try:
            payload = self._http_post_json(
                base + "/api/chats/%d/decide" % int(room_id), headers,
                {"accept": bool(decision)})
            if isinstance(payload, dict) and payload.get("ok"):
                ok = True
            else:
                err = str((payload.get("error") if isinstance(payload, dict)
                           else "") or "Не получилось")
        except Exception as exc:
            err = _api_error_text(exc)
        try:
            if not ok:
                self._chat_fail(gen, err or "Не получилось", "decide")
                return
            self._refresh_chats_direct(live)
            # перечитываем комнату целиком: статус/incoming/сообщения
            with self._account_lock:
                if gen != self._chat_gen:
                    return
                self._chat["error"] = ""
                self._chat_error_kind = ""
            self._fetch_room_messages(live, generation, room_id, gen, 0,
                                      initial=True)
        except Exception as exc:
            self._dbg(f"chat decide: worker: {exc}")
        finally:
            with self._account_lock:
                if gen == self._chat_gen:
                    self._chat_deciding = False
            self._render_safe()

    def select_skin(self, raw_id: object) -> Optional[str]:
        """Команда account_select_skin {id}: только сохранить выбор в config.

        Никаких apply-catalog/3D-вызовов. Пустой id/None снимает выбор.
        """
        if raw_id is None:
            sid: Optional[str] = None
        else:
            text = str(raw_id).strip()
            sid = text or None
        with self._account_lock:
            self._selected_skin = sid
        account = self.cfg.data.get("account")
        if not isinstance(account, dict):
            account = {}
            self.cfg.data["account"] = account
        account["selected_skin"] = sid
        self.cfg.save()
        self._dbg(f"account: selected_skin={sid!r}")
        self._render_safe()
        return sid

    # ====================================================================== #
    # Рынок: отдельный market_state.json + market_refresh / market_buy
    # ====================================================================== #

    @staticmethod
    def _default_market_state(loading: bool = False) -> dict:
        return {
            "ok": False,
            "loading": bool(loading),
            "error": "",
            "updatedAt": 0,
            "balance": {"claws": 0, "gen": 0},
            "eligibility": {"allowed": False, "ageDays": 0, "needDays": 0,
                            "hours": 0, "needHours": 0},
            "count": 0,
            "species": [],
            "listings": [],
            "buying": {"id": None, "state": "idle", "message": "", "ts": 0},
        }

    def _market_snapshot_locked(self) -> dict:
        """Снимок market_state (вызывать под _market_lock; списки неизменяемы)."""
        st = self._market
        return {
            "ok": bool(st.get("ok")),
            "loading": bool(st.get("loading")),
            "error": str(st.get("error") or ""),
            "updatedAt": int(st.get("updatedAt") or 0),
            "balance": dict(st.get("balance") or {"claws": 0, "gen": 0}),
            "eligibility": dict(st.get("eligibility") or {}),
            "count": int(st.get("count") or 0),
            "species": list(st.get("species") or []),
            "listings": list(st.get("listings") or []),
            "buying": dict(st.get("buying") or {}),
        }

    def _write_market_state_snapshot(self, snapshot: dict) -> None:
        _write_json_atomic(self._market_path, snapshot)

    def _write_market_state(self) -> None:
        with self._market_lock:
            snapshot = self._market_snapshot_locked()
        self._write_market_state_snapshot(snapshot)

    def _market_summary(self) -> dict:
        """Маленькая сводка рынка для overlay_state.market (не 500 лотов)."""
        with self._market_lock:
            st = self._market
            buying = dict(st.get("buying") or {})
            return {
                "updatedAt": int(st.get("updatedAt") or 0),
                "count": int(st.get("count") or 0),
                "loading": bool(st.get("loading")),
                "ok": bool(st.get("ok")),
                "error": str(st.get("error") or ""),
                "buying": {
                    "id": buying.get("id"),
                    "state": str(buying.get("state") or "idle"),
                    "message": str(buying.get("message") or ""),
                    "ts": int(buying.get("ts") or 0),
                },
            }

    @staticmethod
    def _market_dino_name(dino_class: object) -> str:
        """Русское название вида из DINO_RU; неизвестный — сырой вид."""
        species = _dino_species(dino_class)
        if not species:
            return "—"
        return DINO_RU.get(species) or species

    def _market_loc(self, raw: object) -> Tuple[Optional[dict], Optional[dict]]:
        """locApprox {x,y} -> (loc {fx,fy}|null, locApprox {x,y}|null)."""
        if not isinstance(raw, dict):
            return None, None
        x = self._heat_num(raw.get("x"))
        y = self._heat_num(raw.get("y"))
        if x is None or y is None:
            return None, None
        approx = {
            "x": int(x) if float(x).is_integer() else x,
            "y": int(y) if float(y).is_integer() else y,
        }
        frac = self._world_to_frac(x, y)
        if not frac or len(frac) != 2:
            return None, approx
        try:
            fx, fy = float(frac[0]), float(frac[1])
        except (TypeError, ValueError):
            return None, approx
        if not (math.isfinite(fx) and math.isfinite(fy)):
            return None, approx
        if not (0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0):
            return None, approx
        return {"fx": round(fx, 6), "fy": round(fy, 6)}, approx

    def _market_vitals(self, raw: object) -> dict:
        """Виталии лота -> целые проценты 0..100 (None/мусор -> 0)."""
        data = raw if isinstance(raw, dict) else {}
        max_keys = {"health": "maxHealth", "stamina": "maxStamina",
                    "hunger": "maxHunger", "thirst": "maxThirst"}
        out: dict = {}
        for key in ("health", "stamina", "hunger", "thirst"):
            value = self._heat_num(data.get(key))
            if value is None:
                out[key] = 0
                continue
            maximum = self._heat_num(data.get(max_keys[key]))
            if maximum is not None and maximum > 0:
                value = value / maximum * 100.0
            out[key] = max(0, min(100, int(round(value))))
        return out

    @staticmethod
    def _market_mutations(raw: object) -> List[str]:
        """Все непустые слоты мутаций лота (до 16), в стабильном порядке.

        Берутся значения-строки из ВСЕХ ключей, чьё имя (lower) содержит
        'mutationslot': mutationSlot1..4, parentMutationSlot1..4,
        elderMutationSlot1A..4A, elderMutationSlot1B..4B (+ любые прочие
        *MutationSlot* в порядке следования в JSON — на случай новых слотов).
        Пустые строки, None/null/'unknown' (без учёта регистра) и не-строки
        пропускаются; stat-аддеры (photosyntheticTissueStatAdder и т.п.) не
        содержат 'mutationslot' и игнорируются. Дубликаты значений не
        схлопываются: каждый слот считается отдельно (например, Hemomania
        в активном слоте и в elder-слоте — это 2 мутации).
        """
        out: List[str] = []
        if not isinstance(raw, dict):
            return out
        empty_tokens = {"", "none", "null", "unknown", "undefined", "nan",
                        "n/a", "-", "—"}
        ordered: List[str] = []
        for prefix in ("mutationSlot", "parentMutationSlot"):
            for index in (1, 2, 3, 4):
                ordered.append("%s%d" % (prefix, index))
        for suffix in ("A", "B"):
            for index in (1, 2, 3, 4):
                ordered.append("elderMutationSlot%d%s" % (index, suffix))
        known = set(ordered)
        # прочие ключи с 'mutationslot' (если API добавит слоты) — стабильно
        for key in raw.keys():
            if isinstance(key, str) and "mutationslot" in key.lower() \
                    and key not in known:
                ordered.append(key)
                known.add(key)
        for key in ordered:
            value = raw.get(key)
            if not isinstance(value, str):
                continue
            text = value.strip()
            if text.lower() in empty_tokens:
                continue
            out.append(text)
        return out

    def _market_parse_listings(self, payload: dict
                               ) -> Tuple[List[dict], List[dict], int]:
        """listings/hist из /api/market/listings -> compact listings + species."""
        raw_listings = payload.get("listings")
        if not isinstance(raw_listings, list):
            raw_listings = []
        hist = payload.get("hist")
        if not isinstance(hist, dict):
            hist = {}
        raw_hist_species = hist.get("species")
        if not isinstance(raw_hist_species, list):
            raw_hist_species = []
        price_by_cls: Dict[str, int] = {}
        for entry in raw_hist_species:
            if not isinstance(entry, dict):
                continue
            cls = str(entry.get("cls") or "").strip()
            if not cls:
                continue
            price = _opt_number(entry.get("price"))
            if price is not None and price > 0:
                price_by_cls[cls] = int(price)
        parsed: List[dict] = []
        counts: Dict[str, int] = {}
        for raw in raw_listings:
            if not isinstance(raw, dict):
                continue
            status = str(raw.get("status") or "active").lower()
            if status and status != "active":
                continue  # в market_state только активные лоты
            lot_id = _opt_number(raw.get("id"))
            if lot_id is None:
                continue
            dino_class = str(raw.get("dinoClass") or "")
            price = max(0, _as_int(raw.get("price"), 0))
            ref_claws = _as_int(raw.get("refClaws"), price)
            if ref_claws < 0:
                ref_claws = price
            market_price = price_by_cls.get(dino_class)
            discount_base = market_price if (market_price is not None
                                             and market_price > 0) else ref_claws
            if discount_base > 0:
                discount = int(round(
                    (discount_base - price) / float(discount_base) * 100.0))
            else:
                discount = 0
            grow = self._heat_num(raw.get("grow"))
            grow = 0.0 if grow is None else float(grow)
            if grow > 1.0001:
                grow = grow / 100.0
            grow = max(0.0, min(1.0, grow))
            grow_pct = int(round(grow * 100.0))
            loc, loc_approx = self._market_loc(raw.get("locApprox"))
            mutations = self._market_mutations(raw.get("mutations"))
            parsed.append({
                "id": int(lot_id),
                "sellerName": str(raw.get("sellerName") or ""),
                "sellerSteamId": str(raw.get("sellerSteamId") or ""),
                "dinoClass": dino_class,
                "dino": self._market_dino_name(dino_class),
                "grow": round(grow, 4),
                "growPct": grow_pct,
                "isPrime": bool(raw.get("isPrime")),
                "price": int(price),
                "currency": "claws",
                "refClaws": int(ref_claws),
                "marketPrice": int(market_price)
                if market_price is not None else None,
                "discountPct": int(discount),
                "elderStacks": max(0, _as_int(raw.get("elderStacks"), 0)),
                "mutationCount": len(mutations),
                "mutations": mutations,
                "vitals": self._market_vitals(raw.get("vitals")),
                "loc": loc,
                "locApprox": loc_approx,
                "durationDays": _as_int(raw.get("durationDays"), 0),
                "createdAt": _as_int(raw.get("createdAt"), 0),
                "expiresAt": _as_int(raw.get("expiresAt"), 0),
                "isWindow": bool(raw.get("isWindow")),
            })
            counts[dino_class] = counts.get(dino_class, 0) + 1
        all_cls = set(counts) | set(price_by_cls)
        raw_species = payload.get("species")
        if isinstance(raw_species, list):
            for cls in raw_species:
                if isinstance(cls, str) and cls.strip():
                    all_cls.add(cls.strip())
        species_list = [{
            "cls": cls,
            "name": self._market_dino_name(cls),
            "count": int(counts.get(cls, 0)),
            "price": price_by_cls.get(cls),
        } for cls in all_cls]
        species_list.sort(key=lambda sp: (-sp["count"], sp["name"], sp["cls"]))
        return parsed, species_list, len(parsed)

    def _market_fetch_all(self, base: str, headers: dict) -> dict:
        """GET listings + balance + eligibility. Сеть без locks (для воркеров)."""
        errors = {"listings": "", "balance": "", "eligibility": ""}
        listings: Optional[List[dict]] = None
        species: List[dict] = []
        balance: Optional[dict] = None
        eligibility: Optional[dict] = None
        try:
            payload = self._http_json(base + "/api/market/listings", headers)
            if not isinstance(payload, dict):
                raise RuntimeError("Не удалось загрузить рынок")
            if payload.get("ok") is False:
                raise RuntimeError(str(payload.get("error")
                                       or "Не удалось загрузить рынок"))
            listings, species, _count = self._market_parse_listings(payload)
        except Exception as exc:
            errors["listings"] = _api_error_text(exc)
        try:
            payload = self._http_json(base + "/api/market/balance", headers)
            if not isinstance(payload, dict):
                raise RuntimeError("Не удалось загрузить баланс")
            if payload.get("ok") is False:
                raise RuntimeError(str(payload.get("error")
                                       or "Не удалось загрузить баланс"))
            balance = {
                "claws": max(0, _as_int(payload.get("claws"), 0)),
                "gen": max(0, _as_int(payload.get("gen"), 0)),
            }
        except Exception as exc:
            errors["balance"] = _api_error_text(exc)
        try:
            payload = self._http_json(
                base + "/api/market/eligibility", headers)
            if not isinstance(payload, dict):
                raise RuntimeError("Не удалось проверить доступ")
            if payload.get("ok") is False:
                raise RuntimeError(str(payload.get("error")
                                       or "Не удалось проверить доступ"))
            eligibility = {
                "allowed": bool(payload.get("allowed")),
                "ageDays": _as_int(payload.get("ageDays"), 0),
                "needDays": _as_int(payload.get("needDays"), 0),
                "hours": _as_int(payload.get("hours"), 0),
                "needHours": _as_int(payload.get("needHours"), 0),
            }
        except Exception as exc:
            errors["eligibility"] = _api_error_text(exc)
        return {
            "listings": listings,
            "species": species,
            "balance": balance,
            "eligibility": eligibility,
            "errors": errors,
            "updatedAt": int(time.time() * 1000),
        }

    def _market_apply_fetch(self, generation: int, seq: int, fetched: dict,
                            finished_mono: float) -> Optional[dict]:
        """Применить результат fetch к market_state (под lock, с проверкой stale)."""
        with self._market_lock:
            if generation != self._market_gen:
                return None
            if seq < self._market_applied_seq:
                return None
            self._market_applied_seq = seq
            st = self._market
            st["loading"] = False
            errs = fetched.get("errors") or {}
            if fetched.get("listings") is None:
                # ошибка listings: последний удачный кэш сохраняется
                st["ok"] = False
                st["error"] = str(errs.get("listings")
                                  or "Не удалось загрузить рынок")
                self._market_next_at = finished_mono + MARKET_RETRY_SECONDS
            else:
                lots = fetched["listings"]
                st["listings"] = lots
                st["species"] = fetched.get("species") or []
                st["count"] = len(lots)
                st["updatedAt"] = int(fetched.get("updatedAt")
                                      or int(time.time() * 1000))
                if fetched.get("balance") is not None:
                    st["balance"] = dict(fetched["balance"])
                if fetched.get("eligibility") is not None:
                    st["eligibility"] = dict(fetched["eligibility"])
                err = str(errs.get("balance") or errs.get("eligibility") or "")
                if err:
                    st["ok"] = False
                    st["error"] = err
                else:
                    st["ok"] = True
                    st["error"] = ""
                self._market_next_at = finished_mono + MARKET_REFRESH_SECONDS
            return self._market_snapshot_locked()

    def _log_market_result(self, snapshot: Optional[dict]) -> None:
        if not isinstance(snapshot, dict):
            return
        err = str(snapshot.get("error") or "")
        line = ""
        if err:
            if self._market_logged_error != err:
                self._market_logged_error = err
                line = f"market: error {err}"
        elif self._market_logged_error is not None:
            self._market_logged_error = None
            line = f"market: ok, count={snapshot.get('count')}"
        if line:
            self._dbg(line)

    def _market_worker(self, live: dict, generation: int, seq: int) -> None:
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        try:
            fetched = self._market_fetch_all(base, headers)
            finished = time.monotonic()
            snapshot = self._market_apply_fetch(generation, seq, fetched,
                                                finished)
            if snapshot is not None:
                self._write_market_state_snapshot(snapshot)
                self._log_market_result(snapshot)
        except Exception as exc:
            self._dbg(f"market: worker: {exc}")
            snapshot = None
            with self._market_lock:
                if generation == self._market_gen \
                        and seq >= self._market_applied_seq:
                    st = self._market
                    st["loading"] = False
                    st["ok"] = False
                    st["error"] = _api_error_text(exc)
                    self._market_next_at = time.monotonic() + \
                        MARKET_RETRY_SECONDS
                    snapshot = self._market_snapshot_locked()
            if snapshot is not None:
                self._write_market_state_snapshot(snapshot)
                self._log_market_result(snapshot)
        finally:
            with self._market_lock:
                if self._market_worker_seq == seq:
                    self._market_inflight = False
            self._render_safe()

    def _reset_market_state(self) -> None:
        """Новый cookie/сервер: сбросить кэш и показать loading в файле."""
        with self._market_lock:
            self._market_gen += 1
            self._market_applied_seq = self._market_req_seq
            self._market_next_at = 0.0
            self._market_last_start = 0.0
            self._market_inflight = False
            self._market_worker_seq = 0
            self._market = self._default_market_state(loading=True)
            snapshot = self._market_snapshot_locked()
        self._write_market_state_snapshot(snapshot)

    def _service_market(self, force: bool = False) -> None:
        """Запустить фоновый fetch рынка, если пора (60с; force — не чаще 3с)."""
        if self._quitting:
            return
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            live = {}
        cookie = str(live.get("cookie") or "").strip()
        now = time.monotonic()
        start = False
        gen = 0
        seq = 0
        write_snapshot: Optional[dict] = None
        with self._market_lock:
            st = self._market
            if not live.get("enabled") or not cookie:
                changed = False
                if st.get("loading"):
                    st["loading"] = False
                    changed = True
                if int(st.get("updatedAt") or 0) == 0 \
                        and not st.get("listings") \
                        and st.get("error") != ACCOUNT_ERROR_AUTH:
                    st["ok"] = False
                    st["error"] = ACCOUNT_ERROR_AUTH
                    changed = True
                if changed:
                    write_snapshot = self._market_snapshot_locked()
            elif not self._quitting and not self._market_inflight:
                if force:
                    if self._market_last_start <= 0.0 or \
                            now - self._market_last_start >= \
                            MARKET_MIN_FORCE_SECONDS:
                        start = True
                elif now >= self._market_next_at:
                    start = True
                if start:
                    self._market_req_seq += 1
                    seq = self._market_req_seq
                    gen = self._market_gen
                    self._market_last_start = now
                    self._market_next_at = now + MARKET_REFRESH_SECONDS
                    self._market_inflight = True
                    self._market_worker_seq = seq
                    st["loading"] = True
                    write_snapshot = self._market_snapshot_locked()
        if write_snapshot is not None:
            self._write_market_state_snapshot(write_snapshot)
        if start:
            try:
                threading.Thread(
                    target=self._market_worker,
                    args=(dict(live), gen, seq),
                    name="market-fetch", daemon=True).start()
            except Exception as exc:
                snapshot = None
                with self._market_lock:
                    if self._market_worker_seq == seq:
                        self._market_inflight = False
                    if gen == self._market_gen \
                            and seq >= self._market_applied_seq:
                        st = self._market
                        st["loading"] = False
                        st["ok"] = False
                        st["error"] = ACCOUNT_ERROR_NET
                        self._market_next_at = now + MARKET_RETRY_SECONDS
                        snapshot = self._market_snapshot_locked()
                if snapshot is not None:
                    self._write_market_state_snapshot(snapshot)
                self._dbg(f"market: thread start failed: {exc}")

    def refresh_market(self, force: bool = True,
                       reset_buying: bool = True) -> None:
        """Команда market_refresh: force-fetch (троттлинг 3с) + сброс buying."""
        reset = False
        snapshot: Optional[dict] = None
        with self._market_lock:
            st = self._market
            if reset_buying and st.get("buying", {}).get("state") in (
                    "error", "done"):
                st["buying"] = {"id": None, "state": "idle",
                                "message": "", "ts": 0}
                reset = True
                snapshot = self._market_snapshot_locked()
        if reset and snapshot is not None:
            self._write_market_state_snapshot(snapshot)
        self._service_market(force=bool(force))
        self._render_safe()

    def buy_market(self, raw_id: object) -> bool:
        """Команда market_buy {id}: проверка eligibility/лота, POST в потоке.

        Пока buying.state == 'buying', повторный market_buy игнорируется
        (защита от двойной покупки). Никаких реальных POST в тестах — только
        локальный mock HTTP.
        """
        now_ms = int(time.time() * 1000)
        lot_id = _opt_number(raw_id)
        if lot_id is None:
            with self._market_lock:
                self._market["buying"] = {
                    "id": None, "state": "error",
                    "message": MARKET_ERROR_BAD_ID, "ts": now_ms}
                snapshot = self._market_snapshot_locked()
            self._write_market_state_snapshot(snapshot)
            self._render_safe()
            return False
        lot_id = int(lot_id)
        live = self.cfg.data.get("live")
        live_copy = dict(live) if isinstance(live, dict) else {}
        cookie = str(live_copy.get("cookie") or "").strip()
        spawn = False
        gen = 0
        seq = 0
        with self._market_lock:
            st = self._market
            if st.get("buying", {}).get("state") == "buying":
                return False  # покупка уже выполняется
            eligibility = st.get("eligibility") or {}
            found = None
            for listing in (st.get("listings") or []):
                if int(listing.get("id") or 0) == lot_id:
                    found = listing
                    break
            error_msg = ""
            if not live_copy.get("enabled") or not cookie:
                error_msg = ACCOUNT_ERROR_AUTH
            elif not eligibility.get("allowed"):
                error_msg = MARKET_ERROR_BUY
            elif found is None:
                error_msg = MARKET_ERROR_NOT_FOUND
            if error_msg:
                st["buying"] = {"id": lot_id, "state": "error",
                                "message": error_msg, "ts": now_ms}
            else:
                st["buying"] = {"id": lot_id, "state": "buying",
                                "message": "", "ts": now_ms}
                # резерв seq, чтобы старый периодический refresh не затёр
                # пост-покупный снимок
                self._market_req_seq += 1
                seq = self._market_req_seq
                gen = self._market_gen
                spawn = True
            snapshot = self._market_snapshot_locked()
        self._write_market_state_snapshot(snapshot)
        if not spawn:
            self._render_safe()
            return False
        try:
            threading.Thread(
                target=self._market_buy_worker,
                args=(live_copy, gen, seq, lot_id),
                name="market-buy", daemon=True).start()
        except Exception as exc:
            snapshot = None
            with self._market_lock:
                if gen == self._market_gen:
                    self._market["buying"] = {
                        "id": lot_id, "state": "error",
                        "message": str(exc) or MARKET_ERROR_BUY_FAILED,
                        "ts": int(time.time() * 1000)}
                    snapshot = self._market_snapshot_locked()
            if snapshot is not None:
                self._write_market_state_snapshot(snapshot)
            self._render_safe()
            return False
        self._render_safe()
        return True

    def _market_buy_worker(self, live: dict, generation: int, buy_seq: int,
                           lot_id: int) -> None:
        """POST /api/market/buy/{id}; успех → refresh balance/listings/elig."""
        base = str(live.get("base_url") or GENOMA_BASE_LEGACY).rstrip("/")
        headers = self._live_headers(base, live)
        ok = False
        msg = ""
        done_message = MARKET_BUY_DONE_MESSAGE
        try:
            payload = self._http_post_json(
                base + "/api/market/buy/%d" % int(lot_id), headers, {})
            if isinstance(payload, dict) and payload.get("ok") is True:
                ok = True
                server_msg = payload.get("message")
                if isinstance(server_msg, str) and server_msg.strip():
                    done_message = server_msg.strip()
            else:
                msg = str((payload.get("error")
                           if isinstance(payload, dict) else "")
                          or MARKET_ERROR_BUY_FAILED)
        except Exception as exc:
            msg = _api_error_text(exc) or MARKET_ERROR_BUY_FAILED
        if not ok:
            snapshot = None
            with self._market_lock:
                if generation == self._market_gen:
                    self._market["buying"] = {
                        "id": int(lot_id), "state": "error",
                        "message": msg or MARKET_ERROR_BUY_FAILED,
                        "ts": int(time.time() * 1000)}
                    snapshot = self._market_snapshot_locked()
            if snapshot is not None:
                self._write_market_state_snapshot(snapshot)
                self._dbg(f"market: buy {lot_id} failed: {msg}")
            self._render_safe()
            return
        # успех: перечитать баланс/лоты/доступ (и /mine не храним в state)
        try:
            fetched = self._market_fetch_all(base, headers)
            with self._market_lock:
                self._market_req_seq += 1
                rseq = self._market_req_seq
                if rseq <= buy_seq:
                    rseq = buy_seq + 1
                    self._market_req_seq = rseq
            finished = time.monotonic()
            self._market_apply_fetch(generation, rseq, fetched, finished)
        except Exception as exc:
            self._dbg(f"market: post-buy refresh failed: {exc}")
        snapshot = None
        with self._market_lock:
            if generation == self._market_gen:
                self._market["buying"] = {
                    "id": int(lot_id), "state": "done",
                    "message": done_message,
                    "ts": int(time.time() * 1000)}
                snapshot = self._market_snapshot_locked()
        if snapshot is not None:
            self._write_market_state_snapshot(snapshot)
            self._log_market_result(snapshot)
            self._dbg(f"market: buy {lot_id} done")
        self._render_safe()

    @staticmethod
    def _num_or_none(value: object) -> Optional[float]:
        """Число из int/float/строки ("78", "0.78", "78%"), иначе None."""
        if value is None or isinstance(value, bool):
            return None
        if isinstance(value, (int, float)):
            return float(value)
        text = str(value).strip().replace(",", ".").replace("%", "")
        if not text:
            return None
        try:
            return float(text)
        except (TypeError, ValueError):
            return None

    def _parse_vitals(self, payload: object) -> Optional[dict]:
        """Разобрать ответ /api/dino/me.

        Возвращает:
        - dict с полями health/stamina/thirst/hunger (значения или None);
        - None, если дино мёртв/оффлайн (state != alive) — виталии сбрасываем;
        - {} (пусто), если данных нет вовсе — старые виталии не трогаем.
        """
        if not isinstance(payload, dict):
            return {}
        data = payload
        # на случай вложенного ответа: {ok,dino:{...}} / {data:{...}} / {player:{...}}
        for key in ("dino", "data", "player", "me", "result"):
            nested = data.get(key)
            if isinstance(nested, dict) and any(
                    field in nested for field in
                    ("health", "stamina", "hunger", "thirst", "state")):
                data = nested
                break
        state = str(data.get("state") or "").strip().lower()
        fields = ("health", "stamina", "hunger", "thirst")
        has_values = any(data.get(field) is not None for field in fields) or \
            data.get("food") is not None or data.get("foodValue") is not None
        if not state and not has_values:
            return {}  # ошибка/пустой ответ — не затираем последние виталии
        if state and state != "alive":
            return None  # мёртв/оффлайн
        out: dict = {}
        for key in fields:
            value = data.get(key)
            if value is None and key == "hunger":
                value = data.get("food")
                if value is None:
                    value = data.get("foodValue")
            out[key] = self._num_or_none(value)
        if not any(value is not None for value in out.values()):
            return {}  # state=alive без чисел — считаем ответ неполным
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
                    "species": _dino_species(item.get("dinoClass") or ""),
                    "steamId": self._kf_id(item),
                }
            elif not item.get("isDead"):
                friends.append({
                    "frac": frac,
                    "name": str(item.get("playerName") or "—"),
                    "dino": _dino_ru(item.get("dinoClass") or ""),
                    "grow": grow,
                    "species": _dino_species(item.get("dinoClass") or ""),
                    "steamId": self._kf_id(item),
                })
        self.self_frac = self_pos
        self._self_info = self_info if self_pos else {}
        if self._self_info.get("steamId") and not self._kf_self_id:
            # self steamId из карты (если килл-фид не опрашивает /api/me)
            self._kf_self_id = str(self._self_info["steamId"])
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
            parsed = self._parse_vitals(vitals)
            if parsed is None:
                if self.vitals is not None:
                    self._dbg("vitals: dino dead/offline -> clear")
                self.vitals = None
                self._vitals_ok_at = 0.0
            elif parsed:
                self.vitals = parsed
                self._vitals_ok_at = time.monotonic()
            else:
                self._dbg("vitals: empty payload, keep last")

    def _apply_cookie(self, cookie: str) -> None:
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            live = {}
            self.cfg.data["live"] = live
        live["enabled"] = True
        live["cookie"] = cookie
        self._account_verified = None
        self.cfg.save()
        self._notice("Cookie получен — подключаюсь", 3)
        self._live_error = None
        self._restart_live()
        self._write_launcher_state()

    def set_base_url(self, value: object) -> None:
        """Переключить зеркало Genoma (.online / .ru); cookie сбрасывается."""
        base = normalize_genoma_base(value)
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            live = {}
            self.cfg.data["live"] = live
        if normalize_genoma_base(live.get("base_url")) == base:
            return
        live["base_url"] = base
        live.pop("cookie", None)
        self._account_verified = False
        self.cfg.save()
        self._notice("Сервер Genoma: " + base, 3)
        self._restart_live()
        self._write_launcher_state()
        self.render()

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
            self._apply_killfeed_updates()
            self._guard_game_only_menu()
            self._update_visibility()
            self._save_view_if_needed()
            now = time.time()
            if now - self._kf_check_at > 1.0:
                self._kf_check_at = now
                self._service_killfeed()
            if now - self._live_service_at > 1.0:
                self._live_service_at = now
                self._service_live()
            if now - self._heat_service_at > 1.0:
                self._heat_service_at = now
                self._service_heatmap()
            if now - self._parked_service_at > 1.0:
                self._parked_service_at = now
                self._service_parked()
            if now - self._growth_service_at > self.GROWTH_POLL_SECONDS:
                self._growth_service_at = now
                self._service_growth_stop()
            if now - self._teleport_service_at > 1.0:
                self._teleport_service_at = now
                self._service_teleport()
            # аккаунт/чат/уведомления и рынок: только фоновые потоки, тик не ждёт
            if now - self._account_service_at > 0.25:
                self._account_service_at = now
                self._service_account()
            try:
                now_ms = int(now * 1000)
                with self._notif_lock:
                    self._prune_notifications_locked(now_ms)
            except Exception:
                pass
            if now - self._market_service_at > 0.5:
                self._market_service_at = now
                self._service_market()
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
            "accept_teleport": self._hotkey_accept_teleport,
            "quit": self.quit,
        }
        # «Показать/скрыть», лаунчер, принятие телепорта и выход работают
        # всегда. Зум/фоллоу/большая карта/режим правки — когда оверлей виден
        # (или открыт лаунчер/редактор), а не только когда фокус в окне игры:
        # детект игры может не сработать, а зум должен работать и вне игры.
        always = {"settings", "quit", "toggle_visible", "accept_teleport"}
        contextual = {"toggle_interactive", "zoom_in", "zoom_out", "follow",
                      "big_map"}
        overlay_visible = bool(self._map_visible or self._launcher_visible
                               or self._editor_open)
        # «+» и «-» в основном ряду (VK_OEM_PLUS/MINUS) плюс NumPad +/-.
        zoom_aliases = {0xBB: (0x6B,), 0xBD: (0x6D,)}
        typing = bool(getattr(self, "_ui_typing", False))
        for action, name in (self.cfg.data.get("hotkeys") or {}).items():
            vk = vk_for_name(name)
            if vk is None:
                continue
            aliases = zoom_aliases.get(vk, ()) if action in ("zoom_in", "zoom_out") else ()
            primary_down = bool(key_down(vk))
            alias_state = {alt: bool(key_down(alt)) for alt in aliases}
            down = primary_down or any(alias_state.values())
            was_down = bool(self._prev.get(vk, False))
            # _prev обновляем ВСЕГДА (и для алиасов), даже когда ввод подавляет
            # действия: клавиша, зажатая во время печати, не должна сработать
            # после отпускания или снятия флага.
            self._prev[vk] = down
            for alt, alt_down in alias_state.items():
                self._prev[alt] = alt_down
            if typing:
                continue  # пользователь печатает в input/textarea — тишина
            if down and not was_down and action in actions:
                allowed = action in always or (
                    action in contextual
                    and (overlay_visible or self._game_foreground()))
                if action == "big_map":
                    # game_only: меню только в игре и только когда игра в
                    # фокусе; закрыть уже открытое меню по M можно всегда.
                    # Без game_only — прежние широкие правила открытия.
                    if self._big_mode:
                        allowed = True
                    elif bool(self.ui.get("game_only")):
                        allowed = self._game_foreground()
                    else:
                        allowed = (self._game_foreground()
                                   or self._game_process_running()
                                   or self._launcher_visible
                                   or self._map_visible
                                   or self._hud_visible)
                if allowed:
                    try:
                        actions[action]()
                    except Exception as exc:
                        sys.stderr.write(f"hotkey {name}: {exc}\n")
        try:
            self.root.after(50, self._poll_hotkeys)
        except Exception:
            pass

    # -- жизненный цикл ----------------------------------------------------- #

    def quit(self) -> None:
        if self._quitting:
            return
        self._quitting = True
        # фокус после меню больше не восстанавливаем: приложение выходит
        self._big_prev_hwnd = 0
        self._focus_restore_gen = int(
            getattr(self, "_focus_restore_gen", 0) or 0) + 1
        self._live_stop.set()
        # редактор и режим правки закрываются вместе с приложением
        self._editor_open = False
        self._edit_mode = False
        self._reset_ui_typing("quit")
        self._save_view_if_needed(force=True)
        self._persist_geometry()
        self.cfg.save()
        # финальное состояние: Electron прячет оверлеи
        self._launcher_visible = False
        self._map_visible = False
        self._hud_visible = False
        self._write_overlay_state()
        self._write_launcher_state()
        self._stop_host()
        # добить остатки прошлых backend-процессов (кроме себя/родителя)
        try:
            ended = cleanup_stale_processes()
        except Exception:
            ended = []
        if ended:
            self._dbg(f"quit: terminated stale backends {ended}")
        try:
            self.root.quit()
        except Exception:
            pass

    def _shutdown(self) -> None:
        already = self._quitting
        self._quitting = True
        self._reset_ui_typing("shutdown")
        self._big_prev_hwnd = 0
        self._focus_restore_gen = int(
            getattr(self, "_focus_restore_gen", 0) or 0) + 1
        try:
            self._live_stop.set()
        except Exception:
            pass
        if not already:
            # выход без quit() (Ctrl+C/ошибка): тоже гасим хост и хвосты
            try:
                self._save_view_if_needed(force=True)
                self._persist_geometry()
                self.cfg.save()
            except Exception:
                pass
        self._stop_host()
        try:
            cleanup_stale_processes()
        except Exception:
            pass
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

    # прошлые backend-процессы (например, после падения Electron) не должны
    # остаться вторым писателем state-файлов
    try:
        stale_pids = cleanup_stale_processes()
    except Exception:
        stale_pids = []
    if stale_pids:
        sys.stderr.write(f"закрыты старые backend-процессы: {stale_pids}\n")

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
