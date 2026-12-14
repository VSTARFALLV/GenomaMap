#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
The Isle (Evrima) — Minimap Overlay.

Миникарта-оверлей для неофициальных серверов. Программа НЕ читает память игры,
НЕ внедряется в процесс, НЕ автоматизирует игру. Это просто всегда-сверху
картинка карты в углу экрана, на которой вы сами отмечаете своё положение.

Горячие клавиши (по умолчанию, меняются в config.json):
    F8  — показать / скрыть оверлей
    F9  — режим правки (клики проходят в оверлей, а не в игру)
    F7  — следующая карта из папки maps/
    F6  — увеличить размер
    F5  — уменьшить размер
    F4  — сетка вкл/выкл
    F12 — выход
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import base64
import io
import json
import math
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
import tkinter.font as tkfont
from tkinter import ttk
import urllib.request
from urllib.parse import quote
from typing import Dict, List, Optional, Tuple

try:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageTk
except ImportError:  # pragma: no cover
    sys.stderr.write(
        "Не найден Pillow. Установите его командой:\n    python -m pip install pillow\n"
    )
    sys.exit(1)


# --------------------------------------------------------------------------- #
# Win32
# --------------------------------------------------------------------------- #

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
LWA_ALPHA = 0x00000002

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


def game_running() -> bool:
    """Ищет процесс или окно The Isle (Evrima)."""
    class PROCESSENTRY32(ctypes.Structure):
        _fields_ = [
            ("dwSize", wt.DWORD), ("cntUsage", wt.DWORD), ("th32ProcessID", wt.DWORD),
            ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)), ("th32ModuleID", wt.DWORD),
            ("cntThreads", wt.DWORD), ("th32ParentProcessID", wt.DWORD),
            ("pcPriClassBase", wt.LONG), ("dwFlags", wt.DWORD), ("szExeFile", wt.WCHAR * 260),
        ]

    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    snap = kernel32.CreateToolhelp32Snapshot(0x2, 0)
    if not snap or snap == -1:
        return False
    entry = PROCESSENTRY32()
    entry.dwSize = ctypes.sizeof(entry)
    found = False
    try:
        ok = kernel32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            name = (entry.szExeFile or "").lower()
            if "theisleclient" in name or ("theisle" in name and "shipping" in name):
                found = True
                break
            ok = kernel32.Process32NextW(snap, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snap)
    return found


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


def show_splash() -> None:
    """Анимированная заставка: неоновая надпись расплывается на фоне."""
    try:
        width, height = 780, 440
        root = tk.Tk()
        root.overrideredirect(True)
        root.attributes("-topmost", True)
        sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
        root.geometry(f"{width}x{height}+{(sw - width) // 2}"
                      f"+{(sh - height) // 2}")
        root.configure(bg="#050309")
        canvas = tk.Canvas(root, width=width, height=height, bg="#050309",
                           highlightthickness=0, bd=0)
        canvas.pack()

        scale = 2
        W, H = width * scale, height * scale
        base = Image.new("RGBA", (W, H), (6, 4, 12, 255))
        gradient = _gradient_image((W, H), "#0b0718", "#160c26")
        base.paste(gradient, (0, 0))
        vignette = Image.new("L", (W, H), 0)
        vd = ImageDraw.Draw(vignette)
        vd.ellipse([-W * 0.15, -H * 0.2, W * 1.15, H * 1.2], fill=110)
        vignette = vignette.filter(ImageFilter.GaussianBlur(120 * scale // 2))
        dark = Image.new("RGBA", (W, H), (2, 1, 5, 255))
        base = Image.composite(base, dark, vignette)

        orbs = []
        colors = ["#6d28d9", "#e879f9", "#22d3ee", "#a855f7", "#f472b6"]
        sizes = (420, 300, 340, 260, 380)
        for color, size in zip(colors, sizes):
            radius = size * scale // 2
            sprite = Image.new("RGBA", (radius * 2, radius * 2), (0, 0, 0, 0))
            ImageDraw.Draw(sprite).ellipse(
                [0, 0, radius * 2 - 1, radius * 2 - 1],
                fill=tuple(int(color.lstrip("#")[i:i + 2], 16)
                           for i in (0, 2, 4)) + (34,))
            sprite = sprite.filter(ImageFilter.GaussianBlur(16 * scale))
            orbs.append({"sprite": sprite, "radius": radius})

        font_path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"),
                                 "Fonts", "segoeuib.ttf")
        try:
            title_font = ImageFont.truetype(font_path, 86 * scale)
            sub_font = ImageFont.truetype(font_path, 20 * scale)
            small_font = ImageFont.truetype(font_path, 14 * scale)
        except Exception:
            title_font = ImageFont.load_default(size=86 * scale)
            sub_font = ImageFont.load_default(size=20 * scale)
            small_font = ImageFont.load_default(size=14 * scale)

        started = time.time()
        duration = 1.6
        phase_out = {"value": 1.0}

        def render(now: float) -> None:
            t = now - started
            frame = base.copy()
            for index, orb in enumerate(orbs):
                angle = t * (0.5 + index * 0.12) + index * 1.4
                cx = W / 2 + math.cos(angle) * (W * 0.28)
                cy = H / 2 + math.sin(angle * 1.25) * (H * 0.24)
                frame.paste(orb["sprite"],
                            (int(cx - orb["radius"]), int(cy - orb["radius"])),
                            orb["sprite"])
            layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            draw = ImageDraw.Draw(layer)
            # мягкие плавные фазы через smoothstep
            def _ease(value: float) -> float:
                value = max(0.0, min(1.0, value))
                return value * value * (3.0 - 2.0 * value)

            if t < 0.55:
                progress = _ease(t / 0.55)
                blur = (1.0 - progress) * 10.0
                alpha = progress
            elif t < 1.2:
                progress = 1.0
                blur = 0.5 + (math.sin(t * 3.0) + 1.0) * 0.25
                alpha = 1.0
            else:
                progress = _ease((t - 1.2) / (duration - 1.2))
                blur = progress * 12.0
                alpha = 1.0 - progress
            glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
            gdraw = ImageDraw.Draw(glow)
            gdraw.text((W / 2, H / 2 - 24 * scale), "GENOMAMAP",
                       font=title_font, anchor="mm",
                       fill=(168, 85, 247, int(150 * alpha)),
                       stroke_width=4 * scale,
                       stroke_fill=(232, 121, 249, int(110 * alpha)))
            glow = glow.filter(ImageFilter.GaussianBlur(6 * scale))
            layer = Image.alpha_composite(layer, glow)
            draw = ImageDraw.Draw(layer)
            draw.text((W / 2, H / 2 - 24 * scale), "GENOMAMAP",
                      font=title_font, anchor="mm",
                      fill=(248, 240, 255, int(255 * alpha)),
                      stroke_width=scale,
                      stroke_fill=(60, 24, 90, int(220 * alpha)))
            if blur > 0.4:
                layer = layer.filter(ImageFilter.GaussianBlur(blur * scale / 2))
            if t > 0.6:
                sub_alpha = _ease(min(1.0, (t - 0.6) / 0.4)) * max(
                    0.0, 1.0 - _ease(max(0.0, (t - 1.2) / 0.4)))
                draw = ImageDraw.Draw(layer)
                draw.text((W / 2, H / 2 + 54 * scale), "THE ISLE  ·  EVRIMA",
                          font=sub_font, anchor="mm",
                          fill=(214, 190, 240, int(190 * sub_alpha)))
            frame = Image.alpha_composite(frame, layer)
            frame = frame.resize((width, height), Image.LANCZOS)
            photo = _pil_photo(canvas, frame.convert("RGB"))
            canvas.delete("all")
            canvas.create_image(0, 0, anchor="nw", image=photo)
            canvas.image = photo
            if t < duration:
                root.after(33, lambda: render(time.time()))
            else:
                fade_out(10)

        def fade_out(step: int) -> None:
            if step <= 0:
                try:
                    root.destroy()
                except Exception:
                    pass
                return
            try:
                root.attributes("-alpha", step / 10)
            except Exception:
                pass
            root.after(20, lambda: fade_out(step - 1))

        root.attributes("-alpha", 0.0)
        root.after(60, lambda: render(time.time()))
        root.after(120, lambda: root.attributes("-alpha", 1.0))
        root.mainloop()
    except Exception:
        pass


def key_down(vk: int) -> bool:
    return bool(ctypes.windll.user32.GetAsyncKeyState(vk) & 0x8000)


# --------------------------------------------------------------------------- #
# Конфигурация
# --------------------------------------------------------------------------- #

DEFAULTS: dict = {
    "map": "",
    "size": 360,
    "alpha": 0.92,
    "x": None,
    "y": None,
    "corner": "tr",          # br | bl | tr | tl
    "top_inset": 56,         # отступ сверху, чтобы не закрывать Ping/FPS
    "margin": 16,
    "show_grid": False,
    "launcher_gl": True,
    "show_axis": False,      # подписи координат по краям (по умолчанию выкл)
    "grid_letters": "ABCDEFGHIJ",
    "grid_rows": 10,
    "hotkeys": {
        "toggle_visible": "F8",
        "toggle_interactive": "F9",
        "zoom_in": "F3",
        "zoom_out": "F2",
        "calibrate": "F11",
        "follow": "F1",
        "login": "F5",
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
    "auto_cookie": True,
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
        "x": None,
        "y": None,
        "opacity": 0.94,
        "stats": {"health": True, "stamina": True, "thirst": False, "hunger": False},
    },
    "onboarding_done": False,
    "markers": {},           # "gateway.png": {"fx": 0.5, "fy": 0.5}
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
                self.data["hotkeys"] = {**DEFAULTS["hotkeys"], **(loaded.get("hotkeys") or {})}
                if not isinstance(self.data.get("markers"), dict):
                    self.data["markers"] = {}
        except FileNotFoundError:
            self.save()
        except Exception as exc:
            sys.stderr.write(f"config.json не прочитан ({exc}), беру значения по умолчанию\n")

    def save(self) -> None:
        try:
            with open(self.path, "w", encoding="utf-8") as fh:
                json.dump(self.data, fh, ensure_ascii=False, indent=2)
        except Exception as exc:
            sys.stderr.write(f"Не удалось сохранить конфиг: {exc}\n")


# --------------------------------------------------------------------------- #
# Оверлей
# --------------------------------------------------------------------------- #

CAPTION_H = 26
IMAGE_EXT = (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif")


def _fmt_coord(value: float) -> str:
    """Короткая подпись координаты для шкалы карты."""
    v = int(round(value))
    if abs(v) >= 10000:
        return f"{v / 1000:.0f}k"
    return str(v)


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


COOKIE_PAGE = "https://www.genoma-evrima.ru/map.html"
LOGIN_PAGE = "https://www.genoma-evrima.ru/auth/steam"
LAST_BROWSER_UA = ""
DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"
)


def fetch_browser_cookie(profile_dir: str, interactive: bool = False,
                         wait_seconds: float = 4.0) -> Optional[str]:
    """Берёт genoma.sid из отдельного профиля Edge/Chrome (Playwright)."""
    global LAST_BROWSER_UA
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        return None
    for channel in ("msedge", "chrome"):
        try:
            with sync_playwright() as p:
                ctx = p.chromium.launch_persistent_context(
                    profile_dir, channel=channel, headless=not interactive,
                    no_viewport=interactive,
                    args=["--no-first-run", "--no-default-browser-check",
                          "--start-maximized"],
                )
                try:
                    page = ctx.pages[0] if ctx.pages else ctx.new_page()
                    try:
                        LAST_BROWSER_UA = page.evaluate("() => navigator.userAgent")
                    except Exception:
                        pass
                    page.goto(LOGIN_PAGE if interactive else COOKIE_PAGE,
                              wait_until="domcontentloaded", timeout=60000)
                    # если открылась страница согласия Steam с сохранённой
                    # сессией — жмём «Войти» сами, пароль не нужен
                    if "steamcommunity.com" in page.url:
                        try:
                            page.wait_for_selector("#imageLogin", timeout=5000)
                            page.click("#imageLogin", timeout=5000)
                        except Exception:
                            pass
                        try:
                            page.wait_for_url(
                                "https://www.genoma-evrima.ru/**", timeout=20000
                            )
                        except Exception:
                            pass
                    deadline = time.time() + wait_seconds
                    while True:
                        for c in ctx.cookies("https://www.genoma-evrima.ru"):
                            if c.get("name") == "genoma.sid" and c.get("value"):
                                value = str(c["value"])
                                if "%" not in value and ":" in value:
                                    value = quote(value, safe="")
                                _persist_session_cookies(ctx)
                                return "genoma.sid=" + value
                        if not interactive or time.time() >= deadline:
                            return None
                        page.wait_for_timeout(1500)
                finally:
                    ctx.close()
        except Exception:
            continue
    return None


def _persist_session_cookies(ctx) -> None:
    """Сессионные cookies (Steam) делаем постоянными, иначе вход каждый раз."""
    try:
        renewed = []
        for c in ctx.cookies():
            if c.get("expires", -1) and float(c.get("expires", -1)) > 0:
                continue
            item = {
                "name": c["name"],
                "value": c["value"],
                "domain": c["domain"],
                "path": c.get("path", "/"),
                "expires": time.time() + 30 * 86400,
            }
            for key in ("httpOnly", "secure", "sameSite"):
                if c.get(key):
                    item[key] = c[key]
            renewed.append(item)
        if renewed:
            ctx.add_cookies(renewed)
            time.sleep(0.3)
    except Exception:
        pass


def _shade(color: str, factor: float) -> str:
    try:
        text = color.lstrip("#")
        r, g, b = (int(text[i:i + 2], 16) for i in (0, 2, 4))
        r, g, b = (max(0, min(255, int(c * factor))) for c in (r, g, b))
        return f"#{r:02x}{g:02x}{b:02x}"
    except Exception:
        return color


def _mix(first: str, second: str, amount: float) -> str:
    try:
        a = [int(first.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4)]
        b = [int(second.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4)]
        amount = max(0.0, min(1.0, amount))
        values = [int(a[i] + (b[i] - a[i]) * amount) for i in range(3)]
        return "#{:02x}{:02x}{:02x}".format(*values)
    except Exception:
        return first


def _rounded_mask(size: Tuple[int, int], radius: int) -> "Image.Image":
    mask = Image.new("L", size, 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=255)
    return mask


def _gradient_image(size: Tuple[int, int], first: str,
                    second: str) -> "Image.Image":
    image = Image.new("RGB", size)
    draw = ImageDraw.Draw(image)
    height = max(1, size[1])
    for y in range(height):
        draw.line([(0, y), (size[0], y)],
                  fill=_mix(first, second, y / max(1, height - 1)))
    return image


def _pil_photo(master, image: "Image.Image") -> tk.PhotoImage:
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    data = base64.b64encode(buffer.getvalue()).decode("ascii")
    return tk.PhotoImage(master=master, data=data)


class RoundedButton(tk.Canvas):
    """Кнопка со скруглёнными углами и hover-эффектом."""

    def __init__(self, master, text, command=None, width=200, height=44,
                 radius=16, bg="#0b0f14", fill="#e2b44f", hover="#f0c96a",
                 fg="#0b0f14", font=None, outline="", animated=False):
        super().__init__(master, width=width, height=height, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self._command = command
        self._fill = fill
        self._hover_fill = hover
        self._text = text
        self._fg = fg
        self._font = font or ("Segoe UI", 10, "bold")
        self._radius = radius
        self._outline = outline
        self._animated = bool(animated)
        self._sheen = 0.0
        self._current = fill
        self._paint(fill)
        self.bind("<ButtonPress-1>", self._press)
        self.bind("<ButtonRelease-1>", self._release)
        self.bind("<Enter>", lambda _e: self._paint(self._hover_fill))
        self.bind("<Leave>", lambda _e: self._paint(self._fill))
        if self._animated:
            self.after(50, self._sheen_tick)

    def _sheen_tick(self) -> None:
        if not self.winfo_exists():
            return
        self._sheen = (self._sheen + 0.01) % 1.0
        self._paint(self._current)
        self.after(50, self._sheen_tick)

    def _paint(self, fill: str) -> None:
        self.delete("all")
        self._current = fill
        w = int(float(self["width"]))
        h = int(float(self["height"]))
        r = min(self._radius, w // 2, h // 2)
        scale = 4
        size = (w * scale, h * scale)
        gradient = _gradient_image(size, _shade(fill, 1.26),
                                   _shade(fill, 0.78))
        base = Image.new("RGB", size, self["bg"])
        base.paste(gradient, (0, 0), _rounded_mask(size, r * scale))
        if self._animated:
            sheen = Image.new("RGBA", size, (0, 0, 0, 0))
            sheen_draw = ImageDraw.Draw(sheen)
            band = max(24, int(w * scale * 0.18))
            x = int(-w * scale * 0.6 + self._sheen * (w * scale * 2.2))
            sheen_draw.polygon(
                [(x, 0), (x + band, 0), (x + band * 0.55, h * scale),
                 (x - band * 0.45, h * scale)],
                fill=(255, 255, 255, 24))
            sheen = sheen.filter(ImageFilter.GaussianBlur(2 * scale))
            mask = _rounded_mask(size, r * scale)
            sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), mask))
            base = Image.alpha_composite(base.convert("RGBA"), sheen).convert(
                "RGB")
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.create_image(0, 0, anchor="nw", image=self._photo)
        if self._outline:
            self.create_rectangle(1, 1, w - 1, h - 1, outline=self._outline)
        self.create_text(w / 2, h / 2, text=self._text, fill=self._fg,
                         font=self._font)

    def _press(self, _event) -> None:
        self._paint(_shade(self._fill, 0.82))
        self.move("all", 0, 1)

    def _release(self, _event) -> None:
        self._paint(self._hover_fill)
        self.move("all", 0, -1)
        if self._command:
            self._command()

    def set_text(self, text: str) -> None:
        self._text = text
        self._paint(self._fill)

    def set_style(self, fill: str, fg: str | None = None,
                  hover: str | None = None) -> None:
        self._fill = fill
        self._hover_fill = hover or _shade(fill, 1.12)
        if fg is not None:
            self._fg = fg
        self._paint(self._fill)


def _round_rect(canvas, x1, y1, x2, y2, radius, fill, outline=""):
    radius = min(radius, (x2 - x1) // 2, (y2 - y1) // 2)
    canvas.create_rectangle(x1 + radius, y1, x2 - radius, y2,
                            fill=fill, outline="")
    canvas.create_rectangle(x1, y1 + radius, x2, y2 - radius,
                            fill=fill, outline="")
    for x, y, start in ((x1, y1, 90), (x2 - 2 * radius, y1, 0),
                        (x1, y2 - 2 * radius, 180),
                        (x2 - 2 * radius, y2 - 2 * radius, 270)):
        canvas.create_arc(x, y, x + 2 * radius, y + 2 * radius, start=start,
                          extent=90, fill=fill, outline="")


class RoundedCheck(tk.Canvas):
    """Чекбокс в стиле лаунчера."""

    def __init__(self, master, text, variable, command=None,
                 bg="#0f151d", fg="#dbe6f0", accent="#e2b44f",
                 font=("Segoe UI", 9)):
        self.variable = variable
        self.command = command
        self._text = text
        self._font = font
        self._fg = fg
        self._accent = accent
        width = tkfont.Font(font=font).measure(text) + 30
        super().__init__(master, width=width, height=26, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self.bind("<Button-1>", self._toggle)
        self._paint()

    def _paint(self) -> None:
        self.delete("all")
        selected = bool(self.variable.get())
        fill = self._accent if selected else "#141c24"
        outline = self._accent if selected else "#2a3d4d"
        w = int(float(self["width"]))
        h = 26
        scale = 4
        size = (w * scale, h * scale)
        base = Image.new("RGB", size, self["bg"])
        draw = ImageDraw.Draw(base)
        draw.rounded_rectangle([3 * scale, 5 * scale, 21 * scale, 23 * scale],
                               radius=5 * scale, fill=fill,
                               outline=outline, width=scale)
        if selected:
            draw.line([(7 * scale, 14 * scale), (11 * scale, 19 * scale),
                       (18 * scale, 9 * scale)], fill="#0a0e12",
                      width=2 * scale, joint="curve")
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.create_image(0, 0, anchor="nw", image=self._photo)
        self.create_text(28, 14, anchor="w", text=self._text,
                         fill=self._fg, font=self._font)

    def _toggle(self, _event=None) -> None:
        self.variable.set(not bool(self.variable.get()))
        self._paint()
        if self.command:
            self.command()


class RoundedRadio(tk.Canvas):
    """Радиокнопка в стиле лаунчера."""

    def __init__(self, master, text, variable, value, command=None,
                 bg="#0f151d", fg="#dbe6f0", accent="#e2b44f",
                 font=("Segoe UI", 9)):
        self.variable = variable
        self.value = value
        self.command = command
        self._text = text
        self._font = font
        self._fg = fg
        self._accent = accent
        width = tkfont.Font(font=font).measure(text) + 30
        super().__init__(master, width=width, height=26, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self.bind("<Button-1>", self._select)
        variable.trace_add("write", lambda *_a: self._paint())
        self._paint()

    def _paint(self) -> None:
        self.delete("all")
        selected = self.variable.get() == self.value
        w = int(float(self["width"]))
        h = 26
        scale = 4
        size = (w * scale, h * scale)
        base = Image.new("RGB", size, self["bg"])
        draw = ImageDraw.Draw(base)
        draw.ellipse([4 * scale, 6 * scale, 20 * scale, 22 * scale],
                     fill="#141c24",
                     outline=self._accent if selected else "#2a3d4d",
                     width=2 * scale)
        if selected:
            draw.ellipse([9 * scale, 11 * scale, 15 * scale, 17 * scale],
                         fill=self._accent)
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.create_image(0, 0, anchor="nw", image=self._photo)
        self.create_text(28, 14, anchor="w", text=self._text,
                         fill=self._fg, font=self._font)

    def _select(self, _event=None) -> None:
        self.variable.set(self.value)
        if self.command:
            self.command()


class ToggleSwitch(tk.Canvas):
    """Тумблер с анимацией."""

    def __init__(self, master, variable, command=None, bg="#0f151d",
                 on_color="#e2b44f", off_color="#1b2530",
                 width=58, height=30):
        super().__init__(master, width=width, height=height, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self.var = variable
        self.command = command
        self._track_w = width
        self._track_h = height
        self._on = on_color
        self._off = off_color
        self._pos = 1.0 if bool(variable.get()) else 0.0
        self.bind("<Button-1>", self._toggle)
        variable.trace_add("write", lambda *_a: self._animate(bool(variable.get())))
        self._paint()

    def _paint(self) -> None:
        self.delete("all")
        w, h = self._track_w, self._track_h
        scale = 4
        size = (w * scale, h * scale)
        base = Image.new("RGB", size, self["bg"])
        draw = ImageDraw.Draw(base)
        color = _mix(self._off, self._on, self._pos)
        draw.rounded_rectangle([0, 0, size[0] - 1, size[1] - 1],
                               radius=(h // 2) * scale, fill=color)
        knob = (h - 8) * scale
        cx = int((4 + (w - 8 - (h - 8)) * self._pos) * scale)
        draw.ellipse([cx + scale, 5 * scale, cx + knob + scale,
                      knob + 5 * scale], fill=_shade(color, 0.55))
        draw.ellipse([cx, 4 * scale, cx + knob, 4 * scale + knob],
                     fill="#ffffff")
        draw.ellipse([cx + 2 * scale, 6 * scale, cx + knob - 2 * scale,
                      knob + 2 * scale], fill="#f2f5f8")
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.create_image(0, 0, anchor="nw", image=self._photo)

    def _toggle(self, _event=None) -> None:
        self.var.set(not bool(self.var.get()))
        if self.command:
            self.command()

    def _animate(self, target: bool) -> None:
        start = self._pos
        goal = 1.0 if target else 0.0

        def step(i: int = 1) -> None:
            self._pos = start + (goal - start) * (i / 8)
            self._paint()
            if i < 8:
                self.after(16, lambda: step(i + 1))

        step()


class NeonLabel(tk.Canvas):
    """Текст с неоновым свечением и обводкой (Pillow, сглаженный)."""

    def __init__(self, master, text, bg="#080b10", fg="#ffe9b8",
                 glow="#e2b44f", px=16, bold=True, pad=4, blur=2,
                 pulse=False):
        scale = 4
        path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts",
                            "segoeuib.ttf" if bold else "segoeui.ttf")
        try:
            font = ImageFont.truetype(path, px * scale)
        except Exception:
            font = ImageFont.load_default(size=px * scale)
        bbox = font.getbbox(text)
        text_w = max(1, bbox[2] - bbox[0])
        text_h = max(1, bbox[3] - bbox[1])
        pad_scaled = pad * scale
        blur_scaled = blur * scale
        width = text_w + pad_scaled * 2 + blur_scaled * 2
        height = text_h + pad_scaled * 2 + blur_scaled * 2
        glow_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        glow_draw = ImageDraw.Draw(glow_layer)
        origin = (pad_scaled + blur_scaled - bbox[0],
                  pad_scaled + blur_scaled - bbox[1])
        glow_draw.text(origin, text, font=font, fill=glow,
                       stroke_width=2 * scale, stroke_fill=glow)
        glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(blur_scaled))
        base = Image.new("RGB", (width, height), bg)
        base.paste(glow_layer, (0, 0), glow_layer)
        sharp = ImageDraw.Draw(base)
        sharp.text(origin, text, font=font, fill=fg,
                   stroke_width=scale, stroke_fill="#241806")
        base = base.resize((max(1, width // scale), max(1, height // scale)),
                           Image.LANCZOS)
        super().__init__(master, width=base.width, height=base.height, bg=bg,
                         highlightthickness=0, bd=0)
        self._photo = _pil_photo(self, base)
        self.create_image(0, 0, anchor="nw", image=self._photo)
        self._pulse_pair = None
        if pulse:
            soft = Image.blend(base, Image.new("RGB", base.size, bg), 0.28)
            self._pulse_pair = (base, soft)
            self._pulse_phase = 0.0
            self.after(80, self._pulse_tick)

    def _pulse_tick(self) -> None:
        try:
            if not self.winfo_exists() or not self._pulse_pair:
                return
            self._pulse_phase = (self._pulse_phase + 0.12) % (2 * math.pi)
            amount = 0.14 * (1.0 - math.cos(self._pulse_phase)) / 2.0
            blended = Image.blend(self._pulse_pair[0], self._pulse_pair[1],
                                  amount)
            self._photo = _pil_photo(self, blended)
            self.delete("all")
            self.create_image(0, 0, anchor="nw", image=self._photo)
            self.after(80, self._pulse_tick)
        except Exception:
            return


def _nav_icon(name: str, size: int, color: str) -> "Image.Image":
    px = size * 4
    image = Image.new("RGBA", (px, px), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    k = px / 16.0
    if name == "map":
        draw.ellipse([3 * k, 1.5 * k, 13 * k, 11 * k], outline=color,
                     width=max(1, int(1.4 * k)))
        draw.polygon([(8 * k, 14.5 * k), (4.6 * k, 8.4 * k),
                      (11.4 * k, 8.4 * k)], fill=color)
        draw.ellipse([6.6 * k, 4.6 * k, 9.4 * k, 7.4 * k], fill=color)
    elif name == "stats":
        draw.ellipse([2 * k, 2 * k, 7.5 * k, 7.5 * k], fill=color)
        draw.ellipse([6.5 * k, 2 * k, 12 * k, 7.5 * k], fill=color)
        draw.polygon([(2 * k, 5.5 * k), (12 * k, 5.5 * k), (7 * k, 13 * k)],
                     fill=color)
    elif name == "hud":
        draw.rounded_rectangle([1.5 * k, 3 * k, 14.5 * k, 13 * k],
                               radius=2.5 * k, outline=color,
                               width=max(1, int(1.2 * k)))
        draw.rounded_rectangle([3 * k, 5.2 * k, 13 * k, 6.8 * k],
                               radius=0.8 * k, fill=color)
        draw.rounded_rectangle([3 * k, 8 * k, 9.5 * k, 9.6 * k],
                               radius=0.8 * k, fill=color)
    else:
        draw.rounded_rectangle([1 * k, 4 * k, 15 * k, 12.5 * k],
                               radius=2.5 * k, outline=color,
                               width=max(1, int(1.2 * k)))
        for row in (0, 1):
            for col in range(4):
                x = 3.2 * k + col * 2.9 * k
                y = 6 * k + row * 2.2 * k
                draw.rectangle([x, y, x + 1.5 * k, y + 1.2 * k],
                               fill=color)
        draw.rectangle([5 * k, 10.4 * k, 11 * k, 11.4 * k], fill=color)
    return image.resize((size, size), Image.LANCZOS)


class GlowButton(tk.Canvas):
    """Кнопка-пилюля с неоновой градиентной обводкой, как на референсе."""

    def __init__(self, master, text, command=None, width=200, height=46,
                 bg="#0a0810", color="#a855f7", fg="#ffffff", font=None,
                 body="#141020"):
        super().__init__(master, width=width, height=height, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self._command = command
        self._text = text
        self._font = font or ("Segoe UI Semibold", 10)
        self._fg = fg
        self._color = color
        self._bg = bg
        self._body = body
        self._btn_w = width
        self._btn_h = height
        self._hover = False
        self.bind("<ButtonPress-1>", self._press)
        self.bind("<ButtonRelease-1>", self._release)
        self.bind("<Enter>", self._enter)
        self.bind("<Leave>", self._leave)
        self._paint()

    def _paint(self) -> None:
        scale = 4
        w, h = self._btn_w, self._btn_h
        W, H = w * scale, h * scale
        margin = 6 * scale
        color = _shade(self._color, 1.2 if self._hover else 1.0)
        image = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ring_mask = Image.new("L", (W, H), 0)
        ImageDraw.Draw(ring_mask).rounded_rectangle(
            [margin, margin, W - margin - 1, H - margin - 1],
            radius=(H - 2 * margin) // 2, outline=255, width=2 * scale)
        gradient = _gradient_image((W, H), _shade(color, 1.25),
                                   _shade(color, 0.6))
        ring = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ring.paste(gradient, (0, 0), ring_mask)
        glow = ring.filter(ImageFilter.GaussianBlur(6 * scale))
        body_mask = Image.new("L", (W, H), 0)
        ImageDraw.Draw(body_mask).rounded_rectangle(
            [margin, margin, W - margin - 1, H - margin - 1],
            radius=(H - 2 * margin) // 2, fill=255)
        body_gradient = _gradient_image((W, H), _shade(self._body, 1.25),
                                        _shade(self._body, 0.75))
        base = Image.new("RGB", (W, H), self._bg)
        base.paste(glow, (0, 0), glow)
        base.paste(body_gradient, (0, 0), body_mask)
        base.paste(ring, (0, 0), ring)
        draw = ImageDraw.Draw(base)
        draw.text((W / 2, H / 2), self._text, fill=self._fg, anchor="mm",
                  font=self._pil_font(int(10.5 * scale), bold=True))
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.delete("all")
        self.create_image(0, 0, anchor="nw", image=self._photo)

    @staticmethod
    def _pil_font(px: int, bold: bool = False):
        path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts",
                            "segoeuib.ttf" if bold else "segoeui.ttf")
        try:
            return ImageFont.truetype(path, px)
        except Exception:
            return ImageFont.load_default(size=px)

    def _press(self, _event) -> None:
        self.move("all", 0, 1)

    def _release(self, _event) -> None:
        self.move("all", 0, -1)
        if self._command:
            self._command()

    def _enter(self, _event) -> None:
        self._hover = True
        self._paint()

    def _leave(self, _event) -> None:
        self._hover = False
        self._paint()

    def set_text(self, text: str) -> None:
        self._text = text
        self._paint()

    def set_style(self, color: str, fg: str | None = None,
                  hover: str | None = None) -> None:
        self._color = color
        if fg is not None:
            self._fg = fg
        self._paint()


class GlowCard(tk.Frame):
    """Карточка со скруглёнными краями и мягким неоновым свечением."""

    def __init__(self, master, bg="#0a0810", fill="#141020",
                 glow="#a855f7", radius=16, inset=14):
        super().__init__(master, bg=bg)
        self._bg = bg
        self._fill = fill
        self._glow = glow
        self._radius = radius
        self._inset = inset
        self._label = tk.Label(self, bg=bg, bd=0, highlightthickness=0)
        self._label.place(x=0, y=0, relwidth=1, relheight=1)
        self.inner = tk.Frame(self, bg=fill)
        self.inner.pack(fill="both", expand=True, padx=inset, pady=inset)
        self._last = None
        self.bind("<Configure>", self._on_configure)

    def _on_configure(self, event: "tk.Event") -> None:
        size = (event.width, event.height)
        if size == self._last or event.width < 20 or event.height < 20:
            return
        self._last = size
        try:
            self._render(*size)
        except Exception:
            pass

    def _render(self, width: int, height: int) -> None:
        scale = 2
        W, H = width * scale, height * scale
        radius = self._radius * scale
        image = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        mask = Image.new("L", (W, H), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            [0, 0, W - 1, H - 1], radius=radius, fill=255)
        gradient = _gradient_image((W, H), _shade(self._glow, 1.15),
                                   _shade(self._glow, 0.55))
        body = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        body.paste(gradient, (0, 0), mask)
        glow = body.filter(ImageFilter.GaussianBlur(7 * scale))
        core = Image.new("RGB", (W, H), self._fill)
        core_mask = Image.new("L", (W, H), 0)
        ImageDraw.Draw(core_mask).rounded_rectangle(
            [2 * scale, 2 * scale, W - 2 * scale - 1, H - 2 * scale - 1],
            radius=radius - 2 * scale, fill=255)
        base = Image.new("RGB", (W, H), self._bg)
        base.paste(glow, (0, 0), glow)
        base.paste(core, (0, 0), core_mask)
        base = base.resize((width, height), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self._label.configure(image=self._photo)
        self._label.image = self._photo


class MenuButton(tk.Canvas):
    """Пункт бокового меню с иконкой и подсветкой."""

    def __init__(self, master, text, icon, command, width=182, height=38,
                 bg="#0d0b14", accent="#a855f7",
                 text_color="#c9c0dd", active=False):
        super().__init__(master, width=width, height=height, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self._text = text
        self._icon = icon
        self._command = command
        self._accent = accent
        self._text_color = text_color
        self._active = bool(active)
        self._bg = bg
        self._menu_w = width
        self._menu_h = height
        self.bind("<Button-1>", lambda _e: self._command())
        self.bind("<Enter>", self._enter)
        self.bind("<Leave>", self._leave)
        self._paint()

    def _paint(self, hover: bool = False) -> None:
        scale = 4
        w, h = self._menu_w, self._menu_h
        base = Image.new("RGB", (w * scale, h * scale), self._bg)
        if self._active or hover:
            if self._active:
                gradient = _gradient_image(
                    (w * scale, h * scale), _shade(self._accent, 1.15),
                    _shade(self._accent, 0.65))
            else:
                gradient = Image.new("RGB", (w * scale, h * scale),
                                     "#1a1626")
            base.paste(gradient, (0, 0),
                       _rounded_mask((w * scale, h * scale), 10 * scale))
        color = "#ffffff" if self._active else self._text_color
        icon = _nav_icon(self._icon, 18 * scale, color)
        base.paste(icon, (10 * scale, ((h - 18) // 2) * scale), icon)
        draw = ImageDraw.Draw(base)
        font = self._pil_font(10 * scale)
        draw.text((36 * scale, h * scale // 2), self._text, font=font,
                  fill=color, anchor="lm")
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.delete("all")
        self.create_image(0, 0, anchor="nw", image=self._photo)

    def _enter(self, _event) -> None:
        self._paint(True)

    def _leave(self, _event) -> None:
        self._paint(False)

    def set_active(self, active: bool) -> None:
        self._active = bool(active)
        self._paint(False)

    @staticmethod
    def _pil_font(px: int):
        path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts",
                            "segoeuib.ttf")
        try:
            return ImageFont.truetype(path, px)
        except Exception:
            return ImageFont.load_default(size=px)


class AnimatedAccent(tk.Canvas):
    """Переливающаяся неоновая линия по краю окна."""

    def __init__(self, master, bg="#0a0810", height=3,
                 orientation="horizontal"):
        self._orientation = orientation
        if orientation == "vertical":
            super().__init__(master, bg=bg, width=height,
                             highlightthickness=0, bd=0)
        else:
            super().__init__(master, bg=bg, height=height,
                             highlightthickness=0, bd=0)
        self._bar_height = height
        self._phase = 0.0
        self.after(50, self._tick)

    def _tick(self) -> None:
        try:
            if not self.winfo_exists():
                return
            self._draw()
            self._phase = (self._phase + 0.02) % 1.0
            self.after(50, self._tick)
        except Exception:
            return

    def _draw(self) -> None:
        horizontal = self._orientation != "vertical"
        length = self.winfo_width() if horizontal else self.winfo_height()
        if length <= 1:
            length = 1100 if horizontal else 660
        self.delete("all")
        colors = ("#a855f7", "#e879f9", "#22d3ee")
        step = max(6, length // 110)
        for x in range(0, length, step):
            position = (x / length + self._phase) % 1.0
            t = position * 3
            if t < 1:
                color = _mix(colors[0], colors[1], t)
            elif t < 2:
                color = _mix(colors[1], colors[2], t - 1)
            else:
                color = _mix(colors[2], colors[0], t - 2)
            if horizontal:
                self.create_rectangle(x, 0, x + step, self._bar_height,
                                      fill=color, outline="")
            else:
                self.create_rectangle(0, x, self._bar_height, x + step,
                                      fill=color, outline="")


class RoundedSlider(tk.Canvas):
    """Гладкий слайдер со скруглённым треком."""

    def __init__(self, master, variable, from_, to, step=1.0, width=210,
                 height=28, bg="#0f151d", color="#e2b44f", command=None):
        super().__init__(master, width=width, height=height, bg=bg,
                         highlightthickness=0, bd=0, cursor="hand2")
        self.var = variable
        self.lo = float(from_)
        self.hi = float(to)
        self.step = float(step)
        self.command = command
        self._widget_w = width
        self._widget_h = height
        self._color = color
        self.bind("<Button-1>", self._click)
        self.bind("<B1-Motion>", self._click)
        variable.trace_add("write", lambda *_a: self._paint())
        self._paint()

    def _paint(self) -> None:
        w, h = self._widget_w, self._widget_h
        scale = 4
        size = (w * scale, h * scale)
        try:
            value = float(self.var.get())
        except Exception:
            value = self.lo
        ratio = max(0.0, min(1.0, (value - self.lo) / max(0.001,
                                                      self.hi - self.lo)))
        base = Image.new("RGB", size, self["bg"])
        draw = ImageDraw.Draw(base)
        top = (h // 2 - 5) * scale
        bottom = (h // 2 + 5) * scale
        left, right = 10 * scale, (w - 10) * scale
        radius = (bottom - top) // 2
        draw.rounded_rectangle([left, top, right, bottom], radius=radius,
                               fill="#151d26")
        filled = int((right - left) * ratio)
        if filled > 2:
            gradient = _gradient_image(
                (max(2, filled), bottom - top), _shade(self._color, 1.25),
                _shade(self._color, 0.85))
            mask = _rounded_mask((max(2, filled), bottom - top),
                                 min(radius, max(2, filled) // 2))
            base.paste(gradient, (left, top), mask)
        cx = int(left + (right - left) * ratio)
        knob = 9 * scale
        draw.ellipse([cx - knob // 2 + 2 * scale, h * scale // 2 - knob // 2
                      + 2 * scale, cx + knob // 2 + 2 * scale,
                      h * scale // 2 + knob // 2 + 2 * scale],
                     fill="#05080c")
        draw.ellipse([cx - knob // 2, h * scale // 2 - knob // 2,
                      cx + knob // 2, h * scale // 2 + knob // 2],
                     fill="#ffffff", outline=self._color,
                     width=2 * scale)
        base = base.resize((w, h), Image.LANCZOS)
        self._photo = _pil_photo(self, base)
        self.delete("all")
        self.create_image(0, 0, anchor="nw", image=self._photo)

    def _click(self, event: "tk.Event") -> None:
        span = max(1, self._widget_w - 20)
        ratio = max(0.0, min(1.0, (event.x - 10) / span))
        value = self.lo + (self.hi - self.lo) * ratio
        if self.step:
            value = round(value / self.step) * self.step
        self.var.set(value)
        if self.command:
            self.command()


class ScrollFrame(tk.Frame):
    """Прокручиваемая область для длинных списков."""

    def __init__(self, master, bg: str, height: int = 300):
        super().__init__(master, bg=bg, height=height)
        self.pack_propagate(False)
        self.canvas = tk.Canvas(self, bg=bg, highlightthickness=0, bd=0)
        self.inner = tk.Frame(self.canvas, bg=bg)
        self._window = self.canvas.create_window((0, 0), window=self.inner,
                                                 anchor="nw")
        self.canvas.pack(side="left", fill="both", expand=True)
        self.track = tk.Canvas(self, width=6, bg=bg, highlightthickness=0,
                               bd=0)
        self.track.pack(side="right", fill="y")
        self.canvas.configure(yscrollcommand=self._on_scroll)
        self.inner.bind("<Configure>", self._sync)
        self.canvas.bind("<Configure>",
                         lambda e: self.canvas.itemconfigure(self._window,
                                                             width=e.width))
        self._bg = bg
        self.bind("<Enter>", self._grab_wheel)
        self.bind("<Leave>", self._release_wheel)

    def _sync(self, _event=None) -> None:
        self.canvas.configure(scrollregion=self.canvas.bbox("all"))
        self._draw_track()

    def _wheel(self, event) -> None:
        self.canvas.yview_scroll(int(-event.delta / 120), "units")

    def _grab_wheel(self, _event=None) -> None:
        self.canvas.bind_all("<MouseWheel>", self._wheel)

    def _release_wheel(self, _event=None) -> None:
        self.canvas.unbind_all("<MouseWheel>")

    def _on_scroll(self, first: str, last: str) -> None:
        self._draw_track(first, last)

    def _draw_track(self, first: str = "0.0", last: str = "1.0") -> None:
        try:
            self.track.delete("all")
            height = max(1, self.track.winfo_height())
            if not self.track.winfo_ismapped():
                return
            top = int(float(first) * height)
            bottom = int(float(last) * height)
            if bottom - top < 24:
                bottom = min(height, top + 24)
            self.track.create_rectangle(1, 0, 5, height, fill="#171224",
                                        outline="")
            _round_rect(self.track, 1, top, 5, bottom, 2, "#5b3f86")
        except Exception:
            return


class MinimapOverlay:
    MAX_ZOOM = 20.0
    ZOOM_STEP = 1.3
    STATS = (
        ("health", "HP", "#4ade80"),
        ("stamina", "ST", "#38bdf8"),
        ("thirst", "W", "#60a5fa"),
        ("hunger", "F", "#fbbf24"),
    )

    def __init__(self, base_dir: str) -> None:
        self.base_dir = base_dir
        self.maps_dir = os.path.join(base_dir, "maps")
        self.cfg = Config(os.path.join(base_dir, "config.json"))
        self.size = int(self.cfg.data.get("size", 360))
        self.alpha = float(self.cfg.data.get("alpha", 0.92))
        self.interactive = False

        self.maps: List[str] = self._scan_maps()
        self.map_name = self._initial_map()

        self._img: Optional[Image.Image] = None
        self._photo: Optional[ImageTk.PhotoImage] = None
        self._photo_key: Optional[Tuple[str, int]] = None
        self._rect = (0, 0, 0, 0)  # ox, oy, dw, dh

        self._prev: Dict[int, bool] = {}
        self._press: Optional[Tuple[int, int]] = None
        self._dragged = False
        self.notice: Optional[str] = None
        self.notice_until = 0.0
        self.calib: Optional[dict] = None
        self._dialog_open = False

        # live-данные с карты сервера
        self.zoom = max(1.0, min(self.MAX_ZOOM, float(self.cfg.data.get("zoom", 1.0) or 1.0)))
        self.pan: Optional[Tuple[float, float]] = None
        self.follow = bool(self.cfg.data.get("follow", True))
        self.self_frac: Optional[Tuple[float, float]] = None
        self.friends: List[dict] = []
        self.hover: Optional[int] = None
        self._resizing = False
        self._moving = False
        self._panning = False
        self.live_status = "off"
        self.vitals: Optional[dict] = None
        self.ui = self._ui_cfg()
        self._settings_win: Optional[tk.Toplevel] = None
        self._gl_proc = None
        self._gl_state_at = 0.0
        self._gl_preview_at = 0.0
        self._ipc_queue: "queue.Queue" = queue.Queue()
        self._ipc_sock = None
        self._ipc_port: Optional[int] = None
        self._game_seen: Optional[bool] = None
        self._hide_at: Optional[float] = None
        self._game_check_at = 0.0
        self._live_lock = threading.Lock()
        self._live_payload: Optional[dict] = None
        self._vitals_payload: Optional[dict] = None
        self._vitals_seen: Optional[dict] = None
        self._live_error: Optional[str] = None
        self._live_at = 0.0
        self._server_online: Optional[bool] = None
        self._live_seen: Optional[dict] = None
        self._live_stop = threading.Event()
        self._login_running = False
        self._cookie_found: Optional[str] = None
        self._edit_mode = False
        self._big_saved: Optional[Tuple[int, int, int]] = None
        self.map_started = False
        self._auto_cookie_at = 0.0

        self.root = tk.Tk()
        self.root.title("GenomaMap — The Isle")
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.configure(bg="#0b0f14")
        try:
            icon = os.path.join(getattr(sys, "_MEIPASS", self.base_dir),
                                "icon.ico")
            if os.path.isfile(icon):
                self.root.iconbitmap(default=icon)
        except Exception:
            pass

        self.canvas = tk.Canvas(
            self.root, bg="#0b0f14", highlightthickness=0, bd=0, cursor="crosshair"
        )
        self.canvas.pack(fill="both", expand=True)

        self.font_cap = tkfont.Font(family="Segoe UI", size=10)
        self.font_grid = tkfont.Font(family="Segoe UI", size=7)
        self.font_hint = tkfont.Font(family="Segoe UI", size=8)

        self._place_window()
        self._bind()
        self._init_hud()
        self._load_image()
        self.render()
        self._apply_flags()
        self.root.after(50, self._poll_hotkeys)
        self.root.after(1200, self._first_run_tip)
        threading.Thread(target=self._ipc_loop, daemon=True).start()
        self.root.after(50, self._tick_ipc)

    # -- служебное ---------------------------------------------------------- #

    def _scan_maps(self) -> List[str]:
        if not os.path.isdir(self.maps_dir):
            os.makedirs(self.maps_dir, exist_ok=True)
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
        stats = ui.get("stats")
        if not isinstance(stats, dict):
            stats = {}
            ui["stats"] = stats
        for key, _label, _color in self.STATS:
            stats.setdefault(key, False)
        return ui

    def _selected_stats(self) -> List[Tuple[str, str, str]]:
        stats = self.ui.get("stats") or {}
        return [spec for spec in self.STATS if stats.get(spec[0])]

    def _panel_height(self) -> int:
        if not self.ui.get("show_stats", True):
            return 0
        if self.ui.get("position") != "panel":
            return 0
        count = len(self._selected_stats())
        return count * 16 + 8 if count else 0

    def _win_height(self) -> int:
        if not self.ui.get("show_stats", True):
            return self.size
        if self.ui.get("position") == "panel":
            return self.size + self._panel_height()
        return self.size + CAPTION_H

    def _place_window(self) -> None:
        margin = int(self.cfg.data.get("margin", 16))
        left, top, right, bottom = work_area()
        w, h = self.size, self._win_height()
        x, y = self.cfg.data.get("x"), self.cfg.data.get("y")
        if isinstance(x, int) and isinstance(y, int):
            x = min(max(x, left), max(left, right - w))
            y = min(max(y, top), max(top, bottom - h))
        else:
            corner = str(self.cfg.data.get("corner", "br")).lower()
            x = right - w - margin if "r" in corner else left + margin
            inset = int(self.cfg.data.get("top_inset", 56)) if "t" in corner else margin
            y = bottom - h - margin if "b" in corner else top + inset
        self.root.geometry(f"{w}x{h}+{x}+{y}")

    def _apply_flags(self) -> None:
        """Прозрачность + topmost + click-through.

        Tk при смене -alpha перезаписывает extended style окна, поэтому
        click-through нужно выставлять после альфы, а не до неё.
        """
        try:
            self.root.attributes("-alpha", self.alpha)
        except Exception as exc:
            sys.stderr.write(f"alpha: {exc}\n")
        try:
            self.root.attributes("-topmost", True)
        except Exception:
            pass
        set_click_through(self.root, not self.interactive, self.alpha)

    def _bind(self) -> None:
        self.canvas.bind("<ButtonPress-1>", self._on_press)
        self.canvas.bind("<B1-Motion>", self._on_drag)
        self.canvas.bind("<ButtonRelease-1>", self._on_release)
        self.canvas.bind("<ButtonPress-3>", self._on_right_click)
        self.canvas.bind("<Motion>", self._on_motion)
        self.canvas.bind("<MouseWheel>", self._on_wheel)
        self.root.bind("<Escape>", lambda _e: self.set_interactive(False))
        self.root.bind("<Delete>", lambda _e: self.clear_marker())
        self.root.bind("<KeyPress-c>", lambda _e: self.start_calibration())
        self.root.bind("<plus>", lambda _e: self.resize(+40))
        self.root.bind("<equal>", lambda _e: self.resize(+40))
        self.root.bind("<minus>", lambda _e: self.resize(-40))
        self.root.protocol("WM_DELETE_WINDOW", self.quit)

    # -- картинка ----------------------------------------------------------- #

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

    def _pan_by(self, dx: float, dy: float) -> None:
        left, top, z = self._view()
        span = 1.0 / z
        left = min(max(left - dx / (z * self.size), 0.0), 1.0 - span)
        top = min(max(top - dy / (z * self.size), 0.0), 1.0 - span)
        self.pan = (left, top)
        self._photo_key = None
        self._dbg(f"pan {left:.3f} {top:.3f} zoom={z:.2f}")
        self.render()

    def _frac_to_screen(self, fx: float, fy: float) -> Tuple[float, float]:
        left, top, z = self._view()
        return (fx - left) * z * self.size, (fy - top) * z * self.size

    def _screen_to_frac(self, x: float, y: float) -> Tuple[float, float]:
        left, top, z = self._view()
        return left + x / (z * self.size), top + y / (z * self.size)

    def _scaled_photo(self) -> Optional[ImageTk.PhotoImage]:
        left, top, z = self._view()
        key = (self.map_name, self.size, round(left, 4), round(top, 4), round(z, 2))
        if key == self._photo_key and self._photo is not None:
            return self._photo
        self._photo_key = key
        if self._img is None:
            self._photo = None
            return None
        iw, ih = self._img.size
        if not iw or not ih:
            self._photo = None
            return None
        box = (
            int(left * iw),
            int(top * ih),
            int((left + 1 / z) * iw),
            int((top + 1 / z) * ih),
        )
        crop = self._img.crop(box)
        resample = getattr(Image, "LANCZOS", 1)
        resized = crop.resize((self.size, self.size), resample)
        self._photo = self._make_photo(resized)
        return self._photo

    def _make_photo(self, image: "Image.Image") -> tk.PhotoImage:
        """ImageTk, а если нативный модуль недоступен (frozen) — PNG через Tk."""
        try:
            return ImageTk.PhotoImage(image, master=self.root)
        except Exception as exc:
            self._dbg(f"ImageTk fallback: {exc}")
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        data = base64.b64encode(buffer.getvalue()).decode("ascii")
        return tk.PhotoImage(data=data, master=self.root)

    def _photo_from_pil(self, image: "Image.Image") -> tk.PhotoImage:
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        data = base64.b64encode(buffer.getvalue()).decode("ascii")
        return tk.PhotoImage(data=data, master=self.root)

    def _preview_image(self, width: int = 340) -> Optional["Image.Image"]:
        """Полный предпросмотр миникарты — рендер сразу в нужном разрешении."""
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

        def to_px(frac):
            return (frac[0] - left) / z * out_w, (frac[1] - top) / z * out_w

        icon_scale = self._icon_scale()
        for item in self.friends:
            x, y = to_px(item["frac"])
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
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода",
                 "hunger": "Еда"}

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
        border = (55, 214, 122) if self.interactive else (27, 37, 48)
        draw.rectangle([0, 0, out_w - 1, out_h - 1], outline=border)
        return image

    def _stats_preview_image(self, width: int = 320) -> "Image.Image":
        """Превью полосы/панели статов для вкладки «Статы»."""
        stats = self._selected_stats()
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода",
                 "hunger": "Еда"}
        show = bool(self.ui.get("show_stats", True))
        panel = show and self.ui.get("position") == "panel"
        scale = 4
        row_h = 26
        height = (len(stats) * row_h + 14) if panel else 42
        if not show:
            height = 42
        image = Image.new("RGBA", (width * scale, height * scale),
                          (20, 16, 32, 255))
        draw = ImageDraw.Draw(image)
        small = self._pil_font(9 * scale)
        if not show:
            draw.text((10 * scale, height * scale // 2),
                      "Статы под картой выключены", font=small,
                      fill=(143, 134, 168, 255), anchor="lm")
        elif panel:
            for i, (key, label, color) in enumerate(stats):
                y = 8 + i * row_h
                draw.text((10 * scale, y * scale), names.get(key, label),
                          font=small,
                          fill=(196, 186, 214, 255))
                value = self._stat_value(key)
                pct = "—" if value is None else f"{int(round(value * 100))}%"
                draw.text(((width - 8) * scale, y * scale), pct, font=small,
                          fill=(240, 234, 255, 255), anchor="ra")
                bx, by = 44 * scale, (y + 12) * scale
                bw = (width - 90) * scale
                draw.rounded_rectangle([bx, by, bx + bw, by + 5 * scale],
                                       radius=2 * scale,
                                       fill=(255, 255, 255, 28))
                if value:
                    filled = int(bw * value)
                    draw.rounded_rectangle(
                        [bx, by, bx + max(2, filled), by + 5 * scale],
                        radius=2 * scale, fill=color)
        else:
            if stats:
                area = width - 20
                item_w = area / len(stats)
                for i, (key, label, color) in enumerate(stats):
                    x = 10 + i * item_w
                    value = self._stat_value(key)
                    pct = "—" if value is None else f"{int(round(value * 100))}%"
                    draw.text((x * scale, 10 * scale), names.get(key, label),
                              font=small,
                              fill=(196, 186, 214, 255))
                    draw.text(((x + item_w - 4) * scale, 10 * scale), pct,
                              font=small, fill=(240, 234, 255, 255),
                              anchor="ra")
                    bx, by = (x + 16) * scale, 24 * scale
                    bw = (item_w - 24) * scale
                    draw.rounded_rectangle([bx, by, bx + bw, by + 6 * scale],
                                           radius=3 * scale,
                                           fill=(255, 255, 255, 28))
                    if value:
                        draw.rounded_rectangle(
                            [bx, by, bx + max(3, bw * value), by + 6 * scale],
                            radius=3 * scale, fill=color)
        return image.resize((width, height), Image.LANCZOS)

    @staticmethod
    def _pil_font(px: int, bold: bool = False) -> "ImageFont.FreeTypeFont":
        name = "segoeuib.ttf" if bold else "segoeui.ttf"
        path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", name)
        try:
            return ImageFont.truetype(path, px)
        except Exception:
            return ImageFont.load_default(size=px)

    # -- отрисовка ---------------------------------------------------------- #

    def render(self) -> None:
        c = self.canvas
        c.delete("all")
        w, h = self.size, self._win_height()
        c.configure(width=w, height=h)

        # фон карты
        c.create_rectangle(0, 0, self.size, self.size, fill="#0b0f14", outline="")

        photo = self._scaled_photo()
        if photo is not None:
            c.create_image(0, 0, image=photo, anchor="nw")
        else:
            c.create_text(
                self.size // 2, self.size // 2 - 14,
                text="НЕТ КАРТИНКИ КАРТЫ",
                fill="#7f8c9b", font=self.font_cap, justify="center",
            )
            c.create_text(
                self.size // 2, self.size // 2 + 12,
                text=f"положите .png в папку maps\\",
                fill="#55606b", font=self.font_hint, justify="center",
            )
        self._rect = (0, 0, self.size, self.size)

        if self._grid_enabled() and photo is not None:
            self._draw_grid()

        self._draw_marker()
        self._draw_tooltip()
        self._draw_caption()
        if self.interactive and self._edit_mode:
            self._draw_grip()

        # рамка окна
        color = "#37d67a" if self.interactive else "#1b2530"
        c.create_rectangle(0, 0, w - 1, h - 1, outline=color, width=2 if self.interactive else 1)

    def _draw_grip(self) -> None:
        c = self.canvas
        s = self.size
        c.create_rectangle(2, 2, 32, 32, fill="#0d2118", outline="#37d67a")
        for tx, ty in ((16, 9), (16, 23), (9, 16), (23, 16)):
            c.create_line(16, 16, tx, ty, fill="#37d67a", width=2)
        c.create_oval(13, 13, 19, 19, fill="#37d67a", outline="")
        for off in (10, 17, 24, 31):
            c.create_line(s - off, s - 2, s - 2, s - off, fill="#37d67a", width=3)

    def _draw_tooltip(self) -> None:
        if self.hover is None or self.hover >= len(self.friends):
            return
        item = self.friends[self.hover]
        x, y = self._frac_to_screen(*item["frac"])
        c = self.canvas
        ring = 9 * self._icon_scale()
        c.create_oval(x - ring, y - ring, x + ring, y + ring, outline="#ffffff", width=2)
        lines = [item["name"], f"{item['dino']} · {item['grow']}%"]
        pad = 6
        tw = max(self.font_hint.measure(line) for line in lines) + pad * 2
        th = 14 * len(lines) + pad * 2
        tx = x + 14
        ty = y - th - 10
        if tx + tw > self.size:
            tx = x - tw - 14
        if ty < 2:
            ty = y + 14
        if tx < 2:
            tx = 2
        c.create_rectangle(tx, ty, tx + tw, ty + th, fill="#0b0f14", outline="#37d67a")
        c.create_text(tx + pad, ty + pad, anchor="nw", text="\n".join(lines),
                      fill="#e8f4ff", font=self.font_hint, justify="left")

    def _draw_grid(self) -> None:
        c = self.canvas
        cols = max(1, len(str(self.cfg.data.get("grid_letters", "ABCDEFGHIJ"))))
        rows = max(1, int(self.cfg.data.get("grid_rows", 10)))
        letters = str(self.cfg.data.get("grid_letters", "ABCDEFGHIJ"))[:cols]
        cal = self._calibration()
        left, top, z = self._view()
        line = "#ffffff"
        for i in range(1, cols):
            x = (i / cols - left) * z * self.size
            if -1 <= x <= self.size + 1:
                c.create_line(x, 0, x, self.size, fill=line, stipple="gray12")
        for j in range(1, rows):
            y = (j / rows - top) * z * self.size
            if -1 <= y <= self.size + 1:
                c.create_line(0, y, self.size, y, fill=line, stipple="gray12")

        if not bool(self.cfg.data.get("show_axis", False)):
            return

        # подложки под подписи
        band = 13
        # под координатные числа нужно больше места слева, и подложка плотная,
        # иначе сквозь неё просвечивают подписи, зашитые в саму картинку
        left_band = 36 if cal else 12
        opts = {"fill": "#0b0f14"} if cal else {"fill": "#000000", "stipple": "gray50"}
        c.create_rectangle(0, 0, self.size, band, outline="", **opts)
        c.create_rectangle(0, 0, left_band, self.size, outline="", **opts)

        # при зуме клетки на экране мелкие — подписываем не каждую
        need = 34.0 if cal else 28.0
        cell_x = self.size / (cols * z)
        cell_y = self.size / (rows * z)
        step_x = max(1, int(math.ceil(need / max(1.0, cell_x))))
        step_y = max(1, int(math.ceil(need / max(1.0, cell_y))))

        for i in range(cols):
            if i % step_x:
                continue
            frac = (i + 0.5) / cols
            x = (frac - left) * z * self.size
            if not (0 <= x <= self.size):
                continue
            label = letters[i]
            if cal:
                world = self._frac_to_world(frac, 0.5)
                label = _fmt_coord(world[0]) if world else label
            c.create_text(x, band / 2, text=label, fill="#d7e2ee", font=self.font_grid)
        for j in range(rows):
            if j % step_y:
                continue
            frac = (j + 0.5) / rows
            y = (frac - top) * z * self.size
            if not (0 <= y <= self.size):
                continue
            label = str(rows - j)
            if cal:
                world = self._frac_to_world(0.5, frac)
                label = _fmt_coord(world[1]) if world else label
            c.create_text(3, y, text=label, anchor="w",
                          fill="#d7e2ee", font=self.font_grid)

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

    def _marker_world(self) -> Optional[Tuple[float, float]]:
        m = self.cfg.data.get("markers", {}).get(self.map_name)
        if isinstance(m, dict) and "wx" in m and "wy" in m:
            try:
                return float(m["wx"]), float(m["wy"])
            except Exception:
                return None
        pos = self._marker()
        return self._frac_to_world(*pos) if pos else None

    # -- координаты и калибровка -------------------------------------------- #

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

    def _notice(self, text: str, seconds: float = 6.0) -> None:
        self.notice = text
        self.notice_until = time.time() + seconds
        self.render()
        self.root.after(int(seconds * 1000) + 100, self._expire_notice)

    def _expire_notice(self) -> None:
        if self.notice and time.time() >= self.notice_until:
            self.notice = None
            self.render()

    def _ask_coords(self, title: str,
                    initial: Optional[Tuple[float, float]] = None) -> Optional[Tuple[float, float]]:
        """Небольшой диалог ввода координат X / Y (значения из Tab в игре)."""
        if self._dialog_open:
            return None
        self._dialog_open = True
        was_interactive = self.interactive
        self.set_interactive(True)

        dlg = tk.Toplevel(self.root)
        dlg.title(title)
        dlg.configure(bg="#10161d")
        dlg.attributes("-topmost", True)
        dlg.resizable(False, False)

        tk.Label(dlg, text=title, bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap).grid(row=0, column=0, columnspan=2, padx=14, pady=(12, 6))

        var_x = tk.StringVar(value="" if not initial else str(int(round(initial[0]))))
        var_y = tk.StringVar(value="" if not initial else str(int(round(initial[1]))))
        entries = []
        for row, (label, var) in enumerate((("X:", var_x), ("Y:", var_y)), start=1):
            tk.Label(dlg, text=label, bg="#10161d", fg="#8fa3b5",
                     font=self.font_cap).grid(row=row, column=0, sticky="e", padx=(14, 4), pady=3)
            ent = tk.Entry(dlg, textvariable=var, width=12, bg="#0b0f14", fg="#ffffff",
                           insertbackground="#ffffff", relief="flat", font=self.font_cap)
            ent.grid(row=row, column=1, sticky="w", padx=(0, 14), pady=3, ipady=3)
            entries.append(ent)

        result: Dict[str, Optional[Tuple[float, float]]] = {"value": None}

        def accept() -> None:
            try:
                result["value"] = (float(var_x.get().replace(",", ".")),
                                   float(var_y.get().replace(",", ".")))
            except ValueError:
                dlg.bell()
                return
            dlg.destroy()

        buttons = tk.Frame(dlg, bg="#10161d")
        buttons.grid(row=3, column=0, columnspan=2, pady=(8, 12))
        tk.Button(buttons, text="OK", width=8, command=accept, bg="#1d2a36", fg="#d7e2ee",
                  relief="flat", activebackground="#26384a", activeforeground="#ffffff").pack(side="left", padx=4)
        tk.Button(buttons, text="Отмена", width=8, command=dlg.destroy, bg="#1d2a36", fg="#8fa3b5",
                  relief="flat", activebackground="#26384a").pack(side="left", padx=4)

        dlg.bind("<Return>", lambda _e: accept())
        dlg.bind("<Escape>", lambda _e: dlg.destroy())
        for ent in entries:
            ent.bind("<Return>", lambda _e: accept())

        dlg.update_idletasks()
        x = self.root.winfo_rootx() + (self.size - dlg.winfo_width()) // 2
        y = self.root.winfo_rooty() + (self.size - dlg.winfo_height()) // 2
        dlg.geometry(f"+{max(0, x)}+{max(0, y)}")
        try:
            dlg.grab_set()
            dlg.focus_force()
            entries[0].focus_set()
        except Exception:
            pass
        self.root.wait_window(dlg)

        self._dialog_open = False
        self.set_interactive(was_interactive)
        return result["value"]

    def start_calibration(self) -> None:
        """F11 — калибровка по двум точкам с известными координатами из Tab."""
        if not self.map_name:
            self._notice("Нет карты в maps\\")
            return
        self.set_interactive(True)
        self.calib = {"stage": "A", "a": None, "b": None}
        self._notice("Калибровка: клик по точке A на карте", 10)

    def _calib_point(self, x: int, y: int) -> None:
        ox, oy, dw, dh = self._rect
        if dw <= 0 or dh <= 0:
            return
        fx = (x - ox) / dw
        fy = (y - oy) / dh
        if not (0.0 <= fx <= 1.0 and 0.0 <= fy <= 1.0):
            return
        stage = self.calib["stage"]  # type: ignore[index]
        coords = self._ask_coords(f"Координаты точки {stage} (из Tab)")
        if coords is None:
            return
        self.calib[stage.lower()] = (fx, fy, coords[0], coords[1])  # type: ignore[index]
        if stage == "A":
            self.calib["stage"] = "B"  # type: ignore[index]
            self._notice("Калибровка: клик по точке B", 10)
        else:
            self._finish_calibration()

    def _finish_calibration(self) -> None:
        a, b = self.calib["a"], self.calib["b"]  # type: ignore[index]
        self.calib = None
        fx1, fy1, wx1, wy1 = a
        fx2, fy2, wx2, wy2 = b
        if abs(wx2 - wx1) < 1e-6 or abs(wy2 - wy1) < 1e-6:
            self._notice("Точки должны отличаться и по X, и по Y")
            return
        bx = (fx2 - fx1) / (wx2 - wx1)
        by = (fy2 - fy1) / (wy2 - wy1)
        cal = {
            "ax": round(fx1 - bx * wx1, 9),
            "bx": round(bx, 9),
            "ay": round(fy1 - by * wy1, 9),
            "by": round(by, 9),
        }
        self.cfg.data.setdefault("calibration", {})[self.map_name] = cal
        self.cfg.save()

        # пересчитываем существующую метку из долей в координаты
        marker = self.cfg.data.get("markers", {}).get(self.map_name)
        if isinstance(marker, dict) and "fx" in marker:
            world = self._frac_to_world(float(marker["fx"]), float(marker["fy"]))
            if world:
                marker["wx"], marker["wy"] = round(world[0], 3), round(world[1], 3)
                self.cfg.save()

        self.set_interactive(False)
        self._notice("Калибровка сохранена", 5)

    def _draw_marker(self) -> None:
        c = self.canvas
        # союзники/друзья с карты сервера
        k = self._icon_scale()
        r_friend = max(2.0, self.size / 170) * k
        for item in self.friends:
            x, y = self._frac_to_screen(*item["frac"])
            if not (-8 <= x <= self.size + 8 and -8 <= y <= self.size + 8):
                continue
            c.create_oval(x - r_friend - 1, y - r_friend - 1,
                          x + r_friend + 1, y + r_friend + 1,
                          fill="#07120a", outline="")
            c.create_oval(x - r_friend, y - r_friend, x + r_friend, y + r_friend,
                          fill="#8ef07a", outline="#07120a", width=1)

        pos = self.self_frac or self._marker()
        if pos is None:
            return
        x, y = self._frac_to_screen(*pos)
        if not (0 <= x <= self.size and 0 <= y <= self.size):
            return
        c.create_line(0, y, self.size, y, fill="#00e5ff", stipple="gray25")
        c.create_line(x, 0, x, self.size, fill="#00e5ff", stipple="gray25")
        r = max(3.0, self.size / 110) * k
        c.create_oval(x - r - 3, y - r - 3, x + r + 3, y + r + 3, fill="#000000", outline="")
        c.create_oval(x - r - 2, y - r - 2, x + r + 2, y + r + 2, outline="#00e5ff", width=1)
        c.create_oval(x - r, y - r, x + r, y + r, fill="#00e5ff", outline="#ffffff", width=1)

    def _draw_caption(self) -> None:
        c = self.canvas
        if not self.ui.get("show_stats", True):
            return
        if self.ui.get("position") == "panel":
            y0 = self.size
            c.create_rectangle(0, y0, self.size, self._win_height(),
                               fill="#10161d", outline="")
            for i, (key, label, color) in enumerate(self._selected_stats()):
                self._draw_stat_row(y0 + 4 + i * 16, key, label, color)
            c.create_text(self.size - 8, self.size - 6, anchor="se", text="F9",
                          fill="#5f7285", font=self.font_hint)
            return
        top = self.size
        c.create_rectangle(0, top, self.size, top + CAPTION_H, fill="#10161d", outline="")
        if self.ui.get("position") == "caption":
            self._draw_stats_compact(top, CAPTION_H)
        c.create_text(self.size - 8, top + CAPTION_H / 2, anchor="e", text="F9",
                      fill="#5f7285", font=self.font_hint)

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
        return min(max(value, 0.0), 1.0)

    def _draw_stats_compact(self, top: float, height: float) -> None:
        stats = self._selected_stats()
        if not stats:
            return
        c = self.canvas
        area = max(40.0, self.size - 34.0)
        item_w = area / len(stats)
        cy = top + height / 2
        for i, (key, label, color) in enumerate(stats):
            x = 4 + i * item_w
            c.create_text(x, cy, anchor="w", text=label, fill="#9fb3c6",
                          font=self.font_grid)
            pct = "—"
            value = self._stat_value(key)
            if value is not None:
                pct = f"{int(round(value * 100))}%"
            pct_x = x + item_w - 4
            c.create_text(pct_x, cy, anchor="e", text=pct, fill="#d7e2ee",
                          font=self.font_grid)
            bx = x + 16
            bw = max(6.0, pct_x - 22 - bx)
            c.create_rectangle(bx, cy - 3, bx + bw, cy + 3, fill="#1b2530", outline="")
            if value:
                c.create_rectangle(bx, cy - 3, bx + bw * value, cy + 3,
                                   fill=color, outline="")

    def _draw_stat_row(self, y: float, key: str, label: str, color: str) -> None:
        c = self.canvas
        style = str(self.ui.get("style") or "bars")
        c.create_text(8, y + 6, anchor="w", text=label, fill="#9fb3c6",
                      font=self.font_hint)
        value = self._stat_value(key)
        x0 = 40.0
        width = max(30.0, self.size - x0 - 48.0)
        pct = "—" if value is None else f"{int(round(value * 100))}%"
        if style == "numbers":
            c.create_text(x0, y + 6, anchor="w", text=pct, fill="#e8f4ff",
                          font=self.font_cap)
            return
        c.create_rectangle(x0, y + 3, x0 + width, y + 9, fill="#1b2530", outline="")
        if value:
            c.create_rectangle(x0, y + 3, x0 + width * value, y + 9,
                               fill=color, outline="")
        c.create_text(self.size - 8, y + 6, anchor="e", text=pct, fill="#9fb3c6",
                      font=self.font_grid)

    # -- действия ----------------------------------------------------------- #

    def set_visible(self, value: bool) -> None:
        if value:
            self.root.deiconify()
            self.root.attributes("-topmost", True)
        else:
            self.root.withdraw()

    def toggle_visible(self) -> None:
        self.set_visible(not self.root.winfo_viewable())

    def set_interactive(self, value: bool) -> None:
        self.interactive = bool(value)
        self._apply_flags()
        if self.interactive:
            self._activate_window()
        self.render()

    def _activate_window(self) -> None:
        """Вывести оверлей вперёд: иначе клики забирает полноэкранная игра."""
        try:
            user32 = ctypes.windll.user32
            kernel32 = ctypes.windll.kernel32
            hwnd = real_hwnd(self.root)
            fg = user32.GetForegroundWindow()
            tid_fg = user32.GetWindowThreadProcessId(fg, None) if fg else 0
            tid_me = kernel32.GetCurrentThreadId()
            attached = bool(tid_fg and tid_fg != tid_me)
            if attached:
                user32.AttachThreadInput(tid_me, tid_fg, True)
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
            user32.SetActiveWindow(hwnd)
            user32.SetFocus(hwnd)
            if attached:
                user32.AttachThreadInput(tid_me, tid_fg, False)
            self.root.focus_force()
        except Exception as exc:
            self._dbg(f"activate fail: {exc}")

    def toggle_interactive(self) -> None:
        self.set_interactive(not self.interactive)

    def _hotkey_edit_mode(self) -> None:
        if not self.map_started:
            self._start_map()
        try:
            if self._settings_open() and self._settings_win:
                self._settings_win.withdraw()
        except Exception:
            pass
        self.toggle_interactive()

    def resize(self, delta: int) -> None:
        new = max(180, min(900, self.size + delta))
        if new == self.size:
            return
        self.size = new
        self.cfg.data["size"] = self.size
        self._photo_key = None
        self._place_window()
        self._apply_flags()
        self.render()
        self.cfg.save()

    def _icon_scale(self) -> float:
        """Во сколько раз увеличить точки при текущем зуме."""
        return min(2.0, 1.0 + 0.2 * (max(1.0, self.zoom) - 1.0))

    @staticmethod
    def _fmt_zoom(z: float) -> str:
        if z < 10:
            return "×" + f"{z:.1f}".rstrip("0").rstrip(".")
        return f"×{z:.0f}"

    def zoom_by(self, direction: float) -> None:
        factor = self.ZOOM_STEP if direction > 0 else 1.0 / self.ZOOM_STEP
        new = max(1.0, min(self.MAX_ZOOM, self.zoom * factor))
        if abs(new - self.zoom) < 1e-6:
            return
        self.zoom = new
        self.pan = None
        self.cfg.data["zoom"] = new
        self._photo_key = None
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
        fx = left + sx / (z * self.size)
        fy = top + sy / (z * self.size)
        self.zoom = new_z
        self.cfg.data["zoom"] = new_z
        if new_z <= 1.001:
            self.pan = None
        else:
            span = 1.0 / new_z
            left = min(max(fx - sx / self.size * span, 0.0), 1.0 - span)
            top = min(max(fy - sy / self.size * span, 0.0), 1.0 - span)
            self.pan = (left, top)
        self._photo_key = None
        self.cfg.save()
        self._dbg(f"zoom_at {new_z:.2f} pan={self.pan}")
        self.render()

    def toggle_follow(self) -> None:
        self.follow = not self.follow
        self.pan = None
        self.cfg.data["follow"] = self.follow
        self.cfg.save()
        self._photo_key = None
        self._notice("Слежение за собой: " + ("вкл" if self.follow else "выкл"), 2)

    def toggle_big_map(self) -> None:
        """M — большая карта по центру экрана (не на весь экран)."""
        try:
            if self._big_saved is None:
                self._big_saved = (self.size, self.root.winfo_x(), self.root.winfo_y())
                left, top, right, bottom = work_area()
                side = int(min(right - left, bottom - top) * 0.72)
                self.size = max(240, side)
                h = self._win_height()
                if h > bottom - top - 40:
                    self.size = max(240, self.size - (h - (bottom - top - 40)))
                    h = self._win_height()
                x = left + (right - left - self.size) // 2
                y = top + (bottom - top - h) // 2
                self._edit_mode = True
                self.set_interactive(True)
            else:
                self.size, x, y = self._big_saved
                self._big_saved = None
                h = self._win_height()
                self._edit_mode = False
                self.set_interactive(False)
            self._photo_key = None
            self.root.geometry(f"{self.size}x{h}+{x}+{y}")
            self.render()
        except Exception as exc:
            self._dbg(f"big map fail: {exc}")

    # -- настройки ----------------------------------------------------------- #

    def _apply_ui(self) -> None:
        self.ui = self._ui_cfg()
        try:
            raw = int(self.cfg.data.get("size") or self.size)
        except Exception:
            raw = self.size
        self.size = max(180, min(900, raw))
        try:
            x = self.cfg.data.get("x")
            y = self.cfg.data.get("y")
            x = int(x) if x is not None else self.root.winfo_x()
            y = int(y) if y is not None else self.root.winfo_y()
        except Exception:
            x, y = self.root.winfo_x(), self.root.winfo_y()
        self._photo_key = None
        self.root.geometry(f"{self.size}x{self._win_height()}+{x}+{y}")
        self.cfg.save()
        self.render()
        if self.ui.get("game_only"):
            self._game_seen = None
        elif self.map_started:
            self.root.deiconify()

    def _launcher_basic(self) -> None:
        try:
            if self._settings_win and self._settings_win.winfo_exists():
                self._settings_win.deiconify()
                self._settings_win.lift()
                self._settings_win.focus_force()
                try:
                    self._map_btn.set_text(
                        "Скрыть карту" if self.map_started else "Запустить карту"
                    )
                except Exception:
                    pass
                return
        except Exception:
            self._settings_win = None
        win = tk.Toplevel(self.root)
        self._settings_win = win
        win.title("GenomaMap")
        win.configure(bg="#10161d")
        win.attributes("-topmost", True)
        win.resizable(False, False)
        win.minsize(360, 0)
        win.protocol("WM_DELETE_WINDOW", win.destroy)

        def _on_settings_destroy(event: "tk.Event") -> None:
            if event.widget is not win:
                return
            if self._edit_mode:
                self._edit_mode = False
                self.set_interactive(False)
            self._set_hud_click_through(True)
            self.root.after(50, self.render)

        win.bind("<Destroy>", _on_settings_destroy)

        header = tk.Frame(win, bg="#10161d")
        header.pack(fill="x", padx=14, pady=(10, 0))
        tk.Label(header, text="GenomaMap", bg="#10161d", fg="#f0c96a",
                 font=("Segoe UI", 20, "bold")).pack(side="left")
        tk.Label(header, text="The Isle: Evrima", bg="#10161d", fg="#6f8496",
                 font=self.font_hint).pack(side="left", padx=(8, 0), pady=(8, 0))
        self._map_btn = tk.Button(
            win, text="Скрыть карту" if self.map_started else "Запустить карту",
            command=self._toggle_map_from_launcher, bg="#1d3a2a", fg="#b8f0c8",
            relief="flat", activebackground="#26503a",
            font=self.font_cap, height=1,
        )
        self._map_btn.pack(fill="x", padx=14, pady=(8, 0))

        style = ttk.Style(win)
        try:
            style.theme_use("clam")
        except Exception:
            pass
        style.configure("TNotebook", background="#10161d", borderwidth=0)
        style.configure("TNotebook.Tab", background="#1b2530",
                        foreground="#d7e2ee", padding=(12, 4))
        style.map("TNotebook.Tab", background=[("selected", "#2a3d4d")],
                  foreground=[("selected", "#ffffff")])

        notebook = ttk.Notebook(win)
        notebook.pack(fill="both", expand=True, padx=8, pady=(8, 4))
        map_tab = tk.Frame(notebook, bg="#10161d")
        stats_tab = tk.Frame(notebook, bg="#10161d")
        binds_tab = tk.Frame(notebook, bg="#10161d")
        notebook.add(map_tab, text="Карта")
        notebook.add(stats_tab, text="Статы")
        notebook.add(binds_tab, text="Бинды")

        def caption(parent: tk.Widget, text: str, pady=(8, 2)) -> None:
            tk.Label(parent, text=text, bg="#10161d", fg="#d7e2ee",
                     font=self.font_cap, anchor="w").pack(
                fill="x", padx=10, pady=pady)

        # --- вкладка «Карта» ---
        caption(map_tab, "Изменение карты", (10, 4))
        self._edit_btn = tk.Button(map_tab, text="Двигать карту", width=20,
                                   command=self._toggle_edit_mode, bg="#1d2a36",
                                   fg="#d7e2ee", relief="flat",
                                   activebackground="#26384a")
        self._edit_btn.pack(pady=(0, 4))
        tk.Label(map_tab, text="Зелёный квадрат ↖ — тащить, угол ↘ — размер.\n"
                               "F9 нажимать не нужно, режим работает сам.",
                 bg="#10161d", fg="#6f8496", font=self.font_grid,
                 justify="left").pack(anchor="w", padx=10)
        caption(map_tab, "Показывать карту", (10, 2))
        self._game_only_var = tk.BooleanVar(value=bool(self.ui.get("game_only")))
        for text, value in (("Всегда", False), ("Только в игре", True)):
            tk.Radiobutton(map_tab, text=text, value=value,
                           variable=self._game_only_var, command=self._apply_game_only,
                           bg="#10161d", fg="#d7e2ee", selectcolor="#1b2530",
                           activebackground="#10161d", font=self.font_hint,
                           anchor="w").pack(anchor="w", padx=18)
        tk.Label(map_tab, text="Задержка скрытия, сек", bg="#10161d",
                 fg="#8fa3b5", font=self.font_hint, anchor="w").pack(
            anchor="w", padx=10, pady=(8, 0))
        self._delay_var = tk.DoubleVar(value=float(self.ui.get("hide_delay", 1.5)))
        tk.Scale(map_tab, from_=0.0, to=5.0, resolution=0.5, orient="horizontal",
                 variable=self._delay_var, command=lambda _v: self._apply_delay(),
                 bg="#10161d", fg="#8fa3b5", troughcolor="#1b2530",
                 highlightthickness=0, sliderrelief="flat", length=250).pack(
            anchor="w", padx=10)
        tk.Label(map_tab, text="M — большая карта по центру экрана",
                 bg="#10161d", fg="#6f8496", font=self.font_grid,
                 justify="left").pack(anchor="w", padx=10, pady=(10, 6))
        game_state = tk.Label(map_tab, text="", bg="#10161d", fg="#8fa3b5",
                              font=self.font_grid, anchor="w")
        game_state.pack(anchor="w", padx=10, pady=(0, 6))

        def _refresh_game_state() -> None:
            try:
                state = "активно" if self._game_foreground() else "не активно"
                game_state.configure(text=f"Окно игры: {state}")
                win.after(1000, _refresh_game_state)
            except Exception:
                return

        _refresh_game_state()
        tk.Button(map_tab, text="Войти через Steam (F5)", command=self.login_browser,
                  bg="#1d3a2a", fg="#b8f0c8", relief="flat",
                  activebackground="#26503a", width=26).pack(
            anchor="w", padx=10, pady=(8, 6))

        # --- вкладка «Статы» ---
        caption(stats_tab, "Что показывать", (10, 2))
        stats_frame = tk.Frame(stats_tab, bg="#10161d")
        stats_frame.pack(anchor="w", padx=10)
        self._stat_vars = {}
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода", "hunger": "Еда"}
        for key, _label, _color in self.STATS:
            var = tk.BooleanVar(value=bool((self.ui.get("stats") or {}).get(key)))
            self._stat_vars[key] = var
            tk.Checkbutton(stats_frame, text=names[key], variable=var,
                           command=self._apply_stats, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint).pack(side="left", padx=(0, 6))
        caption(stats_tab, "Стиль", (10, 2))
        self._style_var = tk.StringVar(value=str(self.ui.get("style", "bars")))
        for text, val in (("Полоски", "bars"), ("Цифры", "numbers")):
            tk.Radiobutton(stats_tab, text=text, value=val, variable=self._style_var,
                           command=self._apply_style, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint, anchor="w").pack(anchor="w", padx=18)
        caption(stats_tab, "Как показывать", (10, 2))
        self._pos_var = tk.StringVar(value=str(self.ui.get("position", "caption")))
        for text, val in (("Одна полоса", "caption"), ("Отдельной панелью", "panel")):
            tk.Radiobutton(stats_tab, text=text, value=val, variable=self._pos_var,
                           command=self._apply_position_mode, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint, anchor="w").pack(anchor="w", padx=18)

        # --- вкладка «Бинды» ---
        tk.Label(binds_tab, text="Клавиши (любая клавиша)", bg="#10161d",
                 fg="#d7e2ee", font=self.font_cap).pack(anchor="w", padx=10, pady=(10, 4))
        grid = tk.Frame(binds_tab, bg="#10161d")
        grid.pack(anchor="w", padx=10)
        actions = (
            ("toggle_visible", "Показать/скрыть"),
            ("toggle_interactive", "Режим правки"),
            ("big_map", "Большая карта"),
            ("zoom_in", "Зум +"),
            ("zoom_out", "Зум −"),
            ("follow", "Слежение"),
            ("settings", "Настройки"),
            ("login", "Вход Steam"),
            ("calibrate", "Калибровка"),
            ("toggle_grid", "Сетка"),
            ("quit", "Выход"),
        )
        hotkeys = self.cfg.data.setdefault("hotkeys", {})
        for r, (action, title) in enumerate(actions):
            tk.Label(grid, text=title, bg="#10161d", fg="#8fa3b5",
                     font=self.font_hint, anchor="w", width=16).grid(
                row=r, column=0, sticky="w", pady=1)
            btn = tk.Button(grid, text=vk_label(hotkeys.get(action, "")), width=10,
                            bg="#1b2530", fg="#d7e2ee", relief="flat",
                            activebackground="#26384a")
            btn.grid(row=r, column=1, sticky="w", padx=(6, 0), pady=1)

            def arm(_event=None, btn=btn, action=action):
                btn.configure(text="Нажмите...")
                btn.focus_set()

                def grab(event, action=action, btn=btn):
                    code = int(getattr(event, "keycode", 0) or 0)
                    if not code:
                        return "break"
                    hotkeys[action] = f"VK:{code}"
                    btn.configure(text=vk_label(hotkeys[action]))
                    btn.unbind("<KeyPress>")
                    self.cfg.save()
                    return "break"

                btn.bind("<KeyPress>", grab)

            btn.configure(command=arm)
        tk.Label(binds_tab, text="Нажмите на клавишу справа и введите новую.",
                 bg="#10161d", fg="#6f8496", font=self.font_grid).pack(
            anchor="w", padx=10, pady=(8, 4))

        bottom = tk.Frame(win, bg="#10161d")
        bottom.pack(fill="x", padx=14, pady=(4, 8))
        tk.Button(bottom, text="Выход", command=self.quit, bg="#3a1d1d",
                  fg="#e8a0a0", relief="flat", activebackground="#4a2626",
                  width=10).pack(side="left")
        tk.Label(bottom, text="made by StarFall", bg="#10161d", fg="#f0c96a",
                 font=("Segoe UI", 10, "italic")).pack(side="right")
        win.geometry(f"+{max(0, self.root.winfo_x() - 400)}+{max(0, self.root.winfo_y())}")
        self.root.after(120, self.render)

    # -- GPU-лаунчер (pyglet / OpenGL) --------------------------------------- #

    def _ipc_loop(self) -> None:
        try:
            server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            server.bind(("127.0.0.1", 0))
            server.listen(4)
            server.settimeout(0.5)
            self._ipc_sock = server
            self._ipc_port = int(server.getsockname()[1])
            while True:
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

    def _tick_ipc(self) -> None:
        try:
            for _ in range(8):
                payload = self._ipc_queue.get_nowait()
                self._handle_gl_command(payload)
        except queue.Empty:
            pass
        except Exception:
            pass
        try:
            self.root.after(40, self._tick_ipc)
        except Exception:
            pass

    def _gl_paths(self) -> Tuple[str, str, str]:
        return (os.path.join(self.base_dir, "launcher_state.json"),
                os.path.join(self.base_dir, "launcher_cmd.json"),
                os.path.join(self.base_dir, "launcher_preview.png"))

    def _gl_running(self) -> bool:
        proc = self._gl_proc
        return bool(proc is not None and proc.poll() is None)

    def _map_status_text(self) -> str:
        if not self.map_started:
            return "Карта выключена"
        try:
            if self.root.winfo_viewable():
                return "Карта показана"
        except Exception:
            pass
        if self.ui.get("game_only"):
            return "Скрыта: только в игре"
        return "Карта скрыта"

    def _write_launcher_state(self) -> None:
        state_path, _cmd, _preview = self._gl_paths()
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
                "width": int(hud.get("width", 210)),
                "stats": dict(hud.get("stats") or {}),
            },
            "server_online": self._server_online,
            "game_active": bool(self._game_active()),
            "hotkeys": dict(self.cfg.data.get("hotkeys") or {}),
            "map_status": self._map_status_text(),
            "version": "1.12",
            "ipc_port": self._ipc_port,
        }
        tmp = state_path + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(payload, fh, ensure_ascii=False)
            os.replace(tmp, state_path)
        except Exception:
            pass

    def _write_launcher_preview(self) -> None:
        _state, _cmd, preview = self._gl_paths()
        try:
            image = self._preview_image(420)
            if image is not None:
                image.save(preview)
        except Exception:
            pass

    def _launch_gl(self) -> bool:
        if self._gl_running():
            return True
        if not self.cfg.data.get("launcher_gl", True):
            return False
        state_path, cmd_path, preview_path = self._gl_paths()
        self._write_launcher_state()
        self._write_launcher_preview()
        try:
            if getattr(sys, "frozen", False):
                launcher_exe = os.path.join(
                    os.path.dirname(os.path.abspath(sys.executable)),
                    "GenomaMapLauncher.exe")
                if os.path.isfile(launcher_exe):
                    args = [launcher_exe, state_path, cmd_path, preview_path]
                else:
                    args = [sys.executable, "--gl-launcher", state_path,
                            cmd_path, preview_path]
            else:
                script = os.path.join(self.base_dir, "gl_launcher.py")
                if not os.path.isfile(script):
                    return False
                args = [sys.executable, script, state_path, cmd_path,
                        preview_path]
            self._gl_proc = subprocess.Popen(
                args, cwd=self.base_dir, close_fds=True)
            return True
        except Exception as exc:
            self._dbg(f"gl launcher: {exc}")
            self._gl_proc = None
            return False

    def _close_gl(self) -> None:
        proc = self._gl_proc
        self._gl_proc = None
        try:
            if proc is not None and proc.poll() is None:
                proc.terminate()
        except Exception:
            pass

    def _poll_gl_commands(self) -> None:
        if not self._gl_running():
            return
        _state, cmd_path, _preview = self._gl_paths()
        if not os.path.isfile(cmd_path):
            return
        try:
            with open(cmd_path, "r", encoding="utf-8") as fh:
                payload = json.load(fh)
            os.remove(cmd_path)
        except Exception:
            return
        self._handle_gl_command(payload)

    def _handle_gl_command(self, payload: dict) -> None:
        name = str(payload.get("cmd") or "")
        args = payload.get("args") or {}
        ui = self.ui
        try:
            if name == "toggle_map":
                self._toggle_map_from_launcher()
            elif name == "edit":
                self._toggle_edit_mode()
            elif name == "login":
                self.login_browser()
            elif name == "quit":
                self.quit()
                return
            elif name == "set_game_only":
                ui["game_only"] = bool(args.get("value"))
                self._apply_ui()
            elif name == "set_delay":
                ui["hide_delay"] = max(0.0, min(5.0,
                                                float(args.get("value") or 0)))
                self.cfg.save()
            elif name == "set_style":
                ui["style"] = str(args.get("value") or "bars")
                self._apply_ui()
            elif name == "set_position":
                ui["position"] = str(args.get("value") or "caption")
                self._apply_ui()
            elif name == "set_show_stats":
                ui["show_stats"] = bool(args.get("value"))
                self.cfg.save()
                self._apply_ui()
            elif name == "set_stat":
                key = str(args.get("key") or "")
                ui.setdefault("stats", {})[key] = bool(args.get("value"))
                self._apply_ui()
            elif name == "set_hud_enabled":
                self._hud_cfg()["enabled"] = bool(args.get("value"))
                self.cfg.save()
                self._apply_hud()
            elif name == "set_hud_width":
                self._hud_cfg()["width"] = int(args.get("value") or 210)
                self.cfg.save()
                self._apply_hud()
            elif name == "set_hud_stat":
                key = str(args.get("key") or "")
                self._hud_cfg().setdefault("stats", {})[key] = bool(
                    args.get("value"))
                self.cfg.save()
                self._apply_hud()
            elif name == "set_hotkey":
                key = str(args.get("key") or "")
                value = str(args.get("name") or "")
                self.cfg.data.setdefault("hotkeys", {})[key] = value
                self.cfg.save()
        except Exception as exc:
            self._dbg(f"gl cmd {name}: {exc}")
        finally:
            self._write_launcher_state()

    def open_settings(self) -> None:
        if self._launch_gl():
            return
        try:
            if self._settings_win and self._settings_win.winfo_exists():
                self._settings_win.deiconify()
                self._settings_win.lift()
                try:
                    self._settings_win.focus_force()
                except Exception:
                    pass
                try:
                    self._settings_win.attributes("-topmost", True)
                except Exception:
                    pass
                return
        except Exception:
            self._settings_win = None

        BG = "#0a0810"
        SIDEBAR = "#0d0a15"
        CARD = "#141020"
        BORDER = "#2b2140"
        TEXT = "#efe9ff"
        DIM = "#8f86a8"
        ACCENT = "#a855f7"
        PINK = "#e879f9"
        GREEN = "#4ade80"

        win = tk.Toplevel(self.root)
        self._settings_win = win
        win.title("GenomaMap")
        win.configure(bg=BG)
        win.resizable(False, False)
        win.attributes("-topmost", True)
        width, height = 1180, 660
        screen_w, screen_h = win.winfo_screenwidth(), win.winfo_screenheight()
        win.geometry(
            f"{width}x{height}+{(screen_w - width) // 2}+{(screen_h - height) // 2}"
        )
        try:
            win.attributes("-alpha", 0.0)

            def _fade(i: int = 0) -> None:
                if not win.winfo_exists():
                    return
                if i > 8:
                    win.attributes("-alpha", 1.0)
                    return
                win.attributes("-alpha", i / 8)
                win.after(16, lambda: _fade(i + 1))

            _fade()
        except Exception:
            pass

        def _on_destroy(event: "tk.Event") -> None:
            if event.widget is not win:
                return
            if self._edit_mode:
                self._edit_mode = False
                self.set_interactive(False)
            self._set_hud_click_through(True)
            self.root.after(50, self.render)

        win.bind("<Destroy>", _on_destroy)
        win.protocol("WM_DELETE_WINDOW", win.destroy)

        AnimatedAccent(win, bg=BG, height=3).pack(fill="x")

        body = tk.Frame(win, bg=BG)
        body.pack(fill="both", expand=True, padx=14, pady=12)
        AnimatedAccent(win, bg=BG, height=3, orientation="vertical").place(
            x=0, y=3, width=3, relheight=1)
        AnimatedAccent(win, bg=BG, height=3, orientation="vertical").place(
            relx=1.0, x=-3, y=3, width=3, relheight=1)

        sidebar = tk.Frame(body, bg=SIDEBAR, width=210)
        sidebar.pack(side="left", fill="y")
        sidebar.pack_propagate(False)

        content = tk.Frame(body, bg=BG)
        content.pack(side="left", fill="both", expand=True, padx=(14, 0))

        NeonLabel(sidebar, "GENOMA MAP", bg=SIDEBAR, fg="#f5e8ff",
                  glow=ACCENT, px=18, pulse=True).pack(anchor="w", padx=6,
                                                       pady=(8, 0))
        tk.Label(sidebar, text="THE ISLE · EVRIMA", bg=SIDEBAR, fg=DIM,
                 font=("Segoe UI", 7)).pack(anchor="w", padx=10)

        # --- содержимое ---
        head = tk.Frame(content, bg=BG)
        head.pack(fill="x")
        tk.Label(head, text="НАСТРОЙКИ", bg=BG, fg=TEXT,
                 font=("Segoe UI Semibold", 15)).pack(side="left")
        chips = tk.Frame(head, bg=BG)
        chips.pack(side="right")
        self._status_dot = tk.Canvas(chips, width=12, height=12, bg=BG,
                                     highlightthickness=0, bd=0)
        self._status_dot.pack(side="left")
        self._status_id = self._status_dot.create_oval(2, 2, 10, 10,
                                                       fill="#45525e",
                                                       outline="")
        self._status_label = tk.Label(chips, text="", bg=BG, fg=DIM,
                                      font=("Segoe UI", 9))
        self._status_label.pack(side="left", padx=(5, 14))
        self._server_label = tk.Label(chips, text="Сервер: проверка…", bg=BG,
                                      fg=DIM, font=("Segoe UI", 9))
        self._server_label.pack(side="left")

        flink = tk.Frame(content, bg=BG)
        flink.pack(fill="x", pady=(2, 8))
        self._game_state_label = tk.Label(flink, text="Окно игры: —", bg=BG,
                                          fg=DIM, font=("Segoe UI", 8))
        self._game_state_label.pack(side="left")

        holder = tk.Frame(content, bg=BG)
        holder.pack(fill="both", expand=True)
        pages = {name: tk.Frame(holder, bg=BG)
                 for name in ("Карта", "Статы", "HUD", "Бинды")}

        card_frames = []

        def make_card(parent, title, glow=ACCENT):
            card = GlowCard(parent, bg=BG, fill=CARD, glow=glow)
            card.pack(fill="x", pady=(0, 10))
            header = tk.Frame(card.inner, bg=CARD)
            header.pack(fill="x", padx=6, pady=(2, 2))
            NeonLabel(header, title, bg=CARD, fg="#f3e8ff", glow=ACCENT,
                      px=11, pulse=True).pack(side="left")
            inner = tk.Frame(card.inner, bg=CARD)
            inner.pack(fill="x", padx=6, pady=(2, 4))
            return inner

        def toggle_row(parent, text, variable, command):
            row = tk.Frame(parent, bg=CARD)
            row.pack(fill="x", pady=(3, 0))
            switch = ToggleSwitch(row, variable, command=command, bg=CARD,
                                  on_color=ACCENT, off_color="#2a2140")
            switch.pack(side="left")
            tk.Label(row, text=text, bg=CARD, fg=TEXT,
                     font=("Segoe UI", 10)).pack(side="left", padx=(10, 0))
            return switch

        def select(name: str) -> None:
            for tab_name, button in nav_buttons.items():
                button.set_active(tab_name == name)
            for frame in pages.values():
                frame.pack_forget()
            page = pages[name]
            page.pack(fill="both", expand=True)
            for step in range(1, 5):
                win.after(step * 18, lambda s=step: page.pack_configure(
                    pady=(s * 2, 0)))
            win.after(90, lambda: page.pack_configure(pady=(0, 0)))

        # --- «Карта» ---
        mp = pages["Карта"]
        mp_left = tk.Frame(mp, bg=BG)
        mp_left.pack(side="left", fill="both", expand=True)
        mp_right = tk.Frame(mp, bg=BG, width=350)
        mp_right.pack(side="right", fill="y")

        manage = make_card(mp_left, "УПРАВЛЕНИЕ КАРТОЙ")
        self._edit_btn = GlowButton(
            manage, "Двигать карту", command=self._toggle_edit_mode,
            width=180, height=44, bg=CARD, color="#7c3aed")
        self._edit_btn.pack(side="left")
        self._map_btn = GlowButton(
            manage,
            "Закрыть миникарту" if self.map_started else "Запустить карту",
            command=self._toggle_map_from_launcher,
            width=200, height=44, bg=CARD,
            color="#a855f7" if not self.map_started else "#f472b6",
        )
        self._map_btn.pack(side="left", padx=(10, 0))

        display = make_card(mp_left, "ОТОБРАЖЕНИЕ")
        self._game_only_var = tk.BooleanVar(value=bool(self.ui.get("game_only")))
        toggle_row(display, "Только в активном окне игры",
                   self._game_only_var, self._apply_game_only)
        delay_row = tk.Frame(display, bg=CARD)
        delay_row.pack(fill="x", pady=(8, 0))
        tk.Label(delay_row, text="Задержка скрытия, сек", bg=CARD, fg=TEXT,
                 font=("Segoe UI", 10)).pack(side="left")
        self._delay_var = tk.DoubleVar(value=float(self.ui.get("hide_delay", 1.5)))
        RoundedSlider(delay_row, self._delay_var, 0.0, 5.0, 0.5, width=160,
                      bg=CARD, color=ACCENT, command=self._apply_delay).pack(
            side="left", padx=(10, 0))
        self._delay_value = tk.Label(delay_row, text=f"{self._delay_var.get():g} с",
                                     bg=CARD, fg=TEXT,
                                     font=("Segoe UI", 9, "bold"), width=4)
        self._delay_value.pack(side="left")

        account = make_card(mp_left, "АККАУНТ")
        GlowButton(account, "Войти через Steam (F5)",
                   command=self.login_browser, width=240, height=44, bg=CARD,
                   color="#22d3ee").pack(side="left")

        hint_card = make_card(mp_left, "ПОДСКАЗКА")
        hint_keys = self.cfg.data.get("hotkeys") or {}
        follow_key = vk_label(hint_keys.get("follow", "F1"))
        edit_key = vk_label(hint_keys.get("toggle_interactive", "F9"))
        big_key = vk_label(hint_keys.get("big_map", "M"))
        for line in (
            f"Слежение за игроком — {follow_key}",
            f"Режим просмотра/правки карты — {edit_key}",
            f"Большая карта — {big_key}",
        ):
            tk.Label(hint_card, text=line, bg=CARD, fg=DIM,
                     font=("Segoe UI", 9)).pack(anchor="w", pady=1)

        # --- превью ---
        preview_card = GlowCard(mp_right, bg=BG, fill=CARD, glow=PINK)
        preview_card.pack(fill="both", expand=True)
        NeonLabel(preview_card.inner, "ПРЕДПРОСМОТР", bg=CARD, fg="#f3e8ff",
                  glow=ACCENT, px=11, pulse=True).pack(anchor="w", padx=6,
                                                       pady=(2, 2))
        self._preview_canvas = tk.Canvas(preview_card.inner, width=320,
                                         height=430,
                                         bg="#0b0912", highlightthickness=0,
                                         bd=0)
        self._preview_canvas.pack(padx=10, pady=(0, 10))

        def draw_preview() -> None:
            try:
                image = self._preview_image(320)
                self._preview_canvas.delete("all")
                if image is not None:
                    self._preview_photo = self._photo_from_pil(image)
                    self._preview_canvas.create_image(160, 215,
                                                      image=self._preview_photo)
                else:
                    self._preview_canvas.create_text(160, 215, text="нет карты",
                                                     fill=DIM)
            except Exception:
                return

        def preview_loop() -> None:
            if not win.winfo_exists():
                return
            draw_preview()
            try:
                self._draw_stats_preview()
            except Exception:
                pass
            win.after(300, preview_loop)

        # --- «Статы» ---
        sp = pages["Статы"]
        stats_card = make_card(sp, "ЧТО ПОКАЗЫВАТЬ")
        row = tk.Frame(stats_card, bg=CARD)
        row.pack(anchor="w")
        self._stat_vars = {}
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода",
                 "hunger": "Еда"}
        for key, _label, _color in self.STATS:
            var = tk.BooleanVar(value=bool((self.ui.get("stats") or {}).get(key)))
            self._stat_vars[key] = var
            RoundedCheck(row, names[key], var, command=self._apply_stats,
                         bg=CARD, fg=TEXT, accent=ACCENT,
                         font=("Segoe UI", 10)).pack(side="left", padx=(0, 10))

        look_card = make_card(sp, "ОФОРМЛЕНИЕ")
        self._style_var = tk.StringVar(value=str(self.ui.get("style", "bars")))
        self._style_switch_var = tk.BooleanVar(
            value=self._style_var.get() == "numbers")

        def switch_style() -> None:
            self._style_var.set("numbers" if self._style_switch_var.get()
                                else "bars")
            self._apply_style()

        toggle_row(look_card, "Цифрами вместо полосок",
                   self._style_switch_var, switch_style)
        self._pos_var = tk.StringVar(value=str(self.ui.get("position", "caption")))
        self._pos_switch_var = tk.BooleanVar(
            value=self._pos_var.get() == "panel")

        def switch_position() -> None:
            self._pos_var.set("panel" if self._pos_switch_var.get()
                              else "caption")
            self._apply_position_mode()

        toggle_row(look_card, "Отдельной панелью", self._pos_switch_var,
                   switch_position)
        self._show_stats_var = tk.BooleanVar(
            value=bool(self.ui.get("show_stats", True)))
        toggle_row(look_card, "Показывать статы под картой",
                   self._show_stats_var, self._apply_show_stats)

        stats_preview_card = make_card(sp, "ПРЕДПРОСМОТР")
        self._stats_preview_canvas = tk.Canvas(
            stats_preview_card, width=320, height=140, bg=CARD,
            highlightthickness=0, bd=0)
        self._stats_preview_canvas.pack(anchor="w")

        def draw_stats_preview() -> None:
            try:
                image = self._stats_preview_image(320)
                self._stats_preview_photo = _pil_photo(
                    self._stats_preview_canvas, image)
                self._stats_preview_canvas.configure(
                    width=image.width, height=image.height)
                self._stats_preview_canvas.delete("all")
                self._stats_preview_canvas.create_image(
                    0, 0, anchor="nw", image=self._stats_preview_photo)
            except Exception:
                return

        self._draw_stats_preview = draw_stats_preview
        draw_stats_preview()

        # --- «HUD» ---
        hp_page = pages["HUD"]
        hud = self._hud_cfg()
        hud_card = make_card(hp_page, "ОТДЕЛЬНЫЙ HUD")
        self._hud_enabled_var = tk.BooleanVar(value=bool(hud.get("enabled")))
        toggle_row(hud_card, "Показывать HUD со статами",
                   self._hud_enabled_var, self._apply_hud_settings)
        width_row = tk.Frame(hud_card, bg=CARD)
        width_row.pack(fill="x", pady=(8, 0))
        tk.Label(width_row, text="Ширина", bg=CARD, fg=TEXT,
                 font=("Segoe UI", 10)).pack(side="left")
        self._hud_width_var = tk.IntVar(value=int(hud.get("width", 210)))
        RoundedSlider(width_row, self._hud_width_var, 180, 360, 10, width=190,
                      bg=CARD, color=ACCENT,
                      command=self._apply_hud_settings).pack(
            side="left", padx=(10, 0))
        self._hud_width_value = tk.Label(
            width_row, text=f"{int(self._hud_width_var.get())} px", bg=CARD,
            fg=TEXT, font=("Segoe UI", 9, "bold"), width=5)
        self._hud_width_value.pack(side="left", padx=(6, 0))

        hud_stats_card = make_card(hp_page, "СТАТЫ В HUD")
        hud_stats_row = tk.Frame(hud_stats_card, bg=CARD)
        hud_stats_row.pack(anchor="w")
        self._hud_stat_vars = {}
        hud_stats = hud.get("stats") or {}
        for key, _label, _color in self.STATS:
            var = tk.BooleanVar(value=bool(hud_stats.get(key)))
            self._hud_stat_vars[key] = var
            RoundedCheck(hud_stats_row, names[key], var,
                         command=self._apply_hud_settings, bg=CARD, fg=TEXT,
                         accent=ACCENT,
                         font=("Segoe UI", 10)).pack(side="left",
                                                     padx=(0, 8))
        tk.Label(hud_stats_card, text="Плашку можно перетащить мышью при открытом лаунчере.",
                 bg=CARD, fg=DIM, font=("Segoe UI", 8)).pack(anchor="w",
                                                             pady=(8, 0))

        # --- «Бинды» ---
        bp = pages["Бинды"]
        binds_card = make_card(bp, "КЛАВИШИ (ESC — ОЧИСТИТЬ)")
        hotkeys = self.cfg.data.setdefault("hotkeys", {})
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
        scroller = ScrollFrame(binds_card, CARD, height=420)
        scroller.pack(fill="both", expand=True)
        grid = tk.Frame(scroller.inner, bg=CARD)
        grid.pack(fill="x")
        for r, (action, title) in enumerate(actions):
            tk.Label(grid, text=title, bg=CARD, fg=DIM, font=("Segoe UI", 9),
                     anchor="w", width=17).grid(row=r, column=0, sticky="w")
            btn = RoundedButton(grid, vk_label(hotkeys.get(action, "")),
                                width=110, height=26, radius=9, bg=CARD,
                                fill="#241a38", hover="#312249", fg=TEXT,
                                font=("Segoe UI", 8))
            btn.grid(row=r, column=1, sticky="w", pady=1)

            def arm(btn=btn, action=action):
                btn.set_text("Нажмите…")
                btn.focus_set()

                def grab(event, action=action, btn=btn):
                    code = int(getattr(event, "keycode", 0) or 0)
                    if code == 27:
                        hotkeys[action] = ""
                    elif code:
                        hotkeys[action] = f"VK:{code}"
                    else:
                        return "break"
                    btn.set_text(vk_label(hotkeys[action]))
                    btn.unbind("<KeyPress>")
                    self.cfg.save()
                    return "break"

                btn.bind("<KeyPress>", grab)

            btn._command = arm

        # --- сайдбар: навигация и низ ---
        nav = tk.Frame(sidebar, bg=SIDEBAR)
        nav.pack(fill="x", pady=(18, 0))
        nav_buttons = {}
        icons = {"Карта": "map", "Статы": "stats", "HUD": "hud", "Бинды": "binds"}
        for name, icon in icons.items():
            button = MenuButton(
                nav, {"Карта": "Карта", "Статы": "Статы", "HUD": "HUD",
                      "Бинды": "Бинды"}[name], icon,
                command=lambda n=name: select(n),
                width=186, height=38, bg=SIDEBAR, accent=ACCENT,
            )
            button.pack(padx=8, pady=2)
            nav_buttons[name] = button

        footer = tk.Frame(sidebar, bg=SIDEBAR)
        footer.pack(side="bottom", fill="x", pady=10, padx=10)
        GlowButton(footer, "Выход", command=self.quit, width=180, height=42,
                   bg=SIDEBAR, color="#f472b6").pack(anchor="w", pady=(0, 8))
        tk.Label(footer, text="made by StarFall", bg=SIDEBAR, fg=PINK,
                 font=("Segoe UI", 9, "italic")).pack(anchor="w")
        tk.Label(footer, text="GenomaMap 1.10", bg=SIDEBAR, fg="#5d5478",
                 font=("Segoe UI", 7)).pack(anchor="w")

        def refresh_launcher(reschedule: bool = True) -> None:
            active = self.map_started
            if active:
                self._map_btn.set_text("Закрыть миникарту")
                self._map_btn.set_style("#f472b6", "#ffffff")
            else:
                self._map_btn.set_text("Запустить карту")
                self._map_btn.set_style("#a855f7", "#ffffff")
            if not active:
                text, color = "Карта выключена", "#5d5478"
            elif self.root.winfo_viewable():
                text, color = "Карта показана", GREEN
            elif self.ui.get("game_only"):
                text, color = "Скрыта: только в игре", "#e879f9"
            else:
                text, color = "Карта скрыта", "#5d5478"
            self._status_label.configure(text=text)
            pulse = not getattr(self, "_pulse_state", False)
            self._pulse_state = pulse
            self._status_dot.itemconfigure(
                self._status_id, fill=color if pulse else _shade(color, 0.55))
            online = self._server_online
            if online is True:
                server_text, server_color = "Сервер: онлайн", GREEN
            elif online is False:
                server_text, server_color = "Сервер: нет связи", "#f87171"
            else:
                server_text, server_color = "Сервер: проверка…", DIM
            self._server_label.configure(text=server_text, fg=server_color)
            if reschedule:
                win.after(500, lambda: refresh_launcher(True))

        def refresh_game_state() -> None:
            try:
                state = "активно" if self._game_foreground() else "не активно"
                self._game_state_label.configure(text=f"Окно игры: {state}")
                win.after(1000, refresh_game_state)
            except Exception:
                return

        self._refresh_launcher = lambda: refresh_launcher(False)
        self._update_preview_now = draw_preview

        def animate_cards(step: int = 0) -> None:
            if not win.winfo_exists():
                return
            palette = (ACCENT, PINK, "#22d3ee")
            for index, frame in enumerate(card_frames):
                position = (step * 0.012 + index * 0.11) % 1.0
                t = position * 3
                if t < 1:
                    color = _mix(palette[0], palette[1], t)
                elif t < 2:
                    color = _mix(palette[1], palette[2], t - 1)
                else:
                    color = _mix(palette[2], palette[0], t - 2)
                try:
                    frame.configure(highlightbackground=color)
                except Exception:
                    pass
            win.after(90, lambda: animate_cards(step + 1))

        animate_cards()
        refresh_game_state()
        select("Карта")
        preview_loop()
        refresh_launcher()
        self._apply_hud()
        self._set_hud_click_through(False)
        self.root.after(120, self.render)
        def _focus_launcher() -> None:
            try:
                win.focus_force()
            except Exception:
                pass

        win.after(180, _focus_launcher)
    # -- отдельный HUD со статами ------------------------------------------- #

    HUD_HEIGHT = 60

    def _hud_cfg(self) -> dict:
        hud = self.cfg.data.get("hud")
        if not isinstance(hud, dict):
            hud = {}
            self.cfg.data["hud"] = hud
        hud.setdefault("enabled", True)
        hud.setdefault("width", 210)
        hud.setdefault("opacity", 0.98)
        positions = hud.get("positions")
        if not isinstance(positions, dict):
            positions = {}
            hud["positions"] = positions
        stats = hud.get("stats")
        if not isinstance(stats, dict):
            stats = {}
            hud["stats"] = stats
        for key, _label, _color in self.STATS:
            stats.setdefault(key, key in ("health", "stamina"))
        return hud

    def _hud_rows(self) -> List[Tuple[str, str, str]]:
        stats = self._hud_cfg().get("stats") or {}
        return [spec for spec in self.STATS if stats.get(spec[0])]

    def _init_hud(self) -> None:
        self._hud_wins = {}
        self._hud_canvases = {}
        self._hud_drag = {}
        self._hud_shown = False
        for key, _label, _color in self.STATS:
            win = tk.Toplevel(self.root)
            win.overrideredirect(True)
            win.attributes("-topmost", True)
            win.configure(bg="#010203")
            try:
                win.attributes("-transparentcolor", "#010203")
            except Exception:
                pass
            canvas = tk.Canvas(win, bg="#010203", highlightthickness=0, bd=0)
            canvas.pack()
            canvas.bind("<ButtonPress-1>",
                        lambda e, k=key: self._hud_press(k, e))
            canvas.bind("<B1-Motion>",
                        lambda e, k=key: self._hud_drag_move(k, e))
            canvas.bind("<ButtonRelease-1>",
                        lambda e, k=key: self._hud_release(k, e))
            win.withdraw()
            self._hud_wins[key] = win
            self._hud_canvases[key] = canvas

    def _hud_press(self, key: str, event: "tk.Event") -> None:
        if not self._settings_open():
            return
        win = self._hud_wins[key]
        self._hud_drag[key] = (event.x_root, event.y_root,
                               win.winfo_x(), win.winfo_y())

    def _hud_drag_move(self, key: str, event: "tk.Event") -> None:
        drag = self._hud_drag.get(key)
        if not drag:
            return
        sx, sy, ox, oy = drag
        win = self._hud_wins[key]
        win.geometry(f"+{ox + event.x_root - sx}+{oy + event.y_root - sy}")
        try:
            win.update_idletasks()
            set_click_through(win, False, 1.0, color_key=0x00030201)
        except Exception:
            pass

    def _hud_release(self, key: str, _event: "tk.Event") -> None:
        if not self._hud_drag.pop(key, None):
            return
        win = self._hud_wins[key]
        self._hud_cfg().setdefault("positions", {})[key] = [win.winfo_x(),
                                                            win.winfo_y()]
        self.cfg.save()
        try:
            set_click_through(win, False, 1.0, color_key=0x00030201)
        except Exception:
            pass

    def _draw_hud_bar(self, canvas, x1, y1, x2, y2, value, color) -> None:
        radius = (y2 - y1) // 2
        canvas.create_oval(x1, y1, x1 + 2 * radius, y2, fill="#141c24",
                           outline="")
        canvas.create_oval(x2 - 2 * radius, y1, x2, y2, fill="#141c24",
                           outline="")
        canvas.create_rectangle(x1 + radius, y1, x2 - radius, y2,
                                fill="#141c24", outline="")
        fill = max(0.0, min(1.0, value or 0.0)) * (x2 - x1)
        if fill < 2:
            return
        if fill < 2 * radius:
            canvas.create_oval(x1, y1, x1 + 2 * radius, y2, fill=color,
                               outline="")
            return
        canvas.create_oval(x1, y1, x1 + 2 * radius, y2,
                           fill=_shade(color, 1.15), outline="")
        canvas.create_oval(x1 + fill - 2 * radius, y1, x1 + fill, y2,
                           fill=_shade(color, 0.9), outline="")
        canvas.create_rectangle(x1 + radius, y1, x1 + fill - radius, y2,
                                fill=color, outline="")
        canvas.create_line(x1 + radius, y1 + 2, x1 + fill - radius, y1 + 2,
                           fill=_shade(color, 1.4), width=1)

    def _draw_stat_icon(self, canvas, key, color, cx, cy) -> None:
        if key == "health":
            canvas.create_oval(cx - 9, cy - 9, cx - 1, cy - 1, fill=color,
                               outline="")
            canvas.create_oval(cx + 1, cy - 9, cx + 9, cy - 1, fill=color,
                               outline="")
            canvas.create_polygon(cx - 9, cy - 3, cx + 9, cy - 3, cx, cy + 9,
                                  fill=color, outline="")
        elif key == "stamina":
            canvas.create_polygon(cx + 3, cy - 10, cx - 7, cy + 2, cx - 1, cy + 2,
                                  cx - 3, cy + 10, cx + 7, cy - 3, cx + 1, cy - 3,
                                  fill=color, outline="")
        elif key == "thirst":
            canvas.create_oval(cx - 6, cy - 3, cx + 6, cy + 9, fill=color,
                               outline="")
            canvas.create_polygon(cx - 5, cy + 1, cx + 5, cy + 1, cx, cy - 10,
                                  fill=color, outline="")
        else:
            canvas.create_oval(cx - 8, cy - 6, cx + 8, cy + 9, fill=color,
                               outline="")
            canvas.create_line(cx, cy - 7, cx + 4, cy - 12,
                               fill="#7bd88f", width=2)

    def _draw_hud_one(self, key: str, label: str, color: str) -> None:
        canvas = self._hud_canvases[key]
        width = int(self._hud_cfg().get("width", 210))
        height = self.HUD_HEIGHT
        scale = 8
        W, H = width * scale, height * scale
        image = Image.new("RGB", (W, H), (1, 2, 3))
        draw = ImageDraw.Draw(image)
        value = self._stat_value(key)
        pct = "—" if value is None else f"{int(round(value * 100))}%"
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода",
                 "hunger": "Еда"}
        name = names.get(key, label)
        self._icon_pil(draw, key, color, 16 * scale, 21 * scale, scale)

        bold_path = os.path.join(os.environ.get("WINDIR", r"C:\Windows"),
                                 "Fonts", "segoeuib.ttf")
        name_size = 14
        try:
            name_font = ImageFont.truetype(bold_path, name_size * scale)
            big_font = ImageFont.truetype(bold_path, 27 * scale)
            unit_font = ImageFont.truetype(bold_path, 14 * scale)
        except Exception:
            name_font = self._pil_font(name_size * scale, bold=True)
            big_font = self._pil_font(27 * scale, bold=True)
            unit_font = self._pil_font(14 * scale, bold=True)

        percent = None if value is None else value * 100.0
        big_text = "—" if percent is None else f"{percent:.0f}"
        # подгоняем подпись, чтобы строка не вылезала за плашку
        while name_size > 9:
            label_w = name_font.getlength(name) / scale
            needed = (35 + label_w + 7
                      + big_font.getlength(big_text) / scale + 8
                      + (unit_font.getlength("%") / scale
                         if percent is not None else 0))
            if needed <= width:
                break
            name_size -= 1
            try:
                name_font = ImageFont.truetype(bold_path, name_size * scale)
            except Exception:
                name_font = self._pil_font(name_size * scale, bold=True)
        big_x = 35 + name_font.getlength(name) / scale + 7

        shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        shadow_draw = ImageDraw.Draw(shadow)
        shadow_draw.text((35 * scale + scale, 10 * scale + scale), name,
                         font=name_font, fill=(0, 0, 0, 190))
        shadow_draw.text((big_x * scale + scale, 5 * scale + scale), big_text,
                         font=big_font, fill=(0, 0, 0, 190))
        if percent is not None:
            shadow_draw.text(((width - 6) * scale + scale, 12 * scale + scale),
                             "%", font=unit_font, fill=(0, 0, 0, 150),
                             anchor="ra")
        shadow = shadow.filter(ImageFilter.GaussianBlur(scale))
        image.paste(shadow, (0, 0), shadow)
        draw = ImageDraw.Draw(image)
        draw.text((35 * scale, 10 * scale), name, font=name_font,
                  fill=(226, 201, 245))
        draw.text((big_x * scale, 5 * scale), big_text, font=big_font,
                  fill=(255, 255, 255))
        if percent is not None:
            draw.text(((width - 6) * scale, 12 * scale), "%",
                      font=unit_font, fill=(196, 168, 220), anchor="ra")

        x1, y1 = 8 * scale, 38 * scale
        x2, y2 = (width - 6) * scale, 49 * scale
        radius = (y2 - y1) // 2
        draw.rounded_rectangle([x1, y1, x2, y2], radius=radius,
                               fill=(34, 24, 48))
        ring_mask = Image.new("L", (W, H), 0)
        ImageDraw.Draw(ring_mask).rounded_rectangle(
            [x1, y1, x2, y2], radius=radius, outline=255, width=scale)
        ring_color = Image.new("RGBA", (W, H), (124, 58, 237, 150))
        ring = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ring.paste(ring_color, (0, 0), ring_mask)
        glow = ring.filter(ImageFilter.GaussianBlur(3 * scale))
        image.paste(glow, (0, 0), glow)
        image.paste(ring, (0, 0), ring)

        fraction = max(0.0, min(1.0, value or 0.0))
        fill_w = int((x2 - x1) * fraction)
        if fill_w > 3:
            fill_mask = Image.new("L", (W, H), 0)
            ImageDraw.Draw(fill_mask).rounded_rectangle(
                [x1, y1 + scale, x1 + fill_w, y2 - scale],
                radius=min(radius - scale, fill_w // 2), fill=255)
            fill_gradient = _gradient_image(
                (max(2, fill_w), y2 - y1), "#5b21b6", "#c084fc")
            fill_crop = fill_mask.crop((x1, y1, x1 + fill_w, y2))
            image.paste(fill_gradient, (x1, y1), fill_crop)
            highlight = _gradient_image((max(2, fill_w), 2 * scale),
                                        "#e9d5ff", "#a855f7")
            image.paste(highlight, (x1, y1 + 2 * scale),
                        _rounded_mask((max(2, fill_w), 2 * scale), scale))

        image = image.resize((width, height), Image.LANCZOS)
        pixels = image.load()
        for py in range(height):
            for px in range(width):
                r, g, b = pixels[px, py]
                if (abs(r - 1) < 22 and abs(g - 2) < 22
                        and abs(b - 3) < 22):
                    pixels[px, py] = (1, 2, 3)
        canvas.configure(width=width, height=height)
        canvas.delete("all")
        photos = getattr(self, "_hud_photos", None)
        if photos is None:
            photos = {}
            self._hud_photos = photos
        photos[key] = _pil_photo(canvas, image)
        canvas.create_image(0, 0, anchor="nw", image=photos[key])

    def _icon_pil(self, draw, key: str, color: str, cx: int, cy: int,
                  k: int) -> None:
        if key == "health":
            draw.ellipse([cx - 9 * k, cy - 9 * k, cx - 1 * k, cy - 1 * k],
                         fill=color)
            draw.ellipse([cx + 1 * k, cy - 9 * k, cx + 9 * k, cy - 1 * k],
                         fill=color)
            draw.polygon([(cx - 9 * k, cy - 3 * k), (cx + 9 * k, cy - 3 * k),
                          (cx, cy + 9 * k)], fill=color)
        elif key == "stamina":
            draw.polygon([(cx + 3 * k, cy - 10 * k), (cx - 7 * k, cy + 2 * k),
                          (cx - 1 * k, cy + 2 * k), (cx - 3 * k, cy + 10 * k),
                          (cx + 7 * k, cy - 3 * k), (cx + 1 * k, cy - 3 * k)],
                         fill=color)
        elif key == "thirst":
            draw.ellipse([cx - 6 * k, cy - 3 * k, cx + 6 * k, cy + 9 * k],
                         fill=color)
            draw.polygon([(cx - 5 * k, cy + 1 * k), (cx + 5 * k, cy + 1 * k),
                          (cx, cy - 10 * k)], fill=color)
        else:
            draw.ellipse([cx - 8 * k, cy - 6 * k, cx + 8 * k, cy + 9 * k],
                         fill=color)
            draw.line([(cx, cy - 7 * k), (cx + 4 * k, cy - 12 * k)],
                      fill="#7bd88f", width=2 * k)

    def _draw_hud(self) -> None:
        if self._hud_drag:
            return
        for key, label, color in self._hud_rows():
            if key in self._hud_canvases:
                self._draw_hud_one(key, label, color)

    def _apply_hud(self) -> None:
        hud = self._hud_cfg()
        width = int(hud.get("width", 210))
        left, top, right, bottom = work_area()
        positions = hud.setdefault("positions", {})
        for index, (key, label, color) in enumerate(self._hud_rows()):
            win = self._hud_wins.get(key)
            if win is None:
                continue
            position = positions.get(key)
            if (not isinstance(position, (list, tuple))
                    or len(position) != 2):
                position = [left + 24, bottom - 150 - index * self.HUD_HEIGHT]
                positions[key] = position
            self._draw_hud_one(key, label, color)
            win.geometry(f"{width}x{self.HUD_HEIGHT}+{int(position[0])}+{int(position[1])}")
        selected = {row[0] for row in self._hud_rows()}
        for key, win in self._hud_wins.items():
            if key not in selected:
                win.withdraw()
        self._update_hud_visibility()
        self._set_hud_click_through(not self._settings_open())

    def _set_hud_click_through(self, on: bool) -> None:
        alpha = 1.0
        for win in self._hud_wins.values():
            try:
                if not win.winfo_exists():
                    continue
                set_click_through(win, on, alpha, color_key=0x00030201)
            except Exception:
                pass

    def _update_hud_visibility(self) -> None:
        hud = self._hud_cfg()
        allowed = bool(hud.get("enabled")) and self.map_started
        if allowed and self.ui.get("game_only") and not self._game_active():
            allowed = False
        selected = {row[0] for row in self._hud_rows()}
        for key, win in self._hud_wins.items():
            try:
                if allowed and key in selected:
                    if not win.winfo_viewable():
                        win.deiconify()
                    win.attributes("-topmost", True)
                else:
                    win.withdraw()
            except Exception:
                pass
        self._hud_shown = allowed

    def _apply_hud_settings(self) -> None:
        hud = self._hud_cfg()
        try:
            hud["enabled"] = bool(self._hud_enabled_var.get())
            hud["width"] = int(float(self._hud_width_var.get()))
        except Exception:
            pass
        stats = hud.setdefault("stats", {})
        for key, var in self._hud_stat_vars.items():
            stats[key] = bool(var.get())
        try:
            self._hud_width_value.configure(text=f"{hud['width']} px")
        except Exception:
            pass
        self.cfg.save()
        self._apply_hud()

    def _settings_open(self) -> bool:
        try:
            win = self._settings_win
            return bool(win and win.winfo_exists() and win.winfo_viewable())
        except Exception:
            return False

    def _toggle_edit_mode(self) -> None:
        self._edit_mode = not self._edit_mode
        self.set_interactive(self._edit_mode)
        try:
            text = "Готово" if self._edit_mode else "Двигать карту"
            if hasattr(self._edit_btn, "set_text"):
                self._edit_btn.set_text(text)
            else:
                self._edit_btn.configure(text=text)
        except Exception:
            pass
        self.render()

    def _start_map(self) -> None:
        self.map_started = True
        self.root.deiconify()
        self.root.attributes("-topmost", True)
        self.render()
        self._update_hud_visibility()

    def _stop_map(self) -> None:
        self.map_started = False
        self.root.withdraw()
        self._update_hud_visibility()

    def _toggle_map_from_launcher(self) -> None:
        if self.map_started:
            self._stop_map()
        else:
            self._start_map()
        try:
            self._refresh_launcher()
        except Exception:
            pass
        try:
            self._update_preview_now()
        except Exception:
            pass

    def _maybe_onboarding(self) -> None:
        live = self.cfg.data.get("live") or {}
        has_cookie = bool(str(live.get("cookie") or "").strip())
        if self.cfg.data.get("onboarding_done") and has_cookie:
            return
        win = tk.Toplevel(self.root)
        win.title("GenomaMap")
        win.configure(bg="#10161d")
        win.attributes("-topmost", True)
        win.resizable(False, False)
        win.geometry("430x360")
        try:
            sw, sh = win.winfo_screenwidth(), win.winfo_screenheight()
            win.geometry(f"+{(sw - 430) // 2}+{(sh - 360) // 2}")
        except Exception:
            pass

        tk.Label(win, text="GenomaMap", bg="#10161d", fg="#f0c96a",
                 font=("Segoe UI", 18, "bold")).pack(pady=(16, 2))
        tk.Label(win, text="The Isle: Evrima", bg="#10161d", fg="#6f8496",
                 font=self.font_hint).pack()
        tk.Label(
            win,
            text=("F9 — режим правки карты\n"
                  "M — большая карта\n"
                  "F10 — настройки\n"
                  "F5 — вход через Steam\n\n"
                  "Карта видна только когда активно окно игры."),
            bg="#10161d", fg="#d7e2ee", font=self.font_hint,
            justify="left",
        ).pack(pady=(14, 12))

        def finish() -> None:
            self.cfg.data["onboarding_done"] = True
            self.cfg.save()
            win.destroy()

        def steam() -> None:
            finish()
            self.login_browser()

        buttons = tk.Frame(win, bg="#10161d")
        buttons.pack(pady=(0, 14))
        tk.Button(buttons, text="Войти через Steam", command=steam,
                  bg="#1d3a2a", fg="#b8f0c8", relief="flat",
                  activebackground="#26503a", width=18).pack(side="left", padx=4)
        tk.Button(buttons, text="Понятно", command=finish,
                  bg="#1d2a36", fg="#d7e2ee", relief="flat",
                  activebackground="#26384a", width=10).pack(side="left", padx=4)
        win.protocol("WM_DELETE_WINDOW", finish)

    def _maybe_show_guide(self) -> None:
        """Короткий гайд — только при первом запуске."""
        if self.cfg.data.get("onboarding_done"):
            return
        BG, GOLD, TEXT, DIM = "#080b10", "#e2b44f", "#dbe6f0", "#7d8b99"
        win = tk.Toplevel(self.root)
        win.overrideredirect(True)
        win.configure(bg=BG)
        win.attributes("-topmost", True)
        width, height = 560, 400
        sw, sh = win.winfo_screenwidth(), win.winfo_screenheight()
        win.geometry(f"{width}x{height}+{(sw - width) // 2}+{(sh - height) // 2}")

        frame = tk.Frame(win, bg=BG, highlightbackground="#22303d",
                         highlightthickness=1)
        frame.pack(fill="both", expand=True)
        tk.Frame(frame, bg=GOLD, height=3).pack(fill="x")
        tk.Label(frame, text="GenomaMap", bg=BG, fg="#f3e3c0",
                 font=("Segoe UI Light", 24)).pack(anchor="w", padx=28,
                                                   pady=(18, 0))
        tk.Label(frame, text="Краткий гайд по карте", bg=BG, fg=DIM,
                 font=("Segoe UI", 10)).pack(anchor="w", padx=28)
        steps = (
            ("F10", "открыть этот лаунчер, когда карта уже запущена"),
            ("Запустить карту", "показать миникарту в углу экрана"),
            ("M", "развернуть карту на весь обзор по центру"),
            ("F9", "режим правки: тащить карту и ставить метку"),
            ("F5", "вход через Steam, чтобы видеть себя и друзей"),
        )
        box = tk.Frame(frame, bg=BG)
        box.pack(fill="both", expand=True, padx=28, pady=(14, 8))
        for key, text in steps:
            row = tk.Frame(box, bg=BG)
            row.pack(fill="x", pady=4)
            tk.Label(row, text=key, bg="#141c24", fg=GOLD, width=16,
                     font=("Segoe UI Semibold", 9), anchor="w",
                     padx=8, pady=3).pack(side="left")
            tk.Label(row, text=text, bg=BG, fg=TEXT,
                     font=("Segoe UI", 9), anchor="w").pack(side="left",
                                                            padx=(8, 0))

        def finish() -> None:
            self.cfg.data["onboarding_done"] = True
            self.cfg.save()
            win.destroy()

        RoundedButton(frame, "Начать", command=finish, width=150, height=40,
                      radius=13, bg=BG, fill=GOLD, hover="#f0c96a",
                      fg="#0a0e12", font=("Segoe UI Semibold", 10)).pack(
            anchor="e", padx=28, pady=(4, 18))
        win.protocol("WM_DELETE_WINDOW", finish)

    def _own_hwnds(self) -> set:
        handles = set(window_handles(self.root))
        try:
            if self._settings_win and self._settings_win.winfo_exists():
                sid = self._settings_win.winfo_id()
                handles.add(sid)
                parent = ctypes.windll.user32.GetParent(sid)
                if parent:
                    handles.add(parent)
        except Exception:
            pass
        return handles

    def _game_active(self) -> bool:
        """Активно ли окно игры (или наше окно настроек)."""
        try:
            user32 = ctypes.windll.user32
            fg = user32.GetForegroundWindow()
            if not fg:
                return False
            if int(fg) in self._own_hwnds():
                return True
            return self._game_foreground()
        except Exception:
            return False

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

    def _open_settings_legacy(self) -> None:
        try:
            if self._settings_win and self._settings_win.winfo_exists():
                self._settings_win.deiconify()
                self._settings_win.lift()
                self._settings_win.focus_force()
                return
        except Exception:
            self._settings_win = None
        win = tk.Toplevel(self.root)
        self._settings_win = win
        win.title("GenomaMap")
        win.configure(bg="#10161d")
        win.attributes("-topmost", True)
        win.resizable(False, False)
        win.protocol("WM_DELETE_WINDOW", win.destroy)
        def _on_settings_destroy(event: "tk.Event") -> None:
            if event.widget is not win:
                return
            if self._edit_mode:
                self._edit_mode = False
                self.set_interactive(False)
            self.root.after(50, self.render)

        win.bind("<Destroy>", _on_settings_destroy)
        for i in range(6):
            win.columnconfigure(i, weight=1 if i == 1 else 0)

        def label(text: str) -> tk.Label:
            return tk.Label(win, text=text, bg="#10161d", fg="#8fa3b5",
                            font=self.font_hint, anchor="w")

        row = 0
        tk.Label(win, text="Изменение карты", bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap, anchor="w").grid(
            row=row, column=0, columnspan=3, sticky="w", padx=12, pady=(10, 4))
        row += 1
        self._edit_btn = tk.Button(win, text="Двигать карту", width=20,
                                   command=self._toggle_edit_mode, bg="#1d2a36",
                                   fg="#d7e2ee", relief="flat",
                                   activebackground="#26384a")
        self._edit_btn.grid(row=row, column=0, columnspan=3, pady=(0, 4))
        row += 1
        tk.Label(win, text="Тяните карту за зелёный квадрат ↖, размер — за угол ↘.\n"
                           "Работает без F9, пока включён этот режим.",
                 bg="#10161d", fg="#6f8496", font=self.font_grid,
                 justify="left").grid(row=row, column=0, columnspan=3,
                                      sticky="w", padx=12)
        row += 1

        tk.Label(win, text="Показывать карту", bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap, anchor="w").grid(
            row=row, column=0, columnspan=3, sticky="w", padx=12, pady=(6, 2))
        row += 1
        self._game_only_var = tk.BooleanVar(value=bool(self.ui.get("game_only")))
        for text, value in (("Всегда", False), ("Только в игре", True)):
            tk.Radiobutton(win, text=text, value=value, variable=self._game_only_var,
                           command=self._apply_game_only, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint, anchor="w").grid(
                row=row, column=0, columnspan=2, sticky="w", padx=16)
            row += 1

        tk.Label(win, text="Что показывать", bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap, anchor="w").grid(
            row=row, column=0, columnspan=3, sticky="w", padx=12, pady=(8, 2))
        row += 1
        stats_frame = tk.Frame(win, bg="#10161d")
        stats_frame.grid(row=row, column=0, columnspan=3, sticky="w", padx=12)
        row += 1
        self._stat_vars = {}
        names = {"health": "HP", "stamina": "Стамина", "thirst": "Вода",
                 "hunger": "Еда"}
        for key, _label, _color in self.STATS:
            var = tk.BooleanVar(value=bool((self.ui.get("stats") or {}).get(key)))
            self._stat_vars[key] = var
            tk.Checkbutton(stats_frame, text=names[key], variable=var,
                           command=self._apply_stats, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint).pack(side="left", padx=(0, 6))

        tk.Label(win, text="Стиль", bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap, anchor="w").grid(
            row=row, column=0, columnspan=3, sticky="w", padx=12, pady=(8, 2))
        row += 1
        self._style_var = tk.StringVar(value=str(self.ui.get("style", "bars")))
        for text, val in (("Полоски", "bars"), ("Цифры", "numbers")):
            tk.Radiobutton(win, text=text, value=val, variable=self._style_var,
                           command=self._apply_style, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint, anchor="w").grid(
                row=row, column=0, columnspan=2, sticky="w", padx=16)
            row += 1

        tk.Label(win, text="Как показывать", bg="#10161d", fg="#d7e2ee",
                 font=self.font_cap, anchor="w").grid(
            row=row, column=0, columnspan=3, sticky="w", padx=12, pady=(8, 2))
        row += 1
        self._pos_var = tk.StringVar(value=str(self.ui.get("position", "caption")))
        for text, val in (("Одна полоса", "caption"), ("Отдельной панелью", "panel")):
            tk.Radiobutton(win, text=text, value=val, variable=self._pos_var,
                           command=self._apply_position_mode, bg="#10161d", fg="#d7e2ee",
                           selectcolor="#1b2530", activebackground="#10161d",
                           font=self.font_hint, anchor="w").grid(
                row=row, column=0, columnspan=3, sticky="w", padx=16)
            row += 1

        tk.Button(win, text="Закрыть", command=win.destroy, bg="#1d2a36",
                  fg="#d7e2ee", relief="flat", activebackground="#26384a",
                  width=12).grid(row=row, column=0, columnspan=3, pady=12)
        win.geometry(f"+{max(0, self.root.winfo_x() - 380)}+{max(0, self.root.winfo_y())}")
        self.root.after(120, self.render)

    def _apply_position(self) -> None:
        try:
            self.cfg.data["x"] = int(self._set_x.get())
            self.cfg.data["y"] = int(self._set_y.get())
        except Exception:
            return
        self._apply_ui()

    def _apply_size(self) -> None:
        try:
            self.cfg.data["size"] = int(self._size_var.get())
        except Exception:
            return
        self._apply_ui()

    def _apply_game_only(self) -> None:
        self.ui["game_only"] = bool(self._game_only_var.get())
        self._apply_ui()
        self._game_seen = None
        self._game_check_at = 0.0

    def _apply_delay(self) -> None:
        try:
            value = float(self._delay_var.get())
        except Exception:
            return
        self.ui["hide_delay"] = round(max(0.0, min(5.0, value)), 1)
        try:
            self._delay_value.configure(text=f"{self.ui['hide_delay']:g} с")
        except Exception:
            pass
        self.cfg.save()

    def _apply_stats(self) -> None:
        stats = self.ui.setdefault("stats", {})
        for key, var in self._stat_vars.items():
            stats[key] = bool(var.get())
        self._apply_ui()

    def _apply_style(self) -> None:
        self.ui["style"] = str(self._style_var.get())
        self._apply_ui()

    def _apply_position_mode(self) -> None:
        self.ui["position"] = str(self._pos_var.get())
        self._apply_ui()

    def _apply_show_stats(self) -> None:
        self.ui["show_stats"] = bool(self._show_stats_var.get())
        self.cfg.save()
        self._place_window()
        self.render()
        self._apply_ui()

    # -- cookie из браузера -------------------------------------------------- #

    def _cookie_profile(self) -> str:
        return os.path.join(self.base_dir, "browser-profile")

    def login_browser(self) -> None:
        """F5 — открыть отдельное окно браузера для входа через Steam."""
        if self._login_running:
            self._notice("Браузер уже открыт", 2)
            return
        self._login_running = True
        self._notice("Войдите через Steam в открытом окне", 10)

        def work() -> None:
            try:
                cookie = fetch_browser_cookie(self._cookie_profile(), True, 300.0)
            finally:
                self._login_running = False
            if cookie:
                self._cookie_found = cookie

        threading.Thread(target=work, daemon=True).start()

    def _auto_cookie(self) -> None:
        cookie = fetch_browser_cookie(self._cookie_profile(), False, 4.0)
        if cookie:
            self._cookie_found = cookie

    def _apply_cookie(self, cookie: str) -> None:
        live = self.cfg.data.get("live")
        if not isinstance(live, dict):
            live = {}
            self.cfg.data["live"] = live
        live["enabled"] = True
        live["cookie"] = cookie
        if LAST_BROWSER_UA:
            live["ua"] = LAST_BROWSER_UA
        self.cfg.data["auto_cookie"] = True
        self.cfg.save()
        self._notice("Cookie получен — перезапускаю", 3)
        self._restart_app()

    def _restart_app(self) -> None:
        try:
            self.cfg.data["size"] = self.size
            self.cfg.data["x"] = self.root.winfo_x()
            self.cfg.data["y"] = self.root.winfo_y()
            self.cfg.data["map"] = self.map_name
            self.cfg.save()
        except Exception:
            pass
        try:
            global _MUTEX_HANDLE
            if _MUTEX_HANDLE:
                try:
                    ctypes.windll.kernel32.CloseHandle(_MUTEX_HANDLE)
                except Exception:
                    pass
                _MUTEX_HANDLE = None
            if getattr(sys, "frozen", False):
                cmd = [sys.executable]
            else:
                pythonw = os.path.join(os.path.dirname(sys.executable), "pythonw.exe")
                exe = pythonw if os.path.isfile(pythonw) else sys.executable
                cmd = [exe, os.path.abspath(sys.argv[0])]
            subprocess.Popen(
                cmd, cwd=self.base_dir,
                creationflags=0x00000008 | 0x00000200,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except Exception as exc:
            self._dbg(f"restart fail: {exc}")
        self._live_stop.set()
        self.root.destroy()

    # -- live-данные с карты сервера ---------------------------------------- #

    def start_live(self) -> None:
        live = self.cfg.data.get("live") or {}
        if not isinstance(live, dict):
            live = {}
        cookie = str(live.get("cookie") or "").strip()
        if not live.get("enabled") or not cookie:
            self.live_status = "off"
            return
        self._live_stop.clear()
        threading.Thread(target=self._live_loop, args=(dict(live),), daemon=True).start()
        threading.Thread(target=self._vitals_loop, args=(dict(live),), daemon=True).start()

    def _server_loop(self) -> None:
        live = self.cfg.data.get("live") or {}
        base = str(live.get("base_url")
                   or "https://www.genoma-evrima.ru").rstrip("/")
        ua = str(live.get("ua") or LAST_BROWSER_UA or DEFAULT_UA)
        headers = {
            "Accept": "application/json",
            "User-Agent": ua,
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
        ua = str(live.get("ua") or LAST_BROWSER_UA or DEFAULT_UA)
        return {
            "Accept": "application/json, text/plain, */*",
            "User-Agent": ua,
            "Referer": base + "/live.html",
            "Origin": base,
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "cors",
            "Sec-Fetch-Dest": "empty",
            "Cookie": str(live.get("cookie") or ""),
        }

    def _vitals_loop(self, live: dict) -> None:
        base = str(live.get("base_url") or "https://www.genoma-evrima.ru").rstrip("/")
        headers = self._live_headers(base, live)
        while not self._live_stop.is_set():
            try:
                data = self._http_json(
                    base + f"/api/dino/me?t={int(time.time() * 1000)}", headers
                )
            except Exception:
                data = None
            with self._live_lock:
                self._vitals_payload = data
            self._live_stop.wait(2.0)

    def _live_loop(self, live: dict) -> None:
        base = str(live.get("base_url") or "https://www.genoma-evrima.ru").rstrip("/")
        headers = {
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
            "Referer": base + "/map.html",
            "Cookie": str(live.get("cookie") or ""),
        }
        interval = max(1.2, float(live.get("interval", 2.0) or 2.0))
        authed = False
        while not self._live_stop.is_set():
            try:
                if not authed:
                    me = self._http_json(base + "/api/me", headers)
                    authed = bool(me.get("loggedIn"))
                    if not authed:
                        with self._live_lock:
                            self._live_error = "auth"
                            self._live_at = time.time()
                        self._live_stop.wait(max(3.0, interval * 2))
                        continue
                data = self._http_json(base + "/api/map/players", headers)
                with self._live_lock:
                    self._live_payload = data
                    self._live_error = None
                    self._live_at = time.time()
            except Exception as exc:
                with self._live_lock:
                    self._live_error = "net"
                    self._live_at = time.time()
            self._live_stop.wait(interval)

    @staticmethod
    def _http_json(url: str, headers: dict) -> dict:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _tick_live(self) -> None:
        flag = os.path.join(self.base_dir, "open_launcher.flag")
        if os.path.exists(flag):
            try:
                os.remove(flag)
            except Exception:
                pass
            self.open_settings()
        if self._gl_running():
            now = time.time()
            if now - self._gl_state_at > 0.12:
                self._gl_state_at = now
                self._write_launcher_state()
            if now - self._gl_preview_at > 0.25:
                self._gl_preview_at = now
                self._write_launcher_preview()
            self._poll_gl_commands()
        elif self._gl_proc is not None:
            self._gl_proc = None
        if (not self._hud_drag and not self._settings_open()
                and time.time() - getattr(self, "_hud_style_at", 0.0) > 1.0):
            self._hud_style_at = time.time()
            try:
                self._set_hud_click_through(True)
            except Exception:
                pass
        if time.time() - self._game_check_at > 0.5:
            self._game_check_at = time.time()
            if self.ui.get("game_only") and self.map_started:
                active = self._game_active()
                now = time.time()
                if active:
                    self._hide_at = None
                    if not self.root.winfo_viewable():
                        self.root.deiconify()
                        self.root.attributes("-topmost", True)
                else:
                    if self._hide_at is None:
                        try:
                            delay = float(self.ui.get("hide_delay", 1.5))
                        except Exception:
                            delay = 1.5
                        self._hide_at = now + max(0.0, delay)
                    elif now >= self._hide_at and self.root.winfo_viewable():
                        self.root.withdraw()
            else:
                self._hide_at = None
            if self.ui.get("game_only"):
                self._update_hud_visibility()
        if self._cookie_found:
            cookie = self._cookie_found
            self._cookie_found = None
            self._apply_cookie(cookie)
            return
        with self._live_lock:
            payload = self._live_payload
            err = self._live_error
            vitals = self._vitals_payload
        changed = False
        if payload is not None and payload is not self._live_seen:
            self._live_seen = payload
            self._apply_live_payload(payload)
            changed = True
        elif payload is None and err and self.live_status != err:
            self.live_status = err
            changed = True
        if (self.live_status == "auth"
                and self.cfg.data.get("auto_cookie", True)
                and not self._login_running
                and time.time() - self._auto_cookie_at > 600):
            self._auto_cookie_at = time.time()
            threading.Thread(target=self._auto_cookie, daemon=True).start()
        if vitals is not None and vitals is not self._vitals_seen:
            self._vitals_seen = vitals
            self.vitals = self._parse_vitals(vitals)
            changed = True
        if changed:
            self.render()
            try:
                self._draw_hud()
            except Exception:
                pass
        self.root.after(150, self._tick_live)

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
        friends: List[dict] = []
        if players and not self._calibration():
            self.self_frac = None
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
            if item.get("isSelf"):
                self_pos = frac
            elif not item.get("isDead"):
                friends.append({
                    "frac": frac,
                    "name": str(item.get("playerName") or "—"),
                    "dino": _dino_ru(item.get("dinoClass") or ""),
                    "grow": int(round(float(item.get("grow") or 0) * 100)),
                })
        self.self_frac = self_pos
        self.friends = friends
        if self.hover is not None and self.hover >= len(friends):
            self.hover = None
        self.live_status = "ok" if payload.get("ok") else "error"

    def _grid_enabled(self) -> bool:
        value = self.cfg.data.get("show_grid", "auto")
        if isinstance(value, str) and value.lower() == "auto":
            return self._calibration() is not None
        return bool(value)

    def toggle_grid(self) -> None:
        self.cfg.data["show_grid"] = not self._grid_enabled()
        self.cfg.save()
        self.render()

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

    def quit(self) -> None:
        self._close_gl()
        self._live_stop.set()
        self.cfg.data["size"] = self.size
        self.cfg.data["map"] = self.map_name
        try:
            self.cfg.data["x"] = self.root.winfo_x()
            self.cfg.data["y"] = self.root.winfo_y()
        except Exception:
            pass
        self.cfg.save()
        self.root.destroy()

    # -- мышь --------------------------------------------------------------- #

    def _on_press(self, event: "tk.Event") -> None:
        self._dbg(f"press x={event.x} y={event.y} interactive={self.interactive}")
        if not self.interactive:
            return
        self._press = (event.x_root, event.y_root)
        self._dragged = False
        corner = 30
        allow = self._edit_mode
        self._resizing = allow and event.x >= self.size - corner and event.y >= self.size - corner
        self._moving = allow and event.x <= corner and event.y <= corner and not self._resizing
        self._panning = not (self._resizing or self._moving) and self.zoom > 1.01
        if self._resizing or self._moving:
            self._dragged = True

    def _on_drag(self, event: "tk.Event") -> None:
        self._dbg(f"drag x={event.x} y={event.y}")
        if not self.interactive or self._press is None:
            return
        if self._resizing:
            nx = self.root.winfo_rootx()
            ny = self.root.winfo_rooty()
            new = max(180, min(900, max(event.x_root - nx, event.y_root - ny)))
            if new != self.size:
                self.size = new
                self.cfg.data["size"] = new
                self._photo_key = None
                vx, vy, vw, vh = virtual_screen()
                x = min(max(self.root.winfo_x(), vx), vx + vw - new)
                y = min(max(self.root.winfo_y(), vy), vy + vh - self._win_height())
                self.root.geometry(f"{new}x{self._win_height()}+{x}+{y}")
                self.render()
            self._dragged = True
            return
        if self._moving:
            dx = event.x_root - self._press[0]
            dy = event.y_root - self._press[1]
            x = self.root.winfo_x() + dx
            y = self.root.winfo_y() + dy
            vx, vy, vw, vh = virtual_screen()
            x = min(max(x, vx), vx + vw - self.size)
            y = min(max(y, vy), vy + vh - self._win_height())
            self.root.geometry(f"+{x}+{y}")
            self._press = (event.x_root, event.y_root)
            self._dragged = True
            return
        if self._panning:
            dx = event.x_root - self._press[0]
            dy = event.y_root - self._press[1]
            if not self._dragged and abs(dx) + abs(dy) < 3:
                return
            self._dragged = True
            self._press = (event.x_root, event.y_root)
            self._pan_by(dx, dy)
            return

    def _on_release(self, event: "tk.Event") -> None:
        self._dbg(f"release x={event.x} y={event.y}")
        if not self.interactive or self._press is None:
            return
        self._press = None
        if self._dragged:
            self._panning = False
            if self._resizing or self._moving:
                self.cfg.data["size"] = self.size
                self.cfg.data["x"] = self.root.winfo_x()
                self.cfg.data["y"] = self.root.winfo_y()
                self.cfg.save()
                self._resizing = False
                self._moving = False
            return
        if 0 <= event.x <= self.size and 0 <= event.y <= self.size:
            if self.calib:
                self._calib_point(event.x, event.y)
                return
            fx, fy = self._screen_to_frac(event.x, event.y)
            self.set_marker(fx, fy)

    def _on_right_click(self, _event: "tk.Event") -> None:
        if self.interactive:
            self.clear_marker()

    def _on_motion(self, event: "tk.Event") -> None:
        if not self.interactive:
            return
        best = None
        best_d = 15.0
        for idx, item in enumerate(self.friends):
            x, y = self._frac_to_screen(*item["frac"])
            d = math.hypot(event.x - x, event.y - y)
            if d < best_d:
                best_d, best = d, idx
        if best != self.hover:
            self.hover = best
            self.render()

    def _on_wheel(self, event: "tk.Event") -> None:
        self._dbg(f"wheel delta={event.delta}")
        if not self.interactive:
            return
        self.zoom_at(1.0 if event.delta > 0 else -1.0, event.x, event.y)

    @staticmethod
    def _dbg(text: str) -> None:
        path = os.environ.get("MINIMAP_LOG")
        if not path:
            return
        try:
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(f"{time.time():.3f} {text}\n")
        except Exception:
            pass

    # -- горячие клавиши ---------------------------------------------------- #

    def _poll_hotkeys(self) -> None:
        # Tk при некоторых операциях (map/configure/alpha) сбрасывает
        # extended-style окна — возвращаем click-through обратно.
        self._ensure_style()
        actions = {
            "toggle_visible": self.toggle_visible,
            "toggle_interactive": self._hotkey_edit_mode,
            "zoom_in": lambda: self.zoom_by(+1.0),
            "zoom_out": lambda: self.zoom_by(-1.0),
            "follow": self.toggle_follow,
            "login": self.login_browser,
            "settings": self.open_settings,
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
                    # повторное нажатие клавиши лаунчера не должно его
                    # закрывать: если окно уже открыто, просто ничего не делаем
                    if not (action == "settings"
                            and (self._settings_open() or self._gl_running())):
                        try:
                            actions[action]()
                        except Exception as exc:
                            sys.stderr.write(f"hotkey {name}: {exc}\n")
            self._prev[vk] = down
        self.root.after(50, self._poll_hotkeys)

    def _ensure_style(self) -> None:
        try:
            user32 = ctypes.windll.user32
            want = not self.interactive
            for hwnd in window_handles(self.root):
                ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
                if bool(ex & WS_EX_TRANSPARENT) != want:
                    set_click_through(self.root, want, self.alpha)
                    return
        except Exception:
            pass

    def _first_run_tip(self) -> None:
        if self.cfg.data.get("x") is None:
            print(
                "\nСовет: F9 — режим правки. В нём карту можно тащить мышью,\n"
                "тянуть за правый нижний угол (размер) и крутить колесо (зум).\n"
            )

    def run(self) -> None:
        self.render()
        self.root.after_idle(self._apply_flags)
        self.root.withdraw()
        self._apply_hud()
        live = self.cfg.data.get("live") or {}
        if self.cfg.data.get("auto_cookie", True) and not str(live.get("cookie") or "").strip():
            threading.Thread(target=self._auto_cookie, daemon=True).start()
        self.start_live()
        threading.Thread(target=self._server_loop, daemon=True).start()
        self.root.after(800, self._tick_live)
        self.root.after(100, self.open_settings)
        self.root.after(900, self._maybe_show_guide)
        self.root.mainloop()


# --------------------------------------------------------------------------- #
# Click-through
# --------------------------------------------------------------------------- #

def real_hwnd(root: tk.Tk) -> int:
    hwnd = ctypes.windll.user32.GetParent(root.winfo_id())
    return hwnd or root.winfo_id()


def window_handles(root: tk.Tk) -> List[int]:
    """Сам toplevel и его дочернее окно: у Tk стили есть на обоих."""
    top = real_hwnd(root)
    child = root.winfo_id()
    handles = [top]
    if child and child != top:
        handles.append(child)
    return handles


def set_click_through(root: tk.Tk, on: bool, alpha: float = 1.0,
                      color_key: Optional[int] = None) -> None:
    """WS_EX_TRANSPARENT — клики проходят сквозь окно в игру.

    Важно: WS_EX_LAYERED выставляем только вместе с SetLayeredWindowAttributes,
    иначе окно становится полностью прозрачным (не рисуется вообще).
    """
    try:
        user32 = ctypes.windll.user32
        for hwnd in window_handles(root):
            ex = user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
            new = ex | WS_EX_TOOLWINDOW
            if on:
                new |= WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_LAYERED
            else:
                new &= ~(WS_EX_TRANSPARENT | WS_EX_NOACTIVATE)
            user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new)
            if color_key is not None:
                user32.SetLayeredWindowAttributes(hwnd, color_key, 0, 1)
            elif new & WS_EX_LAYERED and alpha < 0.999:
                # без этого вызова слоистое окно не рисуется вообще
                user32.SetLayeredWindowAttributes(
                    hwnd, 0, max(1, int(round(alpha * 255))), LWA_ALPHA
                )
    except Exception as exc:
        sys.stderr.write(f"click-through: {exc}\n")


_MUTEX_HANDLE = None


def main() -> int:
    global _MUTEX_HANDLE
    if len(sys.argv) >= 2 and sys.argv[1] == "--gl-launcher":
        try:
            from gl_launcher import run as gl_run
            gl_run(sys.argv[2], sys.argv[3], sys.argv[4])
            return 0
        except Exception as exc:
            try:
                sys.stderr.write(f"gl launcher: {exc}\n")
            except Exception:
                pass
            return 1
    if getattr(sys, "frozen", False):
        base = app_data_dir()
        prepare_data_dir(base)
    else:
        base = os.path.dirname(os.path.abspath(sys.argv[0]))
    # один экземпляр: второй запуск просто открывает лаунчер первого
    try:
        _MUTEX_HANDLE = ctypes.windll.kernel32.CreateMutexW(
            None, False, "Local\\TheIsleMinimapOverlay"
        )
        if ctypes.windll.kernel32.GetLastError() == 183:  # ERROR_ALREADY_EXISTS
            try:
                with open(os.path.join(base, "open_launcher.flag"), "w", encoding="utf-8") as fh:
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
    if getattr(sys, "frozen", False) or os.environ.get("MINIMAP_SPLASH") == "1":
        show_splash()
    app = MinimapOverlay(base)
    try:
        app.run()
    except KeyboardInterrupt:
        app.quit()
    return 0


if __name__ == "__main__":
    sys.exit(main())
